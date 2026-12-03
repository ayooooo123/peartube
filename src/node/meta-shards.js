import Hyperblobs from 'hyperblobs'
import b4a from 'b4a'
import {
  ART_BLOB_BLOCK_SIZE,
  artHashHex,
  decodeArtPtr,
  decodeShardEntry,
  shardIndexForHash
} from '../meta-wire.js'
import { asMimeCode, pad5 } from './meta-helpers.js'

export function createShardManager(ctx, { maxOpenShards, appendMeta, requireSource }) {
  const openShards = new Map() // `${metaKey}:${coreKey}` -> { core, refs }
  const pendingShards = new Map() // `${metaKey}:${coreKey}` -> Promise<{ core, refs }>

  function ensureOwnShard(src, shardIdx) {
    const run = async () => {
      const cached = src.ownShards.get(shardIdx)
      if (cached && !cached.core.closed) return cached
      const writerHex = b4a.toString(src.bee.local.key, 'hex')
      const core = src.scopedNs.get({ name: `shard-0-${shardIdx}` })
      await core.ready()
      const coreKey = b4a.toString(core.key, 'hex')
      ctx.replication.registerKey(coreKey, `meta:${src.key}`)
      for (let attempt = 0; attempt < 5; attempt++) {
        let foundId = null
        let maxId = 0
        for await (const n of src.bee.view.createReadStream({
          gte: b4a.from('shard/'),
          lt: b4a.from('shard/\xff')
        })) {
          const entry = decodeShardEntry(n.value)
          if (entry.shardId > maxId) maxId = entry.shardId
          if (
            entry.writer === writerHex &&
            entry.shardIdx === shardIdx &&
            entry.generation === 0 &&
            !entry.retired &&
            entry.coreKey === coreKey
          ) {
            foundId = entry.shardId
          }
        }
        const shardId = foundId ?? maxId + 1
        if (foundId !== null) {
          const rec = { core, coreKey, shardId }
          src.ownShards.set(shardIdx, rec)
          return rec
        }
        await appendMeta(src, {
          type: 'putShard',
          shard: { shardId, writer: writerHex, shardIdx, generation: 0, coreKey, retired: false }
        })
        const check = await src.bee.view.get(b4a.from(`shard/${pad5(shardId)}`))
        if (check && decodeShardEntry(check.value).coreKey === coreKey) {
          const rec = { core, coreKey, shardId }
          src.ownShards.set(shardIdx, rec)
          return rec
        }
      }
      await core.close().catch((err) => {
        void err
      })
      throw new Error('Could not allocate shard ID after concurrent writer retries')
    }
    const next = src.shardGate.then(run, run)
    src.shardGate = next.catch(() => {})
    return next
  }

  async function putArt(metaKey, bytes, { mime = 'image/webp', width = 0, height = 0 } = {}) {
    const src = requireSource(metaKey)
    const buf = b4a.isBuffer(bytes) ? bytes : b4a.from(bytes)
    const hash = artHashHex(buf)
    const mimeCode = asMimeCode(mime)
    await src.bee.update()
    if (!src.bee.writable) throw new Error('Metadata channel is not writable by this node')
    const existing = await src.bee.view.get(b4a.from(`art/${hash}`))
    if (existing) return { hash, ptr: decodeArtPtr(existing.value), deduplicated: true }
    const shard = await ensureOwnShard(src, shardIndexForHash(hash))
    const blobs = new Hyperblobs(shard.core, { blockSize: ART_BLOB_BLOCK_SIZE })
    const blob = await blobs.put(buf)
    const ptr = {
      shardId: shard.shardId,
      blockOffset: blob.blockOffset,
      blockLength: blob.blockLength,
      byteOffset: blob.byteOffset,
      byteLength: blob.byteLength,
      width,
      height,
      mime: mimeCode
    }
    await appendMeta(src, { type: 'putArt', hash, ptr })
    return { hash, ptr, deduplicated: false }
  }

  function evictIdleShards() {
    for (const [ck, rec] of [...openShards]) {
      if (openShards.size <= maxOpenShards) break
      if (rec.refs > 0) continue
      openShards.delete(ck)
      rec.core.close().catch((err) => {
        void err
      })
    }
  }

  async function acquireShard(src, ck, coreKey) {
    const rec = openShards.get(ck)
    if (rec && !rec.core.closed) {
      openShards.delete(ck)
      openShards.set(ck, rec)
      return rec
    }
    if (pendingShards.has(ck)) return pendingShards.get(ck)
    const opening = (async () => {
      ctx.replication.registerKey(coreKey, `meta:${src.key}`)
      const core = src.scopedNs.get({ key: b4a.from(coreKey, 'hex') })
      await core.ready()
      if (src.closed || ctx.life.closing) {
        await core.close().catch((err) => {
          void err
        })
        throw new Error('Metadata source closed')
      }
      const next = { core, refs: 0 }
      openShards.set(ck, next)
      return next
    })()
    pendingShards.set(ck, opening)
    try {
      return await opening
    } finally {
      pendingShards.delete(ck)
    }
  }

  async function withShardCore(src, coreKey, fn) {
    for (const own of src.ownShards.values()) {
      if (own.coreKey === coreKey && !own.core.closed) return fn(own.core)
    }
    const rec = await acquireShard(src, `${src.key}:${coreKey}`, coreKey)
    rec.refs++
    evictIdleShards()
    try {
      return await fn(rec.core)
    } finally {
      rec.refs = Math.max(0, rec.refs - 1)
      evictIdleShards()
    }
  }

  function drainForSource(srcKey) {
    const tasks = []
    for (const [ck, rec] of [...openShards]) {
      if (ck.startsWith(`${srcKey}:`)) {
        openShards.delete(ck)
        tasks.push(() => rec.core.close())
      }
    }
    return tasks
  }

  async function closeAll() {
    const shardList = [...openShards.values()]
    openShards.clear()
    await Promise.allSettled(shardList.map(async (rec) => rec.core.close()))
  }

  return { putArt, withShardCore, drainForSource, closeAll }
}
