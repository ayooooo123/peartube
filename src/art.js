// Cinemeta artwork without a subprocess: posters, backdrops and the shared metadata lookup, plus the small http(s)
// client identify.js and mirror.js use. Relay-only: the apps' worklet points at metahub directly and bundles no TLS.
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import b4a from 'b4a'
import { checkUrlHost, guardedLookup, privateUrlsAllowed } from './ssrf.js'
import { BROWSER_UA } from './external/http-client.js'

export const CINEMETA_URL = 'https://v3-cinemeta.strem.io'

// A small buffered http(s) request that follows redirects. `maxBytes` bounds what a remote server can make us hold.
// Every hop's host is checked (src/ssrf.js); `allowPrivate` defaults to PEARTUBE_ALLOW_PRIVATE_URLS. `body` is text,
// or the raw bytes with `binary`.
export function send(
  url,
  {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 10_000,
    maxBytes = Infinity,
    redirects = 0,
    signal = null,
    allowPrivate = privateUrlsAllowed(),
    binary = false
  } = {}
) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason)
    let u
    try {
      u = new URL(url)
    } catch {
      return reject(new Error('Not a valid link'))
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      return reject(new Error('Only http(s) links can be added'))
    try {
      checkUrlHost(u, allowPrivate)
    } catch (err) {
      return reject(err)
    }
    let settled = false
    let req = null
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(
      () => {
        const err = new Error('Timed out')
        // ast-grep-ignore: js-no-empty-catch -- best-effort abort on timeout
        try {
          req?.destroy(err)
          // ast-grep-ignore: js-no-empty-catch -- best-effort abort on timeout
        } catch {}
        finish(err)
      },
      Math.max(1000, Number(timeoutMs) || 10_000)
    )
    timer.unref?.()
    let payload = null
    if (body != null) payload = typeof body === 'string' ? b4a.from(body, 'utf8') : body
    const reqHeaders = {
      'user-agent': BROWSER_UA,
      ...headers,
      ...(payload ? { 'content-length': String(payload.byteLength) } : {})
    }
    // A fresh agent: a pooled socket is reused without a lookup, so one an unguarded request left would skip the guard.
    req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(
      u,
      { method, headers: reqHeaders, agent: false, lookup: guardedLookup(allowPrivate) },
      (res) => {
        if (
          // ast-grep-ignore: js-no-broad-3xx-redirect -- pre-existing range kept; format-only change
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers.location &&
          redirects < 5
        ) {
          res.resume()
          clearTimeout(timer)
          const nextMethod = res.statusCode === 307 || res.statusCode === 308 ? method : 'GET'
          const nextBody = nextMethod === method ? body : null
          send(new URL(res.headers.location, u).href, {
            method: nextMethod,
            headers,
            body: nextBody,
            timeoutMs,
            maxBytes,
            redirects: redirects + 1,
            signal,
            allowPrivate,
            binary
          }).then(
            (v) => finish(null, v),
            (e) => finish(e)
          )
          return
        }
        if (method === 'HEAD') {
          res.resume()
          finish(null, {
            status: res.statusCode,
            headers: res.headers,
            url: u.href,
            body: binary ? b4a.alloc(0) : ''
          })
          return
        }
        const chunks = []
        let total = 0
        res.on('data', (c) => {
          const buf = typeof c === 'string' ? b4a.from(c) : c
          total += buf.length
          if (total > maxBytes) {
            req.destroy(new Error(`Reply exceeded ${maxBytes} bytes`))
            return
          }
          chunks.push(buf)
        })
        res.on('end', () => {
          const all = b4a.concat(chunks)
          finish(null, {
            status: res.statusCode,
            headers: res.headers,
            url: u.href,
            body: binary ? all : b4a.toString(all, 'utf8')
          })
        })
        res.on('error', (err) => finish(err))
      }
    )
    req.setTimeout?.(timeoutMs, () => req.destroy(new Error('Timed out')))
    req.on('error', (err) => finish(err))
    if (payload) req.end(payload)
    else req.end()
  })
}

const metaCache = new Map()
const NEGATIVE_TTL_MS = 300_000
async function metaFor(base, imdb) {
  if (!base || !/^tt\d{5,10}$/.test(imdb)) return null
  const hit = metaCache.get(imdb)
  // A failure is not a fact: retry it after a few minutes instead of poisoning the title forever.
  if (hit && (hit.meta || Date.now() - hit.at < NEGATIVE_TTL_MS)) return hit.meta
  // Cinemeta answers the wrong `type` with a redirect and an empty meta sometimes, so take the first
  // answer that actually carries art rather than the first answer at all.
  let meta = null
  for (const type of ['movie', 'series']) {
    const res = await send(`${base}/meta/${type}/${imdb}.json`, { timeoutMs: 8000 }).catch(
      () => null
    )
    let m = null
    try {
      m = res?.status === 200 ? JSON.parse(res.body).meta || null : null
      // ast-grep-ignore: js-no-empty-catch -- best-effort metadata parse
    } catch {}
    if (!m) continue
    if (!meta) meta = m
    if (typeof m.poster === 'string' && m.poster) {
      meta = m
      break
    }
  }
  if (metaCache.size > 2000) metaCache.clear()
  metaCache.set(imdb, { meta, at: Date.now() })
  return meta
}

const artOf = (meta, field) => (meta && typeof meta[field] === 'string' && meta[field]) || null
export async function posterUrl(base, imdb) {
  return artOf(await metaFor(base, imdb), 'poster')
}
export async function logoUrl(base, imdb) {
  return artOf(await metaFor(base, imdb), 'logo')
}
// A wide still for heroes and rails; the poster is the honest fallback when Cinemeta has none.
export async function backdropUrl(base, imdb) {
  const meta = await metaFor(base, imdb)
  return artOf(meta, 'background') || artOf(meta, 'poster')
}

// The Rust port generates its fixtures from this.
export { metaFor }
