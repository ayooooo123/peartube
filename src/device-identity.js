// Delegated Identity v2: RFC-exact SLIP-0010 (Ed25519 hardened derivation), SLIP-0021 (symmetric key
// hierarchy), delegated device proof chains (v1), proof shortening, and domain-separated attestation.
// Uses sodium-native SHA-512 & Ed25519/Curve25519 so Node, Bare worklets, and Rust stay byte-for-byte identical.
import Hypercore from 'hypercore'
import b4a from 'b4a'
import sodium from 'sodium-native'
import { normalizeMnemonic, validateMnemonic } from './mnemonic.js'
import { HEX64, HEX128, str } from './protocol.js'

export const ROOT_IDENTITY_PATH = [48, 5338, 0, 0, 0]
export const PROFILE_DISCOVERY_PATH = [48, 5338, 0, 0, 1]
export const ACCOUNT_GENESIS_PATH = [48, 5338, 0, 0, 2]

export const ACCOUNT_ENC_V2_PATH = ['peartube', 'account-enc-v2']
export const ACCOUNT_WAKEUP_V2_PATH = ['peartube', 'account-wakeup-v2']
export const EPOCH_ROOT_V2_PATH = ['peartube', 'epoch-root-v2']

export const MAX_DEVICE_PROOF_LINKS = 16
const SHA512_BLOCK_BYTES = 128

export function sha512(...parts) {
  const state = b4a.alloc(sodium.crypto_hash_sha512_STATEBYTES)
  sodium.crypto_hash_sha512_init(state)
  for (const p of parts) {
    sodium.crypto_hash_sha512_update(state, typeof p === 'string' ? b4a.from(p) : p)
  }
  const out = b4a.alloc(sodium.crypto_hash_sha512_BYTES)
  sodium.crypto_hash_sha512_final(state, out)
  sodium.sodium_memzero(state)
  return out
}

export function hmacSha512(key, data) {
  const k = typeof key === 'string' ? b4a.from(key) : key
  const d = typeof data === 'string' ? b4a.from(data) : data
  const blockKey = k.byteLength > SHA512_BLOCK_BYTES ? sha512(k) : k
  const ipad = b4a.alloc(SHA512_BLOCK_BYTES, 0x36)
  const opad = b4a.alloc(SHA512_BLOCK_BYTES, 0x5c)
  for (let i = 0; i < blockKey.byteLength; i++) {
    ipad[i] ^= blockKey[i]
    opad[i] ^= blockKey[i]
  }
  const inner = sha512(ipad, d)
  const out = sha512(opad, inner)
  sodium.sodium_memzero(ipad)
  sodium.sodium_memzero(opad)
  sodium.sodium_memzero(inner)
  if (blockKey !== k) sodium.sodium_memzero(blockKey)
  return out
}

export function pbkdf2Sha512(password, salt, iterations = 2048, dkLen = 64) {
  const iters = Math.max(1, Math.floor(Number(iterations) || 2048))
  const pwd = typeof password === 'string' ? b4a.from(password) : password
  const saltBuf = typeof salt === 'string' ? b4a.from(salt) : salt
  const blocks = Math.ceil(dkLen / 64)
  const out = b4a.alloc(blocks * 64)
  const blockIdx = b4a.alloc(4)
  for (let b = 1; b <= blocks; b++) {
    blockIdx[0] = (b >>> 24) & 0xff
    blockIdx[1] = (b >>> 16) & 0xff
    blockIdx[2] = (b >>> 8) & 0xff
    blockIdx[3] = b & 0xff
    let u = hmacSha512(pwd, b4a.concat([saltBuf, blockIdx]))
    const t = b4a.from(u)
    for (let i = 1; i < iters; i++) {
      const next = hmacSha512(pwd, u)
      sodium.sodium_memzero(u)
      u = next
      for (let j = 0; j < 64; j++) t[j] ^= u[j]
    }
    sodium.sodium_memzero(u)
    out.set(t, (b - 1) * 64)
    sodium.sodium_memzero(t)
  }
  return out.subarray(0, dkLen)
}

export function mnemonicToSlipSeed(phrase, passphrase = '') {
  const mnemonic = normalizeMnemonic(phrase)
  if (!validateMnemonic(mnemonic)) throw new Error('Invalid 12- or 24-word recovery phrase')
  return pbkdf2Sha512(mnemonic, `mnemonic${String(passphrase || '')}`, 2048, 64)
}

export function masterSeedToSlipSeed(seed32) {
  let seedBuf = null
  if (typeof seed32 === 'string') {
    const clean = seed32.trim().toLowerCase()
    if (!HEX64.test(clean)) throw new Error('Master seed must be 64 hex characters')
    seedBuf = b4a.from(clean, 'hex')
  } else if (seed32 && seed32.byteLength === 32) {
    seedBuf = b4a.from(seed32)
  } else {
    throw new Error('Master seed must be 32 bytes')
  }
  try {
    return hmacSha512('peartube:slip10:v2', seedBuf)
  } finally {
    sodium.sodium_memzero(seedBuf)
  }
}

export function deriveSlip10Ed25519(seed64, pathIndices = []) {
  if (!seed64 || seed64.byteLength < 16 || seed64.byteLength > 64) {
    throw new Error('SLIP-0010 seed must be 16 to 64 bytes')
  }
  let digest = hmacSha512('ed25519 seed', seed64)
  let key = b4a.from(digest.subarray(0, 32))
  let chain = b4a.from(digest.subarray(32, 64))
  sodium.sodium_memzero(digest)

  for (const rawIdx of pathIndices) {
    const idx = Number(rawIdx)
    if (!Number.isSafeInteger(idx) || idx < 0 || idx > 0xffffffff) {
      sodium.sodium_memzero(key)
      sodium.sodium_memzero(chain)
      throw new Error(`Invalid SLIP-0010 path index: ${rawIdx}`)
    }
    const hardened = (idx | 0x80000000) >>> 0
    const data = b4a.alloc(37)
    data[0] = 0x00
    data.set(key, 1)
    data[33] = (hardened >>> 24) & 0xff
    data[34] = (hardened >>> 16) & 0xff
    data[35] = (hardened >>> 8) & 0xff
    data[36] = hardened & 0xff
    digest = hmacSha512(chain, data)
    sodium.sodium_memzero(data)
    sodium.sodium_memzero(key)
    sodium.sodium_memzero(chain)
    key = b4a.from(digest.subarray(0, 32))
    chain = b4a.from(digest.subarray(32, 64))
    sodium.sodium_memzero(digest)
  }

  const publicKey = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const secretKey = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  sodium.crypto_sign_seed_keypair(publicKey, secretKey, key)
  sodium.sodium_memzero(key)
  return { publicKey, secretKey, chainCode: chain }
}

export function deriveSlip21Key(seed64, labels = []) {
  if (!seed64 || seed64.byteLength < 16 || seed64.byteLength > 64) {
    throw new Error('SLIP-0021 seed must be 16 to 64 bytes')
  }
  let digest = hmacSha512('Symmetric key seed', seed64)
  let chain = b4a.from(digest.subarray(0, 32))
  let key = b4a.from(digest.subarray(32, 64))
  sodium.sodium_memzero(digest)

  for (const label of labels) {
    const labelBuf = typeof label === 'string' ? b4a.from(label) : label
    if (!labelBuf || labelBuf.byteLength === 0) {
      sodium.sodium_memzero(chain)
      sodium.sodium_memzero(key)
      throw new Error('SLIP-0021 label must be non-empty')
    }
    const data = b4a.alloc(1 + labelBuf.byteLength)
    data[0] = 0x00
    data.set(labelBuf, 1)
    digest = hmacSha512(chain, data)
    sodium.sodium_memzero(data)
    sodium.sodium_memzero(chain)
    sodium.sodium_memzero(key)
    chain = b4a.from(digest.subarray(0, 32))
    key = b4a.from(digest.subarray(32, 64))
    sodium.sodium_memzero(digest)
  }

  sodium.sodium_memzero(chain)
  return key
}

export function ed25519ToCurve25519KeyPair(edKeyPair) {
  if (!edKeyPair?.publicKey || !edKeyPair?.secretKey) {
    throw new Error('Ed25519 keyPair required')
  }
  const sealPub = b4a.alloc(sodium.crypto_box_PUBLICKEYBYTES)
  const sealSec = b4a.alloc(sodium.crypto_box_SECRETKEYBYTES)
  sodium.crypto_sign_ed25519_pk_to_curve25519(sealPub, edKeyPair.publicKey)
  sodium.crypto_sign_ed25519_sk_to_curve25519(sealSec, edKeyPair.secretKey)
  return { publicKey: sealPub, secretKey: sealSec }
}

export function deviceKeyPairFromSecret(secretKeyInput) {
  const sk =
    typeof secretKeyInput === 'string'
      ? b4a.from(secretKeyInput.trim().toLowerCase(), 'hex')
      : b4a.from(secretKeyInput)
  if (sk.byteLength !== sodium.crypto_sign_SECRETKEYBYTES) {
    throw new Error('Ed25519 secret key must be 64 bytes')
  }
  const pk = b4a.from(sk.subarray(32, 64))
  const sealKeyPair = ed25519ToCurve25519KeyPair({ publicKey: pk, secretKey: sk })
  return {
    publicKey: pk,
    secretKey: sk,
    publicKeyHex: b4a.toString(pk, 'hex'),
    sealKeyPair,
    sealPublicKey: b4a.toString(sealKeyPair.publicKey, 'hex'),
    zeroize() {
      sodium.sodium_memzero(sk)
      sodium.sodium_memzero(sealKeyPair.secretKey)
    }
  }
}

export function generateDeviceKeyPair(seed32 = null) {
  const pk = b4a.alloc(sodium.crypto_sign_PUBLICKEYBYTES)
  const sk = b4a.alloc(sodium.crypto_sign_SECRETKEYBYTES)
  if (seed32) {
    if (seed32.byteLength !== 32) throw new Error('Device key seed must be 32 bytes')
    sodium.crypto_sign_seed_keypair(pk, sk, seed32)
  } else {
    sodium.crypto_sign_keypair(pk, sk)
  }
  const sealKeyPair = ed25519ToCurve25519KeyPair({ publicKey: pk, secretKey: sk })
  return {
    publicKey: pk,
    secretKey: sk,
    publicKeyHex: b4a.toString(pk, 'hex'),
    sealKeyPair,
    sealPublicKey: b4a.toString(sealKeyPair.publicKey, 'hex'),
    zeroize() {
      sodium.sodium_memzero(sk)
      sodium.sodium_memzero(sealKeyPair.secretKey)
    }
  }
}

function proofLinkMessage(kind, rootPublicKey, issuer, subject, issuedAt) {
  return b4a.from(`peartube:proof:v1:${kind}:${rootPublicKey}:${issuer}:${subject}:${issuedAt}`)
}

function signProofLink(issuerSecretKey, kind, rootPublicKey, issuer, subject) {
  return (issuedAt) => {
    const sig = b4a.alloc(sodium.crypto_sign_BYTES)
    sodium.crypto_sign_detached(
      sig,
      proofLinkMessage(kind, rootPublicKey, issuer, subject, issuedAt),
      issuerSecretKey
    )
    return {
      kind,
      issuer,
      subject,
      issuedAt,
      sig: b4a.toString(sig, 'hex')
    }
  }
}

export function createBootstrapProof(rootKeyPair, devicePublicKeyHex, issuedAt = Date.now()) {
  if (
    !rootKeyPair?.publicKey ||
    rootKeyPair.publicKey.byteLength !== 32 ||
    !rootKeyPair?.secretKey ||
    rootKeyPair.secretKey.byteLength !== 64
  ) {
    throw new Error('Root Ed25519 keyPair required')
  }
  const devicePublicKey = String(devicePublicKeyHex || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(devicePublicKey)) throw new Error('Device public key must be 64 hex characters')
  const ts = Math.floor(Number(issuedAt))
  if (!Number.isSafeInteger(ts) || ts < 0) throw new Error('Invalid issuedAt timestamp')
  const rootPublicKey = b4a.toString(rootKeyPair.publicKey, 'hex')
  const link = signProofLink(
    rootKeyPair.secretKey,
    'bootstrap',
    rootPublicKey,
    rootPublicKey,
    devicePublicKey
  )(ts)
  return {
    v: 1,
    rootPublicKey,
    devicePublicKey,
    links: [link]
  }
}

export function attestDevice(
  parentProof,
  parentSecretKey,
  childPublicKeyHex,
  issuedAt = Date.now()
) {
  if (!verifyDeviceProof(parentProof)) throw new Error('Parent device proof is invalid')
  if (parentProof.links.length >= MAX_DEVICE_PROOF_LINKS) {
    throw new Error('Device proof chain length limit reached')
  }
  if (!parentSecretKey || parentSecretKey.byteLength !== 64) {
    throw new Error('Parent Ed25519 secret key must be 64 bytes')
  }
  const issuerFromSk = b4a.toString(parentSecretKey.subarray(32, 64), 'hex')
  if (issuerFromSk !== parentProof.devicePublicKey) {
    throw new Error('Parent secret key does not match parent proof devicePublicKey')
  }
  const childPublicKey = String(childPublicKeyHex || '')
    .trim()
    .toLowerCase()
  if (!HEX64.test(childPublicKey)) throw new Error('Child public key must be 64 hex characters')
  if (childPublicKey === parentProof.rootPublicKey) {
    throw new Error('Cannot delegate to root identity key')
  }
  for (const l of parentProof.links) {
    if (l.subject === childPublicKey) throw new Error('Duplicate subject in device proof chain')
  }
  const ts = Math.floor(Number(issuedAt))
  if (!Number.isSafeInteger(ts) || ts < 0) throw new Error('Invalid issuedAt timestamp')
  const link = signProofLink(
    parentSecretKey,
    'delegate',
    parentProof.rootPublicKey,
    parentProof.devicePublicKey,
    childPublicKey
  )(ts)
  return {
    v: 1,
    rootPublicKey: parentProof.rootPublicKey,
    devicePublicKey: childPublicKey,
    links: [...parentProof.links.map((l) => ({ ...l })), link]
  }
}

function buildRevokedSet(revokedDevices) {
  if (!revokedDevices) return null
  if (revokedDevices instanceof Set) return revokedDevices
  if (Array.isArray(revokedDevices)) {
    return new Set(
      revokedDevices.map((k) =>
        String(k || '')
          .trim()
          .toLowerCase()
      )
    )
  }
  return null
}

function verifyLink(link, index, proof, revokedSet, seenSubjects) {
  if (link === null || typeof link !== 'object') return false
  const expectedKind = index === 0 ? 'bootstrap' : 'delegate'
  if (link.kind !== expectedKind) return false
  if (!str(link.issuer, HEX64) || !str(link.subject, HEX64) || !str(link.sig, HEX128)) return false
  if (!Number.isSafeInteger(link.issuedAt) || link.issuedAt < 0) return false
  if (index === 0) {
    if (link.issuer !== proof.rootPublicKey) return false
  } else {
    if (link.issuer !== proof.links[index - 1].subject) return false
    if (link.subject === proof.rootPublicKey) return false
  }
  if (seenSubjects.has(link.subject)) return false
  seenSubjects.add(link.subject)
  if (revokedSet && (revokedSet.has(link.issuer) || revokedSet.has(link.subject))) return false
  try {
    return sodium.crypto_sign_verify_detached(
      b4a.from(link.sig, 'hex'),
      proofLinkMessage(link.kind, proof.rootPublicKey, link.issuer, link.subject, link.issuedAt),
      b4a.from(link.issuer, 'hex')
    )
  } catch {
    return false
  }
}

export function verifyDeviceProof(proof, { expectedRoot = '', revokedDevices = null } = {}) {
  if (proof === null || typeof proof !== 'object') return false
  if (proof.v !== 1) return false
  if (!str(proof.rootPublicKey, HEX64) || !str(proof.devicePublicKey, HEX64)) return false
  if (expectedRoot) {
    const cleanRoot = String(expectedRoot).trim().toLowerCase()
    if (!HEX64.test(cleanRoot) || proof.rootPublicKey !== cleanRoot) return false
  }
  if (
    !Array.isArray(proof.links) ||
    proof.links.length < 1 ||
    proof.links.length > MAX_DEVICE_PROOF_LINKS
  ) {
    return false
  }
  const revokedSet = buildRevokedSet(revokedDevices)
  const seenSubjects = new Set()
  for (let i = 0; i < proof.links.length; i++) {
    if (!verifyLink(proof.links[i], i, proof, revokedSet, seenSubjects)) return false
  }
  return proof.links[proof.links.length - 1].subject === proof.devicePublicKey
}

export function shortenDeviceProof(myProof, mySecretKey, otherProof, issuedAt = Date.now()) {
  if (!verifyDeviceProof(myProof) || !verifyDeviceProof(otherProof)) return null
  if (myProof.rootPublicKey !== otherProof.rootPublicKey) return null
  if (myProof.links.length + 1 >= otherProof.links.length) return null
  for (const l of myProof.links) {
    if (l.subject === otherProof.devicePublicKey) return null
  }
  try {
    return attestDevice(myProof, mySecretKey, otherProof.devicePublicKey, issuedAt)
  } catch {
    return null
  }
}

function attestMessage(domain, payloadBuf) {
  const payload = typeof payloadBuf === 'string' ? b4a.from(payloadBuf) : payloadBuf
  return b4a.concat([b4a.from(`peartube:attest:v1:${domain}:`), payload])
}

export function attestData(deviceSecretKey, domain, payloadBuf) {
  if (!deviceSecretKey || deviceSecretKey.byteLength !== 64) {
    throw new Error('Device Ed25519 secret key must be 64 bytes')
  }
  if (typeof domain !== 'string' || domain.length === 0) {
    throw new Error('Attestation domain must be a non-empty string')
  }
  const sig = b4a.alloc(sodium.crypto_sign_BYTES)
  sodium.crypto_sign_detached(sig, attestMessage(domain, payloadBuf), deviceSecretKey)
  return b4a.toString(sig, 'hex')
}

export function verifyAttestedData(proof, domain, payloadBuf, sigHex, opts = {}) {
  if (typeof domain !== 'string' || domain.length === 0 || !str(sigHex, HEX128)) return false
  if (!verifyDeviceProof(proof, opts)) return false
  try {
    return sodium.crypto_sign_verify_detached(
      b4a.from(sigHex, 'hex'),
      attestMessage(domain, payloadBuf),
      b4a.from(proof.devicePublicKey, 'hex')
    )
  } catch {
    return false
  }
}

function resolveSlipSeed(seedOrMnemonic) {
  if (typeof seedOrMnemonic === 'string') {
    const trimmed = seedOrMnemonic.trim()
    const lower = trimmed.toLowerCase()
    if (HEX64.test(lower)) return masterSeedToSlipSeed(lower)
    if (HEX128.test(lower)) return b4a.from(lower, 'hex')
    return mnemonicToSlipSeed(trimmed)
  }
  if (seedOrMnemonic && seedOrMnemonic.byteLength === 32) {
    return masterSeedToSlipSeed(seedOrMnemonic)
  }
  if (seedOrMnemonic && seedOrMnemonic.byteLength === 64) {
    return b4a.from(seedOrMnemonic)
  }
  throw new Error('Expected a BIP-39 mnemonic, 32-byte master seed, or 64-byte SLIP seed')
}

export function deriveIdentityV2(seedOrMnemonic) {
  const slipSeed = resolveSlipSeed(seedOrMnemonic)
  const rootKeyPair = deriveSlip10Ed25519(slipSeed, ROOT_IDENTITY_PATH)
  const profileDiscoveryKeyPair = deriveSlip10Ed25519(slipSeed, PROFILE_DISCOVERY_PATH)
  const accountV2KeyPair = deriveSlip10Ed25519(slipSeed, ACCOUNT_GENESIS_PATH)
  const accountV2Key = b4a.toString(
    Hypercore.key({ version: 1, signers: [{ publicKey: accountV2KeyPair.publicKey }] }),
    'hex'
  )
  const accountEncryptionKey = deriveSlip21Key(slipSeed, ACCOUNT_ENC_V2_PATH)
  const accountWakeupCapability = deriveSlip21Key(slipSeed, ACCOUNT_WAKEUP_V2_PATH)
  const epochRootKey = deriveSlip21Key(slipSeed, EPOCH_ROOT_V2_PATH)

  return {
    rootKeyPair,
    rootPublicKey: b4a.toString(rootKeyPair.publicKey, 'hex'),
    profileDiscoveryKeyPair,
    profileDiscoveryPublicKey: b4a.toString(profileDiscoveryKeyPair.publicKey, 'hex'),
    accountV2KeyPair,
    accountV2Key,
    accountEncryptionKey,
    accountWakeupCapability,
    epochRootKey,
    createBootstrapProof(devicePublicKeyHex, issuedAt = Date.now()) {
      return createBootstrapProof(rootKeyPair, devicePublicKeyHex, issuedAt)
    },
    zeroize() {
      for (const buf of [
        slipSeed,
        rootKeyPair.secretKey,
        rootKeyPair.chainCode,
        profileDiscoveryKeyPair.secretKey,
        profileDiscoveryKeyPair.chainCode,
        accountV2KeyPair.secretKey,
        accountV2KeyPair.chainCode,
        accountEncryptionKey,
        accountWakeupCapability,
        epochRootKey
      ]) {
        if (buf && buf.byteLength > 0) sodium.sodium_memzero(buf)
      }
    }
  }
}
