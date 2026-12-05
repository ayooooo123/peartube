//! Curated content discovery shelf registries, cross-shelf zero-duplicate
//! deduplication, paginated append merging, and "Because you watched"
//! recommendation shelf generation (parity with Android TV & Apple TV).

#![forbid(unsafe_code)]

use std::collections::HashSet;

use crate::external_api::{CatalogBrowseItem, normalize_imdb_code};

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

/// Summary metadata for a recently watched title used to build personalized
/// "Because you watched" shelves and exclude already-watched titles.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchedTitleMeta {
    pub imdb_id: String,
    pub title: String,
    pub media_type: String,
    pub genres: Vec<String>,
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
}

/// 20 curated interleaved Movie & Series shelves for Home and Watch -> All.
pub fn home_shelf_specs() -> Vec<ShelfSpec> {
    vec![
        ShelfSpec::new(
            "home_trending_movies",
            "Trending Movies",
            "movie",
            "top",
            "",
        ),
        ShelfSpec::new(
            "home_trending_series",
            "Trending TV Shows",
            "series",
            "top",
            "",
        ),
        ShelfSpec::new(
            "home_scifi_movies",
            "Sci-Fi & Future Cinema",
            "movie",
            "top",
            "Sci-Fi",
        ),
        ShelfSpec::new(
            "home_drama_series",
            "Acclaimed Drama Series",
            "series",
            "imdbRating",
            "Drama",
        ),
        ShelfSpec::new(
            "home_action_movies",
            "Action & Adventure",
            "movie",
            "top",
            "Action",
        ),
        ShelfSpec::new(
            "home_crime_series",
            "Crime & Mystery Series",
            "series",
            "top",
            "Crime",
        ),
        ShelfSpec::new(
            "home_thriller_movies",
            "Edge-of-Your-Seat Thrillers",
            "movie",
            "top",
            "Thriller",
        ),
        ShelfSpec::new(
            "home_comedy_series",
            "Comedy Series",
            "series",
            "top",
            "Comedy",
        ),
        ShelfSpec::new(
            "home_top_rated_movies",
            "Critically Acclaimed Films",
            "movie",
            "imdbRating",
            "",
        ),
        ShelfSpec::new(
            "home_scifi_series",
            "Sci-Fi & Fantasy Series",
            "series",
            "top",
            "Sci-Fi",
        ),
        ShelfSpec::new(
            "home_mystery_movies",
            "Mystery & Detective Films",
            "movie",
            "top",
            "Mystery",
        ),
        ShelfSpec::new(
            "home_thriller_series",
            "Binge-Worthy Thriller Series",
            "series",
            "top",
            "Thriller",
        ),
        ShelfSpec::new(
            "home_horror_movies",
            "Horror & Midnight Cinema",
            "movie",
            "top",
            "Horror",
        ),
        ShelfSpec::new(
            "home_top_rated_series",
            "Highest Rated TV Series",
            "series",
            "imdbRating",
            "",
        ),
        ShelfSpec::new(
            "home_docs_movies",
            "Documentaries & True Stories",
            "movie",
            "top",
            "Documentary",
        ),
        ShelfSpec::new(
            "home_fantasy_movies",
            "Epic Fantasy & Adventure",
            "movie",
            "top",
            "Fantasy",
        ),
        ShelfSpec::new(
            "home_action_series",
            "Action & Spy Series",
            "series",
            "top",
            "Action",
        ),
        ShelfSpec::new(
            "home_comedy_movies",
            "Comedy Films",
            "movie",
            "top",
            "Comedy",
        ),
        ShelfSpec::new(
            "home_docs_series",
            "Docuseries & Real World",
            "series",
            "top",
            "Documentary",
        ),
        ShelfSpec::new(
            "home_animation_movies",
            "Animation & Family",
            "movie",
            "top",
            "Animation",
        ),
    ]
}

/// 16 curated Movie shelves for Watch -> Movies.
pub fn discover_movie_shelf_specs() -> Vec<ShelfSpec> {
    vec![
        ShelfSpec::new("disc_m_top", "Trending Movies", "movie", "top", ""),
        ShelfSpec::new(
            "disc_m_rated",
            "Top Rated Cinema",
            "movie",
            "imdbRating",
            "",
        ),
        ShelfSpec::new("disc_m_action", "Action", "movie", "top", "Action"),
        ShelfSpec::new("disc_m_scifi", "Sci-Fi", "movie", "top", "Sci-Fi"),
        ShelfSpec::new("disc_m_thriller", "Thriller", "movie", "top", "Thriller"),
        ShelfSpec::new("disc_m_drama", "Drama", "movie", "top", "Drama"),
        ShelfSpec::new("disc_m_comedy", "Comedy", "movie", "top", "Comedy"),
        ShelfSpec::new("disc_m_horror", "Horror", "movie", "top", "Horror"),
        ShelfSpec::new("disc_m_crime", "Crime & Noir", "movie", "top", "Crime"),
        ShelfSpec::new("disc_m_mystery", "Mystery", "movie", "top", "Mystery"),
        ShelfSpec::new("disc_m_fantasy", "Fantasy", "movie", "top", "Fantasy"),
        ShelfSpec::new("disc_m_adventure", "Adventure", "movie", "top", "Adventure"),
        ShelfSpec::new("disc_m_bio", "Biography", "movie", "top", "Biography"),
        ShelfSpec::new("disc_m_history", "History & War", "movie", "top", "History"),
        ShelfSpec::new("disc_m_doc", "Documentary", "movie", "top", "Documentary"),
        ShelfSpec::new("disc_m_anim", "Animation", "movie", "top", "Animation"),
    ]
}

/// 14 curated TV Series shelves for Watch -> TV Shows.
pub fn discover_series_shelf_specs() -> Vec<ShelfSpec> {
    vec![
        ShelfSpec::new("disc_s_top", "Trending TV Shows", "series", "top", ""),
        ShelfSpec::new(
            "disc_s_rated",
            "Highest Rated Series",
            "series",
            "imdbRating",
            "",
        ),
        ShelfSpec::new("disc_s_drama", "Drama", "series", "top", "Drama"),
        ShelfSpec::new(
            "disc_s_scifi",
            "Sci-Fi & Fantasy",
            "series",
            "top",
            "Sci-Fi",
        ),
        ShelfSpec::new("disc_s_crime", "Crime & Mystery", "series", "top", "Crime"),
        ShelfSpec::new("disc_s_mystery", "Mystery", "series", "top", "Mystery"),
        ShelfSpec::new("disc_s_comedy", "Comedy", "series", "top", "Comedy"),
        ShelfSpec::new(
            "disc_s_action",
            "Action & Adventure",
            "series",
            "top",
            "Action",
        ),
        ShelfSpec::new("disc_s_thriller", "Thriller", "series", "top", "Thriller"),
        ShelfSpec::new("disc_s_horror", "Horror", "series", "top", "Horror"),
        ShelfSpec::new("disc_s_fantasy", "Fantasy", "series", "top", "Fantasy"),
        ShelfSpec::new(
            "disc_s_adventure",
            "Adventure",
            "series",
            "top",
            "Adventure",
        ),
        ShelfSpec::new("disc_s_doc", "Docuseries", "series", "top", "Documentary"),
        ShelfSpec::new("disc_s_anim", "Animation", "series", "top", "Animation"),
    ]
}

/// 15 genre filter chips (`id`, display label). Empty `id` means "All".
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

fn canonical_recommendation_genre(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("science fiction") || trimmed.eq_ignore_ascii_case("scifi") {
        return Some("Sci-Fi".to_string());
    }
    if let Some((id, _)) = discover_genres().iter().find(|(id, lbl)| {
        !id.is_empty() && (id.eq_ignore_ascii_case(trimmed) || lbl.eq_ignore_ascii_case(trimmed))
    }) {
        return Some((*id).to_string());
    }
    Some(trimmed.to_string())
}

fn slugify_genre(genre: &str) -> String {
    let mut out = String::with_capacity(genre.len());
    for ch in genre.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('_') {
            out.push('_');
        }
    }
    out.trim_matches('_').to_string()
}

/// Builds up to `max_shelves` `"Because you watched <Title>"` shelf specs from
/// recently watched titles using each title's primary genre (`list = "imdbRating"`),
/// deduplicated by `(media_type, genre)`.
pub fn build_recommendation_shelves(
    recent: &[WatchedTitleMeta],
    media_filter: Option<&str>,
    max_shelves: usize,
) -> Vec<ShelfSpec> {
    if max_shelves == 0 || recent.is_empty() {
        return Vec::new();
    }
    let mut sorted: Vec<&WatchedTitleMeta> = recent.iter().collect();
    sorted.sort_by_key(|w| std::cmp::Reverse(w.updated_at));

    let filter_norm = media_filter
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);

    let mut seen_pairs: HashSet<(String, String)> = HashSet::new();
    let mut seen_titles: HashSet<String> = HashSet::new();
    let mut out = Vec::new();

    for meta in sorted {
        let title = meta.title.trim();
        if title.is_empty() {
            continue;
        }
        let media_type = if meta.media_type.eq_ignore_ascii_case("series") {
            "series".to_string()
        } else {
            "movie".to_string()
        };
        if let Some(ref flt) = filter_norm
            && flt != &media_type
        {
            continue;
        }
        let Some(genre) = meta
            .genres
            .iter()
            .find_map(|g| canonical_recommendation_genre(g))
        else {
            continue;
        };

        let title_key = normalize_raw_key(&meta.imdb_id);
        if !title_key.is_empty() && !seen_titles.insert(title_key.clone()) {
            continue;
        }
        if !seen_pairs.insert((media_type.clone(), genre.to_ascii_lowercase())) {
            continue;
        }

        let slug = slugify_genre(&genre);
        let subtitle = if !title_key.is_empty() {
            if media_type == "series" {
                "Similar series".to_string()
            } else {
                "Similar movies".to_string()
            }
        } else {
            format!(
                "Top-rated {genre} {}",
                if media_type == "series" {
                    "series"
                } else {
                    "movies"
                }
            )
        };
        out.push(
            ShelfSpec::new(
                format!("rec_{media_type}_{slug}"),
                format!("Because you watched {title}"),
                media_type,
                "imdbRating",
                genre,
            )
            .with_seed_imdb(title_key)
            .with_subtitle(subtitle),
        );
        if out.len() >= max_shelves {
            break;
        }
    }
    out
}

fn fnv1a_64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for b in input.as_bytes() {
        hash ^= u64::from(*b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn splitmix64(mut x: u64) -> u64 {
    x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^ (x >> 31)
}

/// Deterministically shuffles `items` in place for a single app session using
/// FNV-1a(`scope_key`) mixed with `session_seed` through SplitMix64 + Fisher-Yates.
pub fn shuffle_for_session<T>(items: &mut [T], session_seed: u64, scope_key: &str) {
    if items.len() <= 1 {
        return;
    }
    let scope_hash = fnv1a_64(scope_key);
    let mut state = splitmix64(session_seed ^ scope_hash.rotate_left(13));
    for i in (1..items.len()).rev() {
        state = splitmix64(state);
        let j = (state as usize) % (i + 1);
        items.swap(i, j);
    }
}

/// Specification for one Cinemeta catalog query used to collect "More Like This"
/// similar title candidates.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SimilarQuerySpec {
    pub media_type: String,
    pub list: String,
    pub genre: String,
}

const CINEMETA_SIMILAR_GENRES: &[&str] = &[
    "Action",
    "Adventure",
    "Animation",
    "Biography",
    "Comedy",
    "Crime",
    "Documentary",
    "Drama",
    "Fantasy",
    "History",
    "Horror",
    "Mystery",
    "Romance",
    "Sci-Fi",
    "Thriller",
    "Family",
    "War",
    "Western",
    "Music",
];

fn normalize_similar_media_type(media_type: &str) -> &'static str {
    let trimmed = media_type.trim();
    if trimmed.eq_ignore_ascii_case("series") || trimmed.eq_ignore_ascii_case("tv") {
        "series"
    } else {
        "movie"
    }
}

fn canonical_similar_genre(raw: &str) -> Option<&'static str> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("science fiction")
        || trimmed.eq_ignore_ascii_case("sci-fi & fantasy")
        || trimmed.eq_ignore_ascii_case("scifi")
        || trimmed.eq_ignore_ascii_case("sci fi")
    {
        return Some("Sci-Fi");
    }
    if trimmed.eq_ignore_ascii_case("action & adventure") {
        return Some("Action");
    }
    if trimmed.eq_ignore_ascii_case("war & politics") {
        return Some("War");
    }
    CINEMETA_SIMILAR_GENRES
        .iter()
        .copied()
        .find(|g| g.eq_ignore_ascii_case(trimmed))
}

fn normalized_genre_key(raw: &str) -> Option<String> {
    if let Some(canon) = canonical_similar_genre(raw) {
        return Some(canon.to_ascii_lowercase());
    }
    let trimmed = raw.trim().to_ascii_lowercase();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// Plans 2–3 Cinemeta catalog queries (`top` and `imdbRating`) for finding
/// similar movies or TV shows based on up to two canonical genres.
pub fn similar_query_specs(media_type: &str, genres: &[String]) -> Vec<SimilarQuerySpec> {
    let mt = normalize_similar_media_type(media_type);
    let mut picked: Vec<&'static str> = Vec::with_capacity(2);
    for g in genres {
        if let Some(canon) = canonical_similar_genre(g)
            && !picked.contains(&canon)
        {
            picked.push(canon);
            if picked.len() >= 2 {
                break;
            }
        }
    }
    let make = |list: &str, genre: &str| SimilarQuerySpec {
        media_type: mt.to_string(),
        list: list.to_string(),
        genre: genre.to_string(),
    };
    match picked.as_slice() {
        [g1, g2, ..] => vec![
            make("top", g1),
            make("imdbRating", g1),
            make("top", g2),
        ],
        [g1] => vec![make("top", g1), make("imdbRating", g1)],
        [] => vec![make("top", ""), make("imdbRating", "")],
    }
}

fn similar_session_jitter(session_seed: u64, norm_target: &str, cand_key: &str) -> f64 {
    let scope = format!("sim:{norm_target}:{cand_key}");
    let h = splitmix64(session_seed ^ fnv1a_64(&scope).rotate_left(13));
    let unit = ((h >> 11) as f64) / ((1u64 << 53) as f64);
    unit * 0.45
}

fn score_similar_candidate(
    target_genres: &HashSet<String>,
    primary_genre: Option<&str>,
    target_year: Option<u32>,
    item: &CatalogBrowseItem,
    jitter: f64,
) -> f64 {
    let mut score = jitter;

    let cand_genres: HashSet<String> = item
        .genres
        .iter()
        .filter_map(|g| normalized_genre_key(g))
        .collect();
    if !target_genres.is_empty() && !cand_genres.is_empty() {
        let shared = target_genres.intersection(&cand_genres).count();
        let union = target_genres.union(&cand_genres).count();
        if union > 0 {
            score += (shared as f64 / union as f64) * 5.0;
        }
        if let Some(primary) = primary_genre
            && cand_genres.contains(primary)
        {
            score += 1.5;
        }
        if shared >= 2 {
            score += 1.2;
        }
    }

    if let (Some(ty), Some(cy)) = (target_year, item.year) {
        let diff = ty.abs_diff(cy);
        if diff <= 3 {
            score += 1.0;
        } else if diff <= 8 {
            score += 0.6;
        } else if diff <= 15 {
            score += 0.25;
        }
    }

    if let Some(rating) = item
        .rating
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|r| r.is_finite())
    {
        score += (rating - 5.5).clamp(0.0, 4.5) * 0.35;
    }

    score
}

/// Filters, deduplicates, and ranks similar title candidates against a target
/// movie or series using genre overlap, year proximity, IMDb rating, and a
/// gentle deterministic per-session tie-break jitter.
#[allow(clippy::too_many_arguments)]
pub fn rank_similar_titles(
    target_imdb: &str,
    target_title: &str,
    target_type: &str,
    target_genres: &[String],
    target_year: Option<u32>,
    candidates: &[CatalogBrowseItem],
    session_seed: u64,
    limit: usize,
) -> Vec<CatalogBrowseItem> {
    if limit == 0 || candidates.is_empty() {
        return Vec::new();
    }

    let norm_target_imdb = normalize_imdb_code(target_imdb);
    let norm_target_type = normalize_similar_media_type(target_type);
    let norm_target_title = target_title.trim().to_ascii_lowercase();
    let norm_target_scope = norm_target_imdb
        .as_deref()
        .unwrap_or(norm_target_title.as_str());

    let mut ordered_target_genres: Vec<String> = Vec::new();
    for g in target_genres {
        if let Some(norm) = normalized_genre_key(g)
            && !ordered_target_genres.contains(&norm)
        {
            ordered_target_genres.push(norm);
        }
    }
    let primary_genre = ordered_target_genres.first().map(String::as_str);
    let target_genre_set: HashSet<String> = ordered_target_genres.iter().cloned().collect();

    let mut seen: HashSet<String> = HashSet::new();
    let mut scored: Vec<(f64, String, CatalogBrowseItem)> = Vec::new();

    for item in candidates {
        let cand_imdb =
            normalize_imdb_code(&item.imdb_id).or_else(|| normalize_imdb_code(&item.id));
        if norm_target_imdb.is_some() && cand_imdb == norm_target_imdb {
            continue;
        }
        if !norm_target_title.is_empty()
            && normalize_similar_media_type(&item.media_type) == norm_target_type
            && item.title.trim().to_ascii_lowercase() == norm_target_title
        {
            continue;
        }
        let cand_key = normalize_imdb_key(item);
        if cand_key.is_empty() || !seen.insert(cand_key.clone()) {
            continue;
        }
        let jitter = similar_session_jitter(session_seed, norm_target_scope, &cand_key);
        let score = score_similar_candidate(
            &target_genre_set,
            primary_genre,
            target_year,
            item,
            jitter,
        );
        scored.push((score, cand_key, item.clone()));
    }

    scored.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    scored
        .into_iter()
        .take(limit)
        .map(|(_, _, item)| item)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn curated_registries_have_expected_counts_and_unique_ids() {
        let home = home_shelf_specs();
        let movies = discover_movie_shelf_specs();
        let series = discover_series_shelf_specs();
        let genres = discover_genres();

        assert_eq!(home.len(), 20);
        assert_eq!(movies.len(), 16);
        assert_eq!(series.len(), 14);
        assert_eq!(genres.len(), 15);
        assert_eq!(genres[0], ("", "All"));

        let home_ids: HashSet<&str> = home.iter().map(|s| s.id.as_str()).collect();
        let movie_ids: HashSet<&str> = movies.iter().map(|s| s.id.as_str()).collect();
        let series_ids: HashSet<&str> = series.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(home_ids.len(), 20);
        assert_eq!(movie_ids.len(), 16);
        assert_eq!(series_ids.len(), 14);

        assert!(home.iter().any(|s| s.media_type == "movie"));
        assert!(home.iter().any(|s| s.media_type == "series"));
        assert!(movies.iter().all(|s| s.media_type == "movie"));
        assert!(series.iter().all(|s| s.media_type == "series"));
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

        let all_visible: Vec<String> = shelves
            .iter()
            .flat_map(|s| s.visible_items.iter().map(normalize_imdb_key))
            .collect();
        let unique_visible: HashSet<&String> = all_visible.iter().collect();
        assert_eq!(all_visible.len(), unique_visible.len());
        assert!(!unique_visible.contains(&"tt0000001".to_string()));
        assert!(!unique_visible.contains(&"tt0000005".to_string()));
    }

    #[test]
    fn merge_page_items_preserves_existing_and_excludes_duplicates_and_siblings() {
        let existing = vec![
            browse_item("tt0000010", "movie", "First", Some(2020)),
            browse_item("tt0000011", "movie", "Second", Some(2021)),
        ];
        let incoming = vec![
            browse_item("tt0000011", "movie", "Second Dup", Some(2021)),
            browse_item("tt0000012", "movie", "Sibling Held", Some(2022)),
            browse_item("tt0000013", "movie", "Third", Some(2023)),
            browse_item("TT0000013", "movie", "Third Dup", Some(2023)),
            browse_item("tt0000014", "movie", "Fourth", Some(2024)),
        ];
        let global_excluded: HashSet<String> = ["imdb:tt0000012".to_string()].into_iter().collect();

        let merged = merge_page_items(&existing, &incoming, &global_excluded);
        let ids: Vec<&str> = merged.iter().map(|i| i.imdb_id.as_str()).collect();
        assert_eq!(
            ids,
            vec!["tt0000010", "tt0000011", "tt0000013", "tt0000014"]
        );
    }

    #[test]
    fn build_recommendation_shelves_dedupes_by_type_and_genre_and_respects_filter_and_limit() {
        let recent = vec![
            WatchedTitleMeta {
                imdb_id: "tt0133093".into(),
                title: "The Matrix".into(),
                media_type: "movie".into(),
                genres: vec!["Science Fiction".into(), "Action".into()],
                year: Some(1999),
                updated_at: 400,
            },
            WatchedTitleMeta {
                imdb_id: "tt0816692".into(),
                title: "Interstellar".into(),
                media_type: "movie".into(),
                genres: vec!["Sci-Fi".into(), "Drama".into()],
                year: Some(2014),
                updated_at: 350,
            },
            WatchedTitleMeta {
                imdb_id: "tt0903747".into(),
                title: "Breaking Bad".into(),
                media_type: "series".into(),
                genres: vec!["Crime".into(), "Drama".into()],
                year: Some(2008),
                updated_at: 500,
            },
            WatchedTitleMeta {
                imdb_id: "tt0111161".into(),
                title: "The Shawshank Redemption".into(),
                media_type: "movie".into(),
                genres: vec!["Drama".into()],
                year: Some(1994),
                updated_at: 300,
            },
            WatchedTitleMeta {
                imdb_id: "tt0468569".into(),
                title: "The Dark Knight".into(),
                media_type: "movie".into(),
                genres: vec!["Action".into()],
                year: Some(2008),
                updated_at: 200,
            },
            WatchedTitleMeta {
                imdb_id: "tt9999999".into(),
                title: "No Genres".into(),
                media_type: "movie".into(),
                genres: vec![],
                year: Some(2025),
                updated_at: 999,
            },
        ];

        let all = build_recommendation_shelves(&recent, None, 3);
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].title, "Because you watched Breaking Bad");
        assert_eq!(all[0].media_type, "series");
        assert_eq!(all[0].genre, "Crime");
        assert_eq!(all[0].list, "imdbRating");
        assert_eq!(all[0].seed_imdb, "tt0903747");

        // The Matrix normalizes "Science Fiction" -> "Sci-Fi", and Interstellar is skipped (duplicate movie+Sci-Fi)
        assert_eq!(all[1].title, "Because you watched The Matrix");
        assert_eq!(all[1].media_type, "movie");
        assert_eq!(all[1].genre, "Sci-Fi");
        assert_eq!(all[1].seed_imdb, "tt0133093");

        assert_eq!(all[2].title, "Because you watched The Shawshank Redemption");
        assert_eq!(all[2].media_type, "movie");
        assert_eq!(all[2].genre, "Drama");
        assert_eq!(all[2].seed_imdb, "tt0111161");

        let series_only = build_recommendation_shelves(&recent, Some("series"), 3);
        assert_eq!(series_only.len(), 1);
        assert_eq!(series_only[0].title, "Because you watched Breaking Bad");

        let watched = watched_imdb_set(&recent);
        assert!(watched.contains("tt0133093"));
        assert!(watched.contains("tt0903747"));
        assert_eq!(watched.len(), 6);
    }

    #[test]
    fn paginated_append_with_sibling_exclusion_keeps_zero_duplicates_across_surface() {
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

    fn rich_browse_item(
        imdb: &str,
        media_type: &str,
        title: &str,
        year: Option<u32>,
        rating: &str,
        genres: &[&str],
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
            rating: rating.to_string(),
            genres: genres.iter().map(|g| (*g).to_string()).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn shuffle_for_session_is_deterministic_and_varies_across_seeds_and_scopes() {
        let base: Vec<u32> = (0..24).collect();

        let mut run_a = base.clone();
        let mut run_b = base.clone();
        shuffle_for_session(&mut run_a, 0x1234_5678_9abc_def0, "home_trending_movies:p0");
        shuffle_for_session(&mut run_b, 0x1234_5678_9abc_def0, "home_trending_movies:p0");
        assert_eq!(run_a, run_b);
        assert_ne!(run_a, base);

        let mut diff_seed = base.clone();
        shuffle_for_session(&mut diff_seed, 0xfedc_ba98_7654_3210, "home_trending_movies:p0");
        assert_ne!(run_a, diff_seed);

        let mut diff_scope = base.clone();
        shuffle_for_session(&mut diff_scope, 0x1234_5678_9abc_def0, "home_scifi_movies:p0");
        assert_ne!(run_a, diff_scope);

        // Preserves exact multiset of elements
        let mut sorted = run_a.clone();
        sorted.sort_unstable();
        assert_eq!(sorted, base);

        // Edge cases: empty and single element
        let mut empty: Vec<u32> = vec![];
        shuffle_for_session(&mut empty, 42, "empty");
        assert!(empty.is_empty());
        let mut single = vec![7u32];
        shuffle_for_session(&mut single, 42, "single");
        assert_eq!(single, vec![7]);
    }

    #[test]
    fn shuffled_page_merge_preserves_existing_prefix_stability() {
        let mut page0: Vec<CatalogBrowseItem> = (1..=10)
            .map(|i| browse_item(&format!("tt0000{i:03}"), "movie", &format!("Movie {i}"), Some(2020)))
            .collect();
        shuffle_for_session(&mut page0, 99, "shelf_a:p0");
        let prefix_before: Vec<String> = page0.iter().map(|i| i.imdb_id.clone()).collect();

        let mut page1: Vec<CatalogBrowseItem> = (11..=20)
            .map(|i| browse_item(&format!("tt0000{i:03}"), "movie", &format!("Movie {i}"), Some(2021)))
            .collect();
        shuffle_for_session(&mut page1, 99, "shelf_a:skip:10");

        let merged = merge_page_items(&page0, &page1, &HashSet::new());
        let prefix_after: Vec<String> = merged.iter().take(10).map(|i| i.imdb_id.clone()).collect();
        assert_eq!(prefix_before, prefix_after);
        assert_eq!(merged.len(), 20);
    }

    #[test]
    fn similar_query_specs_normalizes_genres_and_handles_zero_one_two_plus() {
        let two = similar_query_specs(
            "movie",
            &[
                "Science Fiction".into(),
                "Action & Adventure".into(),
                "Thriller".into(),
            ],
        );
        assert_eq!(
            two,
            vec![
                SimilarQuerySpec {
                    media_type: "movie".into(),
                    list: "top".into(),
                    genre: "Sci-Fi".into(),
                },
                SimilarQuerySpec {
                    media_type: "movie".into(),
                    list: "imdbRating".into(),
                    genre: "Sci-Fi".into(),
                },
                SimilarQuerySpec {
                    media_type: "movie".into(),
                    list: "top".into(),
                    genre: "Action".into(),
                },
            ]
        );

        let dedup_one = similar_query_specs(
            "SERIES",
            &["Sci-Fi & Fantasy".into(), "Science Fiction".into()],
        );
        assert_eq!(
            dedup_one,
            vec![
                SimilarQuerySpec {
                    media_type: "series".into(),
                    list: "top".into(),
                    genre: "Sci-Fi".into(),
                },
                SimilarQuerySpec {
                    media_type: "series".into(),
                    list: "imdbRating".into(),
                    genre: "Sci-Fi".into(),
                },
            ]
        );

        let empty = similar_query_specs("series", &["UnknownGenre".into()]);
        assert_eq!(
            empty,
            vec![
                SimilarQuerySpec {
                    media_type: "series".into(),
                    list: "top".into(),
                    genre: "".into(),
                },
                SimilarQuerySpec {
                    media_type: "series".into(),
                    list: "imdbRating".into(),
                    genre: "".into(),
                },
            ]
        );
    }

    #[test]
    fn rank_similar_titles_excludes_self_dedups_and_ranks_by_genres_year_and_rating() {
        let candidates = vec![
            // Self by IMDb ID (different case & prefix)
            rich_browse_item("IMDB:TT0133093", "movie", "Matrix Alias", Some(1999), "8.7", &["Sci-Fi", "Action"]),
            // Self by lowercase (type, title) even with different IMDb ID
            rich_browse_item("tt9999991", "movie", "  the matrix ", Some(1999), "8.7", &["Sci-Fi", "Action"]),
            // Best match: exact two genres (including primary Sci-Fi), close year (1998), high rating
            rich_browse_item("tt0118929", "movie", "Dark City", Some(1998), "7.6", &["Science Fiction", "Action"]),
            // Duplicate of Dark City (uppercase IMDb)
            rich_browse_item("TT0118929", "movie", "Dark City Dup", Some(1998), "7.6", &["Sci-Fi", "Action"]),
            // Strong match: two shared genres, slightly farther year, lower rating
            rich_browse_item("tt0238380", "movie", "Equilibrium", Some(2002), "7.3", &["Action", "Sci-Fi", "Drama"]),
            // Partial match: only secondary genre Action, distant year, modest rating
            rich_browse_item("tt0095016", "movie", "Die Hard", Some(1988), "8.2", &["Action", "Thriller"]),
            // Weak match: unrelated genres, distant year, low rating
            rich_browse_item("tt0000888", "movie", "Unrelated Comedy", Some(1960), "5.0", &["Comedy"]),
        ];

        let ranked = rank_similar_titles(
            "tt0133093",
            "The Matrix",
            "movie",
            &["Sci-Fi".into(), "Action".into()],
            Some(1999),
            &candidates,
            42,
            10,
        );

        let ids: Vec<&str> = ranked.iter().map(|i| i.imdb_id.as_str()).collect();
        assert_eq!(ids.len(), 4);
        assert!(!ids.contains(&"IMDB:TT0133093"));
        assert!(!ids.contains(&"tt9999991"));
        assert_eq!(ids[0], "tt0118929");
        assert_eq!(ids[1], "tt0238380");
        assert_eq!(ids[2], "tt0095016");
        assert_eq!(ids[3], "tt0000888");

        // Respects limit and deterministic output for same seed
        let top2 = rank_similar_titles(
            "tt0133093",
            "The Matrix",
            "movie",
            &["Sci-Fi".into(), "Action".into()],
            Some(1999),
            &candidates,
            42,
            2,
        );
        assert_eq!(top2.len(), 2);
        assert_eq!(top2[0].imdb_id, "tt0118929");
        assert_eq!(top2[1].imdb_id, "tt0238380");
    }
}
