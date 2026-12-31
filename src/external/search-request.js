// Search request parsing (free text, IMDb ids, SxxEyy), tracker cleaning and PearTube lookups for
// the unified release search (unified.js).
import b4a from 'b4a'

const TRACKER_SCHEMES = new Set(['http:', 'https:', 'udp:'])
const IMDB_QUERY = /^(?:imdb:)?(tt\d{5,10})(?::s(\d{1,2})e(\d{1,3})|:(\d{1,2}):(\d{1,3}))?$/i
const QUERY_EPISODE = /\bS(\d{1,2})[ ._-]?E(\d{1,3})(?![0-9])/i
const ACCENT_BASE =
  /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u2C60-\u2C7F\uA720-\uA7FF\u0370-\u03FF\u1F00-\u1FFF]/

function foldText(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/(.)[\u0300-\u036F]+/g, (all, base) => (ACCENT_BASE.test(base) ? base : all))
    .replace(/ı/g, 'i')
    .replace(/ς/g, 'σ')
}

export function clipUtf8(s, maxBytes) {
  const text = String(s || '')
  if (b4a.byteLength(text) <= maxBytes) return text
  let out = ''
  let bytes = 0
  for (const ch of text) {
    const len = b4a.byteLength(ch)
    if (bytes + len > maxBytes) break
    out += ch
    bytes += len
  }
  return out
}

export function normalizeSearchRequest(req = {}) {
  const rawType = String(req.type || req.mediaType || '')
    .trim()
    .toLowerCase()
  let explicitType = ''
  if (rawType === 'series' || rawType === 'show' || rawType === 'tv') explicitType = 'series'
  else if (rawType === 'movie') explicitType = 'movie'
  const queryText = String(req.query ?? req.q ?? req.title ?? '').trim()
  const out = { ...req, query: String(req.query ?? req.q ?? '').trim() }
  if (explicitType) out.type = explicitType
  if (!out.id && !out.imdbId && IMDB_QUERY.test(queryText)) {
    out.id = queryText
  }
  // A free-text `Show S01E02` asks for that episode of a series (clients may send only `query`).
  const se = out.id || out.imdbId ? null : QUERY_EPISODE.exec(queryText)
  if (se && (out.season === undefined || out.season === null || out.season === '')) {
    out.season = Number(se[1])
    out.episode = Number(se[2])
    if (!explicitType) out.type = 'series'
  }
  return { req: out, explicitType: explicitType || (se ? 'series' : ''), queryText }
}

export function wordsForMagnet(q) {
  return foldText(q)
    .slice(0, 120)
    .split(/[^a-z0-9\u00C0-\u024F\u0370-\u03FF\u0400-\u04FF]+/i)
    .filter((w) => w.length >= 2)
    .slice(0, 8)
}

export function hasMagnetQuery(parsed, queryText) {
  return Boolean(parsed?.imdbId) || wordsForMagnet(queryText).length > 0
}

export function sanitizeTrackerUrl(raw) {
  if (typeof raw !== 'string') return ''
  const s = raw.replace(/^tracker:/i, '').trim()
  if (!s || /\s/.test(s) || b4a.byteLength(s) > 256) return ''
  if (s.includes('@') || s.includes('?') || s.includes('#')) return ''
  try {
    const u = new URL(s)
    if (!TRACKER_SCHEMES.has(u.protocol) || !u.hostname) return ''
    if (u.username || u.password || u.search || u.hash) return ''
    return b4a.byteLength(u.href) <= 256 ? u.href : ''
  } catch (err) {
    void err
    return ''
  }
}

export function collectCleanTrackers(candidate) {
  const rawList = [...(Array.isArray(candidate.trackers) ? candidate.trackers : [])]
  if (typeof candidate.magnet === 'string' && candidate.magnet.startsWith('magnet:?')) {
    try {
      for (const tr of new URLSearchParams(candidate.magnet.slice(8)).getAll('tr')) {
        rawList.push(tr)
      }
    } catch (err) {
      void err
    }
  }
  const seen = new Set()
  const clean = []
  for (const raw of rawList) {
    const valid = sanitizeTrackerUrl(raw)
    if (!valid || seen.has(valid)) continue
    seen.add(valid)
    clean.push(valid)
    if (clean.length >= 8) break
  }
  return clean
}

export function formatPearTubeHits(library = [], global = []) {
  const lib = library.map((e) => ({ ...e, sourceKind: 'peartube-library' }))
  const glob = global.map((e) => ({ ...e, sourceKind: 'peartube-global' }))
  return [...lib, ...glob]
}

export function formatPlayResponse(res) {
  if (!res || typeof res !== 'object') return res
  if (res.mode === 'peartube') {
    return {
      ...res,
      kind: 'peartube',
      canSave: Boolean(res.canSaveToPearTube)
    }
  }
  return {
    ...res,
    kind: 'stream',
    streamToken: res.token,
    canSave: Boolean(res.canSaveToPearTube)
  }
}

export async function searchPearTube(node, parsed, queryText, background = false) {
  if (!node) return { library: [], global: [] }
  const library = parsed.id ? await node.search(parsed.id).catch(() => []) : []
  let global = []
  if (!node.privateRouting && (parsed.id || queryText)) {
    const gRes = await node
      .searchGlobal({ id: parsed.id || null, query: queryText || '', background })
      .catch(() => null)
    if (Array.isArray(gRes?.hits)) global = gRes.hits
    else if (Array.isArray(gRes)) global = gRes
  }
  return { library, global }
}
