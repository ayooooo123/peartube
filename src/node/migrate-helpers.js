import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'streamx'
import { HEX64 } from '../protocol.js'
import { createVaultManager } from '../vault.js'
import { readJsonState } from '../state-file.js'
import { logger } from '#logger'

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

export function readFoundedFromDir(dir) {
  try {
    const raw = readJsonState(join(dir, 'identity.json'), {
      onMissing: () => null,
      quarantine: false
    })
    if (typeof raw?.founded === 'string' && HEX64.test(raw.founded))
      return raw.founded.toLowerCase()
  } catch (err) {
    logger.debug('legacy identity.json read skipped:', err?.message || err)
  }
  try {
    const meta = createVaultManager(dir).metadata()
    if (typeof meta?.founded === 'string' && HEX64.test(meta.founded))
      return meta.founded.toLowerCase()
  } catch (err) {
    logger.debug('legacy vault metadata read skipped:', err?.message || err)
  }
  return ''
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
