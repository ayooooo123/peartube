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
  const se = /\bS(\d{1,2})E(\d{1,3})\b/i.exec(raw) || /\b(\d{1,2})x(\d{1,3})\b/i.exec(raw)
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
  const yearMatch = /\b(19\d\d|20\d\d)\b/.exec(text)
  const year = yearMatch ? Number(yearMatch[1]) : null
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

export function rankCandidates(candidates, ranking = {}) {
  const scored = candidates.map((c) => {
    const s = scoreCandidate(c, ranking)
    return {
      ...c,
      parsed: s.parsed,
      badges: s.parsed.badges,
      score: s.score,
      rejected: s.rejected,
      rejectedReason: s.rejectedReason,
      scoreBreakdown: s.breakdown
    }
  })
  scored.sort((a, b) => {
    if (a.rejected !== b.rejected) return a.rejected ? 1 : -1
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
