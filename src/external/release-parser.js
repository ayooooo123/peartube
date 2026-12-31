// Release title parser, magnet/infohash normalizer, and deterministic candidate ranker.
// Pure JS (no I/O, no Node-only globals): safe in Node, Bare, and QuickJS worklets.

const HEX40 = /^[0-9a-f]{40}$/i
const BASE32_32 = /^[a-z2-7]{32}$/i
const BASE32_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export const DEFAULT_RANKING = {
  maxResolution: '2160p',
  preferCached: true,
  preferHdr: true,
  preferRemux: false,
  maxSizeGb: 0,
  minSizeMb: 0,
  excludeCam: true,
  exclude3d: true,
  preferredTerms: [],
  excludedTerms: []
}

const RES_RANK = { '2160p': 4, '1080p': 3, '720p': 2, '480p': 1 }
const SOURCE_RANK = {
  Remux: 6,
  BluRay: 5,
  'WEB-DL': 4,
  WEBRip: 3,
  HDTV: 2,
  DVDRip: 1,
  CAM: -4
}
const HDR_RANK = { DV: 4, 'HDR10+': 3, HDR10: 2, HLG: 1 }
const AUDIO_RANK = { Atmos: 6, TrueHD: 5, 'DTS-HD': 4, DTS: 3, EAC3: 3, FLAC: 3, AC3: 2, AAC: 1 }

export function base32ToHex(raw) {
  const s = String(raw || '')
    .toUpperCase()
    .replace(/=+$/, '')
  if (!BASE32_32.test(s)) return ''
  let bits = 0
  let value = 0
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const idx = BASE32_ALPHA.indexOf(s[i])
    if (idx < 0) return ''
    value = (value << 5) | idx
    bits += 5
    while (bits >= 8) {
      bits -= 8
      out += ((value >> bits) & 0xff).toString(16).padStart(2, '0')
    }
  }
  return out.length === 40 ? out : ''
}

export function extractInfoHash(input) {
  const s = String(input || '').trim()
  if (!s) return ''
  if (HEX40.test(s)) return s.toLowerCase()
  if (BASE32_32.test(s)) return base32ToHex(s)
  const m = /(?:^|[?&#:\s])btih:([0-9a-f]{40}|[a-z2-7]{32})(?=$|[&#\s])/i.exec(s)
  if (!m) return ''
  const raw = m[1]
  return raw.length === 40 ? raw.toLowerCase() : base32ToHex(raw)
}

export function buildMagnet(infoHash, title = '', trackers = []) {
  const hash = extractInfoHash(infoHash)
  if (!hash) return ''
  let uri = `magnet:?xt=urn:btih:${hash}`
  const cleanTitle = String(title || '').trim()
  if (cleanTitle) uri += `&dn=${encodeURIComponent(cleanTitle)}`
  const seen = new Set()
  for (const tr of trackers || []) {
    const cleaned = String(tr || '')
      .replace(/^tracker:/i, '')
      .trim()
    if (!cleaned || seen.has(cleaned)) continue
    seen.add(cleaned)
    uri += `&tr=${encodeURIComponent(cleaned)}`
  }
  return uri
}

export function parseSizeBytes(text) {
  const m = /(\d+(?:\.\d+)?)\s*(TB|TiB|GB|GiB|MB|MiB|KB|KiB)\b/i.exec(String(text || ''))
  if (!m) return 0
  const val = Number(m[1])
  if (!Number.isFinite(val) || val <= 0) return 0
  const unit = m[2].toLowerCase()
  if (unit.startsWith('t')) return Math.round(val * 1024 * 1024 * 1024 * 1024)
  if (unit.startsWith('g')) return Math.round(val * 1024 * 1024 * 1024)
  if (unit.startsWith('m')) return Math.round(val * 1024 * 1024)
  return Math.round(val * 1024)
}

function detectResolution(raw) {
  if (/\b(?:2160p|4k|uhd)\b/i.test(raw)) return '2160p'
  if (/\b(?:1080p|1080i|fhd)\b/i.test(raw)) return '1080p'
  if (/\b720p\b/i.test(raw)) return '720p'
  if (/\b(?:480p|576p|sd)\b/i.test(raw)) return '480p'
  return ''
}

function detectCodec(raw) {
  if (/\bav1\b/i.test(raw)) return 'AV1'
  if (/\b(?:hevc|x265|h\.?265)\b/i.test(raw)) return 'HEVC'
  if (/\b(?:avc|x264|h\.?264)\b/i.test(raw)) return 'H264'
  if (/\b(?:vc-?1)\b/i.test(raw)) return 'VC1'
  if (/\b(?:xvid|divx|mpeg4)\b/i.test(raw)) return 'MPEG4'
  return ''
}

function detectHdr(raw) {
  if (/\b(?:dolby\.?vision|dovi|dv)\b/i.test(raw)) return 'DV'
  if (/\bhdr10\+/i.test(raw)) return 'HDR10+'
  if (/\bhdr(?:10)?\b/i.test(raw)) return 'HDR10'
  if (/\bhlg\b/i.test(raw)) return 'HLG'
  return ''
}

function detectSource(raw) {
  if (/\b(?:cam|hdcam|ts|telesync|hdts|tc|telecine|scr|screener|r5)\b/i.test(raw)) return 'CAM'
  if (/\bremux\b/i.test(raw)) return 'Remux'
  if (/\b(?:blu-?ray|bdrip|brrip|bdremux)\b/i.test(raw)) return 'BluRay'
  if (/\b(?:web-?dl|webdl)\b/i.test(raw)) return 'WEB-DL'
  if (/\b(?:web-?rip|webrip|\bweb\b)\b/i.test(raw)) return 'WEBRip'
  if (/\bhdtv\b/i.test(raw)) return 'HDTV'
  if (/\bdvd(?:rip)?\b/i.test(raw)) return 'DVDRip'
  return ''
}

function detectAudio(raw) {
  if (/\batmos\b/i.test(raw)) return 'Atmos'
  if (/\btruehd\b/i.test(raw)) return 'TrueHD'
  if (/\bdts-?hd(?:\.?ma)?\b/i.test(raw)) return 'DTS-HD'
  if (/\bdts(?:-?x)?\b/i.test(raw)) return 'DTS'
  if (/\b(?:ddp|dd\+|e-?ac-?3|eac3)\b/i.test(raw)) return 'EAC3'
  if (/\bflac\b/i.test(raw)) return 'FLAC'
  if (/\b(?:dd5\.1|ac-?3)\b/i.test(raw)) return 'AC3'
  if (/\baac\b/i.test(raw)) return 'AAC'
  return ''
}

function detectChannels(raw) {
  if (/\b7\.1\b/.test(raw)) return '7.1'
  if (/\b5\.1\b/.test(raw)) return '5.1'
  if (/\b2\.0\b/.test(raw)) return '2.0'
  return ''
}

function detectSeasonEpisode(raw) {
  // `S01E01`, `S01 E01`, multi-episode `S01E01E02` / `S01E01-E02` (first episode), `1x01`.
  const se =
    /\bS(\d{1,2})[ ._-]?E(\d{1,3})(?![0-9])/i.exec(raw) || /\b(\d{1,2})x(\d{1,3})\b/i.exec(raw)
  if (se) return { season: Number(se[1]), episode: Number(se[2]) }
  const sOnly = /\b(?:Season\s*|S)(\d{1,2})\b/i.exec(raw)
  return { season: sOnly ? Number(sOnly[1]) : null, episode: null }
}

function detectReleaseGroup(raw) {
  const clean = String(raw || '')
    .replace(/\.(?:mkv|mp4|avi|mov|m4v|webm|ts)$/i, '')
    .trim()
  const m = /-([A-Za-z0-9]{2,20})(?:\[[^\]]*\])?$/.exec(clean)
  return m ? m[1] : ''
}

export function parseRelease(title, extra = '') {
  const text = `${title || ''} ${extra || ''}`.trim()
  const resolution = detectResolution(text)
  const codec = detectCodec(text)
  const hdr = detectHdr(text)
  const source = detectSource(text)
  const audio = detectAudio(text)
  const channels = detectChannels(text)
  const { season, episode } = detectSeasonEpisode(text)
  const year = splitReleaseTitle(title || extra).year
  const isSample = /\bsample\b/i.test(text)
  const is3d = /\b(?:3d|hsbs|sbs|hou)\b/i.test(text)
  const isCam = source === 'CAM'
  const group = detectReleaseGroup(title)
  const badges = [resolution, hdr, source, codec, audio, channels].filter(Boolean)
  return {
    resolution,
    codec,
    hdr,
    source,
    audio,
    channels,
    season,
    episode,
    year,
    group,
    isSample,
    is3d,
    isCam,
    badges
  }
}

// ---- Query relevance -------------------------------------------------------------------------
// A release name is `<title> [year] <SxxEyy | Season N | quality tags…> -GROUP`. Relevance compares
// the title part, as words, with the words the user searched for, so an exact title ranks above
// releases that only contain a searched word (`weeds` vs `Tumbleweeds`, `Weed Wars`) whatever
// their seeders or quality.

const RELEASE_TAGS = new Set(
  (
    '2160p 1440p 1080p 1080i 720p 576p 480p 360p 4k uhd fhd sdr hdr hdr10 hdr10plus dovi hlg ' +
    'bluray bdrip brrip bdremux remux webdl webrip hdtv pdtv sdtv dvdrip dvdscr hdrip tvrip ' +
    'x264 x265 h264 h265 hevc av1 xvid divx 10bit 8bit aac ac3 eac3 ddp ddp5 dts truehd atmos ' +
    'flac proper repack rerip complete multi internal extended unrated remastered amzn dsnp hmax ' +
    'atvp hdcam hdts telesync mkv mp4 avi'
  ).split(' ')
)
const ACCENT_MARKS = /[\u0300-\u036f]/g
const LEADING_GROUPS = /^\s*(?:[[(【][^\])】]*[\])】]\s*)+/
const SE_TOKEN = /^(?:s\d{1,2}(?:e\d{1,3})*|\d{1,2}x\d{1,3}|e\d{1,3})$/
const YEAR_TOKEN = /^(?:19|20)\d\d$/

export function releaseWords(text) {
  return String(text || '')
    .replace(LEADING_GROUPS, ' ')
    .normalize('NFKD')
    .replace(ACCENT_MARKS, '')
    .toLowerCase()
    .replace(/['’`]/g, '')
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

// `{ title: words before year/episode/quality tags, year }`; a year in first place is the title
// (`2012`, `1917`), and of several years before the tags the last is the release year
// (`Blade.Runner.2049.2017` → title `blade runner 2049`, year 2017).
export function splitReleaseTitle(text) {
  const words = releaseWords(text)
  let cut = words.length
  for (let i = 1; i < words.length; i++) {
    const w = words[i]
    if (
      SE_TOKEN.test(w) ||
      RELEASE_TAGS.has(w) ||
      (w === 'season' && /^\d/.test(words[i + 1] || ''))
    ) {
      cut = i
      break
    }
  }
  let yearAt = -1
  for (let i = 1; i < cut; i++) if (YEAR_TOKEN.test(words[i])) yearAt = i
  if (yearAt > 0) return { title: words.slice(0, yearAt), year: Number(words[yearAt]) }
  return { title: words.slice(0, cut), year: null }
}

function intOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isInteger(n) && n >= 0 ? n : null
}

// What a search asks for. `query` is free text; with `byId` (an IMDb lookup, every result is the
// title already) only the episode is compared.
export function buildMatchSpec({
  query = '',
  year = null,
  season = null,
  episode = null,
  byId = false
} = {}) {
  const se = detectSeasonEpisode(String(query || ''))
  const split = byId ? { title: [], year: null } : splitReleaseTitle(query)
  let s = intOrNull(season)
  let e = intOrNull(episode)
  if (s === null && e === null && !byId) {
    s = se.season
    e = se.episode
  }
  return {
    title: split.title,
    year: byId ? null : intOrNull(year) || split.year,
    // The query's year may be part of the title (`Blade Runner 2049`).
    titleWithYear: split.year ? [...split.title, String(split.year)] : null,
    season: s,
    episode: s === null ? null : e
  }
}

function titleTier(rel, spec) {
  let tier
  let yearAsked = spec.year
  if (!spec.title.length || sameWords(rel.title, spec.title)) tier = 3
  else if (spec.titleWithYear && sameWords(rel.title, spec.titleWithYear)) {
    tier = 3
    yearAsked = null
  } else {
    const words = new Set(rel.title)
    let hits = 0
    for (const w of spec.title) if (words.has(w)) hits++
    if (hits === spec.title.length) tier = 2
    else tier = hits > 0 ? 1 : 0
  }
  if (yearAsked && rel.year && rel.year !== yearAsked) tier = Math.max(0, tier - 1)
  return tier
}

function sameWords(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

// Relevance of a release to a search, 0..15: title tier (exact 3, every word 2, some word 1,
// none 0; one tier lower when its year contradicts the search) × 4 + episode fit (same episode 3,
// pack of that season 2, unknown 1, other season or episode 0; 1 when no episode was asked).
export function matchRelevance(candidate, spec) {
  if (!spec) return 0
  const name =
    String(candidate.releaseName || candidate.title || '').split('\n')[0] ||
    candidate.filename ||
    ''
  let tier = 3
  if (spec.title.length) {
    // `Дурман / Косяки / Weeds / Сезон: 1 …` names one title in several languages: best alias wins.
    tier = 0
    for (const alias of name.split(/\s+\/\s+/))
      tier = Math.max(tier, titleTier(splitReleaseTitle(alias), spec))
  } else if (spec.year) {
    tier = titleTier(splitReleaseTitle(name), spec)
  }
  let fit = 1
  if (spec.season !== null) {
    const { season, episode } = detectSeasonEpisode(`${name} ${candidate.filename || ''}`)
    if (season === null) fit = 1
    else if (season !== spec.season) fit = 0
    else if (spec.episode === null) fit = episode === null ? 3 : 2
    else if (episode === spec.episode) fit = 3
    else fit = episode === null ? 2 : 0
  }
  return tier * 4 + fit
}

function containsAnyTerm(haystack, terms) {
  if (!Array.isArray(terms) || !terms.length) return false
  const low = haystack.toLowerCase()
  return terms.some((t) => {
    const needle = String(t || '')
      .trim()
      .toLowerCase()
    return Boolean(needle) && low.includes(needle)
  })
}

export function scoreCandidate(candidate, rankingInput = {}) {
  const cfg = { ...DEFAULT_RANKING, ...rankingInput }
  const parsed = candidate.parsed || parseRelease(candidate.title, candidate.filename || '')
  const haystack = `${candidate.title || ''} ${candidate.filename || ''}`
  const breakdown = []
  let score = 0
  let rejectedReason = ''

  if (parsed.isSample) rejectedReason = 'Sample file'
  else if (cfg.excludeCam && parsed.isCam) rejectedReason = 'CAM/TS excluded'
  else if (cfg.exclude3d && parsed.is3d) rejectedReason = '3D release excluded'
  else if (containsAnyTerm(haystack, cfg.excludedTerms)) rejectedReason = 'Matches excluded term'

  const maxResRank = RES_RANK[cfg.maxResolution] || 4
  const resRank = RES_RANK[parsed.resolution] || 0
  if (!rejectedReason && resRank > maxResRank)
    rejectedReason = `Above max resolution (${cfg.maxResolution})`

  const sizeBytes = Number(candidate.sizeBytes) || 0
  if (!rejectedReason && cfg.maxSizeGb > 0 && sizeBytes > cfg.maxSizeGb * 1024 * 1024 * 1024) {
    rejectedReason = `Larger than ${cfg.maxSizeGb} GB`
  }
  if (
    !rejectedReason &&
    cfg.minSizeMb > 0 &&
    sizeBytes > 0 &&
    sizeBytes < cfg.minSizeMb * 1024 * 1024
  ) {
    rejectedReason = `Smaller than ${cfg.minSizeMb} MB`
  }

  if (candidate.cached) {
    const pts = cfg.preferCached ? 500 : 120
    score += pts
    breakdown.push({ label: 'Instant cache', points: pts })
  } else if (candidate.kind === 'direct') {
    score += 420
    breakdown.push({ label: 'Direct stream', points: 420 })
  } else if (candidate.kind === 'nzb') {
    score += 360
    breakdown.push({ label: 'Usenet NZB', points: 360 })
  }

  if (resRank > 0) {
    const pts = resRank * 80
    score += pts
    breakdown.push({ label: parsed.resolution, points: pts })
  }

  const srcRank = SOURCE_RANK[parsed.source] || 0
  if (srcRank !== 0) {
    let pts = srcRank * 20
    if (parsed.source === 'Remux' && !cfg.preferRemux) pts = 70
    score += pts
    breakdown.push({ label: parsed.source, points: pts })
  }

  if (parsed.hdr && cfg.preferHdr) {
    const pts = (HDR_RANK[parsed.hdr] || 1) * 18
    score += pts
    breakdown.push({ label: parsed.hdr, points: pts })
  }

  if (parsed.audio) {
    const pts = (AUDIO_RANK[parsed.audio] || 1) * 10
    score += pts
    breakdown.push({ label: parsed.audio, points: pts })
  }

  if (containsAnyTerm(haystack, cfg.preferredTerms)) {
    score += 90
    breakdown.push({ label: 'Preferred term', points: 90 })
  }

  const seeders = Number(candidate.seeders) || 0
  if (seeders > 0) {
    const pts = Math.min(60, Math.round(Math.log2(seeders + 1) * 10))
    score += pts
    breakdown.push({ label: `${seeders} seeders`, points: pts })
  }

  if (rejectedReason) score -= 2000

  return { score, rejected: Boolean(rejectedReason), rejectedReason, breakdown, parsed }
}

// Order: playable before rejected, then relevance to `match` (see matchRelevance), then quality
// score, seeders, title.
export function rankCandidates(candidates, ranking = {}, match = null) {
  const scored = candidates.map((c) => {
    const s = scoreCandidate(c, ranking)
    return {
      ...c,
      parsed: s.parsed,
      badges: s.parsed.badges,
      score: s.score,
      relevance: matchRelevance(c, match),
      rejected: s.rejected,
      rejectedReason: s.rejectedReason,
      scoreBreakdown: s.breakdown
    }
  })
  scored.sort((a, b) => {
    if (a.rejected !== b.rejected) return a.rejected ? 1 : -1
    if (b.relevance !== a.relevance) return b.relevance - a.relevance
    if (b.score !== a.score) return b.score - a.score
    const sDiff = (Number(b.seeders) || 0) - (Number(a.seeders) || 0)
    if (sDiff !== 0) return sDiff
    const aTitle = String(a.title || '')
    const bTitle = String(b.title || '')
    const al = aTitle.toLowerCase()
    const bl = bTitle.toLowerCase()
    if (al !== bl) return al < bl ? -1 : 1
    if (aTitle < bTitle) return -1
    if (aTitle > bTitle) return 1
    return 0
  })
  return scored
}
