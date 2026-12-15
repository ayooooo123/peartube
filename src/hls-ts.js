// Virtual MPEG-TS HTTP Range proxy for VOD HLS `.ts` playlists (e.g. Rumble `chunklist.m3u8`).
// Maps contiguous virtual byte offsets onto upstream segment ranges (`r_range=` or `#EXT-X-BYTERANGE`)
// so `NativePlayer` (`oxideav-mpegts`) can play and seek HLS VOD streams over `/v1/discover/stream/:token`.

import b4a from 'b4a'
import { createGuardedHttpsAgent, openUpstreamStream } from './external/http-client.js'
import {
  audioTrackScore,
  buildDirectQualities,
  buildRangeRequestTarget,
  buildUbitQualities,
  describeStreamEntry,
  fetchRangeBytes,
  pickPreferredAudio
} from './discover-formats.js'
import { createTsRebaser } from './ts-rebase.js'

const MAX_PARTIAL_BYTES = 4 * 1024 * 1024
const MAX_PLAYLIST_BYTES = 16 * 1024 * 1024
const CACHE_BLOCK_SIZE = 256 * 1024
const MAX_CACHE_BLOCKS = 32
const LIVE_SNAPSHOT_STALE_MS = 2000

function parseRRangeSize(segUrl) {
  try {
    const raw = new URL(segUrl).searchParams.get('r_range') || ''
    const m = /^(\d+)-(\d+)$/.exec(raw.trim())
    if (!m) return 0
    const start = Number(m[1]),
      end = Number(m[2])
    return end >= start ? end - start + 1 : 0
  } catch {
    return 0
  }
}

function parseMasterBestVariant(playlistUrl, body) {
  let bestBw = -1,
    bestUrl = '',
    pendingBw = null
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
      if (bw >= bestBw) {
        bestBw = bw
        bestUrl = resolved
      }
    } catch {
      continue
    }
  }
  return bestUrl
}

function parseHlsTsSegments(playlistUrl, body) {
  const segments = []
  let offset = 0,
    allSized = true,
    pendingBr = null,
    nextBrOff = 0,
    hasEndlist = false,
    mediaSequence = 0,
    targetDuration = 4,
    pendingDiscontinuity = false
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) continue
    if (line === '#EXT-X-ENDLIST' || line.startsWith('#EXT-X-ENDLIST:')) {
      hasEndlist = true
      continue
    }
    if (line === '#EXT-X-DISCONTINUITY') {
      pendingDiscontinuity = true
      continue
    }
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
      if (Number.isFinite(len) && len > 0)
        pendingBr = { len, off: offStr !== undefined ? Number(offStr) : null }
      continue
    }
    if (line.startsWith('#')) continue
    const url = new URL(line, playlistUrl).toString()
    let size = 0,
      upstreamOffset = 0
    if (pendingBr) {
      size = pendingBr.len
      upstreamOffset =
        pendingBr.off !== null && Number.isFinite(pendingBr.off) ? pendingBr.off : nextBrOff
      nextBrOff = upstreamOffset + size
      pendingBr = null
    } else {
      size = parseRRangeSize(url)
      if (!size) allSized = false
    }
    segments.push({
      url,
      offset,
      size,
      upstreamOffset,
      mediaSequence: mediaSequence + segments.length,
      discontinuity: pendingDiscontinuity
    })
    pendingDiscontinuity = false
    offset += size
  }
  if (!segments.length)
    throw Object.assign(new Error('HLS playlist contains no media segments'), { status: 502 })
  return {
    segments,
    totalSize: allSized ? offset : 0,
    isLive: !hasEndlist && !allSized,
    mediaSequence,
    targetDuration
  }
}

function parseClientRange(header, total) {
  const m = /^bytes=(\d*)-(\d*)/i.exec(String(header || '').trim())
  if (!m || total <= 0 || (!m[1] && !m[2])) return null
  if (!m[1]) {
    const suffix = Number(m[2])
    return Number.isFinite(suffix) && suffix > 0 ? [Math.max(0, total - suffix), total - 1] : null
  }
  const start = Number(m[1])
  if (!Number.isFinite(start) || start >= total) return null
  const end = m[2] ? Math.min(total - 1, Number(m[2])) : total - 1
  return end >= start ? [start, end] : null
}

function waitDrainOrClose(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.removeListener?.('drain', done)
      res.removeListener?.('close', done)
      resolve()
    }
    res.once('drain', done)
    res.once('close', done)
  })
}

function makeAbortHook(res) {
  return (fn) => {
    if (res.destroyed) {
      fn()
      return null
    }
    res.once('close', fn)
    return () => res.removeListener?.('close', fn)
  }
}

async function fetchText(url, headers, allowPrivate, agent = false) {
  const {
    status,
    url: finalUrl,
    req: upReq,
    res: stream
  } = await openUpstreamStream(url, { headers, allowPrivate, agent, timeoutMs: 15_000 })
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
      if (bytes > MAX_PLAYLIST_BYTES) {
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
  return { url: finalUrl || url, text: b4a.toString(b4a.concat(chunks), 'utf8') }
}

function findSegmentIndex(segments, offset) {
  let lo = 0,
    hi = segments.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const seg = segments[mid]
    if (offset < seg.offset) hi = mid - 1
    else if (offset >= seg.offset + seg.size) lo = mid + 1
    else return mid
  }
  return -1
}

async function fetchVirtualRange(segments, vStart, vEnd, opts) {
  const parts = []
  let idx = findSegmentIndex(segments, vStart)
  for (; idx >= 0 && idx < segments.length; idx++) {
    const seg = segments[idx]
    if (seg.offset > vEnd) break
    const segStart = Math.max(0, vStart - seg.offset)
    const segEnd = Math.min(seg.size - 1, vEnd - seg.offset)
    const buf = await fetchRangeBytes(
      seg.url,
      seg.upstreamOffset + segStart,
      seg.upstreamOffset + segEnd,
      {
        headers: opts.headers,
        allowPrivate: opts.allowPrivate,
        agent: opts.agent || false,
        timeoutMs: 20_000
      }
    )
    parts.push(buf)
  }
  return parts.length === 1 ? parts[0] : b4a.concat(parts)
}

async function streamSegmentToRes(segUrl, opts, res, onAbort, transform = null) {
  const {
    status,
    req: upReq,
    res: stream
  } = await openUpstreamStream(segUrl, {
    headers: opts.headers,
    allowPrivate: opts.allowPrivate,
    agent: opts.agent || false,
    onAbort,
    timeoutMs: 20_000
  })
  if (status < 200 || status >= 300) {
    stream?.resume?.()
    upReq?.destroy?.()
    return false
  }
  const onClose = () => {
    stream.destroy?.()
    upReq?.destroy?.()
  }
  res.once('close', onClose)
  try {
    for await (const raw of stream) {
      if (res.destroyed) {
        onClose()
        return false
      }
      const chunk = typeof raw === 'string' ? b4a.from(raw) : raw
      const out = transform ? transform(chunk) : chunk
      if (out.byteLength && !res.write(out)) await waitDrainOrClose(res)
    }
    return true
  } finally {
    res.removeListener?.('close', onClose)
  }
}

async function serveUnbounded(segments, opts, req, res, cors) {
  res.writeHead(200, { ...cors, 'content-type': 'video/mp2t' })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const onAbort = makeAbortHook(res)
  for (const seg of segments) {
    if (res.destroyed || !(await streamSegmentToRes(seg.url, opts, res, onAbort))) break
  }
  if (!res.destroyed) res.end()
}

function waitLivePollOrClose(ms, res) {
  return new Promise((resolve) => {
    if (res.destroyed) {
      resolve()
      return
    }
    const done = () => {
      clearTimeout(timer)
      res.removeListener?.('close', done)
      resolve()
    }
    res.once('close', done)
    const timer = setTimeout(done, ms)
  })
}

async function serveLive(liveState, req, res, cors) {
  res.writeHead(200, { ...cors, 'content-type': 'video/mp2t', 'cache-control': 'no-store' })
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const { activeUrl, opts } = liveState
  const onAbort = makeAbortHook(res)
  const rebaser = createTsRebaser()
  let current = liveState.parsed
  let activeBaseUrl = activeUrl
  let lastSeq = null,
    firstIter = true,
    pollErrors = 0
  const stale = liveState.usedOnce || Date.now() - liveState.parsedAt > LIVE_SNAPSHOT_STALE_MS
  liveState.usedOnce = true
  if (stale) {
    try {
      const fresh = await fetchText(activeUrl, opts.headers, opts.allowPrivate, opts.agent)
      activeBaseUrl = fresh.url
      current = parseHlsTsSegments(activeBaseUrl, fresh.text)
      liveState.parsed = current
      liveState.parsedAt = Date.now()
    } catch {
      pollErrors += 1
    }
  }
  while (!res.destroyed) {
    if (!firstIter) {
      const waitMs = Math.max(1000, Math.min(3000, Math.round((current.targetDuration || 4) * 500)))
      await waitLivePollOrClose(waitMs, res)
      if (res.destroyed) return
      try {
        const fetched = await fetchText(activeUrl, opts.headers, opts.allowPrivate, opts.agent)
        activeBaseUrl = fetched.url
        current = parseHlsTsSegments(activeBaseUrl, fetched.text)
        liveState.parsed = current
        liveState.parsedAt = Date.now()
        pollErrors = 0
      } catch {
        if (++pollErrors >= 6) break
        continue
      }
    }
    firstIter = false
    const nextSegs =
      lastSeq === null
        ? current.segments.slice(Math.max(0, current.segments.length - 3))
        : current.segments.filter((s) => s.mediaSequence > lastSeq)
    for (const seg of nextSegs) {
      if (res.destroyed) return
      if (seg.discontinuity && lastSeq !== null) rebaser.markDiscontinuity()
      await streamSegmentToRes(seg.url, opts, res, onAbort, (c) => rebaser.push(c)).catch(
        () => false
      )
      const pending = rebaser.flushPending()
      if (pending.byteLength && !res.destroyed && !res.write(pending)) {
        await waitDrainOrClose(res)
      }
      lastSeq = seg.mediaSequence
    }
    if (!current.isLive) break
  }
  if (!res.destroyed) {
    const tail = rebaser.flush()
    if (tail.byteLength) res.write(tail)
    res.end()
  }
}

async function createHlsTsSession({ playlistUrl, headers = {}, allowPrivate = false }) {
  const agent = createGuardedHttpsAgent(allowPrivate)
  let activeUrl = playlistUrl,
    body = '',
    parsed
  try {
    for (let hop = 0; hop < 2; hop++) {
      const fetched = await fetchText(activeUrl, headers, allowPrivate, agent)
      activeUrl = fetched.url
      body = fetched.text
      if (hop === 0 && body.includes('#EXT-X-STREAM-INF:')) {
        const variant = parseMasterBestVariant(activeUrl, body)
        if (variant) {
          activeUrl = variant
          continue
        }
      }
      break
    }
    parsed = parseHlsTsSegments(activeUrl, body)
  } catch (err) {
    agent?.destroy?.()
    throw err
  }
  const { segments, totalSize, isLive } = parsed

  const netOpts = { headers, allowPrivate, agent }
  const liveState = { activeUrl, parsed, parsedAt: Date.now(), usedOnce: false, opts: netOpts }
  const blockCache = new Map()
  const inFlight = new Map()

  function getBlock(blockIdx) {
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
    const p = fetchVirtualRange(segments, bStart, bEnd, netOpts).then(
      (buf) => {
        inFlight.delete(blockIdx)
        blockCache.set(blockIdx, buf)
        while (blockCache.size > MAX_CACHE_BLOCKS) blockCache.delete(blockCache.keys().next().value)
        return buf
      },
      (err) => {
        inFlight.delete(blockIdx)
        throw err
      }
    )
    inFlight.set(blockIdx, p)
    return p
  }

  async function serve(req, res, cors = {}) {
    if (isLive) return serveLive(liveState, req, res, cors)
    if (totalSize === 0) return serveUnbounded(segments, netOpts, req, res, cors)
    let status = 200,
      start = 0,
      end = totalSize - 1
    if (req.headers.range) {
      const parsed = parseClientRange(req.headers.range, totalSize)
      if (!parsed) {
        res.writeHead(416, { ...cors, 'content-range': `bytes */${totalSize}` })
        res.end()
        return
      }
      status = 206
      start = parsed[0]
      end = Math.min(parsed[1], start + MAX_PARTIAL_BYTES - 1, totalSize - 1)
    }
    const outHeaders = {
      ...cors,
      'content-type': 'video/mp2t',
      'accept-ranges': 'bytes',
      'content-length': String(end - start + 1)
    }
    if (status === 206) outHeaders['content-range'] = `bytes ${start}-${end}/${totalSize}`
    res.writeHead(status, outHeaders)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    let cursor = start
    while (cursor <= end && !res.destroyed) {
      const blkIdx = Math.floor(cursor / CACHE_BLOCK_SIZE)
      const blkStart = blkIdx * CACHE_BLOCK_SIZE
      const nextStart = (blkIdx + 1) * CACHE_BLOCK_SIZE
      if (
        nextStart < totalSize &&
        end - start + 1 >= CACHE_BLOCK_SIZE &&
        !blockCache.has(blkIdx + 1) &&
        !inFlight.has(blkIdx + 1)
      ) {
        getBlock(blkIdx + 1).catch(() => {})
      }
      let blk
      try {
        blk = await getBlock(blkIdx)
      } catch {
        if (!res.destroyed) res.destroy()
        return
      }
      if (res.destroyed) return
      const sliceStart = cursor - blkStart
      const sliceEnd = Math.min(blk.byteLength - 1, end - blkStart)
      if (sliceEnd < sliceStart) {
        if (!res.destroyed) res.destroy()
        return
      }
      const chunk =
        sliceStart === 0 && sliceEnd === blk.byteLength - 1
          ? blk
          : blk.subarray(sliceStart, sliceEnd + 1)
      cursor += chunk.byteLength
      if (!res.write(chunk)) await waitDrainOrClose(res)
    }
    if (!res.destroyed) res.end()
  }

  function close() {
    blockCache.clear()
    inFlight.clear()
    agent?.destroy?.()
  }

  return { segments, totalSize, serve, close }
}

export {
  audioTrackScore,
  buildDirectQualities,
  buildRangeRequestTarget,
  buildUbitQualities,
  createHlsTsSession,
  describeStreamEntry,
  fetchRangeBytes,
  parseHlsTsSegments,
  pickPreferredAudio
}
