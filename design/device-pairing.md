# Keet-Style "Add a Device" Blind Pairing Protocol & Onboarding (Task 3)

This specification defines how an owner links a new PearTube device (Android, iOS, macOS Desktop, or home Relay) to an existing account as a full multi-device owner without ever typing or pasting a 12-word recovery phrase. The protocol follows Holepunch's `blind-pairing` design and stays byte-for-byte identical between the JavaScript engine (`peartube`) and the Rust engine (`peartube-native`).

---

## 1. User Experience & Flows

### 1.1 First-Run Welcome Gate (Android, iOS, macOS Desktop)

On a fresh install (no saved channel, no followed channels, no `vault.enc`, no completed onboarding flag):

1. Show a clean, full-screen **Welcome to PearTube** screen with two primary choices:
   - **"Start a new channel"** — creates a fresh personal channel + 12-word vault (and offers optional Biometric/PIN Keychain lock right away or in Settings) and opens Home immediately.
   - **"Link to an existing device"** — opens the Keet-style pairing screen (camera QR scanner + paste/type short invite code + optional fallback *"Use 12-word recovery phrase"*).
2. Existing installs (already configured) never see the welcome gate.

### 1.2 Adding a Device from an Existing Owner Device ("Add a device")

Promoted out of "Under the Hood" into a first-class **"Account & Devices"** screen in Settings (and in the Relay Web UI under Channels):

1. Owner taps **"Add a device"** (requires unlocked vault if Keychain/Passkey lock is enabled).
2. Existing device starts a **5-minute ephemeral pairing session** and displays:
   - A **QR code** encoding `peartube://pair/<inviteToken>` (with optional `?lan=<ip>:<port>` hint for instant local Wi-Fi connection).
   - A **short copyable invite code** (base32/crockford grouped, e.g. `PT-...`, encoding the exact same compact invite bytes) plus a live countdown timer and **Cancel** button.
   - **Never puts the 12-word mnemonic or raw `vaultKey` into the QR code or invite string.**
3. New device scans the QR code or pastes the invite code.
4. Both devices connect over LAN mDNS or Hyperswarm on the ephemeral pairing topic derived from the invite secret, run an encrypted handshake, and display the **same 4-digit SAS verification code** (e.g. `4821`) derived from the handshake transcript!
5. Existing device pops up **"Approve Pixel 9?"** showing the new device's name, its short writer key fingerprint, and the 4-digit check code (`4821`), with **Approve** / **Deny** buttons.
6. Upon tapping **Approve**:
   - Existing device sends the encrypted owner vault payload (`mnemonic`, `channelKey`, `accountKey`, plus current device label) over the authenticated pairing session, and immediately grants the new device's writer key (`owner`) on the public channel if needed.
   - New device receives the vault, enrolls it into its local native Keychain (biometric/PIN prompt if enabled), sends an **immediate `claim` op** (with its device name, e.g. `"Pixel 9"`) on both the public channel and the private Account Sync Autobee so both devices immediately list each other under **Account & Devices**, and syncs the entire Account Autobee automatically!

### 1.3 Linking a Device That Already Auto-Created a Channel

If the user links from Settings on a device that already created a local channel:

- **0 locally published items:** Silently retire the empty local channel, migrate any local followed channels, watch progress, Discover creators, visited shelves, and Soulseek settings into the newly synced Account Autobee (preserving everything!), and switch cleanly to the linked account.
- **1+ locally published items:** Prompt the user clearly:
  - **"Import into linked channel"** (re-announces local media cores under the linked channel + migrates local state into Account Sync), OR
  - **"Replace local channel"** (switches cleanly to the linked account without merging local uploads).

---

## 2. Wire Protocol (`peartube/pair/v1` — Blind Pairing)

### 2.1 Ephemeral Invite Format

When the Inviter starts a pairing session (`ttlMs = 300_000`, 5 minutes):

- Generates random 32-byte `inviteSecret` and 16-byte `sessionId`.
- Derives:
  - `pairTopic = blake2b_256("peartube:pair-topic:v1:" || inviteSecret)` (32 bytes, joined on Hyperswarm & LAN mDNS for 5 min only).
  - `inviteAuthKey = SHA256("peartube:pair-auth:v1:" || inviteSecret)` (32 bytes).
  - `inviteEncKey = SHA256("peartube:pair-enc:v1:" || inviteSecret)` (32 bytes).
- Compact invite payload (48 bytes): `sessionId (16B) || inviteSecret (32B)` encoded as base64url (64 chars):
  - URI: `peartube://pair/<base64url-48B>?pk=<inviterPeerPubHex>[&lan=<host>:<port>]`
  - Short invite code: Crockford Base32 of the 48 bytes (grouped in 4s) or the `peartube://pair/...` URI.

### 2.2 Protomux Control Protocol (`spec/protocols.js` — `PAIR`)

Runs over `src/control-channel.js` on protocol **`peartube/pair/v1`**:

1. **Candidate -> Inviter: `request` (`pair-request` -> `pair-decision`)**
   - Candidate proves knowledge of `inviteSecret` by computing:
     - `nonceC` (32 random bytes)
     - `mac = HMAC-SHA256(inviteAuthKey, "peartube:pair-req:v1:" || sessionId || candidatePeerPub || inviterPeerPub || nonceC || candidateDeviceName)`
   - Sends `pair-request`: `{ sessionId: fixed16, nonceC: fixed32, mac: fixed32, deviceName: string, channelWriterKey: fixed32, accountWriterKey: fixed32 }`.
   - Inviter verifies `sessionId` matches the active non-expired session and verifies `mac` in constant time. Wrong MAC or expired session is rejected immediately; single-use session rejects concurrent candidates after one is pending/approved.
   - Both sides independently compute the **4-digit SAS check code**:
     ```
     sasHash = SHA256("peartube:pair-sas:v1:" || inviteAuthKey || sessionId || candidatePeerPub || inviterPeerPub || nonceC)
     sasCode = String(readUInt32BE(sasHash, 0) % 10000).padStart(4, '0')
     ```
   - Inviter emits `{ event: 'pairRequest', request: { requestId, deviceName, sasCode, channelWriterKey } }` to the UI and waits (up to remaining TTL) for the owner to call `pairApprove(requestId)` or `pairDeny(requestId)`.
   - If denied (or timed out): Inviter replies `pair-decision { approved: false, nonce: 24B zero, ciphertext: empty, error: "Denied by owner" }` and keeps or closes the session.
   - If approved:
     - Inviter encrypts JSON `{ mnemonic, channelKey, accountKey, inviterName }` with XSalsa20-Poly1305 using `inviteEncKey` + random 24-byte `nonce` (binding `sessionId || candidatePeerPub` via derived `sessionKey = SHA256("peartube:pair-payload:v1:" || inviteEncKey || sessionId || candidatePeerPub || nonceC)`).
     - Inviter optionally grants `channelWriterKey` as `owner` on the public channel right away.
     - Inviter replies `pair-decision { approved: true, nonce: fixed24, ciphertext: buffer, error: "" }` and **immediately destroys the ephemeral pairing session** (zeroizes `inviteSecret`, leaves `pairTopic`).
2. **Candidate Completion:**
   - Candidate decrypts `ciphertext` using `sessionKey` + `nonce`, validates `mnemonic`, verifies `deriveIdentity(mnemonic).channelKey === channelKey`.
   - Candidate saves the vault (encrypting into native Keychain if enabled), switches to the linked channel + Account Sync Autobee, sends an immediate `claim` op with its `deviceName` on BOTH the public channel and Account Sync Autobee, and wipes `inviteSecret` from RAM.

---

## 3. Node, Worklet IPC & HTTP API Surface (JS + Rust Parity)

- **Node & Worklet IPC (`worklet/worker.js` & `peartube-native/src/app.rs`):**
  - `pairStart({ ttlMs?, deviceName? })` -> `{ sessionId, uri, code, expiresAt }`
  - `pairCancel()` -> cancels active pairing session & leaves `pairTopic`
  - `pairStatus()` -> `{ active, sessionId?, uri?, code?, expiresAt?, pendingRequest?: { requestId, deviceName, sasCode, writerKey } }`
  - `pairApprove({ requestId })` -> approves pending request, sends encrypted vault, closes session
  - `pairDeny({ requestId })` -> denies pending request
  - `pairJoin({ uriOrCode, deviceName })` -> connects to Inviter, returns `{ sasCode }` via `pairStatus` / `pair` event while waiting for approval, resolves with `{ paired: true, channelKey, accountKey, mnemonic }` (or automatically applies + claims on the node!)
  - Events: `{ event: 'pair', pair: pairStatus }`
- **Relay HTTP API (`src/http.js` & `peartube-native/src/http.rs`, all `requireOwner`):**
  - `GET /v1/pair/status`
  - `POST /v1/pair/start`
  - `POST /v1/pair/cancel`
  - `POST /v1/pair/approve` (`{ requestId }`)
  - `POST /v1/pair/deny` (`{ requestId }`)
  - `POST /v1/pair/join` (`{ uri, deviceName }`)

---

## 4. Security Properties

1. **Blind invites:** The QR code / invite string contains zero long-term secrets; intercepting it after the 5-minute TTL (or after one pairing completes) yields nothing.
2. **Active MITM protection:** Both MAC and payload encryption bind `candidatePeerPub` and `inviterPeerPub` from the Noise XX stream, and the human-verified 4-digit SAS check code confirms both devices see the same handshake.
3. **Explicit consent:** No device joins your account without the owner tapping **Approve** on an already-linked device.
4. **Immediate visibility & revocation:** Immediate `claim` with device name puts the new device into `writers` on both Autobees right away, so the owner can see or revoke it immediately.
