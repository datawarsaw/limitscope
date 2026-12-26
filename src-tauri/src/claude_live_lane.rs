//! The Claude live lane: scheduling and state machine for keeping the
//! Claude Code quota entry current without waiting for a statusLine hook.
//!
//! The lane runs inside the shared runtime and is active only while the
//! Claude Code tool switch is ON and no route override disables the server
//! lane. It has two jobs:
//!
//! * **Change detection.** Every 5 seconds it compares only the metadata
//!   (mtime, size) of the statusLine store, its receipt and `.claude.json`
//!   on a blocking thread. On change it re-reads, recomputes the merged
//!   Claude entry and publishes it when the visible entry or `claudeLive`
//!   changed — without running other providers. These free local updates
//!   stay immediate.
//! * **Native read scheduling.** Since v0.8.57 the shared runtime cycle is
//!   the cadence: every shared cycle (scheduled, manual, wake, reset wake,
//!   reconnect) opens a short read slot ([`READ_SLOT_S`]) for this lane, and
//!   a regular native read may start only inside a slot, once the safety
//!   limits ([`next_start_at_s`]: 5 min floor since the last attempt,
//!   backoff/unavailable step, rolling cap of 12/hr, post-resume gate)
//!   allow it AND the CLI cache-lifetime gate ([`regular_cache_gate_at_s`]:
//!   last server fetch + [`CLI_CACHE_LIFETIME_S`]) has opened — a read
//!   inside the gate would only replay the cache and waste a launch. One-shot
//!   events (`known reset + 60 s`, `resume + 60 s`) keep working and may
//!   start outside a slot on the safety limits alone; they never wait for
//!   the cache-lifetime gate and never bypass the floor, backoff,
//!   unavailable retry or rolling cap. Because a true fetch anchors the gate
//!   340 s out, Claude reads every SECOND tick (10 min) at the resting 5 min
//!   pace and every THIRD tick (6 min) at the 2 min fast pace.
//!
//! Hard safety limits, unchanged: the 5-minute floor since the last attempt,
//! 12 starts per rolling hour, backoff steps, unavailable retry, persisted
//! schedule state, switch-off checks, and never a second concurrent read.
//!
//! All scheduling decisions are pure functions of the lane state and the
//! clock, so the whole policy is unit-tested with a fake clock. The lane
//! reads no credential and never opens `.credentials.json`.

use crate::claude_live::{MergedWindow, SAME_WINDOW_TOLERANCE_S};
use crate::claude_usage_cache::{CacheReading, FileStamp};

// ---------- intervals ----------

/// Metadata comparison tick.
pub(crate) const TICK_S: i64 = 5;
/// The floor since the last native attempt that always holds.
pub(crate) const INTERVAL_FLOOR_S: i64 = 5 * 60;
/// Hard cap on native read starts per rolling hour.
pub(crate) const MAX_STARTS_PER_HOUR: usize = 12;
/// One read 60 seconds after a known window resets, and 60 seconds after
/// resume from sleep.
pub(crate) const POST_EVENT_DELAY_S: i64 = 60;
/// Backoff steps on failure or throttling suspicion.
pub(crate) const BACKOFF_STEPS_S: [i64; 4] = [10 * 60, 20 * 60, 40 * 60, 60 * 60];
/// Two reads in a row that left `fetchedAtMs` unmoved while it was already
/// this old mean the server is likely throttling us.
pub(crate) const THROTTLE_AGE_S: i64 = 10 * 60;
/// UnsupportedCli / UnsupportedRoute retry every 60 minutes.
pub(crate) const UNAVAILABLE_RETRY_S: i64 = 60 * 60;
/// The read slot a shared cycle opens for this lane: a regular native read
/// may start only inside `[slot_opened_at_s, slot_opened_at_s + READ_SLOT_S)`.
/// 30 seconds absorbs the jitter between the shared tick and the lane's own
/// eligibility (the 5-minute floor measured from the last attempt start), so
/// a read that becomes due mid-slot still starts in the same cycle.
pub(crate) const READ_SLOT_S: i64 = 30;

/// The CLI cache-lifetime gate for REGULAR reads: a regular native read may
/// start only once the CLI's cache can no longer replay. Measured live on
/// 2026-12-25 with eight control-only reads against the real CLI: the cache
/// lifetime is jittered above the nominal 300 s — true fetches were observed
/// at cache ages 301.0 s and 332.6 s while replays occurred up to 334.5 s —
/// so a read at exactly fetch + 300 s usually replays: it launches
/// claude.exe and returns the old number. 340 s lands past every observed
/// replay age. One-shot events (known reset + 60 s, resume + 60 s) do not
/// wait for this gate, and a replay keeps only the normal 5 min floor — it
/// never moves the fetch anchor, which only a true fetch (or an external
/// server fetch) moves.
pub(crate) const CLI_CACHE_LIFETIME_S: i64 = 340;

/// A scheduling timestamp more than this far in the future is ignored, both
/// when seeding from the persisted state file and in memory after a clock
/// jump: a wrong clock must not block checks for hours.
pub(crate) const FUTURE_SKEW_S: i64 = 300;

/// True when a scheduling timestamp is usable at `now_s`: not more than
/// [`FUTURE_SKEW_S`] ahead of it.
fn schedule_time_valid(t: i64, now_s: i64) -> bool {
    t <= now_s + FUTURE_SKEW_S
}

/// Version of the persisted scheduling-state file.
pub(crate) const SCHEDULE_STATE_VERSION: u32 = 1;

/// The lane scheduling state that survives an app restart. Scheduling
/// metadata only — attempt times, the rolling start log and retry counters;
/// no quota values, file paths or account data.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub(crate) struct PersistedScheduleState {
    pub version: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_attempt_s: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub start_times: Vec<i64>,
    #[serde(default)]
    pub backoff_level: u32,
    #[serde(default)]
    pub consecutive_unmoved: u32,
    #[serde(default)]
    pub unavailable_retry: bool,
}

/// Captures the persistable scheduling state. Pure; the caller persists it
/// outside any lock. Start times older than the rolling hour are dropped.
pub(crate) fn snapshot_schedule_state(lane: &ClaudeLiveLane, now_s: i64) -> PersistedScheduleState {
    PersistedScheduleState {
        version: SCHEDULE_STATE_VERSION,
        last_attempt_s: lane.last_native_attempt_s,
        start_times: lane
            .start_times
            .iter()
            .copied()
            .filter(|t| now_s - *t < 3600)
            .collect(),
        backoff_level: lane.backoff_level,
        consecutive_unmoved: lane.consecutive_unmoved,
        unavailable_retry: lane.unavailable_retry,
    }
}

/// Seeds the lane from persisted state at startup. Future-dated values (more
/// than [`FUTURE_SKEW_S`] ahead) are ignored so a wrong clock cannot block
/// checks for hours; the retry flags only describe a last attempt, so they
/// are seeded only together with a valid one. Pure.
pub(crate) fn seed_lane_from_persisted(
    lane: &mut ClaudeLiveLane,
    persisted: &PersistedScheduleState,
    now_s: i64,
) {
    if persisted.version != SCHEDULE_STATE_VERSION {
        return;
    }
    lane.start_times = persisted
        .start_times
        .iter()
        .copied()
        .filter(|t| schedule_time_valid(*t, now_s) && now_s - *t < 3600)
        .collect();
    if let Some(last_attempt) = persisted
        .last_attempt_s
        .filter(|t| schedule_time_valid(*t, now_s))
    {
        lane.last_native_attempt_s = Some(last_attempt);
        lane.backoff_level = persisted.backoff_level.min(BACKOFF_STEPS_S.len() as u32);
        lane.consecutive_unmoved = persisted.consecutive_unmoved;
        lane.unavailable_retry = persisted.unavailable_retry;
        lane.wire_state = resting_wire_state(lane);
    }
}

// ---------- wire state ----------

/// The `claudeLive.state` wire vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ClaudeLiveState {
    #[default]
    Ok,
    Checking,
    Backoff,
    Unavailable,
}

impl ClaudeLiveState {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            ClaudeLiveState::Ok => "ok",
            ClaudeLiveState::Checking => "checking",
            ClaudeLiveState::Backoff => "backoff",
            ClaudeLiveState::Unavailable => "unavailable",
        }
    }
}

// ---------- lane state ----------

/// The mutable state of the live lane. Everything the scheduling policy
/// needs is here; the policy functions below are pure over this state.
///
/// `Debug` is implemented manually and shows only scheduling metadata —
/// never cache content — because `CacheReading` deliberately derives no
/// `Debug`.
#[derive(Clone, Default)]
pub(crate) struct ClaudeLiveLane {
    /// Last compared metadata stamps (store, receipt, cache).
    pub last_store_stamp: Option<FileStamp>,
    pub last_receipt_stamp: Option<FileStamp>,
    pub last_cache_stamp: Option<FileStamp>,
    /// Last observed statusLine receipt timestamp (epoch seconds).
    pub last_receipt_s: Option<i64>,
    /// Last validated server cache reading from `.claude.json`.
    pub last_cache_reading: Option<CacheReading>,
    /// Fallback server reading from the native `get_usage` response when the
    /// `.claude.json` cache key is missing. Cleared as soon as a real cache
    /// reading is observed.
    pub native_fallback: Option<CacheReading>,
    /// True server fetch instant (epoch seconds): from `.claude.json`
    /// `fetchedAtMs / 1000`, or from a value-changing native fallback when
    /// the cache key is missing.
    pub last_server_fetch_s: Option<i64>,
    /// Last merged windows (stable reset identity, rounding baseline).
    pub merged_five_hour: Option<MergedWindow>,
    pub merged_seven_day: Option<MergedWindow>,
    /// Native read scheduling.
    pub last_native_attempt_s: Option<i64>,
    pub backoff_level: u32,
    /// Start timestamps inside the rolling hour (cap enforcement).
    pub start_times: Vec<i64>,
    /// Reads in a row that left `fetchedAtMs` unmoved.
    pub consecutive_unmoved: u32,
    /// Wire state.
    pub wire_state: ClaudeLiveState,
    /// True while a native read is in flight.
    pub read_in_flight: bool,
    /// When the current read slot opened (a shared cycle started). Regular
    /// native reads may start only inside
    /// `[slot_opened_at_s, slot_opened_at_s + READ_SLOT_S)`. Ephemeral:
    /// never persisted — a slot that outlives a restart is meaningless.
    pub slot_opened_at_s: Option<i64>,
    /// One-shot post-resume target instant (`resume_detected_s + 60`).
    pub resume_at_s: Option<i64>,
    /// Known window reset stamps whose one-shot post-reset read (`r + 60`)
    /// has not fired yet. Retained across window expiry at `r` so the
    /// post-reset read still runs at `r + 60`.
    pub pending_resets: Vec<i64>,
    /// Reset stamps that already fired (or were satisfied by a server fetch
    /// after `r + 60`).
    pub fired_resets: Vec<i64>,
    /// True when the lane is in the "unavailable" retry mode:
    /// UnsupportedCli / UnsupportedRoute retry every 60 min, not backoff.
    pub unavailable_retry: bool,
}

impl ClaudeLiveLane {
    pub(crate) fn new() -> Self {
        Self {
            wire_state: ClaudeLiveState::Ok,
            ..Default::default()
        }
    }
}

impl std::fmt::Debug for ClaudeLiveLane {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Only scheduling metadata: never cache content, never file paths.
        f.debug_struct("ClaudeLiveLane")
            .field("last_receipt_s", &self.last_receipt_s)
            .field("last_server_fetch_s", &self.last_server_fetch_s)
            .field("last_native_attempt_s", &self.last_native_attempt_s)
            .field("backoff_level", &self.backoff_level)
            .field("start_times", &self.start_times)
            .field("consecutive_unmoved", &self.consecutive_unmoved)
            .field("wire_state", &self.wire_state)
            .field("read_in_flight", &self.read_in_flight)
            .field("slot_opened_at_s", &self.slot_opened_at_s)
            .field("resume_at_s", &self.resume_at_s)
            .field("pending_resets", &self.pending_resets)
            .field("unavailable_retry", &self.unavailable_retry)
            .field("has_cache_reading", &self.last_cache_reading.is_some())
            .field("has_native_fallback", &self.native_fallback.is_some())
            .field("has_merged_five_hour", &self.merged_five_hour.is_some())
            .field("has_merged_seven_day", &self.merged_seven_day.is_some())
            .finish()
    }
}

// ---------- pure scheduling policy ----------

/// The non-checking resting wire state derived from the lane's retry/backoff
/// flags. Used whenever a read finishes neutrally (Busy/Cooldown) or on a
/// non-throttled replay so backoff/unavailable states are never silently
/// cleared without a true fetch.
pub(crate) fn resting_wire_state(lane: &ClaudeLiveLane) -> ClaudeLiveState {
    if lane.unavailable_retry {
        ClaudeLiveState::Unavailable
    } else if lane.backoff_level > 0 {
        ClaudeLiveState::Backoff
    } else {
        ClaudeLiveState::Ok
    }
}

/// The current backoff step in seconds, or `None` when not backing off.
pub(crate) fn backoff_step_s(backoff_level: u32) -> Option<i64> {
    if backoff_level == 0 {
        return None;
    }
    let idx = (backoff_level as usize - 1).min(BACKOFF_STEPS_S.len() - 1);
    Some(BACKOFF_STEPS_S[idx])
}

/// True when `now_s` falls inside the lane's open read slot. Pure.
pub(crate) fn in_read_slot(lane: &ClaudeLiveLane, now_s: i64) -> bool {
    lane.slot_opened_at_s.is_some_and(|opened| {
        schedule_time_valid(opened, now_s) && now_s >= opened && now_s - opened < READ_SLOT_S
    })
}

/// The plan for starting a native read inside a freshly opened slot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SlotPlan {
    /// A read is due now: run the lane tick at once.
    StartNow,
    /// A read becomes due at this instant, still inside the slot: wake
    /// precisely then instead of relying on the 5 s metadata tick (which
    /// would drift the start later every cycle until a tick is missed).
    DueAt(i64),
    /// No read can start in this slot.
    NoRead,
}

/// Opens a read slot at `now_s` (a shared cycle started) and plans the read
/// start inside it. Pure over the lane state; the caller spawns the wakeup.
pub(crate) fn open_read_slot(lane: &mut ClaudeLiveLane, now_s: i64) -> SlotPlan {
    lane.slot_opened_at_s = Some(now_s);
    match native_read_decision(lane, now_s, true) {
        NativeReadDecision::Start => SlotPlan::StartNow,
        NativeReadDecision::Wait(secs) if secs > 0 && secs < READ_SLOT_S => {
            SlotPlan::DueAt(now_s + secs)
        }
        _ => SlotPlan::NoRead,
    }
}

/// Earliest instant at which the rolling-hour start cap (12 per hour) allows
/// another start, or `None` when the cap currently allows a start.
pub(crate) fn rolling_cap_ready_at_s(lane: &ClaudeLiveLane, now_s: i64) -> Option<i64> {
    let mut recent: Vec<i64> = lane
        .start_times
        .iter()
        .copied()
        .filter(|t| now_s - *t < 3600 && schedule_time_valid(*t, now_s))
        .collect();
    if recent.len() < MAX_STARTS_PER_HOUR {
        return None;
    }
    recent.sort_unstable();
    let idx = recent.len() - MAX_STARTS_PER_HOUR;
    Some(recent[idx] + 3600)
}

/// True when the rolling-hour start cap allows another native read. Pure.
pub(crate) fn start_cap_allows(lane: &ClaudeLiveLane, now_s: i64) -> bool {
    rolling_cap_ready_at_s(lane, now_s).is_none()
}

/// Prunes the rolling-hour start log. Pure. Starts more than
/// [`FUTURE_SKEW_S`] ahead (a clock that jumped back) are dropped so they
/// cannot hold the cap closed for hours.
pub(crate) fn prune_start_times(lane: &mut ClaudeLiveLane, now_s: i64) {
    lane.start_times
        .retain(|t| now_s - *t < 3600 && schedule_time_valid(*t, now_s));
}

/// The earliest pending one-shot post-reset event (`reset + 60 s`), if any.
/// Resets more than [`FUTURE_SKEW_S`] ahead are ignored so a clock that
/// jumped back cannot push the event hours into the future.
fn earliest_pending_reset_event_s(lane: &ClaudeLiveLane, now_s: i64) -> Option<i64> {
    lane.pending_resets
        .iter()
        .copied()
        .filter(|r| schedule_time_valid(*r, now_s) && !is_reset_in_list(&lane.fired_resets, *r))
        .min()
        .map(|r| r + POST_EVENT_DELAY_S)
}

/// The pending one-shot event instant: the post-resume target, else the
/// earliest pending post-reset event (`reset + 60 s`). One-shot events never
/// gate regular slotted reads — they only allow a start OUTSIDE a slot at
/// their own instant (subject to the safety limits). Pure.
fn one_shot_event_at_s(lane: &ClaudeLiveLane, now_s: i64) -> Option<i64> {
    if let Some(at) = lane
        .resume_at_s
        .filter(|t| schedule_time_valid(*t, now_s))
    {
        return Some(at);
    }
    earliest_pending_reset_event_s(lane, now_s)
}

/// True when a one-shot event (post-resume or post-reset) is due at `now_s`
/// and may start a read outside any slot. Pure.
fn due_one_shot_event_s(lane: &ClaudeLiveLane, now_s: i64) -> bool {
    one_shot_event_at_s(lane, now_s).is_some_and(|at| now_s >= at)
}

/// The ONE function that computes the lane's own eligibility instant for the
/// next native read start, used by BOTH [`native_read_decision`] and
/// [`next_check_at_s`].
///
/// Formula:
/// ```text
/// next = max(
///     resume_at,                       // post-resume gate: waits 60 s after wake
///     last_attempt + 5 min floor,      // always holds once an attempt ran
///     last_attempt + backoff/unavailable,  // 10/20/40/60m backoff or 60m unavailable
///     rolling_cap_ready_at,            // 12 starts per rolling hour
/// )
/// ```
///
/// There is no regular-cadence term: since v0.8.57 the shared runtime cycle
/// is the cadence, and a regular read starts in the cycle's read slot when
/// this eligibility allows it. Regular reads additionally wait for the CLI
/// cache-lifetime gate ([`regular_cache_gate_at_s`]), which is applied on the
/// regular path only — one-shot events never wait for it. Post-reset one-shot
/// events do NOT gate regular reads (they may only start a read outside a
/// slot at `reset + 60 s`, subject to these same limits). Returns `0` when no
/// constraint exists (an initial read is due at the next slot).
pub(crate) fn next_start_at_s(lane: &ClaudeLiveLane, now_s: i64) -> i64 {
    // The post-resume gate: after a wake, reads wait until resume + 60 s.
    let mut next = lane
        .resume_at_s
        .filter(|t| schedule_time_valid(*t, now_s))
        .unwrap_or(0);

    if let Some(last_attempt) = lane
        .last_native_attempt_s
        .filter(|t| schedule_time_valid(*t, now_s))
    {
        next = next.max(last_attempt + INTERVAL_FLOOR_S);
        if lane.unavailable_retry {
            next = next.max(last_attempt + UNAVAILABLE_RETRY_S);
        } else if let Some(step) = backoff_step_s(lane.backoff_level) {
            next = next.max(last_attempt + step);
        }
    }

    if let Some(cap_at) = rolling_cap_ready_at_s(lane, now_s) {
        next = next.max(cap_at);
    }

    next
}

/// The instant the CLI cache-lifetime gate opens for REGULAR reads:
/// `last_server_fetch_s + CLI_CACHE_LIFETIME_S`, or 0 when no server fetch
/// is anchored yet (an initial read is due at the next slot). A fetch anchor
/// more than [`FUTURE_SKEW_S`] ahead of `now_s` (a clock that jumped back)
/// is ignored so it cannot hold the gate closed for hours. One-shot events
/// never wait for this gate. Pure.
pub(crate) fn regular_cache_gate_at_s(lane: &ClaudeLiveLane, now_s: i64) -> i64 {
    lane.last_server_fetch_s
        .filter(|t| schedule_time_valid(*t, now_s))
        .map(|fetch| fetch + CLI_CACHE_LIFETIME_S)
        .unwrap_or(0)
}

/// The shared-tick schedule the lane reads for a truthful
/// `claudeLive.nextCheckAt`: the next expected shared cycle instant (epoch
/// seconds) and the effective tick interval (seconds).
pub(crate) type TickSchedule = (i64, i64);

/// Shared cell between the runtime scheduler and the Claude live engine: the
/// scheduler publishes its current plan here on every wait pass, and the
/// lane reads it when projecting `claudeLive.nextCheckAt`.
#[derive(Default)]
pub(crate) struct TickScheduleCell {
    next: std::sync::Mutex<Option<TickSchedule>>,
}

impl TickScheduleCell {
    pub(crate) fn set(&self, schedule: Option<TickSchedule>) {
        *self.next.lock().unwrap_or_else(|p| p.into_inner()) = schedule;
    }

    pub(crate) fn get(&self) -> Option<TickSchedule> {
        *self.next.lock().unwrap_or_else(|p| p.into_inner())
    }
}

/// Computes the next check instant for the wire (`claudeLive.nextCheckAt`).
///
/// The earliest expected start: the pending one-shot event instant (pushed
/// out by the safety limits — one-shots fire outside a slot at the first
/// metadata tick at/after it), or the first expected shared tick at or after
/// the lane's own eligibility (an open slot that still covers the eligibility
/// instant starts the read there). Returns `None` while a read is in flight
/// (`Checking`) and `None` when nothing is pending and the tick schedule is
/// unknown.
pub(crate) fn next_check_at_s(
    lane: &ClaudeLiveLane,
    now_s: i64,
    schedule: Option<TickSchedule>,
) -> Option<i64> {
    if lane.read_in_flight || lane.wire_state == ClaudeLiveState::Checking {
        return None;
    }
    let safety_at = next_start_at_s(lane, now_s);
    // Regular eligibility also waits for the CLI cache-lifetime gate; the
    // one-shot projection below deliberately does not.
    let eligible_at = safety_at
        .max(regular_cache_gate_at_s(lane, now_s))
        .max(now_s);

    // One-shot start: the pending event instant pushed out by the safety
    // limits (it fires outside a slot at the first metadata tick there).
    let one_shot_at = one_shot_event_at_s(lane, now_s).map(|event| event.max(safety_at));

    // Regular start: an open slot covering the eligibility instant, else the
    // first expected shared tick at or after it.
    let regular_at = {
        let in_covering_slot = lane
            .slot_opened_at_s
            .filter(|t| schedule_time_valid(*t, now_s))
            .is_some_and(|opened| now_s >= opened && eligible_at <= opened + READ_SLOT_S);
        if in_covering_slot {
            Some(eligible_at)
        } else {
            match schedule {
                Some((next_tick_s, interval_s)) => {
                    if next_tick_s >= eligible_at {
                        Some(next_tick_s)
                    } else if interval_s <= 0 {
                        Some(eligible_at)
                    } else {
                        let steps = (eligible_at - next_tick_s + interval_s - 1) / interval_s;
                        Some(next_tick_s + steps * interval_s)
                    }
                }
                None => None,
            }
        }
    };

    match (one_shot_at, regular_at) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

/// The scheduling decision for one tick. Pure over the lane state and the
/// clock; derived directly from [`next_start_at_s`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NativeReadDecision {
    /// Start a native read now.
    Start,
    /// Not starting now. When the lane is eligible but no slot is open and
    /// no one-shot event is due, this is `Wait(0)`: the next shared cycle's
    /// slot starts the read. Otherwise the lane's own eligibility is this
    /// many seconds away.
    Wait(i64),
    /// The lane is disabled (read in flight).
    Disabled,
}

/// Decides whether a native read is due right now. Pure. A regular read
/// starts only inside a read slot, only when [`next_start_at_s`] allows it,
/// and only once the CLI cache-lifetime gate ([`regular_cache_gate_at_s`])
/// has opened — a read inside the gate would just replay the cache.
/// One-shot events (known reset + 60 s, resume + 60 s) may start outside a
/// slot and keep their own eligibility: the safety limits only, never the
/// cache-lifetime gate.
pub(crate) fn native_read_decision(
    lane: &ClaudeLiveLane,
    now_s: i64,
    in_slot: bool,
) -> NativeReadDecision {
    if lane.read_in_flight {
        return NativeReadDecision::Disabled;
    }
    let safety_at = next_start_at_s(lane, now_s);
    // One-shot events keep their own eligibility: safety limits only.
    if due_one_shot_event_s(lane, now_s) {
        return if now_s >= safety_at {
            NativeReadDecision::Start
        } else {
            NativeReadDecision::Wait(safety_at - now_s)
        };
    }
    // Regular path: safety limits AND the CLI cache-lifetime gate.
    let regular_at = safety_at.max(regular_cache_gate_at_s(lane, now_s));
    if now_s < regular_at {
        return NativeReadDecision::Wait(regular_at - now_s);
    }
    if in_slot {
        return NativeReadDecision::Start;
    }
    NativeReadDecision::Wait(0)
}

/// Records a native read start. Consumes any due one-shot events whose target
/// instant has been reached. Mutates the lane.
pub(crate) fn record_start(lane: &mut ClaudeLiveLane, now_s: i64) {
    prune_start_times(lane, now_s);
    lane.start_times.push(now_s);
    lane.last_native_attempt_s = Some(now_s);
    lane.read_in_flight = true;
    lane.wire_state = ClaudeLiveState::Checking;

    if lane.resume_at_s.is_some_and(|at| now_s >= at) {
        lane.resume_at_s = None;
    }
    let due_resets: Vec<i64> = lane
        .pending_resets
        .iter()
        .copied()
        .filter(|r| now_s >= *r + POST_EVENT_DELAY_S)
        .collect();
    for reset in due_resets {
        mark_reset_fired(lane, reset);
    }
}

/// Rolls back an unstarted read when the tool switch turned OFF between
/// deciding to start and spawning the blocking task.
pub(crate) fn cancel_unstarted_read(
    lane: &mut ClaudeLiveLane,
    start_s: i64,
    previous_attempt_s: Option<i64>,
) {
    lane.read_in_flight = false;
    if lane.start_times.last() == Some(&start_s) {
        lane.start_times.pop();
    }
    lane.last_native_attempt_s = previous_attempt_s;
    lane.wire_state = resting_wire_state(lane);
}

/// The classification of a native read failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadFailureKind {
    /// Cooldown or Busy (e.g. the manual button holds the lock): neutral.
    /// No backoff, no state change.
    NotAFailure,
    /// UnsupportedCli or UnsupportedRoute: state "unavailable", retry in
    /// 60 min.
    Unavailable,
    /// Any other failure (including panic/join error): backoff steps.
    Failure,
}

/// Records the outcome of a completed native read (the read ran and the
/// cache was re-read). Mutates the lane.
///
/// * `read_succeeded` — whether the control-only read itself succeeded.
/// * `fetched_at_moved` — whether the cache key's `fetchedAtMs` moved
///   after the read (true fetch) or stayed (replay).
/// * `cache_age_before_read_s` — the age of the server reading BEFORE the
///   read (throttle detection requires >10 min old).
pub(crate) fn record_read_outcome(
    lane: &mut ClaudeLiveLane,
    read_succeeded: bool,
    fetched_at_moved: bool,
    cache_age_before_read_s: i64,
) {
    lane.read_in_flight = false;

    if read_succeeded && fetched_at_moved {
        lane.backoff_level = 0;
        lane.consecutive_unmoved = 0;
        lane.unavailable_retry = false;
        lane.wire_state = ClaudeLiveState::Ok;
        return;
    }
    if read_succeeded && !fetched_at_moved {
        lane.consecutive_unmoved += 1;
        if lane.consecutive_unmoved >= 2 && cache_age_before_read_s > THROTTLE_AGE_S {
            lane.backoff_level = (lane.backoff_level + 1).min(BACKOFF_STEPS_S.len() as u32);
            lane.wire_state = ClaudeLiveState::Backoff;
        } else {
            lane.wire_state = resting_wire_state(lane);
        }
        return;
    }
    // Hard failure: back off.
    lane.backoff_level = (lane.backoff_level + 1).min(BACKOFF_STEPS_S.len() as u32);
    lane.wire_state = ClaudeLiveState::Backoff;
}

/// Records a read failure classified by kind.
pub(crate) fn record_read_failure(lane: &mut ClaudeLiveLane, kind: ReadFailureKind) {
    lane.read_in_flight = false;
    match kind {
        ReadFailureKind::NotAFailure => {
            // Busy / Cooldown are neutral: restore resting state without
            // resetting or escalating backoff.
            lane.wire_state = resting_wire_state(lane);
        }
        ReadFailureKind::Unavailable => {
            lane.unavailable_retry = true;
            lane.backoff_level = 0;
            lane.consecutive_unmoved = 0;
            lane.wire_state = ClaudeLiveState::Unavailable;
        }
        ReadFailureKind::Failure => {
            lane.backoff_level = (lane.backoff_level + 1).min(BACKOFF_STEPS_S.len() as u32);
            lane.wire_state = ClaudeLiveState::Backoff;
        }
    }
}

/// Records an external true server fetch (another Claude Code process updated
/// `.claude.json` with a newer `fetchedAtMs`). Resets backoff, throttle state
/// and unavailable retry mode.
pub(crate) fn note_external_server_fetch(lane: &mut ClaudeLiveLane, fetched_at_s: i64) {
    lane.last_server_fetch_s = Some(fetched_at_s);
    lane.backoff_level = 0;
    lane.consecutive_unmoved = 0;
    lane.unavailable_retry = false;
    if !lane.read_in_flight {
        lane.wire_state = ClaudeLiveState::Ok;
    }
    if lane.resume_at_s.is_some_and(|at| fetched_at_s >= at) {
        lane.resume_at_s = None;
    }
    let satisfied: Vec<i64> = lane
        .pending_resets
        .iter()
        .copied()
        .filter(|r| fetched_at_s >= *r + POST_EVENT_DELAY_S)
        .collect();
    for reset in satisfied {
        mark_reset_fired(lane, reset);
    }
}

/// Notes a resume from sleep: the post-resume read fires 60 s later.
pub(crate) fn note_resume(lane: &mut ClaudeLiveLane, now_s: i64) {
    lane.resume_at_s = Some(now_s + POST_EVENT_DELAY_S);
}

fn is_reset_in_list(list: &[i64], reset_s: i64) -> bool {
    list.iter()
        .any(|existing| (*existing - reset_s).abs() <= SAME_WINDOW_TOLERANCE_S)
}

/// Remembers an observed window reset timestamp so its one-shot post-reset
/// read (`reset + 60 s`) still fires after the expired window leaves the
/// display at `reset`.
pub(crate) fn note_known_reset(lane: &mut ClaudeLiveLane, reset_s: i64, now_s: i64) {
    // Drop stale pending resets older than a day.
    lane.pending_resets.retain(|r| *r > now_s - 86_400);
    if is_reset_in_list(&lane.fired_resets, reset_s)
        || is_reset_in_list(&lane.pending_resets, reset_s)
    {
        return;
    }
    lane.pending_resets.push(reset_s);
}

/// Marks a reset as having fired its post-reset read. Mutates the lane.
pub(crate) fn mark_reset_fired(lane: &mut ClaudeLiveLane, reset_s: i64) {
    lane.pending_resets
        .retain(|r| (*r - reset_s).abs() > SAME_WINDOW_TOLERANCE_S);
    if !is_reset_in_list(&lane.fired_resets, reset_s) {
        lane.fired_resets.push(reset_s);
    }
    // Bound the list: resets older than a day are never relevant again.
    lane.fired_resets
        .retain(|r| *r > reset_s - 86_400 || *r == reset_s);
}

#[cfg(test)]
#[path = "claude_live_lane_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "claude_live_lane_sim_tests.rs"]
mod sim_tests;
