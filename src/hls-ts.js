// Virtual MPEG-TS HTTP Range proxy for VOD HLS `.ts` playlists (e.g. Rumble `chunklist.m3u8`).
// Maps contiguous virtual byte offsets onto upstream segment ranges (`r_range=` or `#EXT-X-BYTERANGE`)
// so `NativePlayer` (`oxideav-mpegts`) can play and seek HLS VOD streams over `/v1/discover/stream/:token`.

import b4a from 'b4a'
import { openUpstreamStream } from './external/http-client.js'

const MAX_PARTIAL_BYTES = 4 * 1024 * 1024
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
  let offset = 0, allSized = true, pendingBr = null, nextBrOff = 0
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const [lenStr, offStr] = line.slice('#EXT-X-BYTERANGE:'.length).trim().split('@')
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
    segments.push({ url, offset, size, upstreamOffset })
    offset += size
  }
  if (!segments.length) throw Object.assign(new Error('HLS playlist contains no media segments'), { status: 502 })
  return { segments, totalSize: allSized ? offset : 0 }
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

async function fetchText (url, headers, allowPrivate) {
  const { status, stream } = await openUpstreamStream(url, { headers, allowPrivate, timeoutMs: 15_000 })
  const chunks = []
  let bytes = 0
  for await (const chunk of stream) {
    bytes += chunk.length
    if (bytes > 4 * 1024 * 1024) { stream.destroy(); throw Object.assign(new Error('HLS playlist too large'), { status: 502 }) }
    chunks.push(chunk)
  }
  if (status < 200 || status >= 300) throw Object.assign(new Error(`HLS playlist returned HTTP ${status}`), { status: 502 })
  return b4a.toString(b4a.concat(chunks), 'utf8')
}

async function drainSliceStream (stream, res, skipBytes, startCursor, segEnd) {
  let skip = skipBytes, cursor = startCursor
  for await (const rawChunk of stream) {
    if (res.destroyed) { stream.destroy(); return cursor }
    let chunk = rawChunk
    if (skip > 0) {
      if (chunk.length <= skip) { skip -= chunk.length; continue }
      chunk = chunk.subarray(skip)
      skip = 0
    }
    const want = segEnd - cursor + 1
    if (chunk.length > want) chunk = chunk.subarray(0, want)
    cursor += chunk.length
    if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve))
    if (cursor > segEnd) { stream.destroy(); break }
  }
  return cursor
}

async function pipeSegmentRange (seg, segStart, segEnd, opts, res) {
  let cursor = segStart, retry = 0
  while (cursor <= segEnd && !res.destroyed) {
    const upStart = seg.upstreamOffset + cursor
    const upEnd = seg.upstreamOffset + segEnd
    try {
      const { status, stream } = await openUpstreamStream(seg.url, {
        headers: { ...opts.headers, Range: `bytes=${upStart}-${upEnd}` },
        allowPrivate: opts.allowPrivate,
        timeoutMs: 20_000
      })
      if (status !== 206 && status !== 200) { stream.destroy(); throw new Error(`HLS segment HTTP ${status}`) }
      cursor = await drainSliceStream(stream, res, status === 200 ? upStart : 0, cursor, segEnd)
    } catch {
      if (retry >= RETRY_DELAYS_MS.length) {
        if (!res.destroyed) res.destroy()
        return false
      }
      await sleep(RETRY_DELAYS_MS[retry++])
    }
  }
  return !res.destroyed
}

async function serveUnbounded (segments, opts, req, res, cors) {
  res.writeHead(200, { ...cors, 'content-type': 'video/mp2t' })
  if (req.method === 'HEAD') { res.end(); return }
  for (const seg of segments) {
    if (res.destroyed) return
    const { status, stream } = await openUpstreamStream(seg.url, { headers: opts.headers, allowPrivate: opts.allowPrivate, timeoutMs: 20_000 })
    if (status < 200 || status >= 300) { stream.destroy(); break }
    for await (const chunk of stream) {
      if (res.destroyed) { stream.destroy(); return }
      if (!res.write(chunk)) await new Promise(resolve => res.once('drain', resolve))
    }
  }
  if (!res.destroyed) res.end()
}

function buildUbitQualities (info, registerStream, qualityLabelFor) {
  const rawFormats = Array.isArray(info?.formats) ? info.formats : []
  const isTimeline = f => String(f?.id || '').toLowerCase().startsWith('timeline-')
  const isHls = f => Boolean(f?.url) && (f.proto === 'hls' || /\.m3u8(\?|$|&)/i.test(f.url))
  const byHeight = (a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
  const directMuxed = rawFormats.filter(f => f?.url && !isTimeline(f) && !isHls(f) && f.vcodec !== 'none' && f.acodec !== 'none').sort(byHeight)
  const hlsMuxed = rawFormats.filter(f => f?.url && !isTimeline(f) && isHls(f) && f.vcodec !== 'none' && f.acodec !== 'none').sort(byHeight)
  const audioFmts = rawFormats.filter(f => f?.url && !isTimeline(f) && !isHls(f) && f.vcodec === 'none' && f.acodec !== 'none')
    .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))
  const webmAudio = audioFmts.find(f => f.ext === 'webm' && Number(f.filesize) > 0)
  const webmVideos = webmAudio
    ? rawFormats.filter(f => f?.url && !isTimeline(f) && !isHls(f) && f.ext === 'webm' && f.vcodec !== 'none' && f.acodec === 'none' && Number(f.filesize) > 0 && Number(f.height) > 0).sort(byHeight)
    : []
  const seen = new Set()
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
        audioUrl: webmAudio.url, audioSize: Number(webmAudio.filesize), audioIndexEnd: 0, chapters: [], headers: {}
      })
    })
  }
  for (const f of directMuxed) {
    const h = Number(f.height) || 720
    if (seen.has(h)) continue
    seen.add(h)
    const ext = f.ext === 'webm' ? 'webm' : 'mp4'
    const resolved = { url: f.url, filename: `${info.id || 'video'}.${ext}`, sizeBytes: Number(f.filesize) || 0 }
    qualities.push({ id: `${h}p`, label: qualityLabelFor(h, Number(f.fps) || 0), height: h, codec: ext, directUrl: f.url, streamUrl: registerStream({ kind: 'http', resolved, contentType: ext === 'webm' ? 'video/webm' : 'video/mp4', headers: {} }) })
  }
  for (const f of hlsMuxed) {
    const h = Number(f.height) || 720
    if (seen.has(h)) continue
    seen.add(h)
    qualities.push({ id: `${h}p`, label: qualityLabelFor(h, Number(f.fps) || 0), height: h, codec: 'mpegts', streamUrl: registerStream({ kind: 'hls-ts', playlistUrl: f.url, headers: {} }) })
  }
  qualities.sort((a, b) => (b.height || 0) - (a.height || 0))
  if (audioFmts[0]) {
    const m4aHi = audioFmts.find(f => (f.ext === 'm4a' || f.ext === 'mp4') && (Number(f.bitrate) || 0) >= 96_000)
    const af = m4aHi || audioFmts[0]
    const ext = af.ext || 'm4a'
    const resolved = { url: af.url, filename: `${info.id || 'audio'}.${ext}`, sizeBytes: Number(af.filesize) || 0 }
    qualities.push({ id: 'audio', label: 'Audio only', height: 0, codec: ext, directUrl: af.url, streamUrl: registerStream({ kind: 'http', resolved, contentType: ext === 'webm' ? 'audio/webm' : 'audio/mp4', headers: {} }) })
  }
  return qualities
}

async function createHlsTsSession ({ playlistUrl, headers = {}, allowPrivate = false }) {
  let activeUrl = playlistUrl, body = ''
  for (let hop = 0; hop < 2; hop++) {
    body = await fetchText(activeUrl, headers, allowPrivate)
    if (hop === 0 && body.includes('#EXT-X-STREAM-INF:')) {
      const variant = parseMasterBestVariant(activeUrl, body)
      if (variant) { activeUrl = variant; continue }
    }
    break
  }
  const { segments, totalSize } = parseHlsTsSegments(activeUrl, body)

  const netOpts = { headers, allowPrivate }

  async function serve (req, res, cors = {}) {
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
    let idx = segments.findIndex(seg => seg.offset + seg.size > start)
    for (; idx >= 0 && idx < segments.length; idx++) {
      const seg = segments[idx]
      if (seg.offset > end || res.destroyed) break
      const ok = await pipeSegmentRange(seg, Math.max(0, start - seg.offset), Math.min(seg.size - 1, end - seg.offset), netOpts, res)
      if (!ok) return
    }
    if (!res.destroyed) res.end()
  }

  return { segments, totalSize, serve }
}

export { buildUbitQualities, createHlsTsSession, parseHlsTsSegments }
