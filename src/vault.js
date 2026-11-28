// Encrypted at-rest vault (vault.enc, 0600) and write-only sealed-box pending queue.
// Runs identically under Node and Bare worklets (uses only node:crypto SHA-256 + sodium-native).
import b4a from 'b4a'
import sodium from 'sodium-native'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HEX64, HEX144, cleanText } from './protocol.js'
import { sealForPublicKey, unsealWithKeyPair } from './mnemonic.js'

export const VAULT_VERSION = 1
export const DEFAULT_PBKDF2_ITERATIONS = 600_000
export const SLOT_KINDS = new Set(['keychain', 'passkey', 'passphrase', 'keyfile'])
const HEX48 = /^[0-9a-f]{48}$/
const MAX_PENDING_BYTES = 64 * 1024

function sha256 (...parts) {
  const h = createHash('sha256')
  for (const p of parts) h.update(typeof p === 'string' ? b4a.from(p) : p)
  return h.digest()
}

export function hmacSha256 (key, data) {
  const k = typeof key === 'string' ? b4a.from(key) : key
  const d = typeof data === 'string' ? b4a.from(data) : data
  const blockKey = k.byteLength > 64 ? sha256(k) : k
  const ipad = b4a.alloc(64, 0x36)
  const opad = b4a.alloc(64, 0x5c)
  for (let i = 0; i < blockKey.byteLength; i++) {
    ipad[i] ^= blockKey[i]
    opad[i] ^= blockKey[i]
  }
  const inner = sha256(ipad, d)
  return sha256(opad, inner)
}

// Pure SHA-256 PBKDF2-HMAC-SHA256 so Node, Bare worklets, and Rust produce identical keys with zero extra libs.
export function pbkdf2Sha256 (password, salt, iterations = DEFAULT_PBKDF2_ITERATIONS, dkLen = 32) {
  const iters = Math.max(1, Math.floor(Number(iterations) || DEFAULT_PBKDF2_ITERATIONS))
  const pwd = typeof password === 'string' ? b4a.from(password) : password
  const saltBuf = typeof salt === 'string' ? b4a.from(salt, 'hex') : salt
  const blocks = Math.ceil(dkLen / 32)
  const out = b4a.alloc(blocks * 32)
  const blockIdx = b4a.alloc(4)
  for (let b = 1; b <= blocks; b++) {
    blockIdx[0] = (b >>> 24) & 0xff
    blockIdx[1] = (b >>> 16) & 0xff
    blockIdx[2] = (b >>> 8) & 0xff
    blockIdx[3] = b & 0xff
    let u = hmacSha256(pwd, b4a.concat([saltBuf, blockIdx]))
    const t = b4a.from(u)
    for (let i = 1; i < iters; i++) {
      u = hmacSha256(pwd, u)
      for (let j = 0; j < 32; j++) t[j] ^= u[j]
    }
    out.set(t, (b - 1) * 32)
  }
  return out.subarray(0, dkLen)
}

export function derivePrfKek (saltHex, prfOutputHex) {
  const s = String(saltHex || '').trim().toLowerCase()
  const p = String(prfOutputHex || '').trim().toLowerCase()
  if (!HEX64.test(s) || !HEX64.test(p)) throw new Error('Passkey PRF salt and output must be 64 hex characters')
  return sha256('peartube:slot:webauthn-prf:v1:', b4a.from(s, 'hex'), b4a.from(p, 'hex'))
}

export function generateVmkHex () {
  return b4a.toString(randomBytes(32), 'hex')
}

export function wrapSlotKey (vmkBuf, kekBuf, nonceBuf = null) {
  if (!vmkBuf || vmkBuf.byteLength !== 32 || !kekBuf || kekBuf.byteLength !== 32) {
    throw new Error('VMK and slot KEK must be 32 bytes')
  }
  const nonce = nonceBuf || randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const box = b4a.alloc(vmkBuf.byteLength + sodium.crypto_secretbox_MACBYTES)
  sodium.crypto_secretbox_easy(box, vmkBuf, nonce, kekBuf)
  return b4a.toString(b4a.concat([nonce, box]), 'hex')
}

export function unwrapSlotKey (wrappedHex, kekBuf) {
  const clean = String(wrappedHex || '').trim().toLowerCase()
  if (!HEX144.test(clean) || !kekBuf || kekBuf.byteLength !== 32) return null
  const raw = b4a.from(clean, 'hex')
  const nonce = raw.subarray(0, sodium.crypto_secretbox_NONCEBYTES)
  const box = raw.subarray(sodium.crypto_secretbox_NONCEBYTES)
  const out = b4a.alloc(box.byteLength - sodium.crypto_secretbox_MACBYTES)
  return sodium.crypto_secretbox_open_easy(out, box, nonce, kekBuf) ? out : null
}

export function encryptVaultPayload (payload, vmkBuf, nonceBuf = null) {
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

export function decryptVaultPayload (nonceHex, ctHex, vmkBuf) {
  if (!vmkBuf || vmkBuf.byteLength !== 32) return null
  const nHex = String(nonceHex || '').trim().toLowerCase()
  const cHex = String(ctHex || '').trim().toLowerCase()
  if (!HEX48.test(nHex) || cHex.length < sodium.crypto_secretbox_MACBYTES * 2 || cHex.length % 2 !== 0) return null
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

function publicSlotView (slot) {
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

function buildSlotRecord (vmkBuf, opts) {
  const kind = String(opts?.kind || 'keychain').trim().toLowerCase()
  if (!SLOT_KINDS.has(kind)) throw new Error(`Unsupported vault slot kind: ${kind}`)
  const id = cleanText(opts?.id || randomUUID(), randomUUID()).slice(0, 64)
  const label = cleanText(opts?.label || kind, kind).slice(0, 80)
  const createdAt = Number(opts?.createdAt) || Date.now()
  if (kind === 'passphrase') {
    const pass = String(opts?.passphrase || '')
    if (pass.length < 4) throw new Error('Passphrase must be at least 4 characters')
    const salt = opts?.saltHex && HEX64.test(opts.saltHex.toLowerCase()) ? opts.saltHex.toLowerCase() : b4a.toString(randomBytes(32), 'hex')
    const iterations = Math.max(10_000, Math.floor(Number(opts?.iterations) || DEFAULT_PBKDF2_ITERATIONS))
    const kek = pbkdf2Sha256(pass, salt, iterations, 32)
    try {
      return { id, kind, label, createdAt, kdf: 'pbkdf2-sha256', salt, iterations, wrappedVmk: wrapSlotKey(vmkBuf, kek) }
    } finally {
      sodium.sodium_memzero(kek)
    }
  }
  if (kind === 'passkey') {
    const credentialId = String(opts?.credentialId || '').trim()
    if (!credentialId || credentialId.length > 512) throw new Error('Passkey credentialId is required')
    const rpId = cleanText(opts?.rpId || '', '').slice(0, 128)
    const salt = opts?.saltHex && HEX64.test(opts.saltHex.toLowerCase()) ? opts.saltHex.toLowerCase() : b4a.toString(randomBytes(32), 'hex')
    const kek = derivePrfKek(salt, opts?.prfOutputHex)
    try {
      return { id, kind, label, createdAt, kdf: 'webauthn-prf', salt, credentialId, rpId, wrappedVmk: wrapSlotKey(vmkBuf, kek) }
    } finally {
      sodium.sodium_memzero(kek)
    }
  }
  const rawHex = String(opts?.rawKeyHex || '').trim().toLowerCase()
  if (rawHex && !HEX64.test(rawHex)) throw new Error('Raw slot key must be 64 hex characters')
  const wrappedVmk = rawHex ? wrapSlotKey(vmkBuf, b4a.from(rawHex, 'hex')) : ''
  return { id, kind, label, createdAt, kdf: 'raw', ...(wrappedVmk ? { wrappedVmk } : {}) }
}

function unwrapFromSlot (slot, creds) {
  if (!slot) return null
  if (slot.kdf === 'pbkdf2-sha256') {
    if (typeof creds?.passphrase !== 'string' || !creds.passphrase) return null
    const kek = pbkdf2Sha256(creds.passphrase, slot.salt, slot.iterations, 32)
    try { return unwrapSlotKey(slot.wrappedVmk, kek) } finally { sodium.sodium_memzero(kek) }
  }
  if (slot.kdf === 'webauthn-prf') {
    if (!HEX64.test(String(creds?.prfOutputHex || '').trim().toLowerCase())) return null
    const kek = derivePrfKek(slot.salt, creds.prfOutputHex)
    try { return unwrapSlotKey(slot.wrappedVmk, kek) } finally { sodium.sodium_memzero(kek) }
  }
  if (slot.kdf === 'raw' && slot.wrappedVmk) {
    const rawHex = String(creds?.rawKeyHex || creds?.vmkHex || '').trim().toLowerCase()
    if (!HEX64.test(rawHex)) return null
    const kek = b4a.from(rawHex, 'hex')
    try { return unwrapSlotKey(slot.wrappedVmk, kek) } finally { sodium.sodium_memzero(kek) }
  }
  return null
}

function writeAtomic0600 (filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, filePath)
}

export function createVaultManager (storage) {
  const vaultFile = join(storage, 'vault.enc')
  const pendingFile = join(storage, 'sealed-pending.ndjson')
  let envelope = null
  let vmk = null

  function loadEnvelope () {
    if (!existsSync(vaultFile)) { envelope = null; return null }
    try {
      const parsed = JSON.parse(readFileSync(vaultFile, 'utf8'))
      if (parsed && parsed.v === VAULT_VERSION && HEX48.test(String(parsed.nonce || '').toLowerCase()) && typeof parsed.ct === 'string') {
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

  function saveEnvelope (next) {
    writeAtomic0600(vaultFile, JSON.stringify(next, null, 2) + '\n')
    envelope = next
  }

  function pendingCount () {
    if (!existsSync(pendingFile)) return 0
    try {
      const raw = readFileSync(pendingFile, 'utf8')
      return raw.split('\n').filter(line => line.trim().length > 0).length
    } catch {
      return 0
    }
  }

  function isConfigured () { return Boolean(envelope) }
  function isLocked () { return Boolean(envelope) && !vmk }

  function metadata () {
    if (!envelope) return null
    return {
      channelKey: String(envelope.channelKey || ''),
      ownerPublicKey: String(envelope.ownerPublicKey || ''),
      founded: String(envelope.founded || ''),
      sealPublicKey: String(envelope.sealPublicKey || '')
    }
  }

  function status () {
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

  function setVmk (buf) {
    if (vmk) sodium.sodium_memzero(vmk)
    vmk = b4a.from(buf)
  }

  function setup ({ payload, metadata: meta = {}, vmkHex = '', slot = null }) {
    const cleanVmk = String(vmkHex || '').trim().toLowerCase()
    let keyBuf = null
    if (!cleanVmk) keyBuf = randomBytes(32)
    else if (HEX64.test(cleanVmk)) keyBuf = b4a.from(cleanVmk, 'hex')
    if (!keyBuf) throw new Error('Vault master key must be 64 hex characters')
    try {
      const { nonce, ct } = encryptVaultPayload(payload, keyBuf)
      const slots = slot ? [buildSlotRecord(keyBuf, slot)] : []
      const next = {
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
      saveEnvelope(next)
      setVmk(keyBuf)
      return { vmkHex: b4a.toString(keyBuf, 'hex'), status: status() }
    } finally {
      sodium.sodium_memzero(keyBuf)
    }
  }

  function unlock (creds = {}) {
    if (!envelope) throw new Error('Vault is not configured')
    let candidate = null
    const directHex = String(creds?.vmkHex || '').trim().toLowerCase()
    if (HEX64.test(directHex)) {
      const directBuf = b4a.from(directHex, 'hex')
      const payload = decryptVaultPayload(envelope.nonce, envelope.ct, directBuf)
      if (payload) {
        setVmk(directBuf)
        sodium.sodium_memzero(directBuf)
        return payload
      }
      sodium.sodium_memzero(directBuf)
    }
    const slots = envelope.slots || []
    const targets = creds?.slotId ? slots.filter(s => s.id === creds.slotId) : slots
    for (const slot of targets) {
      candidate = unwrapFromSlot(slot, creds)
      if (!candidate) continue
      const payload = decryptVaultPayload(envelope.nonce, envelope.ct, candidate)
      if (payload) {
        setVmk(candidate)
        sodium.sodium_memzero(candidate)
        return payload
      }
      sodium.sodium_memzero(candidate)
    }
    throw new Error('Could not unlock vault with the provided credentials')
  }

  function saveUnlocked (payload, metaPatch = null) {
    if (!envelope || !vmk) throw new Error('Vault is locked')
    const { nonce, ct } = encryptVaultPayload(payload, vmk)
    const next = {
      ...envelope,
      ...(metaPatch ? {
        channelKey: metaPatch.channelKey ?? envelope.channelKey,
        ownerPublicKey: metaPatch.ownerPublicKey ?? envelope.ownerPublicKey,
        founded: metaPatch.founded ?? envelope.founded,
        sealPublicKey: metaPatch.sealPublicKey ?? envelope.sealPublicKey
      } : {}),
      nonce,
      ct
    }
    saveEnvelope(next)
    return status()
  }

  function addSlot (slotOpts) {
    if (!envelope || !vmk) throw new Error('Vault is locked')
    const record = buildSlotRecord(vmk, slotOpts)
    const slots = [...(envelope.slots || []).filter(s => s.id !== record.id), record]
    saveEnvelope({ ...envelope, slots })
    return publicSlotView(record)
  }

  function removeSlot (slotId, { force = false } = {}) {
    if (!envelope || !vmk) throw new Error('Vault is locked')
    const slots = envelope.slots || []
    const nextSlots = slots.filter(s => s.id !== slotId)
    if (nextSlots.length === slots.length) throw new Error('Vault slot not found')
    if (nextSlots.length === 0 && !force) throw new Error('Cannot remove the last unlock slot')
    saveEnvelope({ ...envelope, slots: nextSlots })
    return { removed: true, id: slotId, slots: nextSlots.map(publicSlotView) }
  }

  function lock () {
    if (vmk) {
      sodium.sodium_memzero(vmk)
      vmk = null
    }
    return status()
  }

  // Write-only sealed-box queue: works while locked with ZERO secret key in RAM.
  function sealPending (record, fallbackSealPubKey = '') {
    const pubKey = envelope?.sealPublicKey || fallbackSealPubKey
    if (!HEX64.test(String(pubKey || '').toLowerCase())) throw new Error('No seal public key available')
    const raw = JSON.stringify({ ts: Date.now(), record })
    if (b4a.byteLength(raw) > MAX_PENDING_BYTES) throw new Error('Pending sealed record exceeds 64 KiB limit')
    const sealed = sealForPublicKey(raw, pubKey)
    mkdirSync(dirname(pendingFile), { recursive: true })
    appendFileSync(pendingFile, sealed + '\n', { mode: 0o600 })
    return { queued: true, pendingCount: pendingCount() }
  }

  function drainSealedPending (sealKeyPair) {
    if (!existsSync(pendingFile)) return []
    const raw = readFileSync(pendingFile, 'utf8')
    const out = []
    for (const line of raw.split('\n')) {
      const hex = line.trim()
      if (!hex) continue
      const buf = unsealWithKeyPair(hex, sealKeyPair)
      if (!buf) continue
      try {
        out.push(JSON.parse(b4a.toString(buf)))
      } catch (err) {
        if (err) continue
      } finally {
        sodium.sodium_memzero(buf)
      }
    }
    if (existsSync(pendingFile)) {
      // ast-grep-ignore: js-no-empty-catch -- pending file may already have been removed concurrently
      try { unlinkSync(pendingFile) } catch {}
    }
    return out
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
    sealPending,
    drainSealedPending,
    pendingCount
  }
}

export function readRelayEnvVmk (env = process.env) {
  const direct = String(env.PEARTUBE_VAULT_KEY || '').trim().toLowerCase()
  if (HEX64.test(direct)) return direct
  const file = String(env.PEARTUBE_VAULT_KEY_FILE || '').trim()
  if (!file) return ''
  const raw = readFileSync(file, 'utf8').trim().toLowerCase()
  if (!HEX64.test(raw)) throw new Error('PEARTUBE_VAULT_KEY_FILE must contain 64 hex characters')
  return raw
}
