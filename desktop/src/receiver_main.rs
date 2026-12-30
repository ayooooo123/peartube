//! Dedicated 10-foot Desktop TV Receiver binary (`PearTubeReceiver`):
//! - Full keyboard/D-pad PearTube + MediaStorm client (Home, Library, Discover,
//!   Unified Search, Title Detail, Play Cascade, Sources/Versions picker,
//!   Save to PearTube / Home Relay, Provider Settings, Account Pairing & Sync)
//! - Always-running background Cast Receiver accessible from the Home bar pill
//!   with strict Cast vs Local/External playback state isolation.

#![forbid(unsafe_code)]

mod qr;
mod receiver_overlays;
mod receiver_screens;
mod receiver_state;
#[cfg(test)]
mod test_files;
mod theme;
mod video;

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_channel::mpsc::unbounded;
use futures_util::StreamExt;
use gpui_kit::assets::{Assets, IconName as Lucide, icon_assets};
use gpui_kit::base::Root;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::api::{ApiClient, fetch_art_bytes, imdb_poster_url, run_blocking};
use peartube::catalog::{Catalog, build_catalog};
use peartube::external_api::{
    CatalogBrowseItem, ExternalConfig, ExternalPlayContext, ExternalSearchRequest, PlayTargetMeta,
    debrid_label, indexer_label,
};
use peartube::playback::{CODECS, FULLSCREEN_COOLDOWN, SKIP, clock, track_label};
use peartube::playback_continuity::{
    ERROR_AUTO_DISMISS_MS, NOTICE_AUTO_DISMISS_MS, SkipPrompt, detect_skip_credits_or_next_prompt,
    detect_skip_intro_prompt, is_persistent_notice, normalize_chapters,
};
use peartube::personal_files;
use peartube::settings::{Settings, SourceSpec};
use peartube::soundfont;
use peartube::video_queue::{
    VideoQueueItem, VideoQueueSnapshot, VideoQueueSource, build_catalog_series_queue,
    build_library_series_queue, extract_imdb_id, fisher_yates_shuffle, random_seed,
};
use peartube::worker::{
    AccountState, AccountSyncStatus, CastEntryMeta, DATA_DIR, Entry, Event as WorkerEvent, GlobalHit,
    IdentityInfo, PairStatus, ReceiverCommand, ReceiverInfo, Status, VaultStatus,
    engine_account, node_storage_dir, other_account_note, set_app_dir_name, vault_storage, worker,
};
use player::{AudioOutputMode, Event, FrameRateMode, Player, PlayerOptions, State, Track, TrackKind};
use serde_json::{Value, json};

use crate::receiver_overlays::{serialize_debrid, serialize_indexer, serialize_usenet_server};
use crate::receiver_screens::{DISCOVER_LISTS, HomeCardItem};
use crate::receiver_state::{
    ACCOUNT_CONTENT_LEN, AccountSwitch, DpadDir, DpadNavState, EscapeAction, FilmSaves, KEEP_SECRET, LibraryFilter,
    PROVIDERS_CONTENT_LEN, PlaybackOrigin, SearchContentSlot, SourcesOverlayAction, StartMode, TvFocusZone, Unsaved,
    TvLink, TvMusicPlayer, TvOverlay, TvSourcesPickerState, TvTab, TvTitleDetailState, TvTrackItem,
    TvWatchProgress, add_account_history, build_home_relay_test_config, build_save_request,
    build_sources_overlay_actions, canonical_media_id, detect_image_format, discover_browse_args,
    first_episode_for_season, guest_settings, imdb_from_entry, load_watch_history, remove_watched,
    network_apply_notice, next_row_time, now_epoch_ms, open_after_saves, player_hud_should_show, prepare_post_pair_settings, remove_sealed_history,
    resolve_escape_action, resolve_search_content_slot, row_time, save_every, save_watch_history, search_content_len,
    seasons_for_episodes, sends_history, should_report_cast_state, should_reopen_after_pair, start_mode,
    step_overlay_index, switch_film, tv_link, vault_at_start, watch_row, without_vault,
};
use crate::theme::{ACCENT, BG, DANGER, INK};
use crate::video::VideoView;

const PLAYER_CONTEXT: &str = "TvPlayer";
const SHOW_HUD: Duration = Duration::from_secs(4);
const SWITCHING: &str = "This TV is being linked or restarted. Try again when that is done.";
const LINK_AGAIN: &str = "The last position of a film could not be saved. Link again to go on without it.";
const APPLY_AGAIN: &str = "The last position of a film could not be saved. Apply the settings again to go on without it.";

struct VideoOpenArgs {
    url: String,
    origin: PlaybackOrigin,
    mode: String,
    start_ms: u64,
    ext_ctx: Option<ExternalPlayContext>,
    entry: Option<Entry>,
    cast_entry: Option<CastEntryMeta>,
}

struct JoinedPairCreds {
    master_seed: String,
    mnemonic: String,
    channel_key: String,
    reopen: bool,
}

actions!(tv_receiver, [Quit, TogglePlay, ActivateSkipPrompt, SkipBack, SkipForward, ToggleFullscreen, StopPlayer]);

icon_assets!(ReceiverIcons, [
    Captions, Volume2, Cast, Tv, QrCode, Search, Download, X,
    Play, Pause, SkipBack, SkipForward, Music, Film, Video, Compass,
    UserPlus, SlidersHorizontal, Check, Minimize2, Maximize2
]);

struct ReceiverAssets;
impl AssetSource for ReceiverAssets {
    fn load(&self, path: &str) -> Result<Option<Cow<'static, [u8]>>> {
        match ReceiverIcons.load(path)? {
            Some(svg) => Ok(Some(svg)),
            None => Assets.load(path),
        }
    }
    fn list(&self, path: &str) -> Result<Vec<SharedString>> {
        let mut paths = Assets.list(path)?;
        paths.extend(ReceiverIcons.list(path)?);
        Ok(paths)
    }
}

pub(crate) struct TvReceiverApp {
    pub(crate) receiver_name: String,
    pub(crate) open_auth: bool,
    pub(crate) settings: Settings,
    pub(crate) link: TvLink,
    pub(crate) status: Option<Status>,
    pub(crate) info: Option<ReceiverInfo>,
    pub(crate) api_url: Option<String>,
    pub(crate) entries: Vec<Entry>,
    pub(crate) catalog: Catalog,
    pub(crate) watch_history: HashMap<String, TvWatchProgress>,
    pub(crate) identity: Option<IdentityInfo>,
    pub(crate) vault: VaultStatus,
    pub(crate) account_sync: AccountSyncStatus,
    pub(crate) account_syncing: bool,
    /// Goes up when the account changes. An answer that was asked before that does not count.
    accounts_left: u64,
    /// The newest Clear History, as the engine gives it for this device. A new watch entry gets a later time.
    watch_cleared_at: u64,
    pub(crate) pair_status: PairStatus,
    pub(crate) pair_busy: bool,
    pub(crate) pair_error: Option<SharedString>,
    pub(crate) tab: TvTab,
    pub(crate) nav: DpadNavState,
    pub(crate) lib_filter: LibraryFilter,
    pub(crate) title_detail: Option<TvTitleDetailState>,
    pub(crate) overlay: Option<TvOverlay>,
    pub(crate) overlay_nav_idx: usize,
    pub(crate) cached_vault_key: Option<String>,
    pub(crate) cached_vault_passphrase: Option<String>,
    pub(crate) notice: Option<SharedString>,
    pub(crate) error: Option<SharedString>,
    pub(crate) notice_dismiss_task: Option<Task<()>>,
    pub(crate) error_dismiss_task: Option<Task<()>>,
    pub(crate) discover_type: String,
    pub(crate) discover_list: String,
    pub(crate) discover_items: Vec<CatalogBrowseItem>,
    pub(crate) discover_loading: bool,
    pub(crate) discover_error: Option<SharedString>,
    pub(crate) discover_note: Option<SharedString>,
    pub(crate) search_input: Entity<InputState>,
    pub(crate) search_query: String,
    pub(crate) search_loading: bool,
    pub(crate) search_cat_movies: Vec<CatalogBrowseItem>,
    pub(crate) search_cat_series: Vec<CatalogBrowseItem>,
    pub(crate) search_global_hits: Vec<GlobalHit>,
    pub(crate) search_ext_result: Option<peartube::external_api::ExternalSearchResult>,
    pub(crate) play_busy: bool,
    pub(crate) poster_cache: HashMap<String, Arc<RenderImage>>,
    pub(crate) poster_pending: HashSet<String>,
    pub(crate) poster_failed: HashSet<String>,
    pub(crate) ext_config: Option<ExternalConfig>,
    pub(crate) ext_loading: bool,
    pub(crate) ext_busy: bool,
    pub(crate) ext_notice: Option<SharedString>,
    pub(crate) ext_error: Option<SharedString>,
    pub(crate) debrid_type: String,
    pub(crate) debrid_name: Entity<InputState>,
    pub(crate) debrid_key: Entity<InputState>,
    pub(crate) debrid_base_url: Entity<InputState>,
    pub(crate) indexer_type: String,
    pub(crate) indexer_name: Entity<InputState>,
    pub(crate) indexer_url: Entity<InputState>,
    pub(crate) indexer_key: Entity<InputState>,
    pub(crate) usenet_host: Entity<InputState>,
    pub(crate) usenet_port: Entity<InputState>,
    pub(crate) usenet_user: Entity<InputState>,
    pub(crate) usenet_pass: Entity<InputState>,
    pub(crate) usenet_tls: bool,
    pub(crate) bridge_enabled: bool,
    pub(crate) bridge_type: String,
    pub(crate) bridge_url: Entity<InputState>,
    pub(crate) bridge_key: Entity<InputState>,
    pub(crate) torrent_enabled: bool,
    pub(crate) torrent_url: Entity<InputState>,
    pub(crate) home_relay_enabled: bool,
    pub(crate) home_relay_url: Entity<InputState>,
    pub(crate) home_relay_token: Entity<InputState>,
    pub(crate) max_resolution: String,
    pub(crate) prefer_cached: bool,
    pub(crate) prefer_hdr: bool,
    pub(crate) exclude_cam: bool,
    pub(crate) allow_clearnet: bool,
    pub(crate) pair_join_input: Entity<InputState>,
    pub(crate) vault_pass_input: Entity<InputState>,
    pub(crate) vault_error: Option<SharedString>,
    pub(crate) vault_busy: bool,
    pub(crate) net_lan: bool,
    pub(crate) net_private: bool,
    pub(crate) net_p2p_meta: bool,
    pub(crate) net_cache_gb: u32,
    pub(crate) playback_origin: PlaybackOrigin,
    pub(crate) active_entry: Option<Entry>,
    pub(crate) cast_entry: Option<CastEntryMeta>,
    pub(crate) external_ctx: Option<ExternalPlayContext>,
    pub(crate) video_queue: Vec<VideoQueueItem>,
    pub(crate) video_queue_index: Option<usize>,
    pub(crate) video_queue_shuffle: bool,
    pub(crate) video_queue_label: String,
    pub(crate) video_queue_play_seq: u64,
    pub(crate) dismissed_skip_keys: HashSet<String>,
    pub(crate) play_mode: String,
    pub(crate) player: Option<Arc<Player>>,
    pub(crate) video: Option<VideoView>,
    pub(crate) state: State,
    pub(crate) seek: Option<(Entity<SliderState>, Subscription)>,
    pub(crate) dragging: Option<f32>,
    pub(crate) menu_open: bool,
    pub(crate) pending_click: Option<Task<()>>,
    pub(crate) last_fullscreen_at: Option<Instant>,
    pub(crate) pending_seek_ms: Option<u64>,
    pub(crate) pending_cmds: Vec<ReceiverCommand>,
    pub(crate) hud_until: Instant,
    pub(crate) frame: Option<Bounds<Pixels>>,
    pub(crate) transparent_applied: bool,
    pub(crate) last_reported: Instant,
    pub(crate) last_watch_saved: Instant,
    pub(crate) film_saves: FilmSaves,
    /// The positions on their way to the account.
    saves: Vec<Task<()>>,
    unsaved: Unsaved,
    switch: AccountSwitch,
    /// The film that is looked up, to play it.
    opening: Task<()>,
    pub(crate) music: TvMusicPlayer,
    pub(crate) focus: FocusHandle,
    pub(crate) _subs: Vec<Subscription>,
    pub(crate) _worker: Task<()>,
    pub(crate) _tick: Task<()>,
}

impl Drop for TvReceiverApp {
    fn drop(&mut self) {
        if let Some(mut vk) = self.cached_vault_key.take() {
            vk.clear();
        }
        if let Some(mut vp) = self.cached_vault_passphrase.take() {
            vp.clear();
        }
        if let Some(player) = self.player.take() {
            std::thread::spawn(move || drop(player));
        }
    }
}

impl TvReceiverApp {
    fn new(name: String, open_auth: bool, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let settings = Settings::load();
        let watch_history = load_watch_history(&DATA_DIR);
        let focus = cx.focus_handle();
        window.focus(&focus, cx);

        let search_input = cx.new(|cx| InputState::new(window, cx).placeholder("Search movies, series, library, P2P & releases…"));
        let pair_join_input = cx.new(|cx| InputState::new(window, cx).placeholder("PT-XXXX-XXXX or 12/24 recovery words"));
        let vault_pass_input = cx.new(|cx| InputState::new(window, cx).placeholder("Passphrase").masked(true));
        let sub_search = cx.subscribe_in(&search_input, window, |this, _, ev: &InputEvent, window, cx| {
            if matches!(ev, InputEvent::PressEnter { .. }) {
                this.submit_unified_search(window, cx);
            }
        });
        let sub_pair = cx.subscribe_in(&pair_join_input, window, |this, _, ev: &InputEvent, window, cx| {
            if matches!(ev, InputEvent::PressEnter { .. }) {
                let raw = this.pair_join_input.read(cx).value().trim().to_string();
                if raw.split_whitespace().count() >= 12 {
                    this.submit_pair_join_phrase(window, cx);
                } else {
                    this.submit_pair_join_invite(window, cx);
                }
            }
        });
        let sub_vault = cx.subscribe_in(&vault_pass_input, window, |this, _, ev: &InputEvent, window, cx| {
            if matches!(ev, InputEvent::PressEnter { .. })
                && let Some(TvOverlay::VaultPrompt { setup_mode }) = this.overlay
            {
                this.submit_vault_passphrase(setup_mode, window, cx);
            }
        });

        let boot_settings = settings.clone();
        let boot_name = name.clone();
        let worker_task = cx.spawn_in(window, async move |this, cx| {
            Self::run_worker_loop(this, boot_name, open_auth, boot_settings, cx).await;
        });

        let tick = cx.spawn_in(window, async move |this, cx| {
            loop {
                cx.background_executor().timer(Duration::from_millis(250)).await;
                if this.update_in(cx, |this, window, cx| this.tick(window, cx)).is_err() {
                    return;
                }
            }
        });

        Self {
            receiver_name: name,
            open_auth,
            link: tv_link(&settings, engine_account()),
            net_lan: settings.lan_discovery,
            net_private: settings.private_routing,
            net_p2p_meta: settings.p2p_only_metadata,
            net_cache_gb: settings.cache_max_gb.max(1),
            settings,
            status: None,
            info: None,
            api_url: None,
            entries: Vec::new(),
            catalog: Catalog::default(),
            watch_history,
            identity: None,
            vault: vault_at_start(vault_storage(&node_storage_dir())),
            account_sync: AccountSyncStatus::default(),
            account_syncing: false,
            accounts_left: 0,
            watch_cleared_at: 0,
            pair_status: PairStatus::default(),
            pair_busy: false,
            pair_error: None,
            tab: TvTab::Home,
            nav: DpadNavState::default(),
            lib_filter: LibraryFilter::All,
            title_detail: None,
            overlay: None,
            overlay_nav_idx: 0,
            cached_vault_key: None,
            cached_vault_passphrase: None,
            notice: None,
            error: None,
            notice_dismiss_task: None,
            error_dismiss_task: None,
            discover_type: "movie".into(),
            discover_list: "top".into(),
            discover_items: Vec::new(),
            discover_loading: false,
            discover_error: None,
            discover_note: None,
            search_input,
            search_query: String::new(),
            search_loading: false,
            search_cat_movies: Vec::new(),
            search_cat_series: Vec::new(),
            search_global_hits: Vec::new(),
            search_ext_result: None,
            play_busy: false,
            video_queue: Vec::new(),
            video_queue_index: None,
            video_queue_shuffle: false,
            video_queue_label: String::new(),
            video_queue_play_seq: 0,
            dismissed_skip_keys: HashSet::new(),
            poster_cache: HashMap::new(),
            poster_pending: HashSet::new(),
            poster_failed: HashSet::new(),
            ext_config: None,
            ext_loading: false,
            ext_busy: false,
            ext_notice: None,
            ext_error: None,
            debrid_type: "realdebrid".into(),
            debrid_name: cx.new(|cx| InputState::new(window, cx).placeholder("Label")),
            debrid_key: cx.new(|cx| InputState::new(window, cx).placeholder("API key / token")),
            debrid_base_url: cx.new(|cx| InputState::new(window, cx).placeholder("Base URL (optional)")),
            indexer_type: "stremio".into(),
            indexer_name: cx.new(|cx| InputState::new(window, cx).placeholder("Name (e.g. Torrentio)")),
            indexer_url: cx.new(|cx| InputState::new(window, cx).placeholder("https://…")),
            indexer_key: cx.new(|cx| InputState::new(window, cx).placeholder("API key (optional)")),
            usenet_host: cx.new(|cx| InputState::new(window, cx).placeholder("news.provider.example")),
            usenet_port: cx.new(|cx| InputState::new(window, cx).placeholder("563").default_value("563")),
            usenet_user: cx.new(|cx| InputState::new(window, cx).placeholder("Username")),
            usenet_pass: cx.new(|cx| InputState::new(window, cx).placeholder("Password")),
            usenet_tls: true,
            bridge_enabled: false,
            bridge_type: "nzbdav".into(),
            bridge_url: cx.new(|cx| InputState::new(window, cx).placeholder("http://127.0.0.1:8080")),
            bridge_key: cx.new(|cx| InputState::new(window, cx).placeholder("API key (blank keeps)")),
            torrent_enabled: false,
            torrent_url: cx.new(|cx| InputState::new(window, cx).placeholder("http://127.0.0.1:8090")),
            home_relay_enabled: false,
            home_relay_url: cx.new(|cx| InputState::new(window, cx).placeholder("http://home-relay.local:8174")),
            home_relay_token: cx.new(|cx| InputState::new(window, cx).placeholder("Owner token (blank keeps)")),
            max_resolution: "2160p".into(),
            prefer_cached: true,
            prefer_hdr: true,
            exclude_cam: true,
            allow_clearnet: false,
            pair_join_input,
            vault_pass_input,
            vault_error: None,
            vault_busy: false,
            playback_origin: PlaybackOrigin::None,
            active_entry: None,
            cast_entry: None,
            external_ctx: None,
            play_mode: "http".into(),
            player: None,
            video: None,
            state: State::default(),
            seek: None,
            dragging: None,
            menu_open: false,
            pending_click: None,
            last_fullscreen_at: None,
            pending_seek_ms: None,
            pending_cmds: Vec::new(),
            hud_until: Instant::now() + SHOW_HUD,
            frame: None,
            transparent_applied: false,
            last_reported: Instant::now(),
            last_watch_saved: Instant::now(),
            film_saves: FilmSaves::default(),
            saves: Vec::new(),
            unsaved: Unsaved::default(),
            switch: AccountSwitch::default(),
            opening: Task::ready(()),
            music: TvMusicPlayer::default(),
            focus,
            _subs: vec![sub_search, sub_pair, sub_vault],
            _worker: worker_task,
            _tick: tick,
        }
    }

    async fn run_worker_loop(
        this: WeakEntity<Self>,
        name: String,
        open_auth: bool,
        settings: Settings,
        cx: &mut AsyncWindowContext,
    ) {
        let w = match worker() {
            Ok(w) => w,
            Err(err) => {
                let _ = this.update(cx, |this, cx| {
                    this.set_error(err, cx);
                });
                return;
            }
        };
        let mut events = w.subscribe();
        let link = tv_link(&settings, engine_account());
        let started = match start_mode(&settings, link) {
            StartMode::Account => match w.start_with_options(&settings, None, None, true).await {
                Ok(st) => {
                    let _ = this.update(cx, |this, cx| {
                        if this.api_url.is_none() {
                            this.api_url = st.api_url.clone();
                        }
                        this.status = Some(st);
                        cx.notify();
                    });
                    w.receiver_start(&name, open_auth).await
                }
                // No other node may start in place of the account.
                Err(err) => {
                    let _ = this.update(cx, |this, _| this.account_start_failed());
                    Err(err)
                }
            },
            StartMode::Standalone => w.receiver_start_with_options(&name, open_auth, Some(&settings), None, None).await,
            StartMode::Guest => w.receiver_start_guest(&name, open_auth, &guest_settings(&settings)).await,
            StartMode::Blocked => Err(TvLink::Unreadable.notice().map_or("", |(headline, _)| headline).into()),
        };
        match started {
            Ok(info) => {
                let _ = this.update_in(cx, |this, window, cx| this.on_receiver_started(info, window, cx));
            }
            Err(err) => {
                let _ = this.update(cx, |this, cx| this.set_error(err, cx));
            }
        }

        while let Some(ev) = events.next().await {
            let stop = matches!(ev, WorkerEvent::Exited);
            let _ = this.update_in(cx, |this, window, cx| this.handle_worker_event(ev, window, cx));
            if stop {
                break;
            }
        }
    }

    fn set_vault(&mut self, vault: VaultStatus) {
        if let Some(history) = without_vault(&DATA_DIR, &self.vault, &vault) {
            self.leave_account(history);
        }
        self.vault = vault;
    }

    fn leave_account(&mut self, history: HashMap<String, TvWatchProgress>) {
        self.watch_history = history;
        self.drop_lookup();
        self.reset_video_queue_state();
        self.accounts_left += 1;
        self.account_syncing = false;
    }

    /// The film that is looked up does not start any more.
    fn drop_lookup(&mut self) {
        self.opening = Task::ready(());
        self.play_busy = false;
        if let Some(TvOverlay::SourcesPicker(p)) = &mut self.overlay {
            p.resolving_id = None;
        }
    }

    /// Whether a film of this TV may be looked up, queued or start: not while another account may open, it would be
    /// saved there. Ask before the queue changes: a switch that is refused keeps it.
    fn may_start_film(&mut self, cx: &mut Context<Self>) -> bool {
        if self.switch.running() {
            self.set_notice(SWITCHING, cx);
            return false;
        }
        true
    }

    fn link_on_disk(&self) -> TvLink {
        tv_link(&self.settings, engine_account())
    }

    /// The headline and the explanation, if the account of this TV is not usable.
    pub(crate) fn account_notice(&self) -> Option<(&'static str, &'static str)> {
        self.link.notice_with(other_account_note())
    }

    /// The account is on the disk, but the engine cannot open it.
    fn account_start_failed(&mut self) {
        if self.link == TvLink::Linked {
            self.link = TvLink::Unreadable;
        }
    }

    /// The explanation, if the account cannot be read. Then nothing may be written, until the next launch.
    fn unreadable_account(&mut self) -> Option<&'static str> {
        if !self.link_on_disk().can_link() {
            self.link = TvLink::Unreadable;
        }
        self.account_notice().filter(|_| !self.link.can_link()).map(|(_, detail)| detail)
    }

    /// Whether a pairing may start. If not, it says why.
    fn may_link(&mut self, cx: &mut Context<Self>) -> bool {
        let Some(detail) = self.unreadable_account() else { return true };
        self.pair_error = Some(detail.into());
        cx.notify();
        false
    }

    fn on_receiver_started(&mut self, info: ReceiverInfo, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(url) = info.api_url.clone().filter(|u| !u.is_empty()) {
            self.api_url = Some(url);
        }
        self.info = Some(info);
        self.link = self.link_on_disk();
        self.refresh_library(cx);
        self.refresh_account_meta(cx);
        self.load_external_config(window, cx);
        if self.discover_items.is_empty() {
            self.load_discover(self.discover_type.clone(), self.discover_list.clone(), cx);
        }
        cx.notify();
    }

    fn handle_worker_event(&mut self, ev: WorkerEvent, window: &mut Window, cx: &mut Context<Self>) {
        match ev {
            WorkerEvent::Update | WorkerEvent::Sources(_) => self.refresh_library(cx),
            WorkerEvent::Cast(st) => {
                if let Some(rm) = st.receiver_mode {
                    if let Some(url) = rm.api_url.clone().filter(|u| !u.is_empty()) {
                        self.api_url = Some(url);
                    }
                    self.info = Some(rm);
                }
            }
            WorkerEvent::Vault(vs) => {
                self.set_vault(vs);
            }
            WorkerEvent::Account => {
                self.sync_from_account(window, cx);
            }
            WorkerEvent::Pair(ps) => {
                self.pair_status = ps;
            }
            WorkerEvent::ReceiverCommand(cmd) => {
                self.pending_cmds.push(cmd);
            }
            WorkerEvent::Fatal(err) => {
                self.set_error(err, cx);
            }
            WorkerEvent::Exited => {}
        }
        cx.notify();
    }

    pub(crate) fn set_notice(&mut self, msg: impl Into<SharedString>, cx: &mut Context<Self>) {
        let message: SharedString = msg.into();
        let persistent = is_persistent_notice(message.as_ref());
        self.notice = Some(message);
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

    pub(crate) fn clear_notice(&mut self, cx: &mut Context<Self>) {
        self.notice = None;
        self.notice_dismiss_task = None;
        cx.notify();
    }

    pub(crate) fn set_error(&mut self, msg: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.error = Some(msg.into());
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

    pub(crate) fn api_client(&self) -> Option<ApiClient> {
        let url = self
            .api_url
            .as_deref()
            .or_else(|| self.info.as_ref().and_then(|i| i.api_url.as_deref()))
            .or_else(|| self.status.as_ref().and_then(|s| s.api_url.as_deref()))
            .unwrap_or("");
        (self.status.is_some() || self.info.is_some() || !url.trim().is_empty())
            .then(|| ApiClient::local_ipc(url))
    }

    pub(crate) fn catalog_poster(&self, imdb_id: &str, poster_path: &str) -> Option<Arc<RenderImage>> {
        if !poster_path.is_empty()
            && let Some(img) = self.poster_cache.get(poster_path)
        {
            return Some(img.clone());
        }
        let key = format!("poster:{imdb_id}");
        self.poster_cache.get(&key).cloned()
    }

    fn prefetch_posters(&mut self, pairs: &[(String, String)], cx: &mut Context<Self>) {
        let client = self.api_client();
        let p2p_only = self.settings.p2p_only_metadata || self.settings.private_routing;
        let mut targets = Vec::new();
        for (imdb, poster) in pairs {
            if imdb.is_empty() {
                continue;
            }
            let key = format!("poster:{imdb}");
            if self.poster_cache.contains_key(&key)
                || self.poster_pending.contains(&key)
                || self.poster_failed.contains(&key)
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
            self.poster_pending.insert(key.clone());
            targets.push((key, url));
            if targets.len() >= 36 {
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
                let c = client.clone();
                let svg = svg_renderer.clone();
                let res = run_blocking(move || {
                    batch
                        .into_iter()
                        .map(|(k, u)| {
                            let img = fetch_art_bytes(&u, c.as_ref(), p2p_only)
                                .ok()
                                .and_then(|b| {
                                    let resized = peartube::keychain::downscale_image_bytes(b, 240, false);
                                    let fmt = detect_image_format(&resized)?;
                                    Image::from_bytes(fmt, resized).to_image_data(svg.clone()).ok()
                                });
                            (k, img)
                        })
                        .collect::<Vec<_>>()
                })
                .await;
                let Ok(items) = res else { break };
                if this
                    .update(cx, |this, cx| {
                        let mut dropped: Vec<Arc<RenderImage>> = Vec::new();
                        for (k, img) in items {
                            this.poster_pending.remove(&k);
                            if let Some(i) = img {
                                if this.poster_cache.len() >= 48 {
                                    dropped.extend(this.poster_cache.drain().map(|(_, v)| v));
                                }
                                if let Some(prev) = this.poster_cache.insert(k, i) {
                                    dropped.push(prev);
                                }
                            } else {
                                this.poster_failed.insert(k);
                            }
                        }
                        if !dropped.is_empty() {
                            cx.spawn(async move |_, cx| {
                                cx.update(|cx| {
                                    for img in dropped {
                                        cx.drop_image(img, None);
                                    }
                                });
                            })
                            .detach();
                        }
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
    }

    pub(crate) fn open_overlay(&mut self, ov: TvOverlay, cx: &mut Context<Self>) {
        self.overlay = Some(ov);
        self.overlay_nav_idx = 0;
        cx.notify();
    }

    pub(crate) fn select_tab(&mut self, tab: TvTab, cx: &mut Context<Self>) {
        self.tab = tab;
        self.title_detail = None;
        self.nav.top_idx = tab.index();
        self.nav.sub_idx = 0;
        self.nav.content_idx = 0;
        match tab {
            TvTab::Discover if self.discover_items.is_empty() && !self.discover_loading => {
                self.load_discover(self.discover_type.clone(), self.discover_list.clone(), cx);
            }
            TvTab::Account => self.refresh_account_meta(cx),
            _ => {}
        }
        cx.notify();
    }

    pub(crate) fn refresh_library(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            let st = w.status().await.ok();
            let list = w.search(None).await.ok();
            let _ = this.update(cx, |this, cx| {
                if let Some(s) = st {
                    if this.api_url.is_none() {
                        this.api_url = s.api_url.clone();
                    }
                    this.status = Some(s);
                }
                if let Some(entries) = list {
                    this.catalog = build_catalog(&entries);
                    let pairs: Vec<(String, String)> = entries
                        .iter()
                        .filter_map(|e| imdb_from_entry(e).map(|tt| (tt, String::new())))
                        .collect();
                    this.entries = entries;
                    this.prefetch_posters(&pairs, cx);
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn refresh_account_meta(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            let Ok(w) = worker() else { return };
            let id = w.identity(false).await.ok();
            let sync = w.account_sync_status().await.ok();
            // Last, so that it is not from before another account opened.
            let vault = w.vault_status().await.ok();
            let _ = this.update(cx, |this, cx| {
                if let Some(i) = id {
                    this.identity = Some(i);
                }
                if let Some(v) = vault {
                    this.set_vault(v);
                }
                if let Some(s) = sync {
                    this.account_sync = s;
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn load_discover(&mut self, media_type: String, list: String, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else { return };
        self.discover_type = media_type.clone();
        self.discover_list = list.clone();
        self.discover_loading = true;
        self.discover_error = None;
        self.discover_note = None;
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                let (browse_list, genre) = discover_browse_args(&list);
                client.catalog_browse_with_genre(&media_type, browse_list, genre, None, 0)
            })
            .await;
            let outcome = res.and_then(|r| r);
            let _ = this.update(cx, |this, cx| {
                this.discover_loading = false;
                match outcome {
                    Ok(cat) => {
                        this.discover_note = cat.note.map(Into::into);
                        this.discover_error = cat.error.map(Into::into);
                        let pairs: Vec<_> = cat.items.iter().map(|i| (i.imdb_id.clone(), i.poster.clone())).collect();
                        this.discover_items = cat.items;
                        this.prefetch_posters(&pairs, cx);
                    }
                    Err(err) => this.discover_error = Some(err.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn open_catalog_title(&mut self, item: &CatalogBrowseItem, cx: &mut Context<Self>) {
        let imdb = item.imdb_id.trim().trim_start_matches("imdb:").to_string();
        let mt = if item.media_type == "series" { "series" } else { "movie" }.to_string();
        self.title_detail = Some(TvTitleDetailState {
            imdb_id: imdb.clone(),
            media_type: mt.clone(),
            fallback_title: item.title.clone(),
            fallback_year: item.year,
            detail: None,
            loading: true,
            error: None,
            selected_season: 1,
        });
        self.nav.zone = TvFocusZone::SubBar;
        self.nav.sub_idx = 0;
        self.nav.content_idx = 0;
        cx.notify();

        let Some(client) = self.api_client() else { return };
        let req_imdb = imdb.clone();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.catalog_title(&req_imdb, Some(&mt))).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update(cx, |this, cx| {
                if let Some(d) = &mut this.title_detail
                    && d.imdb_id == imdb
                {
                    d.loading = false;
                    match outcome {
                        Ok(detail) => {
                            let first_season = seasons_for_episodes(&detail.episodes).into_iter().next().unwrap_or(1);
                            d.selected_season = first_season;
                            let poster = detail.poster.clone();
                            d.detail = Some(detail);
                            this.prefetch_posters(&[(imdb, poster)], cx);
                        }
                        Err(err) => d.error = Some(err.into()),
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(crate) fn submit_unified_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let q = self.search_input.read(cx).value().trim().to_string();
        if q.is_empty() {
            return;
        }
        window.focus(&self.focus, cx);
        self.search_query = q.clone();
        self.search_loading = true;
        self.error = None;
        cx.notify();

        let client = self.api_client();
        cx.spawn(async move |this, cx| {
            let q_glob = q.clone();
            let glob_fut = async move {
                match worker() {
                    Ok(w) => w.search_global(&q_glob).await.unwrap_or_default(),
                    Err(_) => Vec::new(),
                }
            };
            let cat_fut = async move {
                let Some(c) = client else { return (Vec::new(), Vec::new(), None) };
                let q1 = q.clone();
                run_blocking(move || {
                    let movies = c.catalog_browse("movie", "top", Some(&q1), 0).map(|r| r.items).unwrap_or_default();
                    let series = c.catalog_browse("series", "top", Some(&q1), 0).map(|r| r.items).unwrap_or_default();
                    let ext = c.external_search(&ExternalSearchRequest { query: Some(q1), ..Default::default() }).ok();
                    (movies, series, ext)
                })
                .await
                .unwrap_or_default()
            };
            let (global_hits, (movies, series, ext)) = futures_util::future::join(glob_fut, cat_fut).await;
            let _ = this.update(cx, |this, cx| {
                this.search_loading = false;
                let mut pairs: Vec<(String, String)> = movies.iter().map(|i| (i.imdb_id.clone(), i.poster.clone())).collect();
                pairs.extend(series.iter().map(|i| (i.imdb_id.clone(), i.poster.clone())));
                this.search_cat_movies = movies;
                this.search_cat_series = series;
                this.search_global_hits = global_hits;
                this.search_ext_result = ext;
                this.prefetch_posters(&pairs, cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn open_global_uri(&mut self, uri: String, window: &mut Window, cx: &mut Context<Self>) {
        if !self.may_start_film(cx) {
            return;
        }
        self.play_busy = true;
        self.error = None;
        cx.notify();
        self.opening = cx.spawn_in(window, async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.open_uri(&uri).await,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                this.play_busy = false;
                match res {
                    Ok(open) => {
                        if let Some(entry) = open.entry {
                            this.play_standalone_entry(entry, 0, None, window, cx);
                        }
                    }
                    Err(err) => {
                        this.hud_until = Instant::now() + SHOW_HUD;
                        this.set_error(err, cx);
                    }
                }
                cx.notify();
            });
        });
    }

    pub(crate) fn play_external_target(
        &mut self,
        req: ExternalSearchRequest,
        meta: PlayTargetMeta,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.may_start_film(cx) {
            return;
        }
        self.set_standalone_single_video_queue(VideoQueueItem::from_external(req.clone(), meta.clone(), None));
        let ep_expand = meta.season.zip(meta.episode).and_then(|(s, e)| {
            req.imdb_id
                .clone()
                .or_else(|| extract_imdb_id(&meta.id))
                .map(|tt| (tt, s, e))
        });
        if let Some((tt, s, e)) = &ep_expand
            && let Some(detail) = self.title_detail.as_ref().and_then(|d| d.detail.as_ref())
            && detail.imdb_id.eq_ignore_ascii_case(tt)
            && !detail.episodes.is_empty()
        {
            let (items, start_idx) = build_catalog_series_queue(detail, None, Some((*s, *e)));
            if !items.is_empty() {
                self.video_queue = items;
                self.video_queue_index = Some(start_idx);
                self.video_queue_shuffle = false;
                self.video_queue_label = detail.title.clone();
            }
        }
        self.play_external_target_preserving_queue(req, meta, 0, window, cx);
        if let Some((tt, s, e)) = ep_expand
            && self.video_queue.len() <= 1
        {
            let seq = self.video_queue_play_seq;
            self.expand_series_queue_from_catalog(tt, (s, e), None, seq, cx);
        }
    }

    fn play_external_target_preserving_queue(
        &mut self,
        req: ExternalSearchRequest,
        meta: PlayTargetMeta,
        start_ms: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(client) = self.api_client() else {
            self.set_error("Local peer API is still starting.", cx);
            return;
        };
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        let seq = self.video_queue_play_seq;
        self.play_busy = true;
        self.clear_error(cx);

        self.opening = cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.external_play(&req)?.into_playable(&meta, &client)).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update_in(cx, |this, window, cx| {
                if this.video_queue_play_seq != seq {
                    return;
                }
                this.play_busy = false;
                match outcome {
                    Ok((entry, ext_ctx)) => {
                        this.overlay = None;
                        this.play_local_entry(entry, start_ms, ext_ctx, window, cx);
                        this.prewarm_next_queued_video(cx);
                    }
                    Err(err) => {
                        this.set_error(err, cx);
                    }
                }
            });
        });
    }

    pub(crate) fn resolve_and_play_candidate(
        &mut self,
        candidate_id: String,
        meta: PlayTargetMeta,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.may_start_film(cx) {
            return;
        }
        let Some(client) = self.api_client() else { return };
        if let Some(TvOverlay::SourcesPicker(p)) = &mut self.overlay {
            p.resolving_id = Some(candidate_id.clone());
            p.error = None;
        }
        self.play_busy = true;
        cx.notify();

        self.opening = cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.external_resolve(&candidate_id)?.into_playable(&meta, &client)).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update_in(cx, |this, window, cx| {
                this.play_busy = false;
                match outcome {
                    Ok((entry, ext_ctx)) => {
                        this.overlay = None;
                        this.play_standalone_entry(entry, 0, ext_ctx, window, cx);
                    }
                    Err(err) => {
                        if let Some(TvOverlay::SourcesPicker(p)) = &mut this.overlay {
                            p.resolving_id = None;
                            p.error = Some(err.into());
                            cx.notify();
                        } else {
                            this.set_error(err, cx);
                        }
                    }
                }
            });
        });
    }

    pub(crate) fn open_sources_picker(&mut self, req: ExternalSearchRequest, meta: PlayTargetMeta, cx: &mut Context<Self>) {
        let target_id = meta.id.clone();
        self.open_overlay(
            TvOverlay::SourcesPicker(Box::new(TvSourcesPickerState {
                meta,
                loading: true,
                resolving_id: None,
                saving_id: None,
                result: None,
                error: None,
                notice: None,
            })),
            cx,
        );

        let Some(client) = self.api_client() else {
            if let Some(TvOverlay::SourcesPicker(p)) = &mut self.overlay {
                p.loading = false;
                p.error = Some("Local peer API unavailable.".into());
            }
            cx.notify();
            return;
        };
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_search(&req)).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update(cx, |this, cx| {
                if let Some(TvOverlay::SourcesPicker(p)) = &mut this.overlay
                    && p.meta.id == target_id
                {
                    p.loading = false;
                    match outcome {
                        Ok(r) => p.result = Some(r),
                        Err(e) => p.error = Some(e.into()),
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    pub(crate) fn save_candidate(&mut self, candidate_id: String, meta: PlayTargetMeta, home_relay: bool, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else { return };
        if let Some(TvOverlay::SourcesPicker(p)) = &mut self.overlay {
            p.saving_id = Some(candidate_id.clone());
            p.error = None;
        }
        let req = build_save_request(None, Some(candidate_id), &meta.id, &meta.title, meta.year, home_relay);
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_save(&req)).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update(cx, |this, cx| {
                match outcome {
                    Ok(saved) => {
                        let msg = if saved.target == "relay" {
                            format!("Sent \"{}\" to Home Relay.", saved.title)
                        } else {
                            format!("Queued \"{}\" to save in PearTube.", saved.title)
                        };
                        if let Some(TvOverlay::SourcesPicker(p)) = &mut this.overlay {
                            p.saving_id = None;
                            p.notice = Some(msg.clone().into());
                        }
                        this.set_notice(msg, cx);
                    }
                    Err(e) => {
                        if let Some(TvOverlay::SourcesPicker(p)) = &mut this.overlay {
                            p.saving_id = None;
                            p.error = Some(e.into());
                            cx.notify();
                        } else {
                            this.set_error(e, cx);
                        }
                    }
                }
            });
        })
        .detach();
    }

    pub(crate) fn save_active_external(&mut self, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else { return };
        let Some(ext) = self.external_ctx.as_mut() else { return };
        if !ext.can_save_to_peartube || ext.saving || ext.token.is_empty() {
            return;
        }
        ext.saving = true;
        ext.save_error = None;
        let req = build_save_request(
            Some(ext.token.clone()),
            None,
            &ext.media_id,
            &ext.title,
            ext.year,
            ext.home_relay_configured,
        );
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_save(&req)).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update(cx, |this, cx| {
                if let Some(ext) = &mut this.external_ctx {
                    ext.saving = false;
                    this.hud_until = Instant::now() + SHOW_HUD;
                    match outcome {
                        Ok(saved) => {
                            let msg = if saved.target == "relay" {
                                format!("Sent \"{}\" to Home Relay.", saved.title)
                            } else {
                                format!("Saving \"{}\" to PearTube.", saved.title)
                            };
                            ext.saved_notice = Some(msg.clone());
                            this.set_notice(msg, cx);
                        }
                        Err(e) => ext.save_error = Some(e),
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn play_local_entry(
        &mut self,
        entry: Entry,
        start_ms: u64,
        ext_ctx: Option<ExternalPlayContext>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let mode = if entry.source_kind == "external" {
            format!("external:{}", entry.source)
        } else if entry.local {
            "local".into()
        } else {
            "p2p".into()
        };
        let url = entry.stream_url.clone();
        self.open_video_player(
            VideoOpenArgs {
                url,
                origin: PlaybackOrigin::LocalOrExternal,
                mode,
                start_ms,
                ext_ctx,
                entry: Some(entry),
                cast_entry: None,
            },
            window,
            cx,
        );
    }

    pub(crate) fn video_queue_snapshot(&self) -> VideoQueueSnapshot {
        VideoQueueSnapshot::build(
            &self.video_queue,
            self.video_queue_index,
            self.video_queue_shuffle,
            &self.video_queue_label,
        )
    }

    fn reset_video_queue_state(&mut self) {
        self.video_queue.clear();
        self.video_queue_index = None;
        self.video_queue_shuffle = false;
        self.video_queue_label.clear();
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
    }

    fn prewarm_next_queued_video(&self, cx: &mut Context<Self>) {
        let Some(next) = self
            .video_queue_index
            .and_then(|idx| self.video_queue.get(idx + 1))
        else {
            return;
        };
        let VideoQueueSource::External(req, _) = &next.source else {
            return;
        };
        let Some(client) = self.api_client() else { return };
        let req = req.clone();
        cx.background_executor()
            .spawn(async move {
                let _ = run_blocking(move || client.external_prewarm(&req)).await;
            })
            .detach();
    }

    fn set_standalone_single_video_queue(&mut self, item: VideoQueueItem) {
        self.video_queue = vec![item];
        self.video_queue_index = Some(0);
        self.video_queue_shuffle = false;
        self.video_queue_label.clear();
    }

    fn expand_series_queue_from_catalog(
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
                this.prewarm_next_queued_video(cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn play_standalone_entry(
        &mut self,
        entry: Entry,
        start_ms: u64,
        ext_ctx: Option<ExternalPlayContext>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.may_start_film(cx) {
            return;
        }
        self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
        let seq = self.video_queue_play_seq;
        let ep_pos = entry
            .season
            .zip(entry.episode)
            .or_else(|| ext_ctx.as_ref().and_then(|e| e.season.zip(e.episode)));

        if let Some((season, episode)) = ep_pos {
            let imdb_id = extract_imdb_id(&entry.id)
                .or_else(|| ext_ctx.as_ref().and_then(|e| extract_imdb_id(&e.media_id)));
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
                let (items, start_idx) = build_library_series_queue(&tile, Some(&entry));
                self.video_queue = items;
                self.video_queue_index = Some(start_idx);
                self.video_queue_shuffle = false;
                self.video_queue_label = tile.title;
            } else {
                self.set_standalone_single_video_queue(VideoQueueItem::from_entry(entry.clone()));
            }
            if let Some(tt) = imdb_id
                && (ext_ctx.is_some() || self.video_queue.len() <= 1)
            {
                self.expand_series_queue_from_catalog(tt, (season, episode), Some(entry.clone()), seq, cx);
            }
        } else {
            self.set_standalone_single_video_queue(VideoQueueItem::from_entry(entry.clone()));
        }

        self.play_local_entry(entry, start_ms, ext_ctx, window, cx);
        self.prewarm_next_queued_video(cx);
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn start_video_queue(
        &mut self,
        mut items: Vec<VideoQueueItem>,
        start_idx: usize,
        shuffle: bool,
        label: String,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if items.is_empty() || !self.may_start_film(cx) {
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
        self.play_video_queue_index(idx, Some(0), window, cx);
    }

    pub(crate) fn enqueue_video_item(
        &mut self,
        item: VideoQueueItem,
        play_next: bool,
        cx: &mut Context<Self>,
    ) {
        if !self.may_start_film(cx) {
            return;
        }
        if self.video_queue.is_empty()
            && self.playback_origin == PlaybackOrigin::LocalOrExternal
            && let Some(cur) = self.active_entry.clone()
        {
            self.video_queue.push(VideoQueueItem::from_entry(cur));
            self.video_queue_index = Some(0);
            self.video_queue_shuffle = false;
            if self.video_queue_label.is_empty() {
                self.video_queue_label = "Up Next".into();
            }
        }
        let label = item.display_label();
        match self.video_queue_index {
            Some(cur) if play_next => {
                let pos = (cur + 1).min(self.video_queue.len());
                self.video_queue.insert(pos, item);
            }
            None if play_next => self.video_queue.insert(0, item),
            _ => self.video_queue.push(item),
        }
        if self.video_queue_label.is_empty() {
            self.video_queue_label = "Up Next".into();
        }
        let upcoming = self.video_queue_snapshot().upcoming_count();
        self.set_notice(
            format!(
                "{} \"{label}\" ({upcoming} in queue).",
                if play_next { "Playing next:" } else { "Queued" }
            ),
            cx,
        );
        self.prewarm_next_queued_video(cx);
    }

    pub(crate) fn play_next_in_video_queue(
        &mut self,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> bool {
        let Some(cur) = self.video_queue_index else {
            return false;
        };
        let next_idx = cur + 1;
        if next_idx >= self.video_queue.len() {
            return false;
        }
        self.play_video_queue_index(next_idx, Some(0), window, cx);
        true
    }

    pub(crate) fn play_video_queue_index(
        &mut self,
        idx: usize,
        start_ms: Option<u64>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if !self.may_start_film(cx) {
            return;
        }
        let Some(item) = self.video_queue.get(idx).cloned() else {
            return;
        };
        self.video_queue_index = Some(idx);
        let pos = start_ms.unwrap_or(0);
        match item.source {
            VideoQueueSource::Library(entry) => {
                self.video_queue_play_seq = self.video_queue_play_seq.wrapping_add(1);
                self.play_local_entry(entry, pos, None, window, cx);
                self.prewarm_next_queued_video(cx);
            }
            VideoQueueSource::External(req, meta) => {
                self.play_external_target_preserving_queue(req, meta, pos, window, cx);
            }
            VideoQueueSource::DiscoverVideo { .. } => {}
        }
    }

    pub(crate) fn remove_from_video_queue(&mut self, idx: usize, cx: &mut Context<Self>) {
        if idx >= self.video_queue.len() || self.video_queue_index == Some(idx) {
            return;
        }
        self.video_queue.remove(idx);
        if let Some(cur) = self.video_queue_index
            && idx < cur
        {
            self.video_queue_index = Some(cur - 1);
        }
        self.prewarm_next_queued_video(cx);
        cx.notify();
    }

    pub(crate) fn shuffle_upcoming_video_queue(&mut self, cx: &mut Context<Self>) {
        let start = self.video_queue_index.map_or(0, |cur| cur + 1);
        if start + 1 >= self.video_queue.len() {
            return;
        }
        fisher_yates_shuffle(&mut self.video_queue[start..], random_seed());
        self.video_queue_shuffle = true;
        self.prewarm_next_queued_video(cx);
        cx.notify();
    }

    pub(crate) fn clear_upcoming_video_queue(&mut self, cx: &mut Context<Self>) {
        match self.video_queue_index {
            Some(cur) => self.video_queue.truncate(cur + 1),
            None => self.video_queue.clear(),
        }
        self.video_queue_shuffle = false;
        cx.notify();
    }

    fn open_video_player(
        &mut self,
        args: VideoOpenArgs,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if args.origin == PlaybackOrigin::LocalOrExternal && !self.may_start_film(cx) {
            return;
        }
        self.music.pause_for_video();
        switch_film(
            self,
            |app| app.stop_playback(window),
            |app| {
                app.active_entry = args.entry;
                app.cast_entry = args.cast_entry;
            },
        );
        self.playback_origin = args.origin;
        self.play_mode = args.mode;
        self.external_ctx = args.ext_ctx;
        self.dismissed_skip_keys.clear();
        self.clear_error(cx);
        self.hud_until = Instant::now() + SHOW_HUD;
        self.last_watch_saved = Instant::now();
        self.film_saves = FilmSaves::start(args.start_ms);
        self.pending_seek_ms = (args.start_ms > 0).then_some(args.start_ms);

        let (tx, mut events) = unbounded::<Event>();
        match VideoView::open(window) {
            Ok(video) => {
                let options = PlayerOptions {
                    soundfont: soundfont::path(),
                    audio_mode: AudioOutputMode::Auto,
                    frame_rate_mode: FrameRateMode::Exact,
                    steep_dsd_filter: true,
                    ..PlayerOptions::default()
                };
                let player = if let Some(entry) = self
                    .active_entry
                    .as_ref()
                    .filter(|e| peartube::media_source::is_p2p_entry(e))
                {
                    peartube::media_source::open_player_for_entry(
                        entry,
                        video.backend(),
                        options,
                        move |event| {
                            let _ = tx.unbounded_send(event);
                        },
                    )
                } else {
                    Player::open(&args.url, video.backend(), CODECS.clone(), options, move |event| {
                        let _ = tx.unbounded_send(event);
                    })
                };
                self.player = Some(Arc::new(player));
                self.video = Some(video);
                cx.spawn_in(window, async move |this, cx| {
                    while let Some(ev) = events.next().await {
                        let ended = matches!(ev, Event::Ended);
                        if this
                            .update_in(cx, |this, window, cx| {
                                this.report_now(cx);
                                // A seek may have started the film again since the event.
                                if ended && this.player.as_ref().is_some_and(|p| p.state().ended) {
                                    this.finish_ended(window, cx);
                                }
                            })
                            .is_err()
                        {
                            break;
                        }
                    }
                })
                .detach();
            }
            Err(err) => self.set_error(err, cx),
        }
        cx.notify();
    }

    pub(crate) fn start_music_queue(&mut self, queue: Vec<TvTrackItem>, idx: usize, cx: &mut Context<Self>) {
        if let Some(mut events) = self.music.open_queue(queue, idx) {
            self.overlay = None;
            cx.spawn(async move |this, cx| {
                while let Some(ev) = events.next().await {
                    if matches!(ev, Event::Ended) {
                        let _ = this.update(cx, |this, cx| this.music_ended(cx));
                    }
                }
            })
            .detach();
            cx.notify();
        }
    }

    /// Goes to the next song, unless a seek has started this one again since
    /// its `Ended` event.
    fn music_ended(&mut self, cx: &mut Context<Self>) {
        if self.music.player.as_ref().is_some_and(|p| p.state().ended) {
            self.music_step(1, cx);
        }
    }

    pub(crate) fn music_step(&mut self, delta: isize, cx: &mut Context<Self>) {
        if let Some(mut events) = self.music.advance(delta) {
            cx.spawn(async move |this, cx| {
                while let Some(ev) = events.next().await {
                    if matches!(ev, Event::Ended) {
                        let _ = this.update(cx, |this, cx| this.music_ended(cx));
                    }
                }
            })
            .detach();
        }
        cx.notify();
    }

    fn apply_command(&mut self, cmd: ReceiverCommand, window: &mut Window, cx: &mut Context<Self>) {
        self.hud_until = Instant::now() + SHOW_HUD;
        if cmd.action == "load" {
            let Some(url) = cmd.stream_url.or(cmd.http_stream_url) else { return };
            self.overlay = None;
            self.reset_video_queue_state();
            window.focus(&self.focus, cx);
            let mode = cmd.mode.unwrap_or_else(|| "http".into());
            self.open_video_player(
                VideoOpenArgs {
                    url,
                    origin: PlaybackOrigin::Cast,
                    mode,
                    start_ms: cmd.start_position_ms,
                    ext_ctx: None,
                    entry: None,
                    cast_entry: cmd.entry,
                },
                window,
                cx,
            );
            self.report_now(cx);
            return;
        }
        if self.playback_origin != PlaybackOrigin::Cast {
            return;
        }
        match cmd.action.as_str() {
            "play" => if let Some(p) = &self.player { p.play() },
            "pause" => if let Some(p) = &self.player { p.pause() },
            "togglePlay" => if let Some(p) = &self.player {
                if p.state().playing { p.pause() } else { p.play() }
            },
            "seek" => if let (Some(p), Some(ms)) = (&self.player, cmd.position_ms) {
                p.seek(Duration::from_millis(ms));
            },
            "skip" => if let (Some(p), Some(delta)) = (&self.player, cmd.delta_ms) {
                let cur = p.state().position.as_millis() as i64;
                p.seek(Duration::from_millis((cur + delta).max(0) as u64));
            },
            "selectAudio" => if let (Some(p), Some(s)) = (&self.player, cmd.stream) {
                p.select_audio((s >= 0).then_some(s as u32));
            },
            "selectSubtitle" => if let (Some(p), Some(s)) = (&self.player, cmd.stream) {
                p.select_subtitle((s >= 0).then_some(s as u32));
            },
            "stop" => self.stop_playback(window),
            _ => {}
        }
        self.report_now(cx);
        cx.notify();
    }

    fn finish_ended(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if should_report_cast_state(self.playback_origin)
            && let Ok(w) = worker()
        {
            let payload = json!({
                "positionMs": self.state.duration.unwrap_or(self.state.position).as_millis() as u64,
                "durationMs": self.state.duration.map(|d| d.as_millis() as u64),
                "playing": false,
                "buffering": false,
                "ended": true,
            });
            cx.background_executor().spawn(async move { let _ = w.receiver_report_state(payload).await; }).detach();
        }
        if self.playback_origin == PlaybackOrigin::LocalOrExternal
            && self.play_next_in_video_queue(window, cx)
        {
            return;
        }
        self.reset_video_queue_state();
        self.stop_playback(window);
        cx.notify();
    }

    fn stop_player_and_report(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let was_cast = should_report_cast_state(self.playback_origin);
        self.reset_video_queue_state();
        self.stop_playback(window);
        if was_cast && let Ok(w) = worker() {
            let payload = json!({ "idle": true, "playing": false, "buffering": false, "ended": true, "positionMs": 0 });
            cx.background_executor().spawn(async move { let _ = w.receiver_report_state(payload).await; }).detach();
        }
        cx.notify();
    }

    fn stop_playback(&mut self, window: &mut Window) {
        window.set_background_appearance(WindowBackgroundAppearance::Opaque);
        if let Some(p) = self.player.take() {
            std::thread::spawn(move || drop(p));
        }
        self.video = None;
        self.seek = None;
        self.dragging = None;
        self.menu_open = false;
        self.pending_click = None;
        self.frame = None;
        self.transparent_applied = false;
        self.playback_origin = PlaybackOrigin::None;
        self.active_entry = None;
        self.cast_entry = None;
        self.external_ctx = None;
        self.pending_seek_ms = None;
        self.dismissed_skip_keys.clear();
        self.state = State::default();
    }

    fn tick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.music.player.is_some() {
            self.music.poll_state();
            cx.notify();
        }
        let Some(player) = &self.player else { return };
        self.state = player.state();
        if let (Some(ms), Some(_)) = (self.pending_seek_ms, self.state.duration) {
            self.pending_seek_ms = None;
            self.film_saves.seek_sent(self.state.position.as_millis() as u64);
            player.seek(Duration::from_millis(ms));
        }
        if let (None, Some(duration)) = (&self.seek, self.state.duration) {
            let seek = cx.new(|_| SliderState::new().min(0.).max(duration.as_secs_f32().max(1.)).step(1.));
            let subscription = cx.subscribe_in(&seek, window, Self::on_seek);
            self.seek = Some((seek, subscription));
        }
        if let (Some((seek, _)), None) = (&self.seek, self.dragging) {
            let at = self.state.position.as_secs_f32();
            seek.update(cx, |seek, cx| {
                if seek.value().start() != at {
                    seek.set_value(at, window, cx);
                }
            });
        }
        if self.last_reported.elapsed() >= Duration::from_millis(500) {
            self.last_reported = Instant::now();
            self.report_now(cx);
        }
        if self.playback_origin == PlaybackOrigin::LocalOrExternal
            && self.last_watch_saved.elapsed() >= save_every(self.link, &self.vault)
        {
            self.last_watch_saved = Instant::now();
            self.record_local_watch_progress(cx);
        }
        cx.notify();
    }

    fn record_local_watch_progress(&mut self, cx: &Context<Self>) {
        let Some(entry) = &self.active_entry else { return };
        let Some(dur) = self.state.duration else { return };
        let dur_ms = dur.as_millis() as u64;
        let pos_ms = self.state.position.as_millis() as u64;
        if dur_ms == 0 || !self.film_saves.is_new(pos_ms) {
            return;
        }
        let now_ms = next_row_time(now_epoch_ms(), self.watch_cleared_at, row_time(&self.watch_history, entry));
        let row = watch_row(entry, pos_ms, dur_ms, now_ms);
        if row.entry_key.is_empty() {
            return;
        }
        self.watch_history.insert(row.id.clone(), row.clone());
        save_watch_history(&DATA_DIR, &self.watch_history, &self.vault);
        if sends_history(self.link, &self.vault) {
            self.unsaved.sent(&row);
            self.saves.retain(|save| !save.is_ready());
            self.saves.push(cx.spawn(async move |this, cx| {
                let key = &row.entry_key;
                let value = json!({ "key": key, "id": row.id, "positionMs": pos_ms, "durationMs": dur_ms, "updatedAt": now_ms });
                if let Ok(w) = worker()
                    && w.account_put(&format!("watch:{key}"), value).await.is_ok()
                {
                    let _ = this.update(cx, |this, _| this.unsaved.saved(&row));
                }
            }));
        }
    }

    fn film_row_time(&self) -> Option<u64> {
        row_time(&self.watch_history, self.active_entry.as_ref()?)
    }

    fn report_now(&self, cx: &Context<Self>) {
        if !should_report_cast_state(self.playback_origin) {
            return;
        }
        let Some(player) = &self.player else { return };
        let st = player.state();
        let tracks: Vec<_> = st
            .tracks
            .iter()
            .filter(|t| matches!(t.kind, TrackKind::Audio | TrackKind::Subtitle))
            .map(|t| json!({ "stream": t.stream, "kind": if t.kind == TrackKind::Audio { "audio" } else { "subtitle" }, "codec": t.codec, "language": t.language, "title": t.title }))
            .collect();
        let chapters: Vec<_> = st
            .chapters
            .iter()
            .enumerate()
            .map(|(i, c)| json!({ "title": c.title.clone().unwrap_or_else(|| format!("Chapter {}", i + 1)), "startMs": c.start.as_millis() as u64, "endMs": c.end.map(|e| e.as_millis() as u64) }))
            .collect();
        let payload = json!({
            "positionMs": st.position.as_millis() as u64,
            "durationMs": st.duration.map(|d| d.as_millis() as u64),
            "playing": st.playing,
            "buffering": st.buffering,
            "ended": false,
            "error": st.error,
            "tracks": tracks,
            "chapters": chapters,
            "audio": st.audio.map(|s| s as i32).unwrap_or(-1),
            "subtitle": st.subtitle.map(|s| s as i32).unwrap_or(-1),
            "videoDecoder": st.video_decoder,
            "videoDynamicRange": st.video_dynamic_range,
            "videoBitDepth": st.video_bit_depth,
            "videoChroma": st.video_chroma,
            "audioOutput": st.audio_output,
            "droppedFrames": st.dropped_frames,
        });
        if let Ok(w) = worker() {
            cx.background_executor().spawn(async move { let _ = w.receiver_report_state(payload).await; }).detach();
        }
    }

    /// Goes to the place that the person chose.
    fn seek_to(&mut self, to: Duration, cx: &Context<Self>) {
        if let Some(player) = &self.player {
            player.seek(to);
            self.film_saves.person_seeked();
            self.report_now(cx);
        }
    }

    fn on_seek(&mut self, _: &Entity<SliderState>, event: &SliderEvent, _: &mut Window, cx: &mut Context<Self>) {
        self.hud_until = Instant::now() + SHOW_HUD;
        match event {
            SliderEvent::Change(at) => self.dragging = Some(at.start()),
            SliderEvent::Release(at) => {
                self.dragging = None;
                self.seek_to(Duration::from_secs_f32(at.start().max(0.)), cx);
            }
        }
        cx.notify();
    }

    // ---- Provider Settings Handlers ----

    pub(crate) fn load_external_config(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else { return };
        self.ext_loading = true;
        self.ext_error = None;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.external_get_config()).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update_in(cx, |this, window, cx| {
                this.ext_loading = false;
                match outcome {
                    Ok(cfg) => this.sync_external_config_fields(cfg, window, cx),
                    Err(err) => this.ext_error = Some(err.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn sync_external_config_fields(&mut self, cfg: ExternalConfig, window: &mut Window, cx: &mut Context<Self>) {
        self.bridge_enabled = cfg.usenet.bridge.enabled;
        if !cfg.usenet.bridge.bridge_type.is_empty() {
            self.bridge_type = cfg.usenet.bridge.bridge_type.clone();
        }
        let b_url = cfg.usenet.bridge.url.clone();
        self.bridge_url.update(cx, |i, cx| i.set_value(b_url, window, cx));
        self.torrent_enabled = cfg.torrent.enabled;
        let t_url = cfg.torrent.engine_url.clone();
        self.torrent_url.update(cx, |i, cx| i.set_value(t_url, window, cx));
        self.home_relay_enabled = cfg.home_relay.enabled;
        let hr_url = cfg.home_relay.url.clone();
        self.home_relay_url.update(cx, |i, cx| i.set_value(hr_url, window, cx));
        if !cfg.ranking.max_resolution.is_empty() {
            self.max_resolution = cfg.ranking.max_resolution.clone();
        }
        self.prefer_cached = cfg.ranking.prefer_cached;
        self.prefer_hdr = cfg.ranking.prefer_hdr;
        self.exclude_cam = cfg.ranking.exclude_cam;
        self.allow_clearnet = cfg.allow_external_over_clearnet;
        self.ext_config = Some(cfg);
    }

    fn apply_external_patch(&mut self, patch: Value, msg: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else { return };
        self.ext_busy = true;
        self.ext_error = None;
        self.ext_notice = None;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || client.external_update_config(&patch)).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update_in(cx, |this, window, cx| {
                this.ext_busy = false;
                match outcome {
                    Ok(cfg) => {
                        this.sync_external_config_fields(cfg, window, cx);
                        this.ext_notice = Some(msg.into());
                    }
                    Err(err) => this.ext_error = Some(err.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn test_external_provider(&mut self, kind: &'static str, id: Option<String>, cfg: Option<Value>, cx: &mut Context<Self>) {
        let Some(client) = self.api_client() else { return };
        self.ext_busy = true;
        self.ext_error = None;
        self.ext_notice = None;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.external_test(kind, id.as_deref(), cfg.as_ref())).await;
            let outcome = res.and_then(|r| r);
            let _ = this.update(cx, |this, cx| {
                this.ext_busy = false;
                match outcome {
                    Ok(reply) if reply.ok => {
                        let txt = if reply.detail.is_empty() { "Connection succeeded.".into() } else { format!("Test passed: {}", reply.detail) };
                        this.ext_notice = Some(txt.into());
                    }
                    Ok(reply) => {
                        let txt = if reply.detail.is_empty() { "Connection test failed.".into() } else { reply.detail };
                        this.ext_error = Some(txt.into());
                    }
                    Err(e) => this.ext_error = Some(e.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn add_debrid_provider(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let key = self.debrid_key.read(cx).value().trim().to_string();
        if key.is_empty() {
            self.ext_error = Some("Enter a Debrid API key.".into());
            cx.notify();
            return;
        }
        let name = self.debrid_name.read(cx).value().trim().to_string();
        let base_url = self.debrid_base_url.read(cx).value().trim().to_string();
        let mut list: Vec<Value> = self.ext_config.as_ref().map(|c| c.debrid.iter().map(serialize_debrid).collect()).unwrap_or_default();
        list.push(json!({
            "type": self.debrid_type,
            "name": if name.is_empty() { debrid_label(&self.debrid_type).to_string() } else { name },
            "enabled": true,
            "apiKey": key,
            "baseUrl": base_url,
        }));
        self.debrid_name.update(cx, |i, cx| i.set_value("", window, cx));
        self.debrid_key.update(cx, |i, cx| i.set_value("", window, cx));
        self.debrid_base_url.update(cx, |i, cx| i.set_value("", window, cx));
        self.apply_external_patch(json!({ "debrid": list }), "Debrid provider added.", window, cx);
    }

    pub(crate) fn remove_debrid_provider(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let list: Vec<Value> = self.ext_config.as_ref().map(|c| c.debrid.iter().filter(|d| d.id != id).map(serialize_debrid).collect()).unwrap_or_default();
        self.apply_external_patch(json!({ "debrid": list }), "Debrid provider removed.", window, cx);
    }

    pub(crate) fn add_indexer(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let url = self.indexer_url.read(cx).value().trim().to_string();
        if url.is_empty() && self.indexer_type != "nyaa" {
            self.ext_error = Some("Enter an indexer URL.".into());
            cx.notify();
            return;
        }
        let name = self.indexer_name.read(cx).value().trim().to_string();
        let key = self.indexer_key.read(cx).value().trim().to_string();
        let mut list: Vec<Value> = self.ext_config.as_ref().map(|c| c.indexers.iter().map(serialize_indexer).collect()).unwrap_or_default();
        list.push(json!({
            "type": self.indexer_type,
            "name": if name.is_empty() { indexer_label(&self.indexer_type).to_string() } else { name },
            "enabled": true,
            "url": url,
            "apiKey": key,
        }));
        self.indexer_name.update(cx, |i, cx| i.set_value("", window, cx));
        self.indexer_url.update(cx, |i, cx| i.set_value("", window, cx));
        self.indexer_key.update(cx, |i, cx| i.set_value("", window, cx));
        self.apply_external_patch(json!({ "indexers": list }), "Indexer added.", window, cx);
    }

    pub(crate) fn remove_indexer(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let list: Vec<Value> = self.ext_config.as_ref().map(|c| c.indexers.iter().filter(|i| i.id != id).map(serialize_indexer).collect()).unwrap_or_default();
        self.apply_external_patch(json!({ "indexers": list }), "Indexer removed.", window, cx);
    }

    pub(crate) fn add_usenet_server(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let host = self.usenet_host.read(cx).value().trim().to_string();
        if host.is_empty() {
            self.ext_error = Some("Enter an NNTP host.".into());
            cx.notify();
            return;
        }
        let def_port = if self.usenet_tls { 563u16 } else { 119u16 };
        let port = self.usenet_port.read(cx).value().trim().parse::<u16>().unwrap_or(def_port);
        let user = self.usenet_user.read(cx).value().trim().to_string();
        let pass = self.usenet_pass.read(cx).value().to_string();
        let mut servers: Vec<Value> = self.ext_config.as_ref().map(|c| c.usenet.servers.iter().map(serialize_usenet_server).collect()).unwrap_or_default();
        servers.push(json!({ "name": host, "enabled": true, "host": host, "port": port, "tls": self.usenet_tls, "username": user, "password": pass, "connections": 4 }));
        self.usenet_host.update(cx, |i, cx| i.set_value("", window, cx));
        self.usenet_user.update(cx, |i, cx| i.set_value("", window, cx));
        self.usenet_pass.update(cx, |i, cx| i.set_value("", window, cx));
        self.apply_external_patch(json!({ "usenet": { "servers": servers } }), "Usenet NNTP server added.", window, cx);
    }

    pub(crate) fn remove_usenet_server(&mut self, id: String, window: &mut Window, cx: &mut Context<Self>) {
        let servers: Vec<Value> = self.ext_config.as_ref().map(|c| c.usenet.servers.iter().filter(|s| s.id != id).map(serialize_usenet_server).collect()).unwrap_or_default();
        self.apply_external_patch(json!({ "usenet": { "servers": servers } }), "Usenet server removed.", window, cx);
    }

    pub(crate) fn save_usenet_bridge(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let url = self.bridge_url.read(cx).value().trim().to_string();
        let raw_key = self.bridge_key.read(cx).value().trim().to_string();
        let key = if raw_key.is_empty() { KEEP_SECRET.to_string() } else { raw_key };
        self.bridge_key.update(cx, |i, cx| i.set_value("", window, cx));
        self.apply_external_patch(json!({ "usenet": { "bridge": { "enabled": self.bridge_enabled, "type": self.bridge_type, "url": url, "apiKey": key } } }), "Usenet bridge saved.", window, cx);
    }

    pub(crate) fn save_torrent_config(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let url = self.torrent_url.read(cx).value().trim().to_string();
        self.apply_external_patch(json!({ "torrent": { "enabled": self.torrent_enabled, "engineUrl": url } }), "BitTorrent settings saved.", window, cx);
    }

    pub(crate) fn save_home_relay_config(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let url = self.home_relay_url.read(cx).value().trim().to_string();
        let raw_tok = self.home_relay_token.read(cx).value().trim().to_string();
        let tok = if raw_tok.is_empty() { KEEP_SECRET.to_string() } else { raw_tok };
        self.home_relay_token.update(cx, |i, cx| i.set_value("", window, cx));
        self.apply_external_patch(json!({ "homeRelay": { "enabled": self.home_relay_enabled, "url": url, "apiToken": tok } }), "Home Relay settings saved.", window, cx);
    }

    pub(crate) fn save_ranking_config(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.apply_external_patch(
            json!({
                "allowExternalOverClearnet": self.allow_clearnet,
                "ranking": { "maxResolution": self.max_resolution, "preferCached": self.prefer_cached, "preferHdr": self.prefer_hdr, "excludeCam": self.exclude_cam }
            }),
            "Ranking & privacy saved.",
            window,
            cx,
        );
    }

    // ---- Account Pairing, Vault & Sync Handlers ----

    pub(crate) fn start_add_device(&mut self, cx: &mut Context<Self>) {
        if let Some((_, detail)) = self.account_notice() {
            self.set_error(detail, cx);
            return;
        }
        self.pair_busy = true;
        self.pair_error = None;
        self.open_overlay(TvOverlay::PairApprove, cx);
        let name = self.receiver_name.clone();
        cx.spawn(async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.pair_start(json!({ "deviceName": name })).await,
                Err(e) => Err(e),
            };
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                match res {
                    Ok(ps) => this.pair_status = ps,
                    Err(e) => this.pair_error = Some(e.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn cancel_add_device(&mut self, cx: &mut Context<Self>) {
        self.overlay = None;
        cx.background_executor().spawn(async move {
            if let Ok(w) = worker() {
                let _ = w.pair_cancel().await;
            }
        }).detach();
        cx.notify();
    }

    pub(crate) fn approve_pairing(&mut self, request_id: String, cx: &mut Context<Self>) {
        self.pair_busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.pair_approve(&request_id).await,
                Err(e) => Err(e),
            };
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                match res {
                    Ok(_) => {
                        this.pair_status = PairStatus::default();
                        this.overlay = None;
                        this.set_notice("Device approved and linked.", cx);
                        this.refresh_account_meta(cx);
                    }
                    Err(e) => this.pair_error = Some(e.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn deny_pairing(&mut self, request_id: String, cx: &mut Context<Self>) {
        self.pair_busy = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let _ = match worker() {
                Ok(w) => w.pair_deny(&request_id).await,
                Err(e) => Err(e),
            };
            let _ = this.update(cx, |this, cx| {
                this.pair_busy = false;
                this.pair_status.pending_request = None;
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn submit_pair_join_invite(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let raw = self.pair_join_input.read(cx).value().trim().to_string();
        if raw.is_empty() {
            self.pair_error = Some("Enter a PT-… invite code or peartube://pair/… link.".into());
            cx.notify();
            return;
        }
        if !self.may_link(cx) {
            return;
        }
        let need_node = self.status.is_none();
        let linked = self.link_on_disk() == TvLink::Linked;
        let boot = if linked { self.settings.clone() } else { guest_settings(&self.settings) };
        let dev_name = self.receiver_name.clone();

        self.switch_after_saves(LINK_AGAIN, window, cx, async move |this, cx| {
            let Ok(w) = worker() else { return };
            let started = if !need_node {
                Ok(())
            } else if linked {
                w.start_with_options(&boot, None, None, true).await.map(drop)
            } else {
                w.start_guest(&boot).await.map(drop)
            };
            if let Err(err) = started {
                let _ = this.update(cx, |this, cx| {
                    this.pair_busy = false;
                    this.pair_error = Some(err.into());
                    cx.notify();
                });
                return;
            }
            let res = w.pair_join(json!({ "uri": raw, "deviceName": dev_name, "applyNow": false })).await;
            let _ = this.update_in(cx, |this, window, cx| {
                match res {
                    Ok(joined) if joined.paired && (!joined.master_seed.is_empty() || !joined.mnemonic.is_empty()) => {
                        this.pair_join_input.update(cx, |i, cx| i.set_value("", window, cx));
                        let cur_ch = this.status.as_ref().map(|s| s.channel.as_str()).unwrap_or("");
                        let reopen = should_reopen_after_pair(joined.reopen_needed, cur_ch, &joined.channel_key, false);
                        this.complete_pair_join(
                            JoinedPairCreds {
                                master_seed: joined.master_seed,
                                mnemonic: joined.mnemonic,
                                channel_key: joined.channel_key,
                                reopen,
                            },
                            window,
                            cx,
                        );
                    }
                    Ok(_) => {
                        this.pair_busy = false;
                        this.pair_error = Some("Pairing did not return account credentials.".into());
                    }
                    Err(err) => {
                        this.pair_busy = false;
                        this.pair_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        });
    }

    pub(crate) fn submit_pair_join_phrase(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let raw = self.pair_join_input.read(cx).value().trim().to_string();
        if raw.is_empty() {
            self.pair_error = Some("Enter your 12- or 24-word recovery phrase.".into());
            cx.notify();
            return;
        }
        if !self.may_link(cx) {
            return;
        }
        self.switch_after_saves(LINK_AGAIN, window, cx, async move |this, cx| {
            let res = match worker() {
                Ok(w) => w.normalize_settings(json!({ "mnemonic": raw }), false).await,
                Err(e) => Err(e),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                match res {
                    Ok(s) if !s.mnemonic.is_empty() => {
                        this.pair_join_input.update(cx, |i, cx| i.set_value("", window, cx));
                        this.complete_pair_join(
                            JoinedPairCreds {
                                master_seed: String::new(),
                                mnemonic: s.mnemonic,
                                channel_key: String::new(),
                                reopen: true,
                            },
                            window,
                            cx,
                        );
                    }
                    Ok(_) => {
                        this.pair_busy = false;
                        this.pair_error = Some("Recovery phrase must be 12 or 24 words.".into());
                    }
                    Err(e) => {
                        this.pair_busy = false;
                        this.pair_error = Some(e.into());
                    }
                }
                cx.notify();
            });
        });
    }

    /// Runs `open`, which can open another account, once the account of now has answered every save. If it does not in
    /// 15 seconds, as long as the engine waits for one save, it stays open and nothing of `open` is done: an invite
    /// code works once. The same if a save failed, but only once: `again` says so. No film of this TV plays until
    /// `open` ends. A cast can, it is never saved. Every start of an engine that runs already goes through here.
    fn switch_after_saves(
        &mut self,
        again: &'static str,
        window: &mut Window,
        cx: &mut Context<Self>,
        open: impl AsyncFnOnce(WeakEntity<Self>, &mut AsyncWindowContext) + 'static,
    ) {
        let Some(switch) = self.switch.begin() else { return self.set_notice(SWITCHING, cx) };
        self.drop_lookup();
        self.pair_busy = true;
        self.pair_error = None;
        if self.active_entry.is_some() {
            self.stop_playback(window);
        }
        let saves = std::mem::take(&mut self.saves);
        let limit = cx.background_executor().timer(Duration::from_secs(15));
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let mut refused = Some("The last position of a film is not saved yet, so nothing was changed. Try again.");
            let left = open_after_saves(saves, limit, async || {
                let opens = this.update(cx, |this, _| this.unsaved.may_switch()).unwrap_or(false);
                refused = (!opens).then_some(again);
                if opens {
                    open(this.clone(), cx).await;
                }
            })
            .await;
            if let Some(text) = refused {
                let _ = this.update(cx, |this, cx| {
                    this.saves = left;
                    this.pair_busy = false;
                    this.pair_error = Some(text.into());
                    this.set_error(text, cx);
                });
            }
            drop(switch);
        })
        .detach();
    }

    fn complete_pair_join(
        &mut self,
        creds: JoinedPairCreds,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let next = prepare_post_pair_settings(&self.settings, &creds.channel_key);
        if let Err(err) = next.save_for_vault(self.vault.configured) {
            self.pair_busy = false;
            self.pair_error = Some(err.into());
            cx.notify();
            return;
        }
        self.settings = next.clone();
        let dev_name = self.receiver_name.clone();
        let open_auth = self.open_auth;
        let vault_key = self.cached_vault_key.clone();
        let switch = self.switch.0.clone();

        cx.spawn_in(window, async move |this, cx| {
            let Ok(w) = worker() else { return };
            let mut boot = next.clone();
            if creds.master_seed.is_empty() && !creds.mnemonic.is_empty() {
                boot.mnemonic = creds.mnemonic.clone();
            }
            if creds.reopen {
                let seed_opt = (!creds.master_seed.is_empty()).then_some(creds.master_seed.as_str());
                if let Err(err) = w.start_with_options(&boot, seed_opt, vault_key.as_deref(), true).await {
                    let _ = this.update(cx, |this, cx| {
                        this.pair_busy = false;
                        this.pair_error = Some(err.into());
                        cx.notify();
                    });
                    return;
                }
                let _ = this.update(cx, |this, _| this.leave_account(load_watch_history(&DATA_DIR)));
                let _ = w.claim_device(&creds.master_seed, &creds.mnemonic, &dev_name).await;
                if let Ok(rec) = w.receiver_start(&dev_name, open_auth).await {
                    let _ = this.update_in(cx, |this, window, cx| this.on_receiver_started(rec, window, cx));
                }
            }
            let _ = this.update_in(cx, |this, window, cx| {
                this.pair_busy = false;
                this.overlay = None;
                this.link = this.link_on_disk();
                this.set_notice("TV linked — Account Sync active.", cx);
                this.refresh_library(cx);
                this.refresh_account_meta(cx);
                this.sync_from_account(window, cx);
                cx.notify();
            });
            drop(switch);
        })
        .detach();
    }

    pub(crate) fn submit_vault_passphrase(&mut self, setup_mode: bool, window: &mut Window, cx: &mut Context<Self>) {
        let pass = self.vault_pass_input.read(cx).value().to_string();
        if pass.trim().is_empty() {
            self.vault_error = Some("Enter a passphrase.".into());
            cx.notify();
            return;
        }
        if let Some((_, detail)) = self.account_notice() {
            self.vault_error = Some(detail.into());
            cx.notify();
            return;
        }
        self.vault_busy = true;
        self.vault_error = None;
        cx.notify();
        cx.spawn_in(window, async move |this, cx| {
            let Ok(w) = worker() else { return };
            let res: Result<(VaultStatus, Option<String>), String> = if setup_mode {
                w.vault_setup(json!({ "kind": "passphrase", "label": "TV Passphrase", "passphrase": pass }))
                    .await
                    .map(|r| (r.status, (!r.vmk_hex.is_empty()).then_some(r.vmk_hex)))
            } else {
                w.vault_unlock(json!({ "passphrase": pass }))
                    .await
                    .map(|r| (r.status, None))
            };
            let _ = this.update_in(cx, |this, window, cx| {
                this.vault_busy = false;
                this.vault_pass_input.update(cx, |i, cx| i.set_value("", window, cx));
                match res {
                    Ok((vs, maybe_vmk)) => {
                        if let Some(vmk) = maybe_vmk {
                            this.cached_vault_key = Some(vmk);
                        }
                        this.cached_vault_passphrase = Some(pass);
                        this.set_vault(vs);
                        this.overlay = None;
                        this.sync_from_account(window, cx);
                    }
                    Err(e) => this.vault_error = Some(e.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub(crate) fn lock_vault(&mut self, cx: &mut Context<Self>) {
        if let Some(mut vk) = self.cached_vault_key.take() {
            vk.clear();
        }
        if let Some(mut vp) = self.cached_vault_passphrase.take() {
            vp.clear();
        }
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker()
                && let Ok(vs) = w.vault_lock().await
            {
                let _ = this.update(cx, |this, cx| {
                    this.set_vault(vs);
                    cx.notify();
                });
            }
        })
        .detach();
    }

    pub(crate) fn sync_from_account(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.account_syncing {
            return;
        }
        self.account_syncing = true;
        let asked = self.accounts_left;
        let locked = self.vault.configured && self.vault.locked;
        let sent: Value = self
            .watch_history
            .values()
            .map(|w| (w.entry_key.clone(), json!({ "entryKey": w.entry_key, "updatedAt": w.updated_at })))
            .collect::<serde_json::Map<_, _>>()
            .into();
        cx.spawn_in(window, async move |this, cx| {
            let Ok(w) = worker() else { return };
            let status = w.account_sync_status().await.ok();
            let open = !locked && status.as_ref().is_some_and(|s| s.open && !s.blind_mirror);
            let state = if open { w.account_state().await.ok() } else { None };
            // Only the engine says which rows another device removed or cleared.
            let plan =
                if open { w.account_merge_plan(json!({ "watchHistory": &sent })).await.ok() } else { None };
            let _ = this.update_in(cx, |this, window, cx| {
                if this.accounts_left != asked {
                    return;
                }
                this.account_syncing = false;
                let row_before = this.film_row_time();
                if let Some(st) = status {
                    this.account_sync = st;
                }
                if let Some(plan) = plan {
                    if remove_watched(&mut this.watch_history, &plan.watch_history.remove, &sent) {
                        save_watch_history(&DATA_DIR, &this.watch_history, &this.vault);
                    }
                    if this.vault.configured {
                        remove_sealed_history(&DATA_DIR, state.as_ref(), &plan, &sent);
                    }
                    this.watch_cleared_at = plan.watch_cleared_at;
                    personal_files::delete_cleared_copies(&DATA_DIR, plan.watch_cleared_at);
                }
                if let Some(acc) = state {
                    this.apply_account_state(acc, window, cx);
                }
                if let Some(player) = &this.player {
                    let at = player.state().position.as_millis() as u64;
                    this.film_saves.account_read(row_before, this.film_row_time(), at);
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn apply_account_state(&mut self, acc: AccountState, window: &mut Window, cx: &mut Context<Self>) {
        let mut sources_to_add = Vec::new();
        let mut changed = false;
        for src in &acc.sources {
            let key = src.get("key").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
            if key.len() == 64 && !self.settings.sources.iter().any(|s| s.key.eq_ignore_ascii_case(&key)) {
                let alias = src.get("alias").and_then(Value::as_str).unwrap_or("").to_string();
                self.settings.sources.push(SourceSpec { key: key.clone(), kind: "channel".into(), alias: alias.clone() });
                sources_to_add.push((key, alias));
                changed = true;
            }
        }
        if add_account_history(&mut self.watch_history, &acc.watch_history) {
            save_watch_history(&DATA_DIR, &self.watch_history, &self.vault);
        }
        if changed {
            let _ = self.settings.save_for_vault(self.vault.configured);
        }
        if !sources_to_add.is_empty() {
            cx.spawn(async move |this, cx| {
                if let Ok(w) = worker() {
                    for (k, a) in sources_to_add {
                        let _ = w.add_source(&k, &a).await;
                    }
                    let _ = this.update(cx, |this, cx| this.refresh_library(cx));
                }
            })
            .detach();
        }
        if acc.external_config.is_some() || acc.raw.contains_key("external:config") {
            self.load_external_config(window, cx);
        }
    }

    pub(crate) fn revoke_writer(&mut self, writer: String, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker()
                && w.revoke_writer(&writer, false).await.is_ok()
            {
                let _ = this.update(cx, |this, cx| {
                    this.set_notice("Removed. If someone else has this device, they may still get back in.", cx);
                    this.refresh_account_meta(cx);
                });
            }
        })
        .detach();
    }

    pub(crate) fn apply_network_settings(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(detail) = self.unreadable_account() {
            self.set_error(detail, cx);
            return;
        }
        self.clear_error(cx);
        self.clear_notice(cx);
        self.switch_after_saves(APPLY_AGAIN, window, cx, async move |this, cx| {
            let _ = this.update_in(cx, |this, window, cx| this.restart_engine(window, cx));
        });
    }

    /// The other folder opens if this TV follows its first channel since the engine started.
    fn restart_engine(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.pair_busy = false;
        let prev_settings = self.settings.clone();
        let mut next = self.settings.clone();
        next.lan_discovery = self.net_lan;
        next.private_routing = self.net_private;
        next.p2p_only_metadata = self.net_p2p_meta;
        next.cache_max_gb = self.net_cache_gb;
        if let Err(err) = next.save_for_vault(self.vault.configured) {
            self.set_error(err, cx);
            return;
        }
        self.settings = next.clone();
        self.reset_video_queue_state();
        let name = self.receiver_name.clone();
        let open_auth = self.open_auth;
        self.link = self.link_on_disk();
        let mode = start_mode(&next, self.link);
        let vault_key = self.cached_vault_key.clone();
        let vault_pass = self.cached_vault_passphrase.clone();
        let existing_api_url = self
            .api_url
            .clone()
            .or_else(|| self.info.as_ref().and_then(|i| i.api_url.clone()));
        let switch = self.switch.0.clone();

        cx.spawn_in(window, async move |this, cx| {
            let Ok(w) = worker() else { return };
            if mode == StartMode::Account {
                match w.start_with_options(&next, None, vault_key.as_deref(), true).await {
                    Ok(st) => {
                        if vault_key.is_none()
                            && let Some(pass) = vault_pass.as_deref()
                        {
                            let _ = w.vault_unlock(json!({ "passphrase": pass })).await;
                        }
                        let vault_after = w.vault_status().await.ok();
                        let rec_res = w.receiver_start(&name, open_auth).await;
                        let _ = this.update_in(cx, |this, window, cx| {
                            if let Some(url) = st.api_url.clone().filter(|u| !u.is_empty()) {
                                this.api_url = Some(url);
                            }
                            this.status = Some(st);
                            if let Some(v) = vault_after {
                                this.set_vault(v);
                            }
                            match rec_res {
                                Ok(rec) => {
                                    this.on_receiver_started(rec, window, cx);
                                    let notice = network_apply_notice(
                                        true,
                                        this.vault.configured && this.vault.locked,
                                        &prev_settings,
                                        &next,
                                        true,
                                    );
                                    this.set_notice(notice, cx);
                                }
                                Err(err) => {
                                    this.set_error(err, cx);
                                    this.refresh_library(cx);
                                    this.refresh_account_meta(cx);
                                }
                            }
                        });
                    }
                    Err(err) => {
                        let _ = this.update(cx, |this, cx| {
                            this.account_start_failed();
                            this.set_error(err, cx);
                            this.refresh_account_meta(cx);
                        });
                    }
                }
            } else {
                let started = if mode == StartMode::Guest {
                    w.receiver_start_guest(&name, open_auth, &guest_settings(&next)).await
                } else {
                    w.receiver_start_with_options(&name, open_auth, Some(&next), vault_key.as_deref(), None).await
                };
                match started {
                    Ok(rec) => {
                        let cache_res = w.set_cache_max(u64::from(next.cache_max_gb) * 1_000_000_000).await;
                        let mut p2p_meta_applied_live = false;
                        if prev_settings.p2p_only_metadata != next.p2p_only_metadata
                            && let Some(api_url) = rec.api_url.clone().filter(|u| !u.is_empty()).or(existing_api_url)
                        {
                            let p2p_only = next.p2p_only_metadata;
                            p2p_meta_applied_live = run_blocking(move || {
                                ApiClient::local_ipc(api_url).set_meta_toggles(Some(p2p_only), None)
                            })
                            .await
                            .is_ok_and(|res| res.is_ok());
                        }
                        let notice = network_apply_notice(
                            false,
                            false,
                            &prev_settings,
                            &next,
                            p2p_meta_applied_live,
                        );
                        let _ = this.update_in(cx, |this, window, cx| {
                            this.on_receiver_started(rec, window, cx);
                            if let Err(err) = cache_res {
                                this.set_error(err, cx);
                            } else {
                                this.set_notice(notice, cx);
                            }
                        });
                    }
                    Err(err) => {
                        let _ = this.update(cx, |this, cx| {
                            this.set_error(err, cx);
                        });
                    }
                }
            }
            drop(switch);
        })
        .detach();
    }

    pub(crate) fn clear_cache(&mut self, cx: &mut Context<Self>) {
        cx.spawn(async move |this, cx| {
            if let Ok(w) = worker()
                && w.clear_cache(None).await.is_ok()
            {
                let _ = this.update(cx, |this, cx| {
                    this.set_notice("Playback cache cleared.", cx);
                    this.refresh_library(cx);
                });
            }
        })
        .detach();
    }

    // ---- D-Pad & Input Focus Guards ----

    fn any_input_focused(&self, window: &Window, cx: &App) -> bool {
        let inputs = [
            &self.search_input,
            &self.pair_join_input,
            &self.vault_pass_input,
            &self.debrid_name,
            &self.debrid_key,
            &self.debrid_base_url,
            &self.indexer_name,
            &self.indexer_url,
            &self.indexer_key,
            &self.usenet_host,
            &self.usenet_port,
            &self.usenet_user,
            &self.usenet_pass,
            &self.bridge_url,
            &self.bridge_key,
            &self.torrent_url,
            &self.home_relay_url,
            &self.home_relay_token,
        ];
        inputs.iter().any(|i| i.read(cx).focus_handle(cx).is_focused(window))
    }

    fn current_grid_bounds(&self) -> (usize, usize, usize) {
        if let Some(detail) = &self.title_detail {
            let seasons = detail.detail.as_ref().map(|d| seasons_for_episodes(&d.episodes).len()).unwrap_or(0);
            let eps = detail.detail.as_ref().map(|d| d.episodes.iter().filter(|e| e.season == detail.selected_season).count()).unwrap_or(0);
            return (4 + seasons, eps, 1);
        }
        match self.tab {
            TvTab::Home => (3, self.home_content_items().len(), 4),
            TvTab::Library => {
                let v = self.filtered_library_videos().len();
                let m = if matches!(self.lib_filter, LibraryFilter::All | LibraryFilter::Music) { self.catalog.albums.len() } else { 0 };
                (LibraryFilter::ALL.len(), v + m, 4)
            }
            TvTab::Discover => (2 + DISCOVER_LISTS.len(), self.discover_items.len(), 4),
            TvTab::Search => {
                let local_len = self.search_local_entries().len();
                let cat_len = self.search_catalog_items().len();
                let glob_len = self.search_global_hits.len().min(12);
                let ext_len = self.search_ext_result.as_ref().map_or(0, |r| r.candidates.len().min(15));
                (2, search_content_len(local_len, cat_len, glob_len, ext_len), 1)
            }
            TvTab::Providers => (1, PROVIDERS_CONTENT_LEN, 1),
            TvTab::Account => (1, ACCOUNT_CONTENT_LEN, 1),
        }
    }

    fn overlay_item_count(&self, ov: &TvOverlay) -> usize {
        match ov {
            TvOverlay::CastQr => 1,
            TvOverlay::SourcesPicker(picker) => {
                let bridge_enabled = self.ext_config.as_ref().is_some_and(|cfg| cfg.usenet.bridge.enabled);
                picker
                    .result
                    .as_ref()
                    .map_or(1, |res| build_sources_overlay_actions(res, bridge_enabled).len().max(1))
            }
            TvOverlay::PairJoin => 3,
            TvOverlay::PairApprove => {
                if self.pair_status.pending_request.is_some() { 2 } else { 1 }
            }
            TvOverlay::VaultPrompt { .. } => 2,
            TvOverlay::AlbumDetail(key) => self
                .catalog
                .albums
                .iter()
                .find(|a| a.key == *key)
                .map_or(1, |alb| 1 + alb.items.len()),
            TvOverlay::LibrarySeriesDetail(key) => self
                .catalog
                .series
                .iter()
                .find(|v| v.key == *key)
                .map_or(1, |tile| if tile.items.is_empty() { 1 } else { 2 + tile.items.len() }),
            TvOverlay::VideoQueue => {
                let up = self.video_queue_snapshot().upcoming_count();
                if up == 0 { 1 } else { 2 + up }
            }
        }
    }

    fn handle_key_down(&mut self, ev: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.any_input_focused(window, cx) {
            if ev.keystroke.key == "escape" {
                window.focus(&self.focus, cx);
                cx.notify();
            }
            return;
        }
        if ev.keystroke.key == "escape" {
            match resolve_escape_action(self.overlay.as_ref(), self.player.is_some(), self.title_detail.is_some(), self.nav.zone) {
                Some(EscapeAction::ClosePairApprove) => self.cancel_add_device(cx),
                Some(EscapeAction::CloseSourcesPicker | EscapeAction::CloseCastQr | EscapeAction::ClosePairJoin | EscapeAction::CloseVaultPrompt | EscapeAction::CloseAlbumDetail | EscapeAction::CloseLibrarySeriesDetail | EscapeAction::CloseVideoQueue) => {
                    self.overlay = None;
                    cx.notify();
                }
                Some(EscapeAction::StopPlayer) => {
                    if window.is_fullscreen() {
                        window.toggle_fullscreen();
                    } else {
                        self.stop_player_and_report(window, cx);
                    }
                }
                Some(EscapeAction::CloseTitleDetail) => {
                    self.title_detail = None;
                    cx.notify();
                }
                Some(EscapeAction::FocusTopBar) => {
                    self.nav.zone = TvFocusZone::TopBar;
                    cx.notify();
                }
                None => {}
            }
            return;
        }
        if let Some(ov) = self.overlay.clone() {
            let len = self.overlay_item_count(&ov);
            match ev.keystroke.key.as_str() {
                "left" => self.overlay_nav_idx = step_overlay_index(self.overlay_nav_idx, DpadDir::Left, len),
                "right" | "tab" => self.overlay_nav_idx = step_overlay_index(self.overlay_nav_idx, DpadDir::Right, len),
                "up" => self.overlay_nav_idx = step_overlay_index(self.overlay_nav_idx, DpadDir::Up, len),
                "down" => self.overlay_nav_idx = step_overlay_index(self.overlay_nav_idx, DpadDir::Down, len),
                "enter" => self.activate_overlay_focus(ov, window, cx),
                _ => return,
            }
            cx.notify();
            return;
        }
        if self.player.is_some() {
            return;
        }
        let (sub_len, content_len, cols) = self.current_grid_bounds();
        match ev.keystroke.key.as_str() {
            "left" => self.nav.step(DpadDir::Left, sub_len, content_len, cols),
            "right" => self.nav.step(DpadDir::Right, sub_len, content_len, cols),
            "up" => self.nav.step(DpadDir::Up, sub_len, content_len, cols),
            "down" => self.nav.step(DpadDir::Down, sub_len, content_len, cols),
            "tab" => self.nav.step(DpadDir::Right, sub_len, content_len, cols),
            "f" => window.toggle_fullscreen(),
            "enter" => self.activate_dpad_focus(window, cx),
            _ => return,
        }
        cx.notify();
    }

    fn activate_overlay_focus(&mut self, ov: TvOverlay, window: &mut Window, cx: &mut Context<Self>) {
        match ov {
            TvOverlay::CastQr => {
                self.overlay = None;
            }
            TvOverlay::SourcesPicker(picker) => {
                let Some(res) = picker.result.as_ref() else {
                    self.overlay = None;
                    return;
                };
                let bridge_enabled = self.ext_config.as_ref().is_some_and(|cfg| cfg.usenet.bridge.enabled);
                let actions = build_sources_overlay_actions(res, bridge_enabled);
                let Some(act) = actions.get(self.overlay_nav_idx).copied() else {
                    self.overlay = None;
                    return;
                };
                match act {
                    SourcesOverlayAction::LibPlay(i) => {
                        if let (Some(item), Some(client)) = (res.peartube.library.get(i).cloned(), self.api_client()) {
                            let entry = item.into_entry(&client);
                            self.overlay = None;
                            self.play_local_entry(entry, 0, None, window, cx);
                        }
                    }
                    SourcesOverlayAction::GlobPlay(i) => {
                        if let Some(hit) = res.peartube.global.get(i) {
                            let uri = hit.magnet_url.clone();
                            self.overlay = None;
                            self.open_global_uri(uri, window, cx);
                        }
                    }
                    SourcesOverlayAction::CandPlay(i) => {
                        if let Some(cand) = res.candidates.get(i) {
                            self.resolve_and_play_candidate(cand.id.clone(), picker.meta.clone(), window, cx);
                        }
                    }
                    SourcesOverlayAction::CandSave(i) => {
                        if let Some(cand) = res.candidates.get(i) {
                            self.save_candidate(cand.id.clone(), picker.meta.clone(), res.home_relay_configured, cx);
                        }
                    }
                }
            }
            TvOverlay::PairJoin => match self.overlay_nav_idx {
                0 => window.focus(&self.pair_join_input.read(cx).focus_handle(cx), cx),
                1 => self.submit_pair_join_invite(window, cx),
                _ => self.submit_pair_join_phrase(window, cx),
            },
            TvOverlay::PairApprove => {
                if let Some(pending) = self.pair_status.pending_request.clone() {
                    if self.overlay_nav_idx == 0 {
                        self.approve_pairing(pending.request_id, cx);
                    } else {
                        self.deny_pairing(pending.request_id, cx);
                    }
                } else {
                    self.cancel_add_device(cx);
                }
            }
            TvOverlay::VaultPrompt { setup_mode } => match self.overlay_nav_idx {
                0 => window.focus(&self.vault_pass_input.read(cx).focus_handle(cx), cx),
                _ => self.submit_vault_passphrase(setup_mode, window, cx),
            },
            TvOverlay::AlbumDetail(key) => {
                if let Some(album) = self.catalog.albums.iter().find(|a| a.key == key).cloned() {
                    let queue = TvTrackItem::from_album(&album);
                    if self.overlay_nav_idx == 0 {
                        self.start_music_queue(queue, 0, cx);
                    } else {
                        let track_idx = self.overlay_nav_idx - 1;
                        if track_idx < queue.len() {
                            self.start_music_queue(queue, track_idx, cx);
                        }
                    }
                } else {
                    self.overlay = None;
                }
            }
            TvOverlay::LibrarySeriesDetail(key) => {
                if let Some(tile) = self.catalog.series.iter().find(|v| v.key == key).cloned() {
                    if tile.items.is_empty() {
                        self.overlay = None;
                    } else if self.overlay_nav_idx == 0 {
                        let (items, start_idx) = build_library_series_queue(&tile, None);
                        self.overlay = None;
                        if !items.is_empty() {
                            self.start_video_queue(items, start_idx, false, tile.title.clone(), window, cx);
                        }
                    } else if self.overlay_nav_idx == 1 {
                        let (items, _) = build_library_series_queue(&tile, None);
                        self.overlay = None;
                        if !items.is_empty() {
                            let lbl = format!("{} (Shuffled)", tile.title);
                            self.start_video_queue(items, 0, true, lbl, window, cx);
                        }
                    } else if let Some(item) = tile.items.get(self.overlay_nav_idx - 2) {
                        let entry = item.entry.clone();
                        let (items, start_idx) = build_library_series_queue(&tile, Some(&entry));
                        self.overlay = None;
                        if !items.is_empty() {
                            self.start_video_queue(items, start_idx, false, tile.title.clone(), window, cx);
                        } else {
                            self.play_standalone_entry(entry, 0, None, window, cx);
                        }
                    }
                } else {
                    self.overlay = None;
                }
            }
            TvOverlay::VideoQueue => {
                let snap = self.video_queue_snapshot();
                if snap.upcoming.is_empty() {
                    self.overlay = None;
                } else if self.overlay_nav_idx == 0 {
                    self.shuffle_upcoming_video_queue(cx);
                } else if self.overlay_nav_idx == 1 {
                    self.clear_upcoming_video_queue(cx);
                } else if let Some(row) = snap.upcoming.get(self.overlay_nav_idx - 2) {
                    let q_idx = row.index;
                    self.overlay = None;
                    self.play_video_queue_index(q_idx, Some(0), window, cx);
                }
            }
        }
    }

    fn activate_dpad_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.nav.zone {
            TvFocusZone::TopBar => {
                if self.nav.top_idx == DpadNavState::CAST_PILL_IDX {
                    self.open_overlay(TvOverlay::CastQr, cx);
                } else if let Some(tab) = TvTab::from_index(self.nav.top_idx) {
                    self.select_tab(tab, cx);
                }
            }
            TvFocusZone::SubBar => self.activate_subbar_focus(window, cx),
            TvFocusZone::Content => self.activate_content_focus(window, cx),
        }
    }

    fn activate_subbar_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.title_detail.is_some() {
            self.activate_title_detail_subbar(window, cx);
            return;
        }
        match self.tab {
            TvTab::Home => match self.nav.sub_idx {
                0 => self.select_tab(TvTab::Discover, cx),
                1 => self.open_overlay(TvOverlay::CastQr, cx),
                _ => self.select_tab(TvTab::Account, cx),
            },
            TvTab::Library => {
                if let Some(f) = LibraryFilter::ALL.get(self.nav.sub_idx).copied() {
                    self.lib_filter = f;
                    self.nav.content_idx = 0;
                }
            }
            TvTab::Discover => match self.nav.sub_idx {
                0 => self.load_discover("movie".into(), self.discover_list.clone(), cx),
                1 => self.load_discover("series".into(), self.discover_list.clone(), cx),
                idx => if let Some((id, _)) = DISCOVER_LISTS.get(idx.saturating_sub(2)) {
                    self.load_discover(self.discover_type.clone(), (*id).into(), cx);
                }
            },
            TvTab::Search => match self.nav.sub_idx {
                0 => window.focus(&self.search_input.read(cx).focus_handle(cx), cx),
                _ => self.submit_unified_search(window, cx),
            },
            TvTab::Providers => self.load_external_config(window, cx),
            TvTab::Account => self.sync_from_account(window, cx),
        }
    }

    fn activate_title_detail_subbar(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(detail) = self.title_detail.clone() else { return };
        let title = detail.detail.as_ref().map(|d| d.title.clone()).unwrap_or(detail.fallback_title);
        let year = detail.detail.as_ref().and_then(|d| d.year).or(detail.fallback_year);
        let is_series = detail.detail.as_ref().map(|d| d.media_type == "series").unwrap_or(detail.media_type == "series");
        let (req, meta) = if is_series {
            let (s, e) = first_episode_for_season(detail.detail.as_ref(), detail.selected_season);
            (
                ExternalSearchRequest::for_episode(&detail.imdb_id, &title, year, s, e),
                PlayTargetMeta { id: format!("imdb:{}:s{s:02}e{e:02}", detail.imdb_id), title, year, season: Some(s), episode: Some(e) },
            )
        } else {
            (ExternalSearchRequest::for_movie(&detail.imdb_id, &title, year), PlayTargetMeta { id: format!("imdb:{}", detail.imdb_id), title, year, season: None, episode: None })
        };
        match self.nav.sub_idx {
            0 => {
                if is_series && let Some(d) = &detail.detail && !d.episodes.is_empty() {
                    let (s, e) = first_episode_for_season(Some(d), detail.selected_season);
                    let (items, start_idx) = build_catalog_series_queue(d, None, Some((s, e)));
                    if !items.is_empty() {
                        self.start_video_queue(items, start_idx, false, d.title.clone(), window, cx);
                        return;
                    }
                }
                self.play_external_target(req, meta, window, cx);
            }
            1 => {
                if is_series {
                    if let Some(d) = &detail.detail && !d.episodes.is_empty() {
                        let (items, _) = build_catalog_series_queue(d, None, None);
                        if !items.is_empty() {
                            let lbl = format!("{} (Shuffled)", d.title);
                            self.start_video_queue(items, 0, true, lbl, window, cx);
                        }
                    }
                } else {
                    self.enqueue_video_item(VideoQueueItem::from_external(req, meta, None), false, cx);
                }
            }
            2 => self.open_sources_picker(req, meta, cx),
            3 => self.title_detail = None,
            idx => if let Some(d) = &mut self.title_detail
                && let Some(cat) = &d.detail
                && let Some(season) = seasons_for_episodes(&cat.episodes).get(idx.saturating_sub(4)).copied()
            {
                d.selected_season = season;
                self.nav.content_idx = 0;
            },
        }
    }

    fn activate_content_focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(detail) = self.title_detail.clone() {
            let eps: Vec<_> = detail.detail.as_ref().map(|d| d.episodes.iter().filter(|e| e.season == detail.selected_season).cloned().collect()).unwrap_or_default();
            if let Some(ep) = eps.get(self.nav.content_idx).cloned() {
                if let Some(d) = &detail.detail {
                    let (items, start_idx) = build_catalog_series_queue(d, None, Some((ep.season, ep.episode)));
                    if !items.is_empty() {
                        self.start_video_queue(items, start_idx, false, d.title.clone(), window, cx);
                        return;
                    }
                }
                let title = detail.detail.as_ref().map(|d| d.title.clone()).unwrap_or_else(|| detail.fallback_title.clone());
                let year = detail.detail.as_ref().and_then(|d| d.year).or(detail.fallback_year);
                let req = ExternalSearchRequest::for_episode(&detail.imdb_id, &title, year, ep.season, ep.episode);
                let meta = PlayTargetMeta { id: format!("imdb:{}:s{:02}e{:02}", detail.imdb_id, ep.season, ep.episode), title, year, season: Some(ep.season), episode: Some(ep.episode) };
                self.play_external_target(req, meta, window, cx);
            }
            return;
        }
        match self.tab {
            TvTab::Home => {
                if let Some(item) = self.home_content_items().get(self.nav.content_idx) {
                    match item {
                        HomeCardItem::Video(v) => self.open_video_tile(v, window, cx),
                        HomeCardItem::Album(a) => self.open_overlay(TvOverlay::AlbumDetail(a.key.clone()), cx),
                        HomeCardItem::Catalog(c) => self.open_catalog_title(c, cx),
                    }
                }
            }
            TvTab::Library => {
                let videos = self.filtered_library_videos();
                if let Some(v) = videos.get(self.nav.content_idx) {
                    self.open_video_tile(v, window, cx);
                } else if let Some(a) = self.catalog.albums.get(self.nav.content_idx.saturating_sub(videos.len())) {
                    self.open_overlay(TvOverlay::AlbumDetail(a.key.clone()), cx);
                }
            }
            TvTab::Discover => {
                if let Some(item) = self.discover_items.get(self.nav.content_idx).cloned() {
                    self.open_catalog_title(&item, cx);
                }
            }
            TvTab::Search => {
                let local_entries = self.search_local_entries();
                let cat_items = self.search_catalog_items();
                let glob_len = self.search_global_hits.len().min(12);
                let ext_len = self.search_ext_result.as_ref().map_or(0, |r| r.candidates.len().min(15));
                match resolve_search_content_slot(
                    self.nav.content_idx,
                    local_entries.len(),
                    cat_items.len(),
                    glob_len,
                    ext_len,
                ) {
                    Some(SearchContentSlot::Local(i)) => {
                        if let Some(entry) = local_entries.get(i).cloned() {
                            self.play_local_entry(entry, 0, None, window, cx);
                        }
                    }
                    Some(SearchContentSlot::Catalog(i)) => {
                        if let Some(item) = cat_items.get(i) {
                            self.open_catalog_title(item, cx);
                        }
                    }
                    Some(SearchContentSlot::Global(i)) => {
                        if let Some(hit) = self.search_global_hits.get(i) {
                            self.open_global_uri(hit.magnet_url.clone(), window, cx);
                        }
                    }
                    Some(SearchContentSlot::External(i)) => {
                        if let Some(cand) = self.search_ext_result.as_ref().and_then(|r| r.candidates.get(i)).cloned() {
                            let meta = PlayTargetMeta {
                                id: canonical_media_id(&cand.id),
                                title: cand.title.clone(),
                                year: None,
                                season: None,
                                episode: None,
                            };
                            self.resolve_and_play_candidate(cand.id, meta, window, cx);
                        }
                    }
                    None => {}
                }
            }
            TvTab::Providers => match self.nav.content_idx {
                0 => self.add_debrid_provider(window, cx),
                1 => self.add_indexer(window, cx),
                2 => self.add_usenet_server(window, cx),
                3 => self.save_usenet_bridge(window, cx),
                4 => {
                    let url = self.torrent_url.read(cx).value().trim().to_string();
                    self.test_external_provider("torrent", None, Some(json!({ "enabled": true, "engineUrl": url })), cx);
                }
                5 => self.save_torrent_config(window, cx),
                6 => {
                    let url = self.home_relay_url.read(cx).value().trim().to_string();
                    let tok = self.home_relay_token.read(cx).value().trim().to_string();
                    let cfg = build_home_relay_test_config(&url, &tok);
                    self.test_external_provider("homeRelay", None, Some(cfg), cx);
                }
                7 => self.save_home_relay_config(window, cx),
                8 => self.save_ranking_config(window, cx),
                _ => {}
            },
            TvTab::Account => match self.nav.content_idx {
                0 => {
                    self.pair_error = None;
                    if !self.link.can_link() {
                        return;
                    }
                    self.open_overlay(TvOverlay::PairJoin, cx);
                    window.focus(&self.pair_join_input.read(cx).focus_handle(cx), cx);
                }
                1 => self.start_add_device(cx),
                2 => {
                    if !self.vault.configured {
                        self.vault_error = None;
                        self.open_overlay(TvOverlay::VaultPrompt { setup_mode: true }, cx);
                        window.focus(&self.vault_pass_input.read(cx).focus_handle(cx), cx);
                    } else if self.vault.locked {
                        self.vault_error = None;
                        self.open_overlay(TvOverlay::VaultPrompt { setup_mode: false }, cx);
                        window.focus(&self.vault_pass_input.read(cx).focus_handle(cx), cx);
                    } else {
                        self.lock_vault(cx);
                    }
                }
                3 => self.net_lan = !self.net_lan,
                4 => self.net_private = !self.net_private,
                5 => self.net_p2p_meta = !self.net_p2p_meta,
                6 => self.net_cache_gb = self.net_cache_gb.saturating_sub(1).max(1),
                7 => self.net_cache_gb = (self.net_cache_gb + 5).min(500),
                8 => self.clear_cache(cx),
                9 => self.apply_network_settings(window, cx),
                _ => {}
            },
        }
    }

    // ---- Video Player HUD & Menus ----

    fn track_menu(&self, kind: TrackKind, button: Button, cx: &mut Context<Self>) -> Option<impl IntoElement + use<>> {
        let player = Arc::downgrade(self.player.as_ref()?);
        let tracks: Vec<Track> = self.state.tracks.iter().filter(|t| t.kind == kind).cloned().collect();
        if tracks.is_empty() {
            return None;
        }
        let current = if kind == TrackKind::Audio { self.state.audio } else { self.state.subtitle };
        let mut items: Vec<(String, Option<u32>, bool)> = Vec::new();
        if kind == TrackKind::Subtitle {
            items.push(("Subtitles Off".into(), None, current.is_none()));
        }
        items.extend(tracks.iter().map(|t| (track_label(t), Some(t.stream), current == Some(t.stream))));
        let this_click = cx.entity().downgrade();
        let this_open = cx.entity().downgrade();
        let menu = button.dropdown_menu(move |menu, _, _| {
            items.iter().fold(menu, |menu, (lbl, stream, selected)| {
                let (player, stream, this_click) = (player.clone(), *stream, this_click.clone());
                menu.item(PopupMenuItem::new(lbl.clone()).checked(*selected).on_click(move |_, _, cx| {
                    if let Some(player) = player.upgrade() {
                        if kind == TrackKind::Audio { player.select_audio(stream) } else { player.select_subtitle(stream) }
                    }
                    let _ = this_click.update(cx, |this, cx| {
                        this.report_now(cx);
                        cx.notify();
                    });
                }))
            })
        });
        Some(menu.anchor(Anchor::BottomRight).on_open_change(move |open, _, cx| {
            let _ = this_open.update(cx, |this, cx| {
                this.menu_open = *open;
                this.hud_until = Instant::now() + SHOW_HUD;
                cx.notify();
            });
        }))
    }

    fn toggle_fullscreen_smooth(&mut self, window: &mut Window) {
        if self.last_fullscreen_at.is_some_and(|t| t.elapsed() < FULLSCREEN_COOLDOWN) {
            return;
        }
        self.last_fullscreen_at = Some(Instant::now());
        window.toggle_fullscreen();
    }

    fn place(&mut self, bounds: Bounds<Pixels>, window: &mut Window) {
        if self.frame != Some(bounds) {
            self.frame = Some(bounds);
            if let Some(video) = &self.video {
                let [x, y, w, h] = [bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height].map(|p| f64::from(f32::from(p)));
                video.set_frame([x, y, w, h]);
            }
        }
        if self.video.is_some() && !self.transparent_applied {
            self.transparent_applied = true;
            window.set_background_appearance(WindowBackgroundAppearance::Transparent);
        }
    }

    fn active_skip_prompt(&self) -> Option<SkipPrompt> {
        if self.state.error.is_some() || self.overlay.is_some() {
            return None;
        }
        let duration_ms = self.state.duration.map(|d| d.as_millis() as u64).unwrap_or(0);
        if duration_ms == 0 {
            return None;
        }
        let position_ms = self.state.position.as_millis() as u64;
        let chapters = normalize_chapters(&self.state.chapters, &[], duration_ms);
        let is_episode = self.active_entry.as_ref().is_some_and(|e| e.season.is_some())
            || self.external_ctx.as_ref().is_some_and(|e| e.season.is_some());
        let queue_snap = self.video_queue_snapshot();
        let has_next = self.playback_origin == PlaybackOrigin::LocalOrExternal && queue_snap.has_next();
        let next_title = queue_snap.next_item().map(|n| n.title.as_str());

        if let Some(prompt) = detect_skip_intro_prompt(position_ms, duration_ms, &chapters, is_episode)
            && !self.dismissed_skip_keys.contains(&prompt.key)
        {
            return Some(prompt);
        }
        if let Some(prompt) = detect_skip_credits_or_next_prompt(
            position_ms,
            duration_ms,
            &chapters,
            is_episode,
            false,
            has_next,
            next_title,
        ) && !self.dismissed_skip_keys.contains(&prompt.key)
        {
            return Some(prompt);
        }
        None
    }

    fn render_tv_skip_prompt_pill(&self, prompt: SkipPrompt, cx: &mut Context<Self>) -> impl IntoElement {
        let action_key = prompt.key.clone();
        let dismiss_key = prompt.key.clone();
        let action_is_next = prompt.action_is_next;
        let target_ms = prompt.target_ms;
        let next_caption = if action_is_next {
            self.video_queue_snapshot().next_item().map(|n| {
                if n.subtitle.is_empty() {
                    n.title.clone()
                } else {
                    format!("{} · {}", n.subtitle, n.title)
                }
            })
        } else {
            None
        };

        h_flex()
            .id("tv-skip-prompt-pill")
            .absolute()
            .right(px(28.))
            .bottom(px(124.))
            .items_center()
            .gap_2()
            .px_3p5()
            .py_2()
            .rounded(px(14.))
            .bg(hsla(224. / 360., 0.34, 0.08, 0.92))
            .border_1()
            .border_color(crate::theme::over_video_edge())
            .shadow_xl()
            .text_color(white())
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .when_some(next_caption, |pill, caption| {
                pill.child(
                    div()
                        .max_w(px(240.))
                        .truncate()
                        .text_xs()
                        .text_color(hsla(0., 0., 1., 0.7))
                        .child(caption),
                )
            })
            .child(
                Button::new("tv-skip-prompt-action")
                    .primary()
                    .small()
                    .icon(Icon::new(Lucide::SkipForward))
                    .label(prompt.label)
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.dismissed_skip_keys.insert(action_key.clone());
                        if action_is_next {
                            this.play_next_in_video_queue(window, cx);
                        } else if let Some(ms) = target_ms {
                            this.seek_to(Duration::from_millis(ms), cx);
                        }
                        cx.notify();
                    })),
            )
            .when(action_is_next, |pill| {
                pill.child(
                    Button::new("tv-skip-prompt-dismiss")
                        .ghost()
                        .xsmall()
                        .icon(IconName::Close)
                        .tooltip("Stay on this video")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.dismissed_skip_keys.insert(dismiss_key.clone());
                            cx.notify();
                        })),
                )
            })
    }

    fn render_player_view(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let playing = self.state.playing;
        let has_save_error = self.external_ctx.as_ref().is_some_and(|e| e.save_error.is_some());
        let has_error = self.error.is_some();
        let show_hud = player_hud_should_show(
            playing,
            self.dragging.is_some(),
            self.menu_open,
            Instant::now() < self.hud_until,
            has_save_error,
            has_error,
        );
        let busy = self.state.buffering && self.state.error.is_none();
        let (placer, mover) = (cx.entity().downgrade(), cx.entity().downgrade());
        let modal_open = self.overlay.is_some();
        let skip_prompt = self.active_skip_prompt();
        if let Some(video) = &self.video {
            video.set_overlay_visible(show_hud || busy || modal_open || skip_prompt.is_some());
        }

        v_flex()
            .size_full()
            .when(!modal_open, |el| {
                el.key_context(PLAYER_CONTEXT)
                    .on_action(cx.listener(|this, _: &TogglePlay, _, cx| {
                        this.hud_until = Instant::now() + SHOW_HUD;
                        if let Some(p) = &this.player {
                            if p.state().playing { p.pause() } else { p.play() }
                            this.report_now(cx);
                        }
                        cx.notify();
                    }))
                    .on_action(cx.listener(|this, _: &ActivateSkipPrompt, window, cx| {
                        let Some(prompt) = this.active_skip_prompt() else {
                            return;
                        };
                        this.dismissed_skip_keys.insert(prompt.key);
                        if prompt.action_is_next {
                            this.play_next_in_video_queue(window, cx);
                        } else if let Some(ms) = prompt.target_ms {
                            this.seek_to(Duration::from_millis(ms), cx);
                        }
                        cx.notify();
                    }))
                    .on_action(cx.listener(|this, _: &SkipBack, _, cx| {
                        this.hud_until = Instant::now() + SHOW_HUD;
                        if let Some(p) = &this.player {
                            this.seek_to(p.state().position.saturating_sub(SKIP), cx);
                        }
                        cx.notify();
                    }))
                    .on_action(cx.listener(|this, _: &SkipForward, _, cx| {
                        this.hud_until = Instant::now() + SHOW_HUD;
                        if let (Some(p), Some(dur)) = (&this.player, this.state.duration) {
                            this.seek_to((p.state().position + SKIP).min(dur), cx);
                        }
                        cx.notify();
                    }))
                    .on_action(cx.listener(|_, _: &ToggleFullscreen, window, _| window.toggle_fullscreen()))
                    .on_action(cx.listener(|this, _: &StopPlayer, window, cx| {
                        if let Some(prompt) = this.active_skip_prompt() {
                            this.dismissed_skip_keys.insert(prompt.key);
                            cx.notify();
                        } else if window.is_fullscreen() {
                            window.toggle_fullscreen();
                        } else {
                            this.stop_player_and_report(window, cx);
                        }
                    }))
            })
            .child(
                div()
                    .id("tv-video-stage")
                    .relative()
                    .size_full()
                    .on_mouse_down(MouseButton::Left, cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                        this.focus.focus(window, cx);
                        if ev.click_count == 2 {
                            this.pending_click = None;
                            this.toggle_fullscreen_smooth(window);
                        } else if ev.click_count == 1 {
                            let wait = VideoView::double_click_interval();
                            this.pending_click = Some(cx.spawn_in(window, async move |this, cx| {
                                cx.background_executor().timer(wait).await;
                                let _ = this.update(cx, |this, cx| {
                                    this.pending_click = None;
                                    this.hud_until = Instant::now() + SHOW_HUD;
                                    if let Some(p) = &this.player {
                                        if p.state().playing { p.pause() } else { p.play() }
                                        this.report_now(cx);
                                    }
                                    cx.notify();
                                });
                            }));
                        }
                    }))
                    .child(
                        canvas(
                            move |bounds, window, cx| { let _ = placer.update(cx, |this, _| this.place(bounds, window)); },
                            move |bounds, _, window, _| {
                                window.on_mouse_event(move |event: &MouseMoveEvent, phase, _, cx| {
                                    if phase == DispatchPhase::Bubble && bounds.contains(&event.position) {
                                        let _ = mover.update(cx, |this, cx| {
                                            this.hud_until = Instant::now() + SHOW_HUD;
                                            cx.notify();
                                        });
                                    }
                                });
                            },
                        )
                        .absolute()
                        .size_full(),
                    )
                    .when(busy, |d| d.child(div().absolute().inset_0().flex().items_center().justify_center().child(Spinner::new().large().color(white()))))
                    .when(show_hud, |d| d.child(self.render_player_hud(window.is_fullscreen(), cx)))
                    .when_some(skip_prompt, |d, prompt| d.child(self.render_tv_skip_prompt_pill(prompt, cx))),
            )
    }

    fn render_player_hud(&self, fullscreen: bool, cx: &mut Context<Self>) -> Div {
        let title = self
            .cast_entry
            .as_ref()
            .map(|e| e.title.clone())
            .or_else(|| self.active_entry.as_ref().map(|e| e.title.clone()))
            .unwrap_or_else(|| "PearTube TV".into());
        let badge = if self.playback_origin == PlaybackOrigin::Cast {
            format!("CAST · {}", self.play_mode.to_uppercase())
        } else {
            self.play_mode.to_uppercase()
        };
        let at_pos = self.dragging.map(|s| Duration::from_secs_f32(s.max(0.))).unwrap_or(self.state.position);
        let time_txt = match self.state.duration {
            Some(dur) => format!("{} / {}", clock(at_pos), clock(dur)),
            None => "Buffering…".into(),
        };
        let seek_slider = self.seek.as_ref().map(|(s, _)| s.clone());
        let audio_menu = self.track_menu(TrackKind::Audio, Button::new("tv-audio").ghost().small().label("Audio"), cx);
        let sub_menu = self.track_menu(TrackKind::Subtitle, Button::new("tv-subs").ghost().small().label("Subtitles"), cx);

        v_flex()
            .absolute()
            .inset_0()
            .justify_between()
            .p_6()
            .text_color(white())
            .child(self.render_player_hud_top(&title, &badge, cx))
            .child(
                v_flex()
                    .gap_2p5()
                    .p_4()
                    .rounded(px(16.))
                    .bg(hsla(0., 0., 0., 0.78))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .when_some(seek_slider, |d, seek| d.child(Slider::new(&seek)))
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_3()
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_2()
                                    .child(Button::new("tv-play").primary().small().label(if self.state.playing { "Pause" } else { "Play" }).on_click(cx.listener(|this, _, _, cx| {
                                        this.hud_until = Instant::now() + SHOW_HUD;
                                        if let Some(p) = &this.player {
                                            if p.state().playing { p.pause() } else { p.play() }
                                            this.report_now(cx);
                                        }
                                        cx.notify();
                                    })))
                                    .child(Button::new("tv-back-10").ghost().small().label("-10s").on_click(cx.listener(|this, _, _, cx| {
                                        this.hud_until = Instant::now() + SHOW_HUD;
                                        if let Some(p) = &this.player { this.seek_to(p.state().position.saturating_sub(SKIP), cx); }
                                        cx.notify();
                                    })))
                                    .child(Button::new("tv-fwd-10").ghost().small().label("+10s").on_click(cx.listener(|this, _, _, cx| {
                                        this.hud_until = Instant::now() + SHOW_HUD;
                                        if let (Some(p), Some(dur)) = (&this.player, this.state.duration) { this.seek_to((p.state().position + SKIP).min(dur), cx); }
                                        cx.notify();
                                    })))
                                    .child(div().ml_2().text_sm().child(time_txt)),
                            )
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_2()
                                    .when_some(audio_menu, |d, m| d.child(m))
                                    .when_some(sub_menu, |d, m| d.child(m))
                                    .child(Button::new("tv-stop").ghost().small().label("Back").on_click(cx.listener(|this, _, window, cx| {
                                        this.stop_player_and_report(window, cx);
                                    })))
                                    .child(Button::new("tv-fs").ghost().small().icon(if fullscreen { IconName::Minimize } else { IconName::Maximize }).on_click(cx.listener(|_, _, window, _| window.toggle_fullscreen()))),
                            ),
                    ),
            )
    }

    fn render_player_hud_top(&self, title: &str, badge: &str, cx: &mut Context<Self>) -> Div {
        let is_local_or_ext = self.playback_origin == PlaybackOrigin::LocalOrExternal;
        let show_sources = is_local_or_ext && self.active_entry.is_some();
        let queue_snap = self.video_queue_snapshot();
        let show_next = is_local_or_ext && queue_snap.has_next();
        let show_queue = is_local_or_ext && (queue_snap.has_next() || queue_snap.shuffle || !self.video_queue.is_empty());
        let queue_btn_label = if queue_snap.upcoming_count() > 0 {
            format!("Queue ({})", queue_snap.upcoming_count())
        } else {
            "Queue".into()
        };
        let next_btn_label = queue_snap
            .next_item()
            .map(|n| {
                if n.subtitle.is_empty() {
                    format!("Next: {}", n.title)
                } else {
                    format!("Next: {}", n.subtitle)
                }
            })
            .unwrap_or_else(|| "Next".into());
        let save_err = self.external_ctx.as_ref().and_then(|e| e.save_error.clone());
        v_flex()
            .gap_2()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .p_3p5()
                    .rounded(px(14.))
                    .bg(hsla(0., 0., 0., 0.72))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .child(div().text_xl().font_weight(FontWeight::BOLD).truncate().child(title.to_string()))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .when(show_next, |row| {
                                row.child(Button::new("tv-hud-next").ghost().small().disabled(self.play_busy).label(next_btn_label).on_click(cx.listener(|this, _, window, cx| {
                                    this.hud_until = Instant::now() + SHOW_HUD;
                                    this.play_next_in_video_queue(window, cx);
                                })))
                            })
                            .when(show_queue, |row| {
                                row.child(Button::new("tv-hud-queue").ghost().small().label(queue_btn_label).on_click(cx.listener(|this, _, _, cx| {
                                    this.hud_until = Instant::now() + SHOW_HUD;
                                    this.open_overlay(TvOverlay::VideoQueue, cx);
                                })))
                            })
                            .when_some(self.external_ctx.as_ref().filter(|e| e.can_save_to_peartube), |row, ext| {
                                let saved = ext.saved_notice.is_some();
                                let lbl = if ext.saving { "Saving…" } else if saved { if ext.home_relay_configured { "Sent to Home Relay" } else { "Saved" } } else if ext.home_relay_configured { "Save to Home Relay" } else { "Save to PearTube" };
                                let btn = Button::new("tv-hud-save").small().disabled(ext.saving || saved).label(lbl);
                                let btn = if saved { btn.ghost() } else { btn.primary() };
                                row.child(btn.on_click(cx.listener(|this, _, _, cx| this.save_active_external(cx))))
                            })
                            .when(show_sources, |row| {
                                row.child(Button::new("tv-hud-sources").ghost().small().label("Sources").on_click(cx.listener(|this, _, _, cx| {
                                    if let Some(entry) = &this.active_entry {
                                        let meta = crate::receiver_state::entry_target_meta(entry);
                                        let req = ExternalSearchRequest { id: Some(meta.id.clone()), title: Some(meta.title.clone()), query: Some(meta.title.clone()), season: meta.season, episode: meta.episode, ..Default::default() };
                                        this.open_sources_picker(req, meta, cx);
                                    }
                                })))
                            })
                            .child(div().px_3().py_1().rounded(px(99.)).bg(hsla(142. / 360., 0.7, 0.4, 0.25)).text_xs().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child(badge.to_string())),
                    ),
            )
            .when_some(self.error.clone(), |col, err| {
                col.child(
                    h_flex()
                        .px_3p5()
                        .py_2()
                        .rounded(px(10.))
                        .bg(hsla(0., 0.65, 0.25, 0.88))
                        .border_1()
                        .border_color(rgb(DANGER))
                        .justify_between()
                        .items_center()
                        .gap_3()
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DANGER)).child(err))
                        .child(Button::new("tv-hud-err-dismiss").ghost().small().label("Dismiss").on_click(cx.listener(|this, _, _, cx| {
                            this.clear_error(cx);
                        }))),
                )
            })
            .when_some(save_err, |col, err| {
                col.child(
                    h_flex()
                        .px_3p5()
                        .py_2()
                        .rounded(px(10.))
                        .bg(hsla(0., 0.65, 0.25, 0.88))
                        .border_1()
                        .border_color(rgb(DANGER))
                        .justify_between()
                        .items_center()
                        .gap_3()
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DANGER)).child(format!("Save failed: {err}")))
                        .child(Button::new("tv-hud-save-err-dismiss").ghost().small().label("Dismiss").on_click(cx.listener(|this, _, _, cx| {
                            if let Some(ext) = &mut this.external_ctx {
                                ext.save_error = None;
                            }
                            cx.notify();
                        }))),
                )
            })
    }
}

impl Render for TvReceiverApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.pending_cmds.is_empty() {
            let cmds = std::mem::take(&mut self.pending_cmds);
            for cmd in cmds {
                self.apply_command(cmd, window, cx);
            }
        }
        let has_player = self.player.is_some();

        div()
            .relative()
            .size_full()
            .when(!has_player, |el| el.bg(rgb(BG)))
            .text_color(rgb(INK))
            .track_focus(&self.focus)
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, window, cx| {
                this.handle_key_down(ev, window, cx);
            }))
            .child(if has_player {
                self.render_player_view(window, cx).into_any_element()
            } else {
                v_flex()
                    .size_full()
                    .child(self.render_top_bar(cx))
                    .when_some(self.error.clone(), |col, msg| {
                        col.child(
                            h_flex()
                                .px_6()
                                .py_2()
                                .justify_between()
                                .items_center()
                                .gap_3()
                                .bg(hsla(0., 0.6, 0.24, 0.55))
                                .border_b_1()
                                .border_color(hsla(0., 0.7, 0.5, 0.45))
                                .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DANGER)).child(msg))
                                .child(Button::new("tv-dismiss-error").ghost().small().label("Dismiss").on_click(cx.listener(|this, _, _, cx| {
                                    this.clear_error(cx);
                                }))),
                        )
                    })
                    .when_some(self.notice.clone(), |col, msg| {
                        col.child(
                            h_flex()
                                .px_6()
                                .py_2()
                                .justify_between()
                                .bg(hsla(142. / 360., 0.5, 0.2, 0.45))
                                .child(div().text_xs().text_color(rgb(ACCENT)).child(msg))
                                .child(Button::new("tv-dismiss-notice").ghost().small().label("Dismiss").on_click(cx.listener(|this, _, _, cx| {
                                    this.clear_notice(cx);
                                }))),
                        )
                    })
                    .child(self.render_browse_body(cx))
                    .into_any_element()
            })
            .when_some(self.overlay.as_ref(), |root, ov| {
                root.child(self.render_overlay(ov, cx))
            })
    }
}

fn app_data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("PEARTUBE_STORAGE")
        && !dir.is_empty()
    {
        return Some(PathBuf::from(dir));
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join("Library/Application Support/PearTubeReceiver"))
}

fn bundle_of(exe: &Path) -> Option<&Path> {
    exe.ancestors().find(|p| p.extension().is_some_and(|ext| ext == "app"))
}

fn hold_single_instance() -> Option<std::fs::File> {
    let dir = app_data_dir()?;
    let _ = std::fs::create_dir_all(&dir);
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("instance.lock"))
        .ok()?;
    match file.try_lock() {
        Ok(()) => Some(file),
        Err(_) => {
            if let Ok(exe) = std::env::current_exe()
                && let Some(bundle) = bundle_of(&exe)
            {
                let _ = std::process::Command::new("open").arg("-a").arg(bundle).status();
            }
            None
        }
    }
}

fn main() {
    set_app_dir_name("PearTubeReceiver");
    let _instance_lock = match hold_single_instance() {
        Some(lock) => lock,
        None => return,
    };
    if !peartube::worker::prepare_engine_folders() {
        return;
    }

    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut name = std::env::var("PEARTUBE_RECEIVER_NAME").unwrap_or_else(|_| "PearTube Mac TV".into());
    let mut open_auth = std::env::var("PEARTUBE_RECEIVER_OPEN").map(|v| v != "0").unwrap_or(true);
    let mut start_fullscreen = std::env::var("PEARTUBE_FULLSCREEN").is_ok_and(|v| v == "1");
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--fullscreen" => start_fullscreen = true,
            "--require-code" => open_auth = false,
            "--open" => open_auth = true,
            "--name" if i + 1 < args.len() => {
                name = args[i + 1].clone();
                i += 1;
            }
            _ => {}
        }
        i += 1;
    }

    let app = gpui_kit::application().with_assets(ReceiverAssets);
    app.run(move |cx: &mut App| {
        gpui_kit::init(cx);
        theme::apply(cx);
        cx.bind_keys([
            KeyBinding::new("cmd-q", Quit, None),
            KeyBinding::new("space", TogglePlay, Some(PLAYER_CONTEXT)),
            KeyBinding::new("enter", ActivateSkipPrompt, Some(PLAYER_CONTEXT)),
            KeyBinding::new("left", SkipBack, Some(PLAYER_CONTEXT)),
            KeyBinding::new("right", SkipForward, Some(PLAYER_CONTEXT)),
            KeyBinding::new("f", ToggleFullscreen, Some(PLAYER_CONTEXT)),
            KeyBinding::new("escape", StopPlayer, Some(PLAYER_CONTEXT)),
        ]);
        cx.on_action(|_: &Quit, cx| {
            peartube::worker::lock_vault_if_running();
            cx.quit();
        });
        cx.set_menus([Menu {
            name: "PearTube Receiver".into(),
            items: vec![MenuItem::action("Quit PearTube Receiver", Quit)],
            disabled: false,
        }]);
        cx.on_window_closed(|cx, _| {
            peartube::worker::lock_vault_if_running();
            cx.quit();
        })
        .detach();

        let bounds = Bounds::centered(None, size(px(1200.), px(740.)), cx);
        let options = WindowOptions {
            window_bounds: Some(if start_fullscreen {
                WindowBounds::Fullscreen(bounds)
            } else {
                WindowBounds::Windowed(bounds)
            }),
            titlebar: Some(TitlebarOptions {
                title: Some("PearTube TV".into()),
                appears_transparent: false,
                traffic_light_position: None,
            }),
            window_min_size: Some(size(px(640.), px(400.))),
            app_id: Some("com.peartube.receiver".into()),
            ..Default::default()
        };
        let tv_name = name.clone();
        cx.open_window(options, move |window, cx| {
            let view = cx.new(|cx| TvReceiverApp::new(tv_name, open_auth, window, cx));
            cx.new(|cx| Root::new(view, window, cx).bg(transparent_black()))
        })
        .expect("open receiver window");
        cx.activate(true);
    });
}
