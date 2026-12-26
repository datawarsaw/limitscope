//! Simulation tests for the shared-tick read slot and the CLI cache-lifetime
//! gate (v0.8.57), driving the REAL pure decision functions with a fake
//! clock and a model of the CLI cache:
//!
//! * every shared tick opens a read slot; a started read lasts 3-20 s;
//! * a TRUE fetch lands `fetchedAt = start + latency` and moves the fetch
//!   anchor; a read that starts at a cache age below 335 s (the measured
//!   maximum replay age) is a REPLAY: `fetchedAt` stays unmoved and the
//!   anchor does not move — a replay keeps only the normal 5 min floor;
//! * the cache-lifetime gate ([`CLI_CACHE_LIFETIME_S`] = 340 s) keeps regular
//!   reads past every observed replay age, so at the resting 5 min pace
//!   Claude reads every SECOND tick (10 min) and at the 2 min fast pace
//!   every THIRD tick (6 min).
//!
//! a) 24 h at 5 min ticks with realistic jitter (0-2 s late ticks): at least
//!    97% of every-second-tick opportunities are TRUE fetches, replays stay
//!    under 2%, never less than 300 s between attempt starts, never over 12
//!    per rolling hour.
//! b) 6 h at 2 min ticks: at least 97% of every-third-tick opportunities are
//!    true fetches, start drift never accumulates past the slot, same limits.
//! d) Backoff and unavailable retry still win over the slot, and the gate
//!    holds regular reads while one-shot events keep their own eligibility.
//!
//! (Simulation c — the fast-tick pace — lives in `pace_tests.rs`.)

use super::*;

const BASE: i64 = 1_800_000_000;

/// The measured maximum cache age at which the CLI still replays (see
/// [`CLI_CACHE_LIFETIME_S`]'s comment): a read starting below this cache age
/// is a replay in the model.
const MODEL_REPLAY_MAX_AGE_S: i64 = 335;

/// Deterministic PRNG (xorshift-style LCG) — no external crates, reproducible.
struct Lcg(u64);

impl Lcg {
    fn new(seed: u64) -> Self {
        Self(seed)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (self.0 >> 33) % n
    }
}

struct SimReport {
    ticks: usize,
    reads: usize,
    true_fetches: usize,
    replays: usize,
    starts: Vec<i64>,
    /// Opportunities: ticks on the expected read grid (every `stride` ticks)
    /// and how many of them produced a true fetch.
    opportunities: usize,
    opportunity_true_fetches: usize,
    /// Per-read drift past the instant of the tick whose slot produced it.
    max_drift_s: i64,
}

/// Runs the slot simulation: shared ticks every `tick_interval_s` (plus 0-2 s
/// jitter), each opening a read slot; a started read lasts 3-20 s. A read
/// starting at a cache age below [`MODEL_REPLAY_MAX_AGE_S`] is a replay (the
/// fetch anchor does not move); any other read is a true fetch landing at
/// `start + latency`. `stride` is the expected reads-per-ticks grid: every
/// `stride`-th tick is an opportunity that should produce a true fetch.
fn run_slot_sim(tick_interval_s: i64, total_ticks: usize, stride: i64, seed: u64) -> SimReport {
    let mut lane = ClaudeLiveLane::new();
    let mut rng = Lcg::new(seed);
    let mut starts: Vec<i64> = Vec::new();
    let mut true_fetches = 0usize;
    let mut replays = 0usize;
    let mut opportunities = 0usize;
    let mut opportunity_true_fetches = 0usize;
    let mut max_drift_s = 0i64;
    // A read in flight completes at this instant (start + 3-20 s latency);
    // `true_fetch` says whether it moved the fetch anchor.
    let mut read_completes_at: Option<(i64, bool)> = None;

    for k in 0..total_ticks {
        let jitter = rng.below(3) as i64; // 0-2 s late ticks
        let tick_at = BASE + k as i64 * tick_interval_s + jitter;
        let tick_index = k as i64;

        // Complete a read that finished before this tick.
        if let Some((done_at, true_fetch)) = read_completes_at {
            if done_at <= tick_at {
                if true_fetch {
                    // fetchedAt = start + latency: the anchor moves.
                    lane.last_server_fetch_s = Some(done_at);
                    record_read_outcome(&mut lane, true, true, 0);
                } else {
                    // Replay: fetchedAt unmoved, anchor unchanged; only the
                    // normal floor (via record_start) applies afterwards.
                    record_read_outcome(&mut lane, true, false, MODEL_REPLAY_MAX_AGE_S - 1);
                }
                read_completes_at = None;
            }
        }

        // An expected-read grid tick is an opportunity.
        let expected = tick_index % stride == 0;
        if expected {
            opportunities += 1;
        }

        let mut started_true_fetch = false;
        let mut started = false;
        match open_read_slot(&mut lane, tick_at) {
            SlotPlan::StartNow => {
                started = true;
                record_start(&mut lane, tick_at);
                starts.push(tick_at);
                let duration = 3 + rng.below(18) as i64; // 3-20 s CLI read
                let cache_age = lane
                    .last_server_fetch_s
                    .map(|f| tick_at - f)
                    .unwrap_or(i64::MAX);
                let true_fetch = cache_age >= MODEL_REPLAY_MAX_AGE_S;
                started_true_fetch = true_fetch;
                read_completes_at = Some((tick_at + duration, true_fetch));
            }
            SlotPlan::DueAt(at) => {
                started = true;
                max_drift_s = max_drift_s.max(at - tick_at);
                record_start(&mut lane, at);
                starts.push(at);
                let duration = 3 + rng.below(18) as i64;
                let cache_age = lane
                    .last_server_fetch_s
                    .map(|f| at - f)
                    .unwrap_or(i64::MAX);
                let true_fetch = cache_age >= MODEL_REPLAY_MAX_AGE_S;
                started_true_fetch = true_fetch;
                read_completes_at = Some((at + duration, true_fetch));
            }
            SlotPlan::NoRead => {}
        }
        if started {
            if started_true_fetch {
                true_fetches += 1;
                if expected {
                    opportunity_true_fetches += 1;
                }
            } else {
                replays += 1;
            }
        }
    }

    SimReport {
        ticks: total_ticks,
        reads: starts.len(),
        true_fetches,
        replays,
        starts,
        opportunities,
        opportunity_true_fetches,
        max_drift_s,
    }
}

/// Asserts the hard safety limits over every attempt start: at least
/// INTERVAL_FLOOR_S between starts, and at most MAX_STARTS_PER_HOUR starts in
/// any rolling hour.
fn assert_safety_limits(starts: &[i64]) {
    for pair in starts.windows(2) {
        assert!(
            pair[1] - pair[0] >= INTERVAL_FLOOR_S,
            "starts closer than the 5 min floor: {:?}",
            pair
        );
    }
    for (i, start) in starts.iter().enumerate() {
        let in_window = starts[..=i]
            .iter()
            .filter(|t| start - **t < 3600)
            .count();
        assert!(
            in_window <= MAX_STARTS_PER_HOUR,
            "more than 12 starts in the rolling hour ending at {start}: {in_window}"
        );
    }
}

#[test]
fn sim_a_24h_at_five_minute_ticks_reads_every_second_tick() {
    // 24 h at 5 min ticks = 288 ticks, jitter 0-2 s, reads 3-20 s. The gate
    // anchors 340 s past each true fetch, so a read lands on every SECOND
    // tick (10 min) — never on the tick right after a fetch, which would
    // only replay the cache.
    let report = run_slot_sim(300, 288, 2, 0x5EED_0001);
    println!(
        "sim_a: reads={}/{} ticks, true_fetches={}, replays={}, opportunities={}/{}, max_drift={}s, min_gap={}s",
        report.reads,
        report.ticks,
        report.true_fetches,
        report.replays,
        report.opportunity_true_fetches,
        report.opportunities,
        report.max_drift_s,
        report
            .starts
            .windows(2)
            .map(|w| w[1] - w[0])
            .min()
            .unwrap_or(i64::MAX)
    );
    let ratio = report.opportunity_true_fetches as f64 / report.opportunities as f64;
    assert!(
        ratio >= 0.97,
        "at least 97% of every-second-tick opportunities must be true fetches, got {}/{}",
        report.opportunity_true_fetches,
        report.opportunities
    );
    assert!(
        report.replays * 100 < report.reads * 2,
        "replays must stay under 2% of reads, got {}/{}",
        report.replays,
        report.reads
    );
    assert_safety_limits(&report.starts);
}

#[test]
fn sim_b_6h_at_two_minute_ticks_reads_every_third_tick() {
    // 6 h at 2 min ticks = 180 ticks. The gate lets a read land on every
    // THIRD tick (6 min) — the floor alone would allow every second tick,
    // but that read would replay the cache.
    let report = run_slot_sim(120, 180, 3, 0x5EED_0002);
    println!(
        "sim_b: reads={}/{} ticks, true_fetches={}, replays={}, opportunities={}/{}, max_drift={}s",
        report.reads,
        report.ticks,
        report.true_fetches,
        report.replays,
        report.opportunity_true_fetches,
        report.opportunities,
        report.max_drift_s
    );
    let ratio = report.opportunity_true_fetches as f64 / report.opportunities as f64;
    assert!(
        ratio >= 0.97,
        "at least 97% of every-third-tick opportunities must be true fetches, got {}/{}",
        report.opportunity_true_fetches,
        report.opportunities
    );
    assert!(
        report.replays * 100 < report.reads * 2,
        "replays must stay under 2% of reads, got {}/{}",
        report.replays,
        report.reads
    );
    // Start drift never accumulates past the slot: every read starts inside
    // its own tick's 30 s slot, however long the day runs.
    assert!(
        report.max_drift_s <= READ_SLOT_S,
        "start drift must not accumulate past the slot, got max {}s",
        report.max_drift_s
    );
    assert_safety_limits(&report.starts);
}

#[test]
fn sim_d_backoff_and_unavailable_retry_win_over_the_slot() {
    // Backoff: a slot opening inside the backoff window starts nothing.
    let mut l = ClaudeLiveLane::new();
    record_start(&mut l, BASE);
    record_read_failure(&mut l, ReadFailureKind::Failure); // backoff level 1 = 10 min
    assert_eq!(open_read_slot(&mut l, BASE + 300), SlotPlan::NoRead);
    // A slot opening 1 s before the backoff elapses plans the precise
    // mid-slot wakeup instead of starting early or missing the slot.
    assert_eq!(open_read_slot(&mut l, BASE + 599), SlotPlan::DueAt(BASE + 600));
    // When the backoff has elapsed, the slot starts the read.
    assert_eq!(open_read_slot(&mut l, BASE + 600), SlotPlan::StartNow);

    // Deeper backoff (20 min) still wins over a slot at +5 min.
    let mut l2 = ClaudeLiveLane::new();
    record_start(&mut l2, BASE);
    record_read_failure(&mut l2, ReadFailureKind::Failure);
    l2.backoff_level = 2;
    assert_eq!(open_read_slot(&mut l2, BASE + 300), SlotPlan::NoRead);
    assert_eq!(open_read_slot(&mut l2, BASE + 1200), SlotPlan::StartNow);

    // Unavailable retry (60 min) wins over the slot too.
    let mut l3 = ClaudeLiveLane::new();
    record_start(&mut l3, BASE);
    record_read_failure(&mut l3, ReadFailureKind::Unavailable);
    assert_eq!(open_read_slot(&mut l3, BASE + 300), SlotPlan::NoRead);
    assert_eq!(open_read_slot(&mut l3, BASE + 3599), SlotPlan::DueAt(BASE + 3600));
    assert_eq!(open_read_slot(&mut l3, BASE + 3600), SlotPlan::StartNow);

    // A one-shot event never bypasses backoff either.
    let mut l4 = ClaudeLiveLane::new();
    record_start(&mut l4, BASE);
    record_read_failure(&mut l4, ReadFailureKind::Failure);
    note_resume(&mut l4, BASE + 60); // resume + 60 = BASE + 120, inside backoff
    assert_eq!(
        native_read_decision(&l4, BASE + 120, true),
        NativeReadDecision::Wait(600 - 120)
    );
}

#[test]
fn sim_d_cache_gate_holds_regular_reads_but_not_one_shots() {
    // A true fetch anchors the gate 340 s out: a regular slot inside the
    // gate starts nothing, and a slot opening just before the gate elapses
    // plans the precise mid-slot wakeup.
    let mut l = ClaudeLiveLane::new();
    l.last_server_fetch_s = Some(BASE);
    assert_eq!(open_read_slot(&mut l, BASE + 300), SlotPlan::NoRead);
    assert_eq!(
        open_read_slot(&mut l, BASE + 335),
        SlotPlan::DueAt(BASE + CLI_CACHE_LIFETIME_S)
    );
    assert_eq!(
        open_read_slot(&mut l, BASE + CLI_CACHE_LIFETIME_S),
        SlotPlan::StartNow
    );

    // A one-shot event inside the gate still starts (its own eligibility is
    // the safety limits only) — and the read it launches is a replay, which
    // keeps only the normal 5 min floor and never moves the anchor.
    let mut l2 = ClaudeLiveLane::new();
    l2.last_server_fetch_s = Some(BASE); // gate till BASE + 340
    note_known_reset(&mut l2, BASE + 40, BASE + 50); // one-shot at BASE + 100
    assert_eq!(
        native_read_decision(&l2, BASE + 100, false),
        NativeReadDecision::Start,
        "a due one-shot starts outside a slot even inside the cache gate"
    );
    record_start(&mut l2, BASE + 100); // the one-shot read starts: a replay
    record_read_outcome(&mut l2, true, false, 100); // fetchedAt unmoved
    // The replay does not move the anchor: the gate still opens at +340.
    assert_eq!(
        regular_cache_gate_at_s(&l2, BASE + 100),
        BASE + CLI_CACHE_LIFETIME_S
    );
    // ...and the floor since the replay attempt still holds regular reads.
    assert_eq!(
        native_read_decision(&l2, BASE + 350, true),
        NativeReadDecision::Wait(400 - 350),
        "the 5 min floor since the replay attempt still holds"
    );

    // An external fetch moves the gate too, saving needless launches.
    let mut l3 = ClaudeLiveLane::new();
    l3.last_server_fetch_s = Some(BASE);
    note_external_server_fetch(&mut l3, BASE + 200);
    assert_eq!(regular_cache_gate_at_s(&l3, BASE + 200), BASE + 200 + CLI_CACHE_LIFETIME_S);
    assert_eq!(open_read_slot(&mut l3, BASE + 340), SlotPlan::NoRead);

    // A fetch anchor implausibly far in the future (clock jump back) is
    // ignored, so it cannot hold the gate closed for hours.
    let mut l4 = ClaudeLiveLane::new();
    l4.last_server_fetch_s = Some(BASE + 10 * FUTURE_SKEW_S);
    assert_eq!(regular_cache_gate_at_s(&l4, BASE), 0);
    assert_eq!(open_read_slot(&mut l4, BASE), SlotPlan::StartNow);
}
