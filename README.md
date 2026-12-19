# PearTube

[![CI](https://github.com/ayooooo123/peartube/actions/workflows/ci.yml/badge.svg)](https://github.com/ayooooo123/peartube/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ayooooo123/peartube)](https://github.com/ayooooo123/peartube/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Your videos, on your hardware, streamed between peers.**
PearTube is a self-hosted media library and CDN on the [Holepunch](https://holepunch.to) stack. A relay imports links, stores each video in its own Hypercore, and shares blocks with phones, desktops, TVs, and other relays over HyperDHT or LAN mDNS.

> **Status:** 0.5.0 is a working release, not a finished product. Read [Known limitations](#known-limitations) before trusting it with data you cannot lose.

## Install

### Relay (Docker / Podman)

Use `--network host` on a Linux LAN host so mDNS and ephemeral LAN UDP reach the network; use port publishing on a WAN VPS or macOS Docker Desktop. Both forms start from the same data directory and token:

```sh
mkdir -p /srv/peartube-data && chmod 700 /srv/peartube-data
API_TOKEN=$(openssl rand -hex 32)
```

Linux LAN host:

```sh
docker run -d --name peartube-relay --restart unless-stopped \
  --network host \
  -e PEARTUBE_LAN_HOST=<lan-ipv4-if-on-lan> \
  -e PEARTUBE_API_TOKEN="$API_TOKEN" \
  -v /srv/peartube-data:/data \
  ghcr.io/ayooooo123/peartube-relay:latest
```

On macOS Docker Desktop or a WAN VPS, publish the ports instead. Add `-p 8443:8443` for HTTPS, and `-p 50300:50300` for `PEARTUBE_SLSK_LISTEN_PORT`, the TCP port Soulseek peers connect back to when they send a file (forward it on the router too, or downloads never start):

```sh
docker run -d --name peartube-relay --restart unless-stopped \
  -p 8174:8174 \
  -e PEARTUBE_LAN_HOST=<lan-ipv4-if-on-lan> \
  -e PEARTUBE_API_TOKEN="$API_TOKEN" \
  -v /srv/peartube-data:/data \
  ghcr.io/ayooooo123/peartube-relay:latest
```

A relay is meant to run on a LAN. Exposing its ports to the WAN is at your own risk: for example, `GET /v1/plugins` is readable by any client that reaches the HTTP port.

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
3. **Install as a persistent service** (or use Docker above).

   **Native Linux (`systemd`, no Docker)** needs Node >= 22 and `git`:

   ```sh
   sudo apt-get update && sudo apt-get install -y --no-install-recommends git curl ca-certificates
   sudo useradd --system --home-dir /var/lib/peartube --shell /usr/sbin/nologin peartube || true
   sudo install -d -m 0700 -o peartube -g peartube /var/lib/peartube
   sudo install -d -m 0755 /etc/peartube
   sudo git clone https://github.com/ayooooo123/peartube.git /opt/peartube
   sudo npm --prefix /opt/peartube ci --omit=dev
   API_TOKEN=$(openssl rand -hex 32)
   sudo tee /etc/peartube/relay.env >/dev/null <<EOF
   PEARTUBE_STORAGE=/var/lib/peartube
   PEARTUBE_LAN_HOST=<lan-ipv4-if-on-lan>
   PEARTUBE_API_TOKEN=$API_TOKEN
   UV_THREADPOOL_SIZE=16
   EOF
   sudo chmod 0600 /etc/peartube/relay.env
   sudo tee /etc/systemd/system/peartube-relay.service >/dev/null <<'EOF'
   [Unit]
   Description=PearTube P2P Relay
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   User=peartube
   Group=peartube
   WorkingDirectory=/opt/peartube
   EnvironmentFile=/etc/peartube/relay.env
   ExecStart=/opt/peartube/node_modules/.bin/bare /opt/peartube/bin/relay.js
   Restart=always
   RestartSec=2

   [Install]
   WantedBy=multi-user.target
   EOF
   sudo systemctl daemon-reload && sudo systemctl enable --now peartube-relay
   ```

   **Native macOS (`launchd`)** needs Node >= 22 and `git`:

   ```sh
   mkdir -p ~/.local/share/peartube/data ~/Library/LaunchAgents && chmod 700 ~/.local/share/peartube/data
   git clone https://github.com/ayooooo123/peartube.git ~/.local/share/peartube/app
   npm --prefix ~/.local/share/peartube/app ci --omit=dev
   API_TOKEN=$(openssl rand -hex 32)
   cat > ~/Library/LaunchAgents/com.peartube.relay.plist <<EOF
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0"><dict>
     <key>Label</key><string>com.peartube.relay</string>
     <key>WorkingDirectory</key><string>$HOME/.local/share/peartube/app</string>
     <key>ProgramArguments</key><array>
       <string>$HOME/.local/share/peartube/app/node_modules/.bin/bare</string>
       <string>$HOME/.local/share/peartube/app/bin/relay.js</string>
     </array>
     <key>EnvironmentVariables</key><dict>
       <key>PEARTUBE_STORAGE</key><string>$HOME/.local/share/peartube/data</string>
       <key>PEARTUBE_LAN_HOST</key><string><lan-ipv4></string>
       <key>PEARTUBE_API_TOKEN</key><string>$API_TOKEN</string>
     </dict>
     <key>RunAtLoad</key><true/>
     <key>KeepAlive</key><true/>
     <key>StandardOutPath</key><string>$HOME/.local/share/peartube/relay.log</string>
     <key>StandardErrorPath</key><string>$HOME/.local/share/peartube/relay.log</string>
   </dict></plist>
   EOF
   chmod 600 ~/Library/LaunchAgents/com.peartube.relay.plist
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.peartube.relay.plist
   ```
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

`sh web/build.sh` rebuilds the WebAssembly player (`web/assets/peartube_web.wasm` and `peartube_web_lite.wasm`, each with `.gz` and `.br` siblings). Run it and commit the outputs after changing `web/` sources or the pinned `peartube-media` revision: `test/player-pin-sync.test.js` compares only the Cargo manifests and lockfiles, not the built WASM.

Android release APKs are built and signed only on the release Mac (`android/release.sh` / `android/release-tv.sh` pass `-Ppeartube.signRelease` and verify the pinned release key).

## Settings and Environment

Settings live in `settings.json` (`0600`) in `PEARTUBE_STORAGE`, never in the Corestore. Precedence: `settings.json` > env var > default. On the Settings tab a card changes nothing until **Save changes**; most settings apply in place (**Applies on save**), and those that shape the node (peer port, channel, bootstrap, private routing, HiveRelays, channel publishing) reopen the node, jobs, plugins and cast stack in the same process, dropping peers for a few seconds (**Applies on save, reconnects peers**). `PUT /v1/settings` with `null` puts a value back to its env var or default. **Restart relay** under Access reopens everything the same way. The peer port and the guard port can't share a fixed port.

Every variable except `PEARTUBE_STORAGE`, `PEARTUBE_API_HOST`, `PEARTUBE_API_PORT`,
`PEARTUBE_API_TOKEN`, `PEARTUBE_SOURCES`, `PEARTUBE_PLUGINS_DIR`, `PEARTUBE_WATCH_DIR`,
`PEARTUBE_ALLOW_PRIVATE_URLS` and the `PEARTUBE_PRIVATE_RELAY*`
guard mode is also a setting in the web UI. An env var is that setting's starting value; a change
saved in the UI overrides it until you put the env value back.

| Variable | Default | Meaning |
|---|---|---|
| `PEARTUBE_CHANNEL` | none (found new) | Channel key this relay serves |
| `PEARTUBE_STORAGE` | `./peartube-data` | Data directory |
| `PEARTUBE_API_HOST` | `0.0.0.0` | Interface bound by the UI and `/v1` API server |
| `PEARTUBE_API_PORT` | `8174` | UI, `/v1` API, `/v1/blob` streams, Stremio addon and M3U port |
| `PEARTUBE_DHT_PORT` | random | Fixed UDP port, only needed when forwarding a port behind a double-randomized NAT |
| `PEARTUBE_BOOTSTRAP` | mainnet | Peer-discovery network; comma-separated `host:port` servers, or `ip@host:port` to try that address first; IPv6 addresses are not supported |
| `PEARTUBE_PRIVATE_ROUTING` | off | `1`: two-hop encrypted guard circuits on stock HyperDHT; endpoint addresses and channel keys are never announced publicly |
| `PEARTUBE_PRIVATE_RELAY` | off | `1`: standalone Corestore-free guard forwarder (`bin/private-relay.js`); cannot combine with channel or content flags |
| `PEARTUBE_PRIVATE_RELAY_PORT` | `PEARTUBE_DHT_PORT` | UDP port for the standalone guard forwarder |
| `PEARTUBE_PRIVATE_GUARD` | off | `1`: also run a guard forwarder beside this relay so others can route privately; the relay's own connections stay direct |
| `PEARTUBE_PRIVATE_GUARD_PORT` | random | UDP port for that guard; must differ from `PEARTUBE_DHT_PORT` |
| `PEARTUBE_RELAY_THROUGH` | none | Comma-separated blind relay keys |
| `PEARTUBE_LAN_HOST` | off | This machine's LAN IPv4; turns on mDNS discovery |
| `PEARTUBE_SOURCES` | none | Extra channel keys or `peartube://` URIs to follow |
| `PEARTUBE_PUBLISH_CHANNEL` | `1` on relays | List this relay's saved videos in its own channel without duplicating media (`0` disables) |
| `PEARTUBE_DIRECTORY` | off | `1`: publish a list of subscribed channels so peers can discover them. Turning it off unlists the ones it listed (kept in private `directory.json`); sources added with **Add to directory** stay |
| `PEARTUBE_GLOBAL_SEARCH` | off | `1`: answer other nodes' global searches with the public media this relay holds whole. The `media-check` plugin reads each held file's first block once (1 MiB/s at most, 0.1 MiB/s while viewers are served) and keeps the verdict in private `media-checked.json`; a file is offered only once it is checked |
| `PEARTUBE_WATCH_DIR` | none | Folder (e.g. `/data/import`) imported once per file. Env only: the API and UI can ask for a scan of it (Library → Import folder), never name another folder |
| `PEARTUBE_MIRROR_FEEDS` | none | Comma-separated JSON feed or peer `/v1/entries` URLs to import |
| `PEARTUBE_REPLICATE` | off | `1` (or keys) to P2P-replicate remote blobs without duplicating catalog entries |
| `PEARTUBE_REPLICATE_FREE_GB` | `20` | Free disk GiB kept in reserve while replicating |
| `PEARTUBE_REPLICATE_MBPS` | `80` | Shared backfill download cap; backfill also pauses while this relay serves viewers or a source relay reports viewers (`peartube/bulk-busy`) and resumes after. `0` removes the cap |
| `PEARTUBE_HIVERELAYS` | none | Comma-separated [HiveRelay](https://github.com/bigdestiny2/P2P-Hiverelay) URLs (`http://host:9100=TOKEN` or bare) recruited as supplemental seeders |
| `PEARTUBE_HIVERELAY_API_KEY` | none | Shared Bearer key for HiveRelay entries without an inline `=TOKEN` |
| `PEARTUBE_HIVERELAY_DISCOVER` | off | `1`: discover HiveRelays on the `hiverelay-discovery-v1` DHT topic and send signed seed requests |
| `PEARTUBE_HIVERELAY_REPLICAS` | `3` | Target P2P HiveRelay replica count when discovering or using unauthenticated relays |
| `PEARTUBE_HIVERELAY_UPLOAD_MBPS` | `50` | Shared upload cap for bulk peers that do not pace themselves; over it their connections are paused. Viewer apps are never capped. `0` removes it |
| `PEARTUBE_PLUGINS_DIR` | `<PEARTUBE_STORAGE>/plugins` | Directory scanned on startup for `*.mjs`/`*.js` import plugins |
| `PEARTUBE_ACQUIRE_CONCURRENCY` | `4` | Maximum concurrent HTTP acquisition downloads |
| `PEARTUBE_CINEMETA_URL` | `https://v3-cinemeta.strem.io` | Cinemeta-compatible title service; empty turns lookups off |
| `PEARTUBE_SLSK_USER` | none | Soulseek account username for the `soulseek` album provider plugin (empty leaves the plugin inert) |
| `PEARTUBE_SLSK_PASS` | none | Soulseek account password (`0600` in `settings.json`, write-only in `/v1/settings`, never logged) |
| `PEARTUBE_SLSK_SERVER` | `vps.slsknet.org:2271` | Soulseek central server `host:port` |
| `PEARTUBE_SLSK_LISTEN_PORT` | `50300` | TCP port Soulseek peers connect back to when they send a file. Publish it (`-p 50300:50300`) and forward it on the router, or downloads never start; `0` lets the OS pick a new one each start (unpublishable). Reopens the node when changed |
| `PEARTUBE_SLSK_SHARE` | `0` (off) | `1` lets Soulseek users browse and download the album folders (`Artist - Album (Year)/NN - Title.ext`, one level deep). Off by default so a private library is never published. Settable from the UI; reopens the node when changed |
| `PEARTUBE_SLSK_SHARE_MAX_FILES` | `2000` | Most media files indexed and advertised when sharing is on (1 to 100000). Settable from the UI; reopens the node when changed |
| `PEARTUBE_SLSK_SHARE_DIR` | `PEARTUBE_WATCH_DIR`, else `<PEARTUBE_STORAGE>/staging` | Folder whose album folders are shared. Env only: the API cannot point sharing at another folder |
| `UBIT_CONFIG_DIR` | `<PEARTUBE_STORAGE>/ubit` | Config and scratch folder passed to `bare-ubit` / `ubit` |
| `UBIT_BIN` | bundled `bare-ubit` | Override path or binary name for page link metadata and downloads |
| `PEARTUBE_ALLOWED_PEERS` | none | Comma-separated 64-hex Noise public keys allowed through the swarm firewall |
| `PEARTUBE_API_TOKEN` | none | Bearer token required on mutating `/v1/*` routes and `/v1/settings` |
| `PEARTUBE_ALLOW_PRIVATE_URLS` | off | `1`: let direct downloads, feeds and link identification fetch from loopback and private (LAN, CGNAT, ULA) addresses. Off, those are refused at every redirect and after DNS resolution. Link-local addresses (`169.254.0.0/16`, `fe80::/10`, cloud metadata) are refused either way |

## Web UI and API

One port serves the UI at `/`, the `/v1` API, video at `/v1/blob`, the Stremio addon and the M3U playlist; the node's blob server stays on loopback behind `/v1/blob`.

- **With `PEARTUBE_API_TOKEN`:** `POST`/`PUT`/`DELETE` on `/v1/*` and `/v1/settings` require `Authorization: Bearer <token>`. `GET` playback, Stremio and M3U routes stay open.
- **Without a token:** clients on private addresses reached by IP literal, `localhost` or `.local` may use every write route; public clients and DNS-rebound `Host` headers get `403`. Anyone on that network can queue a download of any public URL.
- **Either way:** a write whose `Origin` is not the relay's own page gets `403`, and only `GET`/`HEAD` replies carry `Access-Control-Allow-Origin: *`.

| Route | Does |
|---|---|
| `GET /` | Web UI |
| `GET/PUT /v1/settings` | Settings with each one's `value`, `source` (`file`, `env` or `default`), `env`, `envSet`, `live` flag and `restartNeeded`. `PUT` applies before it answers; `null` puts a value back to its env var or default; secrets inside URLs never return |
| `GET /v1/identity`, `POST /v1/identity/{writers,epoch,recover}`, `DELETE /v1/identity/writers/:key` | Channel writer ACL, 12-word recovery phrase (`?reveal=1` / `recover`), and paid subscriber epoch pass rotation; same token and origin gate as `/v1/settings` |
| `POST /v1/restart` | Reopens the node, jobs, plugins and cast stack in the running process; same auth and origin rules as settings |
| `POST /v1/identify` `{url}` | Link contents: parsed name, Cinemeta `candidates` and `match`, or a plain `clip:` fallback |
| `POST /v1/search/global` `{query, id}` | Search relays this relay does not follow (`peartube/search/v2`; a relay on an older version is not asked): rows with `magnetUrl`, `relays` and the title fields, after about 1.2 s. The same query again within 10 s returns the answers that arrived since; after that it asks the relays again, so a file a relay got since shows up (a relay rebuilds its list at most every 15 s). Token when one is set, else private addresses only, and only from the relay's own page; a new query at most every 3 s per address |
| `POST /v1/search/sources` `{query, sources?, limit?, timeoutMs?, stream?}` | One search over the owner's sources (`soulseek`, `youtube`; default: all). Rows carry `source` and `lossy` (`true` or `null`, never `false`: a FLAC name proves only the container) and stay grouped by source, each in its own order. A source that fails is one entry in `errors`; the reply is still 200. `stream: true` answers as server-sent events: one `source` event per source as it finishes, then `done` |
| `POST /v1/providers/soulseek/{search,browse,mirror}` | Search peers, list one peer's shared folders, and mirror files into the import folder |
| `POST /v1/providers/youtube/{search,mirror}`, `GET /v1/providers/youtube/thumb/:videoId` | Search YouTube through `ubit` (one page, no account). `mirror` `{artist, album, year?, tracks: [{videoId, title, track?}]}` saves each video's AAC audio unchanged as `<Artist> - <Album> (<Year>) [YouTube]/NN - Title.m4a` under `yt:<hash>` ids. A video YouTube refuses is listed in the job's `skipped`; YouTube's bot check stops the album and sets `canSave: false` on `/v1/plugins`. `thumb` serves a result's picture through the relay (204 when none) |
| `GET /v1/search?id=imdb:tt…`, `GET /v1/entries` | Channel entries with `streamUrl` (on this port's `/v1/blob`); one result per file (`id` + `sha256`) |
| `POST /v1/entries/remove` `{key}` \| `{seriesKey}` \| `{ids: [...]}` | Owner/mod removal of one entry, a whole album (`seriesKey`, e.g. `mb:<release>`) or a list of ids, in one call. Every announce this channel holds for each file goes, and the node purges its core (or clears its blocks) unless another announce still uses them. A file this relay mirrored (in `<storage>/staging`, listed in its album folder's `.peartube-mirrored.json`, or in a folder pinned by `.peartube-album.json`) is deleted with its `mirror-watch.json` row so no scan imports it again, and an emptied album folder goes too; a file the owner put in the import folder stays, its row kept so no scan re-imports it until the file changes. Returns `{removed: [{key, id, sha256, title, file: 'deleted'\|'kept'\|null}], notRemoved: [{key, id, reason}], filesDeleted}`; another channel's entries land in `notRemoved` |
| `POST /v1/acquire` `{id, title, private, source}` | Fetch, store (optionally epoch-encrypted) and announce; `page: true` downloads and muxes a page through `ubit` on every attempt |
| `GET/DELETE /v1/jobs[/:id]` | Acquire jobs; sources are never returned. `DELETE` cancels or removes |
| `GET /v1/status` | Keys, stored bytes, peers and per-transport traffic, `lan`, `privateRouting`, `privateGuard` (`publicKey`, `port`, circuit counts, or `null`), `tokenRequired`, `settingsOpen` |
| `GET/POST /v1/sources`, `DELETE /v1/sources/:key` | Follow or remove a channel |
| `POST /v1/open` | Open a `peartube://channel/…`, `peartube://access/…` subscriber pass, receiver pairing or `peartube://watch/…` link: follows, saves the pass, pairs or warms the video |
| `GET /v1/resolve?uri=` | Read-only: what a link asks for (`parseUri`), without following, pairing, saving a pass or warming anything |
| `POST /v1/cache/clear`, `GET /v1/events` | Clear cached pieces; live SSE updates |
| `GET /manifest.json`, `/catalog/…`, `/stream/…` | Stremio v3 addon |
| `GET /v1/playlist.m3u` | M3U8 playlist |
| `GET /v1/plugins`, `POST /v1/plugins/:name/run`, `POST /v1/mirror` | Import and seeder plugins (`http-acquire`, `channel-backfill`, `blob-rechunk`, `watch-dir`, `feed-mirror`, `p2p-replicate`, `hiverelay-seed`, `media-check`, plus `/data/plugins/*.mjs`). `watch-dir` scans only `PEARTUBE_WATCH_DIR` and ignores any folder in the request |
| `/v1/cast/*` | Pair, play, attach, control and stop TVs; start or manage a local receiver |

Job states: `queued` → `running` (`bytes` of `total`) → `announcing` → `done`, or `failed`/`cancelled`.
A job is `done` only once its announce is on disk.

## Privacy & Architecture Boundaries

- **Corestore holds public data only:** replication serves any stored core a peer can name. Private credentials, source URLs, feed URLs, and tokens live in local `0600` files (`settings.json`, `jobs.json`, `identity.json`) and are never replicated.
- **LAN viewing privacy:** only a node that published a video announces that topic, and a relay announces its complete cached copies too; an app never announces what it watched on the DHT, though a lookup still joins the title's hashed topic in this node's LAN mDNS advertisement, so LAN neighbours can see it.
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
