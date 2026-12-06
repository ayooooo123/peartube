import b4a from 'b4a'
import { httpJson } from './external/http-client.js'
import { KIND_SEGMENTS, STATUS_BAD, STATUS_NOT_FOUND, STATUS_OK } from './meta-peer-wire.js'

export const DEFAULT_INTRODB_URL = 'https://api.introdb.app'
export const MAX_SEGMENTS_BYTES = 4096
export const INTRODB_TIMEOUT_MS = 5_000
export const INTRODB_MAX_RESPONSE_BYTES = 64 * 1024
export const SEGMENTS_POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const SEGMENTS_NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000

const MAX_SEGMENT_MS = 24 * 60 * 60 * 1000
const IMDB_ID_RE = /^tt\d{5,12}$/
const POS_INT_RE = /^[1-9]\d{0,3}$/
const SEGMENTS_KEY_RE = /^segments:(tt\d{5,12}):(?:(movie)|s([1-9]\d{0,3})e([1-9]\d{0,3}))$/

function parseBoolFlag(raw) {
  if (raw === true || raw === 1) return true
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase()
    return clean === '1' || clean === 'true'
  }
  return false
}

function parsePositiveInt(raw) {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 1 && raw <= 9999 ? raw : null
  }
  if (typeof raw === 'string') {
    const clean = raw.trim()
    if (!POS_INT_RE.test(clean)) return null
    const parsed = Number.parseInt(clean, 10)
    return parsed >= 1 && parsed <= 9999 ? parsed : null
  }
  return null
}

export function parseSegmentsRequest(params = {}) {
  const rawImdb = String(params?.imdbId ?? params?.imdb_id ?? '')
    .trim()
    .toLowerCase()
  if (!IMDB_ID_RE.test(rawImdb)) {
    throw Object.assign(new Error('Invalid imdbId (expected tt followed by 5-12 digits)'), {
      status: 400
    })
  }
  const isMovie = parseBoolFlag(params?.isMovie ?? params?.is_movie)
  if (isMovie) {
    return { imdbId: rawImdb, season: null, episode: null, isMovie: true }
  }
  const season = parsePositiveInt(params?.season)
  const episode = parsePositiveInt(params?.episode)
  if (season === null || episode === null) {
    throw Object.assign(
      new Error('season and episode must be positive integers for TV segment lookups'),
      { status: 400 }
    )
  }
  return { imdbId: rawImdb, season, episode, isMovie: false }
}

export function segmentsCacheKey(req) {
  if (req.isMovie) return `segments:${req.imdbId}:movie`
  return `segments:${req.imdbId}:s${req.season}e${req.episode}`
}

export function parseSegmentsKey(rawKey) {
  if (typeof rawKey !== 'string') return null
  const m = rawKey.trim().toLowerCase().match(SEGMENTS_KEY_RE)
  if (!m) return null
  const imdbId = m[1]
  if (m[2] === 'movie') {
    return { key: `segments:${imdbId}:movie`, imdbId, season: null, episode: null, isMovie: true }
  }
  const season = Number.parseInt(m[3], 10)
  const episode = Number.parseInt(m[4], 10)
  return {
    key: `segments:${imdbId}:s${season}e${episode}`,
    imdbId,
    season,
    episode,
    isMovie: false
  }
}

export function isValidSegmentsKey(rawKey) {
  return parseSegmentsKey(rawKey) !== null
}

export function normalizeSegmentSpan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rawStart = raw.startMs !== undefined ? raw.startMs : raw.start_ms
  const rawEnd = raw.endMs !== undefined ? raw.endMs : raw.end_ms
  if (typeof rawStart !== 'number' || typeof rawEnd !== 'number') return null
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return null
  if (rawStart < 0 || rawEnd > MAX_SEGMENT_MS) return null
  const startMs = Math.round(rawStart)
  const endMs = Math.round(rawEnd)
  if (startMs < 0 || startMs >= endMs || endMs > MAX_SEGMENT_MS) return null
  return { startMs, endMs }
}

export function emptySegmentsResponse(req, source = 'none') {
  return {
    imdbId: req.imdbId,
    season: req.isMovie ? null : req.season,
    episode: req.isMovie ? null : req.episode,
    isMovie: Boolean(req.isMovie),
    source,
    intro: null,
    recap: null,
    outro: null,
    postCredits: null,
    noIntro: false,
    noRecap: false,
    noOutro: false
  }
}

export function normalizeSegmentsPayload(raw, req, source = 'introdb') {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    imdbId: req.imdbId,
    season: req.isMovie ? null : req.season,
    episode: req.isMovie ? null : req.episode,
    isMovie: Boolean(req.isMovie),
    source,
    intro: normalizeSegmentSpan(src.intro),
    recap: normalizeSegmentSpan(src.recap),
    outro: normalizeSegmentSpan(src.outro),
    postCredits: normalizeSegmentSpan(
      src.postCredits !== undefined ? src.postCredits : src.post_credits
    ),
    noIntro: Boolean(src.noIntro !== undefined ? src.noIntro : src.no_intro),
    noRecap: Boolean(src.noRecap !== undefined ? src.noRecap : src.no_recap),
    noOutro: Boolean(src.noOutro !== undefined ? src.noOutro : src.no_outro)
  }
}

export function hasSegmentsData(rec) {
  if (!rec || typeof rec !== 'object') return false
  return Boolean(
    rec.intro ||
    rec.recap ||
    rec.outro ||
    rec.postCredits ||
    rec.noIntro ||
    rec.noRecap ||
    rec.noOutro
  )
}

export function encodeSegmentsCacheRecord(record) {
  const req = parseSegmentsRequest(record)
  const id = segmentsCacheKey(req)
  const normalized = normalizeSegmentsPayload(record, req, 'p2p')
  const now = Number.isFinite(record?.cachedAt) ? Math.floor(record.cachedAt) : Date.now()
  const ttl = hasSegmentsData(normalized) ? SEGMENTS_POSITIVE_TTL_MS : SEGMENTS_NEGATIVE_TTL_MS
  const expiresAt = Number.isFinite(record?.expiresAt) ? Math.floor(record.expiresAt) : now + ttl
  const wire = {
    v: 1,
    id,
    imdbId: normalized.imdbId,
    season: normalized.season,
    episode: normalized.episode,
    isMovie: normalized.isMovie,
    intro: normalized.intro,
    recap: normalized.recap,
    outro: normalized.outro,
    postCredits: normalized.postCredits,
    noIntro: normalized.noIntro,
    noRecap: normalized.noRecap,
    noOutro: normalized.noOutro,
    cachedAt: now,
    expiresAt
  }
  const buf = b4a.from(JSON.stringify(wire), 'utf8')
  if (buf.byteLength > MAX_SEGMENTS_BYTES) {
    throw new Error(`Segments cache record exceeds ${MAX_SEGMENTS_BYTES} bytes`)
  }
  return buf
}

export function decodeSegmentsCacheRecord(
  buf,
  { now = Date.now(), expectedKey = null, requireData = false } = {}
) {
  if (!b4a.isBuffer(buf) || buf.byteLength === 0 || buf.byteLength > MAX_SEGMENTS_BYTES) {
    return null
  }
  let parsed
  try {
    parsed = JSON.parse(b4a.toString(buf, 'utf8'))
  } catch (err) {
    void err
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1) {
    return null
  }
  const keyInfo = parseSegmentsKey(parsed.id)
  if (!keyInfo) return null
  if (expectedKey && keyInfo.key !== expectedKey) return null
  if (typeof parsed.expiresAt !== 'number' || !Number.isFinite(parsed.expiresAt)) return null
  if (parsed.expiresAt <= now) return null
  const normalized = normalizeSegmentsPayload(parsed, keyInfo, 'p2p')
  if (requireData && !hasSegmentsData(normalized)) return null
  return {
    id: keyInfo.key,
    ...normalized,
    cachedAt: Number.isFinite(parsed.cachedAt) ? Math.floor(parsed.cachedAt) : now,
    expiresAt: Math.floor(parsed.expiresAt)
  }
}

export function formatSegmentsResponse(record, req, source) {
  const normalized = normalizeSegmentsPayload(record, req, source)
  return normalized
}

export function buildIntroDbUrl(req, baseUrl = '') {
  const base = String(baseUrl || process.env.PEARTUBE_INTRODB_URL || DEFAULT_INTRODB_URL)
    .trim()
    .replace(/\/+$/, '')
  if (!base) return ''
  const qs = req.isMovie
    ? `imdb_id=${encodeURIComponent(req.imdbId)}&is_movie=true`
    : `imdb_id=${encodeURIComponent(req.imdbId)}&season=${req.season}&episode=${req.episode}`
  return `${base}/segments?${qs}`
}

export async function fetchIntroDbSegments(
  req,
  {
    fetchJson = httpJson,
    baseUrl = '',
    timeoutMs = INTRODB_TIMEOUT_MS,
    allowPrivate = undefined
  } = {}
) {
  const url = buildIntroDbUrl(req, baseUrl)
  if (!url) {
    return { ok: false, found: false, cacheNegative: false, record: emptySegmentsResponse(req) }
  }
  try {
    const opts = {
      timeoutMs,
      maxBytes: INTRODB_MAX_RESPONSE_BYTES
    }
    if (allowPrivate !== undefined) opts.allowPrivate = allowPrivate
    const res = await fetchJson(url, opts)
    if (res?.status === 404) {
      return { ok: true, found: false, cacheNegative: true, record: emptySegmentsResponse(req) }
    }
    if (
      res?.status === 200 &&
      res.data &&
      typeof res.data === 'object' &&
      !Array.isArray(res.data)
    ) {
      const record = normalizeSegmentsPayload(res.data, req, 'introdb')
      const hasData = hasSegmentsData(record)
      return {
        ok: true,
        found: hasData,
        cacheNegative: !hasData,
        record: hasData ? record : emptySegmentsResponse(req)
      }
    }
    return { ok: false, found: false, cacheNegative: false, record: emptySegmentsResponse(req) }
  } catch (err) {
    void err
    return { ok: false, found: false, cacheNegative: false, record: emptySegmentsResponse(req) }
  }
}

export function createPeerSegmentsHelpers({
  localGetSegments,
  segmentsCache,
  lru,
  queryPeers,
  sendRes,
  timeoutMs,
  peerTag,
  counters
}) {
  async function serveSegments(state, req) {
    const keyInfo = parseSegmentsKey(req.key)
    if (!keyInfo) {
      sendRes(state, { reqId: req.reqId, status: STATUS_BAD })
      return
    }
    const val = localGetSegments ? await localGetSegments(keyInfo.key) : null
    if (!val || !hasSegmentsData(val)) {
      sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND })
      return
    }
    const payload = encodeSegmentsCacheRecord(val)
    counters.requestsServed++
    sendRes(state, { reqId: req.reqId, status: STATUS_OK, payload })
  }

  function getCachedSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return null
    const hit = lru.get(keyInfo.key)
    if (!hit) return null
    if (hit.expiresAt <= Date.now()) {
      lru.delete(keyInfo.key)
      return null
    }
    counters.cacheHits++
    return { ...hit }
  }

  function invalidateSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return
    lru.delete(keyInfo.key)
  }

  async function querySegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return null
    const hit = getCachedSegments(keyInfo.key)
    if (hit) return hit
    return queryPeers(KIND_SEGMENTS, keyInfo.key, timeoutMs, (res, peerHex) => {
      const dec = decodeSegmentsCacheRecord(res.payload, {
        expectedKey: keyInfo.key,
        requireData: true
      })
      if (!dec) {
        counters.rejectedCorrupt++
        return null
      }
      try {
        segmentsCache?.put(dec)
      } catch (err) {
        void err
      }
      const out = { ...dec, source: 'p2p', peer: peerTag(peerHex) }
      lru.set(keyInfo.key, out)
      counters.peerHits++
      return { ...out }
    })
  }

  return { serveSegments, getCachedSegments, invalidateSegments, querySegments }
}

export function createMetaSegmentsStore(segmentsCache, getPeerMesh) {
  function getLocalSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    return keyInfo ? segmentsCache.get(keyInfo.key) : null
  }

  function putSegments(record) {
    const stored = segmentsCache.put(record)
    if (stored?.id) getPeerMesh()?.invalidateSegments(stored.id)
    return stored
  }

  async function getSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return null
    const localHit = segmentsCache.get(keyInfo.key)
    if (localHit) return localHit
    const mesh = getPeerMesh()
    if (!mesh) return null
    return mesh.getCachedSegments(keyInfo.key) || mesh.querySegments(keyInfo.key)
  }

  return { getLocalSegments, putSegments, getSegments }
}
