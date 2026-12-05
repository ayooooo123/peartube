// Keyless film-series lookup for the similar engine: the other members of the seed's Wikidata
// "part of the series" (P179), matched by IMDb ID (P345). Works without a TMDB key and catches
// series whose titles share no words (Casino Royale -> Quantum of Solace).
import { IMDB_RE } from './similar-score.js'

const WIKIDATA_SPARQL = 'https://query.wikidata.org/sparql'
// Wikimedia answers HTTP 429 to a browser user agent sent from a non-browser client, and the repo
// forbids an app-named agent, so this lookup sends the neutral media-client agent that
// src/acquire.js already uses.
const WIKIDATA_HEADERS = {
  'user-agent': 'VLC/3.0.18 LibVLC/3.0.18',
  accept: 'application/sparql-results+json'
}

function seriesMembersQuery(imdbId) {
  return `SELECT ?imdb (MIN(YEAR(?date)) AS ?year) (COUNT(DISTINCT ?shared) AS ?sharedCast) WHERE {
  ?seed wdt:P345 "${imdbId}" ; wdt:P179 ?series .
  ?m wdt:P179 ?series ; wdt:P345 ?imdb .
  FILTER(?m != ?seed)
  OPTIONAL { ?m wdt:P577 ?date }
  OPTIONAL { ?m wdt:P161 ?shared . ?seed wdt:P161 ?shared }
} GROUP BY ?imdb LIMIT 60`
}

// Members sharing more credited cast with the seed come first, then members closer in release
// year, so the same-era entries of a long series lead. `weight` is the member's shared cast
// relative to the best-linked member (0..1).
export function parseSeriesMembers(data, seedYear) {
  const rows = Array.isArray(data?.results?.bindings) ? data.results.bindings : []
  const byId = new Map()
  for (const row of rows) {
    const imdbId = String(row?.imdb?.value || '').trim()
    if (!IMDB_RE.test(imdbId) || byId.has(imdbId)) continue
    const year = Number(row?.year?.value) || null
    const sharedCast = Number(row?.sharedCast?.value) || 0
    byId.set(imdbId, { imdbId, year, sharedCast, weight: 0 })
  }
  const members = [...byId.values()]
  const maxShared = Math.max(1, ...members.map((m) => m.sharedCast))
  for (const m of members) m.weight = Math.round((m.sharedCast / maxShared) * 100) / 100
  const yearGap = (m) => (seedYear && m.year ? Math.abs(seedYear - m.year) : 999)
  return members.sort(
    (a, b) =>
      b.sharedCast - a.sharedCast || yearGap(a) - yearGap(b) || a.imdbId.localeCompare(b.imdbId)
  )
}

// `safeJson(url, timeoutMs, headers)` resolves to the parsed body or null; failures yield [].
export async function fetchSeriesMembers(safeJson, imdbId, seedYear, timeoutMs = 4000) {
  if (!IMDB_RE.test(imdbId)) return []
  const url = `${WIKIDATA_SPARQL}?query=${encodeURIComponent(seriesMembersQuery(imdbId))}`
  return parseSeriesMembers(await safeJson(url, timeoutMs, WIKIDATA_HEADERS), seedYear)
}
