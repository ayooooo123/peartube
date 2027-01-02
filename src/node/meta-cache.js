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
import { logger } from '#logger'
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
import {
  MAX_SEGMENTS_BYTES,
  decodeSegmentsCacheRecord,
  encodeSegmentsCacheRecord
} from '../meta-segments.js'
import { asMimeCode } from './meta-helpers.js'

const ART_MAGIC_0 = 0x50
const ART_MAGIC_1 = 0x41
const ART_HEADER_BYTES = 8
const MAX_CACHE_ART_BYTES = 256 * 1024

function createLruFileStore(
  dir,
  ext,
  { maxEntries = 0, maxBytes: initialMaxBytes = 0, ensureDirOnInit = false }
) {
  let limitEntries = maxEntries > 0 ? Math.max(1, Math.floor(Number(maxEntries) || 1)) : 0
  let maxBytes =
    Number(initialMaxBytes) > 0 ? Math.max(512, Math.floor(Number(initialMaxBytes))) : 0
  const index = new Map() // hashHex -> byteSize (insertion order = LRU, oldest first)
  let totalBytes = 0
  let tmpSeq = 0
  const fileFor = (h) => join(dir, `${h}${ext}`)

  function unlinkQuiet(path, label) {
    try {
      unlinkSync(path)
      return true
    } catch (err) {
      if (err?.code !== 'ENOENT') logger.debug(label, err?.code || err?.message || err)
      return false
    }
  }

  function dropHash(h) {
    const sz = index.get(h) || 0
    index.delete(h)
    totalBytes = Math.max(0, totalBytes - sz)
    unlinkQuiet(fileFor(h), 'meta-cache dropHash unlink failed:')
  }

  function evict() {
    while (
      (limitEntries > 0 && index.size > limitEntries) ||
      (maxBytes > 0 && totalBytes > maxBytes && index.size > 0)
    ) {
      const oldest = index.keys().next().value
      if (!oldest) break
      dropHash(oldest)
    }
  }

  try {
    if (ensureDirOnInit) mkdirSync(dir, { recursive: true })
    const entries = []
    for (const name of readdirSync(dir)) {
      if (name.includes('.tmp.')) {
        unlinkQuiet(join(dir, name), 'meta-cache tmp cleanup failed:')
        continue
      }
      if (!name.endsWith(ext)) continue
      const h = name.slice(0, -ext.length).toLowerCase()
      if (!HEX64.test(h)) continue
      try {
        const st = statSync(join(dir, name))
        if (st.isFile()) entries.push({ h, size: st.size, mtimeMs: st.mtimeMs })
      } catch (err) {
        logger.debug('meta-cache init stat failed:', err?.message || err)
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
    for (const e of entries) {
      index.set(e.h, e.size)
      totalBytes += e.size
    }
    evict()
  } catch (err) {
    if (err?.code !== 'ENOENT') logger.debug('meta-cache init scan failed:', err?.message || err)
  }

  function touch(h, sz) {
    if (index.has(h)) {
      totalBytes = Math.max(0, totalBytes - index.get(h))
      index.delete(h)
    }
    index.set(h, sz)
    totalBytes += sz
  }

  function read(h) {
    try {
      return readFileSync(fileFor(h))
    } catch (err) {
      if (err?.code !== 'ENOENT') logger.debug('meta-cache read failed:', err?.message || err)
      return null
    }
  }

  function write(h, payload) {
    const tmpPath = join(dir, `${h}.tmp.${process.pid}.${++tmpSeq}`)
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(tmpPath, payload, { mode: 0o600 })
      renameSync(tmpPath, fileFor(h))
      touch(h, payload.byteLength)
      evict()
    } catch (err) {
      logger.debug('meta-cache write failed:', err?.message || err)
      unlinkQuiet(tmpPath, 'meta-cache tmp unlink failed:')
    }
  }

  function clear() {
    let freed = 0
    for (const h of [...index.keys()]) {
      const sz = index.get(h) || 0
      index.delete(h)
      if (unlinkQuiet(fileFor(h), 'meta-cache clear unlink failed:')) freed += sz
    }
    totalBytes = 0
    return freed
  }

  return {
    read,
    write,
    touch,
    remove: dropHash,
    clear,
    setMaxEntries(nextMax) {
      limitEntries = Math.max(1, Math.floor(Number(nextMax) || 1))
      evict()
      return limitEntries
    },
    getMaxEntries: () => limitEntries,
    setMaxBytes(nextMaxBytes, minBytes = 512) {
      maxBytes =
        minBytes === 512 && !(Number(nextMaxBytes) > 0)
          ? 0
          : Math.max(minBytes, Math.floor(Number(nextMaxBytes) || minBytes))
      evict()
      return maxBytes
    },
    getMaxBytes: () => maxBytes,
    getTotalBytes: () => totalBytes
  }
}

export function createArtDiskCache(dir, initialMaxBytes) {
  const store = createLruFileStore(dir, '.art', {
    maxBytes: Math.max(1024, Number(initialMaxBytes) || 1024)
  })

  function get(hashHex) {
    const raw = store.read(hashHex)
    if (!raw) return null
    if (
      raw.byteLength <= ART_HEADER_BYTES ||
      raw.byteLength > ART_HEADER_BYTES + MAX_ART_BYTES ||
      raw[0] !== ART_MAGIC_0 ||
      raw[1] !== ART_MAGIC_1
    ) {
      store.remove(hashHex)
      return null
    }
    const mime = ART_MIMES[raw[2]]
    const width = (raw[4] << 8) | raw[5]
    const height = (raw[6] << 8) | raw[7]
    const bytes = b4a.from(raw.subarray(ART_HEADER_BYTES))
    if (!mime || artHashHex(bytes) !== hashHex) {
      store.remove(hashHex)
      return null
    }
    store.touch(hashHex, raw.byteLength)
    return { bytes, mime, width, height, hash: hashHex, cached: true }
  }

  function put(hashHex, bytes, { mimeCode, width = 0, height = 0 }) {
    const totalLen = ART_HEADER_BYTES + bytes.byteLength
    if (totalLen > store.getMaxBytes()) return
    const hdr = b4a.alloc(ART_HEADER_BYTES)
    hdr[0] = ART_MAGIC_0
    hdr[1] = ART_MAGIC_1
    hdr[2] = mimeCode
    hdr[4] = (width >> 8) & 0xff
    hdr[5] = width & 0xff
    hdr[6] = (height >> 8) & 0xff
    hdr[7] = height & 0xff
    store.write(hashHex, b4a.concat([hdr, bytes]))
  }

  return {
    get,
    put,
    remove: store.remove,
    clear: store.clear,
    setMaxBytes: (n) => store.setMaxBytes(Math.max(1024, Number(n) || 1024), 1024),
    getMaxBytes: store.getMaxBytes
  }
}

function createRecordDiskCache(
  dir,
  ext,
  { maxEntries: initialMaxEntries, maxBytes: initialMaxBytes = 0, encode, decode }
) {
  const store = createLruFileStore(dir, ext, {
    maxEntries: initialMaxEntries,
    maxBytes: initialMaxBytes,
    ensureDirOnInit: true
  })
  const keyHash = (cid) => artHashHex(b4a.from(cid))

  function get(cid) {
    const h = keyHash(cid)
    const raw = store.read(h)
    if (!raw) return null
    try {
      const rec = decode(raw)
      if (!rec || rec.id !== cid) {
        store.remove(h)
        return null
      }
      store.touch(h, raw.byteLength)
      return rec
    } catch (err) {
      logger.debug('meta-cache record decode failed, evicting:', err?.message || err)
      store.remove(h)
      return null
    }
  }

  function put(record) {
    const encoded = encode(record)
    const decoded = decode(encoded)
    const maxBytes = store.getMaxBytes()
    if (maxBytes > 0 && encoded.byteLength > maxBytes) return decoded
    store.write(keyHash(decoded.id), encoded)
    return decoded
  }

  return {
    get,
    put,
    remove: (cid) => store.remove(keyHash(cid)),
    clear: store.clear,
    setMaxEntries: store.setMaxEntries,
    getMaxEntries: store.getMaxEntries,
    setMaxBytes: (n) => store.setMaxBytes(n, 512),
    getMaxBytes: store.getMaxBytes,
    getTotalBytes: store.getTotalBytes
  }
}

export function createCardDiskCache(dir, maxCards = 4000) {
  return createRecordDiskCache(dir, '.card', {
    maxEntries: maxCards,
    encode: encodeCard,
    decode: decodeCard
  })
}

export function createDetailDiskCache(dir, maxDetails = 2000, maxBytes = 0) {
  return createRecordDiskCache(dir, '.detail', {
    maxEntries: maxDetails,
    maxBytes,
    encode: encodeDetail,
    decode: decodeDetail
  })
}

export function createSegmentsDiskCache(dir, maxEntries = 4000, maxBytes = 4 * 1024 * 1024) {
  return createRecordDiskCache(dir, '.seg', {
    maxEntries,
    maxBytes,
    encode: (record) => {
      const buf = encodeSegmentsCacheRecord(record)
      if (buf.byteLength > MAX_SEGMENTS_BYTES) {
        throw new Error(`Segments cache record exceeds ${MAX_SEGMENTS_BYTES} bytes`)
      }
      return buf
    },
    decode: (buf) => decodeSegmentsCacheRecord(buf)
  })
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
  const hasRealTitle = Boolean(cleanTitle || prev?.title)
  const hasCardUpdate = Boolean(
    hasRealTitle &&
    (prev ||
      posterHash ||
      backdropHash ||
      cleanTitle ||
      cleanSubtitle ||
      (Number.isSafeInteger(numYear) && numYear > 0) ||
      (Number.isSafeInteger(numRating) && numRating > 0) ||
      (Number.isSafeInteger(numRuntime) && numRuntime > 0) ||
      (Array.isArray(input.genres) && input.genres.length > 0))
  )
  let card = prev
  if (hasCardUpdate) {
    try {
      card = cardCache.put({
        id: cid,
        kind,
        title: cleanTitle || prev.title,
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
