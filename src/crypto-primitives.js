// Pure cryptographic primitives shared across vault, pairing, mnemonic, and account-sync.
// Uses only b4a and node:crypto (SHA-256) so Node and Bare worklets share identical behavior with zero fs imports.
import b4a from 'b4a'
import { createHash } from 'node:crypto'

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

// Pure SHA-256 PBKDF2-HMAC-SHA256 so Node, Bare worklets, and Rust produce identical keys with zero extra libs.
export function pbkdf2Sha256(password, salt, iterations = DEFAULT_PBKDF2_ITERATIONS, dkLen = 32) {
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
