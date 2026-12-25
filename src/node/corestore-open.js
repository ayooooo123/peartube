import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'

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
    logger.warn(
      'This storage folder was copied or restored. Two copies that both run damage the channel. Run only one.'
    )
  }
  return { store, coreStorage }
}
