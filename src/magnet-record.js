// Pure stateless record normalization, validation, query matching, and wire packing
// for `peartube/magnet-index/v1` (safe for mobile/desktop worklet bundling).
import { createHash } from 'node:crypto'
import b4a from 'b4a'
import { getEncoding } from '../spec/hyperschema/index.js'
import { MAX_FRAME } from './control-channel.js'
import { buildMagnet, extractInfoHash, parseRelease } from './external/release-parser.js'

const HITS_ENC = getEncoding('@peartube/magnet-hits')

export const MAX_RECORDS = 24
export const MAX_STORED = 2000
export const RECORD_TTL_MS = 14 * 24 * 60 * 60 * 1000

const MAX_QUERY = 120, MAX_WORDS = 8
const MAX_TITLE_BYTES = 240, MAX_RELEASE_BYTES = 300, MAX_QUALITY_BYTES = 32, MAX_TRACKER_BYTES = 256, MAX_TRACKERS = 8
const MAX_FILE_IDX = 4095, MAX_SEASON = 999, MAX_EPISODE = 9999
const MAX_UINT = Number.MAX_SAFE_INTEGER

const HEX40 = /^[0-9a-f]{40}$/
const IMDB_EXACT = /^tt\d{5,10}$/
const IMDB_INPUT = /^(?:imdb:)?(tt\d{5,10})(?::s(\d{1,3})e(\d{1,4}))?$/i
const ACCENT_BASE = /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u2C60-\u2C7F\uA720-\uA7FF\u0370-\u03FF\u1F00-\u1FFF]/
const ALLOWED_SCHEMES = new Set(['http:', 'https:', 'udp:'])

export function fold (s) {
  return String(s || '').toLowerCase().normalize('NFKD')
    .replace(/(.)[\u0300-\u036F]+/g, (all, base) => ACCENT_BASE.test(base) ? base : all)
    .replace(/ı/g, 'i')
    .replace(/ς/g, 'σ')
}

export function words (q) {
  return fold(q).slice(0, MAX_QUERY).split(/[\s!-/:-@[-`{-~]+/).filter(w => w.length >= 2).slice(0, MAX_WORDS)
}

export function dedupeKey (infoHash, fileIdx = -1) {
  return `${infoHash}:${fileIdx >= 0 ? fileIdx : ''}`
}

function hasBadText (s) {
  if (typeof s !== 'string' || s.includes('\uFFFD')) return true
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c < 0x20 || c === 0x7f) return true
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0
      if (next < 0xdc00 || next > 0xdfff) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) return true
  }
  return false
}

function clipUtf8 (s, maxBytes) {
  if (b4a.byteLength(s) <= maxBytes) return s
  let out = ''
  let bytes = 0
  for (const ch of s) {
    const len = b4a.byteLength(ch)
    if (bytes + len > maxBytes) break
    out += ch; bytes += len
  }
  return out
}

export function validateTrackerUrl (raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || hasBadText(s) || /\s/.test(s) || b4a.byteLength(s) > MAX_TRACKER_BYTES) return null
  if (s.includes('@') || s.includes('?') || s.includes('#')) return null
  let u
  try { u = new URL(s) } catch (err) { void err; return null }
  if (!ALLOWED_SCHEMES.has(u.protocol) || !u.hostname || u.username || u.password || u.search || u.hash) return null
  return b4a.byteLength(u.href) <= MAX_TRACKER_BYTES ? u.href : null
}

function extractMagnetTrackers (magnet) {
  if (typeof magnet !== 'string' || !magnet.startsWith('magnet:?')) return []
  const out = []
  try {
    for (const tr of new URLSearchParams(magnet.slice(8)).getAll('tr')) out.push(tr)
  } catch (err) { void err }
  return out
}

export function parseImdbFields (rawImdb, rawType, rawSeason, rawEpisode) {
  let imdbId = ''
  let season = rawSeason
  let episode = rawEpisode
  let mediaType = String(rawType || '').trim().toLowerCase()
  if (mediaType === 'show' || mediaType === 'tv') mediaType = 'series'
  if (rawImdb !== undefined && rawImdb !== null && String(rawImdb).trim() !== '') {
    const m = IMDB_INPUT.exec(String(rawImdb).trim())
    if (!m) return null
    imdbId = m[1].toLowerCase()
    if (m[2] && (season === undefined || season === null || season === 0)) season = Number(m[2])
    if (m[3] && (episode === undefined || episode === null || episode === 0)) episode = Number(m[3])
    if ((m[2] || m[3]) && !mediaType) mediaType = 'series'
  }
  if (mediaType && mediaType !== 'movie' && mediaType !== 'series') return null
  const s = season === undefined || season === null ? 0 : Number(season)
  const e = episode === undefined || episode === null ? 0 : Number(episode)
  if (!Number.isInteger(s) || s < 0 || s > MAX_SEASON || !Number.isInteger(e) || e < 0 || e > MAX_EPISODE) return null
  return { imdbId, mediaType, season: s, episode: e }
}

function safeUint (val, fallback = 0) {
  if (val === undefined || val === null) return fallback
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= MAX_UINT ? val : -1
}

function normalizeTrackers (rawTrackers, strict) {
  const seen = new Set()
  const out = []
  for (const raw of rawTrackers) {
    const valid = validateTrackerUrl(raw)
    if (!valid) { if (strict) return null; continue }
    if (seen.has(valid)) continue
    if (out.length >= MAX_TRACKERS) { if (strict) return null; break }
    seen.add(valid); out.push(valid)
  }
  return out
}

export function normalizeMagnetRecord (raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null
  const strict = Boolean(defaults.strict)
  let infoHash = ''
  if (strict) { if (typeof raw.infoHash === 'string' && HEX40.test(raw.infoHash)) infoHash = raw.infoHash } else infoHash = extractInfoHash(raw.infoHash) || extractInfoHash(raw.magnet)
  if (!HEX40.test(infoHash)) return null
  const rawIdx = raw.fileIdx === undefined || raw.fileIdx === null || raw.fileIdx === '' ? -1 : raw.fileIdx
  if (typeof rawIdx !== 'number' || !Number.isInteger(rawIdx) || rawIdx < -1 || rawIdx > MAX_FILE_IDX) return null
  const imdb = parseImdbFields(raw.imdbId ?? defaults.imdbId, raw.mediaType ?? raw.type ?? defaults.mediaType, raw.season ?? defaults.season, raw.episode ?? defaults.episode)
  if (!imdb) return null
  const rawTitle = raw.title ?? raw.displayTitle ?? defaults.title ?? raw.releaseName ?? raw.filename ?? ''
  const rawRelease = raw.releaseName ?? raw.filename ?? raw.title ?? ''
  const rawQuality = raw.quality === undefined || raw.quality === null ? '' : raw.quality
  if (hasBadText(rawTitle) || hasBadText(rawRelease) || hasBadText(rawQuality)) return null
  const trimmedTitle = rawTitle.trim()
  const trimmedRelease = rawRelease.trim()
  if (!trimmedTitle && !trimmedRelease) return null
  const parsed = parseRelease(trimmedRelease || trimmedTitle)
  const qualityText = rawQuality.trim() || (strict ? '' : parsed.resolution)
  if (strict && (b4a.byteLength(trimmedTitle) > MAX_TITLE_BYTES || b4a.byteLength(trimmedRelease) > MAX_RELEASE_BYTES || b4a.byteLength(qualityText) > MAX_QUALITY_BYTES)) return null
  const sizeBytes = safeUint(raw.sizeBytes ?? raw.size, 0)
  const seeders = safeUint(raw.seeders, 0)
  const updatedAt = raw.updatedAt === undefined || raw.updatedAt === null || raw.updatedAt === 0 ? Date.now() : safeUint(raw.updatedAt, -1)
  if (sizeBytes < 0 || seeders < 0 || updatedAt <= 0) return null
  if (raw.trackers !== undefined && !Array.isArray(raw.trackers)) return null
  const trackers = normalizeTrackers([...(Array.isArray(raw.trackers) ? raw.trackers : []), ...extractMagnetTrackers(raw.magnet)], strict)
  if (!trackers) return null
  let { season, episode } = imdb
  if (!strict && season === 0 && episode === 0 && parsed.episode) {
    season = Math.min(MAX_SEASON, parsed.season || 0)
    episode = Math.min(MAX_EPISODE, parsed.episode || 0)
  }
  return {
    infoHash, fileIdx: rawIdx, imdbId: imdb.imdbId, mediaType: imdb.mediaType, season, episode,
    title: clipUtf8(trimmedTitle || trimmedRelease, MAX_TITLE_BYTES),
    releaseName: clipUtf8(trimmedRelease || trimmedTitle, MAX_RELEASE_BYTES),
    sizeBytes, seeders, quality: clipUtf8(qualityText, MAX_QUALITY_BYTES), trackers, updatedAt
  }
}

export function validateWireRecord (rec) {
  if (!rec || typeof rec !== 'object' || typeof rec.infoHash !== 'string' || !HEX40.test(rec.infoHash)) return null
  if (!Number.isInteger(rec.fileIdx) || rec.fileIdx < -1 || rec.fileIdx > MAX_FILE_IDX) return null
  if (typeof rec.imdbId !== 'string' || (rec.imdbId !== '' && !IMDB_EXACT.test(rec.imdbId))) return null
  if (rec.mediaType !== '' && rec.mediaType !== 'movie' && rec.mediaType !== 'series') return null
  if (!Number.isInteger(rec.season) || rec.season < 0 || rec.season > MAX_SEASON) return null
  if (!Number.isInteger(rec.episode) || rec.episode < 0 || rec.episode > MAX_EPISODE) return null
  if (hasBadText(rec.title) || hasBadText(rec.releaseName) || hasBadText(rec.quality)) return null
  if (!rec.title.trim() && !rec.releaseName.trim()) return null
  if (b4a.byteLength(rec.title) > MAX_TITLE_BYTES || b4a.byteLength(rec.releaseName) > MAX_RELEASE_BYTES || b4a.byteLength(rec.quality) > MAX_QUALITY_BYTES) return null
  if (safeUint(rec.sizeBytes, -1) < 0 || safeUint(rec.seeders, -1) < 0 || safeUint(rec.updatedAt, -1) <= 0) return null
  if (!Array.isArray(rec.trackers) || rec.trackers.length > MAX_TRACKERS) return null
  const trackers = normalizeTrackers(rec.trackers, true)
  if (!trackers) return null
  return {
    infoHash: rec.infoHash, fileIdx: rec.fileIdx, imdbId: rec.imdbId, mediaType: rec.mediaType,
    season: rec.season, episode: rec.episode, title: rec.title, releaseName: rec.releaseName,
    sizeBytes: rec.sizeBytes, seeders: rec.seeders, quality: rec.quality, trackers, updatedAt: rec.updatedAt
  }
}

export function mergeRecords (prev, next) {
  const trackers = normalizeTrackers([...prev.trackers, ...next.trackers], false) || []
  return {
    infoHash: prev.infoHash, fileIdx: prev.fileIdx,
    imdbId: next.imdbId || prev.imdbId, mediaType: next.mediaType || prev.mediaType,
    season: next.season || prev.season, episode: next.episode || prev.episode,
    title: next.title || prev.title,
    releaseName: next.releaseName.length >= prev.releaseName.length ? next.releaseName : prev.releaseName,
    sizeBytes: next.sizeBytes || prev.sizeBytes, seeders: Math.max(prev.seeders, next.seeders),
    quality: next.quality || prev.quality, trackers, updatedAt: Math.max(prev.updatedAt, next.updatedAt)
  }
}

export function packRecords (candidates, limit) {
  const records = []
  for (const rec of candidates) {
    if (records.length >= limit) break
    records.push(rec)
    const state = { start: 0, end: 0, buffer: null }
    HITS_ENC.preencode(state, { records })
    if (state.end + 16 > MAX_FRAME) { records.pop(); break }
  }
  return { records }
}

export function matchesQuery (rec, q) {
  if (q.imdbId && rec.imdbId !== q.imdbId) return false
  if (q.mediaType && rec.mediaType !== q.mediaType) return false
  if (q.season > 0 && rec.season !== q.season) return false
  if (q.episode > 0 && rec.episode !== q.episode) return false
  if (q.ws.length > 0) {
    const hay = fold(`${rec.title} ${rec.releaseName} ${rec.imdbId}`)
    if (!q.ws.every(w => hay.includes(w))) return false
  }
  return true
}

export function formatCandidate (rec, relays, exact) {
  const key = dedupeKey(rec.infoHash, rec.fileIdx)
  const id = createHash('sha256').update(`p2p-magnet:${key}`).digest('hex').slice(0, 16)
  const displayName = rec.releaseName || rec.title
  const magnet = buildMagnet(rec.infoHash, displayName, rec.trackers)
  return {
    id, kind: 'magnet', sourceKind: 'p2p-magnet', providerType: 'torrent', playable: true, cached: false,
    infoHash: rec.infoHash, fileIdx: rec.fileIdx >= 0 ? rec.fileIdx : null,
    imdbId: rec.imdbId, mediaType: rec.mediaType,
    season: rec.season > 0 ? rec.season : null, episode: rec.episode > 0 ? rec.episode : null,
    title: displayName, displayTitle: rec.title, releaseName: rec.releaseName, filename: rec.releaseName,
    sizeBytes: rec.sizeBytes, seeders: rec.seeders, quality: rec.quality,
    resolution: rec.quality || parseRelease(displayName).resolution, trackers: rec.trackers,
    magnet, magnetUrl: magnet, updatedAt: rec.updatedAt, relays: relays.size, exact, indexers: ['PearTube P2P']
  }
}
