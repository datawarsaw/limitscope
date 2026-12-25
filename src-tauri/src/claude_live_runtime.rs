//! Runtime engine for the Claude live lane.
//!
//! [`ClaudeLiveEngine`] is owned by [`crate::runtime::RuntimeCore`] — there is
//! no process-wide static lane state or generation counter. Its clock, source
//! reader and native reader are all injected, so unit and 24-hour simulation
//! tests drive the exact same engine and runtime path as production.
//!
//! Invariants:
//!
//! * **ONE entry builder.** [`project_claude_dto`] builds the `claude-code`
//!   [`ProviderUsageDto`] for startup, periodic cycles, manual refreshes and
//!   live-lane ticks.
//! * **ONE scheduling function.** Every start decision and every
//!   `claudeLive.nextCheckAt` stamp come from
//!   [`crate::claude_live_lane::next_start_at_s`].
//! * **No file I/O or native reads under any mutex.** File stats, source reads
//!   and native CLI reads run outside both the engine mutex and the runtime
//!   mutex, on blocking threads.
//! * **Strict privacy.** From `.claude.json`, only `cachedUsageUtilization`
//!   is read via [`crate::claude_usage_cache`]; nothing else is stored or
//!   logged. `.credentials.json` is never opened.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use chrono::{DateTime, SecondsFormat, Utc};

use crate::claude_live::{
    merge_pair, MergeOutcome, MergeSource, MergedWindow, SAME_WINDOW_TOLERANCE_S,
};
use crate::claude_live_lane::{
    cancel_unstarted_read, native_read_decision, next_check_at_s, note_activity,
    note_external_server_fetch, note_known_reset, note_resume, record_read_failure,
    record_read_outcome, record_start, seed_lane_from_persisted, snapshot_schedule_state,
    ClaudeLiveLane, ClaudeLiveState, NativeReadDecision, PersistedScheduleState, ReadFailureKind,
};
use crate::claude_usage_cache::{
    cache_path, file_stamp, read_cache, CacheReading, CacheWindow, FileStamp,
};
use crate::runtime::{
    base_usage, clamp_percent, claude_with_receipt_info, normalize_claude_statusline,
    ClaudeLiveDto, ClaudeStatuslineTimes, ProviderHealth, ProviderKind, ProviderUsageDto,
    UsageLimitDto, CLAUDE_STATUSLINE_LIVE_S,
};

// ---------- source and native-reader abstractions ----------

/// File metadata only — no content. Compared every tick.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SourceStamps {
    pub store: Option<FileStamp>,
    pub receipt: Option<FileStamp>,
    pub cache: Option<FileStamp>,
}

/// Everything the merge needs, read from disk in one pass. Only validated
/// numbers and timestamps survive; raw file bytes are never retained.
#[derive(Clone)]
pub(crate) struct ClaudeSources {
    pub statusline: crate::claude_statusline::StoreRead,
    pub receipt: Option<i64>,
    pub five_hour_confirmation: Option<crate::claude_statusline::FiveHourConfirmation>,
    pub cache: Option<CacheReading>,
}

/// Minimal validated view of a control-only native `get_usage` response.
/// Used for the cache-missing fallback path; carries only validated numbers.
#[derive(Clone, Copy, PartialEq)]
pub(crate) struct NativeWindow {
    pub used_percent: f64,
    pub resets_at: i64,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) struct NativeObservation {
    pub five_hour: Option<NativeWindow>,
    pub seven_day: Option<NativeWindow>,
}

/// Classification of a native reader error decoupled from `claude_cli`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum NativeReadError {
    Busy,
    Cooldown,
    UnsupportedCli,
    UnsupportedRoute,
    Unavailable,
}

/// Injected source-reading boundary for [`ClaudeLiveEngine`].
pub(crate) trait ClaudeSourceReader: Send + Sync {
    /// True when the server lane is enabled (no route override and a valid
    /// `.claude.json` home path).
    fn server_lane_enabled(&self) -> bool;
    /// Reads only metadata (mtime, size) of the store, receipt and cache files.
    fn read_stamps(&self) -> SourceStamps;
    /// Reads the validated statusLine store, receipt and `.claude.json` cache key.
    fn read_sources(&self, now: DateTime<Utc>) -> ClaudeSources;
}

/// Production source reader operating on the local app-data directory and the
/// user's home `.claude.json`.
pub(crate) struct SystemClaudeSourceReader;

impl ClaudeSourceReader for SystemClaudeSourceReader {
    fn server_lane_enabled(&self) -> bool {
        cache_path().is_some()
    }

    fn read_stamps(&self) -> SourceStamps {
        let data_dir = crate::claude_statusline::data_dir();
        let (store, receipt) = match &data_dir {
            Some(dir) => (
                file_stamp(&crate::claude_statusline::store_path(dir)),
                file_stamp(&dir.join("claude-statusline-receipt-v1.json")),
            ),
            None => (None, None),
        };
        let cache = cache_path().and_then(|path| file_stamp(&path));
        SourceStamps {
            store,
            receipt,
            cache,
        }
    }

    fn read_sources(&self, now: DateTime<Utc>) -> ClaudeSources {
        let now_s = now.timestamp();
        let statusline = crate::claude_statusline::read_default_store(now);
        let (receipt, five_hour_confirmation) = match crate::claude_statusline::data_dir() {
            Some(dir) => crate::claude_statusline::read_receipt_info(&dir, now_s),
            None => (None, None),
        };
        let cache = cache_path().and_then(|path| read_cache(&path, now_s));
        ClaudeSources {
            statusline,
            receipt,
            five_hour_confirmation,
            cache,
        }
    }
}

pub(crate) type NativeReaderFn =
    Arc<dyn Fn() -> Result<NativeObservation, NativeReadError> + Send + Sync>;

// ---------- persisted scheduling state (survives an app restart) ----------

/// File name of the lane's persisted scheduling state inside the per-user
/// app data directory.
pub(crate) const SCHEDULE_STATE_FILE_NAME: &str = "claude-live-schedule-v1.json";

/// Injected boundary for the lane's persisted scheduling state. `load` runs
/// once before the first source application, outside any lock; `store` runs
/// on blocking threads only, outside any lock. The state carries scheduling
/// timestamps and retry counters only — no quota values, paths or account
/// data.
pub(crate) trait ScheduleStateStore: Send + Sync {
    fn load(&self) -> Option<PersistedScheduleState>;
    fn store(&self, state: &PersistedScheduleState);
}

/// Production store: one small versioned JSON file in the per-user app data
/// directory, written through the durable atomic-replace helper. Missing,
/// unreadable or malformed files load as `None` (a fresh schedule).
pub(crate) struct FileScheduleStore {
    path: Option<std::path::PathBuf>,
}

impl FileScheduleStore {
    pub(crate) fn new() -> Self {
        let path = crate::claude_statusline::data_dir()
            .map(|dir| dir.join(SCHEDULE_STATE_FILE_NAME));
        Self { path }
    }
}

impl ScheduleStateStore for FileScheduleStore {
    fn load(&self) -> Option<PersistedScheduleState> {
        let path = self.path.as_ref()?;
        let bytes = std::fs::read(path).ok()?;
        // Version and shape are validated by the typed parse; a wrong
        // version or malformed document loads as None.
        let state: PersistedScheduleState = serde_json::from_slice(&bytes).ok()?;
        (state.version == crate::claude_live_lane::SCHEDULE_STATE_VERSION).then_some(state)
    }

    fn store(&self, state: &PersistedScheduleState) {
        let Some(path) = self.path.as_ref() else { return };
        if let Ok(bytes) = serde_json::to_vec(state) {
            let _ = crate::durable_file::replace(path, &bytes);
        }
    }
}

/// Default store that loads and persists nothing. Used by default engine
/// construction so tests and offline paths never touch a real state file.
pub(crate) struct NullScheduleStore;

impl ScheduleStateStore for NullScheduleStore {
    fn load(&self) -> Option<PersistedScheduleState> {
        None
    }

    fn store(&self, _state: &PersistedScheduleState) {}
}

// ---------- pure entry computation & DTO projection ----------

/// The computed Claude entry: merged windows plus the metadata needed to
/// project the wire DTO.
pub(crate) struct ClaudeEntry {
    pub five_hour: MergeOutcome,
    pub seven_day: MergeOutcome,
    pub receipt: Option<i64>,
    pub five_hour_confirmation: Option<crate::claude_statusline::FiveHourConfirmation>,
    /// StatusLine windows' own `observed_at` values for `claudeStatuslineTimes`
    /// (statusLine times only, never merged server times).
    pub statusline_five_observed_at: Option<i64>,
    pub statusline_seven_observed_at: Option<i64>,
    pub newest_observed_at_s: i64,
    pub max_used_percent: f64,
    pub source: MergeSource,
}

/// Computes the merged Claude entry from validated sources and previous merged
/// windows. Pure over its inputs.
pub(crate) fn build_claude_entry(
    sources: &ClaudeSources,
    effective_cache: Option<CacheReading>,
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
    let (sv_five, sv_seven, fetched_at_ms) = match effective_cache {
        Some(cache) => (cache.five_hour, cache.seven_day, cache.fetched_at_ms),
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
    let mut newest_observed_at_s = 0i64;
    let mut max_used_percent = 0.0f64;
    let mut source = MergeSource::Statusline;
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
        newest_observed_at_s,
        max_used_percent,
        source,
    }
}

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

fn format_epoch_s(epoch_s: i64) -> Option<String> {
    DateTime::from_timestamp(epoch_s, 0).map(|t| t.to_rfc3339_opts(SecondsFormat::Millis, true))
}

/// Projects the lane state onto the wire `claudeLive` field.
pub(crate) fn claude_live_dto(
    lane_state: ClaudeLiveState,
    source: MergeSource,
    observed_at_s: i64,
    next_check_at_s_opt: Option<i64>,
) -> ClaudeLiveDto {
    ClaudeLiveDto {
        state: lane_state.as_str(),
        source: match source {
            MergeSource::Server => "server",
            MergeSource::Statusline => "statusline",
        },
        observed_at: (observed_at_s > 0).then(|| format_epoch_s(observed_at_s)).flatten(),
        next_check_at: next_check_at_s_opt.and_then(format_epoch_s),
    }
}

/// The ONE function that projects the Claude Code [`ProviderUsageDto`] for
/// startup, periodic cycles, manual refreshes and live-lane ticks.
pub(crate) fn project_claude_dto(
    sources: &ClaudeSources,
    entry: &ClaudeEntry,
    lane: &ClaudeLiveLane,
    lane_active: bool,
    now: DateTime<Utc>,
) -> ProviderUsageDto {
    let now_s = now.timestamp();
    let now_iso = now.to_rfc3339_opts(SecondsFormat::Millis, true);

    if !lane_active {
        let dto = normalize_claude_statusline(sources.statusline.clone(), now);
        return claude_with_receipt_info(dto, sources.receipt, sources.five_hour_confirmation, now_s);
    }

    let mut limits = Vec::new();
    for (label, outcome) in [("5-hour", &entry.five_hour), ("7-day", &entry.seven_day)] {
        let MergeOutcome::Reading(reading) = outcome else {
            continue;
        };
        limits.push(UsageLimitDto {
            observed_at: format_epoch_s(reading.observed_at),
            label: label.to_string(),
            used_percent: clamp_percent(reading.used_percent),
            reset_at: reading.resets_at.and_then(format_epoch_s),
            reset_text: None,
        });
    }

    // `claudeStatuslineTimes` carries statusLine times ONLY, never merged
    // server times. Validate `five_hour_confirmed_at` against the statusLine
    // 5-hour window when present.
    let five_hour_confirmed_at = entry.five_hour_confirmation.and_then(|conf| {
        if conf.confirmed_at <= 0 || conf.confirmed_at > now_s || conf.resets_at <= now_s {
            return None;
        }
        let sl_five = match &sources.statusline {
            crate::claude_statusline::StoreRead::Valid(s) => s.five_hour,
            _ => None,
        }?;
        if sl_five.resets_at <= now_s
            || (conf.resets_at - sl_five.resets_at).abs() > SAME_WINDOW_TOLERANCE_S
            || (conf.used_percent - sl_five.used_percent).abs() > 1e-9
        {
            return None;
        }
        format_epoch_s(conf.confirmed_at)
    });

    let statusline_times = ClaudeStatuslineTimes {
        receipt_at: entry.receipt.and_then(format_epoch_s),
        five_hour_changed_at: entry.statusline_five_observed_at.and_then(format_epoch_s),
        seven_day_changed_at: entry.statusline_seven_observed_at.and_then(format_epoch_s),
        five_hour_confirmed_at,
    };

    let next_check = next_check_at_s(lane, now_s, entry.max_used_percent);
    let live_dto = claude_live_dto(
        lane.wire_state,
        entry.source,
        entry.newest_observed_at_s,
        next_check,
    );

    if limits.is_empty() {
        let mut dto = ProviderUsageDto {
            checked_at: now_iso,
            error: Some("No Claude Code limits are currently available.".to_string()),
            error_category: Some("statusline_no_data".to_string()),
            ..base_usage(ProviderKind::ClaudeCode, ProviderHealth::Unavailable, Vec::new())
        };
        dto.claude_live = Some(live_dto);
        dto.claude_statusline_times = Some(statusline_times);
        return dto;
    }

    let observed_iso = format_epoch_s(entry.newest_observed_at_s).unwrap_or(now_iso);
    let age_s = now_s - entry.newest_observed_at_s;
    let live = (-300..=CLAUDE_STATUSLINE_LIVE_S).contains(&age_s);
    let health = if live {
        ProviderHealth::Live
    } else {
        ProviderHealth::Stale
    };
    let mut dto = base_usage(ProviderKind::ClaudeCode, health, limits);
    dto.checked_at = observed_iso.clone();
    dto.source_updated_at = Some(observed_iso);
    dto.data_freshness = Some(if live { "fresh" } else { "stale" });
    dto.claude_live = Some(live_dto);
    dto.claude_statusline_times = Some(statusline_times);
    dto
}

/// Material equality for deciding whether a Claude entry publish is needed.
/// Covers visible windows, health, errors, statusLine times and `claudeLive`
/// (including state and `nextCheckAt`), while ignoring wall-clock `checked_at`
/// when `limits` is empty so empty-state ticks do not republish every 5 s.
pub(crate) fn claude_dto_materially_equal(a: &ProviderUsageDto, b: &ProviderUsageDto) -> bool {
    a.health == b.health
        && a.status == b.status
        && a.limits == b.limits
        && a.source_updated_at == b.source_updated_at
        && a.data_freshness == b.data_freshness
        && a.error == b.error
        && a.error_category == b.error_category
        && a.claude_statusline_times == b.claude_statusline_times
        && a.claude_live == b.claude_live
}

/// Offline one-shot Claude entry builder used by `other_production_specs()`
/// when invoked standalone (outside `RuntimeCore`). Never starts Claude Code.
pub(crate) fn build_production_one_shot_entry(now: DateTime<Utc>) -> ProviderUsageDto {
    let reader = SystemClaudeSourceReader;
    let lane_active = reader.server_lane_enabled();
    let sources = reader.read_sources(now);
    let lane = ClaudeLiveLane::new();
    let entry = build_claude_entry(&sources, sources.cache, None, None, now.timestamp());
    project_claude_dto(&sources, &entry, &lane, lane_active, now)
}

// ---------- activity and fallback helpers ----------

fn shown_percent_changed(prev: Option<MergedWindow>, next: Option<MergedWindow>) -> bool {
    match (prev, next) {
        (Some(a), Some(b)) => (a.used_percent - b.used_percent).abs() > f64::EPSILON,
        (None, Some(_)) => true,
        // Dropping an expired window to None is time passing, not user activity.
        (Some(_), None) | (None, None) => false,
    }
}

/// Detects external activity from comparing previous and current observed
/// state: shown percentage changed, statusLine receipt moved, or `fetchedAtMs`
/// moved outside our own read.
pub(crate) fn detect_external_activity(
    previous_fetched_at_ms: Option<i64>,
    current_fetched_at_ms: Option<i64>,
    previous_receipt: Option<i64>,
    current_receipt: Option<i64>,
    previous_five: Option<MergedWindow>,
    current_five: Option<MergedWindow>,
    previous_seven: Option<MergedWindow>,
    current_seven: Option<MergedWindow>,
    from_own_read: bool,
) -> bool {
    let receipt_moved = current_receipt.is_some() && current_receipt != previous_receipt;
    let percent_moved = shown_percent_changed(previous_five, current_five)
        || shown_percent_changed(previous_seven, current_seven);
    let external_cache_moved = !from_own_read
        && match (previous_fetched_at_ms, current_fetched_at_ms) {
            (Some(old), Some(new)) => new > old,
            (None, Some(_)) => true,
            _ => false,
        };
    receipt_moved || percent_moved || external_cache_moved
}

fn native_window_changed(prev: Option<MergedWindow>, incoming: Option<NativeWindow>) -> bool {
    match (prev, incoming) {
        (Some(p), Some(n)) => {
            (p.used_percent - n.used_percent).abs() > f64::EPSILON
                || p.resets_at
                    .is_none_or(|r| (r - n.resets_at).abs() > SAME_WINDOW_TOLERANCE_S)
        }
        (None, Some(_)) => true,
        _ => false,
    }
}

fn fallback_reading_from_native(
    obs: NativeObservation,
    observed_at_ms: i64,
) -> Option<CacheReading> {
    if obs.five_hour.is_none() && obs.seven_day.is_none() {
        return None;
    }
    Some(CacheReading {
        fetched_at_ms: observed_at_ms,
        five_hour: obs.five_hour.map(|w| CacheWindow {
            used_percent: w.used_percent,
            resets_at: Some(w.resets_at),
        }),
        seven_day: obs.seven_day.map(|w| CacheWindow {
            used_percent: w.used_percent,
            resets_at: Some(w.resets_at),
        }),
    })
}

fn record_open_resets(
    lane: &mut ClaudeLiveLane,
    sources: &ClaudeSources,
    effective_cache: Option<CacheReading>,
    five: Option<MergedWindow>,
    seven: Option<MergedWindow>,
    now_s: i64,
) {
    for window in [five, seven].into_iter().flatten() {
        if let Some(r) = window.resets_at {
            if r > now_s {
                note_known_reset(lane, r, now_s);
            }
        }
    }
    if let crate::claude_statusline::StoreRead::Valid(s) = &sources.statusline {
        for w in [s.five_hour, s.seven_day].into_iter().flatten() {
            if w.resets_at > now_s {
                note_known_reset(lane, w.resets_at, now_s);
            }
        }
    }
    if let Some(cache) = effective_cache {
        for w in [cache.five_hour, cache.seven_day].into_iter().flatten() {
            if let Some(r) = w.resets_at {
                if r > now_s {
                    note_known_reset(lane, r, now_s);
                }
            }
        }
    }
}

// ---------- owned engine ----------

struct EngineState {
    lane: ClaudeLiveLane,
    initialized: bool,
    last_sources: Option<ClaudeSources>,
}

/// What one blocking tick pass decided for [`crate::runtime::RuntimeCore`].
pub(crate) enum TickPlan {
    /// Nothing changed and no native read is due.
    Idle,
    /// The lane is disabled (switch off or route override).
    Disabled,
    /// Sources changed, a window expired or freshness transitioned: publish
    /// if materially changed.
    Publish(ProviderUsageDto),
    /// A native read is due: publish `checking_dto` first, persist the
    /// started scheduling state, then run the native read on a blocking
    /// thread. `schedule_snapshot` is the state captured at `record_start`;
    /// the runtime persists it BEFORE the reader launches claude.exe.
    StartNativeRead {
        checking_dto: ProviderUsageDto,
        start_s: i64,
        previous_attempt_s: Option<i64>,
        baseline_fetched_at_ms: i64,
        cache_age_before_s: i64,
        schedule_snapshot: PersistedScheduleState,
    },
}

/// RAII guard ensuring `read_in_flight` is always cleared if a blocking native
/// read unwinds via panic.
struct InFlightPanicGuard<'a> {
    engine: &'a ClaudeLiveEngine,
    armed: bool,
}

impl<'a> InFlightPanicGuard<'a> {
    fn new(engine: &'a ClaudeLiveEngine) -> Self {
        Self {
            engine,
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for InFlightPanicGuard<'_> {
    fn drop(&mut self) {
        if self.armed {
            let mut state = self.engine.state.lock().unwrap_or_else(|p| p.into_inner());
            record_read_failure(&mut state.lane, ReadFailureKind::Failure);
        }
    }
}

/// The single Claude live engine owned by [`crate::runtime::RuntimeCore`].
pub(crate) struct ClaudeLiveEngine {
    clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
    sources: Arc<dyn ClaudeSourceReader>,
    native_reader: NativeReaderFn,
    schedule_store: Arc<dyn ScheduleStateStore>,
    state: Mutex<EngineState>,
    generation: AtomicU64,
}

impl ClaudeLiveEngine {
    pub(crate) fn new(
        clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>,
        sources: Arc<dyn ClaudeSourceReader>,
        native_reader: NativeReaderFn,
    ) -> Self {
        Self {
            clock,
            sources,
            native_reader,
            schedule_store: Arc::new(NullScheduleStore),
            state: Mutex::new(EngineState {
                lane: ClaudeLiveLane::new(),
                initialized: false,
                last_sources: None,
            }),
            generation: AtomicU64::new(0),
        }
    }

    /// Attaches the persisted scheduling-state store. Default is
    /// [`NullScheduleStore`], so only production wiring persists state.
    pub(crate) fn with_schedule_store(mut self, store: Arc<dyn ScheduleStateStore>) -> Self {
        self.schedule_store = store;
        self
    }

    /// Loads the persisted scheduling state when the engine has not applied
    /// sources yet. The file read runs outside the engine lock; the seed is
    /// applied inside `apply_sources_locked`'s initialization branch.
    fn load_seed_if_uninitialized(&self) -> Option<PersistedScheduleState> {
        let uninitialized = {
            let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            !state.initialized
        };
        if uninitialized {
            self.schedule_store.load()
        } else {
            None
        }
    }

    /// Persists a captured scheduling snapshot. Called on blocking threads
    /// only, outside any lock.
    pub(crate) fn persist_schedule_snapshot(&self, snapshot: PersistedScheduleState) {
        self.schedule_store.store(&snapshot);
    }

    /// Offline default engine used by `RuntimeCore::with_injections` when a
    /// test does not attach a custom Claude engine (never spawns `claude.exe`).
    pub(crate) fn offline_default(clock: Arc<dyn Fn() -> DateTime<Utc> + Send + Sync>) -> Self {
        Self::new(
            clock,
            Arc::new(SystemClaudeSourceReader),
            Arc::new(|| Err(NativeReadError::UnsupportedCli)),
        )
    }

    pub(crate) fn now(&self) -> DateTime<Utc> {
        (self.clock)()
    }

    pub(crate) fn server_lane_enabled(&self) -> bool {
        self.sources.server_lane_enabled()
    }

    /// Monotonic lane-publish generation for fencing stale cycle results.
    pub(crate) fn generation(&self) -> u64 {
        self.generation.load(Ordering::SeqCst)
    }

    /// Advances the lane-publish generation (called when a lane publish commits).
    pub(crate) fn advance_generation(&self) -> u64 {
        self.generation.fetch_add(1, Ordering::SeqCst) + 1
    }

    /// Records a system resume event so one post-resume read runs 60 s later.
    pub(crate) fn note_resume(&self, now_s: i64) {
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        note_resume(&mut state.lane, now_s);
    }

    /// Effective server reading: freshly read cache wins over native fallback,
    /// which wins over a retained cache reading (for mid-write replacement
    /// tolerance).
    fn effective_cache(
        lane: &ClaudeLiveLane,
        fresh_cache: Option<CacheReading>,
    ) -> Option<CacheReading> {
        fresh_cache
            .or(lane.native_fallback)
            .or(lane.last_cache_reading)
    }

    /// Applies freshly read sources into `state` and returns `(dto, merged_changed)`.
    fn apply_sources_locked(
        state: &mut EngineState,
        sources: ClaudeSources,
        stamps: Option<SourceStamps>,
        lane_active: bool,
        now: DateTime<Utc>,
        from_own_read: bool,
        seed: Option<PersistedScheduleState>,
    ) -> ProviderUsageDto {
        let now_s = now.timestamp();
        if let Some(stamps) = stamps {
            state.lane.last_store_stamp = stamps.store;
            state.lane.last_receipt_stamp = stamps.receipt;
            state.lane.last_cache_stamp = stamps.cache;
        }

        if !state.initialized {
            state.initialized = true;
            // Seed the persisted scheduling state (attempt floor, rolling
            // start log, retry counters) before the first entry is built.
            if let Some(persisted) = seed {
                seed_lane_from_persisted(&mut state.lane, &persisted, now_s);
            }
            state.lane.idle_origin_s = Some(now_s);
            state.lane.last_receipt_s = sources.receipt;
            if let Some(cache) = sources.cache {
                state.lane.last_cache_reading = Some(cache);
                state.lane.last_server_fetch_s = Some(cache.fetched_at_ms / 1000);
                state.lane.native_fallback = None;
            }
            // Seed initial activity from the newest existing external timestamp
            // (receipt or cache fetch) so an idle startup starts idle and an
            // active startup starts active.
            let initial_activity = [
                sources.receipt,
                sources.cache.map(|c| c.fetched_at_ms / 1000),
            ]
            .into_iter()
            .flatten()
            .filter(|t| *t > 0 && *t <= now_s + 300)
            .max();
            if let Some(ts) = initial_activity {
                state.lane.last_activity_s = Some(ts);
            }
            let effective_cache = Self::effective_cache(&state.lane, sources.cache);
            let entry = build_claude_entry(&sources, effective_cache, None, None, now_s);
            let (new_five, new_seven) = entry_merged_windows(&entry);
            record_open_resets(
                &mut state.lane,
                &sources,
                effective_cache,
                new_five,
                new_seven,
                now_s,
            );
            state.lane.merged_five_hour = new_five;
            state.lane.merged_seven_day = new_seven;
            let dto = project_claude_dto(&sources, &entry, &state.lane, lane_active, now);
            state.last_sources = Some(sources);
            return dto;
        }

        let prev_receipt = state.lane.last_receipt_s;
        let prev_fetched_at_ms = state.lane.last_cache_reading.map(|c| c.fetched_at_ms);
        let prev_five = state.lane.merged_five_hour;
        let prev_seven = state.lane.merged_seven_day;

        let external_fetch = !from_own_read
            && !state.lane.read_in_flight
            && match (prev_fetched_at_ms, sources.cache.map(|c| c.fetched_at_ms)) {
                (Some(old), Some(new)) => new > old,
                (None, Some(_)) => true,
                _ => false,
            };

        if let Some(cache) = sources.cache {
            state.lane.last_cache_reading = Some(cache);
            state.lane.native_fallback = None;
            if external_fetch {
                note_external_server_fetch(&mut state.lane, cache.fetched_at_ms / 1000);
            } else {
                state.lane.last_server_fetch_s = Some(cache.fetched_at_ms / 1000);
            }
        }
        if sources.receipt.is_some() {
            state.lane.last_receipt_s = sources.receipt;
        }

        let effective_cache = Self::effective_cache(&state.lane, sources.cache);
        let entry = build_claude_entry(&sources, effective_cache, prev_five, prev_seven, now_s);
        let (new_five, new_seven) = entry_merged_windows(&entry);

        if detect_external_activity(
            prev_fetched_at_ms,
            sources.cache.map(|c| c.fetched_at_ms),
            prev_receipt,
            sources.receipt,
            prev_five,
            new_five,
            prev_seven,
            new_seven,
            from_own_read || state.lane.read_in_flight,
        ) {
            note_activity(&mut state.lane, now_s);
        }

        record_open_resets(
            &mut state.lane,
            &sources,
            effective_cache,
            new_five,
            new_seven,
            now_s,
        );
        state.lane.merged_five_hour = new_five;
        state.lane.merged_seven_day = new_seven;

        let dto = project_claude_dto(&sources, &entry, &state.lane, lane_active, now);
        state.last_sources = Some(sources);
        dto
    }

    /// Rebuilds the Claude entry from the last read sources without disk I/O
    /// (for window expiry, freshness ageing, `Checking` transition, etc.).
    fn rebuild_from_cached_sources_locked(
        state: &mut EngineState,
        lane_active: bool,
        now: DateTime<Utc>,
    ) -> ProviderUsageDto {
        let now_s = now.timestamp();
        let sources = state.last_sources.clone().unwrap_or(ClaudeSources {
            statusline: crate::claude_statusline::StoreRead::Missing,
            receipt: state.lane.last_receipt_s,
            five_hour_confirmation: None,
            cache: state.lane.last_cache_reading,
        });
        let effective_cache = Self::effective_cache(&state.lane, sources.cache);
        let prev_five = state.lane.merged_five_hour;
        let prev_seven = state.lane.merged_seven_day;
        let entry = build_claude_entry(&sources, effective_cache, prev_five, prev_seven, now_s);
        let (new_five, new_seven) = entry_merged_windows(&entry);
        record_open_resets(
            &mut state.lane,
            &sources,
            effective_cache,
            new_five,
            new_seven,
            now_s,
        );
        state.lane.merged_five_hour = new_five;
        state.lane.merged_seven_day = new_seven;
        project_claude_dto(&sources, &entry, &state.lane, lane_active, now)
    }

    /// Called on a blocking thread by `RuntimeCore::run_provider_job` for
    /// startup, periodic 5-minute cycles and manual refreshes. Uses the ONE
    /// entry builder and never starts a native read.
    pub(crate) fn refresh_for_cycle_blocking(&self, switch_on: bool) -> (u64, ProviderUsageDto) {
        let read_gen = self.generation();
        let now = self.now();
        let lane_active = switch_on && self.server_lane_enabled();
        let sources = self.sources.read_sources(now);
        // Seed load runs outside the engine lock; applied on first use.
        let seed = self.load_seed_if_uninitialized();
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        // Do not advance `last_*_stamp` here: the cycle has not committed yet
        // (it may still wait on sibling providers), so an uncommitted cycle
        // read must never suppress the 5-second lane from publishing an update
        // immediately.
        let dto = Self::apply_sources_locked(&mut state, sources, None, lane_active, now, false, seed);
        (read_gen, dto)
    }

    /// One blocking 5-second lane tick pass. Never holds any mutex across file
    /// I/O. Returns what `RuntimeCore` should publish or start.
    pub(crate) fn prepare_tick_blocking(
        &self,
        switch_on: bool,
        currently_published: Option<&ProviderUsageDto>,
    ) -> TickPlan {
        if !switch_on || !self.server_lane_enabled() {
            return TickPlan::Disabled;
        }
        let now = self.now();
        let now_s = now.timestamp();

        // Stat first, outside the engine mutex.
        let stamps = self.sources.read_stamps();
        let needs_read = {
            let state = self.state.lock().unwrap_or_else(|p| p.into_inner());
            !state.initialized
                || state.lane.last_store_stamp != stamps.store
                || state.lane.last_receipt_stamp != stamps.receipt
                || state.lane.last_cache_stamp != stamps.cache
        };

        // Read content ONLY when uninitialized or a stamp moved, outside lock.
        let fresh_sources = if needs_read {
            Some(self.sources.read_sources(now))
        } else {
            None
        };

        // Seed load runs outside the engine lock; applied on first use.
        let seed = self.load_seed_if_uninitialized();

        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.lane.idle_origin_s.is_none() {
            state.lane.idle_origin_s = Some(now_s);
        }

        let mut candidate_dto: Option<ProviderUsageDto> = None;

        if let Some(sources) = fresh_sources {
            candidate_dto = Some(Self::apply_sources_locked(
                &mut state,
                sources,
                Some(stamps),
                true,
                now,
                false,
                seed,
            ));
        } else {
            // Check whether a displayed window expired or aged past the 15-min
            // live threshold without waiting for a file change.
            let window_expired = state
                .lane
                .merged_five_hour
                .is_some_and(|w| w.resets_at.is_some_and(|r| r <= now_s))
                || state
                    .lane
                    .merged_seven_day
                    .is_some_and(|w| w.resets_at.is_some_and(|r| r <= now_s));
            let freshness_changed = currently_published.is_some_and(|pub_dto| {
                if pub_dto.health != ProviderHealth::Live {
                    return false;
                }
                let newest = state
                    .lane
                    .merged_five_hour
                    .map(|w| w.observed_at)
                    .unwrap_or(0)
                    .max(
                        state
                            .lane
                            .merged_seven_day
                            .map(|w| w.observed_at)
                            .unwrap_or(0),
                    );
                newest > 0 && now_s - newest > CLAUDE_STATUSLINE_LIVE_S
            });
            if window_expired || freshness_changed {
                candidate_dto = Some(Self::rebuild_from_cached_sources_locked(
                    &mut state, true, now,
                ));
            }
        }

        let max_used = state
            .lane
            .merged_five_hour
            .map(|w| w.used_percent)
            .unwrap_or(0.0)
            .max(
                state
                    .lane
                    .merged_seven_day
                    .map(|w| w.used_percent)
                    .unwrap_or(0.0),
            );

        // Check whether a native read is due right now (using the ONE
        // next_start_at_s function).
        if native_read_decision(&state.lane, now_s, max_used) == NativeReadDecision::Start {
            let previous_attempt_s = state.lane.last_native_attempt_s;
            let baseline_fetched_at_ms = state
                .lane
                .last_cache_reading
                .map(|c| c.fetched_at_ms)
                .unwrap_or(0);
            let cache_age_before_s = state
                .lane
                .last_server_fetch_s
                .map(|f| (now_s - f).max(0))
                .unwrap_or(0);
            record_start(&mut state.lane, now_s);
            // Captured at record_start so the runtime can persist the start
            // BEFORE the reader launches claude.exe.
            let schedule_snapshot = snapshot_schedule_state(&state.lane, now_s);
            let checking_dto = Self::rebuild_from_cached_sources_locked(&mut state, true, now);
            return TickPlan::StartNativeRead {
                checking_dto,
                start_s: now_s,
                previous_attempt_s,
                baseline_fetched_at_ms,
                cache_age_before_s,
                schedule_snapshot,
            };
        }

        if let Some(dto) = candidate_dto {
            let changed = currently_published
                .is_none_or(|existing| !claude_dto_materially_equal(existing, &dto));
            if changed {
                return TickPlan::Publish(dto);
            }
        }

        TickPlan::Idle
    }

    /// Cancels an unstarted native read if the tool switch went OFF before the
    /// blocking read task was launched, and persists the rolled-back
    /// scheduling state. Runs on a blocking thread (the store write is file
    /// I/O outside the engine lock).
    pub(crate) fn cancel_unstarted_read(&self, start_s: i64, previous_attempt_s: Option<i64>) {
        let now_s = self.now().timestamp();
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        cancel_unstarted_read(&mut state.lane, start_s, previous_attempt_s);
        let schedule_snapshot = snapshot_schedule_state(&state.lane, now_s);
        drop(state);
        self.persist_schedule_snapshot(schedule_snapshot);
    }

    /// Executes the native read on a blocking thread, re-reads sources outside
    /// locks, records the outcome (including cache-missing native fallback),
    /// and returns the final DTO to publish. Protected by [`InFlightPanicGuard`]
    /// so `read_in_flight` can never stay stuck on panic.
    pub(crate) fn execute_native_read_blocking(
        &self,
        baseline_fetched_at_ms: i64,
        cache_age_before_s: i64,
    ) -> ProviderUsageDto {
        let mut guard = InFlightPanicGuard::new(self);

        // Execute the native reader outside any lock.
        let native_result = (self.native_reader)();

        // Re-read stamps and sources after the native read, outside any lock.
        let now = self.now();
        let now_s = now.timestamp();
        let stamps = self.sources.read_stamps();
        let sources = self.sources.read_sources(now);

        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        state.lane.last_store_stamp = stamps.store;
        state.lane.last_receipt_stamp = stamps.receipt;
        state.lane.last_cache_stamp = stamps.cache;

        let prev_five = state.lane.merged_five_hour;
        let prev_seven = state.lane.merged_seven_day;
        let prev_receipt = state.lane.last_receipt_s;

        match native_result {
            Ok(obs) => {
                if let Some(cache) = sources.cache {
                    let fetched_at_moved = cache.fetched_at_ms > baseline_fetched_at_ms;
                    state.lane.last_cache_reading = Some(cache);
                    state.lane.last_server_fetch_s = Some(cache.fetched_at_ms / 1000);
                    state.lane.native_fallback = None;
                    record_read_outcome(
                        &mut state.lane,
                        now_s,
                        true,
                        fetched_at_moved,
                        cache_age_before_s,
                    );
                } else {
                    // Cache key is missing: merge and show the validated
                    // native observation directly. Advance observation time
                    // only when values or reset bounds genuinely changed.
                    let value_changed = native_window_changed(prev_five, obs.five_hour)
                        || native_window_changed(prev_seven, obs.seven_day);
                    let fallback_observed_ms = if value_changed {
                        now_s * 1000
                    } else {
                        state
                            .lane
                            .native_fallback
                            .map(|f| f.fetched_at_ms)
                            .or_else(|| {
                                let prev_obs = prev_five
                                    .map(|w| w.observed_at)
                                    .unwrap_or(0)
                                    .max(prev_seven.map(|w| w.observed_at).unwrap_or(0));
                                (prev_obs > 0).then_some(prev_obs * 1000)
                            })
                            .unwrap_or(now_s * 1000)
                    };
                    if let Some(fallback) =
                        fallback_reading_from_native(obs, fallback_observed_ms)
                    {
                        state.lane.native_fallback = Some(fallback);
                        if value_changed {
                            state.lane.last_server_fetch_s = Some(now_s);
                        }
                    }
                    record_read_outcome(
                        &mut state.lane,
                        now_s,
                        true,
                        value_changed,
                        cache_age_before_s,
                    );
                }
            }
            Err(NativeReadError::Busy | NativeReadError::Cooldown) => {
                record_read_failure(&mut state.lane, ReadFailureKind::NotAFailure);
            }
            Err(NativeReadError::UnsupportedCli | NativeReadError::UnsupportedRoute) => {
                record_read_failure(&mut state.lane, ReadFailureKind::Unavailable);
            }
            Err(NativeReadError::Unavailable) => {
                record_read_failure(&mut state.lane, ReadFailureKind::Failure);
            }
        }

        if sources.receipt.is_some() {
            state.lane.last_receipt_s = sources.receipt;
        }

        let effective_cache = Self::effective_cache(&state.lane, sources.cache);
        let entry = build_claude_entry(&sources, effective_cache, prev_five, prev_seven, now_s);
        let (new_five, new_seven) = entry_merged_windows(&entry);

        // Our own read moving `fetchedAtMs` is NOT activity; a changed shown
        // percentage or moved statusLine receipt IS activity.
        if detect_external_activity(
            None,
            None,
            prev_receipt,
            sources.receipt,
            prev_five,
            new_five,
            prev_seven,
            new_seven,
            true,
        ) {
            note_activity(&mut state.lane, now_s);
        }

        record_open_resets(
            &mut state.lane,
            &sources,
            effective_cache,
            new_five,
            new_seven,
            now_s,
        );
        state.lane.merged_five_hour = new_five;
        state.lane.merged_seven_day = new_seven;

        let dto = project_claude_dto(&sources, &entry, &state.lane, true, now);
        state.last_sources = Some(sources);
        let schedule_snapshot = snapshot_schedule_state(&state.lane, now_s);
        drop(state);
        guard.disarm();
        // Persist the outcome (backoff level, unmoved counter, unavailable
        // flag) outside the engine lock, on this blocking thread.
        self.persist_schedule_snapshot(schedule_snapshot);
        dto
    }

    /// The native read guarded by a last switch check taken at call time,
    /// immediately before the reader launches claude.exe. Returns `None`
    /// after rolling back the unstarted read when `still_enabled` is false.
    /// Runs on a blocking thread.
    pub(crate) fn execute_native_read_blocking_gated(
        &self,
        start_s: i64,
        previous_attempt_s: Option<i64>,
        baseline_fetched_at_ms: i64,
        cache_age_before_s: i64,
        still_enabled: &dyn Fn() -> bool,
    ) -> Option<ProviderUsageDto> {
        if !still_enabled() {
            self.cancel_unstarted_read(start_s, previous_attempt_s);
            return None;
        }
        Some(self.execute_native_read_blocking(baseline_fetched_at_ms, cache_age_before_s))
    }

    /// Recovery path when a blocking lane task panics or is cancelled: clears
    /// `read_in_flight`, records the failure, rebuilds the final DTO and
    /// persists the recovered scheduling state. Runs on a blocking thread —
    /// the store write is file I/O outside the engine lock.
    pub(crate) fn recover_from_join_error(&self) -> ProviderUsageDto {
        let now = self.now();
        let now_s = now.timestamp();
        let mut state = self.state.lock().unwrap_or_else(|p| p.into_inner());
        if state.lane.read_in_flight {
            record_read_failure(&mut state.lane, ReadFailureKind::Failure);
        }
        let dto = Self::rebuild_from_cached_sources_locked(&mut state, true, now);
        let schedule_snapshot = snapshot_schedule_state(&state.lane, now_s);
        drop(state);
        self.persist_schedule_snapshot(schedule_snapshot);
        dto
    }

    /// Test-only snapshot of scheduling metadata (never cache content).
    #[cfg(test)]
    pub(crate) fn lane_snapshot(&self) -> ClaudeLiveLane {
        self.state
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .lane
            .clone()
    }
}

#[cfg(test)]
#[path = "claude_live_runtime_tests.rs"]
mod tests;
