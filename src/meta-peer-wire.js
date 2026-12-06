import c from 'compact-encoding'
import b4a from 'b4a'
import { ART_MIMES, ART_MIME_CODES, MAX_ART_BYTES, artHashHex } from './meta-wire.js'
import { sniffArtHeader } from './meta-image.js'

export const META_QUERY_PROTOCOL = 'peartube/meta-query/v1'
export const META_QUERY_VER = 1
export const KIND_CARD = 1
export const KIND_DETAIL = 2
export const KIND_ART = 3
export const KIND_SEGMENTS = 4
export const STATUS_NOT_FOUND = 0
export const STATUS_OK = 1
export const STATUS_BUSY = 2
export const STATUS_BAD = 3

const MAX_REQ_BYTES = 512
const EMPTY_BUF = b4a.alloc(0)

export function encodeMetaReq(reqId, kind, key) {
  const s = c.state()
  c.uint8.preencode(s, META_QUERY_VER)
  c.uint32.preencode(s, reqId)
  c.uint8.preencode(s, kind)
  c.utf8.preencode(s, key)
  s.buffer = b4a.alloc(s.end)
  c.uint8.encode(s, META_QUERY_VER)
  c.uint32.encode(s, reqId)
  c.uint8.encode(s, kind)
  c.utf8.encode(s, key)
  return s.buffer
}

export function decodeMetaReq(buf) {
  if (!b4a.isBuffer(buf) || buf.byteLength < 7 || buf.byteLength > MAX_REQ_BYTES) return null
  try {
    const s = { start: 0, end: buf.byteLength, buffer: buf }
    const ver = c.uint8.decode(s)
    if (ver !== META_QUERY_VER) return null
    const reqId = c.uint32.decode(s)
    const kind = c.uint8.decode(s)
    const key = c.utf8.decode(s)
    return s.start === s.end ? { ver, reqId, kind, key } : null
  } catch (err) {
    void err
    return null
  }
}

export function encodeMetaRes({
  reqId,
  status,
  mime = 0,
  width = 0,
  height = 0,
  payload = EMPTY_BUF
}) {
  const data = b4a.isBuffer(payload) ? payload : EMPTY_BUF
  const s = c.state()
  c.uint8.preencode(s, META_QUERY_VER)
  c.uint32.preencode(s, reqId)
  c.uint8.preencode(s, status)
  c.uint8.preencode(s, mime)
  c.uint16.preencode(s, width)
  c.uint16.preencode(s, height)
  c.buffer.preencode(s, data)
  s.buffer = b4a.alloc(s.end)
  c.uint8.encode(s, META_QUERY_VER)
  c.uint32.encode(s, reqId)
  c.uint8.encode(s, status)
  c.uint8.encode(s, mime)
  c.uint16.encode(s, width)
  c.uint16.encode(s, height)
  c.buffer.encode(s, data)
  return s.buffer
}

export function decodeMetaRes(buf) {
  if (!b4a.isBuffer(buf) || buf.byteLength < 12) return null
  try {
    const s = { start: 0, end: buf.byteLength, buffer: buf }
    const ver = c.uint8.decode(s)
    if (ver !== META_QUERY_VER) return null
    const reqId = c.uint32.decode(s)
    const status = c.uint8.decode(s)
    const mime = c.uint8.decode(s)
    const width = c.uint16.decode(s)
    const height = c.uint16.decode(s)
    const payload = c.buffer.decode(s)
    return s.start === s.end ? { ver, reqId, status, mime, width, height, payload } : null
  } catch (err) {
    void err
    return null
  }
}

export function peekReqId(buf) {
  if (!b4a.isBuffer(buf) || buf.byteLength < 5 || buf[0] !== META_QUERY_VER) return null
  try {
    return c.uint32.decode({ start: 1, end: 5, buffer: buf })
  } catch (err) {
    void err
    return null
  }
}

export function createLru(max, ttlMs) {
  const map = new Map()
  return {
    get(key) {
      const rec = map.get(key)
      if (!rec) return null
      if (Date.now() > rec.exp) {
        map.delete(key)
        return null
      }
      map.delete(key)
      map.set(key, rec)
      return rec.value
    },
    set(key, value) {
      map.delete(key)
      while (map.size >= max) map.delete(map.keys().next().value)
      map.set(key, { value, exp: Date.now() + ttlMs })
    },
    delete(key) {
      map.delete(key)
    },
    clear() {
      map.clear()
    }
  }
}

export function verifyPeerArtPayload(res, expectedHash) {
  if (!res.payload || res.payload.byteLength === 0 || res.payload.byteLength > MAX_ART_BYTES) {
    return null
  }
  let actual = ''
  try {
    actual = artHashHex(res.payload)
  } catch (err) {
    void err
  }
  if (actual !== expectedHash) return null
  const sniffed = sniffArtHeader(res.payload)
  const mime = sniffed ? sniffed.mime : ART_MIMES[res.mime]
  const mimeCode = mime ? ART_MIME_CODES[mime] || 0 : 0
  if (!mime || !mimeCode) return null
  return {
    bytes: res.payload,
    mime,
    mimeCode,
    width: sniffed ? sniffed.width : res.width,
    height: sniffed ? sniffed.height : res.height
  }
}

export function createPeerRateLimiter({ windowMs, perPeerLimit, nodeLimit }) {
  const peerStamps = new Map()
  const nodeStamps = []
  return {
    allow(peerKey) {
      const now = Date.now()
      let stamps = peerStamps.get(peerKey)
      if (!stamps) {
        if (peerStamps.size >= 256) peerStamps.delete(peerStamps.keys().next().value)
        stamps = []
        peerStamps.set(peerKey, stamps)
      }
      while (stamps.length && now - stamps[0] > windowMs) stamps.shift()
      while (nodeStamps.length && now - nodeStamps[0] > windowMs) nodeStamps.shift()
      if (stamps.length >= perPeerLimit || nodeStamps.length >= nodeLimit) return false
      stamps.push(now)
      nodeStamps.push(now)
      return true
    },
    clear() {
      peerStamps.clear()
      nodeStamps.length = 0
    }
  }
}
