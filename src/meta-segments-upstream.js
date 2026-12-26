const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)

const sameLowerStr = (a, b) =>
  typeof a === 'string' &&
  typeof b === 'string' &&
  a.trim().toLowerCase() === b.trim().toLowerCase()
const sameStrict = (a, b) => a === b

function readAliased(data, snake, camel, same) {
  const hasS = hasOwn(data, snake)
  const hasC = hasOwn(data, camel)
  if (!hasS && !hasC) return { ok: true, present: false, value: undefined }
  if (hasS && hasC && !same(data[snake], data[camel])) {
    return { ok: false, present: true, value: undefined }
  }
  return { ok: true, present: true, value: hasS ? data[snake] : data[camel] }
}

export function validateUpstreamSegmentsPayload(
  data,
  req,
  { normalizeSegmentSpan, parseStrictSpan, parseStrictBool, hasSegmentsData }
) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const sameSpanRaw = (a, b) => {
    if (a === null && b === null) return true
    const sa = normalizeSegmentSpan(a)
    const sb = normalizeSegmentSpan(b)
    return Boolean(sa && sb && sa.startMs === sb.startMs && sa.endMs === sb.endMs)
  }
  const imdb = readAliased(data, 'imdb_id', 'imdbId', sameLowerStr)
  const mediaType = readAliased(data, 'media_type', 'mediaType', sameLowerStr)
  const isMovie = readAliased(data, 'is_movie', 'isMovie', sameStrict)
  const postRaw = readAliased(data, 'post_credits', 'postCredits', sameSpanRaw)
  const noIntroRaw = readAliased(data, 'no_intro', 'noIntro', sameStrict)
  const noRecapRaw = readAliased(data, 'no_recap', 'noRecap', sameStrict)
  const noOutroRaw = readAliased(data, 'no_outro', 'noOutro', sameStrict)
  if (
    !imdb.ok ||
    !mediaType.ok ||
    !isMovie.ok ||
    !postRaw.ok ||
    !noIntroRaw.ok ||
    !noRecapRaw.ok ||
    !noOutroRaw.ok
  ) {
    return null
  }
  if (
    imdb.present &&
    (typeof imdb.value !== 'string' || imdb.value.trim().toLowerCase() !== req.imdbId)
  ) {
    return null
  }
  if (mediaType.present) {
    if (typeof mediaType.value !== 'string') return null
    const cleanType = mediaType.value.trim().toLowerCase()
    const validType = req.isMovie
      ? cleanType === 'movie'
      : cleanType === 'tv' || cleanType === 'series' || cleanType === 'episode'
    if (!validType) return null
  }
  if (
    isMovie.present &&
    (typeof isMovie.value !== 'boolean' || isMovie.value !== Boolean(req.isMovie))
  ) {
    return null
  }
  const hasSeason = hasOwn(data, 'season')
  const hasEpisode = hasOwn(data, 'episode')
  if (req.isMovie) {
    if ((hasSeason && data.season !== 0) || (hasEpisode && data.episode !== 0)) return null
  } else {
    if (hasSeason && (!Number.isSafeInteger(data.season) || data.season !== req.season)) return null
    if (hasEpisode && (!Number.isSafeInteger(data.episode) || data.episode !== req.episode)) {
      return null
    }
  }
  const intro = parseStrictSpan(data.intro)
  const recap = parseStrictSpan(data.recap)
  const outro = parseStrictSpan(data.outro)
  const postCredits = parseStrictSpan(postRaw.value)
  const noIntro = parseStrictBool(noIntroRaw.value)
  const noRecap = parseStrictBool(noRecapRaw.value)
  const noOutro = parseStrictBool(noOutroRaw.value)
  if (
    !intro.ok ||
    !recap.ok ||
    !outro.ok ||
    !postCredits.ok ||
    !noIntro.ok ||
    !noRecap.ok ||
    !noOutro.ok
  ) {
    return null
  }
  const fields = {
    intro: intro.value,
    recap: recap.value,
    outro: outro.value,
    postCredits: postCredits.value,
    noIntro: noIntro.value,
    noRecap: noRecap.value,
    noOutro: noOutro.value
  }
  if (!hasSegmentsData(fields)) {
    // 6-hour negative cache requires the complete documented IntroDB all-null schema.
    const fullAllNull =
      imdb.present &&
      mediaType.present &&
      isMovie.present &&
      hasSeason &&
      hasEpisode &&
      hasOwn(data, 'intro') &&
      data.intro === null &&
      hasOwn(data, 'recap') &&
      data.recap === null &&
      hasOwn(data, 'outro') &&
      data.outro === null &&
      postRaw.present &&
      postRaw.value === null &&
      noIntroRaw.present &&
      noRecapRaw.present &&
      noOutroRaw.present
    if (!fullAllNull) return null
  }
  return {
    imdbId: req.imdbId,
    season: req.isMovie ? null : req.season,
    episode: req.isMovie ? null : req.episode,
    isMovie: Boolean(req.isMovie),
    source: 'introdb',
    ...fields
  }
}
