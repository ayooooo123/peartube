//! Top navigation bar, `Add to library` modal, Under the Hood drawer,
//! room/detail dispatcher, and shared formatting helpers.

#![forbid(unsafe_code)]

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::scroll::{ScrollableElement as _, Scrollbar};
use gpui_kit::component::{Disableable as _, Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::base::InteractiveElementExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::{Entry, Status};

use crate::api::{AcquireJob, IdentifyResult, extract_shared_url, format_duration, is_web_url};
use crate::app::{ChannelLibraryTab, DetailView, ListenTab, NetworkTab, PearTube, Room, WatchKind};
use crate::catalog::{build_catalog, monogram, plural, sleeve_hash};
use crate::qr::qr_card;
use crate::sleeves::{album_sleeve_with_cover, video_art_with_poster};
use crate::theme::{ACCENT, BG, BRAND, BRAND_HOVER, CARD, CARD_ELEVATED, DANGER, DIM, INK, LINE, PEARL, PEARL_INK};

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

pub fn format_rate(bps: u64) -> String {
    if bps == 0 {
        "0 B/s".to_string()
    } else {
        format!("{}/s", format_bytes(bps))
    }
}

pub fn total_peers(status: &Status) -> u64 {
    let routed = status.routes.lan.peers
        + status.routes.public_route.peers
        + status.routes.private_route.peers;
    if routed > 0 {
        routed
    } else {
        status.peers + status.lan_peers
    }
}

pub fn label(entry: &Entry) -> String {
    if let (Some(s), Some(e)) = (entry.season, entry.episode) {
        format!("S{s:02}E{e:02}")
    } else if entry.id.starts_with("imdb:") {
        "Movie".to_string()
    } else {
        "Clip".to_string()
    }
}

pub fn origin(entry: &Entry) -> &'static str {
    if entry.local || (entry.size > 0 && entry.cached_bytes >= entry.size) {
        "Saved here"
    } else if entry.cached_bytes > 0 {
        "Partly saved"
    } else {
        "On the network"
    }
}

pub fn p2p_summary(status: Option<&Status>) -> Option<String> {
    let s = status?;
    let routes = [
        ("Private", &s.routes.private_route),
        ("Public DHT", &s.routes.public_route),
        ("LAN", &s.routes.lan),
    ];
    if s.down_bps == 0
        && s.up_bps == 0
        && s.inflight_blocks == 0
        && routes.iter().all(|(_, route)| route.rx_bytes == 0 && route.tx_bytes == 0)
    {
        return None;
    }
    let rtt = if s.rtt > 0 {
        format!(" · {} ms", s.rtt)
    } else {
        String::new()
    };
    let paths = routes
        .into_iter()
        .map(|(name, route)| format!("{name} ↓ {} ↑ {}", format_bytes(route.rx_bytes), format_bytes(route.tx_bytes)))
        .collect::<Vec<_>>()
        .join(" · ");
    Some(format!(
        "↓ {}/s · ↑ {}/s · {} blks{rtt}\n{paths}",
        format_bytes(s.down_bps),
        format_bytes(s.up_bps),
        s.inflight_blocks
    ))
}

pub fn column() -> Div {
    v_flex().w_full().max_w(px(1560.)).mx_auto().pl(px(76.)).pr(px(40.))
}

pub fn detail_column() -> Div {
    v_flex().w_full().max_w(px(1480.)).mx_auto().px(px(48.))
}

pub fn floating_back_pill(
    id: &'static str,
    cx: &mut Context<PearTube>,
) -> Stateful<Div> {
    h_flex()
        .id(id)
        .items_center()
        .gap_1p5()
        .px_3p5()
        .py_2()
        .rounded(px(99.))
        .bg(hsla(228. / 360., 0.24, 0.08, 0.78))
        .border_1()
        .border_color(hsla(0., 0., 1., 0.14))
        .text_sm()
        .font_weight(FontWeight::MEDIUM)
        .text_color(rgb(PEARL))
        .cursor_pointer()
        .hover(|s| s.bg(hsla(228. / 360., 0.24, 0.16, 0.90)).border_color(hsla(0., 0., 1., 0.24)))
        .on_click(cx.listener(|this, _, _, cx| this.close_detail(cx)))
        .child(Icon::new(Lucide::ChevronLeft).with_size(px(16.)).text_color(rgb(PEARL)))
        .child("Back")
}

pub fn grid_columns(window: &Window, card_width: f32, gap: f32) -> usize {
    let viewport_w: f32 = window.viewport_size().width.into();
    let avail = (viewport_w.min(1480.0) - 120.0).max(card_width);
    ((avail + gap) / (card_width + gap)).floor().max(1.0) as usize
}

pub struct AddModalForm {
    pub input: Entity<InputState>,
    pub identified_url: Option<String>,
    pub identifying: bool,
    pub identified: Option<IdentifyResult>,
    pub audio_only: bool,
    pub acquiring: bool,
    pub error: Option<SharedString>,
    _input_sub: Subscription,
}

impl AddModalForm {
    pub fn new(window: &mut Window, cx: &mut Context<PearTube>) -> Self {
        let input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Paste a YouTube, SoundCloud, Rumble, Bandcamp, media, or peartube:// link")
        });
        let input_sub = cx.subscribe_in(&input, window, |this, state, event: &InputEvent, _window, cx| match event {
            InputEvent::Change => {
                let raw = state.read(cx).value().to_string();
                match extract_shared_url(&raw) {
                    Some(url) if is_web_url(&url) => {
                        let already = this
                            .add_modal
                            .as_ref()
                            .is_some_and(|f| f.identified_url.as_deref() == Some(url.as_str()));
                        if !already {
                            this.identify_add_url(url, cx);
                        }
                    }
                    _ => {
                        if let Some(f) = &mut this.add_modal
                            && (f.identified.is_some() || f.identifying || f.identified_url.is_some())
                        {
                            f.identified = None;
                            f.identified_url = None;
                            f.identifying = false;
                            f.error = None;
                            cx.notify();
                        }
                    }
                }
            }
            InputEvent::PressEnter { .. } => {
                this.submit_add_modal(cx);
            }
            _ => {}
        });
        AddModalForm {
            input,
            identified_url: None,
            identifying: false,
            identified: None,
            audio_only: false,
            acquiring: false,
            error: None,
            _input_sub: input_sub,
        }
    }
}

impl PearTube {
    /// Renders the full-bleed LUMEN v2 Cinema workspace matching `peartube-cinema-lab.html`:
    /// Edge-to-edge cinema stage underneath a floating translucent hover-expand left rail
    /// (`68px` -> `228px`, zero border seam, hidden on Detail pages), top-right floating
    /// `⌘K` glass pill, centered `640px` Command Island, and right-edge `450px` glass drawer.
    pub fn render_list(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let active_nav = self.active_nav_room();
        let is_detail = self.detail.is_some();
        let expanded = self.rail_hovered;
        let jobs_pill = top_bar_jobs_pill(&self.jobs);
        let has_active_jobs = jobs_pill.is_some();
        let has_job_error = jobs_pill.as_ref().is_some_and(|(_, err)| *err);

        let has_any_music = !self.catalog.albums.is_empty() || !self.catalog.tracks.is_empty();
        let has_any_videos = !self.catalog.movies.is_empty()
            || !self.catalog.series.is_empty()
            || !self.catalog.clips.is_empty();
        let self_scrolling = self.detail.is_none()
            && ((has_any_music
                && !self.listen_discover_mode
                && matches!(
                    self.room,
                    Room::Listen(ListenTab::Albums | ListenTab::Artists | ListenTab::Tracks)
                ))
                || (has_any_videos && matches!(self.room, Room::Watch(WatchKind::Clips))));

        let body: AnyElement = match &self.detail {
            Some(DetailView::Album(key)) => self.render_album_detail(key, cx).into_any_element(),
            Some(DetailView::Artist(key)) => self.render_artist_detail(key, cx).into_any_element(),
            Some(DetailView::Title(key)) => self.render_title_detail(key, cx).into_any_element(),
            Some(DetailView::CatalogTitle(imdb, mt)) => {
                self.render_catalog_title_detail(imdb, mt, cx)
            }
            Some(DetailView::CatalogShelf(_)) => {
                self.render_catalog_shelf_detail(cx).into_any_element()
            }
            Some(DetailView::ExternalVideo(_)) => {
                self.render_external_video_detail(cx).into_any_element()
            }
            Some(DetailView::CreatorChannel { .. }) => {
                self.render_creator_channel_detail(cx).into_any_element()
            }
            Some(DetailView::Channel(key)) => {
                self.render_channel_library_detail(key, cx).into_any_element()
            }
            Some(DetailView::Shelf(peer)) => self.render_shelf_detail(peer, cx).into_any_element(),
            Some(DetailView::Playing) => self.render_playing_view(cx).into_any_element(),
            None => match &self.room {
                Room::Home => self.render_home(cx).into_any_element(),
                Room::Listen(tab) => self.render_listen(tab.clone(), window, cx).into_any_element(),
                Room::Watch(kind) => self.render_watch(kind.clone(), window, cx).into_any_element(),
                Room::Discover => self.render_discover(cx).into_any_element(),
                Room::Search => self.render_search(cx).into_any_element(),
                Room::Network(tab) => self.render_network(*tab, cx).into_any_element(),
            },
        };

        let show_cmdk_pill = !self.cmdk_open && !matches!(self.room, Room::Search);

        div()
            .relative()
            .size_full()
            .bg(rgb(BG))
            .overflow_hidden()
            // Full-bleed Cinema Stage (scrolls cleanly edge-to-edge under floating translucent rail)
            .child(
                v_flex()
                    .size_full()
                    .overflow_hidden()
                    .child(if self_scrolling {
                        div()
                            .id("main-virtual")
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .child(body)
                            .into_any_element()
                    } else {
                        div()
                            .relative()
                            .flex_1()
                            .min_h_0()
                            .w_full()
                            .overflow_hidden()
                            .child(
                                div()
                                    .id("main-scroll")
                                    .size_full()
                                    .flex()
                                    .flex_col()
                                    .overflow_y_scroll()
                                    .lock_scroll_axis()
                                    .track_scroll(&self.main_scroll_handle)
                                    .on_scroll_wheel(cx.listener(
                                        |this, _ev: &ScrollWheelEvent, _, cx| {
                                            this.maybe_paginate_main_scroll(cx);
                                        },
                                    ))
                                    .child(body),
                            )
                            .child(Scrollbar::vertical(&self.main_scroll_handle))
                            .into_any_element()
                    }),
            )
            // Floating Translucent Hover-Expand Left Rail (hidden completely on Detail pages!)
            .when(!is_detail, |stage| {
                stage.child(self.render_floating_rail(&active_nav, expanded, has_active_jobs, has_job_error, cx))
            })
            // Top-Right Floating Bar: Live Acquisitions Pill (whenever active/failed) + ⌘K Glass Pill
            .when(show_cmdk_pill || jobs_pill.is_some(), |stage| {
                stage.child(
                    h_flex()
                        .absolute()
                        .top(px(34.))
                        .right(px(24.))
                        .items_center()
                        .gap_2()
                        .when_some(jobs_pill.clone(), |bar, (pill_text, is_err)| {
                            bar.child(
                                h_flex()
                                    .id("top-acquisitions-pill")
                                    .items_center()
                                    .gap_2()
                                    .px_3p5()
                                    .py_2()
                                    .rounded(px(99.))
                                    .bg(if is_err {
                                        hsla(0., 0.72, 0.24, 0.88)
                                    } else {
                                        hsla(256. / 360., 0.65, 0.20, 0.88)
                                    })
                                    .border_1()
                                    .border_color(if is_err {
                                        hsla(0., 0.80, 0.56, 0.45)
                                    } else {
                                        hsla(256. / 360., 0.85, 0.74, 0.45)
                                    })
                                    .shadow_lg()
                                    .cursor_pointer()
                                    .hover(|s| s.opacity(0.92))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.menu_drawer_open = true;
                                        this.cmdk_open = false;
                                        this.refresh_jobs(cx);
                                        cx.notify();
                                    }))
                                    .child(
                                        div()
                                            .size(px(7.))
                                            .rounded(px(99.))
                                            .bg(if is_err { rgb(DANGER) } else { rgb(BRAND_HOVER) }),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(PEARL))
                                            .child(pill_text),
                                    ),
                            )
                        })
                        .when(show_cmdk_pill, |bar| {
                            bar.child(
                                h_flex()
                                    .id("top-cmdk-pill")
                                    .items_center()
                                    .gap_2p5()
                                    .px_3p5()
                                    .py_2()
                                    .rounded(px(99.))
                                    .bg(hsla(228. / 360., 0.24, 0.08, 0.90))
                                    .border_1()
                                    .border_color(hsla(0., 0., 1., 0.13))
                                    .shadow_lg()
                                    .cursor_pointer()
                                    .hover(|s| {
                                        s.bg(hsla(228. / 360., 0.24, 0.14, 0.88))
                                            .border_color(hsla(0., 0., 1., 0.22))
                                    })
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.cmdk_open = true;
                                        this.menu_drawer_open = false;
                                        this.hood_open = false;
                                        this.search.update(cx, |inp, cx| inp.focus(window, cx));
                                        cx.notify();
                                    }))
                                    .child(Icon::new(Lucide::Search).with_size(px(14.)).text_color(rgb(DIM)))
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(hsla(0., 0., 1., 0.64))
                                            .child("Search movies, music, links…"),
                                    )
                                    .child(
                                        div()
                                            .px_1p5()
                                            .py_0p5()
                                            .rounded(px(6.))
                                            .bg(hsla(0., 0., 1., 0.09))
                                            .text_size(px(11.))
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(PEARL))
                                            .child("⌘K"),
                                    ),
                            )
                        }),
                )
            })
            // Right-Edge 450px Obsidian-Glass Slide-Over Menu & Activity Drawer
            .when(self.menu_drawer_open, |stage| {
                stage.child(self.render_menu_drawer(cx))
            })
            // Centered 640px Floating Glass Command Island (⌘K)
            .when(self.cmdk_open, |stage| {
                stage.child(self.render_cmdk_island(cx))
            })
            // Under the Hood Diagnostic Popover
            .when(self.hood_open, |stage| {
                stage.child(
                    div()
                        .absolute()
                        .top_4()
                        .left(px(84.))
                        .right_4()
                        .max_w(px(560.))
                        .child(self.render_under_the_hood(cx)),
                )
            })
    }

    fn render_floating_rail(
        &self,
        active_nav: &Room,
        expanded: bool,
        has_active_jobs: bool,
        has_job_error: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let rail_bg = if expanded {
            linear_gradient(
                90.,
                linear_color_stop(hsla(225. / 360., 0.22, 0.05, 0.96), 0.0),
                linear_color_stop(hsla(225. / 360., 0.22, 0.05, 0.78), 1.0),
            )
        } else {
            linear_gradient(
                90.,
                linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.86), 0.0),
                linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.0), 1.0),
            )
        };

        let (peers, online) = match &self.status {
            Some(st) => (total_peers(st), true),
            None => (0, false),
        };
        let status_dot_color = if has_job_error {
            rgb(DANGER)
        } else if has_active_jobs {
            rgb(BRAND_HOVER)
        } else if online && peers > 0 {
            rgb(ACCENT)
        } else {
            rgb(DIM)
        };

        let nav_item = |id: &'static str,
                        icon: Lucide,
                        label: &'static str,
                        is_active: bool,
                        target: Room,
                        focus_search: bool,
                        cx: &mut Context<Self>| {
            h_flex()
                .id(id)
                .relative()
                .w(if expanded { px(208.) } else { px(38.) })
                .h(px(38.))
                .mx_auto()
                .px(if expanded { px(12.) } else { px(0.) })
                .gap_3()
                .items_center()
                .justify_center()
                .rounded(px(11.))
                .bg(if is_active {
                    hsla(0., 0., 1., 0.11)
                } else {
                    transparent_black()
                })
                .border_1()
                .border_color(if is_active {
                    hsla(0., 0., 1., 0.14)
                } else {
                    transparent_black()
                })
                .cursor_pointer()
                .hover(|s| {
                    if is_active {
                        s
                    } else {
                        s.bg(hsla(0., 0., 1., 0.07))
                    }
                })
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.open_room(target.clone(), cx);
                    if focus_search {
                        this.search.update(cx, |inp, cx| inp.focus(window, cx));
                    }
                }))
                // 3px luminous violet left-edge active indicator bar
                .when(is_active, |row| {
                    row.child(
                        div()
                            .absolute()
                            .left(px(0.))
                            .top(px(11.))
                            .w(px(3.))
                            .h(px(22.))
                            .rounded(px(3.))
                            .bg(rgb(BRAND_HOVER)),
                    )
                })
                .child(
                    div()
                        .flex_none()
                        .w(px(22.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(
                            Icon::new(icon)
                                .with_size(px(19.))
                                .text_color(if is_active { rgb(PEARL).into() } else { hsla(0., 0., 1., 0.56) }),
                        ),
                )
                .when(expanded, |row| {
                    row.child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .truncate()
                            .text_sm()
                            .font_weight(if is_active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                            .text_color(if is_active { rgb(PEARL).into() } else { hsla(0., 0., 1., 0.72) })
                            .child(label),
                    )
                })
        };

        v_flex()
            .id("floating-left-rail")
            .absolute()
            .top_0()
            .bottom_0()
            .left_0()
            .w(if expanded { px(224.) } else { px(54.) })
            .pt(px(44.))
            .pb_4()
            .px(if expanded { px(8.) } else { px(6.) })
            .justify_between()
            .bg(rail_bg)
            .when(expanded, |r| r.border_r_1().border_color(hsla(0., 0., 1., 0.08)))
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                if this.rail_hovered != *hovered {
                    this.rail_hovered = *hovered;
                    cx.notify();
                }
            }))
            // Top: Glowing Violet-Pearl Orb + PearTube Brand + 4 Primary Rooms
            .child(
                v_flex()
                    .w_full()
                    .gap_6()
                    .child(
                        h_flex()
                            .id("rail-brand-orb")
                            .w(if expanded { px(208.) } else { px(38.) })
                            .h(px(36.))
                            .mx_auto()
                            .px(if expanded { px(10.) } else { px(0.) })
                            .gap_3()
                            .items_center()
                            .justify_center()
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.open_room(Room::Home, cx);
                            }))
                            .child(
                                div()
                                    .flex_none()
                                    .size(px(24.))
                                    .rounded(px(99.))
                                    .bg(linear_gradient(
                                        135.,
                                        linear_color_stop(rgb(PEARL), 0.0),
                                        linear_color_stop(rgb(BRAND), 1.0),
                                    ))
                                    .border_1()
                                    .border_color(hsla(256. / 360., 0.90, 0.80, 0.55))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .child(div().size(px(7.)).rounded(px(99.)).bg(hsla(0., 0., 1., 0.92))),
                            )
                            .when(expanded, |row| {
                                row.child(
                                    div()
                                        .text_base()
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(rgb(PEARL))
                                        .child("PearTube"),
                                )
                            }),
                    )
                    .child(
                        v_flex()
                            .w_full()
                            .gap_1()
                            .child(nav_item(
                                "nav-home",
                                Lucide::House,
                                "Home",
                                matches!(active_nav, Room::Home) && !matches!(self.detail, Some(DetailView::Channel(_))),
                                Room::Home,
                                false,
                                cx,
                            ))
                            .child({
                                let active_lib = matches!(self.detail, Some(DetailView::Channel(_)));
                                let primary_key = self
                                    .status
                                    .as_ref()
                                    .map(|s| {
                                        if !s.channel.is_empty() {
                                            s.channel.clone()
                                        } else {
                                            s.tracker.clone()
                                        }
                                    })
                                    .unwrap_or_default();
                                h_flex()
                                    .id("nav-library")
                                    .relative()
                                    .w(if expanded { px(208.) } else { px(38.) })
                                    .h(px(38.))
                                    .mx_auto()
                                    .px(if expanded { px(12.) } else { px(0.) })
                                    .gap_3()
                                    .items_center()
                                    .justify_center()
                                    .when(expanded, |r| r.justify_start())
                                    .rounded(px(11.))
                                    .bg(if active_lib {
                                        hsla(0., 0., 1., 0.11)
                                    } else {
                                        transparent_black().into()
                                    })
                                    .when(active_lib, |r| r.border_1().border_color(hsla(0., 0., 1., 0.12)))
                                    .cursor_pointer()
                                    .hover(|s| {
                                        if active_lib {
                                            s
                                        } else {
                                            s.bg(hsla(0., 0., 1., 0.07))
                                        }
                                    })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.menu_drawer_open = false;
                                        this.cmdk_open = false;
                                        if !primary_key.is_empty() {
                                            this.open_detail(DetailView::Channel(primary_key.clone()), cx);
                                        } else {
                                            this.listen_discover_mode = false;
                                            this.open_room(Room::Listen(ListenTab::Albums), cx);
                                        }
                                    }))
                                    .when(active_lib, |r| {
                                        r.child(
                                            div()
                                                .absolute()
                                                .left_0()
                                                .top(px(8.))
                                                .bottom(px(8.))
                                                .w(px(3.))
                                                .rounded(px(2.))
                                                .bg(rgb(BRAND_HOVER)),
                                        )
                                    })
                                    .child(
                                        Icon::new(Lucide::Disc3)
                                            .with_size(px(19.))
                                            .text_color(if active_lib { rgb(PEARL) } else { rgb(DIM) }),
                                    )
                                    .when(expanded, |r| {
                                        r.child(
                                            div()
                                                .text_sm()
                                                .font_weight(if active_lib { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                                                .text_color(if active_lib { rgb(PEARL) } else { rgb(INK) })
                                                .child("Library"),
                                        )
                                    })
                            })
                            .child(nav_item(
                                "nav-watch",
                                Lucide::Film,
                                "Watch",
                                matches!(active_nav, Room::Watch(_) | Room::Discover),
                                Room::Watch(WatchKind::All),
                                false,
                                cx,
                            ))
                            .child(nav_item(
                                "nav-listen",
                                Lucide::Music,
                                "Listen",
                                matches!(active_nav, Room::Listen(_)),
                                Room::Listen(ListenTab::ForYou),
                                false,
                                cx,
                            ))
                            .child(nav_item(
                                "nav-find",
                                Lucide::Search,
                                "Discover & Find",
                                matches!(active_nav, Room::Search),
                                Room::Search,
                                true,
                                cx,
                            )),
                    ),
            )
            // Bottom: Single circular/pill Menu & Settings trigger (ref-home.png / ref-watch.png)
            .child(
                h_flex()
                    .id("rail-menu-trigger")
                    .w(if expanded { px(208.) } else { px(36.) })
                    .h(px(36.))
                    .mx_auto()
                    .px(if expanded { px(12.) } else { px(0.) })
                    .gap_3()
                    .items_center()
                    .justify_center()
                    .rounded(px(99.))
                    .bg(if self.menu_drawer_open {
                        hsla(256. / 360., 0.85, 0.72, 0.18)
                    } else {
                        hsla(0., 0., 1., 0.06)
                    })
                    .border_1()
                    .border_color(if self.menu_drawer_open {
                        hsla(256. / 360., 0.85, 0.74, 0.40)
                    } else {
                        hsla(0., 0., 1., 0.12)
                    })
                    .cursor_pointer()
                    .hover(|s| {
                        s.bg(hsla(0., 0., 1., 0.12))
                            .border_color(hsla(0., 0., 1., 0.20))
                    })
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.menu_drawer_open = !this.menu_drawer_open;
                        if this.menu_drawer_open {
                            this.cmdk_open = false;
                            this.refresh_jobs(cx);
                        }
                        cx.notify();
                    }))
                    .child(
                        div()
                            .relative()
                            .flex_none()
                            .w(px(20.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .child(Icon::new(Lucide::Menu).with_size(px(17.)).text_color(rgb(PEARL)))
                            .when(!expanded, |d| {
                                d.child(
                                    div()
                                        .absolute()
                                        .top(px(-2.))
                                        .right(px(-3.))
                                        .size(px(7.))
                                        .rounded(px(99.))
                                        .bg(status_dot_color),
                                )
                            }),
                    )
                    .when(expanded, |row| {
                        row.child(
                            div()
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_xs()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(PEARL))
                                .child("Menu & Settings"),
                        )
                        .child(div().flex_none().size(px(8.)).rounded(px(99.)).bg(status_dot_color))
                    }),
            )
    }

    fn render_menu_drawer(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let (peers, down_bps, up_bps, route_lbl, online) = match &self.status {
            Some(st) => {
                let r = if st.routes.private_route.peers > 0 {
                    "Private Routing"
                } else if st.routes.lan.peers > 0 {
                    "LAN + P2P"
                } else {
                    "Public Swarm"
                };
                (total_peers(st), st.down_bps, st.up_bps, r, true)
            }
            None => (0, 0, 0, "Connecting…", false),
        };
        let casting = self.cast.session.is_some();
        let active_jobs_count = self.active_job_count();
        let drawer_job_rows: Vec<AnyElement> = self
            .jobs
            .iter()
            .take(8)
            .cloned()
            .map(|job| self.render_job_row(job, "drawer-job", cx).into_any_element())
            .collect();
        let channel_sources = self
            .status
            .as_ref()
            .map(|s| s.sources.clone())
            .unwrap_or_default();

        let stat_box = |label: &'static str, value: String, accent_col: u32| {
            v_flex()
                .flex_1()
                .min_w_0()
                .p_3()
                .gap_1()
                .rounded(px(14.))
                .bg(hsla(0., 0., 1., 0.04))
                .border_1()
                .border_color(hsla(0., 0., 1., 0.08))
                .child(
                    div()
                        .text_size(px(10.))
                        .font_weight(FontWeight::BOLD)
                        .text_color(rgb(DIM))
                        .child(label),
                )
                .child(
                    div()
                        .text_base()
                        .font_weight(FontWeight::BOLD)
                        .text_color(rgb(accent_col))
                        .truncate()
                        .child(value),
                )
        };

        let menu_row = |id: &'static str,
                        icon: Lucide,
                        title: &'static str,
                        sub: &'static str,
                        badge: Option<&'static str>,
                        on_tap: Box<dyn Fn(&mut PearTube, &mut Window, &mut Context<PearTube>)>,
                        cx: &mut Context<Self>| {
            h_flex()
                .id(id)
                .w_full()
                .items_center()
                .justify_between()
                .gap_3()
                .px_3p5()
                .py_3()
                .rounded(px(14.))
                .bg(hsla(0., 0., 1., 0.03))
                .border_1()
                .border_color(hsla(0., 0., 1., 0.06))
                .cursor_pointer()
                .hover(|s| {
                    s.bg(hsla(0., 0., 1., 0.08))
                        .border_color(hsla(0., 0., 1., 0.14))
                })
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(move |this, _, window, cx| {
                    cx.stop_propagation();
                    this.menu_drawer_open = false;
                    on_tap(this, window, cx);
                }))
                .child(
                    h_flex()
                        .flex_1()
                        .min_w_0()
                        .items_center()
                        .gap_3()
                        .child(
                            div()
                                .flex_none()
                                .size(px(34.))
                                .rounded(px(10.))
                                .bg(hsla(0., 0., 1., 0.06))
                                .flex()
                                .items_center()
                                .justify_center()
                                .child(Icon::new(icon).with_size(px(16.)).text_color(rgb(PEARL))),
                        )
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap_0p5()
                                .child(
                                    div()
                                        .text_sm()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(rgb(PEARL))
                                        .child(title),
                                )
                                .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                        ),
                )
                .when_some(badge, |r, b| {
                    r.child(
                        div()
                            .px_2()
                            .py_0p5()
                            .rounded(px(7.))
                            .bg(hsla(0., 0., 1., 0.08))
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(PEARL))
                            .child(b),
                    )
                })
        };

        div()
            .id("menu-drawer-backdrop")
            .absolute()
            .inset_0()
            .bg(hsla(0., 0., 0., 0.42))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|this, _, _, cx| {
                this.menu_drawer_open = false;
                cx.notify();
            }))
            .child(
                v_flex()
                    .id("menu-drawer-panel")
                    .absolute()
                    .top(px(38.))
                    .bottom(px(14.))
                    .right(px(14.))
                    .w(px(440.))
                    .max_w_full()
                    .rounded(px(22.))
                    .bg(hsla(228. / 360., 0.24, 0.07, 0.96))
                    .border_1()
                    .border_color(hsla(0., 0., 1., 0.13))
                    .shadow_2xl()
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(|_, _, cx| cx.stop_propagation())
                    // Header
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .px_5()
                            .py_4()
                            .border_b_1()
                            .border_color(hsla(0., 0., 1., 0.08))
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_base()
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(rgb(PEARL))
                                            .child("Menu & Activity"),
                                    )
                                    .child(
                                        h_flex()
                                            .items_center()
                                            .gap_1p5()
                                            .child(
                                                div()
                                                    .size(px(7.))
                                                    .rounded(px(99.))
                                                    .bg(if online && peers > 0 { rgb(ACCENT) } else { rgb(DIM) }),
                                            )
                                            .child(div().text_xs().text_color(rgb(DIM)).child(route_lbl)),
                                    ),
                            )
                            .child(
                                Button::new("menu-drawer-close")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Close)
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.menu_drawer_open = false;
                                        cx.notify();
                                    })),
                            ),
                    )
                    // Scrollable Body
                    .child(
                        div()
                            .id("menu-drawer-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scrollbar()
                            .child(
                                v_flex()
                                    .p_5()
                                    .gap_5()
                                    // Flighty-style 3-stat Swarm Telemetry Card
                                    .child(
                                        h_flex()
                                            .w_full()
                                            .gap_2p5()
                                            .child(stat_box("PEERS", peers.to_string(), if peers > 0 { ACCENT } else { PEARL }))
                                            .child(stat_box("DOWN", format_rate(down_bps), PEARL))
                                            .child(stat_box("UP", format_rate(up_bps), BRAND_HOVER)),
                                    )
                                    // Live Acquisitions / Downloads section (always accessible)
                                    .child(
                                        v_flex()
                                            .gap_2()
                                            .child(
                                                h_flex()
                                                    .justify_between()
                                                    .items_center()
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(rgb(DIM))
                                                            .child(if active_jobs_count > 0 {
                                                                format!("ACQUISITIONS ({active_jobs_count} ACTIVE)")
                                                            } else {
                                                                "ACQUISITIONS".to_string()
                                                            }),
                                                    )
                                                    .child(
                                                        Button::new("drawer-jobs-refresh")
                                                            .ghost()
                                                            .xsmall()
                                                            .icon(Icon::new(Lucide::RefreshCw))
                                                            .label("Refresh")
                                                            .on_click(cx.listener(|this, _, _, cx| {
                                                                this.refresh_jobs(cx);
                                                            })),
                                                    ),
                                            )
                                            .when(drawer_job_rows.is_empty(), |col| {
                                                col.child(
                                                    div()
                                                        .px_3p5()
                                                        .py_2p5()
                                                        .rounded(px(12.))
                                                        .bg(hsla(0., 0., 1., 0.03))
                                                        .border_1()
                                                        .border_color(hsla(0., 0., 1., 0.06))
                                                        .text_xs()
                                                        .text_color(rgb(DIM))
                                                        .child("No active acquisitions. Save from Search or Add from a Link."),
                                                )
                                            })
                                            .when(!drawer_job_rows.is_empty(), |col| col.children(drawer_job_rows)),
                                    )
                                    // Channels & User Libraries
                                    .when(!channel_sources.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_2()
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("CHANNELS & LIBRARIES"),
                                                )
                                                .children(channel_sources.into_iter().enumerate().map(|(i, src)| {
                                                    let name = self.channel_display_name(&src.key);
                                                    let count = self
                                                        .entries
                                                        .iter()
                                                        .filter(|e| e.source.eq_ignore_ascii_case(&src.key))
                                                        .count();
                                                    let sk = src.key.clone();
                                                    let seed = sleeve_hash(&src.key);
                                                    let hue = (seed % 360) as f32 / 360.0;
                                                    h_flex()
                                                        .id(SharedString::from(format!("drawer-ch-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_3()
                                                        .py_2p5()
                                                        .rounded(px(12.))
                                                        .bg(hsla(0., 0., 1., 0.03))
                                                        .border_1()
                                                        .border_color(hsla(0., 0., 1., 0.06))
                                                        .cursor_pointer()
                                                        .hover(|s| {
                                                            s.bg(hsla(0., 0., 1., 0.08))
                                                                .border_color(hsla(0., 0., 1., 0.14))
                                                        })
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.open_channel_library(sk.clone(), cx);
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_2p5()
                                                                .child(
                                                                    div()
                                                                        .flex_none()
                                                                        .size(px(32.))
                                                                        .rounded(px(99.))
                                                                        .bg(hsla(hue, 0.56, 0.34, 1.0))
                                                                        .flex()
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .text_xs()
                                                                        .font_weight(FontWeight::BOLD)
                                                                        .text_color(rgb(PEARL))
                                                                        .child(monogram(&name)),
                                                                )
                                                                .child(
                                                                    v_flex()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .gap_0p5()
                                                                        .child(
                                                                            div()
                                                                                .text_sm()
                                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                                .text_color(rgb(PEARL))
                                                                                .truncate()
                                                                                .child(name),
                                                                        )
                                                                        .child(
                                                                            div()
                                                                                .text_xs()
                                                                                .text_color(rgb(DIM))
                                                                                .child(plural(count, "item", "items")),
                                                                        ),
                                                                ),
                                                        )
                                                        .child(
                                                            Icon::new(Lucide::ChevronRight)
                                                                .with_size(px(14.))
                                                                .text_color(rgb(DIM)),
                                                        )
                                                })),
                                        )
                                    })
                                    // Primary Menu Actions
                                    .child(
                                        v_flex()
                                            .gap_2()
                                            .child(menu_row(
                                                "drawer-cmdk",
                                                Lucide::Search,
                                                "Command Search",
                                                "Jump to movies, music, links & actions",
                                                Some("⌘K"),
                                                Box::new(|this, window, cx| {
                                                    this.cmdk_open = true;
                                                    this.search.update(cx, |inp, cx| inp.focus(window, cx));
                                                    cx.notify();
                                                }),
                                                cx,
                                            ))
                                            .child(menu_row(
                                                "drawer-add",
                                                Lucide::Plus,
                                                "Add from a Link",
                                                "YouTube, SoundCloud, Rumble, Bandcamp, or peartube://",
                                                None,
                                                Box::new(|this, window, cx| this.open_add_modal(window, cx)),
                                                cx,
                                            ))
                                            .child(menu_row(
                                                "drawer-cast",
                                                Lucide::Tv,
                                                "Cast to TV",
                                                if casting {
                                                    "Connected to PearTube TV receiver"
                                                } else {
                                                    "Send movies & music to a TV on your LAN"
                                                },
                                                if casting { Some("Live") } else { None },
                                                Box::new(|this, window, cx| this.open_cast_sheet(None, window, cx)),
                                                cx,
                                            ))
                                            .child(menu_row(
                                                "drawer-network",
                                                Lucide::Globe,
                                                "Network & Swarm Globe",
                                                "Inspect relays, peers, bandwidth & channels",
                                                None,
                                                Box::new(|this, _, cx| {
                                                    this.open_room(Room::Network(NetworkTab::Globe), cx)
                                                }),
                                                cx,
                                            ))
                                            .child(menu_row(
                                                "drawer-hood",
                                                Lucide::Activity,
                                                "Under the Hood",
                                                "Live engine logs, P2P routes & diagnostics",
                                                None,
                                                Box::new(|this, _, cx| {
                                                    this.hood_open = !this.hood_open;
                                                    cx.notify();
                                                }),
                                                cx,
                                            ))
                                            .when(self.vault.configured && !self.vault.locked, |col| {
                                                col.child(menu_row(
                                                    "drawer-lock",
                                                    Lucide::Lock,
                                                    "Lock Vault",
                                                    "Encrypt local media & lock this session",
                                                    None,
                                                    Box::new(|this, _, cx| this.lock_vault_now(cx)),
                                                    cx,
                                                ))
                                            })
                                             .child(menu_row(
                                                "drawer-pair",
                                                Lucide::QrCode,
                                                "Devices & Pairing",
                                                "Link your phone, Mac, or relay via QR code",
                                                if self.pair_status.active { Some("QR Live") } else { None },
                                                Box::new(|this, window, cx| {
                                                    this.open_settings(window, cx);
                                                    if !this.pair_status.active && !this.pair_busy {
                                                        this.start_device_pairing(cx);
                                                    }
                                                }),
                                                cx,
                                            ))
                                            .child(menu_row(
                                                "drawer-settings",
                                                Lucide::Settings,
                                                "Settings & Vault",
                                                "Account sync, devices, sources, relays & storage",
                                                None,
                                                Box::new(|this, window, cx| this.open_settings(window, cx)),
                                                cx,
                                            )),
                                    ),
                            ),
                    ),
            )
    }

    /// Full-bleed Channel / User Library Explorer (`DetailView::Channel(key)`):
    /// Browse any PearTube user's Movies, TV Shows, Videos, and Music albums in one place.
    pub fn render_channel_library_detail(&self, channel_key: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let name = self.channel_display_name(channel_key);
        let source_info = self
            .status
            .as_ref()
            .and_then(|s| s.sources.iter().find(|src| src.key.eq_ignore_ascii_case(channel_key)))
            .cloned();
        let is_own = source_info.as_ref().is_some_and(|s| s.primary || s.writable);
        let role_label = if is_own { "YOUR CHANNEL" } else { "FOLLOWED CHANNEL" };

        let channel_entries: Vec<Entry> = self
            .entries
            .iter()
            .filter(|e| e.source.eq_ignore_ascii_case(channel_key))
            .cloned()
            .collect();
        let ch_cat = build_catalog(&channel_entries);

        let movies_count = ch_cat.movies.len();
        let series_count = ch_cat.series.len();
        let clips_count = ch_cat.clips.len();
        let albums_count = ch_cat.albums.len();
        let tracks_count = ch_cat.tracks.len();
        let total_items = channel_entries.len();

        let seed = sleeve_hash(channel_key);
        let hue = (seed % 360) as f32 / 360.0;
        let ambient_bg = linear_gradient(
            180.,
            linear_color_stop(hsla(hue, 0.52, 0.20, 0.62), 0.0),
            linear_color_stop(Hsla::from(rgb(BG)), 1.0),
        );

        let mut summary_parts = Vec::new();
        if movies_count > 0 {
            summary_parts.push(plural(movies_count, "movie", "movies"));
        }
        if series_count > 0 {
            summary_parts.push(plural(series_count, "show", "shows"));
        }
        if clips_count > 0 {
            summary_parts.push(plural(clips_count, "video", "videos"));
        }
        if albums_count > 0 {
            summary_parts.push(plural(albums_count, "album", "albums"));
        } else if tracks_count > 0 {
            summary_parts.push(plural(tracks_count, "track", "tracks"));
        }
        let summary_line = if summary_parts.is_empty() {
            "No media announced yet · syncing from peers…".to_string()
        } else {
            summary_parts.join(" · ")
        };

        let active_tab = self.channel_tab;
        let tab_pill = |id: &'static str, lbl: String, target: ChannelLibraryTab, cx: &mut Context<Self>| {
            let on = active_tab == target;
            div()
                .id(id)
                .px_4()
                .py_1p5()
                .rounded(px(99.))
                .bg(if on { rgb(PEARL).into() } else { hsla(0., 0., 1., 0.06) })
                .border_1()
                .border_color(if on { Hsla::from(rgb(PEARL)) } else { hsla(0., 0., 1., 0.10) })
                .text_xs()
                .font_weight(if on { FontWeight::BOLD } else { FontWeight::MEDIUM })
                .text_color(if on { rgb(PEARL_INK) } else { rgb(INK) })
                .cursor_pointer()
                .hover(|s| if on { s } else { s.bg(hsla(0., 0., 1., 0.12)).text_color(rgb(PEARL)) })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.channel_tab = target;
                    cx.notify();
                }))
                .child(lbl)
        };

        let copy_uri = format!("peartube://channel/{channel_key}");
        let short_key: String = channel_key.chars().take(14).collect();

        let show_movies = matches!(active_tab, ChannelLibraryTab::All | ChannelLibraryTab::Movies) && !ch_cat.movies.is_empty();
        let show_series = matches!(active_tab, ChannelLibraryTab::All | ChannelLibraryTab::Series) && !ch_cat.series.is_empty();
        let show_clips = matches!(active_tab, ChannelLibraryTab::All | ChannelLibraryTab::Videos) && !ch_cat.clips.is_empty();
        let show_music = matches!(active_tab, ChannelLibraryTab::All | ChannelLibraryTab::Music) && !ch_cat.albums.is_empty();
        let wrap_grid = active_tab != ChannelLibraryTab::All;

        let movies = ch_cat.movies;
        let series = ch_cat.series;
        let clips = ch_cat.clips;
        let albums = ch_cat.albums;

        v_flex()
            .w_full()
            .pb_24()
            .gap_7()
            // Full-bleed Ambient Channel Hero
            .child(
                div()
                    .relative()
                    .w_full()
                    .bg(ambient_bg)
                    .child(
                        div()
                            .absolute()
                            .top(px(44.))
                            .left(px(48.))
                            .child(floating_back_pill("channel-detail-back", cx)),
                    )
                    .child(
                        detail_column()
                            .pt(px(80.))
                            .pb_6()
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_6()
                                    .child(
                                        div()
                                            .flex_none()
                                            .size(px(92.))
                                            .rounded(px(999.))
                                            .bg(hsla(hue, 0.62, 0.36, 1.0))
                                            .border_2()
                                            .border_color(hsla(0., 0., 1., 0.18))
                                            .shadow_2xl()
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .text_size(px(30.))
                                            .font_weight(FontWeight::EXTRA_BOLD)
                                            .text_color(rgb(PEARL))
                                            .child(monogram(&name)),
                                    )
                                    .child(
                                        v_flex()
                                            .flex_1()
                                            .min_w_0()
                                            .gap_2()
                                            .child(
                                                h_flex()
                                                    .items_center()
                                                    .gap_2()
                                                    .child(div().size(px(7.)).rounded(px(99.)).bg(rgb(BRAND_HOVER)))
                                                    .child(
                                                        div()
                                                            .text_xs()
                                                            .font_weight(FontWeight::BOLD)
                                                            .text_color(hsla(0., 0., 1., 0.72))
                                                            .child(role_label),
                                                    ),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(38.))
                                                    .line_height(px(42.))
                                                    .font_weight(FontWeight::EXTRA_BOLD)
                                                    .text_color(rgb(PEARL))
                                                    .truncate()
                                                    .child(name),
                                            )
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .text_color(hsla(0., 0., 1., 0.72))
                                                    .child(summary_line),
                                            )
                                            .child(
                                                h_flex()
                                                    .pt_1()
                                                    .items_center()
                                                    .gap_2()
                                                    .child(
                                                        div()
                                                            .px_2p5()
                                                            .py_0p5()
                                                            .rounded(px(99.))
                                                            .bg(hsla(0., 0., 1., 0.08))
                                                            .text_xs()
                                                            .text_color(rgb(DIM))
                                                            .child(format!("{short_key}…")),
                                                    )
                                                    .child(
                                                        Button::new("ch-copy-link")
                                                            .ghost()
                                                            .xsmall()
                                                            .icon(Icon::new(Lucide::Copy))
                                                            .label("Copy channel link")
                                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                                cx.write_to_clipboard(ClipboardItem::new_string(copy_uri.clone()));
                                                                this.show_notice("Copied channel link.".into(), cx);
                                                            })),
                                                    ),
                                            ),
                                    ),
                            ),
                    ),
            )
            // Category Tabs + Channel Media Shelves / Grids
            .child(
                detail_column()
                    .gap_7()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .flex_wrap()
                            .child(tab_pill("ch-tab-all", format!("All ({total_items})"), ChannelLibraryTab::All, cx))
                            .when(movies_count > 0, |r| {
                                r.child(tab_pill("ch-tab-mov", format!("Movies ({movies_count})"), ChannelLibraryTab::Movies, cx))
                            })
                            .when(series_count > 0, |r| {
                                r.child(tab_pill("ch-tab-ser", format!("TV Shows ({series_count})"), ChannelLibraryTab::Series, cx))
                            })
                            .when(clips_count > 0, |r| {
                                r.child(tab_pill("ch-tab-vid", format!("Videos ({clips_count})"), ChannelLibraryTab::Videos, cx))
                            })
                            .when(albums_count > 0, |r| {
                                r.child(tab_pill("ch-tab-mus", format!("Music ({albums_count})"), ChannelLibraryTab::Music, cx))
                            }),
                    )
                    .when(total_items == 0, |col| {
                        let read_only_primary = is_own && self.status.as_ref().is_some_and(|s| !s.writable);
                        let short_writer = self
                            .status
                            .as_ref()
                            .map(|s| s.writer.chars().take(12).collect::<String>())
                            .unwrap_or_default();
                        col.when(read_only_primary, |c| {
                            c.child(
                                v_flex()
                                    .p_4()
                                    .gap_2()
                                    .rounded(px(14.))
                                    .bg(hsla(38. / 360., 0.85, 0.55, 0.12))
                                    .border_1()
                                    .border_color(hsla(38. / 360., 0.85, 0.62, 0.38))
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(rgb(0xffd27d))
                                            .child("This device is read-only on this channel"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(INK))
                                            .child(format!(
                                                "Acquisitions download locally, but cannot publish into this channel until the owner device grants writer access to {short_writer}… or you link with your recovery phrase / switch channels in Settings."
                                            )),
                                    )
                                    .child(
                                        h_flex()
                                            .pt_1()
                                            .gap_2()
                                            .child(
                                                Button::new("ch-ro-pair")
                                                    .small()
                                                    .primary()
                                                    .label("Devices & Pairing")
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        this.open_settings(window, cx);
                                                        if !this.pair_status.active && !this.pair_busy {
                                                            this.start_device_pairing(cx);
                                                        }
                                                    })),
                                            )
                                            .child(
                                                Button::new("ch-ro-settings")
                                                    .small()
                                                    .label("Open Settings")
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        this.open_settings(window, cx);
                                                    })),
                                            ),
                                    ),
                            )
                        })
                        .child(
                            v_flex()
                                .py_12()
                                .gap_2()
                                .items_center()
                                .child(
                                    div()
                                        .text_base()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(rgb(PEARL))
                                        .child(if read_only_primary {
                                            "No published entries visible yet"
                                        } else {
                                            "Waiting for this channel's library"
                                        }),
                                )
                                .child(
                                    div()
                                        .text_sm()
                                        .text_color(rgb(DIM))
                                        .child("Movies, shows, videos, and music announced on this channel appear here automatically."),
                                ),
                        )
                    })
                    // Movies
                    .when(show_movies, |col| {
                        let cards: Vec<AnyElement> = movies
                            .into_iter()
                            .map(|tile| {
                                let tk = tile.key.clone();
                                let sub = tile.year.clone().unwrap_or_else(|| "Movie".to_string());
                                v_flex()
                                    .id(SharedString::from(format!("ch-mov-{}", tile.key)))
                                    .flex_none()
                                    .w(px(156.))
                                    .gap_2()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_detail(DetailView::Title(tk.clone()), cx);
                                    }))
                                    .child(video_art_with_poster(
                                        &tile.title,
                                        None,
                                        self.video_poster_image(&tile),
                                        156.,
                                        234.,
                                    ))
                                    .child(
                                        v_flex()
                                            .gap_0p5()
                                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(INK)).truncate().child(tile.title))
                                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                                    )
                                    .into_any_element()
                            })
                            .collect();
                        let rail = if wrap_grid {
                            h_flex().gap_4().flex_wrap().children(cards).into_any_element()
                        } else {
                            h_flex().id("ch-mov-rail").w_full().overflow_x_scroll().gap_4().pb_2().children(cards).into_any_element()
                        };
                        col.child(
                            v_flex()
                                .gap_3()
                                .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Movies"))
                                .child(rail),
                        )
                    })
                    // TV Shows
                    .when(show_series, |col| {
                        let cards: Vec<AnyElement> = series
                            .into_iter()
                            .map(|tile| {
                                let tk = tile.key.clone();
                                let sub = tile.subtitle_line(format_bytes);
                                v_flex()
                                    .id(SharedString::from(format!("ch-ser-{}", tile.key)))
                                    .flex_none()
                                    .w(px(156.))
                                    .gap_2()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_detail(DetailView::Title(tk.clone()), cx);
                                    }))
                                    .child(video_art_with_poster(
                                        &tile.title,
                                        Some("Series"),
                                        self.video_poster_image(&tile),
                                        156.,
                                        234.,
                                    ))
                                    .child(
                                        v_flex()
                                            .gap_0p5()
                                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(INK)).truncate().child(tile.title))
                                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                                    )
                                    .into_any_element()
                            })
                            .collect();
                        let rail = if wrap_grid {
                            h_flex().gap_4().flex_wrap().children(cards).into_any_element()
                        } else {
                            h_flex().id("ch-ser-rail").w_full().overflow_x_scroll().gap_4().pb_2().children(cards).into_any_element()
                        };
                        col.child(
                            v_flex()
                                .gap_3()
                                .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("TV Shows"))
                                .child(rail),
                        )
                    })
                    // Videos / Clips
                    .when(show_clips, |col| {
                        let cards: Vec<AnyElement> = clips
                            .into_iter()
                            .map(|tile| {
                                let tk = tile.key.clone();
                                let sub = tile.subtitle_line(format_bytes);
                                v_flex()
                                    .id(SharedString::from(format!("ch-clip-{}", tile.key)))
                                    .flex_none()
                                    .w(px(244.))
                                    .gap_2()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_detail(DetailView::Title(tk.clone()), cx);
                                    }))
                                    .child(video_art_with_poster(&tile.title, Some("Video"), None, 244., 138.))
                                    .child(
                                        v_flex()
                                            .gap_0p5()
                                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(INK)).truncate().child(tile.title))
                                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                                    )
                                    .into_any_element()
                            })
                            .collect();
                        let rail = if wrap_grid {
                            h_flex().gap_4().flex_wrap().children(cards).into_any_element()
                        } else {
                            h_flex().id("ch-clip-rail").w_full().overflow_x_scroll().gap_4().pb_2().children(cards).into_any_element()
                        };
                        col.child(
                            v_flex()
                                .gap_3()
                                .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Videos"))
                                .child(rail),
                        )
                    })
                    // Music Albums
                    .when(show_music, |col| {
                        let cards: Vec<AnyElement> = albums
                            .into_iter()
                            .map(|alb| {
                                let ak = alb.key.clone();
                                let cover = self.album_cover(&alb.artist, &alb.album);
                                v_flex()
                                    .id(SharedString::from(format!("ch-alb-{}", alb.key)))
                                    .flex_none()
                                    .w(px(156.))
                                    .gap_2()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_detail(DetailView::Album(ak.clone()), cx);
                                    }))
                                    .child(album_sleeve_with_cover(alb.hue, alb.seed, &alb.monogram, cover, 156.))
                                    .child(
                                        v_flex()
                                            .gap_0p5()
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(rgb(INK))
                                                    .truncate()
                                                    .child(if alb.album.is_empty() { alb.title } else { alb.album }),
                                            )
                                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(alb.artist)),
                                    )
                                    .into_any_element()
                            })
                            .collect();
                        let rail = if wrap_grid {
                            h_flex().gap_4().flex_wrap().children(cards).into_any_element()
                        } else {
                            h_flex().id("ch-alb-rail").w_full().overflow_x_scroll().gap_4().pb_2().children(cards).into_any_element()
                        };
                        col.child(
                            v_flex()
                                .gap_3()
                                .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Music & Albums"))
                                .child(rail),
                        )
                    }),
            )
    }

    fn render_cmdk_island(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let raw = self.search.read(cx).value().to_string();
        let trimmed = raw.trim().to_string();
        let q_low = trimmed.to_lowercase();
        let searching = !trimmed.is_empty();
        let is_loading = searching
            && (self.discover_music_loading
                || self.external_catalog.search_loading
                || self.search_video_browse_loading);

        let matched_videos: Vec<_> = if !searching {
            self.catalog
                .movies
                .iter()
                .chain(self.catalog.series.iter())
                .take(4)
                .cloned()
                .collect()
        } else {
            self.catalog
                .movies
                .iter()
                .chain(self.catalog.series.iter())
                .chain(self.catalog.clips.iter())
                .filter(|v| v.title.to_lowercase().contains(&q_low))
                .take(4)
                .cloned()
                .collect()
        };

        let matched_albums: Vec<_> = if !searching {
            self.catalog.albums.iter().take(3).cloned().collect()
        } else {
            self.catalog
                .albums
                .iter()
                .filter(|a| {
                    a.album.to_lowercase().contains(&q_low) || a.artist.to_lowercase().contains(&q_low)
                })
                .take(3)
                .cloned()
                .collect()
        };

        let live_music_songs: Vec<crate::api::SuggestedSong> = if searching {
            self.discover_music
                .as_ref()
                .filter(|m| !m.query.trim().is_empty())
                .map(|m| m.songs.iter().take(5).cloned().collect())
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let live_music_artists: Vec<crate::api::SuggestedArtist> = if searching {
            self.discover_music
                .as_ref()
                .filter(|m| !m.query.trim().is_empty())
                .map(|m| m.artists.iter().take(4).cloned().collect())
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let matched_cinema: Vec<_> = if !searching {
            self.external_catalog.home_movies.iter().take(4).cloned().collect()
        } else if !self.external_catalog.search_movies.is_empty() || !self.external_catalog.search_series.is_empty() {
            self.external_catalog
                .search_movies
                .iter()
                .chain(self.external_catalog.search_series.iter())
                .take(5)
                .cloned()
                .collect()
        } else {
            self.external_catalog
                .home_movies
                .iter()
                .chain(self.external_catalog.home_series.iter())
                .filter(|m| m.title.to_lowercase().contains(&q_low))
                .take(4)
                .cloned()
                .collect()
        };

        let live_creators: Vec<_> = if searching {
            self.search_video_browse
                .as_ref()
                .map(|b| b.creators.iter().take(3).cloned().collect())
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let live_videos: Vec<_> = if searching {
            self.search_video_browse
                .as_ref()
                .map(|b| b.items.iter().take(4).cloned().collect())
                .unwrap_or_default()
        } else {
            Vec::new()
        };

        let any_results = !live_music_songs.is_empty()
            || !live_music_artists.is_empty()
            || !matched_cinema.is_empty()
            || !live_creators.is_empty()
            || !live_videos.is_empty()
            || !matched_videos.is_empty()
            || !matched_albums.is_empty();

        let q_for_full = trimmed.clone();

        div()
            .id("cmdk-backdrop")
            .absolute()
            .inset_0()
            .bg(hsla(0., 0., 0., 0.56))
            .flex()
            .justify_center()
            .items_start()
            .pt(px(72.))
            .px_6()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|this, _, _, cx| {
                this.cmdk_open = false;
                cx.notify();
            }))
            .child(
                v_flex()
                    .id("cmdk-island")
                    .w(px(660.))
                    .max_w_full()
                    .max_h(px(600.))
                    .rounded(px(22.))
                    .bg(hsla(228. / 360., 0.24, 0.08, 0.97))
                    .border_1()
                    .border_color(hsla(0., 0., 1., 0.15))
                    .shadow_2xl()
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(|_, _, cx| cx.stop_propagation())
                    // Search Input Header
                    .child(
                        h_flex()
                            .items_center()
                            .gap_3()
                            .px_4()
                            .py_3p5()
                            .border_b_1()
                            .border_color(hsla(0., 0., 1., 0.09))
                            .child(Icon::new(Lucide::Search).with_size(px(18.)).text_color(rgb(BRAND_HOVER)))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(Input::new(&self.search).cleanable(true).appearance(false)),
                            )
                            .when(is_loading, |hdr| {
                                hdr.child(div().text_xs().text_color(rgb(BRAND_HOVER)).child("Searching…"))
                            })
                            .child(
                                div()
                                    .id("cmdk-close-btn")
                                    .size(px(28.))
                                    .rounded(px(99.))
                                    .bg(hsla(0., 0., 1., 0.08))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(hsla(0., 0., 1., 0.16)))
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.cmdk_open = false;
                                        cx.notify();
                                    }))
                                    .child(Icon::new(IconName::Close).with_size(px(13.)).text_color(rgb(PEARL))),
                            ),
                    )
                    // Results List
                    .child(
                        div()
                            .id("cmdk-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scrollbar()
                            .child(
                                v_flex()
                                    .p_3()
                                    .gap_3()
                                    // Live Music: Songs (instant full-track play!)
                                    .when(!live_music_songs.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("MUSIC · SONGS"),
                                                )
                                                .children(live_music_songs.into_iter().enumerate().map(|(i, song)| {
                                                    let s_play = song.clone();
                                                    let thumb = (!song.art_url.is_empty())
                                                        .then(|| self.discover_thumbs.get(&song.art_url).cloned())
                                                        .flatten();
                                                    let is_busy = self.discover_song_streaming_id.as_deref()
                                                        == Some(song.id.as_str());
                                                    let sub = if song.album.is_empty() {
                                                        song.artist.clone()
                                                    } else {
                                                        format!("{} · {}", song.artist, song.album)
                                                    };
                                                    h_flex()
                                                        .id(SharedString::from(format!("cmdk-song-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_2p5()
                                                        .py_2()
                                                        .rounded(px(12.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(move |this, _, window, cx| {
                                                            this.stream_full_discover_song(s_play.clone(), window, cx);
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_3()
                                                                .child(
                                                                    div()
                                                                        .flex_none()
                                                                        .size(px(38.))
                                                                        .rounded(px(8.))
                                                                        .bg(rgb(CARD_ELEVATED))
                                                                        .overflow_hidden()
                                                                        .flex()
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .child(if let Some(im) = thumb {
                                                                            img(im).size_full().object_fit(ObjectFit::Cover).into_any_element()
                                                                        } else {
                                                                            Icon::new(Lucide::Music).with_size(px(16.)).text_color(rgb(BRAND_HOVER)).into_any_element()
                                                                        }),
                                                                )
                                                                .child(
                                                                    v_flex()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .gap_0p5()
                                                                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(PEARL)).truncate().child(song.title))
                                                                        .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                                                                ),
                                                        )
                                                        .child(
                                                            div()
                                                                .px_2()
                                                                .py_0p5()
                                                                .rounded(px(99.))
                                                                .bg(hsla(156. / 360., 0.72, 0.44, 0.16))
                                                                .text_size(px(11.))
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .text_color(rgb(ACCENT))
                                                                .child(if is_busy { "Loading…" } else { "Play" }),
                                                        )
                                                })),
                                        )
                                    })
                                    // Live Music: Artists
                                    .when(!live_music_artists.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("ARTISTS"),
                                                )
                                                .children(live_music_artists.into_iter().enumerate().map(|(i, art)| {
                                                    let name = art.name.clone();
                                                    let thumb = (!art.art_url.is_empty())
                                                        .then(|| self.discover_thumbs.get(&art.art_url).cloned())
                                                        .flatten();
                                                    h_flex()
                                                        .id(SharedString::from(format!("cmdk-art-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_2p5()
                                                        .py_2()
                                                        .rounded(px(12.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_music_artist_page(name.clone(), cx);
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_3()
                                                                .child(
                                                                    div()
                                                                        .flex_none()
                                                                        .size(px(36.))
                                                                        .rounded(px(99.))
                                                                        .bg(rgb(CARD_ELEVATED))
                                                                        .overflow_hidden()
                                                                        .flex()
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .child(if let Some(im) = thumb {
                                                                            img(im).size_full().rounded_full().object_fit(ObjectFit::Cover).into_any_element()
                                                                        } else {
                                                                            div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child(monogram(&art.name)).into_any_element()
                                                                        }),
                                                                )
                                                                .child(
                                                                    v_flex()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(PEARL)).truncate().child(art.name))
                                                                        .when(!art.genre.is_empty(), |c| {
                                                                            c.child(div().text_xs().text_color(rgb(DIM)).truncate().child(art.genre))
                                                                        }),
                                                                ),
                                                        )
                                                        .child(div().text_xs().text_color(rgb(DIM)).child("Artist"))
                                                })),
                                        )
                                    })
                                    // Movies & TV Shows (Live search or Trending)
                                    .when(!matched_cinema.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child(if searching { "MOVIES & TV SHOWS" } else { "TRENDING CINEMA" }),
                                                )
                                                .children(matched_cinema.into_iter().enumerate().map(|(i, item)| {
                                                    let imdb = item.imdb_id.clone();
                                                    let mt = item.media_type.clone();
                                                    let poster = self
                                                        .discover_thumbs
                                                        .get(&format!("poster:{}", item.imdb_id))
                                                        .cloned();
                                                    let kind_lbl = if item.media_type == "series" { "Series" } else { "Movie" };
                                                    let sub = match (item.year, item.rating.trim().is_empty()) {
                                                        (Some(y), false) => format!("{y} · ★ {}", item.rating.trim()),
                                                        (Some(y), true) => y.to_string(),
                                                        (None, false) => format!("★ {}", item.rating.trim()),
                                                        (None, true) => String::new(),
                                                    };
                                                    h_flex()
                                                        .id(SharedString::from(format!("cmdk-tr-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_2p5()
                                                        .py_2()
                                                        .rounded(px(12.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_catalog_title(imdb.clone(), mt.clone(), cx);
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_3()
                                                                .child(
                                                                    div()
                                                                        .flex_none()
                                                                        .w(px(30.))
                                                                        .h(px(44.))
                                                                        .rounded(px(6.))
                                                                        .bg(rgb(CARD_ELEVATED))
                                                                        .overflow_hidden()
                                                                        .flex()
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .child(if let Some(im) = poster {
                                                                            img(im).size_full().object_fit(ObjectFit::Cover).into_any_element()
                                                                        } else {
                                                                            Icon::new(Lucide::Clapperboard).with_size(px(14.)).text_color(rgb(BRAND_HOVER)).into_any_element()
                                                                        }),
                                                                )
                                                                .child(
                                                                    v_flex()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(PEARL)).truncate().child(item.title))
                                                                        .when(!sub.is_empty(), |c| {
                                                                            c.child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
                                                                        }),
                                                                ),
                                                        )
                                                        .child(
                                                            div()
                                                                .px_2()
                                                                .py_0p5()
                                                                .rounded(px(6.))
                                                                .bg(hsla(256. / 360., 0.85, 0.72, 0.16))
                                                                .text_size(px(11.))
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .text_color(rgb(BRAND_HOVER))
                                                                .child(kind_lbl),
                                                        )
                                                })),
                                        )
                                    })
                                    // Creators (YouTube, Rumble, Odysee, PeerTube)
                                    .when(!live_creators.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("CHANNELS & CREATORS"),
                                                )
                                                .children(live_creators.into_iter().enumerate().map(|(i, cr)| {
                                                    let cr_open = cr.clone();
                                                    let thumb = (!cr.avatar.is_empty())
                                                        .then(|| self.discover_thumbs.get(&cr.avatar).cloned())
                                                        .flatten();
                                                    let src_lbl = cr.source.clone();
                                                    h_flex()
                                                        .id(SharedString::from(format!("cmdk-cr-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_2p5()
                                                        .py_2()
                                                        .rounded(px(12.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_creator_channel(
                                                                cr_open.source.clone(),
                                                                cr_open.url.clone(),
                                                                cr_open.name.clone(),
                                                                (!cr_open.id.is_empty()).then(|| cr_open.id.clone()),
                                                                cx,
                                                            );
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_3()
                                                                .child(
                                                                    div()
                                                                        .flex_none()
                                                                        .size(px(34.))
                                                                        .rounded(px(99.))
                                                                        .bg(rgb(CARD_ELEVATED))
                                                                        .overflow_hidden()
                                                                        .flex()
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .child(if let Some(im) = thumb {
                                                                            img(im).size_full().rounded_full().object_fit(ObjectFit::Cover).into_any_element()
                                                                        } else {
                                                                            div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child(monogram(&cr.name)).into_any_element()
                                                                        }),
                                                                )
                                                                .child(
                                                                    v_flex()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(PEARL)).truncate().child(cr.name))
                                                                        .child(div().text_xs().text_color(rgb(DIM)).truncate().child(if cr.handle.is_empty() { src_lbl.clone() } else { format!("{} · {}", cr.handle, src_lbl) })),
                                                                ),
                                                        )
                                                        .child(div().text_xs().text_color(rgb(DIM)).child("Channel"))
                                                })),
                                        )
                                    })
                                    // Live Videos (YouTube, Rumble, Odysee, PeerTube)
                                    .when(!live_videos.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("VIDEOS"),
                                                )
                                                .children(live_videos.into_iter().enumerate().map(|(i, item)| {
                                                    let u = item.url.clone();
                                                    let src = item.source.clone();
                                                    let thumb = (!item.thumbnail.is_empty())
                                                        .then(|| self.discover_thumbs.get(&item.thumbnail).cloned())
                                                        .flatten();
                                                    h_flex()
                                                        .id(SharedString::from(format!("cmdk-extvid-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_2p5()
                                                        .py_2()
                                                        .rounded(px(12.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(move |this, _, window, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_external_video(u.clone(), Some(src.clone()), false, window, cx);
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_3()
                                                                .child(
                                                                    div()
                                                                        .flex_none()
                                                                        .w(px(54.))
                                                                        .h(px(32.))
                                                                        .rounded(px(6.))
                                                                        .bg(rgb(CARD_ELEVATED))
                                                                        .overflow_hidden()
                                                                        .flex()
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .child(if let Some(im) = thumb {
                                                                            img(im).size_full().object_fit(ObjectFit::Cover).into_any_element()
                                                                        } else {
                                                                            Icon::new(Lucide::Play).with_size(px(13.)).text_color(rgb(DIM)).into_any_element()
                                                                        }),
                                                                )
                                                                .child(
                                                                    v_flex()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .child(div().text_sm().font_weight(FontWeight::MEDIUM).text_color(rgb(PEARL)).truncate().child(item.title))
                                                                        .child(div().text_xs().text_color(rgb(DIM)).truncate().child(format!("{} · {}", item.creator_name, item.source))),
                                                                ),
                                                        )
                                                })),
                                        )
                                    })
                                    // Library Video Matches
                                    .when(!matched_videos.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("IN YOUR LIBRARY"),
                                                )
                                                .children(matched_videos.into_iter().enumerate().map(|(i, tile)| {
                                                    let tk = tile.key.clone();
                                                    let poster = self.video_poster_image(&tile);
                                                    h_flex()
                                                        .id(SharedString::from(format!("cmdk-vid-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_2p5()
                                                        .py_2()
                                                        .rounded(px(12.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_detail(DetailView::Title(tk.clone()), cx);
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_3()
                                                                .child(
                                                                    div()
                                                                        .flex_none()
                                                                        .w(px(30.))
                                                                        .h(px(44.))
                                                                        .rounded(px(6.))
                                                                        .bg(rgb(CARD_ELEVATED))
                                                                        .overflow_hidden()
                                                                        .flex()
                                                                        .items_center()
                                                                        .justify_center()
                                                                        .child(if let Some(im) = poster {
                                                                            img(im).size_full().object_fit(ObjectFit::Cover).into_any_element()
                                                                        } else {
                                                                            Icon::new(Lucide::Film).with_size(px(14.)).text_color(rgb(DIM)).into_any_element()
                                                                        }),
                                                                )
                                                                .child(div().flex_1().min_w_0().text_sm().font_weight(FontWeight::MEDIUM).text_color(rgb(PEARL)).truncate().child(tile.title.clone())),
                                                        )
                                                        .child(div().text_xs().text_color(rgb(DIM)).child(tile.year.clone().unwrap_or_default()))
                                                })),
                                        )
                                    })
                                    // Library Album Matches
                                    .when(!matched_albums.is_empty(), |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("LIBRARY ALBUMS"),
                                                )
                                                .children(matched_albums.into_iter().enumerate().map(|(i, alb)| {
                                                    let ak = alb.key.clone();
                                                    let cov = self.album_cover(&alb.artist, &alb.album);
                                                    h_flex()
                                                        .id(SharedString::from(format!("cmdk-alb-{i}")))
                                                        .items_center()
                                                        .justify_between()
                                                        .gap_3()
                                                        .px_2p5()
                                                        .py_2()
                                                        .rounded(px(12.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_detail(DetailView::Album(ak.clone()), cx);
                                                        }))
                                                        .child(
                                                            h_flex()
                                                                .flex_1()
                                                                .min_w_0()
                                                                .items_center()
                                                                .gap_3()
                                                                .child(album_sleeve_with_cover(alb.hue, alb.seed, &alb.monogram, cov, 36.))
                                                                .child(
                                                                    v_flex()
                                                                        .flex_1()
                                                                        .min_w_0()
                                                                        .child(div().text_sm().font_weight(FontWeight::MEDIUM).text_color(rgb(PEARL)).truncate().child(if alb.album.is_empty() { alb.title } else { alb.album }))
                                                                        .child(div().text_xs().text_color(rgb(DIM)).truncate().child(alb.artist)),
                                                                ),
                                                        )
                                                })),
                                        )
                                    })
                                    // Empty state when searching with no matches yet
                                    .when(searching && !any_results && !is_loading, |col| {
                                        col.child(
                                            div()
                                                .px_3()
                                                .py_4()
                                                .text_sm()
                                                .text_color(rgb(DIM))
                                                .child(format!("No results yet for “{trimmed}”. Press Enter to refresh across all sources.")),
                                        )
                                    })
                                    // Optional link to open full Discover Search page
                                    .when(searching, |col| {
                                        let q_go = q_for_full.clone();
                                        col.child(
                                            h_flex()
                                                .id("cmdk-open-full-search")
                                                .items_center()
                                                .justify_between()
                                                .px_3p5()
                                                .py_2p5()
                                                .rounded(px(12.))
                                                .bg(hsla(0., 0., 1., 0.04))
                                                .border_1()
                                                .border_color(hsla(0., 0., 1., 0.08))
                                                .cursor_pointer()
                                                .hover(|s| s.bg(hsla(0., 0., 1., 0.09)))
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.cmdk_open = false;
                                                    this.run_search_query(q_go.clone(), false, cx);
                                                }))
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::MEDIUM)
                                                        .text_color(rgb(PEARL))
                                                        .child(format!("Open full results & Soulseek / P2P sources for “{trimmed}”")),
                                                )
                                                .child(Icon::new(Lucide::ChevronRight).with_size(px(14.)).text_color(rgb(DIM))),
                                        )
                                    })
                                    // Quick Commands when query is empty
                                    .when(!searching, |col| {
                                        col.child(
                                            v_flex()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .px_2()
                                                        .text_size(px(11.))
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(rgb(DIM))
                                                        .child("QUICK ACTIONS"),
                                                )
                                                .child(
                                                    h_flex()
                                                        .id("cmdk-act-add")
                                                        .items_center()
                                                        .gap_2p5()
                                                        .px_3()
                                                        .py_2()
                                                        .rounded(px(10.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(|this, _, window, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_add_modal(window, cx);
                                                        }))
                                                        .child(Icon::new(Lucide::Plus).with_size(px(15.)).text_color(rgb(DIM)))
                                                        .child(div().text_sm().text_color(rgb(INK)).child("Add from a Link…")),
                                                )
                                                .child(
                                                    h_flex()
                                                        .id("cmdk-act-cast")
                                                        .items_center()
                                                        .gap_2p5()
                                                        .px_3()
                                                        .py_2()
                                                        .rounded(px(10.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(|this, _, window, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_cast_sheet(None, window, cx);
                                                        }))
                                                        .child(Icon::new(Lucide::Tv).with_size(px(15.)).text_color(rgb(DIM)))
                                                        .child(div().text_sm().text_color(rgb(INK)).child("Cast to a TV…")),
                                                )
                                                .child(
                                                    h_flex()
                                                        .id("cmdk-act-settings")
                                                        .items_center()
                                                        .gap_2p5()
                                                        .px_3()
                                                        .py_2()
                                                        .rounded(px(10.))
                                                        .cursor_pointer()
                                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.08)))
                                                        .on_click(cx.listener(|this, _, window, cx| {
                                                            this.cmdk_open = false;
                                                            this.open_settings(window, cx);
                                                        }))
                                                        .child(Icon::new(Lucide::Settings).with_size(px(15.)).text_color(rgb(DIM)))
                                                        .child(div().text_sm().text_color(rgb(INK)).child("Open Settings & Vault")),
                                                ),
                                        )
                                    }),
                            ),
                    ),
            )
    }

    /// `Add to library` dialog (Rule 11 & Rule 18) with auto-identification (`ubit`) and live `Adding` jobs list.
    pub fn render_add_modal(&self, form: &AddModalForm, cx: &mut Context<Self>) -> impl IntoElement {
        let preview = form.identified.clone();
        let identified_url = form.identified_url.clone().unwrap_or_default();
        let has_preview = preview.is_some();
        let active_jobs = self.active_job_count();
        let failed_jobs = self.failed_job_count();
        let job_rows: Vec<AnyElement> = self
            .jobs
            .iter()
            .cloned()
            .map(|job| self.render_job_row(job, "add-job", cx).into_any_element())
            .collect();
        let has_jobs = !job_rows.is_empty();

        div()
            .id("add-modal-backdrop")
            .absolute()
            .inset_0()
            .bg(hsla(0., 0., 0., 0.62))
            .flex()
            .items_center()
            .justify_center()
            .p_6()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|this, _, _, cx| this.close_add_modal(cx)))
            .child(
                v_flex()
                    .id("add-modal-card")
                    .w(px(560.))
                    .max_w_full()
                    .max_h(px(620.))
                    .rounded(px(18.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .overflow_hidden()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(|_, _, cx| cx.stop_propagation())
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .px_5()
                            .py_4()
                            .border_b_1()
                            .border_color(rgb(LINE))
                            .child(div().text_base().font_weight(FontWeight::BOLD).child("Add to library"))
                            .child(
                                Button::new("close-add-modal")
                                    .ghost()
                                    .small()
                                    .icon(IconName::Close)
                                    .tooltip("Close")
                                    .on_click(cx.listener(|this, _, _, cx| this.close_add_modal(cx))),
                            ),
                    )
                    .child(
                        div()
                            .id("add-modal-scroll")
                            .flex_1()
                            .min_h_0()
                            .overflow_y_scrollbar()
                            .child(
                                v_flex()
                                    .p_5()
                                    .gap_4()
                                    .when_some(form.error.clone(), |d, err| {
                                        d.child(div().text_sm().text_color(rgb(DANGER)).child(err))
                                    })
                                    .child(
                                        v_flex()
                                            .gap_1p5()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(rgb(DIM))
                                                    .child("SoundCloud, YouTube, Rumble, Bandcamp, direct media, peartube:// link, or 64-character key"),
                                            )
                                            .child(Input::new(&form.input).cleanable(true)),
                                    )
                                    .when(form.identifying, |d| {
                                        d.child(
                                            h_flex()
                                                .items_center()
                                                .gap_2()
                                                .p_3p5()
                                                .rounded(px(12.))
                                                .bg(rgb(BG))
                                                .border_1()
                                                .border_color(rgb(LINE))
                                                .child(div().size(px(8.)).rounded(px(99.)).bg(rgb(BRAND)))
                                                .child(div().text_sm().text_color(rgb(DIM)).child("Identifying link…")),
                                        )
                                    })
                                    .when_some(preview, |d, info| {
                                        let site = info.effective_site(&identified_url);
                                        let title = info.effective_title(&identified_url);
                                        let author = info.effective_author();
                                        let duration = info.effective_duration_secs().map(format_duration);
                                        d.child(
                                            v_flex()
                                                .gap_3()
                                                .p_4()
                                                .rounded(px(14.))
                                                .bg(rgb(BG))
                                                .border_1()
                                                .border_color(rgb(LINE))
                                                .child(
                                                    h_flex()
                                                        .items_center()
                                                        .gap_2()
                                                        .flex_wrap()
                                                        .child(
                                                            div()
                                                                .px_2()
                                                                .py_0p5()
                                                                .rounded(px(99.))
                                                                .bg(rgb(CARD_ELEVATED))
                                                                .border_1()
                                                                .border_color(rgb(LINE))
                                                                .text_xs()
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .text_color(rgb(BRAND))
                                                                .child(site),
                                                        )
                                                        .when_some(duration, |row, dur| {
                                                            row.child(div().text_xs().text_color(rgb(DIM)).child(dur))
                                                        }),
                                                )
                                                .child(
                                                    v_flex()
                                                        .gap_0p5()
                                                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(title))
                                                        .when_some(author, |col, a| {
                                                            col.child(div().text_xs().text_color(rgb(DIM)).child(a))
                                                        }),
                                                )
                                                .child(
                                                    h_flex()
                                                        .justify_between()
                                                        .items_center()
                                                        .gap_3()
                                                        .pt_1()
                                                        .child(
                                                            Checkbox::new("add-audio-only")
                                                                .checked(form.audio_only)
                                                                .label("Audio only")
                                                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                                                    this.toggle_add_audio_only(*checked, cx);
                                                                })),
                                                        )
                                                        .child(
                                                            Button::new("add-save-library")
                                                                .primary()
                                                                .small()
                                                                .disabled(form.acquiring)
                                                                .label(if form.acquiring { "Saving…" } else { "Save to library" })
                                                                .on_click(cx.listener(|this, _, _, cx| {
                                                                    this.acquire_identified_url(cx);
                                                                })),
                                                        ),
                                                ),
                                        )
                                    })
                                    .child(
                                        h_flex()
                                            .justify_between()
                                            .items_center()
                                            .child(
                                                Button::new("add-open-settings")
                                                    .ghost()
                                                    .small()
                                                    .label("Channel settings")
                                                    .on_click(cx.listener(|this, _, window, cx| {
                                                        this.close_add_modal(cx);
                                                        this.open_settings(window, cx);
                                                    })),
                                            )
                                            .child(
                                                h_flex()
                                                    .gap_2()
                                                    .child(
                                                        Button::new("add-cancel")
                                                            .ghost()
                                                            .small()
                                                            .label("Close")
                                                            .on_click(cx.listener(|this, _, _, cx| this.close_add_modal(cx))),
                                                    )
                                                    .when(!has_preview, |row| {
                                                        row.child(
                                                            Button::new("add-submit")
                                                                .primary()
                                                                .small()
                                                                .disabled(form.identifying)
                                                                .label(if form.identifying { "Identifying…" } else { "Add" })
                                                                .on_click(cx.listener(|this, _, _, cx| {
                                                                    this.submit_add_modal(cx);
                                                                })),
                                                        )
                                                    }),
                                            ),
                                    )
                                    .when(has_jobs, |d| {
                                        d.child(
                                            v_flex()
                                                .gap_2p5()
                                                .pt_3()
                                                .border_t_1()
                                                .border_color(rgb(LINE))
                                                .child(
                                                    h_flex()
                                                        .justify_between()
                                                        .items_center()
                                                        .child(
                                                            div()
                                                                .text_sm()
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .child(if active_jobs > 0 {
                                                                    format!("Downloads ({active_jobs} active)")
                                                                } else if failed_jobs > 0 {
                                                                    format!("Downloads ({failed_jobs} failed)")
                                                                } else {
                                                                    "Downloads".to_string()
                                                                }),
                                                        )
                                                        .child(
                                                            Button::new("add-jobs-refresh")
                                                                .ghost()
                                                                .small()
                                                                .label("Refresh")
                                                                .on_click(cx.listener(|this, _, _, cx| {
                                                                    this.refresh_jobs(cx);
                                                                })),
                                                        ),
                                                )
                                                .children(job_rows),
                                        )
                                    }),
                            ),
                    ),
            )
    }

    pub(crate) fn render_job_row(&self, job: AcquireJob, id_prefix: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let active = job.is_active();
        let failed = job.is_failed();
        let done = job.is_done();
        let pct = job.progress_fraction();
        let status_text = job.status_label();
        let job_id = job.job_id.clone();

        let mut meta_parts: Vec<String> = Vec::new();
        if !job.plugin.is_empty() && job.plugin != "http-acquire" {
            meta_parts.push(job.plugin.clone());
        }
        if let Some(peer) = &job.peer {
            meta_parts.push(peer.clone());
        }
        if job.bytes > 0 {
            if let Some(total) = job.total.filter(|&t| t > 0) {
                let pct_num = ((job.bytes as f64 / total as f64) * 100.0).clamp(0.0, 100.0).round() as u32;
                meta_parts.push(format!(
                    "{} / {} ({pct_num}%)",
                    format_bytes(job.bytes),
                    format_bytes(total)
                ));
            } else {
                meta_parts.push(format_bytes(job.bytes));
            }
        } else if let Some(total) = job.total.filter(|&t| t > 0) {
            meta_parts.push(format_bytes(total));
        }
        if let Some(speed) = job.speed.filter(|&s| s > 0 && active) {
            meta_parts.push(format!("{}/s", format_bytes(speed)));
        }
        let meta_line = meta_parts.join(" · ");
        let current_file = job.file.clone().filter(|f| !f.trim().is_empty());

        let status_color = if failed {
            rgb(DANGER)
        } else if done {
            rgb(ACCENT)
        } else if active {
            rgb(BRAND)
        } else {
            rgb(DIM)
        };
        let border_color = if failed { rgb(DANGER) } else { rgb(LINE) };

        v_flex()
            .id(SharedString::from(format!("{id_prefix}-{}", job.job_id)))
            .gap_1p5()
            .p_3()
            .rounded(px(12.))
            .bg(rgb(BG))
            .border_1()
            .border_color(border_color)
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .truncate()
                                    .child(if job.title.is_empty() { "Untitled".to_string() } else { job.title.clone() }),
                            )
                            .child(
                                h_flex()
                                    .gap_2()
                                    .items_center()
                                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(status_color).child(status_text))
                                    .when(!meta_line.is_empty(), |row| {
                                        row.child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta_line))
                                    }),
                            )
                            .when_some(current_file, |col, file| {
                                col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(file))
                            }),
                    )
                    .child(
                        h_flex()
                            .gap_1()
                            .items_center()
                            .when(failed && (job.retryable || job.plugin == "soulseek"), |row| {
                                let retry_id = job.job_id.clone();
                                row.child(
                                    Button::new(SharedString::from(format!("{id_prefix}-retry-{}", job.job_id)))
                                        .ghost()
                                        .small()
                                        .label("Retry")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.retry_job(retry_id.clone(), cx);
                                        })),
                                )
                            })
                            .child(
                                Button::new(SharedString::from(format!("{id_prefix}-cancel-{}", job.job_id)))
                                    .ghost()
                                    .small()
                                    .label(if active { "Cancel" } else { "Dismiss" })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.cancel_or_dismiss_job(job_id.clone(), cx);
                                    })),
                            ),
                    ),
            )
            .when_some(pct.filter(|_| active), |card, frac| {
                card.child(
                    div()
                        .w_full()
                        .h(px(4.))
                        .rounded(px(99.))
                        .bg(rgb(LINE))
                        .overflow_hidden()
                        .child(
                            div()
                                .h_full()
                                .w(relative(frac))
                                .rounded(px(99.))
                                .bg(rgb(BRAND)),
                        ),
                )
            })
            .when_some(job.error.clone(), |card, err| {
                card.child(div().text_xs().text_color(rgb(DANGER)).child(err))
            })
            .when_some(job.note.clone().filter(|_| job.error.is_none()), |card, note| {
                card.child(div().text_xs().text_color(rgb(DIM)).child(note))
            })
    }

    fn render_under_the_hood(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let status = self.status.as_ref();
        let peers = status.map_or(0, total_peers);
        let cached = status.map_or(0, |s| s.cached_bytes);
        let stored = status.map_or(0, |s| s.blob_bytes);
        let channel = status.map(|s| s.channel.clone()).unwrap_or_default();
        let discovered = status.map(|s| s.discovered_sources.clone()).unwrap_or_default();
        let p2p = p2p_summary(status);
        let lan = status.and_then(|s| s.lan.clone());
        let api_url = status.and_then(|s| s.api_url.clone());

        let mood = if peers > 0 {
            format!("Connected to {peers} peer{}.", if peers == 1 { "" } else { "s" })
        } else {
            "Searching for peers…".to_string()
        };

        div()
            .border_b_1()
            .border_color(rgb(LINE))
            .bg(rgb(CARD))
            .child(
                column()
                    .py_4()
                    .gap_4()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(div().text_sm().font_weight(FontWeight::BOLD).child("Under the Hood"))
                                    .child(div().text_xs().text_color(rgb(DIM)).child(mood)),
                            )
                            .child(
                                h_flex()
                                    .gap_2()
                                    .when(cached > 0, |this| {
                                        this.child(
                                            Button::new("hood-clear-cache")
                                                .ghost()
                                                .small()
                                                .label(format!("Free up {}", format_bytes(cached)))
                                                .on_click(cx.listener(|this, _, _, cx| this.clear_cache(None, cx))),
                                        )
                                    })
                                    .child(
                                        Button::new("hood-close")
                                            .ghost()
                                            .small()
                                            .icon(IconName::Close)
                                            .tooltip("Close")
                                            .on_click(cx.listener(|this, _, _, cx| {
                                                this.hood_open = false;
                                                cx.notify();
                                            })),
                                    ),
                            ),
                    )
                    .when(!self.settings.sources.is_empty() || !discovered.is_empty(), |this| {
                        this.child(
                            v_flex()
                                .gap_2()
                                .when(!self.settings.sources.is_empty(), |this| {
                                    let total_src = self.settings.sources.len();
                                    let active: Vec<_> = self
                                        .settings
                                        .sources
                                        .iter()
                                        .take(48)
                                        .map(|s| {
                                            let label_txt = if s.alias.is_empty() {
                                                let short: String = s.key.chars().take(8).collect();
                                                format!("{short}…")
                                            } else {
                                                s.alias.clone()
                                            };
                                            let rm_key = s.key.clone();
                                            Button::new(SharedString::from(format!("hood-rm-{}", s.key)))
                                                .ghost()
                                                .small()
                                                .label(format!("{label_txt} ×"))
                                                .tooltip("Unfollow channel")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.remove_subscribed_source(rm_key.clone(), cx)
                                                }))
                                        })
                                        .collect();
                                    let mut row = v_flex().gap_1().child(h_flex().gap_1p5().flex_wrap().children(active));
                                    if total_src > 48 {
                                        row = row.child(
                                            div()
                                                .text_xs()
                                                .text_color(rgb(DIM))
                                                .child(format!("Showing 48 of {total_src} followed channels")),
                                        );
                                    }
                                    this.child(row)
                                })
                                .when(!discovered.is_empty(), |this| {
                                    let disc_btns: Vec<_> = discovered
                                        .into_iter()
                                        .map(|d| {
                                            let lbl = format!("+ Follow {}", d.title);
                                            let id = SharedString::from(format!("hood-disc-{}", d.key));
                                            Button::new(id)
                                                .small()
                                                .label(lbl)
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.subscribe_discovered(d.clone(), cx)
                                                }))
                                        })
                                        .collect();
                                    this.child(h_flex().gap_2().flex_wrap().children(disc_btns))
                                }),
                        )
                    })
                    .when(!channel.is_empty(), |this| {
                        let ch_uri = format!("peartube://channel/{channel}");
                        let copy_uri = ch_uri.clone();
                        let writer_key = status.map(|s| s.writer.clone()).unwrap_or_default();
                        let ident = self.identity.as_ref();
                        let access_uri = ident.map(|i| i.access_uri.clone()).unwrap_or_default();
                        let epoch = ident.map_or(1, |i| i.epoch);
                        let writers = ident.map(|i| i.writers.clone()).unwrap_or_default();
                        this.child(
                            v_flex()
                                .gap_3()
                                .p_3p5()
                                .rounded(px(14.))
                                .bg(rgb(BG))
                                .border_1()
                                .border_color(rgb(LINE))
                                .child(
                                    h_flex()
                                        .gap_4()
                                        .items_center()
                                        .child(qr_card(&ch_uri, 88.))
                                        .child(
                                            v_flex()
                                                .flex_1()
                                                .gap_1()
                                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child("Share your channel"))
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(rgb(DIM))
                                                        .child("Read-only public feed; only your linked devices can publish or delete."),
                                                )
                                                .child(
                                                    h_flex()
                                                        .mt_1()
                                                        .gap_2()
                                                        .flex_wrap()
                                                        .child(
                                                            Button::new("hood-copy-channel")
                                                                .small()
                                                                .icon(Icon::new(Lucide::Share2))
                                                                .label("Copy channel link")
                                                                .on_click(cx.listener(move |_, _, _, cx| {
                                                                    cx.write_to_clipboard(ClipboardItem::new_string(copy_uri.clone()));
                                                                })),
                                                        )
                                                        .when(!writer_key.is_empty(), |row| {
                                                            let wk = writer_key.clone();
                                                            row.child(
                                                                Button::new("hood-copy-writer")
                                                                    .ghost()
                                                                    .small()
                                                                    .label("Copy device key")
                                                                    .on_click(cx.listener(move |_, _, _, cx| {
                                                                        cx.write_to_clipboard(ClipboardItem::new_string(wk.clone()));
                                                                    })),
                                                            )
                                                        }),
                                                ),
                                        ),
                                )
                                .when(!access_uri.is_empty(), |card| {
                                    let pass = access_uri.clone();
                                    card.child(
                                        h_flex()
                                            .justify_between()
                                            .items_center()
                                            .gap_2()
                                            .pt_2()
                                            .border_t_1()
                                            .border_color(rgb(LINE))
                                            .child(div().text_xs().text_color(rgb(DIM)).child(format!("Subscriber pass · Epoch {epoch}")))
                                            .child(
                                                h_flex()
                                                    .gap_2()
                                                    .child(
                                                        Button::new("hood-copy-pass")
                                                            .ghost()
                                                            .small()
                                                            .label("Copy pass")
                                                            .on_click(cx.listener(move |_, _, _, cx| {
                                                                cx.write_to_clipboard(ClipboardItem::new_string(pass.clone()));
                                                            })),
                                                    )
                                                    .child(
                                                        Button::new("hood-rotate-pass")
                                                            .ghost()
                                                            .small()
                                                            .label("Rotate pass")
                                                            .on_click(cx.listener(|this, _, _, cx| this.rotate_subscriber_pass(cx))),
                                                    ),
                                            ),
                                    )
                                })
                                .when(writers.len() > 1, |card| {
                                    let ch_hex = channel.clone();
                                    let chips: Vec<_> = writers
                                        .into_iter()
                                        .map(|w| {
                                            let name = if !w.alias.is_empty() {
                                                w.alias
                                            } else {
                                                let short: String = w.key.chars().take(8).collect();
                                                format!("{short}…")
                                            };
                                            let tag = if w.self_device {
                                                format!("{name} (this Mac)")
                                            } else {
                                                format!("{name} · {}", w.role)
                                            };
                                            let can_rm = w.key != ch_hex;
                                            let wk = w.key.clone();
                                            let btn = Button::new(SharedString::from(format!("hood-writer-{}", w.key)))
                                                .ghost()
                                                .small();
                                            if can_rm {
                                                btn.label(format!("{tag} ×"))
                                                    .on_click(cx.listener(move |this, _, _, cx| this.revoke_linked_writer(wk.clone(), cx)))
                                            } else {
                                                btn.label(tag)
                                            }
                                        })
                                        .collect();
                                    card.child(h_flex().gap_1p5().flex_wrap().children(chips))
                                }),
                        )
                    })
                    .child(
                        v_flex()
                            .gap_2()
                            .child(
                                h_flex().child(
                                    Button::new("hood-engine-toggle")
                                        .ghost()
                                        .small()
                                        .icon(Icon::new(if self.hood_engine_open {
                                            Lucide::ChevronDown
                                        } else {
                                            Lucide::ChevronRight
                                        }))
                                        .label("Engine room")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.hood_engine_open = !this.hood_engine_open;
                                            cx.notify();
                                        })),
                                ),
                            )
                            .when(self.hood_engine_open, |this| {
                                this.child(
                                    v_flex()
                                        .p_3()
                                        .gap_1()
                                        .rounded(px(12.))
                                        .bg(rgb(BG))
                                        .border_1()
                                        .border_color(rgb(LINE))
                                        .text_xs()
                                        .text_color(rgb(DIM))
                                        .child(format!("Stored {} · Cached {}", format_bytes(stored), format_bytes(cached)))
                                        .child({
                                            let limit = status.map_or(0, |s| s.cache_max_bytes);
                                            if limit > 0 {
                                                format!("Playback cache limit {}", format_bytes(limit))
                                            } else {
                                                "Playback cache unlimited".to_string()
                                            }
                                        })
                                        .when_some(lan, |t, l| t.child(format!("LAN {l}")))
                                        .when_some(api_url, |t, a| {
                                            let label = if a == "http://peartube.ipc" {
                                                "Local IPC (HRPC)".to_string()
                                            } else {
                                                format!("Local daemon {a}")
                                            };
                                            t.child(label)
                                        })
                                        .when_some(p2p, |t, p| t.child(div().text_color(rgb(BRAND)).child(p))),
                                )
                            }),
                    ),
            )
    }
}

/// Top-bar pill summary for active or failed acquisition jobs.
/// Returns `(label, is_error)` when any job is active or failed.
pub(crate) fn top_bar_jobs_pill(jobs: &[AcquireJob]) -> Option<(String, bool)> {
    let active: Vec<&AcquireJob> = jobs.iter().filter(|j| j.is_active()).collect();
    if let Some(first) = active.first() {
        let text = if active.len() == 1 {
            if let Some(frac) = first.progress_fraction().filter(|_| first.bytes > 0) {
                format!("Adding · {}%", (frac * 100.0).round() as u32)
            } else if first.status == "queued" {
                if first.phase.as_deref() == Some("retrying") {
                    "Retrying…".into()
                } else {
                    match first.queue_place {
                        Some(q) if q > 0 => format!("Queued (#{q})"),
                        _ => "Adding…".into(),
                    }
                }
            } else {
                "Adding…".into()
            }
        } else {
            format!("Adding ({})…", active.len())
        };
        return Some((text, false));
    }
    let failed = jobs.iter().filter(|j| j.is_failed()).count();
    if failed > 0 {
        return Some((format!("{failed} failed"), true));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::top_bar_jobs_pill;
    use crate::api::AcquireJob;

    fn job(id: &str, status: &str) -> AcquireJob {
        AcquireJob {
            job_id: id.into(),
            status: status.into(),
            ..Default::default()
        }
    }

    #[test]
    fn top_bar_pill_shows_active_progress_and_failed_count() {
        assert_eq!(top_bar_jobs_pill(&[]), None);
        assert_eq!(top_bar_jobs_pill(&[job("1", "done")]), None);

        let mut active = job("2", "transferring");
        active.bytes = 500;
        active.total = Some(2000);
        assert_eq!(
            top_bar_jobs_pill(&[active]),
            Some(("Adding · 25%".into(), false))
        );

        let mut queued = job("3", "queued");
        queued.queue_place = Some(12);
        assert_eq!(
            top_bar_jobs_pill(&[queued]),
            Some(("Queued (#12)".into(), false))
        );

        let mut retrying = job("3b", "queued");
        retrying.phase = Some("retrying".into());
        assert_eq!(retrying.status_label(), "Retrying…");
        assert_eq!(
            top_bar_jobs_pill(&[retrying]),
            Some(("Retrying…".into(), false))
        );

        let failed_only = vec![job("4", "failed"), job("5", "failed")];
        assert_eq!(
            top_bar_jobs_pill(&failed_only),
            Some(("2 failed".into(), true))
        );
    }
}
