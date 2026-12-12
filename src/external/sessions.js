// Ephemeral in-memory caches for external search candidates, active stream tokens, and prewarm results.
import { randomBytes } from 'node:crypto'
import {
  inferFromShorthandCodec,
  normalizeAudioCodec,
  normalizeVideoCodec,
  parseMimeType
} from '../source-resolver.js'
import b4a from 'b4a'

const CANDIDATE_TTL_MS = 30 * 60_000
const STREAM_TOKEN_TTL_MS = 6 * 60 * 60_000
const PREWARM_TTL_MS = 10 * 60_000
const MAX_CACHED_CANDIDATES = 512
const MAX_ACTIVE_TOKENS = 128
const MAX_PREWARM_ENTRIES = 32

export function createStreamSessions({ onRelease = null } = {}) {
  const candidateCache = new Map()
  const streamTokens = new Map()
  const prewarmCache = new Map()

  function rememberCandidate(c, meta) {
    const now = Date.now()
    if (candidateCache.size >= MAX_CACHED_CANDIDATES) {
      for (const [k, v] of candidateCache) {
        if (now - v.at > CANDIDATE_TTL_MS || candidateCache.size >= MAX_CACHED_CANDIDATES) {
          candidateCache.delete(k)
          if (candidateCache.size < MAX_CACHED_CANDIDATES * 0.8) break
        }
      }
    }
    candidateCache.set(c.id, { candidate: c, meta, at: now })
  }

  function getCandidate(candidateId) {
    return candidateCache.get(candidateId) || null
  }

  function getCachedCandidatesForId(mediaId) {
    if (!mediaId) return []
    const now = Date.now()
    const out = []
    for (const v of candidateCache.values()) {
      if (now - v.at <= CANDIDATE_TTL_MS && v.meta?.id === mediaId) {
        out.push(v.candidate)
      }
    }
    return out
  }

  function registerToken(resolved, meta) {
    const now = Date.now()
    if (streamTokens.size >= MAX_ACTIVE_TOKENS) {
      for (const [k, v] of streamTokens) {
        if (now - v.at > STREAM_TOKEN_TTL_MS || streamTokens.size >= MAX_ACTIVE_TOKENS) {
          streamTokens.delete(k)
          onRelease?.(v)
          if (streamTokens.size < MAX_ACTIVE_TOKENS * 0.8) break
        }
      }
    }
    const token = b4a.toString(randomBytes(24), 'hex')
    streamTokens.set(token, { resolved, meta, at: now })
    return token
  }

  function getActiveToken(token) {
    const entry = streamTokens.get(token)
    if (!entry) return null
    if (Date.now() - entry.at > STREAM_TOKEN_TTL_MS) {
      streamTokens.delete(token)
      onRelease?.(entry)
      return null
    }
    entry.at = Date.now()
    return entry
  }

  function inferContainerFromName(rawName, hls) {
    if (hls) return 'ts'
    if (/\.(mp4|m4v|m4a)$/.test(rawName)) return 'mp4'
    if (rawName.endsWith('.webm')) return 'webm'
    if (rawName.endsWith('.mkv')) return 'mkv'
    if (rawName.endsWith('.mov')) return 'mov'
    if (rawName.endsWith('.avi')) return 'avi'
    if (/\.(ts|m2ts)$/.test(rawName)) return 'ts'
    return ''
  }

  function inferVideoCodec(hint, hls) {
    if (/\b(hevc|h\.?265|x265|hvc1|hev1)\b/.test(hint)) return 'hevc'
    if (/\b(av1|av01)\b/.test(hint)) return 'av1'
    if (/\b(vp9|vp09)\b/.test(hint)) return 'vp9'
    if (/\b(vp8|vp08)\b/.test(hint)) return 'vp8'
    if (/\b(h\.?264|x264|avc1?)\b/.test(hint) || hls) return 'h264'
    return ''
  }

  function inferAudioCodec(hint, extSource, hls) {
    if (/\b(dts|truehd)\b/.test(hint)) return 'dts'
    if (/\b(eac3|e-ac-3|ddp|dd\+)\b/.test(hint)) return 'eac3'
    if (/\b(ac3|ac-3|dd5\.1)\b/.test(hint)) return 'ac3'
    if (/\bopus\b/.test(hint)) return 'opus'
    if (/\bflac\b/.test(hint)) return 'flac'
    const mp4aMatch = /\bmp4a(?:\.[0-9a-f]+)*/.exec(hint)
    if (mp4aMatch) {
      const norm = normalizeAudioCodec(mp4aMatch[0])
      if (norm !== 'none' && norm !== 'unknown') return norm
    }
    if (/\bmp3\b/.test(hint)) return 'mp3'
    if (/\baac\b/.test(hint) || /\.(m4a|aac)$/.test(extSource) || hls) return 'aac'
    return ''
  }

  function inferHeight(hint, candHeight) {
    let maxH = Number(candHeight) || 0
    if (/(?:^|[^a-z0-9])8k(?:[^a-z0-9]|$)/i.test(hint)) maxH = Math.max(maxH, 4320)
    if (/(?:^|[^a-z0-9])(4k|uhd)(?:[^a-z0-9]|$)/i.test(hint)) maxH = Math.max(maxH, 2160)
    const re = /(?:^|[^a-z0-9])(\d{3,4})p\d*(?=[^a-z0-9]|$)/gi
    let match = re.exec(hint)
    while (match) {
      const h = Number(match[1]) || 0
      if (h >= 240 && h <= 4320) maxH = Math.max(maxH, h)
      match = re.exec(hint)
    }
    return maxH
  }

  function inferContentType(container, hls, isAudioOnly) {
    if (hls) return 'application/vnd.apple.mpegurl'
    if (container === 'ts') return 'video/mp2t'
    if (container === 'mp4') return isAudioOnly ? 'audio/mp4' : 'video/mp4'
    if (container === 'webm') return isAudioOnly ? 'audio/webm' : 'video/webm'
    if (container === 'mkv') return 'video/x-matroska'
    return ''
  }

  function urlPathnameLower(rawUrl) {
    const s = String(rawUrl || '').trim()
    if (!s) return ''
    try {
      return new URL(s).pathname.toLowerCase()
    } catch {
      return s.split(/[?#]/)[0].toLowerCase()
    }
  }

  function describeStreamToken(token) {
    const entry = getActiveToken(token)
    if (!entry) return null
    const r = entry.resolved || {}
    const cand = entry.meta?.candidate || {}
    const hasHeaders = Boolean(r.headers && Object.keys(r.headers).length)
    const rawHls =
      r.kind === 'hls-ts' || /\.m3u8(?:$|[?#&])/i.test(String(r.playlistUrl || r.url || ''))
    // Prefer explicit candidate filename and actual upstream URL extension over proxy.js's
    // synthesized default `.mkv` filename fallback.
    const urlPath = urlPathnameLower(r.url)
    const candFile = String(cand.filename || '')
      .trim()
      .toLowerCase()
    const resolvedFile = String(r.filename || '')
      .trim()
      .toLowerCase()
    const candTitle = String(cand.title || '')
      .trim()
      .toLowerCase()
    let container = rawHls ? 'ts' : ''
    let extSource = ''
    for (const candidateName of [candFile, urlPath, resolvedFile, candTitle]) {
      if (!candidateName) continue
      const c = inferContainerFromName(candidateName, false)
      if (c) {
        if (!container) container = c
        extSource = candidateName
        break
      }
      if (!extSource && /\.(mp3|aac|flac|ogg|opus)$/.test(candidateName)) {
        extSource = candidateName
        break
      }
    }
    const rawUrlFilename = urlPath.split('/').pop() || ''
    let urlFilename = rawUrlFilename
    try {
      urlFilename = decodeURIComponent(rawUrlFilename)
    } catch {
      urlFilename = rawUrlFilename
    }
    const hint = [
      cand.title,
      cand.codec,
      cand.resolution,
      ...(Array.isArray(cand.badges) ? cand.badges : []),
      cand.filename,
      urlFilename,
      r.filename
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    // Header-dependent HLS streams must stay behind the local relay proxy (which injects
    // upstream headers server-side and serves continuous MPEG-TS) rather than exposing the
    // raw upstream playlist URL to Chromecast.
    const hls = rawHls && !hasHeaders
    const video = inferVideoCodec(hint, rawHls)
    const audio = inferAudioCodec(hint, extSource, rawHls)
    const height = inferHeight(hint, cand.height)
    const isAudioOnly = !hls && !video && /\.(m4a|mp3|aac|flac|ogg|opus)$/.test(extSource)
    const contentType = inferContentType(container, hls, isAudioOnly)
    let directUrl = ''
    if (hls) {
      directUrl = String(r.playlistUrl || r.url || '')
    } else if (r.kind === 'http' && r.url && !hasHeaders) {
      directUrl = String(r.url)
    }
    return {
      url: directUrl,
      streamUrl: `/v1/external/stream/${token}`,
      container,
      video,
      audio,
      height,
      hls,
      isAudioOnly,
      contentType
    }
  }

  function getPrewarmed(key) {
    if (!key) return null
    const hit = prewarmCache.get(key)
    if (!hit) return null
    if (Date.now() - hit.at > PREWARM_TTL_MS) {
      prewarmCache.delete(key)
      return null
    }
    if (hit.result?.mode === 'external' && hit.result.token && !getActiveToken(hit.result.token)) {
      prewarmCache.delete(key)
      return null
    }
    return hit.result
  }

  function rememberPrewarmed(key, result) {
    if (!key || !result) return
    if (prewarmCache.size >= MAX_PREWARM_ENTRIES) {
      prewarmCache.delete(prewarmCache.keys().next().value)
    }
    prewarmCache.set(key, { result, at: Date.now() })
  }

  function deletePrewarm(key) {
    if (key) prewarmCache.delete(key)
  }

  function invalidatePrewarmForToken(token) {
    if (!token) return
    for (const [k, v] of prewarmCache) {
      if (v?.result?.token === token) prewarmCache.delete(k)
    }
  }

  function clearPrewarm() {
    prewarmCache.clear()
  }

  function clearAll() {
    for (const entry of streamTokens.values()) onRelease?.(entry)
    streamTokens.clear()
    prewarmCache.clear()
    candidateCache.clear()
  }

  return {
    rememberCandidate,
    getCandidate,
    getCachedCandidatesForId,
    registerToken,
    getActiveToken,
    describeStreamToken,
    getPrewarmed,
    rememberPrewarmed,
    deletePrewarm,
    invalidatePrewarmForToken,
    clearPrewarm,
    clearAll
  }
}

const CAST_URL_KEYS = ['url', 'mediaUrl', 'source', 'streamUrl', 'directUrl']

function normalizeCastCodecHint(raw, kind) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const norm = kind === 'audio' ? normalizeAudioCodec(s) : normalizeVideoCodec(s)
  return norm === 'none' ? '' : norm
}

function resolveAuthoritativeCodec(clientCodec, descCodec, kind) {
  const c = normalizeCastCodecHint(clientCodec, kind)
  const d = normalizeCastCodecHint(descCodec, kind)
  if (c && d && c !== d) return 'unknown'
  return d || c || undefined
}

function mergeExternalTrackList(tracks, fallbackTrack, kind) {
  if (!fallbackTrack) return tracks
  if (!Array.isArray(tracks) || tracks.length === 0) return [fallbackTrack]
  return tracks.map((t, i) => {
    if (i !== 0 || !t || typeof t !== 'object') return t
    const merged = { ...t }
    const nextCodec = resolveAuthoritativeCodec(merged.codec, fallbackTrack.codec, kind)
    if (nextCodec) merged.codec = nextCodec
    const nextHeight = Math.max(Number(merged.height) || 0, Number(fallbackTrack.height) || 0)
    if (nextHeight > 0) merged.height = nextHeight
    return merged
  })
}

function enrichExternalCastEntry(entry, external) {
  if (!entry || typeof entry !== 'object') return entry
  const tokenHits = []
  for (const key of CAST_URL_KEYS) {
    const raw = String(entry[key] || '').trim()
    const match = /\/v1\/external\/stream\/([^/?#]+)/i.exec(raw)
    if (match) tokenHits.push({ key, raw, token: match[1] })
  }
  if (tokenHits.length === 0) return entry
  let primaryDesc = null
  for (const hit of tokenHits) {
    const desc =
      typeof external?.describeStreamToken === 'function'
        ? external.describeStreamToken(hit.token)
        : null
    if (!desc) {
      throw Object.assign(new Error('External stream token expired or not found'), {
        status: 404
      })
    }
    if (!primaryDesc) primaryDesc = { desc, raw: hit.raw }
  }
  const { desc, raw } = primaryDesc
  const nextUrl = desc.hls && desc.url ? desc.url : desc.streamUrl || raw
  const clientMime = parseMimeType(entry.mimeType || entry.contentType)
  const rawCodecStr = String(entry.codec || '').trim()
  const lowerCodecStr = rawCodecStr.toLowerCase()
  const isContainerOnlyShorthand = lowerCodecStr === 'mp4' || lowerCodecStr === 'webm'
  const clientShorthand = isContainerOnlyShorthand
    ? null
    : inferFromShorthandCodec(rawCodecStr, raw)
  const clientContainer =
    entry.container ||
    (clientMime.container && clientMime.container !== 'unknown' ? clientMime.container : '') ||
    (clientShorthand?.container && clientShorthand.container !== 'unknown'
      ? clientShorthand.container
      : '') ||
    (isContainerOnlyShorthand ? lowerCodecStr : '')
  const mergedContainer = desc.container || clientContainer || undefined
  let shorthandVideo =
    clientShorthand?.video && clientShorthand.video !== 'none' ? clientShorthand.video : ''
  let shorthandAudio =
    clientShorthand?.audio && clientShorthand.audio !== 'none' ? clientShorthand.audio : ''
  if (!clientShorthand && !isContainerOnlyShorthand && rawCodecStr) {
    const vNorm = normalizeVideoCodec(rawCodecStr)
    const aNorm = normalizeAudioCodec(rawCodecStr)
    if (vNorm !== 'none' && vNorm !== 'unknown') shorthandVideo = vNorm
    if (aNorm !== 'none' && aNorm !== 'unknown') shorthandAudio = aNorm
  }
  const clientVideo = resolveAuthoritativeCodec(
    resolveAuthoritativeCodec(entry.vcodec, entry.video, 'video'),
    resolveAuthoritativeCodec(clientMime.video, shorthandVideo, 'video'),
    'video'
  )
  const clientAudio = resolveAuthoritativeCodec(
    resolveAuthoritativeCodec(
      resolveAuthoritativeCodec(entry.acodec, entry.audio, 'audio'),
      entry.audioCodec,
      'audio'
    ),
    resolveAuthoritativeCodec(clientMime.audio, shorthandAudio, 'audio'),
    'audio'
  )
  let mergedVideo = resolveAuthoritativeCodec(clientVideo, desc.video, 'video')
  let mergedAudio = resolveAuthoritativeCodec(clientAudio, desc.audio, 'audio')
  let mergedMedia = entry.media
  if (mergedMedia && typeof mergedMedia === 'object') {
    const fbVideo =
      mergedVideo || desc.height ? { codec: mergedVideo, height: desc.height || 0 } : null
    const fbAudio = mergedAudio ? { codec: mergedAudio } : null
    mergedMedia = {
      ...mergedMedia,
      format: mergedContainer || mergedMedia.format || undefined,
      video: mergeExternalTrackList(mergedMedia.video, fbVideo, 'video'),
      audio: mergeExternalTrackList(mergedMedia.audio, fbAudio, 'audio')
    }
    const nestedVideoCodec = Array.isArray(mergedMedia.video) ? mergedMedia.video[0]?.codec : ''
    const nestedAudioCodec = Array.isArray(mergedMedia.audio) ? mergedMedia.audio[0]?.codec : ''
    if (nestedVideoCodec) {
      mergedVideo = resolveAuthoritativeCodec(nestedVideoCodec, mergedVideo, 'video')
    }
    if (nestedAudioCodec) {
      mergedAudio = resolveAuthoritativeCodec(nestedAudioCodec, mergedAudio, 'audio')
    }
  }
  const mergedHls = Boolean(desc.hls)
  const nestedVideoHeight =
    Array.isArray(mergedMedia?.video) && mergedMedia.video[0]?.height
      ? Number(mergedMedia.video[0].height) || 0
      : 0
  const hasNestedVideo = Array.isArray(mergedMedia?.video) && mergedMedia.video.length > 0
  const mergedHeight = Math.max(
    Number(entry.height) || 0,
    Number(desc.height) || 0,
    nestedVideoHeight
  )
  const mergedAudioOnly =
    !mergedHls &&
    !mergedVideo &&
    !hasNestedVideo &&
    mergedHeight === 0 &&
    (Boolean(entry.audioOnly) ||
      Boolean(desc.isAudioOnly) ||
      clientMime.isAudioMime ||
      clientShorthand?.video === 'none')
  let mergedContentType = desc.contentType || entry.contentType || undefined
  if (mergedHls) {
    mergedContentType = 'application/vnd.apple.mpegurl'
  } else if (mergedContainer === 'ts') {
    mergedContentType = 'video/mp2t'
  } else if (mergedContainer === 'mp4') {
    mergedContentType = mergedAudioOnly ? 'audio/mp4' : 'video/mp4'
  } else if (mergedContainer === 'webm') {
    mergedContentType = mergedAudioOnly ? 'audio/webm' : 'video/webm'
  }
  const merged = {
    ...entry,
    url: nextUrl,
    media: mergedMedia,
    container: mergedContainer,
    ext: mergedContainer || entry.ext || undefined,
    video: mergedVideo,
    vcodec: mergedVideo,
    audio: mergedAudio,
    acodec: mergedAudio,
    height: mergedHeight || undefined,
    hls: mergedHls,
    contentType: mergedContentType
  }
  if (desc.video || desc.audio || desc.container) {
    delete merged.codec
    delete merged.mimeType
  }
  for (const hit of tokenHits) {
    merged[hit.key] = nextUrl
  }
  const hasMeta = Boolean(
    merged.media || merged.container || merged.video || merged.audio || merged.contentType
  )
  if (!hasMeta) {
    throw Object.assign(new Error('Unsupported or undescribed external stream'), {
      status: 422
    })
  }
  return merged
}

export function enrichExternalCastPayload(payload, external) {
  if (!payload || typeof payload !== 'object') return payload
  let next = enrichExternalCastEntry(payload, external)
  if (Array.isArray(next.formats)) {
    next = {
      ...next,
      formats: next.formats.map((f) => enrichExternalCastEntry(f, external))
    }
  }
  if (Array.isArray(next.qualities)) {
    next = {
      ...next,
      qualities: next.qualities.map((q) => enrichExternalCastEntry(q, external))
    }
  }
  if (next.streamingData && typeof next.streamingData === 'object') {
    const sd = { ...next.streamingData }
    if (Array.isArray(sd.formats)) {
      sd.formats = sd.formats.map((f) => enrichExternalCastEntry(f, external))
    }
    if (Array.isArray(sd.adaptiveFormats)) {
      sd.adaptiveFormats = sd.adaptiveFormats.map((f) => enrichExternalCastEntry(f, external))
    }
    next = { ...next, streamingData: sd }
  }
  return next
}
