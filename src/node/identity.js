import b4a from 'b4a'
import sodium from 'sodium-native'
import { join } from 'node:path'
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import {
  deriveIdentityFromSeed,
  formatAccessUri,
  generateMnemonic,
  mnemonicToMasterSeed,
  normalizeMnemonic,
  validateMnemonic
} from '../mnemonic.js'
import { HEX64 } from '../protocol.js'
import { writeJsonState } from '../state-file.js'
import { createVaultManager } from '../vault.js'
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

const isRecord = (obj) => obj !== null && typeof obj === 'object' && !Array.isArray(obj)
const validPasses = (keys) =>
  isRecord(keys) &&
  Object.values(keys).every((v) => typeof v === 'string' && HEX64.test(v.trim().toLowerCase()))

function validatePersistedIdentity(val) {
  if (!isRecord(val)) return false
  if (val.masterSeed !== undefined) {
    if (typeof val.masterSeed !== 'string') return false
    const clean = val.masterSeed.trim().toLowerCase()
    if (clean && !HEX64.test(clean)) return false
  }
  if (val.mnemonic !== undefined) {
    if (typeof val.mnemonic !== 'string') return false
    const clean = normalizeMnemonic(val.mnemonic)
    if (clean && !validateMnemonic(clean)) return false
  }
  if (val.founded !== undefined) {
    if (typeof val.founded !== 'string') return false
    const clean = val.founded.trim().toLowerCase()
    if (clean && !HEX64.test(clean)) return false
  }
  if (val.formerFounded !== undefined) {
    if (!Array.isArray(val.formerFounded)) return false
    if (!val.formerFounded.every((k) => typeof k === 'string' && HEX64.test(k))) return false
  }
  if (val.accessKeys !== undefined && !validPasses(val.accessKeys)) return false
  const parked = val.accessByAccount
  if (parked === undefined) return true
  return isRecord(parked) && Object.entries(parked).every(([id, keys]) => HEX64.test(id) && validPasses(keys))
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
  const subscribe = (listeners) => (fn) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }

  // Refuses a folder a newer engine wrote, or an identity it cannot read, before anything here writes.
  // No closure may read `saved`: it would keep the plaintext seeds in memory after the vault enrolls and locks.
  const folder = openIdentityFolder(storage, vault, validatePersistedIdentity)
  const { format, saved, extraFields } = folder

  const accessKeys = new Map()
  // Only the active account's passes are visible to the blob reader. Keep
  // inactive passes in the same private identity file or encrypted payload.
  let parked = new Map()
  const passes = () => ({
    accessKeys: Object.fromEntries(accessKeys),
    ...(parked.size ? { accessByAccount: Object.fromEntries(parked) } : {})
  })
  function loadPasses(payload) {
    parked = new Map(Object.entries(payload.accessByAccount || {}))
    loadAccessMap(payload.accessKeys)
  }
  function changeOwner(from, to) {
    if (from === to) return
    if (from && accessKeys.size) parked.set(from, Object.fromEntries(accessKeys))
    loadAccessMap(parked.get(to))
    parked.delete(to)
  }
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

  if (vault.isConfigured()) {
    if (vaultKey) {
      try {
        const unlocked = vault.unlock({ vmkHex: vaultKey })
        currentSeedHex = requireVaultSeed(vault, parseOptionalSeed(unlocked, false))
        idVault = deriveIdentityFromSeed(currentSeedHex)
        loadAccessMap(unlocked.accessKeys)
        // Auto-migrate legacy vault payloads that still contained plaintext `mnemonic`.
        if (unlocked.mnemonic) dirty = true
      } catch (err) {
        // A vault this engine cannot read is refused, never skipped like a wrong key.
        if (!bestEffortVaultKey || err.code === 'IDENTITY_UNREADABLE') throw err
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

  function writePlaintextIdentity(payload) {
    writeJsonState(identityFile, { ...payload, ...extraFields }, { mode: 0o600 })
  }

  // Throws when identity.json or vault.enc cannot be written: a seed or pass the caller believes is saved must be.
  function saveIdentity() {
    if (vault.isConfigured()) {
      if (vault.isLocked()) throw new Error('Vault is locked')
      vault.saveUnlocked(
        { masterSeed: currentSeedHex || '', ...passes() },
        {
          channelKey: idVault?.channelKey || vault.metadata()?.channelKey || '',
          ownerPublicKey: idVault?.ownerPublicKey || vault.metadata()?.ownerPublicKey || '',
          founded: foundedKey || '',
          sealPublicKey: idVault?.sealPublicKey || vault.metadata()?.sealPublicKey || ''
        }
      )
      writePlaintextIdentity({ masterSeed: '', ...founderRecord(), accessKeys: {} })
      dirty = false
      return
    }
    const payload = {
      masterSeed: currentSeedHex || '',
      ...founderRecord(),
      ...passes()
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

  function resolveSetupSlot(opts) {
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

  function setupVault(opts = {}) {
    if (vault.isLocked()) throw new Error('Unlock the existing vault before changing it')
    if (!idVault) ensureVault()
    const slot = resolveSetupSlot(opts)
    const res = vault.setup({
      payload: { masterSeed: currentSeedHex || '', ...passes() },
      metadata: {
        channelKey: idVault?.channelKey || '',
        ownerPublicKey: idVault?.ownerPublicKey || '',
        founded: foundedKey || '',
        sealPublicKey: idVault?.sealPublicKey || ''
      },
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
    parked.clear()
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

  function switchMasterSeed(seedHex) {
    if (vault.isLocked()) throw new Error('Vault is locked')
    const cleanSeed = parseOptionalSeed({ masterSeed: seedHex }, true)
    if (idVault && cleanSeed === currentSeedHex) {
      if (dirty) saveIdentity()
      return idVault
    }
    const nextVault = deriveIdentityFromSeed(cleanSeed)
    const before = { currentSeedHex, idVault }
    changeOwner(idVault?.channelKey, nextVault.channelKey)
    currentSeedHex = cleanSeed
    idVault = nextVault
    try {
      saveIdentity()
    } catch (err) {
      ;({ currentSeedHex, idVault } = before)
      changeOwner(nextVault.channelKey, idVault?.channelKey)
      nextVault.zeroize()
      throw err
    }
    if (before.idVault && before.idVault !== nextVault) before.idVault.zeroize()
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
    const prevPasses = passes()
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
            parked.clear()
          } else {
            loadPasses(prevPasses)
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

  const isGuest = () => Boolean(guest && !currentSeedHex && !vault.isConfigured())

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
    vaultStatus: () => vault.status(),
    setupVault,
    unlockVault,
    lockVault,
    addVaultSlot,
    removeVaultSlot,
    sealPending: (record) => vault.sealPending(record, idVault?.sealPublicKey || ''),
    readSealedPending: () =>
      idVault ? vault.readSealedPending(idVault.sealKeyPair, { pruneUnreadable: true }) : [],
    clearSealedPending: (lines) => vault.clearSealedPending(lines),
    sealedPendingRevision: () => vault.pendingRevision(),
    onVaultLock: subscribe(lockListeners),
    onVaultUnlock: subscribe(unlockListeners),
    onVaultSetup: subscribe(setupListeners),
    accessKeys,
    saveIdentity,
    switchMasterSeed,
    switchMnemonic,
    addAccessKey,
    epochAccess,
    vaultIdentityFields
  }
}
