---
for: Unconditional PearTube brand stance, surface scope, and fallback policy.
---

PearTube is a premium media player with a find-anything backend: one library with separate Watch (video) and Listen (music) experiences across all sources. Viewers never see network plumbing on primary screens.

## Shared Ground Truth

Six surfaces share `design/tokens.json` and `design/ui-contract.json`: Relay Web (`src/ui.js`), Desktop GPUI (Rust), Android phone (Compose), iOS (SwiftUI), Android TV (Compose), and tvOS (SwiftUI).

- **No rebrand:** Violet (`#9b7bff` dark, `#7c3aed` light) is the chosen brand. Do not invent a new mark, display font, or palette.
- **Native type:** Tokens name Inter, but native surfaces bundle no font file and render SF or Roboto. Never assume Inter is bundled, and never show internal token-set names in viewer UI.
- **Core craft:** Separate cards and panels by tone rather than decorative line borders. Put media first on dark hero stages. Keep copy calm, plain, and concise (`<= 12`-word hints).

## If no guidance applies

Follow `design/tokens.json`, `design/ui-contract.json`, existing primitives on the target surface, and WCAG contrast floors (`4.5:1` text, `3.0:1` non-text) for reversible choices. Ask before changing shared tokens, cross-surface layout contracts, or brand identity. Never present provisional choices as ghost-backed guidance.
