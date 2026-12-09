---
name: layout-targets-contrast
description: A changed screen fits every breakpoint with no overflow, clipping or overlap, and keeps touch targets, visible focus, safe overlays, WCAG contrast and plumbing-free copy.
severity: high
references:
  - foundation.tokens
  - foundation.media-shell
---

Web: run headless Brave from `$PUPPETEER_EXECUTABLE_PATH` with a new `--user-data-dir`, in dark and light, and stop it when done. Native: apply the same limits to device or simulator screenshots. Measure rendered pixels, not token pairs.

1. Breakpoints: 390, 600, 700, 701, 768, 1024, 1280 and 1440 px wide, plus 390 x 500 for a phone with the keyboard open. At each size:
   - `document.documentElement.scrollWidth <= innerWidth`.
   - No label is clipped: `scrollWidth <= clientWidth`, unless the label has an intended ellipsis and the full text is in `title` or `aria-label`.
   - Interactive rects do not overlap.
   - With the keyboard open, the focused field and its submit control stay visible.
2. Targets: 44 x 44 CSS px (pt, dp) or more at 700 px and below and on `pointer: coarse`. Hero controls are 44 px at every width. Elsewhere 24 x 24 or more (WCAG 2.5.8). Known debt: above 700 px on a touch screen, `.btn` is 36 px and `.seg-btn` is 30 px. `#pSkipPrompt .btn, #pUpNext .btn` (src/ui.js:603) set 32 px, and that ID selector outranks the 44 px phone rule (from the CSS cascade; not rendered).
3. Contrast: text 4.5:1 or more. Non-text 3:1 or more: field edges, icons, state marks, focus rings, progress. Tokens: `contrast.body` 4.5, `contrast.nonText` 3.0.
4. Focus and forms: every control shows a ring (web: 2 px `--ring` with a 2 px offset; `--on-media-accent` inside a hero). `outline: none` only with a replacement (contract `neverOutlineNoneWithoutReplacement`). Tab order follows the visual order. Enter submits a form. A second press does not submit twice. Errors show next to their field.
5. Overlays (dialog, sheet, menu, popover, drawer): an outside click or tap, Escape, Back and a visible Close all close it; unsaved input is kept or the user confirms the loss. Focus moves in, stays in, and goes back to the opener. The page behind does not scroll. Only one overlay is open at a time.
6. Main task: one tap from the top of the screen, with no scroll, at 390 x 844.
7. No plumbing on primary screens: no ports, hashes, peer counts, queue or job IDs, engine or protocol names, or raw JSON. Hints are 12 words or fewer; `test/ui-taste-invariants.test.js` checks some of them.

Report each FAIL with the selector, the viewport and the fix. Grade only the diff.
