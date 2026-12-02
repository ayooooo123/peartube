import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { getDiskUsage, getUsage } from 'rocksdb-usage'
import os from 'node:os'
import { join } from 'node:path'
import { unlinkSync } from 'node:fs'

export async function createStorage (ctx) {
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
  let coreStorage = new CoreStorage(csDir, storageOpts)
  let store = new Corestore(coreStorage)
  try {
    await store.ready()
  } catch (err) {
    if (!/Invalid device file/i.test(err?.message || '')) throw err
    await store.close().catch(() => {})
    // ast-grep-ignore: js-no-empty-catch -- CORESTORE device file may already be absent on recovery
    try { unlinkSync(join(csDir, 'CORESTORE')) } catch {}
    coreStorage = new CoreStorage(csDir, storageOpts)
    store = new Corestore(coreStorage)
    await store.ready()
  }
  ctx.undo.push(() => store.close())

  async function usage () {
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

  return {
    coreStorage,
    store,
    isMobileWorklet,
    usage
  }
}
