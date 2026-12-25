//! Runtime integration for the Claude live lane.
//!
//! This module wires the pure pieces together inside the shared runtime.
//! The design rules, each pinned by a test:
//!
//! * **ONE entry builder** (S1). [`build_claude_entry`] is the single
//!   function that computes the Claude Code provider entry from the
//!   statusLine store, its receipt and the `.claude.json` cache key. The
//!   cycle fetch, startup, manual refresh and the lane all call it. A
//!   generation counter guards ordering: a cycle that read its sources
//!   before a lane publish cannot overwrite the newer entry.
//! * **Stat first, read on change** (P8). The tick compares only file
//!   metadata; file contents are read only when a stamp moved, on a
//!   blocking thread. When the computed entry equals the published one,
//!   nothing is published: no seq bump, no history, no notifications.
//! * **No I/O under the runtime mutex** (P9). The lane reads files and
//!   computes the entry outside the runtime lock; only the final state
//!   swap happens under it. History and notifications run after the lock
//!   is released, following the cycle's lock order.
//! * **Activity is external only** (S2). Our own reads never set
//!   `last_activity_s`; only a changed percentage, a moved statusLine
//!   receipt, or a fetchedAtMs moved by another process counts.
//!
//! The lane is active only while the Claude Code tool switch is ON and no
//! route override disables the server lane. When inactive, nothing is
//! stated, read or started.

use std::sync::{Mutex, OnceLock};

use chrono::{DateTime, SecondsFormat, Utc};

use crate::claude_live::{merge_pair, MergeOutcome, MergeSource, MergedWindow};
use crate::claude_live_lane::{
    native_read_decision, next_check_at_s, note_activity, note_resume, record_read_failure,
    record_read_outcome, record_start, ClaudeLiveLane, ClaudeLiveState, NativeReadDecision,
    ReadFailureKind,
};
use crate::claude_usage_cache::{cache_path, file_stamp, read_cache, CacheReading, FileStamp};

/// The process-wide lane state. The mutex is never held across I/O.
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
/// override).
pub(crate) fn server_lane_enabled() -> bool {
    cache_path().is_some()
}

// ---------- generation counter for ordering (S1) ----------

/// Monotonic generation of the Claude entry. Every publish increments it;
/// a cycle that started before a publish must not overwrite the result.
fn generation_cell() -> &'static Mutex<u64> {
    static GEN: OnceLock<Mutex<u64>> = OnceLock::new();
    GEN.get_or_init(|| Mutex::new(0))
}

/// The current entry generation.
pub(crate) fn current_generation() -> u64 {
    *generation_cell().lock().unwrap_or_else(|p| p.into_inner())
}

/// Advances the generation and returns the new value.
pub(crate) fn advance_generation() -> u64 {
    let mut gen = generation_cell().lock().unwrap_or_else(|p| p.into_inner());
    *gen += 1;
    *gen
}

// ---------- source reading ----------

/// File metadata only — no content. Compared every tick (P8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SourceStamps {
    pub store: Option<FileStamp>,
    pub receipt: Option<FileStamp>,
    pub cache: Option<FileStamp>,
}

/// Reads only the metadata of the three source files. No content is read.
pub(crate) fn read_stamps() -> SourceStamps {
    let data_dir = crate::claude_statusline::data_dir();
    let (store, receipt) = match &data_dir {
        Some(dir) => (
            file_stamp(&crate::claude_statusline::store_path(dir)),
            file_stamp(&dir.join("claude-statusline-receipt-v1.json")),
        ),
        None => (None, None),
    };
    let cache = cache_path().and_then(|path| file_stamp(&path));
    SourceStamps { store, receipt, cache }
}

/// Everything the merge needs, read from disk in one pass. Content is never
/// retained beyond the validated readings.
pub(crate) struct ClaudeSources {
    pub statusline: crate::claude_statusline::StoreRead,
    pub receipt: Option<i64>,
    pub five_hour_confirmation: Option<crate::claude_statusline::FiveHourConfirmation>,
    pub cache: Option<CacheReading>,
}

/// Reads all three source files. Called only when a stamp moved (P8) or
/// when the entry is built for a cycle.
pub(crate) fn read_sources(now: DateTime<Utc>) -> ClaudeSources {
    let now_s = now.timestamp();
    let data_dir = crate::claude_statusline::data_dir();
    let (statusline, receipt, five_hour_confirmation) = match &data_dir {
        Some(dir) => {
            let store = crate::claude_statusline::read_store(dir, now_s);
            let (receipt, confirmation) =
                crate::claude_statusline::read_receipt_info(dir, now_s);
            (store, receipt, confirmation)
        }
        None => (crate::claude_statusline::StoreRead::Missing, None, None),
    };
    let cache = cache_path().and_then(|path| read_cache(&path, now_s));
    ClaudeSources {
        statusline,
        receipt,
        five_hour_confirmation,
        cache,
    }
}

// ---------- the ONE entry builder (S1) ----------

/// The computed Claude entry: merged windows plus the metadata the runtime
/// needs to project the DTO and decide whether anything changed.
pub(crate) struct ClaudeEntry {
    pub five_hour: MergeOutcome,
    pub seven_day: MergeOutcome,
    pub receipt: Option<i64>,
    pub five_hour_confirmation: Option<crate::claude_statusline::FiveHourConfirmation>,
    /// The statusLine windows' own observed_at values, for
    /// claudeStatuslineTimes (P13: statusLine times only, never merged).
    pub statusline_five_observed_at: Option<i64>,
    pub statusline_seven_observed_at: Option<i64>,
    pub cache_fetched_at_ms: i64,
    pub newest_observed_at_s: i64,
    pub max_used_percent: f64,
    pub source: MergeSource,
    /// True when any displayed window's reset has passed (P12).
    pub any_window_expired: bool,
}

/// The ONE function that builds the Claude entry from sources and lane
/// state. Used by the cycle fetch, startup, manual refresh and the lane.
/// Pure over its inputs.
pub(crate) fn build_claude_entry(
    sources: &ClaudeSources,
    previous_five: Option<MergedWindow>,
    previous_seven: Option<MergedWindow>,
    now_s: i64,
) -> ClaudeEntry {
    let (sl_five, sl_seven) = match &sources.statusline {
        crate::claude_statusline::StoreRead::Valid(snapshot) => {
            (snapshot.five_hour, snapshot.seven_day)
        }
        _ => (None, None),
    };
    let statusline_five_observed_at = sl_five.map(|w| w.observed_at);
    let statusline_seven_observed_at = sl_seven.map(|w| w.observed_at);
    let (sv_five, sv_seven, fetched_at_ms) = match &sources.cache {
        Some(cache) => (cache.five_hour, cache.seven_day, cache.fetched_at_ms),
        None => (None, None, 0),
    };
    let server_observed_at = if fetched_at_ms > 0 { fetched_at_ms / 1000 } else { 0 };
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
    let mut newest_observed_at_s = 0i64;
    let mut max_used_percent = 0.0f64;
    let mut source = MergeSource::Statusline;
    let mut any_window_expired = false;
    // P12: a window that passed its reset must leave the display. Check
    // both the raw sources and the merged outcomes.
    if let Some(w) = sl_five {
        if w.resets_at <= now_s {
            any_window_expired = true;
        }
    }
    if let Some(w) = sl_seven {
        if w.resets_at <= now_s {
            any_window_expired = true;
        }
    }
    if let Some(cache) = &sources.cache {
        if let Some(w) = cache.five_hour {
            if w.resets_at.is_some_and(|r| r <= now_s) {
                any_window_expired = true;
            }
        }
        if let Some(w) = cache.seven_day {
            if w.resets_at.is_some_and(|r| r <= now_s) {
                any_window_expired = true;
            }
        }
    }
    for outcome in [&pair.five_hour, &pair.seven_day] {
        if let MergeOutcome::Reading(reading) = outcome {
            if reading.observed_at > newest_observed_at_s {
                newest_observed_at_s = reading.observed_at;
                source = reading.source;
            }
            max_used_percent = max_used_percent.max(reading.used_percent);
        }
    }
    ClaudeEntry {
        five_hour: pair.five_hour,
        seven_day: pair.seven_day,
        receipt: sources.receipt,
        five_hour_confirmation: sources.five_hour_confirmation,
        statusline_five_observed_at,
        statusline_seven_observed_at,
        cache_fetched_at_ms: fetched_at_ms,
        newest_observed_at_s,
        max_used_percent,
        source,
        any_window_expired,
    }
}

/// Returns the merged windows from an entry, for storing in the lane.
pub(crate) fn entry_merged_windows(
    entry: &ClaudeEntry,
) -> (Option<MergedWindow>, Option<MergedWindow>) {
    let five = match entry.five_hour {
        MergeOutcome::Reading(r) => Some(r),
        MergeOutcome::None => None,
    };
    let seven = match entry.seven_day {
        MergeOutcome::Reading(r) => Some(r),
        MergeOutcome::None => None,
    };
    (five, seven)
}

// ---------- the 5-second tick ----------

/// What one tick decided.
pub(crate) enum TickOutcome {
    /// Nothing changed; nothing to publish or start.
    Idle,
    /// The entry changed or a window expired; the caller should rebuild and
    /// publish (P8, P12).
    Publish,
    /// A native read is due; the caller should publish "checking" first
    /// (P7), then start the read on a blocking thread.
    StartNativeRead,
    /// The lane is disabled (switch off or route override).
    Disabled,
}

/// One 5-second lane pass. Compares only file metadata (P8); reads content
/// only when a stamp moved. Derives idleness from the clock (S3). Decides
/// whether a native read is due. Detects external activity (S2): our own
/// reads never count.
///
/// The caller executes the outcome on a blocking thread.
pub(crate) fn tick(
    switch_on: bool,
    now: DateTime<Utc>,
    reset_due_s: Option<i64>,
) -> TickOutcome {
    let now_s = now.timestamp();
    if !switch_on || !server_lane_enabled() {
        return TickOutcome::Disabled;
    }
    // P8: stat first, read only on change.
    let stamps = read_stamps();
    // Read sources only when a stamp moved (P8). Done outside the lane lock.
    let stamps_changed = with_lane(|lane| {
        lane.last_store_stamp != stamps.store
            || lane.last_receipt_stamp != stamps.receipt
            || lane.last_cache_stamp != stamps.cache
    });
    if stamps_changed {
        let sources = read_sources(now);
        with_lane(|lane| {
            lane.last_store_stamp = stamps.store;
            lane.last_receipt_stamp = stamps.receipt;
            lane.last_cache_stamp = stamps.cache;
            // S2: detect EXTERNAL activity. Our own reads are excluded:
            // when a read is in flight, a fetchedAt move is ours.
            let read_in_flight = lane.read_in_flight;
            let prev_cache = lane.last_cache_reading;
            let prev_receipt = lane.last_receipt_stamp;
            let external = !read_in_flight && detect_external_activity(
                prev_cache.as_ref(),
                sources.cache.as_ref(),
                None,
                sources.receipt,
                lane.merged_five_hour.map(|w| w.used_percent),
                sources.cache.and_then(|c| c.five_hour).map(|w| w.used_percent),
                lane.merged_seven_day.map(|w| w.used_percent),
                sources.cache.and_then(|c| c.seven_day).map(|w| w.used_percent),
            );
            if external {
                note_activity(lane, now_s);
            }
            if let Some(cache) = sources.cache {
                lane.last_cache_reading = Some(cache);
            }
        });
        return TickOutcome::Publish;
    }
    with_lane(|lane| {
        // P12: a window that passed its reset must leave the display on the
        // next tick, without waiting for a file change.
        let window_expired = lane
            .merged_five_hour
            .is_some_and(|w| w.resets_at.is_some_and(|r| r <= now_s))
            || lane
                .merged_seven_day
                .is_some_and(|w| w.resets_at.is_some_and(|r| r <= now_s));
        if window_expired {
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
                // S4: mark a post-reset read as fired so it never re-fires.
                if let Some(reset) = reset_due_s {
                    if now_s >= reset + crate::claude_live_lane::POST_EVENT_DELAY_S
                        && !lane.fired_resets.contains(&reset)
                    {
                        crate::claude_live_lane::mark_reset_fired(lane, reset);
                    }
                }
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

/// Compares the previous and current sources for external activity (S2).
/// Returns true when an EXTERNAL change moved a percentage, the receipt, or
/// fetchedAtMs. Our own reads are excluded by the caller (which knows
/// whether a read was in flight).
pub(crate) fn detect_external_activity(
    previous_cache: Option<&CacheReading>,
    current_cache: Option<&CacheReading>,
    previous_receipt: Option<i64>,
    current_receipt: Option<i64>,
    previous_five_percent: Option<f64>,
    current_five_percent: Option<f64>,
    previous_seven_percent: Option<f64>,
    current_seven_percent: Option<f64>,
) -> bool {
    if previous_receipt != current_receipt {
        return true;
    }
    if previous_five_percent != current_five_percent {
        return true;
    }
    if previous_seven_percent != current_seven_percent {
        return true;
    }
    match (previous_cache, current_cache) {
        (Some(old), Some(new)) => old.fetched_at_ms != new.fetched_at_ms,
        (None, Some(_)) => true,
        _ => false,
    }
}

/// Records the outcome of a native read. Re-reads the cache key, classifies
/// the result (S5), updates the lane (S2, S6), and returns the data the
/// caller needs to rebuild and publish (P7, P11).
pub(crate) struct NativeReadResult {
    /// Whether the merged entry changed and should be published.
    pub publish: bool,
    /// The cache reading after the read, if any.
    pub cache_after: Option<CacheReading>,
    /// The failure classification when the read failed (S5).
    pub failure_kind: Option<ReadFailureKind>,
}

/// Records a completed native read. `read_result` is the raw result from
/// the native reader; `cache_age_before_read_s` is the age of the cache
/// reading before the read (S6).
pub(crate) fn record_native_read(
    now: DateTime<Utc>,
    read_result: Result<(), ReadFailureKind>,
    cache_age_before_read_s: i64,
    native_observation: Option<NativeObservation>,
) -> NativeReadResult {
    let now_s = now.timestamp();
    let cache_after = cache_path().and_then(|path| read_cache(&path, now_s));
    with_lane(|lane| {
        match &read_result {
            Ok(()) => {
                let previous_fetched = lane
                    .last_cache_reading
                    .map(|c| c.fetched_at_ms)
                    .unwrap_or(0);
                let fetched_at_moved = match (&lane.last_cache_reading, &cache_after) {
                    (Some(old), Some(new)) => new.fetched_at_ms != old.fetched_at_ms,
                    (None, Some(new)) => new.fetched_at_ms != previous_fetched,
                    _ => false,
                };
                // P11: when the cache key is missing, use the native
                // response. Advance observation time only when the value
                // changed.
                if cache_after.is_none() {
                    if let Some(obs) = &native_observation {
                        // Accept the response; the caller merges it.
                        let five_changed = match (lane.merged_five_hour, obs.five_hour.as_ref()) {
                            (Some(w), Some(o)) => (o.used_percent - w.used_percent).abs() > f64::EPSILON,
                            (None, Some(_)) => true,
                            _ => false,
                        };
                        let seven_changed = match (lane.merged_seven_day, obs.seven_day.as_ref()) {
                            (Some(w), Some(o)) => (o.used_percent - w.used_percent).abs() > f64::EPSILON,
                            (None, Some(_)) => true,
                            _ => false,
                        };
                        let value_changed = five_changed || seven_changed;
                        record_read_outcome(lane, now_s, true, value_changed, cache_age_before_read_s);
                        return NativeReadResult {
                            publish: true,
                            cache_after: None,
                            failure_kind: None,
                        };
                    }
                }
                if let Some(cache) = cache_after {
                    lane.last_cache_reading = Some(cache);
                }
                record_read_outcome(lane, now_s, true, fetched_at_moved, cache_age_before_read_s);
                NativeReadResult {
                    publish: fetched_at_moved || cache_after.is_some(),
                    cache_after,
                    failure_kind: None,
                }
            }
            Err(kind) => {
                record_read_failure(lane, *kind);
                NativeReadResult {
                    publish: true, // P7: always publish the final state.
                    cache_after,
                    failure_kind: Some(*kind),
                }
            }
        }
    })
}

/// A minimal view of the native observation for P11 (cache-missing path).
/// Only the validated percentages are carried; nothing else.
pub(crate) struct NativeObservation {
    pub five_hour: Option<NativeWindow>,
    pub seven_day: Option<NativeWindow>,
}

pub(crate) struct NativeWindow {
    pub used_percent: f64,
    pub resets_at: i64,
}

/// Notes a resume from sleep (S4): the post-resume read fires 60 s later.
pub(crate) fn note_resume_event(now_s: i64) {
    with_lane(|lane| note_resume(lane, now_s));
}

/// Stores the merged windows after a publish.
pub(crate) fn store_merged(five_hour: Option<MergedWindow>, seven_day: Option<MergedWindow>) {
    with_lane(|lane| {
        lane.merged_five_hour = five_hour;
        lane.merged_seven_day = seven_day;
    });
}

/// The lane's previous merged windows.
pub(crate) fn previous_merged() -> (Option<MergedWindow>, Option<MergedWindow>) {
    with_lane(|lane| (lane.merged_five_hour, lane.merged_seven_day))
}

/// The lane's current cache reading.
pub(crate) fn current_cache_reading() -> Option<CacheReading> {
    with_lane(|lane| lane.last_cache_reading)
}

/// Stores the cache reading after a publish.
pub(crate) fn store_cache_reading(reading: Option<CacheReading>) {
    with_lane(|lane| lane.last_cache_reading = reading);
}

/// Projects the lane state onto the wire `claudeLive` field.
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
/// lane is inactive.
pub(crate) fn current_claude_live_dto(switch_on: bool, now_s: i64) -> Option<crate::runtime::ClaudeLiveDto> {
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
        // P7: nextCheckAt is the scheduler's real next start time.
        let next_check = Some(next_check_at_s(lane, now_s, max_used));
        Some(claude_live_dto(lane.wire_state, source, observed_at, next_check))
    })
}
