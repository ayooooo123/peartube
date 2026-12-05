// Keyless film-series lookup for the similar engine: the other members of the seed's Wikidata
// "part of the series" (P179), matched by IMDb ID (P345). Works without a TMDB key and catches
// series whose titles share no words (Casino Royale -> Quantum of Solace).
import { IMDB_RE, normalizeSimilarItem } from './similar-score.js'

// WDQS v2 endpoint (v1 at query.wikidata.org degrades from February 2027 and retires June 2027).
const WIKIDATA_SPARQL = 'https://query-next.wikidata.org/sparql'
// Wikimedia's User-Agent policy asks for a descriptive agent with a contact URL; the repo forbids
// an app-named agent, so this names the feature and the maintainer's public contact.
export const WIKIDATA_USER_AGENT = 'FilmSeriesMetadata/1.0 (https://github.com/ayooooo123)'
const WIKIDATA_HEADERS = {
  'user-agent': WIKIDATA_USER_AGENT,
  accept: 'application/sparql-results+json'
}
const QUERY_TIMEOUT = '3s'
const REQUEST_TIMEOUT_MS = 3500
const MEMBER_LIMIT = 24
const CACHE_MAX = 256
const HIT_TTL_MS = 24 * 60 * 60_000
const MISS_TTL_MS = 10 * 60_000
const COOLDOWN_DEFAULT_MS = 60_000
const COOLDOWN_MAX_MS = 60 * 60_000
// Upper bound on a series-only list (used when the seed's own metadata cannot load).
const SERIES_ONLY_MAX = 6

// Server-side order and limit keep the cutoff deterministic: most shared cast first, then the
// newest members. Labels in "mul" cover titles that are the same in every language (Skyfall).
function seriesMembersQuery(imdbId) {
  return `SELECT ?imdb (MIN(?lbl) AS ?label) (MIN(YEAR(?date)) AS ?year) (MIN(YEAR(?seedDate)) AS ?seedYear) (COUNT(DISTINCT ?shared) AS ?sharedCast) WHERE {
  ?seed wdt:P345 "${imdbId}" ; wdt:P179 ?series .
  ?m wdt:P179 ?series ; wdt:P345 ?imdb .
  FILTER(?m != ?seed)
  OPTIONAL { ?seed wdt:P577 ?seedDate }
  OPTIONAL { ?m rdfs:label ?lbl FILTER(LANG(?lbl) IN ("en", "mul")) }
  OPTIONAL { ?m wdt:P577 ?date }
  OPTIONAL { ?m wdt:P161 ?shared . ?seed wdt:P161 ?shared }
} GROUP BY ?imdb ORDER BY DESC(?sharedCast) DESC(?year) ?imdb LIMIT ${MEMBER_LIMIT}`
}

// Members sharing more credited cast with the seed come first, then members closer in release
// year, so the same-era entries of a long series lead. `weight` is the member's shared cast
// relative to the best-linked member (0..1); `order` is the member's place in that order.
export function parseSeriesMembers(data, seedYear = null) {
  const rows = Array.isArray(data?.results?.bindings) ? data.results.bindings : []
  const byId = new Map()
  let year0 = seedYear
  for (const row of rows) {
    const imdbId = String(row?.imdb?.value || '').trim()
    if (!IMDB_RE.test(imdbId) || byId.has(imdbId)) continue
    year0 ||= Number(row?.seedYear?.value) || null
    byId.set(imdbId, {
      imdbId,
      title: String(row?.label?.value || '').trim(),
      year: Number(row?.year?.value) || null,
      sharedCast: Number(row?.sharedCast?.value) || 0,
      weight: 0,
      order: 0
    })
  }
  const members = [...byId.values()]
  const maxShared = Math.max(1, ...members.map((m) => m.sharedCast))
  const yearGap = (m) => (year0 && m.year ? Math.abs(year0 - m.year) : 999)
  members.sort(
    (a, b) =>
      b.sharedCast - a.sharedCast || yearGap(a) - yearGap(b) || a.imdbId.localeCompare(b.imdbId)
  )
  for (const [order, m] of members.entries()) {
    m.weight = Math.round((m.sharedCast / maxShared) * 100) / 100
    m.order = order
  }
  return members
}

function retryAfterMs(value, now) {
  const raw = String(value || '').trim()
  if (!raw) return COOLDOWN_DEFAULT_MS
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : Date.parse(raw) - now
  if (!Number.isFinite(ms)) return COOLDOWN_DEFAULT_MS
  return Math.min(Math.max(ms, 1000), COOLDOWN_MAX_MS)
}

// One lookup per engine (service-wide): bounded cache, in-flight dedupe, and a shared cooldown
// after HTTP 429/503 that honors Retry-After. `fetchJson(url, timeoutMs, headers)` resolves to
// `{ status, headers, data }` or null and enforces the privacy gate on every hop. Resolves to
// the member list, or [] when the lookup is blocked, cooling down, or failed.
export function createSeriesLookup({ fetchJson, isClearnetBlocked = () => false, getNow }) {
  const cache = new Map()
  const inflight = new Map()
  let cooldownUntil = 0

  function remember(imdbId, members, ttl) {
    cache.delete(imdbId)
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value)
    cache.set(imdbId, { members, until: getNow() + ttl })
  }

  async function load(imdbId) {
    const url = `${WIKIDATA_SPARQL}?query=${encodeURIComponent(seriesMembersQuery(imdbId))}&timeout=${QUERY_TIMEOUT}`
    const res = await fetchJson(url, REQUEST_TIMEOUT_MS, WIKIDATA_HEADERS)
    // Privacy turned on while the request ran: discard the answer and keep nothing.
    if (isClearnetBlocked()) return []
    if (res?.status === 429 || res?.status === 503) {
      cooldownUntil = getNow() + retryAfterMs(res.headers?.['retry-after'], getNow())
      return []
    }
    if (res?.status !== 200 || !Array.isArray(res.data?.results?.bindings)) {
      remember(imdbId, [], MISS_TTL_MS)
      return []
    }
    const members = parseSeriesMembers(res.data)
    remember(imdbId, members, HIT_TTL_MS)
    return members
  }

  // `peek` returns cached members synchronously (or undefined) so callers never wait on a miss.
  function peek(imdbId) {
    const hit = cache.get(imdbId)
    if (!hit) return undefined
    if (getNow() >= hit.until) {
      cache.delete(imdbId)
      return undefined
    }
    return hit.members
  }

  function lookup(imdbId) {
    if (!IMDB_RE.test(imdbId) || isClearnetBlocked()) return Promise.resolve([])
    const hit = peek(imdbId)
    if (hit) return Promise.resolve(hit)
    if (getNow() < cooldownUntil) return Promise.resolve([])
    let pending = inflight.get(imdbId)
    if (!pending) {
      pending = load(imdbId)
        .catch(() => [])
        .finally(() => inflight.delete(imdbId))
      inflight.set(imdbId, pending)
    }
    return pending
  }

  return { lookup, peek }
}

// Similar result made of series members alone, in series order, or null when there are none.
export function seriesOnlyResult(imdbId, members) {
  const items = (members || [])
    .slice(0, SERIES_ONLY_MAX)
    .map((m) =>
      normalizeSimilarItem({ imdb_id: m.imdbId, type: 'movie', name: m.title, year: m.year })
    )
    .filter((item) => item && item.title !== item.imdbId)
  if (!items.length) return null
  return { items, partial: true, source: 'wikidata', seed: { imdbId, type: 'movie' } }
}
