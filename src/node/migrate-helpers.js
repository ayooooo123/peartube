import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'streamx'
import { HEX48 } from '../crypto-primitives.js'
import { normalizeMnemonic, validateMnemonic } from '../mnemonic.js'
import { seedHexFromMnemonic } from './identity.js'
import { HEX64, str } from '../protocol.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'
import { logger } from '#logger'

const VAULT_VERSION = 1
// 3: the marker also exists while a copy is unfinished, and a finished one can name titles it could not copy.
const MIGRATION_MARKER_VERSION = 3

function isValidOptionalFounded(val) {
  if (val === undefined || val === '') return true
  if (typeof val !== 'string') return false
  return HEX64.test(val.trim().toLowerCase())
}

// Channels founded before `founded` replaced them. A malformed list keeps the folder, as a malformed `founded` does.
function isValidOptionalFormerFounded(val) {
  return val === undefined || (Array.isArray(val) && val.every((k) => str(k, HEX64)))
}

function isValidIdentityForDiscovery(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    isValidOptionalFounded(val.founded) &&
    isValidOptionalFormerFounded(val.formerFounded)
  )
}

function isValidVaultForDiscovery(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    val.v === VAULT_VERSION &&
    typeof val.nonce === 'string' &&
    HEX48.test(val.nonce.trim().toLowerCase()) &&
    typeof val.ct === 'string' &&
    val.ct.length > 0 &&
    isValidOptionalFounded(val.founded)
  )
}

export const WORKLET_READ_STORAGE_OPTS = {
  writeBufferSize: 4 * 1024 * 1024,
  maxOpenFiles: 16,
  maxBackgroundJobs: 2,
  maxFileOpeningThreads: 2,
  blockCache: false,
  tableCacheIndexAndFilterBlocks: false,
  topLevelIndexPinningTier: 0,
  partitionPinningTier: 0,
  unpartitionedPinningTier: 0,
  optimizeFiltersForMemory: true,
  treeCache: { maxSize: 128 }
}

// Reads the account a legacy store folder belonged to: its founded channel and, when saved in plaintext, its
// master seed (or the seed of the recovery phrase that older builds saved). A vaulted folder keeps the seed
// encrypted, so `seed` stays '', and `channelKey` comes from the vault header instead.
export function readLegacyIdentity(dir) {
  let founded = ''
  let formerFounded = []
  let channelKey = ''
  let seed = ''
  const errors = []
  try {
    const raw = readJsonState(join(dir, 'identity.json'), {
      onMissing: () => null,
      quarantine: false,
      validate: isValidIdentityForDiscovery
    })
    if (typeof raw?.founded === 'string' && raw.founded.trim()) {
      founded = raw.founded.trim().toLowerCase()
    }
    if (raw?.formerFounded) formerFounded = raw.formerFounded
    const rawSeed = typeof raw?.masterSeed === 'string' ? raw.masterSeed.trim().toLowerCase() : ''
    const phrase = typeof raw?.mnemonic === 'string' ? normalizeMnemonic(raw.mnemonic) : ''
    if (HEX64.test(rawSeed)) seed = rawSeed
    else if (phrase && validateMnemonic(phrase)) seed = seedHexFromMnemonic(phrase)
    else if (phrase) errors.push('legacy identity.json holds a recovery phrase that is not valid')
  } catch (err) {
    errors.push(`legacy identity.json read failed: ${err?.message || err}`)
  }
  try {
    const rawVault = readJsonState(join(dir, 'vault.enc'), {
      onMissing: () => null,
      quarantine: false,
      validate: isValidVaultForDiscovery
    })
    if (!founded && typeof rawVault?.founded === 'string' && rawVault.founded.trim()) {
      founded = rawVault.founded.trim().toLowerCase()
    }
    const rawKey =
      typeof rawVault?.channelKey === 'string' ? rawVault.channelKey.trim().toLowerCase() : ''
    if (HEX64.test(rawKey)) channelKey = rawKey
  } catch (err) {
    errors.push(`legacy vault.enc read failed: ${err?.message || err}`)
  }
  return { founded, formerFounded, channelKey, seed, errors }
}

// What the copy of an old folder into the channel `to` has done, saved in that folder. `result` is set once the copy
// has finished: the folder is then never scanned again. Until then `titles` holds the fingerprint of every title that
// is or was in the library, so one that the user deletes is not copied back. `follows`: its Discover follows were
// imported. A damaged marker, or one that does not prove a finished copy (unversioned markers and older native
// version 2 markers were also written after incomplete copies), means a new scan.
export function readMarker(dir, to) {
  const marker = {
    path: join(dir, `.migrated-to-${to.slice(0, 16)}`),
    to,
    result: null,
    titles: new Set(),
    follows: false
  }
  let saved = null
  try {
    saved = readJsonState(marker.path, { quarantine: false })
  } catch (err) {
    logger.warn('migration marker read failed; rescanning:', err?.message || err)
    clearStateFileBlock(marker.path)
  }
  if (saved?.to !== to) return marker
  const { version, copied = 0, locked = 0, unmigrated, missing = [] } = saved
  const current = version === MIGRATION_MARKER_VERSION
  if (
    current
      ? Number.isSafeInteger(unmigrated) && unmigrated >= 0
      : version === 2 && unmigrated === 0
  ) {
    marker.result = { copied, locked, unmigrated, missing }
  } else if (current && Array.isArray(saved.titles)) {
    marker.titles = new Set(saved.titles)
  }
  marker.follows = current && saved.follows === true
  return marker
}

export function saveMarker({ path, to, result, titles, follows }) {
  writeJsonState(
    path,
    {
      version: MIGRATION_MARKER_VERSION,
      to,
      at: Date.now(),
      ...(result || { titles: [...titles] }),
      ...(follows ? { follows } : {})
    },
    { mode: 0o600 }
  )
}

// The same history as the marker, kept beside the active store. The marker lives in the old folder, which can refuse
// the write; this copy is then what stops a later start from copying a deleted title back, or from importing a
// folder's follows again after the user unfollowed a creator. Only written when the marker write failed.
const RECLAIM_HISTORY_FILE = '.reclaim-history.json'

export function readReclaimHistory(storageDir, to) {
  const empty = { titles: new Set(), follows: new Set() }
  const path = join(storageDir, RECLAIM_HISTORY_FILE)
  let saved = null
  try {
    saved = readJsonState(path, { quarantine: false })
  } catch (err) {
    logger.warn('reclaim history read failed; ignoring it:', err?.message || err)
    clearStateFileBlock(path)
    return empty
  }
  if (saved?.version !== 1 || saved?.to !== to) return empty
  const strings = (list) =>
    new Set(Array.isArray(list) ? list.filter((v) => typeof v === 'string') : [])
  return { titles: strings(saved.titles), follows: strings(saved.follows) }
}

// Writes the old folder's marker. When that folder refuses the write, keeps the same history beside the active store
// instead, so a later start still knows which titles were in the library, and whose follows were imported.
export function saveMarkerOrHistory(marker, storageDir, keep) {
  try {
    saveMarker(marker)
    return null
  } catch (err) {
    const history = readReclaimHistory(storageDir, marker.to)
    for (const fp of keep.titles || []) history.titles.add(fp)
    for (const dir of keep.follows || []) history.follows.add(dir)
    try {
      writeJsonState(
        join(storageDir, RECLAIM_HISTORY_FILE),
        {
          version: 1,
          to: marker.to,
          at: Date.now(),
          titles: [...history.titles],
          follows: [...history.follows]
        },
        { mode: 0o600 }
      )
    } catch (err2) {
      logger.warn('reclaim history not saved:', err2?.message || err2)
    }
    return err
  }
}

export function entryFingerprint(op) {
  return `${op.id || ''}\0${op.sha256 || ''}\0${op.size || 0}`
}

export async function hasWholeBlob(core, blob) {
  if (!core || core.length === 0) return false
  const start = Number(blob?.blockOffset) || 0
  const len = Number(blob?.blockLength) || 0
  if (len <= 0 || start < 0 || start + len > core.length) return false
  return core.has(start, start + len)
}

export function streamCoreRange(core, blob, isClosing) {
  let idx = Number(blob.blockOffset) || 0
  const endIdx = idx + (Number(blob.blockLength) || 0)
  return new Readable({
    read(cb) {
      if (isClosing()) return cb(new Error('Node closing'))
      if (idx >= endIdx) {
        this.push(null)
        return cb(null)
      }
      const batchEnd = Math.min(endIdx, idx + 32)
      const reqs = []
      while (idx < batchEnd) reqs.push(core.get(idx++, { wait: false }))
      Promise.all(reqs).then((blocks) => {
        if (blocks.some((b) => !b)) return cb(new Error('Missing local block during migration'))
        for (const blk of blocks) this.push(blk)
        cb(null)
      }, cb)
    }
  })
}

// Bytes of regular files under `dir`, never following links.
export function dirBytes(dir) {
  let total = 0
  let entries = []
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    logger.debug('dirBytes scan failed:', err?.message || err)
    return 0
  }
  for (const ent of entries) {
    const path = join(dir, ent.name)
    if (ent.isDirectory()) total += dirBytes(path)
    else if (ent.isFile()) total += lstatSync(path, { throwIfNoEntry: false })?.size || 0
  }
  return total
}
