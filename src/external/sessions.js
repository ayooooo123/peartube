// Ephemeral in-memory caches for external search candidates, active stream tokens, and prewarm results.
import { randomBytes } from 'node:crypto'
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

  function describeStreamToken(token) {
    const entry = getActiveToken(token)
    if (!entry) return null
    const r = entry.resolved || {}
    const cand = entry.meta?.candidate || {}
    const hls =
      r.kind === 'hls-ts' || /\.m3u8(?:$|[?#&])/i.test(String(r.playlistUrl || r.url || ''))
    const rawName = String(r.filename || cand.filename || cand.title || r.url || '').toLowerCase()
    const hint = [
      cand.title,
      cand.codec,
      cand.resolution,
      ...(Array.isArray(cand.badges) ? cand.badges : []),
      r.filename
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    const container = hls
      ? 'ts'
      : /\.mp4\b|\.m4v\b|\.m4a\b/.test(rawName)
        ? 'mp4'
        : /\.webm\b/.test(rawName)
          ? 'webm'
          : /\.mkv\b/.test(rawName)
            ? 'mkv'
            : /\.mov\b/.test(rawName)
              ? 'mov'
              : /\.ts\b|\.m2ts\b/.test(rawName)
                ? 'ts'
                : ''
    const video = /\b(hevc|h\.?265|x265|hvc1|hev1)\b/.test(hint)
      ? 'hevc'
      : /\b(av1|av01)\b/.test(hint)
        ? 'av1'
        : /\b(vp9|vp09)\b/.test(hint)
          ? 'vp9'
          : /\b(h\.?264|x264|avc1?)\b/.test(hint) || hls
            ? 'h264'
            : ''
    const audio = /\b(dts|truehd)\b/.test(hint)
      ? 'dts'
      : /\b(eac3|e-ac-3|ddp|dd\+)\b/.test(hint)
        ? 'eac3'
        : /\b(ac3|ac-3|dd5\.1)\b/.test(hint)
          ? 'ac3'
          : /\bopus\b/.test(hint)
            ? 'opus'
            : /\bflac\b/.test(hint)
              ? 'flac'
              : /\bmp3\b/.test(hint)
                ? 'mp3'
                : /\b(aac|mp4a)\b/.test(hint) || hls
                  ? 'aac'
                  : ''
    const height = /\b(2160p|4k|uhd)\b/.test(hint)
      ? 2160
      : /\b1080p\b/.test(hint)
        ? 1080
        : /\b720p\b/.test(hint)
          ? 720
          : /\b480p\b/.test(hint)
            ? 480
            : Number(cand.height) || 0
    const contentType = hls
      ? 'application/vnd.apple.mpegurl'
      : container === 'mp4'
        ? 'video/mp4'
        : container === 'webm'
          ? 'video/webm'
          : container === 'mkv'
            ? 'video/x-matroska'
            : ''
    const directUrl = hls
      ? String(r.playlistUrl || r.url || '')
      : r.kind === 'http' && r.url && !Object.keys(r.headers || {}).length
        ? String(r.url)
        : ''
    return {
      url: directUrl,
      streamUrl: `/v1/external/stream/${token}`,
      container,
      video,
      audio,
      height,
      hls,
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
