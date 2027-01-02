// Canonical curated catalog shelves, deterministic session shuffling (FNV-1a 64 +
// SplitMix64), cross-shelf zero-duplicate pagination, "Because you watched"
// recommendation shelf specs, and server-side genre-fallback similar ranking.
import b4a from 'b4a'

const MASK64 = 0xffffffffffffffffn
const FNV_OFFSET = 0xcbf29ce484222325n
const FNV_PRIME = 0x100000001b3n
const SM_GAMMA = 0x9e3779b97f4a7c15n
const SM_MUL1 = 0xbf58476d1ce4e5b9n
const SM_MUL2 = 0x94d049bb133111ebn

const EPISODE_SUFFIX_RE =
  /(?:\s*[-–—·•:]?\s*(?:\(?\bS\d{1,2}\s*E\d{1,3}\b\)?|\bSeason\s+\d+\s+Episode\s+\d+\b)).*$/i

const mkSpecs = (rows) =>
  Object.freeze(
    rows.map(([id, title, type, list = 'top', genre = '']) => ({ id, title, type, list, genre }))
  )

export const HOME_SHELF_SPECS = mkSpecs([
  ['home_trending_movies', 'Trending Movies', 'movie'],
  ['home_trending_series', 'Trending TV Shows', 'series'],
  ['home_scifi_movies', 'Sci-Fi & Future Cinema', 'movie', 'top', 'Sci-Fi'],
  ['home_drama_series', 'Acclaimed Drama Series', 'series', 'imdbRating', 'Drama'],
  ['home_action_movies', 'Action & Adventure', 'movie', 'top', 'Action'],
  ['home_crime_series', 'Crime & Mystery Series', 'series', 'top', 'Crime'],
  ['home_thriller_movies', 'Edge-of-Your-Seat Thrillers', 'movie', 'top', 'Thriller'],
  ['home_comedy_series', 'Comedy Series', 'series', 'top', 'Comedy'],
  ['home_top_rated_movies', 'Critically Acclaimed Films', 'movie', 'imdbRating'],
  ['home_scifi_series', 'Sci-Fi & Fantasy Series', 'series', 'top', 'Sci-Fi'],
  ['home_mystery_movies', 'Mystery & Detective Films', 'movie', 'top', 'Mystery'],
  ['home_thriller_series', 'Binge-Worthy Thriller Series', 'series', 'top', 'Thriller'],
  ['home_horror_movies', 'Horror & Midnight Cinema', 'movie', 'top', 'Horror'],
  ['home_top_rated_series', 'Highest Rated TV Series', 'series', 'imdbRating'],
  ['home_docs_movies', 'Documentaries & True Stories', 'movie', 'top', 'Documentary'],
  ['home_fantasy_movies', 'Epic Fantasy & Adventure', 'movie', 'top', 'Fantasy'],
  ['home_action_series', 'Action & Spy Series', 'series', 'top', 'Action'],
  ['home_comedy_movies', 'Comedy Films', 'movie', 'top', 'Comedy'],
  ['home_docs_series', 'Docuseries & Real World', 'series', 'top', 'Documentary'],
  ['home_animation_movies', 'Animation & Family', 'movie', 'top', 'Animation']
])

export const DISCOVER_MOVIE_SHELF_SPECS = mkSpecs([
  ['disc_m_top', 'Trending Movies', 'movie'],
  ['disc_m_rated', 'Top Rated Cinema', 'movie', 'imdbRating'],
  ['disc_m_action', 'Action', 'movie', 'top', 'Action'],
  ['disc_m_scifi', 'Sci-Fi', 'movie', 'top', 'Sci-Fi'],
  ['disc_m_thriller', 'Thriller', 'movie', 'top', 'Thriller'],
  ['disc_m_drama', 'Drama', 'movie', 'top', 'Drama'],
  ['disc_m_comedy', 'Comedy', 'movie', 'top', 'Comedy'],
  ['disc_m_horror', 'Horror', 'movie', 'top', 'Horror'],
  ['disc_m_crime', 'Crime & Noir', 'movie', 'top', 'Crime'],
  ['disc_m_mystery', 'Mystery', 'movie', 'top', 'Mystery'],
  ['disc_m_fantasy', 'Fantasy', 'movie', 'top', 'Fantasy'],
  ['disc_m_adventure', 'Adventure', 'movie', 'top', 'Adventure'],
  ['disc_m_bio', 'Biography', 'movie', 'top', 'Biography'],
  ['disc_m_history', 'History & War', 'movie', 'top', 'History'],
  ['disc_m_doc', 'Documentary', 'movie', 'top', 'Documentary'],
  ['disc_m_anim', 'Animation', 'movie', 'top', 'Animation']
])

export const DISCOVER_SERIES_SHELF_SPECS = mkSpecs([
  ['disc_s_top', 'Trending TV Shows', 'series'],
  ['disc_s_rated', 'Highest Rated Series', 'series', 'imdbRating'],
  ['disc_s_drama', 'Drama', 'series', 'top', 'Drama'],
  ['disc_s_scifi', 'Sci-Fi & Fantasy', 'series', 'top', 'Sci-Fi'],
  ['disc_s_crime', 'Crime & Mystery', 'series', 'top', 'Crime'],
  ['disc_s_mystery', 'Mystery', 'series', 'top', 'Mystery'],
  ['disc_s_comedy', 'Comedy', 'series', 'top', 'Comedy'],
  ['disc_s_action', 'Action & Adventure', 'series', 'top', 'Action'],
  ['disc_s_thriller', 'Thriller', 'series', 'top', 'Thriller'],
  ['disc_s_horror', 'Horror', 'series', 'top', 'Horror'],
  ['disc_s_fantasy', 'Fantasy', 'series', 'top', 'Fantasy'],
  ['disc_s_adventure', 'Adventure', 'series', 'top', 'Adventure'],
  ['disc_s_doc', 'Docuseries', 'series', 'top', 'Documentary'],
  ['disc_s_anim', 'Animation', 'series', 'top', 'Animation']
])

export const DISCOVER_GENRES = Object.freeze(
  [
    ['', 'All'],
    ['Action', 'Action'],
    ['Sci-Fi', 'Sci-Fi'],
    ['Thriller', 'Thriller'],
    ['Drama', 'Drama'],
    ['Crime', 'Crime'],
    ['Mystery', 'Mystery'],
    ['Comedy', 'Comedy'],
    ['Horror', 'Horror'],
    ['Fantasy', 'Fantasy'],
    ['Adventure', 'Adventure'],
    ['Biography', 'Biography'],
    ['History', 'History'],
    ['Animation', 'Animation'],
    ['Documentary', 'Documentary']
  ].map(([id, label]) => ({ id, label }))
)

const CANONICAL_GENRES = new Map([
  ...DISCOVER_GENRES.filter((g) => g.id).map((g) => [g.id.toLowerCase(), g.id]),
  ['science fiction', 'Sci-Fi'],
  ['sci-fi & fantasy', 'Sci-Fi'],
  ['sci-fi and fantasy', 'Sci-Fi'],
  ['scifi', 'Sci-Fi'],
  ['sci fi', 'Sci-Fi'],
  ['action & adventure', 'Action'],
  ['action and adventure', 'Action'],
  ['war', 'History'],
  ['war & politics', 'History'],
  ['docs', 'Documentary'],
  ['docuseries', 'Documentary'],
  ['family', 'Animation'],
  ['kids', 'Animation'],
  ['noir', 'Crime'],
  ['film-noir', 'Crime'],
  ['romance', 'Romance'],
  ['romantic', 'Romance'],
  ['western', 'Western'],
  ['music', 'Music'],
  ['musical', 'Music'],
  ['sport', 'Sport'],
  ['sports', 'Sport']
])

const STATIC_SPEC_BY_ID = new Map(
  [...HOME_SHELF_SPECS, ...DISCOVER_MOVIE_SHELF_SPECS, ...DISCOVER_SERIES_SHELF_SPECS].map((s) => [
    s.id,
    s
  ])
)

export function fnv1a64(input) {
  const bytes = b4a.from(String(input ?? ''), 'utf8')
  let hash = FNV_OFFSET
  for (let i = 0; i < bytes.length; i++) {
    hash = ((hash ^ BigInt(bytes[i])) * FNV_PRIME) & MASK64
  }
  return hash
}

export function splitmix64(x) {
  let z = (BigInt.asUintN(64, x) + SM_GAMMA) & MASK64
  z = ((z ^ (z >> 30n)) * SM_MUL1) & MASK64
  z = ((z ^ (z >> 27n)) * SM_MUL2) & MASK64
  return (z ^ (z >> 31n)) & MASK64
}

export function parseSessionSeed(raw) {
  if (raw === null || raw === undefined || raw === '') return null
  if (typeof raw === 'bigint') return BigInt.asUintN(64, raw)
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? BigInt.asUintN(64, BigInt(Math.trunc(raw))) : null
  }
  const s = String(raw).trim()
  if (!s) return null
  return /^-?\d+$/.test(s) ? BigInt.asUintN(64, BigInt(s)) : fnv1a64(s)
}

const rotl64 = (x, k) => {
  const v = BigInt.asUintN(64, x)
  const n = BigInt(k)
  return ((v << n) | (v >> (64n - n))) & MASK64
}

export function deterministicUnitDouble(sessionSeed, scopeKey) {
  const seed = parseSessionSeed(sessionSeed) ?? 0n
  const mixed = splitmix64((seed ^ rotl64(fnv1a64(scopeKey), 13)) & MASK64)
  return Number(mixed >> 11n) / 9007199254740992
}

export function shuffleForSession(items, sessionSeed, scopeKey) {
  if (!Array.isArray(items) || items.length <= 1) return Array.isArray(items) ? items.slice() : []
  const seed = parseSessionSeed(sessionSeed)
  if (seed === null) return items.slice()
  const out = items.slice()
  let state = splitmix64((seed ^ rotl64(fnv1a64(scopeKey), 13)) & MASK64)
  for (let i = out.length - 1; i >= 1; i--) {
    state = splitmix64(state)
    const j = Number(state % BigInt(i + 1))
    if (j !== i) {
      const tmp = out[i]
      out[i] = out[j]
      out[j] = tmp
    }
  }
  return out
}

export function normalizeImdbId(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^imdb:/, '')
    .split(':')[0]
    .trim()
  return /^tt\d{5,10}$/.test(clean) ? clean : ''
}

export const normalizeRawKey = (raw) =>
  normalizeImdbId(raw) ||
  String(raw || '')
    .trim()
    .toLowerCase()

export function normalizedItemKey(item) {
  const imdb = normalizeImdbId(item?.imdbId || item?.imdb_id || item?.id)
  if (imdb) return imdb
  const type = String(item?.type || 'movie')
    .trim()
    .toLowerCase()
  const title = String(item?.title || item?.name || '')
    .trim()
    .toLowerCase()
  return title ? `${type}:${title}:${Number(item?.year) || 0}` : ''
}

export function deduplicateShelves(rawShelves, excludedIds = []) {
  const seen = new Set()
  for (const raw of excludedIds || []) {
    const k = normalizeRawKey(raw)
    if (k) seen.add(k)
  }
  return (rawShelves || []).map((shelf) => {
    const items = []
    for (const item of shelf.items || []) {
      const k = normalizedItemKey(item)
      if (!k || seen.has(k)) continue
      seen.add(k)
      items.push(item)
    }
    return { ...shelf, items }
  })
}

export function mergePageItems(existing, incoming, globalExcludedIds = []) {
  const seen = new Set()
  for (const raw of globalExcludedIds || []) {
    const k = normalizeRawKey(raw)
    if (k) seen.add(k)
  }
  const out = []
  for (const item of existing || []) {
    const k = normalizedItemKey(item)
    if (k) seen.add(k)
    out.push(item)
  }
  for (const item of incoming || []) {
    const k = normalizedItemKey(item)
    if (!k || seen.has(k)) continue
    seen.add(k)
    out.push(item)
  }
  return out
}

export function normalizeGenre(raw) {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
  return clean ? CANONICAL_GENRES.get(clean) || null : null
}

export function stripEpisodeSuffix(title) {
  const clean = String(title || '').trim()
  return clean.replace(EPISODE_SUFFIX_RE, '').trim() || clean
}

export function watchedImdbSet(watched) {
  const out = new Set()
  for (const w of watched || []) {
    const imdb = normalizeImdbId(w?.imdbId || w?.imdb_id || w?.id)
    if (imdb) out.add(imdb)
  }
  return out
}

export function buildRecommendationSpecs(watched, { typeFilter = '', maxShelves = 3 } = {}) {
  const cap = Math.max(0, Math.min(12, Math.trunc(Number(maxShelves) || 0)))
  if (!cap || !Array.isArray(watched) || !watched.length) return []
  const normFilter = typeFilter === 'movie' || typeFilter === 'series' ? typeFilter : ''
  const sorted = [...watched].sort(
    (a, b) =>
      (Number(b?.updatedAt ?? b?.watchedAtMs) || 0) - (Number(a?.updatedAt ?? a?.watchedAtMs) || 0)
  )
  const seenImdb = new Set()
  const seenPairs = new Set()
  const specs = []
  for (const entry of sorted) {
    const rawTitle = String(entry?.title || '').trim()
    if (!rawTitle) continue
    const rawType = String(entry?.type || entry?.mediaType || '')
      .trim()
      .toLowerCase()
    const mediaType =
      rawType === 'series' || entry?.season != null || entry?.episode != null ? 'series' : 'movie'
    if (normFilter && mediaType !== normFilter) continue
    let primaryGenre = ''
    for (const g of Array.isArray(entry?.genres) ? entry.genres : []) {
      const norm = normalizeGenre(g) || String(g || '').trim()
      if (norm) {
        primaryGenre = norm
        break
      }
    }
    if (!primaryGenre) continue
    const imdb = normalizeImdbId(entry?.imdbId || entry?.imdb_id || entry?.id)
    if (imdb && seenImdb.has(imdb)) continue
    const pairKey = `${mediaType}:${primaryGenre.toLowerCase()}`
    if (seenPairs.has(pairKey)) continue
    if (imdb) seenImdb.add(imdb)
    seenPairs.add(pairKey)
    const slug = primaryGenre
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
    const pluralKind = mediaType === 'series' ? 'series' : 'movies'
    const subtitle = imdb ? `Similar ${pluralKind}` : `Top-rated ${primaryGenre} ${pluralKind}`
    specs.push({
      id: imdb ? `byw_${imdb}` : `rec_${mediaType}_${slug}`,
      title: `Because you watched ${stripEpisodeSuffix(rawTitle)}`,
      subtitle,
      type: mediaType,
      list: 'imdbRating',
      genre: primaryGenre,
      seedImdb: imdb
    })
    if (specs.length >= cap) break
  }
  return specs
}

export function specsForSurface(surface, { watched = [], type = '', maxRecommendations = 3 } = {}) {
  const clean = String(surface || 'home')
    .trim()
    .toLowerCase()
  if (clean === 'movies' || clean === 'movie') return [...DISCOVER_MOVIE_SHELF_SPECS]
  if (clean === 'series' || clean === 'tv' || clean === 'shows') {
    return [...DISCOVER_SERIES_SHELF_SPECS]
  }
  if (clean === 'recommendations' || clean === 'byw') {
    return buildRecommendationSpecs(watched, { typeFilter: type, maxShelves: maxRecommendations })
  }
  const base = [...HOME_SHELF_SPECS]
  return type === 'movie' || type === 'series' ? base.filter((s) => s.type === type) : base
}

export function findShelfSpec(
  shelfId,
  { watched = [], type = '', list = 'top', genre = '', title = '', seedImdb = '' } = {}
) {
  const cleanId = String(shelfId || '').trim()
  if (!cleanId) return null
  const hit = STATIC_SPEC_BY_ID.get(cleanId)
  if (hit) return hit
  const recHit = buildRecommendationSpecs(watched, { maxShelves: 12 }).find((r) => r.id === cleanId)
  if (recHit) return recHit
  if (cleanId.startsWith('byw_')) {
    const imdb = normalizeImdbId(cleanId.slice(4))
    if (imdb) {
      return {
        id: cleanId,
        title: title || 'Recommended',
        type: type === 'series' ? 'series' : 'movie',
        list: list || 'imdbRating',
        genre: genre || '',
        seedImdb: imdb
      }
    }
  }
  if (type === 'movie' || type === 'series') {
    return {
      id: cleanId,
      title: title || cleanId,
      type,
      list: list || 'top',
      genre: genre || '',
      seedImdb: normalizeImdbId(seedImdb)
    }
  }
  return null
}

export function buildSimilarFallbackQueries(mediaType, genres = []) {
  const normType = mediaType === 'series' ? 'series' : 'movie'
  const canonical = []
  const seen = new Set()
  for (const raw of genres || []) {
    const g = normalizeGenre(raw)
    if (g && !seen.has(g.toLowerCase())) {
      seen.add(g.toLowerCase())
      canonical.push(g)
      if (canonical.length === 2) break
    }
  }
  if (canonical.length >= 2) {
    return [
      { type: normType, list: 'top', genre: canonical[0] },
      { type: normType, list: 'imdbRating', genre: canonical[0] },
      { type: normType, list: 'top', genre: canonical[1] }
    ]
  }
  const g = canonical[0] || ''
  return [
    { type: normType, list: 'top', genre: g },
    { type: normType, list: 'imdbRating', genre: g }
  ]
}

const metadataRichness = (item) =>
  (Array.isArray(item?.genres) ? item.genres.length : 0) * 2 +
  (item?.poster ? 2 : 0) +
  (item?.backdrop ? 2 : 0) +
  (item?.rating ? 2 : 0) +
  (item?.description ? 1 : 0) +
  (item?.runtime ? 1 : 0) +
  (Number(item?.year) > 0 ? 1 : 0) +
  (item?.inLibrary ? 1 : 0)

export function rankGenreSimilar({
  targetImdbId = '',
  targetTitle = '',
  targetType = 'movie',
  targetGenres = [],
  targetYear = null,
  candidates = [],
  sessionSeed = null,
  limit = 24
} = {}) {
  const cap = Math.max(0, Math.trunc(Number(limit) || 0))
  if (!cap || !Array.isArray(candidates) || !candidates.length) return []
  const normTargetImdb = normalizeImdbId(targetImdbId)
  const normTargetType = targetType === 'series' ? 'series' : 'movie'
  const normTargetTitle = String(targetTitle || '')
    .trim()
    .toLowerCase()
  const scopeAnchor = normTargetImdb || `${normTargetType}:${normTargetTitle}`

  const targetGenreList = []
  const targetGenreSet = new Set()
  for (const raw of targetGenres || []) {
    const k = (normalizeGenre(raw) || String(raw || '').trim()).toLowerCase()
    if (k && !targetGenreSet.has(k)) {
      targetGenreSet.add(k)
      targetGenreList.push(k)
    }
  }
  const primaryGenre = targetGenreList[0] || ''

  const deduped = new Map()
  for (const cand of candidates) {
    if (!cand || typeof cand !== 'object') continue
    const candImdb = normalizeImdbId(cand.imdbId || cand.imdb_id || cand.id)
    const candType = cand.type === 'series' ? 'series' : 'movie'
    const candTitle = String(cand.title || cand.name || '')
      .trim()
      .toLowerCase()
    if (normTargetImdb && candImdb === normTargetImdb) continue
    if (normTargetTitle && candType === normTargetType && candTitle === normTargetTitle) continue
    const key = normalizedItemKey(cand)
    if (!key) continue
    const prev = deduped.get(key)
    if (!prev || metadataRichness(cand) > metadataRichness(prev)) deduped.set(key, cand)
  }

  const parsedTargetYear = Number(targetYear)
  const hasTargetYear = Number.isFinite(parsedTargetYear) && parsedTargetYear > 0
  const scored = []
  for (const [key, cand] of deduped.entries()) {
    let score = 0
    const candGenres = new Set()
    for (const raw of cand.genres || []) {
      const k = (normalizeGenre(raw) || String(raw || '').trim()).toLowerCase()
      if (k) candGenres.add(k)
    }
    if (targetGenreSet.size > 0 && candGenres.size > 0) {
      let shared = 0
      for (const g of targetGenreSet) if (candGenres.has(g)) shared++
      const union = targetGenreSet.size + candGenres.size - shared
      if (union > 0) score += (shared / union) * 5.0
      if (primaryGenre && candGenres.has(primaryGenre)) score += 1.5
      if (shared >= 2) score += 1.2
    }
    const candYear = Number(cand.year)
    if (hasTargetYear && Number.isFinite(candYear) && candYear > 0) {
      const diff = Math.abs(parsedTargetYear - candYear)
      if (diff <= 3) score += 1.0
      else if (diff <= 8) score += 0.6
      else if (diff <= 15) score += 0.25
    }
    const rating = Number.parseFloat(String(cand.rating || '').split('/')[0])
    if (Number.isFinite(rating) && rating > 0) {
      score += Math.min(4.5, Math.max(0, rating - 5.5)) * 0.35
    }
    if (sessionSeed !== null && sessionSeed !== undefined && sessionSeed !== '') {
      score += deterministicUnitDouble(sessionSeed, `sim:${scopeAnchor}:${key}`) * 0.45
    }
    scored.push({ key, item: cand, score })
  }
  scored.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
  return scored.slice(0, cap).map((r) => r.item)
}

export function genreToMetaSlugs(genre, list = 'top') {
  const g = String(genre || '')
    .trim()
    .toLowerCase()
  if (!g) return list === 'imdbRating' ? ['top-rated', 'top_rated', 'popular'] : ['popular', 'top']
  const slug = g.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return slug ? [`genre/${slug}`, slug, `popular/${slug}`] : ['popular']
}
