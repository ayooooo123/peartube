//! Music queue state machine, persistence (`music-state.json`), and headless
//! audio playback using `player::AppleBackend::new()` (no NSView or transparent
//! window required).

#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_channel::mpsc::{UnboundedReceiver, unbounded};
use peartube::personal_files::{load_file, save_file};
use peartube::soundfont;
use peartube::worker::{AccountMusicStatePlan, DATA_DIR, Entry};
use player::{AppleBackend, AudioOutputMode, Event, Player, PlayerOptions, State};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::catalog::{AlbumTile, Catalog, TrackRow, fold, monogram, sleeve_hash, track_name, track_no};
use crate::liked_songs::{SavedSongRecord, canonical_song_id_with_fallback};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RepeatMode {
    #[default]
    Off,
    All,
    One,
}

impl RepeatMode {
    pub fn cycle(self) -> Self {
        match self {
            RepeatMode::Off => RepeatMode::All,
            RepeatMode::All => RepeatMode::One,
            RepeatMode::One => RepeatMode::Off,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            RepeatMode::Off => "Repeat off",
            RepeatMode::All => "Repeat all",
            RepeatMode::One => "Repeat one",
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "all" => RepeatMode::All,
            "one" => RepeatMode::One,
            _ => RepeatMode::Off,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            RepeatMode::Off => "off",
            RepeatMode::All => "all",
            RepeatMode::One => "one",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrackItem {
    pub entry: Entry,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub album_key: String,
    pub hue: u32,
    pub seed: u32,
    pub monogram: String,
    pub track_no: String,
}

impl TrackItem {
    pub fn from_album(album: &AlbumTile) -> Vec<TrackItem> {
        album
            .items
            .iter()
            .map(|item| {
                let artist = item
                    .entry
                    .music
                    .as_ref()
                    .and_then(|m| m.artist.as_deref())
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| album.artist.clone());
                TrackItem {
                    entry: item.entry.clone(),
                    title: track_name(&item.entry),
                    artist,
                    album: album.album.clone(),
                    album_key: album.key.clone(),
                    hue: album.hue,
                    seed: album.seed,
                    monogram: album.monogram.clone(),
                    track_no: track_no(&item.entry),
                }
            })
            .collect()
    }

    pub fn from_track_row(row: &TrackRow) -> TrackItem {
        TrackItem {
            entry: row.entry.clone(),
            title: row.track_name.clone(),
            artist: row.artist.clone(),
            album: row.album_title.clone(),
            album_key: row.album_key.clone(),
            hue: row.hue,
            seed: row.seed,
            monogram: row.monogram.clone(),
            track_no: row.track_no.clone(),
        }
    }

    /// Why this track cannot open, or `None` when it can. The engine sends no stream URL for library
    /// tracks: they play over IPC, by their key.
    pub fn open_error(&self) -> Option<&'static str> {
        if self.entry.locked {
            Some("Subscriber pass needed: paste this channel's peartube://access/… pass in Add to library.")
        } else if self.entry.stream_url.is_empty() && !peartube::media_source::is_p2p_entry(&self.entry) {
            Some("This track has no local stream URL yet.")
        } else {
            None
        }
    }

    pub fn from_entry(entry: &Entry) -> TrackItem {
        let title = track_name(entry);
        let artist = entry
            .music
            .as_ref()
            .and_then(|m| m.artist.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_default();
        let album = if !entry.base_title.trim().is_empty() {
            entry.base_title.clone()
        } else {
            entry.title.clone()
        };
        let seed = sleeve_hash(&format!("{}\n{}", fold(&artist), fold(&album)));
        TrackItem {
            entry: entry.clone(),
            title,
            artist,
            album: album.clone(),
            album_key: format!("album:{}", entry.series_key),
            hue: seed % 360,
            seed,
            monogram: monogram(&album),
            track_no: track_no(entry),
        }
    }

    pub fn to_saved_song_record(&self) -> Option<SavedSongRecord> {
        let is_discover = self.entry.key.starts_with("discover-song:");
        let ext_vid = self
            .entry
            .key
            .strip_prefix("discover-song:")
            .unwrap_or("")
            .to_string();
        let entry_key = if is_discover {
            String::new()
        } else {
            self.entry.key.trim().to_string()
        };
        let id = canonical_song_id_with_fallback(
            &self.title,
            &self.artist,
            &self.album,
            &entry_key,
            &ext_vid,
        );
        if id.is_empty() || self.title.trim().is_empty() {
            return None;
        }
        Some(SavedSongRecord {
            id,
            title: self.title.trim().to_string(),
            artist: self.artist.trim().to_string(),
            album: self.album.trim().to_string(),
            album_key: self.album_key.trim().to_string(),
            entry_key,
            art_url: String::new(),
            external_video_id: ext_vid,
            external_stream_source: is_discover.then(|| "Discover".to_string()),
            hue: self.hue,
            seed: self.seed,
            timestamp_ms: now_epoch_ms(),
            play_count: 1,
        })
    }

    /// Resolves a `SavedSongRecord` to a local/catalog `TrackItem` when present
    /// in `catalog` (preferring saved non-YouTube local copies).
    pub fn from_saved_song(record: &SavedSongRecord, catalog: &Catalog) -> Option<TrackItem> {
        record.resolve_in_catalog(catalog).map(TrackItem::from_track_row)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PreviousAction {
    Restart,
    Track,
    None,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MusicQueue {
    pub queue: Vec<TrackItem>,
    pub order: Vec<usize>,
    pub index: usize,
    pub source_label: String,
    pub shuffle: bool,
    pub repeat: RepeatMode,
    pub paused_for_video: bool,
    pub saved_position_ms: u64,
    pub saved_duration_ms: u64,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub finished: bool,
    #[serde(skip)]
    pub pending_remote: Option<AccountMusicStatePlan>,
    #[serde(skip)]
    failed_skips: u8,
    /// The user tapped the current track, so it shows its own error instead of giving way.
    #[serde(skip)]
    tapped: bool,
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn normalize_ts_ms(ts: u64) -> u64 {
    if (1_000_000_000..100_000_000_000).contains(&ts) {
        ts.saturating_mul(1000)
    } else {
        ts
    }
}

fn remap_remote_order(
    remote_order: &[usize],
    remote_index: usize,
    orig_to_new: &[Option<usize>],
    items: &[TrackItem],
    track_key: &str,
) -> (Vec<usize>, usize) {
    let mut new_order = Vec::with_capacity(items.len());
    let mut seen = HashSet::with_capacity(items.len());
    for &orig in remote_order {
        if let Some(Some(mapped)) = orig_to_new.get(orig)
            && seen.insert(*mapped)
        {
            new_order.push(*mapped);
        }
    }
    for idx in 0..items.len() {
        if seen.insert(idx) {
            new_order.push(idx);
        }
    }
    let target_q = remote_order
        .get(remote_index)
        .and_then(|&orig| orig_to_new.get(orig).copied().flatten());
    let new_index = target_q
        .and_then(|q| new_order.iter().position(|&idx| idx == q))
        .or_else(|| {
            (!track_key.is_empty()).then(|| {
                new_order
                    .iter()
                    .position(|&q| items[q].entry.key == track_key)
            })?
        })
        .unwrap_or_else(|| remote_index.min(new_order.len().saturating_sub(1)));
    (new_order, new_index)
}

fn default_seed() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9e37_79b9_7f4a_7c15)
}

/// Failed tracks that shuffle skips in a row before it stops on the error, as Android's MAX_SHUFFLE_SKIPS.
const MAX_FAILED_SKIPS: u8 = 5;

fn shuffle_slice(slice: &mut [usize], mut seed: u64) {
    if slice.len() <= 1 {
        return;
    }
    if seed == 0 {
        seed = 0x9e37_79b9_7f4a_7c15;
    }
    // Fisher-Yates using xorshift64*
    for i in (1..slice.len()).rev() {
        seed ^= seed >> 12;
        seed ^= seed << 25;
        seed ^= seed >> 27;
        let rnd = seed.wrapping_mul(0x2545_f491_4f6c_dd1d);
        let j = (rnd as usize) % (i + 1);
        slice.swap(i, j);
    }
}

impl MusicQueue {
    pub fn load() -> Self {
        Self::load_from(&DATA_DIR)
    }

    fn load_from(dir: &Path) -> Self {
        let mut loaded: Self = load_file(&dir.join("music-state.json")).unwrap_or_default();
        // Ephemeral /v1/discover/stream/ tokens never survive a relay restart; drop them on load
        // so reopening the app never shows a dead 404 player.
        let before = loaded.queue.len();
        loaded
            .queue
            .retain(|t| !t.entry.stream_url.contains("/v1/discover/stream/"));
        if loaded.queue.len() != before {
            loaded.order.clear();
            loaded.index = 0;
            loaded.saved_position_ms = 0;
        }
        // Rewrite any persisted ephemeral blob-server port to the stable /v1/blob origin
        // carried on downloadUrl so Play works immediately even before the first catalog poll.
        loaded.refresh_entries(&[], None);
        loaded.sanitize();
        loaded
    }

    pub fn save(&self) {
        self.save_in(&DATA_DIR);
    }

    fn save_in(&self, dir: &Path) {
        let _ = save_file(&dir.join("music-state.json"), self);
    }

    fn sanitize(&mut self) {
        self.updated_at = normalize_ts_ms(self.updated_at);
        let len = self.queue.len();
        self.order.retain(|&idx| idx < len);
        if len == 0 {
            self.order.clear();
            self.index = 0;
            self.paused_for_video = false;
            return;
        }
        if self.order.is_empty() {
            self.order = (0..len).collect();
        }
        if self.index >= self.order.len() {
            self.index = 0;
        }
    }

    pub fn has_list(&self) -> bool {
        !self.order.is_empty() && !self.queue.is_empty()
    }

    pub fn current(&self) -> Option<&TrackItem> {
        let q_idx = *self.order.get(self.index)?;
        self.queue.get(q_idx)
    }

    pub fn position_label(&self) -> String {
        if self.order.is_empty() {
            "0 of 0".to_string()
        } else {
            format!("{} of {}", self.index + 1, self.order.len())
        }
    }

    pub fn played_items(&self) -> Vec<(usize, &TrackItem)> {
        self.order
            .iter()
            .enumerate()
            .take(self.index)
            .filter_map(|(o_idx, &q_idx)| self.queue.get(q_idx).map(|t| (o_idx, t)))
            .collect()
    }

    pub fn up_next(&self) -> Vec<(usize, &TrackItem)> {
        if self.index + 1 >= self.order.len() {
            return Vec::new();
        }
        self.order
            .iter()
            .enumerate()
            .skip(self.index + 1)
            .filter_map(|(o_idx, &q_idx)| self.queue.get(q_idx).map(|t| (o_idx, t)))
            .collect()
    }

    /// `Some(true)` is a Shuffle button: every track is mixed and any of them can come first, so
    /// `start_index` is not used. With `None` a tapped row keeps its place in front.
    pub fn play_list(
        &mut self,
        items: Vec<TrackItem>,
        start_index: usize,
        source_label: impl Into<String>,
        shuffle_override: Option<bool>,
    ) -> Option<&TrackItem> {
        self.play_list_with_seed(items, start_index, source_label, shuffle_override, default_seed())
    }

    pub fn play_list_with_seed(
        &mut self,
        items: Vec<TrackItem>,
        start_index: usize,
        source_label: impl Into<String>,
        shuffle_override: Option<bool>,
        seed: u64,
    ) -> Option<&TrackItem> {
        if items.is_empty() {
            return None;
        }
        let start = start_index.min(items.len() - 1);
        if let Some(shuf) = shuffle_override {
            self.shuffle = shuf;
        }
        self.queue = items;
        self.source_label = source_label.into();
        self.paused_for_video = false;
        self.finished = false;
        self.pending_remote = None;
        self.failed_skips = 0;
        self.tapped = shuffle_override != Some(true);
        self.saved_position_ms = 0;
        self.saved_duration_ms = 0;
        self.updated_at = now_epoch_ms();

        self.order = (0..self.queue.len()).collect();
        self.index = 0;
        if shuffle_override == Some(true) {
            shuffle_slice(&mut self.order, seed);
        } else if self.shuffle {
            self.order.swap(0, start);
            shuffle_slice(&mut self.order[1..], seed);
        } else {
            self.index = start;
        }
        self.current()
    }

    /// `skip_failed` for a track that the player has open. A track that plays resets the count.
    pub fn skip_failed_track(&mut self, state: &State) -> bool {
        if state.error.is_some() {
            return self.skip_failed();
        }
        if !state.position.is_zero() {
            self.failed_skips = 0;
        }
        false
    }

    /// Moves on when the current track failed while shuffle is on. Returns `true` if the next
    /// track must open. After `MAX_FAILED_SKIPS` in a row it stays on the failed track, so being
    /// offline never runs through the whole library.
    pub fn skip_failed(&mut self) -> bool {
        let has_next = self.index + 1 < self.order.len()
            || (self.repeat == RepeatMode::All && self.order.len() > 1);
        if !self.shuffle || self.tapped || !has_next || self.failed_skips >= MAX_FAILED_SKIPS {
            return false;
        }
        self.failed_skips += 1;
        self.next(false).is_some()
    }

    /// Inserts `items` right after the currently playing track.
    /// Returns `true` if the queue was empty and playback should start now.
    pub fn play_next(&mut self, items: Vec<TrackItem>, fallback_source: impl Into<String>) -> bool {
        if items.is_empty() {
            return false;
        }
        if !self.has_list() {
            self.play_list(items, 0, fallback_source, None);
            return true;
        }
        let base = self.queue.len();
        let count = items.len();
        self.queue.extend(items);
        let insert_at = (self.index + 1).min(self.order.len());
        let new_indices = base..(base + count);
        self.order.splice(insert_at..insert_at, new_indices);
        self.finished = false;
        self.pending_remote = None;
        self.updated_at = now_epoch_ms();
        false
    }

    /// Appends `items` to the end of `Up next`.
    /// Returns `true` if the queue was empty and playback should start now.
    pub fn play_last(&mut self, items: Vec<TrackItem>, fallback_source: impl Into<String>) -> bool {
        if items.is_empty() {
            return false;
        }
        if !self.has_list() {
            self.play_list(items, 0, fallback_source, None);
            return true;
        }
        let base = self.queue.len();
        let count = items.len();
        self.queue.extend(items);
        self.order.extend(base..(base + count));
        self.finished = false;
        self.pending_remote = None;
        self.updated_at = now_epoch_ms();
        false
    }

    pub fn next(&mut self, from_ended: bool) -> Option<&TrackItem> {
        if !self.has_list() {
            return None;
        }
        self.tapped = false;
        self.paused_for_video = false;
        self.pending_remote = None;
        self.updated_at = now_epoch_ms();
        if from_ended && self.repeat == RepeatMode::One {
            self.finished = false;
            self.saved_position_ms = 0;
            return self.current();
        }
        if self.index + 1 < self.order.len() {
            self.index += 1;
            self.finished = false;
            self.saved_position_ms = 0;
            self.current()
        } else if self.repeat == RepeatMode::All {
            self.index = 0;
            self.finished = false;
            self.saved_position_ms = 0;
            self.current()
        } else {
            self.finished = true;
            self.saved_position_ms = 0;
            None
        }
    }

    pub fn previous(&mut self, current_pos_ms: u64) -> PreviousAction {
        if !self.has_list() {
            return PreviousAction::None;
        }
        self.paused_for_video = false;
        self.finished = false;
        self.pending_remote = None;
        self.updated_at = now_epoch_ms();
        if current_pos_ms > 3_000 {
            self.saved_position_ms = 0;
            return PreviousAction::Restart;
        }
        if self.index > 0 {
            self.index -= 1;
            self.saved_position_ms = 0;
            PreviousAction::Track
        } else if self.repeat == RepeatMode::All && self.order.len() > 1 {
            self.index = self.order.len() - 1;
            self.saved_position_ms = 0;
            PreviousAction::Track
        } else {
            self.saved_position_ms = 0;
            PreviousAction::Restart
        }
    }

    pub fn jump_to_order(&mut self, order_idx: usize) -> Option<&TrackItem> {
        if order_idx >= self.order.len() {
            return None;
        }
        self.index = order_idx;
        self.tapped = true;
        self.paused_for_video = false;
        self.finished = false;
        self.pending_remote = None;
        self.saved_position_ms = 0;
        self.updated_at = now_epoch_ms();
        self.current()
    }

    /// Rule 14: Shuffle is a switch. On: tracks after the current one come mixed.
    /// Off: the original list order comes back after this track.
    pub fn toggle_shuffle(&mut self) {
        self.toggle_shuffle_with_seed(default_seed());
    }

    pub fn toggle_shuffle_with_seed(&mut self, seed: u64) {
        self.shuffle = !self.shuffle;
        self.updated_at = now_epoch_ms();
        if !self.has_list() {
            return;
        }
        let Some(&cur_q) = self.order.get(self.index) else {
            return;
        };
        if self.shuffle {
            if self.index + 1 < self.order.len() {
                shuffle_slice(&mut self.order[self.index + 1..], seed);
            }
        } else {
            self.order = (0..self.queue.len()).collect();
            self.index = cur_q.min(self.order.len().saturating_sub(1));
        }
    }

    pub fn cycle_repeat(&mut self) {
        self.repeat = self.repeat.cycle();
        self.updated_at = now_epoch_ms();
    }

    pub fn remove_at(&mut self, order_idx: usize) -> bool {
        if order_idx >= self.order.len() {
            return false;
        }
        self.order.remove(order_idx);
        self.updated_at = now_epoch_ms();
        if self.order.is_empty() {
            self.queue.clear();
            self.index = 0;
            self.source_label.clear();
            self.paused_for_video = false;
            self.finished = true;
            return true;
        }
        if order_idx < self.index {
            self.index -= 1;
        } else if self.index >= self.order.len() {
            self.index = self.order.len() - 1;
        }
        true
    }

    pub fn clear_up_next(&mut self) {
        if !self.has_list() {
            return;
        }
        self.order.truncate(self.index + 1);
        self.updated_at = now_epoch_ms();
    }

    pub fn pause_for_video(&mut self, position_ms: u64, duration_ms: u64) {
        if !self.has_list() {
            return;
        }
        self.paused_for_video = true;
        self.saved_position_ms = position_ms;
        if duration_ms > 0 {
            self.saved_duration_ms = duration_ms;
        }
        self.updated_at = now_epoch_ms();
    }

    pub fn clear_paused_for_video(&mut self) {
        self.paused_for_video = false;
        self.finished = false;
        self.updated_at = now_epoch_ms();
    }

    pub fn stop(&mut self) {
        self.queue.clear();
        self.order.clear();
        self.index = 0;
        self.source_label.clear();
        self.paused_for_video = false;
        self.finished = true;
        self.pending_remote = None;
        self.saved_position_ms = 0;
        self.saved_duration_ms = 0;
        self.updated_at = now_epoch_ms();
    }

    pub fn stamp_updated_at(&mut self) {
        self.updated_at = now_epoch_ms();
    }

    pub fn to_account_music_state(&self, position_ms: u64) -> Value {
        let track_key = self
            .current()
            .map(|t| t.entry.key.clone())
            .unwrap_or_default();
        let queue_keys: Vec<String> = self
            .queue
            .iter()
            .map(|t| t.entry.key.clone())
            .collect();
        let updated_at = if self.updated_at > 0 {
            self.updated_at
        } else {
            now_epoch_ms()
        };
        json!({
            "trackKey": track_key,
            "queueKeys": queue_keys,
            "order": self.order,
            "index": self.index,
            "positionMs": position_ms,
            "sourceLabel": self.source_label,
            "shuffle": self.shuffle,
            "repeatMode": self.repeat.as_str(),
            "pausedForVideo": self.paused_for_video,
            "finished": self.finished,
            "updatedAt": updated_at,
        })
    }

    pub fn apply_remote_music_state(
        &mut self,
        remote: &AccountMusicStatePlan,
        entries: &[Entry],
    ) -> bool {
        let remote_ts = normalize_ts_ms(remote.updated_at);
        let target_keys: Vec<String> = if !remote.queue_keys.is_empty() {
            remote.queue_keys.clone()
        } else if !remote.track_key.is_empty() {
            vec![remote.track_key.clone()]
        } else {
            Vec::new()
        };
        if target_keys.is_empty() {
            self.queue.clear();
            self.order.clear();
            self.index = 0;
            self.source_label = remote.source_label.clone();
            self.shuffle = remote.shuffle;
            self.repeat = RepeatMode::parse(&remote.repeat_mode);
            self.paused_for_video = remote.paused_for_video;
            self.finished = remote.finished;
            self.saved_position_ms = remote.position_ms;
            self.saved_duration_ms = 0;
            self.updated_at = remote_ts;
            self.pending_remote = None;
            return true;
        }
        if entries.is_empty() {
            self.pending_remote = Some(remote.clone());
            return false;
        }
        let by_key: HashMap<&str, &Entry> = entries
            .iter()
            .filter(|e| !e.key.is_empty())
            .map(|e| (e.key.as_str(), e))
            .collect();
        let mut items = Vec::new();
        let mut orig_to_new = Vec::with_capacity(target_keys.len());
        for key in &target_keys {
            if let Some(entry) = by_key.get(key.as_str()) {
                orig_to_new.push(Some(items.len()));
                items.push(TrackItem::from_entry(entry));
            } else {
                orig_to_new.push(None);
            }
        }
        if items.is_empty() {
            self.pending_remote = Some(remote.clone());
            return false;
        }
        let (order, index) = remap_remote_order(
            &remote.order,
            remote.index,
            &orig_to_new,
            &items,
            &remote.track_key,
        );
        self.queue = items;
        self.order = order;
        self.index = index;
        self.source_label = remote.source_label.clone();
        self.shuffle = remote.shuffle;
        self.repeat = RepeatMode::parse(&remote.repeat_mode);
        self.paused_for_video = remote.paused_for_video;
        self.finished = remote.finished;
        self.saved_position_ms = remote.position_ms;
        self.saved_duration_ms = 0;
        self.updated_at = remote_ts;
        self.pending_remote = None;
        true
    }

    pub fn apply_pending_remote_music_state(&mut self, entries: &[Entry]) -> bool {
        let Some(pending) = self.pending_remote.clone() else {
            return false;
        };
        self.apply_remote_music_state(&pending, entries)
    }

    /// Rebinds persisted queue entries against live catalog entries so ephemeral
    /// loopback blob-server ports from an earlier process never fail with
    /// `Connection refused` after a restart. Falls back to rewriting stale
    /// loopback blob URLs to `{api_base}/v1/blob?...` when `entries` has not
    /// loaded yet. Returns `true` if any queued entry changed.
    pub fn refresh_entries(&mut self, entries: &[Entry], api_base: Option<&str>) -> bool {
        let by_key: HashMap<&str, &Entry> = entries
            .iter()
            .filter(|e| !e.key.is_empty())
            .map(|e| (e.key.as_str(), e))
            .collect();
        let fallback_base = api_base.map(str::trim).filter(|s| !s.is_empty());
        let mut changed = false;
        for track in &mut self.queue {
            if let Some(live) = by_key.get(track.entry.key.as_str()) {
                if track.entry.stream_url != live.stream_url
                    || track.entry.download_url != live.download_url
                    || track.entry.locked != live.locked
                    || track.entry.local != live.local
                    || track.entry.cached_bytes != live.cached_bytes
                {
                    track.entry.stream_url = live.stream_url.clone();
                    track.entry.download_url = live.download_url.clone();
                    track.entry.locked = live.locked;
                    track.entry.local = live.local;
                    track.entry.cached_bytes = live.cached_bytes;
                    changed = true;
                }
            } else {
                let derived_base = fallback_base.or_else(|| {
                    track
                        .entry
                        .download_url
                        .as_deref()
                        .and_then(loopback_blob_origin)
                });
                if let Some(base) = derived_base
                    && let Some(rewritten) =
                        rewrite_stale_loopback_blob_url(&track.entry.stream_url, base)
                {
                    track.entry.stream_url = rewritten;
                    changed = true;
                }
            }
        }
        changed
    }
}

fn parse_loopback_http(url: &str) -> Option<(&str, &str)> {
    let rest = url.trim().strip_prefix("http://")?;
    let (authority, path_and_query) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port_str) = if let Some(after_open) = authority.strip_prefix('[') {
        let (h, p) = after_open.split_once("]:")?;
        (h, p)
    } else {
        authority.rsplit_once(':')?
    };
    let is_loopback = host == "127.0.0.1"
        || host == "::1"
        || host.eq_ignore_ascii_case("localhost");
    if !is_loopback || port_str.parse::<u16>().is_err() {
        return None;
    }
    let origin = &url.trim()[.."http://".len() + authority.len()];
    Some((origin, path_and_query))
}

fn loopback_blob_origin(url: &str) -> Option<&str> {
    let (origin, path_and_query) = parse_loopback_http(url)?;
    path_and_query.starts_with("/v1/blob?").then_some(origin)
}

/// Rewrites an ephemeral loopback blob-server URL (`http://127.0.0.1:<port>/?key=...`)
/// or a loopback `/v1/blob?...` URL pointing at a different port to `{api_base}/v1/blob?...`.
pub fn rewrite_stale_loopback_blob_url(url: &str, api_base: &str) -> Option<String> {
    let base = api_base.trim().trim_end_matches('/');
    if base.is_empty() {
        return None;
    }
    let (origin, path_and_query) = parse_loopback_http(url)?;
    let query = if let Some(q) = path_and_query.strip_prefix("/?") {
        q
    } else if let Some(q) = path_and_query.strip_prefix("/v1/blob?") {
        if origin.eq_ignore_ascii_case(base) {
            return None;
        }
        q
    } else {
        return None;
    };
    if !query.contains("key=") && !query.contains("blob=") {
        return None;
    }
    Some(format!("{base}/v1/blob?{query}"))
}

/// Live audio player handle backed by `player::AppleBackend::new()` with no
/// NSView or transparent window.
#[derive(Default)]
pub struct MusicAudio {
    player: Option<Arc<Player>>,
    pub pending_seek_ms: Option<u64>,
    pub current_key: Option<String>,
}

impl Drop for MusicAudio {
    fn drop(&mut self) {
        if let Some(p) = self.player.take() {
            std::thread::spawn(move || {
                drop(p);
                peartube::worker::release_unused_memory();
            });
        }
    }
}

impl MusicAudio {
    pub fn is_open(&self) -> bool {
        self.player.is_some()
    }

    pub fn open_track(&mut self, track: &TrackItem, start_pos_ms: u64) -> UnboundedReceiver<Event> {
        self.close();
        let (tx, rx) = unbounded::<Event>();
        let options = PlayerOptions {
            soundfont: soundfont::path(),
            audio_mode: AudioOutputMode::Auto,
            steep_dsd_filter: true,
            ..PlayerOptions::default()
        };
        let backend = AppleBackend::new();
        let player = peartube::media_source::open_player_for_entry(
            &track.entry,
            backend,
            options,
            move |event| {
                let _ = tx.unbounded_send(event);
            },
        );
        self.player = Some(Arc::new(player));
        self.current_key = Some(track.entry.key.clone());
        self.pending_seek_ms = (start_pos_ms > 0).then_some(start_pos_ms);
        rx
    }

    pub fn play(&self) {
        if let Some(p) = &self.player {
            p.play();
        }
    }

    pub fn pause(&self) {
        if let Some(p) = &self.player {
            p.pause();
        }
    }

    pub fn seek(&mut self, to: Duration) {
        self.pending_seek_ms = None;
        if let Some(p) = &self.player {
            p.seek(to);
        }
    }

    pub fn apply_pending_seek(&mut self, st: &State) {
        if let (Some(ms), Some(_dur)) = (self.pending_seek_ms, st.duration) {
            self.pending_seek_ms = None;
            if let Some(p) = &self.player {
                p.seek(Duration::from_millis(ms));
            }
        }
    }

    pub fn state(&self) -> State {
        self.player.as_ref().map(|p| p.state()).unwrap_or_default()
    }

    /// Closes the player before this Mac links to another account: an open player sends its queue to the account every
    /// few seconds, also while paused. The queue stays on this Mac with its own date, so it does not look newer than the
    /// queue of the linked account.
    pub fn close_for_link(&mut self, queue: &mut MusicQueue, position_ms: u64) {
        self.close();
        queue.pending_remote = None;
        queue.saved_position_ms = position_ms;
    }

    pub fn close(&mut self) {
        self.pending_seek_ms = None;
        self.current_key = None;
        if let Some(old) = self.player.take() {
            std::thread::spawn(move || {
                drop(old);
                peartube::worker::release_unused_memory();
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const V050: &[u8] = include_bytes!("../tests/fixtures/v0.5.0/music-state.json");

    #[test]
    fn a_queue_file_that_fails_to_load_is_kept() {
        crate::test_files::check_failed_loads("music-state.json", V050, |dir| MusicQueue::load_from(dir).save_in(dir));
    }

    #[test]
    fn the_queue_of_v050_outlives_a_load_and_a_save() {
        let dir = crate::test_files::TestDir::with("music-state.json", V050);
        MusicQueue::load_from(&dir.0).save_in(&dir.0);
        let titles: Vec<String> = MusicQueue::load_from(&dir.0).queue.into_iter().map(|t| t.title).collect();
        assert_eq!(titles, ["Old Song"]);
    }

    fn linked_account_queue(updated_at: u64) -> AccountMusicStatePlan {
        AccountMusicStatePlan {
            track_key: "k2".into(),
            queue_keys: vec!["k1".into(), "k2".into()],
            order: vec![0, 1],
            index: 1,
            updated_at,
            ..AccountMusicStatePlan::default()
        }
    }

    #[test]
    fn a_link_closes_the_player_that_would_send_the_old_queue() {
        let mut queue = MusicQueue::default();
        queue.play_list_with_seed(vec![track(7)], 0, "Old", None, 1);
        queue.updated_at = 1_700_000_000_000;
        queue.pending_remote = Some(linked_account_queue(1_700_000_000_001));
        let mut audio = MusicAudio::default();
        audio.player = Some(Arc::new(Player::open(
            "http://127.0.0.1:1/none",
            AppleBackend::new(),
            peartube::playback::CODECS.clone(),
            PlayerOptions::default(),
            |_| {},
        )));
        audio.close_for_link(&mut queue, 42_000);
        assert!(!audio.is_open(), "an open player keeps sending the old queue");
        assert_eq!(queue.pending_remote, None, "a queue that waited belongs to the old account");
        assert_eq!((queue.queue.len(), queue.saved_position_ms, queue.updated_at), (1, 42_000, 1_700_000_000_000));
    }

    #[test]
    fn after_a_link_and_a_restart_the_linked_queue_wins_until_the_person_changes_it() {
        let dir = crate::test_files::TestDir::with("music-state.json", V050);
        let mut queue = MusicQueue::load_from(&dir.0);
        queue.updated_at = 1_700_000_000_000;
        MusicAudio::default().close_for_link(&mut queue, 42_000);
        queue.save_in(&dir.0);
        let mut queue = MusicQueue::load_from(&dir.0);
        // The engine applies the queue of the account when its date is newer than this one.
        assert_eq!(queue.updated_at, 1_700_000_000_000, "a link or a restart is not a change");

        let linked = linked_account_queue(1_700_000_000_001);
        assert!(queue.apply_remote_music_state(&linked, &[track(1).entry, track(2).entry]));
        queue.save_in(&dir.0);
        let mut queue = MusicQueue::load_from(&dir.0);
        let sent = queue.to_account_music_state(0);
        assert_eq!((&sent["queueKeys"], &sent["updatedAt"]), (&json!(["k1", "k2"]), &json!(linked.updated_at)));

        queue.play_list(vec![track(3)], 0, "New", None);
        let sent = queue.to_account_music_state(0);
        assert_eq!(sent["queueKeys"], json!(["k3"]));
        assert!(sent["updatedAt"].as_u64() > Some(linked.updated_at));
    }

    fn track(n: usize) -> TrackItem {
        TrackItem {
            entry: Entry {
                key: format!("k{n}"),
                id: format!("mb:alb:s01e{n:02}"),
                title: "Artist · Album".to_string(),
                stream_url: format!("http://127.0.0.1:8175/blob/k{n}"),
                ..Entry::default()
            },
            title: format!("Track {n}"),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            album_key: "album:mb:alb".to_string(),
            hue: 120,
            seed: 42,
            monogram: "AL".to_string(),
            track_no: format!("{n:02}"),
        }
    }

    fn ipc_track(n: usize) -> TrackItem {
        let mut t = track(n);
        t.entry.stream_url.clear();
        t
    }

    #[test]
    fn library_tracks_open_without_a_stream_url_through_the_whole_queue() {
        let mut q = MusicQueue::default();
        q.play_list_with_seed((1..=3).map(ipc_track).collect(), 0, "Album", Some(false), 1);
        assert_eq!(q.current().unwrap().open_error(), None);
        assert_eq!(q.next(true).unwrap().open_error(), None);
        assert_eq!(q.next(false).unwrap().open_error(), None);
        assert_eq!(q.previous(0), PreviousAction::Track);
        assert_eq!(q.current().unwrap().open_error(), None);

        // The queue file brings the same track back after a restart.
        let saved = serde_json::to_vec(&q).unwrap();
        let restored: MusicQueue = serde_json::from_slice(&saved).unwrap();
        assert_eq!(restored.current().unwrap().title, "Track 2");
        assert_eq!(restored.current().unwrap().open_error(), None);
    }

    #[test]
    fn locked_and_sourceless_tracks_do_not_open() {
        let mut locked = ipc_track(1);
        locked.entry.locked = true;
        assert!(locked.open_error().unwrap().starts_with("Subscriber pass needed"));
        for key in ["external:1", "discover-song:1", ""] {
            let mut t = ipc_track(1);
            t.entry.key = key.to_string();
            assert!(t.open_error().is_some(), "{key:?} has nothing to play from");
        }
    }

    #[test]
    fn a_queued_track_unlocks_when_its_library_entry_has_no_stream_url() {
        let mut locked = track(1);
        locked.entry.locked = true;
        let mut q = MusicQueue::default();
        q.play_list_with_seed(vec![locked], 0, "Album", Some(false), 1);
        assert!(q.refresh_entries(&[ipc_track(1).entry], None));
        assert_eq!(q.current().unwrap().open_error(), None);
        assert!(!q.refresh_entries(&[ipc_track(1).entry], None));
    }

    #[test]
    fn play_list_starts_from_selected_row_and_builds_up_next() {
        let mut q = MusicQueue::default();
        let list = vec![track(1), track(2), track(3), track(4)];
        q.play_list_with_seed(list, 1, "Album", Some(false), 7);
        assert_eq!(q.current().unwrap().title, "Track 2");
        assert_eq!(q.position_label(), "2 of 4");
        let up: Vec<_> = q.up_next().into_iter().map(|(_, t)| t.title.as_str()).collect();
        assert_eq!(up, vec!["Track 3", "Track 4"]);
    }

    #[test]
    fn shuffle_switch_mixes_upcoming_and_restores_list_order_off() {
        let mut q = MusicQueue::default();
        let list = (1..=6).map(track).collect();
        q.play_list_with_seed(list, 1, "Album", Some(false), 123);
        assert_eq!(q.current().unwrap().title, "Track 2");

        // Turn shuffle ON: current stays Track 2; upcoming tracks (3..=6) stay in tail
        q.toggle_shuffle_with_seed(999);
        assert!(q.shuffle);
        assert_eq!(q.current().unwrap().title, "Track 2");
        let tail_ids: Vec<usize> = q.order[q.index + 1..].to_vec();
        assert_eq!(tail_ids.len(), 4);
        assert!(tail_ids.contains(&2) && tail_ids.contains(&3) && tail_ids.contains(&4) && tail_ids.contains(&5));

        // Turn shuffle OFF: original list order comes back after Track 2
        q.toggle_shuffle_with_seed(999);
        assert!(!q.shuffle);
        assert_eq!(q.current().unwrap().title, "Track 2");
        assert_eq!(q.order, vec![0, 1, 2, 3, 4, 5]);
        assert_eq!(q.index, 1);
    }

    #[test]
    fn shuffle_button_starts_on_a_random_track_and_keeps_every_track() {
        let mut firsts = HashSet::new();
        let mut orders = HashSet::new();
        for seed in 1..=40 {
            let mut q = MusicQueue::default();
            q.play_list_with_seed((1..=5).map(track).collect(), 0, "Library", Some(true), seed);
            assert!(q.shuffle);
            assert_eq!(q.index, 0);
            let mut sorted = q.order.clone();
            sorted.sort_unstable();
            assert_eq!(sorted, vec![0, 1, 2, 3, 4]);
            firsts.insert(q.current().unwrap().title.clone());
            orders.insert(q.order);
        }
        assert_eq!(firsts.len(), 5, "every track can come first, got {firsts:?}");
        assert!(orders.len() > 20, "a new seed mixes again");
    }

    #[test]
    fn second_shuffle_replaces_the_queue_with_a_new_mix() {
        let mut q = MusicQueue::default();
        q.play_list_with_seed((1..=5).map(track).collect(), 0, "Library", Some(true), 1);
        let first = q.order.clone();
        q.next(false);
        q.play_list_with_seed((1..=5).map(track).collect(), 0, "Library", Some(true), 3);
        assert_ne!(q.order, first);
        assert_ne!(q.order[0], first[0], "seeds 1 and 3 start on different tracks");
        assert_eq!(q.index, 0);
        assert_eq!(q.queue.len(), 5);
    }

    #[test]
    fn shuffling_one_track_plays_it_and_an_empty_list_changes_nothing() {
        let mut q = MusicQueue::default();
        assert!(q.play_list_with_seed(vec![], 0, "Library", Some(true), 1).is_none());
        assert!(!q.shuffle);
        assert!(!q.has_list());
        assert_eq!(
            q.play_list_with_seed(vec![track(1)], 0, "Library", Some(true), 1).unwrap().title,
            "Track 1"
        );
    }

    fn failed() -> State {
        State { error: Some("no route to the source".to_string()), ..State::default() }
    }

    fn shuffled(len: usize) -> MusicQueue {
        let mut q = MusicQueue::default();
        q.play_list_with_seed((1..=len).map(track).collect(), 0, "Library", Some(true), 1);
        q
    }

    #[test]
    fn a_failed_track_is_skipped_while_shuffling() {
        let mut q = shuffled(5);
        q.repeat = RepeatMode::One;
        assert!(q.skip_failed_track(&failed()));
        assert_eq!(q.index, 1);

        // Without shuffle the failed track stays, with its error.
        q.toggle_shuffle_with_seed(1);
        let at = q.index;
        assert!(!q.skip_failed_track(&failed()));
        assert_eq!(q.index, at);
    }

    #[test]
    fn failures_in_a_row_stop_after_the_limit_and_a_playing_track_resets_it() {
        let mut q = shuffled(50);
        q.repeat = RepeatMode::All;
        let skips = (0..200).filter(|_| q.skip_failed_track(&failed())).count();
        assert_eq!(skips, 5);
        assert_eq!(q.index, 5);
        assert!(!q.finished);

        // Opening the next track is not playing it yet.
        q.next(false);
        assert!(!q.skip_failed_track(&State::default()));
        assert!(!q.skip_failed_track(&failed()));

        let playing = State { position: Duration::from_millis(250), playing: true, ..State::default() };
        assert!(!q.skip_failed_track(&playing));
        assert!(q.skip_failed_track(&failed()));
    }

    #[test]
    fn a_tapped_track_shows_its_own_error_while_shuffle_is_on() {
        let mut q = shuffled(5);
        q.jump_to_order(2);
        assert!(!q.skip_failed_track(&failed()));
        assert_eq!(q.index, 2);
        // The next track was not tapped, so it gives way.
        q.next(true);
        assert!(q.skip_failed());
        assert_eq!(q.index, 4);

        q.play_list_with_seed((1..=5).map(track).collect(), 3, "Tracks", None, 1);
        assert!(!q.skip_failed_track(&failed()));
        assert_eq!(q.current().unwrap().title, "Track 4");
    }

    #[test]
    fn a_failed_last_track_keeps_its_error() {
        let mut q = shuffled(2);
        q.next(false);
        assert!(!q.skip_failed_track(&failed()));
        assert!(!q.finished);
        q.repeat = RepeatMode::All;
        assert!(q.skip_failed_track(&failed()));
        assert_eq!(q.index, 0);

        let mut one = shuffled(1);
        one.repeat = RepeatMode::All;
        assert!(!one.skip_failed_track(&failed()));
    }

    #[test]
    fn a_tapped_row_plays_first_while_shuffle_stays_on() {
        let mut q = MusicQueue { shuffle: true, ..MusicQueue::default() };
        for seed in 1..=10 {
            q.play_list_with_seed((1..=5).map(track).collect(), 3, "Tracks", None, seed);
            assert_eq!(q.current().unwrap().title, "Track 4");
        }
    }

    #[test]
    fn repeat_modes_and_navigation() {
        let mut q = MusicQueue::default();
        q.play_list_with_seed(vec![track(1), track(2)], 1, "Album", Some(false), 1);
        assert_eq!(q.repeat, RepeatMode::Off);
        assert!(q.next(true).is_none());

        q.cycle_repeat();
        assert_eq!(q.repeat, RepeatMode::All);
        assert_eq!(q.next(true).unwrap().title, "Track 1");

        q.cycle_repeat();
        assert_eq!(q.repeat, RepeatMode::One);
        // On ended, Repeat One repeats current track
        assert_eq!(q.next(true).unwrap().title, "Track 1");
        // Explicit Next advances past Repeat One
        assert_eq!(q.next(false).unwrap().title, "Track 2");

        // Previous restarts if >3s into track
        assert_eq!(q.previous(5_000), PreviousAction::Restart);
        assert_eq!(q.current().unwrap().title, "Track 2");
        // Previous goes back if <=3s
        assert_eq!(q.previous(1_000), PreviousAction::Track);
        assert_eq!(q.current().unwrap().title, "Track 1");
    }

    #[test]
    fn play_next_play_last_remove_and_clear() {
        let mut q = MusicQueue::default();
        q.play_list_with_seed(vec![track(1), track(2)], 0, "Album", Some(false), 1);
        assert!(!q.play_next(vec![track(10)], "Single"));
        assert!(!q.play_last(vec![track(20)], "Single"));
        let titles: Vec<_> = q.order.iter().map(|&i| q.queue[i].title.as_str()).collect();
        assert_eq!(titles, vec!["Track 1", "Track 10", "Track 2", "Track 20"]);

        // Remove Track 2 (order_idx 2)
        assert!(q.remove_at(2));
        let titles: Vec<_> = q.order.iter().map(|&i| q.queue[i].title.as_str()).collect();
        assert_eq!(titles, vec!["Track 1", "Track 10", "Track 20"]);

        // Clear empties Up next while keeping current track
        q.clear_up_next();
        assert_eq!(q.order.len(), 1);
        assert_eq!(q.current().unwrap().title, "Track 1");
    }

    #[test]
    fn paused_for_video_preserves_track_position_and_queue() {
        let mut q = MusicQueue::default();
        q.play_list_with_seed(vec![track(1), track(2)], 0, "Blue Train", Some(false), 1);
        q.pause_for_video(42_500, 180_000);
        assert!(q.paused_for_video);
        assert_eq!(q.saved_position_ms, 42_500);
        assert_eq!(q.saved_duration_ms, 180_000);
        assert_eq!(q.current().unwrap().title, "Track 1");
        assert_eq!(q.up_next().len(), 1);

        q.clear_paused_for_video();
        assert!(!q.paused_for_video);
    }

    #[test]
    fn to_account_music_state_emits_all_11_fields_and_tracks_finished_and_updated_at() {
        let mut q = MusicQueue::default();
        q.play_list_with_seed(vec![track(1), track(2)], 0, "Blue Train", Some(true), 3);
        q.cycle_repeat();
        q.pause_for_video(12_345, 90_000);

        let val = q.to_account_music_state(12_345);
        let obj = val.as_object().expect("json object");
        assert_eq!(obj.len(), 11);
        assert_eq!(val["trackKey"], "k1");
        assert_eq!(val["queueKeys"], json!(["k1", "k2"]));
        assert_eq!(val["order"], json!([0, 1]));
        assert_eq!(val["index"], 0);
        assert_eq!(val["positionMs"], 12_345);
        assert_eq!(val["sourceLabel"], "Blue Train");
        assert_eq!(val["shuffle"], true);
        assert_eq!(val["repeatMode"], "all");
        assert_eq!(val["pausedForVideo"], true);
        assert_eq!(val["finished"], false);
        assert!(val["updatedAt"].as_u64().unwrap_or(0) >= 1_000_000_000_000);

        // End of queue with RepeatMode::Off sets finished = true
        q.repeat = RepeatMode::Off;
        assert!(q.next(true).is_some());
        assert!(!q.finished);
        assert!(q.next(true).is_none());
        assert!(q.finished);

        q.stop();
        assert!(q.finished);
        let stopped = q.to_account_music_state(0);
        assert_eq!(stopped.as_object().unwrap().len(), 11);
        assert_eq!(stopped["finished"], true);
        assert_eq!(stopped["trackKey"], "");
        assert_eq!(stopped["queueKeys"], json!([]));
    }

    #[test]
    fn apply_remote_music_state_applies_all_11_fields_and_remaps_order() {
        let entries: Vec<Entry> = (1..=3).map(|n| track(n).entry).collect();
        let remote = AccountMusicStatePlan {
            track_key: "k3".to_string(),
            queue_keys: vec![
                "k1".to_string(),
                "missing".to_string(),
                "k2".to_string(),
                "k3".to_string(),
            ],
            order: vec![3, 1, 0, 2],
            index: 0,
            position_ms: 54_321,
            source_label: "Late Night".to_string(),
            shuffle: true,
            repeat_mode: "one".to_string(),
            paused_for_video: true,
            finished: false,
            updated_at: 1_700_000_555_000,
        };

        let mut q = MusicQueue::default();
        assert!(q.apply_remote_music_state(&remote, &entries));
        assert!(q.pending_remote.is_none());
        assert_eq!(q.queue.len(), 3);
        // "missing" at orig index 1 dropped -> k1=0, k2=1, k3=2
        assert_eq!(q.order, vec![2, 0, 1]);
        assert_eq!(q.index, 0);
        assert_eq!(q.current().unwrap().entry.key, "k3");
        assert_eq!(q.saved_position_ms, 54_321);
        assert_eq!(q.source_label, "Late Night");
        assert!(q.shuffle);
        assert_eq!(q.repeat, RepeatMode::One);
        assert!(q.paused_for_video);
        assert!(!q.finished);
        assert_eq!(q.updated_at, 1_700_000_555_000);
    }

    #[test]
    fn apply_remote_music_state_defers_until_entries_load() {
        let remote = AccountMusicStatePlan {
            track_key: "k2".to_string(),
            queue_keys: vec!["k1".to_string(), "k2".to_string()],
            order: vec![1, 0],
            index: 0,
            position_ms: 8_000,
            source_label: "Miles".to_string(),
            shuffle: false,
            repeat_mode: "all".to_string(),
            paused_for_video: false,
            finished: false,
            updated_at: 1_700_000_777_000,
        };
        let mut q = MusicQueue::default();
        assert!(!q.apply_remote_music_state(&remote, &[]));
        assert!(q.pending_remote.is_some());

        let entries = vec![track(1).entry, track(2).entry];
        assert!(q.apply_pending_remote_music_state(&entries));
        assert!(q.pending_remote.is_none());
        assert_eq!(q.current().unwrap().entry.key, "k2");
        assert_eq!(q.repeat, RepeatMode::All);
        assert_eq!(q.saved_position_ms, 8_000);
    }

    #[test]
    fn refresh_entries_rebinds_stale_ephemeral_blob_port_from_live_entries_and_api_fallback() {
        let mut stale = track(1);
        stale.entry.stream_url =
            "http://127.0.0.1:49343/?key=abc&blob=def&type=application%2Foctet-stream".to_string();
        stale.entry.download_url = Some(
            "http://127.0.0.1:8174/v1/blob?key=abc&blob=def&type=application%2Foctet-stream&download=X"
                .to_string(),
        );
        let mut external = track(2);
        external.entry.stream_url = "https://cdn.example.com/audio.flac".to_string();

        let mut q = MusicQueue::default();
        q.play_list_with_seed(vec![stale, external], 0, "Toxicity", Some(false), 1);

        // Before live entries arrive, stale ephemeral loopback URL falls back to downloadUrl's /v1/blob origin
        assert!(q.refresh_entries(&[], None));
        assert_eq!(
            q.queue[0].entry.stream_url,
            "http://127.0.0.1:8174/v1/blob?key=abc&blob=def&type=application%2Foctet-stream"
        );
        // External URL untouched
        assert_eq!(q.queue[1].entry.stream_url, "https://cdn.example.com/audio.flac");
        // Idempotent when already rewritten
        assert!(!q.refresh_entries(&[], Some("http://127.0.0.1:8174")));

        // Once live entries load, rebinds to the current process's fresh blob-server port
        let mut live = track(1).entry;
        live.stream_url =
            "http://127.0.0.1:51234/?key=abc&blob=def&type=application%2Foctet-stream".to_string();
        assert!(q.refresh_entries(&[live], Some("http://127.0.0.1:8174")));
        assert_eq!(
            q.queue[0].entry.stream_url,
            "http://127.0.0.1:51234/?key=abc&blob=def&type=application%2Foctet-stream"
        );
        assert!(
            rewrite_stale_loopback_blob_url("https://example.com/?key=abc", "http://127.0.0.1:8174")
                .is_none()
        );
        assert_eq!(
            rewrite_stale_loopback_blob_url(
                "http://127.0.0.1:8174/v1/blob?key=abc",
                "http://127.0.0.1:9000"
            )
            .as_deref(),
            Some("http://127.0.0.1:9000/v1/blob?key=abc")
        );
    }
}
