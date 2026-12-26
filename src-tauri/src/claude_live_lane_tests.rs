use super::*;

const NOW: i64 = 1_800_000_000;

fn lane() -> ClaudeLiveLane {
    ClaudeLiveLane::new()
}

// ---------- next_start_at_s formula (safety limits only) ----------

#[test]
fn no_constraints_means_due_at_next_slot() {
    let l = lane();
    // No attempt, no one-shot, no cap: eligibility is 0 (due at the next
    // slot), and the decision outside a slot waits for one.
    assert_eq!(next_start_at_s(&l, NOW), 0);
    assert_eq!(
        native_read_decision(&l, NOW, false),
        NativeReadDecision::Wait(0)
    );
    assert_eq!(
        native_read_decision(&l, NOW, true),
        NativeReadDecision::Start
    );
}

#[test]
fn backoff_measured_from_last_attempt_even_with_old_or_missing_cache() {
    // No cache reading at all: backoff still applies from last_attempt.
    let mut l = lane();
    l.last_native_attempt_s = Some(NOW);
    for (level, expected) in [
        (1u32, 10 * 60),
        (2, 20 * 60),
        (3, 40 * 60),
        (4, 60 * 60),
        (5, 60 * 60),
        (99, 60 * 60),
    ] {
        l.backoff_level = level;
        assert_eq!(
            next_start_at_s(&l, NOW),
            NOW + expected,
            "no cache level {level}"
        );
    }

    // Stale cache reading from 2 hours ago: backoff still applies from last_attempt.
    l.last_server_fetch_s = Some(NOW - 7200);
    for (level, expected) in [(1u32, 10 * 60), (2, 20 * 60), (3, 40 * 60), (4, 60 * 60)] {
        l.backoff_level = level;
        assert_eq!(
            next_start_at_s(&l, NOW),
            NOW + expected,
            "stale cache level {level}"
        );
    }
}

#[test]
fn unavailable_retry_gives_sixty_minutes_from_last_attempt() {
    let mut l = lane();
    record_start(&mut l, NOW);
    record_read_failure(&mut l, ReadFailureKind::Unavailable);
    assert!(l.unavailable_retry);
    assert_eq!(l.wire_state, ClaudeLiveState::Unavailable);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(next_start_at_s(&l, NOW), NOW + UNAVAILABLE_RETRY_S);
}

#[test]
fn five_minute_floor_since_last_attempt_holds() {
    let mut l = lane();
    l.last_native_attempt_s = Some(NOW - 60);
    assert_eq!(next_start_at_s(&l, NOW), NOW - 60 + INTERVAL_FLOOR_S);
    assert_eq!(
        native_read_decision(&l, NOW, true),
        NativeReadDecision::Wait(INTERVAL_FLOOR_S - 60)
    );
    l.last_native_attempt_s = Some(NOW - INTERVAL_FLOOR_S);
    assert_eq!(
        native_read_decision(&l, NOW, true),
        NativeReadDecision::Start
    );
}

// ---------- start cap ----------

#[test]
fn rolling_hour_cap_allows_twelve_starts() {
    let mut l = lane();
    for i in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW - i as i64 * 60);
    }
    assert!(!start_cap_allows(&l, NOW));
    let oldest = NOW - (MAX_STARTS_PER_HOUR as i64 - 1) * 60;
    assert_eq!(rolling_cap_ready_at_s(&l, NOW), Some(oldest + 3600));
    l.start_times.pop();
    l.start_times.push(NOW - 3601);
    prune_start_times(&mut l, NOW);
    assert!(start_cap_allows(&l, NOW));
}

#[test]
fn prune_drops_starts_older_than_an_hour() {
    let mut l = lane();
    l.start_times = vec![NOW - 3601, NOW - 3600, NOW - 100, NOW - 10];
    prune_start_times(&mut l, NOW);
    assert_eq!(l.start_times.len(), 2);
}

// ---------- the read slot ----------

#[test]
fn regular_read_starts_only_inside_a_slot() {
    let mut l = lane();
    l.last_native_attempt_s = Some(NOW - INTERVAL_FLOOR_S); // floor satisfied
    // Eligible, but no slot open: no start.
    assert_eq!(
        native_read_decision(&l, NOW, false),
        NativeReadDecision::Wait(0)
    );
    // The same instant inside a slot: start.
    assert_eq!(
        native_read_decision(&l, NOW, true),
        NativeReadDecision::Start
    );
}

#[test]
fn slot_opening_plans_start_now_due_at_or_no_read() {
    // Due now -> StartNow.
    let mut l = lane();
    assert_eq!(open_read_slot(&mut l, NOW), SlotPlan::StartNow);
    assert_eq!(l.slot_opened_at_s, Some(NOW));

    // Due in 10 s (floor expires mid-slot) -> DueAt, precisely waited.
    let mut l2 = lane();
    l2.last_native_attempt_s = Some(NOW - (INTERVAL_FLOOR_S - 10));
    assert_eq!(open_read_slot(&mut l2, NOW), SlotPlan::DueAt(NOW + 10));

    // Due in 60 s (beyond the slot) -> NoRead; the next cycle's slot gets it.
    let mut l3 = lane();
    l3.last_native_attempt_s = Some(NOW - (INTERVAL_FLOOR_S - 60));
    assert_eq!(open_read_slot(&mut l3, NOW), SlotPlan::NoRead);

    // Backoff beyond the slot -> NoRead.
    let mut l4 = lane();
    l4.last_native_attempt_s = Some(NOW);
    l4.backoff_level = 1;
    assert_eq!(open_read_slot(&mut l4, NOW), SlotPlan::NoRead);
}

#[test]
fn in_read_slot_bounds_are_exact() {
    let mut l = lane();
    l.slot_opened_at_s = Some(NOW);
    assert!(in_read_slot(&l, NOW));
    assert!(in_read_slot(&l, NOW + READ_SLOT_S - 1));
    assert!(!in_read_slot(&l, NOW + READ_SLOT_S));
    assert!(!in_read_slot(&l, NOW - 1));
    // A slot dated far in the future (clock jumped back) is not open.
    l.slot_opened_at_s = Some(NOW + 7200);
    assert!(!in_read_slot(&l, NOW));
}

#[test]
fn read_in_flight_disables_and_clears_next_check_at() {
    let mut l = lane();
    l.read_in_flight = true;
    assert_eq!(
        native_read_decision(&l, NOW, true),
        NativeReadDecision::Disabled
    );
    assert_eq!(next_check_at_s(&l, NOW, Some((NOW + 300, 300))), None);
}

// ---------- next_check_at_s: truthful shared-tick projection ----------

#[test]
fn next_check_at_is_first_tick_at_or_after_eligibility() {
    let mut l = lane();
    // Floor expires at NOW + 240; ticks every 300 s with the next at NOW + 100.
    l.last_native_attempt_s = Some(NOW - 60);
    // Eligibility NOW + 240; first tick at/after it: NOW + 100 + 300 = NOW + 400.
    assert_eq!(
        next_check_at_s(&l, NOW, Some((NOW + 100, 300))),
        Some(NOW + 400)
    );
    // Eligibility before the next tick: the next tick itself.
    l.last_native_attempt_s = Some(NOW - INTERVAL_FLOOR_S);
    assert_eq!(
        next_check_at_s(&l, NOW, Some((NOW + 100, 300))),
        Some(NOW + 100)
    );
}

#[test]
fn next_check_at_is_null_when_schedule_unknown() {
    let l = lane();
    assert_eq!(next_check_at_s(&l, NOW, None), None);
}

#[test]
fn next_check_at_prefers_open_slot_covering_eligibility() {
    let mut l = lane();
    l.slot_opened_at_s = Some(NOW - 10); // slot opened 10 s ago
    l.last_native_attempt_s = Some(NOW - (INTERVAL_FLOOR_S - 5)); // due in 5 s
    // The open slot covers NOW + 5: the read starts there, not at the tick.
    assert_eq!(
        next_check_at_s(&l, NOW, Some((NOW + 300, 300))),
        Some(NOW + 5)
    );
}

#[test]
fn next_check_at_one_shot_event_starts_outside_slot() {
    let mut l = lane();
    note_resume(&mut l, NOW - 120); // resume + 60 already passed... due at NOW - 60
    // One-shot binding: the event instant itself is the expected start.
    assert_eq!(next_check_at_s(&l, NOW, Some((NOW + 300, 300))), Some(NOW - 60));
}

// ---------- post-event one-shot reads ----------

#[test]
fn post_reset_read_fires_sixty_seconds_after_and_only_once() {
    let mut l = lane();
    let reset = NOW;
    note_known_reset(&mut l, reset, NOW - 10);
    // The one-shot never gates regular reads: eligibility is unconstrained.
    assert_eq!(next_start_at_s(&l, reset + 30), 0);
    // Before reset+60 the one-shot is not due: no start outside a slot, and
    // nextCheckAt points at the one-shot instant (earlier than the next tick).
    assert_eq!(
        native_read_decision(&l, reset + 30, false),
        NativeReadDecision::Wait(0)
    );
    assert_eq!(
        next_check_at_s(&l, reset + 30, Some((reset + 300, 300))),
        Some(reset + POST_EVENT_DELAY_S)
    );
    // At reset+60: starts even with no slot open, and consumes the reset.
    assert_eq!(
        native_read_decision(&l, reset + POST_EVENT_DELAY_S, false),
        NativeReadDecision::Start
    );
    record_start(&mut l, reset + POST_EVENT_DELAY_S);
    record_read_outcome(&mut l, true, true, 180);
    l.last_server_fetch_s = Some(reset + POST_EVENT_DELAY_S);
    // Re-noting the same reset (or within tolerance) must not fire again.
    note_known_reset(&mut l, reset + 5, reset + POST_EVENT_DELAY_S + 5);
    assert_ne!(
        native_read_decision(&l, reset + POST_EVENT_DELAY_S + 5, false),
        NativeReadDecision::Start
    );
}

#[test]
fn pending_reset_never_delays_a_regular_slotted_read() {
    let mut l = lane();
    l.last_native_attempt_s = Some(NOW - INTERVAL_FLOOR_S); // floor satisfied
    note_known_reset(&mut l, NOW + 600, NOW); // reset+60 far in the future
    // A regular read in a slot is not delayed by the pending one-shot.
    assert_eq!(
        native_read_decision(&l, NOW, true),
        NativeReadDecision::Start
    );
    // Outside a slot the one-shot is not due yet: no start.
    assert_eq!(
        native_read_decision(&l, NOW, false),
        NativeReadDecision::Wait(0)
    );
}
#[test]
fn post_event_read_never_bypasses_floor_backoff_or_cap() {
    // Floor blocks post-resume.
    let mut l = lane();
    l.last_native_attempt_s = Some(NOW - 60); // 4 min left on floor
    note_resume(&mut l, NOW - 120); // resume + 60 already passed
    assert_eq!(
        native_read_decision(&l, NOW, false),
        NativeReadDecision::Wait(INTERVAL_FLOOR_S - 60)
    );

    // Backoff blocks post-reset.
    let mut l2 = lane();
    l2.last_native_attempt_s = Some(NOW - 60);
    l2.backoff_level = 2; // 20 min backoff
    note_known_reset(&mut l2, NOW - 120, NOW - 200);
    assert_eq!(
        native_read_decision(&l2, NOW, false),
        NativeReadDecision::Wait(20 * 60 - 60)
    );

    // Cap blocks post-resume.
    let mut l3 = lane();
    note_resume(&mut l3, NOW - 120);
    for i in 0..MAX_STARTS_PER_HOUR {
        l3.start_times.push(NOW - 100 - i as i64);
    }
    assert!(matches!(
        native_read_decision(&l3, NOW, false),
        NativeReadDecision::Wait(wait) if wait > 0
    ));
}

#[test]
fn resume_waits_sixty_seconds_even_after_long_sleep() {
    let mut l = lane();
    l.last_server_fetch_s = Some(NOW - 8 * 3600); // slept 8h
    note_resume(&mut l, NOW);
    assert_eq!(next_start_at_s(&l, NOW), NOW + POST_EVENT_DELAY_S);
    assert_eq!(
        native_read_decision(&l, NOW + 30, false),
        NativeReadDecision::Wait(30)
    );
    assert_eq!(
        native_read_decision(&l, NOW + POST_EVENT_DELAY_S, false),
        NativeReadDecision::Start
    );
}

// ---------- failure classification & throttle ----------

#[test]
fn cooldown_and_busy_are_neutral_and_preserve_backoff() {
    let mut l = lane();
    l.backoff_level = 2;
    l.wire_state = ClaudeLiveState::Checking;
    record_read_failure(&mut l, ReadFailureKind::NotAFailure);
    assert_eq!(l.backoff_level, 2);
    assert_eq!(l.wire_state, ClaudeLiveState::Backoff);
    assert!(!l.unavailable_retry);

    let mut ok_lane = lane();
    ok_lane.wire_state = ClaudeLiveState::Checking;
    record_read_failure(&mut ok_lane, ReadFailureKind::NotAFailure);
    assert_eq!(ok_lane.backoff_level, 0);
    assert_eq!(ok_lane.wire_state, ClaudeLiveState::Ok);
}

#[test]
fn throttle_detection_uses_cache_age_before_read() {
    let mut l = lane();
    record_start(&mut l, NOW);
    record_read_outcome(&mut l, true, false, THROTTLE_AGE_S + 60);
    assert_eq!(l.consecutive_unmoved, 1);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(l.wire_state, ClaudeLiveState::Ok);

    record_start(&mut l, NOW + 300);
    record_read_outcome(&mut l, true, false, THROTTLE_AGE_S + 60);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 1);
    assert_eq!(l.wire_state, ClaudeLiveState::Backoff);
}

#[test]
fn fresh_cache_before_read_does_not_trigger_throttle() {
    let mut l = lane();
    record_read_outcome(&mut l, true, false, 60);
    record_read_outcome(&mut l, true, false, 60);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 0);
}

#[test]
fn external_true_fetch_resets_backoff_and_unavailable() {
    let mut l = lane();
    l.backoff_level = 3;
    l.consecutive_unmoved = 4;
    l.unavailable_retry = true;
    l.wire_state = ClaudeLiveState::Backoff;

    note_external_server_fetch(&mut l, NOW);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(l.consecutive_unmoved, 0);
    assert!(!l.unavailable_retry);
    assert_eq!(l.last_server_fetch_s, Some(NOW));
    assert_eq!(l.wire_state, ClaudeLiveState::Ok);
}

#[test]
fn wire_state_strings_match_the_contract() {
    assert_eq!(ClaudeLiveState::Ok.as_str(), "ok");
    assert_eq!(ClaudeLiveState::Checking.as_str(), "checking");
    assert_eq!(ClaudeLiveState::Backoff.as_str(), "backoff");
    assert_eq!(ClaudeLiveState::Unavailable.as_str(), "unavailable");
}

// ---------- persisted scheduling state & clock-jump guards ----------

#[test]
fn clock_jump_back_does_not_block_checks_for_hours() {
    let mut l = lane();
    // State as it looks after the clock jumped back two hours: every
    // scheduling timestamp is now far in the future.
    l.last_native_attempt_s = Some(NOW + 7200);
    l.last_server_fetch_s = Some(NOW + 7200);
    l.resume_at_s = Some(NOW + 7200);
    l.pending_resets = vec![NOW + 7200];
    l.slot_opened_at_s = Some(NOW + 7200);
    for _ in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW + 7200);
    }
    l.backoff_level = 4;
    // A wrong clock must not block checks for hours: future-dated inputs are
    // ignored, so the next start is due at the next slot rather than hours away.
    assert_eq!(
        native_read_decision(&l, NOW, true),
        NativeReadDecision::Start
    );
}

#[test]
fn seed_ignores_future_dated_values_and_wrong_version() {
    let mut l = lane();
    let future = PersistedScheduleState {
        version: SCHEDULE_STATE_VERSION,
        last_attempt_s: Some(NOW + 3600),
        start_times: vec![NOW + 3600, NOW - 10],
        backoff_level: 2,
        consecutive_unmoved: 1,
        unavailable_retry: true,
    };
    seed_lane_from_persisted(&mut l, &future, NOW);
    assert_eq!(l.last_native_attempt_s, None, "future-dated attempt ignored");
    assert_eq!(l.start_times, vec![NOW - 10], "future-dated starts ignored, past kept");
    assert_eq!(l.backoff_level, 0, "retry flags need a valid attempt");
    assert!(!l.unavailable_retry);

    let mut l2 = lane();
    let wrong_version = PersistedScheduleState {
        version: 99,
        last_attempt_s: Some(NOW - 60),
        start_times: vec![NOW - 60],
        backoff_level: 1,
        consecutive_unmoved: 0,
        unavailable_retry: false,
    };
    seed_lane_from_persisted(&mut l2, &wrong_version, NOW);
    assert_eq!(l2.last_native_attempt_s, None, "wrong version seeds nothing");
    assert!(l2.start_times.is_empty());

    let mut l3 = lane();
    let valid = PersistedScheduleState {
        version: SCHEDULE_STATE_VERSION,
        last_attempt_s: Some(NOW - 60),
        start_times: vec![NOW - 60],
        backoff_level: 2,
        consecutive_unmoved: 1,
        unavailable_retry: false,
    };
    seed_lane_from_persisted(&mut l3, &valid, NOW);
    assert_eq!(l3.last_native_attempt_s, Some(NOW - 60));
    assert_eq!(l3.start_times, vec![NOW - 60]);
    assert_eq!(l3.backoff_level, 2);
    assert_eq!(l3.consecutive_unmoved, 1);
    assert_eq!(l3.wire_state, ClaudeLiveState::Backoff);
    // The seeded floor and backoff hold from the persisted attempt.
    let next = next_start_at_s(&l3, NOW);
    assert!(next >= NOW - 60 + 20 * 60, "backoff from seeded attempt: {next}");
}

#[test]
fn snapshot_schedule_state_prunes_starts_older_than_an_hour() {
    let mut l = lane();
    l.last_native_attempt_s = Some(NOW);
    l.start_times = vec![NOW - 3700, NOW - 100, NOW];
    l.backoff_level = 1;
    l.consecutive_unmoved = 2;
    let snap = snapshot_schedule_state(&l, NOW);
    assert_eq!(snap.start_times, vec![NOW - 100, NOW]);
    assert_eq!(snap.last_attempt_s, Some(NOW));
    assert_eq!(snap.backoff_level, 1);
    assert_eq!(snap.consecutive_unmoved, 2);
    assert_eq!(snap.version, SCHEDULE_STATE_VERSION);
}
