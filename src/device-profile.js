// Cast device capability profiles used by the Chromecast sender and stream selector.
// Defaulting conservatively to the 2nd-gen envelope guarantees legacy Cast OS dongles
// never receive codecs or containers they cannot decode.

const CHROMECAST_2ND_GEN = Object.freeze({
  id: 'chromecast-2nd-gen',
  name: 'Chromecast (2nd gen)',
  containers: Object.freeze(['mp4']),
  video: Object.freeze(['h264']),
  audio: Object.freeze(['aac']),
  maxHeight: 1080,
  hls: false
})

const CHROMECAST_ULTRA_4K = Object.freeze({
  id: 'chromecast-ultra-4k',
  name: 'Chromecast Ultra / 4K',
  containers: Object.freeze(['mp4', 'ts']),
  video: Object.freeze(['h264', 'vp9', 'av1']),
  audio: Object.freeze(['aac', 'opus']),
  maxHeight: 2160,
  hls: true
})

export const PROFILES = Object.freeze({
  'chromecast-2nd-gen': CHROMECAST_2ND_GEN,
  'chromecast-ultra-4k': CHROMECAST_ULTRA_4K,
  chromecast2ndGen: CHROMECAST_2ND_GEN,
  chromecastUltra4k: CHROMECAST_ULTRA_4K
})

const LEGACY_GEN_RE = /\b(1st|2nd|3rd|gen\s*[123]|first|second|third|audio)\b|eureka\s+dongle/i
const ULTRA_4K_RE = /\bultra\b|\b4k\b|google\s*tv|ccwgtv|sabrina|boreal|nvidia\s*shield|\bshield\b|android\s*tv|streamer/i

export function parseChromeMajor (userAgent) {
  const m = /\bChrom(?:e|ium)\/(\d+)\b/i.exec(String(userAgent || ''))
  if (!m) return null
  const major = Number(m[1])
  return Number.isFinite(major) ? major : null
}

export function getProfileById (id) {
  if (!id) return null
  const key = String(id).trim().toLowerCase()
  if (key === CHROMECAST_2ND_GEN.id || key === '2nd-gen' || key === 'chromecast2ndgen') {
    return CHROMECAST_2ND_GEN
  }
  if (key === CHROMECAST_ULTRA_4K.id || key === 'ultra' || key === '4k' || key === 'chromecastultra4k') {
    return CHROMECAST_ULTRA_4K
  }
  return null
}

export function profileForDevice ({ model = '', userAgent = '', friendlyName = '', profileId = '' } = {}) {
  const explicit = getProfileById(profileId)
  if (explicit) return explicit

  const modelStr = String(model || '').trim()
  const nameStr = String(friendlyName || '').trim()
  const uaStr = String(userAgent || '').trim()
  const combined = `${modelStr} ${nameStr}`.trim()

  if (LEGACY_GEN_RE.test(modelStr)) return CHROMECAST_2ND_GEN

  const chromeMajor = parseChromeMajor(uaStr)
  if (chromeMajor !== null && chromeMajor <= 92) {
    if (ULTRA_4K_RE.test(modelStr)) return CHROMECAST_ULTRA_4K
    return CHROMECAST_2ND_GEN
  }

  if (ULTRA_4K_RE.test(combined)) return CHROMECAST_ULTRA_4K

  // Default conservative Cast profile for unknown/generic "Chromecast" models.
  return CHROMECAST_2ND_GEN
}

export function profileSupports (profile, candidate = {}) {
  const p = profile || CHROMECAST_2ND_GEN
  const { container, video, audio, height = 0, hls = false, audioOnly = false } = candidate
  if (hls && !p.hls) return false
  if (!container || !p.containers.includes(container)) return false
  if (!audioOnly) {
    if (!video || !p.video.includes(video)) return false
    if (Number(height) > 0 && Number(height) > p.maxHeight) return false
  }
  if (audio && audio !== 'none' && !p.audio.includes(audio)) return false
  if (!audio || audio === 'none') {
    if (audioOnly) return false
  }
  return true
}
