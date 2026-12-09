---
for: Styling cards, panels, dialogs, inputs, dividers, artwork frames, floating surfaces, or any resting border, outline, stroke, or box-shadow ring on any surface.
materials:
  - design/ui-contract.json
  - src/ui.js
---

## Usage

Cards and panels carry no resting border on any of the six surfaces. Separation comes from tonal stepping in dark mode and tonal stepping plus `elevation.card` in light web mode. Borders exist only where they perform one of the nine functional roles in `design/ui-contract.json` (`borders.restingBorderAllowedFor`).

## Rules

- **Dark tonal separation:** Cards and panels on `bg` take `raised` (`>= 1.20:1` measured on render; `--raised` on `--bg` is `1.25:1`). Children nested inside a raised container step down to `surface` or `bg`, or use `--card-step` on web. Shadows do not substitute for tonal separation on dark surfaces.
- **Light web separation:** Cards take `--card-fill` (`--surface`) with `border: 0` and `box-shadow: var(--elevation-card, none)`. Lifted containers redefine `--surface` and `--raised` to `--card-fill` and `--card-step`.
- **Per-surface borderless card/panel helpers:**
  - Web (`src/ui.js`): `--card-fill` + `--elevation-card` (`border: 0`).
  - Desktop GPUI (`desktop/src/theme.rs`): `card_surface()` (`CARD_ELEVATED`).
  - Android phone (`Theme.kt`): `Modifier.cardSurface(shape, level = CardElevated)`.
  - iOS (`Theme.swift`): `.ptCard(fill: PTColor.raised)`.
  - Android TV (`TvTheme.kt`): `Modifier.tvPanel(level = TvCardElevated)`.
  - tvOS (`TvTheme.swift`): `.tvPanel(fill: TvColor.raised)`.
- **Allowed resting-edge roles (the exact nine in `design/ui-contract.json`):**
  - `textInput`: `--field-edge` / `FieldEdge`, `TvFieldEdge` (`fieldColors()`, `TvTextField`) / `PTColor.fieldEdge`, `TvColor.fieldEdge` (`.ptFieldChrome()`, `.tvFieldChrome()`) / `field_edge()` (`FIELD_EDGE`, `>= 3:1` WCAG 1.4.11).
  - `artEdge` (artwork only): `--art-edge` / `ArtEdge` (`Modifier.opticalFrame`), `TvArtEdge` (`Modifier.tvOpticalFrame`) / `artEdge` / `art_edge()`.
  - `denseListDivider`: `--divider` / `ListDivider`, `TvDivider` / `PTColor.divider` (`PTDivider`), `TvColor.divider` / `divider()`.
  - `floatingNoScrim`: `--float-edge` / `FloatEdge`, `TvFloatEdge` / `floatEdge` / `float_edge()`.
  - `overVideo`: `--over-video-edge` / `OverVideoEdge`, `TvOverVideoEdge` / `overVideoEdge` / `over_video_edge()`.
  - `selected`, `error`, `warn`, `dropTarget`: state tokens (`--brand`, `--ring`, `--ok`, `--warn`, `--bad` and native equivalents `Brand`, `BrandRing`, `TvBrandRing`, `Accent`, `Warn`, `Danger`, `BRAND`, `RING`, `ACCENT`, `WARN`, `DANGER`).
- **Inactive state branches:** Draw transparent (`transparent`, `Color.Transparent`, `Color.clear`, `transparent_black()`), never a dim hairline.
- **Automated lint gates:** All four `ast-grep` border rules (`ui-no-line-border`, `kt-no-line-border`, `swift-no-line-border`, `rs-no-line-border`) enforce `severity: error` on changed lines, backed by `test/*-borders.test.js`.

## Never

- Never draw a resting border on cards, panels, sheets, or non-artwork containers with `line`, `TvLine`, `GlassBorder`, `FloatingDockBorder`, `HAIRLINE_*`, or white alpha — instead separate by tone using the surface helper above.
- Never bypass regex lints with untokenized grey borders (`rgba(0,0,0,.1)`, `color-mix`, `var(--dim)`, `Color.Gray`, color-first `box-shadow` rings) or line-token aliases — instead omit the border or map it to one of the nine contract roles.
- Never nest a raised card directly inside another same-tone raised card — instead step nested rows down to `surface`/`bg` or `--card-step`.
- Never apply `Modifier.opticalFrame`, `Modifier.tvOpticalFrame`, or `optical_hairline_color()` to non-artwork containers — instead reserve them strictly for artwork surfaces.
