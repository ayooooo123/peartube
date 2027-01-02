import Hypercore from 'hypercore'
import c from 'compact-encoding'
import b4a from 'b4a'
import { guardedFrame } from './guarded-frame.js'
import { HEX64, str } from './protocol.js'
import {
  ART_MIME_CODES,
  MAX_ART_BYTES,
  canonicalMetaId,
  decodeCard,
  decodeDetail,
  encodeCard,
  encodeDetail
} from './meta-wire.js'
import {
  KIND_ART,
  KIND_CARD,
  KIND_DETAIL,
  KIND_SEGMENTS,
  META_QUERY_PROTOCOL,
  META_QUERY_VER,
  STATUS_BAD,
  STATUS_BUSY,
  STATUS_NOT_FOUND,
  STATUS_OK,
  createLru,
  createPeerRateLimiter,
  decodeMetaReq,
  decodeMetaRes,
  encodeMetaReq,
  encodeMetaRes,
  peekReqId,
  verifyPeerArtPayload
} from './meta-peer-wire.js'
import { createPeerSegmentsHelpers } from './meta-segments-store.js'
import { logger } from '#logger'

export {
  KIND_ART,
  KIND_CARD,
  KIND_DETAIL,
  KIND_SEGMENTS,
  META_QUERY_PROTOCOL,
  META_QUERY_VER,
  STATUS_BAD,
  STATUS_BUSY,
  STATUS_NOT_FOUND,
  STATUS_OK,
  decodeMetaReq,
  decodeMetaRes,
  encodeMetaReq,
  encodeMetaRes
}

const MAX_REQ_WIRE_BYTES = 4096
const MAX_RES_WIRE_BYTES = MAX_ART_BYTES + 1024
const WINDOW_MS = 10_000
const PER_PEER_LIMIT = 30
const NODE_LIMIT = 120
const MAX_INFLIGHT_ART = 4
const MAX_QUERY_PEERS = 12
const CARD_TIMEOUT_MS = 3_000
const ART_TIMEOUT_MS = 8_000
const LRU_MAX = 512
const LRU_TTL_MS = 5 * 60_000

const hexOf = (conn) => (conn?.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : '')
const peerTag = (hex) => `peer:${(hex || 'unknown').slice(0, 12)}`

export function createMetaPeerMesh({
  peerConnections,
  connListeners,
  localGetCard,
  localGetDetail,
  localGetArt,
  localGetSegments = null,
  artCache,
  segmentsCache = null,
  allowConn = null
}) {
  let closed = false
  const counters = { requestsServed: 0, cacheHits: 0, peerHits: 0, rejectedCorrupt: 0 }
  const paired = new Map()
  const channels = new Map()
  const inflightArt = new Map()
  const limiter = createPeerRateLimiter({
    windowMs: WINDOW_MS,
    perPeerLimit: PER_PEER_LIMIT,
    nodeLimit: NODE_LIMIT
  })
  const lru = createLru(LRU_MAX, LRU_TTL_MS)
  const isAllowedConn = (conn) => !allowConn || Boolean(allowConn(conn))
  const allowRequest = (peerKey) => limiter.allow(peerKey)

  const peerSegments = createPeerSegmentsHelpers({
    localGetSegments,
    segmentsCache,
    lru,
    queryPeers,
    sendRes,
    timeoutMs: CARD_TIMEOUT_MS,
    peerTag,
    counters
  })

  function sendRes(state, fields) {
    if (closed || state.closed || state.conn.destroyed) return
    try {
      state.resMsg.send(encodeMetaRes(fields))
    } catch (err) {
      logger.debug('meta-peer sendRes failed:', err?.message || err)
    }
  }

  async function serveCardOrDetail(state, req) {
    const cid = canonicalMetaId(req.key)
    if (!cid) {
      sendRes(state, { reqId: req.reqId, status: STATUS_BAD })
      return
    }
    const val = req.kind === KIND_CARD ? await localGetCard(cid) : await localGetDetail(cid)
    if (!val) {
      sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND })
      return
    }
    const payload = req.kind === KIND_CARD ? encodeCard(val) : encodeDetail(val)
    counters.requestsServed++
    sendRes(state, { reqId: req.reqId, status: STATUS_OK, payload })
  }

  async function serveArt(state, req, peerKey) {
    const hash = req.key.trim().toLowerCase()
    if (!str(hash, HEX64)) {
      sendRes(state, { reqId: req.reqId, status: STATUS_BAD })
      return
    }
    const cur = inflightArt.get(peerKey) || 0
    if (cur >= MAX_INFLIGHT_ART) {
      sendRes(state, { reqId: req.reqId, status: STATUS_BUSY })
      return
    }
    inflightArt.set(peerKey, cur + 1)
    try {
      const art = await localGetArt(hash)
      const mime = art ? ART_MIME_CODES[art.mime] || 0 : 0
      if (
        !art?.bytes ||
        art.bytes.byteLength === 0 ||
        art.bytes.byteLength > MAX_ART_BYTES ||
        !mime
      ) {
        sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND })
        return
      }
      counters.requestsServed++
      sendRes(state, {
        reqId: req.reqId,
        status: STATUS_OK,
        mime,
        width: art.width || 0,
        height: art.height || 0,
        payload: art.bytes
      })
    } finally {
      const left = (inflightArt.get(peerKey) || 1) - 1
      if (left <= 0) inflightArt.delete(peerKey)
      else inflightArt.set(peerKey, left)
    }
  }

  function handleReq(state, buf) {
    if (closed || state.closed || !b4a.isBuffer(buf) || !isAllowedConn(state.conn)) return
    const peerKey = state.peerHex || 'anon'
    if (!allowRequest(peerKey)) {
      const id = peekReqId(buf)
      if (id !== null) sendRes(state, { reqId: id, status: STATUS_BUSY })
      return
    }
    const req = decodeMetaReq(buf)
    if (!req) {
      const badId = peekReqId(buf)
      if (badId !== null) sendRes(state, { reqId: badId, status: STATUS_BAD })
      return
    }
    let work = null
    if (req.kind === KIND_CARD || req.kind === KIND_DETAIL) work = serveCardOrDetail(state, req)
    else if (req.kind === KIND_ART) work = serveArt(state, req, peerKey)
    else if (req.kind === KIND_SEGMENTS) work = peerSegments.serveSegments(state, req)
    else {
      sendRes(state, { reqId: req.reqId, status: STATUS_BAD })
      return
    }
    work.catch((err) => {
      logger.debug('meta-peer handleReq failed:', err?.message || err)
      sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND })
    })
  }

  function handleRes(state, buf) {
    if (closed || state.closed || !b4a.isBuffer(buf)) return
    const res = decodeMetaRes(buf)
    if (!res) return
    const pending = state.pending.get(res.reqId)
    if (!pending) return
    state.pending.delete(res.reqId)
    clearTimeout(pending.timer)
    pending.resolve(res)
  }

  function finishChannel(state) {
    if (state.closed) return
    state.closed = true
    if (channels.get(state.conn) === state) channels.delete(state.conn)
    for (const waiter of state.openWaiters.splice(0)) waiter(null)
    for (const p of state.pending.values()) {
      clearTimeout(p.timer)
      p.resolve(null)
    }
    state.pending.clear()
  }

  function attachChannel(conn, mux) {
    if (closed || conn.destroyed) return null
    const existing = channels.get(conn)
    if (existing && !existing.closed) return existing
    if (mux.opened({ protocol: META_QUERY_PROTOCOL })) return null
    const state = {
      conn,
      peerHex: hexOf(conn),
      channel: null,
      reqMsg: null,
      resMsg: null,
      opened: false,
      closed: false,
      openWaiters: [],
      pending: new Map(),
      seq: 1
    }
    const ch = mux.createChannel({
      protocol: META_QUERY_PROTOCOL,
      id: null,
      onopen() {
        state.opened = true
        for (const fn of state.openWaiters.splice(0)) fn(state)
      },
      onclose() {
        finishChannel(state)
      }
    })
    if (!ch) return null
    state.channel = ch
    state.reqMsg = ch.addMessage({
      encoding: guardedFrame(c.buffer, MAX_REQ_WIRE_BYTES),
      onmessage: (buf) => handleReq(state, buf)
    })
    state.resMsg = ch.addMessage({
      encoding: guardedFrame(c.buffer, MAX_RES_WIRE_BYTES),
      onmessage: (buf) => handleRes(state, buf)
    })
    channels.set(conn, state)
    try {
      ch.open()
    } catch (err) {
      logger.debug('meta-peer channel open failed:', err?.message || err)
      finishChannel(state)
      return null
    }
    return state
  }

  function muxFor(conn) {
    try {
      return Hypercore.getProtocolMuxer(conn)
    } catch (err) {
      logger.debug('meta-peer getProtocolMuxer failed:', err?.message || err)
      return null
    }
  }

  function pair(conn) {
    if (closed || !conn || conn.destroyed || paired.has(conn)) return
    const mux = muxFor(conn)
    if (!mux) return
    paired.set(conn, mux)
    mux.pair({ protocol: META_QUERY_PROTOCOL }, (id) => {
      if (id === null && isAllowedConn(conn)) attachChannel(conn, mux)
    })
    conn.once('close', () => {
      paired.delete(conn)
      const st = channels.get(conn)
      if (st) finishChannel(st)
    })
  }

  for (const conn of peerConnections()) pair(conn)
  connListeners.add(pair)

  function ensureChannel(conn, timeoutMs) {
    if (closed || conn.destroyed) return Promise.resolve(null)
    let state = channels.get(conn)
    if (!state || state.closed) {
      const mux = paired.get(conn) || muxFor(conn)
      state = mux ? attachChannel(conn, mux) : null
    }
    if (!state || state.closed) return Promise.resolve(null)
    if (state.opened) return Promise.resolve(state)
    return new Promise((resolve) => {
      let done = false
      const settle = (val) => {
        if (done) return
        done = true
        clearTimeout(timer)
        const idx = state.openWaiters.indexOf(settle)
        if (idx >= 0) state.openWaiters.splice(idx, 1)
        resolve(val)
      }
      const timer = setTimeout(() => settle(null), timeoutMs)
      timer.unref?.()
      state.openWaiters.push(settle)
    })
  }

  async function requestPeer(conn, kind, key, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    const state = await ensureChannel(conn, timeoutMs)
    const left = deadline - Date.now()
    if (!state || state.closed || closed || left <= 0) return null
    const reqId = state.seq
    state.seq = state.seq >= 0xffffffff ? 1 : state.seq + 1
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        state.pending.delete(reqId)
        resolve(null)
      }, left)
      timer.unref?.()
      state.pending.set(reqId, { resolve, timer })
      try {
        state.reqMsg.send(encodeMetaReq(reqId, kind, key))
      } catch (err) {
        logger.debug('meta-peer requestPeer send failed:', err?.message || err)
        state.pending.delete(reqId)
        clearTimeout(timer)
        resolve(null)
      }
    })
  }

  async function queryWave(batch, kind, key, timeoutMs, validate) {
    return new Promise((resolve) => {
      let settled = false
      let remaining = batch.length
      const doneOne = (val) => {
        if (settled) return
        if (val) {
          settled = true
          resolve(val)
          return
        }
        if (--remaining <= 0) {
          settled = true
          resolve(null)
        }
      }
      for (const conn of batch) {
        const peerHex = hexOf(conn)
        requestPeer(conn, kind, key, timeoutMs).then(
          (res) => {
            if (settled) return
            doneOne(res && res.status === STATUS_OK ? validate(res, peerHex) : null)
          },
          (err) => {
            logger.debug('meta-peer queryWave peer failed:', err?.message || err)
            doneOne(null)
          }
        )
      }
    })
  }

  async function queryPeers(kind, key, timeoutMs, validate, waveSize = MAX_QUERY_PEERS) {
    if (closed) return null
    const candidates = []
    const seen = new Set()
    for (const conn of peerConnections()) {
      if (!conn || conn.destroyed || !isAllowedConn(conn)) continue
      const hex = hexOf(conn)
      if (hex && seen.has(hex)) continue
      if (hex) seen.add(hex)
      candidates.push(conn)
      if (candidates.length >= MAX_QUERY_PEERS) break
    }
    if (candidates.length === 0) return null
    const step = Math.max(1, waveSize)
    for (let i = 0; i < candidates.length; i += step) {
      const hit = await queryWave(candidates.slice(i, i + step), kind, key, timeoutMs, validate)
      if (hit || closed) return hit
    }
    return null
  }

  function getCachedRecord(prefix, id) {
    const cid = canonicalMetaId(id)
    if (!cid) return null
    const hit = lru.get(`${prefix}/${cid}`)
    if (!hit) return null
    counters.cacheHits++
    return { ...hit }
  }

  function invalidateRecord(id) {
    const cid = canonicalMetaId(id)
    if (!cid) return
    lru.delete(`card/${cid}`)
    lru.delete(`detail/${cid}`)
  }

  async function queryRecord(kind, prefix, id, decode) {
    const cid = canonicalMetaId(id)
    if (!cid) return null
    const cacheKey = `${prefix}/${cid}`
    const hit = lru.get(cacheKey)
    if (hit) {
      counters.cacheHits++
      return { ...hit }
    }
    return queryPeers(kind, cid, CARD_TIMEOUT_MS, (res, peerHex) => {
      try {
        const dec = decode(res.payload)
        if (dec.id !== cid) {
          counters.rejectedCorrupt++
          return null
        }
        const out = { ...dec, source: peerTag(peerHex) }
        lru.set(cacheKey, out)
        counters.peerHits++
        return { ...out }
      } catch (err) {
        logger.debug('meta-peer decode record failed:', err?.message || err)
        counters.rejectedCorrupt++
        return null
      }
    })
  }

  const getCachedCard = (id) => getCachedRecord('card', id)
  const getCachedDetail = (id) => getCachedRecord('detail', id)
  const queryCard = (id) => queryRecord(KIND_CARD, 'card', id, decodeCard)
  const queryDetail = (id) => queryRecord(KIND_DETAIL, 'detail', id, decodeDetail)

  async function queryArt(hashHex) {
    const hash = String(hashHex || '')
      .trim()
      .toLowerCase()
    if (!str(hash, HEX64)) return null
    return queryPeers(
      KIND_ART,
      hash,
      ART_TIMEOUT_MS,
      (res, peerHex) => {
        const verified = verifyPeerArtPayload(res, hash)
        if (!verified) {
          counters.rejectedCorrupt++
          return null
        }
        const { bytes, mime, mimeCode, width, height } = verified
        artCache?.put(hash, bytes, { mimeCode, width, height })
        counters.peerHits++
        return { bytes, mime, width, height, hash, cached: false, source: peerTag(peerHex) }
      },
      3
    )
  }

  function stats() {
    let peers = 0
    for (const conn of paired.keys()) if (!conn.destroyed && isAllowedConn(conn)) peers++
    return { peers, ...counters }
  }

  function close() {
    if (closed) return
    closed = true
    connListeners.delete(pair)
    for (const mux of paired.values()) {
      try {
        mux.unpair({ protocol: META_QUERY_PROTOCOL })
      } catch (err) {
        logger.debug('meta-peer mux.unpair failed:', err?.message || err)
      }
    }
    paired.clear()
    for (const st of [...channels.values()]) {
      try {
        st.channel.close()
      } catch (err) {
        logger.debug('meta-peer channel close failed:', err?.message || err)
      }
      finishChannel(st)
    }
    channels.clear()
    lru.clear()
    limiter.clear()
    inflightArt.clear()
  }

  return {
    getCachedCard,
    getCachedDetail,
    invalidateRecord,
    queryCard,
    queryDetail,
    queryArt,
    ...peerSegments,
    stats,
    close
  }
}
