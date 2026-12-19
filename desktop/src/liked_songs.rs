//! Canonical cross-source Liked Songs and Recent Plays store (`liked-songs.json`
//! and `recent-songs.json` inside `DATA_DIR`), with local-copy-first resolution
//! against the unified `Catalog`.

#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::api::SuggestedSong;
use crate::catalog::{Catalog, TrackRow, fold, is_saved, is_yt, monogram, sleeve_hash};
use crate::worker::VaultStatus;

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

fn decode_collection(bytes: &[u8]) -> std::io::Result<Vec<SavedSongRecord>> {
    let env = serde_json::from_slice::<SongCollectionEnvelope>(bytes)?;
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
    Ok(out)
}

/// A closed list is empty for display, but has no file it can overwrite.
#[derive(Default)]
pub struct SongList {
    path: Option<PathBuf>,
    items: Vec<SavedSongRecord>,
}

impl std::ops::Deref for SongList {
    type Target = [SavedSongRecord];

    fn deref(&self) -> &Self::Target {
        &self.items
    }
}

impl SongList {
    fn open(path: PathBuf) -> Self {
        let items = match std::fs::read(&path) {
            Ok(bytes) => decode_collection(&bytes),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(err) => Err(err),
        };
        match items {
            Ok(items) => Self { path: Some(path), items },
            Err(err) => {
                eprintln!("PearTube: cannot load {}: {err}; leaving it untouched", path.display());
                Self::default()
            }
        }
    }

    pub fn edit<T>(&mut self, change: impl FnOnce(&mut Vec<SavedSongRecord>) -> T) -> Option<T> {
        let path = self.path.as_deref()?;
        let result = change(&mut self.items);
        save_collection_at(path, &self.items);
        Some(result)
    }
}

/// The first known channel owns the original files. Other channels never open
/// that owner's likes, recent plays or queue. An empty marker reserves files
/// whose owner could not be established before a switch.
pub fn library_folder(root: &Path, channel: &str) -> std::io::Result<PathBuf> {
    use std::io::Write;

    if !channel.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(std::io::Error::other("invalid library channel"));
    }
    let channel = channel.to_ascii_lowercase();
    let owner = root.join("library-owner");
    match std::fs::File::create_new(&owner) {
        Ok(mut file) => {
            file.write_all(channel.as_bytes())?;
            file.sync_all()?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(err),
    }
    if channel.is_empty() || std::fs::read_to_string(owner)? == channel {
        Ok(root.to_path_buf())
    } else {
        Ok(root.join("libraries").join(channel))
    }
}

/// Only the worker knows which node it opened after migration and legacy adoption.
pub fn open_song_lists(root: &Path, vault: &VaultStatus) -> (SongList, SongList) {
    if vault.configured && vault.locked {
        return Default::default();
    }
    (SongList::open(root.join("liked-songs.json")), SongList::open(root.join("recent-songs.json")))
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
    fn active_vault_controls_song_edits_across_unlock_and_restart() {
        let root = std::env::temp_dir().join(format!("peartube-song-lock-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let tracker = root.join("trackers/linked");
        std::fs::create_dir_all(&tracker).unwrap();
        std::fs::write(tracker.join("vault.enc"), b"legacy").unwrap();
        let record = |id: &str| SavedSongRecord { id: id.into(), title: id.into(), ..Default::default() };
        let plain = VaultStatus::default();
        let (mut liked, mut recent) = open_song_lists(&root, &plain);
        liked.edit(|items| toggle_liked(items, record("liked"))).unwrap();
        recent.edit(|items| record_recent(items, record("played"))).unwrap();

        let mut vault = VaultStatus { configured: true, locked: true, ..Default::default() };
        let (mut liked, mut recent) = open_song_lists(&root, &vault);
        assert!(liked.is_empty() && recent.is_empty());
        assert!(liked.edit(|items| toggle_liked(items, record("blocked"))).is_none());
        assert!(recent.edit(|items| record_recent(items, record("blocked"))).is_none());

        vault.locked = false;
        let (mut liked, mut recent) = open_song_lists(&root, &vault);
        liked.edit(|items| toggle_liked(items, record("new-like"))).unwrap();
        recent.edit(|items| record_recent(items, record("new-play"))).unwrap();
        let (liked, recent) = open_song_lists(&root, &vault);
        assert_eq!(liked.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["new-like", "liked"]);
        assert_eq!(recent.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["new-play", "played"]);

        let broken = root.join("liked-songs.json");
        std::fs::write(&broken, b"{").unwrap();
        let (mut liked, _) = open_song_lists(&root, &plain);
        assert!(liked.edit(|items| restore_liked(items, record("undo"))).is_none());
        assert_eq!(std::fs::read(&broken).unwrap(), b"{");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn switching_library_keeps_each_channels_likes_and_recent_plays_on_restart() {
        let root = std::env::temp_dir().join(format!("peartube-song-owner-{}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let vault = VaultStatus::default();
        for channel in ["AA", "BB"] {
            let dir = library_folder(&root, channel).unwrap();
            let (mut liked, mut recent) = open_song_lists(&dir, &vault);
            assert!(liked.is_empty() && recent.is_empty());
            let item = SavedSongRecord { id: channel.into(), title: channel.into(), ..Default::default() };
            liked.edit(|items| toggle_liked(items, item.clone())).unwrap();
            recent.edit(|items| record_recent(items, item)).unwrap();
        }
        for channel in ["aa", "bb"] {
            let dir = library_folder(&root, channel).unwrap();
            let (liked, recent) = open_song_lists(&dir, &vault);
            assert_eq!(liked[0].id, channel.to_uppercase());
            assert_eq!(recent[0].id, channel.to_uppercase());
        }
        std::fs::remove_dir_all(root).unwrap();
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
