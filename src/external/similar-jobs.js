// Candidate discovery helpers for the similar engine: wave-1 Cinemeta search and genre jobs,
// 2-hop query collection, and enrichment priority. Pure apart from the fetchers passed in.
import { normList, parseSignals, STOP_WORDS } from './similar-score.js'

export function signalPriority(entry) {
  let priority = 0
  for (const s of entry.signals) {
    if (s.startsWith('tmdb:rec:')) priority += 6
    else if (s.startsWith('director:') || s.startsWith('writer:')) priority += 4
    else if (s.startsWith('franchise:') || s.startsWith('tmdb:sim:')) priority += 3
    else if (s.startsWith('cast:')) priority += 2
  }
  return priority
}

export function buildWave1Jobs(base, mediaType, seedProfile, safeJson, safeGenreJson = safeJson) {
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

export function collectHop2Queries(verifiedDirect, seedProfile, prolificCast) {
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
