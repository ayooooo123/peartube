// Pure cryptographic primitives for unified async sealed-box device pairing (peartube/pair/v2).
// Never transfers masterSeed; seals delegated device credentials to the joining device's X25519 key.
import Hypercore from 'hypercore'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import sodium from 'sodium-native'
import { hmacSha256, sha256 } from './crypto-primitives.js'
import { verifyDeviceProof } from './device-identity.js'
import { sealForPublicKey, unsealWithKeyPair } from './mnemonic.js'
import { HEX64, cleanName } from './protocol.js'

export const PAIR_V2_PROTOCOL = 'peartube/pair/v2'
export const PAIR_V2_MAX_FRAME_BYTES = 32 * 1024

// Deterministic 6-digit SAS code derived from blake2b(sessionSecret || inviterPub || joinerPub).
export function computePairV2Sas(sessionSecret, inviterPub, joinerPub) {
  if (!sessionSecret || sessionSecret.byteLength !== 32) {
    throw new Error('sessionSecret must be 32 bytes')
  }
  if (!inviterPub || inviterPub.byteLength !== 32 || !joinerPub || joinerPub.byteLength !== 32) {
    throw new Error('inviterPub and joinerPub must be 32 bytes')
  }
  const digest = b4a.alloc(32)
  sodium.crypto_generichash(digest, b4a.concat([sessionSecret, inviterPub, joinerPub]))
  const num = ((digest[0] << 24) | (digest[1] << 16) | (digest[2] << 8) | digest[3]) >>> 0
  return String(num % 1_000_000).padStart(6, '0')
}

export function derivePairV2Keys(sessionId, sessionSecret) {
  if (
    !sessionId ||
    sessionId.byteLength !== 16 ||
    !sessionSecret ||
    sessionSecret.byteLength !== 32
  ) {
    throw new Error('pair/v2 requires 16-byte sessionId and 32-byte sessionSecret')
  }
  const pairTopic = hypercoreCrypto.hash(
    b4a.concat([b4a.from('peartube:pair-v2-topic:'), sessionSecret])
  )
  const authKey = sha256('peartube:pair-v2-auth:', sessionSecret)
  const mailboxSeed = sha256('peartube:pair-v2-mailbox:', sessionId, sessionSecret)
  const mailboxKeyPair = hypercoreCrypto.keyPair(mailboxSeed)
  sodium.sodium_memzero(mailboxSeed)
  const mailboxKeyBuf = Hypercore.key({
    version: 1,
    signers: [{ publicKey: mailboxKeyPair.publicKey }]
  })
  const mailboxKey = b4a.toString(mailboxKeyBuf, 'hex')
  const mailboxDiscoveryKey = hypercoreCrypto.discoveryKey(mailboxKeyBuf)
  return {
    pairTopic,
    authKey,
    mailboxKeyPair,
    mailboxKeyBuf,
    mailboxKey,
    mailboxDiscoveryKey,
    zeroize() {
      sodium.sodium_memzero(authKey)
      sodium.sodium_memzero(mailboxKeyPair.secretKey)
    }
  }
}

export function computePairV2Mac(
  authKey,
  {
    role,
    sessionId,
    inviterPub,
    joinerPub,
    devicePublicKey = '',
    sealPublicKey = '',
    deviceName = ''
  }
) {
  const name = cleanName(deviceName, 'PearTube Device')
  const msg = b4a.concat([
    b4a.from(`peartube:pair-v2-mac:${role}:`),
    sessionId,
    inviterPub,
    joinerPub,
    b4a.from(
      `${String(devicePublicKey).toLowerCase()}:${String(sealPublicKey).toLowerCase()}:${name}`
    )
  ])
  return b4a.toString(hmacSha256(authKey, msg), 'hex')
}

export function sealPairV2Envelope(envelope, joinerSealPublicKeyHex) {
  if (envelope === null || typeof envelope !== 'object') {
    throw new Error('pair/v2 envelope must be an object')
  }
  if (envelope.v !== 2) throw new Error('pair/v2 envelope must have v === 2')
  if (envelope.masterSeed !== undefined && envelope.masterSeed !== '') {
    throw new Error('pair/v2 must never transfer masterSeed')
  }
  return sealForPublicKey(JSON.stringify(envelope), joinerSealPublicKeyHex)
}

export function unsealPairV2Envelope(sealedHex, joinerSealKeyPair, expectedDevicePublicKey = '') {
  const plain = unsealWithKeyPair(sealedHex, joinerSealKeyPair)
  if (!plain) return null
  try {
    const parsed = JSON.parse(b4a.toString(plain))
    if (parsed === null || typeof parsed !== 'object' || parsed.v !== 2) return null
    if (parsed.masterSeed !== undefined && parsed.masterSeed !== '') return null
    for (const f of [
      'accountKey',
      'channelKey',
      'rootPublicKey',
      'accountEncryptionKey',
      'accountWakeupCapability',
      'epochRootKey'
    ]) {
      if (typeof parsed[f] !== 'string' || !HEX64.test(parsed[f].toLowerCase())) return null
      parsed[f] = parsed[f].toLowerCase()
    }
    if (!verifyDeviceProof(parsed.deviceProof, { expectedRoot: parsed.rootPublicKey })) return null
    if (
      expectedDevicePublicKey &&
      parsed.deviceProof.devicePublicKey !== expectedDevicePublicKey.toLowerCase()
    ) {
      return null
    }
    return parsed
  } catch {
    return null
  } finally {
    sodium.sodium_memzero(plain)
  }
}

export function buildPairV2Envelope(
  idVault,
  { targetDevicePublicKey, targetDeviceName, channelKey }
) {
  if (!idVault || !idVault.delegateToDevice) {
    throw new Error('Unlocked identity with device proof required to delegate pairing')
  }
  const deviceProof = idVault.delegateToDevice(targetDevicePublicKey)
  return {
    v: 2,
    accountKey: idVault.accountKey,
    channelKey: channelKey || idVault.channelKey || '',
    rootPublicKey: idVault.rootPublicKey,
    accountEncryptionKey: b4a.toString(idVault.accountEncryptionKey, 'hex'),
    accountWakeupCapability: b4a.toString(idVault.accountWakeupCapability, 'hex'),
    epochRootKey: b4a.toString(idVault.epochRootKey, 'hex'),
    deviceProof,
    deviceName: cleanName(targetDeviceName, 'New Device'),
    inviterDevicePublicKey: idVault.devicePublicKey
  }
}
