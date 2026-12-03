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
  encodeCard
} from '../meta-wire.js'
import { sniffArtHeader } from '../meta-image.js'
import { asMimeCode } from './meta-helpers.js'

const ART_MAGIC_0 = 0x50
const ART_MAGIC_1 = 0x41
const ART_HEADER_BYTES = 8
const MAX_CACHE_ART_BYTES = 256 * 1024

export function createArtDiskCache(dir, maxBytes) {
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

  return { get, put, remove }
}

export function createCardDiskCache(dir, maxCards = 4000) {
  const index = new Set()
  let tmpSeq = 0
  const keyHash = (cid) => artHashHex(b4a.from(cid))
  const fileFor = (h) => join(dir, `${h}.card`)

  function evict() {
    for (const h of index) {
      if (index.size <= maxCards) break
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
      if (!name.endsWith('.card')) continue
      const h = name.slice(0, -5).toLowerCase()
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
      const card = decodeCard(raw)
      if (card.id !== cid) return null
      index.delete(h)
      index.add(h)
      return card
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

  function put(card) {
    const encoded = encodeCard(card)
    const h = keyHash(card.id)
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
    return decodeCard(encoded)
  }

  return { get, put }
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

export function cacheLocalMeta(artCache, cardCache, input = {}) {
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
  const card = cardCache.put({
    id: cid,
    kind,
    title: cleanText(input.title || '') || prev?.title || cid,
    subtitle: cleanText(input.subtitle || '') || prev?.subtitle || '',
    year: Number.isSafeInteger(numYear) && numYear > 0 ? numYear : prev?.year || 0,
    ratingX10: Number.isSafeInteger(numRating) && numRating > 0 ? numRating : prev?.ratingX10 || 0,
    genres:
      Array.isArray(input.genres) && input.genres.length > 0 ? input.genres : prev?.genres || [],
    runtimeMin: prev?.runtimeMin || 0,
    thumbHash: prev?.thumbHash || b4a.alloc(0),
    posterHash,
    backdropHash,
    updatedAt: Date.now()
  })
  return { cached: true, id: cid, posterHash, backdropHash, card }
}
