# Private Account Sync Autobee (Task 2)

This specification defines how PearTube synchronizes all personal account and library state across an owner's linked devices (Android, iOS, macOS Desktop, and linked home Relays) using a private, isolated, encrypted Autobee. Both the JavaScript engine (`peartube`) and the Rust engine (`peartube-native`) implement the exact same wire format, key derivations, and deterministic conflict rules.

---

## 1. Architecture & Holepunch Best Practices

### 1.1 Separate Corestore + Authenticated Replication Gate (Zero Public Leakage)

- Public channels, followed channels, and media blobs stay in `<storage>/corestore`, attached to public peer connections via `store.replicate(conn)`.
- The Private Account Autobee lives in an **isolated Corestore** (`<storage>/account-store/`). Public peers never touch `accountStore` and never receive discovery keys, wakeup hints, or blocks for it.
- Owner devices discover each other on a dedicated topic `accountTopic = blake2b("peartube:account-topic:v1:" || accountKey)` (on Hyperswarm and LAN mDNS), and also probe already-connected peers (e.g., your home relay connected via your public channel).
- Before attaching `accountStore.replicate(conn)` and a dedicated `accountWakeup` stream, both peers run a 2-message mutual authentication handshake on Protomux protocol **`peartube/account-auth/v1`**:
  - Both sides hold `accountAuthKey` (32 bytes, derived from the 12-word vault in Task 1).
  - Each side sends a 32-byte random `nonce` plus `mac = HMAC-SHA256(accountAuthKey, "peartube:account-auth:v1:" || localPeerPub || remotePeerPub || localNonce || remoteNonce)` (initiator sends `hello(nonceA)`, responder replies `auth(nonceB, macB)`, initiator finishes `confirm(macA)`).
  - Only after both MACs verify in constant time does either side attach `accountStore.replicate(conn)` and `accountWakeup.addStream(stream)`.
  - Binding the MAC to `localPeerPub || remotePeerPub` from the active Noise XX stream prevents replay and MITM attacks.

### 1.2 Opaque-Key AEAD (Zero Keys on Disk, Blind-Mirror Ready)

Standard `Autobee({ encryptionKey })` persists `autobee/encryption` into local RocksDB `userData` on disk, which breaks hardware-Keychain at-rest locking. Instead:

- `accountEncryptionKey` (32 bytes, derived from the 12-word vault in Task 1) lives **in RAM only** and is zeroized immediately on `lockVault()` / `close()` (and on mobile device lock or extended 10-minute background timeout; brief `node.suspend()` parks `accountStore` without wiping RAM keys so quick app switches stay unlocked).
- Every logical record key `logicalKey` (e.g., `source:<channelKey>`, `watch:<entryKey>`) maps deterministically to an opaque 64-hex slot key:
  ```
  slotKey = hex(HMAC-SHA256(accountEncryptionKey, "peartube:account-key:v1:" || logicalKey))
  ```
  View storage uses `a/<slotKey>`. Inspecting RocksDB SSTs on disk reveals neither record names nor record values.
- Every oplog op and view value payload is encrypted with XSalsa20-Poly1305 (`accountEncryptionKey`, random 24-byte `nonce`):
  - Plaintext JSON inside ciphertext:
    ```json
    {
      "k": "<logicalKey>",
      "d": false,
      "v": { ... }
    }
    ```
    where `d: true` is a deletion tombstone (`v` omitted).
  - Ciphertext binds `(accountKey, slotKey, rev, ts)` by deriving per-op subkey `opKey = SHA256("peartube:account-op:v1:" || accountEncryptionKey || accountKey || slotKey || rev || ts)` so ciphertexts cannot be transplanted across slots or revisions.
- **Blind-mirror home Relay support:** Because `apply()` reads only the unencrypted op envelope (`type`, `slotKey`, `rev`, `ts`, `nonce`, `ct`, `claim`), even a **locked** home relay that knows `accountKey` + `ownerPublicKey` (non-secret metadata stored in `vault.enc`) can mirror and linearize the encrypted Account Autobee 24/7 without ever holding `accountEncryptionKey` in RAM. An unlocked home relay can both mirror and read/write synced state.

### 1.3 Causal Conflict Resolution (Holepunch Autobase Best Practice)

Raw wall-clock LWW fails when one device's clock lags behind another's. Following Holepunch's causal ordering model:

- Every op carries a per-slot Lamport revision `rev` (integer >= 1) and wall-clock `ts` (ms since epoch):
  - When modifying or deleting `slotKey`, the writer sets `rev = (currentViewEntry?.rev || 0) + 1`.
  - A causal update or delete therefore ALWAYS has strictly higher `rev` than the state it observed, regardless of clock skew.
- Deterministic `apply()` rule in both JS (`src/account-apply.js`) and Rust (`src/node/account_apply.rs`):
  - Authorize writer using the exact same owner ACL model as `src/apply.js`: genesis founder (`writer === accountKey`), previously admitted `writer/<hex>` with role `owner`, or valid detached `claim` signature against `meta/owner` (not in `revoked/<hex>`). Non-owner writers are ignored.
  - For `type === 'set'` at `a/<slotKey>`:
    - Read existing record `cur` at `a/<slotKey>` (if any).
    - Accept if `!cur`, OR `op.rev > cur.rev`, OR (`op.rev === cur.rev && op.ts > cur.ts`), OR (`op.rev === cur.rev && op.ts === cur.ts && writer > cur.writer`).
    - Store canonical JSON `{"rev":<n>,"ts":<n>,"writer":"<64hex>","nonce":"<48hex>","ct":"<hex>"}` at `a/<slotKey>`.
  - Deletions write an encrypted tombstone (`{ k, d: true }`) at `rev + 1` so stale offline edits never resurrect deleted items, while a later causal re-add increments `rev` again and revives the item.

---

## 2. Synced State Schema (`logicalKey` Namespace)

All personal account & library state syncs; hardware-local knobs stay local on each device.

| Logical Key | Synced Payload `v` | Notes |
|---|---|---|
| `source:<64hex>` | `{ key, kind: "channel", alias, addedAt }` | Followed PearTube channels; delete writes tombstone |
| `watch:<entryKey>` | `{ key, id, positionMs, durationMs, updatedAt }` | Video resume progress ("Keep playing") |
| `music:state` | `{ trackKey, queueKeys, index, positionMs, updatedAt }` | Music resume position & queue |
| `discover:<source>:<creatorId>` | `{ source, id, name, url, handle, addedAt }` | Followed YouTube / SoundCloud / Rumble creators |
| `access:<channelHex>:<epoch>` | `{ channel, epoch, key }` | Saved `peartube://access/…` subscriber passes |
| `soulseek:config` | `{ username, password, server, sharePublicMusic }` | Soulseek credentials & share toggle (encrypted in AEAD) |
| `shelf:<peer>` | `{ peer, label, visitedAt }` | Visited Soulseek shelves |
| `prefs:network` | `{ privateRouting, relayThrough, bootstrap }` | Synced network/routing preferences |

**Explicitly hardware-local (NOT synced):**
- `cacheMaxGb` (each phone/Mac/relay has different disk space)
- Local SoundFont `.sf2` file path
- `lanDiscovery` toggle
- Local TV cast pairings (stay per device)

---

## 3. Lifecycle, Sealed-Pending Drain & API Surface

### 3.1 Lock / Unlock Lifecycle
- **Locked / Suspended:** `accountBee` and `accountStore` are closed (or kept in blind-mirror mode on relays without `accountEncryptionKey` in RAM). Any attempt to read/write decrypted account state fails with `Vault is locked`, while `sealPending(record)` continues accepting write-only sealed updates (e.g., background watch/music progress).
- **Unlocked:** `accountStore` opens, `accountBee` starts syncing over authenticated owner connections, and any drained `sealed-pending.ndjson` records from Task 1 are automatically applied into `accountBee`!

### 3.2 Node, Worklet IPC & HTTP API (JS + Rust Parity)

- **Node methods:**
  - `accountState()` -> full decrypted snapshot `{ sources, watchHistory, musicState, discoverCreators, accessKeys, soulseek, visitedShelves, networkPrefs }`
  - `accountPut(logicalKey, value)` -> encrypts & appends `set` op (`rev = cur + 1`)
  - `accountDelete(logicalKey)` -> encrypts & appends tombstone `set` op (`d: true`, `rev = cur + 1`)
  - `accountSyncStatus()` -> `{ open, writable, peers, recordCount, lastSyncAt, accountKey }`
- **Worklet IPC (`worklet/worker.js` & `peartube-native/src/app.rs`):**
  - `accountState`, `accountPut`, `accountDelete`, `accountSyncStatus`
  - Emits `{ event: 'account' }` whenever remote owner updates apply into the Account Autobee.
- **HTTP API (`src/http.js` & `peartube-native/src/http.rs`, all `requireOwner`):**
  - `GET /v1/account/status`
  - `GET /v1/account/state`
  - `PUT /v1/account/item` (`{ key, value }`)
  - `DELETE /v1/account/item` (`?key=...`)

---

## 4. Implementation Plan (JS + Rust Lockstep)

1. **Wire & Protocol (`spec/protocols.js`, `src/account-apply.js`, `src/account-sync.js`):**
   - Pure deterministic `makeAccountApply` + `deriveAccountSlotKey` + `encryptAccountOp` / `decryptAccountOp` + `peartube/account-auth/v1` mutual handshake.
2. **JS Node Integration (`src/node/account.js`, `src/index.js`, `worklet/worker.js`, `src/http.js`):**
   - Separate `<storage>/account-store` Corestore, automatic open/close wired to `onVaultUnlock` / `onVaultLock`, automatic drain of `sealed-pending` records into `accountPut`, live merge of synced `sources` and `accessKeys` into the running node.
3. **Rust Core Parity (`peartube-native-vault`):**
   - `src/account_apply.rs`, `src/account_sync.rs`, `src/node/account.rs`, wired into `CoreNode`, `App`, and `http.rs`, plus byte-for-byte JS↔Rust parity fixtures & interop tests.
4. **Tests:**
   - JS unit + 2-node + 3-node (including locked blind-mirror relay!) tests in `test/account-sync.test.js` proving:
     - Public follower connected via `store.replicate` receives ZERO account discovery keys or blocks.
     - Two owner devices authenticate via `peartube/account-auth/v1` and sync all 8 record types (including deletes without resurrection and clock-skewed causal edits).
     - Locked home relay mirrors encrypted ciphertext blindly between Phone A and Phone B (never online together!) with zero plaintext on disk.
     - Sealed pending updates queued while locked automatically flush into Account Autobee on unlock.
   - Matching Rust unit + interop tests in `peartube-native-vault`.
