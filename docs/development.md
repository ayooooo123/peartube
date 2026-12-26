# Build, test and release

## Run from source

Requires Node >= 22 (`22.21+`/`24.9+` for `worklet/bare-kit.sh`) and `git`:

```sh
npm install
npm start                     # founds a channel, serves http://127.0.0.1:8174/
npm test                      # core, network, and cast suites on local testnet
npm run test:cast             # Cast & TV receiver E2E
node test/ui.e2e.js           # web UI E2E in headless Brave
npm run e2e:sm                # state machines: acquire, playback, storage, account, discover, TV (engine flows + JVM tests)
npm run e2e:sm -- --list      # which flows and test classes each area runs; --area, --lane, --runtime=rust select
```

`npm start` needs the links that the `postinstall` script makes. If your npm skips install scripts (`ignore-scripts=true`), run `npm run postinstall` once. Without it the relay stops with `Cannot find module 'os'`.

[AGENTS.md](../AGENTS.md) lists the lint and fast-check commands.

## Platform builds and release gates

```sh
sh worklet/bare-kit.sh                               # build QuickJS/V8 bare-kit
sh android/release.sh [--engine js|rust|both]        # signed arm64 phone APK
sh android/release-tv.sh [--engine js|rust|both]     # signed arm64 TV APK
npm run app                                          # macOS PearTube.app (npm run app:rust)
sh desktop/bundle.sh [--receiver] [--engine js|rust|both] --zip
python3 sync-player.py [--local]                     # pin or local-link peartube-media
python3 sync-native.py check                         # check Rust port contract drift
python3 release-check.py                             # release pin & open-PR gate
```

`sh web/build.sh` rebuilds the WebAssembly player (`web/assets/peartube_web.wasm`, `peartube_web_lite.wasm`, and the on-demand software video codec packs `peartube_web_h264.wasm`, `peartube_web_h265.wasm`, `peartube_web_vp9.wasm`, `peartube_web_av1.wasm`, each with `.gz` and `.br` siblings). Run it and commit the outputs after changing `web/` sources or the pinned `peartube-media` revision: `test/player-pin-sync.test.js` compares only the Cargo manifests and lockfiles, not the built WASM.

Android release APKs are built and signed only on the release Mac (`android/release.sh` / `android/release-tv.sh` pass `-Ppeartube.signRelease` and verify the pinned release key).
