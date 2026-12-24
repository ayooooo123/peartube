// One release search across every source (PearTube, P2P magnet index, each configured indexer),
// ranked as answers arrive, and the follow-up asks that stream those answers to a client.
import { randomBytes } from 'node:crypto'
import b4a from 'b4a'
import { checkDebridCache } from './debrid.js'
import { parseCanonicalId } from './ids.js'
import { activeIndexers, dedupeCandidates, indexerMatchSpec, searchIndexer } from './indexers.js'
import { extractInfoHash, rankCandidates } from './release-parser.js'
import {
  buildPublishRecords,
  formatSearchResponse,
  hasMagnetQuery,
  mergeCandidateSources,
  normalizeSearchRequest,
  searchPearTube
} from './unified.js'

export const SEARCH_TIMEOUTS = { peerMs: 4_000, indexerMs: 6_000, cacheMs: 4_000 }

const JOB_TTL_MS = 60_000
const MAX_JOBS = 16
const WAIT_MS = 8_000
const WAIT_MAX_MS = 15_000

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

function hashKey(c) {
  return (extractInfoHash(c.infoHash) || extractInfoHash(c.magnet) || '').toLowerCase()
}

// Starts every source at once (PearTube, P2P magnet index, each indexer on its own deadline) and
// a debrid cache check for each source's hashes as soon as that source answers. `snapshot()` ranks
// what has arrived; `waitFor(version, ms)` resolves on the next change; `done` once every source
// and cache check has settled. No source waits for another.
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
    if (!fresh.length) return
    track(
      'Debrid cache',
      checkDebridCache(cfg.debrid, fresh, { timeoutMs: cacheMs, allowPrivate: allowPrivateUrls }),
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
        withDeadline(searchIndexer(ix, ixReq, opts, match), indexerMs + 250),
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

// Client-facing release search. `search(req)` with `partial: true` answers as soon as any source
// has results, with `searchId`, `version` and the `pending` sources; asking again with that
// `searchId` and `version` waits (up to `waitMs`) for the next source and answers the merged
// ranking, until `complete`. Without either it answers once every source has, like
// `run(rawReq, includePearTube)`. Every answer's candidates stay playable through `sessions`;
// `options()` gives `{ node, cfg, allowPrivateUrls }` for each new search.
export function createSearchJobs({ sessions, options }) {
  const jobs = new Map()

  function start(rawReq, includePearTube = true) {
    return startUnifiedSearch({
      rawReq,
      includePearTube,
      ...options(),
      getCachedCandidatesForId: sessions.getCachedCandidatesForId
    })
  }

  function remember({ ranked, meta }) {
    for (const c of ranked) sessions.rememberCandidate(c, meta)
  }

  async function run(rawReq = {}, includePearTube = true) {
    const job = start(rawReq, includePearTube)
    await job.done
    const snap = job.snapshot()
    remember(snap)
    return snap.response
  }

  function answer(searchId, entry) {
    const snap = entry.job.snapshot()
    if (entry.remembered !== entry.job.version) {
      entry.remembered = entry.job.version
      remember(snap)
    }
    return { ...snap.response, searchId }
  }

  async function search(req = {}) {
    const { partial, searchId, version, waitMs, ...rawReq } = req
    const now = Date.now()
    for (const [id, e] of jobs) if (now - e.at > JOB_TTL_MS) jobs.delete(id)
    const known = typeof searchId === 'string' ? jobs.get(searchId) : null
    if (known) {
      known.at = now
      const ms = Math.min(Math.max(Number(waitMs) || WAIT_MS, 0), WAIT_MAX_MS)
      await known.job.waitFor(Number(version) || 0, ms)
      return answer(searchId, known)
    }
    if (!partial) return run(rawReq)
    const job = start(rawReq)
    const id = b4a.toString(randomBytes(12), 'hex')
    const entry = { job, at: now, remembered: -1 }
    if (jobs.size >= MAX_JOBS) jobs.delete(jobs.keys().next().value)
    jobs.set(id, entry)
    await job.firstResults()
    return answer(id, entry)
  }

  return { search, run }
}
