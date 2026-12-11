import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { HEX64 } from '../protocol.js'
import {
  createArtDiskCache,
  createCardDiskCache,
  createDetailDiskCache,
  createSegmentsDiskCache
} from './meta-cache.js'

const DEFAULT_TOMBSTONE_MAX = 5000

const isMetaRecordKey = (key) =>
  typeof key === 'string' && (key.startsWith('card/') || key.startsWith('detail/'))

export function createTombstoneStore(filePath, initialMax = DEFAULT_TOMBSTONE_MAX) {
  const maxEntries = Math.max(1, Math.floor(Number(initialMax) || DEFAULT_TOMBSTONE_MAX))
  const entries = new Map() // `${sourceKey}:${key}` -> [sourceKey, key]
  const byKey = new Map() // key -> Set<sourceKey>
  let tmpSeq = 0

  function addEntry(sourceKey, key) {
    const id = `${sourceKey}:${key}`
    entries.delete(id)
    entries.set(id, [sourceKey, key])
    let srcs = byKey.get(key)
    if (!srcs) {
      srcs = new Set()
      byKey.set(key, srcs)
    }
    srcs.add(sourceKey)
    while (entries.size > maxEntries) {
      const oldestId = entries.keys().next().value
      const oldest = entries.get(oldestId)
      entries.delete(oldestId)
      if (oldest) {
        const set = byKey.get(oldest[1])
        set?.delete(oldest[0])
        if (set && !set.size) byKey.delete(oldest[1])
      }
    }
  }

  function deleteEntry(sourceKey, key) {
    const id = `${sourceKey}:${key}`
    if (!entries.delete(id)) return false
    const srcs = byKey.get(key)
    srcs?.delete(sourceKey)
    if (srcs && !srcs.size) byKey.delete(key)
    return true
  }

  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!Array.isArray(item) || item.length !== 2) continue
        const src = String(item[0] || '')
          .trim()
          .toLowerCase()
        const key = item[1]
        if (!HEX64.test(src) || !isMetaRecordKey(key)) continue
        addEntry(src, key)
      }
    }
  } catch (err) {
    void err
  }

  function persist() {
    const dir = dirname(filePath)
    const tmpPath = `${filePath}.tmp.${process.pid}.${++tmpSeq}`
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, JSON.stringify([...entries.values()]), { mode: 0o600 })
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
    has(key, activeSources = null) {
      const srcs = byKey.get(key)
      if (!srcs || !srcs.size) return false
      if (!activeSources) return true
      for (const src of srcs) {
        if (activeSources.has(src)) return true
      }
      return false
    },
    applyBatch(sourceKey, { puts = [], removes = [] } = {}) {
      const src = String(sourceKey || '')
        .trim()
        .toLowerCase()
      if (!HEX64.test(src)) return false
      let dirty = false
      for (const key of puts) {
        if (isMetaRecordKey(key) && deleteEntry(src, key)) dirty = true
      }
      for (const key of removes) {
        if (!isMetaRecordKey(key)) continue
        addEntry(src, key)
        dirty = true
      }
      if (dirty) persist()
      return dirty
    },
    clearSource(sourceKey) {
      const src = String(sourceKey || '')
        .trim()
        .toLowerCase()
      if (!HEX64.test(src)) return false
      let dirty = false
      for (const [id, pair] of [...entries.entries()]) {
        if (pair[0] !== src) continue
        entries.delete(id)
        const srcs = byKey.get(pair[1])
        srcs?.delete(src)
        if (srcs && !srcs.size) byKey.delete(pair[1])
        dirty = true
      }
      if (dirty) persist()
      return dirty
    },
    size() {
      return entries.size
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
  const baseSegmentsMax = isWorklet ? 2000 : 8000
  const seedSegmentsMax = isWorklet ? 10_000 : 32_000
  const baseSegmentsBytes = isWorklet ? 4 * 1024 * 1024 : 16 * 1024 * 1024
  const seedSegmentsBytes = isWorklet ? 16 * 1024 * 1024 : 64 * 1024 * 1024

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
  const desiredSegmentsMax = () => (isSeedFull() ? seedSegmentsMax : baseSegmentsMax)
  const desiredSegmentsBytes = () => (isSeedFull() ? seedSegmentsBytes : baseSegmentsBytes)

  const artCache = createArtDiskCache(join(ctx.opts.storage, 'art-cache'), desiredArtMax())
  const cardCache = createCardDiskCache(join(ctx.opts.storage, 'meta-card-cache'), desiredCardMax())
  const detailCache = createDetailDiskCache(
    join(ctx.opts.storage, 'meta-detail-cache'),
    desiredDetailMax(),
    desiredDetailBytes()
  )
  const segmentsCache = createSegmentsDiskCache(
    join(ctx.opts.storage, 'meta-segments-cache'),
    desiredSegmentsMax(),
    desiredSegmentsBytes()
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
    segmentsCache.setMaxEntries(desiredSegmentsMax())
    segmentsCache.setMaxBytes(desiredSegmentsBytes())
  }

  function limits() {
    return {
      artMaxBytes: artCache.getMaxBytes(),
      cardMaxEntries: cardCache.getMaxEntries(),
      detailMaxEntries: detailCache.getMaxEntries(),
      detailMaxBytes: detailCache.getMaxBytes(),
      segmentsMaxEntries: segmentsCache.getMaxEntries(),
      segmentsMaxBytes: segmentsCache.getMaxBytes()
    }
  }

  function createApplyHooks(getPeerMesh) {
    return {
      onBatch({ sourceKey, puts = [], removes = [] }) {
        removedMeta.applyBatch(sourceKey, { puts, removes })
        if (!removes.length) return
        const peerMesh = getPeerMesh()
        if (!peerMesh) return
        for (const key of removes) {
          const slash = key.indexOf('/')
          if (slash > 0) peerMesh.invalidateRecord(key.slice(slash + 1))
        }
      }
    }
  }

  function clearCaches() {
    return (
      (artCache.clear?.() || 0) +
      (cardCache.clear?.() || 0) +
      (detailCache.clear?.() || 0) +
      (segmentsCache.clear?.() || 0)
    )
  }

  return {
    artCache,
    cardCache,
    detailCache,
    segmentsCache,
    applyLimits,
    clearCaches,
    limits,
    removedMeta,
    createApplyHooks
  }
}
