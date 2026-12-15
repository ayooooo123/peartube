# PearTube for Apple TV (tvOS)

Native SwiftUI app for Apple TV (tvOS 17.0+) built on `AVPlayer`, LAN Bonjour discovery, and PearTube relay/Cinemeta catalogs.

## Build & Run

Requires Xcode with a tvOS Simulator runtime, XcodeGen, and Node.js.

```sh
node tvos/project.mjs       # regenerate PearTubeTV.xcodeproj
sh tvos/run-tvos-e2e.sh     # unit tests + Apple TV 4K Simulator XCUITest E2E
```

E2E screenshots are exported to `tvos/build/e2e-screenshots/` (untracked).
