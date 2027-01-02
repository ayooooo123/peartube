//! Drawn album sleeves, stacked artist sleeves, 4-variant geometric video poster
//! art, and shared hero panel/button primitives in pure GPUI. Never contacts an
//! external host for artwork.

#![forbid(unsafe_code)]

use std::sync::Arc;

use gpui_kit::assets::IconName as Lucide;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Icon, IconName, Sizable as _, h_flex, v_flex};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::catalog::{monogram, sleeve_hash};
use crate::list::column;
use crate::theme::{
    ACCENT, BG, BRAND, BRAND_HOVER, CARD_ELEVATED, DIM, INK, PEARL, PEARL_INK, art_edge,
    cubic_scrim, divider, float_edge, over_video_edge,
};

pub fn modal_backdrop(
    id: &'static str,
    occlude: bool,
    bg_alpha: f32,
    on_dismiss: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    let base = div().id(id);
    let base = if occlude { base.occlude() } else { base };
    base.absolute()
        .inset_0()
        .bg(hsla(0., 0., 0., bg_alpha))
        .flex()
        .items_center()
        .justify_center()
        .p_6()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(on_dismiss)
}

pub fn modal_card_shell(
    id: &'static str,
    width_px: f32,
    max_h_px: f32,
    bg: Hsla,
    radius_px: f32,
) -> Stateful<Div> {
    v_flex()
        .id(id)
        .w(px(width_px))
        .max_w_full()
        .max_h(px(max_h_px))
        .rounded(px(radius_px))
        .bg(bg)
        .overflow_hidden()
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(|_, _, cx| cx.stop_propagation())
}

pub fn modal_header_bar(
    title: impl IntoElement,
    close_id: &'static str,
    on_close: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Div {
    h_flex()
        .justify_between()
        .items_center()
        .px_5()
        .py_4()
        .border_b_1()
        .border_color(divider())
        .child(title)
        .child(
            Button::new(close_id)
                .ghost()
                .small()
                .icon(IconName::Close)
                .tooltip("Close")
                .on_click(on_close),
        )
}

pub fn title_subtitle_col(
    title: impl Into<SharedString>,
    title_color: u32,
    subtitle: impl Into<SharedString>,
    subtitle_color: u32,
) -> Div {
    v_flex()
        .flex_1()
        .min_w_0()
        .gap_0p5()
        .child(
            div()
                .text_sm()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(title_color))
                .truncate()
                .child(title.into()),
        )
        .child(
            div()
                .text_xs()
                .text_color(rgb(subtitle_color))
                .truncate()
                .child(subtitle.into()),
        )
}

pub fn circular_avatar(
    size_px: f32,
    image: Option<Arc<RenderImage>>,
    name: &str,
    bg_fallback: Option<Hsla>,
    use_sleeve: bool,
    shadow_lg: bool,
) -> AnyElement {
    let base = div().flex_none().size(px(size_px)).rounded(px(999.)).overflow_hidden();
    let base = if shadow_lg { base.shadow_lg() } else { base };
    match image {
        Some(im) => base
            .border_1()
            .border_color(art_edge())
            .child(img(im).size_full().rounded_full().object_fit(ObjectFit::Cover))
            .into_any_element(),
        None if use_sleeve => {
            let seed = sleeve_hash(name);
            base.child(album_sleeve(seed % 360, seed, &monogram(name), size_px))
                .into_any_element()
        }
        None => {
            let fill = bg_fallback.unwrap_or_else(|| {
                let h = (sleeve_hash(name) % 360) as f32 / 360.0;
                hsla(h, 0.55, 0.32, 1.0)
            });
            base.bg(fill)
                .flex()
                .items_center()
                .justify_center()
                .text_xs()
                .font_weight(FontWeight::BOLD)
                .text_color(rgb(PEARL))
                .child(monogram(name))
                .into_any_element()
        }
    }
}

pub fn scope_pill(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    active: bool,
    leading_icon: Option<(Lucide, u32)>,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    h_flex()
        .id(id)
        .h(px(32.))
        .px_3p5()
        .gap_1p5()
        .items_center()
        .rounded(px(99.))
        .bg(if active { rgb(PEARL).into() } else { Hsla::from(rgb(CARD_ELEVATED)) })
        .border_1()
        .border_color(if active { Hsla::from(rgb(PEARL)) } else { transparent_black() })
        .text_xs()
        .font_weight(if active { FontWeight::BOLD } else { FontWeight::MEDIUM })
        .text_color(if active { rgb(PEARL_INK) } else { rgb(INK) })
        .cursor_pointer()
        .hover(|s| if active { s } else { s.bg(hsla(0., 0., 1., 0.11)).text_color(rgb(PEARL)) })
        .on_click(on_click)
        .when_some(leading_icon, |row, (icon, color)| {
            row.child(Icon::new(icon).with_size(px(12.)).text_color(rgb(color)))
        })
        .child(label.into())
}

pub fn like_heart_btn(
    id: impl Into<ElementId>,
    box_px: f32,
    icon_px: f32,
    liked: bool,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    div()
        .id(id)
        .size(px(box_px))
        .rounded(px(99.))
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .hover(|s| s.bg(hsla(0., 0., 1., 0.10)))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .on_click(move |ev, win, cx| {
            cx.stop_propagation();
            on_click(ev, win, cx);
        })
        .child(
            Icon::new(Lucide::Heart)
                .with_size(px(icon_px))
                .text_color(if liked { rgb(BRAND_HOVER) } else { rgb(DIM) }),
        )
}

pub fn media_poster_card(
    id: impl Into<ElementId>,
    w_px: f32,
    art: impl IntoElement,
    title: String,
    subtitle: Option<String>,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    v_flex()
        .id(id)
        .flex_none()
        .w(px(w_px))
        .gap_2()
        .cursor_pointer()
        .on_click(on_click)
        .child(art)
        .child(
            v_flex()
                .gap_0p5()
                .child(div().text_sm().font_weight(FontWeight::SEMIBOLD).text_color(rgb(INK)).truncate().child(title))
                .when_some(subtitle.filter(|s| !s.is_empty()), |col, sub| {
                    col.child(div().text_xs().text_color(rgb(DIM)).truncate().child(sub))
                }),
        )
}

pub fn liked_songs_badge(size_px: f32, icon_px: f32, radius_px: f32) -> Div {
    let base = div()
        .flex_none()
        .size(px(size_px))
        .bg(linear_gradient(
            140.,
            linear_color_stop(rgb(BRAND), 0.0),
            linear_color_stop(hsla(275. / 360., 0.62, 0.34, 1.0), 1.0),
        ))
        .flex()
        .items_center()
        .justify_center()
        .child(Icon::new(Lucide::Heart).with_size(px(icon_px)).text_color(rgb(PEARL)));
    if radius_px > 0.0 {
        base.rounded(px(radius_px)).border_1().border_color(optical_hairline_color())
    } else {
        base
    }
}

pub fn missing_detail_view(
    back_id: &'static str,
    message: &'static str,
    on_back: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> AnyElement {
    column()
        .py_12()
        .gap_3()
        .child(div().text_base().text_color(rgb(DIM)).child(message))
        .child(Button::new(back_id).ghost().label("Back").on_click(on_back))
        .into_any_element()
}

pub fn provenance_block(
    trigger_id: &'static str,
    truth_line: String,
    open: bool,
    on_toggle: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    rows: [(&'static str, String); 3],
) -> Div {
    v_flex()
        .gap_2()
        .child(
            h_flex()
                .id(trigger_id)
                .items_center()
                .gap_1p5()
                .py_1()
                .text_size(px(12.))
                .font_weight(FontWeight::MEDIUM)
                .text_color(hsla(0., 0., 1., 0.68))
                .cursor_pointer()
                .hover(|s| s.text_color(rgb(PEARL)))
                .on_click(on_toggle)
                .child(truth_line),
        )
        .when(open, |col| {
            col.child(
                v_flex()
                    .max_w(px(360.))
                    .p_3()
                    .gap_2()
                    .rounded(px(12.))
                    .bg(rgb(CARD_ELEVATED))
                    .border_1()
                    .border_color(float_edge())
                    .shadow_lg()
                    .children(rows.into_iter().map(|(label_txt, val)| {
                        h_flex()
                            .justify_between()
                            .items_center()
                            .gap_4()
                            .text_xs()
                            .child(div().text_color(rgb(DIM)).child(label_txt))
                            .child(div().font_weight(FontWeight::MEDIUM).text_color(rgb(PEARL)).child(val))
                    })),
            )
        })
}

pub fn read_only_channel_banner(
    prefix: &'static str,
    short_writer: &str,
    heading: &'static str,
    on_pair: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
    on_settings: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Div {
    v_flex()
        .p_4()
        .gap_2()
        .rounded(px(14.))
        .bg(hsla(38. / 360., 0.85, 0.55, 0.12))
        .border_1()
        .border_color(hsla(38. / 360., 0.85, 0.62, 0.38))
        .child(div().text_sm().font_weight(FontWeight::BOLD).text_color(rgb(0xffd27d)).child(heading))
        .child(div().text_xs().text_color(rgb(INK)).child(format!(
            "Acquisitions download locally, but cannot publish into this channel until the owner device grants writer access to {short_writer}… or you link with your recovery phrase / switch channels in Settings."
        )))
        .child(
            h_flex()
                .pt_1()
                .gap_2()
                .child(Button::new(SharedString::from(format!("{prefix}-ro-pair"))).small().primary().label("Devices & Pairing").on_click(on_pair))
                .child(Button::new(SharedString::from(format!("{prefix}-ro-settings"))).small().label("Open Settings").on_click(on_settings)),
        )
}

pub struct CinemaHeroStage {
    pub height: f32,
    pub min_height_only: bool,
    pub left_scrim_end_alpha: f32,
    pub content_max_w: f32,
    pub logo_h: f32,
    pub title_px: f32,
    pub title_lh: f32,
    pub eyebrow: &'static str,
    pub title: String,
    pub backdrop: Option<Arc<RenderImage>>,
    pub logo: Option<Arc<RenderImage>>,
    pub back_pill: Option<AnyElement>,
    pub body_items: Vec<AnyElement>,
    pub overlay_extra: Option<AnyElement>,
}

pub fn hero_synopsis_el(text: &str, max_chars: usize, alpha: f32) -> Div {
    let t = text.trim();
    let clipped: String = if t.chars().count() > max_chars {
        format!("{}…", t.chars().take(max_chars.saturating_sub(1)).collect::<String>().trim_end())
    } else {
        t.to_string()
    };
    div()
        .text_sm()
        .line_height(px(21.))
        .text_color(hsla(0., 0., 1., alpha))
        .child(clipped)
}

pub fn cinema_hero_stage(spec: CinemaHeroStage, wrap_content: impl FnOnce(Div) -> Div) -> Div {
    let left_scrim = linear_gradient(
        90.,
        linear_color_stop(hsla(225. / 360., 0.22, 0.04, 0.90 + (spec.left_scrim_end_alpha * 0.14).min(0.02)), 0.0),
        linear_color_stop(hsla(225. / 360., 0.22, 0.04, spec.left_scrim_end_alpha), 0.70),
    );
    let inner = v_flex()
        .max_w(px(spec.content_max_w))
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
                        .child(spec.eyebrow),
                ),
        )
        .child(if let Some(logo_img) = spec.logo {
            div()
                .w(px(340.))
                .h(px(spec.logo_h))
                .overflow_hidden()
                .flex()
                .items_center()
                .child(img(logo_img).size_full().object_fit(ObjectFit::Contain))
                .into_any_element()
        } else {
            div()
                .text_size(px(spec.title_px))
                .line_height(px(spec.title_lh))
                .font_weight(FontWeight::EXTRA_BOLD)
                .text_color(rgb(PEARL))
                .child(spec.title)
                .into_any_element()
        })
        .children(spec.body_items);

    let wrapped = wrap_content(inner);
    let content_layer = if spec.min_height_only {
        div().relative().w_full().min_h(px(spec.height)).flex().items_end().child(wrapped)
    } else {
        div().absolute().inset_0().flex().items_end().child(wrapped)
    };
    let stage = div()
        .relative()
        .w_full()
        .overflow_hidden()
        .bg(rgb(CARD_ELEVATED));
    let stage = if spec.min_height_only {
        stage.min_h(px(spec.height))
    } else {
        stage.h(px(spec.height))
    };
    stage
        .when_some(spec.backdrop, |s, image| {
            s.child(div().absolute().inset_0().child(img(image).size_full().object_fit(ObjectFit::Cover)))
        })
        .child(div().absolute().inset_0().bg(left_scrim))
        .child(div().absolute().inset_0().child(cubic_scrim(rgb(BG).into(), 1.0)))
        .when_some(spec.back_pill, |s, pill| {
            s.child(div().absolute().top(px(44.)).left(px(48.)).child(pill))
        })
        .child(content_layer)
        .when_some(spec.overlay_extra, |s, extra| s.child(extra))
}

/// Law 1 Optical Frame outer hairline (`ART_EDGE` at `ART_EDGE_ALPHA`): frames bare
/// artwork against `#06070A` OLED grounds without card chrome or crushing shadows.
pub fn optical_hairline_color() -> Hsla {
    art_edge()
}

/// Top specular highlight roll-off (`#FFFFFF → #EBEBEB` subtle top hairline)
/// inside media frames, without a dark inner border stroke.
pub fn optical_inner_frame(radius: f32) -> Div {
    let top_rolloff = linear_gradient(
        180.,
        linear_color_stop(Hsla::from(rgb(0xffffff)).opacity(0.14), 0.0),
        linear_color_stop(Hsla::from(rgb(0xebebeb)).opacity(0.0), 1.0),
    );
    div()
        .absolute()
        .inset_0()
        .rounded(px(radius))
        .child(
            div()
                .absolute()
                .top_0()
                .left_0()
                .right_0()
                .h(px(1.))
                .bg(top_rolloff),
        )
}

/// Square drawn sleeve derived deterministically from an album's `hue`, `seed`,
/// and `monogram`, mirroring `albumArt` in `src/ui.js`.
pub fn album_sleeve(hue: u32, seed: u32, mono: &str, size_px: f32) -> Div {
    let h1 = (hue % 360) as f32 / 360.0;
    let h2 = ((hue + 30 + ((seed >> 9) % 120)) % 360) as f32 / 360.0;
    let l1 = (42 + ((seed >> 3) % 16)) as f32 / 100.0;
    let base = hsla(h1, 0.62, l1, 1.0);
    let deep = hsla(h2, 0.64, 0.20, 1.0);
    let cut = (seed >> 25) % 3;
    let radius = if size_px >= 140. {
        12.
    } else if size_px >= 64. {
        10.
    } else {
        6.
    };
    let font_px = (size_px * 0.30).clamp(13., 58.);

    let mut box_el = div()
        .relative()
        .flex_none()
        .size(px(size_px))
        .rounded(px(radius))
        .overflow_hidden()
        .bg(deep)
        .border_1()
        .border_color(optical_hairline_color());

    match cut {
        // Cut 0: sweep — upper-left warm wash + bright corner highlight
        0 => {
            box_el = box_el
                .child(
                    div()
                        .absolute()
                        .top(px(-size_px * 0.18))
                        .left(px(-size_px * 0.18))
                        .size(px(size_px * 0.98))
                        .rounded(px(size_px * 0.45))
                        .bg(base),
                )
                .child(
                    div()
                        .absolute()
                        .top(px(size_px * 0.06))
                        .right(px(size_px * 0.06))
                        .size(px(size_px * 0.42))
                        .rounded(px(999.))
                        .bg(hsla(0., 0., 1., 0.14)),
                );
        }
        // Cut 1: record — concentric disc in `base` over dark `deep` field
        1 => {
            let outer = size_px * 0.74;
            let inner = size_px * 0.56;
            let off_outer = (size_px - outer) * 0.5;
            let off_inner = (size_px - inner) * 0.5;
            box_el = box_el
                .child(
                    div()
                        .absolute()
                        .top(px(off_outer))
                        .left(px(off_outer))
                        .size(px(outer))
                        .rounded(px(999.))
                        .border_1()
                        .border_color(art_edge())
                        .bg(hsla(0., 0., 0., 0.16)),
                )
                .child(
                    div()
                        .absolute()
                        .top(px(off_inner))
                        .left(px(off_inner))
                        .size(px(inner))
                        .rounded(px(999.))
                        .bg(base),
                );
        }
        // Cut 2: split — crisp two-tone horizontal cut (54% / 46%)
        _ => {
            box_el = box_el
                .child(
                    div()
                        .absolute()
                        .top_0()
                        .left_0()
                        .right_0()
                        .h(px(size_px * 0.54))
                        .bg(base),
                )
                .child(
                    div()
                        .absolute()
                        .top(px(size_px * 0.08))
                        .right(px(size_px * 0.08))
                        .size(px(size_px * 0.34))
                        .rounded(px(999.))
                        .bg(hsla(0., 0., 1., 0.14)),
                );
        }
    }

    box_el
        .child(
            div()
                .absolute()
                .inset_0()
                .flex()
                .items_center()
                .justify_center()
                .child(
                    div()
                        .text_size(px(font_px))
                        .font_weight(FontWeight::BOLD)
                        .text_color(hsla(0., 0., 1., 0.92))
                        .child(mono.to_string()),
                ),
        )
        .child(optical_inner_frame(radius))
}

/// Real album cover image when loaded, falling back smoothly to the deterministic
/// drawn `album_sleeve` while loading, on decode failure, or when no cover is found.
pub fn album_sleeve_with_cover(
    hue: u32,
    seed: u32,
    mono: &str,
    cover: Option<Arc<RenderImage>>,
    size_px: f32,
) -> Div {
    let Some(image) = cover else {
        return album_sleeve(hue, seed, mono, size_px);
    };
    let radius = if size_px >= 140. {
        12.
    } else if size_px >= 64. {
        10.
    } else {
        6.
    };
    let mono_loading = mono.to_string();
    let mono_fallback = mono_loading.clone();
    div()
        .relative()
        .flex_none()
        .size(px(size_px))
        .rounded(px(radius))
        .overflow_hidden()
        .bg(rgb(BG))
        .border_1()
        .border_color(optical_hairline_color())
        .child(
            img(image)
                .size_full()
                .object_fit(ObjectFit::Cover)
                .with_loading(move || album_sleeve(hue, seed, &mono_loading, size_px).into_any_element())
                .with_fallback(move || album_sleeve(hue, seed, &mono_fallback, size_px).into_any_element()),
        )
        .child(optical_inner_frame(radius))
}

/// Rule 6: an artist's picture is a stack of up to 3 of that artist's sleeves
/// displaying real album covers when loaded.
pub fn artist_sleeve_stack_with_covers(
    sleeves: &[(u32, u32, String, Option<Arc<RenderImage>>)],
    size_px: f32,
) -> Div {
    let front_size = (size_px - 12.).max(40.);
    let mut stack = div().relative().flex_none().size(px(size_px));

    if let Some((hue, seed, mono, cover)) = sleeves.get(2) {
        stack = stack.child(
            div()
                .absolute()
                .top_0()
                .right_0()
                .opacity(0.55)
                .child(album_sleeve_with_cover(*hue, *seed, mono, cover.clone(), front_size)),
        );
    }
    if let Some((hue, seed, mono, cover)) = sleeves.get(1) {
        stack = stack.child(
            div()
                .absolute()
                .top(px(6.))
                .right(px(6.))
                .opacity(0.78)
                .child(album_sleeve_with_cover(*hue, *seed, mono, cover.clone(), front_size)),
        );
    }
    if let Some((hue, seed, mono, cover)) = sleeves.first() {
        stack = stack.child(
            div()
                .absolute()
                .bottom_0()
                .left_0()
                .child(album_sleeve_with_cover(*hue, *seed, mono, cover.clone(), front_size)),
        );
    } else {
        stack = stack.child(
            div()
                .size(px(size_px))
                .rounded(px(10.))
                .bg(rgb(CARD_ELEVATED)),
        );
    }
    stack
}

/// 4-variant geometric poster art (`v0` off-center circle, `v1` diagonal pinstripes,
/// `v2` angled color band, `v3` stroked ring, chosen by `hue % 4`), mirroring
/// `.poster.v0`–`v3` in `sketch.css`, with `SERIES` / `FILM` / `CLIP` eyebrow at
/// top-left and bold uppercase title at bottom-left.
pub fn video_art(title: &str, badge: Option<&str>, width_px: f32, height_px: f32) -> Div {
    let hue_deg = sleeve_hash(title) % 360;
    let h1 = hue_deg as f32 / 360.0;
    let h2 = ((hue_deg + 48) % 360) as f32 / 360.0;
    let wide = width_px > height_px * 1.15;
    let long_title = title.chars().count() > 30;

    let bg = linear_gradient(
        165.,
        linear_color_stop(hsla(h1, 0.58, 0.36, 1.0), 0.0),
        linear_color_stop(hsla(h2, 0.64, 0.11, 1.0), 1.0),
    );
    let scrim = linear_gradient(
        0.,
        linear_color_stop(hsla(0., 0., 0., 0.52), 0.0),
        linear_color_stop(hsla(0., 0., 0., 0.0), 0.68),
    );

    let pad = if wide {
        (width_px * 0.055).clamp(9., 14.)
    } else {
        (width_px * 0.088).clamp(10., 16.)
    };
    let kind_px = if wide {
        (width_px * 0.044).clamp(9., 11.)
    } else {
        (width_px * 0.062).clamp(9., 11.)
    };
    let title_px = match (wide, long_title) {
        (false, false) => (width_px * 0.145).clamp(15., 24.),
        (false, true) => (width_px * 0.105).clamp(11.5, 16.),
        (true, false) => (width_px * 0.092).clamp(13., 20.),
        (true, true) => (width_px * 0.070).clamp(11., 15.),
    };
    let kind_text = badge.map(|b| b.to_uppercase()).unwrap_or_default();
    let display_title = title.to_uppercase();

    div()
        .relative()
        .flex_none()
        .w(px(width_px))
        .h(px(height_px))
        .rounded(px(14.))
        .overflow_hidden()
        .bg(bg)
        .border_1()
        .border_color(optical_hairline_color())
        .child(
            div().absolute().inset_0().child(
                canvas(
                    move |_, _, _| hue_deg,
                    move |bounds, h, window, _| paint_poster_pattern(bounds, h, window),
                )
                .size_full(),
            ),
        )
        .child(div().absolute().inset_0().bg(scrim))
        .child(
            v_flex()
                .absolute()
                .inset_0()
                .justify_between()
                .p(px(pad))
                .child(
                    div()
                        .text_size(px(kind_px))
                        .font_weight(FontWeight::BOLD)
                        .text_color(hsla(0., 0., 1., 0.86))
                        .child(kind_text),
                )
                .child(
                    div()
                        .w_full()
                        .max_h(px(height_px * (if wide { 0.56 } else { 0.62 })))
                        .overflow_hidden()
                        .text_size(px(title_px))
                        .line_height(relative(1.02))
                        .font_weight(FontWeight::EXTRA_BOLD)
                        .text_color(rgb(0xffffff))
                        .child(display_title),
                ),
        )
        .child(optical_inner_frame(14.))
}

/// Real Metahub/Cinemeta poster image when loaded, falling back smoothly to the
/// deterministic geometric `video_art` card while loading, on decode failure, or for non-IMDb clips.
pub fn video_art_with_poster(
    title: &str,
    badge: Option<&str>,
    poster: Option<Arc<RenderImage>>,
    width_px: f32,
    height_px: f32,
) -> Div {
    let Some(image) = poster else {
        return video_art(title, badge, width_px, height_px);
    };
    let title_loading = title.to_string();
    let badge_loading = badge.map(str::to_string);
    let title_fallback = title_loading.clone();
    let badge_fallback = badge_loading.clone();
    div()
        .relative()
        .flex_none()
        .w(px(width_px))
        .h(px(height_px))
        .rounded(px(14.))
        .overflow_hidden()
        .bg(rgb(BG))
        .border_1()
        .border_color(optical_hairline_color())
        .child(
            img(image)
                .size_full()
                .object_fit(ObjectFit::Cover)
                .with_loading(move || {
                    video_art(&title_loading, badge_loading.as_deref(), width_px, height_px)
                        .into_any_element()
                })
                .with_fallback(move || {
                    video_art(&title_fallback, badge_fallback.as_deref(), width_px, height_px)
                        .into_any_element()
                }),
        )
        .child(optical_inner_frame(14.))
}

/// Crisp pearl primary action button for LUMEN hero cards (`#eae6dd` bg, `#0b0c10` ink).
pub fn hero_primary_btn(id: impl Into<ElementId>, icon: Option<Lucide>, label: impl Into<SharedString>) -> Stateful<Div> {
    h_flex()
        .id(id)
        .items_center()
        .justify_center()
        .gap_2()
        .h(px(42.))
        .px_5()
        .rounded(px(99.))
        .bg(rgb(PEARL))
        .text_sm()
        .font_weight(FontWeight::BOLD)
        .text_color(rgb(PEARL_INK))
        .cursor_pointer()
        .hover(|s| s.bg(rgb(0xffffff)))
        .when_some(icon, |row, ic| row.child(Icon::new(ic).text_color(rgb(PEARL_INK))))
        .child(label.into())
}

/// Frosted obsidian-glass secondary action button for LUMEN hero cards.
pub fn hero_secondary_btn(id: impl Into<ElementId>, icon: Option<Lucide>, label: impl Into<SharedString>) -> Stateful<Div> {
    h_flex()
        .id(id)
        .items_center()
        .justify_center()
        .gap_2()
        .h(px(42.))
        .px_4()
        .rounded(px(99.))
        .bg(hsla(0., 0., 1., 0.12))
        .border_1()
        .border_color(over_video_edge())
        .text_sm()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(0xf4f5f7))
        .cursor_pointer()
        .hover(|s| s.bg(hsla(0., 0., 1., 0.22)))
        .when_some(icon, |row, ic| row.child(Icon::new(ic).text_color(rgb(0xf4f5f7))))
        .child(label.into())
}

/// Progress track for hero cards matching `.hero .prog`.
pub fn hero_progress_bar(ratio: f32) -> Div {
    div()
        .mt_1()
        .h(px(4.))
        .w_full()
        .max_w(px(420.))
        .rounded(px(2.))
        .bg(hsla(0., 0., 1., 0.28))
        .overflow_hidden()
        .child(
            div()
                .h_full()
                .rounded(px(2.))
                .w(relative(ratio.clamp(0.03, 1.0)))
                .bg(rgb(BRAND_HOVER)),
        )
}

/// Crisp `2px` Pearl progress wire for Night Table Cinema Seat.
pub fn pearl_progress_wire(ratio: f32) -> Div {
    div()
        .w_full()
        .h(px(2.))
        .rounded(px(1.))
        .bg(hsla(0., 0., 1., 0.18))
        .overflow_hidden()
        .child(
            div()
                .h_full()
                .w(relative(ratio.clamp(0.02, 1.0)))
                .bg(rgb(PEARL)),
        )
}

/// Availability dot matching `.held` (full green, partial green ring, or hollow).
pub fn held_dot(saved: usize, total: usize, partial: bool) -> Div {
    let base = div().flex_none().size(px(11.)).rounded(px(99.));
    if total > 0 && saved >= total {
        base.bg(rgb(ACCENT))
    } else if saved > 0 || partial {
        base.bg(Hsla::from(rgb(ACCENT)).opacity(0.40))
            .border_2()
            .border_color(rgb(ACCENT))
    } else {
        base.border_2().border_color(rgb(DIM))
    }
}

fn paint_quad_circle(window: &mut Window, cx: f32, cy: f32, rad: f32, color: Hsla) {
    if rad <= 0.5 {
        return;
    }
    let d = rad * 2.0;
    window.paint_quad(PaintQuad {
        bounds: Bounds {
            origin: point(px(cx - rad), px(cy - rad)),
            size: size(px(d), px(d)),
        },
        corner_radii: Corners::all(px(rad)),
        background: color.into(),
        border_widths: Edges::default(),
        border_color: transparent_black(),
        border_style: BorderStyle::default(),
    });
}

fn paint_diagonal_stripes(
    window: &mut Window,
    bounds: Bounds<Pixels>,
    step: f32,
    stroke_w: f32,
    color: Hsla,
) {
    let ox = f32::from(bounds.origin.x);
    let oy = f32::from(bounds.origin.y);
    let w = f32::from(bounds.size.width);
    let h = f32::from(bounds.size.height);
    if w < 4.0 || h < 4.0 || step < 2.0 {
        return;
    }
    // 118° angle -> slope dx/dy ≈ -0.53 (runs down-left / up-right)
    let dx = -h * 0.53;
    let start_x = ox - h.abs() * 0.6;
    let end_x = ox + w + h.abs() * 0.6;
    let mut x = start_x;
    while x <= end_x {
        let mut pb = PathBuilder::stroke(px(stroke_w));
        pb.move_to(point(px(x), px(oy - 4.0)));
        pb.line_to(point(px(x + dx), px(oy + h + 4.0)));
        if let Ok(path) = pb.build() {
            window.paint_path(path, color);
        }
        x += step;
    }
}

fn paint_poster_pattern(bounds: Bounds<Pixels>, hue_deg: u32, window: &mut Window) {
    let ox = f32::from(bounds.origin.x);
    let oy = f32::from(bounds.origin.y);
    let w = f32::from(bounds.size.width);
    let h = f32::from(bounds.size.height);
    if w < 10.0 || h < 10.0 {
        return;
    }

    match hue_deg % 4 {
        // v0: off-center bold circle in upper-right
        0 => {
            let accent = hsla(((hue_deg + 170) % 360) as f32 / 360.0, 0.78, 0.62, 0.62);
            let rad = w.max(h) * 0.50;
            paint_quad_circle(window, ox + w * 0.82, oy + h * 0.18, rad, accent);
        }
        // v1: repeating 118° diagonal pinstripes
        1 => {
            let step = (w * 0.10).clamp(11.0, 22.0);
            let stroke_w = (w * 0.012).clamp(1.2, 2.2);
            paint_diagonal_stripes(window, bounds, step, stroke_w, hsla(0., 0., 1., 0.11));
        }
        // v2: angled -16° color band across the middle
        2 => {
            let accent = hsla(((hue_deg + 140) % 360) as f32 / 360.0, 0.78, 0.56, 0.62);
            let band_h = h * 0.34;
            let mid_y = oy + h * 0.43;
            let slope = (-16.0_f32.to_radians()).tan();
            let left_x = ox - w * 0.30;
            let right_x = ox + w * 1.30;
            let half_span = (right_x - left_x) * 0.5;
            let dy = half_span * slope;
            let mut pb = PathBuilder::fill();
            pb.move_to(point(px(left_x), px(mid_y - dy - band_h * 0.5)));
            pb.line_to(point(px(right_x), px(mid_y + dy - band_h * 0.5)));
            pb.line_to(point(px(right_x), px(mid_y + dy + band_h * 0.5)));
            pb.line_to(point(px(left_x), px(mid_y - dy + band_h * 0.5)));
            pb.close();
            if let Ok(path) = pb.build() {
                window.paint_path(path, accent);
            }
        }
        // v3: bold stroked ring in upper-right
        _ => {
            let accent = hsla(((hue_deg + 200) % 360) as f32 / 360.0, 0.82, 0.72, 0.50);
            let rad = w.min(h) * 0.46;
            let ring_w = (w.min(h) * 0.095).clamp(8.0, 18.0);
            let cx = ox + w * 0.78;
            let cy = oy + h * 0.24;
            let d = rad * 2.0;
            window.paint_quad(PaintQuad {
                bounds: Bounds {
                    origin: point(px(cx - rad), px(cy - rad)),
                    size: size(px(d), px(d)),
                },
                corner_radii: Corners::all(px(rad)),
                background: transparent_black().into(),
                border_widths: Edges::all(px(ring_w)),
                border_color: accent,
                border_style: BorderStyle::default(),
            });
        }
    }
}
