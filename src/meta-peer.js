import Hypercore from 'hypercore'
import c from 'compact-encoding'
import b4a from 'b4a'
import { guardedFrame } from './guarded-frame.js'
import { HEX64, str } from './protocol.js'
import {
  ART_MIMES, ART_MIME_CODES, MAX_ART_BYTES,
  artHashHex, canonicalMetaId, decodeCard, decodeDetail, encodeCard, encodeDetail
} from './meta-wire.js'
import { sniffArtHeader } from './meta-image.js'

export const META_QUERY_PROTOCOL = 'peartube/meta-query/v1'
export const META_QUERY_VER = 1
export const KIND_CARD = 1
export const KIND_DETAIL = 2
export const KIND_ART = 3
export const STATUS_NOT_FOUND = 0
export const STATUS_OK = 1
export const STATUS_BUSY = 2
export const STATUS_BAD = 3

const MAX_REQ_BYTES = 512, MAX_REQ_WIRE_BYTES = 4096, MAX_RES_WIRE_BYTES = MAX_ART_BYTES + 1024
const WINDOW_MS = 10_000, PER_PEER_LIMIT = 30, NODE_LIMIT = 120, MAX_INFLIGHT_ART = 4
const MAX_QUERY_PEERS = 12, CARD_TIMEOUT_MS = 3_000, ART_TIMEOUT_MS = 8_000
const LRU_MAX = 512, LRU_TTL_MS = 5 * 60_000, EMPTY_BUF = b4a.alloc(0)

const hexOf = conn => (conn?.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : '')
const peerTag = hex => `peer:${(hex || 'unknown').slice(0, 12)}`

export function encodeMetaReq (reqId, kind, key) {
  const s = c.state()
  c.uint8.preencode(s, META_QUERY_VER); c.uint32.preencode(s, reqId)
  c.uint8.preencode(s, kind); c.utf8.preencode(s, key)
  s.buffer = b4a.alloc(s.end)
  c.uint8.encode(s, META_QUERY_VER); c.uint32.encode(s, reqId)
  c.uint8.encode(s, kind); c.utf8.encode(s, key)
  return s.buffer
}

export function decodeMetaReq (buf) {
  if (!b4a.isBuffer(buf) || buf.byteLength < 7 || buf.byteLength > MAX_REQ_BYTES) return null
  try {
    const s = { start: 0, end: buf.byteLength, buffer: buf }
    const ver = c.uint8.decode(s)
    if (ver !== META_QUERY_VER) return null
    const reqId = c.uint32.decode(s), kind = c.uint8.decode(s), key = c.utf8.decode(s)
    return s.start === s.end ? { ver, reqId, kind, key } : null
  } catch (err) { void err; return null }
}

export function encodeMetaRes ({ reqId, status, mime = 0, width = 0, height = 0, payload = EMPTY_BUF }) {
  const data = b4a.isBuffer(payload) ? payload : EMPTY_BUF
  const s = c.state()
  c.uint8.preencode(s, META_QUERY_VER); c.uint32.preencode(s, reqId); c.uint8.preencode(s, status)
  c.uint8.preencode(s, mime); c.uint16.preencode(s, width); c.uint16.preencode(s, height); c.buffer.preencode(s, data)
  s.buffer = b4a.alloc(s.end)
  c.uint8.encode(s, META_QUERY_VER); c.uint32.encode(s, reqId); c.uint8.encode(s, status)
  c.uint8.encode(s, mime); c.uint16.encode(s, width); c.uint16.encode(s, height); c.buffer.encode(s, data)
  return s.buffer
}

export function decodeMetaRes (buf) {
  if (!b4a.isBuffer(buf) || buf.byteLength < 12) return null
  try {
    const s = { start: 0, end: buf.byteLength, buffer: buf }
    const ver = c.uint8.decode(s)
    if (ver !== META_QUERY_VER) return null
    const reqId = c.uint32.decode(s), status = c.uint8.decode(s), mime = c.uint8.decode(s)
    const width = c.uint16.decode(s), height = c.uint16.decode(s), payload = c.buffer.decode(s)
    return s.start === s.end ? { ver, reqId, status, mime, width, height, payload } : null
  } catch (err) { void err; return null }
}

function peekReqId (buf) {
  if (!b4a.isBuffer(buf) || buf.byteLength < 5 || buf[0] !== META_QUERY_VER) return null
  try { return c.uint32.decode({ start: 1, end: 5, buffer: buf }) } catch (err) { void err; return null }
}

function createLru (max, ttlMs) {
  const map = new Map()
  return {
    get (key) {
      const rec = map.get(key)
      if (!rec) return null
      if (Date.now() > rec.exp) { map.delete(key); return null }
      map.delete(key); map.set(key, rec)
      return rec.value
    },
    set (key, value) {
      map.delete(key)
      while (map.size >= max) map.delete(map.keys().next().value)
      map.set(key, { value, exp: Date.now() + ttlMs })
    },
    clear () { map.clear() }
  }
}

export function createMetaPeerMesh ({ peerConnections, connListeners, localGetCard, localGetDetail, localGetArt, artCache, allowConn = null }) {
  let closed = false, requestsServed = 0, cacheHits = 0, peerHits = 0, rejectedCorrupt = 0
  const paired = new Map(), channels = new Map(), peerStamps = new Map(), inflightArt = new Map()
  const nodeStamps = [], lru = createLru(LRU_MAX, LRU_TTL_MS)
  const isAllowedConn = conn => !allowConn || Boolean(allowConn(conn))

  function allowRequest (peerKey) {
    const now = Date.now()
    let stamps = peerStamps.get(peerKey)
    if (!stamps) {
      if (peerStamps.size >= 256) peerStamps.delete(peerStamps.keys().next().value)
      stamps = []
      peerStamps.set(peerKey, stamps)
    }
    while (stamps.length && now - stamps[0] > WINDOW_MS) stamps.shift()
    while (nodeStamps.length && now - nodeStamps[0] > WINDOW_MS) nodeStamps.shift()
    if (stamps.length >= PER_PEER_LIMIT || nodeStamps.length >= NODE_LIMIT) return false
    stamps.push(now); nodeStamps.push(now)
    return true
  }

  function sendRes (state, fields) {
    if (closed || state.closed || state.conn.destroyed) return
    try { state.resMsg.send(encodeMetaRes(fields)) } catch (err) { void err }
  }

  async function serveCardOrDetail (state, req) {
    const cid = canonicalMetaId(req.key)
    if (!cid) { sendRes(state, { reqId: req.reqId, status: STATUS_BAD }); return }
    const val = req.kind === KIND_CARD ? await localGetCard(cid) : await localGetDetail(cid)
    if (!val) { sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND }); return }
    const payload = req.kind === KIND_CARD ? encodeCard(val) : encodeDetail(val)
    requestsServed++
    sendRes(state, { reqId: req.reqId, status: STATUS_OK, payload })
  }

  async function serveArt (state, req, peerKey) {
    const hash = req.key.trim().toLowerCase()
    if (!str(hash, HEX64)) { sendRes(state, { reqId: req.reqId, status: STATUS_BAD }); return }
    const cur = inflightArt.get(peerKey) || 0
    if (cur >= MAX_INFLIGHT_ART) { sendRes(state, { reqId: req.reqId, status: STATUS_BUSY }); return }
    inflightArt.set(peerKey, cur + 1)
    try {
      const art = await localGetArt(hash)
      const mime = art ? (ART_MIME_CODES[art.mime] || 0) : 0
      if (!art?.bytes || art.bytes.byteLength === 0 || art.bytes.byteLength > MAX_ART_BYTES || !mime) {
        sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND }); return
      }
      requestsServed++
      sendRes(state, { reqId: req.reqId, status: STATUS_OK, mime, width: art.width || 0, height: art.height || 0, payload: art.bytes })
    } finally {
      const left = (inflightArt.get(peerKey) || 1) - 1
      if (left <= 0) inflightArt.delete(peerKey)
      else inflightArt.set(peerKey, left)
    }
  }

  function handleReq (state, buf) {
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
    else { sendRes(state, { reqId: req.reqId, status: STATUS_BAD }); return }
    work.catch(err => { void err; sendRes(state, { reqId: req.reqId, status: STATUS_NOT_FOUND }) })
  }

  function handleRes (state, buf) {
    if (closed || state.closed || !b4a.isBuffer(buf)) return
    const res = decodeMetaRes(buf)
    if (!res) return
    const pending = state.pending.get(res.reqId)
    if (!pending) return
    state.pending.delete(res.reqId)
    clearTimeout(pending.timer)
    pending.resolve(res)
  }

  function finishChannel (state) {
    if (state.closed) return
    state.closed = true
    if (channels.get(state.conn) === state) channels.delete(state.conn)
    for (const waiter of state.openWaiters.splice(0)) waiter(null)
    for (const p of state.pending.values()) { clearTimeout(p.timer); p.resolve(null) }
    state.pending.clear()
  }

  function attachChannel (conn, mux) {
    if (closed || conn.destroyed) return null
    const existing = channels.get(conn)
    if (existing && !existing.closed) return existing
    if (mux.opened({ protocol: META_QUERY_PROTOCOL })) return null
    const state = {
      conn, peerHex: hexOf(conn), channel: null, reqMsg: null, resMsg: null,
      opened: false, closed: false, openWaiters: [], pending: new Map(), seq: 1
    }
    const ch = mux.createChannel({
      protocol: META_QUERY_PROTOCOL,
      id: null,
      onopen () { state.opened = true; for (const fn of state.openWaiters.splice(0)) fn(state) },
      onclose () { finishChannel(state) }
    })
    if (!ch) return null
    state.channel = ch
    state.reqMsg = ch.addMessage({ encoding: guardedFrame(c.buffer, MAX_REQ_WIRE_BYTES), onmessage: buf => handleReq(state, buf) })
    state.resMsg = ch.addMessage({ encoding: guardedFrame(c.buffer, MAX_RES_WIRE_BYTES), onmessage: buf => handleRes(state, buf) })
    channels.set(conn, state)
    try { ch.open() } catch (err) { void err; finishChannel(state); return null }
    return state
  }

  function pair (conn) {
    if (closed || !conn || conn.destroyed || paired.has(conn)) return
    let mux = null
    try { mux = Hypercore.getProtocolMuxer(conn) } catch (err) { void err; return }
    if (!mux) return
    paired.set(conn, mux)
    mux.pair({ protocol: META_QUERY_PROTOCOL }, id => { if (id === null && isAllowedConn(conn)) attachChannel(conn, mux) })
    conn.once('close', () => {
      paired.delete(conn)
      const st = channels.get(conn)
      if (st) finishChannel(st)
    })
  }

  for (const conn of peerConnections()) pair(conn)
  connListeners.add(pair)

  function ensureChannel (conn, timeoutMs) {
    if (closed || conn.destroyed) return Promise.resolve(null)
    let state = channels.get(conn)
    if (!state || state.closed) {
      let mux = paired.get(conn)
      if (!mux) { try { mux = Hypercore.getProtocolMuxer(conn) } catch (err) { void err; return Promise.resolve(null) } }
      state = mux ? attachChannel(conn, mux) : null
    }
    if (!state || state.closed) return Promise.resolve(null)
    if (state.opened) return Promise.resolve(state)
    return new Promise(resolve => {
      let done = false
      const settle = val => {
        if (done) return
        done = true; clearTimeout(timer)
        const idx = state.openWaiters.indexOf(settle)
        if (idx >= 0) state.openWaiters.splice(idx, 1)
        resolve(val)
      }
      const timer = setTimeout(() => settle(null), timeoutMs)
      timer.unref?.()
      state.openWaiters.push(settle)
    })
  }

  async function requestPeer (conn, kind, key, timeoutMs) {
    const deadline = Date.now() + timeoutMs
    const state = await ensureChannel(conn, timeoutMs)
    const left = deadline - Date.now()
    if (!state || state.closed || closed || left <= 0) return null
    const reqId = state.seq
    state.seq = state.seq >= 0xffffffff ? 1 : state.seq + 1
    return new Promise(resolve => {
      const timer = setTimeout(() => { state.pending.delete(reqId); resolve(null) }, left)
      timer.unref?.()
      state.pending.set(reqId, { resolve, timer })
      try { state.reqMsg.send(encodeMetaReq(reqId, kind, key)) } catch (err) {
        void err; state.pending.delete(reqId); clearTimeout(timer); resolve(null)
      }
    })
  }

  async function queryWave (batch, kind, key, timeoutMs, validate) {
    return new Promise(resolve => {
      let settled = false
      let remaining = batch.length
      const doneOne = val => {
        if (settled) return
        if (val) { settled = true; resolve(val); return }
        if (--remaining <= 0) { settled = true; resolve(null) }
      }
      for (const conn of batch) {
        const peerHex = hexOf(conn)
        requestPeer(conn, kind, key, timeoutMs).then(res => {
          if (settled) return
          doneOne(res && res.status === STATUS_OK ? validate(res, peerHex) : null)
        }, err => { void err; doneOne(null) })
      }
    })
  }

  async function queryPeers (kind, key, timeoutMs, validate, waveSize = MAX_QUERY_PEERS) {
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

  async function queryRecord (kind, prefix, id, decode) {
    const cid = canonicalMetaId(id)
    if (!cid) return null
    const cacheKey = `${prefix}/${cid}`
    const hit = lru.get(cacheKey)
    if (hit) { cacheHits++; return { ...hit } }
    return queryPeers(kind, cid, CARD_TIMEOUT_MS, (res, peerHex) => {
      try {
        const dec = decode(res.payload)
        if (dec.id !== cid) { rejectedCorrupt++; return null }
        const out = { ...dec, source: peerTag(peerHex) }
        lru.set(cacheKey, out)
        peerHits++
        return { ...out }
      } catch (err) { void err; rejectedCorrupt++; return null }
    })
  }

  const queryCard = id => queryRecord(KIND_CARD, 'card', id, decodeCard)
  const queryDetail = id => queryRecord(KIND_DETAIL, 'detail', id, decodeDetail)

  async function queryArt (hashHex) {
    const hash = String(hashHex || '').trim().toLowerCase()
    if (!str(hash, HEX64)) return null
    return queryPeers(KIND_ART, hash, ART_TIMEOUT_MS, (res, peerHex) => {
      if (!res.payload || res.payload.byteLength === 0 || res.payload.byteLength > MAX_ART_BYTES) {
        rejectedCorrupt++; return null
      }
      let actual = ''
      try { actual = artHashHex(res.payload) } catch (err) { void err }
      if (actual !== hash) { rejectedCorrupt++; return null }
      const sniffed = sniffArtHeader(res.payload)
      const mime = sniffed ? sniffed.mime : ART_MIMES[res.mime]
      const mimeCode = mime ? (ART_MIME_CODES[mime] || 0) : 0
      if (!mime || !mimeCode) { rejectedCorrupt++; return null }
      const width = sniffed ? sniffed.width : res.width
      const height = sniffed ? sniffed.height : res.height
      artCache?.put(hash, res.payload, { mimeCode, width, height })
      peerHits++
      return { bytes: res.payload, mime, width, height, hash, cached: false, source: peerTag(peerHex) }
    }, 3)
  }

  function stats () {
    let peers = 0
    for (const conn of paired.keys()) if (!conn.destroyed && isAllowedConn(conn)) peers++
    return { peers, requestsServed, cacheHits, peerHits, rejectedCorrupt }
  }

  function close () {
    if (closed) return
    closed = true
    connListeners.delete(pair)
    for (const mux of paired.values()) { try { mux.unpair({ protocol: META_QUERY_PROTOCOL }) } catch (err) { void err } }
    paired.clear()
    for (const st of [...channels.values()]) { try { st.channel.close() } catch (err) { void err }; finishChannel(st) }
    channels.clear(); lru.clear(); peerStamps.clear(); nodeStamps.length = 0; inflightArt.clear()
  }

  return { queryCard, queryDetail, queryArt, stats, close }
}
