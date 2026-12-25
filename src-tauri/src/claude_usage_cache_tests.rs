use super::*;

const NOW: i64 = 1_800_000_000;

fn temp_dir(tag: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "limitscope-claude-cache-{tag}-{}",
        uuid::Uuid::new_v4()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// Builds a `.claude.json` document whose only meaningful key is
/// `cachedUsageUtilization`; every sibling key carries a synthetic marker
/// that must never survive parsing.
fn cache_doc(fetched_at_ms: i64, five: Option<serde_json::Value>, seven: Option<serde_json::Value>) -> Vec<u8> {
    let mut utilization = serde_json::Map::new();
    if let Some(f) = five {
        utilization.insert("five_hour".into(), f);
    }
    if let Some(s) = seven {
        utilization.insert("seven_day".into(), s);
    }
    // Sibling fields that must be ignored and never retained.
    utilization.insert("seven_day_opus".into(), serde_json::Value::Null);
    utilization.insert("extra_usage".into(), serde_json::json!({"is_enabled": false}));
    serde_json::to_vec(&serde_json::json!({
        "cachedUsageUtilization": {
            "fetchedAtMs": fetched_at_ms,
            "accountUuid": "synthetic-account-marker",
            "utilization": utilization,
        },
        "projects": {"synthetic-project-marker": {"secret": "synthetic-secret-marker"}},
        "userID": "synthetic-user-marker",
    }))
    .unwrap()
}

fn window(percent: f64, resets_at: Option<&str>) -> serde_json::Value {
    match resets_at {
        Some(stamp) => serde_json::json!({
            "utilization": percent,
            "utilization_precise": percent,
            "resets_at": stamp,
            "limit_dollars": null,
        }),
        None => serde_json::json!({
            "utilization": percent,
            "resets_at": null,
        }),
    }
}

fn iso(epoch_s: i64) -> String {
    chrono::DateTime::from_timestamp(epoch_s, 0)
        .unwrap()
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[test]
fn valid_cache_yields_both_windows_with_true_fetch_time() {
    let bytes = cache_doc(
        (NOW - 60) * 1000,
        Some(window(69.0, Some(&iso(NOW + 3600)))),
        Some(window(42.0, Some(&iso(NOW + 86_400)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    assert_eq!(reading.fetched_at_ms, (NOW - 60) * 1000);
    let five = reading.five_hour.unwrap();
    assert_eq!(five.used_percent, 69.0);
    assert_eq!(five.resets_at, Some(NOW + 3600));
    let seven = reading.seven_day.unwrap();
    assert_eq!(seven.used_percent, 42.0);
    assert_eq!(seven.resets_at, Some(NOW + 86_400));
}

#[test]
fn zero_window_without_reset_is_the_not_started_state() {
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(0.0, None)),
        Some(window(29.0, Some(&iso(NOW + 86_400)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    let five = reading.five_hour.unwrap();
    assert_eq!(five.used_percent, 0.0);
    assert_eq!(five.resets_at, None, "no reset stamp means not started");
    assert!(reading.seven_day.is_some());
}

#[test]
fn nonzero_window_without_reset_is_a_changed_shape() {
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, None)),
        Some(window(29.0, Some(&iso(NOW + 86_400)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    assert!(reading.five_hour.is_none(), "a nonzero window with no reset is not plausible");
    assert!(reading.seven_day.is_some(), "the sibling window survives");
}

#[test]
fn missing_key_malformed_and_changed_shape_yield_no_reading() {
    // Missing key entirely.
    assert!(parse_cache(br#"{"otherKey": true}"#, NOW).is_none());
    // Malformed JSON.
    assert!(parse_cache(b"not json", NOW).is_none());
    assert!(parse_cache(b"", NOW).is_none());
    // Key present but null.
    assert!(parse_cache(br#"{"cachedUsageUtilization": null}"#, NOW).is_none());
    // fetchedAtMs missing.
    assert!(parse_cache(
        br#"{"cachedUsageUtilization": {"utilization": {"five_hour": {"utilization": 5, "resets_at": "2027-01-01T00:00:00Z"}}}}"#,
        NOW
    )
    .is_none());
    // utilization missing.
    assert!(parse_cache(
        br#"{"cachedUsageUtilization": {"fetchedAtMs": 1800000000000}}"#,
        NOW
    )
    .is_none());
    // Window with a string percentage (changed shape).
    let mut changed = cache_doc(
        (NOW - 30) * 1000,
        Some(serde_json::json!({"utilization": "69", "resets_at": iso(NOW + 3600)})),
        None,
    );
    assert!(parse_cache(&changed, NOW).is_none());
    // Both windows invalid means no reading at all.
    changed = cache_doc(
        (NOW - 30) * 1000,
        Some(window(200.0, Some(&iso(NOW + 3600)))),
        Some(window(-1.0, Some(&iso(NOW + 86_400)))),
    );
    assert!(parse_cache(&changed, NOW).is_none());
}

#[test]
fn fetched_at_in_the_future_beyond_skew_is_rejected() {
    let bytes = cache_doc(
        (NOW + CLOCK_SKEW_S + 1) * 1000,
        Some(window(50.0, Some(&iso(NOW + 3600)))),
        None,
    );
    assert!(parse_cache(&bytes, NOW).is_none());
    // Within skew is accepted.
    let bytes = cache_doc(
        (NOW + CLOCK_SKEW_S) * 1000,
        Some(window(50.0, Some(&iso(NOW + 3600)))),
        None,
    );
    assert!(parse_cache(&bytes, NOW).is_some());
    // Zero or negative is rejected.
    let bytes = cache_doc(0, Some(window(50.0, Some(&iso(NOW + 3600)))), None);
    assert!(parse_cache(&bytes, NOW).is_none());
}

#[test]
fn reset_horizons_match_the_native_reader() {
    // Five-hour window beyond its 6-hour horizon.
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, Some(&iso(NOW + 6 * 3600 + 1)))),
        Some(window(30.0, Some(&iso(NOW + 86_400)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    assert!(reading.five_hour.is_none());
    assert!(reading.seven_day.is_some());
    // Seven-day window beyond its 8-day horizon.
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, Some(&iso(NOW + 3600)))),
        Some(window(30.0, Some(&iso(NOW + 8 * 86_400 + 1)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    assert!(reading.five_hour.is_some());
    assert!(reading.seven_day.is_none());
    // Already-reset windows are dropped.
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, Some(&iso(NOW - 1)))),
        Some(window(30.0, Some(&iso(NOW + 86_400)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    assert!(reading.five_hour.is_none());
    assert!(reading.seven_day.is_some());
}

#[test]
fn percent_out_of_range_is_dropped_per_window() {
    for bad in [-0.1f64, 100.1, f64::NAN, f64::INFINITY] {
        let bytes = cache_doc(
            (NOW - 30) * 1000,
            Some(window(bad, Some(&iso(NOW + 3600)))),
            Some(window(30.0, Some(&iso(NOW + 86_400)))),
        );
        let reading = parse_cache(&bytes, NOW).unwrap();
        assert!(reading.five_hour.is_none(), "{bad}");
        assert!(reading.seven_day.is_some(), "sibling survives: {bad}");
    }
    // Boundary values are accepted.
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(0.0, Some(&iso(NOW + 1)))),
        Some(window(100.0, Some(&iso(NOW + 8 * 86_400)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    assert_eq!(reading.five_hour.unwrap().used_percent, 0.0);
    assert_eq!(reading.seven_day.unwrap().used_percent, 100.0);
}

#[test]
fn oversized_input_is_rejected() {
    let mut big = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, Some(&iso(NOW + 3600)))),
        None,
    );
    big.resize(MAX_CACHE_BYTES as usize + 1, b' ');
    assert!(parse_cache(&big, NOW).is_none());
}

#[test]
fn no_other_key_ever_survives_into_the_reading() {
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, Some(&iso(NOW + 3600)))),
        Some(window(30.0, Some(&iso(NOW + 86_400)))),
    );
    let reading = parse_cache(&bytes, NOW).unwrap();
    // The only data that leaves the parser: percentages, reset stamps,
    // fetch time. The types derive no Debug, Display or Serialize, so no
    // account UUID, project marker or user id can reach a log line, an
    // error message or a persisted file through them. This is a
    // compile-time property of the struct definitions; the runtime values
    // are asserted here.
    assert_eq!(reading.fetched_at_ms, (NOW - 30) * 1000);
    assert_eq!(reading.five_hour.unwrap().used_percent, 50.0);
    assert_eq!(reading.seven_day.unwrap().used_percent, 30.0);
}

#[test]
fn read_cache_from_disk_round_trips_and_tolerates_replacement() {
    let dir = temp_dir("roundtrip");
    let path = dir.join(".claude.json");
    let bytes = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, Some(&iso(NOW + 3600)))),
        None,
    );
    std::fs::write(&path, &bytes).unwrap();
    let reading = read_cache(&path, NOW).unwrap();
    assert_eq!(reading.five_hour.unwrap().used_percent, 50.0);

    // A malformed replacement yields no reading (the caller keeps the old).
    std::fs::write(&path, b"{ replaced mid-read").unwrap();
    assert!(read_cache(&path, NOW).is_none());

    // A missing file yields no reading.
    std::fs::remove_file(&path).unwrap();
    assert!(read_cache(&path, NOW).is_none());

    // A directory at the path yields no reading.
    std::fs::create_dir(&path).unwrap();
    assert!(read_cache(&path, NOW).is_none());
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn file_stamp_reports_only_metadata() {
    let dir = temp_dir("stamp");
    let path = dir.join(".claude.json");
    assert!(file_stamp(&path).is_none(), "missing file has no stamp");
    std::fs::write(&path, b"{}").unwrap();
    let stamp = file_stamp(&path).unwrap();
    assert_eq!(stamp.size, 2);
    assert!(stamp.modified_ms > 0);
    // Re-reading without a change yields the identical stamp.
    let same = file_stamp(&path).unwrap();
    assert_eq!(stamp, same);
    std::fs::remove_dir_all(&dir).unwrap();
}

#[test]
fn cache_path_is_the_home_dotfile_only() {
    // With no route override in the test environment, the path resolves to
    // the user's home .claude.json. When an override is present the lane is
    // disabled and the path is None. Either way it never names a
    // .credentials.json.
    if let Some(path) = cache_path() {
        assert!(path.ends_with(".claude.json"), "{path:?}");
        assert!(!path.to_string_lossy().contains("credentials"), "{path:?}");
        assert!(path.is_absolute(), "{path:?}");
    }
}

#[test]
fn fake_secret_content_never_leaks_into_errors_or_debug() {
    let dir = temp_dir("secrets");
    let path = dir.join(".claude.json");
    // A file full of fake secrets around the one approved key.
    let mut doc = cache_doc(
        (NOW - 30) * 1000,
        Some(window(50.0, Some(&iso(NOW + 3600)))),
        None,
    );
    let mut value: serde_json::Value = serde_json::from_slice(&doc).unwrap();
    value["fakeApiKey"] = serde_json::json!("sk-ant-fake-secret-marker-12345");
    value["fakeToken"] = serde_json::json!("fake-token-marker-67890");
    value["cachedUsageUtilization"]["accountUuid"] =
        serde_json::json!("fake-account-uuid-marker");
    doc = serde_json::to_vec(&value).unwrap();
    std::fs::write(&path, &doc).unwrap();

    let reading = read_cache(&path, NOW).unwrap();
    // The reading type derives no Debug, Display or Serialize and carries
    // only validated f64/i64/Option fields — no String, Vec or Map that
    // could retain file content. The fake secrets above therefore cannot
    // reach errors, logs or persisted files through this value; only the
    // validated numbers survive.
    assert_eq!(reading.five_hour.unwrap().used_percent, 50.0);
    assert_eq!(reading.fetched_at_ms, (NOW - 30) * 1000);
    std::fs::remove_dir_all(&dir).unwrap();
}
