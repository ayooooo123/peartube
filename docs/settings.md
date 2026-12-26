# Settings and environment variables

Settings live in `settings.json` (`0600`) in `PEARTUBE_STORAGE`, never in the Corestore. Precedence: `settings.json` > env var > default. On the Settings tab, a card with a **Save changes** button changes nothing until you press it. The metadata switches, adding or removing a metadata source, and the **Remove** buttons of the external providers apply at once. Most settings apply in place (**Applies on save**), and those that shape the node (peer port, channel, bootstrap, blind relays, private routing, HiveRelays, channel publishing, Soulseek port and sharing) reopen the node, jobs, plugins and cast stack in the same process, dropping peers for a few seconds (**Applies on save, reconnects peers**). `PUT /v1/settings` with `null` puts a value back to its env var or default. **Restart relay** under Access reopens everything the same way. The peer port and the guard port can't share a fixed port.

Every variable except `PEARTUBE_STORAGE`, `PEARTUBE_API_HOST`, `PEARTUBE_API_PORT`,
`PEARTUBE_API_TOKEN`, `PEARTUBE_SOURCES`, `PEARTUBE_PLUGINS_DIR`, `PEARTUBE_WATCH_DIR`,
`PEARTUBE_ALLOW_PRIVATE_URLS`, `PEARTUBE_SLSK_SHARE_DIR`, `UBIT_CONFIG_DIR`, `UBIT_BIN`, the
`PEARTUBE_PRIVATE_RELAY*` guard mode and those marked "Env only" is also a setting in `/v1/settings`. All of
those settings except `PEARTUBE_CACHE_MAX_GB` have a control in the web UI (for `PEARTUBE_CHANNEL` it is only **Restore channel**, which sets the channel from the 12-word recovery phrase). An env var is that setting's starting value; a change
saved in the UI or through the API overrides it until you put the env value back.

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
| `PEARTUBE_REPLICATE_MBPS` | `80` | Shared backfill download cap; backfill also pauses while a relay reports viewers (`peartube/bulk-busy`) and resumes after. `0` removes the cap |
| `PEARTUBE_HIVERELAYS` | none | Comma-separated [HiveRelay](https://www.npmjs.com/package/p2p-hiverelay) URLs (`http://host:9100=TOKEN` or bare) recruited as supplemental seeders. A HiveRelay that refuses the key (401 or 403) is not asked again until a restart or a forced run |
| `PEARTUBE_HIVERELAY_API_KEY` | none | Shared Bearer key for HiveRelay entries without an inline `=TOKEN` |
| `PEARTUBE_HIVERELAY_DISCOVER` | off | `1`: discover HiveRelays on the `hiverelay-discovery-v1` DHT topic and send signed seed requests. A HiveRelay that denies a video is not asked for it again for a day |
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
| `PEARTUBE_API_TOKEN` | none | Bearer token required for writes on `/v1/*` and to use the owner routes, such as `/v1/settings` and `/v1/identity`; see [HTTP API](http-api.md) for the exact rules |
| `PEARTUBE_ALLOW_PRIVATE_URLS` | off | `1`: let direct downloads, feeds and link identification fetch from loopback and private (LAN, CGNAT, ULA) addresses. Off, those are refused at every redirect and after DNS resolution. Link-local addresses (`169.254.0.0/16`, `fe80::/10`, cloud metadata) are refused either way |
| `PEARTUBE_CACHE_MAX_GB` | `0` | Limit of the playback cache in GB; `0` means no limit. Set it here or with `PUT /v1/settings` (`cacheMaxGb`); the web UI has no control for it |
| `PEARTUBE_META_SOURCES` | none | Comma-separated keys of the metadata channels to follow |
| `PEARTUBE_P2P_ONLY_METADATA` | off | `1`: turns off IntroDB lookups and the metadata auto-mirror, and relies on metadata from peers. `/v1/identify` still asks Cinemeta |
| `PEARTUBE_SEED_FULL_METADATA` | off | `1`: seed the full catalog of every followed metadata channel |
| `PEARTUBE_AUTO_MIRROR_METADATA` | off | `1`: mirror the metadata of this relay's library into its own metadata channel. Has no effect with private routing or P2P-only metadata. The channel's key is in `meta-channel.json` in the storage folder; removing the channel in the web page keeps the key, and following it again or turning this setting on again continues the same channel. For a new channel, which followers of the old one do not see, stop the relay, move that file away and start it |
| `PEARTUBE_RECHUNK` | off | `1`: at every start, move videos from the old shared storage into their own files |
| `PEARTUBE_HIVERELAY` | off | Env only. `1`: same as `PEARTUBE_HIVERELAY_DISCOVER=1`, but the web UI cannot turn it off |
| `PEARTUBE_HTTPS_PORT` | `8443` | Env only. HTTPS port, used when a certificate and key exist; `0` turns HTTPS off. See [HTTPS on the LAN](relay-install.md#https-on-the-lan) |
| `PEARTUBE_TLS_CERT` | `<PEARTUBE_STORAGE>/tls.crt` | Env only. Certificate file for HTTPS |
| `PEARTUBE_TLS_KEY` | `<PEARTUBE_STORAGE>/tls.key` | Env only. Private key file for HTTPS |
| `PEARTUBE_TLS_CA` | `<PEARTUBE_STORAGE>/ca.crt` | Env only. CA certificate that the relay serves at `/ca.crt` |
| `PEARTUBE_VAULT_KEY` | none | Env only. Vault key, 64 hex characters; unlocks a configured identity vault at start |
| `PEARTUBE_VAULT_KEY_FILE` | none | Env only. File that holds the vault key; read when `PEARTUBE_VAULT_KEY` is not a valid key |
| `PEARTUBE_PRIVATE_HOST` | none | Env only. Local address that the guard forwarder binds to |
| `PEARTUBE_GUARD_SEED` | random | Env only. 64 hex characters that fix the key of the standalone guard forwarder |
| `PEARTUBE_INTRODB_URL` | `https://api.introdb.app` | Env only. IntroDB-compatible service for skip-segment timestamps |
| `PEARTUBE_FFMPEG_BIN` | `ffmpeg` | Env only. `ffmpeg` program that converts mirrored artwork to WebP; without it the original image is kept |
