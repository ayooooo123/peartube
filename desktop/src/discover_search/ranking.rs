use super::{AlbumTile, DesktopTopResult, DiscoverCreator, DiscoverItem, PearTube, VideoTile};
use crate::external_api::CatalogBrowseItem;
use crate::search_rank::{catalog_popularity_bonus, creator_popularity_bonus, soundtrack_penalty, text_relevance};

fn creator_relevance(query: &str, creator: &DiscoverCreator) -> f64 {
    let handle = creator.handle.trim_start_matches('@');
    let name = creator.display_name();
    text_relevance(query, name, handle).max(text_relevance(query, handle, name))
}

fn catalog_relevance(query: &str, item: &CatalogBrowseItem) -> f64 {
    let year = item.year.map(|y| y.to_string()).unwrap_or_default();
    text_relevance(query, &item.title, &year)
}

impl PearTube {
    pub(crate) fn rank_catalog_matches(&self, query: &str) -> Vec<(&CatalogBrowseItem, f64)> {
        let cat = &self.external_catalog;
        if !cat.search_query.eq_ignore_ascii_case(query) {
            return Vec::new();
        }
        let mut scored: Vec<_> = cat.search_movies.iter().chain(&cat.search_series)
            .enumerate()
            .map(|(idx, item)| {
                let rel = catalog_relevance(query, item);
                let base = if rel > 0.0 { rel } else { (30.0 - idx as f64 * 2.0).max(14.0) };
                let bonus = catalog_popularity_bonus(
                    (!item.rating.is_empty()).then_some(item.rating.as_str()),
                    !item.poster.is_empty(),
                    !item.backdrop.is_empty(),
                    item.year,
                    item.in_library,
                    item.saved_locally,
                );
                (item, base + bonus - idx as f64 * 0.45)
            })
            .collect();
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored
    }

    pub(super) fn rank_search_creators(&self, query: &str) -> Vec<(&DiscoverCreator, f64, bool)> {
        let Some(browse) = self.search_video_browse.as_ref()
            .filter(|_| self.search_video_browse_query.eq_ignore_ascii_case(query))
        else { return Vec::new() };
        let mut scored: Vec<_> = browse.creators.iter().enumerate()
            .map(|(idx, creator)| {
                let rel = creator_relevance(query, creator);
                let base = if rel > 0.0 { rel } else { (28.0 - idx as f64 * 2.0).max(12.0) };
                let followed = creator.followed.unwrap_or(false)
                    || self.discover_creators.iter().any(|fc| {
                        fc.id == creator.id || (!fc.url.is_empty() && fc.url.eq_ignore_ascii_case(&creator.url))
                    });
                let bonus = creator_popularity_bonus(
                    query,
                    creator.display_name(),
                    &creator.handle,
                    creator.subscriber_text.as_deref().unwrap_or(""),
                    creator.verified,
                    !creator.avatar.is_empty(),
                    followed,
                );
                (creator, base + bonus - idx as f64 * 0.35, followed)
            })
            .collect();
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored
    }

    pub(super) fn rank_search_videos(&self, query: &str) -> Vec<(&DiscoverItem, f64)> {
        let Some(browse) = self.search_video_browse.as_ref()
            .filter(|_| self.search_video_browse_query.eq_ignore_ascii_case(query))
        else { return Vec::new() };
        let mut scored: Vec<_> = browse.items.iter().enumerate()
            .map(|(idx, item)| {
                let rel = text_relevance(query, &item.title, &item.creator_name);
                let base = if rel > 0.0 { rel } else { (32.0 - idx as f64 * 1.5).max(16.0) };
                let mut bonus = soundtrack_penalty(query, &item.title, &item.creator_name);
                if !item.thumbnail.is_empty() {
                    bonus += 4.0;
                }
                if item.duration.unwrap_or(0) >= 60 {
                    bonus += 3.0;
                }
                if item.in_library {
                    bonus += 8.0;
                }
                (item, base + bonus - idx as f64 * 0.35)
            })
            .collect();
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored
    }

    pub(super) fn select_desktop_top_result(
        &self,
        query: &str,
        videos: &[&VideoTile],
        albums: &[&AlbumTile],
        catalog: &[(&CatalogBrowseItem, f64)],
        creators: &[(&DiscoverCreator, f64, bool)],
        online: &[(&DiscoverItem, f64)],
    ) -> Option<DesktopTopResult> {
        let mut best: Option<(f64, DesktopTopResult)> = None;
        let mut consider = |score: f64, candidate: DesktopTopResult| {
            if best.as_ref().is_none_or(|(s, _)| score > *s) {
                best = Some((score, candidate));
            }
        };
        if let Some(&tile) = videos.first() {
            let rel = text_relevance(query, &tile.title, "");
            if rel >= 45.0 {
                consider(rel + 18.0, DesktopTopResult::LibraryVideo(tile.clone()));
            }
        }
        if let Some(&album) = albums.first() {
            let rel = text_relevance(query, &album.album, &album.artist);
            if rel >= 45.0 {
                consider(rel + 16.0, DesktopTopResult::LibraryAlbum(album.clone()));
            }
        }
        if let Some(&(item, score)) = catalog.first()
            && catalog_relevance(query, item) >= 40.0
        {
            consider(score, DesktopTopResult::Catalog(item.clone()));
        }
        if let Some(&(creator, score, _)) = creators.first()
            && creator_relevance(query, creator) >= 45.0
        {
            consider(score, DesktopTopResult::Creator(creator.clone()));
        }
        if let Some(&(item, score)) = online.first()
            && text_relevance(query, &item.title, &item.creator_name) >= 45.0
        {
            consider(score, DesktopTopResult::Video(item.clone()));
        }
        best.map(|(_, result)| result)
    }
}
