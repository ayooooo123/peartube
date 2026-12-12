// Builds unified Identity v2 vault objects for both root-seed devices (SLIP-0010/0021 + legacy v1
// channel compatibility) and delegated devices (paired via pair/v2 without masterSeed).
import b4a from 'b4a'
import sodium from 'sodium-native'
import { sha256 } from '../crypto-primitives.js'
import {
  attestData,
  attestDevice,
  createBootstrapProof,
  deriveIdentityV2,
  deviceKeyPairFromSecret,
  generateDeviceKeyPair,
  verifyDeviceProof
} from '../device-identity.js'
import {
  deriveIdentityFromSeed,
  mnemonicToMasterSeed,
  normalizeMnemonic,
  validateMnemonic
} from '../mnemonic.js'
import { HEX64, HEX128 } from '../protocol.js'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'

export function seedHexFromMnemonic(phrase) {
  const buf = mnemonicToMasterSeed(phrase)
  try {
    return b4a.toString(buf, 'hex')
  } finally {
    sodium.sodium_memzero(buf)
  }
}

export function parseOptionalSeed({ masterSeed = '', mnemonic = '' } = {}, strict = false) {
  const cleanSeed = String(masterSeed || '')
    .trim()
    .toLowerCase()
  if (cleanSeed) {
    if (HEX64.test(cleanSeed)) return cleanSeed
    if (strict) throw new Error('Master seed must be 64 hex characters')
    return ''
  }
  const cleanPhrase = normalizeMnemonic(mnemonic)
  if (!cleanPhrase) return ''
  if (!validateMnemonic(cleanPhrase)) {
    if (strict) throw new Error('Invalid 12- or 24-word recovery phrase')
    return ''
  }
  return seedHexFromMnemonic(cleanPhrase)
}

export function parseAccessKeyEntry({ channel: chHex, epoch, key: keyHex }) {
  const c = String(chHex || '')
    .trim()
    .toLowerCase()
  const k = String(keyHex || '')
    .trim()
    .toLowerCase()
  const ep = Number(epoch)
  if (!HEX64.test(c) || !HEX64.test(k) || !Number.isSafeInteger(ep) || ep < 1) {
    throw new Error('Invalid subscriber access key')
  }
  return { channel: c, epoch: ep, key: k, id: `${c}:${ep}` }
}

export function loadAccessKeyMap(accessKeys, obj) {
  accessKeys.clear()
  for (const [k, v] of Object.entries(obj || {})) {
    if (typeof v === 'string' && HEX64.test(v.toLowerCase())) {
      accessKeys.set(k.toLowerCase(), v.toLowerCase())
    }
  }
}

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

export function createIdentityRollbackTx(deps) {
  const { identityFile, vaultFile, currentSeedHex, foundedKey, restoreState } = deps
  const hadFile = existsSync(identityFile)
  const prevRawFile = hadFile ? readFileSync(identityFile) : null
  const hadVaultFile = existsSync(vaultFile)
  const prevVaultRaw = hadVaultFile ? readFileSync(vaultFile) : null
  const prevSeedBuf = currentSeedHex ? b4a.from(currentSeedHex, 'hex') : null
  let settled = false
  const cleanup = () => {
    if (prevSeedBuf) sodium.sodium_memzero(prevSeedBuf)
    if (prevRawFile) sodium.sodium_memzero(prevRawFile)
    if (prevVaultRaw) sodium.sodium_memzero(prevVaultRaw)
  }
  const restoreFile = (path, existed, raw) => {
    if (existed && raw) {
      writeFileSync(`${path}.tmp`, raw, { mode: 0o600 })
      renameSync(`${path}.tmp`, path)
    } else if (!existed) {
      try {
        unlinkSync(path)
        // ast-grep-ignore: js-no-empty-catch -- file may not exist if rolled back before creation
      } catch {}
    }
  }
  return {
    commit() {
      if (settled) return
      settled = true
      cleanup()
    },
    rollback() {
      if (settled) return
      settled = true
      try {
        const parsedPrev = hadFile && prevRawFile ? JSON.parse(b4a.toString(prevRawFile)) : {}
        restoreState({
          prevSeedHex: prevSeedBuf ? b4a.toString(prevSeedBuf, 'hex') : '',
          prevFounded: foundedKey,
          parsedPrev,
          restoreVaultBytes: () => restoreFile(vaultFile, hadVaultFile, prevVaultRaw),
          restoreIdentityBytes: () => restoreFile(identityFile, hadFile, prevRawFile)
        })
      } finally {
        cleanup()
      }
    }
  }
}

function deriveEpochKeyFromRoot(epochRootKey, channelHex, epoch) {
  return sha256(
    'peartube:epoch:v1:',
    epochRootKey,
    ':',
    String(channelHex).toLowerCase(),
    ':',
    String(epoch)
  )
}

export function restoreOrCreateDeviceKeyPair(savedSecretHex = '') {
  const clean = String(savedSecretHex || '')
    .trim()
    .toLowerCase()
  if (HEX128.test(clean)) {
    try {
      return { keyPair: deviceKeyPairFromSecret(clean), created: false }
    } catch {
      // fall through to fresh generation
    }
  }
  return { keyPair: generateDeviceKeyPair(), created: true }
}

export function buildRootIdentityVault(seedHex, deviceKeyPair, savedBootstrapProof = null) {
  const v1 = deriveIdentityFromSeed(seedHex)
  const v2 = deriveIdentityV2(seedHex)
  const devKp = deviceKeyPair || generateDeviceKeyPair()
  const reuseProof = Boolean(
    savedBootstrapProof &&
    savedBootstrapProof.links?.length === 1 &&
    savedBootstrapProof.devicePublicKey === devKp.publicKeyHex &&
    verifyDeviceProof(savedBootstrapProof, { expectedRoot: v2.rootPublicKey })
  )
  let deviceProof = reuseProof
    ? savedBootstrapProof
    : createBootstrapProof(v2.rootKeyPair, devKp.publicKeyHex)

  return {
    isDelegated: false,
    masterSeed: v1.masterSeed,
    masterSeedHex: () => v1.masterSeedHex(),
    genesisKeyPair: v1.genesisKeyPair,
    channelKey: v1.channelKey,
    rootKeyPair: v2.rootKeyPair,
    rootPublicKey: v2.rootPublicKey,
    ownerPublicKey: v2.rootPublicKey,
    legacyOwnerPublicKey: v1.ownerPublicKey,
    profileDiscoveryKeyPair: v2.profileDiscoveryKeyPair,
    accountKeyPair: v2.accountV2KeyPair,
    accountKey: v2.accountV2Key,
    accountEncryptionKey: v2.accountEncryptionKey,
    accountWakeupCapability: v2.accountWakeupCapability,
    accountAuthKey: v2.accountWakeupCapability,
    epochRootKey: v2.epochRootKey,
    sealKeyPair: v1.sealKeyPair,
    sealPublicKey: v1.sealPublicKey,
    deviceKeyPair: devKp,
    devicePublicKey: devKp.publicKeyHex,
    get deviceProof() {
      return deviceProof
    },
    signClaim(targetChannelHex, writerHex) {
      const sig = b4a.alloc(sodium.crypto_sign_BYTES)
      sodium.crypto_sign_detached(
        sig,
        b4a.from(`peartube:claim:${targetChannelHex}:${writerHex}`),
        v2.rootKeyPair.secretKey
      )
      return b4a.toString(sig, 'hex')
    },
    signLegacyClaim: (targetChannelHex, writerHex) => v1.signClaim(targetChannelHex, writerHex),
    signAccountClaim(accHex, writerHex) {
      return {
        deviceProof,
        deviceSig: attestData(devKp.secretKey, 'account-claim', b4a.from(`${accHex}:${writerHex}`))
      }
    },
    signChannelClaim(chHex, writerHex) {
      return {
        deviceProof,
        deviceSig: attestData(devKp.secretKey, 'channel-claim', b4a.from(`${chHex}:${writerHex}`))
      }
    },
    delegateToDevice(childDevicePublicKeyHex, issuedAt = Date.now()) {
      return attestDevice(deviceProof, devKp.secretKey, childDevicePublicKeyHex, issuedAt)
    },
    updateDeviceProof(nextProof) {
      if (
        nextProof &&
        nextProof.devicePublicKey === devKp.publicKeyHex &&
        nextProof.links.length < deviceProof.links.length &&
        verifyDeviceProof(nextProof, { expectedRoot: v2.rootPublicKey })
      ) {
        deviceProof = nextProof
        return true
      }
      return false
    },
    epochKey(targetChannelHex, epoch) {
      return deriveEpochKeyFromRoot(v2.epochRootKey, targetChannelHex, epoch)
    },
    zeroize() {
      v1.zeroize()
      v2.zeroize()
    }
  }
}

export function validateDelegatedEnvelope(envelope, expectedDevicePublicKey = '') {
  if (envelope === null || typeof envelope !== 'object') {
    throw new Error('Delegated credentials must be an object')
  }
  if (envelope.v !== 2) throw new Error('Unsupported delegated credential version')
  if (envelope.masterSeed !== undefined && envelope.masterSeed !== '') {
    throw new Error('Delegated credentials must never contain masterSeed')
  }
  const fields = [
    'accountKey',
    'channelKey',
    'rootPublicKey',
    'accountEncryptionKey',
    'accountWakeupCapability',
    'epochRootKey'
  ]
  const clean = {}
  for (const f of fields) {
    const val = String(envelope[f] || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(val)) throw new Error(`Invalid delegated credential field: ${f}`)
    clean[f] = val
  }
  if (!verifyDeviceProof(envelope.deviceProof, { expectedRoot: clean.rootPublicKey })) {
    throw new Error('Invalid delegated deviceProof')
  }
  if (
    expectedDevicePublicKey &&
    envelope.deviceProof.devicePublicKey !== expectedDevicePublicKey.toLowerCase()
  ) {
    throw new Error('Delegated deviceProof does not match local device public key')
  }
  const inviterPub = String(envelope.inviterDevicePublicKey || '')
    .trim()
    .toLowerCase()
  return {
    v: 2,
    ...clean,
    deviceProof: envelope.deviceProof,
    deviceName: String(envelope.deviceName || ''),
    inviterDevicePublicKey: HEX64.test(inviterPub) ? inviterPub : ''
  }
}

export function buildDelegatedIdentityVault(record, deviceKeyPair) {
  if (!deviceKeyPair?.secretKey || !deviceKeyPair?.publicKeyHex) {
    throw new Error('Local deviceKeyPair required for delegated credentials')
  }
  const clean = validateDelegatedEnvelope(record, deviceKeyPair.publicKeyHex)
  const accountEncryptionKey = b4a.from(clean.accountEncryptionKey, 'hex')
  const accountWakeupCapability = b4a.from(clean.accountWakeupCapability, 'hex')
  const epochRootKey = b4a.from(clean.epochRootKey, 'hex')
  let deviceProof = clean.deviceProof

  return {
    isDelegated: true,
    masterSeed: null,
    masterSeedHex: () => '',
    genesisKeyPair: null,
    channelKey: clean.channelKey,
    rootKeyPair: null,
    rootPublicKey: clean.rootPublicKey,
    ownerPublicKey: clean.rootPublicKey,
    legacyOwnerPublicKey: '',
    profileDiscoveryKeyPair: null,
    accountKeyPair: null,
    accountKey: clean.accountKey,
    accountEncryptionKey,
    accountWakeupCapability,
    accountAuthKey: accountWakeupCapability,
    epochRootKey,
    sealKeyPair: deviceKeyPair.sealKeyPair,
    sealPublicKey: deviceKeyPair.sealPublicKey,
    deviceKeyPair,
    devicePublicKey: deviceKeyPair.publicKeyHex,
    inviterDevicePublicKey: clean.inviterDevicePublicKey,
    get deviceProof() {
      return deviceProof
    },
    signClaim() {
      throw new Error(
        'Delegated devices use signAccountClaim / signChannelClaim, not root signClaim'
      )
    },
    signLegacyClaim() {
      throw new Error('Delegated devices do not hold legacy root keys')
    },
    signAccountClaim(accHex, writerHex) {
      return {
        deviceProof,
        deviceSig: attestData(
          deviceKeyPair.secretKey,
          'account-claim',
          b4a.from(`${accHex}:${writerHex}`)
        )
      }
    },
    signChannelClaim(chHex, writerHex) {
      return {
        deviceProof,
        deviceSig: attestData(
          deviceKeyPair.secretKey,
          'channel-claim',
          b4a.from(`${chHex}:${writerHex}`)
        )
      }
    },
    delegateToDevice(childDevicePublicKeyHex, issuedAt = Date.now()) {
      return attestDevice(deviceProof, deviceKeyPair.secretKey, childDevicePublicKeyHex, issuedAt)
    },
    updateDeviceProof(nextProof) {
      if (
        nextProof &&
        nextProof.devicePublicKey === deviceKeyPair.publicKeyHex &&
        nextProof.links.length < deviceProof.links.length &&
        verifyDeviceProof(nextProof, { expectedRoot: clean.rootPublicKey })
      ) {
        deviceProof = nextProof
        return true
      }
      return false
    },
    epochKey(targetChannelHex, epoch) {
      return deriveEpochKeyFromRoot(epochRootKey, targetChannelHex, epoch)
    },
    serialize() {
      return {
        v: 2,
        accountKey: clean.accountKey,
        channelKey: clean.channelKey,
        rootPublicKey: clean.rootPublicKey,
        accountEncryptionKey: clean.accountEncryptionKey,
        accountWakeupCapability: clean.accountWakeupCapability,
        epochRootKey: clean.epochRootKey,
        deviceProof,
        deviceName: clean.deviceName,
        inviterDevicePublicKey: clean.inviterDevicePublicKey
      }
    },
    zeroize() {
      for (const buf of [accountEncryptionKey, accountWakeupCapability, epochRootKey]) {
        if (buf && buf.byteLength > 0) sodium.sodium_memzero(buf)
      }
    }
  }
}
