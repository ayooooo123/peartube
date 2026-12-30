// Pure cryptographic primitives shared across vault, pairing, mnemonic, and account-sync.
// Uses only b4a and node:crypto (SHA-256 and its PBKDF2) so Node and Bare worklets share identical behavior with zero fs imports.
import b4a from 'b4a'
import { createHash, pbkdf2Sync } from 'node:crypto'

export const DEFAULT_PBKDF2_ITERATIONS = 600_000
export const HEX48 = /^[0-9a-f]{48}$/

export function sha256(...parts) {
  const h = createHash('sha256')
  for (const p of parts) h.update(typeof p === 'string' ? b4a.from(p) : p)
  return h.digest()
}

export function hmacSha256(key, data) {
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

// PBKDF2-HMAC-SHA256: node:crypto's own on Node, worklet/crypto's on Bare. Both give the same key as Rust.
export function pbkdf2Sha256(password, salt, iterations = DEFAULT_PBKDF2_ITERATIONS, dkLen = 32) {
  const iters = Math.max(1, Math.floor(Number(iterations) || DEFAULT_PBKDF2_ITERATIONS))
  // The salt first: a bad one throws before a copy of the passphrase exists.
  const saltBuf = typeof salt === 'string' ? b4a.from(salt, 'hex') : salt
  const pwd = typeof password === 'string' ? b4a.from(password) : password
  try {
    return pbkdf2Sync(pwd, saltBuf, iters, dkLen, 'sha256')
  } finally {
    // Only the copy made here. A buffer passed in belongs to the caller.
    if (pwd !== password) pwd.fill(0)
  }
}

export function bufEqual(a, b) {
  if (
    !ArrayBuffer.isView(a) ||
    !ArrayBuffer.isView(b) ||
    a.byteLength === 0 ||
    a.byteLength !== b.byteLength
  ) {
    return false
  }
  const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength)
  const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
  let diff = 0
  for (let i = 0; i < ua.byteLength; i++) diff |= ua[i] ^ ub[i]
  return diff === 0
}
