// The worklet's `crypto`: only the parts of it that the core (src/index.js) and
// LAN discovery (src/lan.js) use, with sha256 as the only hash. It runs on
// sodium-native, which the worklet loads anyway, so the app does not ship
// bare-crypto's 0.8 MB native library. package.json's `imports` and
// worklet/imports.json map `node:crypto` and `crypto` here for Bare.
const b4a = require('b4a')
const sodium = require('sodium-native')

exports.createHash = function createHash(algorithm) {
  if (algorithm !== 'sha256') throw new Error(`The worklet has no ${algorithm} hash, only sha256`)
  const state = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  sodium.crypto_hash_sha256_init(state)
  return {
    update(data, encoding) {
      sodium.crypto_hash_sha256_update(
        state,
        typeof data === 'string' ? b4a.from(data, encoding) : data
      )
      return this
    },
    digest(encoding) {
      const hash = b4a.alloc(sodium.crypto_hash_sha256_BYTES)
      sodium.crypto_hash_sha256_final(state, hash)
      return encoding ? b4a.toString(hash, encoding) : hash
    }
  }
}

// Each round is one HMAC, and every HMAC starts with the same two padded key blocks. Their hash
// states are made once and copied, so a round hashes only the 32 bytes that change.
exports.pbkdf2Sync = function pbkdf2Sync(password, salt, iterations, keylen, digest) {
  if (digest !== 'sha256') throw new Error(`The worklet has no ${digest} PBKDF2, only sha256`)
  const pad = b4a.alloc(64)
  const inner = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  const outer = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  const state = b4a.alloc(sodium.crypto_hash_sha256_STATEBYTES)
  // The same 32 bytes as words for the XOR and as bytes for sodium.
  const u = new Uint32Array(8)
  const t = new Uint32Array(8)
  const uBytes = b4a.from(u.buffer)
  const tBytes = b4a.from(t.buffer)
  const first = b4a.concat([salt, b4a.alloc(4)])
  const out = b4a.alloc(keylen)

  function hmac(data) {
    state.set(inner)
    sodium.crypto_hash_sha256_update(state, data)
    sodium.crypto_hash_sha256_final(state, uBytes)
    state.set(outer)
    sodium.crypto_hash_sha256_update(state, uBytes)
    sodium.crypto_hash_sha256_final(state, uBytes)
  }

  try {
    if (password.byteLength > 64) sodium.crypto_hash_sha256(pad.subarray(0, 32), password)
    else pad.set(password)
    for (let i = 0; i < 64; i++) pad[i] ^= 0x36
    sodium.crypto_hash_sha256_init(inner)
    sodium.crypto_hash_sha256_update(inner, pad)
    for (let i = 0; i < 64; i++) pad[i] ^= 0x36 ^ 0x5c
    sodium.crypto_hash_sha256_init(outer)
    sodium.crypto_hash_sha256_update(outer, pad)

    for (let block = 1, offset = 0; offset < keylen; block++, offset += 32) {
      for (let i = 1, n = block; i <= 4; i++, n >>>= 8) first[first.byteLength - i] = n & 0xff
      hmac(first)
      t.set(u)
      for (let round = 1; round < iterations; round++) {
        hmac(uBytes)
        for (let i = 0; i < 8; i++) t[i] ^= u[i]
      }
      out.set(tBytes.subarray(0, keylen - offset), offset)
    }
    return out
  } catch (err) {
    out.fill(0)
    throw err
  } finally {
    for (const secret of [pad, inner, outer, state, uBytes, tBytes]) sodium.sodium_memzero(secret)
  }
}

exports.randomUUID = function randomUUID() {
  const buf = b4a.alloc(16)
  sodium.randombytes_buf(buf)
  buf[6] = (buf[6] & 0x0f) | 0x40
  buf[8] = (buf[8] & 0x3f) | 0x80
  const h = b4a.toString(buf, 'hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

// Fresh entropy wet from sodium's belly so cast tokens and receiver seeds never pull bare-crypto.
exports.randomBytes = function randomBytes(size) {
  const buf = b4a.alloc(size)
  sodium.randombytes_buf(buf)
  return buf
}
