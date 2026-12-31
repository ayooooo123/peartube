//! Home room: symmetrical Home Launchpad (`All · Music · Liked · Watch`) with
//! Wave 2 Night Table (60/40 Cinema Seat + Audio Thread split), 3-4 column Quick Grid
//! (Liked Songs pinned first), Wave 2 The Porch (`From People You Follow`), Listen Again,
//! compact Quick Picks, and LUMEN Cinema shelves.

#![forbid(unsafe_code)]

use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::Arc;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::Entry;

use crate::app::{
    DetailView, HISTORY_KIND, HomeScope, ListenTab, PearTube, Room, WatchKind, WatchProgress, entry_row, last_of,
    resume_ms,
};
use crate::catalog::{AlbumTile, VideoKind, VideoTile, fold, format_time_left, is_music_entry, monogram, plural, sleeve_hash};
use crate::external_api::{CatalogBrowseItem, normalize_imdb_code, parse_unified_search_query};
use crate::external_ui::ShelfSurface;
use crate::liked_songs::SavedSongRecord;
use crate::list::{column, label};
use crate::sleeves::{
    album_sleeve_with_cover, hero_primary_btn, hero_progress_bar, hero_secondary_btn,
    pearl_progress_wire, video_art_with_poster,
};
use crate::theme::{
    ACCENT, BG, BRAND, BRAND_HOVER, CARD_ELEVATED, DIM, INK, PEARL, PEARL_INK,
    cubic_scrim,
};

fn hero_spec_pill(text: String, text_col: u32, bg: Hsla) -> Div {
    div()
        .px_2()
        .py_0p5()
        .rounded(px(6.))
        .bg(bg)
        .text_size(px(11.))
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(text_col))
        .child(text)
}

pub struct ResumeVideo {
    pub entry: Entry,
    pub remaining_ms: u64,
    pub ratio: f32,
}

/// An entry for a title that the library does not list, such as one played from the network before a restart. None when
/// it has no IMDb id, since nothing can find a stream for it. The code stands in for a name that is not known yet.
fn network_entry(prog: &WatchProgress) -> Option<Entry> {
    let code = normalize_imdb_code(&prog.id)?;
    let title = prog.title.as_deref().map(str::trim).filter(|t| !t.is_empty()).unwrap_or(&code);
    let (_, target) = parse_unified_search_query(&prog.id);
    let series_key = target.season.and_then(|_| prog.id.split(":s").next()).unwrap_or_default();
    Some(Entry {
        key: prog.entry_key.clone(),
        id: prog.id.clone(),
        title: title.into(),
        base_title: title.into(),
        season: target.season,
        episode: target.episode,
        series_key: series_key.into(),
        year: prog.year.map(|y| y.to_string()),
        source_kind: HISTORY_KIND.into(),
        ..Default::default()
    })
}

/// The videos to continue, the last watched first, one for each film or series.
fn unfinished(history: &HashMap<String, WatchProgress>, entries: &[Entry]) -> Vec<ResumeVideo> {
    // Keyed as in `last_watched`: only an IMDb id joins the rows of several copies.
    let mut titles: HashMap<&str, &WatchProgress> = HashMap::with_capacity(history.len());
    for prog in history.values().filter(|p| normalize_imdb_code(&p.id).is_some()) {
        let last = titles.entry(&prog.id).or_insert(prog);
        *last = last_of([*last, prog]).unwrap_or(prog);
    }
    let mut playable = HashSet::new();
    let mut list: Vec<(&WatchProgress, Cow<Entry>)> = Vec::new();
    for e in entries.iter().filter(|e| !is_music_entry(e)) {
        let last = titles.get(e.id.as_str()).copied();
        if last.is_some() && !e.locked {
            playable.insert(e.id.as_str());
        }
        if let Some(prog) = entry_row(history, e, last) {
            list.push((prog, Cow::Borrowed(e)));
        }
    }
    let unlisted = titles.into_iter().filter(|(id, _)| !playable.contains(id));
    list.extend(unlisted.filter_map(|(_, prog)| Some((prog, Cow::Owned(network_entry(prog)?)))));
    list.retain(|(prog, _)| resume_ms(prog) > 0);
    // Of several copies, one that can play goes first, then the one that was watched.
    list.sort_by_key(|(prog, e)| (std::cmp::Reverse(prog.updated_at), e.locked, e.key != prog.entry_key));
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for (prog, entry) in list {
        // The engine names the group of a film or a clip after its title, so only an episode's group is a series.
        let group = normalize_imdb_code(&entry.id).unwrap_or_else(|| match entry.episode {
            Some(_) => entry.series_key.clone(),
            None => prog.entry_key.clone(),
        });
        if seen.insert(group) {
            out.push(ResumeVideo {
                remaining_ms: prog.duration_ms.saturating_sub(prog.position_ms),
                ratio: (prog.position_ms as f32 / prog.duration_ms as f32).clamp(0.02, 1.0),
                entry: entry.into_owned(),
            });
            if out.len() >= 8 {
                break;
            }
        }
    }
    out
}

enum HomeHeroSpotlight {
    ContinueVideo {
        entry: Entry,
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
    /// Returns the normalized IMDb ID of the currently active Home hero slide
    /// (if any) so cross-shelf deduplication can exclude it from the rails below.
    pub fn active_home_hero_imdb(&self) -> Option<String> {
        let cat = &self.catalog;
        let resume_videos = self.unfinished_videos();
        let p2p_only = self.is_p2p_only_metadata();
        let mut movies_and_series: Vec<&VideoTile> =
            cat.movies.iter().chain(cat.series.iter()).collect();
        movies_and_series.sort_by_key(|a| a.title.to_lowercase());

        let mut slide_imdbs: Vec<Option<String>> = Vec::new();
        if let Some(first) = resume_videos.first() {
            let imdb = movies_and_series
                .iter()
                .copied()
                .chain(cat.clips.iter())
                .find(|t| {
                    t.items
                        .iter()
                        .any(|i| i.entry.key == first.entry.key || i.entry.id == first.entry.id)
                })
                .and_then(|t| t.imdb.clone())
                .or_else(|| normalize_imdb_code(&first.entry.id));
            slide_imdbs.push(imdb);
        }
        for tile in movies_and_series.iter().filter(|t| t.imdb.is_some()).take(2) {
            if slide_imdbs.len() >= 5 {
                break;
            }
            slide_imdbs.push(tile.imdb.clone());
        }
        if slide_imdbs.is_empty()
            && let Some(first_local) = movies_and_series.first().copied().or_else(|| cat.clips.first())
        {
            slide_imdbs.push(first_local.imdb.clone());
        }
        if !p2p_only {
            for item in self
                .external_catalog
                .home_movies
                .iter()
                .take(4)
                .chain(self.external_catalog.home_series.iter().take(2))
            {
                if slide_imdbs.len() >= 5 {
                    break;
                }
                slide_imdbs.push(Some(item.imdb_id.clone()));
            }
        }
        if slide_imdbs.is_empty() {
            return None;
        }
        let idx = self.home_hero_index % slide_imdbs.len();
        slide_imdbs
            .into_iter()
            .nth(idx)
            .flatten()
            .and_then(|raw| normalize_imdb_code(&raw))
    }

    pub fn unfinished_videos(&self) -> Vec<ResumeVideo> {
        unfinished(&self.watch_history, &self.entries)
    }

    fn render_home_scope_strip(&self, cx: &mut Context<Self>) -> Div {
        let active = self.home_scope;
        let liked_count = self.liked_songs.len();
        let scopes: [(HomeScope, &'static str, String); 4] = [
            (HomeScope::All, "home-scope-all", "All".to_string()),
            (HomeScope::Music, "home-scope-music", "Music".to_string()),
            (
                HomeScope::Liked,
                "home-scope-liked",
                if liked_count > 0 {
                    format!("Liked · {liked_count}")
                } else {
                    "Liked".to_string()
                },
            ),
            (HomeScope::Watch, "home-scope-watch", "Watch".to_string()),
        ];

        h_flex()
            .items_center()
            .gap_2()
            .flex_wrap()
            .children(scopes.into_iter().map(|(scope, id, label_txt)| {
                let is_on = active == scope;
                let is_liked_pill = scope == HomeScope::Liked;
                h_flex()
                    .id(id)
                    .h(px(32.))
                    .px_3p5()
                    .gap_1p5()
                    .items_center()
                    .rounded(px(99.))
                    .bg(if is_on {
                        rgb(PEARL).into()
                    } else {
                        Hsla::from(rgb(CARD_ELEVATED))
                    })
                    .border_1()
                    .border_color(if is_on {
                        Hsla::from(rgb(PEARL))
                    } else {
                        transparent_black()
                    })
                    .text_xs()
                    .font_weight(if is_on { FontWeight::BOLD } else { FontWeight::MEDIUM })
                    .text_color(if is_on { rgb(PEARL_INK) } else { rgb(INK) })
                    .cursor_pointer()
                    .hover(|s| {
                        if is_on {
                            s
                        } else {
                            s.bg(hsla(0., 0., 1., 0.11)).text_color(rgb(PEARL))
                        }
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.home_scope = scope;
                        cx.notify();
                    }))
                    .when(is_liked_pill, |row| {
                        row.child(
                            Icon::new(Lucide::Heart)
                                .with_size(px(12.))
                                .text_color(if is_on {
                                    rgb(PEARL_INK)
                                } else if liked_count > 0 {
                                    rgb(BRAND_HOVER)
                                } else {
                                    rgb(DIM)
                                }),
                        )
                    })
                    .child(label_txt)
            }))
    }

    /// Wave 2 #3 — The Night Table: crisp 60 / 40 top split pairing unfinished cinema
    /// (Cinema Seat with cubic scrim, 2px Pearl progress wire, Resume CTA) beside the
    /// active Audio Thread / Quick Launch panel.
    fn render_night_table(
        &self,
        first_video: &ResumeVideo,
        movies_and_series: &[VideoTile],
        cx: &mut Context<Self>,
    ) -> Div {
        let cat = &self.catalog;
        let tile = movies_and_series
            .iter()
            .chain(cat.clips.iter())
            .find(|t| {
                t.items
                    .iter()
                    .any(|i| i.entry.key == first_video.entry.key || i.entry.id == first_video.entry.id)
            });
        let vid_title = if !first_video.entry.base_title.is_empty() {
            first_video.entry.base_title.clone()
        } else {
            first_video.entry.title.clone()
        };
        let vid_meta = format!(
            "{} · {}",
            label(&first_video.entry),
            format_time_left(first_video.remaining_ms)
        );
        let imdb = tile.and_then(|t| t.imdb.as_deref());
        let backdrop = self.video_backdrop_image(imdb);
        let logo = self.video_logo_image(imdb);
        let play_entry = first_video.entry.clone();
        let tile_key = tile.map(|t| t.key.clone());

        let left_scrim = linear_gradient(
            90.,
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.88), 0.0),
            linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.14), 0.72),
        );

        let cinema_seat = div()
            .relative()
            .flex_basis(relative(0.60))
            .flex_grow(1.0)
            .min_w_0()
            .h(px(336.))
            .rounded(px(20.))
            .overflow_hidden()
            .bg(rgb(BG))
            .when_some(backdrop, |stage, image| {
                stage.child(
                    div()
                        .absolute()
                        .inset_0()
                        .child(img(image).size_full().object_fit(ObjectFit::Cover)),
                )
            })
            .child(div().absolute().inset_0().bg(left_scrim))
            .child(div().absolute().inset_0().child(cubic_scrim(rgb(BG).into(), 0.96)))
            .child(
                v_flex()
                    .absolute()
                    .inset_0()
                    .justify_end()
                    .p_6()
                    .gap_2p5()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(div().size(px(6.)).rounded(px(99.)).bg(rgb(PEARL)))
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(hsla(0., 0., 1., 0.72))
                                    .child("CINEMA SEAT · CONTINUE WATCHING"),
                            ),
                    )
                    .child(if let Some(logo_img) = logo {
                        div()
                            .w(px(260.))
                            .h(px(60.))
                            .overflow_hidden()
                            .flex()
                            .items_center()
                            .child(img(logo_img).size_full().object_fit(ObjectFit::Contain))
                            .into_any_element()
                    } else {
                        div()
                            .text_size(px(30.))
                            .line_height(px(34.))
                            .font_weight(FontWeight::EXTRA_BOLD)
                            .text_color(rgb(PEARL))
                            .truncate()
                            .child(vid_title)
                            .into_any_element()
                    })
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(hsla(0., 0., 1., 0.76))
                            .child(vid_meta),
                    )
                    .child(div().max_w(px(360.)).pt_0p5().child(pearl_progress_wire(first_video.ratio)))
                    .child(
                        h_flex()
                            .pt_2()
                            .gap_2p5()
                            .child(
                                hero_primary_btn("nt-cinema-resume", Some(Lucide::Play), "Resume").on_click(
                                    cx.listener(move |this, _, window, cx| {
                                        this.activate_entry(play_entry.clone(), window, cx);
                                    }),
                                ),
                            )
                            .when_some(tile_key, |row, tk| {
                                row.child(
                                    hero_secondary_btn("nt-cinema-details", None, "Details").on_click(
                                        cx.listener(move |this, _, _, cx| {
                                            this.open_detail(DetailView::Title(tk.clone()), cx);
                                        }),
                                    ),
                                )
                            }),
                    ),
            );

        let quick_albums: Vec<AlbumTile> = cat.albums.iter().take(2).cloned().collect();
        let audio_thread = if let Some(cur) = self.music_queue.current().cloned() {
            let playing = self.music_is_playing();
            let paused_for_video = self.music_queue.paused_for_video;
            let is_liked = self.is_track_liked(&cur);
            let cur_like = cur.clone();
            let eyebrow = if paused_for_video {
                "AUDIO THREAD · PAUSED FOR VIDEO"
            } else if playing {
                "AUDIO THREAD · NOW PLAYING"
            } else {
                "AUDIO THREAD · READY"
            };
            let cover = self.album_cover(&cur.artist, &cur.album);
            v_flex()
                .flex_basis(relative(0.40))
                .flex_grow(1.0)
                .min_w(px(320.))
                .h(px(336.))
                .p_5()
                .justify_between()
                .rounded(px(20.))
                .bg(rgb(CARD_ELEVATED))
                .child(
                    v_flex()
                        .gap_3()
                        .child(
                            h_flex()
                                .justify_between()
                                .items_center()
                                .child(
                                    div()
                                        .text_size(px(11.))
                                        .font_weight(FontWeight::BOLD)
                                        .text_color(if paused_for_video {
                                            rgb(BRAND_HOVER)
                                        } else {
                                            rgb(DIM)
                                        })
                                        .child(eyebrow),
                                )
                                .child(
                                    div()
                                        .id("nt-audio-like")
                                        .size(px(30.))
                                        .rounded(px(99.))
                                        .flex()
                                        .items_center()
                                        .justify_center()
                                        .cursor_pointer()
                                        .hover(|s| s.bg(hsla(0., 0., 1., 0.10)))
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.toggle_like_track(&cur_like, cx);
                                        }))
                                        .child(
                                            Icon::new(Lucide::Heart)
                                                .with_size(px(15.))
                                                .text_color(if is_liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                                        ),
                                ),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .gap_3p5()
                                .child(album_sleeve_with_cover(
                                    cur.hue,
                                    cur.seed,
                                    &cur.monogram,
                                    cover,
                                    82.,
                                ))
                                .child(
                                    v_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .gap_1()
                                        .child(
                                            div()
                                                .text_base()
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(rgb(PEARL))
                                                .truncate()
                                                .child(cur.title),
                                        )
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(rgb(DIM))
                                                .truncate()
                                                .child(cur.artist),
                                        )
                                        .when(!cur.album.is_empty(), |col| {
                                            col.child(
                                                div()
                                                    .text_xs()
                                                    .text_color(hsla(0., 0., 1., 0.50))
                                                    .truncate()
                                                    .child(cur.album),
                                            )
                                        }),
                                ),
                        )
                        .child(
                            h_flex()
                                .gap_2()
                                .child(
                                    hero_primary_btn(
                                        "nt-audio-toggle",
                                        Some(if playing { Lucide::Pause } else { Lucide::Play }),
                                        if playing { "Pause" } else { "Resume" },
                                    )
                                    .on_click(cx.listener(|this, _, window, cx| {
                                        this.toggle_music_play(window, cx);
                                    })),
                                )
                                .child(
                                    hero_secondary_btn("nt-audio-open", None, "Queue").on_click(
                                        cx.listener(|this, _, _, cx| {
                                            this.open_detail(DetailView::Playing, cx);
                                        }),
                                    ),
                                ),
                        ),
                )
                .when(!quick_albums.is_empty(), |panel| {
                    panel.child(self.render_night_table_quick_albums(&quick_albums, cx))
                })
        } else if let Some(first_alb) = cat.albums.first().cloned() {
            let ak_play = first_alb.key.clone();
            let ak_open = first_alb.key.clone();
            let cover = self.album_cover(&first_alb.artist, &first_alb.album);
            let more_albums: Vec<AlbumTile> = cat.albums.iter().skip(1).take(2).cloned().collect();
            v_flex()
                .flex_basis(relative(0.40))
                .flex_grow(1.0)
                .min_w(px(320.))
                .h(px(336.))
                .p_5()
                .justify_between()
                .rounded(px(20.))
                .bg(rgb(CARD_ELEVATED))
                .child(
                    v_flex()
                        .gap_3()
                        .child(
                            div()
                                .text_size(px(11.))
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(DIM))
                                .child("AUDIO THREAD · QUICK LAUNCH"),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .gap_3p5()
                                .child(album_sleeve_with_cover(
                                    first_alb.hue,
                                    first_alb.seed,
                                    &first_alb.monogram,
                                    cover,
                                    82.,
                                ))
                                .child(
                                    v_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .gap_1()
                                        .child(
                                            div()
                                                .text_base()
                                                .font_weight(FontWeight::BOLD)
                                                .text_color(rgb(PEARL))
                                                .truncate()
                                                .child(if first_alb.album.is_empty() {
                                                    first_alb.title
                                                } else {
                                                    first_alb.album
                                                }),
                                        )
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(rgb(DIM))
                                                .truncate()
                                                .child(first_alb.artist),
                                        )
                                        .child(
                                            div()
                                                .text_xs()
                                                .text_color(hsla(0., 0., 1., 0.50))
                                                .child(plural(first_alb.items.len(), "track", "tracks")),
                                        ),
                                ),
                        )
                        .child(
                            h_flex()
                                .gap_2()
                                .child(
                                    hero_primary_btn("nt-alb-play", Some(Lucide::Play), "Play").on_click(
                                        cx.listener(move |this, _, window, cx| {
                                            this.play_album_key(&ak_play, 0, Some(false), window, cx);
                                        }),
                                    ),
                                )
                                .child(
                                    hero_secondary_btn("nt-alb-open", None, "Open").on_click(
                                        cx.listener(move |this, _, _, cx| {
                                            this.open_detail(DetailView::Album(ak_open.clone()), cx);
                                        }),
                                    ),
                                ),
                        ),
                )
                .when(!more_albums.is_empty(), |panel| {
                    panel.child(self.render_night_table_quick_albums(&more_albums, cx))
                })
        } else {
            v_flex()
        };

        h_flex().w_full().gap_5().child(cinema_seat).child(audio_thread)
    }

    fn render_night_table_quick_albums(&self, albums: &[AlbumTile], cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_1p5()
            .pt_2()
            .children(albums.iter().enumerate().map(|(i, alb)| {
                let ak = alb.key.clone();
                let cover = self.album_cover(&alb.artist, &alb.album);
                h_flex()
                    .id(SharedString::from(format!("nt-qa-{i}")))
                    .items_center()
                    .gap_2p5()
                    .p_1p5()
                    .rounded(px(10.))
                    .cursor_pointer()
                    .hover(|s| s.bg(hsla(0., 0., 1., 0.06)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_detail(DetailView::Album(ak.clone()), cx);
                    }))
                    .child(album_sleeve_with_cover(alb.hue, alb.seed, &alb.monogram, cover, 34.))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(INK))
                                    .truncate()
                                    .child(if alb.album.is_empty() {
                                        alb.title.clone()
                                    } else {
                                        alb.album.clone()
                                    }),
                            )
                            .child(
                                div()
                                    .text_size(px(11.))
                                    .text_color(rgb(DIM))
                                    .truncate()
                                    .child(alb.artist.clone()),
                            ),
                    )
            }))
    }

    /// 3-4 column Quick Grid with Liked Songs pinned first (`♥ Liked Songs · N songs`),
    /// followed by recent plays & library albums.
    fn render_home_quick_grid(&self, cx: &mut Context<Self>) -> Div {
        let liked_count = self.liked_songs.len();
        let mut tiles: Vec<AnyElement> = Vec::with_capacity(8);

        // Tile 0 (Pinned): Liked Songs
        tiles.push(
            h_flex()
                .id("home-qg-liked")
                .w(px(268.))
                .flex_grow(1.0)
                .h(px(62.))
                .pr_3()
                .items_center()
                .gap_3()
                .rounded(px(12.))
                .overflow_hidden()
                .bg(linear_gradient(
                    135.,
                    linear_color_stop(hsla(256. / 360., 0.56, 0.24, 0.55), 0.0),
                    linear_color_stop(hsla(228. / 360., 0.24, 0.11, 0.90), 1.0),
                ))
                .cursor_pointer()
                .hover(|s| s.opacity(0.92))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.home_scope = HomeScope::Liked;
                    cx.notify();
                }))
                .child(
                    div()
                        .flex_none()
                        .size(px(62.))
                        .bg(linear_gradient(
                            140.,
                            linear_color_stop(rgb(BRAND), 0.0),
                            linear_color_stop(hsla(275. / 360., 0.62, 0.34, 1.0), 1.0),
                        ))
                        .flex()
                        .items_center()
                        .justify_center()
                        .child(Icon::new(Lucide::Heart).with_size(px(22.)).text_color(rgb(PEARL))),
                )
                .child(
                    v_flex()
                        .flex_1()
                        .min_w_0()
                        .gap_0p5()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(PEARL))
                                .truncate()
                                .child("Liked Songs"),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(hsla(0., 0., 1., 0.68))
                                .truncate()
                                .child(plural(liked_count, "song", "songs")),
                        ),
                )
                .into_any_element(),
        );

        let mut seen = HashSet::new();
        let recents: Vec<SavedSongRecord> = self.recent_songs.iter().take(4).cloned().collect();
        let all_recents = recents.clone();
        for (idx, rec) in recents.into_iter().enumerate() {
            if tiles.len() >= 8 {
                break;
            }
            let sig = format!("{}|{}", fold(&rec.artist), fold(&rec.title));
            if !seen.insert(sig) {
                continue;
            }
            let cover = self
                .album_cover(&rec.artist, &rec.album)
                .or_else(|| self.discover_thumbs.get(&rec.art_url).cloned());
            let list_play = all_recents.clone();
            tiles.push(
                h_flex()
                    .id(SharedString::from(format!("home-qg-rec-{idx}")))
                    .w(px(268.))
                    .flex_grow(1.0)
                    .h(px(62.))
                    .pr_3()
                    .items_center()
                    .gap_3()
                    .rounded(px(12.))
                    .overflow_hidden()
                    .bg(rgb(CARD_ELEVATED))
                    .cursor_pointer()
                    .hover(|s| s.bg(hsla(228. / 360., 0.26, 0.20, 1.0)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.play_saved_songs_at(
                            &list_play,
                            idx,
                            "Recent Plays".to_string(),
                            false,
                            window,
                            cx,
                        );
                    }))
                    .child(album_sleeve_with_cover(
                        rec.hue,
                        rec.seed,
                        &rec.monogram_text(),
                        cover,
                        62.,
                    ))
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
                                    .child(rec.title),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .truncate()
                                    .child(rec.artist),
                            ),
                    )
                    .into_any_element(),
            );
        }

        for (idx, alb) in self.catalog.albums.iter().enumerate() {
            if tiles.len() >= 8 {
                break;
            }
            let title = if alb.album.is_empty() { &alb.title } else { &alb.album };
            let sig = format!("{}|{}", fold(&alb.artist), fold(title));
            if !seen.insert(sig) {
                continue;
            }
            let ak = alb.key.clone();
            let cover = self.album_cover(&alb.artist, &alb.album);
            tiles.push(
                h_flex()
                    .id(SharedString::from(format!("home-qg-alb-{idx}")))
                    .w(px(268.))
                    .flex_grow(1.0)
                    .h(px(62.))
                    .pr_3()
                    .items_center()
                    .gap_3()
                    .rounded(px(12.))
                    .overflow_hidden()
                    .bg(rgb(CARD_ELEVATED))
                    .cursor_pointer()
                    .hover(|s| s.bg(hsla(228. / 360., 0.26, 0.20, 1.0)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_detail(DetailView::Album(ak.clone()), cx);
                    }))
                    .child(album_sleeve_with_cover(alb.hue, alb.seed, &alb.monogram, cover, 62.))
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
                                    .child(title.to_string()),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .truncate()
                                    .child(alb.artist.clone()),
                            ),
                    )
                    .into_any_element(),
            );
        }

        h_flex().w_full().flex_wrap().gap_3().children(tiles)
    }

    pub fn render_home(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let cat = &self.catalog;
        let scope = self.home_scope;
        let resume_videos = self.unfinished_videos();
        let p2p_only = self.is_p2p_only_metadata();
        let discover_movies = if p2p_only {
            &[][..]
        } else {
            self.external_catalog.home_movies.as_slice()
        };
        let discover_series = if p2p_only {
            &[][..]
        } else {
            self.external_catalog.home_series.as_slice()
        };

        if scope == HomeScope::Liked {
            return column()
                .pt(px(58.))
                .pb_24()
                .gap_6()
                .child(self.render_home_scope_strip(cx))
                .child(self.render_liked_songs_view(cx))
                .into_any_element();
        }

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

        let show_music = matches!(scope, HomeScope::All | HomeScope::Music);
        let show_watch = matches!(scope, HomeScope::All | HomeScope::Watch);
        let has_music_side = self.music_queue.has_list() || !cat.albums.is_empty();
        let use_night_table = show_watch && show_music && !resume_videos.is_empty() && has_music_side;

        // Build up to 5 full-bleed hero carousel slides when not using Night Table
        let mut hero_slides: Vec<HomeHeroSpotlight> = Vec::new();
        if show_watch && !use_night_table {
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
        }
        if hero_slides.is_empty() && !use_night_table && show_music && !show_watch {
            // Music scope starts cleanly with Quick Grid + Quick Picks without a giant video hero.
        } else if hero_slides.is_empty() && !use_night_table && show_music {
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

        let has_home_shelves = !p2p_only
            && (self
                .external_catalog
                .home_shelves
                .iter()
                .any(|s| !s.visible_items.is_empty())
                || self
                    .external_catalog
                    .because_you_watched_shelves
                    .iter()
                    .any(|s| !s.visible_items.is_empty()));
        let has_any_content = (show_watch && !resume_videos.is_empty())
            || !cat.is_empty()
            || !self.liked_songs.is_empty()
            || !self.recent_songs.is_empty()
            || self.music_queue.has_list()
            || !discover_movies.is_empty()
            || !discover_series.is_empty()
            || has_home_shelves
            || self
                .discover_music
                .as_ref()
                .is_some_and(|d| !d.songs.is_empty() || !d.albums.is_empty());

        if !has_any_content {
            if !p2p_only
                && (self.external_catalog.home_loading || self.external_catalog.home_shelves_loading)
            {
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
                .child(div().text_2xl().font_weight(FontWeight::BOLD).child(self.titles_or_loading("Nothing in your library yet.")))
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

        let rec_shelves: Vec<&crate::catalog_shelves::ShelfData> = if p2p_only {
            Vec::new()
        } else {
            self.external_catalog
                .because_you_watched_shelves
                .iter()
                .filter(|s| !s.visible_items.is_empty())
                .collect()
        };
        let curated_home_shelves: Vec<&crate::catalog_shelves::ShelfData> = if p2p_only {
            Vec::new()
        } else {
            self.external_catalog
                .home_shelves
                .iter()
                .filter(|s| !s.visible_items.is_empty() || s.loading)
                .collect()
        };

        let has_porch = self.status.as_ref().is_some_and(|s| {
            s.sources.len() > 1
                || !s.discovered_sources.is_empty()
                || (!s.sources.is_empty() && !self.entries.is_empty())
        });
        let has_quick_picks = !self.catalog.tracks.is_empty()
            || (!p2p_only
                && (self.discover_music_loading
                    || self.discover_music.as_ref().is_some_and(|d| !d.songs.is_empty())));

        let has_albums_preview = !albums_preview.is_empty();
        let has_video_preview = !video_preview.is_empty();
        let has_hero = !use_night_table && spotlight.is_some();
        v_flex()
            .w_full()
            .pb_24()
            .gap_6()
            // Quiet top scope pills: overlaid directly on full-bleed Cinema Hero (no dead top band!) or in-flow above Night Table
            .when(!has_hero, |root| {
                root.child(column().pt(px(58.)).child(self.render_home_scope_strip(cx)))
            })
            // Wave 2 #3 Night Table (60/40 Cinema Seat + Audio Thread) when both cinema & music exist
            .when(use_night_table, |root| {
                if let Some(first_vid) = resume_videos.first() {
                    root.child(column().child(self.render_night_table(first_vid, &movies_and_series, cx)))
                } else {
                    root
                }
            })
            // Otherwise full-bleed Cinema Hero with overlaid translucent scope pills aligned to top-right ⌘K pill
            .when(has_hero, |root| {
                root.when_some(spotlight, |r, sp| {
                    r.child(
                        div()
                            .relative()
                            .w_full()
                            .child(self.render_cinema_hero(sp, active_slide_idx, &slide_imdbs, cx))
                            .child(
                                div()
                                    .absolute()
                                    .top(px(34.))
                                    .left(px(76.))
                                    .child(self.render_home_scope_strip(cx)),
                            ),
                    )
                })
            })
            .child(
                column()
                    .gap_8()
                    // 3-4 Column Quick Grid (Liked Songs pinned first + recent plays + library albums)
                    .when(show_music, |col| col.child(self.render_home_quick_grid(cx)))
                    // Wave 2 #4 The Porch (`From People You Follow` — 1 equal slot per followed person)
                    .when(has_porch, |col| col.child(self.render_home_channels_rail(cx)))
                    // Music shelves: Listen Again, Compact Quick Picks (with Heart + Listen link), Albums
                    .when(show_music && !self.recent_songs.is_empty(), |col| {
                        col.child(self.render_listen_again_rail("home-rec", cx))
                    })
                    .when(show_music && has_quick_picks, |col| {
                        col.child(self.render_quick_picks_section(false, true, 6, cx))
                    })
                    .when(show_music && !albums_preview.is_empty(), |col| {
                        col.child(self.render_home_albums(albums_preview, cx))
                    })
                    // Video shelves cleanly separated from Music shelves
                    .when(show_watch && !resume_videos.is_empty() && (!use_night_table || resume_videos.len() > 1), |col| {
                        col.child(self.render_continue_watching_rail(&resume_videos, cx))
                    })
                    .when(show_watch && !video_preview.is_empty(), |col| {
                        col.child(self.render_home_videos(video_preview, show_clips_instead, cx))
                    })
                    .when(show_watch && (!rec_shelves.is_empty() || !curated_home_shelves.is_empty()), |col| {
                        let mut y_cursor = if has_hero {
                            520.0
                        } else if use_night_table {
                            420.0
                        } else {
                            110.0
                        };
                        if show_music {
                            y_cursor += 220.0;
                        }
                        if has_porch {
                            y_cursor += 150.0;
                        }
                        if show_music && !self.recent_songs.is_empty() {
                            y_cursor += 250.0;
                        }
                        if show_music && has_quick_picks {
                            y_cursor += 240.0;
                        }
                        if show_music && has_albums_preview {
                            y_cursor += 270.0;
                        }
                        if !resume_videos.is_empty() && (!use_night_table || resume_videos.len() > 1) {
                            y_cursor += 240.0;
                        }
                        if has_video_preview {
                            y_cursor += 300.0;
                        }
                        let mut rails = Vec::with_capacity(rec_shelves.len() + curated_home_shelves.len());
                        for shelf in &rec_shelves {
                            let h = Self::shelf_rail_height(shelf);
                            rails.push(self.render_windowed_shelf_rail(
                                ShelfSurface::Recommendations,
                                shelf,
                                "home-rec-shelf",
                                y_cursor,
                                cx,
                            ));
                            y_cursor += h + 32.0;
                        }
                        for shelf in &curated_home_shelves {
                            let h = Self::shelf_rail_height(shelf);
                            rails.push(self.render_windowed_shelf_rail(
                                ShelfSurface::Home,
                                shelf,
                                "home-shelf",
                                y_cursor,
                                cx,
                            ));
                            y_cursor += h + 32.0;
                        }
                        col.children(rails)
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
                            this.activate_entry(play_entry.clone(), window, cx);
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
                        ));
                    }
                    if !meta.is_empty() {
                        spec_pills.push(hero_spec_pill(
                            meta,
                            PEARL,
                            hsla(0., 0., 1., 0.12),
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
                        hsla(0., 0., 1., 0.12),
                    ));
                    if let Some(y) = &tile.year
                        && !y.is_empty()
                    {
                        spec_pills.push(hero_spec_pill(
                            y.clone(),
                            PEARL,
                            hsla(0., 0., 1., 0.12),
                        ));
                    }
                    let first_entry = tile.items.first().map(|i| i.entry.clone());
                    let tk_play = tile.key.clone();
                    let tk_det = tile.key.clone();
                    let primary = hero_primary_btn("home-hero-play", Some(Lucide::Play), "Play").on_click(
                        cx.listener(move |this, _, window, cx| {
                            if let Some(e) = first_entry.clone() {
                                this.activate_entry(e, window, cx);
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
                            hsla(45. / 360., 0.90, 0.50, 0.18),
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
                            hsla(0., 0., 1., 0.12),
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
                                    this.recompute_all_surface_dedups();
                                    if let Some(tt) = imdb_for_fetch.as_deref() {
                                        this.prefetch_hero_art(tt.to_string(), None, cx);
                                    }
                                    cx.notify();
                                }))
                        })),
                )
            })
    }

    /// Wave 2 #4 — The Porch (`From People You Follow`): uniform-baseline gallery giving
    /// every followed person exactly one equal slot ordered deterministically by latest drop
    /// (`Name · N albums`), with zero background per-file swarm probes (Law 5 & Law 6).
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

        let followed_only: Vec<_> = sources
            .iter()
            .filter(|s| !s.primary && !s.writable)
            .cloned()
            .collect();
        let display_sources = if !followed_only.is_empty() {
            followed_only
        } else {
            sources
        };
        let heading = if display_sources.iter().any(|s| !s.primary && !s.writable) {
            "From People You Follow"
        } else {
            "Channels & Libraries"
        };

        // Deterministic latest-drop ordering strictly from synced metadata (zero per-file probes).
        let mut slots: Vec<(usize, String, String, usize, usize, Option<AlbumTile>, Option<VideoTile>)> =
            display_sources
                .into_iter()
                .map(|src| {
                    let name = self.channel_display_name(&src.key);
                    let latest_pos = self
                        .entries
                        .iter()
                        .enumerate()
                        .rev()
                        .find(|(_, e)| e.source.eq_ignore_ascii_case(&src.key))
                        .map(|(i, _)| i + 1)
                        .unwrap_or(0);
                    let src_albums: Vec<AlbumTile> = self
                        .catalog
                        .albums
                        .iter()
                        .filter(|a| {
                            a.items
                                .iter()
                                .any(|it| it.entry.source.eq_ignore_ascii_case(&src.key))
                        })
                        .cloned()
                        .collect();
                    let src_videos: Vec<VideoTile> = self
                        .catalog
                        .movies
                        .iter()
                        .chain(self.catalog.series.iter())
                        .chain(self.catalog.clips.iter())
                        .filter(|v| {
                            v.items
                                .iter()
                                .any(|it| it.entry.source.eq_ignore_ascii_case(&src.key))
                        })
                        .cloned()
                        .collect();
                    let album_count = src_albums.len();
                    let video_count = src_videos.len();
                    let feat_album = src_albums.into_iter().next();
                    let feat_video = src_videos.into_iter().next();
                    (latest_pos, src.key, name, album_count, video_count, feat_album, feat_video)
                })
                .collect();
        slots.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| (b.3 + b.4).cmp(&(a.3 + a.4)))
                .then_with(|| a.2.to_lowercase().cmp(&b.2.to_lowercase()))
        });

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
                            .child(heading),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child("One slot per person · ordered by latest drop"),
                    ),
            )
            .child(
                h_flex()
                    .id("home-channels-rail")
                    .w_full()
                    .overflow_x_scroll()
                    .gap_4()
                    .pb_2()
                    .children(slots.into_iter().enumerate().map(
                        |(i, (_, sk, name, album_count, video_count, feat_album, feat_video))| {
                            let seed = sleeve_hash(&sk);
                            let hue = (seed % 360) as f32 / 360.0;
                            let summary = match (album_count, video_count) {
                                (a, 0) if a > 0 => plural(a, "album", "albums"),
                                (0, v) if v > 0 => plural(v, "title", "titles"),
                                (a, v) if a > 0 && v > 0 => {
                                    format!("{} · {}", plural(a, "album", "albums"), plural(v, "title", "titles"))
                                }
                                _ => self.titles_or_loading("Empty channel"),
                            };
                            let drop_label = feat_album
                                .as_ref()
                                .map(|a| if a.album.is_empty() { a.title.clone() } else { a.album.clone() })
                                .or_else(|| feat_video.as_ref().map(|v| v.title.clone()))
                                .unwrap_or_else(|| name.clone());
                            let preview_art: AnyElement = if let Some(ref alb) = feat_album {
                                let cover = self.album_cover(&alb.artist, &alb.album);
                                div()
                                    .relative()
                                    .w_full()
                                    .h(px(124.))
                                    .bg(rgb(BG))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .overflow_hidden()
                                    .child(album_sleeve_with_cover(
                                        alb.hue,
                                        alb.seed,
                                        &alb.monogram,
                                        cover,
                                        104.,
                                    ))
                                    .into_any_element()
                            } else if let Some(ref vid) = feat_video {
                                let art = self
                                    .video_backdrop_image(vid.imdb.as_deref())
                                    .or_else(|| self.video_poster_image(vid));
                                video_art_with_poster(&vid.title, None, art, 232., 124.).into_any_element()
                            } else {
                                div()
                                    .w_full()
                                    .h(px(124.))
                                    .bg(linear_gradient(
                                        145.,
                                        linear_color_stop(hsla(hue, 0.45, 0.20, 0.72), 0.0),
                                        linear_color_stop(rgb(BG), 1.0),
                                    ))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_2xl()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(hsla(0., 0., 1., 0.65))
                                    .child(monogram(&name))
                                    .into_any_element()
                            };

                            v_flex()
                                .id(SharedString::from(format!("home-ch-{i}")))
                                .flex_none()
                                .w(px(232.))
                                .rounded(px(16.))
                                .overflow_hidden()
                                .bg(rgb(CARD_ELEVATED))
                                .cursor_pointer()
                                .hover(|s| s.bg(hsla(228. / 360., 0.26, 0.20, 1.0)))
                                .on_click(cx.listener(move |this, _, _, cx| {
                                    this.open_channel_library(sk.clone(), cx);
                                }))
                                .child(preview_art)
                                .child(
                                    h_flex()
                                        .p_3()
                                        .items_center()
                                        .gap_2p5()
                                        .child(
                                            div()
                                                .flex_none()
                                                .size(px(34.))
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
                                                        .child(format!("{name} · {summary}")),
                                                )
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .text_color(rgb(DIM))
                                                        .truncate()
                                                        .child(drop_label),
                                                ),
                                        ),
                                )
                        },
                    ))
                    .children(discovered.into_iter().enumerate().map(|(i, disc)| {
                        let title = if disc.title.trim().is_empty() {
                            self.channel_display_name(&disc.key)
                        } else {
                            disc.title.clone()
                        };
                        let key_follow = disc.key.clone();
                        let seed = sleeve_hash(&disc.key);
                        let hue = (seed % 360) as f32 / 360.0;
                        v_flex()
                            .id(SharedString::from(format!("home-disc-ch-{i}")))
                            .flex_none()
                            .w(px(232.))
                            .rounded(px(16.))
                            .overflow_hidden()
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
                                    .w_full()
                                    .h(px(124.))
                                    .bg(linear_gradient(
                                        145.,
                                        linear_color_stop(hsla(hue, 0.45, 0.24, 0.60), 0.0),
                                        linear_color_stop(rgb(BG), 1.0),
                                    ))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .text_2xl()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(PEARL))
                                    .child(monogram(&title)),
                            )
                            .child(
                                v_flex()
                                    .p_3()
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
                            .cursor_pointer()
                            .hover(|s| s.opacity(0.92))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.activate_entry(entry.clone(), window, cx);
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
                        let poster: Option<Arc<RenderImage>> = self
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

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use peartube::worker::Entry;

    use super::unfinished;
    use crate::api::ApiClient;
    use crate::app::{PearTube, Place, WatchProgress, last_watched, watch_progress_for};
    use crate::external_api::ExternalPlayResult;

    fn row(key: &str, id: &str, title: Option<&str>, updated_at: u64) -> (String, WatchProgress) {
        let prog = WatchProgress {
            entry_key: key.into(),
            id: id.into(),
            position_ms: 1_200_000,
            duration_ms: 7_200_000,
            updated_at,
            title: title.map(Into::into),
            ..Default::default()
        };
        (key.into(), prog)
    }

    #[test]
    fn a_film_from_the_network_is_continued_after_a_restart() {
        // The engine forgets an opened watch link when it stops, so the library no longer lists the film.
        let history = HashMap::from([
            row("watch/cd:0", "imdb:tt0000001", Some("Sample Film"), 3),
            row("imdb:tt0000002:s01e02", "imdb:tt0000002:s01e02", Some("Sample Series"), 2),
            row("channel:ab/listed", "imdb:tt0000003", Some("Other Film"), 1),
        ]);
        let listed = Entry { key: "channel:ab/listed".into(), id: "imdb:tt0000003".into(), ..Default::default() };

        let videos = unfinished(&history, &[listed]);

        let ids: Vec<&str> = videos.iter().map(|v| v.entry.id.as_str()).collect();
        assert_eq!(ids, ["imdb:tt0000001", "imdb:tt0000002:s01e02", "imdb:tt0000003"]);
        assert_eq!((videos[0].entry.title.as_str(), videos[0].remaining_ms), ("Sample Film", 6_000_000));
        assert_eq!((videos[1].entry.season, videos[1].entry.episode), (Some(1), Some(2)));
    }

    #[test]
    fn a_film_whose_name_is_not_known_yet_still_gets_a_card() {
        // The account's records have no names.
        let history = HashMap::from([row("watch/cd:0", "imdb:tt0000001", None, 1)]);
        let titles: Vec<String> = unfinished(&history, &[]).into_iter().map(|v| v.entry.title).collect();
        assert_eq!(titles, ["tt0000001"]);
    }

    #[test]
    fn an_unlisted_clip_without_a_title_id_gets_no_card() {
        let history = HashMap::from([row("watch/cd:0", "clip:holiday", Some("Holiday"), 1)]);
        assert!(unfinished(&history, &[]).is_empty());
    }

    /// The entry that the player gets when the engine finds the film with another peer.
    fn found_again(title: &Entry) -> Entry {
        let (_, meta) = PearTube::entry_external_fallback(title).expect("a request for the film");
        let reply: ExternalPlayResult = serde_json::from_value(serde_json::json!({
            "mode": "peartube",
            "source": "global",
            "streamUrl": "/v1/blob?key=ef",
            "entry": { "key": "watch/ef:9", "id": "imdb:tt0000001", "title": "Sample Film", "streamUrl": "/v1/blob?key=ef" }
        }))
        .expect("a play reply");
        reply.into_playable(&meta, &ApiClient::new("http://127.0.0.1:8174")).expect("a stream").0
    }

    #[test]
    fn resume_on_home_starts_the_player_at_the_saved_position() {
        let history = HashMap::from([row("watch/cd:0", "imdb:tt0000001", Some("Sample Film"), 1)]);
        let videos = unfinished(&history, &[]);
        assert_eq!(videos.len(), 1);
        let place = watch_progress_for(&history, &videos[0].entry).and_then(Place::of);
        assert_eq!(Place::start(place.as_ref(), &found_again(&videos[0].entry)), (1_200_000, true));
    }

    #[test]
    fn a_film_watched_in_two_copies_gets_one_card_at_the_last_position() {
        let mut old = row("channel:ab/film", "imdb:tt0000001", Some("Sample Film"), 1);
        old.1.position_ms = 600_000;
        let history = HashMap::from([old, row("watch/cd:0", "imdb:tt0000001", Some("Sample Film"), 2)]);
        let listed = Entry { key: "channel:ab/film".into(), id: "imdb:tt0000001".into(), ..Default::default() };

        let videos = unfinished(&history, &[listed]);

        let left: Vec<(&str, u64)> = videos.iter().map(|v| (v.entry.key.as_str(), v.remaining_ms)).collect();
        assert_eq!(left, [("channel:ab/film", 6_000_000)]);
    }

    /// The keys of the cards, for a library of files that are given as key, id, name and whether they are locked.
    fn cards(history: &HashMap<String, WatchProgress>, library: &[(&str, &str, &str, bool)]) -> Vec<String> {
        let entries: Vec<Entry> = library
            .iter()
            .map(|&(key, id, name, locked)| Entry {
                key: key.into(),
                id: id.into(),
                series_key: name.into(),
                locked,
                ..Default::default()
            })
            .collect();
        unfinished(history, &entries).into_iter().map(|v| v.entry.key).collect()
    }

    #[test]
    fn two_listed_copies_get_one_card_for_the_copy_that_can_play() {
        let film = "imdb:tt0000001";
        let history = HashMap::from([row("channel:cd/film", film, Some("Sample Film"), 1)]);
        let other = ("channel:ab/film", film, "sample film 2021", false);
        // The engine names a film's group after the title of the file.
        assert_eq!(cards(&history, &[other, ("channel:cd/film", film, "sample film", false)]), ["channel:cd/film"]);
        assert_eq!(cards(&history, &[("channel:cd/film", film, "sample film", true), other]), ["channel:ab/film"]);
    }

    #[test]
    fn a_clip_gets_no_card_from_another_clip_with_the_same_id() {
        let history = HashMap::from([row("channel:ab/one", "clip:sample", Some("Sample"), 1)]);
        let library = [
            ("channel:ab/two", "clip:sample", "sample two", false),
            ("channel:ab/one", "clip:sample", "sample", false),
        ];
        assert_eq!(cards(&history, &library), ["channel:ab/one"]);
    }

    #[test]
    fn a_row_saved_under_the_id_of_a_clip_still_gets_one_card() {
        let history = HashMap::from([row("clip:sample", "clip:sample", Some("Sample"), 1)]);
        let library = [
            ("channel:ab/one", "clip:sample", "sample", false),
            ("channel:ab/two", "clip:sample", "sample two", false),
        ];
        assert_eq!(cards(&history, &library), ["channel:ab/one"]);
    }

    #[test]
    fn home_and_the_film_page_agree_on_rows_of_the_same_time() {
        let mut finished = row("watch/cd:0", "imdb:tt0000001", Some("Sample Film"), 1);
        finished.1.position_ms = 7_200_000;
        let history = HashMap::from([finished, row("watch/ef:9", "imdb:tt0000001", Some("Sample Film"), 1)]);
        assert_eq!(last_watched(&history, "imdb:tt0000001").map(|p| p.position_ms), Some(7_200_000));
        assert!(unfinished(&history, &[]).is_empty());
    }
}
