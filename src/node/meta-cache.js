import b4a from 'b4a'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { HEX64, cleanText } from '../protocol.js'
import {
  ART_MIMES,
  MAX_ART_BYTES,
  META_KINDS,
  artHashHex,
  canonicalMetaId,
  decodeCard,
  decodeDetail,
  encodeCard,
  encodeDetail
} from '../meta-wire.js'
import { sniffArtHeader } from '../meta-image.js'
import { asMimeCode } from './meta-helpers.js'

const ART_MAGIC_0 = 0x50
const ART_MAGIC_1 = 0x41
const ART_HEADER_BYTES = 8
const MAX_CACHE_ART_BYTES = 256 * 1024

export function createArtDiskCache(dir, initialMaxBytes) {
  let maxBytes = Math.max(1024, Number(initialMaxBytes) || 1024)
  const index = new Map() // hashHex -> size (insertion order = LRU, oldest first)
  let totalBytes = 0
  let tmpSeq = 0
  const fileFor = (h) => join(dir, `${h}.art`)

  function evict() {
    while (totalBytes > maxBytes && index.size > 0) {
      const oldest = index.keys().next().value
      const sz = index.get(oldest) || 0
      index.delete(oldest)
      totalBytes = Math.max(0, totalBytes - sz)
      try {
        unlinkSync(fileFor(oldest))
      } catch (err) {
        void err
      }
    }
  }

  try {
    const entries = []
    for (const name of readdirSync(dir)) {
      if (name.includes('.tmp.')) {
        try {
          unlinkSync(join(dir, name))
        } catch (err) {
          void err
        }
        continue
      }
      if (!name.endsWith('.art')) continue
      const h = name.slice(0, -4).toLowerCase()
      if (!HEX64.test(h)) continue
      try {
        const st = statSync(join(dir, name))
        if (st.isFile()) entries.push({ h, size: st.size, mtimeMs: st.mtimeMs })
      } catch (err) {
        void err
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const e of entries) {
      index.set(e.h, e.size)
      totalBytes += e.size
    }
    evict()
  } catch (err) {
    void err
  }

  function remove(hashHex) {
    const sz = index.get(hashHex) || 0
    index.delete(hashHex)
    totalBytes = Math.max(0, totalBytes - sz)
    try {
      unlinkSync(fileFor(hashHex))
    } catch (err) {
      void err
    }
  }

  function get(hashHex) {
    let raw
    try {
      raw = readFileSync(fileFor(hashHex))
    } catch (err) {
      void err
      return null
    }
    if (
      raw.byteLength <= ART_HEADER_BYTES ||
      raw.byteLength > ART_HEADER_BYTES + MAX_ART_BYTES ||
      raw[0] !== ART_MAGIC_0 ||
      raw[1] !== ART_MAGIC_1
    ) {
      remove(hashHex)
      return null
    }
    const mime = ART_MIMES[raw[2]]
    const width = (raw[4] << 8) | raw[5]
    const height = (raw[6] << 8) | raw[7]
    const bytes = b4a.from(raw.subarray(ART_HEADER_BYTES))
    if (!mime || artHashHex(bytes) !== hashHex) {
      remove(hashHex)
      return null
    }
    const sz = raw.byteLength
    if (index.has(hashHex)) {
      totalBytes = Math.max(0, totalBytes - index.get(hashHex))
      index.delete(hashHex)
    }
    index.set(hashHex, sz)
    totalBytes += sz
    return { bytes, mime, width, height, hash: hashHex, cached: true }
  }

  function put(hashHex, bytes, { mimeCode, width = 0, height = 0 }) {
    const totalLen = ART_HEADER_BYTES + bytes.byteLength
    if (totalLen > maxBytes) return
    const hdr = b4a.alloc(ART_HEADER_BYTES)
    hdr[0] = ART_MAGIC_0
    hdr[1] = ART_MAGIC_1
    hdr[2] = mimeCode
    hdr[4] = (width >> 8) & 0xff
    hdr[5] = width & 0xff
    hdr[6] = (height >> 8) & 0xff
    hdr[7] = height & 0xff
    const payload = b4a.concat([hdr, bytes])
    const tmpPath = join(dir, `${hashHex}.tmp.${process.pid}.${++tmpSeq}`)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, payload, { mode: 0o600 })
      renameSync(tmpPath, fileFor(hashHex))
      if (index.has(hashHex)) {
        totalBytes = Math.max(0, totalBytes - index.get(hashHex))
        index.delete(hashHex)
      }
      index.set(hashHex, payload.byteLength)
      totalBytes += payload.byteLength
      evict()
    } catch (err) {
      void err
      try {
        unlinkSync(tmpPath)
      } catch (e) {
        void e
      }
    }
  }

  function setMaxBytes(nextMaxBytes) {
    const clean = Math.max(1024, Number(nextMaxBytes) || 1024)
    maxBytes = clean
    evict()
    return maxBytes
  }

  return { get, put, remove, setMaxBytes, getMaxBytes: () => maxBytes }
}

function createRecordDiskCache(dir, ext, initialMaxEntries, encode, decode) {
  let maxEntries = Math.max(1, Math.floor(Number(initialMaxEntries) || 1))
  const index = new Set()
  let tmpSeq = 0
  const keyHash = (cid) => artHashHex(b4a.from(cid))
  const fileFor = (h) => join(dir, `${h}${ext}`)

  function evict() {
    for (const h of index) {
      if (index.size <= maxEntries) break
      index.delete(h)
      try {
        unlinkSync(fileFor(h))
      } catch (err) {
        void err
      }
    }
  }

  try {
    mkdirSync(dir, { recursive: true })
    const entries = []
    for (const name of readdirSync(dir)) {
      if (name.includes('.tmp.')) {
        try {
          unlinkSync(join(dir, name))
        } catch (err) {
          void err
        }
        continue
      }
      if (!name.endsWith(ext)) continue
      const h = name.slice(0, -ext.length).toLowerCase()
      if (!HEX64.test(h)) continue
      try {
        const st = statSync(join(dir, name))
        if (st.isFile()) entries.push({ h, mtimeMs: st.mtimeMs })
      } catch (err) {
        void err
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const e of entries) index.add(e.h)
    evict()
  } catch (err) {
    void err
  }

  function get(cid) {
    const h = keyHash(cid)
    let raw
    try {
      raw = readFileSync(fileFor(h))
    } catch (err) {
      void err
      return null
    }
    try {
      const rec = decode(raw)
      if (rec.id !== cid) return null
      index.delete(h)
      index.add(h)
      return rec
    } catch (err) {
      void err
      index.delete(h)
      try {
        unlinkSync(fileFor(h))
      } catch (e) {
        void e
      }
      return null
    }
  }

  function put(record) {
    const encoded = encode(record)
    const decoded = decode(encoded)
    const h = keyHash(decoded.id)
    const tmpPath = join(dir, `${h}.tmp.${process.pid}.${++tmpSeq}`)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, encoded, { mode: 0o600 })
      renameSync(tmpPath, fileFor(h))
      index.delete(h)
      index.add(h)
      evict()
    } catch (err) {
      void err
      try {
        unlinkSync(tmpPath)
      } catch (e) {
        void e
      }
    }
    return decoded
  }

  function remove(cid) {
    const h = keyHash(cid)
    index.delete(h)
    try {
      unlinkSync(fileFor(h))
    } catch (err) {
      void err
    }
  }

  function setMaxEntries(nextMax) {
    maxEntries = Math.max(1, Math.floor(Number(nextMax) || 1))
    evict()
    return maxEntries
  }

  return { get, put, remove, setMaxEntries, getMaxEntries: () => maxEntries }
}

export function createCardDiskCache(dir, maxCards = 4000) {
  return createRecordDiskCache(dir, '.card', maxCards, encodeCard, decodeCard)
}

export function createDetailDiskCache(dir, maxDetails = 2000) {
  return createRecordDiskCache(dir, '.detail', maxDetails, encodeDetail, decodeDetail)
}

export function storeCachedArtBlob(artCache, bytes) {
  if (!bytes || !bytes.byteLength) return ''
  if (bytes.byteLength > MAX_CACHE_ART_BYTES) {
    throw Object.assign(new Error(`Cached artwork exceeds ${MAX_CACHE_ART_BYTES} bytes`), {
      status: 413
    })
  }
  const sniffed = sniffArtHeader(bytes)
  if (!sniffed)
    throw Object.assign(new Error('Unsupported or corrupt artwork image'), { status: 400 })
  const mimeCode = asMimeCode(sniffed.mime)
  const hash = artHashHex(bytes)
  artCache.put(hash, bytes, { mimeCode, width: sniffed.width, height: sniffed.height })
  return hash
}

function mergeLocalDetail(detailCache, cid, rawDetail, backdropHash) {
  const prev = detailCache?.get(cid) || null
  const d = rawDetail && typeof rawDetail === 'object' ? rawDetail : null
  if (!d) return prev
  const synopsis =
    typeof d.synopsis === 'string' && d.synopsis.trim() ? d.synopsis : prev?.synopsis || ''
  const cast = Array.isArray(d.cast) && d.cast.length > 0 ? d.cast : prev?.cast || []
  const directors =
    Array.isArray(d.directors) && d.directors.length > 0 ? d.directors : prev?.directors || []
  const tags = Array.isArray(d.tags) && d.tags.length > 0 ? d.tags : prev?.tags || []
  const items = Array.isArray(d.items) && d.items.length > 0 ? d.items : prev?.items || []
  const externalIds =
    Array.isArray(d.externalIds) && d.externalIds.length > 0
      ? d.externalIds
      : prev?.externalIds || []
  const resolvedBackdrop =
    backdropHash ||
    (typeof d.backdropHash === 'string' && HEX64.test(d.backdropHash.trim().toLowerCase())
      ? d.backdropHash.trim().toLowerCase()
      : '') ||
    prev?.backdropHash ||
    ''
  try {
    return detailCache.put({
      id: cid,
      synopsis,
      cast,
      directors,
      tags,
      backdropHash: resolvedBackdrop,
      items,
      externalIds,
      updatedAt: Date.now()
    })
  } catch (err) {
    throw Object.assign(new Error(err?.message || 'Invalid metadata detail'), { status: 400 })
  }
}

export function cacheLocalMeta(artCache, cardCache, detailCacheOrInput, maybeInput) {
  const hasDetailCache =
    detailCacheOrInput &&
    typeof detailCacheOrInput.get === 'function' &&
    typeof detailCacheOrInput.put === 'function'
  const detailCache = hasDetailCache ? detailCacheOrInput : null
  const input = (hasDetailCache ? maybeInput : detailCacheOrInput) || {}
  const cid = canonicalMetaId(input.id)
  if (!cid)
    throw Object.assign(new Error('Valid canonical metadata id is required'), { status: 400 })
  const prev = cardCache.get(cid)
  const posterHash = storeCachedArtBlob(artCache, input.posterBytes) || prev?.posterHash || ''
  const backdropHash = storeCachedArtBlob(artCache, input.backdropBytes) || prev?.backdropHash || ''
  let defaultKind = 'movie'
  if (cid.startsWith('album:') || cid.startsWith('mb:') || cid.startsWith('discogs:'))
    defaultKind = 'album'
  else if (cid.startsWith('artist:')) defaultKind = 'artist'
  const rawKind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : ''
  const kind = META_KINDS.includes(rawKind) ? rawKind : prev?.kind || defaultKind
  const numYear = Number(input.year)
  const numRating = Number(input.ratingX10)
  const numRuntime = Number(input.runtimeMin)
  const cleanTitle = cleanText(input.title || '')
  const cleanSubtitle = cleanText(input.subtitle || '')
  const hasCardUpdate = Boolean(
    prev ||
    posterHash ||
    backdropHash ||
    cleanTitle ||
    cleanSubtitle ||
    (Number.isSafeInteger(numYear) && numYear > 0) ||
    (Number.isSafeInteger(numRating) && numRating > 0) ||
    (Number.isSafeInteger(numRuntime) && numRuntime > 0) ||
    (Array.isArray(input.genres) && input.genres.length > 0)
  )
  let card = prev
  if (hasCardUpdate) {
    try {
      card = cardCache.put({
        id: cid,
        kind,
        title: cleanTitle || prev?.title || cid,
        subtitle: cleanSubtitle || prev?.subtitle || '',
        year: Number.isSafeInteger(numYear) && numYear > 0 ? numYear : prev?.year || 0,
        ratingX10:
          Number.isSafeInteger(numRating) && numRating > 0 ? numRating : prev?.ratingX10 || 0,
        genres:
          Array.isArray(input.genres) && input.genres.length > 0
            ? input.genres
            : prev?.genres || [],
        runtimeMin:
          Number.isSafeInteger(numRuntime) && numRuntime > 0 ? numRuntime : prev?.runtimeMin || 0,
        thumbHash: prev?.thumbHash || b4a.alloc(0),
        posterHash,
        backdropHash,
        updatedAt: Date.now()
      })
    } catch (err) {
      throw Object.assign(new Error(err?.message || 'Invalid metadata card'), { status: 400 })
    }
  }
  const detail =
    detailCache && input.detail && typeof input.detail === 'object'
      ? mergeLocalDetail(detailCache, cid, input.detail, backdropHash)
      : null
  return { cached: true, id: cid, posterHash, backdropHash, card, detail }
}

export function createMetaCaches(ctx, isSeedFull) {
  const isWorklet = Boolean(ctx.opts.worklet)
  const explicitArtMax = Number(ctx.opts.artCacheMaxBytes) || 0
  const explicitCardMax = Number(ctx.opts.cardCacheMax) || 0
  const explicitDetailMax = Number(ctx.opts.detailCacheMax) || 0
  const baseArtBytes = isWorklet ? 64 * 1024 * 1024 : 256 * 1024 * 1024
  const seedArtBytes = isWorklet ? 256 * 1024 * 1024 : 1024 * 1024 * 1024
  const baseCardMax = isWorklet ? 2000 : 8000
  const seedCardMax = isWorklet ? 10_000 : 40_000
  const baseDetailMax = isWorklet ? 1000 : 4000
  const seedDetailMax = isWorklet ? 5_000 : 20_000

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

  const artCache = createArtDiskCache(join(ctx.opts.storage, 'art-cache'), desiredArtMax())
  const cardCache = createCardDiskCache(join(ctx.opts.storage, 'meta-card-cache'), desiredCardMax())
  const detailCache = createDetailDiskCache(
    join(ctx.opts.storage, 'meta-detail-cache'),
    desiredDetailMax()
  )

  function applyLimits() {
    artCache.setMaxBytes(desiredArtMax())
    cardCache.setMaxEntries(desiredCardMax())
    detailCache.setMaxEntries(desiredDetailMax())
  }

  function limits() {
    return {
      artMaxBytes: artCache.getMaxBytes(),
      cardMaxEntries: cardCache.getMaxEntries(),
      detailMaxEntries: detailCache.getMaxEntries()
    }
  }

  const removedMeta = new Set()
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
