// Videos this device wrote and the channel no longer lists. Their bytes can stay on the disk (another linked device may
// still list the file, src/node/blobs.js), but no peer may read them: src/node/replication.js refuses these cores. A core
// is shared again as soon as an entry lists it. This never deletes media, and the core stays "owned", which is what keeps
// Clear Cache away from a file that may be the only copy.
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { logger } from '#logger'
import { decodeOp, isSystemViewKey } from '../protocol.js'

const PREFIX = 'unshared/'
const VIEW_READ_TIMEOUT_MS = 5_000
const RETRY_MS = 30_000

function announcedBy(node) {
  if (!node || isSystemViewKey(b4a.toString(node.key))) return null
  const op = decodeOp(node.value)
  return op?.type === 'announce' ? op : null
}

export async function createUnshared(ctx) {
  const { view } = ctx.channel.channel
  const unshared = new Set() // blobsHex
  let seen = view.snapshot()
  let dirty = false
  let running = null

  // Reads the whole live view, so callers ask only when a file of this device may have gone. A view that is newer than
  // the compared snapshot is right too: the next pass compares up to it.
  async function listed() {
    const ops = new Map() // blobsHex -> an announce that lists it
    for await (const node of view.createReadStream({ timeout: VIEW_READ_TIMEOUT_MS })) {
      const op = announcedBy(node)
      if (op) ops.set(op.blobs, op)
    }
    return ops
  }

  async function writtenHere(hex) {
    const info = await ctx.storage.coreStorage.getInfo(
      hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')),
      { auth: true, head: false, hints: false }
    )
    return Boolean(info?.auth?.keyPair)
  }

  async function stop(hex) {
    unshared.add(hex)
    ctx.replication.stopCore(hex)
    ctx.net?.leaveContent(hex)
    await ctx.localDb.put(PREFIX + hex, '1')
  }

  async function share(op) {
    if (!unshared.has(op.blobs)) return
    await ctx.blobs?.adoptOwned(op)
    unshared.delete(op.blobs)
    ctx.replication.resumeCore(op.blobs)
    if (ctx.blobs?.isOwnedBlob(op.blobs)) ctx.net?.announceContent(op.blobs)
    await ctx.localDb.del(PREFIX + op.blobs)
  }

  // The core was purged. This device may read the file from another channel later, so nothing is refused any more.
  async function forget(hex) {
    if (!unshared.delete(hex)) return
    ctx.replication.resumeCore(hex, null)
    await ctx.localDb.del(PREFIX + hex)
  }

  async function pass() {
    const next = view.snapshot()
    const gone = new Set()
    const came = new Map()
    for await (const { left, right } of next.createDiffStream(seen, {
      timeout: VIEW_READ_TIMEOUT_MS
    })) {
      const now = announcedBy(left)
      const before = announcedBy(right)
      if (now) came.set(now.blobs, now)
      if (before) gone.add(before.blobs)
    }
    for (const op of came.values()) await share(op)
    for (const hex of came.keys()) gone.delete(hex)
    for (const hex of gone) if (unshared.has(hex) || !(await writtenHere(hex))) gone.delete(hex)
    if (gone.size > 0) {
      const still = await listed()
      for (const hex of gone) if (!still.has(hex)) await stop(hex)
    }
    seen = next
  }

  // Compares the channel with the last complete comparison. A read that fails keeps the old one, so the next update
  // looks at the same entries again.
  function sync() {
    if (ctx.life.closing) return Promise.resolve()
    dirty = true
    running ??= (async () => {
      try {
        while (dirty && !ctx.life.closing) {
          dirty = false
          await pass()
        }
      } catch (err) {
        if (!ctx.life.closing) {
          logger.warn('unshared sync failed:', err?.message || err)
          setTimeout(sync, RETRY_MS).unref?.()
        }
      } finally {
        running = null
      }
    })()
    return running
  }

  for (const { key } of await ctx.localDb.scanPrefix(PREFIX)) {
    const hex = key.slice(PREFIX.length)
    unshared.add(hex)
    ctx.replication.stopCore(hex)
  }
  if (unshared.size > 0) {
    // A crash between an entry's landing and its share() leaves a listed video marked.
    const now = await listed().catch(() => new Map())
    for (const hex of [...unshared]) if (now.has(hex)) await share(now.get(hex))
  }

  return { sync, forget, has: (hex) => unshared.has(hex) }
}
