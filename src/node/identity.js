import b4a from 'b4a'
import sodium from 'sodium-native'
import { join } from 'node:path'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { deriveIdentityFromSeed, formatAccessUri, generateMnemonic } from '../mnemonic.js'
import { HEX64 } from '../protocol.js'
import { readJsonState, writeJsonState } from '../state-file.js'
import { createVaultManager, resolveSetupSlot } from '../vault.js'
import {
  accountError,
  channelOfSeed,
  createSavedAccount,
  createSettingsAccount
} from './saved-account.js'
import { parseOptionalSeed, seedHexFromMnemonic } from './seed-input.js'
import {
  markStorageFormat,
  openIdentityFolder,
  requireVaultSeed,
  storageError
} from './storage-format.js'
import { logger } from '#logger'

export function createIdentity({
  storage,
  mnemonic: mnemonicOpt = null,
  masterSeed: masterSeedOpt = null,
  vaultKey = null,
  bestEffortVaultKey = false,
  guest = false,
  // The person asked for this account: only then does a start change the saved one.
  replaceAccount = false,
  found = false,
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
  // The channel of a seed that this device made and has not founded yet: only such a seed is known to have no other
  // device. Saved, because a guest makes its seed in one start and founds the channel in the next. An engine that does
  // not know the field keeps it when it founds the channel.
  let newChannel = saved.newChannel === foundedKey ? '' : String(saved.newChannel || '')
  // The channel of an account that this engine made by itself and nobody used yet: Create may replace only that one.
  // A vault never holds it, and once cleared it never comes back.
  let autoAccount = vault.isConfigured() ? '' : String(saved.autoAccount || '')
  const founderRecord = () => ({
    founded: foundedKey || '',
    formerFounded: [...formerFounded],
    ...(newChannel ? { newChannel } : {}),
    ...(autoAccount ? { autoAccount } : {})
  })
  let dirty = false
  // The seed this folder held before the start options replaced it.
  let heldSeed = ''
  const account = createSavedAccount(storage, vaultMeta ? vaultMeta.account : saved)
  const sealedFields = () => ({
    masterSeed: currentSeedHex || '',
    ...account.seedFields(),
    accessKeys: Object.fromEntries(accessKeys)
  })
  // The seed of the words in the settings; closures keep only its public channel.
  const words = parseOptionalSeed({ masterSeed: masterSeedOpt, mnemonic: mnemonicOpt }, true)
  const wordsChannel = words && channelOfSeed(words)
  const settingsAccount = createSettingsAccount({
    storage,
    account,
    wordsChannel,
    current: () => ({
      vault,
      dirty,
      open: idVault?.channelKey || '',
      own: idVault?.channelKey || vault.metadata()?.channelKey || ''
    }),
    markDirty: () => (dirty = true)
  })
  const vaultFields = () => ({
    account: account.channelFields(),
    channelKey: idVault?.channelKey || vault.metadata()?.channelKey || '',
    ownerPublicKey: idVault?.ownerPublicKey || vault.metadata()?.ownerPublicKey || '',
    founded: foundedKey || '',
    sealPublicKey: idVault?.sealPublicKey || vault.metadata()?.sealPublicKey || ''
  })

  if (vault.isConfigured()) {
    if (vaultKey) {
      try {
        const unlocked = vault.unlock({ vmkHex: vaultKey })
        currentSeedHex = requireVaultSeed(vault, parseOptionalSeed(unlocked, false))
        idVault = deriveIdentityFromSeed(currentSeedHex)
        heldSeed = currentSeedHex
        loadAccessMap(unlocked.accessKeys)
        account.loadSeeds(unlocked.previousSeeds)
        // Auto-migrate legacy vault payloads that still contained plaintext `mnemonic`, and drop the plain copies of
        // a vault setup that was cut off.
        if (unlocked.mnemonic || saved.masterSeed || saved.previousSeeds) dirty = true
      } catch (err) {
        // A vault this engine cannot read is refused, never skipped like a wrong key.
        if (!bestEffortVaultKey || err.code === 'IDENTITY_UNREADABLE') throw err
      }
    }
  } else {
    loadAccessMap(saved.accessKeys)
    account.loadSeeds(saved.previousSeeds)
    heldSeed = parseOptionalSeed(saved, false)
    currentSeedHex = heldSeed || words
    idVault = currentSeedHex ? deriveIdentityFromSeed(currentSeedHex) : null
    const savedSeed = parseOptionalSeed({ masterSeed: saved.masterSeed }, false)
    // Mark dirty when adopting a new seed OR migrating away from a legacy saved `mnemonic`.
    dirty = Boolean(
      (currentSeedHex && currentSeedHex !== savedSeed) || (saved.mnemonic && currentSeedHex)
    )
  }
  // Refused before anything is written: the person would hold words that open nothing.
  const otherAccount = Boolean(words) && words !== currentSeedHex
  const replaces = otherAccount && (found || replaceAccount)
  if (replaces && vault.isLocked()) {
    throw accountError('vault_locked', 'Vault is locked; nothing was changed')
  }
  const unused = Boolean(autoAccount) && autoAccount === idVault?.channelKey
  if (replaces && !replaceAccount && !unused) {
    throw accountError('ACCOUNT_EXISTS', 'this device already has an account; nothing was changed')
  }
  // The words of this start are not on disk yet: the open must save them or fail.
  let wordsUnsaved = Boolean(words) && words !== heldSeed && (replaces || !otherAccount)
  // "Create channel" counts only for the words of this start, and only when they are new to this folder: sent again,
  // or on a linked device, which holds the same words, it founds nothing.
  if (found && wordsUnsaved && wordsChannel !== foundedKey) newChannel = wordsChannel
  markStorageFormat(storage, format)
  // Before any store opens: after a kill, the next start would make another account in silence.
  if (replaces) switchMasterSeed(words)
  else if (wordsUnsaved && folder.noAccount) saveIdentity()
  else if (wordsUnsaved && folder.storeOnly) {
    logger.warn(
      'storage folder holds a store without an identity; the words are saved once it opens'
    )
  }

  function writePlaintextIdentity(payload) {
    writeJsonState(identityFile, { ...payload, ...extraFields }, { mode: 0o600 })
  }

  function readSavedSeed() {
    if (!vault.isConfigured()) {
      return readJsonState(identityFile, { onMissing: () => ({}), quarantine: false }).masterSeed
    }
    const { nonce, ct } = readJsonState(vault.vaultFile, {
      onMissing: () => ({}),
      quarantine: false
    })
    return vault.decryptPayload(nonce, ct)?.masterSeed
  }

  // Throws when identity.json or vault.enc cannot be written: a seed or pass the caller believes is saved must be.
  function saveIdentity() {
    writeIdentity()
    if (!wordsUnsaved) return
    if (readSavedSeed() !== currentSeedHex) {
      throw storageError('WORDS_NOT_SAVED', 'the recovery words did not reach the disk')
    }
    wordsUnsaved = false
  }

  function writeIdentity() {
    if (vault.isConfigured()) {
      if (vault.isLocked()) throw new Error('Vault is locked')
      // The founder record first: after a kill between the two files, a new seed without its mark founds nothing.
      writePlaintextIdentity({ masterSeed: '', ...founderRecord(), accessKeys: {} })
      vault.saveUnlocked(sealedFields(), vaultFields())
      dirty = false
      return
    }
    writePlaintextIdentity({
      masterSeed: '',
      ...founderRecord(),
      ...account.channelFields(),
      ...sealedFields()
    })
    dirty = false
  }

  function ensureVault() {
    if (vault.isLocked()) return null
    if (!idVault) {
      currentSeedHex = seedHexFromMnemonic(generateMnemonic(12))
      idVault = deriveIdentityFromSeed(currentSeedHex)
      newChannel = idVault.channelKey
      autoAccount = idVault.channelKey
      dirty = true
    }
    return idVault
  }

  // Called before the first use of the account: a record, a pairing answer with the seed, a reveal of the words.
  // Throws when the change cannot be saved, and the caller must then not go on.
  function markAccountUsed() {
    if (!autoAccount) return
    const before = autoAccount
    autoAccount = ''
    try {
      saveIdentity()
    } catch (err) {
      autoAccount = before
      throw err
    }
  }

  function setupVault(opts = {}) {
    if (vault.isLocked()) throw new Error('Unlock the existing vault before changing it')
    if (!idVault) ensureVault()
    const slot = resolveSetupSlot(opts)
    markAccountUsed()
    const res = vault.setup({
      payload: sealedFields(),
      metadata: vaultFields(),
      vmkHex: opts.vmkHex || '',
      slot
    })
    writePlaintextIdentity({ masterSeed: '', ...founderRecord(), accessKeys: {} })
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
    const nextSeed = requireVaultSeed(vault, parseOptionalSeed(payload, false))
    if (idVault) idVault.zeroize()
    currentSeedHex = nextSeed
    idVault = deriveIdentityFromSeed(currentSeedHex)
    loadAccessMap(payload.accessKeys)
    account.loadSeeds(payload.previousSeeds)
    // Silently migrate legacy vault.enc payloads that stored `mnemonic` to `masterSeed`-only on unlock.
    if (payload.mnemonic) {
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
    currentSeedHex = ''
    accessKeys.clear()
    account.loadSeeds([])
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
    if (idVault && cleanSeed === currentSeedHex) {
      if (dirty) saveIdentity()
      return idVault
    }
    const nextVault = deriveIdentityFromSeed(cleanSeed)
    const before = { currentSeedHex, idVault, autoAccount }
    const undoAccount = account.snapshot()
    if (currentSeedHex) account.replace(currentSeedHex, cleanSeed)
    currentSeedHex = cleanSeed
    idVault = nextVault
    autoAccount = ''
    try {
      saveIdentity()
    } catch (err) {
      ;({ currentSeedHex, idVault, autoAccount } = before)
      undoAccount()
      nextVault.zeroize()
      throw err
    }
    if (before.idVault && before.idVault !== nextVault) before.idVault.zeroize()
    return nextVault
  }

  function switchMnemonic(phrase) {
    return switchMasterSeed(parseOptionalSeed({ mnemonic: phrase }, true))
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
    markAccountUsed()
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

  function beginSeedSwitch() {
    if (vault.isLocked()) {
      throw Object.assign(new Error('vault_locked'), { code: 'vault_locked', status: 423 })
    }
    const hadFile = existsSync(identityFile)
    const prevRawFile = hadFile ? readFileSync(identityFile) : null
    const vaultFile = vault.vaultFile
    const hadVaultFile = existsSync(vaultFile)
    const prevVaultRaw = hadVaultFile ? readFileSync(vaultFile) : null
    const prevSeedBuf = currentSeedHex ? b4a.from(currentSeedHex, 'hex') : null
    const prevFounded = foundedKey
    const prevFormerFounded = new Set(formerFounded)
    const prevAutoAccount = autoAccount
    const undoAccount = account.snapshot()
    let settled = false
    const cleanup = () => {
      if (prevSeedBuf) sodium.sodium_memzero(prevSeedBuf)
      if (prevRawFile) sodium.sodium_memzero(prevRawFile)
      if (prevVaultRaw) sodium.sodium_memzero(prevVaultRaw)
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
          if (idVault) {
            idVault.zeroize()
            idVault = null
          }
          foundedKey = prevFounded
          formerFounded = prevFormerFounded
          autoAccount = prevAutoAccount
          undoAccount()
          const lockedNow = vault.isLocked()
          if (lockedNow) {
            // Restore the encrypted vault.enc bytes on disk and reload the vault manager in locked state.
            if (hadVaultFile && prevVaultRaw) {
              writeFileSync(vaultFile + '.tmp', prevVaultRaw, { mode: 0o600 })
              renameSync(vaultFile + '.tmp', vaultFile)
            } else if (!hadVaultFile) {
              try {
                unlinkSync(vaultFile)
                // ast-grep-ignore: js-no-empty-catch -- vault.enc may not exist if rolled back before setup
              } catch {}
            }
            vault = createVaultManager(storage)
            currentSeedHex = ''
            idVault = null
            accessKeys.clear()
          } else {
            currentSeedHex = prevSeedBuf ? b4a.toString(prevSeedBuf, 'hex') : ''
            idVault = currentSeedHex ? deriveIdentityFromSeed(currentSeedHex) : null
            if (vault.isConfigured()) saveIdentity()
          }
          if (hadFile && prevRawFile) {
            writeFileSync(identityFile + '.tmp', prevRawFile, { mode: 0o600 })
            renameSync(identityFile + '.tmp', identityFile)
          } else if (!hadFile) {
            try {
              unlinkSync(identityFile)
              // ast-grep-ignore: js-no-empty-catch -- identity.json may not exist if rolled back before write
            } catch {}
          }
          dirty = false
          onUpdate?.()
        } finally {
          cleanup()
        }
      }
    }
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
      vaultLocked: vault.isLocked(),
      previousAccounts: account.previous(),
      ...settingsAccount.accountStatus()
    }
  }

  return {
    get idVault() {
      return idVault
    },
    isGuest,
    ...settingsAccount,
    ensureVault,
    markAccountUsed,
    ensureVaultPersisted,
    seedIsNew: () => Boolean(newChannel) && idVault?.channelKey === newChannel,
    beginSeedSwitch,
    foundedKey: () => foundedKey,
    formerFoundedKeys: () => [...formerFounded],
    markFounded: (key) => {
      if (newChannel === key) {
        newChannel = ''
        dirty = true
      }
      if (foundedKey === key) return
      if (foundedKey) formerFounded.add(foundedKey)
      formerFounded.delete(key)
      foundedKey = key
      dirty = true
    },
    isDirty: () => dirty,
    wordsUnsaved: () => wordsUnsaved,
    isVaultConfigured: () => vault.isConfigured(),
    isVaultLocked: () => vault.isLocked(),
    reopenVaultKey: () => vault.exportVmkHex(),
    encryptAtRest: (payload) => vault.encryptPayload(payload),
    decryptAtRest: (envelope) =>
      envelope && typeof envelope === 'object'
        ? vault.decryptPayload(envelope.nonce, envelope.ct)
        : null,
    vaultMetadata: () => vault.metadata(),
    vaultStatus: () => vault.status(),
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
