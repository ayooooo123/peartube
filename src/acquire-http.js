import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'streamx'
import ByteStream from 'hypercore-byte-stream'
import { checkUrlHost, guardedLookup } from './ssrf.js'

export const TERMINAL_STATUS = new Set([400, 401, 403, 404, 410, 451])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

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
  isClosed
}) {
  // Every hop, the first URL and each redirect, must name a host src/ssrf.js allows; names are checked as they resolve.
  function openSource(url, headers, controller, redirects = 0, timeout = stallTimeout) {
    if (
      openInternalStream &&
      typeof url === 'string' &&
      url.startsWith('http://peartube.internal/external/stream/')
    ) {
      return openInternalStream(url, headers, controller)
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
  function readResumable({ job, url, baseHeaders, first, total, controller, startOffset = 0 }) {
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
        const seekTimeout = () => stallTimeout * Math.min(reconnects + 2, 6)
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
              if (TERMINAL_STATUS.has(err.status) || ++reconnects > maxReconnects) throw err
              lastErr = err
              retryAfter = err.retryAfter || 0
              continue
            }
          }
          const segmentStart = offset
          let timer = null
          const arm = (ms) => {
            clearTimeout(timer)
            timer = setTimeout(() => cur.destroy(new Error('Source stalled')), ms)
            timer.unref?.()
          }
          const onAbort = () => cur.destroy(new Error('Cancelled'))
          controller.onabort = onAbort
          try {
            arm(offset > 0 ? seekTimeout() : stallTimeout)
            for await (const chunk of cur) {
              clearTimeout(timer)
              offset += chunk.byteLength
              yield chunk
              arm(stallTimeout)
            }
            if (total == null || offset >= total) return
          } catch (err) {
            if (controller.aborted || isClosed()) throw new Error('Cancelled')
            if (total == null || offset === 0) throw err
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

  return { openSource, readResumable }
}
