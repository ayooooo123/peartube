import { logger } from '#logger'
import { formatWatchUri } from '../protocol.js'
import { readOwnLogs } from './kept-copies.js'
import {
  collectActiveCatalogBlobs,
  collectKnownSystemDiscs,
  scanCores
} from './storage-breakdown.js'

// Smaller cores are logs and metadata, not media.
const MIN_BYTES = 1_000_000
const UNLISTED_KINDS = new Set(['cachedLruUnindexed', 'unclassified', 'kept'])

async function namesFromLogs(ctx) {
  try {
    const { listed } = await readOwnLogs(ctx)
    return new Map([...listed.values()].map((op) => [op.blobs, op]))
  } catch (err) {
    // A name is a help, not a condition: the files are still shown.
    logger.warn('unlisted files names unavailable:', err?.message || err)
    return new Map()
  }
}

// The media on this device that no loaded channel lists, largest first, so that a person can find out what it is.
// `title` is null when no log of this device names the file. `link` opens the file; a private one has neither,
// because only its channel holds the key. The links name whole files: keep them out of reports that people share.
export async function listUnlistedFiles(ctx) {
  const { coreStorage } = ctx.storage
  if (ctx.life.closing || coreStorage.closed || coreStorage.version === 0) return []
  // The listing brings each channel's rows up to date: a row that is not loaded would show its file as unlisted.
  await ctx.catalog.search()
  // A link that was opened from this list must not take its file off the list.
  const listed = collectActiveCatalogBlobs(ctx, { watches: false })
  const records = (await scanCores(ctx, collectKnownSystemDiscs(ctx), listed)).filter(
    (rec) =>
      rec.keyHex &&
      UNLISTED_KINDS.has(rec.kind) &&
      !listed.has(rec.keyHex) &&
      rec.localBytes >= MIN_BYTES
  )
  if (records.length === 0) return []
  const names = await namesFromLogs(ctx)
  return records
    .sort((a, b) => b.localBytes - a.localBytes)
    .map(({ keyHex, length, signedBytes, localBytes }) => {
      const op = names.get(keyHex)
      const entry = op || {
        id: `clip:${keyHex.slice(0, 12)}`,
        title: 'Unnamed file',
        blobs: keyHex,
        blob: { blockOffset: 0, blockLength: length, byteOffset: 0, byteLength: signedBytes }
      }
      const locked = Boolean(op?.wrappedKey)
      return {
        title: locked ? null : op?.title || null,
        size: signedBytes,
        localBytes,
        lastUsedAt: ctx.blobs.lastUsedAt.get(keyHex) || 0,
        link: locked ? null : formatWatchUri(entry)
      }
    })
}
