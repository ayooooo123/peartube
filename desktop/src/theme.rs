//! LUMEN Obsidian & Pearl palette, shared across desktop surfaces: deep obsidian
//! grounds, warm pearl highlights, luminous violet accent, and refined 12px radii.

use gpui_kit::component::{Theme, ThemeMode};
use gpui_kit::{App, ColorSpace, Hsla, IntoElement, ParentElement, Styled, div, hsla, linear_color_stop, linear_gradient, px, relative, rgb};

include!("tokens_gen.rs");

/// Subtle translucent glass surface fill and hairline border for floating LUMEN pills & popovers.
pub const GLASS_BG: Hsla = Hsla { h: 228.0 / 360.0, s: 0.24, l: 0.14, a: 0.72 };
pub const GLASS_PANEL_BG: Hsla = Hsla { h: 228.0 / 360.0, s: 0.26, l: 0.08, a: 0.94 };
pub const GLASS_BORDER: Hsla = Hsla { h: 0.0, s: 0.0, l: 1.0, a: 0.10 };
pub const HAIRLINE_SUBTLE: Hsla = Hsla { h: 0.0, s: 0.0, l: 1.0, a: 0.08 };
pub const HAIRLINE_BRIGHT: Hsla = Hsla { h: 0.0, s: 0.0, l: 1.0, a: 0.22 };

#[allow(dead_code)]
pub fn glass_pill_bg() -> Hsla {
    hsla(0., 0., 1., 0.06)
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

pub fn apply(cx: &mut App) {
    Theme::change(ThemeMode::Dark, None, cx);
    Theme::update(cx, |theme| {
        let color = |hex: u32| -> Hsla { rgb(hex).into() };
        theme.background = color(BG);
        theme.foreground = color(INK);
        theme.muted_foreground = color(DIM);
        theme.border = color(LINE);
        theme.input = color(LINE);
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
