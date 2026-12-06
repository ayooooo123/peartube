import b4a from 'b4a'
import { httpJson } from './external/http-client.js'

export const DEFAULT_INTRODB_URL = 'https://api.introdb.app'
export const MAX_SEGMENTS_BYTES = 4096
export const INTRODB_TIMEOUT_MS = 5_000
export const INTRODB_MAX_RESPONSE_BYTES = 64 * 1024
export const SEGMENTS_POSITIVE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const SEGMENTS_NEGATIVE_TTL_MS = 6 * 60 * 60 * 1000
export const SEGMENTS_TEMP_ERROR_BACKOFF_MS = 30_000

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

function parseStrictBool(raw) {
  if (raw === undefined) return { ok: true, value: false }
  if (typeof raw === 'boolean') return { ok: true, value: raw }
  return { ok: false, value: false }
}

function parseStrictWireSpan(raw) {
  if (raw === null) return { ok: true, value: null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, value: null }
  const { startMs, endMs } = raw
  if (!Number.isSafeInteger(startMs) || !Number.isSafeInteger(endMs)) {
    return { ok: false, value: null }
  }
  if (startMs < 0 || startMs >= endMs || endMs > MAX_SEGMENT_MS) {
    return { ok: false, value: null }
  }
  return { ok: true, value: { startMs, endMs } }
}

function parseStrictSpan(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  const span = normalizeSegmentSpan(raw)
  return span ? { ok: true, value: span } : { ok: false, value: null }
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
  const rawImdbVal = params?.imdbId !== undefined ? params.imdbId : params?.imdb_id
  if (typeof rawImdbVal !== 'string') {
    throw Object.assign(new Error('Invalid imdbId (expected tt followed by 5-12 digits)'), {
      status: 400
    })
  }
  const rawImdb = rawImdbVal.trim().toLowerCase()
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

function validateSegmentsFields(src) {
  const intro = parseStrictSpan(src.intro)
  const recap = parseStrictSpan(src.recap)
  const outro = parseStrictSpan(src.outro)
  const postCredits = parseStrictSpan(
    src.postCredits !== undefined ? src.postCredits : src.post_credits
  )
  const noIntro = parseStrictBool(src.noIntro !== undefined ? src.noIntro : src.no_intro)
  const noRecap = parseStrictBool(src.noRecap !== undefined ? src.noRecap : src.no_recap)
  const noOutro = parseStrictBool(src.noOutro !== undefined ? src.noOutro : src.no_outro)
  if (
    !intro.ok ||
    !recap.ok ||
    !outro.ok ||
    !postCredits.ok ||
    !noIntro.ok ||
    !noRecap.ok ||
    !noOutro.ok
  ) {
    return null
  }
  return {
    intro: intro.value,
    recap: recap.value,
    outro: outro.value,
    postCredits: postCredits.value,
    noIntro: noIntro.value,
    noRecap: noRecap.value,
    noOutro: noOutro.value
  }
}

function validateWireFields(src) {
  const intro = parseStrictWireSpan(src.intro)
  const recap = parseStrictWireSpan(src.recap)
  const outro = parseStrictWireSpan(src.outro)
  const postCredits = parseStrictWireSpan(src.postCredits)
  if (!intro.ok || !recap.ok || !outro.ok || !postCredits.ok) return null
  if (
    typeof src.noIntro !== 'boolean' ||
    typeof src.noRecap !== 'boolean' ||
    typeof src.noOutro !== 'boolean'
  ) {
    return null
  }
  return {
    intro: intro.value,
    recap: recap.value,
    outro: outro.value,
    postCredits: postCredits.value,
    noIntro: src.noIntro,
    noRecap: src.noRecap,
    noOutro: src.noOutro
  }
}

function validateUpstreamSegmentsPayload(data, req) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const rawImdb = data.imdbId !== undefined ? data.imdbId : data.imdb_id
  if (rawImdb !== undefined) {
    if (typeof rawImdb !== 'string' || rawImdb.trim().toLowerCase() !== req.imdbId) return null
  }
  const rawMediaType = data.mediaType !== undefined ? data.mediaType : data.media_type
  if (rawMediaType !== undefined) {
    if (typeof rawMediaType !== 'string') return null
    const cleanType = rawMediaType.trim().toLowerCase()
    if (req.isMovie && cleanType !== 'movie') return null
    if (!req.isMovie && cleanType !== 'tv' && cleanType !== 'series' && cleanType !== 'episode') {
      return null
    }
  }
  const rawIsMovie = data.isMovie !== undefined ? data.isMovie : data.is_movie
  if (rawIsMovie !== undefined) {
    if (typeof rawIsMovie !== 'boolean' || rawIsMovie !== Boolean(req.isMovie)) return null
  }
  if (req.isMovie) {
    if (data.season !== undefined && data.season !== null && data.season !== 0) return null
    if (data.episode !== undefined && data.episode !== null && data.episode !== 0) return null
  } else {
    if (data.season !== undefined && data.season !== null) {
      if (parsePositiveInt(data.season) !== req.season) return null
    }
    if (data.episode !== undefined && data.episode !== null) {
      if (parsePositiveInt(data.episode) !== req.episode) return null
    }
  }
  const fields = validateSegmentsFields(data)
  if (!fields) return null
  if (!hasSegmentsData(fields)) {
    // Only cache a 200 miss when it matches IntroDB's documented all-null response shape.
    if (data.intro !== null || data.recap !== null || data.outro !== null) return null
  }
  return {
    imdbId: req.imdbId,
    season: req.isMovie ? null : req.season,
    episode: req.isMovie ? null : req.episode,
    isMovie: Boolean(req.isMovie),
    source: 'introdb',
    ...fields
  }
}

export function normalizeSegmentsPayload(raw, req, source = 'introdb') {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const noIntro = parseStrictBool(src.noIntro !== undefined ? src.noIntro : src.no_intro)
  const noRecap = parseStrictBool(src.noRecap !== undefined ? src.noRecap : src.no_recap)
  const noOutro = parseStrictBool(src.noOutro !== undefined ? src.noOutro : src.no_outro)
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
    noIntro: noIntro.ok ? noIntro.value : false,
    noRecap: noRecap.ok ? noRecap.value : false,
    noOutro: noOutro.ok ? noOutro.value : false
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
  const fields = validateSegmentsFields(record || {})
  if (!fields) throw new Error('Invalid segments payload fields')
  const normalized = {
    imdbId: req.imdbId,
    season: req.isMovie ? null : req.season,
    episode: req.isMovie ? null : req.episode,
    isMovie: Boolean(req.isMovie),
    ...fields
  }
  const hasCachedAt =
    typeof record?.cachedAt === 'number' && Number.isFinite(record.cachedAt) && record.cachedAt >= 0
  const cachedAt = hasCachedAt ? Math.floor(record.cachedAt) : Date.now()
  const ttl = hasSegmentsData(normalized) ? SEGMENTS_POSITIVE_TTL_MS : SEGMENTS_NEGATIVE_TTL_MS
  const hasExpiresAt =
    typeof record?.expiresAt === 'number' &&
    Number.isFinite(record.expiresAt) &&
    record.expiresAt > cachedAt
  const maxExpiresAt = cachedAt + SEGMENTS_POSITIVE_TTL_MS
  const expiresAt = hasExpiresAt
    ? Math.min(Math.floor(record.expiresAt), maxExpiresAt)
    : cachedAt + ttl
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
    cachedAt,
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
  if (typeof parsed.id !== 'string') return null
  const keyInfo = parseSegmentsKey(parsed.id)
  if (!keyInfo || parsed.id !== keyInfo.key) return null
  if (expectedKey && keyInfo.key !== expectedKey) return null
  if (typeof parsed.imdbId !== 'string' || parsed.imdbId !== keyInfo.imdbId) return null
  if (typeof parsed.isMovie !== 'boolean' || parsed.isMovie !== keyInfo.isMovie) return null
  if (keyInfo.isMovie) {
    if (parsed.season !== null || parsed.episode !== null) return null
  } else if (
    !Number.isSafeInteger(parsed.season) ||
    !Number.isSafeInteger(parsed.episode) ||
    parsed.season !== keyInfo.season ||
    parsed.episode !== keyInfo.episode
  ) {
    return null
  }
  if (!Number.isSafeInteger(parsed.cachedAt) || parsed.cachedAt < 0) return null
  if (!Number.isSafeInteger(parsed.expiresAt)) return null
  const { cachedAt, expiresAt } = parsed
  if (
    expiresAt <= now ||
    expiresAt <= cachedAt ||
    expiresAt > now + SEGMENTS_POSITIVE_TTL_MS ||
    expiresAt - cachedAt > SEGMENTS_POSITIVE_TTL_MS
  ) {
    return null
  }
  const fields = validateWireFields(parsed)
  if (!fields) return null
  const normalized = {
    imdbId: keyInfo.imdbId,
    season: keyInfo.isMovie ? null : keyInfo.season,
    episode: keyInfo.isMovie ? null : keyInfo.episode,
    isMovie: keyInfo.isMovie,
    source: 'p2p',
    ...fields
  }
  if (requireData && !hasSegmentsData(normalized)) return null
  return {
    id: keyInfo.key,
    ...normalized,
    cachedAt,
    expiresAt
  }
}

export function formatSegmentsResponse(record, req, source) {
  return normalizeSegmentsPayload(record, req, source)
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
    allowPrivate = undefined,
    allowHop = undefined
  } = {}
) {
  const url = buildIntroDbUrl(req, baseUrl)
  if (!url) {
    return {
      ok: false,
      found: false,
      cacheNegative: false,
      temporaryError: true,
      record: emptySegmentsResponse(req)
    }
  }
  try {
    const opts = {
      timeoutMs,
      maxBytes: INTRODB_MAX_RESPONSE_BYTES
    }
    if (allowPrivate !== undefined) opts.allowPrivate = allowPrivate
    if (typeof allowHop === 'function') opts.allowHop = allowHop
    const res = await fetchJson(url, opts)
    if (res?.status === 200) {
      const validated = validateUpstreamSegmentsPayload(res.data, req)
      if (!validated) {
        return {
          ok: false,
          found: false,
          cacheNegative: false,
          temporaryError: true,
          record: emptySegmentsResponse(req)
        }
      }
      const hasData = hasSegmentsData(validated)
      return {
        ok: true,
        found: hasData,
        cacheNegative: !hasData,
        temporaryError: false,
        record: hasData ? validated : emptySegmentsResponse(req)
      }
    }
    return {
      ok: false,
      found: false,
      cacheNegative: false,
      temporaryError: true,
      record: emptySegmentsResponse(req)
    }
  } catch (err) {
    void err
    return {
      ok: false,
      found: false,
      cacheNegative: false,
      temporaryError: true,
      record: emptySegmentsResponse(req)
    }
  }
}
