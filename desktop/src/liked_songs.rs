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
        let id = canonical_song_id_with_fallback(
            &song.title,
            &song.artist,
            &format!("discover-song:{}", song.id),
            &song.id,
        );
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
            entry_key: String::new(),
            art_url: song.art_url.trim().to_string(),
            external_video_id: song.id.trim().to_string(),
            external_stream_source: Some("Discover".to_string()),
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
        let fallback_id = if !self.external_video_id.is_empty() {
            self.external_video_id.clone()
        } else {
            format!("saved-{:x}", sleeve_hash(&self.id))
        };
        SuggestedSong {
            id: fallback_id,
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

fn normalize_record(mut item: SavedSongRecord) -> Option<SavedSongRecord> {
    item.title = item.title.trim().to_string();
    item.artist = item.artist.trim().to_string();
    item.album = item.album.trim().to_string();
    // A record saved under an older id rule takes the current id of its fields.
    let id = canonical_song_id_with_fallback(
        &item.title,
        &item.artist,
        &item.entry_key,
        &item.external_video_id,
    );
    if !id.is_empty() {
        item.id = id;
    }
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

fn decode_collection(bytes: &[u8]) -> Vec<SavedSongRecord> {
    let Ok(env) = serde_json::from_slice::<SongCollectionEnvelope>(bytes) else {
        return Vec::new();
    };
    let mut seen = HashSet::with_capacity(env.items.len());
    let mut out = Vec::with_capacity(env.items.len());
    for item in env.items.into_iter().filter_map(normalize_record) {
        if seen.insert(item.id.clone()) {
            out.push(item);
        }
    }
    out
}

fn load_collection_at(path: &Path) -> Vec<SavedSongRecord> {
    std::fs::read(path)
        .ok()
        .map(|b| decode_collection(&b))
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

pub fn load_liked_songs() -> Vec<SavedSongRecord> {
    load_collection_at(&DATA_DIR.join("liked-songs.json"))
}

pub fn save_liked_songs(items: &[SavedSongRecord]) {
    save_collection_at(&DATA_DIR.join("liked-songs.json"), items);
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
    if let Some(pos) = items.iter().position(|r| r.id == record.id) {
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

/// Account Sync key of one liked song.
pub fn like_account_key(id: &str) -> String {
    format!("like:{id}")
}

/// Applies an Account Sync Liked Songs plan. Returns whether `items` changed. A record the device holds keeps
/// its sleeve colour and play count.
pub fn apply_liked_plan(items: &mut Vec<SavedSongRecord>, put: &[Value], remove: &[String]) -> bool {
    if put.is_empty() && remove.is_empty() {
        return false;
    }
    let drop: HashSet<&str> = remove.iter().map(String::as_str).collect();
    items.retain(|r| !drop.contains(r.id.as_str()));
    for value in put {
        let Some(mut record) = SavedSongRecord::from_like_account_value(value) else {
            continue;
        };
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
        let vectors: Value = serde_json::from_str(include_str!("../../spec/song-id-vectors.json")).unwrap();
        for row in vectors["ids"].as_array().unwrap() {
            let s = |k: &str| row[k].as_str().unwrap();
            let id = canonical_song_id_with_fallback(s("title"), s("artist"), s("entryKey"), s("videoId"));
            assert_eq!(id, s("id"), "{}", s("case"));
        }
    }

    #[test]
    fn likes_stored_under_an_older_id_rule_move_to_the_current_id() {
        let vectors: Value = serde_json::from_str(include_str!("../../spec/song-id-vectors.json")).unwrap();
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

        assert!(apply_liked_plan(&mut items, &plan.liked_songs.put, &plan.liked_songs.remove));

        let ids: Vec<&str> = items.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, vec!["sig:delete|orbit", "sig:delete|payback"]);
        assert_eq!((items[0].album.as_str(), items[0].timestamp_ms), ("Lift", 300));
        assert_eq!((items[1].hue, items[1].play_count, items[1].album.as_str()), (7, 3, "Lift"));
        assert_eq!(plan.liked_songs.upload, vec!["sig:delete|local".to_string()]);
    }
}
