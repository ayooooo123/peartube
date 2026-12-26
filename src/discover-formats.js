// Format selection, audio-track scoring, stream metadata, and upstream Range helpers
// shared by discover-video.js, virtual-webm.js, and hls-ts.js.

import b4a from 'b4a'
import { openUpstreamStream, sanitizeProxyHeaders } from './external/http-client.js'

const RETRY_DELAYS_MS = [200, 600, 1400]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function audioTrackScore(f) {
  let score = 0
  const track = f?.audioTrack
  const trackId = String(track?.id || '').toLowerCase()
  const display = String(track?.displayName || f?.formatNote || f?.note || '').toLowerCase()
  const lang = String(f?.lang || f?.language || '').toLowerCase()
  const isOriginal =
    /\boriginal\b|\borig\b/.test(display) || /orig/.test(lang) || trackId.endsWith('.4')
  const isDubbed =
    track?.isAutoDubbed === true ||
    trackId.endsWith('.10') ||
    /\bdubbed\b|\bdescriptive\b/.test(display)
  if (track?.audioIsDefault === true || f?.isDefault === true) score += 1000
  if (isOriginal) score += 500
  if (isDubbed) score -= 400
  else if ((track?.audioIsDefault === false || f?.isDefault === false) && !isOriginal) score -= 250
  if (!track && !lang && f?.isDefault == null) score += 200
  if (/^en\b/.test(lang) || /^en\b/.test(trackId) || /\benglish\b/.test(display)) score += 100
  const xtags = String(f?.xtags || '').toLowerCase()
  const url = String(f?.url || '')
  if (
    f?.isDrc === true ||
    xtags.includes('drc') ||
    url.includes('drc=1') ||
    url.includes('drc%3D1')
  ) {
    score -= 20
  }
  return score
}

function describeStreamEntry(entry, token) {
  if (!entry) return null
  const streamUrl = `/v1/discover/stream/${token}`
  if (entry.kind === 'virtual-webm') {
    return {
      streamUrl,
      container: 'webm',
      video: 'vp9',
      audio: 'opus',
      height: Number(entry.height) || 0,
      hls: false,
      contentType: 'video/webm'
    }
  }
  if (entry.kind === 'hls-ts') {
    return {
      url: entry.directUrl || entry.playlistUrl || streamUrl,
      streamUrl,
      container: 'ts',
      video: 'h264',
      audio: 'aac',
      height: Number(entry.height) || 0,
      hls: true,
      contentType: 'application/x-mpegURL'
    }
  }
  const ct = String(entry.contentType || 'video/mp4').toLowerCase()
  const isAudio = ct.startsWith('audio/')
  const isWebm = ct.includes('webm')
  let video = isWebm ? 'vp9' : 'h264'
  if (isAudio) video = 'none'
  return {
    url: entry.directUrl || entry.resolved?.url || streamUrl,
    streamUrl,
    container: isWebm ? 'webm' : 'mp4',
    video,
    audio: isWebm ? 'opus' : 'aac',
    height: Number(entry.height) || 0,
    hls: false,
    contentType: entry.contentType || 'video/mp4'
  }
}

function buildRangeRequestTarget(rawUrl, start, end) {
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

function readStreamChunks(up, needBytes, onAbort = null) {
  return new Promise((resolve) => {
    const parts = []
    let got = 0
    let err = null
    let settled = false
    const finish = () => {
      if (!settled) {
        settled = true
        if (unsub) unsub()
        resolve({ buf: b4a.concat(parts), got, err })
      }
    }
    const unsub =
      typeof onAbort === 'function'
        ? onAbort(() => {
            err = Object.assign(new Error('Aborted'), { aborted: true })
            up.req?.destroy?.()
            finish()
          })
        : null
    up.res.on('data', (chunk) => {
      if (settled) return
      const take = Math.min(chunk.byteLength, needBytes - got)
      if (take > 0) {
        parts.push(take === chunk.byteLength ? chunk : chunk.subarray(0, take))
        got += take
      }
      if (got >= needBytes) {
        up.req?.destroy?.()
        finish()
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

async function fetchRangeBytes(
  getUrl,
  start,
  end,
  {
    headers = {},
    allowPrivate = false,
    openStream = openUpstreamStream,
    refresh = null,
    agent = false,
    onAbort = null,
    timeoutMs = 15_000
  } = {}
) {
  const expected = end - start + 1
  const out = []
  const refreshSt = new Set([401, 403, 404, 410])
  const retrySt = new Set([408, 425, 429, 500, 502, 503, 504])
  let cursor = start
  let attempt = 0
  let refreshed = false
  while (cursor <= end) {
    const { url, useQueryRange } = buildRangeRequestTarget(
      typeof getUrl === 'function' ? getUrl() : getUrl,
      cursor,
      end
    )
    const reqHeaders = useQueryRange
      ? { ...headers }
      : { ...headers, range: `bytes=${cursor}-${end}` }
    let up
    try {
      up = await openStream(url, {
        method: 'GET',
        headers: reqHeaders,
        allowPrivate,
        timeoutMs,
        agent,
        onAbort
      })
    } catch (err) {
      if (err?.aborted) throw err
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt++])
        continue
      }
      throw err
    }
    // refresh(position) returns null when the caller already refreshed for that position.
    const pending = refreshSt.has(up.status) && !refreshed && refresh?.(cursor)
    if (pending) {
      up.res?.resume?.()
      up.req?.destroy?.()
      refreshed = true
      await pending
      continue
    }
    if (retrySt.has(up.status) && attempt < RETRY_DELAYS_MS.length) {
      up.res?.resume?.()
      up.req?.destroy?.()
      await sleep(RETRY_DELAYS_MS[attempt++])
      continue
    }
    if (
      up.status < 200 ||
      up.status >= 300 ||
      (cursor > 0 && !useQueryRange && up.status === 200)
    ) {
      up.res?.resume?.()
      up.req?.destroy?.()
      if (cursor > 0 && !useQueryRange && up.status === 200 && attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt++])
        continue
      }
      throw Object.assign(new Error(`Upstream answered HTTP ${up.status}`), { status: up.status })
    }
    const { buf, got, err } = await readStreamChunks(up, end - cursor + 1, onAbort)
    if (err?.aborted) throw err
    if (got > 0) {
      out.push(buf)
      cursor += got
    }
    if (cursor > end) break
    if (attempt < RETRY_DELAYS_MS.length) {
      await sleep(RETRY_DELAYS_MS[attempt++])
      continue
    }
    throw err || new Error(`Upstream truncated (${cursor - start}/${expected} bytes)`)
  }
  return b4a.concat(out)
}

function pickPreferredAudio(list) {
  if (!Array.isArray(list) || !list.length) return null
  let best = list[0]
  let bestScore = audioTrackScore(best)
  let bestBr = Number(best?.averageBitrate || best?.bitrate || best?.tbr) || 0
  for (let i = 1; i < list.length; i++) {
    const cur = list[i]
    const sc = audioTrackScore(cur)
    const br = Number(cur?.averageBitrate || cur?.bitrate || cur?.tbr) || 0
    if (sc > bestScore || (sc === bestScore && br > bestBr)) {
      best = cur
      bestScore = sc
      bestBr = br
    }
  }
  return best
}

function buildUbitQualities(info, registerStream, qualityLabelFor) {
  const rawFormats = Array.isArray(info?.formats) ? info.formats : []
  const isTimeline = (f) =>
    String(f?.id || '')
      .toLowerCase()
      .startsWith('timeline-')
  const isHls = (f) => Boolean(f?.url) && (f.proto === 'hls' || /\.m3u8(\?|$|&)/i.test(f.url))
  const byHeight = (a, b) => (Number(b.height) || 0) - (Number(a.height) || 0)
  const directMuxed = rawFormats
    .filter(
      (f) => f?.url && !isTimeline(f) && !isHls(f) && f.vcodec !== 'none' && f.acodec !== 'none'
    )
    .sort(byHeight)
  const hlsMuxed = rawFormats
    .filter(
      (f) => f?.url && !isTimeline(f) && isHls(f) && f.vcodec !== 'none' && f.acodec !== 'none'
    )
    .sort(byHeight)
  const audioFmts = rawFormats
    .filter(
      (f) => f?.url && !isTimeline(f) && !isHls(f) && f.vcodec === 'none' && f.acodec !== 'none'
    )
    .sort(
      (a, b) =>
        audioTrackScore(b) - audioTrackScore(a) ||
        (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0)
    )
  const webmAudio = pickPreferredAudio(
    audioFmts.filter((f) => f.ext === 'webm' && Number(f.filesize) > 0)
  )
  const webmVideos = webmAudio
    ? rawFormats
        .filter(
          (f) =>
            f?.url &&
            !isTimeline(f) &&
            !isHls(f) &&
            f.ext === 'webm' &&
            f.vcodec !== 'none' &&
            f.acodec === 'none' &&
            Number(f.filesize) > 0 &&
            Number(f.height) > 0
        )
        .sort(byHeight)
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
      id: `${h}p`,
      label: qualityLabelFor(h, Number(f.fps) || 0),
      height: h,
      codec: 'vp9+opus',
      streamUrl: registerStream({
        kind: 'virtual-webm',
        videoId: String(info.id || ''),
        videoItag: Number(f.id) || 0,
        audioItag: Number(webmAudio.id) || 0,
        videoUrl: f.url,
        videoSize: Number(f.filesize),
        videoIndexEnd: 0,
        audioUrl: webmAudio.url,
        audioSize: Number(webmAudio.filesize),
        audioIndexEnd: 0,
        chapters: [],
        headers: { ...sanitizeProxyHeaders(webmAudio.headers), ...sanitizeProxyHeaders(f.headers) },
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
    const headers = sanitizeProxyHeaders(f.headers)
    const resolved = {
      url: f.url,
      filename: `${info.id || 'video'}.${ext}`,
      sizeBytes: Number(f.filesize) || 0,
      headers
    }
    const codec = ext === 'mp4' ? 'h264+aac' : 'vp9+opus'
    const label = id.endsWith('-mp4')
      ? qualityLabelFor(h, Number(f.fps) || 0, 'MP4')
      : qualityLabelFor(h, Number(f.fps) || 0)
    qualities.push({
      id,
      label,
      height: h,
      codec,
      directUrl: f.url,
      streamUrl: registerStream({
        kind: 'http',
        resolved,
        contentType: ext === 'webm' ? 'video/webm' : 'video/mp4',
        headers,
        height: h,
        directUrl: f.url
      })
    })
  }
  for (const f of hlsMuxed) {
    const h = Number(f.height) || 720
    if (seenHls.has(h)) continue
    seenHls.add(h)
    const id = seen.has(h) ? `${h}p-hls` : `${h}p`
    seen.add(h)
    qualities.push({
      id,
      label: qualityLabelFor(h, Number(f.fps) || 0),
      height: h,
      codec: 'mpegts',
      directUrl: f.url,
      streamUrl: registerStream({
        kind: 'hls-ts',
        playlistUrl: f.url,
        headers: sanitizeProxyHeaders(f.headers),
        height: h,
        directUrl: f.url
      })
    })
  }
  qualities.sort((a, b) => (b.height || 0) - (a.height || 0))
  if (audioFmts[0]) {
    const m4aHi = pickPreferredAudio(
      audioFmts.filter(
        (f) => (f.ext === 'm4a' || f.ext === 'mp4') && (Number(f.bitrate) || 0) >= 96_000
      )
    )
    const af = m4aHi || audioFmts[0]
    const ext = af.ext || 'm4a'
    const headers = sanitizeProxyHeaders(af.headers)
    const resolved = {
      url: af.url,
      filename: `${info.id || 'audio'}.${ext}`,
      sizeBytes: Number(af.filesize) || 0,
      headers
    }
    qualities.push({
      id: 'audio',
      label: 'Audio only',
      height: 0,
      codec: ext,
      directUrl: af.url,
      streamUrl: registerStream({
        kind: 'http',
        resolved,
        contentType: ext === 'webm' ? 'audio/webm' : 'audio/mp4',
        headers,
        directUrl: af.url
      })
    })
  }
  return qualities
}

function buildDirectQualities(streams, registerStream) {
  return (streams || []).map((s) => {
    const isHls = Boolean(s.hls || /\.m3u8(\?|$|&)/i.test(String(s.url || '')))
    const entry = isHls
      ? { kind: 'hls-ts', playlistUrl: s.url, headers: {}, height: s.height, directUrl: s.url }
      : {
          kind: 'http',
          resolved: { url: s.url, filename: s.filename, sizeBytes: s.sizeBytes || 0 },
          contentType: 'video/mp4',
          headers: {},
          height: s.height,
          directUrl: s.url
        }
    return {
      id: s.id,
      label: s.label,
      height: s.height,
      codec: s.codec,
      directUrl: s.url,
      streamUrl: registerStream(entry)
    }
  })
}

export {
  audioTrackScore,
  buildDirectQualities,
  buildRangeRequestTarget,
  buildUbitQualities,
  describeStreamEntry,
  fetchRangeBytes,
  pickPreferredAudio
}
