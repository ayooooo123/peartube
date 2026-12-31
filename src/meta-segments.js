import b4a from 'b4a'
import { logger } from '#logger'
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
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
const sameLowerStr = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  a.trim().toLowerCase() === b.trim().toLowerCase()
const sameStrict = (a, b) => a === b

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
  if (
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < 0 ||
    startMs >= endMs ||
    endMs > MAX_SEGMENT_MS
  )
    return { ok: false, value: null }
  return { ok: true, value: { startMs, endMs } }
}

function parseStrictSpan(raw) {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  const span = normalizeSegmentSpan(raw)
  return span ? { ok: true, value: span } : { ok: false, value: null }
}

function parsePositiveInt(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 1 && raw <= 9999 ? raw : null
  if (typeof raw === 'string') {
    const clean = raw.trim()
    if (!POS_INT_RE.test(clean)) return null
    const parsed = Number.parseInt(clean, 10)
    return parsed >= 1 && parsed <= 9999 ? parsed : null
  }
  return null
}

function readAliased(data, snake, camel, same) {
  const hasS = hasOwn(data, snake)
  const hasC = hasOwn(data, camel)
  if (!hasS && !hasC) return { ok: true, present: false, value: undefined }
  if (hasS && hasC && !same(data[snake], data[camel]))
    return { ok: false, present: true, value: undefined }
  return { ok: true, present: true, value: hasS ? data[snake] : data[camel] }
}

export function parseSegmentsRequest(params = {}) {
  const rawImdbVal = params?.imdbId !== undefined ? params.imdbId : params?.imdb_id
  const rawImdb = typeof rawImdbVal === 'string' ? rawImdbVal.trim().toLowerCase() : ''
  if (!IMDB_ID_RE.test(rawImdb)) {
    throw Object.assign(new Error('Invalid imdbId (expected tt followed by 5-12 digits)'), {
      status: 400
    })
  }
  if (parseBoolFlag(params?.isMovie ?? params?.is_movie))
    return { imdbId: rawImdb, season: null, episode: null, isMovie: true }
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
  return req.isMovie
    ? `segments:${req.imdbId}:movie`
    : `segments:${req.imdbId}:s${req.season}e${req.episode}`
}

export function parseSegmentsKey(rawKey) {
  if (typeof rawKey !== 'string') return null
  const m = rawKey.trim().toLowerCase().match(SEGMENTS_KEY_RE)
  if (!m) return null
  const imdbId = m[1]
  if (m[2] === 'movie')
    return { key: `segments:${imdbId}:movie`, imdbId, season: null, episode: null, isMovie: true }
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

export function normalizeSegmentSpan(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rawStart = raw.startMs !== undefined ? raw.startMs : raw.start_ms
  const rawEnd = raw.endMs !== undefined ? raw.endMs : raw.end_ms
  if (
    typeof rawStart !== 'number' ||
    typeof rawEnd !== 'number' ||
    !Number.isFinite(rawStart) ||
    !Number.isFinite(rawEnd) ||
    rawStart < 0 ||
    rawEnd > MAX_SEGMENT_MS
  )
    return null
  const startMs = Math.round(rawStart)
  const endMs = Math.round(rawEnd)
  return startMs < 0 || startMs >= endMs || endMs > MAX_SEGMENT_MS ? null : { startMs, endMs }
}

const reqShape = (req) => ({
  imdbId: req.imdbId,
  season: req.isMovie ? null : req.season,
  episode: req.isMovie ? null : req.episode,
  isMovie: Boolean(req.isMovie)
})

export function emptySegmentsResponse(req, source = 'none') {
  return {
    ...reqShape(req),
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

function validateSegmentsFields(src, { wire = false } = {}) {
  const spanFn = wire ? parseStrictWireSpan : parseStrictSpan
  const intro = spanFn(src.intro)
  const recap = spanFn(src.recap)
  const outro = spanFn(src.outro)
  const postCredits = spanFn(
    !wire && src.postCredits === undefined ? src.post_credits : src.postCredits
  )
  if (!intro.ok || !recap.ok || !outro.ok || !postCredits.ok) return null
  if (wire) {
    if (
      typeof src.noIntro !== 'boolean' ||
      typeof src.noRecap !== 'boolean' ||
      typeof src.noOutro !== 'boolean'
    )
      return null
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
  const noIntro = parseStrictBool(src.noIntro !== undefined ? src.noIntro : src.no_intro)
  const noRecap = parseStrictBool(src.noRecap !== undefined ? src.noRecap : src.no_recap)
  const noOutro = parseStrictBool(src.noOutro !== undefined ? src.noOutro : src.no_outro)
  if (!noIntro.ok || !noRecap.ok || !noOutro.ok) return null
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

export function normalizeSegmentsPayload(raw, req, source = 'introdb') {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const noIntro = parseStrictBool(src.noIntro !== undefined ? src.noIntro : src.no_intro)
  const noRecap = parseStrictBool(src.noRecap !== undefined ? src.noRecap : src.no_recap)
  const noOutro = parseStrictBool(src.noOutro !== undefined ? src.noOutro : src.no_outro)
  return {
    ...reqShape(req),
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
  const normalized = { ...reqShape(req), ...fields }
  const hasCachedAt =
    typeof record?.cachedAt === 'number' && Number.isFinite(record.cachedAt) && record.cachedAt >= 0
  const cachedAt = hasCachedAt ? Math.floor(record.cachedAt) : Date.now()
  const ttl = hasSegmentsData(normalized) ? SEGMENTS_POSITIVE_TTL_MS : SEGMENTS_NEGATIVE_TTL_MS
  const hasExpiresAt =
    typeof record?.expiresAt === 'number' &&
    Number.isFinite(record.expiresAt) &&
    record.expiresAt > cachedAt
  const expiresAt = hasExpiresAt
    ? Math.min(Math.floor(record.expiresAt), cachedAt + SEGMENTS_POSITIVE_TTL_MS)
    : cachedAt + ttl
  const buf = b4a.from(JSON.stringify({ v: 1, id, ...normalized, cachedAt, expiresAt }), 'utf8')
  if (buf.byteLength > MAX_SEGMENTS_BYTES)
    throw new Error(`Segments cache record exceeds ${MAX_SEGMENTS_BYTES} bytes`)
  return buf
}

export function decodeSegmentsCacheRecord(
  buf,
  { now = Date.now(), expectedKey = null, requireData = false } = {}
) {
  if (!b4a.isBuffer(buf) || buf.byteLength === 0 || buf.byteLength > MAX_SEGMENTS_BYTES) return null
  let parsed
  try {
    parsed = JSON.parse(b4a.toString(buf, 'utf8'))
  } catch (err) {
    logger.debug('segments cache JSON parse failed:', err?.message || err)
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== 1) return null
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
  )
    return null
  const fields = validateSegmentsFields(parsed, { wire: true })
  if (!fields) return null
  const normalized = { ...reqShape(keyInfo), source: 'p2p', ...fields }
  if (requireData && !hasSegmentsData(normalized)) return null
  return { id: keyInfo.key, ...normalized, cachedAt, expiresAt }
}

function validateUpstreamSegmentsPayload(data, req) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const sameSpanRaw = (a, b) => {
    if (a === null && b === null) return true
    const sa = normalizeSegmentSpan(a)
    const sb = normalizeSegmentSpan(b)
    return Boolean(sa && sb && sa.startMs === sb.startMs && sa.endMs === sb.endMs)
  }
  const imdb = readAliased(data, 'imdb_id', 'imdbId', sameLowerStr)
  const mediaType = readAliased(data, 'media_type', 'mediaType', sameLowerStr)
  const isMovie = readAliased(data, 'is_movie', 'isMovie', sameStrict)
  const postRaw = readAliased(data, 'post_credits', 'postCredits', sameSpanRaw)
  const noIntroRaw = readAliased(data, 'no_intro', 'noIntro', sameStrict)
  const noRecapRaw = readAliased(data, 'no_recap', 'noRecap', sameStrict)
  const noOutroRaw = readAliased(data, 'no_outro', 'noOutro', sameStrict)
  if (
    !imdb.ok ||
    !mediaType.ok ||
    !isMovie.ok ||
    !postRaw.ok ||
    !noIntroRaw.ok ||
    !noRecapRaw.ok ||
    !noOutroRaw.ok
  )
    return null
  if (
    imdb.present &&
    (typeof imdb.value !== 'string' || imdb.value.trim().toLowerCase() !== req.imdbId)
  )
    return null
  if (mediaType.present) {
    if (typeof mediaType.value !== 'string') return null
    const cleanType = mediaType.value.trim().toLowerCase()
    const validType = req.isMovie
      ? cleanType === 'movie'
      : cleanType === 'tv' || cleanType === 'series' || cleanType === 'episode'
    if (!validType) return null
  }
  if (
    isMovie.present &&
    (typeof isMovie.value !== 'boolean' || isMovie.value !== Boolean(req.isMovie))
  )
    return null
  const hasSeason = hasOwn(data, 'season')
  const hasEpisode = hasOwn(data, 'episode')
  if (req.isMovie) {
    if ((hasSeason && data.season !== 0) || (hasEpisode && data.episode !== 0)) return null
  } else {
    if (hasSeason && (!Number.isSafeInteger(data.season) || data.season !== req.season)) return null
    if (hasEpisode && (!Number.isSafeInteger(data.episode) || data.episode !== req.episode))
      return null
  }
  const fields = validateSegmentsFields({
    intro: data.intro,
    recap: data.recap,
    outro: data.outro,
    postCredits: postRaw.value,
    noIntro: noIntroRaw.value,
    noRecap: noRecapRaw.value,
    noOutro: noOutroRaw.value
  })
  if (!fields) return null
  if (!hasSegmentsData(fields)) {
    // 6-hour negative cache requires the complete documented IntroDB all-null schema.
    const fullAllNull =
      imdb.present &&
      mediaType.present &&
      isMovie.present &&
      hasSeason &&
      hasEpisode &&
      hasOwn(data, 'intro') &&
      data.intro === null &&
      hasOwn(data, 'recap') &&
      data.recap === null &&
      hasOwn(data, 'outro') &&
      data.outro === null &&
      postRaw.present &&
      postRaw.value === null &&
      noIntroRaw.present &&
      noRecapRaw.present &&
      noOutroRaw.present
    if (!fullAllNull) return null
  }
  return { ...reqShape(req), source: 'introdb', ...fields }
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

const tempErrResult = (req) => ({
  ok: false,
  found: false,
  cacheNegative: false,
  temporaryError: true,
  record: emptySegmentsResponse(req)
})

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
  if (!url) return tempErrResult(req)
  try {
    const opts = { timeoutMs, maxBytes: INTRODB_MAX_RESPONSE_BYTES }
    if (allowPrivate !== undefined) opts.allowPrivate = allowPrivate
    if (typeof allowHop === 'function') opts.allowHop = allowHop
    const res = await fetchJson(url, opts)
    if (res?.status !== 200) return tempErrResult(req)
    const validated = validateUpstreamSegmentsPayload(res.data, req)
    if (!validated) return tempErrResult(req)
    const hasData = hasSegmentsData(validated)
    return {
      ok: true,
      found: hasData,
      cacheNegative: !hasData,
      temporaryError: false,
      record: hasData ? validated : emptySegmentsResponse(req)
    }
  } catch (err) {
    logger.debug('introdb segments fetch failed:', err?.message || err)
    return tempErrResult(req)
  }
}
