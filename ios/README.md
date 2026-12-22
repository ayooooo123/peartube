# PearTube for iOS

Development target for iOS 17+ (not a published release). Native SwiftUI sender, library, and fullscreen local player embedding the QuickJS/Bare P2P worklet and Rust `peartube-media` (`AppleBackend`). Receiver mode belongs to `android/tv/` and `PearTubeReceiver`, not iOS.

## Build

Requires Apple Silicon Mac, Xcode + iOS Simulator runtime, XcodeGen, Node 22.21+/24.9+, CMake 4+, Ninja, Rust (`aarch64-apple-ios`, `aarch64-apple-ios-sim`), installed `npm` dependencies, and FFmpeg (for E2E fixtures).

```sh
node ios/project.mjs
xcrun simctl list devices available
xcodebuild -project ios/PearTube.xcodeproj -scheme PearTube \
  -destination 'platform=iOS Simulator,id=<simulator-UDID>' \
  -derivedDataPath ios/build/simulator build
```

`node ios/project.mjs` regenerates `PearTube.xcodeproj` from `package.json`. Never commit long-lived signing preferences into generated project files.

## Free Sideloading (Apple External Boundaries)

No paid Apple Developer membership, JIT entitlement, raw multicast entitlement, or jailbreak is required. A free Apple ID still requires Apple signing/provisioning (**Developer Mode + USB alone does not provide a profile**).

- **Via Xcode (Personal Team):** sign into your Apple ID in Xcode Settings -> Accounts, enable Automatically manage signing on the **PearTube** target if prompted, then install via `devicectl` (USB or paired `localNetwork` wireless):
  ```sh
  sh ios/install.sh <Personal-Team-ID> <iPhone-UDID>
  ```
  Never enter Apple ID passwords into commands or chat. The dev bundle ID (`com.peartube.app.dev`) installs beside `com.peartube.app`.
- **Via AltStore Classic / SideStore:** build an unsigned arm64 IPA (`ios/build/PearTube-<version>-ios-arm64.ipa`) with `sh ios/package.sh` (or pass an existing signed `PearTube.app` path to strip its profile/signature without rebuilding). Free-account apps expire every **7 days** and Apple enforces a **3 active sideloaded apps** limit (including AltStore/SideStore). Use AltStore Classic (not AltStore PAL).

## OS & Hardware Verification Boundaries

- **Local Network vs Multicast (Apple TN3179):** `ios/bonjour.cjs` + `ios/Runtime/Bonjour.swift` route Bonjour through Apple APIs to avoid the restricted raw multicast entitlement; iOS still prompts for **Local Network** permission.
- **Background lifecycle:** iOS suspends background execution; iOS does not guarantee unlimited background seeding (TV receivers continue independently after cast handoff).
- **Physical iPhone required:** never certify Local Network permission, real peer/TV discovery, 6-char/QR pairing, camera QR scanning, cast handoff/return, background/resume, orientation, or audio/video output from Simulator runs. Stop automation if a system/auth prompt appears.
- **E2E commands:**
  ```sh
  node ios/e2e.mjs --simulator <simulator-UDID> [--lan]
  node ios/e2e.mjs --simulator <simulator-UDID> --apple-tv <Apple-TV-simulator-UDID>
  node ios/e2e.mjs --device <iPhone-UDID> --team <Personal-Team-ID> --lan
  ```
  `--apple-tv` runs only the test that casts music to the tvOS app: it builds and starts that app, checks that the TV plays, and shuts both simulators down. The other runs leave this test out and say so.

  For account-free first-run tests against a remote fixture host: on that host, supply a small film that runs for at least 15 seconds (playback must progress for at least two seconds) and run `node ios/first-run-network.mjs film.mp4 --serve <host-IPv4>`. Keep its input open (end of input stops the fixture relay). Copy its one line of JSON to `ios/build/private-e2e/fixture.json`, run `node ios/project.mjs` again after copying the fixture (the project includes it only if it exists at generation time), then run under `/usr/bin/lockf /tmp/mac-heavy.lock`:
  ```sh
  /usr/bin/lockf /tmp/mac-heavy.lock xcodebuild -project ios/PearTube.xcodeproj \
    -scheme PearTube -destination 'platform=iOS Simulator,id=<simulator-UDID>' \
    -derivedDataPath ios/build/simulator -parallel-testing-enabled NO \
    -only-testing:PearTubeUITests/FirstRunTests -resultBundlePath ios/build/FirstRun.xcresult test
  ```
  Check that all three `FirstRunTests` ran and none was skipped. Stop the fixture with Ctrl-C, shut down the simulator, and remove the copied JSON. Keep raw XCTest bundles, fixture keys, and pairing-code screenshots out of exported evidence.
