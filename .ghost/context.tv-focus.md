---
for: Building or editing Android TV Compose or tvOS SwiftUI screens, D-pad focus rings, focusable cards or controls, TV overlays, or TV typography and overscan layouts.
materials:
  - android/tv/src/main/kotlin/com/peartube/receiver/TvTheme.kt
  - tvos/App/TvTheme.swift
  - test/tv-borders.test.js
---

## Usage

On 10-foot TV surfaces, focus is the primary pointer. Every focusable element must show an unmistakable, high-contrast focus ring without moving or shrinking artwork, siblings, or layout bounds.

## Rules

- **Explicit focus rings:** Every focusable element draws an explicit high-contrast ring using `TvWhite`, `TvPearl`, or `TvBrandRing` on Android TV and `Color.white` or `TvColor.brandRing` on tvOS (`>= 3.0:1` against both unfocused pixels and surrounding surface). Prefer existing TV primitives (`TvFocusButton`, `TvFocusableCard`, `TvSwitchRow`, `TvTextField`, `Modifier.tvClickable`, `TvActionPillButtonStyle`, and poster card components).
- **Ring width:** Use `stroke.tvFocus` (`4dp` / `4pt`, `TvStrokeTvFocus` / `TvStroke.tvFocus`) for artwork and poster cards. When extending an existing TV control primitive, match its ring width (`>= 2dp/pt`: Android TV primitives `2dp`, tvOS action/filter buttons `3pt`, `TvMusicTopNavPill` `2.5pt`, tvOS poster cards `4pt`) and never narrow it.
- **Zero layout shift:**
  - Draw focus rings as non-layout overlays: `matchParentSize()` overlay borders in Android TV Compose and `.overlay(shape.strokeBorder(...))` in tvOS SwiftUI.
  - Keep padding, frame size, offset, font size, font weight, and line count constant across focused and unfocused states.
  - Express focus lift only through render-only transforms (`graphicsLayer` / `scaleEffect` up to `1.06`) and shadow.
- **Overscan and clipping:** Keep focused rings and scale transforms unclipped inside horizontal rows/LazyRows and inside the `48 x 27` overscan safe area (`tv.overscan`).
- **Overlay lifecycle:** TV overlays stay mounted in tree, move initial focus to Close or the first action on open (`TvModalOverlay` `autoFocusClose`), and restore focus to the opener on close (`tvOverlaysStayInTreeWithFocusRestore`).
- **TV typography floor:** Keep captions `>= 15sp/pt` and body copy `>= 18sp/pt` (`tv.type`).

## Never

- Never rely on platform default focus, ripple-only highlights, scale-only emphasis, or low-contrast tokens (`TvLine`, `TvDivider`, `TvDim`) for D-pad focus — instead draw an explicit high-contrast ring with `TvWhite`, `TvPearl`, `TvBrandRing`, or `Color.white`.
- Never use focus-conditional `.padding(...)` or size/weight changes that shrink artwork or shift sibling controls — instead keep layout geometry constant and draw the focus ring as an overlay.
- Never unmount a TV overlay without restoring focus to the control that opened it — instead keep the overlay in tree and restore focus explicitly on close.
