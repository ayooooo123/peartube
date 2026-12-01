// Zero-ffmpeg Virtual Interleaved WebM/Matroska HTTP Range Muxer.
// Combines separate video-only WebM (VP9 720p-4K) and audio-only WebM (Opus) into one
// seekable Matroska/WebM HTTP byte stream with mid-slice resume and URL refresh.
import b4a from 'b4a'
import { createGuardedHttpsAgent, openUpstreamStream } from './external/http-client.js'

const ID_EBML = 0x1a45dfa3, ID_SEGMENT = 0x18538067, ID_SEEK_HEAD = 0x114d9b74
const ID_SEEK = 0x4dbb, ID_SEEK_ID = 0x53ab, ID_SEEK_POS = 0x53ac
const ID_INFO = 0x1549a966, ID_TRACKS = 0x1654ae6b, ID_TRACK_ENTRY = 0xae
const ID_TRACK_NUMBER = 0xd7, ID_TRACK_UID = 0x73c5
const ID_CUES = 0x1c53bb6b, ID_CUE_POINT = 0xbb, ID_CUE_TIME = 0xb3
const ID_CUE_TRACK_POS = 0xb7, ID_CUE_TRACK = 0xf7, ID_CUE_CLUSTER_POS = 0xf1
const ID_CHAPTERS = 0x1043a770, ID_EDITION_ENTRY = 0x45b9, ID_CHAPTER_ATOM = 0xb6
const ID_CHAPTER_UID = 0x73c4, ID_CHAPTER_TIME_START = 0x91, ID_CHAPTER_TIME_END = 0x92
const ID_CHAPTER_DISPLAY = 0x80, ID_CHAP_STRING = 0x85, ID_CHAP_LANG = 0x437c
const ID_CLUSTER = 0x1f43b675, ID_BLOCK_GROUP = 0xa0, ID_BLOCK = 0xa1, ID_SIMPLE_BLOCK = 0xa3

const MAX_VIDEO_SPAN = 4 * 1024 * 1024
const AUDIO_CLUSTER_CACHE_MAX = 64
const UPSTREAM_TIMEOUT_MS = 15_000
const RETRY_DELAYS_MS = [150, 450, 1000]
const REFRESH_STATUS = new Set([401, 403, 404, 410])
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export function readEbmlId (buf, pos) {
  if (pos >= buf.byteLength || !buf[pos]) return null
  let len = 1, mask = 0x80
  while (len <= 4 && !(buf[pos] & mask)) { len++; mask >>= 1 }
  if (len > 4 || pos + len > buf.byteLength) return null
  let id = 0
  for (let i = 0; i < len; i++) id = id * 256 + buf[pos + i]
  return { id, len }
}

export function readEbmlSize (buf, pos) {
  if (pos >= buf.byteLength || !buf[pos]) return null
  let len = 1, mask = 0x80
  while (len <= 8 && !(buf[pos] & mask)) { len++; mask >>= 1 }
  if (len > 8 || pos + len > buf.byteLength) return null
  let value = buf[pos] & (mask - 1), allOnes = value === (mask - 1)
  for (let i = 1; i < len; i++) {
    if (buf[pos + i] !== 0xff) allOnes = false
    value = value * 256 + buf[pos + i]
  }
  return { size: allOnes ? -1 : value, len }
}

export function encodeId (id) {
  if (id <= 0xff) return b4a.from([id])
  if (id <= 0xffff) return b4a.from([(id >>> 8) & 0xff, id & 0xff])
  if (id <= 0xffffff) return b4a.from([(id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff])
  return b4a.from([(id >>> 24) & 0xff, (id >>> 16) & 0xff, (id >>> 8) & 0xff, id & 0xff])
}

export function encodeVintSize (value, fixedLen = 0) {
  let len = fixedLen || 1
  if (!fixedLen) while (len < 8 && value >= (2 ** (7 * len)) - 1) len++
  const out = b4a.alloc(len)
  let v = value
  for (let i = len - 1; i >= 0; i--) { out[i] = v % 256; v = Math.floor(v / 256) }
  out[0] |= 0x80 >>> (len - 1)
  return out
}

export function encodeUint (value) {
  if (value === 0) return b4a.from([0])
  const bytes = []
  let v = Math.floor(value)
  while (v > 0) { bytes.unshift(v % 256); v = Math.floor(v / 256) }
  return b4a.from(bytes)
}

function readUint (buf, start, end) {
  let v = 0
  for (let i = start; i < end; i++) v = v * 256 + buf[i]
  return v
}

const makeElem = (id, payload, fixedSizeLen = 0) => b4a.concat([encodeId(id), encodeVintSize(payload.byteLength, fixedSizeLen), payload])

function iterChildren (buf, start, end) {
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

function extractCuePos (cuesPayload, start, end) {
  for (const tp of iterChildren(cuesPayload, start, end)) {
    if (tp.id === ID_CUE_CLUSTER_POS) return readUint(cuesPayload, tp.dataStart, tp.dataEnd)
  }
  return -1
}

function parseCuesPoints (cuesPayload, segmentDataStart) {
  const cues = []
  for (const cp of iterChildren(cuesPayload, 0, cuesPayload.byteLength)) {
    if (cp.id !== ID_CUE_POINT) continue
    let time = 0, relPos = -1
    for (const child of iterChildren(cuesPayload, cp.dataStart, cp.dataEnd)) {
      if (child.id === ID_CUE_TIME) time = readUint(cuesPayload, child.dataStart, child.dataEnd)
      else if (child.id === ID_CUE_TRACK_POS) relPos = extractCuePos(cuesPayload, child.dataStart, child.dataEnd)
    }
    if (relPos >= 0) cues.push({ time, offset: segmentDataStart + relPos })
  }
  return cues
}

export function parseWebmInitAndCues (buf, totalBytes) {
  let pos = 0, segmentDataStart = -1, infoPayload = null, trackEntries = [], cuesPayload = null
  while (pos < buf.byteLength) {
    const idInfo = readEbmlId(buf, pos)
    if (!idInfo) break
    const szInfo = readEbmlSize(buf, pos + idInfo.len)
    if (!szInfo) break
    const dataStart = pos + idInfo.len + szInfo.len
    if (idInfo.id === ID_SEGMENT) {
      segmentDataStart = dataStart
      const segEnd = szInfo.size >= 0 ? Math.min(buf.byteLength, dataStart + szInfo.size) : buf.byteLength
      for (const ch of iterChildren(buf, dataStart, segEnd)) {
        if (ch.id === ID_INFO) infoPayload = b4a.from(buf.subarray(ch.dataStart, ch.dataEnd))
        else if (ch.id === ID_TRACKS) {
          trackEntries = iterChildren(buf, ch.dataStart, ch.dataEnd)
            .filter(t => t.id === ID_TRACK_ENTRY)
            .map(t => b4a.from(buf.subarray(t.dataStart, t.dataEnd)))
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

function patchTrackEntryNumber (entryPayload, trackNum, uidBump = 0) {
  const rebuilt = []
  let sawNum = false
  for (const ch of iterChildren(entryPayload, 0, entryPayload.byteLength)) {
    if (ch.id === ID_TRACK_NUMBER) { rebuilt.push(makeElem(ID_TRACK_NUMBER, encodeUint(trackNum))); sawNum = true }
    else if (ch.id === ID_TRACK_UID && uidBump) {
      rebuilt.push(makeElem(ID_TRACK_UID, encodeUint(readUint(entryPayload, ch.dataStart, ch.dataEnd) + uidBump)))
    } else rebuilt.push(entryPayload.subarray(ch.start, ch.totalEnd))
  }
  if (!sawNum) rebuilt.unshift(makeElem(ID_TRACK_NUMBER, encodeUint(trackNum)))
  return makeElem(ID_TRACK_ENTRY, b4a.concat(rebuilt))
}

function buildEbmlHeader (docType) {
  return makeElem(ID_EBML, b4a.concat([
    makeElem(0x4286, encodeUint(1)), makeElem(0x42f7, encodeUint(1)),
    makeElem(0x42f2, encodeUint(4)), makeElem(0x42f3, encodeUint(8)),
    makeElem(0x4282, b4a.from(docType, 'ascii')),
    makeElem(0x4287, encodeUint(4)), makeElem(0x4285, encodeUint(2))
  ]))
}

function buildChaptersElement (chapters) {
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
    parts.push(makeElem(ID_CHAPTER_DISPLAY, b4a.concat([
      makeElem(ID_CHAP_STRING, b4a.from(title, 'utf8')),
      makeElem(ID_CHAP_LANG, b4a.from('und', 'ascii'))
    ])))
    atoms.push(makeElem(ID_CHAPTER_ATOM, b4a.concat(parts)))
  }
  return atoms.length ? makeElem(ID_CHAPTERS, makeElem(ID_EDITION_ENTRY, b4a.concat(atoms))) : null
}

function buildCuesElement (videoCues) {
  return makeElem(ID_CUES, b4a.concat(videoCues.map(c => makeElem(ID_CUE_POINT, b4a.concat([
    makeElem(ID_CUE_TIME, encodeUint(c.time)),
    makeElem(ID_CUE_TRACK_POS, b4a.concat([
      makeElem(ID_CUE_TRACK, encodeUint(1)),
      makeElem(ID_CUE_CLUSTER_POS, encodeUint(c.relPos))
    ]))
  ])))))
}

function buildSeekHead (entries) {
  return makeElem(ID_SEEK_HEAD, b4a.concat(entries.map(({ id, pos }) => makeElem(ID_SEEK, b4a.concat([
    makeElem(ID_SEEK_ID, encodeId(id)),
    makeElem(ID_SEEK_POS, encodeUint(pos))
  ])))))
}

export function patchAudioClusterTrackNumber (clusterBuf, targetTrackByte = 0x82) {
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
        if (ch.id === ID_BLOCK && ch.dataStart < ch.dataEnd && out[ch.dataStart] === 0x81) out[ch.dataStart] = targetTrackByte
      }
    }
    pos = dataEnd
  }
  return out
}

export function buildVirtualWebmLayout ({ videoParsed, audioParsed, chapters = [] }) {
  const chunks = []
  for (const c of videoParsed.clusters) chunks.push({ kind: 'video', time: c.time, upstreamStart: c.start, size: c.size })
  for (const c of audioParsed.clusters) chunks.push({ kind: 'audio', time: c.time, upstreamStart: c.start, size: c.size })
  chunks.sort((a, b) => {
    if (a.time !== b.time) return a.time - b.time
    if (a.kind === b.kind) return 0
    return a.kind === 'audio' ? -1 : 1
  })

  const chaptersEl = buildChaptersElement(chapters)
  const ebmlEl = buildEbmlHeader(chaptersEl ? 'matroska' : 'webm')
  const infoEl = makeElem(ID_INFO, videoParsed.infoPayload)
  const tracksEl = makeElem(ID_TRACKS, b4a.concat([
    patchTrackEntryNumber(videoParsed.trackEntry, 1, 0),
    patchTrackEntryNumber(audioParsed.trackEntry, 2, 17)
  ]))
  const clustersTotalBytes = chunks.reduce((sum, c) => sum + c.size, 0)
  const segIdBuf = encodeId(ID_SEGMENT)

  let seekHeadLen = 96, cuesLen = Math.max(64, videoParsed.clusters.length * 16)
  let headerBuf = null, segments = []
  for (let pass = 0; pass < 5; pass++) {
    const infoRel = seekHeadLen
    const tracksRel = infoRel + infoEl.byteLength
    const chaptersRel = tracksRel + tracksEl.byteLength
    const cuesRel = chaptersRel + (chaptersEl ? chaptersEl.byteLength : 0)
    const clustersRel = cuesRel + cuesLen
    const seekEntries = [{ id: ID_INFO, pos: infoRel }, { id: ID_TRACKS, pos: tracksRel }, { id: ID_CUES, pos: cuesRel }]
    if (chaptersEl) seekEntries.push({ id: ID_CHAPTERS, pos: chaptersRel })
    const seekHeadEl = buildSeekHead(seekEntries)
    let relCursor = clustersRel
    const videoCues = [], nextSegments = []
    const segDataOffset = ebmlEl.byteLength + segIdBuf.byteLength + 8
    for (const c of chunks) {
      if (c.kind === 'video') videoCues.push({ time: c.time, relPos: relCursor })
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
  return { contentType: chaptersEl ? 'video/x-matroska' : 'video/webm', headerBuf, segments, totalBytes: headerBuf.byteLength + clustersTotalBytes }
}

function readStreamChunks (up, needBytes) {
  return new Promise(resolve => {
    const parts = []
    let got = 0, err = null, settled = false
    const finish = () => {
      if (settled) return
      settled = true
      resolve({ buf: b4a.concat(parts), got, err })
    }
    up.res.on('data', chunk => {
      const take = Math.min(chunk.byteLength, needBytes - got)
      if (take > 0) { parts.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take)); got += take }
    })
    up.res.once('error', e => { err = e; finish() })
    up.res.once('end', finish)
    up.res.once('close', finish)
  })
}

async function fetchRangeBytes (getUrl, start, end, { headers = {}, allowPrivate = false, openStream = openUpstreamStream, refresh = null, agent = false } = {}) {
  const expected = end - start + 1
  const out = []
  let cursor = start, attempt = 0, refreshed = false
  while (cursor <= end) {
    const url = typeof getUrl === 'function' ? getUrl() : getUrl
    let up
    try {
      up = await openStream(url, { method: 'GET', headers: { ...headers, range: `bytes=${cursor}-${end}` }, allowPrivate, timeoutMs: UPSTREAM_TIMEOUT_MS, agent })
    } catch (err) {
      if (attempt < RETRY_DELAYS_MS.length) { await sleep(RETRY_DELAYS_MS[attempt++]); continue }
      throw err
    }
    if (REFRESH_STATUS.has(up.status) && refresh && !refreshed) {
      up.res?.resume?.(); up.req?.destroy?.(); refreshed = true; await refresh(); continue
    }
    if (RETRYABLE_STATUS.has(up.status) && attempt < RETRY_DELAYS_MS.length) {
      up.res?.resume?.(); up.req?.destroy?.(); await sleep(RETRY_DELAYS_MS[attempt++]); continue
    }
    if (up.status < 200 || up.status >= 300) {
      up.res?.resume?.(); up.req?.destroy?.()
      throw Object.assign(new Error(`Upstream answered HTTP ${up.status}`), { status: up.status })
    }
    const { buf, got, err } = await readStreamChunks(up, end - cursor + 1)
    if (got > 0) { out.push(buf); cursor += got }
    if (cursor > end) break
    if (attempt < RETRY_DELAYS_MS.length) { await sleep(RETRY_DELAYS_MS[attempt++]); continue }
    throw err || new Error(`Upstream truncated (${cursor - start}/${expected} bytes)`)
  }
  return b4a.concat(out)
}

function parseRangeHeader (rawHeader, total) {
  if (!rawHeader) return { start: 0, end: total - 1, partial: false }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rawHeader).trim())
  if (!m || (!m[1] && !m[2])) return null
  if (!m[1] && m[2]) {
    const suffix = Number(m[2])
    return (!Number.isSafeInteger(suffix) || suffix <= 0) ? null : { start: Math.max(0, total - suffix), end: total - 1, partial: true }
  }
  const start = Number(m[1])
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) return null
  const reqEnd = m[2] ? Number(m[2]) : Math.min(total - 1, start + MAX_VIDEO_SPAN - 1)
  if (!Number.isSafeInteger(reqEnd) || reqEnd < start) return null
  return { start, end: Math.min(reqEnd, total - 1, start + MAX_VIDEO_SPAN - 1), partial: true }
}

function waitDrain (res) {
  return new Promise((resolve, reject) => {
    if (res.destroyed) return reject(new Error('Client disconnected'))
    const onDrain = () => { res.removeListener('close', onClose); resolve() }
    const onClose = () => { res.removeListener('drain', onDrain); reject(new Error('Client disconnected')) }
    res.once('drain', onDrain); res.once('close', onClose)
  })
}

function pipeAttemptToClient (up, res, needBytes) {
  return new Promise(resolve => {
    let written = 0, err = null, settled = false
    const onClientClose = () => { up.req?.destroy?.(); finish() }
    const finish = () => { if (settled) return; settled = true; res.removeListener('close', onClientClose); resolve({ written, err }) }
    res.once('close', onClientClose)
    up.res.on('data', chunk => {
      if (res.destroyed || written >= needBytes) { up.req?.destroy?.(); return }
      const take = Math.min(chunk.byteLength, needBytes - written)
      written += take
      if (!res.write(take === chunk.byteLength ? chunk : chunk.subarray(0, take))) {
        up.res.pause()
        waitDrain(res).then(() => up.res.resume(), () => { up.req?.destroy?.(); finish() })
      }
    })
    up.res.once('error', e => { err = e; finish() })
    up.res.once('end', finish); up.res.once('close', finish)
  })
}

async function fetchWebmHeaderAuto (getUrl, totalSize, indexEnd, fetchOpts) {
  const maxByte = Math.max(0, Number(totalSize) - 1)
  if (Number(indexEnd) > 0) return fetchRangeBytes(getUrl, 0, Math.min(maxByte, Number(indexEnd)), fetchOpts)
  const end0 = Math.min(maxByte, 65535), buf = await fetchRangeBytes(getUrl, 0, end0, fetchOpts)
  let pos = 0, needEnd = end0
  while (pos < buf.byteLength) {
    const id = readEbmlId(buf, pos), sz = id && readEbmlSize(buf, pos + id.len)
    if (!sz) break
    const dataStart = pos + id.len + sz.len
    if (id.id === ID_SEGMENT) {
      for (let p = dataStart; p < buf.byteLength;) {
        const cid = readEbmlId(buf, p), csz = cid && readEbmlSize(buf, p + cid.len)
        if (!csz || csz.size < 0 || cid.id === ID_CLUSTER) break
        const nextP = p + cid.len + csz.len + csz.size
        if (cid.id === ID_CUES) { needEnd = Math.min(maxByte, nextP - 1); break }
        p = nextP
      }
      break
    }
    if (sz.size < 0) break; pos = dataStart + sz.size
  }
  return needEnd > end0 ? b4a.concat([buf, await fetchRangeBytes(getUrl, end0 + 1, needEnd, fetchOpts)]) : buf
}

export async function createVirtualWebmSession ({
  videoUrl, videoSize, videoIndexEnd, audioUrl, audioSize, audioIndexEnd,
  chapters = [], headers = {}, allowPrivate = false, openStream = openUpstreamStream, onRefresh = null
}) {
  const urls = { video: videoUrl, audio: audioUrl }
  let refreshInFlight = null
  const refresh = typeof onRefresh === 'function' ? () => {
    if (!refreshInFlight) refreshInFlight = Promise.resolve(onRefresh()).then(n => { if (n?.videoUrl) urls.video = n.videoUrl; if (n?.audioUrl) urls.audio = n.audioUrl }).finally(() => { refreshInFlight = null })
    return refreshInFlight
  } : null
  const agent = openStream === openUpstreamStream ? createGuardedHttpsAgent(allowPrivate) : false
  const fetchOpts = { headers, allowPrivate, openStream, refresh, agent }
  const [vHdr, aHdr] = await Promise.all([
    fetchWebmHeaderAuto(() => urls.video, videoSize, videoIndexEnd, fetchOpts),
    fetchWebmHeaderAuto(() => urls.audio, audioSize, audioIndexEnd, fetchOpts)
  ])
  const layout = buildVirtualWebmLayout({ videoParsed: parseWebmInitAndCues(vHdr, Number(videoSize)), audioParsed: parseWebmInitAndCues(aHdr, Number(audioSize)), chapters })
  const audioCache = new Map(), audioInFlight = new Map()

  function findSegmentIndex (virtOffset) {
    const segs = layout.segments
    let lo = 0, hi = segs.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (virtOffset < segs[mid].virtStart) hi = mid - 1
      else if (virtOffset > segs[mid].virtEnd) lo = mid + 1
      else return mid
    }
    return -1
  }

  async function readPatchedAudioCluster (seg) {
    const hit = audioCache.get(seg.upstreamStart)
    if (hit) return hit
    let pending = audioInFlight.get(seg.upstreamStart)
    if (!pending) {
      pending = fetchRangeBytes(() => urls.audio, seg.upstreamStart, seg.upstreamStart + seg.size - 1, fetchOpts).then(raw => {
        const patched = patchAudioClusterTrackNumber(raw, 0x82)
        audioCache.set(seg.upstreamStart, patched)
        while (audioCache.size > AUDIO_CLUSTER_CACHE_MAX) audioCache.delete(audioCache.keys().next().value)
        return patched
      }).finally(() => { audioInFlight.delete(seg.upstreamStart) })
      audioInFlight.set(seg.upstreamStart, pending)
    }
    return pending
  }

  const onAbort = res => fn => res.destroyed ? (fn(), null) : (res.once('close', fn), () => res.removeListener('close', fn))
  const closeUp = up => { up.res?.resume?.(); up.req?.destroy?.() }

  async function pipeVideoSlice (sliceStart, sliceEnd, res) {
    let cursor = sliceStart, attempt = 0, refreshed = false
    const abort = onAbort(res)
    while (cursor <= sliceEnd && !res.destroyed) {
      let up
      try { up = await openStream(urls.video, { method: 'GET', headers: { ...headers, range: `bytes=${cursor}-${sliceEnd}` }, allowPrivate, timeoutMs: UPSTREAM_TIMEOUT_MS, agent, onAbort: abort }) }
      catch (err) {
        if (res.destroyed || err?.aborted) return
        if (attempt < RETRY_DELAYS_MS.length) { await sleep(RETRY_DELAYS_MS[attempt++]); continue }
        throw err
      }
      if (res.destroyed) { closeUp(up); return }
      if (REFRESH_STATUS.has(up.status) && refresh && !refreshed) { closeUp(up); refreshed = true; await refresh(); continue }
      if (RETRYABLE_STATUS.has(up.status) && attempt < RETRY_DELAYS_MS.length) { closeUp(up); await sleep(RETRY_DELAYS_MS[attempt++]); continue }
      if (up.status < 200 || up.status >= 300) { closeUp(up); throw Object.assign(new Error(`Video upstream answered HTTP ${up.status}`), { status: up.status }) }
      const { written, err } = await pipeAttemptToClient(up, res, sliceEnd - cursor + 1)
      cursor += written
      if (cursor > sliceEnd || res.destroyed) return
      if (attempt < RETRY_DELAYS_MS.length) { await sleep(RETRY_DELAYS_MS[attempt++]); continue }
      throw err || new Error(`Video upstream truncated at ${cursor}/${sliceEnd}`)
    }
  }

  async function serve (req, res, cors = {}) {
    const total = layout.totalBytes
    if (req.method === 'HEAD') {
      res.writeHead(200, { ...cors, 'content-type': layout.contentType, 'accept-ranges': 'bytes', 'content-length': String(total) })
      res.end(); return
    }
    const range = parseRangeHeader(req.headers.range, total)
    if (!range) { res.writeHead(416, { ...cors, 'content-range': `bytes */${total}` }); res.end(); return }
    const status = range.partial ? 206 : 200
    res.writeHead(status, {
      ...cors, 'content-type': layout.contentType, 'accept-ranges': 'bytes', 'content-length': String(range.end - range.start + 1),
      ...(status === 206 ? { 'content-range': `bytes ${range.start}-${range.end}/${total}` } : {})
    })
    let cursor = range.start
    try {
      if (cursor < layout.headerBuf.byteLength) {
        const hdrEnd = Math.min(range.end + 1, layout.headerBuf.byteLength)
        if (!res.write(layout.headerBuf.subarray(cursor, hdrEnd))) await waitDrain(res)
        cursor = hdrEnd
      }
      while (cursor <= range.end && !res.destroyed) {
        const idx = findSegmentIndex(cursor)
        if (idx < 0) break
        const seg = layout.segments[idx]
        const segEnd = Math.min(range.end, seg.virtEnd)
        const localStart = cursor - seg.virtStart, localEnd = segEnd - seg.virtStart
        if (seg.kind === 'audio') {
          const cluster = await readPatchedAudioCluster(seg)
          if (!res.write(cluster.subarray(localStart, localEnd + 1))) await waitDrain(res)
        } else await pipeVideoSlice(seg.upstreamStart + localStart, seg.upstreamStart + localEnd, res)
        cursor = segEnd + 1
      }
      if (!res.destroyed && !res.writableEnded) res.end()
    } catch (err) {
      void err
      if (!res.destroyed) res.destroy()
    }
  }

  return { layout, serve }
}
