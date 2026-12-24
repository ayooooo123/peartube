// Unified PearTube + P2P magnet index + external indexer search: every source starts at once and
// the merged ranking is available as each answers.
import { checkDebridCache } from './debrid.js'
import { parseCanonicalId } from './ids.js'
import { activeIndexers, dedupeCandidates, indexerMatchSpec, searchIndexer } from './indexers.js'
import { extractInfoHash, parseRelease, rankCandidates } from './release-parser.js'
import {
  clipUtf8,
  collectCleanTrackers,
  formatPearTubeHits,
  hasMagnetQuery,
  normalizeSearchRequest,
  searchPearTube
} from './search-request.js'

const HEX40 = /^[0-9a-f]{40}$/
const ZERO_HASH = '0'.repeat(40)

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

export const SEARCH_TIMEOUTS = { peerMs: 4_000, indexerMs: 6_000, cacheMs: 4_000 }

function withTimeout(promise, ms, fallback) {
  let timer = null
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms)
      timer.unref?.()
    })
  ]).finally(() => clearTimeout(timer))
}

// Rejects after `ms` with "timed out": a provider that never settles must still leave the search.
function withDeadline(promise, ms) {
  let timer = null
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)
      timer.unref?.()
    })
  ]).finally(() => clearTimeout(timer))
}

// How long past its own HTTP timeout an indexer may take before the search stops waiting for it.
const INDEXER_GRACE_MS = 250

function hashKey(c) {
  return (extractInfoHash(c.infoHash) || extractInfoHash(c.magnet) || '').toLowerCase()
}

// Starts every source at once (PearTube, P2P magnet index, each indexer on its own deadline) and
// a debrid cache check for each source's hashes as soon as that source answers. `snapshot()` ranks
// what has arrived; `waitFor(version, ms)` resolves on the next change; `done` once every source
// and cache check has settled, at most max(peerMs, indexerMs + 250) after the start: a cache check
// gets only the time left in that budget. No source waits for another.
export function startUnifiedSearch({
  rawReq = {},
  includePearTube = true,
  node,
  cfg,
  allowPrivateUrls = false,
  getCachedCandidatesForId = null,
  timeouts = SEARCH_TIMEOUTS
}) {
  const { peerMs, indexerMs, cacheMs } = { ...SEARCH_TIMEOUTS, ...timeouts }
  const endsAt = Date.now() + Math.max(peerMs, indexerMs + INDEXER_GRACE_MS)
  const { req, explicitType, queryText } = normalizeSearchRequest(rawReq)
  const parsed = parseCanonicalId(req)
  const priv = Boolean(node?.privateRouting)
  const canAskExternal = !(priv && !cfg.allowExternalOverClearnet)
  const canUseP2p =
    !priv &&
    !rawReq._skipP2pMagnets &&
    cfg.shareMagnetIndex !== false &&
    typeof node?.searchMagnets === 'function'
  const ixReq = {
    imdbId: parsed.imdbId,
    type: parsed.type,
    title: req.title || '',
    query: queryText,
    year: req.year || null,
    season: parsed.season,
    episode: parsed.episode
  }
  const match = indexerMatchSpec(ixReq)
  const meta = { ...parsed, title: req.title || queryText, year: req.year || null }

  let pt = { library: [], global: [] }
  let p2pHits = []
  const extRows = []
  const errors = []
  const cachedBy = new Map()
  const checked = new Set()
  const pending = new Map()
  let version = 0
  let waiters = []
  let memo = null
  let resolveDone = null
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })

  function changed() {
    version++
    memo = null
    const w = waiters
    waiters = []
    for (const fn of w) fn()
    if (!pending.size) resolveDone()
  }

  function track(label, promise, apply, onError = null) {
    pending.set(label, (pending.get(label) || 0) + 1)
    Promise.resolve(promise)
      .then(apply, (err) => onError?.(err))
      .finally(() => {
        const n = pending.get(label) - 1
        if (n > 0) pending.set(label, n)
        else pending.delete(label)
        changed()
      })
  }

  function checkCache(rows) {
    if (!canAskExternal || !cfg.debrid?.length) return
    const fresh = []
    for (const r of rows) {
      const h = hashKey(r)
      if (!h || checked.has(h)) continue
      checked.add(h)
      fresh.push({ ...r, infoHash: h })
    }
    const ms = Math.min(cacheMs, endsAt - Date.now())
    if (!fresh.length || ms <= 0) return
    track(
      'Debrid cache',
      withTimeout(
        checkDebridCache(cfg.debrid, fresh, { timeoutMs: ms, allowPrivate: allowPrivateUrls }),
        ms,
        []
      ),
      (out) => {
        for (const c of out) {
          if (c.cached && c.cachedProviders) cachedBy.set(c.infoHash, c.cachedProviders)
        }
      }
    )
  }

  if (includePearTube) {
    track(
      'PearTube',
      withTimeout(searchPearTube(node, parsed, queryText, rawReq._prewarm === true), peerMs, null),
      (v) => {
        if (v) pt = v
      }
    )
  }
  if (canUseP2p && hasMagnetQuery(parsed, queryText)) {
    track(
      'PearTube P2P',
      withTimeout(
        node
          .searchMagnets({
            query: queryText,
            title: req.title || '',
            id: parsed.id || null,
            imdbId: parsed.imdbId,
            mediaType: explicitType || (parsed.season !== null ? 'series' : ''),
            season: parsed.season ?? 0,
            episode: parsed.episode ?? 0
          })
          .catch(() => []),
        peerMs,
        []
      ),
      (hits) => {
        p2pHits = Array.isArray(hits) ? hits : []
        checkCache(p2pHits)
      }
    )
  }
  if (canAskExternal) {
    const opts = { timeoutMs: indexerMs, allowPrivate: allowPrivateUrls, allowLan: true }
    for (const ix of activeIndexers(cfg.indexers)) {
      track(
        ix.name,
        withDeadline(searchIndexer(ix, ixReq, opts, match), indexerMs + INDEXER_GRACE_MS),
        (rows) => {
          extRows.push(...rows)
          checkCache(rows)
        },
        (err) =>
          errors.push({ indexer: ix.name, type: ix.type, error: err?.message || String(err) })
      )
    }
  }
  if (!pending.size) resolveDone()

  if (!priv && cfg.shareMagnetIndex !== false && typeof node?.publishMagnets === 'function') {
    done.then(() => {
      const toPublish = buildPublishRecords(
        snapshot().ranked.filter((c) => c.sourceKind === 'external-indexer' && !c.rejected),
        parsed,
        req
      )
      // Shared with the P2P index in the background; the search answer never waits for it.
      if (toPublish.length) node.publishMagnets(toPublish, { strict: false }).catch(() => {})
    })
  }

  function snapshot() {
    if (memo) return memo
    let extCandidates = dedupeCandidates(extRows)
    if (
      !extCandidates.length &&
      errors.length &&
      parsed.id &&
      typeof getCachedCandidatesForId === 'function'
    ) {
      const fallback = getCachedCandidatesForId(parsed.id)
      if (fallback.length) extCandidates = fallback
    }
    const merged = mergeCandidateSources(p2pHits, extCandidates).map((c) => {
      const providers = cachedBy.get(hashKey(c))
      if (!providers) return c
      return { ...c, cached: true, cachedProviders: providers, providerHint: providers[0] }
    })
    const ranked = rankCandidates(merged, cfg.ranking, match)
    memo = {
      ranked,
      meta,
      response: formatSearchResponse({
        parsed,
        query: queryText || parsed.id || '',
        library: pt.library,
        global: pt.global,
        p2pCount: p2pHits.length,
        externalCount: extCandidates.length,
        candidates: ranked,
        errors: [...errors],
        homeRelayConfigured: Boolean(cfg.homeRelay.enabled && cfg.homeRelay.url),
        pending: [...pending.keys()],
        version
      })
    }
    return memo
  }

  function waitFor(since, ms) {
    if (version > since || !pending.size) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms)
      timer.unref?.()
      waiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  // Resolves once anything can be shown (a PearTube hit or a candidate) or every source is done.
  async function firstResults() {
    for (;;) {
      const snap = snapshot()
      const r = snap.response
      if (!pending.size || r.candidates.length || r.peartubeHits.length) return snap
      await waitFor(version, 60_000)
    }
  }

  return {
    done,
    snapshot,
    waitFor,
    firstResults,
    get version() {
      return version
    }
  }
}

// Every source answered (or timed out): the full ranked result.
export async function executeUnifiedSearch(opts) {
  const job = startUnifiedSearch(opts)
  await job.done
  return job.snapshot()
}
