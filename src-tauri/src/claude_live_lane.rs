//! The Claude live lane: scheduling and state machine for keeping the
//! Claude Code quota entry current without waiting for a statusLine hook.
//!
//! The lane runs inside the shared runtime and is active only while the
//! Claude Code tool switch is ON. It has two jobs:
//!
//! * **Change detection.** Every 5 seconds it compares only the metadata
//!   (mtime, size) of the statusLine store, its receipt and `.claude.json`.
//!   On change it re-reads, recomputes the merged Claude entry and publishes
//!   it immediately through the normal seq/revision path — without running
//!   other providers. No file-watcher dependency; no publish when the
//!   content is equal.
//! * **Native read scheduling.** When the newest server reading is older
//!   than the current interval, it starts one control-only `get_usage` read
//!   of the installed Claude Code (the owner approved this on 2026-12-25).
//!   The read never runs on the async runtime's worker threads and shares
//!   the attempt lock with the manual button.
//!
//! All scheduling decisions are pure functions of the lane state and the
//! clock, so the whole policy is unit-tested with a fake clock. The lane
//! reads no credential and never opens `.credentials.json`; when a route
//! override is present the server lane is disabled entirely.

use crate::claude_live::MergedWindow;
use crate::claude_usage_cache::{CacheReading, FileStamp};

// ---------- intervals ----------

/// Metadata comparison tick.
pub(crate) const TICK_S: i64 = 5;
/// Active window: something moved within this span means the 5-minute
/// interval applies.
pub(crate) const ACTIVE_WINDOW_S: i64 = 15 * 60;
/// The first idle hour uses the 15-minute interval; after it, 30 minutes.
pub(crate) const FIRST_IDLE_HOUR_S: i64 = 3600;
/// Intervals.
pub(crate) const INTERVAL_ACTIVE_S: i64 = 5 * 60;
pub(crate) const INTERVAL_IDLE_FIRST_HOUR_S: i64 = 15 * 60;
pub(crate) const INTERVAL_IDLE_LATER_S: i64 = 30 * 60;
/// At or above this used percentage the interval is never slower than 10
/// minutes.
pub(crate) const HIGH_USAGE_PERCENT: f64 = 80.0;
pub(crate) const INTERVAL_HIGH_USAGE_S: i64 = 10 * 60;
/// The floor that always holds.
pub(crate) const INTERVAL_FLOOR_S: i64 = 5 * 60;
/// Hard cap on native read starts per rolling hour.
pub(crate) const MAX_STARTS_PER_HOUR: usize = 12;
/// One read 60 seconds after a displayed window resets, and 60 seconds
/// after resume from sleep.
pub(crate) const POST_EVENT_DELAY_S: i64 = 60;
/// Backoff steps on failure or throttling suspicion.
pub(crate) const BACKOFF_STEPS_S: [i64; 4] = [10 * 60, 20 * 60, 40 * 60, 60 * 60];
/// Two reads in a row that left `fetchedAtMs` unmoved while it was already
/// this old mean the server is likely throttling us.
pub(crate) const THROTTLE_AGE_S: i64 = 10 * 60;
/// S5: UnsupportedCli/UnsupportedRoute retry every 60 minutes.
pub(crate) const UNAVAILABLE_RETRY_S: i64 = 60 * 60;

// ---------- wire state ----------

/// The `claudeLive.state` wire vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum ClaudeLiveState {
    Ok,
    Checking,
    Backoff,
    #[default]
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
    /// Last validated server cache reading.
    pub last_cache_reading: Option<CacheReading>,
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
    /// Activity tracking: the last time an EXTERNAL change moved a
    /// percentage, the statusLine receipt, or fetchedAtMs. Our own reads
    /// never set this (S2). Idleness is derived from this and the clock
    /// (S3); there is no separate idle-since field.
    pub last_activity_s: Option<i64>,
    /// Wire state.
    pub wire_state: ClaudeLiveState,
    pub next_check_at_s: Option<i64>,
    /// True while a native read is in flight (shared lock with manual).
    pub read_in_flight: bool,
    /// Set when a resume-from-sleep was detected; consumes one post-event
    /// read 60 s later (S4).
    pub resume_pending: bool,
    /// The instant the resume was detected; the post-resume read fires at
    /// resume_detected_s + POST_EVENT_DELAY_S.
    pub resume_detected_s: Option<i64>,
    /// Reset stamps that already fired their post-reset read (S4).
    pub fired_resets: Vec<i64>,
    /// True when the lane is in the "unavailable" retry mode (S5):
    /// UnsupportedCli/UnsupportedRoute retry every 60 min, not backoff.
    pub unavailable_retry: bool,
}

impl ClaudeLiveLane {
    pub(crate) fn new() -> Self {
        Self {
            wire_state: ClaudeLiveState::Unavailable,
            ..Default::default()
        }
    }
}

impl std::fmt::Debug for ClaudeLiveLane {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Only scheduling metadata: never cache content, never file paths.
        f.debug_struct("ClaudeLiveLane")
            .field("last_native_attempt_s", &self.last_native_attempt_s)
            .field("backoff_level", &self.backoff_level)
            .field("start_times", &self.start_times)
            .field("consecutive_unmoved", &self.consecutive_unmoved)
            .field("last_activity_s", &self.last_activity_s)
            .field("wire_state", &self.wire_state)
            .field("next_check_at_s", &self.next_check_at_s)
            .field("read_in_flight", &self.read_in_flight)
            .field("resume_pending", &self.resume_pending)
            .field("unavailable_retry", &self.unavailable_retry)
            .field("has_cache_reading", &self.last_cache_reading.is_some())
            .field("has_merged_five_hour", &self.merged_five_hour.is_some())
            .field("has_merged_seven_day", &self.merged_seven_day.is_some())
            .finish()
    }
}

// ---------- pure scheduling policy ----------

/// The base interval for the current activity level. Pure. Idleness is
/// derived from `last_activity_s` and the clock (S3): there is no separate
/// idle-since field that could go stale.
pub(crate) fn base_interval_s(lane: &ClaudeLiveLane, now_s: i64) -> i64 {
    let Some(activity) = lane.last_activity_s else {
        // No external activity recorded yet: treat as the first idle hour.
        return INTERVAL_IDLE_FIRST_HOUR_S;
    };
    let since_activity = now_s - activity;
    if since_activity < ACTIVE_WINDOW_S {
        return INTERVAL_ACTIVE_S;
    }
    if since_activity < ACTIVE_WINDOW_S + FIRST_IDLE_HOUR_S {
        return INTERVAL_IDLE_FIRST_HOUR_S;
    }
    INTERVAL_IDLE_LATER_S
}

/// The effective interval after the high-usage cap, the floor, the
/// unavailable-retry mode and the backoff. Pure.
pub(crate) fn effective_interval_s(
    lane: &ClaudeLiveLane,
    now_s: i64,
    max_used_percent: f64,
) -> i64 {
    // S5: UnsupportedCli/UnsupportedRoute retry every 60 min, not backoff.
    if lane.unavailable_retry {
        return UNAVAILABLE_RETRY_S;
    }
    let mut interval = base_interval_s(lane, now_s);
    if max_used_percent >= HIGH_USAGE_PERCENT {
        interval = interval.min(INTERVAL_HIGH_USAGE_S);
    }
    interval = interval.max(INTERVAL_FLOOR_S);
    if lane.backoff_level > 0 {
        let step = BACKOFF_STEPS_S
            .get(lane.backoff_level as usize - 1)
            .copied()
            .unwrap_or(BACKOFF_STEPS_S[BACKOFF_STEPS_S.len() - 1]);
        interval = interval.max(step);
    }
    interval
}

/// True when the rolling-hour start cap allows another native read. Pure.
pub(crate) fn start_cap_allows(lane: &ClaudeLiveLane, now_s: i64) -> bool {
    let recent = lane
        .start_times
        .iter()
        .filter(|t| now_s - **t < 3600)
        .count();
    recent < MAX_STARTS_PER_HOUR
}

/// Prunes the rolling-hour start log. Pure.
pub(crate) fn prune_start_times(lane: &mut ClaudeLiveLane, now_s: i64) {
    lane.start_times.retain(|t| now_s - *t < 3600);
}

/// The scheduling decision for one tick. Pure over the lane state and the
/// clock; the caller executes the decision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NativeReadDecision {
    /// Start a native read now.
    Start,
    /// Not due; the next eligible instant is this many seconds away.
    Wait(i64),
    /// The lane is disabled (route override, switch off, read in flight).
    Disabled,
}

/// Decides whether a native read is due. Pure.
///
/// * `newest_server_observation_s` — the true observation time of the
///   newest server reading (the cache `fetchedAtMs`), or of the newest
///   displayed window when no server reading exists.
/// * `max_used_percent` — the highest used percentage across displayed
///   windows (drives the >=80% cap).
/// * `reset_due_s` — a displayed window reset that passed and has not
///   fired its post-reset read yet (S4).
pub(crate) fn native_read_decision(
    lane: &ClaudeLiveLane,
    now_s: i64,
    newest_server_observation_s: i64,
    max_used_percent: f64,
    reset_due_s: Option<i64>,
) -> NativeReadDecision {
    if lane.read_in_flight {
        return NativeReadDecision::Disabled;
    }

    // S4: post-event reads fire ONCE per reset and ONCE per resume, 60 s
    // after the event. They never bypass the floor, the backoff or the cap;
    // if the floor blocks, the read runs at the floor.
    let post_event_due = lane.resume_pending
        && lane
            .resume_detected_s
            .is_some_and(|detected| now_s >= detected + POST_EVENT_DELAY_S)
        || reset_due_s.is_some_and(|reset| {
            now_s >= reset + POST_EVENT_DELAY_S && !lane.fired_resets.contains(&reset)
        });

    // The floor since the last attempt always holds, for post-event reads
    // too (S4).
    let floor_remaining = lane
        .last_native_attempt_s
        .map(|last| (INTERVAL_FLOOR_S - (now_s - last)).max(0))
        .unwrap_or(0);

    if post_event_due {
        if !start_cap_allows(lane, now_s) {
            let oldest = lane
                .start_times
                .iter()
                .filter(|t| now_s - **t < 3600)
                .min()
                .copied()
                .unwrap_or(now_s);
            return NativeReadDecision::Wait((oldest + 3600 - now_s).max(TICK_S));
        }
        if floor_remaining > 0 {
            // The floor blocks the post-event read: run at the floor.
            return NativeReadDecision::Wait(floor_remaining);
        }
        // Backoff still applies to post-event reads (S4).
        if lane.backoff_level > 0 && !lane.unavailable_retry {
            let interval = effective_interval_s(lane, now_s, max_used_percent);
            let age = now_s - newest_server_observation_s;
            if age < interval {
                return NativeReadDecision::Wait(interval - age);
            }
        }
        return NativeReadDecision::Start;
    }

    // Regular scheduling: start only when the newest server reading is
    // older than the effective interval.
    let interval = effective_interval_s(lane, now_s, max_used_percent);
    let age = now_s - newest_server_observation_s;
    if age < interval {
        return NativeReadDecision::Wait(interval - age);
    }
    if floor_remaining > 0 {
        return NativeReadDecision::Wait(floor_remaining);
    }
    if !start_cap_allows(lane, now_s) {
        let oldest = lane
            .start_times
            .iter()
            .filter(|t| now_s - **t < 3600)
            .min()
            .copied()
            .unwrap_or(now_s);
        return NativeReadDecision::Wait((oldest + 3600 - now_s).max(TICK_S));
    }
    NativeReadDecision::Start
}

/// Records a native read start. Mutates the lane.
pub(crate) fn record_start(lane: &mut ClaudeLiveLane, now_s: i64) {
    prune_start_times(lane, now_s);
    lane.start_times.push(now_s);
    lane.last_native_attempt_s = Some(now_s);
    lane.read_in_flight = true;
    lane.wire_state = ClaudeLiveState::Checking;
}

/// The classification of a native read failure (S5).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ReadFailureKind {
    /// Cooldown or Busy (the manual button holds the lock): NOT a failure.
    /// No backoff, no state change.
    NotAFailure,
    /// UnsupportedCli or UnsupportedRoute: state "unavailable", retry every
    /// 60 min.
    Unavailable,
    /// Any other failure: backoff steps.
    Failure,
}

/// Records the outcome of a completed native read (the read ran and the
/// cache was re-read). Mutates the lane.
///
/// * `read_succeeded` — whether the control-only read itself succeeded.
/// * `fetched_at_moved` — whether the cache key's `fetchedAtMs` moved
///   after the read (true fetch) or stayed (replay).
/// * `cache_age_before_read_s` — the age of the cache reading BEFORE the
///   read (S6: throttle detection uses this, not a stale last-fetched
///   field).
///
/// S2: our own reads never set `last_activity_s`. Activity is only external
/// changes detected by the tick.
pub(crate) fn record_read_outcome(
    lane: &mut ClaudeLiveLane,
    now_s: i64,
    read_succeeded: bool,
    fetched_at_moved: bool,
    cache_age_before_read_s: i64,
) {
    let _ = now_s;
    lane.read_in_flight = false;
    lane.resume_pending = false;
    lane.resume_detected_s = None;

    if read_succeeded && fetched_at_moved {
        // True fetch: reset backoff and throttle counter. S2: does NOT set
        // last_activity_s — our own read is not external activity.
        lane.backoff_level = 0;
        lane.consecutive_unmoved = 0;
        lane.unavailable_retry = false;
        lane.wire_state = ClaudeLiveState::Ok;
        return;
    }
    if read_succeeded && !fetched_at_moved {
        // Replay: the cache key did not move.
        lane.consecutive_unmoved += 1;
        // S6: throttle detection uses the cache age BEFORE the read.
        if lane.consecutive_unmoved >= 2 && cache_age_before_read_s > THROTTLE_AGE_S {
            lane.backoff_level =
                (lane.backoff_level + 1).min(BACKOFF_STEPS_S.len() as u32);
            lane.wire_state = ClaudeLiveState::Backoff;
        } else {
            lane.wire_state = ClaudeLiveState::Ok;
        }
        return;
    }
    // Hard failure: back off.
    lane.backoff_level = (lane.backoff_level + 1).min(BACKOFF_STEPS_S.len() as u32);
    lane.wire_state = ClaudeLiveState::Backoff;
}

/// Records a hard read failure classified by kind (S5). Use this when the
/// read could not run at all (cooldown, busy, unsupported CLI/route).
pub(crate) fn record_read_failure(lane: &mut ClaudeLiveLane, kind: ReadFailureKind) {
    lane.read_in_flight = false;
    lane.resume_pending = false;
    lane.resume_detected_s = None;
    match kind {
        ReadFailureKind::NotAFailure => {
            // Cooldown/Busy: the manual button holds the lock. Not a
            // failure: no backoff, no state change.
            lane.wire_state = ClaudeLiveState::Ok;
        }
        ReadFailureKind::Unavailable => {
            // S5: UnsupportedCli/UnsupportedRoute: state "unavailable",
            // retry every 60 min.
            lane.unavailable_retry = true;
            lane.wire_state = ClaudeLiveState::Unavailable;
            lane.backoff_level = 0;
            lane.consecutive_unmoved = 0;
        }
        ReadFailureKind::Failure => {
            lane.backoff_level = (lane.backoff_level + 1).min(BACKOFF_STEPS_S.len() as u32);
            lane.wire_state = ClaudeLiveState::Backoff;
        }
    }
}

/// Notes external activity (a percentage, receipt or fetchedAt moved by a
/// process other than our own read). Mutates the lane. S2.
pub(crate) fn note_activity(lane: &mut ClaudeLiveLane, now_s: i64) {
    lane.last_activity_s = Some(now_s);
}

/// Notes a resume from sleep: the post-resume read fires 60 s later (S4).
pub(crate) fn note_resume(lane: &mut ClaudeLiveLane, now_s: i64) {
    lane.resume_pending = true;
    lane.resume_detected_s = Some(now_s);
}

/// Marks a reset as having fired its post-reset read (S4). Mutates the lane.
pub(crate) fn mark_reset_fired(lane: &mut ClaudeLiveLane, reset_s: i64) {
    if !lane.fired_resets.contains(&reset_s) {
        lane.fired_resets.push(reset_s);
    }
    // Bound the list: resets older than a day are never relevant again.
    lane.fired_resets.retain(|r| *r > reset_s - 86_400 || *r == reset_s);
}

/// Computes the next check instant for the wire. Pure.
pub(crate) fn next_check_at_s(lane: &ClaudeLiveLane, now_s: i64, max_used_percent: f64) -> i64 {
    let interval = effective_interval_s(lane, now_s, max_used_percent);
    match lane.last_native_attempt_s {
        Some(last) => last + interval,
        None => now_s + interval,
    }
}

#[cfg(test)]
#[path = "claude_live_lane_tests.rs"]
mod tests;
