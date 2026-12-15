# PearTube

[![CI](https://github.com/ayooooo123/peartube/actions/workflows/ci.yml/badge.svg)](https://github.com/ayooooo123/peartube/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ayooooo123/peartube)](https://github.com/ayooooo123/peartube/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Your videos, on your hardware, streamed between peers.**
PearTube is a self-hosted media library and CDN on the [Holepunch](https://holepunch.to) stack. A relay imports links, stores each video in its own Hypercore, and shares blocks with phones, desktops, TVs, and other relays over HyperDHT or LAN mDNS.

> **Status:** 0.5.0 is a working release, not a finished product. Read [Known limitations](#known-limitations) before trusting it with data you cannot lose.

## Install

### Relay (Docker / Podman)

Use `--network host` on a Linux LAN host so mDNS and ephemeral LAN UDP reach the network; use port publishing on a WAN VPS or macOS Docker Desktop:

```sh
mkdir -p /srv/peartube-data && chmod 700 /srv/peartube-data
API_TOKEN=$(openssl rand -hex 32)
docker run -d --name peartube-relay --restart unless-stopped \
  --network host \
  -e PEARTUBE_LAN_HOST=<lan-ipv4-if-on-lan> \
  -e PEARTUBE_API_TOKEN="$API_TOKEN" \
  -v /srv/peartube-data:/data \
  ghcr.io/ayooooo123/peartube-relay:latest
```

The container image is `gcr.io/distroless/cc-debian12` plus `bare` and the relay (no shell, no package manager, no Node). Keep `--restart unless-stopped`.

To unlock WebCodecs (`VideoDecoder`) and `SharedArrayBuffer` over a plain LAN IP without a reverse proxy, create a local P-256 CA and 390-day SAN cert in `PEARTUBE_STORAGE` (remove `ca.key` after signing):

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -days 3650 -nodes -keyout /srv/peartube-data/ca.key -out /srv/peartube-data/ca.crt -subj "/CN=PearTube Local CA" -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -keyout /srv/peartube-data/tls.key -subj "/CN=peartube" | openssl x509 -req -CA /srv/peartube-data/ca.crt -CAkey /srv/peartube-data/ca.key -CAcreateserial -days 390 -out /srv/peartube-data/tls.crt -extfile <(printf "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:<lan-ipv4>,DNS:localhost\n") && rm -f /srv/peartube-data/ca.key /srv/peartube-data/ca.srl
```

When `tls.crt` and `tls.key` exist in `PEARTUBE_STORAGE` (or `PEARTUBE_TLS_CERT` / `PEARTUBE_TLS_KEY`), the relay serves HTTPS on `PEARTUBE_HTTPS_PORT` (default `8443`) and exposes `ca.crt` at `http://<relay>:8174/ca.crt`.

### Apps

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

### Unattended Host Install (Ops / Agent Quickstart)

1. **Host & sandbox boundary:**
   - Real Linux/macOS host, NAS, or VPS: supported. Escalate out of HTTP-only command sandboxes (`udx-native` requires raw UDP sockets) and run under Docker, `systemd`, or `launchd` so process reapers do not kill the daemon when a session ends.
   - Cloud sandboxes with HTTP-only egress proxies and no inbound ports (e.g., Codex Cloud VMs): cannot host a live relay. Use loopback `createTestnet()` (`PEARTUBE_BOOTSTRAP=127.0.0.1:<port>`), target an external relay's HTTPS `/v1/acquire`, or deploy to a VPS.
2. **Required security settings:**
   - Set `PEARTUBE_LAN_HOST=<lan-ipv4>` on a LAN host.
   - Set `PEARTUBE_API_TOKEN=$(openssl rand -hex 32)` on any non-loopback network. Keep `PEARTUBE_STORAGE` mode `0700` and env files mode `0600`.
3. **Native `systemd` (Linux) / `launchd` (macOS):** run `node_modules/.bin/bare bin/relay.js` after `npm ci --omit=dev` (Node >= 22) with `UV_THREADPOOL_SIZE=16` and `EnvironmentFile` (`0600`) or `LaunchAgents` plist (`0600`).
4. **Verify:** poll `curl -fsS http://127.0.0.1:8174/v1/status` until `channel` is a 64-char hex key and confirm `GET /manifest.json` returns `200` (the relay answers `HEAD` only on blob routes).

## Run from Source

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

Platform builds and release gates:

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

Android release APKs are built and signed only on the release Mac (`android/release.sh` / `android/release-tv.sh` pass `-Ppeartube.signRelease` and verify the pinned release key).

## Environment Variables

Precedence: `settings.json` (`0600` in `PEARTUBE_STORAGE`) > env var > default.

| Variable | Default | Purpose |
|---|---|---|
| `PEARTUBE_CHANNEL` | none (found new) | Channel key served by this relay |
| `PEARTUBE_STORAGE` | `./peartube-data` | Data directory (`0700`) |
| `PEARTUBE_API_HOST` / `PEARTUBE_API_PORT` | `0.0.0.0` / `8174` | Bind interface and port for UI, `/v1` API, `/v1/blob`, Stremio, M3U |
| `PEARTUBE_HTTPS_PORT` / `PEARTUBE_TLS_CERT` / `PEARTUBE_TLS_KEY` | `8443` / `<storage>/tls.*` | Optional native HTTPS listener |
| `PEARTUBE_DHT_PORT` | random | Fixed UDP port behind double-randomized NAT |
| `PEARTUBE_LAN_HOST` | off | Reachable LAN IPv4 for mDNS discovery and direct LAN dials |
| `PEARTUBE_BOOTSTRAP` | mainnet | Comma-separated `host:port` or `ip@host:port` bootstrap nodes (no IPv6) |
| `PEARTUBE_PRIVATE_ROUTING` / `PEARTUBE_PRIVATE_RELAY` | off | Two-hop guard circuits (`1`) / stateless guard forwarder (`1`, needs >= 2 `/24`-diverse guards) |
| `PEARTUBE_RELAY_THROUGH` | off | Blind relay address across restrictive NATs |
| `PEARTUBE_SOURCES` / `PEARTUBE_REPLICATE` | none / off | Followed channels / mirror remote blobs (`1`) |
| `PEARTUBE_WATCH_DIR` / `PEARTUBE_PLUGINS_DIR` | none | Local watch import folder / external `.mjs` plugin folder |
| `UBIT_CONFIG_DIR` / `UBIT_BIN` | `<storage>/ubit` / bundled | Page downloader config dir and binary override |
| `PEARTUBE_ALLOWED_PEERS` | none | Comma-separated 64-hex Noise pubkeys allowed by swarm firewall |
| `PEARTUBE_API_TOKEN` | none | Bearer token required on mutating `/v1/*` routes and `/v1/settings` |
| `PEARTUBE_ALLOW_PRIVATE_URLS` | off | Allow fetches from RFC 1918/loopback/CGNAT/ULA (`1`); link-local/metadata always blocked |

## Privacy & Architecture Boundaries

- **Corestore holds public data only:** replication serves any stored core a peer can name. Private credentials, source URLs, feed URLs, and tokens live in local `0600` files (`settings.json`, `jobs.json`, `identity.json`) and are never replicated.
- **Recovery phrase derivation:** `src/mnemonic.js` uses the BIP-39 English wordlist and checksum with domain-separated SHA-256 (not PBKDF2-HMAC-SHA512), so third-party BIP-39 wallets derive different keys.
- **MIDI SoundFonts:** no SoundFont bank is bundled; supply your own `.sf2` (up to 256 MiB).

## Known Limitations

- **Moderation is per channel:** only the owner and granted writers publish; `owner`/`mod` remove entries. There is no open shared catalog.
- **Private routing is early alpha, not anonymity:** requires >= 2 `/24`-diverse guards, adds latency, and exposes bootstrap traffic.
- **Format coverage:** `peartube-media` covers common codecs/subtitles but is narrower than VLC.
- **Platform limits:** `ios/` is a sideload target (see `ios/README.md`); `tvos/` is a simulator/dev target (see `tvos/README.md`); macOS builds are arm64 and not notarized; no Windows/Linux desktop app.

## Attribution

- Skip-segment timestamps (`intro`, `recap`, `outro`, `post_credits`) fetched by `/v1/meta/segments` come from [IntroDB](https://introdb.app) under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

## History

The previous v0.3.0 platform is tagged `archive/v0.3.0-platform` (`git checkout archive/v0.3.0-platform -- <path>`).
