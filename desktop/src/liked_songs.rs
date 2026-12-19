//! Canonical cross-source Liked Songs and Recent Plays store (`liked-songs.json`
//! and `recent-songs.json` inside `DATA_DIR`), with local-copy-first resolution
//! against the unified `Catalog`.

#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::api::SuggestedSong;
use crate::catalog::{Catalog, TrackRow, fold, is_saved, is_yt, monogram, sleeve_hash};
use crate::worker::DATA_DIR;

const MAX_RECENT_SONGS: usize = 36;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn starts_with_feat_keyword(s: &str) -> bool {
    let trimmed = s.trim_start();
    let low = trimmed.to_ascii_lowercase();
    for kw in ["featuring", "feat.", "feat", "ft.", "ft"] {
        if let Some(rest) = low.strip_prefix(kw) {
            if kw.ends_with('.')
                || rest.is_empty()
                || rest.starts_with(|c: char| !c.is_alphanumeric())
            {
                return true;
            }
        }
    }
    false
}

/// Strips `(feat. ...)`, `[ft. ...]`, `(featuring ...)`, and trailing `feat. ...` /
/// `ft. ...` / `featuring ...` credits from a song title so library, Soulseek, and
/// streaming metadata unify cleanly.
pub fn strip_feat_credits(title: &str) -> String {
    let chars: Vec<char> = title.chars().collect();
    let mut out = String::with_capacity(title.len());
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '(' || ch == '[' {
            let close = if ch == '(' { ')' } else { ']' };
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == close) {
                let inner: String = chars[i + 1..i + 1 + rel_end].iter().collect();
                if starts_with_feat_keyword(&inner) {
                    i += rel_end + 2;
                    continue;
                }
            }
        }
        out.push(ch);
        i += 1;
    }

    // Strip unparenthesized trailing `feat.` / `ft.` / `featuring` clause.
    let mut cut_at: Option<usize> = None;
    for (byte_idx, ch) in out.char_indices() {
        if ch.is_whitespace() {
            let after_ws = &out[byte_idx + ch.len_utf8()..];
            if starts_with_feat_keyword(after_ws) {
                cut_at = Some(byte_idx);
                break;
            }
        }
    }
    if let Some(idx) = cut_at {
        out.truncate(idx);
    }

    let trimmed = out.trim();
    if trimmed.is_empty() {
        title.trim().to_string()
    } else {
        trimmed.to_string()
    }
}

/// Canonical cross-source song identity so starring a streamed track stays starred
/// once a local or swarm copy enters the library, and vice versa.
pub fn canonical_song_id(title: &str, artist: &str) -> String {
    canonical_song_id_with_fallback(title, artist, "", "")
}

/// The song id every client gives a song (spec/song-id-vectors.json): `sig:<artist>|<title>`
/// when both fold to text (the album never counts), else `vid:<video id>`, else
/// `key:<entry key>`, else `title:<title>`, else empty.
pub fn canonical_song_id_with_fallback(
    title: &str,
    artist: &str,
    entry_key: &str,
    external_video_id: &str,
) -> String {
    let norm_title = fold(&strip_feat_credits(title));
    let norm_artist = fold(artist);
    if !norm_artist.is_empty() && !norm_title.is_empty() {
        return format!("sig:{norm_artist}|{norm_title}");
    }
    let vid = external_video_id.trim();
    if !vid.is_empty() {
        return format!("vid:{vid}");
    }
    let key = entry_key.trim();
    if !key.is_empty() {
        return format!("key:{key}");
    }
    if !norm_title.is_empty() {
        return format!("title:{norm_title}");
    }
    String::new()
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SavedSongRecord {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_key: String,
    pub entry_key: String,
    pub art_url: String,
    pub external_video_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub external_stream_source: Option<String>,
    pub hue: u32,
    pub seed: u32,
    pub timestamp_ms: u64,
    pub play_count: u32,
}

impl SavedSongRecord {
    /// The Account Sync record of a liked song: metadata only, so every device can list it and find a copy.
    pub fn to_like_account_value(&self) -> Value {
        let mut value = json!({
            "id": self.id,
            "title": self.title,
            "artist": self.artist,
            "album": self.album,
            "albumKey": self.album_key,
            "entryKey": self.entry_key,
            "artUrl": self.art_url,
            "externalVideoId": self.external_video_id,
            "likedAt": self.timestamp_ms,
        });
        if let Some(source) = self.external_stream_source.as_deref().filter(|s| !s.is_empty()) {
            value["externalStreamSource"] = json!(source);
        }
        value
    }

    /// Reads an Account Sync like record ([`Self::to_like_account_value`]).
    pub fn from_like_account_value(value: &Value) -> Option<Self> {
        let mut record: Self = serde_json::from_value(value.clone()).ok()?;
        record.timestamp_ms = value.get("likedAt").and_then(Value::as_u64).unwrap_or(0);
        normalize_record(record)
    }

    pub fn monogram_text(&self) -> String {
        let src = if self.album.trim().is_empty() {
            &self.title
        } else {
            &self.album
        };
        monogram(src)
    }

    pub fn from_track_row(row: &TrackRow) -> Option<Self> {
        let id = canonical_song_id_with_fallback(
            &row.track_name,
            &row.artist,
            &row.entry.key,
            "",
        );
        if id.is_empty() || row.track_name.trim().is_empty() {
            return None;
        }
        Some(Self {
            id,
            title: row.track_name.trim().to_string(),
            artist: row.artist.trim().to_string(),
            album: row.album_title.trim().to_string(),
            album_key: row.album_key.trim().to_string(),
            entry_key: row.entry.key.trim().to_string(),
            art_url: String::new(),
            external_video_id: String::new(),
            external_stream_source: None,
            hue: row.hue,
            seed: row.seed,
            timestamp_ms: now_epoch_ms(),
            play_count: 1,
        })
    }

    pub fn from_suggested_song(song: &SuggestedSong) -> Option<Self> {
        let entry_key = format!("discover:{}", song.id);
        let id = canonical_song_id_with_fallback(&song.title, &song.artist, &entry_key, "");
        if id.is_empty() || song.title.trim().is_empty() {
            return None;
        }
        let seed = sleeve_hash(&format!("{}|{}|{}|{}", song.artist, song.album, song.title, song.id));
        Some(Self {
            id,
            title: song.title.trim().to_string(),
            artist: song.artist.trim().to_string(),
            album: song.album.trim().to_string(),
            album_key: String::new(),
            entry_key,
            art_url: song.art_url.trim().to_string(),
            external_video_id: String::new(),
            external_stream_source: Some(discover_provider(&song.id).into()),
            hue: seed % 360,
            seed,
            timestamp_ms: now_epoch_ms(),
            play_count: 1,
        })
    }

    /// Resolves this saved song against `catalog`, preferring saved local
    /// non-YouTube copies first over remote or `yt:` stream copies.
    pub fn resolve_in_catalog<'a>(&self, catalog: &'a Catalog) -> Option<&'a TrackRow> {
        let target_id = if !self.id.is_empty() {
            self.id.clone()
        } else {
            canonical_song_id(&self.title, &self.artist)
        };
        let mut candidates: Vec<&TrackRow> = catalog
            .tracks
            .iter()
            .filter(|row| {
                (!self.entry_key.is_empty() && row.entry.key == self.entry_key)
                    || (!target_id.is_empty()
                        && canonical_song_id(&row.track_name, &row.artist) == target_id)
            })
            .collect();
        if candidates.is_empty() {
            return None;
        }
        candidates.sort_by(|a, b| {
            is_saved(&b.entry)
                .cmp(&is_saved(&a.entry))
                .then_with(|| (!is_yt(&b.entry)).cmp(&(!is_yt(&a.entry))))
                .then_with(|| {
                    (!self.entry_key.is_empty() && b.entry.key == self.entry_key)
                        .cmp(&(!self.entry_key.is_empty() && a.entry.key == self.entry_key))
                })
                .then_with(|| b.entry.size.cmp(&a.entry.size))
        });
        candidates.into_iter().next()
    }

    pub fn to_suggested_song(&self) -> SuggestedSong {
        // The player resolves audio by artist/title. Carry the account key,
        // not a hash or provider id, through the persisted playback queue.
        SuggestedSong {
            id: format!("saved-{}", self.id),
            title: self.title.clone(),
            artist: self.artist.clone(),
            album: self.album.clone(),
            duration_secs: 0,
            art_url: self.art_url.clone(),
            preview_url: String::new(),
        }
    }
}

#[derive(Serialize, Deserialize)]
struct SongCollectionEnvelope {
    #[serde(default = "default_version")]
    version: u32,
    #[serde(default)]
    items: Vec<SavedSongRecord>,
}

fn default_version() -> u32 {
    1
}

pub fn discover_provider(raw: &str) -> &'static str {
    if raw.starts_with("dz:") {
        "Deezer"
    } else if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
        "iTunes"
    } else {
        "Discover"
    }
}

fn normalize_record(mut item: SavedSongRecord) -> Option<SavedSongRecord> {
    item.id = liked_song_id(&item.id, &item);
    finish_record(item)
}

fn finish_record(mut item: SavedSongRecord) -> Option<SavedSongRecord> {
    if item.external_stream_source.as_deref() == Some("Discover") && !item.external_video_id.is_empty() {
        let raw = std::mem::take(&mut item.external_video_id);
        item.external_stream_source = Some(discover_provider(&raw).into());
        item.entry_key = format!("discover:{raw}");
    }
    item.title = item.title.trim().to_string();
    item.artist = item.artist.trim().to_string();
    item.album = item.album.trim().to_string();
    if item.id.is_empty() || item.title.is_empty() {
        return None;
    }
    if item.seed == 0 {
        item.seed = sleeve_hash(&format!("{}|{}|{}|{}", item.artist, item.album, item.title, item.id));
        item.hue = item.seed % 360;
    }
    if item.play_count == 0 {
        item.play_count = 1;
    }
    Some(item)
}

fn decode_collection(bytes: &[u8], mut migrated: impl FnMut(&str, &str)) -> Vec<SavedSongRecord> {
    let Ok(env) = serde_json::from_slice::<SongCollectionEnvelope>(bytes) else {
        return Vec::new();
    };
    let mut seen = HashSet::with_capacity(env.items.len());
    let mut out = Vec::with_capacity(env.items.len());
    for mut item in env.items {
        let old = std::mem::take(&mut item.id);
        item.id = liked_song_id(&old, &item);
        if old.starts_with("sig:") && old != item.id && !item.id.is_empty() && !item.title.trim().is_empty() {
            migrated(&old, &item.id);
        }
        let Some(item) = finish_record(item) else { continue };
        if seen.insert(item.id.clone()) {
            out.push(item);
        }
    }
    out
}

fn load_collection_at(path: &Path) -> Vec<SavedSongRecord> {
    std::fs::read(path)
        .ok()
        .map(|b| decode_collection(&b, |_, _| {}))
        .unwrap_or_default()
}

fn save_collection_at(path: &Path, items: &[SavedSongRecord]) {
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let tmp = path.with_extension("json.tmp");
    let env = SongCollectionEnvelope {
        version: 1,
        items: items.to_vec(),
    };
    if let Ok(bytes) = serde_json::to_vec(&env)
        && std::fs::write(&tmp, bytes).is_ok()
    {
        let _ = std::fs::rename(&tmp, path);
    }
}

pub fn load_recent_songs() -> Vec<SavedSongRecord> {
    load_collection_at(&DATA_DIR.join("recent-songs.json"))
}

pub fn save_recent_songs(items: &[SavedSongRecord]) {
    save_collection_at(&DATA_DIR.join("recent-songs.json"), items);
}

/// Toggles `record` in `items`. Returns `(added, removed_record)` so the UI can
/// show a non-blocking Undo toast on removal.
pub fn toggle_liked(
    items: &mut Vec<SavedSongRecord>,
    mut record: SavedSongRecord,
) -> (bool, Option<SavedSongRecord>) {
    // Match the filled heart's entry-key fallback too. An older title fold
    // (e.g. ø → o) can leave a different but still live account key.
    let existing = items.iter().position(|r| r.id == record.id).or_else(|| {
        if record.entry_key.is_empty() {
            return None;
        }
        items.iter().position(|r| r.entry_key == record.entry_key)
    });
    if let Some(pos) = existing {
        let removed = items.remove(pos);
        (false, Some(removed))
    } else {
        if record.timestamp_ms == 0 {
            record.timestamp_ms = now_epoch_ms();
        }
        items.insert(0, record);
        (true, None)
    }
}

/// Legacy desktop signatures folded both halves differently (e.g. Søng → song).
/// Title and artist fully specify a signature. Never rederive a video or entry id
/// from metadata which may no longer include the original key.
fn liked_song_id(id: &str, item: &SavedSongRecord) -> String {
    let id = id.trim();
    let older = id.is_empty() || id.starts_with("song:") || id.starts_with("sig:");
    if !older {
        return id.to_string();
    }
    let current = canonical_song_id_with_fallback(
        &item.title,
        &item.artist,
        &item.entry_key,
        &item.external_video_id,
    );
    if current.is_empty() { id.to_string() } else { current }
}

/// Account Sync key of one liked song.
pub fn like_account_key(id: &str) -> String {
    format!("like:{id}")
}

/// One library account write: a put of `value`, or a delete when it is `None`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LibraryWrite {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<Value>,
    #[serde(skip)]
    seq: u64,
}

/// The library's account writes (`like:<song id>`): one at a time, in the order they were made, each kept on disk
/// until the account confirms it. An unlike stays a pending delete until then, so a merge that still finds the like
/// on the account cannot bring it back ([`apply_liked_plan`]). A later write for the same key replaces the waiting
/// one and goes out after the one in flight.
#[derive(Debug, Default)]
pub struct LibraryWrites {
    channel: String,
    path: Option<std::path::PathBuf>,
    pending: Vec<LibraryWrite>,
    in_flight: bool,
    retrying: bool,
    seq: u64,
    #[cfg(test)]
    persists: std::cell::Cell<usize>,
}

impl LibraryWrites {
    /// The writes still waiting in `path`, or none.
    pub fn load_at(path: std::path::PathBuf) -> Self {
        let pending: Vec<LibraryWrite> = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        // Never enqueue during recovery: persisting a prefix could lose the rest on interruption.
        // Loaded writes have sequence zero; replacements start at one.
        Self {
            path: Some(path),
            pending,
            ..Self::default()
        }
    }

    // Bind pre-account files once, before a link can replace the active worker. Never move a
    // queue into another channel: even an explicit import copies only the current likes.
    fn open_at(root: &Path, channel: &str) -> std::io::Result<Self> {
        if channel.is_empty() || !channel.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(std::io::Error::other("invalid library channel"));
        }
        let channel = channel.to_ascii_lowercase();
        let marker = root.join("library-owner");
        match std::fs::OpenOptions::new().create_new(true).write(true).open(&marker) {
            Ok(mut file) => {
                use std::io::Write;
                file.write_all(channel.as_bytes())?;
                file.sync_all()?;
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(err),
        }
        let dir = if std::fs::read_to_string(marker)? == channel {
            root.to_path_buf()
        } else {
            root.join("libraries").join(&channel)
        };
        let mut writes = Self::load_at(dir.join("library-writes.json"));
        writes.channel = channel;
        Ok(writes)
    }

    pub fn reserve_previous(channel: Option<&str>) -> std::io::Result<()> {
        if let Some(channel) = channel {
            Self::open(channel)?;
        } else {
            // With no verified prior identity, leave legacy files unclaimed rather than
            // assigning them to the replacement on its first start.
            match std::fs::File::create_new(DATA_DIR.join("library-owner")) {
                Ok(file) => file.sync_all()?,
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
        }
        Ok(())
    }

    pub fn open(channel: &str) -> std::io::Result<Self> {
        Self::open_at(&DATA_DIR, channel)
    }

    pub fn channel(&self) -> &str {
        &self.channel
    }

    pub fn revision(&self) -> u64 {
        self.seq
    }

    pub fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn load_likes(&mut self, import: &[SavedSongRecord]) -> Vec<SavedSongRecord> {
        let Some(path) = self.path.as_ref() else { return Vec::new() };
        let mut migrated = false;
        let before = self.pending.len();
        let mut songs = std::fs::read(path.with_file_name("liked-songs.json"))
            .map(|bytes| decode_collection(&bytes, |old, current| {
                migrated = true;
                // The old album signature might be another device's valid artist
                // signature. Cancel only a stale local put for this same song.
                // Only apply_liked_plan sees the remote value and can retire it.
                self.pending.retain(|write| {
                    write.key.strip_prefix("like:") != Some(old)
                        || write.value.as_ref().and_then(SavedSongRecord::from_like_account_value)
                            .is_none_or(|record| record.id != current)
                });
            }))
            .unwrap_or_default();
        if before != self.pending.len() {
            self.persist();
        }
        if migrated || !import.is_empty() {
            songs.retain(|r| !self.pending.iter().any(|w| w.value.is_none() && w.key.strip_prefix("like:") == Some(r.id.as_str())));
            let mut ids: HashSet<_> = songs.iter().map(|r| r.id.clone()).collect();
            songs.extend(import.iter().filter(|r| ids.insert(r.id.clone()) && !self.waits(&like_account_key(&r.id))).cloned());
            self.save_likes(&songs);
        }
        songs
    }

    pub fn save_likes(&self, items: &[SavedSongRecord]) {
        if let Some(path) = self.path.as_ref() {
            save_collection_at(&path.with_file_name("liked-songs.json"), items);
        }
    }

    /// Whether a write of `key` waits for the account.
    pub fn waits(&self, key: &str) -> bool {
        self.pending.iter().any(|w| w.key == key)
    }

    /// Records a put of `value`, or a delete when it is `None`, of `key`.
    pub fn enqueue(&mut self, key: String, value: Option<Value>) {
        self.seq += 1;
        let write = LibraryWrite {
            key,
            value,
            seq: self.seq,
        };
        match self.pending.iter_mut().find(|w| w.key == write.key) {
            Some(held) => *held = write,
            None => self.pending.push(write),
        }
        self.persist();
    }

    /// Queue the device-only likes together, without replacing an outstanding local edit.
    pub fn enqueue_import(&mut self, songs: &[SavedSongRecord], upload: &[String]) {
        if upload.is_empty() {
            return;
        }
        let mut available: std::collections::HashMap<_, _> = songs.iter().map(|song| (song.id.as_str(), song)).collect();
        for write in &self.pending {
            if let Some(id) = write.key.strip_prefix("like:") {
                available.remove(id);
            }
        }
        let before = self.seq;
        for id in upload {
            if let Some(song) = available.remove(id.as_str()) {
                self.seq += 1;
                self.pending.push(LibraryWrite {
                    key: like_account_key(id),
                    value: Some(song.to_like_account_value()),
                    seq: self.seq,
                });
            }
        }
        if self.seq != before {
            self.persist();
        }
    }

    /// The next write to send, unless one is out already. [`Self::finish`] reports how it went.
    pub fn next(&mut self) -> Option<LibraryWrite> {
        if self.in_flight {
            return None;
        }
        let next = self.pending.first().cloned()?;
        self.in_flight = true;
        Some(next)
    }

    /// Ends the write `next` returned. One the account took leaves the queue, unless a later write of its key
    /// replaced it; that one goes out next.
    pub fn finish(&mut self, sent: &LibraryWrite, ok: bool) {
        // A failed attempt still owns the slot until its one timer expires.
        if ok {
            self.in_flight = false;
            self.retrying = false;
            self.pending.retain(|w| !(w.key == sent.key && w.seq == sent.seq));
            self.persist();
        } else if self.retrying && self.pending.len() > 1 {
            // Keep the rejected edit durable, but let another key take the next slot.
            self.pending.rotate_left(1);
            self.retrying = false;
            self.persist();
        } else {
            self.retrying = true;
        }
    }

    pub fn retry_ready(&mut self) {
        self.in_flight = false;
    }

    fn persist(&self) {
        let Some(path) = &self.path else { return };
        #[cfg(test)]
        self.persists.set(self.persists.get() + 1);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let tmp = path.with_extension("json.tmp");
        if let Ok(bytes) = serde_json::to_vec(&self.pending)
            && std::fs::write(&tmp, bytes).is_ok()
        {
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

/// Applies an Account Sync Liked Songs plan. Returns whether `items` changed. A record the device holds keeps
/// its sleeve colour and play count. A song whose own write still waits for the account keeps what this device
/// last did to it, so a pending unlike never shows the song liked again.
pub fn apply_liked_plan(
    items: &mut Vec<SavedSongRecord>,
    put: &[Value],
    remove: &[String],
    writes: &mut LibraryWrites,
) -> bool {
    let put: Vec<&Value> = put
        .iter()
        .filter(|v| !writes.waits(&like_account_key(v.get("id").and_then(Value::as_str).unwrap_or(""))))
        .collect();
    let drop: HashSet<&str> = remove
        .iter()
        .map(String::as_str)
        .filter(|id| !writes.waits(&like_account_key(id)))
        .collect();
    if put.is_empty() && drop.is_empty() {
        return false;
    }
    items.retain(|r| !drop.contains(r.id.as_str()));
    for value in put {
        let Some(mut record) = SavedSongRecord::from_like_account_value(value) else {
            continue;
        };
        if let Some(old) = value["id"].as_str().filter(|old| old.starts_with("sig:") && *old != record.id) {
            // A second device can still advertise the retired alias. It must
            // not undo a pending unlike or override the canonical record.
            if drop.contains(record.id.as_str())
                || writes.waits(&like_account_key(&record.id))
                || items.iter().any(|r| r.id == record.id)
            {
                writes.enqueue(like_account_key(old), None);
                continue;
            }
            // Remote-only: save the canonical song first. The next merge
            // can retire its alias and reconcile the canonical timestamp.
        }
        if let Some(pos) = items.iter().position(|r| r.id == record.id) {
            let held = items.remove(pos);
            record.hue = held.hue;
            record.seed = held.seed;
            record.play_count = held.play_count;
        }
        items.push(record);
    }
    items.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
    true
}

pub fn restore_liked(items: &mut Vec<SavedSongRecord>, record: SavedSongRecord) {
    if items.iter().any(|r| r.id == record.id) {
        return;
    }
    items.insert(0, record);
    items.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms));
}

pub fn record_recent(items: &mut Vec<SavedSongRecord>, mut record: SavedSongRecord) {
    if record.id.is_empty() || record.title.trim().is_empty() {
        return;
    }
    if let Some(pos) = items.iter().position(|r| r.id == record.id) {
        let prev = items.remove(pos);
        if record.art_url.is_empty() {
            record.art_url = prev.art_url;
        }
        if record.album.is_empty() {
            record.album = prev.album;
        }
        if record.album_key.is_empty() {
            record.album_key = prev.album_key;
        }
        if record.entry_key.is_empty() {
            record.entry_key = prev.entry_key;
        }
        if record.external_video_id.is_empty() {
            record.external_video_id = prev.external_video_id;
        }
        record.play_count = prev.play_count.saturating_add(1);
    } else {
        record.play_count = record.play_count.max(1);
    }
    record.timestamp_ms = now_epoch_ms();
    items.insert(0, record);
    items.truncate(MAX_RECENT_SONGS);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::Entry;

    /// The song id rule every client shares, read at run time from the checkout's spec/song-id-vectors.json.
    fn song_id_vectors() -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../spec/song-id-vectors.json");
        let text = std::fs::read_to_string(&path);
        assert!(text.is_ok(), "spec/song-id-vectors.json holds the cases every client reads");
        serde_json::from_str(&text.unwrap_or_default()).unwrap_or_default()
    }

    #[test]
    fn discover_account_records_keep_provider_ids_out_of_youtube() {
        for (raw, provider) in [("12345678901", "iTunes"), ("dz:123", "Deezer")] {
            let song = SuggestedSong { id: raw.into(), title: "Dawn".into(), artist: "Band".into(), ..Default::default() };
            let record = SavedSongRecord::from_suggested_song(&song).expect("discover like");
            let account = record.to_like_account_value();
            assert_eq!(account["externalVideoId"], "");
            assert_eq!(account["externalStreamSource"], provider);
            assert_eq!(account["entryKey"], format!("discover:{raw}"));
            assert_eq!(account["id"], "sig:band|dawn");
            let legacy = SavedSongRecord::from_like_account_value(&json!({
                "id": "sig:band|dawn", "title": "Dawn", "artist": "Band",
                "externalVideoId": raw, "externalStreamSource": "Discover"
            })).expect("old desktop record");
            assert_eq!(legacy.entry_key, record.entry_key);
            assert_eq!(legacy.external_stream_source, record.external_stream_source);
            assert!(legacy.external_video_id.is_empty());
        }
    }

    fn writes_file(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("peartube-library-writes-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir.join("library-writes.json")
    }

    const DAWN: &str = "like:sig:test band|dawn";
    const DUSK: &str = "like:sig:test band|dusk";

    #[test]
    fn a_rejected_like_cannot_starve_another_song() {
        let mut writes = LibraryWrites::load_at(writes_file("rejected"));
        writes.enqueue(DAWN.into(), None);
        writes.enqueue(DUSK.into(), None);
        for _ in 0..3 {
            let sent = writes.next().expect("pending");
            let ok = sent.key == DUSK;
            writes.finish(&sent, ok);
            if !ok {
                writes.retry_ready();
            }
        }
        assert!(writes.waits(DAWN));
        assert!(!writes.waits(DUSK));
    }

    #[test]
    fn an_artistless_like_synced_without_its_video_id_keeps_its_id_after_a_reload() {
        let stored = SavedSongRecord {
            id: "vid:AbC_12-xyz9".into(),
            title: "Dawn".into(),
            entry_key: "k:dawn".into(),
            ..SavedSongRecord::default()
        };
        let path = writes_file("reload").with_file_name("liked-songs.json");
        save_collection_at(&path, &[stored]);
        let ids: Vec<String> = load_collection_at(&path).into_iter().map(|r| r.id).collect();
        assert_eq!(ids, vec!["vid:AbC_12-xyz9".to_string()]);
    }

    #[test]
    fn an_unlike_whose_delete_failed_stays_unliked_across_a_reload_until_the_account_takes_it() {
        let path = writes_file("failed-delete");
        let mut first = LibraryWrites::load_at(path.clone());
        first.enqueue(DAWN.into(), None);
        let sent = first.next().expect("the delete goes out");
        first.finish(&sent, false);

        let mut reloaded = LibraryWrites::load_at(path);
        assert!(reloaded.waits(DAWN));
        let from_account = json!({ "id": "sig:test band|dawn", "title": "Dawn", "artist": "Test Band" });
        let mut items = Vec::new();
        apply_liked_plan(&mut items, &[from_account], &[], &mut reloaded);
        assert!(items.is_empty(), "the account still holding the like does not bring it back");

        let retry = reloaded.next().expect("the delete goes out again");
        assert_eq!((retry.key.as_str(), retry.value.is_none()), (DAWN, true));
        reloaded.finish(&retry, true);
        assert!(!reloaded.waits(DAWN));
        assert!(reloaded.next().is_none());
    }

    #[test]
    fn outage_holds_one_retry_slot_until_recovery_or_replacement() {
        let path = writes_file("retry-slot");
        let root = path.parent().expect("root");
        std::fs::create_dir_all(root).expect("library");
        let mut writes = LibraryWrites::open_at(root, "aaaa").expect("old");
        writes.enqueue(DAWN.into(), None);
        let sent = writes.next().expect("first attempt");
        writes.finish(&sent, false);
        for i in 0..24 {
            writes.enqueue(format!("like:key:{i}"), None);
            assert!(writes.next().is_none(), "an edit started another retry before the timer fired");
        }
        writes.retry_ready();
        let retry = writes.next().expect("timer releases one retry");
        assert_eq!(retry.key, DAWN);
        assert!(writes.next().is_none());
        writes.finish(&retry, true);
        let second = writes.next().expect("continue after success");
        assert_eq!(second.key, "like:key:0");
        writes.finish(&second, false);
        let mut replacement = LibraryWrites::open_at(root, "bbbb").expect("new");
        replacement.enqueue(DUSK.into(), None);
        assert_eq!(replacement.next().expect("independent session").key, DUSK);
        let restored = LibraryWrites::open_at(root, "aaaa").expect("return");
        assert!(!restored.waits(DAWN));
        assert!(restored.waits("like:key:0"));
    }

    #[test]
    fn import_persists_one_snapshot_and_preserves_a_pending_unlike() {
        let path = writes_file("batch");
        let mut writes = LibraryWrites::load_at(path.clone());
        writes.enqueue(DAWN.into(), None);
        let before = writes.persists.get();
        let songs: Vec<_> = ["dawn", "dusk", "night"].into_iter().map(|title| SavedSongRecord {
            id: format!("sig:test band|{title}"),
            title: title.into(),
            ..Default::default()
        }).collect();
        let upload: Vec<_> = songs.iter().map(|song| song.id.clone()).collect();
        writes.enqueue_import(&songs, &upload);
        assert_eq!(writes.persists.get(), before + 1);
        let restored = LibraryWrites::load_at(path);
        assert_eq!(restored.pending.len(), 3);
        assert_eq!(restored.pending[0].key, DAWN);
        assert!(restored.pending[0].value.is_none());
        for (write, song) in restored.pending[1..].iter().zip(&songs[1..]) {
            assert_eq!(write.key, like_account_key(&song.id));
            assert_eq!(write.value, Some(song.to_like_account_value()));
        }
        writes.enqueue_import(&songs, &upload);
        assert_eq!(writes.persists.get(), before + 1);
    }

    #[test]
    fn album_signature_migration_preserves_an_independent_tagged_like() {
        let path = writes_file("album-collision");
        let root = path.parent().expect("library root");
        let local = SavedSongRecord {
            id: "sig:metallica|enter sandman".into(),
            title: "Enter Sandman".into(),
            album: "Metallica".into(),
            entry_key: "untagged".into(),
            ..Default::default()
        };
        let tagged = SavedSongRecord {
            artist: "Metallica".into(),
            entry_key: "tagged".into(),
            ..local.clone()
        };
        save_collection_at(&root.join("liked-songs.json"), std::slice::from_ref(&local));
        let mut writes = LibraryWrites::open_at(root, "aaaa").expect("upgrade");
        writes.enqueue(like_account_key(&local.id), Some(local.to_like_account_value()));
        let mut songs = writes.load_likes(&[]);
        assert_eq!(songs[0].id, "key:untagged");
        apply_liked_plan(&mut songs, &[tagged.to_like_account_value()], &[], &mut writes);
        assert!(songs.iter().any(|r| r.id == tagged.id && r.entry_key == tagged.entry_key));
        assert!(!writes.waits(&like_account_key(&tagged.id)));
        assert_eq!(songs.len(), 2);
    }

    #[test]
    fn one_toggle_removes_the_pre_upgrade_like_after_restart() {
        let path = writes_file("upgrade");
        let root = path.parent().expect("library root");
        for (title, old) in [("Søng", "song"), ("Łódź", "lodz")] {
            let saved = SavedSongRecord {
                id: format!("sig:band|{old}"),
                title: title.into(),
                artist: "Band".into(),
                entry_key: format!("entry:{old}"),
                ..Default::default()
            };
            save_collection_at(&root.join("liked-songs.json"), std::slice::from_ref(&saved));
            let mut library = LibraryWrites::open_at(root, "aaaa").expect("upgrade");
            let mut songs = library.load_likes(&[]);
            let current = SavedSongRecord { id: canonical_song_id(title, "Band"), ..saved.clone() };
            let canonical = current.id.clone();
            assert_eq!(songs[0].to_like_account_value()["id"], canonical);
            let mut account = std::collections::HashMap::from([(like_account_key(&saved.id), saved.to_like_account_value())]);
            library.enqueue(like_account_key(&canonical), Some(songs[0].to_like_account_value()));
            apply_liked_plan(&mut songs, &[saved.to_like_account_value()], &[], &mut library);
            while let Some(write) = library.next() {
                if let Some(value) = &write.value {
                    account.insert(write.key.clone(), value.clone());
                } else {
                    account.remove(&write.key);
                }
                library.finish(&write, true);
            }
            assert_eq!(account.keys().collect::<Vec<_>>(), vec![&like_account_key(&canonical)]);
            let (added, removed) = toggle_liked(&mut songs, current);
            assert!(!added, "{title} was already liked");
            assert_eq!(removed.map(|r| r.id), Some(canonical.clone()));
            library.save_likes(&songs);
            library.enqueue(like_account_key(&canonical), None);
            let mut restarted = LibraryWrites::open_at(root, "aaaa").expect("restart");
            assert!(restarted.load_likes(&[]).is_empty());
            let mut merged = Vec::new();
            apply_liked_plan(&mut merged, &[saved.to_like_account_value()], &[], &mut restarted);
            assert!(merged.is_empty(), "a stale alias must not restore an unlike");
            let delete = restarted.next().expect("pending unlike");
            assert!(delete.value.is_none());
            account.remove(&delete.key);
            restarted.finish(&delete, true);
            let stale = restarted.next().expect("retire reappearing alias");
            assert_eq!(stale.key, like_account_key(&saved.id));
            assert!(stale.value.is_none());
            restarted.finish(&stale, true);
            assert!(account.is_empty());
            assert!(LibraryWrites::open_at(root, "aaaa").expect("restart").load_likes(&[]).is_empty());
        }
    }

    #[test]
    fn replacement_isolates_likes_and_pending_writes_even_after_restart() {
        let path = writes_file("replacement");
        let root = path.parent().expect("synthetic root");
        std::fs::create_dir_all(root).expect("create synthetic root");
        let mut old = LibraryWrites::open_at(root, "aaaa").expect("first channel");
        let song = SavedSongRecord { id: "vid:old".into(), title: "Dawn".into(), ..Default::default() };
        old.save_likes(std::slice::from_ref(&song));
        old.enqueue("like:old-delete".into(), None);
        let sent = old.next().expect("old write in flight");
        let mut new = LibraryWrites::open_at(root, "bbbb").expect("replacement");
        assert!(new.load_likes(&[]).is_empty());
        assert!(!new.has_pending());
        old.finish(&sent, false);
        let mut restarted = LibraryWrites::open_at(root, "bbbb").expect("restart");
        assert!(restarted.load_likes(&[]).is_empty());
        assert!(!restarted.has_pending());
        let mut restored = LibraryWrites::open_at(root, "aaaa").expect("restore old channel");
        assert!(restored.waits("like:old-delete"));
        let previous = restored.load_likes(&[]);
        assert_eq!(previous[0].id, song.id);
        assert_eq!(restarted.load_likes(&previous)[0].id, song.id);
        assert!(!restarted.has_pending(), "explicit import never transfers deletes");
    }

    #[test]
    fn loading_pending_deletes_never_replaces_the_durable_queue() {
        use std::os::unix::fs::MetadataExt;

        let path = writes_file("restart");
        let mut writes = LibraryWrites::load_at(path.clone());
        writes.enqueue(DAWN.into(), None);
        writes.enqueue(DUSK.into(), None);
        // Keep the original open so an atomic replacement cannot reuse its inode.
        let original = std::fs::File::open(&path).expect("saved queue");
        drop(LibraryWrites::load_at(path.clone()));
        assert_eq!(
            std::fs::metadata(&path).expect("queue after startup").ino(),
            original.metadata().expect("original queue").ino(),
            "a crash during startup must never leave a partially replayed queue on disk"
        );
        let mut restarted = LibraryWrites::load_at(path.clone());
        let first = restarted.next().expect("first pending delete");
        assert_eq!(first.key, DAWN);
        restarted.finish(&first, true);
        let mut recovered = LibraryWrites::load_at(path);
        assert!(!recovered.waits(DAWN));
        let second = recovered.next().expect("second pending delete");
        assert_eq!(second.key, DUSK);
        assert!(second.value.is_none());
    }

    #[test]
    fn two_unlikes_made_together_both_reach_the_account_when_the_first_delete_fails() {
        let mut writes = LibraryWrites::load_at(writes_file("two-unlikes"));
        writes.enqueue(DAWN.into(), None);
        let first = writes.next().expect("the first delete goes out");
        writes.enqueue(DUSK.into(), None);
        assert!(writes.next().is_none(), "one write is out at a time");
        writes.finish(&first, false);
        writes.retry_ready();

        let mut sent = Vec::new();
        while let Some(w) = writes.next() {
            sent.push(w.key.clone());
            writes.finish(&w, true);
        }
        assert_eq!(sent, vec![DAWN.to_string(), DUSK.to_string()], "neither delete is lost");
    }

    #[test]
    fn a_like_made_while_its_unlike_is_going_out_goes_out_after_it() {
        let mut writes = LibraryWrites::load_at(writes_file("like-after-unlike"));
        writes.enqueue(DAWN.into(), None);
        let unlike = writes.next().expect("the delete goes out");
        writes.enqueue(DAWN.into(), Some(json!({ "id": "sig:test band|dawn", "title": "Dawn" })));
        writes.finish(&unlike, true);

        let like = writes.next().expect("the like goes out after the delete");
        assert_eq!((like.key.as_str(), like.value.is_some()), (DAWN, true));
        writes.finish(&like, true);
        assert!(writes.next().is_none());
    }

    fn mk_track_row(key: &str, id: &str, title: &str, artist: &str, album: &str, local: bool, size: u64) -> TrackRow {
        TrackRow {
            entry: Entry {
                key: key.to_string(),
                id: id.to_string(),
                title: album.to_string(),
                size,
                local,
                cached_bytes: if local { size } else { 0 },
                ..Entry::default()
            },
            album_key: "album:test".to_string(),
            album_title: album.to_string(),
            artist: artist.to_string(),
            track_no: "01".to_string(),
            track_name: title.to_string(),
            hue: 180,
            seed: 42,
            monogram: "TE".to_string(),
            is_yt: id.starts_with("yt:"),
            saved: local,
        }
    }

    #[test]
    fn song_ids_match_the_shared_vectors() {
        let vectors = song_id_vectors();
        for row in vectors["ids"].as_array().unwrap() {
            let s = |k: &str| row[k].as_str().unwrap();
            let id = canonical_song_id_with_fallback(s("title"), s("artist"), s("entryKey"), s("videoId"));
            assert_eq!(id, s("id"), "{}", s("case"));
        }
    }

    #[test]
    fn likes_stored_under_an_older_id_rule_move_to_the_current_id() {
        let vectors = song_id_vectors();
        for row in vectors["migrations"].as_array().unwrap() {
            let s = |k: &str| row["stored"][k].as_str().unwrap().to_string();
            let stored = SavedSongRecord {
                id: s("id"),
                title: s("title"),
                artist: s("artist"),
                album: s("album"),
                entry_key: s("entryKey"),
                external_video_id: s("externalVideoId"),
                ..SavedSongRecord::default()
            };
            let id = normalize_record(stored).map(|r| r.id);
            assert_eq!(id.as_deref(), row["id"].as_str(), "{}", row["case"]);
        }
    }

    #[test]
    fn canonical_song_id_matches_across_feat_variants() {
        let base = canonical_song_id("Midnight City", "M83");
        let paren = canonical_song_id("Midnight City (feat. Big Black Delta)", "M83");
        let bracket = canonical_song_id("Midnight City [ft. Big Black Delta]", "m83");
        let trailing = canonical_song_id("Midnight City feat. Big Black Delta", "M83");
        let featuring = canonical_song_id("Midnight City (Featuring Someone)", "M83");

        assert_eq!(base, "sig:m83|midnight city");
        assert_eq!(base, paren);
        assert_eq!(base, bracket);
        assert_eq!(base, trailing);
        assert_eq!(base, featuring);
    }

    #[test]
    fn resolve_in_catalog_prefers_local_non_yt_copy() {
        let remote_yt = mk_track_row(
            "k-yt-remote",
            "yt:abc123",
            "Nude",
            "Radiohead",
            "In Rainbows",
            false,
            4_200_000,
        );
        let local_yt = mk_track_row(
            "k-yt-local",
            "yt:abc123",
            "Nude",
            "Radiohead",
            "In Rainbows",
            true,
            4_200_000,
        );
        let local_flac = mk_track_row(
            "k-flac-local",
            "mb:in-rainbows:s01e03",
            "Nude (feat. Strings)",
            "Radiohead",
            "In Rainbows",
            true,
            32_000_000,
        );

        let catalog = Catalog {
            tracks: vec![remote_yt, local_yt, local_flac],
            ..Catalog::default()
        };

        let saved = SavedSongRecord {
            id: canonical_song_id("Nude", "Radiohead"),
            title: "Nude".to_string(),
            artist: "Radiohead".to_string(),
            album: "In Rainbows".to_string(),
            entry_key: "k-yt-remote".to_string(),
            ..SavedSongRecord::default()
        };

        let resolved = saved.resolve_in_catalog(&catalog);
        assert!(resolved.is_some());
        if let Some(row) = resolved {
            assert_eq!(row.entry.key, "k-flac-local");
            assert!(row.saved);
            assert!(!row.is_yt);
        }
    }

    #[test]
    fn account_liked_plan_adds_other_devices_likes_and_drops_their_unlikes() {
        let held = SavedSongRecord {
            id: "sig:delete|payback".into(),
            title: "Payback".into(),
            artist: "Delete".into(),
            hue: 7,
            seed: 7,
            timestamp_ms: 100,
            play_count: 3,
            ..SavedSongRecord::default()
        };
        let unliked = SavedSongRecord {
            id: "sig:delete|formula".into(),
            title: "Formula".into(),
            artist: "Delete".into(),
            timestamp_ms: 90,
            ..SavedSongRecord::default()
        };
        let from_phone = SavedSongRecord {
            id: "sig:delete|orbit".into(),
            title: "Orbit".into(),
            artist: "Delete".into(),
            album: "Lift".into(),
            timestamp_ms: 300,
            ..SavedSongRecord::default()
        };
        let refreshed = SavedSongRecord {
            album: "Lift".into(),
            timestamp_ms: 200,
            ..held.clone()
        };
        let plan: crate::worker::AccountMergePlan = serde_json::from_value(json!({
            "likedSongs": {
                "put": [from_phone.to_like_account_value(), refreshed.to_like_account_value()],
                "remove": [unliked.id.clone()],
                "upload": ["sig:delete|local"]
            }
        }))
        .expect("AccountMergePlan");
        let mut items = vec![held, unliked];

        assert!(apply_liked_plan(
            &mut items,
            &plan.liked_songs.put,
            &plan.liked_songs.remove,
            &mut LibraryWrites::default()
        ));

        let ids: Vec<&str> = items.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, vec!["sig:delete|orbit", "sig:delete|payback"]);
        assert_eq!((items[0].album.as_str(), items[0].timestamp_ms), ("Lift", 300));
        assert_eq!((items[1].hue, items[1].play_count, items[1].album.as_str()), (7, 3, "Lift"));
        assert_eq!(plan.liked_songs.upload, vec!["sig:delete|local".to_string()]);
    }
}
