import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createArtDiskCache, createCardDiskCache, createDetailDiskCache } from './meta-cache.js'

const DEFAULT_TOMBSTONE_MAX = 5000

export function createTombstoneStore(filePath, initialMax = DEFAULT_TOMBSTONE_MAX) {
  const maxEntries = Math.max(1, Math.floor(Number(initialMax) || DEFAULT_TOMBSTONE_MAX))
  const set = new Set()
  let tmpSeq = 0

  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item !== 'string') continue
        if (!item.startsWith('card/') && !item.startsWith('detail/')) continue
        set.delete(item)
        set.add(item)
      }
      while (set.size > maxEntries) set.delete(set.keys().next().value)
    }
  } catch (err) {
    void err
  }

  function persist() {
    const dir = dirname(filePath)
    const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpSeq}`
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, JSON.stringify([...set]), { mode: 0o600 })
      renameSync(tmpPath, filePath)
    } catch (err) {
      void err
      try {
        unlinkSync(tmpPath)
      } catch (e) {
        void e
      }
    }
  }

  return {
    has(key) {
      return set.has(key)
    },
    add(key) {
      if (typeof key !== 'string') return
      if (!key.startsWith('card/') && !key.startsWith('detail/')) return
      set.delete(key)
      set.add(key)
      while (set.size > maxEntries) set.delete(set.keys().next().value)
      persist()
    },
    delete(key) {
      if (!set.delete(key)) return false
      persist()
      return true
    },
    size() {
      return set.size
    },
    maxEntries() {
      return maxEntries
    }
  }
}

export function createMetaCaches(ctx, isSeedFull) {
  const isWorklet = Boolean(ctx.opts.worklet)
  const explicitArtMax = Number(ctx.opts.artCacheMaxBytes) || 0
  const explicitCardMax = Number(ctx.opts.cardCacheMax) || 0
  const explicitDetailMax = Number(ctx.opts.detailCacheMax) || 0
  const explicitDetailBytes = Number(ctx.opts.detailCacheMaxBytes) || 0
  const explicitTombstoneMax = Number(ctx.opts.tombstoneMax) || 0

  const baseArtBytes = isWorklet ? 64 * 1024 * 1024 : 256 * 1024 * 1024
  const seedArtBytes = isWorklet ? 256 * 1024 * 1024 : 1024 * 1024 * 1024
  const baseCardMax = isWorklet ? 2000 : 8000
  const seedCardMax = isWorklet ? 10_000 : 40_000
  const baseDetailMax = isWorklet ? 1000 : 4000
  const seedDetailMax = isWorklet ? 5_000 : 20_000
  const baseDetailBytes = isWorklet ? 32 * 1024 * 1024 : 128 * 1024 * 1024
  const seedDetailBytes = isWorklet ? 128 * 1024 * 1024 : 512 * 1024 * 1024

  const desiredArtMax = () => {
    if (explicitArtMax > 0) return Math.max(1024, explicitArtMax)
    return isSeedFull() ? seedArtBytes : baseArtBytes
  }
  const desiredCardMax = () => {
    if (explicitCardMax > 0) return Math.max(1, Math.floor(explicitCardMax))
    return isSeedFull() ? seedCardMax : baseCardMax
  }
  const desiredDetailMax = () => {
    if (explicitDetailMax > 0) return Math.max(1, Math.floor(explicitDetailMax))
    return isSeedFull() ? seedDetailMax : baseDetailMax
  }
  const desiredDetailBytes = () => {
    if (explicitDetailBytes > 0) return Math.max(512, Math.floor(explicitDetailBytes))
    return isSeedFull() ? seedDetailBytes : baseDetailBytes
  }

  const artCache = createArtDiskCache(join(ctx.opts.storage, 'art-cache'), desiredArtMax())
  const cardCache = createCardDiskCache(join(ctx.opts.storage, 'meta-card-cache'), desiredCardMax())
  const detailCache = createDetailDiskCache(
    join(ctx.opts.storage, 'meta-detail-cache'),
    desiredDetailMax(),
    desiredDetailBytes()
  )
  const removedMeta = createTombstoneStore(
    join(ctx.opts.storage, 'meta-tombstones.json'),
    explicitTombstoneMax || DEFAULT_TOMBSTONE_MAX
  )

  function applyLimits() {
    artCache.setMaxBytes(desiredArtMax())
    cardCache.setMaxEntries(desiredCardMax())
    detailCache.setMaxEntries(desiredDetailMax())
    detailCache.setMaxBytes(desiredDetailBytes())
  }

  function limits() {
    return {
      artMaxBytes: artCache.getMaxBytes(),
      cardMaxEntries: cardCache.getMaxEntries(),
      detailMaxEntries: detailCache.getMaxEntries(),
      detailMaxBytes: detailCache.getMaxBytes()
    }
  }

  function createApplyHooks(getPeerMesh) {
    return {
      onPut(key) {
        removedMeta.delete(key)
      },
      onRemove(key) {
        removedMeta.add(key)
        const slash = key.indexOf('/')
        if (slash <= 0) return
        const prefix = key.slice(0, slash)
        const cid = key.slice(slash + 1)
        if (prefix === 'card') cardCache.remove(cid)
        else if (prefix === 'detail') detailCache.remove(cid)
        getPeerMesh()?.invalidateRecord(cid)
      }
    }
  }

  return { artCache, cardCache, detailCache, applyLimits, limits, removedMeta, createApplyHooks }
}
