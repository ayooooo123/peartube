//! Root application controller: unified Listen and Watch rooms, music queue &
//! audio player handoff (Rules 1-4), watch-history persistence, TVs dialog, and
//! fullscreen cinema playback.

#![forbid(unsafe_code)]

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufWriter, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_channel::mpsc::UnboundedReceiver;
use futures_util::StreamExt;
use futures_util::future::{Either, select};
use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::slider::{SliderEvent, SliderState};
use gpui_kit::component::{Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::keychain;
use peartube::media_source::{DownloadSource, download_source};
pub use peartube::personal_files::WatchProgress;
use peartube::personal_files::{self, AccountCopy, normalize_meta_key, normalize_ts_ms};
use peartube::refresh_pace::{RefreshPace, Usage};
use peartube::settings::{Settings, SourceSpec};
use peartube::soundfont;
use peartube::update;
use peartube::worker::{
    AccountAccessKeysPlan, AccountDiscoverCreatorsPlan, AccountMergePlan, AccountMusicMergePlan,
    AccountNetworkPrefsPlan, AccountSoulseekPlan, AccountSourcesPlan, AccountSyncStatus,
    AccountStorage, AccountVisitedShelvesPlan, AccountWatchHistoryPlan, CastPlayTarget, CastStatus, DATA_DIR,
    DiscoveredSource, STORE_DIR, Entry, Event, GlobalHit, MusicMeta, OpenUriResult, PairStatus, RecoveryPhraseDraft,
    Status, VaultStatus, node_storage_dir, vault_storage, worker,
};
use player::{Event as PlayerEvent, State as PlayerState};
use serde_json::{Value, json};

use crate::api::{
    ALL_SOURCES, AccountWrites, AcquireJob, AcquireRequest, ApiClient, CreatorSuggestion, DiscoverBrowseResult,
    DiscoverChannelResult, DiscoverCreator, DiscoverFeed, DiscoverFollowRequest, DiscoverItem,
    DiscoverWatchResult, MusicDiscoverResult,
    PluginInfo, RumbleCandidate, SoulseekCandidate, SoulseekShelf,
    SoundcloudCandidate, SourceSearchResult, SuggestedSong, VideoChapter, VisitedShelf, YoutubeCandidate,
    album_cover_key, detect_direct_video_url, extract_shared_url,
    fetch_art_bytes,
    fetch_music_discover_with_policy, imdb_backdrop_url, imdb_logo_url, imdb_poster_url, is_allowed_image_url,
    is_web_url, load_visited_shelves, parse_mirror_job, primary_artist, record_visited_shelf,
    resolve_album_art_with_ids, resolve_video_art_with_options, run_blocking, run_saving, save_visited_shelves,
    search_creators_typeahead_with_policy, unwrap_peartube_add,
};
use crate::cast_screen::CastSheetForm;
use crate::catalog::{ArtistGroup, Catalog, TrackRow, VideoTile, build_catalog, is_music_entry, is_saved};
use crate::catalog_shelves::WatchedTitleMeta;
use crate::liked_songs::{
    SavedSongRecord, canonical_song_id, load_song_lists, record_recent,
    restore_liked, save_liked_songs, save_recent_songs, toggle_liked,
};
pub use crate::mini_drag::MiniCorner;
use crate::mini_drag::{
    MiniBounds, apply_deadzone_delta, clamp_mini_pos, corner_anchor_pos, ease_out_cubic_pos,
    project_corner_with_velocity, smooth_velocity,
};
use crate::external_api::{
    CatalogTitleDetail, ExternalCandidate, ExternalPlayContext, ExternalSearchRequest,
    ExternalSearchResult, PlayTargetMeta, normalize_imdb_code, parse_unified_search_query,
};
use crate::external_ui::{
    ExternalCatalogState, SourcesPickerState, build_external_save_request,
    is_local_torrent_relay_error,
};
use crate::list::{AddModalForm, label};
use crate::music::{MusicAudio, MusicQueue, PreviousAction, TrackItem};
use crate::pairing_screen::render_pending_approval_card;
use crate::pip::{FloatingPipHandle, FloatingPipPlayer};
use crate::play::{PlayEvent, PlayScreen, clock};
use crate::playback_continuity::{
    ERROR_AUTO_DISMISS_MS, LIKED_UNDO_AUTO_DISMISS_MS, NOTICE_AUTO_DISMISS_MS,
    is_persistent_notice,
};
use crate::settings_screen::SettingsForm;
use crate::theme::{ACCENT, BG, BRAND, BRAND_HOVER, DIM, INK, PEARL};
use crate::video_queue::{
    VideoQueueItem, VideoQueueSnapshot, VideoQueueSource, build_catalog_series_queue,
    build_library_series_queue, extract_imdb_id, fisher_yates_shuffle, random_seed,
};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ListenTab {
    ForYou,
    Liked,
    Albums,
    Artists,
    Tracks,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum HomeScope {
    #[default]
    All,
    Music,
    Liked,
    Watch,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum LikedSort {
    #[default]
    Recent,
    Title,
    Artist,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WatchKind {
    All,
    Movies,
    Series,
    Creators,
    Clips,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum NetworkTab {
    #[default]
    Globe,
    Swarm,
    Flow,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DiscoverTab {
    #[default]
    All,
    Cinema,
    Videos,
    Music,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Room {
    Home,
    Listen(ListenTab),
    Watch(WatchKind),
    Discover,
    Search,
    Network(NetworkTab),
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChannelLibraryTab {
    #[default]
    All,
    Movies,
    Series,
    Videos,
    Music,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DetailView {
    Album(String),
    Artist(String),
    Title(String),
    CatalogTitle(String, String),
    CatalogShelf(String),
    ExternalVideo(String),
    CreatorChannel {
        source: String,
        url: String,
        name: String,
    },
    Channel(String),
    Shelf(String),
    Playing,
}

pub struct ExternalPlayLaunch {
    pub ctx: Option<ExternalPlayContext>,
    pub formats: Option<Vec<Entry>>,
    pub chapters: Vec<VideoChapter>,
    /// The start position was saved for another copy, whose length can differ.
    pub from_other_copy: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TrackSortCol {
    Order,
    Title,
    Artist,
    Album,
    Quality,
    Time,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum WelcomeMode {
    #[default]
    Choice,
    ShowRecoveryPhrase,
    LinkDevice,
    RecoveryPhrase,
}

const HISTORY_KEPT: &str = " The history of the earlier account stays on this Mac and is not shown here.";

/// The account that a switch without import leaves.
struct LeftAccount {
    /// Whether records of it were set aside.
    aside: bool,
    account_key: String,
    tracker: String,
    meta_sources: Vec<String>,
}

impl LeftAccount {
    /// Whether the engine still has this account.
    fn is_open(&self, now: &AccountSyncStatus) -> bool {
        !now.account_key.is_empty() && now.account_key.eq_ignore_ascii_case(&self.account_key)
    }
}

pub struct PendingLocalMigration {
    pub master_seed: String,
    pub mnemonic: String,
    pub channel_key: String,
    pub account_key: String,
    pub inviter_name: String,
    pub local_item_count: usize,
}

pub enum Screen {
    Welcome,
    List,
    Settings(Box<SettingsForm>),
    Play(Entity<PlayScreen>),
}

pub struct Bank {
    pub selected: bool,
    pub busy: bool,
    pub error: Option<SharedString>,
    pub task: Option<Task<()>>,
}

#[derive(Clone)]
pub struct ActiveDownload {
    pub downloaded: Arc<AtomicU64>,
    pub total: u64,
    pub cancel: Arc<AtomicBool>,
}

#[derive(Clone)]
pub struct DownloadNotice {
    pub message: SharedString,
    pub saved_path: Option<PathBuf>,
}

/// A search across relays the app does not follow (src/search.js): the query, its rows, and when it was last asked.
#[derive(Default)]
pub struct GlobalSearch {
    pub query: String,
    pub rows: Vec<GlobalHit>,
    pub busy: bool,
    pub error: Option<SharedString>,
    pub asked_at: Option<Instant>,
}

/// Unified search across local source providers (`Soulseek`, `YouTube`, `SoundCloud`, `Rumble`).
pub struct SourceSearchState {
    pub query: String,
    pub enabled: HashSet<String>,
    pub busy: bool,
    pub result: Option<SourceSearchResult>,
    pub error: Option<SharedString>,
    pub plugins: Vec<PluginInfo>,
}

impl Default for SourceSearchState {
    fn default() -> Self {
        let enabled = ALL_SOURCES.iter().map(|(id, _)| (*id).to_string()).collect();
        SourceSearchState {
            query: String::new(),
            enabled,
            busy: false,
            result: None,
            error: None,
            plugins: Vec::new(),
        }
    }
}

/// Unified `/v1/external/search` state in `Room::Search` (PearTube P2P + P2P magnets + indexers).
#[derive(Default)]
pub struct UnifiedSearchState {
    pub query: String,
    pub busy: bool,
    pub result: Option<ExternalSearchResult>,
    pub error: Option<SharedString>,
    pub resolving_id: Option<String>,
    pub saving_id: Option<String>,
    pub local_fallback_id: Option<String>,
    pub notice: Option<SharedString>,
}

/// Active Soulseek peer shelf browse state (`DetailView::Shelf`).
#[derive(Default)]
pub struct ShelfState {
    pub peer: String,
    pub busy: bool,
    pub data: Option<SoulseekShelf>,
    pub error: Option<SharedString>,
}

/// Library/download state for one Discover v2 card.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DiscoverItemStatus {
    Available,
    Adding,
    InLibrary,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ChannelSort {
    #[default]
    Newest,
    MostViewed,
    Longest,
}

pub struct PearTube {
    pub settings: Settings,
    pub status: Option<Status>,
    pub identity: Option<peartube::worker::IdentityInfo>,
    pub vault: VaultStatus,
    vault_epoch: u64,
    pub vault_busy: bool,
    pub vault_error: Option<SharedString>,
    /// A vault setup failed and nobody could tell whether it saved a vault. The next answer of the engine ends this.
    pub vault_unknown: bool,
    /// The next sync pass says that the vault is on, and whether plain records are left.
    vault_notice_due: bool,
    pub account_sync: AccountSyncStatus,
    pub pair_status: PairStatus,
    pub pair_busy: bool,
    pub pair_error: Option<SharedString>,
    pub pair_code_input: Entity<InputState>,
    pub recovery_phrase_input: Entity<InputState>,
    pub rename_writer_target: Option<String>,
    pub rename_writer_input: Entity<InputState>,
    pub pending_local_migration: Option<PendingLocalMigration>,
    pub onboarding_phrase: Option<RecoveryPhraseDraft>,
    pub onboarding_phrase_confirmed: bool,
    pub welcome_mode: WelcomeMode,
    pub settings_link_open: bool,
    pub settings_link_fallback: bool,
    pair_ttl_tick: Option<Task<()>>,
    last_watch_sync: HashMap<String, Instant>,
    last_music_account_sync: Option<Instant>,
    applied_access_keys: HashSet<String>,
    account_syncing: bool,
    /// The newest Clear History, as the engine gives it for this Mac. A new watch entry gets a later time.
    watch_cleared_at: u64,
    /// Whether the plain history files were read into memory. Without a vault they are saved whole, so never before that.
    history_loaded: bool,
    /// Plain records that the account took in this run. One that it stores in another form is not sent again.
    sealed_keys: HashSet<String>,
    /// Counts the switches to another account.
    account_links: u64,
    /// Goes up when a switch starts and ends. An answer that was asked for before that can be about another account.
    pub(crate) accounts_left: u64,
    /// A switch without import runs: nothing is sent, and no answer counts, since nobody knows whose account it is about.
    switching: bool,
    /// The engine starts again to read the records that came back.
    returning: bool,
    /// The engine was started or changed the account, and has not said yet which account is open.
    account_asked: bool,
    /// Records of the open account wait aside until nothing is busy. This timer asks again.
    records_wait: Option<Task<()>>,
    /// The account whose records could not all come back. Nothing waits for them again.
    records_stuck: String,
    /// Each change to the account or its channel holds a clone until the engine has answered its last call.
    account_writes: AccountWrites,
    last_synced_slsk_sig: String,
    pub entries: Vec<Entry>,
    pub catalog: Catalog,
    pub error: Option<SharedString>,
    pub screen: Screen,
    pub room: Room,
    pub detail: Option<DetailView>,
    pub main_scroll_handle: ScrollHandle,
    pub listen_saved_only: bool,
    pub watch_saved_only: bool,
    pub watch_source_filter: Option<String>,
    pub last_room_was_watch: bool,
    pub track_sort: (TrackSortCol, bool),
    pub track_durations: HashMap<String, u64>,
    pub track_filter: Entity<InputState>,
    pub net_down_hist: VecDeque<u64>,
    pub net_up_hist: VecDeque<u64>,
    pub net_phase: f32,
    _net_poll: Task<()>,
    status_poll_wake: futures_channel::mpsc::UnboundedSender<()>,
    pub artist_show_all: HashSet<String>,
    pub add_modal: Option<AddModalForm>,
    pub cast_modal: Option<CastSheetForm>,
    pub cast: CastStatus,
    pub chromecast_devices: Vec<crate::api::ChromecastDevice>,
    pub chromecast_status: crate::api::ChromecastStatus,
    pub chromecast_scanning: bool,
    pub search: Entity<InputState>,
    pub discover_tab: DiscoverTab,
    pub discover_follow_input: Entity<InputState>,
    pub discover_suggestions: Vec<CreatorSuggestion>,
    pub discover_suggest_busy: bool,
    discover_suggest_seq: u64,
    pub discover_music_input: Entity<InputState>,
    pub discover_music_mood: String,
    pub discover_music_query: String,
    pub discover_music_artist_focus: Option<String>,
    pub discover_music: Option<MusicDiscoverResult>,
    pub discover_music_loading: bool,
    discover_music_seq: u64,
    pub discover_song_streaming_id: Option<String>,
    discover_song_stream_seq: u64,
    pub listen_discover_mode: bool,
    pub discover_creators: Vec<DiscoverCreator>,
    pub discover_feed: Option<DiscoverFeed>,
    pub discover_browse: Option<DiscoverBrowseResult>,
    pub discover_loading: bool,
    pub discover_follow_busy: bool,
    pub discover_error: Option<SharedString>,
    pub discover_source_filter: Option<String>,
    pub discover_creator_filter: Option<String>,
    pub discover_active_topic: Option<String>,
    pub discover_thumbs: HashMap<String, Arc<RenderImage>>,
    discover_thumbs_bytes: usize,
    discover_thumbs_touched: HashMap<String, u64>,
    discover_thumbs_seq: u64,
    pub(crate) discover_thumbs_pending: HashSet<String>,
    pub(crate) discover_thumbs_failed: HashMap<String, Instant>,
    pub(crate) last_scroll_prefetch: Option<Instant>,
    _window_activation_sub: Subscription,
    _window_visibility_sub: Subscription,
    window_visible: bool,
    /// Counts the reloads that brought a different library.
    library_revision: u64,
    idle_trim_task: Option<Task<()>>,
    discover_clear_input: bool,
    pub ext_video_url: String,
    pub ext_video: Option<DiscoverWatchResult>,
    pub ext_video_loading: bool,
    pub ext_video_error: Option<SharedString>,
    pub ext_video_quality: Option<String>,
    pub ext_video_desc_expanded: bool,
    pub ext_video_return_channel: Option<(String, String, String)>,
    pub(crate) ext_video_seq: u64,
    pub ext_channel: Option<DiscoverChannelResult>,
    pub ext_channel_loading: bool,
    pub ext_channel_loading_more: bool,
    pub ext_channel_error: Option<SharedString>,
    pub ext_channel_tab: String,
    pub ext_channel_sort: ChannelSort,
    pub ext_channel_filter: Entity<InputState>,
    _ext_channel_filter: Subscription,
    pub(crate) ext_channel_seq: u64,
    pub search_video_browse_query: String,
    pub search_video_browse: Option<DiscoverBrowseResult>,
    pub search_video_browse_loading: bool,
    search_video_browse_seq: u64,
    pub search_tab: DesktopSearchTab,
    pub search_effective_query: String,
    pub search_corrected_from: Option<String>,
    search_spell_seq: u64,
    pub external_catalog: ExternalCatalogState,
    pub sources_picker: Option<SourcesPickerState>,
    pub external_play_busy: bool,
    /// The part of `external_play_busy` that is a cast. A newer play does not replace it.
    pub external_cast_busy: bool,
    pub video_queue: Vec<VideoQueueItem>,
    pub video_queue_index: Option<usize>,
    pub video_queue_shuffle: bool,
    pub video_queue_label: String,
    pub(crate) video_queue_play_seq: u64,
    pub watched_discover_urls: HashSet<String>,
    pub(crate) last_prewarmed_queue_id: Option<String>,
    pub cinema_search_input: Entity<InputState>,
    _cinema_search_sub: Subscription,
    pub floating_pip: Option<FloatingPipHandle>,
    pub minimized_video: Option<Entity<PlayScreen>>,
    player_observer: Option<Subscription>,
    pub bank: Bank,
    pub selected_seasons: HashMap<String, u32>,
    pub hood_open: bool,
    pub hood_engine_open: bool,
    pub rail_hovered: bool,
    pub menu_drawer_open: bool,
    pub cmdk_open: bool,
    pub home_hero_index: usize,
    pub home_scope: HomeScope,
    pub liked_songs: Vec<SavedSongRecord>,
    pub recent_songs: Vec<SavedSongRecord>,
    pub liked_filter: Entity<InputState>,
    _liked_filter: Subscription,
    pub liked_sort: LikedSort,
    pub liked_undo: Option<SavedSongRecord>,
    liked_undo_dismiss_task: Option<Task<()>>,
    pub provenance_popover_open: bool,
    pub blur_unwatched_spoilers: bool,
    pub revealed_spoiler_keys: HashSet<String>,
    pub channel_tab: ChannelLibraryTab,
    pub watch_history: HashMap<String, WatchProgress>,
    pub downloads: HashMap<String, ActiveDownload>,
    pub notice: Option<DownloadNotice>,
    notice_dismiss_task: Option<Task<()>>,
    error_dismiss_task: Option<Task<()>>,
    pub global: GlobalSearch,
    pub source_search: SourceSearchState,
    pub unified_search: UnifiedSearchState,
    pub shelf: ShelfState,
    pub visited_shelves: Vec<VisitedShelf>,
    pub synced_album_art: HashMap<String, String>,
    pub jobs: Vec<AcquireJob>,
    pub music_queue: MusicQueue,
    pub music_audio: MusicAudio,
    pub music_state: PlayerState,
    pub music_seek: Option<(Entity<SliderState>, Subscription)>,
    pub mini_corner: MiniCorner,
    pub mini_pos: Option<(f32, f32)>,
    pub mini_drag_start_anchor: Option<(f32, f32)>,
    pub mini_drag_last_pos: Option<(f32, f32, Instant)>,
    pub mini_drag_vel: (f32, f32),
    mini_glide_task: Option<Task<()>>,
    pub music_dock_drag_start: Option<Point<Pixels>>,
    pub music_dock_dragged: bool,
    pub music_dragging: Option<f32>,
    pub scrub_drag_active: bool,
    pub scrub_drag_anchor_x: f32,
    pub scrub_drag_anchor_secs: f32,
    pub scrub_track_width: f32,
    pub scrub_fine_jog: bool,
    pub scrub_track_bounds: Arc<parking_lot::Mutex<(f32, f32)>>,
    pub scrub_pre_drag_pos_ms: u64,
    pub scrub_undo_pos_ms: Option<u64>,
    scrub_undo_task: Option<Task<()>>,
    music_tick: Option<Task<()>>,
    last_music_saved: Instant,
    pending_watch: Option<Entry>,
    pending_add_url: Option<String>,
    jobs_poll: Option<Task<()>>,
    pub(crate) had_active_jobs: bool,
    start: Option<Task<()>>,
    player_events: Option<Subscription>,
    _worker: Task<()>,
    _urls: Task<()>,
    _updates: Task<()>,
    _search: Subscription,
    _track_filter: Subscription,
    _discover_follow: Subscription,
    _discover_music: Subscription,
    _pair_code_sub: Subscription,
    _recovery_phrase_sub: Subscription,
    _rename_writer_sub: Subscription,
}

/// The row that counts out of several for one title: the last watched one. A row at 0 is one of a copy that never
/// started, so it does not hide a place in another copy.
pub fn last_of<'a>(rows: impl IntoIterator<Item = &'a WatchProgress>) -> Option<&'a WatchProgress> {
    rows.into_iter().max_by_key(|p| (p.position_ms > 0, p.updated_at, p.position_ms, &p.entry_key))
}

/// The row of an entry: the last watched one of its key or its title. Every stream and every copy of a title has a key
/// of its own.
pub fn watch_progress_for<'a>(
    history: &'a HashMap<String, WatchProgress>,
    entry: &Entry,
) -> Option<&'a WatchProgress> {
    entry_row(history, entry, last_watched(history, &entry.id))
}

/// `watch_progress_for`, for a caller that has the last watched row of the title.
pub fn entry_row<'a>(
    history: &'a HashMap<String, WatchProgress>,
    entry: &Entry,
    title: Option<&'a WatchProgress>,
) -> Option<&'a WatchProgress> {
    last_of(history.get(&entry.key).into_iter().chain(title)).or_else(|| history.get(&entry.id))
}

/// The last watched row of a film or an episode. Only an IMDb id names one: two clips can have the same id.
pub fn last_watched<'a>(history: &'a HashMap<String, WatchProgress>, id: &str) -> Option<&'a WatchProgress> {
    normalize_imdb_code(id)?;
    last_of(history.values().filter(|p| p.id == id))
}

/// The `source_kind` of an entry that is made from a history row. The engine does not know its key, so it is looked up
/// again before it plays.
pub const HISTORY_KIND: &str = "history";

/// Where a title starts again: 0 when it is hardly begun or nearly finished.
pub fn resume_ms(prog: &WatchProgress) -> u64 {
    if prog.duration_ms == 0 || prog.position_ms < 15_000 {
        return 0;
    }
    let ratio = prog.position_ms as f64 / prog.duration_ms as f64;
    if (0.03..0.93).contains(&ratio) {
        prog.position_ms
    } else {
        0
    }
}

/// Where a title was left, and the key of the copy it was saved for. Taken at the click, because the history can change
/// while a stream is looked up.
pub struct Place {
    key: String,
    ms: u64,
}

impl Place {
    pub fn of(prog: &WatchProgress) -> Option<Self> {
        let ms = resume_ms(prog);
        (ms > 0).then(|| Self { key: prog.entry_key.clone(), ms })
    }

    /// The start position for `entry`, and whether it was saved for another copy.
    pub fn start(place: Option<&Self>, entry: &Entry) -> (u64, bool) {
        place.map_or((0, false), |p| (p.ms, p.key != entry.key))
    }

    /// Where a TV starts `entry`. A TV does not check a place against the length of the file, so it starts another copy
    /// at the beginning.
    pub fn on_tv(place: Option<&Self>, entry: &Entry) -> u64 {
        let (ms, other_copy) = Self::start(place, entry);
        if other_copy { 0 } else { ms }
    }
}

fn normalize_loaded_watch_history(
    raw: HashMap<String, WatchProgress>,
) -> HashMap<String, WatchProgress> {
    let mut out: HashMap<String, WatchProgress> = HashMap::with_capacity(raw.len());
    for (map_key, mut prog) in raw {
        let canonical = if !prog.entry_key.trim().is_empty() {
            prog.entry_key.trim().to_string()
        } else {
            map_key.trim().to_string()
        };
        if canonical.is_empty() {
            continue;
        }
        if prog.id.trim().is_empty() {
            prog.id = map_key.trim().to_string();
        }
        prog.entry_key = canonical.clone();
        prog.updated_at = normalize_ts_ms(prog.updated_at);
        let replace = out
            .get(&canonical)
            .is_none_or(|cur| prog.updated_at >= cur.updated_at);
        if replace {
            out.insert(canonical, prog);
        }
    }
    out
}

fn load_watch_history(dir: &Path) -> HashMap<String, WatchProgress> {
    normalize_loaded_watch_history(personal_files::load_file(&dir.join("watch-history.json")).unwrap_or_default())
}

fn save_watch_history(dir: &Path, map: &HashMap<String, WatchProgress>) {
    let _ = personal_files::save_file(&dir.join("watch-history.json"), map);
}

/// Applies the merge plan that was made for `sent`, the watch rows of the snapshot. A row that was watched here since
/// then stays. Returns whether anything changed.
fn apply_watch_plan(history: &mut HashMap<String, WatchProgress>, plan: AccountWatchHistoryPlan, sent: &Value) -> bool {
    let mut changed = false;
    for item in plan.put {
        if item.entry_key.is_empty() || item.duration_ms == 0 {
            continue;
        }
        let updated_at = normalize_ts_ms(item.updated_at);
        if history.get(&item.entry_key).is_some_and(|cur| normalize_ts_ms(cur.updated_at) > updated_at) {
            continue;
        }
        let prev = history
            .get(&item.entry_key)
            .or_else(|| (!item.id.is_empty()).then(|| history.get(&item.id)).flatten())
            .or_else(|| last_watched(history, &item.id))
            .cloned();
        if !item.id.is_empty() && item.id != item.entry_key {
            history.remove(&item.id);
        }
        history.insert(
            item.entry_key.clone(),
            WatchProgress {
                entry_key: item.entry_key,
                id: item.id,
                position_ms: item.position_ms,
                duration_ms: item.duration_ms,
                updated_at,
                title: prev.as_ref().and_then(|p| p.title.clone()),
                media_type: prev.as_ref().and_then(|p| p.media_type.clone()),
                genres: prev.as_ref().map(|p| p.genres.clone()).unwrap_or_default(),
                year: prev.as_ref().and_then(|p| p.year),
            },
        );
        changed = true;
    }
    for key in plan.remove {
        if history.get(&key).is_some_and(|p| personal_files::unchanged(sent, &key, p.updated_at)) {
            history.remove(&key);
            changed = true;
        }
    }
    changed
}

/// Adds what the plain files hold to what is in memory. The newer watch entry of a title stays.
fn add_saved_history(dir: &Path, watch: &mut HashMap<String, WatchProgress>, shelves: &mut Vec<VisitedShelf>) {
    for (key, progress) in load_watch_history(dir) {
        if watch.get(&key).is_none_or(|cur| cur.updated_at < progress.updated_at) {
            watch.insert(key, progress);
        }
    }
    for shelf in load_visited_shelves(dir) {
        if !shelves.iter().any(|s| s.peer.eq_ignore_ascii_case(&shelf.peer)) {
            shelves.push(shelf);
        }
    }
}

/// Whether the engine folder, or a folder of an older version, holds a vault.
fn vault_on_disk(tracker: &str) -> AccountStorage {
    let trackers = DATA_DIR.join("trackers");
    let older = [tracker, "linked", "default", "local", "desktop"].into_iter().filter(|name| !name.is_empty());
    let found: Vec<AccountStorage> = std::iter::once(node_storage_dir())
        .chain(older.map(|name| trackers.join(name)))
        .map(|dir| vault_storage(&dir))
        .collect();
    [AccountStorage::Present, AccountStorage::Unreadable]
        .into_iter()
        .find(|kind| found.contains(kind))
        .unwrap_or(AccountStorage::Absent)
}

/// The engine's word on the vault, and the vault file on disk.
async fn vault_evidence(tracker: &str) -> (Result<VaultStatus, String>, AccountStorage) {
    let status = match worker() {
        Ok(w) => w.vault_status().await,
        Err(err) => Err(err),
    };
    (status, vault_on_disk(tracker))
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum DesktopSearchTab {
    #[default]
    All,
    MoviesTv,
    Videos,
    Creators,
    Library,
    More,
}

impl PearTube {
    pub fn run_search_query(&mut self, raw: String, allow_autocorrect: bool, cx: &mut Context<Self>) {
        let q = raw.trim().to_string();
        if q.is_empty() {
            return;
        }
        self.detail = None;
        self.room = Room::Search;
        self.search_tab = DesktopSearchTab::All;
        self.run_search_query_in_place(q, allow_autocorrect, cx);
    }

    pub fn run_search_query_in_place(&mut self, raw: String, allow_autocorrect: bool, cx: &mut Context<Self>) {
        let q = raw.trim().to_string();
        if q.is_empty() {
            return;
        }
        self.search_corrected_from = None;
        self.search_effective_query = q.clone();
        self.search_spell_seq = self.search_spell_seq.wrapping_add(1);
        let seq = self.search_spell_seq;

        let should_spellcheck =
            allow_autocorrect && !self.is_p2p_only_metadata() && q.len() >= 4 && !q.starts_with('@');
        if !should_spellcheck {
            self.dispatch_search_backends(q, cx);
            return;
        }
        cx.notify();
        let probe_q = q.clone();
        cx.spawn(async move |this, cx| {
            let corrected = run_blocking(move || crate::api::fetch_spelling_correction(&probe_q))
                .await
                .ok()
                .flatten();
            let _ = this.update(cx, |this, cx| {
                if this.search_spell_seq != seq {
                    return;
                }
                if let Some(fixed) = corrected {
                    this.search_corrected_from = Some(q);
                    this.search_effective_query = fixed.clone();
                    this.dispatch_search_backends(fixed, cx);
                } else {
                    this.dispatch_search_backends(q, cx);
                }
            });
        })
        .detach();
    }

    fn dispatch_search_backends(&mut self, q: String, cx: &mut Context<Self>) {
        self.search_global(q.clone(), cx);
        self.search_sources(q.clone(), cx);
        self.search_discover_videos(q.clone(), cx);
        self.search_external_catalog(q.clone(), cx);
        self.search_unified_external(q.clone(), cx);
        self.load_music_discover(self.discover_music_mood.clone(), q, None, cx);
        cx.notify();
    }

    pub(crate) fn handle_search_enter(&mut self, raw: &str, window: &mut Window, cx: &mut Context<Self>) {
        let in_cmdk = self.cmdk_open;
        let trimmed = raw.trim();
        if let Some(target) = unwrap_peartube_add(trimmed) {
            self.cmdk_open = false;
            self.search.update(cx, |inp, cx| inp.set_value("", window, cx));
            self.open_add_modal_with_url(target, window, cx);
        } else if let Some(src) = detect_direct_video_url(trimmed) {
            self.cmdk_open = false;
            let url = trimmed.to_string();
            self.search.update(cx, |inp, cx| inp.set_value("", window, cx));
            self.open_external_video(url, Some(src.to_string()), false, window, cx);
        } else if is_web_url(trimmed) {
            self.cmdk_open = false;
            let url = trimmed.to_string();
            self.search.update(cx, |inp, cx| inp.set_value("", window, cx));
            self.open_add_modal_with_url(url, window, cx);
        } else {
            let is_key = trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit());
            if trimmed.to_ascii_lowercase().starts_with("peartube:") || is_key {
                self.cmdk_open = false;
                let uri = trimmed.to_string();
                self.search.update(cx, |inp, cx| inp.set_value("", window, cx));
                self.open_uri_or_key(uri, cx);
            } else if !trimmed.is_empty() {
                if in_cmdk {
                    // Stay inside the Command Island and show live Music, Movies, Videos & Library results!
                    self.run_search_query_in_place(trimmed.to_string(), true, cx);
                } else {
                    self.cmdk_open = false;
                    self.detail = None;
                    self.room = Room::Search;
                    self.run_search_query(trimmed.to_string(), true, cx);
                }
            }
        }
    }
}

struct AppInputs {
    search: Entity<InputState>,
    search_sub: Subscription,
    track_filter: Entity<InputState>,
    track_filter_sub: Subscription,
    liked_filter: Entity<InputState>,
    liked_filter_sub: Subscription,
    ext_channel_filter: Entity<InputState>,
    ext_channel_filter_sub: Subscription,
    discover_follow_input: Entity<InputState>,
    discover_follow_sub: Subscription,
    discover_music_input: Entity<InputState>,
    discover_music_sub: Subscription,
    cinema_search_input: Entity<InputState>,
    cinema_search_sub: Subscription,
    pair_code_input: Entity<InputState>,
    pair_code_sub: Subscription,
    recovery_phrase_input: Entity<InputState>,
    recovery_phrase_sub: Subscription,
    rename_writer_input: Entity<InputState>,
    rename_writer_sub: Subscription,
}

impl PearTube {
    fn build_app_inputs(window: &mut Window, cx: &mut Context<Self>) -> AppInputs {
        let search = cx.new(|cx| InputState::new(window, cx).placeholder("Search — e.g. Blue Train"));
        let search_sub = cx.subscribe_in(&search, window, |this, state, event: &InputEvent, window, cx| match event {
            InputEvent::Change => {
                let val = state.read(cx).value().to_string();
                let trimmed = val.trim();
                if this.cmdk_open {
                    if trimmed.chars().count() >= 2
                        && !is_web_url(trimmed)
                        && !trimmed.to_ascii_lowercase().starts_with("peartube:")
                    {
                        this.run_search_query_in_place(trimmed.to_string(), false, cx);
                    }
                } else if !trimmed.is_empty() {
                    this.detail = None;
                    this.room = Room::Search;
                }
                cx.notify();
            }
            InputEvent::PressEnter { .. } => {
                let raw = state.read(cx).value().to_string();
                this.handle_search_enter(&raw, window, cx);
            }
            _ => {}
        });

        let track_filter = cx.new(|cx| InputState::new(window, cx).placeholder("Filter tracks…"));
        let track_filter_sub = cx.subscribe_in(&track_filter, window, |_this, _, event: &InputEvent, _, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        });

        let liked_filter = cx.new(|cx| InputState::new(window, cx).placeholder("Filter liked songs…"));
        let liked_filter_sub = cx.subscribe_in(&liked_filter, window, |_this, _, event: &InputEvent, _, cx| {
            if matches!(event, InputEvent::Change) {
                cx.notify();
            }
        });

        let ext_channel_filter =
            cx.new(|cx| InputState::new(window, cx).placeholder("Filter channel videos…"));
        let ext_channel_filter_sub =
            cx.subscribe_in(&ext_channel_filter, window, |_this, _, event: &InputEvent, _, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            });

        let discover_follow_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Search creators (@veritasium, 3Blue1Brown) or paste a channel / video URL")
        });
        let discover_follow_sub = cx.subscribe_in(
            &discover_follow_input,
            window,
            |this, state, event: &InputEvent, window, cx| match event {
                InputEvent::Change => {
                    let raw = state.read(cx).value().to_string();
                    this.trigger_creator_typeahead(raw, cx);
                }
                InputEvent::PressEnter { .. } => {
                    this.submit_discover_follow_input(window, cx);
                }
                _ => {}
            },
        );

        let discover_music_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Search artists, albums, or songs to preview & discover…")
        });
        let discover_music_sub = cx.subscribe_in(
            &discover_music_input,
            window,
            |this, _, event: &InputEvent, _, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.search_music_discover_input(cx);
                }
            },
        );

        let cinema_search_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Search movies or series (e.g. Dune, Breaking Bad)…")
        });
        let cinema_search_sub = cx.subscribe_in(
            &cinema_search_input,
            window,
            |this, _, event: &InputEvent, _, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.submit_cinema_search(cx);
                }
            },
        );

        let pair_code_input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Paste peartube://pair/… link or PT-… invite code")
        });
        let pair_code_sub = cx.subscribe_in(
            &pair_code_input,
            window,
            |this, _, event: &InputEvent, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.submit_pair_join(window, cx);
                }
            },
        );

        let recovery_phrase_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("Enter your 12-word recovery phrase")
        });
        let recovery_phrase_sub = cx.subscribe_in(
            &recovery_phrase_input,
            window,
            |this, _, event: &InputEvent, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.submit_recovery_phrase_link(window, cx);
                }
            },
        );

        let rename_writer_input = cx.new(|cx| {
            InputState::new(window, cx).placeholder("Device name (e.g. Living Room Mac)")
        });
        let rename_writer_sub = cx.subscribe_in(
            &rename_writer_input,
            window,
            |this, _, event: &InputEvent, window, cx| {
                if matches!(event, InputEvent::PressEnter { .. }) {
                    this.confirm_rename_writer(window, cx);
                }
            },
        );

        AppInputs {
            search,
            search_sub,
            track_filter,
            track_filter_sub,
            liked_filter,
            liked_filter_sub,
            ext_channel_filter,
            ext_channel_filter_sub,
            discover_follow_input,
            discover_follow_sub,
            discover_music_input,
            discover_music_sub,
            cinema_search_input,
            cinema_search_sub,
            pair_code_input,
            pair_code_sub,
            recovery_phrase_input,
            recovery_phrase_sub,
            rename_writer_input,
            rename_writer_sub,
        }
    }

    pub fn new(url_rx: UnboundedReceiver<String>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let settings = Settings::load();
        let initial_vault_locked =
            settings.is_onboarded() && vault_on_disk(&settings.tracker) == AccountStorage::Present;
        let (watch_history, visited_shelves) = if initial_vault_locked {
            (HashMap::new(), Vec::new())
        } else {
            (load_watch_history(&DATA_DIR), load_visited_shelves(&DATA_DIR))
        };
        let (liked_songs, recent_songs) = load_song_lists(&DATA_DIR);
        let music_queue = MusicQueue::load();
        let inputs = Self::build_app_inputs(window, cx);
        let screen = if !settings.is_onboarded() { Screen::Welcome } else { Screen::List };
        peartube::keychain::configure_main_window_metal_memory();
        let window_activation_sub = cx.observe_window_activation(window, |this, window, cx| {
            if window.is_window_active() {
                this.idle_trim_task = None;
                this.prefetch_visible_room_art(cx);
            } else {
                this.schedule_idle_memory_trim(cx);
            }
        });

        let (status_poll_wake, status_poll_wake_rx) = futures_channel::mpsc::unbounded();
        let (window_shown, window_shown_rx) = futures_channel::mpsc::unbounded();
        let app = cx.weak_entity();
        let window_visibility_sub = window.observe_window_visibility(move |visibility, _, cx| {
            let visible = visibility.is_visible();
            let _ = app.update(cx, |this, _| this.window_visible = visible);
            if visible {
                let _ = window_shown.unbounded_send(());
            }
        });

        PearTube {
            settings,
            status: None,
            identity: None,
            vault: VaultStatus {
                configured: initial_vault_locked,
                locked: initial_vault_locked,
                ..VaultStatus::default()
            },
            vault_epoch: 0,
            vault_busy: false,
            vault_error: None,
            vault_unknown: false,
            vault_notice_due: false,
            account_sync: AccountSyncStatus::default(),
            pair_status: PairStatus::default(),
            pair_busy: false,
            pair_error: None,
            pair_code_input: inputs.pair_code_input,
            recovery_phrase_input: inputs.recovery_phrase_input,
            rename_writer_target: None,
            rename_writer_input: inputs.rename_writer_input,
            pending_local_migration: None,
            onboarding_phrase: None,
            onboarding_phrase_confirmed: false,
            welcome_mode: WelcomeMode::Choice,
            settings_link_open: false,
            settings_link_fallback: false,
            pair_ttl_tick: None,
            last_watch_sync: HashMap::new(),
            last_music_account_sync: None,
            applied_access_keys: HashSet::new(),
            account_syncing: false,
            watch_cleared_at: 0,
            history_loaded: !initial_vault_locked,
            sealed_keys: HashSet::new(),
            account_links: 0,
            accounts_left: 0,
            switching: false,
            returning: false,
            account_asked: false,
            records_wait: None,
            records_stuck: String::new(),
            account_writes: AccountWrites::default(),
            last_synced_slsk_sig: String::new(),
            entries: Vec::new(),
            catalog: Catalog::default(),
            error: None,
            screen,
            room: Room::Home,
            detail: None,
            main_scroll_handle: ScrollHandle::new(),
            listen_saved_only: false,
            watch_saved_only: false,
            watch_source_filter: None,
            last_room_was_watch: false,
            track_sort: (TrackSortCol::Order, true),
            track_durations: HashMap::new(),
            track_filter: inputs.track_filter,
            net_down_hist: VecDeque::with_capacity(40),
            net_up_hist: VecDeque::with_capacity(40),
            net_phase: 0.6,
            _net_poll: cx.spawn(async move |this, cx| poll_network_status(this, status_poll_wake_rx, cx).await),
            status_poll_wake,
            artist_show_all: HashSet::new(),
            add_modal: None,
            cast_modal: None,
            cast: CastStatus::default(),
            chromecast_devices: Vec::new(),
            chromecast_status: crate::api::ChromecastStatus::default(),
            chromecast_scanning: false,
            search: inputs.search,
            discover_tab: DiscoverTab::All,
            discover_follow_input: inputs.discover_follow_input,
            discover_suggestions: Vec::new(),
            discover_suggest_busy: false,
            discover_suggest_seq: 0,
            discover_music_input: inputs.discover_music_input,
            discover_music_mood: "featured".to_string(),
            discover_music_query: String::new(),
            discover_music_artist_focus: None,
            discover_music: None,
            discover_music_loading: false,
            discover_music_seq: 0,
            discover_song_streaming_id: None,
            discover_song_stream_seq: 0,
            listen_discover_mode: false,
            discover_creators: Vec::new(),
            discover_feed: None,
            discover_browse: None,
            discover_loading: false,
            discover_follow_busy: false,
            discover_error: None,
            discover_source_filter: None,
            discover_creator_filter: None,
            discover_active_topic: None,
            discover_thumbs: HashMap::new(),
            discover_thumbs_bytes: 0,
            discover_thumbs_touched: HashMap::new(),
            discover_thumbs_seq: 0,
            discover_thumbs_pending: HashSet::new(),
            discover_thumbs_failed: HashMap::new(),
            last_scroll_prefetch: None,
            _window_activation_sub: window_activation_sub,
            _window_visibility_sub: window_visibility_sub,
            window_visible: true,
            library_revision: 0,
            idle_trim_task: None,
            discover_clear_input: false,
            ext_video_url: String::new(),
            ext_video: None,
            ext_video_loading: false,
            ext_video_error: None,
            ext_video_quality: None,
            ext_video_desc_expanded: false,
            ext_video_return_channel: None,
            ext_video_seq: 0,
            ext_channel: None,
            ext_channel_loading: false,
            ext_channel_loading_more: false,
            ext_channel_error: None,
            ext_channel_tab: "videos".to_string(),
            ext_channel_sort: ChannelSort::Newest,
            ext_channel_filter: inputs.ext_channel_filter,
            _ext_channel_filter: inputs.ext_channel_filter_sub,
            ext_channel_seq: 0,
            search_video_browse_query: String::new(),
            search_video_browse: None,
            search_video_browse_loading: false,
            search_video_browse_seq: 0,
            search_tab: DesktopSearchTab::All,
            search_effective_query: String::new(),
            search_corrected_from: None,
            search_spell_seq: 0,
            external_catalog: ExternalCatalogState::default(),
            sources_picker: None,
            external_play_busy: false,
            external_cast_busy: false,
            video_queue: Vec::new(),
            video_queue_index: None,
            video_queue_shuffle: false,
            video_queue_label: String::new(),
            video_queue_play_seq: 0,
            watched_discover_urls: HashSet::new(),
            last_prewarmed_queue_id: None,
            cinema_search_input: inputs.cinema_search_input,
            _cinema_search_sub: inputs.cinema_search_sub,
            floating_pip: None,
            minimized_video: None,
            player_observer: None,
            bank: Bank {
                selected: soundfont::path().is_some(),
                busy: false,
                error: None,
                task: None,
            },
            selected_seasons: HashMap::new(),
            hood_open: false,
            hood_engine_open: false,
            rail_hovered: false,
            menu_drawer_open: false,
            cmdk_open: false,
            home_hero_index: 0,
            home_scope: HomeScope::All,
            liked_songs,
            recent_songs,
            liked_filter: inputs.liked_filter,
            _liked_filter: inputs.liked_filter_sub,
            liked_sort: LikedSort::Recent,
            liked_undo: None,
            liked_undo_dismiss_task: None,
            provenance_popover_open: false,
            blur_unwatched_spoilers: false,
            revealed_spoiler_keys: HashSet::new(),
            channel_tab: ChannelLibraryTab::All,
            watch_history,
            downloads: HashMap::new(),
            notice: None,
            notice_dismiss_task: None,
            error_dismiss_task: None,
            global: GlobalSearch::default(),
            source_search: SourceSearchState::default(),
            unified_search: UnifiedSearchState::default(),
            shelf: ShelfState::default(),
            visited_shelves,
            synced_album_art: HashMap::new(),
            jobs: Vec::new(),
            music_queue,
            music_audio: MusicAudio::default(),
            music_state: PlayerState::default(),
            music_seek: None,
            mini_corner: MiniCorner::BottomRight,
            mini_pos: None,
            mini_drag_start_anchor: None,
            mini_drag_last_pos: None,
            mini_drag_vel: (0.0, 0.0),
            mini_glide_task: None,
            music_dock_drag_start: None,
            music_dock_dragged: false,
            music_dragging: None,
            scrub_drag_active: false,
            scrub_drag_anchor_x: 0.0,
            scrub_drag_anchor_secs: 0.0,
            scrub_track_width: 480.0,
            scrub_fine_jog: false,
            scrub_track_bounds: Arc::new(parking_lot::Mutex::new((0.0, 480.0))),
            scrub_pre_drag_pos_ms: 0,
            scrub_undo_pos_ms: None,
            scrub_undo_task: None,
            music_tick: None,
            last_music_saved: Instant::now(),
            pending_watch: None,
            pending_add_url: None,
            jobs_poll: None,
            had_active_jobs: false,
            start: None,
            player_events: None,
            _worker: cx.spawn(async move |this, cx| follow(this, window_shown_rx, cx).await),
            _urls: cx.spawn(async move |this, cx| follow_urls(this, url_rx, cx).await),
            _updates: cx.spawn(async move |this, cx| follow_updates(this, cx).await),
            _search: inputs.search_sub,
            _track_filter: inputs.track_filter_sub,
            _discover_follow: inputs.discover_follow_sub,
            _discover_music: inputs.discover_music_sub,
            _pair_code_sub: inputs.pair_code_sub,
            _recovery_phrase_sub: inputs.recovery_phrase_sub,
            _rename_writer_sub: inputs.rename_writer_sub,
        }
    }

    pub fn active_nav_room(&self) -> Room {
        match &self.detail {
            Some(DetailView::Album(_))
            | Some(DetailView::Artist(_))
            | Some(DetailView::Playing) => Room::Listen(ListenTab::ForYou),
            Some(DetailView::Title(_)) | Some(DetailView::CatalogShelf(_)) => {
                Room::Watch(WatchKind::All)
            }
            Some(DetailView::Channel(_)) => Room::Home,
            Some(DetailView::CatalogTitle(_, _))
            | Some(DetailView::ExternalVideo(_))
            | Some(DetailView::CreatorChannel { .. })
            | Some(DetailView::Shelf(_)) => Room::Discover,
            None => self.room.clone(),
        }
    }

    pub fn api_client(&self) -> Option<ApiClient> {
        let base = self
            .status
            .as_ref()
            .and_then(|s| s.api_url.as_ref())
            .cloned()
            .unwrap_or_default();
        self.status.as_ref().map(|_| ApiClient::local_ipc(base))
    }

    pub fn is_p2p_only_metadata(&self) -> bool {
        self.settings.private_routing || self.settings.p2p_only_metadata
    }

    pub(crate) fn is_thumb_recently_failed(&self, key: &str) -> bool {
        self.discover_thumbs_failed
            .get(key)
            .is_some_and(|at| at.elapsed() < Duration::from_secs(10))
    }

    pub(crate) fn mark_thumb_failed(&mut self, key: String) {
        self.discover_thumbs_failed.insert(key, Instant::now());
    }

    fn active_pinned_thumbs(&self) -> HashSet<String> {
        let mut pinned = HashSet::new();
        let mut pin = |s: &str| {
            if !s.is_empty() {
                pinned.insert(s.to_string());
            }
        };
        if let Some(cur) = self.music_queue.current()
            && let Some(key) = album_cover_key(&cur.artist, &cur.album)
        {
            pin(&key);
        }
        match &self.detail {
            Some(DetailView::CatalogTitle(imdb, _)) => {
                pin(&format!("poster:{imdb}"));
                pin(&format!("backdrop:{imdb}"));
                pin(&format!("logo:{imdb}"));
                for it in &self.external_catalog.detail_similar {
                    pin(&format!("poster:{}", it.imdb_id));
                }
            }
            Some(DetailView::Title(t_key)) => {
                if let Some(tile) = self
                    .catalog
                    .movies
                    .iter()
                    .chain(self.catalog.series.iter())
                    .find(|t| &t.key == t_key)
                    && let Some(imdb) = tile.imdb.as_deref()
                {
                    pin(&format!("poster:{imdb}"));
                    pin(&format!("backdrop:{imdb}"));
                    pin(&format!("logo:{imdb}"));
                }
                for it in &self.external_catalog.detail_similar {
                    pin(&format!("poster:{}", it.imdb_id));
                }
            }
            Some(DetailView::Album(a_key)) => {
                if let Some(alb) = self.catalog.album_by_key(a_key)
                    && let Some(key) = album_cover_key(&alb.artist, &alb.album)
                {
                    pin(&key);
                }
            }
            Some(DetailView::CreatorChannel { .. }) => {
                if let Some(ch) = self.ext_channel.as_ref() {
                    pin(&ch.creator.avatar);
                    pin(&ch.creator.banner);
                    for it in ch.items.iter().take(16) {
                        pin(&it.thumbnail);
                    }
                }
            }
            Some(DetailView::ExternalVideo(_)) => {
                if let Some(v) = self.ext_video.as_ref() {
                    pin(&v.thumbnail);
                    pin(&v.creator.avatar);
                    for it in v.related.iter().take(12) {
                        pin(&it.thumbnail);
                    }
                }
            }
            _ => match &self.room {
                Room::Home => {
                    if let Some(hero_imdb) = self.active_home_hero_imdb() {
                        pin(&format!("backdrop:{hero_imdb}"));
                        pin(&format!("logo:{hero_imdb}"));
                        pin(&format!("poster:{hero_imdb}"));
                    }
                    for shelf in self
                        .external_catalog
                        .because_you_watched_shelves
                        .iter()
                        .chain(self.external_catalog.home_shelves.iter())
                        .filter(|s| !s.visible_items.is_empty())
                    {
                        for it in shelf.visible_items.iter().take(12) {
                            pin(&format!("poster:{}", it.imdb_id));
                        }
                    }
                    if let Some(dm) = self.discover_music.as_ref() {
                        for s in dm.songs.iter().take(12) {
                            pin(&s.art_url);
                        }
                    }
                }
                Room::Watch(kind) => {
                    let off_y: f32 = self.main_scroll_handle.offset().y.into();
                    let approx_shelf = ((-off_y).max(0.0) / 330.0) as usize;
                    let start = approx_shelf.saturating_sub(1);
                    let shelves = match kind {
                        WatchKind::Movies => &self.external_catalog.movie_shelves,
                        WatchKind::Series => &self.external_catalog.series_shelves,
                        _ => &self.external_catalog.home_shelves,
                    };
                    for shelf in shelves
                        .iter()
                        .filter(|s| !s.visible_items.is_empty())
                        .skip(start)
                        .take(3)
                    {
                        for it in shelf.visible_items.iter().take(14) {
                            pin(&format!("poster:{}", it.imdb_id));
                        }
                    }
                    for it in self.external_catalog.watch_grid_items.iter().take(24) {
                        pin(&format!("poster:{}", it.imdb_id));
                    }
                }
                Room::Discover => {
                    for c in self.discover_creators.iter().take(16) {
                        pin(&c.avatar);
                    }
                    if let Some(f) = self.discover_feed.as_ref() {
                        for it in f.items.iter().take(16) {
                            pin(&it.thumbnail);
                        }
                    }
                    if let Some(b) = self.discover_browse.as_ref() {
                        for it in b.items.iter().take(16) {
                            pin(&it.thumbnail);
                        }
                    }
                }
                Room::Search => {
                    if let Some(b) = self.search_video_browse.as_ref() {
                        for it in b.items.iter().take(16) {
                            pin(&it.thumbnail);
                        }
                    }
                }
                Room::Listen(_) => {
                    for alb in self.catalog.albums.iter().take(16) {
                        if let Some(key) = album_cover_key(&alb.artist, &alb.album) {
                            pin(&key);
                        }
                    }
                }
                Room::Network(_) => {}
            },
        }
        pinned
    }

    fn recompute_thumb_bytes(&mut self) {
        let mut seen = HashSet::new();
        let mut total = 0usize;
        for img in self.discover_thumbs.values() {
            if seen.insert(img.id) {
                total = total.saturating_add(render_image_bytes(img));
            }
        }
        self.discover_thumbs_bytes = total;
    }

    pub(crate) fn drop_render_images(&self, dropped: Vec<Arc<RenderImage>>, cx: &mut Context<Self>) {
        if dropped.is_empty() {
            return;
        }
        // Defer to the next foreground turn so `App.windows` always contains the active window
        // even when invoked inside a click handler or render pass.
        cx.spawn(async move |_, cx| {
            cx.update(|cx| {
                for img in dropped {
                    cx.drop_image(img, None);
                }
            });
        })
        .detach();
    }

    pub(crate) fn trim_thumb_cache(
        &mut self,
        max_items: usize,
        max_bytes: usize,
        drop_pinned_if_over: bool,
        cx: &mut Context<Self>,
    ) {
        if self.discover_thumbs.len() <= max_items && self.discover_thumbs_bytes <= max_bytes {
            return;
        }
        let pinned = if drop_pinned_if_over {
            HashSet::new()
        } else {
            self.active_pinned_thumbs()
        };
        let mut candidates: Vec<(bool, u64, String)> = self
            .discover_thumbs
            .keys()
            .map(|k| {
                let is_pinned = pinned.contains(k.as_str());
                let seq = self.discover_thumbs_touched.get(k).copied().unwrap_or(0);
                (is_pinned, seq, k.clone())
            })
            .collect();
        // Evict unpinned oldest first; only evict pinned entries when `drop_pinned_if_over`
        // or when still well over the hard byte cap.
        candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

        let mut dropped: Vec<Arc<RenderImage>> = Vec::new();
        for (is_pinned, _, key) in candidates {
            if self.discover_thumbs.len() <= max_items && self.discover_thumbs_bytes <= max_bytes {
                break;
            }
            if is_pinned && !drop_pinned_if_over && self.discover_thumbs_bytes <= max_bytes.saturating_mul(2) {
                break;
            }
            self.discover_thumbs_touched.remove(&key);
            if let Some(evicted) = self.discover_thumbs.remove(&key) {
                let still_aliased = self.discover_thumbs.values().any(|other| other.id == evicted.id);
                if !still_aliased {
                    self.discover_thumbs_bytes =
                        self.discover_thumbs_bytes.saturating_sub(render_image_bytes(&evicted));
                    dropped.push(evicted);
                }
            }
        }
        if !dropped.is_empty() {
            self.recompute_thumb_bytes();
            self.drop_render_images(dropped, cx);
        }
    }

    fn schedule_idle_memory_trim(&mut self, cx: &mut Context<Self>) {
        self.idle_trim_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_secs(60)).await;
            let occluded = peartube::keychain::is_main_window_occluded();
            if !occluded {
                return;
            }
            let _ = this.update(cx, |this, cx| {
                if matches!(this.screen, Screen::Play(_)) {
                    return;
                }
                // Gently trim only off-screen unpinned art when hidden/minimized for > 60s
                // while keeping all Home posters warm so returning never flashes blank cards.
                this.trim_thumb_cache(480, 120 * 1024 * 1024, false, cx);
                cx.notify();
            });
            std::thread::spawn(peartube::worker::release_unused_memory);
        }));
    }

    pub(crate) fn prefetch_visible_room_art(&mut self, cx: &mut Context<Self>) {
        if self.vault.configured && self.vault.locked {
            return;
        }
        match &self.room {
            Room::Home => {
                if let Some(hero_imdb) = self.active_home_hero_imdb() {
                    let hint = self
                        .external_catalog
                        .find_item_by_imdb(&hero_imdb)
                        .and_then(|it| (!it.backdrop.trim().is_empty()).then_some(it.backdrop.clone()));
                    self.prefetch_hero_art(hero_imdb, hint, cx);
                }
                let pairs: Vec<(String, String)> = self
                    .external_catalog
                    .because_you_watched_shelves
                    .iter()
                    .chain(self.external_catalog.home_shelves.iter())
                    .filter(|s| !s.visible_items.is_empty())
                    .flat_map(|s| s.visible_items.iter().take(16))
                    .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                    .collect();
                if !pairs.is_empty() {
                    self.prefetch_catalog_item_posters(&pairs, cx);
                }
                self.prefetch_catalog_posters(cx);
                self.prefetch_album_covers(cx);
                self.prefetch_discover_music_art(cx);
            }
            Room::Watch(kind) => {
                let off_y: f32 = self.main_scroll_handle.offset().y.into();
                let start = ((-off_y).max(0.0) / 330.0) as usize;
                let shelves = match kind {
                    WatchKind::Movies => &self.external_catalog.movie_shelves,
                    WatchKind::Series => &self.external_catalog.series_shelves,
                    _ => &self.external_catalog.home_shelves,
                };
                let pairs: Vec<(String, String)> = shelves
                    .iter()
                    .filter(|s| !s.visible_items.is_empty())
                    .skip(start.saturating_sub(1))
                    .take(6)
                    .flat_map(|s| s.visible_items.iter().take(16))
                    .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                    .collect();
                if !pairs.is_empty() {
                    self.prefetch_catalog_item_posters(&pairs, cx);
                }
                if !self.external_catalog.watch_grid_items.is_empty() {
                    let grid_pairs: Vec<(String, String)> = self
                        .external_catalog
                        .watch_grid_items
                        .iter()
                        .take(36)
                        .map(|it| (it.imdb_id.clone(), it.poster.clone()))
                        .collect();
                    self.prefetch_catalog_item_posters(&grid_pairs, cx);
                }
                self.prefetch_catalog_posters(cx);
            }
            Room::Listen(_) => {
                self.prefetch_album_covers(cx);
                self.prefetch_discover_music_art(cx);
            }
            Room::Discover => {
                self.prefetch_discover_music_art(cx);
            }
            _ => {}
        }
    }

    pub(crate) fn prefetch_discover_music_art(&mut self, cx: &mut Context<Self>) {
        let Some(data) = self.discover_music.as_ref() else {
            return;
        };
        let mut art_urls = Vec::new();
        for a in data.artists.iter().take(24) {
            if !a.art_url.is_empty() {
                art_urls.push(a.art_url.clone());
            }
        }
        for s in data.songs.iter().take(36) {
            if !s.art_url.is_empty() {
                art_urls.push(s.art_url.clone());
            }
        }
        for alb in data.albums.iter().take(24) {
            if !alb.art_url.is_empty() {
                art_urls.push(alb.art_url.clone());
            }
        }
        if !art_urls.is_empty() {
            self.prefetch_external_thumbs(art_urls, cx);
        }
    }

    pub(crate) fn store_thumb(&mut self, key: String, img: Arc<RenderImage>, cx: &mut Context<Self>) {
        const MAX_THUMBS_ITEMS: usize = 800;
        const MAX_THUMBS_BYTES: usize = 160 * 1024 * 1024;
        self.discover_thumbs_failed.remove(&key);
        let already_present = self.discover_thumbs.values().any(|other| other.id == img.id);
        let incoming_bytes = if already_present { 0 } else { render_image_bytes(&img) };

        let mut dropped: Vec<Arc<RenderImage>> = Vec::new();
        if let Some(prev) = self.discover_thumbs.remove(&key)
            && prev.id != img.id
            && !self.discover_thumbs.values().any(|other| other.id == prev.id)
        {
            self.discover_thumbs_bytes =
                self.discover_thumbs_bytes.saturating_sub(render_image_bytes(&prev));
            dropped.push(prev);
        }
        // Pre-upload straight into the Metal SpriteAtlas and free the duplicate CPU BGRA buffer
        // immediately (~100+ MB saved in Malloc Small while keeping every poster instant on GPU).
        cx.preupload_image(&img);
        self.discover_thumbs_seq = self.discover_thumbs_seq.wrapping_add(1);
        self.discover_thumbs_touched.insert(key.clone(), self.discover_thumbs_seq);
        self.discover_thumbs.insert(key, img);
        self.discover_thumbs_bytes = self.discover_thumbs_bytes.saturating_add(incoming_bytes);

        if !dropped.is_empty() {
            self.drop_render_images(dropped, cx);
        }
        if self.discover_thumbs.len() > MAX_THUMBS_ITEMS || self.discover_thumbs_bytes > MAX_THUMBS_BYTES {
            self.trim_thumb_cache(MAX_THUMBS_ITEMS, MAX_THUMBS_BYTES, false, cx);
        }
    }

    pub fn clear_failed_thumbs_and_prefetch(&mut self, cx: &mut Context<Self>) {
        self.discover_thumbs_failed.clear();
        self.prefetch_catalog_posters(cx);
        self.prefetch_album_covers(cx);
    }

    pub fn active_job_count(&self) -> usize {
        self.jobs.iter().filter(|j| j.is_active()).count()
    }

    pub fn failed_job_count(&self) -> usize {
        self.jobs.iter().filter(|j| j.is_failed()).count()
    }

    pub fn merge_job(&mut self, job: AcquireJob) {
        self.jobs.retain(|j| j.job_id != job.job_id);
        self.jobs.insert(0, job);
        self.jobs.sort_by_key(|j| std::cmp::Reverse(j.created.unwrap_or(0)));
    }

    pub fn open_room(&mut self, room: Room, cx: &mut Context<Self>) {
        let entering_discover = matches!(room, Room::Discover | Room::Watch(WatchKind::Creators));
        let entering_video_library = matches!(room, Room::Home | Room::Watch(_));
        let entering_music_library = matches!(room, Room::Home | Room::Listen(_));
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.detail = None;
        let room_changed = self.room != room;
        self.room = room.clone();
        self.screen = Screen::List;
        if matches!(room, Room::Network(_)) {
            let _ = self.status_poll_wake.unbounded_send(());
        }
        if room_changed {
            self.prefetch_visible_room_art(cx);
        }
        if let Room::Watch(ref kind) = room {
            let expected_mt = match kind {
                WatchKind::Movies => Some("movie"),
                WatchKind::Series => Some("series"),
                _ => None,
            };
            if let Some(mt) = expected_mt
                && !self.external_catalog.watch_genre.is_empty()
                && self.external_catalog.watch_genre_media_type != mt
            {
                self.external_catalog.watch_genre.clear();
                self.external_catalog.watch_grid_items.clear();
                self.external_catalog.watch_grid_loading = false;
                self.external_catalog.watch_grid_loading_more = false;
                self.external_catalog.watch_grid_error = None;
            }
        }
        if !(self.vault.configured && self.vault.locked) {
            if entering_video_library {
                self.prefetch_catalog_posters(cx);
                let shelf_kind = match &room {
                    Room::Watch(kind) => kind.clone(),
                    _ => WatchKind::All,
                };
                self.ensure_watch_shelves(&shelf_kind, cx);
            }
            if entering_music_library {
                self.prefetch_album_covers(cx);
            }
        }
        if matches!(room, Room::Home | Room::Listen(_))
            && !self.is_p2p_only_metadata()
            && self.discover_music.is_none()
            && !self.discover_music_loading
        {
            let mood = self.discover_music_mood.clone();
            self.load_music_discover(mood, String::new(), None, cx);
        }
        if entering_discover {
            if self.discover_feed.is_none() && !self.discover_loading {
                self.refresh_discover_feed(false, cx);
            }
            if matches!(room, Room::Discover)
                && self.discover_music.is_none()
                && !self.discover_music_loading
            {
                let mood = self.discover_music_mood.clone();
                self.load_music_discover(mood, String::new(), None, cx);
            }
            if matches!(room, Room::Discover)
                && matches!(self.discover_tab, DiscoverTab::Cinema)
                && !self.external_catalog.loaded
                && !self.external_catalog.loading
            {
                let mt = self.external_catalog.media_type.clone();
                let q = self.external_catalog.query.clone();
                self.load_external_catalog(mt, q, cx);
            }
        }
        cx.notify();
    }

    /// Takes a status reply and redraws only if something on screen shows what changed.
    fn apply_status(&mut self, status: Status, cx: &mut Context<Self>) {
        // These draw the transfer rates and totals, which move on every reply.
        let draws_traffic = !matches!(self.screen, Screen::List)
            || self.hood_open
            || self.menu_drawer_open
            || (self.detail.is_none() && matches!(self.room, Room::Network(_)));
        let redraw = draws_traffic
            || self.status.as_ref().is_none_or(|old| {
                crate::list::total_peers(old) != crate::list::total_peers(&status)
                    || old.writable != status.writable
                    || old.sources != status.sources
                    || old.discovered_sources != status.discovered_sources
            });
        self.record_status_sample(status);
        if redraw {
            cx.notify();
        }
    }

    pub fn record_status_sample(&mut self, status: Status) {
        const MAX_SAMPLES: usize = 40;
        if self.net_down_hist.len() >= MAX_SAMPLES {
            self.net_down_hist.pop_front();
        }
        if self.net_up_hist.len() >= MAX_SAMPLES {
            self.net_up_hist.pop_front();
        }
        self.net_down_hist.push_back(status.down_bps);
        self.net_up_hist.push_back(status.up_bps);
        self.status = Some(status);
    }

    pub fn open_detail(&mut self, detail: DetailView, cx: &mut Context<Self>) {
        self.main_scroll_handle.set_offset(point(px(0.), px(0.)));
        let title_key = match &detail {
            DetailView::Title(key) => Some(key.clone()),
            _ => None,
        };
        self.detail = Some(detail);
        self.provenance_popover_open = false;
        self.revealed_spoiler_keys.clear();
        self.screen = Screen::List;

        if let Some(key) = title_key {
            if let Some(tile) = self.catalog.video_by_key(&key).cloned()
                && tile.kind != crate::catalog::VideoKind::Clip
            {
                let imdb = tile
                    .imdb
                    .as_deref()
                    .and_then(normalize_imdb_code)
                    .unwrap_or_default();
                let mt = if tile.kind == crate::catalog::VideoKind::Series {
                    "series".to_string()
                } else {
                    "movie".to_string()
                };
                let cached_item = (!imdb.is_empty())
                    .then(|| self.external_catalog.find_item_by_imdb(&imdb).cloned())
                    .flatten();
                let genres = cached_item
                    .as_ref()
                    .map(|it| it.genres.clone())
                    .unwrap_or_default();
                let year = tile
                    .year
                    .as_deref()
                    .and_then(|y| y.parse::<u32>().ok())
                    .or_else(|| cached_item.and_then(|it| it.year));
                self.load_similar_titles(imdb, tile.title, mt, genres, year, cx);
            } else {
                self.external_catalog.detail_similar_key.clear();
                self.external_catalog.detail_similar.clear();
                self.external_catalog.detail_similar_loading = false;
                self.external_catalog.detail_similar_seq =
                    self.external_catalog.detail_similar_seq.wrapping_add(1);
            }
        }
        cx.notify();
    }

    pub fn open_channel_library(&mut self, channel_key: String, cx: &mut Context<Self>) {
        let clean = channel_key.trim().to_string();
        if clean.is_empty() {
            return;
        }
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.channel_tab = ChannelLibraryTab::All;
        self.focus_source_bg(clean.clone(), cx);
        self.detail = Some(DetailView::Channel(clean));
        self.screen = Screen::List;
        if !(self.vault.configured && self.vault.locked) {
            self.prefetch_catalog_posters(cx);
            self.prefetch_album_covers(cx);
        }
        cx.notify();
    }

    pub fn channel_display_name(&self, key: &str) -> String {
        if let Some(st) = &self.status {
            if let Some(src) = st.sources.iter().find(|s| s.key.eq_ignore_ascii_case(key)) {
                let alias = src.alias.trim();
                if !alias.is_empty() {
                    return alias.to_string();
                }
                if src.primary || src.writable {
                    return "Your Channel".to_string();
                }
            }
            if let Some(disc) = st
                .discovered_sources
                .iter()
                .find(|d| d.key.eq_ignore_ascii_case(key))
            {
                let title = disc.title.trim();
                if !title.is_empty() {
                    return title.to_string();
                }
            }
        }
        let short: String = key.chars().take(12).collect();
        if key.chars().count() > 12 {
            format!("{short}…")
        } else {
            short
        }
    }

    pub fn close_detail(&mut self, cx: &mut Context<Self>) {
        self.detail = None;
        self.provenance_popover_open = false;
        self.revealed_spoiler_keys.clear();
        cx.notify();
    }

    pub fn focus_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.detail = None;
        self.room = Room::Search;
        window.focus(&self.search.read(cx).focus_handle(cx), cx);
        cx.notify();
    }

    pub fn search_for_artist(&mut self, artist_name: String, window: &mut Window, cx: &mut Context<Self>) {
        let q = artist_name.trim().to_string();
        if q.is_empty() {
            return;
        }
        self.search.update(cx, |inp, cx| inp.set_value(q.clone(), window, cx));
        self.run_search_query(q, true, cx);
    }

    pub fn open_music_artist_page(&mut self, artist_name: String, cx: &mut Context<Self>) {
        let clean = artist_name.trim().to_string();
        if clean.is_empty() {
            return;
        }
        self.detail = None;
        self.room = Room::Listen(ListenTab::Albums);
        self.listen_discover_mode = true;
        let mood = self.discover_music_mood.clone();
        self.load_music_discover(mood, String::new(), Some(clean), cx);
        cx.notify();
    }

    pub fn open_add_modal(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.hood_open = false;
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.cast_modal = None;
        let form = AddModalForm::new(window, cx);
        window.focus(&form.input.read(cx).focus_handle(cx), cx);
        self.add_modal = Some(form);
        self.refresh_jobs(cx);
        cx.notify();
    }

    pub fn open_add_modal_with_url(&mut self, url: String, window: &mut Window, cx: &mut Context<Self>) {
        self.hood_open = false;
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.cast_modal = None;
        let clean = extract_shared_url(&url).unwrap_or_else(|| url.trim().to_string());
        let form = AddModalForm::new(window, cx);
        form.input.update(cx, |inp, cx| inp.set_value(clean.clone(), window, cx));
        window.focus(&form.input.read(cx).focus_handle(cx), cx);
        self.add_modal = Some(form);
        self.refresh_jobs(cx);
        if is_web_url(&clean) {
            self.identify_add_url(clean, cx);
        }
        cx.notify();
    }

    pub fn close_add_modal(&mut self, cx: &mut Context<Self>) {
        self.add_modal = None;
        cx.notify();
    }

    pub fn toggle_add_audio_only(&mut self, checked: bool, cx: &mut Context<Self>) {
        if let Some(form) = &mut self.add_modal {
            form.audio_only = checked;
            cx.notify();
        }
    }

    pub fn identify_add_url(&mut self, url: String, cx: &mut Context<Self>) {
        let trimmed = url.trim().to_string();
        if !is_web_url(&trimmed) {
            return;
        }
        let Some(client) = self.api_client() else {
            if let Some(form) = &mut self.add_modal {
                form.identifying = false;
                form.identified = None;
                form.identified_url = Some(trimmed);
                form.error = Some("Local engine is still starting — wait a moment and try again.".into());
            }
            cx.notify();
            return;
        };
        if let Some(form) = &mut self.add_modal {
            form.identified_url = Some(trimmed.clone());
            form.identifying = true;
            form.identified = None;
            form.error = None;
        }
        cx.notify();

        let target = trimmed.clone();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.identify(&target)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                let Some(form) = &mut this.add_modal else {
                    return;
                };
                if form.identified_url.as_deref() != Some(trimmed.as_str()) {
                    return;
                }
                form.identifying = false;
                match outcome {
                    Ok(info) => {
                        form.audio_only = info.default_audio_only(&trimmed);
                        form.identified = Some(info);
                        form.error = None;
                    }
                    Err(err) => {
                        form.identified = None;
                        form.error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn acquire_identified_url(&mut self, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            if let Some(form) = &mut self.add_modal {
                form.error = Some("Local engine is not ready yet.".into());
            }
            cx.notify();
            return;
        };
        let (url, info, audio_only) = {
            let Some(form) = &mut self.add_modal else {
                return;
            };
            let Some(url) = form.identified_url.clone() else {
                return;
            };
            let Some(info) = form.identified.clone() else {
                return;
            };
            if form.acquiring {
                return;
            }
            form.acquiring = true;
            form.error = None;
            (url, info, form.audio_only)
        };
        cx.notify();

        let title = info.effective_title(&url);
        let id = info.effective_id(&url);
        let page = info.is_page();
        let music = info.music_meta(audio_only, &url);
        let req = AcquireRequest {
            id,
            title: title.clone(),
            url,
            page,
            audio: audio_only,
            music,
        };

        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.acquire(&req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                match outcome {
                    Ok(job) => {
                        if let Some(form) = &mut this.add_modal {
                            form.acquiring = false;
                            form.identified = None;
                            form.identified_url = None;
                            form.identifying = false;
                            form.error = None;
                        }
                        this.jobs.retain(|j| j.job_id != job.job_id);
                        this.jobs.insert(0, job);
                        this.had_active_jobs = true;
                        this.ensure_jobs_poller(cx);
                        this.show_notice(format!("Saving “{title}” to your library…").into(), cx);
                    }
                    Err(err) => {
                        if let Some(form) = &mut this.add_modal {
                            form.acquiring = false;
                            form.error = Some(err.into());
                        } else {
                            this.fail(err, cx);
                        }
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub fn submit_add_modal(&mut self, cx: &mut Context<Self>) {
        let raw = self
            .add_modal
            .as_ref()
            .map(|f| f.input.read(cx).value().trim().to_string())
            .unwrap_or_default();
        let Some(extracted) = extract_shared_url(&raw) else {
            if let Some(f) = &mut self.add_modal {
                f.error = Some("Paste a YouTube, SoundCloud, Rumble, Bandcamp, media, or peartube:// link.".into());
            }
            cx.notify();
            return;
        };
        if is_web_url(&extracted) {
            let already_ready = self.add_modal.as_ref().is_some_and(|f| {
                f.identified_url.as_deref() == Some(extracted.as_str()) && f.identified.is_some()
            });
            if already_ready {
                self.acquire_identified_url(cx);
            } else {
                self.identify_add_url(extracted, cx);
            }
            return;
        }
        self.add_modal = None;
        self.open_uri_or_key(extracted, cx);
    }

    fn apply_jobs_update(&mut self, mut jobs: Vec<AcquireJob>, cx: &mut Context<Self>) -> bool {
        jobs.sort_by_key(|j| std::cmp::Reverse(j.created.unwrap_or(0)));
        let prev_done: HashSet<String> = self
            .jobs
            .iter()
            .filter(|j| j.is_done())
            .map(|j| j.job_id.clone())
            .collect();
        let prev_failed: HashSet<String> = self
            .jobs
            .iter()
            .filter(|j| j.is_failed())
            .map(|j| j.job_id.clone())
            .collect();
        let prev_known: HashSet<String> = self.jobs.iter().map(|j| j.job_id.clone()).collect();

        let newly_done: Vec<&AcquireJob> = jobs
            .iter()
            .filter(|j| {
                j.is_done()
                    && !prev_done.contains(&j.job_id)
                    && (self.had_active_jobs || prev_known.contains(&j.job_id))
            })
            .collect();
        let newly_failed: Vec<&AcquireJob> = jobs
            .iter()
            .filter(|j| {
                j.is_failed()
                    && !prev_failed.contains(&j.job_id)
                    && (self.had_active_jobs || prev_known.contains(&j.job_id))
            })
            .collect();

        let active_now = jobs.iter().any(AcquireJob::is_active);
        let should_refresh_library = !newly_done.is_empty() || (self.had_active_jobs && !active_now);

        if let Some(failed) = newly_failed.first() {
            let title = if failed.title.is_empty() {
                "Download"
            } else {
                failed.title.as_str()
            };
            let reason = failed
                .error
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("Download failed");
            self.clear_saving_notice();
            self.fail(format!("“{title}” failed: {reason}"), cx);
        } else if !newly_done.is_empty() && !active_now {
            let title = newly_done[0].title.as_str();
            let msg = if newly_done.len() == 1 && !title.is_empty() {
                format!("Saved “{title}” to your library.")
            } else {
                format!("Saved {} items to your library.", newly_done.len())
            };
            self.show_notice(msg.into(), cx);
        } else if !active_now && self.had_active_jobs {
            self.clear_saving_notice();
        }

        self.had_active_jobs = active_now;
        self.jobs = jobs;
        if active_now {
            self.ensure_jobs_poller(cx);
        } else {
            self.jobs_poll = None;
        }
        cx.notify();
        should_refresh_library
    }

    fn clear_saving_notice(&mut self) {
        if let Some(notice) = &self.notice {
            let msg = notice.message.as_ref();
            if notice.saved_path.is_none()
                && (msg.starts_with("Saving ") || msg.starts_with("Queuing "))
            {
                self.notice = None;
                self.notice_dismiss_task = None;
            }
        }
    }

    fn on_mirror_queued(&mut self, label: &str, reply: serde_json::Value, cx: &mut Context<Self>) {
        if let Some(job) = parse_mirror_job(&reply) {
            self.merge_job(job);
        }
        self.had_active_jobs = true;
        self.refresh_jobs(cx);
        self.ensure_jobs_poller(cx);
        self.show_notice(format!("Saving “{label}” to your library…").into(), cx);
    }

    pub fn refresh_jobs(&mut self, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.list_jobs()).await;
            let Ok(Ok(jobs)) = res else {
                return;
            };
            let should_refresh_library = this
                .update(cx, |this, cx| this.apply_jobs_update(jobs, cx))
                .unwrap_or(false);
            if should_refresh_library {
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    pub fn ensure_jobs_poller(&mut self, cx: &mut Context<Self>) {
        let _ = self.status_poll_wake.unbounded_send(());
        if self.jobs_poll.is_some() {
            return;
        }
        self.jobs_poll = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(2)).await;
                let client = this
                    .read_with(cx, |this, _| this.api_client())
                    .ok()
                    .flatten();
                let Some(client) = client else {
                    break;
                };
                let res = run_blocking(move || client.list_jobs()).await;
                let Ok(Ok(jobs)) = res else {
                    continue;
                };
                let mut keep_polling = false;
                let mut should_refresh_library = false;
                let updated = this.update(cx, |this, cx| {
                    should_refresh_library = this.apply_jobs_update(jobs, cx);
                    keep_polling = this.had_active_jobs;
                });
                if should_refresh_library {
                    refresh(&this, cx).await;
                }
                if updated.is_err() || !keep_polling {
                    break;
                }
            }
        }));
    }

    pub fn cancel_or_dismiss_job(&mut self, job_id: String, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let id_clone = job_id.clone();
            let _ = run_blocking(move || client.cancel_job(&id_clone)).await;
            let _ = this.update(cx, |this, cx| {
                this.jobs.retain(|j| j.job_id != job_id || j.is_active());
                this.refresh_jobs(cx);
            });
        })
        .detach();
    }

    pub fn retry_job(&mut self, job_id: String, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let id_clone = job_id.clone();
            let res = run_saving(writing, move || client.retry_job(&id_clone)).await;
            let _ = this.update(cx, |this, cx| match res {
                Ok(Ok(job)) => {
                    let title = if job.title.is_empty() { "download".to_string() } else { job.title.clone() };
                    this.merge_job(job);
                    this.show_notice(SharedString::from(format!("Resuming {title}…")), cx);
                    this.refresh_jobs(cx);
                }
                Ok(Err(err)) => {
                    this.show_notice(SharedString::from(format!("Retry failed: {err}")), cx);
                }
                Err(err) => {
                    this.show_notice(SharedString::from(format!("Retry failed: {err}")), cx);
                }
            });
        })
        .detach();
    }

    pub fn show_notice(&mut self, message: SharedString, cx: &mut Context<Self>) {
        self.show_download_notice(message, None, cx);
    }

    pub fn show_download_notice(
        &mut self,
        message: SharedString,
        saved_path: Option<PathBuf>,
        cx: &mut Context<Self>,
    ) {
        let persistent = saved_path.is_none() && is_persistent_notice(message.as_ref());
        self.notice = Some(DownloadNotice { message, saved_path });
        self.notice_dismiss_task = None;
        if !persistent {
            self.notice_dismiss_task = Some(cx.spawn(async move |this, cx| {
                cx.background_executor()
                    .timer(Duration::from_millis(NOTICE_AUTO_DISMISS_MS))
                    .await;
                let _ = this.update(cx, |this, cx| {
                    this.notice = None;
                    this.notice_dismiss_task = None;
                    cx.notify();
                });
            }));
        }
        cx.notify();
    }

    pub fn clear_notice(&mut self, cx: &mut Context<Self>) {
        self.notice = None;
        self.notice_dismiss_task = None;
        cx.notify();
    }

    pub fn focus_source_bg(&self, key: String, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                let _ = w.focus_source(&key).await;
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    pub fn start(&mut self, settings: Settings, cx: &mut Context<Self>) {
        self.start_on(settings, false, cx);
    }

    /// `new_channel`: the user has just entered the channel, so a missing account is not a lost one.
    pub fn start_on(&mut self, settings: Settings, new_channel: bool, cx: &mut Context<Self>) {
        self.account_asked = true;
        self.start = Some(cx.spawn(async move |this, cx| {
            let started = match worker() {
                Ok(w) if new_channel => w.start_with_seed(&settings, None).await.map(drop),
                Ok(w) => w.start(&settings).await.map(drop),
                Err(err) => Err(err),
            };
            match started {
                Ok(()) => {
                    refresh(&this, cx).await;
                    let _ = this.update(cx, |this, cx| {
                        this.refresh_jobs(cx);
                        this.sync_from_account(cx);
                        if matches!(this.room, Room::Discover)
                            && this.discover_feed.is_none()
                            && !this.discover_loading
                        {
                            this.refresh_discover_feed(false, cx);
                        }
                    });
                    peartube::worker::release_unused_memory();
                    while this.read_with(cx, |this, _| this.returning && this.account_syncing).unwrap_or(false) {
                        cx.background_executor().timer(Duration::from_millis(50)).await;
                    }
                }
                Err(err) => {
                    let _ = this.update(cx, |this, cx| {
                        // No account is open, and the user must be able to repair the settings.
                        this.account_asked = false;
                        this.fail(err, cx)
                    });
                }
            }
            let _ = this.update(cx, |this, cx| {
                if std::mem::take(&mut this.returning) {
                    cx.notify();
                }
            });
        }));
    }

    pub(crate) fn fail(&mut self, error: String, cx: &mut Context<Self>) {
        // It names two folders, or says how to get the account back, so it stays until the user closes it.
        let stays = peartube::worker::other_account_note() == Some(error.as_str())
            || peartube::worker::is_account_missing(&error);
        self.error = Some(error.into());
        if stays {
            self.error_dismiss_task = None;
            cx.notify();
            return;
        }
        self.error_dismiss_task = Some(cx.spawn(async move |this, cx| {
            cx.background_executor()
                .timer(Duration::from_millis(ERROR_AUTO_DISMISS_MS))
                .await;
            let _ = this.update(cx, |this, cx| {
                this.error = None;
                this.error_dismiss_task = None;
                cx.notify();
            });
        }));
        cx.notify();
    }

    pub(crate) fn clear_error(&mut self, cx: &mut Context<Self>) {
        self.error = None;
        self.error_dismiss_task = None;
        cx.notify();
    }

    pub fn resume_position_for(&self, entry: &Entry) -> u64 {
        watch_progress_for(&self.watch_history, entry).map_or(0, resume_ms)
    }

    pub fn place_for(&self, entry: &Entry) -> Option<Place> {
        watch_progress_for(&self.watch_history, entry).and_then(Place::of)
    }

    fn infer_media_type_from_id(id: &str, entry: Option<&Entry>) -> Option<String> {
        if let Some(e) = entry {
            if e.season.is_some() || e.episode.is_some() || !e.series_key.is_empty() {
                return Some("series".to_string());
            }
            if e.id.starts_with("imdb:") {
                return Some("movie".to_string());
            }
        }
        let lower = id.trim().to_ascii_lowercase();
        if lower.contains(":s") && lower.contains('e') {
            return Some("series".to_string());
        }
        normalize_imdb_code(id).map(|_| "movie".to_string())
    }

    fn lookup_watch_metadata(
        &self,
        id: &str,
        entry_key: &str,
    ) -> (Option<String>, Option<String>, Vec<String>, Option<u32>) {
        let target_imdb = normalize_imdb_code(id).or_else(|| normalize_imdb_code(entry_key));
        if let Some(ref tt) = target_imdb {
            if let Some(ref det) = self.external_catalog.detail
                && normalize_imdb_code(&det.imdb_id).as_deref() == Some(tt.as_str())
            {
                return (
                    (!det.title.trim().is_empty()).then(|| det.title.trim().to_string()),
                    (!det.media_type.trim().is_empty()).then(|| det.media_type.trim().to_string()),
                    det.genres.clone(),
                    det.year,
                );
            }
            if let Some(item) = self.external_catalog.find_item_by_imdb(tt) {
                return (
                    (!item.title.trim().is_empty()).then(|| item.title.trim().to_string()),
                    (!item.media_type.trim().is_empty()).then(|| item.media_type.trim().to_string()),
                    item.genres.clone(),
                    item.year,
                );
            }
        }
        let matched_entry = self.entries.iter().find(|e| {
            (!entry_key.is_empty() && e.key == entry_key)
                || (!id.is_empty() && e.id == id)
                || target_imdb
                    .as_deref()
                    .is_some_and(|tt| normalize_imdb_code(&e.id).as_deref() == Some(tt))
        });
        let title = matched_entry.and_then(|e| {
            let t = if !e.base_title.trim().is_empty() {
                e.base_title.trim()
            } else {
                e.title.trim()
            };
            (!t.is_empty()).then(|| t.to_string())
        });
        let media_type = Self::infer_media_type_from_id(id, matched_entry);
        let year = matched_entry.and_then(|e| e.year.as_deref()?.trim().parse::<u32>().ok());
        (title, media_type, Vec::new(), year)
    }

    pub fn backfill_watch_progress_from_detail(&mut self, detail: &CatalogTitleDetail) -> bool {
        let Some(target_tt) = normalize_imdb_code(&detail.imdb_id) else {
            return false;
        };
        let mut changed = false;
        for prog in self.watch_history.values_mut() {
            let matches = normalize_imdb_code(&prog.id).as_deref() == Some(target_tt.as_str())
                || normalize_imdb_code(&prog.entry_key).as_deref() == Some(target_tt.as_str());
            if !matches {
                continue;
            }
            if prog.title.as_deref().is_none_or(|t| t.trim().is_empty())
                && !detail.title.trim().is_empty()
            {
                prog.title = Some(detail.title.trim().to_string());
                changed = true;
            }
            if prog.media_type.as_deref().is_none_or(|m| m.trim().is_empty())
                && !detail.media_type.trim().is_empty()
            {
                prog.media_type = Some(detail.media_type.trim().to_string());
                changed = true;
            }
            if prog.genres.is_empty() && !detail.genres.is_empty() {
                prog.genres = detail.genres.clone();
                changed = true;
            }
            if prog.year.is_none() && detail.year.is_some() {
                prog.year = detail.year;
                changed = true;
            }
        }
        if changed && !self.vault.configured {
            save_watch_history(&DATA_DIR, &self.watch_history);
        }
        changed
    }

    /// Returns up to `limit` most recently watched IMDb titles deduplicated by
    /// canonical IMDb ID (collapsing multiple episodes of the same series).
    pub fn recent_watched_titles(&self, limit: usize) -> Vec<WatchedTitleMeta> {
        if limit == 0 {
            return Vec::new();
        }
        let mut by_imdb: HashMap<String, WatchedTitleMeta> = HashMap::new();
        for prog in self.watch_history.values() {
            let Some(tt) = normalize_imdb_code(&prog.id)
                .or_else(|| normalize_imdb_code(&prog.entry_key))
            else {
                continue;
            };
            let (fb_title, fb_type, fb_genres, fb_year) = if prog.title.is_none()
                || prog.media_type.is_none()
                || prog.genres.is_empty()
            {
                self.lookup_watch_metadata(&prog.id, &prog.entry_key)
            } else {
                (None, None, Vec::new(), None)
            };
            let title = prog
                .title
                .clone()
                .filter(|t| !t.trim().is_empty())
                .or(fb_title)
                .unwrap_or_default();
            let media_type = prog
                .media_type
                .clone()
                .filter(|m| !m.trim().is_empty())
                .or(fb_type)
                .unwrap_or_else(|| "movie".to_string());
            let genres = if !prog.genres.is_empty() {
                prog.genres.clone()
            } else {
                fb_genres
            };
            let year = prog.year.or(fb_year);
            let ts = normalize_ts_ms(prog.updated_at);

            let entry = by_imdb.entry(tt.clone()).or_insert_with(|| WatchedTitleMeta {
                imdb_id: tt,
                title: title.clone(),
                media_type: media_type.clone(),
                genres: genres.clone(),
                year,
                updated_at: ts,
            });
            if ts > entry.updated_at {
                entry.updated_at = ts;
            }
            if entry.title.is_empty() && !title.is_empty() {
                entry.title = title;
            }
            if entry.genres.is_empty() && !genres.is_empty() {
                entry.genres = genres;
            }
            if entry.year.is_none() && year.is_some() {
                entry.year = year;
            }
            if media_type == "series" {
                entry.media_type = media_type;
            }
        }
        let mut list: Vec<WatchedTitleMeta> = by_imdb.into_values().collect();
        list.sort_by_key(|w| std::cmp::Reverse(w.updated_at));
        list.truncate(limit);
        list
    }

    /// Lazily enriches up to 3 recently watched IMDb titles that are missing
    /// `genres` via `/v1/catalog/title/:imdb` so `"Because you watched"` shelves
    /// populate automatically even for legacy `watch-history.json` entries.
    pub fn ensure_recent_watched_enrichment(&mut self, cx: &mut Context<Self>) {
        if self.is_p2p_only_metadata() {
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        let candidates: Vec<(String, String)> = self
            .recent_watched_titles(8)
            .into_iter()
            .filter(|w| {
                (w.genres.is_empty() || w.title.trim().is_empty())
                    && !self.external_catalog.enriched_watched_imdbs.contains(&w.imdb_id)
            })
            .take(3)
            .map(|w| (w.imdb_id, w.media_type))
            .collect();
        if candidates.is_empty() {
            return;
        }
        for (tt, _) in &candidates {
            self.external_catalog.enriched_watched_imdbs.insert(tt.clone());
        }
        cx.spawn(async move |this, cx| {
            let fetched = run_blocking(move || {
                std::thread::scope(|s| {
                    let handles: Vec<_> = candidates
                        .iter()
                        .map(|(tt, mt)| {
                            let tt = tt.clone();
                            let mt = mt.clone();
                            let c = client.clone();
                            s.spawn(move || c.catalog_title(&tt, Some(&mt)).ok())
                        })
                        .collect();
                    handles
                        .into_iter()
                        .filter_map(|h| h.join().ok().flatten())
                        .collect::<Vec<_>>()
                })
            })
            .await;
            let Ok(details) = fetched else {
                return;
            };
            if details.is_empty() {
                return;
            }
            let _ = this.update(cx, |this, cx| {
                let mut changed = false;
                for det in &details {
                    changed |= this.backfill_watch_progress_from_detail(det);
                }
                if changed {
                    this.ensure_recommendation_shelves(cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_watch_progress(
        &mut self,
        id: String,
        entry_key: String,
        position_ms: u64,
        duration_ms: u64,
        force_sync: bool,
        cx: &mut Context<Self>,
    ) {
        if duration_ms == 0 {
            return;
        }
        let clean_key = entry_key.trim().to_string();
        let store_key = if !clean_key.is_empty() {
            clean_key.clone()
        } else {
            id.clone()
        };
        if store_key.is_empty() {
            return;
        }
        let prev = self
            .watch_history
            .get(&store_key)
            .or_else(|| (!id.is_empty()).then(|| self.watch_history.get(&id)).flatten())
            .or_else(|| last_watched(&self.watch_history, &id))
            .cloned();
        let (lk_title, lk_type, lk_genres, lk_year) = self.lookup_watch_metadata(&id, &clean_key);
        let title = prev
            .as_ref()
            .and_then(|p| p.title.clone())
            .filter(|t| !t.trim().is_empty())
            .or(lk_title);
        let media_type = prev
            .as_ref()
            .and_then(|p| p.media_type.clone())
            .filter(|m| !m.trim().is_empty())
            .or(lk_type);
        let genres = prev
            .as_ref()
            .map(|p| p.genres.clone())
            .filter(|g| !g.is_empty())
            .unwrap_or(lk_genres);
        let year = prev.as_ref().and_then(|p| p.year).or(lk_year);

        let now_ms = now_epoch_ms().max(self.watch_cleared_at + 1);
        if !id.is_empty() && store_key != id {
            self.watch_history.remove(&id);
        }
        self.watch_history.insert(
            store_key.clone(),
            WatchProgress {
                entry_key: store_key.clone(),
                id: id.clone(),
                position_ms,
                duration_ms,
                updated_at: now_ms,
                title,
                media_type,
                genres,
                year,
            },
        );
        if !self.vault.configured {
            save_watch_history(&DATA_DIR, &self.watch_history);
        }

        let sync_due = force_sync
            || self
                .last_watch_sync
                .get(&clean_key)
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(10));
        if sync_due && !clean_key.is_empty() {
            self.last_watch_sync.insert(clean_key.clone(), Instant::now());
            self.push_account_put(
                format!("watch:{clean_key}"),
                json!({
                    "key": clean_key,
                    "id": id,
                    "positionMs": position_ms,
                    "durationMs": duration_ms,
                    "updatedAt": now_ms,
                }),
                cx,
            );
        }
    }

    // ---- Music playback & Rules 1-4 handoff ----

    pub fn music_position_ms(&self) -> u64 {
        if let Some(drag) = self.music_dragging {
            return (drag.max(0.0) * 1000.0) as u64;
        }
        if self.music_audio.is_open() {
            self.music_state.position.as_millis() as u64
        } else {
            self.music_queue.saved_position_ms
        }
    }

    pub fn music_duration_ms(&self) -> u64 {
        if self.music_audio.is_open() {
            self.music_state
                .duration
                .map(|d| d.as_millis() as u64)
                .unwrap_or(self.music_queue.saved_duration_ms)
        } else {
            self.music_queue.saved_duration_ms
        }
    }

    pub fn music_is_playing(&self) -> bool {
        self.music_audio.is_open() && self.music_state.playing
    }

    pub fn push_music_state_to_account(&mut self, force: bool, cx: &mut Context<Self>) {
        if !self.settings.is_onboarded() {
            return;
        }
        if !force
            && self
                .last_music_account_sync
                .is_some_and(|t| t.elapsed() < Duration::from_secs(10))
        {
            return;
        }
        self.last_music_account_sync = Some(Instant::now());
        let pos_ms = if self.music_queue.has_list() {
            self.music_position_ms()
        } else {
            0
        };
        let payload = self.music_queue.to_account_music_state(pos_ms);
        self.push_account_put("music:state".to_string(), payload, cx);
    }

    /// Rule 4: Starting music while a video is open closes the fullscreen video
    /// (saving its progress) and pauses any floating PiP video.
    fn close_video_for_music(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Screen::Play(play) = &self.screen {
            let (id, key, pos, dur) = play.read(cx).progress_snapshot();
            if dur > 0 {
                self.record_watch_progress(id, key, pos, dur, true, cx);
            }
            self.close_player(window, cx);
        } else if let Some(pip) = &self.floating_pip {
            pip.view.update(cx, |p, cx| p.pause_playback(cx));
        } else if let Some(mini) = &self.minimized_video {
            mini.update(cx, |p, cx| p.pause_playback(cx));
        }
    }

    fn open_current_music_track(&mut self, start_pos_ms: u64, window: &mut Window, cx: &mut Context<Self>) {
        self.close_video_for_music(window, cx);
        let api_base = self.status.as_ref().and_then(|s| s.api_url.as_deref());
        self.music_queue.refresh_entries(&self.entries, api_base);
        let Some(track) = self.music_queue.current().cloned() else {
            return;
        };
        if let Some(error) = track.open_error() {
            if self.music_queue.skip_failed() {
                self.open_current_music_track(0, window, cx);
            } else {
                self.fail(error.into(), cx);
            }
            return;
        }

        self.music_queue.clear_paused_for_video();
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);

        if let Some(rec) = track.to_saved_song_record() {
            record_recent(&mut self.recent_songs, rec);
            save_recent_songs(&self.recent_songs);
        }

        let warm_key = track.entry.key.clone();
        if !warm_key.starts_with("discover-song:") {
            cx.background_executor()
                .spawn(async move {
                    if let Ok(w) = worker() {
                        let _ = w.warm(&warm_key).await;
                    }
                })
                .detach();
        }

        let mut events = self.music_audio.open_track(&track, start_pos_ms);
        self.music_state = PlayerState::default();
        self.music_state.playing = true;
        self.music_seek = None;
        self.music_dragging = None;
        self.scrub_drag_active = false;
        self.scrub_fine_jog = false;
        self.scrub_undo_pos_ms = None;
        self.scrub_undo_task = None;

        self.music_tick = Some(cx.spawn_in(window, async move |this, cx| {
            loop {
                let beat = cx.background_executor().timer(Duration::from_millis(250));
                let ended = match select(events.next(), beat).await {
                    Either::Left((None, _)) => return,
                    Either::Left((Some(ev), _)) => matches!(ev, PlayerEvent::Ended),
                    Either::Right(_) => false,
                };
                if this
                    .update_in(cx, |this, window, cx| this.tick_music(ended, window, cx))
                    .is_err()
                {
                    return;
                }
            }
        }));
        cx.notify();
    }

    fn tick_music(&mut self, ended: bool, window: &mut Window, cx: &mut Context<Self>) {
        if !self.music_audio.is_open() {
            return;
        }
        let prev_sig = (
            self.music_state.playing,
            self.music_state.buffering,
            self.music_state.position.as_secs(),
            self.music_state.duration.map(|d| d.as_secs()),
            self.music_state.error.clone(),
        );
        let st = self.music_audio.state();
        self.music_audio.apply_pending_seek(&st);
        self.music_state = st;

        if self.music_queue.skip_failed_track(&self.music_state) {
            self.open_current_music_track(0, window, cx);
            return;
        }
        if self.music_queue.shuffle
            && prev_sig.4.is_none()
            && let Some(error) = self.music_state.error.clone()
        {
            self.fail(error, cx);
        }

        if ended {
            if self.music_queue.next(true).is_some() {
                self.open_current_music_track(0, window, cx);
            } else {
                self.music_audio.close();
                self.music_state = PlayerState::default();
                self.music_queue.saved_position_ms = 0;
                self.music_queue.save();
                self.push_music_state_to_account(true, cx);
                cx.notify();
            }
            return;
        }

        let mut seek_created = false;
        if let (None, Some(dur)) = (&self.music_seek, self.music_state.duration) {
            if let Some(cur) = self.music_queue.current() {
                let dur_secs = dur.as_secs();
                if dur_secs > 0 {
                    self.track_durations.insert(cur.entry.key.clone(), dur_secs);
                }
            }
            let max_s = dur.as_secs_f32().max(1.0);
            let seek = cx.new(|_| SliderState::new().min(0.).max(max_s).step(1.));
            let sub = cx.subscribe_in(&seek, window, Self::on_music_seek);
            self.music_seek = Some((seek, sub));
            seek_created = true;
        }
        if let (Some((seek, _)), None) = (&self.music_seek, self.music_dragging) {
            let at = self.music_state.position.as_secs_f32().floor();
            seek.update(cx, |s, cx| {
                if s.value().start() != at {
                    s.set_value(at, window, cx);
                }
            });
        }

        if self.last_music_saved.elapsed() >= Duration::from_secs(5) {
            self.last_music_saved = Instant::now();
            self.music_queue.saved_position_ms = self.music_state.position.as_millis() as u64;
            if let Some(d) = self.music_state.duration {
                self.music_queue.saved_duration_ms = d.as_millis() as u64;
            }
            self.music_queue.save();
            self.push_music_state_to_account(false, cx);
        }
        let next_sig = (
            self.music_state.playing,
            self.music_state.buffering,
            self.music_state.position.as_secs(),
            self.music_state.duration.map(|d| d.as_secs()),
            self.music_state.error.clone(),
        );
        if seek_created || next_sig != prev_sig {
            cx.notify();
        }
    }

    fn on_music_seek(
        &mut self,
        _: &Entity<SliderState>,
        event: &SliderEvent,
        _window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            SliderEvent::Change(at) => self.music_dragging = Some(at.start()),
            SliderEvent::Release(at) => {
                self.music_dragging = None;
                let secs = at.start().max(0.0);
                self.music_audio.seek(Duration::from_secs_f32(secs));
                self.music_queue.saved_position_ms = (secs * 1000.0) as u64;
                self.music_queue.stamp_updated_at();
                self.music_queue.save();
                self.push_music_state_to_account(true, cx);
            }
        }
        cx.notify();
    }

    // ---- Liked Songs & Signal-Weave Scrubber helpers ----

    pub fn is_liked(&self, title: &str, artist: &str, album: &str) -> bool {
        let id = canonical_song_id(title, artist, album);
        !id.is_empty() && self.liked_songs.iter().any(|r| r.id == id)
    }

    pub fn is_track_liked(&self, track: &TrackItem) -> bool {
        if self.is_liked(&track.title, &track.artist, &track.album) {
            return true;
        }
        !track.entry.key.is_empty() && self.liked_songs.iter().any(|r| r.entry_key == track.entry.key)
    }

    pub fn is_row_liked(&self, row: &TrackRow) -> bool {
        if self.is_liked(&row.track_name, &row.artist, &row.album_title) {
            return true;
        }
        !row.entry.key.is_empty() && self.liked_songs.iter().any(|r| r.entry_key == row.entry.key)
    }

    pub fn toggle_like_record(&mut self, record: SavedSongRecord, cx: &mut Context<Self>) -> bool {
        let (added, removed) = toggle_liked(&mut self.liked_songs, record);
        save_liked_songs(&self.liked_songs);
        if added {
            self.liked_undo = None;
            self.liked_undo_dismiss_task = None;
        } else {
            self.liked_undo = removed;
            self.liked_undo_dismiss_task = self.liked_undo.is_some().then(|| {
                cx.spawn(async move |this, cx| {
                    cx.background_executor()
                        .timer(Duration::from_millis(LIKED_UNDO_AUTO_DISMISS_MS))
                        .await;
                    let _ = this.update(cx, |this, cx| {
                        this.liked_undo = None;
                        this.liked_undo_dismiss_task = None;
                        cx.notify();
                    });
                })
            });
        }
        cx.notify();
        added
    }

    pub fn dismiss_liked_undo(&mut self, cx: &mut Context<Self>) {
        self.liked_undo = None;
        self.liked_undo_dismiss_task = None;
        cx.notify();
    }

    pub fn toggle_like_track(&mut self, track: &TrackItem, cx: &mut Context<Self>) -> bool {
        let Some(rec) = track.to_saved_song_record() else {
            return false;
        };
        self.toggle_like_record(rec, cx)
    }

    pub fn toggle_like_row(&mut self, row: &TrackRow, cx: &mut Context<Self>) -> bool {
        let Some(rec) = SavedSongRecord::from_track_row(row) else {
            return false;
        };
        self.toggle_like_record(rec, cx)
    }

    pub fn toggle_like_suggested(&mut self, song: &SuggestedSong, cx: &mut Context<Self>) -> bool {
        let Some(rec) = SavedSongRecord::from_suggested_song(song) else {
            return false;
        };
        self.toggle_like_record(rec, cx)
    }

    pub fn restore_liked_song(&mut self, record: SavedSongRecord, cx: &mut Context<Self>) {
        restore_liked(&mut self.liked_songs, record);
        save_liked_songs(&self.liked_songs);
        self.liked_undo = None;
        self.liked_undo_dismiss_task = None;
        cx.notify();
    }

    pub fn play_liked_songs(&mut self, shuffle: bool, window: &mut Window, cx: &mut Context<Self>) {
        let songs = self.liked_songs.clone();
        self.play_saved_songs_at(&songs, 0, "Liked Songs".to_string(), shuffle, window, cx);
    }

    pub fn play_saved_songs_at(
        &mut self,
        songs: &[SavedSongRecord],
        start_index: usize,
        source_label: String,
        shuffle: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if songs.is_empty() {
            return;
        }
        let target_idx = start_index.min(songs.len() - 1);
        let target = &songs[target_idx];

        // If the tapped song is not in the local catalog yet, stream it on demand via Discover.
        let target_local = TrackItem::from_saved_song(target, &self.catalog);
        if target_local.is_none() && !shuffle {
            self.stream_full_discover_song(target.to_suggested_song(), window, cx);
            return;
        }

        let mut items: Vec<TrackItem> = Vec::with_capacity(songs.len());
        let mut resolved_start = 0usize;
        for (i, rec) in songs.iter().enumerate() {
            if let Some(track) = TrackItem::from_saved_song(rec, &self.catalog) {
                if i == target_idx {
                    resolved_start = items.len();
                }
                items.push(track);
            }
        }
        if !items.is_empty() {
            self.play_music_list(items, resolved_start, source_label, Some(shuffle), window, cx);
        } else {
            self.stream_full_discover_song(target.to_suggested_song(), window, cx);
        }
    }

    /// Starts a Signal-Weave Scrubber drag with zero remote seeks until release (Law 4).
    pub fn begin_music_scrub(
        &mut self,
        click_x: f32,
        track_width: f32,
        target_secs: f32,
        shift_held: bool,
        cx: &mut Context<Self>,
    ) {
        let dur_secs = (self.music_duration_ms() as f32 / 1000.0).max(0.0);
        if dur_secs <= 0.0 {
            return;
        }
        self.scrub_pre_drag_pos_ms = self.music_position_ms();
        let clamped = target_secs.clamp(0.0, dur_secs);
        self.scrub_drag_active = true;
        self.scrub_drag_anchor_x = click_x;
        self.scrub_drag_anchor_secs = clamped;
        self.scrub_track_width = track_width.max(120.0);
        self.scrub_fine_jog = shift_held;
        self.music_dragging = Some(clamped);
        cx.notify();
    }

    /// Updates local scrubber preview at 120fps; holding `Shift` engages `0.25x` Fine Jog.
    pub fn update_music_scrub(&mut self, current_x: f32, shift_held: bool, cx: &mut Context<Self>) {
        if !self.scrub_drag_active {
            return;
        }
        let dur_secs = (self.music_duration_ms() as f32 / 1000.0).max(0.0);
        if dur_secs <= 0.0 {
            return;
        }
        if shift_held != self.scrub_fine_jog {
            self.scrub_fine_jog = shift_held;
            self.scrub_drag_anchor_x = current_x;
            self.scrub_drag_anchor_secs = self.music_dragging.unwrap_or(self.scrub_drag_anchor_secs);
        }
        let dx = current_x - self.scrub_drag_anchor_x;
        let scale = if self.scrub_fine_jog { 0.25 } else { 1.0 };
        let delta_secs = (dx / self.scrub_track_width.max(120.0)) * dur_secs * scale;
        let next = (self.scrub_drag_anchor_secs + delta_secs).clamp(0.0, dur_secs);
        self.music_dragging = Some(next);
        cx.notify();
    }

    /// Commits the single remote/player seek on pointer release (Law 4) and opens a
    /// 4.5-second Overcast Seek-Undo pill when jumping `>= 15s` away.
    pub fn finish_music_scrub(&mut self, cx: &mut Context<Self>) {
        if !self.scrub_drag_active {
            return;
        }
        self.scrub_drag_active = false;
        self.scrub_fine_jog = false;
        if let Some(secs) = self.music_dragging.take() {
            let clean = secs.max(0.0);
            let new_ms = (clean * 1000.0) as u64;
            let prev_ms = self.scrub_pre_drag_pos_ms;
            self.music_audio.seek(Duration::from_secs_f32(clean));
            self.music_queue.saved_position_ms = new_ms;
            self.music_queue.stamp_updated_at();
            self.music_queue.save();
            self.push_music_state_to_account(true, cx);

            if new_ms.abs_diff(prev_ms) >= 15_000 {
                self.scrub_undo_pos_ms = Some(prev_ms);
                self.scrub_undo_task = Some(cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(Duration::from_millis(4500)).await;
                    let _ = this.update(cx, |this, cx| {
                        this.scrub_undo_pos_ms = None;
                        this.scrub_undo_task = None;
                        cx.notify();
                    });
                }));
            }
        }
        cx.notify();
    }

    /// Snaps playback back to the pre-scrub timestamp in 1 click.
    pub fn undo_music_scrub(&mut self, cx: &mut Context<Self>) {
        let Some(prev_ms) = self.scrub_undo_pos_ms.take() else {
            return;
        };
        self.scrub_undo_task = None;
        self.music_audio.seek(Duration::from_millis(prev_ms));
        self.music_queue.saved_position_ms = prev_ms;
        self.music_queue.stamp_updated_at();
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);
        cx.notify();
    }

    /// Fine scroll-wheel jog on the Signal-Weave Scrubber (`Shift` = 1s steps, normal = 5s).
    pub fn jog_music_scrub(&mut self, delta_steps: f32, shift_held: bool, cx: &mut Context<Self>) {
        let dur_secs = (self.music_duration_ms() as f32 / 1000.0).max(0.0);
        if dur_secs <= 0.0 {
            return;
        }
        let step_secs = if shift_held { 1.0 } else { 5.0 };
        let cur_secs = self.music_position_ms() as f32 / 1000.0;
        let next = (cur_secs + delta_steps * step_secs).clamp(0.0, dur_secs);
        self.music_audio.seek(Duration::from_secs_f32(next));
        self.music_queue.saved_position_ms = (next * 1000.0) as u64;
        self.music_queue.stamp_updated_at();
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    pub fn play_music_list(
        &mut self,
        items: Vec<TrackItem>,
        start_index: usize,
        source_label: String,
        shuffle_override: Option<bool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self
            .music_queue
            .play_list(items, start_index, source_label, shuffle_override)
            .is_some()
        {
            self.last_room_was_watch = false;
            self.open_current_music_track(0, window, cx);
        }
    }

    pub fn play_music_next(
        &mut self,
        items: Vec<TrackItem>,
        fallback_source: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let should_start = self.music_queue.play_next(items, fallback_source);
        self.music_queue.save();
        if should_start {
            self.open_current_music_track(0, window, cx);
        } else {
            self.push_music_state_to_account(true, cx);
            self.show_notice("Added to play next".into(), cx);
        }
    }

    pub fn play_music_last(
        &mut self,
        items: Vec<TrackItem>,
        fallback_source: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let should_start = self.music_queue.play_last(items, fallback_source);
        self.music_queue.save();
        if should_start {
            self.open_current_music_track(0, window, cx);
        } else {
            self.push_music_state_to_account(true, cx);
            self.show_notice("Added to Up next".into(), cx);
        }
    }

    pub fn play_album_key(
        &mut self,
        album_key: &str,
        start_index: usize,
        shuffle_override: Option<bool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((items, label)) = self
            .catalog
            .album_by_key(album_key)
            .map(|a| (TrackItem::from_album(a), a.album.clone()))
        else {
            return;
        };
        self.play_music_list(items, start_index, label, shuffle_override, window, cx);
    }

    pub fn queue_album_key(
        &mut self,
        album_key: &str,
        play_next: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((items, label)) = self
            .catalog
            .album_by_key(album_key)
            .map(|a| (TrackItem::from_album(a), a.album.clone()))
        else {
            return;
        };
        if play_next {
            self.play_music_next(items, label, window, cx);
        } else {
            self.play_music_last(items, label, window, cx);
        }
    }

    pub fn play_artist_key(
        &mut self,
        artist_key: &str,
        start_index: usize,
        shuffle_override: Option<bool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((items, label)) = self.artist_tracks_by_key(artist_key) else {
            return;
        };
        self.play_music_list(items, start_index, label, shuffle_override, window, cx);
    }

    pub fn queue_artist_key(
        &mut self,
        artist_key: &str,
        play_next: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some((items, label)) = self.artist_tracks_by_key(artist_key) else {
            return;
        };
        if play_next {
            self.play_music_next(items, label, window, cx);
        } else {
            self.play_music_last(items, label, window, cx);
        }
    }

    fn artist_tracks_by_key(&self, artist_key: &str) -> Option<(Vec<TrackItem>, String)> {
        let artist = self.catalog.artist_by_key(artist_key)?;
        let items: Vec<TrackItem> = artist
            .album_keys
            .iter()
            .filter_map(|k| self.catalog.album_by_key(k))
            .flat_map(TrackItem::from_album)
            .collect();
        Some((items, artist.name.clone()))
    }

    pub fn queue_track_entry(
        &mut self,
        entry_key: &str,
        play_next: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(item) = self
            .catalog
            .tracks
            .iter()
            .find(|r| r.entry.key == entry_key)
            .map(TrackItem::from_track_row)
        else {
            return;
        };
        let album = item.album.clone();
        if play_next {
            self.play_music_next(vec![item], album, window, cx);
        } else {
            self.play_music_last(vec![item], album, window, cx);
        }
    }

    pub fn download_track_entry(&mut self, entry_key: &str, cx: &mut Context<Self>) {
        let Some((entry, title)) = self
            .catalog
            .tracks
            .iter()
            .find(|r| r.entry.key == entry_key)
            .map(|r| (r.entry.clone(), r.track_name.clone()))
        else {
            return;
        };
        self.download_entry(entry, Some(title), cx);
    }

    pub fn toggle_music_play(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.music_queue.has_list() {
            return;
        }
        if self.music_audio.is_open() && self.music_state.error.is_none() {
            if self.music_state.playing {
                self.music_audio.pause();
                self.music_state.playing = false;
                self.music_queue.saved_position_ms = self.music_state.position.as_millis() as u64;
                self.music_queue.stamp_updated_at();
                self.music_queue.save();
                self.push_music_state_to_account(true, cx);
            } else {
                self.close_video_for_music(window, cx);
                self.music_queue.clear_paused_for_video();
                self.music_audio.play();
                self.music_state.playing = true;
                self.music_queue.save();
                self.push_music_state_to_account(true, cx);
            }
            cx.notify();
        } else {
            let resume = self.music_queue.saved_position_ms;
            self.open_current_music_track(resume, window, cx);
        }
    }

    pub fn next_discover_song_after_current(&self) -> Option<SuggestedSong> {
        let cur_key = self.music_queue.current().map(|t| t.entry.key.as_str())?;
        let cur_id = cur_key.strip_prefix("discover-song:")?;
        let songs = &self.discover_music.as_ref()?.songs;
        if songs.len() < 2 {
            return None;
        }
        let pos = songs.iter().position(|s| s.id == cur_id)?;
        songs.get((pos + 1) % songs.len()).cloned()
    }

    pub fn music_next(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.music_queue.next(false).is_some() {
            self.open_current_music_track(0, window, cx);
        } else if let Some(next_song) = self.next_discover_song_after_current() {
            self.stream_full_discover_song(next_song, window, cx);
        } else {
            self.music_audio.close();
            self.music_state = PlayerState::default();
            self.music_queue.save();
            self.push_music_state_to_account(true, cx);
            cx.notify();
        }
    }

    pub fn music_previous(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let pos = self.music_position_ms();
        match self.music_queue.previous(pos) {
            PreviousAction::Restart => {
                if self.music_audio.is_open() && self.music_state.error.is_none() {
                    self.music_audio.seek(Duration::ZERO);
                    self.music_queue.saved_position_ms = 0;
                    self.music_queue.save();
                    self.push_music_state_to_account(true, cx);
                    cx.notify();
                } else {
                    self.open_current_music_track(0, window, cx);
                }
            }
            PreviousAction::Track => {
                self.open_current_music_track(0, window, cx);
            }
            PreviousAction::None => {}
        }
    }

    pub fn music_jump_to(&mut self, order_idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        if self.music_queue.jump_to_order(order_idx).is_some() {
            self.open_current_music_track(0, window, cx);
        }
    }

    pub fn music_toggle_shuffle(&mut self, cx: &mut Context<Self>) {
        self.music_queue.toggle_shuffle();
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);
        cx.notify();
    }

    pub fn music_cycle_repeat(&mut self, cx: &mut Context<Self>) {
        self.music_queue.cycle_repeat();
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);
        cx.notify();
    }

    pub fn music_remove_at(&mut self, order_idx: usize, cx: &mut Context<Self>) {
        self.music_queue.remove_at(order_idx);
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);
        cx.notify();
    }

    pub fn music_clear_up_next(&mut self, cx: &mut Context<Self>) {
        self.music_queue.clear_up_next();
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);
        cx.notify();
    }

    pub fn music_stop(&mut self, cx: &mut Context<Self>) {
        self.music_audio.close();
        self.music_state = PlayerState::default();
        self.music_seek = None;
        self.music_dragging = None;
        self.scrub_drag_active = false;
        self.scrub_fine_jog = false;
        self.scrub_undo_pos_ms = None;
        self.scrub_undo_task = None;
        self.music_tick = None;
        self.music_queue.stop();
        self.music_queue.save();
        self.push_music_state_to_account(true, cx);
        if matches!(self.detail, Some(DetailView::Playing)) {
            self.detail = None;
        }
        cx.notify();
    }

    // ---- Sources, links, global search ----

    pub fn subscribe_discovered(&mut self, disc: DiscoveredSource, cx: &mut Context<Self>) {
        let uri = format!("peartube://{}/{}?name={}", disc.kind, disc.key, disc.title);
        self.open_uri_or_key(uri, cx);
    }

    pub fn remove_subscribed_source(&mut self, key: String, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        self.settings.sources.retain(|s| s.key != key);
        if self.watch_source_filter.as_deref() == Some(key.as_str()) {
            self.watch_source_filter = None;
        }
        let _ = self.settings.save_for_vault(self.vault.configured);
        self.push_account_delete(format!("source:{}", key.to_ascii_lowercase()), cx);
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                let _ = w.remove_source(&key).await;
                drop(writing);
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    fn handle_open_uri_result(&mut self, res: OpenUriResult, cx: &mut Context<Self>) -> bool {
        let mut needs_start = false;
        if res.action == "access"
            && let (Some(channel), Some(epoch), Some(key)) = (res.channel, res.epoch, res.key)
        {
            let ch = channel.trim().to_ascii_lowercase();
            let k = key.trim().to_ascii_lowercase();
            if ch.len() == 64 && k.len() == 64 && epoch >= 1 {
                self.applied_access_keys.insert(format!("{ch}:{epoch}"));
                self.push_account_put(
                    format!("access:{ch}:{epoch}"),
                    json!({
                        "channel": ch,
                        "epoch": epoch,
                        "key": k,
                        "updatedAt": now_epoch_ms(),
                    }),
                    cx,
                );
            }
        }
        if res.action == "meta" {
            if let Some(src) = res.source {
                let key_lower = src.key.trim().to_ascii_lowercase();
                if !key_lower.is_empty() {
                    let added = self.settings.add_meta_source(&key_lower);
                    if added {
                        let _ = self.settings.save_for_vault(self.vault.configured);
                        self.push_account_put(
                            format!("meta:{key_lower}"),
                            json!({
                                "key": key_lower,
                                "uri": format!("peartube://meta/{key_lower}"),
                                "alias": src.alias.trim(),
                                "addedAt": now_epoch_ms(),
                            }),
                            cx,
                        );
                    }
                    let label = if !src.alias.trim().is_empty() {
                        src.alias.trim().to_string()
                    } else {
                        format!("{}…", key_lower.chars().take(12).collect::<String>())
                    };
                    let msg = if added {
                        format!("Subscribed to metadata channel “{label}”")
                    } else {
                        format!("Metadata channel “{label}” already subscribed")
                    };
                    self.show_notice(msg.into(), cx);
                    self.hood_open = false;
                    self.clear_failed_thumbs_and_prefetch(cx);
                    self.refresh_meta_sources(cx);
                }
            }
        } else if let Some(src) = res.source {
            let sync_key = src.key.to_ascii_lowercase();
            let sync_alias = src.alias.clone();
            self.settings.add_or_update_source(SourceSpec {
                key: src.key,
                kind: src.kind,
                alias: src.alias,
            });
            self.settings.onboarding_completed = true;
            let _ = self.settings.save_for_vault(self.vault.configured);
            self.push_account_put(
                format!("source:{sync_key}"),
                json!({
                    "key": sync_key,
                    "kind": "channel",
                    "alias": sync_alias,
                    "addedAt": now_epoch_ms(),
                }),
                cx,
            );
            self.hood_open = false;
            self.show_list(cx);
            if self.status.is_none() {
                needs_start = true;
            }
        }
        if let Some(entry) = res.entry {
            self.pending_watch = Some(entry);
        }
        cx.notify();
        needs_start
    }

    pub fn open_uri_or_key(&mut self, raw: String, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            return;
        }
        if trimmed.to_ascii_lowercase().starts_with("peartube://pair/") {
            self.start_pair_join_with_code(trimmed, cx);
            return;
        }
        if let Some(target) = unwrap_peartube_add(&trimmed) {
            self.pending_add_url = Some(target);
            cx.notify();
            return;
        }
        if is_web_url(&trimmed) {
            self.pending_add_url = Some(trimmed);
            cx.notify();
            return;
        }
        let pending_cast = self.cast_modal.as_ref().and_then(|f| f.pending_entry.clone());
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            match w.open_uri(&trimmed).await {
                Ok(res) => {
                    drop(writing);
                    let receiver_id = res
                        .receiver
                        .as_ref()
                        .and_then(|v| v.get("id"))
                        .and_then(|v| v.as_str())
                        .map(String::from);
                    let is_rec = res.action == "receiver";
                    let needs_start = this
                        .update(cx, |this, cx| this.handle_open_uri_result(res, cx))
                        .unwrap_or(false);
                    if needs_start {
                        let _ = this.update(cx, |this, cx| {
                            let next = this.settings.clone();
                            this.start(next, cx);
                        });
                    }
                    if is_rec {
                        if let (Some(rec_id), Some(target)) = (receiver_id, pending_cast) {
                            if let Ok(st) = w.cast_play_target(&rec_id, &target, "auto").await {
                                let _ = this.update(cx, |this, cx| {
                                    this.cast = st;
                                    this.cast_modal = None;
                                    this.show_list(cx);
                                });
                            }
                        } else if let Ok(st) = w.cast_status().await {
                            let _ = this.update(cx, |this, cx| {
                                this.cast = st;
                                cx.notify();
                            });
                        }
                    }
                    refresh(&this, cx).await;
                }
                Err(err) => {
                    let _ = this.update(cx, |this, cx| this.fail(err, cx));
                }
            }
        })
        .detach();
    }

    pub fn search_global(&mut self, query: String, cx: &mut Context<Self>) {
        let query = query.trim().to_string();
        if query.chars().count() < 2 {
            return;
        }
        if self.global.query != query {
            self.global.rows.clear();
        }
        self.global.query = query;
        self.global.error = None;
        self.global.asked_at = Some(Instant::now());
        self.fetch_global(cx);
    }

    fn fetch_global(&mut self, cx: &mut Context<Self>) {
        let query = self.global.query.clone();
        self.global.busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            let res = w.search_global(&query).await;
            let _ = this.update(cx, |this, cx| {
                if this.global.query != query {
                    return;
                }
                this.global.busy = false;
                match res {
                    Ok(rows) => this.global.rows = rows,
                    Err(err) => this.global.error = Some(err.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn build_unified_candidate_meta(query: &str, cand: &ExternalCandidate) -> PlayTargetMeta {
        let (_req, mut meta) = parse_unified_search_query(query);
        if meta.id.is_empty()
            && let Some(tt) = crate::external_api::normalize_imdb_code(&cand.imdb_id)
        {
            meta.id = match (meta.season, meta.episode) {
                (Some(s), Some(e)) => format!("imdb:{tt}:s{s:02}e{e:02}"),
                _ => format!("imdb:{tt}"),
            };
        }
        if meta.title.trim().is_empty() {
            meta.title = cand.title.clone();
        }
        meta
    }

    pub fn search_unified_external(&mut self, query: String, cx: &mut Context<Self>) {
        let trimmed = query.trim().to_string();
        let (req, _meta) = parse_unified_search_query(&trimmed);
        if trimmed.chars().count() < 2 && req.imdb_id.is_none() {
            return;
        }
        let Some(client) = self.api_client() else {
            self.unified_search.query = trimmed;
            self.unified_search.busy = false;
            self.unified_search.error = Some("Local engine is still starting.".into());
            cx.notify();
            return;
        };
        if self.unified_search.query != trimmed {
            self.unified_search.result = None;
        }
        self.unified_search.query = trimmed.clone();
        self.unified_search.busy = true;
        self.unified_search.error = None;
        self.unified_search.notice = None;
        self.unified_search.local_fallback_id = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_search(&req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.unified_search.query != trimmed {
                    return;
                }
                this.unified_search.busy = false;
                match outcome {
                    Ok(search_res) => this.unified_search.result = Some(search_res),
                    Err(err) => this.unified_search.error = Some(err.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn play_unified_candidate(
        &mut self,
        cand: ExternalCandidate,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            return;
        };
        let meta = Self::build_unified_candidate_meta(&self.unified_search.query, &cand);
        let place = last_watched(&self.watch_history, &meta.id).and_then(Place::of);
        let seq = self.replace_pending_play(cx);
        let cid = cand.id.clone();
        self.unified_search.resolving_id = Some(cid.clone());
        self.unified_search.error = None;
        self.unified_search.notice = None;
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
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
                this.unified_search.resolving_id = None;
                if this.video_queue_play_seq != seq {
                    return cx.notify();
                }
                match outcome {
                    Ok((entry, ext_ctx)) => {
                        this.populate_series_queue_for_playback(&entry, Some(&meta_for_queue), cx);
                        this.play_or_cast(entry, place, ext_ctx, window, cx);
                    }
                    Err(err) => {
                        this.unified_search.error = Some(err.into());
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub fn save_unified_candidate(&mut self, cand: ExternalCandidate, target: &str, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            return;
        };
        let meta = Self::build_unified_candidate_meta(&self.unified_search.query, &cand);
        let cid = cand.id.clone();
        let target_owned = target.to_string();
        self.unified_search.saving_id = Some(cid.clone());
        self.unified_search.local_fallback_id = None;
        self.unified_search.error = None;
        self.unified_search.notice = None;
        cx.notify();

        let save_req = build_external_save_request(None, Some(cid.clone()), &meta, target);
        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.external_save(&save_req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                this.unified_search.saving_id = None;
                match outcome {
                    Ok(saved) => {
                        let msg = if saved.target == "relay" {
                            format!("Sent \"{}\" to Home Relay.", saved.title)
                        } else {
                            format!("Queued \"{}\" to save in PearTube.", saved.title)
                        };
                        this.unified_search.notice = Some(msg.clone().into());
                        this.show_notice(msg.into(), cx);
                        this.refresh_jobs(cx);
                    }
                    Err(err) => {
                        if target_owned == "relay" && is_local_torrent_relay_error(&err) {
                            this.unified_search.local_fallback_id = Some(cid);
                            this.unified_search.error = Some(
                                "Embedded BitTorrent streams save to this device — click \"Save locally\" on the release.".into(),
                            );
                        } else {
                            this.unified_search.error = Some(err.into());
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn usage(&self) -> Usage {
        Usage {
            watched: self.window_visible || self.music_is_playing(),
            playing: matches!(self.screen, Screen::Play(_)),
            searching: self.global_search_live(),
        }
    }

    fn global_search_live(&self) -> bool {
        !self.global.busy
            && self
                .global
                .asked_at
                .is_some_and(|at| at.elapsed() < Duration::from_secs(60))
    }

    // ---- Unified source search & Soulseek shelf browser ----

    pub fn toggle_source_chip(&mut self, source: String, cx: &mut Context<Self>) {
        if self.source_search.enabled.contains(&source) {
            if self.source_search.enabled.len() > 1 {
                self.source_search.enabled.remove(&source);
            }
        } else {
            self.source_search.enabled.insert(source);
        }
        let active_query = self.search.read(cx).value().trim().to_string();
        if active_query.chars().count() >= 2 && self.source_search.query == active_query {
            self.search_sources(active_query, cx);
        } else {
            cx.notify();
        }
    }

    pub fn search_sources(&mut self, query: String, cx: &mut Context<Self>) {
        let query = query.trim().to_string();
        if query.chars().count() < 2 {
            return;
        }
        let Some(client) = self.api_client() else {
            self.source_search.query = query;
            self.source_search.busy = false;
            self.source_search.error = Some("Local engine is still starting.".into());
            cx.notify();
            return;
        };
        let sources: Vec<String> = ALL_SOURCES
            .iter()
            .map(|(id, _)| (*id).to_string())
            .filter(|id| self.source_search.enabled.contains(id))
            .collect();
        if sources.is_empty() {
            return;
        }
        let need_plugins = self.source_search.plugins.is_empty();
        self.source_search.query = query.clone();
        self.source_search.busy = true;
        self.source_search.error = None;
        cx.notify();

        let req_query = query.clone();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                let plugins = if need_plugins {
                    client.list_plugins().ok()
                } else {
                    None
                };
                let search = client.search_sources(&req_query, &sources);
                (plugins, search)
            })
            .await;

            let _ = this.update(cx, |this, cx| {
                if this.source_search.query != query {
                    return;
                }
                this.source_search.busy = false;
                match res {
                    Ok((plugins, Ok(result))) => {
                        if let Some(p) = plugins {
                            this.source_search.plugins = p;
                        }
                        this.source_search.result = Some(result);
                        this.source_search.error = None;
                    }
                    Ok((plugins, Err(err))) => {
                        if let Some(p) = plugins {
                            this.source_search.plugins = p;
                        }
                        this.source_search.error = Some(err.into());
                    }
                    Err(err) => {
                        this.source_search.error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn search_discover_videos(&mut self, query: String, cx: &mut Context<Self>) {
        let clean = query.trim().to_string();
        if clean.chars().count() < 2 {
            return;
        }
        let Some(client) = self.api_client() else {
            return;
        };
        self.search_video_browse_seq = self.search_video_browse_seq.wrapping_add(1);
        let seq = self.search_video_browse_seq;
        self.search_video_browse_query = clean.clone();
        self.search_video_browse_loading = true;
        cx.notify();

        let req_query = clean.clone();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                client.browse_discover(&req_query, &["youtube", "rumble", "odysee", "peertube"], 16)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.search_video_browse_seq != seq {
                    return;
                }
                this.search_video_browse_loading = false;
                if let Ok(browse) = outcome {
                    let thumb_paths = collect_discover_thumbs(&browse.creators, &browse.items);
                    this.search_video_browse = Some(browse);
                    this.prefetch_discover_thumbs(thumb_paths, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn mirror_soulseek_files(
        &mut self,
        peer: String,
        files: Vec<SoulseekCandidate>,
        title: Option<String>,
        cx: &mut Context<Self>,
    ) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };
        let label = title.clone().unwrap_or_else(|| format!("files from {peer}"));
        self.show_notice(format!("Queuing “{label}” from {peer}…").into(), cx);
        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.mirror_soulseek(&peer, &files, title.as_deref())).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| match outcome {
                Ok(reply) => this.on_mirror_queued(&label, reply, cx),
                Err(err) => {
                    this.clear_saving_notice();
                    this.fail(err, cx);
                }
            });
        })
        .detach();
    }

    pub fn mirror_youtube_candidate(&mut self, cand: YoutubeCandidate, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };
        let fallback_artist = self.source_search.query.clone();
        let label = cand.title.clone();
        self.show_notice(format!("Saving “{label}” from YouTube…").into(), cx);
        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.mirror_youtube(&cand, &fallback_artist)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| match outcome {
                Ok(reply) => this.on_mirror_queued(&label, reply, cx),
                Err(err) => {
                    this.clear_saving_notice();
                    this.fail(err, cx);
                }
            });
        })
        .detach();
    }

    pub fn mirror_soundcloud_candidate(&mut self, cand: SoundcloudCandidate, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };
        let fallback_artist = self.source_search.query.clone();
        let label = cand.title.clone();
        self.show_notice(format!("Saving “{label}” from SoundCloud…").into(), cx);
        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.mirror_soundcloud(&cand, &fallback_artist)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| match outcome {
                Ok(reply) => this.on_mirror_queued(&label, reply, cx),
                Err(err) => {
                    this.clear_saving_notice();
                    this.fail(err, cx);
                }
            });
        })
        .detach();
    }

    pub fn mirror_rumble_candidate(&mut self, cand: RumbleCandidate, audio_only: bool, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };
        let fallback_artist = self.source_search.query.clone();
        let label = cand.title.clone();
        let kind = if audio_only { "audio" } else { "video" };
        self.show_notice(format!("Saving {kind} “{label}” from Rumble…").into(), cx);
        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.mirror_rumble(&cand, audio_only, &fallback_artist)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| match outcome {
                Ok(reply) => this.on_mirror_queued(&label, reply, cx),
                Err(err) => {
                    this.clear_saving_notice();
                    this.fail(err, cx);
                }
            });
        })
        .detach();
    }

    pub fn open_shelf(&mut self, peer: String, refresh_remote: bool, cx: &mut Context<Self>) {
        let clean = peer.trim().to_string();
        if clean.is_empty() {
            return;
        }
        self.detail = Some(DetailView::Shelf(clean.clone()));
        self.screen = Screen::List;
        let Some(client) = self.api_client() else {
            self.shelf = ShelfState {
                peer: clean,
                busy: false,
                data: None,
                error: Some("Local engine is still starting.".into()),
            };
            cx.notify();
            return;
        };
        let keep_data = if self.shelf.peer == clean && !refresh_remote {
            self.shelf.data.clone()
        } else {
            None
        };
        self.shelf = ShelfState {
            peer: clean.clone(),
            busy: true,
            data: keep_data,
            error: None,
        };
        cx.notify();

        let target = clean.clone();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.browse_soulseek(&target, refresh_remote)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.shelf.peer != clean {
                    return;
                }
                this.shelf.busy = false;
                match outcome {
                    Ok(shelf) => {
                        record_visited_shelf(
                            &mut this.visited_shelves,
                            &shelf.peer,
                            shelf.tracks,
                            shelf.size,
                        );
                        if !this.vault.configured {
                            save_visited_shelves(&DATA_DIR, &this.visited_shelves);
                        }
                        this.push_account_put(
                            format!("shelf:{}", shelf.peer),
                            json!({
                                "peer": shelf.peer,
                                "label": shelf.peer,
                                "visitedAt": now_epoch_ms(),
                            }),
                            cx,
                        );
                        this.shelf.data = Some(shelf);
                        this.shelf.error = None;
                    }
                    Err(err) => {
                        this.shelf.error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn remove_visited_shelf(&mut self, peer: String, cx: &mut Context<Self>) {
        // A shelf that waits aside would come back.
        let Some(_writing) = self.begin_change(cx) else { return };
        self.visited_shelves
            .retain(|s| !s.peer.eq_ignore_ascii_case(&peer));
        if self.vault.configured {
            personal_files::remove_shelf(&DATA_DIR, &peer);
        } else {
            save_visited_shelves(&DATA_DIR, &self.visited_shelves);
        }
        self.push_account_delete(format!("shelf:{peer}"), cx);
        cx.notify();
    }

    // ---- Discover v2 (followed creators feed & topic browsing) ----

    pub fn discover_item_status(&self, item: &DiscoverItem) -> DiscoverItemStatus {
        let in_entries = !item.acquire_id.is_empty()
            && self
                .entries
                .iter()
                .any(|e| e.id.eq_ignore_ascii_case(&item.acquire_id));
        if item.in_library || in_entries {
            return DiscoverItemStatus::InLibrary;
        }
        let in_jobs = !item.acquire_id.is_empty()
            && self.jobs.iter().any(|j| {
                j.is_active()
                    && j.id
                        .as_deref()
                        .is_some_and(|id| id.eq_ignore_ascii_case(&item.acquire_id))
            });
        if in_jobs {
            DiscoverItemStatus::Adding
        } else {
            DiscoverItemStatus::Available
        }
    }

    pub fn is_discover_creator_followed(&self, source: &str, creator_url: &str, creator_name: &str) -> bool {
        let clean_url = creator_url.trim();
        let clean_name = creator_name.trim();
        self.discover_creators.iter().any(|c| {
            if !clean_url.is_empty() && c.url.eq_ignore_ascii_case(clean_url) {
                return true;
            }
            c.source.eq_ignore_ascii_case(source)
                && !clean_name.is_empty()
                && c.name.eq_ignore_ascii_case(clean_name)
        })
    }

    pub fn set_discover_source_filter(&mut self, source: Option<String>, cx: &mut Context<Self>) {
        self.discover_source_filter = source.clone();
        if let (Some(src), Some(cid)) = (source.as_deref(), self.discover_creator_filter.as_deref()) {
            let keep = self
                .discover_creators
                .iter()
                .any(|c| c.id == cid && c.source.eq_ignore_ascii_case(src));
            if !keep {
                self.discover_creator_filter = None;
            }
        }
        if self.discover_active_topic.is_some() {
            cx.notify();
        } else {
            self.refresh_discover_feed(false, cx);
        }
    }

    pub fn set_discover_creator_filter(&mut self, creator_id: Option<String>, cx: &mut Context<Self>) {
        self.discover_active_topic = None;
        self.discover_browse = None;
        self.discover_creator_filter = creator_id;
        self.refresh_discover_feed(false, cx);
    }

    pub fn refresh_discover_feed(&mut self, force_refresh: bool, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            self.discover_loading = false;
            cx.notify();
            return;
        };
        let source_filter = self.discover_source_filter.clone();
        let creator_filter = self.discover_creator_filter.clone();
        self.discover_loading = true;
        self.discover_error = None;
        cx.notify();

        let req_source = source_filter.clone();
        let req_creator = creator_filter.clone();
        let left = self.accounts_left;
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                client.get_discover_feed(req_source.as_deref(), req_creator.as_deref(), force_refresh, 40)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.discover_source_filter != source_filter
                    || this.discover_creator_filter != creator_filter
                    || this.accounts_left != left
                {
                    return;
                }
                this.discover_loading = false;
                match outcome {
                    Ok(feed) => {
                        let thumb_paths = collect_discover_thumbs(&feed.creators, &feed.items);
                        this.discover_creators = feed.creators.clone();
                        this.discover_feed = Some(feed);
                        this.discover_error = None;
                        this.prefetch_discover_thumbs(thumb_paths, cx);
                    }
                    Err(err) => {
                        this.discover_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn submit_discover_follow_input(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let raw = self.discover_follow_input.read(cx).value().trim().to_string();
        if raw.is_empty() {
            self.discover_error = Some(
                "Type a creator name, @handle, or paste a YouTube, Rumble, Odysee, PeerTube, or SoundCloud link.".into(),
            );
            cx.notify();
            return;
        }
        if let Some(src) = detect_direct_video_url(&raw) {
            self.clear_creator_suggestions(cx);
            self.discover_clear_input = true;
            self.open_external_video(raw, Some(src.to_string()), false, window, cx);
            return;
        }
        let lower = raw.to_ascii_lowercase();
        let is_direct = is_web_url(&raw) || lower.starts_with("peartube:") || raw.starts_with('@');
        if !is_direct && let Some(first) = self.discover_suggestions.first().cloned() {
            self.follow_creator_suggestion(first, cx);
            return;
        }
        self.clear_creator_suggestions(cx);
        self.follow_discover_creator(DiscoverFollowRequest::from_url(raw), true, cx);
    }

    pub fn follow_discover_creator(&mut self, req: DiscoverFollowRequest, from_input: bool, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        if self.discover_follow_busy {
            return;
        }
        let Some(client) = self.api_client() else {
            self.discover_error = Some("Local engine is still starting — try again in a moment.".into());
            cx.notify();
            return;
        };
        self.discover_follow_busy = true;
        self.discover_error = None;
        cx.notify();

        let left = self.accounts_left;
        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.follow_discover_creator(&req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                this.discover_follow_busy = false;
                match outcome {
                    Ok(_) if this.accounts_left != left => {}
                    Ok(reply) => {
                        let name = reply.creator.display_name().to_string();
                        if !reply.creator.source.is_empty() && !reply.creator.id.is_empty() {
                            this.push_account_put(
                                format!("discover:{}:{}", reply.creator.source, reply.creator.id),
                                json!({
                                    "source": reply.creator.source,
                                    "id": reply.creator.id,
                                    "name": reply.creator.name,
                                    "url": reply.creator.url,
                                    "handle": reply.creator.handle,
                                    "addedAt": now_epoch_ms(),
                                }),
                                cx,
                            );
                        }
                        this.discover_creators = reply.creators;
                        if let Some(browse) = &mut this.discover_browse {
                            for c in &mut browse.creators {
                                if c.url.eq_ignore_ascii_case(&reply.creator.url)
                                    || (c.source == reply.creator.source
                                        && c.name.eq_ignore_ascii_case(&reply.creator.name))
                                {
                                    c.followed = Some(true);
                                }
                            }
                        }
                        if let Some(vid) = &mut this.ext_video
                            && (vid.creator.url.eq_ignore_ascii_case(&reply.creator.url)
                                || (!reply.creator.id.is_empty() && vid.creator.id == reply.creator.id))
                        {
                            vid.creator.followed = true;
                            if vid.creator.id.is_empty() {
                                vid.creator.id = reply.creator.id.clone();
                            }
                        }
                        if let Some(ch) = &mut this.ext_channel
                            && (ch.creator.url.eq_ignore_ascii_case(&reply.creator.url)
                                || (!reply.creator.id.is_empty() && ch.creator.id == reply.creator.id))
                        {
                            ch.creator.followed = true;
                            if ch.creator.id.is_empty() {
                                ch.creator.id = reply.creator.id.clone();
                            }
                        }
                        if from_input {
                            this.discover_clear_input = true;
                        }
                        this.discover_error = None;
                        this.show_notice(format!("Following {name}").into(), cx);
                        if this.discover_active_topic.is_none() {
                            this.refresh_discover_feed(false, cx);
                        }
                    }
                    Err(err) => {
                        this.discover_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn unfollow_discover_creator(&mut self, creator_id: String, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            self.discover_error = Some("Local engine is still starting.".into());
            cx.notify();
            return;
        };
        let sync_source = self
            .discover_creators
            .iter()
            .find(|c| c.id == creator_id)
            .map(|c| c.source.clone())
            .unwrap_or_default();
        let target = creator_id.clone();
        let left = self.accounts_left;
        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.unfollow_discover_creator(&target)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| match outcome {
                Ok(_) if this.accounts_left != left => {}
                Ok(reply) => {
                    if !sync_source.is_empty() {
                        this.push_account_delete(format!("discover:{sync_source}:{creator_id}"), cx);
                    }
                    this.discover_creators = reply.creators;
                    if let Some(vid) = &mut this.ext_video
                        && vid.creator.id == creator_id
                    {
                        vid.creator.followed = false;
                    }
                    if let Some(ch) = &mut this.ext_channel
                        && ch.creator.id == creator_id
                    {
                        ch.creator.followed = false;
                    }
                    if this.discover_creator_filter.as_deref() == Some(creator_id.as_str()) {
                        this.discover_creator_filter = None;
                    }
                    if this.discover_active_topic.is_none() {
                        this.refresh_discover_feed(false, cx);
                    } else {
                        cx.notify();
                    }
                }
                Err(err) => {
                    this.discover_error = Some(err.into());
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub fn browse_discover_topic(&mut self, topic: String, cx: &mut Context<Self>) {
        let clean = topic.trim().to_string();
        if clean.is_empty() {
            return;
        }
        let Some(client) = self.api_client() else {
            self.discover_error = Some("Local engine is still starting.".into());
            cx.notify();
            return;
        };
        self.discover_active_topic = Some(clean.clone());
        self.discover_loading = true;
        self.discover_error = None;
        cx.notify();

        let query = clean.clone();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                client.browse_discover(
                    &query,
                    &["youtube", "soundcloud", "rumble", "odysee", "peertube"],
                    12,
                )
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.discover_active_topic.as_deref() != Some(clean.as_str()) {
                    return;
                }
                this.discover_loading = false;
                match outcome {
                    Ok(browse) => {
                        let thumb_paths = collect_discover_thumbs(&browse.creators, &browse.items);
                        this.discover_browse = Some(browse);
                        this.discover_error = None;
                        this.prefetch_discover_thumbs(thumb_paths, cx);
                    }
                    Err(err) => {
                        this.discover_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn clear_discover_browse(&mut self, cx: &mut Context<Self>) {
        self.discover_active_topic = None;
        self.discover_browse = None;
        self.discover_error = None;
        if self.discover_feed.is_none() && !self.discover_loading {
            self.refresh_discover_feed(false, cx);
        } else {
            cx.notify();
        }
    }

    pub fn add_discover_item_to_library(
        &mut self,
        item: DiscoverItem,
        audio_override: Option<bool>,
        cx: &mut Context<Self>,
    ) {
        let Some(writing) = self.begin_change(cx) else { return };
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };
        let audio = audio_override.unwrap_or(item.audio_only);
        let music = if audio {
            item.music.clone().or_else(|| {
                let artist = (!item.creator_name.trim().is_empty()).then(|| item.creator_name.clone());
                Some(MusicMeta {
                    title: Some(item.title.clone()),
                    artist,
                    ..Default::default()
                })
            })
        } else {
            item.music.clone()
        };
        let title = item.title.clone();
        let req = AcquireRequest {
            id: item.acquire_id.clone(),
            title: title.clone(),
            url: item.url.clone(),
            page: true,
            audio,
            music,
        };
        self.show_notice(format!("Saving “{title}” to your library…").into(), cx);

        cx.spawn(async move |this, cx| {
            let res = run_saving(writing, move || client.acquire(&req)).await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| match outcome {
                Ok(job) => {
                    this.jobs.retain(|j| j.job_id != job.job_id);
                    this.jobs.insert(0, job);
                    this.had_active_jobs = true;
                    this.ensure_jobs_poller(cx);
                    cx.notify();
                }
                Err(err) => this.fail(err, cx),
            });
        })
        .detach();
    }

    pub(crate) fn ensure_discover_thumb(&mut self, path: &str, cx: &mut Context<Self>) {
        let trimmed = path.trim();
        if trimmed.is_empty() {
            return;
        }
        if trimmed.starts_with("/v1/") {
            self.prefetch_discover_thumbs(vec![trimmed.to_string()], cx);
        } else if trimmed.starts_with("https://") {
            self.prefetch_external_thumbs(vec![trimmed.to_string()], cx);
        }
    }

    pub(crate) fn prefetch_discover_thumbs(&mut self, paths: Vec<String>, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        let mut to_fetch = Vec::new();
        for path in paths {
            if !path.starts_with("/v1/") {
                continue;
            }
            if self.discover_thumbs.contains_key(&path) || self.discover_thumbs_pending.contains(&path) {
                continue;
            }
            self.discover_thumbs_pending.insert(path.clone());
            to_fetch.push(path);
            if to_fetch.len() >= 24 {
                break;
            }
        }
        if to_fetch.is_empty() {
            return;
        }
        let svg_renderer = cx.svg_renderer();
        cx.spawn(async move |this, cx| {
            for chunk in to_fetch.chunks(6) {
                let batch = chunk.to_vec();
                let client_chunk = client.clone();
                let svg_chunk = svg_renderer.clone();
                let fetched = run_blocking(move || {
                    std::thread::scope(|s| {
                        let handles: Vec<_> = batch
                            .iter()
                            .map(|path| {
                                let p = path.clone();
                                let c = client_chunk.clone();
                                let svg = svg_chunk.clone();
                                s.spawn(move || {
                                    let img = c.get_bytes(&p).ok().and_then(|bytes| {
                                        decode_art_image(bytes, ART_MAX_THUMB_PX, false, svg)
                                    });
                                    (p, img)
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
                    let _ = this.update(cx, |this, _| {
                        for p in &to_fetch {
                            this.discover_thumbs_pending.remove(p);
                        }
                    });
                    break;
                };
                let updated = this.update(cx, |this, cx| {
                    let mut changed = false;
                    for (path, maybe_img) in results {
                        this.discover_thumbs_pending.remove(&path);
                        if let Some(img) = maybe_img {
                            this.store_thumb(path, img, cx);
                            changed = true;
                        }
                    }
                    if changed {
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    // ---- LUMEN v4.4 Discover tabs, live typeahead, music discovery & 30s previews ----

    pub fn set_discover_tab(&mut self, tab: DiscoverTab, cx: &mut Context<Self>) {
        if self.discover_tab == tab {
            return;
        }
        self.discover_tab = tab;
        if matches!(tab, DiscoverTab::Music | DiscoverTab::All)
            && self.discover_music.is_none()
            && !self.discover_music_loading
        {
            let mood = self.discover_music_mood.clone();
            self.load_music_discover(mood, String::new(), None, cx);
        }
        if matches!(tab, DiscoverTab::Cinema)
            && !self.external_catalog.loaded
            && !self.external_catalog.loading
        {
            let mt = self.external_catalog.media_type.clone();
            let q = self.external_catalog.query.clone();
            self.load_external_catalog(mt, q, cx);
        }
        cx.notify();
    }

    pub fn clear_creator_suggestions(&mut self, cx: &mut Context<Self>) {
        self.discover_suggest_seq = self.discover_suggest_seq.wrapping_add(1);
        self.discover_suggest_busy = false;
        self.discover_suggestions.clear();
        cx.notify();
    }

    pub fn trigger_creator_typeahead(&mut self, raw: String, cx: &mut Context<Self>) {
        let trimmed = raw.trim().to_string();
        self.discover_suggest_seq = self.discover_suggest_seq.wrapping_add(1);
        let seq = self.discover_suggest_seq;

        let lower = trimmed.to_ascii_lowercase();
        let is_direct_url = lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.starts_with("peartube:");
        if trimmed.chars().count() < 2 || is_direct_url {
            self.discover_suggest_busy = false;
            self.discover_suggestions.clear();
            cx.notify();
            return;
        }

        // Immediately surface matching local PearTube swarm channels while remote YouTube typeahead runs.
        let local_hits = self.matching_peartube_suggestions(&trimmed);
        self.discover_suggestions = local_hits.clone();
        self.discover_suggest_busy = true;
        cx.notify();

        let q = trimmed.clone();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(280)).await;
            let still_current = this
                .read_with(cx, |this, _| this.discover_suggest_seq == seq)
                .unwrap_or(false);
            if !still_current {
                return;
            }
            let query_owned = q.clone();
            let (client, p2p_only) = this
                .read_with(cx, |this, _| (this.api_client(), this.is_p2p_only_metadata()))
                .unwrap_or((None, true));
            let remote = run_blocking(move || {
                search_creators_typeahead_with_policy(&query_owned, client.as_ref(), p2p_only)
            })
            .await
            .unwrap_or_default();

            let _ = this.update(cx, |this, cx| {
                if this.discover_suggest_seq != seq {
                    return;
                }
                this.discover_suggest_busy = false;
                let mut merged = remote;
                for local in this.matching_peartube_suggestions(&q) {
                    if !merged.iter().any(|m| m.url == local.url) {
                        merged.push(local);
                    }
                }
                let avatar_urls: Vec<String> = merged
                    .iter()
                    .map(|c| c.avatar_url.clone())
                    .filter(|u| u.starts_with("https://"))
                    .collect();
                this.discover_suggestions = merged;
                this.prefetch_external_thumbs(avatar_urls, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn matching_peartube_suggestions(&self, query: &str) -> Vec<CreatorSuggestion> {
        let needle = query.trim().trim_start_matches('@').to_ascii_lowercase();
        if needle.is_empty() {
            return Vec::new();
        }
        let Some(status) = &self.status else {
            return Vec::new();
        };
        status
            .discovered_sources
            .iter()
            .filter(|d| {
                d.title.to_ascii_lowercase().contains(&needle)
                    || d.key.to_ascii_lowercase().starts_with(&needle)
            })
            .take(3)
            .map(|d| {
                let name = if d.title.trim().is_empty() {
                    format!("{}…", &d.key[..8.min(d.key.len())])
                } else {
                    d.title.clone()
                };
                let via = if d.via.is_empty() { "Local network".to_string() } else { d.via.clone() };
                CreatorSuggestion {
                    source: "peartube".to_string(),
                    name,
                    handle: format!("{}…", &d.key[..10.min(d.key.len())]),
                    subtitle: format!("PearTube channel · {via}"),
                    url: format!("peartube://{}/{}?name={}", d.kind, d.key, d.title),
                    avatar_url: String::new(),
                }
            })
            .collect()
    }

    pub fn follow_creator_suggestion(&mut self, suggestion: CreatorSuggestion, cx: &mut Context<Self>) {
        self.clear_creator_suggestions(cx);
        self.discover_clear_input = true;
        if suggestion.source == "peartube" {
            self.open_uri_or_key(suggestion.url, cx);
            return;
        }
        let req = DiscoverFollowRequest {
            url: suggestion.url,
            source: Some(suggestion.source),
            name: Some(suggestion.name),
            channel_id: None,
            handle: (!suggestion.handle.is_empty()).then_some(suggestion.handle),
        };
        self.follow_discover_creator(req, true, cx);
    }

    pub fn library_seed_artists(&self) -> Vec<String> {
        self.catalog
            .artists
            .iter()
            .filter(|a| !a.name.trim().is_empty() && a.name != "Unknown artist")
            .take(8)
            .map(|a| a.name.clone())
            .collect()
    }

    pub fn load_music_discover(
        &mut self,
        mood: String,
        query: String,
        artist_focus: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.discover_music_seq = self.discover_music_seq.wrapping_add(1);
        let seq = self.discover_music_seq;
        self.discover_music_mood = mood.clone();
        self.discover_music_query = query.clone();
        self.discover_music_artist_focus = artist_focus;
        self.discover_music_loading = true;
        cx.notify();

        let seeds = self.library_seed_artists();
        let client = self.api_client();
        let p2p_only = self.is_p2p_only_metadata();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                fetch_music_discover_with_policy(&mood, &query, &seeds, client.as_ref(), p2p_only)
            })
            .await;
            let _ = this.update(cx, |this, cx| {
                if this.discover_music_seq != seq {
                    return;
                }
                this.discover_music_loading = false;
                if let Ok(data) = res {
                    this.discover_music = Some(data);
                    this.prefetch_discover_music_art(cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn select_music_mood(&mut self, mood: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.discover_music_input
            .update(cx, |inp, cx| inp.set_value("", window, cx));
        self.load_music_discover(mood.to_string(), String::new(), None, cx);
    }

    pub fn explore_music_artist(&mut self, artist: String, window: &mut Window, cx: &mut Context<Self>) {
        let clean = artist.trim().to_string();
        if clean.is_empty() {
            return;
        }
        self.detail = None;
        self.cmdk_open = false;
        self.menu_drawer_open = false;
        self.room = Room::Listen(ListenTab::Albums);
        self.listen_discover_mode = true;
        self.discover_tab = DiscoverTab::Music;
        self.discover_music_input
            .update(cx, |inp, cx| inp.set_value(clean.clone(), window, cx));
        let mood = self.discover_music_mood.clone();
        self.load_music_discover(mood, clean.clone(), Some(clean), cx);
    }

    pub fn search_music_discover_input(&mut self, cx: &mut Context<Self>) {
        let q = self.discover_music_input.read(cx).value().trim().to_string();
        let mood = self.discover_music_mood.clone();
        if q.is_empty() {
            self.load_music_discover(mood, String::new(), None, cx);
        } else {
            self.load_music_discover(mood, q, None, cx);
        }
    }

    pub fn is_discover_song_playing(&self, song_id: &str) -> bool {
        self.music_is_playing()
            && self
                .music_queue
                .current()
                .is_some_and(|t| t.entry.key == format!("discover-song:{song_id}"))
    }

    /// Immediately resolves and streams a full-length track from YouTube/SoundCloud
    /// directly into the native `MusicAudio` player and floating Music Mini-Player.
    pub fn stream_full_discover_song(&mut self, song: SuggestedSong, window: &mut Window, cx: &mut Context<Self>) {
        let song_key = format!("discover-song:{}", song.id);
        if self
            .music_queue
            .current()
            .is_some_and(|t| t.entry.key == song_key)
        {
            self.toggle_music_play(window, cx);
            return;
        }
        let Some(client) = self.api_client() else {
            self.show_notice("Local engine is still starting — try again in a moment.".into(), cx);
            return;
        };

        self.discover_song_stream_seq = self.discover_song_stream_seq.wrapping_add(1);
        let seq = self.discover_song_stream_seq;
        let song_id = song.id.clone();
        self.discover_song_streaming_id = Some(song_id.clone());
        cx.notify();

        let base_query = format!("{} {}", song.artist.trim(), song.title.trim());
        let audio_query = format!("{base_query} official audio");
        let target_dur = song.duration_secs;
        cx.spawn_in(window, async move |this, cx| {
            let resolved: Result<(String, Option<u64>, String), String> = run_blocking(move || {
                let pick_best = |items: Vec<DiscoverItem>| -> Option<DiscoverItem> {
                    items.into_iter().min_by_key(|it| {
                        let title_low = it.title.to_lowercase();
                        let creator_low = it.creator_name.to_lowercase();
                        let is_topic = creator_low.contains("topic") || title_low.contains("official audio");
                        let is_bad = title_low.contains("reaction")
                            || title_low.contains("interview")
                            || title_low.contains("cover")
                            || title_low.contains("karaoke")
                            || title_low.contains("1 hour");
                        let dur_penalty = match (target_dur, it.duration) {
                            (t, Some(d)) if t > 0 => d.abs_diff(t),
                            _ => 45,
                        };
                        (if is_bad { 2u8 } else if is_topic { 0u8 } else { 1u8 }, dur_penalty)
                    })
                };
                let mut hit = client
                    .browse_discover(&audio_query, &["youtube"], 6)
                    .ok()
                    .and_then(|res| pick_best(res.items));
                if hit.is_none() {
                    hit = client
                        .browse_discover(&base_query, &["youtube"], 6)
                        .ok()
                        .and_then(|res| pick_best(res.items));
                }
                if hit.is_none() {
                    hit = client
                        .browse_discover(&base_query, &["soundcloud"], 5)
                        .ok()
                        .and_then(|res| res.items.into_iter().next());
                }
                let item = hit.ok_or_else(|| format!("No instant stream found for “{base_query}”. Try + Get for Soulseek."))?;
                let watch = client.watch_discover_video(&item.url, Some(&item.source), None, true)?;
                // Prefer the local relay proxy stream URL: CDNs like googlevideo.com reject
                // direct HTTP HEAD requests with 403 and require custom headers, whereas the
                // local proxy handles HEAD -> 1-byte Range fallback and keeps a warm TLS pool.
                let raw_url = if !watch.stream_url.trim().is_empty() {
                    watch.stream_url.clone()
                } else {
                    watch
                        .qualities
                        .iter()
                        .find(|q| !q.stream_url.trim().is_empty())
                        .map(|q| q.stream_url.clone())
                        .unwrap_or_default()
                };
                let full_url = if !raw_url.trim().is_empty() {
                    client.resolve_api_url(&raw_url)
                } else if !watch.direct_url.trim().is_empty() {
                    watch.direct_url.clone()
                } else {
                    return Err("Could not open audio stream for this track.".to_string());
                };
                let src = watch.source_label().to_string();
                Ok((full_url, watch.duration, src))
            })
            .await
            .and_then(|r| r);

            let _ = this.update_in(cx, |this, window, cx| {
                if this.discover_song_stream_seq != seq {
                    return;
                }
                this.discover_song_streaming_id = None;
                match resolved {
                    Ok((stream_url, dur_secs, source_lbl)) => {
                        let album_name = if song.album.trim().is_empty() {
                            song.title.clone()
                        } else {
                            song.album.clone()
                        };
                        if !song.art_url.is_empty()
                            && let Some(img) = this.discover_thumbs.get(&song.art_url).cloned()
                            && let Some(cov_key) = album_cover_key(&song.artist, &album_name)
                        {
                            this.store_thumb(cov_key, img, cx);
                        }
                        if let Some(d) = dur_secs.or((song.duration_secs > 0).then_some(song.duration_secs)) {
                            this.track_durations.insert(song_key.clone(), d);
                        }
                        let seed = crate::catalog::sleeve_hash(&format!("{}::{}", song.artist, album_name));
                        let entry = Entry {
                            key: song_key,
                            id: format!("yt:{}", song.id),
                            title: song.title.clone(),
                            stream_url,
                            source: source_lbl,
                            source_kind: "discover-audio".to_string(),
                            base_title: album_name.clone(),
                            music: Some(MusicMeta {
                                title: Some(song.title.clone()),
                                artist: Some(song.artist.clone()),
                                ..MusicMeta::default()
                            }),
                            ..Entry::default()
                        };
                        let track = TrackItem {
                            entry,
                            title: song.title.clone(),
                            artist: song.artist.clone(),
                            album: album_name.clone(),
                            album_key: String::new(),
                            hue: seed % 360,
                            seed,
                            monogram: crate::catalog::monogram(&album_name),
                            track_no: String::new(),
                        };
                        this.play_music_list(
                            vec![track],
                            0,
                            if song.artist.is_empty() {
                                "Instant Stream".to_string()
                            } else {
                                song.artist.clone()
                            },
                            Some(false),
                            window,
                            cx,
                        );
                    }
                    Err(err) => {
                        this.show_notice(err.into(), cx);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub fn video_poster_image(&self, tile: &crate::catalog::VideoTile) -> Option<Arc<RenderImage>> {
        let imdb = tile.imdb.as_deref()?;
        if let Some(img) = self.discover_thumbs.get(&format!("poster:{imdb}")) {
            return Some(img.clone());
        }
        let url = crate::api::imdb_poster_url(imdb)?;
        self.discover_thumbs.get(&url).cloned()
    }

    pub fn video_backdrop_image(&self, imdb: Option<&str>) -> Option<Arc<RenderImage>> {
        let imdb = imdb?;
        if let Some(img) = self.discover_thumbs.get(&format!("backdrop:{imdb}")) {
            return Some(img.clone());
        }
        let url = crate::api::imdb_backdrop_url(imdb)?;
        self.discover_thumbs.get(&url).cloned()
    }

    pub fn video_logo_image(&self, imdb: Option<&str>) -> Option<Arc<RenderImage>> {
        let imdb = imdb?;
        if let Some(img) = self.discover_thumbs.get(&format!("logo:{imdb}")) {
            return Some(img.clone());
        }
        let url = crate::api::imdb_logo_url(imdb)?;
        self.discover_thumbs.get(&url).cloned()
    }

    pub fn prefetch_hero_art(&mut self, imdb: String, backdrop_hint: Option<String>, cx: &mut Context<Self>) {
        if imdb.trim().is_empty() || self.is_p2p_only_metadata() {
            return;
        }
        let bg_key = format!("backdrop:{imdb}");
        let logo_key = format!("logo:{imdb}");
        let need_bg = !self.discover_thumbs.contains_key(&bg_key)
            && !self.discover_thumbs_pending.contains(&bg_key)
            && !self.is_thumb_recently_failed(&bg_key);
        let need_logo = !self.discover_thumbs.contains_key(&logo_key)
            && !self.discover_thumbs_pending.contains(&logo_key)
            && !self.is_thumb_recently_failed(&logo_key);
        if !need_bg && !need_logo {
            return;
        }
        if need_bg {
            self.discover_thumbs_pending.insert(bg_key.clone());
        }
        if need_logo {
            self.discover_thumbs_pending.insert(logo_key.clone());
        }
        let client = self.api_client();
        let p2p_only = self.is_p2p_only_metadata();
        let svg_renderer = cx.svg_renderer();
        let bg_key_req = bg_key.clone();
        let logo_key_req = logo_key.clone();
        cx.spawn(async move |this, cx| {
            let imdb_req = imdb.clone();
            let res = run_blocking(move || {
                let decode = |cache_k: &str, u: &str, max_px: u32, preserve_alpha: bool| {
                    fetch_art_bytes(u, client.as_ref(), p2p_only).ok().and_then(|bytes| {
                        decode_and_cache_art_image_with_bytes(
                            cache_k,
                            bytes,
                            max_px,
                            preserve_alpha,
                            p2p_only,
                            svg_renderer.clone(),
                        )
                    })
                };
                let bg = if need_bg {
                    if let Some((hit, cached_bytes)) = read_cached_art_image_with_bytes(
                        &bg_key_req,
                        ART_MAX_BACKDROP_PX,
                        false,
                        p2p_only,
                        svg_renderer.clone(),
                    ) {
                        peartube::api::enqueue_meta_art_writeback(
                            client.as_ref(),
                            peartube::api::MetaCardWriteback {
                                imdb: imdb_req.clone(),
                                is_backdrop: true,
                                ..Default::default()
                            },
                            cached_bytes,
                            true,
                        );
                        Some(hit)
                    } else if let Some(api) = client.as_ref()
                        && let Ok(Some(card)) = api.meta_card_fast(&imdb_req)
                        && let Some(p2p_bg) = card.backdrop_url.as_deref()
                        && p2p_bg.starts_with("/v1/art/")
                        && let Some((hit, _)) = decode(&bg_key_req, p2p_bg, ART_MAX_BACKDROP_PX, false)
                    {
                        Some(hit)
                    } else {
                        let fetched = backdrop_hint
                            .as_deref()
                            .filter(|s| !s.trim().is_empty())
                            .and_then(|u| decode(&bg_key_req, u, ART_MAX_BACKDROP_PX, false))
                            .or_else(|| {
                                imdb_backdrop_url(&imdb_req)
                                    .as_deref()
                                    .and_then(|u| decode(&bg_key_req, u, ART_MAX_BACKDROP_PX, false))
                            });
                        if let Some((hit, resized_bytes)) = fetched {
                            peartube::api::enqueue_meta_art_writeback(
                                client.as_ref(),
                                peartube::api::MetaCardWriteback {
                                    imdb: imdb_req.clone(),
                                    is_backdrop: true,
                                    ..Default::default()
                                },
                                resized_bytes,
                                false,
                            );
                            Some(hit)
                        } else {
                            None
                        }
                    }
                } else {
                    None
                };
                let logo = if need_logo {
                    read_cached_art_image(&logo_key_req, ART_MAX_LOGO_PX, true, p2p_only, svg_renderer.clone())
                        .or_else(|| {
                            imdb_logo_url(&imdb_req)
                                .as_deref()
                                .and_then(|u| decode(&logo_key_req, u, ART_MAX_LOGO_PX, true).map(|(img, _)| img))
                        })
                } else {
                    None
                };
                (bg, logo)
            })
            .await;

            let _ = this.update(cx, |this, cx| {
                if need_bg {
                    this.discover_thumbs_pending.remove(&bg_key);
                }
                if need_logo {
                    this.discover_thumbs_pending.remove(&logo_key);
                }
                if let Ok((bg, logo)) = res {
                    if let Some(img) = bg {
                        this.store_thumb(bg_key, img, cx);
                    } else if need_bg {
                        this.mark_thumb_failed(bg_key);
                    }
                    if let Some(img) = logo {
                        this.store_thumb(logo_key, img, cx);
                    } else if need_logo {
                        this.mark_thumb_failed(logo_key);
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn prefetch_catalog_posters(&mut self, cx: &mut Context<Self>) {
        let client = self.api_client();
        let p2p_only = self.is_p2p_only_metadata();
        let mut seen = HashSet::new();
        let mut targets: Vec<(String, bool, peartube::api::MetaCardWriteback)> = Vec::new();

        // 1. Prioritize unfinished/resume videos first so Home & Watch hero backdrops pop in immediately.
        let mut ordered: Vec<&VideoTile> = Vec::new();
        for res in self.unfinished_videos() {
            if let Some(tile) = self
                .catalog
                .movies
                .iter()
                .chain(self.catalog.series.iter())
                .find(|t| t.items.iter().any(|i| i.entry.key == res.entry.key || i.entry.id == res.entry.id))
            {
                ordered.push(tile);
            }
        }
        // 2. Follow with movies + series merged and sorted A-Z, matching Home's "Movies and series" shelf
        //    and Watch -> Rows -> All, so visible top-of-screen series are never queued behind 100+ movies.
        let mut merged: Vec<&VideoTile> = self
            .catalog
            .movies
            .iter()
            .chain(self.catalog.series.iter())
            .collect();
        merged.sort_by(|a, b| {
            a.title
                .to_lowercase()
                .cmp(&b.title.to_lowercase())
                .then_with(|| a.key.cmp(&b.key))
        });
        ordered.extend(merged);

        for (idx, tile) in ordered.into_iter().enumerate() {
            let Some(imdb) = tile.imdb.as_deref() else {
                continue;
            };
            if !seen.insert(imdb.to_string()) {
                continue;
            }
            let poster_key = format!("poster:{imdb}");
            let want_bg = idx < 1;
            let bg_key = format!("backdrop:{imdb}");
            let need_poster = !self.discover_thumbs.contains_key(&poster_key)
                && !self.discover_thumbs_pending.contains(&poster_key)
                && !self.is_thumb_recently_failed(&poster_key);
            let need_bg = want_bg
                && !self.discover_thumbs.contains_key(&bg_key)
                && !self.discover_thumbs_pending.contains(&bg_key)
                && !self.is_thumb_recently_failed(&bg_key);
            if !need_poster && !need_bg {
                continue;
            }
            if need_poster {
                self.discover_thumbs_pending.insert(poster_key);
            }
            if need_bg {
                self.discover_thumbs_pending.insert(bg_key);
            }
            let kind = match tile.kind {
                crate::catalog::VideoKind::Series => Some("series".to_string()),
                crate::catalog::VideoKind::Movie => Some("movie".to_string()),
                _ => None,
            };
            let year = tile
                .year
                .as_deref()
                .and_then(|y| y.trim().parse::<u16>().ok());
            let meta_info = peartube::api::MetaCardWriteback {
                imdb: imdb.to_string(),
                kind,
                title: (!tile.title.trim().is_empty()).then(|| tile.title.clone()),
                year,
                rating_x10: None,
                genres: Vec::new(),
                is_backdrop: false,
            };
            targets.push((imdb.to_string(), need_bg, meta_info));
            if targets.len() >= 64 {
                break;
            }
        }
        if targets.is_empty() {
            return;
        }

        let svg_renderer = cx.svg_renderer();
        cx.spawn(async move |this, cx| {
            for chunk in targets.chunks(6) {
                let batch = chunk.to_vec();
                let client_chunk = client.clone();
                let svg_chunk = svg_renderer.clone();
                let fetched = run_blocking(move || {
                    std::thread::scope(|s| {
                        let handles: Vec<_> = batch
                            .iter()
                            .map(|(imdb, want_bg, meta_info)| {
                                let imdb = imdb.clone();
                                let want_bg = *want_bg;
                                let meta_info = meta_info.clone();
                                let c = client_chunk.clone();
                                let svg = svg_chunk.clone();
                                s.spawn(move || {
                                    let p_key = format!("poster:{imdb}");
                                    let b_key = format!("backdrop:{imdb}");
                                    let cached_poster = read_cached_art_image_with_bytes(
                                        &p_key,
                                        ART_MAX_POSTER_PX,
                                        false,
                                        p2p_only,
                                        svg.clone(),
                                    )
                                    .map(|(img, bytes)| {
                                        peartube::api::enqueue_meta_art_writeback(
                                            c.as_ref(),
                                            meta_info.clone(),
                                            bytes,
                                            true,
                                        );
                                        img
                                    });
                                    let cached_bg = if want_bg {
                                        read_cached_art_image_with_bytes(
                                            &b_key,
                                            ART_MAX_BACKDROP_PX,
                                            false,
                                            p2p_only,
                                            svg.clone(),
                                        )
                                        .map(|(img, bytes)| {
                                            let mut bg_info = meta_info.clone();
                                            bg_info.is_backdrop = true;
                                            peartube::api::enqueue_meta_art_writeback(
                                                c.as_ref(),
                                                bg_info,
                                                bytes,
                                                true,
                                            );
                                            img
                                        })
                                    } else {
                                        None
                                    };
                                    if cached_poster.is_some() && (!want_bg || cached_bg.is_some()) {
                                        return (imdb, want_bg, cached_poster, cached_bg);
                                    }
                                    let resolved =
                                        resolve_video_art_with_options(&imdb, c.as_ref(), p2p_only, want_bg);
                                    let decode_url = |cache_k: &str, u: &str, max_px: u32| {
                                        fetch_art_bytes(u, c.as_ref(), p2p_only).ok().and_then(|bytes| {
                                            decode_and_cache_art_image_with_bytes(
                                                cache_k,
                                                bytes,
                                                max_px,
                                                false,
                                                p2p_only,
                                                svg.clone(),
                                            )
                                        })
                                    };
                                    let mut poster_img = cached_poster;
                                    if poster_img.is_none()
                                        && let Some(u) = resolved.poster_url.as_deref()
                                        && let Some((img, resized)) = decode_url(&p_key, u, ART_MAX_POSTER_PX)
                                    {
                                        if !p2p_only && !u.starts_with("/v1/art/") {
                                            peartube::api::enqueue_meta_art_writeback(
                                                c.as_ref(),
                                                meta_info.clone(),
                                                resized,
                                                false,
                                            );
                                        }
                                        poster_img = Some(img);
                                    }
                                    if poster_img.is_none()
                                        && !p2p_only
                                        && let Some(fallback_url) = imdb_poster_url(&imdb)
                                        && resolved.poster_url.as_deref() != Some(fallback_url.as_str())
                                        && let Some((img, resized)) = decode_url(&p_key, &fallback_url, ART_MAX_POSTER_PX)
                                    {
                                        peartube::api::enqueue_meta_art_writeback(
                                            c.as_ref(),
                                            meta_info.clone(),
                                            resized,
                                            false,
                                        );
                                        poster_img = Some(img);
                                    }
                                    if poster_img.is_none()
                                        && let Some(th) = resolved.thumb_hash.as_deref()
                                        && let Some((w, h, rgba)) = peartube::thumbhash::decode_base64_thumbhash(th)
                                        && let Some(png) = peartube::thumbhash::rgba_to_png(w, h, &rgba)
                                    {
                                        poster_img = decode_art_image(png, ART_MAX_POSTER_PX, false, svg.clone());
                                    }
                                    let mut bg_img = cached_bg;
                                    if want_bg
                                        && bg_img.is_none()
                                        && let Some(u) = resolved.backdrop_url.as_deref()
                                        && let Some((img, resized)) = decode_url(&b_key, u, ART_MAX_BACKDROP_PX)
                                    {
                                        if !p2p_only && !u.starts_with("/v1/art/") {
                                            let mut bg_info = meta_info.clone();
                                            bg_info.is_backdrop = true;
                                            peartube::api::enqueue_meta_art_writeback(
                                                c.as_ref(),
                                                bg_info,
                                                resized,
                                                false,
                                            );
                                        }
                                        bg_img = Some(img);
                                    }
                                    if want_bg
                                        && bg_img.is_none()
                                        && !p2p_only
                                        && let Some(fallback_bg) = imdb_backdrop_url(&imdb)
                                        && resolved.backdrop_url.as_deref() != Some(fallback_bg.as_str())
                                        && let Some((img, resized)) = decode_url(&b_key, &fallback_bg, ART_MAX_BACKDROP_PX)
                                    {
                                        let mut bg_info = meta_info.clone();
                                        bg_info.is_backdrop = true;
                                        peartube::api::enqueue_meta_art_writeback(
                                            c.as_ref(),
                                            bg_info,
                                            resized,
                                            false,
                                        );
                                        bg_img = Some(img);
                                    }
                                    (imdb, want_bg, poster_img, bg_img)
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
                    break;
                };
                let updated = this.update(cx, |this, cx| {
                    let mut changed = false;
                    for (imdb, want_bg, poster_img, bg_img) in results {
                        let p_key = format!("poster:{imdb}");
                        this.discover_thumbs_pending.remove(&p_key);
                        if let Some(img) = poster_img {
                            this.store_thumb(p_key, img, cx);
                            changed = true;
                        } else {
                            this.mark_thumb_failed(p_key);
                        }
                        if want_bg {
                            let b_key = format!("backdrop:{imdb}");
                            this.discover_thumbs_pending.remove(&b_key);
                            if let Some(img) = bg_img {
                                this.store_thumb(b_key, img, cx);
                                changed = true;
                            } else {
                                this.mark_thumb_failed(b_key);
                            }
                        }
                    }
                    if changed {
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    pub fn album_cover(&self, artist: &str, album: &str) -> Option<Arc<RenderImage>> {
        if let Some(key) = album_cover_key(artist, album)
            && let Some(img) = self.discover_thumbs.get(&key)
        {
            return Some(Arc::clone(img));
        }
        let primary = primary_artist(artist);
        if !primary.is_empty()
            && !primary.eq_ignore_ascii_case(artist.trim())
            && let Some(key) = album_cover_key(&primary, album)
            && let Some(img) = self.discover_thumbs.get(&key)
        {
            return Some(Arc::clone(img));
        }
        None
    }

    pub fn artist_sleeves_with_covers(
        &self,
        artist: &ArtistGroup,
    ) -> Vec<(u32, u32, String, Option<Arc<RenderImage>>)> {
        let mut out = Vec::with_capacity(3);
        for key in artist.album_keys.iter().take(3) {
            if let Some(alb) = self.catalog.album_by_key(key) {
                let cover = self.album_cover(&alb.artist, &alb.album);
                out.push((alb.hue, alb.seed, alb.monogram.clone(), cover));
            }
        }
        if out.is_empty() {
            for (h, s, m) in artist.sleeves.iter().take(3) {
                out.push((*h, *s, m.clone(), None));
            }
        }
        out
    }

    pub fn prefetch_album_covers(&mut self, cx: &mut Context<Self>) {
        let client = self.api_client();
        let p2p_only = self.is_p2p_only_metadata();
        let mut seen = HashSet::new();
        // (cache_key, primary_cache_key, artist, album, year, mbid, dz_album, release_keys, local_stream_url, synced_url)
        let mut targets: Vec<(
            String,
            Option<String>,
            String,
            String,
            Option<String>,
            Option<String>,
            Option<String>,
            Vec<String>,
            Option<String>,
            Option<String>,
        )> = Vec::new();

        // 1. Prioritize currently playing track's album first so the dock & Playing view update immediately.
        let mut ordered_albums: Vec<usize> = Vec::with_capacity(self.catalog.albums.len());
        if let Some(cur) = self.music_queue.current()
            && let Some(idx) = self
                .catalog
                .albums
                .iter()
                .position(|a| a.key == cur.album_key)
        {
            ordered_albums.push(idx);
        }
        for idx in 0..self.catalog.albums.len() {
            if !ordered_albums.contains(&idx) {
                ordered_albums.push(idx);
            }
        }

        for idx in ordered_albums {
            let alb = &self.catalog.albums[idx];
            let Some(cache_key) = album_cover_key(&alb.artist, &alb.album) else {
                continue;
            };
            if !seen.insert(cache_key.clone()) {
                continue;
            }
            if self.discover_thumbs.contains_key(&cache_key)
                || self.discover_thumbs_pending.contains(&cache_key)
                || self.is_thumb_recently_failed(&cache_key)
            {
                continue;
            }
            let primary = primary_artist(&alb.artist);
            let primary_key = if !primary.is_empty() && !primary.eq_ignore_ascii_case(alb.artist.trim()) {
                album_cover_key(&primary, &alb.album).filter(|pk| pk != &cache_key)
            } else {
                None
            };
            let synced_url = self
                .synced_album_art
                .get(&cache_key)
                .or_else(|| primary_key.as_ref().and_then(|pk| self.synced_album_art.get(pk)))
                .cloned();
            let local_stream_url = alb.items.iter().find_map(|t| {
                if !is_saved(&t.entry) {
                    return None;
                }
                if peartube::media_source::is_p2p_entry(&t.entry) {
                    return Some(format!("ipc-p2p:{}", t.entry.key));
                }
                if t.entry.stream_url.is_empty() {
                    return None;
                }
                let u = t.entry.stream_url.trim();
                if u.starts_with("http://127.0.0.1:") || u.starts_with("http://localhost:") {
                    Some(u.to_string())
                } else {
                    client.as_ref().map(|c| c.resolve_local_art_url(u))
                }
            });
            let album_year = alb.items.iter().find_map(|t| t.entry.year.clone());
            let album_mbid = alb
                .items
                .iter()
                .find_map(|t| t.entry.music.as_ref().and_then(|m| m.mbid.clone()));
            let album_dz = alb
                .items
                .iter()
                .find_map(|t| t.entry.music.as_ref().and_then(|m| m.dz_album.clone()));
            self.discover_thumbs_pending.insert(cache_key.clone());
            targets.push((
                cache_key,
                primary_key,
                alb.artist.clone(),
                alb.album.clone(),
                album_year,
                album_mbid,
                album_dz,
                alb.all_keys.clone(),
                local_stream_url,
                synced_url,
            ));
            if targets.len() >= 64 {
                break;
            }
        }
        if targets.is_empty() {
            return;
        }

        let svg_renderer = cx.svg_renderer();
        cx.spawn(async move |this, cx| {
            for chunk in targets.chunks(6) {
                let batch = chunk.to_vec();
                let client_chunk = client.clone();
                let svg_chunk = svg_renderer.clone();
                let fetched = run_blocking(move || {
                    std::thread::scope(|s| {
                        let handles: Vec<_> = batch
                            .iter()
                            .map(|(cache_key, primary_key, artist, album, year, mbid, dz_album, release_keys, local_url, synced_url)| {
                                let cache_key = cache_key.clone();
                                let primary_key = primary_key.clone();
                                let artist = artist.clone();
                                let album = album.clone();
                                let year = year.clone();
                                let mbid = mbid.clone();
                                let dz_album = dz_album.clone();
                                let release_keys = release_keys.clone();
                                let local_url = local_url.clone();
                                let synced_url = synced_url.clone();
                                let c = client_chunk.clone();
                                let svg = svg_chunk.clone();
                                s.spawn(move || {
                                    let mut cover_img: Option<Arc<RenderImage>> = read_cached_art_image(
                                        &cache_key,
                                        ART_MAX_COVER_PX,
                                        false,
                                        p2p_only,
                                        svg.clone(),
                                    );
                                    let mut resolved_sync_url: Option<String> = None;

                                    if cover_img.is_none()
                                        && !p2p_only
                                        && let Some(su) = synced_url.as_deref()
                                        && let Ok(bytes) = fetch_art_bytes(su, c.as_ref(), p2p_only)
                                    {
                                        cover_img = decode_and_cache_art_image(
                                            &cache_key,
                                            bytes,
                                            ART_MAX_COVER_PX,
                                            false,
                                            p2p_only,
                                            svg.clone(),
                                        );
                                    }

                                    if cover_img.is_none() {
                                        let resolved = resolve_album_art_with_ids(
                                            &artist,
                                            &album,
                                            year.as_deref(),
                                            mbid.as_deref(),
                                            dz_album.as_deref(),
                                            &release_keys,
                                            local_url.as_deref(),
                                            c.as_ref(),
                                            p2p_only,
                                        );
                                        cover_img = resolved.embedded_bytes.and_then(|bytes| {
                                            decode_and_cache_art_image(
                                                &cache_key,
                                                bytes,
                                                ART_MAX_COVER_PX,
                                                false,
                                                p2p_only,
                                                svg.clone(),
                                            )
                                        });
                                        if cover_img.is_none() {
                                            for url in &resolved.cover_urls {
                                                if let Ok(bytes) = fetch_art_bytes(url, c.as_ref(), p2p_only)
                                                    && let Some(img) = decode_and_cache_art_image(
                                                        &cache_key,
                                                        bytes,
                                                        ART_MAX_COVER_PX,
                                                        false,
                                                        p2p_only,
                                                        svg.clone(),
                                                    )
                                                {
                                                    cover_img = Some(img);
                                                    if url.starts_with("https://") && is_allowed_image_url(url) {
                                                        resolved_sync_url = Some(url.clone());
                                                    }
                                                    break;
                                                }
                                            }
                                        }
                                        if cover_img.is_none()
                                            && let Some(th) = resolved.thumb_hash.as_deref()
                                            && let Some((w, h, rgba)) = peartube::thumbhash::decode_base64_thumbhash(th)
                                            && let Some(png) = peartube::thumbhash::rgba_to_png(w, h, &rgba)
                                        {
                                            cover_img = decode_art_image(png, ART_MAX_COVER_PX, false, svg.clone());
                                        }
                                    }
                                    (cache_key, primary_key, artist, album, cover_img, resolved_sync_url)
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
                    break;
                };
                let updated = this.update(cx, |this, cx| {
                    let mut changed = false;
                    let now_ms = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    for (cache_key, primary_key, artist, album, cover_img, resolved_sync_url) in results {
                        this.discover_thumbs_pending.remove(&cache_key);
                        if let Some(img) = cover_img {
                            if let Some(pk) = primary_key {
                                this.store_thumb(pk, Arc::clone(&img), cx);
                            }
                            if let Some(sync_url) = resolved_sync_url
                                && this.synced_album_art.get(&cache_key).map(String::as_str) != Some(sync_url.as_str())
                            {
                                this.synced_album_art.insert(cache_key.clone(), sync_url.clone());
                                let raw_key = cache_key.strip_prefix("album:").unwrap_or(&cache_key);
                                this.push_account_put(
                                    format!("art:{raw_key}"),
                                    json!({
                                        "artist": artist,
                                        "album": album,
                                        "url": sync_url,
                                        "updatedAt": now_ms,
                                    }),
                                    cx,
                                );
                            }
                            this.store_thumb(cache_key, img, cx);
                            changed = true;
                        } else {
                            this.mark_thumb_failed(cache_key);
                        }
                    }
                    if changed {
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    pub fn prefetch_external_thumbs(&mut self, urls: Vec<String>, cx: &mut Context<Self>) {
        let client = self.api_client();
        let p2p_only = self.is_p2p_only_metadata();
        let mut to_fetch = Vec::new();
        for url in urls {
            let is_local = url.starts_with("/v1/")
                || client
                    .as_ref()
                    .is_some_and(|c| c.local_path_for(&url).is_some());
            if !is_local && (p2p_only || !url.starts_with("https://")) {
                continue;
            }
            if self.discover_thumbs.contains_key(&url)
                || self.discover_thumbs_pending.contains(&url)
                || self.is_thumb_recently_failed(&url)
            {
                continue;
            }
            self.discover_thumbs_pending.insert(url.clone());
            to_fetch.push(url);
            if to_fetch.len() >= 96 {
                break;
            }
        }
        if to_fetch.is_empty() {
            return;
        }
        let svg_renderer = cx.svg_renderer();
        cx.spawn(async move |this, cx| {
            // Fetch in 12-wide parallel chunks and notify after each chunk so covers pop in
            // progressively within ~200 ms instead of waiting for the whole catalog.
            for chunk in to_fetch.chunks(12) {
                let batch: Vec<String> = chunk.to_vec();
                let client_chunk = client.clone();
                let svg_chunk = svg_renderer.clone();
                let fetched = run_blocking(move || {
                    std::thread::scope(|s| {
                        let handles: Vec<_> = batch
                            .iter()
                            .map(|u| {
                                let url = u.clone();
                                let c = client_chunk.clone();
                                let svg = svg_chunk.clone();
                                s.spawn(move || {
                                    let img = read_cached_art_image(
                                        &url,
                                        ART_MAX_COVER_PX,
                                        false,
                                        p2p_only,
                                        svg.clone(),
                                    )
                                    .or_else(|| {
                                        fetch_art_bytes(&url, c.as_ref(), p2p_only).ok().and_then(|bytes| {
                                            decode_and_cache_art_image(
                                                &url,
                                                bytes,
                                                ART_MAX_COVER_PX,
                                                false,
                                                p2p_only,
                                                svg,
                                            )
                                        })
                                    });
                                    (url, img)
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
                    let _ = this.update(cx, |this, _| {
                        for p in &to_fetch {
                            this.discover_thumbs_pending.remove(p);
                        }
                    });
                    break;
                };
                let updated = this.update(cx, |this, cx| {
                    let mut changed = false;
                    for (url, maybe_img) in results {
                        this.discover_thumbs_pending.remove(&url);
                        if let Some(img) = maybe_img {
                            this.store_thumb(url, img, cx);
                            changed = true;
                        } else {
                            this.mark_thumb_failed(url);
                        }
                    }
                    if changed {
                        cx.notify();
                    }
                });
                if updated.is_err() {
                    break;
                }
            }
        })
        .detach();
    }

    pub fn clear_cache(&mut self, key: Option<String>, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                if let Err(err) = w.clear_cache(key.as_deref()).await {
                    let _ = this.update(cx, |this, cx| this.fail(err, cx));
                }
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    pub fn set_cache_limit(&mut self, gb: u32, cx: &mut Context<Self>) {
        if self.settings.cache_max_gb == gb {
            return;
        }
        self.settings.cache_max_gb = gb;
        let _ = self.settings.save_for_vault(self.vault.configured);
        if let Screen::Settings(form) = &mut self.screen {
            form.set_cache_max_gb(gb);
        }
        let bytes = u64::from(gb) * 1_000_000_000;
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                let _ = w.set_cache_max(bytes).await;
                refresh(&this, cx).await;
            }
        })
        .detach();
        cx.notify();
    }

    pub fn remove_channel_entry(&mut self, key: String, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                if let Err(err) = w.remove_entry(&key).await {
                    let _ = this.update(cx, |this, cx| this.fail(err, cx));
                } else {
                    drop(writing);
                    refresh(&this, cx).await;
                }
            }
        })
        .detach();
    }

    pub fn rotate_subscriber_pass(&mut self, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                match w.rotate_epoch().await {
                    Ok(_) => {
                        drop(writing);
                        refresh(&this, cx).await;
                    }
                    Err(err) => {
                        let _ = this.update(cx, |this, cx| this.fail(err, cx));
                    }
                }
            }
        })
        .detach();
    }

    pub fn revoke_linked_writer(&mut self, writer_key: String, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        if self.rename_writer_target.as_deref() == Some(writer_key.as_str()) {
            self.rename_writer_target = None;
        }
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                match w.revoke_writer(&writer_key, false).await {
                    Ok(()) => {
                        drop(writing);
                        let _ = this.update(cx, |this, cx| {
                            this.show_notice("Removed. If someone else has this device, they may still get back in.".into(), cx)
                        });
                        refresh(&this, cx).await;
                    }
                    Err(err) => {
                        let _ = this.update(cx, |this, cx| this.fail(err, cx));
                    }
                }
            }
        })
        .detach();
    }

    pub fn start_rename_writer(
        &mut self,
        writer_key: String,
        current_name: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.rename_writer_target = Some(writer_key);
        self.rename_writer_input.update(cx, |inp, cx| {
            inp.set_value(current_name, window, cx);
        });
        cx.notify();
    }

    pub fn cancel_rename_writer(&mut self, cx: &mut Context<Self>) {
        self.rename_writer_target = None;
        cx.notify();
    }

    pub fn confirm_rename_writer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(writer_key) = self.rename_writer_target.clone() else {
            return;
        };
        let raw = self.rename_writer_input.read(cx).value().to_string();
        let trimmed = raw.trim().to_string();
        if trimmed.is_empty() {
            self.fail("Device name cannot be empty.".into(), cx);
            return;
        }
        self.rename_writer_target = None;
        self.rename_writer_input.update(cx, |inp, cx| inp.set_value("", window, cx));
        cx.notify();
        self.rename_linked_writer(writer_key, trimmed, cx);
    }

    pub fn rename_linked_writer(&mut self, writer_key: String, name: String, cx: &mut Context<Self>) {
        let Some(writing) = self.begin_change(cx) else { return };
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                match w.rename_writer(&writer_key, &name).await {
                    Ok(()) => {
                        drop(writing);
                        refresh(&this, cx).await;
                    }
                    Err(err) => {
                        let _ = this.update(cx, |this, cx| this.fail(err, cx));
                    }
                }
            }
        })
        .detach();
    }

    fn set_vault(&mut self, vault: VaultStatus) {
        self.vault = vault;
        self.vault_unknown = false;
        if !self.vault.configured && !self.history_loaded {
            add_saved_history(&DATA_DIR, &mut self.watch_history, &mut self.visited_shelves);
            self.history_loaded = true;
        }
    }

    fn clear_personal_memory_on_lock(&mut self, cx: &mut Context<Self>) {
        self.cancel_local_migration(cx);
        self.watch_history.clear();
        self.visited_shelves.clear();
        self.history_loaded = false;
        self.synced_album_art.clear();
        self.discover_creators.clear();
        self.discover_feed = None;
        self.entries.clear();
        self.catalog = Catalog::default();
        self.settings_link_open = false;
        self.rename_writer_target = None;
        self.add_modal = None;
        self.cast_modal = None;
        self.hood_open = false;
        self.reset_video_queue_state();
    }

    pub fn enable_keychain_vault(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.vault_busy {
            return;
        }
        let Some(writing) = self.begin_change(cx) else { return };
        self.vault_busy = true;
        self.vault_error = None;
        cx.notify();

        let snapshot_sources = self.settings.sources.clone();
        let snapshot_meta = self.settings.meta_sources.clone();
        let snapshot_watch = self.watch_history.clone();
        let snapshot_shelves = self.visited_shelves.clone();
        let snapshot_creators = self.discover_creators.clone();
        let snapshot_net = (
            self.settings.private_routing,
            self.settings.relay_through.clone(),
            self.settings.bootstrap.clone(),
        );

        let tracker = self.settings.tracker.clone();

        cx.spawn_in(window, async move |this, cx| {
            // A new key replaces the old one, and an old vault opens only with the old key.
            let (status, on_disk) = vault_evidence(&tracker).await;
            if !keychain::no_vault_saved(&status, on_disk) {
                let _ = this.update(cx, |this, cx| {
                    this.vault_busy = false;
                    let saved = on_disk == AccountStorage::Present || status.as_ref().is_ok_and(|s| s.configured);
                    this.vault_error = Some(if saved {
                        "This Mac already has a saved vault, so nothing was changed.".into()
                    } else {
                        "PearTube cannot tell if this Mac has a saved vault, so nothing was changed. Quit PearTube and open it again.".into()
                    });
                    if let Ok(status) = status {
                        this.set_vault(status);
                    }
                    cx.notify();
                });
                return;
            }
            let key_res = run_blocking(|| {
                let mut vmk_hex = keychain::generate_vmk_hex()?;
                if let Err(err) = keychain::save_key(vmk_hex.as_bytes()) {
                    keychain::zeroize_string(&mut vmk_hex);
                    return Err(err);
                }
                Ok::<String, String>(vmk_hex)
            })
            .await;

            let mut vmk_hex = match key_res {
                Ok(Ok(hex)) => hex,
                Ok(Err(err)) | Err(err) => {
                    let _ = this.update(cx, |this, cx| {
                        this.vault_busy = false;
                        this.vault_error = Some(err.into());
                        cx.notify();
                    });
                    return;
                }
            };

            let setup_res = match worker() {
                Ok(w) => {
                    let res = w
                        .vault_setup(json!({
                            "vmkHex": vmk_hex.as_str(),
                            "slotKind": "keychain",
                            "slotLabel": "macOS Keychain",
                        }))
                        .await;
                    if res.is_ok() {
                        // Migrate existing personal state into the encrypted Private Account Autobee.
                        // `sync_from_account` reads it back before it touches the plain files.
                        let now_ms = now_epoch_ms();
                        for src in &snapshot_sources {
                            let k = src.key.to_ascii_lowercase();
                            if k.len() == 64 {
                                let _ = w
                                    .account_put(
                                        &format!("source:{k}"),
                                        json!({
                                            "key": k,
                                            "kind": "channel",
                                            "alias": src.alias,
                                            "addedAt": now_ms,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for raw_meta in &snapshot_meta {
                            if let Some(k) = normalize_meta_key(raw_meta) {
                                let _ = w
                                    .account_put(
                                        &format!("meta:{k}"),
                                        json!({
                                            "key": k,
                                            "uri": format!("peartube://meta/{k}"),
                                            "addedAt": now_ms,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for prog in snapshot_watch.values() {
                            if !prog.entry_key.is_empty() && prog.duration_ms > 0 {
                                let _ = w
                                    .account_put(
                                        &format!("watch:{}", prog.entry_key),
                                        json!({
                                            "key": prog.entry_key,
                                            "id": prog.id,
                                            "positionMs": prog.position_ms,
                                            "durationMs": prog.duration_ms,
                                            "updatedAt": normalize_ts_ms(prog.updated_at),
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for sh in &snapshot_shelves {
                            if !sh.peer.is_empty() {
                                let _ = w
                                    .account_put(
                                        &format!("shelf:{}", sh.peer),
                                        json!({
                                            "peer": sh.peer,
                                            "label": sh.peer,
                                            "visitedAt": sh.visited_at,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for c in &snapshot_creators {
                            if !c.source.is_empty() && !c.id.is_empty() {
                                let _ = w
                                    .account_put(
                                        &format!("discover:{}:{}", c.source, c.id),
                                        json!({
                                            "source": c.source,
                                            "id": c.id,
                                            "name": c.name,
                                            "url": c.url,
                                            "handle": c.handle,
                                            "addedAt": now_ms,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        let _ = w
                            .account_put(
                                "prefs:network",
                                json!({
                                    "privateRouting": snapshot_net.0,
                                    "relayThrough": snapshot_net.1,
                                    "bootstrap": snapshot_net.2,
                                }),
                            )
                            .await;
                    }
                    res
                }
                Err(err) => Err(err),
            };
            keychain::zeroize_string(&mut vmk_hex);

            // Setup saves the vault first and can fail after that, and then this key is the one that opens it.
            let mut saved_vault = None;
            let mut unknown = false;
            if setup_res.is_err() {
                let (status, on_disk) = vault_evidence(&tracker).await;
                if keychain::no_vault_saved(&status, on_disk) {
                    let _ = run_blocking(keychain::delete_key).await;
                } else {
                    saved_vault = status.ok().filter(|status| status.configured);
                    unknown = saved_vault.is_none();
                }
            }

            drop(writing);
            let succeeded = setup_res.is_ok();
            let _ = this.update(cx, |this, cx| {
                this.vault_busy = false;
                match setup_res {
                    Ok(mut res) => {
                        keychain::zeroize_string(&mut res.vmk_hex);
                        this.vault_epoch = this.vault_epoch.wrapping_add(1);
                        this.set_vault(res.status);
                        this.vault_error = None;
                        this.discover_thumbs_failed.clear();
                        if !this.settings.mnemonic.is_empty() {
                            keychain::zeroize_string(&mut this.settings.mnemonic);
                        }
                        let _ = this.settings.save_for_vault(true);
                        this.vault_notice_due = true;
                        this.sync_from_account(cx);
                    }
                    Err(err) => {
                        if let Some(status) = saved_vault {
                            this.set_vault(status);
                        }
                        this.vault_unknown = unknown;
                        this.vault_error = Some(err.into());
                        cx.notify();
                    }
                }
            });
            if succeeded {
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    pub fn unlock_keychain_vault(&mut self, cx: &mut Context<Self>) {
        if self.vault_busy {
            return;
        }
        self.vault_busy = true;
        self.vault_error = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let loaded = run_blocking(|| keychain::load_key("Unlock your PearTube recovery vault")).await;
            let mut vmk_bytes = match loaded {
                Ok(Ok(bytes)) => bytes,
                Ok(Err(err)) | Err(err) => {
                    let _ = this.update(cx, |this, cx| {
                        this.vault_busy = false;
                        this.vault_error = Some(err.into());
                        cx.notify();
                    });
                    return;
                }
            };

            let mut vmk_hex = match String::from_utf8(std::mem::take(&mut vmk_bytes)) {
                Ok(s) => s,
                Err(err) => {
                    let mut raw = err.into_bytes();
                    keychain::zeroize_bytes(&mut raw);
                    let _ = this.update(cx, |this, cx| {
                        this.vault_busy = false;
                        this.vault_error = Some("Stored vault key is not valid UTF-8 hex.".into());
                        cx.notify();
                    });
                    return;
                }
            };
            keychain::zeroize_bytes(&mut vmk_bytes);

            let trimmed = vmk_hex.trim();
            let unlock_res = if trimmed.len() != 64 {
                Err("Stored vault key has an invalid length.".to_string())
            } else {
                match worker() {
                    Ok(w) => w.vault_unlock(json!({ "vmkHex": trimmed })).await,
                    Err(err) => Err(err),
                }
            };
            keychain::zeroize_string(&mut vmk_hex);

            let succeeded = unlock_res.is_ok();
            let _ = this.update(cx, |this, cx| {
                this.vault_busy = false;
                match unlock_res {
                    Ok(res) => {
                        this.vault_epoch = this.vault_epoch.wrapping_add(1);
                        this.set_vault(res.status);
                        this.account_asked = true;
                        this.vault_error = None;
                        this.discover_thumbs_failed.clear();
                        let pending = res.pending.len();
                        let msg = if pending > 0 {
                            format!("Vault unlocked ({pending} sealed updates applied).")
                        } else {
                            "Vault unlocked.".to_string()
                        };
                        this.show_notice(msg.into(), cx);
                        this.sync_from_account(cx);
                    }
                    Err(err) => {
                        this.vault_error = Some(err.into());
                        cx.notify();
                    }
                }
            });
            if succeeded {
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    pub fn lock_vault_now(&mut self, cx: &mut Context<Self>) {
        if self.vault_busy {
            return;
        }
        self.vault_busy = true;
        self.vault_error = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let lock_res = match worker() {
                Ok(w) => w.vault_lock().await,
                Err(err) => Err(err),
            };
            let succeeded = lock_res.is_ok();
            let _ = this.update(cx, |this, cx| {
                this.vault_busy = false;
                match lock_res {
                    Ok(st) => {
                        this.vault_epoch = this.vault_epoch.wrapping_add(1);
                        this.set_vault(st);
                        this.vault_error = None;
                        this.clear_personal_memory_on_lock(cx);
                        this.show_notice("Vault locked — keys cleared from memory.".into(), cx);
                    }
                    Err(err) => {
                        this.vault_error = Some(err.into());
                        cx.notify();
                    }
                }
            });
            if succeeded {
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    pub fn open_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.account_moving() {
            return;
        }
        self.hood_open = false;
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.cast_modal = None;
        self.add_modal = None;
        self.sources_picker = None;
        self.screen = Screen::Settings(Box::new(SettingsForm::new(&self.settings, window, cx)));
        self.load_soulseek_settings(window, cx);
        self.load_meta_sources(window, cx);
        self.load_external_config(window, cx);
        if self.settings.is_onboarded() {
            cx.spawn(async move |this, cx| {
                let Ok(w) = worker() else { return };
                let left = this.read_with(cx, |this, _| this.accounts_left).unwrap_or(0);
                let (acc, pair) = futures_util::join!(w.account_sync_status(), w.pair_status());
                let _ = this.update(cx, |this, cx| {
                    if let Ok(st) = acc {
                        this.account_reported(st, left, cx);
                    }
                    if let Ok(ps) = pair {
                        this.pair_status = ps;
                        if this.pair_status.active {
                            this.ensure_pair_ttl_ticker(cx);
                        }
                    }
                    cx.notify();
                });
            })
            .detach();
        }
        cx.notify();
    }

    pub fn show_welcome(&mut self, cx: &mut Context<Self>) {
        self.cast_modal = None;
        self.add_modal = None;
        self.welcome_mode = WelcomeMode::Choice;
        self.pair_error = None;
        self.screen = Screen::Welcome;
        cx.notify();
    }

    pub fn show_list(&mut self, cx: &mut Context<Self>) {
        self.cast_modal = None;
        self.add_modal = None;
        self.screen = Screen::List;
        cx.notify();
    }

    // ---- Onboarding, Device Pairing & Live Account Sync ----

    pub fn begin_new_channel_onboarding(&mut self, cx: &mut Context<Self>) {
        if self.pair_busy {
            return;
        }
        self.pair_busy = true;
        self.pair_error = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.generate_recovery_phrase(12).await,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                match res {
                    Ok(draft) if !draft.mnemonic.is_empty() => {
                        this.onboarding_phrase = Some(draft);
                        this.onboarding_phrase_confirmed = false;
                        this.welcome_mode = WelcomeMode::ShowRecoveryPhrase;
                    }
                    Ok(_) => {
                        this.pair_error = Some("Failed to generate a recovery phrase.".into());
                    }
                    Err(err) => {
                        this.pair_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn cancel_new_channel_onboarding(&mut self, cx: &mut Context<Self>) {
        if let Some(mut draft) = self.onboarding_phrase.take() {
            keychain::zeroize_string(&mut draft.mnemonic);
        }
        self.onboarding_phrase_confirmed = false;
        self.pair_busy = false;
        self.vault_busy = false;
        self.welcome_mode = WelcomeMode::Choice;
        self.pair_error = None;
        cx.notify();
    }

    pub fn confirm_new_channel_phrase(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.pair_busy || self.vault_busy || !self.onboarding_phrase_confirmed {
            return;
        }
        let Some(draft) = self.onboarding_phrase.as_ref() else {
            return;
        };
        let mut mnemonic = draft.mnemonic.clone();
        let channel_key = draft.channel_key.clone();
        self.pair_busy = true;
        self.pair_error = None;

        let mut boot_settings = self.settings.clone();
        boot_settings.onboarding_completed = true;
        boot_settings.tracker = channel_key.clone();
        boot_settings.mnemonic = mnemonic.clone();
        let dev_name = local_device_name();
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let w = match worker() {
                Ok(w) => w,
                Err(err) => {
                    keychain::zeroize_string(&mut mnemonic);
                    keychain::zeroize_string(&mut boot_settings.mnemonic);
                    let _ = this.update(cx, |this, cx| {
                        this.pair_busy = false;
                        this.pair_error = Some(err.into());
                        cx.notify();
                    });
                    return;
                }
            };
            let start_res = w.start_founding(&boot_settings).await;
            keychain::zeroize_string(&mut boot_settings.mnemonic);
            if let Ok(st) = &start_res {
                let _ = w.claim_device("", &mnemonic, &dev_name).await;
                let linked_channel = if !st.channel.is_empty() {
                    st.channel.clone()
                } else {
                    channel_key
                };
                keychain::zeroize_string(&mut mnemonic);
                let _ = this.update_in(cx, |this, window, cx| {
                    if let Some(mut old_draft) = this.onboarding_phrase.take() {
                        keychain::zeroize_string(&mut old_draft.mnemonic);
                    }
                    this.onboarding_phrase_confirmed = false;
                    this.pair_busy = false;
                    this.settings.onboarding_completed = true;
                    keychain::zeroize_string(&mut this.settings.mnemonic);
                    if !linked_channel.is_empty() {
                        this.settings.tracker = linked_channel;
                    }
                    let _ = this.settings.save_for_vault(false);
                    this.show_list(cx);
                    this.enable_keychain_vault(window, cx);
                });
                refresh(&this, cx).await;
            } else {
                keychain::zeroize_string(&mut mnemonic);
                let err = start_res.err().unwrap_or_else(|| "Failed to start node.".into());
                let _ = this.update(cx, |this, cx| {
                    this.pair_busy = false;
                    this.pair_error = Some(err.into());
                    cx.notify();
                });
            }
        })
        .detach();
    }

    fn ensure_pair_ttl_ticker(&mut self, cx: &mut Context<Self>) {
        if !self.pair_status.active || self.pair_ttl_tick.is_some() {
            return;
        }
        self.pair_ttl_tick = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(1)).await;
                let keep_going = this
                    .update(cx, |this, cx| {
                        if !this.pair_status.active {
                            this.pair_ttl_tick = None;
                            return false;
                        }
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);
                if !keep_going {
                    break;
                }
            }
        }));
    }

    pub fn start_device_pairing(&mut self, cx: &mut Context<Self>) {
        if self.pair_busy {
            return;
        }
        self.pair_busy = true;
        self.pair_error = None;
        cx.notify();

        let dev_name = local_device_name();
        cx.spawn(async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.pair_start(json!({ "deviceName": dev_name })).await,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                match res {
                    Ok(st) => {
                        this.pair_status = st;
                        this.pair_error = None;
                        this.ensure_pair_ttl_ticker(cx);
                    }
                    Err(err) => {
                        this.pair_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn cancel_device_pairing(&mut self, cx: &mut Context<Self>) {
        self.pair_busy = true;
        self.pair_error = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.pair_cancel().await,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                this.pair_ttl_tick = None;
                match res {
                    Ok(st) => this.pair_status = st,
                    Err(err) => this.pair_error = Some(err.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn approve_pairing_request(&mut self, request_id: String, cx: &mut Context<Self>) {
        if self.pair_busy {
            return;
        }
        self.pair_busy = true;
        self.pair_error = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.pair_approve(&request_id).await,
                Err(err) => Err(err),
            };
            let ok = res.is_ok();
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                match res {
                    Ok(val) => {
                        let dev = val
                            .get("deviceName")
                            .and_then(Value::as_str)
                            .unwrap_or("New device");
                        this.pair_status = PairStatus::default();
                        this.pair_ttl_tick = None;
                        this.pair_error = None;
                        this.show_notice(format!("Approved and linked “{dev}”.").into(), cx);
                    }
                    Err(err) => {
                        this.pair_error = Some(err.into());
                        cx.notify();
                    }
                }
            });
            if ok {
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    pub fn deny_pairing_request(&mut self, request_id: String, cx: &mut Context<Self>) {
        if self.pair_busy {
            return;
        }
        self.pair_busy = true;
        self.pair_error = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.pair_deny(&request_id).await,
                Err(err) => Err(err),
            };
            let next_status = match worker() {
                Ok(w) => w.pair_status().await.ok(),
                Err(_) => None,
            };
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                if let Some(st) = next_status {
                    this.pair_status = st;
                }
                match res {
                    Ok(_) => {
                        this.pair_error = None;
                        this.show_notice("Pairing request denied.".into(), cx);
                    }
                    Err(err) => {
                        this.pair_error = Some(err.into());
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub fn submit_pair_join(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let raw = self.pair_code_input.read(cx).value().trim().to_string();
        if raw.is_empty() {
            self.pair_error = Some("Paste the peartube://pair/… link or PT-… short invite code.".into());
            cx.notify();
            return;
        }
        self.start_pair_join_with_code(raw, cx);
        if self.pair_busy {
            self.pair_code_input.update(cx, |inp, cx| inp.set_value("", window, cx));
        }
    }

    /// A second link would replace the choice that is open, and an invite code works once.
    fn link_may_start(&mut self, cx: &mut Context<Self>) -> bool {
        if self.pending_local_migration.is_some() {
            self.fail("Finish or cancel the link that is open first.".into(), cx);
            return false;
        }
        self.begin_change(cx).is_some()
    }

    fn start_pair_join_with_code(&mut self, raw: String, cx: &mut Context<Self>) {
        // A code works once, so a link that cannot start now must not send it.
        if self.pair_busy || !self.link_may_start(cx) {
            return;
        }
        let needs_bootstrap_node = self.status.is_none();
        let mut boot_settings = self.settings.clone();
        self.pair_busy = true;
        self.pair_error = None;
        cx.notify();

        let dev_name = local_device_name();
        cx.spawn(async move |this, cx| {
            let w = match worker() {
                Ok(w) => w,
                Err(err) => {
                    let _ = this.update(cx, |this, cx| {
                        this.pair_busy = false;
                        this.pair_error = Some(err.into());
                        cx.notify();
                    });
                    return;
                }
            };
            let mut started = Ok(());
            if needs_bootstrap_node {
                started = w.start(&boot_settings).await.map(drop);
                if started.as_ref().is_err_and(|err| peartube::worker::is_account_missing(err)) {
                    // This link brings the account back. Until then the engine writes no other one.
                    boot_settings.tracker.clear();
                    started = w.start_guest(&boot_settings).await.map(drop);
                }
            }
            if let Err(err) = started {
                let _ = this.update(cx, |this, cx| {
                    this.pair_busy = false;
                    this.pair_error = Some(err.into());
                    cx.notify();
                });
                return;
            }
            let join_res = w
                .pair_join(json!({
                    "uri": raw,
                    "deviceName": dev_name,
                    "applyNow": false,
                }))
                .await;
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                match join_res {
                    Ok(res) if res.paired && (!res.master_seed.is_empty() || !res.mnemonic.is_empty()) => {
                        this.pair_error = None;
                        this.begin_account_link(
                            res.master_seed,
                            res.mnemonic,
                            res.channel_key,
                            res.account_key,
                            res.inviter_name,
                            cx,
                        );
                    }
                    Ok(_) => {
                        this.pair_error = Some("Pairing did not return account credentials.".into());
                        cx.notify();
                    }
                    Err(err) => {
                        this.pair_error = Some(err.into());
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub fn submit_recovery_phrase_link(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.pair_busy {
            return;
        }
        let raw = self.recovery_phrase_input.read(cx).value().trim().to_string();
        if raw.is_empty() {
            self.pair_error = Some("Enter your 12- or 24-word recovery phrase.".into());
            cx.notify();
            return;
        }
        if !self.link_may_start(cx) {
            return;
        }
        self.pair_busy = true;
        self.pair_error = None;
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let norm = match worker() {
                Ok(w) => w.normalize_settings(json!({ "mnemonic": raw }), false).await,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                this.pair_busy = false;
                match norm {
                    Ok(s) if !s.mnemonic.is_empty() => {
                        this.recovery_phrase_input
                            .update(cx, |inp, cx| inp.set_value("", window, cx));
                        this.pair_error = None;
                        this.begin_account_link(String::new(), s.mnemonic, String::new(), String::new(), String::new(), cx);
                    }
                    Ok(_) => {
                        this.pair_error = Some("Recovery phrase must be 12 or 24 English words.".into());
                        cx.notify();
                    }
                    Err(err) => {
                        this.pair_error = Some(err.into());
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    fn local_published_count(&self) -> usize {
        let own_channel = self
            .status
            .as_ref()
            .map(|s| s.channel.as_str())
            .filter(|s| !s.is_empty());
        self.entries
            .iter()
            .filter(|e| e.local && (e.source.is_empty() || own_channel.is_some_and(|ch| e.source == ch)))
            .count()
    }

    #[allow(clippy::too_many_arguments)]
    fn begin_account_link(
        &mut self,
        master_seed: String,
        mnemonic: String,
        channel_key: String,
        account_key: String,
        inviter_name: String,
        cx: &mut Context<Self>,
    ) {
        let current_channel = self
            .status
            .as_ref()
            .map(|s| s.channel.as_str())
            .unwrap_or("");
        let same_channel = !channel_key.is_empty() && channel_key.eq_ignore_ascii_case(current_channel);
        let local_count = if same_channel { 0 } else { self.local_published_count() };

        if local_count > 0 {
            self.pending_local_migration = Some(PendingLocalMigration {
                master_seed,
                mnemonic,
                channel_key,
                account_key,
                inviter_name,
                local_item_count: local_count,
            });
            cx.notify();
            return;
        }
        // 0 local published items: silently retire empty local channel and merge local data into Account Sync.
        self.complete_account_link(
            master_seed,
            mnemonic,
            channel_key,
            account_key,
            inviter_name,
            true,
            false,
            None,
            cx,
        );
    }

    pub fn resolve_local_migration(&mut self, import_local: bool, cx: &mut Context<Self>) {
        // An open film would write its position into the next account.
        if !import_local && self.film_open() {
            return self.fail("Close the film before you replace this account.".into(), cx);
        }
        // The restart of the engine would drop such a change, or the rest of it would reach the next account.
        if !import_local && self.account_saving() {
            let text = "PearTube still saves to this account. This can take a few minutes. Try again when the save is done.";
            return self.fail(text.into(), cx);
        }
        // An import would miss the records that still lie aside.
        if self.begin_change(cx).is_none() {
            return;
        }
        let Some(mig) = self.pending_local_migration.take() else {
            return;
        };
        let left = match (!import_local).then(|| self.leave_account()).transpose() {
            Ok(left) => left,
            Err(err) => {
                // An invite code works once, so the choice stays open.
                self.pending_local_migration = Some(mig);
                return self.fail(err, cx);
            }
        };
        self.complete_account_link(
            mig.master_seed,
            mig.mnemonic,
            mig.channel_key,
            mig.account_key,
            mig.inviter_name,
            import_local,
            import_local,
            left,
            cx,
        );
    }

    fn film_open(&self) -> bool {
        matches!(self.screen, Screen::Play(_)) || self.minimized_video.is_some() || self.floating_pip.is_some()
    }

    /// Whether a change to the account still waits for an answer.
    fn account_saving(&self) -> bool {
        self.account_writes.waiting()
    }

    /// For each change to the account that the user asks for. It is refused while records of the account can still lie
    /// aside: it would be made without them, or put a file in their way.
    pub(crate) fn begin_change(&mut self, cx: &mut Context<Self>) -> Option<Rc<()>> {
        let aside = || std::fs::read_dir(DATA_DIR.join("accounts")).is_ok_and(|mut found| found.next().is_some());
        let refused = self.account_moving() || self.records_wait.is_some() || (self.account_asked && aside());
        if refused {
            let film = if self.film_open() { "Close the film. " } else { "" };
            self.fail(format!("PearTube still opens this account. {film}Try again in a moment."), cx);
        }
        self.account_writes.change(refused)
    }

    /// Whether the app shows only that the account changes. Until then no form, player or vault setup opens.
    fn account_moving(&self) -> bool {
        self.switching || self.returning
    }

    /// Sets the personal records of the open account aside and forgets them, so that the next account gets none.
    fn leave_account(&mut self) -> Result<LeftAccount, String> {
        if self.vault_busy || (self.vault.configured && self.vault.locked) {
            return Err("Unlock the vault before you replace this account.".into());
        }
        let account_key = self.account_sync.account_key.clone();
        // Records that are set aside without a key come back to no account.
        if self.account_asked && account_key.is_empty() {
            return Err("PearTube still opens this account. Try again in a moment.".into());
        }
        let mut settings = self.settings.clone();
        keychain::zeroize_string(&mut settings.mnemonic);
        let vaulted = self.vault.configured;
        let plain = if vaulted { personal_files::strip_for_vault(&settings) } else { settings.clone() };
        let aside = personal_files::set_aside(&DATA_DIR, &node_storage_dir(), &account_key, &plain)?;
        self.switching = true;
        self.watch_history.clear();
        self.visited_shelves.clear();
        self.shelf = ShelfState::default();
        (self.discover_creators, self.discover_feed) = (Vec::new(), None);
        self.settings.sources.clear();
        self.settings.meta_sources.clear();
        self.settings.relay_through.clear();
        self.settings.bootstrap.clear();
        Ok(LeftAccount { aside, account_key, tracker: settings.tracker, meta_sources: settings.meta_sources })
    }

    /// Drops the answers that are still on their way, and lets the next sync run.
    fn forget_answers(&mut self) {
        self.accounts_left += 1;
        self.records_wait = None;
        self.records_stuck.clear();
        self.account_syncing = false;
        self.discover_loading = false;
    }

    fn end_switch(&mut self) {
        self.pair_busy = false;
        if std::mem::take(&mut self.switching) {
            (self.discover_creators, self.discover_feed) = (Vec::new(), None);
        }
        // The next report says which account is open now.
        self.account_sync = AccountSyncStatus::default();
        self.account_asked = true;
        self.forget_answers();
    }

    /// `now`: what the engine reports after the failure, or None if it was not asked to change the account.
    fn switch_failed(
        &mut self,
        left: Option<LeftAccount>,
        now: Option<AccountSyncStatus>,
        err: String,
        cx: &mut Context<Self>,
    ) {
        let (asked, before) = (self.account_asked, self.account_sync.clone());
        let now = now.unwrap_or_else(|| before.clone());
        self.end_switch();
        let Some(left) = left else {
            // The records here are still those of the account from before.
            self.account_sync = AccountSyncStatus { account_key: before.account_key, ..now };
            self.account_asked = asked;
            return self.fail(err, cx);
        };
        if !left.is_open(&now) {
            return self.fail(err + if left.aside { HISTORY_KEPT } else { "" }, cx);
        }
        self.settings.tracker = left.tracker;
        let _ = self.settings.save_for_vault(self.vault.configured);
        self.fail(err, cx);
        if !self.account_reported(now, self.accounts_left, cx) {
            self.start(self.settings.clone(), cx);
        }
    }

    /// Takes the engine's word on the open account, asked for at `left`. Records that were set aside for exactly this
    /// account come back. Then the engine starts again, to read them, and this returns true.
    fn account_reported(&mut self, status: AccountSyncStatus, left: u64, cx: &mut Context<Self>) -> bool {
        if self.accounts_left != left || self.switching {
            return false;
        }
        self.account_sync = status;
        self.account_asked = false;
        let (key, vaulted) = (self.account_sync.account_key.clone(), self.vault.configured);
        if self.account_sync.blind_mirror || key.is_empty() {
            return false;
        }
        let left_folders = || personal_files::left_folders(&DATA_DIR, &key);
        if self.account_busy() {
            let folders = left_folders();
            if self.records_wait.is_none() && self.records_stuck != key && !folders.is_empty() {
                // The user sees the positions meanwhile. The files join later.
                for folder in folders.iter().filter(|_| !vaulted) {
                    add_saved_history(folder, &mut self.watch_history, &mut self.visited_shelves);
                }
                self.records_wait = Some(self.retry_records(cx));
            }
            return false;
        }
        let waited = self.records_wait.take().is_some();
        let back = personal_files::bring_back(&DATA_DIR, &node_storage_dir(), &key, &mut self.settings, vaulted);
        if !vaulted && (waited || back.is_some()) {
            self.load_unsealed_history();
        }
        let stuck = !left_folders().is_empty();
        if stuck && (waited || back.is_some()) {
            self.show_notice("Some of the earlier history of this account stays aside on this Mac.".into(), cx);
        }
        if back.is_some() {
            self.forget_answers();
        }
        if stuck {
            self.records_stuck = key;
        }
        if back.is_none() {
            if waited {
                self.sync_from_account(cx);
            }
            return false;
        }
        self.returning = true;
        self.show_list(cx);
        self.start(self.settings.clone(), cx);
        true
    }

    fn account_busy(&self) -> bool {
        self.pair_busy || self.vault_busy || self.film_open() || self.account_saving()
    }

    /// Asks the engine again once nothing is busy. It stops when `records_wait` drops it.
    fn retry_records(&self, cx: &mut Context<Self>) -> Task<()> {
        cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_secs(2)).await;
                let asked = this.update(cx, |this, cx| {
                    if !this.account_busy() {
                        // On its own, because the answer drops this timer.
                        cx.spawn(async move |this, cx| refresh(&this, cx).await).detach();
                    }
                });
                if asked.is_err() {
                    return;
                }
            }
        })
    }

    pub fn cancel_local_migration(&mut self, cx: &mut Context<Self>) {
        if let Some(mut mig) = self.pending_local_migration.take() {
            keychain::zeroize_string(&mut mig.master_seed);
            keychain::zeroize_string(&mut mig.mnemonic);
        }
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    fn complete_account_link(
        &mut self,
        mut master_seed: String,
        mut mnemonic: String,
        channel_key: String,
        _account_key: String,
        inviter_name: String,
        merge_local_data: bool,
        keep_local_channel: bool,
        left: Option<LeftAccount>,
        cx: &mut Context<Self>,
    ) {
        self.pair_busy = true;
        self.pair_error = None;
        self.settings_link_open = false;
        self.account_links += 1;
        self.forget_answers();
        self.sealed_keys.clear();
        personal_files::forget_all_held();

        let old_channel = self
            .status
            .as_ref()
            .map(|s| s.channel.clone())
            .filter(|s| !s.is_empty());
        let old_sources = self.settings.sources.clone();
        let old_meta = self.settings.meta_sources.clone();
        let old_watch = self.watch_history.clone();
        let old_creators = self.discover_creators.clone();
        let old_shelves = self.visited_shelves.clone();
        let old_api = self.api_client();

        let mut next_settings = self.settings.clone();
        next_settings.tracker = channel_key.clone();
        // Never persist plaintext mnemonic to disk; pass mnemonic only in memory if no master_seed.
        keychain::zeroize_string(&mut next_settings.mnemonic);
        next_settings.onboarding_completed = true;
        if let Some(old_ch) = old_channel.as_ref()
            && !old_ch.eq_ignore_ascii_case(&channel_key)
        {
            next_settings
                .sources
                .retain(|s| !s.key.eq_ignore_ascii_case(old_ch));
        }
        if !merge_local_data {
            next_settings.sources.clear();
        }
        if let Err(err) = next_settings.save_for_vault(self.vault.configured) {
            keychain::zeroize_string(&mut master_seed);
            keychain::zeroize_string(&mut mnemonic);
            self.pair_error = Some(err.clone().into());
            return self.switch_failed(left, None, err, cx);
        }
        self.settings = next_settings.clone();
        self.status = None;
        self.entries.clear();
        self.catalog = crate::catalog::Catalog::default();
        self.show_list(cx);

        let dev_name = local_device_name();
        cx.spawn(async move |this, cx| {
            let old_slsk = if merge_local_data {
                if let Some(client) = old_api {
                    run_blocking(move || client.get_soulseek_settings().ok())
                        .await
                        .ok()
                        .flatten()
                } else {
                    None
                }
            } else {
                None
            };

            let w = match worker() {
                Ok(w) => w,
                Err(err) => {
                    keychain::zeroize_string(&mut master_seed);
                    keychain::zeroize_string(&mut mnemonic);
                    let _ = this.update(cx, |this, cx| this.switch_failed(left, None, err, cx));
                    return;
                }
            };

            let mut boot_settings = next_settings.clone();
            if master_seed.is_empty() && !mnemonic.is_empty() {
                boot_settings.mnemonic = mnemonic.clone();
            }
            let start_res = w
                .start_with_seed(
                    &boot_settings,
                    (!master_seed.is_empty()).then_some(master_seed.as_str()),
                )
                .await;
            keychain::zeroize_string(&mut boot_settings.mnemonic);

            match start_res {
                Ok(st) => {
                    let now = w.account_sync_status().await.unwrap_or_default();
                    let left = left.filter(|left| !left.is_open(&now));
                    if let Some(left) = &left {
                        drop_meta_sources(left.meta_sources.clone()).await;
                    }
                    let _ = w.claim_device(&master_seed, &mnemonic, &dev_name).await;
                    if keep_local_channel {
                        let _ = w.migrate_local_library().await;
                    }
                    if merge_local_data {
                        let now_ms = now_epoch_ms();
                        for src in &old_sources {
                            let k = src.key.to_ascii_lowercase();
                            if !k.is_empty() && k != st.channel.to_ascii_lowercase() {
                                let _ = w
                                    .account_put(
                                        &format!("source:{k}"),
                                        json!({
                                            "key": k,
                                            "kind": "channel",
                                            "alias": src.alias,
                                            "addedAt": now_ms,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for raw_meta in &old_meta {
                            if let Some(k) = normalize_meta_key(raw_meta) {
                                let _ = w
                                    .account_put(
                                        &format!("meta:{k}"),
                                        json!({
                                            "key": k,
                                            "uri": format!("peartube://meta/{k}"),
                                            "addedAt": now_ms,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for prog in old_watch.values() {
                            if !prog.entry_key.is_empty() && prog.duration_ms > 0 {
                                let _ = w
                                    .account_put(
                                        &format!("watch:{}", prog.entry_key),
                                        json!({
                                            "key": prog.entry_key,
                                            "id": prog.id,
                                            "positionMs": prog.position_ms,
                                            "durationMs": prog.duration_ms,
                                            "updatedAt": normalize_ts_ms(prog.updated_at),
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for c in &old_creators {
                            if !c.source.is_empty() && !c.id.is_empty() {
                                let _ = w
                                    .account_put(
                                        &format!("discover:{}:{}", c.source, c.id),
                                        json!({
                                            "source": c.source,
                                            "id": c.id,
                                            "name": c.name,
                                            "url": c.url,
                                            "handle": c.handle,
                                            "addedAt": now_ms,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        for sh in &old_shelves {
                            if !sh.peer.is_empty() {
                                let _ = w
                                    .account_put(
                                        &format!("shelf:{}", sh.peer),
                                        json!({
                                            "peer": sh.peer,
                                            "label": sh.peer,
                                            "visitedAt": sh.visited_at,
                                        }),
                                    )
                                    .await;
                            }
                        }
                        if let Some(slsk) = old_slsk
                            && !slsk.user.is_empty()
                        {
                            let _ = w
                                .account_put(
                                    "soulseek:config",
                                    json!({
                                        "username": slsk.user,
                                        "sharePublicMusic": slsk.share,
                                    }),
                                )
                                .await;
                        }
                    }

                    keychain::zeroize_string(&mut master_seed);
                    keychain::zeroize_string(&mut mnemonic);
                    let linked_channel = st.channel.clone();
                    let opened_explicit_tracker = !next_settings.tracker.is_empty();
                    let _ = this.update(cx, |this, cx| {
                        this.end_switch();
                        // Keep `tracker` empty when we opened `trackers/linked/` (e.g. recovery phrase)
                        // so subsequent restarts reopen `trackers/linked/` instead of creating an empty
                        // read-only `trackers/<channel>/` folder.
                        if opened_explicit_tracker && !linked_channel.is_empty() {
                            this.settings.tracker = linked_channel;
                            keychain::zeroize_string(&mut this.settings.mnemonic);
                            let _ = this.settings.save_for_vault(this.vault.configured);
                        }
                        let mut label = if !inviter_name.is_empty() {
                            format!("Linked to “{inviter_name}” — Account Sync active.")
                        } else {
                            "Device linked — Account Sync active.".to_string()
                        };
                        if left.is_some_and(|left| left.aside) {
                            label += HISTORY_KEPT;
                        }
                        this.show_notice(label.into(), cx);
                        this.sync_from_account(cx);
                    });
                    refresh(&this, cx).await;
                }
                Err(err) => {
                    keychain::zeroize_string(&mut master_seed);
                    keychain::zeroize_string(&mut mnemonic);
                    let mut now = AccountSyncStatus::default();
                    let mut runs = false;
                    if let Some(left) = &left
                        && w.start(&next_settings).await.is_ok()
                    {
                        runs = true;
                        // The start can fail before or after the engine took the new account. Only its key tells.
                        now = w.account_sync_status().await.unwrap_or_default();
                        if !left.is_open(&now) {
                            drop_meta_sources(left.meta_sources.clone()).await;
                        }
                    }
                    let _ = this.update(cx, |this, cx| {
                        this.switch_failed(left, Some(now), err, cx);
                        // Without an engine no report comes, and the user must be able to repair the settings.
                        this.account_asked &= runs;
                    });
                }
            }
        })
        .detach();
    }

    pub fn push_account_put(&self, logical_key: String, value: Value, cx: &mut Context<Self>) {
        if !self.settings.is_onboarded() || self.switching {
            return;
        }
        // Another device can have removed this channel from the account since the note was made.
        if logical_key.starts_with("meta:") && personal_files::forget_held(&logical_key) {
            let _ = self.settings.save_for_vault(self.vault.configured);
        }
        let writing = self.account_writes.background();
        cx.spawn(async move |this, cx| {
            let _writing = writing;
            let Ok(w) = worker() else { return };
            if let Ok(res) = w.account_put(&logical_key, value).await
                && res.get("queued").and_then(Value::as_bool) == Some(true)
                && let Some(count) = res.get("pendingCount").and_then(Value::as_u64)
            {
                let _ = this.update(cx, |this, cx| {
                    this.vault.pending_count = count;
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub fn push_account_delete(&self, logical_key: String, cx: &mut Context<Self>) {
        if !self.settings.is_onboarded() || self.switching {
            return;
        }
        personal_files::forget_held(&logical_key);
        let writing = self.account_writes.background();
        cx.spawn(async move |this, cx| {
            let _writing = writing;
            let Ok(w) = worker() else { return };
            if let Ok(res) = w.account_delete(&logical_key).await
                && res.get("queued").and_then(Value::as_bool) == Some(true)
                && let Some(count) = res.get("pendingCount").and_then(Value::as_u64)
            {
                let _ = this.update(cx, |this, cx| {
                    this.vault.pending_count = count;
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub fn push_meta_sources_to_account(
        &self,
        prev_meta: &[String],
        next_meta: &[String],
        cx: &mut Context<Self>,
    ) {
        let prev_keys: HashSet<String> = prev_meta
            .iter()
            .filter_map(|s| normalize_meta_key(s))
            .collect();
        let next_keys: HashSet<String> = next_meta
            .iter()
            .filter_map(|s| normalize_meta_key(s))
            .collect();
        let now_ms = now_epoch_ms();
        for k in &next_keys {
            if !prev_keys.contains(k) {
                self.push_account_put(
                    format!("meta:{k}"),
                    json!({
                        "key": k,
                        "uri": format!("peartube://meta/{k}"),
                        "addedAt": now_ms,
                    }),
                    cx,
                );
            }
        }
        for k in &prev_keys {
            if !next_keys.contains(k) {
                self.push_account_delete(format!("meta:{k}"), cx);
            }
        }
    }

    pub fn push_settings_to_account(
        &self,
        prev_sources: &[SourceSpec],
        prev_meta: &[String],
        next: &Settings,
        cx: &mut Context<Self>,
    ) {
        let next_keys: HashSet<String> = next
            .sources
            .iter()
            .map(|s| s.key.to_ascii_lowercase())
            .collect();
        let prev_keys: HashSet<String> = prev_sources
            .iter()
            .map(|s| s.key.to_ascii_lowercase())
            .collect();
        let now_ms = now_epoch_ms();
        for src in &next.sources {
            let k = src.key.to_ascii_lowercase();
            if !prev_keys.contains(&k) {
                self.push_account_put(
                    format!("source:{k}"),
                    json!({
                        "key": k,
                        "kind": "channel",
                        "alias": src.alias,
                        "addedAt": now_ms,
                    }),
                    cx,
                );
            }
        }
        for old in prev_sources {
            let k = old.key.to_ascii_lowercase();
            if !next_keys.contains(&k) {
                self.push_account_delete(format!("source:{k}"), cx);
            }
        }
        self.push_meta_sources_to_account(prev_meta, &next.meta_sources, cx);
        self.push_account_put(
            "prefs:network".to_string(),
            json!({
                "privateRouting": next.private_routing,
                "relayThrough": next.relay_through,
                "bootstrap": next.bootstrap,
            }),
            cx,
        );
    }

    pub fn push_soulseek_to_account(
        &self,
        username: String,
        password: Option<String>,
        share: bool,
        cx: &mut Context<Self>,
    ) {
        let mut payload = serde_json::Map::new();
        payload.insert("username".into(), Value::String(username));
        if let Some(pass) = password.filter(|p| !p.is_empty()) {
            payload.insert("password".into(), Value::String(pass));
        }
        payload.insert("sharePublicMusic".into(), Value::Bool(share));
        self.push_account_put("soulseek:config".to_string(), Value::Object(payload), cx);
    }

    pub fn sync_from_account(&mut self, cx: &mut Context<Self>) {
        if self.account_syncing || self.switching || !self.settings.is_onboarded() {
            return;
        }
        self.account_syncing = true;
        let locked = self.vault.configured && self.vault.locked;
        let seal = self.vault.configured && !locked;
        if seal {
            self.load_unsealed_history();
        }
        let links = self.account_links;
        let left = self.accounts_left;
        let local_snapshot = self.build_account_local_snapshot();
        let sent = local_snapshot.clone();
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else {
                let _ = this.update(cx, |this, _| this.account_syncing = false);
                return;
            };
            let status = w.account_sync_status().await.ok();
            let open = !locked && status.as_ref().is_some_and(|s| s.open && !s.blind_mirror);
            // Read before the plan, so that the plan knows of every record that is missing here because it was removed.
            let state = if open && seal { w.account_state().await.ok() } else { None };
            let plan = if open { w.account_merge_plan(local_snapshot).await.ok() } else { None };
            let mut copy = state
                .zip(plan.as_ref())
                .map(|(state, plan)| AccountCopy::read(state, plan, &sent));
            let Ok(Some((records, mut held_changed))) = this.update(cx, |this, cx| {
                // What comes back is not in this plan, so the restart syncs again.
                if this.accounts_left != left || status.is_some_and(|st| this.account_reported(st, left, cx)) {
                    return None;
                }
                // A merge would write a file in the way of the records that wait. The sync runs again after them.
                if this.records_wait.is_some() {
                    this.account_syncing = false;
                    return None;
                }
                if this.account_links != links {
                    copy = None;
                }
                let held_changed = copy.as_ref().is_some_and(personal_files::note_held);
                if let Some(merge_plan) = plan.clone() {
                    this.apply_account_merge_plan(merge_plan, &sent["watchHistory"], cx);
                }
                cx.notify();
                let mut records = HashMap::new();
                if let Some(copy) = &copy {
                    let plain = personal_files::strip_for_vault(&this.settings);
                    records = personal_files::unsealed(&DATA_DIR, &plain, copy);
                    records.retain(|key, _| !this.sealed_keys.contains(key));
                }
                Some((records, held_changed))
            }) else {
                return;
            };
            if !records.is_empty() {
                seal_records(&this, records, left, cx).await;
                copy = w
                    .account_state()
                    .await
                    .ok()
                    .zip(plan.as_ref())
                    .map(|(state, plan)| AccountCopy::read(state, plan, &sent));
            }
            let _ = this.update(cx, |this, cx| {
                if this.accounts_left != left {
                    return;
                }
                this.account_syncing = false;
                if this.account_links == links
                    && let Some(copy) = &copy
                {
                    held_changed |= personal_files::note_held(copy);
                    personal_files::remove_sealed(&DATA_DIR, copy);
                }
                if held_changed {
                    let _ = this.settings.save_for_vault(this.vault.configured);
                }
                if std::mem::take(&mut this.vault_notice_due) {
                    let left = personal_files::plain_left(&DATA_DIR, &personal_files::strip_for_vault(&this.settings));
                    let text = if left {
                        "Vault is on. Some history stays on this Mac until your account has it."
                    } else {
                        "Vault encrypted with Touch ID / macOS Keychain."
                    };
                    this.show_notice(text.into(), cx);
                }
            });
        })
        .detach();
    }

    /// Shows what the plain files still hold, so that the merge plan covers it.
    fn load_unsealed_history(&mut self) {
        add_saved_history(&DATA_DIR, &mut self.watch_history, &mut self.visited_shelves);
        self.history_loaded = true;
    }

    fn build_account_local_snapshot(&self) -> Value {
        let own_channel = self
            .status
            .as_ref()
            .map(|s| s.channel.to_ascii_lowercase())
            .unwrap_or_default();
        let sources: Vec<Value> = self
            .settings
            .sources
            .iter()
            .map(|s| json!({ "key": s.key, "kind": s.kind, "alias": s.alias }))
            .collect();
        let watch_history: serde_json::Map<String, Value> = self
            .watch_history
            .iter()
            .map(|(k, p)| {
                let entry_key = if p.entry_key.is_empty() { k } else { &p.entry_key };
                (
                    entry_key.clone(),
                    json!({
                        "entryKey": entry_key,
                        "key": entry_key,
                        "id": p.id,
                        "positionMs": p.position_ms,
                        "durationMs": p.duration_ms,
                        "updatedAt": normalize_ts_ms(p.updated_at),
                    }),
                )
            })
            .collect();
        let discover_creators: Vec<Value> = self
            .discover_creators
            .iter()
            .map(|c| {
                json!({
                    "source": c.source,
                    "id": c.id,
                    "url": c.url,
                    "name": c.name,
                    "handle": c.handle,
                })
            })
            .collect();
        let applied_access_key_ids: Vec<String> = self.applied_access_keys.iter().cloned().collect();
        let visited_shelves: Vec<Value> = self
            .visited_shelves
            .iter()
            .map(|s| {
                let mut obj = serde_json::Map::new();
                obj.insert("peer".into(), Value::String(s.peer.clone()));
                obj.insert("label".into(), Value::String(s.peer.clone()));
                obj.insert("visitedAt".into(), json!(normalize_ts_ms(s.visited_at)));
                if s.tracks > 0 {
                    obj.insert("trackCount".into(), json!(s.tracks));
                }
                if s.size > 0 {
                    obj.insert("folderCount".into(), json!(s.size));
                }
                Value::Object(obj)
            })
            .collect();

        json!({
            "ownChannel": own_channel,
            "trackerKey": self.settings.tracker.to_ascii_lowercase(),
            "sources": sources,
            "watchHistory": Value::Object(watch_history),
            "musicState": { "updatedAt": self.music_queue.updated_at },
            "musicUpdatedAt": self.music_queue.updated_at,
            "musicPlaying": self.music_is_playing(),
            "discoverCreators": discover_creators,
            "appliedAccessKeyIds": applied_access_key_ids,
            "visitedShelves": visited_shelves,
            "networkPrefs": {
                "privateRouting": self.settings.private_routing,
                "relayThrough": self.settings.relay_through,
                "bootstrap": self.settings.bootstrap,
            }
        })
    }

    fn apply_account_merge_plan(&mut self, plan: AccountMergePlan, sent_watch: &Value, cx: &mut Context<Self>) {
        self.watch_cleared_at = plan.watch_cleared_at;
        personal_files::delete_cleared_copies(&DATA_DIR, plan.watch_cleared_at);
        let mut settings_changed = self.apply_account_sources_plan(plan.sources, cx);
        settings_changed |= self.apply_account_meta_sources(&plan.meta_sources, cx);
        if apply_watch_plan(&mut self.watch_history, plan.watch_history, sent_watch) && !self.vault.configured {
            save_watch_history(&DATA_DIR, &self.watch_history);
        }
        self.apply_account_music_plan(plan.music_state);
        self.apply_account_discover_plan(plan.discover_creators, cx);
        self.apply_account_access_keys_plan(plan.access_keys, cx);
        self.apply_account_soulseek_plan(plan.soulseek, cx);
        self.apply_account_shelves_plan(plan.visited_shelves);
        self.apply_account_album_art(&plan.album_art, cx);
        let (net_changed, net_restart_needed) = self.apply_account_network_plan(plan.network_prefs);
        settings_changed |= net_changed;

        if settings_changed {
            let _ = self.settings.save_for_vault(self.vault.configured);
        }
        if net_restart_needed && !matches!(self.screen, Screen::Play(_)) {
            let next = self.settings.clone();
            self.start(next, cx);
        }
    }

    fn apply_account_meta_sources(&mut self, meta_sources: &[Value], cx: &mut Context<Self>) -> bool {
        let mut settings_changed = false;
        let mut meta_to_add: Vec<(String, String)> = Vec::new();
        for item in meta_sources {
            let raw = item
                .get("key")
                .and_then(Value::as_str)
                .or_else(|| item.get("uri").and_then(Value::as_str))
                .unwrap_or("");
            let Some(key) = normalize_meta_key(raw) else {
                continue;
            };
            let alias = item
                .get("alias")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if self.settings.add_meta_source(&key) {
                meta_to_add.push((key, alias));
                settings_changed = true;
            }
        }
        if !meta_to_add.is_empty()
            && let Some(client) = self.api_client()
        {
            let seed_full = self.settings.seed_full_metadata;
            let writing = self.account_writes.background();
            cx.spawn(async move |this, cx| {
                let _ = run_saving(writing, move || {
                    for (key, alias) in meta_to_add {
                        let _ = client.add_meta_source(&key, &alias, seed_full);
                    }
                })
                .await;
                let _ = this.update(cx, |this, cx| {
                    this.clear_failed_thumbs_and_prefetch(cx);
                    this.refresh_meta_sources(cx);
                });
            })
            .detach();
        }
        settings_changed
    }

    fn apply_account_album_art(&mut self, album_art: &HashMap<String, Value>, cx: &mut Context<Self>) {
        let mut album_art_changed = false;
        for (raw_key, val) in album_art {
            let url = val
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if !url.starts_with("https://") || !is_allowed_image_url(url) {
                continue;
            }
            let artist = val.get("artist").and_then(Value::as_str).unwrap_or("");
            let album = val.get("album").and_then(Value::as_str).unwrap_or("");
            let cache_key = album_cover_key(artist, album)
                .unwrap_or_else(|| format!("album:{}", raw_key.trim()));
            if self.synced_album_art.get(&cache_key).map(String::as_str) != Some(url) {
                self.synced_album_art.insert(cache_key.clone(), url.to_string());
                self.discover_thumbs_failed.remove(&cache_key);
                album_art_changed = true;
            }
            let primary = primary_artist(artist);
            if !primary.is_empty()
                && let Some(pk) = album_cover_key(&primary, album)
                && self.synced_album_art.get(&pk).map(String::as_str) != Some(url)
            {
                self.synced_album_art.insert(pk.clone(), url.to_string());
                self.discover_thumbs_failed.remove(&pk);
                album_art_changed = true;
            }
        }
        if album_art_changed {
            self.prefetch_album_covers(cx);
        }
    }

    fn apply_account_sources_plan(&mut self, plan: AccountSourcesPlan, cx: &mut Context<Self>) -> bool {
        let mut changed = false;
        let mut to_add: Vec<(String, String)> = Vec::new();
        for item in plan.add {
            self.settings.add_or_update_source(SourceSpec {
                key: item.key.clone(),
                kind: if item.kind.is_empty() { "channel".to_string() } else { item.kind },
                alias: item.alias.clone(),
            });
            to_add.push((item.key, item.alias));
            changed = true;
        }
        for upd in plan.update_alias {
            if let Some(cur) = self.settings.sources.iter_mut().find(|s| s.key.eq_ignore_ascii_case(&upd.key))
                && cur.alias != upd.alias
            {
                cur.alias = upd.alias;
                changed = true;
            }
        }
        let to_remove = plan.remove;
        if !to_remove.is_empty() {
            let rm_set: HashSet<String> = to_remove.iter().map(|s| s.to_ascii_lowercase()).collect();
            let before = self.settings.sources.len();
            self.settings.sources.retain(|s| !rm_set.contains(&s.key.to_ascii_lowercase()));
            if self.settings.sources.len() != before {
                changed = true;
            }
            if self.watch_source_filter.as_deref().is_some_and(|k| rm_set.contains(&k.to_ascii_lowercase())) {
                self.watch_source_filter = None;
            }
        }
        if !to_add.is_empty() || !to_remove.is_empty() {
            let writing = self.account_writes.background();
            cx.spawn(async move |this, cx| {
                if let Ok(w) = worker() {
                    for (key, alias) in to_add {
                        let _ = w.add_source(&key, &alias).await;
                    }
                    for key in to_remove {
                        let _ = w.remove_source(&key).await;
                    }
                    drop(writing);
                    refresh(&this, cx).await;
                }
            })
            .detach();
        }
        changed
    }

    fn apply_account_music_plan(&mut self, plan: AccountMusicMergePlan) {
        if self.music_is_playing() {
            return;
        }
        let Some(remote) = plan.apply else {
            return;
        };
        if self.music_queue.apply_remote_music_state(&remote, &self.entries) {
            if self.music_audio.is_open() {
                self.music_audio.close();
                self.music_state = PlayerState::default();
                self.music_seek = None;
                self.music_tick = None;
            }
            self.music_queue.save();
        }
    }

    fn apply_account_discover_plan(&mut self, plan: AccountDiscoverCreatorsPlan, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        let to_follow: Vec<DiscoverFollowRequest> = plan
            .follow
            .into_iter()
            .filter(|item| !item.url.is_empty())
            .map(|item| DiscoverFollowRequest {
                url: item.url,
                source: (!item.source.is_empty()).then_some(item.source),
                name: (!item.name.is_empty()).then_some(item.name),
                channel_id: None,
                handle: (!item.handle.is_empty()).then_some(item.handle),
            })
            .collect();
        let to_remove: Vec<String> = plan
            .remove
            .into_iter()
            .map(|rem| {
                self.discover_creators
                    .iter()
                    .find(|c| {
                        (!rem.id.is_empty() && c.id == rem.id)
                            || (!rem.url.is_empty() && c.url.eq_ignore_ascii_case(&rem.url))
                    })
                    .map(|c| c.id.clone())
                    .unwrap_or(rem.id)
            })
            .filter(|id| !id.is_empty())
            .collect();
        if to_follow.is_empty() && to_remove.is_empty() {
            return;
        }
        let left = self.accounts_left;
        let writing = self.account_writes.background();
        cx.spawn(async move |this, cx| {
            let latest = run_blocking(move || {
                let mut last_creators = None;
                for req in to_follow {
                    if let Ok(reply) = client.follow_discover_creator(&req) {
                        last_creators = Some(reply.creators);
                    }
                }
                for cid in to_remove {
                    if let Ok(reply) = client.unfollow_discover_creator(&cid) {
                        last_creators = Some(reply.creators);
                    }
                }
                last_creators
            })
            .await
            .ok()
            .flatten();
            drop(writing);
            if let Some(creators) = latest {
                let _ = this.update(cx, |this, cx| {
                    if this.accounts_left == left {
                        this.discover_creators = creators;
                        cx.notify();
                    }
                });
            }
        })
        .detach();
    }

    fn apply_account_access_keys_plan(&mut self, plan: AccountAccessKeysPlan, cx: &mut Context<Self>) {
        for id in plan.remove {
            self.applied_access_keys.remove(&id.to_ascii_lowercase());
        }
        let mut to_open: Vec<(String, String)> = Vec::new();
        for item in plan.add {
            let id = item.id.trim().to_ascii_lowercase();
            if id.is_empty() || item.pass_uri.is_empty() {
                continue;
            }
            if self.applied_access_keys.insert(id.clone()) {
                to_open.push((id, item.pass_uri));
            }
        }
        if to_open.is_empty() {
            return;
        }
        let writing = self.account_writes.background();
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            let mut failed_ids = Vec::new();
            let mut any_ok = false;
            for (id, uri) in to_open {
                if w.open_uri(&uri).await.is_ok() {
                    any_ok = true;
                } else {
                    failed_ids.push(id);
                }
            }
            drop(writing);
            if !failed_ids.is_empty() {
                let _ = this.update(cx, |this, _| {
                    for id in failed_ids {
                        this.applied_access_keys.remove(&id);
                    }
                });
            }
            if any_ok {
                refresh(&this, cx).await;
            }
        })
        .detach();
    }

    fn apply_account_soulseek_plan(&mut self, plan: AccountSoulseekPlan, cx: &mut Context<Self>) {
        let (Some(slsk), Some(client)) = (plan.apply, self.api_client()) else {
            return;
        };
        let user = slsk.username.trim().to_string();
        if user.is_empty() {
            return;
        }
        let pass = slsk.password.filter(|s| !s.is_empty());
        let share = slsk.share_public_music;
        let sig = format!("{user}:{}:{share}", pass.as_deref().unwrap_or(""));
        if sig == self.last_synced_slsk_sig {
            return;
        }
        self.last_synced_slsk_sig = sig;
        let writing = self.account_writes.background();
        cx.spawn(async move |_, _| {
            let _ = run_saving(writing, move || {
                let cur = client.get_soulseek_settings().unwrap_or_default();
                let _ = client.save_soulseek_settings(&user, pass.as_deref(), share, cur.uses_slsk_keys);
            })
            .await;
        })
        .detach();
    }

    fn apply_account_shelves_plan(&mut self, plan: AccountVisitedShelvesPlan) {
        if !plan.changed {
            return;
        }
        let existing: HashMap<String, (usize, u64)> = self
            .visited_shelves
            .iter()
            .map(|s| (s.peer.to_ascii_lowercase(), (s.tracks, s.size)))
            .collect();
        self.visited_shelves = plan
            .list
            .into_iter()
            .map(|s| {
                let prev = existing.get(&s.peer.to_ascii_lowercase()).copied().unwrap_or((0, 0));
                VisitedShelf {
                    peer: s.peer,
                    tracks: s.track_count.unwrap_or(prev.0),
                    size: s.folder_count.unwrap_or(prev.1),
                    visited_at: normalize_ts_ms(s.visited_at),
                }
            })
            .collect();
        if !self.vault.configured {
            save_visited_shelves(&DATA_DIR, &self.visited_shelves);
        }
    }

    fn apply_account_network_plan(&mut self, plan: AccountNetworkPrefsPlan) -> (bool, bool) {
        let Some(prefs) = plan.apply else {
            return (false, false);
        };
        let changed = self.settings.private_routing != prefs.private_routing
            || self.settings.relay_through != prefs.relay_through
            || self.settings.bootstrap != prefs.bootstrap;
        if changed {
            self.settings.private_routing = prefs.private_routing;
            self.settings.relay_through = prefs.relay_through;
            self.settings.bootstrap = prefs.bootstrap;
        }
        (changed, changed && plan.restart_needed)
    }



    // ---- TVs / Cast ----

    pub fn pending_cast_for(&self, entry: &Entry, start_pos_ms: u64) -> CastPlayTarget {
        let raw_url = entry.stream_url.trim();
        let is_external = entry.source_kind == "external"
            || entry.source_kind == "discover-video"
            || !self.entries.iter().any(|e| e.key == entry.key);
        let stream_url = (is_external && !raw_url.is_empty()).then(|| raw_url.to_string());
        CastPlayTarget {
            key: entry.key.clone(),
            title: entry.title.clone(),
            start_pos_ms,
            stream_url,
            id: (!entry.id.trim().is_empty()).then(|| entry.id.clone()),
            size: entry.size,
        }
    }

    fn current_mini_bounds(&self, window: &Window) -> MiniBounds {
        let vp = window.viewport_size();
        let (card_w, card_h) = if self.minimized_video.is_some() {
            (368.0, 290.0)
        } else {
            (364.0, 68.0)
        };
        MiniBounds::for_window(f32::from(vp.width), f32::from(vp.height), card_w, card_h)
    }

    pub fn begin_mini_player_drag(
        &mut self,
        pointer: Point<Pixels>,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        self.mini_glide_task = None;
        let bounds = self.current_mini_bounds(window);
        let anchor = self
            .mini_pos
            .unwrap_or_else(|| corner_anchor_pos(self.mini_corner, bounds));
        self.music_dock_drag_start = Some(pointer);
        self.mini_drag_start_anchor = Some(anchor);
        self.mini_drag_last_pos = Some((f32::from(pointer.x), f32::from(pointer.y), Instant::now()));
        self.mini_drag_vel = (0.0, 0.0);
        self.music_dock_dragged = false;
        cx.notify();
    }

    pub fn update_mini_player_drag(
        &mut self,
        pointer: Point<Pixels>,
        window: &Window,
        cx: &mut Context<Self>,
    ) {
        let Some(start) = self.music_dock_drag_start else {
            return;
        };
        let bounds = self.current_mini_bounds(window);
        let anchor = self
            .mini_drag_start_anchor
            .unwrap_or_else(|| corner_anchor_pos(self.mini_corner, bounds));
        let raw_dx = f32::from(pointer.x - start.x);
        let raw_dy = f32::from(pointer.y - start.y);
        let Some((adj_dx, adj_dy)) = apply_deadzone_delta(raw_dx, raw_dy, 4.0) else {
            return;
        };

        let now = Instant::now();
        let px_x = f32::from(pointer.x);
        let px_y = f32::from(pointer.y);
        if let Some((last_x, last_y, last_t)) = self.mini_drag_last_pos {
            let dt = now.saturating_duration_since(last_t).as_secs_f32();
            if dt > 0.0005 {
                self.mini_drag_vel = smooth_velocity(
                    self.mini_drag_vel.0,
                    self.mini_drag_vel.1,
                    px_x - last_x,
                    px_y - last_y,
                    dt,
                );
            }
        }
        self.mini_drag_last_pos = Some((px_x, px_y, now));
        self.music_dock_dragged = true;
        self.mini_pos = Some(clamp_mini_pos(anchor.0 + adj_dx, anchor.1 + adj_dy, bounds));
        cx.notify();
    }

    pub fn finish_music_dock_drag(
        &mut self,
        _pos: Point<Pixels>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.music_dock_drag_start.take().is_none() {
            return;
        }
        self.mini_drag_start_anchor = None;
        self.mini_drag_last_pos = None;
        if !self.music_dock_dragged {
            self.mini_drag_vel = (0.0, 0.0);
            cx.notify();
            return;
        }

        let bounds = self.current_mini_bounds(window);
        let start_pos = self
            .mini_pos
            .unwrap_or_else(|| corner_anchor_pos(self.mini_corner, bounds));
        let (vx, vy) = self.mini_drag_vel;
        self.mini_drag_vel = (0.0, 0.0);

        let target_corner = project_corner_with_velocity(start_pos.0, start_pos.1, vx, vy, bounds);
        self.mini_corner = target_corner;
        let target_pos = corner_anchor_pos(target_corner, bounds);

        // Smooth ~200ms cubic ease-out glide at ~120Hz (cancels cleanly on a new drag).
        let started_at = Instant::now();
        let duration_secs = 0.20_f32;
        self.mini_pos = Some(start_pos);
        self.mini_glide_task = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(8)).await;
                let t = (started_at.elapsed().as_secs_f32() / duration_secs).clamp(0.0, 1.0);
                let next_pos = ease_out_cubic_pos(start_pos, target_pos, t);
                let done = t >= 1.0;
                let ok = this
                    .update(cx, |this, cx| {
                        if this.music_dock_drag_start.is_some() {
                            return;
                        }
                        if done {
                            this.mini_pos = None;
                            this.mini_glide_task = None;
                            this.music_dock_dragged = false;
                        } else {
                            this.mini_pos = Some(next_pos);
                        }
                        cx.notify();
                    })
                    .is_ok();
                if !ok || done {
                    break;
                }
            }
        }));
        cx.notify();
    }

    pub fn open_cast_sheet(&mut self, pending_entry: Option<CastPlayTarget>, window: &mut Window, cx: &mut Context<Self>) {
        self.hood_open = false;
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.add_modal = None;
        self.cast_modal = Some(CastSheetForm::new(pending_entry, window, cx));
        let _ = self.status_poll_wake.unbounded_send(());
        if let Screen::Play(play) = &self.screen {
            play.update(cx, |s, cx| s.set_cast_open(true, cx));
        }
        self.refresh_cast(cx);
        self.refresh_chromecast(true, cx);
        cx.notify();
    }

    pub fn refresh_chromecast(&mut self, active_scan: bool, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        if active_scan {
            self.chromecast_scanning = true;
            cx.notify();
        }
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                let devices = if active_scan {
                    client.chromecast_discover().or_else(|_| client.chromecast_devices())
                } else {
                    client.chromecast_devices()
                };
                let status = client.chromecast_status().ok();
                (devices, status)
            })
            .await;
            let _ = this.update(cx, |this, cx| {
                this.chromecast_scanning = false;
                if let Ok((devices_res, status_opt)) = res {
                    if let Ok(devs) = devices_res {
                        this.chromecast_devices = devs;
                    }
                    if let Some(st) = status_opt {
                        this.chromecast_status = st;
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn cast_to_chromecast(
        &mut self,
        device: crate::api::ChromecastDevice,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            return;
        };
        let target = self
            .cast_modal
            .as_ref()
            .and_then(|f| f.pending_entry.clone())
            .or_else(|| {
                if let Screen::Play(play) = &self.screen {
                    let st = play.read(cx);
                    Some(self.pending_cast_for(st.entry(), st.current_position_ms()))
                } else if let Some(pip) = &self.floating_pip {
                    let st = pip.view.read(cx).play_entity();
                    let p = st.read(cx);
                    Some(self.pending_cast_for(p.entry(), p.current_position_ms()))
                } else {
                    None
                }
            });
        let Some(target) = target else {
            if let Some(f) = &mut self.cast_modal {
                f.error = Some("Open a video or movie first, then pick a TV to cast it.".into());
            }
            cx.notify();
            return;
        };
        if let Some(f) = &mut self.cast_modal {
            f.busy = true;
            f.error = None;
        }
        cx.notify();

        let discover_qualities: Option<Vec<crate::api::VideoQualityOption>> = self
            .ext_video
            .as_ref()
            .filter(|w| {
                (!w.stream_url.is_empty()
                    && target
                        .stream_url
                        .as_deref()
                        .is_some_and(|u| u.ends_with(&w.stream_url)))
                    || (!w.title.is_empty() && w.title == target.title)
            })
            .map(|w| w.qualities.clone());
        let api_base = client.base_url().trim_end_matches('/').to_string();

        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || {
                let mut media_url = target.stream_url.clone().unwrap_or_default();
                let mut formats_val: Option<serde_json::Value> = None;

                let resolve_loopback = |raw: &str| -> String {
                    if raw.starts_with('/') {
                        format!("{api_base}{raw}")
                    } else {
                        raw.to_string()
                    }
                };
                let qualities_to_formats = |qs: &[crate::api::VideoQualityOption]| -> Vec<serde_json::Value> {
                    qs.iter()
                        .filter_map(|q| {
                            if q.stream_url.is_empty() || q.height == 0 {
                                return None;
                            }
                            let u = resolve_loopback(&q.stream_url);
                            let cl = q.codec.to_ascii_lowercase();
                            let container = if cl.contains("webm") || cl.contains("vp9") || cl.contains("vp8") {
                                "webm"
                            } else if cl.contains("hls") {
                                "hls"
                            } else {
                                "mp4"
                            };
                            let vcodec = if cl.contains("h264") || cl.contains("avc") {
                                "h264"
                            } else if cl.contains("vp9") {
                                "vp9"
                            } else if cl.contains("av1") {
                                "av1"
                            } else {
                                ""
                            };
                            let acodec = if cl.contains("aac") {
                                "aac"
                            } else if cl.contains("opus") {
                                "opus"
                            } else {
                                ""
                            };
                            Some(json!({
                                "url": u,
                                "container": container,
                                "vcodec": vcodec,
                                "acodec": acodec,
                                "height": q.height,
                                "muxed": container == "mp4" && !vcodec.is_empty() && !acodec.is_empty(),
                            }))
                        })
                        .collect()
                };

                if let Some(ref qs) = discover_qualities {
                    let fmts = qualities_to_formats(qs);
                    if !fmts.is_empty() {
                        formats_val = Some(serde_json::Value::Array(fmts));
                    }
                }

                if media_url.is_empty() && !target.key.is_empty() {
                    let encoded = crate::api::encode_query_component(&target.key);
                    media_url = format!("{api_base}/v1/blob?key={encoded}");
                }
                // If the URL is a webpage (YouTube / Rumble / etc.), resolve via discover/watch first.
                let lower = media_url.to_ascii_lowercase();
                if formats_val.is_none()
                    && (lower.contains("youtube.com/")
                        || lower.contains("youtu.be/")
                        || lower.contains("rumble.com/")
                        || lower.contains("odysee.com/"))
                {
                    if let Ok(watch) = client.watch_discover_video(&media_url, None, None, false) {
                        let fmts = qualities_to_formats(&watch.qualities);
                        if !fmts.is_empty() {
                            formats_val = Some(serde_json::Value::Array(fmts));
                        }
                        if !watch.stream_url.is_empty() {
                            media_url = watch.stream_url;
                        }
                    }
                }

                // Keep loopback URLs on 127.0.0.1 so Rust ChromecastManager's ephemeral
                // 0.0.0.0 LAN bridge proxies the chosen rendition + serves the CAF receiver.
                let final_media_url = resolve_loopback(&media_url);
                let mut payload = json!({
                    "deviceId": device.id,
                    "host": device.host,
                    "port": if device.port == 0 { 8009 } else { device.port },
                    "model": device.model,
                    "title": target.title,
                    "url": final_media_url,
                    "autoTranscode": true,
                });
                if let Some(fmts) = formats_val {
                    payload["formats"] = fmts;
                }
                client.chromecast_play(&payload)
            })
            .await
            .and_then(|r| r);

            let _ = this.update(cx, |this, cx| {
                match res {
                    Ok(st) => {
                        let direct = st.passthrough;
                        this.chromecast_status = st;
                        this.cast_modal = None;
                        let msg = if direct {
                            format!("Casting directly to {}", device.name)
                        } else {
                            format!("Casting to {}", device.name)
                        };
                        this.show_notice(msg.into(), cx);
                    }
                    Err(err) => {
                        if let Some(f) = &mut this.cast_modal {
                            f.busy = false;
                            f.error = Some(err.into());
                        }
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn control_chromecast(&mut self, action: &'static str, position: Option<f64>, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.chromecast_control(action, position))
                .await
                .and_then(|r| r);
            let _ = this.update(cx, |this, cx| {
                match res {
                    Ok(st) => {
                        this.chromecast_status = st;
                        cx.notify();
                    }
                    Err(err) => this.fail(err, cx),
                }
            });
        })
        .detach();
    }

    pub fn stop_chromecast(&mut self, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let _ = run_blocking(move || client.chromecast_stop()).await;
            let _ = this.update(cx, |this, cx| {
                this.chromecast_status = crate::api::ChromecastStatus::default();
                cx.notify();
            });
        })
        .detach();
    }

    pub fn close_cast_modal(&mut self, cx: &mut Context<Self>) {
        self.cast_modal = None;
        if let Screen::Play(play) = &self.screen {
            play.update(cx, |s, cx| s.set_cast_open(false, cx));
        }
        cx.notify();
    }

    pub fn pair_cast_tv(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(form) = &mut self.cast_modal else {
            return;
        };
        let raw = form.pair_input.read(cx).value().trim().to_string();
        if raw.is_empty() {
            form.error = Some("Enter the code shown on the TV.".into());
            cx.notify();
            return;
        }
        let target_id = form.pairing_for_id.clone().or_else(|| {
            self.cast
                .receivers
                .iter()
                .find(|r| r.online && !r.paired && r.current != Some(false))
                .map(|r| r.id.clone())
        });
        form.busy = true;
        form.error = None;
        let params = if raw.to_ascii_lowercase().starts_with("peartube:") {
            json!({ "uri": raw })
        } else if let Some(id) = target_id {
            json!({ "id": id, "code": raw.to_uppercase() })
        } else {
            json!({ "code": raw.to_uppercase() })
        };
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let Ok(w) = worker() else { return };
            match w.cast_pair(params).await {
                Ok(st) => {
                    let _ = this.update_in(cx, |this, window, cx| {
                        this.cast = st;
                        if let Some(f) = &mut this.cast_modal {
                            f.busy = false;
                            f.error = None;
                            f.pairing_for_id = None;
                            f.pair_input.update(cx, |inp, cx| inp.set_value("", window, cx));
                        }
                        cx.notify();
                    });
                }
                Err(err) => {
                    let _ = this.update(cx, |this, cx| {
                        if let Some(f) = &mut this.cast_modal {
                            f.busy = false;
                            f.error = Some(err.into());
                        }
                        cx.notify();
                    });
                }
            }
        })
        .detach();
    }

    // ---- Unified Video Queue & Next-Episode Prewarm ----

    pub fn video_queue_snapshot(&self) -> VideoQueueSnapshot {
        VideoQueueSnapshot::build(
            &self.video_queue,
            self.video_queue_index,
            self.video_queue_shuffle,
            &self.video_queue_label,
        )
    }

    pub fn has_next_in_video_queue(&self) -> bool {
        self.video_queue_index
            .is_some_and(|idx| idx + 1 < self.video_queue.len())
    }

    pub(crate) fn reset_video_queue_state(&mut self) {
        self.video_queue.clear();
        self.video_queue_index = None;
        self.video_queue_shuffle = false;
        self.video_queue_label.clear();
        self.last_prewarmed_queue_id = None;
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
    }

    pub fn sync_video_queue_to_player(&self, cx: &mut Context<Self>) {
        let snap = self.video_queue_snapshot();
        if let Screen::Play(play) = &self.screen {
            play.update(cx, |p, cx| p.set_queue_snapshot(snap, cx));
        } else if let Some(mini) = &self.minimized_video {
            mini.update(cx, |p, cx| p.set_queue_snapshot(snap, cx));
        } else if let Some(pip) = &self.floating_pip {
            let play = pip.view.read(cx).play_entity();
            play.update(cx, |p, cx| p.set_queue_snapshot(snap, cx));
        }
    }

    /// Starts a play that was picked by hand. The one it replaces no longer shows as busy, since its answer is dropped.
    pub fn replace_pending_play(&mut self, cx: &mut Context<Self>) -> u64 {
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        self.external_play_busy = self.external_cast_busy;
        self.set_player_advancing(None, cx);
        self.video_queue_play_seq
    }

    pub fn set_player_advancing(&self, label: Option<String>, cx: &mut Context<Self>) {
        if let Screen::Play(play) = &self.screen {
            play.update(cx, |p, cx| p.set_advancing(label, cx));
        }
    }

    pub fn prewarm_next_in_queue(&mut self, cx: &mut Context<Self>) {
        let next_item = self
            .video_queue_index
            .and_then(|idx| self.video_queue.get(idx + 1))
            .cloned();
        let Some(item) = next_item else {
            self.last_prewarmed_queue_id = None;
            return;
        };
        if self.last_prewarmed_queue_id.as_deref() == Some(item.id.as_str()) {
            return;
        }
        match item.source {
            VideoQueueSource::External(req, _) => {
                let Some(client) = self.api_client() else {
                    return;
                };
                self.last_prewarmed_queue_id = Some(item.id);
                cx.background_executor()
                    .spawn(async move {
                        let _ = run_blocking(move || client.external_prewarm(&req)).await;
                    })
                    .detach();
            }
            VideoQueueSource::Library(entry) => {
                self.last_prewarmed_queue_id = Some(item.id);
                if !entry.locked && !entry.key.is_empty() {
                    let warm_key = entry.key;
                    cx.background_executor()
                        .spawn(async move {
                            if let Ok(w) = worker() {
                                let _ = w.warm(&warm_key).await;
                            }
                        })
                        .detach();
                }
            }
            VideoQueueSource::DiscoverVideo { .. } => {}
        }
    }

    pub fn set_standalone_single_video_queue(&mut self, item: VideoQueueItem) {
        self.video_queue = vec![item];
        self.video_queue_index = Some(0);
        self.video_queue_shuffle = false;
        self.video_queue_label.clear();
        self.last_prewarmed_queue_id = None;
    }

    /// Populates a full multi-season series queue when playing an episode
    /// (from local catalog tiles, active external detail, or async `/v1/catalog/title`),
    /// or resets to a 1-item queue for standalone movies so they stop on end.
    pub fn populate_series_queue_for_playback(
        &mut self,
        entry: &Entry,
        meta: Option<&PlayTargetMeta>,
        cx: &mut Context<Self>,
    ) {
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        let seq = self.video_queue_play_seq;
        let ep_pos = entry
            .season
            .zip(entry.episode)
            .or_else(|| meta.and_then(|m| m.season.zip(m.episode)));

        let Some((season, episode)) = ep_pos else {
            self.set_standalone_single_video_queue(VideoQueueItem::from_entry(entry.clone()));
            return;
        };

        let imdb_id = extract_imdb_id(&entry.id)
            .or_else(|| meta.and_then(|m| extract_imdb_id(&m.id)));

        if let Some(tt) = imdb_id.as_deref()
            && let Some(detail) = self.external_catalog.detail.as_ref()
            && detail.imdb_id.eq_ignore_ascii_case(tt)
            && !detail.episodes.is_empty()
        {
            let (mut items, start_idx) = build_catalog_series_queue(detail, None, Some((season, episode)));
            if !items.is_empty() {
                if let Some(slot) = items.get_mut(start_idx) {
                    *slot = VideoQueueItem::from_entry(entry.clone());
                }
                self.video_queue = items;
                self.video_queue_index = Some(start_idx);
                self.video_queue_shuffle = false;
                self.video_queue_label = detail.title.clone();
                self.last_prewarmed_queue_id = None;
                return;
            }
        }

        let local_tile = self
            .catalog
            .series
            .iter()
            .find(|t| {
                t.items.iter().any(|i| i.entry.key == entry.key || i.entry.id == entry.id)
                    || imdb_id
                        .as_deref()
                        .is_some_and(|tt| t.imdb.as_deref().is_some_and(|ti| ti.eq_ignore_ascii_case(tt)))
                    || (!entry.series_key.is_empty()
                        && t.items.iter().any(|i| i.entry.series_key == entry.series_key))
            })
            .cloned();

        if let Some(tile) = local_tile {
            let (items, start_idx) = build_library_series_queue(&tile, Some(entry));
            self.video_queue = items;
            self.video_queue_index = Some(start_idx);
            self.video_queue_shuffle = false;
            self.video_queue_label = tile.title;
            self.last_prewarmed_queue_id = None;
        } else {
            self.set_standalone_single_video_queue(VideoQueueItem::from_entry(entry.clone()));
        }

        if let Some(tt) = imdb_id
            && (meta.is_some() || self.video_queue.len() <= 1)
        {
            self.expand_series_queue_from_catalog(tt, (season, episode), Some(entry.clone()), seq, cx);
        }
    }

    pub fn expand_series_queue_from_catalog(
        &mut self,
        imdb_id: String,
        episode_pos: (u32, u32),
        current_entry: Option<Entry>,
        seq: u64,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            return;
        };
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.catalog_title(&imdb_id, Some("series"))).await;
            let Ok(Ok(detail)) = res else {
                return;
            };
            if detail.episodes.is_empty() {
                return;
            }
            let (mut items, start_idx) = build_catalog_series_queue(&detail, None, Some(episode_pos));
            if items.len() <= 1 {
                return;
            }
            let _ = this.update(cx, |this, cx| {
                if this.video_queue_play_seq != seq || items.len() <= this.video_queue.len() {
                    return;
                }
                if let Some(entry) = current_entry
                    && let Some(slot) = items.get_mut(start_idx)
                {
                    *slot = VideoQueueItem::from_entry(entry);
                }
                this.video_queue = items;
                this.video_queue_index = Some(start_idx);
                this.video_queue_shuffle = false;
                this.video_queue_label = detail.title;
                this.last_prewarmed_queue_id = None;
                this.sync_video_queue_to_player(cx);
                this.prewarm_next_in_queue(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub fn prepare_standalone_video_queue(&mut self, item: VideoQueueItem) {
        if self.video_queue_index.is_none() && !self.video_queue.is_empty() {
            self.video_queue.insert(0, item);
            self.video_queue_index = Some(0);
            if self.video_queue_label.is_empty() {
                self.video_queue_label = "Up Next".to_string();
            }
        } else {
            self.video_queue = vec![item];
            self.video_queue_index = Some(0);
            self.video_queue_shuffle = false;
            self.video_queue_label.clear();
        }
        self.last_prewarmed_queue_id = None;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn start_video_queue(
        &mut self,
        mut items: Vec<VideoQueueItem>,
        start_idx: usize,
        shuffle: bool,
        label: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if items.is_empty() {
            return;
        }
        let idx = if shuffle {
            fisher_yates_shuffle(&mut items, random_seed());
            0
        } else {
            start_idx.min(items.len() - 1)
        };
        self.video_queue = items;
        self.video_queue_index = Some(idx);
        self.video_queue_shuffle = shuffle;
        self.video_queue_label = label;
        self.last_prewarmed_queue_id = None;
        self.play_video_queue_index(idx, None, window, cx);
    }

    pub fn enqueue_video(&mut self, item: VideoQueueItem, play_next: bool, cx: &mut Context<Self>) {
        if self.video_queue.is_empty() {
            let active_entry = match &self.screen {
                Screen::Play(play) => Some(play.read(cx).entry().clone()),
                _ => self
                    .minimized_video
                    .as_ref()
                    .map(|m| m.read(cx).entry().clone())
                    .or_else(|| self.floating_pip.as_ref().map(|p| p.view.read(cx).entry(cx))),
            };
            if let Some(cur) = active_entry {
                self.video_queue.push(VideoQueueItem::from_entry(cur));
                self.video_queue_index = Some(0);
                self.video_queue_shuffle = false;
                if self.video_queue_label.is_empty() {
                    self.video_queue_label = "Up Next".to_string();
                }
            }
        }

        let added_label = item.display_label();
        match self.video_queue_index {
            Some(cur) if play_next => {
                let pos = (cur + 1).min(self.video_queue.len());
                self.video_queue.insert(pos, item);
            }
            None if play_next => {
                self.video_queue.insert(0, item);
            }
            _ => {
                self.video_queue.push(item);
            }
        }
        if self.video_queue_label.is_empty() {
            self.video_queue_label = "Up Next".to_string();
        }

        let upcoming = self.video_queue_snapshot().upcoming_count();
        let msg = if play_next {
            format!("Queued “{added_label}” to play next ({upcoming} up next).")
        } else {
            format!("Added “{added_label}” to Up Next ({upcoming} queued).")
        };
        self.sync_video_queue_to_player(cx);
        self.prewarm_next_in_queue(cx);
        self.show_notice(msg.into(), cx);
    }

    pub fn play_next_in_queue(&mut self, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let Some(cur) = self.video_queue_index else {
            return false;
        };
        let next_idx = cur + 1;
        if next_idx >= self.video_queue.len() {
            return false;
        }
        self.save_active_video_progress(cx);
        self.play_video_queue_index(next_idx, Some(0), window, cx);
        true
    }

    pub fn jump_to_queue_index(&mut self, idx: usize, window: &mut Window, cx: &mut Context<Self>) {
        if idx >= self.video_queue.len() || self.video_queue_index == Some(idx) {
            return;
        }
        self.save_active_video_progress(cx);
        self.play_video_queue_index(idx, Some(0), window, cx);
    }

    pub fn remove_from_queue(&mut self, idx: usize, cx: &mut Context<Self>) {
        if idx >= self.video_queue.len() || self.video_queue_index == Some(idx) {
            return;
        }
        self.video_queue.remove(idx);
        if let Some(cur) = self.video_queue_index
            && idx < cur
        {
            self.video_queue_index = Some(cur - 1);
        }
        self.sync_video_queue_to_player(cx);
        self.prewarm_next_in_queue(cx);
        cx.notify();
    }

    pub fn shuffle_upcoming(&mut self, cx: &mut Context<Self>) {
        let start = self.video_queue_index.map_or(0, |cur| cur + 1);
        if start + 1 >= self.video_queue.len() {
            return;
        }
        fisher_yates_shuffle(&mut self.video_queue[start..], random_seed());
        self.video_queue_shuffle = true;
        self.sync_video_queue_to_player(cx);
        self.prewarm_next_in_queue(cx);
        cx.notify();
    }

    pub fn clear_upcoming_queue(&mut self, cx: &mut Context<Self>) {
        match self.video_queue_index {
            Some(cur) => self.video_queue.truncate(cur + 1),
            None => self.video_queue.clear(),
        }
        self.video_queue_shuffle = false;
        self.last_prewarmed_queue_id = None;
        self.sync_video_queue_to_player(cx);
        cx.notify();
    }

    fn save_active_video_progress(&mut self, cx: &mut Context<Self>) {
        let snap = match &self.screen {
            Screen::Play(play) => Some(play.read(cx).progress_snapshot()),
            _ => self
                .minimized_video
                .as_ref()
                .map(|m| m.read(cx).progress_snapshot())
                .or_else(|| self.floating_pip.as_ref().map(|p| p.view.read(cx).progress_snapshot(cx))),
        };
        if let Some((id, key, pos, dur)) = snap
            && dur > 0
        {
            self.record_watch_progress(id, key, pos, dur, true, cx);
        }
    }

    pub fn entry_external_fallback(entry: &Entry) -> Option<(ExternalSearchRequest, PlayTargetMeta)> {
        if is_saved(entry) {
            return None;
        }
        let imdb = entry
            .id
            .strip_prefix("imdb:")
            .and_then(|rest| rest.split(':').next())
            .filter(|tt| tt.starts_with("tt") && tt.len() > 2 && tt[2..].bytes().all(|b| b.is_ascii_digit()))
            .map(str::to_string);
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

    fn play_video_queue_index(
        &mut self,
        idx: usize,
        explicit_pos_ms: Option<u64>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(item) = self.video_queue.get(idx).cloned() else {
            return;
        };
        self.video_queue_index = Some(idx);
        self.last_prewarmed_queue_id = None;
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        let seq = self.video_queue_play_seq;
        self.sync_video_queue_to_player(cx);
        self.prewarm_next_in_queue(cx);

        match item.source {
            VideoQueueSource::Library(entry) => {
                if entry.locked {
                    self.fail(
                        "Subscriber pass needed: paste this channel's peartube://access/… pass in Add to library.".into(),
                        cx,
                    );
                    return;
                }
                let place = if explicit_pos_ms.is_none() { self.place_for(&entry) } else { None };
                self.start_entry(entry, place, seq, window, cx);
            }
            VideoQueueSource::External(req, meta) => {
                let row = last_watched(&self.watch_history, &meta.id).filter(|_| explicit_pos_ms.is_none());
                self.resolve_and_play_external(req, meta, row.and_then(Place::of), seq, window, cx);
            }
            VideoQueueSource::DiscoverVideo {
                url,
                source,
                title,
                ..
            } => {
                self.resolve_and_play_discover_video(
                    url,
                    source,
                    title,
                    explicit_pos_ms.unwrap_or(0),
                    seq,
                    window,
                    cx,
                );
            }
        }
    }

    pub fn activate_entry(&mut self, entry: Entry, window: &mut Window, cx: &mut Context<Self>) {
        if entry.locked {
            self.fail(
                "Subscriber pass needed: paste this channel's peartube://access/… pass in Add to library.".into(),
                cx,
            );
            return;
        }
        // If someone opened a music track via URI/global search, route to the music player.
        if is_music_entry(&entry) {
            let title = crate::catalog::track_name(&entry);
            let artist = entry
                .music
                .as_ref()
                .and_then(|m| m.artist.clone())
                .unwrap_or_default();
            let album = entry.title.clone();
            let seed = crate::catalog::sleeve_hash(&format!("{}\n{}", crate::catalog::fold(&artist), crate::catalog::fold(&album)));
            let item = TrackItem {
                track_no: crate::catalog::track_no(&entry),
                monogram: crate::catalog::monogram(&album),
                hue: seed % 360,
                seed,
                title,
                artist,
                album: album.clone(),
                album_key: format!("album:{}", entry.series_key),
                entry,
            };
            self.play_music_list(vec![item], 0, album, None, window, cx);
            return;
        }
        let is_movie = entry.season.is_none() && entry.id.starts_with("imdb:");
        if is_movie {
            self.set_standalone_single_video_queue(VideoQueueItem::from_entry(entry.clone()));
            self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        } else if self.video_queue_index.is_none() && !self.video_queue.is_empty() {
            self.prepare_standalone_video_queue(VideoQueueItem::from_entry(entry.clone()));
            self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        } else if entry.season.is_some() {
            self.populate_series_queue_for_playback(&entry, None, cx);
        } else {
            self.prepare_standalone_video_queue(VideoQueueItem::from_entry(entry.clone()));
            self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        }
        let place = self.place_for(&entry);
        self.start_entry(entry, place, self.video_queue_play_seq, window, cx);
    }

    /// Plays or casts an entry, after a stream is found for it if it needs one. A TV finds one itself, but not for an
    /// entry that is made from the history.
    fn start_entry(&mut self, entry: Entry, place: Option<Place>, seq: u64, window: &mut Window, cx: &mut Context<Self>) {
        let fallback = (self.cast.session.is_none() || entry.source_kind == HISTORY_KIND)
            .then(|| Self::entry_external_fallback(&entry))
            .flatten();
        if let Some((req, meta)) = fallback {
            self.resolve_and_play_external(req, meta, place, seq, window, cx);
        } else {
            self.play_or_cast(entry, place, None, window, cx);
        }
    }

    pub fn play_or_cast(
        &mut self,
        entry: Entry,
        place: Option<Place>,
        ctx: Option<ExternalPlayContext>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.cast.session.is_some() {
            let start_pos = Place::on_tv(place.as_ref(), &entry);
            return self.cast_entry_or_sheet(entry, start_pos, window, cx);
        }
        let (start_pos, from_other_copy) = Place::start(place.as_ref(), &entry);
        let launch = ExternalPlayLaunch { ctx, formats: None, chapters: Vec::new(), from_other_copy };
        self.play_with_external_formats(entry, start_pos, launch, window, cx);
    }

    pub fn cast_entry_or_sheet(&mut self, entry: Entry, start_pos_ms: u64, window: &mut Window, cx: &mut Context<Self>) {
        let target = self.pending_cast_for(&entry, start_pos_ms);
        if let Some(sess) = &self.cast.session {
            let rec_id = sess.receiver_id.clone();
            cx.spawn(async move |this, cx| {
                let Ok(w) = worker() else { return };
                match w.cast_play_target(&rec_id, &target, "auto").await {
                    Ok(st) => {
                        let _ = this.update(cx, |this, cx| {
                            this.cast = st;
                            cx.notify();
                        });
                    }
                    Err(err) => {
                        let _ = this.update(cx, |this, cx| this.fail(err, cx));
                    }
                }
            })
            .detach();
        } else if self.cast.receivers.len() == 1
            && self.cast.receivers[0].online
            && (self.cast.receivers[0].paired || self.cast.receivers[0].auth == "open")
        {
            let rec_id = self.cast.receivers[0].id.clone();
            cx.spawn(async move |this, cx| {
                let Ok(w) = worker() else { return };
                match w.cast_play_target(&rec_id, &target, "auto").await {
                    Ok(st) => {
                        let _ = this.update(cx, |this, cx| {
                            this.cast = st;
                            cx.notify();
                        });
                    }
                    Err(err) => {
                        let _ = this.update(cx, |this, cx| this.fail(err, cx));
                    }
                }
            })
            .detach();
        } else {
            self.open_cast_sheet(Some(target), window, cx);
        }
    }

    pub fn refresh_cast(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            if let Ok(st) = w.cast_status().await {
                let _ = this.update(cx, |this, cx| {
                    this.cast = st;
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub fn cast_to_receiver(&mut self, receiver_id: String, window: &mut Window, cx: &mut Context<Self>) {
        let mut pending = self.cast_modal.as_ref().and_then(|f| f.pending_entry.clone());
        if let (Some(target), Screen::Play(play)) = (&mut pending, &self.screen)
            && play.read(cx).entry_key() == target.key
        {
            target.start_pos_ms = play.read(cx).current_position_ms();
        }
        let Some(target) = pending else {
            self.close_cast_modal(cx);
            return;
        };
        cx.spawn_in(window, async move |this, cx| {
            let Ok(w) = worker() else { return };
            match w.cast_play_target(&receiver_id, &target, "auto").await {
                Ok(st) => {
                    let _ = this.update_in(cx, |this, window, cx| {
                        this.cast = st;
                        this.cast_modal = None;
                        if matches!(this.screen, Screen::Play(_)) {
                            this.close_player(window, cx);
                        } else {
                            cx.notify();
                        }
                    });
                }
                Err(err) => {
                    let _ = this.update(cx, |this, cx| {
                        if let Some(form) = &mut this.cast_modal {
                            form.error = Some(err.into());
                        } else {
                            this.fail(err, cx);
                        }
                        cx.notify();
                    });
                }
            }
        })
        .detach();
    }

    pub fn remove_cast_receiver(&mut self, id: String, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            if let Ok(st) = w.cast_remove(&id).await {
                let _ = this.update(cx, |this, cx| {
                    this.cast = st;
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub fn send_cast_control(&mut self, params: serde_json::Value, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            if let Ok(st) = w.cast_control(params).await {
                let _ = this.update(cx, |this, cx| {
                    this.cast = st;
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub fn stop_casting(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            if let Ok(st) = w.cast_stop(true).await {
                let _ = this.update(cx, |this, cx| {
                    this.cast = st;
                    cx.notify();
                });
            }
        })
        .detach();
    }

    /// Starts fullscreen video playback.
    /// Rule 3: if music is open/playing, pause music (keeping track, position,
    /// and queue) and mark `paused_for_video = true`; never auto-resume on close.
    pub fn play(&mut self, entry: Entry, start_pos_ms: u64, window: &mut Window, cx: &mut Context<Self>) {
        let launch = ExternalPlayLaunch { ctx: None, formats: None, chapters: Vec::new(), from_other_copy: false };
        self.play_with_external_formats(entry, start_pos_ms, launch, window, cx);
    }

    pub fn play_with_external_formats(
        &mut self,
        entry: Entry,
        start_pos_ms: u64,
        launch: ExternalPlayLaunch,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let ExternalPlayLaunch {
            ctx: external_ctx,
            formats: formats_override,
            chapters: discover_chapters,
            from_other_copy,
        } = launch;
        if self.account_moving() {
            return;
        }
        self.close_floating_pip(cx);
        self.close_minimized_video(window, cx);
        if matches!(self.screen, Screen::Play(_)) {
            window.set_background_appearance(WindowBackgroundAppearance::Opaque);
            self.player_events = None;
            self.player_observer = None;
        }
        self.hood_open = false;
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.cast_modal = None;
        self.add_modal = None;
        self.sources_picker = None;
        self.last_room_was_watch = true;

        if self.music_queue.has_list() && (self.music_is_playing() || self.music_audio.is_open()) {
            let pos = self.music_position_ms();
            let dur = self.music_duration_ms();
            self.music_audio.pause();
            self.music_state.playing = false;
            self.music_queue.pause_for_video(pos, dur);
            self.music_queue.save();
            self.push_music_state_to_account(true, cx);
        }

        let is_external = external_ctx.is_some();
        let warm_key = entry.key.clone();
        cx.background_executor()
            .spawn(async move {
                if let Ok(w) = worker() {
                    let _ = w.set_player_active(true).await;
                    if !is_external {
                        let _ = w.warm(&warm_key).await;
                    }
                }
            })
            .detach();
        let formats: Vec<Entry> = match formats_override {
            Some(list) if !list.is_empty() => list,
            _ => self.entries.iter().filter(|e| e.id == entry.id).cloned().collect(),
        };
        let episodes: Vec<Entry> = if entry.season.is_some() && !is_music_entry(&entry) {
            let grp = &entry.series_key;
            let mut eps: Vec<Entry> = self
                .entries
                .iter()
                .filter(|e| e.season.is_some() && !is_music_entry(e) && &e.series_key == grp)
                .cloned()
                .collect();
            eps.sort_by_key(|e| (e.season, e.episode, e.id.clone(), std::cmp::Reverse(e.size)));
            eps.dedup_by(|a, b| e_same_id(a, b));
            eps
        } else {
            Vec::new()
        };
        let queue_snapshot = self.video_queue_snapshot();
        let screen = cx.new(|cx| {
            let mut p = PlayScreen::new(entry, start_pos_ms, episodes, formats, window, cx);
            p.set_start_from_other_copy(from_other_copy);
            if let Some(ext) = external_ctx {
                p.set_external_ctx(Some(ext), cx);
            }
            if !discover_chapters.is_empty() {
                p.set_discover_chapters(discover_chapters, cx);
            }
            p.set_queue_snapshot(queue_snapshot, cx);
            p
        });
        if !window.is_fullscreen() {
            cx.spawn_in(window, async move |_, cx| {
                cx.background_executor().timer(Duration::from_millis(35)).await;
                let _ = cx.update(|window, _| {
                    if !window.is_fullscreen() {
                        window.toggle_fullscreen();
                    }
                });
            })
            .detach();
        }
        self.player_observer = None;
        self.player_events = Some(cx.subscribe_in(&screen, window, |this, _, event: &PlayEvent, window, cx| {
            this.handle_play_event(event, window, cx);
        }));
        self.screen = Screen::Play(screen);
        self.prewarm_next_in_queue(cx);
        cx.notify();
    }

    fn handle_play_event(&mut self, event: &PlayEvent, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            PlayEvent::Back => {
                self.close_player(window, cx);
            }
            PlayEvent::Ended => {
                if self.has_next_in_video_queue() {
                    self.play_next_in_queue(window, cx);
                } else {
                    self.close_player(window, cx);
                }
            }
            PlayEvent::Minimize => self.minimize_player(window, cx),
            PlayEvent::DismissCast => self.close_cast_modal(cx),
            PlayEvent::Progress(id, key, pos, dur) => {
                self.record_watch_progress(id.clone(), key.clone(), *pos, *dur, false, cx);
            }
            PlayEvent::SwitchEntry(next_entry, pos_ms) => {
                let target = next_entry.clone();
                let at = *pos_ms;
                let preserved = if target.source_kind == "discover-video" {
                    match &self.screen {
                        Screen::Play(p) => {
                            let st = p.read(cx);
                            Some((
                                st.external_ctx().cloned(),
                                st.formats().to_vec(),
                                st.discover_chapters().to_vec(),
                            ))
                        }
                        _ => None,
                    }
                } else {
                    None
                };
                if let Some(pos) = self.video_queue.iter().position(|q| q.id == target.id) {
                    self.video_queue_index = Some(pos);
                    self.last_prewarmed_queue_id = None;
                }
                window.set_background_appearance(WindowBackgroundAppearance::Opaque);
                self.player_events = None;
                self.player_observer = None;
                if let Some((ext_ctx, formats, chapters)) = preserved {
                    if let Some(qid) = target.key.rsplit(':').next()
                        && !qid.is_empty()
                    {
                        self.ext_video_quality = Some(qid.to_string());
                    }
                    self.play_with_external_formats(
                        target,
                        at,
                        ExternalPlayLaunch {
                            ctx: ext_ctx,
                            formats: Some(formats),
                            chapters,
                            from_other_copy: false,
                        },
                        window,
                        cx,
                    );
                } else {
                    self.play(target, at, window, cx);
                }
            }
            PlayEvent::Cast(entry, pos_ms) => {
                let target = self.pending_cast_for(entry, *pos_ms);
                self.open_cast_sheet(Some(target), window, cx);
            }
            PlayEvent::SaveExternal => {
                self.save_active_external_stream(cx);
            }
            PlayEvent::NextInQueue => {
                self.play_next_in_queue(window, cx);
            }
            PlayEvent::JumpQueue(idx) => {
                self.jump_to_queue_index(*idx, window, cx);
            }
            PlayEvent::RemoveQueue(idx) => {
                self.remove_from_queue(*idx, cx);
            }
            PlayEvent::ShuffleUpcoming => {
                self.shuffle_upcoming(cx);
            }
            PlayEvent::ClearQueue => {
                self.clear_upcoming_queue(cx);
            }
        }
    }

    pub fn minimize_player(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(self.screen, Screen::Play(_)) {
            return;
        }
        let was_fullscreen = window.is_fullscreen();
        if was_fullscreen {
            window.toggle_fullscreen();
        }
        let prev = std::mem::replace(&mut self.screen, Screen::List);
        let Screen::Play(play) = prev else {
            return;
        };
        self.cast_modal = None;
        self.player_events = None;
        self.player_observer = None;
        self.close_minimized_video(window, cx);
        let bound = self.settings.pip_bound_to_app;
        // Both in-app mini-player (bound child window clamped strictly inside main PearTube window)
        // and system PiP (free-floating window across Spaces) share the same hardware-composited
        // 120fps FloatingPipPlayer with zero reload and zero corner snapping.
        self.open_floating_pip_from_existing(play, bound, was_fullscreen, window, cx);
        window.set_background_appearance(WindowBackgroundAppearance::Opaque);
        cx.notify();
    }

    pub fn dock_existing_play_in_app_mini(
        &mut self,
        play: Entity<PlayScreen>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.settings.pip_bound_to_app = true;
        let _ = self.settings.save_for_vault(self.vault.configured);
        self.close_floating_pip(cx);
        play.update(cx, |p, cx| p.set_minimized(true, cx));
        let sub = cx.subscribe_in(&play, window, |this, _, event: &PlayEvent, window, cx| {
            this.handle_play_event(event, window, cx);
        });
        let obs = cx.observe(&play, |_, _, cx| cx.notify());
        self.player_events = Some(sub);
        self.player_observer = Some(obs);
        self.minimized_video = Some(play);
        window.set_background_appearance(WindowBackgroundAppearance::Opaque);
        keychain::set_video_view_in_app_mini(true, 0.0, false);
        cx.notify();
    }

    fn open_floating_pip_from_existing(
        &mut self,
        play: Entity<PlayScreen>,
        bound_to_app: bool,
        defer_for_fullscreen: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_floating_pip(cx);
        let (pip_w, pip_h) = if bound_to_app {
            (px(384.), px(216.))
        } else {
            (px(416.), px(234.))
        };
        let main_bounds = window.bounds();
        let min_x = main_bounds.origin.x + px(16.);
        let min_y = main_bounds.origin.y + px(48.);
        let origin_x = (main_bounds.origin.x + main_bounds.size.width - pip_w - px(24.)).max(min_x);
        let origin_y = (main_bounds.origin.y + main_bounds.size.height - pip_h - px(24.)).max(min_y);
        let pip_bounds = Bounds::new(point(origin_x, origin_y), size(pip_w, pip_h));
        let main_window = window.window_handle();
        let parent_weak = cx.entity().downgrade();

        let pip_options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(pip_bounds)),
            titlebar: None,
            focus: false,
            show: true,
            // Always create as Floating (NSPanel) so macOS never tabs it into mainWin,
            // hover mouse-moved events work immediately, and it stays visible during
            // fullscreen exit; configure_pip_window demotes it to an NSNormalWindowLevel
            // child window clamped inside mainWin when bound_to_app is true.
            kind: WindowKind::Floating,
            is_movable: true,
            app_owns_titlebar_drag: true,
            is_resizable: true,
            is_minimizable: false,
            window_background: WindowBackgroundAppearance::Transparent,
            window_min_size: Some(size(px(288.), px(162.))),
            app_id: Some("com.peartube.app.pip".into()),
            ..Default::default()
        };

        let mut created_view: Option<Entity<FloatingPipPlayer>> = None;
        if let Ok(pip_win) = cx.open_window(pip_options, |pip_window, cx| {
            let pip_view = cx.new(|cx| {
                FloatingPipPlayer::from_existing(
                    play,
                    bound_to_app,
                    parent_weak,
                    main_window,
                    pip_window,
                    cx,
                )
            });
            created_view = Some(pip_view.clone());
            cx.new(|cx| gpui_kit::base::Root::new(pip_view, pip_window, cx).bg(transparent_black()))
        }) && let Some(view) = created_view
        {
            self.floating_pip = Some(FloatingPipHandle { window: pip_win, view });
            keychain::reparent_video_view(true);
            keychain::configure_pip_window(bound_to_app, defer_for_fullscreen);
        }
    }

    pub fn restore_existing_play_from_pip(
        &mut self,
        play: Entity<PlayScreen>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_minimized_video(window, cx);
        self.hood_open = false;
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        self.cast_modal = None;
        self.add_modal = None;
        self.sources_picker = None;
        play.update(cx, |p, cx| p.set_minimized(false, cx));
        let sub = cx.subscribe_in(&play, window, |this, _, event: &PlayEvent, window, cx| {
            this.handle_play_event(event, window, cx);
        });
        let obs = cx.observe(&play, |_, _, cx| cx.notify());
        self.player_events = Some(sub);
        self.player_observer = Some(obs);
        self.screen = Screen::Play(play);
        window.set_background_appearance(WindowBackgroundAppearance::Transparent);
        cx.notify();
    }

    #[allow(clippy::too_many_arguments)]
    fn open_floating_pip_with(
        &mut self,
        entry: Entry,
        pos_ms: u64,
        episodes: Vec<Entry>,
        formats: Vec<Entry>,
        external_ctx: Option<ExternalPlayContext>,
        bound_to_app: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.close_floating_pip(cx);
        let queue_snapshot = self.video_queue_snapshot();

        // Bound PiP stays a sleek floating 16:9 PiP contained cleanly inside the app window;
        // unbound PiP floats freely anywhere across the desktop.
        let (pip_w, pip_h) = if bound_to_app {
            (px(384.), px(216.))
        } else {
            (px(416.), px(234.))
        };
        let main_bounds = window.bounds();
        let bottom_inset = if bound_to_app && self.music_queue.current().is_some() {
            px(98.)
        } else {
            px(24.)
        };
        let min_x = main_bounds.origin.x + px(16.);
        let min_y = main_bounds.origin.y + px(48.);
        let origin_x = (main_bounds.origin.x + main_bounds.size.width - pip_w - px(24.)).max(min_x);
        let origin_y = (main_bounds.origin.y + main_bounds.size.height - pip_h - bottom_inset).max(min_y);
        let pip_bounds = Bounds::new(point(origin_x, origin_y), size(pip_w, pip_h));
        let main_window = window.window_handle();
        let parent_weak = cx.entity().downgrade();

        let pip_options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(pip_bounds)),
            titlebar: None,
            focus: false,
            show: true,
            kind: if bound_to_app { WindowKind::Normal } else { WindowKind::Floating },
            is_movable: true,
            app_owns_titlebar_drag: true,
            is_resizable: !bound_to_app,
            is_minimizable: false,
            window_background: WindowBackgroundAppearance::Transparent,
            window_min_size: Some(size(px(288.), px(162.))),
            app_id: Some("com.peartube.app.pip".into()),
            ..Default::default()
        };

        let mut created_view: Option<Entity<FloatingPipPlayer>> = None;
        if let Ok(pip_win) = cx.open_window(pip_options, |pip_window, cx| {
            let pip_view = cx.new(|cx| {
                FloatingPipPlayer::new(
                    entry,
                    pos_ms,
                    episodes,
                    formats,
                    external_ctx,
                    queue_snapshot,
                    bound_to_app,
                    parent_weak,
                    main_window,
                    pip_window,
                    cx,
                )
            });
            created_view = Some(pip_view.clone());
            cx.new(|cx| gpui_kit::base::Root::new(pip_view, pip_window, cx).bg(transparent_black()))
        }) && let Some(view) = created_view
        {
            self.floating_pip = Some(FloatingPipHandle { window: pip_win, view });
            if bound_to_app {
                // Attach the floating PiP window as an AppKit child of the main PearTube window
                // at NSNormalWindowLevel so minimizing/hiding/moving PearTube moves/minimizes the PiP
                // with it and disables system-wide floating PiP.
                cx.spawn(async move |_, cx| {
                    cx.background_executor().timer(Duration::from_millis(25)).await;
                    let _ = cx.update(|_| keychain::bind_pip_window_to_app());
                })
                .detach();
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn reopen_pip_with_bind_mode(
        &mut self,
        entry: Entry,
        pos_ms: u64,
        episodes: Vec<Entry>,
        formats: Vec<Entry>,
        external_ctx: Option<ExternalPlayContext>,
        bound_to_app: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.settings.pip_bound_to_app = bound_to_app;
        let _ = self.settings.save_for_vault(self.vault.configured);
        self.close_minimized_video(window, cx);
        self.open_floating_pip_with(entry, pos_ms, episodes, formats, external_ctx, bound_to_app, window, cx);
        cx.notify();
    }

    pub fn unbind_mini_to_floating(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.settings.pip_bound_to_app = false;
        let _ = self.settings.save_for_vault(self.vault.configured);
        let Some(mini) = self.minimized_video.take() else {
            cx.notify();
            return;
        };
        // Pop the existing live PlayScreen out to a floating macOS system PiP window with zero reload!
        self.player_events = None;
        self.player_observer = None;
        keychain::set_video_view_in_app_mini(false, 0.0, false);
        window.set_background_appearance(WindowBackgroundAppearance::Opaque);
        self.open_floating_pip_from_existing(mini, false, false, window, cx);
        cx.notify();
    }

    pub fn toggle_pip_bound_to_app(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let next = !self.settings.pip_bound_to_app;
        self.settings.pip_bound_to_app = next;
        let _ = self.settings.save_for_vault(self.vault.configured);
        if let Some(handle) = &self.floating_pip {
            handle.view.update(cx, |v, cx| v.set_bound_to_app_live(next, cx));
            cx.notify();
            return;
        }
        if !next && self.minimized_video.is_some() {
            self.unbind_mini_to_floating(window, cx);
            return;
        }
        cx.notify();
    }

    pub fn restore_minimized_video(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(mini) = self.minimized_video.take() else {
            return;
        };
        keychain::set_video_view_in_app_mini(false, 0.0, false);
        window.set_background_appearance(WindowBackgroundAppearance::Transparent);
        mini.update(cx, |p, cx| p.set_minimized(false, cx));
        self.screen = Screen::Play(mini);
        self.hood_open = false;
        self.menu_drawer_open = false;
        self.cmdk_open = false;
        cx.notify();
    }

    pub fn close_minimized_video(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(mini) = self.minimized_video.take() {
            keychain::set_video_view_in_app_mini(false, 0.0, false);
            let (id, key, pos, dur) = mini.read(cx).progress_snapshot();
            if dur > 0 {
                self.record_watch_progress(id, key, pos, dur, true, cx);
            }
            drop(mini);
            if !matches!(self.screen, Screen::Play(_)) {
                self.player_events = None;
                self.player_observer = None;
                window.set_background_appearance(WindowBackgroundAppearance::Opaque);
                self.notify_pip_closed(cx);
            }
        }
    }

    fn render_video_mini_player(&self, mini: &Entity<PlayScreen>, cx: &mut Context<Self>) -> impl IntoElement {
        let st = mini.read(cx);
        let entry = st.entry().clone();
        let playing = st.is_playing();
        let buffering = st.is_buffering();
        let pos = st.position();
        let dur = st.duration();
        let ratio = dur
            .filter(|d| !d.is_zero())
            .map(|d| (pos.as_secs_f32() / d.as_secs_f32()).clamp(0.0, 1.0))
            .unwrap_or(0.0);
        let time_txt = match dur {
            Some(d) => format!("{} / {}", clock(pos), clock(d)),
            None => clock(pos),
        };
        let title = if !entry.base_title.is_empty() {
            entry.base_title.clone()
        } else {
            entry.title.clone()
        };
        let ep_badge = entry.season.map(|_| label(&entry));
        let modal_covering = matches!(self.screen, Screen::Settings(_))
            || self.cast_modal.is_some()
            || self.add_modal.is_some()
            || self.sources_picker.is_some()
            || self.cmdk_open
            || self.menu_drawer_open;
        let placer = mini.downgrade();
        let mini_for_play = mini.clone();
        let mini_for_back = mini.clone();
        let mini_for_fwd = mini.clone();

        v_flex()
            .id("video-mini-player")
            .occlude()
            .w(px(368.))
            .rounded(px(16.))
            .overflow_hidden()
            .bg(rgb(crate::theme::CARD_ELEVATED))
            .border_1()
            .border_color(crate::theme::float_edge())
            .shadow_2xl()
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                    cx.stop_propagation();
                    this.begin_mini_player_drag(ev.position, window, cx);
                }),
            )
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, ev: &MouseUpEvent, window, cx| {
                    this.finish_music_dock_drag(ev.position, window, cx);
                }),
            )
            // Top 36px draggable glass header bar
            .child(
                h_flex()
                    .id("mini-video-header")
                    .w_full()
                    .h(px(36.))
                    .px_3()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .border_b_1()
                    .border_color(crate::theme::divider())
                    .cursor_grab()
                    .child(
                        h_flex()
                            .flex_1()
                            .min_w_0()
                            .items_center()
                            .gap_1p5()
                            .child(
                                div()
                                    .size(px(6.))
                                    .flex_none()
                                    .rounded(px(99.))
                                    .bg(if buffering {
                                        rgb(0xffd27d)
                                    } else if playing {
                                        rgb(ACCENT)
                                    } else {
                                        rgb(DIM)
                                    }),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(PEARL))
                                    .truncate()
                                    .child(title),
                            )
                            .when_some(ep_badge, |row, tag| {
                                row.child(
                                    div()
                                        .flex_none()
                                        .px_1p5()
                                        .py_0p5()
                                        .rounded(px(5.))
                                        .bg(hsla(256. / 360., 0.85, 0.72, 0.16))
                                        .text_xs()
                                        .text_color(rgb(BRAND_HOVER))
                                        .child(tag),
                                )
                            }),
                    )
                    .child(
                        h_flex()
                            .flex_none()
                            .items_center()
                            .gap_0p5()
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(
                                Button::new("mini-unbind")
                                    .ghost()
                                    .xsmall()
                                    .icon(Icon::new(Lucide::LockOpen).with_size(px(12.)))
                                    .tooltip("Pop out to System PiP")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.unbind_mini_to_floating(window, cx);
                                    })),
                            )
                            .child(
                                Button::new("mini-expand")
                                    .ghost()
                                    .xsmall()
                                    .icon(Icon::new(Lucide::Maximize2).with_size(px(12.)))
                                    .tooltip("Expand to full player")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.restore_minimized_video(window, cx);
                                    })),
                            )
                            .child(
                                Button::new("mini-close")
                                    .ghost()
                                    .xsmall()
                                    .icon(IconName::Close)
                                    .tooltip("Close video")
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        cx.stop_propagation();
                                        this.close_minimized_video(window, cx);
                                        this.reset_video_queue_state();
                                    })),
                            ),
                    ),
            )
            // Middle 368x207 16:9 live hardware video surface (placed directly inside main window)
            .child(
                div()
                    .id("mini-video-viewport")
                    .relative()
                    .w(px(368.))
                    .h(px(207.))
                    .bg(rgb(0x05060a))
                    .child(
                        canvas(
                            move |bounds, window, cx| {
                                keychain::set_video_view_in_app_mini(true, 0.0, modal_covering);
                                let _ = placer.update(cx, |p, _| p.place_mini(bounds, window));
                            },
                            |_, _, _, _| {},
                        )
                        .absolute()
                        .size_full(),
                    ),
            )
            // 2px hairline progress track
            .child(
                div()
                    .w_full()
                    .h(px(2.))
                    .bg(hsla(0., 0., 1., 0.10))
                    .overflow_hidden()
                    .child(div().h_full().w(relative(ratio)).bg(rgb(BRAND))),
            )
            // Bottom 38px glass playback bar
            .child(
                h_flex()
                    .w_full()
                    .h(px(38.))
                    .px_3()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .child(
                                Button::new("mini-skip-back")
                                    .ghost()
                                    .xsmall()
                                    .icon(Icon::new(Lucide::RotateCcw).with_size(px(13.)))
                                    .tooltip("Back 10s")
                                    .on_click(move |_, _, cx| {
                                        cx.stop_propagation();
                                        mini_for_back.update(cx, |p, cx| p.skip_mini(false, cx));
                                    }),
                            )
                            .child(
                                Button::new("mini-toggle-play")
                                    .primary()
                                    .xsmall()
                                    .icon(Icon::new(if playing { Lucide::Pause } else { Lucide::Play }).with_size(px(13.)))
                                    .on_click(move |_, _, cx| {
                                        cx.stop_propagation();
                                        mini_for_play.update(cx, |p, cx| p.toggle_play_mini(cx));
                                    }),
                            )
                            .child(
                                Button::new("mini-skip-fwd")
                                    .ghost()
                                    .xsmall()
                                    .icon(Icon::new(IconName::RotateCw).with_size(px(13.)))
                                    .tooltip("Forward 10s")
                                    .on_click(move |_, _, cx| {
                                        cx.stop_propagation();
                                        mini_for_fwd.update(cx, |p, cx| p.skip_mini(true, cx));
                                    }),
                            )
                            .when(self.has_next_in_video_queue(), |row| {
                                row.child(
                                    Button::new("mini-queue-next")
                                        .ghost()
                                        .xsmall()
                                        .icon(Icon::new(Lucide::SkipForward).with_size(px(13.)))
                                        .tooltip("Next in queue")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            cx.stop_propagation();
                                            this.play_next_in_queue(window, cx);
                                        })),
                                )
                            }),
                    )
                    .child(div().text_xs().text_color(rgb(DIM)).child(time_txt)),
            )
    }

    pub fn restore_from_floating_pip(
        &mut self,
        entry: Entry,
        start_pos_ms: u64,
        launch: ExternalPlayLaunch,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        self.play_with_external_formats(entry, start_pos_ms, launch, window, cx);
    }

    pub fn notify_pip_closed(&mut self, cx: &mut Context<Self>) {
        cx.background_executor()
            .spawn(async move {
                if let Ok(w) = worker() {
                    let _ = w.set_player_active(false).await;
                }
            })
            .detach();
        cx.notify();
    }

    pub fn close_floating_pip(&mut self, cx: &mut Context<Self>) {
        if let Some(handle) = self.floating_pip.take() {
            let (id, key, pos, dur) = handle.view.read(cx).progress_snapshot(cx);
            if dur > 0 {
                self.record_watch_progress(id, key, pos, dur, true, cx);
            }
            keychain::unbind_pip_windows();
            let _ = handle.window.update(cx, |_, pip_window, _| pip_window.remove_window());
            self.notify_pip_closed(cx);
        }
    }

    fn close_player(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.cast_modal = None;
        self.close_floating_pip(cx);
        self.close_minimized_video(window, cx);
        self.reset_video_queue_state();
        window.set_background_appearance(WindowBackgroundAppearance::Opaque);
        self.player_events = None;
        self.player_observer = None;
        cx.background_executor()
            .spawn(async move {
                if let Ok(w) = worker() {
                    let _ = w.set_player_active(false).await;
                }
            })
            .detach();
        self.show_list(cx);
        // Reclaim large decoder/ring-buffer malloc pages once the dropped PlayScreen finishes freeing.
        let reclaim_delay = cx.background_executor().timer(Duration::from_millis(300));
        cx.background_executor()
            .spawn(async move {
                reclaim_delay.await;
                peartube::worker::release_unused_memory();
            })
            .detach();
        cx.spawn(async move |this, cx| refresh(&this, cx).await).detach();
    }

    pub fn download_entry(&mut self, entry: Entry, label_override: Option<String>, cx: &mut Context<Self>) {
        if self.downloads.contains_key(&entry.key) {
            return;
        }
        let Some(source) = download_source(&entry) else {
            self.fail("This file has no local stream URL yet.".into(), cx);
            return;
        };
        let downloaded = Arc::new(AtomicU64::new(0));
        let cancel = Arc::new(AtomicBool::new(false));
        self.downloads.insert(
            entry.key.clone(),
            ActiveDownload {
                downloaded: Arc::clone(&downloaded),
                total: entry.size,
                cancel: Arc::clone(&cancel),
            },
        );
        let title = label_override.unwrap_or_else(|| entry.title.clone());
        self.show_notice(format!("Downloading “{title}” to Downloads…").into(), cx);

        let dl_key = entry.key.clone();
        let (done_tx, mut done_rx) = futures_channel::mpsc::unbounded::<Result<PathBuf, String>>();

        std::thread::spawn(move || {
            let res = match source {
                DownloadSource::P2p => peartube::media_source::download_p2p_entry(&entry, &downloaded, &cancel),
                DownloadSource::Http(url) => stream_entry_to_downloads(&url, &title, entry.size, &downloaded, &cancel),
            };
            let _ = done_tx.unbounded_send(res);
        });

        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker() {
                let _ = w.warm(&dl_key).await;
            }
            loop {
                match done_rx.try_recv() {
                    Ok(outcome) => {
                        let _ = this.update(cx, |this, cx| {
                            this.downloads.remove(&dl_key);
                            match outcome {
                                Ok(path) => {
                                    let file_name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
                                    this.show_download_notice(
                                        format!("Saved {file_name} to Downloads").into(),
                                        Some(path),
                                        cx,
                                    );
                                }
                                Err(err) if err == "cancelled" => {
                                    this.clear_notice(cx);
                                }
                                Err(err) => {
                                    this.clear_notice(cx);
                                    this.fail(format!("Download failed: {err}"), cx);
                                }
                            }
                            cx.notify();
                        });
                        break;
                    }
                    Err(_) => {
                        let still_active = this
                            .update(cx, |this, cx| {
                                cx.notify();
                                this.downloads.contains_key(&dl_key)
                            })
                            .unwrap_or(false);
                        if !still_active {
                            break;
                        }
                        cx.background_executor().timer(Duration::from_millis(250)).await;
                    }
                }
            }
        })
        .detach();
    }

    pub fn cancel_download(&mut self, key: &str, cx: &mut Context<Self>) {
        if let Some(active) = self.downloads.remove(key) {
            active.cancel.store(true, Ordering::SeqCst);
            self.clear_notice(cx);
        }
    }
}

impl Drop for PearTube {
    fn drop(&mut self) {
        if let Some(mut mig) = self.pending_local_migration.take() {
            keychain::zeroize_string(&mut mig.master_seed);
            keychain::zeroize_string(&mut mig.mnemonic);
        }
        if let Some(mut draft) = self.onboarding_phrase.take() {
            keychain::zeroize_string(&mut draft.mnemonic);
        }
        if self.vault.configured {
            peartube::worker::lock_vault_if_running();
        }
    }
}

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn local_device_name() -> String {
    if let Ok(out) = std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        && out.status.success()
    {
        let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !s.is_empty() {
            return s;
        }
    }
    std::env::var("HOSTNAME")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "PearTube Mac".to_string())
}

async fn follow(this: WeakEntity<PearTube>, mut window_shown: UnboundedReceiver<()>, cx: &mut AsyncApp) {
    let w = match worker() {
        Ok(w) => w,
        Err(err) => {
            let _ = this.update(cx, |this, cx| this.fail(err, cx));
            return;
        }
    };
    let mut events = w.subscribe();
    let _ = this.update(cx, |this, cx| {
        if this.settings.is_onboarded() {
            this.start(this.settings.clone(), cx);
        }
    });
    let mut pace = RefreshPace::default();
    loop {
        let Ok((usage, revision)) = this.read_with(cx, |this, _| (this.usage(), this.library_revision)) else {
            return;
        };
        let due = pace.due_in(Instant::now(), usage.watched);
        if due == Some(Duration::ZERO) {
            refresh(&this, cx).await;
            let changed = this.read_with(cx, |this, _| this.library_revision != revision).unwrap_or(false);
            pace.reloaded(Instant::now(), changed);
            continue;
        }
        let executor = cx.background_executor().clone();
        let reload_due = std::pin::pin!(async move {
            match due {
                Some(wait) => executor.timer(wait).await,
                None => std::future::pending().await,
            }
        });
        let mut event = match select(events.next(), select(window_shown.next(), reload_due)).await {
            Either::Left((Some(event), _)) => event,
            Either::Left((None, _)) | Either::Right((Either::Left((None, _)), _)) => return,
            Either::Right((Either::Left((Some(()), _)), _)) => {
                pace.hurry();
                continue;
            }
            Either::Right((Either::Right(_), _)) => continue,
        };
        let mut needs_refresh = false;
        let mut needs_account_sync = false;
        let mut saw_fatal = false;
        cx.background_executor().timer(Duration::from_millis(180)).await;
        loop {
            match event {
                Event::Update => needs_refresh = true,
                Event::Sources(list) => {
                    needs_refresh = true;
                    pace.hurry();
                    let _ = this.update(cx, |this, _| {
                        if !this.switching {
                            sync_sources_from_daemon(&mut this.settings, list, this.vault.configured)
                        }
                    });
                }
                Event::Cast(st) => {
                    let _ = this.update(cx, |this, cx| {
                        this.cast = st;
                        cx.notify();
                    });
                }
                Event::Vault(st) => {
                    pace.hurry();
                    let _ = this.update(cx, |this, cx| {
                        let now_locked = st.configured && st.locked;
                        this.vault_epoch = this.vault_epoch.wrapping_add(1);
                        this.set_vault(st);
                        if now_locked {
                            this.clear_personal_memory_on_lock(cx);
                        }
                        cx.notify();
                    });
                }
                Event::Account => {
                    pace.hurry();
                    needs_account_sync = true;
                }
                Event::Pair(st) => {
                    pace.hurry();
                    let _ = this.update(cx, |this, cx| {
                        let active = st.active;
                        this.pair_status = st;
                        if active {
                            this.ensure_pair_ttl_ticker(cx);
                        } else {
                            this.pair_ttl_tick = None;
                        }
                        cx.notify();
                    });
                }
                Event::ReceiverCommand(_) => {}
                Event::Fatal(msg) => {
                    saw_fatal = true;
                    let _ = this.update(cx, |this, cx| this.fail(msg, cx));
                }
                Event::Exited => {
                    if !saw_fatal {
                        let _ = this.update(cx, |this, cx| this.fail("The P2P worker stopped".into(), cx));
                    }
                    return;
                }
            }
            match events.try_recv() {
                Ok(next) => event = next,
                Err(_) => break,
            }
        }
        if needs_account_sync {
            let _ = this.update(cx, |this, cx| this.sync_from_account(cx));
        }
        if needs_refresh {
            let Ok(usage) = this.read_with(cx, |this, _| this.usage()) else {
                return;
            };
            let reads = pace.on_update(Instant::now(), usage);
            if reads.search {
                let _ = this.update(cx, |this, cx| this.fetch_global(cx));
            }
            if reads.player {
                refresh(&this, cx).await;
            }
            // Peers and rates stay live between two paced reloads.
            if reads.status
                && let Ok(status) = w.status().await
            {
                let _ = this.update(cx, |this, cx| this.apply_status(status, cx));
            }
        }
    }
}

/// Takes metadata channels out of the engine, which also keeps them in its own settings.
async fn drop_meta_sources(sources: Vec<String>) {
    let _ = run_blocking(move || {
        for key in sources.iter().filter_map(|raw| normalize_meta_key(raw)) {
            let _ = ApiClient::local_ipc("").remove_meta_source(&key);
        }
    })
    .await;
}

/// Writes plain records to the account. One that the account refuses stays in its plain file for the next sync.
async fn seal_records(this: &WeakEntity<PearTube>, records: HashMap<String, Value>, left: u64, cx: &mut AsyncApp) {
    let Ok(w) = worker() else { return };
    let mut refused = 0;
    for (key, value) in records {
        let Ok((stop, newer, _writing)) = this.read_with(cx, |this, _| {
            // Playback in this run writes its own, newer record.
            let newer = key
                .strip_prefix("watch:")
                .and_then(|entry_key| this.watch_history.get(entry_key))
                .is_some_and(|progress| Some(progress.updated_at) > value["updatedAt"].as_u64());
            (this.vault.locked || this.accounts_left != left, newer, this.account_writes.background())
        }) else {
            return;
        };
        if stop {
            return;
        }
        if newer {
            continue;
        }
        if w.account_put(&key, value).await.is_ok() {
            let _ = this.update(cx, |this, _| this.sealed_keys.insert(key));
            continue;
        }
        refused += 1;
        if refused == 5 {
            break;
        }
    }
    if refused > 0 {
        eprintln!("peartube: the account refused {refused} records, so they stay in their plain files");
    }
}

fn e_same_id(a: &Entry, b: &Entry) -> bool {
    a.id == b.id
}

fn sync_sources_from_daemon(settings: &mut Settings, list: Vec<SourceSpec>, vaulted: bool) {
    settings.sources = list;
    let _ = settings.save_for_vault(vaulted);
}

async fn follow_urls(this: WeakEntity<PearTube>, mut rx: UnboundedReceiver<String>, cx: &mut AsyncApp) {
    while let Some(url) = rx.next().await {
        let _ = this.update(cx, |this, cx| this.open_uri_or_key(url, cx));
    }
}

/// The Pear OTA updater, in builds that have one (peartube::update): what it does goes to
/// `<data>/pear-runtime/update.log`.
async fn follow_updates(_this: WeakEntity<PearTube>, cx: &mut AsyncApp) {
    let data_dir = DATA_DIR.as_path();
    let store_dir = STORE_DIR.as_path();
    let status = cx.background_executor().spawn(async move { update::start(data_dir, store_dir) }).await;
    let mut events = match status {
        Ok(update::Status::Off) => return,
        Ok(update::Status::Running { events }) => events,
        Ok(update::Status::MoveToApplications) => {
            log_update(
                data_dir,
                "no updates: this user cannot replace the app in its folder (a disk image, another volume \
                 than the app's data, or a folder only an administrator can write)",
            );
            return;
        }
        Err(err) => {
            // The error's kind only: its text may hold paths.
            log_update(data_dir, &format!("the updater did not start: {:?}", err.kind()));
            return;
        }
    };
    while let Some(event) = events.next().await {
        if !matches!(event, update::Event::UpdatingProgress { .. }) {
            log_update(data_dir, &event.log_line());
        }
    }
}

fn log_update(data_dir: &Path, line: &str) {
    if let Err(err) = update::log(data_dir, line) {
        eprintln!("peartube: update.log: {:?}; {line}", err.kind());
    }
}

async fn poll_network_status(
    this: WeakEntity<PearTube>,
    mut wake_rx: UnboundedReceiver<()>,
    cx: &mut AsyncApp,
) {
    let mut tick_count: u64 = 0;
    loop {
        let (alive, on_net_room, animating, has_live_activity, has_status) = this
            .read_with(cx, |this, _| {
                let on_net_room = matches!(this.screen, Screen::List)
                    && this.detail.is_none()
                    && matches!(this.room, Room::Network(_));
                let on_net_canvas = on_net_room
                    && matches!(this.room, Room::Network(NetworkTab::Globe | NetworkTab::Swarm));
                let has_live_activity = this.active_job_count() > 0
                    || this.chromecast_status.active
                    || this.cast_modal.is_some();
                (true, on_net_room, on_net_canvas, has_live_activity, this.status.is_some())
            })
            .unwrap_or((false, false, false, false, false));
        if !alive {
            break;
        }
        let occluded = peartube::keychain::is_main_window_occluded();
        let animate_now = animating && !occluded;
        // Pure push-only at idle: zero timers and zero HTTP/FFI polls until the user enters
        // Network, starts a transfer/cast, or the engine pushes an event.
        if !animate_now && !on_net_room && !has_live_activity && has_status {
            if wake_rx.next().await.is_none() {
                break;
            }
            while wake_rx.try_recv().is_ok() {}
            continue;
        }
        let step_ms = if animate_now {
            120
        } else {
            2_000
        };
        cx.background_executor().timer(Duration::from_millis(step_ms)).await;
        if animate_now {
            tick_count = tick_count.wrapping_add(1);
            let _ = this.update(cx, |this, cx| {
                this.net_phase += 0.12;
                cx.notify();
            });
            // Poll real worker status roughly every ~2 seconds while animating.
            if !tick_count.is_multiple_of(16) {
                continue;
            }
        }
        let should_poll = this
            .read_with(cx, |this, _| {
                this.settings.is_onboarded() && !matches!(this.screen, Screen::Play(_))
            })
            .unwrap_or(false);
        if !should_poll {
            continue;
        }
        if let Ok(w) = worker()
            && let Ok(st) = w.status().await
        {
            let _ = this.update(cx, |this, cx| this.apply_status(st, cx));
        }
        let cc_client = this
            .read_with(cx, |this, _| {
                if this.chromecast_status.active || this.cast_modal.is_some() {
                    this.api_client()
                } else {
                    None
                }
            })
            .unwrap_or(None);
        if let Some(client) = cc_client
            && let Ok(Ok(cc_st)) = run_blocking(move || client.chromecast_status()).await
        {
            let _ = this.update(cx, |this, cx| {
                if this.chromecast_status != cc_st {
                    this.chromecast_status = cc_st;
                    cx.notify();
                }
            });
        }
    }
}

async fn refresh(this: &WeakEntity<PearTube>, cx: &mut AsyncApp) {
    let Ok(w) = worker() else { return };
    let (onboarded, playing, left) = this
        .read_with(cx, |this, _| {
            (this.settings.is_onboarded(), matches!(this.screen, Screen::Play(_)), this.accounts_left)
        })
        .unwrap_or((false, false, 0));
    if !onboarded {
        return;
    }
    if playing {
        let st = w.status().await;
        let _ = this.update(cx, |this, cx| {
            if this.accounts_left != left || this.switching {
                return;
            }
            let prev_err = this.error.clone();
            match st {
                Ok(status) => {
                    if this.error.as_deref().is_some_and(|e| e.eq_ignore_ascii_case("Not started")) {
                        this.error = None;
                    }
                    this.record_status_sample(status);
                this.refresh_jobs(cx);
                }
                Err(err) if err.eq_ignore_ascii_case("Not started") => {}
                Err(err) => this.fail(err, cx),
            }
            if this.error != prev_err {
                cx.notify();
            }
        });
        return;
    }
    let vault_epoch_before = this.read_with(cx, |this, _| this.vault_epoch).unwrap_or(0);
    let result = futures_util::join!(
        w.status(),
        w.search(None),
        w.identity(false),
        w.vault_status(),
        w.account_sync_status(),
        w.pair_status()
    );
    let mut count_changed = false;
    let _ = this.update(cx, |this, cx| {
        if this.accounts_left != left || this.switching {
            return;
        }
        if let Ok(ident) = result.2 {
            this.identity = Some(ident);
        }
        if let Ok(vs) = result.3
            && this.vault_epoch == vault_epoch_before
        {
            this.set_vault(vs);
        }
        if let Ok(acc) = result.4
            && this.account_reported(acc, left, cx)
        {
            return;
        }
        if let Ok(ps) = result.5 {
            let active = ps.active;
            this.pair_status = ps;
            if active {
                this.ensure_pair_ttl_ticker(cx);
            }
        }
        match (result.0, result.1) {
            (Ok(status), Ok(entries)) => {
                if this.error.as_deref().is_some_and(|e| e.eq_ignore_ascii_case("Not started")) {
                    this.error = None;
                }
                this.record_status_sample(status);
                this.refresh_jobs(cx);
                if this.vault.configured && this.vault.locked {
                    this.clear_personal_memory_on_lock(cx);
                } else {
                    count_changed = this.entries.len() != entries.len();
                    // The catalog is a pure function of the entries, and every other writer
                    // clears both together: an unchanged reply keeps the catalog it built.
                    if this.entries != entries {
                        this.catalog = build_catalog(&entries);
                        this.entries = entries;
                        this.library_revision += 1;
                    }
                    let api_base = this.status.as_ref().and_then(|s| s.api_url.as_deref());
                    if this.music_queue.refresh_entries(&this.entries, api_base)
                        && !this.vault.configured
                    {
                        this.music_queue.save();
                    }
                    if !this.music_is_playing()
                        && this.music_queue.apply_pending_remote_music_state(&this.entries)
                    {
                        if this.music_audio.is_open() {
                            this.music_audio.close();
                            this.music_state = PlayerState::default();
                            this.music_seek = None;
                            this.music_tick = None;
                        }
                        if !this.vault.configured {
                            this.music_queue.save();
                        }
                    }
                    this.prefetch_catalog_posters(cx);
                    this.prefetch_album_covers(cx);
                    this.ensure_home_cinema_shelves(cx);
                    if let Some(hero_imdb) = this
                        .unfinished_videos()
                        .first()
                        .and_then(|r| {
                            this.catalog
                                .movies
                                .iter()
                                .chain(this.catalog.series.iter())
                                .find(|t| t.items.iter().any(|i| i.entry.key == r.entry.key || i.entry.id == r.entry.id))
                                .and_then(|t| t.imdb.clone())
                        })
                        .or_else(|| {
                            this.catalog
                                .movies
                                .iter()
                                .chain(this.catalog.series.iter())
                                .find_map(|t| t.imdb.clone())
                        })
                    {
                        this.prefetch_hero_art(hero_imdb, None, cx);
                    }
                }
            }
            (Err(err), _) | (_, Err(err)) => {
                if !err.eq_ignore_ascii_case("Not started") {
                    this.fail(err, cx);
                }
            }
        }
        cx.notify();
    });
    if count_changed {
        std::thread::spawn(peartube::worker::release_unused_memory);
    }
}

fn sanitize_download_stem(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|') || c.is_control() {
                ' '
            } else {
                c
            }
        })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        "PearTube Media".into()
    } else {
        collapsed.chars().take(160).collect()
    }
}

fn unique_download_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let lower = stem.to_ascii_lowercase();
    let known = [".mkv", ".mp4", ".webm", ".mov", ".avi", ".m4v", ".ts", ".ogv", ".ogg", ".flac", ".mp3"];
    let (base, suffix) = known
        .iter()
        .find(|e| lower.ends_with(*e))
        .map(|e| (&stem[..stem.len() - e.len()], *e))
        .unwrap_or((stem, ext));
    let first = dir.join(format!("{base}{suffix}"));
    if !first.exists() && !dir.join(format!("{base}{suffix}.part")).exists() {
        return first;
    }
    for n in 2..1000 {
        let candidate = dir.join(format!("{base} ({n}){suffix}"));
        if !candidate.exists() && !dir.join(format!("{base} ({n}){suffix}.part")).exists() {
            return candidate;
        }
    }
    dir.join(format!("{base}-{}{suffix}", std::process::id()))
}

fn stream_entry_to_downloads(
    download_url: &str,
    title: &str,
    expected_size: u64,
    downloaded: &AtomicU64,
    cancel: &AtomicBool,
) -> Result<PathBuf, String> {
    let rest = download_url
        .strip_prefix("http://")
        .ok_or_else(|| "Unsupported stream URL scheme".to_string())?;
    let (authority, path_q) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let mut sock = TcpStream::connect(authority).map_err(|e| format!("Connect {authority}: {e}"))?;
    sock.set_read_timeout(Some(Duration::from_secs(45))).ok();
    let req = format!("GET {path_q} HTTP/1.1\r\nHost: {authority}\r\nConnection: close\r\n\r\n");
    sock.write_all(req.as_bytes()).map_err(|e| format!("Send request: {e}"))?;

    let mut hdr = Vec::with_capacity(1024);
    let mut byte = [0u8; 1];
    while !hdr.ends_with(b"\r\n\r\n") {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".into());
        }
        let n = sock.read(&mut byte).map_err(|e| format!("Read headers: {e}"))?;
        if n == 0 {
            return Err("Stream closed before HTTP headers completed".into());
        }
        hdr.push(byte[0]);
        if hdr.len() > 32 * 1024 {
            return Err("HTTP response headers too large".into());
        }
    }
    let header_str = String::from_utf8_lossy(&hdr);
    let status_line = header_str.lines().next().unwrap_or("");
    if !status_line.contains(" 200 ") && !status_line.contains(" 206 ") {
        return Err(format!("Stream server answered {status_line}"));
    }

    let ext = header_str
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(k, _)| k.trim().eq_ignore_ascii_case("content-disposition"))
        .and_then(|(_, v)| v.split("filename=\"").nth(1)?.split('"').next().map(str::to_string))
        .and_then(|name| name.rfind('.').map(|i| name[i..].to_string()))
        .unwrap_or_else(|| ".mkv".into());

    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .ok_or_else(|| "HOME directory unavailable".to_string())?;
    let downloads_dir = home.join("Downloads");
    std::fs::create_dir_all(&downloads_dir).map_err(|e| format!("Create Downloads folder: {e}"))?;
    let stem = sanitize_download_stem(title);
    let ext = if stem.to_ascii_lowercase().ends_with(&ext.to_ascii_lowercase()) {
        String::new()
    } else {
        ext
    };
    let final_path = unique_download_path(&downloads_dir, &stem, &ext);
    let part_path = downloads_dir.join(format!(
        "{}.part",
        final_path.file_name().and_then(|s| s.to_str()).unwrap_or("media.mkv")
    ));

    let mut chunk = vec![0u8; 256 * 1024];
    let write_res = (|| -> Result<u64, String> {
        let file = std::fs::File::create(&part_path).map_err(|e| format!("Create {}: {e}", part_path.display()))?;
        let mut out = BufWriter::with_capacity(512 * 1024, file);
        let mut total_written = 0u64;
        loop {
            if cancel.load(Ordering::SeqCst) {
                return Err("cancelled".into());
            }
            let n = sock.read(&mut chunk).map_err(|e| format!("Stream read: {e}"))?;
            if n == 0 {
                break;
            }
            out.write_all(&chunk[..n]).map_err(|e| format!("Write file: {e}"))?;
            total_written += n as u64;
            downloaded.store(total_written, Ordering::Relaxed);
        }
        out.flush().map_err(|e| format!("Flush file: {e}"))?;
        let inner = out.into_inner().map_err(|e| format!("Flush buffer: {e}"))?;
        let _ = inner.sync_data();
        Ok(total_written)
    })();

    match write_res {
        Ok(written) => {
            if expected_size > 0 && written != expected_size {
                let _ = std::fs::remove_file(&part_path);
                return Err(format!("Incomplete transfer ({written} of {expected_size} bytes)"));
            }
            std::fs::rename(&part_path, &final_path).map_err(|e| {
                let _ = std::fs::remove_file(&part_path);
                format!("Finalize download: {e}")
            })?;
            Ok(final_path)
        }
        Err(err) => {
            let _ = std::fs::remove_file(&part_path);
            Err(err)
        }
    }
}

fn collect_discover_thumbs(creators: &[DiscoverCreator], items: &[DiscoverItem]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut paths = Vec::new();
    // Queue creator avatars first so channel profile images appear in the very first chunk.
    for creator in creators {
        if creator.avatar.starts_with("/v1/") && seen.insert(creator.avatar.clone()) {
            paths.push(creator.avatar.clone());
        }
    }
    for item in items {
        if item.thumbnail.starts_with("/v1/") && seen.insert(item.thumbnail.clone()) {
            paths.push(item.thumbnail.clone());
        }
    }
    paths
}

pub(crate) const ART_MAX_POSTER_PX: u32 = 320;
pub(crate) const ART_MAX_COVER_PX: u32 = 280;
pub(crate) const ART_MAX_THUMB_PX: u32 = 360;
pub(crate) const ART_MAX_BACKDROP_PX: u32 = 1280;
pub(crate) const ART_MAX_LOGO_PX: u32 = 560;

pub(crate) fn render_image_bytes(img: &RenderImage) -> usize {
    let mut total = 0usize;
    for idx in 0..img.frame_count() {
        let sz = img.size(idx);
        let w = sz.width.0.max(0) as usize;
        let h = sz.height.0.max(0) as usize;
        total = total.saturating_add(w.saturating_mul(h).saturating_mul(4));
    }
    total
}

pub(crate) fn decode_art_image(
    bytes: Vec<u8>,
    max_px: u32,
    preserve_alpha: bool,
    svg_renderer: SvgRenderer,
) -> Option<Arc<RenderImage>> {
    let resized = peartube::keychain::downscale_image_bytes(bytes, max_px, preserve_alpha);
    let fmt = detect_image_format(&resized)?;
    Image::from_bytes(fmt, resized).to_image_data(svg_renderer).ok()
}

/// Fast `< 1 ms` SSD hit for already-downscaled artwork (0 B RAM cost while on disk).
pub(crate) fn read_cached_art_image_with_bytes(
    cache_key: &str,
    max_px: u32,
    preserve_alpha: bool,
    p2p_only: bool,
    svg_renderer: SvgRenderer,
) -> Option<(Arc<RenderImage>, Vec<u8>)> {
    if p2p_only {
        return None;
    }
    let cached = peartube::api::art_disk_cache_read(cache_key, max_px, preserve_alpha)?;
    let fmt = detect_image_format(&cached)?;
    let img = Image::from_bytes(fmt, cached.clone()).to_image_data(svg_renderer).ok()?;
    Some((img, cached))
}

pub(crate) fn read_cached_art_image(
    cache_key: &str,
    max_px: u32,
    preserve_alpha: bool,
    p2p_only: bool,
    svg_renderer: SvgRenderer,
) -> Option<Arc<RenderImage>> {
    read_cached_art_image_with_bytes(cache_key, max_px, preserve_alpha, p2p_only, svg_renderer)
        .map(|(img, _)| img)
}

/// Downscales artwork bytes via ImageIO, persists compact bytes to SSD cache, and decodes to `RenderImage`.
pub(crate) fn decode_and_cache_art_image_with_bytes(
    cache_key: &str,
    bytes: Vec<u8>,
    max_px: u32,
    preserve_alpha: bool,
    p2p_only: bool,
    svg_renderer: SvgRenderer,
) -> Option<(Arc<RenderImage>, Vec<u8>)> {
    let resized = peartube::keychain::downscale_image_bytes(bytes, max_px, preserve_alpha);
    let fmt = detect_image_format(&resized)?;
    if !p2p_only {
        peartube::api::art_disk_cache_write(cache_key, max_px, preserve_alpha, &resized);
    }
    let img = Image::from_bytes(fmt, resized.clone()).to_image_data(svg_renderer).ok()?;
    Some((img, resized))
}

pub(crate) fn decode_and_cache_art_image(
    cache_key: &str,
    bytes: Vec<u8>,
    max_px: u32,
    preserve_alpha: bool,
    p2p_only: bool,
    svg_renderer: SvgRenderer,
) -> Option<Arc<RenderImage>> {
    decode_and_cache_art_image_with_bytes(cache_key, bytes, max_px, preserve_alpha, p2p_only, svg_renderer)
        .map(|(img, _)| img)
}

pub(crate) fn detect_image_format(bytes: &[u8]) -> Option<ImageFormat> {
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

impl Render for PearTube {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.account_moving() {
            let screen = v_flex().size_full().bg(rgb(BG)).text_color(rgb(INK)).items_center().justify_center();
            return screen.child("Switching account…").into_any_element();
        }
        if self.vault.configured && self.vault.locked {
            self.close_floating_pip(cx);
            self.close_minimized_video(window, cx);
            return self.render_vault_lock_gate(cx).into_any_element();
        }
        if let Some(entry) = self.pending_watch.take() {
            self.activate_entry(entry, window, cx);
        }
        if let Some(url) = self.pending_add_url.take() {
            self.open_add_modal_with_url(url, window, cx);
        }
        if self.discover_clear_input {
            self.discover_clear_input = false;
            self.discover_follow_input
                .update(cx, |inp, cx| inp.set_value("", window, cx));
        }
        let is_video = matches!(self.screen, Screen::Play(_));
        let is_list = matches!(self.screen, Screen::List);
        let is_welcome = matches!(self.screen, Screen::Welcome);
        let is_settings = matches!(self.screen, Screen::Settings(_));
        let screen = match &self.screen {
            Screen::Welcome => self.render_welcome(cx).into_any_element(),
            Screen::List => self.render_list(window, cx).into_any_element(),
            Screen::Settings(form) => self.render_settings(form, cx).into_any_element(),
            Screen::Play(play) => play.clone().into_any_element(),
        };
        let cast_popup = self
            .cast_modal
            .as_ref()
            .map(|form| self.render_cast_popup(form, cx).into_any_element());
        let add_popup = self
            .add_modal
            .as_ref()
            .map(|form| self.render_add_modal(form, cx).into_any_element());
        let sources_popup = self
            .sources_picker
            .as_ref()
            .map(|picker| self.render_sources_picker_modal(picker, cx).into_any_element());
        let migration_popup = self
            .pending_local_migration
            .as_ref()
            .map(|mig| self.render_migration_modal(mig, cx).into_any_element());
        let global_pair_banner = if !is_settings && !is_video {
            self.pair_status
                .pending_request
                .as_ref()
                .map(|req| {
                    div()
                        .bg(rgb(BG))
                        .px_4()
                        .pt_3()
                        .child(render_pending_approval_card(req, self.pair_busy, "global-pair", cx))
                        .into_any_element()
                })
        } else {
            None
        };
        let video_mini_bar = if is_list {
            self.minimized_video
                .as_ref()
                .map(|mini| self.render_video_mini_player(mini, cx).into_any_element())
        } else {
            if let Some(mini) = &self.minimized_video {
                mini.update(cx, |p, _| p.hide_mini_frame());
            }
            None
        };
        let transparent_video = matches!(&self.screen, Screen::Play(play) if play.read(cx).has_picture());
        let transparent_root = transparent_video || video_mini_bar.is_some();
        let remote_bar = if !is_video && !is_welcome {
            self.render_cast_remote_bar(cx).map(IntoElement::into_any_element)
        } else {
            None
        };
        let music_dock = if !is_video && !is_welcome {
            self.render_music_dock(cx).map(IntoElement::into_any_element)
        } else {
            None
        };

        v_flex()
            .size_full()
            .text_color(rgb(INK))
            .when(!transparent_root, |this| this.bg(rgb(BG)))
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                if ev.keystroke.modifiers.platform && ev.keystroke.key.eq_ignore_ascii_case("k") {
                    if matches!(this.screen, Screen::List) {
                        this.cmdk_open = !this.cmdk_open;
                        if this.cmdk_open {
                            this.menu_drawer_open = false;
                            this.hood_open = false;
                            this.search.update(cx, |inp, cx| inp.focus(window, cx));
                        }
                        cx.notify();
                    }
                    return;
                }
                if ev.keystroke.key == "escape" {
                    if this.cmdk_open {
                        this.cmdk_open = false;
                        cx.notify();
                    } else if this.menu_drawer_open {
                        this.menu_drawer_open = false;
                        cx.notify();
                    } else if this.pending_local_migration.is_some() {
                        this.cancel_local_migration(cx);
                    } else if this.cast_modal.is_some() {
                        this.close_cast_modal(cx);
                    } else if this.add_modal.is_some() {
                        this.close_add_modal(cx);
                    } else if this.sources_picker.is_some() {
                        this.close_sources_picker(cx);
                    } else if matches!(this.screen, Screen::Welcome) {
                        match this.welcome_mode {
                            WelcomeMode::ShowRecoveryPhrase => this.cancel_new_channel_onboarding(cx),
                            WelcomeMode::LinkDevice => {
                                this.pair_busy = false;
                                this.pair_status.joining = None;
                                this.welcome_mode = WelcomeMode::Choice;
                                this.pair_error = None;
                                cx.notify();
                            }
                            WelcomeMode::RecoveryPhrase => {
                                this.pair_busy = false;
                                this.welcome_mode = WelcomeMode::LinkDevice;
                                this.pair_error = None;
                                cx.notify();
                            }
                            WelcomeMode::Choice => {}
                        }
                    } else if this.hood_open {
                        this.hood_open = false;
                        cx.notify();
                    } else if !this.discover_suggestions.is_empty() {
                        this.clear_creator_suggestions(cx);
                    } else if this.detail.is_some() {
                        this.close_detail(cx);
                    }
                }
            }))
            .when_some(global_pair_banner, |this, banner| this.child(banner))
            .when_some(self.error.clone(), |this, error| {
                this.child(
                    div().bg(rgb(BG)).px_4().pt(px(36.)).child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .px_4()
                            .py_2()
                            .rounded(px(12.))
                            .bg(rgb(0x2d1216))
                            .border_1()
                            .border_color(rgb(0x6b1d26))
                            .text_color(rgb(0xfca5a5))
                            .text_sm()
                            .child(div().flex_1().child(error))
                            .child(
                                Button::new("dismiss-error")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Close)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.clear_error(cx);
                                    })),
                            ),
                    ),
                )
            })
            .when_some(self.notice.clone(), |this, notice| {
                let saved = notice.saved_path.clone();
                this.child(
                    div().bg(rgb(BG)).px_4().pt(px(36.)).child(
                        div()
                            .flex()
                            .items_center()
                            .gap_3()
                            .px_4()
                            .py_2()
                            .rounded(px(12.))
                            .bg(rgb(0x132620))
                            .border_1()
                            .border_color(rgb(0x1f513f))
                            .text_color(rgb(0xa7f3d0))
                            .text_sm()
                            .child(div().flex_1().child(notice.message))
                            .when_some(saved, |row, path| {
                                row.child(
                                    Button::new("reveal-download")
                                        .ghost()
                                        .small()
                                        .label("Show in Finder")
                                        .on_click(move |_, _, _| {
                                            let _ = std::process::Command::new("open").arg("-R").arg(&path).spawn();
                                        }),
                                )
                            })
                            .child(
                                Button::new("dismiss-notice")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Close)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.clear_notice(cx);
                                    })),
                            ),
                    ),
                )
            })
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .when(!is_video, |d| d.bg(rgb(BG)))
                    .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, window, cx| {
                        if this.scrub_drag_active {
                            if ev.pressed_button != Some(MouseButton::Left) {
                                this.finish_music_scrub(cx);
                            } else {
                                this.update_music_scrub(f32::from(ev.position.x), ev.modifiers.shift, cx);
                            }
                            return;
                        }
                        if this.music_dock_drag_start.is_none() {
                            return;
                        }
                        if ev.pressed_button != Some(MouseButton::Left) {
                            this.finish_music_dock_drag(ev.position, window, cx);
                            return;
                        }
                        this.update_mini_player_drag(ev.position, window, cx);
                    }))
                    .on_mouse_up(
                        MouseButton::Left,
                        cx.listener(|this, ev: &MouseUpEvent, window, cx| {
                            if this.scrub_drag_active {
                                this.finish_music_scrub(cx);
                            }
                            this.finish_music_dock_drag(ev.position, window, cx);
                        }),
                    )
                    .child(screen)
                    // Full-viewport transparent pointer-capture backdrop while dragging a mini-player
                    // so child hover/click elements cannot steal 120Hz MouseMove/MouseUp events.
                    .when(self.music_dock_drag_start.is_some() && self.music_dock_dragged, |layer| {
                        layer.child(
                            div()
                                .id("mini-drag-capture")
                                .absolute()
                                .inset_0()
                                .cursor_grabbing()
                                .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, window, cx| {
                                    if ev.pressed_button != Some(MouseButton::Left) {
                                        this.finish_music_dock_drag(ev.position, window, cx);
                                    } else {
                                        this.update_mini_player_drag(ev.position, window, cx);
                                    }
                                }))
                                .on_mouse_up(
                                    MouseButton::Left,
                                    cx.listener(|this, ev: &MouseUpEvent, window, cx| {
                                        this.finish_music_dock_drag(ev.position, window, cx);
                                    }),
                                ),
                        )
                    })
                    .when_some(music_dock.or(video_mini_bar), |this, mini_card| {
                        let mut slot = div().absolute().occlude();
                        if let Some((x, y)) = self.mini_pos {
                            slot = slot.left(px(x)).top(px(y));
                        } else {
                            slot = match self.mini_corner {
                                MiniCorner::TopLeft => slot.left(px(76.)).top(px(58.)),
                                MiniCorner::TopRight => slot.right(px(24.)).top(px(68.)),
                                MiniCorner::BottomLeft => slot.left(px(76.)).bottom(px(20.)),
                                MiniCorner::BottomRight => slot.right(px(24.)).bottom(px(20.)),
                            };
                        }
                        this.child(slot.child(mini_card))
                    })
                    .when_some(add_popup, |this, popup| this.child(popup))
                    .when_some(sources_popup, |this, popup| this.child(popup))
                    .when_some(cast_popup, |this, popup| this.child(popup))
                    .when_some(migration_popup, |this, popup| this.child(popup)),
            )
            .when_some(remote_bar, |this, bar| this.child(bar))
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{
        AccountWatchHistoryPlan, Entry, PearTube, Place, VisitedShelf, WatchProgress, add_saved_history,
        apply_watch_plan, last_watched, load_visited_shelves, load_watch_history, normalize_loaded_watch_history,
        normalize_ts_ms, resume_ms, save_visited_shelves, save_watch_history, watch_progress_for,
    };
    use crate::external_api::ExternalCandidate;
    use crate::test_files::{TestDir, check_failed_loads};
    use peartube::worker::AccountWatchPut;

    const V050_WATCH: &[u8] = include_bytes!("../tests/fixtures/v0.5.0/watch-history.json");
    const V050_SHELVES: &[u8] = include_bytes!("../tests/fixtures/v0.5.0/visited-shelves.json");

    #[test]
    fn a_history_file_that_fails_to_load_is_kept() {
        check_failed_loads("watch-history.json", V050_WATCH, |dir| save_watch_history(dir, &load_watch_history(dir)));
    }

    #[test]
    fn a_clear_removes_what_the_engine_names_and_nothing_watched_since() {
        let dir = TestDir::with("watch-history.json", V050_WATCH);
        let mut watch = load_watch_history(&dir.0);
        let mut keys: Vec<String> = watch.keys().cloned().collect();
        keys.sort();
        let [clip, film] = &keys[..] else { panic!("two rows") };
        let sent: serde_json::Value = watch
            .iter()
            .map(|(key, p)| (key.clone(), serde_json::json!({ "updatedAt": p.updated_at })))
            .collect::<serde_json::Map<_, _>>()
            .into();
        // Watched again while the plan was made, and a new title. The clear came from a clock one day ahead.
        let now = 1_770_000_000_000;
        watch.get_mut(film).expect("film").updated_at = now;
        let new = WatchProgress { entry_key: "new".into(), duration_ms: 9_000, updated_at: now, ..Default::default() };
        watch.insert("new".into(), new);
        let plan = AccountWatchHistoryPlan { remove: vec![clip.clone(), film.clone()], ..Default::default() };

        assert!(apply_watch_plan(&mut watch, plan, &sent));
        save_watch_history(&dir.0, &watch);

        for (place, rows) in [("screen", &watch), ("file", &load_watch_history(&dir.0))] {
            let mut left: Vec<&str> = rows.keys().map(String::as_str).collect();
            left.sort();
            assert_eq!(left, [film.as_str(), "new"], "{place}");
        }
    }

    #[test]
    fn a_late_load_joins_the_v050_files_with_what_was_added_before_it() {
        let dir = TestDir::with("watch-history.json", V050_WATCH);
        std::fs::write(dir.0.join("visited-shelves.json"), V050_SHELVES).expect("write shelves");
        let new = |updated_at| WatchProgress { duration_ms: 9_000, position_ms: 4_000, updated_at, ..Default::default() };
        let film = format!("{}/old-film", "ab".repeat(32));
        let clip = format!("{}/old-clip", "ab".repeat(32));
        let mut watch = HashMap::from([
            ("new".to_string(), new(1_770_000_000_000)),
            (film.clone(), new(1_770_000_000_000)),
            (clip.clone(), new(1_750_000_000_000)),
        ]);
        let mut shelves = vec![VisitedShelf { peer: "beta".into(), ..Default::default() }];

        add_saved_history(&dir.0, &mut watch, &mut shelves);
        save_watch_history(&dir.0, &watch);
        save_visited_shelves(&dir.0, &shelves);

        let watch = load_watch_history(&dir.0);
        assert_eq!(watch.len(), 3);
        assert_eq!(watch[&film].position_ms, 4_000, "the newer entry stays");
        assert_eq!(watch[&clip].position_ms, 7_000, "the newer entry in the file wins");
        let peers: Vec<String> = load_visited_shelves(&dir.0).into_iter().map(|s| s.peer).collect();
        assert_eq!(peers, ["beta", "alpha"]);
    }

    #[test]
    fn build_unified_candidate_meta_normalizes_imdb_ids() {
        let upper_cand = ExternalCandidate {
            imdb_id: "IMDB:TT0903747".into(),
            title: "Breaking Bad".into(),
            ..Default::default()
        };
        let meta_movie = PearTube::build_unified_candidate_meta("Breaking Bad", &upper_cand);
        assert_eq!(meta_movie.id, "imdb:tt0903747");

        let ep_cand = ExternalCandidate {
            imdb_id: "imdb:tt0903747:s01e02".into(),
            title: "Breaking Bad S01E02".into(),
            ..Default::default()
        };
        let meta_ep = PearTube::build_unified_candidate_meta("Breaking Bad S01E02", &ep_cand);
        assert_eq!(meta_ep.id, "imdb:tt0903747:s01e02");
        assert_eq!(meta_ep.season, Some(1));
        assert_eq!(meta_ep.episode, Some(2));

        let empty_cand = ExternalCandidate {
            imdb_id: "".into(),
            title: "Fallback Title".into(),
            ..Default::default()
        };
        let meta_empty = PearTube::build_unified_candidate_meta("Unknown Show S02E01", &empty_cand);
        assert!(meta_empty.id.is_empty());
        assert_eq!(meta_empty.season, Some(2));
        assert_eq!(meta_empty.episode, Some(1));
    }

    #[test]
    fn normalize_ts_ms_converts_seconds_and_preserves_ms_and_small_values() {
        assert_eq!(normalize_ts_ms(0), 0);
        assert_eq!(normalize_ts_ms(1001), 1001);
        assert_eq!(normalize_ts_ms(1_700_000_000), 1_700_000_000_000);
        assert_eq!(normalize_ts_ms(1_764_000_000_000), 1_764_000_000_000);
    }

    #[test]
    fn normalize_loaded_watch_history_migrates_id_keys_and_seconds_to_entry_key_and_ms() {
        let mut legacy = HashMap::new();
        legacy.insert(
            "imdb:tt0133093".to_string(),
            WatchProgress {
                entry_key: "chA/tt0133093".to_string(),
                id: "imdb:tt0133093".to_string(),
                position_ms: 42_000,
                duration_ms: 120_000,
                updated_at: 1_700_000_100,
                ..Default::default()
            },
        );
        legacy.insert(
            "imdb:ttLegacyOnlyId".to_string(),
            WatchProgress {
                entry_key: String::new(),
                id: String::new(),
                position_ms: 15_000,
                duration_ms: 60_000,
                updated_at: 1_700_000_200,
                ..Default::default()
            },
        );

        let normalized = normalize_loaded_watch_history(legacy);
        assert!(!normalized.contains_key("imdb:tt0133093"));
        let migrated = normalized.get("chA/tt0133093").expect("migrated entry_key");
        assert_eq!(migrated.entry_key, "chA/tt0133093");
        assert_eq!(migrated.id, "imdb:tt0133093");
        assert_eq!(migrated.updated_at, 1_700_000_100_000);

        let id_only = normalized.get("imdb:ttLegacyOnlyId").expect("legacy id fallback");
        assert_eq!(id_only.entry_key, "imdb:ttLegacyOnlyId");
        assert_eq!(id_only.id, "imdb:ttLegacyOnlyId");
        assert_eq!(id_only.updated_at, 1_700_000_200_000);
    }

    #[test]
    fn watch_progress_for_prefers_entry_key_and_falls_back_to_id() {
        let mut history = HashMap::new();
        history.insert(
            "chA/tt1".to_string(),
            WatchProgress {
                entry_key: "chA/tt1".to_string(),
                id: "imdb:tt1".to_string(),
                position_ms: 55_000,
                duration_ms: 100_000,
                updated_at: 1_700_000_300_000,
                ..Default::default()
            },
        );
        history.insert(
            "imdb:tt1".to_string(),
            WatchProgress {
                entry_key: "imdb:tt1".to_string(),
                id: "imdb:tt1".to_string(),
                position_ms: 10_000,
                duration_ms: 100_000,
                updated_at: 1_700_000_100_000,
                ..Default::default()
            },
        );

        let entry_with_key = Entry {
            key: "chA/tt1".to_string(),
            id: "imdb:tt1".to_string(),
            ..Entry::default()
        };
        assert_eq!(
            watch_progress_for(&history, &entry_with_key).map(|p| p.position_ms),
            Some(55_000)
        );

        let entry_unmigrated = Entry {
            key: "chB/tt1".to_string(),
            id: "imdb:tt1".to_string(),
            ..Entry::default()
        };
        assert_eq!(
            watch_progress_for(&history, &entry_unmigrated).map(|p| p.position_ms),
            Some(10_000)
        );
    }

    const FILM: &str = "imdb:tt0000001";
    const LIBRARY_KEY: &str = "channel:ab/imdb:tt0000001";

    /// The history after a lock cleared it and the account's records came back: key, id and position of each, the last
    /// played last.
    fn restored(records: &[(&str, &str, u64)]) -> HashMap<String, WatchProgress> {
        let put = (0..)
            .zip(records)
            .map(|(n, &(key, id, position_ms))| AccountWatchPut {
                entry_key: key.into(),
                id: id.into(),
                position_ms,
                duration_ms: 7_200_000,
                updated_at: 1_770_000_000_000 + n,
                ..Default::default()
            })
            .collect();
        let mut history = HashMap::new();
        apply_watch_plan(&mut history, AccountWatchHistoryPlan { put, ..Default::default() }, &serde_json::json!({}));
        history
    }

    fn entry(key: &str, id: &str) -> Entry {
        Entry { key: key.into(), id: id.into(), ..Default::default() }
    }

    fn position(history: &HashMap<String, WatchProgress>, key: &str, id: &str) -> Option<u64> {
        watch_progress_for(history, &entry(key, id)).map(|p| p.position_ms)
    }

    #[test]
    fn a_library_film_keeps_its_position_over_a_lock() {
        let history = restored(&[(LIBRARY_KEY, FILM, 1_200_000)]);
        assert_eq!(position(&history, LIBRARY_KEY, FILM), Some(1_200_000));
    }

    #[test]
    fn another_stream_of_a_film_finds_the_position_after_a_lock() {
        for (saved, next) in [("ext:token-1", "ext:token-2"), ("watch/cd:0", "watch/ef:9"), (LIBRARY_KEY, "")] {
            let history = restored(&[(saved, FILM, 1_200_000)]);
            assert_eq!(position(&history, next, FILM), Some(1_200_000), "{saved}");
        }
    }

    #[test]
    fn the_last_played_copy_counts() {
        let history = restored(&[(LIBRARY_KEY, FILM, 600_000), ("watch/cd:0", FILM, 1_200_000)]);
        assert_eq!(position(&history, LIBRARY_KEY, FILM), Some(1_200_000));
    }

    #[test]
    fn files_that_share_an_id_that_is_not_a_title_do_not_share_a_position() {
        // A clip's id is made from its file name, so two clips can have the same one. Some files have none.
        for id in ["clip:sample", ""] {
            let history = restored(&[("channel:ab/one", id, 1_200_000)]);
            assert_eq!(position(&history, "channel:ab/one", id), Some(1_200_000), "{id:?}");
            assert_eq!(position(&history, "channel:ab/two", id), None, "{id:?}");
        }
        let old = restored(&[("clip:sample", "clip:sample", 1_200_000)]);
        assert_eq!(position(&old, "channel:ab/one", "clip:sample"), Some(1_200_000), "a row of an old version");
    }

    #[test]
    fn another_episode_does_not_get_the_position() {
        let history = restored(&[("watch/cd:0", "imdb:tt0000002:s01e02", 1_200_000)]);
        let found = ["imdb:tt0000002:s01e02", "imdb:tt0000002:s01e03", "imdb:tt0000002"]
            .map(|id| last_watched(&history, id).is_some());
        assert_eq!(found, [true, false, false]);
    }

    #[test]
    fn a_copy_that_never_started_does_not_hide_the_position() {
        let place = |position_ms| {
            let history = restored(&[(LIBRARY_KEY, FILM, 1_200_000), ("watch/cd:0", FILM, position_ms)]);
            last_watched(&history, FILM).map(resume_ms)
        };
        assert_eq!(place(5_000), Some(0), "the film was started again");
        assert_eq!(place(7_200_000), Some(0), "the film was finished");
        assert_eq!(place(0), Some(1_200_000));
    }

    #[test]
    fn a_place_of_another_copy_is_marked_and_not_sent_to_a_tv() {
        let mut history = restored(&[("watch/cd:0", FILM, 1_200_000)]);
        let place = Place::of(&history["watch/cd:0"]);
        // The row goes away while a stream is looked up.
        history.clear();
        let (same, other) = (entry("watch/cd:0", FILM), entry("watch/ef:9", FILM));
        assert_eq!(Place::start(place.as_ref(), &same), (1_200_000, false));
        assert_eq!(Place::start(place.as_ref(), &other), (1_200_000, true));
        assert_eq!([&same, &other].map(|e| Place::on_tv(place.as_ref(), e)), [1_200_000, 0]);
    }

    #[test]
    fn a_removed_film_stays_removed() {
        for key in [LIBRARY_KEY, "watch/cd:0"] {
            let mut history = restored(&[(key, FILM, 1_200_000)]);
            let sent = serde_json::json!({ key: { "updatedAt": 1_770_000_000_000_u64 } });
            let plan = AccountWatchHistoryPlan { remove: vec![key.into()], ..Default::default() };
            assert!(apply_watch_plan(&mut history, plan, &sent));
            assert_eq!(position(&history, key, FILM), None, "{key}");
        }
    }

    #[test]
    fn watch_progress_deserializes_legacy_json_and_roundtrips_metadata() {
        let legacy_json = r#"{"chA/tt0133093":{"entryKey":"chA/tt0133093","id":"imdb:tt0133093","positionMs":30000,"durationMs":7200000,"updatedAt":1700000000000}}"#;
        let parsed: HashMap<String, WatchProgress> =
            serde_json::from_str(legacy_json).expect("legacy watch-history.json parses");
        let prog = parsed.get("chA/tt0133093").expect("entry present");
        assert_eq!(prog.position_ms, 30_000);
        assert!(prog.title.is_none());
        assert!(prog.media_type.is_none());
        assert!(prog.genres.is_empty());
        assert!(prog.year.is_none());

        let mut enriched = prog.clone();
        enriched.title = Some("The Matrix".into());
        enriched.media_type = Some("movie".into());
        enriched.genres = vec!["Sci-Fi".into(), "Action".into()];
        enriched.year = Some(1999);
        let serialized = serde_json::to_string(&enriched).expect("serialize enriched");
        let roundtrip: WatchProgress = serde_json::from_str(&serialized).expect("roundtrip");
        assert_eq!(roundtrip.title.as_deref(), Some("The Matrix"));
        assert_eq!(roundtrip.media_type.as_deref(), Some("movie"));
        assert_eq!(roundtrip.genres, vec!["Sci-Fi", "Action"]);
        assert_eq!(roundtrip.year, Some(1999));
    }
}
