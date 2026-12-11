//! Grayjay-style External Video Watch & Creator Channel views for macOS Desktop.
//! Resolves playable streams (`/v1/discover/watch`) and creator uploads (`/v1/discover/channel`),
//! hands all video qualities to `PlayScreen` for mid-playback switching, and wires chapters,
//! Up Next related videos, Follow/Following toggles, and Save-to-PearTube actions.

#![forbid(unsafe_code)]

use std::collections::HashSet;
use std::time::{SystemTime, UNIX_EPOCH};

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::Input;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::{Entry, MusicMeta};

use crate::api::{
    AcquireRequest, ApiClient, DiscoverChannelResult, DiscoverFollowRequest, DiscoverItem,
    DiscoverWatchCreator, DiscoverWatchResult, VideoChapter, VideoQualityOption,
    discover_source_label, fetch_discover_channel_page, fetch_discover_watch, format_duration,
    run_blocking,
};
use crate::app::{ChannelSort, DetailView, DiscoverItemStatus, ExternalPlayLaunch, PearTube};
use crate::catalog::monogram;
use crate::external_api::ExternalPlayContext;
use crate::external_intent::ExternalIntent;
use crate::list::column;
use crate::playback_continuity::filter_unseen_related;
use crate::sleeves::video_art;
use crate::theme::{
    ACCENT, BG, BRAND, BRAND_ON, CARD, CARD_ELEVATED, DANGER, DIM, INK, PEARL, art_edge,
    PEARL_INK,
};
use crate::video_queue::VideoQueueItem;

fn format_compact_count(n: u64) -> String {
    if n >= 1_000_000_000 {
        format!("{:.1}B", n as f64 / 1_000_000_000.0)
    } else if n >= 1_000_000 {
        format!("{:.1}M", n as f64 / 1_000_000.0)
    } else if n >= 1_000 {
        format!("{:.1}K", n as f64 / 1_000.0)
    } else {
        n.to_string()
    }
}

fn format_view_count(views: u64) -> String {
    if views == 1 {
        "1 view".to_string()
    } else {
        format!("{} views", format_compact_count(views))
    }
}

fn format_relative_published_ms(published_at_ms: u64) -> String {
    if published_at_ms == 0 {
        return String::new();
    }
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if now_ms == 0 || published_at_ms > now_ms {
        return String::new();
    }
    let delta_s = (now_ms - published_at_ms) / 1000;
    if delta_s < 60 {
        "Just now".to_string()
    } else if delta_s < 3600 {
        format!("{}m ago", delta_s / 60)
    } else if delta_s < 86_400 {
        format!("{}h ago", delta_s / 3600)
    } else if delta_s < 86_400 * 30 {
        let d = delta_s / 86_400;
        if d == 1 { "1 day ago".to_string() } else { format!("{d} days ago") }
    } else if delta_s < 86_400 * 365 {
        let m = (delta_s / (86_400 * 30)).max(1);
        if m == 1 { "1 mo ago".to_string() } else { format!("{m} mos ago") }
    } else {
        let y = (delta_s / (86_400 * 365)).max(1);
        if y == 1 { "1 yr ago".to_string() } else { format!("{y} yrs ago") }
    }
}

fn format_resolution_badge(height: Option<u64>) -> Option<String> {
    let h = height.filter(|&v| v >= 360)?;
    if h >= 2160 {
        Some("4K".to_string())
    } else if h >= 1440 {
        Some("1440p".to_string())
    } else if h >= 1080 {
        Some("1080p".to_string())
    } else if h >= 720 {
        Some("720p".to_string())
    } else {
        Some(format!("{h}p"))
    }
}

fn channel_tab_label(tab: &str) -> &'static str {
    match tab {
        "streams" | "live" | "livestreams" => "Live",
        "shorts" => "Shorts",
        _ => "Videos",
    }
}

fn quality_display_label(q: &VideoQualityOption) -> String {
    let base = if !q.label.trim().is_empty() {
        q.label.trim().to_string()
    } else if q.height > 0 {
        format!("{}p", q.height)
    } else {
        "Audio only".to_string()
    };
    if q.codec.trim().is_empty() {
        base
    } else {
        format!("{base} · {}", q.codec.trim())
    }
}

fn quality_to_entry(video: &DiscoverWatchResult, q: &VideoQualityOption, client: &ApiClient) -> Entry {
    Entry {
        key: format!("extvid:{}:{}", video.id, q.id),
        id: video.acquire_id.clone(),
        title: video.title.clone(),
        stream_url: client.resolve_api_url(&q.stream_url),
        source: quality_display_label(q),
        source_kind: "discover-video".to_string(),
        base_title: video.title.clone(),
        ..Entry::default()
    }
}

fn fallback_watch_entry(video: &DiscoverWatchResult, client: &ApiClient) -> Entry {
    let qid = if video.selected_quality.is_empty() {
        "default"
    } else {
        video.selected_quality.as_str()
    };
    Entry {
        key: format!("extvid:{}:{qid}", video.id),
        id: video.acquire_id.clone(),
        title: video.title.clone(),
        stream_url: client.resolve_api_url(&video.stream_url),
        source: video.source_label().to_string(),
        source_kind: "discover-video".to_string(),
        base_title: video.title.clone(),
        ..Entry::default()
    }
}

fn preview_description(desc: &str, max_chars: usize) -> (String, bool) {
    let trimmed = desc.trim();
    let count = trimmed.chars().count();
    if count <= max_chars {
        return (trimmed.to_string(), false);
    }
    let clipped: String = trimmed.chars().take(max_chars).collect();
    (format!("{}…", clipped.trim_end()), true)
}

struct DiscoverPlayOpts {
    start_ms: u64,
    quality_override: Option<String>,
    preserve_queue: bool,
}

impl PearTube {
    pub fn open_external_video(
        &mut self,
        url: String,
        source: Option<String>,
        auto_play: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let clean_url = url.trim().to_string();
        if clean_url.is_empty() {
            return;
        }
        if let Some(DetailView::CreatorChannel { source: ch_s, url: ch_u, name: ch_n }) = &self.detail {
            self.ext_video_return_channel = Some((ch_s.clone(), ch_u.clone(), ch_n.clone()));
        } else if !matches!(self.detail, Some(DetailView::ExternalVideo(_))) {
            self.ext_video_return_channel = None;
        }
        let same_url = self.ext_video_url == clean_url;
        self.detail = Some(DetailView::ExternalVideo(clean_url.clone()));
        self.ext_video_url = clean_url.clone();
        self.ext_video_loading = true;
        self.ext_video_error = None;
        self.ext_video_desc_expanded = false;
        if !same_url {
            self.ext_video = None;
            self.ext_video_quality = None;
        }

        let Some(api_url) = self.status.as_ref().and_then(|s| s.api_url.clone()).filter(|u| !u.is_empty()) else {
            self.ext_video_loading = false;
            self.ext_video_error = Some("Local engine is still starting — try again in a moment.".into());
            cx.notify();
            return;
        };

        self.ext_video_seq = self.ext_video_seq.wrapping_add(1);
        let seq = self.ext_video_seq;
        let req_url = clean_url.clone();
        let req_source = source.filter(|s| !s.trim().is_empty());
        cx.notify();

        cx.spawn_in(window, async move |this, cx| {
            let res = run_blocking(move || {
                fetch_discover_watch(&api_url, &req_url, req_source.as_deref(), None, false)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                if this.ext_video_seq != seq {
                    return;
                }
                this.ext_video_loading = false;
                match outcome {
                    Ok(video) => {
                        this.ext_video_quality = Some(video.selected_quality.clone());
                        this.ext_video_error = None;
                        this.prefetch_ext_video_thumbs(&video, cx);
                        this.ext_video = Some(video);
                        if auto_play {
                            this.play_external_video_at(0, None, window, cx);
                        }
                    }
                    Err(err) => {
                        this.ext_video_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn play_external_video_at(
        &mut self,
        start_ms: u64,
        quality_override: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(video) = self.ext_video.clone() else {
            return;
        };
        let same_queued = self
            .video_queue_index
            .and_then(|idx| self.video_queue.get(idx))
            .and_then(VideoQueueItem::discover_url)
            .is_some_and(|u| u == video.webpage_url.trim());
        self.play_resolved_discover_video(
            video,
            DiscoverPlayOpts {
                start_ms,
                quality_override,
                preserve_queue: same_queued,
            },
            window,
            cx,
        );
    }

    fn play_resolved_discover_video(
        &mut self,
        video: DiscoverWatchResult,
        opts: DiscoverPlayOpts,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let DiscoverPlayOpts {
            start_ms,
            quality_override,
            preserve_queue,
        } = opts;
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };

        let target_qid = quality_override
            .filter(|q| !q.trim().is_empty())
            .or_else(|| self.ext_video_quality.clone())
            .unwrap_or_else(|| video.selected_quality.clone());

        let formats: Vec<Entry> = video
            .qualities
            .iter()
            .filter(|q| !q.stream_url.trim().is_empty())
            .map(|q| quality_to_entry(&video, q, &client))
            .collect();

        let selected_opt = video
            .qualities
            .iter()
            .find(|q| q.id.eq_ignore_ascii_case(&target_qid))
            .or_else(|| video.qualities.first());

        let selected_entry = match selected_opt {
            Some(q) => {
                self.ext_video_quality = Some(q.id.clone());
                quality_to_entry(&video, q, &client)
            }
            None => fallback_watch_entry(&video, &client),
        };

        if selected_entry.stream_url.trim().is_empty() {
            self.fail("No playable stream URL available for this video.".into(), cx);
            return;
        }

        if self.cast.session.is_some() {
            self.cast_entry_or_sheet(selected_entry, start_ms, window, cx);
            return;
        }

        self.update_discover_video_queue(&video, preserve_queue);

        let in_lib = self.ext_video_library_status(&video) == DiscoverItemStatus::InLibrary;
        let ext_ctx = ExternalPlayContext {
            token: video.webpage_url.clone(),
            media_id: video.acquire_id.clone(),
            title: video.title.clone(),
            year: None,
            season: None,
            episode: None,
            provider: "discover-video".to_string(),
            can_save_to_peartube: !video.webpage_url.is_empty(),
            home_relay_configured: false,
            saving: false,
            saved_notice: in_lib.then(|| "In your PearTube library".to_string()),
            save_error: None,
        };

        let formats_arg = (!formats.is_empty()).then_some(formats);
        self.play_with_external_formats(
            selected_entry,
            start_ms,
            ExternalPlayLaunch {
                ctx: Some(ext_ctx),
                formats: formats_arg,
                chapters: video.chapters,
            },
            window,
            cx,
        );
    }

    fn update_discover_video_queue(&mut self, video: &DiscoverWatchResult, preserve_queue: bool) {
        let cur_url = video.webpage_url.trim();
        if !cur_url.is_empty() {
            self.watched_discover_urls.insert(cur_url.to_string());
        }
        let ext_url = self.ext_video_url.trim();
        if !ext_url.is_empty() {
            self.watched_discover_urls.insert(ext_url.to_string());
        }

        let unseen = filter_unseen_related(&video.related, &self.watched_discover_urls);
        if preserve_queue && !self.video_queue.is_empty() {
            let existing: HashSet<String> = self
                .video_queue
                .iter()
                .filter_map(VideoQueueItem::discover_url)
                .map(str::to_string)
                .collect();
            for item in unseen {
                let u = item.url.trim();
                if !existing.contains(u) {
                    self.video_queue.push(VideoQueueItem::from_discover_item(&item));
                }
            }
            return;
        }

        let mut items = Vec::with_capacity(1 + unseen.len());
        items.push(VideoQueueItem::from_discover_watch(video));
        for item in &unseen {
            items.push(VideoQueueItem::from_discover_item(item));
        }
        self.video_queue = items;
        self.video_queue_index = Some(0);
        self.video_queue_shuffle = false;
        let creator = video.creator.display_name().trim();
        self.video_queue_label = if creator.is_empty() {
            "Up Next".to_string()
        } else {
            format!("Up Next · {creator}")
        };
        self.last_prewarmed_queue_id = None;
    }

    #[allow(clippy::too_many_arguments)]
    pub fn resolve_and_play_discover_video(
        &mut self,
        url: String,
        source: String,
        title: String,
        start_ms: u64,
        seq: u64,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(api_url) = self
            .status
            .as_ref()
            .and_then(|s| s.api_url.clone())
            .filter(|u| !u.is_empty())
        else {
            self.fail("Local engine is still starting — wait a moment and try again.".into(), cx);
            return;
        };
        let label = if title.trim().is_empty() {
            "Loading next video…".to_string()
        } else {
            format!("Loading {}…", title.trim())
        };
        self.set_player_advancing(Some(label), cx);
        let req_url = url.trim().to_string();
        let req_source = (!source.trim().is_empty()).then(|| source.trim().to_string());
        cx.notify();

        let weak = cx.entity().downgrade();
        let mut intent = ExternalIntent::from_external_resolve(
            req_url.clone(),
            seq as u32,
            None,
            weak,
        );
        intent.start_resolving();
        let intent_for_task = intent.clone();

        cx.spawn_in(window, async move |this, cx| {
            let fetch_url = req_url.clone();
            let res = run_blocking(move || {
                fetch_discover_watch(&api_url, &fetch_url, req_source.as_deref(), None, false)
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update_in(cx, |this, window, cx| {
                if this.video_queue_play_seq != seq {
                    return;
                }
                if !intent_for_task.is_valid_for(seq as u32, None) || !intent_for_task.can_recover() {
                    return; // intent invalidation for async playback revoke (#5)
                }
                this.set_player_advancing(None, cx);
                match outcome {
                    Ok(video) => {
                        if !req_url.is_empty() {
                            this.watched_discover_urls.insert(req_url.clone());
                        }
                        this.ext_video_url = if !video.webpage_url.trim().is_empty() {
                            video.webpage_url.clone()
                        } else {
                            req_url
                        };
                        this.ext_video_quality = Some(video.selected_quality.clone());
                        this.ext_video_error = None;
                        this.prefetch_ext_video_thumbs(&video, cx);
                        this.ext_video = Some(video.clone());
                        this.play_resolved_discover_video(
                            video,
                            DiscoverPlayOpts {
                                start_ms,
                                quality_override: None,
                                preserve_queue: true,
                            },
                            window,
                            cx,
                        );
                    }
                    Err(err) => {
                        this.fail(err, cx);
                    }
                }
                // cited writer now uses state_file without swallow
                if let Err(e) = intent_for_task.persist_state(std::path::Path::new("state/discover_intent.json")) {
                    this.fail(format!("Playback intent persist failed: {}", e), cx);
                }
            });
        })
        .detach();
    }

    pub fn cast_external_video(
        &mut self,
        quality_override: Option<String>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let Some(video) = self.ext_video.clone() else {
            return;
        };
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };
        let target_qid = quality_override
            .filter(|q| !q.trim().is_empty())
            .or_else(|| self.ext_video_quality.clone())
            .unwrap_or_else(|| video.selected_quality.clone());
        let selected_opt = video
            .qualities
            .iter()
            .find(|q| q.id.eq_ignore_ascii_case(&target_qid))
            .or_else(|| video.qualities.first());
        let selected_entry = match selected_opt {
            Some(q) => {
                self.ext_video_quality = Some(q.id.clone());
                quality_to_entry(&video, q, &client)
            }
            None => fallback_watch_entry(&video, &client),
        };
        if selected_entry.stream_url.trim().is_empty() {
            self.fail("No playable stream URL available for this video.".into(), cx);
            return;
        }
        let target = self.pending_cast_for(&selected_entry, 0);
        self.open_cast_sheet(Some(target), window, cx);
    }

    pub fn open_creator_channel(
        &mut self,
        source: String,
        url: String,
        name: String,
        creator_id: Option<String>,
        cx: &mut Context<Self>,
    ) {
        self.ext_channel_tab = "videos".to_string();
        self.ext_channel_sort = ChannelSort::Newest;
        self.load_creator_channel_page(source, url, name, creator_id, Some("videos".to_string()), None, false, cx);
    }

    pub fn switch_creator_channel_tab(&mut self, tab: String, cx: &mut Context<Self>) {
        let clean_tab = tab.trim().to_ascii_lowercase();
        if clean_tab.is_empty() || self.ext_channel_tab == clean_tab {
            return;
        }
        let (source, url, name, creator_id) = match (&self.ext_channel, &self.detail) {
            (Some(ch), _) => (
                ch.creator.source.clone(),
                ch.creator.url.clone(),
                ch.creator.display_name().to_string(),
                (!ch.creator.id.is_empty()).then(|| ch.creator.id.clone()),
            ),
            (None, Some(DetailView::CreatorChannel { source, url, name })) => {
                (source.clone(), url.clone(), name.clone(), None)
            }
            _ => return,
        };
        self.ext_channel_tab = clean_tab.clone();
        self.load_creator_channel_page(source, url, name, creator_id, Some(clean_tab), None, false, cx);
    }

    pub fn load_more_creator_channel(&mut self, cx: &mut Context<Self>) {
        if self.ext_channel_loading || self.ext_channel_loading_more {
            return;
        }
        let Some(ch) = self.ext_channel.clone() else {
            return;
        };
        let Some(cursor) = ch.next_cursor.clone().filter(|c| !c.trim().is_empty()) else {
            return;
        };
        let creator_id = (!ch.creator.id.is_empty()).then(|| ch.creator.id.clone());
        let tab = (!self.ext_channel_tab.is_empty()).then(|| self.ext_channel_tab.clone());
        self.load_creator_channel_page(
            ch.creator.source.clone(),
            ch.creator.url.clone(),
            ch.creator.display_name().to_string(),
            creator_id,
            tab,
            Some(cursor),
            true,
            cx,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn load_creator_channel_page(
        &mut self,
        source: String,
        url: String,
        name: String,
        creator_id: Option<String>,
        tab: Option<String>,
        cursor: Option<String>,
        append: bool,
        cx: &mut Context<Self>,
    ) {
        let clean_url = url.trim().to_string();
        let clean_cid = creator_id.filter(|s| !s.trim().is_empty());
        if clean_url.is_empty() && clean_cid.is_none() {
            return;
        }
        let clean_source = source.trim().to_string();
        let display_name = if name.trim().is_empty() {
            discover_source_label(&clean_source).to_string()
        } else {
            name.trim().to_string()
        };

        self.detail = Some(DetailView::CreatorChannel {
            source: clean_source.clone(),
            url: clean_url.clone(),
            name: display_name,
        });
        if append {
            self.ext_channel_loading_more = true;
        } else {
            self.ext_channel = None;
            self.ext_channel_loading = true;
            self.ext_channel_loading_more = false;
        }
        self.ext_channel_error = None;

        let Some(api_url) = self.status.as_ref().and_then(|s| s.api_url.clone()).filter(|u| !u.is_empty()) else {
            self.ext_channel_loading = false;
            self.ext_channel_loading_more = false;
            self.ext_channel_error = Some("Local engine is still starting — try again in a moment.".into());
            cx.notify();
            return;
        };

        self.ext_channel_seq = self.ext_channel_seq.wrapping_add(1);
        let seq = self.ext_channel_seq;
        let url_opt = (!clean_url.is_empty()).then_some(clean_url);
        let src_opt = (!clean_source.is_empty()).then_some(clean_source);
        cx.notify();

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || {
                fetch_discover_channel_page(
                    &api_url,
                    url_opt.as_deref(),
                    src_opt.as_deref(),
                    clean_cid.as_deref(),
                    tab.as_deref(),
                    cursor.as_deref(),
                )
            })
            .await;
            let outcome = match res {
                Ok(inner) => inner,
                Err(err) => Err(err),
            };
            let _ = this.update(cx, |this, cx| {
                if this.ext_channel_seq != seq {
                    return;
                }
                this.ext_channel_loading = false;
                this.ext_channel_loading_more = false;
                match outcome {
                    Ok(mut channel) => {
                        this.ext_channel_error = None;
                        this.prefetch_ext_channel_thumbs(&channel, cx);
                        if append && let Some(mut prev) = this.ext_channel.take() {
                            let mut seen: HashSet<String> = prev
                                .items
                                .iter()
                                .map(|it| if !it.id.is_empty() { it.id.clone() } else { it.url.clone() })
                                .collect();
                            for item in channel.items.drain(..) {
                                let k = if !item.id.is_empty() { item.id.clone() } else { item.url.clone() };
                                if seen.insert(k) {
                                    prev.items.push(item);
                                }
                            }
                            prev.next_cursor = channel.next_cursor;
                            prev.has_more = channel.has_more;
                            if channel.total_items.is_some() {
                                prev.total_items = channel.total_items;
                            }
                            if !channel.tabs.is_empty() {
                                prev.tabs = channel.tabs;
                            }
                            if !channel.errors.is_empty() {
                                prev.errors = channel.errors;
                            }
                            this.ext_channel = Some(prev);
                        } else {
                            this.ext_channel = Some(channel);
                        }
                    }
                    Err(err) => {
                        this.ext_channel_error = Some(err.into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    pub fn save_external_video(&mut self, audio_only: bool, cx: &mut Context<Self>) {
        let Some(video) = self.ext_video.clone() else {
            return;
        };
        let Some(client) = self.api_client() else {
            self.fail("Local engine is not ready yet.".into(), cx);
            return;
        };
        let music = if audio_only {
            let artist = (!video.creator.name.trim().is_empty()).then(|| video.creator.name.clone());
            Some(MusicMeta {
                title: Some(video.title.clone()),
                artist,
                ..Default::default()
            })
        } else {
            None
        };
        let title = video.title.clone();
        let req = AcquireRequest {
            id: video.acquire_id.clone(),
            title: title.clone(),
            url: video.webpage_url.clone(),
            page: true,
            audio: audio_only,
            music,
        };
        let kind_label = if audio_only { "audio" } else { "video" };
        self.show_notice(format!("Saving “{title}” ({kind_label}) to your library…").into(), cx);

        cx.spawn(async move |this, cx| {
            let res = run_blocking(move || client.acquire(&req)).await;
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

    fn prefetch_ext_video_thumbs(&mut self, video: &DiscoverWatchResult, cx: &mut Context<Self>) {
        self.ensure_discover_thumb(&video.thumbnail, cx);
        self.ensure_discover_thumb(&video.creator.avatar, cx);
        let mut paths = Vec::new();
        for item in &video.related {
            if !item.thumbnail.trim().is_empty() {
                paths.push(item.thumbnail.clone());
            }
        }
        if !paths.is_empty() {
            self.prefetch_discover_thumbs(paths, cx);
        }
    }

    fn prefetch_ext_channel_thumbs(&mut self, channel: &DiscoverChannelResult, cx: &mut Context<Self>) {
        self.ensure_discover_thumb(&channel.creator.avatar, cx);
        self.ensure_discover_thumb(&channel.creator.banner, cx);
        let mut paths = Vec::new();
        for item in &channel.items {
            if !item.thumbnail.trim().is_empty() {
                paths.push(item.thumbnail.clone());
            }
        }
        if !paths.is_empty() {
            self.prefetch_discover_thumbs(paths, cx);
        }
    }

    fn ext_video_library_status(&self, video: &DiscoverWatchResult) -> DiscoverItemStatus {
        let in_entries = !video.acquire_id.is_empty()
            && self
                .entries
                .iter()
                .any(|e| e.id.eq_ignore_ascii_case(&video.acquire_id));
        if video.in_library || in_entries {
            return DiscoverItemStatus::InLibrary;
        }
        let in_jobs = !video.acquire_id.is_empty()
            && self.jobs.iter().any(|j| {
                j.is_active()
                    && j.id
                        .as_deref()
                        .is_some_and(|id| id.eq_ignore_ascii_case(&video.acquire_id))
            });
        if in_jobs {
            DiscoverItemStatus::Adding
        } else {
            DiscoverItemStatus::Available
        }
    }

    fn find_followed_creator_id(&self, source: &str, url: &str, id: &str, name: &str) -> Option<String> {
        if !id.is_empty() && self.discover_creators.iter().any(|c| c.id == id) {
            return Some(id.to_string());
        }
        self.discover_creators
            .iter()
            .find(|c| {
                (!url.is_empty() && c.url.eq_ignore_ascii_case(url))
                    || (c.source.eq_ignore_ascii_case(source)
                        && !name.is_empty()
                        && c.name.eq_ignore_ascii_case(name))
            })
            .map(|c| c.id.clone())
    }

    // ---- External Video Watch Detail (`DetailView::ExternalVideo`) ----

    pub fn render_external_video_detail(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let reload_url = self.ext_video_url.clone();
        let reload_source = self.ext_video.as_ref().map(|v| v.source.clone());
        let source_badge = self
            .ext_video
            .as_ref()
            .map(|v| v.source_label())
            .unwrap_or("External Video");
        let is_live = self.ext_video.as_ref().is_some_and(|v| v.is_live);

        column()
            .py_6()
            .gap_6()
            .child(self.render_ext_video_topbar(source_badge, is_live, reload_url.clone(), reload_source.clone(), cx))
            .when(self.ext_video_loading && self.ext_video.is_none(), |col| {
                col.child(self.render_ext_loading_card("Resolving video streams…"))
            })
            .when_some(self.ext_video_error.clone(), |col, err| {
                col.child(self.render_ext_video_error_card(err, reload_url.clone(), reload_source.clone(), cx))
            })
            .when_some(self.ext_video.clone(), |col, video| {
                col.child(self.render_ext_video_hero(&video, cx))
                    .child(self.render_ext_video_header_meta(&video))
                    .when(!video.qualities.is_empty(), |c| {
                        c.child(self.render_ext_video_qualities(&video, cx))
                    })
                    .child(self.render_ext_video_action_bar(&video, cx))
                    .child(self.render_ext_video_creator_strip(&video.creator, cx))
                    .when(!video.description.trim().is_empty(), |c| {
                        c.child(self.render_ext_video_description(&video.description, cx))
                    })
                    .when(!video.chapters.is_empty(), |c| {
                        c.child(self.render_ext_video_chapters(&video.chapters, cx))
                    })
                    .when(!video.related.is_empty(), |c| {
                        c.child(self.render_ext_video_related(&video.related, cx))
                    })
            })
    }

    fn render_ext_video_topbar(
        &self,
        source_badge: &'static str,
        is_live: bool,
        reload_url: String,
        reload_source: Option<String>,
        cx: &mut Context<Self>,
    ) -> Div {
        h_flex()
            .justify_between()
            .items_center()
            .gap_3()
            .child(
                h_flex()
                    .items_center()
                    .gap_2p5()
                    .child(
                        Button::new("ext-vid-back")
                            .ghost()
                            .small()
                            .icon(Icon::new(Lucide::ChevronLeft))
                            .label("Back")
                            .on_click(cx.listener(|this, _, _, cx| {
                                if let Some((source, url, name)) = this.ext_video_return_channel.take() {
                                    this.detail = Some(DetailView::CreatorChannel { source, url, name });
                                    cx.notify();
                                } else {
                                    this.close_detail(cx);
                                }
                            })),
                    )
                    .child(
                        div()
                            .px_2p5()
                            .py_0p5()
                            .rounded(px(99.))
                            .bg(rgb(CARD_ELEVATED))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(PEARL))
                            .child(source_badge),
                    )
                    .when(is_live, |row| {
                        row.child(
                            div()
                                .px_2()
                                .py_0p5()
                                .rounded(px(99.))
                                .bg(hsla(0., 0.72, 0.42, 0.25))
                                .border_1()
                                .border_color(rgb(DANGER))
                                .text_xs()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(DANGER))
                                .child("LIVE"),
                        )
                    }),
            )
            .child(
                Button::new("ext-vid-reload")
                    .ghost()
                    .small()
                    .disabled(self.ext_video_loading)
                    .icon(Icon::new(Lucide::RotateCcw))
                    .label(if self.ext_video_loading { "Loading…" } else { "Refresh" })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_external_video(reload_url.clone(), reload_source.clone(), false, window, cx);
                    })),
            )
    }

    fn render_ext_loading_card(&self, message: &'static str) -> Div {
        h_flex()
            .items_center()
            .gap_3()
            .p_5()
            .rounded(px(14.))
            .bg(rgb(CARD_ELEVATED))
            .child(Spinner::new())
            .child(div().text_sm().text_color(rgb(DIM)).child(message))
    }

    fn render_ext_video_error_card(
        &self,
        err: SharedString,
        retry_url: String,
        retry_source: Option<String>,
        cx: &mut Context<Self>,
    ) -> Div {
        let modal_url = retry_url.clone();
        v_flex()
            .gap_3()
            .p_5()
            .rounded(px(14.))
            .bg(rgb(CARD_ELEVATED))
            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DANGER)).child("Could not load video"))
            .child(div().text_sm().text_color(rgb(DIM)).child(err))
            .child(
                h_flex()
                    .gap_2()
                    .child(
                        Button::new("ext-vid-retry")
                            .primary()
                            .small()
                            .icon(Icon::new(Lucide::RotateCcw))
                            .label("Try again")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_external_video(retry_url.clone(), retry_source.clone(), false, window, cx);
                            })),
                    )
                    .when(!modal_url.is_empty(), |row| {
                        row.child(
                            Button::new("ext-vid-open-add")
                                .ghost()
                                .small()
                                .icon(Icon::new(Lucide::Download))
                                .label("Save via Add modal")
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.open_add_modal_with_url(modal_url.clone(), window, cx);
                                })),
                        )
                    }),
            )
    }

    fn render_ext_video_hero(&self, video: &DiscoverWatchResult, cx: &mut Context<Self>) -> Stateful<Div> {
        let hero_h = 400.0_f32;
        let thumb_el: AnyElement = match self.discover_thumbs.get(&video.thumbnail).cloned() {
            Some(image) => img(image)
                .size_full()
                .object_fit(ObjectFit::Cover)
                .into_any_element(),
            None => video_art(&video.title, Some(video.source_label()), 720.0, hero_h).into_any_element(),
        };
        let dur_badge = if video.is_live {
            Some("LIVE".to_string())
        } else {
            video.duration.filter(|&d| d > 0).map(format_duration)
        };
        let active_q = self
            .ext_video_quality
            .as_deref()
            .unwrap_or(&video.selected_quality);
        let play_label = if active_q.is_empty() {
            "Watch now".to_string()
        } else {
            format!("Watch now · {active_q}")
        };

        div()
            .id("ext-vid-hero")
            .relative()
            .w_full()
            .h(px(hero_h))
            .rounded(px(16.))
            .overflow_hidden()
            .bg(rgb(CARD_ELEVATED))
            .cursor_pointer()
            .on_click(cx.listener(|this, _, window, cx| {
                this.play_external_video_at(0, None, window, cx);
            }))
            .child(thumb_el)
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .bg(linear_gradient(
                        180.,
                        linear_color_stop(hsla(0., 0., 0., 0.08), 0.),
                        linear_color_stop(hsla(0., 0., 0., 0.78), 1.),
                    )),
            )
            .when_some(dur_badge, |hero, badge| {
                hero.child(
                    div()
                        .absolute()
                        .top_3()
                        .right_3()
                        .px_2p5()
                        .py_1()
                        .rounded(px(8.))
                        .bg(hsla(0., 0., 0., 0.76))
                        .text_xs()
                        .font_weight(FontWeight::SEMIBOLD)
                        .text_color(rgb(INK))
                        .child(badge),
                )
            })
            .child(
                h_flex()
                    .absolute()
                    .bottom_5()
                    .left_5()
                    .right_5()
                    .items_center()
                    .justify_between()
                    .gap_4()
                    .child(
                        Button::new("ext-vid-watch-hero")
                            .primary()
                            .icon(Icon::new(Lucide::Play))
                            .label(play_label)
                            .on_click(cx.listener(|this, _, window, cx| {
                                cx.stop_propagation();
                                this.play_external_video_at(0, None, window, cx);
                            })),
                    )
                    .when(video.qualities.len() > 1, |bar| {
                        bar.child(
                            div()
                                .px_3()
                                .py_1p5()
                                .rounded(px(99.))
                                .bg(hsla(0., 0., 0., 0.62))
                                .text_xs()
                                .text_color(rgb(PEARL))
                                .child(format!("{} quality options", video.qualities.len())),
                        )
                    }),
            )
    }

    fn render_ext_video_header_meta(&self, video: &DiscoverWatchResult) -> Div {
        let mut meta_parts: Vec<String> = Vec::new();
        if let Some(views) = video.view_count {
            meta_parts.push(format_view_count(views));
        }
        if !video.upload_date.trim().is_empty() {
            meta_parts.push(video.upload_date.trim().to_string());
        }
        if let Some(dur) = video.duration.filter(|&d| d > 0) {
            meta_parts.push(format_duration(dur));
        }
        if !video.subtitles.is_empty() {
            let n = video.subtitles.len();
            meta_parts.push(if n == 1 {
                "1 caption track".to_string()
            } else {
                format!("{n} caption tracks")
            });
        }
        let meta_line = meta_parts.join(" · ");

        v_flex()
            .gap_1p5()
            .child(
                div()
                    .text_2xl()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(INK))
                    .child(video.title.clone()),
            )
            .when(!meta_line.is_empty(), |col| {
                col.child(div().text_sm().text_color(rgb(DIM)).child(meta_line))
            })
    }

    fn render_ext_video_qualities(&self, video: &DiscoverWatchResult, cx: &mut Context<Self>) -> Div {
        let selected_id = self
            .ext_video_quality
            .as_deref()
            .unwrap_or(&video.selected_quality);

        v_flex()
            .gap_2()
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(DIM))
                    .child("STREAM QUALITY"),
            )
            .child(
                h_flex()
                    .gap_2()
                    .flex_wrap()
                    .children(video.qualities.iter().enumerate().map(|(idx, q)| {
                        let is_selected = q.id.eq_ignore_ascii_case(selected_id);
                        let qid = q.id.clone();
                        let label = if q.label.trim().is_empty() {
                            q.id.clone()
                        } else {
                            q.label.clone()
                        };
                        div()
                            .id(SharedString::from(format!("ext-vid-q-{idx}-{}", q.id)))
                            .px_3()
                            .py_1p5()
                            .rounded(px(99.))
                            .bg(if is_selected { rgb(BRAND) } else { rgb(CARD_ELEVATED) })
                            .border_1()
                            .border_color(if is_selected { rgb(BRAND) } else { transparent_black().into() })
                            .text_xs()
                            .font_weight(if is_selected { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                            .text_color(if is_selected { rgb(BRAND_ON) } else { rgb(INK) })
                            .cursor_pointer()
                            .hover(|s| if is_selected { s } else { s.bg(hsla(228. / 360., 0.26, 0.20, 1.0)) })
                            .on_click(cx.listener(move |this, _, window, cx| {
                                let already = this
                                    .ext_video_quality
                                    .as_deref()
                                    .is_some_and(|cur| cur.eq_ignore_ascii_case(&qid));
                                this.ext_video_quality = Some(qid.clone());
                                if already {
                                    this.play_external_video_at(0, Some(qid.clone()), window, cx);
                                } else {
                                    cx.notify();
                                }
                            }))
                            .child(label)
                    })),
            )
    }

    fn render_ext_video_action_bar(&self, video: &DiscoverWatchResult, cx: &mut Context<Self>) -> Div {
        let status = self.ext_video_library_status(video);
        h_flex()
            .items_center()
            .gap_2p5()
            .flex_wrap()
            .child(
                Button::new("ext-vid-action-watch")
                    .primary()
                    .icon(Icon::new(Lucide::Play))
                    .label("Watch")
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.play_external_video_at(0, None, window, cx);
                    })),
            )
            .child(
                Button::new("ext-vid-action-cast")
                    .ghost()
                    .icon(Icon::new(Lucide::Tv))
                    .label("Cast to TV")
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.cast_external_video(None, window, cx);
                    })),
            )
            .child(match status {
                DiscoverItemStatus::InLibrary => div()
                    .px_3()
                    .py_1p5()
                    .rounded(px(10.))
                    .bg(hsla(150. / 360., 0.6, 0.35, 0.18))
                    .border_1()
                    .border_color(rgb(ACCENT))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1p5()
                            .child(Icon::new(Lucide::Check).text_color(rgb(ACCENT)))
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(ACCENT))
                                    .child("In library"),
                            ),
                    )
                    .into_any_element(),
                DiscoverItemStatus::Adding => Button::new("ext-vid-action-saving")
                    .ghost()
                    .disabled(true)
                    .label("Saving to PearTube…")
                    .into_any_element(),
                DiscoverItemStatus::Available => Button::new("ext-vid-action-save")
                    .ghost()
                    .icon(Icon::new(Lucide::Download))
                    .label("Save to PearTube")
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.save_external_video(false, cx);
                    }))
                    .into_any_element(),
            })
            .when(status == DiscoverItemStatus::Available, |row| {
                row.child(
                    Button::new("ext-vid-action-save-audio")
                        .ghost()
                        .icon(Icon::new(Lucide::Volume2))
                        .label("Save Audio")
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.save_external_video(true, cx);
                        })),
                )
            })
    }

    fn render_ext_video_creator_strip(
        &self,
        creator: &DiscoverWatchCreator,
        cx: &mut Context<Self>,
    ) -> Div {
        let name = creator.display_name().to_string();
        let can_open_channel = !creator.url.trim().is_empty() || !creator.id.trim().is_empty();
        let followed_id = self.find_followed_creator_id(
            &creator.source,
            &creator.url,
            &creator.id,
            &creator.name,
        );
        let is_followed = creator.followed || followed_id.is_some();
        let can_follow = !creator.url.trim().is_empty();
        let follow_req = DiscoverFollowRequest::from_watch_creator(creator);
        let unfollow_id = followed_id.unwrap_or_else(|| creator.id.clone());

        let ch_source = creator.source.clone();
        let ch_url = creator.url.clone();
        let ch_name = name.clone();
        let ch_id = (!creator.id.is_empty()).then(|| creator.id.clone());

        let avatar_el = self.render_creator_avatar(&creator.avatar, &name, 44.0);

        h_flex()
            .justify_between()
            .items_center()
            .gap_3()
            .p_4()
            .rounded(px(14.))
            .bg(rgb(CARD_ELEVATED))
            .child(
                h_flex()
                    .id("ext-vid-creator-open")
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_3()
                    .when(can_open_channel, |row| {
                        row.cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                            this.open_creator_channel(
                                ch_source.clone(),
                                ch_url.clone(),
                                ch_name.clone(),
                                ch_id.clone(),
                                cx,
                            );
                        }))
                    })
                    .child(avatar_el)
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(INK))
                                    .truncate()
                                    .child(name),
                            )
                            .when(!creator.subscriber_text.trim().is_empty(), |col| {
                                col.child(
                                    div()
                                        .text_xs()
                                        .text_color(rgb(DIM))
                                        .truncate()
                                        .child(creator.subscriber_text.clone()),
                                )
                            }),
                    ),
            )
            .when(can_follow || is_followed, |row| {
                let btn = Button::new("ext-vid-creator-follow")
                    .small()
                    .disabled(self.discover_follow_busy)
                    .icon(Icon::new(if is_followed { Lucide::Check } else { Lucide::UserPlus }))
                    .label(if is_followed { "Following" } else { "Follow" });
                let btn = if is_followed { btn.ghost() } else { btn.primary() };
                row.child(btn.on_click(cx.listener(move |this, _, _, cx| {
                    if is_followed && !unfollow_id.is_empty() {
                        this.unfollow_discover_creator(unfollow_id.clone(), cx);
                    } else if !is_followed {
                        this.follow_discover_creator(follow_req.clone(), false, cx);
                    }
                })))
            })
    }

    fn render_ext_video_description(&self, description: &str, cx: &mut Context<Self>) -> Div {
        let expanded = self.ext_video_desc_expanded;
        let (preview, truncated) = preview_description(description, 280);
        let body_text = if expanded {
            description.trim().to_string()
        } else {
            preview
        };

        v_flex()
            .gap_2()
            .p_4()
            .rounded(px(14.))
            .bg(rgb(CARD_ELEVATED))
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(DIM))
                    .child("DESCRIPTION"),
            )
            .child(div().text_sm().text_color(rgb(PEARL)).child(body_text))
            .when(truncated, |col| {
                col.child(
                    h_flex().child(
                        Button::new("ext-vid-desc-toggle")
                            .ghost()
                            .small()
                            .label(if expanded { "Show less" } else { "Show more" })
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.ext_video_desc_expanded = !this.ext_video_desc_expanded;
                                cx.notify();
                            })),
                    ),
                )
            })
    }

    fn render_ext_video_chapters(&self, chapters: &[VideoChapter], cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .p_4()
            .rounded(px(14.))
            .bg(rgb(CARD_ELEVATED))
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(DIM))
                    .child(format!("CHAPTERS ({})", chapters.len())),
            )
            .children(chapters.iter().enumerate().map(|(idx, ch)| {
                let start_ms = ch.start_sec.saturating_mul(1000);
                let ts = format_duration(ch.start_sec);
                let title = if ch.title.trim().is_empty() {
                    format!("Chapter {}", idx + 1)
                } else {
                    ch.title.clone()
                };
                h_flex()
                    .id(SharedString::from(format!("ext-vid-ch-{idx}")))
                    .items_center()
                    .gap_3()
                    .px_3()
                    .py_2()
                    .rounded(px(10.))
                    .bg(rgb(CARD))
                    .cursor_pointer()
                    .hover(|s| s.bg(hsla(0., 0., 1., 0.06)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.play_external_video_at(start_ms, None, window, cx);
                    }))
                    .child(
                        div()
                            .px_2()
                            .py_0p5()
                            .rounded(px(6.))
                            .bg(hsla(264. / 360., 0.8, 0.6, 0.2))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(BRAND))
                            .child(ts),
                    )
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_sm()
                            .text_color(rgb(INK))
                            .truncate()
                            .child(title),
                    )
                    .child(Icon::new(Lucide::Play).text_color(rgb(DIM)))
            }))
    }

    fn render_ext_video_related(&self, related: &[DiscoverItem], cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_3()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(INK))
                    .child("Up Next"),
            )
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .items_stretch()
                    .children(related.iter().take(16).enumerate().map(|(idx, item)| {
                        self.render_ext_video_card("ext-rel", idx, item, false, cx)
                    })),
            )
    }

    // ---- Creator Channel Detail (`DetailView::CreatorChannel`) ----

    pub fn render_creator_channel_detail(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let (fallback_source, fallback_url, fallback_name) = match &self.detail {
            Some(DetailView::CreatorChannel { source, url, name }) => {
                (source.clone(), url.clone(), name.clone())
            }
            _ => (String::new(), String::new(), String::new()),
        };
        let badge = self
            .ext_channel
            .as_ref()
            .map(|c| c.creator.source_label())
            .unwrap_or_else(|| discover_source_label(&fallback_source));
        let reload_src = fallback_source.clone();
        let reload_url = fallback_url.clone();
        let reload_name = fallback_name.clone();
        let reload_cid = self
            .ext_channel
            .as_ref()
            .map(|c| c.creator.id.clone())
            .filter(|id| !id.is_empty());

        column()
            .py_6()
            .gap_6()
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
                                Button::new("ext-ch-back")
                                    .ghost()
                                    .small()
                                    .icon(Icon::new(Lucide::ChevronLeft))
                                    .label("Back")
                                    .on_click(cx.listener(|this, _, _, cx| this.close_detail(cx))),
                            )
                            .child(
                                div()
                                    .px_2p5()
                                    .py_0p5()
                                    .rounded(px(99.))
                                    .bg(rgb(CARD_ELEVATED))
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(PEARL))
                                    .child(badge),
                            ),
                    )
                    .child(
                        Button::new("ext-ch-reload")
                            .ghost()
                            .small()
                            .disabled(self.ext_channel_loading)
                            .icon(Icon::new(Lucide::RotateCcw))
                            .label(if self.ext_channel_loading { "Loading…" } else { "Refresh" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_creator_channel(
                                    reload_src.clone(),
                                    reload_url.clone(),
                                    reload_name.clone(),
                                    reload_cid.clone(),
                                    cx,
                                );
                            })),
                    ),
            )
            .when(self.ext_channel_loading && self.ext_channel.is_none(), |col| {
                col.child(self.render_ext_loading_card("Loading creator channel…"))
            })
            .when_some(self.ext_channel_error.clone(), |col, err| {
                col.child(
                    v_flex()
                        .gap_2()
                        .p_5()
                        .rounded(px(14.))
                        .bg(rgb(CARD_ELEVATED))
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(DANGER))
                                .child(format!("Could not load {}", fallback_name)),
                        )
                        .child(div().text_sm().text_color(rgb(DIM)).child(err)),
                )
            })
            .when_some(self.ext_channel.clone(), |col, channel| {
                col.child(self.render_creator_channel_header(&channel, cx))
                    .when(!channel.errors.is_empty(), |c| {
                        c.child(self.render_channel_errors(&channel))
                    })
                    .child(self.render_creator_channel_uploads(&channel, cx))
            })
    }

    fn render_creator_channel_header(
        &self,
        channel: &DiscoverChannelResult,
        cx: &mut Context<Self>,
    ) -> Div {
        let creator = &channel.creator;
        let name = creator.display_name().to_string();
        let followed_id = self.find_followed_creator_id(
            &creator.source,
            &creator.url,
            &creator.id,
            &creator.name,
        );
        let is_followed = creator.followed || followed_id.is_some();
        let follow_req = DiscoverFollowRequest::from_channel_profile(creator);
        let unfollow_id = followed_id.unwrap_or_else(|| creator.id.clone());

        let mut subtitle_parts: Vec<String> = Vec::new();
        if !creator.handle.trim().is_empty() {
            subtitle_parts.push(creator.handle.trim().to_string());
        }
        if !creator.subscriber_text.trim().is_empty() {
            subtitle_parts.push(creator.subscriber_text.trim().to_string());
        }
        if let Some(total) = channel.total_items.filter(|&n| n > 0) {
            let prefix = if channel.has_more && creator.source.eq_ignore_ascii_case("rumble") {
                "~"
            } else {
                ""
            };
            subtitle_parts.push(format!("{prefix}{} videos", format_compact_count(total)));
        } else if !channel.items.is_empty() {
            subtitle_parts.push(format!("{} loaded", channel.items.len()));
        }
        let subtitle = subtitle_parts.join(" · ");
        let banner_img = self.discover_thumbs.get(&creator.banner).cloned();

        v_flex()
            .rounded(px(16.))
            .bg(rgb(CARD_ELEVATED))
            .overflow_hidden()
            .when_some(banner_img, |card, banner| {
                card.child(
                    div()
                        .relative()
                        .w_full()
                        .h(px(150.))
                        .bg(rgb(CARD_ELEVATED))
                        .overflow_hidden()
                        .child(img(banner).size_full().object_fit(ObjectFit::Cover))
                        .child(
                            div()
                                .absolute()
                                .inset_0()
                                .bg(linear_gradient(
                                    180.,
                                    linear_color_stop(hsla(0., 0., 0., 0.05), 0.),
                                    linear_color_stop(hsla(0., 0., 0., 0.65), 1.),
                                )),
                        ),
                )
            })
            .child(
                v_flex()
                    .p_5()
                    .gap_3()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_4()
                            .child(
                                h_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .items_center()
                                    .gap_3p5()
                                    .child(self.render_creator_avatar(&creator.avatar, &name, 60.0))
                                    .child(
                                        v_flex()
                                            .flex_1()
                                            .min_w_0()
                                            .gap_1()
                                            .child(
                                                h_flex()
                                                    .items_center()
                                                    .gap_2()
                                                    .min_w_0()
                                                    .child(
                                                        div()
                                                            .text_2xl()
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(rgb(INK))
                                                            .truncate()
                                                            .child(name),
                                                    )
                                                    .when(creator.verified, |row| {
                                                        row.child(
                                                            div()
                                                                .flex_shrink_0()
                                                                .px_1p5()
                                                                .py_0p5()
                                                                .rounded(px(99.))
                                                                .bg(hsla(150. / 360., 0.6, 0.35, 0.22))
                                                                .border_1()
                                                                .border_color(rgb(ACCENT))
                                                                .text_xs()
                                                                .font_weight(FontWeight::BOLD)
                                                                .text_color(rgb(ACCENT))
                                                                .child("✓"),
                                                        )
                                                    }),
                                            )
                                            .when(!subtitle.is_empty(), |col| {
                                                col.child(
                                                    div()
                                                        .text_sm()
                                                        .text_color(rgb(DIM))
                                                        .truncate()
                                                        .child(subtitle),
                                                )
                                            }),
                                    ),
                            )
                            .child({
                                let btn = Button::new("ext-ch-follow")
                                    .disabled(self.discover_follow_busy)
                                    .icon(Icon::new(if is_followed { Lucide::Check } else { Lucide::UserPlus }))
                                    .label(if is_followed { "Following" } else { "Follow" });
                                let btn = if is_followed { btn.ghost() } else { btn.primary() };
                                btn.on_click(cx.listener(move |this, _, _, cx| {
                                    if is_followed && !unfollow_id.is_empty() {
                                        this.unfollow_discover_creator(unfollow_id.clone(), cx);
                                    } else if !is_followed {
                                        this.follow_discover_creator(follow_req.clone(), false, cx);
                                    }
                                }))
                            }),
                    )
                    .when(!creator.description.trim().is_empty(), |col| {
                        let (desc, _) = preview_description(&creator.description, 400);
                        col.child(div().text_sm().text_color(rgb(PEARL)).child(desc))
                    }),
            )
    }

    fn render_channel_errors(&self, channel: &DiscoverChannelResult) -> Div {
        v_flex()
            .gap_1()
            .p_3()
            .rounded(px(12.))
            .bg(rgb(CARD_ELEVATED))
            .children(channel.errors.iter().take(4).enumerate().map(|(idx, err)| {
                div()
                    .id(SharedString::from(format!("ext-ch-err-{idx}")))
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child(err.display_label())
            }))
    }

    fn render_creator_channel_uploads(
        &self,
        channel: &DiscoverChannelResult,
        cx: &mut Context<Self>,
    ) -> Div {
        let filter_raw = self.ext_channel_filter.read(cx).value().to_string();
        let filter_q = filter_raw.trim().to_ascii_lowercase();
        let mut visible: Vec<&DiscoverItem> = channel
            .items
            .iter()
            .filter(|it| {
                if filter_q.is_empty() {
                    return true;
                }
                it.title.to_ascii_lowercase().contains(&filter_q)
                    || it.description.to_ascii_lowercase().contains(&filter_q)
            })
            .collect();
        match self.ext_channel_sort {
            ChannelSort::Newest => {}
            ChannelSort::MostViewed => {
                visible.sort_by(|a, b| {
                    b.view_count
                        .unwrap_or(0)
                        .cmp(&a.view_count.unwrap_or(0))
                });
            }
            ChannelSort::Longest => {
                visible.sort_by(|a, b| {
                    b.duration
                        .unwrap_or(0)
                        .cmp(&a.duration.unwrap_or(0))
                });
            }
        }

        let heading = if !filter_q.is_empty() {
            format!("{} matching of {} loaded", visible.len(), channel.items.len())
        } else if let Some(total) = channel.total_items.filter(|&n| n > channel.items.len() as u64) {
            format!("{} ({} of ~{})", channel_tab_label(&self.ext_channel_tab), channel.items.len(), format_compact_count(total))
        } else {
            format!("{} ({})", channel_tab_label(&self.ext_channel_tab), channel.items.len())
        };
        let has_more = channel.has_more && channel.next_cursor.is_some();

        v_flex()
            .gap_4()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .flex_wrap()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .flex_wrap()
                            .when(channel.tabs.len() > 1, |row| {
                                row.children(channel.tabs.iter().map(|tab_name| {
                                    let active = self.ext_channel_tab.eq_ignore_ascii_case(tab_name);
                                    let target = tab_name.clone();
                                    let label = channel_tab_label(tab_name);
                                    div()
                                        .id(SharedString::from(format!("ext-ch-tab-{tab_name}")))
                                        .px_3()
                                        .py_1p5()
                                        .rounded(px(99.))
                                        .bg(if active { rgb(BRAND) } else { rgb(CARD_ELEVATED) })
                                        .border_1()
                                        .border_color(if active { rgb(BRAND) } else { transparent_black().into() })
                                        .text_xs()
                                        .font_weight(if active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                                        .text_color(if active { rgb(BRAND_ON) } else { rgb(INK) })
                                        .cursor_pointer()
                                        .hover(|s| if active { s } else { s.bg(hsla(228. / 360., 0.26, 0.20, 1.0)) })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.switch_creator_channel_tab(target.clone(), cx);
                                        }))
                                        .child(label)
                                }))
                            })
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(DIM))
                                    .pl_1()
                                    .child(heading),
                            ),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .flex_wrap()
                            .child(
                                div()
                                    .w(px(220.))
                                    .child(Input::new(&self.ext_channel_filter).cleanable(true)),
                            )
                            .children(
                                [
                                    (ChannelSort::Newest, "newest", "Newest"),
                                    (ChannelSort::MostViewed, "views", "Most Viewed"),
                                    (ChannelSort::Longest, "longest", "Longest"),
                                ]
                                .into_iter()
                                .map(|(mode, id_tag, label)| {
                                    let active = self.ext_channel_sort == mode;
                                    div()
                                        .id(SharedString::from(format!("ext-ch-sort-{id_tag}")))
                                        .px_2p5()
                                        .py_1()
                                        .rounded(px(8.))
                                        .bg(rgb(CARD_ELEVATED))
                                        .border_1()
                                        .border_color(if active { rgb(BRAND) } else { transparent_black().into() })
                                        .text_xs()
                                        .font_weight(if active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                                        .text_color(if active { rgb(INK) } else { rgb(DIM) })
                                        .cursor_pointer()
                                        .hover(|s| s.text_color(rgb(INK)))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.ext_channel_sort = mode;
                                            cx.notify();
                                        }))
                                        .child(label)
                                }),
                            ),
                    ),
            )
            .when(visible.is_empty(), |col| {
                col.child(
                    div()
                        .p_4()
                        .rounded(px(12.))
                        .bg(rgb(CARD_ELEVATED))
                        .text_sm()
                        .text_color(rgb(DIM))
                        .child(if !filter_q.is_empty() {
                            "No loaded videos match that filter. Load more pages to search older uploads."
                        } else {
                            "No videos returned for this tab."
                        }),
                )
            })
            .when(!visible.is_empty(), |col| {
                col.child(
                    h_flex()
                        .gap_4()
                        .flex_wrap()
                        .items_stretch()
                        .children(visible.iter().enumerate().map(|(idx, item)| {
                            self.render_ext_video_card("ext-ch-vid", idx, item, true, cx)
                        })),
                )
            })
            .when(has_more, |col| {
                col.child(
                    h_flex()
                        .justify_center()
                        .pt_2()
                        .child(
                            Button::new("ext-ch-load-more")
                                .ghost()
                                .disabled(self.ext_channel_loading_more)
                                .label(if self.ext_channel_loading_more {
                                    "Loading more videos…"
                                } else {
                                    "Load more videos"
                                })
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.load_more_creator_channel(cx);
                                })),
                        ),
                )
            })
    }

    // ---- Shared Card & Avatar Helpers ----

    fn render_creator_avatar(&self, avatar_path: &str, name: &str, size_px: f32) -> Div {
        let inner: AnyElement = match self.discover_thumbs.get(avatar_path).cloned() {
            Some(image) => img(image)
                .size_full()
                .object_fit(ObjectFit::Cover)
                .into_any_element(),
            None => div()
                .size_full()
                .flex()
                .items_center()
                .justify_center()
                .bg(rgb(BG))
                .text_sm()
                .font_weight(FontWeight::BOLD)
                .text_color(rgb(PEARL))
                .child(monogram(name))
                .into_any_element(),
        };
        div()
            .w(px(size_px))
            .h(px(size_px))
            .rounded(px(999.))
            .overflow_hidden()
            .border_1()
            .border_color(art_edge())
            .flex_shrink_0()
            .child(inner)
    }

    fn render_ext_video_card(
        &self,
        id_prefix: &'static str,
        idx: usize,
        item: &DiscoverItem,
        show_actions: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let card_w = 340.0_f32;
        let thumb_h = 191.0_f32;
        let open_url = item.url.clone();
        let open_src = Some(item.source.clone());
        let watch_url = item.url.clone();
        let watch_src = Some(item.source.clone());
        let save_item = item.clone();
        let status = self.discover_item_status(item);
        let dur_text = if item.is_live {
            None
        } else {
            item.duration.filter(|&d| d > 0).map(format_duration)
        };
        let res_badge = format_resolution_badge(item.height);
        let ch_source = item.source.clone();
        let ch_url = if !item.creator_url.trim().is_empty() {
            item.creator_url.clone()
        } else if item.source.eq_ignore_ascii_case("youtube") {
            item.url.clone()
        } else {
            String::new()
        };
        let ch_id = (!item.creator_id.trim().is_empty()).then(|| item.creator_id.clone());
        let ch_name = item.creator_name.clone();
        let can_open_creator = !ch_url.trim().is_empty() || ch_id.is_some();

        let mut meta_parts: Vec<String> = Vec::new();
        if item.is_live {
            if let Some(w) = item.watching_now.filter(|&n| n > 0) {
                meta_parts.push(format!("{} watching", format_compact_count(w)));
            } else {
                meta_parts.push("Live now".to_string());
            }
        } else if !item.views_text.trim().is_empty() {
            meta_parts.push(item.views_text.trim().to_string());
        } else if let Some(v) = item.view_count.filter(|&n| n > 0) {
            meta_parts.push(format_view_count(v));
        }
        if !item.published_text.trim().is_empty() {
            meta_parts.push(item.published_text.trim().to_string());
        } else {
            let rel = format_relative_published_ms(item.published_at);
            if !rel.is_empty() {
                meta_parts.push(rel);
            }
        }
        let meta_line = meta_parts.join(" · ");

        let mut eng_parts: Vec<String> = Vec::new();
        if let Some(likes) = item.like_count.filter(|&n| n > 0) {
            eng_parts.push(format!("{} likes", format_compact_count(likes)));
        }
        if let Some(comments) = item.comment_count.filter(|&n| n > 0) {
            eng_parts.push(format!("{} comments", format_compact_count(comments)));
        }
        let eng_line = eng_parts.join(" · ");

        let thumb_el: AnyElement = match self.discover_thumbs.get(&item.thumbnail).cloned() {
            Some(image) => img(image)
                .size_full()
                .object_fit(ObjectFit::Cover)
                .into_any_element(),
            None => video_art(&item.title, Some(item.source_label()), card_w, thumb_h).into_any_element(),
        };
        let key_tag = format!("{id_prefix}-{idx}-{}", item.id);

        v_flex()
            .id(SharedString::from(key_tag.clone()))
            .w(px(card_w))
            .rounded(px(14.))
            .bg(rgb(CARD_ELEVATED))
            .border_1()
            .border_color(transparent_black())
            .overflow_hidden()
            .cursor_pointer()
            .hover(|s| s.border_color(rgb(BRAND)))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_external_video(open_url.clone(), open_src.clone(), false, window, cx);
            }))
            .child(
                div()
                    .relative()
                    .w_full()
                    .h(px(thumb_h))
                    .bg(rgb(CARD))
                    .overflow_hidden()
                    .child(thumb_el)
                    .child(
                        div()
                            .absolute()
                            .top_2()
                            .left_2()
                            .px_2()
                            .py_0p5()
                            .rounded(px(6.))
                            .bg(hsla(0., 0., 0., 0.72))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .child(item.source_label()),
                    )
                    .when_some(res_badge, |box_el, res| {
                        box_el.child(
                            div()
                                .absolute()
                                .top_2()
                                .right_2()
                                .px_1p5()
                                .py_0p5()
                                .rounded(px(6.))
                                .bg(hsla(0., 0., 0., 0.72))
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(PEARL))
                                .child(res),
                        )
                    })
                    .when(item.is_live, |box_el| {
                        box_el.child(
                            div()
                                .absolute()
                                .bottom_2()
                                .right_2()
                                .px_2()
                                .py_0p5()
                                .rounded(px(6.))
                                .bg(rgb(DANGER))
                                .text_xs()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(PEARL_INK))
                                .child("LIVE"),
                        )
                    })
                    .when_some(dur_text, |box_el, dur| {
                        box_el.child(
                            div()
                                .absolute()
                                .bottom_2()
                                .right_2()
                                .px_2()
                                .py_0p5()
                                .rounded(px(6.))
                                .bg(hsla(0., 0., 0., 0.76))
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgb(INK))
                                .child(dur),
                        )
                    }),
            )
            .child(
                v_flex()
                    .p_3()
                    .gap_1p5()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .line_clamp(2)
                            .child(item.title.clone()),
                    )
                    .when(!meta_line.is_empty(), |col| {
                        col.child(
                            div()
                                .text_xs()
                                .text_color(rgb(PEARL))
                                .truncate()
                                .child(meta_line),
                        )
                    })
                    .when(!eng_line.is_empty(), |col| {
                        col.child(
                            div()
                                .text_xs()
                                .text_color(rgb(DIM))
                                .truncate()
                                .child(eng_line),
                        )
                    })
                    .when(!item.creator_name.trim().is_empty(), |col| {
                        col.child(
                            div()
                                .id(SharedString::from(format!("{key_tag}-creator")))
                                .text_xs()
                                .text_color(rgb(DIM))
                                .truncate()
                                .when(can_open_creator, |el| {
                                    el.cursor_pointer()
                                        .hover(|s| s.text_color(rgb(BRAND)))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            cx.stop_propagation();
                                            this.open_creator_channel(
                                                ch_source.clone(),
                                                ch_url.clone(),
                                                ch_name.clone(),
                                                ch_id.clone(),
                                                cx,
                                            );
                                        }))
                                })
                                .child(item.creator_name.clone()),
                        )
                    })
                    .when(show_actions, |col| {
                        col.child(
                            h_flex()
                                .items_center()
                                .gap_2()
                                .pt_1()
                                .child(
                                    Button::new(SharedString::from(format!("{key_tag}-watch")))
                                        .primary()
                                        .small()
                                        .icon(Icon::new(Lucide::Play))
                                        .label("Watch")
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            cx.stop_propagation();
                                            this.open_external_video(
                                                watch_url.clone(),
                                                watch_src.clone(),
                                                true,
                                                window,
                                                cx,
                                            );
                                        })),
                                )
                                .child(match status {
                                    DiscoverItemStatus::InLibrary => {
                                        Button::new(SharedString::from(format!("{key_tag}-save")))
                                            .ghost()
                                            .small()
                                            .disabled(true)
                                            .icon(Icon::new(Lucide::Check).text_color(rgb(ACCENT)))
                                            .label("In library")
                                    }
                                    DiscoverItemStatus::Adding => {
                                        Button::new(SharedString::from(format!("{key_tag}-save")))
                                            .ghost()
                                            .small()
                                            .disabled(true)
                                            .label("Adding…")
                                    }
                                    DiscoverItemStatus::Available => {
                                        Button::new(SharedString::from(format!("{key_tag}-save")))
                                            .ghost()
                                            .small()
                                            .icon(Icon::new(Lucide::Download))
                                            .label("Save")
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                this.add_discover_item_to_library(save_item.clone(), None, cx);
                                            }))
                                    }
                                }),
                        )
                    }),
            )
    }
}

