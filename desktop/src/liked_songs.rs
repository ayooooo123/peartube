//! Canonical cross-source Liked Songs and Recent Plays store (`liked-songs.json`
//! and `recent-songs.json` inside `DATA_DIR`), with local-copy-first resolution
//! against the unified `Catalog`.

#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use ring::{aead, hkdf, rand::{SecureRandom, SystemRandom}};
use serde::{Deserialize, Serialize};

use crate::api::SuggestedSong;
use crate::catalog::{Catalog, TrackRow, fold, is_saved, is_yt, monogram, sleeve_hash};
use crate::state_file::load_json_state;
use crate::state_persistence::UiBackgroundWriter;
use crate::worker::VaultStatus;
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
pub fn canonical_song_id(title: &str, artist: &str, album: &str) -> String {
    let norm_title = fold(&strip_feat_credits(title));
    let norm_artist = fold(artist);
    if !norm_artist.is_empty() && !norm_title.is_empty() {
        return format!("sig:{norm_artist}|{norm_title}");
    }
    let norm_album = fold(album);
    if !norm_album.is_empty() && !norm_title.is_empty() {
        return format!("sig:{norm_album}|{norm_title}");
    }
    if !norm_title.is_empty() {
        return format!("title:{norm_title}");
    }
    String::new()
}

/// Canonical song ID with fallback to `external_video_id` or `entry_key` when
/// title/artist metadata is absent.
pub fn canonical_song_id_with_fallback(
    title: &str,
    artist: &str,
    album: &str,
    entry_key: &str,
    external_video_id: &str,
) -> String {
    let primary = canonical_song_id(title, artist, album);
    if !primary.is_empty() {
        return primary;
    }
    let vid = external_video_id.trim();
    if !vid.is_empty() {
        return format!("vid:{vid}");
    }
    let key = entry_key.trim();
    if !key.is_empty() {
        return format!("key:{key}");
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
            &row.album_title,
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
            &song.album,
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
            canonical_song_id(&self.title, &self.artist, &self.album)
        };
        let mut candidates: Vec<&TrackRow> = catalog
            .tracks
            .iter()
            .filter(|row| {
                (!self.entry_key.is_empty() && row.entry.key == self.entry_key)
                    || (!target_id.is_empty()
                        && canonical_song_id(&row.track_name, &row.artist, &row.album_title) == target_id)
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

fn load_collection_at(path: &Path) -> Vec<SavedSongRecord> {
    match load_json_state::<SongCollectionEnvelope>(path) {
        Ok(Some(env)) => {
            let mut seen = HashSet::with_capacity(env.items.len());
            let mut out = Vec::with_capacity(env.items.len());
            for mut item in env.items {
                item.title = item.title.trim().to_string();
                item.artist = item.artist.trim().to_string();
                item.album = item.album.trim().to_string();
                if item.id.trim().is_empty() {
                    item.id = canonical_song_id_with_fallback(
                        &item.title,
                        &item.artist,
                        &item.album,
                        &item.entry_key,
                        &item.external_video_id,
                    );
                }
                if item.id.is_empty() || item.title.is_empty() {
                    continue;
                }
                if item.seed == 0 {
                    item.seed = sleeve_hash(&format!("{}|{}|{}|{}", item.artist, item.album, item.title, item.id));
                    item.hue = item.seed % 360;
                }
                if item.play_count == 0 {
                    item.play_count = 1;
                }
                if seen.insert(item.id.clone()) {
                    out.push(item);
                }
            }
            out
        }
        _ => Vec::new(),
    }
}

pub(crate) const COLLECTIONS: [&str; 2] = ["liked-songs.json", "recent-songs.json"];

/// Device-local songs are not part of account sync. Bind each ciphertext to its
/// collection so a swapped file cannot silently replace the user's likes.
pub struct SongVault(aead::LessSafeKey);

impl SongVault {
    pub fn new(vmk_hex: &str) -> Self {
        let salt = hkdf::Salt::new(hkdf::HKDF_SHA256, b"peartube/desktop/songs/v1");
        let prk = salt.extract(vmk_hex.as_bytes());
        let material = prk.expand(&[], &aead::CHACHA20_POLY1305).expect("fixed key length");
        Self(aead::LessSafeKey::new(aead::UnboundKey::from(material)))
    }

    fn seal(&self, name: &str, mut bytes: Vec<u8>) -> Result<Vec<u8>, String> {
        let mut nonce = [0; aead::NONCE_LEN];
        SystemRandom::new().fill(&mut nonce).map_err(|_| "Cannot generate song nonce")?;
        self.0.seal_in_place_append_tag(
            aead::Nonce::assume_unique_for_key(nonce), aead::Aad::from(name.as_bytes()), &mut bytes,
        ).map_err(|_| "Cannot encrypt songs")?;
        bytes.extend_from_slice(&nonce);
        Ok(bytes)
    }

    fn open(&self, name: &str, mut bytes: Vec<u8>) -> Result<serde_json::Value, String> {
        let offset = bytes.len().checked_sub(aead::NONCE_LEN).ok_or("Missing song nonce")?;
        let (body, nonce) = bytes.split_at_mut(offset);
        let nonce = aead::Nonce::try_assume_unique_for_key(nonce).map_err(|_| "Invalid song nonce")?;
        let opened = self.0.open_in_place(nonce, aead::Aad::from(name.as_bytes()), body)
            .map_err(|_| format!("Cannot authenticate {name}; recovery files retained"))?;
        serde_json::from_slice(opened).map_err(|e| e.to_string())
    }

    fn restore(&self, dir: &Path, name: &str, migrate: bool) -> Result<Vec<SavedSongRecord>, String> {
        let plain = dir.join(name);
        let encrypted = dir.join(format!("{name}.enc"));
        for path in [&plain, &encrypted] {
            crate::state_file::check_state_change(path).map_err(|e| e.to_string())?;
        }
        let legacy = load_json_state::<serde_json::Value>(&plain).map_err(|e| e.to_string())?;
        let exists = encrypted.try_exists().map_err(|e| e.to_string())?;
        let saved = if exists {
            let value = self.open(name, std::fs::read(&encrypted).map_err(|e| e.to_string())?)?;
            if legacy.as_ref().is_some_and(|old| old != &value) {
                return Err(format!("Conflicting copies of {name}; recover them before continuing"));
            }
            value
        } else if let Some(value) = legacy {
            value
        } else {
            return Ok(Vec::new());
        };
        if !saved["items"].is_array() || saved.get("version").is_some_and(|v| v != 1) {
            return Err(format!("Unsupported song collection in {name}"));
        }
        let encoded = if migrate && !exists {
            Some(serde_json::to_vec(&saved).map_err(|e| e.to_string())?)
        } else {
            None
        };
        let envelope: SongCollectionEnvelope = serde_json::from_value(saved).map_err(|e| e.to_string())?;
        if let Some(bytes) = encoded {
            let sealed = self.seal(name, bytes)?;
            crate::state_file::save_json_state_bytes(&encrypted, &sealed).map_err(|e| e.to_string())?;
        }
        Ok(envelope.items)
    }

    pub fn check_existing(&self, dir: &Path) -> Result<(), String> {
        for name in COLLECTIONS {
            self.restore(dir, name, false)?;
        }
        Ok(())
    }

    pub fn unlock(&self, writer: &UiBackgroundWriter, dir: &Path) -> Result<[Vec<SavedSongRecord>; 2], String> {
        writer.drain()?;
        self.check_existing(dir)?;
        let liked = self.restore(dir, COLLECTIONS[0], true)?;
        let recent = self.restore(dir, COLLECTIONS[1], true)?;
        // A missing destination is not a successful readback.
        for name in COLLECTIONS {
            if dir.join(name).try_exists().map_err(|e| e.to_string())?
                && !dir.join(format!("{name}.enc")).try_exists().map_err(|e| e.to_string())?
            {
                return Err(format!("Missing protected copy of {name}"));
            }
        }
        self.check_existing(dir)?;
        writer.purge(COLLECTIONS.iter().map(|name| dir.join(name)).collect())?;
        Ok([liked, recent])
    }
}

pub fn save_collection(
    writer: &UiBackgroundWriter, vault: &VaultStatus, key: Option<&SongVault>,
    dir: &Path, name: &str, items: &[SavedSongRecord],
) -> Result<(), String> {
    #[derive(Serialize)]
    struct Collection<'a> {
        version: u32,
        items: &'a [SavedSongRecord],
    }
    let collection = Collection { version: 1, items };
    if !vault.configured {
        writer.save_personal_json(vault, dir, name, &collection);
    } else if !vault.locked {
        let key = key.ok_or("Unlock the desktop vault to save songs")?;
        let bytes = serde_json::to_vec(&collection).map_err(|e| e.to_string())?;
        writer.save_bytes(dir.join(format!("{name}.enc")), key.seal(name, bytes)?);
    }
    Ok(())
}

pub fn load_liked_songs() -> Vec<SavedSongRecord> {
    load_collection_at(&DATA_DIR.join("liked-songs.json"))
}

pub fn load_recent_songs() -> Vec<SavedSongRecord> {
    load_collection_at(&DATA_DIR.join("recent-songs.json"))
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
    fn song_collections_roundtrip_then_stay_absent_after_vault_purge() {
        let dir = std::env::temp_dir().join(format!("songs-{}-{}", std::process::id(), now_epoch_ms()));
        std::fs::create_dir(&dir).unwrap();
        let writer = UiBackgroundWriter::new();
        let row = mk_track_row("song", "1", "Track", "Artist", "Album", true, 10);
        let songs = [SavedSongRecord::from_track_row(&row).unwrap()];
        let mut vault = VaultStatus::default();
        for name in COLLECTIONS {
            save_collection(&writer, &vault, None, &dir, name, &songs).unwrap();
        }
        assert!(writer.check_pending(&dir).is_err());
        let key = SongVault::new("test-only");
        let restored = key.unlock(&writer, &dir).unwrap();
        assert_eq!(restored[0], songs);
        assert_eq!(restored[1], songs);
        writer.check_pending(&dir).unwrap();
        vault.configured = true;
        for name in COLLECTIONS {
            vault.locked = false;
            save_collection(&writer, &vault, Some(&key), &dir, name, &songs).unwrap();
            vault.locked = true;
            save_collection(&writer, &vault, None, &dir, name, &[]).unwrap();
            writer.drain().unwrap();
            assert!(!dir.join(name).exists());
        }
        assert!(SongVault::new("wrong").unlock(&writer, &dir).is_err());
        assert_eq!(key.unlock(&writer, &dir).unwrap(), restored);
        let marker = dir.join("liked-songs.json.corrupt-123");
        std::fs::write(&marker, b"recover me").unwrap();
        assert!(key.unlock(&writer, &dir).is_err());
        assert_eq!(std::fs::read(marker).unwrap(), b"recover me");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn interrupted_migration_rejects_changed_key_and_conflicts_then_resumes() {
        let dir = std::env::temp_dir().join(format!("song-retry-{}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let writer = UiBackgroundWriter::new();
        let old = SongVault::new("original");
        let changed = SongVault::new("replacement");
        let first = dir.join(COLLECTIONS[0]);
        let second = dir.join(COLLECTIONS[1]);
        let encrypted = dir.join(format!("{}.enc", COLLECTIONS[0]));
        let original = br#"{"version":1,"items":[{"title":"original"}]}"#;
        for path in [&first, &second] {
            std::fs::write(path, original).unwrap();
        }
        old.restore(&dir, COLLECTIONS[0], true).unwrap();
        let protected = std::fs::read(&encrypted).unwrap();
        assert!(changed.check_existing(&dir).is_err());
        assert!(changed.unlock(&writer, &dir).is_err());
        assert_eq!(std::fs::read(&first).unwrap(), original);
        std::fs::write(&first, br#"{"version":1,"items":[]}"#).unwrap();
        assert!(old.unlock(&writer, &dir).is_err());
        assert_eq!(std::fs::read(&encrypted).unwrap(), protected);
        assert_eq!(std::fs::read(&second).unwrap(), original);
        std::fs::write(&first, original).unwrap();
        let restored = old.unlock(&writer, &dir).unwrap();
        assert_eq!(restored[0][0].title, "original");
        assert_eq!(restored[1][0].title, "original");
        assert!(!first.exists() && !second.exists());
        assert_eq!(std::fs::read(&encrypted).unwrap(), protected);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn canonical_song_id_matches_across_feat_variants() {
        let base = canonical_song_id("Midnight City", "M83", "Hurry Up, We're Dreaming");
        let paren = canonical_song_id("Midnight City (feat. Big Black Delta)", "M83", "");
        let bracket = canonical_song_id("Midnight City [ft. Big Black Delta]", "m83", "Single");
        let trailing = canonical_song_id("Midnight City feat. Big Black Delta", "M83", "");
        let featuring = canonical_song_id("Midnight City (Featuring Someone)", "M83", "");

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
            id: canonical_song_id("Nude", "Radiohead", "In Rainbows"),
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
}
