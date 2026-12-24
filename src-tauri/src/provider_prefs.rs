//! Persisted per-tool monitor preferences (tool on/off switches).
//!
//! The runtime's provider gate must be known before the first collection
//! cycle, and that cycle starts before any webview attaches — so the Rust
//! side keeps its own persisted mirror of the per-tool "monitored" flags the
//! settings lane owns in the WebView (pushed on attach and on every change,
//! like the wallet lane's flags). One bounded JSON file
//! (`provider-preferences-v1.json`) in the app-data directory, written
//! temp-then-rename like the sibling stores. A corrupt or foreign-version
//! file degrades to an empty map: every registered tool then falls back to
//! its own default (off for the token-plan tools the owner tried once —
//! Qwen Token Plan, MiniMax Token Plan and Z.ai — on for everything else).
//!
//! The two OpenAI/Codex accounts are deliberately absent from this store:
//! they keep their own existing per-account monitoring switch
//! (`codex-accounts-v1.json`), and a paused account must remain visible
//! exactly as today. Only the monitor flag lives here; display order and
//! floating-bar visibility stay presentation-only in the WebView settings
//! lane.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Versioned file name, alongside the other app-data artifacts.
pub const PROVIDER_PREFS_FILE_NAME: &str = "provider-preferences-v1.json";

const SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedProviderPrefsEnvelope {
    version: u32,
    /// Provider id -> explicit monitor flag. Ids the runtime does not know
    /// are ignored at apply time; absent ids fall back to the kind's own
    /// default. Parsed as raw JSON values so one malformed entry drops on
    /// its own instead of voiding every valid sibling.
    #[serde(default)]
    monitored: HashMap<String, serde_json::Value>,
}

/// The persisted mirror of the per-tool monitor flags. Read once at runtime
/// start (before the scheduler's first cycle) and rewritten on every applied
/// change from the settings lane.
pub struct ProviderPrefsStore {
    writable: bool,
    path: PathBuf,
    monitored: Mutex<HashMap<String, bool>>,
}

impl ProviderPrefsStore {
    pub fn open(path: PathBuf) -> Self {
        let store = Self {
            writable: crate::durable_file::prepare_json(&path, &[SCHEMA_VERSION as u64], |value| {
                let normalized = serde_json::to_value(parse_envelope(&value.to_string())).ok();
                value.get("monitored") == normalized.as_ref()
            }),
            path,
            monitored: Mutex::new(HashMap::new()),
        };
        store.load_from_disk();
        store
    }

    /// The persisted monitor flags as loaded (or last applied).
    pub fn monitored(&self) -> HashMap<String, bool> {
        self.monitored.lock().unwrap().clone()
    }

    /// Replaces the monitor map and persists it. Only the flags the caller
    /// resolved for known provider ids reach this point; a failed write keeps
    /// the in-memory state (this session gates on it) and surfaces the error,
    /// so a restart falls back to defaults rather than to a stale file
    /// silently contradicting the UI.
    pub fn set_monitored(&self, monitored: &HashMap<String, bool>) -> Result<(), std::io::Error> {
        if !self.writable { return Err(std::io::Error::other("Unsupported or unavailable provider store")); }
        let mut state = self.monitored.lock().unwrap();
        let envelope = PersistedProviderPrefsEnvelope {
            version: SCHEMA_VERSION,
            monitored: monitored.iter().map(|(id, flag)| (id.clone(), serde_json::Value::Bool(*flag))).collect(),
        };
        let json = serde_json::to_vec(&envelope)?;
        if fs::read(&self.path).ok().as_deref() != Some(json.as_slice()) {
            crate::durable_file::replace(&self.path, &json)?;
        }
        *state = monitored.clone();
        Ok(())
    }

    fn load_from_disk(&self) {
        let Ok(raw) = fs::read_to_string(&self.path) else {
            return;
        };
        let monitored = parse_envelope(&raw);
        *self.monitored.lock().unwrap() = monitored;
    }
}

/// Tolerant parse: a corrupt or foreign-version file yields an empty map —
/// the fail-open direction is the kind's own default per tool — and a
/// non-boolean entry drops instead of voiding the valid siblings.
fn parse_envelope(raw: &str) -> HashMap<String, bool> {
    let parsed: Result<PersistedProviderPrefsEnvelope, _> = serde_json::from_str(raw);
    let envelope = match parsed {
        Ok(envelope) if envelope.version == SCHEMA_VERSION => envelope,
        _ => return HashMap::new(),
    };
    envelope
        .monitored
        .into_iter()
        .filter(|(id, flag)| !id.trim().is_empty() && flag.is_boolean())
        .map(|(id, flag)| {
            let flag = match flag {
                serde_json::Value::Bool(flag) => flag,
                _ => unreachable!("filtered above"),
            };
            (id, flag)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store_path(tag: &str) -> PathBuf {
        static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let path = std::env::temp_dir().join(format!(
            "limitscope-provider-prefs-{tag}-{}-{n}.json",
            std::process::id()
        ));
        let _ = fs::remove_file(&path);
        path
    }

    fn remove_store(path: &std::path::Path) {
        let _ = fs::remove_file(path);
        let _ = fs::remove_file(path.with_extension("json.tmp"));
    }

    #[test]
    fn a_missing_file_starts_empty() {
        let path = store_path("missing");
        let store = ProviderPrefsStore::open(path.clone());
        assert!(store.monitored().is_empty());
        remove_store(&path);
    }

    #[test]
    fn applied_flags_round_trip_through_the_file() {
        let path = store_path("roundtrip");
        let store = ProviderPrefsStore::open(path.clone());
        let mut monitored = HashMap::new();
        monitored.insert("qwen-token-plan".to_string(), true);
        monitored.insert("zai".to_string(), false);
        store.set_monitored(&monitored).expect("persist");

        let reopened = ProviderPrefsStore::open(path.clone());
        assert_eq!(reopened.monitored(), monitored);
        remove_store(&path);
    }

    #[test]
    fn a_corrupt_file_degrades_to_an_empty_map() {
        let path = store_path("corrupt");
        fs::write(&path, "{ not json").expect("write fixture");
        let store = ProviderPrefsStore::open(path.clone());
        assert!(store.monitored().is_empty());
        remove_store(&path);
    }

    #[test]
    fn a_foreign_version_file_degrades_to_an_empty_map() {
        let path = store_path("version");
        fs::write(
            &path,
            r#"{ "version": 99, "monitored": { "zai": true } }"#,
        )
        .expect("write fixture");
        let store = ProviderPrefsStore::open(path.clone());
        assert!(store.monitored().is_empty());
        remove_store(&path);
    }

    #[test]
    fn non_boolean_entries_drop_instead_of_poisoning_the_map() {
        let path = store_path("entries");
        fs::write(
            &path,
            r#"{ "version": 1, "monitored": { "zai": true, "grok": "yes" } }"#,
        )
        .expect("write fixture");
        let store = ProviderPrefsStore::open(path.clone());
        let monitored = store.monitored();
        assert_eq!(monitored.get("zai"), Some(&true));
        assert!(!monitored.contains_key("grok"));
        remove_store(&path);
    }

    #[test]
    fn applying_the_same_map_is_a_no_op_and_rewrites_nothing() {
        let path = store_path("idempotent");
        let store = ProviderPrefsStore::open(path.clone());
        let mut monitored = HashMap::new();
        monitored.insert("zai".to_string(), true);
        store.set_monitored(&monitored).expect("first apply");
        let written = fs::metadata(&path).expect("file exists");

        std::thread::sleep(std::time::Duration::from_millis(20));
        store.set_monitored(&monitored).expect("second apply");
        let metadata = fs::metadata(&path).expect("file exists");
        assert_eq!(
            written.modified().unwrap(),
            metadata.modified().unwrap(),
            "an unchanged map must not rewrite the store"
        );
        remove_store(&path);
    }

    #[test]
    fn failed_write_does_not_change_memory_and_identical_retry_succeeds() {
        let path = store_path("failed-retry");
        let store = ProviderPrefsStore::open(path.clone());
        let flags = HashMap::from([("zai".to_string(), true)]);
        fs::create_dir(&path).unwrap();
        assert!(store.set_monitored(&flags).is_err());
        assert!(store.monitored().is_empty());
        fs::remove_dir(&path).unwrap();
        store.set_monitored(&flags).unwrap();
        assert_eq!(ProviderPrefsStore::open(path.clone()).monitored(), flags);
        remove_store(&path);
    }
}
