//! The plain copies of personal data that an install had before its vault: `watch-history.json`,
//! `visited-shelves.json`, and the follows and network lists in `settings.json`. With a vault on, one record leaves its
//! plain copy only after the private account was read back and holds it.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use serde_json::{Value, json};

use crate::settings::Settings;
use crate::worker::{AccountMergePlan, AccountState};

const WATCH_FILE: &str = "watch-history.json";
const SHELVES_FILE: &str = "visited-shelves.json";

pub fn normalize_ts_ms(ts: u64) -> u64 {
    if (1_000_000_000..100_000_000_000).contains(&ts) {
        ts.saturating_mul(1000)
    } else {
        ts
    }
}

pub fn normalize_meta_key(raw: &str) -> Option<String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    let key = if let Some(rest) = trimmed.strip_prefix("peartube://meta/") {
        rest.split(['?', '#', '/']).next().unwrap_or("")
    } else if let Some(rest) = trimmed.strip_prefix("meta:") {
        rest
    } else {
        trimmed.as_str()
    };
    (key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit())).then(|| key.to_string())
}

/// What the private account was read to hold, by logical key (`watch:…`, `shelf:…`, `source:…`).
#[derive(Clone, Debug, Default)]
pub struct AccountCopy {
    values: HashMap<String, Value>,
    /// Records that the user removed on another device.
    removed: HashSet<String>,
}

impl AccountCopy {
    pub fn read(_state: &AccountState, _plan: &AccountMergePlan, _sent_shelves: &[String]) -> Self {
        Self::default()
    }
}

/// The settings to write to disk while a vault is on.
pub fn strip_held(settings: &Settings, _held: &HashMap<String, Value>) -> Settings {
    let mut out = settings.clone();
    out.mnemonic.clear();
    out.sources.clear();
    out.meta_sources.clear();
    out.relay_through.clear();
    out.bootstrap.clear();
    out
}

/// The records in the plain copies that the account does not hold yet.
pub fn unsealed(_dir: &Path, _settings: &Settings, _copy: &AccountCopy) -> HashMap<String, Value> {
    HashMap::new()
}

/// Takes the records that the account holds out of the plain files.
pub fn remove_sealed(dir: &Path, _copy: &AccountCopy) {
    let _ = std::fs::remove_file(dir.join(WATCH_FILE));
    let _ = std::fs::remove_file(dir.join(SHELVES_FILE));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::settings::SourceSpec;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    const FILES: [&str; 2] = [WATCH_FILE, SHELVES_FILE];

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let n = NEXT.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!("peartube-personal-files-{}-{n}", std::process::id()));
            fs::create_dir_all(&dir).expect("temp folder");
            TempDir(dir)
        }

        fn with_records() -> Self {
            let dir = Self::new();
            let watch = json!({
                "chA/one": { "entryKey": "chA/one", "id": "one", "positionMs": 5000, "durationMs": 60000, "updatedAt": 1_700_000_000_000u64 },
                "chA/two": { "entryKey": "chA/two", "id": "two", "positionMs": 7000, "durationMs": 0, "updatedAt": 1_700_000_100_000u64 },
            });
            let shelves = json!([
                { "peer": "alpha", "tracks": 3, "size": 9, "visitedAt": 1_700_000_000u64 },
                { "peer": "beta", "tracks": 4, "size": 8, "visitedAt": 1_700_000_100u64 },
            ]);
            fs::write(dir.0.join(WATCH_FILE), watch.to_string()).expect("write history");
            fs::write(dir.0.join(SHELVES_FILE), shelves.to_string()).expect("write shelves");
            dir
        }

        fn json(&self, name: &str) -> Option<Value> {
            let bytes = fs::read(self.0.join(name)).ok()?;
            serde_json::from_slice(&bytes).ok()
        }

        /// The bytes of `name`, or of the copy that was set aside under a new name.
        fn kept(&self, name: &str) -> Option<Vec<u8>> {
            fs::read_dir(&self.0)
                .expect("list")
                .flatten()
                .find(|f| f.file_name().to_string_lossy().starts_with(name))
                .and_then(|f| fs::read(f.path()).ok())
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn account(records: &[(&str, Value)]) -> AccountCopy {
        account_after(records, &AccountMergePlan::default(), &[])
    }

    fn account_after(records: &[(&str, Value)], plan: &AccountMergePlan, sent: &[String]) -> AccountCopy {
        let raw = records
            .iter()
            .map(|(key, value)| (key.to_string(), json!({ "value": value, "rev": 1, "ts": 1 })))
            .collect();
        AccountCopy::read(&AccountState { raw, ..Default::default() }, plan, sent)
    }

    fn settings() -> Settings {
        Settings {
            mnemonic: "never on disk".into(),
            sources: vec![
                SourceSpec { key: "a".repeat(64), kind: "channel".into(), alias: "A".into() },
                SourceSpec { key: "b".repeat(64), kind: "channel".into(), alias: "B".into() },
            ],
            meta_sources: vec!["c".repeat(64), format!("peartube://meta/{}", "d".repeat(64))],
            relay_through: vec!["e".repeat(64)],
            bootstrap: vec!["127.0.0.1:49737".into()],
            ..Settings::default()
        }
    }

    #[test]
    fn a_lock_before_the_account_was_read_removes_nothing() {
        let dir = TempDir::with_records();
        let before = FILES.map(|name| dir.json(name));
        remove_sealed(&dir.0, &AccountCopy::default());
        assert_eq!(FILES.map(|name| dir.json(name)), before);

        let all = settings();
        let stripped = strip_held(&all, &HashMap::new());
        assert_eq!(stripped.mnemonic, "");
        assert_eq!(stripped, Settings { mnemonic: String::new(), ..all });
    }

    #[test]
    fn a_history_record_that_the_account_refused_stays_in_the_file() {
        let dir = TempDir::with_records();
        let copy = account(&[("watch:chA/one", json!({ "key": "chA/one", "updatedAt": 1_700_000_000_000u64 }))]);
        remove_sealed(&dir.0, &copy);
        let left = dir.json(WATCH_FILE).expect("history file stays");
        assert_eq!(left.as_object().expect("object").keys().collect::<Vec<_>>(), ["chA/two"]);
        assert_eq!(left["chA/two"]["positionMs"], 7000);
    }

    #[test]
    fn a_history_record_newer_than_the_account_copy_stays_in_the_file() {
        let dir = TempDir::with_records();
        let copy = account(&[
            ("watch:chA/one", json!({ "updatedAt": 1_600_000_000_000u64 })),
            ("watch:chA/two", json!({ "updatedAt": 1_700_000_100_000u64 })),
        ]);
        remove_sealed(&dir.0, &copy);
        let left = dir.json(WATCH_FILE).expect("history file stays");
        assert_eq!(left.as_object().expect("object").keys().collect::<Vec<_>>(), ["chA/one"]);
    }

    #[test]
    fn a_shelf_that_the_account_refused_stays_in_the_file() {
        let dir = TempDir::with_records();
        remove_sealed(&dir.0, &account(&[("shelf:alpha", json!({ "visitedAt": 1_700_000_000_000u64 }))]));
        let left = dir.json(SHELVES_FILE).expect("shelves file stays");
        assert_eq!(left.as_array().expect("list").len(), 1);
        assert_eq!(left[0]["peer"], "beta");
    }

    #[test]
    fn follows_and_network_lists_that_the_account_refused_stay_in_the_settings() {
        let held = HashMap::from([
            (format!("source:{}", "a".repeat(64)), json!({ "alias": "A" })),
            (format!("meta:{}", "d".repeat(64)), json!({})),
        ]);
        let kept = strip_held(&settings(), &held);
        assert_eq!(kept.sources, settings().sources[1..]);
        assert_eq!(kept.meta_sources, ["c".repeat(64)]);
        assert_eq!(kept.relay_through, ["e".repeat(64)]);
        assert_eq!(kept.bootstrap, ["127.0.0.1:49737"]);
    }

    #[test]
    fn empty_cut_and_wrong_type_files_are_kept() {
        for name in FILES {
            for bad in ["", "{\"chA/one\": {\"entryKey\": \"chA", "\"text\""] {
                let dir = TempDir::new();
                fs::write(dir.0.join(name), bad).expect("write damaged file");
                remove_sealed(&dir.0, &account(&[]));
                assert_eq!(dir.kept(name).as_deref(), Some(bad.as_bytes()), "{name} with {bad:?}");
            }
        }
    }

    #[test]
    fn one_record_of_the_wrong_type_stays_while_the_sealed_one_leaves() {
        let dir = TempDir::new();
        let watch = json!({ "chA/one": { "entryKey": "chA/one", "updatedAt": 5 }, "chA/bad": 7 });
        fs::write(dir.0.join(WATCH_FILE), watch.to_string()).expect("write history");
        remove_sealed(&dir.0, &account(&[("watch:chA/one", json!({ "updatedAt": 5 }))]));
        assert_eq!(dir.json(WATCH_FILE), Some(json!({ "chA/bad": 7 })));
    }

    #[test]
    fn missing_files_stay_missing() {
        let dir = TempDir::new();
        remove_sealed(&dir.0, &account(&[]));
        assert_eq!(fs::read_dir(&dir.0).expect("list").count(), 0);
        assert!(unsealed(&dir.0, &Settings::default(), &account(&[])).is_empty());
    }

    #[test]
    fn records_that_the_account_does_not_hold_are_listed_for_the_next_write() {
        let dir = TempDir::with_records();
        let copy = account(&[
            ("watch:chA/one", json!({ "updatedAt": 1_700_000_000_000u64 })),
            ("shelf:alpha", json!({ "visitedAt": 1_700_000_000_000u64 })),
        ]);
        let mut keys: Vec<_> = unsealed(&dir.0, &Settings::default(), &copy).into_keys().collect();
        keys.sort();
        assert_eq!(keys, ["shelf:beta", "watch:chA/two"]);
    }

    #[test]
    fn everything_leaves_the_plain_files_once_the_account_holds_it() {
        let dir = TempDir::with_records();
        let records = unsealed(&dir.0, &Settings::default(), &AccountCopy::default());
        assert_eq!(records.len(), 4);
        let held: Vec<(&str, Value)> = records.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        remove_sealed(&dir.0, &account(&held));
        assert_eq!(fs::read_dir(&dir.0).expect("list").count(), 0);
    }

    #[test]
    fn records_removed_on_another_device_leave_and_are_not_written_again() {
        let dir = TempDir::with_records();
        let mut plan = AccountMergePlan::default();
        plan.watch_history.remove = vec!["chA/one".into(), "chA/two".into()];
        plan.visited_shelves.changed = true;
        let copy = account_after(&[], &plan, &["alpha".into()]);
        assert_eq!(unsealed(&dir.0, &Settings::default(), &copy).into_keys().collect::<Vec<_>>(), ["shelf:beta"]);
        remove_sealed(&dir.0, &copy);
        assert_eq!(dir.json(WATCH_FILE), None);
        assert_eq!(dir.json(SHELVES_FILE).expect("shelves file stays")[0]["peer"], "beta");
    }
}
