import { createHash, randomBytes } from 'node:crypto'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createConnection, createServer as createTcpServer } from 'node:net'

const PROTOCOL_STR = 'BitTorrent protocol'
const METADATA_CHUNK_SIZE = 16384
const MAX_BLOCK_REQUEST = 131072
const DEFAULT_BLOCK_SIZE = 16384

// ---------------------------------------------------------------------------
// Bencode codec
// ---------------------------------------------------------------------------

export function bencodeEncode (val) {
  if (Buffer.isBuffer(val)) {
    return Buffer.concat([Buffer.from(`${val.length}:`, 'ascii'), val])
  }
  if (val instanceof Uint8Array) {
    const b = Buffer.from(val.buffer, val.byteOffset, val.byteLength)
    return Buffer.concat([Buffer.from(`${b.length}:`, 'ascii'), b])
  }
  if (typeof val === 'string') {
    const b = Buffer.from(val, 'utf8')
    return Buffer.concat([Buffer.from(`${b.length}:`, 'ascii'), b])
  }
  if (typeof val === 'number') {
    if (!Number.isSafeInteger(val)) throw new TypeError(`Bencode requires safe integer, got ${val}`)
    return Buffer.from(`i${val}e`, 'ascii')
  }
  if (Array.isArray(val)) {
    return Buffer.concat([Buffer.from('l', 'ascii'), ...val.map(bencodeEncode), Buffer.from('e', 'ascii')])
  }
  if (val && typeof val === 'object') {
    const keys = Object.keys(val)
      .filter(k => val[k] !== undefined)
      .sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')))
    const parts = [Buffer.from('d', 'ascii')]
    for (const k of keys) {
      parts.push(bencodeEncode(k))
      parts.push(bencodeEncode(val[k]))
    }
    parts.push(Buffer.from('e', 'ascii'))
    return Buffer.concat(parts)
  }
  throw new TypeError(`Unsupported bencode type: ${typeof val}`)
}

function decodeInt (buf, pos) {
  const end = buf.indexOf(0x65, pos + 1) // 'e'
  if (end === -1) throw new Error('Unterminated bencode integer')
  const raw = buf.subarray(pos + 1, end).toString('ascii')
  if (!/^-?(?:0|[1-9]\d*)$/.test(raw) || raw === '-0') {
    throw new Error(`Invalid bencode integer: ${raw}`)
  }
  const num = Number(raw)
  if (!Number.isSafeInteger(num)) throw new Error(`Bencode integer out of safe range: ${raw}`)
  return { value: num, nextPos: end + 1 }
}

function decodeBytes (buf, pos) {
  const colon = buf.indexOf(0x3a, pos) // ':'
  if (colon === -1) throw new Error('Malformed bencode byte-string length')
  const lenStr = buf.subarray(pos, colon).toString('ascii')
  if (!/^(?:0|[1-9]\d*)$/.test(lenStr)) throw new Error(`Invalid byte-string length: ${lenStr}`)
  const len = Number(lenStr)
  const start = colon + 1
  if (start + len > buf.length) throw new Error('Truncated bencode byte-string')
  return { value: Buffer.from(buf.subarray(start, start + len)), nextPos: start + len }
}

function decodeList (buf, pos) {
  const items = []
  let cur = pos + 1
  while (cur < buf.length && buf[cur] !== 0x65) {
    const item = decodeAt(buf, cur)
    items.push(item.value)
    cur = item.nextPos
  }
  if (cur >= buf.length || buf[cur] !== 0x65) throw new Error('Unterminated bencode list')
  return { value: items, nextPos: cur + 1 }
}

function decodeDict (buf, pos) {
  const obj = {}
  let cur = pos + 1
  while (cur < buf.length && buf[cur] !== 0x65) {
    const keyRes = decodeBytes(buf, cur)
    const valRes = decodeAt(buf, keyRes.nextPos)
    obj[keyRes.value.toString('utf8')] = valRes.value
    cur = valRes.nextPos
  }
  if (cur >= buf.length || buf[cur] !== 0x65) throw new Error('Unterminated bencode dict')
  return { value: obj, nextPos: cur + 1 }
}

function decodeAt (buf, pos) {
  if (pos >= buf.length) throw new Error('Unexpected end of bencode input')
  const ch = buf[pos]
  if (ch === 0x69) return decodeInt(buf, pos)
  if (ch === 0x6c) return decodeList(buf, pos)
  if (ch === 0x64) return decodeDict(buf, pos)
  if (ch >= 0x30 && ch <= 0x39) return decodeBytes(buf, pos)
  throw new Error(`Unexpected bencode tag 0x${ch.toString(16)} at offset ${pos}`)
}

export function bencodeDecodePrefix (input, offset = 0) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  if (offset < 0 || offset >= buf.length) throw new Error(`Invalid bencode offset ${offset}`)
  const res = decodeAt(buf, offset)
  return { value: res.value, bytesRead: res.nextPos - offset }
}

export function bencodeDecode (input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  const { value, bytesRead } = bencodeDecodePrefix(buf, 0)
  if (bytesRead !== buf.length) {
    throw new Error(`Trailing bencode bytes: parsed ${bytesRead} of ${buf.length}`)
  }
  return value
}

// ---------------------------------------------------------------------------
// Synthetic media builders (valid container headers + verifiable pattern)
// ---------------------------------------------------------------------------

function wordAt (wordIdx, seed) {
  let x = (wordIdx ^ Math.imul(seed | 0, 0x9e3779b1)) >>> 0
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0
  return (x ^ (x >>> 16)) >>> 0
}

function fillPattern (buf, startOffset, seed) {
  let pos = startOffset
  while (pos < buf.length && (pos & 3) !== 0) {
    const w = wordAt(pos >>> 2, seed)
    buf[pos] = (w >>> ((pos & 3) * 8)) & 0xff
    pos++
  }
  while (pos + 4 <= buf.length) {
    buf.writeUInt32LE(wordAt(pos >>> 2, seed), pos)
    pos += 4
  }
  while (pos < buf.length) {
    const w = wordAt(pos >>> 2, seed)
    buf[pos] = (w >>> ((pos & 3) * 8)) & 0xff
    pos++
  }
}

function ebmlIdBytes (id) {
  if (id <= 0xff) return Buffer.from([id])
  if (id <= 0xffff) return Buffer.from([(id >>> 8) & 0xff, id & 0xff])
  if (id <= 0xffffff) return Buffer.from([(id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff])
  return Buffer.from([(id >>> 24) & 0xff, (id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff])
}

function ebmlVintLen (size) {
  if (size < 0x7f) return Buffer.from([0x80 | size])
  if (size < 0x3fff) return Buffer.from([0x40 | ((size >>> 8) & 0x3f), size & 0xff])
  if (size < 0x1fffff) return Buffer.from([0x20 | ((size >>> 16) & 0x1f), (size >>> 8) & 0xff, size & 0xff])
  return ebmlVint8(size)
}

function ebmlVint8 (size) {
  const b = Buffer.alloc(8)
  const big = BigInt(size)
  b[0] = 0x01
  for (let i = 7; i >= 1; i--) {
    b[i] = Number((big >> BigInt((7 - i) * 8)) & 0xffn)
  }
  return b
}

function ebmlEl (id, body) {
  return Buffer.concat([ebmlIdBytes(id), ebmlVintLen(body.length), body])
}

function ebmlUint (id, num) {
  if (num === 0) return ebmlEl(id, Buffer.from([0]))
  const bytes = []
  let v = num
  while (v > 0) {
    bytes.unshift(v & 0xff)
    v = Math.floor(v / 256)
  }
  return ebmlEl(id, Buffer.from(bytes))
}

function ebmlFloat64 (id, num) {
  const b = Buffer.alloc(8)
  b.writeDoubleBE(num, 0)
  return ebmlEl(id, b)
}

export function buildSyntheticMkv (sizeBytes, seed = 1) {
  const ebmlHeader = ebmlEl(0x1a45dfa3, Buffer.concat([
    ebmlUint(0x4286, 1),
    ebmlUint(0x42f7, 1),
    ebmlUint(0x42f2, 4),
    ebmlUint(0x42f3, 8),
    ebmlEl(0x4282, Buffer.from('matroska', 'ascii')),
    ebmlUint(0x4287, 4),
    ebmlUint(0x4285, 2)
  ]))

  const infoEl = ebmlEl(0x1549a966, Buffer.concat([
    ebmlUint(0x2ad7b1, 1_000_000),
    ebmlFloat64(0x4489, 120_000)
  ]))

  const videoTrack = ebmlEl(0xae, Buffer.concat([
    ebmlUint(0xd7, 1),
    ebmlUint(0x73c5, 1),
    ebmlUint(0x83, 1),
    ebmlEl(0x86, Buffer.from('V_MPEG4/ISO/AVC', 'ascii')),
    ebmlEl(0xe0, Buffer.concat([ebmlUint(0xb0, 1920), ebmlUint(0xba, 1080)]))
  ]))

  const audioTrack = ebmlEl(0xae, Buffer.concat([
    ebmlUint(0xd7, 2),
    ebmlUint(0x73c5, 2),
    ebmlUint(0x83, 2),
    ebmlEl(0x86, Buffer.from('A_AAC', 'ascii')),
    ebmlEl(0xe1, ebmlUint(0x9f, 2))
  ]))

  const tracksEl = ebmlEl(0x1654ae6b, Buffer.concat([videoTrack, audioTrack]))
  const timecodeEl = ebmlUint(0xe7, 0)
  const segId = ebmlIdBytes(0x18538067)
  const clusterId = ebmlIdBytes(0x1f43b675)
  const headerTotal = ebmlHeader.length + segId.length + 8 + infoEl.length + tracksEl.length + clusterId.length + 8 + timecodeEl.length

  if (!Number.isInteger(sizeBytes) || sizeBytes < headerTotal) {
    throw new Error(`MKV sizeBytes (${sizeBytes}) must be >= ${headerTotal}`)
  }

  const out = Buffer.alloc(sizeBytes)
  const segDataOffset = ebmlHeader.length + segId.length + 8
  const clusterStart = segDataOffset + infoEl.length + tracksEl.length
  const clusterDataOffset = clusterStart + clusterId.length + 8

  const prefix = Buffer.concat([
    ebmlHeader,
    segId,
    ebmlVint8(sizeBytes - segDataOffset),
    infoEl,
    tracksEl,
    clusterId,
    ebmlVint8(sizeBytes - clusterDataOffset),
    timecodeEl
  ])
  prefix.copy(out, 0)
  fillPattern(out, prefix.length, seed)
  return out
}

function mp4Box (type, payload) {
  const hdr = Buffer.alloc(8)
  hdr.writeUInt32BE(8 + payload.length, 0)
  hdr.write(type, 4, 4, 'ascii')
  return Buffer.concat([hdr, payload])
}

function mp4FullBox (type, version, flags, body) {
  const vf = Buffer.alloc(4)
  vf[0] = version & 0xff
  vf[1] = (flags >>> 16) & 0xff
  vf[2] = (flags >>> 8) & 0xff
  vf[3] = flags & 0xff
  return mp4Box(type, Buffer.concat([vf, body]))
}

function buildMp4Mvhd () {
  const b = Buffer.alloc(96)
  b.writeUInt32BE(1000, 8)
  b.writeUInt32BE(120_000, 12)
  b.writeUInt32BE(0x00010000, 16)
  b.writeUInt16BE(0x0100, 20)
  b.writeUInt32BE(0x00010000, 32)
  b.writeUInt32BE(0x00010000, 48)
  b.writeUInt32BE(0x40000000, 64)
  b.writeUInt32BE(2, 92)
  return mp4FullBox('mvhd', 0, 0, b)
}

function buildMp4Tkhd () {
  const b = Buffer.alloc(80)
  b.writeUInt32BE(1, 8)
  b.writeUInt32BE(120_000, 16)
  b.writeUInt32BE(0x00010000, 36)
  b.writeUInt32BE(0x00010000, 52)
  b.writeUInt32BE(0x40000000, 68)
  b.writeUInt32BE(1920 << 16, 72)
  b.writeUInt32BE(1080 << 16, 76)
  return mp4FullBox('tkhd', 0, 3, b)
}

function buildMp4Stbl () {
  const sampleEntry = Buffer.alloc(78)
  sampleEntry.writeUInt16BE(1, 6)
  sampleEntry.writeUInt16BE(1920, 24)
  sampleEntry.writeUInt16BE(1080, 26)
  sampleEntry.writeUInt32BE(0x00480000, 28)
  sampleEntry.writeUInt32BE(0x00480000, 32)
  sampleEntry.writeUInt16BE(1, 40)
  sampleEntry.writeUInt16BE(24, 74)
  sampleEntry.writeInt16BE(-1, 76)

  const avc1 = mp4Box('avc1', sampleEntry)
  const count = Buffer.alloc(4)
  count.writeUInt32BE(1, 0)
  const stsd = mp4FullBox('stsd', 0, 0, Buffer.concat([count, avc1]))
  const emptyCount = Buffer.alloc(4)
  const stszBody = Buffer.alloc(8)
  return mp4Box('stbl', Buffer.concat([
    stsd,
    mp4FullBox('stts', 0, 0, emptyCount),
    mp4FullBox('stsc', 0, 0, emptyCount),
    mp4FullBox('stsz', 0, 0, stszBody),
    mp4FullBox('stco', 0, 0, emptyCount)
  ]))
}

export function buildSyntheticMp4 (sizeBytes, seed = 1) {
  const ftypBody = Buffer.alloc(24)
  ftypBody.write('isom', 0, 4, 'ascii')
  ftypBody.writeUInt32BE(0x200, 4)
  ftypBody.write('isom', 8, 4, 'ascii')
  ftypBody.write('iso2', 12, 4, 'ascii')
  ftypBody.write('avc1', 16, 4, 'ascii')
  ftypBody.write('mp41', 20, 4, 'ascii')
  const ftyp = mp4Box('ftyp', ftypBody)

  const mdhdBody = Buffer.alloc(20)
  mdhdBody.writeUInt32BE(1000, 8)
  mdhdBody.writeUInt32BE(120_000, 12)
  mdhdBody.writeUInt16BE(0x55c4, 16)
  const mdhd = mp4FullBox('mdhd', 0, 0, mdhdBody)

  const hdlrBody = Buffer.alloc(21)
  hdlrBody.write('vide', 4, 4, 'ascii')
  hdlrBody.write('Video\0', 15, 6, 'ascii')
  const hdlr = mp4FullBox('hdlr', 0, 0, hdlrBody)

  const vmhd = mp4FullBox('vmhd', 0, 1, Buffer.alloc(8))
  const drefUrl = mp4FullBox('url ', 0, 1, Buffer.alloc(0))
  const drefCount = Buffer.alloc(4)
  drefCount.writeUInt32BE(1, 0)
  const dinf = mp4Box('dinf', mp4FullBox('dref', 0, 0, Buffer.concat([drefCount, drefUrl])))
  const minf = mp4Box('minf', Buffer.concat([vmhd, dinf, buildMp4Stbl()]))
  const mdia = mp4Box('mdia', Buffer.concat([mdhd, hdlr, minf]))
  const trak = mp4Box('trak', Buffer.concat([buildMp4Tkhd(), mdia]))
  const moov = mp4Box('moov', Buffer.concat([buildMp4Mvhd(), trak]))

  const mdatOffset = ftyp.length + moov.length
  const headerTotal = mdatOffset + 8
  if (!Number.isInteger(sizeBytes) || sizeBytes < headerTotal) {
    throw new Error(`MP4 sizeBytes (${sizeBytes}) must be >= ${headerTotal}`)
  }

  const out = Buffer.alloc(sizeBytes)
  const mdatHdr = Buffer.alloc(8)
  mdatHdr.writeUInt32BE(sizeBytes - mdatOffset, 0)
  mdatHdr.write('mdat', 4, 4, 'ascii')

  Buffer.concat([ftyp, moov, mdatHdr]).copy(out, 0)
  fillPattern(out, headerTotal, seed)
  return out
}

// ---------------------------------------------------------------------------
// Query encoding & wire helpers
// ---------------------------------------------------------------------------

function sha1 (buf) {
  return createHash('sha1').update(buf).digest()
}

function sha256Hex (buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function encodeRawPercent (buf) {
  let out = ''
  for (let i = 0; i < buf.length; i++) {
    out += '%' + buf[i].toString(16).padStart(2, '0')
  }
  return out
}

function decodeRawPercent (str) {
  const bytes = []
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (ch === '%' && i + 2 < str.length) {
      const hex = str.slice(i + 1, i + 3)
      if (/^[0-9a-fA-F]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16))
        i += 2
        continue
      }
    }
    bytes.push(str.charCodeAt(i) & 0xff)
  }
  return Buffer.from(bytes)
}

function parseRawQuery (rawUrl) {
  const qIdx = rawUrl.indexOf('?')
  const params = {}
  if (qIdx === -1) return params
  const qs = rawUrl.slice(qIdx + 1)
  for (const part of qs.split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    const key = eq === -1 ? part : part.slice(0, eq)
    const val = eq === -1 ? '' : part.slice(eq + 1)
    params[key] = decodeRawPercent(val)
  }
  return params
}

function buildHandshake (infoHashBuf, peerIdBuf) {
  const msg = Buffer.alloc(68)
  msg[0] = 19
  msg.write(PROTOCOL_STR, 1, 19, 'ascii')
  msg[25] = 0x10 // BEP 10 extended protocol
  infoHashBuf.copy(msg, 28)
  peerIdBuf.copy(msg, 48)
  return msg
}

function sendBtMessage (socket, id, payload = Buffer.alloc(0)) {
  const frame = Buffer.alloc(5 + payload.length)
  frame.writeUInt32BE(1 + payload.length, 0)
  frame[4] = id
  if (payload.length) payload.copy(frame, 5)
  socket.write(frame)
}

function sendExtended (socket, extId, payload) {
  const frame = Buffer.alloc(6 + payload.length)
  frame.writeUInt32BE(2 + payload.length, 0)
  frame[4] = 20
  frame[5] = extId
  payload.copy(frame, 6)
  socket.write(frame)
}

function encodeCompactPeers (entries) {
  const out = Buffer.alloc(entries.length * 6)
  for (let i = 0; i < entries.length; i++) {
    const octets = entries[i].ip.split('.').map(Number)
    const off = i * 6
    out[off] = octets[0]
    out[off + 1] = octets[1]
    out[off + 2] = octets[2]
    out[off + 3] = octets[3]
    out.writeUInt16BE(entries[i].port, off + 4)
  }
  return out
}

function decodeCompactPeers (buf) {
  const out = []
  for (let off = 0; off + 6 <= buf.length; off += 6) {
    out.push({
      ip: `${buf[off]}.${buf[off + 1]}.${buf[off + 2]}.${buf[off + 3]}`,
      port: buf.readUInt16BE(off + 4)
    })
  }
  return out
}

function parseMagnet (magnet) {
  const qIdx = magnet.indexOf('?')
  if (!magnet.startsWith('magnet:?') || qIdx === -1) {
    throw new Error(`Invalid magnet URI: ${magnet}`)
  }
  const qs = magnet.slice(qIdx + 1)
  let infoHash = ''
  const trackers = []
  for (const part of qs.split('&')) {
    const eq = part.indexOf('=')
    const key = eq === -1 ? part : part.slice(0, eq)
    const val = eq === -1 ? '' : decodeURIComponent(part.slice(eq + 1))
    if (key === 'xt' && val.startsWith('urn:btih:')) {
      infoHash = val.slice('urn:btih:'.length).toLowerCase()
    } else if (key === 'tr' && val) {
      trackers.push(val)
    }
  }
  if (!/^[0-9a-f]{40}$/.test(infoHash)) {
    throw new Error(`Magnet missing valid 40-hex infoHash: ${magnet}`)
  }
  return { infoHash, trackers }
}

function httpGetBuffer (url) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
    })
    req.once('error', reject)
    req.end()
  })
}

// ---------------------------------------------------------------------------
// Local Swarm (HTTP tracker + TCP seeder + leecher probe)
// ---------------------------------------------------------------------------

function buildTorrentFixture (spec, defaultPieceLen, trackerUrl) {
  const pieceLength = spec.pieceLength || defaultPieceLen
  const rawFiles = spec.files || []
  if (!rawFiles.length) throw new Error('addTorrentFixture requires at least one file')

  const buffers = []
  const fileMetas = []
  let offset = 0

  for (let i = 0; i < rawFiles.length; i++) {
    const f = rawFiles[i]
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data)
    buffers.push(data)
    fileMetas.push({
      index: i,
      path: f.path,
      length: data.length,
      offset,
      sha256: sha256Hex(data)
    })
    offset += data.length
  }

  const totalData = Buffer.concat(buffers)
  const numPieces = Math.max(1, Math.ceil(totalData.length / pieceLength))
  const pieceHashes = []
  for (let p = 0; p < numPieces; p++) {
    const start = p * pieceLength
    const end = Math.min(totalData.length, start + pieceLength)
    pieceHashes.push(sha1(totalData.subarray(start, end)))
  }
  const pieces = Buffer.concat(pieceHashes)

  const singleRoot = rawFiles.length === 1 && !rawFiles[0].path.includes('/')
  const info = singleRoot
    ? { name: rawFiles[0].path || spec.name, 'piece length': pieceLength, pieces, length: totalData.length }
    : {
        name: spec.name,
        'piece length': pieceLength,
        pieces,
        files: fileMetas.map(f => ({ length: f.length, path: f.path.split('/').filter(Boolean) }))
      }

  const infoBytes = bencodeEncode(info)
  const infoHashBuf = sha1(infoBytes)
  const infoHash = infoHashBuf.toString('hex')
  const torrentBuffer = bencodeEncode({ announce: trackerUrl, 'announce-list': [[trackerUrl]], info })
  const magnet = `magnet:?xt=urn:btih:${infoHash}&dn=${encodeURIComponent(spec.name)}&tr=${encodeURIComponent(trackerUrl)}`

  const bitfield = Buffer.alloc(Math.ceil(numPieces / 8))
  for (let p = 0; p < numPieces; p++) {
    bitfield[p >> 3] |= 0x80 >> (p & 7)
  }

  return {
    infoHash,
    infoHashBuf,
    magnet,
    torrentBuffer,
    infoBytes,
    numPieces,
    pieceLength,
    totalData,
    bitfield,
    files: fileMetas,
    announcedPeers: new Map(),
    stats: {
      bytesUploaded: 0,
      pieceRequests: 0,
      connectedPeers: 0,
      leecherDownloadedBytes: 0
    }
  }
}

function handleTrackerAnnounce (req, res, torrents, seederPort) {
  const q = parseRawQuery(req.url || '')
  const hashBuf = q.info_hash
  if (!hashBuf || hashBuf.length !== 20) {
    res.writeHead(400, { 'content-type': 'application/octet-stream' })
    res.end(bencodeEncode({ 'failure reason': 'invalid info_hash' }))
    return
  }
  const infoHash = hashBuf.toString('hex')
  const torrent = torrents.get(infoHash)
  if (!torrent) {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(bencodeEncode({ 'failure reason': 'unknown info_hash' }))
    return
  }

  const peerIdHex = q.peer_id ? q.peer_id.toString('hex') : ''
  const port = q.port ? Number(q.port.toString('ascii')) : 0
  const event = q.event ? q.event.toString('utf8') : ''
  if (peerIdHex) {
    if (event === 'stopped') torrent.announcedPeers.delete(peerIdHex)
    else if (port > 0 && port <= 65535) torrent.announcedPeers.set(peerIdHex, { ip: '127.0.0.1', port })
  }

  const peerList = [{ ip: '127.0.0.1', port: seederPort }]
  for (const p of torrent.announcedPeers.values()) {
    if (p.port !== seederPort) peerList.push(p)
  }

  const payload = bencodeEncode({
    complete: 1,
    incomplete: torrent.announcedPeers.size,
    interval: 60,
    'min interval': 5,
    peers: encodeCompactPeers(peerList)
  })
  res.writeHead(200, { 'content-type': 'application/octet-stream' })
  res.end(payload)
}

function handleMetadataRequest (state, metaMsg) {
  const torrent = state.torrent
  const piece = metaMsg.piece
  const totalSize = torrent.infoBytes.length
  const totalPieces = Math.ceil(totalSize / METADATA_CHUNK_SIZE)
  const targetExtId = state.peerUtMetadataId || 1

  if (!Number.isInteger(piece) || piece < 0 || piece >= totalPieces) {
    sendExtended(state.socket, targetExtId, bencodeEncode({ msg_type: 2, piece }))
    return
  }
  const start = piece * METADATA_CHUNK_SIZE
  const end = Math.min(totalSize, start + METADATA_CHUNK_SIZE)
  const hdr = bencodeEncode({ msg_type: 1, piece, total_size: totalSize })
  sendExtended(state.socket, targetExtId, Buffer.concat([hdr, torrent.infoBytes.subarray(start, end)]))
}

function handleSeederExtended (state, payload) {
  if (payload.length < 1) return
  const extId = payload[0]
  const body = payload.subarray(1)
  try {
    if (extId === 0) {
      const { value: hs } = bencodeDecodePrefix(body, 0)
      const utId = hs?.m?.ut_metadata
      if (Number.isInteger(utId) && utId > 0) state.peerUtMetadataId = utId
      return
    }
    if (extId === 1) {
      const { value: metaMsg } = bencodeDecodePrefix(body, 0)
      if (metaMsg && metaMsg.msg_type === 0) handleMetadataRequest(state, metaMsg)
    }
  } catch {
    state.socket.destroy()
  }
}

function handleSeederPieceRequest (state, payload) {
  if (payload.length < 12) return
  const index = payload.readUInt32BE(0)
  const begin = payload.readUInt32BE(4)
  const reqLen = payload.readUInt32BE(8)
  const torrent = state.torrent
  if (index >= torrent.numPieces || reqLen <= 0 || reqLen > MAX_BLOCK_REQUEST) return

  const pieceStart = index * torrent.pieceLength
  const pieceEnd = Math.min(torrent.totalData.length, pieceStart + torrent.pieceLength)
  const pieceLen = pieceEnd - pieceStart
  if (begin + reqLen > pieceLen) return

  const slice = torrent.totalData.subarray(pieceStart + begin, pieceStart + begin + reqLen)
  const out = Buffer.alloc(8 + slice.length)
  out.writeUInt32BE(index, 0)
  out.writeUInt32BE(begin, 4)
  slice.copy(out, 8)
  torrent.stats.pieceRequests += 1
  torrent.stats.bytesUploaded += slice.length
  sendBtMessage(state.socket, 7, out)
}

function handleSeederHandshake (state, torrents, seederPeerId) {
  if (state.buf.length < 68) return false
  const hs = state.buf.subarray(0, 68)
  state.buf = state.buf.subarray(68)
  if (hs[0] !== 19 || hs.subarray(1, 20).toString('ascii') !== PROTOCOL_STR) {
    state.socket.destroy()
    return false
  }
  const infoHash = hs.subarray(28, 48).toString('hex')
  const peerId = hs.subarray(48, 68)
  const torrent = torrents.get(infoHash)
  if (!torrent || Buffer.compare(peerId, seederPeerId) === 0) {
    state.socket.destroy()
    return false
  }

  state.handshaken = true
  state.torrent = torrent
  state.counted = true
  torrent.stats.connectedPeers += 1

  state.socket.write(buildHandshake(torrent.infoHashBuf, seederPeerId))
  if (hs[25] & 0x10) {
    const extHs = bencodeEncode({
      m: { ut_metadata: 1 },
      metadata_size: torrent.infoBytes.length,
      reqq: 250,
      v: 'PearTube-Swarm/1.0'
    })
    sendExtended(state.socket, 0, extHs)
  }
  // librqbit requires Bitfield (ID 5) first, never HaveAll, followed by Unchoke (ID 1).
  sendBtMessage(state.socket, 5, torrent.bitfield)
  sendBtMessage(state.socket, 1)
  return true
}

function processSeederChunk (state, chunk, torrents, seederPeerId) {
  state.buf = Buffer.concat([state.buf, chunk])
  if (!state.handshaken && !handleSeederHandshake(state, torrents, seederPeerId)) return
  while (state.buf.length >= 4 && !state.socket.destroyed) {
    const len = state.buf.readUInt32BE(0)
    if (state.buf.length < 4 + len) break
    const frame = state.buf.subarray(4, 4 + len)
    state.buf = state.buf.subarray(4 + len)
    if (len === 0) continue
    const msgId = frame[0]
    const payload = frame.subarray(1)
    if (msgId === 6) handleSeederPieceRequest(state, payload)
    else if (msgId === 20) handleSeederExtended(state, payload)
  }
}

function attachSeederConnection (socket, torrents, activeSockets, seederPeerId) {
  activeSockets.add(socket)
  const state = { socket, buf: Buffer.alloc(0), handshaken: false, torrent: null, counted: false, peerUtMetadataId: 1 }

  socket.on('close', () => {
    activeSockets.delete(socket)
    if (state.counted && state.torrent) {
      state.counted = false
      state.torrent.stats.connectedPeers = Math.max(0, state.torrent.stats.connectedPeers - 1)
    }
  })

  socket.on('error', () => {
    socket.destroy()
  })

  socket.on('data', chunk => {
    try {
      processSeederChunk(state, chunk, torrents, seederPeerId)
    } catch {
      socket.destroy()
    }
  })
}

function resolveTargetRange (info, fileIdx) {
  const pieceLength = info['piece length']
  if (!Array.isArray(info.files)) {
    const total = info.length
    const files = [{ index: 0, path: info.name.toString('utf8'), length: total, offset: 0 }]
    return { files, selected: files[0], pieceLength, totalLength: total }
  }
  let offset = 0
  const files = info.files.map((f, index) => {
    const entry = {
      index,
      path: f.path.map(p => p.toString('utf8')).join('/'),
      length: f.length,
      offset
    }
    offset += f.length
    return entry
  })
  const idx = Number.isInteger(fileIdx) ? fileIdx : 0
  const selected = files[idx]
  if (!selected) throw new Error(`fileIdx ${idx} out of range (${files.length} files)`)
  return { files, selected, pieceLength, totalLength: offset }
}

function extractFileBuffer (pieceData, meta, pieceLength) {
  const out = Buffer.alloc(meta.length)
  let written = 0
  let cur = meta.offset
  while (written < meta.length) {
    const pIdx = Math.floor(cur / pieceLength)
    const pOff = cur % pieceLength
    const pieceBuf = pieceData.get(pIdx)
    if (!pieceBuf) throw new Error(`Missing downloaded piece ${pIdx}`)
    const take = Math.min(meta.length - written, pieceBuf.length - pOff)
    pieceBuf.copy(out, written, pOff, pOff + take)
    written += take
    cur += take
  }
  return out
}

function connectLeecherSocket (addr, infoHashBuf, peerId) {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: addr.ip, port: addr.port }, () => {
      sock.write(buildHandshake(infoHashBuf, peerId))
      sendExtended(sock, 0, bencodeEncode({ m: { ut_metadata: 1 }, reqq: 250 }))
      resolve(sock)
    })
    sock.once('error', reject)
  })
}

async function runLeecherSession (magnet, opts, torrents) {
  const { infoHash, trackers } = parseMagnet(magnet)
  const infoHashBuf = Buffer.from(infoHash, 'hex')
  const peerId = Buffer.from('-PL0001-' + randomBytes(12).toString('hex').slice(0, 12), 'ascii')
  let peerAddr = opts.peerAddr || null

  if (!peerAddr) {
    if (!trackers.length) throw new Error('Magnet has no tracker URL and no peerAddr override')
    const sep = trackers[0].includes('?') ? '&' : '?'
    const announceUrl = `${trackers[0]}${sep}info_hash=${encodeRawPercent(infoHashBuf)}&peer_id=${encodeRawPercent(peerId)}&port=6881&uploaded=0&downloaded=0&left=1&compact=1`
    const resp = await httpGetBuffer(announceUrl)
    if (resp.status !== 200) throw new Error(`Tracker returned HTTP ${resp.status}`)
    const decoded = bencodeDecode(resp.body)
    if (decoded['failure reason']) throw new Error(`Tracker error: ${decoded['failure reason'].toString('utf8')}`)
    const peers = decodeCompactPeers(decoded.peers || Buffer.alloc(0))
    if (!peers.length) throw new Error('Tracker returned zero peers')
    peerAddr = peers[0]
  }

  const sock = await connectLeecherSocket(peerAddr, infoHashBuf, peerId)
  const closeSock = () => new Promise(resolve => {
    if (sock.destroyed) return resolve()
    sock.once('close', resolve)
    sock.destroy()
  })

  try {
    return await driveLeecherProtocol(sock, infoHash, opts, torrents)
  } finally {
    await closeSock()
  }
}

function driveLeecherProtocol (sock, infoHash, opts, torrents) {
  const timeoutMs = opts.timeoutMs ?? 15_000
  const maxBytes = opts.maxBytes ?? Infinity
  return new Promise((resolve, reject) => {
    const state = {
      buf: Buffer.alloc(0),
      handshaken: false,
      unchoked: false,
      peerBitfield: null,
      peerUtMetadataId: 1,
      metadataSize: 0,
      metaChunks: new Map(),
      info: null,
      range: null,
      neededPieces: [],
      pieceBuffers: new Map(),
      pieceReceived: new Map(),
      inFlight: 0,
      pendingQueue: [],
      bytesDownloaded: 0,
      done: false
    }

    const timer = setTimeout(() => finishErr(new Error('Leecher timed out')), timeoutMs)
    const finishErr = err => {
      if (state.done) return
      state.done = true
      clearTimeout(timer)
      reject(err)
    }
    const finishOk = result => {
      if (state.done) return
      state.done = true
      clearTimeout(timer)
      resolve(result)
    }

    const pumpBlocks = () => {
      if (!state.info || !state.unchoked || !state.peerBitfield) return
      while (state.inFlight < 8 && state.pendingQueue.length > 0) {
        const req = state.pendingQueue.shift()
        const payload = Buffer.alloc(12)
        payload.writeUInt32BE(req.piece, 0)
        payload.writeUInt32BE(req.begin, 4)
        payload.writeUInt32BE(req.len, 8)
        state.inFlight += 1
        sendBtMessage(sock, 6, payload)
      }
    }

    const preparePieceQueue = () => {
      const { selected, pieceLength, totalLength } = state.range
      if (totalLength === 0 || selected.length === 0) {
        const t = torrents.get(infoHash)
        if (t) t.stats.leecherDownloadedBytes += state.bytesDownloaded
        const data = Buffer.alloc(0)
        return finishOk({
          infoHash,
          info: state.info,
          files: state.range.files,
          bytesDownloaded: state.bytesDownloaded,
          selectedFile: {
            index: selected.index,
            path: selected.path,
            length: 0,
            data,
            sha256: sha256Hex(data)
          }
        })
      }
      const firstPiece = Math.floor(selected.offset / pieceLength)
      const lastPiece = Math.floor((selected.offset + selected.length - 1) / pieceLength)
      for (let p = firstPiece; p <= lastPiece; p++) {
        state.neededPieces.push(p)
        const pStart = p * pieceLength
        const pLen = Math.min(pieceLength, totalLength - pStart)
        state.pieceBuffers.set(p, Buffer.alloc(pLen))
        state.pieceReceived.set(p, 0)
        for (let b = 0; b < pLen; b += DEFAULT_BLOCK_SIZE) {
          state.pendingQueue.push({ piece: p, begin: b, len: Math.min(DEFAULT_BLOCK_SIZE, pLen - b) })
        }
      }
      sendBtMessage(sock, 2) // Interested
      pumpBlocks()
    }

    const onMetadataComplete = () => {
      const totalPieces = Math.ceil(state.metadataSize / METADATA_CHUNK_SIZE)
      if (state.metaChunks.size !== totalPieces) return
      const parts = []
      for (let i = 0; i < totalPieces; i++) parts.push(state.metaChunks.get(i))
      const infoBytes = Buffer.concat(parts)
      if (sha1(infoBytes).toString('hex') !== infoHash) {
        return finishErr(new Error('ut_metadata infoHash verification failed'))
      }
      state.info = bencodeDecode(infoBytes)
      state.range = resolveTargetRange(state.info, opts.fileIdx)
      preparePieceQueue()
    }

    const onPieceBlock = payload => {
      if (payload.length < 8) return
      const idx = payload.readUInt32BE(0)
      const begin = payload.readUInt32BE(4)
      const block = payload.subarray(8)
      state.inFlight = Math.max(0, state.inFlight - 1)
      const pBuf = state.pieceBuffers.get(idx)
      if (!pBuf) return
      if (begin + block.length > pBuf.length) {
        return finishErr(new Error(`Piece ${idx} block out of bounds`))
      }
      block.copy(pBuf, begin)
      state.pieceReceived.set(idx, (state.pieceReceived.get(idx) || 0) + block.length)
      state.bytesDownloaded += block.length

      if (state.pieceReceived.get(idx) >= pBuf.length) {
        const expectedSha = state.info.pieces.subarray(idx * 20, idx * 20 + 20)
        if (Buffer.compare(sha1(pBuf), expectedSha) !== 0) {
          return finishErr(new Error(`Piece ${idx} SHA-1 mismatch`))
        }
      }

      const allComplete = state.neededPieces.every(p => state.pieceReceived.get(p) >= state.pieceBuffers.get(p).length)
      if (allComplete || state.bytesDownloaded >= maxBytes) {
        const t = torrents.get(infoHash)
        if (t) t.stats.leecherDownloadedBytes += state.bytesDownloaded
        const data = allComplete ? extractFileBuffer(state.pieceBuffers, state.range.selected, state.range.pieceLength) : Buffer.alloc(0)
        return finishOk({
          infoHash,
          info: state.info,
          files: state.range.files,
          bytesDownloaded: state.bytesDownloaded,
          selectedFile: {
            index: state.range.selected.index,
            path: state.range.selected.path,
            length: state.range.selected.length,
            data,
            sha256: allComplete ? sha256Hex(data) : ''
          }
        })
      }
      pumpBlocks()
    }

    const onExtended = payload => {
      if (payload.length < 1) return
      const extId = payload[0]
      const body = payload.subarray(1)
      if (extId === 0) {
        const { value: hs } = bencodeDecodePrefix(body, 0)
        state.peerUtMetadataId = hs?.m?.ut_metadata || 1
        state.metadataSize = hs?.metadata_size || 0
        if (!state.metadataSize) return finishErr(new Error('Peer missing metadata_size'))
        const count = Math.ceil(state.metadataSize / METADATA_CHUNK_SIZE)
        for (let i = 0; i < count; i++) {
          sendExtended(sock, state.peerUtMetadataId, bencodeEncode({ msg_type: 0, piece: i }))
        }
        return
      }
      if (extId === 1) {
        const { value: msg, bytesRead } = bencodeDecodePrefix(body, 0)
        if (msg.msg_type === 2) return finishErr(new Error(`Peer rejected metadata piece ${msg.piece}`))
        if (msg.msg_type === 1) {
          state.metaChunks.set(msg.piece, body.subarray(bytesRead))
          onMetadataComplete()
        }
      }
    }

    const processChunk = chunk => {
      state.buf = Buffer.concat([state.buf, chunk])
      if (!state.handshaken) {
        if (state.buf.length < 68) return
        const hs = state.buf.subarray(0, 68)
        state.buf = state.buf.subarray(68)
        if (hs[0] !== 19 || hs.subarray(1, 20).toString('ascii') !== PROTOCOL_STR) {
          return finishErr(new Error('Invalid peer BitTorrent handshake'))
        }
        if (hs.subarray(28, 48).toString('hex') !== infoHash) return finishErr(new Error('Peer infoHash mismatch'))
        state.handshaken = true
      }
      while (state.buf.length >= 4 && !state.done) {
        const len = state.buf.readUInt32BE(0)
        if (state.buf.length < 4 + len) break
        const frame = state.buf.subarray(4, 4 + len)
        state.buf = state.buf.subarray(4 + len)
        if (len === 0) continue
        const msgId = frame[0]
        const payload = frame.subarray(1)
        if (msgId === 1) { state.unchoked = true; pumpBlocks() }
        else if (msgId === 5) { state.peerBitfield = payload; pumpBlocks() }
        else if (msgId === 7) onPieceBlock(payload)
        else if (msgId === 20) onExtended(payload)
      }
    }

    sock.on('error', finishErr)
    sock.on('close', () => {
      if (!state.done) finishErr(new Error('Peer closed connection before download completed'))
    })
    sock.on('data', chunk => {
      try {
        processChunk(chunk)
      } catch (err) {
        sock.destroy()
        finishErr(err)
      }
    })
  })
}

export async function createLocalSwarm (opts = {}) {
  const defaultPieceLen = opts.pieceLength ?? DEFAULT_BLOCK_SIZE
  const torrents = new Map()
  const activeSockets = new Set()
  const seederPeerId = Buffer.from('-PS0001-' + randomBytes(12).toString('hex').slice(0, 12), 'ascii')

  let seederPort = 0
  const seeder = createTcpServer(socket => attachSeederConnection(socket, torrents, activeSockets, seederPeerId))
  await new Promise((resolve, reject) => {
    seeder.once('error', reject)
    seeder.listen(0, '127.0.0.1', () => {
      seederPort = seeder.address().port
      resolve()
    })
  })

  const tracker = createHttpServer((req, res) => {
    if ((req.url || '').startsWith('/announce')) {
      handleTrackerAnnounce(req, res, torrents, seederPort)
      return
    }
    res.writeHead(404)
    res.end('Not Found')
  })

  let trackerPort = 0
  await new Promise((resolve, reject) => {
    tracker.once('error', reject)
    tracker.listen(0, '127.0.0.1', () => {
      trackerPort = tracker.address().port
      resolve()
    })
  })

  const trackerUrl = `http://127.0.0.1:${trackerPort}/announce`
  return {
    trackerUrl,
    seederPort,
    addTorrentFixture (spec) {
      const fixture = buildTorrentFixture(spec, defaultPieceLen, trackerUrl)
      torrents.set(fixture.infoHash, fixture)
      return {
        infoHash: fixture.infoHash,
        magnet: fixture.magnet,
        torrentBuffer: fixture.torrentBuffer,
        infoBytes: fixture.infoBytes,
        numPieces: fixture.numPieces,
        pieceLength: fixture.pieceLength,
        files: fixture.files
      }
    },
    stats (infoHash) {
      const t = torrents.get(String(infoHash || '').toLowerCase())
      if (!t) return { bytesUploaded: 0, pieceRequests: 0, connectedPeers: 0, leecherDownloadedBytes: 0 }
      return { ...t.stats }
    },
    createLeecher (magnet, leecherOpts = {}) {
      return runLeecherSession(magnet, leecherOpts, torrents)
    },
    async close () {
      for (const s of [...activeSockets]) s.destroy()
      tracker.closeAllConnections?.()
      await Promise.all([
        new Promise(resolve => seeder.close(() => resolve())),
        new Promise(resolve => tracker.close(() => resolve()))
      ])
    }
  }
}
