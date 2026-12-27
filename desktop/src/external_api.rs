//! Loopback HTTP API bindings for Embedded MediaStorm & External Streaming
//! (`/v1/external/*` and `/v1/catalog/*`, see `design/external-streaming.md`).

#![forbid(unsafe_code)]

use std::rc::Rc;

use crate::worker::Entry;
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};

use crate::api::{ApiClient, DEFAULT_TIMEOUT, LONG_TIMEOUT, percent_encode_component};

/// Supported Debrid providers (`id`, display label).
pub const DEBRID_PROVIDERS: &[(&str, &str)] = &[
    ("realdebrid", "Real-Debrid"),
    ("torbox", "TorBox"),
    ("alldebrid", "AllDebrid"),
    ("premiumize", "Premiumize"),
    ("debridlink", "Debrid-Link"),
    ("torrin", "Torrin"),
];

/// Supported Indexer families (`id`, display label).
pub const INDEXER_TYPES: &[(&str, &str)] = &[
    ("stremio", "Stremio"),
    ("torznab", "Torznab"),
    ("newznab", "Newznab"),
    ("zilean", "Zilean"),
    ("nyaa", "Nyaa"),
];

/// Supported Usenet HTTP bridge types (`id`, display label).
pub const USENET_BRIDGE_TYPES: &[(&str, &str)] = &[
    ("nzbdav", "NZBDav"),
    ("altmount", "AltMount"),
    ("sabnzbd", "SABnzbd"),
];

/// Supported max resolution preferences in descending quality order.
pub const MAX_RESOLUTIONS: &[&str] = &["2160p", "1080p", "720p", "480p"];

pub fn debrid_label(kind: &str) -> &'static str {
    DEBRID_PROVIDERS
        .iter()
        .find(|(id, _)| id.eq_ignore_ascii_case(kind))
        .map(|(_, lbl)| *lbl)
        .unwrap_or("Debrid")
}

pub fn indexer_label(kind: &str) -> &'static str {
    INDEXER_TYPES
        .iter()
        .find(|(id, _)| id.eq_ignore_ascii_case(kind))
        .map(|(_, lbl)| *lbl)
        .unwrap_or("Indexer")
}

// ---- External Provider Config (`GET/PUT /v1/external/config`) ----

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
    pub capabilities: ExternalCapabilities,
    #[allow(dead_code)]
    pub updated_at: u64,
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
            capabilities: ExternalCapabilities::default(),
            updated_at: 0,
        }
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
pub struct UsenetConfigView {
    pub servers: Vec<UsenetServerView>,
    pub bridge: UsenetBridgeView,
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
    /// `None` when the engine is too old to keep an account copy.
    #[serde(deserialize_with = "account_copy_or_none")]
    pub account_copy: Option<AccountCopy>,
}

impl HomeRelayConfigView {
    /// The switch to show, or `None` when it stays hidden. A copy that is still being removed shows even
    /// after the person deletes the relay, and with a relay saved it can be turned on again: the old relay
    /// may never come back to finish. An unsaved draft in the address field locks it: a tap acts on the saved relay.
    pub fn account_copy_switch(&self, field: &str) -> Option<AccountCopySwitch> {
        let state = self.account_copy?;
        let removing = state == AccountCopy::Removing;
        let url = self.url.trim();
        (!url.is_empty() || removing).then_some(AccountCopySwitch {
            on: state == AccountCopy::On,
            enabled: !url.is_empty() && field.trim() == url,
            removing,
        })
    }

    /// The relay or another device can change the state, so the screen reads it again while the switch shows.
    pub fn account_copy_polls(&self) -> bool {
        self.account_copy_switch("").is_some()
    }
}

/// The address field follows the saved address until the person edits it.
#[derive(Debug, Default)]
pub struct RelayAddressDraft {
    /// The saved address before the next reply. Any other text is the person's.
    last_saved: String,
}

impl RelayAddressDraft {
    /// The text to put in the field now that `saved` is the saved address, or `None` to leave it alone.
    pub fn follow(&mut self, field: &str, saved: &str) -> Option<String> {
        let (field, saved) = (field.trim(), saved.trim());
        let untouched = field == self.last_saved;
        self.last_saved = saved.to_owned();
        (untouched && field != saved).then(|| saved.to_owned())
    }

    /// The engine saved `sent`, maybe in another form. Text typed since then stays a draft.
    pub fn saved(&mut self, field: &str, sent: &str) {
        if field.trim() == sent {
            self.last_saved = sent.to_owned();
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AccountCopySwitch {
    pub on: bool,
    pub enabled: bool,
    pub removing: bool,
}

impl AccountCopySwitch {
    /// What a click asks the engine for.
    pub fn wanted(self) -> bool {
        !self.on
    }

    pub fn explanation(self) -> &'static str {
        if self.removing {
            "The relay may still have a copy of your account."
        } else {
            "Your devices can sync while the others are off. The relay cannot read your account."
        }
    }
}

// ---- Account Copy on the Home Relay (`POST /v1/external/account-copy`) ----

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountCopy {
    Off,
    On,
    /// Turned off here, but the relay has not confirmed yet.
    Removing,
}

/// A state this build does not know hides the switch; it must not fail the whole config.
fn account_copy_or_none<'de, D: Deserializer<'de>>(de: D) -> Result<Option<AccountCopy>, D::Error> {
    Ok(AccountCopy::deserialize(Value::deserialize(de)?).ok())
}

/// What the screen does when a config read or a save ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReadEnd {
    /// Show the whole reply.
    Show,
    /// The read failed: everything stays as it is.
    Failed,
    /// Drop the whole reply and read again.
    Again,
    /// Drop the whole reply. A newer one shows or is on its way.
    Stop,
}

/// The request behind the switch, one at a time, and the order of the config replies that may show. The reply of a
/// tap only gives an error text; the state always comes from a config read, because the engine can save a new state
/// and still answer with an error.
#[derive(Debug, Default)]
pub struct AccountCopyRequest {
    running: bool,
    /// Numbers every read and every change in the order they happen. The fields below hold such numbers.
    clock: u64,
    /// The last start or end of a tap or a save, or change of the owner. Older reads never show.
    changed: u64,
    /// The newest read that showed.
    shown: u64,
    /// The last change of the account, the engine or the settings screen.
    owner: u64,
    /// Owner and relay address of the last tap. `None` once its error text has no place to show.
    tap: Option<(u64, String)>,
    error: Option<&'static str>,
    /// Every running replacement of the account holds a clone.
    replacing: Rc<()>,
}

impl AccountCopyRequest {
    pub fn running(&self) -> bool {
        self.running
    }

    /// What went wrong with the last tap, if it was for this owner and for `relay`, the saved address on screen.
    pub fn error(&self, relay: &str) -> Option<&'static str> {
        self.error.filter(|_| self.tap.as_ref().is_some_and(|(owner, url)| *owner == self.owner && url == relay))
    }

    /// Settings on screen keep the owner that they came from. With another owner now, nothing may be sent from them.
    pub fn owner(&self) -> u64 {
        self.owner
    }

    /// The number of a read or a save that starts now.
    pub fn start_read(&mut self) -> u64 {
        self.clock += 1;
        self.clock
    }

    /// `waiting`: the screen still shows that it loads.
    pub fn read_ended(&mut self, read: u64, ok: bool, waiting: bool) -> ReadEnd {
        if read <= self.shown.max(self.changed) {
            let none_since_change = self.clock == self.changed;
            return if waiting || none_since_change { ReadEnd::Again } else { ReadEnd::Stop };
        }
        if !ok {
            return ReadEnd::Failed;
        }
        self.shown = read;
        ReadEnd::Show
    }

    /// The number of a save that starts now.
    pub fn start_save(&mut self) -> u64 {
        self.changed();
        self.start_read()
    }

    /// `Show` or `Again`: a read that this save overtook may count on it to show the state.
    pub fn save_ended(&mut self, save: u64, ok: bool) -> ReadEnd {
        let end = self.read_ended(save, ok, true);
        self.changed();
        if end == ReadEnd::Show { end } else { ReadEnd::Again }
    }

    fn changed(&mut self) {
        self.clock += 1;
        self.changed = self.clock;
    }

    /// The error text of an earlier tap, also of one that still runs, will not show.
    pub fn owner_changed(&mut self) {
        self.changed();
        self.owner = self.changed;
    }

    /// The engine is about to open another account. Until the token is dropped, the engine may serve either account,
    /// so no settings may be read. A task that ends early or is cancelled drops its token too.
    pub fn replace_account(&self) -> Rc<()> {
        self.replacing.clone()
    }

    pub fn replacing_account(&self) -> bool {
        Rc::strong_count(&self.replacing) > 1
    }

    /// As `owner_changed` for the error text, but the owner stays.
    pub fn forget_error(&mut self) {
        self.tap = None;
    }

    /// False when `relay` came from another `owner`, when the switch is locked, or when a request already runs, so a
    /// double tap sends one. `field` is the text in the address field.
    pub fn begin(&mut self, owner: u64, relay: &HomeRelayConfigView, field: &str) -> bool {
        let enabled = relay.account_copy_switch(field).is_some_and(|switch| switch.enabled);
        if self.running || owner != self.owner || !enabled {
            return false;
        }
        self.running = true;
        self.changed();
        self.tap = Some((self.owner, relay.url.clone()));
        self.error = None;
        true
    }

    /// The engine answered. The request still counts as running until the read after it calls `finish`.
    pub fn answered(&mut self, outcome: Result<(), String>) {
        self.changed();
        self.error = outcome.err().map(|err| account_copy_error(&err));
    }

    pub fn finish(&mut self) {
        self.running = false;
    }
}

/// HRPC carries a failure as text with its code in it: `remote error: [LOCKED] …`.
fn account_copy_error(err: &str) -> &'static str {
    err.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .find_map(|word| {
            Some(match word {
                "NO_TOKEN" => "Add the relay token first.",
                "INSECURE_URL" => "Use a secure (https) address for this relay.",
                "RELAY_UNREACHABLE" => "The relay did not answer. Try again.",
                "RELAY_TOO_OLD" => "Update the relay first.",
                "WRONG_RELAY" => "This is not the relay you set up. Check the address.",
                "OTHER_ACCOUNT" => "This relay already keeps another account.",
                "LOCKED" => "Unlock PearTube, or link this device again if it was removed.",
                _ => return None,
            })
        })
        .unwrap_or("That did not work. Try again.")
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

impl ExternalCapabilities {
    pub fn is_torrent_available(&self) -> bool {
        self.torrent.available || self.torrent_available
    }

    pub fn effective_torrent_mode(&self) -> &str {
        if !self.torrent.mode.is_empty() {
            &self.torrent.mode
        } else if !self.torrent_mode.is_empty() {
            &self.torrent_mode
        } else if self.is_torrent_available() {
            "embedded"
        } else {
            "disabled"
        }
    }
}

// ---- Provider Test (`POST /v1/external/test`) ----

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalTestResult {
    pub ok: bool,
    pub detail: String,
}

// ---- Search, Play Cascade, Resolve, Save ----

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalSearchRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imdb_id: Option<String>,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub year: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub season: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub episode: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefer_external: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate_id: Option<String>,
}

impl ExternalSearchRequest {
    pub fn for_movie(imdb_id: &str, title: &str, year: Option<u32>) -> Self {
        let clean = normalize_imdb_code(imdb_id)
            .unwrap_or_else(|| imdb_id.trim().trim_start_matches("imdb:").to_string());
        Self {
            id: Some(format!("imdb:{clean}")),
            imdb_id: Some(clean),
            media_type: Some("movie".into()),
            title: Some(title.trim().to_string()),
            year,
            season: None,
            episode: None,
            query: Some(title.trim().to_string()),
            prefer_external: None,
            candidate_id: None,
        }
    }

    pub fn for_episode(imdb_id: &str, title: &str, year: Option<u32>, season: u32, episode: u32) -> Self {
        let clean = normalize_imdb_code(imdb_id)
            .unwrap_or_else(|| imdb_id.trim().trim_start_matches("imdb:").to_string());
        Self {
            id: Some(format!("imdb:{clean}:s{season:02}e{episode:02}")),
            imdb_id: Some(clean),
            media_type: Some("series".into()),
            title: Some(title.trim().to_string()),
            year,
            season: Some(season),
            episode: Some(episode),
            query: Some(title.trim().to_string()),
            prefer_external: None,
            candidate_id: None,
        }
    }
}

fn deserialize_optional_file_idx<'de, D>(deserializer: D) -> Result<Option<u32>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let raw = Option::<i64>::deserialize(deserializer)?;
    match raw {
        None => Ok(None),
        Some(v) if v < 0 => Ok(None),
        Some(v) => u32::try_from(v)
            .map(Some)
            .map_err(|_| serde::de::Error::custom("fileIdx out of u32 range")),
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalCandidate {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub source_kind: String,
    pub provider_type: String,
    pub playable: Option<bool>,
    pub badges: Vec<String>,
    pub cached: bool,
    pub cached_providers: Vec<String>,
    pub size_bytes: u64,
    pub seeders: u64,
    pub relays: u32,
    pub indexers: Vec<String>,
    pub trackers: Vec<String>,
    pub resolution: String,
    pub quality: String,
    #[serde(default, deserialize_with = "deserialize_optional_file_idx")]
    pub file_idx: Option<u32>,
    pub info_hash: String,
    pub imdb_id: String,
    #[allow(dead_code)]
    pub score: i64,
    pub rejected: bool,
    pub rejected_reason: String,
    #[allow(dead_code)]
    pub filename: String,
}

impl ExternalCandidate {
    pub fn is_playable(&self) -> bool {
        self.playable.unwrap_or(!self.rejected)
    }

    pub fn is_p2p_magnet(&self) -> bool {
        self.source_kind == "p2p-magnet"
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalLibraryEntry {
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
    pub magnet_url: String,
    pub source: String,
    pub source_kind: String,
    pub relays: u32,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub series_key: String,
    pub base_title: String,
    pub year: Option<String>,
    pub download_url: Option<String>,
}

impl ExternalLibraryEntry {
    pub fn into_entry(self, client: &ApiClient) -> Entry {
        let resolved_url = client.resolve_api_url(&self.stream_url);
        let base_title = if self.base_title.is_empty() {
            self.title.clone()
        } else {
            self.base_title
        };
        Entry {
            key: self.key,
            id: self.id,
            title: self.title,
            size: self.size,
            sha256: self.sha256,
            local: self.local,
            cached_bytes: self.cached_bytes,
            is_private: self.is_private,
            epoch: self.epoch,
            locked: self.locked,
            stream_url: resolved_url,
            magnet_url: self.magnet_url,
            source: self.source,
            source_kind: self.source_kind,
            season: self.season,
            episode: self.episode,
            series_key: self.series_key,
            base_title,
            year: self.year,
            download_url: self.download_url,
            music: None,
            swarm_state: String::new(),
            playable: None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalGlobalMatch {
    pub key: String,
    pub id: String,
    pub title: String,
    pub size: u64,
    pub relays: u32,
    pub magnet_url: String,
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
    pub magnet_url: String,
    pub source: String,
    pub source_kind: String,
    pub relays: u32,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub series_key: String,
    pub base_title: String,
    pub year: Option<String>,
    pub download_url: Option<String>,
}

impl ExternalPearTubeHit {
    pub fn is_global(&self) -> bool {
        self.source_kind == "peartube-global"
            || (self.stream_url.trim().is_empty() && !self.magnet_url.trim().is_empty())
    }

    pub fn is_library(&self) -> bool {
        self.source_kind == "peartube-library"
            || (!self.is_global() && !self.stream_url.trim().is_empty())
    }

    pub fn into_entry(self, client: &ApiClient) -> Entry {
        let resolved_url = client.resolve_api_url(&self.stream_url);
        let base_title = if self.base_title.is_empty() {
            self.title.clone()
        } else {
            self.base_title
        };
        Entry {
            key: self.key,
            id: self.id,
            title: self.title,
            size: self.size,
            sha256: self.sha256,
            local: self.local,
            cached_bytes: self.cached_bytes,
            is_private: self.is_private,
            epoch: self.epoch,
            locked: self.locked,
            stream_url: resolved_url,
            magnet_url: self.magnet_url,
            source: self.source,
            source_kind: self.source_kind,
            season: self.season,
            episode: self.episode,
            series_key: self.series_key,
            base_title,
            year: self.year,
            download_url: self.download_url,
            music: None,
            swarm_state: String::new(),
            playable: None,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalPearTubeMatches {
    pub library: Vec<ExternalLibraryEntry>,
    pub global: Vec<ExternalGlobalMatch>,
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

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalSearchCounts {
    pub peartube: usize,
    pub p2p_magnets: usize,
    pub external_indexers: usize,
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
    pub stream_url: String,
    pub direct_url: String,
    pub token: Option<String>,
    pub stream_token: Option<String>,
    pub filename: Option<String>,
    pub size_bytes: u64,
    pub provider: Option<String>,
    pub cached: bool,
    pub candidate: Option<ExternalCandidate>,
    #[allow(dead_code)]
    pub candidates: Vec<ExternalCandidate>,
    #[serde(default, rename = "canSaveToPearTube")]
    pub can_save_to_peartube: bool,
    pub can_save: bool,
    #[allow(dead_code)]
    pub errors: Vec<IndexerSearchError>,
    pub home_relay_configured: bool,
}

/// Active external playback metadata carried by `PlayScreen` so the top bar can
/// offer **Save to PearTube** (or **Save to Home Relay**) on external streams.
#[derive(Clone, Debug)]
pub struct ExternalPlayContext {
    pub token: String,
    pub media_id: String,
    pub title: String,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
    pub provider: String,
    pub can_save_to_peartube: bool,
    pub home_relay_configured: bool,
    pub saving: bool,
    pub saved_notice: Option<String>,
    pub save_error: Option<String>,
}

/// Metadata passed when converting an `ExternalPlayResult` into a playable `Entry`.
#[derive(Clone, Debug)]
pub struct PlayTargetMeta {
    pub id: String,
    pub title: String,
    pub year: Option<u32>,
    pub season: Option<u32>,
    pub episode: Option<u32>,
}

fn peartube_entry_into_playable(
    mut lib_entry: ExternalLibraryEntry,
    fallback_stream_url: &str,
    client: &ApiClient,
) -> Result<(Entry, Option<ExternalPlayContext>), String> {
    if lib_entry.stream_url.trim().is_empty() {
        lib_entry.stream_url = fallback_stream_url.to_string();
    }
    let entry = lib_entry.into_entry(client);
    // The engine sends no stream URL for its own entries: they play over IPC, by their key.
    if entry.stream_url.trim().is_empty() && !crate::media_source::is_p2p_entry(&entry) {
        return Err("PearTube entry has no playable stream URL".into());
    }
    Ok((entry, None))
}

impl ExternalPlayResult {
    pub fn is_peartube(&self) -> bool {
        self.mode == "peartube" || self.kind == "peartube"
    }

    pub fn effective_token(&self) -> Option<&str> {
        self.token
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.stream_token.as_deref().filter(|s| !s.trim().is_empty()))
    }

    pub fn effective_can_save(&self) -> bool {
        self.can_save_to_peartube || self.can_save
    }

    /// Resolves a relative `stream_url` against `client.base_url()` and builds
    /// a player `Entry` plus optional `ExternalPlayContext`.
    pub fn into_playable(
        mut self,
        meta: &PlayTargetMeta,
        client: &ApiClient,
    ) -> Result<(Entry, Option<ExternalPlayContext>), String> {
        if self.is_peartube() {
            if let Some(lib_entry) = self.entry.take() {
                return peartube_entry_into_playable(lib_entry, &self.stream_url, client);
            }
            return self.peartube_fallback_into_playable(meta, client);
        }
        self.stream_into_playable(meta, client)
    }

    fn peartube_fallback_into_playable(
        self,
        meta: &PlayTargetMeta,
        client: &ApiClient,
    ) -> Result<(Entry, Option<ExternalPlayContext>), String> {
        if self.stream_url.trim().is_empty() {
            return Err("PearTube entry has no playable stream URL".into());
        }
        let resolved_url = client.resolve_api_url(&self.stream_url);
        if resolved_url.trim().is_empty() {
            return Err("PearTube entry has no playable stream URL".into());
        }
        let display_title = if !meta.title.trim().is_empty() {
            meta.title.clone()
        } else if let Some(cand) = &self.candidate {
            cand.title.clone()
        } else {
            self.filename.clone().unwrap_or_else(|| "Stream".into())
        };
        let series_key = if meta.season.is_some() {
            meta.id.split(":s").next().unwrap_or(&meta.id).to_string()
        } else {
            String::new()
        };
        let size = if self.size_bytes > 0 {
            self.size_bytes
        } else {
            self.candidate.as_ref().map_or(0, |c| c.size_bytes)
        };
        let source = self
            .source
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "peartube".into());
        let entry = Entry {
            key: String::new(),
            id: meta.id.clone(),
            title: display_title.clone(),
            size,
            sha256: String::new(),
            local: false,
            cached_bytes: 0,
            is_private: false,
            epoch: 0,
            locked: false,
            stream_url: resolved_url,
            magnet_url: String::new(),
            source,
            source_kind: "peartube".into(),
            season: meta.season,
            episode: meta.episode,
            series_key,
            base_title: display_title,
            year: meta.year.map(|y| y.to_string()),
            download_url: None,
            music: None,
            swarm_state: String::new(),
            playable: None,
        };
        Ok((entry, None))
    }

    fn stream_into_playable(
        self,
        meta: &PlayTargetMeta,
        client: &ApiClient,
    ) -> Result<(Entry, Option<ExternalPlayContext>), String> {
        let direct = self.direct_url.trim();
        let resolved_url = if direct.starts_with("https://") || direct.starts_with("http://") {
            direct.to_string()
        } else {
            client.resolve_api_url(&self.stream_url)
        };
        if resolved_url.trim().is_empty() {
            return Err("External stream returned an empty URL".into());
        }

        let token = self.effective_token().unwrap_or_default().to_string();
        let can_save = self.effective_can_save();
        let provider = self
            .provider
            .clone()
            .filter(|p| !p.trim().is_empty())
            .unwrap_or_else(|| "external".into());
        let size = if self.size_bytes > 0 {
            self.size_bytes
        } else {
            self.candidate.as_ref().map_or(0, |c| c.size_bytes)
        };
        let display_title = if !meta.title.trim().is_empty() {
            meta.title.trim().to_string()
        } else if let Some(cand) = &self.candidate {
            cand.title.clone()
        } else {
            self.filename.clone().unwrap_or_else(|| "Stream".into())
        };
        let series_key = if meta.season.is_some() {
            meta.id.split(":s").next().unwrap_or(&meta.id).to_string()
        } else {
            String::new()
        };

        let entry = Entry {
            key: format!("ext:{token}"),
            id: meta.id.clone(),
            title: display_title.clone(),
            size,
            sha256: String::new(),
            local: false,
            cached_bytes: 0,
            is_private: false,
            epoch: 0,
            locked: false,
            stream_url: resolved_url,
            magnet_url: String::new(),
            source: provider.clone(),
            source_kind: "external".into(),
            season: meta.season,
            episode: meta.episode,
            series_key,
            base_title: display_title.clone(),
            year: meta.year.map(|y| y.to_string()),
            download_url: None,
            music: None,
            swarm_state: String::new(),
            playable: None,
        };

        let ctx = ExternalPlayContext {
            token,
            media_id: meta.id.clone(),
            title: display_title,
            year: meta.year,
            season: meta.season,
            episode: meta.episode,
            provider,
            can_save_to_peartube: can_save,
            home_relay_configured: self.home_relay_configured,
            saving: false,
            saved_notice: None,
            save_error: None,
        };

        Ok((entry, Some(ctx)))
    }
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

fn parse_sxxeyy_token(tok: &str) -> Option<(u32, u32)> {
    let b = tok.as_bytes();
    if b.len() < 4 || !matches!(b[0], b's' | b'S') {
        return None;
    }
    let e_pos = b[1..].iter().position(|&c| matches!(c, b'e' | b'E'))?;
    let s_bytes = &b[1..1 + e_pos];
    let e_bytes = &b[2 + e_pos..];
    if !(1..=2).contains(&s_bytes.len()) || !(1..=3).contains(&e_bytes.len()) {
        return None;
    }
    if !s_bytes.iter().all(u8::is_ascii_digit) || !e_bytes.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let s = std::str::from_utf8(s_bytes).ok()?.parse::<u32>().ok()?;
    let e = std::str::from_utf8(e_bytes).ok()?.parse::<u32>().ok()?;
    Some((s, e))
}

fn parse_imdb_query(trimmed: &str) -> Option<(String, Option<(u32, u32)>)> {
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower.strip_prefix("imdb:").unwrap_or(&lower);
    let mut parts = rest.split(':');
    let tt = parts.next()?;
    if !tt.starts_with("tt") {
        return None;
    }
    let digits = &tt[2..];
    if !(5..=10).contains(&digits.len()) || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let ep = match (parts.next(), parts.next(), parts.next()) {
        (None, None, None) => None,
        (Some(se), None, None) => Some(parse_sxxeyy_token(se)?),
        (Some(s_str), Some(e_str), None)
            if (1..=2).contains(&s_str.len())
                && (1..=3).contains(&e_str.len())
                && s_str.bytes().all(|b| b.is_ascii_digit())
                && e_str.bytes().all(|b| b.is_ascii_digit()) =>
        {
            Some((s_str.parse().ok()?, e_str.parse().ok()?))
        }
        _ => return None,
    };
    if parts.next().is_some() {
        return None;
    }
    Some((tt.to_string(), ep))
}

/// Normalizes an IMDb identifier (trimming whitespace, stripping any case-insensitive
/// `imdb:` prefix and `:sXXeYY` / `:N:M` episode suffix, validating `tt` + 5..=10 digits,
/// and lowercasing `tt...`).
pub fn normalize_imdb_code(raw: &str) -> Option<String> {
    parse_imdb_query(raw.trim()).map(|(tt, _)| tt)
}

fn find_word_episode_tag(trimmed: &str) -> Option<(u32, u32)> {
    trimmed
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .find_map(parse_sxxeyy_token)
}

pub fn parse_unified_search_query(raw: &str) -> (ExternalSearchRequest, PlayTargetMeta) {
    let trimmed = raw.trim();
    if let Some((tt, ep)) = parse_imdb_query(trimmed) {
        if let Some((s, e)) = ep {
            let mut req = ExternalSearchRequest::for_episode(&tt, &tt, None, s, e);
            req.query = Some(trimmed.to_string());
            let meta = PlayTargetMeta {
                id: format!("imdb:{tt}:s{s:02}e{e:02}"),
                title: tt,
                year: None,
                season: Some(s),
                episode: Some(e),
            };
            return (req, meta);
        }
        let req = ExternalSearchRequest {
            id: Some(format!("imdb:{tt}")),
            imdb_id: Some(tt.clone()),
            title: Some(tt.clone()),
            query: Some(trimmed.to_string()),
            ..Default::default()
        };
        let meta = PlayTargetMeta {
            id: format!("imdb:{tt}"),
            title: tt,
            year: None,
            season: None,
            episode: None,
        };
        return (req, meta);
    }

    if let Some((s, e)) = find_word_episode_tag(trimmed) {
        let req = ExternalSearchRequest {
            media_type: Some("series".into()),
            title: Some(trimmed.to_string()),
            query: Some(trimmed.to_string()),
            season: Some(s),
            episode: Some(e),
            ..Default::default()
        };
        let meta = PlayTargetMeta {
            id: String::new(),
            title: trimmed.to_string(),
            year: None,
            season: Some(s),
            episode: Some(e),
        };
        return (req, meta);
    }

    let req = ExternalSearchRequest {
        title: Some(trimmed.to_string()),
        query: Some(trimmed.to_string()),
        ..Default::default()
    };
    let meta = PlayTargetMeta {
        id: String::new(),
        title: trimmed.to_string(),
        year: None,
        season: None,
        episode: None,
    };
    (req, meta)
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExternalSaveResult {
    pub target: String,
    #[allow(dead_code)]
    pub job: Value,
    #[allow(dead_code)]
    pub id: String,
    pub title: String,
}

// ---- Catalog Browse & Title Details (`/v1/catalog/*`) ----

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
    pub season: u32,
    pub episode: u32,
    #[allow(dead_code)]
    pub id: String,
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

// ---- ApiClient Methods ----

impl ApiClient {
    pub fn external_get_config(&self) -> Result<ExternalConfig, String> {
        let val = self.get("/v1/external/config")?;
        serde_json::from_value(val).map_err(|e| format!("Parse external config: {e}"))
    }

    pub fn external_update_config(&self, patch: &Value) -> Result<ExternalConfig, String> {
        let val = self.put("/v1/external/config", patch)?;
        serde_json::from_value(val).map_err(|e| format!("Parse updated external config: {e}"))
    }

    pub fn external_test(
        &self,
        kind: &str,
        id: Option<&str>,
        config: Option<&Value>,
    ) -> Result<ExternalTestResult, String> {
        let mut payload = json!({ "kind": kind });
        if let Some(obj) = payload.as_object_mut() {
            if let Some(item_id) = id.filter(|s| !s.trim().is_empty()) {
                obj.insert("id".into(), Value::String(item_id.trim().to_string()));
            }
            if let Some(cfg) = config {
                obj.insert("config".into(), cfg.clone());
            }
        }
        let val = self.post("/v1/external/test", &payload, DEFAULT_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse external test reply: {e}"))
    }

    /// The reply also names a state, but only a config read may show one (see `AccountCopyRequest`).
    pub fn external_account_copy(&self, enabled: bool) -> Result<(), String> {
        self.post("/v1/external/account-copy", &json!({ "enabled": enabled }), LONG_TIMEOUT).map(drop)
    }

    pub fn external_search(&self, req: &ExternalSearchRequest) -> Result<ExternalSearchResult, String> {
        let payload = serde_json::to_value(req).map_err(|e| format!("Encode search request: {e}"))?;
        let val = self.post("/v1/external/search", &payload, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse external search reply: {e}"))
    }

    pub fn external_play(&self, req: &ExternalSearchRequest) -> Result<ExternalPlayResult, String> {
        let payload = serde_json::to_value(req).map_err(|e| format!("Encode play request: {e}"))?;
        let val = self.post("/v1/external/play", &payload, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse external play reply: {e}"))
    }

    pub fn external_prewarm(&self, req: &ExternalSearchRequest) -> Result<Value, String> {
        let payload = serde_json::to_value(req).map_err(|e| format!("Encode prewarm request: {e}"))?;
        self.post("/v1/external/prewarm", &payload, LONG_TIMEOUT)
    }

    pub fn external_resolve(&self, candidate_id: &str) -> Result<ExternalPlayResult, String> {
        let payload = json!({ "candidateId": candidate_id });
        let val = self.post("/v1/external/resolve", &payload, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse external resolve reply: {e}"))
    }

    pub fn external_save(&self, req: &ExternalSaveRequest) -> Result<ExternalSaveResult, String> {
        let payload = serde_json::to_value(req).map_err(|e| format!("Encode save request: {e}"))?;
        let val = self.post("/v1/external/save", &payload, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse external save reply: {e}"))
    }

    pub fn catalog_browse_path(
        media_type: &str,
        list: &str,
        genre: Option<&str>,
        query: Option<&str>,
        skip: u32,
    ) -> String {
        let t = if media_type == "series" { "series" } else { "movie" };
        let l = if list.trim().is_empty() { "top" } else { list.trim() };
        let mut path = format!(
            "/v1/catalog/browse?type={}&list={}",
            percent_encode_component(t),
            percent_encode_component(l)
        );
        if let Some(g) = genre.map(str::trim).filter(|g| !g.is_empty()) {
            path.push_str("&genre=");
            path.push_str(&percent_encode_component(g));
        }
        if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
            path.push_str("&q=");
            path.push_str(&percent_encode_component(q));
        }
        if skip > 0 {
            path.push_str(&format!("&skip={skip}"));
        }
        path
    }

    pub fn catalog_browse(
        &self,
        media_type: &str,
        list: &str,
        query: Option<&str>,
        skip: u32,
    ) -> Result<CatalogBrowseResult, String> {
        self.catalog_browse_with_genre(media_type, list, None, query, skip)
    }

    pub fn catalog_browse_with_genre(
        &self,
        media_type: &str,
        list: &str,
        genre: Option<&str>,
        query: Option<&str>,
        skip: u32,
    ) -> Result<CatalogBrowseResult, String> {
        let path = Self::catalog_browse_path(media_type, list, genre, query, skip);
        let val = self.get(&path)?;
        serde_json::from_value(val).map_err(|e| format!("Parse catalog browse reply: {e}"))
    }

    pub fn catalog_similar_path(
        imdb_id: &str,
        media_type: Option<&str>,
        skip: u32,
        limit: u32,
    ) -> String {
        let clean = imdb_id.trim().trim_start_matches("imdb:");
        let enc = percent_encode_component(clean);
        let mut params: Vec<String> = Vec::new();
        if let Some(t) = media_type.map(str::trim).filter(|s| !s.is_empty()) {
            let norm = if t.eq_ignore_ascii_case("series") {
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
        if params.is_empty() {
            format!("/v1/catalog/similar/{enc}")
        } else {
            format!("/v1/catalog/similar/{enc}?{}", params.join("&"))
        }
    }

    pub fn catalog_similar(
        &self,
        imdb_id: &str,
        media_type: Option<&str>,
        skip: u32,
        limit: u32,
    ) -> Result<CatalogBrowseResult, String> {
        let path = Self::catalog_similar_path(imdb_id, media_type, skip, limit);
        let val = self.get_with_timeout(&path, LONG_TIMEOUT)?;
        serde_json::from_value(val).map_err(|e| format!("Parse catalog similar reply: {e}"))
    }

    pub fn catalog_title(
        &self,
        imdb_id: &str,
        media_type: Option<&str>,
    ) -> Result<CatalogTitleDetail, String> {
        let clean = imdb_id.trim().trim_start_matches("imdb:");
        let enc = percent_encode_component(clean);
        let path = match media_type.map(str::trim).filter(|s| !s.is_empty()) {
            Some(t) => format!("/v1/catalog/title/{enc}?type={}", percent_encode_component(t)),
            None => format!("/v1/catalog/title/{enc}"),
        };
        let val = self.get(&path)?;
        serde_json::from_value(val).map_err(|e| format!("Parse catalog title reply: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_relative_external_stream_url_against_api_base() {
        let client = ApiClient::new("http://127.0.0.1:8174/");
        let raw = json!({
            "mode": "external",
            "token": "abc123",
            "streamUrl": "/v1/external/stream/abc123",
            "provider": "realdebrid",
            "sizeBytes": 4200000000u64,
            "canSaveToPearTube": true,
            "homeRelayConfigured": true,
            "candidate": {
                "id": "cand-1",
                "title": "The.Matrix.1999.2160p.DV.REMUX.mkv",
                "kind": "magnet",
                "badges": ["2160p", "DV", "Remux"],
                "cached": true,
                "sizeBytes": 4200000000u64,
                "indexers": ["Torrentio"]
            }
        });
        let play: ExternalPlayResult = serde_json::from_value(raw).expect("parse play result");
        let meta = PlayTargetMeta {
            id: "imdb:tt0133093".into(),
            title: "The Matrix".into(),
            year: Some(1999),
            season: None,
            episode: None,
        };
        let (entry, ctx) = play.into_playable(&meta, &client).expect("into_playable");
        assert_eq!(entry.stream_url, "http://127.0.0.1:8174/v1/external/stream/abc123");
        assert_eq!(entry.id, "imdb:tt0133093");
        assert_eq!(entry.title, "The Matrix");
        let ctx = ctx.expect("external context");
        assert_eq!(ctx.token, "abc123");
        assert!(ctx.can_save_to_peartube);
        assert!(ctx.home_relay_configured);
    }

    #[test]
    fn prefers_direct_https_url_over_loopback_proxy() {
        let client = ApiClient::new("http://127.0.0.1:8174/");
        let raw = json!({
            "mode": "external",
            "token": "abc123",
            "streamUrl": "/v1/external/stream/abc123",
            "directUrl": "https://store-01.torbox.app/d/tok/movie.mkv",
            "provider": "torbox",
            "sizeBytes": 4200000000u64,
            "canSaveToPearTube": true
        });
        let play: ExternalPlayResult = serde_json::from_value(raw).expect("parse play result");
        let meta = PlayTargetMeta {
            id: "imdb:tt0133093".into(),
            title: "The Matrix".into(),
            year: Some(1999),
            season: None,
            episode: None,
        };
        let (entry, _) = play.into_playable(&meta, &client).expect("into_playable");
        assert_eq!(entry.stream_url, "https://store-01.torbox.app/d/tok/movie.mkv");
    }

    #[test]
    fn parses_peartube_play_cascade_reply() {
        let client = ApiClient::new("http://127.0.0.1:8174");
        let raw = json!({
            "mode": "peartube",
            "source": "library",
            "streamUrl": "/v1/blob?key=deadbeef",
            "canSaveToPearTube": false,
            "entry": {
                "key": "deadbeef",
                "id": "imdb:tt0133093",
                "title": "The Matrix 1999",
                "size": 1000,
                "sha256": "abcd",
                "local": true,
                "streamUrl": "/v1/blob?key=deadbeef"
            }
        });
        let play: ExternalPlayResult = serde_json::from_value(raw).expect("parse peartube reply");
        let meta = PlayTargetMeta {
            id: "imdb:tt0133093".into(),
            title: "The Matrix".into(),
            year: Some(1999),
            season: None,
            episode: None,
        };
        let (entry, ctx) = play.into_playable(&meta, &client).expect("into_playable");
        assert_eq!(entry.stream_url, "http://127.0.0.1:8174/v1/blob?key=deadbeef");
        assert!(ctx.is_none());
    }

    #[test]
    fn parses_redacted_external_config_and_catalog_items() {
        let cfg_val = json!({
            "version": 1,
            "allowExternalOverClearnet": false,
            "debrid": [{
                "id": "d1",
                "type": "torbox",
                "name": "TorBox",
                "enabled": true,
                "hasApiKey": true,
                "apiKeyPreview": "tb_••••xyz"
            }],
            "indexers": [{
                "id": "i1",
                "type": "stremio",
                "name": "Torrentio",
                "enabled": true,
                "url": "https://torrentio.strem.fun"
            }],
            "usenet": {
                "servers": [],
                "bridge": { "enabled": false, "type": "nzbdav", "url": "" }
            },
            "torrent": { "enabled": false, "engineUrl": "" },
            "homeRelay": { "enabled": true, "url": "http://relay.local:8174", "hasApiToken": true },
            "ranking": { "maxResolution": "1080p", "preferCached": true },
            "capabilities": {
                "debridCount": 1,
                "indexerCount": 1,
                "homeRelayConfigured": true,
                "ready": true
            }
        });
        let cfg: ExternalConfig = serde_json::from_value(cfg_val).expect("parse config");
        assert_eq!(cfg.debrid.len(), 1);
        assert_eq!(cfg.ranking.max_resolution, "1080p");
        assert!(cfg.capabilities.ready);

        let cat_val = json!({
            "source": "cinemeta",
            "items": [{
                "imdbId": "tt0133093",
                "id": "imdb:tt0133093",
                "type": "movie",
                "title": "The Matrix",
                "year": 1999,
                "rating": "8.7",
                "poster": "/v1/poster/tt0133093",
                "inLibrary": true,
                "savedLocally": false
            }]
        });
        let cat: CatalogBrowseResult = serde_json::from_value(cat_val).expect("parse catalog");
        assert_eq!(cat.items.len(), 1);
        assert!(cat.items[0].in_library);
    }

    #[test]
    fn catalog_browse_with_genre_encodes_genre_query_and_fetches() {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        assert_eq!(
            ApiClient::catalog_browse_path("movie", "top", Some("Action"), None, 0),
            "/v1/catalog/browse?type=movie&list=top&genre=Action"
        );
        assert_eq!(
            ApiClient::catalog_browse_path("series", "top", Some("Sci-Fi"), Some("dune"), 20),
            "/v1/catalog/browse?type=series&list=top&genre=Sci-Fi&q=dune&skip=20"
        );
        assert_eq!(
            ApiClient::catalog_similar_path("imdb:tt0103359", Some("series"), 0, 24),
            "/v1/catalog/similar/tt0103359?type=series"
        );
        assert_eq!(
            ApiClient::catalog_similar_path("tt0103359", Some("series"), 24, 24),
            "/v1/catalog/similar/tt0103359?type=series&skip=24"
        );

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut req_buf = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let n = stream.read(&mut chunk).expect("read");
                if n == 0 {
                    break;
                }
                req_buf.extend_from_slice(&chunk[..n]);
                if req_buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let req_str = String::from_utf8_lossy(&req_buf).to_string();
            let req_line = req_str.lines().next().unwrap_or_default().to_string();
            let body = serde_json::to_vec(&json!({
                "source": "cinemeta",
                "items": [{
                    "imdbId": "tt0133093",
                    "id": "imdb:tt0133093",
                    "type": "movie",
                    "title": "The Matrix",
                    "year": 1999,
                    "rating": "8.7"
                }]
            }))
            .expect("json");
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            );
            stream.write_all(header.as_bytes()).expect("write header");
            stream.write_all(&body).expect("write body");
            let _ = stream.flush();
            req_line
        });

        let client = ApiClient::new(format!("http://{addr}"));
        let res = client
            .catalog_browse_with_genre("movie", "top", Some("Action"), None, 0)
            .expect("browse with genre");
        let req_line = handle.join().expect("server thread");
        assert!(req_line.starts_with("GET /v1/catalog/browse?type=movie&list=top&genre=Action "), "req_line={req_line}");
        assert_eq!(res.items.len(), 1);
        assert_eq!(res.items[0].title, "The Matrix");
    }

    #[test]
    fn parses_full_r1_r2_external_config_and_embedded_capabilities() {
        let val = json!({
            "version": 2,
            "allowExternalOverClearnet": true,
            "shareMagnetIndex": true,
            "torrent": {
                "enabled": true,
                "engineUrl": "",
                "cacheMaxMb": 2048,
                "maxConnections": 64,
                "seedingEnabled": true,
                "maxUploadKbps": 500,
                "seedRatioLimit": 2.0,
                "dhtEnabled": true
            },
            "capabilities": {
                "debridCount": 0,
                "indexerCount": 1,
                "usenetReady": false,
                "torrentAvailable": true,
                "torrentMode": "embedded",
                "p2pMagnetIndex": true,
                "torrent": {
                    "available": true,
                    "mode": "embedded",
                    "enabled": true,
                    "activeTorrents": 2,
                    "cacheBytes": 1048576,
                    "cacheMaxBytes": 2147483648u64,
                    "seedingEnabled": true
                },
                "ready": true
            }
        });
        let cfg: ExternalConfig = serde_json::from_value(val).expect("parse r1/r2 config");
        assert!(cfg.share_magnet_index);
        assert!(cfg.torrent.enabled);
        assert_eq!(cfg.torrent.cache_max_mb, 2048);
        assert_eq!(cfg.torrent.max_connections, 64);
        assert!(cfg.torrent.seeding_enabled);
        assert_eq!(cfg.torrent.max_upload_kbps, 500);
        assert_eq!(cfg.torrent.seed_ratio_limit, 2.0);
        assert!(cfg.torrent.dht_enabled);
        assert!(cfg.capabilities.is_torrent_available());
        assert_eq!(cfg.capabilities.effective_torrent_mode(), "embedded");
        assert!(cfg.capabilities.p2p_magnet_index);
        assert_eq!(cfg.capabilities.torrent.active_torrents, 2);
        assert_eq!(cfg.capabilities.torrent.cache_bytes, 1048576);
        assert_eq!(cfg.capabilities.torrent.cache_max_bytes, 2147483648);
        assert!(cfg.capabilities.torrent.seeding_enabled);
    }

    #[test]
    fn external_config_and_torrent_defaults_never_use_needs_engine() {
        let cfg: ExternalConfig = serde_json::from_value(json!({})).expect("parse empty config");
        assert!(cfg.share_magnet_index);
        assert!(cfg.torrent.enabled);
        assert_eq!(cfg.torrent.cache_max_mb, 2048);
        assert_eq!(cfg.torrent.max_connections, 64);
        assert!(!cfg.torrent.seeding_enabled);
        assert_eq!(cfg.torrent.max_upload_kbps, 0);
        assert_eq!(cfg.torrent.seed_ratio_limit, 1.0);
        assert!(cfg.torrent.dht_enabled);
        assert_ne!(cfg.capabilities.torrent.mode, "needs_engine");
        assert_ne!(cfg.capabilities.effective_torrent_mode(), "needs_engine");
        assert_eq!(cfg.capabilities.effective_torrent_mode(), "disabled");
    }

    #[test]
    fn parses_unified_r3_search_result_with_peartube_hits_counts_warnings_and_p2p_magnet() {
        let val = json!({
            "query": "The Matrix",
            "peartube": {
                "library": [{ "key": "k1", "id": "imdb:tt0133093", "title": "The Matrix", "size": 1000, "local": true, "streamUrl": "/v1/blob?key=k1" }],
                "global": [{ "key": "k2", "id": "imdb:tt0133093", "title": "The Matrix P2P", "size": 2000, "relays": 3, "magnetUrl": "peartube://watch/k2" }]
            },
            "peartubeHits": [
                { "key": "k1", "id": "imdb:tt0133093", "title": "The Matrix", "size": 1000, "local": true, "streamUrl": "/v1/blob?key=k1", "sourceKind": "peartube-library" },
                { "key": "k2", "id": "imdb:tt0133093", "title": "The Matrix P2P", "size": 2000, "relays": 3, "magnetUrl": "peartube://watch/k2", "sourceKind": "peartube-global" }
            ],
            "counts": { "peartube": 2, "p2pMagnets": 1, "externalIndexers": 1 },
            "warnings": ["Nyaa: HTTP 503"],
            "candidates": [
                {
                    "id": "cand-p2p",
                    "title": "The.Matrix.1999.1080p.BluRay.mkv",
                    "kind": "magnet",
                    "sourceKind": "p2p-magnet",
                    "providerType": "torrent",
                    "playable": true,
                    "relays": 4,
                    "fileIdx": 2,
                    "infoHash": "0123456789abcdef0123456789abcdef01234567",
                    "resolution": "1080p",
                    "quality": "1080p",
                    "indexers": ["PearTube P2P"],
                    "trackers": ["udp://tracker.opentrackr.org:1337/announce"],
                    "imdbId": "tt0133093"
                },
                {
                    "id": "cand-ext",
                    "title": "The.Matrix.1999.2160p.mkv",
                    "kind": "magnet",
                    "sourceKind": "external-indexer",
                    "providerType": "torrent",
                    "cached": true,
                    "cachedProviders": ["realdebrid"],
                    "fileIdx": null,
                    "indexers": ["Torrentio"]
                }
            ]
        });
        let res: ExternalSearchResult = serde_json::from_value(val).expect("parse search");
        assert_eq!(res.query, "The Matrix");
        assert_eq!(res.peartube_hits.len(), 2);
        assert!(res.peartube_hits[0].is_library());
        assert!(res.peartube_hits[1].is_global());
        assert_eq!(res.peartube_hits[1].relays, 3);
        assert_eq!(res.counts, ExternalSearchCounts { peartube: 2, p2p_magnets: 1, external_indexers: 1 });
        assert_eq!(res.warnings, vec!["Nyaa: HTTP 503"]);
        assert_eq!(res.candidates.len(), 2);
        assert!(res.candidates[0].is_p2p_magnet());
        assert!(res.candidates[0].is_playable());
        assert_eq!(res.candidates[0].relays, 4);
        assert_eq!(res.candidates[0].file_idx, Some(2));
        assert_eq!(res.candidates[0].resolution, "1080p");
        assert_eq!(res.candidates[0].trackers.len(), 1);
        assert!(!res.candidates[1].is_p2p_magnet());
        assert_eq!(res.candidates[1].cached_providers, vec!["realdebrid"]);
        assert_eq!(res.candidates[1].file_idx, None);
    }

    #[test]
    fn dual_decodes_play_response_kind_stream_token_can_save_and_legacy_fields() {
        let client = ApiClient::new("http://127.0.0.1:8174");
        let meta = PlayTargetMeta {
            id: "imdb:tt0903747:s01e02".into(),
            title: "Breaking Bad".into(),
            year: Some(2008),
            season: Some(1),
            episode: Some(2),
        };
        let stream_reply: ExternalPlayResult = serde_json::from_value(json!({
            "kind": "stream",
            "streamToken": "tok-new",
            "streamUrl": "/v1/external/stream/tok-new",
            "provider": "bittorrent",
            "canSave": true,
            "cached": true
        }))
        .expect("parse stream");
        assert!(!stream_reply.is_peartube());
        let (entry, ctx) = stream_reply.into_playable(&meta, &client).expect("into_playable");
        assert_eq!(entry.stream_url, "http://127.0.0.1:8174/v1/external/stream/tok-new");
        assert_eq!(entry.season, Some(1));
        assert_eq!(entry.episode, Some(2));
        let ctx = ctx.expect("ctx");
        assert_eq!(ctx.token, "tok-new");
        assert!(ctx.can_save_to_peartube);
        assert_eq!(ctx.season, Some(1));
        assert_eq!(ctx.episode, Some(2));

        let pt_reply: ExternalPlayResult = serde_json::from_value(json!({
            "kind": "peartube",
            "streamUrl": "/v1/blob?key=abc",
            "canSave": false,
            "entry": {
                "key": "abc",
                "id": "imdb:tt0903747:s01e02",
                "title": "Breaking Bad S01E02",
                "streamUrl": "/v1/blob?key=abc"
            }
        }))
        .expect("parse peartube");
        assert!(pt_reply.is_peartube());
        let (pt_entry, pt_ctx) = pt_reply.into_playable(&meta, &client).expect("pt into_playable");
        assert_eq!(pt_entry.stream_url, "http://127.0.0.1:8174/v1/blob?key=abc");
        assert!(pt_ctx.is_none());
    }

    #[test]
    fn parse_unified_search_query_handles_imdb_and_episode_ids() {
        let (req1, meta1) = parse_unified_search_query("tt0133093");
        assert_eq!(req1.id.as_deref(), Some("imdb:tt0133093"));
        assert_eq!(req1.imdb_id.as_deref(), Some("tt0133093"));
        assert_eq!(req1.season, None);
        assert_eq!(meta1.id, "imdb:tt0133093");

        let (req2, meta2) = parse_unified_search_query("imdb:tt0903747:s01e02");
        assert_eq!(req2.id.as_deref(), Some("imdb:tt0903747:s01e02"));
        assert_eq!(req2.media_type.as_deref(), Some("series"));
        assert_eq!(req2.season, Some(1));
        assert_eq!(req2.episode, Some(2));
        assert_eq!(meta2.season, Some(1));
        assert_eq!(meta2.episode, Some(2));

        let (req3, meta3) = parse_unified_search_query("tt0903747:1:2");
        assert_eq!(req3.id.as_deref(), Some("imdb:tt0903747:s01e02"));
        assert_eq!(req3.season, Some(1));
        assert_eq!(req3.episode, Some(2));
        assert_eq!(meta3.id, "imdb:tt0903747:s01e02");
    }

    #[test]
    fn parse_unified_search_query_handles_text_episode_and_plain_title() {
        let (req4, meta4) = parse_unified_search_query("Breaking Bad S02E05");
        assert_eq!(req4.media_type.as_deref(), Some("series"));
        assert_eq!(req4.season, Some(2));
        assert_eq!(req4.episode, Some(5));
        assert_eq!(req4.id, None);
        assert_eq!(req4.query.as_deref(), Some("Breaking Bad S02E05"));
        assert_eq!(meta4.season, Some(2));
        assert_eq!(meta4.episode, Some(5));

        let (req5, meta5) = parse_unified_search_query("The Matrix");
        assert_eq!(req5.query.as_deref(), Some("The Matrix"));
        assert_eq!(req5.season, None);
        assert_eq!(meta5.season, None);
    }

    #[test]
    fn external_save_request_serializes_stream_token_season_and_episode() {
        let req = ExternalSaveRequest {
            token: Some("t1".into()),
            stream_token: Some("t1".into()),
            candidate_id: None,
            id: Some("imdb:tt0903747:s01e02".into()),
            title: Some("Breaking Bad".into()),
            year: Some(2008),
            season: Some(1),
            episode: Some(2),
            target: Some("local".into()),
        };
        let val = serde_json::to_value(&req).expect("serialize");
        assert_eq!(val["streamToken"], "t1");
        assert_eq!(val["season"], 1);
        assert_eq!(val["episode"], 2);
        assert_eq!(val["target"], "local");
        assert!(val.get("candidateId").is_none());
    }

    #[test]
    fn external_candidate_file_idx_maps_negative_to_none_and_accepts_u32() {
        let neg: ExternalCandidate =
            serde_json::from_value(json!({ "id": "c1", "fileIdx": -1 })).expect("fileIdx -1");
        assert_eq!(neg.file_idx, None);

        let neg_other: ExternalCandidate =
            serde_json::from_value(json!({ "id": "c2", "fileIdx": -42 })).expect("fileIdx -42");
        assert_eq!(neg_other.file_idx, None);

        let null_val: ExternalCandidate =
            serde_json::from_value(json!({ "id": "c3", "fileIdx": null })).expect("fileIdx null");
        assert_eq!(null_val.file_idx, None);

        let missing: ExternalCandidate =
            serde_json::from_value(json!({ "id": "c4" })).expect("fileIdx missing");
        assert_eq!(missing.file_idx, None);

        let zero: ExternalCandidate =
            serde_json::from_value(json!({ "id": "c5", "fileIdx": 0 })).expect("fileIdx 0");
        assert_eq!(zero.file_idx, Some(0));

        let max_u32: ExternalCandidate =
            serde_json::from_value(json!({ "id": "c6", "fileIdx": u32::MAX })).expect("fileIdx max");
        assert_eq!(max_u32.file_idx, Some(u32::MAX));

        let overflow = serde_json::from_value::<ExternalCandidate>(json!({
            "id": "c7",
            "fileIdx": u64::from(u32::MAX) + 1
        }));
        assert!(overflow.is_err());
    }

    #[test]
    fn peartube_film_without_a_stream_url_plays_by_its_key() {
        let client = ApiClient::new("http://peartube.ipc");
        let meta = PlayTargetMeta {
            id: "imdb:tt0000001".into(),
            title: "Demo Film".into(),
            year: None,
            season: None,
            episode: None,
        };
        let reply = |source: &str, key: &str| -> ExternalPlayResult {
            serde_json::from_value(json!({
                "mode": "peartube",
                "kind": "peartube",
                "source": source,
                "streamUrl": "",
                "entry": { "key": key, "id": "imdb:tt0000001", "title": "Demo Film", "size": 1000, "streamUrl": "" }
            }))
            .expect("parse play reply")
        };
        // The film sits on another peer: in a followed channel, or found by global search.
        for source in ["library", "global"] {
            let played = reply(source, "aa/imdb:tt0000001").into_playable(&meta, &client);
            assert_eq!(played.map(|(e, ctx)| (e.key, ctx.is_none())), Ok(("aa/imdb:tt0000001".into(), true)));
        }
        assert!(reply("library", "").into_playable(&meta, &client).is_err());
    }

    #[test]
    fn peartube_play_reply_without_entry_never_falls_back_to_external() {
        let client = ApiClient::new("http://127.0.0.1:8174");
        let meta = PlayTargetMeta {
            id: "imdb:tt0903747:s01e02".into(),
            title: "Breaking Bad".into(),
            year: Some(2008),
            season: Some(1),
            episode: Some(2),
        };

        for field in ["mode", "kind"] {
            let payload = json!({
                field: "peartube",
                "streamUrl": "/v1/blob?key=abc",
                "canSave": false,
                "canSaveToPearTube": false
            });
            let reply: ExternalPlayResult = serde_json::from_value(payload).expect("parse peartube reply");
            assert!(reply.is_peartube());
            let (entry, ctx) = reply.into_playable(&meta, &client).expect("into_playable");
            assert!(ctx.is_none(), "peartube reply must not emit ExternalPlayContext");
            assert_eq!(entry.stream_url, "http://127.0.0.1:8174/v1/blob?key=abc");
            assert_eq!(entry.source_kind, "peartube");
            assert!(!entry.key.starts_with("ext:"));
            assert!(!entry.local);
            assert_eq!(entry.id, "imdb:tt0903747:s01e02");
            assert_eq!(entry.title, "Breaking Bad");
            assert_eq!(entry.season, Some(1));
            assert_eq!(entry.episode, Some(2));
            assert_eq!(entry.year.as_deref(), Some("2008"));
        }

        let empty_url: ExternalPlayResult = serde_json::from_value(json!({
            "mode": "peartube",
            "streamUrl": "   "
        }))
        .expect("parse empty peartube reply");
        assert!(empty_url.into_playable(&meta, &client).is_err());
    }

    #[test]
    fn parse_unified_search_query_rejects_malformed_imdb_suffixes_and_underscore_words() {
        for bad in ["tt0903747:bogus", "imdb:tt0903747:s100e2", "tt0903747:"] {
            let (req, meta) = parse_unified_search_query(bad);
            assert_eq!(req.id, None, "expected req.id=None for {bad}");
            assert_eq!(req.imdb_id, None, "expected req.imdb_id=None for {bad}");
            assert_eq!(meta.id, "", "expected meta.id=\"\" for {bad}");
            assert_eq!(meta.season, None, "expected meta.season=None for {bad}");
            assert_eq!(meta.episode, None, "expected meta.episode=None for {bad}");
        }

        for underscore in ["foo_S01E02", "S01E02_1080p"] {
            let (req, meta) = parse_unified_search_query(underscore);
            assert_eq!(req.season, None, "expected no season match for {underscore}");
            assert_eq!(req.episode, None, "expected no episode match for {underscore}");
            assert_eq!(meta.season, None);
            assert_eq!(meta.episode, None);
        }

        let (req_paren, meta_paren) = parse_unified_search_query("Show (S01E02)");
        assert_eq!(req_paren.season, Some(1));
        assert_eq!(req_paren.episode, Some(2));
        assert_eq!(meta_paren.season, Some(1));
        assert_eq!(meta_paren.episode, Some(2));
    }

    #[test]
    fn normalize_imdb_code_canonicalizes_and_rejects_invalid_inputs() {
        assert_eq!(normalize_imdb_code("IMDB:TT0903747").as_deref(), Some("tt0903747"));
        assert_eq!(normalize_imdb_code("  imdb:tt0903747:s01e02  ").as_deref(), Some("tt0903747"));
        assert_eq!(normalize_imdb_code("tt0903747:1:2").as_deref(), Some("tt0903747"));
        assert_eq!(normalize_imdb_code("tt0133093").as_deref(), Some("tt0133093"));
        assert_eq!(normalize_imdb_code(""), None);
        assert_eq!(normalize_imdb_code("   "), None);
        assert_eq!(normalize_imdb_code("tt0903747:bogus"), None);
        assert_eq!(normalize_imdb_code("tt1234"), None);
        assert_eq!(normalize_imdb_code("clip:abc"), None);
    }

    const A: &str = "https://a.example";
    const B: &str = "https://b.example";

    fn relay_with(account_copy: Value) -> HomeRelayConfigView {
        let mut relay = json!({ "enabled": true, "url": A });
        if !account_copy.is_null() {
            relay["accountCopy"] = account_copy;
        }
        let cfg: ExternalConfig = serde_json::from_value(json!({ "homeRelay": relay })).expect("config");
        cfg.home_relay
    }

    #[test]
    fn account_copy_switch_shows_each_engine_state_and_hides_without_one() {
        for (state, on, removing) in [("off", false, false), ("on", true, false), ("removing", false, true)] {
            let switch = relay_with(json!(state)).account_copy_switch(A).expect(state);
            assert_eq!(switch, AccountCopySwitch { on, enabled: true, removing }, "{state}");
            assert_eq!(switch.wanted(), !on, "{state}");
            assert_eq!(switch.explanation() == "The relay may still have a copy of your account.", removing, "{state}");
        }
        assert_eq!(relay_with(Value::Null).account_copy_switch(A), None);
        assert_eq!(relay_with(json!("paused")).account_copy_switch(A), None);

        let mut unsaved = relay_with(json!("off"));
        unsaved.url = " ".into();
        assert_eq!(unsaved.account_copy_switch(" "), None);
    }

    #[test]
    fn account_copy_stays_visible_after_the_relay_is_deleted_until_the_engine_says_off() {
        let mut relay = relay_with(json!("removing"));
        relay.url.clear();
        let removing = AccountCopySwitch { on: false, enabled: false, removing: true };
        assert_eq!(relay.account_copy_switch(""), Some(removing));
        assert!(relay.account_copy_polls());

        relay.account_copy = Some(AccountCopy::Off);
        assert_eq!(relay.account_copy_switch(""), None);
        assert!(!relay.account_copy_polls());
    }

    /// The settings screen without its UI: it only carries out what the types decide.
    struct RelayScreen {
        request: AccountCopyRequest,
        draft: RelayAddressDraft,
        owner: u64,
        relay: HomeRelayConfigView,
        field: String,
    }

    impl RelayScreen {
        fn open(copy: &str) -> Self {
            let mut screen = Self {
                request: AccountCopyRequest::default(),
                draft: RelayAddressDraft::default(),
                owner: 0,
                relay: HomeRelayConfigView::default(),
                field: String::new(),
            };
            let load = screen.request.start_read();
            assert_eq!(screen.reply(load, A, copy), ReadEnd::Show);
            screen
        }

        fn show(&mut self, url: &str, copy: &str) {
            self.relay = relay_with(if copy.is_empty() { Value::Null } else { json!(copy) });
            self.relay.url = url.into();
            if let Some(text) = self.draft.follow(&self.field, url) {
                self.field = text;
            }
        }

        fn reply(&mut self, read: u64, url: &str, copy: &str) -> ReadEnd {
            let end = self.request.read_ended(read, true, false);
            if end == ReadEnd::Show {
                self.owner = self.request.owner();
                self.show(url, copy);
            }
            end
        }

        fn tap(&mut self) -> bool {
            self.request.begin(self.owner, &self.relay, &self.field)
        }

        fn refused_tap(&mut self) {
            assert!(self.tap());
            self.request.answered(Err("remote error: [WRONG_RELAY] x".into()));
        }

        fn error(&self) -> bool {
            self.request.error(&self.relay.url).is_some()
        }

        /// Saved address, text in the field, state, and whether the switch can be tapped.
        fn shown(&self) -> (&str, &str, Option<AccountCopy>, bool) {
            let enabled = self.relay.account_copy_switch(&self.field).is_some_and(|s| s.enabled);
            (&self.relay.url, &self.field, self.relay.account_copy, enabled)
        }
    }

    #[test]
    fn account_copy_reads_after_a_tap_in_reverse_order_leave_the_newer_state() {
        for late in ["off", ""] {
            let mut s = RelayScreen::open("off");
            assert!(s.tap());
            s.request.answered(Ok(()));
            let (tap_read, timer_read) = (s.request.start_read(), s.request.start_read());
            assert_eq!(s.reply(timer_read, A, "on"), ReadEnd::Show);
            assert_eq!(s.reply(tap_read, A, late), ReadEnd::Stop);
            assert_eq!(s.shown(), (A, A, Some(AccountCopy::On), true));
            assert!(s.relay.account_copy_polls());
        }
    }

    #[test]
    fn account_copy_replies_in_any_order_leave_the_newest_whole_reply() {
        for order in [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]] {
            let mut s = RelayScreen::open("removing");
            let replies = [(A, "off"), (A, "on"), (B, "off")].map(|(url, copy)| (s.request.start_read(), url, copy));
            for i in order {
                let (read, url, copy) = replies[i];
                assert_ne!(s.reply(read, url, copy), ReadEnd::Again, "no loop: {order:?}");
            }
            assert_eq!(s.shown(), (B, B, Some(AccountCopy::Off), true), "{order:?}");
        }
    }

    #[test]
    fn account_copy_follows_a_new_saved_address_and_drops_the_error_of_the_old_one() {
        let mut s = RelayScreen::open("off");
        s.refused_tap();
        let read = s.request.start_read();
        s.reply(read, A, "off");
        s.request.finish();
        assert!(s.error(), "a read does not take the text away");
        let timer = s.request.start_read();
        s.reply(timer, B, "on");
        assert_eq!((s.shown(), s.error()), ((B, B, Some(AccountCopy::On), true), false));
    }

    #[test]
    fn account_copy_is_locked_while_the_address_is_edited() {
        let mut s = RelayScreen::open("off");
        s.field = "https://draft.example".into();
        let read = s.request.start_read();
        s.reply(read, B, "on");
        assert_eq!(s.shown(), (B, "https://draft.example", Some(AccountCopy::On), false));
        assert!(!s.tap());
        s.field = format!(" {B} ");
        assert!(s.tap(), "the text equals the saved address again");
    }

    #[test]
    fn account_copy_address_field_follows_the_form_that_the_engine_saved() {
        let mut draft = RelayAddressDraft::default();
        draft.saved("https://b.example/", "https://b.example/");
        assert_eq!(draft.follow("https://b.example/", B).as_deref(), Some(B));
        draft.saved("typed since", A);
        assert_eq!(draft.follow("typed since", A), None);
    }

    #[test]
    fn account_copy_error_does_not_show_for_another_relay_or_owner() {
        let mut s = RelayScreen::open("off");
        s.refused_tap();
        let read = s.request.start_read();
        s.reply(read, B, "off");
        assert!(!s.error(), "the read after the tap reports another relay");

        let mut s = RelayScreen::open("off");
        s.refused_tap();
        s.request.finish();
        assert!(s.error());
        s.request.owner_changed();
        assert!(!s.error(), "another account at the same address");

        let mut s = RelayScreen::open("off");
        assert!(s.tap());
        s.request.owner_changed();
        s.request.answered(Err("x".into()));
        assert!(!s.error(), "the account changed during the tap");
        s.request.finish();
        let read = s.request.start_read();
        s.reply(read, A, "off");
        s.refused_tap();
        s.request.finish();
        assert!(s.error());
        assert!(s.tap());
        assert!(!s.error(), "a new tap clears it");

        let mut s = RelayScreen::open("off");
        assert!(s.tap());
        s.request.forget_error();
        s.request.answered(Err("x".into()));
        assert!(!s.error(), "a relay was saved during the tap");
    }

    #[test]
    fn account_copy_settings_of_the_old_owner_send_nothing() {
        let mut s = RelayScreen::open("off");
        s.request.owner_changed();
        assert!(!s.tap(), "the first read of the new owner is on its way");
        let failed = s.request.start_read();
        assert_eq!(s.request.read_ended(failed, false, true), ReadEnd::Failed);
        assert!(!s.tap(), "a failed read does not hand the settings over");
        let read = s.request.start_read();
        assert_eq!(s.reply(read, B, "off"), ReadEnd::Show);
        assert_eq!([s.tap(), s.tap()], [true, false]);
    }

    #[test]
    fn account_copy_account_is_replaced_until_every_token_is_gone() {
        let request = AccountCopyRequest::default();
        assert!(!request.replacing_account());
        let (link, start) = (request.replace_account(), request.replace_account());
        assert!(request.replacing_account());
        drop(start);
        assert!(request.replacing_account(), "the link still runs");
        drop(link);
        assert!(!request.replacing_account());
    }

    #[test]
    fn account_copy_draft_is_measured_against_the_address_saved_just_before() {
        let x = "https://draft.example";
        let mut s = RelayScreen::open("off");
        s.field = x.into();
        s.show(B, "on");
        s.field = A.into();
        s.show(B, "on");
        assert_eq!(s.shown(), (B, A, Some(AccountCopy::On), false), "A is a draft now");

        let mut s = RelayScreen::open("off");
        s.field = x.into();
        s.show(B, "on");
        s.field = B.into();
        s.show("https://c.example", "on");
        assert_eq!(s.field, "https://c.example", "B was the saved address, so it is no draft");
    }

    #[test]
    fn account_copy_locks_the_switch_when_the_saved_address_disappears_during_removing() {
        let mut s = RelayScreen::open("removing");
        let read = s.request.start_read();
        s.reply(read, "", "removing");
        assert_eq!(s.shown(), ("", "", Some(AccountCopy::Removing), false));
        assert!(s.relay.account_copy_polls());
        assert!(!s.tap());
    }

    #[test]
    fn account_copy_every_change_drops_an_earlier_read_and_asks_for_one_more() {
        let changes: [fn(&mut RelayScreen); 3] =
            [|s| assert!(s.tap()), |s| s.request.answered(Ok(())), |s| s.request.owner_changed()];
        let mut s = RelayScreen::open("off");
        for change in changes {
            let (first, second) = (s.request.start_read(), s.request.start_read());
            change(&mut s);
            assert_eq!(s.reply(first, B, "on"), ReadEnd::Again);
            let next = s.request.start_read();
            assert_eq!(s.reply(second, B, "on"), ReadEnd::Stop, "one new read is enough");
            assert_eq!(s.request.read_ended(second, true, true), ReadEnd::Again, "the screen still loads");
            assert_eq!(s.request.read_ended(second, false, false), ReadEnd::Stop, "a failed old read is old too");
            assert_eq!(s.reply(next, A, "off"), ReadEnd::Show);
        }
    }

    #[test]
    fn account_copy_save_shows_its_whole_reply_or_asks_for_a_read() {
        let mut s = RelayScreen::open("off");
        let before = s.request.start_read();
        let save = s.request.start_save();
        let during = s.request.start_read();
        assert_eq!(s.reply(before, A, "on"), ReadEnd::Stop, "the save is on its way");
        assert_eq!(s.request.save_ended(save, true), ReadEnd::Show);
        assert_eq!(s.reply(during, A, "on"), ReadEnd::Again);

        let save = s.request.start_save();
        assert_eq!(s.request.save_ended(save, false), ReadEnd::Again);

        let save = s.request.start_save();
        assert!(s.tap());
        assert_eq!(s.request.save_ended(save, true), ReadEnd::Again, "a tap overtook the save");
        assert_eq!(s.shown(), (A, A, Some(AccountCopy::Off), true));
    }

    #[test]
    fn account_copy_failed_read_changes_nothing_and_keeps_the_poll_alive() {
        let mut s = RelayScreen::open("removing");
        let (older, failed) = (s.request.start_read(), s.request.start_read());
        assert_eq!(s.request.read_ended(failed, false, false), ReadEnd::Failed);
        assert_eq!(s.shown(), (A, A, Some(AccountCopy::Removing), true));
        assert!(s.relay.account_copy_polls());
        assert_eq!(s.reply(older, A, "off"), ReadEnd::Show, "a failure does not make another read old");
        let next = s.request.start_read();
        assert_eq!(s.reply(next, A, "on"), ReadEnd::Show);
    }

    #[test]
    fn account_copy_failure_names_each_code() {
        let general = "That did not work. Try again.";
        for (err, want) in [
            ("remote error: [NO_TOKEN] x", "Add the relay token first."),
            ("remote error: [INSECURE_URL] x", "Use a secure (https) address for this relay."),
            ("remote error: [RELAY_UNREACHABLE] x", "The relay did not answer. Try again."),
            ("remote error: [RELAY_TOO_OLD] x", "Update the relay first."),
            ("remote error: [WRONG_RELAY] x", "This is not the relay you set up. Check the address."),
            ("remote error: [OTHER_ACCOUNT] x", "This relay already keeps another account."),
            ("remote error: [LOCKED] x", "Unlock PearTube, or link this device again if it was removed."),
            ("LOCKED: the vault is closed", "Unlock PearTube, or link this device again if it was removed."),
            ("remote error: [SOMETHING_NEW] x", general),
            ("remote error: BLOCKED", general),
        ] {
            let mut request = AccountCopyRequest::default();
            assert!(request.begin(request.owner(), &relay_with(json!("off")), A));
            request.answered(Err(err.into()));
            assert_eq!(request.error(A), Some(want), "{err}");
        }
    }

    #[test]
    fn account_copy_double_tap_sends_one_request_until_the_read_after_it_ends() {
        let mut s = RelayScreen::open("off");
        assert_eq!([s.tap(), s.tap()], [true, false]);
        s.request.answered(Ok(()));
        assert!(!s.tap() && s.request.running(), "the read after the tap still runs");
        s.request.finish();
        assert!(s.tap());
    }

    #[test]
    fn account_copy_posts_the_choice() {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind loopback");
        let addr = listener.local_addr().expect("local addr");
        let server = std::thread::spawn(move || {
            [r#"{"accountCopy":"removing"}"#, r#"{"accountCopy":"on"}"#].map(|body| {
                let (mut stream, _) = listener.accept().expect("accept");
                let mut raw = Vec::new();
                let mut buf = [0u8; 1024];
                while !raw.ends_with(b"}") {
                    let n = stream.read(&mut buf).expect("read request");
                    assert!(n > 0, "request ended early");
                    raw.extend_from_slice(&buf[..n]);
                }
                write!(stream, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len()).expect("reply");
                String::from_utf8(raw).expect("utf-8 request")
            })
        });

        let client = ApiClient::new(format!("http://{addr}"));
        assert_eq!(client.external_account_copy(false), Ok(()));
        assert_eq!(client.external_account_copy(true), Ok(()));

        let seen = server.join().expect("server");
        assert!(seen[0].starts_with("POST /v1/external/account-copy "));
        assert!(seen[0].ends_with(r#"{"enabled":false}"#));
        assert!(seen[1].ends_with(r#"{"enabled":true}"#));
    }
}
