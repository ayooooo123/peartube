import b4a from 'b4a'
import Hypercore from 'hypercore'
import { getDiskUsage, getUsage } from 'rocksdb-usage'
import { existsSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { logger } from '#logger'
import { openCorestore } from './corestore-open.js'
import { LOCAL_DB_CF } from './local-db.js'
import { inspectStorageBreakdown } from './storage-breakdown.js'

Hypercore.enable(Hypercore.SMALL_WANTS)

const BITFIELD_BITS_PER_PAGE = 32768
const POPCOUNT = new Uint8Array(256)
for (let i = 0; i < 256; i++) POPCOUNT[i] = (i & 1) + POPCOUNT[i >> 1]

function flatFullRoots(length) {
  const roots = []
  let rem = length
  let offset = 0
  while (rem > 0) {
    let factor = 1
    while (factor * 2 <= rem) factor *= 2
    roots.push(offset + factor - 1)
    offset += 2 * factor
    rem -= factor
  }
  return roots
}

function countBitfieldPageBits(page, pageIndex, totalLength) {
  const startBit = pageIndex * BITFIELD_BITS_PER_PAGE
  if (startBit >= totalLength) return 0
  const maxBits = Math.min(page.byteLength * 8, totalLength - startBit)
  const fullBytes = maxBits >> 3
  let count = 0
  for (let i = 0; i < fullBytes; i++) count += POPCOUNT[page[i]]
  const remBits = maxBits & 7
  if (remBits > 0 && fullBytes < page.byteLength) {
    count += POPCOUNT[page[fullBytes] & ((1 << remBits) - 1)]
  }
  return count
}

// True only when the locked store provably holds nothing: no core of its own and no ledger file. Runs while the
// store's exclusive lock is held, so no second process can write between the check and the answer.
async function storeIsProvablyEmpty(coreStorage, storage) {
  if (existsSync(join(storage, 'kept-copies.json'))) return false
  if (existsSync(join(storage, 'kept-copies.json.bak'))) return false
  try {
    for await (const _core of coreStorage.createCoreStream()) return false
  } catch (err) {
    logger.warn('storage freshness proof failed:', err?.message || err)
    return false
  }
  return true
}

export const WORKLET_ROCKSDB_BASE_OPTS = {
  maxFileOpeningThreads: 2,
  blockCache: false,
  tableCacheIndexAndFilterBlocks: false,
  topLevelIndexPinningTier: 0,
  partitionPinningTier: 0,
  unpartitionedPinningTier: 0,
  optimizeFiltersForMemory: true
}

export const WORKLET_SMALL_STORAGE_OPTS = {
  ...WORKLET_ROCKSDB_BASE_OPTS,
  writeBufferSize: 4 * 1024 * 1024,
  maxOpenFiles: 16,
  maxBackgroundJobs: 2,
  treeCache: { maxSize: 128 }
}

// `open` is a seam for tests that check the options the store is opened with.
export async function createStorage(ctx, { open = openCorestore } = {}) {
  const { storage, worklet: isWorklet } = ctx.opts
  const csDir = join(storage, 'corestore')
  mkdirSync(dirname(csDir), { recursive: true })
  // The node owns its hypercore-storage so compaction and core lookups go through that instance, not Corestore internals.
  // App worklets keep RocksDB caches and open SST readers small: a 50 GB library rides the OS page cache instead of app RAM.
  const isMobileWorklet = isWorklet && os.platform() !== 'darwin'
  // Never set blobGarbageCollectionAgeCutOff: 1 globally on HypercoreStorage: on a relay holding
  // live owned `.blob` files, RocksDB would rewrite live blobs during compaction.
  // hypercore-storage's default (0.25) makes every automatic compaction copy the live blobs of the oldest quarter of
  // `.blob` files, garbage or not. Blocks are immutable: on the Pi TV receiver this copied 11.8 GB of blobs in 2.7 h to
  // reclaim nothing, 4x the download, while a cast stalled on the SD card. A TV receiver copies nothing in compactions;
  // reclaimBlobGarbage() frees partly dead files instead. That copy takes minutes and a suspend waits for it, so a
  // node the host suspends (a phone) keeps the default.
  const copiesBlobGarbage = isWorklet && ctx.opts.suspendable === false
  const storageOpts = isWorklet
    ? {
        ...WORKLET_ROCKSDB_BASE_OPTS,
        ...(copiesBlobGarbage ? { blobGarbageCollectionAgeCutOff: 0 } : {}),
        writeBufferSize: isMobileWorklet ? 12 * 1024 * 1024 : 32 * 1024 * 1024,
        maxOpenFiles: 48,
        maxBackgroundJobs: isMobileWorklet ? 3 : 4,
        treeCache: { maxSize: 512 },
        columnFamilies: [LOCAL_DB_CF]
      }
    : { columnFamilies: [LOCAL_DB_CF] }
  const { store, coreStorage } = await open(csDir, storageOpts, { suspend: true })
  ctx.undo.push(() => store.close())
  // The store's exclusive lock is held from this line on, so nothing can interleave between this proof and the first
  // core the node creates. Directory-creation evidence could not prove emptiness - a second opener that creates and
  // closes the store between a check and the open read as fresh - and "fresh" is what would say a missing ledger is
  // expected. This proof covers the LEDGER: under the lock, a store that holds no core of its own and has no ledger
  // file is empty. Anything unproven stays not-fresh, and the ledger then stays unknown, which never deletes.
  const freshLocked = await storeIsProvablyEmpty(coreStorage, storage)

  // Throws on failure: a close that could not sync the WAL is not a clean close (see lifecycle.close).
  async function flushWal() {
    if (coreStorage.closed) return
    if (typeof coreStorage.db?.flushWAL === 'function') await coreStorage.db.flushWAL()
    else if (typeof coreStorage.flush === 'function') await coreStorage.flush()
  }
  async function usage() {
    if (ctx.life.closing || coreStorage.closed || !coreStorage.db) return null
    try {
      const [logical, disk] = await Promise.all([
        getUsage(coreStorage.db),
        getDiskUsage(coreStorage.db)
      ])
      let liveDataBytes = 0
      let memtableMemoryBytes = 0
      for (const fam of Object.values(logical?.families || {})) {
        liveDataBytes += Number(fam?.liveDataBytes || 0)
        memtableMemoryBytes += Number(fam?.memtableMemoryBytes || 0)
      }
      let diskBytes = Number(disk?.totalBytes || 0)
      if (!diskBytes && disk?.families) {
        for (const fam of Object.values(disk.families)) {
          diskBytes += Number(fam?.totalBytes || fam?.sstBytes || 0) + Number(fam?.blobBytes || 0)
        }
      }
      return {
        liveDataBytes,
        memtableMemoryBytes,
        diskBytes,
        families: logical?.families || {},
        disk
      }
    } catch (err) {
      return err ? null : null
    }
  }

  async function findCoreVersion(discoveryKey) {
    for await (const { discoveryKey: dk, core } of coreStorage.createCoreStream()) {
      if (b4a.equals(dk, discoveryKey)) return Number(core?.version ?? 0)
    }
    return null
  }

  // Non-migrating, snapshot-consistent read-only core stats directly from HypercoreStorage
  // without opening a Corestore session (zero store.watch, replication, or migration side effects).
  async function readCoreStats(discoveryKey, { coreVersion = null } = {}) {
    if (ctx.life.closing || coreStorage.closed || !discoveryKey || coreStorage.version === 0) {
      return null
    }
    const version = coreVersion !== null ? coreVersion : await findCoreVersion(discoveryKey)
    if (version === null || version < coreStorage.version) return null
    const handle = await coreStorage.resumeCore(discoveryKey)
    if (!handle) return null
    const snap = handle.snapshot()
    try {
      const rx = snap.read()
      const headPromise = rx.getHead()
      rx.tryFlush()
      const head = await headPromise
      const length = Number(head?.length || 0)
      if (length <= 0) return { length: 0, byteLength: 0, blocks: 0 }

      const rootIndices = flatFullRoots(length)
      const treeRx = snap.read()
      const rootPromises = rootIndices.map((idx) => treeRx.getTreeNode(idx))
      treeRx.tryFlush()
      const roots = await Promise.all(rootPromises)
      let byteLength = 0
      for (const r of roots) {
        if (!r) return null
        byteLength += Number(r.size || 0)
      }

      const pages = Math.ceil(length / BITFIELD_BITS_PER_PAGE)
      let blocks = 0
      for await (const entry of snap.createBitfieldStream({ lt: pages })) {
        if (!entry?.page) continue
        blocks += countBitfieldPageBits(entry.page, entry.index, length)
      }
      return { length, byteLength, blocks }
    } finally {
      await snap.close().catch((err) => {
        logger.debug('storage readCoreStats snapshot close failed:', err?.message || err)
      })
      await handle.close().catch((err) => {
        logger.debug('storage readCoreStats close failed:', err?.message || err)
      })
    }
  }

  // Copies every live blob into new files once garbage is half the blob bytes: each byte written frees at least one,
  // and garbage stays at most equal to the live data. Garbage is counted by the compactions that drop cleared blocks.
  async function reclaimBlobGarbage() {
    if (ctx.life.closing || coreStorage.closed) return false
    const db = coreStorage.db
    const live = Number(await db.getProperty('rocksdb.live-blob-file-size'))
    const garbage = Number(await db.getProperty('rocksdb.live-blob-file-garbage-size'))
    if (!(garbage > 0) || garbage * 2 < live) return false
    await db.compactRange({
      exclusive: false,
      blobGarbageCollectionPolicy: 1,
      blobGarbageCollectionAgeCutoff: 1,
      bottommostLevelCompaction: 2
    })
    return true
  }

  return {
    coreStorage,
    store,
    freshLocked,
    isMobileWorklet,
    flushWal,
    reclaimBlobGarbage: copiesBlobGarbage ? reclaimBlobGarbage : null,
    usage,
    readCoreStats,
    breakdown: (opts = {}) => inspectStorageBreakdown(ctx, opts)
  }
}
