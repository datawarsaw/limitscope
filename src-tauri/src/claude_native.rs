use chrono::{DateTime, Utc};
use serde::Serialize;
use serde_json::{json, Value};
use uuid::Uuid;

pub(crate) fn request(id: Uuid) -> String {
    format!(
        "{}\n",
        json!({"type":"control_request","request_id":id.to_string(),"request":{"subtype":"get_usage","skip_behaviors":true}})
    )
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Window {
    used_percent: f64,
    resets_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Observation {
    received_at: i64,
    five_hour: Option<Window>,
    seven_day: Option<Window>,
}

fn window(value: &Value, received: i64, horizon: i64) -> Option<Window> {
    let used_percent = value.get("utilization")?.as_f64()?;
    let stamp = value.get("resets_at")?.as_str()?;
    let resets_at = DateTime::parse_from_rfc3339(stamp).ok()?.timestamp();
    if !(0.0..=100.0).contains(&used_percent)
        || resets_at <= received
        || resets_at - received > horizon
    {
        return None;
    }
    Some(Window {
        used_percent,
        resets_at,
    })
}

pub(crate) fn observation(stdout: &str, id: Uuid, received: DateTime<Utc>) -> Option<Observation> {
    let request_id = id.to_string();
    let mut initialized = false;
    let mut result = None;
    for line in stdout.lines() {
        let event: Value = serde_json::from_str(line).ok()?;
        match event.get("type")?.as_str()? {
            "system" if !initialized && result.is_none() => {
                if event.get("subtype")? != "init"
                    || event.get("claude_code_version")? != "2.1.330"
                    || event.get("apiKeySource")? != "none"
                    || event
                        .get("apiProvider")
                        .is_some_and(|provider| provider != "firstParty")
                {
                    return None;
                }
                initialized = true;
                continue;
            }
            "control_response" if initialized && result.is_none() => (),
            _ => return None,
        }
        let response = event.get("response")?;
        if response.get("request_id")?.as_str()? != request_id
            || response.get("subtype")? != "success"
            || response.get("error").is_some()
        {
            return None;
        }
        let body = response.get("response")?;
        if !body.get("rate_limits_available")?.as_bool()?
            || !matches!(
                body.get("subscription_type")?.as_str()?,
                "pro" | "max" | "team" | "enterprise"
            )
        {
            return None;
        }
        let limits = body.get("rate_limits")?;
        let received_at = received.timestamp();
        let five_hour = limits
            .get("five_hour")
            .and_then(|value| window(value, received_at, 5 * 3600));
        let seven_day = limits
            .get("seven_day")
            .and_then(|value| window(value, received_at, 7 * 86400));
        if five_hour.is_none() && seven_day.is_none() {
            return None;
        }
        result = Some(Observation {
            received_at,
            five_hour,
            seven_day,
        });
    }
    result
}
use std::{
    sync::{Mutex, TryLockError},
    time::{Duration, Instant},
};

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Failure {
    Busy,
    Cooldown,
    UnsupportedCli,
    UnsupportedRoute,
    Unavailable,
}

static ATTEMPT: Mutex<Option<Instant>> = Mutex::new(None);

pub(super) fn refresh() -> Result<Observation, Failure> {
    attempt(&ATTEMPT, read_once)
}

fn attempt(
    state: &Mutex<Option<Instant>>,
    read: impl FnOnce() -> Result<Observation, Failure>,
) -> Result<Observation, Failure> {
    let mut next = state.try_lock().map_err(|error| match error {
        TryLockError::WouldBlock => Failure::Busy,
        TryLockError::Poisoned(_) => Failure::Unavailable,
    })?;
    if next.is_some_and(|until| Instant::now() < until) {
        return Err(Failure::Cooldown);
    }
    let result = read();
    let delay = if result.is_ok() { 10 } else { 60 };
    *next = Some(Instant::now() + Duration::from_secs(delay));
    result
}

#[cfg(not(windows))]
fn read_once() -> Result<Observation, Failure> {
    Err(Failure::UnsupportedCli)
}

#[cfg(windows)]
#[path = "claude_native_windows.rs"]
mod windows;

#[cfg(windows)]
fn read_once() -> Result<Observation, Failure> {
    windows::read_once()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Minimized reproductions of the two observed replies recorded in
    // docs/claude-native-quota-handoff.md. Correlation and init use test IDs.
    fn fixture(second: bool) -> (Uuid, DateTime<Utc>, Vec<Value>) {
        let (received, five_hour, weekly) = if second {
            ("2026-11-30T06:58:41Z", json!({"utilization": 0}), 29)
        } else {
            (
                "2026-11-30T01:59:51Z",
                json!({"utilization": 19, "resets_at": "2026-11-30T05:40:00Z"}),
                28,
            )
        };
        let id = Uuid::new_v4();
        (
            id,
            received.parse().unwrap(),
            vec![
                json!({"type": "system", "subtype": "init", "apiKeySource": "none", "claude_code_version": "2.1.330"}),
                json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "success",
                        "request_id": id.to_string(),
                        "response": {
                            "subscription_type": "pro",
                            "rate_limits_available": true,
                            "rate_limits": {
                                "five_hour": five_hour,
                                "seven_day": {"utilization": weekly, "resets_at": "2026-12-01T18:00:00Z"}
                            }
                        }
                    }
                }),
            ],
        )
    }

    fn frames(events: &[Value]) -> String {
        events
            .iter()
            .map(Value::to_string)
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn observed_windows_are_independent_and_expire_at_reset() {
        let (id, received, events) = fixture(false);
        let sample = observation(&frames(&events), id, received).unwrap();
        assert_eq!(sample.five_hour.unwrap().used_percent, 19.0);
        assert_eq!(sample.seven_day.unwrap().used_percent, 28.0);

        let (id, received, events) = fixture(true);
        let sample = observation(&frames(&events), id, received).unwrap();
        assert!(sample.five_hour.is_none());
        assert_eq!(sample.seven_day.unwrap().used_percent, 29.0);
        assert!(observation(
            &frames(&events),
            id,
            "2026-12-01T18:00:00Z".parse().unwrap()
        )
        .is_none());
    }

    #[test]
    fn wrong_route_wrong_correlation_and_model_events_are_rejected() {
        let (id, received, events) = fixture(false);
        assert!(observation(&frames(&events), Uuid::new_v4(), received).is_none());
        let mut wrong_route = events.clone();
        wrong_route[0]["apiProvider"] = json!("bedrock");
        assert!(observation(&frames(&wrong_route), id, received).is_none());
        wrong_route[0] = events[0].clone();
        wrong_route[1]["response"]["response"]["subscription_type"] = Value::Null;
        assert!(observation(&frames(&wrong_route), id, received).is_none());
        let mut unexpected = events.clone();
        unexpected.push(json!({"type": "assistant"}));
        assert!(observation(&frames(&unexpected), id, received).is_none());
        unexpected[2] = events[1].clone();
        assert!(observation(&frames(&unexpected), id, received).is_none());
    }

    #[test]
    fn input_is_one_control_frame_without_a_prompt() {
        let id = Uuid::new_v4();
        let input = request(id);
        assert_eq!(input.lines().count(), 1);
        assert!(input.ends_with('\n'));
        assert_eq!(
            serde_json::from_str::<Value>(&input).unwrap(),
            json!({"type":"control_request","request_id":id.to_string(),"request":{"subtype":"get_usage","skip_behaviors":true}})
        );
    }

    #[test]
    fn busy_and_backoff_do_not_start_another_read() {
        let state = Mutex::new(None);
        let in_flight = state.lock().unwrap();
        assert!(matches!(
            attempt(&state, || unreachable!()),
            Err(Failure::Busy)
        ));
        drop(in_flight);
        assert!(matches!(
            attempt(&state, || Err(Failure::Unavailable)),
            Err(Failure::Unavailable)
        ));
        assert!(matches!(
            attempt(&state, || unreachable!()),
            Err(Failure::Cooldown)
        ));
    }
}
