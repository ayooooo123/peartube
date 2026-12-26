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
    getPrewarmed,
    rememberPrewarmed,
    deletePrewarm,
    invalidatePrewarmForToken,
    clearPrewarm,
    clearAll
  }
}
