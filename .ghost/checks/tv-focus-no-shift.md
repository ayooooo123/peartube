---
name: tv-focus-no-shift
description: Every D-pad focusable on Android TV and tvOS shows an explicit ring, with no layout shift, no clipping and no lost focus.
severity: high
references:
  - context.tv-focus
---

CI already checks part of this: `test/tv-borders.test.js` (ring tokens stay on the primitives, `tvPanel` defaults to `TvCardElevated`, no resting line border, and no focus-conditional `.padding(` in the named poster and button primitives) and the ast-grep rules `kt-no-line-border` and `swift-no-line-border`. Grade the rest.

1. Explicit ring. Every focusable element draws a ring. FAIL on the platform default focus, a ripple or overlay highlight, or scale alone. Prefer the primitives: Android TV `TvFocusButton`, `TvFilterChip`, `TvFocusableCard`, `TvSwitchRow`, `TvTextField`, `Modifier.tvClickable`; tvOS `TvActionPillButtonStyle`, `TvChipButtonStyle`, and the poster cards that use `TvStroke.tvFocus`.
2. Ring color: `TvWhite`, `TvPearl` or `TvBrandRing` (tvOS `Color.white` or `TvColor.brandRing`). FAIL on a focus ring in `TvLine`, `TvDivider`, `TvDim` or a brand color at alpha. The ring is 3:1 or more against the pixels without focus and against the surface around it. Token pairs on `TvCardElevated`: white 16.2:1, pearl 13.0:1, brand ring 8.25:1.
3. Ring width: the same as the primitive that the code extends, and never below 2 dp or 2 pt. Today: Android TV primitives 2 dp (`TvStrokeFocus`); tvOS pills and chips 3 pt; tvOS `TvMusicTopNavPill` 2.5 pt; tvOS poster cards 4 pt (`TvStroke.tvFocus`). The contract asks for `stroke.tvFocus` (4) on TV; this check accepts the current primitive widths until the owner decides.
4. Zero layout shift. Focus can change color, the ring, `graphicsLayer` scale or `scaleEffect` up to 1.06, and shadow. Focus must not change padding, size or frame, offset, font size, font weight or line count. Measure: the bounds of the focused node and of its siblings are the same before and after focus (Compose semantics bounds or `onGloballyPositioned`; XCUITest frames). CI catches only the focus-conditional `.padding(` patterns.
5. No clipping. The focused item, with its ring and its scale, stays fully visible inside its row or LazyRow, and inside the overscan safe area (48 x 27 dp, tokens `tv.overscan`).
6. Focus is never lost. Each D-pad move lands on a visible element. An overlay puts focus on Close or on its first action when it opens (`TvModalOverlay` `autoFocusClose`). When it closes, focus goes back to the element that opened it (contract `tvOverlaysStayInTreeWithFocusRestore`).
7. TV text: caption 15 sp or pt or more, body 18 or more (tokens `tv.type`).

Grade only the diff. This check flags known debt on day one; it is not a regression:
- `TvFocusButton` (SemiBold to Bold) and `TvFilterChip` (Medium to Bold) change font weight on focus. This can widen a wrap-content control and move its siblings. Not measured yet.
- The `TvModalOverlay` subtitle and the `TvFilterChip` label are 13.sp, under the 15 caption floor.
