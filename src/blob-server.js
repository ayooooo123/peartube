// Bounded, leak-free HTTP Range blob streamer over `hypercore-byte-stream` (`prefetch: false`).
// Stock `hypercore-blob-server` leaks `ByteStream` + `core` when a client aborts during async `resolve` and queues
// `core.download` all the way to EOF, so a paused or scrubbed Range read on a 77 GB remux kept pumping onto Master's disk.
import { createServer } from 'node:http'
import c from 'compact-encoding'
import z32 from 'z32'
import HypercoreId from 'hypercore-id-encoding'
import hypercoreCrypto from 'hypercore-crypto'
import ByteStream from 'hypercore-byte-stream'
import b4a from 'b4a'
import { blobSpecEncoding } from './media-session.js'
import { BLOB_BLOCK_SIZE, isUniform512 } from './protocol.js'
import { lastServedFrom, rememberPlace, requestPlays } from './stream-trim.js'

const noop = () => {}

function parseRange(raw) {
  if (!raw || !raw.startsWith('bytes=')) return null
  const parts = raw.slice(6).split('-')
  if (parts.length !== 2 || !/^\d*$/.test(parts[0]) || !/^\d*$/.test(parts[1])) return null
  if (parts[0] === '' && parts[1] === '') return null
  if (parts[0] === '') {
    const suffix = Number(parts[1])
    return suffix > 0 ? { suffix, start: 0, end: -1 } : { invalid: true }
  }
  return {
    suffix: 0,
    start: Number(parts[0]),
    end: parts[1] === '' ? -1 : Number(parts[1])
  }
}

function decodeRequest(req) {
  try {
    const info = {
      head: req.method === 'HEAD',
      probe: req.headers['x-peartube-probe'] === '1',
      index: req.headers['x-peartube-probe'] === 'index', // the web player reads away from the viewer, as for the index
      range: parseRange(req.headers.range),
      token: null,
      key: null,
      blob: null,
      type: 'application/octet-stream'
    }
    const qAt = (req.url || '').indexOf('?')
    if (qAt === -1) return null
    for (const part of req.url.slice(qAt + 1).split('&')) {
      if (part.startsWith('token=')) info.token = part.slice(6)
      else if (part.startsWith('key=')) info.key = HypercoreId.decode(part.slice(4))
      else if (part.startsWith('blob='))
        info.blob = c.decode(blobSpecEncoding, z32.decode(part.slice(5)))
      else if (part.startsWith('type=')) info.type = decodeURIComponent(part.slice(5))
    }
    if (!info.key || !info.blob) return null
    return info
  } catch {
    return null
  }
}

function bindPort(httpServer, port, address) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      httpServer.removeListener('listening', onListen)
      reject(err)
    }
    const onListen = () => {
      httpServer.removeListener('error', onError)
      resolve(httpServer.address().port)
    }
    httpServer.once('error', onError)
    httpServer.once('listening', onListen)
    httpServer.listen(port, address)
  })
}

export function createBlobRangeServer(store, opts = {}) {
  const host = opts.host || '127.0.0.1'
  const address = opts.address || host
  const anyPort = opts.anyPort !== false
  const windowBytes = opts.windowBytes ?? 96 * 1024 * 1024
  const resolve = opts.resolve || ((key) => ({ key }))
  const token =
    opts.token === null ? null : opts.token || b4a.toString(hypercoreCrypto.randomBytes(32), 'hex')

  const connections = new Set()
  const busySockets = new Set()
  const activeStreams = new Set()
  const opening = new Set() // requests whose film is not open yet: { hex, position }
  const progress = new Map() // hex -> farthest byte read
  // hex -> where the last player of a film stopped: { film, hex, start, position, turn }. `film` is the core that was
  // asked for, `hex` the one that served it.
  const stoppedAt = new Map()
  let turns = 0 // orders the requests by their arrival, or by the last data they gave
  let listeningPromise = null
  let closingPromise = null
  let suspended = false

  const server = {
    host,
    address,
    port: opts.port || 0,
    token,
    connections,
    get activeStreams() {
      return activeStreams.size
    },
    // Hexes currently serving a Range: the cache ceiling must never evict
    // one, or a playing film would be truncated mid-request.
    streamingHexes() {
      const hexes = new Set()
      for (const rec of [...activeStreams, ...opening]) if (rec?.hex) hexes.add(rec.hex)
      return hexes
    },
    // Farthest byte served per film.
    streamProgress() {
      return progress
    },
    // Where each live reader of a film is now, for the trim behind it. A probe plays nothing. A request counts from
    // its arrival: opening the film waits for a trim that runs, which must not clear what the request asks for.
    readPositions(hex) {
      return [...activeStreams, ...opening]
        .filter((rec) => rec.hex === hex && rec.position !== undefined)
        .map((rec) => rec.position)
    },
    // Where a trim may start: the earliest player or, between two requests of one player, where the last one stopped.
    // An arriving request may still be refused: it can only hold the trim back. Without a player: null.
    trimPosition(hex) {
      const live = [...activeStreams].some((rec) => rec.hex === hex && rec.plays)
      const stopped = live ? undefined : stoppedAt.get(hex)?.position
      if (!live && stopped === undefined) return null
      return { position: Math.min(stopped ?? Infinity, ...server.readPositions(hex)), live }
    },
    forgetPosition(hex) {
      stoppedAt.delete(hex)
    },
    listen() {
      if (listeningPromise) return listeningPromise
      listeningPromise = (async () => {
        try {
          server.port = await bindPort(httpServer, server.port, address)
        } catch (err) {
          if (!anyPort || server.port === 0) throw err
          server.port = await bindPort(httpServer, 0, address)
        }
      })()
      return listeningPromise
    },
    getLink(key, linkOpts = {}) {
      const linkHost = linkOpts.host || server.host
      const linkPort = linkOpts.port || server.port
      const protocol = linkOpts.protocol || 'http'
      const blob = linkOpts.blob
      const mime =
        linkOpts.type || linkOpts.mimeType || linkOpts.mimetype || 'application/octet-stream'
      if (
        !blob ||
        !Number.isSafeInteger(blob.blockOffset) ||
        !Number.isSafeInteger(blob.blockLength) ||
        !Number.isSafeInteger(blob.byteOffset) ||
        !Number.isSafeInteger(blob.byteLength)
      ) {
        throw new Error('Must specify a valid blob')
      }
      const portPart =
        (protocol === 'http' && linkPort === 80) || (protocol === 'https' && linkPort === 443)
          ? ''
          : `:${linkPort}`
      const k = typeof key === 'string' ? key : HypercoreId.encode(key)
      const b = z32.encode(c.encode(blobSpecEncoding, blob))
      const t = encodeURIComponent(mime)
      const tok = token ? `&token=${token}` : ''
      return `${protocol}://${linkHost}${portPart}/?key=${k}&blob=${b}&type=${t}${tok}`
    },
    // Clamps any open ByteStream and its download range shut immediately when Master wipes cached blocks.
    abortStreams(filterHex = null, { exceptHex = null } = {}) {
      const closing = []
      for (const rec of [...activeStreams]) {
        if (exceptHex && rec.hex === exceptHex) continue
        if (filterHex && rec.hex !== filterHex) continue
        closing.push(rec.abort())
      }
      return Promise.all(closing)
    },
    async suspend() {
      suspended = true
      await server.abortStreams()
      httpServer.closeIdleConnections?.()
      for (const sock of [...connections]) {
        if (!busySockets.has(sock)) sock.destroy()
      }
    },
    resume() {
      suspended = false
    },
    close() {
      if (closingPromise) return closingPromise
      closingPromise = (async () => {
        if (listeningPromise) await listeningPromise.catch(noop)
        await server.abortStreams()
        await new Promise((resolveClose) => {
          let waiting = 1
          const done = () => {
            if (--waiting === 0) resolveClose()
          }
          waiting++
          httpServer.close(() => done())
          for (const sock of connections) {
            waiting++
            sock.once('close', done)
            sock.destroy()
          }
          done()
        })
        await store.close().catch(noop)
      })()
      return closingPromise
    }
  }

  const httpServer = createServer((req, res) => {
    const sock = req.socket
    if (sock) {
      busySockets.add(sock)
      const release = () => busySockets.delete(sock)
      res.once('finish', release)
      res.once('close', release)
    }
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Range, If-Range')
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Length, Content-Range')
    if (suspended || closingPromise) {
      res.statusCode = 503
      res.end()
      return
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204
      res.end()
      return
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.statusCode = 405
      res.end()
      return
    }
    const info = decodeRequest(req)
    if (!info || (token !== null && info.token !== token)) {
      res.statusCode = 404
      res.end()
      return
    }
    const { range, blob } = info
    const from = range?.suffix > 0 ? blob.byteLength - range.suffix : range?.start
    const film = b4a.toString(info.key, 'hex')
    const request = {
      film,
      hex: film,
      position: info.probe || info.head ? undefined : Math.max(0, from || 0),
      turn: ++turns
    }
    // The viewer landed on data that the web player holds: no read shows it. The note counts now and opens no film.
    if (info.head && req.headers['x-peartube-probe'] === 'place') {
      const hex = lastServedFrom(film, [...activeStreams, ...stoppedAt.values()])
      const at = { total: blob.byteLength, start: range?.start, length: 1 }
      if (at.start < at.total && requestPlays(info, at, server.trimPosition(hex)?.position))
        rememberPlace(stoppedAt, { ...request, hex, start: from, position: from })
      res.statusCode = 204
      return res.end()
    }
    opening.add(request)
    info.request = request
    serveBlob(info, req, res)
      .catch(() => {
        if (!res.destroyed) res.destroy()
      })
      .finally(() => opening.delete(request))
  })

  httpServer.on('connection', (sock) => {
    connections.add(sock)
    sock.once('close', () => {
      connections.delete(sock)
      busySockets.delete(sock)
    })
  })

  // `resolve` may answer with another core holding the same file (`blob` names where in that core): the bytes are
  // the same, so the request is served from there.
  async function serveBlob(info, req, res) {
    let resolved = null
    let core = null
    let onEarlyClose = null
    let refused = false // there was no room for a block that this request needs
    try {
      resolved = await resolve(info.key, info.probe ? { ...info, head: true } : info)
      if (!resolved) {
        if (!res.destroyed) {
          res.statusCode = 404
          res.end()
        }
        return
      }
      if (res.destroyed) return
      const { blob: copyBlob, ...open } = resolved
      if (copyBlob) {
        info = { ...info, key: open.key, blob: copyBlob }
        info.request.hex = b4a.toString(open.key, 'hex')
      }
      if (open.active && opts.onwait) {
        open.onwait = (...args) => {
          try {
            opts.onwait(...args)
          } catch (err) {
            refused = err.status === 507
            throw err
          }
        }
      }
      core = store.get(open)
      onEarlyClose = () => core.close().catch(noop)
      res.once('close', onEarlyClose)
      await core.ready()
    } catch {
      if (onEarlyClose) res.removeListener('close', onEarlyClose)
      if (core) await core.close().catch(noop)
      if (!res.destroyed) {
        res.statusCode = 404
        res.end()
      }
      return
    }
    if (res.destroyed) {
      res.removeListener('close', onEarlyClose)
      await core.close().catch(noop)
      return
    }

    const total = info.blob.byteLength
    let start = 0
    let length = total
    if (info.range) {
      if (info.range.invalid || total <= 0) {
        res.removeListener('close', onEarlyClose)
        res.statusCode = 416
        res.setHeader('Content-Range', `bytes */${total}`)
        await core.close().catch(noop)
        res.end()
        return
      }
      const end =
        info.range.suffix > 0 || info.range.end === -1
          ? total - 1
          : Math.min(info.range.end, total - 1)
      start = info.range.suffix > 0 ? Math.max(0, total - info.range.suffix) : info.range.start
      if (start >= total || start > end) {
        res.removeListener('close', onEarlyClose)
        res.statusCode = 416
        res.setHeader('Content-Range', `bytes */${total}`)
        await core.close().catch(noop)
        res.end()
        return
      }
      length = end - start + 1
      res.statusCode = 206
      res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`)
    } else {
      res.statusCode = 200
    }

    res.setHeader('Content-Security-Policy', 'sandbox')
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Type', info.type)
    res.setHeader('Content-Length', String(length))

    if (info.head || length === 0) {
      res.removeListener('close', onEarlyClose)
      await core.close().catch(noop)
      res.end()
      return
    }

    const needPrefetch =
      windowBytes > 0 && !core.writable && resolved.active !== false && info.blob.blockLength > 0
    const uniform512 =
      info.blob.byteOffset === 0 && info.blob.blockLength > 0 && isUniform512(info.blob)
    let bs = BLOB_BLOCK_SIZE
    if (!uniform512 && info.blob.blockLength > 0) {
      bs = Math.max(4096, Math.ceil(total / info.blob.blockLength))
    }
    let startBlock = info.blob.blockOffset
    let endBlock = info.blob.blockOffset + info.blob.blockLength
    if (needPrefetch) {
      if (uniform512) {
        startBlock = info.blob.blockOffset + Math.floor(start / BLOB_BLOCK_SIZE)
        endBlock = Math.min(
          endBlock,
          info.blob.blockOffset + Math.ceil((start + length) / BLOB_BLOCK_SIZE)
        )
      } else {
        if (start > 0) {
          const s0 = await core.seek(info.blob.byteOffset + start).catch(() => null)
          if (res.destroyed) {
            res.removeListener('close', onEarlyClose)
            await core.close().catch(noop)
            return
          }
          if (s0) startBlock = s0[0]
        }
        if (start + length < total) {
          const s1 = await core.seek(info.blob.byteOffset + start + length - 1).catch(() => null)
          if (res.destroyed) {
            res.removeListener('close', onEarlyClose)
            await core.close().catch(noop)
            return
          }
          if (s1) endBlock = Math.min(endBlock, s1[0] + 1)
        }
      }
    }

    res.removeListener('close', onEarlyClose)
    if (res.destroyed) {
      await core.close().catch(noop)
      return
    }
    // suspend() aborts only registered streams: a request still resolving when it began must not start one now.
    if (suspended || closingPromise) {
      await core.close().catch(noop)
      if (res.headersSent) res.destroy()
      else {
        res.removeHeader('Content-Range')
        res.removeHeader('Content-Length')
        res.statusCode = 503
        res.end()
      }
      return
    }

    // Feed ByteStream with prefetch off and slide one tight download window ahead of the live HTTP block cursor.
    const rs = new ByteStream(core, info.blob, {
      start,
      length,
      prefetch: false,
      highWaterMark: 2 * 1024 * 1024
    })
    const { hex } = info.request
    const winBlocks = needPrefetch ? Math.max(16, Math.ceil(windowBytes / bs)) : 0
    const lowWater = Math.max(8, winBlocks - Math.max(8, winBlocks >> 2))
    let dlRange = null
    let dlEnd = startBlock
    let chunksRead = 0
    let ended = false
    let done = false
    let closeDone = null

    const advanceWindow = () => {
      if (!needPrefetch || done || ended) return
      const curBlock = Math.min(endBlock, startBlock + chunksRead)
      if (dlRange && (dlEnd >= endBlock || dlEnd - curBlock > lowWater)) return
      const room = opts.cacheRoomBytes?.() ?? Infinity
      const nextEnd = Math.min(endBlock, curBlock + winBlocks, curBlock + Math.floor(room / bs))
      if (nextEnd <= curBlock) {
        dlRange?.destroy()
        dlRange = null
        return
      }
      // Mint the overlapping next window before dropping the old one so in-flight Hypercore block requests stay refcounted.
      const prev = dlRange
      dlEnd = nextEnd
      dlRange = core.download({ start: curBlock, end: nextEnd, linear: true })
      if (prev) prev.destroy()
    }

    const cleanup = (abortRes) => {
      if (!done) {
        done = true
        leave()
        if (dlRange) {
          dlRange.destroy()
          dlRange = null
        }
        rs.destroy()
        closeDone = core.close().catch(noop)
        if (abortRes && !res.destroyed) res.destroy()
      }
      return closeDone
    }

    const plays = () =>
      requestPlays(info, { total, start, length }, server.trimPosition(hex)?.position)
    const streamRec = {
      ...info.request,
      plays: plays(),
      // Also of a look at the end: it can only hold a trim back.
      position: info.probe ? undefined : start,
      abort: () => cleanup(true)
    }
    activeStreams.add(streamRec)
    let served = 0
    // A refused request counts too: only a trim behind the place it asked for makes room for the next try. Asked again
    // here: a player with several requests open has reached this one only now.
    // The place is that of the request that gave data last. An older one that ends later moves it back, but forward
    // only when it went on exactly from there: where that is wrong, the trim only keeps more.
    const leave = () => {
      if (!activeStreams.delete(streamRec) || !(served > 0 || refused)) return
      const { position, turn } = streamRec
      const last = stoppedAt.get(hex)
      const goesOn = last?.position === start && last.start < start
      if (turn < last?.turn && position > last.position && !goesOn) return
      const place = { ...info.request, start, position, turn: Math.max(turn, last?.turn || 0) }
      if (streamRec.plays || plays()) rememberPlace(stoppedAt, place)
    }
    advanceWindow()

    rs.on('data', (chunk) => {
      chunksRead++
      served += chunk.byteLength
      streamRec.turn = ++turns
      // The ceiling keeps a window around `position` and trims behind it when one film alone exceeds the budget.
      if (!info.probe) streamRec.position = start + served
      if (streamRec.plays) progress.set(hex, Math.max(progress.get(hex) || 0, streamRec.position))
      advanceWindow()
      if (!res.write(chunk)) rs.pause()
    })
    res.on('drain', () => {
      if (!done && !ended) rs.resume()
    })
    rs.once('end', () => {
      ended = true
      if (dlRange) {
        dlRange.destroy()
        dlRange = null
      }
      leave()
      res.end()
    })
    rs.once('error', () => cleanup(true))
    res.once('error', () => cleanup(true))
    res.once('close', () => cleanup(!ended))
  }

  return server
}
