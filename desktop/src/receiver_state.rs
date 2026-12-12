//! Pure state machine, 10-foot D-pad navigation math, Play Cascade / Save
//! helpers, Cast isolation rules, watch-history persistence, and music audio
//! state for `PearTubeReceiver`.

#![forbid(unsafe_code)]

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use futures_channel::mpsc::{UnboundedReceiver, unbounded};
use gpui_kit::{ImageFormat, SharedString};
use peartube::catalog::{AlbumTile, TrackRow, track_name, track_no};
use peartube::external_api::{
    CatalogTitleDetail, ExternalCandidate, ExternalConfig, ExternalSaveRequest, ExternalSearchResult,
    PlayTargetMeta,
};
use peartube::playback::CODECS;
use peartube::settings::Settings;
use peartube::soundfont;
use peartube::state_file::load_json_state;
use peartube::worker::Entry;
use player::{AppleBackend, AudioOutputMode, Event, Player, PlayerOptions, State};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const KEEP_SECRET: &str = "__KEEP__";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TvTab {
    #[default]
    Home,
    Library,
    Discover,
    Search,
    Providers,
    Account,
}

impl TvTab {
    pub const ALL: [TvTab; 6] = [
        TvTab::Home,
        TvTab::Library,
        TvTab::Discover,
        TvTab::Search,
        TvTab::Providers,
        TvTab::Account,
    ];

    pub fn index(self) -> usize {
        match self {
            TvTab::Home => 0,
            TvTab::Library => 1,
            TvTab::Discover => 2,
            TvTab::Search => 3,
            TvTab::Providers => 4,
            TvTab::Account => 5,
        }
    }

    pub fn from_index(idx: usize) -> Option<TvTab> {
        Self::ALL.get(idx).copied()
    }

    pub fn label(self) -> &'static str {
        match self {
            TvTab::Home => "Home",
            TvTab::Library => "Library",
            TvTab::Discover => "Discover",
            TvTab::Search => "Search",
            TvTab::Providers => "Providers",
            TvTab::Account => "Account",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LibraryFilter {
    #[default]
    All,
    Movies,
    Series,
    Clips,
    Music,
}

impl LibraryFilter {
    pub const ALL: [LibraryFilter; 5] = [
        LibraryFilter::All,
        LibraryFilter::Movies,
        LibraryFilter::Series,
        LibraryFilter::Clips,
        LibraryFilter::Music,
    ];

    pub fn label(self) -> &'static str {
        match self {
            LibraryFilter::All => "All",
            LibraryFilter::Movies => "Movies",
            LibraryFilter::Series => "Series",
            LibraryFilter::Clips => "Clips",
            LibraryFilter::Music => "Music",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum PlaybackOrigin {
    #[default]
    None,
    Cast,
    LocalOrExternal,
}

/// `receiver_report_state` MUST only fire for remote Cast sessions, never for
/// local PearTube or external MediaStorm playback.
pub fn should_report_cast_state(origin: PlaybackOrigin) -> bool {
    origin == PlaybackOrigin::Cast
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum TvFocusZone {
    #[default]
    TopBar,
    SubBar,
    Content,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DpadDir {
    Left,
    Right,
    Up,
    Down,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DpadNavState {
    pub zone: TvFocusZone,
    pub top_idx: usize,
    pub sub_idx: usize,
    pub content_idx: usize,
}

impl DpadNavState {
    /// Index `0..=5` = `TvTab::ALL`, index `6` = always-visible Cast Ready/Active pill.
    pub const CAST_PILL_IDX: usize = 6;

    pub fn clamp(&mut self, sub_len: usize, content_len: usize) {
        self.top_idx = self.top_idx.min(Self::CAST_PILL_IDX);
        if sub_len > 0 {
            self.sub_idx = self.sub_idx.min(sub_len - 1);
        } else {
            self.sub_idx = 0;
        }
        if content_len > 0 {
            self.content_idx = self.content_idx.min(content_len - 1);
        } else {
            self.content_idx = 0;
        }
        if self.zone == TvFocusZone::SubBar && sub_len == 0 {
            self.zone = if content_len > 0 { TvFocusZone::Content } else { TvFocusZone::TopBar };
        }
        if self.zone == TvFocusZone::Content && content_len == 0 {
            self.zone = if sub_len > 0 { TvFocusZone::SubBar } else { TvFocusZone::TopBar };
        }
    }

    pub fn step(&mut self, dir: DpadDir, sub_len: usize, content_len: usize, cols: usize) {
        self.clamp(sub_len, content_len);
        let cols = cols.max(1);
        match self.zone {
            TvFocusZone::TopBar => match dir {
                DpadDir::Left => self.top_idx = self.top_idx.saturating_sub(1),
                DpadDir::Right => self.top_idx = (self.top_idx + 1).min(Self::CAST_PILL_IDX),
                DpadDir::Up => {}
                DpadDir::Down => {
                    if sub_len > 0 {
                        self.zone = TvFocusZone::SubBar;
                    } else if content_len > 0 {
                        self.zone = TvFocusZone::Content;
                    }
                }
            },
            TvFocusZone::SubBar => match dir {
                DpadDir::Left => self.sub_idx = self.sub_idx.saturating_sub(1),
                DpadDir::Right if sub_len > 0 => self.sub_idx = (self.sub_idx + 1).min(sub_len - 1),
                DpadDir::Right => {}
                DpadDir::Up => self.zone = TvFocusZone::TopBar,
                DpadDir::Down if content_len > 0 => self.zone = TvFocusZone::Content,
                DpadDir::Down => {}
            },
            TvFocusZone::Content => match dir {
                DpadDir::Left => self.content_idx = self.content_idx.saturating_sub(1),
                DpadDir::Right if content_len > 0 => {
                    self.content_idx = (self.content_idx + 1).min(content_len - 1);
                }
                DpadDir::Right => {}
                DpadDir::Up => {
                    if self.content_idx >= cols {
                        self.content_idx -= cols;
                    } else if sub_len > 0 {
                        self.zone = TvFocusZone::SubBar;
                    } else {
                        self.zone = TvFocusZone::TopBar;
                    }
                }
                DpadDir::Down if content_len > 0 => {
                    self.content_idx = (self.content_idx + cols).min(content_len - 1);
                }
                DpadDir::Down => {}
            },
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TvSaveTarget {
    Local,
    HomeRelay,
}

impl TvSaveTarget {
    pub fn as_api_str(self) -> &'static str {
        match self {
            TvSaveTarget::Local => "local",
            TvSaveTarget::HomeRelay => "relay",
        }
    }
}

pub fn choose_save_target(home_relay_configured: bool) -> TvSaveTarget {
    if home_relay_configured {
        TvSaveTarget::HomeRelay
    } else {
        TvSaveTarget::Local
    }
}

pub fn editable_config(config: Option<&ExternalConfig>, loading: bool, busy: bool) -> Option<&ExternalConfig> {
    config.filter(|_| !loading && !busy)
}

pub fn build_save_request(
    token: Option<String>,
    candidate_id: Option<String>,
    media_id: &str,
    title: &str,
    year: Option<u32>,
    home_relay_configured: bool,
) -> ExternalSaveRequest {
    let target = choose_save_target(home_relay_configured);
    ExternalSaveRequest {
        token: token.filter(|t| !t.trim().is_empty()),
        stream_token: None,
        candidate_id: candidate_id.filter(|c| !c.trim().is_empty()),
        id: (!media_id.trim().is_empty()).then(|| media_id.trim().to_string()),
        title: (!title.trim().is_empty()).then(|| title.trim().to_string()),
        year,
        season: None,
        episode: None,
        target: Some(target.as_api_str().to_string()),
    }
}

/// Returns a canonical PearTube media id (`^[a-z0-9]+:[a-z0-9]+(:s\d{2}e\d{2,3})?$`)
/// when `raw` already conforms (e.g. `imdb:tt0133093`, `imdb:tt0133093:s01e02`, `clip:...`),
/// or `""` otherwise so non-canonical search candidate hashes (e.g. 16-hex `cand.id`)
/// are never sent as `PlayTargetMeta.id` and `save` cleanly derives `clip:<hash>`.
pub fn canonical_media_id(raw: &str) -> String {
    let lower = raw.trim().to_ascii_lowercase();
    let mut parts = lower.split(':');
    let (Some(ns), Some(item)) = (parts.next(), parts.next()) else {
        return String::new();
    };
    let ep = parts.next();
    if parts.next().is_some() {
        return String::new();
    }
    let is_alnum = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if !is_alnum(ns) || !is_alnum(item) {
        return String::new();
    }
    if let Some(tag) = ep {
        let b = tag.as_bytes();
        let valid_ep = (b.len() == 6 || b.len() == 7)
            && b[0] == b's'
            && b[1].is_ascii_digit()
            && b[2].is_ascii_digit()
            && b[3] == b'e'
            && b[4..].iter().all(u8::is_ascii_digit);
        if !valid_ep {
            return String::new();
        }
    }
    lower
}

pub fn should_reopen_after_pair(
    reopen_needed: bool,
    current_channel: &str,
    joined_channel: &str,
    used_mnemonic: bool,
) -> bool {
    if reopen_needed || used_mnemonic {
        return true;
    }
    let cur = current_channel.trim();
    let joined = joined_channel.trim();
    !joined.is_empty() && !cur.eq_ignore_ascii_case(joined)
}

pub fn prepare_post_pair_settings(current: &Settings, joined_channel: &str) -> Settings {
    let mut next = current.clone();
    let ch = joined_channel.trim();
    if !ch.is_empty() {
        next.tracker = ch.to_string();
    } else {
        next.tracker.clear();
    }
    next.mnemonic.clear();
    next.onboarding_completed = true;
    next
}

pub fn has_tv_account(settings: &Settings, has_linked_storage: bool) -> bool {
    settings.has_sources() || settings.is_onboarded() || has_linked_storage
}

pub fn standalone_restart_required_for_settings(
    prev: &Settings,
    next: &Settings,
    p2p_meta_applied_live: bool,
) -> bool {
    let non_live_changed = prev.lan_discovery != next.lan_discovery
        || prev.private_routing != next.private_routing
        || prev.meta_sources != next.meta_sources
        || prev.relay_through != next.relay_through
        || prev.bootstrap != next.bootstrap
        || prev.seed_full_metadata != next.seed_full_metadata;
    let p2p_meta_pending =
        prev.p2p_only_metadata != next.p2p_only_metadata && !p2p_meta_applied_live;
    non_live_changed || p2p_meta_pending
}

pub fn network_apply_notice(
    has_account: bool,
    vault_locked: bool,
    prev: &Settings,
    next: &Settings,
    p2p_meta_applied_live: bool,
) -> &'static str {
    if has_account {
        if vault_locked {
            "Network settings applied — unlock Vault to resume Account Sync."
        } else {
            "Network & storage settings applied."
        }
    } else if standalone_restart_required_for_settings(prev, next, p2p_meta_applied_live) {
        if prev.p2p_only_metadata != next.p2p_only_metadata && p2p_meta_applied_live {
            "Settings saved (cache limit & metadata mode updated); restart PearTube TV to apply routing or LAN changes."
        } else {
            "Settings saved (cache limit updated); restart PearTube TV to apply routing, LAN, or metadata changes."
        }
    } else {
        "Network & storage settings applied."
    }
}

pub fn player_hud_should_show_error(has_save_error: bool, has_error: bool) -> bool {
    has_save_error || has_error
}

pub fn player_hud_should_show(
    playing: bool,
    dragging: bool,
    menu_open: bool,
    hud_timer_active: bool,
    has_save_error: bool,
    has_error: bool,
) -> bool {
    !playing
        || dragging
        || menu_open
        || hud_timer_active
        || player_hud_should_show_error(has_save_error, has_error)
}

pub fn build_home_relay_test_config(url: &str, token: &str) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("enabled".into(), Value::Bool(true));
    let u = url.trim();
    if !u.is_empty() {
        obj.insert("url".into(), Value::String(u.to_string()));
    }
    let t = token.trim();
    if !t.is_empty() {
        obj.insert("apiToken".into(), Value::String(t.to_string()));
    }
    Value::Object(obj)
}

pub fn discover_browse_args(selection: &str) -> (&str, Option<&str>) {
    match selection.trim() {
        "" | "top" => ("top", None),
        "popular" => ("popular", None),
        genre => ("top", Some(genre)),
    }
}

pub fn can_save_candidate(cand: &ExternalCandidate, usenet_bridge_enabled: bool) -> bool {
    if cand.rejected {
        return false;
    }
    if cand.kind.eq_ignore_ascii_case("nzb") {
        return usenet_bridge_enabled;
    }
    true
}

pub fn first_episode_for_season(
    detail: Option<&CatalogTitleDetail>,
    selected_season: u32,
) -> (u32, u32) {
    let first_ep = detail.and_then(|d| {
        d.episodes
            .iter()
            .find(|e| e.season == selected_season)
            .or_else(|| d.episodes.first())
    });
    first_ep
        .map(|ep| (ep.season, ep.episode))
        .unwrap_or((selected_season.max(1), 1))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchContentSlot {
    Local(usize),
    Catalog(usize),
    Global(usize),
    External(usize),
}

pub fn search_content_len(
    local_len: usize,
    cat_len: usize,
    glob_len: usize,
    ext_len: usize,
) -> usize {
    local_len + cat_len + glob_len + ext_len
}

pub fn resolve_search_content_slot(
    idx: usize,
    local_len: usize,
    cat_len: usize,
    glob_len: usize,
    ext_len: usize,
) -> Option<SearchContentSlot> {
    if idx < local_len {
        return Some(SearchContentSlot::Local(idx));
    }
    let idx = idx - local_len;
    if idx < cat_len {
        return Some(SearchContentSlot::Catalog(idx));
    }
    let idx = idx - cat_len;
    if idx < glob_len {
        return Some(SearchContentSlot::Global(idx));
    }
    let idx = idx - glob_len;
    if idx < ext_len {
        return Some(SearchContentSlot::External(idx));
    }
    None
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourcesOverlayAction {
    LibPlay(usize),
    GlobPlay(usize),
    CandPlay(usize),
    CandSave(usize),
}

pub fn build_sources_overlay_actions(
    res: &ExternalSearchResult,
    usenet_bridge_enabled: bool,
) -> Vec<SourcesOverlayAction> {
    let mut actions = Vec::new();
    for i in 0..res.peartube.library.len() {
        actions.push(SourcesOverlayAction::LibPlay(i));
    }
    for i in 0..res.peartube.global.len() {
        actions.push(SourcesOverlayAction::GlobPlay(i));
    }
    for (i, cand) in res.candidates.iter().take(40).enumerate() {
        actions.push(SourcesOverlayAction::CandPlay(i));
        if can_save_candidate(cand, usenet_bridge_enabled) {
            actions.push(SourcesOverlayAction::CandSave(i));
        }
    }
    actions
}

pub fn step_overlay_index(cur: usize, dir: DpadDir, len: usize) -> usize {
    if len == 0 {
        return 0;
    }
    let clamped = cur.min(len - 1);
    match dir {
        DpadDir::Left | DpadDir::Up => clamped.saturating_sub(1),
        DpadDir::Right | DpadDir::Down => (clamped + 1).min(len - 1),
    }
}

pub const PROVIDERS_CONTENT_LEN: usize = 9;
pub const ACCOUNT_CONTENT_LEN: usize = 10;

#[derive(Clone, Debug)]
pub struct TvSourcesPickerState {
    pub meta: PlayTargetMeta,
    pub loading: bool,
    pub resolving_id: Option<String>,
    pub requests: peartube::external_api::PickerRequests,
    pub result: Option<ExternalSearchResult>,
    pub error: Option<SharedString>,
    pub notice: Option<SharedString>,
}

#[derive(Clone, Debug)]
pub struct TvTitleDetailState {
    pub imdb_id: String,
    pub media_type: String,
    pub fallback_title: String,
    pub fallback_year: Option<u32>,
    pub detail: Option<CatalogTitleDetail>,
    pub loading: bool,
    pub error: Option<SharedString>,
    pub selected_season: u32,
}

#[derive(Clone, Debug)]
pub enum TvOverlay {
    CastQr,
    SourcesPicker(Box<TvSourcesPickerState>),
    PairJoin,
    PairApprove,
    VaultPrompt { setup_mode: bool },
    AlbumDetail(String),
    LibrarySeriesDetail(String),
    VideoQueue,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EscapeAction {
    CloseSourcesPicker,
    CloseCastQr,
    ClosePairJoin,
    ClosePairApprove,
    CloseVaultPrompt,
    CloseAlbumDetail,
    CloseLibrarySeriesDetail,
    CloseVideoQueue,
    CloseTitleDetail,
    StopPlayer,
    FocusTopBar,
}

pub fn resolve_escape_action(
    overlay: Option<&TvOverlay>,
    has_player: bool,
    has_title_detail: bool,
    zone: TvFocusZone,
) -> Option<EscapeAction> {
    if let Some(ov) = overlay {
        return Some(match ov {
            TvOverlay::SourcesPicker(_) => EscapeAction::CloseSourcesPicker,
            TvOverlay::CastQr => EscapeAction::CloseCastQr,
            TvOverlay::PairJoin => EscapeAction::ClosePairJoin,
            TvOverlay::PairApprove => EscapeAction::ClosePairApprove,
            TvOverlay::VaultPrompt { .. } => EscapeAction::CloseVaultPrompt,
            TvOverlay::AlbumDetail(_) => EscapeAction::CloseAlbumDetail,
            TvOverlay::LibrarySeriesDetail(_) => EscapeAction::CloseLibrarySeriesDetail,
            TvOverlay::VideoQueue => EscapeAction::CloseVideoQueue,
        });
    }
    if has_player {
        return Some(EscapeAction::StopPlayer);
    }
    if has_title_detail {
        return Some(EscapeAction::CloseTitleDetail);
    }
    if zone != TvFocusZone::TopBar {
        return Some(EscapeAction::FocusTopBar);
    }
    None
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TvWatchProgress {
    pub entry_key: String,
    pub id: String,
    pub position_ms: u64,
    pub duration_ms: u64,
    pub updated_at: u64,
}

pub fn load_watch_history(dir: &std::path::Path, locked: bool) -> HashMap<String, TvWatchProgress> {
    if locked {
        return HashMap::new();
    }
    let path = dir.join("watch-history.json");
    match load_json_state(&path) {
        Ok(Some(map)) => map,
        _ => HashMap::new(),
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn format_bytes(bytes: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * KB;
    const GB: u64 = 1024 * MB;
    if bytes >= GB {
        format!("{:.1} GB", bytes as f64 / GB as f64)
    } else if bytes >= MB {
        format!("{:.1} MB", bytes as f64 / MB as f64)
    } else if bytes >= KB {
        format!("{:.0} KB", bytes as f64 / KB as f64)
    } else {
        format!("{bytes} B")
    }
}

pub fn detect_image_format(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(ImageFormat::Png);
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some(ImageFormat::Jpeg);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some(ImageFormat::Gif);
    }
    None
}

pub fn imdb_from_entry(entry: &Entry) -> Option<String> {
    let raw = entry.id.trim();
    let rest = raw.strip_prefix("imdb:").or_else(|| raw.strip_prefix("IMDB:"))?;
    let tt = rest.split(':').next()?.trim().to_ascii_lowercase();
    if tt.starts_with("tt") && tt.len() >= 4 && tt[2..].bytes().all(|b| b.is_ascii_digit()) {
        Some(tt)
    } else {
        None
    }
}

pub fn entry_target_meta(entry: &Entry) -> PlayTargetMeta {
    PlayTargetMeta {
        id: entry.id.clone(),
        title: if entry.base_title.is_empty() {
            entry.title.clone()
        } else {
            entry.base_title.clone()
        },
        year: entry.year.as_deref().and_then(|y| y.parse::<u32>().ok()),
        season: entry.season,
        episode: entry.episode,
    }
}

pub fn seasons_for_episodes(episodes: &[peartube::external_api::CatalogEpisode]) -> Vec<u32> {
    episodes
        .iter()
        .map(|e| e.season)
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

pub fn matches_query_words(haystack: &str, query: &str) -> bool {
    let lower = haystack.to_ascii_lowercase();
    let words: Vec<_> = query
        .split_whitespace()
        .map(str::to_ascii_lowercase)
        .filter(|w| !w.is_empty())
        .collect();
    !words.is_empty() && words.iter().all(|w| lower.contains(w.as_str()))
}

#[derive(Clone, Debug)]
pub struct TvTrackItem {
    pub entry: Entry,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub track_no: String,
}

impl TvTrackItem {
    pub fn from_album(album: &AlbumTile) -> Vec<TvTrackItem> {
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
                TvTrackItem {
                    entry: item.entry.clone(),
                    title: track_name(&item.entry),
                    artist,
                    album: album.album.clone(),
                    track_no: track_no(&item.entry),
                }
            })
            .collect()
    }

    pub fn from_track_row(row: &TrackRow) -> TvTrackItem {
        TvTrackItem {
            entry: row.entry.clone(),
            title: row.track_name.clone(),
            artist: row.artist.clone(),
            album: row.album_title.clone(),
            track_no: row.track_no.clone(),
        }
    }
}

#[derive(Default)]
pub struct TvMusicPlayer {
    pub queue: Vec<TvTrackItem>,
    pub index: usize,
    pub player: Option<Arc<Player>>,
    pub state: State,
    pub paused_for_video: bool,
    /// Bumped whenever a new queue is opened or the index advances; stale player End events are
    /// ignored when the generation no longer matches.
    pub generation: u32,
}

impl Drop for TvMusicPlayer {
    fn drop(&mut self) {
        self.stop();
    }
}

impl TvMusicPlayer {
    pub fn current(&self) -> Option<&TvTrackItem> {
        self.queue.get(self.index)
    }

    pub fn open_queue(&mut self, queue: Vec<TvTrackItem>, start_idx: usize) -> Option<UnboundedReceiver<Event>> {
        if queue.is_empty() {
            return None;
        }
        self.close_audio();
        self.queue = queue;
        self.index = start_idx.min(self.queue.len() - 1);
        self.paused_for_video = false;
        self.generation = self.generation.wrapping_add(1);
        self.open_current()
    }

    pub fn open_current(&mut self) -> Option<UnboundedReceiver<Event>> {
        let track = self.queue.get(self.index)?.clone();
        self.close_audio();
        let (tx, rx) = unbounded::<Event>();
        let options = PlayerOptions {
            soundfont: soundfont::path(),
            audio_mode: AudioOutputMode::Auto,
            steep_dsd_filter: true,
            ..PlayerOptions::default()
        };
        let backend = AppleBackend::new();
        let player = Player::open(&track.entry.stream_url, backend, CODECS.clone(), options, move |event| {
            let _ = tx.unbounded_send(event);
        });
        self.player = Some(Arc::new(player));
        Some(rx)
    }

    pub fn toggle_play(&mut self) {
        self.paused_for_video = false;
        if let Some(p) = &self.player {
            if p.state().playing {
                p.pause();
            } else {
                p.play();
            }
        }
    }

    pub fn pause_for_video(&mut self) {
        // Ended can already be queued when the decoder reports playing=false.
        self.paused_for_video = true;
        if let Some(p) = &self.player
            && p.state().playing
        {
            p.pause();
        }
    }

    pub fn accepts_ended(&self, generation: u32) -> bool {
        self.generation == generation && !self.paused_for_video
    }

    pub fn advance(&mut self, delta: isize) -> Option<UnboundedReceiver<Event>> {
        if self.queue.is_empty() {
            return None;
        }
        let next = self.index as isize + delta;
        if next < 0 || next >= self.queue.len() as isize {
            return None;
        }
        self.index = next as usize;
        self.paused_for_video = false;
        self.generation = self.generation.wrapping_add(1);
        self.open_current()
    }

    pub fn poll_state(&mut self) {
        if let Some(p) = &self.player {
            self.state = p.state();
        }
    }

    pub fn close_audio(&mut self) {
        if let Some(old) = self.player.take() {
            std::thread::spawn(move || {
                drop(old);
                peartube::worker::release_unused_memory();
            });
        }
        self.state = State::default();
    }

    pub fn stop(&mut self) {
        self.close_audio();
        self.queue.clear();
        self.index = 0;
        self.paused_for_video = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn locked_receiver_restart_hides_history_and_keeps_recovery_bytes() {
        let dir = std::env::temp_dir().join(format!("receiver-history-{}-{}", std::process::id(), now_epoch_ms()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("watch-history.json");
        let data = br#"{"episode":{"entryKey":"episode","id":"v","positionMs":80,"durationMs":100,"updatedAt":4}}"#;
        std::fs::write(&path, data).unwrap();
        assert_eq!(load_watch_history(&dir, false)["episode"].position_ms, 80);
        assert!(load_watch_history(&dir, true).is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), data);
        std::fs::write(&path, b"interrupted").unwrap();
        assert!(load_watch_history(&dir, true).is_empty());
        assert_eq!(std::fs::read(&path).unwrap(), b"interrupted");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn video_claims_music_even_if_decoder_has_already_stopped() {
        let mut music = TvMusicPlayer::default();
        let generation = music.generation;
        assert!(music.accepts_ended(generation));
        music.pause_for_video();
        assert!(!music.accepts_ended(generation));
        music.toggle_play();
        assert!(music.accepts_ended(generation));
        assert!(!music.accepts_ended(generation.wrapping_sub(1)));
    }

    #[test]
    fn provider_replacements_require_an_idle_loaded_snapshot() {
        let cfg: ExternalConfig = serde_json::from_value(serde_json::json!({
            "debrid": [{"id":"a"}], "indexers": [{"id":"b"}], "usenet": {"servers":[{"id":"c"}]}
        })).unwrap();
        let ready = editable_config(Some(&cfg), false, false).unwrap();
        assert_eq!(ready.debrid[0].id, "a");
        assert_eq!(ready.indexers[0].id, "b");
        assert_eq!(ready.usenet.servers[0].id, "c");
        assert!(editable_config(None, true, false).is_none());
        assert!(editable_config(None, false, false).is_none());
        assert!(editable_config(Some(&cfg), true, false).is_none());
        assert!(editable_config(Some(&cfg), false, true).is_none());
    }
    use peartube::worker::ReceiverInfo;
    use serde_json::json;

    #[test]
    fn receiver_info_deserializes_with_and_without_api_url() {
        let full = json!({
            "deviceId": "dev-1",
            "name": "Living Room TV",
            "publicKey": "abcd",
            "host": "192.168.1.50",
            "port": 8176,
            "pairCode": "123456",
            "pairingUri": "peartube://cast/abcd",
            "authRequired": false,
            "apiUrl": "http://127.0.0.1:49200"
        });
        let parsed: ReceiverInfo = serde_json::from_value(full).expect("parse ReceiverInfo with apiUrl");
        assert_eq!(parsed.device_id, "dev-1");
        assert_eq!(parsed.api_url.as_deref(), Some("http://127.0.0.1:49200"));
        assert!(!parsed.auth_required);

        let minimal = json!({
            "deviceId": "dev-2",
            "name": "Bedroom TV",
            "authRequired": true
        });
        let parsed_min: ReceiverInfo = serde_json::from_value(minimal).expect("parse ReceiverInfo without apiUrl");
        assert_eq!(parsed_min.api_url, None);
        assert!(parsed_min.auth_required);
    }

    #[test]
    fn cast_reporting_isolated_to_cast_origin() {
        assert!(!should_report_cast_state(PlaybackOrigin::None));
        assert!(!should_report_cast_state(PlaybackOrigin::LocalOrExternal));
        assert!(should_report_cast_state(PlaybackOrigin::Cast));
    }

    #[test]
    fn save_target_prefers_home_relay_when_configured() {
        assert_eq!(choose_save_target(false), TvSaveTarget::Local);
        assert_eq!(choose_save_target(true), TvSaveTarget::HomeRelay);

        let relay_req = build_save_request(
            Some("tok123".into()),
            None,
            "imdb:tt0133093",
            "The Matrix",
            Some(1999),
            true,
        );
        assert_eq!(relay_req.target.as_deref(), Some("relay"));
        assert_eq!(relay_req.token.as_deref(), Some("tok123"));

        let local_req = build_save_request(
            None,
            Some("cand-9".into()),
            "imdb:tt0133093",
            "The Matrix",
            Some(1999),
            false,
        );
        assert_eq!(local_req.target.as_deref(), Some("local"));
        assert_eq!(local_req.candidate_id.as_deref(), Some("cand-9"));
    }

    #[test]
    fn dpad_navigation_moves_within_bounds_and_switches_zones() {
        let mut nav = DpadNavState::default();
        nav.step(DpadDir::Left, 3, 8, 4);
        assert_eq!(nav.top_idx, 0);
        for _ in 0..10 {
            nav.step(DpadDir::Right, 3, 8, 4);
        }
        assert_eq!(nav.top_idx, DpadNavState::CAST_PILL_IDX);

        nav.step(DpadDir::Down, 3, 8, 4);
        assert_eq!(nav.zone, TvFocusZone::SubBar);
        nav.step(DpadDir::Right, 3, 8, 4);
        assert_eq!(nav.sub_idx, 1);

        nav.step(DpadDir::Down, 3, 8, 4);
        assert_eq!(nav.zone, TvFocusZone::Content);
        assert_eq!(nav.content_idx, 0);

        nav.step(DpadDir::Down, 3, 8, 4);
        assert_eq!(nav.content_idx, 4);
        nav.step(DpadDir::Down, 3, 8, 4);
        assert_eq!(nav.content_idx, 7);
        nav.step(DpadDir::Up, 3, 8, 4);
        assert_eq!(nav.content_idx, 3);
        nav.step(DpadDir::Up, 3, 8, 4);
        assert_eq!(nav.zone, TvFocusZone::SubBar);
        nav.step(DpadDir::Up, 3, 8, 4);
        assert_eq!(nav.zone, TvFocusZone::TopBar);
    }

    #[test]
    fn escape_stack_pops_overlays_before_detail_and_player() {
        assert_eq!(
            resolve_escape_action(Some(&TvOverlay::CastQr), true, true, TvFocusZone::Content),
            Some(EscapeAction::CloseCastQr)
        );
        assert_eq!(
            resolve_escape_action(None, true, true, TvFocusZone::Content),
            Some(EscapeAction::StopPlayer)
        );
        assert_eq!(
            resolve_escape_action(None, false, true, TvFocusZone::Content),
            Some(EscapeAction::CloseTitleDetail)
        );
        assert_eq!(
            resolve_escape_action(None, false, false, TvFocusZone::Content),
            Some(EscapeAction::FocusTopBar)
        );
        assert_eq!(
            resolve_escape_action(None, false, false, TvFocusZone::TopBar),
            None
        );
    }

    #[test]
    fn post_pair_reopen_decides_when_channel_changes() {
        assert!(!should_reopen_after_pair(false, "aaaa", "AAAA", false));
        assert!(should_reopen_after_pair(false, "aaaa", "bbbb", false));
        assert!(should_reopen_after_pair(true, "aaaa", "aaaa", false));
        assert!(should_reopen_after_pair(false, "", "", true));

        let cur = Settings {
            mnemonic: "word1 word2".into(),
            tracker: "oldtracker".into(),
            ..Settings::default()
        };
        let next = prepare_post_pair_settings(&cur, "deadbeef");
        assert_eq!(next.tracker, "deadbeef");
        assert!(next.mnemonic.is_empty());
        assert!(next.onboarding_completed);

        let phrase_next = prepare_post_pair_settings(&cur, "");
        assert!(phrase_next.tracker.is_empty());
        assert!(phrase_next.mnemonic.is_empty());
        assert!(phrase_next.onboarding_completed);
    }

    #[test]
    fn home_relay_test_payload_omits_blank_token_never_keep_secret() {
        let blank_tok = build_home_relay_test_config("http://relay.local:8174", "   ");
        assert_eq!(blank_tok.get("url").and_then(Value::as_str), Some("http://relay.local:8174"));
        assert!(blank_tok.get("apiToken").is_none());
        assert_ne!(
            blank_tok.get("apiToken").and_then(Value::as_str),
            Some(KEEP_SECRET)
        );

        let with_tok = build_home_relay_test_config("http://relay.local:8174", "secret-123");
        assert_eq!(with_tok.get("apiToken").and_then(Value::as_str), Some("secret-123"));
    }

    #[test]
    fn can_save_candidate_rejects_nzb_without_bridge_and_accepts_http_candidates() {
        let nzb = ExternalCandidate {
            id: "c1".into(),
            kind: "nzb".into(),
            ..Default::default()
        };
        assert!(!can_save_candidate(&nzb, false));
        assert!(can_save_candidate(&nzb, true));

        let magnet = ExternalCandidate {
            id: "c2".into(),
            kind: "magnet".into(),
            ..Default::default()
        };
        assert!(can_save_candidate(&magnet, false));

        let direct = ExternalCandidate {
            id: "c3".into(),
            kind: "direct".into(),
            ..Default::default()
        };
        assert!(can_save_candidate(&direct, false));

        let rejected = ExternalCandidate {
            id: "c4".into(),
            kind: "direct".into(),
            rejected: true,
            ..Default::default()
        };
        assert!(!can_save_candidate(&rejected, true));
    }

    #[test]
    fn phrase_link_restart_keeps_canonical_account_state() {
        let phrase_settings = prepare_post_pair_settings(&Settings::default(), "");
        assert!(has_tv_account(&phrase_settings, true));
        assert!(!has_tv_account(&phrase_settings, false));
        assert!(peartube::worker::node_storage_dir().ends_with("node"));
    }

    #[test]
    fn first_episode_for_season_aligns_with_actual_first_episode() {
        use peartube::external_api::CatalogEpisode;

        let detail = CatalogTitleDetail {
            episodes: vec![
                CatalogEpisode { season: 1, episode: 0, title: "Pilot Special".into(), ..Default::default() },
                CatalogEpisode { season: 1, episode: 1, title: "Ep 1".into(), ..Default::default() },
                CatalogEpisode { season: 2, episode: 5, title: "S2 Premiere".into(), ..Default::default() },
            ],
            ..Default::default()
        };
        assert_eq!(first_episode_for_season(Some(&detail), 1), (1, 0));
        assert_eq!(first_episode_for_season(Some(&detail), 2), (2, 5));
        assert_eq!(first_episode_for_season(Some(&detail), 3), (1, 0));
        assert_eq!(first_episode_for_season(None, 2), (2, 1));
    }

    #[test]
    fn discover_browse_args_maps_genres_to_top_plus_genre() {
        assert_eq!(discover_browse_args("top"), ("top", None));
        assert_eq!(discover_browse_args("popular"), ("popular", None));
        assert_eq!(discover_browse_args("Action"), ("top", Some("Action")));
        assert_eq!(discover_browse_args("Sci-Fi"), ("top", Some("Sci-Fi")));
    }

    #[test]
    fn search_dpad_navigation_and_slot_resolution() {
        let total = search_content_len(2, 3, 1, 2);
        assert_eq!(total, 8);
        assert_eq!(resolve_search_content_slot(0, 2, 3, 1, 2), Some(SearchContentSlot::Local(0)));
        assert_eq!(resolve_search_content_slot(2, 2, 3, 1, 2), Some(SearchContentSlot::Catalog(0)));
        assert_eq!(resolve_search_content_slot(5, 2, 3, 1, 2), Some(SearchContentSlot::Global(0)));
        assert_eq!(resolve_search_content_slot(7, 2, 3, 1, 2), Some(SearchContentSlot::External(1)));
        assert_eq!(resolve_search_content_slot(8, 2, 3, 1, 2), None);

        let mut nav = DpadNavState {
            zone: TvFocusZone::SubBar,
            ..Default::default()
        };
        nav.step(DpadDir::Right, 2, total, 1);
        assert_eq!(nav.sub_idx, 1);
        nav.step(DpadDir::Down, 2, total, 1);
        assert_eq!(nav.zone, TvFocusZone::Content);
        assert_eq!(nav.content_idx, 0);
        nav.step(DpadDir::Down, 2, total, 1);
        assert_eq!(nav.content_idx, 1);
        nav.step(DpadDir::Up, 2, total, 1);
        assert_eq!(nav.content_idx, 0);
        nav.step(DpadDir::Up, 2, total, 1);
        assert_eq!(nav.zone, TvFocusZone::SubBar);
    }

    #[test]
    fn overlay_dpad_navigation_steps_across_sources_and_modals() {
        use peartube::external_api::{ExternalGlobalMatch, ExternalLibraryEntry, ExternalPearTubeMatches};

        let res = ExternalSearchResult {
            peartube: ExternalPearTubeMatches {
                library: vec![ExternalLibraryEntry::default()],
                global: vec![ExternalGlobalMatch::default()],
            },
            candidates: vec![
                ExternalCandidate { id: "c1".into(), kind: "magnet".into(), ..Default::default() },
                ExternalCandidate { id: "c2".into(), kind: "nzb".into(), ..Default::default() },
            ],
            ..Default::default()
        };
        let actions = build_sources_overlay_actions(&res, false);
        assert_eq!(
            actions,
            vec![
                SourcesOverlayAction::LibPlay(0),
                SourcesOverlayAction::GlobPlay(0),
                SourcesOverlayAction::CandPlay(0),
                SourcesOverlayAction::CandSave(0),
                SourcesOverlayAction::CandPlay(1),
            ]
        );
        let mut idx = 0usize;
        idx = step_overlay_index(idx, DpadDir::Down, actions.len());
        assert_eq!(idx, 1);
        idx = step_overlay_index(idx, DpadDir::Right, actions.len());
        assert_eq!(idx, 2);
        idx = step_overlay_index(idx, DpadDir::Up, actions.len());
        assert_eq!(idx, 1);
        for _ in 0..10 {
            idx = step_overlay_index(idx, DpadDir::Down, actions.len());
        }
        assert_eq!(idx, actions.len() - 1);
    }

    #[test]
    fn network_apply_notice_reports_restart_when_standalone_changes_non_live_settings() {
        let base = Settings::default();

        let mut priv_next = base.clone();
        priv_next.private_routing = !base.private_routing;
        let msg = network_apply_notice(false, false, &base, &priv_next, false);
        assert!(msg.contains("restart"));
        assert!(!msg.contains("applied"));

        let mut lan_next = base.clone();
        lan_next.lan_discovery = !base.lan_discovery;
        let msg = network_apply_notice(false, false, &base, &lan_next, false);
        assert!(msg.contains("restart"));
        assert!(!msg.contains("applied"));

        let mut meta_next = base.clone();
        meta_next.p2p_only_metadata = !base.p2p_only_metadata;
        let msg = network_apply_notice(false, false, &base, &meta_next, false);
        assert!(msg.contains("restart"));
        assert!(!msg.contains("applied"));

        let mut both_next = base.clone();
        both_next.private_routing = !base.private_routing;
        both_next.p2p_only_metadata = !base.p2p_only_metadata;
        let msg = network_apply_notice(false, false, &base, &both_next, true);
        assert!(msg.contains("restart"));
        assert!(!msg.contains("applied"));

        let mut sources_next = base.clone();
        sources_next.meta_sources.push("a".repeat(64));
        let msg = network_apply_notice(false, false, &base, &sources_next, false);
        assert!(msg.contains("restart"));
        assert!(!msg.contains("applied"));
    }

    #[test]
    fn network_apply_notice_reports_applied_for_live_standalone_and_account_reopen() {
        let base = Settings::default();

        let mut cache_next = base.clone();
        cache_next.cache_max_gb = 4;
        assert_eq!(
            network_apply_notice(false, false, &base, &cache_next, false),
            "Network & storage settings applied."
        );

        let mut meta_live_next = base.clone();
        meta_live_next.p2p_only_metadata = !base.p2p_only_metadata;
        assert_eq!(
            network_apply_notice(false, false, &base, &meta_live_next, true),
            "Network & storage settings applied."
        );

        let mut account_next = base.clone();
        account_next.private_routing = !base.private_routing;
        account_next.lan_discovery = !base.lan_discovery;
        account_next.p2p_only_metadata = !base.p2p_only_metadata;
        assert_eq!(
            network_apply_notice(true, false, &base, &account_next, false),
            "Network & storage settings applied."
        );
        assert_eq!(
            network_apply_notice(true, true, &base, &account_next, false),
            "Network settings applied — unlock Vault to resume Account Sync."
        );
    }

    #[test]
    fn player_hud_visibility_shows_on_app_or_save_error() {
        assert!(!player_hud_should_show_error(false, false));
        assert!(player_hud_should_show_error(true, false));
        assert!(player_hud_should_show_error(false, true));

        assert!(!player_hud_should_show(true, false, false, false, false, false));
        assert!(player_hud_should_show(true, false, false, false, false, true));
        assert!(player_hud_should_show(true, false, false, false, true, false));
        assert!(player_hud_should_show(false, false, false, false, false, false));
    }

    #[test]
    fn canonical_media_id_strips_raw_hashes_and_preserves_canonical_ids() {
        assert_eq!(canonical_media_id("593673fddd3a8662"), "");
        assert_eq!(canonical_media_id(""), "");
        assert_eq!(canonical_media_id("   "), "");
        assert_eq!(canonical_media_id("imdb:tt0133093"), "imdb:tt0133093");
        assert_eq!(canonical_media_id("IMDB:tt0133093:S01E02"), "imdb:tt0133093:s01e02");
        assert_eq!(canonical_media_id("imdb:tt0133093:s01e02"), "imdb:tt0133093:s01e02");
        assert_eq!(canonical_media_id("imdb:tt0133093:s01e100"), "imdb:tt0133093:s01e100");
        assert_eq!(canonical_media_id("clip:abcdef0123456789"), "clip:abcdef0123456789");
        assert_eq!(canonical_media_id("imdb:tt0133093:extra"), "");
        assert_eq!(canonical_media_id("bad id:123"), "");
    }

    #[test]
    fn escape_closes_video_queue_overlay_without_stopping_player() {
        assert_eq!(
            resolve_escape_action(Some(&TvOverlay::VideoQueue), true, false, TvFocusZone::Content),
            Some(EscapeAction::CloseVideoQueue)
        );
        assert_eq!(
            resolve_escape_action(None, true, false, TvFocusZone::Content),
            Some(EscapeAction::StopPlayer)
        );
    }
}
