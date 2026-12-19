import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'streamx'
import ByteStream from 'hypercore-byte-stream'
import { checkUrlHost, guardedLookup } from './ssrf.js'

const TERMINAL_STATUS = new Set([400, 401, 403, 404, 410, 451])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const INTERNAL_STREAM_PREFIX = 'http://peartube.internal/external/stream/'
// The in-process torrent stream a local save reads (src/external/manager.js `openAcquireStream`).
const isInternalStreamUrl = (url) =>
  typeof url === 'string' && url.startsWith(INTERNAL_STREAM_PREFIX)

// Set on a response whose bytes come from BitTorrent peers (src/external/proxy.js, embedded-torrent.js).
export const PEER_SOURCE_HEADER = 'x-peartube-source'
const servesFromPeers = (res) => res?.headers?.[PEER_SOURCE_HEADER] === 'bittorrent'

// A quiet BitTorrent source is still finding peers or a piece, not a dead connection. Dropping its reader lets the
// engine pause the torrent and lose the peers it found, so a save waits this long for data before it gives up.
const PEER_WAIT_TIMEOUT = 10 * 60_000
const PEER_QUIET_MS = 5_000
const RATE_SECONDS = 5

function formatWait(ms) {
  const s = Math.max(0, Math.floor(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m}m ${String(s % 60).padStart(2, '0')}s` : `${m} min`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

function formatRate(bps) {
  if (bps >= 1e6) return `${(bps / 1e6).toFixed(1)} MB/s`
  if (bps >= 1e3) return `${Math.round(bps / 1e3)} KB/s`
  return `${bps} B/s`
}

const noPeersError = (ms) =>
  Object.assign(new Error(`No BitTorrent peer sent data in ${formatWait(ms)}`), {
    code: 'NO_PEERS'
  })

// A failure no retry can fix: a refused source, or a BitTorrent wait that ran out (a silent re-run would hide
// that no peer came). The first open, every Range reopen and the job itself stop on it.
export const endsJob = (err) => TERMINAL_STATUS.has(err?.status) || err?.code === 'NO_PEERS'

// What a save from BitTorrent peers shows: how long it has waited for them, or how fast they send.
class PeerMeter {
  constructor(now = Date.now()) {
    this.startedAt = now
    this.lastByteAt = 0
    this.firstSec = -1
    this.sec = 0
    this.ring = new Array(RATE_SECONDS).fill(0)
  }

  roll(sec) {
    if (sec - this.sec >= RATE_SECONDS) this.ring.fill(0)
    else for (let s = this.sec + 1; s <= sec; s++) this.ring[s % RATE_SECONDS] = 0
    if (sec > this.sec) this.sec = sec
  }

  add(bytes, now = Date.now()) {
    const sec = Math.floor(now / 1000)
    this.roll(sec)
    if (this.firstSec < 0) this.firstSec = sec
    this.ring[sec % RATE_SECONDS] += bytes
    this.lastByteAt = now
  }

  view(now = Date.now()) {
    const quiet = now - (this.lastByteAt || this.startedAt)
    if (!this.lastByteAt) {
      return {
        phase: 'finding-peers',
        speed: 0,
        note: `Finding BitTorrent peers · waited ${formatWait(quiet)}`
      }
    }
    if (quiet >= PEER_QUIET_MS) {
      return {
        phase: 'finding-peers',
        speed: 0,
        note: `Waiting for BitTorrent peers · no data for ${formatWait(quiet)}`
      }
    }
    const sec = Math.floor(now / 1000)
    this.roll(sec)
    const span = Math.min(RATE_SECONDS, sec - this.firstSec + 1)
    const speed = Math.round(this.ring.reduce((a, b) => a + b, 0) / span)
    return { phase: null, speed, note: `${formatRate(speed)} from BitTorrent peers` }
  }
}

// The file's bytes from local blocks only (its own session: the stream closes the core it reads).
export async function localSha256(core, blob) {
  const hash = createHash('sha256')
  for await (const chunk of new ByteStream(core.session(), blob, { prefetch: false }))
    hash.update(chunk)
  return hash.digest('hex')
}

const DEFAULT_HEADERS = {
  'user-agent': 'VLC/3.0.18 LibVLC/3.0.18',
  accept: '*/*',
  'accept-encoding': 'identity'
}

export function mergeHeaders(...sets) {
  const out = { ...DEFAULT_HEADERS }
  for (const [k, v] of sets.flatMap((s) => Object.entries(s || {}))) {
    if (v != null) out[k.toLowerCase()] = String(v)
  }
  return out
}

export function waitAbortable(ms, controller) {
  return new Promise((resolve, reject) => {
    if (controller.aborted) return reject(new Error('Cancelled'))
    const timer = setTimeout(() => {
      controller.onabort = null
      resolve()
    }, ms)
    timer.unref?.()
    controller.onabort = () => {
      clearTimeout(timer)
      reject(new Error('Cancelled'))
    }
  })
}

export function createResumableHttp({
  stallTimeout,
  retryDelay,
  maxReconnects,
  allowPrivateUrls,
  openInternalStream,
  isClosed,
  peerWaitTimeout = PEER_WAIT_TIMEOUT
}) {
  // Running jobs that read from BitTorrent peers; what they show is worked out when a client asks.
  const meters = new Map()
  const peerMeters = {
    // The engine answers the in-process torrent stream only once peers sent its metadata, so that wait shows from
    // the open ([res] null); any other source counts once its answer ([res]) says the bytes come from peers.
    track(job, url, res = null) {
      const fromPeers = res ? servesFromPeers(res) : openInternalStream && isInternalStreamUrl(url)
      if (fromPeers && !meters.has(job)) meters.set(job, new PeerMeter())
    },
    delete: (job) => meters.delete(job),
    // [shown]: the job as clients see it (`publicJob`), plus the phase, note and speed of a running peer read.
    view(job, shown) {
      const meter = job.status === 'running' ? meters.get(job) : null
      return meter ? { ...shown, ...meter.view() } : shown
    }
  }

  // The engine answers once it has the torrent's metadata: no peer, no answer, so the wait has the peer leash.
  function openPeerStream(url, headers, controller) {
    return new Promise((resolve, reject) => {
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        reject(noPeersError(peerWaitTimeout))
        controller.onabort?.()
      }, peerWaitTimeout)
      timer.unref?.()
      openInternalStream(url, headers, controller).then(
        (res) => {
          clearTimeout(timer)
          if (timedOut) res.destroy?.()
          else resolve(res)
        },
        (err) => {
          clearTimeout(timer)
          reject(err)
        }
      )
    })
  }

  // Every hop, the first URL and each redirect, must name a host src/ssrf.js allows; names are checked as they resolve.
  function openSource(url, headers, controller, redirects = 0, timeout = stallTimeout) {
    if (openInternalStream && isInternalStreamUrl(url)) {
      return openPeerStream(url, headers, controller)
    }
    return new Promise((resolve, reject) => {
      if (controller.aborted) return reject(new Error('Cancelled'))
      const parsed = new URL(url)
      try {
        checkUrlHost(parsed, allowPrivateUrls)
      } catch (err) {
        return reject(err)
      }
      const fn = parsed.protocol === 'https:' ? httpsRequest : httpRequest
      let settled = false
      const onAbort = () => req.destroy(new Error('Cancelled'))
      const finish = (err, res) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (controller.onabort === onAbort) controller.onabort = null
        err ? reject(err) : resolve(res)
      }
      // A fresh agent: a pooled socket is reused without a lookup, so one an unguarded request left would skip the guard.
      const req = fn(
        parsed,
        { headers, agent: false, lookup: guardedLookup(allowPrivateUrls) },
        (res) => {
          if (REDIRECT_STATUSES.has(res.statusCode) && res.headers.location && redirects < 10) {
            res.resume?.()
            const nextUrl = new URL(res.headers.location, parsed)
            // Strip bearer/cookie secrets when a redirect jumps across origins onto presigned CDN/S3/R2 edges.
            const nextHeaders =
              nextUrl.origin === parsed.origin
                ? headers
                : (({ authorization, cookie, ...rest }) => rest)(headers)
            settled = true
            clearTimeout(timer)
            if (controller.onabort === onAbort) controller.onabort = null
            openSource(nextUrl.href, nextHeaders, controller, redirects + 1, timeout).then(
              resolve,
              reject
            )
            return
          }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            res.resume?.()
            const ra = Number(res.headers['retry-after'])
            const retryAfter = Math.min(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 0, 300_000)
            finish(
              Object.assign(new Error(`Source answered ${res.statusCode}`), {
                status: res.statusCode,
                retryAfter
              })
            )
            return
          }
          finish(null, res)
        }
      )
      const timer = setTimeout(() => req.destroy(new Error('Source timed out')), timeout)
      timer.unref?.()
      controller.onabort = onAbort
      req.once('error', (err) => finish(err))
      req.end()
    })
  }

  async function openRangeSegment({
    job,
    url,
    baseHeaders,
    etag,
    total,
    offset,
    timeout,
    controller
  }) {
    const rangeHeaders = {
      ...baseHeaders,
      range: `bytes=${offset}-`,
      ...(etag ? { 'if-range': etag } : {})
    }
    const res = await openSource(url, rangeHeaders, controller, 0, timeout)
    const m = String(res.headers['content-range'] || '').match(/^bytes\s+(\d+)-/i)
    if (res.statusCode !== 206 || !m || Number(m[1]) !== offset) {
      res.destroy?.()
      throw new Error(`Truncated transfer for ${job.id}: expected ${total} bytes, got ${offset}`)
    }
    return res
  }

  // Re-stitches stalled or dropped mid-film HTTP streams via Range: bytes=offset- so node.put never purges partial cores.
  // A BitTorrent source (a job with a PeerMeter) keeps its reader through quiet stretches up to the peer leash.
  function readResumable({ job, url, baseHeaders, first, total, controller, startOffset = 0 }) {
    const peers = meters.get(job) || null
    const etag =
      typeof first.headers.etag === 'string' && !first.headers.etag.startsWith('W/')
        ? first.headers.etag
        : null
    return Readable.from(
      (async function* () {
        let cur = first
        let offset = startOffset
        let reconnects = 0
        let retryAfter = 0
        let lastErr = null
        // Range resumes may force upstream (e.g. Usenet skipReader) to chew through several MiB before emitting byte 1;
        // widen the pre-first-byte leash on each retry, then snap right back to stallTimeout once bytes start flowing.
        const seekTimeout = () =>
          peers ? peerWaitTimeout : stallTimeout * Math.min(reconnects + 2, 6)
        const flowTimeout = peers ? peerWaitTimeout : stallTimeout
        for (;;) {
          if (controller.aborted || isClosed()) {
            cur?.destroy?.()
            throw new Error('Cancelled')
          }
          if (!cur) {
            const delay =
              retryAfter || Math.min(retryDelay || 250, 250 * 2 ** Math.min(reconnects, 6))
            retryAfter = 0
            await waitAbortable(delay, controller)
            try {
              cur = await openRangeSegment({
                job,
                url,
                baseHeaders,
                etag,
                total,
                offset,
                timeout: seekTimeout(),
                controller
              })
            } catch (err) {
              if (controller.aborted || isClosed()) throw new Error('Cancelled')
              if (endsJob(err) || ++reconnects > maxReconnects) throw err
              lastErr = err
              retryAfter = err.retryAfter || 0
              continue
            }
          }
          const segmentStart = offset
          let timer = null
          const arm = (ms) => {
            clearTimeout(timer)
            const stalled = () => (peers ? noPeersError(ms) : new Error('Source stalled'))
            timer = setTimeout(() => cur.destroy(stalled()), ms)
            timer.unref?.()
          }
          const onAbort = () => cur.destroy(new Error('Cancelled'))
          controller.onabort = onAbort
          try {
            arm(offset > 0 ? seekTimeout() : flowTimeout)
            for await (const chunk of cur) {
              clearTimeout(timer)
              offset += chunk.byteLength
              peers?.add(chunk.byteLength)
              yield chunk
              arm(flowTimeout)
            }
            if (total == null || offset >= total) return
          } catch (err) {
            if (controller.aborted || isClosed()) throw new Error('Cancelled')
            // Reconnecting would not bring a peer, and the gap lets the engine drop the ones it has.
            if (total == null || offset === 0 || endsJob(err)) throw err
            lastErr = err
          } finally {
            clearTimeout(timer)
            if (controller.onabort === onAbort) controller.onabort = null
            cur.destroy?.()
            cur = null
          }
          if (offset > segmentStart) reconnects = 0
          else if (++reconnects > maxReconnects) {
            throw new Error(
              `Truncated transfer for ${job.id}: expected ${total} bytes, got ${offset}${lastErr ? ` (${lastErr.message})` : ''}`
            )
          }
        }
      })()
    )
  }

  return { openSource, readResumable, peerMeters }
}
