import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'

const OLD_INFO_LOG = /^LOG\.old\.(\d+)$/

// RocksDB renames its info log to `LOG.old.<µs>` on every open, and rocksdb-native has no keep_log_file_num, so nothing
// removed them: a Pixel 5a kept 68 (41 MB) beside its store, still there after Clear Cache. Deletes all but the
// `keep` newest of [dbDir]'s old info logs and returns the bytes freed. The live `LOG` stays.
export function pruneInfoLogs(dbDir, { keep = 1 } = {}) {
  let names
  try {
    names = readdirSync(dbDir)
  } catch (err) {
    if (err?.code !== 'ENOENT')
      logger.debug('storage info log listing failed:', err?.message || err)
    return 0
  }
  const old = names
    .map((name) => ({ name, at: Number(OLD_INFO_LOG.exec(name)?.[1]) }))
    .filter((log) => Number.isFinite(log.at))
    .sort((a, b) => b.at - a.at)
    .slice(keep)
  let freed = 0
  for (const { name } of old) {
    const path = join(dbDir, name)
    try {
      const st = lstatSync(path)
      if (!st.isFile()) continue
      unlinkSync(path)
      freed += st.size
    } catch (err) {
      if (err?.code !== 'ENOENT')
        logger.debug('storage info log removal failed:', err?.message || err)
    }
  }
  return freed
}

// hypercore-storage refuses a store whose CORESTORE device file no longer matches the file on disk
// (for example a restored or rewritten app data folder). The database beside it stays intact, so
// remove only the stale device file and open again: the store then writes a fresh one.
export async function openCorestore(dir, storageOpts, storeOpts) {
  let coreStorage = new CoreStorage(dir, storageOpts)
  let store = new Corestore(coreStorage, storeOpts)
  try {
    await store.ready()
  } catch (err) {
    if (!/Invalid device file/i.test(err?.message || '')) throw err
    await store.close().catch((closeErr) => {
      logger.debug('storage close after a stale device file failed:', closeErr?.message || closeErr)
    })
    try {
      unlinkSync(join(dir, 'CORESTORE'))
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.warn('storage CORESTORE unlink failed:', err?.message || err)
      }
    }
    coreStorage = new CoreStorage(dir, storageOpts)
    store = new Corestore(coreStorage, storeOpts)
    await store.ready()
  }
  // The newest old log is the last session's, kept for its diagnostics.
  pruneInfoLogs(join(dir, 'db'))
  return { store, coreStorage }
}
