# Embedded MediaStorm Experience & External Streaming Providers

This document specifies how PearTube embeds a full MediaStorm-style streaming server and client into every PearTube relay and app (Web, macOS Desktop, Android, iOS, and TV). Users can browse or search any movie or show and click **Play** with confidence: PearTube checks local storage, followed channels, and the PearTube P2P network first, and falls back seamlessly to configured indexers, debrid providers, Usenet engines, or direct magnet streaming when no PearTube peer seeds the title yet. Content is streamed on demand without saving, and users can add any stream to their PearTube channel (locally or through a paired home relay) whenever they choose.

---

## 1. Core Principles

1. **PearTube first, always playable:** Pressing Play checks PearTube before touching any external service:
   1. Local held copy or followed channel entry.
   2. PearTube global P2P network (`searchGlobal`, when not in `privateRouting` mode).
   3. Configured external indexers + debrid / Usenet / direct magnet providers.
2. **Stream on demand, add to PearTube as directed:** External playback never writes permanent files or publishes announces automatically. A dedicated **Save to PearTube** action ingests the resolved stream into a `512 KiB` per-video Hypercore via `src/acquire.js` on this device, or delegates the job to a paired home relay.
3. **One embedded engine across all platforms:** All provider, indexer, ranking, catalog, and proxy logic lives in shared core modules (`src/external/*`) mounted by both `bin/relay.js` (standalone HTTP relays) and `src/peer-api.js` (shared peer state inside every Desktop, Android, and iOS worklet). Standalone relays expose `/v1/external/*` over HTTP; embedded apps invoke the same commands directly over binary HRPC (`src/peer-commands.js`, `apiUrl: "http://peartube.ipc"`) with zero loopback TCP ports at startup, binding an ephemeral local HTTP bridge lazily only when an HTTP proxy stream (`/v1/external/stream/:token`) or Chromecast session is requested.
4. **Zero secret leakage:** Provider API keys, indexer URLs, Usenet credentials, and home relay tokens live only in `<storage>/external-providers.json` (`0600`) and sync across the owner's devices solely through the isolated, mutually authenticated, AEAD-encrypted Account Autobee (`account-store/`, logical key `external:config`). Public Corestore never stores provider data.
5. **Same-origin Range proxy for every player:** External streams are served to players through `/v1/external/stream/:token` on the local API port. Players never see upstream debrid tokens, cross-origin redirects strip auth headers, and full HTTP `Range` / `HEAD` / CORS / `COOP`+`COEP` headers work identically for the browser WASM player, `peartube-media` native players, and Cast receivers.
6. **Fail-closed privacy:** When `privateRouting` is enabled on a node, clearnet calls to external indexers, debrid APIs, and clearnet metadata are refused unless the user explicitly enables `allowExternalOverClearnet`.

---

## 2. Module Layout (`src/external/`)

Every module is pure ESM, Bare + Node compatible, and stays under the repository size and lint limits (`.oxlintrc.json`, `docs/code-rules.md`).

| Module | Responsibility |
|---|---|
| `src/external/http-client.js` | SSRF-guarded HTTP(S) client (`src/ssrf.js`, `agent: false`) supporting `GET`/`POST`/`PUT`/`DELETE`/`HEAD`, form/JSON bodies, bounded redirects with cross-origin auth stripping, timeouts, and raw response streaming for the Range proxy. |
| `src/external/release-parser.js` | Extracts resolution (`2160p`/`1080p`/`720p`/`480p`), codec (`AV1`/`HEVC`/`H264`/`MPEG4`/`VC1`), HDR (`DV`/`HDR10+`/`HDR10`/`HLG`), source (`Remux`/`BluRay`/`WEB-DL`/`WEBRip`/`HDTV`/`CAM`), audio (`Atmos`/`TrueHD`/`DTS-HD`/`DTS`/`EAC3`/`AC3`/`AAC`/`FLAC`), channels, season/episode, size, and release group. Ranks candidates deterministically with readable score breakdowns. Normalizes magnets and 40-hex / 32-base32 infohashes. |
| `src/external/indexers.js` | Concurrent, deadline-bounded fan-out across configured indexers: **Stremio addons** (Torrentio, Comet, MediaFusion, AIOStreams, custom URLs), **Torznab** (Prowlarr, Jackett), **Newznab** (Prowlarr, Usenet indexers), **Zilean**, and **Nyaa**. Deduplicates by infohash, NZB URL, or direct URL while merging seeders and source labels. |
| `src/external/debrid.js` | Unified client interface (`testAccount`, `checkCached`, `resolveMagnet`) for **Real-Debrid**, **TorBox**, **AllDebrid**, **Premiumize**, **Debrid-Link**, and **Torrin**. Smart multi-file torrent selection (matches `fileIdx`, episode `SxxEyy`, or largest non-sample video file). |
| `src/external/usenet.js` | Pluggable Usenet support: NZB XML parser, yEnc decoder, pure-socket NNTP client (`testConnection`, `AUTHINFO`, `BODY` segment reader) with byte-range streaming for direct playback, plus HTTP bridge support for self-hosted NZBDav/AltMount/SABnzbd engines. |
| `src/external/torrent.js` | Pluggable direct P2P BitTorrent magnet fallback adapter: supports a configured HTTP torrent streamer (e.g., TorrServer/sidecar) or an injected native engine hook (e.g., `librqbit` in `peartube-native`), reporting runtime availability cleanly when no direct engine is active. |
| `src/external/catalog.js` | Unified movie and series catalog discovery and title details (Popular, Top Rated, Genres, Search, full episode lists). Checks PearTube P2P metadata mesh (`node.meta`) first, then Cinemeta (zero-key default) and optional TMDB API key, respecting `p2pOnlyMetadata` and `privateRouting`. |
| `src/external/store.js` | Private `0600` persistence (`external-providers.json`), strict input validation, secret redaction for API views (`hasApiKey`, masked preview), secret preservation on partial updates, and serialization for encrypted Account Sync (`external:config`). |
| `src/external/manager.js` | Orchestrates the unified play cascade (`resolvePlay`), stream search (`searchStreams`), candidate resolution (`resolveCandidate`), ephemeral proxy token registry (`proxyStream`), provider connection tests, and directed PearTube ingestion (`saveToPearTube` local or home-relay handoff). |

---

## 3. Supported Providers & Indexers

### 3.1 Debrid Providers

| ID | Service | Auth | Cache Check | Resolve Flow |
|---|---|---|---|---|
| `realdebrid` | Real-Debrid | `Authorization: Bearer <key>` | Heuristic / add+inspect | `POST /torrents/addMagnet` -> `GET /torrents/info/:id` -> `POST /torrents/selectFiles/:id` -> `POST /unrestrict/link` |
| `torbox` | TorBox | `Authorization: Bearer <key>` | `GET /torrents/checkcached` | `POST /torrents/createtorrent` -> `GET /torrents/mylist?id=…` -> `GET /torrents/requestdl` |
| `alldebrid` | AllDebrid | `Authorization: Bearer <key>` (`agent=PearTube`) | Via upload `ready` flag | `POST /magnet/upload` -> `GET /magnet/status?id=…` -> `POST /link/unlock` |
| `premiumize` | Premiumize | `Authorization: Bearer <key>` | `POST /cache/check` | `POST /transfer/directdl` (instant) or `POST /transfer/create` -> `GET /item/details` |
| `debridlink` | Debrid-Link | `Authorization: Bearer <key>` | `GET /seedbox/cached` | `POST /seedbox/add` -> `GET /seedbox/list?ids=…` -> file `downloadUrl` |
| `torrin` | Torrin | `Authorization: Bearer <key>` | `POST /api/availability` | `POST /api/jobs` -> `GET /api/jobs/:id` -> file download URL |

### 3.2 Indexers & Scrapers

| Type | Examples | Query Path | Output Kind |
|---|---|---|---|
| `stremio` | Torrentio, Comet, MediaFusion, AIOStreams, any Stremio v3 addon URL | `GET <base>/stream/<movie\|series>/<tt…[\:S\:E]>.json` | `magnet` (from `infoHash` + `sources`) or `direct` (`url`) |
| `torznab` | Prowlarr, Jackett | `GET <base>?t=movie\|tvsearch\|search&imdbid=…&season=…&ep=…&apikey=…` | `magnet` (from `magneturl`, `infohash`, or `<link>`) |
| `newznab` | Prowlarr, NZBGeek, DrunkenSlug, etc. | `GET <base>?t=movie\|tvsearch\|search&imdbid=…&season=…&ep=…&apikey=…` | `nzb` (`nzbUrl`, size, grabs) |
| `zilean` | Zilean (DMM hashlist) | `GET <base>/dmm/filtered?ImdbId=…&Query=…&Season=…&Episode=…` | `magnet` (from `info_hash`) |
| `nyaa` | Nyaa.si (or compatible mirror) | `GET <base>/?page=rss&q=…` | `magnet` (from `nyaa:infoHash`) |

### 3.3 Usenet & Direct Torrent Fallback

- **Usenet (`usenet`):** Users can configure one or more NNTP servers (`host`, `port`, `tls`, `username`, `password`, `connections`) and/or an HTTP Usenet bridge (`nzbdav` / `altmount` / `sabnzbd` URL + API key). When an `nzb` candidate is resolved, PearTube parses the NZB segments, decodes yEnc bodies over NNTP (or queries the HTTP bridge), and exposes a seekable byte-range stream on `/v1/external/stream/:token`.
- **Direct BitTorrent (`torrent`):** When no debrid provider is configured (or the user enables direct magnet fallback), PearTube delegates magnet streaming to a configured HTTP torrent streamer (`http://…`) or an attached native engine hook, returning a clear `needs_engine` status when neither is present.

---

## 4. Unified Play Cascade & Directed PearTube Ingestion

### 4.1 Play Cascade (`POST /v1/external/play`)

Input: `{ id, type, title, year, season, episode, query, preferExternal, candidateId }`
(`id` is canonical, e.g. `imdb:tt0133093` or `imdb:tt0903747:s01e01`.)

1. **Local & Followed PearTube Channels** (unless `preferExternal: true`):
   - Call `node.search(id)`.
   - If a held or followed PearTube entry matches, return `{ mode: 'peartube', source: 'library', entry, streamUrl: '/v1/blob?…', canSaveToPearTube: false }`.
2. **PearTube Global P2P Search** (unless `preferExternal: true` or `node.privateRouting`):
   - Call `node.searchGlobal({ id, query })`.
   - If a remote PearTube relay seeds the exact `id`, call `node.openUri(hit.magnetUrl)` and return `{ mode: 'peartube', source: 'global', entry, streamUrl: '/v1/blob?…', canSaveToPearTube: false }`.
3. **External Indexers + Providers**:
   - Query enabled indexers in parallel (per-indexer timeout, default `8 s`).
   - Run debrid cache checks across enabled debrid providers for discovered infohashes (bounded batch, default `4 s`).
   - Parse release metadata and rank all candidates according to user preferences (cached status, preferred resolution ceiling, HDR/codec preferences, size bounds, excluded terms like CAM/TS, seeders).
   - Resolve the top playable candidate (trying up to 3 fallbacks on transient provider errors) into a local proxy token `GET /v1/external/stream/:token`.
   - Return `{ mode: 'external', streamUrl: '/v1/external/stream/:token', token, candidate, candidates, provider, canSaveToPearTube: true, homeRelayConfigured }`.

### 4.2 Directed PearTube Ingestion (`POST /v1/external/save`)

Input: `{ token?, candidateId?, id, title, channel?, private?: false, target?: 'local' | 'relay' }`

1. Resolve the upstream direct media URL from the active stream `token` (or resolve `candidateId` on demand).
2. Normalize the PearTube catalog `id` (`imdb:tt…` / `imdb:tt…:sNNeNN`, or `clip:<hash>` if unmatched) and clean `title` (`Name Year` / `Name S01E02`).
3. **Local target (`target: 'local'`):** Queue the URL directly in `acquirer.add({ id, title, source: { url, headers }, channel, private })`. Progress appears in `/v1/jobs`, and once finished the file is stored in a `512 KiB` per-video Hypercore and announced on the user's PearTube channel.
4. **Home Relay handoff (`target: 'relay'`):** Forward `POST <homeRelay.url>/v1/acquire` with the configured owner bearer token (`Authorization: Bearer …`) so a phone or TV can trigger permanent seeding on an always-on home relay without using device battery or storage.

---

## 5. HTTP API Contract & Account Sync

All configuration, search, play, resolve, and save endpoints are owner-guarded (`requireOwner` in `src/http.js`). Stream proxy endpoints use high-entropy ephemeral tokens (256-bit hex, TTL 6 hours, idle eviction) so native players, `<video>` elements, and browser workers can fetch byte ranges cleanly.

| Method & Path | Owner Guard | Purpose |
|---|---|---|
| `GET /v1/external/config` | Yes | Redacted view of debrid, indexers, usenet, torrent, ranking, home relay, and runtime capabilities. |
| `PUT /v1/external/config` | Yes | Validate and persist updates to `external-providers.json` (`0600`); push encrypted update to Account Sync (`external:config`) when vault is unlocked. |
| `POST /v1/external/test` | Yes | Test a debrid account, indexer endpoint, NNTP server, or home relay connection. |
| `POST /v1/external/search` | Yes | Search PearTube + all enabled external indexers; returns grouped & ranked candidates with cache flags. |
| `POST /v1/external/play` | Yes | Run the unified Play Cascade and return an immediately playable `streamUrl` plus alternate candidates. |
| `POST /v1/external/resolve` | Yes | Resolve a specific `candidateId` into a playable `/v1/external/stream/:token` URL. |
| `GET/HEAD /v1/external/stream/:token` | Token | Range-capable HTTP proxy to the resolved upstream URL (or NZB/NNTP byte-range stream). |
| `POST /v1/external/save` | Yes | Ingest a resolved external stream or candidate into PearTube (`local` acquirer or `relay` handoff). |
| `GET /v1/catalog/browse` | No | Browse movies/series (`type=movie\|series`, `list=popular\|top`, `genre`, `q`, `page`) via P2P meta + Cinemeta/TMDB, annotated with `inLibrary` status. |
| `GET /v1/catalog/title/:imdbId` | No | Full title metadata (poster, backdrop, overview, cast, seasons/episodes) merged with local PearTube availability. |

### Encrypted Account Sync (`src/node/account.js`)

Add one new logical key to the Account Autobee schema (`design/account-sync.md`):

- `external:config` -> `{ version, debrid, indexers, usenet, torrent, ranking, homeRelay, tmdbApiKey, allowExternalOverClearnet, updatedAt }`

When an owner pairs a new phone, Mac, TV, or home relay, their configured debrid keys, indexers, Usenet servers, and ranking rules sync automatically over `peartube/account-auth/v1` with zero plaintext on disk. Hardware-local knobs (such as device `cacheMaxGb`) remain local.

---

## 6. Cross-Platform Rollout Milestones

- **Milestone 1 (This implementation):**
  - Shared `src/external/*` core (all 6 debrid providers, all 5 indexer families, release parser & ranker, Usenet NNTP/NZB + HTTP bridge, direct torrent adapter, catalog discovery, `0600` config store, Range proxy, unified Play Cascade, directed PearTube save/relay handoff).
  - Mount in both `bin/relay.js` and `src/peer-api.js` (instantly giving every Bare worklet app the full server engine!).
  - Wire `external:config` into `src/node/account.js` encrypted Account Sync.
  - Relay Web UI (`src/ui.js`): Discover Movies & TV shelves, title detail with instant Play Cascade, release/source picker ("Versions"), "Save to PearTube" button (local or home relay), and Provider & Indexer settings cards with live Test buttons.
  - Full E2E test suite (`test/external-streaming.e2e.js`) against local mock debrid, Stremio, Torznab, Newznab, Zilean, Nyaa, NNTP, Cinemeta, and home-relay servers (plus `test/ui-page.test.js`, `npm run lint`, and `ast-grep`).
- **Milestone 2 (macOS Desktop GPUI — `desktop/`):**
  - Wire `desktop/src/api.rs` to `/v1/external/*` and `/v1/catalog/*`.
  - Add Catalog/Discover shelves, Play Cascade, Version picker, Save to PearTube button, and Provider Settings screen.
- **Milestone 3 (Android Mobile & iOS — `android/app/` & `ios/App/`):**
  - Wire `LoopbackApi.kt` and `LoopbackApi.swift` to `/v1/external/*` and `/v1/catalog/*`.
  - Upgrade Watch & Discover screens so tapping Play on any movie or episode runs the unified Play Cascade, shows source/version badges, and offers one-tap Save to PearTube (local or home relay).
- **Milestone 4 (TV Leanback — `android/tv/` & `desktop/src/receiver_main.rs`):**
  - Upgrade TV apps from Cast-only receivers into full 10-foot D-pad MediaStorm + PearTube clients backed by the same embedded `openPeerApi`, while keeping Cast Receiver active in the background and from the home bar.
- **Milestone 5 (`peartube-native` Rust Engine Parity & Native BitTorrent/NNTP):**
  - Port `src/external/*` HTTP routes and `external:config` sync to `peartube-native`, and hook native Rust BitTorrent (`librqbit`) and high-throughput NNTP streaming into the direct magnet / Usenet engine interfaces.
