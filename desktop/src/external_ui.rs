//! Cinema Catalog browsing, Catalog Title Detail, Sources Picker overlay,
//! unified Play Cascade orchestration, and external stream Save-to-PearTube actions.

#![forbid(unsafe_code)]

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::Input;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::base::InteractiveElementExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::api::{AcquireRequest, fetch_art_bytes, imdb_poster_url, run_blocking};
use crate::app::{DetailView, DiscoverTab, PearTube, Room, Screen, WatchKind};
use crate::catalog::{monogram, plural};
use crate::catalog_shelves::{
    ShelfData, ShelfSpec, build_recommendation_shelves, collect_sibling_keys, discover_genres,
    discover_movie_shelf_specs, discover_series_shelf_specs, home_shelf_specs, merge_page_items,
    normalize_imdb_key, rank_similar_titles, recompute_surface_dedup, shuffle_for_session,
    similar_query_specs, watched_imdb_set,
};
use crate::external_api::{
    CatalogBrowseItem, CatalogEpisode, CatalogTitleDetail, ExternalCandidate,
    ExternalGlobalMatch, ExternalLibraryEntry, ExternalPearTubeHit, ExternalSaveRequest,
    ExternalSearchCounts, ExternalSearchRequest, ExternalSearchResult, PlayTargetMeta,
    normalize_imdb_code, parse_unified_search_query,
};
use crate::list::{detail_column, floating_back_pill, format_bytes};
use crate::sleeves::video_art_with_poster;
use crate::theme::{
    ACCENT, BG, BRAND, BRAND_HOVER, CARD, CARD_ELEVATED, DANGER, DIM, INK,
    art_edge, divider,
    PEARL, PEARL_INK, WARN, cubic_scrim,
};
use crate::video_queue::{VideoQueueItem, build_catalog_series_queue, random_seed};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ShelfSurface {
    Home,
    Movies,
    Series,
    Recommendations,
}

impl ShelfSurface {
    pub fn scroll_key(self, shelf_id: &str) -> String {
        let prefix = match self {
            ShelfSurface::Home => "home",
            ShelfSurface::Movies => "movies",
            ShelfSurface::Series => "series",
            ShelfSurface::Recommendations => "rec",
        };
        format!("{prefix}:{shelf_id}")
    }
}

#[derive(Clone)]
pub struct ShelfBrowseState {
    pub spec: ShelfSpec,
    pub list_mode: String,
    pub items: Vec<CatalogBrowseItem>,
    pub next_skip: u32,
    pub has_more: bool,
    pub loading: bool,
    pub loading_more: bool,
    pub error: Option<SharedString>,
}

#[derive(Clone)]
pub struct ExternalCatalogState {
    pub media_type: String,
    pub query: String,
    pub cinema_genre: String,
    pub items: Vec<CatalogBrowseItem>,
    pub next_skip: u32,
    pub has_more: bool,
    pub loading: bool,
    pub loading_more: bool,
    pub loaded: bool,
    pub cinema_seq: u64,
    pub error: Option<SharedString>,
    pub note: Option<SharedString>,
    pub search_query: String,
    pub search_movies: Vec<CatalogBrowseItem>,
    pub search_series: Vec<CatalogBrowseItem>,
    pub search_loading: bool,
    pub detail_imdb: String,
    pub detail: Option<CatalogTitleDetail>,
    pub detail_loading: bool,
    pub detail_error: Option<SharedString>,
    pub detail_season: u32,
    pub detail_similar_key: String,
    pub detail_similar: Vec<CatalogBrowseItem>,
    pub detail_similar_loading: bool,
    pub detail_similar_seq: u64,
    pub detail_similar_cache: HashMap<String, Vec<CatalogBrowseItem>>,
    pub shelf_session_seed: u64,
    pub home_movies: Vec<CatalogBrowseItem>,
    pub home_series: Vec<CatalogBrowseItem>,
    pub home_loading: bool,
    pub home_loaded: bool,
    pub home_shelves: Vec<ShelfData>,
    pub home_shelves_loaded: bool,
    pub home_shelves_loading: bool,
    pub home_shelves_next_idx: usize,
    pub movie_shelves: Vec<ShelfData>,
    pub movie_shelves_loaded: bool,
    pub movie_shelves_loading: bool,
    pub movie_shelves_next_idx: usize,
    pub series_shelves: Vec<ShelfData>,
    pub series_shelves_loaded: bool,
    pub series_shelves_loading: bool,
    pub series_shelves_next_idx: usize,
    pub because_you_watched_shelves: Vec<ShelfData>,
    pub recommendations_sig: String,
    pub recommendations_loading: bool,
    pub enriched_watched_imdbs: HashSet<String>,
    pub shelf_scroll_handles: HashMap<String, ScrollHandle>,
    pub watch_genre: String,
    pub watch_genre_media_type: String,
    pub watch_grid_items: Vec<CatalogBrowseItem>,
    pub watch_grid_next_skip: u32,
    pub watch_grid_has_more: bool,
    pub watch_grid_loading: bool,
    pub watch_grid_loading_more: bool,
    pub watch_grid_error: Option<SharedString>,
    pub watch_grid_seq: u64,
    pub browse_shelf: Option<ShelfBrowseState>,
    pub browse_shelf_seq: u64,
}

impl Default for ExternalCatalogState {
    fn default() -> Self {
        Self {
            media_type: "movie".into(),
            query: String::new(),
            cinema_genre: String::new(),
            items: Vec::new(),
            next_skip: 0,
            has_more: true,
            loading: false,
            loading_more: false,
            loaded: false,
            cinema_seq: 0,
            error: None,
            note: None,
            search_query: String::new(),
            search_movies: Vec::new(),
            search_series: Vec::new(),
            search_loading: false,
            detail_imdb: String::new(),
            detail: None,
            detail_loading: false,
            detail_error: None,
            detail_season: 1,
            detail_similar_key: String::new(),
            detail_similar: Vec::new(),
            detail_similar_loading: false,
            detail_similar_seq: 0,
            detail_similar_cache: HashMap::new(),
            shelf_session_seed: random_seed(),
            home_movies: Vec::new(),
            home_series: Vec::new(),
            home_loading: false,
            home_loaded: false,
            home_shelves: Vec::new(),
            home_shelves_loaded: false,
            home_shelves_loading: false,
            home_shelves_next_idx: 0,
            movie_shelves: Vec::new(),
            movie_shelves_loaded: false,
            movie_shelves_loading: false,
            movie_shelves_next_idx: 0,
            series_shelves: Vec::new(),
            series_shelves_loaded: false,
            series_shelves_loading: false,
            series_shelves_next_idx: 0,
            because_you_watched_shelves: Vec::new(),
            recommendations_sig: String::new(),
            recommendations_loading: false,
            enriched_watched_imdbs: HashSet::new(),
            shelf_scroll_handles: HashMap::from([(
                "detail_similar".to_string(),
                ScrollHandle::new(),
            )]),
            watch_genre: String::new(),
            watch_genre_media_type: "movie".into(),
            watch_grid_items: Vec::new(),
            watch_grid_next_skip: 0,
            watch_grid_has_more: true,
            watch_grid_loading: false,
            watch_grid_loading_more: false,
            watch_grid_error: None,
            watch_grid_seq: 0,
            browse_shelf: None,
            browse_shelf_seq: 0,
        }
    }
}

impl ExternalCatalogState {
    pub fn find_item_by_imdb(&self, imdb_code: &str) -> Option<&CatalogBrowseItem> {
        let target = normalize_imdb_code(imdb_code)?;
        let matches = |it: &&CatalogBrowseItem| {
            normalize_imdb_code(&it.imdb_id).as_deref() == Some(target.as_str())
        };
        self.home_shelves
            .iter()
            .chain(self.movie_shelves.iter())
            .chain(self.series_shelves.iter())
            .chain(self.because_you_watched_shelves.iter())
            .flat_map(|s| s.raw_items.iter())
            .chain(self.watch_grid_items.iter())
            .chain(self.items.iter())
            .chain(self.search_movies.iter())
            .chain(self.search_series.iter())
            .chain(self.home_movies.iter())
            .chain(self.home_series.iter())
            .chain(self.detail_similar.iter())
            .chain(self.browse_shelf.iter().flat_map(|b| b.items.iter()))
            .find(matches)
    }

    pub fn ensure_scroll_handles(&mut self, surface: ShelfSurface, specs: &[ShelfSpec]) {
        for spec in specs {
            self.shelf_scroll_handles
                .entry(surface.scroll_key(&spec.id))
                .or_default();
        }
    }

    pub fn scroll_handle_for(&self, surface: ShelfSurface, shelf_id: &str) -> ScrollHandle {
        self.shelf_scroll_handles
            .get(&surface.scroll_key(shelf_id))
            .cloned()
            .unwrap_or_default()
    }

    pub fn shelves(&self, surface: ShelfSurface) -> &[ShelfData] {
        match surface {
            ShelfSurface::Home => &self.home_shelves,
            ShelfSurface::Movies => &self.movie_shelves,
            ShelfSurface::Series => &self.series_shelves,
            ShelfSurface::Recommendations => &self.because_you_watched_shelves,
        }
    }

    pub fn shelves_mut(&mut self, surface: ShelfSurface) -> &mut Vec<ShelfData> {
        match surface {
            ShelfSurface::Home => &mut self.home_shelves,
            ShelfSurface::Movies => &mut self.movie_shelves,
            ShelfSurface::Series => &mut self.series_shelves,
            ShelfSurface::Recommendations => &mut self.because_you_watched_shelves,
        }
    }
}

#[derive(Clone, Debug)]
pub struct SourcesPickerState {
    pub meta: PlayTargetMeta,
    pub loading: bool,
    pub resolving_id: Option<String>,
    pub saving_id: Option<String>,
    pub allow_local_fallback_id: Option<String>,
    pub result: Option<ExternalSearchResult>,
    pub error: Option<SharedString>,
    pub notice: Option<SharedString>,
}

#[derive(Clone, Debug)]
pub(crate) enum PearTubeSourceItem {
    Library(Box<ExternalLibraryEntry>),
    Global(ExternalGlobalMatch),
}

pub(crate) struct CandidateRowState<'a> {
    pub idx: usize,
    pub id_prefix: &'a str,
    pub home_relay_configured: bool,
    pub resolving_id: Option<&'a str>,
    pub saving_id: Option<&'a str>,
    pub allow_local_fallback: bool,
}

pub(crate) fn is_canonical_media_id(raw: &str) -> bool {
    let lower = raw.trim().to_ascii_lowercase();
    let mut parts = lower.split(':');
    let (Some(ns), Some(item)) = (parts.next(), parts.next()) else {
        return false;
    };
    let ep = parts.next();
    if parts.next().is_some() {
        return false;
    }
    let valid_part = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric());
    if !valid_part(ns) || !valid_part(item) {
        return false;
    }
    match ep {
        None => true,
        Some(tag) => {
            let b = tag.as_bytes();
            if b.len() < 4 || b[0] != b's' {
                return false;
            }
            let Some(e_pos) = b[1..].iter().position(|&c| c == b'e') else {
                return false;
            };
            let s_digits = &b[1..1 + e_pos];
            let e_digits = &b[2 + e_pos..];
            s_digits.len() == 2
                && (2..=3).contains(&e_digits.len())
                && s_digits.iter().all(u8::is_ascii_digit)
                && e_digits.iter().all(u8::is_ascii_digit)
        }
    }
}

pub(crate) fn build_external_save_request(
    token: Option<String>,
    candidate_id: Option<String>,
    meta: &PlayTargetMeta,
    target: &str,
) -> ExternalSaveRequest {
    let clean_token = token.filter(|t| !t.trim().is_empty());
    let clean_id = is_canonical_media_id(&meta.id).then(|| meta.id.trim().to_string());
    ExternalSaveRequest {
        token: clean_token.clone(),
        stream_token: clean_token,
        candidate_id: candidate_id.filter(|c| !c.trim().is_empty()),
        id: clean_id,
        title: (!meta.title.trim().is_empty()).then(|| meta.title.trim().to_string()),
        year: meta.year,
        season: meta.season,
        episode: meta.episode,
        target: Some(target.to_string()),
    }
}

pub(crate) fn is_local_torrent_relay_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("save locally instead") || lower.contains("remote home relay")
}

pub(crate) fn is_p2p_magnet_candidate(cand: &ExternalCandidate) -> bool {
    cand.is_p2p_magnet()
        || cand
            .indexers
            .iter()
            .any(|ix| ix.eq_ignore_ascii_case("PearTube P2P"))
}

pub(crate) fn format_candidate_detail_line(cand: &ExternalCandidate) -> String {
    let mut parts = Vec::new();
    if cand.size_bytes > 0 {
        parts.push(format_bytes(cand.size_bytes));
    }
    if cand.relays > 0 {
        parts.push(plural(cand.relays as usize, "relay", "relays"));
    }
    if cand.seeders > 0 {
        parts.push(format!("{} seeders", cand.seeders));
    }
    if let Some(idx) = cand.file_idx {
        parts.push(format!("file #{idx}"));
    }
    if !cand.indexers.is_empty() {
        parts.push(cand.indexers.join(", "));
    }
    if !cand.cached_providers.is_empty() {
        parts.push(cand.cached_providers.join(", "));
    }
    parts.join(" · ")
}

pub(crate) fn render_candidate_badges(cand: &ExternalCandidate) -> Div {
    let is_usenet = cand.kind == "nzb" || cand.provider_type == "usenet";
    let is_direct = cand.kind == "direct" || cand.provider_type == "direct";
    let show_res = !cand.resolution.is_empty()
        && !cand
            .badges
            .iter()
            .any(|b| b.eq_ignore_ascii_case(&cand.resolution));
    h_flex()
        .gap_1()
        .flex_wrap()
        .when(cand.is_p2p_magnet(), |row| {
            row.child(badge_pill(
                "PearTube P2P",
                ACCENT,
                hsla(150. / 360., 0.65, 0.35, 0.25),
            ))
            .child(badge_pill(
                "P2P Magnet",
                BRAND_HOVER,
                hsla(256. / 360., 0.8, 0.65, 0.22),
            ))
        })
        .when(!cand.is_p2p_magnet() && is_p2p_magnet_candidate(cand), |row| {
            row.child(badge_pill(
                "PearTube P2P",
                ACCENT,
                hsla(150. / 360., 0.65, 0.35, 0.25),
            ))
        })
        .when(cand.cached, |row| {
            row.child(badge_pill(
                "Cached",
                ACCENT,
                hsla(150. / 360., 0.65, 0.35, 0.25),
            ))
        })
        .when(is_usenet, |row| {
            row.child(badge_pill(
                "Usenet",
                BRAND_HOVER,
                hsla(256. / 360., 0.8, 0.65, 0.22),
            ))
        })
        .when(is_direct, |row| {
            row.child(badge_pill(
                "Direct",
                ACCENT,
                hsla(150. / 360., 0.65, 0.35, 0.20),
            ))
        })
        .when(show_res, |row| {
            row.child(badge_pill(
                cand.resolution.clone(),
                PEARL,
                hsla(0., 0., 1., 0.08),
            ))
        })
        .children(
            cand.badges
                .iter()
                .take(6)
                .map(|b| badge_pill(b.clone(), PEARL, hsla(0., 0., 1., 0.08))),
        )
        .when(cand.rejected && !cand.rejected_reason.is_empty(), |row| {
            row.child(badge_pill(
                cand.rejected_reason.clone(),
                WARN,
                hsla(38. / 360., 0.75, 0.45, 0.20),
            ))
        })
        .when(!cand.is_playable() && cand.rejected_reason.is_empty(), |row| {
            row.child(badge_pill(
                "Unavailable",
                WARN,
                hsla(38. / 360., 0.75, 0.45, 0.20),
            ))
        })
}

fn hit_to_global_match(hit: &ExternalPearTubeHit) -> ExternalGlobalMatch {
    ExternalGlobalMatch {
        key: hit.key.clone(),
        id: hit.id.clone(),
        title: hit.title.clone(),
        size: hit.size,
        relays: hit.relays,
        magnet_url: hit.magnet_url.clone(),
    }
}

fn hit_to_library_entry(hit: &ExternalPearTubeHit) -> ExternalLibraryEntry {
    ExternalLibraryEntry {
        key: hit.key.clone(),
        id: hit.id.clone(),
        title: hit.title.clone(),
        size: hit.size,
        sha256: hit.sha256.clone(),
        local: hit.local,
        cached_bytes: hit.cached_bytes,
        is_private: hit.is_private,
        epoch: hit.epoch,
        locked: hit.locked,
        stream_url: hit.stream_url.clone(),
        magnet_url: hit.magnet_url.clone(),
        source: hit.source.clone(),
        source_kind: hit.source_kind.clone(),
        relays: hit.relays,
        season: hit.season,
        episode: hit.episode,
        series_key: hit.series_key.clone(),
        base_title: hit.base_title.clone(),
        year: hit.year.clone(),
        download_url: hit.download_url.clone(),
    }
}

fn peartube_dedup_key(is_global: bool, key: &str, magnet_url: &str, id: &str, title: &str) -> String {
    let primary = if !key.trim().is_empty() {
        key.trim()
    } else if !magnet_url.trim().is_empty() {
        magnet_url.trim()
    } else if !id.trim().is_empty() {
        id.trim()
    } else {
        title.trim()
    };
    format!("{}:{primary}", if is_global { "g" } else { "l" })
}

pub(crate) fn collect_peartube_source_rows(res: &ExternalSearchResult) -> Vec<PearTubeSourceItem> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();

    if !res.peartube_hits.is_empty() {
        for hit in &res.peartube_hits {
            let is_global = hit.is_global();
            let dk = peartube_dedup_key(is_global, &hit.key, &hit.magnet_url, &hit.id, &hit.title);
            if seen.insert(dk) {
                if is_global {
                    out.push(PearTubeSourceItem::Global(hit_to_global_match(hit)));
                } else {
                    out.push(PearTubeSourceItem::Library(Box::new(hit_to_library_entry(hit))));
                }
            }
        }
    } else {
        for item in &res.peartube.library {
            let dk = peartube_dedup_key(false, &item.key, &item.magnet_url, &item.id, &item.title);
            if seen.insert(dk) {
                out.push(PearTubeSourceItem::Library(Box::new(item.clone())));
            }
        }
        for hit in &res.peartube.global {
            let dk = peartube_dedup_key(true, &hit.key, &hit.magnet_url, &hit.id, &hit.title);
            if seen.insert(dk) {
                out.push(PearTubeSourceItem::Global(hit.clone()));
            }
        }
    }
    out
}

pub(crate) fn format_search_warnings(res: &ExternalSearchResult) -> Option<String> {
    if !res.warnings.is_empty() {
        return Some(res.warnings.join(" · "));
    }
    if !res.errors.is_empty() {
        return Some(
            res.errors
                .iter()
                .map(|e| format!("{}: {}", e.indexer, e.error))
                .collect::<Vec<_>>()
                .join(" · "),
        );
    }
    None
}

pub(crate) fn format_counts_summary(counts: &ExternalSearchCounts) -> Option<String> {
    if counts.peartube == 0 && counts.p2p_magnets == 0 && counts.external_indexers == 0 {
        return None;
    }
    Some(format!(
        "PearTube: {} · PearTube P2P Magnets: {} · Indexers: {}",
        counts.peartube, counts.p2p_magnets, counts.external_indexers
    ))
}

fn strip_episode_tag_from_query(raw: &str) -> String {
    raw.split_whitespace()
        .filter(|tok| !looks_like_episode_token(tok))
        .collect::<Vec<_>>()
        .join(" ")
}

fn looks_like_episode_token(tok: &str) -> bool {
    let b = tok.as_bytes();
    if b.len() < 4 || !matches!(b[0], b's' | b'S') {
        return false;
    }
    let Some(e_pos) = b[1..].iter().position(|&c| matches!(c, b'e' | b'E')) else {
        return false;
    };
    let s_digits = &b[1..1 + e_pos];
    let e_digits = &b[2 + e_pos..];
    (1..=2).contains(&s_digits.len())
        && (1..=3).contains(&e_digits.len())
        && s_digits.iter().all(u8::is_ascii_digit)
        && e_digits.iter().all(u8::is_ascii_digit)
}

fn format_episode_tag(season: u32, episode: u32) -> String {
    format!("S{season:02}E{episode:02}")
}

fn build_target_request(
    imdb_id: &str,
    title: &str,
    year: Option<u32>,
    episode: Option<(u32, u32)>,
) -> (ExternalSearchRequest, PlayTargetMeta) {
    match episode {
        Some((s, e)) => (
            ExternalSearchRequest::for_episode(imdb_id, title, year, s, e),
            PlayTargetMeta {
                id: format!("imdb:{imdb_id}:s{s:02}e{e:02}"),
                title: title.to_string(),
                year,
                season: Some(s),
                episode: Some(e),
            },
        ),
        None => (
            ExternalSearchRequest::for_movie(imdb_id, title, year),
            PlayTargetMeta {
                id: format!("imdb:{imdb_id}"),
                title: title.to_string(),
                year,
                season: None,
                episode: None,
            },
        ),
    }
}

fn badge_pill(text: impl Into<SharedString>, color: u32, bg: Hsla) -> Div {
    div()
        .px_2()
        .py_0p5()
        .rounded(px(6.))
        .bg(bg)
        .text_xs()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(color))
        .child(text.into())
}

fn shelf_step_button(btn_id: String, icon: Lucide) -> Stateful<Div> {
    div()
        .id(SharedString::from(btn_id))
        .size(px(28.))
        .rounded(px(99.))
        .bg(rgb(CARD_ELEVATED))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(|s| s.bg(hsla(228. / 360., 0.26, 0.20, 1.0)))
        .child(Icon::new(icon).with_size(px(14.)).text_color(rgb(PEARL)))
}

pub(crate) fn similar_detail_cache_key(imdb_id: &str, title: &str, media_type: &str) -> String {
    let mt = if media_type.trim().eq_ignore_ascii_case("series")
        || media_type.trim().eq_ignore_ascii_case("tv")
    {
        "series"
    } else {
        "movie"
    };
    if let Some(code) = normalize_imdb_code(imdb_id) {
        format!("{mt}:{code}")
    } else {
        format!("{mt}:title:{}", title.trim().to_ascii_lowercase())
    }
}

struct SimilarFetchInput {
    imdb_id: String,
    title: String,
    media_type: String,
    genres: Vec<String>,
    year: Option<u32>,
    session_seed: u64,
}

fn fetch_and_rank_similar_titles(
    client: &crate::api::ApiClient,
    input: SimilarFetchInput,
) -> Vec<CatalogBrowseItem> {
    if let Some(code) = normalize_imdb_code(&input.imdb_id)
        && let Ok(reply) = client.catalog_similar(&code, Some(&input.media_type), 0, 18)
        && !reply.items.is_empty()
    {
        return reply.items;
    }

    let mut resolved_genres = input.genres;
    let mut resolved_year = input.year;
    let mut resolved_title = input.title;

    if resolved_genres.is_empty()
        && let Some(code) = normalize_imdb_code(&input.imdb_id)
        && let Ok(det) = client.catalog_title(&code, Some(&input.media_type))
    {
        resolved_genres = det.genres;
        if resolved_year.is_none() {
            resolved_year = det.year;
        }
        if resolved_title.trim().is_empty() {
            resolved_title = det.title;
        }
    }

    let queries = similar_query_specs(&input.media_type, &resolved_genres);
    let candidates: Vec<CatalogBrowseItem> = std::thread::scope(|scope| {
        let handles: Vec<_> = queries
            .iter()
            .map(|q| {
                scope.spawn(move || {
                    let genre_opt = (!q.genre.is_empty()).then_some(q.genre.as_str());
                    client
                        .catalog_browse_with_genre(&q.media_type, &q.list, genre_opt, None, 0)
                        .map(|r| r.items)
                        .unwrap_or_default()
                })
            })
            .collect();
        let mut all = Vec::new();
        for handle in handles {
            if let Ok(items) = handle.join() {
                all.extend(items);
            }
        }
        all
    });

    rank_similar_titles(
        &input.imdb_id,
        &resolved_title,
        &input.media_type,
        &resolved_genres,
        resolved_year,
        &candidates,
        input.session_seed,
        18,
    )
}

impl PearTube {
    pub fn catalog_poster_image(&self, imdb_id: &str, poster_path: &str) -> Option<Arc<RenderImage>> {
        if !poster_path.is_empty()
            && let Some(img) = self.discover_thumbs.get(poster_path)
        {
            return Some(img.clone());
        }
        let key = format!("poster:{imdb_id}");
        if let Some(img) = self.discover_thumbs.get(&key) {
            return Some(img.clone());
        }
        let url = imdb_poster_url(imdb_id)?;
        self.discover_thumbs.get(&url).cloned()
    }

    pub(crate) fn prefetch_catalog_item_posters(&mut self, items: &[(String, String)], cx: &mut Context<Self>) {
        let client = self.api_client();
        let p2p_only = self.is_p2p_only_metadata();
        let has_p2p_peers = self
            .status
            .as_ref()
            .is_some_and(|s| s.peers > 0 || s.lan_peers > 0);
        let mut seen = HashSet::new();
        let mut targets: Vec<(String, String, String, peartube::api::MetaCardWriteback)> = Vec::new();

        for (imdb, poster) in items {
            if imdb.is_empty() || !seen.insert(imdb.clone()) {
                continue;
            }
            let key = format!("poster:{imdb}");
            if self.discover_thumbs.contains_key(&key)
                || self.discover_thumbs_pending.contains(&key)
                || self.is_thumb_recently_failed(&key)
            {
                continue;
            }
            let url = if !poster.trim().is_empty() {
                poster.trim().to_string()
            } else if let Some(u) = imdb_poster_url(imdb) {
                u
            } else {
                continue;
            };
            let meta_info = if let Some(it) = self.external_catalog.find_item_by_imdb(imdb) {
                let rating_x10 = it
                    .rating
                    .trim()
                    .parse::<f32>()
                    .ok()
                    .filter(|r| r.is_finite() && *r > 0.0 && *r <= 10.0)
                    .map(|r| (r * 10.0).round() as u16);
                let kind = match it.media_type.trim().to_ascii_lowercase().as_str() {
                    "series" | "tv" => Some("series".to_string()),
                    "movie" => Some("movie".to_string()),
                    _ => None,
                };
                peartube::api::MetaCardWriteback {
                    imdb: imdb.clone(),
                    kind,
                    title: (!it.title.trim().is_empty()).then(|| it.title.clone()),
                    year: it.year.and_then(|y| u16::try_from(y).ok()),
                    rating_x10,
                    genres: it.genres.clone(),
                    is_backdrop: false,
                }
            } else {
                peartube::api::MetaCardWriteback {
                    imdb: imdb.clone(),
                    is_backdrop: false,
                    ..Default::default()
                }
            };
            self.discover_thumbs_pending.insert(key.clone());
            targets.push((imdb.clone(), key, url, meta_info));
            if targets.len() >= 400 {
                break;
            }
        }
        if targets.is_empty() {
            return;
        }

        let svg_renderer = cx.svg_renderer();
        cx.spawn(async move |this, cx| {
            // Bounded 8-worker pool in 24-item batches: warms all 20 Home shelves upfront at
            // startup without spiking CPU or churning 12-item repaints.
            for chunk in targets.chunks(24) {
                let batch = chunk.to_vec();
                let client_chunk = client.clone();
                let svg_chunk = svg_renderer.clone();
                let fetched = run_blocking(move || {
                    let next_idx = std::sync::atomic::AtomicUsize::new(0);
                    let worker_count = batch.len().min(8);
                    std::thread::scope(|s| {
                        let handles: Vec<_> = (0..worker_count)
                            .map(|_| {
                                let batch = &batch;
                                let next_idx = &next_idx;
                                let c = client_chunk.clone();
                                let svg = svg_chunk.clone();
                                s.spawn(move || {
                                    let mut out = Vec::new();
                                    loop {
                                        let i = next_idx.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                                        if i >= batch.len() {
                                            break;
                                        }
                                        let (imdb, key, url, meta_info) = &batch[i];
                                        if let Some((hit, cached_bytes)) = crate::app::read_cached_art_image_with_bytes(
                                            key,
                                            crate::app::ART_MAX_POSTER_PX,
                                            false,
                                            p2p_only,
                                            svg.clone(),
                                        ) {
                                            if has_p2p_peers {
                                                peartube::api::enqueue_meta_art_writeback(
                                                    c.as_ref(),
                                                    meta_info.clone(),
                                                    cached_bytes,
                                                    true,
                                                );
                                            }
                                            out.push((key.clone(), Some(hit)));
                                            continue;
                                        }
                                        // 1. P2P-first (only when peers are connected so cold startup
                                        //    never stalls 250ms/poster waiting on an empty swarm).
                                        if (has_p2p_peers || p2p_only)
                                            && let Some(api) = c.as_ref()
                                            && let Ok(Some(card)) = api.meta_card_fast(imdb)
                                            && let Some(p2p_url) = card.poster_url.as_deref()
                                            && p2p_url.starts_with("/v1/art/")
                                            && let Ok(bytes) = fetch_art_bytes(p2p_url, Some(api), p2p_only)
                                            && let Some((img, _)) = crate::app::decode_and_cache_art_image_with_bytes(
                                                key,
                                                bytes,
                                                crate::app::ART_MAX_POSTER_PX,
                                                false,
                                                p2p_only,
                                                svg.clone(),
                                            )
                                        {
                                            out.push((key.clone(), Some(img)));
                                            continue;
                                        }
                                        // 2. Clearnet fallback: fetch, downscale, cache to SSD, and write-through.
                                        let decode_url = |u: &str| {
                                            fetch_art_bytes(u, c.as_ref(), p2p_only).ok().and_then(|bytes| {
                                                crate::app::decode_and_cache_art_image_with_bytes(
                                                    key,
                                                    bytes,
                                                    crate::app::ART_MAX_POSTER_PX,
                                                    false,
                                                    p2p_only,
                                                    svg.clone(),
                                                )
                                            })
                                        };
                                        let mut decoded = decode_url(url);
                                        if decoded.is_none()
                                            && !p2p_only
                                            && let Some(fallback) = imdb_poster_url(imdb)
                                            && fallback != *url
                                        {
                                            decoded = decode_url(&fallback);
                                        }
                                        if let Some((img, resized_bytes)) = decoded {
                                            if !p2p_only && !url.starts_with("/v1/art/") {
                                                peartube::api::enqueue_meta_art_writeback(
                                                    c.as_ref(),
                                                    meta_info.clone(),
                                                    resized_bytes,
                                                    false,
                                                );
                                            }
                                            out.push((key.clone(), Some(img)));
                                            continue;
                                        }
                                        out.push((key.clone(), None));
                                    }
                                    out
                                })
                            })
                            .collect();
                        let mut merged = Vec::with_capacity(batch.len());
                        for h in handles {
                            if let Ok(part) = h.join() {
                                merged.extend(part);
                            }
                        }
                        merged
                    })
                })
                .await;
                let Ok(results) = fetched else { break };
                let ok = this
                    .update(cx, |this, cx| {
                        let mut changed = false;
                        for (key, maybe_img) in results {
                            this.discover_thumbs_pending.remove(&key);
                            if let Some(img) = maybe_img {
                                this.store_thumb(key, img, cx);
                                changed = true;
                            } else {
                                this.mark_thumb_failed(key);
                            }
                        }
                        if changed {
                            cx.notify();
                        }
                    })
                    .is_ok();
                if !ok {
                    break;
                }
            }
            // Return freed decode/CPU pixel buffers to macOS immediately once the warm completes.
            std::thread::spawn(peartube::worker::release_unused_memory);
        })
        .detach();
    }

    fn collect_rec_visible_keys(&self, media_filter: Option<&str>) -> HashSet<String> {
        self.external_catalog
            .because_you_watched_shelves
            .iter()
            .filter(|s| media_filter.is_none_or(|mt| s.spec.media_type == mt))
            .flat_map(|s| s.visible_items.iter().map(normalize_imdb_key))
            .filter(|k| !k.is_empty())
            .collect()
    }

    /// Recomputes zero-duplicate `visible_items` across all discovery surfaces
    /// (excluding active heroes and excluding already-watched titles from
    /// `"Because you watched"` shelves).
    pub fn recompute_all_surface_dedups(&mut self) {
        let watched = watched_imdb_set(&self.recent_watched_titles(32));
        let home_hero = self.active_home_hero_imdb();
        let watch_all_hero = self.active_watch_hero_imdb(&WatchKind::All);
        let watch_movie_hero = self.active_watch_hero_imdb(&WatchKind::Movies);
        let watch_series_hero = self.active_watch_hero_imdb(&WatchKind::Series);

        let mut rec_excluded = watched;
        if let Some(ref h) = home_hero {
            rec_excluded.insert(h.clone());
        }
        if let Some(ref h) = watch_all_hero {
            rec_excluded.insert(h.clone());
        }
        recompute_surface_dedup(&mut self.external_catalog.because_you_watched_shelves, &rec_excluded);

        let mut home_excluded = self.collect_rec_visible_keys(None);
        if let Some(ref h) = home_hero {
            home_excluded.insert(h.clone());
        }
        if let Some(ref h) = watch_all_hero {
            home_excluded.insert(h.clone());
        }
        recompute_surface_dedup(&mut self.external_catalog.home_shelves, &home_excluded);

        let mut movie_excluded = self.collect_rec_visible_keys(Some("movie"));
        if let Some(ref h) = watch_movie_hero {
            movie_excluded.insert(h.clone());
        }
        recompute_surface_dedup(&mut self.external_catalog.movie_shelves, &movie_excluded);

        let mut series_excluded = self.collect_rec_visible_keys(Some("series"));
        if let Some(ref h) = watch_series_hero {
            series_excluded.insert(h.clone());
        }
        recompute_surface_dedup(&mut self.external_catalog.series_shelves, &series_excluded);
    }

    pub fn ensure_home_cinema_shelves(&mut self, cx: &mut Context<Self>) {
        self.ensure_watch_shelves(&WatchKind::All, cx);
    }

    pub fn ensure_watch_shelves(&mut self, kind: &WatchKind, cx: &mut Context<Self>) {
        if self.is_p2p_only_metadata() {
            return;
        }
        self.ensure_recent_watched_enrichment(cx);
        self.ensure_recommendation_shelves(cx);
        match kind {
            WatchKind::All => self.ensure_surface_shelves(ShelfSurface::Home, cx),
            WatchKind::Movies => self.ensure_surface_shelves(ShelfSurface::Movies, cx),
            WatchKind::Series => self.ensure_surface_shelves(ShelfSurface::Series, cx),
            WatchKind::Creators | WatchKind::Clips => {}
        }
    }

    pub fn ensure_recommendation_shelves(&mut self, cx: &mut Context<Self>) {
        if self.is_p2p_only_metadata() {
            return;
        }
        let recent = self.recent_watched_titles(16);
        let specs = build_recommendation_shelves(&recent, None, 3);
        if specs.is_empty() {
            if !self.external_catalog.because_you_watched_shelves.is_empty() {
                self.external_catalog.because_you_watched_shelves.clear();
                self.external_catalog.recommendations_sig.clear();
                self.recompute_all_surface_dedups();
                cx.notify();
            }
            return;
        }
        let sig = specs
            .iter()
            .map(|s| format!("{}:{}:{}:{}", s.id, s.seed_imdb, s.title, s.genre))
            .collect::<Vec<_>>()
            .join("|");
        if self.external_catalog.recommendations_sig == sig {
            self.recompute_all_surface_dedups();
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        self.external_catalog.recommendations_sig = sig.clone();
        self.external_catalog.recommendations_loading = true;
        self.external_catalog
            .ensure_scroll_handles(ShelfSurface::Recommendations, &specs);
        self.external_catalog.because_you_watched_shelves = specs
            .iter()
            .cloned()
            .map(|spec| {
                let mut d = ShelfData::from_spec(spec);
                d.loading = true;
                d
            })
            .collect();
        cx.notify();

        cx.spawn(async move |this, cx| {
            let batch_specs = specs;
            let fetched = run_blocking(move || {
                std::thread::scope(|scope| {
                    let handles: Vec<_> = batch_specs
                        .iter()
                        .map(|spec| {
                            let spec = spec.clone();
                            let c = client.clone();
                            scope.spawn(move || {
                                let genre = (!spec.genre.is_empty()).then_some(spec.genre.as_str());
                                let res = if !spec.seed_imdb.is_empty() {
                                    match c.catalog_similar(&spec.seed_imdb, Some(&spec.media_type), 0, 24) {
                                        Ok(reply) if !reply.items.is_empty() || genre.is_none() => Ok(reply),
                                        _ => c.catalog_browse_with_genre(&spec.media_type, &spec.list, genre, None, 0),
                                    }
                                } else {
                                    c.catalog_browse_with_genre(&spec.media_type, &spec.list, genre, None, 0)
                                };
                                (spec.id, res)
                            })
                        })
                        .collect();
                    handles
                        .into_iter()
                        .filter_map(|h| h.join().ok())
                        .collect::<Vec<_>>()
                })
            })
            .await;

            let Ok(results) = fetched else {
                return;
            };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.recommendations_sig != sig {
                    return;
                }
                this.external_catalog.recommendations_loading = false;
                let session_seed = this.external_catalog.shelf_session_seed;
                for (id, res) in results {
                    if let Some(shelf) = this
                        .external_catalog
                        .because_you_watched_shelves
                        .iter_mut()
                        .find(|s| s.spec.id == id)
                    {
                        shelf.loading = false;
                        match res {
                            Ok(mut reply) => {
                                if shelf.spec.seed_imdb.is_empty() {
                                    let scope = format!("{}:p0", shelf.spec.id);
                                    shuffle_for_session(&mut reply.items, session_seed, &scope);
                                }
                                let n = reply.items.len() as u32;
                                shelf.next_skip = n;
                                shelf.has_more = n > 0;
                                shelf.raw_items = reply.items;
                                shelf.error = reply.error;
                            }
                            Err(err) => {
                                shelf.has_more = false;
                                shelf.error = Some(err);
                            }
                        }
                    }
                }
                this.recompute_all_surface_dedups();
                let posters: Vec<(String, String)> = this
                    .external_catalog
                    .because_you_watched_shelves
                    .iter()
                    .flat_map(|s| s.visible_items.iter().take(14))
                    .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                    .collect();
                this.prefetch_catalog_item_posters(&posters, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn surface_flags(&self, surface: ShelfSurface) -> (bool, bool) {
        let cat = &self.external_catalog;
        match surface {
            ShelfSurface::Home => (cat.home_shelves_loaded, cat.home_shelves_loading),
            ShelfSurface::Movies => (cat.movie_shelves_loaded, cat.movie_shelves_loading),
            ShelfSurface::Series => (cat.series_shelves_loaded, cat.series_shelves_loading),
            ShelfSurface::Recommendations => (true, cat.recommendations_loading),
        }
    }

    fn set_surface_flags(&mut self, surface: ShelfSurface, loaded: bool, loading: bool) {
        let cat = &mut self.external_catalog;
        match surface {
            ShelfSurface::Home => {
                cat.home_shelves_loaded = loaded;
                cat.home_shelves_loading = loading;
                if loaded {
                    cat.home_loaded = true;
                }
                cat.home_loading = loading && !cat.home_loaded;
            }
            ShelfSurface::Movies => {
                cat.movie_shelves_loaded = loaded;
                cat.movie_shelves_loading = loading;
            }
            ShelfSurface::Series => {
                cat.series_shelves_loaded = loaded;
                cat.series_shelves_loading = loading;
            }
            ShelfSurface::Recommendations => {
                cat.recommendations_loading = loading;
            }
        }
    }

    fn sync_home_hero_cache_from_shelves(&mut self, cx: &mut Context<Self>) {
        let movies = self
            .external_catalog
            .home_shelves
            .iter()
            .find(|s| s.spec.id == "home_trending_movies")
            .map(|s| s.raw_items.clone())
            .unwrap_or_default();
        let series = self
            .external_catalog
            .home_shelves
            .iter()
            .find(|s| s.spec.id == "home_trending_series")
            .map(|s| s.raw_items.clone())
            .unwrap_or_default();
        if movies.is_empty() && series.is_empty() {
            return;
        }
        let heroes: Vec<(String, Option<String>)> = movies
            .iter()
            .take(4)
            .chain(series.iter().take(2))
            .take(5)
            .map(|h| {
                let bg = (!h.backdrop.trim().is_empty()).then_some(h.backdrop.clone());
                (h.imdb_id.clone(), bg)
            })
            .collect();
        self.external_catalog.home_movies = movies;
        self.external_catalog.home_series = series;
        self.external_catalog.home_loaded = true;
        self.external_catalog.home_loading = false;
        // Prefetch only the currently active hero slide at startup; other slides load on dot click.
        if !heroes.is_empty() {
            let idx = self.home_hero_index % heroes.len();
            let (imdb, bg) = heroes[idx].clone();
            self.prefetch_hero_art(imdb, bg, cx);
        }
    }

    fn surface_next_idx(&self, surface: ShelfSurface) -> usize {
        match surface {
            ShelfSurface::Home => self.external_catalog.home_shelves_next_idx,
            ShelfSurface::Movies => self.external_catalog.movie_shelves_next_idx,
            ShelfSurface::Series => self.external_catalog.series_shelves_next_idx,
            ShelfSurface::Recommendations => usize::MAX,
        }
    }

    fn set_surface_next_idx(&mut self, surface: ShelfSurface, idx: usize) {
        match surface {
            ShelfSurface::Home => self.external_catalog.home_shelves_next_idx = idx,
            ShelfSurface::Movies => self.external_catalog.movie_shelves_next_idx = idx,
            ShelfSurface::Series => self.external_catalog.series_shelves_next_idx = idx,
            ShelfSurface::Recommendations => {}
        }
    }

    fn apply_wave_results(
        &mut self,
        surface: ShelfSurface,
        results: Vec<(String, Result<crate::external_api::CatalogBrowseResult, String>)>,
        wave_idx: usize,
        cx: &mut Context<Self>,
    ) {
        let mut wave_ids: Vec<String> = Vec::with_capacity(results.len());
        let session_seed = self.external_catalog.shelf_session_seed;
        {
            let shelves = self.external_catalog.shelves_mut(surface);
            for (id, res) in results {
                wave_ids.push(id.clone());
                if let Some(shelf) = shelves.iter_mut().find(|s| s.spec.id == id) {
                    shelf.loading = false;
                    match res {
                        Ok(mut reply) => {
                            let scope = format!("{}:p0", shelf.spec.id);
                            shuffle_for_session(&mut reply.items, session_seed, &scope);
                            let n = reply.items.len() as u32;
                            shelf.next_skip = n;
                            shelf.has_more = n > 0;
                            shelf.raw_items = reply.items;
                            shelf.error = reply.error;
                        }
                        Err(err) => {
                            shelf.has_more = false;
                            shelf.error = Some(err);
                        }
                    }
                }
            }
        }
        if surface == ShelfSurface::Home && wave_idx == 0 {
            self.sync_home_hero_cache_from_shelves(cx);
        }
        self.recompute_all_surface_dedups();

        let posters: Vec<(String, String)> = self
            .external_catalog
            .shelves(surface)
            .iter()
            .filter(|s| wave_ids.iter().any(|id| id == &s.spec.id))
            .flat_map(|s| s.visible_items.iter().take(16))
            .map(|it| (it.imdb_id.clone(), it.poster.clone()))
            .collect();
        self.prefetch_catalog_item_posters(&posters, cx);
        cx.notify();
    }

    pub fn ensure_surface_shelves(&mut self, surface: ShelfSurface, cx: &mut Context<Self>) {
        if self.is_p2p_only_metadata() {
            return;
        }
        let (loaded, loading) = self.surface_flags(surface);
        if loaded || loading {
            return;
        }
        if self.api_client().is_none() {
            return;
        }
        let specs = match surface {
            ShelfSurface::Home => home_shelf_specs(),
            ShelfSurface::Movies => discover_movie_shelf_specs(),
            ShelfSurface::Series => discover_series_shelf_specs(),
            ShelfSurface::Recommendations => return,
        };
        self.external_catalog.ensure_scroll_handles(surface, &specs);
        let initial: Vec<ShelfData> = specs.into_iter().map(ShelfData::from_spec).collect();
        *self.external_catalog.shelves_mut(surface) = initial;
        self.set_surface_next_idx(surface, 0);
        self.load_next_shelf_wave(surface, cx);
    }

    /// Progressively loads one small wave of curated shelves (2 on initial boot, 3 on scroll)
    /// so idle RAM & MetalAtlas GPU textures stay lean until the user scrolls deeper.
    pub fn load_next_shelf_wave(&mut self, surface: ShelfSurface, cx: &mut Context<Self>) {
        if self.is_p2p_only_metadata() || surface == ShelfSurface::Recommendations {
            return;
        }
        let (_, loading) = self.surface_flags(surface);
        if loading {
            return;
        }
        let start = self.surface_next_idx(surface);
        let total = self.external_catalog.shelves(surface).len();
        if start >= total {
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        // Wave 0 loads the top 4 shelves immediately for fast first paint; Wave 1 loads all
        // remaining shelves right after so dedup stabilizes once and never shuffles cards on scroll.
        let wave_size = if start == 0 { 4 } else { total.saturating_sub(start) };
        let end = (start + wave_size).min(total);
        let wave_idx = if start == 0 { 0 } else { 1 };
        let wave: Vec<ShelfSpec> = {
            let shelves = self.external_catalog.shelves_mut(surface);
            for s in &mut shelves[start..end] {
                s.loading = true;
            }
            shelves[start..end].iter().map(|s| s.spec.clone()).collect()
        };
        self.set_surface_next_idx(surface, end);
        let already_loaded = start > 0;
        self.set_surface_flags(surface, already_loaded, true);
        cx.notify();

        cx.spawn(async move |this, cx| {
            let c_wave = client.clone();
            let wave_res = run_blocking(move || {
                std::thread::scope(|scope| {
                    let handles: Vec<_> = wave
                        .iter()
                        .map(|spec| {
                            let spec = spec.clone();
                            let c = c_wave.clone();
                            scope.spawn(move || {
                                let genre = (!spec.genre.is_empty()).then_some(spec.genre.as_str());
                                let res = if !spec.seed_imdb.is_empty() {
                                    match c.catalog_similar(&spec.seed_imdb, Some(&spec.media_type), 0, 24) {
                                        Ok(reply) if !reply.items.is_empty() || genre.is_none() => Ok(reply),
                                        _ => c.catalog_browse_with_genre(&spec.media_type, &spec.list, genre, None, 0),
                                    }
                                } else {
                                    c.catalog_browse_with_genre(&spec.media_type, &spec.list, genre, None, 0)
                                };
                                (spec.id, res)
                            })
                        })
                        .collect();
                    handles
                        .into_iter()
                        .filter_map(|h| h.join().ok())
                        .collect::<Vec<_>>()
                })
            })
            .await;

            let _ = this.update(cx, |this, cx| {
                let any_ok = match wave_res {
                    Ok(results) => {
                        let ok = results.iter().any(|(_, r)| r.as_ref().is_ok_and(|b| !b.items.is_empty()));
                        this.apply_wave_results(surface, results, wave_idx, cx);
                        ok
                    }
                    Err(_) => false,
                };
                this.set_surface_flags(surface, already_loaded || any_ok, false);
                cx.notify();
                // Proactively preload the next shelf wave in the background after a short yield
                // so scrolling down hits populated shelves with zero empty gaps or spinners.
                if this.surface_next_idx(surface) < this.external_catalog.shelves(surface).len() {
                    cx.spawn(async move |this, cx| {
                        cx.background_executor().timer(std::time::Duration::from_millis(250)).await;
                        let _ = this.update(cx, |this, cx| {
                            this.load_next_shelf_wave(surface, cx);
                        });
                    })
                    .detach();
                }
            });
        })
        .detach();
    }

    pub fn prefetch_shelf_visible_posters(
        &mut self,
        surface: ShelfSurface,
        shelf_id: &str,
        scroll_x: f32,
        cx: &mut Context<Self>,
    ) {
        let first_idx = ((-scroll_x).max(0.0) / 172.0) as usize;
        let pairs: Vec<(String, String)> = self
            .external_catalog
            .shelves(surface)
            .iter()
            .find(|s| s.spec.id == shelf_id)
            .map(|s| {
                s.visible_items
                    .iter()
                    .skip(first_idx)
                    .take(14)
                    .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                    .collect()
            })
            .unwrap_or_default();
        if !pairs.is_empty() {
            self.prefetch_catalog_item_posters(&pairs, cx);
        }
    }

    pub fn load_more_shelf(
        &mut self,
        surface: ShelfSurface,
        shelf_id: String,
        cx: &mut Context<Self>,
    ) {
        if self.is_p2p_only_metadata() {
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        let (spec, skip) = {
            let shelves = self.external_catalog.shelves_mut(surface);
            let Some(shelf) = shelves.iter_mut().find(|s| s.spec.id == shelf_id) else {
                return;
            };
            if shelf.loading || shelf.loading_more || !shelf.has_more {
                return;
            }
            shelf.loading_more = true;
            shelf.error = None;
            (shelf.spec.clone(), shelf.next_skip)
        };
        cx.notify();

        cx.spawn(async move |this, cx| {
            let spec_req = spec.clone();
            let res = run_blocking(move || {
                let genre = (!spec_req.genre.is_empty()).then_some(spec_req.genre.as_str());
                if !spec_req.seed_imdb.is_empty() {
                    match client.catalog_similar(&spec_req.seed_imdb, Some(&spec_req.media_type), skip, 24) {
                        Ok(reply) => Ok(reply),
                        Err(_) => client.catalog_browse_with_genre(&spec_req.media_type, &spec_req.list, genre, None, skip),
                    }
                } else {
                    client.catalog_browse_with_genre(&spec_req.media_type, &spec_req.list, genre, None, skip)
                }
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                let mut extra_excluded = HashSet::new();
                if surface == ShelfSurface::Recommendations {
                    extra_excluded.extend(watched_imdb_set(&this.recent_watched_titles(32)));
                } else {
                    let filter = match surface {
                        ShelfSurface::Movies => Some("movie"),
                        ShelfSurface::Series => Some("series"),
                        _ => None,
                    };
                    extra_excluded.extend(this.collect_rec_visible_keys(filter));
                }
                if let Some(h) = this.active_home_hero_imdb() {
                    extra_excluded.insert(h);
                }
                let sibling_excluded = collect_sibling_keys(
                    this.external_catalog.shelves(surface),
                    &shelf_id,
                    &extra_excluded,
                );

                let mut new_posters: Vec<(String, String)> = Vec::new();
                let session_seed = this.external_catalog.shelf_session_seed;
                if let Some(shelf) = this
                    .external_catalog
                    .shelves_mut(surface)
                    .iter_mut()
                    .find(|s| s.spec.id == shelf_id)
                {
                    shelf.loading_more = false;
                    match outcome {
                        Ok(mut reply) => {
                            let incoming_len = reply.items.len() as u32;
                            if incoming_len == 0 {
                                shelf.has_more = false;
                            } else {
                                if shelf.spec.seed_imdb.is_empty() {
                                    let scope = format!("{shelf_id}:skip:{skip}");
                                    shuffle_for_session(&mut reply.items, session_seed, &scope);
                                }
                                let before = shelf.raw_items.len();
                                let merged = merge_page_items(
                                    &shelf.raw_items,
                                    &reply.items,
                                    &sibling_excluded,
                                );
                                let added = merged.len().saturating_sub(before);
                                new_posters = merged[before..]
                                    .iter()
                                    .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                                    .collect();
                                shelf.raw_items = merged;
                                shelf.next_skip = shelf.next_skip.saturating_add(incoming_len);
                                if added == 0 && incoming_len < 10 {
                                    shelf.has_more = false;
                                }
                            }
                        }
                        Err(err) => {
                            shelf.error = Some(err);
                        }
                    }
                }
                this.recompute_all_surface_dedups();
                if !new_posters.is_empty() {
                    this.prefetch_catalog_item_posters(&new_posters, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn set_watch_genre(&mut self, media_type: String, genre: String, cx: &mut Context<Self>) {
        let mt = if media_type == "series" { "series" } else { "movie" }.to_string();
        let g = genre.trim().to_string();
        self.external_catalog.watch_genre_media_type = mt.clone();
        self.external_catalog.watch_genre = g.clone();
        self.external_catalog.watch_grid_seq = self.external_catalog.watch_grid_seq.wrapping_add(1);
        let seq = self.external_catalog.watch_grid_seq;

        if g.is_empty() {
            self.external_catalog.watch_grid_items.clear();
            self.external_catalog.watch_grid_next_skip = 0;
            self.external_catalog.watch_grid_has_more = true;
            self.external_catalog.watch_grid_loading = false;
            self.external_catalog.watch_grid_loading_more = false;
            self.external_catalog.watch_grid_error = None;
            let surface = if mt == "series" {
                ShelfSurface::Series
            } else {
                ShelfSurface::Movies
            };
            self.ensure_surface_shelves(surface, cx);
            cx.notify();
            return;
        }

        let Some(client) = self.api_client() else {
            return;
        };
        self.external_catalog.watch_grid_items.clear();
        self.external_catalog.watch_grid_next_skip = 0;
        self.external_catalog.watch_grid_has_more = true;
        self.external_catalog.watch_grid_loading = true;
        self.external_catalog.watch_grid_loading_more = false;
        self.external_catalog.watch_grid_error = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let mt_req = mt.clone();
            let g_req = g.clone();
            let res = run_blocking(move || {
                client.catalog_browse_with_genre(&mt_req, "top", Some(&g_req), None, 0)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.watch_grid_seq != seq {
                    return;
                }
                this.external_catalog.watch_grid_loading = false;
                match outcome {
                    Ok(mut reply) => {
                        let scope = format!("watch_grid:{mt}:{g}:skip:0");
                        shuffle_for_session(
                            &mut reply.items,
                            this.external_catalog.shelf_session_seed,
                            &scope,
                        );
                        let incoming_len = reply.items.len() as u32;
                        let deduped = merge_page_items(&[], &reply.items, &HashSet::new());
                        let posters: Vec<(String, String)> = deduped
                            .iter()
                            .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                            .collect();
                        this.external_catalog.watch_grid_items = deduped;
                        this.external_catalog.watch_grid_next_skip = incoming_len;
                        this.external_catalog.watch_grid_has_more = incoming_len > 0;
                        this.external_catalog.watch_grid_error = reply.error.map(Into::into);
                        this.prefetch_catalog_item_posters(&posters, cx);
                    }
                    Err(err) => {
                        this.external_catalog.watch_grid_has_more = false;
                        this.external_catalog.watch_grid_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn load_more_watch_grid(&mut self, cx: &mut Context<Self>) {
        let cat = &mut self.external_catalog;
        if cat.watch_genre.is_empty()
            || cat.watch_grid_loading
            || cat.watch_grid_loading_more
            || !cat.watch_grid_has_more
        {
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        let mt = self.external_catalog.watch_genre_media_type.clone();
        let genre = self.external_catalog.watch_genre.clone();
        let skip = self.external_catalog.watch_grid_next_skip;
        let seq = self.external_catalog.watch_grid_seq;
        self.external_catalog.watch_grid_loading_more = true;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let mt_req = mt.clone();
            let genre_req = genre.clone();
            let res = run_blocking(move || {
                client.catalog_browse_with_genre(&mt_req, "top", Some(&genre_req), None, skip)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.watch_grid_seq != seq {
                    return;
                }
                this.external_catalog.watch_grid_loading_more = false;
                match outcome {
                    Ok(mut reply) => {
                        let incoming_len = reply.items.len() as u32;
                        if incoming_len == 0 {
                            this.external_catalog.watch_grid_has_more = false;
                        } else {
                            let scope = format!("watch_grid:{mt}:{genre}:skip:{skip}");
                            shuffle_for_session(
                                &mut reply.items,
                                this.external_catalog.shelf_session_seed,
                                &scope,
                            );
                            let before = this.external_catalog.watch_grid_items.len();
                            let merged = merge_page_items(
                                &this.external_catalog.watch_grid_items,
                                &reply.items,
                                &HashSet::new(),
                            );
                            let added = merged.len().saturating_sub(before);
                            let posters: Vec<(String, String)> = merged[before..]
                                .iter()
                                .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                                .collect();
                            this.external_catalog.watch_grid_items = merged;
                            this.external_catalog.watch_grid_next_skip =
                                this.external_catalog.watch_grid_next_skip.saturating_add(incoming_len);
                            if added == 0 && incoming_len < 10 {
                                this.external_catalog.watch_grid_has_more = false;
                            }
                            this.prefetch_catalog_item_posters(&posters, cx);
                        }
                    }
                    Err(err) => {
                        this.external_catalog.watch_grid_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn open_catalog_shelf(
        &mut self,
        spec: ShelfSpec,
        initial_items: Vec<CatalogBrowseItem>,
        next_skip: u32,
        has_more: bool,
        cx: &mut Context<Self>,
    ) {
        let deduped = merge_page_items(&[], &initial_items, &HashSet::new());
        let list_mode = if spec.list.eq_ignore_ascii_case("imdbRating") {
            "imdbRating".to_string()
        } else {
            "top".to_string()
        };
        let needs_initial = deduped.is_empty();
        let posters: Vec<(String, String)> = deduped
            .iter()
            .take(40)
            .map(|it| (it.imdb_id.clone(), it.poster.clone()))
            .collect();
        self.detail = Some(DetailView::CatalogShelf(spec.id.clone()));
        self.screen = Screen::List;
        self.external_catalog.browse_shelf_seq =
            self.external_catalog.browse_shelf_seq.wrapping_add(1);
        self.external_catalog.browse_shelf = Some(ShelfBrowseState {
            spec,
            list_mode,
            items: deduped,
            next_skip,
            has_more: has_more || needs_initial,
            loading: needs_initial,
            loading_more: false,
            error: None,
        });
        if !posters.is_empty() {
            self.prefetch_catalog_item_posters(&posters, cx);
        }
        if needs_initial {
            self.fetch_browse_shelf_page(true, cx);
        } else {
            cx.notify();
        }
    }

    pub fn set_browse_shelf_list_mode(&mut self, list_mode: &'static str, cx: &mut Context<Self>) {
        let Some(browse) = self.external_catalog.browse_shelf.as_mut() else {
            return;
        };
        if browse.list_mode == list_mode {
            return;
        }
        browse.list_mode = list_mode.to_string();
        browse.items.clear();
        browse.next_skip = 0;
        browse.has_more = true;
        browse.loading = true;
        browse.loading_more = false;
        browse.error = None;
        self.external_catalog.browse_shelf_seq =
            self.external_catalog.browse_shelf_seq.wrapping_add(1);
        self.fetch_browse_shelf_page(true, cx);
    }

    pub fn load_more_browse_shelf(&mut self, cx: &mut Context<Self>) {
        let Some(browse) = self.external_catalog.browse_shelf.as_ref() else {
            return;
        };
        if browse.loading || browse.loading_more || !browse.has_more {
            return;
        }
        self.fetch_browse_shelf_page(false, cx);
    }

    fn fetch_browse_shelf_page(&mut self, is_initial: bool, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        let (spec, list_mode, skip) = {
            let Some(browse) = self.external_catalog.browse_shelf.as_mut() else {
                return;
            };
            if is_initial {
                browse.loading = true;
            } else {
                browse.loading_more = true;
            }
            browse.error = None;
            (browse.spec.clone(), browse.list_mode.clone(), browse.next_skip)
        };
        let seq = self.external_catalog.browse_shelf_seq;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let shelf_id_scope = spec.id.clone();
            let list_scope = list_mode.clone();
            let res = run_blocking(move || {
                let genre = (!spec.genre.is_empty()).then_some(spec.genre.as_str());
                if !spec.seed_imdb.is_empty() {
                    match client.catalog_similar(&spec.seed_imdb, Some(&spec.media_type), skip, 24) {
                        Ok(reply) => Ok(reply),
                        Err(_) => client.catalog_browse_with_genre(&spec.media_type, &list_mode, genre, None, skip),
                    }
                } else {
                    client.catalog_browse_with_genre(&spec.media_type, &list_mode, genre, None, skip)
                }
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.browse_shelf_seq != seq {
                    return;
                }
                let mut new_posters = Vec::new();
                let session_seed = this.external_catalog.shelf_session_seed;
                if let Some(browse) = this.external_catalog.browse_shelf.as_mut() {
                    browse.loading = false;
                    browse.loading_more = false;
                    match outcome {
                        Ok(mut reply) => {
                            let incoming_len = reply.items.len() as u32;
                            if incoming_len == 0 {
                                browse.has_more = false;
                            } else {
                                if browse.spec.seed_imdb.is_empty() {
                                    let scope = format!("browse:{shelf_id_scope}:{list_scope}:skip:{skip}");
                                    shuffle_for_session(&mut reply.items, session_seed, &scope);
                                }
                                let before = browse.items.len();
                                let merged =
                                    merge_page_items(&browse.items, &reply.items, &HashSet::new());
                                let added = merged.len().saturating_sub(before);
                                new_posters = merged[before..]
                                    .iter()
                                    .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                                    .collect();
                                browse.items = merged;
                                browse.next_skip = browse.next_skip.saturating_add(incoming_len);
                                if added == 0 && incoming_len < 10 {
                                    browse.has_more = false;
                                }
                            }
                            if let Some(err) = reply.error {
                                browse.error = Some(err.into());
                            }
                        }
                        Err(err) => {
                            browse.error = Some(err.into());
                        }
                    }
                }
                if !new_posters.is_empty() {
                    this.prefetch_catalog_item_posters(&new_posters, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn maybe_paginate_main_scroll(&mut self, cx: &mut Context<Self>) {
        let now = std::time::Instant::now();
        if self
            .last_scroll_prefetch
            .is_some_and(|at| now.duration_since(at) < std::time::Duration::from_millis(160))
        {
            return;
        }
        self.last_scroll_prefetch = Some(now);
        let max_y: f32 = self.main_scroll_handle.max_offset().y.into();
        let off_y: f32 = self.main_scroll_handle.offset().y.into();
        // Hydrate any missing visible posters around the current vertical scroll position.
        if self.detail.is_none() && matches!(self.room, Room::Home | Room::Watch(_)) {
            let surface = match &self.room {
                Room::Watch(WatchKind::Movies) => ShelfSurface::Movies,
                Room::Watch(WatchKind::Series) => ShelfSurface::Series,
                _ => ShelfSurface::Home,
            };
            let approx_shelf = ((-off_y).max(0.0) / 330.0) as usize;
            let start = approx_shelf.saturating_sub(1);
            let pairs: Vec<(String, String)> = self
                .external_catalog
                .shelves(surface)
                .iter()
                .filter(|s| !s.visible_items.is_empty())
                .skip(start)
                .take(5)
                .flat_map(|s| s.visible_items.iter().take(18))
                .filter(|it| {
                    let k = format!("poster:{}", it.imdb_id);
                    !self.discover_thumbs.contains_key(&k)
                        && !self.discover_thumbs_pending.contains(&k)
                        && !self.is_thumb_recently_failed(&k)
                })
                .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                .collect();
            if !pairs.is_empty() {
                self.prefetch_catalog_item_posters(&pairs, cx);
            }
        }
        if max_y <= 0.0 || (max_y + off_y) > 560.0 {
            return;
        }
        if matches!(self.detail, Some(DetailView::CatalogShelf(_))) {
            self.load_more_browse_shelf(cx);
        } else if self.detail.is_none()
            && ((matches!(self.room, Room::Home)
                && matches!(self.home_scope, crate::app::HomeScope::All | crate::app::HomeScope::Watch))
                || matches!(self.room, Room::Watch(WatchKind::All)))
        {
            self.load_next_shelf_wave(ShelfSurface::Home, cx);
        } else if self.detail.is_none()
            && matches!(self.room, Room::Watch(WatchKind::Movies | WatchKind::Series))
            && self.external_catalog.watch_genre.is_empty()
        {
            let surface = match self.room {
                Room::Watch(WatchKind::Movies) => ShelfSurface::Movies,
                _ => ShelfSurface::Series,
            };
            self.load_next_shelf_wave(surface, cx);
        } else if self.detail.is_none()
            && matches!(self.room, Room::Watch(WatchKind::Movies | WatchKind::Series))
            && !self.external_catalog.watch_genre.is_empty()
        {
            self.load_more_watch_grid(cx);
        } else if self.detail.is_none()
            && matches!(self.room, Room::Discover)
            && self.discover_tab == DiscoverTab::Cinema
        {
            self.load_more_external_catalog(cx);
        }
    }

    pub fn set_cinema_genre(&mut self, genre: String, cx: &mut Context<Self>) {
        self.external_catalog.cinema_genre = genre.trim().to_string();
        let mt = self.external_catalog.media_type.clone();
        let q = self.external_catalog.query.clone();
        self.load_external_catalog(mt, q, cx);
    }

    pub fn load_external_catalog(&mut self, media_type: String, query: String, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        let mt = if media_type == "series" { "series" } else { "movie" }.to_string();
        let q = query.trim().to_string();
        let genre = self.external_catalog.cinema_genre.clone();
        self.external_catalog.media_type = mt.clone();
        self.external_catalog.query = q.clone();
        self.external_catalog.next_skip = 0;
        self.external_catalog.has_more = true;
        self.external_catalog.loading = true;
        self.external_catalog.loading_more = false;
        self.external_catalog.cinema_seq = self.external_catalog.cinema_seq.wrapping_add(1);
        let seq = self.external_catalog.cinema_seq;
        self.external_catalog.error = None;
        self.external_catalog.note = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let mt_req = mt.clone();
            let q_req = q.clone();
            let g_req = genre.clone();
            let res = run_blocking(move || {
                let q_opt = (!q_req.is_empty()).then_some(q_req.as_str());
                let g_opt = (!g_req.is_empty()).then_some(g_req.as_str());
                client.catalog_browse_with_genre(&mt_req, "top", g_opt, q_opt, 0)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.cinema_seq != seq {
                    return;
                }
                this.external_catalog.loading = false;
                this.external_catalog.loaded = true;
                match outcome {
                    Ok(mut reply) => {
                        if q.trim().is_empty() {
                            let scope = format!("cinema:{mt}:{genre}:skip:0");
                            shuffle_for_session(
                                &mut reply.items,
                                this.external_catalog.shelf_session_seed,
                                &scope,
                            );
                        }
                        let incoming_len = reply.items.len() as u32;
                        let deduped = merge_page_items(&[], &reply.items, &HashSet::new());
                        let poster_pairs: Vec<(String, String)> = deduped
                            .iter()
                            .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                            .collect();
                        this.external_catalog.items = deduped;
                        this.external_catalog.next_skip = incoming_len;
                        this.external_catalog.has_more = incoming_len > 0 && q.is_empty();
                        this.external_catalog.note = reply.note.map(Into::into);
                        this.external_catalog.error = reply.error.map(Into::into);
                        this.prefetch_catalog_item_posters(&poster_pairs, cx);
                    }
                    Err(err) => {
                        this.external_catalog.has_more = false;
                        this.external_catalog.error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn load_more_external_catalog(&mut self, cx: &mut Context<Self>) {
        if self.external_catalog.loading
            || self.external_catalog.loading_more
            || !self.external_catalog.has_more
            || !self.external_catalog.query.is_empty()
        {
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        let mt = self.external_catalog.media_type.clone();
        let genre = self.external_catalog.cinema_genre.clone();
        let skip = self.external_catalog.next_skip;
        let seq = self.external_catalog.cinema_seq;
        self.external_catalog.loading_more = true;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let mt_req = mt.clone();
            let genre_req = genre.clone();
            let res = run_blocking(move || {
                let g_opt = (!genre_req.is_empty()).then_some(genre_req.as_str());
                client.catalog_browse_with_genre(&mt_req, "top", g_opt, None, skip)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.cinema_seq != seq {
                    return;
                }
                this.external_catalog.loading_more = false;
                match outcome {
                    Ok(mut reply) => {
                        let incoming_len = reply.items.len() as u32;
                        if incoming_len == 0 {
                            this.external_catalog.has_more = false;
                        } else {
                            if this.external_catalog.query.trim().is_empty() {
                                let scope = format!("cinema:{mt}:{genre}:skip:{skip}");
                                shuffle_for_session(
                                    &mut reply.items,
                                    this.external_catalog.shelf_session_seed,
                                    &scope,
                                );
                            }
                            let before = this.external_catalog.items.len();
                            let merged = merge_page_items(
                                &this.external_catalog.items,
                                &reply.items,
                                &HashSet::new(),
                            );
                            let added = merged.len().saturating_sub(before);
                            let posters: Vec<(String, String)> = merged[before..]
                                .iter()
                                .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                                .collect();
                            this.external_catalog.items = merged;
                            this.external_catalog.next_skip =
                                this.external_catalog.next_skip.saturating_add(incoming_len);
                            if added == 0 && incoming_len < 10 {
                                this.external_catalog.has_more = false;
                            }
                            this.prefetch_catalog_item_posters(&posters, cx);
                        }
                    }
                    Err(err) => {
                        this.external_catalog.error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn submit_cinema_search(&mut self, cx: &mut Context<Self>) {
        let q = self.cinema_search_input.read(cx).value().trim().to_string();
        let mt = self.external_catalog.media_type.clone();
        self.load_external_catalog(mt, q, cx);
    }

    pub fn search_external_catalog(&mut self, query: String, cx: &mut Context<Self>) {
        let q = query.trim().to_string();
        if q.is_empty() {
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        self.external_catalog.search_query = q.clone();
        self.external_catalog.search_loading = true;
        cx.notify();

        let (parsed_req, _) = parse_unified_search_query(&q);
        let stripped = strip_episode_tag_from_query(&q);
        let browse_q = if stripped.is_empty() { q.clone() } else { stripped };
        let imdb_lookup = parsed_req.imdb_id;

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                let exact = imdb_lookup
                    .as_deref()
                    .and_then(|tt| client.catalog_title(tt, None).ok())
                    .map(|det| CatalogBrowseItem {
                        imdb_id: det.imdb_id,
                        id: det.id,
                        media_type: det.media_type,
                        title: det.title,
                        year: det.year,
                        rating: det.rating,
                        runtime: det.runtime,
                        genres: det.genres,
                        description: det.description,
                        poster: det.poster,
                        backdrop: det.backdrop,
                        in_library: det.in_library,
                        saved_locally: det.saved_locally,
                        library_copies: det.library_copies,
                    });
                let movies = client.catalog_browse("movie", "top", Some(&browse_q), 0).ok();
                let series = client.catalog_browse("series", "top", Some(&browse_q), 0).ok();
                (exact, movies, series)
            })
            .await;
            let Ok((exact, movies, series)) = res else { return };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.search_query != q {
                    return;
                }
                this.external_catalog.search_loading = false;
                let mut pairs = Vec::new();
                let mut movie_items: Vec<CatalogBrowseItem> = movies
                    .map(|m| m.items.into_iter().take(8).collect())
                    .unwrap_or_default();
                let mut series_items: Vec<CatalogBrowseItem> = series
                    .map(|s| s.items.into_iter().take(8).collect())
                    .unwrap_or_default();
                if let Some(ex) = exact {
                    if ex.media_type == "series" {
                        if !series_items.iter().any(|i| i.imdb_id == ex.imdb_id) {
                            series_items.insert(0, ex);
                        }
                    } else if !movie_items.iter().any(|i| i.imdb_id == ex.imdb_id) {
                        movie_items.insert(0, ex);
                    }
                }
                this.external_catalog.search_movies = movie_items;
                this.external_catalog.search_series = series_items;
                for it in this
                    .external_catalog
                    .search_movies
                    .iter()
                    .chain(this.external_catalog.search_series.iter())
                {
                    pairs.push((it.imdb_id.clone(), it.poster.clone()));
                }
                this.prefetch_catalog_item_posters(&pairs, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn prefetch_actor_headshots(&mut self, cast: &[String], cx: &mut Context<Self>) {
        if self.is_p2p_only_metadata() {
            return;
        }
        let mut seen = HashSet::new();
        let mut targets: Vec<(String, String)> = Vec::new();
        for name in cast.iter().take(12) {
            let trimmed = name.trim();
            if trimmed.is_empty() || !seen.insert(trimmed.to_lowercase()) {
                continue;
            }
            let key = format!("actor:{trimmed}");
            if self.discover_thumbs.contains_key(&key)
                || self.discover_thumbs_pending.contains(&key)
                || self.is_thumb_recently_failed(&key)
            {
                continue;
            }
            self.discover_thumbs_pending.insert(key.clone());
            targets.push((trimmed.to_string(), key));
        }
        if targets.is_empty() {
            return;
        }
        let svg_renderer = cx.svg_renderer();
        cx.spawn(async move |this, cx| {
            for chunk in targets.chunks(6) {
                let batch = chunk.to_vec();
                let svg_chunk = svg_renderer.clone();
                let fetched = run_blocking(move || {
                    std::thread::scope(|s| {
                        let handles: Vec<_> = batch
                            .iter()
                            .map(|(name, key)| {
                                let name = name.clone();
                                let key = key.clone();
                                let svg = svg_chunk.clone();
                                s.spawn(move || {
                                    let img = crate::api::fetch_actor_headshot_bytes(&name)
                                        .ok()
                                        .and_then(|bytes| {
                                            crate::app::decode_art_image(
                                                bytes,
                                                crate::app::ART_MAX_COVER_PX,
                                                false,
                                                svg,
                                            )
                                        });
                                    (key, img)
                                })
                            })
                            .collect();
                        handles
                            .into_iter()
                            .filter_map(|h| h.join().ok())
                            .collect::<Vec<_>>()
                    })
                })
                .await;
                let Ok(results) = fetched else { break };
                let _ = this.update(cx, |this, cx| {
                    let mut changed = false;
                    for (key, img) in results {
                        this.discover_thumbs_pending.remove(&key);
                        if let Some(im) = img {
                            this.store_thumb(key, im, cx);
                            changed = true;
                        } else {
                            this.mark_thumb_failed(key);
                        }
                    }
                    if changed {
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn load_similar_titles(
        &mut self,
        imdb_id: String,
        title: String,
        media_type: String,
        genres: Vec<String>,
        year: Option<u32>,
        cx: &mut Context<Self>,
    ) {
        if self.is_p2p_only_metadata() {
            self.external_catalog.detail_similar_key.clear();
            self.external_catalog.detail_similar.clear();
            self.external_catalog.detail_similar_loading = false;
            self.external_catalog.detail_similar_seq =
                self.external_catalog.detail_similar_seq.wrapping_add(1);
            return;
        }
        let mt = if media_type.trim().eq_ignore_ascii_case("series")
            || media_type.trim().eq_ignore_ascii_case("tv")
        {
            "series".to_string()
        } else {
            "movie".to_string()
        };
        let cache_key = similar_detail_cache_key(&imdb_id, &title, &mt);
        self.external_catalog.detail_similar_key = cache_key.clone();
        self.external_catalog
            .shelf_scroll_handles
            .entry("detail_similar".to_string())
            .or_default()
            .set_offset(point(px(0.), px(0.)));

        if let Some(cached) = self.external_catalog.detail_similar_cache.get(&cache_key).cloned() {
            self.external_catalog.detail_similar_seq =
                self.external_catalog.detail_similar_seq.wrapping_add(1);
            let pairs: Vec<(String, String)> = cached
                .iter()
                .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                .collect();
            self.external_catalog.detail_similar = cached;
            self.external_catalog.detail_similar_loading = false;
            self.prefetch_catalog_item_posters(&pairs, cx);
            cx.notify();
            return;
        }

        let Some(client) = self.api_client() else {
            self.external_catalog.detail_similar.clear();
            self.external_catalog.detail_similar_loading = false;
            return;
        };
        self.external_catalog.detail_similar_seq =
            self.external_catalog.detail_similar_seq.wrapping_add(1);
        let seq = self.external_catalog.detail_similar_seq;
        self.external_catalog.detail_similar.clear();
        self.external_catalog.detail_similar_loading = true;
        let session_seed = self.external_catalog.shelf_session_seed;
        cx.notify();

        let input = SimilarFetchInput {
            imdb_id,
            title,
            media_type: mt,
            genres,
            year,
            session_seed,
        };
        cx.spawn(async move |this, cx| {
            let fetched = run_blocking(move || fetch_and_rank_similar_titles(&client, input)).await;
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.detail_similar_seq != seq {
                    return;
                }
                this.external_catalog.detail_similar_loading = false;
                if let Ok(ranked) = fetched {
                    if !ranked.is_empty() {
                        let cache = &mut this.external_catalog.detail_similar_cache;
                        if cache.len() >= 48
                            && !cache.contains_key(&cache_key)
                            && let Some(evict) = cache.keys().next().cloned()
                        {
                            cache.remove(&evict);
                        }
                        cache.insert(cache_key, ranked.clone());
                    }
                    let pairs: Vec<(String, String)> = ranked
                        .iter()
                        .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                        .collect();
                    this.external_catalog.detail_similar = ranked;
                    this.prefetch_catalog_item_posters(&pairs, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn open_catalog_title(&mut self, imdb_id: String, media_type: String, cx: &mut Context<Self>) {
        let clean = imdb_id.trim().trim_start_matches("imdb:").to_string();
        if clean.is_empty() {
            return;
        }
        let mt = if media_type == "series" { "series" } else { "movie" }.to_string();
        self.main_scroll_handle.set_offset(point(px(0.), px(0.)));
        self.detail = Some(DetailView::CatalogTitle(clean.clone(), mt.clone()));
        self.screen = Screen::List;
        self.external_catalog.detail_imdb = clean.clone();
        self.external_catalog.detail = None;
        self.external_catalog.detail_loading = true;
        self.external_catalog.detail_error = None;
        self.external_catalog.detail_season = 1;

        let sim_key = similar_detail_cache_key(&clean, "", &mt);
        self.external_catalog.detail_similar_key = sim_key.clone();
        self.external_catalog.detail_similar_seq =
            self.external_catalog.detail_similar_seq.wrapping_add(1);
        self.external_catalog
            .shelf_scroll_handles
            .entry("detail_similar".to_string())
            .or_default()
            .set_offset(point(px(0.), px(0.)));
        if let Some(cached) = self.external_catalog.detail_similar_cache.get(&sim_key).cloned() {
            let pairs: Vec<(String, String)> = cached
                .iter()
                .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                .collect();
            self.external_catalog.detail_similar = cached;
            self.external_catalog.detail_similar_loading = false;
            self.prefetch_catalog_item_posters(&pairs, cx);
        } else {
            self.external_catalog.detail_similar.clear();
            self.external_catalog.detail_similar_loading = !self.is_p2p_only_metadata();
        }

        self.prefetch_hero_art(clean.clone(), None, cx);
        cx.notify();

        let Some(client) = self.api_client() else {
            self.external_catalog.detail_loading = false;
            self.external_catalog.detail_similar_loading = false;
            self.external_catalog.detail_error = Some("Local engine is still starting.".into());
            cx.notify();
            return;
        };

        cx.spawn(async move |this, cx| {
            let id_req = clean.clone();
            let mt_req = mt.clone();
            let res = run_blocking(move || client.catalog_title(&id_req, Some(&mt_req))).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.external_catalog.detail_imdb != clean {
                    return;
                }
                this.external_catalog.detail_loading = false;
                match outcome {
                    Ok(detail) => {
                        if !this.is_p2p_only_metadata()
                            && detail.source != "p2p"
                            && !detail.imdb_id.trim().is_empty()
                        {
                            let rating_x10 = detail
                                .rating
                                .trim()
                                .parse::<f32>()
                                .ok()
                                .filter(|v| *v > 0.0)
                                .map(|v| (v * 10.0).round().clamp(1.0, 100.0) as u16);
                            let runtime_min = detail
                                .runtime
                                .split_whitespace()
                                .find_map(|tok| tok.parse::<u16>().ok())
                                .filter(|&m| m > 0);
                            let items = detail
                                .episodes
                                .iter()
                                .take(512)
                                .filter(|e| e.episode > 0)
                                .map(|e| peartube::api::MetaDetailItemWriteback {
                                    label: e.title.clone(),
                                    sub_id: if !e.id.trim().is_empty() {
                                        e.id.clone()
                                    } else {
                                        format!(
                                            "imdb:{}:s{:02}e{:02}",
                                            detail.imdb_id, e.season, e.episode
                                        )
                                    },
                                    season: e.season.min(u16::MAX as u32) as u16,
                                    number: e.episode.min(u16::MAX as u32) as u16,
                                    runtime_min: 0,
                                })
                                .collect();
                            peartube::api::enqueue_meta_detail_writeback(
                                this.api_client().as_ref(),
                                peartube::api::MetaDetailWriteback {
                                    imdb: detail.imdb_id.clone(),
                                    kind: Some(detail.media_type.clone()),
                                    title: detail.title.clone(),
                                    year: detail.year.and_then(|y| u16::try_from(y).ok()),
                                    rating_x10,
                                    runtime_min,
                                    genres: detail.genres.clone(),
                                    synopsis: detail.description.clone(),
                                    cast: detail.cast.clone(),
                                    directors: detail.director.clone(),
                                    items,
                                },
                            );
                        }
                        let first_season = detail
                            .episodes
                            .iter()
                            .map(|e| e.season)
                            .filter(|&s| s > 0)
                            .min()
                            .unwrap_or(1);
                        let pair = vec![(detail.imdb_id.clone(), detail.poster.clone())];
                        let cast_names = detail.cast.clone();
                        let sim_imdb = detail.imdb_id.clone();
                        let sim_title = detail.title.clone();
                        let sim_mt = detail.media_type.clone();
                        let sim_genres = detail.genres.clone();
                        let sim_year = detail.year;
                        let backfilled = this.backfill_watch_progress_from_detail(&detail);
                        this.external_catalog.detail_season = first_season;
                        this.external_catalog.detail = Some(detail);
                        this.prefetch_catalog_item_posters(&pair, cx);
                        this.prefetch_actor_headshots(&cast_names, cx);
                        this.load_similar_titles(
                            sim_imdb,
                            sim_title,
                            sim_mt,
                            sim_genres,
                            sim_year,
                            cx,
                        );
                        if backfilled {
                            this.ensure_recommendation_shelves(cx);
                        }
                    }
                    Err(err) => {
                        this.external_catalog.detail_similar_loading = false;
                        this.external_catalog.detail_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn cast_external_cascade(
        &mut self,
        req: ExternalSearchRequest,
        meta: PlayTargetMeta,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            self.fail("Local engine is still starting — wait a moment and try again.".into(), cx);
            return;
        };
        self.external_play_busy_seq = self.external_play_busy_seq.wrapping_add(1);
        let busy_owner = self.external_play_busy_seq;
        self.external_play_busy_owner = Some(busy_owner);
        self.external_play_busy = true;
        self.clear_error(cx);
        cx.spawn_in(window, async move |this, cx| {
            let meta_for_resolve = meta.clone();
            let res = run_blocking(move || {
                let reply = client.external_play(&req)?;
                reply.into_playable(&meta_for_resolve, &client)
            })
            .await
            .and_then(|r| r);
            let _ = this.update_in(cx, |this, window, cx| {
                // Guard the entire completion by owner: a stale/canceled cast must neither clear a
                // newer request's busy flag nor open a cast sheet (#7).
                if this.external_play_busy_owner != Some(busy_owner) {
                    return;
                }
                this.external_play_busy = false;
                this.external_play_busy_owner = None;
                match res {
                    Ok((entry, _ext_ctx)) => {
                        let target = this.pending_cast_for(&entry, 0);
                        this.open_cast_sheet(Some(target), window, cx);
                    }
                    Err(err) => {
                        this.fail(err, cx);
                    }
                }
            });
        })
        .detach();
    }

    pub fn play_external_cascade(
        &mut self,
        req: ExternalSearchRequest,
        meta: PlayTargetMeta,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.set_standalone_single_video_queue(VideoQueueItem::from_external(req.clone(), meta.clone(), None));
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        let seq = self.video_queue_play_seq;
        if let (Some(season), Some(episode)) = (meta.season, meta.episode)
            && let Some(imdb_id) = req
                .imdb_id
                .clone()
                .or_else(|| crate::video_queue::extract_imdb_id(&meta.id))
        {
            if let Some(detail) = self.external_catalog.detail.as_ref()
                && detail.imdb_id.eq_ignore_ascii_case(&imdb_id)
                && !detail.episodes.is_empty()
            {
                let (items, start_idx) = build_catalog_series_queue(detail, None, Some((season, episode)));
                if !items.is_empty() {
                    self.video_queue = items;
                    self.video_queue_index = Some(start_idx);
                    self.video_queue_shuffle = false;
                    self.video_queue_label = detail.title.clone();
                }
            } else {
                self.expand_series_queue_from_catalog(imdb_id, (season, episode), None, seq, cx);
            }
        }
        self.resolve_and_play_external(req, meta, seq, window, cx);
    }

    pub fn resolve_and_play_external(
        &mut self,
        req: ExternalSearchRequest,
        meta: PlayTargetMeta,
        seq: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            self.fail("Local engine is still starting — wait a moment and try again.".into(), cx);
            return;
        };
        let loading_label = match (meta.season, meta.episode) {
            (Some(s), Some(e)) => format!("Loading {}…", format_episode_tag(s, e)),
            _ => format!("Loading {}…", meta.title),
        };
        self.external_play_busy_seq = self.external_play_busy_seq.wrapping_add(1);
        let busy_owner = self.external_play_busy_seq;
        self.external_play_busy_owner = Some(busy_owner);
        self.external_play_busy = true;
        self.clear_error(cx);
        self.set_player_advancing(Some(loading_label), cx);
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let meta_for_resolve = meta.clone();
            let res = run_blocking(move || {
                let reply = client.external_play(&req)?;
                reply.into_playable(&meta_for_resolve, &client)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                // Guard by owner first: a canceled/newer request must not act at all, and the owner
                // retirement must run even when the queue seq moved on (e.g. close_player), so Play
                // never stays disabled (#7).
                if this.external_play_busy_owner != Some(busy_owner) {
                    return;
                }
                this.external_play_busy = false;
                this.external_play_busy_owner = None;
                if this.video_queue_play_seq != seq {
                    return;
                }
                this.set_player_advancing(None, cx);
                match outcome {
                    Ok((entry, ext_ctx)) => {
                        this.sources_picker = None;
                        if this.cast.session.is_some() {
                            this.cast_entry_or_sheet(entry, 0, window, cx);
                        } else {
                            this.play_with_external(entry, 0, ext_ctx, window, cx);
                        }
                    }
                    Err(err) => {
                        this.fail(err, cx);
                    }
                }
            });
        })
        .detach();
    }

    pub fn open_sources_picker(
        &mut self,
        req: ExternalSearchRequest,
        meta: PlayTargetMeta,
        cx: &mut Context<Self>,
    ) {
        self.hood_open = false;
        self.cast_modal = None;
        self.add_modal = None;
        // A fresh picker supersedes any in-flight resolve/save from a previous one (#5).
        self.sources_picker_seq = self.sources_picker_seq.wrapping_add(1);
        self.sources_picker = Some(SourcesPickerState {
            meta: meta.clone(),
            loading: true,
            resolving_id: None,
            saving_id: None,
            allow_local_fallback_id: None,
            result: None,
            error: None,
            notice: None,
        });
        cx.notify();

        let Some(client) = self.api_client() else {
            if let Some(p) = &mut self.sources_picker {
                p.loading = false;
                p.error = Some("Local engine is still starting.".into());
            }
            cx.notify();
            return;
        };

        let target_id = meta.id.clone();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_search(&req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if let Some(p) = &mut this.sources_picker
                    && p.meta.id == target_id
                {
                    p.loading = false;
                    match outcome {
                        Ok(search_res) => p.result = Some(search_res),
                        Err(err) => p.error = Some(err.into()),
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn close_sources_picker(&mut self, cx: &mut Context<Self>) {
        self.sources_picker = None;
        // Closing the picker revokes any in-flight candidate resolve so it cannot start playback
        // after the picker is gone (#5).
        self.sources_picker_seq = self.sources_picker_seq.wrapping_add(1);
        cx.notify();
    }

    pub fn play_sources_candidate(
        &mut self,
        candidate_id: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            return;
        };
        let Some(meta) = self.sources_picker.as_ref().map(|p| p.meta.clone()) else {
            return;
        };
        if let Some(p) = &mut self.sources_picker {
            p.resolving_id = Some(candidate_id.clone());
            p.error = None;
            p.notice = None;
        }
        // Each resolve supersedes any earlier one under the same picker (#5).
        self.sources_picker_seq = self.sources_picker_seq.wrapping_add(1);
        let resolve_seq = self.sources_picker_seq;
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let cid = candidate_id.clone();
            let meta_for_queue = meta.clone();
            let res = run_blocking(move || {
                let reply = client.external_resolve(&cid)?;
                reply.into_playable(&meta, &client)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                // Revoked (picker dismissed, or a newer candidate chosen): do not start playback (#5).
                if this.sources_picker_seq != resolve_seq || this.sources_picker.is_none() {
                    return;
                }
                match outcome {
                    Ok((entry, ext_ctx)) => {
                        this.sources_picker = None;
                        this.populate_series_queue_for_playback(&entry, Some(&meta_for_queue), cx);
                        if this.cast.session.is_some() {
                            this.cast_entry_or_sheet(entry, 0, window, cx);
                        } else {
                            this.play_with_external(entry, 0, ext_ctx, window, cx);
                        }
                    }
                    Err(err) => {
                        if let Some(p) = &mut this.sources_picker {
                            p.resolving_id = None;
                            p.error = Some(err.into());
                        }
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub fn save_sources_candidate(&mut self, candidate_id: String, home_relay: bool, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        let Some(meta) = self.sources_picker.as_ref().map(|p| p.meta.clone()) else {
            return;
        };
        if let Some(p) = &mut self.sources_picker {
            p.saving_id = Some(candidate_id.clone());
            p.allow_local_fallback_id = None;
            p.error = None;
            p.notice = None;
        }
        cx.notify();

        let target = if home_relay { "relay" } else { "local" };
        let cid_err = candidate_id.clone();
        let save_req = build_external_save_request(None, Some(candidate_id), &meta, target);

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_save(&save_req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                match outcome {
                    Ok(saved) => {
                        let msg = if saved.target == "relay" {
                            format!("Sent \"{}\" to Home Relay.", saved.title)
                        } else {
                            format!("Queued \"{}\" to save in PearTube.", saved.title)
                        };
                        if let Some(p) = &mut this.sources_picker {
                            p.saving_id = None;
                            p.allow_local_fallback_id = None;
                            p.notice = Some(msg.clone().into());
                        }
                        this.show_notice(msg.into(), cx);
                        this.refresh_jobs(cx);
                    }
                    Err(err) => {
                        if let Some(p) = &mut this.sources_picker {
                            p.saving_id = None;
                            if home_relay && is_local_torrent_relay_error(&err) {
                                p.allow_local_fallback_id = Some(cid_err);
                                p.error = Some(
                                    "Embedded BitTorrent streams save to this device — click \"Save locally\" on the release.".into(),
                                );
                            } else {
                                p.error = Some(err.into());
                            }
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn save_active_external_stream(&mut self, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        let play_entity = match &self.screen {
            Screen::Play(entity) => entity.clone(),
            _ => match &self.floating_pip {
                Some(pip) => pip.view.read(cx).play_entity(),
                None => return,
            },
        };
        let Some(ext) = play_entity.read(cx).external_ctx().cloned() else {
            return;
        };
        if !ext.can_save_to_peartube || ext.saving || ext.token.is_empty() {
            return;
        }
        play_entity.update(cx, |p, cx| p.set_external_save_state(true, None, None, cx));
        // Weak handle (#8): the save must not keep a closed PlayScreen alive; skip the UI update
        // if the player is gone by the time the request completes.
        let weak = play_entity.downgrade();

        if ext.provider == "discover-video" {
            let title = ext.title.clone();
            let req = AcquireRequest {
                id: ext.media_id.clone(),
                title: title.clone(),
                url: ext.token.clone(),
                page: true,
                audio: false,
                music: None,
            };
            let weak = weak.clone();
            cx.spawn(async move |this, cx| {
                let res = run_blocking(move || client.acquire(&req)).await;
                let outcome = match res {
                    Ok(inner) => inner,
                    Err(err) => Err(err),
                };
                let _ = this.update(cx, |this, cx| {
                    match outcome {
                        Ok(job) => {
                            let msg = format!("Saving \"{title}\" to your PearTube library.");
                            this.jobs.retain(|j| j.job_id != job.job_id);
                            this.jobs.insert(0, job);
                            this.had_active_jobs = true;
                            this.ensure_jobs_poller(cx);
                            if let Some(play_entity) = weak.upgrade() {
                                play_entity.update(cx, |p, cx| {
                                    p.set_external_save_state(false, Some(msg.clone()), None, cx);
                                });
                            }
                            this.show_notice(msg.into(), cx);
                        }
                        Err(err) => {
                            if let Some(play_entity) = weak.upgrade() {
                                play_entity.update(cx, |p, cx| {
                                    p.set_external_save_state(false, None, Some(err.clone()), cx);
                                });
                            }
                            this.fail(err, cx);
                        }
                    }
                    cx.notify();
                });
            })
            .detach();
            return;
        }

        let target = if ext.home_relay_configured && !ext.provider.eq_ignore_ascii_case("bittorrent") {
            "relay"
        } else {
            "local"
        };
        let meta = PlayTargetMeta {
            id: ext.media_id.clone(),
            title: ext.title.clone(),
            year: ext.year,
            season: ext.season,
            episode: ext.episode,
        };
        let save_req = build_external_save_request(Some(ext.token.clone()), None, &meta, target);

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_save(&save_req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                match outcome {
                    Ok(saved) => {
                        let msg = if saved.target == "relay" {
                            format!("Sent \"{}\" to Home Relay.", saved.title)
                        } else {
                            format!("Saving \"{}\" to your PearTube library.", saved.title)
                        };
                        if let Some(play_entity) = weak.upgrade() {
                            play_entity.update(cx, |p, cx| {
                                p.set_external_save_state(false, Some(msg.clone()), None, cx);
                            });
                        }
                        this.show_notice(msg.into(), cx);
                        this.refresh_jobs(cx);
                    }
                    Err(err) => {
                        if let Some(play_entity) = weak.upgrade() {
                            play_entity.update(cx, |p, cx| {
                                p.set_external_save_state(false, None, Some(err.clone()), cx);
                            });
                        }
                        this.fail(err, cx);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    // ---- Reusable Curated Discovery Shelf Rail, Genre Bar, & "See All" Browse View ----

    pub(crate) fn render_shelf_poster_card(
        &self,
        item: &CatalogBrowseItem,
        card_id: String,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let imdb = item.imdb_id.clone();
        let mt = item.media_type.clone();
        let poster = self.catalog_poster_image(&item.imdb_id, &item.poster);
        let badge = if item.saved_locally {
            Some("Saved")
        } else if item.in_library {
            Some("In Library")
        } else {
            None
        };
        let sub = match (item.year, item.rating.trim().is_empty()) {
            (Some(y), false) => format!("{y} · ★ {}", item.rating.trim()),
            (Some(y), true) => y.to_string(),
            (None, false) => format!("★ {}", item.rating.trim()),
            (None, true) => String::new(),
        };
        v_flex()
            .id(SharedString::from(card_id))
            .flex_none()
            .w(px(156.))
            .gap_2()
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open_catalog_title(imdb.clone(), mt.clone(), cx);
            }))
            .child(
                div()
                    .rounded(px(12.))
                    .hover(|s| s.opacity(0.92))
                    .overflow_hidden()
                    .child(video_art_with_poster(&item.title, badge, poster, 156., 234.)),
            )
            .child(
                v_flex()
                    .gap_0p5()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .hover(|s| s.text_color(rgb(PEARL)))
                            .truncate()
                            .child(item.title.clone()),
                    )
                    .when(!sub.is_empty(), |col| {
                        col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
                    }),
            )
    }

    fn render_shelf_header(
        &self,
        surface: ShelfSurface,
        shelf: &ShelfData,
        id_prefix: &str,
        scroll_handle: ScrollHandle,
        cx: &mut Context<Self>,
    ) -> Div {
        let shelf_id_left = shelf.spec.id.clone();
        let shelf_id_right = shelf.spec.id.clone();
        let shelf_id_all = shelf.spec.id.clone();
        let has_more_right = shelf.has_more;
        let left_handle = scroll_handle.clone();
        let right_handle = scroll_handle;
        let sid = shelf.spec.id.as_str();

        h_flex()
            .justify_between()
            .items_center()
            .gap_3()
            .child(
                v_flex()
                    .min_w_0()
                    .gap_0p5()
                    .child(
                        div()
                            .text_lg()
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(PEARL))
                            .truncate()
                            .child(shelf.spec.title.clone()),
                    )
                    .when_some(shelf.spec.subtitle.clone(), |col, sub| {
                        col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
                    }),
            )
            .child(
                h_flex()
                    .flex_none()
                    .items_center()
                    .gap_1p5()
                    .child(shelf_step_button(format!("{id_prefix}-{sid}-prev"), Lucide::ChevronLeft).on_click(
                        cx.listener(move |this, _, _, cx| {
                            let bounds_w: f32 = left_handle.bounds().size.width.into();
                            let step = (bounds_w * 0.78).max(520.0);
                            let cur = left_handle.offset();
                            let cur_x: f32 = cur.x.into();
                            let next_x = (cur_x + step).min(0.0);
                            left_handle.set_offset(point(px(next_x), cur.y));
                            this.prefetch_shelf_visible_posters(surface, &shelf_id_left, next_x, cx);
                            cx.notify();
                        }),
                    ))
                    .child(shelf_step_button(format!("{id_prefix}-{sid}-next"), Lucide::ChevronRight).on_click(
                        cx.listener(move |this, _, _, cx| {
                            let bounds_w: f32 = right_handle.bounds().size.width.into();
                            let step = (bounds_w * 0.78).max(520.0);
                            let max_x: f32 = right_handle.max_offset().x.into();
                            let cur = right_handle.offset();
                            let cur_x: f32 = cur.x.into();
                            let next_x = if max_x > 0.0 {
                                (cur_x - step).max(-max_x)
                            } else {
                                cur_x
                            };
                            right_handle.set_offset(point(px(next_x), cur.y));
                            this.prefetch_shelf_visible_posters(surface, &shelf_id_right, next_x, cx);
                            if has_more_right && (max_x <= 0.0 || (max_x + next_x) <= 360.0) {
                                this.load_more_shelf(surface, shelf_id_right.clone(), cx);
                            }
                            cx.notify();
                        }),
                    ))
                    .child(
                        Button::new(SharedString::from(format!("{id_prefix}-{sid}-see-all")))
                            .ghost()
                            .small()
                            .label("See all")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let found = this
                                    .external_catalog
                                    .shelves(surface)
                                    .iter()
                                    .find(|s| s.spec.id == shelf_id_all)
                                    .map(|s| {
                                        let items = if !s.raw_items.is_empty() {
                                            s.raw_items.clone()
                                        } else {
                                            s.visible_items.clone()
                                        };
                                        (s.spec.clone(), items, s.next_skip, s.has_more)
                                    });
                                if let Some((spec, items, next_skip, has_more)) = found {
                                    this.open_catalog_shelf(spec, items, next_skip, has_more, cx);
                                }
                            })),
                    ),
            )
    }

    pub(crate) fn shelf_rail_height(shelf: &ShelfData) -> f32 {
        if shelf.spec.subtitle.is_some() {
            352.0
        } else {
            334.0
        }
    }

    /// Virtualizes vertical shelf rails against `main_scroll_handle`: shelves more than 1200px
    /// outside the viewport render a single exact-height spacer div instead of hundreds of poster
    /// elements, keeping vertical scrolling O(visible shelves) with zero layout shift.
    pub(crate) fn render_windowed_shelf_rail(
        &self,
        surface: ShelfSurface,
        shelf: &ShelfData,
        id_prefix: &str,
        shelf_top_y: f32,
        cx: &mut Context<Self>,
    ) -> Div {
        let shelf_h = Self::shelf_rail_height(shelf);
        let scroll_y = (-f32::from(self.main_scroll_handle.offset().y)).max(0.0);
        let viewport_h = f32::from(self.main_scroll_handle.bounds().size.height).max(900.0);
        const OVERSCAN: f32 = 1200.0;
        if shelf_top_y + shelf_h < scroll_y - OVERSCAN
            || shelf_top_y > scroll_y + viewport_h + OVERSCAN
        {
            return div().w_full().h(px(shelf_h));
        }
        self.render_catalog_shelf_rail(surface, shelf, id_prefix, cx)
    }

    pub(crate) fn render_catalog_shelf_rail(
        &self,
        surface: ShelfSurface,
        shelf: &ShelfData,
        id_prefix: &str,
        cx: &mut Context<Self>,
    ) -> Div {
        let shelf_h = Self::shelf_rail_height(shelf);
        let scroll_handle = self.external_catalog.scroll_handle_for(surface, &shelf.spec.id);
        let wheel_handle = scroll_handle.clone();
        let shelf_id_wheel = shelf.spec.id.clone();
        let shelf_id_tile = shelf.spec.id.clone();
        let sid = shelf.spec.id.as_str();
        let has_more = shelf.has_more;
        let loading_more = shelf.loading_more;
        let show_initial_loading = shelf.loading && shelf.visible_items.is_empty();

        v_flex()
            .h(px(shelf_h))
            .gap_3()
            .child(self.render_shelf_header(surface, shelf, id_prefix, scroll_handle.clone(), cx))
            .child(if show_initial_loading {
                h_flex()
                    .items_center()
                    .gap_2()
                    .py_6()
                    .child(Spinner::new().small().color(rgb(BRAND).into()))
                    .child(div().text_xs().text_color(rgb(DIM)).child("Loading shelf…"))
                    .into_any_element()
            } else {
                h_flex()
                    .id(SharedString::from(format!("{id_prefix}-{sid}-rail")))
                    .w_full()
                    .overflow_x_scroll()
                    .lock_scroll_axis()
                    .track_scroll(&scroll_handle)
                    .gap_4()
                    .pb_2()
                    .on_scroll_wheel(cx.listener(move |this, _ev: &ScrollWheelEvent, _, cx| {
                        let now = std::time::Instant::now();
                        if this
                            .last_scroll_prefetch
                            .is_some_and(|at| now.duration_since(at) < std::time::Duration::from_millis(160))
                        {
                            return;
                        }
                        this.last_scroll_prefetch = Some(now);
                        let max_x: f32 = wheel_handle.max_offset().x.into();
                        let off_x: f32 = wheel_handle.offset().x.into();
                        this.prefetch_shelf_visible_posters(surface, &shelf_id_wheel, off_x, cx);
                        if max_x > 0.0 && (max_x + off_x) <= 360.0 {
                            this.load_more_shelf(surface, shelf_id_wheel.clone(), cx);
                        }
                    }))
                    .children({
                        const CARD_STRIDE: f32 = 172.0; // 156px card + 16px gap_4
                        const CARD_GAP: f32 = 16.0;
                        let off_x = (-f32::from(scroll_handle.offset().x)).max(0.0);
                        let viewport_w = f32::from(scroll_handle.bounds().size.width).max(1280.0);
                        let total = shelf.visible_items.len();
                        let start = ((off_x / CARD_STRIDE).floor() as usize)
                            .saturating_sub(2)
                            .min(total);
                        let visible_count = ((viewport_w / CARD_STRIDE).ceil() as usize + 5).max(10);
                        let end = (start + visible_count).min(total);
                        let mut elems: Vec<AnyElement> =
                            Vec::with_capacity((end - start) + 2);
                        if start > 0 {
                            let lead_w = (start as f32 * CARD_STRIDE - CARD_GAP).max(0.0);
                            elems.push(div().flex_none().w(px(lead_w)).h(px(1.)).into_any_element());
                        }
                        for (idx, item) in shelf.visible_items[start..end].iter().enumerate() {
                            let abs_idx = start + idx;
                            elems.push(
                                self.render_shelf_poster_card(
                                    item,
                                    format!("{id_prefix}-{sid}-{abs_idx}-{}", item.imdb_id),
                                    cx,
                                )
                                .into_any_element(),
                            );
                        }
                        if end < total {
                            let trail_w = ((total - end) as f32 * CARD_STRIDE - CARD_GAP).max(0.0);
                            elems.push(div().flex_none().w(px(trail_w)).h(px(1.)).into_any_element());
                        }
                        elems
                    })
                    .when(loading_more, |row| {
                        row.child(
                            v_flex()
                                .flex_none()
                                .w(px(156.))
                                .h(px(234.))
                                .rounded(px(12.))
                                .bg(rgb(CARD_ELEVATED))
                                .items_center()
                                .justify_center()
                                .gap_2()
                                .child(Spinner::new().small().color(rgb(BRAND).into()))
                                .child(div().text_xs().text_color(rgb(DIM)).child("Loading more…")),
                        )
                    })
                    .when(!loading_more && has_more && !shelf.visible_items.is_empty(), |row| {
                        row.child(
                            v_flex()
                                .id(SharedString::from(format!("{id_prefix}-{sid}-load-more")))
                                .flex_none()
                                .w(px(156.))
                                .h(px(234.))
                                .rounded(px(12.))
                                .bg(rgb(CARD_ELEVATED))
                                .items_center()
                                .justify_center()
                                .gap_2()
                                .cursor_pointer()
                                .hover(|s| s.bg(hsla(228. / 360., 0.26, 0.20, 1.0)))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.load_more_shelf(surface, shelf_id_tile.clone(), cx);
                                }))
                                .child(
                                    Icon::new(Lucide::Plus)
                                        .with_size(px(20.))
                                        .text_color(rgb(BRAND_HOVER)),
                                )
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(rgb(PEARL))
                                        .child("Load more"),
                                ),
                        )
                    })
                    .into_any_element()
            })
    }

    fn render_similar_skeleton_rail() -> AnyElement {
        h_flex()
            .w_full()
            .overflow_hidden()
            .gap_4()
            .pb_2()
            .children((0..6).map(|idx| {
                v_flex()
                    .id(SharedString::from(format!("similar-skel-{idx}")))
                    .flex_none()
                    .w(px(156.))
                    .gap_2()
                    .child(
                        div()
                            .w(px(156.))
                            .h(px(234.))
                            .rounded(px(12.))
                            .bg(rgb(CARD_ELEVATED)),
                    )
                    .child(
                        div()
                            .w(px(118.))
                            .h(px(12.))
                            .rounded(px(4.))
                            .bg(hsla(0., 0., 1., 0.06)),
                    )
                    .child(
                        div()
                            .w(px(76.))
                            .h(px(10.))
                            .rounded(px(4.))
                            .bg(hsla(0., 0., 1., 0.04)),
                    )
            }))
            .into_any_element()
    }

    pub(crate) fn render_similar_titles_section(
        &self,
        media_type: &str,
        cx: &mut Context<Self>,
    ) -> Option<AnyElement> {
        if self.is_p2p_only_metadata() {
            return None;
        }
        let cat = &self.external_catalog;
        let show_loading = cat.detail_similar_loading && cat.detail_similar.is_empty();
        if !show_loading && cat.detail_similar.is_empty() {
            return None;
        }

        let heading = if media_type.eq_ignore_ascii_case("series") {
            "Similar Shows"
        } else {
            "Similar Movies"
        };
        let scroll_handle = cat
            .shelf_scroll_handles
            .get("detail_similar")
            .cloned()
            .unwrap_or_default();
        let left_handle = scroll_handle.clone();
        let right_handle = scroll_handle.clone();

        let header = h_flex()
            .justify_between()
            .items_center()
            .gap_3()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(PEARL))
                    .truncate()
                    .child(heading),
            )
            .when(!show_loading, |row| {
                row.child(
                    h_flex()
                        .flex_none()
                        .items_center()
                        .gap_1p5()
                        .child(
                            shelf_step_button("detail-similar-prev".to_string(), Lucide::ChevronLeft)
                                .on_click(cx.listener(move |_, _, _, cx| {
                                    let bounds_w: f32 = left_handle.bounds().size.width.into();
                                    let step = (bounds_w * 0.78).max(520.0);
                                    let cur = left_handle.offset();
                                    let cur_x: f32 = cur.x.into();
                                    let next_x = (cur_x + step).min(0.0);
                                    left_handle.set_offset(point(px(next_x), cur.y));
                                    cx.notify();
                                })),
                        )
                        .child(
                            shelf_step_button("detail-similar-next".to_string(), Lucide::ChevronRight)
                                .on_click(cx.listener(move |_, _, _, cx| {
                                    let bounds_w: f32 = right_handle.bounds().size.width.into();
                                    let step = (bounds_w * 0.78).max(520.0);
                                    let max_x: f32 = right_handle.max_offset().x.into();
                                    let cur = right_handle.offset();
                                    let cur_x: f32 = cur.x.into();
                                    let next_x = if max_x > 0.0 {
                                        (cur_x - step).max(-max_x)
                                    } else {
                                        cur_x
                                    };
                                    right_handle.set_offset(point(px(next_x), cur.y));
                                    cx.notify();
                                })),
                        ),
                )
            });

        let body = if show_loading {
            Self::render_similar_skeleton_rail()
        } else {
            h_flex()
                .id("detail-similar-rail")
                .w_full()
                .overflow_x_scroll()
                .lock_scroll_axis()
                .track_scroll(&scroll_handle)
                .gap_4()
                .pb_2()
                .children(cat.detail_similar.iter().enumerate().map(|(idx, item)| {
                    self.render_shelf_poster_card(
                        item,
                        format!("similar-{idx}-{}", item.imdb_id),
                        cx,
                    )
                }))
                .into_any_element()
        };

        Some(v_flex().gap_3p5().child(header).child(body).into_any_element())
    }

    pub(crate) fn render_watch_genre_bar(
        &self,
        media_type: &'static str,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let active_genre = if self.external_catalog.watch_genre_media_type == media_type {
            self.external_catalog.watch_genre.as_str()
        } else {
            ""
        };
        h_flex()
            .id(SharedString::from(format!("watch-genres-{media_type}")))
            .w_full()
            .overflow_x_scroll()
            .gap_2()
            .pb_1()
            .children(discover_genres().iter().enumerate().map(|(idx, &(genre_id, label))| {
                let is_on = active_genre.eq_ignore_ascii_case(genre_id);
                let g_owned = genre_id.to_string();
                let mt_owned = media_type.to_string();
                div()
                    .id(SharedString::from(format!("watch-genre-{media_type}-{idx}")))
                    .flex_none()
                    .px_3p5()
                    .py_1p5()
                    .rounded(px(99.))
                    .bg(if is_on {
                        Hsla::from(rgb(PEARL))
                    } else {
                        Hsla::from(rgb(CARD_ELEVATED))
                    })
                    .border_1()
                    .border_color(if is_on {
                        Hsla::from(rgb(PEARL))
                    } else {
                        transparent_black()
                    })
                    .text_xs()
                    .font_weight(if is_on { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                    .text_color(if is_on { rgb(PEARL_INK) } else { rgb(DIM) })
                    .cursor_pointer()
                    .hover(|s| {
                        if is_on {
                            s
                        } else {
                            s.bg(hsla(0., 0., 1., 0.11)).text_color(rgb(INK))
                        }
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.set_watch_genre(mt_owned.clone(), g_owned.clone(), cx);
                    }))
                    .child(label)
            }))
    }

    pub(crate) fn render_watch_genre_grid(&self, cx: &mut Context<Self>) -> Div {
        let cat = &self.external_catalog;
        let heading = format!(
            "{} {}",
            cat.watch_genre,
            if cat.watch_genre_media_type == "series" {
                "TV Shows"
            } else {
                "Movies"
            }
        );
        let mt_clear = cat.watch_genre_media_type.clone();

        v_flex()
            .gap_4()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2p5()
                            .child(
                                div()
                                    .text_lg()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(PEARL))
                                    .child(heading),
                            )
                            .when(!cat.watch_grid_items.is_empty(), |row| {
                                row.child(
                                    div()
                                        .text_xs()
                                        .text_color(rgb(DIM))
                                        .child(plural(cat.watch_grid_items.len(), "title", "titles")),
                                )
                            }),
                    )
                    .child(
                        Button::new("watch-genre-clear")
                            .ghost()
                            .small()
                            .icon(Icon::new(Lucide::X))
                            .label("All genres")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.set_watch_genre(mt_clear.clone(), String::new(), cx);
                            })),
                    ),
            )
            .when_some(cat.watch_grid_error.clone(), |col, err| {
                col.child(div().text_xs().text_color(rgb(DANGER)).child(err))
            })
            .child(if cat.watch_grid_loading && cat.watch_grid_items.is_empty() {
                h_flex()
                    .items_center()
                    .gap_2()
                    .py_10()
                    .child(Spinner::new().small().color(rgb(BRAND).into()))
                    .child(div().text_sm().text_color(rgb(DIM)).child("Loading titles…"))
                    .into_any_element()
            } else if cat.watch_grid_items.is_empty() {
                div()
                    .py_10()
                    .text_sm()
                    .text_color(rgb(DIM))
                    .child("No titles found for this genre.")
                    .into_any_element()
            } else {
                v_flex()
                    .gap_5()
                    .child(
                        h_flex()
                            .gap_4()
                            .flex_wrap()
                            .children(cat.watch_grid_items.iter().enumerate().map(|(i, item)| {
                                self.render_shelf_poster_card(
                                    item,
                                    format!("watch-ggrid-{i}-{}", item.imdb_id),
                                    cx,
                                )
                            })),
                    )
                    .when(cat.watch_grid_loading_more, |col| {
                        col.child(
                            h_flex()
                                .justify_center()
                                .items_center()
                                .gap_2()
                                .py_4()
                                .child(Spinner::new().small().color(rgb(BRAND).into()))
                                .child(div().text_xs().text_color(rgb(DIM)).child("Loading more…")),
                        )
                    })
                    .when(!cat.watch_grid_loading_more && cat.watch_grid_has_more, |col| {
                        col.child(
                            h_flex().justify_center().pt_2().child(
                                Button::new("watch-ggrid-load-more")
                                    .ghost()
                                    .label("Load more")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.load_more_watch_grid(cx);
                                    })),
                            ),
                        )
                    })
                    .into_any_element()
            })
    }

    pub fn render_catalog_shelf_detail(&self, cx: &mut Context<Self>) -> Div {
        let back_btn = floating_back_pill("cat-shelf-back", cx);
        let Some(browse) = self.external_catalog.browse_shelf.as_ref() else {
            return detail_column()
                .pt(px(44.))
                .pb_24()
                .gap_5()
                .child(h_flex().child(back_btn))
                .child(div().text_sm().text_color(rgb(DIM)).child("Shelf unavailable."));
        };

        let is_top_rated = browse.list_mode.eq_ignore_ascii_case("imdbRating");
        let count_txt = plural(browse.items.len(), "title", "titles");

        detail_column()
            .pt(px(44.))
            .pb_24()
            .gap_6()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_4()
                    .child(h_flex().items_center().gap_3().child(back_btn))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .p_1()
                            .rounded(px(99.))
                            .bg(rgb(CARD_ELEVATED))
                            .child({
                                let b = Button::new("shelf-mode-top").small().label("Top");
                                let b = if !is_top_rated { b.primary() } else { b.ghost() };
                                b.on_click(cx.listener(|this, _, _, cx| {
                                    this.set_browse_shelf_list_mode("top", cx);
                                }))
                            })
                            .child({
                                let b = Button::new("shelf-mode-rated").small().label("Top Rated");
                                let b = if is_top_rated { b.primary() } else { b.ghost() };
                                b.on_click(cx.listener(|this, _, _, cx| {
                                    this.set_browse_shelf_list_mode("imdbRating", cx);
                                }))
                            }),
                    ),
            )
            .child(
                v_flex()
                    .gap_1()
                    .child(
                        h_flex()
                            .items_baseline()
                            .gap_3()
                            .flex_wrap()
                            .child(
                                div()
                                    .text_2xl()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(PEARL))
                                    .child(browse.spec.title.clone()),
                            )
                            .when(!browse.items.is_empty(), |row| {
                                row.child(div().text_sm().text_color(rgb(DIM)).child(count_txt))
                            }),
                    )
                    .when_some(browse.spec.subtitle.clone(), |col, sub| {
                        col.child(div().text_sm().text_color(rgb(DIM)).child(sub))
                    }),
            )
            .when_some(browse.error.clone(), |col, err| {
                col.child(div().text_sm().text_color(rgb(DANGER)).child(err))
            })
            .child(if browse.loading && browse.items.is_empty() {
                h_flex()
                    .items_center()
                    .gap_2()
                    .py_12()
                    .child(Spinner::new().small().color(rgb(BRAND).into()))
                    .child(div().text_sm().text_color(rgb(DIM)).child("Loading titles…"))
                    .into_any_element()
            } else if browse.items.is_empty() {
                div()
                    .py_12()
                    .text_sm()
                    .text_color(rgb(DIM))
                    .child("No titles available for this shelf.")
                    .into_any_element()
            } else {
                v_flex()
                    .gap_5()
                    .child(
                        h_flex()
                            .gap_4()
                            .flex_wrap()
                            .children(browse.items.iter().enumerate().map(|(idx, item)| {
                                self.render_shelf_poster_card(
                                    item,
                                    format!("shelf-det-{idx}-{}", item.imdb_id),
                                    cx,
                                )
                            })),
                    )
                    .when(browse.loading_more, |col| {
                        col.child(
                            h_flex()
                                .justify_center()
                                .items_center()
                                .gap_2()
                                .py_4()
                                .child(Spinner::new().small().color(rgb(BRAND).into()))
                                .child(div().text_xs().text_color(rgb(DIM)).child("Loading more…")),
                        )
                    })
                    .when(!browse.loading_more && browse.has_more, |col| {
                        col.child(
                            h_flex().justify_center().pt_2().child(
                                Button::new("shelf-det-load-more")
                                    .ghost()
                                    .label("Load more")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.load_more_browse_shelf(cx);
                                    })),
                            ),
                        )
                    })
                    .into_any_element()
            })
    }

    // ---- Cinema Catalog Browser (DiscoverTab::Cinema) ----

    pub fn render_cinema_catalog(&self, cx: &mut Context<Self>) -> Div {
        let cat = &self.external_catalog;
        let is_series = cat.media_type == "series";
        let busy = self.external_play_busy;

        v_flex()
            .gap_5()
            .child(self.render_cinema_toolbar(is_series, cat.loading, busy, cx))
            .when_some(cat.error.clone(), |d, err| {
                d.child(div().text_sm().text_color(rgb(DANGER)).child(err))
            })
            .when_some(cat.note.clone(), |d, note| {
                d.child(div().text_sm().text_color(rgb(DIM)).child(note))
            })
            .child(if cat.loading && cat.items.is_empty() {
                h_flex()
                    .items_center()
                    .gap_2()
                    .py_8()
                    .child(Spinner::new().small().color(rgb(BRAND).into()))
                    .child(div().text_sm().text_color(rgb(DIM)).child("Loading catalog…"))
                    .into_any_element()
            } else if cat.items.is_empty() {
                v_flex()
                    .p_6()
                    .gap_2()
                    .rounded(px(16.))
                    .bg(rgb(CARD_ELEVATED))
                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child("No titles found"))
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child("Try a different search, or configure Streaming Providers & Indexers in Settings."),
                    )
                    .into_any_element()
            } else {
                v_flex()
                    .gap_5()
                    .child(
                        h_flex()
                            .gap_4()
                            .flex_wrap()
                            .children(
                                cat.items
                                    .iter()
                                    .enumerate()
                                    .map(|(i, item)| self.render_catalog_card(i, item, "cinema", cx)),
                            ),
                    )
                    .when(cat.loading_more, |col| {
                        col.child(
                            h_flex()
                                .justify_center()
                                .items_center()
                                .gap_2()
                                .py_4()
                                .child(Spinner::new().small().color(rgb(BRAND).into()))
                                .child(div().text_xs().text_color(rgb(DIM)).child("Loading more…")),
                        )
                    })
                    .when(!cat.loading_more && cat.has_more && cat.query.is_empty(), |col| {
                        col.child(
                            h_flex().justify_center().pt_1().child(
                                Button::new("cinema-load-more")
                                    .ghost()
                                    .label("Load more")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.load_more_external_catalog(cx);
                                    })),
                            ),
                        )
                    })
                    .into_any_element()
            })
    }

    fn render_cinema_toolbar(
        &self,
        is_series: bool,
        loading: bool,
        play_busy: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let active_genre = self.external_catalog.cinema_genre.as_str();
        v_flex()
            .p_4()
            .gap_3()
            .rounded(px(16.))
            .bg(rgb(CARD_ELEVATED))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_3()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child({
                                let b = Button::new("cinema-type-movie").small().label("Movies");
                                let b = if !is_series { b.primary() } else { b.ghost() };
                                b.on_click(cx.listener(|this, _, _, cx| {
                                    let q = this.cinema_search_input.read(cx).value().trim().to_string();
                                    this.load_external_catalog("movie".into(), q, cx);
                                }))
                            })
                            .child({
                                let b = Button::new("cinema-type-series").small().label("Series");
                                let b = if is_series { b.primary() } else { b.ghost() };
                                b.on_click(cx.listener(|this, _, _, cx| {
                                    let q = this.cinema_search_input.read(cx).value().trim().to_string();
                                    this.load_external_catalog("series".into(), q, cx);
                                }))
                            })
                            .when(play_busy, |row| {
                                row.child(
                                    h_flex()
                                        .items_center()
                                        .gap_1p5()
                                        .ml_2()
                                        .child(Spinner::new().small().color(rgb(BRAND).into()))
                                        .child(div().text_xs().text_color(rgb(BRAND_HOVER)).child("Finding stream…")),
                                )
                            }),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(
                                Button::new("cinema-refresh")
                                    .ghost()
                                    .small()
                                    .disabled(loading)
                                    .label(if loading { "Loading…" } else { "Refresh" })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.submit_cinema_search(cx);
                                    })),
                            )
                            .child(
                                Button::new("cinema-open-providers")
                                    .ghost()
                                    .small()
                                    .icon(Icon::new(Lucide::SlidersHorizontal))
                                    .label("Providers")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.open_settings(window, cx);
                                    })),
                            ),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap_2()
                    .child(div().flex_1().child(Input::new(&self.cinema_search_input).cleanable(true)))
                    .child(
                        Button::new("cinema-search-go")
                            .primary()
                            .small()
                            .icon(Icon::new(Lucide::Search))
                            .label("Search")
                            .disabled(loading)
                            .on_click(cx.listener(|this, _, _, cx| this.submit_cinema_search(cx))),
                    ),
            )
            .child(
                h_flex()
                    .id("cinema-genre-pills")
                    .w_full()
                    .overflow_x_scroll()
                    .gap_1p5()
                    .pb_0p5()
                    .children(discover_genres().iter().enumerate().map(|(idx, &(genre_id, label))| {
                        let is_on = active_genre.eq_ignore_ascii_case(genre_id);
                        let g_owned = genre_id.to_string();
                        div()
                            .id(SharedString::from(format!("cinema-genre-{idx}")))
                            .flex_none()
                            .px_3()
                            .py_1()
                            .rounded(px(99.))
                            .bg(if is_on {
                                Hsla::from(rgb(PEARL))
                            } else {
                                Hsla::from(rgb(CARD))
                            })
                            .border_1()
                            .border_color(if is_on {
                                Hsla::from(rgb(PEARL))
                            } else {
                                transparent_black()
                            })
                            .text_xs()
                            .font_weight(if is_on { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                            .text_color(if is_on { rgb(PEARL_INK) } else { rgb(DIM) })
                            .cursor_pointer()
                            .hover(|s| {
                                if is_on {
                                    s
                                } else {
                                    s.bg(hsla(0., 0., 1., 0.11)).text_color(rgb(INK))
                                }
                            })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.set_cinema_genre(g_owned.clone(), cx);
                            }))
                            .child(label)
                    })),
            )
    }

    fn render_catalog_card(
        &self,
        idx: usize,
        item: &CatalogBrowseItem,
        id_prefix: &str,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let is_series = item.media_type == "series";
        let imdb_open = item.imdb_id.clone();
        let mt_open = item.media_type.clone();
        let (req_play, meta_play) =
            build_target_request(&item.imdb_id, &item.title, item.year, is_series.then_some((1, 1)));
        let (req_src, meta_src) = (req_play.clone(), meta_play.clone());
        let busy = self.external_play_busy;

        let mut meta_parts = Vec::new();
        if let Some(y) = item.year {
            meta_parts.push(y.to_string());
        }
        if !item.rating.is_empty() {
            meta_parts.push(format!("★ {}", item.rating));
        }
        let meta_line = meta_parts.join(" · ");
        let badge_txt = if item.saved_locally {
            Some("Saved")
        } else if item.in_library {
            Some("In Library")
        } else if is_series {
            Some("Series")
        } else {
            Some("Film")
        };

        v_flex()
            .id(SharedString::from(format!("{id_prefix}-cat-{idx}-{}", item.imdb_id)))
            .w(px(154.))
            .gap_2()
            .child(
                div()
                    .id(SharedString::from(format!("{id_prefix}-cat-art-{idx}")))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_catalog_title(imdb_open.clone(), mt_open.clone(), cx);
                    }))
                    .child(video_art_with_poster(
                        &item.title,
                        badge_txt,
                        self.catalog_poster_image(&item.imdb_id, &item.poster),
                        154.,
                        224.,
                    )),
            )
            .child(
                v_flex()
                    .gap_0p5()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .truncate()
                            .child(item.title.clone()),
                    )
                    .when(!meta_line.is_empty(), |col| {
                        col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta_line))
                    }),
            )
            .child(
                h_flex()
                    .gap_1p5()
                    .child(
                        Button::new(SharedString::from(format!("{id_prefix}-cat-play-{idx}")))
                            .primary()
                            .small()
                            .disabled(busy)
                            .icon(Icon::new(Lucide::Play))
                            .label(if is_series { "S01E01" } else { "Play" })
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.play_external_cascade(req_play.clone(), meta_play.clone(), window, cx);
                            })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("{id_prefix}-cat-src-{idx}")))
                            .ghost()
                            .small()
                            .label("Sources")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_sources_picker(req_src.clone(), meta_src.clone(), cx);
                            })),
                    ),
            )
    }

    // ---- Movies & TV Catalog Results inside Room::Search ----

    pub fn render_catalog_search_section(&self, typed: &str, cx: &mut Context<Self>) -> Div {
        let cat = &self.external_catalog;
        let asked = cat.search_query.eq_ignore_ascii_case(typed);
        let q_click = typed.to_string();
        let mut scored: Vec<(&CatalogBrowseItem, f64)> = if asked {
            cat.search_movies
                .iter()
                .chain(cat.search_series.iter())
                .enumerate()
                .map(|(idx, item)| {
                    let yr = item.year.map(|y| y.to_string()).unwrap_or_default();
                    let rel = crate::search_rank::text_relevance(typed, &item.title, &yr);
                    let base_rel = if rel > 0.0 {
                        rel
                    } else {
                        (30.0 - (idx as f64) * 2.0).max(14.0)
                    };
                    let pop = crate::search_rank::catalog_popularity_bonus(
                        (!item.rating.is_empty()).then_some(item.rating.as_str()),
                        !item.poster.is_empty(),
                        !item.backdrop.is_empty(),
                        item.year,
                        item.in_library,
                        item.saved_locally,
                    );
                    (item, base_rel + pop - (idx as f64) * 0.45)
                })
                .collect()
        } else {
            Vec::new()
        };
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        let combined: Vec<&CatalogBrowseItem> = scored.into_iter().take(12).map(|(item, _)| item).collect();
        let combined_empty = combined.is_empty();

        v_flex()
            .gap_3()
            .pt_4()
            .border_t_1()
            .border_color(divider())
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(div().text_base().font_weight(FontWeight::BOLD).child("Movies & TV Catalog"))
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("Play via PearTube P2P, P2P magnet index, or configured indexers and providers."),
                            ),
                    )
                    .child(
                        Button::new("search-catalog-ask")
                            .small()
                            .ghost()
                            .disabled(cat.search_loading)
                            .label(if cat.search_loading { "Searching…" } else { "Search catalog" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.search_external_catalog(q_click.clone(), cx);
                            })),
                    ),
            )
            .when(asked && !combined_empty, |col| {
                col.child(
                    h_flex()
                        .gap_4()
                        .flex_wrap()
                        .children(
                            combined
                                .iter()
                                .copied()
                                .enumerate()
                                .map(|(i, item)| self.render_catalog_card(i, item, "srch-cat", cx)),
                        ),
                )
            })
            .when(asked && combined_empty && !cat.search_loading, |col| {
                col.child(
                    div()
                        .text_xs()
                        .text_color(rgb(DIM))
                        .child("No matching catalog titles found."),
                )
            })
    }

    // ---- Catalog Title Detail (`DetailView::CatalogTitle`) ----

    pub fn render_catalog_title_detail(
        &self,
        _imdb_id: &str,
        _media_type: &str,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let cat = &self.external_catalog;
        let back_btn = floating_back_pill("cat-detail-back", cx);

        if cat.detail_loading {
            return detail_column()
                .py_6()
                .gap_5()
                .child(h_flex().child(back_btn))
                .child(
                    h_flex()
                        .items_center()
                        .gap_2()
                        .child(Spinner::new().small().color(rgb(BRAND).into()))
                        .child(div().text_sm().text_color(rgb(DIM)).child("Loading title details…")),
                )
                .into_any_element();
        }
        let Some(detail) = cat.detail.as_ref() else {
            let msg = cat
                .detail_error
                .clone()
                .unwrap_or_else(|| "Title details unavailable.".into());
            return detail_column()
                .py_6()
                .gap_4()
                .child(h_flex().child(back_btn))
                .child(div().text_sm().text_color(rgb(DANGER)).child(msg))
                .into_any_element();
        };

        let is_series = detail.media_type == "series" || !detail.episodes.is_empty();
        let seasons: Vec<u32> = detail
            .episodes
            .iter()
            .map(|e| e.season)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let active_season = if seasons.contains(&cat.detail_season) {
            cat.detail_season
        } else {
            seasons.first().copied().unwrap_or(1)
        };
        let visible_eps: Vec<&CatalogEpisode> = detail
            .episodes
            .iter()
            .filter(|e| seasons.len() <= 1 || e.season == active_season)
            .collect();

        v_flex()
            .w_full()
            .pb_24()
            .gap_7()
            .child(self.render_catalog_detail_hero(detail, is_series, active_season, cx))
            .when(!detail.cast.is_empty(), |root| {
                let cast = detail.cast.clone();
                root.child(
                    detail_column().child(
                        v_flex()
                            .gap_3p5()
                            .child(
                                h_flex()
                                    .justify_between()
                                    .items_center()
                                    .child(
                                        div()
                                            .text_lg()
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(rgb(PEARL))
                                            .child("Cast & Crew"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(DIM))
                                            .child("Click an actor to search"),
                                    ),
                            )
                            .child(
                                h_flex()
                                    .id("cat-detail-cast-rail")
                                    .w_full()
                                    .overflow_x_scroll()
                                    .gap_5()
                                    .pb_2()
                                    .children(cast.into_iter().take(12).enumerate().map(|(i, actor)| {
                                        let q = actor.clone();
                                        let photo = self
                                            .discover_thumbs
                                            .get(&format!("actor:{}", actor.trim()))
                                            .cloned();
                                        v_flex()
                                            .id(SharedString::from(format!("cat-cast-{i}")))
                                            .flex_none()
                                            .w(px(116.))
                                            .items_center()
                                            .gap_2p5()
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.search_for_artist(q.clone(), window, cx);
                                            }))
                                            .child(
                                                div()
                                                    .size(px(96.))
                                                    .rounded(px(999.))
                                                    .overflow_hidden()
                                                    .bg(hsla(228. / 360., 0.24, 0.14, 1.0))
                                                    .border_1()
                                                    .border_color(art_edge())
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .child(if let Some(im) = photo {
                                                        img(im)
                                                            .size_full()
                                                            .rounded_full()
                                                            .object_fit(ObjectFit::Cover)
                                                            .into_any_element()
                                                    } else {
                                                        div()
                                                            .text_lg()
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(rgb(PEARL))
                                                            .child(monogram(&actor))
                                                            .into_any_element()
                                                    }),
                                            )
                                            .child(
                                                v_flex()
                                                    .w_full()
                                                    .items_center()
                                                    .gap_0p5()
                                                    .child(
                                                        div()
                                                            .w_full()
                                                            .text_center()
                                                            .text_xs()
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(rgb(PEARL))
                                                            .truncate()
                                                            .child(actor),
                                                    )
                                                    .child(
                                                        div()
                                                            .text_size(px(11.))
                                                            .text_color(rgb(DIM))
                                                            .child("Starring"),
                                                    ),
                                            )
                                    })),
                            ),
                    ),
                )
            })
            .when(is_series && !seasons.is_empty(), |root| {
                root.child(
                    detail_column().child(self.render_catalog_episodes_section(
                        detail,
                        &seasons,
                        active_season,
                        &visible_eps,
                        cx,
                    )),
                )
            })
            .when_some(
                self.render_similar_titles_section(if is_series { "series" } else { "movie" }, cx),
                |root, section| root.child(detail_column().child(section)),
            )
            .into_any_element()
    }

    fn render_catalog_detail_hero(
        &self,
        detail: &CatalogTitleDetail,
        is_series: bool,
        active_season: u32,
        cx: &mut Context<Self>,
    ) -> Div {
        let backdrop = self
            .video_backdrop_image(Some(detail.imdb_id.as_str()))
            .or_else(|| self.catalog_poster_image(&detail.imdb_id, &detail.poster));
        let logo = self.video_logo_image(Some(detail.imdb_id.as_str()));
        let left_scrim = linear_gradient(
            90.,
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.92), 0.0),
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.14), 0.72),
        );

        let mut pills: Vec<Div> = Vec::new();
        if !detail.rating.is_empty() {
            pills.push(badge_pill(
                &format!("★ {}", detail.rating),
                0xfbbf24,
                hsla(45. / 360., 0.90, 0.50, 0.16),
            ));
        }
        if detail.saved_locally {
            pills.push(badge_pill(
                "⚡ Saved Locally",
                ACCENT,
                hsla(156. / 360., 0.72, 0.44, 0.20),
            ));
        } else if detail.in_library {
            pills.push(badge_pill(
                "In PearTube",
                BRAND_HOVER,
                hsla(256. / 360., 0.85, 0.72, 0.22),
            ));
        }
        if let Some(y) = detail.year {
            pills.push(badge_pill(&y.to_string(), PEARL, hsla(0., 0., 1., 0.10)));
        }
        if !detail.runtime.is_empty() {
            pills.push(badge_pill(&detail.runtime, PEARL, hsla(0., 0., 1., 0.10)));
        }
        if !detail.genres.is_empty() {
            pills.push(badge_pill(
                &detail.genres.iter().take(3).cloned().collect::<Vec<_>>().join(" · "),
                PEARL,
                hsla(0., 0., 1., 0.10),
            ));
        }

        div()
            .relative()
            .w_full()
            .h(px(450.))
            .overflow_hidden()
            .bg(rgb(CARD_ELEVATED))
            .when_some(backdrop, |stage, image| {
                stage.child(
                    div()
                        .absolute()
                        .inset_0()
                        .child(img(image).size_full().object_fit(ObjectFit::Cover)),
                )
            })
            .child(div().absolute().inset_0().bg(left_scrim))
            .child(div().absolute().inset_0().child(cubic_scrim(rgb(BG).into(), 1.0)))
            .child(
                div()
                    .absolute()
                    .top(px(44.))
                    .left(px(48.))
                    .child(floating_back_pill("cat-detail-back", cx)),
            )
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_end()
                    .child(
                        detail_column().pb_8().child(
                            v_flex()
                                .max_w(px(680.))
                                .gap_3()
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_2()
                                        .child(div().size(px(7.)).rounded(px(99.)).bg(rgb(BRAND_HOVER)))
                                        .child(
                                            div()
                                                .text_xs()
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(hsla(0., 0., 1., 0.72))
                                                .child(if is_series { "TV SERIES" } else { "MOVIE" }),
                                        ),
                                )
                                .child(if let Some(logo_img) = logo {
                                    div()
                                        .w(px(340.))
                                        .h(px(74.))
                                        .overflow_hidden()
                                        .flex()
                                        .items_center()
                                        .child(img(logo_img).size_full().object_fit(ObjectFit::Contain))
                                        .into_any_element()
                                } else {
                                    div()
                                        .text_size(px(42.))
                                        .line_height(px(46.))
                                        .font_weight(FontWeight::EXTRA_BOLD)
                                        .text_color(rgb(PEARL))
                                        .child(detail.title.clone())
                                        .into_any_element()
                                })
                                .when(!pills.is_empty(), |col| {
                                    col.child(h_flex().items_center().gap_2().flex_wrap().children(pills))
                                })
                                .when(!detail.description.is_empty(), |col| {
                                    let desc = detail.description.trim();
                                    let clipped: String = if desc.chars().count() > 260 {
                                        format!("{}…", desc.chars().take(259).collect::<String>().trim_end())
                                    } else {
                                        desc.to_string()
                                    };
                                    col.child(
                                        div()
                                            .text_sm()
                                            .line_height(px(21.))
                                            .text_color(hsla(0., 0., 1., 0.78))
                                            .child(clipped),
                                    )
                                })
                                .when(!detail.cast.is_empty(), |col| {
                                    let cast_line = format!(
                                        "Starring {}",
                                        detail.cast.iter().take(5).cloned().collect::<Vec<_>>().join(", ")
                                    );
                                    col.child(div().text_xs().text_color(hsla(0., 0., 1., 0.56)).child(cast_line))
                                })
                                .child(self.render_catalog_detail_actions(detail, is_series, active_season, cx)),
                        ),
                    ),
            )
    }

    fn render_catalog_detail_actions(
        &self,
        detail: &CatalogTitleDetail,
        is_series: bool,
        active_season: u32,
        cx: &mut Context<Self>,
    ) -> Div {
        let first_ep = detail
            .episodes
            .iter()
            .find(|e| e.season == active_season)
            .or_else(|| detail.episodes.first());
        let play_s = first_ep.map(|e| e.season).unwrap_or(1);
        let play_e = first_ep.map(|e| e.episode).unwrap_or(1);
        let (req_play, meta_play) = build_target_request(
            &detail.imdb_id,
            &detail.title,
            detail.year,
            is_series.then_some((play_s, play_e)),
        );
        let (req_src, meta_src) = (req_play.clone(), meta_play.clone());
        let (req_q, meta_q) = (req_play.clone(), meta_play.clone());
        let (series_items, start_idx) = if is_series && !detail.episodes.is_empty() {
            build_catalog_series_queue(detail, None, Some((play_s, play_e)))
        } else {
            (Vec::new(), 0)
        };
        let can_shuffle = is_series && series_items.len() > 1;
        let play_items = series_items.clone();
        let shuf_items = series_items;
        let play_title = detail.title.clone();
        let shuf_label = format!("{} (Shuffled)", detail.title);
        let busy = self.external_play_busy;

        h_flex()
            .pt_2()
            .gap_2()
            .flex_wrap()
            .child(
                Button::new("cat-detail-play")
                    .primary()
                    .disabled(busy)
                    .icon(Icon::new(Lucide::Play))
                    .label(if busy {
                        "Finding stream…".to_string()
                    } else if is_series {
                        format!("Play {}", format_episode_tag(play_s, play_e))
                    } else {
                        "Play".to_string()
                    })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if !play_items.is_empty() {
                            this.start_video_queue(play_items.clone(), start_idx, false, play_title.clone(), window, cx);
                        } else {
                            this.play_external_cascade(req_play.clone(), meta_play.clone(), window, cx);
                        }
                    })),
            )
            .when(can_shuffle, |row| {
                row.child(
                    Button::new("cat-detail-shuffle")
                        .disabled(busy)
                        .icon(Icon::new(Lucide::Shuffle))
                        .label("Shuffle")
                        .tooltip("Shuffle all episodes")
                        .on_click(cx.listener(move |this, _, window, cx| {
                            this.start_video_queue(shuf_items.clone(), 0, true, shuf_label.clone(), window, cx);
                        })),
                )
            })
            .when(!is_series, |row| {
                row.child(
                    Button::new("cat-detail-queue")
                        .ghost()
                        .icon(Icon::new(Lucide::Plus))
                        .label("Queue")
                        .tooltip("Add to Up Next")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.enqueue_video(
                                VideoQueueItem::from_external(req_q.clone(), meta_q.clone(), None),
                                false,
                                cx,
                            );
                        })),
                )
            })
            .child({
                let req_cast = req_src.clone();
                let meta_cast = meta_src.clone();
                Button::new("cat-detail-cast")
                    .ghost()
                    .disabled(busy)
                    .icon(Icon::new(Lucide::Cast))
                    .label("Cast to TV")
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.cast_external_cascade(req_cast.clone(), meta_cast.clone(), window, cx);
                    }))
            })
            .child(
                Button::new("cat-detail-sources")
                    .ghost()
                    .icon(Icon::new(Lucide::SlidersHorizontal))
                    .label("Sources")
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_sources_picker(req_src.clone(), meta_src.clone(), cx);
                    })),
            )
    }

    fn render_catalog_episodes_section(
        &self,
        detail: &CatalogTitleDetail,
        seasons: &[u32],
        active_season: u32,
        episodes: &[&CatalogEpisode],
        cx: &mut Context<Self>,
    ) -> Div {
        let busy = self.external_play_busy;
        let can_shuffle_season = seasons.len() > 1 && episodes.len() > 1;
        let detail_season_shuf = can_shuffle_season.then(|| detail.clone());

        v_flex()
            .gap_3()
            .when(seasons.len() > 1, |col| {
                col.child(
                    h_flex()
                        .gap_1p5()
                        .flex_wrap()
                        .children(seasons.iter().copied().map(|s| {
                            let selected = s == active_season;
                            let btn = Button::new(SharedString::from(format!("cat-season-{s}")))
                                .small()
                                .label(format!("Season {s}"));
                            let btn = if selected { btn.primary() } else { btn.ghost() };
                            btn.on_click(cx.listener(move |this, _, _, cx| {
                                this.external_catalog.detail_season = s;
                                cx.notify();
                            }))
                        })),
                )
            })
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(DIM))
                            .child(plural(episodes.len(), "episode", "episodes")),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .when(episodes.len() > 1, |row| {
                                let blur_on = self.blur_unwatched_spoilers;
                                row.child(
                                    h_flex()
                                        .id("cat-spoiler-blur-toggle")
                                        .h(px(28.))
                                        .px_3()
                                        .gap_1p5()
                                        .items_center()
                                        .rounded(px(99.))
                                        .bg(if blur_on {
                                            hsla(256. / 360., 0.85, 0.72, 0.20)
                                        } else {
                                            Hsla::from(rgb(CARD_ELEVATED))
                                        })
                                        .border_1()
                                        .border_color(if blur_on {
                                            hsla(256. / 360., 0.85, 0.72, 0.46)
                                        } else {
                                            transparent_black()
                                        })
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(if blur_on { rgb(BRAND_HOVER) } else { rgb(DIM) })
                                        .cursor_pointer()
                                        .hover(|s| s.text_color(rgb(PEARL)))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.blur_unwatched_spoilers = !this.blur_unwatched_spoilers;
                                            if !this.blur_unwatched_spoilers {
                                                this.revealed_spoiler_keys.clear();
                                            }
                                            cx.notify();
                                        }))
                                        .child(
                                            Icon::new(if blur_on { Lucide::Lock } else { Lucide::LockOpen })
                                                .with_size(px(12.))
                                                .text_color(if blur_on { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                                        )
                                        .child(if blur_on {
                                            "Spoilers blurred"
                                        } else {
                                            "Blur unwatched spoilers"
                                        }),
                                )
                            })
                            .when_some(detail_season_shuf, |row, det| {
                                let shuf_lbl = format!("{} · Season {active_season} (Shuffled)", det.title);
                                row.child(
                                    Button::new(SharedString::from(format!("cat-season-shuffle-{active_season}")))
                                        .ghost()
                                        .small()
                                        .disabled(busy)
                                        .icon(Icon::new(Lucide::Shuffle))
                                        .label(format!("Shuffle Season {active_season}"))
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            let (items, _) = build_catalog_series_queue(&det, Some(active_season), None);
                                            this.start_video_queue(items, 0, true, shuf_lbl.clone(), window, cx);
                                        })),
                                )
                            }),
                    ),
            )
            .child(
                v_flex()
                    .border_t_1()
                    .border_color(divider())
                    .children(episodes.iter().enumerate().map(|(idx, ep)| {
                        self.render_catalog_episode_row(idx, detail, ep, cx)
                    })),
            )
    }

    fn render_catalog_episode_row(
        &self,
        idx: usize,
        detail: &CatalogTitleDetail,
        ep: &CatalogEpisode,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let busy = self.external_play_busy;
        let s = ep.season;
        let e = ep.episode;
        let tag = format_episode_tag(s, e);
        let ep_id = format!("imdb:{}:s{:02}e{:02}", detail.imdb_id, s, e);
        let is_watched = self
            .watch_history
            .values()
            .any(|p| p.position_ms > 0 && p.id.eq_ignore_ascii_case(&ep_id));
        let reveal_key = ep_id.clone();
        let hide_spoiler = self.blur_unwatched_spoilers
            && !is_watched
            && !self.revealed_spoiler_keys.contains(&ep_id);
        let detail_p = detail.clone();
        let imdb_q = detail.imdb_id.clone();
        let title_q = detail.title.clone();
        let year_q = detail.year;
        let ep_title_q = ep.title.clone();
        let imdb_s = detail.imdb_id.clone();
        let title_s = detail.title.clone();
        let year_s = detail.year;

        h_flex()
            .id(SharedString::from(format!("cat-ep-{idx}-{s}-{e}")))
            .items_center()
            .justify_between()
            .gap_3()
            .px_3()
            .py_2p5()
            .border_b_1()
            .border_color(divider())
            .hover(|st| st.bg(hsla(0., 0., 1., 0.03)))
            .child(if hide_spoiler {
                v_flex()
                    .id(SharedString::from(format!("cat-ep-reveal-{idx}-{s}-{e}")))
                    .flex_1()
                    .min_w_0()
                    .gap_1()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.revealed_spoiler_keys.insert(reveal_key.clone());
                        cx.notify();
                    }))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(BRAND_HOVER)).child(tag))
                            .child(
                                div()
                                    .px_2p5()
                                    .py_0p5()
                                    .rounded(px(6.))
                                    .bg(rgb(CARD_ELEVATED))
                                    .text_xs()
                                    .text_color(Hsla::from(rgb(DIM)).opacity(0.75))
                                    .child("Episode title & synopsis hidden · Click to reveal"),
                            )
                            .when(ep.in_library, |row| {
                                row.child(badge_pill("In Library", ACCENT, hsla(150. / 360., 0.65, 0.35, 0.25)))
                            }),
                    )
                    .into_any_element()
            } else {
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(BRAND_HOVER)).child(tag))
                            .child(div().text_sm().font_weight(FontWeight::MEDIUM).truncate().child(ep.title.clone()))
                            .when(ep.in_library, |row| {
                                row.child(badge_pill("In Library", ACCENT, hsla(150. / 360., 0.65, 0.35, 0.25)))
                            }),
                    )
                    .when(!ep.overview.is_empty(), |col| {
                        col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(ep.overview.clone()))
                    })
                    .into_any_element()
            })
            .child(
                h_flex()
                    .items_center()
                    .gap_1p5()
                    .child(
                        Button::new(SharedString::from(format!("cat-ep-play-{s}-{e}")))
                            .primary()
                            .small()
                            .disabled(busy)
                            .icon(Icon::new(Lucide::Play))
                            .label("Play")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                let (items, start_idx) = build_catalog_series_queue(&detail_p, None, Some((s, e)));
                                if !items.is_empty() {
                                    this.start_video_queue(items, start_idx, false, detail_p.title.clone(), window, cx);
                                }
                            })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("cat-ep-queue-{s}-{e}")))
                            .ghost()
                            .small()
                            .icon(Icon::new(Lucide::Plus))
                            .label("Queue")
                            .tooltip("Add to Up Next")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let req = ExternalSearchRequest::for_episode(&imdb_q, &title_q, year_q, s, e);
                                let meta = PlayTargetMeta {
                                    id: format!("imdb:{imdb_q}:s{s:02}e{e:02}"),
                                    title: title_q.clone(),
                                    year: year_q,
                                    season: Some(s),
                                    episode: Some(e),
                                };
                                this.enqueue_video(
                                    VideoQueueItem::from_external(req, meta, Some(&ep_title_q)),
                                    false,
                                    cx,
                                );
                            })),
                    )
                    .child(
                        Button::new(SharedString::from(format!("cat-ep-src-{s}-{e}")))
                            .ghost()
                            .small()
                            .label("Sources")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                let req = ExternalSearchRequest::for_episode(&imdb_s, &title_s, year_s, s, e);
                                let meta = PlayTargetMeta {
                                    id: format!("imdb:{imdb_s}:s{s:02}e{e:02}"),
                                    title: title_s.clone(),
                                    year: year_s,
                                    season: Some(s),
                                    episode: Some(e),
                                };
                                this.open_sources_picker(req, meta, cx);
                            })),
                    ),
            )
    }

    // ---- Sources Picker Modal Overlay ----

    pub fn render_sources_picker_modal(
        &self,
        picker: &SourcesPickerState,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let subtitle = match (picker.meta.season, picker.meta.episode) {
            (Some(s), Some(e)) => format!("{} · {}", format_episode_tag(s, e), picker.meta.id),
            _ => picker.meta.id.clone(),
        };

        div()
            .id("sources-picker-backdrop")
            .absolute()
            .inset_0()
            .bg(hsla(0., 0., 0., 0.68))
            .flex()
            .items_center()
            .justify_center()
            .p_6()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|this, _, _, cx| this.close_sources_picker(cx)))
            .child(
                v_flex()
                    .id("sources-picker-card")
                    .relative()
                    .w(px(740.))
                    .max_w_full()
                    .max_h(px(680.))
                    .rounded(px(20.))
                    .bg(crate::theme::GLASS_PANEL_BG)
                    .shadow_2xl()
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(|_, _, cx| cx.stop_propagation())
                    .child(crate::theme::specular_top_edge())
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .px_5()
                            .py_4()
                            .border_b_1()
                            .border_color(divider())
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_size(px(10.))
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(rgb(DIM))
                                            .child("VIEWING EDITIONS"),
                                    )
                                    .child(
                                        div()
                                            .text_base()
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(rgb(PEARL))
                                            .truncate()
                                            .child(format!("Sources — {}", picker.meta.title)),
                                    )
                                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(subtitle)),
                            )
                            .child(
                                Button::new("close-sources-picker")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Close)
                                    .tooltip("Close")
                                    .on_click(cx.listener(|this, _, _, cx| this.close_sources_picker(cx))),
                            ),
                    )
                    .child(
                        div()
                            .id("sources-picker-scroll")
                            .w_full()
                            .h_auto()
                            .max_h(px(580.))
                            .overflow_y_scrollbar()
                            .child(self.render_sources_picker_body(picker, cx)),
                    ),
            )
    }

    fn render_sources_picker_body(&self, picker: &SourcesPickerState, cx: &mut Context<Self>) -> Div {
        v_flex()
            .p_5()
            .gap_4()
            .when_some(picker.error.clone(), |d, err| {
                d.child(div().text_sm().text_color(rgb(DANGER)).child(err))
            })
            .when_some(picker.notice.clone(), |d, msg| {
                d.child(div().text_sm().text_color(rgb(ACCENT)).child(msg))
            })
            .when(picker.loading, |d| {
                d.child(
                    h_flex()
                        .items_center()
                        .gap_2()
                        .py_6()
                        .child(Spinner::new().small().color(rgb(BRAND).into()))
                        .child(
                            div()
                                .text_sm()
                                .text_color(rgb(DIM))
                                .child("Searching PearTube, P2P magnet index, and configured indexers…"),
                        ),
                )
            })
            .when_some(picker.result.as_ref(), |d, res| {
                let pt_rows = collect_peartube_source_rows(res);
                let any_pt = !pt_rows.is_empty();
                let any_ext = !res.candidates.is_empty();
                let warn_msg = format_search_warnings(res);
                d.when(any_pt, |col| {
                    col.child(self.render_picker_peartube_section(&pt_rows, cx))
                })
                .when_some(warn_msg, |col, msg| {
                    col.child(
                        div()
                            .text_xs()
                            .text_color(rgb(WARN))
                            .child(format!("Warnings: {msg}")),
                    )
                })
                .when(any_ext, |col| {
                    col.child(self.render_picker_external_section(res, picker, cx))
                })
                .when(!any_pt && !any_ext, |col| {
                    col.child(
                        v_flex()
                            .p_5()
                            .gap_2()
                            .rounded(px(12.))
                            .bg(rgb(BG))
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child("No streams or magnets found yet"))
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("PearTube's P2P magnet index and embedded BitTorrent engine are built in — add a Stremio, Torznab, or Zilean indexer (or a Debrid / Usenet provider) in Settings for more releases."),
                            )
                            .child(
                                h_flex().pt_1().child(
                                    Button::new("picker-open-settings")
                                        .primary()
                                        .small()
                                        .label("Open Provider Settings")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.sources_picker = None;
                                            this.open_settings(window, cx);
                                        })),
                                ),
                            ),
                    )
                })
            })
    }

    fn render_picker_peartube_section(
        &self,
        rows: &[PearTubeSourceItem],
        cx: &mut Context<Self>,
    ) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child("PEARTUBE NETWORK"))
            .children(rows.iter().enumerate().map(|(i, row)| match row {
                PearTubeSourceItem::Library(item) => {
                    let item_clone = (**item).clone();
                    let meta = format!(
                        "{} · {}",
                        format_bytes(item.size),
                        if item.local { "Saved locally" } else { "Followed channel" }
                    );
                    h_flex()
                        .id(SharedString::from(format!("pick-pt-lib-{i}")))
                        .justify_between()
                        .items_center()
                        .gap_3()
                        .p_3()
                        .rounded(px(12.))
                        .bg(rgb(BG))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap_0p5()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(item.title.clone()))
                                .child(div().text_xs().text_color(rgb(DIM)).child(meta)),
                        )
                        .child(
                            Button::new(SharedString::from(format!("pick-pt-lib-play-{i}")))
                                .primary()
                                .small()
                                .icon(Icon::new(Lucide::Play))
                                .label("Play")
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    if let Some(client) = this.api_client() {
                                        let picker_meta = this.sources_picker.as_ref().map(|p| p.meta.clone());
                                        let entry = item_clone.clone().into_entry(&client);
                                        this.sources_picker = None;
                                        this.populate_series_queue_for_playback(&entry, picker_meta.as_ref(), cx);
                                        this.play(entry, 0, window, cx);
                                    }
                                })),
                        )
                        .into_any_element()
                }
                PearTubeSourceItem::Global(hit) => {
                    let uri = hit.magnet_url.clone();
                    let meta = format!("{} · {}", format_bytes(hit.size), plural(hit.relays as usize, "relay", "relays"));
                    h_flex()
                        .id(SharedString::from(format!("pick-pt-glob-{i}")))
                        .justify_between()
                        .items_center()
                        .gap_3()
                        .p_3()
                        .rounded(px(12.))
                        .bg(rgb(BG))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap_0p5()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(hit.title.clone()))
                                .child(div().text_xs().text_color(rgb(DIM)).child(meta)),
                        )
                        .child(
                            Button::new(SharedString::from(format!("pick-pt-glob-play-{i}")))
                                .primary()
                                .small()
                                .label("Open P2P")
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.sources_picker = None;
                                    this.open_uri_or_key(uri.clone(), cx);
                                })),
                        )
                        .into_any_element()
                }
            }))
    }

    fn render_picker_external_section(
        &self,
        res: &ExternalSearchResult,
        picker: &SourcesPickerState,
        cx: &mut Context<Self>,
    ) -> Div {
        let counts_line = format_counts_summary(&res.counts);
        v_flex()
            .gap_2()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .flex_wrap()
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("STREAMS & MAGNETS"))
                    .when_some(counts_line, |row, line| {
                        row.child(div().text_xs().text_color(rgb(DIM)).child(line))
                    }),
            )
            .children(res.candidates.iter().take(40).enumerate().map(|(i, cand)| {
                let row_state = CandidateRowState {
                    idx: i,
                    id_prefix: "pick-ext",
                    home_relay_configured: res.home_relay_configured,
                    resolving_id: picker.resolving_id.as_deref(),
                    saving_id: picker.saving_id.as_deref(),
                    allow_local_fallback: picker.allow_local_fallback_id.as_deref() == Some(cand.id.as_str()),
                };
                self.render_candidate_row(cand, row_state, cx)
            }))
    }

    fn render_candidate_row(
        &self,
        cand: &ExternalCandidate,
        row: CandidateRowState<'_>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let detail_line = format_candidate_detail_line(cand);
        let unplayable = !cand.is_playable();
        let border_col = if cand.cached && !unplayable {
            hsla(150. / 360., 0.65, 0.45, 0.35)
        } else if is_p2p_magnet_candidate(cand) && !unplayable {
            hsla(256. / 360., 0.8, 0.65, 0.30)
        } else {
            transparent_black()
        };

        v_flex()
            .id(SharedString::from(format!("{}-{}", row.id_prefix, row.idx)))
            .gap_2()
            .p_3()
            .rounded(px(12.))
            .bg(if unplayable { rgb(BG) } else { rgb(CARD_ELEVATED) })
            .border_1()
            .border_color(border_col)
            .child(
                h_flex()
                    .justify_between()
                    .items_start()
                    .gap_3()
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_1()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(if unplayable { rgb(DIM) } else { rgb(INK) })
                                    .truncate()
                                    .child(cand.title.clone()),
                            )
                            .child(render_candidate_badges(cand))
                            .when(!detail_line.is_empty(), |col| {
                                col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(detail_line))
                            }),
                    )
                    .child(self.render_candidate_row_actions(cand, row, cx)),
            )
    }

    fn render_candidate_row_actions(
        &self,
        cand: &ExternalCandidate,
        row: CandidateRowState<'_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_resolving = row.resolving_id == Some(cand.id.as_str());
        let is_saving = row.saving_id == Some(cand.id.as_str());
        let any_resolving = row.resolving_id.is_some();
        let any_saving = row.saving_id.is_some();
        let unplayable = !cand.is_playable();
        let cid_play = cand.id.clone();
        let cid_save = cand.id.clone();
        let cid_local = cand.id.clone();
        let home_relay = row.home_relay_configured;
        let idx = row.idx;
        let prefix = row.id_prefix;

        h_flex()
            .items_center()
            .gap_1p5()
            .child(
                Button::new(SharedString::from(format!("{prefix}-play-{idx}")))
                    .primary()
                    .small()
                    .disabled(any_resolving || unplayable)
                    .icon(Icon::new(Lucide::Play))
                    .label(if is_resolving { "Opening…" } else { "Play" })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.play_sources_candidate(cid_play.clone(), window, cx);
                    })),
            )
            .child(
                Button::new(SharedString::from(format!("{prefix}-save-{idx}")))
                    .ghost()
                    .small()
                    .disabled(is_saving || any_saving || unplayable)
                    .icon(Icon::new(Lucide::Download))
                    .label(if is_saving {
                        "Saving…"
                    } else if home_relay {
                        "Save to Home Relay"
                    } else {
                        "Save to PearTube"
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.save_sources_candidate(cid_save.clone(), home_relay, cx);
                    })),
            )
            .when(row.allow_local_fallback, |btns| {
                btns.child(
                    Button::new(SharedString::from(format!("{prefix}-save-local-{idx}")))
                        .primary()
                        .small()
                        .disabled(is_saving || any_saving)
                        .label("Save locally")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.save_sources_candidate(cid_local.clone(), false, cx);
                        })),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use crate::external_api::{
        ExternalCandidate, ExternalGlobalMatch, ExternalLibraryEntry, ExternalPearTubeHit,
        ExternalPearTubeMatches, ExternalSearchResult, PlayTargetMeta,
    };

    use super::{
        PearTubeSourceItem, build_external_save_request, collect_peartube_source_rows,
        format_candidate_detail_line, is_p2p_magnet_candidate,
    };

    #[test]
    fn p2p_magnet_attribution_detects_source_kind_and_merged_indexer() {
        let p2p = ExternalCandidate {
            id: "c1".into(),
            source_kind: "p2p-magnet".into(),
            ..Default::default()
        };
        assert!(is_p2p_magnet_candidate(&p2p));

        let merged = ExternalCandidate {
            id: "c2".into(),
            source_kind: "external-indexer".into(),
            indexers: vec!["Torrentio".into(), "PearTube P2P".into()],
            ..Default::default()
        };
        assert!(is_p2p_magnet_candidate(&merged));

        let plain = ExternalCandidate {
            id: "c3".into(),
            source_kind: "external-indexer".into(),
            indexers: vec!["Torrentio".into()],
            ..Default::default()
        };
        assert!(!is_p2p_magnet_candidate(&plain));
    }

    #[test]
    fn format_candidate_detail_line_includes_relays_file_idx_seeders_and_indexers() {
        let cand = ExternalCandidate {
            id: "c1".into(),
            size_bytes: 4 * 1024 * 1024 * 1024,
            relays: 3,
            seeders: 12,
            file_idx: Some(2),
            indexers: vec!["PearTube P2P".into()],
            cached_providers: vec!["realdebrid".into()],
            ..Default::default()
        };
        let line = format_candidate_detail_line(&cand);
        assert_eq!(line, "4.0 GB · 3 relays · 12 seeders · file #2 · PearTube P2P · realdebrid");
    }

    #[test]
    fn collect_peartube_source_rows_prefers_peartube_hits_and_dedups() {
        let with_hits = ExternalSearchResult {
            peartube_hits: vec![
                ExternalPearTubeHit {
                    key: "lib-1".into(),
                    title: "Movie Local".into(),
                    source_kind: "peartube-library".into(),
                    stream_url: "/v1/blob?key=lib-1".into(),
                    ..Default::default()
                },
                ExternalPearTubeHit {
                    key: "lib-1".into(),
                    title: "Movie Local Dup".into(),
                    source_kind: "peartube-library".into(),
                    stream_url: "/v1/blob?key=lib-1".into(),
                    ..Default::default()
                },
                ExternalPearTubeHit {
                    key: "glob-1".into(),
                    title: "Movie P2P".into(),
                    source_kind: "peartube-global".into(),
                    magnet_url: "peartube://watch/glob-1".into(),
                    relays: 2,
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        let rows = collect_peartube_source_rows(&with_hits);
        assert_eq!(rows.len(), 2);
        assert!(matches!(rows[0], PearTubeSourceItem::Library(_)));
        assert!(matches!(rows[1], PearTubeSourceItem::Global(_)));

        let fallback = ExternalSearchResult {
            peartube: ExternalPearTubeMatches {
                library: vec![ExternalLibraryEntry {
                    key: "lib-2".into(),
                    title: "Lib 2".into(),
                    ..Default::default()
                }],
                global: vec![ExternalGlobalMatch {
                    key: "glob-2".into(),
                    title: "Glob 2".into(),
                    ..Default::default()
                }],
            },
            ..Default::default()
        };
        let fb_rows = collect_peartube_source_rows(&fallback);
        assert_eq!(fb_rows.len(), 2);
        assert!(matches!(fb_rows[0], PearTubeSourceItem::Library(_)));
        assert!(matches!(fb_rows[1], PearTubeSourceItem::Global(_)));
    }

    #[test]
    fn build_external_save_request_strips_non_canonical_id_and_preserves_episode_meta() {
        let non_canonical = PlayTargetMeta {
            id: "deadbeef12345678".into(),
            title: "Breaking Bad".into(),
            year: Some(2008),
            season: Some(1),
            episode: Some(2),
        };
        let req1 = build_external_save_request(Some("tok".into()), Some("cand-1".into()), &non_canonical, "local");
        assert_eq!(req1.id, None);
        assert_eq!(req1.token.as_deref(), Some("tok"));
        assert_eq!(req1.stream_token.as_deref(), Some("tok"));
        assert_eq!(req1.season, Some(1));
        assert_eq!(req1.episode, Some(2));
        assert_eq!(req1.target.as_deref(), Some("local"));

        let canonical = PlayTargetMeta {
            id: "imdb:tt0903747:s01e02".into(),
            title: "Breaking Bad".into(),
            year: Some(2008),
            season: Some(1),
            episode: Some(2),
        };
        let req2 = build_external_save_request(None, Some("cand-2".into()), &canonical, "relay");
        assert_eq!(req2.id.as_deref(), Some("imdb:tt0903747:s01e02"));
        assert_eq!(req2.season, Some(1));
        assert_eq!(req2.episode, Some(2));
        assert_eq!(req2.target.as_deref(), Some("relay"));
    }
}
