# PearTube

PearTube is a self-hosted media library that streams your videos and music between your own devices, peer to peer.
It is for people who want to keep their media on their own hardware and play it on phones, desktops and TVs.

[![CI](https://github.com/ayooooo123/peartube/actions/workflows/ci.yml/badge.svg)](https://github.com/ayooooo123/peartube/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ayooooo123/peartube)](https://github.com/ayooooo123/peartube/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A relay imports links, stores each video in its own Hypercore, and shares blocks with phones, desktops, TVs, and other relays over HyperDHT or LAN mDNS. It is built on the [Holepunch](https://holepunch.to) stack.

> **Status:** 0.5.0 is a working release, not a finished product. Read [Known limitations](#known-limitations) before trusting it with data you cannot lose.

## Quickstart

Run a relay from source. You need `git` and Node >= 22.

```sh
git clone https://github.com/ayooooo123/peartube.git && cd peartube
npm ci
PEARTUBE_API_HOST=127.0.0.1 npm start
```

Open <http://127.0.0.1:8174/>. The first start creates your channel and keeps its data in `./peartube-data`. With `PEARTUBE_API_HOST=127.0.0.1`, only this computer can open the web UI and API.

For a relay that keeps running and serves your other devices, [install it with Docker, `systemd` or `launchd`](docs/relay-install.md) and set an API token.

## Apps

Download from the [latest release](https://github.com/ayooooo123/peartube/releases/latest):

| File | Target |
|---|---|
| `PearTube-<version>-arm64.apk` | Android phones and tablets (arm64) |
| `PearTubeReceiver-<version>-arm64.apk` | Android TV, Google TV, Fire TV, and Pi receivers |
| `PearTube-<version>-macos-arm64.zip` | Apple Silicon Macs, macOS 13+ |

Mac bundles are ad-hoc signed, not notarized; clear quarantine once:

```sh
xattr -dr com.apple.quarantine /Applications/PearTube.app
```

## Architecture

- **Relay:** `bin/relay.js` runs the engine in `src/` on the Bare runtime. One port serves the web UI, the `/v1` API, video, the Stremio addon and the M3U playlist.
- **Apps:** the Android, macOS and iOS apps embed the same engine as a Bare worklet. Android and macOS can also be built with the Rust engine from [peartube-native](https://github.com/ayooooo123/peartube-native), which `native.lock` pins.
- **Player:** [peartube-media](https://github.com/ayooooo123/peartube-media) decodes video in the Android, macOS and iOS apps and, as WebAssembly, in the browser. The tvOS app uses `AVPlayer`.

| Path | Holds |
|---|---|
| `src/`, `bin/` | Engine, relay, HTTP API and web UI |
| `worklet/` | The engine as the apps embed it |
| `android/`, `desktop/`, `ios/`, `tvos/` | Native apps; `android/tv/` is the TV receiver, `desktop/` the Mac app |
| `web/` | WebAssembly player |
| `spec/`, `design/` | Wire schemas, design tokens |
| `test/`, `ast-grep/`, `bench/` | Tests, code rules, benchmarks |

## Documentation

- [Install a relay](docs/relay-install.md): Docker, HTTPS, `systemd`, `launchd`
- [Settings](docs/settings.md): settings and environment variables
- [HTTP API](docs/http-api.md): routes, access rules, job states
- [Build, test and release](docs/development.md): commands for each platform
- [iOS](ios/README.md), [tvOS](tvos/README.md), [benchmarks](bench/README.md), [web demo deploy](web/demo/DEPLOY.md)
- [Account storage mesh](STORAGE_MESH.md): a proposal, not current behavior

## Privacy and architecture boundaries

- **Corestore holds public data only:** replication serves any stored core a peer can name. Private credentials, source URLs, feed URLs, and tokens live in local `0600` files (`settings.json`, `jobs.json`, `identity.json`) and are never replicated. The title of every entry is public, also of a private video: anyone with the channel link can read it, so a save cuts links out of its title. A save made by v0.5.0 or older without a title can still have its link as title.
- **LAN viewing privacy:** only a node that published a video announces that topic, and a relay announces its complete cached copies too; an app never announces what it watched on the DHT, though a lookup still joins the title's hashed topic in this node's LAN mDNS advertisement, so LAN neighbours can see it.
- **Recovery phrase derivation:** `src/mnemonic.js` uses the BIP-39 English wordlist and checksum with domain-separated SHA-256 (not PBKDF2-HMAC-SHA512), so third-party BIP-39 wallets derive different keys.
- **MIDI SoundFonts:** no SoundFont bank is bundled; supply your own `.sf2` (up to 256 MiB).

## Known limitations

- **Moderation is per channel:** only the owner and granted writers publish; `owner`/`mod` remove entries. There is no open shared catalog.
- **Private routing is early alpha, not anonymity:** requires >= 2 `/24`-diverse guards, adds latency, and exposes bootstrap traffic.
- **Format coverage:** `peartube-media` covers common codecs/subtitles but is narrower than VLC.
- **Platform limits:** `ios/` is a sideload target (see [ios/README.md](ios/README.md)); `tvos/` is a simulator/dev target (see [tvos/README.md](tvos/README.md)); macOS builds are arm64 and not notarized; no Windows/Linux desktop app.

## Contributing

Open a pull request and fill in the [template](.github/PULL_REQUEST_TEMPLATE.md). [AGENTS.md](AGENTS.md) lists the checks to run and the code rules, for people and for coding agents.

## License and attribution

PearTube is under the [MIT license](LICENSE).

- Skip-segment timestamps (`intro`, `recap`, `outro`, `post_credits`) fetched by `/v1/meta/segments` come from [IntroDB](https://introdb.app) under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

## History

The previous v0.3.0 platform is tagged `archive/v0.3.0-platform` (`git checkout archive/v0.3.0-platform -- <path>`).
