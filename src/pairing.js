// Keet-style blind-pairing cryptographic primitives and invite encoding (peartube/pair/v1).
// Pure functions with zero fs/network dependencies so JS and Rust stay byte-for-byte identical.
import b4a from 'b4a'
import sodium from 'sodium-native'
import hypercoreCrypto from 'hypercore-crypto'
import { createHash, randomBytes } from 'node:crypto'
import { HEX64, cleanName, parseUri } from './protocol.js'
import { hmacSha256 } from './vault.js'

export const PAIR_DEFAULT_TTL_MS = 5 * 60 * 1000
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const CROCKFORD_MAP = new Map()
for (let i = 0; i < CROCKFORD.length; i++) CROCKFORD_MAP.set(CROCKFORD[i], i)
CROCKFORD_MAP.set('O', 0)
CROCKFORD_MAP.set('I', 1)
CROCKFORD_MAP.set('L', 1)

function sha256 (...parts) {
  const h = createHash('sha256')
  for (const p of parts) h.update(typeof p === 'string' ? b4a.from(p) : p)
  return h.digest()
}

export function bytesToBase64Url (buf) {
  return b4a.toString(buf, 'base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

export function base64UrlToBytes (str) {
  const clean = String(str || '').trim()
  if (!/^[A-Za-z0-9_-]+$/.test(clean)) return null
  const pad = '='.repeat((4 - (clean.length % 4)) % 4)
  return b4a.from(clean.replaceAll('-', '+').replaceAll('_', '/') + pad, 'base64')
}

export function encodeCrockford32 (buf) {
  let bits = 0
  let value = 0
  let out = ''
  for (let i = 0; i < buf.byteLength; i++) {
    value = (value << 8) | buf[i]
    bits += 8
    while (bits >= 5) {
      out += CROCKFORD[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += CROCKFORD[(value << (5 - bits)) & 31]
  return out
}

export function decodeCrockford32 (raw) {
  const clean = String(raw || '').toUpperCase().replace(/^PT-?/, '').replace(/[^0-9A-Z]/g, '')
  if (!clean) return null
  let bits = 0
  let value = 0
  const bytes = []
  for (let i = 0; i < clean.length; i++) {
    const idx = CROCKFORD_MAP.get(clean[i])
    if (idx === undefined) return null
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return b4a.from(bytes)
}

export function formatShortPairCode (payload48) {
  const raw = encodeCrockford32(payload48)
  const groups = []
  for (let i = 0; i < raw.length; i += 4) groups.push(raw.slice(i, i + 4))
  return 'PT-' + groups.join('-')
}

export function createPairInvite ({ sessionId = null, inviteSecret = null, peerKey = '', lanHost = '', lanPort = 0 } = {}) {
  const sid = sessionId || randomBytes(16)
  const sec = inviteSecret || randomBytes(32)
  if (sid.byteLength !== 16 || sec.byteLength !== 32) throw new Error('Pairing sessionId must be 16 bytes and inviteSecret 32 bytes')
  const payload = b4a.concat([sid, sec])
  const token = bytesToBase64Url(payload)
  const pk = String(peerKey || '').trim().toLowerCase()
  const q = []
  if (HEX64.test(pk)) q.push(`pk=${pk}`)
  if (lanHost && lanPort > 0) q.push(`lan=${encodeURIComponent(`${lanHost}:${Number(lanPort)}`)}`)
  const uri = `peartube://pair/${token}${q.length ? `?${q.join('&')}` : ''}`
  const code = formatShortPairCode(payload)
  return {
    sessionId: sid,
    inviteSecret: sec,
    sessionIdHex: b4a.toString(sid, 'hex'),
    uri,
    code
  }
}

export function parsePairInvite (raw) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) throw new Error('Pairing link or invite code required')
  if (/^peartube:/i.test(trimmed)) {
    const parsed = parseUri(trimmed)
    if (parsed.action !== 'pair') throw new Error('Expected a peartube://pair/ invite link')
    const bytes = base64UrlToBytes(parsed.token)
    if (!bytes || bytes.byteLength !== 48) throw new Error('Malformed peartube://pair invite payload')
    return {
      sessionId: bytes.subarray(0, 16),
      inviteSecret: bytes.subarray(16, 48),
      peerKey: parsed.peerKey,
      lanHost: parsed.lanHost,
      lanPort: parsed.lanPort
    }
  }
  const bytes = decodeCrockford32(trimmed)
  if (!bytes || bytes.byteLength !== 48) throw new Error('Invalid PearTube pairing code')
  return {
    sessionId: bytes.subarray(0, 16),
    inviteSecret: bytes.subarray(16, 48),
    peerKey: '',
    lanHost: '',
    lanPort: 0
  }
}

export function derivePairKeys (inviteSecret) {
  if (!inviteSecret || inviteSecret.byteLength !== 32) throw new Error('Invite secret must be 32 bytes')
  return {
    pairTopic: hypercoreCrypto.hash(b4a.concat([b4a.from('peartube:pair-topic:v1:'), inviteSecret])),
    inviteAuthKey: sha256('peartube:pair-auth:v1:', inviteSecret),
    inviteEncKey: sha256('peartube:pair-enc:v1:', inviteSecret)
  }
}

export function computePairRequestMac (inviteAuthKey, { sessionId, candidatePub, inviterPub, nonceC, deviceName }) {
  const name = cleanName(deviceName, 'PearTube Device')
  const msg = b4a.concat([
    b4a.from('peartube:pair-req:v1:'),
    sessionId,
    candidatePub,
    inviterPub,
    nonceC,
    b4a.from(name)
  ])
  return hmacSha256(inviteAuthKey, msg)
}

export function computePairSasCode (inviteAuthKey, { sessionId, candidatePub, inviterPub, nonceC }) {
  const digest = sha256('peartube:pair-sas:v1:', inviteAuthKey, sessionId, candidatePub, inviterPub, nonceC)
  const num = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0
  return String(num % 10_000).padStart(4, '0')
}

export function derivePairSessionKey (inviteEncKey, { sessionId, candidatePub, nonceC }) {
  return sha256('peartube:pair-payload:v1:', inviteEncKey, sessionId, candidatePub, nonceC)
}

export function encryptPairPayload (sessionKey, payload, nonceBuf = null) {
  if (!sessionKey || sessionKey.byteLength !== 32) throw new Error('Pair session key must be 32 bytes')
  const msg = b4a.from(JSON.stringify(payload))
  const nonce = nonceBuf || randomBytes(sodium.crypto_secretbox_NONCEBYTES)
  const ciphertext = b4a.alloc(msg.byteLength + sodium.crypto_secretbox_MACBYTES)
  try {
    sodium.crypto_secretbox_easy(ciphertext, msg, nonce, sessionKey)
    return { nonce, ciphertext }
  } finally {
    sodium.sodium_memzero(msg)
  }
}

export function decryptPairPayload (sessionKey, nonce, ciphertext) {
  if (!sessionKey || sessionKey.byteLength !== 32 || !nonce || nonce.byteLength !== 24) return null
  if (!ciphertext || ciphertext.byteLength < sodium.crypto_secretbox_MACBYTES) return null
  const out = b4a.alloc(ciphertext.byteLength - sodium.crypto_secretbox_MACBYTES)
  try {
    if (!sodium.crypto_secretbox_open_easy(out, ciphertext, nonce, sessionKey)) return null
    return JSON.parse(b4a.toString(out))
  } catch {
    return null
  } finally {
    sodium.sodium_memzero(out)
  }
}
