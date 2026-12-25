//! The plain copies of personal data that an install had before its vault: `watch-history.json`,
//! `visited-shelves.json`, and the follows and network lists in `settings.json`. With a vault on, one record leaves its
//! plain copy only after the private account was read back and holds it.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{LazyLock, Mutex, MutexGuard};
use std::time::UNIX_EPOCH;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::settings::{Settings, SourceSpec};
use crate::state_file::{StateFileError, clear_state_file_block, load_json_state, save_json_state};
use crate::worker::{AccountMergePlan, AccountState};

const WATCH_FILE: &str = "watch-history.json";
const SHELVES_FILE: &str = "visited-shelves.json";
const NETWORK_KEY: &str = "prefs:network";
/// MAX_VISITED_SHELVES in src/account-discover.js.
const MAX_PLAN_SHELVES: usize = 30;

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

/// What the private account held of the settings (`source:…`, `meta:…`, `prefs:network`) when it was last read. Empty
/// until this run reads the account, and nothing is stripped before that.
static HELD: LazyLock<Mutex<HashMap<String, Value>>> = LazyLock::new(Mutex::default);

fn held() -> MutexGuard<'static, HashMap<String, Value>> {
    HELD.lock().unwrap_or_else(|e| e.into_inner())
}

/// Returns whether anything changed. A metadata channel that left the account stays noted: the merge plan does not
/// report that removal, and without the note this Mac would write the channel back.
pub fn note_held(copy: &AccountCopy) -> bool {
    let mut held = held();
    let mut next: HashMap<String, Value> = copy
        .values
        .iter()
        .filter(|(key, _)| key.starts_with("source:") || key.starts_with("meta:") || *key == NETWORK_KEY)
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect();
    for (key, value) in held.iter() {
        if key.starts_with("meta:") && !next.contains_key(key) {
            next.insert(key.clone(), value.clone());
        }
    }
    let changed = *held != next;
    *held = next;
    changed
}

pub fn forget_held(key: &str) -> bool {
    held().remove(key).is_some()
}

/// For a switch to another account.
pub fn forget_all_held() {
    held().clear();
}

/// What the private account was read to hold, by logical key (`watch:…`, `shelf:…`, `source:…`).
#[derive(Clone, Debug, Default)]
pub struct AccountCopy {
    values: HashMap<String, Value>,
    /// Records that the user removed on another device, with the time of the one that this Mac had then.
    removed: HashMap<String, u64>,
}

impl AccountCopy {
    /// `plan` is the merge of `sent`, the snapshot of this Mac's records, with the account.
    pub fn read(state: AccountState, plan: &AccountMergePlan, sent: &Value) -> Self {
        let values = held_values(state);
        let mut removed: HashMap<String, u64> = plan
            .watch_history
            .remove
            .iter()
            .filter_map(|key| Some((format!("watch:{key}"), stamp(&sent["watchHistory"][key], "updatedAt")?)))
            .collect();
        // A full list also drops old shelves that nobody removed.
        let list = &plan.visited_shelves.list;
        if plan.visited_shelves.changed && list.len() < MAX_PLAN_SHELVES {
            removed.extend(sent["visitedShelves"].as_array().into_iter().flatten().filter_map(|shelf| {
                let peer = shelf["peer"].as_str()?;
                let gone = !list.iter().any(|s| s.peer.eq_ignore_ascii_case(peer));
                gone.then_some((format!("shelf:{}", peer.trim()), stamp(shelf, "visitedAt")?))
            }));
        }
        AccountCopy { values, removed }
    }

    fn settled(&self, key: &str, local: &Value) -> bool {
        let field = if key.starts_with("shelf:") { "visitedAt" } else { "updatedAt" };
        // A record that was made again after the snapshot is not the one that was removed.
        self.removed.get(key).is_some_and(|at| stamp(local, field).unwrap_or(0) <= *at)
            || holds(&self.values, key, local)
    }
}

/// The values that the account holds, by logical key.
pub fn held_values(state: AccountState) -> HashMap<String, Value> {
    state.raw.into_iter().filter_map(|(key, mut record)| Some((key, record.get_mut("value")?.take()))).collect()
}

/// The time of a record in milliseconds.
fn stamp(record: &Value, field: &str) -> Option<u64> {
    record[field].as_u64().map(normalize_ts_ms)
}

/// Whether `account` holds the record `local`, or a newer one, under `key`.
fn holds(account: &HashMap<String, Value>, key: &str, local: &Value) -> bool {
    let Some(copy) = account.get(key) else {
        return false;
    };
    let as_new = |field: &str| stamp(copy, field).unwrap_or(0) >= stamp(local, field).unwrap_or(0);
    if key.starts_with("watch:") {
        as_new("updatedAt")
    } else if key.starts_with("shelf:") {
        as_new("visitedAt")
    } else if key.starts_with("source:") {
        local["alias"].as_str().is_none_or(|alias| alias.is_empty() || copy["alias"] == alias)
    } else {
        true
    }
}

/// The time of a record that this Mac keeps without one. The engine lets a newer entry of the account win, also one
/// that arrives later, so such a record only fills a gap. 0 would mean "now" to the engine.
const TIME_UNKNOWN: u64 = 1;

/// History that this Mac holds, in the form of its plain files.
#[derive(Default)]
pub struct History {
    watch: HashMap<String, Value>,
    shelves: Vec<Value>,
    creators: Vec<Value>,
}

impl History {
    pub fn new(watch: &impl Serialize, shelves: &impl Serialize, creators: &impl Serialize) -> Self {
        fn rows<T: DeserializeOwned + Default>(records: &impl Serialize) -> T {
            serde_json::to_value(records).and_then(serde_json::from_value).unwrap_or_default()
        }
        History { watch: rows(watch), shelves: rows(shelves), creators: rows(creators) }
    }
}

/// Whether this Mac holds history or follows that a link would send, so that the user must be asked first.
pub fn asks_before_link(dir: &Path, settings: &Settings, history: &History) -> bool {
    let linked = settings_for_link(settings, true);
    !records(&linked, history, &HashMap::new()).is_empty() || !unsealed(dir, &linked, &AccountCopy::default()).is_empty()
}

/// The settings for a link to another account. Without `add_history` the history and follows stay on this Mac.
pub fn settings_for_link(settings: &Settings, add_history: bool) -> Settings {
    Settings { from_before_link: true, history_stays_here: !add_history, ..settings.clone() }
}

/// The account records of this Mac, each with its own time and never "now": `held`, the account, can hold newer ones or
/// get them later. A history record without a time stays here, and so does a name that the account has already.
pub fn records(settings: &Settings, history: &History, held: &HashMap<String, Value>) -> HashMap<String, Value> {
    let mut out: HashMap<String, Value> = HashMap::new();
    if settings.history_stays_here {
        return out;
    }
    for (key, value) in history.watch.iter().filter_map(|(map_key, record)| watch_record(map_key, record)) {
        // An old file can hold one title under two keys.
        if !holds(&out, &key, &value) {
            out.insert(key, value);
        }
    }
    out.extend(history.shelves.iter().filter_map(shelf_record));
    out.extend(history.creators.iter().filter_map(creator_record));
    out.retain(|_, value| ["updatedAt", "visitedAt", "addedAt"].iter().any(|field| value[*field].as_u64() > Some(0)));
    out.extend(settings.sources.iter().map(source_record));
    out.retain(|key, _| !((key.starts_with("source:") || key.starts_with("discover:")) && held.contains_key(key)));
    if settings.from_before_link {
        return out;
    }
    out.extend(settings.meta_sources.iter().filter_map(|raw| {
        let key = normalize_meta_key(raw)?;
        let value = json!({ "key": key, "uri": format!("peartube://meta/{key}"), "addedAt": TIME_UNKNOWN });
        Some((format!("meta:{key}"), value))
    }));
    if !settings.relay_through.is_empty() || !settings.bootstrap.is_empty() {
        out.insert(
            NETWORK_KEY.to_string(),
            json!({
                "privateRouting": settings.private_routing,
                "relayThrough": settings.relay_through,
                "bootstrap": settings.bootstrap,
                "updatedAt": TIME_UNKNOWN,
            }),
        );
    }
    out
}

fn source_record(source: &SourceSpec) -> (String, Value) {
    let key = source.key.to_ascii_lowercase();
    let value = json!({ "key": key, "kind": "channel", "alias": source.alias, "addedAt": TIME_UNKNOWN });
    (format!("source:{key}"), value)
}

fn creator_record(record: &Value) -> Option<(String, Value)> {
    let text = |field: &str| record.get(field).and_then(Value::as_str).unwrap_or("");
    let (source, id) = (text("source"), text("id"));
    if source.is_empty() || id.is_empty() {
        return None;
    }
    let value = json!({
        "source": source,
        "id": id,
        "name": text("name"),
        "url": text("url"),
        "handle": text("handle"),
        "addedAt": normalize_ts_ms(number(record, "followedAt")?),
    });
    Some((format!("discover:{source}:{id}"), value))
}

/// A number field of a plain record: 0 when it is absent, `None` when it is something else.
fn number(record: &Value, field: &str) -> Option<u64> {
    record.get(field).map_or(Some(0), Value::as_u64)
}

fn watch_record(map_key: &str, record: &Value) -> Option<(String, Value)> {
    let text = |field: &str| record.get(field).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    record.as_object()?;
    let key = text("entryKey").unwrap_or(map_key.trim());
    if key.is_empty() {
        return None;
    }
    let value = json!({
        "key": key,
        "id": text("id").unwrap_or(map_key.trim()),
        "positionMs": number(record, "positionMs")?,
        "durationMs": number(record, "durationMs")?,
        "updatedAt": normalize_ts_ms(number(record, "updatedAt")?),
    });
    Some((format!("watch:{key}"), value))
}

fn shelf_record(record: &Value) -> Option<(String, Value)> {
    let peer = record.get("peer")?.as_str()?.trim();
    if peer.is_empty() {
        return None;
    }
    let value = json!({
        "peer": peer,
        "label": peer,
        "visitedAt": normalize_ts_ms(number(record, "visitedAt")?),
        "trackCount": number(record, "tracks")?,
        "folderCount": number(record, "size")?,
    });
    Some((format!("shelf:{peer}"), value))
}

/// The settings to write to disk while a vault is on: without what `held` says that the account holds.
pub fn strip_held(settings: &Settings, held: &HashMap<String, Value>) -> Settings {
    let mut out = settings.clone();
    out.mnemonic.clear();
    out.sources.retain(|source| {
        let (key, value) = source_record(source);
        !holds(held, &key, &value)
    });
    out.meta_sources
        .retain(|raw| normalize_meta_key(raw).is_none_or(|key| !held.contains_key(&format!("meta:{key}"))));
    let in_account = |field: &str, list: &[String]| {
        held.get(NETWORK_KEY).and_then(|prefs| prefs[field].as_array()).is_some_and(|theirs| {
            list.iter()
                .all(|ours| theirs.iter().filter_map(Value::as_str).any(|t| t.eq_ignore_ascii_case(ours.trim())))
        })
    };
    if in_account("relayThrough", &out.relay_through) {
        out.relay_through.clear();
    }
    if in_account("bootstrap", &out.bootstrap) {
        out.bootstrap.clear();
    }
    out
}

/// `strip_held` with what this run read from the account.
pub fn strip_for_vault(settings: &Settings) -> Settings {
    strip_held(settings, &held())
}

/// Whether a watch row is still the one that `sent`, the `watchHistory` of the merge snapshot, holds. The plan removes
/// only such a row: one that was watched since then is new.
pub fn unchanged(sent: &Value, key: &str, updated_at: u64) -> bool {
    stamp(&sent[key], "updatedAt") == Some(normalize_ts_ms(updated_at))
}

/// Deletes the copies of the history file (a damaged one that was set aside, and what an interrupted write left) that
/// were last written before the newest Clear History. A later copy can hold rows that stay, so it is kept.
pub fn delete_cleared_copies(dir: &Path, cleared_at: u64) {
    if cleared_at == 0 {
        return;
    }
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let copy = name.to_str().and_then(|n| n.strip_prefix(WATCH_FILE)).is_some_and(|rest| rest.starts_with('.'));
        let written = || Some(entry.metadata().ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis());
        if copy && written().is_some_and(|at| at <= cleared_at.into()) && std::fs::remove_file(entry.path()).is_err() {
            eprintln!("peartube: a copy of {WATCH_FILE} was not deleted");
        }
    }
}

/// The records in the plain copies that the account does not hold yet.
pub fn unsealed(dir: &Path, settings: &Settings, copy: &AccountCopy) -> HashMap<String, Value> {
    let history = History {
        watch: load(dir, WATCH_FILE).unwrap_or_default(),
        shelves: load(dir, SHELVES_FILE).unwrap_or_default(),
        creators: Vec::new(),
    };
    let mut out = records(settings, &history, &copy.values);
    out.retain(|key, value| !copy.settled(key, value));
    out
}

/// Takes the records that the account holds out of the plain files.
pub fn remove_sealed(dir: &Path, copy: &AccountCopy) {
    let sealed = |record: Option<(String, Value)>| record.is_some_and(|(key, value)| copy.settled(&key, &value));
    if let Some(mut watch) = load::<HashMap<String, Value>>(dir, WATCH_FILE) {
        let before = watch.len();
        watch.retain(|map_key, record| !sealed(watch_record(map_key, record)));
        if watch.len() != before {
            store(dir, WATCH_FILE, &watch, watch.is_empty());
        }
    }
    retain_shelves(dir, |record| !sealed(shelf_record(record)));
}

/// Whether a record is still on disk in plain form: in the history files, in a copy that was set aside, or in the
/// `settings` that were saved.
pub fn plain_left(dir: &Path, settings: &Settings) -> bool {
    let empty = |name: &str| match load::<Value>(dir, name) {
        Some(Value::Object(rows)) => rows.is_empty(),
        Some(Value::Array(rows)) => rows.is_empty(),
        _ => false,
    };
    let in_files = std::fs::read_dir(dir).into_iter().flatten().flatten().any(|entry| {
        let name = entry.file_name().to_string_lossy().into_owned();
        [WATCH_FILE, SHELVES_FILE].iter().any(|file| name.starts_with(file) && !(name == *file && empty(file)))
    });
    in_files
        || !settings.sources.is_empty()
        || !settings.meta_sources.is_empty()
        || !settings.relay_through.is_empty()
        || !settings.bootstrap.is_empty()
}

/// Takes a shelf that the user removed out of the plain file.
pub fn remove_shelf(dir: &Path, peer: &str) {
    retain_shelves(dir, |record| {
        record.get("peer").and_then(Value::as_str).is_none_or(|p| !p.trim().eq_ignore_ascii_case(peer.trim()))
    });
}

fn retain_shelves(dir: &Path, keep: impl Fn(&Value) -> bool) {
    if let Some(mut shelves) = load::<Vec<Value>>(dir, SHELVES_FILE) {
        let before = shelves.len();
        shelves.retain(|record| keep(record));
        if shelves.len() != before {
            store(dir, SHELVES_FILE, &shelves, shelves.is_empty());
        }
    }
}

fn file_name(path: &Path) -> String {
    path.file_name().unwrap_or_default().to_string_lossy().into_owned()
}

/// Reads one of the app's JSON files. A damaged file is set aside under a new name, and the app starts a new one. A file
/// that cannot be read stays, and `save_file` does not write over it.
// The errors are not logged: their text can hold a piece of the file.
pub fn load_file<T: DeserializeOwned>(path: &Path) -> Option<T> {
    load_json_state(path).unwrap_or_else(|err| {
        if matches!(err, StateFileError::Corrupt { quarantine_path: Some(_), .. }) {
            clear_state_file_block(path);
            eprintln!("peartube: {} is damaged, so it was set aside", file_name(path));
        } else {
            eprintln!("peartube: {} cannot be read, so it is kept and not used", file_name(path));
        }
        None
    })
}

pub fn save_file<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    save_json_state(path, value).map_err(|_| {
        let message = format!("{} was not saved", file_name(path));
        eprintln!("peartube: {message}");
        message
    })
}

fn load<T: DeserializeOwned>(dir: &Path, name: &str) -> Option<T> {
    load_file(&dir.join(name))
}

fn store<T: Serialize>(dir: &Path, name: &str, records: &T, empty: bool) {
    let path = dir.join(name);
    let stored = if empty { std::fs::remove_file(&path).is_ok() } else { save_json_state(&path, records).is_ok() };
    if !stored {
        eprintln!("peartube: {name} was not updated");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
        account_after(records, &AccountMergePlan::default(), &Value::Null)
    }

    fn account_after(records: &[(&str, Value)], plan: &AccountMergePlan, sent: &Value) -> AccountCopy {
        let raw = records
            .iter()
            .map(|(key, value)| (key.to_string(), json!({ "value": value, "rev": 1, "ts": 1 })))
            .collect();
        AccountCopy::read(AccountState { raw, ..Default::default() }, plan, sent)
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
    fn network_lists_leave_the_settings_once_the_account_holds_all_of_them() {
        let mut all = settings();
        all.relay_through.push("f".repeat(64));
        let prefs = |relays: Value| {
            HashMap::from([(
                NETWORK_KEY.to_string(),
                json!({ "relayThrough": relays, "bootstrap": ["127.0.0.1:49737"] }),
            )])
        };
        let part = strip_held(&all, &prefs(json!(["f".repeat(64)])));
        assert_eq!((part.relay_through.len(), part.bootstrap.len()), (2, 0));
        let full = strip_held(&all, &prefs(json!(["f".repeat(64), "e".repeat(64)])));
        assert_eq!((full.relay_through.len(), full.bootstrap.len()), (0, 0));
    }

    #[test]
    fn a_channel_name_that_the_account_does_not_hold_stays_in_the_settings() {
        let held = HashMap::from([(format!("source:{}", "a".repeat(64)), json!({ "alias": "" }))]);
        assert_eq!(strip_held(&settings(), &held).sources, settings().sources);
    }

    #[test]
    fn a_shelf_that_the_user_removes_leaves_the_plain_file() {
        let dir = TempDir::with_records();
        remove_shelf(&dir.0, "Alpha");
        let left = dir.json(SHELVES_FILE).expect("shelves file stays");
        assert_eq!(left.as_array().expect("list").len(), 1);
        assert_eq!(left[0]["peer"], "beta");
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
        let sent = json!({
            "watchHistory": { "chA/one": { "updatedAt": 1_700_000_000_000u64 }, "chA/two": { "updatedAt": 1_700_000_100_000u64 } },
            "visitedShelves": [{ "peer": "alpha", "visitedAt": 1_700_000_000_000u64 }],
        });
        let copy = account_after(&[], &plan, &sent);
        assert_eq!(unsealed(&dir.0, &Settings::default(), &copy).into_keys().collect::<Vec<_>>(), ["shelf:beta"]);
        remove_sealed(&dir.0, &copy);
        assert_eq!(dir.json(WATCH_FILE), None);
        assert_eq!(dir.json(SHELVES_FILE).expect("shelves file stays")[0]["peer"], "beta");
    }

    #[test]
    fn a_record_made_again_after_the_plan_stays_and_is_sent() {
        let dir = TempDir::with_records();
        let mut plan = AccountMergePlan::default();
        plan.watch_history.remove = vec!["chA/one".into(), "chA/two".into()];
        plan.visited_shelves.changed = true;
        // chA/two and beta were older when the plan was made.
        let sent = json!({
            "watchHistory": { "chA/one": { "updatedAt": 1_700_000_000_000u64 }, "chA/two": { "updatedAt": 1_700_000_099_999u64 } },
            "visitedShelves": [
                { "peer": "alpha", "visitedAt": 1_700_000_000_000u64 },
                { "peer": "beta", "visitedAt": 1_700_000_099_000u64 },
            ],
        });
        let copy = account_after(&[], &plan, &sent);
        let mut keys: Vec<_> = unsealed(&dir.0, &Settings::default(), &copy).into_keys().collect();
        keys.sort();
        assert_eq!(keys, ["shelf:beta", "watch:chA/two"]);
        remove_sealed(&dir.0, &copy);
        let watch = dir.json(WATCH_FILE).expect("history file stays");
        assert_eq!(watch.as_object().expect("rows").keys().collect::<Vec<_>>(), ["chA/two"]);
        let shelves = dir.json(SHELVES_FILE).expect("shelves file stays");
        assert_eq!((shelves.as_array().map(Vec::len), &shelves[0]["peer"]), (Some(1), &json!("beta")));
    }

    #[test]
    fn the_music_queue_file_is_never_sent_with_the_plain_records() {
        let dir = TempDir::with_records();
        fs::write(dir.0.join("music-state.json"), r#"{"updatedAt":1700000000000}"#).expect("write queue");
        let keys: Vec<_> = unsealed(&dir.0, &settings(), &account(&[])).into_keys().collect();
        assert!(!keys.is_empty() && keys.iter().all(|key| !key.starts_with("music")), "{keys:?}");
    }

    #[test]
    fn a_metadata_channel_in_the_account_is_not_sent_again() {
        let key = "c".repeat(64);
        let plain = Settings { meta_sources: vec![key.clone()], ..Settings::default() };
        let copy = account(&[(format!("meta:{key}").as_str(), json!({ "key": key }))]);
        assert!(unsealed(&TempDir::new().0, &plain, &copy).is_empty());
    }

    fn sorted(records: &HashMap<String, Value>) -> Vec<&str> {
        let mut keys: Vec<_> = records.keys().map(String::as_str).collect();
        keys.sort();
        keys
    }

    fn history() -> History {
        History::new(
            &json!({
                "chA/one": { "entryKey": "chA/one", "id": "one", "durationMs": 9, "updatedAt": 1_700_000_000_000u64 },
                "chA/old": { "entryKey": "chA/old", "id": "old", "durationMs": 9 },
            }),
            &json!([{ "peer": "alpha", "visitedAt": 1_700_000_000u64 }, { "peer": "old" }]),
            &json!([
                { "source": "youtube", "id": "UC1", "name": "Synth", "followedAt": 1_600_000_000_000u64 },
                { "source": "youtube", "id": "UC2", "name": "No time" },
            ]),
        )
    }

    #[test]
    fn a_link_sends_records_with_their_own_time_and_nothing_else() {
        let linked = Settings { from_before_link: true, ..settings() };
        let sent = records(&linked, &history(), &HashMap::new());
        let (a, b) = (format!("source:{}", "a".repeat(64)), format!("source:{}", "b".repeat(64)));
        // No network settings, metadata channels or Soulseek settings, and no history without a time.
        assert_eq!(sorted(&sent), ["discover:youtube:UC1", "shelf:alpha", &a, &b, "watch:chA/one"]);
        assert_eq!(sent["discover:youtube:UC1"]["addedAt"], 1_600_000_000_000u64);
        assert_eq!(sent["shelf:alpha"]["visitedAt"], 1_700_000_000_000u64);
        assert_eq!(sent["watch:chA/one"]["updatedAt"], 1_700_000_000_000u64);
        assert_eq!((&sent[&a]["addedAt"], &sent[&a]["alias"]), (&json!(1), &json!("A")), "the time is unknown");
    }

    #[test]
    fn a_link_asks_before_it_sends_what_this_mac_holds() {
        let empty = TempDir::new();
        let none = History::default();
        assert!(!asks_before_link(&empty.0, &Settings::default(), &none), "there is nothing to ask about");
        // Until the answer the link does not start, so a closed app has sent nothing.
        assert!(asks_before_link(&empty.0, &settings(), &none), "follows");
        assert!(asks_before_link(&empty.0, &Settings::default(), &history()), "history");
        assert!(asks_before_link(&TempDir::with_records().0, &Settings::default(), &none), "history in the files");
        let declined = settings_for_link(&settings(), false);
        assert!(asks_before_link(&empty.0, &declined, &none), "the next link asks again");
    }

    #[test]
    fn yes_sends_the_history_and_follows() {
        let sent = records(&settings_for_link(&settings_for_link(&settings(), false), true), &history(), &HashMap::new());
        assert_eq!(sent.len(), 5, "{:?}", sorted(&sent));
        assert!(!sent.contains_key(NETWORK_KEY));
    }

    #[test]
    fn not_now_sends_nothing_also_after_a_restart_and_a_vault_setup() {
        let dir = TempDir::with_records();
        let declined = settings_for_link(&settings(), false);
        assert_eq!(sorted(&records(&declined, &history(), &HashMap::new())), Vec::<&str>::new(), "the link");
        save_file(&dir.0.join("settings.json"), &declined).expect("save settings");
        let started: Settings = load(&dir.0, "settings.json").expect("load settings");
        assert_eq!(sorted(&records(&started, &history(), &HashMap::new())), Vec::<&str>::new(), "a vault setup");
        assert_eq!(sorted(&unsealed(&dir.0, &started, &account(&[]))), Vec::<&str>::new(), "an unlock");
        remove_sealed(&dir.0, &account(&[]));
        assert_eq!(started.sources, settings().sources, "the follows stay here");
        assert_eq!(strip_held(&started, &HashMap::new()).sources, settings().sources);
        assert_eq!(dir.json(WATCH_FILE), TempDir::with_records().json(WATCH_FILE), "the history stays here");
        // The button in Settings sends the same records as a "Yes" at the link.
        let yes = records(&settings_for_link(&settings(), true), &history(), &HashMap::new());
        assert!(!yes.is_empty());
        assert_eq!(records(&settings_for_link(&started, true), &history(), &HashMap::new()), yes, "added later");
    }

    #[test]
    fn a_name_in_the_account_is_not_replaced() {
        let dir = TempDir::new();
        let key = format!("source:{}", "a".repeat(64));
        let theirs = json!({ "alias": "New name" });
        let held = HashMap::from([
            (key.clone(), theirs.clone()),
            ("discover:youtube:UC1".to_string(), json!({ "name": "New name" })),
        ]);
        let sent = records(&settings(), &history(), &held);
        assert!(held.keys().all(|key| !sent.contains_key(key)), "{:?}", sorted(&sent));
        // A later pass after an unlock.
        assert!(!unsealed(&dir.0, &settings(), &account(&[(&key, theirs)])).contains_key(&key));
    }

    #[test]
    fn a_start_after_an_interrupted_link_still_keeps_the_network_settings_here() {
        // The link wrote its settings, and the app closed before the account arrived.
        let dir = TempDir::with_records();
        let linked = Settings { from_before_link: true, ..settings() };
        save_file(&dir.0.join("settings.json"), &linked).expect("save settings");
        let started: Settings = load(&dir.0, "settings.json").expect("load settings");
        let sent = unsealed(&dir.0, &started, &account(&[]));
        assert!(sent.contains_key("watch:chA/one"), "the history goes");
        let kept = |key: &&str| *key == NETWORK_KEY || key.starts_with("meta:") || key.starts_with("soulseek:");
        assert_eq!(sorted(&sent).into_iter().filter(kept).collect::<Vec<_>>(), Vec::<&str>::new());
        assert_eq!(strip_held(&started, &HashMap::new()).relay_through, settings().relay_through, "they stay here");
        assert!(sent.values().all(|value| value["addedAt"].as_u64().is_none_or(|at| at == TIME_UNKNOWN)));
    }

    #[test]
    fn a_vault_on_a_mac_that_never_linked_takes_all_settings() {
        let sent = records(&settings(), &History::default(), &HashMap::new());
        let meta = format!("meta:{}", "c".repeat(64));
        assert_eq!((&sent[NETWORK_KEY]["updatedAt"], &sent[&meta]["addedAt"]), (&json!(1), &json!(1)));
    }

    #[test]
    fn plain_records_are_found_wherever_they_stay() {
        let none = Settings::default();
        assert!(plain_left(&TempDir::with_records().0, &none));
        assert!(plain_left(&TempDir::new().0, &settings()));
        let dir = TempDir::new();
        fs::write(dir.0.join(WATCH_FILE), "{}").expect("write history");
        fs::write(dir.0.join("liked-songs.json"), "{}").expect("write likes");
        assert!(!plain_left(&dir.0, &none), "an empty history file holds nothing");
        fs::write(dir.0.join("visited-shelves.json.corrupt-1"), "[{").expect("write copy");
        assert!(plain_left(&dir.0, &none));
    }

    #[test]
    fn a_clear_deletes_only_the_history_copies_written_before_it() {
        let dir = TempDir::with_records();
        let cleared_at = 1_700_000_000_000;
        let write = |name: &str, at: u64| {
            let file = fs::File::create(dir.0.join(name)).expect("create file");
            file.set_modified(UNIX_EPOCH + std::time::Duration::from_millis(at)).expect("set time");
        };
        let old = ["watch-history.json.corrupt-1", "watch-history.json.tmp.7.0", "watch-history.json.tmp"];
        old.iter().for_each(|name| write(name, cleared_at - 1));
        write("watch-history.json.corrupt-2", cleared_at + 1);
        let others = ["liked-songs.json", "music-state.json", "settings.json", "liked-songs.json.corrupt-1"];
        others.iter().for_each(|name| write(name, cleared_at - 1));

        delete_cleared_copies(&dir.0, 0);
        assert!(dir.0.join(old[0]).exists(), "there was no clear");
        delete_cleared_copies(&dir.0, cleared_at);

        for name in old {
            assert!(!dir.0.join(name).exists(), "{name} still holds watched rows");
        }
        for name in others.iter().chain(&[WATCH_FILE, SHELVES_FILE, "watch-history.json.corrupt-2"]) {
            assert!(dir.0.join(name).exists(), "{name} must stay");
        }
    }
}
