//! Tests for the fast-tick pace decisions (v0.8.57), including simulation c:
//! movement starts, stops, and a rate limit arrives — the pace goes
//! 5 -> 2 -> 5, and the 30 minute block works. All pure functions, fake clock.

use super::*;

const BASE_MS: i64 = 1_800_000_000_000;
const MIN_MS: i64 = 60_000;

fn obs(provider: &str, account: Option<&str>, window: &str, used: f64, reset_at: Option<&str>) -> QuotaObservation {
    QuotaObservation {
        provider_id: provider.to_string(),
        window_label: window.to_string(),
        used_percent: used,
        observed_at: "2027-01-15T12:00:00.000Z".to_string(),
        reset_at: reset_at.map(str::to_string),
        account: account.map(str::to_string),
    }
}

// ---------- effective_interval_minutes ----------

#[test]
fn resting_pace_holds_without_movement() {
    let state = PaceState::default();
    assert_eq!(effective_interval_minutes(&state, 5, BASE_MS), 5);
    assert_eq!(effective_interval_minutes(&state, 1, BASE_MS), 1);
    assert_eq!(effective_interval_minutes(&state, 15, BASE_MS), 15);
    assert_eq!(effective_interval_minutes(&state, 30, BASE_MS), 30);
}

#[test]
fn settings_other_than_five_are_never_changed() {
    let mut state = PaceState::default();
    state.last_movement_at_ms = Some(BASE_MS);
    for resting in [1u64, 15, 30, 60] {
        assert_eq!(
            effective_interval_minutes(&state, resting, BASE_MS),
            resting,
            "resting {resting} must never become fast"
        );
        assert!(!fast_pace_active(&state, resting, BASE_MS));
    }
}

#[test]
fn movement_starts_and_stops_the_fast_pace() {
    let mut state = PaceState::default();
    // Movement at T: fast immediately.
    state.last_movement_at_ms = Some(BASE_MS);
    assert_eq!(effective_interval_minutes(&state, 5, BASE_MS), 2);
    assert_eq!(effective_interval_minutes(&state, 5, BASE_MS + 9 * MIN_MS), 2);
    // 10 minutes without a rise: back to the resting pace.
    assert_eq!(
        effective_interval_minutes(&state, 5, BASE_MS + MOVEMENT_QUIET_MS),
        5
    );
    assert_eq!(
        effective_interval_minutes(&state, 5, BASE_MS + MOVEMENT_QUIET_MS + MIN_MS),
        5
    );
    // A new rise restarts the fast pace.
    state.last_movement_at_ms = Some(BASE_MS + MOVEMENT_QUIET_MS + MIN_MS);
    assert_eq!(
        effective_interval_minutes(&state, 5, BASE_MS + MOVEMENT_QUIET_MS + MIN_MS),
        2
    );
}

#[test]
fn rate_limit_blocks_the_fast_tick_for_thirty_minutes() {
    let mut state = PaceState::default();
    state.last_movement_at_ms = Some(BASE_MS);
    note_rate_limit(&mut state, BASE_MS + MIN_MS);
    // Even with fresh movement, the block holds the resting pace.
    assert_eq!(effective_interval_minutes(&state, 5, BASE_MS + 2 * MIN_MS), 5);
    assert_eq!(
        effective_interval_minutes(&state, 5, BASE_MS + MIN_MS + RATE_LIMIT_BLOCK_MS - 1),
        5
    );
    // After 30 minutes the block lifts; recent movement can go fast again.
    state.last_movement_at_ms = Some(BASE_MS + MIN_MS + RATE_LIMIT_BLOCK_MS);
    assert_eq!(
        effective_interval_minutes(&state, 5, BASE_MS + MIN_MS + RATE_LIMIT_BLOCK_MS),
        2
    );
}

#[test]
fn fast_tick_deadline_is_two_minutes_after_the_last_cycle_start() {
    // Never sooner: the deadline is anchored to the last cycle start.
    assert_eq!(
        fast_tick_deadline_ms(Some(BASE_MS), BASE_MS + 3 * MIN_MS),
        BASE_MS + 2 * MIN_MS
    );
    // No cycle yet: anchored to now.
    assert_eq!(
        fast_tick_deadline_ms(None, BASE_MS + 3 * MIN_MS),
        BASE_MS + 5 * MIN_MS
    );
}

// ---------- detect_limit_movement ----------

#[test]
fn rise_of_the_same_window_counts() {
    let stored = vec![obs("openai-codex", Some("acct-1"), "Weekly", 30.0, Some("2027-01-20T00:00:00Z"))];
    let accepted = vec![obs("openai-codex", Some("acct-1"), "Weekly", 45.0, Some("2027-01-20T00:00:00Z"))];
    assert!(detect_limit_movement(&stored, &accepted));
}

#[test]
fn drops_resets_first_readings_and_other_accounts_never_count() {
    let reset = Some("2027-01-20T00:00:00Z");
    // Drop: no count.
    let stored = vec![obs("openai-codex", Some("acct-1"), "Weekly", 45.0, reset)];
    let accepted = vec![obs("openai-codex", Some("acct-1"), "Weekly", 30.0, reset)];
    assert!(!detect_limit_movement(&stored, &accepted));
    // Equal: no count.
    let accepted = vec![obs("openai-codex", Some("acct-1"), "Weekly", 45.0, reset)];
    assert!(!detect_limit_movement(&stored, &accepted));
    // Reset (reset_at moved forward): a different reset period, no count.
    let accepted = vec![obs("openai-codex", Some("acct-1"), "Weekly", 50.0, Some("2027-01-27T00:00:00Z"))];
    assert!(!detect_limit_movement(&stored, &accepted));
    // First reading (no stored baseline): no count.
    assert!(!detect_limit_movement(&[], &accepted));
    // Different account: no count.
    let accepted = vec![obs("openai-codex", Some("acct-2"), "Weekly", 90.0, reset)];
    assert!(!detect_limit_movement(&stored, &accepted));
    // Different window: no count.
    let accepted = vec![obs("openai-codex", Some("acct-1"), "5-hour", 90.0, reset)];
    assert!(!detect_limit_movement(&stored, &accepted));
}

#[test]
fn rise_with_reset_restated_within_the_shared_tolerance_counts() {
    // Providers may restate the same reset with a shift of seconds (server-side
    // rounding). Within the project's shared same-window tolerance
    // (SAME_WINDOW_TOLERANCE_S = 300 s) the period is the SAME, so the rise
    // counts and the fast tick starts.
    for shift_s in [1i64, 30, 90, 299, 300] {
        let stored = vec![obs(
            "openai-codex",
            Some("acct-1"),
            "Weekly",
            30.0,
            Some("2027-01-20T00:00:00Z"),
        )];
        let shifted = format!("2027-01-20T00:{:02}:{:02}Z", shift_s / 60, shift_s % 60);
        let accepted = vec![obs(
            "openai-codex",
            Some("acct-1"),
            "Weekly",
            45.0,
            Some(&shifted),
        )];
        assert!(
            detect_limit_movement(&stored, &accepted),
            "a rise with reset_at shifted by {shift_s}s must count (same period)"
        );
    }
    // Both missing: same period, the rise counts.
    let stored = vec![obs("openai-codex", Some("acct-1"), "Weekly", 30.0, None)];
    let accepted = vec![obs("openai-codex", Some("acct-1"), "Weekly", 45.0, None)];
    assert!(detect_limit_movement(&stored, &accepted));
}

#[test]
fn rise_across_a_real_reset_or_a_correction_never_counts() {
    let stored = vec![obs(
        "openai-codex",
        Some("acct-1"),
        "Weekly",
        30.0,
        Some("2027-01-20T00:00:00Z"),
    )];
    // A real reset: the reset stamp moves hours forward — a different period.
    let accepted = vec![obs(
        "openai-codex",
        Some("acct-1"),
        "Weekly",
        50.0,
        Some("2027-01-20T05:00:00Z"),
    )];
    assert!(!detect_limit_movement(&stored, &accepted));
    // Beyond the tolerance (301 s) is a different period too.
    let accepted = vec![obs(
        "openai-codex",
        Some("acct-1"),
        "Weekly",
        50.0,
        Some("2027-01-20T00:05:01Z"),
    )];
    assert!(!detect_limit_movement(&stored, &accepted));
    // A reset stamp appearing (correction, not the same period).
    let stored = vec![obs("openai-codex", Some("acct-1"), "Weekly", 30.0, None)];
    let accepted = vec![obs(
        "openai-codex",
        Some("acct-1"),
        "Weekly",
        50.0,
        Some("2027-01-20T00:00:00Z"),
    )];
    assert!(!detect_limit_movement(&stored, &accepted));
    // An unparseable stamp is not the same period.
    let stored = vec![obs(
        "openai-codex",
        Some("acct-1"),
        "Weekly",
        30.0,
        Some("not-a-time"),
    )];
    let accepted = vec![obs(
        "openai-codex",
        Some("acct-1"),
        "Weekly",
        50.0,
        Some("not-a-time"),
    )];
    assert!(!detect_limit_movement(&stored, &accepted));
}

#[test]
fn any_window_rising_counts() {
    let reset = Some("2027-01-20T00:00:00Z");
    let stored = vec![
        obs("openai-codex", Some("acct-1"), "Weekly", 30.0, reset),
        obs("anthropic", Some("acct-9"), "5-hour", 10.0, reset),
    ];
    let accepted = vec![
        obs("openai-codex", Some("acct-1"), "Weekly", 30.0, reset),
        obs("anthropic", Some("acct-9"), "5-hour", 12.0, reset),
    ];
    assert!(detect_limit_movement(&stored, &accepted));
}

// ---------- simulation c: pace goes 5 -> 2 -> 5, and the 30 min block works ----------

#[test]
fn sim_c_movement_starts_stops_and_rate_limit_blocks() {
    let mut state = PaceState::default();
    let mut now = BASE_MS;
    let resting = 5u64;

    // Phase 1: resting at 5 minutes, no movement.
    let mut pace_log = vec![effective_interval_minutes(&state, resting, now)];
    assert_eq!(pace_log, vec![5]);

    // Phase 2: limits move at T+10min (a rise is committed). The pace goes
    // fast from that instant; the scheduler pulls the next deadline forward
    // to 2 minutes after the last cycle start — never sooner.
    now += 10 * MIN_MS;
    state.last_movement_at_ms = Some(now);
    pace_log.push(effective_interval_minutes(&state, resting, now));
    assert_eq!(pace_log, vec![5, 2]);
    // Mid-interval pull-forward: last cycle started at T+10min, movement at
    // T+11min -> deadline T+12min (2 min after the cycle start), not sooner.
    let last_cycle_start = now;
    now += MIN_MS;
    state.last_movement_at_ms = Some(now);
    let deadline = fast_tick_deadline_ms(Some(last_cycle_start), now);
    assert_eq!(deadline, last_cycle_start + 2 * MIN_MS);
    assert!(deadline > now, "never sooner than 2 min after the last cycle start");

    // Phase 3: rises keep coming every 2 min; the pace stays fast.
    for _ in 0..4 {
        now += 2 * MIN_MS;
        state.last_movement_at_ms = Some(now);
        pace_log.push(effective_interval_minutes(&state, resting, now));
    }
    assert!(pace_log[2..].iter().all(|p| *p == 2));

    // Phase 4: movement stops. 10 quiet minutes later the pace returns to 5.
    now += MOVEMENT_QUIET_MS;
    pace_log.push(effective_interval_minutes(&state, resting, now));
    assert_eq!(pace_log.last(), Some(&5));

    // Phase 5: movement starts again, then a provider answers 429 — the fast
    // tick is blocked for the next 30 minutes even though limits move.
    now += MIN_MS;
    state.last_movement_at_ms = Some(now);
    assert_eq!(effective_interval_minutes(&state, resting, now), 2);
    now += MIN_MS;
    note_rate_limit(&mut state, now);
    state.last_movement_at_ms = Some(now); // limits keep moving
    pace_log.push(effective_interval_minutes(&state, resting, now));
    assert_eq!(pace_log.last(), Some(&5));
    now += RATE_LIMIT_BLOCK_MS - MIN_MS;
    state.last_movement_at_ms = Some(now);
    assert_eq!(effective_interval_minutes(&state, resting, now), 5);
    // Block lifts after 30 minutes.
    now += MIN_MS;
    state.last_movement_at_ms = Some(now);
    assert_eq!(effective_interval_minutes(&state, resting, now), 2);

    // The full pace trace: 5 -> 2 -> 5, with the 30 min block holding at 5.
    assert_eq!(pace_log, vec![5, 2, 2, 2, 2, 2, 5, 5]);
}
