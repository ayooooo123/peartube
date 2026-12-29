import { join } from 'node:path'
import { dirBytesSafe } from './safe-dir-scan.js'

// Media has large blocks. Logs and indexes do not.
export const ORPHAN_MIN_AVG_BLOCK = 32 * 1024

// The three rows of the storage screen. A core counts as saved when it is own, pinned or kept, as cached when Clear
// cache frees it (clearCache in blobs.js), and as other in all other cases.
export function createStorageSummary(ctx) {
  let saved = 0
  let cached = 0

  function rowOf({ kind, keyHex, alias, writable, length, signedBytes }) {
    if (kind === 'channelOrSystem') return 'other'
    if (kind === 'owned' || kind === 'pinned' || kind === 'kept') return 'saved'
    const media = length > 0 && signedBytes / length >= ORPHAN_MIN_AVG_BLOCK
    if (writable) return media ? 'saved' : 'other'
    const listed =
      ctx.blobs.cachedBlobs.has(keyHex) ||
      ctx.blobs.blobCores.has(keyHex) ||
      ctx.blobs.lastUsedAt.has(keyHex)
    return listed || (!alias && media) ? 'cached' : 'other'
  }

  return {
    add(rec, localBytes) {
      const row = rowOf(rec)
      if (row === 'saved') saved += localBytes
      else if (row === 'cached') cached += localBytes
    },
    // `reason`: what could not be read (cleanupBlock in blobs.js), or null.
    result(reason) {
      const { storage } = ctx.opts
      const folderBytes = dirBytesSafe(storage)
      // Files are counted by their blocks, so the rows are cut to the folder's size to add up to it.
      const savedBytes = Math.min(saved, folderBytes)
      const cachedBytes = Math.min(
        cached + dirBytesSafe(join(storage, 'torrent-cache')),
        folderBytes - savedBytes
      )
      const otherBytes = folderBytes - savedBytes - cachedBytes
      return { savedBytes, cachedBytes, otherBytes, complete: reason === null, reason }
    }
  }
}
