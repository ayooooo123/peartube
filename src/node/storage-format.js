import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { normalizeMnemonic, validateMnemonic } from '../mnemonic.js'
import { HEX64 } from '../protocol.js'
import { readJsonState, writeJsonState } from '../state-file.js'
import { logger } from '#logger'

// The newest storage-folder format this engine reads and writes. Bump it with any change an older engine would
// misread (an identity field it would mint over, a store it cannot open). The Rust engine has the same constant;
// test/fixtures/storage-format.json pins both.
export const STORAGE_FORMAT = 1
export const STORAGE_FORMAT_FILE = 'storage-format.json'

export function storageError(code, message, fields = {}) {
  return Object.assign(new Error(`${code}: ${message}`), { code, ...fields })
}

function validMarker(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    Number.isSafeInteger(val.format) &&
    val.format >= 1
  )
}

// The newest format the folder was written with (0: no marker, a folder from before markers), or a throw when this
// engine is older than the folder. Writes nothing.
export function assertStorageFormat(storage) {
  const file = join(storage, STORAGE_FORMAT_FILE)
  let marker
  try {
    marker = readJsonState(file, {
      onMissing: () => null,
      quarantine: false,
      validate: validMarker
    })
  } catch (err) {
    throw storageError(
      'STORAGE_FORMAT_UNREADABLE',
      `cannot read ${file} (${err?.message || err}); refusing to open the storage folder`,
      { cause: err }
    )
  }
  const folderFormat = marker ? marker.format : 0
  if (folderFormat > STORAGE_FORMAT) {
    throw storageError(
      'STORAGE_FORMAT_TOO_NEW',
      `the storage folder was written with format ${folderFormat}, and this engine reads up to format ${STORAGE_FORMAT}; update PearTube to open it`,
      { folderFormat, engineFormat: STORAGE_FORMAT }
    )
  }
  return folderFormat
}

// The identity.json fields this engine reads. Any other field belongs to a newer engine and is written back as found.
const IDENTITY_FIELDS = new Set([
  'masterSeed',
  'mnemonic',
  'founded',
  'formerFounded',
  'newChannel',
  'autoAccount',
  'openChannel',
  'leftChannels',
  'previousSeeds',
  'accessKeys'
])
function validIdentity(val) {
  if (val === null || typeof val !== 'object' || Array.isArray(val)) return false
  const { masterSeed, mnemonic, founded, formerFounded, newChannel, accessKeys } = val
  const hexOrEmpty = (v) =>
    typeof v === 'string' && (!v.trim() || HEX64.test(v.trim().toLowerCase()))
  if (masterSeed !== undefined && !hexOrEmpty(masterSeed)) return false
  if (mnemonic !== undefined) {
    if (typeof mnemonic !== 'string') return false
    const clean = normalizeMnemonic(mnemonic)
    if (clean && !validateMnemonic(clean)) return false
  }
  if (founded !== undefined && !hexOrEmpty(founded)) return false
  if (formerFounded !== undefined) {
    if (!Array.isArray(formerFounded)) return false
    if (!formerFounded.every((k) => typeof k === 'string' && HEX64.test(k))) return false
  }
  if (newChannel !== undefined && !(typeof newChannel === 'string' && HEX64.test(newChannel))) {
    return false
  }
  const { autoAccount = '', openChannel = '', leftChannels = [], previousSeeds = [] } = val
  if (!hexOrEmpty(autoAccount) || !hexOrEmpty(openChannel)) return false
  if (!Array.isArray(leftChannels) || !Array.isArray(previousSeeds)) return false
  if (![...leftChannels, ...previousSeeds].every((v) => typeof v === 'string' && HEX64.test(v)))
    return false
  if (accessKeys === undefined) return true
  if (accessKeys === null || typeof accessKeys !== 'object' || Array.isArray(accessKeys))
    return false
  return Object.values(accessKeys).every(
    (v) => typeof v === 'string' && HEX64.test(v.trim().toLowerCase())
  )
}
// The vault.enc payload fields this engine reads, likewise.
export const VAULT_PAYLOAD_FIELDS = new Set([
  'masterSeed',
  'mnemonic',
  'previousSeeds',
  'accessKeys'
])

// True when this engine reads the folder's own format; a folder it cannot read (a newer engine's, or an unreadable
// marker) is logged and left as found by the caller.
export function readsStorageFormat(storage) {
  try {
    assertStorageFormat(storage)
    return true
  } catch (err) {
    logger.warn('storage folder kept as found:', err?.message || err)
    return false
  }
}

// The fields of a saved record that this engine does not read: a newer engine's, to write back as found. A new object,
// so holding it never holds the record (and the seeds and access keys beside these fields).
export function unknownFields(record, known) {
  return Object.fromEntries(Object.entries(record || {}).filter(([k]) => !known.has(k)))
}

function identityUnreadable(detail, cause) {
  const fields = cause ? { cause } : {}
  return storageError(
    'IDENTITY_UNREADABLE',
    `${detail}; refusing to create a new identity beside it`,
    fields
  )
}

// The folder format, identity.json as found, and the fields this engine does not read. A folder a newer engine wrote,
// or an identity.json or vault.enc this engine cannot read, stays as it is, byte for byte: the open throws and mints
// nothing.
export function openIdentityFolder(storage, vault) {
  const format = assertStorageFormat(storage)
  const identityFile = join(storage, 'identity.json')
  let saved
  let missing = false
  try {
    saved = readJsonState(identityFile, {
      onMissing: () => {
        missing = true
        return {}
      },
      quarantine: false,
      validate: validIdentity
    })
  } catch (err) {
    throw identityUnreadable(`cannot read ${identityFile} (${err?.message || err})`, err)
  }
  if (!vault.isConfigured() && existsSync(vault.vaultFile)) {
    throw identityUnreadable(`cannot read ${vault.vaultFile}`)
  }
  // `noAccount`: certain that no account was ever here. A store without an identity can be what is left of one.
  const noIdentity = missing && !vault.isConfigured()
  const hasStore = ['corestore', 'account-store'].some((name) => existsSync(join(storage, name)))
  return {
    format,
    saved,
    extraFields: unknownFields(saved, IDENTITY_FIELDS),
    noAccount: noIdentity && !hasStore,
    storeOnly: noIdentity && hasStore
  }
}

// The seed parsed from an unlocked vault payload. No seed this engine reads means a newer engine's payload: the vault
// locks again and nothing mints a seed over it.
export function requireVaultSeed(vault, seed) {
  if (seed) return seed
  vault.lock()
  throw identityUnreadable(`${vault.vaultFile} holds no identity this engine can read`)
}

// The one way into a storage folder, and the first step of every open: a worklet start (phone, desktop, TV), the TV
// receiver's node, the cast controller and the relay. A folder a newer engine wrote is refused before anything writes
// in it. Only then does `prepare` run (a start moving an old store in, a TV freeing disk), and the folder is created
// (0700) when missing.
export function openStorageFolder(storage, prepare = null) {
  assertStorageFormat(storage)
  prepare?.()
  mkdirSync(storage, { recursive: true, mode: 0o700 })
}

// Records this engine's format once the folder opened; the marker only ever moves forward.
export function markStorageFormat(storage, folderFormat) {
  if (folderFormat >= STORAGE_FORMAT) return
  writeJsonState(join(storage, STORAGE_FORMAT_FILE), { format: STORAGE_FORMAT }, { mode: 0o600 })
}
