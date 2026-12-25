use super::*;
use crate::claude_statusline::WindowReading;
use crate::claude_usage_cache::CacheWindow;

const NOW: i64 = 1_800_000_000;

fn sl_window(percent: f64, resets_at: i64, observed_at: i64) -> WindowReading {
    WindowReading {
        used_percent: percent,
        resets_at,
        observed_at,
    }
}

fn sv_window(percent: f64, resets_at: Option<i64>) -> CacheWindow {
    CacheWindow {
        used_percent: percent,
        resets_at,
    }
}

fn merged(percent: f64, resets_at: Option<i64>, observed_at: i64, source: MergeSource) -> MergedWindow {
    MergedWindow {
        used_percent: percent,
        resets_at,
        observed_at,
        source,
    }
}

// ---------- rule: only one source ----------

#[test]
fn only_statusline_yields_statusline_reading() {
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        None,
        NOW - 30,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline))
    );
}

#[test]
fn only_server_yields_server_reading_with_true_fetch_time() {
    let outcome = merge_window(
        None,
        Some(sv_window(42.0, Some(NOW + 86_400))),
        NOW - 120,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(42.0, Some(NOW + 86_400), NOW - 120, MergeSource::Server))
    );
}

#[test]
fn neither_source_yields_no_reading() {
    assert_eq!(merge_window(None, None, NOW - 30, None, NOW), MergeOutcome::None);
}

// ---------- rule: expired loses ----------

#[test]
fn expired_statusline_window_is_dropped() {
    let outcome = merge_window(
        Some(sl_window(99.0, NOW - 1, NOW - 100)),
        None,
        NOW - 30,
        None,
        NOW,
    );
    assert_eq!(outcome, MergeOutcome::None);
}

#[test]
fn expired_server_window_is_dropped() {
    let outcome = merge_window(
        None,
        Some(sv_window(99.0, Some(NOW - 1))),
        NOW - 30,
        None,
        NOW,
    );
    assert_eq!(outcome, MergeOutcome::None);
}

#[test]
fn expired_statusline_loses_to_open_server() {
    let outcome = merge_window(
        Some(sl_window(99.0, NOW - 1, NOW - 100)),
        Some(sv_window(30.0, Some(NOW + 3600))),
        NOW - 30,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(30.0, Some(NOW + 3600), NOW - 30, MergeSource::Server))
    );
}

// ---------- rule: not started (server 0% no reset) ----------

#[test]
fn server_zero_without_reset_is_not_started() {
    let outcome = merge_window(
        None,
        Some(sv_window(0.0, None)),
        NOW - 30,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(0.0, None, NOW - 30, MergeSource::Server))
    );
}

#[test]
fn not_started_from_newer_server_fetch_wins_over_statusline() {
    // M15: the server fetch (NOW-30) is NEWER than the statusLine reading
    // (NOW-60), so the not-started state wins.
    let outcome = merge_window(
        Some(sl_window(25.0, NOW + 3600, NOW - 60)),
        Some(sv_window(0.0, None)),
        NOW - 30,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(0.0, None, NOW - 30, MergeSource::Server))
    );
}

#[test]
fn not_started_from_older_server_fetch_yields_to_newer_statusline() {
    // M15: the statusLine reading (NOW-10) is NEWER than the server fetch
    // (NOW-60), so the statusLine window wins.
    let outcome = merge_window(
        Some(sl_window(25.0, NOW + 3600, NOW - 10)),
        Some(sv_window(0.0, None)),
        NOW - 60,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(25.0, Some(NOW + 3600), NOW - 10, MergeSource::Statusline))
    );
}

#[test]
fn not_started_is_not_a_reset_and_carries_no_reset_stamp() {
    let MergeOutcome::Reading(reading) = merge_window(
        None,
        Some(sv_window(0.0, None)),
        NOW - 30,
        None,
        NOW,
    ) else {
        panic!("expected a reading");
    };
    assert_eq!(reading.resets_at, None, "not started has no reset stamp");
    assert_eq!(reading.used_percent, 0.0);
}

// ---------- rule: same window, later observation wins ----------

#[test]
fn same_window_newer_server_fetch_wins_and_advances_time() {
    // statusLine delivered 50% at T-60; the server fetched 50% at T-10.
    // The unchanged value confirmed by a newer fetch IS a fresh observation.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline)),
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn same_window_newer_server_lower_value_wins_when_genuine() {
    // A drop of 5 points is real, not rounding.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(45.0, Some(NOW + 3600))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline)),
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(45.0, Some(NOW + 3600), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn same_window_sub_point_drop_does_not_move_down_but_advances_time() {
    // A 0.5-point drop is rounding: keep the shown value, advance the time.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(49.5, Some(NOW + 3600))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline)),
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn same_window_exactly_one_point_drop_is_genuine() {
    // The tolerance is strict: exactly 1.0 point is a real move.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(49.0, Some(NOW + 3600))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline)),
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(49.0, Some(NOW + 3600), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn same_window_newer_statusline_wins() {
    let outcome = merge_window(
        Some(sl_window(55.0, NOW + 3600, NOW - 10)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        NOW - 60,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(55.0, Some(NOW + 3600), NOW - 10, MergeSource::Statusline))
    );
}

#[test]
fn same_window_equal_time_prefers_statusline() {
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 30)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        NOW - 30,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 30, MergeSource::Statusline))
    );
}

#[test]
fn same_window_reset_identity_stays_stable() {
    // The server reports a reset 100s later than the shown one (within the
    // 300s tolerance). The shown reset identity is kept so alerts do not
    // re-arm from jitter.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(55.0, Some(NOW + 3700))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline)),
        NOW,
    );
    let MergeOutcome::Reading(reading) = outcome else {
        panic!("expected a reading");
    };
    assert_eq!(reading.resets_at, Some(NOW + 3600), "stable reset identity");
    assert_eq!(reading.used_percent, 55.0);
    assert_eq!(reading.observed_at, NOW - 10);
}

#[test]
fn same_window_statusline_replay_keeps_its_no_advance_time() {
    // The statusLine store already encodes the no-advance rule in
    // observed_at: a replay keeps the original time. The server fetch is
    // OLDER, so the statusLine reading (with its original time) wins.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 3600)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        NOW - 7200,
        Some(merged(50.0, Some(NOW + 3600), NOW - 3600, MergeSource::Statusline)),
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 3600, MergeSource::Statusline))
    );
}

// ---------- rule: different resets ----------

#[test]
fn different_resets_newer_server_wins_without_blending() {
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(20.0, Some(NOW + 90_000))),
        NOW - 10,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(20.0, Some(NOW + 90_000), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn different_resets_newer_statusline_wins_without_blending() {
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 10)),
        Some(sv_window(20.0, Some(NOW + 90_000))),
        NOW - 60,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 10, MergeSource::Statusline))
    );
}

#[test]
fn different_resets_beyond_tolerance_are_not_the_same_window() {
    // 301 seconds apart is beyond the 300s tolerance: different windows.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(55.0, Some(NOW + 3600 + 301))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline)),
        NOW,
    );
    // Different windows: the newer server reading wins with its own reset.
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(55.0, Some(NOW + 3600 + 301), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn exactly_300s_apart_is_the_same_window() {
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(55.0, Some(NOW + 3600 + 300))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Statusline)),
        NOW,
    );
    let MergeOutcome::Reading(reading) = outcome else {
        panic!("expected a reading");
    };
    // Same window: stable reset identity keeps the shown reset.
    assert_eq!(reading.resets_at, Some(NOW + 3600));
}

// ---------- pair independence ----------

#[test]
fn windows_merge_independently() {
    let pair = merge_pair(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        None,
        Some(sv_window(50.0, Some(NOW + 3600))),
        Some(sv_window(30.0, Some(NOW + 86_400))),
        NOW - 10,
        None,
        None,
        NOW,
    );
    // 5-hour: same window, newer server fetch advances the time.
    assert_eq!(
        pair.five_hour,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 10, MergeSource::Server))
    );
    // 7-day: server only.
    assert_eq!(
        pair.seven_day,
        MergeOutcome::Reading(merged(30.0, Some(NOW + 86_400), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn one_window_expired_does_not_affect_the_other() {
    let pair = merge_pair(
        Some(sl_window(99.0, NOW - 1, NOW - 100)),
        Some(sl_window(30.0, NOW + 86_400, NOW - 60)),
        None,
        None,
        NOW - 30,
        None,
        None,
        NOW,
    );
    assert_eq!(pair.five_hour, MergeOutcome::None);
    assert_eq!(
        pair.seven_day,
        MergeOutcome::Reading(merged(30.0, Some(NOW + 86_400), NOW - 60, MergeSource::Statusline))
    );
}

// ---------- the 15-minute ageing fix ----------

#[test]
fn unchanged_value_confirmed_by_newer_fetch_advances_both_windows() {
    // The scenario this merge exists for: the statusLine delivered 50%/30%
    // an hour ago and nothing has moved since. The server fetches the same
    // values now. Both windows must show a fresh observation time.
    let pair = merge_pair(
        Some(sl_window(50.0, NOW + 3600, NOW - 3600)),
        Some(sl_window(30.0, NOW + 86_400, NOW - 3600)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        Some(sv_window(30.0, Some(NOW + 86_400))),
        NOW - 5,
        Some(merged(50.0, Some(NOW + 3600), NOW - 3600, MergeSource::Statusline)),
        Some(merged(30.0, Some(NOW + 86_400), NOW - 3600, MergeSource::Statusline)),
        NOW,
    );
    assert_eq!(
        pair.five_hour,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 5, MergeSource::Server))
    );
    assert_eq!(
        pair.seven_day,
        MergeOutcome::Reading(merged(30.0, Some(NOW + 86_400), NOW - 5, MergeSource::Server))
    );
}

// ---------- M14: statusLine lower value never wins ----------

#[test]
fn statusline_lower_value_never_wins_same_window() {
    // M14: the statusLine reading is newer (NOW-10 > NOW-60) but its value
    // (40) is LOWER than the shown one (50). A lagging session replays old
    // values; only the server may lower the shown value.
    let outcome = merge_window(
        Some(sl_window(40.0, NOW + 3600, NOW - 10)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        NOW - 60,
        Some(merged(50.0, Some(NOW + 3600), NOW - 120, MergeSource::Server)),
        NOW,
    );
    // The shown value (50) is kept with its observation time.
    let MergeOutcome::Reading(reading) = outcome else {
        panic!("expected a reading");
    };
    assert_eq!(reading.used_percent, 50.0, "statusLine lower value must not win");
}

#[test]
fn statusline_higher_value_wins_same_window() {
    // M14 does not block genuine increases: a higher statusLine value with
    // a later time wins normally.
    let outcome = merge_window(
        Some(sl_window(60.0, NOW + 3600, NOW - 10)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        NOW - 60,
        Some(merged(50.0, Some(NOW + 3600), NOW - 120, MergeSource::Server)),
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(60.0, Some(NOW + 3600), NOW - 10, MergeSource::Statusline))
    );
}

#[test]
fn defect_i_statusline_lower_than_server_never_wins_without_previous() {
    // Defect i: right after startup `previous` is `None`. Even then, a
    // lagging statusLine reading (40%) lower than the server's value (50%) in
    // the same window must NEVER win — only the server may lower usage.
    let outcome = merge_window(
        Some(sl_window(40.0, NOW + 3600, NOW - 10)),
        Some(sv_window(50.0, Some(NOW + 3600))),
        NOW - 60,
        None,
        NOW,
    );
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 60, MergeSource::Server))
    );
}

// ---------- M16: rounding baseline only for the same window ----------

#[test]
fn rounding_baseline_ignores_previous_from_different_window() {
    // M16: the previous reading is from a DIFFERENT window (reset 5000s
    // apart, beyond the 300s tolerance). Its value must not anchor the
    // rounding comparison. The server's 49.5 vs statusLine's 50 is a genuine
    // 0.5-point move from the statusLine value, not a rounding hold against
    // the old window's 80%.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(49.5, Some(NOW + 3600))),
        NOW - 10,
        // Previous is from a different window (reset 5000s away).
        Some(merged(80.0, Some(NOW + 3600 + 5000), NOW - 120, MergeSource::Server)),
        NOW,
    );
    // No rounding baseline from the different window: the server value wins.
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(49.5, Some(NOW + 3600), NOW - 10, MergeSource::Server))
    );
}

#[test]
fn rounding_baseline_applies_for_same_window_previous() {
    // M16: the previous reading IS the same window (reset within 300s), so
    // its value anchors the rounding comparison. A 0.5-point drop from the
    // shown 50% is rounding.
    let outcome = merge_window(
        Some(sl_window(50.0, NOW + 3600, NOW - 60)),
        Some(sv_window(49.5, Some(NOW + 3600 + 100))),
        NOW - 10,
        Some(merged(50.0, Some(NOW + 3600), NOW - 120, MergeSource::Server)),
        NOW,
    );
    // Rounding hold: keep 50%, advance the time.
    assert_eq!(
        outcome,
        MergeOutcome::Reading(merged(50.0, Some(NOW + 3600), NOW - 10, MergeSource::Server))
    );
}
