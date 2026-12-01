//! Home room: paired `Listen` and `Watch` quick-start hero cards, `Keep playing`
//! (unfinished videos + saved music list), `Albums` shelf (`All albums`), and
//! `Movies and series` shelf (`All video`, or `Clips` / `All clips` when a library
//! has clips and no movies or series).

#![forbid(unsafe_code)]

use std::collections::BTreeSet;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use peartube::worker::Entry;

use crate::app::{DetailView, ListenTab, PearTube, Room, WatchKind, watch_progress_for};
use crate::catalog::{AlbumTile, VideoKind, VideoTile, format_time_left, is_music_entry, plural, sleeve_hash};
use crate::list::{column, format_bytes, label};
use crate::music::TrackItem;
use crate::sleeves::{
    album_sleeve_with_cover, hero_primary_btn, hero_progress_bar, hero_secondary_btn, hero_surface,
    hero_surface_with_backdrop, video_art_with_poster,
};
use crate::theme::{BRAND, CARD, CARD_ELEVATED, DIM, INK, LINE};

pub struct ResumeVideo {
    pub entry: Entry,
    pub position_ms: u64,
    pub remaining_ms: u64,
    pub ratio: f32,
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
        if cat.is_empty() {
            let sub = if self.status.is_none() {
                "Connecting to your channels…"
            } else {
                "Add a channel link or open Settings to connect your library."
            };
            return column()
                .py_16()
                .gap_4()
                .items_center()
                .text_center()
                .child(div().text_xl().font_weight(FontWeight::BOLD).child("Nothing in your library yet."))
                .child(div().text_sm().text_color(rgb(DIM)).child(sub))
                .child(
                    Button::new("home-empty-add")
                        .primary()
                        .label("Add to library")
                        .on_click(cx.listener(|this, _, window, cx| this.open_add_modal(window, cx))),
                )
                .into_any_element();
        }

        let resume_videos = self.unfinished_videos();
        let saved_music = self.music_queue.current().cloned();
        let has_keep_playing = !resume_videos.is_empty() || saved_music.is_some();

        let albums_preview: Vec<_> = cat.albums.iter().take(6).cloned().collect();
        let mut movies_and_series: Vec<VideoTile> = cat
            .movies
            .iter()
            .chain(cat.series.iter())
            .cloned()
            .collect();
        movies_and_series.sort_by_key(|a| a.title.to_lowercase());
        let show_clips_instead = movies_and_series.is_empty() && !cat.clips.is_empty();
        let video_preview: Vec<VideoTile> = if show_clips_instead {
            cat.clips.iter().take(6).cloned().collect()
        } else {
            movies_and_series.into_iter().take(6).collect()
        };

        column()
            .py_6()
            .gap_8()
            .child(self.render_home_pair(&resume_videos, saved_music.as_ref(), cx))
            .when(has_keep_playing, |this| {
                this.child(self.render_keep_playing(&resume_videos, saved_music.as_ref(), cx))
            })
            .when(!albums_preview.is_empty(), |this| {
                this.child(self.render_home_albums(albums_preview, cx))
            })
            .when(!video_preview.is_empty(), |this| {
                this.child(self.render_home_videos(video_preview, show_clips_instead, cx))
            })
            .into_any_element()
    }

    fn render_home_pair(
        &self,
        resume_videos: &[ResumeVideo],
        saved_music: Option<&TrackItem>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let has_music = !self.catalog.albums.is_empty() || !self.catalog.tracks.is_empty();
        let total_videos = self.catalog.movies.len() + self.catalog.series.len() + self.catalog.clips.len();
        let has_video = total_videos > 0;
        let single_card = has_music != has_video;
        let music_first = has_music && (!has_video || resume_videos.is_empty() || !self.last_room_was_watch);

        h_flex()
            .w_full()
            .gap_4()
            .when(!single_card, |row| row.flex_wrap())
            .items_stretch()
            .when(has_music, |row| {
                row.child(self.render_home_listen_hero(saved_music, music_first, single_card, cx))
            })
            .when(has_video, |row| {
                row.child(self.render_home_watch_hero(
                    resume_videos.first(),
                    total_videos,
                    !music_first,
                    single_card,
                    cx,
                ))
            })
    }

    fn render_home_listen_hero(
        &self,
        saved_music: Option<&TrackItem>,
        is_primary: bool,
        single_card: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let collage_albums: Vec<AlbumTile> = self.catalog.albums.iter().take(4).cloned().collect();
        let playing = self.music_is_playing();

        let (title, sub) = if let Some(cur) = saved_music {
            let sub_line = if self.music_queue.paused_for_video {
                format!("{} · Paused for a video", cur.artist)
            } else {
                cur.artist.clone()
            };
            (cur.title.clone(), sub_line)
        } else {
            (
                plural(self.catalog.tracks.len(), "track", "tracks"),
                plural(self.catalog.albums.len(), "album", "albums"),
            )
        };

        let title_px = if title.chars().count() > 22 { 22. } else { 30. };
        let display_title = title.to_uppercase();

        let primary_btn: AnyElement = if saved_music.is_some() {
            let lbl = if playing { "Pause" } else { "Resume" };
            let ic = if playing { Lucide::Pause } else { Lucide::Play };
            let on_click = cx.listener(|this, _, window, cx| this.toggle_music_play(window, cx));
            if is_primary {
                hero_primary_btn("home-hero-listen-play", Some(ic), lbl)
                    .on_click(on_click)
                    .into_any_element()
            } else {
                hero_secondary_btn("home-hero-listen-play", Some(ic), lbl)
                    .on_click(on_click)
                    .into_any_element()
            }
        } else {
            let on_click = cx.listener(|this, _, window, cx| {
                this.play_all_library_tracks(Some(false), window, cx);
            });
            if is_primary {
                hero_primary_btn("home-hero-listen-play", Some(Lucide::Play), "Play all")
                    .on_click(on_click)
                    .into_any_element()
            } else {
                hero_secondary_btn("home-hero-listen-play", Some(Lucide::Play), "Play all")
                    .on_click(on_click)
                    .into_any_element()
            }
        };

        let shuffle_btn = hero_secondary_btn("home-hero-listen-shuffle", Some(Lucide::Shuffle), "Shuffle")
            .on_click(cx.listener(|this, _, window, cx| {
                this.play_all_library_tracks(Some(true), window, cx);
            }));

        let collage_with_covers: Vec<(AlbumTile, Option<std::sync::Arc<Image>>)> = collage_albums
            .iter()
            .map(|a| (a.clone(), self.album_cover(&a.artist, &a.album)))
            .collect();
        let has_collage = !collage_with_covers.is_empty();

        hero_surface(258, false)
            .id("home-hero-listen")
            .flex_1()
            .when(single_card, |card| card.w_full())
            .when(!single_card, |card| card.min_w(px(340.)))
            .min_h(px(264.))
            .p_6()
            .justify_end()
            .when(has_collage, |card| {
                card.child(
                    div()
                        .absolute()
                        .top(px(18.))
                        .right(px(18.))
                        .child(render_sleeve_collage(&collage_with_covers)),
                )
            })
            .child(
                v_flex()
                    .relative()
                    .w_full()
                    .gap_2()
                    .when(has_collage, |col| col.pr(px(170.)))
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::BOLD)
                            .text_color(hsla(0., 0., 1., 0.80))
                            .child("LISTEN"),
                    )
                    .child(
                        div()
                            .text_size(px(title_px))
                            .line_height(relative(0.98))
                            .font_weight(FontWeight::EXTRA_BOLD)
                            .text_color(rgb(0xffffff))
                            .truncate()
                            .child(display_title),
                    )
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(hsla(0., 0., 1., 0.88))
                            .truncate()
                            .child(sub),
                    )
                    .child(
                        h_flex()
                            .pt_2()
                            .gap_2p5()
                            .flex_wrap()
                            .child(primary_btn)
                            .child(shuffle_btn),
                    ),
            )
    }

    fn render_home_watch_hero(
        &self,
        unfinished: Option<&ResumeVideo>,
        total_videos: usize,
        is_primary: bool,
        single_card: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let (title, facts, ratio, hue_deg, resume_target) = if let Some(first) = unfinished {
            let name = if !first.entry.base_title.is_empty() {
                first.entry.base_title.clone()
            } else {
                first.entry.title.clone()
            };
            let line = format!("{} · {}", label(&first.entry), format_time_left(first.remaining_ms));
            let h = sleeve_hash(&name) % 360;
            (name, line, Some(first.ratio), h, Some((first.entry.clone(), first.position_ms)))
        } else {
            (
                plural(total_videos, "title", "titles"),
                "Films, series and clips".to_string(),
                None,
                20u32,
                None,
            )
        };

        let has_resume = resume_target.is_some();
        let title_px = if title.chars().count() > 22 { 22. } else { 30. };
        let display_title = title.to_uppercase();

        let browse_watch_btn: Option<AnyElement> = if !has_resume {
            let on_click = cx.listener(|this, _, _, cx| this.open_room(Room::Watch(WatchKind::All), cx));
            let btn = if is_primary {
                hero_primary_btn("home-hero-watch-open", Some(Lucide::Film), "Browse Watch")
                    .on_click(on_click)
                    .into_any_element()
            } else {
                hero_secondary_btn("home-hero-watch-open", Some(Lucide::Film), "Browse Watch")
                    .on_click(on_click)
                    .into_any_element()
            };
            Some(btn)
        } else {
            None
        };

        let hero_imdb: Option<&str> = unfinished
            .and_then(|first| {
                self.catalog
                    .movies
                    .iter()
                    .chain(self.catalog.series.iter())
                    .find(|t| t.items.iter().any(|i| i.entry.key == first.entry.key || i.entry.id == first.entry.id))
                    .and_then(|t| t.imdb.as_deref())
            })
            .or_else(|| {
                self.catalog
                    .movies
                    .iter()
                    .chain(self.catalog.series.iter())
                    .find_map(|t| t.imdb.as_deref())
            });
        let hero_backdrop = self.video_backdrop_image(hero_imdb);

        hero_surface_with_backdrop(hue_deg, true, hero_backdrop)
            .id("home-hero-watch")
            .flex_1()
            .when(single_card, |card| card.w_full())
            .when(!single_card, |card| card.min_w(px(340.)))
            .min_h(px(264.))
            .p_6()
            .justify_end()
            .child(
                v_flex()
                    .relative()
                    .w_full()
                    .gap_2()
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::BOLD)
                            .text_color(hsla(0., 0., 1., 0.80))
                            .child("WATCH"),
                    )
                    .child(
                        div()
                            .text_size(px(title_px))
                            .line_height(relative(0.98))
                            .font_weight(FontWeight::EXTRA_BOLD)
                            .text_color(rgb(0xffffff))
                            .truncate()
                            .child(display_title),
                    )
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(hsla(0., 0., 1., 0.88))
                            .truncate()
                            .child(facts),
                    )
                    .when_some(ratio, |col, r| col.child(hero_progress_bar(r)))
                    .child(
                        h_flex()
                            .pt_2()
                            .gap_2p5()
                            .flex_wrap()
                            .when_some(resume_target, |row, (entry, pos)| {
                                let on_click = cx.listener(move |this, _, window, cx| {
                                    this.activate_entry(entry.clone(), Some(pos), window, cx);
                                });
                                let btn: AnyElement = if is_primary {
                                    hero_primary_btn("home-hero-watch-continue", Some(Lucide::Play), "Continue")
                                        .on_click(on_click)
                                        .into_any_element()
                                } else {
                                    hero_secondary_btn("home-hero-watch-continue", Some(Lucide::Play), "Continue")
                                        .on_click(on_click)
                                        .into_any_element()
                                };
                                row.child(btn)
                            })
                            .when_some(browse_watch_btn, |row, btn| row.child(btn)),
                    ),
            )
    }

    fn render_home_albums(&self, albums_preview: Vec<AlbumTile>, cx: &mut Context<Self>) -> impl IntoElement {
        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).child("Albums"))
                    .child(
                        Button::new("home-all-albums")
                            .ghost()
                            .small()
                            .label("All albums")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.open_room(Room::Listen(ListenTab::Albums), cx);
                            })),
                    ),
            )
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(albums_preview.into_iter().map(|album| {
                        let a_key = album.key.clone();
                        let play_key = album.key.clone();
                        v_flex()
                            .id(SharedString::from(format!("home-alb-{}", album.key)))
                            .w(px(148.))
                            .gap_2()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Album(a_key.clone()), cx);
                            }))
                            .child(
                                div()
                                    .relative()
                                    .child(album_sleeve_with_cover(
                                        album.hue,
                                        album.seed,
                                        &album.monogram,
                                        self.album_cover(&album.artist, &album.album),
                                        148.,
                                    ))
                                    .child(
                                        div()
                                            .absolute()
                                            .bottom_2()
                                            .right_2()
                                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                            .child(
                                                Button::new(SharedString::from(format!("home-alb-play-{}", album.key)))
                                                    .primary()
                                                    .small()
                                                    .label("Play")
                                                    .on_click(cx.listener(move |this, _, window, cx| {
                                                        this.play_album_key(&play_key, 0, None, window, cx);
                                                    })),
                                            ),
                                    ),
                            )
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(album.album))
                                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(album.artist)),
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
        let heading = if show_clips_instead { "Clips" } else { "Movies and series" };
        let link_lbl = if show_clips_instead { "All clips" } else { "All video" };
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
                    .child(div().text_lg().font_weight(FontWeight::BOLD).child(heading))
                    .child(
                        Button::new("home-all-video")
                            .ghost()
                            .small()
                            .label(link_lbl)
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_room(target_room.clone(), cx);
                            })),
                    ),
            )
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(video_preview.into_iter().map(|tile| {
                        let t_key = tile.key.clone();
                        let w = if show_clips_instead { 216. } else { 142. };
                        let h = if show_clips_instead { 122. } else { 210. };
                        let sub = tile.subtitle_line(format_bytes);
                        let badge = match tile.kind {
                            VideoKind::Series => Some("Series"),
                            VideoKind::Movie => Some("Film"),
                            VideoKind::Clip => Some("Clip"),
                        };
                        v_flex()
                            .id(SharedString::from(format!("home-vid-{}", tile.key)))
                            .w(px(w))
                            .gap_2()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Title(t_key.clone()), cx);
                            }))
                            .child(video_art_with_poster(
                                &tile.title,
                                badge,
                                if show_clips_instead { None } else { self.video_poster_image(&tile) },
                                w,
                                h,
                            ))
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(tile.title))
                                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                            )
                    })),
            )
    }

    fn render_keep_playing(
        &self,
        videos: &[ResumeVideo],
        music: Option<&TrackItem>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let mut side_rows: Vec<AnyElement> = Vec::new();
        let hero_el: AnyElement;

        if let Some(first) = videos.first() {
            let entry = first.entry.clone();
            let pos = first.position_ms;
            let title = if !entry.base_title.is_empty() {
                entry.base_title.clone()
            } else {
                entry.title.clone()
            };
            let meta = format!("{} · {}", label(&entry), format_time_left(first.remaining_ms));
            let ratio = first.ratio;
            let keep_imdb = self
                .catalog
                .movies
                .iter()
                .chain(self.catalog.series.iter())
                .find(|t| t.items.iter().any(|i| i.entry.key == entry.key || i.entry.id == entry.id))
                .and_then(|t| t.imdb.as_deref());
            let keep_poster = self.video_backdrop_image(keep_imdb);
            hero_el = h_flex()
                .id("keep-hero-video")
                .flex_1()
                .min_w(px(360.))
                .p_4()
                .gap_4()
                .items_center()
                .rounded(px(16.))
                .bg(rgb(CARD))
                .border_1()
                .border_color(rgb(LINE))
                .child(video_art_with_poster(&title, Some("VIDEO"), keep_poster, 156., 96.))
                .child(
                    v_flex()
                        .flex_1()
                        .min_w_0()
                        .gap_2()
                        .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(DIM)).child("Continue watching"))
                        .child(div().text_lg().font_weight(FontWeight::BOLD).truncate().child(title))
                        .child(div().text_sm().text_color(rgb(DIM)).child(meta))
                        .child(
                            div()
                                .h(px(3.))
                                .w_full()
                                .rounded(px(2.))
                                .bg(hsla(0., 0., 1., 0.08))
                                .child(div().h_full().rounded(px(2.)).w(relative(ratio)).bg(rgb(BRAND))),
                        )
                        .child(
                            h_flex().gap_2().pt_1().child(
                                Button::new("keep-hero-resume")
                                    .primary()
                                    .small()
                                    .label("Resume")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.activate_entry(entry.clone(), Some(pos), window, cx);
                                    })),
                            ),
                        ),
                )
                .into_any_element();

            for item in videos.iter().skip(1).take(3) {
                side_rows.push(self.render_keep_video_side_row(item, cx).into_any_element());
            }
            if let Some(m) = music {
                side_rows.push(self.render_keep_music_row(m, cx).into_any_element());
            }
        } else if let Some(m) = music {
            hero_el = self.render_keep_music_hero(m, cx).into_any_element();
        } else {
            hero_el = div().into_any_element();
        }

        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child("Keep playing"))
            .child(
                h_flex()
                    .items_start()
                    .gap_4()
                    .child(hero_el)
                    .when(!side_rows.is_empty(), |this| {
                        this.child(v_flex().w(px(300.)).gap_2().children(side_rows))
                    }),
            )
    }

    fn render_keep_video_side_row(&self, item: &ResumeVideo, cx: &mut Context<Self>) -> impl IntoElement {
        let e = item.entry.clone();
        let p = item.position_ms;
        let t = if !e.base_title.is_empty() { e.base_title.clone() } else { e.title.clone() };
        let sub = format!("{} · {}", label(&e), format_time_left(item.remaining_ms));
        h_flex()
            .id(SharedString::from(format!("keep-side-{}", e.key)))
            .items_center()
            .justify_between()
            .gap_3()
            .p_3()
            .rounded(px(12.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
            .cursor_pointer()
            .hover(|s| s.bg(rgb(CARD_ELEVATED)))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.activate_entry(e.clone(), Some(p), window, cx);
            }))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(t))
                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
            )
    }

    fn render_keep_music_hero(&self, m: &TrackItem, cx: &mut Context<Self>) -> impl IntoElement {
        let status_txt = if self.music_queue.paused_for_video {
            "Paused for a video".to_string()
        } else if self.music_is_playing() {
            "Playing now".to_string()
        } else {
            format!("{} · {}", m.artist, m.album)
        };
        let is_playing = self.music_is_playing();
        h_flex()
            .id("keep-hero-music")
            .flex_1()
            .items_center()
            .gap_4()
            .p_5()
            .rounded(px(14.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
            .child(album_sleeve_with_cover(
                m.hue,
                m.seed,
                &m.monogram,
                self.album_cover(&m.artist, &m.album),
                92.,
            ))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_1p5()
                    .child(div().text_xs().font_weight(FontWeight::MEDIUM).text_color(rgb(DIM)).child("Music"))
                    .child(div().text_xl().font_weight(FontWeight::BOLD).truncate().child(m.title.clone()))
                    .child(div().text_sm().text_color(rgb(DIM)).truncate().child(status_txt))
                    .child(
                        h_flex()
                            .gap_2()
                            .pt_1()
                            .child(
                                Button::new("keep-music-play")
                                    .primary()
                                    .small()
                                    .label(if is_playing { "Pause" } else { "Play" })
                                    .on_click(cx.listener(|this, _, window, cx| this.toggle_music_play(window, cx))),
                            )
                            .child(
                                Button::new("keep-music-open")
                                    .ghost()
                                    .small()
                                    .label("Open player")
                                    .on_click(cx.listener(|this, _, _, cx| this.open_detail(DetailView::Playing, cx))),
                            ),
                    ),
            )
    }

    fn render_keep_music_row(&self, m: &TrackItem, cx: &mut Context<Self>) -> impl IntoElement {
        let sub = if self.music_queue.paused_for_video {
            "Paused for a video".to_string()
        } else {
            format!("{} · {}", m.artist, m.album)
        };
        h_flex()
            .id("keep-side-music")
            .items_center()
            .gap_3()
            .p_3()
            .rounded(px(12.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
            .cursor_pointer()
            .hover(|s| s.bg(rgb(CARD_ELEVATED)))
            .on_click(cx.listener(|this, _, window, cx| this.toggle_music_play(window, cx)))
            .child(album_sleeve_with_cover(
                m.hue,
                m.seed,
                &m.monogram,
                self.album_cover(&m.artist, &m.album),
                42.,
            ))
            .child(
                v_flex()
                    .flex_1()
                    .min_w_0()
                    .gap_0p5()
                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(m.title.clone()))
                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
            )
            .child(div().text_xs().text_color(rgb(INK)).child(if self.music_is_playing() { "Pause" } else { "Play" }))
    }
}

/// 2x2 album sleeve collage for the Home `Listen` hero card.
fn render_sleeve_collage(albums: &[(AlbumTile, Option<std::sync::Arc<Image>>)]) -> Div {
    let tile_at = |idx: usize| -> Div {
        let tile = if let Some((a, cover)) = albums.get(idx).or_else(|| albums.first()) {
            album_sleeve_with_cover(a.hue, a.seed, &a.monogram, cover.clone(), 72.)
        } else {
            div().size(px(72.)).rounded(px(10.)).bg(rgb(CARD_ELEVATED))
        };
        tile.shadow_lg()
    };
    v_flex()
        .flex_none()
        .gap_2()
        .opacity(0.95)
        .child(h_flex().gap_2().child(tile_at(0)).child(tile_at(1)))
        .child(h_flex().gap_2().child(tile_at(2)).child(tile_at(3)))
}
