//! Home room: full-bleed edge-to-edge LUMEN v2 Cinema Hero (ClearLogo + HD backdrop
//! + 4-band cubic scrim + max 2 CTAs), 16:9 Continue Watching backdrop rail,
//! borderless 2:3 Movies & TV / Trending Cinema rails, and 1:1 Albums shelf.

#![forbid(unsafe_code)]

use std::collections::BTreeSet;
use std::sync::Arc;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::Entry;

use crate::app::{DetailView, ListenTab, PearTube, Room, WatchKind, watch_progress_for};
use crate::catalog::{AlbumTile, VideoKind, VideoTile, format_time_left, is_music_entry, monogram, plural, sleeve_hash};
use crate::external_api::CatalogBrowseItem;
use crate::list::{column, label};
use crate::sleeves::{
    album_sleeve_with_cover, hero_primary_btn, hero_progress_bar, hero_secondary_btn,
    video_art_with_poster,
};
use crate::theme::{ACCENT, BG, BRAND_HOVER, CARD_ELEVATED, DIM, INK, PEARL, cubic_scrim};

fn hero_spec_pill(text: String, text_col: u32, bg: Hsla, border: Hsla) -> Div {
    div()
        .px_2()
        .py_0p5()
        .rounded(px(6.))
        .bg(bg)
        .border_1()
        .border_color(border)
        .text_size(px(11.))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(text_col))
        .child(text)
}

pub struct ResumeVideo {
    pub entry: Entry,
    pub position_ms: u64,
    pub remaining_ms: u64,
    pub ratio: f32,
}

enum HomeHeroSpotlight {
    ContinueVideo {
        entry: Entry,
        position_ms: u64,
        ratio: f32,
        title: String,
        meta: String,
        tile_key: Option<String>,
        imdb: Option<String>,
    },
    LocalVideo(VideoTile),
    DiscoverCinema(CatalogBrowseItem),
    LocalAlbum {
        album: AlbumTile,
        is_active: bool,
    },
}

impl PearTube {
    pub fn unfinished_videos(&self) -> Vec<ResumeVideo> {
        let mut list: Vec<(u64, ResumeVideo)> = self
            .entries
            .iter()
            .filter(|e| !is_music_entry(e))
            .filter_map(|e| {
                let prog = watch_progress_for(&self.watch_history, e)?;
                if prog.duration_ms == 0 {
                    return None;
                }
                let pos = self.resume_position_for(e);
                if pos == 0 {
                    return None;
                }
                let ratio = (prog.position_ms as f32 / prog.duration_ms as f32).clamp(0.02, 1.0);
                if ratio >= 0.95 {
                    return None;
                }
                let remaining = prog.duration_ms.saturating_sub(prog.position_ms);
                Some((
                    prog.updated_at,
                    ResumeVideo {
                        entry: e.clone(),
                        position_ms: pos,
                        remaining_ms: remaining,
                        ratio,
                    },
                ))
            })
            .collect();
        list.sort_by_key(|a| std::cmp::Reverse(a.0));
        let mut seen = BTreeSet::new();
        let mut out = Vec::new();
        for (_, item) in list {
            let dedup_key = if !item.entry.series_key.is_empty() {
                item.entry.series_key.clone()
            } else {
                item.entry.id.clone()
            };
            if seen.insert(dedup_key) {
                out.push(item);
                if out.len() >= 8 {
                    break;
                }
            }
        }
        out
    }

    pub fn render_home(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let cat = &self.catalog;
        let resume_videos = self.unfinished_videos();
        let p2p_only = self.is_p2p_only_metadata();
        let discover_movies = if p2p_only {
            Vec::new()
        } else {
            self.external_catalog.home_movies.clone()
        };
        let discover_series = if p2p_only {
            Vec::new()
        } else {
            self.external_catalog.home_series.clone()
        };

        let mut movies_and_series: Vec<VideoTile> = cat
            .movies
            .iter()
            .chain(cat.series.iter())
            .cloned()
            .collect();
        movies_and_series.sort_by_key(|a| a.title.to_lowercase());
        let show_clips_instead = movies_and_series.is_empty() && !cat.clips.is_empty();
        let video_preview: Vec<VideoTile> = if show_clips_instead {
            cat.clips.iter().take(10).cloned().collect()
        } else {
            movies_and_series.iter().take(12).cloned().collect()
        };
        let albums_preview: Vec<AlbumTile> = cat.albums.iter().take(10).cloned().collect();

        // Build up to 5 full-bleed hero carousel slides: Continue Watching -> Local Films -> Trending Cinema -> Active Album
        let mut hero_slides: Vec<HomeHeroSpotlight> = Vec::new();
        if let Some(first) = resume_videos.first() {
            let tile = movies_and_series
                .iter()
                .chain(cat.clips.iter())
                .find(|t| t.items.iter().any(|i| i.entry.key == first.entry.key || i.entry.id == first.entry.id));
            let title = if !first.entry.base_title.is_empty() {
                first.entry.base_title.clone()
            } else {
                first.entry.title.clone()
            };
            let meta = format!("{} · {}", label(&first.entry), format_time_left(first.remaining_ms));
            hero_slides.push(HomeHeroSpotlight::ContinueVideo {
                entry: first.entry.clone(),
                position_ms: first.position_ms,
                ratio: first.ratio,
                title,
                meta,
                tile_key: tile.map(|t| t.key.clone()),
                imdb: tile.and_then(|t| t.imdb.clone()),
            });
        }
        for tile in movies_and_series.iter().filter(|t| t.imdb.is_some()).take(2) {
            if hero_slides.len() >= 5 {
                break;
            }
            hero_slides.push(HomeHeroSpotlight::LocalVideo(tile.clone()));
        }
        if hero_slides.is_empty()
            && let Some(first_local) = movies_and_series.first().or_else(|| cat.clips.first()).cloned()
        {
            hero_slides.push(HomeHeroSpotlight::LocalVideo(first_local));
        }
        for item in discover_movies.iter().take(4).chain(discover_series.iter().take(2)) {
            if hero_slides.len() >= 5 {
                break;
            }
            hero_slides.push(HomeHeroSpotlight::DiscoverCinema(item.clone()));
        }
        if hero_slides.is_empty() {
            let cur_key = self.music_queue.current().map(|t| t.album_key.clone());
            let active_alb = cur_key
                .as_deref()
                .and_then(|k| cat.albums.iter().find(|a| a.key == k))
                .cloned();
            if let Some(album) = active_alb {
                hero_slides.push(HomeHeroSpotlight::LocalAlbum { album, is_active: true });
            } else if let Some(album) = cat.albums.first().cloned() {
                hero_slides.push(HomeHeroSpotlight::LocalAlbum { album, is_active: false });
            }
        }

        let slide_count = hero_slides.len();
        let active_slide_idx = if slide_count > 0 {
            self.home_hero_index % slide_count
        } else {
            0
        };
        let slide_imdbs: Vec<Option<String>> = hero_slides
            .iter()
            .map(|s| match s {
                HomeHeroSpotlight::ContinueVideo { imdb, .. } => imdb.clone(),
                HomeHeroSpotlight::LocalVideo(t) => t.imdb.clone(),
                HomeHeroSpotlight::DiscoverCinema(item) => Some(item.imdb_id.clone()),
                HomeHeroSpotlight::LocalAlbum { .. } => None,
            })
            .collect();
        let spotlight = hero_slides.into_iter().nth(active_slide_idx);

        if spotlight.is_none() {
            if !p2p_only && self.external_catalog.home_loading {
                return v_flex()
                    .w_full()
                    .py_24()
                    .items_center()
                    .justify_center()
                    .child(div().text_sm().text_color(rgb(DIM)).child("Loading cinema…"))
                    .into_any_element();
            }
            let sub = if self.status.is_none() {
                "Connecting to your channels…"
            } else {
                "Search movies, music, and creators in Find, or add a link to your library."
            };
            return column()
                .py_24()
                .gap_4()
                .items_center()
                .text_center()
                .child(div().text_2xl().font_weight(FontWeight::BOLD).child("Nothing in your library yet."))
                .child(div().text_sm().text_color(rgb(DIM)).child(sub))
                .child(
                    h_flex()
                        .gap_3()
                        .pt_2()
                        .child(
                            hero_primary_btn("home-empty-find", Some(Lucide::Search), "Find media").on_click(
                                cx.listener(|this, _, window, cx| {
                                    this.open_room(Room::Search, cx);
                                    this.search.update(cx, |inp, cx| inp.focus(window, cx));
                                }),
                            ),
                        )
                        .child(
                            hero_secondary_btn("home-empty-add", Some(Lucide::Plus), "Add link").on_click(
                                cx.listener(|this, _, window, cx| this.open_add_modal(window, cx)),
                            ),
                        ),
                )
                .into_any_element();
        }

        let hero_imdb = match spotlight.as_ref() {
            Some(HomeHeroSpotlight::DiscoverCinema(item)) => Some(item.imdb_id.as_str()),
            _ => None,
        };
        let shelf_movies: Vec<CatalogBrowseItem> = discover_movies
            .into_iter()
            .filter(|m| hero_imdb != Some(m.imdb_id.as_str()))
            .collect();
        let shelf_series: Vec<CatalogBrowseItem> = discover_series
            .into_iter()
            .filter(|s| hero_imdb != Some(s.imdb_id.as_str()))
            .collect();

        v_flex()
            .w_full()
            .pb_24()
            .gap_8()
            .when_some(spotlight, |root, sp| {
                root.child(self.render_cinema_hero(sp, active_slide_idx, &slide_imdbs, cx))
            })
            .child(
                column()
                    .gap_8()
                    .when(!resume_videos.is_empty(), |col| {
                        col.child(self.render_continue_watching_rail(&resume_videos, cx))
                    })
                    .when(
                        self.status.as_ref().is_some_and(|s| {
                            s.sources.len() > 1
                                || !s.discovered_sources.is_empty()
                                || (!s.sources.is_empty() && !self.entries.is_empty())
                        }),
                        |col| col.child(self.render_home_channels_rail(cx)),
                    )
                    .when(!video_preview.is_empty(), |col| {
                        col.child(self.render_home_videos(video_preview, show_clips_instead, cx))
                    })
                    .when(!albums_preview.is_empty(), |col| {
                        col.child(self.render_home_albums(albums_preview, cx))
                    })
                    .when(!shelf_movies.is_empty(), |col| {
                        col.child(self.render_cinema_browse_rail("Trending Movies", "home-tr-mov", &shelf_movies, cx))
                    })
                    .when(!shelf_series.is_empty(), |col| {
                        col.child(self.render_cinema_browse_rail("Popular TV Shows", "home-pop-tv", &shelf_series, cx))
                    }),
            )
            .into_any_element()
    }

    fn render_cinema_hero(
        &self,
        spotlight: HomeHeroSpotlight,
        active_idx: usize,
        slide_imdbs: &[Option<String>],
        cx: &mut Context<Self>,
    ) -> Div {
        let (eyebrow, title, pills, synopsis, progress_ratio, backdrop, logo, primary_btn, secondary_btn) =
            match spotlight {
                HomeHeroSpotlight::ContinueVideo {
                    entry,
                    position_ms,
                    ratio,
                    title,
                    meta,
                    tile_key,
                    imdb,
                } => {
                    let bg = self.video_backdrop_image(imdb.as_deref());
                    let logo = self.video_logo_image(imdb.as_deref());
                    let play_entry = entry.clone();
                    let primary = hero_primary_btn("home-hero-resume", Some(Lucide::Play), "Resume").on_click(
                        cx.listener(move |this, _, window, cx| {
                            this.activate_entry(play_entry.clone(), Some(position_ms), window, cx);
                        }),
                    );
                    let secondary = tile_key.map(|tk| {
                        hero_secondary_btn("home-hero-details", None, "Details").on_click(
                            cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Title(tk.clone()), cx);
                            }),
                        )
                    });
                    let mut spec_pills: Vec<Div> = Vec::new();
                    if entry.local {
                        spec_pills.push(hero_spec_pill(
                            "⚡ Ready".into(),
                            ACCENT,
                            hsla(156. / 360., 0.72, 0.44, 0.18),
                            hsla(156. / 360., 0.72, 0.54, 0.34),
                        ));
                    }
                    if !meta.is_empty() {
                        spec_pills.push(hero_spec_pill(
                            meta,
                            PEARL,
                            hsla(0., 0., 1., 0.10),
                            hsla(0., 0., 1., 0.14),
                        ));
                    }
                    (
                        "CONTINUE WATCHING",
                        title,
                        spec_pills,
                        None,
                        Some(ratio),
                        bg,
                        logo,
                        primary,
                        secondary,
                    )
                }
                HomeHeroSpotlight::LocalVideo(tile) => {
                    let bg = self.video_backdrop_image(tile.imdb.as_deref());
                    let logo = self.video_logo_image(tile.imdb.as_deref());
                    let eyebrow = match tile.kind {
                        VideoKind::Series => "FEATURED TV SHOW",
                        VideoKind::Clip => "FEATURED VIDEO",
                        VideoKind::Movie => "FEATURED MOVIE",
                    };
                    let mut spec_pills: Vec<Div> = Vec::new();
                    if tile.saved > 0 {
                        spec_pills.push(hero_spec_pill(
                            "⚡ Ready".into(),
                            ACCENT,
                            hsla(156. / 360., 0.72, 0.44, 0.18),
                            hsla(156. / 360., 0.72, 0.54, 0.34),
                        ));
                    }
                    spec_pills.push(hero_spec_pill(
                        match tile.kind {
                            VideoKind::Series => "TV Series",
                            VideoKind::Clip => "Clip",
                            VideoKind::Movie => "Movie",
                        }
                        .to_string(),
                        PEARL,
                        hsla(0., 0., 1., 0.10),
                        hsla(0., 0., 1., 0.14),
                    ));
                    if let Some(y) = &tile.year
                        && !y.is_empty()
                    {
                        spec_pills.push(hero_spec_pill(
                            y.clone(),
                            PEARL,
                            hsla(0., 0., 1., 0.10),
                            hsla(0., 0., 1., 0.14),
                        ));
                    }
                    let first_entry = tile.items.first().map(|i| i.entry.clone());
                    let tk_play = tile.key.clone();
                    let tk_det = tile.key.clone();
                    let primary = hero_primary_btn("home-hero-play", Some(Lucide::Play), "Play").on_click(
                        cx.listener(move |this, _, window, cx| {
                            if let Some(e) = first_entry.clone() {
                                this.activate_entry(e, None, window, cx);
                            } else {
                                this.open_detail(DetailView::Title(tk_play.clone()), cx);
                            }
                        }),
                    );
                    let secondary = Some(
                        hero_secondary_btn("home-hero-details", None, "Details").on_click(
                            cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Title(tk_det.clone()), cx);
                            }),
                        ),
                    );
                    (eyebrow, tile.title, spec_pills, None, None, bg, logo, primary, secondary)
                }
                HomeHeroSpotlight::DiscoverCinema(item) => {
                    let bg = self
                        .video_backdrop_image(Some(item.imdb_id.as_str()))
                        .or_else(|| self.discover_thumbs.get(&format!("poster:{}", item.imdb_id)).cloned());
                    let logo = self.video_logo_image(Some(item.imdb_id.as_str()));
                    let is_series = item.media_type == "series";
                    let eyebrow = if is_series { "POPULAR TV SHOW" } else { "TRENDING MOVIE" };
                    let mut spec_pills: Vec<Div> = Vec::new();
                    if !item.rating.trim().is_empty() {
                        spec_pills.push(hero_spec_pill(
                            format!("★ {}", item.rating.trim()),
                            0xfbbf24,
                            hsla(45. / 360., 0.90, 0.50, 0.16),
                            hsla(45. / 360., 0.90, 0.60, 0.30),
                        ));
                    }
                    let mut meta_parts: Vec<String> = Vec::new();
                    if let Some(y) = item.year {
                        meta_parts.push(y.to_string());
                    }
                    if !item.runtime.trim().is_empty() {
                        meta_parts.push(item.runtime.trim().to_string());
                    }
                    meta_parts.push(if is_series { "TV Series" } else { "Movie" }.to_string());
                    spec_pills.push(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(hsla(0., 0., 1., 0.72))
                            .child(meta_parts.join(" · ")),
                    );
                    let syn = (!item.description.trim().is_empty()).then(|| item.description.trim().to_string());
                    let id_play = item.imdb_id.clone();
                    let mt_play = item.media_type.clone();
                    let id_det = item.imdb_id.clone();
                    let mt_det = item.media_type.clone();
                    let primary = hero_primary_btn(
                        SharedString::from(format!("home-hero-watch-{active_idx}")),
                        Some(Lucide::Play),
                        "Play",
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_catalog_title(id_play.clone(), mt_play.clone(), cx);
                    }));
                    let secondary = Some(
                        hero_secondary_btn(
                            SharedString::from(format!("home-hero-details-{active_idx}")),
                            None,
                            "Details",
                        )
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.open_catalog_title(id_det.clone(), mt_det.clone(), cx);
                        })),
                    );
                    (eyebrow, item.title, spec_pills, syn, None, bg, logo, primary, secondary)
                }
                HomeHeroSpotlight::LocalAlbum { album, is_active } => {
                    let cover = self.album_cover(&album.artist, &album.album);
                    let playing = is_active && self.music_is_playing();
                    let eyebrow = if playing { "NOW PLAYING" } else { "FEATURED ALBUM" };
                    let title = if album.album.is_empty() {
                        album.title.clone()
                    } else {
                        album.album.clone()
                    };
                    let mut spec_pills: Vec<Div> = Vec::new();
                    if !album.artist.is_empty() {
                        spec_pills.push(hero_spec_pill(
                            album.artist.clone(),
                            PEARL,
                            hsla(0., 0., 1., 0.10),
                            hsla(0., 0., 1., 0.14),
                        ));
                    }
                    let ak_play = album.key.clone();
                    let ak_open = album.key.clone();
                    let primary = hero_primary_btn(
                        "home-hero-alb-play",
                        Some(if playing { Lucide::Pause } else { Lucide::Play }),
                        if playing { "Pause" } else { "Play" },
                    )
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if is_active {
                            this.toggle_music_play(window, cx);
                        } else {
                            this.play_album_key(&ak_play, 0, Some(false), window, cx);
                        }
                    }));
                    let secondary = Some(
                        hero_secondary_btn("home-hero-alb-open", None, "Open album").on_click(
                            cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Album(ak_open.clone()), cx);
                            }),
                        ),
                    );
                    (eyebrow, title, spec_pills, None, None, cover, None, primary, secondary)
                }
            };

        let left_scrim = linear_gradient(
            90.,
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.90), 0.0),
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.08), 0.70),
        );

        div()
            .relative()
            .w_full()
            .h(px(540.))
            .overflow_hidden()
            .bg(rgb(CARD_ELEVATED))
            .when_some(backdrop, |stage, image| {
                stage.child(
                    div()
                        .absolute()
                        .inset_0()
                        .child(img(image).size_full().object_fit(ObjectFit::Cover)),
                )
            })
            // Dual-axis cinema scrim: left-to-right readability + 4-band cubic bottom melt into BG
            .child(div().absolute().inset_0().bg(left_scrim))
            .child(div().absolute().inset_0().child(cubic_scrim(rgb(BG).into(), 1.0)))
            .child(
                div()
                    .absolute()
                    .inset_0()
                    .flex()
                    .items_end()
                    .child(
                        v_flex()
                            .w_full()
                            .max_w(px(1560.))
                            .mx_auto()
                            .pl(px(84.))
                            .pr(px(40.))
                            .pb(px(42.))
                            .child(
                                v_flex()
                                    .max_w(px(580.))
                                    .gap_3()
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
                                                    .child(eyebrow),
                                            ),
                                    )
                                    .child(if let Some(logo_img) = logo {
                                        div()
                                            .w(px(340.))
                                            .h(px(82.))
                                            .overflow_hidden()
                                            .flex()
                                            .items_center()
                                            .child(img(logo_img).size_full().object_fit(ObjectFit::Contain))
                                            .into_any_element()
                                    } else {
                                        div()
                                            .text_size(px(46.))
                                            .line_height(px(50.))
                                            .font_weight(FontWeight::EXTRA_BOLD)
                                            .text_color(rgb(PEARL))
                                            .child(title)
                                            .into_any_element()
                                    })
                                    .when(!pills.is_empty(), |col| {
                                        col.child(h_flex().items_center().gap_2().flex_wrap().children(pills))
                                    })
                                    .when_some(synopsis, |col, text| {
                                        let clipped: String = if text.chars().count() > 175 {
                                            format!("{}…", text.chars().take(174).collect::<String>().trim_end())
                                        } else {
                                            text
                                        };
                                        col.child(
                                            div()
                                                .text_sm()
                                                .line_height(px(21.))
                                                .text_color(hsla(0., 0., 1., 0.76))
                                                .child(clipped),
                                        )
                                    })
                                    .when_some(progress_ratio, |col, ratio| col.child(hero_progress_bar(ratio)))
                                    .child(
                                        h_flex()
                                            .gap_3()
                                            .pt_2()
                                            .child(primary_btn)
                                            .when_some(secondary_btn, |row, btn| row.child(btn)),
                                    ),
                            ),
                    ),
            )
            // Interactive Bottom-Right Hero Carousel Dots (`peartube-cinema-lab.html:464-472`)
            .when(slide_imdbs.len() > 1, |stage| {
                stage.child(
                    h_flex()
                        .absolute()
                        .right(px(44.))
                        .bottom(px(44.))
                        .items_center()
                        .gap_2()
                        .children(slide_imdbs.iter().enumerate().map(|(idx, imdb_opt)| {
                            let is_active = idx == active_idx;
                            let imdb_for_fetch = imdb_opt.clone();
                            div()
                                .id(SharedString::from(format!("hero-dot-{idx}")))
                                .h(px(8.))
                                .w(if is_active { px(26.) } else { px(8.) })
                                .rounded(px(99.))
                                .bg(if is_active {
                                    rgb(PEARL).into()
                                } else {
                                    hsla(0., 0., 1., 0.28)
                                })
                                .cursor_pointer()
                                .hover(|s| if is_active { s } else { s.bg(hsla(0., 0., 1., 0.56)) })
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.home_hero_index = idx;
                                    if let Some(tt) = imdb_for_fetch.as_deref() {
                                        this.prefetch_hero_art(tt.to_string(), None, cx);
                                    }
                                    cx.notify();
                                }))
                        })),
                )
            })
    }

    fn render_home_channels_rail(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let sources = self
            .status
            .as_ref()
            .map(|s| s.sources.clone())
            .unwrap_or_default();
        let discovered = self
            .status
            .as_ref()
            .map(|s| s.discovered_sources.clone())
            .unwrap_or_default();

        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_lg()
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(PEARL))
                            .child("Channels & Libraries"),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child("Explore any user's movies, shows, videos & music"),
                    ),
            )
            .child(
                h_flex()
                    .id("home-channels-rail")
                    .w_full()
                    .overflow_x_scroll()
                    .gap_3()
                    .pb_2()
                    .children(sources.into_iter().enumerate().map(|(i, src)| {
                        let name = self.channel_display_name(&src.key);
                        let sk = src.key.clone();
                        let count = self
                            .entries
                            .iter()
                            .filter(|e| e.source.eq_ignore_ascii_case(&src.key))
                            .count();
                        let seed = sleeve_hash(&src.key);
                        let hue = (seed % 360) as f32 / 360.0;
                        let role = if src.primary || src.writable { "Your library" } else { "Followed" };

                        h_flex()
                            .id(SharedString::from(format!("home-ch-{i}")))
                            .flex_none()
                            .w(px(236.))
                            .items_center()
                            .gap_3()
                            .p_3()
                            .rounded(px(16.))
                            .bg(hsla(0., 0., 1., 0.04))
                            .border_1()
                            .border_color(hsla(0., 0., 1., 0.09))
                            .cursor_pointer()
                            .hover(|s| {
                                s.bg(hsla(0., 0., 1., 0.09))
                                    .border_color(hsla(256. / 360., 0.85, 0.74, 0.40))
                            })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_channel_library(sk.clone(), cx);
                            }))
                            .child(
                                div()
                                    .flex_none()
                                    .size(px(44.))
                                    .rounded(px(99.))
                                    .bg(hsla(hue, 0.56, 0.34, 1.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_sm()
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
                                            .truncate()
                                            .child(format!("{role} · {}", plural(count, "item", "items"))),
                                    ),
                            )
                    }))
                    .children(discovered.into_iter().enumerate().map(|(i, disc)| {
                        let title = if disc.title.trim().is_empty() {
                            self.channel_display_name(&disc.key)
                        } else {
                            disc.title.clone()
                        };
                        let key_follow = disc.key.clone();
                        let seed = sleeve_hash(&disc.key);
                        let hue = (seed % 360) as f32 / 360.0;
                        h_flex()
                            .id(SharedString::from(format!("home-disc-ch-{i}")))
                            .flex_none()
                            .w(px(236.))
                            .items_center()
                            .gap_3()
                            .p_3()
                            .rounded(px(16.))
                            .bg(hsla(156. / 360., 0.50, 0.14, 0.24))
                            .border_1()
                            .border_color(hsla(156. / 360., 0.65, 0.45, 0.32))
                            .cursor_pointer()
                            .hover(|s| s.bg(hsla(156. / 360., 0.50, 0.20, 0.34)))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_uri_or_key(key_follow.clone(), cx);
                                this.open_channel_library(key_follow.clone(), cx);
                            }))
                            .child(
                                div()
                                    .flex_none()
                                    .size(px(44.))
                                    .rounded(px(99.))
                                    .bg(hsla(hue, 0.56, 0.34, 1.0))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_sm()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(PEARL))
                                    .child(monogram(&title)),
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
                                            .child(title),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(ACCENT))
                                            .truncate()
                                            .child("Nearby · Click to follow & explore"),
                                    ),
                            )
                    })),
            )
    }

    fn render_continue_watching_rail(&self, videos: &[ResumeVideo], cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Continue Watching"))
            .child(
                h_flex()
                    .id("home-cw-rail")
                    .w_full()
                    .overflow_x_scroll()
                    .gap_4()
                    .pb_2()
                    .children(videos.iter().take(10).map(|item| {
                        let entry = item.entry.clone();
                        let pos = item.position_ms;
                        let title = if !entry.base_title.is_empty() {
                            entry.base_title.clone()
                        } else {
                            entry.title.clone()
                        };
                        let sub = format!("{} · {}", label(&entry), format_time_left(item.remaining_ms));
                        let ratio = item.ratio;
                        let imdb = self
                            .catalog
                            .movies
                            .iter()
                            .chain(self.catalog.series.iter())
                            .find(|t| t.items.iter().any(|i| i.entry.key == entry.key || i.entry.id == entry.id))
                            .and_then(|t| t.imdb.as_deref());
                        let backdrop = self.video_backdrop_image(imdb);

                        let overlay_scrim = linear_gradient(
                            180.,
                            linear_color_stop(hsla(0., 0., 0., 0.0), 0.0),
                            linear_color_stop(hsla(0., 0., 0., 0.88), 1.0),
                        );

                        div()
                            .id(SharedString::from(format!("cw-{}", entry.key)))
                            .relative()
                            .flex_none()
                            .w(px(280.))
                            .h(px(158.))
                            .rounded(px(14.))
                            .overflow_hidden()
                            .bg(rgb(CARD_ELEVATED))
                            .border_1()
                            .border_color(hsla(0., 0., 1., 0.09))
                            .cursor_pointer()
                            .hover(|s| s.border_color(hsla(0., 0., 1., 0.24)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.activate_entry(entry.clone(), Some(pos), window, cx);
                            }))
                            .child(video_art_with_poster(&title, None, backdrop, 280., 158.))
                            .child(
                                div()
                                    .absolute()
                                    .left_0()
                                    .right_0()
                                    .bottom_0()
                                    .h(px(84.))
                                    .bg(overlay_scrim),
                            )
                            // Title + time left overlaid cleanly inside the bottom of the 16:9 card (ref-home.png)
                            .child(
                                h_flex()
                                    .absolute()
                                    .left_0()
                                    .right_0()
                                    .bottom(px(12.))
                                    .px_3p5()
                                    .items_end()
                                    .justify_between()
                                    .gap_2()
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .text_sm()
                                            .font_weight(FontWeight::BOLD)
                                            .text_color(rgb(PEARL))
                                            .truncate()
                                            .child(title),
                                    )
                                    .child(
                                        div()
                                            .flex_none()
                                            .text_xs()
                                            .font_weight(FontWeight::MEDIUM)
                                            .text_color(hsla(0., 0., 1., 0.72))
                                            .child(sub),
                                    ),
                            )
                            .child(
                                div()
                                    .absolute()
                                    .left_0()
                                    .right_0()
                                    .bottom_0()
                                    .h(px(3.))
                                    .bg(hsla(0., 0., 1., 0.16))
                                    .child(div().h_full().w(relative(ratio)).bg(rgb(BRAND_HOVER))),
                            )
                    })),
            )
    }

    fn render_home_albums(&self, albums_preview: Vec<AlbumTile>, cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Albums"))
                    .child(
                        Button::new("home-all-albums")
                            .ghost()
                            .small()
                            .label("See all")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.open_room(Room::Listen(ListenTab::Albums), cx);
                            })),
                    ),
            )
            .child(
                h_flex()
                    .id("home-albums-rail")
                    .w_full()
                    .overflow_x_scroll()
                    .gap_4()
                    .pb_2()
                    .children(albums_preview.into_iter().map(|alb| {
                        let a_key = alb.key.clone();
                        let cover = self.album_cover(&alb.artist, &alb.album);
                        v_flex()
                            .id(SharedString::from(format!("home-alb-{}", alb.key)))
                            .flex_none()
                            .w(px(156.))
                            .gap_2()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Album(a_key.clone()), cx);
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
                    })),
            )
    }

    fn render_home_videos(
        &self,
        video_preview: Vec<VideoTile>,
        show_clips_instead: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let heading = if show_clips_instead { "Clips" } else { "Your Library" };
        let target_room = if show_clips_instead {
            Room::Watch(WatchKind::Clips)
        } else {
            Room::Watch(WatchKind::All)
        };
        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child(heading))
                    .child(
                        Button::new("home-all-video")
                            .ghost()
                            .small()
                            .label("See all")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_room(target_room.clone(), cx);
                            })),
                    ),
            )
            .child(
                h_flex()
                    .id("home-videos-rail")
                    .w_full()
                    .overflow_x_scroll()
                    .gap_4()
                    .pb_2()
                    .children(video_preview.into_iter().map(|tile| {
                        let t_key = tile.key.clone();
                        let w = if show_clips_instead { 244. } else { 156. };
                        let h = if show_clips_instead { 138. } else { 234. };
                        let sub = tile.year.clone().unwrap_or_else(|| match tile.kind {
                            VideoKind::Series => "TV Series".to_string(),
                            VideoKind::Movie => "Movie".to_string(),
                            VideoKind::Clip => "Clip".to_string(),
                        });
                        v_flex()
                            .id(SharedString::from(format!("home-vid-{}", tile.key)))
                            .flex_none()
                            .w(px(w))
                            .gap_2()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Title(t_key.clone()), cx);
                            }))
                            .child(video_art_with_poster(
                                &tile.title,
                                None,
                                if show_clips_instead { None } else { self.video_poster_image(&tile) },
                                w,
                                h,
                            ))
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(INK))
                                            .truncate()
                                            .child(tile.title),
                                    )
                                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                            )
                    })),
            )
    }

    /// Reusable borderless 2:3 single-row horizontal scrolling cinema rail shared by Home, Watch & Find.
    pub(crate) fn render_cinema_browse_rail(
        &self,
        heading: &'static str,
        id_prefix: &'static str,
        items: &[CatalogBrowseItem],
        cx: &mut Context<Self>,
    ) -> Div {
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child(heading))
            .child(
                h_flex()
                    .id(SharedString::from(format!("{id_prefix}-rail")))
                    .w_full()
                    .overflow_x_scroll()
                    .gap_4()
                    .pb_2()
                    .children(items.iter().take(18).map(|item| {
                        let imdb = item.imdb_id.clone();
                        let mt = item.media_type.clone();
                        let poster: Option<Arc<Image>> = self
                            .discover_thumbs
                            .get(&format!("poster:{}", item.imdb_id))
                            .cloned();
                        let sub = match (item.year, item.rating.trim().is_empty()) {
                            (Some(y), false) => format!("{y} · ★ {}", item.rating.trim()),
                            (Some(y), true) => y.to_string(),
                            (None, false) => format!("★ {}", item.rating.trim()),
                            (None, true) => String::new(),
                        };
                        v_flex()
                            .id(SharedString::from(format!("{id_prefix}-{}", item.imdb_id)))
                            .flex_none()
                            .w(px(156.))
                            .gap_2()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_catalog_title(imdb.clone(), mt.clone(), cx);
                            }))
                            .child(video_art_with_poster(&item.title, None, poster, 156., 234.))
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(INK))
                                            .truncate()
                                            .child(item.title.clone()),
                                    )
                                    .when(!sub.is_empty(), |col| {
                                        col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
                                    }),
                            )
                    })),
            )
    }
}
