use super::*;

const NOW: i64 = 1_800_000_000;

fn lane() -> ClaudeLiveLane {
    ClaudeLiveLane::new()
}

// ---------- base interval ----------

#[test]
fn active_activity_gives_the_five_minute_interval() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 60); // moved 1 min ago
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_ACTIVE_S);
    l.last_activity_s = Some(NOW - ACTIVE_WINDOW_S + 1); // just inside
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_ACTIVE_S);
}

#[test]
fn first_idle_hour_gives_fifteen_minutes() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - ACTIVE_WINDOW_S - 1); // just outside active
    l.idle_since_s = Some(NOW - 100); // idle for 100s
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
    l.idle_since_s = Some(NOW - FIRST_IDLE_HOUR_S + 1); // just inside first hour
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
}

#[test]
fn after_first_idle_hour_gives_thirty_minutes() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 2 * 3600);
    l.idle_since_s = Some(NOW - FIRST_IDLE_HOUR_S - 1); // past the first hour
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_LATER_S);
}

#[test]
fn no_activity_yet_treats_as_first_idle_hour() {
    let l = lane();
    assert_eq!(base_interval_s(&l, NOW), INTERVAL_IDLE_FIRST_HOUR_S);
}

// ---------- effective interval: caps, floor, backoff ----------

#[test]
fn high_usage_caps_at_ten_minutes() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 2 * 3600);
    l.idle_since_s = Some(NOW - 2 * 3600); // would be 30 min
    assert_eq!(effective_interval_s(&l, NOW, 85.0), INTERVAL_HIGH_USAGE_S);
    assert_eq!(effective_interval_s(&l, NOW, 79.9), INTERVAL_IDLE_LATER_S);
    // Exactly 80% triggers the cap.
    assert_eq!(effective_interval_s(&l, NOW, 80.0), INTERVAL_HIGH_USAGE_S);
}

#[test]
fn five_minute_floor_always_holds() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10); // active: 5 min base
    // Even with no cap and no backoff, the floor is 5 min.
    assert_eq!(effective_interval_s(&l, NOW, 0.0), INTERVAL_FLOOR_S);
    // High usage cannot push below the floor either.
    assert_eq!(effective_interval_s(&l, NOW, 100.0), INTERVAL_FLOOR_S.max(INTERVAL_HIGH_USAGE_S.min(INTERVAL_ACTIVE_S)));
}

#[test]
fn backoff_steps_escalate_and_cap() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10); // active: 5 min base
    for (level, expected) in [
        (0u32, 5 * 60),
        (1, 10 * 60),
        (2, 20 * 60),
        (3, 40 * 60),
        (4, 60 * 60),
        (5, 60 * 60), // capped at the last step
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

#[test]
fn backoff_dominates_the_base_interval() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10); // active: 5 min
    l.backoff_level = 4; // 60 min
    assert_eq!(effective_interval_s(&l, NOW, 0.0), 60 * 60);
}

// ---------- start cap ----------

#[test]
fn rolling_hour_cap_allows_twelve_starts() {
    let mut l = lane();
    for i in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW - i as i64 * 60);
    }
    assert!(!start_cap_allows(&l, NOW), "12 starts in the hour blocks the 13th");
    // One start older than an hour frees a slot: replace the oldest
    // in-window start with one that has expired.
    l.start_times.retain(|t| NOW - *t < 3600);
    assert_eq!(l.start_times.len(), MAX_STARTS_PER_HOUR);
    l.start_times.pop(); // drop one in-window start
    l.start_times.push(NOW - 3601); // this one is already expired
    prune_start_times(&mut l, NOW);
    assert_eq!(l.start_times.len(), MAX_STARTS_PER_HOUR - 1);
    assert!(start_cap_allows(&l, NOW));
}

#[test]
fn prune_drops_starts_older_than_an_hour() {
    let mut l = lane();
    l.start_times = vec![NOW - 3601, NOW - 3600, NOW - 100, NOW - 10];
    prune_start_times(&mut l, NOW);
    // The window is `now - t < 3600`: exactly 3600s old is already out.
    assert_eq!(l.start_times.len(), 2);
    assert!(!l.start_times.contains(&(NOW - 3601)));
    assert!(!l.start_times.contains(&(NOW - 3600)));
    assert!(l.start_times.contains(&(NOW - 100)));
    assert!(l.start_times.contains(&(NOW - 10)));
}

// ---------- native read decision ----------

#[test]
fn read_in_flight_disables_the_decision() {
    let mut l = lane();
    l.read_in_flight = true;
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 3600, 0.0, None),
        NativeReadDecision::Disabled
    );
}

#[test]
fn fresh_server_reading_defers_the_read() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10); // active: 5 min interval
    // Server reading is 2 min old: not yet 5 min.
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 120, 0.0, None),
        NativeReadDecision::Wait(INTERVAL_ACTIVE_S - 120)
    );
}

#[test]
fn stale_server_reading_triggers_a_read() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10); // active: 5 min interval
    // Server reading is 6 min old: past the 5 min interval.
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 360, 0.0, None),
        NativeReadDecision::Start
    );
}

#[test]
fn five_minute_floor_since_last_attempt_holds() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    l.last_native_attempt_s = Some(NOW - 60); // attempted 1 min ago
    // Even though the server reading is stale, the floor since the last
    // attempt has not elapsed.
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 3600, 0.0, None),
        NativeReadDecision::Wait(INTERVAL_FLOOR_S - 60)
    );
    // After the floor elapses, the read is due.
    l.last_native_attempt_s = Some(NOW - INTERVAL_FLOOR_S);
    assert_eq!(
        native_read_decision(&l, NOW, NOW - 3600, 0.0, None),
        NativeReadDecision::Start
    );
}

#[test]
fn cap_blocks_and_reports_the_wait() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10);
    for i in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW - 100 - i as i64);
    }
    let decision = native_read_decision(&l, NOW, NOW - 3600, 0.0, None);
    match decision {
        NativeReadDecision::Wait(wait) => assert!(wait > 0, "cap wait is positive"),
        other => panic!("expected Wait, got {other:?}"),
    }
}

#[test]
fn post_reset_read_fires_sixty_seconds_after_the_reset() {
    let mut l = lane();
    let reset = NOW - 120; // reset passed 2 min ago
    // Before the 60s delay: not due via this path (but regular scheduling
    // may still fire).
    l.last_activity_s = Some(NOW - 10);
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
    assert_ne!(decision, NativeReadDecision::Start, "a fired reset never re-fires");
}

#[test]
fn resume_from_sleep_schedules_one_read() {
    let mut l = lane();
    l.resume_pending = true;
    l.last_activity_s = Some(NOW - 10);
    assert_eq!(
        native_read_decision(&l, NOW, NOW, 0.0, None),
        NativeReadDecision::Start
    );
    // The resume flag is consumed by the read outcome.
    record_read_outcome(&mut l, NOW, true, true, 0);
    assert!(!l.resume_pending);
}

#[test]
fn post_event_read_respects_the_cap() {
    let mut l = lane();
    l.resume_pending = true;
    for i in 0..MAX_STARTS_PER_HOUR {
        l.start_times.push(NOW - 100 - i as i64);
    }
    match native_read_decision(&l, NOW, NOW - 3600, 0.0, None) {
        NativeReadDecision::Wait(wait) => assert!(wait > 0),
        other => panic!("expected Wait under cap, got {other:?}"),
    }
}

// ---------- read outcome recording ----------

#[test]
fn successful_fresh_read_resets_backoff_and_marks_activity() {
    let mut l = lane();
    l.backoff_level = 3;
    l.consecutive_unmoved = 2;
    l.wire_state = ClaudeLiveState::Backoff;
    record_read_outcome(&mut l, NOW, true, true, 0);
    assert_eq!(l.backoff_level, 0);
    assert_eq!(l.consecutive_unmoved, 0);
    assert_eq!(l.wire_state, ClaudeLiveState::Ok);
    assert_eq!(l.last_activity_s, Some(NOW));
    assert!(!l.read_in_flight);
}

#[test]
fn replay_read_increments_the_unmoved_counter() {
    let mut l = lane();
    record_read_outcome(&mut l, NOW, true, false, (NOW - 60) * 1000);
    assert_eq!(l.consecutive_unmoved, 1);
    assert_eq!(l.wire_state, ClaudeLiveState::Ok, "one replay is not throttling yet");
    assert_eq!(l.backoff_level, 0);
}

#[test]
fn two_unmoved_reads_on_a_stale_cache_trigger_backoff() {
    let mut l = lane();
    let old_fetched = (NOW - THROTTLE_AGE_S - 60) * 1000; // already >10 min old
    record_read_outcome(&mut l, NOW, true, false, old_fetched);
    assert_eq!(l.consecutive_unmoved, 1);
    assert_eq!(l.backoff_level, 0, "first unmoved read does not back off");
    record_read_outcome(&mut l, NOW + 300, true, false, old_fetched);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 1, "second unmoved read on a stale cache backs off");
    assert_eq!(l.wire_state, ClaudeLiveState::Backoff);
}

#[test]
fn two_unmoved_reads_on_a_fresh_cache_do_not_back_off() {
    let mut l = lane();
    let fresh_fetched = (NOW - 60) * 1000; // only 1 min old
    record_read_outcome(&mut l, NOW, true, false, fresh_fetched);
    record_read_outcome(&mut l, NOW + 300, true, false, fresh_fetched);
    assert_eq!(l.consecutive_unmoved, 2);
    assert_eq!(l.backoff_level, 0, "a fresh cache is not throttling");
}

#[test]
fn failure_backs_off_without_erroring_the_provider() {
    let mut l = lane();
    l.wire_state = ClaudeLiveState::Ok;
    record_read_outcome(&mut l, NOW, false, false, 0);
    assert_eq!(l.backoff_level, 1);
    assert_eq!(l.wire_state, ClaudeLiveState::Backoff);
    // The backoff escalates on repeated failures.
    record_read_outcome(&mut l, NOW + 600, false, false, 0);
    assert_eq!(l.backoff_level, 2);
    record_read_outcome(&mut l, NOW + 1800, false, false, 0);
    assert_eq!(l.backoff_level, 3);
    record_read_outcome(&mut l, NOW + 3000, false, false, 0);
    assert_eq!(l.backoff_level, 4);
    record_read_outcome(&mut l, NOW + 5000, false, false, 0);
    assert_eq!(l.backoff_level, 4, "backoff caps at the last step");
}

#[test]
fn record_start_sets_checking_and_locks() {
    let mut l = lane();
    record_start(&mut l, NOW);
    assert!(l.read_in_flight);
    assert_eq!(l.wire_state, ClaudeLiveState::Checking);
    assert_eq!(l.last_native_attempt_s, Some(NOW));
    assert_eq!(l.start_times, vec![NOW]);
}

// ---------- activity tracking ----------

#[test]
fn note_activity_resets_idle() {
    let mut l = lane();
    l.idle_since_s = Some(NOW - 1000);
    note_activity(&mut l, NOW);
    assert_eq!(l.last_activity_s, Some(NOW));
    assert_eq!(l.idle_since_s, None);
}

#[test]
fn note_idle_starts_the_idle_clock_after_the_active_window() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - ACTIVE_WINDOW_S - 10);
    note_idle(&mut l, NOW);
    assert!(l.idle_since_s.is_some());
    // Idle is measured from the end of the active window.
    assert_eq!(l.idle_since_s, Some(NOW - ACTIVE_WINDOW_S));
    // Calling again does not move it.
    note_idle(&mut l, NOW + 60);
    assert_eq!(l.idle_since_s, Some(NOW - ACTIVE_WINDOW_S));
}

#[test]
fn note_idle_does_nothing_while_still_active() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 60);
    note_idle(&mut l, NOW);
    assert_eq!(l.idle_since_s, None);
}

// ---------- next check at ----------

#[test]
fn next_check_extends_from_the_last_attempt() {
    let mut l = lane();
    l.last_activity_s = Some(NOW - 10); // active: 5 min
    l.last_native_attempt_s = Some(NOW - 60);
    assert_eq!(next_check_at_s(&l, NOW, 0.0), NOW - 60 + INTERVAL_ACTIVE_S);
    // With no attempt yet, from now.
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
