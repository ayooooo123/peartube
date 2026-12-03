const VIDEO_EXT = /\.(?:mkv|mp4|m4v|mov|avi|webm|ts|m2ts|wmv|flv|mpg|mpeg)$/i
const SAMPLE_RE = /\b(?:samples?|trailers?|extras?|featurettes?)\b/i

function fileBasename(name) {
  return String(name || '')
    .split(/[/\\]/)
    .pop()
    .trim()
}

function matchesEpisode(name, season, episode) {
  const s = String(season).padStart(2, '0')
  const e = String(episode).padStart(2, '0')
  const epRe = new RegExp(`(?:s0?${season}e0?${episode}|s${s}e${e}|${season}x0?${episode})\\b`, 'i')
  return epRe.test(name)
}

export function pickBestVideoFile(files, opts = {}) {
  const list = (files || []).map((f, index) => ({
    id: f.id ?? index + 1,
    index,
    name: String(f.name || f.path || f.short_name || ''),
    size: Number(f.size || f.bytes || 0),
    link: f.link || f.downloadUrl || ''
  }))
  if (!list.length) return null

  const nonSampleVideos = list.filter((f) => VIDEO_EXT.test(f.name) && !SAMPLE_RE.test(f.name))
  const allVideos = list.filter((f) => VIDEO_EXT.test(f.name))
  let pool = list
  if (nonSampleVideos.length) pool = nonSampleVideos
  else if (allVideos.length) pool = allVideos
  const maxPoolSize = pool.reduce((m, f) => Math.max(m, f.size), 0)

  const targetName = fileBasename(opts.filename)
  if (targetName && VIDEO_EXT.test(targetName)) {
    const targetLower = targetName.toLowerCase()
    const matched = allVideos
      .filter((f) => fileBasename(f.name).toLowerCase() === targetLower)
      .filter(
        (f) =>
          !SAMPLE_RE.test(f.name) ||
          !nonSampleVideos.length ||
          (maxPoolSize > 0 && f.size * 5 >= maxPoolSize)
      )
    if (matched.length) return matched.sort((a, b) => b.size - a.size)[0]
  }

  const hasEp = Number.isInteger(opts.season) && Number.isInteger(opts.episode)
  if (
    Number.isInteger(opts.fileIdx) &&
    list[opts.fileIdx] &&
    VIDEO_EXT.test(list[opts.fileIdx].name)
  ) {
    const f = list[opts.fileIdx]
    const sampleOk = !SAMPLE_RE.test(f.name) || !nonSampleVideos.length
    const episodeOk =
      !hasEp ||
      matchesEpisode(f.name, opts.season, opts.episode) ||
      !pool.some((c) => matchesEpisode(c.name, opts.season, opts.episode))
    const expected = Number(opts.expectedSize || 0)
    const fitsLargest = !maxPoolSize || f.size * 5 >= maxPoolSize
    const fitsExpected =
      !(expected > 0) || f.size * 5 >= expected || !pool.some((c) => c.size * 2 >= expected)
    const movieSizeOk = hasEp || !(f.size > 0) || (fitsLargest && fitsExpected)
    if (sampleOk && episodeOk && movieSizeOk) return f
  }

  if (hasEp) {
    const matched = pool.filter((f) => matchesEpisode(f.name, opts.season, opts.episode))
    if (matched.length) return matched.sort((a, b) => b.size - a.size)[0]
  }
  return [...pool].sort((a, b) => b.size - a.size)[0]
}
