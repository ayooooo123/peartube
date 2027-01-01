// Generated from spec/external-dto.json.
// Do not edit by hand; run `node scripts/gen-external-dtos.mjs`.
#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEBRID_PROVIDERS: &[(&str, &str)] = &[
    ("realdebrid", "Real-Debrid"),
    ("torbox", "TorBox"),
    ("alldebrid", "AllDebrid"),
    ("premiumize", "Premiumize"),
    ("debridlink", "Debrid-Link"),
    ("torrin", "Torrin"),
];

pub const INDEXER_TYPES: &[(&str, &str)] = &[
    ("stremio", "Stremio"),
    ("torznab", "Torznab"),
    ("newznab", "Newznab"),
    ("zilean", "Zilean"),
    ("nyaa", "Nyaa"),
];

pub const USENET_BRIDGE_TYPES: &[(&str, &str)] = &[
    ("nzbdav", "NZBDav"),
    ("altmount", "AltMount"),
    ("sabnzbd", "SABnzbd"),
];

pub const MAX_RESOLUTIONS: &[&str] = &["2160p", "1080p", "720p", "480p"];

fn deserialize_optional_file_idx<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<u32>, D::Error> {
    match Option::<i64>::deserialize(d)? {
        None => Ok(None),
        Some(v) if v < 0 => Ok(None),
        Some(v) => u32::try_from(v).map(Some).map_err(|_| serde::de::Error::custom("fileIdx out of u32 range")),
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DebridProviderView {
    pub id: String,
    #[serde(rename = "type")]
    pub provider_type: String,
    pub name: String,
    pub enabled: bool,
    pub priority: i32,
    pub base_url: String,
    pub auto_clear_queue: bool,
    pub has_api_key: bool,
    pub api_key_preview: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IndexerView {
    pub id: String,
    #[serde(rename = "type")]
    pub indexer_type: String,
    pub preset: String,
    pub name: String,
    pub enabled: bool,
    pub priority: i32,
    pub url: String,
    pub categories: String,
    pub has_api_key: bool,
    pub api_key_preview: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsenetServerView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub tls: bool,
    pub username: String,
    pub connections: u32,
    pub has_password: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsenetBridgeView {
    pub enabled: bool,
    #[serde(rename = "type")]
    pub bridge_type: String,
    pub url: String,
    pub has_api_key: bool,
    #[allow(dead_code)]
    pub api_key_preview: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UsenetConfigView {
    pub servers: Vec<UsenetServerView>,
    pub bridge: UsenetBridgeView,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TorrentConfigView {
    pub enabled: bool,
    pub engine_url: String,
    pub cache_max_mb: u32,
    pub max_connections: u32,
    pub seeding_enabled: bool,
    pub max_upload_kbps: u32,
    pub seed_ratio_limit: f64,
    pub dht_enabled: bool,
}

impl Default for TorrentConfigView {
    fn default() -> Self {
        Self {
            enabled: true,
            engine_url: String::new(),
            cache_max_mb: 2048,
            max_connections: 64,
            seeding_enabled: false,
            max_upload_kbps: 0,
            seed_ratio_limit: 1.0,
            dht_enabled: true,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HomeRelayConfigView {
    pub enabled: bool,
    pub url: String,
    pub has_api_token: bool,
    pub api_token_preview: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RankingConfigView {
    pub max_resolution: String,
    pub prefer_cached: bool,
    pub prefer_hdr: bool,
    #[allow(dead_code)]
    pub prefer_remux: bool,
    #[allow(dead_code)]
    pub max_size_gb: f64,
    #[allow(dead_code)]
    pub min_size_mb: f64,
    pub exclude_cam: bool,
    #[allow(dead_code)]
    pub exclude_3d: bool,
    #[allow(dead_code)]
    pub preferred_terms: Vec<String>,
    #[allow(dead_code)]
    pub excluded_terms: Vec<String>,
}

impl Default for RankingConfigView {
    fn default() -> Self {
        Self {
            max_resolution: "2160p".into(),
            prefer_cached: true,
            prefer_hdr: true,
            prefer_remux: false,
            max_size_gb: 0.0,
            min_size_mb: 0.0,
            exclude_cam: true,
            exclude_3d: true,
            preferred_terms: Vec::new(),
            excluded_terms: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TorrentStatusView {
    pub available: bool,
    pub mode: String,
    #[allow(dead_code)]
    pub enabled: bool,
    #[allow(dead_code)]
    pub engine_url: String,
    pub active_torrents: u64,
    pub cache_bytes: u64,
    pub cache_max_bytes: u64,
    pub seeding_enabled: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalCapabilities {
    pub debrid_count: usize,
    pub indexer_count: usize,
    pub usenet_ready: bool,
    pub torrent: TorrentStatusView,
    pub torrent_available: bool,
    pub torrent_mode: String,
    pub p2p_magnet_index: bool,
    pub home_relay_configured: bool,
    pub ready: bool,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalConfig {
    #[allow(dead_code)]
    pub version: u32,
    pub allow_external_over_clearnet: bool,
    pub share_magnet_index: bool,
    #[allow(dead_code)]
    pub has_tmdb_api_key: bool,
    #[allow(dead_code)]
    pub tmdb_api_key_preview: String,
    pub debrid: Vec<DebridProviderView>,
    pub indexers: Vec<IndexerView>,
    pub usenet: UsenetConfigView,
    pub torrent: TorrentConfigView,
    pub home_relay: HomeRelayConfigView,
    pub ranking: RankingConfigView,
    #[allow(dead_code)]
    pub updated_at: u64,
    pub capabilities: ExternalCapabilities,
}

impl Default for ExternalConfig {
    fn default() -> Self {
        Self {
            version: 0,
            allow_external_over_clearnet: false,
            share_magnet_index: true,
            has_tmdb_api_key: false,
            tmdb_api_key_preview: String::new(),
            debrid: Vec::new(),
            indexers: Vec::new(),
            usenet: UsenetConfigView::default(),
            torrent: TorrentConfigView::default(),
            home_relay: HomeRelayConfigView::default(),
            ranking: RankingConfigView::default(),
            updated_at: 0,
            capabilities: ExternalCapabilities::default(),
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalTestResult {
    pub ok: bool,
    pub detail: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IndexerSearchError {
    pub indexer: String,
    #[serde(rename = "type")]
    #[allow(dead_code)]
    pub indexer_type: String,
    pub error: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalCandidate {
    pub id: String,
    pub title: String,
    #[allow(dead_code)]
    pub filename: String,
    pub kind: String,
    pub info_hash: String,
    #[serde(default, deserialize_with = "deserialize_optional_file_idx")]
    pub file_idx: Option<u32>,
    pub size_bytes: u64,
    pub seeders: u64,
    pub relays: u32,
    pub source_kind: String,
    pub provider_type: String,
    pub playable: Option<bool>,
    pub cached: bool,
    pub cached_providers: Vec<String>,
    pub indexers: Vec<String>,
    pub trackers: Vec<String>,
    pub badges: Vec<String>,
    #[allow(dead_code)]
    pub score: i64,
    pub rejected: bool,
    pub rejected_reason: String,
    pub resolution: String,
    pub quality: String,
    pub imdb_id: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalGlobalMatch {
    pub key: String,
    pub id: String,
    pub title: String,
    pub magnet_url: String,
    pub size: u64,
    pub relays: u32,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalSearchCounts {
    pub peartube: usize,
    pub p2p_magnets: usize,
    pub external_indexers: usize,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalPearTubeHit {
    pub key: String,
    pub id: String,
    pub title: String,
    pub size: u64,
    pub sha256: String,
    pub local: bool,
    pub cached_bytes: u64,
    #[serde(rename = "private")]
    pub is_private: bool,
    pub epoch: u64,
    pub locked: bool,
    pub stream_url: String,
    pub download_url: Option<String>,
    pub magnet_url: String,
    pub source: String,
    pub source_kind: String,
    pub relays: u32,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub series_key: String,
    pub base_title: String,
    pub year: Option<String>,
}

pub type ExternalLibraryEntry = ExternalPearTubeHit;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalPearTubeMatches {
    pub library: Vec<ExternalLibraryEntry>,
    pub global: Vec<ExternalGlobalMatch>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSearchRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imdb_id: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub season: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episode: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefer_external: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSaveRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub season: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episode: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalSearchResult {
    #[allow(dead_code)]
    pub id: String,
    #[allow(dead_code)]
    pub imdb_id: String,
    #[serde(rename = "type")]
    #[allow(dead_code)]
    pub media_type: String,
    #[allow(dead_code)]
    pub season: Option<u32>,
    #[allow(dead_code)]
    pub episode: Option<u32>,
    pub query: String,
    pub peartube: ExternalPearTubeMatches,
    pub peartube_hits: Vec<ExternalPearTubeHit>,
    pub candidates: Vec<ExternalCandidate>,
    pub counts: ExternalSearchCounts,
    pub errors: Vec<IndexerSearchError>,
    pub warnings: Vec<String>,
    pub home_relay_configured: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalPlayResult {
    pub mode: String,
    pub kind: String,
    #[allow(dead_code)]
    pub source: Option<String>,
    pub entry: Option<ExternalLibraryEntry>,
    pub token: Option<String>,
    pub stream_token: Option<String>,
    pub stream_url: String,
    pub direct_url: String,
    pub filename: Option<String>,
    pub size_bytes: u64,
    pub provider: Option<String>,
    pub candidate: Option<ExternalCandidate>,
    #[allow(dead_code)]
    pub candidates: Vec<ExternalCandidate>,
    #[allow(dead_code)]
    pub errors: Vec<IndexerSearchError>,
    #[serde(rename = "canSaveToPearTube")]
    pub can_save_to_peartube: bool,
    pub can_save: bool,
    pub cached: bool,
    pub home_relay_configured: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalSaveResult {
    pub target: String,
    #[allow(dead_code)]
    pub id: String,
    pub title: String,
    #[allow(dead_code)]
    pub job: Value,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogBrowseItem {
    pub imdb_id: String,
    #[allow(dead_code)]
    pub id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub title: String,
    pub year: Option<u32>,
    pub rating: String,
    #[allow(dead_code)]
    pub runtime: String,
    #[allow(dead_code)]
    pub genres: Vec<String>,
    #[allow(dead_code)]
    pub description: String,
    pub poster: String,
    #[allow(dead_code)]
    pub backdrop: String,
    pub in_library: bool,
    pub saved_locally: bool,
    #[allow(dead_code)]
    pub library_copies: usize,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogBrowseResult {
    pub items: Vec<CatalogBrowseItem>,
    #[allow(dead_code)]
    pub source: String,
    pub note: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogEpisode {
    #[allow(dead_code)]
    pub id: String,
    pub season: u32,
    pub episode: u32,
    pub title: String,
    pub overview: String,
    #[allow(dead_code)]
    pub released: String,
    #[allow(dead_code)]
    pub thumbnail: String,
    pub in_library: bool,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct CatalogTitleDetail {
    pub imdb_id: String,
    #[allow(dead_code)]
    pub id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub title: String,
    pub year: Option<u32>,
    pub rating: String,
    pub runtime: String,
    pub genres: Vec<String>,
    pub description: String,
    pub cast: Vec<String>,
    #[allow(dead_code)]
    pub director: Vec<String>,
    pub poster: String,
    #[allow(dead_code)]
    pub backdrop: String,
    #[allow(dead_code)]
    pub source: String,
    pub in_library: bool,
    pub saved_locally: bool,
    #[allow(dead_code)]
    pub library_copies: usize,
    pub episodes: Vec<CatalogEpisode>,
}
