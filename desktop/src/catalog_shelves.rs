//! Thin client bindings and local UI surface deduplication for engine-routed
//! catalog discovery shelves (`/v1/catalog/shelves`, seeded `/v1/catalog/browse`,
//! and `/v1/catalog/similar/:id`).

#![forbid(unsafe_code)]

use std::collections::HashSet;

use serde::{Deserialize, Serialize};

use crate::api::{ApiClient, LONG_TIMEOUT, percent_encode_component};
use crate::external_api::{CatalogBrowseItem, CatalogBrowseResult, normalize_imdb_code};

/// Specification for a single curated or personalized discovery shelf.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ShelfSpec {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub media_type: String,
    pub list: String,
    pub genre: String,
    /// Optional anchor IMDb ID (`tt...`) for `/v1/catalog/similar/:id` shelves.
    pub seed_imdb: String,
}

impl ShelfSpec {
    pub fn new(
        id: impl Into<String>,
        title: impl Into<String>,
        media_type: impl Into<String>,
        list: impl Into<String>,
        genre: impl Into<String>,
    ) -> Self {
        Self {
            id: id.into(),
            title: title.into(),
            subtitle: None,
            media_type: media_type.into(),
            list: list.into(),
            genre: genre.into(),
            seed_imdb: String::new(),
        }
    }

    pub fn with_subtitle(mut self, subtitle: impl Into<String>) -> Self {
        let s = subtitle.into();
        self.subtitle = (!s.trim().is_empty()).then_some(s);
        self
    }

    pub fn with_seed_imdb(mut self, imdb: impl Into<String>) -> Self {
        self.seed_imdb = normalize_raw_key(&imdb.into());
        self
    }
}

/// Summary metadata for a recently watched title sent to `POST /v1/catalog/shelves`
/// (`surface: "recommendations"`) and used to exclude already-watched titles.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchedTitleMeta {
    pub imdb_id: String,
    pub title: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub genres: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    pub updated_at: u64,
}

/// Live state for one discovery shelf, keeping both the raw fetched pages
/// (`raw_items`) and the cross-shelf deduplicated view (`visible_items`).
#[derive(Clone, Debug)]
pub struct ShelfData {
    pub spec: ShelfSpec,
    pub raw_items: Vec<CatalogBrowseItem>,
    pub visible_items: Vec<CatalogBrowseItem>,
    pub next_skip: u32,
    pub has_more: bool,
    pub loading: bool,
    pub loading_more: bool,
    pub error: Option<String>,
}

impl ShelfData {
    pub fn from_spec(spec: ShelfSpec) -> Self {
        Self {
            spec,
            raw_items: Vec::new(),
            visible_items: Vec::new(),
            next_skip: 0,
            has_more: true,
            loading: false,
            loading_more: false,
            error: None,
        }
    }

    pub fn from_engine_shelf(payload: EngineShelfPayload) -> Self {
        let mut spec = ShelfSpec::new(
            payload.id,
            payload.title,
            payload.media_type,
            payload.list,
            payload.genre,
        );
        if let Some(sub) = payload.subtitle {
            spec = spec.with_subtitle(sub);
        }
        if !payload.seed_imdb.trim().is_empty() {
            spec = spec.with_seed_imdb(payload.seed_imdb);
        }
        Self {
            spec,
            raw_items: payload.items,
            visible_items: Vec::new(),
            next_skip: payload.next_skip,
            has_more: payload.has_more,
            loading: false,
            loading_more: false,
            error: payload.error,
        }
    }
}

/// Request payload for `POST /v1/catalog/shelves` (HRPC `catalog.shelves`).
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogShelvesRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub surface: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub shelf_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skip: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_limit: Option<usize>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub exclude: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub watched: Vec<WatchedTitleMeta>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub list: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub genre: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed_imdb: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_recommendations: Option<usize>,
}

/// Single shelf entry returned by `/v1/catalog/shelves`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct EngineShelfPayload {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    #[serde(rename = "type")]
    pub media_type: String,
    pub list: String,
    pub genre: String,
    pub seed_imdb: String,
    pub items: Vec<CatalogBrowseItem>,
    pub next_skip: u32,
    pub has_more: bool,
    #[allow(dead_code)]
    pub source: String,
    #[allow(dead_code)]
    pub provisional: bool,
    pub error: Option<String>,
}

/// Response envelope returned by `/v1/catalog/shelves`.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogShelvesResponse {
    #[allow(dead_code)]
    pub surface: String,
    #[allow(dead_code)]
    pub source: String,
    #[allow(dead_code)]
    pub note: Option<String>,
    pub total_shelves: usize,
    #[allow(dead_code)]
    pub offset: usize,
    pub has_more_shelves: bool,
    pub shelves: Vec<EngineShelfPayload>,
}

impl ApiClient {
    /// Fetches curated shelf waves, `"Because you watched"` recommendation shelves,
    /// or single-shelf pagination from the engine (`POST /v1/catalog/shelves` -> `catalog.shelves`).
    pub fn catalog_shelves(
        &self,
        req: &CatalogShelvesRequest,
    ) -> Result<CatalogShelvesResponse, String> {
        let payload =
            serde_json::to_value(req).map_err(|e| format!("Encode catalog shelves request: {e}"))?;
        self.post_json(
            "/v1/catalog/shelves",
            &payload,
            LONG_TIMEOUT,
            "catalog shelves reply",
        )
    }

    pub fn catalog_browse_seeded_path(
        media_type: &str,
        list: &str,
        genre: Option<&str>,
        query: Option<&str>,
        skip: u32,
        seed: Option<u64>,
        scope: Option<&str>,
    ) -> String {
        let mut path = Self::catalog_browse_path(media_type, list, genre, query, skip);
        if let Some(s) = seed {
            path.push_str(&format!("&seed={s}"));
        }
        if let Some(sc) = scope.map(str::trim).filter(|s| !s.is_empty()) {
            path.push_str("&scope=");
            path.push_str(&percent_encode_component(sc));
        }
        path
    }

    /// Calls `/v1/catalog/browse` with optional deterministic session `seed` & `scope`
    /// so Watch genre grids and Cinema browse pages are shuffled server-side.
    #[allow(clippy::too_many_arguments)]
    pub fn catalog_browse_seeded(
        &self,
        media_type: &str,
        list: &str,
        genre: Option<&str>,
        query: Option<&str>,
        skip: u32,
        seed: Option<u64>,
        scope: Option<&str>,
    ) -> Result<CatalogBrowseResult, String> {
        let path = Self::catalog_browse_seeded_path(media_type, list, genre, query, skip, seed, scope);
        self.get_json(&path, "catalog browse reply")
    }

    #[allow(clippy::too_many_arguments)]
    pub fn catalog_similar_with_hints_path(
        imdb_id: &str,
        media_type: Option<&str>,
        skip: u32,
        limit: u32,
        genres: &[String],
        title: &str,
        year: Option<u32>,
        seed: Option<u64>,
    ) -> Option<String> {
        let clean_title = title.trim();
        let clean_genres: Vec<&str> = genres
            .iter()
            .map(|g| g.trim())
            .filter(|g| !g.is_empty())
            .collect();
        let segment = if let Some(code) = normalize_imdb_code(imdb_id) {
            code
        } else if !clean_genres.is_empty() || !clean_title.is_empty() {
            "fallback".to_string()
        } else {
            return None;
        };

        let mut params: Vec<String> = Vec::new();
        if let Some(t) = media_type.map(str::trim).filter(|s| !s.is_empty()) {
            let norm = if t.eq_ignore_ascii_case("series") || t.eq_ignore_ascii_case("tv") {
                "series"
            } else {
                "movie"
            };
            params.push(format!("type={norm}"));
        }
        if skip > 0 {
            params.push(format!("skip={skip}"));
        }
        if limit > 0 && limit != 24 {
            params.push(format!("limit={limit}"));
        }
        if !clean_genres.is_empty() {
            let joined = clean_genres.join(",");
            params.push(format!("genres={}", percent_encode_component(&joined)));
        }
        if !clean_title.is_empty() {
            params.push(format!("title={}", percent_encode_component(clean_title)));
        }
        if let Some(y) = year.filter(|&y| y > 0) {
            params.push(format!("year={y}"));
        }
        if let Some(s) = seed {
            params.push(format!("seed={s}"));
        }
        let enc = percent_encode_component(&segment);
        if params.is_empty() {
            Some(format!("/v1/catalog/similar/{enc}"))
        } else {
            Some(format!("/v1/catalog/similar/{enc}?{}", params.join("&")))
        }
    }

    /// Calls `/v1/catalog/similar/:id` with server-side genre-fallback hints (`genres`, `title`,
    /// `year`, `seed`) so the engine handles both graph similarity and genre-ranked fallbacks.
    #[allow(clippy::too_many_arguments)]
    pub fn catalog_similar_with_hints(
        &self,
        imdb_id: &str,
        media_type: Option<&str>,
        skip: u32,
        limit: u32,
        genres: &[String],
        title: &str,
        year: Option<u32>,
        seed: Option<u64>,
    ) -> Result<CatalogBrowseResult, String> {
        let Some(path) = Self::catalog_similar_with_hints_path(
            imdb_id, media_type, skip, limit, genres, title, year, seed,
        ) else {
            return Ok(CatalogBrowseResult::default());
        };
        self.get_json_with_timeout(&path, LONG_TIMEOUT, "catalog similar reply")
    }
}

/// 15 genre filter chips (`id`, display label). Empty `id` means "All".
/// Mirrors `DISCOVER_GENRES` in `src/external/shelves.js` for immediate offline rendering.
pub fn discover_genres() -> &'static [(&'static str, &'static str)] {
    &[
        ("", "All"),
        ("Action", "Action"),
        ("Sci-Fi", "Sci-Fi"),
        ("Thriller", "Thriller"),
        ("Drama", "Drama"),
        ("Crime", "Crime"),
        ("Mystery", "Mystery"),
        ("Comedy", "Comedy"),
        ("Horror", "Horror"),
        ("Fantasy", "Fantasy"),
        ("Adventure", "Adventure"),
        ("Biography", "Biography"),
        ("History", "History"),
        ("Animation", "Animation"),
        ("Documentary", "Documentary"),
    ]
}

fn normalize_raw_key(raw: &str) -> String {
    if let Some(code) = normalize_imdb_code(raw) {
        return code;
    }
    raw.trim().to_ascii_lowercase()
}

/// Canonical deduplication key for a catalog browse item.
/// Prefers the normalized lowercase IMDb code (`tt...`), falling back to
/// `media_type:title:year` when no IMDb code is present.
pub fn normalize_imdb_key(item: &CatalogBrowseItem) -> String {
    if let Some(code) = normalize_imdb_code(&item.imdb_id).or_else(|| normalize_imdb_code(&item.id))
    {
        return code;
    }
    let trimmed = item.imdb_id.trim().to_ascii_lowercase();
    if !trimmed.is_empty() {
        return trimmed;
    }
    format!(
        "{}:{}:{}",
        item.media_type.trim().to_ascii_lowercase(),
        item.title.trim().to_ascii_lowercase(),
        item.year.unwrap_or(0)
    )
}

/// Recomputes `visible_items` across an ordered slice of shelves so no two
/// shelves on the same screen ever display the same title, while also excluding
/// any IDs in `excluded_ids` (such as the active hero or watched titles).
pub fn recompute_surface_dedup(shelves: &mut [ShelfData], excluded_ids: &HashSet<String>) {
    let mut seen: HashSet<String> = excluded_ids
        .iter()
        .map(|id| normalize_raw_key(id))
        .filter(|k| !k.is_empty())
        .collect();

    for shelf in shelves.iter_mut() {
        let mut unique = Vec::with_capacity(shelf.raw_items.len());
        for item in &shelf.raw_items {
            let key = normalize_imdb_key(item);
            if !key.is_empty() && seen.insert(key) {
                unique.push(item.clone());
            }
        }
        shelf.visible_items = unique;
    }
}

/// Merges a newly fetched page (`incoming`) onto `existing`, preserving all
/// existing items in order and skipping any incoming item already present in
/// `existing` or `global_excluded_ids`.
pub fn merge_page_items(
    existing: &[CatalogBrowseItem],
    incoming: &[CatalogBrowseItem],
    global_excluded_ids: &HashSet<String>,
) -> Vec<CatalogBrowseItem> {
    let mut seen: HashSet<String> = global_excluded_ids
        .iter()
        .map(|id| normalize_raw_key(id))
        .filter(|k| !k.is_empty())
        .collect();

    let mut out = Vec::with_capacity(existing.len() + incoming.len());
    for item in existing {
        seen.insert(normalize_imdb_key(item));
        out.push(item.clone());
    }
    for item in incoming {
        let key = normalize_imdb_key(item);
        if !key.is_empty() && seen.insert(key) {
            out.push(item.clone());
        }
    }
    out
}

/// Collects all normalized deduplication keys from sibling shelves (excluding
/// `skip_shelf_id`) plus any additional excluded IDs (hero, watched, etc.).
pub fn collect_sibling_keys(
    shelves: &[ShelfData],
    skip_shelf_id: &str,
    extra_excluded: &HashSet<String>,
) -> HashSet<String> {
    let mut out: HashSet<String> = extra_excluded
        .iter()
        .map(|id| normalize_raw_key(id))
        .filter(|k| !k.is_empty())
        .collect();
    for shelf in shelves {
        if shelf.spec.id == skip_shelf_id {
            continue;
        }
        for item in &shelf.visible_items {
            let key = normalize_imdb_key(item);
            if !key.is_empty() {
                out.insert(key);
            }
        }
    }
    out
}

/// Collects the normalized set of IMDb IDs from recently watched titles so
/// personalized recommendation shelves never suggest already-watched titles.
pub fn watched_imdb_set(recent: &[WatchedTitleMeta]) -> HashSet<String> {
    recent
        .iter()
        .map(|w| normalize_raw_key(&w.imdb_id))
        .filter(|k| !k.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;

    fn browse_item(
        imdb: &str,
        media_type: &str,
        title: &str,
        year: Option<u32>,
    ) -> CatalogBrowseItem {
        CatalogBrowseItem {
            imdb_id: imdb.to_string(),
            id: if imdb.is_empty() {
                String::new()
            } else {
                format!("imdb:{imdb}")
            },
            media_type: media_type.to_string(),
            title: title.to_string(),
            year,
            ..Default::default()
        }
    }

    #[test]
    fn discover_genres_starts_with_all_and_has_expected_count() {
        let genres = discover_genres();
        assert_eq!(genres.len(), 15);
        assert_eq!(genres[0], ("", "All"));
        assert!(genres.iter().any(|&(id, _)| id == "Sci-Fi"));
        assert!(genres.iter().any(|&(id, _)| id == "Documentary"));
    }

    #[test]
    fn normalize_imdb_key_handles_prefix_case_and_fallback() {
        let prefixed = browse_item("IMDB:TT0133093", "movie", "The Matrix", Some(1999));
        assert_eq!(normalize_imdb_key(&prefixed), "tt0133093");

        let episode = browse_item(
            "imdb:tt0903747:s01e01",
            "series",
            "Breaking Bad",
            Some(2008),
        );
        assert_eq!(normalize_imdb_key(&episode), "tt0903747");

        let no_imdb = browse_item("", "movie", "  Indie Film ", Some(2024));
        assert_eq!(normalize_imdb_key(&no_imdb), "movie:indie film:2024");
    }

    #[test]
    fn recompute_surface_dedup_eliminates_cross_shelf_and_excluded_duplicates() {
        let mut s1 = ShelfData::from_spec(ShelfSpec::new("s1", "Trending", "movie", "top", ""));
        s1.raw_items = vec![
            browse_item("tt0000001", "movie", "Hero Movie", Some(2024)),
            browse_item("tt0000002", "movie", "Alpha", Some(2023)),
            browse_item("TT0000002", "movie", "Alpha Dup", Some(2023)),
            browse_item("tt0000003", "movie", "Beta", Some(2022)),
        ];
        let mut s2 = ShelfData::from_spec(ShelfSpec::new("s2", "Sci-Fi", "movie", "top", "Sci-Fi"));
        s2.raw_items = vec![
            browse_item("tt0000002", "movie", "Alpha", Some(2023)),
            browse_item("tt0000004", "movie", "Gamma", Some(2021)),
            browse_item("tt0000005", "movie", "Watched", Some(2020)),
        ];
        let mut s3 =
            ShelfData::from_spec(ShelfSpec::new("s3", "Top Rated", "movie", "imdbRating", ""));
        s3.raw_items = vec![
            browse_item("tt0000004", "movie", "Gamma", Some(2021)),
            browse_item("tt0000006", "movie", "Delta", Some(2019)),
        ];

        let excluded: HashSet<String> = ["imdb:TT0000001".to_string(), "tt0000005".to_string()]
            .into_iter()
            .collect();
        let mut shelves = vec![s1, s2, s3];
        recompute_surface_dedup(&mut shelves, &excluded);

        let ids1: Vec<&str> = shelves[0]
            .visible_items
            .iter()
            .map(|i| i.imdb_id.as_str())
            .collect();
        let ids2: Vec<&str> = shelves[1]
            .visible_items
            .iter()
            .map(|i| i.imdb_id.as_str())
            .collect();
        let ids3: Vec<&str> = shelves[2]
            .visible_items
            .iter()
            .map(|i| i.imdb_id.as_str())
            .collect();
        assert_eq!(ids1, vec!["tt0000002", "tt0000003"]);
        assert_eq!(ids2, vec!["tt0000004"]);
        assert_eq!(ids3, vec!["tt0000006"]);
    }

    #[test]
    fn merge_page_items_and_sibling_exclusion_keep_zero_duplicates() {
        let mut s1 = ShelfData::from_spec(ShelfSpec::new("s1", "Trending", "movie", "top", ""));
        s1.raw_items = vec![
            browse_item("tt0000101", "movie", "One", Some(2024)),
            browse_item("tt0000102", "movie", "Two", Some(2024)),
        ];
        let mut s2 = ShelfData::from_spec(ShelfSpec::new("s2", "Action", "movie", "top", "Action"));
        s2.raw_items = vec![
            browse_item("tt0000103", "movie", "Three", Some(2023)),
            browse_item("tt0000104", "movie", "Four", Some(2023)),
        ];
        let mut shelves = vec![s1, s2];
        let hero_excluded: HashSet<String> = ["tt0000100".to_string()].into_iter().collect();
        recompute_surface_dedup(&mut shelves, &hero_excluded);

        let siblings = collect_sibling_keys(&shelves, "s1", &hero_excluded);
        let page2 = vec![
            browse_item("tt0000100", "movie", "Hero Dup", Some(2024)),
            browse_item("tt0000103", "movie", "Sibling Held", Some(2023)),
            browse_item("tt0000105", "movie", "Five", Some(2022)),
        ];
        shelves[0].raw_items = merge_page_items(&shelves[0].raw_items, &page2, &siblings);
        recompute_surface_dedup(&mut shelves, &hero_excluded);

        let ids1: Vec<&str> = shelves[0]
            .visible_items
            .iter()
            .map(|i| i.imdb_id.as_str())
            .collect();
        let ids2: Vec<&str> = shelves[1]
            .visible_items
            .iter()
            .map(|i| i.imdb_id.as_str())
            .collect();
        assert_eq!(ids1, vec!["tt0000101", "tt0000102", "tt0000105"]);
        assert_eq!(ids2, vec!["tt0000103", "tt0000104"]);
    }

    #[test]
    fn watched_imdb_set_normalizes_entries() {
        let recent = vec![
            WatchedTitleMeta {
                imdb_id: "IMDB:TT0133093".into(),
                title: "The Matrix".into(),
                media_type: "movie".into(),
                genres: vec!["Sci-Fi".into()],
                year: Some(1999),
                updated_at: 400,
            },
            WatchedTitleMeta {
                imdb_id: "tt0903747:s01e01".into(),
                title: "Breaking Bad".into(),
                media_type: "series".into(),
                genres: vec!["Crime".into()],
                year: Some(2008),
                updated_at: 500,
            },
        ];
        let set = watched_imdb_set(&recent);
        assert!(set.contains("tt0133093"));
        assert!(set.contains("tt0903747"));
        assert_eq!(set.len(), 2);
    }

    #[test]
    fn seeded_browse_and_similar_hint_paths_encode_engine_parameters() {
        let browse_path = ApiClient::catalog_browse_seeded_path(
            "movie",
            "top",
            Some("Sci-Fi"),
            None,
            20,
            Some(42),
            Some("watch_grid:movie:Sci-Fi:skip:20"),
        );
        assert_eq!(
            browse_path,
            "/v1/catalog/browse?type=movie&list=top&genre=Sci-Fi&skip=20&seed=42&scope=watch_grid%3Amovie%3ASci-Fi%3Askip%3A20"
        );

        let sim_path = ApiClient::catalog_similar_with_hints_path(
            "IMDB:TT0133093",
            Some("movie"),
            0,
            18,
            &["Sci-Fi".into(), "Action".into()],
            "The Matrix",
            Some(1999),
            Some(99),
        )
        .expect("similar path with imdb");
        assert_eq!(
            sim_path,
            "/v1/catalog/similar/tt0133093?type=movie&limit=18&genres=Sci-Fi%2CAction&title=The%20Matrix&year=1999&seed=99"
        );

        let fb_path = ApiClient::catalog_similar_with_hints_path(
            "",
            Some("tv"),
            0,
            18,
            &["Drama".into()],
            "Untitled Show",
            None,
            Some(7),
        )
        .expect("fallback similar path when imdb missing");
        assert!(fb_path.starts_with("/v1/catalog/similar/fallback?type=series&limit=18&"));

        assert!(ApiClient::catalog_similar_with_hints_path("", Some("movie"), 0, 18, &[], "", None, None).is_none());
    }

    #[test]
    fn catalog_shelves_roundtrips_with_mock_engine_and_handles_p2p_offline_note() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock engine");
        let port = listener.local_addr().expect("local addr").port();

        let server = std::thread::spawn(move || {
            for idx in 0..2 {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut buf = [0u8; 4096];
                let n = stream.read(&mut buf).expect("read");
                let req_text = String::from_utf8_lossy(&buf[..n]);
                assert!(req_text.starts_with("POST /v1/catalog/shelves HTTP/1.1"));
                let body_str = req_text.split("\r\n\r\n").nth(1).unwrap_or("");
                let parsed: serde_json::Value =
                    serde_json::from_str(body_str).expect("parse request json");
                if idx == 0 {
                    assert_eq!(parsed["surface"], "home");
                    assert_eq!(parsed["seed"], "12345");
                    assert_eq!(parsed["offset"], 0);
                    assert_eq!(parsed["limit"], 4);
                    assert_eq!(parsed["exclude"][0], "tt0000001");
                    let reply = serde_json::json!({
                        "surface": "home",
                        "source": "cinemeta",
                        "totalShelves": 20,
                        "offset": 0,
                        "hasMoreShelves": true,
                        "shelves": [{
                            "id": "home_trending_movies",
                            "title": "Trending Movies",
                            "subtitle": null,
                            "type": "movie",
                            "list": "top",
                            "genre": "",
                            "seedImdb": "",
                            "items": [{
                                "imdbId": "tt0133093",
                                "id": "imdb:tt0133093",
                                "type": "movie",
                                "title": "The Matrix",
                                "year": 1999,
                                "rating": "8.7",
                                "poster": "/v1/poster/tt0133093"
                            }],
                            "nextSkip": 20,
                            "hasMore": true,
                            "source": "cinemeta",
                            "provisional": false
                        }]
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        reply.len(),
                        reply
                    );
                    stream.write_all(resp.as_bytes()).expect("write");
                } else {
                    assert_eq!(parsed["surface"], "recommendations");
                    assert_eq!(parsed["watched"][0]["imdbId"], "tt0133093");
                    let reply = serde_json::json!({
                        "surface": "recommendations",
                        "source": "p2p-only",
                        "note": "Clearnet metadata disabled",
                        "totalShelves": 1,
                        "offset": 0,
                        "hasMoreShelves": false,
                        "shelves": [{
                            "id": "byw_tt0133093",
                            "title": "Because you watched The Matrix",
                            "subtitle": "Similar movies",
                            "type": "movie",
                            "list": "imdbRating",
                            "genre": "Sci-Fi",
                            "seedImdb": "tt0133093",
                            "items": [],
                            "nextSkip": 0,
                            "hasMore": false,
                            "source": "p2p-only",
                            "provisional": false
                        }]
                    })
                    .to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        reply.len(),
                        reply
                    );
                    stream.write_all(resp.as_bytes()).expect("write");
                }
            }
        });

        let client = ApiClient::new(format!("http://127.0.0.1:{port}"));
        let resp = client
            .catalog_shelves(&CatalogShelvesRequest {
                surface: Some("home".into()),
                seed: Some("12345".into()),
                offset: Some(0),
                limit: Some(4),
                exclude: vec!["tt0000001".into()],
                ..Default::default()
            })
            .expect("home shelves reply");
        assert_eq!(resp.total_shelves, 20);
        assert!(resp.has_more_shelves);
        assert_eq!(resp.shelves.len(), 1);
        let shelf = ShelfData::from_engine_shelf(resp.shelves.into_iter().next().expect("shelf"));
        assert_eq!(shelf.spec.id, "home_trending_movies");
        assert_eq!(shelf.next_skip, 20);
        assert!(shelf.has_more);
        assert_eq!(shelf.raw_items.len(), 1);
        assert_eq!(shelf.raw_items[0].title, "The Matrix");

        let rec_resp = client
            .catalog_shelves(&CatalogShelvesRequest {
                surface: Some("recommendations".into()),
                watched: vec![WatchedTitleMeta {
                    imdb_id: "tt0133093".into(),
                    title: "The Matrix".into(),
                    media_type: "movie".into(),
                    genres: vec!["Sci-Fi".into()],
                    year: Some(1999),
                    updated_at: 400,
                }],
                max_recommendations: Some(3),
                ..Default::default()
            })
            .expect("rec shelves reply");
        assert_eq!(rec_resp.source, "p2p-only");
        assert_eq!(rec_resp.note.as_deref(), Some("Clearnet metadata disabled"));
        let rec_shelf = ShelfData::from_engine_shelf(rec_resp.shelves.into_iter().next().expect("rec shelf"));
        assert_eq!(rec_shelf.spec.seed_imdb, "tt0133093");
        assert_eq!(rec_shelf.spec.subtitle.as_deref(), Some("Similar movies"));
        assert!(rec_shelf.raw_items.is_empty());

        server.join().expect("server thread");
    }
}
