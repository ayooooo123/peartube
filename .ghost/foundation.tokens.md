---
for: Choosing or updating colors, brand violet, surface tones, semantic edge tokens, typography, spacing, radii, strokes, light elevation, token codegen, or web CSS theme variables.
materials:
  - design/tokens.json
  - src/ui.js
  - android/app/src/main/kotlin/com/peartube/app/ui/Theme.kt
  - android/tv/src/main/kotlin/com/peartube/receiver/TvTheme.kt
  - ios/App/Theme.swift
---

## Usage

`design/tokens.json` (v2) is the single source of truth for PearTube visual values across all six surfaces. Read values directly from it rather than inventing near-miss colors, radii, strokes, or durations.

## Rules

- **Dark surface ladder:** `bg` < `surface` < `raised`. No `well` token exists. Native surfaces are dark-only.
- **Brand color:** `brand.decision` is `violet` (dark and light sets for `base`, `hover`, `ring`, `on`). `blue` is a defined alternate, not the active brand.
- **Source accents:** Use `source.*` (`youtube`, `soundcloud`, `rumble`, `odysee`, `peertube`) strictly for source badges, never as general UI chrome.
- **Edge roles vs `line`:** Use the five semantic edge tokens (`divider`, `fieldEdge`, `artEdge`, `floatEdge`, `overVideoEdge`) for their documented roles. Legacy `line` is a dense-list separator only and never a card edge.
- **Contrast floors:** Maintain `contrast.body` (`4.5:1`) for text and `contrast.nonText` (`3.0:1`) for inputs, icons, focus rings, progress fills, and state indicators.
- **Typography:** Tokens specify Inter for web, but native apps bundle no font file and render platform fonts (SF / Roboto). Never assume Inter is bundled on native surfaces.
- **Codegen and CI:** `npm run tokens:gen` (`scripts/gen-tokens.mjs`) generates four native targets from `design/tokens.json` and `design/ui-contract.json`: `ios/App/GeneratedTokens.swift` (shared by tvOS via `tvos/project.mjs`), `desktop/src/tokens_gen.rs`, and generated blocks in Android Mobile `Theme.kt` and Android TV `TvTheme.kt`. Treat generated outputs as derived artifacts, never sources.
- **Web CSS sync:** `scripts/gen-tokens.mjs` does not write `src/ui.js`. Instead, `npm run tokens:check` verifies inline CSS variables in `:root`, `html[data-theme='light']`, and `@media (prefers-color-scheme: light)` by value and rejects duplicate declarations.
- **Web-only `src/ui.js` variables:** `--on-media`, `--on-media-dim`, `--on-media-line`, `--on-media-accent`, `--card-fill`, `--card-step`, `--hero-end`, `--hero-lip`, `--brand-soft`, `--wash`, `--wash-hover`, and literal `rgba(6,7,10,α)` hero scrim stops live in `src/ui.js`, not `design/tokens.json`. Any new theme-dependent CSS variable in `src/ui.js` must be declared in both `html[data-theme='light']` and `@media (prefers-color-scheme: light)`.

## Never

- Never hardcode hex literals in Android Mobile Compose screens (`kt-no-hardcoded-hex-color` fails CI) — instead use semantic tokens from `Theme.kt`.
- Never hand-edit generated token blocks without updating `design/tokens.json` and running `npm run tokens:gen` — instead edit the JSON source and verify with `npm run tokens:check`.
- Never use `elevation.card` on dark surfaces — instead separate dark layers by tone (`raised` on `bg`).
