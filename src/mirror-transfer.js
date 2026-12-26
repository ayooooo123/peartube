import { logger } from '#logger'
import { statfsSync } from 'node:fs'
import { parseUri } from './protocol.js'

// A slice that p2p-replicate copies is looked up by its core's topic only after it got no block for this long
// from the peers this node already has.
const REPLICA_LOOKUP_AFTER_MS = 5000

export function createReplicaTransfer({ node, storage, traffic, replicateMbps, isClosed }) {
  const activeReplicaRanges = new Set()

  function freeDiskBytes() {
    try {
      const st = statfsSync(storage)
      return Number(st.bavail) * Number(st.bsize)
    } catch {
      return Infinity
    }
  }

  // Purges cached spans in non-writable replica cores that no live catalog entry still points at so fresh Unraid flesh can take their place.
  async function pruneUnreferencedReplicaBlocks(allItems) {
    const keepByCore = new Map()
    for (const item of allItems) {
      if (!item?.magnetUrl) continue
      let parsed
      try {
        parsed = parseUri(item.magnetUrl)
      } catch {
        continue
      }
      const b = parsed?.entry?.blob
      if (!parsed?.entry?.blobs || !b || !(b.blockLength > 0)) continue
      let list = keepByCore.get(parsed.entry.blobs)
      if (!list) {
        list = []
        keepByCore.set(parsed.entry.blobs, list)
      }
      list.push([b.blockOffset, b.blockOffset + b.blockLength])
    }
    let clearedAny = false
    for (const [blobsHex, spans] of keepByCore) {
      const core = await node.blobCore(blobsHex).catch(() => null)
      if (!core || core.writable || !core.opened || core.length === 0) continue
      spans.sort((a, b) => a[0] - b[0])
      const merged = []
      for (const [s, e] of spans) {
        if (!merged.length || s > merged[merged.length - 1][1]) merged.push([s, e])
        else if (e > merged[merged.length - 1][1]) merged[merged.length - 1][1] = e
      }
      let cleared = false
      let cursor = 0
      for (const [s, e] of merged) {
        const gapEnd = Math.min(s, core.length)
        if (gapEnd > cursor && (await core.count(cursor, gapEnd)) > 0) {
          await core.clear(cursor, gapEnd)
          cleared = true
        }
        cursor = Math.max(cursor, e)
      }
      if (cursor < core.length && (await core.count(cursor, core.length)) > 0) {
        await core.clear(cursor, core.length)
        cleared = true
      }
      if (cleared) {
        clearedAny = true
        await node.refreshBlockCount(core)
      }
    }
    if (clearedAny)
      await node
        .gcStorage?.({ full: false })
        .catch((err) => logger.debug('replica GC failed:', err?.message || err))
    return clearedAny
  }

  // One shared pacer for every replica worker: greedy backfill must leave seeders and this disk room for viewers.
  let replicateBytesPerMs = replicateMbps > 0 ? replicateMbps * 125 : 0
  let replicatePaceAt = 0
  async function paceReplica(bytes) {
    if (!replicateBytesPerMs || bytes <= 0) return
    const now = Date.now()
    const start = Math.max(now, replicatePaceAt)
    replicatePaceAt = start + bytes / replicateBytesPerMs
    if (start > now) await new Promise((resolve) => setTimeout(resolve, start - now))
  }

  // Blocks of a slice this node stores, via Hypercore's public count().
  const countLocal = (core, offset, length) =>
    core.length > offset
      ? core.count(offset, Math.min(offset + length, core.length))
      : Promise.resolve(0)

  // Backfill stands down while any connected relay reports it is serving viewers (`peartube/bulk-busy`).
  const peersBusy = () => traffic.peersBusy()

  async function waitWhilePeersBusy() {
    while (!isClosed() && peersBusy()) await new Promise((resolve) => setTimeout(resolve, 500))
  }

  // Double-buffered 16 MiB linear windows stay sequential on spinning platters while the pacer spaces them out.

  async function downloadReplicaSlice(core, slice, { minFreeBytes, stallMs, onProgress, onQuiet }) {
    const endBlock = slice.blockOffset + slice.blockLength
    const countHave = () => countLocal(core, slice.blockOffset, slice.blockLength)
    let lastHave = await countHave()
    if (lastHave >= slice.blockLength) return { ok: true, bytes: slice.size }
    const avgBlock = slice.blockLength > 0 ? Math.max(4096, slice.size / slice.blockLength) : 65536
    const winBlocks = Math.max(16, Math.min(256, Math.ceil((16 * 1024 * 1024) / avgBlock)))
    const cursor = slice.blockOffset
    const openWin = async (start) => {
      if (start >= endBlock) return null
      const end = Math.min(endBlock, start + winBlocks)
      const have = await countLocal(core, start, end - start)
      await paceReplica((end - start - have) * avgBlock)
      await waitWhilePeersBusy()
      if (isClosed()) return null
      const handle = {
        start,
        end,
        range: core.download({ start, end, linear: true }),
        done: false,
        err: null
      }
      activeReplicaRanges.add(handle.range)
      handle.range.done().then(
        () => {
          handle.done = true
        },
        (err) => {
          handle.err = err
          handle.done = true
        }
      )
      return handle
    }
    const closeWin = (h) => {
      if (!h) return
      activeReplicaRanges.delete(h.range)
      h.range.destroy()
    }
    await waitWhilePeersBusy()
    let cur = await openWin(cursor)
    let next = cur && cur.end < endBlock ? await openWin(cur.end) : null
    let lastProgressAt = Date.now()
    async function transfer() {
      while (cur && !isClosed()) {
        while (!cur.done && !isClosed()) {
          await new Promise((resolve) => setTimeout(resolve, 250))
          if (peersBusy()) {
            // Drop the windows so no requests sit queued at the seeder, then pick up from this window's start.
            const resumeAt = cur.start
            closeWin(cur)
            closeWin(next)
            cur = next = null
            await waitWhilePeersBusy()
            if (isClosed()) return { ok: false, reason: 'closed' }
            lastProgressAt = Date.now()
            cur = await openWin(resumeAt)
            next = cur && cur.end < endBlock ? await openWin(cur.end) : null
            if (!cur) return { ok: false, reason: 'closed' }
            continue
          }
          const nowHave = await countHave()
          if (nowHave > lastHave) {
            lastHave = nowHave
            lastProgressAt = Date.now()
            onProgress?.(nowHave)
            if (freeDiskBytes() < Math.max(minFreeBytes * 0.5, 4 * 1024 * 1024 * 1024)) {
              return { ok: false, reason: 'disk_full' }
            }
          } else {
            const quietMs = Date.now() - lastProgressAt
            if (quietMs >= stallMs) return { ok: false, reason: 'stalled' }
            // Nothing arrives from the peers this node has: the caller may look for others. Called on every check until a block arrives.
            if (quietMs >= REPLICA_LOOKUP_AFTER_MS) onQuiet?.()
          }
        }
        if (cur.err || isClosed()) return { ok: false, reason: isClosed() ? 'closed' : 'error' }
        const nowHave = await countHave()
        if (nowHave > lastHave) {
          lastHave = nowHave
          lastProgressAt = Date.now()
          onProgress?.(nowHave)
        }
        closeWin(cur)
        cur = next
        next = cur && cur.end < endBlock ? await openWin(cur.end) : null
      }
      return { ok: (await countHave()) >= slice.blockLength, bytes: slice.size }
    }
    try {
      return await transfer()
    } finally {
      closeWin(cur)
      closeWin(next)
    }
  }

  return {
    freeDiskBytes,
    pruneUnreferencedReplicaBlocks,
    countLocal,
    peersBusy,
    downloadReplicaSlice,
    setRate(mbps) {
      if (Number.isFinite(mbps)) replicateBytesPerMs = mbps > 0 ? mbps * 125 : 0
    },
    stop() {
      for (const r of activeReplicaRanges) r.destroy()
      activeReplicaRanges.clear()
    }
  }
}
