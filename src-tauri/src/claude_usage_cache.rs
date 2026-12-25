//! Typed read of the single `cachedUsageUtilization` key of the user's
//! `.claude.json`.
//!
//! Claude Code refreshes this key every few minutes while any of its
//! processes is active. It carries the true server fetch time
//! (`fetchedAtMs`) and the two subscription windows, so LimitScope can
//! observe quota movement without starting a Claude Code session of its
//! own. The owner approved reading exactly this one key on 2026-12-25.
//!
//! Everything else in the file — account identifiers, project history,
//! session metadata, costs, model names — is skipped by serde's default
//! ignored-any behaviour and is never stored, logged, or reachable from an
//! error or `Debug` output. The structs below deliberately derive no
//! `Debug` and carry no `Display`; the only values that leave this module
//! are the validated percentages, reset stamps and fetch time.
//!
//! The file is read with a hard size bound and re-validated on every read.
//! A file replaced mid-read, a missing key, a malformed document or a
//! changed shape each yield `None` (no reading); the previous reading is
//! kept by the caller and the next tick retries. `.credentials.json` is
//! never opened. When `CLAUDE_CONFIG_DIR` or any other route override is
//! present the whole server lane is disabled (the same rule as
//! `claude_native_windows::has_route_override`).

use std::path::{Path, PathBuf};

/// Hard bound on the bytes read from `.claude.json`. The real file is a
/// few hundred KiB at most; 8 MiB leaves ample headroom while bounding
/// memory. An oversized file is not ours to parse.
pub(crate) const MAX_CACHE_BYTES: u64 = 8 * 1024 * 1024;

/// Tolerated clock skew for the stored fetch time (same value as
/// `claude_statusline::CLOCK_SKEW_S`).
pub(crate) const CLOCK_SKEW_S: i64 = 300;

/// A five-hour window cannot reset more than five hours out; one hour of
/// slack tolerates server-side rounding. The weekly window gets a day.
/// Same horizons as `claude_native.rs` and `claude_statusline.rs`.
const FIVE_HOUR_HORIZON_S: i64 = 6 * 3600;
const SEVEN_DAY_HORIZON_S: i64 = 8 * 86_400;

/// One validated window from the cache key. `resets_at` is `None` when
/// Claude Code reports a zero-utilization window with no reset stamp: the
/// real "not started" state, never a reset and never an alert.
#[derive(Clone, Copy, PartialEq)]
pub(crate) struct CacheWindow {
    pub used_percent: f64,
    /// Unix epoch seconds; `None` for the not-started zero window.
    pub resets_at: Option<i64>,
}

/// The validated content of the one approved key.
#[derive(Clone, Copy, PartialEq)]
pub(crate) struct CacheReading {
    /// True server fetch time, Unix epoch milliseconds.
    pub fetched_at_ms: i64,
    pub five_hour: Option<CacheWindow>,
    pub seven_day: Option<CacheWindow>,
}

// ---------- parsing (PR17: typed root, nothing else materialized) ----------
//
// The document is deserialized into a typed root struct that carries ONLY
// the approved key. Every sibling key is skipped by serde's ignored-any
// behaviour without being materialized. Within the key, each window is
// held as a `serde_json::Value` so one malformed window never costs the
// other; only the two approved fields are extracted from each. The byte
// buffer is zeroed immediately after parsing. The output types derive no
// `Debug`, `Display` or `Serialize`.

use serde::Deserialize;

/// The typed root: only `cachedUsageUtilization` is ever deserialized.
/// Every other key in `.claude.json` is skipped without being materialized.
#[derive(Deserialize)]
struct CacheFile {
    #[serde(rename = "cachedUsageUtilization")]
    cached: Option<CachedUsage>,
}

#[derive(Deserialize)]
struct CachedUsage {
    #[serde(rename = "fetchedAtMs")]
    fetched_at_ms: Option<i64>,
    utilization: Option<CachedUtilization>,
}

/// Within the approved key, windows are held as `Value` so one malformed
/// window never costs the other. Only `utilization` and `resets_at` are
/// ever extracted.
#[derive(Deserialize)]
struct CachedUtilization {
    five_hour: Option<serde_json::Value>,
    seven_day: Option<serde_json::Value>,
}

/// Extracts one window from its raw JSON value. Every field other than
/// `utilization` and `resets_at` is ignored. A missing, null or wrongly
/// typed field yields `None` for this window only.
fn extract_window(value: Option<&serde_json::Value>, horizon_s: i64, now_s: i64) -> Option<CacheWindow> {
    let object = value?.as_object()?;
    let percent = object.get("utilization")?.as_f64()?;
    if !percent.is_finite() || !(0.0..=100.0).contains(&percent) {
        return None;
    }
    match object.get("resets_at") {
        None | Some(serde_json::Value::Null) => {
            (percent == 0.0).then_some(CacheWindow {
                used_percent: 0.0,
                resets_at: None,
            })
        }
        Some(stamp) => {
            let resets_at = chrono::DateTime::parse_from_rfc3339(stamp.as_str()?)
                .ok()?
                .timestamp();
            if resets_at <= now_s || resets_at > now_s + horizon_s {
                return None;
            }
            Some(CacheWindow {
                used_percent: percent,
                resets_at: Some(resets_at),
            })
        }
    }
}

/// Parses and validates the one approved key from the raw file bytes.
/// Returns `None` for a missing key, a malformed document, an oversized
/// input, or a changed shape. No part of the raw content is retained.
pub(crate) fn parse_cache(bytes: &[u8], now_s: i64) -> Option<CacheReading> {
    if bytes.len() as u64 > MAX_CACHE_BYTES {
        return None;
    }
    let mut owned = bytes.to_vec();
    let result = parse_cache_inner(&owned, now_s);
    // PR17: zero the byte buffer right after parsing.
    owned.iter_mut().for_each(|b| *b = 0);
    result
}

fn parse_cache_inner(bytes: &[u8], now_s: i64) -> Option<CacheReading> {
    let file: CacheFile = serde_json::from_slice(bytes).ok()?;
    let cached = file.cached?;
    let fetched_at_ms = cached.fetched_at_ms?;
    let fetched_at_s = fetched_at_ms / 1000;
    if fetched_at_s <= 0 || fetched_at_s > now_s + CLOCK_SKEW_S {
        return None;
    }
    let utilization = cached.utilization?;
    let five_hour = extract_window(utilization.five_hour.as_ref(), FIVE_HOUR_HORIZON_S, now_s);
    let seven_day = extract_window(utilization.seven_day.as_ref(), SEVEN_DAY_HORIZON_S, now_s);
    if five_hour.is_none() && seven_day.is_none() {
        return None;
    }
    Some(CacheReading {
        fetched_at_ms,
        five_hour,
        seven_day,
    })
}

// ---------- file location ----------

/// True when any route override is present. Same rule as
/// `claude_native_windows::has_route_override`: the server lane is disabled
/// whenever the environment redirects Claude Code's config, auth or
/// entrypoint, because the cache file then does not describe the account
/// the user actually uses.
pub(crate) fn has_route_override() -> bool {
    std::env::vars_os().any(|(key, _)| {
        let name = key.to_string_lossy().to_ascii_uppercase();
        name.starts_with("ANTHROPIC_")
            || name.starts_with("CLAUDE_CODE_USE_")
            || name.starts_with("CLAUDE_CODE_OAUTH_")
            || matches!(
                name.as_str(),
                "CLAUDE_CONFIG_DIR" | "CLAUDE_CODE_ENTRYPOINT" | "CLAUDE_CODE_CUSTOM_OAUTH_URL"
            )
    })
}

/// The user's home `.claude.json`, and nothing else. `None` when the home
/// directory cannot be resolved or a route override is present (the server
/// lane is disabled then). `.credentials.json` is never opened.
pub(crate) fn cache_path() -> Option<PathBuf> {
    if has_route_override() {
        return None;
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))?;
    let home = PathBuf::from(home);
    if !home.is_absolute() {
        return None;
    }
    Some(home.join(".claude.json"))
}

/// Reads and validates the cache key from `path`. A file replaced
/// mid-read, a missing file, a malformed document or a changed shape each
/// yield `None`; the caller keeps the previous reading and retries on the
/// next tick. The read is bounded and the buffer is zeroed after parsing
/// (PR17).
pub(crate) fn read_cache(path: &Path, now_s: i64) -> Option<CacheReading> {
    let file = std::fs::File::open(path).ok()?;
    let mut bytes = Vec::new();
    use std::io::Read;
    if file
        .take(MAX_CACHE_BYTES + 1)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.len() as u64 > MAX_CACHE_BYTES
    {
        bytes.iter_mut().for_each(|b| *b = 0);
        return None;
    }
    let result = parse_cache_inner(&bytes, now_s);
    // PR17: zero the byte buffer right after parsing.
    bytes.iter_mut().for_each(|b| *b = 0);
    result
}

/// Metadata-only comparison input: the tuple the live lane compares every
/// tick to decide whether a re-read is due. No content is read for this.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct FileStamp {
    pub modified_ms: i64,
    pub size: u64,
}

/// Reads only the metadata (mtime, size) of one file. `None` when the file
/// is missing or its metadata cannot be read.
pub(crate) fn file_stamp(path: &Path) -> Option<FileStamp> {
    let meta = std::fs::metadata(path).ok()?;
    let modified_ms = meta
        .modified()
        .ok()?
        .duration_since(std::time::UNIX_EPOCH)
        .ok()?
        .as_millis() as i64;
    Some(FileStamp {
        modified_ms,
        size: meta.len(),
    })
}

#[cfg(test)]
#[path = "claude_usage_cache_tests.rs"]
mod tests;
