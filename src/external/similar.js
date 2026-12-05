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
  parseSignals,
  rankSimilarCandidates,
  scoreSimilarCandidate,
  STOP_WORDS
} from './similar-score.js'
import { fetchSeriesMembers } from './similar-series.js'

export {
  buildSeedProfile,
  extractFranchiseInfo,
  normalizeSimilarItem,
  rankSimilarCandidates,
  scoreSimilarCandidate
}

const META_TTL_MS = 30 * 60_000
const SIMILAR_TTL_MS = 30 * 60_000
const TMDB_BASE = 'https://api.themoviedb.org/3'
const PROLIFIC_CAST_THRESHOLD = 16
const SERIES_ENRICH_MAX = 6

function signalPriority(entry) {
  let priority = 0
  for (const s of entry.signals) {
    if (s.startsWith('tmdb:rec:')) priority += 6
    else if (s.startsWith('director:') || s.startsWith('writer:')) priority += 4
    else if (s.startsWith('franchise:') || s.startsWith('tmdb:sim:')) priority += 3
    else if (s.startsWith('cast:')) priority += 2
  }
  return priority
}

function buildWave1Jobs(base, mediaType, seedProfile, safeJson, safeGenreJson = safeJson) {
  const searchJobs = []
  for (const fq of seedProfile.franchise.queries) {
    searchJobs.push({
      kind: 'franchise',
      q: fq,
      promise: safeJson(`${base}/catalog/${mediaType}/top/search=${encodeURIComponent(fq)}.json`)
    })
  }
  const seenCreator = new Set()
  for (const d of seedProfile.directors.slice(0, 1)) {
    seenCreator.add(d.toLowerCase())
    searchJobs.push({
      kind: 'director',
      q: d,
      promise: safeJson(`${base}/catalog/${mediaType}/top/search=${encodeURIComponent(d)}.json`)
    })
  }
  let writerJobsAdded = 0
  for (const w of seedProfile.writers.slice(0, 4)) {
    if (writerJobsAdded >= 2) break
    if (!seenCreator.has(w.toLowerCase())) {
      seenCreator.add(w.toLowerCase())
      writerJobsAdded++
      searchJobs.push({
        kind: 'writer',
        q: w,
        promise: safeJson(`${base}/catalog/${mediaType}/top/search=${encodeURIComponent(w)}.json`)
      })
    }
  }
  for (const c of seedProfile.cast.slice(0, 1)) {
    searchJobs.push({
      kind: 'cast',
      q: c,
      promise: safeJson(`${base}/catalog/${mediaType}/top/search=${encodeURIComponent(c)}.json`)
    })
  }

  const genreJobs = []
  const topGenres = seedProfile.genres.slice(0, 2)
  for (let i = 0; i < topGenres.length; i++) {
    const g = topGenres[i]
    genreJobs.push({
      genre: g,
      list: 'top',
      promise: safeGenreJson(`${base}/catalog/${mediaType}/top/genre=${encodeURIComponent(g)}.json`)
    })
    if (i === 0) {
      genreJobs.push({
        genre: g,
        list: 'imdbRating',
        promise: safeGenreJson(
          `${base}/catalog/${mediaType}/imdbRating/genre=${encodeURIComponent(g)}.json`
        )
      })
    }
  }
  return { searchJobs, genreJobs }
}

function collectHop2Queries(verifiedDirect, seedProfile, prolificCast) {
  const seenQueries = new Set(
    [
      ...seedProfile.franchise.queries,
      ...seedProfile.directors,
      ...seedProfile.writers,
      ...seedProfile.cast
    ].map((x) => x.toLowerCase())
  )

  const writerCounts = new Map()
  const stemCounts = new Map()

  for (const entry of verifiedDirect) {
    const sig = parseSignals(entry.signals)
    const hasFranchise = [...entry.signals].some((s) => s.startsWith('franchise:'))
    const isProlificCastOnly =
      !sig.writerSearchHit &&
      !sig.directorSearchHit &&
      !hasFranchise &&
      sig.castSearchNames.length > 0 &&
      sig.castSearchNames.every((c) => prolificCast.has(c))
    if (isProlificCastOnly) continue

    for (const w of normList(entry.meta?.writer)) {
      const k = w.toLowerCase()
      if (!seenQueries.has(k)) writerCounts.set(w, (writerCounts.get(w) || 0) + 1)
    }

    const words = String(entry.meta?.name || '')
      .split(/[:\-–—]/)[0]
      .trim()
      .split(/\s+/)
    if (words.length >= 2) {
      const twoWord = words.slice(0, 2).join(' ')
      const k = twoWord.toLowerCase()
      const nonStop = words.slice(0, 2).filter((w) => !STOP_WORDS.has(w.toLowerCase()))
      if (
        nonStop.length >= 2 &&
        !seenQueries.has(k) &&
        (!seedProfile.franchise.rootNorm || !k.includes(seedProfile.franchise.rootNorm))
      ) {
        stemCounts.set(twoWord, (stemCounts.get(twoWord) || 0) + 1)
      }
    }
  }

  const hop2Queries = new Map()
  const topWriter = [...writerCounts.entries()].sort((a, b) => b[1] - a[1])[0]
  if (topWriter && topWriter[1] >= 2) hop2Queries.set(topWriter[0], 'hop2-writer')
  const topStem = [...stemCounts.entries()].sort((a, b) => b[1] - a[1])[0]
  if (topStem && topStem[1] >= 2) hop2Queries.set(topStem[0], 'hop2-stem')
  return hop2Queries
}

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

  async function safeJson(url, timeoutMs = 4500, headers = undefined) {
    const res = await httpJsonFn(url, {
      timeoutMs,
      allowPrivate,
      agent: httpsAgent,
      headers
    }).catch(() => null)
    if (!res || res.status !== 200) return null
    return res.data
  }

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

    const seed = await fetchCinemetaMeta(base, imdbId, preferredType)
    if (!seed) {
      return { items: [], source: 'cinemeta', error: 'Title metadata not found' }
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
    const seriesPromise = fetchSeriesMembers(safeJson, imdbId, seedProfile.year)
    // Overlap slow genre catalog downloads with fast search -> enrichment -> 2-hop discovery.
    const [searchResults, tmdbHits, seriesMembers] = await Promise.all([
      Promise.all(searchJobs.map((j) => j.promise)),
      tmdbPromise,
      seriesPromise
    ])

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
      const stub = { imdb_id: m.imdbId, type: mediaType, year: m.year }
      const entry = upsert(stub, `series:${m.weight}`, idx)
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

    return {
      items: ranked,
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
    if (!entry || getNow() - entry.at >= SIMILAR_TTL_MS) {
      const computed = await computeRankedSimilar(imdbId, cleanType)
      if (computed.error) {
        return {
          items: [],
          source: computed.source,
          error: computed.error,
          total: 0,
          hasMore: false
        }
      }
      entry = { ...computed, at: getNow() }
      if (similarCache.size > 128) similarCache.clear()
      similarCache.set(cacheKey, entry)
    }

    const page = entry.items.slice(safeSkip, safeSkip + safeLimit)
    return {
      items: page,
      source: entry.source,
      seed: entry.seed,
      total: entry.items.length,
      hasMore: safeSkip + page.length < entry.items.length
    }
  }

  return { similar }
}
