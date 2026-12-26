// Zero-ffmpeg Virtual Interleaved WebM/Matroska HTTP Range Muxer.
// Combines separate video-only WebM (VP9 720p-4K) and audio-only WebM (Opus) into one
// seekable Matroska/WebM HTTP byte stream with mid-slice resume and URL refresh.
import b4a from 'b4a'
import { createGuardedHttpsAgent, openUpstreamStream } from './external/http-client.js'
import { buildRangeRequestTarget, fetchRangeBytes } from './hls-ts.js'
import {
  ID_CLUSTER,
  ID_CUES,
  ID_SEGMENT,
  buildVirtualWebmLayout,
  encodeId,
  encodeUint,
  encodeVintSize,
  parseWebmInitAndCues,
  patchAudioClusterTrackNumber,
  readEbmlId,
  readEbmlSize
} from './virtual-webm-layout.js'

export {
  buildRangeRequestTarget,
  buildVirtualWebmLayout,
  encodeId,
  encodeUint,
  encodeVintSize,
  parseWebmInitAndCues,
  patchAudioClusterTrackNumber,
  readEbmlId,
  readEbmlSize
}

const MAX_VIDEO_SPAN = 8 * 1024 * 1024
const AUDIO_CLUSTER_CACHE_MAX = 64
const UPSTREAM_TIMEOUT_MS = 15_000
const RETRY_DELAYS_MS = [150, 450, 1000]
const REFRESH_STATUS = new Set([401, 403, 404, 410])
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504])

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function coalesceVideoRun(segments, startIdx, rangeEnd, upEnd, segEnd) {
  let idx = startIdx
  let nextUpEnd = upEnd
  let nextSegEnd = segEnd
  while (nextSegEnd < rangeEnd && idx + 1 < segments.length) {
    const next = segments[idx + 1]
    if (
      next.kind !== 'video' ||
      next.upstreamStart !== nextUpEnd + 1 ||
      next.virtStart !== nextSegEnd + 1
    ) {
      break
    }
    const clampedEnd = Math.min(rangeEnd, next.virtEnd)
    nextUpEnd += clampedEnd - next.virtStart + 1
    nextSegEnd = clampedEnd
    idx++
  }
  return { upEnd: nextUpEnd, segEnd: nextSegEnd }
}

function parseRangeHeader(rawHeader, total) {
  if (!rawHeader) return { start: 0, end: total - 1, partial: false }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rawHeader).trim())
  if (!m || (!m[1] && !m[2])) return null
  if (!m[1] && m[2]) {
    const suffix = Number(m[2])
    return !Number.isSafeInteger(suffix) || suffix <= 0
      ? null
      : { start: Math.max(0, total - suffix), end: total - 1, partial: true }
  }
  const start = Number(m[1])
  if (!Number.isSafeInteger(start) || start < 0 || start >= total) return null
  const reqEnd = m[2] ? Number(m[2]) : Math.min(total - 1, start + MAX_VIDEO_SPAN - 1)
  if (!Number.isSafeInteger(reqEnd) || reqEnd < start) return null
  return { start, end: Math.min(reqEnd, total - 1, start + MAX_VIDEO_SPAN - 1), partial: true }
}

function waitDrain(res) {
  return new Promise((resolve, reject) => {
    if (res.destroyed) return reject(new Error('Client disconnected'))
    const onDrain = () => {
      res.removeListener('close', onClose)
      resolve()
    }
    const onClose = () => {
      res.removeListener('drain', onDrain)
      reject(new Error('Client disconnected'))
    }
    res.once('drain', onDrain)
    res.once('close', onClose)
  })
}

function pipeAttemptToClient(up, res, needBytes, beforeWrite) {
  return new Promise((resolve) => {
    let written = 0,
      err = null,
      settled = false
    const onClientClose = () => {
      up.req?.destroy?.()
      finish()
    }
    const finish = () => {
      if (settled) return
      settled = true
      res.removeListener('close', onClientClose)
      resolve({ written, err })
    }
    res.once('close', onClientClose)
    up.res.on('data', (chunk) => {
      if (res.destroyed || written >= needBytes) {
        up.req?.destroy?.()
        return
      }
      const take = Math.min(chunk.byteLength, needBytes - written)
      written += take
      beforeWrite()
      if (!res.write(take === chunk.byteLength ? chunk : chunk.subarray(0, take))) {
        up.res.pause()
        waitDrain(res).then(
          () => up.res.resume(),
          () => {
            up.req?.destroy?.()
            finish()
          }
        )
      }
    })
    up.res.once('error', (e) => {
      err = e
      finish()
    })
    up.res.once('end', finish)
    up.res.once('close', finish)
  })
}

async function fetchWebmHeaderAuto(getUrl, totalSize, indexEnd, fetchOpts) {
  const maxByte = Math.max(0, Number(totalSize) - 1)
  if (Number(indexEnd) > 0)
    return fetchRangeBytes(getUrl, 0, Math.min(maxByte, Number(indexEnd)), fetchOpts)
  const end0 = Math.min(maxByte, 65535),
    buf = await fetchRangeBytes(getUrl, 0, end0, fetchOpts)
  let pos = 0,
    needEnd = end0
  while (pos < buf.byteLength) {
    const id = readEbmlId(buf, pos),
      sz = id && readEbmlSize(buf, pos + id.len)
    if (!sz) break
    const dataStart = pos + id.len + sz.len
    if (id.id === ID_SEGMENT) {
      for (let p = dataStart; p < buf.byteLength;) {
        const cid = readEbmlId(buf, p),
          csz = cid && readEbmlSize(buf, p + cid.len)
        if (!csz || csz.size < 0 || cid.id === ID_CLUSTER) break
        const nextP = p + cid.len + csz.len + csz.size
        if (cid.id === ID_CUES) {
          needEnd = Math.min(maxByte, nextP - 1)
          break
        }
        p = nextP
      }
      break
    }
    if (sz.size < 0) break
    pos = dataStart + sz.size
  }
  return needEnd > end0
    ? b4a.concat([buf, await fetchRangeBytes(getUrl, end0 + 1, needEnd, fetchOpts)])
    : buf
}

export async function createVirtualWebmSession({
  videoUrl,
  videoSize,
  videoIndexEnd,
  audioUrl,
  audioSize,
  audioIndexEnd,
  chapters = [],
  headers = {},
  allowPrivate = false,
  openStream = openUpstreamStream,
  onRefresh = null
}) {
  const urls = { video: videoUrl, audio: audioUrl }
  let refreshInFlight = null
  const refresh =
    typeof onRefresh === 'function'
      ? () => {
          if (!refreshInFlight)
            refreshInFlight = Promise.resolve(onRefresh())
              .then((n) => {
                if (n?.videoUrl) urls.video = n.videoUrl
                if (n?.audioUrl) urls.audio = n.audioUrl
              })
              .finally(() => {
                refreshInFlight = null
              })
          return refreshInFlight
        }
      : null
  // Each track refreshes its URLs at most once for a refused upstream position, until the
  // track serves bytes at that position. A player that keeps asking for a range the fresh
  // URL refuses too then gets the refusal at once, not a new mint for each retry.
  const refused = { video: new Set(), audio: new Set() }
  const refreshAt = (track) =>
    refresh &&
    ((pos) => {
      if (refused[track].has(pos)) return null
      refused[track].add(pos)
      return refresh()
    })
  const served = (track, from, to) => {
    for (const pos of refused[track]) if (pos >= from && pos < to) refused[track].delete(pos)
  }
  const refreshVideo = refreshAt('video')
  const agent = openStream === openUpstreamStream ? createGuardedHttpsAgent(allowPrivate) : false
  const videoOpts = { headers, allowPrivate, openStream, refresh: refreshVideo, agent }
  const audioOpts = { headers, allowPrivate, openStream, refresh: refreshAt('audio'), agent }
  const [vHdr, aHdr] = await Promise.all([
    fetchWebmHeaderAuto(() => urls.video, videoSize, videoIndexEnd, videoOpts),
    fetchWebmHeaderAuto(() => urls.audio, audioSize, audioIndexEnd, audioOpts)
  ])
  const layout = buildVirtualWebmLayout({
    videoParsed: parseWebmInitAndCues(vHdr, Number(videoSize)),
    audioParsed: parseWebmInitAndCues(aHdr, Number(audioSize)),
    chapters
  })
  const audioCache = new Map(),
    audioInFlight = new Map()

  function findSegmentIndex(virtOffset) {
    const segs = layout.segments
    let lo = 0,
      hi = segs.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1
      if (virtOffset < segs[mid].virtStart) hi = mid - 1
      else if (virtOffset > segs[mid].virtEnd) lo = mid + 1
      else return mid
    }
    return -1
  }

  async function readPatchedAudioCluster(seg) {
    const hit = audioCache.get(seg.upstreamStart)
    if (hit) return hit
    let pending = audioInFlight.get(seg.upstreamStart)
    if (!pending) {
      pending = fetchRangeBytes(
        () => urls.audio,
        seg.upstreamStart,
        seg.upstreamStart + seg.size - 1,
        audioOpts
      )
        .then((raw) => {
          served('audio', seg.upstreamStart, seg.upstreamStart + seg.size)
          const patched = patchAudioClusterTrackNumber(raw, 0x82)
          audioCache.set(seg.upstreamStart, patched)
          while (audioCache.size > AUDIO_CLUSTER_CACHE_MAX)
            audioCache.delete(audioCache.keys().next().value)
          return patched
        })
        .finally(() => {
          audioInFlight.delete(seg.upstreamStart)
        })
      audioInFlight.set(seg.upstreamStart, pending)
    }
    return pending
  }

  const onAbort = (res) => (fn) =>
    res.destroyed ? (fn(), null) : (res.once('close', fn), () => res.removeListener('close', fn))
  const closeUp = (up) => {
    up.res?.resume?.()
    up.req?.destroy?.()
  }

  async function pipeVideoSlice(sliceStart, sliceEnd, res, beforeWrite) {
    let cursor = sliceStart,
      attempt = 0,
      refreshed = false
    const abort = onAbort(res)
    while (cursor <= sliceEnd && !res.destroyed) {
      const { url, useQueryRange } = buildRangeRequestTarget(urls.video, cursor, sliceEnd)
      const reqHeaders = useQueryRange
        ? { ...headers }
        : { ...headers, range: `bytes=${cursor}-${sliceEnd}` }
      let up
      try {
        up = await openStream(url, {
          method: 'GET',
          headers: reqHeaders,
          allowPrivate,
          timeoutMs: UPSTREAM_TIMEOUT_MS,
          agent,
          onAbort: abort
        })
      } catch (err) {
        if (res.destroyed || err?.aborted) return
        if (attempt < RETRY_DELAYS_MS.length) {
          await sleep(RETRY_DELAYS_MS[attempt++])
          continue
        }
        throw err
      }
      if (res.destroyed) {
        closeUp(up)
        return
      }
      const pending = REFRESH_STATUS.has(up.status) && !refreshed && refreshVideo?.(cursor)
      if (pending) {
        closeUp(up)
        refreshed = true
        await pending
        continue
      }
      if (RETRYABLE_STATUS.has(up.status) && attempt < RETRY_DELAYS_MS.length) {
        closeUp(up)
        await sleep(RETRY_DELAYS_MS[attempt++])
        continue
      }
      if (
        up.status < 200 ||
        up.status >= 300 ||
        (cursor > 0 && !useQueryRange && up.status === 200)
      ) {
        closeUp(up)
        throw Object.assign(new Error(`Video upstream answered HTTP ${up.status}`), {
          status: up.status
        })
      }
      const { written, err } = await pipeAttemptToClient(
        up,
        res,
        sliceEnd - cursor + 1,
        beforeWrite
      )
      served('video', cursor, cursor + written)
      cursor += written
      if (cursor > sliceEnd || res.destroyed) return
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt++])
        continue
      }
      throw err || new Error(`Video upstream truncated at ${cursor}/${sliceEnd}`)
    }
  }

  async function serve(req, res, cors = {}) {
    const total = layout.totalBytes
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        ...cors,
        'content-type': layout.contentType,
        'accept-ranges': 'bytes',
        'content-length': String(total)
      })
      res.end()
      return
    }
    const range = parseRangeHeader(req.headers.range, total)
    if (!range) {
      res.writeHead(416, { ...cors, 'content-range': `bytes */${total}` })
      res.end()
      return
    }
    const status = range.partial ? 206 : 200
    // The head waits for the first byte, so a range whose upstream fails before then can still
    // answer with a status. A connection closed without one reads as a dead peer to the player.
    let headSent = false
    const sendHead = () => {
      if (headSent) return
      headSent = true
      res.writeHead(status, {
        ...cors,
        'content-type': layout.contentType,
        'accept-ranges': 'bytes',
        'content-length': String(range.end - range.start + 1),
        ...(status === 206 ? { 'content-range': `bytes ${range.start}-${range.end}/${total}` } : {})
      })
    }
    let cursor = range.start
    try {
      if (cursor < layout.headerBuf.byteLength) {
        const hdrEnd = Math.min(range.end + 1, layout.headerBuf.byteLength)
        sendHead()
        if (!res.write(layout.headerBuf.subarray(cursor, hdrEnd))) await waitDrain(res)
        cursor = hdrEnd
      }
      // Prefetch up to 3 audio clusters touched by this range so video streaming overlaps with audio fetches.
      let prefCursor = cursor
      let prefCount = 0
      while (prefCursor <= range.end && prefCount < 3) {
        const pIdx = findSegmentIndex(prefCursor)
        if (pIdx < 0) break
        const pSeg = layout.segments[pIdx]
        if (pSeg.kind === 'audio') {
          readPatchedAudioCluster(pSeg).catch(() => null)
          prefCount++
        }
        prefCursor = pSeg.virtEnd + 1
      }
      while (cursor <= range.end && !res.destroyed) {
        const idx = findSegmentIndex(cursor)
        if (idx < 0) break
        const seg = layout.segments[idx]
        let segEnd = Math.min(range.end, seg.virtEnd)
        const localStart = cursor - seg.virtStart
        const localEnd = segEnd - seg.virtStart
        if (seg.kind === 'audio') {
          const cluster = await readPatchedAudioCluster(seg)
          sendHead()
          if (!res.write(cluster.subarray(localStart, localEnd + 1))) await waitDrain(res)
        } else {
          const upStart = seg.upstreamStart + localStart
          const run = coalesceVideoRun(
            layout.segments,
            idx,
            range.end,
            seg.upstreamStart + localEnd,
            segEnd
          )
          segEnd = run.segEnd
          await pipeVideoSlice(upStart, run.upEnd, res, sendHead)
        }
        cursor = segEnd + 1
      }
      if (!res.destroyed && !res.writableEnded) {
        sendHead()
        res.end()
      }
    } catch (err) {
      if (res.destroyed) return
      // Bytes already went out under the 206 head, so only a short body can signal the failure.
      if (headSent) {
        res.destroy()
        return
      }
      const upstreamStatus = Number(err?.status)
      res.writeHead(upstreamStatus >= 400 && upstreamStatus <= 599 ? upstreamStatus : 502, {
        ...cors,
        'content-type': 'application/json'
      })
      res.end(JSON.stringify({ error: String(err?.message || err) }))
    }
  }

  return { layout, serve }
}
