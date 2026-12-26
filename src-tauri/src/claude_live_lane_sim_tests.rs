//! Simulation tests for the shared-tick read slot (v0.8.57), driving the
//! REAL pure decision functions with a fake clock:
//!
//! a) 24 h at 5 min ticks with realistic jitter (0-2 s late ticks, CLI read
//!    lasting 3-20 s): Claude reads on at least 97% of ticks, never less
//!    than 300 s between attempt starts, never over 12 per rolling hour.
//! b) 6 h at 2 min ticks: Claude reads on every third tick (its 5 min floor),
//!    same limits hold.
//! d) Backoff and unavailable retry still win over the slot.
//!
//! (Simulation c — the fast-tick pace — lives in `pace_tests.rs`.)

use super::*;

const BASE: i64 = 1_800_000_000;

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
    starts: Vec<i64>,
}

/// Runs the slot simulation: shared ticks every `tick_interval_s` (plus 0-2 s
/// jitter), each opening a read slot; a started read lasts 3-20 s and ends in
/// a true fetch. Returns the tick/read counts and every attempt start.
fn run_slot_sim(tick_interval_s: i64, total_ticks: usize, seed: u64) -> SimReport {
    let mut lane = ClaudeLiveLane::new();
    let mut rng = Lcg::new(seed);
    let mut starts: Vec<i64> = Vec::new();
    let mut reads = 0usize;
    // A read in flight completes at this instant (start + 3-20 s duration).
    let mut read_completes_at: Option<i64> = None;

    for k in 0..total_ticks {
        let jitter = rng.below(3) as i64; // 0-2 s late ticks
        let tick_at = BASE + k as i64 * tick_interval_s + jitter;

        // Complete a read that finished before this tick.
        if let Some(done_at) = read_completes_at {
            if done_at <= tick_at {
                record_read_outcome(&mut lane, true, true, 300);
                lane.last_server_fetch_s = Some(done_at);
                read_completes_at = None;
            }
        }

        match open_read_slot(&mut lane, tick_at) {
            SlotPlan::StartNow => {
                record_start(&mut lane, tick_at);
                starts.push(tick_at);
                reads += 1;
                let duration = 3 + rng.below(18) as i64; // 3-20 s CLI read
                read_completes_at = Some(tick_at + duration);
            }
            SlotPlan::DueAt(at) => {
                // The precise mid-slot wakeup: the read starts exactly when
                // it becomes due, not at the next 5 s metadata tick.
                record_start(&mut lane, at);
                starts.push(at);
                reads += 1;
                let duration = 3 + rng.below(18) as i64;
                read_completes_at = Some(at + duration);
            }
            SlotPlan::NoRead => {}
        }
    }

    SimReport {
        ticks: total_ticks,
        reads,
        starts,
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
fn sim_a_24h_at_five_minute_ticks_reads_nearly_every_tick() {
    // 24 h at 5 min ticks = 288 ticks, jitter 0-2 s, reads 3-20 s.
    let report = run_slot_sim(300, 288, 0x5EED_0001);
    let ratio = report.reads as f64 / report.ticks as f64;
    let min_gap = report
        .starts
        .windows(2)
        .map(|w| w[1] - w[0])
        .min()
        .unwrap_or(i64::MAX);
    println!(
        "sim_a: reads={}/{} ticks ({:.1}%), min_gap={}s",
        report.reads,
        report.ticks,
        ratio * 100.0,
        min_gap
    );
    assert!(
        ratio >= 0.97,
        "Claude must read on at least 97% of ticks, got {}/{}",
        report.reads,
        report.ticks
    );
    assert_safety_limits(&report.starts);
}

#[test]
fn sim_b_6h_at_two_minute_ticks_reads_every_third_tick() {
    // 6 h at 2 min ticks = 180 ticks. The 5 min floor lets Claude join every
    // third tick (6 min) — intended.
    let report = run_slot_sim(120, 180, 0x5EED_0002);
    println!("sim_b: reads={}/{} ticks (every third)", report.reads, report.ticks);
    assert_safety_limits(&report.starts);
    // Every read lands on a tick whose index is a multiple of three.
    assert_eq!(report.reads, 60, "expected a read on every third tick");
    for (i, start) in report.starts.iter().enumerate() {
        let tick_index = (start - BASE) / 120;
        // Jitter and mid-slot waits move the start within its tick; the tick
        // index (floor division) must still be a multiple of three.
        assert_eq!(
            tick_index % 3,
            0,
            "read {} at {start} is not on a third tick (index {tick_index})",
            i
        );
    }
    // Consecutive reads are ~6 min apart (never less than the floor).
    for pair in report.starts.windows(2) {
        let gap = pair[1] - pair[0];
        assert!(
            (300..=420).contains(&gap),
            "expected ~6 min between reads at 2 min ticks, got {gap}s"
        );
    }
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
