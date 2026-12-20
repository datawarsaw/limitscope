//! Offline regression tests for the manual native Claude quota read
//! (`claude_cli::native`). This separate file is owned by the quota-update
//! regression lane and is registered from `claude_native.rs` with one
//! `cfg(test)` + `path` module declaration.
//!
//! Scope: protocol drift of the control-channel frames, trust failures
//! (correlation, routing, subscription, session marks) and passive isolation
//! of the attempt gate. Every test drives the existing seams (`request`,
//! `observation`, `attempt`, and the serde shapes the webview consumes) with
//! synthetic fixtures; no test reads source text.
//!
//! Isolation guarantees: nothing here launches the CLI, resolves ambient
//! credentials or user data, touches the network, or calls
//! `refresh`/`read_once` (on Windows those start the real installed
//! executable). Each attempt-gate test uses its own fresh `Mutex`, never the
//! production `ATTEMPT` static. The Windows process confinement and the
//! executable trust policy keep their own unit tests in
//! `claude_native_windows.rs`, owned by the backend lane.

use super::*;
use chrono::SecondsFormat;
use std::sync::atomic::{AtomicBool, Ordering};

const RECEIVED_RFC3339: &str = "2026-11-30T01:59:51Z";
const FIVE_HOUR_RESET: &str = "2026-11-30T05:40:00Z";
const SEVEN_DAY_RESET: &str = "2026-12-01T18:00:00Z";

fn received() -> DateTime<Utc> {
    RECEIVED_RFC3339.parse().unwrap()
}

fn stamp(seconds: i64) -> String {
    DateTime::from_timestamp(seconds, 0)
        .unwrap()
        .to_rfc3339_opts(SecondsFormat::Secs, true)
}

/// The observed control-only shape with synthetic identifiers: one system
/// frame and one UUID-correlated control_response carrying both windows.
fn frames(id: Uuid) -> Vec<Value> {
    vec![
        json!({"type": "system", "session_id": "session-regression-fixture"}),
        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": id.to_string(),
                "response": {
                    "subscription_type": "pro",
                    "rate_limits_available": true,
                    "session": {"model_usage": {}},
                    "rate_limits": {
                        "five_hour": {"utilization": 19, "resets_at": FIVE_HOUR_RESET},
                        "seven_day": {"utilization": 28, "resets_at": SEVEN_DAY_RESET}
                    }
                }
            }
        }),
    ]
}

fn stdout_of(events: &[Value]) -> String {
    events
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\n")
}

fn parse(events: &[Value], id: Uuid) -> Result<Observation, Failure> {
    observation(&stdout_of(events), id, received())
}

fn body(events: &mut Vec<Value>) -> &mut Value {
    &mut events[1]["response"]["response"]
}

#[test]
fn additive_protocol_drift_keeps_the_read_working() {
    let id = Uuid::new_v4();
    let mut events = frames(id);
    // Unknown additive fields at every level of both frames, plus explicit
    // first-party route markers, must not break a valid read.
    events[0]["futureSystemField"] = json!({"nested": [1, 2]});
    events[0]["apiProvider"] = json!("firstParty");
    events[0]["apiKeySource"] = json!("none");
    events[1]["futureEnvelopeField"] = Value::Null;
    events[1]["response"]["futureResponseField"] = json!(0);
    body(&mut events)["futureBodyField"] = json!("x");
    body(&mut events)["rate_limits"]["futureLimitsField"] = json!(true);
    body(&mut events)["rate_limits"]["five_hour"]["futureWindowField"] = json!(0);

    let sample = parse(&events, id).unwrap();
    assert_eq!(sample.received_at, received().timestamp());
    assert_eq!(sample.five_hour.unwrap().used_percent, 19.0);
    assert_eq!(sample.seven_day.unwrap().used_percent, 28.0);
}

#[test]
fn transport_drift_crlf_and_single_trailing_newline_still_parse() {
    let id = Uuid::new_v4();
    let events = frames(id);

    let crlf = events
        .iter()
        .map(Value::to_string)
        .collect::<Vec<_>>()
        .join("\r\n")
        + "\r\n";
    let sample = observation(&crlf, id, received()).unwrap();
    assert_eq!(sample.five_hour.unwrap().used_percent, 19.0);

    let trailing = stdout_of(&events) + "\n";
    assert!(observation(&trailing, id, received()).is_ok());

    // A blank line is an extra frame and fails closed.
    let blank = stdout_of(&events) + "\n\n";
    assert_eq!(
        observation(&blank, id, received()).unwrap_err(),
        Failure::Unavailable
    );
}

#[test]
fn frame_shape_drift_fails_closed() {
    let id = Uuid::new_v4();
    let events = frames(id);
    let system = events[0].to_string();
    let event = events[1].to_string();

    // Missing frames.
    assert_eq!(
        observation("", id, received()).unwrap_err(),
        Failure::Unavailable
    );
    assert_eq!(
        observation(&system, id, received()).unwrap_err(),
        Failure::Unavailable
    );
    // Extra frame.
    let extra = format!("{}\n{}\n{}", system, event, json!({"type": "assistant"}));
    assert_eq!(
        observation(&extra, id, received()).unwrap_err(),
        Failure::Unavailable
    );
    // Non-JSON lines in either position.
    assert_eq!(
        observation(&format!("not json\n{}", event), id, received()).unwrap_err(),
        Failure::Unavailable
    );
    assert_eq!(
        observation(&format!("{}\nnot json", system), id, received()).unwrap_err(),
        Failure::Unavailable
    );
    // Valid JSON of the wrong kind in either frame position.
    assert_eq!(
        observation(&format!("{}\n{}", json!([1, 2]), event), id, received()).unwrap_err(),
        Failure::Unavailable
    );
    assert_eq!(
        observation(&format!("{}\n{}", system, json!("text")), id, received()).unwrap_err(),
        Failure::Unavailable
    );
    // Drifted frame type tags and session marks.
    let mut wrong_system = events.clone();
    wrong_system[0]["type"] = json!("assistant");
    assert_eq!(parse(&wrong_system, id).unwrap_err(), Failure::Unavailable);

    let mut no_session = events.clone();
    no_session[0]["session_id"] = json!(42);
    assert_eq!(parse(&no_session, id).unwrap_err(), Failure::Unavailable);

    let mut wrong_event = events.clone();
    wrong_event[1]["type"] = json!("control_request");
    assert_eq!(parse(&wrong_event, id).unwrap_err(), Failure::Unavailable);
}

#[test]
fn correlation_and_envelope_drift_fail_closed() {
    let id = Uuid::new_v4();
    let events = frames(id);

    // A response correlated to a different request is never accepted.
    assert_eq!(
        parse(&events, Uuid::new_v4()).unwrap_err(),
        Failure::Unavailable
    );

    let mut wrong_id = events.clone();
    wrong_id[1]["response"]["request_id"] = json!(12345);
    assert_eq!(parse(&wrong_id, id).unwrap_err(), Failure::Unavailable);

    let mut error_subtype = events.clone();
    error_subtype[1]["response"]["subtype"] = json!("error");
    assert_eq!(
        parse(&error_subtype, id).unwrap_err(),
        Failure::Unavailable
    );

    // Any error member, even an explicit null, fails closed.
    let mut with_error = events.clone();
    with_error[1]["response"]["error"] = Value::Null;
    assert_eq!(parse(&with_error, id).unwrap_err(), Failure::Unavailable);

    let mut no_response = events.clone();
    no_response[1]["response"] = Value::Null;
    assert_eq!(parse(&no_response, id).unwrap_err(), Failure::Unavailable);
}

#[test]
fn route_and_subscription_drift_fail_closed() {
    let id = Uuid::new_v4();
    let events = frames(id);

    for (field, value) in [
        ("apiProvider", json!("bedrock")),
        ("apiProvider", json!("vertex")),
        ("apiProvider", json!(1)),
        ("apiKeySource", json!("user")),
        ("apiKeySource", json!("environment")),
        ("apiKeySource", Value::Null),
    ] {
        let mut drifted = events.clone();
        drifted[0][field] = value;
        assert_eq!(
            parse(&drifted, id).unwrap_err(),
            Failure::UnsupportedRoute,
            "route field {field} must fail closed"
        );
    }

    for plan in ["free", "PRO", "team ", ""] {
        let mut drifted = events.clone();
        body(&mut drifted)["subscription_type"] = json!(plan);
        assert_eq!(
            parse(&drifted, id).unwrap_err(),
            Failure::UnsupportedRoute,
            "plan {plan:?} must fail closed"
        );
    }
    let mut missing_plan = events.clone();
    body(&mut missing_plan)["subscription_type"] = Value::Null;
    assert_eq!(
        parse(&missing_plan, id).unwrap_err(),
        Failure::UnsupportedRoute
    );
    let mut numeric_plan = events.clone();
    body(&mut numeric_plan)["subscription_type"] = json!(3);
    assert_eq!(
        parse(&numeric_plan, id).unwrap_err(),
        Failure::UnsupportedRoute
    );

    // Every subscribed plan the parser knows still reads.
    for plan in ["pro", "max", "team", "enterprise"] {
        let mut accepted = events.clone();
        body(&mut accepted)["subscription_type"] = json!(plan);
        assert!(parse(&accepted, id).is_ok(), "plan {plan} must be accepted");
    }
}

#[test]
fn passive_session_marks_are_enforced() {
    let id = Uuid::new_v4();
    let events = frames(id);

    // A control-only read must never carry model usage: any turn content
    // invalidates the whole observation.
    let mut usage = events.clone();
    body(&mut usage)["session"]["model_usage"] = json!({"fixture-model": {"input_tokens": 1}});
    assert_eq!(parse(&usage, id).unwrap_err(), Failure::Unavailable);

    let mut usage_array = events.clone();
    body(&mut usage_array)["session"]["model_usage"] = json!([]);
    assert_eq!(
        parse(&usage_array, id).unwrap_err(),
        Failure::Unavailable
    );

    let mut no_session = events.clone();
    body(&mut no_session)["session"] = Value::Null;
    assert_eq!(parse(&no_session, id).unwrap_err(), Failure::Unavailable);

    // Limits must be explicitly flagged available; drifted types fail closed.
    for available in [json!(false), json!("true"), json!(1), Value::Null] {
        let mut drifted = events.clone();
        body(&mut drifted)["rate_limits_available"] = available;
        assert_eq!(parse(&drifted, id).unwrap_err(), Failure::Unavailable);
    }
}

#[test]
fn window_field_drift_invalidates_only_its_own_window() {
    let id = Uuid::new_v4();
    let events = frames(id);

    for (field, value) in [
        ("utilization", json!("19")),
        ("utilization", json!(-0.5)),
        ("utilization", json!(100.5)),
        ("utilization", Value::Null),
        ("resets_at", json!(1764028800)),
        ("resets_at", json!("not-a-date")),
        ("resets_at", Value::Null),
    ] {
        let mut drifted = events.clone();
        body(&mut drifted)["rate_limits"]["five_hour"][field] = value;
        let sample = parse(&drifted, id).unwrap();
        assert!(
            sample.five_hour.is_none(),
            "five_hour.{field} drift must drop only that window"
        );
        assert_eq!(sample.seven_day.unwrap().used_percent, 28.0);
    }

    let mut no_utilization = events.clone();
    let _ = body(&mut no_utilization)["rate_limits"]["five_hour"]
        .as_object_mut()
        .unwrap()
        .remove("utilization");
    let sample = parse(&no_utilization, id).unwrap();
    assert!(sample.five_hour.is_none());
    assert!(sample.seven_day.is_some());

    // When both windows drift, the observation itself is unavailable.
    let mut both = events.clone();
    body(&mut both)["rate_limits"]["five_hour"]["utilization"] = json!("19");
    body(&mut both)["rate_limits"]["seven_day"]["resets_at"] = json!("2020-01-01T00:00:00Z");
    assert_eq!(parse(&both, id).unwrap_err(), Failure::Unavailable);

    // A missing rate_limits object fails closed as well.
    let mut no_limits = events.clone();
    body(&mut no_limits)["rate_limits"] = Value::Null;
    assert_eq!(parse(&no_limits, id).unwrap_err(), Failure::Unavailable);
}

#[test]
fn window_boundaries_are_pinned() {
    let id = Uuid::new_v4();
    let events = frames(id);
    let received_at = received().timestamp();

    // Utilization bounds are inclusive at 0 and 100.
    for (utilization, expected) in [
        (json!(0), true),
        (json!(100), true),
        (json!(-1), false),
        (json!(101), false),
    ] {
        let mut drifted = events.clone();
        body(&mut drifted)["rate_limits"]["five_hour"]["utilization"] = utilization;
        let sample = parse(&drifted, id).unwrap();
        assert_eq!(sample.five_hour.is_some(), expected);
    }

    // The reset must be strictly in the future.
    let mut at_received = events.clone();
    body(&mut at_received)["rate_limits"]["five_hour"]["resets_at"] = json!(stamp(received_at));
    assert!(parse(&at_received, id).unwrap().five_hour.is_none());

    let mut before_received = events.clone();
    body(&mut before_received)["rate_limits"]["five_hour"]["resets_at"] =
        json!(stamp(received_at - 1));
    assert!(parse(&before_received, id).unwrap().five_hour.is_none());

    // The five-hour horizon is exactly six hours; one second more drops it.
    let mut edge = events.clone();
    body(&mut edge)["rate_limits"]["five_hour"]["resets_at"] =
        json!(stamp(received_at + 6 * 3600));
    assert!(parse(&edge, id).unwrap().five_hour.is_some());

    let mut beyond = events.clone();
    body(&mut beyond)["rate_limits"]["five_hour"]["resets_at"] =
        json!(stamp(received_at + 6 * 3600 + 1));
    assert!(parse(&beyond, id).unwrap().five_hour.is_none());

    // The seven-day horizon is exactly eight days.
    let mut week_edge = events.clone();
    body(&mut week_edge)["rate_limits"]["seven_day"]["resets_at"] =
        json!(stamp(received_at + 8 * 86400));
    assert!(parse(&week_edge, id).unwrap().seven_day.is_some());

    let mut week_beyond = events.clone();
    body(&mut week_beyond)["rate_limits"]["seven_day"]["resets_at"] =
        json!(stamp(received_at + 8 * 86400 + 1));
    assert!(parse(&week_beyond, id).unwrap().seven_day.is_none());
}

#[test]
fn control_request_frame_is_fixed_and_prompt_free() {
    let id = Uuid::new_v4();
    let input = request(id);
    assert_eq!(input.lines().count(), 1);
    assert!(input.ends_with('\n'));

    let value: Value = serde_json::from_str(input.trim_end()).unwrap();
    // Exact shape: one control frame, no prompt, no caller-controlled member.
    assert_eq!(
        value,
        json!({
            "type": "control_request",
            "request_id": id.to_string(),
            "request": {"subtype": "get_usage", "skip_behaviors": true}
        })
    );
    assert_eq!(value.as_object().unwrap().len(), 3);
    assert_eq!(value["request"].as_object().unwrap().len(), 2);
    assert!(value.get("prompt").is_none());
    assert!(value["request"].get("prompt").is_none());
}

#[test]
fn attempt_gate_never_starts_a_second_read() {
    let ran = AtomicBool::new(false);

    // While another read holds the gate, the read closure never runs.
    let busy_state: Mutex<Option<Instant>> = Mutex::new(None);
    {
        let _held = busy_state.lock().unwrap();
        let result = attempt(&busy_state, || {
            ran.store(true, Ordering::SeqCst);
            Err(Failure::Unavailable)
        });
        assert_eq!(result.unwrap_err(), Failure::Busy);
        assert!(!ran.load(Ordering::SeqCst));
    }

    // A completed read starts a cooldown; an immediate retry never runs.
    let id = Uuid::new_v4();
    let events = frames(id);
    let ok_state: Mutex<Option<Instant>> = Mutex::new(None);
    ran.store(false, Ordering::SeqCst);
    let first = attempt(&ok_state, || {
        ran.store(true, Ordering::SeqCst);
        parse(&events, id)
    });
    assert!(first.is_ok());
    assert!(ran.load(Ordering::SeqCst));

    ran.store(false, Ordering::SeqCst);
    let second = attempt(&ok_state, || {
        ran.store(true, Ordering::SeqCst);
        parse(&events, id)
    });
    assert_eq!(second.unwrap_err(), Failure::Cooldown);
    assert!(!ran.load(Ordering::SeqCst));

    // A failed read also backs off instead of retrying immediately.
    let fail_state: Mutex<Option<Instant>> = Mutex::new(None);
    ran.store(false, Ordering::SeqCst);
    let failed = attempt(&fail_state, || {
        ran.store(true, Ordering::SeqCst);
        Err(Failure::Unavailable)
    });
    assert_eq!(failed.unwrap_err(), Failure::Unavailable);
    assert!(ran.load(Ordering::SeqCst));

    ran.store(false, Ordering::SeqCst);
    let retry = attempt(&fail_state, || {
        ran.store(true, Ordering::SeqCst);
        Err(Failure::Unavailable)
    });
    assert_eq!(retry.unwrap_err(), Failure::Cooldown);
    assert!(!ran.load(Ordering::SeqCst));
}

#[test]
fn poisoned_attempt_gate_fails_closed() {
    let state: Mutex<Option<Instant>> = Mutex::new(None);
    // Deliberately panic while holding the gate; the panic message on stderr
    // is expected and the test still passes.
    let poisoned = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let _guard = state.lock().unwrap();
        panic!("poison the attempt gate on purpose");
    }));
    assert!(poisoned.is_err());

    let ran = AtomicBool::new(false);
    let result = attempt(&state, || {
        ran.store(true, Ordering::SeqCst);
        Err(Failure::Unavailable)
    });
    assert_eq!(result.unwrap_err(), Failure::Unavailable);
    assert!(!ran.load(Ordering::SeqCst));
}

#[test]
fn ipc_shapes_match_the_webview_contract() {
    // Failure names are the exact strings the dashboard maps to messages.
    for (failure, name) in [
        (Failure::Busy, "busy"),
        (Failure::Cooldown, "cooldown"),
        (Failure::UnsupportedCli, "unsupportedCli"),
        (Failure::UnsupportedRoute, "unsupportedRoute"),
        (Failure::Unavailable, "unavailable"),
    ] {
        assert_eq!(serde_json::to_value(&failure).unwrap(), json!(name));
    }

    // Observation and window keys are camelCase with null-able windows,
    // exactly as the webview interfaces declare; no extra keys appear.
    let id = Uuid::new_v4();
    let events = frames(id);
    let sample = parse(&events, id).unwrap();
    let value = serde_json::to_value(&sample).unwrap();
    assert_eq!(
        value,
        json!({
            "receivedAt": received().timestamp(),
            "fiveHour": {
                "usedPercent": 19.0,
                "resetsAt": FIVE_HOUR_RESET.parse::<DateTime<Utc>>().unwrap().timestamp()
            },
            "sevenDay": {
                "usedPercent": 28.0,
                "resetsAt": SEVEN_DAY_RESET.parse::<DateTime<Utc>>().unwrap().timestamp()
            }
        })
    );
    assert_eq!(value.as_object().unwrap().len(), 3);

    // A dropped window serializes as null, not as a missing key.
    let mut drifted = events.clone();
    body(&mut drifted)["rate_limits"]["five_hour"]["utilization"] = json!("19");
    let sample = parse(&drifted, id).unwrap();
    let value = serde_json::to_value(&sample).unwrap();
    assert_eq!(value["fiveHour"], Value::Null);
    assert!(value["sevenDay"].is_object());
    assert_eq!(value.as_object().unwrap().len(), 3);
    assert_eq!(value["sevenDay"].as_object().unwrap().len(), 2);
}
