import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'streamx'
import { HEX48 } from '../crypto-primitives.js'
import { normalizeMnemonic, validateMnemonic } from '../mnemonic.js'
import { seedHexFromMnemonic } from './seed-input.js'
import { HEX64, str } from '../protocol.js'
import { readJsonState } from '../state-file.js'
import { logger } from '#logger'

const VAULT_VERSION = 1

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

// Bytes of regular files under `dir`, never following links (the same files `rmSync` removes).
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
