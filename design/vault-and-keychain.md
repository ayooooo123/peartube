# Native Keychain Vault & At-Rest Encryption (Task 1)

This specification defines how PearTube protects an owner's recovery vault and private account keys at rest, locks and zeroizes keys on suspend or close, isolates private account replication from public peers, and unlocks via native hardware keychains, WebAuthn Passkeys, or headless relay key files. Both the JavaScript engine (`peartube`) and the Rust engine (`peartube-native`) implement the exact same file formats and cryptographic derivations.

---

## 1. Threat Model & Key Answers

### 1.1 Isolating the Private Account Autobee from Public `store.replicate`

Today, a node attaches its single Corestore (`<storage>/corestore`) to every peer connection (`store.replicate(conn)` + `wakeup.addStream(stream)`). Public followers connect to that Corestore to read the public channel and media blobs.

To prevent any public peer or stranger from ever seeing, probing, or receiving metadata about the private Account Autobee (Task 2):

1. **Separate Corestore (`<storage>/account-store/`):** The private Account Autobee never lives inside `<storage>/corestore`. Public connections attach only `<storage>/corestore`.
2. **Authenticated replication gate (`peartube/account-auth/v1`):** Two linked owner devices mutually prove knowledge of `accountAuthKey` (derived from the 12-word vault) bound to their Noise session keys before attaching `accountStore.replicate(conn)` and a dedicated `accountWakeup` stream. Unauthenticated peers never receive a discovery key, wakeup hint, or block for the account store.
3. **Wire + at-rest block encryption without disk key persistence:** The Account Autobee uses `accountEncryptionKey` in RAM only (never persisted to `autobee/encryption` `userData` on disk). When locked, `accountStore` is closed and `accountEncryptionKey` is wiped from memory.

### 1.2 Zero Secret Keys in RAM on Suspend / Background Playback

Mobile and desktop apps keep the public node alive in the background during music playback, TV casting, or active downloads (`TransferService`). Keeping secret keys in RAM while backgrounded defeats at-rest protection.

PearTube solves this by splitting runtime state into two layers:

- **Public & media layer (`corestore`, `channel`, `sources`, `blobs`, `blobServer`, `swarm`, `cast`):** Continues streaming cached/public audio, casting, and running active transfers without any secret key in RAM.
- **Locked vault & private account layer (`vault`, `accountStore`, `idVault`):** On **suspend** (app enters background) or **close**, the engine **immediately** closes the private Account Autobee and zeroes every secret buffer in RAM (`sodium_memzero` in JS, `zeroize` in Rust): `vmk`, `mnemonic`, `vaultKey`, `ownerKeyPair.secretKey`, `accountKeyPair.secretKey`, `accountEncryptionKey`, `accountAuthKey`, and `sealKeyPair.secretKey`.
- **Write-only background queue (`sealed-pending.ndjson`):** `vault.enc` exposes a non-secret X25519 **public sealing key** (`sealPublicKey`). While locked, background playback or downloads can append small encrypted deltas (e.g., playback resume position) using libsodium `crypto_box_seal(plaintext, sealPublicKey)`. Because sealing uses only the public key, **no secret key exists in RAM**. On the next biometric/PIN/Passkey unlock, the engine opens each sealed line with `crypto_box_seal_open`, delivers the pending records to the Account Sync layer, and truncates `sealed-pending.ndjson`.

---

## 2. Cryptographic Derivations (`src/mnemonic.js` & `src/mnemonic.rs`)

Given a validated 12- or 24-word BIP-39 mnemonic `M`, `seed = SHA256("peartube:mnemonic:v1:" || M)`:

| Key / Value | Formula | Size / Encoding | Purpose |
|---|---|---|---|
| `genesisKeyPair` | `Ed25519(SHA256("peartube:genesis:v1:" \|\| seed))` | 32B pub / 64B sec | Existing public channel founder key |
| `channelKey` | `Hypercore.key(v1, genesisKeyPair.publicKey)` | 64 hex | Existing public channel key |
| `ownerKeyPair` | `Ed25519(SHA256("peartube:owner:v1:" \|\| seed))` | 32B pub / 64B sec | Existing detached owner claim signer |
| `vaultKey` | `SHA256("peartube:vault:v1:" \|\| seed)` | 32 bytes | Existing paid-epoch root |
| `accountKeyPair` | `Ed25519(SHA256("peartube:account-genesis:v1:" \|\| seed))` | 32B pub / 64B sec | Private Account Autobee founder key |
| `accountKey` | `Hypercore.key(v1, accountKeyPair.publicKey)` | 64 hex | Private Account Autobee key |
| `accountEncryptionKey` | `SHA256("peartube:account-enc:v1:" \|\| seed)` | 32 bytes | Private Account Autobee block encryption key (RAM only) |
| `accountAuthKey` | `SHA256("peartube:account-auth:v1:" \|\| seed)` | 32 bytes | Mutual peer auth key for `peartube/account-auth/v1` |
| `sealSeed` | `SHA256("peartube:seal:v1:" \|\| seed)` | 32 bytes | Seed for write-only sealed-box keypair |
| `sealKeyPair` | `crypto_box_seed_keypair(sealSeed)` (`sk = SHA512(sealSeed)[0..32]`, `pk = X25519_base(clamp(sk))`) | 32B pub / 32B sec | Asymmetric write-only sealed-box queue while locked |

`sealForPublicKey(plaintext, sealPublicKeyHex)` uses standard libsodium `crypto_box_seal`:
- Ephemeral X25519 `(epk, esk)`, `nonce = BLAKE2b-192(epk || recipient_pk)` (24 bytes), `shared = HSalsa20(X25519(esk, recipient_pk), 0^16)`, `box = XSalsa20-Poly1305(shared, nonce, plaintext)`.
- Wire encoding: `hex(epk || box)` (96 + 2 * plaintext_len hex chars).

---

## 3. Vault File Format (`<storage>/vault.enc`, mode `0600`)

`vault.enc` is written atomically (`vault.enc.tmp` -> rename, `0600`). It replaces plaintext `mnemonic` storage in `identity.json` and `settings.json`.

```json
{
  "v": 1,
  "alg": "xsalsa20-poly1305",
  "channelKey": "<64-hex>",
  "ownerPublicKey": "<64-hex>",
  "founded": "<64-hex or empty>",
  "sealPublicKey": "<64-hex>",
  "nonce": "<48-hex (24 bytes)>",
  "ct": "<hex (MAC || ciphertext)>",
  "slots": [
    {
      "id": "<uuid or short id>",
      "kind": "keychain | passkey | passphrase | keyfile",
      "label": "Pixel 9 Biometric | YubiKey 5C | Relay Passphrase",
      "createdAt": 1764040000000,
      "kdf": "raw | pbkdf2-sha256 | webauthn-prf",
      "salt": "<64-hex (32 bytes, for pbkdf2-sha256 or webauthn-prf)>",
      "iterations": 600000,
      "credentialId": "<base64url (for passkey)>",
      "rpId": "<hostname (for passkey)>",
      "wrappedVmk": "<144-hex (24B nonce || 16B MAC || 32B VMK)>"
    }
  ]
}
```

### Vault Master Key (VMK) & Slots

- A random 32-byte **VMK** encrypts the JSON payload inside `ct`:
  ```json
  {
    "mnemonic": "<12 or 24 words>",
    "accessKeys": { "<channel>:<epoch>": "<64-hex>" }
  }
  ```
- Each unlock method is an independent **slot** wrapping the same 32-byte `VMK` using XSalsa20-Poly1305 (`nonce || MAC || ct`, 144 hex chars):
  1. **`keychain`:** Native hardware keychain stores a 32-byte Keychain Wrapping Key (or the VMK directly, with `wrappedVmk` optional/wrapped under a device key). On Android, `AndroidKeyStore` AES-256-GCM key gated by `AUTH_BIOMETRIC_STRONG | AUTH_DEVICE_CREDENTIAL` encrypts the 32-byte VMK on disk (`vault-key.bin`). On iOS/macOS, Keychain stores the 32-byte VMK with `SecAccessControl` (`.biometryCurrentSet` / `.devicePasscode`, `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`).
  2. **`passkey` (WebAuthn PRF):** Browser / Credential Manager creates a discoverable passkey with `extensions: { prf: { eval: { first: saltBytes } } }`. The 32-byte PRF output `prfOut` derives `slotKek = SHA256("peartube:slot:webauthn-prf:v1:" || salt || prfOut)`, which wraps the 32-byte `VMK`. Adding or removing a passkey updates `slots[]` without re-encrypting `ct` or any Autobee.
  3. **`passphrase`:** `slotKek = PBKDF2-HMAC-SHA256(utf8(passphrase), saltBytes, iterations, 32)` (default 600,000 iterations, pure SHA-256 so Node, Bare, and Rust match byte-for-byte with zero extra native libs).
  4. **`keyfile` / env (Headless Relay):** Optional `PEARTUBE_VAULT_KEY_FILE` (32-byte hex file, `0600`) or `PEARTUBE_VAULT_KEY` (64-hex env) supplies the raw 32-byte KEK/VMK at boot so unattended relays restart cleanly.

### Plaintext Migration & Backwards Compatibility

- If `vault.enc` does not exist, the node behaves as before (reading `identity.json`), reporting `vault.configured = false, vault.locked = false`.
- Calling `setupVault` / `enableVault` encrypts the current `mnemonic` + `accessKeys` into `vault.enc`, rewrites `identity.json` with `mnemonic: ""` and `accessKeys: {}` (preserving only non-secret `founded`), and strips plaintext `mnemonic` from app `settings.json`.
- If `vault.enc` exists at startup and no VMK is supplied, the node starts **locked** (`vault.configured = true, vault.locked = true`): the public channel opens in read-only/public mode using `founded`/`channelKey`, public media streams normally, `sealPublicKey` accepts sealed-box pending records, and private operations (`revealMnemonic`, `rotateEpoch`, `claimWithMnemonic`, private Account Autobee) return a clear `Vault is locked` error until `unlockVault` succeeds.

---

## 4. IPC / Worklet & HTTP API Surface

### Worklet IPC Methods (`worklet/worker.js` & `peartube-native/src/app.rs`)

- `vaultStatus()` -> `{ configured, locked, sealPublicKey, channelKey, slots: [{ id, kind, label, createdAt, credentialId?, rpId?, salt? }], pendingCount }`
- `vaultSetup({ vmkHex?, passphrase?, slotKind?, slotLabel?, prfOutputHex?, credentialId?, rpId?, saltHex? })` -> migrates/creates `vault.enc`, returns `vaultStatus`
- `vaultUnlock({ vmkHex?, slotId?, passphrase?, prfOutputHex? })` -> unlocks in RAM, drains `sealed-pending.ndjson`, returns `{ status, pending }`
- `vaultLock()` -> closes private account resources, zeroizes all secret keys in RAM, emits `vault` event (`{ locked: true }`), returns `vaultStatus`
- `vaultAddSlot({ kind, label, passphrase?, prfOutputHex?, credentialId?, rpId?, saltHex?, rawKeyHex? })` -> requires unlocked vault, adds a wrapped VMK slot
- `vaultRemoveSlot({ id })` -> requires unlocked vault, refuses to remove the last remaining slot unless `force: true`
- `vaultSealPending({ record })` -> works while locked or unlocked; seals JSON `record` under `sealPublicKey` into `sealed-pending.ndjson`

### Relay HTTP Routes (`src/http.js` & `peartube-native/src/http.rs`, all `requireOwner`)

- `GET /v1/vault/status` -> `vaultStatus()`
- `POST /v1/vault/setup` -> enrolls vault (passkey PRF, passphrase, or raw key)
- `POST /v1/vault/unlock` -> unlocks vault with `passphrase`, `prfOutputHex` + `slotId`, or `vmkHex`
- `POST /v1/vault/lock` -> locks vault and zeroizes RAM keys immediately
- `POST /v1/vault/slots` -> adds a passkey or passphrase slot (while unlocked)
- `DELETE /v1/vault/slots/:id` -> removes a slot (while unlocked)
- `POST /v1/vault/passkey/challenge` -> generates a fresh 32-byte challenge + 32-byte PRF salt for WebAuthn registration/assertion

---

## 5. Platform Keychain Implementations

| Platform | Hardware Store | Biometric / PIN Gate | Lock Trigger |
|---|---|---|---|
| **Android** (`VaultKeychain.kt`) | `AndroidKeyStore` AES-256-GCM wrapping key + `noBackupFilesDir/vault-key.bin` | `BiometricPrompt` + `CryptoObject` (`BIOMETRIC_STRONG \| DEVICE_CREDENTIAL`) | `AppModel.onBackground()` calls `worker.vaultLock()` immediately (even when `TransferService` keeps audio/cast/downloads running) + `Bare.on('suspend')` |
| **iOS** (`VaultKeychain.swift`) | Apple Keychain (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) | `SecAccessControlCreateWithFlags([.biometryCurrentSet, .or, .devicePasscode])` + `LAContext` | `AppModel.sceneChanged(.background)` calls `worker.vaultLock()` immediately + `Bare.on('suspend')` |
| **macOS Desktop** (`desktop/src/keychain.rs`) | macOS Keychain (`Security.framework`) | `SecAccessControlCreateWithFlags` (Touch ID / device passcode) with Login Keychain fallback | App hide / sleep / quit calls `worker.vault_lock()` |
| **Relay (Linux/Docker/Web UI)** | `vault.enc` slots (`passkey` WebAuthn PRF, `passphrase` PBKDF2-SHA256, `PEARTUBE_VAULT_KEY_FILE`) | Browser WebAuthn Passkey (Touch ID / YubiKey / OS passkey) or passphrase in Relay UI | Manual Lock button or configurable idle lock timeout |
