use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};

use chrono::{DateTime, Utc};

use super::*;
use crate::claude_statusline::{Snapshot as StatuslineSnapshot, StoreRead, WindowReading};
use crate::claude_usage_cache::{CacheReading, CacheWindow, FileStamp};
use crate::history::QuotaHistoryStore;
use crate::last_good::ProviderLastGoodStore;
use crate::provider_prefs::ProviderPrefsStore;
use crate::runtime::{ProviderKind, ProviderSpec, ProviderUsageDto, RuntimeCore, RuntimeSnapshot};

const BASE_T: i64 = 1_800_000_000;

fn dt(epoch_s: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(epoch_s, 0).expect("valid timestamp")
}

fn temp_file(tag: &str, name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "limitscope-claude-live-rt-{tag}-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

#[derive(Clone)]
struct FakeClock {
    now_s: Arc<AtomicI64>,
}

impl FakeClock {
    fn new(start_s: i64) -> Self {
        Self {
            now_s: Arc::new(AtomicI64::new(start_s)),
        }
    }

    fn get(&self) -> i64 {
        self.now_s.load(Ordering::SeqCst)
    }

    fn set(&self, epoch_s: i64) {
        self.now_s.store(epoch_s, Ordering::SeqCst);
    }

    fn advance(&self, secs: i64) -> i64 {
        self.now_s.fetch_add(secs, Ordering::SeqCst) + secs
    }

    fn fn_arc(&self) -> Arc<dyn Fn() -> DateTime<Utc> + Send + Sync> {
        let now_s = self.now_s.clone();
        Arc::new(move || dt(now_s.load(Ordering::SeqCst)))
    }
}

struct FakeSourceState {
    enabled: bool,
    stamps: SourceStamps,
    statusline: StoreRead,
    receipt: Option<i64>,
    cache: Option<CacheReading>,
    stamp_seq: i64,
}

#[derive(Clone)]
struct FakeSourceReader {
    state: Arc<Mutex<FakeSourceState>>,
    stat_calls: Arc<AtomicUsize>,
    read_calls: Arc<AtomicUsize>,
    last_stat_thread: Arc<Mutex<Option<std::thread::ThreadId>>>,
    last_read_thread: Arc<Mutex<Option<std::thread::ThreadId>>>,
}

impl FakeSourceReader {
    fn new() -> Self {
        Self {
            state: Arc::new(Mutex::new(FakeSourceState {
                enabled: true,
                stamps: SourceStamps {
                    store: None,
                    receipt: None,
                    cache: None,
                },
                statusline: StoreRead::Missing,
                receipt: None,
                cache: None,
                stamp_seq: 1,
            })),
            stat_calls: Arc::new(AtomicUsize::new(0)),
            read_calls: Arc::new(AtomicUsize::new(0)),
            last_stat_thread: Arc::new(Mutex::new(None)),
            last_read_thread: Arc::new(Mutex::new(None)),
        }
    }

    fn set_cache(&self, cache: Option<CacheReading>) {
        let mut s = self.state.lock().unwrap();
        s.cache = cache;
        s.stamp_seq += 1;
        s.stamps.cache = cache.map(|_| FileStamp {
            modified_ms: s.stamp_seq * 1000,
            size: 256 + s.stamp_seq as u64,
        });
    }

    /// Simulates Claude Code writing an unrelated key into `.claude.json`:
    /// metadata stamp changes while `cachedUsageUtilization` stays identical.
    fn bump_cache_stamp_only(&self) {
        let mut s = self.state.lock().unwrap();
        s.stamp_seq += 1;
        s.stamps.cache = Some(FileStamp {
            modified_ms: s.stamp_seq * 1000,
            size: 512 + s.stamp_seq as u64,
        });
    }

    fn set_statusline(
        &self,
        five_hour: Option<WindowReading>,
        seven_day: Option<WindowReading>,
        receipt: Option<i64>,
    ) {
        let mut s = self.state.lock().unwrap();
        s.stamp_seq += 1;
        s.statusline = StoreRead::Valid(StatuslineSnapshot {
            version: 1,
            source: crate::claude_statusline::SOURCE.to_string(),
            five_hour,
            seven_day,
        });
        s.stamps.store = Some(FileStamp {
            modified_ms: s.stamp_seq * 1000,
            size: 128 + s.stamp_seq as u64,
        });
        if let Some(r) = receipt {
            s.receipt = Some(r);
            s.stamps.receipt = Some(FileStamp {
                modified_ms: r * 1000,
                size: 64 + s.stamp_seq as u64,
            });
        }
    }

    fn stats(&self) -> usize {
        self.stat_calls.load(Ordering::SeqCst)
    }

    fn reads(&self) -> usize {
        self.read_calls.load(Ordering::SeqCst)
    }
}

impl ClaudeSourceReader for FakeSourceReader {
    fn server_lane_enabled(&self) -> bool {
        self.state.lock().unwrap().enabled
    }

    fn read_stamps(&self) -> SourceStamps {
        self.stat_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_stat_thread.lock().unwrap() = Some(std::thread::current().id());
        self.state.lock().unwrap().stamps
    }

    fn read_sources(&self, _now: DateTime<Utc>) -> ClaudeSources {
        self.read_calls.fetch_add(1, Ordering::SeqCst);
        *self.last_read_thread.lock().unwrap() = Some(std::thread::current().id());
        let s = self.state.lock().unwrap();
        ClaudeSources {
            statusline: s.statusline.clone(),
            receipt: s.receipt,
            five_hour_confirmation: None,
            cache: s.cache,
        }
    }
}

fn claude_spec() -> ProviderSpec {
    ProviderSpec {
        kind: ProviderKind::ClaudeCode,
        fetch: Arc::new(|| Box::pin(async { unreachable!("cycle routes ClaudeCode via engine") })),
    }
}

fn build_runtime(
    clock: &FakeClock,
    sources: FakeSourceReader,
    native_reader: NativeReaderFn,
    extra_specs: Vec<ProviderSpec>,
    with_prefs: bool,
    history: Option<Arc<QuotaHistoryStore>>,
) -> (Arc<RuntimeCore>, Arc<ClaudeLiveEngine>) {
    let engine = Arc::new(ClaudeLiveEngine::new(
        clock.fn_arc(),
        Arc::new(sources),
        native_reader,
    ));
    let mut specs = vec![claude_spec()];
    specs.extend(extra_specs);
    let clock_fn = clock.fn_arc();
    let mut core = RuntimeCore::with_injections(
        specs,
        5,
        Box::new(|| 0),
        Box::new(move || clock_fn()),
    )
    .with_claude_live(engine.clone())
    .with_history_store(history);
    if with_prefs {
        let prefs = Arc::new(ProviderPrefsStore::open(temp_file(
            "prefs",
            "provider-prefs-v1.json",
        )));
        core = core.with_provider_preferences(Some(prefs));
    }
    (Arc::new(core), engine)
}

fn claude_entry(snapshot: &RuntimeSnapshot) -> &ProviderUsageDto {
    snapshot
        .providers
        .iter()
        .find(|p| p.id == "claude-code")
        .expect("claude-code entry present")
}

fn limit_percent(dto: &ProviderUsageDto, label: &str) -> Option<f64> {
    dto.limits
        .iter()
        .find(|l| l.label == label)
        .map(|l| l.used_percent)
}

fn parse_iso_s(iso: &str) -> i64 {
    DateTime::parse_from_rfc3339(iso)
        .expect("valid RFC3339")
        .timestamp()
}

// =========================================================================
// Defect a: cycle / startup / manual refresh uses the ONE merged engine
// =========================================================================

#[tokio::test]
async fn defect_a_cycle_preserves_merged_reading_and_claude_live() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    sources.set_statusline(
        Some(WindowReading {
            used_percent: 20.0,
            resets_at: BASE_T + 3600,
            observed_at: BASE_T - 600,
        }),
        None,
        Some(BASE_T - 600),
    );
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 60) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 45.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: Some(CacheWindow {
            used_percent: 30.0,
            resets_at: Some(BASE_T + 86_400),
        }),
    }));

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(|| Err(NativeReadError::Unavailable)),
        vec![],
        false,
        None,
    );

    // The scheduler publishes its plan (next shared tick, effective interval);
    // the lane reads it for a truthful nextCheckAt.
    engine.tick_schedule.set(Some((BASE_T + 300, 300)));

    // Startup / periodic / manual refresh cycle MUST build the merged reading
    // WITH claudeLive (on ff84ada it rebuilt statusLine-only 20% and dropped claudeLive).
    core.run_cycle().await;
    let snap = core.snapshot();
    let claude = claude_entry(&snap);
    assert_eq!(limit_percent(claude, "5-hour"), Some(45.0));
    assert_eq!(limit_percent(claude, "7-day"), Some(30.0));
    let live = claude.claude_live.as_ref().expect("claudeLive must stay present after cycle");
    assert_eq!(live.state, "ok");
    assert_eq!(live.source, "server");
    // nextCheckAt is the first expected shared tick at/after eligibility.
    assert_eq!(
        parse_iso_s(live.next_check_at.as_deref().expect("nextCheckAt present")),
        BASE_T + 300
    );

    // A second 5-minute cycle later still preserves the merged reading and claudeLive.
    clock.advance(60);
    core.run_cycle().await;
    let snap2 = core.snapshot();
    let claude2 = claude_entry(&snap2);
    assert_eq!(limit_percent(claude2, "5-hour"), Some(45.0));
    assert!(claude2.claude_live.is_some());
}

// =========================================================================
// Defect b: backoff and idle intervals measured from last attempt (stale/no cache)
// =========================================================================

#[tokio::test]
async fn defect_b_backoff_measured_from_last_attempt_with_no_cache_and_stale_cache() {
    // Part 1: NO cache reading, every native read fails -> backoff 10, 20, 40, 60, 60 min.
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let starts: Arc<Mutex<Vec<i64>>> = Arc::new(Mutex::new(Vec::new()));
    let starts_cb = starts.clone();
    let clock_cb = clock.clone();

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            starts_cb.lock().unwrap().push(clock_cb.get());
            Err(NativeReadError::Unavailable)
        }),
        vec![],
        false,
        None,
    );

    // Simulate 4 hours in 60s steps; every 5 minutes a shared cycle opens a
    // read slot (the resting Auto-refresh pace), aligned with the
    // 10/20/40/60m backoff boundaries.
    for step in 0..=240 {
        clock.set(BASE_T + step * 60);
        if step % 5 == 0 {
            match engine.open_read_slot(clock.get()) {
                crate::claude_live_lane::SlotPlan::StartNow => {
                    core.run_claude_live_tick(|_| {}).await;
                }
                crate::claude_live_lane::SlotPlan::DueAt(at) => {
                    clock.set(at);
                    core.run_claude_live_tick(|_| {}).await;
                    clock.set(BASE_T + step * 60);
                }
                crate::claude_live_lane::SlotPlan::NoRead => {}
            }
        }
        core.run_claude_live_tick(|_| {}).await;
    }

    let times = starts.lock().unwrap().clone();
    let offsets_min: Vec<i64> = times.iter().map(|t| (t - BASE_T) / 60).collect();
    assert_eq!(
        offsets_min,
        vec![0, 10, 30, 70, 130, 190],
        "no-cache failures must back off 10, 20, 40, 60, 60 min (never 5 min)"
    );

    // Part 2: OLD cache (2 hours old) + failures -> same 10, 20, 40, 60 min backoff,
    // then external true fetch resets backoff back to Ok.
    let clock2 = FakeClock::new(BASE_T);
    let sources2 = FakeSourceReader::new();
    sources2.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 7200) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 35.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));
    let starts2: Arc<Mutex<Vec<i64>>> = Arc::new(Mutex::new(Vec::new()));
    let starts2_cb = starts2.clone();
    let clock2_cb = clock2.clone();
    let (core2, engine2) = build_runtime(
        &clock2,
        sources2.clone(),
        Arc::new(move || {
            starts2_cb.lock().unwrap().push(clock2_cb.get());
            Err(NativeReadError::Unavailable)
        }),
        vec![],
        false,
        None,
    );

    for step in 0..=75 {
        clock2.set(BASE_T + step * 60);
        if step % 5 == 0 {
            match engine2.open_read_slot(clock2.get()) {
                crate::claude_live_lane::SlotPlan::StartNow => {
                    core2.run_claude_live_tick(|_| {}).await;
                }
                crate::claude_live_lane::SlotPlan::DueAt(at) => {
                    clock2.set(at);
                    core2.run_claude_live_tick(|_| {}).await;
                    clock2.set(BASE_T + step * 60);
                }
                crate::claude_live_lane::SlotPlan::NoRead => {}
            }
        }
        core2.run_claude_live_tick(|_| {}).await;
    }
    let offsets2: Vec<i64> = starts2
        .lock()
        .unwrap()
        .iter()
        .map(|t| (t - BASE_T) / 60)
        .collect();
    assert_eq!(offsets2, vec![0, 10, 30, 70]);
    assert_eq!(engine2.lane_snapshot().backoff_level, 4);

    // Another Claude Code process refreshes `.claude.json`: backoff resets immediately.
    let ext_t = BASE_T + 76 * 60;
    clock2.set(ext_t);
    sources2.set_cache(Some(CacheReading {
        fetched_at_ms: ext_t * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 38.0,
            resets_at: Some(ext_t + 3600),
        }),
        seven_day: None,
    }));
    let mut emitted = Vec::new();
    core2
        .run_claude_live_tick(|snap| emitted.push(snap))
        .await;
    assert_eq!(engine2.lane_snapshot().backoff_level, 0);
    assert_eq!(
        claude_entry(emitted.last().expect("external fetch publishes"))
            .claude_live
            .as_ref()
            .unwrap()
            .state,
        "ok"
    );
}

// =========================================================================
// Defect c: checking -> ok and checking -> backoff publish even when windows equal
// =========================================================================

#[tokio::test]
async fn defect_c_publishes_checking_ok_and_checking_backoff_with_unchanged_windows() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 3600) * 1000, // 1h old -> immediately due
        five_hour: Some(CacheWindow {
            used_percent: 25.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));

    let fail_next = Arc::new(AtomicBool::new(false));
    let fail_cb = fail_next.clone();
    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            if fail_cb.load(Ordering::SeqCst) {
                Err(NativeReadError::Unavailable)
            } else {
                // Succeed without moving fetchedAtMs (replay: windows unchanged!).
                Ok(NativeObservation {
                    five_hour: Some(NativeWindow {
                        used_percent: 25.0,
                        resets_at: BASE_T + 3600,
                    }),
                    seven_day: None,
                })
            }
        }),
        vec![],
        false,
        None,
    );

    // The scheduler publishes its plan: next shared tick at BASE_T+300.
    engine.tick_schedule.set(Some((BASE_T + 300, 300)));

    // Tick 1 (a shared cycle opens the read slot): starts native read -> must
    // emit BOTH "checking" and "ok" even though the windows stayed at 25.0%.
    engine.open_read_slot(BASE_T);
    let mut snaps = Vec::new();
    core.run_claude_live_tick(|s| snaps.push(s)).await;
    let states: Vec<&str> = snaps
        .iter()
        .map(|s| claude_entry(s).claude_live.as_ref().unwrap().state)
        .collect();
    assert_eq!(states, vec!["checking", "ok"]);
    assert!(claude_entry(&snaps[0]).claude_live.as_ref().unwrap().next_check_at.is_none());
    let scheduled_next = parse_iso_s(
        claude_entry(&snaps[1])
            .claude_live
            .as_ref()
            .unwrap()
            .next_check_at
            .as_deref()
            .expect("ok snapshot carries nextCheckAt"),
    );
    // The replay leaves the floor from the attempt: the next shared tick.
    assert_eq!(scheduled_next, BASE_T + 300);

    // Idle ticks before the next cycle must emit ZERO snapshots (nextCheckAt
    // must not trigger publishes on a timer). The scheduler's plan stays at
    // the next 5-minute boundary.
    let mut idle_emits = 0usize;
    for offset in [5, 60, 299] {
        clock.set(BASE_T + offset);
        engine.tick_schedule.set(Some((BASE_T + 300, 300)));
        core.run_claude_live_tick(|_| idle_emits += 1).await;
    }
    assert_eq!(idle_emits, 0, "idle ticks must not publish");

    // The next cycle opens its slot; the attempt fails -> must emit BOTH
    // "checking" and "backoff" with windows still unchanged at 25.0%.
    fail_next.store(true, Ordering::SeqCst);
    clock.set(scheduled_next);
    engine.tick_schedule.set(Some((BASE_T + 600, 300)));
    engine.open_read_slot(scheduled_next);
    let mut fail_snaps = Vec::new();
    core.run_claude_live_tick(|s| fail_snaps.push(s)).await;
    let fail_states: Vec<&str> = fail_snaps
        .iter()
        .map(|s| claude_entry(s).claude_live.as_ref().unwrap().state)
        .collect();
    assert_eq!(fail_states, vec!["checking", "backoff"]);
    let backoff_next = parse_iso_s(
        claude_entry(&fail_snaps[1])
            .claude_live
            .as_ref()
            .unwrap()
            .next_check_at
            .as_deref()
            .expect("backoff snapshot carries nextCheckAt"),
    );
    // Backoff 10 min from the attempt -> the first expected tick at/after it.
    assert_eq!(backoff_next, scheduled_next + 10 * 60);
}
// =========================================================================
// Defect d: concurrent publish during read never leaves "checking" stuck;
//           panic in native reader clears in-flight and publishes "backoff"
// =========================================================================

#[tokio::test]
async fn defect_d_final_state_publishes_after_concurrent_publish_and_clears_in_flight_on_panic() {
    // Part 1: another publish lands while native read is in flight.
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 3600) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 30.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));

    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let entered_slot = Arc::new(Mutex::new(Some(entered_tx)));
    let release_slot = Arc::new(Mutex::new(release_rx));
    let sources_cb = sources.clone();
    let clock_cb = clock.clone();

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            if let Some(tx) = entered_slot.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = release_slot.lock().unwrap().recv();
            let t = clock_cb.get();
            sources_cb.set_cache(Some(CacheReading {
                fetched_at_ms: t * 1000,
                five_hour: Some(CacheWindow {
                    used_percent: 32.0,
                    resets_at: Some(t + 3600),
                }),
                seven_day: None,
            }));
            Ok(NativeObservation {
                five_hour: Some(NativeWindow {
                    used_percent: 32.0,
                    resets_at: t + 3600,
                }),
                seven_day: None,
            })
        }),
        vec![],
        false,
        None,
    );

    let core_task = core.clone();
    let emitted = Arc::new(Mutex::new(Vec::new()));
    let emitted_task = emitted.clone();
    // A shared cycle opens the read slot; the lane tick then starts the read.
    engine.open_read_slot(clock.get());
    let handle = tokio::spawn(async move {
        core_task
            .run_claude_live_tick(|snap| emitted_task.lock().unwrap().push(snap))
            .await;
    });

    // Wait until native read is in flight (after "checking" published).
    entered_rx.await.unwrap();
    assert_eq!(
        claude_entry(&core.snapshot()).claude_live.as_ref().unwrap().state,
        "checking"
    );

    // Simulate a concurrent publish advancing the generation while read runs
    // (e.g. a statusLine hook arrived mid-read).
    sources.set_statusline(
        Some(WindowReading {
            used_percent: 31.0,
            resets_at: BASE_T + 3600,
            observed_at: BASE_T + 1,
        }),
        None,
        Some(BASE_T + 1),
    );
    clock.set(BASE_T + 1);
    core.run_claude_live_tick(|_| {}).await;

    // Release the in-flight native read.
    clock.set(BASE_T + 3);
    release_tx.send(()).unwrap();
    handle.await.unwrap();

    let final_snap = core.snapshot();
    let final_claude = claude_entry(&final_snap);
    assert_eq!(
        final_claude.claude_live.as_ref().unwrap().state,
        "ok",
        "checking must NEVER remain stuck after a concurrent publish"
    );
    assert_eq!(limit_percent(final_claude, "5-hour"), Some(32.0));
    assert!(!engine.lane_snapshot().read_in_flight);

    // Part 2: native reader panics inside spawn_blocking -> in_flight cleared,
    // "backoff" published, next attempt after 10 min succeeds.
    let clock2 = FakeClock::new(BASE_T);
    let sources2 = FakeSourceReader::new();
    let should_panic = Arc::new(AtomicBool::new(true));
    let panic_cb = should_panic.clone();
    let sources2_cb = sources2.clone();
    let clock2_cb = clock2.clone();

    let (core2, engine2) = build_runtime(
        &clock2,
        sources2.clone(),
        Arc::new(move || {
            if panic_cb.load(Ordering::SeqCst) {
                panic!("simulated native reader crash");
            }
            let t = clock2_cb.get();
            sources2_cb.set_cache(Some(CacheReading {
                fetched_at_ms: t * 1000,
                five_hour: Some(CacheWindow {
                    used_percent: 12.0,
                    resets_at: Some(t + 3600),
                }),
                seven_day: None,
            }));
            Ok(NativeObservation {
                five_hour: Some(NativeWindow {
                    used_percent: 12.0,
                    resets_at: t + 3600,
                }),
                seven_day: None,
            })
        }),
        vec![],
        false,
        None,
    );

    let mut panic_snaps = Vec::new();
    // A shared cycle opens the read slot for the panicking read.
    engine2.open_read_slot(clock2.get());
    core2
        .run_claude_live_tick(|snap| panic_snaps.push(snap))
        .await;
    assert!(!engine2.lane_snapshot().read_in_flight, "in_flight must clear on panic");
    let panic_states: Vec<&str> = panic_snaps
        .iter()
        .map(|s| claude_entry(s).claude_live.as_ref().unwrap().state)
        .collect();
    assert_eq!(panic_states, vec!["checking", "backoff"]);

    // After 10-min backoff, recovery succeeds in the next cycle's slot.
    should_panic.store(false, Ordering::SeqCst);
    clock2.advance(10 * 60);
    engine2.open_read_slot(clock2.get());
    core2.run_claude_live_tick(|_| {}).await;
    let recovered = core2.snapshot();
    assert_eq!(
        claude_entry(&recovered).claude_live.as_ref().unwrap().state,
        "ok"
    );
    assert_eq!(limit_percent(claude_entry(&recovered), "5-hour"), Some(12.0));
}

// =========================================================================
// Defect e: unrelated .claude.json writes neither publish spuriously nor
//           start native reads outside a read slot
// =========================================================================

#[tokio::test]
async fn defect_e_unrelated_cache_writes_do_not_publish_or_start_reads_outside_a_slot() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    // StatusLine is newer (40%) than cache (35%), so merged != raw cache,
    // AND receipt is Some(BASE_T). On ff84ada, previous_receipt=None AND
    // merged-vs-cache comparison flagged EVERY unrelated .claude.json write
    // as external activity so the lane never idled.
    sources.set_statusline(
        Some(WindowReading {
            used_percent: 40.0,
            resets_at: BASE_T + 18_000,
            observed_at: BASE_T,
        }),
        None,
        Some(BASE_T),
    );
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 30) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 35.0,
            resets_at: Some(BASE_T + 18_000),
        }),
        seven_day: None,
    }));

    let sources_cb = sources.clone();
    let clock_cb = clock.clone();
    let starts: Arc<Mutex<Vec<i64>>> = Arc::new(Mutex::new(Vec::new()));
    let starts_cb = starts.clone();

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            let t = clock_cb.get();
            starts_cb.lock().unwrap().push(t);
            // Refresh fetchedAtMs with unchanged usage (40% already shown).
            sources_cb.set_cache(Some(CacheReading {
                fetched_at_ms: t * 1000,
                five_hour: Some(CacheWindow {
                    used_percent: 40.0,
                    resets_at: Some(BASE_T + 18_000),
                }),
                seven_day: None,
            }));
            Ok(NativeObservation {
                five_hour: Some(NativeWindow {
                    used_percent: 40.0,
                    resets_at: BASE_T + 18_000,
                }),
                seven_day: None,
            })
        }),
        vec![],
        false,
        None,
    );

    // Initial tick seeds state.
    core.run_claude_live_tick(|_| {}).await;

    // Advance 2 hours; every 2 minutes Claude Code writes an unrelated key to
    // `.claude.json` (cache stamp bumps, cachedUsageUtilization unchanged).
    // No shared cycle runs, so no read slot ever opens: no native read may
    // start, and unrelated writes must not publish spuriously.
    let mut spurious_publishes = 0usize;
    let mut prev_health = claude_entry(&core.snapshot()).health;
    for min in 1..=120 {
        let t = BASE_T + min * 60;
        clock.set(t);
        if min % 2 == 0 {
            sources.bump_cache_stamp_only();
        }
        let before_starts = starts.lock().unwrap().len();
        let mut emitted_here = Vec::new();
        core.run_claude_live_tick(|s| emitted_here.push(s)).await;
        assert_eq!(
            starts.lock().unwrap().len(),
            before_starts,
            "no native read may start outside a read slot (minute {min})"
        );
        for snap in emitted_here {
            let h = claude_entry(&snap).health;
            // Only a real Live -> Stale freshness transition may publish.
            if h == prev_health {
                spurious_publishes += 1;
            }
            prev_health = h;
        }
    }

    assert_eq!(
        spurious_publishes, 0,
        "unrelated .claude.json writes must not trigger spurious publishes"
    );

    // A shared cycle opens a read slot: once the lane is due (here: the
    // known reset's post-reset instant), the read starts inside the slot.
    let due = BASE_T + 18_000 + 60;
    clock.set(due);
    let plan = engine.open_read_slot(due);
    assert_eq!(plan, crate::claude_live_lane::SlotPlan::StartNow);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(
        starts.lock().unwrap().as_slice(),
        &[due],
        "the slotted read must start when the lane is due"
    );
}
// =========================================================================
// Defect f: post-reset read fires 60 s after reset even after expired window
//           was removed at reset
// =========================================================================

#[tokio::test]
async fn defect_f_post_reset_read_fires_after_expired_window_removed() {
    let reset_at = BASE_T + 120;
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    // Fresh server reading at BASE_T - 60; the known reset's post-reset
    // one-shot (reset_at + 60) is the only read due before the next slot.
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 60) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 65.0,
            resets_at: Some(reset_at),
        }),
        seven_day: Some(CacheWindow {
            used_percent: 40.0,
            resets_at: Some(BASE_T + 86_400),
        }),
    }));

    let starts: Arc<Mutex<Vec<i64>>> = Arc::new(Mutex::new(Vec::new()));
    let starts_cb = starts.clone();
    let clock_cb = clock.clone();
    let sources_cb = sources.clone();

    let (core, _engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            let t = clock_cb.get();
            starts_cb.lock().unwrap().push(t);
            sources_cb.set_cache(Some(CacheReading {
                fetched_at_ms: t * 1000,
                five_hour: Some(CacheWindow {
                    used_percent: 0.0,
                    resets_at: None,
                }),
                seven_day: Some(CacheWindow {
                    used_percent: 40.0,
                    resets_at: Some(BASE_T + 86_400),
                }),
            }));
            Ok(NativeObservation {
                five_hour: None,
                seven_day: Some(NativeWindow {
                    used_percent: 40.0,
                    resets_at: BASE_T + 86_400,
                }),
            })
        }),
        vec![],
        false,
        None,
    );

    // Seed state at BASE_T. No read slot is open, so no regular read starts;
    // only the post-reset one-shot may fire later.
    core.run_claude_live_tick(|_| {}).await;
    // Check that 5-hour is currently shown.
    assert_eq!(limit_percent(claude_entry(&core.snapshot()), "5-hour"), Some(65.0));

    // At T = reset_at: expired 5-hour window MUST be removed from display.
    clock.set(reset_at);
    let mut expiry_emits = Vec::new();
    core.run_claude_live_tick(|s| expiry_emits.push(s)).await;
    assert_eq!(expiry_emits.len(), 1);
    assert_eq!(
        limit_percent(claude_entry(&expiry_emits[0]), "5-hour"),
        None,
        "expired 5-hour window must leave display at reset"
    );
    assert!(starts.lock().unwrap().is_empty(), "must wait 60s after reset");

    // At T = reset_at + 55: still not due.
    clock.set(reset_at + 55);
    core.run_claude_live_tick(|_| {}).await;
    assert!(starts.lock().unwrap().is_empty());

    // At T = reset_at + 60: post-reset read MUST fire even though 5-hour was
    // already removed from limits at reset_at!
    clock.set(reset_at + 60);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(starts.lock().unwrap().as_slice(), &[reset_at + 60]);

    // Must not fire again 5 seconds later.
    clock.set(reset_at + 65);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(starts.lock().unwrap().as_slice(), &[reset_at + 60]);
}

// =========================================================================
// Defect g: when cache key is missing, native response IS merged and shown
// =========================================================================

#[tokio::test]
async fn defect_g_cache_missing_merges_and_shows_native_observation() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new(); // No cache key, no statusLine.

    let native_pct = Arc::new(Mutex::new(37.0f64));
    let pct_cb = native_pct.clone();

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            let pct = *pct_cb.lock().unwrap();
            Ok(NativeObservation {
                five_hour: Some(NativeWindow {
                    used_percent: pct,
                    resets_at: BASE_T + 10_000,
                }),
                seven_day: Some(NativeWindow {
                    used_percent: 18.0,
                    resets_at: BASE_T + 86_400,
                }),
            })
        }),
        vec![],
        false,
        None,
    );

    // First tick (a shared cycle opens the read slot): native read runs while
    // `.claude.json` cache key is missing.
    engine.open_read_slot(clock.get());
    core.run_claude_live_tick(|_| {}).await;
    let snap1 = core.snapshot();
    let claude1 = claude_entry(&snap1);
    assert_eq!(claude1.health, ProviderHealth::Live);
    assert_eq!(limit_percent(claude1, "5-hour"), Some(37.0));
    assert_eq!(limit_percent(claude1, "7-day"), Some(18.0));
    assert_eq!(claude1.claude_live.as_ref().unwrap().source, "server");
    assert_eq!(claude1.claude_live.as_ref().unwrap().state, "ok");
    let first_obs = claude1.limits[0].observed_at.clone().unwrap();

    // A cycle right after must ALSO keep the merged native fallback reading.
    core.run_cycle().await;
    assert_eq!(limit_percent(claude_entry(&core.snapshot()), "5-hour"), Some(37.0));

    // Second read 15m later with UNCHANGED values: observation time must NOT
    // advance on an unproven cache-missing replay.
    clock.advance(15 * 60);
    engine.open_read_slot(clock.get());
    core.run_claude_live_tick(|_| {}).await;
    let snap2 = core.snapshot();
    assert_eq!(
        claude_entry(&snap2).limits[0].observed_at.as_ref(),
        Some(&first_obs),
        "unchanged cache-missing native response must not advance observedAt"
    );

    // Third read 15m later with CHANGED 5-hour (42%): updates value & advances observedAt.
    *native_pct.lock().unwrap() = 42.0;
    clock.advance(15 * 60);
    engine.open_read_slot(clock.get());
    core.run_claude_live_tick(|_| {}).await;
    let snap3 = core.snapshot();
    let claude3 = claude_entry(&snap3);
    assert_eq!(limit_percent(claude3, "5-hour"), Some(42.0));
    assert_ne!(claude3.limits[0].observed_at.as_ref(), Some(&first_obs));
}

// =========================================================================
// Defect h: nextCheckAt matches native_read_decision across all modes
// =========================================================================

#[tokio::test]
async fn defect_h_next_check_at_matches_exact_start_time_across_modes() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let mode = Arc::new(Mutex::new("ok"));
    let mode_cb = mode.clone();
    let clock_cb = clock.clone();
    let sources_cb = sources.clone();
    let starts = Arc::new(AtomicUsize::new(0));
    let starts_cb = starts.clone();

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            starts_cb.fetch_add(1, Ordering::SeqCst);
            let t = clock_cb.get();
            match *mode_cb.lock().unwrap() {
                "ok" => {
                    sources_cb.set_cache(Some(CacheReading {
                        fetched_at_ms: t * 1000,
                        five_hour: Some(CacheWindow {
                            used_percent: 50.0,
                            resets_at: Some(t + 18_000),
                        }),
                        seven_day: None,
                    }));
                    Ok(NativeObservation {
                        five_hour: Some(NativeWindow {
                            used_percent: 50.0,
                            resets_at: t + 18_000,
                        }),
                        seven_day: None,
                    })
                }
                "fail" => Err(NativeReadError::Unavailable),
                "unavail" => Err(NativeReadError::UnsupportedCli),
                _ => unreachable!(),
            }
        }),
        vec![],
        false,
        None,
    );

    // Helper: assert the published nextCheckAt is the EXACT second the next
    // start fires — in the shared cycle that opens its read slot then.
    async fn assert_next_check_is_exact(
        core: &Arc<RuntimeCore>,
        engine: &Arc<ClaudeLiveEngine>,
        clock: &FakeClock,
        starts: &AtomicUsize,
    ) {
        let next_at = parse_iso_s(
            claude_entry(&core.snapshot())
                .claude_live
                .as_ref()
                .unwrap()
                .next_check_at
                .as_deref()
                .expect("nextCheckAt present"),
        );
        let before = starts.load(Ordering::SeqCst);
        // One second before: no cycle, no slot — the metadata tick must not start.
        clock.set(next_at - 1);
        core.run_claude_live_tick(|_| {}).await;
        assert_eq!(
            starts.load(Ordering::SeqCst),
            before,
            "must NOT start 1s before nextCheckAt"
        );
        // At nextCheckAt a shared cycle opens its slot: the read starts exactly then.
        clock.set(next_at);
        engine.tick_schedule.set(Some((next_at + 300, 300)));
        engine.open_read_slot(next_at);
        core.run_claude_live_tick(|_| {}).await;
        assert_eq!(
            starts.load(Ordering::SeqCst),
            before + 1,
            "MUST start at exact nextCheckAt"
        );
    }

    // The scheduler publishes its plan: next shared tick at BASE_T+300.
    engine.tick_schedule.set(Some((BASE_T + 300, 300)));

    // 1. Initial read in the first cycle's slot -> ok.
    engine.open_read_slot(BASE_T);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(starts.load(Ordering::SeqCst), 1);
    assert_next_check_is_exact(&core, &engine, &clock, &starts).await;

    // 2. Failure -> backoff (10m).
    *mode.lock().unwrap() = "fail";
    assert_next_check_is_exact(&core, &engine, &clock, &starts).await;
    assert_eq!(
        claude_entry(&core.snapshot()).claude_live.as_ref().unwrap().state,
        "backoff"
    );

    // 3. UnsupportedCli -> unavailable (60m).
    *mode.lock().unwrap() = "unavail";
    assert_next_check_is_exact(&core, &engine, &clock, &starts).await;
    assert_eq!(
        claude_entry(&core.snapshot()).claude_live.as_ref().unwrap().state,
        "unavailable"
    );

    // 4. Recovery after 60m -> ok.
    *mode.lock().unwrap() = "ok";
    assert_next_check_is_exact(&core, &engine, &clock, &starts).await;
    assert_eq!(
        claude_entry(&core.snapshot()).claude_live.as_ref().unwrap().state,
        "ok"
    );
}
// =========================================================================
// Defect i (runtime path): startup with no previous rejects lower statusLine
// =========================================================================

#[tokio::test]
async fn defect_i_runtime_startup_rejects_statusline_lower_than_server() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 60) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 55.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));
    sources.set_statusline(
        Some(WindowReading {
            used_percent: 42.0,
            resets_at: BASE_T + 3600,
            observed_at: BASE_T - 10,
        }),
        None,
        Some(BASE_T - 10),
    );

    let (core, _) = build_runtime(
        &clock,
        sources,
        Arc::new(|| Err(NativeReadError::Unavailable)),
        vec![],
        false,
        None,
    );

    core.run_cycle().await;
    let snap = core.snapshot();
    let claude = claude_entry(&snap);
    assert_eq!(limit_percent(claude, "5-hour"), Some(55.0));
    assert_eq!(claude.claude_live.as_ref().unwrap().source, "server");
}

// =========================================================================
// Defect j: file reads run off async worker thread & isolated instances
// =========================================================================

#[tokio::test]
async fn defect_j_file_reads_run_on_blocking_thread_and_runtimes_are_isolated() {
    let worker_thread = std::thread::current().id();
    let clock_a = FakeClock::new(BASE_T);
    let clock_b = FakeClock::new(BASE_T + 50_000);
    let sources_a = FakeSourceReader::new();
    let sources_b = FakeSourceReader::new();
    sources_a.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 30) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 11.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));
    sources_b.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T + 50_000 - 30) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 77.0,
            resets_at: Some(BASE_T + 50_000 + 3600),
        }),
        seven_day: None,
    }));

    let (core_a, _) = build_runtime(
        &clock_a,
        sources_a.clone(),
        Arc::new(|| Err(NativeReadError::Unavailable)),
        vec![],
        false,
        None,
    );
    let (core_b, _) = build_runtime(
        &clock_b,
        sources_b.clone(),
        Arc::new(|| Err(NativeReadError::Unavailable)),
        vec![],
        false,
        None,
    );

    core_a.run_claude_live_tick(|_| {}).await;
    core_b.run_claude_live_tick(|_| {}).await;

    // On current-thread tokio test runtime, spawn_blocking MUST use a
    // different OS thread from the async worker thread.
    assert_ne!(
        *sources_a.last_stat_thread.lock().unwrap(),
        Some(worker_thread),
        "file stat must not run on async worker thread"
    );
    assert_ne!(
        *sources_a.last_read_thread.lock().unwrap(),
        Some(worker_thread),
        "file read must not run on async worker thread"
    );

    // Both RuntimeCore instances maintain completely independent state.
    assert_eq!(limit_percent(claude_entry(&core_a.snapshot()), "5-hour"), Some(11.0));
    assert_eq!(limit_percent(claude_entry(&core_b.snapshot()), "5-hour"), Some(77.0));
}

// =========================================================================
// Cycle between two lane publishes & history dedup
// =========================================================================

#[tokio::test]
async fn cycle_between_two_lane_publishes_and_no_duplicate_history() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let history_path = temp_file("hist", "quota-history-v1.json");
    let clock_ms = clock.clone();
    let history = Arc::new(QuotaHistoryStore::open_with_clock(
        history_path,
        Box::new(move || clock_ms.get() * 1000),
    ));

    // Lane publish #1: 22% observed at BASE_T - 30.
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 30) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 22.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));

    // Include a slow sibling provider to also verify concurrent fencing.
    let (sibling_entered_tx, sibling_entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (sibling_release_tx, sibling_release_rx) = tokio::sync::oneshot::channel::<()>();
    let entered_slot = Arc::new(Mutex::new(Some(sibling_entered_tx)));
    let release_slot = Arc::new(Mutex::new(Some(sibling_release_rx)));
    let slow_sibling = ProviderSpec {
        kind: ProviderKind::Grok,
        fetch: Arc::new(move || {
            let entered = entered_slot.clone();
            let release = release_slot.clone();
            Box::pin(async move {
                if let Some(tx) = entered.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                let rx = release.lock().unwrap().take();
                if let Some(rx) = rx {
                    let _ = rx.await;
                }
                Ok(crate::runtime::base_usage(
                    ProviderKind::Grok,
                    ProviderHealth::Unknown,
                    vec![],
                ))
            })
        }),
    };

    let (core, _) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(|| Err(NativeReadError::Unavailable)),
        vec![slow_sibling],
        false,
        Some(history.clone()),
    );

    // Lane publish #1.
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(limit_percent(claude_entry(&core.snapshot()), "5-hour"), Some(22.0));
    assert_eq!(history.history().len(), 1);

    // Start a full cycle between lane publish #1 and lane publish #2.
    let core_cycle = core.clone();
    let cycle_task = tokio::spawn(async move { core_cycle.run_cycle().await });
    sibling_entered_rx.await.unwrap();

    // While the cycle is still waiting on Grok, lane publish #2 lands (35% at BASE_T + 10).
    clock.set(BASE_T + 10);
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T + 10) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 35.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(limit_percent(claude_entry(&core.snapshot()), "5-hour"), Some(35.0));

    // Finish the cycle: it MUST NOT overwrite lane publish #2 (35%) with its
    // older 22% reading, and claudeLive stays intact!
    sibling_release_tx.send(()).unwrap();
    cycle_task.await.unwrap();
    let after_cycle = core.snapshot();
    assert_eq!(limit_percent(claude_entry(&after_cycle), "5-hour"), Some(35.0));
    assert!(claude_entry(&after_cycle).claude_live.is_some());

    // Another cycle with the same 35% observation must NOT duplicate history.
    let (core_seq, _) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(|| Err(NativeReadError::Unavailable)),
        vec![],
        false,
        Some(history.clone()),
    );
    core_seq.run_claude_live_tick(|_| {}).await;
    core_seq.run_cycle().await;
    let obs = history.history();
    assert_eq!(
        obs.len(),
        2,
        "exactly one history point per true observation (22% and 35%), no duplicates: {obs:?}"
    );
}

// =========================================================================
// OFF during a read: no late publish, no stat/read/start while OFF
// =========================================================================

#[tokio::test]
async fn switch_off_during_read_blocks_late_publish_and_subsequent_io() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let (entered_tx, entered_rx) = tokio::sync::oneshot::channel::<()>();
    let (release_tx, release_rx) = mpsc::channel::<()>();
    let entered_slot = Arc::new(Mutex::new(Some(entered_tx)));
    let release_slot = Arc::new(Mutex::new(release_rx));
    let sources_cb = sources.clone();

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            if let Some(tx) = entered_slot.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let _ = release_slot.lock().unwrap().recv();
            sources_cb.set_cache(Some(CacheReading {
                fetched_at_ms: (BASE_T + 2) * 1000,
                five_hour: Some(CacheWindow {
                    used_percent: 88.0,
                    resets_at: Some(BASE_T + 3600),
                }),
                seven_day: None,
            }));
            Ok(NativeObservation {
                five_hour: Some(NativeWindow {
                    used_percent: 88.0,
                    resets_at: BASE_T + 3600,
                }),
                seven_day: None,
            })
        }),
        vec![],
        true, // attach ProviderPrefsStore so tool switch is enforced
        None,
    );

    // A shared cycle opens the read slot; the due read starts inside it.
    engine.open_read_slot(BASE_T);

    let emitted = Arc::new(Mutex::new(Vec::new()));
    let emitted_task = emitted.clone();
    let core_task = core.clone();
    let read_task = tokio::spawn(async move {
        core_task
            .run_claude_live_tick(|snap| emitted_task.lock().unwrap().push(snap))
            .await;
    });

    // Wait until native read is running.
    entered_rx.await.unwrap();
    assert_eq!(emitted.lock().unwrap().len(), 1); // "checking"

    // User turns Claude Code switch OFF while the read is in flight!
    let mut flags = HashMap::new();
    flags.insert("claude-code".to_string(), false);
    assert!(core.set_provider_monitoring(&flags));
    let seq_after_off = core.snapshot().seq;

    // Release the in-flight read.
    clock.set(BASE_T + 2);
    release_tx.send(()).unwrap();
    read_task.await.unwrap();

    // in_flight MUST be cleared, and ZERO late snapshot may be published!
    assert!(!engine.lane_snapshot().read_in_flight);
    assert_eq!(emitted.lock().unwrap().len(), 1, "no late publish after OFF");
    assert_eq!(core.snapshot().seq, seq_after_off);
    assert_ne!(limit_percent(claude_entry(&core.snapshot()), "5-hour"), Some(88.0));

    // Subsequent ticks while OFF must perform ZERO stats and ZERO reads.
    let stats_before = sources.stats();
    let reads_before = sources.reads();
    for step in 1..=10 {
        clock.advance(60);
        core.run_claude_live_tick(|_| panic!("no emit while OFF")).await;
        let _ = step;
    }
    assert_eq!(sources.stats(), stats_before, "no stat while switch is OFF");
    assert_eq!(sources.reads(), reads_before, "no read while switch is OFF");
}

// =========================================================================
// Persisted last_good must not bring back an expired window or stale claudeLive
// =========================================================================

#[test]
fn persisted_last_good_never_restores_expired_window_or_stale_claude_live() {
    let clock = FakeClock::new(BASE_T);
    let path = temp_file("lastgood", "provider-last-good-v1.json");
    let expired_iso = dt(BASE_T - 300).to_rfc3339_opts(SecondsFormat::Millis, true);
    let valid_iso = dt(BASE_T + 3600).to_rfc3339_opts(SecondsFormat::Millis, true);
    let saved_at = dt(BASE_T - 600).to_rfc3339_opts(SecondsFormat::Millis, true);
    let raw = serde_json::json!({
        "version": 1,
        "providers": [
            {
                "providerId": "claude-code",
                "providerName": "Claude Code",
                "limits": [
                    { "label": "5-hour", "usedPercent": 92.0, "resetAt": expired_iso },
                    { "label": "7-day", "usedPercent": 50.0, "resetAt": valid_iso }
                ],
                "lastSuccessfulAt": saved_at,
                "claudeLive": { "state": "ok", "source": "server" }
            }
        ]
    });
    std::fs::write(&path, serde_json::to_vec(&raw).unwrap()).unwrap();

    let clock_lg = clock.fn_arc();
    let store = Arc::new(ProviderLastGoodStore::open_with_clock(
        path,
        Box::new(move || clock_lg()),
    ));
    let clock_rt = clock.fn_arc();
    let core = RuntimeCore::with_injections(
        vec![claude_spec()],
        5,
        Box::new(|| 0),
        Box::new(move || clock_rt()),
    )
    .with_last_good_store(Some(store));

    let snap = core.snapshot();
    assert!(
        snap.providers.iter().all(|p| p.id != "claude-code"),
        "persisted last_good must not hydrate claude-code (expired window or stale claudeLive)"
    );
}

// =========================================================================
// Simulated 24-hour day harness (normal, all failing, all replays)
// =========================================================================

#[derive(Clone, Copy)]
enum SimNativeMode {
    /// Normal server fetches: advances `fetchedAtMs` to `now` and returns
    /// current server usage.
    Normal,
    /// Every native read fails with `Unavailable`.
    AllFail,
    /// Every native read succeeds but leaves `fetchedAtMs` unmoved (replay).
    AllReplay,
}

struct SimDayReport {
    start_times: Vec<i64>,
    max_starts_in_any_hour: usize,
    min_gap_s: i64,
    snapshots_emitted: usize,
    final_state: String,
    history_points: usize,
}

async fn run_simulated_24h_day(mode: SimNativeMode) -> SimDayReport {
    // 24-hour schedule starting at BASE_T (00:00), with shared runtime cycles
    // every 5 minutes (the resting Auto-refresh pace) opening read slots:
    // - 00:00..08:00 (8h work): external activity (statusLine receipts + usage
    //   climbing) every 10 min; 5-hour window resets at 03:00 and 08:00.
    // - 08:00..16:00 (8h idle): no activity; 5-hour window reset at 08:00
    //   triggers a post-reset one-shot read at 08:01 (outside any slot).
    // - 16:00..22:00 (6h sleep): computer suspended, no ticks run.
    // - 22:00: resume event (`note_claude_resume`), post-resume read at 22:01.
    // - 22:00..24:00 (2h quiet): slotted reads resume with the cycles.
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let history_path = temp_file("sim24h", "quota-history-v1.json");
    let clock_h = clock.clone();
    let history = Arc::new(QuotaHistoryStore::open_with_clock(
        history_path,
        Box::new(move || clock_h.get() * 1000),
    ));

    let reset_1 = BASE_T + 3 * 3600;
    let reset_2 = BASE_T + 8 * 3600;
    let reset_3 = BASE_T + 13 * 3600;
    let reset_7d = BASE_T + 5 * 86_400;

    // Initial server cache at 00:00.
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: BASE_T * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 5.0,
            resets_at: Some(reset_1),
        }),
        seven_day: Some(CacheWindow {
            used_percent: 10.0,
            resets_at: Some(reset_7d),
        }),
    }));

    let server_five_pct = Arc::new(Mutex::new(5.0f64));
    let server_seven_pct = Arc::new(Mutex::new(10.0f64));
    let server_five_reset = Arc::new(Mutex::new(Some(reset_1)));
    let start_times: Arc<Mutex<Vec<i64>>> = Arc::new(Mutex::new(Vec::new()));

    let st_cb = start_times.clone();
    let clk_cb = clock.clone();
    let src_cb = sources.clone();
    let five_cb = server_five_pct.clone();
    let seven_cb = server_seven_pct.clone();
    let rst_cb = server_five_reset.clone();

    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        Arc::new(move || {
            let t = clk_cb.get();
            st_cb.lock().unwrap().push(t);
            match mode {
                SimNativeMode::Normal => {
                    let five = *five_cb.lock().unwrap();
                    let seven = *seven_cb.lock().unwrap();
                    let rst = *rst_cb.lock().unwrap();
                    src_cb.set_cache(Some(CacheReading {
                        fetched_at_ms: t * 1000,
                        five_hour: Some(CacheWindow {
                            used_percent: five,
                            resets_at: rst,
                        }),
                        seven_day: Some(CacheWindow {
                            used_percent: seven,
                            resets_at: Some(reset_7d),
                        }),
                    }));
                    Ok(NativeObservation {
                        five_hour: rst.map(|r| NativeWindow {
                            used_percent: five,
                            resets_at: r,
                        }),
                        seven_day: Some(NativeWindow {
                            used_percent: seven,
                            resets_at: reset_7d,
                        }),
                    })
                }
                SimNativeMode::AllFail => Err(NativeReadError::Unavailable),
                SimNativeMode::AllReplay => {
                    // Succeeds, but leaves `.claude.json` fetchedAtMs unmoved!
                    let five = *five_cb.lock().unwrap();
                    let seven = *seven_cb.lock().unwrap();
                    let rst = *rst_cb.lock().unwrap();
                    Ok(NativeObservation {
                        five_hour: rst.map(|r| NativeWindow {
                            used_percent: five,
                            resets_at: r,
                        }),
                        seven_day: Some(NativeWindow {
                            used_percent: seven,
                            resets_at: reset_7d,
                        }),
                    })
                }
            }
        }),
        vec![],
        false,
        Some(history.clone()),
    );

    let mut snapshots_emitted = 0usize;

    // Step every 60 seconds during awake periods (00:00..16:00 and 22:00..24:00),
    // matching exact minute boundaries for 5m/10m/15m/20m/30m/40m/60m and +60s events.
    let mut minute = 0i64;
    while minute <= 24 * 60 {
        // Sleep from 16:00 (960m) to 22:00 (1320m): the computer suspends at
        // 16:00 sharp, so the 16:00 cycle never runs and no ticks run asleep.
        if minute == 16 * 60 {
            minute = 22 * 60;
            clock.set(BASE_T + minute * 60);
            core.note_claude_resume();
        }
        let t = BASE_T + minute * 60;
        clock.set(t);

        // Update synthetic server truth across resets and work hours.
        if t < reset_1 {
            let pct = (5.0 + ((minute as f64) / 3.0)).min(65.0);
            *server_five_pct.lock().unwrap() = pct;
            *server_five_reset.lock().unwrap() = Some(reset_1);
        } else if t < reset_2 {
            // 03:00..08:00: ramps up to 85% in the last hour (07:00..08:00).
            let mins_in = (t - reset_1) / 60;
            let pct = (10.0 + (mins_in as f64) * 0.28).min(88.0);
            *server_five_pct.lock().unwrap() = pct;
            *server_seven_pct.lock().unwrap() = 22.0;
            *server_five_reset.lock().unwrap() = Some(reset_2);
        } else if t < reset_3 {
            // Post-work idle: 5h window reset at 08:00 and not started again.
            *server_five_pct.lock().unwrap() = 0.0;
            *server_five_reset.lock().unwrap() = None;
        } else {
            *server_five_pct.lock().unwrap() = 0.0;
            *server_five_reset.lock().unwrap() = None;
        }

        // During 8h of work (00:00..08:00), simulate statusLine activity every 10 min.
        if minute > 0 && minute < 8 * 60 && minute % 10 == 0 {
            let five = *server_five_pct.lock().unwrap();
            let seven = *server_seven_pct.lock().unwrap();
            let rst = server_five_reset.lock().unwrap().unwrap_or(reset_2);
            sources.set_statusline(
                Some(WindowReading {
                    used_percent: five,
                    resets_at: rst,
                    observed_at: t,
                }),
                Some(WindowReading {
                    used_percent: seven,
                    resets_at: reset_7d,
                    observed_at: t,
                }),
                Some(t),
            );
        }

        // The shared runtime cycle: every 5 minutes (the resting Auto-refresh
        // pace) a cycle opens a read slot for the Claude lane; a due read
        // starts inside it, precisely waited when it becomes due mid-slot.
        if minute % 5 == 0 {
            match engine.open_read_slot(t) {
                crate::claude_live_lane::SlotPlan::StartNow => {
                    core.run_claude_live_tick(|_| snapshots_emitted += 1).await;
                }
                crate::claude_live_lane::SlotPlan::DueAt(at) => {
                    clock.set(at);
                    core.run_claude_live_tick(|_| snapshots_emitted += 1).await;
                    clock.set(t);
                }
                crate::claude_live_lane::SlotPlan::NoRead => {}
            }
        }
        // The metadata tick (modeled at 1 min granularity): free local
        // updates and one-shot events (post-reset, post-resume).
        core.run_claude_live_tick(|_| snapshots_emitted += 1).await;
        minute += 1;
    }

    let starts = start_times.lock().unwrap().clone();
    let mut max_per_hour = 0usize;
    for &t in &starts {
        let count = starts.iter().filter(|&&s| s >= t && s - t < 3600).count();
        max_per_hour = max_per_hour.max(count);
    }
    let min_gap_s = starts
        .windows(2)
        .map(|w| w[1] - w[0])
        .min()
        .unwrap_or(i64::MAX);
    let final_state = claude_entry(&core.snapshot())
        .claude_live
        .as_ref()
        .unwrap()
        .state
        .to_string();

    SimDayReport {
        start_times: starts,
        max_starts_in_any_hour: max_per_hour,
        min_gap_s,
        snapshots_emitted,
        final_state,
        history_points: history.history().len(),
    }
}

#[tokio::test]
async fn simulated_24h_day_normal_work_idle_sleep_resume_and_resets() {
    let report = run_simulated_24h_day(SimNativeMode::Normal).await;
    println!(
        "sim24h[normal]: starts={}, min_gap={}s, max/hr={}, snapshots={}, history={}, final={}",
        report.start_times.len(),
        report.min_gap_s,
        report.max_starts_in_any_hour,
        report.snapshots_emitted,
        report.history_points,
        report.final_state
    );
    // Hard safety limits hold across the whole day.
    assert!(
        report.min_gap_s >= 5 * 60,
        "5-min floor violated: min_gap={}s",
        report.min_gap_s
    );
    assert!(
        report.max_starts_in_any_hour <= 12,
        "rolling 12/hr cap violated: max/hr={}",
        report.max_starts_in_any_hour
    );
    // Slotted reads track every SECOND 5-minute cycle through the 18 awake
    // hours (216 cycles -> ~108 reads): the CLI cache-lifetime gate anchors
    // 340 s past each true fetch, so the tick right after a read would only
    // replay the cache. One-shots (resume, post-reset) add a few more.
    assert!(
        (100..=125).contains(&report.start_times.len()),
        "normal 24h day starts out of expected range: count={}, min_gap={}s, max/hr={}",
        report.start_times.len(),
        report.min_gap_s,
        report.max_starts_in_any_hour
    );
    // Post-resume read MUST fire at 22:01 (BASE_T + 22*3600 + 60).
    let resume_target = BASE_T + 22 * 3600 + 60;
    assert!(
        report.start_times.contains(&resume_target),
        "post-resume read must fire at 22:01"
    );
    // Post-reset one-shots fire at the first opportunity at/after reset+60s
    // (03:00 and 08:00 resets; the floor may push them to the next cycle).
    for reset in [BASE_T + 3 * 3600, BASE_T + 8 * 3600] {
        let window_open = reset + 60;
        let window_close = reset + 60 + 300;
        assert!(
            report
                .start_times
                .iter()
                .any(|&t| t >= window_open && t <= window_close),
            "post-reset read must fire within 5 min after {:?}",
            reset
        );
    }
    // No reads while asleep (16:00..22:00).
    assert!(
        report
            .start_times
            .iter()
            .all(|&t| !(BASE_T + 16 * 3600..BASE_T + 22 * 3600).contains(&t)),
        "no read may start while the computer sleeps"
    );
    assert_eq!(report.final_state, "ok");
    assert!(report.history_points > 0);
}
#[tokio::test]
async fn simulated_24h_day_every_read_failing_backs_off_cleanly() {
    let report = run_simulated_24h_day(SimNativeMode::AllFail).await;
    println!(
        "sim24h[all-fail]: starts={}, min_gap={}s, max/hr={}, snapshots={}, final={}",
        report.start_times.len(),
        report.min_gap_s,
        report.max_starts_in_any_hour,
        report.snapshots_emitted,
        report.final_state
    );
    // Escalates 10, 20, 40, 60m -> ~20 starts across the 18 awake hours
    // (on ff84ada this retried every 5 min forever: ~216 starts!).
    assert!(
        (16..=24).contains(&report.start_times.len()),
        "all-failing 24h day must back off to ~1/hr, got {} starts (gaps: {:?})",
        report.start_times.len(),
        report
            .start_times
            .windows(2)
            .map(|w| (w[1] - w[0]) / 60)
            .collect::<Vec<_>>()
    );
    let gaps_min: Vec<i64> = report
        .start_times
        .windows(2)
        .map(|w| (w[1] - w[0]) / 60)
        .collect();
    assert_eq!(&gaps_min[..4], &[10, 20, 40, 60]);
    assert!(
        gaps_min[4..].iter().all(|&g| g >= 60),
        "after reaching max backoff every gap must be >=60m: {gaps_min:?}"
    );
    assert!(report.max_starts_in_any_hour <= 4);
    assert_eq!(report.final_state, "backoff");
}

#[tokio::test]
async fn simulated_24h_day_every_read_replay_triggers_throttle_backoff() {
    let report = run_simulated_24h_day(SimNativeMode::AllReplay).await;
    println!(
        "sim24h[all-replay]: starts={}, min_gap={}s, max/hr={}, snapshots={}, final={}",
        report.start_times.len(),
        report.min_gap_s,
        report.max_starts_in_any_hour,
        report.snapshots_emitted,
        report.final_state
    );
    // First 2-3 reads detect replay on >10m old cache, then backoff 10, 20, 40, 60m
    // for the rest of the day (~18..26 starts total, NEVER 216!).
    assert!(
        (16..=26).contains(&report.start_times.len()),
        "all-replay 24h day must enter throttle backoff, got {} starts (gaps: {:?})",
        report.start_times.len(),
        report
            .start_times
            .windows(2)
            .map(|w| (w[1] - w[0]) / 60)
            .collect::<Vec<_>>()
    );
    assert!(report.min_gap_s >= 5 * 60);
    assert!(report.max_starts_in_any_hour <= 6);
    assert_eq!(report.final_state, "backoff");
}

// =========================================================================
// Busy / Cooldown neutrality on the real RuntimeCore path
// =========================================================================

#[tokio::test]
async fn busy_and_cooldown_are_neutral_on_real_runtime_path() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: (BASE_T - 3600) * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 25.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));

    let next_err = Arc::new(Mutex::new(NativeReadError::Busy));
    let err_cb = next_err.clone();
    let (core, engine) = build_runtime(
        &clock,
        sources,
        Arc::new(move || Err(*err_cb.lock().unwrap())),
        vec![],
        false,
        None,
    );

    // Busy: no backoff, wire_state returns to "ok".
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(engine.lane_snapshot().backoff_level, 0);
    assert_eq!(
        claude_entry(&core.snapshot()).claude_live.as_ref().unwrap().state,
        "ok"
    );

    // Cooldown 5m later: still no backoff, wire_state stays "ok".
    *next_err.lock().unwrap() = NativeReadError::Cooldown;
    clock.advance(5 * 60);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(engine.lane_snapshot().backoff_level, 0);
    assert_eq!(
        claude_entry(&core.snapshot()).claude_live.as_ref().unwrap().state,
        "ok"
    );
}

// =========================================================================
// STEP 3: dev-only ignored live check running the REAL engine & RuntimeCore
// against the real `.claude.json` with at most 3 real `get_usage` reads.
// =========================================================================

#[tokio::test]
#[ignore = "live check: runs real ClaudeLiveEngine + RuntimeCore against real .claude.json (at most 3 get_usage reads)"]
async fn live_check_real_engine_against_local_claude() {
    let now = Utc::now();
    let now_s = now.timestamp();
    let reader = Arc::new(SystemClaudeSourceReader);
    println!("live-check: server_lane_enabled={}", reader.server_lane_enabled());
    if !reader.server_lane_enabled() {
        println!("live-check: server lane disabled (route override or missing home); skipping");
        return;
    }

    let read_count = Arc::new(AtomicUsize::new(0));
    let count_cb = read_count.clone();
    let native_reader: NativeReaderFn = Arc::new(move || {
        let nth = count_cb.fetch_add(1, Ordering::SeqCst) + 1;
        assert!(nth <= 3, "live check hard cap: at most 3 real get_usage reads");
        let started = std::time::Instant::now();
        let res = crate::claude_cli::refresh_native_blocking();
        let elapsed = started.elapsed();
        match res {
            Ok(obs) => {
                println!(
                    "live-check: native read #{nth} took {:?}, result=ok, 5h={:?}%, 7d={:?}%",
                    elapsed,
                    obs.five_hour.as_ref().map(|w| w.used_percent),
                    obs.seven_day.as_ref().map(|w| w.used_percent),
                );
                Ok(NativeObservation {
                    five_hour: obs.five_hour.map(|w| NativeWindow {
                        used_percent: w.used_percent,
                        resets_at: w.resets_at,
                    }),
                    seven_day: obs.seven_day.map(|w| NativeWindow {
                        used_percent: w.used_percent,
                        resets_at: w.resets_at,
                    }),
                })
            }
            Err(err) => {
                println!(
                    "live-check: native read #{nth} took {:?}, result={:?}",
                    elapsed, err
                );
                Err(match err {
                    crate::claude_cli::NativeFailure::Busy => NativeReadError::Busy,
                    crate::claude_cli::NativeFailure::Cooldown => NativeReadError::Cooldown,
                    crate::claude_cli::NativeFailure::UnsupportedCli => {
                        NativeReadError::UnsupportedCli
                    }
                    crate::claude_cli::NativeFailure::UnsupportedRoute => {
                        NativeReadError::UnsupportedRoute
                    }
                    crate::claude_cli::NativeFailure::Unavailable => NativeReadError::Unavailable,
                })
            }
        }
    });

    let engine = Arc::new(ClaudeLiveEngine::new(
        Arc::new(Utc::now),
        reader,
        native_reader,
    ));
    let core = Arc::new(
        RuntimeCore::with_injections(
            vec![claude_spec()],
            5,
            Box::new(|| 0),
            Box::new(Utc::now),
        )
        .with_claude_live(engine.clone()),
    );

    // 1. Run real cycle (reads real statusLine store + real .claude.json cache key).
    let t_cycle = std::time::Instant::now();
    core.run_cycle().await;
    let cycle_elapsed = t_cycle.elapsed();
    let snap = core.snapshot();
    let c = claude_entry(&snap);
    println!(
        "live-check: cycle took {:?}, health={:?}, limits={:?}, claude_live={:?}",
        cycle_elapsed,
        c.health,
        c.limits
            .iter()
            .map(|l| (
                l.label.as_str(),
                l.used_percent,
                l.observed_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|t| now_s - t.timestamp())
            ))
            .collect::<Vec<_>>(),
        c.claude_live
    );

    // 2. Run one real lane tick; if the cache was fresh, force a single read
    //    only by checking whether a tick naturally triggers or explicitly
    //    exercising one real read via the engine's blocking path.
    let mut transitions: Vec<String> = Vec::new();
    core.run_claude_live_tick(|s| {
        if let Some(live) = claude_entry(&s).claude_live.as_ref() {
            transitions.push(format!("{}:{}", live.state, live.source));
        }
    })
    .await;
    if read_count.load(Ordering::SeqCst) == 0 {
        // Cache was fresh (< interval), so force one due check to exercise the
        // real get_usage -> cache re-read -> snapshot path (1 read total).
        {
            let mut st = engine.state.lock().unwrap();
            st.lane.last_server_fetch_s = Some(Utc::now().timestamp() - 3600);
        }
        core.run_claude_live_tick(|s| {
            if let Some(live) = claude_entry(&s).claude_live.as_ref() {
                transitions.push(format!("{}:{}", live.state, live.source));
            }
        })
        .await;
    }
    let after = core.snapshot();
    let c2 = claude_entry(&after);
    let after_now_s = Utc::now().timestamp();
    println!(
        "live-check: transitions={:?}, real_reads={}, final_health={:?}, final_limits={:?}, final_claude_live={:?}",
        transitions,
        read_count.load(Ordering::SeqCst),
        c2.health,
        c2.limits
            .iter()
            .map(|l| (
                l.label.as_str(),
                l.used_percent,
                l.observed_at
                    .as_deref()
                    .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
                    .map(|t| after_now_s - t.timestamp())
            ))
            .collect::<Vec<_>>(),
        c2.claude_live
    );
    assert!(read_count.load(Ordering::SeqCst) <= 3);
}

// =========================================================================
// Review-fix tests: persisted scheduling state (A.1), suspicious-drop hold
// on the lane path (A.2), prepare-panic recovery (A.4), gated read launch
// (A.5) and lane persistence off the async workers (A.7).
// =========================================================================

#[derive(Clone, Default)]
struct FakeScheduleStore {
    writes: Arc<Mutex<Vec<PersistedScheduleState>>>,
    load_value: Arc<Mutex<Option<PersistedScheduleState>>>,
}

impl ScheduleStateStore for FakeScheduleStore {
    fn load(&self) -> Option<PersistedScheduleState> {
        self.load_value.lock().unwrap().clone()
    }

    fn store(&self, state: &PersistedScheduleState) {
        self.writes.lock().unwrap().push(state.clone());
    }
}

fn build_runtime_with_store(
    clock: &FakeClock,
    sources: FakeSourceReader,
    native_reader: NativeReaderFn,
    store: Arc<FakeScheduleStore>,
    history: Option<Arc<QuotaHistoryStore>>,
) -> (Arc<RuntimeCore>, Arc<ClaudeLiveEngine>) {
    let engine = Arc::new(
        ClaudeLiveEngine::new(clock.fn_arc(), Arc::new(sources), native_reader)
            .with_schedule_store(store),
    );
    let clock_fn = clock.fn_arc();
    let core = RuntimeCore::with_injections(
        vec![claude_spec()],
        5,
        Box::new(|| 0),
        Box::new(move || clock_fn()),
    )
    .with_claude_live(engine.clone())
    .with_history_store(history);
    (Arc::new(core), engine)
}

#[tokio::test]
async fn restart_seeds_floor_and_persists_start_before_launch() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let store = Arc::new(FakeScheduleStore::default());
    let reader_calls = Arc::new(AtomicUsize::new(0));
    let calls_cb = reader_calls.clone();
    let store_cb = store.clone();
    let persisted_before_launch = Arc::new(AtomicBool::new(true));
    let pb_cb = persisted_before_launch.clone();
    let native_reader: NativeReaderFn = Arc::new(move || {
        calls_cb.fetch_add(1, Ordering::SeqCst);
        if store_cb.writes.lock().unwrap().is_empty() {
            pb_cb.store(false, Ordering::SeqCst);
        }
        Ok(NativeObservation {
            five_hour: None,
            seven_day: None,
        })
    });
    let (core, engine) =
        build_runtime_with_store(&clock, sources.clone(), native_reader, store.clone(), None);
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: BASE_T * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 10.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));

    // Tick 1 initializes; the fresh cache defers the first read.
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(reader_calls.load(Ordering::SeqCst), 0);

    // Tick 2: a shared cycle opens the slot and the due read starts inside
    // it. The start must be persisted BEFORE the reader launches claude.exe.
    clock.set(BASE_T + 400);
    engine.open_read_slot(BASE_T + 400);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(reader_calls.load(Ordering::SeqCst), 1, "read started");
    assert!(
        persisted_before_launch.load(Ordering::SeqCst),
        "start persisted before claude.exe launch"
    );
    {
        let writes = store.writes.lock().unwrap();
        assert_eq!(writes.len(), 2, "start + outcome persisted");
        assert_eq!(writes[0].last_attempt_s, Some(BASE_T + 400));
        assert_eq!(writes[0].start_times, vec![BASE_T + 400]);
    }

    // Restart: a fresh engine seeded from the same store keeps the floor.
    let store2 = Arc::new(FakeScheduleStore::default());
    *store2.load_value.lock().unwrap() = store.writes.lock().unwrap().last().cloned();
    let calls2 = Arc::new(AtomicUsize::new(0));
    let calls2_cb = calls2.clone();
    let native2: NativeReaderFn = Arc::new(move || {
        calls2_cb.fetch_add(1, Ordering::SeqCst);
        Ok(NativeObservation {
            five_hour: None,
            seven_day: None,
        })
    });
    let (core2, engine2) =
        build_runtime_with_store(&clock, sources.clone(), native2, store2, None);
    clock.set(BASE_T + 460); // 60s after the persisted attempt
    engine2.open_read_slot(BASE_T + 460); // a cycle ran; the floor must win over the slot
    core2.run_claude_live_tick(|_| {}).await;
    assert_eq!(
        calls2.load(Ordering::SeqCst),
        0,
        "floor from the persisted attempt blocks an immediate restart read"
    );
    let snap = engine2.lane_snapshot();
    assert_eq!(snap.last_native_attempt_s, Some(BASE_T + 400));
    assert_eq!(snap.start_times, vec![BASE_T + 400]);

    // After the floor expires the restarted engine reads again in a slot.
    clock.set(BASE_T + 800);
    engine2.open_read_slot(BASE_T + 800);
    core2.run_claude_live_tick(|_| {}).await;
    assert_eq!(calls2.load(Ordering::SeqCst), 1, "read resumes after the floor");
}

#[test]
fn schedule_state_file_roundtrip_and_malformed_loads_none() {
    let path = temp_file("sched", "claude-live-schedule-v1.json");
    let store = FileScheduleStore {
        path: Some(path.clone()),
    };
    assert!(store.load().is_none(), "missing file loads as None");

    let state = PersistedScheduleState {
        version: crate::claude_live_lane::SCHEDULE_STATE_VERSION,
        last_attempt_s: Some(BASE_T),
        start_times: vec![BASE_T - 10, BASE_T],
        backoff_level: 2,
        consecutive_unmoved: 3,
        unavailable_retry: true,
    };
    store.store(&state);
    assert_eq!(store.load(), Some(state));

    // The file carries scheduling metadata only — no quota values or paths.
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(raw.contains("\"version\":1"));
    assert!(!raw.contains("used_percent"));
    assert!(!raw.contains("utilization"));

    std::fs::write(&path, b"not json").unwrap();
    assert!(store.load().is_none(), "malformed document loads as None");
    std::fs::write(&path, b"{\"version\":99}").unwrap();
    assert!(store.load().is_none(), "wrong version loads as None");
}

#[tokio::test]
async fn lane_publish_holds_suspicious_drop_until_a_later_true_observation() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let history = Arc::new(QuotaHistoryStore::open_with_clock(
        temp_file("hist", "quota-history-v1.json"),
        Box::new({
            let clock_ms = clock.clone();
            move || clock_ms.get() * 1000
        }),
    ));
    let reader_calls = Arc::new(AtomicUsize::new(0));
    let calls_cb = reader_calls.clone();
    let native_reader: NativeReaderFn = Arc::new(move || {
        calls_cb.fetch_add(1, Ordering::SeqCst);
        Err(NativeReadError::Unavailable)
    });
    let (core, _) = build_runtime(
        &clock,
        sources.clone(),
        native_reader,
        vec![],
        false,
        Some(history.clone()),
    );

    let set_cache = |fetched_s: i64, pct: f64, reset_s: i64| {
        sources.set_cache(Some(CacheReading {
            fetched_at_ms: fetched_s * 1000,
            five_hour: Some(CacheWindow {
                used_percent: pct,
                resets_at: Some(reset_s),
            }),
            seven_day: None,
        }));
    };

    // Publish #1: 50% observed at BASE_T - 30 — recorded normally.
    set_cache(BASE_T - 30, 50.0, BASE_T + 3600);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(history.history().len(), 1);

    // Publish #2: a 10-point drop with a newer fetch — shown immediately but
    // HELD from history by the suspicious-drop gate.
    clock.set(BASE_T + 60);
    set_cache(BASE_T + 60, 40.0, BASE_T + 3600);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(
        limit_percent(claude_entry(&core.snapshot()), "5-hour"),
        Some(40.0),
        "users see the current reading"
    );
    assert_eq!(
        history.history().len(),
        1,
        "the suspicious drop is held out of history"
    );

    // A full cycle seeing the SAME fetch must not confirm the hold (echo).
    core.run_cycle().await;
    assert_eq!(
        history.history().len(),
        1,
        "lane plus cycle seeing one fetch does not confirm the hold"
    );

    // A later TRUE observation (newer fetchedAtMs, same lowered value)
    // confirms the drop: both samples are written.
    clock.set(BASE_T + 120);
    set_cache(BASE_T + 120, 40.0, BASE_T + 3600);
    core.run_claude_live_tick(|_| {}).await;
    let hist = history.history();
    assert_eq!(hist.len(), 3, "held drop + confirming sample recorded");
    assert_eq!(hist.iter().filter(|o| o.used_percent == 40.0).count(), 2);

    // A normal reset (reset moved forward, value restarted low) is not held.
    clock.set(BASE_T + 3700);
    set_cache(BASE_T + 3700, 5.0, BASE_T + 7200);
    core.run_claude_live_tick(|_| {}).await;
    let hist = history.history();
    assert_eq!(hist.len(), 4, "a normal reset is recorded immediately");
    assert_eq!(hist.last().unwrap().used_percent, 5.0);

    assert_eq!(
        reader_calls.load(Ordering::SeqCst),
        0,
        "no native reads interfered with the history assertions"
    );
}

#[tokio::test]
async fn prepare_panic_after_record_start_recovers_and_publishes() {
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    let reader_calls = Arc::new(AtomicUsize::new(0));
    let calls_cb = reader_calls.clone();
    let native_reader: NativeReaderFn = Arc::new(move || {
        calls_cb.fetch_add(1, Ordering::SeqCst);
        Ok(NativeObservation {
            five_hour: None,
            seven_day: None,
        })
    });
    let (core, engine) = build_runtime(
        &clock,
        sources.clone(),
        native_reader,
        vec![],
        false,
        None,
    );
    // White-box setup: a due post-reset event plus a malformed far-future
    // reset whose event arithmetic overflows in debug builds, panicking
    // inside record_start after read_in_flight was set.
    {
        let mut st = engine.state.lock().unwrap();
        st.lane.pending_resets = vec![BASE_T - 120, i64::MAX];
    }
    let mut snapshots = Vec::new();
    core.run_claude_live_tick(|s| snapshots.push(s)).await;

    assert!(
        !engine.lane_snapshot().read_in_flight,
        "in_flight must not stay stuck after a prepare panic"
    );
    assert!(
        snapshots.iter().any(|s| {
            claude_entry(s)
                .claude_live
                .as_ref()
                .map(|l| l.state)
                == Some("backoff")
        }),
        "the recovery arm must publish the final non-checking state"
    );

    // Clear the malformed reset (test-only) and verify the lane starts reads
    // again once the recorded backoff has passed.
    {
        let mut st = engine
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        st.lane.pending_resets.clear();
        st.lane.fired_resets.clear();
    }
    clock.set(BASE_T + 700);
    engine.open_read_slot(BASE_T + 700);
    core.run_claude_live_tick(|_| {}).await;
    assert_eq!(
        reader_calls.load(Ordering::SeqCst),
        1,
        "the lane starts reads again after recovery"
    );
}

#[tokio::test]
async fn gated_read_skips_launch_and_rolls_back_when_switch_off() {
    let clock = FakeClock::new(BASE_T + 400);
    let sources = FakeSourceReader::new();
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: BASE_T * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 10.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));
    let store = Arc::new(FakeScheduleStore::default());
    let reader_calls = Arc::new(AtomicUsize::new(0));
    let calls_cb = reader_calls.clone();
    let native_reader: NativeReaderFn = Arc::new(move || {
        calls_cb.fetch_add(1, Ordering::SeqCst);
        Ok(NativeObservation {
            five_hour: None,
            seven_day: None,
        })
    });
    let engine = ClaudeLiveEngine::new(clock.fn_arc(), Arc::new(sources.clone()), native_reader)
        .with_schedule_store(store.clone());

    // A shared cycle opens the read slot, then the prepare pass decides.
    engine.open_read_slot(BASE_T + 400);
    let plan = engine.prepare_tick_blocking(true, None);
    let crate::claude_live_runtime::TickPlan::StartNativeRead {
        start_s,
        previous_attempt_s,
        baseline_fetched_at_ms,
        cache_age_before_s,
        ..
    } = plan
    else {
        panic!("expected a start plan");
    };

    // The switch flips OFF between the async checks and the launch.
    let result = engine.execute_native_read_blocking_gated(
        start_s,
        previous_attempt_s,
        baseline_fetched_at_ms,
        cache_age_before_s,
        &|| false,
    );
    assert!(result.is_none());
    assert_eq!(
        reader_calls.load(Ordering::SeqCst),
        0,
        "claude.exe must not launch when the switch is OFF"
    );
    let snap = engine.lane_snapshot();
    assert!(!snap.read_in_flight);
    assert!(snap.start_times.is_empty(), "cap slot rolled back");
    assert_eq!(snap.last_native_attempt_s, previous_attempt_s);
    assert_ne!(snap.wire_state, ClaudeLiveState::Checking);
    assert!(
        !store.writes.lock().unwrap().is_empty(),
        "the rollback is persisted"
    );

    // With the switch still ON the same gate launches the read.
    engine.open_read_slot(BASE_T + 400);
    let plan2 = engine.prepare_tick_blocking(true, None);
    let crate::claude_live_runtime::TickPlan::StartNativeRead {
        start_s: s2,
        previous_attempt_s: p2,
        baseline_fetched_at_ms: b2,
        cache_age_before_s: a2,
        ..
    } = plan2
    else {
        panic!("expected a second start plan");
    };
    let result2 = engine.execute_native_read_blocking_gated(s2, p2, b2, a2, &|| true);
    assert!(result2.is_some());
    assert_eq!(reader_calls.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn lane_persistence_runs_off_the_async_worker_thread() {
    *crate::runtime::LANE_PERSIST_THREAD.lock().unwrap() = None;
    let driver = std::thread::current().id();
    let clock = FakeClock::new(BASE_T);
    let sources = FakeSourceReader::new();
    sources.set_cache(Some(CacheReading {
        fetched_at_ms: BASE_T * 1000,
        five_hour: Some(CacheWindow {
            used_percent: 10.0,
            resets_at: Some(BASE_T + 3600),
        }),
        seven_day: None,
    }));
    let (core, _) = build_runtime(
        &clock,
        sources,
        Arc::new(|| Err(NativeReadError::Unavailable)),
        vec![],
        false,
        None,
    );
    // First publish changes limits, so the persistence step runs.
    core.run_claude_live_tick(|_| {}).await;
    let probe = crate::runtime::LANE_PERSIST_THREAD.lock().unwrap();
    assert!(probe.is_some(), "the persistence step ran");
    assert_ne!(
        probe.unwrap(),
        driver,
        "lane persistence must not run on the async worker thread"
    );
}
