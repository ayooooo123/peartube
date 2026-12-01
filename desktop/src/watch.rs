//! Watch room sharing one video library, plus the Title detail page for movies
//! (all versions), series (seasons, episodes, `Next episode`), and clips.

#![forbid(unsafe_code)]

use std::ops::Range;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::{Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::Entry;

use crate::app::{DetailView, PearTube, Room, WatchKind, watch_progress_for};
use crate::catalog::{VideoKind, VideoTile, format_time_left, is_saved, plural, sleeve_hash};
use crate::external_api::{ExternalSearchRequest, PlayTargetMeta};
use crate::home::ResumeVideo;
use crate::list::{column, detail_column, floating_back_pill, format_bytes, grid_columns, label};
use crate::sleeves::{
    held_dot, hero_primary_btn, hero_progress_bar, hero_secondary_btn,
    hero_surface_with_backdrop, video_art_with_poster,
};
use crate::theme::{ACCENT, BG, BRAND, BRAND_HOVER, CARD, CARD_ELEVATED, DIM, GLASS_BORDER, INK, LINE, PEARL, PEARL_INK, cubic_scrim};
use crate::video_queue::{VideoQueueItem, build_library_series_queue};

type FeaturedHeroTuple = (
    &'static str,
    String,
    String,
    (usize, usize, bool),
    String,
    Option<f32>,
    Option<(Entry, Option<u64>, bool)>,
    Option<String>,
);

fn featured_hero_data(resume: Option<&ResumeVideo>, tile: Option<VideoTile>) -> Option<FeaturedHeroTuple> {
    if let Some(r) = resume {
        let name = if !r.entry.base_title.is_empty() {
            r.entry.base_title.clone()
        } else {
            r.entry.title.clone()
        };
        let line = format!("{} · {}", label(&r.entry), format_time_left(r.remaining_ms));
        let (saved, total, partial, state) = if let Some(t) = &tile {
            (t.saved, t.items.len(), t.partial, t.state_label())
        } else {
            let s = usize::from(is_saved(&r.entry));
            let p = r.entry.cached_bytes > 0 && s == 0;
            let st = if s > 0 {
                "Saved here"
            } else if p {
                "Partly saved"
            } else {
                "On the network"
            };
            (s, 1, p, st.to_string())
        };
        return Some((
            "CONTINUE",
            name,
            line,
            (saved, total, partial),
            state,
            Some(r.ratio),
            Some((r.entry.clone(), Some(r.position_ms), true)),
            tile.map(|t| t.key),
        ));
    }
    let t = tile?;
    let play_entry = t.items.first().map(|i| (i.entry.clone(), None, false));
    let eye = if t.saved > 0 { "ON THIS RELAY" } else { "IN YOUR LIBRARY" };
    let line = t.subtitle_line(format_bytes);
    let state = t.state_label();
    Some((
        eye,
        t.title.clone(),
        line,
        (t.saved, t.items.len(), t.partial),
        state,
        None,
        play_entry,
        Some(t.key),
    ))
}

impl PearTube {
    pub fn render_watch(&self, kind: WatchKind, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let has_videos = !self.catalog.movies.is_empty()
            || !self.catalog.series.is_empty()
            || !self.catalog.clips.is_empty();

        let top_bar = self.render_watch_top_bar(cx);
        if kind == WatchKind::Creators {
            let filters = self.render_watch_row_filters(
                &kind,
                self.catalog.movies.len() + self.catalog.series.len() + self.catalog.clips.len(),
                self.catalog.movies.len(),
                self.catalog.series.len(),
                self.catalog.clips.len(),
                cx,
            );
            return column()
                .pt(px(62.))
                .pb_24()
                .gap_6()
                .child(top_bar)
                .child(filters)
                .child(self.render_discover_follow_bar(cx))
                .child(self.render_discover_filters(cx))
                .child(self.render_discover_items_section(true, cx))
                .into_any_element();
        }
        if has_videos && !matches!(kind, WatchKind::All | WatchKind::Creators) {
            return self
                .render_watch_virtual_rows(kind, top_bar, window, cx)
                .into_any_element();
        }
        let watch_hero = self.render_watch_cinema_hero(cx);
        let body: AnyElement = if !has_videos {
            let filters = self.render_watch_row_filters(&kind, 0, 0, 0, 0, cx);
            let p2p_only = self.is_p2p_only_metadata();
            let movies = if p2p_only {
                Vec::new()
            } else {
                self.external_catalog.home_movies.clone()
            };
            let series = if p2p_only {
                Vec::new()
            } else {
                self.external_catalog.home_series.clone()
            };
            let show_movies = matches!(kind, WatchKind::All | WatchKind::Movies) && !movies.is_empty();
            let show_series = matches!(kind, WatchKind::All | WatchKind::Series) && !series.is_empty();
            v_flex()
                .gap_6()
                .child(filters)
                .when(!show_movies && !show_series && !p2p_only && self.external_catalog.home_loading, |col| {
                    col.child(div().py_12().text_sm().text_color(rgb(DIM)).child("Loading movies & shows…"))
                })
                .when(show_movies, |col| {
                    col.child(self.render_cinema_browse_rail("Trending Movies", "watch-tr-mov", &movies, cx))
                })
                .when(show_series, |col| {
                    col.child(self.render_cinema_browse_rail("Popular TV Shows", "watch-pop-tv", &series, cx))
                })
                .when(!show_movies && !show_series && (p2p_only || !self.external_catalog.home_loading), |col| {
                    col.child(
                        div()
                            .py_16()
                            .text_center()
                            .text_color(rgb(DIM))
                            .child("Nothing to watch yet."),
                    )
                })
                .into_any_element()
        } else {
            self.render_watch_rows(kind, cx).into_any_element()
        };

        if let Some(hero) = watch_hero {
            v_flex()
                .w_full()
                .pb_24()
                .gap_6()
                .child(hero)
                .child(column().gap_6().child(body))
                .into_any_element()
        } else {
            column().pt(px(62.)).pb_24().gap_6().child(top_bar).child(body).into_any_element()
        }
    }

    fn render_watch_cinema_hero(&self, cx: &mut Context<Self>) -> Option<Div> {
        let p2p_only = self.is_p2p_only_metadata();
        let (eyebrow, title, year, rating, runtime, synopsis, saved, backdrop, logo, primary_btn, secondary_btn) =
            if let Some(tile) = self
                .catalog
                .movies
                .iter()
                .chain(self.catalog.series.iter())
                .find(|t| t.imdb.is_some())
                .or_else(|| self.catalog.movies.first())
                .or_else(|| self.catalog.series.first())
                .cloned()
            {
                let bg = self.video_backdrop_image(tile.imdb.as_deref());
                let logo = self.video_logo_image(tile.imdb.as_deref());
                let first_e = tile.items.first().map(|i| i.entry.clone());
                let tk1 = tile.key.clone();
                let tk2 = tile.key.clone();
                let primary = hero_primary_btn("watch-hero-play", Some(Lucide::Play), "Play").on_click(
                    cx.listener(move |this, _, window, cx| {
                        if let Some(e) = first_e.clone() {
                            this.activate_entry(e, None, window, cx);
                        } else {
                            this.open_detail(DetailView::Title(tk1.clone()), cx);
                        }
                    }),
                );
                let secondary = hero_secondary_btn("watch-hero-det", None, "Details").on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.open_detail(DetailView::Title(tk2.clone()), cx);
                    }),
                );
                (
                    if tile.kind == VideoKind::Series { "FEATURED TV SHOW" } else { "FEATURED MOVIE" },
                    tile.title,
                    tile.year.unwrap_or_default(),
                    String::new(),
                    String::new(),
                    String::new(),
                    tile.saved > 0,
                    bg,
                    logo,
                    primary,
                    secondary,
                )
            } else if !p2p_only
                && let Some(item) = self
                    .external_catalog
                    .home_movies
                    .first()
                    .or_else(|| self.external_catalog.home_series.first())
                    .cloned()
            {
                let bg = self
                    .video_backdrop_image(Some(item.imdb_id.as_str()))
                    .or_else(|| self.discover_thumbs.get(&format!("poster:{}", item.imdb_id)).cloned());
                let logo = self.video_logo_image(Some(item.imdb_id.as_str()));
                let id1 = item.imdb_id.clone();
                let mt1 = item.media_type.clone();
                let id2 = item.imdb_id.clone();
                let mt2 = item.media_type.clone();
                let primary = hero_primary_btn("watch-hero-play", Some(Lucide::Play), "Play").on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.open_catalog_title(id1.clone(), mt1.clone(), cx);
                    }),
                );
                let secondary = hero_secondary_btn("watch-hero-det", None, "Details").on_click(
                    cx.listener(move |this, _, _, cx| {
                        this.open_catalog_title(id2.clone(), mt2.clone(), cx);
                    }),
                );
                (
                    if item.media_type == "series" { "POPULAR TV SHOW" } else { "FEATURED MOVIE" },
                    item.title,
                    item.year.map(|y| y.to_string()).unwrap_or_default(),
                    item.rating,
                    item.runtime,
                    item.description,
                    false,
                    bg,
                    logo,
                    primary,
                    secondary,
                )
            } else {
                return None;
            };

        let left_scrim = linear_gradient(
            90.,
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.90), 0.0),
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.08), 0.70),
        );
        let mut meta_parts = Vec::new();
        if !year.is_empty() {
            meta_parts.push(year);
        }
        if !runtime.is_empty() {
            meta_parts.push(runtime);
        }
        if !rating.trim().is_empty() {
            meta_parts.push(format!("★ {}", rating.trim()));
        }
        let meta_line = meta_parts.join(" · ");

        Some(
            div()
                .relative()
                .w_full()
                .h(px(480.))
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
                                .pl(px(108.))
                                .pr(px(44.))
                                .pb(px(36.))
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
                                                .h(px(76.))
                                                .overflow_hidden()
                                                .flex()
                                                .items_center()
                                                .child(img(logo_img).size_full().object_fit(ObjectFit::Contain))
                                                .into_any_element()
                                        } else {
                                            div()
                                                .text_size(px(44.))
                                                .line_height(px(48.))
                                                .font_weight(FontWeight::EXTRA_BOLD)
                                                .text_color(rgb(PEARL))
                                                .child(title)
                                                .into_any_element()
                                        })
                                        .when(!meta_line.is_empty() || saved, |col| {
                                            col.child(
                                                h_flex()
                                                    .items_center()
                                                    .gap_2()
                                                    .when(!meta_line.is_empty(), |r| {
                                                        r.child(
                                                            div()
                                                                .text_sm()
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .text_color(hsla(0., 0., 1., 0.78))
                                                                .child(meta_line),
                                                        )
                                                    })
                                                    .when(saved, |r| {
                                                        r.child(
                                                            div()
                                                                .px_2()
                                                                .py_0p5()
                                                                .rounded(px(6.))
                                                                .bg(hsla(152. / 360., 0.70, 0.40, 0.18))
                                                                .border_1()
                                                                .border_color(hsla(152. / 360., 0.70, 0.50, 0.38))
                                                                .text_size(px(11.))
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .text_color(rgb(ACCENT))
                                                                .child("Saved"),
                                                        )
                                                    }),
                                            )
                                        })
                                        .when(!synopsis.trim().is_empty(), |col| {
                                            let t = synopsis.trim();
                                            let clipped: String = if t.chars().count() > 165 {
                                                format!("{}…", t.chars().take(164).collect::<String>().trim_end())
                                            } else {
                                                t.to_string()
                                            };
                                            col.child(
                                                div()
                                                    .text_sm()
                                                    .line_height(px(21.))
                                                    .text_color(hsla(0., 0., 1., 0.74))
                                                    .child(clipped),
                                            )
                                        })
                                        .child(h_flex().gap_3().pt_2().child(primary_btn).child(secondary_btn)),
                                ),
                        ),
                ),
        )
    }

    fn render_watch_virtual_rows(
        &self,
        kind: WatchKind,
        top_bar: impl IntoElement,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let saved_only = self.watch_saved_only;
        let source_filter = self.watch_source_filter.as_deref();
        let matches_tile = |t: &VideoTile| -> bool {
            let pass_saved = !saved_only || t.saved > 0;
            let pass_src = source_filter
                .is_none_or(|src| t.items.iter().any(|i| i.entry.source == src));
            pass_saved && pass_src
        };

        let movie_indices: Vec<usize> = self
            .catalog
            .movies
            .iter()
            .enumerate()
            .filter(|(_, t)| matches_tile(t))
            .map(|(i, _)| i)
            .collect();
        let series_indices: Vec<usize> = self
            .catalog
            .series
            .iter()
            .enumerate()
            .filter(|(_, t)| matches_tile(t))
            .map(|(i, _)| i)
            .collect();
        let clip_indices: Vec<usize> = self
            .catalog
            .clips
            .iter()
            .enumerate()
            .filter(|(_, t)| matches_tile(t))
            .map(|(i, _)| i)
            .collect();
        let all_count = movie_indices.len() + series_indices.len() + clip_indices.len();
        let filters = self.render_watch_row_filters(
            &kind,
            all_count,
            movie_indices.len(),
            series_indices.len(),
            clip_indices.len(),
            cx,
        );
        let body = match kind {
            WatchKind::Movies => self.render_virtual_video_grid(VideoKind::Movie, movie_indices, window, cx),
            WatchKind::Series => self.render_virtual_video_grid(VideoKind::Series, series_indices, window, cx),
            WatchKind::Clips => self.render_virtual_video_grid(VideoKind::Clip, clip_indices, window, cx),
            WatchKind::All | WatchKind::Creators => unreachable!(),
        };

        v_flex()
            .size_full()
            .child(column().pt_6().pb_4().gap_4().child(top_bar).child(filters))
            .child(div().flex_1().min_h_0().size_full().child(body))
    }

    fn render_watch_top_bar(&self, _cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let total = self.catalog.movies.len() + self.catalog.series.len() + self.catalog.clips.len();
        h_flex()
            .justify_between()
            .items_center()
            .gap_3()
            .child(div().text_2xl().font_weight(FontWeight::BOLD).child("Watch"))
            .when(total > 0, |bar| {
                bar.child(
                    div()
                        .text_sm()
                        .text_color(rgb(DIM))
                        .child(plural(total, "title", "titles")),
                )
            })
    }

    fn render_watch_rows(&self, kind: WatchKind, cx: &mut Context<Self>) -> impl IntoElement {
        let saved_only = self.watch_saved_only;
        let source_filter = self.watch_source_filter.as_deref();
        let matches_tile = |t: &VideoTile| -> bool {
            let pass_saved = !saved_only || t.saved > 0;
            let pass_src = source_filter
                .is_none_or(|src| t.items.iter().any(|i| i.entry.source == src));
            pass_saved && pass_src
        };

        let movies: Vec<&VideoTile> = self.catalog.movies.iter().filter(|t| matches_tile(t)).collect();
        let series: Vec<&VideoTile> = self.catalog.series.iter().filter(|t| matches_tile(t)).collect();
        let clips: Vec<&VideoTile> = self.catalog.clips.iter().filter(|t| matches_tile(t)).collect();
        let all_count = movies.len() + series.len() + clips.len();
        let keep_watching = self.unfinished_videos();

        let mut ms_combined: Vec<&VideoTile> = movies.iter().chain(series.iter()).copied().collect();
        ms_combined.sort_by_key(|a| a.title.to_lowercase());

        let featured_hero = if kind == WatchKind::All {
            self.render_watch_featured_hero(&keep_watching, &ms_combined, &clips, cx)
        } else {
            None
        };

        v_flex()
            .gap_6()
            .when_some(featured_hero, |this, hero| this.child(hero))
            .child(self.render_watch_row_filters(&kind, all_count, movies.len(), series.len(), clips.len(), cx))
            .when(kind == WatchKind::All && keep_watching.len() > 1, |this| {
                this.child(self.render_keep_watching_rail(keep_watching, cx))
            })
            .when(kind == WatchKind::All, |this| {
                this.when(all_count == 0, |d| {
                    d.child(div().py_16().text_center().text_color(rgb(DIM)).child("No videos match that filter."))
                })
                .when(!ms_combined.is_empty(), |d| {
                    d.child(self.render_poster_grid("Movies and series", &ms_combined, cx))
                })
                .when(!clips.is_empty(), |d| {
                    d.child(self.render_clips_grid("Clips", &clips, cx))
                })
            })
            .when(kind == WatchKind::Movies, |this| {
                if movies.is_empty() {
                    this.child(div().py_16().text_center().text_color(rgb(DIM)).child("No movies match that filter."))
                } else {
                    this.child(self.render_poster_grid("Movies", &movies, cx))
                }
            })
            .when(kind == WatchKind::Series, |this| {
                if series.is_empty() {
                    this.child(div().py_16().text_center().text_color(rgb(DIM)).child("No series match that filter."))
                } else {
                    this.child(self.render_poster_grid("Series", &series, cx))
                }
            })
            .when(kind == WatchKind::Clips, |this| {
                if clips.is_empty() {
                    this.child(div().py_16().text_center().text_color(rgb(DIM)).child("No clips match that filter."))
                } else {
                    this.child(self.render_clips_grid("Clips", &clips, cx))
                }
            })
    }

    fn render_watch_featured_hero(
        &self,
        keep_watching: &[ResumeVideo],
        ms_combined: &[&VideoTile],
        clips: &[&VideoTile],
        cx: &mut Context<Self>,
    ) -> Option<Div> {
        let resume = keep_watching.first();
        let tile = if let Some(r) = resume {
            self.catalog
                .movies
                .iter()
                .chain(self.catalog.series.iter())
                .chain(self.catalog.clips.iter())
                .find(|t| t.items.iter().any(|i| i.entry.key == r.entry.key || i.entry.id == r.entry.id))
                .cloned()
        } else {
            ms_combined
                .iter()
                .copied()
                .find(|t| t.saved > 0)
                .or_else(|| ms_combined.first().copied())
                .or_else(|| clips.iter().copied().find(|t| t.saved > 0))
                .or_else(|| clips.first().copied())
                .cloned()
        };

        let hero_imdb = tile.as_ref().and_then(|t| t.imdb.as_deref());
        let hero_backdrop = self.video_backdrop_image(hero_imdb);
        let (eyebrow, title, facts, saved_counts, state_txt, ratio, primary_play, details_key) =
            featured_hero_data(resume, tile)?;

        let hue_deg = sleeve_hash(&title) % 360;
        let title_px = if title.chars().count() > 26 { 28. } else { 40. };
        let display_title = title.to_uppercase();

        Some(
            hero_surface_with_backdrop(hue_deg, true, hero_backdrop)
                .w_full()
                .min_h(px(300.))
                .p_7()
                .justify_end()
                .child(
                    v_flex()
                        .relative()
                        .w_full()
                        .gap_3()
                        .child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::BOLD)
                                .text_color(hsla(0., 0., 1., 0.80))
                                .child(eyebrow),
                        )
                        .child(
                            div()
                                .max_w(px(640.))
                                .text_size(px(title_px))
                                .line_height(relative(0.96))
                                .font_weight(FontWeight::EXTRA_BOLD)
                                .text_color(rgb(0xffffff))
                                .child(display_title),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .flex_wrap()
                                .gap_2p5()
                                .text_sm()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(hsla(0., 0., 1., 0.90))
                                .child(facts)
                                .child(held_dot(saved_counts.0, saved_counts.1, saved_counts.2))
                                .child(state_txt),
                        )
                        .when_some(ratio, |col, r| col.child(hero_progress_bar(r)))
                        .child(
                            h_flex()
                                .pt_1()
                                .gap_2p5()
                                .flex_wrap()
                                .when_some(primary_play, |row, (entry, pos, is_resume)| {
                                    let lbl = if is_resume { "Continue" } else { "Play" };
                                    row.child(
                                        hero_primary_btn("watch-hero-play", Some(Lucide::Play), lbl)
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.activate_entry(entry.clone(), pos, window, cx);
                                            })),
                                    )
                                })
                                .when_some(details_key, |row, tk| {
                                    row.child(
                                        hero_secondary_btn("watch-hero-details", None, "Details")
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.open_detail(DetailView::Title(tk.clone()), cx);
                                            })),
                                    )
                                }),
                        ),
                ),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn render_watch_row_filters(
        &self,
        kind: &WatchKind,
        all_count: usize,
        movies_len: usize,
        series_len: usize,
        clips_len: usize,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let chip = |id: &'static str, txt: String, target: WatchKind, cx: &mut Context<Self>| {
            let active = *kind == target;
            div()
                .id(id)
                .px_3p5()
                .py_1p5()
                .rounded(px(99.))
                .bg(if active {
                    Hsla::from(rgb(PEARL))
                } else {
                    hsla(0., 0., 1., 0.06)
                })
                .border_1()
                .border_color(if active {
                    Hsla::from(rgb(PEARL))
                } else {
                    GLASS_BORDER
                })
                .text_xs()
                .font_weight(if active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                .text_color(if active { rgb(PEARL_INK) } else { rgb(DIM) })
                .cursor_pointer()
                .hover(|s| if active { s } else { s.text_color(rgb(INK)).bg(hsla(0., 0., 1., 0.11)) })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.open_room(Room::Watch(target.clone()), cx);
                }))
                .child(txt)
        };
        let sources = self.status.as_ref().map(|s| s.sources.clone()).unwrap_or_default();
        let has_local = all_count > 0 || movies_len > 0 || series_len > 0 || clips_len > 0;

        v_flex()
            .gap_2p5()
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
                            .child(chip("watch-all", "All".to_string(), WatchKind::All, cx))
                            .child(chip("watch-movies", "Movies".to_string(), WatchKind::Movies, cx))
                            .child(chip("watch-series", "TV Shows".to_string(), WatchKind::Series, cx))
                            .child(chip("watch-creators", "Creators".to_string(), WatchKind::Creators, cx))
                            .when(clips_len > 0, |row| {
                                row.child(chip("watch-clips", "Clips".to_string(), WatchKind::Clips, cx))
                            }),
                    )
                    .when(has_local && *kind != WatchKind::Creators, |row| {
                        row.child(
                            Checkbox::new("watch-saved-only")
                                .checked(self.watch_saved_only)
                                .label("Saved here")
                                .on_click(cx.listener(|this, checked: &bool, _, cx| {
                                    this.watch_saved_only = *checked;
                                    cx.notify();
                                })),
                        )
                    }),
            )
            .when(sources.len() > 1, |this| {
                this.child(
                    h_flex()
                        .gap_1p5()
                        .flex_wrap()
                        .child({
                            let active = self.watch_source_filter.is_none();
                            div()
                                .id("watch-src-all")
                                .px_2p5()
                                .py_0p5()
                                .rounded(px(99.))
                                .bg(if active { Hsla::from(rgb(CARD_ELEVATED)) } else { transparent_black() })
                                .border_1()
                                .border_color(if active { rgb(BRAND) } else { rgb(LINE) })
                                .text_xs()
                                .text_color(if active { rgb(INK) } else { rgb(DIM) })
                                .cursor_pointer()
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.watch_source_filter = None;
                                    cx.notify();
                                }))
                                .child("All channels")
                        })
                        .children(sources.iter().take(12).map(|src| {
                            let sk = src.key.clone();
                            let active = self.watch_source_filter.as_deref() == Some(src.key.as_str());
                            let name = if !src.alias.is_empty() {
                                src.alias.clone()
                            } else if src.primary {
                                "Main channel".to_string()
                            } else {
                                let short: String = src.key.chars().take(6).collect();
                                format!("{short}…")
                            };
                            div()
                                .id(SharedString::from(format!("watch-src-{}", src.key)))
                                .px_2p5()
                                .py_0p5()
                                .rounded(px(99.))
                                .bg(if active { Hsla::from(rgb(CARD_ELEVATED)) } else { transparent_black() })
                                .border_1()
                                .border_color(if active { rgb(BRAND) } else { rgb(LINE) })
                                .text_xs()
                                .text_color(if active { rgb(INK) } else { rgb(DIM) })
                                .cursor_pointer()
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.watch_source_filter = Some(sk.clone());
                                    this.focus_source_bg(sk.clone(), cx);
                                    cx.notify();
                                }))
                                .child(name)
                        })),
                )
            })
    }

    fn render_keep_watching_rail(&self, keep_watching: Vec<ResumeVideo>, cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child("Keep watching"))
            .child(
                h_flex()
                    .id("watch-keep-rail")
                    .gap_3()
                    .flex_wrap()
                    .children(keep_watching.into_iter().take(4).map(|item| {
                        let e = item.entry.clone();
                        let pos = item.position_ms;
                        let ratio = item.ratio;
                        let title = if !e.base_title.is_empty() { e.base_title.clone() } else { e.title.clone() };
                        let sub = format!("{} · {}", label(&e), format_time_left(item.remaining_ms));
                        v_flex()
                            .id(SharedString::from(format!("kw-{}", e.key)))
                            .w(px(210.))
                            .rounded(px(12.))
                            .bg(rgb(CARD))
                            .border_1()
                            .border_color(rgb(LINE))
                            .overflow_hidden()
                            .cursor_pointer()
                            .hover(|s| s.bg(rgb(CARD_ELEVATED)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.activate_entry(e.clone(), Some(pos), window, cx);
                            }))
                            .p_3()
                            .gap_2()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(title))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
                            .child(
                                div()
                                    .h(px(3.))
                                    .w_full()
                                    .rounded(px(2.))
                                    .bg(hsla(0., 0., 1., 0.08))
                                    .child(div().h_full().rounded(px(2.)).w(relative(ratio)).bg(rgb(BRAND))),
                            )
                    })),
            )
    }

    fn render_video_card(&self, tile: &VideoTile, is_clip: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let tk = tile.key.clone();
        let sub = tile.subtitle_line(format_bytes);
        let (prefix, card_w, art_h, badge) = if is_clip {
            ("clip", 216., 122., Some("Clip"))
        } else {
            let b = match tile.kind {
                VideoKind::Series => Some("Series"),
                VideoKind::Movie => Some("Film"),
                VideoKind::Clip => Some("Clip"),
            };
            ("poster", 154., 228., b)
        };
        v_flex()
            .id(SharedString::from(format!("{prefix}-{}", tile.key)))
            .w(px(card_w))
            .gap_2()
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open_detail(DetailView::Title(tk.clone()), cx);
            }))
            .child(video_art_with_poster(
                &tile.title,
                badge,
                if is_clip { None } else { self.video_poster_image(tile) },
                card_w,
                art_h,
            ))
            .child(
                v_flex()
                    .gap_0p5()
                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(tile.title.clone()))
                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
            )
    }

    fn render_virtual_video_grid(
        &self,
        video_kind: VideoKind,
        indices: Vec<usize>,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (id, heading, empty_text) = match video_kind {
            VideoKind::Movie => ("watch-movies-grid", "Movies", "No movies match that filter."),
            VideoKind::Series => ("watch-series-grid", "Series", "No series match that filter."),
            VideoKind::Clip => ("watch-clips-grid", "Clips", "No clips match that filter."),
        };
        if indices.is_empty() {
            return column()
                .py_16()
                .text_center()
                .text_color(rgb(DIM))
                .child(empty_text)
                .into_any_element();
        }
        let is_clip = video_kind == VideoKind::Clip;
        let cols = grid_columns(window, if is_clip { 216. } else { 154. }, 16.);
        let row_count = indices.len().div_ceil(cols);
        v_flex()
            .size_full()
            .child(column().pb_3().child(div().text_lg().font_weight(FontWeight::BOLD).child(heading)))
            .child(
                div().flex_1().min_h_0().size_full().child(
                    uniform_list(
                        id,
                        row_count,
                        cx.processor(move |this, range: Range<usize>, _, cx| {
                            range
                                .map(|row_idx| {
                                    let start = row_idx * cols;
                                    let end = (start + cols).min(indices.len());
                                    let slice = match video_kind {
                                        VideoKind::Movie => &this.catalog.movies,
                                        VideoKind::Series => &this.catalog.series,
                                        VideoKind::Clip => &this.catalog.clips,
                                    };
                                    let cards: Vec<_> = indices[start..end]
                                        .iter()
                                        .filter_map(|&i| slice.get(i))
                                        .map(|tile| this.render_video_card(tile, is_clip, cx))
                                        .collect();
                                    column().pb_4().child(h_flex().gap_4().children(cards))
                                })
                                .collect()
                        }),
                    )
                    .size_full(),
                ),
            )
            .into_any_element()
    }

    fn render_poster_grid(&self, heading: &'static str, tiles: &[&VideoTile], cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child(heading))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(tiles.iter().map(|tile| self.render_video_card(tile, false, cx))),
            )
    }

    fn render_clips_grid(&self, heading: &'static str, tiles: &[&VideoTile], cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child(heading))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(tiles.iter().map(|tile| self.render_video_card(tile, true, cx))),
            )
    }
}

pub(crate) fn build_title_source_target(
    title: &str,
    imdb: Option<&str>,
    year: Option<u32>,
    episode: Option<(u32, u32)>,
) -> (ExternalSearchRequest, PlayTargetMeta) {
    let clean_imdb = imdb.and_then(crate::external_api::normalize_imdb_code);
    match (clean_imdb.as_deref(), episode) {
        (Some(tt), Some((s, e))) => (
            ExternalSearchRequest::for_episode(tt, title, year, s, e),
            PlayTargetMeta {
                id: format!("imdb:{tt}:s{s:02}e{e:02}"),
                title: title.to_string(),
                year,
                season: Some(s),
                episode: Some(e),
            },
        ),
        (Some(tt), None) => (
            ExternalSearchRequest::for_movie(tt, title, year),
            PlayTargetMeta {
                id: format!("imdb:{tt}"),
                title: title.to_string(),
                year,
                season: None,
                episode: None,
            },
        ),
        (None, Some((s, e))) => (
            ExternalSearchRequest {
                media_type: Some("series".into()),
                title: Some(title.to_string()),
                query: Some(title.to_string()),
                year,
                season: Some(s),
                episode: Some(e),
                ..Default::default()
            },
            PlayTargetMeta {
                id: String::new(),
                title: title.to_string(),
                year,
                season: Some(s),
                episode: Some(e),
            },
        ),
        (None, None) => (
            ExternalSearchRequest {
                media_type: Some("movie".into()),
                title: Some(title.to_string()),
                query: Some(title.to_string()),
                year,
                ..Default::default()
            },
            PlayTargetMeta {
                id: String::new(),
                title: title.to_string(),
                year,
                season: None,
                episode: None,
            },
        ),
    }
}

struct TitleActionTarget {
    primary_entry: Option<Entry>,
    next_ep: Option<Entry>,
    active_season: u32,
}

impl PearTube {
    pub fn render_title_detail(&self, tile_key: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(tile) = self.catalog.video_by_key(tile_key).cloned() else {
            return column()
                .py_12()
                .gap_3()
                .child(div().text_base().text_color(rgb(DIM)).child("This title is no longer in your library."))
                .child(
                    Button::new("vid-missing-back")
                        .ghost()
                        .label("Back")
                        .on_click(cx.listener(|this, _, _, cx| this.close_detail(cx))),
                )
                .into_any_element();
        };

        let (primary_entry, next_ep) = self.resolve_title_resume_entries(&tile);
        let seasons = tile.seasons();
        let active_season = self
            .selected_seasons
            .get(&tile.key)
            .copied()
            .filter(|s| seasons.contains(s))
            .or_else(|| primary_entry.as_ref().and_then(|e| e.season))
            .or_else(|| seasons.first().copied())
            .unwrap_or(1);

        let visible_items: Vec<&Entry> = if tile.kind == VideoKind::Series && seasons.len() > 1 {
            tile.items
                .iter()
                .filter(|i| i.season.is_none_or(|s| s == active_season))
                .map(|i| &i.entry)
                .collect()
        } else {
            tile.items.iter().map(|i| &i.entry).collect()
        };

        let rows_heading = match tile.kind {
            VideoKind::Series => plural(visible_items.len(), "episode", "episodes"),
            VideoKind::Movie if tile.items.len() > 1 => format!("{} versions", tile.items.len()),
            VideoKind::Movie | VideoKind::Clip => "File".to_string(),
        };

        v_flex()
            .w_full()
            .pb_24()
            .gap_6()
            .child(self.render_title_detail_hero(
                &tile,
                TitleActionTarget {
                    primary_entry,
                    next_ep,
                    active_season,
                },
                cx,
            ))
            .child(
                detail_column()
                    .gap_6()
                    .when(tile.kind == VideoKind::Series && seasons.len() > 1, |this| {
                        this.child(self.render_title_season_pills(&tile.key, &seasons, active_season, cx))
                    })
                    .child(
                        v_flex()
                            .gap_2()
                            .child(
                                h_flex()
                                    .justify_between()
                                    .items_center()
                                    .gap_3()
                                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child(rows_heading))
                                    .when(tile.kind == VideoKind::Series && tile.items.len() > 1, |row| {
                                        let blur_on = self.blur_unwatched_spoilers;
                                        row.child(
                                            h_flex()
                                                .id("title-spoiler-blur-toggle")
                                                .h(px(28.))
                                                .px_3()
                                                .gap_1p5()
                                                .items_center()
                                                .rounded(px(99.))
                                                .bg(if blur_on {
                                                    hsla(256. / 360., 0.85, 0.72, 0.20)
                                                } else {
                                                    hsla(0., 0., 1., 0.05)
                                                })
                                                .border_1()
                                                .border_color(if blur_on {
                                                    hsla(256. / 360., 0.85, 0.72, 0.46)
                                                } else {
                                                    crate::sleeves::optical_hairline_color()
                                                })
                                                .text_xs()
                                                .font_weight(FontWeight::SEMIBOLD)
                                                .text_color(if blur_on { rgb(BRAND_HOVER) } else { rgb(DIM) })
                                                .cursor_pointer()
                                                .hover(|s| s.text_color(rgb(PEARL)))
                                                .on_click(cx.listener(|this, _, _, cx| {
                                                    this.blur_unwatched_spoilers = !this.blur_unwatched_spoilers;
                                                    if !this.blur_unwatched_spoilers {
                                                        this.revealed_spoiler_keys.clear();
                                                    }
                                                    cx.notify();
                                                }))
                                                .child(
                                                    Icon::new(if blur_on { Lucide::Lock } else { Lucide::LockOpen })
                                                        .with_size(px(12.))
                                                        .text_color(if blur_on { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                                                )
                                                .child(if blur_on {
                                                    "Spoilers blurred"
                                                } else {
                                                    "Blur unwatched spoilers"
                                                }),
                                        )
                                    }),
                            )
                            .child(
                                v_flex()
                                    .border_t_1()
                                    .border_color(rgb(LINE))
                                    .children(visible_items.into_iter().enumerate().map(|(idx, e)| {
                                        self.render_title_file_row(idx, e, &tile, cx)
                                    })),
                            ),
                    ),
            )
            .into_any_element()
    }

    fn resolve_title_resume_entries(&self, tile: &VideoTile) -> (Option<Entry>, Option<Entry>) {
        if tile.kind == VideoKind::Series {
            let resume_idx = tile
                .items
                .iter()
                .enumerate()
                .filter_map(|(i, item)| {
                    if self.resume_position_for(&item.entry) > 0 {
                        let upd = watch_progress_for(&self.watch_history, &item.entry).map_or(0, |w| w.updated_at);
                        Some((upd, i))
                    } else {
                        None
                    }
                })
                .max_by_key(|(u, _)| *u)
                .map(|(_, i)| i);
            let idx = resume_idx.unwrap_or(0);
            let cur = tile.items.get(idx).map(|i| i.entry.clone());
            let nxt = tile.items.get(idx + 1).map(|i| i.entry.clone());
            (cur, nxt)
        } else {
            (tile.items.first().map(|i| i.entry.clone()), None)
        }
    }

    fn render_title_detail_hero(
        &self,
        tile: &VideoTile,
        target: TitleActionTarget,
        cx: &mut Context<Self>,
    ) -> Div {
        let kind_word = match tile.kind {
            VideoKind::Movie => "MOVIE",
            VideoKind::Series => "TV SERIES",
            VideoKind::Clip => "VIDEO",
        };
        let backdrop = self
            .video_backdrop_image(tile.imdb.as_deref())
            .or_else(|| self.video_poster_image(tile));
        let logo = self.video_logo_image(tile.imdb.as_deref());
        let left_scrim = linear_gradient(
            90.,
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.92), 0.0),
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.14), 0.72),
        );
        let mut facts = vec![tile.subtitle_line(format_bytes)];
        if tile.kind == VideoKind::Series
            && let Some(y) = &tile.year
        {
            facts.insert(0, y.clone());
        }

        div()
            .relative()
            .w_full()
            .min_h(px(420.))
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
            .child(div().absolute().inset_0().bg(left_scrim))
            .child(div().absolute().inset_0().child(cubic_scrim(rgb(BG).into(), 1.0)))
            .child(
                div()
                    .absolute()
                    .top(px(44.))
                    .left(px(48.))
                    .child(floating_back_pill("title-back", cx)),
            )
            .child(
                div()
                    .relative()
                    .w_full()
                    .min_h(px(420.))
                    .flex()
                    .items_end()
                    .child(
                        detail_column().pt(px(110.)).pb_8().child(
                            v_flex()
                                .max_w(px(640.))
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
                                                .text_color(hsla(0., 0., 1., 0.70))
                                                .child(kind_word),
                                        ),
                                )
                                .child(if let Some(logo_img) = logo {
                                    div()
                                        .w(px(340.))
                                        .h(px(72.))
                                        .overflow_hidden()
                                        .flex()
                                        .items_center()
                                        .child(img(logo_img).size_full().object_fit(ObjectFit::Contain))
                                        .into_any_element()
                                } else {
                                    div()
                                        .text_size(px(40.))
                                        .line_height(px(44.))
                                        .font_weight(FontWeight::EXTRA_BOLD)
                                        .text_color(rgb(PEARL))
                                        .child(tile.title.clone())
                                        .into_any_element()
                                })
                                .child(
                                    h_flex()
                                        .items_center()
                                        .gap_2()
                                        .flex_wrap()
                                        .when(tile.saved > 0, |row| {
                                            row.child(
                                                div()
                                                    .px_2p5()
                                                    .py_0p5()
                                                    .rounded(px(99.))
                                                    .bg(hsla(156. / 360., 0.72, 0.44, 0.18))
                                                    .border_1()
                                                    .border_color(hsla(156. / 360., 0.72, 0.54, 0.34))
                                                    .text_xs()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(rgb(ACCENT))
                                                    .child("⚡ Ready Locally"),
                                            )
                                        })
                                        .child(
                                            div()
                                                .px_2p5()
                                                .py_0p5()
                                                .rounded(px(99.))
                                                .bg(hsla(0., 0., 1., 0.10))
                                                .border_1()
                                                .border_color(hsla(0., 0., 1., 0.14))
                                                .text_xs()
                                                .font_weight(FontWeight::MEDIUM)
                                                .text_color(rgb(PEARL))
                                                .child(facts.join(" · ")),
                                        ),
                                )
                                .child(self.render_title_detail_actions(tile, target, cx))
                                .child(self.render_title_provenance(tile, cx)),
                        ),
                    ),
            )
    }

    /// Wave 1 Calm Provenance Truth Line (`12px` tabular) under primary CTA with anchored
    /// 3-row provenance popover (Law 6: zero codec soup or BitTorrent debugger noise).
    fn render_title_provenance(&self, tile: &VideoTile, cx: &mut Context<Self>) -> Div {
        let total_items = tile.items.len();
        let total_bytes: u64 = tile.items.iter().map(|i| i.entry.size).sum();
        let cached_bytes: u64 = tile
            .items
            .iter()
            .map(|i| {
                if i.entry.local {
                    i.entry.size
                } else {
                    i.entry.cached_bytes.min(i.entry.size)
                }
            })
            .sum();
        let origin_name = tile
            .items
            .first()
            .map(|i| i.entry.source.as_str())
            .filter(|s| !s.is_empty())
            .map(|src| {
                let is_own = self
                    .status
                    .as_ref()
                    .is_some_and(|st| st.channel.eq_ignore_ascii_case(src));
                if is_own {
                    "Your library".to_string()
                } else {
                    format!("{}'s library", self.channel_display_name(src))
                }
            })
            .unwrap_or_else(|| "On the network".to_string());

        let state_word = if tile.saved == total_items && total_items > 0 {
            "On device".to_string()
        } else if tile.saved > 0 {
            format!("{} of {} on device", tile.saved, total_items)
        } else {
            origin_name.clone()
        };
        let truth_line = if total_bytes > 0 {
            format!("{state_word} · {} ▾", format_bytes(total_bytes))
        } else {
            format!("{state_word} ▾")
        };
        let has_private = tile.items.iter().any(|i| i.entry.is_private);
        let open = self.provenance_popover_open;

        v_flex()
            .gap_2()
            .child(
                h_flex()
                    .id("title-provenance-trigger")
                    .items_center()
                    .gap_1p5()
                    .py_1()
                    .text_size(px(12.))
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(hsla(0., 0., 1., 0.68))
                    .cursor_pointer()
                    .hover(|s| s.text_color(rgb(PEARL)))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.provenance_popover_open = !this.provenance_popover_open;
                        cx.notify();
                    }))
                    .child(truth_line),
            )
            .when(open, |col| {
                let row = |label_txt: &'static str, val: String| {
                    h_flex()
                        .justify_between()
                        .items_center()
                        .gap_4()
                        .text_xs()
                        .child(div().text_color(rgb(DIM)).child(label_txt))
                        .child(div().font_weight(FontWeight::MEDIUM).text_color(rgb(PEARL)).child(val))
                };
                col.child(
                    v_flex()
                        .max_w(px(360.))
                        .p_3()
                        .gap_2()
                        .rounded(px(12.))
                        .bg(hsla(228. / 360., 0.24, 0.09, 0.94))
                        .border_1()
                        .border_color(crate::sleeves::optical_hairline_color())
                        .shadow_lg()
                        .child(row("Origin", origin_name))
                        .child(row(
                            "Cached locally",
                            if total_bytes > 0 {
                                format!("{} / {}", format_bytes(cached_bytes), format_bytes(total_bytes))
                            } else {
                                tile.state_label()
                            },
                        ))
                        .child(row(
                            "Access",
                            if has_private {
                                "Private channel pass".to_string()
                            } else {
                                format!("{} · Public swarm", plural(total_items, "file", "files"))
                            },
                        )),
                )
            })
    }

    fn render_title_season_pills(
        &self,
        tile_key: &str,
        seasons: &[u32],
        active_season: u32,
        cx: &mut Context<Self>,
    ) -> Div {
        let tile_key_s = tile_key.to_string();
        h_flex()
            .gap_1p5()
            .flex_wrap()
            .children(seasons.iter().copied().map(|s| {
                let tk = tile_key_s.clone();
                let active = s == active_season;
                let btn = Button::new(SharedString::from(format!("det-season-{s}")))
                    .small()
                    .label(format!("Season {s}"));
                let btn = if active { btn.primary() } else { btn.ghost() };
                btn.on_click(cx.listener(move |this, _, _, cx| {
                    this.selected_seasons.insert(tk.clone(), s);
                    cx.notify();
                }))
            }))
    }

    fn render_title_detail_actions(
        &self,
        tile: &VideoTile,
        target: TitleActionTarget,
        cx: &mut Context<Self>,
    ) -> Div {
        let TitleActionTarget {
            primary_entry,
            next_ep,
            active_season,
        } = target;
        let is_series = tile.kind == VideoKind::Series;
        let all_series_items = if is_series {
            build_library_series_queue(tile, None).0
        } else {
            Vec::new()
        };
        let can_shuffle = is_series && all_series_items.len() > 1;
        let tile_for_play = tile.clone();
        let tile_for_next = tile.clone();
        let shuffle_label = format!("{} (Shuffled)", tile.title);

        h_flex()
            .pt_2()
            .gap_2()
            .flex_wrap()
            .when_some(primary_entry.clone(), |row, pe| {
                let cast_e = pe.clone();
                let queue_e = pe.clone();
                let locked = pe.locked;
                let resume_pos = self.resume_position_for(&pe);
                let play_lbl = if is_series {
                    if resume_pos > 0 {
                        format!("Resume {}", label(&pe))
                    } else {
                        format!("Play {}", label(&pe))
                    }
                } else if resume_pos > 0 {
                    "Resume".to_string()
                } else {
                    "Play".to_string()
                };
                row.child(
                    Button::new("title-play-primary")
                        .primary()
                        .icon(Icon::new(Lucide::Play))
                        .label(play_lbl)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            if tile_for_play.kind == VideoKind::Series {
                                let (items, start_idx) = build_library_series_queue(&tile_for_play, Some(&pe));
                                this.start_video_queue(items, start_idx, false, tile_for_play.title.clone(), window, cx);
                            } else {
                                this.activate_entry(pe.clone(), None, window, cx);
                            }
                        })),
                )
                .when(can_shuffle, |r| {
                    let shuf_items = all_series_items.clone();
                    let shuf_lbl = shuffle_label.clone();
                    r.child(
                        Button::new("title-shuffle-series")
                            .icon(Icon::new(Lucide::Shuffle))
                            .label("Shuffle")
                            .tooltip("Shuffle all episodes")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.start_video_queue(shuf_items.clone(), 0, true, shuf_lbl.clone(), window, cx);
                            })),
                    )
                })
                .when(!is_series && !locked, |r| {
                    r.child(
                        Button::new("title-queue-primary")
                            .ghost()
                            .icon(Icon::new(Lucide::Plus))
                            .label("Queue")
                            .tooltip("Add to Up Next")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.enqueue_video(VideoQueueItem::from_entry(queue_e.clone()), false, cx);
                            })),
                    )
                })
                .child(
                    Button::new("title-cast-primary")
                        .icon(Icon::new(Lucide::Tv))
                        .label("Play on a TV")
                        .on_click(cx.listener(move |this, _, window, cx| {
                            let target = this.pending_cast_for(&cast_e, resume_pos);
                            this.open_cast_sheet(Some(target), window, cx);
                        })),
                )
            })
            .when_some(next_ep, |row, ne| {
                let lbl = format!("Next episode ({})", label(&ne));
                row.child(
                    Button::new("title-next-ep")
                        .ghost()
                        .label(lbl)
                        .on_click(cx.listener(move |this, _, window, cx| {
                            let (items, start_idx) = build_library_series_queue(&tile_for_next, Some(&ne));
                            this.start_video_queue(items, start_idx, false, tile_for_next.title.clone(), window, cx);
                        })),
                )
            })
            .when(tile.kind == VideoKind::Movie || tile.kind == VideoKind::Series, |row| {
                row.child(self.render_title_sources_btn(tile, primary_entry.as_ref(), active_season, cx))
            })
    }

    fn render_title_sources_btn(
        &self,
        tile: &VideoTile,
        primary_entry: Option<&Entry>,
        active_season: u32,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let title_s = tile.title.clone();
        let imdb = tile.imdb.clone();
        let year_u = tile.year.as_deref().and_then(|y| y.parse::<u32>().ok());
        let ep_pair = if tile.kind == VideoKind::Series {
            primary_entry
                .filter(|e| e.season == Some(active_season))
                .and_then(|e| e.season.zip(e.episode))
                .or_else(|| {
                    tile.items
                        .iter()
                        .find(|i| i.season == Some(active_season))
                        .and_then(|i| i.season.zip(i.episode))
                })
                .or(Some((active_season, 1)))
        } else {
            None
        };
        Button::new("title-external-sources")
            .ghost()
            .icon(Icon::new(Lucide::SlidersHorizontal))
            .label("Sources")
            .on_click(cx.listener(move |this, _, _, cx| {
                let (req, meta) = build_title_source_target(&title_s, imdb.as_deref(), year_u, ep_pair);
                this.open_sources_picker(req, meta, cx);
            }))
    }

    fn render_title_file_row(&self, idx: usize, entry: &Entry, tile: &VideoTile, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let is_series = tile.kind == VideoKind::Series;
        let active_dl = self.downloads.get(&entry.key).map(|d| {
            let got = d.downloaded.load(std::sync::atomic::Ordering::Relaxed);
            let tot = d.total.max(entry.size);
            (got, tot)
        });
        let ep_code = label(entry);
        let is_watched = watch_progress_for(&self.watch_history, entry)
            .is_some_and(|p| p.position_ms > 0);
        let hide_spoiler = is_series
            && self.blur_unwatched_spoilers
            && !is_watched
            && !self.revealed_spoiler_keys.contains(&entry.key);
        let reveal_key = entry.key.clone();
        let row_title = if is_series {
            format!("{ep_code} · {}", entry.title)
        } else {
            entry.title.clone()
        };
        let saved_here = is_saved(entry);
        let partly_saved = !saved_here && entry.cached_bytes > 0;
        let dot_color = if saved_here {
            rgb(ACCENT)
        } else if partly_saved {
            rgb(BRAND)
        } else {
            rgb(DIM)
        };
        let avail_label = if saved_here {
            "Saved"
        } else if partly_saved {
            "Partly saved"
        } else {
            "On relay"
        };
        let mut meta = vec![format_bytes(entry.size)];
        if let Some((got, tot)) = active_dl {
            if tot > 0 {
                meta.push(format!("Downloading {:.0}%", (got as f64 / tot as f64 * 100.0).min(100.0)));
            } else {
                meta.push(format!("Downloading {}", format_bytes(got)));
            }
        }
        if entry.locked {
            meta.push("Subscriber pass needed".into());
        } else if entry.is_private {
            meta.push("Subscribers only".into());
        }

        h_flex()
            .id(SharedString::from(format!("file-row-{idx}-{}", entry.key)))
            .justify_between()
            .items_center()
            .gap_3()
            .py_3()
            .px_2()
            .border_b_1()
            .border_color(hsla(0., 0., 1., 0.06))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(if hide_spoiler {
                        h_flex()
                            .id(SharedString::from(format!("spoiler-reveal-{idx}-{}", entry.key)))
                            .items_center()
                            .gap_2()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.revealed_spoiler_keys.insert(reveal_key.clone());
                                cx.notify();
                            }))
                            .child(
                                div()
                                    .flex_none()
                                    .text_sm()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(PEARL))
                                    .child(ep_code),
                            )
                            .child(
                                div()
                                    .px_2p5()
                                    .py_0p5()
                                    .rounded(px(6.))
                                    .bg(hsla(0., 0., 1., 0.06))
                                    .border_1()
                                    .border_color(hsla(0., 0., 1., 0.08))
                                    .text_xs()
                                    .text_color(Hsla::from(rgb(DIM)).opacity(0.75))
                                    .child("Episode title hidden · Click to reveal"),
                            )
                            .into_any_element()
                    } else {
                        div()
                            .text_sm()
                            .font_weight(FontWeight::MEDIUM)
                            .truncate()
                            .child(row_title)
                            .into_any_element()
                    })
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1p5()
                            .child(div().size(px(6.)).rounded(px(99.)).bg(dot_color))
                            .child(div().text_xs().text_color(rgb(DIM)).child(avail_label))
                            .child(div().text_xs().text_color(rgb(DIM)).child("·"))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta.join(" · "))),
                    ),
            )
            .child(self.render_title_file_row_actions(idx, entry, tile, active_dl.is_some(), cx))
    }

    fn render_title_file_row_actions(
        &self,
        idx: usize,
        entry: &Entry,
        tile: &VideoTile,
        is_downloading: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_series = tile.kind == VideoKind::Series;
        let row_tile = is_series.then(|| tile.clone());
        let play_e = entry.clone();
        let queue_e = entry.clone();
        let cast_e = entry.clone();
        let dl_e = entry.clone();
        let magnet = (!entry.magnet_url.is_empty()).then(|| entry.magnet_url.clone());
        let clear_key = (!entry.local && entry.cached_bytes > 0).then(|| entry.key.clone());
        let can_delete = self
            .status
            .as_ref()
            .is_some_and(|st| st.writable && !st.channel.is_empty() && st.channel == entry.source);
        let del_key = can_delete.then(|| entry.key.clone());
        let cancel_key = entry.key.clone();
        let resume_pos = self.resume_position_for(entry);

        h_flex()
            .items_center()
            .gap_1p5()
            .flex_wrap()
            .child(
                Button::new(SharedString::from(format!("fr-play-{idx}-{}", entry.key)))
                    .primary()
                    .small()
                    .label(if resume_pos > 0 { "Resume" } else { "Play" })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        if let Some(t) = row_tile.as_ref() {
                            let (items, start_idx) = build_library_series_queue(t, Some(&play_e));
                            this.start_video_queue(items, start_idx, false, t.title.clone(), window, cx);
                        } else {
                            this.activate_entry(play_e.clone(), None, window, cx);
                        }
                    })),
            )
            .when(tile.kind == VideoKind::Movie || tile.kind == VideoKind::Series, |row| {
                let src_title = tile.title.clone();
                let src_imdb = tile.imdb.clone();
                let src_year = tile.year.as_deref().and_then(|y| y.parse::<u32>().ok());
                let src_ep = entry.season.zip(entry.episode);
                row.child(
                    Button::new(SharedString::from(format!("fr-src-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .icon(Icon::new(Lucide::SlidersHorizontal))
                        .label("Sources")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            let (req, meta) = build_title_source_target(&src_title, src_imdb.as_deref(), src_year, src_ep);
                            this.open_sources_picker(req, meta, cx);
                        })),
                )
            })
            .when(!entry.locked, |row| {
                row.child(
                    Button::new(SharedString::from(format!("fr-queue-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .icon(Icon::new(Lucide::Plus))
                        .label("Queue")
                        .tooltip("Add to Up Next")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.enqueue_video(VideoQueueItem::from_entry(queue_e.clone()), false, cx);
                        })),
                )
                .child(
                    Button::new(SharedString::from(format!("fr-tv-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .label("Play on a TV")
                        .on_click(cx.listener(move |this, _, window, cx| {
                            let target = this.pending_cast_for(&cast_e, resume_pos);
                            this.open_cast_sheet(Some(target), window, cx);
                        })),
                )
                .child(if is_downloading {
                    Button::new(SharedString::from(format!("fr-dl-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .label("Cancel")
                        .on_click(cx.listener(move |this, _, _, cx| this.cancel_download(&cancel_key, cx)))
                } else {
                    Button::new(SharedString::from(format!("fr-dl-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .label("Download")
                        .on_click(cx.listener(move |this, _, _, cx| this.download_entry(dl_e.clone(), None, cx)))
                })
            })
            .when_some(magnet, |row, url| {
                row.child(
                    Button::new(SharedString::from(format!("fr-copy-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .label("Copy link")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(url.clone()));
                            this.show_notice("Copied link".into(), cx);
                        })),
                )
            })
            .when_some(clear_key, |row, ck| {
                row.child(
                    Button::new(SharedString::from(format!("fr-clr-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .label("Free up cache")
                        .on_click(cx.listener(move |this, _, _, cx| this.clear_cache(Some(ck.clone()), cx))),
                )
            })
            .when_some(del_key, |row, dk| {
                row.child(
                    Button::new(SharedString::from(format!("fr-del-{idx}-{}", entry.key)))
                        .ghost()
                        .small()
                        .label("Delete")
                        .on_click(cx.listener(move |this, _, _, cx| this.remove_channel_entry(dk.clone(), cx))),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use peartube::worker::Entry;

    use super::{ChannelItem, build_channel_schedule, build_title_source_target, index_letter};

    #[test]
    fn channel_schedule_is_deterministic_and_covers_four_hours() {
        let items = vec![
            ChannelItem {
                tile_key: "m1".into(),
                entry: Entry { key: "k1".into(), title: "Movie A".into(), ..Entry::default() },
                name: "Movie A".into(),
                sub: None,
                seconds: 5400,
            },
            ChannelItem {
                tile_key: "m2".into(),
                entry: Entry { key: "k2".into(), title: "Movie B".into(), ..Entry::default() },
                name: "Movie B".into(),
                sub: None,
                seconds: 3600,
            },
        ];
        let sched = build_channel_schedule(2, "Films", items, 36_600, 36_000, 4 * 3600).unwrap();
        assert!(!sched.blocks.is_empty());
        assert!(sched.blocks[sched.live_idx].live);
        assert_eq!(sched.blocks.first().unwrap().from_secs, 36_000);
        assert_eq!(sched.blocks.last().unwrap().to_secs, 36_000 + 4 * 3600);
    }

    #[test]
    fn sort_title_strips_leading_articles_for_az_index() {
        assert_eq!(index_letter("The Matrix"), 'M');
        assert_eq!(index_letter("A Clockwork Orange"), 'C');
        assert_eq!(index_letter("An Autumn Afternoon"), 'A');
        assert_eq!(index_letter("2001: A Space Odyssey"), '#');
    }

    #[test]
    fn build_title_source_target_formats_movie_episode_and_unmatched_series() {
        let (req_ep, meta_ep) = build_title_source_target("Breaking Bad", Some("tt0903747"), Some(2008), Some((2, 3)));
        assert_eq!(req_ep.id.as_deref(), Some("imdb:tt0903747:s02e03"));
        assert_eq!(req_ep.season, Some(2));
        assert_eq!(req_ep.episode, Some(3));
        assert_eq!(meta_ep.id, "imdb:tt0903747:s02e03");
        assert_eq!(meta_ep.season, Some(2));
        assert_eq!(meta_ep.episode, Some(3));

        let (req_mov, meta_mov) = build_title_source_target("The Matrix", Some("tt0133093"), Some(1999), None);
        assert_eq!(req_mov.id.as_deref(), Some("imdb:tt0133093"));
        assert_eq!(req_mov.media_type.as_deref(), Some("movie"));
        assert_eq!(meta_mov.id, "imdb:tt0133093");

        let (req_un_ep, meta_un_ep) = build_title_source_target("Unknown Show", None, None, Some((1, 4)));
        assert_eq!(req_un_ep.media_type.as_deref(), Some("series"));
        assert_eq!(req_un_ep.season, Some(1));
        assert_eq!(req_un_ep.episode, Some(4));
        assert!(meta_un_ep.id.is_empty());

        let (req_un_mov, meta_un_mov) = build_title_source_target("Indie Film", None, Some(2024), None);
        assert_eq!(req_un_mov.media_type.as_deref(), Some("movie"));
        assert_eq!(req_un_mov.year, Some(2024));
        assert!(meta_un_mov.id.is_empty());
    }

    #[test]
    fn build_title_source_target_normalizes_imdb_and_ignores_empty() {
        let (req_prefixed, meta_prefixed) =
            build_title_source_target("Breaking Bad", Some("IMDB:TT0903747:s01e01"), Some(2008), Some((2, 1)));
        assert_eq!(req_prefixed.id.as_deref(), Some("imdb:tt0903747:s02e01"));
        assert_eq!(req_prefixed.imdb_id.as_deref(), Some("tt0903747"));
        assert_eq!(meta_prefixed.id, "imdb:tt0903747:s02e01");

        let (req_empty, meta_empty) = build_title_source_target("Show", Some(""), None, Some((2, 1)));
        assert_eq!(req_empty.id, None);
        assert_eq!(req_empty.media_type.as_deref(), Some("series"));
        assert_eq!(req_empty.season, Some(2));
        assert_eq!(req_empty.episode, Some(1));
        assert!(meta_empty.id.is_empty());
    }
}
