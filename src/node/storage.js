import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { getDiskUsage, getUsage } from 'rocksdb-usage'
import os from 'node:os'
import { join } from 'node:path'
import { unlinkSync } from 'node:fs'
import { logger } from '#logger'
import { inspectStorageBreakdown } from './storage-breakdown.js'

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

export async function createStorage(ctx) {
  const { storage, worklet: isWorklet } = ctx.opts
  const csDir = join(storage, 'corestore')
  // The node owns its hypercore-storage so compaction and core lookups go through that instance, not Corestore internals.
  // App worklets keep RocksDB caches and open SST readers small: a 50 GB library rides the OS page cache instead of app RAM.
  const isMobileWorklet = isWorklet && os.platform() !== 'darwin'
  const storageOpts = isWorklet
    ? {
        writeBufferSize: isMobileWorklet ? 12 * 1024 * 1024 : 32 * 1024 * 1024,
        maxOpenFiles: 48,
        maxBackgroundJobs: isMobileWorklet ? 3 : 4,
        maxFileOpeningThreads: 2,
        blockCache: false,
        tableCacheIndexAndFilterBlocks: false,
        topLevelIndexPinningTier: 0,
        partitionPinningTier: 0,
        unpartitionedPinningTier: 0,
        optimizeFiltersForMemory: true,
        treeCache: { maxSize: 512 }
      }
    : undefined
  let writeEpoch = 0
  let activeWrites = 0
  let writeBarrier = null
  const WRAPPED_DB = Symbol('peartube.wrappedDb')
  const WRAPPED_BATCH = Symbol('peartube.wrappedWriteBatch')
  function wrapDb(db) {
    if (!db || db[WRAPPED_DB]) return db
    db[WRAPPED_DB] = true
    if (typeof db.write === 'function') {
      const origWrite = db.write.bind(db)
      db.write = (...args) => {
        writeEpoch++
        const batch = origWrite(...args)
        if (batch && !batch[WRAPPED_BATCH]) {
          batch[WRAPPED_BATCH] = true
          const origFlush = batch.flush
          if (typeof origFlush === 'function') {
            batch.flush = async function flushGuarded() {
              writeEpoch++
              activeWrites++
              try {
                while (writeBarrier) {
                  await writeBarrier.catch((err) => {
                    logger.debug('storage write waited on barrier:', err?.message || err)
                  })
                }
                return await origFlush.call(this)
              } finally {
                activeWrites--
                writeEpoch++
              }
            }
          }
          const origTryFlush = batch.tryFlush
          if (typeof origTryFlush === 'function') {
            batch.tryFlush = function tryFlushGuarded() {
              writeEpoch++
              return origTryFlush.call(this)
            }
          }
        }
        return batch
      }
    }
    if (typeof db.session === 'function') {
      const origSession = db.session.bind(db)
      db.session = (...args) => wrapDb(origSession(...args))
    }
    return db
  }
  let coreStorage = new CoreStorage(csDir, storageOpts)
  wrapDb(coreStorage.db)
  let store = new Corestore(coreStorage)
  try {
    await store.ready()
  } catch (err) {
    if (!/Invalid device file/i.test(err?.message || '')) throw err
    await store.close().catch(() => {})
    try {
      unlinkSync(join(csDir, 'CORESTORE'))
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.warn('storage CORESTORE unlink failed:', err?.message || err)
      }
    }
    coreStorage = new CoreStorage(csDir, storageOpts)
    wrapDb(coreStorage.db)
    store = new Corestore(coreStorage)
    await store.ready()
  }
  ctx.undo.push(() => store.close())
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

  return {
    coreStorage,
    store,
    isMobileWorklet,
    usage,
    readCoreStats,
    writeEpoch: () => writeEpoch,
    activeWrites: () => activeWrites,
    setWriteBarrier: (p) => {
      writeBarrier = p
    },
    clearWriteBarrier: (p) => {
      if (writeBarrier === p) writeBarrier = null
    },
    breakdown: (opts = {}) => inspectStorageBreakdown(ctx, opts)
  }
}
