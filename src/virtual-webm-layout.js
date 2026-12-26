// Pure EBML / Matroska / WebM header parsing and virtual interleaved layout builder.
import b4a from 'b4a'

export const ID_SEGMENT = 0x18538067
export const ID_CUES = 0x1c53bb6b
export const ID_CLUSTER = 0x1f43b675

const ID_EBML = 0x1a45dfa3
const ID_SEEK_HEAD = 0x114d9b74
const ID_SEEK = 0x4dbb
const ID_SEEK_ID = 0x53ab
const ID_SEEK_POS = 0x53ac
const ID_INFO = 0x1549a966
const ID_TRACKS = 0x1654ae6b
const ID_TRACK_ENTRY = 0xae
const ID_TRACK_NUMBER = 0xd7
const ID_TRACK_UID = 0x73c5
const ID_CUE_POINT = 0xbb
const ID_CUE_TIME = 0xb3
const ID_CUE_TRACK_POS = 0xb7
const ID_CUE_TRACK = 0xf7
const ID_CUE_CLUSTER_POS = 0xf1
const ID_CHAPTERS = 0x1043a770
const ID_EDITION_ENTRY = 0x45b9
const ID_CHAPTER_ATOM = 0xb6
const ID_CHAPTER_UID = 0x73c4
const ID_CHAPTER_TIME_START = 0x91
const ID_CHAPTER_TIME_END = 0x92
const ID_CHAPTER_DISPLAY = 0x80
const ID_CHAP_STRING = 0x85
const ID_CHAP_LANG = 0x437c
const ID_BLOCK_GROUP = 0xa0
const ID_BLOCK = 0xa1
const ID_SIMPLE_BLOCK = 0xa3

export function readEbmlId(buf, pos) {
  if (pos >= buf.byteLength || !buf[pos]) return null
  let len = 1
  let mask = 0x80
  while (len <= 4 && !(buf[pos] & mask)) {
    len++
    mask >>= 1
  }
  if (len > 4 || pos + len > buf.byteLength) return null
  let id = 0
  for (let i = 0; i < len; i++) id = id * 256 + buf[pos + i]
  return { id, len }
}

export function readEbmlSize(buf, pos) {
  if (pos >= buf.byteLength || !buf[pos]) return null
  let len = 1
  let mask = 0x80
  while (len <= 8 && !(buf[pos] & mask)) {
    len++
    mask >>= 1
  }
  if (len > 8 || pos + len > buf.byteLength) return null
  let value = buf[pos] & (mask - 1)
  let allOnes = value === mask - 1
  for (let i = 1; i < len; i++) {
    if (buf[pos + i] !== 0xff) allOnes = false
    value = value * 256 + buf[pos + i]
  }
  return { size: allOnes ? -1 : value, len }
}

export function encodeId(id) {
  if (id <= 0xff) return b4a.from([id])
  if (id <= 0xffff) return b4a.from([(id >>> 8) & 0xff, id & 0xff])
  if (id <= 0xffffff) return b4a.from([(id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff])
  return b4a.from([(id >>> 24) & 0xff, (id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff])
}

export function encodeVintSize(value, fixedLen = 0) {
  let len = fixedLen || 1
  if (!fixedLen) while (len < 8 && value >= 2 ** (7 * len) - 1) len++
  const out = b4a.alloc(len)
  let v = value
  for (let i = len - 1; i >= 0; i--) {
    out[i] = v % 256
    v = Math.floor(v / 256)
  }
  out[0] |= 0x80 >>> (len - 1)
  return out
}

export function encodeUint(value) {
  if (value === 0) return b4a.from([0])
  const bytes = []
  let v = Math.floor(value)
  while (v > 0) {
    bytes.unshift(v % 256)
    v = Math.floor(v / 256)
  }
  return b4a.from(bytes)
}

function readUint(buf, start, end) {
  let v = 0
  for (let i = start; i < end; i++) v = v * 256 + buf[i]
  return v
}

const makeElem = (id, payload, fixedSizeLen = 0) =>
  b4a.concat([encodeId(id), encodeVintSize(payload.byteLength, fixedSizeLen), payload])

function iterChildren(buf, start, end) {
  const out = []
  let pos = start
  while (pos < end) {
    const idInfo = readEbmlId(buf, pos)
    if (!idInfo) break
    const szInfo = readEbmlSize(buf, pos + idInfo.len)
    if (!szInfo || szInfo.size < 0) break
    const dataStart = pos + idInfo.len + szInfo.len
    const dataEnd = Math.min(end, dataStart + szInfo.size)
    out.push({ id: idInfo.id, start: pos, dataStart, dataEnd, totalEnd: dataEnd })
    pos = dataEnd
  }
  return out
}

function extractCuePos(cuesPayload, start, end) {
  for (const tp of iterChildren(cuesPayload, start, end)) {
    if (tp.id === ID_CUE_CLUSTER_POS) return readUint(cuesPayload, tp.dataStart, tp.dataEnd)
  }
  return -1
}

function parseCuesPoints(cuesPayload, segmentDataStart) {
  const cues = []
  for (const cp of iterChildren(cuesPayload, 0, cuesPayload.byteLength)) {
    if (cp.id !== ID_CUE_POINT) continue
    let time = 0
    let relPos = -1
    for (const child of iterChildren(cuesPayload, cp.dataStart, cp.dataEnd)) {
      if (child.id === ID_CUE_TIME) time = readUint(cuesPayload, child.dataStart, child.dataEnd)
      else if (child.id === ID_CUE_TRACK_POS)
        relPos = extractCuePos(cuesPayload, child.dataStart, child.dataEnd)
    }
    if (relPos >= 0) cues.push({ time, offset: segmentDataStart + relPos })
  }
  return cues
}

export function parseWebmInitAndCues(buf, totalBytes) {
  let pos = 0
  let segmentDataStart = -1
  let infoPayload = null
  let trackEntries = []
  let cuesPayload = null
  while (pos < buf.byteLength) {
    const idInfo = readEbmlId(buf, pos)
    if (!idInfo) break
    const szInfo = readEbmlSize(buf, pos + idInfo.len)
    if (!szInfo) break
    const dataStart = pos + idInfo.len + szInfo.len
    if (idInfo.id === ID_SEGMENT) {
      segmentDataStart = dataStart
      const segEnd =
        szInfo.size >= 0 ? Math.min(buf.byteLength, dataStart + szInfo.size) : buf.byteLength
      for (const ch of iterChildren(buf, dataStart, segEnd)) {
        if (ch.id === ID_INFO) infoPayload = b4a.from(buf.subarray(ch.dataStart, ch.dataEnd))
        else if (ch.id === ID_TRACKS) {
          trackEntries = iterChildren(buf, ch.dataStart, ch.dataEnd)
            .filter((t) => t.id === ID_TRACK_ENTRY)
            .map((t) => b4a.from(buf.subarray(t.dataStart, t.dataEnd)))
        } else if (ch.id === ID_CUES) cuesPayload = b4a.from(buf.subarray(ch.dataStart, ch.dataEnd))
      }
      break
    }
    if (szInfo.size < 0) break
    pos = dataStart + szInfo.size
  }
  if (segmentDataStart < 0 || !infoPayload || !trackEntries.length || !cuesPayload) {
    throw new Error('Missing EBML Segment, Info, Tracks, or Cues in WebM header')
  }
  const cues = parseCuesPoints(cuesPayload, segmentDataStart)
  if (!cues.length) throw new Error('No CuePoints found in WebM Cues')
  const clusters = []
  for (let i = 0; i < cues.length; i++) {
    const start = cues[i].offset
    const end = i + 1 < cues.length ? cues[i + 1].offset : totalBytes
    if (end > start) clusters.push({ time: cues[i].time, start, size: end - start })
  }
  return { segmentDataStart, infoPayload, trackEntry: trackEntries[0], clusters }
}

function patchTrackEntryNumber(entryPayload, trackNum, uidBump = 0) {
  const rebuilt = []
  let sawNum = false
  for (const ch of iterChildren(entryPayload, 0, entryPayload.byteLength)) {
    if (ch.id === ID_TRACK_NUMBER) {
      rebuilt.push(makeElem(ID_TRACK_NUMBER, encodeUint(trackNum)))
      sawNum = true
    } else if (ch.id === ID_TRACK_UID && uidBump) {
      rebuilt.push(
        makeElem(
          ID_TRACK_UID,
          encodeUint(readUint(entryPayload, ch.dataStart, ch.dataEnd) + uidBump)
        )
      )
    } else rebuilt.push(entryPayload.subarray(ch.start, ch.totalEnd))
  }
  if (!sawNum) rebuilt.unshift(makeElem(ID_TRACK_NUMBER, encodeUint(trackNum)))
  return makeElem(ID_TRACK_ENTRY, b4a.concat(rebuilt))
}

function buildEbmlHeader(docType) {
  return makeElem(
    ID_EBML,
    b4a.concat([
      makeElem(0x4286, encodeUint(1)),
      makeElem(0x42f7, encodeUint(1)),
      makeElem(0x42f2, encodeUint(4)),
      makeElem(0x42f3, encodeUint(8)),
      makeElem(0x4282, b4a.from(docType, 'ascii')),
      makeElem(0x4287, encodeUint(4)),
      makeElem(0x4285, encodeUint(2))
    ])
  )
}

function buildChaptersElement(chapters) {
  if (!Array.isArray(chapters) || !chapters.length) return null
  const atoms = []
  for (let i = 0; i < chapters.length; i++) {
    const ch = chapters[i]
    const title = String(ch?.title || '').trim()
    const startSec = Number(ch?.startSec)
    if (!title || !Number.isFinite(startSec) || startSec < 0) continue
    const parts = [
      makeElem(ID_CHAPTER_UID, encodeUint(i + 1)),
      makeElem(ID_CHAPTER_TIME_START, encodeUint(Math.round(startSec * 1_000_000_000)))
    ]
    const endSec = Number(ch?.endSec)
    if (Number.isFinite(endSec) && endSec > startSec) {
      parts.push(makeElem(ID_CHAPTER_TIME_END, encodeUint(Math.round(endSec * 1_000_000_000))))
    }
    parts.push(
      makeElem(
        ID_CHAPTER_DISPLAY,
        b4a.concat([
          makeElem(ID_CHAP_STRING, b4a.from(title, 'utf8')),
          makeElem(ID_CHAP_LANG, b4a.from('und', 'ascii'))
        ])
      )
    )
    atoms.push(makeElem(ID_CHAPTER_ATOM, b4a.concat(parts)))
  }
  return atoms.length ? makeElem(ID_CHAPTERS, makeElem(ID_EDITION_ENTRY, b4a.concat(atoms))) : null
}

function buildCuesElement(videoCues) {
  return makeElem(
    ID_CUES,
    b4a.concat(
      videoCues.map((c) =>
        makeElem(
          ID_CUE_POINT,
          b4a.concat([
            makeElem(ID_CUE_TIME, encodeUint(c.time)),
            makeElem(
              ID_CUE_TRACK_POS,
              b4a.concat([
                makeElem(ID_CUE_TRACK, encodeUint(1)),
                makeElem(ID_CUE_CLUSTER_POS, encodeUint(c.relPos))
              ])
            )
          ])
        )
      )
    )
  )
}

function buildSeekHead(entries) {
  return makeElem(
    ID_SEEK_HEAD,
    b4a.concat(
      entries.map(({ id, pos }) =>
        makeElem(
          ID_SEEK,
          b4a.concat([makeElem(ID_SEEK_ID, encodeId(id)), makeElem(ID_SEEK_POS, encodeUint(pos))])
        )
      )
    )
  )
}

export function patchAudioClusterTrackNumber(clusterBuf, targetTrackByte = 0x82) {
  const out = b4a.from(clusterBuf)
  const topId = readEbmlId(out, 0)
  if (!topId || topId.id !== ID_CLUSTER) return out
  const topSz = readEbmlSize(out, topId.len)
  if (!topSz) return out
  let pos = topId.len + topSz.len
  const end = topSz.size >= 0 ? Math.min(out.byteLength, pos + topSz.size) : out.byteLength
  while (pos < end) {
    const idInfo = readEbmlId(out, pos)
    if (!idInfo) break
    const szInfo = readEbmlSize(out, pos + idInfo.len)
    if (!szInfo || szInfo.size < 0) break
    const dataStart = pos + idInfo.len + szInfo.len
    const dataEnd = Math.min(end, dataStart + szInfo.size)
    if (idInfo.id === ID_SIMPLE_BLOCK && dataStart < dataEnd && out[dataStart] === 0x81) {
      out[dataStart] = targetTrackByte
    } else if (idInfo.id === ID_BLOCK_GROUP) {
      for (const ch of iterChildren(out, dataStart, dataEnd)) {
        if (ch.id === ID_BLOCK && ch.dataStart < ch.dataEnd && out[ch.dataStart] === 0x81)
          out[ch.dataStart] = targetTrackByte
      }
    }
    pos = dataEnd
  }
  return out
}

export function buildVirtualWebmLayout({ videoParsed, audioParsed, chapters = [] }) {
  const chunks = []
  for (const c of videoParsed.clusters)
    chunks.push({ kind: 'video', time: c.time, upstreamStart: c.start, size: c.size })
  for (const c of audioParsed.clusters)
    chunks.push({ kind: 'audio', time: c.time, upstreamStart: c.start, size: c.size })
  chunks.sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time
    if (a.kind === b.kind) return 0
    return a.kind === 'audio' ? -1 : 1
  })

  const chaptersEl = buildChaptersElement(chapters)
  const ebmlEl = buildEbmlHeader(chaptersEl ? 'matroska' : 'webm')
  const infoEl = makeElem(ID_INFO, videoParsed.infoPayload)
  const tracksEl = makeElem(
    ID_TRACKS,
    b4a.concat([
      patchTrackEntryNumber(videoParsed.trackEntry, 1, 0),
      patchTrackEntryNumber(audioParsed.trackEntry, 2, 17)
    ])
  )
  const clustersTotalBytes = chunks.reduce((sum, c) => sum + c.size, 0)
  const segIdBuf = encodeId(ID_SEGMENT)

  let seekHeadLen = 96
  let cuesLen = Math.max(64, videoParsed.clusters.length * 16)
  let headerBuf = null
  let segments = []
  for (let pass = 0; pass < 5; pass++) {
    const infoRel = seekHeadLen
    const tracksRel = infoRel + infoEl.byteLength
    const chaptersRel = tracksRel + tracksEl.byteLength
    const cuesRel = chaptersRel + (chaptersEl ? chaptersEl.byteLength : 0)
    const clustersRel = cuesRel + cuesLen
    const seekEntries = [
      { id: ID_INFO, pos: infoRel },
      { id: ID_TRACKS, pos: tracksRel },
      { id: ID_CUES, pos: cuesRel }
    ]
    if (chaptersEl) seekEntries.push({ id: ID_CHAPTERS, pos: chaptersRel })
    const seekHeadEl = buildSeekHead(seekEntries)
    let relCursor = clustersRel
    const videoCues = []
    const nextSegments = []
    const segDataOffset = ebmlEl.byteLength + segIdBuf.byteLength + 8
    let lastAudioRelPos = -1
    for (const c of chunks) {
      if (c.kind === 'audio') lastAudioRelPos = relCursor
      else
        videoCues.push({ time: c.time, relPos: lastAudioRelPos >= 0 ? lastAudioRelPos : relCursor })
      const virtStart = segDataOffset + relCursor
      nextSegments.push({ ...c, virtStart, virtEnd: virtStart + c.size - 1 })
      relCursor += c.size
    }
    const cuesEl = buildCuesElement(videoCues)
    if (seekHeadEl.byteLength === seekHeadLen && cuesEl.byteLength === cuesLen) {
      const segSizeBuf = encodeVintSize(clustersRel + clustersTotalBytes, 8)
      const parts = [ebmlEl, segIdBuf, segSizeBuf, seekHeadEl, infoEl, tracksEl]
      if (chaptersEl) parts.push(chaptersEl)
      parts.push(cuesEl)
      headerBuf = b4a.concat(parts)
      segments = nextSegments
      break
    }
    seekHeadLen = seekHeadEl.byteLength
    cuesLen = cuesEl.byteLength
  }
  if (!headerBuf) throw new Error('Virtual WebM layout did not converge')
  return {
    contentType: chaptersEl ? 'video/x-matroska' : 'video/webm',
    headerBuf,
    segments,
    totalBytes: headerBuf.byteLength + clustersTotalBytes
  }
}
