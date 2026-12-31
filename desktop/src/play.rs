//! Fullscreen-first cinema player with an unobtrusive translucent Info, Formats & Episodes HUD overlay.

#![forbid(unsafe_code)]

use std::collections::{BTreeSet, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use futures_channel::mpsc::unbounded;
use futures_util::StreamExt;
use futures_util::future::{Either, select};
use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::slider::{Slider, SliderEvent, SliderState};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
pub(crate) use peartube::playback::clock;
use peartube::playback::{track_label, FULLSCREEN_COOLDOWN, SKIP};
use peartube::soundfont;
use peartube::worker::Entry;
use player::{AudioOutputMode, Event, FrameRateMode, Player, PlayerOptions, State, Track, TrackKind};

use crate::api::VideoChapter;
use crate::app::{WatchProgress, resume_ms};
use crate::external_api::ExternalPlayContext;
use crate::list::{format_bytes, label, origin};
use crate::playback_continuity::{
    NormalizedChapter, SkipPrompt, chapter_gap_fractions, detect_skip_credits_or_next_prompt,
    detect_skip_intro_prompt, normalize_chapters,
};
use crate::theme::{ACCENT, BG, BRAND, BRAND_HOVER, CARD, CARD_ELEVATED, DANGER, DIM, INK, float_edge, over_video_edge};
use crate::video::VideoView;
use crate::video_queue::{VideoQueueRow, VideoQueueSnapshot};

const CONTEXT: &str = "Player";
const SHOW_FOR: Duration = Duration::from_secs(3);

actions!(player, [TogglePlay, SkipBack, SkipForward, ToggleFullscreen, Minimize, Back, ActivateSkipPrompt]);

pub fn bind_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("space", TogglePlay, Some(CONTEXT)),
        KeyBinding::new("enter", ActivateSkipPrompt, Some(CONTEXT)),
        KeyBinding::new("left", SkipBack, Some(CONTEXT)),
        KeyBinding::new("right", SkipForward, Some(CONTEXT)),
        KeyBinding::new("f", ToggleFullscreen, Some(CONTEXT)),
        KeyBinding::new("m", Minimize, Some(CONTEXT)),
        KeyBinding::new("escape", Back, Some(CONTEXT)),
    ]);
}

pub enum PlayEvent {
    Back,
    Minimize,
    Cast(Entry, u64),
    DismissCast,
    SwitchEntry(Entry, u64),
    Progress(String, String, u64, u64),
    SaveExternal,
    NextInQueue,
    JumpQueue(usize),
    RemoveQueue(usize),
    ShuffleUpcoming,
    ClearQueue,
    Ended,
}

pub struct PlayScreen {
    entry: Entry,
    episodes: Vec<Entry>,
    formats: Vec<Entry>,
    discover_chapters: Vec<VideoChapter>,
    dismissed_skip_keys: HashSet<String>,
    last_skip_prompt_key: Option<String>,
    external_ctx: Option<ExternalPlayContext>,
    queue: VideoQueueSnapshot,
    queue_open: bool,
    advancing_label: Option<String>,
    ended_emitted: bool,
    selected_season: u32,
    info_open: bool,
    cast_open: bool,
    minimized: bool,
    pending_seek_ms: Option<u64>,
    start_from_other_copy: bool,
    audio_mode: AudioOutputMode,
    frame_rate_mode: FrameRateMode,
    prefer_fel_12bit: bool,
    last_progress_saved: Instant,
    last_mem_trim: Instant,
    player: Option<Arc<Player>>,
    video: Option<VideoView>,
    open_error: Option<String>,
    state: State,
    seek: Option<(Entity<SliderState>, Subscription)>,
    dragging: Option<f32>,
    controls_until: Instant,
    controls_drawn: bool,
    frame: Option<Bounds<Pixels>>,
    transparent_applied: bool,
    menu_open: bool,
    pending_click: Option<Task<()>>,
    last_fullscreen_at: Option<Instant>,
    focus: FocusHandle,
    fast_tick: Arc<AtomicBool>,
    _tick: Task<()>,
}

impl EventEmitter<PlayEvent> for PlayScreen {}

impl Drop for PlayScreen {
    fn drop(&mut self) {
        if let Some(player) = self.player.take() {
            std::thread::spawn(move || {
                drop(player);
                peartube::worker::release_unused_memory();
            });
        }
    }
}

impl PlayScreen {
    /// The player's state, with the position that may be saved. `self.state` comes only from here.
    fn read_state(&self) -> State {
        let st = self.player.as_ref().map_or_else(|| self.state.clone(), |p| p.state());
        let start = self.pending_seek_ms.zip(st.duration).and_then(|(ms, dur)| start_seek(ms, self.start_from_other_copy, dur));
        or_stopped_at(st, self.state.position.max(start.unwrap_or_default()))
    }

    pub fn has_picture(&self) -> bool {
        self.state.video_size.is_some() && (!self.state.buffering || !self.state.position.is_zero())
    }


    /// The start position was saved for another copy, whose length can differ.
    pub fn set_start_from_other_copy(&mut self, other: bool) {
        self.start_from_other_copy = other;
    }

    pub fn current_position_ms(&self) -> u64 {
        self.read_state().position.as_millis() as u64
    }

    pub fn progress_snapshot(&self) -> (String, String, u64, u64) {
        let st = self.read_state();
        let pos = st.position.as_millis() as u64;
        let dur = st.duration.map(|d| d.as_millis() as u64).unwrap_or(0);
        (self.entry.id.clone(), self.entry.key.clone(), pos, dur)
    }

    pub fn entry_key(&self) -> &str {
        &self.entry.key
    }

    pub fn entry(&self) -> &Entry {
        &self.entry
    }

    pub fn episodes(&self) -> &[Entry] {
        &self.episodes
    }

    pub fn formats(&self) -> &[Entry] {
        &self.formats
    }

    pub fn discover_chapters(&self) -> &[VideoChapter] {
        &self.discover_chapters
    }

    pub fn set_discover_chapters(&mut self, chapters: Vec<VideoChapter>, cx: &mut Context<Self>) {
        if self.discover_chapters != chapters {
            self.discover_chapters = chapters;
            self.dismissed_skip_keys.clear();
            self.sync_overlay();
            cx.notify();
        }
    }

    fn normalized_chapters(&self) -> Vec<NormalizedChapter> {
        let duration_ms = self.state.duration.map(|d| d.as_millis() as u64).unwrap_or(0);
        normalize_chapters(&self.state.chapters, &self.discover_chapters, duration_ms)
    }

    fn active_skip_prompt(&self) -> Option<SkipPrompt> {
        if self.minimized
            || self.open_error.is_some()
            || self.state.error.is_some()
            || self.advancing_label.is_some()
        {
            return None;
        }
        let duration_ms = self.state.duration.map(|d| d.as_millis() as u64).unwrap_or(0);
        if duration_ms == 0 {
            return None;
        }
        let position_ms = self.state.position.as_millis() as u64;
        let chapters = self.normalized_chapters();
        let is_episode = self.entry.season.is_some()
            || self.external_ctx.as_ref().is_some_and(|e| e.season.is_some());
        let is_external_video = self.entry.source_kind == "discover-video"
            || self
                .external_ctx
                .as_ref()
                .is_some_and(|e| e.provider == "discover-video");
        let has_next = self.queue.has_next();
        let next_title = self.queue.next_item().map(|n| n.title.as_str());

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
            is_external_video,
            has_next,
            next_title,
        ) && !self.dismissed_skip_keys.contains(&prompt.key)
        {
            return Some(prompt);
        }
        None
    }

    pub fn external_ctx(&self) -> Option<&ExternalPlayContext> {
        self.external_ctx.as_ref()
    }

    pub fn set_external_ctx(&mut self, ctx: Option<ExternalPlayContext>, cx: &mut Context<Self>) {
        self.external_ctx = ctx;
        cx.notify();
    }

    pub fn set_queue_snapshot(&mut self, snapshot: VideoQueueSnapshot, cx: &mut Context<Self>) {
        if self.queue != snapshot {
            self.queue = snapshot;
            if !self.queue.has_next() && self.queue.current.is_none() {
                self.queue_open = false;
            }
            self.sync_overlay();
            cx.notify();
        }
    }

    pub fn has_next_in_queue(&self) -> bool {
        self.queue.has_next()
    }

    pub fn set_advancing(&mut self, label: Option<String>, cx: &mut Context<Self>) {
        self.advancing_label = label;
        if self.advancing_label.is_some() {
            self.controls_until = Instant::now() + SHOW_FOR;
        }
        self.sync_overlay();
        cx.notify();
    }

    pub fn set_external_save_state(
        &mut self,
        saving: bool,
        notice: Option<String>,
        error: Option<String>,
        cx: &mut Context<Self>,
    ) {
        if let Some(ext) = &mut self.external_ctx {
            ext.saving = saving;
            ext.saved_notice = notice;
            ext.save_error = error;
            self.controls_until = Instant::now() + SHOW_FOR;
            self.sync_overlay();
            cx.notify();
        }
    }

    pub fn is_playing(&self) -> bool {
        self.state.playing
    }

    pub fn is_buffering(&self) -> bool {
        self.state.buffering && self.state.error.is_none()
    }

    pub fn position(&self) -> Duration {
        self.state.position
    }

    pub fn duration(&self) -> Option<Duration> {
        self.state.duration
    }

    pub fn set_minimized(&mut self, minimized: bool, cx: &mut Context<Self>) {
        if self.minimized != minimized {
            self.minimized = minimized;
            if minimized {
                self.info_open = false;
                self.queue_open = false;
                self.cast_open = false;
                self.frame = None;
            } else {
                self.frame = None;
                self.controls_until = Instant::now() + SHOW_FOR;
            }
            self.sync_overlay();
            cx.notify();
        }
    }

    pub fn place_mini(&mut self, bounds: Bounds<Pixels>, window: &mut Window) {
        if self.frame != Some(bounds) {
            self.frame = Some(bounds);
            if let Some(video) = &self.video {
                let [x, y, w, h] = [bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height]
                    .map(|p| f64::from(f32::from(p)));
                video.set_frame([x, y, w, h]);
            }
        }
        if !self.transparent_applied {
            self.transparent_applied = true;
            window.set_background_appearance(WindowBackgroundAppearance::Transparent);
        }
        if let Some(video) = &self.video {
            video.set_overlay_visible(true);
        }
    }

    pub fn hide_mini_frame(&mut self) {
        if self.frame.take().is_some()
            && let Some(video) = &self.video
        {
            video.set_frame([0.0, 0.0, 0.0, 0.0]);
        }
    }

    pub fn pause_playback(&mut self, cx: &mut Context<Self>) {
        if let Some(player) = &self.player
            && player.state().playing
        {
            player.pause();
            self.state = self.read_state();
            cx.notify();
        }
    }

    pub fn toggle_play_mini(&mut self, cx: &mut Context<Self>) {
        let Some(player) = &self.player else { return };
        if player.state().playing {
            player.pause();
        } else {
            player.play();
        }
        self.state = self.read_state();
        cx.notify();
    }

    pub fn skip_mini(&mut self, forward: bool, cx: &mut Context<Self>) {
        let (Some(player), Some(duration)) = (&self.player, self.state.duration) else { return };
        let at = if forward {
            (self.state.position + SKIP).min(duration)
        } else {
            self.state.position.saturating_sub(SKIP)
        };
        player.seek(at);
        self.state = self.read_state();
        cx.notify();
    }

    pub fn set_cast_open(&mut self, open: bool, cx: &mut Context<Self>) {
        if self.cast_open != open {
            self.cast_open = open;
            if open {
                self.controls_until = Instant::now() + SHOW_FOR;
            }
            self.sync_overlay();
            cx.notify();
        }
    }

    fn sync_overlay(&self) {
        let visible = self.minimized
            || self.active_skip_prompt().is_some()
            || overlay_needed(
                self.has_picture(),
                self.state.buffering,
                self.state.error.is_some() || self.open_error.is_some(),
                self.controls_shown(),
            );
        self.fast_tick.store(visible || self.pending_seek_ms.is_some(), Ordering::Relaxed);
        if let Some(video) = &self.video {
            video.set_overlay_visible(visible);
        }
    }

    pub fn new(entry: Entry, start_pos_ms: u64, episodes: Vec<Entry>, formats: Vec<Entry>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let (tx, mut events) = unbounded::<Event>();
        let (player, video, open_error) = match VideoView::open(window) {
            Ok(video) => {
                let options = PlayerOptions {
                    soundfont: soundfont::path(),
                    audio_mode: AudioOutputMode::Auto,
                    frame_rate_mode: FrameRateMode::Seamless,
                    prefer_fel_12bit: false,
                    steep_dsd_filter: true,
                    ..PlayerOptions::default()
                };
                let player = peartube::media_source::open_player_for_entry(
                    &entry,
                    video.backend(),
                    options,
                    move |event| {
                        let _ = tx.unbounded_send(event);
                    },
                );
                (Some(Arc::new(player)), Some(video), None)
            }
            Err(err) => (None, None, Some(err)),
        };
        let fast_tick = Arc::new(AtomicBool::new(true));
        let fast_tick_loop = Arc::clone(&fast_tick);
        let tick = cx.spawn_in(window, async move |this, cx| {
            loop {
                let interval = if fast_tick_loop.load(Ordering::Relaxed) {
                    Duration::from_millis(250)
                } else {
                    Duration::from_secs(1)
                };
                let beat = cx.background_executor().timer(interval);
                let ended = match select(events.next(), beat).await {
                    Either::Left((None, _)) => return,
                    Either::Left((Some(event), _)) => matches!(event, Event::Ended),
                    Either::Right(_) => false,
                };
                if this.update_in(cx, |this, window, cx| this.tick(ended, window, cx)).is_err() {
                    return;
                }
            }
        });
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        let selected_season = entry.season.unwrap_or(1);
        PlayScreen {
            entry,
            episodes,
            formats,
            discover_chapters: Vec::new(),
            dismissed_skip_keys: HashSet::new(),
            last_skip_prompt_key: None,
            external_ctx: None,
            queue: VideoQueueSnapshot::default(),
            queue_open: false,
            advancing_label: None,
            ended_emitted: false,
            selected_season,
            info_open: false,
            cast_open: false,
            minimized: false,
            pending_seek_ms: (start_pos_ms > 0).then_some(start_pos_ms),
            start_from_other_copy: false,
            audio_mode: AudioOutputMode::Auto,
            frame_rate_mode: FrameRateMode::Seamless,
            prefer_fel_12bit: false,
            last_progress_saved: Instant::now(),
            last_mem_trim: Instant::now(),
            player,
            video,
            open_error,
            state: State::default(),
            seek: None,
            dragging: None,
            controls_until: Instant::now() + SHOW_FOR,
            controls_drawn: true,
            frame: None,
            transparent_applied: false,
            menu_open: false,
            pending_click: None,
            last_fullscreen_at: None,
            focus,
            fast_tick,
            _tick: tick,
        }
    }

    fn tick(&mut self, ended: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(player) = &self.player else { return };
        let prev_shown = self.controls_drawn || self.minimized;
        let prev = (
            self.has_picture(),
            self.state.buffering,
            self.state.playing,
            self.state.error.is_some(),
            prev_shown,
            if prev_shown { self.state.position.as_secs() } else { 0 },
            if prev_shown { self.state.duration.map(|d| d.as_secs()) } else { None },
            if self.info_open { self.state.dropped_frames } else { 0 },
            self.state.tracks.len(),
        );
        self.state = self.read_state();
        // A seek may have started the film again since the event.
        if ended && self.state.ended && !self.ended_emitted {
            self.ended_emitted = true;
            if let Some(dur) = self.state.duration {
                cx.emit(PlayEvent::Progress(self.entry.id.clone(), self.entry.key.clone(), dur.as_millis() as u64, dur.as_millis() as u64));
            }
            return cx.emit(PlayEvent::Ended);
        }
        if let (Some(ms), Some(dur)) = (self.pending_seek_ms, self.state.duration) {
            self.pending_seek_ms = None;
            if let Some(at) = start_seek(ms, self.start_from_other_copy, dur) {
                player.seek(at);
            }
        }
        let mut seek_created = false;
        if let (None, Some(duration)) = (&self.seek, self.state.duration) {
            let seek = cx.new(|_| SliderState::new().min(0.).max(duration.as_secs_f32().max(1.)).step(1.));
            let subscription = cx.subscribe_in(&seek, window, Self::on_seek);
            self.seek = Some((seek, subscription));
            seek_created = true;
        }
        let shown = self.controls_shown() || self.minimized;
        self.controls_drawn = shown;
        if shown && !self.minimized {
            self.sync_seek(window, cx);
        }
        if self.last_progress_saved.elapsed() >= Duration::from_secs(15)
            && let Some(dur) = self.state.duration
        {
            self.last_progress_saved = Instant::now();
            cx.emit(PlayEvent::Progress(self.entry.id.clone(), self.entry.key.clone(), self.state.position.as_millis() as u64, dur.as_millis() as u64));
        }
        if self.last_mem_trim.elapsed() >= Duration::from_secs(60) {
            self.last_mem_trim = Instant::now();
            peartube::worker::release_unused_memory();
        }
        self.sync_overlay();
        let next_skip_key = self.active_skip_prompt().map(|p| p.key);
        let skip_changed = self.last_skip_prompt_key != next_skip_key;
        self.last_skip_prompt_key = next_skip_key;
        let next = (
            self.has_picture(),
            self.state.buffering,
            self.state.playing,
            self.state.error.is_some(),
            shown,
            if shown { self.state.position.as_secs() } else { 0 },
            if shown { self.state.duration.map(|d| d.as_secs()) } else { None },
            if self.info_open { self.state.dropped_frames } else { 0 },
            self.state.tracks.len(),
        );
        if seek_created || skip_changed || prev != next {
            cx.notify();
        }
    }

    fn reopen_with_quality(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(video) = &self.video else { return };
        let pos_ms = self.current_position_ms();
        if let Some(old) = self.player.take() {
            std::thread::spawn(move || drop(old));
        }
        let (tx, mut events) = unbounded::<Event>();
        let options = PlayerOptions {
            soundfont: soundfont::path(),
            audio_mode: self.audio_mode,
            frame_rate_mode: self.frame_rate_mode,
            prefer_fel_12bit: self.prefer_fel_12bit,
            steep_dsd_filter: true,
            ..PlayerOptions::default()
        };
        let player = peartube::media_source::open_player_for_entry(
            &self.entry,
            video.backend(),
            options,
            move |event| {
                let _ = tx.unbounded_send(event);
            },
        );
        self.player = Some(Arc::new(player));
        self.pending_seek_ms = (pos_ms > 0).then_some(pos_ms);
        self.start_from_other_copy = false;
        self.ended_emitted = false;
        let fast_tick_loop = Arc::clone(&self.fast_tick);
        self._tick = cx.spawn_in(window, async move |this, cx| {
            loop {
                let interval = if fast_tick_loop.load(Ordering::Relaxed) {
                    Duration::from_millis(250)
                } else {
                    Duration::from_secs(1)
                };
                let beat = cx.background_executor().timer(interval);
                let ended = match select(events.next(), beat).await {
                    Either::Left((None, _)) => return,
                    Either::Left((Some(event), _)) => matches!(event, Event::Ended),
                    Either::Right(_) => false,
                };
                if this.update_in(cx, |this, window, cx| this.tick(ended, window, cx)).is_err() {
                    return;
                }
            }
        });
        self.controls_until = Instant::now() + SHOW_FOR;
        self.sync_overlay();
        cx.notify();
    }

    fn sync_seek(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let (Some((seek, _)), None) = (&self.seek, self.dragging) {
            let at = self.state.position.as_secs_f32().floor();
            seek.update(cx, |seek, cx| {
                if seek.value().start() != at {
                    seek.set_value(at, window, cx);
                }
            });
        }
    }

    fn on_seek(&mut self, _: &Entity<SliderState>, event: &SliderEvent, window: &mut Window, cx: &mut Context<Self>) {
        self.poke(window, cx);
        match event {
            SliderEvent::Change(at) => self.dragging = Some(at.start()),
            SliderEvent::Release(at) => {
                self.dragging = None;
                if let Some(player) = &self.player {
                    player.seek(Duration::from_secs_f32(at.start().max(0.)));
                }
            }
        }
        cx.notify();
    }

    fn poke(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let hidden = !self.controls_shown();
        self.controls_until = Instant::now() + SHOW_FOR;
        self.controls_drawn = true;
        if hidden {
            self.state = self.read_state();
            self.sync_seek(window, cx);
            self.sync_overlay();
            cx.notify();
        }
    }

    fn controls_shown(&self) -> bool {
        self.info_open
            || self.queue_open
            || self.cast_open
            || self.menu_open
            || self.advancing_label.is_some()
            || self.dragging.is_some()
            || !self.state.playing
            || Instant::now() < self.controls_until
    }

    fn toggle_fullscreen_smooth(&mut self, window: &mut Window) {
        if self.last_fullscreen_at.is_some_and(|t| t.elapsed() < FULLSCREEN_COOLDOWN) {
            return;
        }
        self.last_fullscreen_at = Some(Instant::now());
        window.toggle_fullscreen();
    }

    pub(crate) fn click(&mut self, count: usize, window: &mut Window, cx: &mut Context<Self>) {
        self.focus.focus(window, cx);
        if self.cast_open {
            self.pending_click = None;
            cx.emit(PlayEvent::DismissCast);
            return;
        }
        if self.info_open {
            self.pending_click = None;
            self.info_open = false;
            cx.notify();
            return;
        }
        if self.queue_open {
            self.pending_click = None;
            self.queue_open = false;
            self.sync_overlay();
            cx.notify();
            return;
        }
        match count {
            1 => {
                // Wait briefly before toggling play/pause so a double-click maximizes/restores
                // without ever pausing audio, freezing video, or flashing the paused HUD.
                let wait = VideoView::double_click_interval();
                self.pending_click = Some(cx.spawn_in(window, async move |this, cx| {
                    cx.background_executor().timer(wait).await;
                    let _ = this.update_in(cx, |this, window, cx| {
                        this.pending_click = None;
                        this.toggle_play(window, cx);
                    });
                }));
            }
            2 => {
                self.pending_click = None;
                self.toggle_fullscreen_smooth(window);
            }
            _ => {
                self.pending_click = None;
            }
        }
    }

    fn toggle_play(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.poke(window, cx);
        let Some(player) = &self.player else { return };
        if player.state().playing { player.pause() } else { player.play() }
        self.state = self.read_state();
        cx.notify();
    }

    fn skip(&mut self, forward: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.poke(window, cx);
        let (Some(player), Some(duration)) = (&self.player, self.state.duration) else { return };
        let at = if forward { (self.state.position + SKIP).min(duration) } else { self.state.position.saturating_sub(SKIP) };
        player.seek(at);
    }

    fn leave(&mut self, cx: &mut Context<Self>) {
        if let Some(dur) = self.state.duration {
            cx.emit(PlayEvent::Progress(
                self.entry.id.clone(),
                self.entry.key.clone(),
                self.state.position.as_millis() as u64,
                dur.as_millis() as u64,
            ));
        }
        cx.emit(PlayEvent::Back);
    }

    fn activate_skip_prompt(&mut self, cx: &mut Context<Self>) {
        if self.info_open || self.queue_open || self.cast_open {
            return;
        }
        let Some(prompt) = self.active_skip_prompt() else {
            return;
        };
        self.dismissed_skip_keys.insert(prompt.key);
        if prompt.action_is_next {
            cx.emit(PlayEvent::NextInQueue);
        } else if let (Some(player), Some(ms)) = (&self.player, prompt.target_ms) {
            player.seek(Duration::from_millis(ms));
            self.state = self.read_state();
        }
        self.sync_overlay();
        cx.notify();
    }

    fn back(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.queue_open && !self.cast_open {
            self.queue_open = false;
            self.sync_overlay();
            cx.notify();
            return;
        }
        if !self.info_open && !self.cast_open
            && let Some(prompt) = self.active_skip_prompt()
        {
            self.dismissed_skip_keys.insert(prompt.key);
            self.sync_overlay();
            cx.notify();
            return;
        }
        match escape_action(self.cast_open, self.info_open, window.is_fullscreen()) {
            BackAction::DismissCast => cx.emit(PlayEvent::DismissCast),
            BackAction::CloseInfo => {
                self.info_open = false;
                cx.notify();
            }
            BackAction::ExitFullscreen => self.toggle_fullscreen_smooth(window),
            BackAction::Leave => self.leave(cx),
        }
    }

    pub(crate) fn place(&mut self, bounds: Bounds<Pixels>, window: &mut Window) {
        let pic = self.has_picture();
        if self.frame != Some(bounds) {
            self.frame = Some(bounds);
            if let Some(video) = &self.video {
                let [x, y, w, h] = [bounds.origin.x, bounds.origin.y, bounds.size.width, bounds.size.height].map(|p| f64::from(f32::from(p)));
                video.set_frame([x, y, w, h]);
            }
        }
        if pic && !self.transparent_applied {
            self.transparent_applied = true;
            window.set_background_appearance(WindowBackgroundAppearance::Transparent);
        }
        self.sync_overlay();
    }

    fn track_menu(&self, kind: TrackKind, button: Button, anchor: Anchor, cx: &mut Context<Self>) -> Option<impl IntoElement + use<>> {
        let player = Arc::downgrade(self.player.as_ref()?);
        let tracks: Vec<Track> = self.state.tracks.iter().filter(|t| t.kind == kind).cloned().collect();
        let current = if kind == TrackKind::Audio { self.state.audio } else { self.state.subtitle };
        let mut items: Vec<(String, Option<u32>, bool)> = Vec::new();
        match kind {
            TrackKind::Audio if tracks.len() < 2 => return None,
            TrackKind::Subtitle if tracks.is_empty() => return None,
            TrackKind::Subtitle => items.push(("Off".into(), None, current.is_none())),
            _ => {}
        }
        items.extend(tracks.iter().map(|t| (track_label(t), Some(t.stream), current == Some(t.stream))));
        let this = cx.entity().downgrade();
        let menu = button.dropdown_menu(move |menu, _, _| {
            items.iter().fold(menu, |menu, (lbl, stream, selected)| {
                let (player, stream) = (player.clone(), *stream);
                menu.item(PopupMenuItem::new(lbl.clone()).checked(*selected).on_click(move |_, _, _| {
                    let Some(player) = player.upgrade() else { return };
                    if kind == TrackKind::Audio { player.select_audio(stream) } else { player.select_subtitle(stream) }
                }))
            })
        });
        Some(menu.anchor(anchor).on_open_change(move |open, _, cx| {
            let _ = this.update(cx, |this, cx| {
                this.menu_open = *open;
                this.controls_until = Instant::now() + SHOW_FOR;
                cx.notify();
            });
        }))
    }

    fn render_info_drawer(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let clean_title = self.entry.base_title.clone();
        let year = &self.entry.year;
        let seasons: Vec<u32> = self
            .episodes
            .iter()
            .filter_map(|e| e.season)
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect();
        let active_season = if seasons.contains(&self.selected_season) {
            self.selected_season
        } else {
            seasons.first().copied().unwrap_or(1)
        };
        let visible_eps: Vec<Entry> = self
            .episodes
            .iter()
            .filter(|e| seasons.len() <= 1 || e.season.is_none_or(|s| s == active_season))
            .cloned()
            .collect();

        let video_tracks: Vec<&Track> = self.state.tracks.iter().filter(|t| t.kind == TrackKind::Video).collect();
        let audio_tracks: Vec<&Track> = self.state.tracks.iter().filter(|t| t.kind == TrackKind::Audio).collect();
        let sub_tracks: Vec<&Track> = self.state.tracks.iter().filter(|t| t.kind == TrackKind::Subtitle).collect();

        let active_video = self
            .state
            .video
            .and_then(|id| video_tracks.iter().copied().find(|t| t.stream == id))
            .or_else(|| video_tracks.first().copied());
        let active_audio = self
            .state
            .audio
            .and_then(|id| audio_tracks.iter().copied().find(|t| t.stream == id))
            .or_else(|| audio_tracks.first().copied());
        let active_sub = self.state.subtitle.and_then(|id| sub_tracks.iter().copied().find(|t| t.stream == id));

        let res_badge = self.state.video_size.and_then(|(w, h)| resolution_tier(w, h));
        let v_codec_badge = active_video.map(|t| pretty_codec(&t.codec));
        let a_codec_badge = active_audio.map(|t| pretty_codec(&t.codec));
        let dec_badge = self.state.video_decoder.as_deref().map(pretty_decoder);

        let color_suffix = match (self.state.video_bit_depth, self.state.video_chroma.as_deref()) {
            (Some(b), Some(c)) => format!(" · {b}-bit {c}"),
            (Some(b), None) => format!(" · {b}-bit"),
            _ => String::new(),
        };
        let picture_spec = match (self.state.video_size, &v_codec_badge) {
            (Some((w, h)), Some(vc)) => format!("{w} × {h} ({}) · {vc}{color_suffix}", aspect_label(w, h)),
            (Some((w, h)), None) => format!("{w} × {h} ({}){color_suffix}", aspect_label(w, h)),
            (None, Some(vc)) => format!("{vc}{color_suffix}"),
            (None, None) => "Probing stream…".into(),
        };
        let dynamic_spec = self.state.video_dynamic_range.clone().unwrap_or_else(|| "SDR".into());
        let decoder_spec = match &self.state.video_decoder {
            Some(dec) => format!("{dec} · {} dropped", self.state.dropped_frames),
            None => format!("{} dropped frames", self.state.dropped_frames),
        };
        let bitrate_spec = match self.state.duration {
            Some(dur) if dur.as_secs_f64() > 1.0 && self.entry.size > 0 => {
                let mbps = (self.entry.size as f64 * 8.0) / dur.as_secs_f64() / 1_000_000.0;
                format!("{mbps:.1} Mbps avg · {}", format_bytes(self.entry.size))
            }
            _ => format_bytes(self.entry.size),
        };
        let audio_spec = match active_audio {
            Some(a) => {
                let lang = a.language.as_deref().or(a.title.as_deref()).unwrap_or("Default").to_uppercase();
                let out_txt = self.state.audio_output.as_deref().map(|o| format!(" · {o}")).unwrap_or_default();
                format!("{lang} · {}{out_txt}", pretty_codec(&a.codec))
            }
            None => self.state.audio_output.clone().unwrap_or_else(|| "None".into()),
        };
        let sub_spec = if sub_tracks.is_empty() {
            "None".into()
        } else if let Some(s) = active_sub {
            let lang = s.language.as_deref().or(s.title.as_deref()).unwrap_or("Active").to_uppercase();
            format!("{lang} · {} (of {})", pretty_codec(&s.codec), sub_tracks.len())
        } else {
            let codecs: Vec<String> = sub_tracks.iter().map(|s| pretty_codec(&s.codec)).collect::<BTreeSet<_>>().into_iter().collect();
            format!("Off · {} available ({})", sub_tracks.len(), codecs.join(", "))
        };
        let storage_spec = if let Some(ext) = &self.external_ctx {
            format!("External stream · {}", ext.provider)
        } else if self.entry.local || (self.entry.size > 0 && self.entry.cached_bytes >= self.entry.size) {
            format!("Saved on device · {}", format_bytes(self.entry.size))
        } else if self.entry.cached_bytes > 0 && self.entry.size > 0 {
            let pct = ((self.entry.cached_bytes as f64 / self.entry.size as f64) * 100.0).round() as u64;
            format!("{} buffered ({pct}%)", format_bytes(self.entry.cached_bytes))
        } else {
            "Live P2P stream".into()
        };

        let mut badges: Vec<(String, u32)> = Vec::new();
        if let Some(r) = res_badge {
            badges.push((r.into(), BRAND));
        }
        if let Some(dr) = &self.state.video_dynamic_range
            && dr != "SDR"
        {
            badges.push((dr.clone(), ACCENT));
        }
        if let Some(vc) = v_codec_badge {
            badges.push((vc, INK));
        }
        if let Some(ac) = a_codec_badge {
            badges.push((ac, INK));
        }
        if let Some((dlbl, hw)) = dec_badge {
            badges.push((dlbl, if hw { ACCENT } else { DIM }));
        }
        let cur_pos_ms = self.state.position.as_millis() as u64;
        let current_key = self.entry.key.clone();
        let current_id = self.entry.id.clone();
        let player_weak = self.player.as_ref().map(Arc::downgrade);

        fenced(v_flex())
            .id("hud-info-drawer")
            .absolute()
            .top(px(58.))
            .right(px(20.))
            .w(px(400.))
            .rounded(px(20.))
            .bg(hsla(224. / 360., 0.34, 0.08, 0.95))
            .border_1()
            .border_color(float_edge())
            .shadow_xl()
            .p_5()
            .gap_4()
            .text_color(rgb(INK))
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
                            .child(div().text_lg().font_weight(FontWeight::BOLD).child(clean_title))
                            .child(
                                div().text_xs().text_color(rgb(DIM)).child(match year {
                                    Some(y) => format!("{} · {y}", label(&self.entry)),
                                    None => label(&self.entry),
                                }),
                            ),
                    )
                    .child(
                        Button::new("hud-info-close")
                            .ghost()
                            .small()
                            .icon(IconName::Close)
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.info_open = false;
                                cx.notify();
                            })),
                    ),
            )
            .when(!badges.is_empty(), |this| {
                this.child(
                    h_flex()
                        .gap_1p5()
                        .flex_wrap()
                        .children(badges.into_iter().map(|(txt, col)| {
                            div()
                                .px_2p5()
                                .py_1()
                                .rounded(px(8.))
                                .bg(hsla(0., 0., 1., 0.07))
                                .text_xs()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(col))
                                .child(txt)
                        })),
                )
            })
            .child(
                v_flex()
                    .p_3p5()
                    .gap_2()
                    .rounded(px(14.))
                    .bg(hsla(0., 0., 0., 0.36))
                    .child(spec_row("Video", picture_spec))
                    .child(spec_row("Dynamic Range", dynamic_spec))
                    .child(spec_row("Decoder", decoder_spec))
                    .child(spec_row("Bitrate", bitrate_spec))
                    .child(spec_row("Audio", audio_spec))
                    .child(spec_row("Subtitles", sub_spec))
                    .child(spec_row("Source", storage_spec)),
            )
            .child({
                let cur_am = self.audio_mode;
                let cur_fr = self.frame_rate_mode;
                let cur_fel = self.prefer_fel_12bit;
                let am_chips: Vec<_> = [
                    (AudioOutputMode::Auto, "Auto"),
                    (AudioOutputMode::BitPerfectPcm, "Bit-Perfect"),
                    (AudioOutputMode::Passthrough, "Passthrough"),
                    (AudioOutputMode::Stereo, "Stereo"),
                ]
                .into_iter()
                .map(|(m, lbl)| {
                    let btn = Button::new(SharedString::from(format!("am-{lbl}"))).small().label(lbl);
                    let btn = if cur_am == m { btn.primary() } else { btn.ghost() };
                    btn.on_click(cx.listener(move |this, _, window, cx| {
                        if this.audio_mode != m {
                            this.audio_mode = m;
                            this.reopen_with_quality(window, cx);
                        }
                    }))
                })
                .collect();
                let fr_chips: Vec<_> = [
                    (FrameRateMode::Seamless, "VRR"),
                    (FrameRateMode::Exact, "Exact 24p"),
                    (FrameRateMode::Off, "Off"),
                ]
                .into_iter()
                .map(|(m, lbl)| {
                    let btn = Button::new(SharedString::from(format!("fr-{lbl}"))).small().label(lbl);
                    let btn = if cur_fr == m { btn.primary() } else { btn.ghost() };
                    btn.on_click(cx.listener(move |this, _, window, cx| {
                        if this.frame_rate_mode != m {
                            this.frame_rate_mode = m;
                            this.reopen_with_quality(window, cx);
                        }
                    }))
                })
                .collect();
                let fel_btn = {
                    let b = Button::new("fel-12bit").small().label("DV P7 FEL 12-bit");
                    let b = if cur_fel { b.primary() } else { b.ghost() };
                    b.on_click(cx.listener(|this, _, window, cx| {
                        this.prefer_fel_12bit = !this.prefer_fel_12bit;
                        this.reopen_with_quality(window, cx);
                    }))
                };
                v_flex()
                    .gap_1p5()
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("LOSSLESS AUDIO & CADENCE"))
                    .child(h_flex().gap_1p5().flex_wrap().children(am_chips))
                    .child(h_flex().gap_1p5().flex_wrap().children(fr_chips).child(fel_btn))
            })
            .when(!self.normalized_chapters().is_empty(), |this| {
                let pw = player_weak.clone();
                let pos_ms = self.state.position.as_millis() as u64;
                let ch_chips: Vec<_> = self
                    .normalized_chapters()
                    .into_iter()
                    .enumerate()
                    .map(|(idx, ch)| {
                        let start = Duration::from_millis(ch.start_ms);
                        let active = pos_ms >= ch.start_ms
                            && (ch.end_ms <= ch.start_ms || pos_ms < ch.end_ms);
                        let lbl = format!("{} · {}", clock(start), ch.title);
                        let p = pw.clone();
                        let b = Button::new(SharedString::from(format!("chap-{idx}"))).small().label(lbl);
                        let b = if active { b.primary() } else { b.ghost() };
                        b.on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(pl) = p.as_ref().and_then(|w| w.upgrade()) {
                                pl.seek(start);
                                this.controls_until = Instant::now() + SHOW_FOR;
                                cx.notify();
                            }
                        }))
                    })
                    .collect();
                this.child(
                    v_flex()
                        .gap_1p5()
                        .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("CHAPTERS"))
                        .child(div().id("hud-chap-scroll").max_h(px(120.)).overflow_y_scrollbar().child(h_flex().gap_1p5().flex_wrap().children(ch_chips))),
                )
            })
            .when(audio_tracks.len() > 1, |this| {
                let pw = player_weak.clone();
                let active_a = self.state.audio;
                let chips: Vec<_> = audio_tracks
                    .iter()
                    .map(|t| {
                        let stream = t.stream;
                        let sel = active_a == Some(stream);
                        let lbl = format!("{} · {}", t.language.as_deref().or(t.title.as_deref()).unwrap_or("Track").to_uppercase(), pretty_codec(&t.codec));
                        let p = pw.clone();
                        let btn = Button::new(SharedString::from(format!("insp-aud-{stream}"))).small().label(lbl);
                        let btn = if sel { btn.primary() } else { btn.ghost() };
                        btn.on_click(cx.listener(move |this, _, _, cx| {
                            if let Some(pl) = p.as_ref().and_then(|w| w.upgrade()) {
                                pl.select_audio(Some(stream));
                                this.controls_until = Instant::now() + SHOW_FOR;
                                cx.notify();
                            }
                        }))
                    })
                    .collect();
                this.child(
                    v_flex()
                        .gap_1p5()
                        .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("AUDIO TRACKS"))
                        .child(h_flex().gap_1p5().flex_wrap().children(chips)),
                )
            })
            .when(self.formats.len() > 1, |this| {
                let is_quality_list = self.formats.iter().any(|f| f.source_kind == "discover-video");
                let heading = if is_quality_list { "QUALITY" } else { "VERSIONS" };
                this.child(
                    v_flex()
                        .gap_1p5()
                        .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child(heading))
                        .children(self.formats.iter().map(|fmt| {
                            let selected = fmt.key == current_key;
                            let switch_fmt = fmt.clone();
                            let row_label = if fmt.source_kind == "discover-video" && !fmt.source.is_empty() {
                                fmt.source.clone()
                            } else {
                                format!("{} · {}", format_bytes(fmt.size), origin(fmt))
                            };
                            h_flex()
                                .id(SharedString::from(format!("hud-fmt-{}", fmt.key)))
                                .justify_between()
                                .items_center()
                                .px_3()
                                .py_2()
                                .rounded(px(10.))
                                .bg(if selected { hsla(264. / 360., 0.8, 0.6, 0.22) } else { hsla(0., 0., 1., 0.04) })
                                .cursor_pointer()
                                .hover(|s| s.bg(rgb(CARD_ELEVATED)))
                                .on_click(cx.listener(move |_, _, _, cx| {
                                    if !selected {
                                        cx.emit(PlayEvent::SwitchEntry(switch_fmt.clone(), cur_pos_ms));
                                    }
                                }))
                                .child(div().text_xs().font_weight(FontWeight::MEDIUM).child(row_label))
                                .when(selected, |r| r.child(Icon::new(Lucide::Check).text_color(rgb(BRAND))))
                        })),
                )
            })
            .when(self.episodes.len() > 1, |this| {
                this.child(
                    v_flex()
                        .gap_2()
                        .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("EPISODES"))
                        .when(seasons.len() > 1, |this| {
                            this.child(
                                h_flex()
                                    .gap_1p5()
                                    .flex_wrap()
                                    .children(seasons.iter().copied().map(|s| {
                                        let sel = s == active_season;
                                        let btn = Button::new(SharedString::from(format!("hud-season-{s}"))).small().label(format!("S{s:02}"));
                                        let btn = if sel { btn.primary() } else { btn.ghost() };
                                        btn.on_click(cx.listener(move |this, _, _, cx| {
                                            this.selected_season = s;
                                            cx.notify();
                                        }))
                                    })),
                            )
                        })
                        .child(
                            div()
                                .id("hud-ep-scroll")
                                .max_h(px(176.))
                                .overflow_y_scrollbar()
                                .child(
                                    v_flex()
                                        .gap_1()
                                        .children(visible_eps.into_iter().map(|ep| {
                                            let is_current = ep.id == current_id;
                                            let next_ep = ep.clone();
                                            let row_bg = if is_current { hsla(264. / 360., 0.8, 0.6, 0.22) } else { hsla(0., 0., 1., 0.04) };
                                            h_flex()
                                                .id(SharedString::from(format!("hud-ep-{}", ep.key)))
                                                .justify_between()
                                                .items_center()
                                                .px_3()
                                                .py_2()
                                                .rounded(px(10.))
                                                .bg(row_bg)
                                                .when(is_current, |r| r.border_1().border_color(rgb(BRAND)))
                                                .cursor_pointer()
                                                .hover(|s| s.bg(rgb(CARD_ELEVATED)))
                                                .on_click(cx.listener(move |_, _, _, cx| {
                                                    if !is_current {
                                                        cx.emit(PlayEvent::SwitchEntry(next_ep.clone(), 0));
                                                    }
                                                }))
                                                .child(
                                                    h_flex()
                                                        .items_center()
                                                        .gap_2p5()
                                                        .child(div().text_xs().font_weight(FontWeight::BOLD).child(label(&ep)))
                                                        .child(div().text_xs().text_color(rgb(DIM)).child(format_bytes(ep.size))),
                                                )
                                                .when(is_current, |r| r.child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(BRAND)).child("Playing")))
                                        })),
                                ),
                        ),
                )
            })
    }

    fn render_external_save_control(&self, ext: &ExternalPlayContext, cx: &mut Context<Self>) -> Div {
        let saved = ext.saved_notice.is_some();
        let save_to_relay = ext.home_relay_configured && !ext.provider.eq_ignore_ascii_case("bittorrent");
        let label = if ext.saving {
            "Saving…"
        } else if saved {
            if save_to_relay {
                "Sent to Home Relay"
            } else {
                "Saved to PearTube"
            }
        } else if save_to_relay {
            "Save to Home Relay"
        } else {
            "Save to PearTube"
        };
        let btn = Button::new("hud-save-external")
            .small()
            .icon(Icon::new(if saved { Lucide::Check } else { Lucide::Download }))
            .label(label)
            .disabled(ext.saving || saved);
        let btn = if saved { btn.ghost() } else { btn.primary() };
        let btn = btn.on_click(cx.listener(|this, _, _, cx| {
            this.controls_until = Instant::now() + SHOW_FOR;
            cx.emit(PlayEvent::SaveExternal);
        }));
        h_flex()
            .items_center()
            .gap_2()
            .when_some(ext.save_error.clone(), |row, err| {
                row.child(
                    div()
                        .max_w(px(220.))
                        .truncate()
                        .px_2p5()
                        .py_1()
                        .rounded(px(8.))
                        .bg(hsla(0., 0.65, 0.25, 0.85))
                        .text_xs()
                        .text_color(rgb(DANGER))
                        .child(err),
                )
            })
            .child(btn)
    }

    fn render_controls(&self, fullscreen: bool, clock: String, cx: &mut Context<Self>) -> impl IntoElement {
        let busy = self.state.buffering && self.state.error.is_none();
        let shade = |angle: f32, alpha: f32| linear_gradient(angle, linear_color_stop(hsla(0., 0., 0., alpha), 0.), linear_color_stop(hsla(0., 0., 0., 0.), 1.));
        let overlay_button = |id: &'static str, icon: Icon, tooltip: &'static str| Button::new(id).ghost().icon(icon).tooltip(tooltip);

        let subtitles = self.track_menu(TrackKind::Subtitle, overlay_button("cc", Lucide::Captions.into(), "Subtitles"), Anchor::TopRight, cx);
        let audio = self.track_menu(TrackKind::Audio, overlay_button("audio", Lucide::Volume2.into(), "Audio"), Anchor::TopRight, cx);
        let ep_tag = self.entry.season.map(|_| format!(" · {}", label(&self.entry))).unwrap_or_default();

        v_flex()
            .absolute()
            .inset_0()
            .justify_between()
            .text_color(white())
            .child(
                fenced(h_flex())
                    .w_full()
                    .items_center()
                    .gap_1p5()
                    .px_3()
                    .py_2p5()
                    .bg(shade(180., 0.68))
                    .child(overlay_button("back", IconName::ArrowLeft.into(), "Back").on_click(cx.listener(|this, _, _, cx| this.leave(cx))))
                    .child(div().flex_1().ml_2().truncate().font_weight(FontWeight::SEMIBOLD).child(format!("{}{ep_tag}", self.entry.title)))
                    .when_some(
                        self.external_ctx.as_ref().filter(|e| e.can_save_to_peartube),
                        |row, ext| row.child(self.render_external_save_control(ext, cx)),
                    )
                    .children(audio)
                    .children(subtitles)
                    .child(
                        overlay_button("hud-minimize", Lucide::Minimize2.into(), "Mini-player (M)")
                            .on_click(cx.listener(|_, _, _, cx| cx.emit(PlayEvent::Minimize))),
                    )
                    .child({
                        let btn = Button::new("hud-cast").icon(Icon::new(Lucide::Cast)).tooltip("Play on TV");
                        let btn = if self.cast_open { btn.primary().small() } else { btn.ghost() };
                        btn.on_click(cx.listener(|this, _, _, cx| {
                            if this.cast_open {
                                cx.emit(PlayEvent::DismissCast);
                            } else {
                                cx.emit(PlayEvent::Cast(this.entry.clone(), this.current_position_ms()));
                            }
                        }))
                    })
                    .child({
                        let btn = Button::new("hud-info").icon(Icon::new(Lucide::Info)).tooltip(if self.episodes.len() > 1 { "Episodes & Info" } else { "Stream Info & Versions" });
                        let btn = if self.info_open { btn.primary().small() } else { btn.ghost() };
                        btn.on_click(cx.listener(|this, _, _, cx| {
                            this.info_open = !this.info_open;
                            if this.info_open {
                                this.queue_open = false;
                            }
                            this.controls_until = Instant::now() + SHOW_FOR;
                            this.sync_overlay();
                            cx.notify();
                        }))
                    }),
            )
            .child(
                h_flex()
                    .justify_center()
                    .gap_12()
                    .child(fenced(div()).child(
                        overlay_button("skip-back", Lucide::RotateCcw.into(), "Back 10 seconds")
                            .with_size(px(48.))
                            .on_click(cx.listener(|this, _, window, cx| this.skip(false, window, cx))),
                    ))
                    .child(if busy {
                        div().size(px(60.)).into_any_element()
                    } else {
                        let (icon, tooltip) = if self.state.playing { (IconName::Pause, "Pause") } else { (IconName::Play, "Play") };
                        fenced(div())
                            .child(
                                overlay_button("play", icon.into(), tooltip)
                                    .with_size(px(60.))
                                    .rounded(px(30.))
                                    .bg(hsla(0., 0., 0., 0.42))
                                    .on_click(cx.listener(|this, _, window, cx| this.toggle_play(window, cx))),
                            )
                            .into_any_element()
                    })
                    .child(fenced(div()).child(
                        overlay_button("skip-forward", IconName::RotateCw.into(), "Forward 10 seconds")
                            .with_size(px(48.))
                            .on_click(cx.listener(|this, _, window, cx| this.skip(true, window, cx))),
                    )),
            )
            .child(
                fenced(v_flex())
                    .w_full()
                    .px_4()
                    .pb_3()
                    .bg(shade(0., 0.78))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(div().flex_1().ml_1().text_sm().child(clock))
                            .child(self.render_queue_bar_controls(cx))
                            .child(
                                overlay_button("fullscreen", if fullscreen { IconName::Minimize } else { IconName::Maximize }.into(), if fullscreen { "Windowed" } else { "Fullscreen" })
                                    .on_click(cx.listener(|this, _, window, _| this.toggle_fullscreen_smooth(window))),
                            ),
                    )
                    .child(
                        div()
                            .relative()
                            .h(px(20.))
                            .flex()
                            .items_center()
                            .children(self.seek.as_ref().map(|(seek, _)| Slider::new(seek).bg(rgb(BRAND)).text_color(white())))
                            // Chapter gaps over the track; the slider keeps all pointer input.
                            .children(
                                chapter_gap_fractions(
                                    &self.normalized_chapters(),
                                    self.state.duration.map(|d| d.as_millis() as u64).unwrap_or(0),
                                )
                                .into_iter()
                                .map(|frac| {
                                    div()
                                        .absolute()
                                        .top(px(6.))
                                        .left(relative(frac))
                                        .w(px(3.))
                                        .h(px(8.))
                                        .bg(hsla(0., 0., 0., 0.9))
                                }),
                            ),
                    ),
            )
    }

    fn render_queue_bar_controls(&self, cx: &mut Context<Self>) -> Div {
        let has_next = self.queue.has_next();
        let upcoming_count = self.queue.upcoming_count();
        let next_tip: SharedString = self
            .queue
            .next_item()
            .map(|n| {
                if n.subtitle.is_empty() {
                    format!("Next: {}", n.title).into()
                } else {
                    format!("Next: {} · {}", n.title, n.subtitle).into()
                }
            })
            .unwrap_or_else(|| "Play next in queue".into());
        let up_next_lbl = if upcoming_count > 0 {
            format!("Up Next ({upcoming_count})")
        } else {
            "Up Next".to_string()
        };
        let queue_icon = if self.queue.shuffle {
            Lucide::Shuffle
        } else {
            Lucide::ListMusic
        };

        h_flex()
            .items_center()
            .gap_1p5()
            .when_some(self.advancing_label.clone(), |row, lbl| {
                row.child(
                    h_flex()
                        .items_center()
                        .gap_1p5()
                        .px_2p5()
                        .py_1()
                        .rounded(px(8.))
                        .bg(hsla(0., 0., 0., 0.45))
                        .child(Spinner::new().small().color(white()))
                        .child(div().text_xs().text_color(white()).child(lbl)),
                )
            })
            .when(has_next, |row| {
                row.child(
                    Button::new("hud-queue-next")
                        .ghost()
                        .small()
                        .disabled(self.advancing_label.is_some())
                        .icon(Icon::new(Lucide::SkipForward))
                        .label("Next")
                        .tooltip(next_tip)
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.controls_until = Instant::now() + SHOW_FOR;
                            cx.emit(PlayEvent::NextInQueue);
                        })),
                )
            })
            .when(has_next || self.queue_open, |row| {
                let btn = Button::new("hud-queue-toggle")
                    .small()
                    .icon(Icon::new(queue_icon))
                    .label(up_next_lbl)
                    .tooltip("Up Next queue");
                let btn = if self.queue_open { btn.primary() } else { btn.ghost() };
                row.child(btn.on_click(cx.listener(|this, _, _, cx| {
                    this.queue_open = !this.queue_open;
                    if this.queue_open {
                        this.info_open = false;
                    }
                    this.controls_until = Instant::now() + SHOW_FOR;
                    this.sync_overlay();
                    cx.notify();
                })))
            })
    }

    fn render_queue_header(&self, heading: String, cx: &mut Context<Self>) -> Div {
        let shuffle_on = self.queue.shuffle;
        h_flex()
            .justify_between()
            .items_start()
            .gap_2()
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_1()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(div().text_lg().font_weight(FontWeight::BOLD).truncate().child("Up Next"))
                            .when(shuffle_on, |row| {
                                row.child(
                                    h_flex()
                                        .items_center()
                                        .gap_1()
                                        .px_2()
                                        .py_0p5()
                                        .rounded(px(6.))
                                        .bg(hsla(264. / 360., 0.8, 0.6, 0.24))
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(rgb(BRAND_HOVER))
                                        .child(Icon::new(Lucide::Shuffle).text_color(rgb(BRAND_HOVER)))
                                        .child("Shuffle"),
                                )
                            }),
                    )
                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(heading)),
            )
            .child(
                Button::new("hud-queue-close")
                    .ghost()
                    .small()
                    .icon(IconName::Close)
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.queue_open = false;
                        this.sync_overlay();
                        cx.notify();
                    })),
            )
    }

    fn render_queue_now_playing(cur: VideoQueueRow) -> Div {
        v_flex()
            .gap_1p5()
            .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("NOW PLAYING"))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .px_3()
                    .py_2()
                    .rounded(px(10.))
                    .bg(hsla(264. / 360., 0.8, 0.6, 0.22))
                    .border_1()
                    .border_color(rgb(BRAND))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(div().text_xs().font_weight(FontWeight::BOLD).truncate().child(cur.title))
                            .when(!cur.subtitle.is_empty(), |c| {
                                c.child(div().text_xs().text_color(rgb(DIM)).truncate().child(cur.subtitle))
                            }),
                    )
                    .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(BRAND_HOVER)).child("Playing")),
            )
    }

    fn render_queue_drawer(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let heading = if self.queue.label.is_empty() {
            "Up Next".to_string()
        } else {
            self.queue.label.clone()
        };
        let upcoming_len = self.queue.upcoming.len();

        fenced(v_flex())
            .id("hud-queue-drawer")
            .absolute()
            .top(px(58.))
            .right(px(20.))
            .w(px(400.))
            .max_h(px(540.))
            .rounded(px(20.))
            .bg(hsla(224. / 360., 0.34, 0.08, 0.95))
            .border_1()
            .border_color(float_edge())
            .shadow_xl()
            .p_5()
            .gap_3()
            .text_color(rgb(INK))
            .child(self.render_queue_header(heading, cx))
            .when_some(self.queue.current.clone(), |col, cur| {
                col.child(Self::render_queue_now_playing(cur))
            })
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(DIM))
                            .child(format!("UPCOMING ({upcoming_len})")),
                    )
                    .when(upcoming_len > 0, |row| {
                        row.child(
                            h_flex()
                                .items_center()
                                .gap_1()
                                .child(
                                    Button::new("hud-queue-shuffle")
                                        .ghost()
                                        .small()
                                        .disabled(upcoming_len < 2)
                                        .icon(Icon::new(Lucide::Shuffle))
                                        .label("Shuffle")
                                        .tooltip("Shuffle upcoming items")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controls_until = Instant::now() + SHOW_FOR;
                                            cx.emit(PlayEvent::ShuffleUpcoming);
                                        })),
                                )
                                .child(
                                    Button::new("hud-queue-clear")
                                        .ghost()
                                        .small()
                                        .label("Clear")
                                        .tooltip("Clear upcoming queue")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.controls_until = Instant::now() + SHOW_FOR;
                                            cx.emit(PlayEvent::ClearQueue);
                                        })),
                                ),
                        )
                    }),
            )
            .child(if upcoming_len == 0 {
                div()
                    .py_4()
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child("Nothing queued next.")
                    .into_any_element()
            } else {
                div()
                    .id("hud-queue-scroll")
                    .max_h(px(280.))
                    .overflow_y_scrollbar()
                    .child(
                        v_flex()
                            .gap_1()
                            .children(self.queue.upcoming.iter().enumerate().map(|(pos, row)| {
                                self.render_queue_row(row, pos == 0, cx)
                            })),
                    )
                    .into_any_element()
            })
    }

    fn render_queue_row(&self, row: &VideoQueueRow, is_next: bool, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let jump_idx = row.index;
        let rm_idx = row.index;
        let busy = self.advancing_label.is_some();

        h_flex()
            .id(SharedString::from(format!("hud-q-row-{jump_idx}")))
            .items_center()
            .gap_1p5()
            .px_2p5()
            .py_1p5()
            .rounded(px(10.))
            .bg(if is_next {
                hsla(264. / 360., 0.5, 0.45, 0.14)
            } else {
                hsla(0., 0., 1., 0.04)
            })
            .hover(|s| s.bg(rgb(CARD_ELEVATED)))
            .child(
                h_flex()
                    .id(SharedString::from(format!("hud-q-jump-{jump_idx}")))
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_2()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        if !busy {
                            this.controls_until = Instant::now() + SHOW_FOR;
                            cx.emit(PlayEvent::JumpQueue(jump_idx));
                        }
                    }))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_1p5()
                                    .when(is_next, |r| {
                                        r.child(
                                            div()
                                                .px_1p5()
                                                .py_0p5()
                                                .rounded(px(5.))
                                                .bg(hsla(150. / 360., 0.65, 0.35, 0.25))
                                                .text_xs()
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(rgb(ACCENT))
                                                .child("Next"),
                                        )
                                    })
                                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).truncate().child(row.title.clone())),
                            )
                            .when(!row.subtitle.is_empty(), |col| {
                                col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(row.subtitle.clone()))
                            }),
                    ),
            )
            .child(
                Button::new(SharedString::from(format!("hud-q-rm-{rm_idx}")))
                    .ghost()
                    .small()
                    .icon(IconName::Close)
                    .tooltip("Remove from queue")
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.controls_until = Instant::now() + SHOW_FOR;
                        cx.emit(PlayEvent::RemoveQueue(rm_idx));
                    })),
            )
    }

    fn render_skip_prompt_pill(&self, prompt: SkipPrompt, cx: &mut Context<Self>) -> impl IntoElement {
        let dismiss_key = prompt.key.clone();
        let action_key = prompt.key.clone();
        let action_is_next = prompt.action_is_next;
        let target_ms = prompt.target_ms;
        let next_caption = if action_is_next {
            self.queue.next_item().map(|n| {
                if n.subtitle.is_empty() {
                    n.title.clone()
                } else {
                    format!("{} · {}", n.subtitle, n.title)
                }
            })
        } else {
            None
        };

        fenced(h_flex())
            .id("hud-skip-prompt-pill")
            .absolute()
            .right(px(24.))
            .bottom(px(88.))
            .items_center()
            .gap_2()
            .px_3()
            .py_2()
            .rounded(px(14.))
            .bg(hsla(224. / 360., 0.34, 0.08, 0.92))
            .border_1()
            .border_color(over_video_edge())
            .shadow_xl()
            .text_color(white())
            .when_some(next_caption, |pill, caption| {
                pill.child(
                    div()
                        .max_w(px(220.))
                        .truncate()
                        .text_xs()
                        .text_color(rgb(DIM))
                        .child(caption),
                )
            })
            .child(
                Button::new("hud-skip-prompt-action")
                    .primary()
                    .small()
                    .icon(Icon::new(Lucide::SkipForward))
                    .label(format!("{}  ↵", prompt.label))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.dismissed_skip_keys.insert(action_key.clone());
                        if action_is_next {
                            cx.emit(PlayEvent::NextInQueue);
                        } else if let (Some(player), Some(ms)) = (&this.player, target_ms) {
                            player.seek(Duration::from_millis(ms));
                            this.state = this.read_state();
                        }
                        this.sync_overlay();
                        cx.notify();
                    })),
            )
            .when(action_is_next, |pill| {
                pill.child(
                    Button::new("hud-skip-prompt-dismiss")
                        .ghost()
                        .xsmall()
                        .icon(IconName::Close)
                        .tooltip("Stay on this video")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.dismissed_skip_keys.insert(dismiss_key.clone());
                            this.sync_overlay();
                            cx.notify();
                        })),
                )
            })
    }
}

impl Render for PlayScreen {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let fullscreen = window.is_fullscreen();
        let st = &self.state;
        let shown = self.dragging.map(Duration::from_secs_f32).unwrap_or(st.position);
        let clock = match st.duration {
            Some(duration) => format!("{} / {}", clock(shown), clock(duration)),
            None if st.buffering || st.position.is_zero() => "Loading…".into(),
            None => clock(st.position),
        };
        let busy = st.buffering && st.error.is_none();
        let error = self.open_error.clone().or_else(|| st.error.clone());
        let (placer, mover) = (cx.entity().downgrade(), cx.entity().downgrade());

        let has_pic = self.has_picture();
        let skip_prompt = (!self.info_open && !self.queue_open && !self.cast_open)
            .then(|| self.active_skip_prompt())
            .flatten();
        let slot = div()
            .id("video")
            .relative()
            .size_full()
            // Keep a velvet black cinema curtain until the decoder actually presents its first frame,
            // preventing any frozen Library frame or Metal swapchain flash during the transition!
            .when(!has_pic, |this| this.bg(black()))
            .child(
                canvas(
                    move |bounds, window, cx| {
                        let _ = placer.update(cx, |this, _| this.place(bounds, window));
                    },
                    move |bounds, _, window, _| {
                        window.on_mouse_event(move |event: &MouseMoveEvent, phase, window, cx| {
                            if phase == DispatchPhase::Bubble && bounds.contains(&event.position) {
                                let _ = mover.update(cx, |this, cx| this.poke(window, cx));
                            }
                        });
                    },
                )
                .absolute()
                .size_full(),
            )
            .on_click(cx.listener(|this, event: &ClickEvent, window, cx| this.click(event.click_count(), window, cx)))
            .when(busy || (!has_pic && error.is_none()), |this| {
                this.child(div().absolute().inset_0().flex().items_center().justify_center().child(Spinner::new().large().color(white())))
            })
            .when_some(error, |this, error| {
                this.child(div().absolute().inset_0().bg(rgb(BG)).flex().items_center().justify_center().child(div().p_4().rounded(px(14.)).bg(rgb(CARD)).text_color(rgb(DANGER)).child(error)))
            })
            .when(self.controls_shown(), |this| this.child(self.render_controls(fullscreen, clock, cx)))
            .when_some(skip_prompt, |this, prompt| this.child(self.render_skip_prompt_pill(prompt, cx)))
            .when(self.info_open, |this| this.child(self.render_info_drawer(cx)))
            .when(self.queue_open, |this| this.child(self.render_queue_drawer(cx)));

        v_flex()
            .size_full()
            .track_focus(&self.focus)
            .key_context(CONTEXT)
            .on_action(cx.listener(|this, _: &TogglePlay, window, cx| this.toggle_play(window, cx)))
            .on_action(cx.listener(|this, _: &ActivateSkipPrompt, _, cx| this.activate_skip_prompt(cx)))
            .on_action(cx.listener(|this, _: &SkipBack, window, cx| this.skip(false, window, cx)))
            .on_action(cx.listener(|this, _: &SkipForward, window, cx| this.skip(true, window, cx)))
            .on_action(cx.listener(|this, _: &ToggleFullscreen, window, _| this.toggle_fullscreen_smooth(window)))
            .on_action(cx.listener(|_, _: &Minimize, _, cx| cx.emit(PlayEvent::Minimize)))
            .on_action(cx.listener(|this, _: &Back, window, cx| this.back(window, cx)))
            .child(slot)
    }
}

fn fenced(element: Div) -> Div {
    element.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
}


fn spec_row(k: &'static str, v: String) -> Div {
    h_flex()
        .justify_between()
        .items_baseline()
        .gap_3()
        .child(div().text_xs().text_color(rgb(DIM)).flex_shrink_0().child(k))
        .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(INK)).text_right().truncate().child(v))
}

fn resolution_tier(w: u32, h: u32) -> Option<&'static str> {
    if w == 0 || h == 0 {
        None
    } else if w >= 3800 || h >= 2100 {
        Some("4K UHD")
    } else if w >= 2500 || h >= 1400 {
        Some("1440p QHD")
    } else if w >= 1900 || h >= 1000 {
        Some("1080p HD")
    } else if w >= 1200 || h >= 700 {
        Some("720p HD")
    } else {
        Some("SD")
    }
}

fn aspect_label(w: u32, h: u32) -> String {
    if h == 0 {
        return "—".into();
    }
    let r = w as f64 / h as f64;
    if (r - 16.0 / 9.0).abs() < 0.06 {
        "16:9".into()
    } else if (r - 4.0 / 3.0).abs() < 0.06 {
        "4:3".into()
    } else {
        format!("{r:.2}:1")
    }
}

fn pretty_codec(raw: &str) -> String {
    match raw.to_lowercase().as_str() {
        "hevc" | "h265" => "HEVC · H.265".into(),
        "h264" | "avc" | "avc1" => "AVC · H.264".into(),
        "av1" => "AV1".into(),
        "vp9" => "VP9".into(),
        "vp8" => "VP8".into(),
        "mpeg4" | "xvid" | "divx" => "MPEG-4".into(),
        "mpeg2video" | "mpeg2" => "MPEG-2".into(),
        "mpeg1video" | "mpeg1" => "MPEG-1".into(),
        "vc1" => "VC-1".into(),
        "eac3" | "ec-3" => "Dolby E-AC-3".into(),
        "ac3" => "Dolby AC-3".into(),
        "truehd" => "Dolby TrueHD".into(),
        "mlp" => "Meridian Lossless".into(),
        "dts" | "dca" => "DTS-HD / DTS".into(),
        "flac" => "FLAC Lossless".into(),
        "alac" => "ALAC Lossless".into(),
        "wavpack" => "WavPack Lossless".into(),
        "als" => "MPEG-4 ALS".into(),
        "ape" => "Monkey's Audio".into(),
        "tak" => "TAK Lossless".into(),
        "tta" => "True Audio".into(),
        "shorten" => "Shorten Lossless".into(),
        "dsd_lsbf" | "dsd_msbf" | "dsd_lsbf_planar" | "dsd_msbf_planar" => "DSD SACD".into(),
        "aac" => "AAC".into(),
        "opus" => "Opus".into(),
        "vorbis" => "Vorbis".into(),
        "mp3" => "MP3".into(),
        "pcm_s16le" | "pcm_s24le" | "pcm_s32le" | "pcm_f32le" | "pcm_f64le" | "pcm" => "Linear PCM".into(),
        "subrip" | "srt" => "SubRip".into(),
        "ass" | "ssa" => "ASS".into(),
        "hdmv_pgs_subtitle" | "pgs" => "PGS".into(),
        "dvd_subtitle" | "vobsub" => "VobSub".into(),
        "mov_text" | "tx3g" => "TX3G".into(),
        other => other.to_uppercase(),
    }
}

fn pretty_decoder(dec: &str) -> (String, bool) {
    let lower = dec.to_lowercase();
    let hw = lower.contains("avplayer") || lower.contains("videotoolbox") || lower.contains("mediacodec") || lower.contains("hardware") || lower.contains("hw");
    (format!("{} · {dec}", if hw { "HW" } else { "SW" }), hw)
}

/// The seek that starts the playback at `ms`. A place from another copy counts only if it is one to resume in a file of
/// this length; else the playback starts at the beginning.
fn start_seek(ms: u64, other_copy: bool, duration: Duration) -> Option<Duration> {
    let duration_ms = duration.as_millis() as u64;
    let place = WatchProgress { position_ms: ms, duration_ms, ..Default::default() };
    (!other_copy || resume_ms(&place) > 0).then_some(Duration::from_millis(ms))
}

/// With the video lost and no sound nothing plays: the film stays at `played`, whatever the clock and the end say.
/// Without a duration, as for a film that never played, no caller saves a position.
fn or_stopped_at(mut st: State, played: Duration) -> State {
    if st.error.is_some() && st.video.is_none() && st.audio.is_none() {
        st.ended = false;
        st.position = played;
        st.duration = st.duration.filter(|_| !played.is_zero());
    }
    st
}

fn overlay_needed(has_picture: bool, buffering: bool, has_error: bool, controls_shown: bool) -> bool {
    !has_picture || buffering || has_error || controls_shown
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BackAction {
    DismissCast,
    CloseInfo,
    ExitFullscreen,
    Leave,
}

fn escape_action(cast_open: bool, info_open: bool, is_fullscreen: bool) -> BackAction {
    if cast_open {
        BackAction::DismissCast
    } else if info_open {
        BackAction::CloseInfo
    } else if is_fullscreen {
        BackAction::ExitFullscreen
    } else {
        BackAction::Leave
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::{BackAction, State, escape_action, or_stopped_at, overlay_needed, start_seek};

    #[test]
    fn a_resume_does_not_start_in_the_last_part_of_a_shorter_copy() {
        let start = |minutes: u64, other_copy| {
            start_seek(6_000_000, other_copy, Duration::from_secs(minutes * 60)).map(|at| at.as_secs())
        };
        assert_eq!(start(120, true), Some(6_000));
        // The place was saved for this very copy.
        assert_eq!(start(105, false), Some(6_000));
        assert_eq!((start(90, true), start(105, true)), (None, None));
    }

    #[test]
    fn a_refused_film_without_sound_saves_only_a_place_that_played() {
        let length = Duration::from_secs(90 * 60);
        let end = State {
            error: Some("unsupported video".into()),
            ended: true,
            position: length,
            duration: Some(length),
            ..State::default()
        };
        let stopped = |st: &State, played| {
            let st = or_stopped_at(st.clone(), played);
            (st.ended, st.position, st.duration)
        };
        let played = Duration::from_secs(60);
        assert_eq!(stopped(&end, played), (false, played, Some(length)));
        // The place of a longer copy does not count in this one, so there is nothing to save.
        let refused = start_seek(6_000_000, true, length).unwrap_or_default();
        assert_eq!(stopped(&end, refused), (false, Duration::ZERO, None));
        let with_sound = State { audio: Some(1), ..end };
        assert_eq!(stopped(&with_sound, played), (true, length, Some(length)));
    }

    #[test]
    fn escape_exits_overlays_then_fullscreen_then_leaves() {
        assert_eq!(escape_action(true, true, true), BackAction::DismissCast);
        assert_eq!(escape_action(false, true, true), BackAction::CloseInfo);
        assert_eq!(escape_action(false, false, true), BackAction::ExitFullscreen);
        assert_eq!(escape_action(false, false, false), BackAction::Leave);
    }

    #[test]
    fn overlay_hides_only_during_clean_idle_playback() {
        assert!(!overlay_needed(true, false, false, false));
        assert!(overlay_needed(false, false, false, false));
        assert!(overlay_needed(true, true, false, false));
        assert!(overlay_needed(true, false, true, false));
        assert!(overlay_needed(true, false, false, true));
    }
}
