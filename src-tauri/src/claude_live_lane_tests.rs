use super::*;

const NOW: i64 = 1_800_000_000;

fn lane() -> ClaudeLiveLane {
    ClaudeLiveLane::new()
}

// ---------- idleness derived from last_activity + clock ----------

#[test]
fn active_within_15_min_gives_five_minute_interval() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 60);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_ACTIVE_S);
    l.last_activity_s = Some(NOW - ACTIVE_WINDOW_S + 1);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_ACTIVE_S);
}

#[test]
fn first_idle_hour_gives_fifteen_minutes() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - ACTIVE_WINDOW_S - 1);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
    l.last_activity_s = Some(NOW - ACTIVE_WINDOW_S - FIRST_IDLE_HOUR_S + 1);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
}

#[test]
fn after_first_idle_hour_gives_thirty_minutes() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - ACTIVE_WINDOW_S - FIRST_IDLE_HOUR_S - 1);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_LATER_S);
    l.last_activity_s = Some(NOW - 4 * 3600);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_LATER_S);
}

#[test]
fn no_activity_yet_starts_at_fifteen_then_thirty_after_first_hour() {
    let mut l = lane();
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
    l.idle_origin_s = Some(NOW - 100);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
    l.idle_origin_s = Some(NOW - FIRST_IDLE_HOUR_S);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_LATER_S);
}

// ---------- next_start_at_s formula ----------

#[test]
fn high_usage_caps_regular_interval_at_ten_minutes() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 4 * 3600); // 30m idle
    l.last_server_fetch_s = Some(NOW);
    // The fetch anchor carries FETCH_ANCHOR_MARGIN_S on top of the interval.
    assert_eq!(
        next_start_at_s(&l, NOW, 79.9),
        NOW + FETCH_ANCHOR_MARGIN_S + INTERVAL_IDLE_LATER_S
    );
    assert_eq!(
        next_start_at_s(&l, NOW, 80.0),
        NOW + FETCH_ANCHOR_MARGIN_S + INTERVAL_HIGH_USAGE_S
    );
    assert_eq!(
        next_start_at_s(&l, NOW, 95.0),
        NOW + FETCH_ANCHOR_MARGIN_S + INTERVAL_HIGH_USAGE_S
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
            next_start_at_s(&l, NOW, 0.0),
            NOW + expected,
            "no cache level {level}"
        );
    }

    // Stale cache reading from 2 hours ago: backoff still applies from last_attempt.
    l.last_server_fetch_s = Some(NOW - 7200);
    l.last_activity_s = Some(NOW - 10);
    for (level, expected) in [(1u32, 10 * 60), (2, 20 * 60), (3, 40 * 60), (4, 60 * 60)] {
        l.backoff_level = level;
        assert_eq!(
            next_start_at_s(&l, NOW, 90.0),
            NOW + expected,
            "stale cache level {level}"
        );
    }
}

#[test]
fn replay_never_retries_sooner_than_interval_from_that_attempt() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 4 * 3600); // 30m idle
    l.last_server_fetch_s = Some(NOW - 7200);
    record_start(&mut l, NOW);
    // First replay (no throttle backoff yet): must still wait 30m from attempt.
    record_read_outcome(&mut l, NOW, true, false, 7200);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(next_start_at_s(&l, NOW, 20.0), NOW + INTERVAL_IDLE_LATER_S);
    assert_eq!(
        native_read_decision(&l, NOW + INTERVAL_FLOOR_S, 20.0),
        NativeReadDecision::Wait(INTERVAL_IDLE_LATER_S - INTERVAL_FLOOR_S)
    );
}

#[test]
fn unavailable_retry_gives_sixty_minutes_from_last_attempt() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10); // active
    record_start(&mut l, NOW);
    record_read_failure(&mut l, ReadFailureKind::Unavailable);
    assert!(l.unavailable_retry);
    assert_eq!(l.wire_state, ClaudeLiveState::Unavailable);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(next_start_at_s(&l, NOW, 90.0), NOW + UNAVAILABLE_RETRY_S);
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

// ---------- native_read_decision matches next_check_at_s ----------

#[test]
fn read_in_flight_disables_and_clears_next_check_at() {
    let mut l = lane();
    l.read_in_flight = true;
    assert_eq!(native_read_decision(&l, NOW, 0.0), NativeReadDecision::Disabled);
    assert_eq!(next_check_at_s(&l, NOW, 0.0), None);
}

#[test]
fn fresh_server_reading_defers_and_matches_next_check_at() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    l.last_server_fetch_s = Some(NOW - 120);
    // The fetch anchor carries FETCH_ANCHOR_MARGIN_S past the nominal interval.
    let expected_at = NOW - 120 + INTERVAL_ACTIVE_S + FETCH_ANCHOR_MARGIN_S;
    assert_eq!(next_check_at_s(&l, NOW, 0.0), Some(expected_at));
    assert_eq!(
        native_read_decision(&l, NOW, 0.0),
        NativeReadDecision::Wait(expected_at - NOW)
    );
    assert_eq!(
        native_read_decision(&l, expected_at, 0.0),
        NativeReadDecision::Start
    );
}

#[test]
fn five_minute_floor_since_last_attempt_holds() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    l.last_server_fetch_s = Some(NOW - 3600);
    l.last_native_attempt_s = Some(NOW - 60);
    assert_eq!(
        native_read_decision(&l, NOW, 0.0),
        NativeReadDecision::Wait(INTERVAL_FLOOR_S - 60)
    );
    l.last_native_attempt_s = Some(NOW - INTERVAL_FLOOR_S);
    assert_eq!(native_read_decision(&l, NOW, 0.0), NativeReadDecision::Start);
}

// ---------- post-event one-shot reads ----------

#[test]
fn post_reset_read_fires_sixty_seconds_after_and_only_once() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 4 * 3600); // 30m idle
    l.last_server_fetch_s = Some(NOW - 120);
    let reset = NOW;
    note_known_reset(&mut l, reset, NOW - 10);
    // Before reset+60: waits until reset+60.
    assert_eq!(next_check_at_s(&l, reset + 30, 0.0), Some(reset + POST_EVENT_DELAY_S));
    assert_eq!(
        native_read_decision(&l, reset + 30, 0.0),
        NativeReadDecision::Wait(30)
    );
    // At reset+60: starts and consumes the reset.
    assert_eq!(
        native_read_decision(&l, reset + POST_EVENT_DELAY_S, 0.0),
        NativeReadDecision::Start
    );
    record_start(&mut l, reset + POST_EVENT_DELAY_S);
    record_read_outcome(&mut l, reset + POST_EVENT_DELAY_S, true, true, 180);
    l.last_server_fetch_s = Some(reset + POST_EVENT_DELAY_S);
    // Re-noting the same reset (or within tolerance) must not fire again.
    note_known_reset(&mut l, reset + 5, reset + POST_EVENT_DELAY_S + 5);
    assert_ne!(
        native_read_decision(&l, reset + POST_EVENT_DELAY_S + 5, 0.0),
        NativeReadDecision::Start
    );
}

#[test]
fn post_event_read_never_bypasses_floor_backoff_or_cap() {
    // Floor blocks post-resume.
    let mut l = lane();
    l.last_native_attempt_s = Some(NOW - 60); // 4 min left on floor
    note_resume(&mut l, NOW - 120); // resume + 60 already passed
    assert_eq!(
        native_read_decision(&l, NOW, 0.0),
        NativeReadDecision::Wait(INTERVAL_FLOOR_S - 60)
    );

    // Backoff blocks post-reset.
    let mut l2 = lane();
    l2.last_native_attempt_s = Some(NOW - 60);
    l2.backoff_level = 2; // 20 min backoff
    note_known_reset(&mut l2, NOW - 120, NOW - 200);
    assert_eq!(
        native_read_decision(&l2, NOW, 0.0),
        NativeReadDecision::Wait(20 * 60 - 60)
    );

    // Cap blocks post-resume.
    let mut l3 = lane();
    note_resume(&mut l3, NOW - 120);
    for i in 0..MAX_STARTS_PER_HOUR {
        l3.start_times.push(NOW - 100 - i as i64);
    }
    assert!(matches!(
        native_read_decision(&l3, NOW, 0.0),
        NativeReadDecision::Wait(wait) if wait > 0
    ));
}

#[test]
fn resume_waits_sixty_seconds_even_after_long_sleep() {
    let mut l = lane();
    l.last_server_fetch_s = Some(NOW - 8 * 3600); // slept 8h
    note_resume(&mut l, NOW);
    assert_eq!(next_start_at_s(&l, NOW, 0.0), NOW + POST_EVENT_DELAY_S);
    assert_eq!(
        native_read_decision(&l, NOW + 30, 0.0),
        NativeReadDecision::Wait(30)
    );
    assert_eq!(
        native_read_decision(&l, NOW + POST_EVENT_DELAY_S, 0.0),
        NativeReadDecision::Start
    );
}

// ---------- activity, failure classification & throttle ----------

#[test]
fn successful_read_does_not_set_activity() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 3600);
    record_read_outcome(&mut l, NOW, true, true, 0);
    assert_eq!(l.last_activity_s, Some(NOW - 3600));
}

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
    record_read_outcome(&mut l, NOW, true, false, THROTTLE_AGE_S + 60);
    assert_eq!(l.consecutive_unmoved, 1);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(l.wire_state, ClaudeLiveState::Ok);

    record_start(&mut l, NOW + 300);
    record_read_outcome(&mut l, NOW + 300, true, false, THROTTLE_AGE_S + 60);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 1);
    assert_eq!(l.wire_state, ClaudeLiveState::Backoff);
}

#[test]
fn fresh_cache_before_read_does_not_trigger_throttle() {
    let mut l = lane();
    record_read_outcome(&mut l, NOW, true, false, 60);
    record_read_outcome(&mut l, NOW + 300, true, false, 60);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 0);
}

#[test]
fn external_true_fetch_resets_backoff_and_unavailable() {
    let mut l = lane();
    l.backoff_level = 3;
    l.consecutive_unmoved = 4;
    l.unavailable_retry = true;
    l.last_replay_attempt_s = Some(NOW - 300);
    l.wire_state = ClaudeLiveState::Backoff;

    note_external_server_fetch(&mut l, NOW);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(l.consecutive_unmoved, 0);
    assert!(!l.unavailable_retry);
    assert_eq!(l.last_replay_attempt_s, None);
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
    l.last_replay_attempt_s = Some(NOW + 7200);
    l.resume_at_s = Some(NOW + 7200);
    l.pending_resets = vec![NOW + 7200];
    for _ in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW + 7200);
    }
    l.backoff_level = 4;
    // A wrong clock must not block checks for hours: future-dated inputs are
    // ignored, so the next start is due now rather than hours away.
    assert_eq!(native_read_decision(&l, NOW, 0.0), NativeReadDecision::Start);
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
    let next = next_start_at_s(&l3, NOW, 0.0);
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
