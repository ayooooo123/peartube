// Encrypted at-rest vault (vault.enc, 0600) and write-only sealed-box pending queue.
// Runs identically under Node and Bare worklets (uses only node:crypto SHA-256 + sodium-native).
import b4a from 'b4a'
import sodium from 'sodium-native'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_PBKDF2_ITERATIONS,
  HEX48,
  hmacSha256,
  pbkdf2Sha256,
  sha256
} from './crypto-primitives.js'
import { HEX64, HEX144, cleanText } from './protocol.js'
import { VAULT_PAYLOAD_FIELDS, unknownFields } from './node/storage-format.js'
import { createSecureSecret } from './secure-buffer.js'
import { writeJsonState } from './state-file.js'
import { createVaultPendingQueue } from './vault-pending.js'

export const VAULT_VERSION = 1
export { DEFAULT_PBKDF2_ITERATIONS, hmacSha256, pbkdf2Sha256 }
export const SLOT_KINDS = new Set(['keychain', 'passkey', 'passphrase', 'keyfile'])

export function derivePrfKek(saltHex, prfOutputHex) {
  const s = String(saltHex || '')
    .trim()
    .toLowerCase()
  const p = String(prfOutputHex || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(s) || !HEX64.test(p))
    throw new Error('Passkey PRF salt and output must be 64 hex characters')
  return sha256('peartube:slot:webauthn-prf:v1:', b4a.from(s, 'hex'), b4a.from(p, 'hex'))
}

export function generateVmkHex() {
  return b4a.toString(randomBytes(32), 'hex')
}

export function wrapSlotKey(vmkBuf, kekBuf, nonceBuf = null) {
  if (!vmkBuf || vmkBuf.byteLength !== 32 || !kekBuf || kekBuf.byteLength !== 32) {
    throw new Error('VMK and slot KEK must be 32 bytes')
  }
  const nonce = nonceBuf || randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const box = b4a.alloc(vmkBuf.byteLength + sodium.crypto_secretbox_MACBYTES)
  sodium.crypto_secretbox_easy(box, vmkBuf, nonce, kekBuf)
  return b4a.toString(b4a.concat([nonce, box]), 'hex')
}

export function unwrapSlotKey(wrappedHex, kekBuf) {
  const clean = String(wrappedHex || '')
    .trim()
    .toLowerCase()
  if (!HEX144.test(clean) || !kekBuf || kekBuf.byteLength !== 32) return null
  const raw = b4a.from(clean, 'hex')
  const nonce = raw.subarray(0, sodium.crypto_secretbox_NONCEBYTES)
  const box = raw.subarray(sodium.crypto_secretbox_NONCEBYTES)
  const out = b4a.alloc(box.byteLength - sodium.crypto_secretbox_MACBYTES)
  return sodium.crypto_secretbox_open_easy(out, box, nonce, kekBuf) ? out : null
}

export function encryptVaultPayload(payload, vmkBuf, nonceBuf = null) {
  if (!vmkBuf || vmkBuf.byteLength !== 32) throw new Error('Vault master key must be 32 bytes')
  const msg = b4a.from(JSON.stringify(payload))
  const nonce = nonceBuf || randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const box = b4a.alloc(msg.byteLength + sodium.crypto_secretbox_MACBYTES)
  sodium.crypto_secretbox_easy(box, msg, nonce, vmkBuf)
  sodium.sodium_memzero(msg)
  return {
    nonce: b4a.toString(nonce, 'hex'),
    ct: b4a.toString(box, 'hex')
  }
}

export function decryptVaultPayload(nonceHex, ctHex, vmkBuf) {
  if (!vmkBuf || vmkBuf.byteLength !== 32) return null
  const nHex = String(nonceHex || '')
    .trim()
    .toLowerCase()
  const cHex = String(ctHex || '')
    .trim()
    .toLowerCase()
  if (
    !HEX48.test(nHex) ||
    cHex.length < sodium.crypto_secretbox_MACBYTES * 2 ||
    cHex.length % 2 !== 0
  )
    return null
  if (!/^[0-9a-f]+$/.test(cHex)) return null
  const nonce = b4a.from(nHex, 'hex')
  const box = b4a.from(cHex, 'hex')
  const out = b4a.alloc(box.byteLength - sodium.crypto_secretbox_MACBYTES)
  if (!sodium.crypto_secretbox_open_easy(out, box, nonce, vmkBuf)) return null
  try {
    return JSON.parse(b4a.toString(out))
  } catch {
    return null
  } finally {
    sodium.sodium_memzero(out)
  }
}

function publicSlotView(slot) {
  return {
    id: slot.id,
    kind: slot.kind,
    label: slot.label,
    createdAt: slot.createdAt,
    kdf: slot.kdf,
    ...(slot.salt ? { salt: slot.salt } : {}),
    ...(slot.iterations ? { iterations: slot.iterations } : {}),
    ...(slot.credentialId ? { credentialId: slot.credentialId } : {}),
    ...(slot.rpId ? { rpId: slot.rpId } : {})
  }
}

function buildSlotRecord(vmkBuf, opts) {
  const kind = String(opts?.kind || 'keychain')
    .trim()
    .toLowerCase()
  if (!SLOT_KINDS.has(kind)) throw new Error(`Unsupported vault slot kind: ${kind}`)
  const id = cleanText(opts?.id || randomUUID(), randomUUID()).slice(0, 64)
  const label = cleanText(opts?.label || kind, kind).slice(0, 80)
  const createdAt = Number(opts?.createdAt) || Date.now()
  if (kind === 'passphrase') {
    const pass = String(opts?.passphrase || '')
    if (pass.length < 4) throw new Error('Passphrase must be at least 4 characters')
    const salt =
      opts?.saltHex && HEX64.test(opts.saltHex.toLowerCase())
        ? opts.saltHex.toLowerCase()
        : b4a.toString(randomBytes(32), 'hex')
    const iterations = Math.max(
      10_000,
      Math.floor(Number(opts?.iterations) || DEFAULT_PBKDF2_ITERATIONS)
    )
    const kek = pbkdf2Sha256(pass, salt, iterations, 32)
    try {
      return {
        id,
        kind,
        label,
        createdAt,
        kdf: 'pbkdf2-sha256',
        salt,
        iterations,
        wrappedVmk: wrapSlotKey(vmkBuf, kek)
      }
    } finally {
      sodium.sodium_memzero(kek)
    }
  }
  if (kind === 'passkey') {
    const credentialId = String(opts?.credentialId || '').trim()
    if (!credentialId || credentialId.length > 512)
      throw new Error('Passkey credentialId is required')
    const rpId = cleanText(opts?.rpId || '', '').slice(0, 128)
    const salt =
      opts?.saltHex && HEX64.test(opts.saltHex.toLowerCase())
        ? opts.saltHex.toLowerCase()
        : b4a.toString(randomBytes(32), 'hex')
    const kek = derivePrfKek(salt, opts?.prfOutputHex)
    try {
      return {
        id,
        kind,
        label,
        createdAt,
        kdf: 'webauthn-prf',
        salt,
        credentialId,
        rpId,
        wrappedVmk: wrapSlotKey(vmkBuf, kek)
      }
    } finally {
      sodium.sodium_memzero(kek)
    }
  }
  const rawHex = String(opts?.rawKeyHex || '')
    .trim()
    .toLowerCase()
  if (rawHex && !HEX64.test(rawHex)) throw new Error('Raw slot key must be 64 hex characters')
  const wrappedVmk = rawHex ? wrapSlotKey(vmkBuf, b4a.from(rawHex, 'hex')) : ''
  return { id, kind, label, createdAt, kdf: 'raw', ...(wrappedVmk ? { wrappedVmk } : {}) }
}

// Puts `record` in `slots`, and says which slot is there for it. A slot without a wrapped key only names the holder
// of the vault key: it takes no other slot's place, and a retry does not name it twice.
function placeSlot(slots, record) {
  if (record.wrappedVmk) {
    return { slots: [...slots.filter((s) => s.id !== record.id), record], slot: record }
  }
  const kept = slots.find((s) => s.id === record.id || (s.kind === record.kind && !s.wrappedVmk))
  return kept ? { slots, slot: kept } : { slots: [...slots, record], slot: record }
}

function unwrapFromSlot(slot, creds) {
  if (!slot) return null
  if (slot.kdf === 'pbkdf2-sha256') {
    if (typeof creds?.passphrase !== 'string' || !creds.passphrase) return null
    const kek = pbkdf2Sha256(creds.passphrase, slot.salt, slot.iterations, 32)
    try {
      return unwrapSlotKey(slot.wrappedVmk, kek)
    } finally {
      sodium.sodium_memzero(kek)
    }
  }
  if (slot.kdf === 'webauthn-prf') {
    if (
      !HEX64.test(
        String(creds?.prfOutputHex || '')
          .trim()
          .toLowerCase()
      )
    )
      return null
    const kek = derivePrfKek(slot.salt, creds.prfOutputHex)
    try {
      return unwrapSlotKey(slot.wrappedVmk, kek)
    } finally {
      sodium.sodium_memzero(kek)
    }
  }
  if (slot.kdf === 'raw' && slot.wrappedVmk) {
    const rawHex = String(creds?.rawKeyHex || creds?.vmkHex || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(rawHex)) return null
    const kek = b4a.from(rawHex, 'hex')
    try {
      return unwrapSlotKey(slot.wrappedVmk, kek)
    } finally {
      sodium.sodium_memzero(kek)
    }
  }
  return null
}

// The unlock slot that the options of a vault setup ask for.
export function resolveSetupSlot(opts) {
  if (opts.slot) return opts.slot
  if (opts.passphrase) {
    return {
      kind: 'passphrase',
      label: opts.slotLabel || 'Passphrase',
      passphrase: opts.passphrase,
      saltHex: opts.saltHex,
      iterations: opts.iterations
    }
  }
  if (opts.credentialId) {
    return {
      kind: 'passkey',
      label: opts.slotLabel || 'Passkey',
      credentialId: opts.credentialId,
      rpId: opts.rpId || '',
      saltHex: opts.saltHex,
      prfOutputHex: opts.prfOutputHex
    }
  }
  return {
    kind: opts.slotKind || 'keychain',
    label: opts.slotLabel || 'Device Keychain',
    rawKeyHex: opts.rawKeyHex || ''
  }
}

export function createVaultManager(storage) {
  const vaultFile = join(storage, 'vault.enc')
  let envelope = null
  let vmk = null
  // The unlocked payload's fields this engine does not read (a newer engine's), sealed again with every save.
  let payloadExtras = {}
  const pending = createVaultPendingQueue(storage, () => envelope?.sealPublicKey || '')
  const { pendingFile, pendingCount } = pending

  function loadEnvelope() {
    if (!existsSync(vaultFile)) {
      envelope = null
      return null
    }
    try {
      const parsed = JSON.parse(readFileSync(vaultFile, 'utf8'))
      if (
        parsed &&
        parsed.v === VAULT_VERSION &&
        HEX48.test(String(parsed.nonce || '').toLowerCase()) &&
        typeof parsed.ct === 'string'
      ) {
        envelope = parsed
        return envelope
      }
    } catch {
      envelope = null
      return null
    }
    envelope = null
    return null
  }
  loadEnvelope()

  // The old file can hold the only copy of the seed, so a new one must open before it takes its place.
  function saveEnvelope(next) {
    const check = ({ nonce, ct }) =>
      Boolean(vmk.read((keyBuf) => decryptVaultPayload(nonce, ct, keyBuf)))
    try {
      writeJsonState(vaultFile, next, { mode: 0o600, check })
    } catch (err) {
      if (err.replaced) envelope = next
      throw err
    }
    envelope = next
  }

  function isConfigured() {
    return Boolean(envelope)
  }
  function isLocked() {
    return Boolean(envelope) && !vmk
  }

  function metadata() {
    if (!envelope) return null
    return {
      channelKey: String(envelope.channelKey || ''),
      ownerPublicKey: String(envelope.ownerPublicKey || ''),
      founded: String(envelope.founded || ''),
      sealPublicKey: String(envelope.sealPublicKey || '')
    }
  }

  function status() {
    return {
      configured: isConfigured(),
      locked: isLocked(),
      channelKey: envelope?.channelKey || '',
      ownerPublicKey: envelope?.ownerPublicKey || '',
      sealPublicKey: envelope?.sealPublicKey || '',
      slots: (envelope?.slots || []).map(publicSlotView),
      pendingCount: pendingCount()
    }
  }

  function setVmk(buf) {
    if (vmk) vmk.free()
    vmk = createSecureSecret(buf)
  }

  // Makes the vault. One that is there keeps its key, which other sealed files and unlock slots need: a setup with the
  // same key (a retry) saves the payload and adds a new slot, any other setup throws. Once the new vault.enc is in place
  // setup has succeeded: `flushError` then says that a power cut can still undo it.
  function setup({ payload, metadata: meta = {}, vmkHex = '', slot = null }) {
    if (!envelope && existsSync(vaultFile)) {
      throw new Error('The saved vault.enc cannot be read, so it was not replaced')
    }
    const cleanVmk = String(vmkHex || '')
      .trim()
      .toLowerCase()
    let keyBuf = null
    if (!cleanVmk) keyBuf = randomBytes(32)
    else if (HEX64.test(cleanVmk)) keyBuf = b4a.from(cleanVmk, 'hex')
    if (!keyBuf) throw new Error('Vault master key must be 64 hex characters')
    const before = envelope
    try {
      if (before && !vmk?.read((current) => sodium.sodium_memcmp(current, keyBuf))) {
        throw new Error('This device already has a vault, so nothing was changed')
      }
      const { nonce, ct } = encryptVaultPayload({ ...payload, ...payloadExtras }, keyBuf)
      const record = slot && buildSlotRecord(keyBuf, slot)
      if (!cleanVmk && !record?.wrappedVmk) {
        throw new Error('A vault needs a key or an unlock slot that can open it')
      }
      let slots = before?.slots || []
      if (record) slots = placeSlot(slots, record).slots
      const next = {
        ...before,
        v: VAULT_VERSION,
        alg: 'xsalsa20-poly1305',
        channelKey: String(meta.channelKey || ''),
        ownerPublicKey: String(meta.ownerPublicKey || ''),
        founded: String(meta.founded || ''),
        sealPublicKey: String(meta.sealPublicKey || ''),
        nonce,
        ct,
        slots
      }
      if (!before) setVmk(keyBuf)
      let flushError = null
      try {
        saveEnvelope(next)
      } catch (err) {
        if (!err.replaced) {
          if (!before) lock()
          throw err
        }
        flushError = err
      }
      return { vmkHex: b4a.toString(keyBuf, 'hex'), status: status(), flushError }
    } finally {
      sodium.sodium_memzero(keyBuf)
    }
  }

  function unlock(creds = {}) {
    if (!envelope) throw new Error('Vault is not configured')
    let candidate = null
    const directHex = String(creds?.vmkHex || '')
      .trim()
      .toLowerCase()
    if (HEX64.test(directHex)) {
      const directBuf = b4a.from(directHex, 'hex')
      const payload = decryptVaultPayload(envelope.nonce, envelope.ct, directBuf)
      if (payload) {
        setVmk(directBuf)
        sodium.sodium_memzero(directBuf)
        payloadExtras = unknownFields(payload, VAULT_PAYLOAD_FIELDS)
        return payload
      }
      sodium.sodium_memzero(directBuf)
    }
    const slots = envelope.slots || []
    const targets = creds?.slotId ? slots.filter((s) => s.id === creds.slotId) : slots
    for (const slot of targets) {
      candidate = unwrapFromSlot(slot, creds)
      if (!candidate) continue
      const payload = decryptVaultPayload(envelope.nonce, envelope.ct, candidate)
      if (payload) {
        setVmk(candidate)
        sodium.sodium_memzero(candidate)
        payloadExtras = unknownFields(payload, VAULT_PAYLOAD_FIELDS)
        return payload
      }
      sodium.sodium_memzero(candidate)
    }
    throw new Error('Could not unlock vault with the provided credentials')
  }

  function saveUnlocked(payload, metaPatch = null) {
    if (!envelope || !vmk) throw new Error('Vault is locked')
    const sealed = { ...payload, ...payloadExtras }
    const { nonce, ct } = vmk.read((keyBuf) => encryptVaultPayload(sealed, keyBuf))
    const next = {
      ...envelope,
      ...(metaPatch
        ? {
            channelKey: metaPatch.channelKey ?? envelope.channelKey,
            ownerPublicKey: metaPatch.ownerPublicKey ?? envelope.ownerPublicKey,
            founded: metaPatch.founded ?? envelope.founded,
            sealPublicKey: metaPatch.sealPublicKey ?? envelope.sealPublicKey
          }
        : {}),
      nonce,
      ct
    }
    saveEnvelope(next)
    return status()
  }

  function addSlot(slotOpts) {
    if (!envelope || !vmk) throw new Error('Vault is locked')
    const record = vmk.read((keyBuf) => buildSlotRecord(keyBuf, slotOpts))
    const { slots, slot } = placeSlot(envelope.slots || [], record)
    saveEnvelope({ ...envelope, slots })
    return publicSlotView(slot)
  }

  function removeSlot(slotId, { force = false } = {}) {
    if (!envelope || !vmk) throw new Error('Vault is locked')
    const slots = envelope.slots || []
    const nextSlots = slots.filter((s) => s.id !== slotId)
    if (nextSlots.length === slots.length) throw new Error('Vault slot not found')
    if (nextSlots.length === 0 && !force) throw new Error('Cannot remove the last unlock slot')
    saveEnvelope({ ...envelope, slots: nextSlots })
    return { removed: true, id: slotId, slots: nextSlots.map(publicSlotView) }
  }

  function lock() {
    if (vmk) {
      vmk.free()
      vmk = null
    }
    payloadExtras = {}
    return status()
  }

  return {
    vaultFile,
    pendingFile,
    isConfigured,
    isLocked,
    metadata,
    status,
    setup,
    unlock,
    saveUnlocked,
    addSlot,
    removeSlot,
    lock,
    exportVmkHex: () => (vmk ? vmk.read((keyBuf) => b4a.toString(keyBuf, 'hex')) : null),
    encryptPayload: (payload) =>
      vmk ? vmk.read((keyBuf) => encryptVaultPayload(payload, keyBuf)) : null,
    decryptPayload: (nonceHex, ctHex) =>
      vmk ? vmk.read((keyBuf) => decryptVaultPayload(nonceHex, ctHex, keyBuf)) : null,
    isVmkGuarded: () => Boolean(vmk?.guarded),
    sealPending: pending.sealPending,
    readSealedPending: pending.readSealedPending,
    clearSealedPending: pending.clearSealedPending,
    drainSealedPending: pending.drainSealedPending,
    pendingRevision: pending.revision,
    pendingCount
  }
}

export function readRelayEnvVmk(env = process.env) {
  const direct = String(env.PEARTUBE_VAULT_KEY || '')
    .trim()
    .toLowerCase()
  if (HEX64.test(direct)) return direct
  const file = String(env.PEARTUBE_VAULT_KEY_FILE || '').trim()
  if (!file) return ''
  const raw = readFileSync(file, 'utf8').trim().toLowerCase()
  if (!HEX64.test(raw)) throw new Error('PEARTUBE_VAULT_KEY_FILE must contain 64 hex characters')
  return raw
}
