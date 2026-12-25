//! Runtime integration for the Claude live lane.
//!
//! This module wires the pure pieces together inside the shared runtime:
//!
//! * [`ClaudeLiveLane`] state (scheduling, backoff, caps) lives in a
//!   process-wide mutex, the same pattern `claude_cli.rs` uses for its
//!   attempt lock. The provider fetch closure and the 5-second metadata
//!   tick both access it.
//! * [`compute_merged_entry`] reads the statusLine store, its receipt and
//!   the `.claude.json` cache key, merges them per window through
//!   [`claude_live::merge_pair`] and projects the result onto the common
//!   provider contract with the `claudeLive` wire field.
//! * [`tick`] is the 5-second lane pass: it compares only file metadata,
//!   re-reads on change, decides whether a native read is due, and returns
//!   what the caller should publish or start.
//!
//! The lane is active only while the Claude Code tool switch is ON and no
//! route override disables the server lane. When inactive, nothing is
//! stated, read or started — the old passive-only behaviour is untouched.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};

use chrono::{DateTime, SecondsFormat, Utc};

use crate::claude_live::{merge_pair, MergeOutcome, MergeSource, MergedWindow};
use crate::claude_live_lane::{
   native_read_decision, next_check_at_s, note_activity, note_idle, record_read_outcome,
    record_start, ClaudeLiveLane, ClaudeLiveState, NativeReadDecision,
};
use crate::claude_usage_cache::{
    cache_path, file_stamp, read_cache, CacheReading, FileStamp,
};

/// The process-wide lane state. The provider fetch closure and the
/// metadata tick share it; the mutex is never held across a file read or a
/// process start.
fn lane_cell() -> &'static Mutex<ClaudeLiveLane> {
    static LANE: OnceLock<Mutex<ClaudeLiveLane>> = OnceLock::new();
    LANE.get_or_init(|| Mutex::new(ClaudeLiveLane::new()))
}

/// Runs `f` with the lane locked. The lock is never held across I/O.
pub(crate) fn with_lane<R>(f: impl FnOnce(&mut ClaudeLiveLane) -> R) -> R {
    let mutex = lane_cell();
    let mut lane = mutex.lock().unwrap_or_else(|p| p.into_inner());
    f(&mut lane)
}

/// True when the server lane is enabled: the cache path resolves (no route
/// override) and the caller asserts the tool switch is ON.
pub(crate) fn server_lane_enabled() -> bool {
    cache_path().is_some()
}

// ---------- source reading ----------

/// Everything the merge needs, read from disk in one pass. File content is
/// never retained beyond the validated readings.
pub(crate) struct ClaudeSources {
    pub statusline: crate::claude_statusline::StoreRead,
    pub receipt: Option<i64>,
    pub five_hour_confirmation: Option<crate::claude_statusline::FiveHourConfirmation>,
    pub cache: Option<CacheReading>,
    pub cache_stamp: Option<FileStamp>,
    pub store_stamp: Option<FileStamp>,
    pub receipt_stamp: Option<FileStamp>,
}

/// Reads all three sources. The cache read is skipped when the server lane
/// is disabled (route override present).
pub(crate) fn read_sources(now: DateTime<Utc>) -> ClaudeSources {
    let now_s = now.timestamp();
    let data_dir = crate::claude_statusline::data_dir();
    let (statusline, receipt, five_hour_confirmation, store_stamp, receipt_stamp) =
        match &data_dir {
            Some(dir) => {
                let store = crate::claude_statusline::read_store(dir, now_s);
                let (receipt, confirmation) =
                    crate::claude_statusline::read_receipt_info(dir, now_s);
                let store_stamp = file_stamp(&crate::claude_statusline::store_path(dir));
                let receipt_stamp = file_stamp(&dir.join("claude-statusline-receipt-v1.json"));
                (store, receipt, confirmation, store_stamp, receipt_stamp)
            }
            None => (
                crate::claude_statusline::StoreRead::Missing,
                None,
                None,
                None,
                None,
            ),
        };
    let (cache, cache_stamp) = match cache_path() {
        Some(path) => (read_cache(&path, now_s), file_stamp(&path)),
        None => (None, None),
    };
    ClaudeSources {
        statusline,
        receipt,
        five_hour_confirmation,
        cache,
        cache_stamp,
        store_stamp,
        receipt_stamp,
    }
}

// ---------- merged entry computation ----------

/// The result of computing the merged Claude entry.
pub(crate) struct MergedEntry {
    pub five_hour: MergeOutcome,
    pub seven_day: MergeOutcome,
    pub cache_fetched_at_ms: i64,
    pub source: MergeSource,
    pub newest_observed_at_s: i64,
    pub max_used_percent: f64,
}

/// Computes the merged windows from the sources and the lane's previous
/// merged state. Pure over its inputs; the lane state is read and updated
/// by the caller.
pub(crate) fn compute_merged(
    sources: &ClaudeSources,
    previous_five: Option<MergedWindow>,
    previous_seven: Option<MergedWindow>,
    now_s: i64,
) -> MergedEntry {
    let (sl_five, sl_seven) = match &sources.statusline {
        crate::claude_statusline::StoreRead::Valid(snapshot) => {
            (snapshot.five_hour, snapshot.seven_day)
        }
        _ => (None, None),
    };
    let (sv_five, sv_seven, fetched_at_ms) = match &sources.cache {
        Some(cache) => (
            cache.five_hour,
            cache.seven_day,
            cache.fetched_at_ms,
        ),
        None => (None, None, 0),
    };
    let server_observed_at = if fetched_at_ms > 0 {
        fetched_at_ms / 1000
    } else {
        0
    };
    let pair = merge_pair(
        sl_five,
        sl_seven,
        sv_five,
        sv_seven,
        server_observed_at,
        previous_five,
        previous_seven,
        now_s,
    );
    // Derive the summary fields from the outcomes.
    let mut newest_observed_at_s = 0i64;
    let mut max_used_percent = 0.0f64;
    let mut source = MergeSource::Statusline;
    for outcome in [&pair.five_hour, &pair.seven_day] {
        if let MergeOutcome::Reading(reading) = outcome {
            newest_observed_at_s = newest_observed_at_s.max(reading.observed_at);
            max_used_percent = max_used_percent.max(reading.used_percent);
            if reading.observed_at >= newest_observed_at_s {
                source = reading.source;
            }
        }
    }
    MergedEntry {
        five_hour: pair.five_hour,
        seven_day: pair.seven_day,
        cache_fetched_at_ms: fetched_at_ms,
        source,
        newest_observed_at_s,
        max_used_percent,
    }
}

// ---------- the 5-second tick ----------

/// What one tick decided.
pub(crate) enum TickOutcome {
    /// Nothing changed; nothing to publish or start.
    Idle,
    /// The merged entry changed; the caller should recompute and publish.
    Publish,
    /// A native read is due; the caller should start one (off the async
    /// worker threads) and then re-tick.
    StartNativeRead,
    /// The lane is disabled (switch off or route override).
    Disabled,
}

/// One 5-second lane pass. Compares only file metadata; on change re-reads
/// and recomputes. Decides whether a native read is due. Pure over the
/// lane state, the sources and the clock; the caller executes the outcome.
///
/// * `switch_on` — the Claude Code tool switch state.
/// * `reset_due_s` — a displayed window reset that recently passed.
pub(crate) fn tick(
    switch_on: bool,
    now: DateTime<Utc>,
    reset_due_s: Option<i64>,
) -> TickOutcome {
    let now_s = now.timestamp();
    if !switch_on || !server_lane_enabled() {
        return TickOutcome::Disabled;
    }
    let sources = read_sources(now);
    with_lane(|lane| {
        // --- change detection: metadata only ---
        let stamps_changed = lane.last_store_stamp != sources.store_stamp
            || lane.last_receipt_stamp != sources.receipt_stamp
            || lane.last_cache_stamp != sources.cache_stamp;
        if stamps_changed {
            lane.last_store_stamp = sources.store_stamp;
            lane.last_receipt_stamp = sources.receipt_stamp;
            lane.last_cache_stamp = sources.cache_stamp;
            // A moved fetchedAt or a moved percentage is activity.
            let fetched_moved = match (&lane.last_cache_reading, &sources.cache) {
                (Some(old), Some(new)) => old.fetched_at_ms != new.fetched_at_ms,
                (None, Some(_)) => true,
                _ => false,
            };
            lane.last_cache_reading = sources.cache;
            if fetched_moved {
                note_activity(lane, now_s);
            } else {
                note_idle(lane, now_s);
            }
            return TickOutcome::Publish;
        }
        // --- native read scheduling ---
        let newest_observation = lane
            .last_cache_reading
            .map(|c| c.fetched_at_ms / 1000)
            .unwrap_or(0);
        let max_used = lane
            .merged_five_hour
            .map(|w| w.used_percent)
            .unwrap_or(0.0)
            .max(lane.merged_seven_day.map(|w| w.used_percent).unwrap_or(0.0));
        match native_read_decision(lane, now_s, newest_observation, max_used, reset_due_s) {
            NativeReadDecision::Start => {
                record_start(lane, now_s);
                TickOutcome::StartNativeRead
            }
            NativeReadDecision::Wait(secs) => {
                lane.next_check_at_s = Some(now_s + secs);
                TickOutcome::Idle
            }
            NativeReadDecision::Disabled => TickOutcome::Idle,
        }
    })
}

/// Records the outcome of a native read: re-reads the cache key and
/// updates the lane. Returns whether the merged entry changed (the caller
/// should publish).
///
/// The native read's own output is not merged directly: the cache key is
/// the source of truth for the server value, and re-reading it after the
/// read tells us whether the fetch was true (fetchedAtMs moved) or a replay
/// (fetchedAtMs unmoved). When the cache key is unavailable, the read is
/// accepted but the observation time advances only when the value changed.
pub(crate) fn record_native_read(now: DateTime<Utc>, read_succeeded: bool) -> bool {
    let now_s = now.timestamp();
    // Re-read the cache key after the read.
    let cache_after = cache_path().and_then(|path| read_cache(&path, now_s));
    with_lane(|lane| {
        let previous_fetched = lane.last_fetched_at_ms;
        let fetched_at_moved = match (&lane.last_cache_reading, &cache_after) {
            (Some(old), Some(new)) => new.fetched_at_ms != old.fetched_at_ms,
            (None, Some(new)) => new.fetched_at_ms != previous_fetched,
            _ => false,
        };
        if let Some(cache) = cache_after {
            lane.last_fetched_at_ms = cache.fetched_at_ms;
            lane.last_cache_reading = Some(cache);
        }
        record_read_outcome(lane, now_s, read_succeeded, fetched_at_moved, previous_fetched);
        fetched_at_moved || read_succeeded
    })
}

/// Projects the merged windows onto the wire `claudeLive` field.
pub(crate) fn claude_live_dto(
    lane_state: ClaudeLiveState,
    source: MergeSource,
    observed_at_s: i64,
    next_check_at_s: Option<i64>,
) -> crate::runtime::ClaudeLiveDto {
    let iso = |s: i64| {
        DateTime::from_timestamp(s, 0).map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true))
    };
    crate::runtime::ClaudeLiveDto {
        state: lane_state.as_str(),
        source: match source {
            MergeSource::Server => "server",
            MergeSource::Statusline => "statusline",
        },
        observed_at: if observed_at_s > 0 { iso(observed_at_s) } else { None },
        next_check_at: next_check_at_s.and_then(iso),
    }
}

/// The lane's current wire state for the snapshot. Returns `None` when the
/// lane is inactive (switch off or route override) — the old behaviour.
pub(crate) fn current_claude_live_dto(switch_on: bool) -> Option<crate::runtime::ClaudeLiveDto> {
    if !switch_on || !server_lane_enabled() {
        return None;
    }
    with_lane(|lane| {
        let source = lane
            .merged_five_hour
            .or(lane.merged_seven_day)
            .map(|w| w.source)
            .unwrap_or(MergeSource::Statusline);
        let observed_at = lane
            .merged_five_hour
            .map(|w| w.observed_at)
            .unwrap_or(0)
            .max(lane.merged_seven_day.map(|w| w.observed_at).unwrap_or(0));
        let max_used = lane
            .merged_five_hour
            .map(|w| w.used_percent)
            .unwrap_or(0.0)
            .max(lane.merged_seven_day.map(|w| w.used_percent).unwrap_or(0.0));
        let now_s = Utc::now().timestamp();
        let next_check = lane
            .next_check_at_s
            .or_else(|| Some(next_check_at_s(lane, now_s, max_used)));
        Some(claude_live_dto(lane.wire_state, source, observed_at, next_check))
    })
}

/// Updates the lane's merged windows after a publish. Called by the runtime
/// when it recomputes the Claude entry.
pub(crate) fn store_merged(five_hour: Option<MergedWindow>, seven_day: Option<MergedWindow>) {
    with_lane(|lane| {
        lane.merged_five_hour = five_hour;
        lane.merged_seven_day = seven_day;
    });
}

/// The lane's previous merged windows, for the merge's stable reset
/// identity and rounding baseline.
pub(crate) fn previous_merged() -> (Option<MergedWindow>, Option<MergedWindow>) {
    with_lane(|lane| (lane.merged_five_hour, lane.merged_seven_day))
}

/// Marks the lane unavailable (used when the switch is off or a route
/// override is present).
pub(crate) fn mark_unavailable() {
    with_lane(|lane| {
        lane.wire_state = ClaudeLiveState::Unavailable;
    });
}

/// Notes a resume from sleep: the next tick schedules one read 60 s later.
pub(crate) fn note_resume() {
    with_lane(|lane| {
        lane.resume_pending = true;
    });
}

/// The cache file path, for the metadata tick. `None` when the server lane
/// is disabled.
pub(crate) fn cache_file_path() -> Option<PathBuf> {
    cache_path()
}
