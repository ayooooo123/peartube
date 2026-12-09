---
for: Designing or changing navigation rooms, mobile tabs, top bar or menu items, media cards, posters, title headers, audio/video playback handoff, overlays, touch targets, or viewer-facing copy and hints.
materials:
  - design/ui-contract.json
  - src/ui.js
---

## Usage

PearTube presents one unified media library with calm, ordinary language and strict chrome limits. Keep primary screens focused on media and playback; keep network diagnostics inside `Under the Hood`.

## Rules

- **Navigation shell (`design/ui-contract.json`):**
  - Rooms: `Home`, `Watch`, `Listen`, `Discover` (mobile primary tabs: `Home`, `Watch`, `Listen`).
  - Exact `Menu` labels: `Search & Discover`, `Add Link`, `Downloads & Activity`, `TVs & Cast`, `Devices & Pairing`, `Under the Hood`, `Settings & Vault`.
  - Chrome caps: `maxTopBarItems: 2`, `maxFloatingBottomPills: 2`.
  - Use the canonical `testIds` (`nav.*`, `search.field`, `library.*`, `filters.*`, `player.*`, `cast.remote`, `settings.*`) rather than inventing new IDs.
- **Media and privacy invariants:**
  - Aspect ratios: posters `2:3` (`180` grid, `168` rail, `132` detail), backdrops and episodes `16:9`, albums `1:1`.
  - No corner play overlays on posters (`noCornerPlayOverlayOnPosters`).
  - Title headers never display raw filenames (`noRawFilenameInTitleHeader`); missing clear logos fall back to typography and never to posters (`clearLogoFallbackToTypography`, `logoNeverFallsBackToPoster`).
  - Video playback pauses music until the user explicitly presses play (`videoPausesMusicUntilUserPlays`).
  - Deferred media requires explicit source check (`mediaDeferredRequiresCheckSources`); copy-specific delete uses armed confirmation (`copySpecificDeleteUsesArmedConfirmation`); YouTube jobs omit percent progress (`youtubeJobsOmitPercentProgress`).
  - Private routing disables global relays and blocks clearnet art (`privateRoutingDisablesGlobalRelays`, `privateRoutingBlocksClearnetArt`).
  - TV overlays stay mounted in tree and restore focus to the opener on close (`tvOverlaysStayInTreeWithFocusRestore`).
- **Viewer-facing copy and hints:**
  - Use plain verbs and short, calm labels. Keep `.hint` and idle helper text to `12` words or fewer (`test/ui-taste-invariants.test.js`).
  - Keep ports, hashes, discovery keys, peer counts, job IDs, raw JSON, and protocol names off primary screens and inside `Under the Hood` (except the existing `Settings: relay mode` control).
  - Never expose internal token-set names (`LUMEN Cinema v2`) or `testIds` in viewer copy.
- **Targets, layout, and overlays:**
  - Touch targets: `>= 44 x 44` CSS px/dp/pt at `<= 700px`, on `pointer: coarse`, and for all hero controls; `>= 24 x 24` elsewhere (WCAG 2.5.8).
  - Keep the primary task reachable in one tap without scrolling at `390 x 844`, and avoid horizontal overflow (`scrollWidth <= innerWidth`) across `390` to `1440px`.
  - Overlays (dialogs, sheets, menus, popovers, drawers) close via outside tap/click, Escape/Back, and a visible Close control while trapping focus, restoring focus to the opener, locking background scroll, and allowing only one overlay at a time.

## Never

- Never place corner play badges on poster art or fall back from a missing clear logo to a poster image — instead render clean typography over the backdrop.
- Never surface raw filenames, hashes, ports, peer counts, or job IDs on primary browse or playback screens — instead show clean titles and keep diagnostics in `Under the Hood`.
- Never write hint copy longer than 12 words — instead tighten the sentence to one plain action or fact.
