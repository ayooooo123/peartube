// Request, merge and response helpers for the unified PearTube + P2P magnet index + external
// indexer search (run by search-job.js).
import b4a from 'b4a'
import { extractInfoHash, parseRelease } from './release-parser.js'

const HEX40 = /^[0-9a-f]{40}$/
const ZERO_HASH = '0'.repeat(40)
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

function collectCleanTrackers(candidate) {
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

export function buildPublishRecords(candidates, parsed, req = {}) {
  const records = []
  // The requested title names a release only for an IMDb lookup; a free-text search's words would
  // label every hit (`weeds` on `Tumbleweeds`) in the shared index.
  const reqTitle = parsed?.imdbId ? String(req.title || '').trim() : ''
  for (const c of candidates || []) {
    if (!c || c.kind !== 'magnet' || c.rejected) continue
    const infoHash = extractInfoHash(c.infoHash) || extractInfoHash(c.magnet)
    if (!HEX40.test(infoHash) || infoHash === ZERO_HASH) continue
    const releaseRaw = String(c.filename || c.releaseName || c.title || '').trim()
    const titleRaw = reqTitle || String(c.displayTitle || c.title || releaseRaw).trim()
    if (!titleRaw && !releaseRaw) continue
    const fileIdx =
      Number.isInteger(c.fileIdx) && c.fileIdx >= 0 && c.fileIdx <= 4095 ? c.fileIdx : -1
    let mediaType = ''
    if (parsed?.imdbId) mediaType = parsed.type === 'series' ? 'series' : 'movie'
    const quality =
      c.parsed?.resolution || c.quality || parseRelease(releaseRaw || titleRaw).resolution || ''
    records.push({
      infoHash,
      fileIdx,
      imdbId: parsed?.imdbId || '',
      mediaType,
      season: parsed?.season ?? 0,
      episode: parsed?.episode ?? 0,
      title: clipUtf8(titleRaw || releaseRaw, 240),
      releaseName: clipUtf8(releaseRaw || titleRaw, 300),
      sizeBytes: Math.max(0, Math.round(Number(c.sizeBytes) || 0)),
      seeders: Math.max(0, Math.round(Number(c.seeders) || 0)),
      quality: clipUtf8(quality, 32),
      trackers: collectCleanTrackers(c)
    })
  }
  return records
}

function normalizeFileIdx(val) {
  if (val === -1) return null
  return Number.isInteger(val) ? val : null
}

function candidateDedupeKey(item) {
  const hash = extractInfoHash(item.infoHash) || extractInfoHash(item.magnet)
  if (hash) {
    const idx = normalizeFileIdx(item.fileIdx)
    return `ih:${hash}:${idx !== null && idx >= 0 ? idx : ''}`
  }
  if (item.nzbUrl) return `nzb:${item.nzbUrl}`
  return `url:${item.directUrl || item.id}`
}

function providerTypeOf(item) {
  if (item.providerType) return item.providerType
  if (item.kind === 'nzb') return 'usenet'
  if (item.kind === 'direct') return 'direct'
  return 'torrent'
}

function normalizeP2pHit(hit) {
  const title = clipUtf8(hit.title || hit.displayTitle || hit.releaseName || '', 240)
  return {
    ...hit,
    fileIdx: normalizeFileIdx(hit.fileIdx),
    title,
    sourceKind: 'p2p-magnet',
    providerType: 'torrent',
    playable: true,
    relays: Number(hit.relays) || 0,
    trackers: collectCleanTrackers(hit),
    indexers:
      Array.isArray(hit.indexers) && hit.indexers.length ? [...hit.indexers] : ['PearTube P2P']
  }
}

function normalizeExternalHit(hit) {
  return {
    ...hit,
    fileIdx: normalizeFileIdx(hit.fileIdx),
    sourceKind: 'external-indexer',
    providerType: providerTypeOf(hit),
    playable: !hit.rejected,
    relays: Number(hit.relays) || 0,
    trackers: collectCleanTrackers(hit),
    indexers: Array.isArray(hit.indexers) ? [...hit.indexers] : []
  }
}

function mergeTwoCandidates(prev, next) {
  const indexers = [...prev.indexers]
  for (const ix of next.indexers || []) {
    if (ix && !indexers.includes(ix)) indexers.push(ix)
  }
  const trackers = [...(prev.trackers || [])]
  for (const tr of next.trackers || []) {
    if (tr && !trackers.includes(tr)) trackers.push(tr)
  }
  const cachedProviders = [...(prev.cachedProviders || [])]
  for (const cp of next.cachedProviders || []) {
    if (cp && !cachedProviders.includes(cp)) cachedProviders.push(cp)
  }
  const sourceKind =
    prev.sourceKind === 'external-indexer' || next.sourceKind === 'external-indexer'
      ? 'external-indexer'
      : 'p2p-magnet'
  let mergedHeaders
  if (prev.headers && Object.keys(prev.headers).length) mergedHeaders = { ...prev.headers }
  else if (next.headers && Object.keys(next.headers).length) mergedHeaders = { ...next.headers }
  return {
    ...prev,
    fileIdx: normalizeFileIdx(prev.fileIdx ?? next.fileIdx),
    sourceKind,
    providerType: prev.providerType || next.providerType,
    indexers,
    trackers,
    cachedProviders,
    relays: Math.max(prev.relays || 0, next.relays || 0),
    seeders: Math.max(Number(prev.seeders) || 0, Number(next.seeders) || 0),
    sizeBytes: Number(prev.sizeBytes) || Number(next.sizeBytes) || 0,
    filename: prev.filename || next.filename || '',
    cached: Boolean(prev.cached || next.cached),
    cachedHint: Boolean(prev.cachedHint || next.cachedHint),
    directUrl: prev.directUrl || next.directUrl || '',
    ...(mergedHeaders ? { headers: mergedHeaders } : {}),
    magnet: prev.magnet || next.magnet || '',
    magnetUrl: prev.magnetUrl || next.magnetUrl || '',
    imdbId: prev.imdbId || next.imdbId || '',
    mediaType: prev.mediaType || next.mediaType || '',
    exact: Boolean(prev.exact || next.exact)
  }
}

export function mergeCandidateSources(p2pHits = [], externalHits = []) {
  const map = new Map()
  for (const hit of externalHits) {
    const norm = normalizeExternalHit(hit)
    const key = candidateDedupeKey(norm)
    const prev = map.get(key)
    map.set(key, prev ? mergeTwoCandidates(prev, norm) : norm)
  }
  for (const hit of p2pHits) {
    const norm = normalizeP2pHit(hit)
    const key = candidateDedupeKey(norm)
    const prev = map.get(key)
    map.set(key, prev ? mergeTwoCandidates(prev, norm) : norm)
  }
  return [...map.values()]
}

export function sanitizePublicCandidate(candidate) {
  const { magnet, magnetUrl, directUrl, torrentUrl, nzbUrl, headers, ...pub } = candidate
  void magnet
  void magnetUrl
  void directUrl
  void torrentUrl
  void nzbUrl
  void headers
  const title = clipUtf8(pub.title || '', 240)
  return {
    ...pub,
    fileIdx: normalizeFileIdx(pub.fileIdx),
    title,
    resolution: pub.resolution || pub.parsed?.resolution || pub.quality || '',
    quality: pub.quality || pub.parsed?.resolution || '',
    playable: !pub.rejected
  }
}

export function formatPearTubeHits(library = [], global = []) {
  const lib = library.map((e) => ({ ...e, sourceKind: 'peartube-library' }))
  const glob = global.map((e) => ({ ...e, sourceKind: 'peartube-global' }))
  return [...lib, ...glob]
}

export function formatSearchResponse({
  parsed,
  query,
  library = [],
  global = [],
  p2pCount = 0,
  externalCount = 0,
  candidates = [],
  errors = [],
  homeRelayConfigured = false,
  pending = [],
  version = 0
}) {
  const warnings = (errors || [])
    .map((e) => (e?.error ? `${e.indexer || 'Indexer'}: ${e.error}` : String(e || '')))
    .filter(Boolean)
  return {
    id: parsed.id,
    imdbId: parsed.imdbId,
    type: parsed.type,
    season: parsed.season,
    episode: parsed.episode,
    query,
    peartube: { library, global },
    peartubeHits: formatPearTubeHits(library, global),
    candidates: candidates.map(sanitizePublicCandidate),
    counts: {
      peartube: library.length + global.length,
      p2pMagnets: p2pCount,
      externalIndexers: externalCount
    },
    errors,
    warnings,
    homeRelayConfigured,
    // Sources still answering; a `partial` search's caller asks again until `complete`.
    pending,
    complete: pending.length === 0,
    version
  }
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
