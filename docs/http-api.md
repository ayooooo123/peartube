# Web UI and HTTP API

One port serves the UI at `/`, the `/v1` API, video at `/v1/blob`, the Stremio addon and the M3U playlist; the node's blob server stays on loopback behind `/v1/blob`.

- **With `PEARTUBE_API_TOKEN`:** `POST`/`PUT`/`DELETE` on `/v1/*` require `Authorization: Bearer <token>`. So does every method on the owner routes: `/v1/settings`, `/v1/restart`, `/v1/diagnostics`, `/v1/identity`, `/v1/vault`, `/v1/account`, `/v1/pair`, `/v1/discover`, `/v1/external` and `/v1/providers/:name/thumb/:id`, except the media links under `/v1/discover/stream/`, `/v1/discover/sub/` and `/v1/external/stream/`. `GET` playback, Stremio and M3U routes stay open.
- **Without a token:** clients on private addresses reached by IP literal, `localhost` or `.local` may use every write and owner route; public clients and DNS-rebound `Host` headers get `403`. Anyone on that network can queue a download of any public URL.
- **Either way:** a write whose `Origin` is not the relay's own page gets `403`. Replies to writes and from the owner routes carry no `Access-Control-Allow-Origin`, so another site's page cannot read them. Other `GET`/`HEAD` replies carry `*`. Every `OPTIONS` reply carries `*` too, on any path, but allows only `GET`, `HEAD` and `OPTIONS`.

These are the main routes; `src/http.js` has all of them.

| Route | Does |
|---|---|
| `GET /` | Web UI |
| `GET/PUT /v1/settings` | Settings with each one's `value`, `source` (`file`, `env` or `default`), `env`, `envSet`, `live` flag and `restartNeeded`. `PUT` applies before it answers; `null` puts a value back to its env var or default; secrets inside URLs never return |
| `GET /v1/identity`, `POST /v1/identity/{writers,epoch,recover}`, `PATCH/DELETE /v1/identity/writers/:key` | Channel writer ACL, 12-word recovery phrase (`?reveal=1` / `recover`), and paid subscriber epoch pass rotation; same token and origin gate as `/v1/settings` |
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
