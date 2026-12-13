import { lstatSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Readable } from 'streamx'
import b4a from 'b4a'
import { isStreamableAnnounce } from './catalog.js'
import { HEX48 } from '../crypto-primitives.js'
import { HEX64 } from '../protocol.js'
import { readJsonState } from '../state-file.js'
import { logger } from '#logger'

const VAULT_VERSION = 1

function isValidOptionalFounded(val) {
  if (val === undefined || val === '') return true
  if (typeof val !== 'string') return false
  return HEX64.test(val.trim().toLowerCase())
}

function isValidIdentityForDiscovery(val) {
  return (
    val !== null &&
    typeof val === 'object' &&
    !Array.isArray(val) &&
    isValidOptionalFounded(val.founded)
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
// master seed. A vaulted folder keeps the seed encrypted, so `seed` stays ''.
export function readLegacyIdentity(dir) {
  let founded = ''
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
    const rawSeed = typeof raw?.masterSeed === 'string' ? raw.masterSeed.trim().toLowerCase() : ''
    if (HEX64.test(rawSeed)) seed = rawSeed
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
  } catch (err) {
    errors.push(`legacy vault.enc read failed: ${err?.message || err}`)
  }
  return { founded, seed, errors }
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

export function createMigrationRetry(ctx, migrate) {
  let pending = null

  function defer(isCurrent, options) {
    const vault = ctx.identity.idVault
    if (isCurrent && vault?.channelKey === ctx.channel.primaryKey) {
      pending = { channel: ctx.channel.channel, vault, isCurrent, options }
    }
    return offlineMigrationResult(options.legacyDirs)
  }

  function cancel() {
    pending = null
  }

  // Bootstrap append precedes the applied view. Never await the drain inside its own
  // update handler. Consume the request before migration can cause another update.
  function onChannelUpdate() {
    const request = pending
    if (!request || request.draining || !request.channel.bootstrap.length) return
    request.draining = true
    request.channel
      .updated()
      .then(() => {
        if (pending !== request) return
        cancel()
        if (ctx.life.closing || ctx.channel.channel !== request.channel) return
        if (ctx.identity.idVault !== request.vault || !request.isCurrent()) return
        return migrate(request.options)
      })
      .catch((err) => {
        if (pending === request) request.draining = false
        logger.warn('Migration retry failed:', err?.message || err)
      })
  }

  return { defer, cancel, onChannelUpdate }
}

function offlineMigrationResult(legacyDirs) {
  return {
    migrated: 0,
    zeroCopy: 0,
    copied: 0,
    skipped: 0,
    failed: 1,
    errors: ['Channel history unavailable. Retry migration after syncing.'],
    cleanedSources: [],
    dirs: legacyDirs.filter(Boolean).map((dir) => ({
      dir: resolve(String(dir)),
      complete: false,
      locked: 0
    }))
  }
}

export function completedMigration(marker, primaryKey, version) {
  try {
    const prev = readJsonState(marker, { onMissing: () => null, quarantine: false })
    // Active roots can supply bytes for listings synced after a previous attempt.
    if (
      prev?.version === version &&
      prev.to === primaryKey &&
      prev.holdsActive === false &&
      Number.isSafeInteger(prev.locked) &&
      prev.locked >= 0
    )
      return prev
  } catch (err) {
    logger.warn('migration marker read failed; rescanning:', err?.message || err)
  }
  return null
}

// Restore the signed range under its original key. No peer, writer secret or new announcement.
async function copyMissingBlocks(ctx, source, { blobs, blob }) {
  const target = ctx.storage.store.get({ key: source.key, active: false })
  try {
    await target.ready()
    if (await hasWholeBlob(target, blob)) return false
    const end = Math.min(source.length, blob.blockOffset + blob.blockLength)
    if (target.length < end) {
      const start = target.length
      const proof = await source.proof({ upgrade: { start, length: source.length - start } })
      proof.manifest = source.manifest
      if (!(await target.applyProof(proof))) throw new Error('Cannot verify legacy core')
    }
    for (let index = blob.blockOffset; index < end; index++) {
      if (ctx.life.closing) throw new Error('Node closing')
      if ((await target.has(index)) || !(await source.has(index))) continue
      const nodes = await target.missingNodes(index)
      const proof = await source.proof({ block: { index, nodes } })
      if (!proof.block.value || !(await target.applyProof(proof))) {
        throw new Error('Cannot verify legacy block')
      }
    }
    // Local proofs can fill holes without a download or append event on the catalog session.
    const open = ctx.blobs.blobCores.get(blobs)
    if (open?.opened) await ctx.blobs.syncBlockCounter(open)
    const blocks = open?.opened ? ctx.blobs.localBlocks(open) : await target.count(0, target.length)
    ctx.blobs.recordCached(blobs, target.length, target.byteLength, blocks)
    return await hasWholeBlob(target, blob)
  } finally {
    await target.close()
  }
}

function* activeRanges(entries, late) {
  yield* entries
  // Pins require a current listing. Only independently saved bytes qualify before sync.
  for (const entry of late) yield { entry }
}

export async function restoreActiveBlobs(ctx, oldStore, storage, legacyDir, late) {
  let copied = 0
  const errors = []
  const options = { onMissing: [], validate: Array.isArray, quarantine: false }
  const mirrors = new Set(readJsonState(join(legacyDir, 'kept-copies.json'), options))
  const pins = new Map(readJsonState(join(legacyDir, 'pins.json'), options).map((p) => [p?.key, p]))
  for (const { sub, entry } of activeRanges(ctx.channel.primaryCache.entries, late)) {
    if (ctx.life.closing) break
    if (!isStreamableAnnounce(entry) || entry.wrappedKey || ctx.blobs.isOwnedBlob(entry.blobs))
      continue
    const { blobs, blob } = entry
    let source
    try {
      const info = await storage.getInfo(ctx.blobs.blobDisc(blobs).buf, {
        auth: false,
        head: true,
        hints: false
      })
      if (!info?.head?.length) continue
      source = oldStore.get({ key: b4a.from(blobs, 'hex'), active: false })
      await source.ready()
      // A streamed replica, even a complete one, is not evidence of a saved download.
      const pin = sub && pins.get(sub)
      const pinned =
        pin?.blobs === blobs &&
        pin.blob?.blockOffset === blob.blockOffset &&
        pin.blob.blockLength === blob.blockLength
      const preserve = source.writable || mirrors.has(blobs)
      if (!preserve && !pinned && !ctx.blobs.isHeldBlob(blobs)) continue
      const { recovered, kept } = await ctx.blobs.withBlobGate(blobs, async () => {
        const recovered = await copyMissingBlocks(ctx, source, entry)
        if (pinned && !ctx.blobs.isPinnedKey(sub)) await ctx.blobs.pin(sub)
        // Persist before a queued clear can run, even on retry. keepCopy's barrier takes
        // this same gate, so only await it after releasing the gate.
        const kept = preserve && !ctx.blobs.isKept(blobs) ? ctx.blobs.keepCopy(blobs) : null
        return { recovered, kept }
      })
      await kept
      if (recovered) copied++
    } catch (err) {
      errors.push(`active entry ${entry.id} restore failed: ${err?.message || err}`)
    } finally {
      await source?.close()
    }
  }
  return { copied, errors }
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
