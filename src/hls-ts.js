// Virtual MPEG-TS HTTP Range proxy for VOD HLS `.ts` playlists (e.g. Rumble `chunklist.m3u8`).
// Maps contiguous virtual byte offsets onto upstream segment ranges (`r_range=` or `#EXT-X-BYTERANGE`)
// so `NativePlayer` (`oxideav-mpegts`) can play and seek HLS VOD streams over `/v1/discover/stream/:token`.

import b4a from 'b4a'
import { createGuardedHttpsAgent, openUpstreamStream } from './external/http-client.js'

const MAX_PARTIAL_BYTES = 4 * 1024 * 1024
const CACHE_BLOCK_SIZE = 256 * 1024
const MAX_CACHE_BLOCKS = 32
const RETRY_DELAYS_MS = [200, 600, 1400]
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseRRangeSize (segUrl) {
  try {
    const raw = new URL(segUrl).searchParams.get('r_range') || ''
    const m = /^(\d+)-(\d+)$/.exec(raw.trim())
    if (!m) return 0
    const start = Number(m[1]), end = Number(m[2])
    return end >= start ? (end - start + 1) : 0
  } catch { return 0 }
}

function parseMasterBestVariant (playlistUrl, body) {
  let bestBw = -1, bestUrl = '', pendingBw = null
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const m = /BANDWIDTH=(\d+)/i.exec(line)
      pendingBw = m ? Number(m[1]) : 0
      continue
    }
    if (line.startsWith('#') || pendingBw === null) continue
    const bw = pendingBw
    pendingBw = null
    try {
      const resolved = new URL(line, playlistUrl).toString()
      if (bw >= bestBw) { bestBw = bw; bestUrl = resolved }
    } catch {
      continue
    }
  }
  return bestUrl
}

function parseHlsTsSegments (playlistUrl, body) {
  const segments = []
  let offset = 0, allSized = true, pendingBr = null, nextBrOff = 0, hasEndlist = false, mediaSequence = 0, targetDuration = 4
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line === '#EXT-X-ENDLIST' || line.startsWith('#EXT-X-ENDLIST:')) { hasEndlist = true; continue }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = Number(line.slice(22).trim())
      if (Number.isFinite(seq) && seq >= 0) mediaSequence = Math.floor(seq)
      continue
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      const td = Number(line.slice(22).trim())
      if (Number.isFinite(td) && td > 0) targetDuration = td
      continue
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const [lenStr, offStr] = line.slice(17).trim().split('@')
      const len = Number(lenStr)
      if (Number.isFinite(len) && len > 0) pendingBr = { len, off: offStr !== undefined ? Number(offStr) : null }
      continue
    }
    if (line.startsWith('#')) continue
    const url = new URL(line, playlistUrl).toString()
    let size = 0, upstreamOffset = 0
    if (pendingBr) {
      size = pendingBr.len
      upstreamOffset = pendingBr.off !== null && Number.isFinite(pendingBr.off) ? pendingBr.off : nextBrOff
      nextBrOff = upstreamOffset + size
      pendingBr = null
    } else {
      size = parseRRangeSize(url)
      if (!size) allSized = false
    }
    segments.push({ url, offset, size, upstreamOffset, mediaSequence: mediaSequence + segments.length })
    offset += size
  }
  if (!segments.length) throw Object.assign(new Error('HLS playlist contains no media segments'), { status: 502 })
  return { segments, totalSize: allSized ? offset : 0, isLive: !hasEndlist && !allSized, mediaSequence, targetDuration }
}

function parseClientRange (header, total) {
  const m = /^bytes=(\d*)-(\d*)/i.exec(String(header || '').trim())
  if (!m || total <= 0 || (!m[1] && !m[2])) return null
  if (!m[1]) {
    const suffix = Number(m[2])
    return Number.isFinite(suffix) && suffix > 0 ? [Math.max(0, total - suffix), total - 1] : null
  }
  const start = Number(m[1])
  if (!Number.isFinite(start) || start >= total) return null
  const end = m[2] ? Math.min(total - 1, Number(m[2])) : (total - 1)
  return end >= start ? [start, end] : null
}

function waitDrainOrClose (res) {
  return new Promise(resolve => {
    const done = () => {
      res.removeListener?.('drain', done)
      res.removeListener?.('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

function makeAbortHook (res) {
  return fn => {
    if (res.destroyed) { fn(); return null }
    res.once('close', fn)
    return () => res.removeListener?.('close', fn)
  }
}

async function fetchText (url, headers, allowPrivate, agent = false) {
  const { status, req: upReq, res: stream } = await openUpstreamStream(url, { headers, allowPrivate, agent, timeoutMs: 15_000 })
  if (status < 200 || status >= 300) {
    stream?.resume?.()
    upReq?.destroy?.()
    throw Object.assign(new Error(`HLS playlist returned HTTP ${status}`), { status: 502 })
  }
  const chunks = []
  let bytes = 0
  try {
    for await (const raw of stream) {
      const chunk = typeof raw === 'string' ? b4a.from(raw) : raw
      bytes += chunk.length
      if (bytes > 4 * 1024 * 1024) {
        stream.destroy?.()
        upReq?.destroy?.()
        throw Object.assign(new Error('HLS playlist too large'), { status: 502 })
      }
      chunks.push(chunk)
    }
  } catch (err) {
    stream?.destroy?.()
    upReq?.destroy?.()
    throw err
  }
  return b4a.toString(b4a.concat(chunks), 'utf8')
}

function findSegmentIndex (segments, offset) {
  let lo = 0, hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const seg = segments[mid]
    if (offset < seg.offset) hi = mid - 1
    else if (offset >= seg.offset + seg.size) lo = mid + 1
    else return mid
  }
  return -1
}

async function fetchVirtualRange (segments, vStart, vEnd, opts) {
  const parts = []
  let idx = findSegmentIndex(segments, vStart)
  for (; idx >= 0 && idx < segments.length; idx++) {
    const seg = segments[idx]
    if (seg.offset > vEnd) break
    const segStart = Math.max(0, vStart - seg.offset)
    const segEnd = Math.min(seg.size - 1, vEnd - seg.offset)
    const buf = await fetchRangeBytes(seg.url, seg.upstreamOffset + segStart, seg.upstreamOffset + segEnd, {
      headers: opts.headers,
      allowPrivate: opts.allowPrivate,
      agent: opts.agent || false,
      timeoutMs: 20_000
    })
    parts.push(buf)
  }
  return parts.length === 1 ? parts[0] : b4a.concat(parts)
}

async function streamSegmentToRes (segUrl, opts, res, onAbort) {
  const { status, req: upReq, res: stream } = await openUpstreamStream(segUrl, { headers: opts.headers, allowPrivate: opts.allowPrivate, agent: opts.agent || false, onAbort, timeoutMs: 20_000 })
  if (status < 200 || status >= 300) { stream?.resume?.(); upReq?.destroy?.(); return false }
  const onClose = () => { stream.destroy?.(); upReq?.destroy?.() }
  res.once('close', onClose)
  try {
    for await (const raw of stream) {
      if (res.destroyed) { onClose(); return false }
      const chunk = typeof raw === 'string' ? b4a.from(raw) : raw
      if (!res.write(chunk)) await waitDrainOrClose(res)
    }
    return true
  } finally { res.removeListener?.('close', onClose) }
}

async function serveUnbounded (segments, opts, req, res, cors) {
  res.writeHead(200, { ...cors, 'content-type': 'video/mp2t' })
  if (req.method === 'HEAD') { res.end(); return }
  const onAbort = makeAbortHook(res)
  for (const seg of segments) {
    if (res.destroyed || !(await streamSegmentToRes(seg.url, opts, res, onAbort))) break
  }
  if (!res.destroyed) res.end()
}

function waitLivePollOrClose (ms, res) {
  return new Promise(resolve => {
    if (res.destroyed) { resolve(); return }
    const done = () => { clearTimeout(timer); res.removeListener?.('close', done); resolve() }
    res.once('close', done)
    const timer = setTimeout(done, ms)
  })
}

async function serveLive ({ activeUrl, parsed, opts }, req, res, cors) {
  res.writeHead(200, { ...cors, 'content-type': 'video/mp2t' })
  if (req.method === 'HEAD') { res.end(); return }
  const onAbort = makeAbortHook(res)
  let current = parsed, lastSeq = null, firstIter = true, pollErrors = 0
  while (!res.destroyed) {
    if (!firstIter) {
      const waitMs = Math.max(1000, Math.min(3000, Math.round((current.targetDuration || 4) * 500)))
      await waitLivePollOrClose(waitMs, res)
      if (res.destroyed) return
      try {
        current = parseHlsTsSegments(activeUrl, await fetchText(activeUrl, opts.headers, opts.allowPrivate, opts.agent))
        pollErrors = 0
      } catch {
        if (++pollErrors >= 6) break
        continue
      }
    }
    firstIter = false
    const nextSegs = lastSeq === null
      ? current.segments.slice(Math.max(0, current.segments.length - 3))
      : current.segments.filter(s => s.mediaSequence > lastSeq)
    for (const seg of nextSegs) {
      if (res.destroyed) return
      await streamSegmentToRes(seg.url, opts, res, onAbort).catch(() => false)
      lastSeq = seg.mediaSequence
    }
    if (!current.isLive) break
  }
  if (!res.destroyed) res.end()
}

function audioTrackScore (f) {
  let score = 0
  const track = f?.audioTrack
  const trackId = String(track?.id || '').toLowerCase()
  const display = String(track?.displayName || f?.formatNote || f?.note || '').toLowerCase()
  const lang = String(f?.lang || f?.language || '').toLowerCase()
  const isOriginal = /\boriginal\b|\borig\b/.test(display) || /orig/.test(lang) || trackId.endsWith('.4')
  const isDubbed = track?.isAutoDubbed === true || trackId.endsWith('.10') || /\bdubbed\b|\bdescriptive\b/.test(display)
  if (track?.audioIsDefault === true || f?.isDefault === true) score += 1000
  if (isOriginal) score += 500
  if (isDubbed) score -= 400
  else if ((track?.audioIsDefault === false || f?.isDefault === false) && !isOriginal) score -= 250
  if (!track && !lang && f?.isDefault == null) score += 200
  if (/^en\b/.test(lang) || /^en\b/.test(trackId) || /\benglish\b/.test(display)) score += 100
  const xtags = String(f?.xtags || '').toLowerCase()
  const url = String(f?.url || '')
  if (f?.isDrc === true || xtags.includes('drc') || url.includes('drc=1') || url.includes('drc%3D1')) score -= 20
  return score
}

function describeStreamEntry (entry, token) {
  if (!entry) return null
  const streamUrl = `/v1/discover/stream/${token}`
  if (entry.kind === 'virtual-webm') {
    return { streamUrl, container: 'webm', video: 'vp9', audio: 'opus', height: Number(entry.height) || 0, hls: false, contentType: 'video/webm' }
  }
  if (entry.kind === 'hls-ts') {
    return { url: entry.directUrl || entry.playlistUrl || streamUrl, streamUrl, container: 'ts', video: 'h264', audio: 'aac', height: Number(entry.height) || 0, hls: true, contentType: 'application/x-mpegURL' }
  }
  const ct = String(entry.contentType || 'video/mp4').toLowerCase()
  const isAudio = ct.startsWith('audio/'), isWebm = ct.includes('webm')
  let video = isWebm ? 'vp9' : 'h264'
  if (isAudio) video = 'none'
  return { url: entry.directUrl || entry.resolved?.url || streamUrl, streamUrl, container: isWebm ? 'webm' : 'mp4', video, audio: isWebm ? 'opus' : 'aac', height: Number(entry.height) || 0, hls: false, contentType: entry.contentType || 'video/mp4' }
}

function buildRangeRequestTarget (rawUrl, start, end) {
  try {
    const u = new URL(rawUrl)
    if (u.hostname.endsWith('.googlevideo.com') && u.pathname.includes('/videoplayback')) {
      u.searchParams.set('range', `${start}-${end}`)
      return { url: u.toString(), useQueryRange: true }
    }
  } catch (err) {
    void err
  }
  return { url: rawUrl, useQueryRange: false }
}

function readStreamChunks (up, needBytes, onAbort = null) {
  return new Promise(resolve => {
    const parts = []
    let got = 0, err = null, settled = false
    const finish = () => { if (!settled) { settled = true; if (unsub) unsub(); resolve({ buf: b4a.concat(parts), got, err }) } }
    const unsub = typeof onAbort === 'function' ? onAbort(() => { err = Object.assign(new Error('Aborted'), { aborted: true }); up.req?.destroy?.(); finish() }) : null
    up.res.on('data', chunk => {
      if (settled) return
      const take = Math.min(chunk.byteLength, needBytes - got)
      if (take > 0) { parts.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take)); got += take }
      if (got >= needBytes) { up.req?.destroy?.(); finish() }
    })
    up.res.once('error', e => { err = e; finish() })
    up.res.once('end', finish)
    up.res.once('close', finish)
  })
}

async function fetchRangeBytes (getUrl, start, end, { headers = {}, allowPrivate = false, openStream = openUpstreamStream, refresh = null, agent = false, onAbort = null, timeoutMs = 15_000 } = {}) {
  const expected = end - start + 1, out = []
  const refreshSt = new Set([401, 403, 404, 410]), retrySt = new Set([408, 425, 429, 500, 502, 503, 504])
  let cursor = start, attempt = 0, refreshed = false
  while (cursor <= end) {
    const { url, useQueryRange } = buildRangeRequestTarget(typeof getUrl === 'function' ? getUrl() : getUrl, cursor, end)
    const reqHeaders = useQueryRange ? { ...headers } : { ...headers, range: `bytes=${cursor}-${end}` }
    let up
    try { up = await openStream(url, { method: 'GET', headers: reqHeaders, allowPrivate, timeoutMs, agent, onAbort }) }
    catch (err) {
      if (err?.aborted) throw err
      if (attempt < RETRY_DELAYS_MS.length) { await sleep(RETRY_DELAYS_MS[attempt++]); continue }
      throw err
    }
    if (refreshSt.has(up.status) && refresh && !refreshed) { up.res?.resume?.(); up.req?.destroy?.(); refreshed = true; await refresh(); continue }
    if (retrySt.has(up.status) && attempt < RETRY_DELAYS_MS.length) { up.res?.resume?.(); up.req?.destroy?.(); await sleep(RETRY_DELAYS_MS[attempt++]); continue }
    if (up.status < 200 || up.status >= 300 || (cursor > 0 && !useQueryRange && up.status === 200)) {
      up.res?.resume?.(); up.req?.destroy?.()
      if (cursor > 0 && !useQueryRange && up.status === 200 && attempt < RETRY_DELAYS_MS.length) { await sleep(RETRY_DELAYS_MS[attempt++]); continue }
      throw Object.assign(new Error(`Upstream answered HTTP ${up.status}`), { status: up.status })
    }
    const { buf, got, err } = await readStreamChunks(up, end - cursor + 1, onAbort)
    if (err?.aborted) throw err
    if (got > 0) { out.push(buf); cursor += got }
    if (cursor > end) break
    if (attempt < RETRY_DELAYS_MS.length) { await sleep(RETRY_DELAYS_MS[attempt++]); continue }
    throw err || new Error(`Upstream truncated (${cursor - start}/${expected} bytes)`)
  }
  return b4a.concat(out)
}

function pickPreferredAudio (list) {
  if (!Array.isArray(list) || !list.length) return null
  let best = list[0]
  let bestScore = audioTrackScore(best)
  let bestBr = Number(best?.averageBitrate || best?.bitrate || best?.tbr) || 0
  for (let i = 1; i < list.length; i++) {
    const cur = list[i]
    const sc = audioTrackScore(cur)
    const br = Number(cur?.averageBitrate || cur?.bitrate || cur?.tbr) || 0
    if (sc > bestScore || (sc === bestScore && br > bestBr)) {
      best = cur; bestScore = sc; bestBr = br
    }
  }
  return best
}

function buildUbitQualities (info, registerStream, qualityLabelFor) {
  const rawFormats = Array.isArray(info?.formats) ? info.formats : []
  const isTimeline = f => String(f?.id || '').toLowerCase().startsWith('timeline-')
  const isHls = f => Boolean(f?.url) && (f.proto === 'hls' || /\.m3u8(\?|$|&)/i.test(f.url))
  const byHeight = (a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
  const directMuxed = rawFormats.filter(f => f?.url && !isTimeline(f) && !isHls(f) && f.vcodec !== 'none' && f.acodec !== 'none').sort(byHeight)
  const hlsMuxed = rawFormats.filter(f => f?.url && !isTimeline(f) && isHls(f) && f.vcodec !== 'none' && f.acodec !== 'none').sort(byHeight)
  const audioFmts = rawFormats.filter(f => f?.url && !isTimeline(f) && !isHls(f) && f.vcodec === 'none' && f.acodec !== 'none')
    .sort((a, b) => (audioTrackScore(b) - audioTrackScore(a)) || ((Number(b.bitrate) || 0) - (Number(a.bitrate) || 0)))
  const webmAudio = pickPreferredAudio(audioFmts.filter(f => f.ext === 'webm' && Number(f.filesize) > 0))
  const webmVideos = webmAudio
    ? rawFormats.filter(f => f?.url && !isTimeline(f) && !isHls(f) && f.ext === 'webm' && f.vcodec !== 'none' && f.acodec === 'none' && Number(f.filesize) > 0 && Number(f.height) > 0).sort(byHeight)
    : []
  const seen = new Set()
  const seenMp4 = new Set()
  const seenHls = new Set()
  const qualities = []
  for (const f of webmVideos) {
    const h = Number(f.height) || 0
    if (!h || seen.has(h)) continue
    seen.add(h)
    qualities.push({
      id: `${h}p`, label: qualityLabelFor(h, Number(f.fps) || 0), height: h, codec: 'vp9+opus',
      streamUrl: registerStream({
        kind: 'virtual-webm', videoId: String(info.id || ''), videoItag: Number(f.id) || 0, audioItag: Number(webmAudio.id) || 0,
        videoUrl: f.url, videoSize: Number(f.filesize), videoIndexEnd: 0,
        audioUrl: webmAudio.url, audioSize: Number(webmAudio.filesize), audioIndexEnd: 0, chapters: [], headers: {},
        height: h
      })
    })
  }
  for (const f of directMuxed) {
    const h = Number(f.height) || 720
    const ext = f.ext === 'webm' ? 'webm' : 'mp4'
    if (ext === 'webm' && seen.has(h)) continue
    if (ext === 'mp4' && seenMp4.has(h)) continue
    if (ext === 'mp4') seenMp4.add(h)
    const id = seen.has(h) ? `${h}p-mp4` : `${h}p`
    seen.add(h)
    const resolved = { url: f.url, filename: `${info.id || 'video'}.${ext}`, sizeBytes: Number(f.filesize) || 0 }
    const codec = ext === 'mp4' ? 'h264+aac' : 'vp9+opus'
    const label = id.endsWith('-mp4') ? qualityLabelFor(h, Number(f.fps) || 0, 'MP4') : qualityLabelFor(h, Number(f.fps) || 0)
    qualities.push({
      id, label, height: h, codec, directUrl: f.url,
      streamUrl: registerStream({ kind: 'http', resolved, contentType: ext === 'webm' ? 'video/webm' : 'video/mp4', headers: {}, height: h, directUrl: f.url })
    })
  }
  for (const f of hlsMuxed) {
    const h = Number(f.height) || 720
    if (seenHls.has(h)) continue
    seenHls.add(h)
    const id = seen.has(h) ? `${h}p-hls` : `${h}p`
    seen.add(h)
    qualities.push({
      id, label: qualityLabelFor(h, Number(f.fps) || 0), height: h, codec: 'mpegts', directUrl: f.url,
      streamUrl: registerStream({ kind: 'hls-ts', playlistUrl: f.url, headers: {}, height: h, directUrl: f.url })
    })
  }
  qualities.sort((a, b) => (b.height || 0) - (a.height || 0))
  if (audioFmts[0]) {
    const m4aHi = pickPreferredAudio(audioFmts.filter(f => (f.ext === 'm4a' || f.ext === 'mp4') && (Number(f.bitrate) || 0) >= 96_000))
    const af = m4aHi || audioFmts[0]
    const ext = af.ext || 'm4a'
    const resolved = { url: af.url, filename: `${info.id || 'audio'}.${ext}`, sizeBytes: Number(af.filesize) || 0 }
    qualities.push({ id: 'audio', label: 'Audio only', height: 0, codec: ext, directUrl: af.url, streamUrl: registerStream({ kind: 'http', resolved, contentType: ext === 'webm' ? 'audio/webm' : 'audio/mp4', headers: {}, directUrl: af.url }) })
  }
  return qualities
}

async function createHlsTsSession ({ playlistUrl, headers = {}, allowPrivate = false }) {
  const agent = createGuardedHttpsAgent(allowPrivate)
  let activeUrl = playlistUrl, body = ''
  for (let hop = 0; hop < 2; hop++) {
    body = await fetchText(activeUrl, headers, allowPrivate, agent)
    if (hop === 0 && body.includes('#EXT-X-STREAM-INF:')) {
      const variant = parseMasterBestVariant(activeUrl, body)
      if (variant) { activeUrl = variant; continue }
    }
    break
  }
  const parsed = parseHlsTsSegments(activeUrl, body)
  const { segments, totalSize, isLive } = parsed

  const netOpts = { headers, allowPrivate, agent }
  const blockCache = new Map()
  const inFlight = new Map()

  function getBlock (blockIdx) {
    if (blockCache.has(blockIdx)) {
      const hit = blockCache.get(blockIdx)
      blockCache.delete(blockIdx)
      blockCache.set(blockIdx, hit)
      return Promise.resolve(hit)
    }
    const existing = inFlight.get(blockIdx)
    if (existing) return existing
    const bStart = blockIdx * CACHE_BLOCK_SIZE
    const bEnd = Math.min(totalSize - 1, bStart + CACHE_BLOCK_SIZE - 1)
    const p = fetchVirtualRange(segments, bStart, bEnd, netOpts).then(buf => {
      inFlight.delete(blockIdx)
      blockCache.set(blockIdx, buf)
      while (blockCache.size > MAX_CACHE_BLOCKS) blockCache.delete(blockCache.keys().next().value)
      return buf
    }, err => {
      inFlight.delete(blockIdx)
      throw err
    })
    inFlight.set(blockIdx, p)
    return p
  }

  async function serve (req, res, cors = {}) {
    if (isLive) return serveLive({ activeUrl, parsed, opts: netOpts }, req, res, cors)
    if (totalSize === 0) return serveUnbounded(segments, netOpts, req, res, cors)
    let status = 200, start = 0, end = totalSize - 1
    if (req.headers.range) {
      const parsed = parseClientRange(req.headers.range, totalSize)
      if (!parsed) { res.writeHead(416, { ...cors, 'content-range': `bytes */${totalSize}` }); res.end(); return }
      status = 206; start = parsed[0]; end = Math.min(parsed[1], start + MAX_PARTIAL_BYTES - 1, totalSize - 1)
    }
    const outHeaders = { ...cors, 'content-type': 'video/mp2t', 'accept-ranges': 'bytes', 'content-length': String(end - start + 1) }
    if (status === 206) outHeaders['content-range'] = `bytes ${start}-${end}/${totalSize}`
    res.writeHead(status, outHeaders)
    if (req.method === 'HEAD') { res.end(); return }
    let cursor = start
    while (cursor <= end && !res.destroyed) {
      const blkIdx = Math.floor(cursor / CACHE_BLOCK_SIZE)
      const blkStart = blkIdx * CACHE_BLOCK_SIZE
      const nextStart = (blkIdx + 1) * CACHE_BLOCK_SIZE
      if (nextStart < totalSize && end - start + 1 >= CACHE_BLOCK_SIZE && !blockCache.has(blkIdx + 1) && !inFlight.has(blkIdx + 1)) {
        getBlock(blkIdx + 1).catch(() => {})
      }
      let blk
      try { blk = await getBlock(blkIdx) } catch {
        if (!res.destroyed) res.destroy()
        return
      }
      if (res.destroyed) return
      const sliceStart = cursor - blkStart
      const sliceEnd = Math.min(blk.byteLength - 1, end - blkStart)
      if (sliceEnd < sliceStart) { if (!res.destroyed) res.destroy(); return }
      const chunk = sliceStart === 0 && sliceEnd === blk.byteLength - 1 ? blk : blk.subarray(sliceStart, sliceEnd + 1)
      cursor += chunk.byteLength
      if (!res.write(chunk)) await waitDrainOrClose(res)
    }
    if (!res.destroyed) res.end()
  }

  return { segments, totalSize, serve }
}

export { audioTrackScore, buildRangeRequestTarget, buildUbitQualities, createHlsTsSession, describeStreamEntry, fetchRangeBytes, parseHlsTsSegments, pickPreferredAudio }
