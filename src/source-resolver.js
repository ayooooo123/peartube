// Device-aware stream selector for Chromecast playback.
// Selects the best directly playable rendition for a device profile without transcoding,
// or fails closed with `{ error: 'not playable on this device', formats: [...] }`.
import { PROFILES } from './device-profile.js'

const HLS_URL_RE = /\.m3u8(\?|$|&|#)/i
const TIMELINE_RE = /^timeline-/i

export function normalizeContainer(raw, url = '', hls = false) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
  if (s === 'mp4' || s === 'm4v' || s === 'm4a' || s === 'video/mp4' || s === 'audio/mp4')
    return 'mp4'
  if (s === 'webm' || s === 'video/webm' || s === 'audio/webm') return 'webm'
  if (
    s === 'ts' ||
    s === 'm2ts' ||
    s === 'mp2t' ||
    s === 'mpegts' ||
    s === 'video/mp2t' ||
    s === 'hls' ||
    s === 'm3u8'
  )
    return 'ts'
  if (s === 'mkv' || s === 'matroska' || s === 'video/x-matroska') return 'mkv'
  if (s === 'mov' || s === 'video/quicktime') return 'mov'
  if (s === 'avi' || s === 'video/x-msvideo') return 'avi'
  if (s === 'ogg' || s === 'ogv' || s === 'audio/ogg' || s === 'video/ogg') return 'ogg'
  if (s.includes('mpegurl')) return 'ts'

  let pathname = ''
  try {
    pathname = new URL(url, 'http://localhost').pathname.toLowerCase()
  } catch (err) {
    void err
    pathname = String(url || '')
      .split('?')[0]
      .toLowerCase()
  }
  if (pathname.endsWith('.mp4') || pathname.endsWith('.m4v') || pathname.endsWith('.m4a'))
    return 'mp4'
  if (pathname.endsWith('.webm')) return 'webm'
  if (pathname.endsWith('.mkv')) return 'mkv'
  if (pathname.endsWith('.ts') || pathname.endsWith('.m2ts')) return 'ts'
  if (pathname.endsWith('.mov')) return 'mov'
  if (pathname.endsWith('.avi')) return 'avi'
  if (hls || HLS_URL_RE.test(url)) return 'ts'
  return 'unknown'
}

export function normalizeVideoCodec(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
  if (!s || s === 'none') return 'none'
  if (/avc1|avc\b|h\.?264|x264/.test(s)) return 'h264'
  if (/vp0?9/.test(s)) return 'vp9'
  if (/vp0?8/.test(s)) return 'vp8'
  if (/av0?1/.test(s)) return 'av1'
  if (/hvc1|hev1|hevc|h\.?265|x265/.test(s)) return 'hevc'
  return 'unknown'
}

export function normalizeAudioCodec(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
  if (!s || s === 'none') return 'none'
  if (/mp4a\.6b|mp3|mpeg/.test(s)) return 'mp3'
  if (/mp4a|aac/.test(s)) return 'aac'
  if (/opus/.test(s)) return 'opus'
  if (/vorbis/.test(s)) return 'vorbis'
  if (/ec-?3|eac3|ddp/.test(s)) return 'eac3'
  if (/ac-?3|ac3/.test(s)) return 'ac3'
  if (/flac/.test(s)) return 'flac'
  if (/dts|truehd/.test(s)) return 'dts'
  return 'unknown'
}

export function parseMimeType(mimeType) {
  const raw = String(mimeType || '').trim()
  if (!raw) return { container: 'unknown', video: '', audio: '', isAudioMime: false, hls: false }
  const [basePart] = raw.split(';')
  const base = basePart.trim().toLowerCase()
  const isAudioMime = base.startsWith('audio/')
  const hls = base.includes('mpegurl')
  const container = normalizeContainer(base, '', hls)
  let video = ''
  let audio = ''
  const codecsMatch = /codecs="([^"]+)"/i.exec(raw) || /codecs=([^\s;]+)/i.exec(raw)
  if (codecsMatch) {
    for (const part of codecsMatch[1].split(',')) {
      const tok = part.trim()
      if (!tok) continue
      const v = normalizeVideoCodec(tok)
      if (v !== 'none' && v !== 'unknown' && !video) {
        video = v
        continue
      }
      const a = normalizeAudioCodec(tok)
      if (a !== 'none' && a !== 'unknown' && !audio) audio = a
    }
  }
  return { container, video, audio, isAudioMime, hls }
}

export function inferFromShorthandCodec(codecStr, url) {
  const s = String(codecStr || '')
    .trim()
    .toLowerCase()
  if (!s) return null
  if (s === 'h264+aac') return { container: 'mp4', video: 'h264', audio: 'aac', hls: false }
  if (s === 'vp9+opus') return { container: 'webm', video: 'vp9', audio: 'opus', hls: false }
  if (s === 'av1+opus') return { container: 'webm', video: 'av1', audio: 'opus', hls: false }
  if (s === 'mpegts' || s === 'hls-ts' || s === 'hls')
    return { container: 'ts', video: 'h264', audio: 'aac', hls: true }
  if (s === 'mp4') return { container: 'mp4', video: 'h264', audio: 'aac', hls: false }
  if (s === 'webm') return { container: 'webm', video: 'vp9', audio: 'opus', hls: false }
  if (s === 'aac' || s === 'm4a')
    return { container: 'mp4', video: 'none', audio: 'aac', hls: false }
  if (s === 'opus') return { container: 'webm', video: 'none', audio: 'opus', hls: false }
  if (s.includes('+')) {
    const [vPart, aPart] = s.split('+')
    const video = normalizeVideoCodec(vPart)
    const audio = normalizeAudioCodec(aPart)
    const container = normalizeContainer('', url, false)
    return { container: container === 'unknown' ? 'mp4' : container, video, audio, hls: false }
  }
  return null
}

function isHlsFormat(f, url, mimeInfo) {
  if (f?.hls === true) return true
  const proto = String(f?.proto || f?.protocol || '').toLowerCase()
  if (proto === 'hls' || proto === 'm3u8' || proto === 'm3u8_native') return true
  if (f?.kind === 'hls-ts' || String(f?.codec || '').toLowerCase() === 'mpegts') return true
  if (mimeInfo?.hls) return true
  return HLS_URL_RE.test(url)
}

function inferCodecsFromFilename(url) {
  let name = ''
  try {
    name = decodeURIComponent(new URL(url, 'http://localhost').pathname.split('/').pop() || '')
  } catch (err) {
    void err
    name = String(url || '')
  }
  let video = ''
  if (/\b(hevc|h\.?265|x265)\b/i.test(name)) video = 'hevc'
  else if (/\b(av1|av01)\b/i.test(name)) video = 'av1'
  else if (/\bvp9\b/i.test(name)) video = 'vp9'
  else if (/\bvp8\b/i.test(name)) video = 'vp8'
  else if (/\b(h\.?264|x264|avc)\b/i.test(name)) video = 'h264'

  let audio = ''
  if (/\b(eac3|e-ac-3|ddp)\b/i.test(name)) audio = 'eac3'
  else if (/\b(ac3|ac-3)\b/i.test(name)) audio = 'ac3'
  else if (/\b(dts|truehd)\b/i.test(name)) audio = 'dts'
  else if (/\bopus\b/i.test(name)) audio = 'opus'
  else if (/\bflac\b/i.test(name)) audio = 'flac'
  else if (/\baac\b/i.test(name)) audio = 'aac'
  return { video, audio }
}

function contentTypeFor(container, audioOnly, hls) {
  if (hls) return 'application/x-mpegURL'
  if (container === 'mp4') return audioOnly ? 'audio/mp4' : 'video/mp4'
  if (container === 'webm') return audioOnly ? 'audio/webm' : 'video/webm'
  if (container === 'ts') return 'video/mp2t'
  if (container === 'mkv') return 'video/x-matroska'
  return 'application/octet-stream'
}

function normalizeSingleFormat(f, preferRelayUrl = false) {
  if (!f || typeof f !== 'object') return null
  if (TIMELINE_RE.test(String(f.id || ''))) return null
  const url = preferRelayUrl
    ? String(f.streamUrl || f.url || f.directUrl || '').trim()
    : String(f.url || f.directUrl || f.streamUrl || '').trim()
  if (!url) return null

  const mimeInfo = parseMimeType(f.mimeType || f.contentType)
  if (
    String(f.mimeType || f.contentType || '')
      .toLowerCase()
      .startsWith('image/')
  )
    return null
  const shorthand = inferFromShorthandCodec(f.codec, url)
  const hls = isHlsFormat(f, url, mimeInfo) || Boolean(shorthand?.hls)

  let container = normalizeContainer(f.container || f.ext || mimeInfo.container, url, hls)
  if (container === 'unknown' && shorthand?.container) container = shorthand.container

  let video = 'none'
  if (f.vcodec !== undefined && f.vcodec !== '') video = normalizeVideoCodec(f.vcodec)
  else if (f.video !== undefined && f.video !== '') video = normalizeVideoCodec(f.video)
  else if (mimeInfo.video) video = mimeInfo.video
  else if (shorthand?.video) video = shorthand.video
  else if (!mimeInfo.isAudioMime && Number(f.height) > 0) video = normalizeVideoCodec(f.codec)

  let audio = 'none'
  if (f.acodec !== undefined && f.acodec !== '') audio = normalizeAudioCodec(f.acodec)
  else if (f.audio !== undefined && f.audio !== '') audio = normalizeAudioCodec(f.audio)
  else if (f.audioCodec !== undefined && f.audioCodec !== '')
    audio = normalizeAudioCodec(f.audioCodec)
  else if (mimeInfo.audio) audio = mimeInfo.audio
  else if (shorthand?.audio) audio = shorthand.audio

  // If a raw format gave a video container without explicit codec strings (e.g. direct URL or simple metadata).
  if (
    !f.vcodec &&
    !f.acodec &&
    !f.video &&
    !f.audio &&
    !mimeInfo.video &&
    !mimeInfo.audio &&
    !shorthand
  ) {
    const hints = inferCodecsFromFilename(url)
    if (mimeInfo.isAudioMime || url.toLowerCase().endsWith('.m4a')) {
      video = 'none'
      audio = hints.audio || (container === 'webm' ? 'opus' : 'aac')
    } else if (container === 'mp4') {
      video = hints.video || 'h264'
      audio = hints.audio || 'aac'
    } else if (container === 'webm') {
      video = hints.video || 'vp9'
      audio = hints.audio || 'opus'
    } else if (container === 'ts') {
      video = hints.video || 'h264'
      audio = hints.audio || 'aac'
    }
  }

  if (video === 'none' && audio === 'none') return null

  const height = Number(f.height) || 0
  const fps = Number(f.fps) || 0
  const bitrate = Number(f.bitrate || f.tbr || f.averageBitrate) || 0
  const itag = Number(f.itag ?? f.id) || 0
  const explicitNoVideo =
    String(f.vcodec || '').toLowerCase() === 'none' ||
    String(f.video || '').toLowerCase() === 'none' ||
    shorthand?.video === 'none' ||
    Boolean(f.audioOnly)
  const urlPathOnly = url.split(/[?#]/)[0]
  const positiveAudioOnly =
    height === 0 &&
    (mimeInfo.isAudioMime || explicitNoVideo || /\.(m4a|mp3|aac|flac|ogg|opus)$/i.test(urlPathOnly))
  // Distinguish an unknown video codec from an absent video track so a video file with
  // an unspecified video codec (e.g. Movie.2160p.AAC.mp4) never bypasses video checks.
  if (video === 'none' && !positiveAudioOnly) {
    video = 'unknown'
  }
  const audioOnly = video === 'none' && audio !== 'none' && positiveAudioOnly
  const protocol = hls ? 'hls' : 'http'
  const contentType =
    String(f.contentType || '')
      .split(';')[0]
      .trim() || contentTypeFor(container, audioOnly, hls)

  let formatId = ''
  if (f.id != null) formatId = String(f.id)
  else if (f.itag != null) formatId = String(f.itag)

  return {
    id: formatId,
    itag,
    url,
    container,
    video,
    audio,
    height,
    fps,
    bitrate,
    hls,
    protocol,
    audioOnly,
    contentType,
    headers: f.headers || null
  }
}

function normalizeFromMediaProbe(source, preferRelayUrl) {
  const url = preferRelayUrl
    ? String(source.streamUrl || source.url || source.directUrl || '').trim()
    : String(source.url || source.directUrl || source.streamUrl || '').trim()
  if (!url) return []
  const m = source.media
  const hls = Boolean(source.hls)
  const container = normalizeContainer(m.format || source.container || source.contentType, url, hls)
  const vTrack = Array.isArray(m.video) && m.video[0] ? m.video[0] : null
  const aTrack = Array.isArray(m.audio) && m.audio[0] ? m.audio[0] : null
  const height = Math.max(Number(vTrack?.height) || 0, Number(source.height) || 0)
  const rawVideoCodec = vTrack?.codec || source.video
  let video = rawVideoCodec ? normalizeVideoCodec(rawVideoCodec) : 'none'
  const urlPathOnly = url.split(/[?#]/)[0]
  const contentTypeLow = String(source.contentType || '')
    .trim()
    .toLowerCase()
  const positiveAudioOnly =
    !vTrack &&
    height === 0 &&
    (Boolean(source.audioOnly) ||
      contentTypeLow.startsWith('audio/') ||
      /\.(m4a|mp3|aac|flac|ogg|opus)$/i.test(urlPathOnly) ||
      (Array.isArray(m.video) && m.video.length === 0))
  // Distinguish an unknown/unprobed video codec from an absent video track so a video
  // probe like { video: [{ height: 2160 }], audio: [{ codec: 'aac' }] } never classifies
  // as audioOnly and bypasses device height/codec checks.
  if (video === 'none' && (vTrack || height > 0 || !positiveAudioOnly)) {
    video = 'unknown'
  }
  const rawAudioCodec = aTrack?.codec || source.audio
  const audio = aTrack || rawAudioCodec ? normalizeAudioCodec(rawAudioCodec) : 'none'
  const audioOnly = video === 'none' && audio !== 'none' && positiveAudioOnly
  return [
    {
      id: String(source.id || ''),
      itag: 0,
      url,
      container,
      video,
      audio,
      height,
      fps: Number(vTrack?.fps || source.fps) || 0,
      bitrate: Number(source.bitrate) || 0,
      hls,
      protocol: hls ? 'hls' : 'http',
      audioOnly,
      contentType: contentTypeFor(container, audioOnly, hls),
      headers: source.headers || null
    }
  ]
}

function collectCandidates(source, preferRelayUrl) {
  if (!source) return []
  if (Array.isArray(source)) {
    return source.map((f) => normalizeSingleFormat(f, preferRelayUrl)).filter(Boolean)
  }
  if (typeof source === 'string') {
    const one = normalizeSingleFormat({ url: source }, preferRelayUrl)
    return one ? [one] : []
  }
  if (source.media && typeof source.media === 'object') {
    return normalizeFromMediaProbe(source, preferRelayUrl)
  }
  const raw = []
  if (Array.isArray(source.formats)) raw.push(...source.formats)
  if (source.streamingData) {
    if (Array.isArray(source.streamingData.formats)) raw.push(...source.streamingData.formats)
    if (Array.isArray(source.streamingData.adaptiveFormats))
      raw.push(...source.streamingData.adaptiveFormats)
  }
  if (Array.isArray(source.qualities)) raw.push(...source.qualities)
  if (raw.length > 0) {
    return raw.map((f) => normalizeSingleFormat(f, preferRelayUrl)).filter(Boolean)
  }
  if (source.url || source.directUrl || source.streamUrl) {
    const one = normalizeSingleFormat(source, preferRelayUrl)
    return one ? [one] : []
  }
  return []
}

function fpsPreference(height, fps, maxHeight) {
  if (maxHeight <= 1080 && height >= 1080) {
    if (fps <= 31) return 3
    if (fps <= 61) return 2
    return 1
  }
  if (height >= 720) return fps <= 61 ? 3 : 2
  return 2
}

const byHeight = (a, b) => (b.height || 0) - (a.height || 0)

function rankVideo(profile) {
  return (a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0)
    if (hDiff !== 0) return hDiff
    const hlsDiff = Number(a.hls) - Number(b.hls)
    if (hlsDiff !== 0) return hlsDiff
    const fpsDiff =
      fpsPreference(b.height, b.fps, profile.maxHeight) -
      fpsPreference(a.height, a.fps, profile.maxHeight)
    if (fpsDiff !== 0) return fpsDiff
    const mp4Diff = Number(b.container === 'mp4') - Number(a.container === 'mp4')
    if (mp4Diff !== 0) return mp4Diff
    const h264Diff = Number(b.video === 'h264') - Number(a.video === 'h264')
    if (h264Diff !== 0) return h264Diff
    return (b.bitrate || 0) - (a.bitrate || 0)
  }
}

function rankAudio(a, b) {
  const itag140Diff = Number(b.itag === 140) - Number(a.itag === 140)
  if (itag140Diff !== 0) return itag140Diff
  const aacHiA = a.audio === 'aac' && a.bitrate >= 96_000 ? 1 : 0
  const aacHiB = b.audio === 'aac' && b.bitrate >= 96_000 ? 1 : 0
  if (aacHiB !== aacHiA) return aacHiB - aacHiA
  const aacDiff = Number(b.audio === 'aac') - Number(a.audio === 'aac')
  if (aacDiff !== 0) return aacDiff
  return (b.bitrate || 0) - (a.bitrate || 0)
}

function summarizeFormats(candidates) {
  const seen = new Set()
  const out = []
  for (const c of candidates) {
    const key = `${c.container}|${c.video}|${c.audio}|${c.height}|${c.protocol}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      container: c.container,
      video: c.video,
      audio: c.audio,
      height: c.height,
      protocol: c.protocol
    })
  }
  return out
}

function isCompatibleVideo(c, profile) {
  if (c.hls && !profile.hls) return false
  if (!profile.containers.includes(c.container)) return false
  if (!profile.video.includes(c.video)) return false
  if (!profile.audio.includes(c.audio)) return false
  if (c.height > 0 && c.height > profile.maxHeight) return false
  return true
}

function isCompatibleAudio(c, profile) {
  if (c.hls && !profile.hls) return false
  if (!profile.containers.includes(c.container)) return false
  if (!profile.audio.includes(c.audio)) return false
  return true
}

function formatSuccess(picked) {
  return {
    url: picked.url,
    contentType: picked.contentType,
    height: picked.height,
    codec: picked.audioOnly ? picked.audio : picked.video,
    container: picked.container,
    audioCodec: picked.audio,
    protocol: picked.protocol,
    ...(picked.id ? { formatId: picked.id } : {}),
    ...(picked.headers ? { headers: picked.headers } : {})
  }
}

export function resolveForDevice(source, profile = PROFILES.chromecast2ndGen, opts = {}) {
  const target = profile || PROFILES.chromecast2ndGen
  const preferRelayUrl = Boolean(opts.preferRelayUrl)
  const audioOnly = Boolean(opts.audioOnly)
  const candidates = collectCandidates(source, preferRelayUrl)
  const summaries = summarizeFormats(candidates)

  if (!candidates.length) {
    return {
      error: 'not playable on this device',
      formats: summaries,
      profile: { id: target.id, name: target.name }
    }
  }

  // Classify following src/hls-ts.js conventions: directMuxed, hlsMuxed, audioFmts.
  const directMuxed = candidates
    .filter((c) => !c.hls && c.video !== 'none' && c.audio !== 'none')
    .sort(byHeight)
  const hlsMuxed = candidates
    .filter((c) => c.hls && c.video !== 'none' && c.audio !== 'none')
    .sort(byHeight)
  const audioFmts = candidates
    .filter((c) => !c.hls && c.video === 'none' && c.audio !== 'none')
    .sort(rankAudio)
  const hasAnyVideo = candidates.some((c) => c.video !== 'none')

  if (audioOnly || !hasAnyVideo) {
    const compatAudio = audioFmts.filter((c) => isCompatibleAudio(c, target)).sort(rankAudio)
    if (compatAudio.length > 0) return formatSuccess(compatAudio[0])
    return {
      error: 'not playable on this device',
      formats: summaries,
      profile: { id: target.id, name: target.name }
    }
  }

  const muxedPool = [...directMuxed, ...hlsMuxed]
  const compatible = muxedPool.filter((c) => isCompatibleVideo(c, target)).sort(rankVideo(target))
  if (compatible.length > 0) return formatSuccess(compatible[0])

  return {
    error: 'not playable on this device',
    formats: summaries,
    profile: { id: target.id, name: target.name }
  }
}
