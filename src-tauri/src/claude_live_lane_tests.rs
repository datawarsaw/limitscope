use super::*;

const NOW: i64 = 1_800_000_000;

fn lane() -> ClaudeLiveLane {
    ClaudeLiveLane::new()
}

// ---------- S3: idleness derived from last_activity + clock ----------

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
    // Just past the active window, within the first idle hour.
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
    // S3: the 30-minute interval is reachable purely from the clock; no
    // file change is needed.
    l.last_activity_s = Some(NOW - 4 * 3600);
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_LATER_S);
}

#[test]
fn no_activity_yet_treats_as_first_idle_hour() {
    let l = lane();
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
}

// ---------- effective interval ----------

#[test]
fn high_usage_caps_at_ten_minutes() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 4 * 3600); // would be 30 min
    assert_eq!(effective_interval_s(&l, NOW, 85.0), INTERVAL_HIGH_USAGE_S);
    assert_eq!(effective_interval_s(&l, NOW, 79.9), INTERVAL_IDLE_LATER_S);
    assert_eq!(effective_interval_s(&l, NOW, 80.0), INTERVAL_HIGH_USAGE_S);
}

#[test]
fn five_minute_floor_always_holds() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    assert!(effective_interval_s(&l, NOW, 0.0) >= INTERVAL_FLOOR_S);
}

#[test]
fn backoff_steps_escalate_and_cap() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    for (level, expected) in [
        (0u32, 5 * 60),
        (1, 10 * 60),
        (2, 20 * 60),
        (3, 40 * 60),
        (4, 60 * 60),
        (5, 60 * 60),
        (99, 60 * 60),
    ] {
        l.backoff_level = level;
        assert_eq!(
            effective_interval_s(&l, NOW, 0.0),
            expected.max(INTERVAL_FLOOR_S),
            "level {level}"
        );
    }
}

// ---------- S5: unavailable retry mode ----------

#[test]
fn unavailable_retry_gives_sixty_minute_interval() {
    let mut l = lane();
    l.unavailable_retry = true;
    l.last_activity_s = Some(NOW - 10); // would be 5 min
    assert_eq!(effective_interval_s(&l, NOW, 0.0), UNAVAILABLE_RETRY_S);
    // Backoff is ignored in unavailable mode.
    l.backoff_level = 4;
    assert_eq!(effective_interval_s(&l, NOW, 0.0), UNAVAILABLE_RETRY_S);
}

// ---------- start cap ----------

#[test]
fn rolling_hour_cap_allows_twelve_starts() {
    let mut l = lane();
    for i in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW - i as i64 * 60);
    }
    assert!(!start_cap_allows(&l, NOW));
    l.start_times.retain(|t| NOW - *t < 3600);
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

// ---------- native read decision ----------

#[test]
fn read_in_flight_disables() {
    let mut l = lane();
    l.read_in_flight = true;
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 3600, 0.0, None),
        NativeReadDecision::Disabled
    );
}

#[test]
fn fresh_server_reading_defers() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 120, 0.0, None),
        NativeReadDecision::Wait(INTERVAL_ACTIVE_S - 120)
    );
}

#[test]
fn stale_server_reading_triggers() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 360, 0.0, None),
        NativeReadDecision::Start
    );
}

#[test]
fn five_minute_floor_since_last_attempt_holds() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    l.last_native_attempt_s = Some(NOW - 60);
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 3600, 0.0, None),
        NativeReadDecision::Wait(INTERVAL_FLOOR_S - 60)
    );
    l.last_native_attempt_s = Some(NOW - INTERVAL_FLOOR_S);
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 3600, 0.0, None),
        NativeReadDecision::Start
    );
}

// ---------- S4: post-event reads ----------

#[test]
fn post_reset_read_fires_sixty_seconds_after_and_only_once() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    let reset = NOW - 120;
    // At reset+60 the post-event read is due.
    let decision = native_read_decision(&l, reset + POST_EVENT_DELAY_S, NOW - 3600, 0.0, Some(reset));
    assert_eq!(decision, NativeReadDecision::Start);
    // After firing, the same reset does not fire again.
    mark_reset_fired(&mut l, reset);
    l.read_in_flight = false;
    l.last_native_attempt_s = Some(reset + POST_EVENT_DELAY_S);
    let decision = native_read_decision(
        &l,
        reset + POST_EVENT_DELAY_S + 5,
        reset + POST_EVENT_DELAY_S + 5,
        0.0,
        Some(reset),
    );
    assert_ne!(decision, NativeReadDecision::Start);
}

#[test]
fn post_event_read_never_bypasses_the_floor() {
    // S4: a post-event read when the floor blocks must wait for the floor.
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    l.last_native_attempt_s = Some(NOW - 60); // floor: 4 more minutes
    l.resume_pending = true;
    l.resume_detected_s = Some(NOW - 120); // resume was 2 min ago, past 60s
    let decision = native_read_decision(&l, NOW, NOW - 3600, 0.0, None);
    match decision {
        NativeReadDecision::Wait(secs) => {
            assert_eq!(secs, INTERVAL_FLOOR_S - 60, "post-event waits for the floor");
        }
        other => panic!("expected Wait for floor, got {other:?}"),
    }
}

#[test]
fn post_event_read_respects_the_cap() {
    let mut l = lane();
    l.resume_pending = true;
    l.resume_detected_s = Some(NOW - 120);
    for i in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW - 100 - i as i64);
    }
    match native_read_decision(&l, NOW, NOW - 3600, 0.0, None) {
        NativeReadDecision::Wait(wait) => assert!(wait > 0),
        other => panic!("expected Wait under cap, got {other:?}"),
    }
}

#[test]
fn resume_before_sixty_seconds_is_not_due() {
    let mut l = lane();
    l.resume_pending = true;
    l.resume_detected_s = Some(NOW - 30); // only 30s ago
    l.last_activity_s = Some(NOW - 10);
    // Not yet 60s after resume; regular scheduling applies.
    let decision = native_read_decision(&l, NOW, NOW, 0.0, None);
    assert_ne!(decision, NativeReadDecision::Start);
}

#[test]
fn resume_at_sixty_seconds_is_due() {
    let mut l = lane();
    l.resume_pending = true;
    l.resume_detected_s = Some(NOW - POST_EVENT_DELAY_S);
    l.last_activity_s = Some(NOW - 10);
    assert_eq!(
        native_read_decision(&l, NOW, NOW, 0.0, None),
        NativeReadDecision::Start
    );
}

// ---------- S2: our own reads are not activity ----------

#[test]
fn successful_read_does_not_set_activity() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 3600); // old activity
    record_read_outcome(&mut l, NOW, true, true, 0);
    assert_eq!(
        l.last_activity_s,
        Some(NOW - 3600),
        "S2: our own read must not set last_activity_s"
    );
}

#[test]
fn note_activity_sets_external_activity() {
    let mut l = lane();
    note_activity(&mut l, NOW);
    assert_eq!(l.last_activity_s, Some(NOW));
}

// ---------- S5: failure classification ----------

#[test]
fn cooldown_and_busy_are_not_failures() {
    let mut l = lane();
    l.backoff_level = 2;
    l.wire_state = ClaudeLiveState::Backoff;
    record_read_failure(&mut l, ReadFailureKind::NotAFailure);
    assert_eq!(l.backoff_level, 2, "S5: no backoff for Cooldown/Busy");
    assert_eq!(l.wire_state, ClaudeLiveState::Ok);
    assert!(!l.unavailable_retry);
}

#[test]
fn unsupported_cli_and_route_give_unavailable_with_sixty_min_retry() {
    let mut l = lane();
    record_read_failure(&mut l, ReadFailureKind::Unavailable);
    assert!(l.unavailable_retry);
    assert_eq!(l.wire_state, ClaudeLiveState::Unavailable);
    assert_eq!(l.backoff_level, 0, "S5: unavailable does not use backoff steps");
    assert_eq!(effective_interval_s(&l, NOW, 0.0), UNAVAILABLE_RETRY_S);
}

#[test]
fn hard_failure_backs_off() {
    let mut l = lane();
    record_read_failure(&mut l, ReadFailureKind::Failure);
    assert_eq!(l.backoff_level, 1);
    assert_eq!(l.wire_state, ClaudeLiveState::Backoff);
    record_read_failure(&mut l, ReadFailureKind::Failure);
    assert_eq!(l.backoff_level, 2);
}

// ---------- S6: throttle detection uses cache age before read ----------

#[test]
fn throttle_detection_uses_cache_age_before_read() {
    let mut l = lane();
    // First replay: counter increments, no backoff yet.
    record_read_outcome(&mut l, NOW, true, false, THROTTLE_AGE_S + 60);
    assert_eq!(l.consecutive_unmoved, 1);
    assert_eq!(l.backoff_level, 0);
    // Second replay with a stale cache (age before read > 10 min): backoff.
    record_read_outcome(&mut l, NOW + 300, true, false, THROTTLE_AGE_S + 60);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 1, "S6: stale cache before read triggers backoff");
    assert_eq!(l.wire_state, ClaudeLiveState::Backoff);
}

#[test]
fn fresh_cache_before_read_does_not_trigger_throttle() {
    let mut l = lane();
    record_read_outcome(&mut l, NOW, true, false, 60); // cache was 1 min old
    record_read_outcome(&mut l, NOW + 300, true, false, 60);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 0, "S6: fresh cache is not throttling");
}

#[test]
fn true_fetch_resets_backoff_and_throttle_counter() {
    let mut l = lane();
    l.backoff_level = 3;
    l.consecutive_unmoved = 2;
    l.unavailable_retry = true;
    record_read_outcome(&mut l, NOW, true, true, 0);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(l.consecutive_unmoved, 0);
    assert!(!l.unavailable_retry);
    assert_eq!(l.wire_state, ClaudeLiveState::Ok);
}

// ---------- record_start ----------

#[test]
fn record_start_sets_checking_and_locks() {
    let mut l = lane();
    record_start(&mut l, NOW);
    assert!(l.read_in_flight);
    assert_eq!(l.wire_state, ClaudeLiveState::Checking);
    assert_eq!(l.last_native_attempt_s, Some(NOW));
    assert_eq!(l.start_times, vec![NOW]);
}

// ---------- note_resume (S4) ----------

#[test]
fn note_resume_sets_pending_and_detected_time() {
    let mut l = lane();
    note_resume(&mut l, NOW);
    assert!(l.resume_pending);
    assert_eq!(l.resume_detected_s, Some(NOW));
    // The read outcome consumes the resume flag.
    record_read_outcome(&mut l, NOW + 60, true, true, 0);
    assert!(!l.resume_pending);
    assert_eq!(l.resume_detected_s, None);
}

// ---------- next check at (P7) ----------

#[test]
fn next_check_extends_from_last_attempt() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    l.last_native_attempt_s = Some(NOW - 60);
    assert_eq!(next_check_at_s(&l, NOW, 0.0), NOW - 60 + INTERVAL_ACTIVE_S);
    l.last_native_attempt_s = None;
    assert_eq!(next_check_at_s(&l, NOW, 0.0), NOW + INTERVAL_ACTIVE_S);
}

// ---------- wire state vocabulary ----------

#[test]
fn wire_state_strings_match_the_contract() {
    assert_eq!(ClaudeLiveState::Ok.as_str(), "ok");
    assert_eq!(ClaudeLiveState::Checking.as_str(), "checking");
    assert_eq!(ClaudeLiveState::Backoff.as_str(), "backoff");
    assert_eq!(ClaudeLiveState::Unavailable.as_str(), "unavailable");
}
