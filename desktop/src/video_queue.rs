//! Unified video playback queue for sequential TV episodes, MediaStorm-style
//! Fisher-Yates TV show shuffle, and manually queued library/external videos.

#![forbid(unsafe_code)]

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher as _, Hasher as _};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::api::{DiscoverItem, DiscoverWatchResult, discover_source_label};
use crate::catalog::{VideoTile, is_saved};
use crate::external_api::{CatalogTitleDetail, ExternalSearchRequest, PlayTargetMeta};
use crate::worker::{Entry, LinkQueue};

/// A single owner for the receiver and Sources picker opening indicators.
#[derive(Default)]
pub struct VideoPlay {
    sequence: u64,
    pending: Option<PendingPlay>,
}

enum PendingPlay {
    Lookup,
    Source(String),
}

impl VideoPlay {
    pub fn select(&mut self) -> u64 {
        self.sequence = self.sequence.wrapping_add(1);
        self.pending = None;
        self.sequence
    }

    pub fn begin_lookup(&mut self) -> u64 {
        let sequence = self.select();
        self.pending = Some(PendingPlay::Lookup);
        sequence
    }

    pub fn begin_source(&mut self, id: String) -> u64 {
        let sequence = self.select();
        self.pending = Some(PendingPlay::Source(id));
        sequence
    }

    pub fn resolving_source(&self) -> Option<&str> {
        match &self.pending {
            Some(PendingPlay::Source(id)) => Some(id),
            _ => None,
        }
    }

    pub fn finish_lookup(&mut self, sequence: u64) -> bool {
        self.sequence == sequence && self.pending.take().is_some()
    }

    /// The outgoing player may end while its replacement is still opening.
    pub fn replacement_pending(&self) -> bool {
        self.pending.is_some()
    }

    pub fn sequence(&self) -> u64 {
        self.sequence
    }

    pub fn opening(&self, links: &LinkQueue) -> bool {
        self.replacement_pending() || links.busy()
    }
}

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
    fn receiver_catalog_and_p2p_overlap_in_either_completion_order() {
        static LINKS: LinkQueue = LinkQueue::new();
        for link_first in [true, false] {
            let mut play = VideoPlay::default();
            let catalog = play.begin_lookup();
            let turn = futures_executor::block_on(LINKS.join());
            let p2p = play.begin_lookup();
            assert!(play.opening(&LINKS));
            if !link_first {
                assert!(!play.finish_lookup(catalog));
                assert!(play.opening(&LINKS), "the link is still opening");
            }
            assert!(play.finish_lookup(p2p));
            assert!(play.opening(&LINKS));
            drop(turn);
            assert!(!play.opening(&LINKS), "Play and Next re-enable when the link drains");
            if link_first {
                assert!(!play.finish_lookup(catalog));
                assert!(!play.opening(&LINKS));
                assert_eq!(play.sequence(), p2p);
            }
        }

        let mut play = VideoPlay::default();
        let older = play.begin_lookup();
        let newer = play.begin_lookup();
        assert!(!play.finish_lookup(older));
        assert!(play.opening(&LINKS), "a stale lookup cannot clear its successor");
        assert!(play.finish_lookup(newer));
        assert!(!play.opening(&LINKS));
    }

    #[test]
    fn receiver_pending_source_outlives_the_player_but_not_a_new_selection() {
        let mut play = VideoPlay::default();
        let first = play.begin_source("first".into());
        assert!(play.replacement_pending(), "do not auto-advance the outgoing player");
        assert_eq!(play.resolving_source(), Some("first"));
        let next = play.begin_source("next".into());
        assert!(!play.finish_lookup(first));
        assert_eq!(play.resolving_source(), Some("next"));
        assert!(play.finish_lookup(next));
        assert_eq!(play.resolving_source(), None);

        let cancelled = play.begin_source("cancelled".into());
        play.select();
        assert_eq!(play.resolving_source(), None);
        assert!(!play.finish_lookup(cancelled));
        assert!(!play.replacement_pending());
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
}
