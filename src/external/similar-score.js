// Pure, zero-I/O multi-signal similarity scoring for movies and TV series.
// Evaluates franchise/series lineage, shared creators (directors/writers), cast
// linkage (with prolific-actor dampening), 2-hop shared-universe corroboration,
// multi-genre overlap, tone/medium guards, country/era proximity, synopsis
// overlap, quality calibration, and optional TMDB collaborative ranks.

export const IMDB_RE = /^tt\d{5,10}$/

export const STOP_WORDS = new Set(
  'the a an of and in on at to for with from by is are was were be as it its his her their this that who into out up about over after before when while where must finds find life lives young old back through against between under own only most more very just but not also has have had can will would could they them him she you your our other some than then now well way even many much make take get set help become becomes named called leads double new series animated show movie film part chapter volume season episode adventures story tales chronicles return returns rise beyond unlimited legacy reloaded revolutions resurrections begins forever world city man men woman girl boy one two three all'.split(
    ' '
  )
)

// Single common English words that frequently appear in unrelated show titles.
const GENERIC_SINGLE_TITLES = new Set(
  'dark lost you from her him run home life love time fire gold king queen boys girls friends crown wire shield flash arrow suits house office power evil see silo bones weeds scrubs cheers wings ghosts shameless revenge castle fringe grimm elementary supernatural heroes charmed titans legion prey drive heat rush crash signs split glass nope moon salt edge fury glory grace truth trust faith angel devil beast alien blood black white green red blue night day light shadow ghost dead alive gone away alone broken secret hidden silent wild free true real big small little good bad last first next final'.split(
    ' '
  )
)

export const EXCLUDED_UNMATCHED_GENRES = new Set([
  'documentary',
  'reality-tv',
  'talk-show',
  'game-show',
  'news'
])

const RESONANCE_GENRES = ['sci-fi', 'fantasy', 'mystery']

export function normList(v) {
  if (!Array.isArray(v)) return []
  return v.map((x) => String(x || '').trim()).filter(Boolean)
}

export function normCountries(raw) {
  return String(raw || '')
    .split(/[,/]/)
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
}

export function normYear(raw) {
  const m = /\b(19\d\d|20\d\d)\b/.exec(String(raw || ''))
  return m ? Number(m[1]) : null
}

function normTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function pickBackdrop(m, imdbId) {
  if (typeof m?.background === 'string' && m.background) return m.background
  if (typeof m?.backdrop === 'string' && m.backdrop) return m.backdrop
  return `/v1/backdrop/${imdbId}`
}

export function normalizeSimilarItem(m, fallbackType) {
  const imdbId = String(m?.imdb_id || m?.imdbId || m?.id || '')
    .replace(/^imdb:/i, '')
    .split(':')[0]
    .trim()
  if (!IMDB_RE.test(imdbId)) return null
  const type = m?.type === 'series' || fallbackType === 'series' ? 'series' : 'movie'
  return {
    imdbId,
    id: `imdb:${imdbId}`,
    type,
    title: String(m?.name || m?.title || imdbId).trim(),
    year: normYear(m?.releaseInfo || m?.year),
    rating: m?.imdbRating || m?.rating ? String(m.imdbRating || m.rating) : '',
    runtime: m?.runtime ? String(m.runtime) : '',
    genres: normList(m?.genres || m?.genre).slice(0, 6),
    description: String(m?.description || '').slice(0, 1200),
    poster: typeof m?.poster === 'string' && m.poster ? m.poster : `/v1/poster/${imdbId}`,
    backdrop: pickBackdrop(m, imdbId)
  }
}

export function extractFranchiseInfo(title) {
  const clean = String(title || '').trim()
  const fullNorm = normTitle(clean)
  const fullNoArticle = fullNorm.replace(/^(the|a|an)\s+/, '').trim()
  const hasSubtitle = /[:\-–—]/.test(clean)
  const rootRaw = hasSubtitle ? clean.split(/[:\-–—]/)[0].trim() : clean
  const rootNorm = normTitle(rootRaw)
    .replace(/^(the|a|an)\s+/, '')
    .trim()
  const queries = []
  if (hasSubtitle && rootNorm.length >= 4 && !STOP_WORDS.has(rootNorm)) {
    queries.push(rootRaw.replace(/^(the|a|an)\s+/i, '').trim())
  } else if (!hasSubtitle) {
    const words = fullNoArticle.split(/\s+/).filter(Boolean)
    if (words.length === 1 && words[0].length >= 4 && !GENERIC_SINGLE_TITLES.has(words[0])) {
      queries.push(clean.replace(/^(the|a|an)\s+/i, '').trim())
    } else if (words.length >= 2 || (words.length === 1 && words[0].length >= 4)) {
      queries.push(clean)
    }
  }
  return {
    fullNorm,
    fullNoArticle,
    hasSubtitle,
    rootNorm,
    queries: [...new Set(queries)].slice(0, 2)
  }
}

export function buildSeedProfile(seed) {
  const imdbId = String(seed?.imdb_id || seed?.imdbId || seed?.id || '')
    .replace(/^imdb:/i, '')
    .split(':')[0]
    .trim()
  const genres = normList(seed?.genres || seed?.genre)
  const cast = normList(seed?.cast)
  const writers = normList(seed?.writer || seed?.writers)
  const directors = normList(seed?.director || seed?.directors)
  return {
    imdbId,
    title: String(seed?.name || seed?.title || imdbId).trim(),
    type: seed?.type === 'series' ? 'series' : 'movie',
    genres,
    genreSet: new Set(genres.map((g) => g.toLowerCase())),
    primaryGenre: genres[0] ? genres[0].toLowerCase() : '',
    cast,
    castSet: new Set(cast.map((x) => x.toLowerCase())),
    writers,
    writerSet: new Set(writers.map((x) => x.toLowerCase())),
    directors,
    directorSet: new Set(directors.map((x) => x.toLowerCase())),
    countries: new Set(normCountries(seed?.country)),
    year: normYear(seed?.releaseInfo || seed?.year),
    descTokens: new Set(tokenize(seed?.description)),
    franchise: extractFranchiseInfo(seed?.name || seed?.title || '')
  }
}

export function parseSignals(signals) {
  const list = Array.isArray(signals) ? signals : [...(signals || [])]
  let writerSearchHit = false
  let directorSearchHit = false
  let hop2WriterHit = false
  let hop2StemHit = false
  let seriesWeight = null
  let seriesOrder = null
  let tmdbRecRank = null
  let tmdbSimRank = null
  const castSearchNames = []

  for (const s of list) {
    if (s.startsWith('writer:')) writerSearchHit = true
    else if (s.startsWith('director:')) directorSearchHit = true
    else if (s.startsWith('cast:')) castSearchNames.push(s.slice(5).toLowerCase())
    else if (s.startsWith('hop2-writer:')) hop2WriterHit = true
    else if (s.startsWith('series:')) {
      // `series:<weight 0..1>[:<order>]`
      const [w, order] = s.slice(7).split(':').map(Number)
      if (Number.isFinite(w) && (seriesWeight === null || w > seriesWeight)) seriesWeight = w
      if (Number.isInteger(order) && (seriesOrder === null || order < seriesOrder)) {
        seriesOrder = order
      }
    } else if (s.startsWith('hop2-stem:')) hop2StemHit = true
    else if (s.startsWith('tmdb:rec:')) {
      const rank = Number(s.slice(9))
      if (Number.isFinite(rank) && (tmdbRecRank === null || rank < tmdbRecRank)) tmdbRecRank = rank
    } else if (s.startsWith('tmdb:sim:')) {
      const rank = Number(s.slice(9))
      if (Number.isFinite(rank) && (tmdbSimRank === null || rank < tmdbSimRank)) tmdbSimRank = rank
    }
  }
  return {
    writerSearchHit,
    directorSearchHit,
    hop2WriterHit,
    hop2StemHit,
    tmdbRecRank,
    tmdbSimRank,
    castSearchNames,
    seriesWeight,
    seriesOrder
  }
}

function scoreGenreAlignment(seedProfile, candGenreSet, inter) {
  const union = new Set([...seedProfile.genreSet, ...candGenreSet]).size
  const jaccard = union > 0 ? inter / union : 0
  const recall = seedProfile.genreSet.size > 0 ? inter / seedProfile.genreSet.size : 0
  let score = jaccard * 30 + recall * 14

  const isSeedAnim = seedProfile.genreSet.has('animation')
  const isSeedComedy = seedProfile.genreSet.has('comedy')
  const isSeedHorror = seedProfile.genreSet.has('horror')
  if (isSeedAnim && candGenreSet.has('animation')) score += 10
  if (isSeedAnim && !candGenreSet.has('animation')) score -= 10
  if (!isSeedAnim && candGenreSet.has('animation')) score -= 14
  if (!isSeedComedy && candGenreSet.has('comedy')) score -= 15
  if (isSeedComedy && !candGenreSet.has('comedy')) score -= 12
  if (!isSeedHorror && candGenreSet.has('horror')) score -= 8
  for (const rg of RESONANCE_GENRES) {
    if (seedProfile.genreSet.has(rg) && candGenreSet.has(rg)) score += 3
  }
  return score
}

function scoreFranchiseLineage(
  seedProfile,
  candTitle,
  hasCreatorOrCast,
  countryMatch,
  primaryGenreMatch
) {
  const candTitleNorm = normTitle(candTitle)
  const candNoArticle = candTitleNorm.replace(/^(the|a|an)\s+/, '').trim()
  const fr = seedProfile.franchise
  if (fr.fullNorm && (candTitleNorm === fr.fullNorm || candNoArticle === fr.fullNoArticle)) {
    return 24
  }
  if (
    fr.fullNoArticle.length >= 4 &&
    !GENERIC_SINGLE_TITLES.has(fr.fullNoArticle) &&
    (candTitleNorm.startsWith(`${fr.fullNorm} `) ||
      candNoArticle.startsWith(`${fr.fullNoArticle} `))
  ) {
    return 24
  }
  if (
    fr.hasSubtitle &&
    fr.rootNorm.length >= 4 &&
    new RegExp(`\\b${escapeRegExp(fr.rootNorm)}\\b`).test(candTitleNorm)
  ) {
    if (hasCreatorOrCast) return 24
    if (countryMatch !== false && primaryGenreMatch && !GENERIC_SINGLE_TITLES.has(fr.rootNorm))
      return 18
  }
  return 0
}

function scoreQualityAndPopularity(candidateMeta, candYear, currentYear) {
  let score = 0
  const rating = Number.parseFloat(candidateMeta?.imdbRating || candidateMeta?.rating || '')
  if (Number.isFinite(rating) && rating > 0) {
    if (rating >= 7.0) score += (rating - 6.5) * 4.5
    else if (rating >= 6.0) score += (rating - 6.5) * 4.0
    else score += (rating - 6.5) * 9.0
  } else {
    score -= 28
  }
  if (candYear && candYear > currentYear) score -= 12

  const pop =
    Number(candidateMeta?.popularities?.trakt || 0) +
    Number(candidateMeta?.popularities?.moviedb || 0)
  if (pop > 0) score += Math.min(Math.log10(pop + 1), 4) * 1.8
  return score
}

export function scoreSimilarCandidate(seedProfile, candidateMeta, ctx = {}) {
  const candId = String(candidateMeta?.imdb_id || candidateMeta?.imdbId || candidateMeta?.id || '')
    .replace(/^imdb:/i, '')
    .split(':')[0]
    .trim()
  if (!IMDB_RE.test(candId) || candId === seedProfile.imdbId) return null

  const sig = parseSignals(ctx.signals)
  const prolificCast = ctx.prolificCast || new Set()
  const currentYear = ctx.currentYear || new Date().getFullYear()

  const candGenres = normList(candidateMeta?.genres || candidateMeta?.genre)
  const candGenreSet = new Set(candGenres.map((g) => g.toLowerCase()))
  const isTmdbCollaborative = sig.tmdbRecRank !== null || sig.tmdbSimRank !== null
  if (candGenreSet.size === 0 && !isTmdbCollaborative) return null

  if (!seedProfile.genreSet.has('short') && candGenreSet.has('short')) return null
  for (const eg of EXCLUDED_UNMATCHED_GENRES) {
    if (!seedProfile.genreSet.has(eg) && candGenreSet.has(eg)) return null
  }

  let inter = 0
  for (const g of candGenreSet) {
    if (seedProfile.genreSet.has(g)) inter++
  }

  const candCast = normList(candidateMeta?.cast).map((x) => x.toLowerCase())
  const candWriters = normList(candidateMeta?.writer || candidateMeta?.writers).map((x) =>
    x.toLowerCase()
  )
  const candDirectors = normList(candidateMeta?.director || candidateMeta?.directors).map((x) =>
    x.toLowerCase()
  )
  const sharedCastList = candCast.filter((x) => seedProfile.castSet.has(x))
  const sharedWriters = candWriters.filter((x) => seedProfile.writerSet.has(x)).length
  const sharedDirectors = candDirectors.filter((x) => seedProfile.directorSet.has(x)).length

  if (
    inter === 0 &&
    sharedWriters === 0 &&
    sharedDirectors === 0 &&
    sig.tmdbRecRank === null &&
    sig.seriesWeight === null
  ) {
    return null
  }

  let score = scoreGenreAlignment(seedProfile, candGenreSet, inter)

  const candCountries = normCountries(candidateMeta?.country)
  let countryMatch = null
  if (seedProfile.countries.size > 0 && candCountries.length > 0) {
    countryMatch = candCountries.some((c) => seedProfile.countries.has(c))
    score += countryMatch ? 7 : -6
  }

  const hasCreatorOrCast =
    sharedWriters > 0 ||
    sharedDirectors > 0 ||
    sharedCastList.length > 0 ||
    sig.writerSearchHit ||
    sig.directorSearchHit ||
    sig.castSearchNames.length > 0
  const primaryGenreMatch = Boolean(
    seedProfile.primaryGenre && candGenreSet.has(seedProfile.primaryGenre)
  )
  const candRating = Number.parseFloat(candidateMeta?.imdbRating || candidateMeta?.rating || '')
  const candYear = normYear(candidateMeta?.releaseInfo || candidateMeta?.year)
  // A curated film-series link (Wikidata P179) counts like a title-lineage match, so a series
  // whose titles share no words (Casino Royale -> Quantum of Solace) still ranks as one.
  // Members sharing more cast with the seed earn up to 28, and closer release years up to 4.
  const seriesEra =
    seedProfile.year && candYear ? Math.max(0, 1 - Math.abs(seedProfile.year - candYear) / 20) : 0
  const rawFranchiseBonus = Math.max(
    sig.seriesWeight === null
      ? 0
      : 16 + 12 * Math.min(Math.max(sig.seriesWeight, 0), 1) + 4 * seriesEra,
    scoreFranchiseLineage(
      seedProfile,
      candidateMeta?.name || candidateMeta?.title || '',
      hasCreatorOrCast,
      countryMatch,
      primaryGenreMatch
    )
  )
  const franchiseBonus =
    rawFranchiseBonus > 0 && Number.isFinite(candRating) && candRating < 6.0
      ? rawFranchiseBonus * 0.35
      : rawFranchiseBonus
  score += franchiseBonus

  if (sharedDirectors > 0) score += 22 + Math.min(sharedDirectors - 1, 1) * 10
  else if (sig.directorSearchHit) score += 14
  if (sharedWriters > 0) score += 24 + Math.min(sharedWriters - 1, 2) * 18
  else if (sig.writerSearchHit) score += 14

  const hasCorroboration =
    franchiseBonus > 0 ||
    sharedWriters > 0 ||
    sharedDirectors > 0 ||
    sig.writerSearchHit ||
    sig.directorSearchHit ||
    sig.hop2WriterHit ||
    sig.hop2StemHit
  if (sharedCastList.length > 0) {
    const rawCast = 14 + Math.min(sharedCastList.length - 1, 2) * 7
    const allProlific = sharedCastList.every((c) => prolificCast.has(c))
    score += !hasCorroboration && allProlific ? rawCast * 0.45 : rawCast
  } else if (sig.castSearchNames.length > 0) {
    const allProlific = sig.castSearchNames.every((c) => prolificCast.has(c))
    score += !hasCorroboration && allProlific ? 3.5 : 8
  }

  if (primaryGenreMatch && countryMatch !== false) {
    let hop2Bonus = 0
    if (sig.hop2WriterHit) hop2Bonus += 14
    if (sig.hop2StemHit) hop2Bonus += 14
    score += Math.min(hop2Bonus, 26)
  }

  if (seedProfile.year && candYear) {
    const diff = Math.abs(seedProfile.year - candYear)
    if (diff <= 8) score += 6
    else if (diff <= 16) score += 3
    else if (diff > 35) score -= 3
  }

  if (seedProfile.descTokens.size > 0 && candidateMeta?.description) {
    const seenDesc = new Set()
    let descHits = 0
    for (const tok of tokenize(candidateMeta.description)) {
      if (seedProfile.descTokens.has(tok) && !seenDesc.has(tok)) {
        seenDesc.add(tok)
        descHits++
      }
    }
    score += Math.min(descHits, 6) * 3.5
  }

  score += scoreQualityAndPopularity(candidateMeta, candYear, currentYear)

  if (sig.tmdbRecRank !== null) score += Math.max(18, 38 - sig.tmdbRecRank * 0.8)
  if (sig.tmdbSimRank !== null) score += Math.max(10, 22 - sig.tmdbSimRank * 0.5)

  return Math.round(score * 100) / 100
}

function isFranchiseMatch(seedProfile, candidateMeta) {
  const candTitleNorm = normTitle(candidateMeta?.name || candidateMeta?.title || '')
  const candNoArticle = candTitleNorm.replace(/^(the|a|an)\s+/, '').trim()
  const fr = seedProfile.franchise
  if (fr.fullNorm && (candTitleNorm === fr.fullNorm || candNoArticle === fr.fullNoArticle)) {
    return true
  }
  if (
    fr.fullNoArticle.length >= 4 &&
    !GENERIC_SINGLE_TITLES.has(fr.fullNoArticle) &&
    (candTitleNorm.startsWith(`${fr.fullNorm} `) ||
      candNoArticle.startsWith(`${fr.fullNoArticle} `))
  ) {
    return true
  }
  if (
    fr.hasSubtitle &&
    fr.rootNorm.length >= 4 &&
    !GENERIC_SINGLE_TITLES.has(fr.rootNorm) &&
    new RegExp(`\\b${escapeRegExp(fr.rootNorm)}\\b`).test(candTitleNorm)
  ) {
    return true
  }
  return false
}

export function rankSimilarCandidates(seed, candidates, ctx = {}) {
  const seedProfile = buildSeedProfile(seed)
  const ranked = []
  for (const cand of candidates || []) {
    const meta = cand?.meta || cand
    const score = scoreSimilarCandidate(seedProfile, meta, {
      signals: cand?.signals,
      prolificCast: ctx.prolificCast,
      currentYear: ctx.currentYear
    })
    if (score === null) continue
    const item = normalizeSimilarItem(meta, seedProfile.type)
    if (!item) continue
    const { seriesWeight, seriesOrder } = parseSignals(cand?.signals)
    const seriesMember = seriesWeight !== null
    ranked.push({
      item,
      score,
      seriesMember,
      seriesOrder: seriesOrder ?? Number.MAX_SAFE_INTEGER,
      franchise: seriesMember || isFranchiseMatch(seedProfile, meta)
    })
  }
  // Equal scores keep the film-series order (shared cast, then release-year distance).
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.seriesOrder - b.seriesOrder ||
      a.item.imdbId.localeCompare(b.item.imdbId)
  )

  // A long film series (25 Bond films) must not flood the shelf: keep at most `maxSeries`
  // members, of which the first `maxFranchiseHead` franchise rows lead.
  const maxSeries = Number.isInteger(ctx.maxSeries) ? ctx.maxSeries : 6
  let seriesKept = 0

  const maxFranchiseHead = Number.isInteger(ctx.maxFranchiseHead) ? ctx.maxFranchiseHead : 4
  const head = []
  const overflowFranchise = []
  let franchiseKept = 0
  let nonFranchiseKept = 0
  for (const row of ranked) {
    if (row.seriesMember && seriesKept++ >= maxSeries) continue
    if (row.franchise) {
      if (franchiseKept < maxFranchiseHead) {
        franchiseKept++
        head.push(row.item)
      } else {
        overflowFranchise.push(row.item)
      }
    } else {
      nonFranchiseKept++
      head.push(row.item)
      if (nonFranchiseKept === 10 && overflowFranchise.length > 0) {
        head.push(...overflowFranchise.splice(0))
      }
    }
  }
  if (overflowFranchise.length > 0) head.push(...overflowFranchise)
  return head
}
