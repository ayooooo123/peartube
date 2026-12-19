import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { readJsonState, writeJsonState } from '../state-file.js'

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
  'accessKeys'
])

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
export function openIdentityFolder(storage, vault, validate) {
  const format = assertStorageFormat(storage)
  const identityFile = join(storage, 'identity.json')
  let saved
  try {
    saved = readJsonState(identityFile, { onMissing: () => ({}), quarantine: false, validate })
  } catch (err) {
    throw identityUnreadable(`cannot read ${identityFile} (${err?.message || err})`, err)
  }
  if (!vault.isConfigured() && existsSync(vault.vaultFile)) {
    throw identityUnreadable(`cannot read ${vault.vaultFile}`)
  }
  const extraFields = Object.fromEntries(
    Object.entries(saved).filter(([k]) => !IDENTITY_FIELDS.has(k))
  )
  return { format, saved, extraFields }
}

// The seed parsed from an unlocked vault payload. No seed this engine reads means a newer engine's payload: the vault
// locks again and nothing mints a seed over it.
export function requireVaultSeed(vault, seed) {
  if (seed) return seed
  vault.lock()
  throw identityUnreadable(`${vault.vaultFile} holds no identity this engine can read`)
}

// Creates the storage folder (0700) when missing and refuses one a newer engine wrote, before anything writes there.
export function openStorageFolder(storage) {
  mkdirSync(storage, { recursive: true, mode: 0o700 })
  return assertStorageFormat(storage)
}

// Records this engine's format once the folder opened; the marker only ever moves forward.
export function markStorageFormat(storage, folderFormat) {
  if (folderFormat >= STORAGE_FORMAT) return
  writeJsonState(join(storage, STORAGE_FORMAT_FILE), { format: STORAGE_FORMAT }, { mode: 0o600 })
}
