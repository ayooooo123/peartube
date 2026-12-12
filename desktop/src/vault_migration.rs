//! Only indexed account records authorize removal of their local originals.

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Value, json};

use super::UiBackgroundWriter;
use crate::liked_songs::{SavedSongRecord, SongVault};
use crate::settings::{SETTINGS_WRITE, Settings};
use crate::state_file::{check_state_change, load_json_state, save_json_state};
use crate::worker::{VaultStatus, Worker};

const SETTINGS: &str = "settings.json";
const HISTORY: &str = "watch-history.json";
const WATCH_RECOVERY: &str = "History has local-only fields; original retained for recovery";
const SHELVES: &str = "visited-shelves.json";
const MUSIC: &str = "music-state.json";
type Files = BTreeMap<&'static str, Value>;

fn snapshot(dir: &Path) -> Result<Files, String> {
    let mut files = Files::new();
    for name in [SETTINGS, HISTORY, SHELVES, MUSIC] {
        let path = dir.join(name);
        check_state_change(&path).map_err(|e| e.to_string())?;
        if let Some(value) = load_json_state(&path).map_err(|e| e.to_string())? {
            files.insert(name, value);
        }
    }
    Ok(files)
}

fn timestamp(value: &Value) -> Result<u64, String> {
    let n = value.as_u64().filter(|n| *n > 0).ok_or("Missing local timestamp; original retained")?;
    Ok(if (1_000_000_000..100_000_000_000).contains(&n) { n * 1000 } else { n })
}

pub struct Migration {
    files: Files,
    records: BTreeMap<String, Value>,
    epoch: u64,
    owner: String,
    retain_history: bool,
}

pub struct Confirmed(Migration);

impl Migration {
    pub fn capture(
        writer: &UiBackgroundWriter, dir: &Path, vault: &VaultStatus, epoch: u64,
        music: impl FnOnce(Value) -> Result<Value, String>,
    ) -> Result<Self, String> {
        let plan = Self::capture_desktop(writer, dir, vault, epoch, music)?;
        if plan.retain_history {
            return Err(WATCH_RECOVERY.into());
        }
        Ok(plan)
    }

    pub fn capture_desktop(
        writer: &UiBackgroundWriter, dir: &Path, vault: &VaultStatus, epoch: u64,
        music: impl FnOnce(Value) -> Result<Value, String>,
    ) -> Result<Self, String> {
        if !vault.configured || vault.locked || vault.owner_public_key.is_empty() {
            return Err("Unlock the account before migrating local records".into());
        }
        writer.drain()?;
        let files = snapshot(dir)?;
        let mut records = BTreeMap::new();
        let mut retain_history = false;
        if let Some(history) = files.get(HISTORY) {
            for (fallback, row) in history.as_object().ok_or("Invalid local history")? {
                for field in row.as_object().ok_or("Invalid watch record")?.keys() {
                    match field.as_str() {
                        "entryKey" | "id" | "durationMs" | "positionMs" | "updatedAt" => {}
                        "title" | "mediaType" | "genres" | "year" => retain_history = true,
                        _ => return Err(WATCH_RECOVERY.into()),
                    }
                }
                let key = row["entryKey"].as_str().filter(|s| !s.is_empty()).unwrap_or(fallback);
                let id = row["id"].as_str().filter(|s| !s.is_empty()).unwrap_or(key);
                let duration = row["durationMs"].as_u64().ok_or("Invalid watch duration")?;
                let position = row["positionMs"].as_u64().filter(|p| duration == 0 || *p <= duration).ok_or("Invalid watch position")?;
                let value = json!({"key":key, "id":id, "positionMs":position, "durationMs":duration,
                    "updatedAt":timestamp(&row["updatedAt"])?});
                if key.trim().is_empty() || records.insert(format!("watch:{key}"), value).is_some() {
                    return Err("Missing or duplicate local watch key; history retained".into());
                }
            }
        }
        if let Some(shelves) = files.get(SHELVES) {
            for row in shelves.as_array().ok_or("Invalid visited shelves")? {
                let peer = row["peer"].as_str().filter(|s| !s.trim().is_empty()).ok_or("Missing shelf peer")?;
                let mut value = json!({"peer":peer, "label":peer, "visitedAt":timestamp(&row["visitedAt"])?});
                for (local, remote) in [("tracks", "trackCount"), ("size", "folderCount")] {
                    if let Some(count) = row.get(local) {
                        value[remote] = json!(count.as_u64().ok_or("Invalid shelf count")?);
                    }
                }
                if records.insert(format!("shelf:{peer}"), value).is_some() {
                    return Err("Duplicate shelf; local shelves retained".into());
                }
            }
        }
        if let Some(queue) = files.get(MUSIC) {
            let items = queue["queue"].as_array().ok_or("Invalid local queue")?;
            {
                let mut value = music(queue.clone())?;
                if queue["updatedAt"].as_u64().unwrap_or(0) == 0 {
                    value.as_object_mut().ok_or("Invalid queue state")?.remove("updatedAt");
                }
                let keys = value["queueKeys"].as_array().ok_or("Missing queue keys")?;
                if keys.len() != items.len() || keys.iter().any(|k| k.as_str().is_none_or(str::is_empty)) {
                    return Err("Unresolved local songs; queue retained".into());
                }
                records.insert("music:state".into(), value);
            }
        }
        if let Some(raw) = files.get(SETTINGS) {
            let settings: Settings = serde_json::from_value(raw.clone()).map_err(|e| e.to_string())?;
            if !settings.mnemonic.is_empty() {
                return Err("Recovery material requires explicit recovery before settings migration".into());
            }
            for source in settings.sources {
                let key = source.key.to_ascii_lowercase();
                let kind = match source.kind.as_str() { "" | "tracker" => "channel", s => s };
                if records.insert(format!("source:{key}"), json!({"key":key,"kind":kind,"alias":source.alias})).is_some() {
                    return Err("Duplicate local source; settings retained".into());
                }
            }
            for uri in settings.meta_sources {
                let raw = uri.trim().to_ascii_lowercase();
                let key = raw.strip_prefix("peartube://meta/").or_else(|| raw.strip_prefix("meta:")).unwrap_or(&raw);
                if key.len() != 64 || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
                    return Err("Invalid metadata source; settings retained".into());
                }
                records.insert(format!("meta:{key}"), json!({"key":key,"uri":format!("peartube://meta/{key}")}));
            }
            if !settings.relay_through.is_empty() || !settings.bootstrap.is_empty() {
                records.insert("prefs:network".into(), json!({"privateRouting":settings.private_routing,
                    "relayThrough":settings.relay_through, "bootstrap":settings.bootstrap}));
            }
        }
        Ok(Self { files, records, epoch, owner: vault.owner_public_key.clone(), retain_history })
    }

    pub fn add_creator(&mut self, row: Value) -> Result<(), String> {
        let source = row["source"].as_str().filter(|s| !s.is_empty()).ok_or("Missing creator source")?;
        let id = row["id"].as_str().filter(|s| !s.is_empty()).ok_or("Missing creator ID")?;
        if self.records.insert(format!("discover:{source}:{id}"), row).is_some() {
            return Err("Duplicate creator; local records retained".into());
        }
        Ok(())
    }

    fn matches(&self, vault: &VaultStatus, epoch: u64) -> bool {
        vault.configured && !vault.locked && self.owner == vault.owner_public_key && self.epoch == epoch
    }

    fn indexed(state: &Value, key: &str, expected: &Value) -> Result<bool, String> {
        if !state["tombstones"][key].is_null() {
            return Err("Account deletion conflicts with local data; originals retained".into());
        }
        let raw = state["raw"].as_object().ok_or("No indexed account snapshot")?;
        let Some(record) = raw.get(key) else { return Ok(false) };
        if record["rev"].as_u64().unwrap_or(0) == 0 || !expected.as_object().is_some_and(|fields| {
            fields.iter().all(|(k, v)| record["value"].get(k) == Some(v))
        }) {
            return Err("Account data differs from the local copy; originals retained".into());
        }
        Ok(true)
    }

    fn confirm(self, state: &Value) -> Result<Confirmed, String> {
        for (key, expected) in &self.records {
            if !Self::indexed(state, key, expected)? {
                return Err("Account write not indexed; local data retained".into());
            }
        }
        Ok(Confirmed(self))
    }

    fn acknowledged(key: &str, reply: &Value) -> Result<(), String> {
        if reply["queued"] == true || reply["key"] != key || reply["rev"].as_u64().unwrap_or(0) == 0 {
            return Err("Account write not acknowledged; local data retained".into());
        }
        Ok(())
    }

    fn songs_only(self, live: &VaultStatus) -> Result<Confirmed, String> {
        if !self.retain_history || !self.matches(live, self.epoch) {
            return Err("Cannot restore songs for this vault".into());
        }
        Ok(Confirmed(self))
    }

    pub async fn transfer(self, worker: &Worker) -> Result<Confirmed, String> {
        let live = worker.vault_status().await?;
        // No account reads or writes when the local history cannot be represented.
        if self.retain_history {
            return self.songs_only(&live);
        }
        if !self.matches(&live, self.epoch) {
            return Err("Vault changed before migration".into());
        }
        if self.records.is_empty() {
            return self.confirm(&Value::Null);
        }
        let mut state = worker.call("accountState", json!({})).await?;
        let mut wrote = false;
        for (key, value) in &self.records {
            if !Self::indexed(&state, key, value)? {
                let reply = worker.account_put(key, value.clone()).await?;
                Self::acknowledged(key, &reply)?;
                wrote = true;
            }
        }
        if wrote {
            state = worker.call("accountState", json!({})).await?;
        }
        if !self.matches(&worker.vault_status().await?, self.epoch) {
            return Err("Vault changed during migration".into());
        }
        self.confirm(&state)
    }
}

pub struct DesktopSongs {
    pub collections: [Vec<SavedSongRecord>; 2],
    pub recovery_warning: Option<&'static str>,
}

impl Confirmed {
    pub fn finish_desktop(self, writer: &UiBackgroundWriter, dir: &Path, vault: &VaultStatus,
                          epoch: u64, key: &SongVault) -> Result<DesktopSongs, String> {
        if self.0.retain_history {
            let _guard = self.validate(writer, dir, vault, epoch)?;
            return Ok(DesktopSongs {
                collections: key.unlock(writer, dir)?,
                recovery_warning: Some(WATCH_RECOVERY),
            });
        }
        let collections = self.finish(writer, dir, vault, epoch, || key.unlock(writer, dir))?;
        Ok(DesktopSongs { collections, recovery_warning: None })
    }

    fn validate(&self, writer: &UiBackgroundWriter, dir: &Path, vault: &VaultStatus, epoch: u64)
        -> Result<std::sync::MutexGuard<'static, ()>, String>
    {
        if !self.0.matches(vault, epoch) {
            return Err("Stale vault migration; local data retained".into());
        }
        writer.drain()?;
        let guard = SETTINGS_WRITE.lock().map_err(|_| "Settings lock failed")?;
        if snapshot(dir)? != self.0.files {
            return Err("Local data changed during migration; retry after unlocking".into());
        }
        Ok(guard)
    }

    pub fn finish<T>(self, writer: &UiBackgroundWriter, dir: &Path, vault: &VaultStatus, epoch: u64,
                     migrate_songs: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        if self.0.retain_history {
            return Err(WATCH_RECOVERY.into());
        }
        let _guard = self.validate(writer, dir, vault, epoch)?;
        let songs = migrate_songs()?;
        let paths = self.0.files.keys().filter(|name| **name != SETTINGS).map(|name| dir.join(name)).collect();
        writer.purge(paths)?;
        if let Some(mut settings) = self.0.files.get(SETTINGS).cloned() {
            let obj = settings.as_object_mut().ok_or("Invalid settings")?;
            let mut changed = false;
            for key in ["sources", "metaSources", "relayThrough", "bootstrap"] {
                if obj.get(key).and_then(Value::as_array).is_some_and(|rows| !rows.is_empty()) {
                    obj.insert(key.into(), json!([]));
                    changed = true;
                }
            }
            if changed {
                save_json_state(&dir.join(SETTINGS), &settings).map_err(|e| e.to_string())?;
            }
        }
        Ok(songs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn vault() -> VaultStatus {
        VaultStatus { configured: true, owner_public_key: "synthetic".into(), ..Default::default() }
    }

    #[test]
    fn partial_index_failed_song_and_stale_edits_preserve_originals_until_retry() {
        let dir = super::super::tests::temp_dir("account-retry");
        let writer = UiBackgroundWriter::new();
        let settings = dir.join(SETTINGS);
        let history = dir.join(HISTORY);
        let key = "a".repeat(64);
        let source = json!({"key":key,"kind":"channel","alias":"news"});
        let original = json!({"sources":[source], "cacheMaxGb":32});
        save_json_state(&settings, &original).unwrap();
        assert!(Settings::require_migrated(&settings).is_err());
        let mut row = json!({"entryKey":"episode","id":"v","positionMs":30,"durationMs":100,"updatedAt":1700000000});
        save_json_state(&history, &json!({"episode":row})).unwrap();
        let capture = || Migration::capture(&writer, &dir, &vault(), 2, |_| Err("unexpected queue".into()));
        let mut state = json!({"raw":{"watch:episode":{"rev":3,"value":{
            "key":"episode","id":"v","positionMs":30,"durationMs":100,"updatedAt":1700000000000u64
        }}}});
        assert!(capture().unwrap().confirm(&state).is_err());
        let slot = format!("source:{key}");
        state["raw"][&slot] = json!({"rev":0,"value":source});
        assert!(capture().unwrap().confirm(&state).is_err());
        state["raw"][&slot]["rev"] = json!(1);
        let confirmed = || capture().unwrap().confirm(&state).unwrap();
        assert!(confirmed().finish(&writer, &dir, &vault(), 3, || Ok(())).is_err());
        assert!(confirmed().finish(&writer, &dir, &vault(), 2, || Err::<(),_>("song error".into())).is_err());
        assert_eq!(load_json_state::<Value>(&settings).unwrap(), Some(original.clone()));
        let stale = confirmed();
        row["positionMs"] = json!(42);
        writer.save_json(&history, &json!({"episode":row}));
        assert!(stale.finish(&writer, &dir, &vault(), 2, || Ok(())).is_err());
        assert!(capture().unwrap().confirm(&state).is_err());
        assert_eq!(load_json_state::<Value>(&history).unwrap().unwrap()["episode"]["positionMs"], 42);
        assert_eq!(load_json_state::<Value>(&settings).unwrap(), Some(original));
        state["raw"]["watch:episode"]["value"]["positionMs"] = json!(42);
        capture().unwrap().confirm(&state).unwrap().finish(&writer, &dir, &vault(), 2, || Ok(())).unwrap();
        assert!(!history.exists());
        Settings::require_migrated(&settings).unwrap();
        assert_eq!(load_json_state::<Value>(&settings).unwrap().unwrap(), json!({"sources":[], "cacheMaxGb":32}));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn locked_local_only_and_quarantined_history_never_authorize_cleanup() {
        let dir = super::super::tests::temp_dir("local-only");
        let writer = UiBackgroundWriter::new();
        let history = dir.join(HISTORY);
        let capture = |status: VaultStatus| Migration::capture(&writer, &dir, &status, 0, |_| Err("queue".into()));
        fs::write(&history, b"partial").unwrap();
        assert!(capture(VaultStatus { locked: true, ..vault() }).is_err());
        assert_eq!(fs::read(&history).unwrap(), b"partial");
        let row = json!({"episode":{"title":"local","id":"v","positionMs":1,"durationMs":3,"updatedAt":1}});
        save_json_state(&history, &row).unwrap();
        assert!(capture(vault()).is_err());
        assert_eq!(load_json_state::<Value>(&history).unwrap(), Some(row));
        let marker = dir.join("watch-history.json.corrupt-123");
        fs::write(&marker, b"recover").unwrap();
        assert!(capture(vault()).is_err());
        assert_eq!(fs::read(marker).unwrap(), b"recover");
        assert!(history.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn mixed_watch_metadata_keeps_recovery_and_restores_edited_songs_after_restart() {
        use crate::liked_songs::{COLLECTIONS, save_collection};

        let dir = super::super::tests::temp_dir("mixed-watch");
        let history = dir.join(HISTORY);
        let original = br#"{"v":{"entryKey":"v","id":"v","positionMs":20,"durationMs":30,"updatedAt":7,"title":"Local","year":2020,"mediaType":"film","genres":["Drama"]}}"#;
        fs::write(&history, original).unwrap();
        let settings = br#"{"bootstrap":["local:1234"]}"#;
        fs::write(dir.join(SETTINGS), settings).unwrap();
        let writer = UiBackgroundWriter::new();
        let capture = |writer: &UiBackgroundWriter| {
            Migration::capture_desktop(writer, &dir, &vault(), 4, |_| Err("unexpected queue".into()))
        };
        let ready = |writer: &UiBackgroundWriter| capture(writer).unwrap().songs_only(&vault()).unwrap();
        let key = SongVault::new("synthetic");
        let song = |id: &str| SavedSongRecord { id: id.into(), title: id.into(), ..Default::default() };
        for name in COLLECTIONS {
            save_collection(&writer, &VaultStatus::default(), None, &dir, name, &[song(name)]).unwrap();
        }
        let other = VaultStatus { owner_public_key: "different".into(), ..vault() };
        let locked = VaultStatus { locked: true, ..vault() };
        assert!(capture(&writer).unwrap().songs_only(&other).is_err());
        assert!(ready(&writer).finish_desktop(&writer, &dir, &locked, 4, &key).is_err());
        assert!(ready(&writer).finish_desktop(&writer, &dir, &other, 4, &key).is_err());
        assert!(ready(&writer).finish_desktop(&writer, &dir, &vault(), 5, &key).is_err());
        assert!(ready(&writer).finish(&writer, &dir, &vault(), 4, || Ok(())).is_err());
        let stale = ready(&writer);
        fs::write(&history, b"{}").unwrap();
        assert!(stale.finish_desktop(&writer, &dir, &vault(), 4, &key).is_err());
        fs::write(&history, original).unwrap();
        assert!(COLLECTIONS.iter().all(|name| dir.join(name).exists()));
        let loaded = ready(&writer).finish_desktop(&writer, &dir, &vault(), 4, &key).unwrap();
        assert_eq!(loaded.recovery_warning, Some(WATCH_RECOVERY));
        for (name, mut items) in COLLECTIONS.into_iter().zip(loaded.collections) {
            assert_eq!(items, [song(name)]);
            items.push(song("edit"));
            save_collection(&writer, &vault(), Some(&key), &dir, name, &items).unwrap();
        }
        let retry = ready(&writer).finish_desktop(&writer, &dir, &vault(), 4, &key).unwrap();
        assert_eq!(retry.recovery_warning, Some(WATCH_RECOVERY));
        drop(writer);
        let restarted = UiBackgroundWriter::new();
        let encrypted = dir.join("liked-songs.json.enc");
        let before = fs::read(&encrypted).unwrap();
        let wrong = SongVault::new("wrong");
        assert!(ready(&restarted).finish_desktop(&restarted, &dir, &vault(), 4, &wrong).is_err());
        assert_eq!(fs::read(&encrypted).unwrap(), before);
        let key = SongVault::new("synthetic");
        let loaded = ready(&restarted).finish_desktop(&restarted, &dir, &vault(), 4, &key).unwrap();
        assert_eq!(loaded.recovery_warning, Some(WATCH_RECOVERY));
        for (name, items) in COLLECTIONS.into_iter().zip(loaded.collections) {
            assert_eq!(items, [song(name), song("edit")]);
            assert!(!dir.join(name).exists());
        }
        let pending = ready(&restarted);
        let bad_path = dir.join("blocked");
        fs::create_dir(&bad_path).unwrap();
        restarted.save_json(&bad_path, &1);
        assert!(pending.finish_desktop(&restarted, &dir, &vault(), 4, &key).is_err());
        drop(restarted);
        let writer = UiBackgroundWriter::new();
        let pending = ready(&writer);
        let marker = dir.join("recent-songs.json.corrupt-1");
        fs::write(&marker, b"recover").unwrap();
        assert!(pending.finish_desktop(&writer, &dir, &vault(), 4, &key).is_err());
        assert_eq!(fs::read(&marker).unwrap(), b"recover");
        assert_eq!(fs::read(history).unwrap(), original);
        assert_eq!(fs::read(dir.join(SETTINGS)).unwrap(), settings);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn queued_wrong_and_missing_receipts_cannot_authorize_removal() {
        let key = "watch:a";
        Migration::acknowledged(key, &json!({"key":key,"rev":1})).unwrap();
        for reply in [json!({"key":key,"rev":1,"queued":true}), json!({"key":"watch:b","rev":1}),
                      json!({"key":key}), json!({"key":key,"rev":0})] {
            assert!(Migration::acknowledged(key, &reply).is_err());
        }
    }
}
