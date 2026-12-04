//! Discover v2 (followed creators feed, topic browsing, Soulseek shelves, and
//! local network channels), unified Search (library + sources + other relays),
//! and Soulseek shelf browser.

#![forbid(unsafe_code)]

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::Input;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::api::{
    ALL_SOURCES, AcquireJob, CreatorSuggestion, DISCOVER_SOURCES, DISCOVER_TOPICS, DiscoverCreator,
    DiscoverFeedError, DiscoverFollowRequest, DiscoverItem, MUSIC_DISCOVER_MOODS, RumbleCandidate,
    SoulseekAlbumGroup, SoundcloudCandidate, SuggestedAlbum, SuggestedArtist, SuggestedSong,
    YoutubeCandidate, detect_direct_video_url, discover_source_label, format_duration,
    group_soulseek_candidates, is_web_url, unwrap_peartube_add,
};
use crate::app::{DesktopSearchTab, DetailView, DiscoverItemStatus, DiscoverTab, PearTube};
use crate::catalog::{AlbumTile, TrackRow, VideoTile, monogram, plural, sleeve_hash};
use crate::external_api::{ExternalCandidate, ExternalSearchResult};
use crate::external_ui::{
    PearTubeSourceItem, collect_peartube_source_rows, format_candidate_detail_line,
    format_counts_summary, format_search_warnings, is_p2p_magnet_candidate,
    render_candidate_badges,
};
use crate::list::{column, format_bytes};
use crate::music::TrackItem;
use crate::sleeves::{
    album_sleeve, album_sleeve_with_cover, hero_primary_btn, hero_secondary_btn, video_art,
    video_art_with_poster,
};
use crate::theme::{
    ACCENT, BG, BRAND, BRAND_HOVER, BRAND_ON, CARD, CARD_ELEVATED, DANGER, DIM, GLASS_BG,
    GLASS_BORDER, INK, LINE, PEARL, PEARL_INK, WARN,
};

const CINEMA_TOPICS: &[&str] = &["Documentary", "Cinema", "Science", "History", "Tech"];

fn looks_like_peartube_link_or_key(s: &str) -> bool {
    let trimmed = s.trim();
    if unwrap_peartube_add(trimmed).is_some() {
        return false;
    }
    let is_key = trimmed.len() == 64 && trimmed.bytes().all(|b| b.is_ascii_hexdigit());
    trimmed.to_ascii_lowercase().starts_with("peartube:") || is_key
}

fn looks_like_web_link(s: &str) -> Option<String> {
    let trimmed = s.trim();
    if let Some(target) = unwrap_peartube_add(trimmed) {
        return Some(target);
    }
    if is_web_url(trimmed) && !trimmed.contains(char::is_whitespace) {
        return Some(trimmed.to_string());
    }
    None
}

impl PearTube {
    pub fn render_discover(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let tab = self.discover_tab;
        let has_shelves = !self.visited_shelves.is_empty();

        match tab {
            DiscoverTab::Music => column()
                .py_6()
                .gap_7()
                .child(self.render_discover_header(cx))
                .child(self.render_discover_music_room(cx))
                .into_any_element(),
            DiscoverTab::Videos => column()
                .py_6()
                .gap_7()
                .child(self.render_discover_header(cx))
                .child(self.render_discover_follow_bar(cx))
                .child(self.render_discover_topics(DISCOVER_TOPICS, cx))
                .child(self.render_discover_filters(cx))
                .child(self.render_discover_items_section(true, cx))
                .child(self.render_network_channels_section(cx))
                .into_any_element(),
            DiscoverTab::Cinema => column()
                .py_6()
                .gap_7()
                .child(self.render_discover_header(cx))
                .child(self.render_cinema_catalog(cx))
                .child(self.render_network_channels_section(cx))
                .child(self.render_discover_topics(CINEMA_TOPICS, cx))
                .when(self.discover_active_topic.is_some(), |col| {
                    col.child(self.render_discover_items_section(true, cx))
                })
                .into_any_element(),
            DiscoverTab::All => column()
                .py_6()
                .gap_7()
                .child(self.render_discover_header(cx))
                .child(self.render_discover_follow_bar(cx))
                .child(self.render_discover_topics(DISCOVER_TOPICS, cx))
                .child(self.render_discover_music_preview_strip(cx))
                .child(self.render_discover_filters(cx))
                .child(self.render_discover_items_section(false, cx))
                .child(self.render_network_channels_section(cx))
                .when(has_shelves, |col| col.child(self.render_visited_shelves_section(cx)))
                .into_any_element(),
        }
    }

    fn render_discover_header(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let active = self.discover_tab;
        let tabs: &[(DiscoverTab, &'static str, Lucide)] = &[
            (DiscoverTab::All, "Everything", Lucide::Compass),
            (DiscoverTab::Cinema, "Movies & Shows", Lucide::Film),
            (DiscoverTab::Videos, "Videos", Lucide::Video),
            (DiscoverTab::Music, "Music", Lucide::Music),
        ];

        let subtitle = match active {
            DiscoverTab::All => "Explore creators, live music previews, and PearTube channels across the swarm.",
            DiscoverTab::Cinema => "Browse movies & series and play instantly via PearTube or configured streaming providers.",
            DiscoverTab::Videos => "Follow creators on YouTube, SoundCloud, and Rumble and save videos in one click.",
            DiscoverTab::Music => "Preview 30-second tracks, explore artists by mood, and fetch lossless copies in Search.",
        };

        v_flex()
            .gap_4()
            .child(
                h_flex()
                    .justify_between()
                    .items_start()
                    .flex_wrap()
                    .gap_3()
                    .child(
                        v_flex()
                            .gap_1()
                            .child(div().text_2xl().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Discover"))
                            .child(div().text_sm().text_color(rgb(DIM)).child(subtitle)),
                    )
                    .child(
                        Button::new("disc-search-relays")
                            .primary()
                            .small()
                            .icon(Icon::new(Lucide::Search))
                            .label("Search sources & relays")
                            .on_click(cx.listener(|this, _, window, cx| this.focus_search(window, cx))),
                    ),
            )
            // LUMEN segmented pill switcher
            .child(
                h_flex()
                    .items_center()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_1()
                            .p_1()
                            .rounded(px(99.))
                            .bg(hsla(0., 0., 1., 0.05))
                            .border_1()
                            .border_color(GLASS_BORDER)
                            .children(tabs.iter().map(|&(tab, label, icon)| {
                                let is_on = active == tab;
                                h_flex()
                                    .id(SharedString::from(format!("disc-tab-{label}")))
                                    .items_center()
                                    .gap_1p5()
                                    .px_3p5()
                                    .py_1p5()
                                    .rounded(px(99.))
                                    .bg(if is_on {
                                        hsla(256. / 360., 0.85, 0.72, 0.20)
                                    } else {
                                        transparent_black()
                                    })
                                    .border_1()
                                    .border_color(if is_on {
                                        hsla(256. / 360., 0.85, 0.74, 0.36)
                                    } else {
                                        transparent_black()
                                    })
                                    .text_xs()
                                    .font_weight(if is_on { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                                    .text_color(if is_on { rgb(PEARL) } else { rgb(DIM) })
                                    .cursor_pointer()
                                    .hover(|s| if is_on { s } else { s.text_color(rgb(INK)).bg(hsla(0., 0., 1., 0.04)) })
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.set_discover_tab(tab, cx);
                                    }))
                                    .child(Icon::new(icon).with_size(px(14.)).text_color(if is_on { rgb(BRAND_HOVER) } else { rgb(DIM) }))
                                    .child(label)
                            })),
                    ),
            )
    }

    pub(crate) fn render_discover_follow_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let busy = self.discover_follow_busy;
        let err = self.discover_error.clone();
        let suggest_busy = self.discover_suggest_busy;
        let suggestions = self.discover_suggestions.clone();
        let show_dropdown = suggest_busy || !suggestions.is_empty();
        let input_raw = self.discover_follow_input.read(cx).value().trim().to_string();
        let direct_video = detect_direct_video_url(&input_raw).map(|src| (src, input_raw.clone()));
        let direct_video_banner = direct_video.clone();

        v_flex()
            .gap_2p5()
            .p_4()
            .rounded(px(16.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(GLASS_BORDER)
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(PEARL))
                            .child("Find & follow a creator, or paste a video link"),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child("YouTube · Rumble · Odysee · PeerTube · SoundCloud · PearTube"),
                    ),
            )
            .child(
                h_flex()
                    .gap_2()
                    .items_center()
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .child(
                                Input::new(&self.discover_follow_input)
                                    .prefix(Icon::new(Lucide::UserPlus).text_color(rgb(DIM)))
                                    .cleanable(true),
                            ),
                    )
                    .when_some(direct_video, |row, (src, url)| {
                        row.child(
                            Button::new("disc-follow-watch-video")
                                .primary()
                                .icon(Icon::new(Lucide::Play))
                                .label("Watch video")
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.clear_creator_suggestions(cx);
                                    this.discover_follow_input
                                        .update(cx, |inp, cx| inp.set_value("", window, cx));
                                    this.open_external_video(
                                        url.clone(),
                                        Some(src.to_string()),
                                        false,
                                        window,
                                        cx,
                                    );
                                })),
                        )
                    })
                    .child({
                        let has_video = direct_video_banner.is_some();
                        let btn = Button::new("disc-follow-submit")
                            .disabled(busy)
                            .icon(Icon::new(Lucide::Plus))
                            .label(if busy { "Following…" } else { "Follow" });
                        let btn = if has_video { btn.ghost() } else { btn.primary() };
                        btn.on_click(cx.listener(|this, _, window, cx| {
                            this.submit_discover_follow_input(window, cx);
                        }))
                    }),
            )
            .when_some(direct_video_banner, |col, (src, _)| {
                col.child(
                    div()
                        .text_xs()
                        .text_color(rgb(BRAND_HOVER))
                        .child(format!(
                            "{} video link detected — click Watch video to open player & chapters.",
                            discover_source_label(src)
                        )),
                )
            })
            // Elevated glass typeahead suggestion dropdown
            .when(show_dropdown, |this| {
                this.child(self.render_creator_suggestions_dropdown(suggestions, suggest_busy, cx))
            })
            .when_some(err, |this, msg| {
                this.child(
                    div()
                        .text_xs()
                        .text_color(rgb(DANGER))
                        .child(msg),
                )
            })
    }

    fn render_creator_suggestions_dropdown(
        &self,
        suggestions: Vec<CreatorSuggestion>,
        busy: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        v_flex()
            .mt_1()
            .rounded(px(14.))
            .bg(GLASS_BG)
            .border_1()
            .border_color(GLASS_BORDER)
            .shadow_lg()
            .overflow_hidden()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .px_3p5()
                    .py_2()
                    .border_b_1()
                    .border_color(hsla(0., 0., 1., 0.06))
                    .child(
                        div()
                            .text_xs()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(DIM))
                            .child(if busy && suggestions.is_empty() {
                                "Searching YouTube & PearTube channels…"
                            } else if busy {
                                "Updating suggestions…"
                            } else {
                                "Suggestions"
                            }),
                    )
                    .child(
                        div()
                            .id("disc-suggest-dismiss")
                            .px_1p5()
                            .py_0p5()
                            .rounded(px(6.))
                            .text_xs()
                            .text_color(rgb(DIM))
                            .cursor_pointer()
                            .hover(|s| s.text_color(rgb(INK)))
                            .on_click(cx.listener(|this, _, _, cx| this.clear_creator_suggestions(cx)))
                            .child("Dismiss"),
                    ),
            )
            .children(suggestions.into_iter().enumerate().map(|(idx, sug)| {
                let is_pt = sug.source == "peartube";
                let already_followed = !is_pt
                    && self.is_discover_creator_followed(&sug.source, &sug.url, &sug.name);
                let badge_label = if is_pt { "PearTube" } else { "YouTube" };
                let sug_click = sug.clone();
                let open_src = sug.source.clone();
                let open_url = sug.url.clone();
                let open_name = sug.name.clone();
                let can_open_channel = !is_pt && !open_url.trim().is_empty();
                let avatar_el: AnyElement = match self.discover_thumbs.get(&sug.avatar_url).cloned() {
                    Some(image) => div()
                        .flex_none()
                        .size(px(36.))
                        .rounded(px(99.))
                        .overflow_hidden()
                        .border_1()
                        .border_color(GLASS_BORDER)
                        .child(img(image).size_full().rounded_full().object_fit(ObjectFit::Cover))
                        .into_any_element(),
                    None => {
                        let h = (sleeve_hash(&sug.name) % 360) as f32 / 360.0;
                        div()
                            .flex_none()
                            .size(px(36.))
                            .rounded(px(99.))
                            .bg(hsla(h, 0.55, 0.32, 1.0))
                            .border_1()
                            .border_color(GLASS_BORDER)
                            .flex()
                            .items_center()
                            .justify_center()
                            .text_xs()
                            .font_weight(FontWeight::BOLD)
                            .text_color(rgb(PEARL))
                            .child(monogram(&sug.name))
                            .into_any_element()
                    }
                };
                h_flex()
                    .id(SharedString::from(format!("disc-sug-row-{idx}")))
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .px_3p5()
                    .py_2p5()
                    .border_b_1()
                    .border_color(hsla(0., 0., 1., 0.05))
                    .hover(|s| s.bg(hsla(0., 0., 1., 0.04)))
                    .child(
                        h_flex()
                            .id(SharedString::from(format!("disc-sug-open-{idx}")))
                            .flex_1()
                            .min_w_0()
                            .items_center()
                            .gap_3()
                            .when(can_open_channel, |el| {
                                el.cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                                    this.clear_creator_suggestions(cx);
                                    this.open_creator_channel(
                                        open_src.clone(),
                                        open_url.clone(),
                                        open_name.clone(),
                                        None,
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
                                        h_flex()
                                            .items_center()
                                            .gap_2()
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(rgb(PEARL))
                                                    .truncate()
                                                    .child(sug.name.clone()),
                                            )
                                            .child(
                                                div()
                                                    .flex_none()
                                                    .px_2()
                                                    .py_0p5()
                                                    .rounded(px(99.))
                                                    .bg(if is_pt {
                                                        hsla(150. / 360., 0.60, 0.45, 0.16)
                                                    } else {
                                                        hsla(256. / 360., 0.80, 0.70, 0.14)
                                                    })
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(if is_pt { rgb(ACCENT) } else { rgb(BRAND_HOVER) })
                                                    .child(badge_label),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(DIM))
                                            .truncate()
                                            .child(sug.subtitle.clone()),
                                    ),
                            ),
                    )
                    .child(
                        Button::new(SharedString::from(format!("disc-sug-follow-{idx}")))
                            .small()
                            .primary()
                            .disabled(already_followed || self.discover_follow_busy)
                            .icon(Icon::new(if already_followed { Lucide::Check } else { Lucide::Plus }))
                            .label(if already_followed { "Following" } else { "Follow" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.follow_creator_suggestion(sug_click.clone(), cx);
                            })),
                    )
            }))
    }

    fn render_discover_topics(&self, topics: &[&'static str], cx: &mut Context<Self>) -> impl IntoElement {
        let active = self.discover_active_topic.as_deref();
        v_flex()
            .gap_2p5()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(DIM))
                            .child("Explore topics"),
                    )
                    .when(active.is_some(), |row| {
                        row.child(
                            Button::new("disc-clear-topic")
                                .ghost()
                                .small()
                                .icon(Icon::new(Lucide::X))
                                .label("Back to feed")
                                .on_click(cx.listener(|this, _, _, cx| this.clear_discover_browse(cx))),
                        )
                    }),
            )
            .child(
                h_flex()
                    .gap_2()
                    .flex_wrap()
                    .children(topics.iter().enumerate().map(|(idx, &topic)| {
                        let is_active = active.is_some_and(|a| a.eq_ignore_ascii_case(topic));
                        let topic_owned = topic.to_string();
                        div()
                            .id(SharedString::from(format!("disc-topic-{idx}-{topic}")))
                            .px_3p5()
                            .py_1p5()
                            .rounded(px(99.))
                            .bg(if is_active { rgb(BRAND) } else { rgb(CARD) })
                            .border_1()
                            .border_color(if is_active { Hsla::from(rgb(BRAND)) } else { GLASS_BORDER })
                            .text_xs()
                            .font_weight(if is_active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                            .text_color(if is_active { rgb(BRAND_ON) } else { rgb(INK) })
                            .cursor_pointer()
                            .hover(|s| if is_active { s } else { s.bg(rgb(CARD_ELEVATED)) })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                if is_active {
                                    this.clear_discover_browse(cx);
                                } else {
                                    this.browse_discover_topic(topic_owned.clone(), cx);
                                }
                            }))
                            .child(topic)
                    })),
            )
    }

    // ---- DiscoverTab::All compact Suggested Artists preview ----

    fn render_discover_music_preview_strip(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let artists: Vec<SuggestedArtist> = self
            .discover_music
            .as_ref()
            .map(|m| m.artists.iter().take(6).cloned().collect())
            .unwrap_or_default();
        let loading = self.discover_music_loading && artists.is_empty();

        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .child(Icon::new(Lucide::Headphones).with_size(px(16.)).text_color(rgb(BRAND_HOVER)))
                            .child(div().text_lg().font_weight(FontWeight::BOLD).text_color(rgb(PEARL)).child("Suggested Artists")),
                    )
                    .child(
                        Button::new("disc-all-explore-music")
                            .ghost()
                            .small()
                            .label("Explore Music →")
                            .on_click(cx.listener(|this, _, _, cx| {
                                this.set_discover_tab(DiscoverTab::Music, cx);
                            })),
                    ),
            )
            .when(loading, |col| {
                col.child(
                    div()
                        .p_4()
                        .rounded(px(14.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(GLASS_BORDER)
                        .text_sm()
                        .text_color(rgb(DIM))
                        .child("Loading suggested artists…"),
                )
            })
            .when(!artists.is_empty(), |col| {
                col.child(
                    h_flex()
                        .gap_4()
                        .flex_wrap()
                        .children(artists.into_iter().enumerate().map(|(idx, artist)| {
                            self.render_suggested_artist_card(idx, artist, "all-art", cx)
                        })),
                )
            })
    }

    // ---- Spotify-Grade Listen & Artist Discovery Room (Instant Full-Song Streaming) ----

    pub(crate) fn render_discover_music_room(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let has_library_artists = !self.library_seed_artists().is_empty();
        let active_mood = self.discover_music_mood.as_str();
        let active_query = self.discover_music_query.as_str();
        let artist_focus = self.discover_music_artist_focus.clone();
        let loading = self.discover_music_loading;
        let data = self.discover_music.as_ref();

        let artists: Vec<SuggestedArtist> = data.map(|d| d.artists.clone()).unwrap_or_default();
        let songs: Vec<SuggestedSong> = data.map(|d| d.songs.clone()).unwrap_or_default();
        let albums: Vec<SuggestedAlbum> = data.map(|d| d.albums.clone()).unwrap_or_default();
        let err_msg = data.and_then(|d| d.error.clone());

        let quick_picks: Vec<SuggestedSong> = if artist_focus.is_none() {
            songs.iter().take(6).cloned().collect()
        } else {
            Vec::new()
        };

        let first_song = songs.first().cloned();
        let focus_art_url = artist_focus.as_ref().and_then(|name| {
            artists
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case(name))
                .map(|a| a.art_url.clone())
                .or_else(|| songs.first().map(|s| s.art_url.clone()))
        });
        let focus_genre = artist_focus.as_ref().and_then(|name| {
            artists
                .iter()
                .find(|a| a.name.eq_ignore_ascii_case(name))
                .map(|a| a.genre.clone())
                .filter(|g| !g.is_empty())
        });

        v_flex()
            .w_full()
            .pb_24()
            .gap_7()
            // Top Spotify-style Search & Mood Chips Bar
            .child(
                v_flex()
                    .gap_3()
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2p5()
                            .max_w(px(560.))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(
                                        Input::new(&self.discover_music_input)
                                            .prefix(Icon::new(Lucide::Search).text_color(rgb(DIM)))
                                            .cleanable(true),
                                    ),
                            )
                            .child(
                                Button::new("disc-music-search-go")
                                    .primary()
                                    .label("Explore")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.search_music_discover_input(cx);
                                    })),
                            ),
                    )
                    .child(
                        h_flex()
                            .id("listen-mood-rail")
                            .w_full()
                            .overflow_x_scroll()
                            .gap_2()
                            .pb_1()
                            .when(has_library_artists, |row| {
                                let is_on = active_query.is_empty() && active_mood == "library";
                                row.child(self.render_music_mood_pill("disc-mood-library", "For You", "library", is_on, cx))
                            })
                            .children(MUSIC_DISCOVER_MOODS.iter().map(|&(id, label)| {
                                let is_on = active_query.is_empty() && active_mood == id;
                                self.render_music_mood_pill(
                                    SharedString::from(format!("disc-mood-{id}")),
                                    label,
                                    id,
                                    is_on,
                                    cx,
                                )
                            })),
                    ),
            )
            // Spotify-Style Full Artist Hero Page when exploring an artist!
            .when_some(artist_focus.clone(), |col, artist_name| {
                let seed = sleeve_hash(&artist_name);
                let hue = (seed % 360) as f32 / 360.0;
                let hero_bg = linear_gradient(
                    165.,
                    linear_color_stop(hsla(hue, 0.56, 0.24, 0.92), 0.0),
                    linear_color_stop(hsla(228. / 360., 0.24, 0.08, 0.96), 1.0),
                );
                let portrait: AnyElement = match focus_art_url
                    .as_deref()
                    .and_then(|u| self.discover_thumbs.get(u).cloned())
                {
                    Some(image) => div()
                        .flex_none()
                        .size(px(136.))
                        .rounded(px(999.))
                        .overflow_hidden()
                        .border_2()
                        .border_color(hsla(0., 0., 1., 0.16))
                        .shadow_2xl()
                        .child(img(image).size_full().rounded_full().object_fit(ObjectFit::Cover))
                        .into_any_element(),
                    None => div()
                        .flex_none()
                        .size(px(136.))
                        .rounded(px(999.))
                        .overflow_hidden()
                        .shadow_2xl()
                        .child(album_sleeve(seed % 360, seed, &monogram(&artist_name), 136.))
                        .into_any_element(),
                };
                let play_song = first_song.clone();
                let search_artist = artist_name.clone();
                let back_mood = self.discover_music_mood.clone();
                let stats_line = format!(
                    "{}{}{}",
                    focus_genre.clone().unwrap_or_else(|| "Artist".to_string()),
                    if !songs.is_empty() {
                        format!(" · {} popular tracks", songs.len())
                    } else {
                        String::new()
                    },
                    if !albums.is_empty() {
                        format!(" · {} releases", albums.len())
                    } else {
                        String::new()
                    }
                );

                col.child(
                    v_flex()
                        .w_full()
                        .p_7()
                        .gap_5()
                        .rounded(px(22.))
                        .bg(hero_bg)
                        .border_1()
                        .border_color(hsla(0., 0., 1., 0.10))
                        .shadow_xl()
                        .child(
                            h_flex()
                                .justify_between()
                                .items_center()
                                .child(
                                    h_flex()
                                        .id("spotify-artist-back")
                                        .items_center()
                                        .gap_1p5()
                                        .px_3()
                                        .py_1p5()
                                        .rounded(px(99.))
                                        .bg(hsla(0., 0., 0., 0.34))
                                        .border_1()
                                        .border_color(hsla(0., 0., 1., 0.14))
                                        .text_xs()
                                        .font_weight(FontWeight::MEDIUM)
                                        .text_color(rgb(PEARL))
                                        .cursor_pointer()
                                        .hover(|s| s.bg(hsla(0., 0., 0., 0.52)))
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.select_music_mood(&back_mood, window, cx);
                                        }))
                                        .child(Icon::new(Lucide::ChevronLeft).with_size(px(14.)).text_color(rgb(PEARL)))
                                        .child("All Music"),
                                ),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .gap_6()
                                .child(portrait)
                                .child(
                                    v_flex()
                                        .flex_1()
                                        .min_w_0()
                                        .gap_2()
                                        .child(
                                            h_flex()
                                                .items_center()
                                                .gap_1p5()
                                                .child(div().size(px(7.)).rounded(px(99.)).bg(rgb(BRAND_HOVER)))
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .font_weight(FontWeight::BOLD)
                                                        .text_color(hsla(0., 0., 1., 0.72))
                                                        .child("ARTIST"),
                                                ),
                                        )
                                        .child(
                                            div()
                                                .text_size(px(40.))
                                                .line_height(px(44.))
                                                .font_weight(FontWeight::EXTRA_BOLD)
                                                .text_color(rgb(PEARL))
                                                .truncate()
                                                .child(artist_name),
                                        )
                                        .child(
                                            div()
                                                .text_sm()
                                                .text_color(hsla(0., 0., 1., 0.72))
                                                .child(stats_line),
                                        )
                                        .child(
                                            h_flex()
                                                .pt_2()
                                                .gap_3()
                                                .when_some(play_song, |row, s| {
                                                    row.child(
                                                        hero_primary_btn(
                                                            "spotify-artist-play",
                                                            Some(Lucide::Play),
                                                            "Play",
                                                        )
                                                        .on_click(cx.listener(move |this, _, window, cx| {
                                                            this.stream_full_discover_song(s.clone(), window, cx);
                                                        })),
                                                    )
                                                })
                                                .child(
                                                    hero_secondary_btn(
                                                        "spotify-artist-lossless",
                                                        Some(Lucide::Search),
                                                        "Find Lossless",
                                                    )
                                                    .on_click(cx.listener(move |this, _, window, cx| {
                                                        this.search_for_artist(search_artist.clone(), window, cx);
                                                    })),
                                                ),
                                        ),
                                ),
                        ),
                )
            })
            .when(loading && data.is_none(), |col| {
                col.child(
                    h_flex()
                        .items_center()
                        .gap_3()
                        .p_5()
                        .rounded(px(16.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(GLASS_BORDER)
                        .child(Spinner::new().small())
                        .child(div().text_sm().text_color(rgb(DIM)).child("Loading artists, tracks & albums…")),
                )
            })
            .when_some(err_msg, |col, err| {
                col.child(
                    div()
                        .p_4()
                        .rounded(px(14.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .text_sm()
                        .text_color(rgb(DANGER))
                        .child(err),
                )
            })
            // Spotify Home Quick-Pick 2x3 Grid (instant full-song streaming!)
            .when(!quick_picks.is_empty(), |col| {
                let rows: Vec<Vec<(usize, SuggestedSong)>> = quick_picks
                    .into_iter()
                    .enumerate()
                    .collect::<Vec<_>>()
                    .chunks(3)
                    .map(|c| c.to_vec())
                    .collect();
                col.child(
                    v_flex()
                        .gap_3()
                        .child(
                            div()
                                .text_lg()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(PEARL))
                                .child("Quick Picks"),
                        )
                        .children(rows.into_iter().map(|chunk| {
                            h_flex()
                                .w_full()
                                .gap_3()
                                .children(chunk.into_iter().map(|(idx, song)| {
                                    self.render_spotify_quick_pick(idx, song, cx)
                                }))
                        })),
                )
            })
            // On Artist Focus: Popular Tracks lead right below the hero (Spotify layout!)
            .when(artist_focus.is_some() && !songs.is_empty(), |col| {
                col.child(self.render_spotify_tracklist("Popular", &songs, cx))
            })
            // Recommended / Artist Discography Albums (horizontal single-row rail!)
            .when(!albums.is_empty(), |col| {
                let heading = if artist_focus.is_some() {
                    "Discography"
                } else {
                    "Albums for You"
                };
                col.child(
                    v_flex()
                        .gap_3p5()
                        .child(
                            div()
                                .text_lg()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(PEARL))
                                .child(heading),
                        )
                        .child(
                            h_flex()
                                .id("listen-albums-rail")
                                .w_full()
                                .overflow_x_scroll()
                                .gap_4()
                                .pb_2()
                                .children(albums.into_iter().enumerate().map(|(idx, alb)| {
                                    self.render_suggested_album_card(idx, alb, cx)
                                })),
                        ),
                )
            })
            // On Home browse: Popular Artists horizontal circular rail
            .when(!artists.is_empty(), |col| {
                let heading = if artist_focus.is_some() {
                    "Fans Also Like"
                } else {
                    "Popular Artists"
                };
                col.child(
                    v_flex()
                        .gap_3p5()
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
                                .when(loading, |r| {
                                    r.child(div().text_xs().text_color(rgb(DIM)).child("Refreshing…"))
                                }),
                        )
                        .child(
                            h_flex()
                                .id("listen-artists-rail")
                                .w_full()
                                .overflow_x_scroll()
                                .gap_4()
                                .pb_2()
                                .children(artists.into_iter().enumerate().map(|(idx, artist)| {
                                    self.render_suggested_artist_card(idx, artist, "music-art", cx)
                                })),
                        ),
                )
            })
            // On Home browse: Full Instant-Stream Tracklist below
            .when(artist_focus.is_none() && !songs.is_empty(), |col| {
                col.child(self.render_spotify_tracklist("Instant Stream", &songs, cx))
            })
    }

    fn render_spotify_quick_pick(
        &self,
        idx: usize,
        song: SuggestedSong,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let is_playing = self.is_discover_song_playing(&song.id);
        let is_loading = self.discover_song_streaming_id.as_deref() == Some(song.id.as_str());
        let play_song = song.clone();
        let seed = sleeve_hash(&format!("{}::{}", song.artist, song.title));
        let cover: AnyElement = match self.discover_thumbs.get(&song.art_url).cloned() {
            Some(image) => div()
                .flex_none()
                .size(px(56.))
                .overflow_hidden()
                .child(img(image).size_full().object_fit(ObjectFit::Cover))
                .into_any_element(),
            None => album_sleeve(seed % 360, seed, &monogram(&song.title), 56.).into_any_element(),
        };

        h_flex()
            .id(SharedString::from(format!("qp-song-{idx}-{}", song.id)))
            .flex_1()
            .min_w_0()
            .h(px(56.))
            .items_center()
            .gap_3()
            .pr_3()
            .rounded(px(12.))
            .overflow_hidden()
            .bg(if is_playing {
                hsla(256. / 360., 0.85, 0.72, 0.16)
            } else {
                hsla(0., 0., 1., 0.05)
            })
            .border_1()
            .border_color(if is_playing {
                hsla(256. / 360., 0.85, 0.74, 0.42)
            } else {
                hsla(0., 0., 1., 0.07)
            })
            .cursor_pointer()
            .hover(|s| s.bg(hsla(0., 0., 1., 0.10)))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.stream_full_discover_song(play_song.clone(), window, cx);
            }))
            .child(cover)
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
                            .child(song.title),
                    )
                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(song.artist)),
            )
            .child(if is_loading {
                Spinner::new().xsmall().into_any_element()
            } else {
                div()
                    .flex_none()
                    .size(px(30.))
                    .rounded(px(99.))
                    .bg(if is_playing { rgb(PEARL).into() } else { hsla(0., 0., 1., 0.09) })
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(
                        Icon::new(if is_playing { Lucide::Pause } else { Lucide::Play })
                            .with_size(px(13.))
                            .text_color(if is_playing { rgb(PEARL_INK) } else { rgb(PEARL) }),
                    )
                    .into_any_element()
            })
    }

    fn render_spotify_tracklist(
        &self,
        heading: &'static str,
        songs: &[SuggestedSong],
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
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
                            .child("Click any track to stream full length · + Get for lossless Soulseek"),
                    ),
            )
            .child(
                v_flex()
                    .w_full()
                    .gap_1()
                    .children(songs.iter().enumerate().map(|(idx, song)| {
                        self.render_suggested_song_row(idx, song.clone(), cx)
                    })),
            )
    }

    pub(crate) fn render_music_mood_pill(
        &self,
        id: impl Into<ElementId>,
        label: &'static str,
        mood: &'static str,
        is_active: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        div()
            .id(id)
            .flex_none()
            .px_4()
            .py_1p5()
            .rounded(px(99.))
            .bg(if is_active { rgb(PEARL).into() } else { hsla(0., 0., 1., 0.06) })
            .border_1()
            .border_color(if is_active { Hsla::from(rgb(PEARL)) } else { GLASS_BORDER })
            .text_xs()
            .font_weight(if is_active { FontWeight::BOLD } else { FontWeight::MEDIUM })
            .text_color(if is_active { rgb(PEARL_INK) } else { rgb(INK) })
            .cursor_pointer()
            .hover(|s| {
                if is_active {
                    s
                } else {
                    s.bg(hsla(0., 0., 1., 0.12)).text_color(rgb(PEARL))
                }
            })
            .on_click(cx.listener(move |this, _, window, cx| {
                this.select_music_mood(mood, window, cx);
            }))
            .child(label)
    }

    fn render_suggested_artist_card(
        &self,
        idx: usize,
        artist: SuggestedArtist,
        prefix: &'static str,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let name_click = artist.name.clone();
        let seed = sleeve_hash(&artist.name);
        let portrait: AnyElement = match self.discover_thumbs.get(&artist.art_url).cloned() {
            Some(image) => div()
                .size(px(124.))
                .rounded(px(999.))
                .overflow_hidden()
                .border_1()
                .border_color(hsla(0., 0., 1., 0.12))
                .shadow_lg()
                .child(img(image).size_full().rounded_full().object_fit(ObjectFit::Cover))
                .into_any_element(),
            None => div()
                .size(px(124.))
                .rounded(px(999.))
                .overflow_hidden()
                .shadow_lg()
                .child(album_sleeve(seed % 360, seed, &monogram(&artist.name), 124.))
                .into_any_element(),
        };

        v_flex()
            .id(SharedString::from(format!("{prefix}-{idx}")))
            .flex_none()
            .w(px(148.))
            .p_3()
            .gap_2p5()
            .items_center()
            .rounded(px(16.))
            .bg(hsla(0., 0., 1., 0.03))
            .border_1()
            .border_color(hsla(0., 0., 1., 0.06))
            .cursor_pointer()
            .hover(|s| {
                s.bg(hsla(0., 0., 1., 0.08))
                    .border_color(hsla(0., 0., 1., 0.16))
            })
            .on_click(cx.listener(move |this, _, window, cx| {
                this.explore_music_artist(name_click.clone(), window, cx);
            }))
            .child(portrait)
            .child(
                v_flex()
                    .w_full()
                    .items_center()
                    .gap_0p5()
                    .child(
                        div()
                            .w_full()
                            .text_center()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(PEARL))
                            .truncate()
                            .child(artist.name),
                    )
                    .child(
                        div()
                            .w_full()
                            .text_center()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .truncate()
                            .child(if artist.genre.is_empty() {
                                "Artist".to_string()
                            } else {
                                artist.genre
                            }),
                    ),
            )
    }

    fn render_suggested_song_row(
        &self,
        idx: usize,
        song: SuggestedSong,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let is_playing = self.is_discover_song_playing(&song.id);
        let is_liked = self.is_liked(&song.title, &song.artist, &song.album);
        let is_loading = self.discover_song_streaming_id.as_deref() == Some(song.id.as_str());
        let stream_song = song.clone();
        let stream_song_btn = song.clone();
        let like_song = song.clone();
        let get_query = format!("{} {}", song.artist, song.title);
        let artist_click = song.artist.clone();
        let sub = if song.album.is_empty() {
            song.artist.clone()
        } else {
            format!("{} · {}", song.artist, song.album)
        };
        let dur_txt = (song.duration_secs > 0).then(|| format_duration(song.duration_secs));
        let seed = sleeve_hash(&format!("{}::{}", song.artist, song.title));
        let cover: AnyElement = match self.discover_thumbs.get(&song.art_url).cloned() {
            Some(image) => div()
                .flex_none()
                .size(px(44.))
                .rounded(px(8.))
                .overflow_hidden()
                .border_1()
                .border_color(hsla(0., 0., 1., 0.10))
                .child(img(image).size_full().object_fit(ObjectFit::Cover))
                .into_any_element(),
            None => album_sleeve(seed % 360, seed, &monogram(&song.title), 44.).into_any_element(),
        };

        h_flex()
            .id(SharedString::from(format!("disc-song-{idx}-{}", song.id)))
            .w_full()
            .items_center()
            .gap_3p5()
            .px_3()
            .py_2()
            .rounded(px(12.))
            .bg(if is_playing {
                hsla(256. / 360., 0.85, 0.72, 0.14)
            } else {
                transparent_black()
            })
            .border_1()
            .border_color(if is_playing {
                hsla(256. / 360., 0.85, 0.74, 0.36)
            } else {
                transparent_black()
            })
            .cursor_pointer()
            .hover(|s| s.bg(hsla(0., 0., 1., 0.06)))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.stream_full_discover_song(stream_song.clone(), window, cx);
            }))
            // Track index / live spinner
            .child(
                div()
                    .flex_none()
                    .w(px(22.))
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(if is_loading {
                        Spinner::new().xsmall().into_any_element()
                    } else if is_playing {
                        Icon::new(Lucide::Volume2)
                            .with_size(px(14.))
                            .text_color(rgb(BRAND_HOVER))
                            .into_any_element()
                    } else {
                        div()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child(format!("{}", idx + 1))
                            .into_any_element()
                    }),
            )
            .child(cover)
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
                            .child(song.title),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("disc-song-art-{idx}")))
                            .text_xs()
                            .text_color(rgb(DIM))
                            .truncate()
                            .hover(|s| s.text_color(rgb(PEARL)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                this.explore_music_artist(artist_click.clone(), window, cx);
                            }))
                            .child(sub),
                    ),
            )
            .when_some(dur_txt, |row, d| {
                row.child(div().flex_none().text_xs().text_color(rgb(DIM)).child(d))
            })
            .child(
                h_flex()
                    .flex_none()
                    .items_center()
                    .gap_1p5()
                    .child(
                        div()
                            .id(SharedString::from(format!("disc-song-like-{idx}")))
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
                                this.toggle_like_suggested(&like_song, cx);
                            }))
                            .child(
                                Icon::new(Lucide::Heart)
                                    .with_size(px(14.))
                                    .text_color(if is_liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
                            ),
                    )
                    .child({
                        let icon = if is_playing { Lucide::Pause } else { Lucide::Play };
                        let btn = Button::new(SharedString::from(format!("disc-song-play-{idx}")))
                            .small()
                            .disabled(is_loading)
                            .icon(Icon::new(icon))
                            .tooltip(if is_playing {
                                "Pause"
                            } else if is_loading {
                                "Opening stream…"
                            } else {
                                "Stream full track"
                            });
                        let btn = if is_playing || is_loading { btn.primary() } else { btn.ghost() };
                        btn.on_click(cx.listener(move |this, _, window, cx| {
                            cx.stop_propagation();
                            this.stream_full_discover_song(stream_song_btn.clone(), window, cx);
                        }))
                    })
                    .child(
                        Button::new(SharedString::from(format!("disc-song-get-{idx}")))
                            .small()
                            .ghost()
                            .icon(Icon::new(Lucide::Plus))
                            .label("Get")
                            .tooltip("Find lossless copy in Search")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                cx.stop_propagation();
                                this.search_for_artist(get_query.clone(), window, cx);
                            })),
                    ),
            )
    }

    fn render_suggested_album_card(
        &self,
        idx: usize,
        album: SuggestedAlbum,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let search_q = format!("{} {}", album.artist, album.title);
        let sub = if album.year.is_empty() {
            album.artist.clone()
        } else {
            format!("{} · {}", album.artist, album.year)
        };
        let seed = sleeve_hash(&format!("{}::{}", album.artist, album.title));
        let cover: AnyElement = match self.discover_thumbs.get(&album.art_url).cloned() {
            Some(image) => div()
                .size(px(164.))
                .rounded(px(14.))
                .overflow_hidden()
                .border_1()
                .border_color(hsla(0., 0., 1., 0.10))
                .shadow_lg()
                .child(img(image).size_full().object_fit(ObjectFit::Cover))
                .into_any_element(),
            None => album_sleeve(seed % 360, seed, &monogram(&album.title), 164.).into_any_element(),
        };

        v_flex()
            .id(SharedString::from(format!("disc-rec-alb-{idx}")))
            .flex_none()
            .w(px(164.))
            .gap_2()
            .cursor_pointer()
            .on_click(cx.listener(move |this, _, window, cx| {
                this.search_for_artist(search_q.clone(), window, cx);
            }))
            .child(cover)
            .child(
                v_flex()
                    .gap_0p5()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(PEARL))
                            .truncate()
                            .child(album.title),
                    )
                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
            )
    }

    pub(crate) fn render_discover_filters(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let creators = self.discover_creators.clone();
        let active_creator = self.discover_creator_filter.as_deref();
        let active_source = self.discover_source_filter.as_deref();
        let in_browse = self.discover_active_topic.is_some();
        let loading = self.discover_loading;

        v_flex()
            .gap_3()
            .child(
                v_flex()
                    .gap_2()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(DIM))
                                    .child(format!("Creators you follow ({})", creators.len())),
                            )
                            .child(
                                Button::new("disc-refresh-feed")
                                    .ghost()
                                    .small()
                                    .disabled(loading)
                                    .icon(Icon::new(Lucide::RotateCcw))
                                    .label(if loading { "Refreshing…" } else { "Refresh" })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        if let Some(topic) = this.discover_active_topic.clone() {
                                            this.browse_discover_topic(topic, cx);
                                        } else {
                                            this.refresh_discover_feed(true, cx);
                                        }
                                    })),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_1p5()
                            .flex_wrap()
                            .child({
                                let all_active = !in_browse && active_creator.is_none();
                                div()
                                    .id("disc-creator-all")
                                    .px_3()
                                    .py_1()
                                    .rounded(px(99.))
                                    .bg(if all_active { rgb(BRAND) } else { rgb(CARD) })
                                    .border_1()
                                    .border_color(if all_active { rgb(BRAND) } else { rgb(LINE) })
                                    .text_xs()
                                    .font_weight(if all_active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                                    .text_color(if all_active { rgb(BRAND_ON) } else { rgb(DIM) })
                                    .cursor_pointer()
                                    .hover(|s| if all_active { s } else { s.text_color(rgb(INK)) })
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.set_discover_creator_filter(None, cx);
                                    }))
                                    .child("All")
                            })
                            .children(creators.into_iter().enumerate().map(|(idx, creator)| {
                                self.render_followed_creator_pill(idx, creator, active_creator, in_browse, cx)
                            })),
                    ),
            )
            .child(
                h_flex()
                    .gap_1p5()
                    .flex_wrap()
                    .child(self.render_source_filter_pill("disc-src-all", "All", None, active_source.is_none(), cx))
                    .children(DISCOVER_SOURCES.iter().map(|(id, label)| {
                        let is_on = active_source == Some(*id);
                        self.render_source_filter_pill(
                            SharedString::from(format!("disc-src-{id}")),
                            label,
                            Some((*id).to_string()),
                            is_on,
                            cx,
                        )
                    })),
            )
    }

    fn render_followed_creator_pill(
        &self,
        idx: usize,
        creator: DiscoverCreator,
        active_creator: Option<&str>,
        in_browse: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let is_active = !in_browse && active_creator == Some(creator.id.as_str());
        let select_id = creator.id.clone();
        let remove_id = creator.id.clone();
        let ch_source = creator.source.clone();
        let ch_url = creator.url.clone();
        let ch_id = creator.id.clone();
        let label = creator.display_name().to_string();
        let ch_name = label.clone();
        let avatar_img = self.discover_thumbs.get(&creator.avatar).cloned();
        h_flex()
            .id(SharedString::from(format!("disc-creator-pill-{idx}")))
            .items_center()
            .gap_1p5()
            .pl_2()
            .pr_1p5()
            .py_1()
            .rounded(px(99.))
            .bg(if is_active { rgb(CARD_ELEVATED) } else { rgb(CARD) })
            .border_1()
            .border_color(if is_active { rgb(BRAND) } else { rgb(LINE) })
            .child(
                h_flex()
                    .id(SharedString::from(format!("disc-creator-open-{idx}")))
                    .items_center()
                    .gap_1p5()
                    .cursor_pointer()
                    .hover(|s| s.text_color(rgb(BRAND_HOVER)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.open_creator_channel(
                            ch_source.clone(),
                            ch_url.clone(),
                            ch_name.clone(),
                            Some(ch_id.clone()),
                            cx,
                        );
                    }))
                    .when_some(avatar_img, |row, image| {
                        row.child(
                            div()
                                .size(px(18.))
                                .rounded(px(99.))
                                .overflow_hidden()
                                .child(img(image).size_full().rounded_full().object_fit(ObjectFit::Cover)),
                        )
                    })
                    .child(
                        div()
                            .text_xs()
                            .font_weight(if is_active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                            .text_color(if is_active { rgb(INK) } else { rgb(PEARL) })
                            .child(label),
                    ),
            )
            .child(
                div()
                    .id(SharedString::from(format!("disc-creator-sel-{idx}")))
                    .px_1()
                    .rounded(px(99.))
                    .text_xs()
                    .text_color(if is_active { rgb(BRAND) } else { rgb(DIM) })
                    .cursor_pointer()
                    .hover(|s| s.text_color(rgb(INK)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        let next = if is_active { None } else { Some(select_id.clone()) };
                        this.set_discover_creator_filter(next, cx);
                    }))
                    .child(Icon::new(Lucide::SlidersHorizontal).size(px(11.))),
            )
            .child(
                div()
                    .id(SharedString::from(format!("disc-creator-rm-{idx}")))
                    .px_1()
                    .rounded(px(99.))
                    .text_xs()
                    .text_color(rgb(DIM))
                    .cursor_pointer()
                    .hover(|s| s.text_color(rgb(DANGER)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.unfollow_discover_creator(remove_id.clone(), cx);
                    }))
                    .child("×"),
            )
    }

    fn render_source_filter_pill(
        &self,
        id: impl Into<ElementId>,
        label: &'static str,
        target: Option<String>,
        is_active: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        div()
            .id(id)
            .px_2p5()
            .py_0p5()
            .rounded(px(99.))
            .bg(if is_active { Hsla::from(rgb(CARD_ELEVATED)) } else { transparent_black() })
            .border_1()
            .border_color(if is_active { rgb(BRAND) } else { rgb(LINE) })
            .text_xs()
            .font_weight(if is_active { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
            .text_color(if is_active { rgb(INK) } else { rgb(DIM) })
            .cursor_pointer()
            .hover(|s| s.text_color(rgb(INK)))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.set_discover_source_filter(target.clone(), cx);
            }))
            .child(label)
    }

    pub(crate) fn render_discover_items_section(&self, video_only: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let in_browse = self.discover_active_topic.is_some();
        let src_filter = self.discover_source_filter.as_deref();
        let loading = self.discover_loading;

        let heading = match &self.discover_active_topic {
            Some(topic) => format!("Browsing “{topic}”"),
            None => if video_only {
                "Latest videos from your creators".to_string()
            } else {
                "Latest from your creators".to_string()
            },
        };

        let (items, errors, suggested_creators): (Vec<DiscoverItem>, Vec<DiscoverFeedError>, Vec<DiscoverCreator>) =
            if in_browse {
                match &self.discover_browse {
                    Some(b) => {
                        let filtered = b
                            .items
                            .iter()
                            .filter(|i| src_filter.is_none_or(|s| i.source.eq_ignore_ascii_case(s)))
                            .filter(|i| !video_only || !i.audio_only)
                            .cloned()
                            .collect();
                        let creators = b
                            .creators
                            .iter()
                            .filter(|c| src_filter.is_none_or(|s| c.source.eq_ignore_ascii_case(s)))
                            .cloned()
                            .collect();
                        (filtered, b.errors.clone(), creators)
                    }
                    None => (Vec::new(), Vec::new(), Vec::new()),
                }
            } else {
                match &self.discover_feed {
                    Some(f) => {
                        let filtered = f
                            .items
                            .iter()
                            .filter(|i| !video_only || !i.audio_only)
                            .cloned()
                            .collect();
                        (filtered, f.errors.clone(), Vec::new())
                    }
                    None => (Vec::new(), Vec::new(), Vec::new()),
                }
            };

        let empty_msg: Option<&'static str> = if loading && items.is_empty() {
            Some(if in_browse {
                "Browsing YouTube, SoundCloud, Rumble, Odysee, and PeerTube…"
            } else {
                "Loading your creator feed…"
            })
        } else if !loading && items.is_empty() {
            if in_browse {
                Some("No items found for this topic and source filter.")
            } else if self.discover_creators.is_empty() {
                Some("Follow a YouTube, SoundCloud, Rumble, Odysee, or PeerTube creator above — or pick a topic chip to browse.")
            } else {
                Some("No recent items from the selected creators.")
            }
        } else {
            None
        };

        v_flex()
            .gap_4()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child(heading))
            .when(!errors.is_empty(), |this| {
                this.child(self.render_discover_errors(&errors))
            })
            .when(in_browse && !suggested_creators.is_empty(), |this| {
                this.child(self.render_suggested_creators_strip(suggested_creators, cx))
            })
            .when_some(empty_msg, |this, msg| {
                this.child(
                    div()
                        .p_4()
                        .rounded(px(12.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .text_sm()
                        .text_color(rgb(DIM))
                        .child(msg),
                )
            })
            .when(!items.is_empty(), |this| {
                this.child(
                    h_flex()
                        .gap_4()
                        .flex_wrap()
                        .items_stretch()
                        .children(items.into_iter().enumerate().map(|(idx, item)| {
                            self.render_discover_card(idx, item, in_browse, cx)
                        })),
                )
            })
    }

    fn render_discover_errors(&self, errors: &[DiscoverFeedError]) -> impl IntoElement {
        v_flex()
            .gap_1()
            .p_3()
            .rounded(px(12.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(DIM))
                    .child("Some sources could not be reached"),
            )
            .children(errors.iter().take(6).enumerate().map(|(idx, err)| {
                div()
                    .id(SharedString::from(format!("disc-err-{idx}")))
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child(err.display_label())
            }))
    }

    fn render_suggested_creators_strip(
        &self,
        creators: Vec<DiscoverCreator>,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        v_flex()
            .gap_2()
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(DIM))
                    .child("CHANNELS"),
            )
            .child(
                h_flex()
                    .gap_3()
                    .flex_wrap()
                    .children(creators.into_iter().take(12).enumerate().map(|(idx, creator)| {
                        self.render_suggested_creator_card(idx, creator, cx)
                    })),
            )
    }

    fn render_suggested_creator_card(
        &self,
        idx: usize,
        creator: DiscoverCreator,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let followed = creator.followed == Some(true)
            || self.is_discover_creator_followed(&creator.source, &creator.url, &creator.name);
        let req = DiscoverFollowRequest::from_creator(&creator);
        let label = creator.display_name().to_string();
        let src_label = creator.source_label();
        let ch_src = creator.source.clone();
        let ch_url = creator.url.clone();
        let ch_name = label.clone();
        let ch_id = (!creator.id.is_empty()).then(|| creator.id.clone());
        let can_open = !ch_url.is_empty() || ch_id.is_some();
        let mut sub_parts = vec![src_label.to_string()];
        if let Some(subs) = creator.subscriber_text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            sub_parts.push(subs.to_string());
        } else if !creator.handle.trim().is_empty() {
            sub_parts.push(creator.handle.trim().to_string());
        }
        let subtitle = sub_parts.join(" · ");

        let avatar_el: AnyElement = match self.discover_thumbs.get(&creator.avatar).cloned() {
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
                .text_xs()
                .font_weight(FontWeight::BOLD)
                .text_color(rgb(PEARL))
                .child(monogram(&label))
                .into_any_element(),
        };

        h_flex()
            .id(SharedString::from(format!("disc-sugg-{idx}")))
            .w(px(300.))
            .items_center()
            .justify_between()
            .gap_2p5()
            .p_2p5()
            .rounded(px(14.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
            .hover(|s| if can_open { s.border_color(rgb(BRAND)) } else { s })
            .child(
                h_flex()
                    .id(SharedString::from(format!("disc-sugg-open-{idx}")))
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap_2p5()
                    .when(can_open, |el| {
                        el.cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                            this.open_creator_channel(
                                ch_src.clone(),
                                ch_url.clone(),
                                ch_name.clone(),
                                ch_id.clone(),
                                cx,
                            );
                        }))
                    })
                    .child(
                        div()
                            .flex_none()
                            .size(px(38.))
                            .rounded(px(99.))
                            .overflow_hidden()
                            .border_1()
                            .border_color(rgb(LINE))
                            .child(avatar_el),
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
                                    .text_color(rgb(INK))
                                    .truncate()
                                    .child(label),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .truncate()
                                    .child(subtitle),
                            ),
                    ),
            )
            .child(
                Button::new(SharedString::from(format!("disc-sugg-follow-{idx}")))
                    .ghost()
                    .small()
                    .disabled(followed || self.discover_follow_busy)
                    .label(if followed { "Following" } else { "Follow" })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.follow_discover_creator(req.clone(), false, cx);
                    })),
            )
    }

    fn render_discover_card_thumb(&self, item: &DiscoverItem, width: f32, height: f32) -> Div {
        let source_label = item.source_label();
        let duration_text = item.duration.filter(|&d| d > 0).map(format_duration);
        let thumb_el: AnyElement = match self.discover_thumbs.get(&item.thumbnail).cloned() {
            Some(image) => img(image)
                .size_full()
                .object_fit(ObjectFit::Cover)
                .into_any_element(),
            None => video_art(&item.title, Some("Clip"), width, height).into_any_element(),
        };

        div()
            .relative()
            .w_full()
            .h(px(height))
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
                    .child(source_label),
            )
            .when_some(duration_text, |box_el, dur| {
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
            })
    }

    fn render_discover_card(
        &self,
        idx: usize,
        item: DiscoverItem,
        is_browse: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let status = self.discover_item_status(&item);
        let can_follow_creator = is_browse && !item.creator_url.is_empty();
        let creator_followed = can_follow_creator
            && self.is_discover_creator_followed(&item.source, &item.creator_url, &item.creator_name);
        let follow_req = DiscoverFollowRequest::from_item(&item);
        let add_primary_item = item.clone();
        let add_audio_item = item.clone();
        let show_audio_btn = !item.audio_only && status == DiscoverItemStatus::Available;
        let card_width = 452.0_f32;
        let thumb_height = 184.0_f32;

        let thumb_url = item.url.clone();
        let thumb_src = Some(item.source.clone());
        let title_url = item.url.clone();
        let title_src = Some(item.source.clone());
        let watch_url = item.url.clone();
        let watch_src = Some(item.source.clone());
        let ch_source = item.source.clone();
        let ch_url = if !item.creator_url.trim().is_empty() {
            item.creator_url.clone()
        } else if item.source.eq_ignore_ascii_case("youtube") {
            item.url.clone()
        } else {
            String::new()
        };
        let ch_name = item.creator_name.clone();
        let ch_id = (!item.creator_id.trim().is_empty()).then(|| item.creator_id.clone());
        let can_open_creator = !ch_url.trim().is_empty() || ch_id.is_some();

        v_flex()
            .id(SharedString::from(format!("disc-card-{idx}-{}", item.id)))
            .w(px(card_width))
            .rounded(px(14.))
            .bg(rgb(CARD))
            .border_1()
            .border_color(rgb(LINE))
            .overflow_hidden()
            .child(
                div()
                    .id(SharedString::from(format!("disc-card-thumb-{idx}")))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.open_external_video(thumb_url.clone(), thumb_src.clone(), false, window, cx);
                    }))
                    .child(self.render_discover_card_thumb(&item, card_width, thumb_height)),
            )
            .child(
                v_flex()
                    .p_3p5()
                    .gap_2p5()
                    .child(
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_2()
                            .child(
                                div()
                                    .id(SharedString::from(format!("disc-card-creator-{idx}")))
                                    .flex_1()
                                    .min_w_0()
                                    .text_xs()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(DIM))
                                    .truncate()
                                    .when(can_open_creator, |el| {
                                        el.cursor_pointer()
                                            .hover(|s| s.text_color(rgb(BRAND)))
                                            .on_click(cx.listener(move |this, _, _, cx| {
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
                            .when(can_follow_creator, |row| {
                                row.child(
                                    Button::new(SharedString::from(format!("disc-card-follow-{idx}")))
                                        .ghost()
                                        .small()
                                        .disabled(creator_followed || self.discover_follow_busy)
                                        .label(if creator_followed { "Following" } else { "Follow" })
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.follow_discover_creator(follow_req.clone(), false, cx);
                                        })),
                                )
                            }),
                    )
                    .child(
                        div()
                            .id(SharedString::from(format!("disc-card-title-{idx}")))
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(INK))
                            .truncate()
                            .cursor_pointer()
                            .hover(|s| s.text_color(rgb(BRAND_HOVER)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_external_video(title_url.clone(), title_src.clone(), false, window, cx);
                            }))
                            .child(item.title.clone()),
                    )
                    .child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .pt_1()
                            .child(
                                Button::new(SharedString::from(format!("disc-watch-{idx}")))
                                    .primary()
                                    .small()
                                    .icon(Icon::new(Lucide::Play))
                                    .label("Watch")
                                    .on_click(cx.listener(move |this, _, window, cx| {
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
                                DiscoverItemStatus::InLibrary => Button::new(SharedString::from(format!("disc-add-{idx}")))
                                    .ghost()
                                    .small()
                                    .disabled(true)
                                    .icon(Icon::new(Lucide::Check).text_color(rgb(ACCENT)))
                                    .label("In library"),
                                DiscoverItemStatus::Adding => Button::new(SharedString::from(format!("disc-add-{idx}")))
                                    .ghost()
                                    .small()
                                    .disabled(true)
                                    .label("Adding…"),
                                DiscoverItemStatus::Available => Button::new(SharedString::from(format!("disc-add-{idx}")))
                                    .ghost()
                                    .small()
                                    .icon(Icon::new(Lucide::Plus))
                                    .label("Add to PearTube")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.add_discover_item_to_library(add_primary_item.clone(), None, cx);
                                    })),
                            })
                            .when(show_audio_btn, |row| {
                                row.child(
                                    Button::new(SharedString::from(format!("disc-add-audio-{idx}")))
                                        .ghost()
                                        .small()
                                        .icon(Icon::new(Lucide::Volume2))
                                        .label("Audio")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.add_discover_item_to_library(add_audio_item.clone(), Some(true), cx);
                                        })),
                                )
                            }),
                    ),
            )
    }

    fn render_visited_shelves_section(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let visited_shelves = self.visited_shelves.clone();
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child("Shelves you visited"))
            .when(visited_shelves.is_empty(), |this| {
                this.child(
                    div()
                        .text_sm()
                        .text_color(rgb(DIM))
                        .child("Peer shelves you browse from Soulseek search results will show up here."),
                )
            })
            .when(!visited_shelves.is_empty(), |this| {
                this.child(
                    v_flex()
                        .border_t_1()
                        .border_color(rgb(LINE))
                        .children(visited_shelves.into_iter().map(|shelf| {
                            let peer_open = shelf.peer.clone();
                            let peer_rm = shelf.peer.clone();
                            let meta = if shelf.tracks > 0 {
                                format!(
                                    "{} · {}",
                                    plural(shelf.tracks, "track", "tracks"),
                                    format_bytes(shelf.size)
                                )
                            } else {
                                "Soulseek peer".to_string()
                            };
                            h_flex()
                                .id(SharedString::from(format!("disc-shelf-{}", shelf.peer)))
                                .justify_between()
                                .items_center()
                                .py_3()
                                .px_2()
                                .border_b_1()
                                .border_color(hsla(0., 0., 1., 0.06))
                                .child(
                                    v_flex()
                                        .gap_0p5()
                                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(shelf.peer.clone()))
                                        .child(div().text_xs().text_color(rgb(DIM)).child(meta)),
                                )
                                .child(
                                    h_flex()
                                        .gap_1p5()
                                        .child(
                                            Button::new(SharedString::from(format!("disc-shelf-open-{}", shelf.peer)))
                                                .small()
                                                .label("Browse shelf")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.open_shelf(peer_open.clone(), false, cx);
                                                })),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!("disc-shelf-rm-{}", shelf.peer)))
                                                .ghost()
                                                .small()
                                                .icon(Icon::new(Lucide::X))
                                                .tooltip("Remove from visited shelves")
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.remove_visited_shelf(peer_rm.clone(), cx);
                                                })),
                                        ),
                                )
                        })),
                )
            })
    }

    fn render_network_channels_section(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let discovered = self
            .status
            .as_ref()
            .map(|s| s.discovered_sources.clone())
            .unwrap_or_default();
        v_flex()
            .gap_3()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child("Channels on your network"))
            .when(discovered.is_empty(), |this| {
                this.child(
                    div()
                        .text_sm()
                        .text_color(rgb(DIM))
                        .child("No channels advertising on your local network right now."),
                )
            })
            .when(!discovered.is_empty(), |this| {
                this.child(
                    v_flex()
                        .border_t_1()
                        .border_color(rgb(LINE))
                        .children(discovered.into_iter().map(|d| {
                            let title = if d.title.is_empty() {
                                format!("{}…", &d.key[..8.min(d.key.len())])
                            } else {
                                d.title.clone()
                            };
                            let via = if d.via.is_empty() { "Local network".to_string() } else { d.via.clone() };
                            let disc_clone = d.clone();
                            h_flex()
                                .id(SharedString::from(format!("disc-src-{}", d.key)))
                                .justify_between()
                                .items_center()
                                .py_3()
                                .px_2()
                                .border_b_1()
                                .border_color(hsla(0., 0., 1., 0.06))
                                .child(
                                    v_flex()
                                        .gap_0p5()
                                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(title))
                                        .child(div().text_xs().text_color(rgb(DIM)).child(via)),
                                )
                                .child(
                                    Button::new(SharedString::from(format!("disc-follow-{}", d.key)))
                                        .small()
                                        .label("Follow")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.subscribe_discovered(disc_clone.clone(), cx);
                                        })),
                                )
                        })),
                )
            })
    }

    pub fn render_search(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let raw = self.search.read(cx).value().to_string();
        let trimmed = raw.trim();

        if trimmed.is_empty() {
            return self.render_search_empty(cx);
        }

        let web_link = looks_like_web_link(trimmed);
        let is_pt_link = looks_like_peartube_link_or_key(trimmed);
        let is_any_link = web_link.is_some() || is_pt_link;

        // If pre-flight spell correction rewrote the submitted query, evaluate results against
        // the corrected query while offering a one-click "Search instead for <raw>" escape hatch.
        let corrected_from = self
            .search_corrected_from
            .as_deref()
            .filter(|orig| orig.eq_ignore_ascii_case(trimmed))
            .map(str::to_string);
        let effective: &str = if corrected_from.is_some() && !self.search_effective_query.is_empty() {
            self.search_effective_query.as_str()
        } else {
            trimmed
        };
        let ask_query = effective.to_string();

        // Collect ranked matches across Library, Movies & TV Catalog, Creators, and Videos
        let (matched_albums, matched_tracks, matched_ms, matched_clips) =
            self.rank_library_matches(effective);
        let ranked_catalog = self.rank_catalog_matches(effective);
        let ranked_creators = self.rank_search_creators(effective);
        let ranked_videos = self.rank_search_videos(effective);

        let did_you_mean = if is_any_link || corrected_from.is_some() {
            None
        } else {
            let mut pool: Vec<String> = Vec::with_capacity(56);
            for v in matched_ms.iter().take(6) {
                pool.push(v.title.clone());
            }
            for a in matched_albums.iter().take(6) {
                pool.push(a.album.clone());
                if !a.artist.is_empty() {
                    pool.push(a.artist.clone());
                }
            }
            for c in ranked_catalog.iter().take(10) {
                pool.push(c.0.title.clone());
            }
            for (cr, _) in ranked_creators.iter().take(8) {
                if !cr.name.is_empty() {
                    pool.push(cr.name.clone());
                }
            }
            for v in ranked_videos.iter().take(8) {
                if !v.0.creator_name.is_empty() {
                    pool.push(v.0.creator_name.clone());
                }
            }
            crate::search_rank::did_you_mean(effective, &pool)
        };

        let top_result = if is_any_link {
            None
        } else {
            self.select_desktop_top_result(
                effective,
                &matched_ms,
                &matched_albums,
                &ranked_catalog,
                &ranked_creators,
                &ranked_videos,
            )
        };

        let lib_count = matched_albums.len() + matched_tracks.len() + matched_ms.len() + matched_clips.len();
        let cat_count = ranked_catalog.len();
        let creator_count = ranked_creators.len();
        let vid_count = ranked_videos.len();

        // Score primary sections so the strongest matching category leads on Desktop too
        let intent = crate::search_rank::detect_query_intent(effective);
        let lib_score = matched_ms
            .first()
            .map(|v| crate::search_rank::text_relevance(effective, &v.title, "") + 18.0)
            .unwrap_or(0.0)
            .max(
                matched_albums
                    .first()
                    .map(|a| crate::search_rank::text_relevance(effective, &a.album, &a.artist) + 16.0)
                    .unwrap_or(0.0),
            )
            .max(
                matched_tracks
                    .first()
                    .map(|t| crate::search_rank::text_relevance(effective, &t.track_name, &t.artist) + 14.0)
                    .unwrap_or(0.0),
            )
            .max(
                matched_clips
                    .first()
                    .map(|v| crate::search_rank::text_relevance(effective, &v.title, "") + 14.0)
                    .unwrap_or(0.0),
            );
        let cat_score = ranked_catalog.first().map(|(_, s)| *s).unwrap_or(0.0)
            + if intent == crate::search_rank::QueryIntent::MovieOrTv { 18.0 } else { 0.0 };
        let creator_score = ranked_creators.first().map(|(_, s)| *s).unwrap_or(0.0);
        let vid_score = ranked_videos.first().map(|(_, s)| *s).unwrap_or(0.0);

        let mut section_order: [(&'static str, f64); 4] = [
            ("creators", creator_score),
            ("catalog", cat_score),
            ("videos", vid_score),
            ("library", lib_score),
        ];
        section_order.sort_by(|a, b| b.1.total_cmp(&a.1));

        let ranked_creator_items: Vec<DiscoverCreator> = ranked_creators.into_iter().map(|(c, _)| c).collect();
        let ranked_vid_items: Vec<DiscoverItem> = ranked_videos.into_iter().map(|(v, _)| v).collect();

        let mut col = column()
            .pt(px(62.))
            .pb_24()
            .gap_5()
            .child(self.render_find_search_bar())
            .child(self.render_search_link_cards(web_link, is_pt_link, trimmed, cx));

        if is_any_link {
            return col
                .child(self.render_search_library_ranked(
                    trimmed,
                    &matched_albums,
                    &matched_tracks,
                    &matched_ms,
                    &matched_clips,
                    cx,
                ))
                .into_any_element();
        }

        // Calm 1-line spell-correction notice when auto-corrected
        if let Some(orig) = corrected_from {
            col = col.child(self.render_search_corrected_banner(effective.to_string(), orig, cx));
        } else if let Some(suggestion) = did_you_mean {
            col = col.child(self.render_search_did_you_mean(suggestion, cx));
        }

        // Clean human category tabs (hiding raw P2P / Soulseek / Relay plumbing behind "Explore more")
        col = col.child(self.render_search_tab_bar(cat_count, vid_count, creator_count, lib_count, cx));

        match self.search_tab {
            DesktopSearchTab::All => {
                if let Some(hero) = top_result {
                    col = col.child(self.render_search_top_result(hero, cx));
                }

                for (kind, _) in section_order {
                    match kind {
                        "creators" => {
                            if !ranked_creator_items.is_empty() {
                                col = col.child(self.render_search_creators_section(
                                    &ranked_creator_items,
                                    4,
                                    true,
                                    cx,
                                ));
                            }
                        }
                        "catalog" => {
                            if cat_count > 0 || self.external_catalog.search_loading {
                                col = col.child(self.render_catalog_search_section(effective, cx));
                            }
                        }
                        "videos" => {
                            if !ranked_vid_items.is_empty() {
                                col = col.child(self.render_search_top_videos_section(
                                    &ranked_vid_items,
                                    4,
                                    true,
                                    cx,
                                ));
                            }
                        }
                        "library" => {
                            if lib_count > 0 {
                                col = col.child(self.render_search_library_ranked(
                                    effective,
                                    &matched_albums,
                                    &matched_tracks,
                                    &matched_ms,
                                    &matched_clips,
                                    cx,
                                ));
                            }
                        }
                        _ => {}
                    }
                }

                // Live Music results (Songs + Artists) right inside unified Search!
                if let Some(music_sec) = self.render_search_music_section(cx) {
                    col = col.child(music_sec);
                }

                // Quiet footer row for power-user exploration (Streams, Soulseek & P2P relays)
                col = col.child(self.render_search_explore_more_row(cx));
            }
            DesktopSearchTab::MoviesTv => {
                col = col.child(self.render_catalog_search_section(effective, cx));
            }
            DesktopSearchTab::Videos => {
                if !ranked_vid_items.is_empty() {
                    col = col.child(self.render_search_top_videos_section(
                        &ranked_vid_items,
                        16,
                        false,
                        cx,
                    ));
                } else if self.search_video_browse_loading {
                    col = col.child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .text_sm()
                            .text_color(rgb(DIM))
                            .child(Spinner::new().small())
                            .child(format!("Searching videos for “{effective}”…")),
                    );
                } else {
                    col = col.child(
                        div()
                            .text_sm()
                            .text_color(rgb(DIM))
                            .child(format!("No videos found for “{effective}”. Press Enter to search online.")),
                    );
                }
            }
            DesktopSearchTab::Creators => {
                if !ranked_creator_items.is_empty() {
                    col = col.child(self.render_search_creators_section(
                        &ranked_creator_items,
                        24,
                        false,
                        cx,
                    ));
                } else if self.search_video_browse_loading {
                    col = col.child(
                        h_flex()
                            .items_center()
                            .gap_2()
                            .text_sm()
                            .text_color(rgb(DIM))
                            .child(Spinner::new().small())
                            .child(format!("Searching creators across Rumble, YouTube, Odysee & PeerTube…")),
                    );
                } else {
                    col = col.child(
                        div()
                            .text_sm()
                            .text_color(rgb(DIM))
                            .child(format!("No creators found for “{effective}”. Press Enter to search online.")),
                    );
                }
            }
            DesktopSearchTab::Library => {
                col = col.child(self.render_search_library_ranked(
                    effective,
                    &matched_albums,
                    &matched_tracks,
                    &matched_ms,
                    &matched_clips,
                    cx,
                ));
            }
            DesktopSearchTab::More => {
                col = col
                    .child(
                        h_flex()
                            .items_center()
                            .justify_between()
                            .child(
                                div()
                                    .text_base()
                                    .font_weight(FontWeight::BOLD)
                                    .child("Streams, Soulseek & P2P Relays"),
                            )
                            .child(
                                Button::new("search-more-back")
                                    .ghost()
                                    .small()
                                    .label("← Back to All")
                                    .on_click(cx.listener(|this, _, _, cx| {
                                        this.search_tab = DesktopSearchTab::All;
                                        cx.notify();
                                    })),
                            ),
                    )
                    .child(self.render_unified_streams_section(effective, cx))
                    .child(
                        h_flex()
                            .items_start()
                            .gap_6()
                            .pt_4()
                            .border_t_1()
                            .border_color(rgb(LINE))
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(self.render_sources_section(effective, ask_query.clone(), cx)),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w_0()
                                    .child(self.render_other_relays_section(effective, ask_query, cx)),
                            ),
                    );
            }
        }

        col.into_any_element()
    }

    fn render_search_tab_bar(
        &self,
        cat_count: usize,
        vid_count: usize,
        creator_count: usize,
        lib_count: usize,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let tabs: [(DesktopSearchTab, &'static str, Option<usize>); 5] = [
            (DesktopSearchTab::All, "All", None),
            (DesktopSearchTab::MoviesTv, "Movies & TV", (cat_count > 0).then_some(cat_count)),
            (DesktopSearchTab::Videos, "Videos", (vid_count > 0).then_some(vid_count)),
            (DesktopSearchTab::Creators, "Creators", (creator_count > 0).then_some(creator_count)),
            (DesktopSearchTab::Library, "Library", (lib_count > 0).then_some(lib_count)),
        ];
        h_flex()
            .items_center()
            .gap_2()
            .flex_wrap()
            .children(tabs.into_iter().map(|(tab, label, count)| {
                let active = self.search_tab == tab;
                let text = match count {
                    Some(n) => format!("{label} · {n}"),
                    None => label.to_string(),
                };
                div()
                    .id(SharedString::from(format!("search-tab-{label}")))
                    .px_3p5()
                    .py_1p5()
                    .rounded(px(99.))
                    .text_sm()
                    .font_weight(if active { FontWeight::SEMIBOLD } else { FontWeight::MEDIUM })
                    .cursor_pointer()
                    .bg(rgb(if active { BRAND } else { CARD_ELEVATED }))
                    .text_color(rgb(if active { BRAND_ON } else { INK }))
                    .border_1()
                    .border_color(if active { Hsla::from(rgb(BRAND)) } else { GLASS_BORDER })
                    .hover(move |s| {
                        if active {
                            s.bg(rgb(BRAND_HOVER))
                        } else {
                            s.bg(rgb(CARD))
                        }
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.search_tab = tab;
                        cx.notify();
                    }))
                    .child(text)
            }))
    }

    fn render_search_corrected_banner(
        &self,
        corrected: String,
        original: String,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        let orig_click = original.clone();
        h_flex()
            .items_center()
            .gap_2()
            .px_3p5()
            .py_2()
            .rounded(px(10.))
            .bg(rgb(CARD_ELEVATED))
            .border_1()
            .border_color(GLASS_BORDER)
            .text_sm()
            .child(div().text_color(rgb(DIM)).child("Showing results for"))
            .child(div().font_weight(FontWeight::SEMIBOLD).text_color(rgb(INK)).child(corrected))
            .child(div().text_color(rgb(DIM)).child("·"))
            .child(
                div()
                    .id("search-instead-raw")
                    .cursor_pointer()
                    .text_color(rgb(BRAND))
                    .font_weight(FontWeight::MEDIUM)
                    .hover(|s| s.text_color(rgb(BRAND_HOVER)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.run_search_query(orig_click.clone(), false, cx);
                    }))
                    .child(format!("Search instead for “{original}”")),
            )
    }

    fn render_search_music_section(&self, cx: &mut Context<Self>) -> Option<Div> {
        let data = self.discover_music.as_ref().filter(|m| !m.query.trim().is_empty())?;
        if data.songs.is_empty() && data.artists.is_empty() {
            return None;
        }
        let artists: Vec<_> = data.artists.iter().take(6).cloned().collect();
        let songs: Vec<_> = data.songs.iter().take(6).cloned().collect();
        Some(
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
                                .child("Music & Artists"),
                        ),
                )
                .when(!artists.is_empty(), |col| {
                    col.child(
                        h_flex()
                            .id("srch-music-artists")
                            .w_full()
                            .overflow_x_scroll()
                            .gap_4()
                            .pb_1()
                            .children(artists.into_iter().enumerate().map(|(i, art)| {
                                let name = art.name.clone();
                                let thumb = (!art.art_url.is_empty())
                                    .then(|| self.discover_thumbs.get(&art.art_url).cloned())
                                    .flatten();
                                v_flex()
                                    .id(SharedString::from(format!("srch-mart-{i}")))
                                    .flex_none()
                                    .w(px(108.))
                                    .items_center()
                                    .gap_2()
                                    .cursor_pointer()
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_music_artist_page(name.clone(), cx);
                                    }))
                                    .child(
                                        div()
                                            .size(px(88.))
                                            .rounded(px(99.))
                                            .bg(rgb(CARD_ELEVATED))
                                            .border_1()
                                            .border_color(hsla(0., 0., 1., 0.12))
                                            .overflow_hidden()
                                            .flex()
                                            .items_center()
                                            .justify_center()
                                            .child(if let Some(im) = thumb {
                                                img(im).size_full().rounded_full().object_fit(ObjectFit::Cover).into_any_element()
                                            } else {
                                                div()
                                                    .text_base()
                                                    .font_weight(FontWeight::BOLD)
                                                    .text_color(rgb(PEARL))
                                                    .child(monogram(&art.name))
                                                    .into_any_element()
                                            }),
                                    )
                                    .child(
                                        div()
                                            .w_full()
                                            .text_center()
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(PEARL))
                                            .truncate()
                                            .child(art.name),
                                    )
                            })),
                    )
                })
                .when(!songs.is_empty(), |col| {
                    col.child(
                        v_flex()
                            .gap_1p5()
                            .children(songs.into_iter().enumerate().map(|(i, song)| {
                                let s_play = song.clone();
                                let thumb = (!song.art_url.is_empty())
                                    .then(|| self.discover_thumbs.get(&song.art_url).cloned())
                                    .flatten();
                                let busy = self.discover_song_streaming_id.as_deref() == Some(song.id.as_str());
                                let sub = if song.album.is_empty() {
                                    song.artist.clone()
                                } else {
                                    format!("{} · {}", song.artist, song.album)
                                };
                                h_flex()
                                    .id(SharedString::from(format!("srch-msong-{i}")))
                                    .items_center()
                                    .justify_between()
                                    .gap_3()
                                    .px_3()
                                    .py_2()
                                    .rounded(px(12.))
                                    .bg(rgb(CARD))
                                    .border_1()
                                    .border_color(rgb(LINE))
                                    .cursor_pointer()
                                    .hover(|s| s.bg(rgb(CARD_ELEVATED)))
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
                                                    .size(px(42.))
                                                    .rounded(px(8.))
                                                    .bg(rgb(CARD_ELEVATED))
                                                    .overflow_hidden()
                                                    .flex()
                                                    .items_center()
                                                    .justify_center()
                                                    .child(if let Some(im) = thumb {
                                                        img(im).size_full().object_fit(ObjectFit::Cover).into_any_element()
                                                    } else {
                                                        Icon::new(Lucide::Music)
                                                            .with_size(px(16.))
                                                            .text_color(rgb(BRAND_HOVER))
                                                            .into_any_element()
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
                                                            .font_weight(FontWeight::SEMIBOLD)
                                                            .text_color(rgb(PEARL))
                                                            .truncate()
                                                            .child(song.title),
                                                    )
                                                    .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub)),
                                            ),
                                    )
                                    .child(
                                        div()
                                            .px_2p5()
                                            .py_1()
                                            .rounded(px(99.))
                                            .bg(hsla(156. / 360., 0.72, 0.44, 0.16))
                                            .text_xs()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(ACCENT))
                                            .child(if busy { "Loading…" } else { "Play" }),
                                    )
                            })),
                    )
                }),
        )
    }

    fn render_search_explore_more_row(&self, cx: &mut Context<Self>) -> impl IntoElement {
        h_flex()
            .id("search-explore-more-row")
            .items_center()
            .justify_between()
            .px_4()
            .py_3()
            .mt_2()
            .rounded(px(12.))
            .bg(rgb(CARD_ELEVATED))
            .border_1()
            .border_color(GLASS_BORDER)
            .cursor_pointer()
            .hover(|s| s.bg(rgb(CARD)).border_color(rgb(BRAND)))
            .on_click(cx.listener(|this, _, _, cx| {
                this.search_tab = DesktopSearchTab::More;
                cx.notify();
            }))
            .child(
                h_flex()
                    .items_center()
                    .gap_2()
                    .child(Icon::new(Lucide::Compass).small().text_color(rgb(DIM)))
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(rgb(INK))
                            .child("Explore more"),
                    )
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(DIM))
                            .child("· Streams, Soulseek & P2P relays"),
                    ),
            )
            .child(Icon::new(Lucide::ChevronRight).small().text_color(rgb(DIM)))
    }

    fn rank_library_matches(
        &self,
        trimmed: &str,
    ) -> (Vec<&AlbumTile>, Vec<&TrackRow>, Vec<&VideoTile>, Vec<&VideoTile>) {
        let mut albums: Vec<(&AlbumTile, f64)> = self
            .catalog
            .albums
            .iter()
            .filter_map(|a| {
                let s1 = crate::search_rank::text_relevance(trimmed, &a.album, &a.artist);
                let s2 = crate::search_rank::text_relevance(trimmed, &a.artist, &a.album) * 0.92;
                let s3 = crate::search_rank::text_relevance(trimmed, &a.title, &a.artist);
                let score = s1.max(s2).max(s3);
                (score >= 28.0).then_some((a, score))
            })
            .collect();
        albums.sort_by(|a, b| b.1.total_cmp(&a.1));

        let mut tracks: Vec<(&TrackRow, f64)> = self
            .catalog
            .tracks
            .iter()
            .filter_map(|t| {
                let sec = format!("{} {}", t.artist, t.album_title);
                let score = crate::search_rank::text_relevance(trimmed, &t.track_name, &sec);
                (score >= 30.0).then_some((t, score))
            })
            .collect();
        tracks.sort_by(|a, b| b.1.total_cmp(&a.1));

        let q_low = trimmed.to_lowercase();
        let mut ms: Vec<(&VideoTile, f64)> = self
            .catalog
            .movies
            .iter()
            .chain(self.catalog.series.iter())
            .filter_map(|v| {
                let imdb_hit = v
                    .imdb
                    .as_deref()
                    .is_some_and(|i| i.to_lowercase().contains(&q_low));
                let score = if imdb_hit {
                    110.0
                } else {
                    crate::search_rank::text_relevance(trimmed, &v.title, "")
                };
                (score >= 28.0).then_some((v, score))
            })
            .collect();
        ms.sort_by(|a, b| b.1.total_cmp(&a.1));

        let mut clips: Vec<(&VideoTile, f64)> = self
            .catalog
            .clips
            .iter()
            .filter_map(|v| {
                let score = crate::search_rank::text_relevance(trimmed, &v.title, "");
                (score >= 28.0).then_some((v, score))
            })
            .collect();
        clips.sort_by(|a, b| b.1.total_cmp(&a.1));

        (
            albums.into_iter().take(12).map(|(a, _)| a).collect(),
            tracks.into_iter().take(24).map(|(t, _)| t).collect(),
            ms.into_iter().take(12).map(|(v, _)| v).collect(),
            clips.into_iter().take(12).map(|(v, _)| v).collect(),
        )
    }

    fn rank_catalog_matches(&self, trimmed: &str) -> Vec<(&crate::external_api::CatalogBrowseItem, f64)> {
        let cat = &self.external_catalog;
        if !cat.search_query.eq_ignore_ascii_case(trimmed) {
            return Vec::new();
        }
        let mut scored: Vec<(&crate::external_api::CatalogBrowseItem, f64)> = cat
            .search_movies
            .iter()
            .chain(cat.search_series.iter())
            .enumerate()
            .map(|(idx, item)| {
                let yr = item.year.map(|y| y.to_string()).unwrap_or_default();
                let rel = crate::search_rank::text_relevance(trimmed, &item.title, &yr);
                let base_rel = if rel > 0.0 {
                    rel
                } else {
                    (30.0 - (idx as f64) * 2.0).max(14.0)
                };
                let pop = crate::search_rank::catalog_popularity_bonus(
                    (!item.rating.is_empty()).then_some(item.rating.as_str()),
                    !item.poster.is_empty(),
                    !item.backdrop.is_empty(),
                    item.year,
                    item.in_library,
                    item.saved_locally,
                );
                (item, base_rel + pop - (idx as f64) * 0.45)
            })
            .collect();
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored
    }

    fn rank_search_creators(&self, trimmed: &str) -> Vec<(DiscoverCreator, f64)> {
        if !self.search_video_browse_query.eq_ignore_ascii_case(trimmed) {
            return Vec::new();
        }
        let Some(browse) = self.search_video_browse.as_ref() else {
            return Vec::new();
        };
        let mut scored: Vec<(DiscoverCreator, f64)> = browse
            .creators
            .iter()
            .enumerate()
            .map(|(idx, c)| {
                let clean_handle = c.handle.trim_start_matches('@');
                let rel = crate::search_rank::text_relevance(trimmed, c.display_name(), clean_handle)
                    .max(crate::search_rank::text_relevance(trimmed, clean_handle, c.display_name()));
                let base_rel = if rel > 0.0 {
                    rel
                } else {
                    (28.0 - (idx as f64) * 2.0).max(12.0)
                };
                let followed = c.followed.unwrap_or(false)
                    || self.discover_creators.iter().any(|fc| {
                        fc.id == c.id
                            || (!fc.url.is_empty() && fc.url.eq_ignore_ascii_case(&c.url))
                    });
                let bonus = crate::search_rank::creator_popularity_bonus(
                    trimmed,
                    c.display_name(),
                    &c.handle,
                    c.subscriber_text.as_deref().unwrap_or(""),
                    c.verified,
                    !c.avatar.is_empty(),
                    followed,
                );
                (c.clone(), base_rel + bonus - (idx as f64) * 0.35)
            })
            .collect();
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored
    }

    fn rank_search_videos(&self, trimmed: &str) -> Vec<(DiscoverItem, f64)> {
        if !self.search_video_browse_query.eq_ignore_ascii_case(trimmed) {
            return Vec::new();
        }
        let Some(browse) = self.search_video_browse.as_ref() else {
            return Vec::new();
        };
        let mut scored: Vec<(DiscoverItem, f64)> = browse
            .items
            .iter()
            .enumerate()
            .map(|(idx, item)| {
                let rel = crate::search_rank::text_relevance(trimmed, &item.title, &item.creator_name);
                let base_rel = if rel > 0.0 {
                    rel
                } else {
                    (32.0 - (idx as f64) * 1.5).max(16.0)
                };
                let mut bonus = crate::search_rank::soundtrack_penalty(
                    trimmed,
                    &item.title,
                    &item.creator_name,
                );
                if !item.thumbnail.is_empty() {
                    bonus += 4.0;
                }
                if item.duration.unwrap_or(0) >= 60 {
                    bonus += 3.0;
                }
                if item.in_library {
                    bonus += 8.0;
                }
                (item.clone(), base_rel + bonus - (idx as f64) * 0.35)
            })
            .collect();
        scored.sort_by(|a, b| b.1.total_cmp(&a.1));
        scored
    }

    fn select_desktop_top_result(
        &self,
        trimmed: &str,
        matched_ms: &[&VideoTile],
        matched_albums: &[&AlbumTile],
        ranked_catalog: &[(&crate::external_api::CatalogBrowseItem, f64)],
        ranked_creators: &[(DiscoverCreator, f64)],
        ranked_videos: &[(DiscoverItem, f64)],
    ) -> Option<DesktopTopResult> {
        let mut best: Option<(f64, DesktopTopResult)> = None;
        let mut consider = |score: f64, cand: DesktopTopResult| {
            if best.as_ref().is_none_or(|(s, _)| score > *s) {
                best = Some((score, cand));
            }
        };

        if let Some(tile) = matched_ms.first() {
            let rel = crate::search_rank::text_relevance(trimmed, &tile.title, "");
            if rel >= 45.0 {
                consider(rel + 18.0, DesktopTopResult::LibraryVideo((*tile).clone()));
            }
        }
        if let Some(alb) = matched_albums.first() {
            let rel = crate::search_rank::text_relevance(trimmed, &alb.album, &alb.artist);
            if rel >= 45.0 {
                consider(rel + 16.0, DesktopTopResult::LibraryAlbum((*alb).clone()));
            }
        }
        if let Some((cat, score)) = ranked_catalog.first() {
            let yr = cat.year.map(|y| y.to_string()).unwrap_or_default();
            let rel = crate::search_rank::text_relevance(trimmed, &cat.title, &yr);
            if rel >= 40.0 {
                consider(*score, DesktopTopResult::Catalog((*cat).clone()));
            }
        }
        if let Some((creator, score)) = ranked_creators.first() {
            let clean_handle = creator.handle.trim_start_matches('@');
            let rel = crate::search_rank::text_relevance(trimmed, creator.display_name(), clean_handle)
                .max(crate::search_rank::text_relevance(trimmed, clean_handle, creator.display_name()));
            if rel >= 45.0 {
                consider(*score, DesktopTopResult::Creator(creator.clone()));
            }
        }
        if let Some((vid, score)) = ranked_videos.first() {
            let rel = crate::search_rank::text_relevance(trimmed, &vid.title, &vid.creator_name);
            if rel >= 45.0 {
                consider(*score, DesktopTopResult::Video(vid.clone()));
            }
        }
        best.map(|(_, r)| r)
    }

    fn render_search_did_you_mean(&self, suggestion: String, cx: &mut Context<Self>) -> impl IntoElement {
        let apply_q = suggestion.clone();
        h_flex()
            .id("search-did-you-mean")
            .items_center()
            .gap_2()
            .px_3p5()
            .py_2()
            .rounded(px(99.))
            .bg(rgb(CARD_ELEVATED))
            .border_1()
            .border_color(rgb(BRAND))
            .cursor_pointer()
            .hover(|s| s.bg(rgb(CARD)))
            .on_click(cx.listener(move |this, _, window, cx| {
                this.search_for_artist(apply_q.clone(), window, cx);
            }))
            .child(Icon::new(Lucide::Search).small().text_color(rgb(BRAND)))
            .child(div().text_sm().text_color(rgb(DIM)).child("Did you mean"))
            .child(
                div()
                    .text_sm()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(BRAND))
                    .child(suggestion),
            )
            .child(Icon::new(Lucide::ChevronRight).small().text_color(rgb(BRAND)))
    }

    fn render_search_top_result(&self, hero: DesktopTopResult, cx: &mut Context<Self>) -> Div {
        let (badge, title, subtitle, action_label) = match &hero {
            DesktopTopResult::LibraryVideo(tile) => {
                let kind = match tile.kind {
                    crate::catalog::VideoKind::Series => "In Your Library · TV",
                    crate::catalog::VideoKind::Movie => "In Your Library · Movie",
                    crate::catalog::VideoKind::Clip => "In Your Library · Clip",
                };
                (kind.to_string(), tile.title.clone(), tile.subtitle_line(format_bytes), "Open")
            }
            DesktopTopResult::LibraryAlbum(alb) => (
                "In Your Library · Album".to_string(),
                alb.album.clone(),
                alb.artist.clone(),
                "Open",
            ),
            DesktopTopResult::Catalog(cat) => {
                let kind = if cat.media_type == "series" { "TV Show" } else { "Movie" };
                let badge = if !cat.rating.is_empty() {
                    format!("{kind} · ★ {}", cat.rating)
                } else {
                    kind.to_string()
                };
                let sub = cat
                    .year
                    .map(|y| format!("{y} · {kind}"))
                    .unwrap_or_else(|| kind.to_string());
                let action = if cat.media_type == "series" { "Episodes" } else { "Open" };
                (badge, cat.title.clone(), sub, action)
            }
            DesktopTopResult::Creator(creator) => {
                let badge = if creator.verified {
                    format!("{} · Verified Creator", creator.source_label())
                } else {
                    format!("{} · Creator", creator.source_label())
                };
                let mut parts: Vec<String> = Vec::new();
                if !creator.handle.trim().is_empty() {
                    parts.push(creator.handle.trim().to_string());
                }
                if let Some(subs) = creator.subscriber_text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    parts.push(subs.to_string());
                }
                (
                    badge,
                    creator.display_name().to_string(),
                    parts.join(" · "),
                    "Open Channel",
                )
            }
            DesktopTopResult::Video(vid) => {
                let badge = vid.source_label().to_string();
                let dur = vid.duration.filter(|&d| d > 0).map(format_duration);
                let sub = match (!vid.creator_name.is_empty(), dur) {
                    (true, Some(d)) => format!("{} · {d}", vid.creator_name),
                    (true, None) => vid.creator_name.clone(),
                    (false, Some(d)) => d,
                    (false, None) => String::new(),
                };
                (badge, vid.title.clone(), sub, "Watch")
            }
        };

        let hero_avatar: Option<AnyElement> = match &hero {
            DesktopTopResult::Creator(creator) => {
                let img = self.discover_thumbs.get(&creator.avatar).cloned();
                Some(match img {
                    Some(image) => div()
                        .flex_none()
                        .size(px(52.))
                        .rounded(px(99.))
                        .overflow_hidden()
                        .border_1()
                        .border_color(GLASS_BORDER)
                        .child(gpui::img(image).size(px(52.)).object_fit(ObjectFit::Cover))
                        .into_any_element(),
                    None => div()
                        .flex_none()
                        .size(px(52.))
                        .rounded(px(99.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(GLASS_BORDER)
                        .flex()
                        .items_center()
                        .justify_center()
                        .text_base()
                        .font_weight(FontWeight::BOLD)
                        .text_color(rgb(PEARL))
                        .child(monogram(creator.display_name()))
                        .into_any_element(),
                })
            }
            _ => None,
        };

        let hero_click = hero.clone();
        v_flex()
            .gap_2()
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(BRAND))
                    .child("BEST MATCH"),
            )
            .child(
                h_flex()
                    .id("search-top-result-hero")
                    .justify_between()
                    .items_center()
                    .gap_4()
                    .p_4()
                    .rounded(px(14.))
                    .bg(rgb(CARD_ELEVATED))
                    .border_1()
                    .border_color(rgb(BRAND))
                    .cursor_pointer()
                    .on_click(cx.listener(move |this, _, window, cx| match &hero_click {
                        DesktopTopResult::LibraryVideo(tile) => {
                            this.open_detail(DetailView::Title(tile.key.clone()), cx);
                        }
                        DesktopTopResult::LibraryAlbum(alb) => {
                            this.open_detail(DetailView::Album(alb.key.clone()), cx);
                        }
                        DesktopTopResult::Catalog(cat) => {
                            this.open_catalog_title(cat.imdb_id.clone(), cat.media_type.clone(), cx);
                        }
                        DesktopTopResult::Creator(creator) => {
                            this.open_creator_channel(
                                creator.source.clone(),
                                creator.url.clone(),
                                creator.display_name().to_string(),
                                (!creator.id.is_empty()).then(|| creator.id.clone()),
                                cx,
                            );
                        }
                        DesktopTopResult::Video(vid) => {
                            this.open_external_video(
                                vid.url.clone(),
                                Some(vid.source.clone()),
                                false,
                                window,
                                cx,
                            );
                        }
                    }))
                    .when_some(hero_avatar, |row, av| row.child(av))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_1()
                            .child(
                                div()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(ACCENT))
                                    .child(badge),
                            )
                            .child(
                                div()
                                    .text_lg()
                                    .font_weight(FontWeight::BOLD)
                                    .truncate()
                                    .child(title),
                            )
                            .when(!subtitle.is_empty(), |col| {
                                col.child(div().text_sm().text_color(rgb(DIM)).truncate().child(subtitle))
                            }),
                    )
                    .child(
                        Button::new("search-top-result-cta")
                            .primary()
                            .small()
                            .label(action_label)
                            .on_click(cx.listener(move |this, _, window, cx| match &hero {
                                DesktopTopResult::LibraryVideo(tile) => {
                                    this.open_detail(DetailView::Title(tile.key.clone()), cx);
                                }
                                DesktopTopResult::LibraryAlbum(alb) => {
                                    this.open_detail(DetailView::Album(alb.key.clone()), cx);
                                }
                                DesktopTopResult::Catalog(cat) => {
                                    this.open_catalog_title(cat.imdb_id.clone(), cat.media_type.clone(), cx);
                                }
                                DesktopTopResult::Creator(creator) => {
                                    this.open_creator_channel(
                                        creator.source.clone(),
                                        creator.url.clone(),
                                        creator.display_name().to_string(),
                                        (!creator.id.is_empty()).then(|| creator.id.clone()),
                                        cx,
                                    );
                                }
                                DesktopTopResult::Video(vid) => {
                                    this.open_external_video(
                                        vid.url.clone(),
                                        Some(vid.source.clone()),
                                        false,
                                        window,
                                        cx,
                                    );
                                }
                            })),
                    ),
            )
    }

    fn render_search_creators_section(
        &self,
        creators: &[DiscoverCreator],
        limit: usize,
        show_see_all: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        v_flex()
            .gap_3()
            .pt_4()
            .border_t_1()
            .border_color(rgb(LINE))
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::BOLD)
                            .child(format!("Creators ({})", creators.len())),
                    )
                    .when(show_see_all && creators.len() > limit, |row| {
                        row.child(
                            Button::new("search-creators-see-all")
                                .ghost()
                                .small()
                                .label("See all ›")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.search_tab = DesktopSearchTab::Creators;
                                    cx.notify();
                                })),
                        )
                    }),
            )
            .child(
                v_flex()
                    .gap_2()
                    .children(creators.iter().take(limit).enumerate().map(|(idx, c)| {
                        let open_src = c.source.clone();
                        let open_url = c.url.clone();
                        let open_name = c.display_name().to_string();
                        let open_cid = (!c.id.is_empty()).then(|| c.id.clone());
                        let is_followed = c.followed.unwrap_or(false)
                            || self.discover_creators.iter().any(|fc| {
                                fc.id == c.id
                                    || (!fc.url.is_empty() && fc.url.eq_ignore_ascii_case(&c.url))
                            });
                        let follow_req = DiscoverFollowRequest {
                            url: c.url.clone(),
                            source: Some(c.source.clone()),
                            name: Some(c.display_name().to_string()),
                            handle: (!c.handle.is_empty()).then(|| c.handle.clone()),
                            channel_id: (!c.channel_id.is_empty()).then(|| c.channel_id.clone()),
                        };
                        let avatar_el: AnyElement = match self.discover_thumbs.get(&c.avatar).cloned() {
                            Some(image) => div()
                                .flex_none()
                                .size(px(40.))
                                .rounded(px(99.))
                                .overflow_hidden()
                                .border_1()
                                .border_color(GLASS_BORDER)
                                .child(gpui::img(image).size(px(40.)).object_fit(ObjectFit::Cover))
                                .into_any_element(),
                            None => div()
                                .flex_none()
                                .size(px(40.))
                                .rounded(px(99.))
                                .bg(rgb(CARD))
                                .border_1()
                                .border_color(GLASS_BORDER)
                                .flex()
                                .items_center()
                                .justify_center()
                                .text_sm()
                                .font_weight(FontWeight::BOLD)
                                .text_color(rgb(PEARL))
                                .child(monogram(c.display_name()))
                                .into_any_element(),
                        };
                        let mut meta_parts: Vec<String> = vec![c.source_label().to_string()];
                        if !c.handle.trim().is_empty() {
                            meta_parts.push(c.handle.trim().to_string());
                        }
                        if let Some(subs) = c.subscriber_text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                            meta_parts.push(subs.to_string());
                        }
                        let title_label = if c.verified {
                            format!("{} ✓", c.display_name())
                        } else {
                            c.display_name().to_string()
                        };
                        h_flex()
                            .id(SharedString::from(format!("search-creator-{idx}-{}", c.id)))
                            .items_center()
                            .justify_between()
                            .gap_3()
                            .px_3p5()
                            .py_2p5()
                            .rounded(px(12.))
                            .bg(rgb(CARD_ELEVATED))
                            .border_1()
                            .border_color(GLASS_BORDER)
                            .cursor_pointer()
                            .hover(|s| s.bg(rgb(CARD)).border_color(rgb(BRAND)))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_creator_channel(
                                    open_src.clone(),
                                    open_url.clone(),
                                    open_name.clone(),
                                    open_cid.clone(),
                                    cx,
                                );
                            }))
                            .child(
                                h_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .items_center()
                                    .gap_3()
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
                                                    .truncate()
                                                    .child(title_label),
                                            )
                                            .child(
                                                div()
                                                    .text_xs()
                                                    .text_color(rgb(DIM))
                                                    .truncate()
                                                    .child(meta_parts.join(" · ")),
                                            ),
                                    ),
                            )
                            .child(
                                Button::new(SharedString::from(format!("search-creator-follow-{idx}")))
                                    .ghost()
                                    .small()
                                    .label(if is_followed { "Following" } else { "Follow" })
                                    .disabled(is_followed)
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        cx.stop_propagation();
                                        this.follow_discover_creator(follow_req.clone(), false, cx);
                                    })),
                            )
                    })),
            )
    }

    fn render_search_top_videos_section(
        &self,
        rows: &[DiscoverItem],
        limit: usize,
        show_see_all: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        v_flex()
            .gap_3()
            .pt_4()
            .border_t_1()
            .border_color(rgb(LINE))
            .child(
                h_flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_base()
                            .font_weight(FontWeight::BOLD)
                            .child(format!("Videos ({})", rows.len())),
                    )
                    .when(show_see_all && rows.len() > limit, |row| {
                        row.child(
                            Button::new("search-videos-see-all")
                                .ghost()
                                .small()
                                .label("See all ›")
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.search_tab = DesktopSearchTab::Videos;
                                    cx.notify();
                                })),
                        )
                    }),
            )
            .child(self.render_odysee_peertube_results(rows.iter().take(limit).cloned().collect(), cx))
    }

    fn render_find_search_bar(&self) -> impl IntoElement {
        v_flex()
            .gap_3()
            .child(
                div()
                    .text_size(px(28.))
                    .font_weight(FontWeight::BOLD)
                    .text_color(rgb(PEARL))
                    .child("Find"),
            )
            .child(
                div()
                    .w_full()
                    .max_w(px(680.))
                    .rounded(px(99.))
                    .overflow_hidden()
                    .child(
                        Input::new(&self.search)
                            .prefix(Icon::new(Lucide::Search).text_color(rgb(DIM)))
                            .cleanable(true),
                    ),
            )
    }

    fn render_search_empty(&self, cx: &mut Context<Self>) -> AnyElement {
        let sample_artists: Vec<String> = self
            .catalog
            .artists
            .iter()
            .filter(|a| !a.name.is_empty() && a.name != "Unknown artist")
            .take(8)
            .map(|a| a.name.clone())
            .collect();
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

        column()
            .pt(px(62.))
            .pb_24()
            .gap_6()
            .child(self.render_find_search_bar())
            .when(!sample_artists.is_empty(), |this| {
                this.child(
                    h_flex()
                        .gap_2()
                        .flex_wrap()
                        .children(sample_artists.into_iter().enumerate().map(|(idx, name)| {
                            let pick = name.clone();
                            div()
                                .id(SharedString::from(format!("search-sample-artist-{idx}")))
                                .px_3()
                                .py_1p5()
                                .rounded(px(99.))
                                .bg(hsla(0., 0., 1., 0.06))
                                .border_1()
                                .border_color(GLASS_BORDER)
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgb(INK))
                                .cursor_pointer()
                                .hover(|s| s.bg(hsla(0., 0., 1., 0.12)))
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.search_for_artist(pick.clone(), window, cx);
                                }))
                                .child(name)
                        })),
                )
            })
            .when(!movies.is_empty(), |this| {
                this.child(self.render_cinema_browse_rail("Trending Movies", "find-tr-mov", &movies, cx))
            })
            .when(!series.is_empty(), |this| {
                this.child(self.render_cinema_browse_rail("Popular TV Shows", "find-pop-tv", &series, cx))
            })
            .into_any_element()
    }

    fn render_search_link_cards(
        &self,
        web_link: Option<String>,
        is_pt_link: bool,
        trimmed: &str,
        cx: &mut Context<Self>,
    ) -> Div {
        let link_str = trimmed.to_string();
        v_flex()
            .gap_3()
            .when_some(web_link, |this, target| {
                let detected_source = detect_direct_video_url(&target);
                let heading = match detected_source {
                    Some(src) => format!("{} video link", discover_source_label(src)),
                    None => "Web or media link".to_string(),
                };
                let watch_source = detected_source.map(str::to_string);
                let target_watch = target.clone();
                let target_click = target.clone();
                this.child(
                    h_flex()
                        .justify_between()
                        .items_center()
                        .gap_3()
                        .p_4()
                        .rounded(px(12.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap_0p5()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(heading))
                                .child(div().text_xs().text_color(rgb(DIM)).truncate().child(target)),
                        )
                        .child(
                            h_flex()
                                .items_center()
                                .gap_2()
                                .child(
                                    Button::new("search-watch-web-link")
                                        .primary()
                                        .small()
                                        .icon(Icon::new(Lucide::Play))
                                        .label("Watch video")
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.open_external_video(
                                                target_watch.clone(),
                                                watch_source.clone(),
                                                false,
                                                window,
                                                cx,
                                            );
                                        })),
                                )
                                .child(
                                    Button::new("search-identify-web-link")
                                        .ghost()
                                        .small()
                                        .icon(Icon::new(Lucide::Plus))
                                        .label("Add to library")
                                        .on_click(cx.listener(move |this, _, window, cx| {
                                            this.search.update(cx, |inp, cx| inp.set_value("", window, cx));
                                            this.open_add_modal_with_url(target_click.clone(), window, cx);
                                        })),
                                ),
                        ),
                )
            })
            .when(is_pt_link, |this| {
                let u1 = link_str.clone();
                this.child(
                    h_flex()
                        .justify_between()
                        .items_center()
                        .p_4()
                        .rounded(px(12.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .gap_0p5()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child("PearTube link or channel key"))
                                .child(div().text_xs().text_color(rgb(DIM)).truncate().child(link_str)),
                        )
                        .child(
                            Button::new("search-open-link")
                                .primary()
                                .small()
                                .label("Add to library")
                                .on_click(cx.listener(move |this, _, window, cx| {
                                    this.search.update(cx, |inp, cx| inp.set_value("", window, cx));
                                    this.open_uri_or_key(u1.clone(), cx);
                                })),
                        ),
                )
            })
    }

    fn render_search_library_ranked(
        &self,
        trimmed: &str,
        matched_albums: &[&AlbumTile],
        matched_tracks: &[&TrackRow],
        matched_ms: &[&VideoTile],
        matched_clips: &[&VideoTile],
        cx: &mut Context<Self>,
    ) -> Div {
        let any_local = !matched_albums.is_empty()
            || !matched_tracks.is_empty()
            || !matched_ms.is_empty()
            || !matched_clips.is_empty();

        v_flex()
            .gap_4()
            .child(div().text_lg().font_weight(FontWeight::BOLD).child("In your library"))
            .when(!any_local, |this| {
                this.child(div().text_sm().text_color(rgb(DIM)).child("Nothing in your library matches that search."))
            })
            .when(!matched_albums.is_empty(), |this| {
                this.child(self.render_search_library_albums(matched_albums, cx))
            })
            .when(!matched_tracks.is_empty(), |this| {
                this.child(self.render_search_library_tracks(trimmed, matched_tracks, cx))
            })
            .when(!matched_ms.is_empty(), |this| {
                this.child(self.render_search_library_videos("Movies and series", "srch-ms", matched_ms, false, cx))
            })
            .when(!matched_clips.is_empty(), |this| {
                this.child(self.render_search_library_videos("Clips", "srch-clip", matched_clips, true, cx))
            })
    }

    fn render_search_library_albums(&self, albums: &[&AlbumTile], cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child("Albums"))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(albums.iter().map(|alb| {
                        let ak = alb.key.clone();
                        v_flex()
                            .id(SharedString::from(format!("srch-alb-{}", alb.key)))
                            .w(px(136.))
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
                                136.,
                            ))
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(alb.album.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(alb.artist.clone()))
                    })),
            )
    }

    fn render_search_library_tracks(&self, trimmed: &str, tracks: &[&TrackRow], cx: &mut Context<Self>) -> Div {
        let track_items: std::sync::Arc<[TrackItem]> = tracks
            .iter()
            .map(|r| TrackItem::from_track_row(r))
            .collect::<Vec<_>>()
            .into();
        let search_src = format!("Search: {trimmed}");
        v_flex()
            .gap_2()
            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child("Tracks"))
            .child(
                v_flex()
                    .border_t_1()
                    .border_color(rgb(LINE))
                    .children(tracks.iter().enumerate().map(|(idx, row)| {
                        let list = std::sync::Arc::clone(&track_items);
                        let src = search_src.clone();
                        h_flex()
                            .id(SharedString::from(format!("srch-trk-{idx}-{}", row.entry.key)))
                            .items_center()
                            .gap_3()
                            .px_2()
                            .py_2()
                            .border_b_1()
                            .border_color(hsla(0., 0., 1., 0.05))
                            .cursor_pointer()
                            .hover(|s| s.bg(hsla(0., 0., 1., 0.03)))
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.play_music_list(list.to_vec(), idx, src.clone(), None, window, cx);
                            }))
                            .child(album_sleeve_with_cover(
                                row.hue,
                                row.seed,
                                &row.monogram,
                                self.album_cover(&row.artist, &row.album_title),
                                34.,
                            ))
                            .child(
                                v_flex()
                                    .flex_1()
                                    .min_w_0()
                                    .child(div().text_sm().font_weight(FontWeight::MEDIUM).truncate().child(row.track_name.clone()))
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(DIM))
                                            .truncate()
                                            .child(format!("{} · {}", row.artist, row.album_title)),
                                    ),
                            )
                            .child(div().text_xs().text_color(rgb(DIM)).child(format_bytes(row.entry.size)))
                    })),
            )
    }

    fn render_search_library_videos(
        &self,
        heading: &'static str,
        prefix: &'static str,
        tiles: &[&VideoTile],
        is_clip: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let card_w = if is_clip { 200. } else { 136. };
        v_flex()
            .gap_2()
            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child(heading))
            .child(
                h_flex()
                    .gap_4()
                    .flex_wrap()
                    .children(tiles.iter().map(|tile| {
                        let tk = tile.key.clone();
                        let sub = tile.subtitle_line(format_bytes);
                        let art = if is_clip {
                            video_art(&tile.title, Some("Clip"), 200., 112.).into_any_element()
                        } else {
                            video_art_with_poster(
                                &tile.title,
                                Some(match tile.kind {
                                    crate::catalog::VideoKind::Series => "Series",
                                    crate::catalog::VideoKind::Movie => "Film",
                                    crate::catalog::VideoKind::Clip => "Clip",
                                }),
                                self.video_poster_image(tile),
                                136.,
                                200.,
                            )
                            .into_any_element()
                        };
                        v_flex()
                            .id(SharedString::from(format!("{prefix}-{}", tile.key)))
                            .w(px(card_w))
                            .gap_1p5()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_detail(DetailView::Title(tk.clone()), cx);
                            }))
                            .child(art)
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(tile.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
                    })),
            )
    }

    fn render_unified_streams_section(&self, typed: &str, cx: &mut Context<Self>) -> Div {
        let u = &self.unified_search;
        let asked = u.query == typed;
        let q_click = typed.to_string();

        v_flex()
            .gap_3()
            .pt_4()
            .border_t_1()
            .border_color(rgb(LINE))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .child(
                        v_flex()
                            .gap_0p5()
                            .child(div().text_base().font_weight(FontWeight::BOLD).child("Streams & Magnets"))
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(DIM))
                                    .child("PearTube P2P streams, P2P magnet index, and configured indexers."),
                            ),
                    )
                    .child(
                        Button::new("search-unified-ask")
                            .small()
                            .ghost()
                            .disabled(u.busy && asked)
                            .label(if u.busy && asked { "Searching…" } else { "Search streams" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.search_unified_external(q_click.clone(), cx);
                            })),
                    ),
            )
            .when(asked && u.busy && u.result.is_none(), |col| {
                col.child(
                    h_flex()
                        .items_center()
                        .gap_2()
                        .py_2()
                        .child(Spinner::new().small().color(rgb(BRAND).into()))
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(DIM))
                                .child("Searching PearTube, P2P magnet index, and configured indexers…"),
                        ),
                )
            })
            .when(asked, |col| {
                col.when_some(u.error.clone(), |c, err| {
                    c.child(div().text_xs().text_color(rgb(DANGER)).child(err))
                })
                .when_some(u.notice.clone(), |c, msg| {
                    c.child(div().text_xs().text_color(rgb(ACCENT)).child(msg))
                })
            })
            .when_some(asked.then_some(u.result.as_ref()).flatten(), |col, res| {
                self.render_unified_streams_results(col, res, cx)
            })
    }

    fn render_unified_streams_results(
        &self,
        col: Div,
        res: &ExternalSearchResult,
        cx: &mut Context<Self>,
    ) -> Div {
        let pt_rows = collect_peartube_source_rows(res);
        let any_pt = !pt_rows.is_empty();
        let any_ext = !res.candidates.is_empty();
        let counts_line = format_counts_summary(&res.counts);
        let warn_line = format_search_warnings(res);

        col.when_some(counts_line, |c, line| {
            c.child(div().text_xs().text_color(rgb(DIM)).child(line))
        })
        .when_some(warn_line, |c, msg| {
            c.child(div().text_xs().text_color(rgb(WARN)).child(format!("Warnings: {msg}")))
        })
        .when(any_pt, |c| {
            c.child(
                v_flex()
                    .gap_2()
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(ACCENT)).child("PEARTUBE NETWORK"))
                    .children(pt_rows.iter().enumerate().map(|(i, item)| self.render_unified_peartube_row(i, item, cx))),
            )
        })
        .when(any_ext, |c| {
            c.child(
                v_flex()
                    .gap_2()
                    .child(div().text_xs().font_weight(FontWeight::BOLD).text_color(rgb(DIM)).child("STREAMS & MAGNETS"))
                    .children(res.candidates.iter().take(24).enumerate().map(|(i, cand)| {
                        self.render_unified_candidate_row(i, cand, res.home_relay_configured, cx)
                    })),
            )
        })
        .when(!any_pt && !any_ext, |c| {
            c.child(
                div()
                    .text_xs()
                    .text_color(rgb(DIM))
                    .child("No streams or magnets matched yet. PearTube's P2P magnet index and embedded BitTorrent engine are built in — add an indexer in Settings for more releases."),
            )
        })
    }

    fn render_unified_peartube_row(
        &self,
        idx: usize,
        item: &PearTubeSourceItem,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        match item {
            PearTubeSourceItem::Library(lib) => {
                let lib_clone = (**lib).clone();
                let meta = format!(
                    "{} · {}",
                    format_bytes(lib.size),
                    if lib.local { "Saved locally" } else { "Followed channel" }
                );
                h_flex()
                    .id(SharedString::from(format!("uni-pt-lib-{idx}")))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(lib.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).child(meta)),
                    )
                    .child(
                        Button::new(SharedString::from(format!("uni-pt-lib-play-{idx}")))
                            .primary()
                            .small()
                            .icon(Icon::new(Lucide::Play))
                            .label("Play")
                            .on_click(cx.listener(move |this, _, window, cx| {
                                if let Some(client) = this.api_client() {
                                    let entry = lib_clone.clone().into_entry(&client);
                                    this.activate_entry(entry, None, window, cx);
                                }
                            })),
                    )
                    .into_any_element()
            }
            PearTubeSourceItem::Global(hit) => {
                let uri = hit.magnet_url.clone();
                let meta = format!(
                    "{} · {}",
                    format_bytes(hit.size),
                    plural(hit.relays as usize, "relay", "relays")
                );
                h_flex()
                    .id(SharedString::from(format!("uni-pt-glob-{idx}")))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(hit.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).child(meta)),
                    )
                    .child(
                        Button::new(SharedString::from(format!("uni-pt-glob-play-{idx}")))
                            .primary()
                            .small()
                            .label("Play P2P")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_uri_or_key(uri.clone(), cx);
                            })),
                    )
                    .into_any_element()
            }
        }
    }

    fn render_unified_candidate_row(
        &self,
        idx: usize,
        cand: &ExternalCandidate,
        home_relay_configured: bool,
        cx: &mut Context<Self>,
    ) -> impl IntoElement + use<> {
        let detail_line = format_candidate_detail_line(cand);
        let unplayable = !cand.is_playable();
        let border_col = if cand.cached && !unplayable {
            hsla(150. / 360., 0.65, 0.45, 0.35)
        } else if is_p2p_magnet_candidate(cand) && !unplayable {
            hsla(256. / 360., 0.8, 0.65, 0.30)
        } else {
            rgb(LINE).into()
        };

        v_flex()
            .id(SharedString::from(format!("uni-cand-{idx}")))
            .gap_2()
            .p_3()
            .rounded(px(12.))
            .bg(if unplayable { rgb(BG) } else { rgb(CARD) })
            .border_1()
            .border_color(border_col)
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
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(if unplayable { rgb(DIM) } else { rgb(INK) })
                                    .truncate()
                                    .child(cand.title.clone()),
                            )
                            .child(render_candidate_badges(cand))
                            .when(!detail_line.is_empty(), |col| {
                                col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(detail_line))
                            }),
                    )
                    .child(self.render_unified_candidate_actions(idx, cand, home_relay_configured, cx)),
            )
    }

    fn render_unified_candidate_actions(
        &self,
        idx: usize,
        cand: &ExternalCandidate,
        home_relay_configured: bool,
        cx: &mut Context<Self>,
    ) -> Div {
        let u = &self.unified_search;
        let is_resolving = u.resolving_id.as_deref() == Some(cand.id.as_str());
        let is_saving = u.saving_id.as_deref() == Some(cand.id.as_str());
        let any_resolving = u.resolving_id.is_some();
        let any_saving = u.saving_id.is_some();
        let allow_local = u.local_fallback_id.as_deref() == Some(cand.id.as_str());
        let unplayable = !cand.is_playable();
        let cand_play = cand.clone();
        let cand_save = cand.clone();
        let cand_local = cand.clone();
        let target = if home_relay_configured { "relay" } else { "local" };

        h_flex()
            .items_center()
            .gap_1p5()
            .child(
                Button::new(SharedString::from(format!("uni-cand-play-{idx}")))
                    .primary()
                    .small()
                    .disabled(any_resolving || unplayable)
                    .icon(Icon::new(Lucide::Play))
                    .label(if is_resolving { "Opening…" } else { "Play" })
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.play_unified_candidate(cand_play.clone(), window, cx);
                    })),
            )
            .child(
                Button::new(SharedString::from(format!("uni-cand-save-{idx}")))
                    .ghost()
                    .small()
                    .disabled(is_saving || any_saving || unplayable)
                    .icon(Icon::new(Lucide::Download))
                    .label(if is_saving {
                        "Saving…"
                    } else if home_relay_configured {
                        "Save to Home Relay"
                    } else {
                        "Save to PearTube"
                    })
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.save_unified_candidate(cand_save.clone(), target, cx);
                    })),
            )
            .when(allow_local, |btns| {
                btns.child(
                    Button::new(SharedString::from(format!("uni-cand-local-{idx}")))
                        .primary()
                        .small()
                        .disabled(is_saving || any_saving)
                        .label("Save locally")
                        .on_click(cx.listener(move |this, _, _, cx| {
                            this.save_unified_candidate(cand_local.clone(), "local", cx);
                        })),
                )
            })
    }

    fn render_sources_section(&self, typed: &str, ask_query: String, cx: &mut Context<Self>) -> impl IntoElement {
        let s = &self.source_search;
        let asked = s.query == typed;
        let result = if asked { s.result.as_ref() } else { None };
        let ask_both = ask_query.clone();

        let soulseek_groups = result
            .filter(|_| s.enabled.contains("soulseek"))
            .map(|r| group_soulseek_candidates(&r.soulseek))
            .unwrap_or_default();
        let youtube_rows = result
            .filter(|_| s.enabled.contains("youtube"))
            .map(|r| r.youtube.clone())
            .unwrap_or_default();
        let soundcloud_rows = result
            .filter(|_| s.enabled.contains("soundcloud"))
            .map(|r| r.soundcloud.clone())
            .unwrap_or_default();
        let rumble_rows = result
            .filter(|_| s.enabled.contains("rumble"))
            .map(|r| r.rumble.clone())
            .unwrap_or_default();
        let browse_matched = self.search_video_browse_query == typed;
        let odysee_peertube_rows: Vec<DiscoverItem> = if browse_matched {
            self.search_video_browse
                .as_ref()
                .map(|b| b.items.clone())
                .unwrap_or_default()
        } else {
            Vec::new()
        };
        let source_errors: Vec<(String, String)> = result
            .map(|r| {
                ALL_SOURCES
                    .iter()
                    .filter_map(|(id, label)| {
                        if !s.enabled.contains(*id) {
                            return None;
                        }
                        r.errors.get(*id).map(|msg| ((*label).to_string(), msg.clone()))
                    })
                    .collect()
            })
            .unwrap_or_default();
        let any_hits = !soulseek_groups.is_empty()
            || !youtube_rows.is_empty()
            || !soundcloud_rows.is_empty()
            || !rumble_rows.is_empty()
            || !odysee_peertube_rows.is_empty();
        let still_busy = s.busy || (browse_matched && self.search_video_browse_loading);

        let note: Option<String> = if !asked && !browse_matched {
            Some("Press Enter or choose Ask your sources to search Soulseek, YouTube, SoundCloud, Rumble, Odysee, and PeerTube.".into())
        } else if let Some(err) = &s.error {
            Some(err.to_string())
        } else if still_busy && !any_hits {
            Some("Asking your sources…".into())
        } else if !still_busy && !any_hits && source_errors.is_empty() {
            Some("No matches found on the selected sources.".into())
        } else {
            None
        };

        let downloads_panel = self.render_downloads_panel("src-job", cx);

        v_flex()
            .gap_3()
            .when_some(downloads_panel, |this, panel| this.child(panel))
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).child("From your sources"))
                    .child(
                        Button::new("search-ask-sources")
                            .small()
                            .primary()
                            .disabled(still_busy && (asked || browse_matched))
                            .label(if still_busy && (asked || browse_matched) { "Asking…" } else { "Ask your sources" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.search_global(ask_both.clone(), cx);
                                this.search_sources(ask_both.clone(), cx);
                                this.search_discover_videos(ask_both.clone(), cx);
                                this.search_external_catalog(ask_both.clone(), cx);
                                this.search_unified_external(ask_both.clone(), cx);
                            })),
                    ),
            )
            .child(self.render_source_chips(asked, result, cx))
            .when_some(note, |this, n| this.child(div().text_sm().text_color(rgb(DIM)).child(n)))
            .when(!source_errors.is_empty(), |this| {
                this.child(self.render_source_errors(source_errors, cx))
            })
            .when(!soulseek_groups.is_empty(), |this| {
                this.child(self.render_soulseek_results(soulseek_groups, cx))
            })
            .when(!youtube_rows.is_empty(), |this| {
                this.child(self.render_youtube_results(youtube_rows, cx))
            })
            .when(!soundcloud_rows.is_empty(), |this| {
                this.child(self.render_soundcloud_results(soundcloud_rows, cx))
            })
            .when(!rumble_rows.is_empty(), |this| {
                this.child(self.render_rumble_results(rumble_rows, cx))
            })
            .when(!odysee_peertube_rows.is_empty(), |this| {
                this.child(self.render_odysee_peertube_results(odysee_peertube_rows, cx))
            })
    }

    fn render_source_chips(
        &self,
        asked: bool,
        result: Option<&crate::api::SourceSearchResult>,
        cx: &mut Context<Self>,
    ) -> Div {
        let s = &self.source_search;
        h_flex()
            .gap_1p5()
            .flex_wrap()
            .children(ALL_SOURCES.iter().map(|(id, label)| {
                let on = s.enabled.contains(*id);
                let count = result.map(|r| r.count_for(id)).unwrap_or(0);
                let chip_text = if asked && count > 0 {
                    format!("{label} ({count})")
                } else {
                    (*label).to_string()
                };
                let toggle_id = (*id).to_string();
                div()
                    .id(SharedString::from(format!("source-chip-{id}")))
                    .px_2p5()
                    .py_1()
                    .rounded(px(99.))
                    .bg(if on { rgb(CARD_ELEVATED) } else { rgb(CARD) })
                    .border_1()
                    .border_color(if on { rgb(BRAND) } else { rgb(LINE) })
                    .text_xs()
                    .font_weight(if on { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
                    .text_color(if on { rgb(INK) } else { rgb(DIM) })
                    .cursor_pointer()
                    .hover(|st| st.bg(rgb(CARD_ELEVATED)))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.toggle_source_chip(toggle_id.clone(), cx);
                    }))
                    .child(chip_text)
            }))
    }

    fn render_source_errors(&self, source_errors: Vec<(String, String)>, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_1p5()
            .children(source_errors.into_iter().enumerate().map(|(idx, (src, msg))| {
                let is_slsk_unconfigured =
                    src == "Soulseek" && msg.to_ascii_lowercase().contains("not configured");
                h_flex()
                    .id(SharedString::from(format!("source-err-{idx}")))
                    .justify_between()
                    .items_center()
                    .gap_2()
                    .px_3()
                    .py_2()
                    .rounded(px(10.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_xs()
                            .text_color(rgb(DIM))
                            .child(format!("{src}: {msg}")),
                    )
                    .when(is_slsk_unconfigured, |row| {
                        row.child(
                            Button::new("source-err-open-settings")
                                .ghost()
                                .small()
                                .label("Settings")
                                .on_click(cx.listener(|this, _, window, cx| {
                                    this.open_settings(window, cx);
                                })),
                        )
                    })
            }))
    }

    fn render_soulseek_results(&self, soulseek_groups: Vec<SoulseekAlbumGroup>, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child("SOULSEEK"))
            .children(soulseek_groups.into_iter().take(20).enumerate().map(|(idx, grp)| {
                let peer_save = grp.peer.clone();
                let peer_browse = grp.peer.clone();
                let files = grp.files.clone();
                let save_title = grp.title.clone();
                let (btn_label, btn_disabled) =
                    soulseek_save_button_state(self.matching_soulseek_job(&grp.peer, &grp.title));
                let readiness = if grp.slots && grp.queue == 0 {
                    "Ready".to_string()
                } else if grp.queue > 0 {
                    format!("Queue {}", grp.queue)
                } else {
                    "Busy".to_string()
                };
                let meta = format!(
                    "{} · {} · {} · {} · {readiness}",
                    grp.peer,
                    plural(grp.files.len(), "track", "tracks"),
                    format_bytes(grp.total_size),
                    grp.format_label
                );
                h_flex()
                    .id(SharedString::from(format!("slsk-grp-{idx}-{}", grp.peer)))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(grp.title.clone()))
                            .child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta)),
                    )
                    .child(
                        h_flex()
                            .gap_1p5()
                            .child(
                                Button::new(SharedString::from(format!("slsk-shelf-{idx}")))
                                    .ghost()
                                    .small()
                                    .label("Browse shelf")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.open_shelf(peer_browse.clone(), false, cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("slsk-save-{idx}")))
                                    .primary()
                                    .small()
                                    .disabled(btn_disabled)
                                    .label(btn_label)
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.mirror_soulseek_files(
                                            peer_save.clone(),
                                            files.clone(),
                                            Some(save_title.clone()),
                                            cx,
                                        );
                                    })),
                            ),
                    )
            }))
    }

    fn render_youtube_results(&self, youtube_rows: Vec<YoutubeCandidate>, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child("YOUTUBE"))
            .children(youtube_rows.into_iter().take(15).enumerate().map(|(idx, cand)| {
                let save_cand = cand.clone();
                let watch_url = if !cand.url.trim().is_empty() {
                    cand.url.clone()
                } else {
                    format!("https://www.youtube.com/watch?v={}", cand.video_id)
                };
                let title_url = watch_url.clone();
                let ch_name = cand.channel.clone().filter(|s| !s.trim().is_empty());
                let ch_url = cand
                    .channel_url
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        cand.channel_id
                            .as_deref()
                            .filter(|s| s.starts_with("UC"))
                            .map(|id| format!("https://www.youtube.com/channel/{id}"))
                    })
                    .unwrap_or_else(|| watch_url.clone());
                let ch_id = cand.channel_id.clone().filter(|s| !s.trim().is_empty());
                let mut detail_parts: Vec<String> = Vec::new();
                if let Some(len) = cand.length {
                    detail_parts.push(format_duration(len));
                }
                if let Some(br) = cand.bitrate {
                    detail_parts.push(format!("AAC {br}k"));
                }
                let detail_meta = detail_parts.join(" · ");
                h_flex()
                    .id(SharedString::from(format!("yt-row-{idx}-{}", cand.video_id)))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        v_flex()
                            .id(SharedString::from(format!("yt-open-{idx}")))
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_external_video(
                                    title_url.clone(),
                                    Some("youtube".to_string()),
                                    false,
                                    window,
                                    cx,
                                );
                            }))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .truncate()
                                    .hover(|s| s.text_color(rgb(BRAND_HOVER)))
                                    .child(cand.title.clone()),
                            )
                            .when(ch_name.is_some() || !detail_meta.is_empty(), |col| {
                                col.child(
                                    h_flex()
                                        .items_center()
                                        .gap_1p5()
                                        .min_w_0()
                                        .when_some(ch_name, |row, creator| {
                                            let open_name = creator.clone();
                                            let open_url = ch_url.clone();
                                            let open_cid = ch_id.clone();
                                            row.child(
                                                div()
                                                    .id(SharedString::from(format!("yt-ch-{idx}")))
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(rgb(DIM))
                                                    .truncate()
                                                    .cursor_pointer()
                                                    .hover(|s| s.text_color(rgb(BRAND)))
                                                    .on_click(cx.listener(move |this, _, _, cx| {
                                                        cx.stop_propagation();
                                                        this.open_creator_channel(
                                                            "youtube".to_string(),
                                                            open_url.clone(),
                                                            open_name.clone(),
                                                            open_cid.clone(),
                                                            cx,
                                                        );
                                                    }))
                                                    .child(creator),
                                            )
                                        })
                                        .when(!detail_meta.is_empty(), |row| {
                                            row.child(
                                                div()
                                                    .text_xs()
                                                    .text_color(rgb(DIM))
                                                    .truncate()
                                                    .child(format!("· {detail_meta}")),
                                            )
                                        }),
                                )
                            }),
                    )
                    .child(
                        h_flex()
                            .gap_1p5()
                            .child(
                                Button::new(SharedString::from(format!("yt-watch-{idx}")))
                                    .primary()
                                    .small()
                                    .icon(Icon::new(Lucide::Play))
                                    .label("Watch")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.open_external_video(
                                            watch_url.clone(),
                                            Some("youtube".to_string()),
                                            false,
                                            window,
                                            cx,
                                        );
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("yt-save-{idx}")))
                                    .ghost()
                                    .small()
                                    .label("Save")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.mirror_youtube_candidate(save_cand.clone(), cx);
                                    })),
                            ),
                    )
            }))
    }

    fn render_soundcloud_results(&self, soundcloud_rows: Vec<SoundcloudCandidate>, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child("SOUNDCLOUD"))
            .children(soundcloud_rows.into_iter().take(15).enumerate().map(|(idx, cand)| {
                let save_cand = cand.clone();
                let mut parts: Vec<String> = Vec::new();
                if let Some(artist) = &cand.artist {
                    parts.push(artist.clone());
                }
                if let Some(len) = cand.length {
                    parts.push(format_duration(len));
                }
                let meta = parts.join(" · ");
                h_flex()
                    .id(SharedString::from(format!("sc-row-{idx}")))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        v_flex()
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(cand.title.clone()))
                            .when(!meta.is_empty(), |col| {
                                col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(meta))
                            }),
                    )
                    .child(
                        Button::new(SharedString::from(format!("sc-save-{idx}")))
                            .primary()
                            .small()
                            .label("Save track")
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.mirror_soundcloud_candidate(save_cand.clone(), cx);
                            })),
                    )
            }))
    }

    fn render_rumble_results(&self, rumble_rows: Vec<RumbleCandidate>, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(div().text_xs().font_weight(FontWeight::SEMIBOLD).text_color(rgb(DIM)).child("RUMBLE"))
            .children(rumble_rows.into_iter().take(15).enumerate().map(|(idx, cand)| {
                let save_vid = cand.clone();
                let save_aud = cand.clone();
                let watch_url = cand.url.clone();
                let title_url = cand.url.clone();
                let ch_name = cand.channel.clone().filter(|s| !s.trim().is_empty());
                let ch_url = cand
                    .channel_url
                    .clone()
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| {
                        ch_name.as_deref().and_then(|name| {
                            let slug: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').collect();
                            (!slug.is_empty()).then(|| format!("https://rumble.com/c/{slug}"))
                        })
                    });
                let ch_id = cand.channel_id.clone().filter(|s| !s.trim().is_empty());
                let dur_meta = cand.length.map(format_duration);
                h_flex()
                    .id(SharedString::from(format!("rm-row-{idx}")))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        v_flex()
                            .id(SharedString::from(format!("rm-open-{idx}")))
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_external_video(
                                    title_url.clone(),
                                    Some("rumble".to_string()),
                                    false,
                                    window,
                                    cx,
                                );
                            }))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .truncate()
                                    .hover(|s| s.text_color(rgb(BRAND_HOVER)))
                                    .child(cand.title.clone()),
                            )
                            .when(ch_name.is_some() || dur_meta.is_some(), |col| {
                                col.child(
                                    h_flex()
                                        .items_center()
                                        .gap_1p5()
                                        .min_w_0()
                                        .when_some(ch_name, |row, creator| {
                                            let open_name = creator.clone();
                                            let open_url = ch_url.clone();
                                            let open_cid = ch_id.clone();
                                            row.child(
                                                div()
                                                    .id(SharedString::from(format!("rm-ch-{idx}")))
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
                                                    .text_color(rgb(DIM))
                                                    .truncate()
                                                    .when_some(open_url, |el, url| {
                                                        el.cursor_pointer()
                                                            .hover(|s| s.text_color(rgb(BRAND)))
                                                            .on_click(cx.listener(move |this, _, _, cx| {
                                                                cx.stop_propagation();
                                                                this.open_creator_channel(
                                                                    "rumble".to_string(),
                                                                    url.clone(),
                                                                    open_name.clone(),
                                                                    open_cid.clone(),
                                                                    cx,
                                                                );
                                                            }))
                                                    })
                                                    .child(creator),
                                            )
                                        })
                                        .when_some(dur_meta, |row, dur| {
                                            row.child(
                                                div()
                                                    .text_xs()
                                                    .text_color(rgb(DIM))
                                                    .child(format!("· {dur}")),
                                            )
                                        }),
                                )
                            }),
                    )
                    .child(
                        h_flex()
                            .gap_1p5()
                            .child(
                                Button::new(SharedString::from(format!("rm-watch-{idx}")))
                                    .primary()
                                    .small()
                                    .icon(Icon::new(Lucide::Play))
                                    .label("Watch")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.open_external_video(
                                            watch_url.clone(),
                                            Some("rumble".to_string()),
                                            false,
                                            window,
                                            cx,
                                        );
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("rm-save-vid-{idx}")))
                                    .ghost()
                                    .small()
                                    .label("Save")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.mirror_rumble_candidate(save_vid.clone(), false, cx);
                                    })),
                            )
                            .child(
                                Button::new(SharedString::from(format!("rm-save-aud-{idx}")))
                                    .ghost()
                                    .small()
                                    .label("Audio")
                                    .on_click(cx.listener(move |this, _, _, cx| {
                                        this.mirror_rumble_candidate(save_aud.clone(), true, cx);
                                    })),
                            ),
                    )
            }))
    }

    fn render_odysee_peertube_results(&self, rows: Vec<DiscoverItem>, cx: &mut Context<Self>) -> Div {
        v_flex()
            .gap_2()
            .child(
                div()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(rgb(DIM))
                    .child("VIDEOS"),
            )
            .children(rows.into_iter().take(15).enumerate().map(|(idx, item)| {
                let watch_url = item.url.clone();
                let watch_src = Some(item.source.clone());
                let title_url = item.url.clone();
                let title_src = Some(item.source.clone());
                let save_item = item.clone();
                let status = self.discover_item_status(&item);
                let src_label = item.source_label();
                let ch_source = item.source.clone();
                let ch_url = item.creator_url.clone();
                let ch_id = (!item.creator_id.trim().is_empty()).then(|| item.creator_id.clone());
                let ch_name = (!item.creator_name.trim().is_empty()).then(|| item.creator_name.clone());
                let can_open_creator = !ch_url.trim().is_empty() || ch_id.is_some();
                let dur_meta = item.duration.filter(|&d| d > 0).map(format_duration);
                h_flex()
                    .id(SharedString::from(format!("op-row-{idx}-{}", item.id)))
                    .justify_between()
                    .items_center()
                    .gap_3()
                    .p_3()
                    .rounded(px(12.))
                    .bg(rgb(CARD))
                    .border_1()
                    .border_color(rgb(LINE))
                    .child(
                        v_flex()
                            .id(SharedString::from(format!("op-open-{idx}")))
                            .flex_1()
                            .min_w_0()
                            .gap_0p5()
                            .cursor_pointer()
                            .on_click(cx.listener(move |this, _, window, cx| {
                                this.open_external_video(
                                    title_url.clone(),
                                    title_src.clone(),
                                    false,
                                    window,
                                    cx,
                                );
                            }))
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .truncate()
                                    .hover(|s| s.text_color(rgb(BRAND_HOVER)))
                                    .child(item.title.clone()),
                            )
                            .child(
                                h_flex()
                                    .items_center()
                                    .gap_1p5()
                                    .min_w_0()
                                    .child(div().text_xs().text_color(rgb(DIM)).child(src_label))
                                    .when_some(ch_name, |row, creator| {
                                        let open_name = creator.clone();
                                        row.child(div().text_xs().text_color(rgb(DIM)).child("·"))
                                            .child(
                                                div()
                                                    .id(SharedString::from(format!("op-ch-{idx}")))
                                                    .text_xs()
                                                    .font_weight(FontWeight::MEDIUM)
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
                                                                    open_name.clone(),
                                                                    ch_id.clone(),
                                                                    cx,
                                                                );
                                                            }))
                                                    })
                                                    .child(creator),
                                            )
                                    })
                                    .when_some(dur_meta, |row, dur| {
                                        row.child(div().text_xs().text_color(rgb(DIM)).child(format!("· {dur}")))
                                    }),
                            ),
                    )
                    .child(
                        h_flex()
                            .gap_1p5()
                            .child(
                                Button::new(SharedString::from(format!("op-watch-{idx}")))
                                    .primary()
                                    .small()
                                    .icon(Icon::new(Lucide::Play))
                                    .label("Watch")
                                    .on_click(cx.listener(move |this, _, window, cx| {
                                        this.open_external_video(
                                            watch_url.clone(),
                                            watch_src.clone(),
                                            false,
                                            window,
                                            cx,
                                        );
                                    })),
                            )
                            .child(match status {
                                DiscoverItemStatus::InLibrary => {
                                    Button::new(SharedString::from(format!("op-save-{idx}")))
                                        .ghost()
                                        .small()
                                        .disabled(true)
                                        .icon(Icon::new(Lucide::Check).text_color(rgb(ACCENT)))
                                        .label("In library")
                                }
                                DiscoverItemStatus::Adding => {
                                    Button::new(SharedString::from(format!("op-save-{idx}")))
                                        .ghost()
                                        .small()
                                        .disabled(true)
                                        .label("Saving…")
                                }
                                DiscoverItemStatus::Available => {
                                    Button::new(SharedString::from(format!("op-save-{idx}")))
                                        .ghost()
                                        .small()
                                        .label("Save")
                                        .on_click(cx.listener(move |this, _, _, cx| {
                                            this.add_discover_item_to_library(save_item.clone(), None, cx);
                                        }))
                                }
                            }),
                    )
            }))
    }

    fn render_other_relays_section(&self, typed: &str, ask_query: String, cx: &mut Context<Self>) -> impl IntoElement {
        let g = &self.global;
        let asked = g.query == typed;
        let note: Option<String> = if !asked {
            Some("Press Enter or choose Ask other relays to look outside your followed channels.".into())
        } else if let Some(err) = &g.error {
            Some(err.to_string())
        } else if g.rows.is_empty() {
            Some(if g.busy {
                "Asking other relays…".into()
            } else {
                "No relay has answered yet. Answers can take a few seconds.".into()
            })
        } else {
            None
        };

        v_flex()
            .gap_3()
            .child(
                h_flex()
                    .justify_between()
                    .items_center()
                    .child(div().text_lg().font_weight(FontWeight::BOLD).child("On other relays"))
                    .child(
                        Button::new("search-ask-relays")
                            .small()
                            .label(if g.busy && asked { "Asking…" } else { "Ask other relays" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.search_global(ask_query.clone(), cx);
                            })),
                    ),
            )
            .when_some(note, |this, n| this.child(div().text_sm().text_color(rgb(DIM)).child(n)))
            .when(asked && !g.rows.is_empty(), |this| {
                this.children(g.rows.iter().map(|row| {
                    let uri = row.magnet_url.clone();
                    let meta = format!(
                        "{} · {}",
                        format_bytes(row.size),
                        plural(row.relays as usize, "relay", "relays")
                    );
                    h_flex()
                        .id(SharedString::from(format!("global-{}", row.key)))
                        .justify_between()
                        .items_center()
                        .gap_3()
                        .p_3()
                        .rounded(px(12.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .child(
                            v_flex()
                                .flex_1()
                                .min_w_0()
                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(row.title.clone()))
                                .child(div().text_xs().text_color(rgb(DIM)).child(meta)),
                        )
                        .child(
                            Button::new(SharedString::from(format!("global-play-{}", row.key)))
                                .primary()
                                .small()
                                .label("Play")
                                .on_click(cx.listener(move |this, _, _, cx| this.open_uri_or_key(uri.clone(), cx))),
                        )
                }))
            })
    }

    /// Soulseek peer shelf browser (`DetailView::Shelf(peer)`).
    pub fn render_shelf_detail(&self, peer: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let state = &self.shelf;
        let matching = state.peer == peer;
        let busy = matching && state.busy;
        let error = if matching { state.error.clone() } else { None };
        let data = if matching { state.data.as_ref() } else { None };
        let folders = data.map(|d| d.folders()).unwrap_or_default();
        let peer_refresh = peer.to_string();
        let summary = data.map(|d| {
            format!(
                "{} across {} · {}{}",
                plural(d.tracks, "track", "tracks"),
                plural(folders.len(), "folder", "folders"),
                format_bytes(d.size),
                if d.cached { " · cached" } else { "" }
            )
        });

        let downloads_panel = self.render_downloads_panel("shelf-job", cx);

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
                            .gap_3()
                            .child(
                                Button::new("shelf-back")
                                    .ghost()
                                    .small()
                                    .icon(Icon::new(Lucide::ChevronLeft))
                                    .label("Back")
                                    .on_click(cx.listener(|this, _, _, cx| this.close_detail(cx))),
                            )
                            .child(
                                v_flex()
                                    .gap_0p5()
                                    .child(div().text_xl().font_weight(FontWeight::BOLD).child(format!("{peer}'s shelf")))
                                    .when_some(summary, |col, s| {
                                        col.child(div().text_xs().text_color(rgb(DIM)).child(s))
                                    }),
                            ),
                    )
                    .child(
                        Button::new("shelf-refresh")
                            .ghost()
                            .small()
                            .disabled(busy)
                            .label(if busy { "Loading…" } else { "Refresh" })
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open_shelf(peer_refresh.clone(), true, cx);
                            })),
                    ),
            )
            .when_some(downloads_panel, |this, panel| this.child(panel))
            .when_some(error, |this, err| {
                this.child(
                    div()
                        .p_4()
                        .rounded(px(12.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .text_sm()
                        .text_color(rgb(DANGER))
                        .child(err),
                )
            })
            .when(busy && folders.is_empty(), |this| {
                this.child(
                    h_flex()
                        .items_center()
                        .gap_2()
                        .p_4()
                        .rounded(px(12.))
                        .bg(rgb(CARD))
                        .border_1()
                        .border_color(rgb(LINE))
                        .child(div().size(px(8.)).rounded(px(99.)).bg(rgb(ACCENT)))
                        .child(div().text_sm().text_color(rgb(DIM)).child(format!("Browsing {peer}'s shared library…"))),
                )
            })
            .when(!busy && folders.is_empty() && state.error.is_none(), |this| {
                this.child(div().text_sm().text_color(rgb(DIM)).child("No shared audio folders found on this peer."))
            })
            .when(!folders.is_empty(), |this| {
                let peer_owned = peer.to_string();
                this.child(
                    v_flex()
                        .gap_3()
                        .children(folders.into_iter().take(60).enumerate().map(|(idx, folder)| {
                            let save_peer = peer_owned.clone();
                            let save_files = folder.files.clone();
                            let save_title = folder.title.clone();
                            let (btn_label, btn_disabled) =
                                soulseek_save_button_state(self.matching_soulseek_job(&peer_owned, &folder.title));
                            let meta = format!(
                                "{} · {} · {}",
                                plural(folder.files.len(), "track", "tracks"),
                                format_bytes(folder.total_size),
                                folder.format_label
                            );
                            let preview_tracks: Vec<String> = folder
                                .files
                                .iter()
                                .take(6)
                                .map(|f| f.file_name())
                                .collect();
                            let extra = folder.files.len().saturating_sub(preview_tracks.len());
                            v_flex()
                                .id(SharedString::from(format!("shelf-folder-{idx}")))
                                .gap_2p5()
                                .p_4()
                                .rounded(px(14.))
                                .bg(rgb(CARD))
                                .border_1()
                                .border_color(rgb(LINE))
                                .child(
                                    h_flex()
                                        .justify_between()
                                        .items_center()
                                        .gap_3()
                                        .child(
                                            v_flex()
                                                .flex_1()
                                                .min_w_0()
                                                .gap_0p5()
                                                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).truncate().child(folder.title.clone()))
                                                .child(div().text_xs().text_color(rgb(DIM)).child(meta)),
                                        )
                                        .child(
                                            Button::new(SharedString::from(format!("shelf-save-{idx}")))
                                                .primary()
                                                .small()
                                                .disabled(btn_disabled)
                                                .label(btn_label)
                                                .on_click(cx.listener(move |this, _, _, cx| {
                                                    this.mirror_soulseek_files(
                                                        save_peer.clone(),
                                                        save_files.clone(),
                                                        Some(save_title.clone()),
                                                        cx,
                                                    );
                                                })),
                                        ),
                                )
                                .child(
                                    v_flex()
                                        .gap_1()
                                        .p_2p5()
                                        .rounded(px(10.))
                                        .bg(rgb(BG))
                                        .children(preview_tracks.into_iter().map(|name| {
                                            div().text_xs().text_color(rgb(DIM)).truncate().child(name)
                                        }))
                                        .when(extra > 0, |col| {
                                            col.child(
                                                div()
                                                    .text_xs()
                                                    .text_color(rgb(DIM))
                                                    .child(format!("+ {extra} more")),
                                            )
                                        }),
                                )
                        })),
                )
            })
    }

    fn matching_soulseek_job(&self, peer: &str, title: &str) -> Option<&AcquireJob> {
        self.jobs.iter().find(|job| {
            job.plugin == "soulseek"
                && job.peer.as_deref() == Some(peer)
                && job.title == title
        })
    }

    fn render_downloads_panel(&self, id_prefix: &str, cx: &mut Context<Self>) -> Option<Div> {
        if self.jobs.is_empty() {
            return None;
        }
        let active = self.active_job_count();
        let failed = self.failed_job_count();
        let heading = if active > 0 && failed > 0 {
            format!("Downloads ({active} active · {failed} failed)")
        } else if active > 0 {
            format!("Downloads ({active} active)")
        } else if failed > 0 {
            format!("Downloads ({failed} failed)")
        } else {
            "Downloads".to_string()
        };
        let rows: Vec<AnyElement> = self
            .jobs
            .iter()
            .take(8)
            .cloned()
            .map(|job| self.render_job_row(job, id_prefix, cx).into_any_element())
            .collect();

        Some(
            v_flex()
                .gap_2p5()
                .p_3()
                .rounded(px(14.))
                .bg(rgb(CARD))
                .border_1()
                .border_color(if failed > 0 && active == 0 { rgb(DANGER) } else { rgb(LINE) })
                .child(
                    h_flex()
                        .justify_between()
                        .items_center()
                        .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).child(heading))
                        .child(
                            Button::new(SharedString::from(format!("{id_prefix}-refresh")))
                                .ghost()
                                .small()
                                .label("Refresh")
                                .on_click(cx.listener(|this, _, _, cx| this.refresh_jobs(cx))),
                        ),
                )
                .children(rows),
        )
    }
}

fn soulseek_save_button_state(job: Option<&AcquireJob>) -> (String, bool) {
    let Some(job) = job else {
        return ("Save album".into(), false);
    };
    if job.is_active() {
        let label = match job.progress_fraction() {
            Some(frac) if job.bytes > 0 => format!("{}%", (frac * 100.0).round() as u32),
            _ => job.status_label(),
        };
        (label, true)
    } else if job.is_failed() {
        ("Retry".into(), false)
    } else if job.is_done() {
        ("Saved".into(), false)
    } else {
        ("Save album".into(), false)
    }
}

#[derive(Clone)]
enum DesktopTopResult {
    LibraryVideo(VideoTile),
    LibraryAlbum(AlbumTile),
    Catalog(crate::external_api::CatalogBrowseItem),
    Creator(DiscoverCreator),
    Video(DiscoverItem),
}
