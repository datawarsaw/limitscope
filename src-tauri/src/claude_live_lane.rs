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
//!   changed — without running other providers.
//! * **Native read scheduling.** One function, [`next_start_at_s`], computes
//!   the next eligible start instant and drives both [`native_read_decision`]
//!   and `claudeLive.nextCheckAt`:
//!   `next = max(first_term, last_attempt + 5 min floor, last_attempt + backoff/unavailable step, rolling cap of 12/hr)`
//!   where `first_term` is the cadence time from the last true server fetch
//!   (or replay attempt), optionally replaced by a one-shot event
//!   (`known reset + 60 s` or `resume + 60 s`).
//!
//! All scheduling decisions are pure functions of the lane state and the
//! clock, so the whole policy is unit-tested with a fake clock. The lane
//! reads no credential and never opens `.credentials.json`.

use crate::claude_live::{MergedWindow, SAME_WINDOW_TOLERANCE_S};
use crate::claude_usage_cache::{CacheReading, FileStamp};

// ---------- intervals ----------

/// Metadata comparison tick.
pub(crate) const TICK_S: i64 = 5;
/// Active window: external activity within this span means the 5-minute
/// interval applies.
pub(crate) const ACTIVE_WINDOW_S: i64 = 15 * 60;
/// The first idle hour uses the 15-minute interval; after it, 30 minutes.
pub(crate) const FIRST_IDLE_HOUR_S: i64 = 3600;
/// Regular intervals.
pub(crate) const INTERVAL_ACTIVE_S: i64 = 5 * 60;
pub(crate) const INTERVAL_IDLE_FIRST_HOUR_S: i64 = 15 * 60;
pub(crate) const INTERVAL_IDLE_LATER_S: i64 = 30 * 60;
/// At or above this used percentage the regular interval is never slower
/// than 10 minutes.
pub(crate) const HIGH_USAGE_PERCENT: f64 = 80.0;
pub(crate) const INTERVAL_HIGH_USAGE_S: i64 = 10 * 60;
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
    /// Timestamp of the last native attempt that ended in a replay
    /// (`fetchedAtMs` unmoved). Ensures a replay never retries sooner than
    /// the regular interval from that attempt. Cleared on any true fetch.
    pub last_replay_attempt_s: Option<i64>,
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
    /// Activity tracking: the last time a shown percentage changed, the
    /// statusLine receipt moved, or `fetchedAtMs` moved outside our own read.
    pub last_activity_s: Option<i64>,
    /// First observation instant when `last_activity_s` is `None`, so an
    /// idle startup still transitions from 15 min to 30 min after one hour.
    pub idle_origin_s: Option<i64>,
    /// Wire state.
    pub wire_state: ClaudeLiveState,
    /// True while a native read is in flight.
    pub read_in_flight: bool,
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
            .field("last_replay_attempt_s", &self.last_replay_attempt_s)
            .field("last_native_attempt_s", &self.last_native_attempt_s)
            .field("backoff_level", &self.backoff_level)
            .field("start_times", &self.start_times)
            .field("consecutive_unmoved", &self.consecutive_unmoved)
            .field("last_activity_s", &self.last_activity_s)
            .field("idle_origin_s", &self.idle_origin_s)
            .field("wire_state", &self.wire_state)
            .field("read_in_flight", &self.read_in_flight)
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

/// Applies the >=80% high-usage cap and 5-minute floor to a regular interval.
fn capped_regular_interval_s(base_s: i64, max_used_percent: f64) -> i64 {
    let capped = if max_used_percent >= HIGH_USAGE_PERCENT {
        base_s.min(INTERVAL_HIGH_USAGE_S)
    } else {
        base_s
    };
    capped.max(INTERVAL_FLOOR_S)
}

/// The base interval for the current activity level at `now_s`. Pure.
pub(crate) fn base_interval_s(lane: &ClaudeLiveLane, now_s: i64) -> i64 {
    if let Some(activity) = lane.last_activity_s {
        let since_activity = now_s - activity;
        if since_activity < ACTIVE_WINDOW_S {
            return INTERVAL_ACTIVE_S;
        }
        if since_activity < ACTIVE_WINDOW_S + FIRST_IDLE_HOUR_S {
            return INTERVAL_IDLE_FIRST_HOUR_S;
        }
        return INTERVAL_IDLE_LATER_S;
    }
    if let Some(origin) = lane.idle_origin_s {
        if now_s - origin >= FIRST_IDLE_HOUR_S {
            return INTERVAL_IDLE_LATER_S;
        }
    }
    INTERVAL_IDLE_FIRST_HOUR_S
}

/// The earliest regular-cadence instant `t` at which `t >= anchor + interval(t)`,
/// where `anchor = max(last_server_fetch_s, last_replay_attempt_s)`.
///
/// Computing the fixed point over the 3-step piecewise-constant interval makes
/// Extra seconds added to the server-fetch anchor only, in
/// [`regular_cadence_at_s`]. Measured live on 2026-12-25 with eight
/// control-only reads against the real CLI: the CLI's cache lifetime is
/// jittered above the nominal 300 s — true fetches were observed at cache
/// ages 301.0 s and 332.6 s while replays occurred up to 334.5 s — so a
/// check scheduled at exactly fetch + interval can replay and cost an extra
/// interval. The margin lands the regular check past every observed replay
/// age. The replay anchor is deliberately not margined: a replay already
/// proves the cache was still fresh at that attempt.
pub(crate) const FETCH_ANCHOR_MARGIN_S: i64 = 60;

/// the result independent of `now_s`: `nextCheckAt` does not drift on idle
/// ticks and predicts the exact instant the next read will actually start.
/// Returns `None` when neither a server fetch nor a replay attempt exists yet
/// (meaning an initial read is due immediately). Anchors more than
/// [`FUTURE_SKEW_S`] ahead of `now_s` are ignored: after a clock jump back
/// they would otherwise push the cadence hours into the future. The server
/// fetch anchor carries [`FETCH_ANCHOR_MARGIN_S`]; the replay anchor does not.
fn regular_cadence_at_s(lane: &ClaudeLiveLane, now_s: i64, max_used_percent: f64) -> Option<i64> {
    let fetch = lane.last_server_fetch_s.filter(|t| schedule_time_valid(*t, now_s));
    let replay = lane
        .last_replay_attempt_s
        .filter(|t| schedule_time_valid(*t, now_s));
    let anchor = match (fetch, replay) {
        (Some(fetch), Some(replay)) => (fetch + FETCH_ANCHOR_MARGIN_S).max(replay),
        (Some(fetch), None) => fetch + FETCH_ANCHOR_MARGIN_S,
        (None, Some(replay)) => replay,
        (None, None) => return None,
    };

    let active_step = capped_regular_interval_s(INTERVAL_ACTIVE_S, max_used_percent);
    let idle1_step = capped_regular_interval_s(INTERVAL_IDLE_FIRST_HOUR_S, max_used_percent);
    let idle2_step = capped_regular_interval_s(INTERVAL_IDLE_LATER_S, max_used_percent);

    if let Some(activity) = lane.last_activity_s {
        let t_active = anchor + active_step;
        if t_active < activity + ACTIVE_WINDOW_S {
            return Some(t_active);
        }
        let t_idle1 = anchor + idle1_step;
        if t_idle1 < activity + ACTIVE_WINDOW_S + FIRST_IDLE_HOUR_S {
            return Some(t_idle1);
        }
        return Some(anchor + idle2_step);
    }

    if let Some(origin) = lane.idle_origin_s {
        let t_idle1 = anchor + idle1_step;
        if t_idle1 < origin + FIRST_IDLE_HOUR_S {
            return Some(t_idle1);
        }
        return Some(anchor + idle2_step);
    }

    Some(anchor + idle1_step)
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

/// The ONE function that computes the next eligible native read start time,
/// used by BOTH [`native_read_decision`] and [`next_check_at_s`].
///
/// Formula:
/// ```text
/// next = max(
///     first_term,                          // regular cadence, or one-shot event
///     last_attempt + 5 min floor,          // always holds once an attempt ran
///     last_attempt + backoff/unavailable,  // 10/20/40/60m backoff or 60m unavailable
///     rolling_cap_ready_at,                // 12 starts per rolling hour
/// )
/// ```
///
/// One-shot events (`known reset + 60 s`, `resume + 60 s`) may replace ONLY
/// the first term — they never bypass the floor, backoff, unavailable retry
/// or rolling cap.
///
/// Returns `0` when an initial read is due immediately (no prior fetch, no
/// replay, no attempt, no pending event).
pub(crate) fn next_start_at_s(
    lane: &ClaudeLiveLane,
    now_s: i64,
    max_used_percent: f64,
) -> i64 {
    let regular_at = regular_cadence_at_s(lane, now_s, max_used_percent);
    let first_term = if let Some(resume_at) = lane
        .resume_at_s
        .filter(|t| schedule_time_valid(*t, now_s))
    {
        // Post-resume one-shot event replaces the first term: waits 60 s
        // after wake before running a read, and runs earlier than idle cadence.
        resume_at
    } else if let Some(reset_event_at) = earliest_pending_reset_event_s(lane, now_s) {
        // Post-reset one-shot event replaces the first term when it arrives
        // earlier than regular cadence (never delays an earlier regular check).
        match regular_at {
            Some(reg) => reg.min(reset_event_at),
            None => reset_event_at,
        }
    } else {
        regular_at.unwrap_or(0)
    };

    let mut next = first_term;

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

/// Computes the next check instant for the wire (`claudeLive.nextCheckAt`),
/// directly from [`next_start_at_s`]. Returns `None` while a read is in
/// flight (`Checking`) or before any schedule anchor exists (`next == 0`).
pub(crate) fn next_check_at_s(
    lane: &ClaudeLiveLane,
    now_s: i64,
    max_used_percent: f64,
) -> Option<i64> {
    if lane.read_in_flight || lane.wire_state == ClaudeLiveState::Checking {
        return None;
    }
    let next = next_start_at_s(lane, now_s, max_used_percent);
    (next > 0).then_some(next)
}

/// The scheduling decision for one tick. Pure over the lane state and the
/// clock; derived directly from [`next_start_at_s`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NativeReadDecision {
    /// Start a native read now.
    Start,
    /// Not due; the next eligible instant is this many seconds away.
    Wait(i64),
    /// The lane is disabled (read in flight).
    Disabled,
}

/// Decides whether a native read is due right now. Pure.
pub(crate) fn native_read_decision(
    lane: &ClaudeLiveLane,
    now_s: i64,
    max_used_percent: f64,
) -> NativeReadDecision {
    if lane.read_in_flight {
        return NativeReadDecision::Disabled;
    }
    let next_at = next_start_at_s(lane, now_s, max_used_percent);
    if now_s >= next_at {
        NativeReadDecision::Start
    } else {
        NativeReadDecision::Wait(next_at - now_s)
    }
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
///
/// Our own reads never set `last_activity_s` here; the caller notes activity
/// only if a shown percentage or statusLine receipt changed.
pub(crate) fn record_read_outcome(
    lane: &mut ClaudeLiveLane,
    now_s: i64,
    read_succeeded: bool,
    fetched_at_moved: bool,
    cache_age_before_read_s: i64,
) {
    lane.read_in_flight = false;

    if read_succeeded && fetched_at_moved {
        lane.backoff_level = 0;
        lane.consecutive_unmoved = 0;
        lane.unavailable_retry = false;
        lane.last_replay_attempt_s = None;
        lane.wire_state = ClaudeLiveState::Ok;
        return;
    }
    if read_succeeded && !fetched_at_moved {
        let attempt_s = lane.last_native_attempt_s.unwrap_or(now_s);
        lane.last_replay_attempt_s = Some(attempt_s);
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
/// `.claude.json` with a newer `fetchedAtMs`). Resets backoff, throttle state,
/// replay anchor and unavailable retry mode.
pub(crate) fn note_external_server_fetch(lane: &mut ClaudeLiveLane, fetched_at_s: i64) {
    lane.last_server_fetch_s = Some(fetched_at_s);
    lane.last_replay_attempt_s = None;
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

/// Notes external activity (shown percentage changed, statusLine receipt
/// moved, or `fetchedAtMs` moved outside our own read). Mutates the lane.
pub(crate) fn note_activity(lane: &mut ClaudeLiveLane, now_s: i64) {
    lane.last_activity_s = Some(now_s);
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
