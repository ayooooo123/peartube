---
for: Building or editing .home-hero, .watch-hero, .tonight-card, hero scrims, hero controls, hero progress bars, hero focus styles, or any UI placed over backdrop art or video in dark or light themes.
materials:
  - src/ui.js
  - test/hero-contrast.test.js
---

## Usage

A hero (`.home-hero`, `.watch-hero`, `.tonight-card`) is always a dark cinematic stage across dark, explicit light (`html[data-theme='light']`), and system light (`prefers-color-scheme: light`). Every element inside a hero must remain theme-invariant and legible even over a pure `#ffffff` backdrop at both `1440px` and `390px`.

## Rules

- **Obsidian scrims:** Hero `::after` scrims paint obsidian `rgba(6,7,10,α)` in every theme, never `var(--bg)`. Layer order is `var(--hero-lip)`, then the 90deg left scrim, then the 180deg bottom scrim ending at `var(--hero-end)`.
- **Theme-invariant token allowlist inside heroes:** Use only `--on-media`, `--on-media-dim`, `--on-media-line` (never as a decorative border), `--on-media-accent` (`#c2adff`), `--over-video-edge`, `--pearl`/`--pearl-ink`, and hero white-alpha surfaces. State colors (`--ok`, `--warn`, `--bad`) are permitted only when verified `>= 3.0:1` on the stage in light theme. Computed colors, backgrounds, borders, and outlines of hero elements must stay identical across dark, explicit light, and system light themes.
- **Resting borders inside heroes:** Use none (`0`) or `--over-video-edge` only.
- **Contrast thresholds:**
  - All hero text `>= 4.5:1`; eyebrow, 2-line title, facts, and Details button `>= 7.0:1` over `#ffffff` in both themes at `1440px` and `390px`.
  - Progress fill (`.hero-prog > i`) and selected/active hero state controls: `>= 3.0:1` against both the adjacent scrim and the unselected/track state (never distinguish state by hue alone).
  - Focus ring inside heroes: `--on-media-accent`, `>= 2px`, `>= 3.0:1` at the 10th percentile against unfocused pixels. Never let theme `--ring` override hero `:focus-visible`.
- **Interactive hero controls and flow:**
  - Size every interactive hero control to `>= 44 x 44` CSS px at every viewport width.
  - Keep layout shift `<= 0.5px` on hover, focus, and state changes (no font-weight or border-width jumps).
  - Never push the primary hero action (`Play`/`Continue`) out of the initial `390 x 844` viewport or reorder keyboard tab order ahead of it.
  - Scope hero CSS rules strictly to hero containers (`.home-hero`, `.watch-hero`, `.tonight-card`) so they never leak onto page content outside heroes.
- **Bottom lip and artwork visibility:**
  - Dark theme keeps `--hero-lip` (`linear-gradient(180deg, transparent 80%, var(--raised) 100%)`) and `--hero-end: var(--raised)` so the bottom edge holds `>= 1.20:1` against `--bg` across the full width. Light theme sets `--hero-lip: none` and `--hero-end: rgba(6,7,10,.96)`.
  - Desktop (`>= 701px`) top-right artwork visibility stays `>= 95%` (keep the top 180deg scrim stops at `0`, `.02`, and `.12` at `0%`, `12%`, and `28%`). Narrow (`<= 700px`) strengthens the full-width scrim to protect full-width text over bright backdrops.

## Never

- Never paint `var(--bg)` in a hero scrim — instead paint obsidian `rgba(6,7,10,α)` ending in `var(--hero-end)`.
- Never use theme-switching tokens (`--text`, `--dim`, `--wash`, `--wash-hover`, `--brand`, `--brand-hover`, `--brand-soft`, `--ring`, `--focus`, `--on-brand`, `--line`, `--divider`, `--field-edge`, `--art-edge`, `--float-edge`, `--surface`, `--raised`, `--bg`, `--card-fill`, `--card-step`) or unadapted theme-colored page classes inside a hero — instead style hero elements exclusively with the `--on-media-*`, `--over-video-edge`, `--pearl`, and white-alpha tokens above.
- Never use `--brand` or `--ring` for hero progress fill or hero `:focus-visible` — instead use `--on-media-accent` (`#c2adff`), which stays legible in light theme.
