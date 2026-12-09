---
name: borders-and-edges
description: No resting decorative border on any of the six surfaces; cards and panels separate by tone; every kept edge uses the token of its role.
severity: high
references:
  - foundation.borders
  - foundation.tokens
---

Measure rendered pixels, not token pairs. In PR #763 the token pair for the dark hero bottom edge was 1.25:1, but the render measured 1.03–1.17:1 on its left side.

CI already blocks these, so do not grade them again: the ast-grep rules `ui-no-line-border`, `kt-no-line-border`, `swift-no-line-border` and `rs-no-line-border` (error severity, changed lines only, `scripts/ci/ast_grep_changed.py`), and `test/android-phone-borders.test.js`, `test/ios-borders.test.js`, `test/desktop-borders.test.js` and `test/tv-borders.test.js`. Grade what the regexes cannot see.

1. Role for every resting edge. Find every resting edge in the diff: border, outline, stroke, strokeBorder, BorderStroke, border_color, or a box-shadow ring. Map each one to one role in `design/ui-contract.json` `borders.restingBorderAllowedFor`. Each role has one token (web / Android / iOS and tvOS / desktop):
   - Text input: `--field-edge` / `FieldEdge`, `TvFieldEdge` / `fieldEdge` / `FIELD_EDGE`.
   - Artwork: `--art-edge` / `ArtEdge`, `TvArtEdge` (`Modifier.tvOpticalFrame` only on artwork) / `artEdge` / `ART_EDGE`.
   - Dense list divider: `--divider` / `ListDivider`, `TvDivider` / `divider` / `DIVIDER`.
   - Floating surface with no scrim: `--float-edge` / `FloatEdge`, `TvFloatEdge` / `floatEdge` / `FLOAT_EDGE`.
   - Control over video or hero art: `--over-video-edge` / `OverVideoEdge`, `TvOverVideoEdge` / `overVideoEdge` / `OVER_VIDEO_EDGE`.
   - Selected, error, warn, drop target: a state color (`--brand`, `--ring`, `--ok`, `--warn`, `--bad` / `Brand`, `BrandRing`, `TvBrandRing`, `Accent`, `Warn`, `Danger` / `brand`, `brandRing`, `ok`, `warn`, `bad` / `BRAND`, `RING`, `ACCENT`, `WARN`, `DANGER`).
   FAIL when a resting edge has no role, or uses the token of a different role.
2. Regex blind spots. FAIL on any of these at rest:
   - A border color that is not white and not a line token: `rgba(0,0,0,.1)`, a grey hex, `color-mix(...)`, `var(--dim)`, `TvDim`, `Color.Gray`, `.gray.opacity(...)`, a Rust `rgb(0x...)` literal.
   - A ring written color first (`white 0 0 0 1px`), or a ring 2 px or wider that does not mark a state.
   - A custom property or constant that aliases a line token.
   - `Divider()` used as a card edge.
   - An inactive state branch that draws a dim line. It must be transparent: `transparent`, `Color.Transparent`, `.clear`, `transparent_black()`.
3. Tonal separation.
   - Dark: a new card or panel is 1.20:1 or more against the fill directly behind it, measured on the render. `--raised` #1c2030 on `--bg` #06070a is 1.25:1; TV and desktop use the same pair. On `--surface` #11141c the same fill is only 1.14:1, which fails.
   - Rows, tags and tiles inside a card use `--card-step`, which is 1.12:1 by design. They are content, not separate surfaces. Do not nest a card in a card: it gets the same fill and no edge (src/ui.js:205–206).
   - On dark, a shadow is not a separator.
   - Light (web; the Android phone, iOS and desktop theme files have no light scheme): `--card-fill` #fff on `--bg` #f1f3f6 is 1.11:1, so a light card also carries `--elevation-card` (contract `cardsAndPanels.light`: tone plus `elevation.card`). FAIL when a light card has neither a fill step nor the elevation.
   - Android TV panels use `Modifier.tvPanel`, which defaults to `TvCardElevated` (CI test).
4. Kept edges keep their contrast in the render: a field edge is 3:1 or more against `--bg`, `--surface` and `--raised`. Tokens: 3.10:1 on dark `--raised`, 3.33:1 on light `--bg`.

Report each FAIL as file:line, the role the edge should have, and the token to use. Grade only the diff. Code that was already there is debt, not a regression.
