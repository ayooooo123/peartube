// Multi-signal similar shows & movies engine (Cinemeta zero-key + Wikidata film series +
// optional TMDB fusion).
// Strictly honors `isClearnetBlocked()` (p2pOnlyMetadata / privateRouting).
import { CINEMETA_URL } from '../art.js'
import { createGuardedHttpsAgent, httpJson } from './http-client.js'
import {
  buildSeedProfile,
  EXCLUDED_UNMATCHED_GENRES,
  extractFranchiseInfo,
  IMDB_RE,
  normCountries,
  normalizeSimilarItem,
  normList,
  normYear,
  rankSimilarCandidates,
  scoreSimilarCandidate
} from './similar-score.js'
import { buildWave1Jobs, collectHop2Queries, signalPriority } from './similar-jobs.js'
import { createSeriesLookup, seriesOnlyResult } from './similar-series.js'

export {
  buildSeedProfile,
  extractFranchiseInfo,
  normalizeSimilarItem,
  rankSimilarCandidates,
  scoreSimilarCandidate
}

const META_TTL_MS = 30 * 60_000
const SIMILAR_TTL_MS = 30 * 60_000
// A provisional result (built before a final film-series answer, or from degraded sources) is
// kept briefly, so the next open picks up the series once the lookup cache holds it. Clients
// get `provisional: true` and must not pin such a list.
const SIMILAR_PARTIAL_TTL_MS = 60_000
// End-to-end wait for the series lookup when the seed's own metadata cannot load. A late
// answer still fills the lookup cache for the next open.
const SERIES_FALLBACK_BUDGET_MS = 1000
// Lookup result for seeds that never need the film series.
const SERIES_NONE = Object.freeze({ members: Object.freeze([]), final: true })
const TMDB_BASE = 'https://api.themoviedb.org/3'
const PROLIFIC_CAST_THRESHOLD = 16
const SERIES_ENRICH_MAX = 6

export function createSimilarEngine({
  getCinemetaUrl = () => CINEMETA_URL,
  getTmdbApiKey = () => '',
  isClearnetBlocked = () => false,
  allowPrivate = false,
  httpJsonFn = httpJson,
  getNow = () => Date.now()
} = {}) {
  const metaCache = new Map()
  const genreCache = new Map()
  const similarCache = new Map()
  const tmdbImdbCache = new Map()
  const httpsAgent = createGuardedHttpsAgent(allowPrivate)

  function clearnetBase() {
    if (isClearnetBlocked()) return ''
    return String(getCinemetaUrl() || CINEMETA_URL).replace(/\/+$/, '')
  }

  // Every engine request passes the live privacy gate (httpFetch `allowSend`) on each send.
  async function fetchJson(url, timeoutMs = 4500, headers = undefined) {
    if (isClearnetBlocked()) return null
    return httpJsonFn(url, {
      timeoutMs,
      allowPrivate,
      agent: httpsAgent,
      headers,
      allowSend: () => !isClearnetBlocked()
    }).catch(() => null)
  }

  async function safeJson(url, timeoutMs = 4500, headers = undefined) {
    const res = await fetchJson(url, timeoutMs, headers)
    if (!res || res.status !== 200) return null
    return res.data
  }

  const seriesLookup = createSeriesLookup({ fetchJson, isClearnetBlocked, getNow })

  async function safeGenreJson(url) {
    const hit = genreCache.get(url)
    if (hit && getNow() - hit.at < META_TTL_MS) return hit.data
    const data = await safeJson(url, 2500)
    if (data && Array.isArray(data.metas)) {
      if (genreCache.size > 128) genreCache.clear()
      genreCache.set(url, { data, at: getNow() })
    }
    return data
  }

  async function fetchCinemetaMeta(base, imdbId, preferredType, { strictType = false } = {}) {
    const cacheKey = `${preferredType || 'any'}:${imdbId}`
    const hit = metaCache.get(cacheKey) || metaCache.get(`any:${imdbId}`)
    if (hit && getNow() - hit.at < META_TTL_MS) return hit.meta

    let types
    if (strictType && (preferredType === 'series' || preferredType === 'movie')) {
      types = [preferredType]
    } else {
      types = preferredType === 'series' ? ['series', 'movie'] : ['movie', 'series']
    }
    for (const t of types) {
      const data = await safeJson(`${base}/meta/${t}/${imdbId}.json`, 4000)
      const m = data?.meta
      if (!m || !m.name) continue
      const enriched = { ...m, type: m.type || t }
      if (metaCache.size > 512) metaCache.clear()
      const at = getNow()
      metaCache.set(`${t}:${imdbId}`, { meta: enriched, at })
      metaCache.set(`any:${imdbId}`, { meta: enriched, at })
      return enriched
    }
    return null
  }

  async function resolveTmdbCollaborative(seed, mediaType, apiKey) {
    if (!apiKey) return []
    const tmdbType = mediaType === 'series' ? 'tv' : 'movie'
    let tmdbId = seed?.moviedb_id ? String(seed.moviedb_id).trim() : ''
    if (!tmdbId) {
      const findUrl = `${TMDB_BASE}/find/${encodeURIComponent(seed.imdb_id || seed.id)}?external_source=imdb_id&api_key=${encodeURIComponent(apiKey)}`
      const found = await safeJson(findUrl, 6000)
      const list = tmdbType === 'tv' ? found?.tv_results : found?.movie_results
      if (Array.isArray(list) && list[0]?.id) tmdbId = String(list[0].id)
    }
    if (!tmdbId) return []

    const [recData, simData] = await Promise.all([
      safeJson(
        `${TMDB_BASE}/${tmdbType}/${encodeURIComponent(tmdbId)}/recommendations?api_key=${encodeURIComponent(apiKey)}&page=1`,
        6000
      ),
      safeJson(
        `${TMDB_BASE}/${tmdbType}/${encodeURIComponent(tmdbId)}/similar?api_key=${encodeURIComponent(apiKey)}&page=1`,
        6000
      )
    ])

    const picks = new Map()
    for (const [idx, row] of (recData?.results || []).slice(0, 14).entries()) {
      if (!row?.id) continue
      const key = String(row.id)
      const cur = picks.get(key) || { tmdbId: key, row, signals: [] }
      cur.signals.push(`tmdb:rec:${idx}`)
      picks.set(key, cur)
    }
    for (const [idx, row] of (simData?.results || []).slice(0, 12).entries()) {
      if (!row?.id) continue
      const key = String(row.id)
      const cur = picks.get(key) || { tmdbId: key, row, signals: [] }
      cur.signals.push(`tmdb:sim:${idx}`)
      picks.set(key, cur)
    }

    const out = []
    await Promise.all(
      [...picks.values()].slice(0, 18).map(async (t) => {
        const extKey = `${tmdbType}:${t.tmdbId}`
        let imdbId = tmdbImdbCache.get(extKey)
        if (!imdbId) {
          const ext = await safeJson(
            `${TMDB_BASE}/${tmdbType}/${encodeURIComponent(t.tmdbId)}/external_ids?api_key=${encodeURIComponent(apiKey)}`,
            5000
          )
          imdbId = String(ext?.imdb_id || '').trim()
          if (IMDB_RE.test(imdbId)) {
            if (tmdbImdbCache.size > 1024) tmdbImdbCache.clear()
            tmdbImdbCache.set(extKey, imdbId)
          }
        }
        if (IMDB_RE.test(imdbId)) {
          out.push({
            imdbId,
            title: t.row.name || t.row.title || imdbId,
            year: normYear(t.row.first_air_date || t.row.release_date),
            rating: t.row.vote_average
              ? String(Math.round(Number(t.row.vote_average) * 10) / 10)
              : '',
            description: String(t.row.overview || ''),
            signals: t.signals
          })
        }
      })
    )
    return out
  }

  async function computeRankedSimilar(imdbId, preferredType) {
    const base = clearnetBase()
    if (!base) {
      return { items: [], source: 'p2p-only', note: 'Clearnet metadata disabled' }
    }

    // Film series only (TV seeds skip it). Sent right after the seed fetch, each under the
    // privacy gate; never awaited on the normal path, so a slow Wikidata answer cannot delay
    // the result.
    const startedAt = Date.now()
    const seedPromise = fetchCinemetaMeta(base, imdbId, preferredType)
    let seriesNow
    const seriesPromise = (
      preferredType === 'series' ? Promise.resolve(SERIES_NONE) : seriesLookup.lookup(imdbId)
    ).then((res) => (seriesNow = res))
    const seed = await seedPromise
    if (!seed) {
      // No seed metadata (Cinemeta down or unknown title): series members alone still beat an
      // empty list, which would push every client to its genre-row fallback. Wait for the
      // lookup only within one end-to-end budget.
      const left = SERIES_FALLBACK_BUDGET_MS - (Date.now() - startedAt)
      if (!seriesNow && left > 0) {
        let timer
        await Promise.race([
          seriesPromise,
          new Promise((resolve) => (timer = setTimeout(resolve, left)))
        ])
        clearTimeout(timer)
      }
      const fallback = seriesOnlyResult(imdbId, seriesNow?.members)
      return fallback || { items: [], source: 'cinemeta', error: 'Title metadata not found' }
    }

    const mediaType = seed.type === 'series' ? 'series' : 'movie'
    const seedProfile = buildSeedProfile({ ...seed, imdb_id: imdbId, type: mediaType })
    const tmdbKey = String(getTmdbApiKey?.() || '').trim()

    const { searchJobs, genreJobs } = buildWave1Jobs(
      base,
      mediaType,
      seedProfile,
      safeJson,
      safeGenreJson
    )
    const genrePromise = Promise.all(genreJobs.map((j) => j.promise))
    const tmdbPromise = tmdbKey
      ? resolveTmdbCollaborative(seed, mediaType, tmdbKey)
      : Promise.resolve([])
    // Overlap slow genre catalog downloads with fast search -> enrichment -> 2-hop discovery.
    const [searchResults, tmdbHits] = await Promise.all([
      Promise.all(searchJobs.map((j) => j.promise)),
      tmdbPromise
    ])
    // Provisional until the series lookup gave a final answer (TV seeds never need one).
    const partial = mediaType === 'movie' && !seriesNow?.final
    const seriesMembers = mediaType === 'movie' && seriesNow ? seriesNow.members : []

    const pool = new Map()
    const prolificCast = new Set()

    function upsert(m, signal, rank = 99) {
      const id = String(m?.imdb_id || m?.imdbId || m?.id || '')
        .replace(/^imdb:/i, '')
        .split(':')[0]
        .trim()
      if (!IMDB_RE.test(id) || id === imdbId) return null
      const hasGenres = normList(m?.genres || m?.genre).length > 0
      let entry = pool.get(id)
      if (!entry) {
        entry = { id, meta: m, signals: new Set(), bestRank: rank, enriched: hasGenres }
        pool.set(id, entry)
      } else if (!entry.enriched && hasGenres) {
        entry.meta = m
        entry.enriched = true
      }
      entry.signals.add(signal)
      if (rank < entry.bestRank) entry.bestRank = rank
      return entry
    }

    for (let i = 0; i < searchJobs.length; i++) {
      const job = searchJobs[i]
      const metas = Array.isArray(searchResults[i]?.metas) ? searchResults[i].metas : []
      if (job.kind === 'cast' && metas.length >= PROLIFIC_CAST_THRESHOLD) {
        prolificCast.add(job.q.toLowerCase())
      }
      for (const [idx, m] of metas.slice(0, 12).entries()) {
        upsert(m, `${job.kind}:${job.q}`, idx)
      }
    }
    for (const [idx, hit] of tmdbHits.entries()) {
      const stub = {
        imdb_id: hit.imdbId,
        type: mediaType,
        name: hit.title,
        year: hit.year,
        imdbRating: hit.rating,
        description: hit.description
      }
      for (const s of hit.signals) upsert(stub, s, idx)
    }
    // Same-series members (Wikidata P179) carry `series:<shared-cast weight 0..1>`.
    const seriesEntries = []
    for (const [idx, m] of seriesMembers.entries()) {
      const stub = { imdb_id: m.imdbId, type: mediaType, name: m.title || undefined, year: m.year }
      const entry = upsert(stub, `series:${m.weight}:${m.order}`, idx)
      if (entry) seriesEntries.push(entry)
    }

    const unenriched = [...pool.values()]
      .filter((e) => !e.enriched && [...e.signals].some((s) => !s.startsWith('genre:')))
      .sort((a, b) => signalPriority(b) - signalPriority(a) || a.bestRank - b.bestRank)

    // Same-series titles enrich first: Cinemeta search hits carry no genres, so an entry that is
    // never enriched cannot score. Then reserve slots for non-franchise cast/creator hits so
    // franchise results cannot starve shared-universe titles (e.g. Kevin Conroy -> Justice
    // League Unlimited).
    const toEnrich = []
    const pickedIds = new Set()
    const pickEntry = (entry) => {
      if (!entry || pickedIds.has(entry.id)) return
      pickedIds.add(entry.id)
      toEnrich.push(entry)
    }
    for (const entry of seriesEntries) {
      if (toEnrich.length >= SERIES_ENRICH_MAX) break
      if (!entry.enriched) pickEntry(entry)
    }
    const seriesPicked = toEnrich.length
    for (const entry of unenriched) {
      const hasFranchise = [...entry.signals].some((s) => s.startsWith('franchise:'))
      if (!hasFranchise && toEnrich.length < seriesPicked + 5) pickEntry(entry)
    }
    for (const entry of unenriched) {
      if (toEnrich.length >= seriesPicked + 12) break
      pickEntry(entry)
    }

    await Promise.all(
      toEnrich.map(async (entry) => {
        const det = await fetchCinemetaMeta(base, entry.id, mediaType, { strictType: true })
        if (det) {
          entry.meta = det
          entry.enriched = true
        }
      })
    )

    const verifiedDirect = toEnrich.filter((entry) => {
      const g = normList(entry.meta?.genres || entry.meta?.genre).map((x) => x.toLowerCase())
      if (!g.length || g.includes('short')) return false
      for (const eg of EXCLUDED_UNMATCHED_GENRES) {
        if (!seedProfile.genreSet.has(eg) && g.includes(eg)) return false
      }
      const ctry = normCountries(entry.meta?.country)
      const countryOk =
        seedProfile.countries.size === 0 ||
        ctry.length === 0 ||
        ctry.some((c) => seedProfile.countries.has(c))
      return countryOk && g.some((x) => seedProfile.genreSet.has(x))
    })

    const hop2Queries = collectHop2Queries(verifiedDirect, seedProfile, prolificCast)
    if (hop2Queries.size > 0) {
      const hop2Jobs = [...hop2Queries.entries()].map(([q, kind]) => ({
        kind,
        q,
        promise: safeJson(`${base}/catalog/${mediaType}/top/search=${encodeURIComponent(q)}.json`)
      }))
      const hop2Results = await Promise.all(hop2Jobs.map((j) => j.promise))
      const hop2New = []
      for (let i = 0; i < hop2Jobs.length; i++) {
        const job = hop2Jobs[i]
        const metas = Array.isArray(hop2Results[i]?.metas) ? hop2Results[i].metas : []
        for (const [idx, m] of metas.slice(0, 8).entries()) {
          const id = String(m?.imdb_id || m?.id || '').trim()
          const existed = pool.has(id)
          const entry = upsert(m, `${job.kind}:${job.q}`, idx)
          if (!existed && entry && !entry.enriched) hop2New.push(entry)
        }
      }
      await Promise.all(
        hop2New.slice(0, 4).map(async (entry) => {
          const det = await fetchCinemetaMeta(base, entry.id, mediaType, { strictType: true })
          if (det) {
            entry.meta = det
            entry.enriched = true
          }
        })
      )
    }

    const genreResults = await genrePromise
    for (let i = 0; i < genreJobs.length; i++) {
      const job = genreJobs[i]
      const metas = Array.isArray(genreResults[i]?.metas) ? genreResults[i].metas : []
      for (const [idx, m] of metas.entries()) {
        upsert(m, `genre:${job.genre}:${job.list}`, 50 + idx)
      }
    }

    const ranked = rankSimilarCandidates(
      { ...seed, imdb_id: imdbId, type: mediaType },
      [...pool.values()],
      { prolificCast, currentYear: new Date(getNow()).getFullYear() }
    ).slice(0, 100)
    // Candidate sources failed (search, enrichment) but the series is known: series stubs carry
    // no genres and cannot score. When no series member survived, put the series first and mark
    // the list provisional, even when genre rows still produced a list. Read the lookup now: it
    // may have answered while the slower genre catalogs ran.
    const known = mediaType === 'movie' ? seriesNow?.members || [] : []
    const fallback = ranked.some((item) => known.some((m) => m.imdbId === item.imdbId))
      ? null
      : seriesOnlyResult(imdbId, known)
    if (fallback && !ranked.length) return fallback
    if (fallback) {
      return {
        items: [...fallback.items, ...ranked].slice(0, 100),
        partial: true,
        source: 'cinemeta+wikidata',
        seed: { imdbId, type: mediaType, title: seedProfile.title, genres: seedProfile.genres }
      }
    }

    return {
      items: ranked,
      partial,
      source: tmdbHits.length > 0 ? 'cinemeta+tmdb' : 'cinemeta',
      seed: {
        imdbId,
        type: mediaType,
        title: seedProfile.title,
        genres: seedProfile.genres
      }
    }
  }

  async function similar(rawId, { type = '', skip = 0, limit = 24 } = {}) {
    const imdbId = String(rawId || '')
      .replace(/^imdb:/i, '')
      .split(':')[0]
      .trim()
      .toLowerCase()
    if (!IMDB_RE.test(imdbId)) throw Object.assign(new Error('Invalid IMDb id'), { status: 400 })

    const cleanType = type === 'series' || type === 'movie' ? type : ''
    const safeSkip = Math.max(0, Math.floor(Number(skip) || 0))
    const safeLimit = Math.min(60, Math.max(1, Math.floor(Number(limit) || 24)))

    if (isClearnetBlocked()) {
      return {
        items: [],
        source: 'p2p-only',
        note: 'Clearnet metadata disabled',
        total: 0,
        hasMore: false
      }
    }

    const cacheKey = `${cleanType || 'any'}:${imdbId}`
    let entry = similarCache.get(cacheKey)
    if (!entry || getNow() - entry.at >= entry.ttl) {
      const computed = await computeRankedSimilar(imdbId, cleanType)
      // Privacy turned on while the lookup ran: discard the work and cache nothing.
      if (isClearnetBlocked()) {
        return {
          items: [],
          source: 'p2p-only',
          note: 'Clearnet metadata disabled',
          total: 0,
          hasMore: false
        }
      }
      if (computed.error) {
        return {
          items: [],
          source: computed.source,
          // Usually Cinemeta being unreachable: never final.
          provisional: true,
          error: computed.error,
          total: 0,
          hasMore: false
        }
      }
      entry = {
        ...computed,
        at: getNow(),
        ttl: computed.partial ? SIMILAR_PARTIAL_TTL_MS : SIMILAR_TTL_MS
      }
      if (similarCache.size > 128) similarCache.clear()
      similarCache.set(cacheKey, entry)
    }

    const page = entry.items.slice(safeSkip, safeSkip + safeLimit)
    return {
      items: page,
      source: entry.source,
      ...(entry.partial ? { provisional: true } : {}),
      seed: entry.seed,
      total: entry.items.length,
      hasMore: safeSkip + page.length < entry.items.length
    }
  }

  return { similar }
}
