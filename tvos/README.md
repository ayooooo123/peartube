# PearTube for Apple TV (tvOS)

A native SwiftUI app for Apple TV (tvOS 17.0 and later) porting PearTube's living-room Cinema UX from Android TV (`android/tv/`):

- **Floating frosted-glass top navigation bar** (`Home · Library · Discover · Search · Providers · Account`) with live relay status and wall clock.
- **Full-bleed Cinema Stage** with transparent PNG ClearLogos (`images.metahub.space`), vivid crossfading HD backdrops, metadata + bold `Ends at`, and edge-to-edge horizontal shelves (zero left cutoff bar).
- **20 curated zero-duplicate Home shelves**, **16 Movie / 14 TV Show Discover shelves**, and **7-column infinite-scrolling `See All` grids** with non-overlapping top-right item counters.
- **Extensive Watch History** (`200` items persisted in `recently-watched.json`, Home `Recently Watched` shelf, dedicated `Watch History` screen, and `Library -> History` tab with `All`, `In Progress`, `Movies & Shows`, and `Videos` filters, plus exact watched-episode resume).
- **Persistent Search History** (`40` items persisted in `search-history.json`, `Recent Searches` strip, live `Recent:` suggestions, context-menu removal, and `Clear History`).
- **Hardware-accelerated `AVPlayer` playback** with Siri Remote **Quick-Seek Overlay** (progressive step acceleration `10s -> 30s -> 60s -> 120s`, 280 ms debounce, live `Ends at`), full translucent Apple TV HUD, and `Stream & Decoder Info` sheet.
- **PearTube Relay & LAN Bonjour discovery** (`_peartube-cast._tcp`, `_peartube._tcp`) with seamless zero-config public Cinemeta catalog fallback.

## Build & Run

Requires Xcode with a tvOS Simulator runtime, XcodeGen, and Node.js.

```sh
# Regenerate PearTubeTV.xcodeproj from tvos/project.mjs
node tvos/project.mjs

# Run unit tests + Apple TV 4K Simulator XCUITest E2E suite + export screenshots
sh tvos/run-tvos-e2e.sh
```

Screenshots from the E2E run are exported to `tvos/build/e2e-screenshots/`.
