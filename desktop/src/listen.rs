//! Listen room (`For You`, `Liked`, `Albums`, `Artists`, `Tracks`), plus Album
//! and Artist detail pages, shared Quick Picks / Listen Again / Liked Songs views,
//! and Calm Provenance Truth Line.

#![forbid(unsafe_code)]

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::ops::Range;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::input::Input;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::{Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::api::{MUSIC_DISCOVER_MOODS, SuggestedAlbum, SuggestedArtist, format_duration};
use crate::app::{DetailView, LikedSort, ListenTab, PearTube, Room, TrackSortCol};
use crate::catalog::{AlbumTile, ArtistGroup, TrackRow, fold, is_saved, is_yt, monogram, plural, sleeve_hash};
use crate::liked_songs::SavedSongRecord;
use crate::list::{column, detail_column, floating_back_pill, format_bytes, grid_columns};
use crate::music::TrackItem;
use crate::sleeves::{
    album_sleeve, album_sleeve_with_cover, artist_sleeve_stack_with_covers, hero_primary_btn,
    hero_secondary_btn, optical_hairline_color,
};
use crate::theme::{
    ACCENT, BG, BRAND, BRAND_HOVER, DIM, GLASS_BORDER, INK, LINE, PEARL, PEARL_INK,
};

fn track_quality_info(row: &TrackRow) -> Option<(u32, &'static str)> {
    if row.is_yt {
        Some((128, "YouTube · AAC 128"))
    } else {
        None
    }
}

fn compare_opt_u64(a: Option<u64>, b: Option<u64>, asc: bool) -> Ordering {
    match (a, b) {
        (Some(va), Some(vb)) => {
            if asc {
                va.cmp(&vb)
            } else {
                vb.cmp(&va)
            }
        }
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn compare_track_rows(
    a: &TrackRow,
    b: &TrackRow,
    sort_col: TrackSortCol,
    asc: bool,
    durations: &HashMap<String, u64>,
) -> Ordering {
    match sort_col {
        TrackSortCol::Order => Ordering::Equal,
        TrackSortCol::Title => {
            let c = a.track_name.to_lowercase().cmp(&b.track_name.to_lowercase());
            if asc { c } else { c.reverse() }
        }
        TrackSortCol::Artist => {
            let c = a.artist.to_lowercase().cmp(&b.artist.to_lowercase());
            if asc { c } else { c.reverse() }
        }
        TrackSortCol::Album => {
            let c = a.album_title.to_lowercase().cmp(&b.album_title.to_lowercase());
            if asc { c } else { c.reverse() }
        }
        TrackSortCol::Quality => {
            let qa = track_quality_info(a).map(|(r, _)| u64::from(r));
            let qb = track_quality_info(b).map(|(r, _)| u64::from(r));
            // Ascending = highest quality first (matching sketch), unknown last in both directions.
            compare_opt_u64(qa, qb, !asc)
        }
        TrackSortCol::Size => {
            let sa = (a.entry.size > 0).then_some(a.entry.size);
            let sb = (b.entry.size > 0).then_some(b.entry.size);
            // Ascending = largest first (matching sketch), unknown last in both directions.
            compare_opt_u64(sa, sb, !asc)
        }
        TrackSortCol::Time => {
            let da = durations.get(&a.entry.key).copied().filter(|&d| d > 0);
            let db = durations.get(&b.entry.key).copied().filter(|&d| d > 0);
            compare_opt_u64(da, db, !asc)
        }
    }
}

#[cfg_attr(not(test), allow(dead_code))]
fn sort_track_rows<'a>(
    tracks: &[&'a TrackRow],
    query: &str,
    sort_col: TrackSortCol,
    asc: bool,
    durations: &HashMap<String, u64>,
) -> Vec<&'a TrackRow> {
    let q = query.trim().to_lowercase();
    let mut indexed: Vec<(usize, &'a TrackRow)> = tracks
        .iter()
        .copied()
        .filter(|t| {
            q.is_empty()
                || t.track_name.to_lowercase().contains(&q)
                || t.artist.to_lowercase().contains(&q)
                || t.album_title.to_lowercase().contains(&q)
        })
        .enumerate()
        .collect();

    if sort_col == TrackSortCol::Order {
        if !asc {
            indexed.reverse();
        }
        return indexed.into_iter().map(|(_, r)| r).collect();
    }

    indexed.sort_by(|(ia, a), (ib, b)| {
        let ord = compare_track_rows(a, b, sort_col, asc, durations);
        if ord == Ordering::Equal { ia.cmp(ib) } else { ord }
    });

    indexed.into_iter().map(|(_, r)| r).collect()
}

impl PearTube {
    /// Symmetrical Listen scope pill strip (`For You · Liked · Albums · Artists · Tracks`),
    /// mirroring Watch's top scope strip.
    fn render_listen_scope_strip(&self, active_tab: &ListenTab, cx: &mut Context<Self>) -> Div {
        let liked_count = self.liked_songs.len();
        let tabs: [(ListenTab, &'static str, String); 5] = [
            (ListenTab::ForYou, "listen-pill-foryou", "For You".to_string()),
            (
                ListenTab::Liked,
                "listen-pill-liked",
                if liked_count > 0 {
                    format!("Liked · {liked_count}")
                } else {
                    "Liked".to_string()
                },
            ),
            (ListenTab::Albums, "listen-pill-albums", "Albums".to_string()),
            (ListenTab::Artists, "listen-pill-artists", "Artists".to_string()),
            (ListenTab::Tracks, "listen-pill-tracks", "Tracks".to_string()),
        ];

        h_flex()
            .items_center()
            .gap_2()
            .flex_wrap()
            .children(tabs.into_iter().map(|(target, id, label_txt)| {
                let is_active = *active_tab == target;
                let is_liked_tab = target == ListenTab::Liked;
                h_flex()
                    .id(id)
                    .h(px(32.))
                    .px_3p5()
                    .gap_1p5()
                    .items_center()
                    .rounded(px(99.))
                    .bg(if is_active {
                        rgb(PEARL).into()
                    } else {
                        hsla(0., 0., 1., 0.05)
                    })
                    .border_1()
                    .border_color(if is_active {
                        Hsla::from(rgb(PEARL))
                    } else {
                        GLASS_BORDER
                    })
                    .text_xs()
                    .font_weight(if is_active { FontWeight::BOLD } else { FontWeight::MEDIUM })
                    .text_color(if is_active { rgb(PEARL_INK) } else { rgb(INK) })
                    .cursor_pointer()
                    .hover(|s| {
                        if is_active {
                            s
                        } else {
                            s.bg(hsla(0., 0., 1., 0.11)).text_color(rgb(PEARL))
                        }
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.listen_discover_mode = false;
                        this.open_room(Room::Listen(target.clone()), cx);
                    }))
                    .when(is_liked_tab, |row| {
                        row.child(
                            Icon::new(Lucide::Heart)
                                .with_size(px(12.))
                                .text_color(if is_active {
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

    pub fn render_listen(&self, tab: ListenTab, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let has_any_music = !self.catalog.albums.is_empty() || !self.catalog.tracks.is_empty();
        let has_liked_or_recent = !self.liked_songs.is_empty() || !self.recent_songs.is_empty();
        let has_discover_music = !self.is_p2p_only_metadata()
            && (self.discover_music_loading
                || self
                    .discover_music
                    .as_ref()
                    .is_some_and(|d| !d.songs.is_empty() || !d.albums.is_empty() || !d.artists.is_empty()));
        let show_discover = !self.is_p2p_only_metadata() && self.listen_discover_mode;
        let is_read_only = self.status.as_ref().is_some_and(|s| !s.writable);

        if show_discover {
            return column()
                .pt(px(62.))
                .pb_6()
                .gap_6()
                .child(
                    h_flex()
                        .items_center()
                        .justify_between()
                        .gap_4()
                        .child(
                            div()
                                .text_size(px(30.))
                                .font_weight(FontWeight::EXTRA_BOLD)
                                .text_color(rgb(PEARL))
                                .child("Listen"),
                        )
                        .child(self.render_listen_mode_switch(true, cx)),
                )
                .child(self.render_discover_music_room(cx))
                .into_any_element();
        }

        if tab == ListenTab::ForYou {
            return self.render_listen_for_you(is_read_only, has_any_music, has_liked_or_recent, has_discover_music, cx).into_any_element();
        }

        if tab == ListenTab::Liked {
            return column()
                .pt(px(62.))
                .pb_24()
                .gap_6()
                .child(
                    v_flex()
                        .gap_3()
                        .child(
                            h_flex()
                                .items_center()
                                .justify_between()
                                .gap_4()
                                .child(
                                    div()
                                        .text_size(px(30.))
                                        .font_weight(FontWeight::EXTRA_BOLD)
                                        .text_color(rgb(PEARL))
                                        .child("Listen"),
                                )
                                .when(!self.is_p2p_only_metadata(), |row| {
                                    row.child(self.render_listen_mode_switch(false, cx))
                                }),
                        )
                        .child(self.render_listen_scope_strip(&tab, cx)),
                )
                .child(self.render_liked_songs_view(cx))
                .into_any_element();
        }

        if !has_any_music {
            let short_writer = self
                .status
                .as_ref()
                .map(|s| s.writer.chars().take(12).collect::<String>())
                .unwrap_or_default();
            return column()
                .pt(px(62.))
                .pb_6()
                .gap_5()
                .child(
                    v_flex()
                        .gap_3()
                        .child(
                            h_flex()
                                .items_center()
                                .justify_between()
                                .gap_4()
                                .child(
                                    div()
                                        .text_size(px(30.))
                                        .font_weight(FontWeight::EXTRA_BOLD)
                                        .text_color(rgb(PEARL))
                                        .child("Listen"),
                                )
                                .when(!self.is_p2p_only_metadata(), |row| {
                                    row.child(self.render_listen_mode_switch(false, cx))
                                }),
                        )
                        .child(self.render_listen_scope_strip(&tab, cx)),
                )
                .when(is_read_only, |col| {
                    col.child(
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
                                    .child("This device is read-only on the current channel"),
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
                                        Button::new("listen-ro-pair")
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
                                        Button::new("listen-ro-settings")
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
                        .py_16()
                        .gap_3()
                        .items_center()
                        .text_center()
                        .child(div().text_lg().font_weight(FontWeight::BOLD).child("No music in your library yet"))
                        .child(
                            div()
                                .text_sm()
                                .text_color(rgb(DIM))
                                .child("Add a folder, a link, or search Soulseek & sources."),
                        )
                        .child(
                            h_flex()
                                .pt_2()
                                .gap_2()
                                .child(
                                    Button::new("listen-empty-add")
                                        .primary()
                                        .label("Add music")
                                        .on_click(cx.listener(|this, _, window, cx| this.open_add_modal(window, cx))),
                                )
                                .child(
                                    Button::new("listen-empty-find")
                                        .label("Find music")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.open_room(Room::Search, cx);
                                            this.search.update(cx, |inp, cx| inp.focus(window, cx));
                                        })),
                                ),
                        ),
                )
                .into_any_element();
        }

        let saved_only = self.listen_saved_only;
        let album_indices: Vec<usize> = self
            .catalog
            .albums
            .iter()
            .enumerate()
            .filter(|(_, a)| !saved_only || a.saved > 0)
            .map(|(i, _)| i)
            .collect();
        let artist_indices: Vec<usize> = self
            .catalog
            .artists
            .iter()
            .enumerate()
            .filter(|(_, a)| !saved_only || a.saved_tracks > 0)
            .map(|(i, _)| i)
            .collect();
        let has_unfiltered_tracks = self.catalog.tracks.iter().any(|t| !saved_only || t.saved);
        let has_query = tab == ListenTab::Tracks && !self.track_filter.read(cx).value().trim().is_empty();
        let track_indices = if tab == ListenTab::Tracks {
            self.filtered_track_indices(cx)
        } else {
            Vec::new()
        };
        let has_tracks = if tab == ListenTab::Tracks {
            !track_indices.is_empty()
        } else {
            has_unfiltered_tracks
        };

        let count_text = match tab {
            ListenTab::ForYou => plural(self.catalog.albums.len(), "album", "albums"),
            ListenTab::Liked => plural(self.liked_songs.len(), "song", "songs"),
            ListenTab::Albums => plural(album_indices.len(), "album", "albums"),
            ListenTab::Artists => plural(artist_indices.len(), "artist", "artists"),
            ListenTab::Tracks => plural(track_indices.len(), "track", "tracks"),
        };

        let header = v_flex()
            .gap_3()
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .gap_4()
                    .child(div().text_size(px(30.)).font_weight(FontWeight::EXTRA_BOLD).text_color(rgb(PEARL)).child("Listen"))
                    .when(!self.is_p2p_only_metadata(), |row| {
                        row.child(self.render_listen_mode_switch(false, cx))
                    }),
            )
            .child(self.render_listen_scope_strip(&tab, cx))
            .child(self.render_listen_header(&tab, &count_text, has_tracks, cx));

        let body: AnyElement = match tab {
            ListenTab::Albums => self.render_albums_grid(album_indices, window, cx).into_any_element(),
            ListenTab::Artists => self.render_artists_grid(artist_indices, window, cx).into_any_element(),
            ListenTab::Tracks => self
                .render_tracks_table(track_indices, has_unfiltered_tracks, has_query, cx)
                .into_any_element(),
            ListenTab::ForYou | ListenTab::Liked => div().into_any_element(),
        };

        v_flex()
            .size_full()
            .child(column().pt(px(62.)).pb_4().child(header))
            .child(div().flex_1().min_h_0().size_full().child(body))
            .into_any_element()
    }

    fn render_listen_for_you(
        &self,
        is_read_only: bool,
        has_any_music: bool,
        has_liked_or_recent: bool,
        has_discover_music: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let owned_album_sigs: HashSet<String> = self
            .catalog
            .albums
            .iter()
            .map(|a| format!("{}|{}", fold(&a.artist), fold(if a.album.is_empty() { &a.title } else { &a.album })))
            .collect();
        let discover_albums: Vec<SuggestedAlbum> = if self.is_p2p_only_metadata() {
            Vec::new()
        } else {
            self.discover_music
                .as_ref()
                .map(|d| {
                    d.albums
                        .iter()
                        .filter(|a| !owned_album_sigs.contains(&format!("{}|{}", fold(&a.artist), fold(&a.title))))
                        .take(12)
                        .cloned()
                        .collect()
                })
                .unwrap_or_default()
        };
        let discover_artists: Vec<SuggestedArtist> = if self.is_p2p_only_metadata() {
            Vec::new()
        } else {
            self.discover_music
                .as_ref()
                .map(|d| d.artists.iter().take(12).cloned().collect())
                .unwrap_or_default()
        };
        let lib_albums: Vec<AlbumTile> = self.catalog.albums.iter().take(12).cloned().collect();
        let lib_artists: Vec<ArtistGroup> = self.catalog.artists.iter().take(10).cloned().collect();

        if !has_any_music && !has_liked_or_recent && !has_discover_music {
            return column()
                .pt(px(62.))
                .pb_16()
                .gap_5()
                .child(
                    v_flex()
                        .gap_3()
                        .child(
                            div()
                                .text_size(px(30.))
                                .font_weight(FontWeight::EXTRA_BOLD)
                                .text_color(rgb(PEARL))
                                .child("Listen"),
                        )
                        .child(self.render_listen_scope_strip(&ListenTab::ForYou, cx)),
                )
                .child(
                    v_flex()
                        .py_16()
                        .gap_3()
                        .items_center()
                        .text_center()
                        .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("No music yet."))
                        .child(
                            div()
                                .text_sm()
                                .text_color(rgb(DIM))
                                .child("Follow a channel with music, add a folder, or search Soulseek & sources."),
                        )
                        .child(
                            h_flex()
                                .pt_2()
                                .gap_2()
                                .child(
                                    hero_primary_btn("listen-fy-empty-add", Some(Lucide::Plus), "Add music")
                                        .on_click(cx.listener(|this, _, window, cx| this.open_add_modal(window, cx))),
                                )
                                .child(
                                    hero_secondary_btn("listen-fy-empty-find", Some(Lucide::Search), "Find music")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.open_room(Room::Search, cx);
                                            this.search.update(cx, |inp, cx| inp.focus(window, cx));
                                        })),
                                ),
                        ),
                );
        }

        let liked_count = self.liked_songs.len();
        let has_liked = liked_count > 0;
        let liked_hero_bg = linear_gradient(
            135.,
            linear_color_stop(hsla(256. / 360., 0.56, 0.22, 0.72), 0.0),
            linear_color_stop(hsla(228. / 360., 0.26, 0.09, 0.94), 1.0),
        );

        column()
            .pt(px(62.))
            .pb_24()
            .gap_7()
            .child(
                v_flex()
                    .gap_3()
                    .child(
                        h_flex()
                            .items_center()
                            .justify_between()
                            .gap_4()
                            .child(
                                div()
                                    .text_size(px(30.))
                                    .font_weight(FontWeight::EXTRA_BOLD)
                                    .text_color(rgb(PEARL))
                                    .child("Listen"),
                            )
                            .when(!self.is_p2p_only_metadata(), |row| {
                                row.child(self.render_listen_mode_switch(false, cx))
                            }),
                    )
                    .child(self.render_listen_scope_strip(&ListenTab::ForYou, cx)),
            )
            .when(is_read_only && !has_any_music, |col| {
                col.child(
                    div()
                        .px_4()
                        .py_3()
                        .rounded(px(12.))
                        .bg(hsla(38. / 360., 0.85, 0.55, 0.10))
                        .border_1()
                        .border_color(hsla(38. / 360., 0.85, 0.62, 0.30))
                        .text_xs()
                        .text_color(rgb(0xffd27d))
                        .child("Read-only channel — stream or star songs anytime; pair with your owner device in Settings to publish."),
                )
            })
            // 1. Liked Songs Hero Launch Card
            .child(
                h_flex()
                    .id("listen-liked-hero-card")
                    .w_full()
                    .p_5()
                    .gap_5()
                    .items_center()
                    .justify_between()
                    .rounded(px(18.))
                    .bg(liked_hero_bg)
                    .border_1()
                    .border_color(optical_hairline_color())
                    .cursor_pointer()
                    .hover(|s| s.border_color(hsla(256. / 360., 0.85, 0.74, 0.44)))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.open_room(Room::Listen(ListenTab::Liked), cx);
                    }))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_4()
                            .child(
                                div()
                                    .flex_none()
                                    .size(px(64.))
                                    .rounded(px(14.))
                                    .bg(linear_gradient(
                                        140.,
                                        linear_color_stop(rgb(BRAND), 0.0),
                                        linear_color_stop(hsla(275. / 360., 0.62, 0.34, 1.0), 1.0),
                                    ))
                                    .border_1()
                                    .border_color(optical_hairline_color())
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .child(Icon::new(Lucide::Heart).with_size(px(28.)).text_color(rgb(PEARL))),
                            )
                            .child(
                                v_flex()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_xl()
                                            .font_weight(FontWeight::EXTRA_BOLD)
                                            .text_color(rgb(PEARL))
                                            .child("Liked Songs"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(hsla(0., 0., 1., 0.70))
                                            .child(if has_liked {
                                                format!("{} · Prefers local lossless copies", plural(liked_count, "song", "songs"))
                                            } else {
                                                "Tap the heart on any song to build your cross-source collection".to_string()
                                            }),
                                    ),
                            ),
                    )
                    .when(has_liked, |row| {
                        row.child(
                            h_flex()
                                .gap_2p5()
                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .child(
                                    hero_primary_btn("listen-liked-hero-play", Some(Lucide::Play), "Play")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.play_liked_songs(false, window, cx);
                                        })),
                                )
                                .child(
                                    hero_secondary_btn("listen-liked-hero-shuffle", Some(Lucide::Shuffle), "Shuffle")
                                        .on_click(cx.listener(|this, _, window, cx| {
                                            this.play_liked_songs(true, window, cx);
                                        })),
                                ),
                        )
                    }),
            )
            // 2. Quick Picks with Mood Explorer pills
            .child(self.render_quick_picks_section(true, false, 8, cx))
            // 3. Listen Again horizontal rail
            .when(!self.recent_songs.is_empty(), |col| {
                col.child(self.render_listen_again_rail("listen-rec", cx))
            })
            // 4. Circular Artists rail (library + discover blended)
            .when(!lib_artists.is_empty() || !discover_artists.is_empty(), |col| {
                col.child(self.render_circular_artists_rail(&lib_artists, &discover_artists, cx))
            })
            // 5. Your Library Albums shelf
            .when(!lib_albums.is_empty(), |col| {
                col.child(
                    v_flex()
                        .gap_3()
                        .child(
                            h_flex()
                                .justify_between()
                                .items_center()
                                .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Your Albums"))
                                .child(
                                    Button::new("listen-fy-all-albums")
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
                                .id("listen-fy-lib-albums")
                                .w_full()
                                .overflow_x_scroll()
                                .gap_4()
                                .pb_2()
                                .children(lib_albums.into_iter().map(|alb| {
                                    let ak = alb.key.clone();
                                    let cover = self.album_cover(&alb.artist, &alb.album);
                                    v_flex()
                                        .id(SharedString::from(format!("lfy-alb-{}", alb.key)))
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
                                })),
                        ),
                )
            })
            // 6. Discover Albums shelf
            .when(!discover_albums.is_empty(), |col| {
                col.child(
                    v_flex()
                        .gap_3()
                        .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Discover Albums"))
                        .child(
                            h_flex()
                                .id("listen-fy-disc-albums")
                                .w_full()
                                .overflow_x_scroll()
                                .gap_4()
                                .pb_2()
                                .children(discover_albums.into_iter().enumerate().map(|(idx, alb)| {
                                    let seed = sleeve_hash(&format!("{}|{}", alb.artist, alb.title));
                                    let cover = self.discover_thumbs.get(&alb.art_url).cloned();
                                    let artist_open = alb.artist.clone();
                                    let sub = if alb.year.is_empty() {
                                        alb.artist.clone()
                                    } else {
                                        format!("{} · {}", alb.artist, alb.year)
                                    };
                                    v_flex()
                                        .id(SharedString::from(format!("lfy-dalb-{idx}")))
                                        .flex_none()
                                        .w(px(156.))
                                        .gap_2()
                                        .cursor_pointer()
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.explore_music_artist(artist_open.clone(), window, cx);
                                        }))
                                        .child(album_sleeve_with_cover(
                                            seed % 360,
                                            seed,
                                            &monogram(&alb.title),
                                            cover,
                                            156.,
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
                                                        .child(alb.title),
                                                )
                                                .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                                        )
                                })),
                        ),
                )
            })
    }

    fn render_circular_artists_rail(
        &self,
        lib_artists: &[ArtistGroup],
        discover_artists: &[SuggestedArtist],
        cx: &mut Context<Self>,
    ) -> Div {
        let mut seen = HashSet::new();
        let mut cards: Vec<AnyElement> = Vec::new();
        for (idx, artist) in lib_artists.iter().enumerate() {
            if !seen.insert(fold(&artist.name)) {
                continue;
            }
            let ak = artist.key.clone();
            let first_sleeve = self.artist_sleeves_with_covers(artist).into_iter().next();
            let seed = sleeve_hash(&artist.name);
            let avatar: AnyElement = match first_sleeve {
                Some((_, _, _, Some(image))) => div()
                    .size(px(112.))
                    .rounded(px(999.))
                    .overflow_hidden()
                    .bg(rgb(BG))
                    .border_1()
                    .border_color(optical_hairline_color())
                    .child(img(image).size_full().rounded_full().object_fit(ObjectFit::Cover))
                    .into_any_element(),
                Some((hue, s, mono, None)) => div()
                    .size(px(112.))
                    .rounded(px(999.))
                    .overflow_hidden()
                    .child(album_sleeve(hue, s, &mono, 112.))
                    .into_any_element(),
                None => div()
                    .size(px(112.))
                    .rounded(px(999.))
                    .overflow_hidden()
                    .child(album_sleeve(seed % 360, seed, &monogram(&artist.name), 112.))
                    .into_any_element(),
            };
            cards.push(
                v_flex()
                    .id(SharedString::from(format!("lfy-lart-{idx}")))
                    .flex_none()
                    .w(px(118.))
                    .items_center()
                    .gap_2()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_detail(DetailView::Artist(ak.clone()), cx);
                    }))
                    .child(avatar)
                    .child(
                        div()
                            .w_full()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .text_center()
                            .truncate()
                            .child(artist.name.clone()),
                    )
                    .into_any_element(),
            );
        }
        for (idx, artist) in discover_artists.iter().enumerate() {
            if !seen.insert(fold(&artist.name)) {
                continue;
            }
            let name_click = artist.name.clone();
            let seed = sleeve_hash(&artist.name);
            let avatar: AnyElement = match self.discover_thumbs.get(&artist.art_url).cloned() {
                Some(image) => div()
                    .size(px(112.))
                    .rounded(px(999.))
                    .overflow_hidden()
                    .bg(rgb(BG))
                    .border_1()
                    .border_color(optical_hairline_color())
                    .child(img(image).size_full().rounded_full().object_fit(ObjectFit::Cover))
                    .into_any_element(),
                None => div()
                    .size(px(112.))
                    .rounded(px(999.))
                    .overflow_hidden()
                    .child(album_sleeve(seed % 360, seed, &monogram(&artist.name), 112.))
                    .into_any_element(),
            };
            cards.push(
                v_flex()
                    .id(SharedString::from(format!("lfy-dart-{idx}")))
                    .flex_none()
                    .w(px(118.))
                    .items_center()
                    .gap_2()
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.explore_music_artist(name_click.clone(), window, cx);
                    }))
                    .child(avatar)
                    .child(
                        div()
                            .w_full()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .text_center()
                            .truncate()
                            .child(artist.name.clone()),
                    )
                    .into_any_element(),
            );
        }

        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Artists"))
            .child(
                h_flex()
                    .id("listen-fy-artists-rail")
                    .w_full()
                    .overflow_x_scroll()
                    .gap_4()
                    .pb_2()
                    .children(cards),
            )
    }

    /// Reusable Quick Picks section shared by Home (compact, with `Listen` link) and
    /// Listen `For You` (full, with Mood Explorer pills).
    pub(crate) fn render_quick_picks_section(
        &self,
        show_mood_pills: bool,
        show_listen_link: bool,
        max_items: usize,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut records: Vec<SavedSongRecord> = Vec::with_capacity(max_items);
        let mut seen = HashSet::new();
        for row in self.catalog.tracks.iter().take(max_items) {
            if let Some(rec) = SavedSongRecord::from_track_row(row)
                && seen.insert(rec.id.clone())
            {
                records.push(rec);
            }
        }
        if !self.is_p2p_only_metadata()
            && let Some(disc) = &self.discover_music
        {
            for song in &disc.songs {
                if records.len() >= max_items {
                    break;
                }
                if let Some(rec) = SavedSongRecord::from_suggested_song(song)
                    && seen.insert(rec.id.clone())
                {
                    records.push(rec);
                }
            }
        }

        let has_library_artists = !self.library_seed_artists().is_empty();
        let active_mood = self.discover_music_mood.as_str();
        let active_query = self.discover_music_query.as_str();
        let all_for_play = records.clone();
        let cur_id = self
            .music_queue
            .current()
            .and_then(TrackItem::to_saved_song_record)
            .map(|r| r.id);

        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Quick Picks"))
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .when(!records.is_empty(), |row| {
                                let play_all = all_for_play.clone();
                                row.child(
                                    Button::new(if show_listen_link { "home-qp-play-all" } else { "listen-qp-play-all" })
                                        .ghost()
                                        .small()
                                        .icon(Icon::new(Lucide::Play))
                                        .label("Play all")
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.play_saved_songs_at(
                                                &play_all,
                                                0,
                                                "Quick Picks".to_string(),
                                                false,
                                                window,
                                                cx,
                                            );
                                        })),
                                )
                            })
                            .when(show_listen_link, |row| {
                                row.child(
                                    Button::new("home-qp-open-listen")
                                        .ghost()
                                        .small()
                                        .label("Listen")
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.open_room(Room::Listen(ListenTab::ForYou), cx);
                                        })),
                                )
                            }),
                    ),
            )
            .when(show_mood_pills && !self.is_p2p_only_metadata(), |col| {
                col.child(
                    h_flex()
                        .id("listen-fy-mood-rail")
                        .w_full()
                        .overflow_x_scroll()
                        .gap_2()
                        .pb_1()
                        .when(has_library_artists, |row| {
                            let is_on = active_query.is_empty() && active_mood == "library";
                            row.child(self.render_music_mood_pill("lfy-mood-library", "For You", "library", is_on, cx))
                        })
                        .children(MUSIC_DISCOVER_MOODS.iter().map(|&(id, label_txt)| {
                            let is_on = active_query.is_empty() && active_mood == id;
                            self.render_music_mood_pill(
                                SharedString::from(format!("lfy-mood-{id}")),
                                label_txt,
                                id,
                                is_on,
                                cx,
                            )
                        })),
                )
            })
            .child(if records.is_empty() {
                div()
                    .py_4()
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child(if self.discover_music_loading {
                        "Loading picks…"
                    } else {
                        "Add albums or pick a mood to fill Quick Picks."
                    })
                    .into_any_element()
            } else {
                let id_prefix = if show_listen_link { "hqp" } else { "lqp" };
                h_flex()
                    .w_full()
                    .flex_wrap()
                    .gap_2p5()
                    .children(records.into_iter().enumerate().map(|(idx, rec)| {
                        let is_playing = cur_id.as_deref() == Some(rec.id.as_str());
                        let is_liked = self.liked_songs.iter().any(|r| r.id == rec.id);
                        let is_local = rec.resolve_in_catalog(&self.catalog).is_some();
                        let cover = self
                            .album_cover(&rec.artist, &rec.album)
                            .or_else(|| self.discover_thumbs.get(&rec.art_url).cloned());
                        let list_for_click = all_for_play.clone();
                        let rec_for_like = rec.clone();
                        let sub = if !rec.artist.is_empty() && !rec.album.is_empty() {
                            format!("{} · {}", rec.artist, rec.album)
                        } else if !rec.artist.is_empty() {
                            rec.artist.clone()
                        } else {
                            rec.album.clone()
                        };

                        h_flex()
                            .id(SharedString::from(format!("{id_prefix}-{idx}")))
                            .w(px(340.))
                            .flex_grow(1.0)
                            .items_center()
                            .gap_3()
                            .p_2()
                            .rounded(px(12.))
                            .bg(if is_playing {
                                hsla(256. / 360., 0.85, 0.72, 0.14)
                            } else {
                                hsla(0., 0., 1., 0.03)
                            })
                            .border_1()
                            .border_color(if is_playing {
                                hsla(256. / 360., 0.85, 0.72, 0.36)
                            } else {
                                hsla(0., 0., 1., 0.06)
                            })
                            .cursor_pointer()
                            .hover(|s| s.bg(hsla(0., 0., 1., 0.07)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.play_saved_songs_at(
                                    &list_for_click,
                                    idx,
                                    "Quick Picks".to_string(),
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
                                44.,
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
                                            .text_color(if is_playing { rgb(BRAND_HOVER) } else { rgb(PEARL) })
                                            .truncate()
                                            .child(rec.title),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(DIM))
                                            .truncate()
                                            .child(if is_local { sub } else { format!("{sub} · Stream") }),
                                    ),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("{id_prefix}-like-{idx}")))
                                    .size(px(32.))
                                    .rounded(px(99.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(hsla(0., 0., 1., 0.10)))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.toggle_like_record(rec_for_like.clone(), cx);
                                    }))
                                    .child(
                                        Icon::new(Lucide::Heart)
                                            .with_size(px(15.))
                                            .text_color(if is_liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                                    ),
                            )
                    }))
                    .into_any_element()
            })
    }

    /// Reusable Listen Again horizontal rail from `recent_songs`, shared by Home and Listen.
    pub(crate) fn render_listen_again_rail(&self, id_prefix: &'static str, cx: &mut Context<Self>) -> Div {
        let recents: Vec<SavedSongRecord> = self.recent_songs.iter().take(12).cloned().collect();
        let all_recents = recents.clone();
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Listen Again"))
            .child(
                h_flex()
                    .id(SharedString::from(format!("{id_prefix}-rail")))
                    .w_full()
                    .overflow_x_scroll()
                    .gap_4()
                    .pb_2()
                    .children(recents.into_iter().enumerate().map(|(idx, rec)| {
                        let is_liked = self.liked_songs.iter().any(|r| r.id == rec.id);
                        let cover = self
                            .album_cover(&rec.artist, &rec.album)
                            .or_else(|| self.discover_thumbs.get(&rec.art_url).cloned());
                        let list_click = all_recents.clone();
                        let rec_like = rec.clone();
                        v_flex()
                            .id(SharedString::from(format!("{id_prefix}-card-{idx}")))
                            .flex_none()
                            .w(px(148.))
                            .gap_2()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.play_saved_songs_at(
                                    &list_click,
                                    idx,
                                    "Listen Again".to_string(),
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
                                148.,
                            ))
                            .child(
                                h_flex()
                                    .items_start()
                                    .justify_between()
                                    .gap_1()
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
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("{id_prefix}-like-{idx}")))
                                            .size(px(26.))
                                            .rounded(px(99.))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .hover(|s| s.bg(hsla(0., 0., 1., 0.10)))
                                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                this.toggle_like_record(rec_like.clone(), cx);
                                            }))
                                            .child(
                                                Icon::new(Lucide::Heart)
                                                    .with_size(px(13.))
                                                    .text_color(if is_liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                                            ),
                                    ),
                            )
                    })),
            )
    }

    /// Full Liked Songs collection view (reused by `ListenTab::Liked` and `HomeScope::Liked`):
    /// Play, Shuffle, filter, sort, 1-tap unlike, and non-blocking Undo bar.
    pub(crate) fn render_liked_songs_view(&self, cx: &mut Context<Self>) -> Div {
        let q = self.liked_filter.read(cx).value().trim().to_lowercase();
        let mut visible: Vec<SavedSongRecord> = self
            .liked_songs
            .iter()
            .filter(|r| {
                q.is_empty()
                    || r.title.to_lowercase().contains(&q)
                    || r.artist.to_lowercase().contains(&q)
                    || r.album.to_lowercase().contains(&q)
            })
            .cloned()
            .collect();

        match self.liked_sort {
            LikedSort::Recent => visible.sort_by(|a, b| b.timestamp_ms.cmp(&a.timestamp_ms)),
            LikedSort::Title => visible.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase())),
            LikedSort::Artist => visible.sort_by(|a, b| {
                a.artist
                    .to_lowercase()
                    .cmp(&b.artist.to_lowercase())
                    .then_with(|| a.title.to_lowercase().cmp(&b.title.to_lowercase()))
            }),
        }

        let all_visible = visible.clone();
        let total = self.liked_songs.len();
        let cur_id = self
            .music_queue
            .current()
            .and_then(TrackItem::to_saved_song_record)
            .map(|r| r.id);
        let sort_pill = |id: &'static str, lbl: &'static str, target: LikedSort, cx: &mut Context<Self>| {
            let active = self.liked_sort == target;
            div()
                .id(id)
                .px_3()
                .py_1()
                .rounded(px(99.))
                .bg(if active { rgb(PEARL).into() } else { hsla(0., 0., 1., 0.05) })
                .border_1()
                .border_color(if active { Hsla::from(rgb(PEARL)) } else { GLASS_BORDER })
                .text_xs()
                .font_weight(if active { FontWeight::BOLD } else { FontWeight::MEDIUM })
                .text_color(if active { rgb(PEARL_INK) } else { rgb(DIM) })
                .cursor_pointer()
                .hover(|s| if active { s } else { s.text_color(rgb(PEARL)) })
                .on_click(cx.listener(move |this, _, _, cx| {
                    this.liked_sort = target;
                    cx.notify();
                }))
                .child(lbl)
        };

        v_flex()
            .w_full()
            .gap_5()
            // Header with Play + Shuffle
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .flex_wrap()
                    .gap_4()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_4()
                            .child(
                                div()
                                    .flex_none()
                                    .size(px(56.))
                                    .rounded(px(14.))
                                    .bg(linear_gradient(
                                        140.,
                                        linear_color_stop(rgb(BRAND), 0.0),
                                        linear_color_stop(hsla(275. / 360., 0.62, 0.34, 1.0), 1.0),
                                    ))
                                    .border_1()
                                    .border_color(optical_hairline_color())
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .child(Icon::new(Lucide::Heart).with_size(px(24.)).text_color(rgb(PEARL))),
                            )
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_2xl()
                                            .font_weight(FontWeight::EXTRA_BOLD)
                                            .text_color(rgb(PEARL))
                                            .child("Liked Songs"),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(DIM))
                                            .child(plural(total, "song", "songs")),
                                    ),
                            ),
                    )
                    .when(!visible.is_empty(), |row| {
                        let list_play = all_visible.clone();
                        let list_shuf = all_visible.clone();
                        row.child(
                            h_flex()
                                .gap_2p5()
                                .child(
                                    hero_primary_btn("liked-play-all", Some(Lucide::Play), "Play").on_click(
                                        cx.listener(move |this, _, window, cx| {
                                            this.play_saved_songs_at(
                                                &list_play,
                                                0,
                                                "Liked Songs".to_string(),
                                                false,
                                                window,
                                                cx,
                                            );
                                        }),
                                    ),
                                )
                                .child(
                                    hero_secondary_btn("liked-shuffle-all", Some(Lucide::Shuffle), "Shuffle").on_click(
                                        cx.listener(move |this, _, window, cx| {
                                            this.play_saved_songs_at(
                                                &list_shuf,
                                                0,
                                                "Liked Songs".to_string(),
                                                true,
                                                window,
                                                cx,
                                            );
                                        }),
                                    ),
                                ),
                        )
                    }),
            )
            // Non-blocking Undo banner after 1-tap unlike
            .when_some(self.liked_undo.clone(), |col, removed| {
                let rec_restore = removed.clone();
                col.child(
                    h_flex()
                        .w_full()
                        .px_4()
                        .py_2p5()
                        .items_center()
                        .justify_between()
                        .gap_3()
                        .rounded(px(12.))
                        .bg(hsla(228. / 360., 0.24, 0.12, 0.92))
                        .border_1()
                        .border_color(optical_hairline_color())
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(PEARL))
                                .child(format!("Removed “{}” from Liked Songs.", removed.title)),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    Button::new("liked-undo-restore")
                                        .small()
                                        .primary()
                                        .label("Undo")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.restore_liked_song(rec_restore.clone(), cx);
                                        })),
                                )
                                .child(
                                    Button::new("liked-undo-dismiss")
                                        .ghost()
                                        .xsmall()
                                        .icon(Icon::new(Lucide::X).with_size(px(12.)).text_color(rgb(DIM)))
                                        .on_click(cx.listener(|this, _, _, cx| {
                                            this.liked_undo = None;
                                            cx.notify();
                                        })),
                                ),
                        ),
                )
            })
            // Filter + Sort controls
            .when(total > 0, |col| {
                col.child(
                    h_flex()
                        .justify_between()
                        .items_center()
                        .flex_wrap()
                        .gap_3()
                        .child(
                            div().w(px(320.)).child(
                                Input::new(&self.liked_filter)
                                    .prefix(Icon::new(Lucide::Search).text_color(rgb(DIM)))
                                    .cleanable(true),
                            ),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .gap_1p5()
                                .child(sort_pill("liked-sort-recent", "Recently Added", LikedSort::Recent, cx))
                                .child(sort_pill("liked-sort-title", "Title", LikedSort::Title, cx))
                                .child(sort_pill("liked-sort-artist", "Artist", LikedSort::Artist, cx)),
                        ),
                )
            })
            // Song list or empty state
            .child(if visible.is_empty() {
                v_flex()
                    .py_16()
                    .gap_2()
                    .items_center()
                    .text_center()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(PEARL))
                            .child(if total == 0 {
                                "No liked songs yet."
                            } else {
                                "No liked songs match that filter."
                            }),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child(if total == 0 {
                                "Tap the heart on any track in Listen, Home, or Now Playing."
                            } else {
                                "Try a different title, artist, or album."
                            }),
                    )
                    .into_any_element()
            } else {
                v_flex()
                    .border_t_1()
                    .border_color(rgb(LINE))
                    .children(visible.into_iter().enumerate().map(|(idx, rec)| {
                        let is_cur = cur_id.as_deref() == Some(rec.id.as_str());
                        let local_row = rec.resolve_in_catalog(&self.catalog);
                        let source_badge = match local_row {
                            Some(r) if r.saved && !r.is_yt => "On device",
                            Some(r) if r.is_yt => "YouTube",
                            Some(_) => "Library",
                            None => "Stream",
                        };
                        let cover = self
                            .album_cover(&rec.artist, &rec.album)
                            .or_else(|| self.discover_thumbs.get(&rec.art_url).cloned());
                        let list_click = all_visible.clone();
                        let rec_unlike = rec.clone();
                        h_flex()
                            .id(SharedString::from(format!("liked-row-{idx}")))
                            .items_center()
                            .gap_3()
                            .px_3()
                            .py_2()
                            .border_b_1()
                            .border_color(hsla(0., 0., 1., 0.05))
                            .cursor_pointer()
                            .hover(|s| s.bg(hsla(0., 0., 1., 0.04)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.play_saved_songs_at(
                                    &list_click,
                                    idx,
                                    "Liked Songs".to_string(),
                                    false,
                                    window,
                                    cx,
                                );
                            }))
                            .child(
                                div()
                                    .w(px(28.))
                                    .text_xs()
                                    .text_right()
                                    .text_color(if is_cur { rgb(BRAND_HOVER) } else { rgb(DIM) })
                                    .child(if is_cur { "▶".to_string() } else { format!("{}", idx + 1) }),
                            )
                            .child(album_sleeve_with_cover(
                                rec.hue,
                                rec.seed,
                                &rec.monogram_text(),
                                cover,
                                40.,
                            ))
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(if is_cur { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                                            .text_color(if is_cur { rgb(BRAND_HOVER) } else { rgb(PEARL) })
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
                            .child(
                                div()
                                    .w(px(180.))
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .truncate()
                                    .child(rec.album),
                            )
                            .child(
                                div()
                                    .w(px(86.))
                                    .text_xs()
                                    .text_right()
                                    .text_color(if source_badge == "On device" { rgb(ACCENT) } else { rgb(DIM) })
                                    .child(source_badge),
                            )
                            .child(
                                div()
                                    .id(SharedString::from(format!("liked-unlike-{idx}")))
                                    .size(px(32.))
                                    .rounded(px(99.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(hsla(0., 0., 1., 0.10)))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.toggle_like_record(rec_unlike.clone(), cx);
                                    }))
                                    .child(Icon::new(Lucide::Heart).with_size(px(15.)).text_color(rgb(BRAND_HOVER))),
                            )
                    }))
                    .into_any_element()
            })
    }

    fn render_listen_mode_switch(&self, discover_active: bool, cx: &mut Context<Self>) -> impl IntoElement {
        h_flex()
            .p_1()
            .gap_1()
            .rounded(px(99.))
            .bg(hsla(0., 0., 1., 0.05))
            .border_1()
            .border_color(GLASS_BORDER)
            .child(
                div()
                    .id("listen-mode-browse")
                    .px_3p5()
                    .py_1()
                    .rounded(px(99.))
                    .bg(if discover_active { rgb(PEARL) } else { transparent_black().into() })
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(if discover_active { rgb(PEARL_INK) } else { rgb(DIM) })
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.listen_discover_mode = true;
                        if this.discover_music.is_none() && !this.discover_music_loading {
                            let mood = this.discover_music_mood.clone();
                            this.load_music_discover(mood, String::new(), None, cx);
                        }
                        cx.notify();
                    }))
                    .child("Browse & Stream"),
            )
            .child(
                div()
                    .id("listen-mode-library")
                    .px_3p5()
                    .py_1()
                    .rounded(px(99.))
                    .bg(if !discover_active { rgb(PEARL) } else { transparent_black().into() })
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(if !discover_active { rgb(PEARL_INK) } else { rgb(DIM) })
                    .cursor_pointer()
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.listen_discover_mode = false;
                        cx.notify();
                    }))
                    .child("Your Library"),
            )
    }

    pub fn play_listen_tracks(
        &mut self,
        tab: ListenTab,
        shuffle_override: Option<bool>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let (items, label) = if tab == ListenTab::Tracks {
            let indices = self.filtered_track_indices(cx);
            let list: Vec<TrackItem> = indices
                .iter()
                .filter_map(|&i| self.catalog.tracks.get(i))
                .map(TrackItem::from_track_row)
                .collect();
            (list, "Tracks".to_string())
        } else {
            let saved_only = self.listen_saved_only;
            let list: Vec<TrackItem> = self
                .catalog
                .tracks
                .iter()
                .filter(|t| !saved_only || t.saved)
                .map(TrackItem::from_track_row)
                .collect();
            (list, "Library".to_string())
        };
        self.play_music_list(items, 0, label, shuffle_override, window, cx);
    }

    fn render_listen_header(
        &self,
        tab: &ListenTab,
        count_text: &str,
        has_tracks: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let saved_only = self.listen_saved_only;
        let waiting = self.music_queue.current().is_some() && !self.music_is_playing();
        let tab_play = tab.clone();
        let tab_shuf = tab.clone();

        h_flex()
            .justify_between()
            .items_center()
            .flex_wrap()
            .gap_3()
            .child(
                h_flex()
                    .items_center()
                    .flex_wrap()
                    .gap_3()
                    .when(has_tracks || waiting, |row| {
                        let primary_btn = if waiting {
                            Button::new("listen-top-play")
                                .primary()
                                .small()
                                .icon(Icon::new(Lucide::Play))
                                .label("Resume")
                                .on_click(cx.listener(|this, _, window, cx| this.toggle_music_play(window, cx)))
                        } else {
                            Button::new("listen-top-play")
                                .primary()
                                .small()
                                .icon(Icon::new(Lucide::Play))
                                .label("Play all")
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.play_listen_tracks(tab_play.clone(), Some(false), window, cx);
                                }))
                        };
                        row.child(primary_btn).when(has_tracks, |r| {
                            r.child(
                                Button::new("listen-top-shuffle")
                                    .small()
                                    .icon(Icon::new(Lucide::Shuffle))
                                    .label("Shuffle")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.play_listen_tracks(tab_shuf.clone(), Some(true), window, cx);
                                    })),
                            )
                        })
                    })
                    .child(div().text_sm().text_color(rgb(DIM)).child(count_text.to_string())),
            )
            .child(
                Checkbox::new("listen-saved-only")
                    .checked(saved_only)
                    .label("Saved here")
                    .on_click(cx.listener(|this, checked: &bool, _, cx| {
                        this.listen_saved_only = *checked;
                        cx.notify();
                    })),
            )
    }

    fn render_album_card(&self, album: &AlbumTile, playing_album_key: Option<&str>, cx: &mut Context<Self>) -> Stateful<Div> {
        let open_key = album.key.clone();
        let play_key = album.key.clone();
        let is_playing_album = playing_album_key == Some(album.key.as_str());
        let group_name = SharedString::from(format!("alb-grp-{}", album.key));
        v_flex()
            .id(SharedString::from(format!("alb-card-{}", album.key)))
            .group(group_name.clone())
            .w(px(164.))
            .gap_2()
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open_detail(DetailView::Album(open_key.clone()), cx);
            }))
            .child(
                div()
                    .relative()
                    .rounded(px(12.))
                    .when(is_playing_album, |d| d.border_2().border_color(rgb(BRAND)))
                    .child(album_sleeve_with_cover(
                        album.hue,
                        album.seed,
                        &album.monogram,
                        self.album_cover(&album.artist, &album.album),
                        164.,
                    ))
                    // Law 1: zero resting corner play overlay; reveals cleanly on card hover only.
                    .child(
                        div()
                            .absolute()
                            .bottom_2()
                            .right_2()
                            .opacity(0.0)
                            .group_hover(group_name, |s| s.opacity(1.0))
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .child(
                                Button::new(SharedString::from(format!("alb-play-{}", album.key)))
                                    .primary()
                                    .small()
                                    .icon(Icon::new(Lucide::Play))
                                    .tooltip("Play")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.play_album_key(&play_key, 0, None, window, cx);
                                    })),
                            ),
                    ),
            )
            .child(
                v_flex()
                    .gap_0p5()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .truncate()
                            .text_color(if is_playing_album { rgb(BRAND) } else { rgb(INK) })
                            .child(album.album.clone()),
                    )
                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(album.artist.clone())),
            )
    }

    fn render_albums_grid(&self, indices: Vec<usize>, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        if indices.is_empty() {
            return column()
                .py_16()
                .text_center()
                .text_color(rgb(DIM))
                .child(if self.listen_saved_only {
                    "No albums saved on this Mac yet."
                } else {
                    "No albums in your library yet."
                })
                .into_any_element();
        }
        let cols = grid_columns(window, 164., 20.);
        let row_count = indices.len().div_ceil(cols);
        uniform_list(
            "listen-albums-grid",
            row_count,
            cx.processor(move |this, range: Range<usize>, _, cx| {
                let playing_key = this.music_queue.current().map(|c| c.album_key.clone());
                range
                    .map(|row_idx| {
                        let start = row_idx * cols;
                        let end = (start + cols).min(indices.len());
                        let cards: Vec<_> = indices[start..end]
                            .iter()
                            .filter_map(|&i| this.catalog.albums.get(i))
                            .map(|album| this.render_album_card(album, playing_key.as_deref(), cx))
                            .collect();
                        column().pb_5().child(h_flex().gap_5().children(cards))
                    })
                    .collect()
            }),
        )
        .size_full()
        .into_any_element()
    }

    fn render_artist_card(&self, artist: &ArtistGroup, cx: &mut Context<Self>) -> Stateful<Div> {
        let k = artist.key.clone();
        let count = plural(artist.album_keys.len(), "album", "albums");
        v_flex()
            .id(SharedString::from(format!("artist-card-{}", artist.key)))
            .w(px(164.))
            .gap_2()
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open_detail(DetailView::Artist(k.clone()), cx);
            }))
            .child(artist_sleeve_stack_with_covers(&self.artist_sleeves_with_covers(artist), 164.))
            .child(
                v_flex()
                    .gap_0p5()
                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(artist.name.clone()))
                    .child(div().text_xs().text_color(rgb(DIM)).child(count)),
            )
    }

    fn render_artists_grid(&self, indices: Vec<usize>, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        if indices.is_empty() {
            return column()
                .py_16()
                .text_center()
                .text_color(rgb(DIM))
                .child(if self.listen_saved_only {
                    "No artists saved on this Mac yet."
                } else {
                    "No artists in your library yet."
                })
                .into_any_element();
        }
        let cols = grid_columns(window, 164., 20.);
        let row_count = indices.len().div_ceil(cols);
        uniform_list(
            "listen-artists-grid",
            row_count,
            cx.processor(move |this, range: Range<usize>, _, cx| {
                range
                    .map(|row_idx| {
                        let start = row_idx * cols;
                        let end = (start + cols).min(indices.len());
                        let cards: Vec<_> = indices[start..end]
                            .iter()
                            .filter_map(|&i| this.catalog.artists.get(i))
                            .map(|artist| this.render_artist_card(artist, cx))
                            .collect();
                        column().pb_5().child(h_flex().gap_5().children(cards))
                    })
                    .collect()
            }),
        )
        .size_full()
        .into_any_element()
    }

    pub fn filtered_track_indices(&self, cx: &Context<Self>) -> Vec<usize> {
        let saved_only = self.listen_saved_only;
        let q = self.track_filter.read(cx).value().trim().to_lowercase();
        let mut indexed: Vec<(usize, usize)> = self
            .catalog
            .tracks
            .iter()
            .enumerate()
            .filter(|(_, t)| !saved_only || t.saved)
            .filter(|(_, t)| {
                q.is_empty()
                    || t.track_name.to_lowercase().contains(&q)
                    || t.artist.to_lowercase().contains(&q)
                    || t.album_title.to_lowercase().contains(&q)
            })
            .map(|(cat_idx, _)| cat_idx)
            .enumerate()
            .collect();

        let (sort_col, asc) = self.track_sort;
        if sort_col == TrackSortCol::Order {
            if !asc {
                indexed.reverse();
            }
            return indexed.into_iter().map(|(_, cat_idx)| cat_idx).collect();
        }

        let tracks = &self.catalog.tracks;
        let durations = &self.track_durations;
        indexed.sort_by(|&(ia, ai), &(ib, bi)| {
            let ord = compare_track_rows(&tracks[ai], &tracks[bi], sort_col, asc, durations);
            if ord == Ordering::Equal { ia.cmp(&ib) } else { ord }
        });
        indexed.into_iter().map(|(_, cat_idx)| cat_idx).collect()
    }

    pub fn play_tracks_view_at(&mut self, entry_key: &str, window: &mut Window, cx: &mut Context<Self>) {
        let indices = self.filtered_track_indices(cx);
        let items: Vec<TrackItem> = indices
            .iter()
            .filter_map(|&i| self.catalog.tracks.get(i))
            .map(TrackItem::from_track_row)
            .collect();
        let start_idx = items.iter().position(|t| t.entry.key == entry_key).unwrap_or(0);
        self.play_music_list(items, start_idx, "Tracks".to_string(), None, window, cx);
    }

    fn render_tracks_table(
        &self,
        row_indices: Vec<usize>,
        has_unfiltered_tracks: bool,
        has_query: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let (sort_col, asc) = self.track_sort;

        let sort_header = |id: &'static str, label: &'static str, col: TrackSortCol, right: bool, cx: &mut Context<Self>| {
            let active = sort_col == col;
            let arrow = if active {
                Some(if asc { "↑" } else { "↓" })
            } else {
                None
            };
            h_flex()
                .id(id)
                .items_center()
                .gap_1()
                .when(right, |d| d.justify_end())
                .cursor_pointer()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(if active { rgb(INK) } else { rgb(DIM) })
                .hover(|s| s.text_color(rgb(INK)))
                .on_click(cx.listener(move |this, _, _, cx| {
                    if this.track_sort.0 == col {
                        this.track_sort.1 = !this.track_sort.1;
                    } else {
                        this.track_sort = (col, true);
                    }
                    cx.notify();
                }))
                .child(label)
                .when_some(arrow, |d, sym| d.child(div().text_color(rgb(BRAND)).child(sym)))
        };

        let empty_msg = if has_query {
            "No tracks match that filter."
        } else if self.listen_saved_only {
            "No tracks saved on this Mac yet."
        } else {
            "No tracks in your library yet."
        };

        let controls = column()
            .gap_3()
            .when(has_unfiltered_tracks, |this| {
                this.child(
                    div().max_w(px(340.)).child(
                        Input::new(&self.track_filter)
                            .prefix(Icon::new(Lucide::Search).text_color(rgb(DIM)))
                            .cleanable(true),
                    ),
                )
            })
            .when(!row_indices.is_empty(), |this| {
                this.child(
                    h_flex()
                        .px_3()
                        .py_2()
                        .gap_3()
                        .border_b_1()
                        .border_color(rgb(LINE))
                        .child(div().w(px(36.)).child(sort_header("sort-order", "#", TrackSortCol::Order, true, cx)))
                        .child(div().flex_1().min_w_0().child(sort_header("sort-title", "Title", TrackSortCol::Title, false, cx)))
                        .child(div().w(px(150.)).child(sort_header("sort-artist", "Artist", TrackSortCol::Artist, false, cx)))
                        .child(div().w(px(150.)).child(sort_header("sort-album", "Album", TrackSortCol::Album, false, cx)))
                        .child(div().w(px(120.)).child(sort_header("sort-quality", "Quality", TrackSortCol::Quality, false, cx)))
                        .child(div().w(px(74.)).child(sort_header("sort-size", "Size", TrackSortCol::Size, true, cx)))
                        .child(div().w(px(58.)).child(sort_header("sort-time", "Time", TrackSortCol::Time, true, cx)))
                        .child(div().w(px(32.)))
                        .child(div().w(px(32.))),
                )
            });

        let list_body: AnyElement = if row_indices.is_empty() {
            column()
                .py_12()
                .text_center()
                .text_color(rgb(DIM))
                .child(empty_msg)
                .into_any_element()
        } else {
            let count = row_indices.len();
            uniform_list(
                "listen-tracks-table",
                count,
                cx.processor(move |this, range: Range<usize>, _, cx| {
                    let current_key = this.music_queue.current().map(|c| c.entry.key.clone());
                    range
                        .filter_map(|idx| {
                            let row = this.catalog.tracks.get(*row_indices.get(idx)?)?;
                            Some(this.render_track_table_row(idx, row, current_key.as_deref(), cx))
                        })
                        .collect()
                }),
            )
            .size_full()
            .into_any_element()
        };

        v_flex()
            .size_full()
            .child(controls)
            .child(div().flex_1().min_h_0().size_full().child(list_body))
    }

    fn render_track_table_row(
        &self,
        idx: usize,
        row: &TrackRow,
        current_key: Option<&str>,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_cur = current_key == Some(row.entry.key.as_str());
        let is_liked = self.is_row_liked(row);
        let row_for_like = row.clone();
        let play_key = row.entry.key.clone();
        let menu_key = row.entry.key.clone();
        let alb_key = row.album_key.clone();
        let w = cx.entity().downgrade();
        let quality_text = track_quality_info(row).map(|(_, q)| q).unwrap_or("");
        let size_text = if row.entry.size > 0 { format_bytes(row.entry.size) } else { String::new() };
        let time_text = self
            .track_durations
            .get(&row.entry.key)
            .copied()
            .filter(|&d| d > 0)
            .map(format_duration)
            .unwrap_or_default();

        column().child(
            h_flex()
                .id(SharedString::from(format!("trk-row-{idx}-{}", row.entry.key)))
                .items_center()
                .px_3()
                .py_2()
                .gap_3()
                .border_b_1()
                .border_color(hsla(0., 0., 1., 0.04))
                .cursor_pointer()
                .hover(|s| s.bg(hsla(0., 0., 1., 0.03)))
                .on_click(cx.listener(move |this, _, window, cx| {
                    // Rule 13: a row plays the list it is in, from that row.
                    this.play_tracks_view_at(&play_key, window, cx);
                }))
                .child(
                    div()
                        .w(px(36.))
                        .text_xs()
                        .text_right()
                        .text_color(if is_cur { rgb(BRAND) } else { rgb(DIM) })
                        .child(if is_cur { "▶".to_string() } else { format!("{}", idx + 1) }),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .text_sm()
                        .font_weight(if is_cur { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                        .text_color(if is_cur { rgb(BRAND) } else { rgb(INK) })
                        .truncate()
                        .child(row.track_name.clone()),
                )
                .child(div().w(px(150.)).text_xs().text_color(rgb(DIM)).truncate().child(row.artist.clone()))
                .child(div().w(px(150.)).text_xs().text_color(rgb(DIM)).truncate().child(row.album_title.clone()))
                .child(div().w(px(120.)).text_xs().text_color(rgb(DIM)).truncate().child(quality_text))
                .child(div().w(px(74.)).text_xs().text_color(rgb(DIM)).text_right().child(size_text))
                .child(div().w(px(58.)).text_xs().text_color(rgb(DIM)).text_right().child(time_text))
                .child(
                    div()
                        .id(SharedString::from(format!("trk-like-{idx}-{}", row.entry.key)))
                        .w(px(32.))
                        .h(px(28.))
                        .rounded(px(99.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .hover(|s| s.bg(hsla(0., 0., 1., 0.09)))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .on_click(cx.listener(move |this, _, _, cx| {
                            cx.stop_propagation();
                            this.toggle_like_row(&row_for_like, cx);
                        }))
                        .child(
                            Icon::new(Lucide::Heart)
                                .with_size(px(14.))
                                .text_color(if is_liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                        ),
                )
                .child(
                    div()
                        .w(px(32.))
                        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                        .child(
                            Button::new(SharedString::from(format!("trk-more-{idx}-{}", row.entry.key)))
                                .ghost()
                                .small()
                                .icon(Icon::new(Lucide::Ellipsis))
                                .tooltip("More")
                                .dropdown_menu(move |menu, _, _| {
                                    let w1 = w.clone();
                                    let w2 = w.clone();
                                    let w3 = w.clone();
                                    let k1 = menu_key.clone();
                                    let k2 = menu_key.clone();
                                    let ak = alb_key.clone();
                                    menu.item(PopupMenuItem::new("Play next").on_click(move |_, window, cx| {
                                        let _ = w1.update(cx, |this, cx| {
                                            this.queue_track_entry(&k1, true, window, cx);
                                        });
                                    }))
                                    .item(PopupMenuItem::new("Play last").on_click(move |_, window, cx| {
                                        let _ = w2.update(cx, |this, cx| {
                                            this.queue_track_entry(&k2, false, window, cx);
                                        });
                                    }))
                                    .item(PopupMenuItem::new("Go to album").on_click(move |_, _, cx| {
                                        let _ = w3.update(cx, |this, cx| {
                                            this.open_detail(DetailView::Album(ak.clone()), cx);
                                        });
                                    }))
                                }),
                        ),
                ),
        )
    }

    pub fn render_album_detail(&self, album_key: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(album) = self.catalog.album_by_key(album_key).cloned() else {
            return column()
                .py_12()
                .gap_3()
                .child(div().text_base().text_color(rgb(DIM)).child("This album is no longer in your library."))
                .child(
                    Button::new("alb-missing-back")
                        .ghost()
                        .label("Back")
                        .on_click(cx.listener(|this, _, _, cx| this.close_detail(cx))),
                )
                .into_any_element();
        };

        let tracks = TrackItem::from_album(&album);
        let key_play = album.key.clone();
        let key_shuf = album.key.clone();
        let key_next = album.key.clone();
        let key_last = album.key.clone();
        let artist_key = fold(&album.artist);
        let current_key = self.music_queue.current().map(|c| c.entry.key.clone());

        let mut facts = vec![plural(album.items.len(), "track", "tracks")];
        if album.discs() > 1 {
            facts.insert(0, plural(album.discs(), "disc", "discs"));
        }
        facts.push(format_bytes(album.total_bytes()));
        facts.push(album.state_label());
        if album.releases > 1 {
            facts.push(plural(album.releases, "release", "releases"));
        }
        if album.all_yt {
            facts.push("YouTube · Lossy".to_string());
        }
        let can_delete_album = self.status.as_ref().is_some_and(|st| {
            st.writable
                && !st.channel.is_empty()
                && album.items.iter().all(|i| i.entry.source == st.channel)
        });
        let del_keys = album.all_keys.clone();

        let more_by: Vec<AlbumTile> = self
            .catalog
            .albums
            .iter()
            .filter(|a| fold(&a.artist) == artist_key && a.key != album.key)
            .take(5)
            .cloned()
            .collect();

        let weak = cx.entity().downgrade();
        let hue_f = (album.hue % 360) as f32 / 360.0;
        let ambient_bg = linear_gradient(
            180.,
            linear_color_stop(hsla(hue_f, 0.50, 0.22, 0.56), 0.0),
            linear_color_stop(Hsla::from(rgb(BG)), 1.0),
        );

        v_flex()
            .w_full()
            .pb_24()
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
                            .child(floating_back_pill("alb-back", cx)),
                    )
                    .child(
                        detail_column()
                            .pt(px(80.))
                            .pb_8()
                            .child(
                                h_flex()
                                    .items_end()
                                    .gap_7()
                                    .child(
                                        div()
                                            .rounded(px(14.))
                                            .shadow_2xl()
                                            .child(album_sleeve_with_cover(
                                                album.hue,
                                                album.seed,
                                                &album.monogram,
                                                self.album_cover(&album.artist, &album.album),
                                                196.,
                                            )),
                                    )
                                    .child(
                                        v_flex()
                                            .flex_1()
                                            .min_w_0()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(hsla(0., 0., 1., 0.68))
                                                    .child("ALBUM"),
                                            )
                                            .child(
                                                div()
                                                    .text_size(px(36.))
                                                    .line_height(px(40.))
                                                    .font_weight(FontWeight::EXTRA_BOLD)
                                                    .text_color(rgb(PEARL))
                                                    .child(album.album.clone()),
                                            )
                                            .when(!album.artist.is_empty(), |this| {
                                                let ak = artist_key.clone();
                                                this.child(
                                                    div()
                                                        .id("alb-artist-link")
                                                        .text_base()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .text_color(rgb(PEARL))
                                                        .cursor_pointer()
                                                        .hover(|s| s.underline())
                                                        .on_click(cx.listener(move |this, _, _, cx| {
                                                            this.open_detail(DetailView::Artist(ak.clone()), cx);
                                                        }))
                                                        .child(album.artist.clone()),
                                                )
                                            })
                                            .child(div().text_sm().text_color(hsla(0., 0., 1., 0.65)).child(facts.join(" · ")))
                                            .child(
                                                h_flex()
                                                    .pt_3()
                                                    .gap_3()
                                                    .flex_wrap()
                                                    .items_center()
                                                    .child(
                                                        hero_primary_btn("alb-play-btn", Some(Lucide::Play), "Play").on_click(
                                                            cx.listener(move |this, _, window, cx| {
                                                                this.play_album_key(&key_play, 0, Some(false), window, cx);
                                                            }),
                                                        ),
                                                    )
                                                    .child(
                                                        hero_secondary_btn("alb-shuffle-btn", Some(Lucide::Shuffle), "Shuffle")
                                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                                this.play_album_key(&key_shuf, 0, Some(true), window, cx);
                                                            })),
                                                    )
                                                    .child(
                                                        Button::new("alb-play-next")
                                                            .ghost()
                                                            .small()
                                                            .label("Play next")
                                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                                this.queue_album_key(&key_next, true, window, cx);
                                                            })),
                                                    )
                                                    .child(
                                                        Button::new("alb-play-last")
                                                            .ghost()
                                                            .small()
                                                            .label("Play last")
                                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                                this.queue_album_key(&key_last, false, window, cx);
                                                            })),
                                                    )
                                                    .when(can_delete_album, |row| {
                                                        let keys = del_keys.clone();
                                                        row.child(
                                                            Button::new("alb-delete")
                                                                .ghost()
                                                                .small()
                                                                .label("Delete")
                                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                                    for k in &keys {
                                                                        this.remove_channel_entry(k.clone(), cx);
                                                                    }
                                                                })),
                                                        )
                                                    }),
                                            )
                                            .child(self.render_album_provenance(&album, cx)),
                                    ),
                            ),
                    ),
            )
            .child(
                detail_column().gap_6().child(
                    v_flex()
                        .border_t_1()
                    .border_color(rgb(LINE))
                    .children(tracks.iter().enumerate().map(|(idx, item)| {
                        let is_cur = current_key.as_deref() == Some(item.entry.key.as_str());
                        let is_liked = self.is_track_liked(item);
                        let item_for_like = item.clone();
                        let ak = album.key.clone();
                        let ek = item.entry.key.clone();
                        let w = weak.clone();
                        let saved_note = if is_saved(&item.entry) { "" } else { "On the network" };
                        let artist_diff = !item.artist.is_empty() && item.artist != album.artist;
                        let mut sub_parts = Vec::new();
                        if artist_diff {
                            sub_parts.push(item.artist.as_str());
                        }
                        if !saved_note.is_empty() {
                            sub_parts.push(saved_note);
                        }
                        let sub_line = sub_parts.join(" · ");
                        h_flex()
                            .id(SharedString::from(format!("alb-trk-{idx}-{}", item.entry.key)))
                            .items_center()
                            .gap_3()
                            .px_3()
                            .py_2p5()
                            .border_b_1()
                            .border_color(hsla(0., 0., 1., 0.05))
                            .cursor_pointer()
                            .hover(|s| s.bg(hsla(0., 0., 1., 0.03)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.play_album_key(&ak, idx, None, window, cx);
                            }))
                            .child(
                                div()
                                    .w(px(36.))
                                    .text_xs()
                                    .text_right()
                                    .text_color(if is_cur { rgb(BRAND) } else { rgb(DIM) })
                                    .child(if is_cur {
                                        "▶".to_string()
                                    } else if !item.track_no.is_empty() {
                                        item.track_no.clone()
                                    } else {
                                        format!("{:02}", idx + 1)
                                    }),
                            )
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .gap_0p5()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(if is_cur { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                                            .text_color(if is_cur { rgb(BRAND) } else { rgb(INK) })
                                            .truncate()
                                            .child(item.title.clone()),
                                    )
                                    .when(!sub_line.is_empty(), |d| d.child(div().text_xs().text_color(rgb(DIM)).child(sub_line))),
                            )
                            .child(div().text_xs().text_color(rgb(DIM)).child(format_bytes(item.entry.size)))
                            .child(
                                div()
                                    .id(SharedString::from(format!("alb-trk-like-{idx}")))
                                    .size(px(28.))
                                    .rounded(px(99.))
                                    .flex()
                                    .items_center()
                                    .justify_center()
                                    .cursor_pointer()
                                    .hover(|s| s.bg(hsla(0., 0., 1., 0.09)))
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.toggle_like_track(&item_for_like, cx);
                                    }))
                                    .child(
                                        Icon::new(Lucide::Heart)
                                            .with_size(px(14.))
                                            .text_color(if is_liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                                    ),
                            )
                            .child(
                                div()
                                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                    .child(
                                        Button::new(SharedString::from(format!("alb-trk-more-{idx}")))
                                            .ghost()
                                            .small()
                                            .icon(Icon::new(Lucide::Ellipsis))
                                            .tooltip("More")
                                            .dropdown_menu(move |menu, _, _| {
                                                let w1 = w.clone();
                                                let w2 = w.clone();
                                                let w3 = w.clone();
                                                let k1 = ek.clone();
                                                let k2 = ek.clone();
                                                let k3 = ek.clone();
                                                menu.item(PopupMenuItem::new("Play next").on_click(move |_, window, cx| {
                                                    let _ = w1.update(cx, |this, cx| {
                                                        this.queue_track_entry(&k1, true, window, cx);
                                                    });
                                                }))
                                                .item(PopupMenuItem::new("Play last").on_click(move |_, window, cx| {
                                                    let _ = w2.update(cx, |this, cx| {
                                                        this.queue_track_entry(&k2, false, window, cx);
                                                    });
                                                }))
                                                .item(PopupMenuItem::new("Download").on_click(move |_, _, cx| {
                                                    let _ = w3.update(cx, |this, cx| {
                                                        this.download_track_entry(&k3, cx);
                                                    });
                                                }))
                                            }),
                                    ),
                            )
                    })),
                )
                .when(!more_by.is_empty(), |this| {
                    this.child(
                        v_flex()
                            .gap_3()
                            .pt_2()
                            .child(div().text_base().font_weight(FontWeight::BOLD).child(format!("More by {}", album.artist)))
                            .child(
                                h_flex()
                                    .id("alb-more-by-rail")
                                    .w_full()
                                    .overflow_x_scroll()
                                    .gap_4()
                                    .pb_2()
                                    .children(more_by.into_iter().map(|other| {
                                        let ok = other.key.clone();
                                        v_flex()
                                            .id(SharedString::from(format!("more-by-{}", other.key)))
                                            .flex_none()
                                            .w(px(144.))
                                            .gap_1p5()
                                            .cursor_pointer()
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                this.open_detail(DetailView::Album(ok.clone()), cx);
                                            }))
                                            .child(album_sleeve_with_cover(
                                                other.hue,
                                                other.seed,
                                                &other.monogram,
                                                self.album_cover(&other.artist, &other.album),
                                                144.,
                                            ))
                                            .child(div().text_sm().font_weight(FontWeight::MEDIUM).truncate().child(other.album))
                                    })),
                            ),
                    )
                }),
            )
            .into_any_element()
    }

    /// Wave 1 Calm Provenance Truth Line (`12px` tabular) under Album primary CTA with
    /// anchored 3-row provenance popover (Law 6).
    fn render_album_provenance(&self, album: &AlbumTile, cx: &mut Context<Self>) -> Div {
        let total = album.items.len();
        let yt_count = album.items.iter().filter(|i| is_yt(&i.entry)).count();
        let total_bytes = album.total_bytes();
        let origin_name = album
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

        let fidelity = if album.all_yt {
            "YouTube · AAC 128".to_string()
        } else if yt_count > 0 {
            format!("{} saved · {} YouTube", album.saved, yt_count)
        } else if album.saved == total && total > 0 {
            "Lossless · On device".to_string()
        } else if album.saved > 0 {
            format!("{} of {} on device", album.saved, total)
        } else {
            format!("Library master · {origin_name}")
        };
        let truth_line = if total_bytes > 0 {
            format!("{fidelity} · {} ▾", format_bytes(total_bytes))
        } else {
            format!("{fidelity} ▾")
        };
        let open = self.provenance_popover_open;

        v_flex()
            .pt_1()
            .gap_2()
            .child(
                h_flex()
                    .id("alb-provenance-trigger")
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
                        .border_color(optical_hairline_color())
                        .shadow_lg()
                        .child(row("Origin", origin_name))
                        .child(row(
                            "Availability",
                            format!(
                                "{} of {} saved · {}",
                                album.saved,
                                total,
                                format_bytes(total_bytes)
                            ),
                        ))
                        .child(row(
                            "Fidelity",
                            if album.all_yt {
                                "YouTube · AAC 128 kbps".to_string()
                            } else if yt_count > 0 {
                                format!("{} library · {} YouTube", total.saturating_sub(yt_count), yt_count)
                            } else if album.releases > 1 {
                                format!("Library master · {}", plural(album.releases, "release", "releases"))
                            } else {
                                "Library master".to_string()
                            },
                        )),
                )
            })
    }

    pub fn render_artist_detail(&self, artist_key: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let Some(artist) = self.catalog.artist_by_key(artist_key).cloned() else {
            return column()
                .py_12()
                .gap_3()
                .child(div().text_base().text_color(rgb(DIM)).child("This artist is no longer in your library."))
                .child(
                    Button::new("art-missing-back")
                        .ghost()
                        .label("Back")
                        .on_click(cx.listener(|this, _, _, cx| this.close_detail(cx))),
                )
                .into_any_element();
        };

        let albums: Vec<AlbumTile> = artist
            .album_keys
            .iter()
            .filter_map(|k| self.catalog.album_by_key(k).cloned())
            .collect();
        let all_tracks: Vec<TrackItem> = albums.iter().flat_map(TrackItem::from_album).collect();
        let key_play = artist.key.clone();
        let key_shuf = artist.key.clone();
        let key_next = artist.key.clone();
        let key_last = artist.key.clone();
        let show_all = self.artist_show_all.contains(artist_key);
        let shown_count = if show_all { all_tracks.len() } else { all_tracks.len().min(8) };
        let current_key = self.music_queue.current().map(|c| c.entry.key.clone());
        let facts = format!(
            "{} · {}",
            plural(albums.len(), "album", "albums"),
            plural(artist.track_count, "track", "tracks")
        );
        let key_toggle = artist.key.clone();

        detail_column()
            .pt_6()
            .pb_24()
            .gap_6()
            .child(h_flex().child(floating_back_pill("art-back", cx)))
            .child(
                h_flex()
                    .items_center()
                    .gap_6()
                    .child(artist_sleeve_stack_with_covers(&self.artist_sleeves_with_covers(&artist), 148.))
                    .child(
                        v_flex()
                            .flex_1()
                            .gap_2()
                            .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("ARTIST"))
                            .child(div().text_size(px(34.)).font_weight(FontWeight::EXTRA_BOLD).text_color(rgb(PEARL)).child(artist.name.clone()))
                            .child(div().text_sm().text_color(rgb(DIM)).child(facts))
                            .child(
                                h_flex()
                                    .pt_2()
                                    .gap_3()
                                    .flex_wrap()
                                    .items_center()
                                    .child(
                                        hero_primary_btn("art-play", Some(Lucide::Play), "Play").on_click(
                                            cx.listener(move |this, _, window, cx| {
                                                this.play_artist_key(&key_play, 0, Some(false), window, cx);
                                            }),
                                        ),
                                    )
                                    .child(
                                        Button::new("art-shuffle")
                                            .icon(Icon::new(Lucide::Shuffle))
                                            .label("Shuffle")
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.play_artist_key(&key_shuf, 0, Some(true), window, cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("art-next")
                                            .ghost()
                                            .label("Play next")
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.queue_artist_key(&key_next, true, window, cx);
                                            })),
                                    )
                                    .child(
                                        Button::new("art-last")
                                            .ghost()
                                            .label("Play last")
                                            .on_click(cx.listener(move |this, _, window, cx| {
                                                this.queue_artist_key(&key_last, false, window, cx);
                                            })),
                                    ),
                            ),
                    ),
            )
            .child(
                v_flex()
                    .gap_3()
                    .child(div().text_base().font_weight(FontWeight::BOLD).child("Albums"))
                    .child(
                        h_flex()
                            .gap_4()
                            .flex_wrap()
                            .children(albums.into_iter().map(|alb| {
                                let ak = alb.key.clone();
                                v_flex()
                                    .id(SharedString::from(format!("art-alb-{}", alb.key)))
                                    .w(px(148.))
                                    .gap_1p5()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_detail(DetailView::Album(ak.clone()), cx);
                                    }))
                                    .child(album_sleeve_with_cover(
                                        alb.hue,
                                        alb.seed,
                                        &alb.monogram,
                                        self.album_cover(&alb.artist, &alb.album),
                                        148.,
                                    ))
                                    .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(alb.album))
                                    .child(div().text_xs().text_color(rgb(DIM)).child(plural(alb.items.len(), "track", "tracks")))
                            })),
                    ),
            )
            .child(
                v_flex()
                    .gap_2()
                    .child(div().text_base().font_weight(FontWeight::BOLD).child("Tracks"))
                    .child(
                        v_flex()
                            .border_t_1()
                            .border_color(rgb(LINE))
                            .children(all_tracks.iter().enumerate().take(shown_count).map(|(idx, item)| {
                                let is_cur = current_key.as_deref() == Some(item.entry.key.as_str());
                                let is_liked = self.is_track_liked(item);
                                let item_for_like = item.clone();
                                let ak = artist.key.clone();
                                h_flex()
                                    .id(SharedString::from(format!("art-trk-{idx}-{}", item.entry.key)))
                                    .items_center()
                                    .gap_3()
                                    .px_3()
                                    .py_2()
                                    .border_b_1()
                                    .border_color(hsla(0., 0., 1., 0.05))
                                    .cursor_pointer()
                                    .hover(|s| s.bg(hsla(0., 0., 1., 0.03)))
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.play_artist_key(&ak, idx, None, window, cx);
                                    }))
                                    .child(
                                        div()
                                            .w(px(32.))
                                            .text_xs()
                                            .text_right()
                                            .text_color(if is_cur { rgb(BRAND) } else { rgb(DIM) })
                                            .child(if is_cur { "▶".to_string() } else { format!("{}", idx + 1) }),
                                    )
                                    .child(
                                        div()
                                            .flex_1()
                                            .min_w_0()
                                            .text_sm()
                                            .text_color(if is_cur { rgb(BRAND) } else { rgb(INK) })
                                            .truncate()
                                            .child(item.title.clone()),
                                    )
                                    .child(div().w(px(200.)).text_xs().text_color(rgb(DIM)).truncate().child(item.album.clone()))
                                    .child(div().text_xs().text_color(rgb(DIM)).child(format_bytes(item.entry.size)))
                                    .child(
                                        div()
                                            .id(SharedString::from(format!("art-trk-like-{idx}")))
                                            .size(px(28.))
                                            .rounded(px(99.))
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .cursor_pointer()
                                            .hover(|s| s.bg(hsla(0., 0., 1., 0.09)))
                                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                cx.stop_propagation();
                                                this.toggle_like_track(&item_for_like, cx);
                                            }))
                                            .child(
                                                Icon::new(Lucide::Heart)
                                                    .with_size(px(14.))
                                                    .text_color(if is_liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                                            ),
                                    )
                            })),
                    )
                    .when(!show_all && all_tracks.len() > 8, |this| {
                        let total = all_tracks.len();
                        this.child(
                            h_flex().pt_1().child(
                                Button::new("art-show-all-tracks")
                                    .ghost()
                                    .small()
                                    .label(format!("Show all {total}"))
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.artist_show_all.insert(key_toggle.clone());
                                        cx.notify();
                                    })),
                            ),
                        )
                    }),
            )
            .into_any_element()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use peartube::worker::Entry;

    use super::{TrackRow, TrackSortCol, sort_track_rows};

    fn mk_row(key: &str, name: &str, size: u64, is_yt: bool) -> TrackRow {
        TrackRow {
            entry: Entry {
                key: key.to_string(),
                size,
                ..Entry::default()
            },
            album_key: "alb:1".to_string(),
            album_title: "Album".to_string(),
            artist: "Artist".to_string(),
            track_no: "01".to_string(),
            track_name: name.to_string(),
            hue: 100,
            seed: 1,
            monogram: "AL".to_string(),
            is_yt,
            saved: true,
        }
    }

    #[test]
    fn unknown_quality_size_and_time_sort_last_in_both_directions() {
        let a = mk_row("a", "Alpha", 5_000, true);
        let b = mk_row("b", "Beta", 0, false);
        let c = mk_row("c", "Gamma", 2_000, false);
        let all = vec![&a, &b, &c];
        let mut durs = HashMap::new();
        durs.insert("a".to_string(), 240);
        durs.insert("c".to_string(), 120);

        // Size: b (0 = unknown) is always last
        let sz_asc = sort_track_rows(&all, "", TrackSortCol::Size, true, &durs);
        assert_eq!(sz_asc.iter().map(|r| r.entry.key.as_str()).collect::<Vec<_>>(), vec!["a", "c", "b"]);
        let sz_desc = sort_track_rows(&all, "", TrackSortCol::Size, false, &durs);
        assert_eq!(sz_desc.iter().map(|r| r.entry.key.as_str()).collect::<Vec<_>>(), vec!["c", "a", "b"]);

        // Time: b (missing) is always last
        let tm_asc = sort_track_rows(&all, "", TrackSortCol::Time, true, &durs);
        assert_eq!(tm_asc.iter().map(|r| r.entry.key.as_str()).collect::<Vec<_>>(), vec!["a", "c", "b"]);
        let tm_desc = sort_track_rows(&all, "", TrackSortCol::Time, false, &durs);
        assert_eq!(tm_desc.iter().map(|r| r.entry.key.as_str()).collect::<Vec<_>>(), vec!["c", "a", "b"]);

        // Quality: known (a) comes before unknowns (b, c) in both directions
        let q_asc = sort_track_rows(&all, "", TrackSortCol::Quality, true, &durs);
        assert_eq!(q_asc[0].entry.key, "a");
        let q_desc = sort_track_rows(&all, "", TrackSortCol::Quality, false, &durs);
        assert_eq!(q_desc[0].entry.key, "a");
    }
}
