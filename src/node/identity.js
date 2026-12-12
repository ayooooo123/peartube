import b4a from 'b4a'
import { join } from 'node:path'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { formatAccessUri, generateMnemonic } from '../mnemonic.js'
import { HEX64 } from '../protocol.js'
import { createVaultManager } from '../vault.js'
import {
  buildDelegatedIdentityVault,
  buildRootIdentityVault,
  createIdentityRollbackTx,
  loadAccessKeyMap,
  parseAccessKeyEntry,
  parseOptionalSeed,
  resolveSetupSlot,
  restoreOrCreateDeviceKeyPair,
  seedHexFromMnemonic,
  validateDelegatedEnvelope
} from './identity-delegated.js'

export function createIdentity({
  storage,
  mnemonic: mnemonicOpt = null,
  masterSeed: masterSeedOpt = null,
  vaultKey = null,
  bestEffortVaultKey = false,
  guest = false,
  onUpdate = null
}) {
  // Private 0600 identity/vault storage beside settings.json: holds ONLY the derived 32-byte masterSeed
  // and subscriber epoch passes, never the 12-word phrase and never in Corestore.
  const identityFile = join(storage, 'identity.json')
  let vault = createVaultManager(storage)
  const lockListeners = new Set()
  const unlockListeners = new Set()
  const setupListeners = new Set()
  const revokedListeners = new Set()

  let savedIdentity = {}
  try {
    savedIdentity = JSON.parse(readFileSync(identityFile, 'utf8')) || {}
    // ast-grep-ignore: js-no-empty-catch -- missing or unreadable identity.json starts with an empty record
  } catch {}

  const accessKeys = new Map()
  const loadAccessMap = (obj) => loadAccessKeyMap(accessKeys, obj)

  let currentSeedHex = ''
  let delegatedRecord = null
  let deviceKeyPair = null
  let deviceSecretHex = ''
  let idVault = null
  const vaultMeta = vault.metadata()
  let foundedKey = ''
  if (typeof savedIdentity.founded === 'string' && HEX64.test(savedIdentity.founded)) {
    foundedKey = savedIdentity.founded
  } else if (vaultMeta?.founded && HEX64.test(vaultMeta.founded)) {
    foundedKey = vaultMeta.founded
  }
  let dirty = false

  function ensureDeviceKeyPair(savedSecret = '') {
    if (deviceKeyPair) return deviceKeyPair
    const { keyPair, created } = restoreOrCreateDeviceKeyPair(
      savedSecret || deviceSecretHex || savedIdentity.deviceSecretKey || ''
    )
    deviceKeyPair = keyPair
    deviceSecretHex = b4a.toString(keyPair.secretKey, 'hex')
    if (created && !guest) dirty = true
    return deviceKeyPair
  }

  function hydrateVaultFromState(payload = {}) {
    if (idVault) {
      idVault.zeroize()
      idVault = null
    }
    if (typeof payload.deviceSecretKey === 'string' && payload.deviceSecretKey) {
      deviceSecretHex = payload.deviceSecretKey
      if (deviceKeyPair) {
        deviceKeyPair.zeroize()
        deviceKeyPair = null
      }
    }
    if (currentSeedHex) {
      delegatedRecord = null
      idVault = buildRootIdentityVault(
        currentSeedHex,
        ensureDeviceKeyPair(payload.deviceSecretKey || ''),
        payload.bootstrapProof || null
      )
      return
    }
    if (payload.delegated && typeof payload.delegated === 'object') {
      try {
        const kp = ensureDeviceKeyPair(payload.deviceSecretKey || '')
        const clean = validateDelegatedEnvelope(payload.delegated, kp.publicKeyHex)
        delegatedRecord = clean
        idVault = buildDelegatedIdentityVault(clean, kp)
      } catch {
        delegatedRecord = null
      }
    }
  }

  if (vault.isConfigured()) {
    if (vaultKey) {
      try {
        const unlocked = vault.unlock({ vmkHex: vaultKey })
        currentSeedHex = parseOptionalSeed(unlocked, false)
        hydrateVaultFromState(unlocked)
        loadAccessMap(unlocked.accessKeys)
        if (unlocked.mnemonic && currentSeedHex) dirty = true
      } catch (err) {
        if (!bestEffortVaultKey) throw err
      }
    }
    if (masterSeedOpt || mnemonicOpt) {
      const optSeed = parseOptionalSeed({ masterSeed: masterSeedOpt, mnemonic: mnemonicOpt }, true)
      if (!vault.isLocked()) {
        currentSeedHex = optSeed
        hydrateVaultFromState({})
        dirty = true
      }
    }
  } else {
    loadAccessMap(savedIdentity.accessKeys)
    if (masterSeedOpt || mnemonicOpt) {
      currentSeedHex = parseOptionalSeed({ masterSeed: masterSeedOpt, mnemonic: mnemonicOpt }, true)
    } else {
      currentSeedHex = parseOptionalSeed(savedIdentity, false)
    }
    hydrateVaultFromState(savedIdentity)
    const savedSeed = parseOptionalSeed({ masterSeed: savedIdentity.masterSeed }, false)
    dirty = Boolean(
      dirty ||
      (currentSeedHex && currentSeedHex !== savedSeed) ||
      (savedIdentity.mnemonic && currentSeedHex)
    )
  }

  function writePlaintextIdentity(payload) {
    writeFileSync(identityFile + '.tmp', JSON.stringify(payload, null, 2), { mode: 0o600 })
    renameSync(identityFile + '.tmp', identityFile)
  }

  function secretPayloadForSave() {
    const out = {
      masterSeed: currentSeedHex || '',
      accessKeys: Object.fromEntries(accessKeys)
    }
    if (deviceSecretHex) out.deviceSecretKey = deviceSecretHex
    if (idVault && !idVault.isDelegated && idVault.deviceProof) {
      out.bootstrapProof = idVault.deviceProof
    }
    if (idVault?.isDelegated) {
      out.delegated = idVault.serialize()
    } else if (delegatedRecord) {
      out.delegated = delegatedRecord
    }
    return out
  }

  // Throws when identity.json or vault.enc cannot be written: a seed or pass the caller believes is saved must be.
  function saveIdentity() {
    if (vault.isConfigured()) {
      if (vault.isLocked()) throw new Error('Vault is locked')
      vault.saveUnlocked(secretPayloadForSave(), {
        channelKey: idVault?.channelKey || vault.metadata()?.channelKey || '',
        ownerPublicKey: idVault?.ownerPublicKey || vault.metadata()?.ownerPublicKey || '',
        founded: foundedKey || '',
        sealPublicKey: idVault?.sealPublicKey || vault.metadata()?.sealPublicKey || ''
      })
      writePlaintextIdentity({ masterSeed: '', founded: foundedKey || '', accessKeys: {} })
      dirty = false
      return
    }
    writePlaintextIdentity({
      ...secretPayloadForSave(),
      founded: foundedKey || ''
    })
    dirty = false
  }

  function ensureVault() {
    if (vault.isLocked()) return null
    if (!idVault) {
      currentSeedHex = seedHexFromMnemonic(generateMnemonic(12))
      hydrateVaultFromState({})
      dirty = true
    }
    return idVault
  }

  function vaultStatus() {
    return vault.status()
  }

  function setupVault(opts = {}) {
    if (vault.isLocked()) throw new Error('Unlock the existing vault before changing it')
    if (!idVault) ensureVault()
    const slot = resolveSetupSlot(opts)
    const res = vault.setup({
      payload: secretPayloadForSave(),
      metadata: {
        channelKey: idVault?.channelKey || '',
        ownerPublicKey: idVault?.ownerPublicKey || '',
        founded: foundedKey || '',
        sealPublicKey: idVault?.sealPublicKey || ''
      },
      vmkHex: opts.vmkHex || '',
      slot
    })
    writePlaintextIdentity({ masterSeed: '', founded: foundedKey || '', accessKeys: {} })
    dirty = false
    for (const fn of setupListeners) {
      try {
        fn({ idVault })
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not block vault setup
      } catch {}
    }
    onUpdate?.()
    return res
  }

  function unlockVault(creds = {}) {
    const payload = vault.unlock(creds)
    currentSeedHex = parseOptionalSeed(payload, false)
    hydrateVaultFromState(payload)
    loadAccessMap(payload.accessKeys)
    // Silently migrate legacy vault.enc payloads that stored `mnemonic` to `masterSeed`-only on unlock.
    if (payload.mnemonic && currentSeedHex) {
      try {
        saveIdentity()
        // ast-grep-ignore: js-no-empty-catch -- best-effort migration of legacy vault payload on unlock
      } catch {}
    }
    const rawPending = idVault ? vault.readSealedPending(idVault.sealKeyPair) : []
    const pending = rawPending.map(({ ts, record }) => ({ ts, record }))
    const clearSealedPending = (lines) => vault.clearSealedPending(lines)
    for (const fn of unlockListeners) {
      try {
        fn({ idVault, pending: rawPending, clearSealedPending })
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not block vault unlock
      } catch {}
    }
    onUpdate?.()
    return { status: vault.status(), pending }
  }

  function lockVault() {
    if (!vault.isConfigured()) return vault.status()
    for (const fn of lockListeners) {
      try {
        fn()
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not leave secret keys in RAM
      } catch {}
    }
    if (idVault) {
      idVault.zeroize()
      idVault = null
    }
    if (deviceKeyPair) {
      deviceKeyPair.zeroize()
      deviceKeyPair = null
    }
    deviceSecretHex = ''
    delegatedRecord = null
    currentSeedHex = ''
    accessKeys.clear()
    const st = vault.lock()
    onUpdate?.()
    return st
  }

  function addVaultSlot(slotOpts) {
    const added = vault.addSlot(slotOpts)
    onUpdate?.()
    return added
  }

  function removeVaultSlot(slotId, opts) {
    const res = vault.removeSlot(slotId, opts)
    onUpdate?.()
    return res
  }

  function sealPending(record) {
    return vault.sealPending(record, idVault?.sealPublicKey || '')
  }

  function switchMasterSeed(seedHex) {
    if (vault.isLocked()) throw new Error('Vault is locked')
    const cleanSeed = parseOptionalSeed({ masterSeed: seedHex }, true)
    if (idVault && !idVault.isDelegated && cleanSeed === currentSeedHex) {
      if (dirty) saveIdentity()
      return idVault
    }
    const kp = ensureDeviceKeyPair()
    const nextVault = buildRootIdentityVault(cleanSeed, kp, null)
    const before = { currentSeedHex, delegatedRecord, idVault }
    currentSeedHex = cleanSeed
    delegatedRecord = null
    idVault = nextVault
    try {
      saveIdentity()
    } catch (err) {
      ;({ currentSeedHex, delegatedRecord, idVault } = before)
      nextVault.zeroize()
      throw err
    }
    if (before.idVault && before.idVault !== nextVault) before.idVault.zeroize()
    return nextVault
  }

  function adoptDelegatedCredentials(envelope, providedKeyPair = null) {
    if (vault.isLocked()) throw new Error('Vault is locked')
    const kp = providedKeyPair || ensureDeviceKeyPair()
    if (providedKeyPair && providedKeyPair !== deviceKeyPair) {
      if (deviceKeyPair) deviceKeyPair.zeroize()
      deviceKeyPair = providedKeyPair
      deviceSecretHex = b4a.toString(providedKeyPair.secretKey, 'hex')
    }
    const nextVault = buildDelegatedIdentityVault(envelope, kp)
    const before = { currentSeedHex, delegatedRecord, idVault }
    currentSeedHex = ''
    delegatedRecord = nextVault.serialize()
    idVault = nextVault
    try {
      saveIdentity()
    } catch (err) {
      ;({ currentSeedHex, delegatedRecord, idVault } = before)
      nextVault.zeroize()
      throw err
    }
    if (before.idVault && before.idVault !== nextVault) before.idVault.zeroize()
    onUpdate?.()
    return nextVault
  }

  function updateDelegatedProof(shorterProof) {
    if (!idVault || !shorterProof) return false
    if (!idVault.updateDeviceProof?.(shorterProof)) return false
    if (idVault.isDelegated) delegatedRecord = idVault.serialize()
    try {
      saveIdentity()
      // ast-grep-ignore: js-no-empty-catch -- best-effort persistence of shortened proof
    } catch {}
    onUpdate?.()
    return true
  }

  const emitRevoked = (ev) => {
    for (const fn of revokedListeners) {
      try {
        fn(ev)
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt auto-logout
      } catch {}
    }
  }

  function logoutDelegated(reason = 'device_revoked') {
    const devPub = idVault?.devicePublicKey || deviceKeyPair?.publicKeyHex || ''
    if (idVault) idVault.zeroize()
    if (deviceKeyPair) deviceKeyPair.zeroize()
    idVault = null
    deviceKeyPair = null
    deviceSecretHex = ''
    delegatedRecord = null
    currentSeedHex = ''
    try {
      if (!vault.isConfigured() || !vault.isLocked()) saveIdentity()
      // ast-grep-ignore: js-no-empty-catch -- best-effort clearing of revoked delegated credentials on disk
    } catch {}
    const event = { devicePublicKey: devPub, reason, at: Date.now() }
    emitRevoked(event)
    onUpdate?.()
    return event
  }

  function switchMnemonic(phrase) {
    const seedHex = parseOptionalSeed({ mnemonic: phrase }, true)
    return switchMasterSeed(seedHex)
  }

  async function addAccessKey(spec) {
    if (vault.isLocked()) throw new Error('Vault is locked')
    const { channel: c, epoch: ep, key: k, id } = parseAccessKeyEntry(spec)
    const before = accessKeys.get(id)
    accessKeys.set(id, k)
    try {
      saveIdentity()
    } catch (err) {
      if (before === undefined) accessKeys.delete(id)
      else accessKeys.set(id, before)
      throw err
    }
    onUpdate?.()
    return { channel: c, epoch: ep }
  }

  function epochAccess(epoch, primaryKey) {
    if (!idVault || !primaryKey) return null
    const canManageEpoch = primaryKey === foundedKey || idVault.channelKey === primaryKey
    if (!canManageEpoch) return null
    const epochKeyHex = b4a.toString(idVault.epochKey(primaryKey, epoch), 'hex')
    return {
      epoch,
      epochKey: epochKeyHex,
      accessUri: formatAccessUri(primaryKey, epoch, epochKeyHex)
    }
  }

  function beginSeedSwitch() {
    if (vault.isLocked()) {
      throw Object.assign(new Error('vault_locked'), { code: 'vault_locked', status: 423 })
    }
    return createIdentityRollbackTx({
      identityFile,
      vaultFile: vault.vaultFile,
      currentSeedHex,
      foundedKey,
      restoreState({
        prevSeedHex,
        prevFounded,
        parsedPrev,
        restoreVaultBytes,
        restoreIdentityBytes
      }) {
        if (idVault) {
          idVault.zeroize()
          idVault = null
        }
        foundedKey = prevFounded
        if (vault.isLocked()) {
          restoreVaultBytes()
          vault = createVaultManager(storage)
          currentSeedHex = ''
          delegatedRecord = null
          accessKeys.clear()
        } else {
          currentSeedHex = prevSeedHex
          hydrateVaultFromState(parsedPrev)
          if (vault.isConfigured()) saveIdentity()
        }
        restoreIdentityBytes()
        dirty = false
        onUpdate?.()
      }
    })
  }

  function ensureVaultPersisted() {
    if (vault.isLocked()) {
      throw Object.assign(new Error('vault_locked'), { code: 'vault_locked', status: 423 })
    }
    const v = ensureVault()
    if (!v) throw Object.assign(new Error('vault_locked'), { code: 'vault_locked', status: 423 })
    if (dirty) saveIdentity()
    onUpdate?.()
    return v
  }

  function isGuest() {
    return Boolean(guest && !currentSeedHex && !delegatedRecord && !vault.isConfigured())
  }

  // The 12-word recovery phrase is shown strictly once at generation and never retained or revealed again.
  function vaultIdentityFields() {
    return {
      guest: isGuest(),
      delegated: Boolean(idVault?.isDelegated),
      mnemonicSet: Boolean(currentSeedHex || delegatedRecord || vault.isConfigured()),
      vaultConfigured: vault.isConfigured(),
      vaultLocked: vault.isLocked()
    }
  }

  return {
    get idVault() {
      return idVault
    },
    isGuest,
    isDelegated: () => Boolean(idVault?.isDelegated),
    ensureDeviceKeyPair: () => ensureDeviceKeyPair(),
    adoptDelegatedCredentials,
    updateDelegatedProof,
    logoutDelegated,
    onDeviceRevoked: (fn) => {
      revokedListeners.add(fn)
      return () => revokedListeners.delete(fn)
    },
    ensureVault,
    ensureVaultPersisted,
    beginSeedSwitch,
    foundedKey: () => foundedKey,
    markFounded: (key) => {
      if (foundedKey !== key) {
        foundedKey = key
        dirty = true
      }
    },
    isDirty: () => dirty,
    isVaultConfigured: () => vault.isConfigured(),
    isVaultLocked: () => vault.isLocked(),
    reopenVaultKey: () => vault.exportVmkHex(),
    encryptAtRest: (payload) => vault.encryptPayload(payload),
    decryptAtRest: (envelope) =>
      envelope && typeof envelope === 'object'
        ? vault.decryptPayload(envelope.nonce, envelope.ct)
        : null,
    vaultMetadata: () => vault.metadata(),
    vaultStatus,
    setupVault,
    unlockVault,
    lockVault,
    addVaultSlot,
    removeVaultSlot,
    sealPending,
    readSealedPending: () =>
      idVault ? vault.readSealedPending(idVault.sealKeyPair, { pruneUnreadable: true }) : [],
    clearSealedPending: (lines) => vault.clearSealedPending(lines),
    onVaultLock: (fn) => {
      lockListeners.add(fn)
      return () => lockListeners.delete(fn)
    },
    onVaultUnlock: (fn) => {
      unlockListeners.add(fn)
      return () => unlockListeners.delete(fn)
    },
    onVaultSetup: (fn) => {
      setupListeners.add(fn)
      return () => setupListeners.delete(fn)
    },
    accessKeys,
    saveIdentity,
    switchMasterSeed,
    switchMnemonic,
    addAccessKey,
    epochAccess,
    vaultIdentityFields
  }
}
