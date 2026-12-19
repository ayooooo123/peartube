// Ephemeral Range-capable HTTP, embedded BitTorrent, and NNTP/yEnc stream proxy.
// Keeps upstream debrid tokens and raw URLs private from players while supporting full HTTP
// Range, HEAD, CORS, and clean upstream teardown on client disconnect.
import { PEER_SOURCE_HEADER } from '../acquire-http.js'
import { createHlsTsSession } from '../hls-ts.js'
import { buildInternalStreamUrl, openLoopbackTorrentRequest } from './embedded-torrent.js'
import { sanitizeProxyHeaders } from './http-client.js'
import { serveHttpProxiedStream } from './http-proxy.js'
import { readNntpStreamRange } from './usenet.js'

const TORRENT_CHUNK_BYTES = 512 * 1024
const hlsSessions = new WeakMap()

export function isHlsPlaylistUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return false
  try {
    const u = new URL(rawUrl)
    if (/\.m3u8$/i.test(u.pathname)) return true
    if (/\.m3u8(?:$|[/?#&])/i.test(u.pathname + u.search)) return true
  } catch (err) {
    void err
  }
  return /\.m3u8(?:$|[?#&])/i.test(rawUrl)
}

export function resolveDirectCandidate(candidate) {
  const headers = sanitizeProxyHeaders(candidate.headers)
  const provider = candidate.indexers?.[0] || 'direct'
  const sizeBytes = Number(candidate.sizeBytes) || 0
  if (isHlsPlaylistUrl(candidate.directUrl)) {
    const baseName = String(candidate.filename || candidate.title || 'stream').replace(
      /\.m3u8$/i,
      ''
    )
    return {
      kind: 'hls-ts',
      playlistUrl: candidate.directUrl,
      headers,
      filename: /\.ts$/i.test(baseName) ? baseName : `${baseName}.ts`,
      sizeBytes,
      provider
    }
  }
  return {
    kind: 'http',
    url: candidate.directUrl,
    headers,
    filename: candidate.filename || `${candidate.title || 'stream'}.mkv`,
    sizeBytes,
    provider
  }
}

export function directPlayUrlFor(resolved) {
  if (!resolved || resolved.kind !== 'http' || !resolved.url) return ''
  if (resolved.headers && Object.keys(resolved.headers).length) return ''
  return resolved.url
}

export function resolveSaveUpstreamUrl({ resolved, target, requestOrigin = '', token = '' }) {
  if (resolved.kind === 'hls-ts' || isHlsPlaylistUrl(resolved.url)) {
    throw Object.assign(new Error('HLS playlist streams cannot be saved directly to PearTube'), {
      status: 400
    })
  }
  if (resolved.kind === 'torrent' && resolved.sessionId) {
    if (target === 'relay') {
      if (!requestOrigin) {
        throw Object.assign(
          new Error(
            'Local torrent streams cannot be forwarded by URL to a remote home relay; save locally instead'
          ),
          { status: 400 }
        )
      }
      return `${requestOrigin.replace(/\/+$/, '')}/v1/external/stream/${token}`
    }
    return buildInternalStreamUrl(token)
  }
  if (resolved.kind === 'http' && resolved.url) return resolved.url
  throw Object.assign(
    new Error('Only HTTP or embedded BitTorrent streams can be ingested directly right now'),
    { status: 400 }
  )
}

export function releaseProxiedStreamSession(resolved) {
  if (!resolved || typeof resolved !== 'object') return
  const pending = hlsSessions.get(resolved)
  if (!pending) return
  hlsSessions.delete(resolved)
  Promise.resolve(pending)
    .then((session) => session?.close?.())
    .catch(() => {})
}

async function serveHlsTsStream({ resolved, req, res, cors, allowPrivateUrls }) {
  const playlistUrl = resolved.playlistUrl || resolved.url || ''
  if (!playlistUrl) {
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(400, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Missing HLS playlist URL' }))
    }
    return
  }
  let sessionPromise = hlsSessions.get(resolved)
  if (!sessionPromise) {
    sessionPromise = createHlsTsSession({
      playlistUrl,
      headers: sanitizeProxyHeaders(resolved.headers),
      allowPrivate: allowPrivateUrls
    })
    hlsSessions.set(resolved, sessionPromise)
  }
  try {
    const session = await sessionPromise
    if (hlsSessions.get(resolved) !== sessionPromise) {
      session?.close?.()
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(404, { ...cors, 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: 'Stream session expired' }))
      }
      return
    }
    return await session.serve(req, res, cors)
  } catch (err) {
    if (hlsSessions.get(resolved) === sessionPromise) hlsSessions.delete(resolved)
    if (!res.headersSent && !res.destroyed) {
      res.writeHead(Number(err?.status) || 502, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(err?.message || err) }))
    }
  }
}

function guessContentType(filename) {
  const low = String(filename || '').toLowerCase()
  if (low.endsWith('.mp4') || low.endsWith('.m4v')) return 'video/mp4'
  if (low.endsWith('.webm')) return 'video/webm'
  if (low.endsWith('.mov')) return 'video/quicktime'
  if (low.endsWith('.avi')) return 'video/x-msvideo'
  if (low.endsWith('.ts') || low.endsWith('.m2ts')) return 'video/mp2t'
  return 'video/x-matroska'
}

function parseByteRange(header, totalSize) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim())
  if (!m) return null
  if (!m[1] && !m[2]) return null
  let start = m[1] ? Number(m[1]) : 0
  let end = m[2] ? Number(m[2]) : totalSize - 1
  if (!m[1] && m[2]) {
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize)
    return null
  end = Math.min(end, totalSize - 1)
  if (end < start) return null
  return { start, end }
}

async function serveNntpRange(resolved, contentType, req, res, cors) {
  const total = resolved.sizeBytes || 0
  const range = req.headers.range
    ? parseByteRange(req.headers.range, total)
    : { start: 0, end: Math.max(0, total - 1) }
  if (!range || total <= 0) {
    res.writeHead(416, { ...cors, 'content-range': `bytes */${total}` })
    res.end()
    return
  }
  const len = range.end - range.start + 1
  const status = req.headers.range ? 206 : 200
  const hdrs = {
    ...cors,
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'content-length': String(len)
  }
  if (status === 206) hdrs['content-range'] = `bytes ${range.start}-${range.end}/${total}`
  res.writeHead(status, hdrs)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  try {
    const chunk = await readNntpStreamRange(resolved, range.start, range.end)
    if (!res.destroyed) res.end(chunk)
  } catch (err) {
    void err
    if (!res.destroyed) res.destroy()
  }
}

function forwardLoopbackUpstream(upstream, contentType, req, res, cors) {
  const code = upstream.status || 200
  if (code >= 400) {
    upstream.res.resume?.()
    upstream.req.destroy()
    res.writeHead(code, {
      ...cors,
      ...(code === 416 && upstream.headers['content-range']
        ? { 'content-range': upstream.headers['content-range'] }
        : {}),
      'content-type': 'application/json'
    })
    res.end(JSON.stringify({ error: `Torrent upstream answered HTTP ${code}` }))
    return
  }
  // A relay saving this stream reads the header and waits for peers instead of calling a quiet stretch a stall.
  const outHeaders = { ...cors, 'accept-ranges': 'bytes', [PEER_SOURCE_HEADER]: 'bittorrent' }
  for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
    if (upstream.headers[h] !== undefined) outHeaders[h] = upstream.headers[h]
  }
  if (!outHeaders['content-type'] || outHeaders['content-type'] === 'application/octet-stream') {
    outHeaders['content-type'] = contentType
  }
  res.writeHead(code, outHeaders)
  if (req.method === 'HEAD') {
    upstream.res.resume?.()
    upstream.req.destroy()
    res.end()
    return
  }
  res.flushHeaders?.()
  upstream.res.once('error', () => {
    if (!res.destroyed) res.destroy()
  })
  upstream.res.once('close', () => {
    if (!upstream.res.complete && !res.writableEnded && !res.destroyed) res.destroy()
  })
  res.once('close', () => upstream.req.destroy())
  upstream.res.pipe(res)
}

function waitDrainOrAbort(res, controller) {
  return new Promise((resolve, reject) => {
    if (controller.aborted || res.destroyed) return reject(new Error('Client disconnected'))
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onClose = () => {
      cleanup()
      reject(new Error('Client disconnected'))
    }
    const cleanup = () => {
      res.removeListener('drain', onDrain)
      res.removeListener('close', onClose)
    }
    res.once('drain', onDrain)
    res.once('close', onClose)
  })
}

async function serveTorrentReadRange({ resolved, torrent, contentType, req, res, cors }) {
  const total = Number(resolved.sizeBytes) || 0
  if (total === 0 && req.method === 'HEAD' && !req.headers.range) {
    res.writeHead(200, {
      ...cors,
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'content-length': '0'
    })
    res.end()
    return
  }
  const range = req.headers.range
    ? parseByteRange(req.headers.range, total)
    : { start: 0, end: total - 1 }
  if (!range || total <= 0) {
    res.writeHead(416, { ...cors, 'content-range': `bytes */${total}` })
    res.end()
    return
  }
  const status = req.headers.range ? 206 : 200
  const hdrs = {
    ...cors,
    [PEER_SOURCE_HEADER]: 'bittorrent',
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'content-length': String(range.end - range.start + 1),
    ...(status === 206 ? { 'content-range': `bytes ${range.start}-${range.end}/${total}` } : {})
  }
  if (req.method === 'HEAD') {
    res.writeHead(status, hdrs)
    res.end()
    return
  }
  const controller = {
    aborted: false,
    onabort: null,
    abort() {
      this.aborted = true
      this.onabort?.()
    }
  }
  res.once('close', () => controller.abort())
  let sentHead = false
  try {
    for (let pos = range.start; pos <= range.end;) {
      if (controller.aborted || res.destroyed) break
      const chunkEnd = Math.min(range.end, pos + TORRENT_CHUNK_BYTES - 1)
      const buf = await torrent.readRange(resolved.sessionId, pos, chunkEnd, { controller })
      if (!sentHead) {
        if (controller.aborted || res.destroyed) break
        res.writeHead(status, hdrs)
        sentHead = true
      }
      if (!buf || buf.byteLength === 0) break
      if (!res.write(buf)) await waitDrainOrAbort(res, controller)
      pos += buf.byteLength
    }
    if (!sentHead && !res.destroyed) res.writeHead(status, hdrs)
    if (!res.destroyed && !res.writableEnded) res.end()
  } catch (err) {
    if (!sentHead && !res.destroyed) {
      res.writeHead(err.status || 502, { ...cors, 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: err.message }))
    } else if (!res.destroyed) {
      res.destroy()
    }
  }
}

async function serveTorrentRange({ resolved, torrent, contentType, req, res, cors }) {
  const total = Number(resolved.sizeBytes) || 0
  if (total === 0 && req.method === 'HEAD' && !req.headers.range) {
    res.writeHead(200, {
      ...cors,
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'content-length': '0'
    })
    res.end()
    return
  }
  if (total <= 0) {
    res.writeHead(416, { ...cors, 'content-range': `bytes */${total}` })
    res.end()
    return
  }
  if (req.headers.range) {
    const parsed = parseByteRange(req.headers.range, total)
    if (!parsed || total <= 0) {
      res.writeHead(416, { ...cors, 'content-range': `bytes */${total}` })
      res.end()
      return
    }
  }
  const port = Number(resolved.httpPort || torrent?.httpPort?.() || 0)
  if (port > 0 && resolved.sessionId) {
    try {
      const upstream = await openLoopbackTorrentRequest({
        port,
        sessionId: resolved.sessionId,
        method: req.method,
        range: req.headers.range || ''
      })
      forwardLoopbackUpstream(upstream, contentType, req, res, cors)
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(err.status || 502, { ...cors, 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: err.message }))
      } else if (!res.destroyed) {
        res.destroy()
      }
    }
    return
  }
  return serveTorrentReadRange({ resolved, torrent, contentType, req, res, cors })
}

export async function serveProxiedStream({
  resolved,
  torrent = null,
  req,
  res,
  cors = {},
  allowPrivateUrls = false
}) {
  const contentType = guessContentType(resolved.filename)
  if (resolved.kind === 'nntp') {
    return serveNntpRange(resolved, contentType, req, res, cors)
  }
  if (resolved.kind === 'torrent') {
    return serveTorrentRange({ resolved, torrent, contentType, req, res, cors })
  }
  if (resolved.kind === 'hls-ts') {
    return serveHlsTsStream({ resolved, req, res, cors, allowPrivateUrls })
  }
  return serveHttpProxiedStream({
    resolved,
    req,
    res,
    cors,
    allowPrivateUrls,
    opts: { contentType }
  })
}
