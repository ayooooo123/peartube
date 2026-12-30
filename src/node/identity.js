import b4a from 'b4a'
import sodium from 'sodium-native'
import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import {
  deriveIdentityFromSeed,
  formatAccessUri,
  generateMnemonic,
  mnemonicToMasterSeed,
  normalizeMnemonic,
  validateMnemonic
} from '../mnemonic.js'
import { HEX64 } from '../protocol.js'
import { readJsonState, restoreStateFile, writeJsonState } from '../state-file.js'
import { createVaultManager, resolveSetupSlot } from '../vault.js'
import { logger } from '#logger'
import { markStorageFormat, openIdentityFolder, requireVaultSeed } from './storage-format.js'

// The master seed of a recovery phrase as 64 hex. The seed buffer is wiped before it returns.
export function seedHexFromMnemonic(phrase) {
  const buf = mnemonicToMasterSeed(phrase)
  try {
    return b4a.toString(buf, 'hex')
  } finally {
    sodium.sodium_memzero(buf)
  }
}

function parseOptionalSeed({ masterSeed = '', mnemonic = '' } = {}, strict = false) {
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

  // Refuses a folder a newer engine wrote, or an identity it cannot read, before anything here writes.
  // No closure may read `saved`: it would keep the plaintext seeds in memory after the vault enrolls and locks.
  const folder = openIdentityFolder(storage, vault)
  const { format, saved, extraFields } = folder

  const accessKeys = new Map()
  function loadAccessMap(obj) {
    accessKeys.clear()
    for (const [k, v] of Object.entries(obj || {})) {
      if (typeof v === 'string' && HEX64.test(v.toLowerCase()))
        accessKeys.set(k.toLowerCase(), v.toLowerCase())
    }
  }

  let currentSeedHex = ''
  let idVault = null
  const vaultMeta = vault.metadata()
  let foundedKey = ''
  if (typeof saved.founded === 'string' && HEX64.test(saved.founded)) {
    foundedKey = saved.founded
  } else if (vaultMeta?.founded && HEX64.test(vaultMeta.founded)) {
    foundedKey = vaultMeta.founded
  }
  // Channels this device founded before `foundedKey` replaced them; same-store migration still imports their items.
  let formerFounded = new Set(saved.formerFounded || [])
  const founderRecord = () => ({ founded: foundedKey || '', formerFounded: [...formerFounded] })
  let dirty = false
  // identity.json holds a readable seed, or the write that empties it is not surely on disk.
  let seedReadable = Boolean(parseOptionalSeed(saved, false))

  if (vault.isConfigured()) {
    if (vaultKey) {
      try {
        const unlocked = vault.unlock({ vmkHex: vaultKey })
        currentSeedHex = requireVaultSeed(vault, parseOptionalSeed(unlocked, false))
        idVault = deriveIdentityFromSeed(currentSeedHex)
        loadAccessMap(unlocked.accessKeys)
        // Auto-migrate legacy vault payloads that still contained plaintext `mnemonic`, and empty a readable seed.
        if (unlocked.mnemonic || seedReadable) dirty = true
      } catch (err) {
        // A vault this engine cannot read is refused, never skipped like a wrong key.
        if (!bestEffortVaultKey || err.code === 'IDENTITY_UNREADABLE') throw err
      }
    }
    if (masterSeedOpt || mnemonicOpt) {
      const optSeed = parseOptionalSeed({ masterSeed: masterSeedOpt, mnemonic: mnemonicOpt }, true)
      if (!vault.isLocked()) {
        if (idVault) idVault.zeroize()
        currentSeedHex = optSeed
        idVault = deriveIdentityFromSeed(currentSeedHex)
        dirty = true
      }
    }
  } else {
    loadAccessMap(saved.accessKeys)
    currentSeedHex =
      masterSeedOpt || mnemonicOpt
        ? parseOptionalSeed({ masterSeed: masterSeedOpt, mnemonic: mnemonicOpt }, true)
        : parseOptionalSeed(saved, false)
    idVault = currentSeedHex ? deriveIdentityFromSeed(currentSeedHex) : null
    const savedSeed = parseOptionalSeed({ masterSeed: saved.masterSeed }, false)
    // Mark dirty when adopting a new seed OR migrating away from a legacy saved `mnemonic`.
    dirty = Boolean(
      (currentSeedHex && currentSeedHex !== savedSeed) || (saved.mnemonic && currentSeedHex)
    )
  }
  markStorageFormat(storage, format)
  if (vault.isLocked() && seedReadable) {
    logger.warn('[vault] identity.json still holds a readable seed; the next unlock checks it')
  }

  function writePlaintextIdentity(payload) {
    seedReadable ||= Boolean(payload.masterSeed)
    writeJsonState(identityFile, { ...payload, ...extraFields }, { mode: 0o600 })
    seedReadable = Boolean(payload.masterSeed)
  }

  // Empties the readable seed if it is the vault's own, or `spent`. Another seed has no other copy, so it stays.
  function emptyReadableSeed(spent = (seed) => seed === currentSeedHex) {
    const left = seedReadable
      ? readJsonState(identityFile, { onMissing: () => ({}), quarantine: false })
      : {}
    const seed = parseOptionalSeed(left, false)
    const kept = seed && !spent(seed)
    if (kept) logger.warn('[vault] identity.json keeps a readable seed that is not in the vault')
    writePlaintextIdentity({
      masterSeed: kept ? seed : '',
      ...founderRecord(),
      accessKeys: (kept && left.accessKeys) || {}
    })
  }

  // Throws when identity.json or vault.enc cannot be written: a seed or pass the caller believes is saved must be.
  function saveIdentity() {
    if (vault.isConfigured()) {
      if (vault.isLocked()) throw new Error('Vault is locked')
      vault.saveUnlocked(
        { masterSeed: currentSeedHex || '', accessKeys: Object.fromEntries(accessKeys) },
        {
          channelKey: idVault?.channelKey || vault.metadata()?.channelKey || '',
          ownerPublicKey: idVault?.ownerPublicKey || vault.metadata()?.ownerPublicKey || '',
          founded: foundedKey || '',
          sealPublicKey: idVault?.sealPublicKey || vault.metadata()?.sealPublicKey || ''
        }
      )
      emptyReadableSeed()
      dirty = false
      return
    }
    const payload = {
      masterSeed: currentSeedHex || '',
      ...founderRecord(),
      accessKeys: Object.fromEntries(accessKeys)
    }
    writePlaintextIdentity(payload)
    dirty = false
  }

  function ensureVault() {
    if (vault.isLocked()) return null
    if (!idVault) {
      currentSeedHex = seedHexFromMnemonic(generateMnemonic(12))
      idVault = deriveIdentityFromSeed(currentSeedHex)
      dirty = true
    }
    return idVault
  }

  function vaultStatus() {
    return { ...vault.status(), seedOnDisk: vault.isConfigured() && seedReadable }
  }

  function setupVault(opts = {}) {
    if (vault.isLocked()) throw new Error('Unlock the existing vault before changing it')
    const hadIdentity = Boolean(idVault)
    const wasDirty = dirty
    ensureVault()
    let made
    try {
      made = vault.setup({
        payload: { masterSeed: currentSeedHex || '', accessKeys: Object.fromEntries(accessKeys) },
        metadata: {
          channelKey: idVault?.channelKey || '',
          ownerPublicKey: idVault?.ownerPublicKey || '',
          founded: foundedKey || '',
          sealPublicKey: idVault?.sealPublicKey || ''
        },
        vmkHex: opts.vmkHex || '',
        slot: resolveSetupSlot(opts)
      })
    } catch (err) {
      // A guest stays a guest: the identity made for this vault goes with it.
      if (!hadIdentity) {
        idVault.zeroize()
        idVault = null
        currentSeedHex = ''
        dirty = wasDirty
      }
      throw err
    }
    try {
      if (made.flushError) throw made.flushError
      emptyReadableSeed()
      dirty = false
    } catch (err) {
      // The vault is in place, so setup succeeded. The next save, unlock or start with the key tries again.
      logger.warn('[vault] could not finish emptying identity.json:', err?.message || err)
    }
    for (const fn of setupListeners) {
      try {
        fn({ idVault })
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not block vault setup
      } catch {}
    }
    onUpdate?.()
    return { vmkHex: made.vmkHex, status: vaultStatus() }
  }

  function unlockVault(creds = {}) {
    const payload = vault.unlock(creds)
    const nextSeed = requireVaultSeed(vault, parseOptionalSeed(payload, false))
    if (idVault) idVault.zeroize()
    currentSeedHex = nextSeed
    idVault = deriveIdentityFromSeed(currentSeedHex)
    loadAccessMap(payload.accessKeys)
    // Migrate legacy vault.enc payloads that stored `mnemonic` to `masterSeed`-only, and empty a readable seed.
    if (payload.mnemonic || seedReadable) {
      try {
        saveIdentity()
      } catch (err) {
        logger.warn('[vault] could not save the identity at unlock:', err?.message || err)
      }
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
    return { status: vaultStatus(), pending }
  }

  function lockVault() {
    if (!vault.isConfigured()) return vaultStatus()
    for (const fn of lockListeners) {
      try {
        fn()
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not leave secret keys in RAM
      } catch {}
    }
    idVault?.zeroize()
    idVault = null
    currentSeedHex = ''
    accessKeys.clear()
    vault.lock()
    onUpdate?.()
    return vaultStatus()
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
    if (idVault && cleanSeed === currentSeedHex) {
      if (dirty) saveIdentity()
      return idVault
    }
    const nextVault = deriveIdentityFromSeed(cleanSeed)
    const before = { currentSeedHex, idVault }
    currentSeedHex = cleanSeed
    idVault = nextVault
    let unflushed = null
    try {
      saveIdentity()
    } catch (err) {
      if (!err.replaced) {
        ;({ currentSeedHex, idVault } = before)
        nextVault.zeroize()
        throw err
      }
      // The new account is on disk, so it stays here too. The same switch again saves it again.
      unflushed = err
      dirty = true
    }
    if (before.idVault && before.idVault !== nextVault) before.idVault.zeroize()
    if (unflushed) throw unflushed
    return nextVault
  }

  function switchMnemonic(phrase) {
    const seedHex = parseOptionalSeed({ mnemonic: phrase }, true)
    return switchMasterSeed(seedHex)
  }

  async function addAccessKey({ channel: chHex, epoch, key: keyHex }) {
    if (vault.isLocked()) throw new Error('Vault is locked')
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
    const id = `${c}:${ep}`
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

  function beginSeedSwitch(seedHex) {
    if (vault.isLocked()) {
      throw Object.assign(new Error('vault_locked'), { code: 'vault_locked', status: 423 })
    }
    const prevRawFile = existsSync(identityFile) ? readFileSync(identityFile) : null
    const vaultFile = vault.vaultFile
    const prevVaultRaw = existsSync(vaultFile) ? readFileSync(vaultFile) : null
    const prevSeedBuf = currentSeedHex ? b4a.from(currentSeedHex, 'hex') : null
    const prevSeedReadable = seedReadable
    const prevAccessKeys = Object.fromEntries(accessKeys)
    const prevFounded = foundedKey
    const prevFormerFounded = new Set(formerFounded)
    let settled = false
    const isPrevSeed = (seedHex) => {
      const buf = b4a.from(seedHex, 'hex')
      const same = Boolean(prevSeedBuf) && b4a.equals(buf, prevSeedBuf)
      sodium.sodium_memzero(buf)
      return same
    }
    const openPrevSeed = () => {
      currentSeedHex = prevSeedBuf ? b4a.toString(prevSeedBuf, 'hex') : ''
      idVault = currentSeedHex ? deriveIdentityFromSeed(currentSeedHex) : null
    }
    const cleanup = () => {
      if (prevSeedBuf) sodium.sodium_memzero(prevSeedBuf)
      if (prevRawFile) sodium.sodium_memzero(prevRawFile)
      if (prevVaultRaw) sodium.sodium_memzero(prevVaultRaw)
    }
    const link = {
      commit() {
        if (settled) return
        settled = true
        try {
          // A setup that could not empty identity.json left the old seed there. A rollback needed it until now.
          if (vaultStatus().seedOnDisk && !dirty && !isPrevSeed(currentSeedHex)) {
            emptyReadableSeed(isPrevSeed)
          }
        } catch (err) {
          logger.warn('[vault] the old seed stays in identity.json:', err?.message || err)
        } finally {
          cleanup()
        }
      },
      rollback() {
        if (settled) return
        settled = true
        let unflushed = null
        // Runs one step. When its file is in place but not flushed, the rollback goes on and throws at the end.
        const step = (run) => {
          try {
            run()
          } catch (err) {
            if (!err.replaced) throw err
            unflushed ||= err
          }
        }
        try {
          idVault?.zeroize()
          idVault = null
          foundedKey = prevFounded
          formerFounded = prevFormerFounded
          const lockedNow = vault.isLocked()
          if (lockedNow) {
            if (prevVaultRaw) {
              step(() => restoreStateFile(vaultFile, prevVaultRaw))
              vault = createVaultManager(storage)
            }
            currentSeedHex = ''
            accessKeys.clear()
          } else {
            openPrevSeed()
            if (vault.isConfigured()) step(saveIdentity)
          }
          step(() => restoreStateFile(identityFile, prevRawFile))
          seedReadable = prevSeedReadable
          // A vault made during the switch can hold the only other copy of the seed: it goes after identity.json is
          // surely back.
          if (lockedNow && !prevVaultRaw && !unflushed) {
            step(() => restoreStateFile(vaultFile, null))
            vault = createVaultManager(storage)
            openPrevSeed()
            loadAccessMap(prevAccessKeys)
          }
          dirty = Boolean(unflushed)
          onUpdate?.()
          if (unflushed) throw unflushed
        } finally {
          cleanup()
        }
      }
    }
    try {
      switchMasterSeed(seedHex)
    } catch (err) {
      link.rollback()
      throw err
    }
    return link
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
    return Boolean(guest && !currentSeedHex && !vault.isConfigured())
  }

  // The 12-word recovery phrase is shown strictly once at generation and never retained or revealed again.
  function vaultIdentityFields() {
    return {
      guest: isGuest(),
      mnemonicSet: Boolean(currentSeedHex || vault.isConfigured()),
      vaultConfigured: vault.isConfigured(),
      vaultLocked: vault.isLocked()
    }
  }

  return {
    get idVault() {
      return idVault
    },
    isGuest,
    ensureVault,
    ensureVaultPersisted,
    beginSeedSwitch,
    foundedKey: () => foundedKey,
    formerFoundedKeys: () => [...formerFounded],
    markFounded: (key) => {
      if (foundedKey === key) return
      if (foundedKey) formerFounded.add(foundedKey)
      formerFounded.delete(key)
      foundedKey = key
      dirty = true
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
    sealedPendingRevision: () => vault.pendingRevision(),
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
