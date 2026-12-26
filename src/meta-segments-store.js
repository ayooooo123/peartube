import { KIND_SEGMENTS, STATUS_BAD, STATUS_NOT_FOUND, STATUS_OK } from './meta-peer-wire.js'
import {
  SEGMENTS_TEMP_ERROR_BACKOFF_MS,
  decodeSegmentsCacheRecord,
  emptySegmentsResponse,
  encodeSegmentsCacheRecord,
  fetchIntroDbSegments,
  formatSegmentsResponse,
  hasSegmentsData,
  parseSegmentsKey,
  parseSegmentsRequest,
  segmentsCacheKey
} from './meta-segments.js'

const MAX_BACKOFF_ENTRIES = 512
const lookupStateByScope = new WeakMap()

function getLookupScopeState(state) {
  const scope = state?.node?.meta || state?.node || state
  if (!scope || typeof scope !== 'object') return null
  let entry = lookupStateByScope.get(scope)
  if (!entry) {
    entry = { inflight: new Map(), backoff: new Map() }
    lookupStateByScope.set(scope, entry)
  }
  return entry
}

function setBackoff(backoff, key, until) {
  if (!backoff) return
  backoff.delete(key)
  backoff.set(key, until)
  while (backoff.size > MAX_BACKOFF_ENTRIES) {
    const oldest = backoff.keys().next().value
    if (oldest === undefined) break
    backoff.delete(oldest)
  }
}

export async function resolveMetaSegments(
  state,
  params = {},
  {
    isP2pOnly,
    fetchSegments = fetchIntroDbSegments,
    now = Date.now,
    tempErrorBackoffMs = SEGMENTS_TEMP_ERROR_BACKOFF_MS
  } = {}
) {
  const req = parseSegmentsRequest(params)
  const key = segmentsCacheKey(req)
  const meta = state?.node?.meta
  const checkP2pOnly = () => Boolean(isP2pOnly?.(state))

  const localHit = meta?.getLocalSegments ? await meta.getLocalSegments(key) : null
  if (localHit) {
    return formatSegmentsResponse(localHit, req, hasSegmentsData(localHit) ? 'p2p' : 'none')
  }

  const p2pOnlyAtStart = checkP2pOnly()
  const scopeState = getLookupScopeState(state)
  const inflightKey = p2pOnlyAtStart ? `p2p:${key}` : `full:${key}`
  const existing = scopeState?.inflight.get(inflightKey)
  if (existing) return existing

  const run = (async () => {
    const freshLocal = meta?.getLocalSegments ? await meta.getLocalSegments(key) : null
    if (freshLocal) {
      return formatSegmentsResponse(freshLocal, req, hasSegmentsData(freshLocal) ? 'p2p' : 'none')
    }
    const peerHit = meta?.getSegments ? await meta.getSegments(key) : null
    if (peerHit && hasSegmentsData(peerHit)) {
      return formatSegmentsResponse(peerHit, req, 'p2p')
    }
    if (p2pOnlyAtStart || checkP2pOnly()) {
      return emptySegmentsResponse(req, 'none')
    }
    const retryAfter = scopeState?.backoff.get(key) || 0
    if (retryAfter > now()) {
      return emptySegmentsResponse(req, 'none')
    }
    scopeState?.backoff.delete(key)

    const baseOpts = state?.introDbOpts || {}
    const origAllowHop = baseOpts.allowHop
    const allowHop = (hopUrl) => {
      if (checkP2pOnly()) return false
      return typeof origAllowHop === 'function' ? origAllowHop(hopUrl) : true
    }
    const upstream = await fetchSegments(req, { ...baseOpts, allowHop })
    if (upstream?.temporaryError || !upstream?.ok) {
      if (tempErrorBackoffMs > 0) setBackoff(scopeState?.backoff, key, now() + tempErrorBackoffMs)
      return emptySegmentsResponse(req, 'none')
    }
    scopeState?.backoff.delete(key)
    if (upstream.found) {
      if (meta?.putSegments) {
        try {
          meta.putSegments(upstream.record)
        } catch (err) {
          void err
        }
      }
      return formatSegmentsResponse(upstream.record, req, 'introdb')
    }
    if (upstream.cacheNegative && meta?.putSegments) {
      try {
        meta.putSegments(upstream.record)
      } catch (err) {
        void err
      }
    }
    return emptySegmentsResponse(req, 'none')
  })()

  scopeState?.inflight.set(inflightKey, run)
  try {
    return await run
  } finally {
    if (scopeState?.inflight.get(inflightKey) === run) {
      scopeState.inflight.delete(inflightKey)
    }
  }
}

export function createPeerSegmentsHelpers({
  localGetSegments,
  segmentsCache,
  lru,
  queryPeers,
  sendRes,
  timeoutMs,
  peerTag,
  counters
}) {
  async function serveSegments(state, req) {
    const keyInfo = parseSegmentsKey(req.key)
    if (!keyInfo) {
      sendRes(state, { reqId: req.reqId, status: STATUS_BAD })
      return
    }
    const val = localGetSegments ? await localGetSegments(keyInfo.key) : null
    if (
      !val ||
      !hasSegmentsData(val) ||
      (Number.isFinite(val.expiresAt) && val.expiresAt <= Date.now())
    ) {
      sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND })
      return
    }
    const payload = encodeSegmentsCacheRecord(val)
    counters.requestsServed++
    sendRes(state, { reqId: req.reqId, status: STATUS_OK, payload })
  }

  function getCachedSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return null
    const hit = lru.get(keyInfo.key)
    if (!hit) return null
    if (hit.expiresAt <= Date.now()) {
      lru.delete(keyInfo.key)
      return null
    }
    counters.cacheHits++
    return { ...hit }
  }

  function invalidateSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return
    lru.delete(keyInfo.key)
  }

  async function querySegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return null
    const hit = getCachedSegments(keyInfo.key)
    if (hit) return hit
    return queryPeers(KIND_SEGMENTS, keyInfo.key, timeoutMs, (res, peerHex) => {
      const dec = decodeSegmentsCacheRecord(res.payload, {
        expectedKey: keyInfo.key,
        requireData: true
      })
      if (!dec) {
        counters.rejectedCorrupt++
        return null
      }
      try {
        segmentsCache?.put(dec)
      } catch (err) {
        void err
      }
      const out = { ...dec, source: 'p2p', peer: peerTag(peerHex) }
      lru.set(keyInfo.key, out)
      counters.peerHits++
      return { ...out }
    })
  }

  return { serveSegments, getCachedSegments, invalidateSegments, querySegments }
}

export function createMetaSegmentsStore(segmentsCache, getPeerMesh) {
  function getLocalSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    return keyInfo ? segmentsCache.get(keyInfo.key) : null
  }

  function putSegments(record) {
    const stored = segmentsCache.put(record)
    if (stored?.id) getPeerMesh()?.invalidateSegments(stored.id)
    return stored
  }

  async function getSegments(rawKey) {
    const keyInfo = parseSegmentsKey(rawKey)
    if (!keyInfo) return null
    const localHit = segmentsCache.get(keyInfo.key)
    if (localHit) return localHit
    const mesh = getPeerMesh()
    if (!mesh) return null
    return mesh.getCachedSegments(keyInfo.key) || mesh.querySegments(keyInfo.key)
  }

  return { getLocalSegments, putSegments, getSegments }
}
