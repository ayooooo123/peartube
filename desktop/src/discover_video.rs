//! Grayjay-style External Video Watch & Creator Channel views for macOS Desktop.
//! Resolves playable streams (`/v1/discover/watch`) and creator uploads (`/v1/discover/channel`),
//! hands all video qualities to `PlayScreen` for mid-playback switching, and wires chapters,
//! Up Next related videos, Follow/Following toggles, and Save-to-PearTube actions.

#![forbid(unsafe_code)]

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::{Entry, MusicMeta};

use crate::api::{
    AcquireRequest, ApiClient, DiscoverChannelProfile, DiscoverChannelResult,
    DiscoverFollowRequest, DiscoverItem, DiscoverWatchCreator, DiscoverWatchResult, VideoChapter,
    VideoQualityOption, discover_source_label, fetch_discover_channel, fetch_discover_watch,
    format_duration, run_blocking,
};
use crate::app::{DetailView, DiscoverItemStatus, ExternalPlayLaunch, PearTube};
use crate::catalog::monogram;
use crate::external_api::ExternalPlayContext;
use crate::list::column;
use crate::sleeves::video_art;
use crate::theme::{
    ACCENT, BG, BRAND, CARD, CARD_ELEVATED, DANGER, DIM, GLASS_BORDER, INK, LINE, PEARL,
};

fn format_view_count(views: u64) -> String {
    if views >= 1_000_000_000 {
        format!("{:.1}B views", views as f64 / 1_000_000_000.0)
    } else if views >= 1_000_000 {
        format!("{:.1}M views", views as f64 / 1_000_000.0)
    } else if views >= 1_000 {
        format!("{:.1}K views", views as f64 / 1_000.0)
    } else if views == 1 {
        "1 view".to_string()
    } else {
        format!("{views} views")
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
            },
            window,
            cx,
        );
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
        self.ext_channel = None;
        self.ext_channel_loading = true;
        self.ext_channel_error = None;

        let Some(api_url) = self.status.as_ref().and_then(|s| s.api_url.clone()).filter(|u| !u.is_empty()) else {
            self.ext_channel_loading = false;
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
                fetch_discover_channel(
                    &api_url,
                    url_opt.as_deref(),
                    src_opt.as_deref(),
                    clean_cid.as_deref(),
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
                match outcome {
                    Ok(channel) => {
                        this.ext_channel_error = None;
                        this.prefetch_ext_channel_thumbs(&channel, cx);
                        this.ext_channel = Some(channel);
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
                            .on_click(cx.listener(|this, _, _, cx| this.close_detail(cx))),
                    )
                    .child(
                        div()
                            .px_2p5()
                            .py_0p5()
                            .rounded(px(99.))
                            .bg(rgb(CARD_ELEVATED))
                            .border_1()
                            .border_color(rgb(LINE))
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
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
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
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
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
            .border_1()
            .border_color(GLASS_BORDER)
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
                            .bg(if is_selected { rgb(BRAND) } else { rgb(CARD) })
                            .border_1()
                            .border_color(if is_selected { rgb(BRAND) } else { rgb(LINE) })
                            .text_xs()
                            .font_weight(if is_selected { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                            .text_color(if is_selected { rgb(0xffffff) } else { rgb(INK) })
                            .cursor_pointer()
                            .hover(|s| if is_selected { s } else { s.bg(rgb(CARD_ELEVATED)) })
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
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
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
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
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
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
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
                    .bg(hsla(0., 0., 1., 0.03))
                    .cursor_pointer()
                    .hover(|s| s.bg(rgb(CARD_ELEVATED)))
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
                                    .border_1()
                                    .border_color(rgb(LINE))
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
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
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
                col.child(self.render_creator_channel_header(&channel.creator, cx))
                    .when(!channel.errors.is_empty(), |c| {
                        c.child(self.render_channel_errors(&channel))
                    })
                    .child(self.render_creator_channel_uploads(&channel.items, cx))
            })
    }

    fn render_creator_channel_header(
        &self,
        creator: &DiscoverChannelProfile,
        cx: &mut Context<Self>,
    ) -> Div {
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
        let subtitle = subtitle_parts.join(" · ");
        let banner_img = self.discover_thumbs.get(&creator.banner).cloned();

        v_flex()
            .rounded(px(16.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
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
                                                div()
                                                    .text_2xl()
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(rgb(INK))
                                                    .truncate()
                                                    .child(name),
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
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
            .children(channel.errors.iter().take(4).enumerate().map(|(idx, err)| {
                div()
                    .id(SharedString::from(format!("ext-ch-err-{idx}")))
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child(err.display_label())
            }))
    }

    fn render_creator_channel_uploads(&self, items: &[DiscoverItem], cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_4()
            .child(
                div()
                    .text_lg()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(INK))
                    .child(format!("Recent uploads ({})", items.len())),
            )
            .when(items.is_empty(), |col| {
                col.child(
                    div()
                        .p_4()
                        .rounded(px(12.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .text_sm()
                        .text_color(rgb(DIM))
                        .child("No recent uploads returned for this channel."),
                )
            })
            .when(!items.is_empty(), |col| {
                col.child(
                    h_flex()
                        .gap_4()
                        .flex_wrap()
                        .items_stretch()
                        .children(items.iter().enumerate().map(|(idx, item)| {
                            self.render_ext_video_card("ext-ch-vid", idx, item, true, cx)
                        })),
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
            .border_color(rgb(LINE))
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
        let dur_text = item.duration.filter(|&d| d > 0).map(format_duration);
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

        let thumb_el: AnyElement = match self.discover_thumbs.get(&item.thumbnail).cloned() {
            Some(image) => img(image)
                .size_full()
                .object_fit(ObjectFit::Cover)
                .into_any_element(),
            None => video_art(&item.title, Some(item.source_label()), card_w, thumb_h).into_any_element(),
        };

        v_flex()
            .id(SharedString::from(format!("{id_prefix}-{idx}-{}", item.id)))
            .w(px(card_w))
            .rounded(px(14.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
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
                    .bg(rgb(CARD_ELEVATED))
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
                    .gap_2()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .truncate()
                            .child(item.title.clone()),
                    )
                    .when(!item.creator_name.trim().is_empty(), |col| {
                        col.child(
                            div()
                                .id(SharedString::from(format!("{id_prefix}-creator-{idx}")))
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
                                    Button::new(SharedString::from(format!("{id_prefix}-watch-{idx}")))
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
                                        Button::new(SharedString::from(format!("{id_prefix}-save-{idx}")))
                                            .ghost()
                                            .small()
                                            .disabled(true)
                                            .icon(Icon::new(Lucide::Check).text_color(rgb(ACCENT)))
                                            .label("In library")
                                    }
                                    DiscoverItemStatus::Adding => {
                                        Button::new(SharedString::from(format!("{id_prefix}-save-{idx}")))
                                            .ghost()
                                            .small()
                                            .disabled(true)
                                            .label("Adding…")
                                    }
                                    DiscoverItemStatus::Available => {
                                        Button::new(SharedString::from(format!("{id_prefix}-save-{idx}")))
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
