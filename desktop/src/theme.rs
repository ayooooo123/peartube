//! LUMEN Obsidian & Pearl palette, shared across desktop surfaces: deep obsidian
//! grounds, warm pearl highlights, luminous violet accent, and refined 12px radii.

use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::{App, ColorSpace, Div, FontWeight, Hsla, ImageFormat, IntoElement, ParentElement, SharedString, Styled, div, hsla, linear_color_stop, linear_gradient, px, relative, rgb};

include!("tokens_gen.rs");

/// Subtle translucent glass surface fills for floating LUMEN pills & popovers.
pub const GLASS_BG: Hsla = Hsla { h: 228.0 / 360.0, s: 0.24, l: 0.14, a: 0.72 };
pub const GLASS_PANEL_BG: Hsla = Hsla { h: 228.0 / 360.0, s: 0.26, l: 0.08, a: 0.94 };

/// Dense list and header separator hairline (`DIVIDER` at `DIVIDER_ALPHA`).
pub fn divider() -> Hsla {
    Hsla::from(rgb(DIVIDER)).opacity(DIVIDER_ALPHA)
}

/// WCAG 1.4.11 resting boundary for text inputs (`FIELD_EDGE`, >= 3:1 on dark surfaces).
pub fn field_edge() -> Hsla {
    rgb(FIELD_EDGE).into()
}

/// Faint optical hairline framing bare artwork against dark grounds (`ART_EDGE` at `ART_EDGE_ALPHA`).
pub fn art_edge() -> Hsla {
    Hsla::from(rgb(ART_EDGE)).opacity(ART_EDGE_ALPHA)
}

/// 1px boundary for unscrimmed floating surfaces (`FLOAT_EDGE` at `FLOAT_EDGE_ALPHA`).
pub fn float_edge() -> Hsla {
    Hsla::from(rgb(FLOAT_EDGE)).opacity(FLOAT_EDGE_ALPHA)
}

/// High-contrast hairline for controls drawn over video or hero art (`OVER_VIDEO_EDGE` at `OVER_VIDEO_EDGE_ALPHA`).
pub fn over_video_edge() -> Hsla {
    Hsla::from(rgb(OVER_VIDEO_EDGE)).opacity(OVER_VIDEO_EDGE_ALPHA)
}

/// Borderless resting card surface (`CARD_ELEVATED`, 1.25:1 against `BG`).
/// Nested child blocks inside a `card_surface()` must step down to `CARD` or `BG`.
pub fn card_surface() -> Div {
    div().bg(rgb(CARD_ELEVATED))
}

/// 1px top specular catch line giving obsidian-glass panels machined edge depth.
pub fn specular_top_edge() -> impl IntoElement {
    div().absolute().top_0().left_4().right_4().h(px(1.)).bg(
        linear_gradient(
            90.0,
            linear_color_stop(hsla(0., 0., 1., 0.0), 0.0),
            linear_color_stop(hsla(0., 0., 1., 0.16), 0.5),
        )
        .color_space(ColorSpace::Srgb),
    )
}

/// Crisp circular status LED dot for hardware telemetry & patch bay nodes.
pub fn status_led(color: u32) -> impl IntoElement {
    div().size(px(6.)).rounded(px(99.)).bg(rgb(color))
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

/// 4-band piecewise-cubic top-to-bottom scrim matching the Andreas Larsen curve
/// within GPUI's 2-stop `linear_gradient` limit (180° = top to bottom).
#[allow(dead_code)]
pub fn cubic_scrim(base: Hsla, max_alpha: f32) -> impl IntoElement {
    let stop = |a: f32| Hsla { a: a * max_alpha, ..base };
    let bands: [(f32, f32, f32); 4] = [
        (0.27, 0.000, 0.126),
        (0.26, 0.126, 0.382),
        (0.28, 0.382, 0.738),
        (0.19, 0.738, 1.000),
    ];
    div()
        .size_full()
        .flex()
        .flex_col()
        .children(bands.into_iter().map(|(h_frac, a0, a1)| {
            div().w_full().h(relative(h_frac)).bg(
                linear_gradient(
                    180.0,
                    linear_color_stop(stop(a0), 0.0),
                    linear_color_stop(stop(a1), 1.0),
                )
                .color_space(ColorSpace::Srgb),
            )
        }))
}

pub fn detect_image_format(bytes: &[u8]) -> Option<ImageFormat> {
    if bytes.len() >= 8 && &bytes[..8] == b"\x89PNG\r\n\x1a\n" {
        return Some(ImageFormat::Png);
    }
    if bytes.len() >= 3 && bytes[0] == 0xff && bytes[1] == 0xd8 && bytes[2] == 0xff {
        return Some(ImageFormat::Jpeg);
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some(ImageFormat::Webp);
    }
    if bytes.len() >= 6 && (&bytes[..6] == b"GIF87a" || &bytes[..6] == b"GIF89a") {
        return Some(ImageFormat::Gif);
    }
    None
}

pub fn apply(cx: &mut App) {
    Theme::change(ThemeMode::Dark, None, cx);
    Theme::update(cx, |theme| {
        let color = |hex: u32| -> Hsla { rgb(hex).into() };
        theme.background = color(BG);
        theme.foreground = color(INK);
        theme.muted_foreground = color(DIM);
        theme.border = divider();
        theme.input = field_edge();
        theme.popover = color(CARD_ELEVATED);
        let brand = color(BRAND);
        theme.primary = brand;
        theme.primary_foreground = color(BRAND_ON);
        theme.button_primary = brand;
        theme.button_primary_hover = color(BRAND_HOVER);
        theme.button_primary_active = brand;
        theme.button_primary_foreground = color(BRAND_ON);
        theme.ring = color(RING);
        theme.caret = brand;
        theme.selection = brand.opacity(0.35);
        theme.slider_bar = brand;
        theme.slider_thumb = color(PEARL);
        theme.danger = color(DANGER);
        theme.font_size = px(15.);
        theme.radius = px(12.);
    });
}
