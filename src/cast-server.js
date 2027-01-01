import { createServer } from 'node:http'
import ByteStream from 'hypercore-byte-stream'
import { logger } from '#logger'
import { DEFAULT_STREAM_BYTES_PER_SEC } from './stream-trim.js'

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, range',
  'access-control-expose-headers': 'content-length, content-range, accept-ranges'
}

function parseHttpRange(rangeHeader, totalSize) {
  if (
    !rangeHeader ||
    typeof rangeHeader !== 'string' ||
    !rangeHeader.startsWith('bytes=') ||
    totalSize <= 0
  ) {
    return { partial: false, start: 0, end: Math.max(0, totalSize - 1) }
  }
  const spec = rangeHeader.slice(6).split(',', 1)[0].trim()
  const dash = spec.indexOf('-')
  if (dash === -1) return { invalid: true }
  const left = spec.slice(0, dash).trim()
  const right = spec.slice(dash + 1).trim()
  let start = 0
  let end = totalSize - 1
  if (left === '') {
    const suffix = Number(right)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { invalid: true }
    start = Math.max(0, totalSize - suffix)
  } else {
    start = Number(left)
    end = right === '' ? totalSize - 1 : Math.min(totalSize - 1, Number(right))
  }
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    start > end
  ) {
    return { invalid: true }
  }
  return { partial: true, start, end }
}

// After header probes, apply hysteresis so playback resumes with a full cushion.
const HOLD_AFTER_BYTES = 2 * 1024 * 1024
const HOLD_SECONDS = 10
const HOLD_LOW_SECONDS = 2
const HOLD_MAX_MS = 20_000
async function holdIfThin(media, reader) {
  const { core, blob } = media
  const bs = Math.ceil(blob.byteLength / blob.blockLength)
  const rate = media.avgRate || DEFAULT_STREAM_BYTES_PER_SEC
  const at = Math.min(
    blob.blockOffset + blob.blockLength,
    blob.blockOffset + Math.floor(reader.pos / bs)
  )
  const blocksFor = (seconds) =>
    Math.min(blob.blockOffset + blob.blockLength - at, Math.ceil((rate * seconds) / bs))
  const buffered = async (seconds) => {
    const n = blocksFor(seconds)
    return n <= 0 || (await core.count(at, at + n)) === n
  }
  const cushioned = reader.cushioned
  reader.cushioned = true
  if (await buffered(cushioned ? HOLD_LOW_SECONDS : HOLD_SECONDS)) return
  const deadline = Date.now() + HOLD_MAX_MS
  while (!reader.closed && Date.now() < deadline && !(await buffered(HOLD_SECONDS))) {
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

// Only steerReadAhead may prefetch; an open-ended range must not download the entire movie.
function serveWindowedStream(media, req, res, onReader, trackRead) {
  const total = media.blob.byteLength
  const parsed = parseHttpRange(req.headers.range, total)
  if (parsed.invalid) {
    res.writeHead(416, { ...CORS, 'content-range': `bytes */${total}` })
    res.end()
    return
  }
  const { partial, start, end } = parsed
  const headers = {
    ...CORS,
    'accept-ranges': 'bytes',
    'content-type': media.mime || 'video/mp4',
    'content-length': String(end - start + 1)
  }
  if (partial) headers['content-range'] = `bytes ${start}-${end}/${total}`
  res.writeHead(partial ? 206 : 200, headers)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  const reader = {
    pos: start,
    sent: 0,
    at: Date.now(),
    checkedAt: 0,
    holding: false,
    drained: true,
    cushioned: false,
    closed: false
  }
  // ByteStream closes the core it reads when it ends, so each reader gets its own session of the media's core.
  const rs = new ByteStream(media.core.session(), media.blob, {
    start,
    length: end - start + 1,
    prefetch: false
  })
  // The node counts this read, so a clear or a blob garbage pass does not compete with the film for the disk.
  const untrack = trackRead?.(media.coreKeyHex)
  const finish = () => {
    reader.closed = true
    media.readers.delete(reader)
    untrack?.()
    rs.destroy()
  }
  const resume = () => {
    if (!reader.holding && reader.drained) rs.resume()
  }
  media.readers.add(reader)
  media.lastReaderAt = reader.at
  rs.on('data', (chunk) => {
    reader.pos += chunk.byteLength
    reader.sent += chunk.byteLength
    reader.at = Date.now()
    media.servedBytes += chunk.byteLength
    if (!res.write(chunk)) {
      reader.drained = false
      rs.pause()
    }
    if (reader.sent >= HOLD_AFTER_BYTES && !reader.holding && reader.at - reader.checkedAt >= 500) {
      reader.checkedAt = reader.at
      reader.holding = true
      rs.pause()
      holdIfThin(media, reader)
        .catch((err) => logger.debug('cast holdIfThin failed:', err?.message || err))
        .finally(() => {
          reader.holding = false
          resume()
        })
    }
  })
  res.on('drain', () => {
    reader.drained = true
    resume()
  })
  rs.once('end', () => {
    media.readers.delete(reader)
    untrack?.()
    res.end()
  })
  rs.once('error', () => {
    finish()
    res.destroy()
  })
  res.once('close', finish)
  onReader()
}

export function createReceiverServer({ streams, steerStreams, node, identity, getState }) {
  const srv = createServer((req, res) => {
    const p = new URL(req.url || '/', 'http://127.0.0.1').pathname
    const streamMatch =
      (req.method === 'GET' || req.method === 'HEAD') &&
      p.match(/^\/cast\/v1\/p2p\/([0-9a-f]{32})$/)
    const media = streamMatch && streams.get(streamMatch[1])
    if (media) return serveWindowedStream(media, req, res, steerStreams, node.trackRead)
    if (req.method === 'GET' && p === '/cast/v1/info') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          deviceId: identity.deviceId,
          name: identity.name,
          routes: node.status().routes,
          state: getState()
        })
      )
      return
    }
    res.writeHead(404, CORS)
    res.end()
  })
  const sockets = new Set()
  srv.on('connection', (sock) => {
    sockets.add(sock)
    sock.once('close', () => sockets.delete(sock))
  })
  function listen(port) {
    return new Promise((resolve, reject) => {
      const tryBind = (p) => {
        const onError = (err) => {
          srv.removeListener('listening', onListen)
          if (p !== 0) tryBind(0)
          else reject(err)
        }
        const onListen = () => {
          srv.removeListener('error', onError)
          resolve(srv.address()?.port || p)
        }
        srv.once('error', onError)
        srv.once('listening', onListen)
        srv.listen(p, '127.0.0.1')
      }
      tryBind(port)
    })
  }

  function close() {
    return new Promise((resolve) => {
      for (const s of sockets) s.destroy()
      sockets.clear()
      try {
        srv.close(() => resolve())
      } catch (err) {
        logger.debug('cast http server close failed:', err?.message || err)
        resolve()
      }
    })
  }

  return { listen, close }
}
