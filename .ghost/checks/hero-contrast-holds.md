---
name: hero-contrast-holds
description: Hero and over-media elements keep text, progress, focus, state and lip contrast in dark, light and light-media themes over the worst backdrops.
severity: high
references:
  - context.hero-scrim
---

Scope: anything inside `.home-hero`, `.watch-hero` and `.tonight-card`, player chrome over video, and TV heroes.

Measure rendered pixels, not token pairs. Sample text against a twin render with the text hidden. CI checks some of these limits from CSS math only (`test/hero-contrast.test.js`): eyebrow, 2-line title, facts and Details at 7.0:1 or more over pure white at 1440 and 390; dark lip 1.2:1 at x = 7%, 50% and 93%; top-right art 95% or more; progress fill and focus ring 3:1 at five fixed points.

Token rule. A hero is a dark stage in both themes. Inside a hero, use only values that do not change with the theme: `--on-media`, `--on-media-dim`, `--on-media-line`, `--on-media-accent`, `--over-video-edge`, `--pearl` with `--pearl-ink`, and the white alphas of the hero `.btn`. FAIL on a token that changes in light: `--text`, `--dim`, `--wash`, `--wash-hover`, `--brand`, `--brand-hover`, `--brand-soft`, `--ring`, `--focus`, `--on-brand`, `--line`, `--divider`, `--field-edge`, `--art-edge`, `--float-edge`, `--surface`, `--raised`, `--bg`, `--card-fill`, `--card-step`. Shared page classes that use these tokens (for example `.chip`, `.seg-btn`, `.hint`) fail inside a hero too. A state color (`--ok`, `--warn`, `--bad`) is allowed when it still reaches 3:1 on the stage in light; the saved dot measures 3.15–3.64:1. Fast screen: the computed color, background, border and outline colors of a new hero element are the same in dark, light and light-media, except for a state color.

Conditions: dark; light (`html[data-theme='light']`); light-media (`data-theme='system'` or no attribute, with `prefers-color-scheme: light`). Backdrops: none, pure white, bright photo. Widths: 390, 600, 700, 701, 768, 1024, 1280, 1440. Titles: 1 line, 2 lines, long.

Limits:
- Text: 4.5:1 or more everywhere. The eyebrow, the 2-line title, the facts line and Details stay at 7.0:1 or more over pure white. At the final PR #791 head (f0cac8901) all hero text measured 9.40:1 or more, so a value under 7.0 is a regression.
- Progress: fill against its track 3:1 or more, and fill against the scrim 3:1 or more. Sample the start and the end of the bar. The rightmost CI sample is at x = 0.57; at 701 px the bar ends at x = 0.63, and the end measured 2.94:1 over pure white. Current values: 3.57–4.37:1 against the track, 8.99:1 or more against the scrim.
- Focus ring inside a hero: outline color `--on-media-accent` (the shared hero `:focus-visible` rule, src/ui.js:1146). Ring pixels against the same pixels without focus: 3:1 or more at the 10th percentile. In light, `--ring` measured 3.15–3.53:1 at the median and 2.99:1 at the 10th percentile, which fails this gate. `--on-media-accent` measures 8.9–10.3:1 at the median.
- Selected and other state marks: 3:1 or more against the pixels next to them. A difference in hue only fails: the PR #791 light fill measured 1.01–1.21:1 against its track.
- Dark bottom lip: the last hero row against `--bg` is 1.20:1 or more at x = 5%, 50% and 95%, at 390 and 1440. In light, `--hero-lip` is `none` and stays `none`.
- At 701 px and wider, the top-right art shows through at 95% or more. The top 180deg stops stay at 0, .02 and .12 at 0%, 12% and 28%.
- Outside the hero rects, the render does not change. Up to 8 px of 1–2/255 anti-alias noise at the header pill at 390 and 600 is known.
- A new theme variable is set in both `html[data-theme='light']` and the `prefers-color-scheme: light` block. The light-media run proves it.

Report the lowest value per element with its theme, backdrop and width.
