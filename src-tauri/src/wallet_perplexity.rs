//! Passive binary balance status for Perplexity API.
//!
//! Perplexity does not expose a public REST endpoint for querying remaining
//! prepaid credits. Instead, calls succeed (2xx) while credits are available
//! and fail with HTTP 402 Payment Required once credits run out.
//!
//! To stay faithful to LimitScope's no-scraping, no-polling-spend policy,
//! this module never sends network requests and never burns inference credits.
//! Instead, it passively reads a tiny local status file written by the user's
//! Perplexity MCP observer (`%APPDATA%\com.ratelimits.desktop\perplexity-status-v1.json`)
//! carrying only:
//!
//!     {
//!       "version": 1,
//!       "status": "positive_balance" | "payment_required",
//!       "observedAt": "2026-12-22T14:55:00.000Z",
//!       "keyTail": "a94c",
//!       "credentialBinding": "key:sha256:..."
//!     }
//!
//! No prompts, no responses, and no API key material are ever stored in the
//! status file. When a local Perplexity API key is discoverable (env var or
//! `~/.gemini/config/mcp_config.json`), the observation's `credentialBinding`
//! must match the current key (fail closed on key rotation).

use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use chrono::DateTime;
use serde_json::Value;

use crate::claude_statusline;
use crate::opencode_go;
use crate::provider_error::ProviderError;
use crate::wallet::{self, WalletBalance, WalletBalanceStatus};

pub const STATUS_FILE_NAME: &str = "perplexity-status-v1.json";
const SCHEMA_VERSION: u64 = 1;
const MAX_STATUS_BYTES: u64 = 16 * 1024;
const MAX_CONFIG_BYTES: u64 = 256 * 1024;

// Manual Debug impl so the API key can never reach logs.
struct PerplexityKey(String);

impl std::fmt::Debug for PerplexityKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("PerplexityKey").field(&"<redacted>").finish()
    }
}

fn status_file_path() -> Option<PathBuf> {
    claude_statusline::data_dir().map(|dir| dir.join(STATUS_FILE_NAME))
}

fn mcp_config_path() -> Option<PathBuf> {
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)?;
    Some(home.join(".gemini").join("config").join("mcp_config.json"))
}

fn read_bounded(path: &Path, max_bytes: u64) -> Result<Vec<u8>, std::io::Error> {
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(max_bytes + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "file exceeds size bound",
        ));
    }
    Ok(bytes)
}

fn parse_mcp_config_key(bytes: &[u8]) -> Option<PerplexityKey> {
    let parsed: Value = serde_json::from_slice(bytes).ok()?;
    let raw = parsed
        .get("mcpServers")?
        .get("perplexity")?
        .get("env")?
        .get("PERPLEXITY_API_KEY")?
        .as_str()?
        .trim();
    if raw.is_empty() {
        return None;
    }
    Some(PerplexityKey(raw.to_string()))
}

fn resolve_active_key() -> Option<PerplexityKey> {
    if let Ok(raw) = std::env::var("PERPLEXITY_API_KEY") {
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return Some(PerplexityKey(trimmed.to_string()));
        }
    }
    let config_path = mcp_config_path()?;
    let bytes = read_bounded(&config_path, MAX_CONFIG_BYTES).ok()?;
    parse_mcp_config_key(&bytes)
}

/// Deterministic, secret-free binding for the currently configured Perplexity
/// credential, used by the runtime to evict observations on key rotation.
pub fn current_credential_binding() -> Option<String> {
    resolve_active_key().map(|key| wallet::credential_fingerprint(&key.0))
}

fn parse_status_value(raw: &str) -> Option<WalletBalanceStatus> {
    match raw.trim() {
        "positive_balance" => Some(WalletBalanceStatus::PositiveBalance),
        "payment_required" => Some(WalletBalanceStatus::PaymentRequired),
        _ => None,
    }
}

fn status_unobserved() -> ProviderError {
    ProviderError::new(
        "credential_missing",
        "No Perplexity API activity observed yet.",
    )
}

fn status_unreadable() -> ProviderError {
    ProviderError::new(
        "auth_unreadable",
        "The local Perplexity status observation could not be parsed.",
    )
}

fn parse_status_observation(
    bytes: &[u8],
    active_key: &PerplexityKey,
) -> Result<WalletBalance, ProviderError> {
    let parsed: Value = serde_json::from_slice(bytes).map_err(|_| status_unreadable())?;
    if parsed.get("version").and_then(Value::as_u64) != Some(SCHEMA_VERSION) {
        return Err(status_unreadable());
    }
    let status = parsed
        .get("status")
        .and_then(Value::as_str)
        .and_then(parse_status_value)
        .ok_or_else(status_unreadable)?;
    let observed_at_raw = parsed
        .get("observedAt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(status_unreadable)?;
    DateTime::parse_from_rfc3339(observed_at_raw).map_err(|_| status_unreadable())?;

    let current_binding = wallet::credential_fingerprint(&active_key.0);
    let file_binding = parsed
        .get("credentialBinding")
        .and_then(Value::as_str)
        .map(str::trim);
    if !wallet::credential_bindings_match(file_binding, Some(&current_binding)) {
        return Err(status_unobserved());
    }

    let identity = opencode_go::key_tail(&active_key.0).map(|tail| format!("key:{tail}"));
    Ok(WalletBalance {
        balances: Vec::new(),
        available: Some(status == WalletBalanceStatus::PositiveBalance),
        balance_status: Some(status),
        observed_at: Some(observed_at_raw.to_string()),
        identity,
        credential_binding: Some(current_binding),
    })
}

fn read_status_from(path: &Path, active_key: &PerplexityKey) -> Result<WalletBalance, ProviderError> {
    let bytes = match read_bounded(path, MAX_STATUS_BYTES) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Err(status_unobserved());
        }
        Err(_) => return Err(status_unreadable()),
    };
    parse_status_observation(&bytes, active_key)
}

/// Passive read of the local Perplexity binary status observation.
/// Never sends network requests and never modifies local files.
pub fn get_perplexity_status() -> Result<WalletBalance, ProviderError> {
    let key = resolve_active_key().ok_or_else(status_unobserved)?;
    let path = status_file_path().ok_or_else(status_unobserved)?;
    read_status_from(&path, &key)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_key(raw: &str) -> PerplexityKey {
        PerplexityKey(raw.to_string())
    }

    fn status_json(status: &str, observed_at: &str, key_raw: &str) -> Vec<u8> {
        let binding = wallet::credential_fingerprint(key_raw);
        let tail = opencode_go::key_tail(key_raw).unwrap_or_default();
        serde_json::json!({
            "version": 1,
            "status": status,
            "observedAt": observed_at,
            "keyTail": tail,
            "credentialBinding": binding,
        })
        .to_string()
        .into_bytes()
    }

    #[test]
    fn parses_positive_balance_observation() {
        let raw = "pplx-test-key-value-a94c";
        let key = test_key(raw);
        let body = status_json("positive_balance", "2026-12-22T14:55:00.000Z", raw);
        let result = parse_status_observation(&body, &key).expect("valid positive status");
        assert!(result.balances.is_empty());
        assert_eq!(result.available, Some(true));
        assert_eq!(
            result.balance_status,
            Some(WalletBalanceStatus::PositiveBalance)
        );
        assert_eq!(
            result.observed_at.as_deref(),
            Some("2026-12-22T14:55:00.000Z")
        );
        assert_eq!(result.identity.as_deref(), Some("key:a94c"));
        assert_eq!(
            result.credential_binding.as_deref(),
            Some(wallet::credential_fingerprint(raw).as_str())
        );
    }

    #[test]
    fn parses_payment_required_observation() {
        let raw = "pplx-test-key-value-a94c";
        let key = test_key(raw);
        let body = status_json("payment_required", "2026-12-22T14:58:00.000Z", raw);
        let result = parse_status_observation(&body, &key).expect("valid 402 status");
        assert!(result.balances.is_empty());
        assert_eq!(result.available, Some(false));
        assert_eq!(
            result.balance_status,
            Some(WalletBalanceStatus::PaymentRequired)
        );
        assert_eq!(
            result.observed_at.as_deref(),
            Some("2026-12-22T14:58:00.000Z")
        );
    }

    #[test]
    fn rejects_mismatched_credential_binding() {
        let key_a = "pplx-first-key-value-1111";
        let key_b = test_key("pplx-second-key-value-2222");
        let body = status_json("positive_balance", "2026-12-22T14:55:00.000Z", key_a);
        let err = parse_status_observation(&body, &key_b).expect_err("must fail closed");
        assert_eq!(err.code, "credential_missing");
    }

    #[test]
    fn rejects_unknown_status_and_bad_timestamp_and_wrong_version() {
        let raw = "pplx-test-key-value-a94c";
        let key = test_key(raw);
        let binding = wallet::credential_fingerprint(raw);
        for bad in [
            serde_json::json!({
                "version": 2,
                "status": "positive_balance",
                "observedAt": "2026-12-22T14:55:00.000Z",
                "credentialBinding": binding,
            }),
            serde_json::json!({
                "version": 1,
                "status": "unknown_state",
                "observedAt": "2026-12-22T14:55:00.000Z",
                "credentialBinding": binding,
            }),
            serde_json::json!({
                "version": 1,
                "status": "positive_balance",
                "observedAt": "not-a-timestamp",
                "credentialBinding": binding,
            }),
        ] {
            let err = parse_status_observation(bad.to_string().as_bytes(), &key)
                .expect_err("must reject invalid schema");
            assert_eq!(err.code, "auth_unreadable");
        }
    }

    #[test]
    fn resolves_key_from_mcp_config_json() {
        let cfg = serde_json::json!({
            "mcpServers": {
                "perplexity": {
                    "command": "node",
                    "env": { "PERPLEXITY_API_KEY": "pplx-from-mcp-config-7788" }
                }
            }
        });
        let key = parse_mcp_config_key(cfg.to_string().as_bytes()).expect("key parsed");
        assert_eq!(key.0, "pplx-from-mcp-config-7788");
        assert!(!format!("{key:?}").contains("7788"));
    }

    #[test]
    fn missing_status_file_reports_unobserved() {
        let path = std::env::temp_dir().join(format!(
            "limitscope-perplexity-missing-{}.json",
            uuid::Uuid::new_v4()
        ));
        let err = read_status_from(&path, &test_key("pplx-test-key-value-a94c"))
            .expect_err("missing file");
        assert_eq!(err.code, "credential_missing");
    }
}
