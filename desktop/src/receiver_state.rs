//! Pure state machine, 10-foot D-pad navigation math, Play Cascade / Save
//! helpers, Cast isolation rules, and watch-history persistence for
//! `PearTubeReceiver`.

#![forbid(unsafe_code)]

use std::collections::{BTreeSet, HashMap};
use std::future::poll_fn;
use std::path::Path;
use std::pin::{Pin, pin};
use std::rc::Rc;
use std::task::Poll;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::future::select;
use gpui_kit::{ImageFormat, SharedString};
use peartube::external_api::{
    CatalogTitleDetail, ExternalCandidate, ExternalSaveRequest, ExternalSearchResult,
    PlayTargetMeta,
};
use peartube::personal_files::{AccountCopy, load_file, normalize_ts_ms, remove_sealed, save_file, unchanged};
use peartube::settings::Settings;
pub use peartube::tv_music::{TvMusicPlayer, TvTrackItem};
use peartube::worker::{AccountMergePlan, AccountState, AccountStorage, Entry, IdentityInfo, VaultStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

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

/// Whether the account of this TV is really here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TvLink {
    /// Never linked.
    Unlinked,
    Linked,
    /// Linked once, but the engine folder with the account is gone.
    Lost,
    /// The account may still be there, but it cannot be read.
    Unreadable,
}

impl TvLink {
    /// The headline and the explanation for a TV whose account is not usable.
    pub fn notice(self) -> Option<(&'static str, &'static str)> {
        match self {
            TvLink::Unlinked | TvLink::Linked => None,
            TvLink::Lost => Some((
                "This TV must be linked again",
                "This TV must be linked again. Its account data is no longer on this Mac.",
            )),
            TvLink::Unreadable => Some((
                "The account data on this Mac can't be read",
                "The account data on this Mac can't be read. PearTube changes nothing until it can be read again.",
            )),
        }
    }

    /// The same, with the other account that is on this Mac (`other_account_note`) if this one cannot be read.
    pub fn notice_with(self, other_account: Option<&'static str>) -> Option<(&'static str, &'static str)> {
        let (headline, detail) = self.notice()?;
        Some((headline, other_account.filter(|_| self == TvLink::Unreadable).unwrap_or(detail)))
    }

    /// Linking writes an account, so it is off while an unreadable one may be there.
    pub fn can_link(self) -> bool {
        self != TvLink::Unreadable
    }
}

/// The identity to show. Without a usable account, whatever the engine reports is not this TV's account.
pub fn shown_identity(link: TvLink, identity: Option<&IdentityInfo>) -> Option<&IdentityInfo> {
    identity.filter(|_| link.notice().is_none())
}

pub fn tv_link(settings: &Settings, storage: AccountStorage) -> TvLink {
    match storage {
        AccountStorage::Present => TvLink::Linked,
        AccountStorage::Unreadable => TvLink::Unreadable,
        AccountStorage::Absent if settings.onboarding_completed => TvLink::Lost,
        AccountStorage::Absent => TvLink::Unlinked,
    }
}

/// How the receiver starts its engine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StartMode {
    /// In the account folder.
    Account,
    /// In the receiver's own folder: a TV that was never linked and follows nothing.
    Standalone,
    /// Without an account and without writing one.
    Guest,
    /// Not at all.
    Blocked,
}

pub fn start_mode(settings: &Settings, link: TvLink) -> StartMode {
    match link {
        TvLink::Linked => StartMode::Account,
        TvLink::Unlinked if settings.has_sources() => StartMode::Account,
        TvLink::Unlinked => StartMode::Standalone,
        TvLink::Lost => StartMode::Guest,
        TvLink::Unreadable => StartMode::Blocked,
    }
}

/// The settings of a guest start, without the old channel: the engine writes a new identity as soon as it opens a
/// channel, and the TV would look linked again.
pub fn guest_settings(settings: &Settings) -> Settings {
    let mut guest = settings.clone();
    guest.tracker.clear();
    guest.mnemonic.clear();
    guest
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
    pub saving_id: Option<String>,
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

pub fn load_watch_history(dir: &Path) -> HashMap<String, TvWatchProgress> {
    let mut history: HashMap<String, TvWatchProgress> = load_file(&dir.join("watch-history.json")).unwrap_or_default();
    // Older versions wrote seconds.
    history.values_mut().for_each(|w| w.updated_at = normalize_ts_ms(w.updated_at));
    history
}

/// Takes out the rows that the merge plan removes. `sent` is the history that the plan was made for.
pub fn remove_watched(history: &mut HashMap<String, TvWatchProgress>, removed: &[String], sent: &Value) -> bool {
    let before = history.len();
    history.retain(|_, w| !removed.contains(&w.entry_key) || !unchanged(sent, &w.entry_key, w.updated_at));
    history.len() != before
}

/// The history row of a film that plays now. One that is not in the library has its id as the key: the account refuses
/// an empty key, and `ext:` keys hold the token of one stream.
pub fn watch_row(entry: &Entry, position_ms: u64, duration_ms: u64, updated_at: u64) -> TvWatchProgress {
    let in_library = !entry.key.is_empty() && !entry.key.starts_with("ext:");
    TvWatchProgress {
        entry_key: if in_library { entry.key.clone() } else { entry.id.clone() },
        id: if entry.id.is_empty() { entry.key.clone() } else { entry.id.clone() },
        position_ms,
        duration_ms,
        updated_at,
    }
}

/// The time of the history row of `entry`.
pub fn row_time(history: &HashMap<String, TvWatchProgress>, entry: &Entry) -> Option<u64> {
    history.get(&watch_row(entry, 0, 0, 0).id).map(|w| w.updated_at)
}

/// The time for a new row: later than the one that it replaces, and than the newest Clear History. The clock of
/// another device can be ahead.
pub fn next_row_time(now: u64, cleared_at: u64, row: Option<u64>) -> u64 {
    now.max(cleared_at.max(row.unwrap_or(0)) + 1)
}

/// Adds the rows of the account that are newer. Returns whether there were any.
pub fn add_account_history(history: &mut HashMap<String, TvWatchProgress>, rows: &HashMap<String, Value>) -> bool {
    let mut changed = false;
    for (id_key, val) in rows {
        let key = val.get("key").and_then(Value::as_str).unwrap_or(id_key.as_str()).to_string();
        let id = val.get("id").and_then(Value::as_str).unwrap_or(key.as_str()).to_string();
        let pos = val.get("positionMs").and_then(Value::as_u64).unwrap_or(0);
        let dur = val.get("durationMs").and_then(Value::as_u64).unwrap_or(0);
        let upd = val.get("updatedAt").and_then(Value::as_u64).unwrap_or(0);
        if dur > 0 && upd > history.get(&id).map_or(0, |w| w.updated_at) {
            history.insert(id.clone(), TvWatchProgress { entry_key: key, id, position_ms: pos, duration_ms: dur, updated_at: upd });
            changed = true;
        }
    }
    changed
}

/// Writes the plain file. With a vault the history lives in memory and in the account, and what the file still holds
/// from before stays until `remove_sealed_history`.
pub fn save_watch_history(dir: &Path, map: &HashMap<String, TvWatchProgress>, vault: &VaultStatus) {
    if !vault.configured {
        let _ = save_file(&dir.join("watch-history.json"), map);
    }
}

/// The vault to assume until the engine answers: a vault on the disk is locked at first.
pub fn vault_at_start(storage: AccountStorage) -> VaultStatus {
    let on_disk = storage != AccountStorage::Absent;
    VaultStatus { configured: on_disk, locked: on_disk, ..Default::default() }
}

/// Whether a position that was watched here is sent to the account. With a vault the account is its only home: while
/// the vault is locked, the engine seals the row and adds it after the unlock.
pub fn sends_history(link: TvLink, vault: &VaultStatus) -> bool {
    vault.configured || link == TvLink::Linked
}

/// How often a position is saved. The account gets one every 10 seconds, as in the desktop app.
pub fn save_every(link: TvLink, vault: &VaultStatus) -> Duration {
    Duration::from_secs(if sends_history(link, vault) { 10 } else { 5 })
}

/// The position of the last save, the place where the film resumes, and where the player was when it was sent there.
#[derive(Default)]
pub struct FilmSaves {
    saved: u64,
    resume: u64,
    sent_from: u64,
}

impl FilmSaves {
    pub fn start(at: u64) -> Self {
        FilmSaves { saved: at, resume: at, sent_from: 0 }
    }

    pub fn person_seeked(&mut self) {
        self.resume = 0;
    }

    /// The player was at `position` when it was told to go where the film resumes.
    pub fn seek_sent(&mut self, position: u64) {
        self.sent_from = position;
    }

    /// The account was read: the row of the film had the time `before`, and has the time `now`. If another device
    /// changed it, `position` is older than that change, and only a move from there is saved. The engine can't tell:
    /// it lets the last write win, whatever time the row has.
    pub fn account_read(&mut self, before: Option<u64>, now: Option<u64>, position: u64) {
        if before != now {
            self.saved = if self.arrived(position) { position } else { self.resume };
        }
    }

    /// Whether to save `position`: the film moved, and it is where it resumes.
    pub fn is_new(&mut self, position: u64) -> bool {
        self.arrived(position) && position != std::mem::replace(&mut self.saved, position)
    }

    /// Whether the film is where it resumes, and not still where the seek was sent from. If that seek failed, the
    /// film plays on from there, and counts as arrived after 10 seconds of it.
    fn arrived(&self, position: u64) -> bool {
        let near = position + 2_000 >= self.resume && position != self.sent_from;
        self.resume == 0 || near || position >= self.sent_from + 10_000
    }
}

/// Runs `open`, which opens another account, once every save for this one has an answer. A save does not say which
/// account it is for, so one that still waits at the `limit` could reach the other account. Then `open` does not run,
/// and the saves that wait come back.
pub async fn open_after_saves<S: Future<Output = ()> + Unpin>(
    mut saves: Vec<S>,
    limit: impl Future<Output = ()>,
    open: impl AsyncFnOnce(),
) -> Vec<S> {
    let answered = poll_fn(|cx| {
        saves.retain_mut(|save| Pin::new(save).poll(cx).is_pending());
        if saves.is_empty() { Poll::Ready(()) } else { Poll::Pending }
    });
    select(answered, pin!(limit)).await;
    if saves.is_empty() {
        open().await;
    }
    saves
}

/// The account rows, by `entry_key`, whose newest position is not in the account, with its time. Clips can share an id.
#[derive(Default)]
pub struct Unsaved(HashMap<String, u64>);

impl Unsaved {
    pub fn sent(&mut self, row: &TvWatchProgress) {
        self.0.insert(row.entry_key.clone(), row.updated_at);
    }

    /// The answers can come in another order than the saves, so one for an older position changes nothing.
    pub fn saved(&mut self, row: &TvWatchProgress) {
        self.0.retain(|key, newest| *key != row.entry_key || *newest != row.updated_at);
    }

    /// Whether another account may open, now that every save has an answer. What is left here failed. That refuses
    /// once: the person then knows, and the next try goes on without it.
    pub fn may_switch(&mut self) -> bool {
        std::mem::take(&mut self.0).is_empty()
    }
}

/// Whether another account opens now: as long as a clone of the inner value is held.
#[derive(Default)]
pub struct AccountSwitch(pub Rc<()>);

impl AccountSwitch {
    pub fn begin(&self) -> Option<Rc<()>> {
        (!self.running()).then(|| self.0.clone())
    }

    pub fn running(&self) -> bool {
        Rc::strong_count(&self.0) > 1
    }
}

/// The history to go on with when the vault is gone: only what the plain file holds. The next save would write the
/// rows of the vault there.
pub fn without_vault(dir: &Path, before: &VaultStatus, now: &VaultStatus) -> Option<HashMap<String, TvWatchProgress>> {
    (before.configured && !now.configured).then(|| load_watch_history(dir))
}

/// Starts a film in the player: `stop` ends the film before, and `name` says which film plays now. In this order,
/// because the stop also forgets which film played.
pub fn switch_film<T>(player: &mut T, stop: impl FnOnce(&mut T), name: impl FnOnce(&mut T)) {
    stop(player);
    name(player);
}

/// Takes the rows that the account was read to hold, or to have removed, out of the plain file. `sent` is the history
/// that the plan was made for.
pub fn remove_sealed_history(dir: &Path, state: Option<&AccountState>, plan: &AccountMergePlan, sent: &Value) {
    let state = AccountState { raw: state.map(|s| s.raw.clone()).unwrap_or_default(), ..Default::default() };
    remove_sealed(dir, &AccountCopy::read(state, plan, &json!({ "watchHistory": sent })));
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

#[cfg(test)]
mod tests {
    use super::*;
    use peartube::worker::ReceiverInfo;

    #[test]
    fn a_removal_takes_out_only_the_rows_that_the_plan_knew() {
        let v050 = include_bytes!("../tests/fixtures/v0.5.0/watch-history.json");
        let dir = crate::test_files::TestDir::with("watch-history.json", v050);
        let mut history = load_watch_history(&dir.0);
        let sent: Value = history
            .values()
            .map(|w| (w.entry_key.clone(), json!({ "updatedAt": w.updated_at })))
            .collect::<serde_json::Map<_, _>>()
            .into();
        let removed: Vec<String> = history.values().map(|w| w.entry_key.clone()).collect();
        history.get_mut("old-film").expect("row").updated_at += 1;

        assert!(remove_watched(&mut history, &removed, &sent));
        save_watch_history(&dir.0, &history, &VaultStatus::default());

        assert_eq!(load_watch_history(&dir.0).into_keys().collect::<Vec<_>>(), ["old-film"]);
    }

    fn vault(locked: bool) -> VaultStatus {
        VaultStatus { configured: true, locked, ..Default::default() }
    }

    fn account_row(key: &str, updated_at: u64) -> Value {
        json!({ "key": key, "id": key, "positionMs": 5000, "durationMs": 60000, "updatedAt": updated_at })
    }

    fn account_with(rows: &[(&str, u64)]) -> AccountState {
        AccountState {
            watch_history: rows.iter().map(|(key, at)| (key.to_string(), account_row(key, *at))).collect(),
            raw: rows
                .iter()
                .map(|(key, at)| (format!("watch:{key}"), json!({ "value": account_row(key, *at) })))
                .collect(),
            ..Default::default()
        }
    }

    /// A plain file from before the vault, with the rows `one` and `two`.
    fn old_file() -> crate::test_files::TestDir {
        let row = |key: &str| {
            json!({ "entryKey": key, "id": key, "positionMs": 5000, "durationMs": 60000, "updatedAt": 1_760_000_000_000u64 })
        };
        let rows = json!({ "one": row("one"), "two": row("two") }).to_string();
        crate::test_files::TestDir::with("watch-history.json", rows.as_bytes())
    }

    fn plain_rows(dir: &Path) -> Vec<String> {
        let mut rows: Vec<String> = load_watch_history(dir).into_keys().collect();
        rows.sort();
        rows
    }

    #[test]
    fn account_history_is_written_only_without_a_vault() {
        for (vault, plain) in [(vault(false), false), (VaultStatus::default(), true)] {
            let dir = crate::test_files::TestDir::new();
            let mut history = HashMap::new();
            assert!(add_account_history(&mut history, &account_with(&[("one", 1_760_000_000_000)]).watch_history));
            save_watch_history(&dir.0, &history, &vault);

            assert!(history.contains_key("one"), "the row is shown");
            assert_eq!(dir.0.join("watch-history.json").exists(), plain, "vault: {}", vault.configured);
        }
    }

    #[test]
    fn a_position_is_written_only_without_a_vault() {
        let entry = Entry { key: "one".into(), id: "one".into(), ..Default::default() };
        for (vault, plain) in [(vault(false), false), (vault(true), false), (VaultStatus::default(), true)] {
            let dir = crate::test_files::TestDir::new();
            let row = watch_row(&entry, 5000, 60000, 1_760_000_000_000);
            save_watch_history(&dir.0, &HashMap::from([(row.id.clone(), row)]), &vault);

            let case = (vault.configured, vault.locked);
            assert_eq!(dir.0.join("watch-history.json").exists(), plain, "configured, locked: {case:?}");
        }
    }

    #[test]
    fn a_vault_on_the_disk_counts_before_the_engine_answers() {
        for storage in [AccountStorage::Present, AccountStorage::Unreadable] {
            let dir = old_file();
            save_watch_history(&dir.0, &HashMap::new(), &vault_at_start(storage));
            assert_eq!(plain_rows(&dir.0), ["one", "two"], "{storage:?}");
        }
        assert!(!vault_at_start(AccountStorage::Absent).configured);
    }

    #[test]
    fn with_a_vault_every_position_goes_to_the_account() {
        for link in [TvLink::Linked, TvLink::Unlinked] {
            assert!(sends_history(link, &vault(false)), "unlocked, {link:?}");
            assert!(sends_history(link, &vault(true)), "the engine seals it until the unlock, {link:?}");
        }
        assert!(sends_history(TvLink::Linked, &VaultStatus::default()));
        assert!(!sends_history(TvLink::Unlinked, &VaultStatus::default()));
    }

    #[test]
    fn a_film_without_a_library_key_has_a_key_for_the_account() {
        // The key of a film from the network is the token of one stream.
        for key in ["", "ext:token-1"] {
            let entry = Entry { key: key.into(), id: "imdb:tt0000001".into(), ..Default::default() };
            let row = watch_row(&entry, 5000, 60000, 1);
            assert_eq!((row.entry_key.as_str(), row.id.as_str()), ("imdb:tt0000001", "imdb:tt0000001"), "{key:?}");
        }
    }

    #[test]
    fn the_film_that_starts_is_named_and_the_one_before_is_not() {
        // What the player knows of its film: the library entry, and the title of a cast.
        type Named = (Option<&'static str>, Option<&'static str>);
        let mut player: Named = (None, None);
        for film in [(Some("one"), None), (Some("two"), None), (None, Some("cast")), (None, None), (Some("three"), None)] {
            switch_film(&mut player, |p| *p = (None, None), |p| *p = film);
            assert_eq!(player, film);
        }
    }

    #[test]
    fn the_account_gets_at_most_one_position_every_10_seconds() {
        for (link, vault, seconds) in [
            (TvLink::Linked, VaultStatus::default(), 10),
            (TvLink::Unlinked, vault(false), 10),
            (TvLink::Linked, vault(true), 10),
            (TvLink::Unlinked, VaultStatus::default(), 5),
        ] {
            assert_eq!(save_every(link, &vault).as_secs(), seconds, "{link:?}, vault: {}", vault.configured);
        }
    }

    #[test]
    fn a_film_that_does_not_move_is_not_saved_again() {
        let mut film = FilmSaves::start(0);
        let ticks = [0, 5_000, 10_000, 12_000, 12_000, 12_000, 8_000, 8_000];
        let saved: Vec<u64> = ticks.into_iter().filter(|at| film.is_new(*at)).collect();
        assert_eq!(saved, [5_000, 10_000, 12_000, 8_000], "a seek while paused counts");
    }

    #[test]
    fn the_place_where_a_film_resumes_is_not_replaced_before_the_player_gets_there() {
        let saved = |ticks: &[u64]| -> Vec<u64> {
            let mut film = FilmSaves::start(600_000);
            ticks.iter().copied().filter(|at| film.is_new(*at)).collect()
        };
        assert_eq!(saved(&[0, 0, 0, 0, 0, 0]), [0u64; 0], "the player still says 0");
        assert_eq!(saved(&[0, 0, 603_000, 608_000]), [603_000, 608_000], "it got there");
        assert_eq!(saved(&[600_000, 0, 603_000]), [603_000], "it says the place before it gets there");
        assert_eq!(saved(&[0, 5_000, 10_000, 15_000]), [10_000, 15_000], "the seek failed, and the film plays on");

        let mut film = FilmSaves::start(600_000);
        assert!(!film.is_new(0));
        film.person_seeked();
        assert!(film.is_new(3_000), "the person chose another place");
    }

    #[test]
    fn the_position_from_before_the_resume_seek_is_not_saved() {
        let mut film = FilmSaves::start(600_000);
        film.seek_sent(10_000);
        assert!(!film.is_new(10_000), "the save of the same tick");
        assert!(!film.is_new(19_000), "the player did not get there yet");
        assert!(film.is_new(20_000), "the seek failed, and the film plays on");
    }

    #[test]
    fn a_paused_film_does_not_replace_what_another_device_did_later() {
        let entry = Entry { key: "one".into(), id: "one".into(), ..Default::default() };
        let start = || {
            let mut film = FilmSaves::start(0);
            assert!(film.is_new(20_000));
            (film, HashMap::from([("one".to_string(), watch_row(&entry, 20_000, 60_000, 1_000))]))
        };

        let (mut film, mut history) = start();
        let before = row_time(&history, &entry);
        assert!(add_account_history(&mut history, &account_with(&[("one", 9_000)]).watch_history));
        film.account_read(before, row_time(&history, &entry), 21_000);
        assert!(!film.is_new(21_000), "it was paused before the other device went on");
        assert!(film.is_new(22_000), "it plays on here");

        let (mut film, mut history) = start();
        let before = row_time(&history, &entry);
        history.clear();
        film.account_read(before, row_time(&history, &entry), 21_000);
        assert!(!film.is_new(21_000), "another device removed it");

        let (mut film, mut history) = start();
        let before = row_time(&history, &entry);
        add_account_history(&mut history, &account_with(&[("two", 9_000)]).watch_history);
        film.account_read(before, row_time(&history, &entry), 21_000);
        assert!(film.is_new(21_000), "only another film changed");

        let mut film = FilmSaves::start(600_000);
        film.account_read(None, Some(9_000), 0);
        assert!(!film.is_new(600_000), "it only got to where it resumes");
    }

    #[test]
    fn a_film_paused_after_a_failed_resume_does_not_replace_what_another_device_did_later() {
        let mut film = FilmSaves::start(600_000);
        film.seek_sent(0);
        assert!(film.is_new(20_000), "the seek failed, and the film plays on");
        film.account_read(Some(1_000), Some(9_000), 20_000);
        assert!(!film.is_new(20_000), "it was paused before the other device went on");
        assert!(film.is_new(21_000), "it plays on here");
    }

    #[test]
    fn the_tick_that_sends_the_resume_seek_saves_nothing() {
        let mut film = FilmSaves::start(6_000);
        film.seek_sent(5_000);
        assert!(!film.is_new(5_000), "it is near the place, but from before the seek");
        assert!(film.is_new(7_000), "it got there");
        film.person_seeked();
        assert!(film.is_new(5_000), "the person went back");
    }

    #[test]
    fn a_new_row_is_later_than_the_one_it_replaces() {
        assert_eq!(next_row_time(5_000, 0, None), 5_000);
        assert_eq!(next_row_time(5_000, 7_000, Some(1_000)), 7_001);
        assert_eq!(next_row_time(5_000, 0, Some(9_000)), 9_001, "the clock of the other device is ahead");
    }

    #[test]
    fn the_saves_for_the_old_account_end_before_the_next_one_opens() {
        let log = std::cell::RefCell::new(Vec::new());
        let save = |name: &'static str, mut turns: u32| {
            let log = &log;
            Box::pin(async move {
                std::future::poll_fn(|cx| {
                    if turns == 0 {
                        return std::task::Poll::Ready(());
                    }
                    turns -= 1;
                    cx.waker().wake_by_ref();
                    std::task::Poll::Pending
                })
                .await;
                log.borrow_mut().push(name);
            })
        };
        let saves = vec![save("slow", 3), save("quick", 1)];
        let open = async || log.borrow_mut().push("next account");
        assert!(futures_executor::block_on(open_after_saves(saves, std::future::pending(), open)).is_empty());
        assert_eq!(*log.borrow(), ["quick", "slow", "next account"]);
    }

    #[test]
    fn a_save_without_an_answer_keeps_the_account_open_and_a_second_try_links() {
        let settings = std::cell::RefCell::new(Settings { tracker: "channel-a".into(), ..Default::default() });
        let steps = std::cell::RefCell::new(Vec::new());
        // What a link does, in its order: an invite code works once.
        let link = async || {
            steps.borrow_mut().push("code used");
            let next = prepare_post_pair_settings(&settings.borrow(), "channel-b");
            *settings.borrow_mut() = next;
            steps.borrow_mut().push("account opened");
        };
        let (answer, answered) = futures_channel::oneshot::channel::<()>();
        let save = Box::pin(async move {
            let _ = answered.await;
        });

        let limit = std::future::ready(());
        let left = futures_executor::block_on(open_after_saves(vec![save], limit, async || link().await));
        assert_eq!((steps.borrow().len(), settings.borrow().tracker.as_str()), (0, "channel-a"), "nothing of the link is done");
        assert_eq!(left.len(), 1, "the next try waits for the same save");

        answer.send(()).expect("the save still waits for its answer");
        let left = futures_executor::block_on(open_after_saves(left, std::future::pending(), async || link().await));
        assert!(left.is_empty());
        assert_eq!(*steps.borrow(), ["code used", "account opened"]);
        assert_eq!(settings.borrow().tracker, "channel-b");
    }

    fn position(key: &str, id: &str, at: u64) -> TvWatchProgress {
        watch_row(&Entry { key: key.into(), id: id.into(), ..Default::default() }, 5_000, 60_000, at)
    }

    // A save that fails is one that was sent and is never reported as saved.
    #[test]
    fn a_failed_save_refuses_the_other_account_once() {
        let mut unsaved = Unsaved::default();
        assert!(unsaved.may_switch(), "nothing was sent");
        unsaved.sent(&position("one", "one", 1_000));
        assert!(!unsaved.may_switch(), "it failed");
        assert!(unsaved.may_switch(), "the person goes on without it");
    }

    #[test]
    fn only_the_newest_save_of_a_film_counts() {
        let mut unsaved = Unsaved::default();
        unsaved.sent(&position("one", "one", 1_000));
        unsaved.sent(&position("one", "one", 2_000));
        unsaved.saved(&position("one", "one", 1_000));
        assert!(!unsaved.may_switch(), "the older one was saved, the newest failed");

        unsaved.sent(&position("one", "one", 3_000));
        unsaved.sent(&position("one", "one", 4_000));
        unsaved.saved(&position("one", "one", 4_000));
        assert!(unsaved.may_switch(), "the older one failed, the newest was saved");
    }

    #[test]
    fn the_save_of_another_film_does_not_make_up_for_a_failed_one() {
        let mut unsaved = Unsaved::default();
        unsaved.sent(&position("one", "one", 1_000));
        unsaved.sent(&position("two", "two", 1_000));
        unsaved.saved(&position("two", "two", 1_000));
        assert!(!unsaved.may_switch());
    }

    #[test]
    fn two_clips_with_one_id_are_saved_apart() {
        let mut unsaved = Unsaved::default();
        unsaved.sent(&position("clip-a", "film", 1_000));
        unsaved.sent(&position("clip-b", "film", 2_000));
        unsaved.saved(&position("clip-b", "film", 2_000));
        assert!(!unsaved.may_switch(), "clip-a has its own row in the account, and that save failed");

        unsaved.sent(&position("clip-a", "film", 3_000));
        unsaved.sent(&position("clip-b", "film", 4_000));
        unsaved.saved(&position("clip-a", "film", 3_000));
        unsaved.saved(&position("clip-b", "film", 4_000));
        assert!(unsaved.may_switch(), "both were saved");
    }

    #[test]
    fn no_film_starts_until_the_other_account_is_open() {
        let switch = AccountSwitch::default();
        assert!(!switch.running());
        let waits = switch.begin().expect("no other switch runs");
        assert!(switch.running(), "it waits for the saves");
        assert!(switch.begin().is_none(), "one at a time");
        let opens = switch.0.clone();
        drop(waits);
        assert!(switch.running(), "the account opens");
        drop(opens);
        assert!(!switch.running(), "it ended or failed");
        assert!(switch.begin().is_some());
    }

    #[test]
    fn the_history_of_a_vault_stays_out_of_the_plain_file_of_the_next_account() {
        let dir = old_file();
        let mut history = load_watch_history(&dir.0);
        add_account_history(&mut history, &account_with(&[("three", 1_760_000_000_500)]).watch_history);

        let none = VaultStatus::default();
        assert!(without_vault(&dir.0, &vault(false), &vault(true)).is_none(), "a lock is no other account");
        assert!(without_vault(&dir.0, &none, &vault(false)).is_none(), "a new vault has the same history");
        if let Some(left) = without_vault(&dir.0, &vault(false), &none) {
            history = left;
        }
        add_account_history(&mut history, &account_with(&[("four", 1_760_000_000_600)]).watch_history);
        save_watch_history(&dir.0, &history, &none);
        assert_eq!(plain_rows(&dir.0), ["four", "one", "two"]);
    }

    #[test]
    fn old_plain_rows_that_the_account_does_not_hold_survive() {
        let dir = old_file();
        let before = std::fs::read(dir.0.join("watch-history.json")).expect("read");
        let mut history = load_watch_history(&dir.0);
        let sent = json!({ "one": { "updatedAt": 1_760_000_000_000u64 }, "two": { "updatedAt": 1_760_000_000_000u64 } });
        // The account holds another film, and an older position of `one`.
        let state = account_with(&[("three", 1_760_000_000_500), ("one", 1_750_000_000_000)]);

        assert!(add_account_history(&mut history, &state.watch_history));
        save_watch_history(&dir.0, &history, &vault(false));
        remove_sealed_history(&dir.0, Some(&state), &AccountMergePlan::default(), &sent);
        // An account that could not be read shows nothing.
        remove_sealed_history(&dir.0, None, &AccountMergePlan::default(), &sent);

        assert_eq!(plain_rows(&dir.0), ["one", "two"]);
        assert_eq!(std::fs::read(dir.0.join("watch-history.json")).expect("read"), before, "the file is untouched");
    }

    #[test]
    fn an_old_plain_row_survives_an_account_row_that_is_not_shown() {
        const AT: u64 = 1_760_000_000_000;
        let row = json!({ "entryKey": "one", "id": "one", "positionMs": 20_000, "durationMs": 60_000, "updatedAt": AT });
        let dir = crate::test_files::TestDir::with("watch-history.json", json!({ "one": row }).to_string().as_bytes());
        let empty = json!({ "key": "one", "id": "one", "positionMs": 0, "durationMs": 0, "updatedAt": AT });
        let mut state = AccountState::default();
        state.watch_history.insert("one".into(), empty.clone());
        state.raw.insert("watch:one".into(), json!({ "value": empty }));

        assert!(!add_account_history(&mut load_watch_history(&dir.0), &state.watch_history), "not shown");
        let sent = json!({ "one": { "updatedAt": AT } });
        remove_sealed_history(&dir.0, Some(&state), &AccountMergePlan::default(), &sent);

        assert_eq!(load_watch_history(&dir.0).get("one").map(|w| w.position_ms), Some(20_000));
    }

    #[test]
    fn an_old_plain_row_leaves_once_the_account_holds_it_or_removed_it() {
        let sent = json!({ "one": { "updatedAt": 1_760_000_000_000u64 }, "two": { "updatedAt": 1_760_000_000_000u64 } });

        let dir = old_file();
        let state = account_with(&[("one", 1_760_000_000_000)]);
        remove_sealed_history(&dir.0, Some(&state), &AccountMergePlan::default(), &sent);
        assert_eq!(plain_rows(&dir.0), ["two"], "held");

        let dir = old_file();
        let mut plan = AccountMergePlan::default();
        plan.watch_history.remove = vec!["one".into()];
        remove_sealed_history(&dir.0, Some(&AccountState::default()), &plan, &sent);
        assert_eq!(plain_rows(&dir.0), ["two"], "removed on another device");
    }

    #[test]
    fn a_history_file_that_fails_to_load_is_kept() {
        let v050 = include_bytes!("../tests/fixtures/v0.5.0/watch-history.json");
        crate::test_files::check_failed_loads("watch-history.json", v050, |dir| {
            save_watch_history(dir, &load_watch_history(dir), &VaultStatus::default());
        });
    }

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
        let mode = |storage| start_mode(&phrase_settings, tv_link(&phrase_settings, storage));
        assert!(mode(AccountStorage::Present) == StartMode::Account);
        assert!(mode(AccountStorage::Absent) != StartMode::Account);
        assert!(peartube::worker::node_storage_dir().ends_with("node"));
    }

    #[test]
    fn a_tv_is_linked_only_while_its_account_storage_exists() {
        use AccountStorage::{Absent, Present, Unreadable};
        let fresh = Settings::default();
        let follows = Settings { tracker: "cafe".into(), ..Settings::default() };
        let by_phrase = prepare_post_pair_settings(&Settings::default(), "");
        let by_invite = prepare_post_pair_settings(&Settings::default(), "deadbeef");
        // settings, storage, link, start, shows a notice, may link
        let rows = [
            ("fresh TV", &fresh, Absent, TvLink::Unlinked, StartMode::Standalone, false, true),
            ("follows a channel, never linked", &follows, Absent, TvLink::Unlinked, StartMode::Account, false, true),
            ("linked by phrase", &by_phrase, Present, TvLink::Linked, StartMode::Account, false, true),
            ("linked by invite", &by_invite, Present, TvLink::Linked, StartMode::Account, false, true),
            ("phrase, storage gone", &by_phrase, Absent, TvLink::Lost, StartMode::Guest, true, true),
            ("invite, storage gone", &by_invite, Absent, TvLink::Lost, StartMode::Guest, true, true),
            ("storage unreadable", &by_invite, Unreadable, TvLink::Unreadable, StartMode::Blocked, true, false),
            ("never linked, storage unreadable", &fresh, Unreadable, TvLink::Unreadable, StartMode::Blocked, true, false),
        ];
        for (name, settings, storage, link, start, notice, may_link) in rows {
            assert_eq!(tv_link(settings, storage), link, "{name}");
            assert_eq!(start_mode(settings, link), start, "{name}");
            assert_eq!(link.notice().is_some(), notice, "{name}");
            assert_eq!(link.can_link(), may_link, "{name}");
        }
        for (link, says) in [(TvLink::Lost, "must be linked again"), (TvLink::Unreadable, "can't be read")] {
            let (headline, detail) = link.notice().expect("a notice");
            assert!(headline.contains(says) && detail.contains(says), "{link:?}: {headline} / {detail}");
            let shown = link.notice_with(Some("both folders"));
            let expected = if link == TvLink::Unreadable { "both folders" } else { detail };
            assert_eq!(shown, Some((headline, expected)), "{link:?}");
            assert_eq!(link.notice_with(None), link.notice(), "{link:?}");
        }
        assert_eq!(TvLink::Linked.notice_with(Some("both folders")), None);
    }

    #[test]
    fn a_guest_opens_neither_the_old_channel_nor_the_old_phrase() {
        let settings = Settings { tracker: "deadbeef".into(), mnemonic: "one two".into(), ..Settings::default() };
        let guest = guest_settings(&settings);
        assert_eq!((guest.tracker.as_str(), guest.mnemonic.as_str()), ("", ""));
    }

    #[test]
    fn only_a_usable_account_is_shown() {
        let identity = IdentityInfo::default();
        for (link, shown) in
            [(TvLink::Linked, true), (TvLink::Unlinked, true), (TvLink::Lost, false), (TvLink::Unreadable, false)]
        {
            assert_eq!(shown_identity(link, Some(&identity)).is_some(), shown, "{link:?}");
        }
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
