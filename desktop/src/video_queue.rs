//! Unified video playback queue for sequential TV episodes, MediaStorm-style
//! Fisher-Yates TV show shuffle, and manually queued library/external videos.

#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher as _, Hasher as _};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::api::{DiscoverItem, DiscoverWatchResult, discover_source_label};
use crate::catalog::{VideoTile, is_saved};
use crate::external_api::{CatalogTitleDetail, ExternalSearchRequest, PlayTargetMeta};
use crate::playback_continuity::filter_unseen_related;
use crate::worker::Entry;

#[derive(Clone, Debug)]
pub enum VideoQueueSource {
    Library(Entry),
    External(ExternalSearchRequest, PlayTargetMeta),
    DiscoverVideo {
        url: String,
        source: String,
        title: String,
        creator: String,
        thumbnail: String,
    },
}

#[derive(Clone, Debug)]
pub struct VideoQueueItem {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    #[allow(dead_code)]
    pub imdb_id: Option<String>,
    pub source: VideoQueueSource,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VideoQueueRow {
    pub index: usize,
    pub title: String,
    pub subtitle: String,
    #[allow(dead_code)]
    pub is_external: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct VideoQueueSnapshot {
    pub label: String,
    pub shuffle: bool,
    #[allow(dead_code)]
    pub current_index: Option<usize>,
    pub current: Option<VideoQueueRow>,
    pub upcoming: Vec<VideoQueueRow>,
}

impl VideoQueueItem {
    pub fn from_entry(entry: Entry) -> Self {
        let id = if !entry.id.is_empty() {
            entry.id.clone()
        } else {
            entry.key.clone()
        };
        let title = if !entry.base_title.is_empty() {
            entry.base_title.clone()
        } else {
            entry.title.clone()
        };
        let subtitle = if let (Some(s), Some(e)) = (entry.season, entry.episode) {
            format!("S{s:02}E{e:02}")
        } else if let Some(y) = entry.year.as_deref().filter(|y| !y.is_empty()) {
            y.to_string()
        } else if entry.id.starts_with("imdb:") {
            "Movie".to_string()
        } else {
            "Clip".to_string()
        };
        let imdb_id = extract_imdb_id(&entry.id);
        Self {
            id,
            title,
            subtitle,
            imdb_id,
            source: VideoQueueSource::Library(entry),
        }
    }

    pub fn from_external(
        req: ExternalSearchRequest,
        meta: PlayTargetMeta,
        episode_title: Option<&str>,
    ) -> Self {
        let subtitle = match (meta.season, meta.episode) {
            (Some(s), Some(e)) => match episode_title.map(str::trim).filter(|t| !t.is_empty()) {
                Some(ep_name) => format!("S{s:02}E{e:02} · {ep_name}"),
                None => format!("S{s:02}E{e:02}"),
            },
            _ => meta
                .year
                .map(|y| y.to_string())
                .unwrap_or_else(|| "Movie".to_string()),
        };
        let imdb_id = req.imdb_id.clone().or_else(|| extract_imdb_id(&meta.id));
        Self {
            id: meta.id.clone(),
            title: meta.title.clone(),
            subtitle,
            imdb_id,
            source: VideoQueueSource::External(req, meta),
        }
    }

    pub fn from_discover_item(item: &DiscoverItem) -> Self {
        let url = item.url.trim().to_string();
        let creator = item.creator_name.trim().to_string();
        let subtitle = if !creator.is_empty() {
            creator.clone()
        } else {
            discover_source_label(&item.source).to_string()
        };
        let id = if !url.is_empty() {
            url.clone()
        } else {
            item.id.clone()
        };
        Self {
            id,
            title: item.title.clone(),
            subtitle,
            imdb_id: None,
            source: VideoQueueSource::DiscoverVideo {
                url,
                source: item.source.clone(),
                title: item.title.clone(),
                creator,
                thumbnail: item.thumbnail.clone(),
            },
        }
    }

    pub fn from_discover_watch(video: &DiscoverWatchResult) -> Self {
        let url = video.webpage_url.trim().to_string();
        let creator = video.creator.display_name().trim().to_string();
        let subtitle = if !creator.is_empty() {
            creator.clone()
        } else {
            video.source_label().to_string()
        };
        let id = if !url.is_empty() {
            url.clone()
        } else {
            video.id.clone()
        };
        Self {
            id,
            title: video.title.clone(),
            subtitle,
            imdb_id: None,
            source: VideoQueueSource::DiscoverVideo {
                url,
                source: video.source.clone(),
                title: video.title.clone(),
                creator,
                thumbnail: video.thumbnail.clone(),
            },
        }
    }

    pub fn discover_url(&self) -> Option<&str> {
        match &self.source {
            VideoQueueSource::DiscoverVideo { url, .. } if !url.trim().is_empty() => Some(url.trim()),
            _ => None,
        }
    }

    pub fn display_label(&self) -> String {
        if self.subtitle.is_empty() {
            self.title.clone()
        } else {
            format!("{} ({})", self.title, self.subtitle)
        }
    }

    pub fn is_external(&self) -> bool {
        matches!(
            self.source,
            VideoQueueSource::External(_, _) | VideoQueueSource::DiscoverVideo { .. }
        )
    }

    pub fn to_row(&self, index: usize) -> VideoQueueRow {
        VideoQueueRow {
            index,
            title: self.title.clone(),
            subtitle: self.subtitle.clone(),
            is_external: self.is_external(),
        }
    }
}

impl VideoQueueSnapshot {
    pub fn build(
        items: &[VideoQueueItem],
        current_index: Option<usize>,
        shuffle: bool,
        label: &str,
    ) -> Self {
        let current = current_index.and_then(|idx| items.get(idx).map(|item| item.to_row(idx)));
        let upcoming = match current_index {
            Some(idx) if idx + 1 < items.len() => items[idx + 1..]
                .iter()
                .enumerate()
                .map(|(off, item)| item.to_row(idx + 1 + off))
                .collect(),
            None if !items.is_empty() => items
                .iter()
                .enumerate()
                .map(|(i, item)| item.to_row(i))
                .collect(),
            _ => Vec::new(),
        };
        Self {
            label: label.to_string(),
            shuffle,
            current_index,
            current,
            upcoming,
        }
    }

    pub fn has_next(&self) -> bool {
        !self.upcoming.is_empty()
    }

    pub fn upcoming_count(&self) -> usize {
        self.upcoming.len()
    }

    pub fn next_item(&self) -> Option<&VideoQueueRow> {
        self.upcoming.first()
    }
}

pub fn extract_imdb_id(raw_id: &str) -> Option<String> {
    let rest = raw_id.strip_prefix("imdb:")?;
    let tt = rest.split(':').next().unwrap_or("");
    if tt.starts_with("tt") && tt.len() > 2 && tt[2..].bytes().all(|b| b.is_ascii_digit()) {
        Some(tt.to_string())
    } else {
        None
    }
}

pub fn random_seed() -> u64 {
    let mut hasher = RandomState::new().build_hasher();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0x9e37_79b9_7f4a_7c15);
    hasher.write_u64(nanos);
    let seed = hasher.finish() ^ nanos.rotate_left(17);
    if seed == 0 {
        0x9e37_79b9_7f4a_7c15
    } else {
        seed
    }
}

pub fn fisher_yates_shuffle<T>(slice: &mut [T], mut seed: u64) {
    if slice.len() <= 1 {
        return;
    }
    if seed == 0 {
        seed = 0x9e37_79b9_7f4a_7c15;
    }
    for i in (1..slice.len()).rev() {
        seed ^= seed >> 12;
        seed ^= seed << 25;
        seed ^= seed >> 27;
        let rnd = seed.wrapping_mul(0x2545_f491_4f6c_dd1d);
        let j = (rnd as usize) % (i + 1);
        slice.swap(i, j);
    }
}

/// Builds a sequential `(season, episode)` queue from a library TV show `VideoTile`,
/// deduplicating alternate copies of the same episode while honoring `preferred_start`
/// if the user clicked a specific file copy.
pub fn build_library_series_queue(
    tile: &VideoTile,
    preferred_start: Option<&Entry>,
) -> (Vec<VideoQueueItem>, usize) {
    let mut sorted: Vec<&Entry> = tile.items.iter().map(|i| &i.entry).collect();
    sorted.sort_by(|a, b| {
        a.season
            .unwrap_or(0)
            .cmp(&b.season.unwrap_or(0))
            .then_with(|| a.episode.unwrap_or(0).cmp(&b.episode.unwrap_or(0)))
            .then_with(|| is_saved(b).cmp(&is_saved(a)))
            .then_with(|| b.size.cmp(&a.size))
    });

    let mut chosen: Vec<Entry> = Vec::new();
    for entry in sorted {
        let same_slot = chosen.last().is_some_and(|prev| {
            if prev.season.is_some() && prev.episode.is_some() {
                prev.season == entry.season && prev.episode == entry.episode
            } else {
                prev.id == entry.id
            }
        });
        if same_slot {
            if let Some(pref) = preferred_start
                && entry.key == pref.key
                && let Some(last) = chosen.last_mut()
            {
                *last = entry.clone();
            }
        } else {
            chosen.push(entry.clone());
        }
    }

    let start_idx = preferred_start
        .and_then(|pref| {
            chosen
                .iter()
                .position(|e| e.key == pref.key)
                .or_else(|| chosen.iter().position(|e| e.id == pref.id))
                .or_else(|| {
                    pref.season.zip(pref.episode).and_then(|(s, ep)| {
                        chosen
                            .iter()
                            .position(|e| e.season == Some(s) && e.episode == Some(ep))
                    })
                })
        })
        .unwrap_or(0);

    let items = chosen.into_iter().map(VideoQueueItem::from_entry).collect();
    (items, start_idx)
}

/// Builds a sequential `(season, episode)` queue from a Catalog TV show's episodes.
/// When `season_filter` is `None`, excludes season 0 specials if regular seasons exist
/// unless `start_ep` explicitly targets season 0.
pub fn build_catalog_series_queue(
    detail: &CatalogTitleDetail,
    season_filter: Option<u32>,
    start_ep: Option<(u32, u32)>,
) -> (Vec<VideoQueueItem>, usize) {
    let has_regular = detail.episodes.iter().any(|e| e.season > 0);
    let allow_specials = season_filter == Some(0) || start_ep.is_some_and(|(s, _)| s == 0);

    let mut eps: Vec<_> = detail
        .episodes
        .iter()
        .filter(|ep| match season_filter {
            Some(s) => ep.season == s,
            None => !has_regular || allow_specials || ep.season > 0,
        })
        .collect();
    eps.sort_by_key(|ep| (ep.season, ep.episode));
    eps.dedup_by_key(|ep| (ep.season, ep.episode));

    let start_idx = start_ep
        .and_then(|(s, e)| eps.iter().position(|ep| ep.season == s && ep.episode == e))
        .unwrap_or(0);

    let items = eps
        .into_iter()
        .map(|ep| {
            let req = ExternalSearchRequest::for_episode(
                &detail.imdb_id,
                &detail.title,
                detail.year,
                ep.season,
                ep.episode,
            );
            let meta = PlayTargetMeta {
                id: format!("imdb:{}:s{:02}e{:02}", detail.imdb_id, ep.season, ep.episode),
                title: detail.title.clone(),
                year: detail.year,
                season: Some(ep.season),
                episode: Some(ep.episode),
            };
            VideoQueueItem::from_external(req, meta, Some(&ep.title))
        })
        .collect();

    (items, start_idx)
}

fn find_local_series_tile(
    series: &[VideoTile],
    entry: &Entry,
    imdb_id: Option<&str>,
) -> Option<VideoTile> {
    series
        .iter()
        .find(|t| {
            t.items.iter().any(|i| i.entry.key == entry.key || i.entry.id == entry.id)
                || imdb_id.is_some_and(|tt| t.imdb.as_deref().is_some_and(|ti| ti.eq_ignore_ascii_case(tt)))
                || (!entry.series_key.is_empty() && t.items.iter().any(|i| i.entry.series_key == entry.series_key))
        })
        .cloned()
}

/// Builds an external Play Cascade fallback target for a library entry that is not saved locally
/// and has an IMDb id or episode coordinates.
pub fn entry_external_fallback(entry: &Entry) -> Option<(ExternalSearchRequest, PlayTargetMeta)> {
    if is_saved(entry) {
        return None;
    }
    let imdb = extract_imdb_id(&entry.id);
    let is_series = entry.season.is_some() && entry.episode.is_some();
    if imdb.is_none() && !is_series {
        return None;
    }
    let title = if !entry.base_title.is_empty() {
        entry.base_title.clone()
    } else {
        entry.title.clone()
    };
    let year = entry.year.as_deref().and_then(|y| y.parse::<u32>().ok());
    if let (Some(s), Some(e)) = (entry.season, entry.episode) {
        let req = match &imdb {
            Some(tt) => ExternalSearchRequest::for_episode(tt, &title, year, s, e),
            None => ExternalSearchRequest {
                id: Some(entry.id.clone()),
                media_type: Some("series".into()),
                title: Some(title.clone()),
                query: Some(title.clone()),
                year,
                season: Some(s),
                episode: Some(e),
                ..Default::default()
            },
        };
        let id = imdb
            .as_deref()
            .map(|tt| format!("imdb:{tt}:s{s:02}e{e:02}"))
            .unwrap_or_else(|| entry.id.clone());
        Some((
            req,
            PlayTargetMeta {
                id,
                title,
                year,
                season: Some(s),
                episode: Some(e),
            },
        ))
    } else {
        let tt = imdb?;
        Some((
            ExternalSearchRequest::for_movie(&tt, &title, year),
            PlayTargetMeta {
                id: format!("imdb:{tt}"),
                title,
                year,
                season: None,
                episode: None,
            },
        ))
    }
}

/// Shared playback queue state machine used by both PearTube Desktop (`app.rs`)
/// and `PearTubeReceiver` (`receiver_main.rs`).
#[derive(Clone, Debug, Default)]
pub struct VideoQueueState {
    pub items: Vec<VideoQueueItem>,
    pub index: Option<usize>,
    pub shuffle: bool,
    pub label: String,
    pub play_seq: u64,
    pub last_prewarmed_id: Option<String>,
}

impl VideoQueueState {
    pub fn snapshot(&self) -> VideoQueueSnapshot {
        VideoQueueSnapshot::build(&self.items, self.index, self.shuffle, &self.label)
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    pub fn len(&self) -> usize {
        self.items.len()
    }

    pub fn has_next(&self) -> bool {
        self.index.is_some_and(|idx| idx + 1 < self.items.len())
    }

    pub fn current_item(&self) -> Option<&VideoQueueItem> {
        self.index.and_then(|idx| self.items.get(idx))
    }

    pub fn next_item(&self) -> Option<&VideoQueueItem> {
        self.index.and_then(|idx| self.items.get(idx + 1))
    }

    pub fn item_at(&self, idx: usize) -> Option<&VideoQueueItem> {
        self.items.get(idx)
    }

    pub fn play_seq(&self) -> u64 {
        self.play_seq
    }

    pub fn bump_seq(&mut self) -> u64 {
        self.play_seq = self.play_seq.wrapping_add(1);
        self.play_seq
    }

    pub fn reset(&mut self) {
        self.items.clear();
        self.index = None;
        self.shuffle = false;
        self.label.clear();
        self.last_prewarmed_id = None;
        self.bump_seq();
    }

    pub fn set_single(&mut self, item: VideoQueueItem) {
        self.items = vec![item];
        self.index = Some(0);
        self.shuffle = false;
        self.label.clear();
        self.last_prewarmed_id = None;
    }

    pub fn set_items(&mut self, items: Vec<VideoQueueItem>, index: usize, shuffle: bool, label: String) {
        self.items = items;
        self.index = Some(index);
        self.shuffle = shuffle;
        self.label = label;
        self.last_prewarmed_id = None;
    }

    pub fn prepare_standalone(&mut self, item: VideoQueueItem) {
        if self.index.is_none() && !self.items.is_empty() {
            self.items.insert(0, item);
            self.index = Some(0);
            if self.label.is_empty() {
                self.label = "Up Next".to_string();
            }
            self.last_prewarmed_id = None;
        } else {
            self.set_single(item);
        }
    }

    /// Populates a series queue for an episode from an active catalog detail or local library
    /// series tile, or falls back to a single-item queue. Returns `(seq, async_catalog_expand)`
    /// where `async_catalog_expand` is `Some((imdb_id, (season, episode)))` when an async
    /// `/v1/catalog/title` lookup should expand the queue.
    pub fn populate_for_entry(
        &mut self,
        entry: &Entry,
        ep_pos: Option<(u32, u32)>,
        imdb_id: Option<String>,
        active_detail: Option<&CatalogTitleDetail>,
        local_series: &[VideoTile],
        always_expand_with_imdb: bool,
    ) -> (u64, Option<(String, (u32, u32))>) {
        let seq = self.bump_seq();
        let Some((season, episode)) = ep_pos else {
            self.set_single(VideoQueueItem::from_entry(entry.clone()));
            return (seq, None);
        };

        if let Some(tt) = imdb_id.as_deref()
            && let Some(detail) = active_detail
            && detail.imdb_id.eq_ignore_ascii_case(tt)
            && !detail.episodes.is_empty()
        {
            let (mut items, start_idx) = build_catalog_series_queue(detail, None, Some((season, episode)));
            if !items.is_empty() {
                if let Some(slot) = items.get_mut(start_idx) {
                    *slot = VideoQueueItem::from_entry(entry.clone());
                }
                self.set_items(items, start_idx, false, detail.title.clone());
                return (seq, None);
            }
        }

        if let Some(tile) = find_local_series_tile(local_series, entry, imdb_id.as_deref()) {
            let (items, start_idx) = build_library_series_queue(&tile, Some(entry));
            self.set_items(items, start_idx, false, tile.title);
        } else {
            self.set_single(VideoQueueItem::from_entry(entry.clone()));
        }

        let expand = imdb_id
            .filter(|_| always_expand_with_imdb || self.items.len() <= 1)
            .map(|tt| (tt, (season, episode)));
        (seq, expand)
    }

    /// Populates a queue for an external Play Cascade target. Returns `Some((imdb_id, (season, episode)))`
    /// when an async `/v1/catalog/title` expansion should be spawned.
    pub fn populate_for_external(
        &mut self,
        req: &ExternalSearchRequest,
        meta: &PlayTargetMeta,
        active_detail: Option<&CatalogTitleDetail>,
    ) -> Option<(String, (u32, u32))> {
        self.set_single(VideoQueueItem::from_external(req.clone(), meta.clone(), None));
        let (season, episode) = meta.season.zip(meta.episode)?;
        let imdb_id = req.imdb_id.clone().or_else(|| extract_imdb_id(&meta.id))?;
        if let Some(detail) = active_detail
            && detail.imdb_id.eq_ignore_ascii_case(&imdb_id)
            && !detail.episodes.is_empty()
        {
            let (items, start_idx) = build_catalog_series_queue(detail, None, Some((season, episode)));
            if !items.is_empty() {
                self.set_items(items, start_idx, false, detail.title.clone());
                return None;
            }
        }
        Some((imdb_id, (season, episode)))
    }

    /// Applies an async `/v1/catalog/title` series expansion if `seq` is still current and
    /// the catalog yields more episodes than currently queued. Returns `true` if updated.
    pub fn apply_catalog_expansion(
        &mut self,
        seq: u64,
        detail: &CatalogTitleDetail,
        episode_pos: (u32, u32),
        current_entry: Option<Entry>,
    ) -> bool {
        if self.play_seq != seq || detail.episodes.is_empty() {
            return false;
        }
        let (mut items, start_idx) = build_catalog_series_queue(detail, None, Some(episode_pos));
        if items.len() <= 1 || items.len() <= self.items.len() {
            return false;
        }
        if let Some(entry) = current_entry
            && let Some(slot) = items.get_mut(start_idx)
        {
            *slot = VideoQueueItem::from_entry(entry);
        }
        self.set_items(items, start_idx, false, detail.title.clone());
        true
    }

    pub fn start(
        &mut self,
        mut items: Vec<VideoQueueItem>,
        start_idx: usize,
        shuffle: bool,
        label: String,
    ) -> Option<usize> {
        if items.is_empty() {
            return None;
        }
        let idx = if shuffle {
            fisher_yates_shuffle(&mut items, random_seed());
            0
        } else {
            start_idx.min(items.len().saturating_sub(1))
        };
        self.set_items(items, idx, shuffle, label);
        Some(idx)
    }

    pub fn enqueue(
        &mut self,
        active_entry: Option<Entry>,
        item: VideoQueueItem,
        play_next: bool,
    ) -> (String, usize) {
        if self.items.is_empty()
            && let Some(cur) = active_entry
        {
            self.items.push(VideoQueueItem::from_entry(cur));
            self.index = Some(0);
            self.shuffle = false;
            if self.label.is_empty() {
                self.label = "Up Next".to_string();
            }
        }
        let added_label = item.display_label();
        match self.index {
            Some(cur) if play_next => {
                let pos = (cur + 1).min(self.items.len());
                self.items.insert(pos, item);
            }
            None if play_next => self.items.insert(0, item),
            _ => self.items.push(item),
        }
        if self.label.is_empty() {
            self.label = "Up Next".to_string();
        }
        let upcoming = self.snapshot().upcoming_count();
        (added_label, upcoming)
    }

    pub fn next_index(&self) -> Option<usize> {
        let next = self.index? + 1;
        (next < self.items.len()).then_some(next)
    }

    pub fn can_jump_to(&self, idx: usize) -> bool {
        idx < self.items.len() && self.index != Some(idx)
    }

    pub fn select_index(&mut self, idx: usize) -> Option<VideoQueueItem> {
        let item = self.items.get(idx)?.clone();
        self.index = Some(idx);
        self.last_prewarmed_id = None;
        Some(item)
    }

    pub fn select_by_id(&mut self, id: &str) -> bool {
        if let Some(pos) = self.items.iter().position(|q| q.id == id) {
            self.index = Some(pos);
            self.last_prewarmed_id = None;
            true
        } else {
            false
        }
    }

    pub fn remove(&mut self, idx: usize) -> bool {
        if idx >= self.items.len() || self.index == Some(idx) {
            return false;
        }
        self.items.remove(idx);
        if let Some(cur) = self.index
            && idx < cur
        {
            self.index = Some(cur - 1);
        }
        true
    }

    pub fn shuffle_upcoming(&mut self) -> bool {
        let start = self.index.map_or(0, |cur| cur + 1);
        if start + 1 >= self.items.len() {
            return false;
        }
        fisher_yates_shuffle(&mut self.items[start..], random_seed());
        self.shuffle = true;
        true
    }

    pub fn clear_upcoming(&mut self) {
        match self.index {
            Some(cur) => self.items.truncate(cur + 1),
            None => self.items.clear(),
        }
        self.shuffle = false;
        self.last_prewarmed_id = None;
    }

    /// Returns the next item to prewarm if it has not already been prewarmed, recording its id.
    pub fn claim_next_prewarm(&mut self) -> Option<VideoQueueItem> {
        let Some(item) = self.next_item().cloned() else {
            self.last_prewarmed_id = None;
            return None;
        };
        if self.last_prewarmed_id.as_deref() == Some(item.id.as_str()) {
            return None;
        }
        self.last_prewarmed_id = Some(item.id.clone());
        Some(item)
    }

    /// Replaces or appends unseen related Discover videos into the queue.
    pub fn apply_discover_watch(
        &mut self,
        video: &DiscoverWatchResult,
        watched_urls: &HashSet<String>,
        preserve_queue: bool,
    ) {
        let unseen = filter_unseen_related(&video.related, watched_urls);
        if preserve_queue && !self.items.is_empty() {
            let existing: HashSet<String> = self
                .items
                .iter()
                .filter_map(VideoQueueItem::discover_url)
                .map(str::to_string)
                .collect();
            for item in unseen {
                if !existing.contains(item.url.trim()) {
                    self.items.push(VideoQueueItem::from_discover_item(&item));
                }
            }
            return;
        }
        let mut items = Vec::with_capacity(1 + unseen.len());
        items.push(VideoQueueItem::from_discover_watch(video));
        for item in &unseen {
            items.push(VideoQueueItem::from_discover_item(item));
        }
        let creator = video.creator.display_name().trim();
        let label = if creator.is_empty() {
            "Up Next".to_string()
        } else {
            format!("Up Next · {creator}")
        };
        self.set_items(items, 0, false, label);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::{VideoItem, VideoKind};
    use crate::external_api::CatalogEpisode;

    fn sample_entry(key: &str, season: u32, episode: u32, size: u64) -> Entry {
        Entry {
            key: key.into(),
            id: format!("imdb:tt0903747:s{season:02}e{episode:02}"),
            title: format!("Breaking Bad S{season:02}E{episode:02}"),
            base_title: "Breaking Bad".into(),
            season: Some(season),
            episode: Some(episode),
            size,
            ..Entry::default()
        }
    }

    #[test]
    fn fisher_yates_shuffle_preserves_elements_deterministically() {
        let mut a: Vec<usize> = (0..12).collect();
        let mut b: Vec<usize> = (0..12).collect();
        fisher_yates_shuffle(&mut a, 42);
        fisher_yates_shuffle(&mut b, 42);
        assert_eq!(a, b);
        assert_ne!(a, (0..12).collect::<Vec<_>>());
        a.sort();
        assert_eq!(a, (0..12).collect::<Vec<_>>());
    }

    #[test]
    fn library_series_queue_sorts_dedups_and_locates_start() {
        let e1 = sample_entry("k1", 1, 1, 100);
        let e2_a = sample_entry("k2a", 1, 2, 100);
        let e2_b = sample_entry("k2b", 1, 2, 500);
        let e3 = sample_entry("k3", 2, 1, 200);
        let tile = VideoTile {
            key: "s:tt0903747".into(),
            kind: VideoKind::Series,
            imdb: Some("tt0903747".into()),
            title: "Breaking Bad".into(),
            year: Some("2008".into()),
            items: vec![
                VideoItem { entry: e3.clone(), season: Some(2), episode: Some(1) },
                VideoItem { entry: e2_a.clone(), season: Some(1), episode: Some(2) },
                VideoItem { entry: e1.clone(), season: Some(1), episode: Some(1) },
                VideoItem { entry: e2_b.clone(), season: Some(1), episode: Some(2) },
            ],
            saved: 0,
            partial: false,
        };
        let (items, start_idx) = build_library_series_queue(&tile, Some(&e2_a));
        assert_eq!(items.len(), 3);
        assert_eq!(start_idx, 1);
        assert_eq!(items[0].subtitle, "S01E01");
        assert_eq!(items[1].subtitle, "S01E02");
        assert_eq!(items[2].subtitle, "S02E01");
        assert_eq!(items[1].imdb_id.as_deref(), Some("tt0903747"));
    }

    #[test]
    fn catalog_series_queue_orders_and_filters_specials() {
        let detail = CatalogTitleDetail {
            imdb_id: "tt0903747".into(),
            media_type: "series".into(),
            title: "Breaking Bad".into(),
            year: Some(2008),
            episodes: vec![
                CatalogEpisode { season: 0, episode: 1, title: "Special".into(), ..CatalogEpisode::default() },
                CatalogEpisode { season: 2, episode: 1, title: "Seven Thirty-Seven".into(), ..CatalogEpisode::default() },
                CatalogEpisode { season: 1, episode: 1, title: "Pilot".into(), ..CatalogEpisode::default() },
                CatalogEpisode { season: 1, episode: 2, title: "Cat's in the Bag...".into(), ..CatalogEpisode::default() },
            ],
            ..CatalogTitleDetail::default()
        };
        let (items, start_idx) = build_catalog_series_queue(&detail, None, Some((1, 2)));
        assert_eq!(items.len(), 3);
        assert_eq!(start_idx, 1);
        assert_eq!(items[0].subtitle, "S01E01 · Pilot");
        assert_eq!(items[1].subtitle, "S01E02 · Cat's in the Bag...");
        assert_eq!(items[2].subtitle, "S02E01 · Seven Thirty-Seven");

        let snap = VideoQueueSnapshot::build(&items, Some(start_idx), false, "Breaking Bad");
        assert!(snap.has_next());
        assert_eq!(snap.upcoming_count(), 1);
        assert_eq!(snap.current.as_ref().map(|r| r.index), Some(1));
        assert_eq!(snap.next_item().map(|r| r.index), Some(2));
    }

    #[test]
    fn discover_video_queue_item_preserves_url_and_marks_external() {
        let item = DiscoverItem {
            id: "yt:abc".into(),
            source: "youtube".into(),
            title: "Space Documentary".into(),
            creator_name: "AstroLab".into(),
            url: "https://youtube.com/watch?v=abc123".into(),
            thumbnail: "https://example.com/t.jpg".into(),
            ..DiscoverItem::default()
        };
        let q = VideoQueueItem::from_discover_item(&item);
        assert!(q.is_external());
        assert_eq!(q.title, "Space Documentary");
        assert_eq!(q.subtitle, "AstroLab");
        assert_eq!(q.discover_url(), Some("https://youtube.com/watch?v=abc123"));
    }

    #[test]
    fn video_queue_state_handles_expansion_prewarm_and_navigation() {
        let detail = CatalogTitleDetail {
            imdb_id: "tt0903747".into(),
            media_type: "series".into(),
            title: "Breaking Bad".into(),
            year: Some(2008),
            episodes: vec![
                CatalogEpisode { season: 1, episode: 1, title: "Pilot".into(), ..CatalogEpisode::default() },
                CatalogEpisode { season: 1, episode: 2, title: "Cat's in the Bag...".into(), ..CatalogEpisode::default() },
                CatalogEpisode { season: 1, episode: 3, title: "...And the Bag's in the River".into(), ..CatalogEpisode::default() },
            ],
            ..CatalogTitleDetail::default()
        };
        let ep1 = sample_entry("k1", 1, 1, 100);
        let mut q = VideoQueueState::default();
        let (seq, expand) = q.populate_for_entry(&ep1, Some((1, 1)), Some("tt0903747".into()), None, &[], true);
        assert_eq!(q.len(), 1);
        assert_eq!(expand, Some(("tt0903747".into(), (1, 1))));
        assert!(q.apply_catalog_expansion(seq, &detail, (1, 1), Some(ep1.clone())));
        assert_eq!(q.len(), 3);
        assert_eq!(q.index, Some(0));
        assert!(q.has_next());
        assert_eq!(q.next_index(), Some(1));
        assert_eq!(q.claim_next_prewarm().map(|i| i.subtitle), Some("S01E02 · Cat's in the Bag...".into()));
        // Second claim for same next item is deduplicated
        assert!(q.claim_next_prewarm().is_none());
        // Stale sequence is ignored
        assert!(!q.apply_catalog_expansion(seq.wrapping_add(1), &detail, (1, 1), None));
        q.clear_upcoming();
        assert_eq!(q.len(), 1);
        assert!(!q.has_next());
    }
}
