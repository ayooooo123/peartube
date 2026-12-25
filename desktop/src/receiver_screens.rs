//! 10-foot D-pad screens for `PearTubeReceiver`: Top Home Bar, Home, Library,
//! Discover, Title Detail, Unified Search, and Music Bar.

#![forbid(unsafe_code)]

use std::sync::Arc;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::Input;
use gpui_kit::component::scroll::ScrollableElement as _;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::catalog::{AlbumTile, VideoKind, VideoTile, sleeve_hash};
use peartube::external_api::{
    CatalogBrowseItem, CatalogEpisode, ExternalSearchRequest, PlayTargetMeta,
};
use peartube::playback::clock;
use peartube::video_queue::{VideoQueueItem, build_catalog_series_queue};
use peartube::worker::{Entry, GlobalHit};

use crate::TvReceiverApp;
use crate::receiver_state::{
    DpadNavState, LibraryFilter, PlaybackOrigin, TvFocusZone, TvLink, TvOverlay, TvTab,
    TvTitleDetailState, TvTrackItem, can_save_candidate, canonical_media_id, entry_target_meta,
    first_episode_for_season, format_bytes, matches_query_words, seasons_for_episodes,
};
use crate::theme::{
    ACCENT, BRAND, BRAND_HOVER, CARD, CARD_ELEVATED, DANGER, DIM, GLASS_BG, INK,
    PEARL, RING, WARN, art_edge, divider,
};

pub const DISCOVER_LISTS: &[(&str, &str)] = &[
    ("top", "Top"),
    ("popular", "Popular"),
    ("Action", "Action"),
    ("Sci-Fi", "Sci-Fi"),
    ("Comedy", "Comedy"),
    ("Drama", "Drama"),
];

pub fn focus_ring(focused: bool) -> Hsla {
    if focused {
        rgb(RING).into()
    } else {
        transparent_black()
    }
}

pub fn badge_pill(text: impl Into<SharedString>, color: u32, bg: Hsla) -> Div {
    div()
        .px_2()
        .py_0p5()
        .rounded(px(6.))
        .bg(bg)
        .text_xs()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(color))
        .child(text.into())
}

pub fn tv_poster_art(title: &str, badge: Option<&str>, poster: Option<Arc<RenderImage>>, w: f32, h: f32) -> Div {
    if let Some(image) = poster {
        return div()
            .relative()
            .flex_none()
            .w(px(w))
            .h(px(h))
            .rounded(px(14.))
            .overflow_hidden()
            .bg(rgb(CARD_ELEVATED))
            .border_1()
            .border_color(art_edge())
            .child(img(image).size_full().object_fit(ObjectFit::Cover));
    }
    let hue = (sleeve_hash(title) % 360) as f32 / 360.0;
    let h2 = ((sleeve_hash(title) + 52) % 360) as f32 / 360.0;
    let bg = linear_gradient(
        160.,
        linear_color_stop(hsla(hue, 0.56, 0.32, 1.0), 0.0),
        linear_color_stop(hsla(h2, 0.62, 0.11, 1.0), 1.0),
    );
    v_flex()
        .flex_none()
        .w(px(w))
        .h(px(h))
        .rounded(px(14.))
        .overflow_hidden()
        .bg(bg)
        .border_1()
        .border_color(art_edge())
        .justify_between()
        .p_3()
        .child(
            div()
                .text_xs()
                .font_weight(FontWeight::BOLD)
                .text_color(hsla(0., 0., 1., 0.85))
                .child(badge.unwrap_or("VIDEO").to_uppercase()),
        )
        .child(
            div()
                .text_sm()
                .font_weight(FontWeight::BOLD)
                .text_color(rgb(0xffffff))
                .child(title.to_string()),
        )
}

pub fn tv_album_sleeve(album: &AlbumTile, size_px: f32) -> Div {
    let h1 = (album.hue % 360) as f32 / 360.0;
    let h2 = ((album.hue + 40) % 360) as f32 / 360.0;
    let bg = linear_gradient(
        145.,
        linear_color_stop(hsla(h1, 0.60, 0.40, 1.0), 0.0),
        linear_color_stop(hsla(h2, 0.64, 0.18, 1.0), 1.0),
    );
    div()
        .flex_none()
        .size(px(size_px))
        .rounded(px(12.))
        .bg(bg)
        .border_1()
        .border_color(art_edge())
        .flex()
        .items_center()
        .justify_center()
        .child(
            div()
                .text_2xl()
                .font_weight(FontWeight::BOLD)
                .text_color(hsla(0., 0., 1., 0.92))
                .child(album.monogram.clone()),
        )
}

impl TvReceiverApp {
    pub fn render_top_bar(&self, cx: &mut Context<Self>) -> Div {
        let top_focused = self.nav.zone == TvFocusZone::TopBar && self.overlay.is_none();
        let cast_active = self.playback_origin == PlaybackOrigin::Cast && self.player.is_some();
        let cast_label = if cast_active {
            let title = self
                .cast_entry
                .as_ref()
                .map(|e| e.title.as_str())
                .unwrap_or("Casting");
            format!("Cast Active · {title}")
        } else {
            let name = self
                .info
                .as_ref()
                .map(|i| i.name.as_str())
                .unwrap_or(&self.receiver_name);
            format!("Cast Ready · {name}")
        };
        let cast_focused = top_focused && self.nav.top_idx == DpadNavState::CAST_PILL_IDX;

        h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap_3()
            .px_6()
            .py_3p5()
            .bg(rgb(CARD))
            .border_b_1()
            .border_color(divider())
            .child(
                h_flex()
                    .items_center()
                    .gap_2()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .mr_3()
                            .child(Icon::new(Lucide::Tv).text_color(rgb(BRAND)))
                            .child(div().text_lg().font_weight(FontWeight::BOLD).child("PearTube TV")),
                    )
                    .children(TvTab::ALL.iter().enumerate().map(|(i, tab)| {
                        let active = self.tab == *tab && self.title_detail.is_none();
                        let focused = top_focused && self.nav.top_idx == i;
                        let t = *tab;
                        let btn = Button::new(SharedString::from(format!("tv-tab-{i}")))
                            .small()
                            .label(tab.label());
                        let btn = if active { btn.primary() } else { btn.ghost() };
                        div()
                            .rounded(px(10.))
                            .border_2()
                            .border_color(if focused { rgb(RING) } else { transparent_black().into() })
                            .child(btn.on_click(cx.listener(move |this, _, _, cx| {
                                this.select_tab(t, cx);
                            })))
                    })),
            )
            .child(
                div()
                    .id("tv-cast-pill")
                    .cursor_pointer()
                    .px_3p5()
                    .py_1p5()
                    .rounded(px(99.))
                    .bg(if cast_active {
                        hsla(142. / 360., 0.7, 0.4, 0.22)
                    } else {
                        hsla(256. / 360., 0.7, 0.6, 0.16)
                    })
                    .border_2()
                    .border_color(if cast_focused {
                        rgb(RING).into()
                    } else if cast_active {
                        rgb(ACCENT).into()
                    } else {
                        transparent_black()
                    })
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.open_overlay(TvOverlay::CastQr, cx);
                    }))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(Icon::new(Lucide::Cast).text_color(rgb(if cast_active { ACCENT } else { BRAND_HOVER })))
                            .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(INK)).child(cast_label)),
                    ),
            )
    }

    pub fn render_browse_body(&self, cx: &mut Context<Self>) -> Div {
        let content = if let Some(detail) = &self.title_detail {
            self.render_title_detail(detail, cx).into_any_element()
        } else {
            match self.tab {
                TvTab::Home => self.render_home_tab(cx).into_any_element(),
                TvTab::Library => self.render_library_tab(cx).into_any_element(),
                TvTab::Discover => self.render_discover_tab(cx).into_any_element(),
                TvTab::Search => self.render_search_tab(cx).into_any_element(),
                TvTab::Providers => self.render_providers_tab(cx).into_any_element(),
                TvTab::Account => self.render_account_tab(cx).into_any_element(),
            }
        };

        v_flex()
            .flex_1()
            .min_h_0()
            .w_full()
            .child(
                v_flex()
                    .id("tv-browse-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scrollbar()
                    .p_6()
                    .gap_6()
                    .child(content),
            )
            .when_some(self.music.current().cloned(), |col, track| {
                col.child(self.render_music_bar(&track, cx))
            })
    }

    fn render_music_bar(&self, track: &crate::receiver_state::TvTrackItem, cx: &mut Context<Self>) -> Div {
        let playing = self.music.state.playing;
        let time_txt = match self.music.state.duration {
            Some(dur) => format!("{} / {}", clock(self.music.state.position), clock(dur)),
            None => clock(self.music.state.position),
        };
        h_flex()
            .w_full()
            .items_center()
            .justify_between()
            .gap_4()
            .px_6()
            .py_2p5()
            .bg(GLASS_BG)
            .border_t_1()
            .border_color(divider())
            .child(
                h_flex()
                    .items_center()
                    .gap_3()
                    .min_w_0()
                    .child(Icon::new(Lucide::Music).text_color(rgb(BRAND_HOVER)))
                    .child(
                        v_flex()
                            .min_w_0()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(track.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(format!("{} · {}", track.artist, track.album))),
                    ),
            )
            .child(
                h_flex()
                    .items_center()
                    .gap_2()
                    .child(div().text_xs().text_color(rgb(DIM)).child(time_txt))
                    .child(Button::new("tv-music-prev").ghost().small().icon(Icon::new(Lucide::SkipBack)).on_click(cx.listener(|this, _, _, cx| this.music_step(-1, cx))))
                    .child(
                        Button::new("tv-music-toggle")
                            .primary()
                            .small()
                            .icon(Icon::new(if playing { Lucide::Pause } else { Lucide::Play }))
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.music.toggle_play();
                                cx.notify();
                            })),
                    )
                    .child(Button::new("tv-music-next").ghost().small().icon(Icon::new(Lucide::SkipForward)).on_click(cx.listener(|this, _, _, cx| this.music_step(1, cx))))
                    .child(Button::new("tv-music-stop").ghost().small().icon(Icon::new(Lucide::X)).on_click(cx.listener(|this, _, _, cx| {
                        this.music.stop();
                        cx.notify();
                    }))),
            )
    }

    fn render_home_tab(&self, cx: &mut Context<Self>) -> Div {
        let sub_focused = self.nav.zone == TvFocusZone::SubBar && self.overlay.is_none();
        let content_focused = self.nav.zone == TvFocusZone::Content && self.overlay.is_none();
        let home_items = self.home_content_items();
        let resume_items = self.continue_watching_items();

        v_flex()
            .gap_6()
            .child(self.render_home_hero(sub_focused, cx))
            .when(!resume_items.is_empty(), |col| {
                col.child(self.render_continue_watching(&resume_items, cx))
            })
            .when(!home_items.is_empty(), |col| {
                col.child(
                    v_flex()
                        .gap_3()
                        .child(div().text_lg().font_weight(FontWeight::BOLD).child("Recommended & Library"))
                        .child(
                            h_flex()
                                .gap_4()
                                .flex_wrap()
                                .children(home_items.iter().enumerate().map(|(i, item)| {
                                    let focused = content_focused && self.nav.content_idx == i;
                                    self.render_home_item_card(i, item, focused, cx)
                                })),
                        ),
                )
            })
            .when(home_items.is_empty(), |col| {
                col.child(
                    v_flex()
                        .p_6()
                        .gap_3()
                        .rounded(px(16.))
                        .bg(rgb(CARD_ELEVATED))
                        .child(div().text_lg().font_weight(FontWeight::BOLD).child(self.link.notice().map_or("Your TV is ready", |(headline, _)| headline)))
                        .child(div().text_sm().text_color(rgb(DIM)).child(self.account_notice().map_or(
                            "Cast from any phone or Mac, browse Discover, or link your PearTube account under Account.",
                            |(_, detail)| detail,
                        )))
                        .child(
                            h_flex()
                                .gap_3()
                                .child(Button::new("home-go-discover").primary().label("Browse Discover").on_click(cx.listener(|this, _, _, cx| this.select_tab(TvTab::Discover, cx))))
                                .child(Button::new("home-go-account").ghost().label(self.account_button()).on_click(cx.listener(|this, _, _, cx| this.select_tab(TvTab::Account, cx)))),
                        ),
                )
            })
    }

    /// An unreadable account must not be replaced, so the button does not offer to link.
    fn account_button(&self) -> &'static str {
        if matches!(self.link, TvLink::Unlinked | TvLink::Lost) { "Link Account" } else { "Account" }
    }

    fn render_home_hero(&self, sub_focused: bool, cx: &mut Context<Self>) -> Div {
        let linked = self.link == TvLink::Linked;
        let all_videos = self.all_catalog_videos();
        let headline = if let Some((headline, _)) = self.link.notice() {
            headline.to_string()
        } else if let Some(first) = self.discover_items.first() {
            format!("Featured · {}", first.title)
        } else if let Some(first_vid) = all_videos.first() {
            format!("In Your Library · {}", first_vid.title)
        } else {
            "PearTube 10-Foot Cinema & Cast Receiver".to_string()
        };
        let subline = format!(
            "{} videos · {} albums · Cast {}",
            all_videos.len(),
            self.catalog.albums.len(),
            if self.info.is_some() { "ready" } else { "starting" }
        );

        h_flex()
            .w_full()
            .p_6()
            .gap_6()
            .items_center()
            .justify_between()
            .rounded(px(20.))
            .bg(rgb(CARD_ELEVATED))
            .child(
                v_flex()
                    .flex_1()
                    .gap_2()
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(BRAND_HOVER)).child(if linked { "PEARTUBE TV" } else { "CAST RECEIVER + MEDIASTORM" }))
                    .child(div().text_2xl().font_weight(FontWeight::BOLD).child(headline))
                    .child(div().text_sm().text_color(rgb(DIM)).child(subline)),
            )
            .child(
                h_flex()
                    .gap_2p5()
                    .child(
                        div()
                            .rounded(px(10.))
                            .border_2()
                            .border_color(if sub_focused && self.nav.sub_idx == 0 { rgb(RING) } else { transparent_black().into() })
                            .child(Button::new("hero-play-btn").primary().label("Discover").on_click(cx.listener(|this, _, _, cx| {
                                this.select_tab(TvTab::Discover, cx);
                            }))),
                    )
                    .child(
                        div()
                            .rounded(px(10.))
                            .border_2()
                            .border_color(if sub_focused && self.nav.sub_idx == 1 { rgb(RING) } else { transparent_black().into() })
                            .child(Button::new("hero-cast-btn").ghost().label("Cast QR").on_click(cx.listener(|this, _, _, cx| {
                                this.open_overlay(TvOverlay::CastQr, cx);
                            }))),
                    )
                    .child(
                        div()
                            .rounded(px(10.))
                            .border_2()
                            .border_color(if sub_focused && self.nav.sub_idx == 2 { rgb(RING) } else { transparent_black().into() })
                            .child(Button::new("hero-acct-btn").ghost().label(self.account_button()).on_click(cx.listener(|this, _, _, cx| {
                                this.select_tab(TvTab::Account, cx);
                            }))),
                    ),
            )
    }

    fn render_home_item_card(
        &self,
        idx: usize,
        item: &HomeCardItem,
        focused: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        match item {
            HomeCardItem::Video(tile) => self.render_video_tile_card(idx, tile, focused, cx),
            HomeCardItem::Album(album) => self.render_album_tile_card(idx, album, focused, cx),
            HomeCardItem::Catalog(cat) => self.render_discover_card(idx, cat, focused, cx),
        }
    }

    fn render_library_tab(&self, cx: &mut Context<Self>) -> Div {
        let sub_focused = self.nav.zone == TvFocusZone::SubBar && self.overlay.is_none();
        let content_focused = self.nav.zone == TvFocusZone::Content && self.overlay.is_none();
        let videos = self.filtered_library_videos();
        let show_music = matches!(self.lib_filter, LibraryFilter::All | LibraryFilter::Music);

        v_flex()
            .gap_5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        h_flex()
                            .gap_2()
                            .children(LibraryFilter::ALL.iter().enumerate().map(|(i, f)| {
                                let selected = self.lib_filter == *f;
                                let focused = sub_focused && self.nav.sub_idx == i;
                                let filter = *f;
                                let btn = Button::new(SharedString::from(format!("lib-f-{i}"))).small().label(f.label());
                                let btn = if selected { btn.primary() } else { btn.ghost() };
                                div()
                                    .rounded(px(10.))
                                    .border_2()
                                    .border_color(if focused { rgb(RING) } else { transparent_black().into() })
                                    .child(btn.on_click(cx.listener(move |this, _, _, cx| {
                                        this.lib_filter = filter;
                                        this.nav.content_idx = 0;
                                        cx.notify();
                                    })))
                            })),
                    )
                    .child(
                        Button::new("lib-refresh")
                            .ghost()
                            .small()
                            .label("Refresh")
                            .on_click(cx.listener(|this, _, _, cx| this.refresh_library(cx))),
                    ),
            )
            .when(!videos.is_empty(), |col| {
                col.child(
                    v_flex()
                        .gap_3()
                        .child(div().text_base().font_weight(FontWeight::BOLD).child("Video Library"))
                        .child(
                            h_flex()
                                .gap_4()
                                .flex_wrap()
                                .children(videos.iter().enumerate().map(|(i, tile)| {
                                    self.render_video_tile_card(i, tile, content_focused && self.nav.content_idx == i, cx)
                                })),
                        ),
                )
            })
            .when(show_music && !self.catalog.albums.is_empty(), |col| {
                let offset = videos.len();
                col.child(
                    v_flex()
                        .gap_3()
                        .child(div().text_base().font_weight(FontWeight::BOLD).child("Music Albums"))
                        .child(
                            h_flex()
                                .gap_4()
                                .flex_wrap()
                                .children(self.catalog.albums.iter().enumerate().map(|(i, alb)| {
                                    self.render_album_tile_card(offset + i, alb, content_focused && self.nav.content_idx == offset + i, cx)
                                })),
                        ),
                )
            })
            .when(self.lib_filter == LibraryFilter::Music && !self.catalog.tracks.is_empty(), |col| {
                let all_tracks: Vec<TvTrackItem> = self.catalog.tracks.iter().map(TvTrackItem::from_track_row).collect();
                col.child(
                    v_flex()
                        .gap_2()
                        .child(div().text_base().font_weight(FontWeight::BOLD).child("Tracks"))
                        .children(self.catalog.tracks.iter().take(40).enumerate().map(|(i, row)| {
                            let q = all_tracks.clone();
                            h_flex()
                                .justify_between()
                                .items_center()
                                .p_2p5()
                                .rounded(px(10.))
                                .bg(rgb(CARD_ELEVATED))
                                .child(
                                    v_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .child(div().text_sm().font_weight(FontWeight::MEDIUM).truncate().child(row.track_name.clone()))
                                        .child(div().text_xs().text_color(rgb(DIM)).truncate().child(format!("{} · {}", row.artist, row.album_title))),
                                )
                                .child(Button::new(SharedString::from(format!("lib-trk-{i}"))).ghost().small().label("Play").on_click(cx.listener(move |this, _, _, cx| {
                                    this.start_music_queue(q.clone(), i, cx);
                                })))
                        })),
                )
            })
            .when(videos.is_empty() && (!show_music || self.catalog.albums.is_empty()), |col| {
                col.child(
                    v_flex()
                        .p_6()
                        .gap_2()
                        .rounded(px(16.))
                        .bg(rgb(CARD_ELEVATED))
                        .child(div().text_base().font_weight(FontWeight::SEMIBOLD).child("No items in this filter"))
                        .child(div().text_sm().text_color(rgb(DIM)).child("Follow channels, link your PearTube account, or save streams from Discover.")),
                )
            })
    }

    fn render_video_tile_card(&self, idx: usize, tile: &VideoTile, focused: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let badge = match tile.kind {
            VideoKind::Series => Some("SERIES"),
            VideoKind::Movie => Some("MOVIE"),
            VideoKind::Clip => Some("CLIP"),
        };
        let poster = tile.imdb.as_deref().and_then(|tt| self.catalog_poster(tt, ""));
        let sub = tile.subtitle_line(format_bytes);
        let state = tile.state_label();
        let tile_clone = tile.clone();

        v_flex()
            .id(SharedString::from(format!("tv-vid-{idx}")))
            .cursor_pointer()
            .w(px(184.))
            .p_2p5()
            .gap_2()
            .rounded(px(16.))
            .bg(rgb(CARD_ELEVATED))
            .border_2()
            .border_color(focus_ring(focused))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.open_video_tile(&tile_clone, window, cx);
            }))
            .child(tv_poster_art(&tile.title, badge, poster, 162., 230.))
            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(tile.title.clone()))
            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
            .child(div().text_xs().text_color(rgb(ACCENT)).truncate().child(state))
    }

    fn render_album_tile_card(&self, idx: usize, album: &AlbumTile, focused: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let key = album.key.clone();
        v_flex()
            .id(SharedString::from(format!("tv-alb-{idx}")))
            .cursor_pointer()
            .w(px(184.))
            .p_2p5()
            .gap_2()
            .rounded(px(16.))
            .bg(rgb(CARD_ELEVATED))
            .border_2()
            .border_color(focus_ring(focused))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open_overlay(TvOverlay::AlbumDetail(key.clone()), cx);
            }))
            .child(tv_album_sleeve(album, 162.))
            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(album.album.clone()))
            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(format!("{} · {} tracks", album.artist, album.items.len())))
    }

    fn render_discover_tab(&self, cx: &mut Context<Self>) -> Div {
        let sub_focused = self.nav.zone == TvFocusZone::SubBar && self.overlay.is_none();
        let content_focused = self.nav.zone == TvFocusZone::Content && self.overlay.is_none();
        let is_series = self.discover_type == "series";

        v_flex()
            .gap_5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_3()
                    .child(
                        h_flex()
                            .gap_2()
                            .flex_wrap()
                            .child({
                                let b = Button::new("disc-movies").small().label("Movies");
                                let b = if !is_series { b.primary() } else { b.ghost() };
                                div().rounded(px(10.)).border_2().border_color(if sub_focused && self.nav.sub_idx == 0 { rgb(RING) } else { transparent_black().into() }).child(
                                    b.on_click(cx.listener(|this, _, _, cx| {
                                        let list = this.discover_list.clone();
                                        this.load_discover("movie".into(), list, cx);
                                    })),
                                )
                            })
                            .child({
                                let b = Button::new("disc-series").small().label("Series");
                                let b = if is_series { b.primary() } else { b.ghost() };
                                div().rounded(px(10.)).border_2().border_color(if sub_focused && self.nav.sub_idx == 1 { rgb(RING) } else { transparent_black().into() }).child(
                                    b.on_click(cx.listener(|this, _, _, cx| {
                                        let list = this.discover_list.clone();
                                        this.load_discover("series".into(), list, cx);
                                    })),
                                )
                            })
                            .children(DISCOVER_LISTS.iter().enumerate().map(|(i, (id, lbl))| {
                                let selected = self.discover_list == *id;
                                let focused = sub_focused && self.nav.sub_idx == 2 + i;
                                let list_id = (*id).to_string();
                                let btn = Button::new(SharedString::from(format!("disc-l-{i}"))).small().label(*lbl);
                                let btn = if selected { btn.primary() } else { btn.ghost() };
                                div().rounded(px(10.)).border_2().border_color(if focused { rgb(RING) } else { transparent_black().into() }).child(
                                    btn.on_click(cx.listener(move |this, _, _, cx| {
                                        let mt = this.discover_type.clone();
                                        this.load_discover(mt, list_id.clone(), cx);
                                    })),
                                )
                            })),
                    )
                    .when(self.discover_loading, |row| {
                        row.child(h_flex().gap_2().items_center().child(Spinner::new().small()).child(div().text_xs().text_color(rgb(DIM)).child("Loading…")))
                    }),
            )
            .when_some(self.discover_error.clone(), |col, err| col.child(div().text_sm().text_color(rgb(DANGER)).child(err)))
            .when_some(self.discover_note.clone(), |col, note| col.child(div().text_xs().text_color(rgb(DIM)).child(note)))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(self.discover_items.iter().enumerate().map(|(i, item)| {
                        self.render_discover_card(i, item, content_focused && self.nav.content_idx == i, cx)
                    })),
            )
    }

    fn render_discover_card(&self, idx: usize, item: &CatalogBrowseItem, focused: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let poster = self.catalog_poster(&item.imdb_id, &item.poster);
        let badge = if item.media_type == "series" { "SERIES" } else { "MOVIE" };
        let meta = match (item.year, item.rating.is_empty()) {
            (Some(y), false) => format!("{y} · ★ {}", item.rating),
            (Some(y), true) => y.to_string(),
            (None, false) => format!("★ {}", item.rating),
            (None, true) => badge.to_string(),
        };
        let item_clone = item.clone();

        v_flex()
            .id(SharedString::from(format!("tv-disc-{idx}")))
            .cursor_pointer()
            .w(px(184.))
            .p_2p5()
            .gap_2()
            .rounded(px(16.))
            .bg(rgb(CARD_ELEVATED))
            .border_2()
            .border_color(focus_ring(focused))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open_catalog_title(&item_clone, cx);
            }))
            .child(tv_poster_art(&item.title, Some(badge), poster, 162., 230.))
            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(item.title.clone()))
            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta))
            .when(item.in_library || item.saved_locally, |card| {
                card.child(badge_pill(if item.saved_locally { "Saved" } else { "In Library" }, ACCENT, hsla(142. / 360., 0.65, 0.35, 0.22)))
            })
    }

    fn render_title_detail(&self, state: &TvTitleDetailState, cx: &mut Context<Self>) -> Div {
        let sub_focused = self.nav.zone == TvFocusZone::SubBar && self.overlay.is_none();
        let content_focused = self.nav.zone == TvFocusZone::Content && self.overlay.is_none();
        let title = state.detail.as_ref().map(|d| d.title.as_str()).unwrap_or(&state.fallback_title).to_string();
        let poster_path = state.detail.as_ref().map(|d| d.poster.as_str()).unwrap_or("");
        let poster = self.catalog_poster(&state.imdb_id, poster_path);
        let is_series = state.detail.as_ref().map(|d| d.media_type == "series").unwrap_or(state.media_type == "series");

        let seasons = state.detail.as_ref().map(|d| seasons_for_episodes(&d.episodes)).unwrap_or_default();
        let episodes: Vec<CatalogEpisode> = state
            .detail
            .as_ref()
            .map(|d| d.episodes.iter().filter(|e| e.season == state.selected_season).cloned().collect())
            .unwrap_or_default();

        v_flex()
            .gap_5()
            .child(
                h_flex()
                    .gap_6()
                    .p_6()
                    .rounded(px(20.))
                    .bg(rgb(CARD_ELEVATED))
                    .child(tv_poster_art(&title, Some(if is_series { "SERIES" } else { "MOVIE" }), poster, 200., 290.))
                    .child(self.render_title_detail_info(state, sub_focused, cx)),
            )
            .when_some(state.error.clone(), |col, err| col.child(div().text_sm().text_color(rgb(DANGER)).child(err)))
            .when(state.loading, |col| col.child(h_flex().gap_2().items_center().child(Spinner::new().small()).child(div().text_sm().text_color(rgb(DIM)).child("Loading details…"))))
            .when(!seasons.is_empty(), |col| {
                col.child(
                    h_flex()
                        .gap_2()
                        .flex_wrap()
                        .children(seasons.iter().enumerate().map(|(i, s)| {
                            let selected = *s == state.selected_season;
                            let focused = sub_focused && self.nav.sub_idx == 4 + i;
                            let season_num = *s;
                            let btn = Button::new(SharedString::from(format!("td-s-{s}"))).small().label(format!("Season {s}"));
                            let btn = if selected { btn.primary() } else { btn.ghost() };
                            div().rounded(px(10.)).border_2().border_color(if focused { rgb(RING) } else { transparent_black().into() }).child(
                                btn.on_click(cx.listener(move |this, _, _, cx| {
                                    if let Some(d) = &mut this.title_detail {
                                        d.selected_season = season_num;
                                        this.nav.content_idx = 0;
                                    }
                                    cx.notify();
                                })),
                            )
                        })),
                )
            })
            .when(!episodes.is_empty(), |col| {
                col.child(
                    v_flex()
                        .gap_2()
                        .children(episodes.iter().enumerate().map(|(i, ep)| {
                            self.render_episode_row(i, state, ep, content_focused && self.nav.content_idx == i, cx)
                        })),
                )
            })
    }

    fn render_title_detail_info(
        &self,
        state: &TvTitleDetailState,
        sub_focused: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let title = state.detail.as_ref().map(|d| d.title.as_str()).unwrap_or(&state.fallback_title);
        let year = state.detail.as_ref().and_then(|d| d.year).or(state.fallback_year);
        let is_series = state.detail.as_ref().map(|d| d.media_type == "series").unwrap_or(state.media_type == "series");
        let mut meta_parts = Vec::new();
        if let Some(y) = year {
            meta_parts.push(y.to_string());
        }
        if let Some(d) = &state.detail {
            if !d.rating.is_empty() {
                meta_parts.push(format!("★ {}", d.rating));
            }
            if !d.runtime.is_empty() {
                meta_parts.push(d.runtime.clone());
            }
            if !d.genres.is_empty() {
                meta_parts.push(d.genres.join(" · "));
            }
        }
        let (play_req, play_meta) = if is_series {
            let (s, e) = first_episode_for_season(state.detail.as_ref(), state.selected_season);
            (
                ExternalSearchRequest::for_episode(&state.imdb_id, title, year, s, e),
                PlayTargetMeta { id: format!("imdb:{}:s{s:02}e{e:02}", state.imdb_id), title: title.to_string(), year, season: Some(s), episode: Some(e) },
            )
        } else {
            (
                ExternalSearchRequest::for_movie(&state.imdb_id, title, year),
                PlayTargetMeta { id: format!("imdb:{}", state.imdb_id), title: title.to_string(), year, season: None, episode: None },
            )
        };
        let src_req = play_req.clone();
        let src_meta = play_meta.clone();
        let detail_for_play = state.detail.clone();
        let detail_for_shuf = state.detail.clone();
        let selected_season = state.selected_season;
        let has_series_eps = is_series && state.detail.as_ref().is_some_and(|d| !d.episodes.is_empty());
        let queue_item_movie = VideoQueueItem::from_external(play_req.clone(), play_meta.clone(), None);

        v_flex()
            .flex_1()
            .gap_3()
            .child(div().text_3xl().font_weight(FontWeight::BOLD).child(title.to_string()))
            .when(!meta_parts.is_empty(), |col| col.child(div().text_sm().text_color(rgb(DIM)).child(meta_parts.join(" · "))))
            .when_some(state.detail.as_ref(), |col, d| {
                col.when(!d.description.is_empty(), |c| c.child(div().text_sm().text_color(rgb(PEARL)).child(d.description.clone())))
                    .when(!d.cast.is_empty(), |c| c.child(div().text_xs().text_color(rgb(DIM)).child(format!("Cast: {}", d.cast.iter().take(6).cloned().collect::<Vec<_>>().join(", ")))))
                    .when(!d.director.is_empty(), |c| c.child(div().text_xs().text_color(rgb(DIM)).child(format!("Director: {}", d.director.join(", ")))))
            })
            .child(
                h_flex()
                    .pt_2()
                    .gap_3()
                    .child(
                        div().rounded(px(10.)).border_2().border_color(if sub_focused && self.nav.sub_idx == 0 { rgb(RING) } else { transparent_black().into() }).child(
                            Button::new("td-play").primary().disabled(self.play_busy).label(if self.play_busy { "Opening…" } else { "Play" }).on_click(cx.listener(move |this, _, window, cx| {
                                if has_series_eps && let Some(d) = &detail_for_play {
                                    let (s, e) = first_episode_for_season(Some(d), selected_season);
                                    let (items, start_idx) = build_catalog_series_queue(d, None, Some((s, e)));
                                    if !items.is_empty() {
                                        this.start_video_queue(items, start_idx, false, d.title.clone(), window, cx);
                                        return;
                                    }
                                }
                                this.play_external_target(play_req.clone(), play_meta.clone(), window, cx);
                            })),
                        ),
                    )
                    .child(
                        div().rounded(px(10.)).border_2().border_color(if sub_focused && self.nav.sub_idx == 1 { rgb(RING) } else { transparent_black().into() }).child(
                            if is_series {
                                Button::new("td-shuffle")
                                    .ghost()
                                    .disabled(self.play_busy || !has_series_eps)
                                    .label("Shuffle")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        if let Some(d) = &detail_for_shuf {
                                            let (items, _) = build_catalog_series_queue(d, None, None);
                                            if !items.is_empty() {
                                                let label = format!("{} (Shuffled)", d.title);
                                                this.start_video_queue(items, 0, true, label, window, cx);
                                            }
                                        }
                                    }))
                            } else {
                                Button::new("td-queue")
                                    .ghost()
                                    .label("Add to Queue")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.enqueue_video_item(queue_item_movie.clone(), false, cx);
                                    }))
                            },
                        ),
                    )
                    .child(
                        div().rounded(px(10.)).border_2().border_color(if sub_focused && self.nav.sub_idx == 2 { rgb(RING) } else { transparent_black().into() }).child(
                            Button::new("td-sources").ghost().label("Sources").on_click(cx.listener(move |this, _, _, cx| {
                                this.open_sources_picker(src_req.clone(), src_meta.clone(), cx);
                            })),
                        ),
                    )
                    .child(
                        div().rounded(px(10.)).border_2().border_color(if sub_focused && self.nav.sub_idx == 3 { rgb(RING) } else { transparent_black().into() }).child(
                            Button::new("td-back").ghost().label("Back").on_click(cx.listener(|this, _, _, cx| {
                                this.title_detail = None;
                                cx.notify();
                            })),
                        ),
                    ),
            )
    }

    fn render_episode_row(
        &self,
        idx: usize,
        state: &TvTitleDetailState,
        ep: &CatalogEpisode,
        focused: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let title = state.detail.as_ref().map(|d| d.title.clone()).unwrap_or_else(|| state.fallback_title.clone());
        let year = state.detail.as_ref().and_then(|d| d.year).or(state.fallback_year);
        let req = ExternalSearchRequest::for_episode(&state.imdb_id, &title, year, ep.season, ep.episode);
        let meta = PlayTargetMeta {
            id: format!("imdb:{}:s{:02}e{:02}", state.imdb_id, ep.season, ep.episode),
            title,
            year,
            season: Some(ep.season),
            episode: Some(ep.episode),
        };
        let req_src = req.clone();
        let meta_src = meta.clone();
        let queue_item = VideoQueueItem::from_external(req.clone(), meta.clone(), Some(&ep.title));
        let detail_for_ep = state.detail.clone();
        let ep_s = ep.season;
        let ep_e = ep.episode;

        h_flex()
            .id(SharedString::from(format!("td-ep-{idx}")))
            .items_center()
            .justify_between()
            .gap_3()
            .p_3()
            .rounded(px(12.))
            .bg(rgb(CARD_ELEVATED))
            .border_2()
            .border_color(focus_ring(focused))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(
                        h_flex()
                            .gap_2()
                            .items_center()
                            .child(div().text_sm().font_weight(FontWeight::BOLD).child(format!("S{:02}E{:02} · {}", ep.season, ep.episode, ep.title)))
                            .when(ep.in_library, |r| r.child(badge_pill("In Library", ACCENT, hsla(142. / 360., 0.65, 0.35, 0.22)))),
                    )
                    .when(!ep.overview.is_empty(), |c| c.child(div().text_xs().text_color(rgb(DIM)).truncate().child(ep.overview.clone()))),
            )
            .child(
                h_flex()
                    .gap_2()
                    .child(Button::new(SharedString::from(format!("td-ep-play-{idx}"))).primary().small().label("Play").on_click(cx.listener(move |this, _, window, cx| {
                        if let Some(d) = &detail_for_ep {
                            let (items, start_idx) = build_catalog_series_queue(d, None, Some((ep_s, ep_e)));
                            if !items.is_empty() {
                                this.start_video_queue(items, start_idx, false, d.title.clone(), window, cx);
                                return;
                            }
                        }
                        this.play_external_target(req.clone(), meta.clone(), window, cx);
                    })))
                    .child(Button::new(SharedString::from(format!("td-ep-queue-{idx}"))).ghost().small().label("Queue").on_click(cx.listener(move |this, _, _, cx| {
                        this.enqueue_video_item(queue_item.clone(), false, cx);
                    })))
                    .child(Button::new(SharedString::from(format!("td-ep-src-{idx}"))).ghost().small().label("Sources").on_click(cx.listener(move |this, _, _, cx| {
                        this.open_sources_picker(req_src.clone(), meta_src.clone(), cx);
                    }))),
            )
    }

    pub(crate) fn search_local_entries(&self) -> Vec<Entry> {
        if self.search_query.is_empty() {
            return Vec::new();
        }
        self.entries
            .iter()
            .filter(|e| matches_query_words(&e.title, &self.search_query) || matches_query_words(&e.base_title, &self.search_query))
            .take(12)
            .cloned()
            .collect()
    }

    pub(crate) fn search_catalog_items(&self) -> Vec<CatalogBrowseItem> {
        let mut combined = self.search_cat_movies.clone();
        combined.extend(self.search_cat_series.iter().cloned());
        combined.truncate(16);
        combined
    }

    fn render_search_tab(&self, cx: &mut Context<Self>) -> Div {
        let sub_focused = self.nav.zone == TvFocusZone::SubBar && self.overlay.is_none();
        let content_focused = self.nav.zone == TvFocusZone::Content && self.overlay.is_none();
        let local_entries = self.search_local_entries();
        let cat_items = self.search_catalog_items();
        let local_len = local_entries.len();
        let cat_len = cat_items.len();
        let glob_len = self.search_global_hits.len().min(12);

        v_flex()
            .gap_5()
            .child(
                h_flex()
                    .gap_3()
                    .p_4()
                    .rounded(px(16.))
                    .bg(rgb(CARD_ELEVATED))
                    .child(
                        div()
                            .flex_1()
                            .rounded(px(10.))
                            .border_2()
                            .border_color(if sub_focused && self.nav.sub_idx == 0 { rgb(RING) } else { transparent_black().into() })
                            .child(Input::new(&self.search_input).cleanable(true)),
                    )
                    .child(
                        div()
                            .rounded(px(10.))
                            .border_2()
                            .border_color(if sub_focused && self.nav.sub_idx == 1 { rgb(RING) } else { transparent_black().into() })
                            .child(
                                Button::new("tv-search-go")
                                    .primary()
                                    .disabled(self.search_loading)
                                    .label(if self.search_loading { "Searching…" } else { "Search" })
                                    .on_click(cx.listener(|this, _, window, cx| this.submit_unified_search(window, cx))),
                            ),
                    ),
            )
            .when(!local_entries.is_empty(), |col| {
                col.child(self.render_search_entries_section(&local_entries, content_focused, 0, cx))
            })
            .when(!cat_items.is_empty(), |col| {
                col.child(self.render_search_catalog_section(&cat_items, content_focused, local_len, cx))
            })
            .when(!self.search_global_hits.is_empty(), |col| {
                col.child(self.render_search_global_section(&self.search_global_hits, content_focused, local_len + cat_len, cx))
            })
            .when_some(self.search_ext_result.as_ref(), |col, ext| {
                if ext.candidates.is_empty() {
                    col
                } else {
                    col.child(self.render_search_external_section(ext, content_focused, local_len + cat_len + glob_len, cx))
                }
            })
    }

    fn render_search_entries_section(&self, list: &[Entry], content_focused: bool, offset: usize, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_sm().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child("IN YOUR LIBRARY"))
            .children(list.iter().enumerate().map(|(i, e)| {
                let entry_play = e.clone();
                let entry_src = e.clone();
                let focused = content_focused && self.nav.content_idx == offset + i;
                h_flex()
                    .justify_between()
                    .items_center()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD_ELEVATED))
                    .border_2()
                    .border_color(focus_ring(focused))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(e.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).child(format_bytes(e.size))),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(Button::new(SharedString::from(format!("srch-lib-play-{i}"))).primary().small().label("Play").on_click(cx.listener(move |this, _, window, cx| {
                                this.play_local_entry(entry_play.clone(), 0, None, window, cx);
                            })))
                            .child(Button::new(SharedString::from(format!("srch-lib-src-{i}"))).ghost().small().label("Sources").on_click(cx.listener(move |this, _, _, cx| {
                                let meta = entry_target_meta(&entry_src);
                                let req = ExternalSearchRequest { id: Some(meta.id.clone()), title: Some(meta.title.clone()), query: Some(meta.title.clone()), ..Default::default() };
                                this.open_sources_picker(req, meta, cx);
                            }))),
                    )
            }))
    }

    fn render_search_catalog_section(&self, combined: &[CatalogBrowseItem], content_focused: bool, offset: usize, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_3()
            .child(div().text_sm().font_weight(FontWeight::BOLD).text_color(rgb(BRAND_HOVER)).child("MOVIES & SERIES"))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(combined.iter().enumerate().map(|(i, item)| {
                        let focused = content_focused && self.nav.content_idx == offset + i;
                        self.render_discover_card(100 + i, item, focused, cx)
                    })),
            )
    }

    fn render_search_global_section(&self, hits: &[GlobalHit], content_focused: bool, offset: usize, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_sm().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child("PEARTUBE NETWORK"))
            .children(hits.iter().take(12).enumerate().map(|(i, hit)| {
                let uri = hit.magnet_url.clone();
                let focused = content_focused && self.nav.content_idx == offset + i;
                h_flex()
                    .justify_between()
                    .items_center()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD_ELEVATED))
                    .border_2()
                    .border_color(focus_ring(focused))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(hit.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).child(format!("{} · {} relays", format_bytes(hit.size), hit.relays))),
                    )
                    .child(Button::new(SharedString::from(format!("srch-glob-{i}"))).primary().small().label("Play P2P").on_click(cx.listener(move |this, _, window, cx| {
                        this.open_global_uri(uri.clone(), window, cx);
                    })))
            }))
    }

    fn render_search_external_section(&self, ext: &peartube::external_api::ExternalSearchResult, content_focused: bool, offset: usize, cx: &mut Context<Self>) -> Div {
        let home_relay = ext.home_relay_configured;
        let bridge_enabled = self.ext_config.as_ref().is_some_and(|cfg| cfg.usenet.bridge.enabled);
        v_flex()
            .gap_2()
            .child(div().text_sm().font_weight(FontWeight::BOLD).text_color(rgb(WARN)).child("EXTERNAL RELEASES"))
            .children(ext.candidates.iter().take(15).enumerate().map(|(i, c)| {
                let cid_play = c.id.clone();
                let cid_save = c.id.clone();
                let title = c.title.clone();
                let focused = content_focused && self.nav.content_idx == offset + i;
                let allow_save = can_save_candidate(c, bridge_enabled);
                h_flex()
                    .justify_between()
                    .items_center()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD_ELEVATED))
                    .border_2()
                    .border_color(focus_ring(focused))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(div().text_sm().truncate().child(c.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).child(format!("{} · {}", format_bytes(c.size_bytes), c.indexers.join(", ")))),
                    )
                    .child(
                        h_flex()
                            .gap_2()
                            .child(Button::new(SharedString::from(format!("srch-ext-play-{i}"))).primary().small().label("Play").on_click(cx.listener(move |this, _, window, cx| {
                                let meta = PlayTargetMeta { id: canonical_media_id(&cid_play), title: title.clone(), year: None, season: None, episode: None };
                                this.resolve_and_play_candidate(cid_play.clone(), meta, window, cx);
                            })))
                            .when(allow_save, |row| {
                                row.child(Button::new(SharedString::from(format!("srch-ext-save-{i}"))).ghost().small().label(if home_relay { "Save to Relay" } else { "Save" }).on_click(cx.listener(move |this, _, _, cx| {
                                    let meta = PlayTargetMeta { id: String::new(), title: this.search_query.clone(), year: None, season: None, episode: None };
                                    this.save_candidate(cid_save.clone(), meta, home_relay, cx);
                                })))
                            }),
                    )
            }))
    }

    pub fn open_video_tile(&mut self, tile: &VideoTile, window: &mut Window, cx: &mut Context<Self>) {
        if tile.kind == VideoKind::Series && tile.items.len() > 1 {
            if let Some(imdb) = &tile.imdb {
                let item = CatalogBrowseItem {
                    imdb_id: imdb.clone(),
                    id: format!("imdb:{imdb}"),
                    media_type: "series".into(),
                    title: tile.title.clone(),
                    year: tile.year.as_deref().and_then(|y| y.parse().ok()),
                    ..Default::default()
                };
                self.open_catalog_title(&item, cx);
                return;
            }
            self.open_overlay(TvOverlay::LibrarySeriesDetail(tile.key.clone()), cx);
            return;
        }
        if let Some(first) = tile.items.first() {
            self.play_standalone_entry(first.entry.clone(), 0, None, window, cx);
        }
    }
}

pub enum HomeCardItem {
    Video(VideoTile),
    Album(AlbumTile),
    Catalog(CatalogBrowseItem),
}

impl TvReceiverApp {
    pub fn continue_watching_items(&self) -> Vec<(Entry, u64, u64)> {
        let mut items: Vec<(u64, Entry, u64, u64)> = self
            .watch_history
            .values()
            .filter(|w| w.duration_ms > 0 && w.position_ms > 5_000 && w.position_ms * 100 / w.duration_ms < 95)
            .filter_map(|w| {
                self.entries
                    .iter()
                    .find(|e| e.key == w.entry_key || (!w.id.is_empty() && e.id == w.id))
                    .map(|e| (w.updated_at, e.clone(), w.position_ms, w.duration_ms))
            })
            .collect();
        items.sort_by_key(|x| std::cmp::Reverse(x.0));
        items.into_iter().take(6).map(|(_, e, p, d)| (e, p, d)).collect()
    }

    fn render_continue_watching(&self, items: &[(Entry, u64, u64)], cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child("Continue Watching"))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(items.iter().enumerate().map(|(i, (entry, pos, dur))| {
                        let e = entry.clone();
                        let start_ms = *pos;
                        let pct = (*pos * 100 / (*dur).max(1)).min(100);
                        h_flex()
                            .w(px(280.))
                            .p_3()
                            .gap_3()
                            .items_center()
                            .justify_between()
                            .rounded(px(14.))
                            .bg(rgb(CARD_ELEVATED))
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .gap_1()
                                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(entry.title.clone()))
                                    .child(div().text_xs().text_color(rgb(DIM)).child(format!("{pct}% watched"))),
                            )
                            .child(Button::new(SharedString::from(format!("cw-play-{i}"))).primary().small().label("Resume").on_click(cx.listener(move |this, _, window, cx| {
                                this.play_local_entry(e.clone(), start_ms, None, window, cx);
                            })))
                    })),
            )
    }

    pub fn all_catalog_videos(&self) -> Vec<VideoTile> {
        let mut out = Vec::with_capacity(
            self.catalog.movies.len() + self.catalog.series.len() + self.catalog.clips.len(),
        );
        out.extend(self.catalog.movies.iter().cloned());
        out.extend(self.catalog.series.iter().cloned());
        out.extend(self.catalog.clips.iter().cloned());
        out
    }

    pub fn home_content_items(&self) -> Vec<HomeCardItem> {
        let mut out = Vec::new();
        for v in self.all_catalog_videos().into_iter().take(8) {
            out.push(HomeCardItem::Video(v));
        }
        for a in self.catalog.albums.iter().take(4) {
            out.push(HomeCardItem::Album(a.clone()));
        }
        for c in self.discover_items.iter().take(8) {
            out.push(HomeCardItem::Catalog(c.clone()));
        }
        out
    }

    pub fn filtered_library_videos(&self) -> Vec<VideoTile> {
        match self.lib_filter {
            LibraryFilter::All => self.all_catalog_videos(),
            LibraryFilter::Movies => self.catalog.movies.clone(),
            LibraryFilter::Series => self.catalog.series.clone(),
            LibraryFilter::Clips => self.catalog.clips.clone(),
            LibraryFilter::Music => Vec::new(),
        }
    }
}
