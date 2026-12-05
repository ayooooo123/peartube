// Bare + Node SSRF-guarded HTTP(S) client for external indexers, debrid APIs, catalog lookups,
// and the local Range stream proxy. Every hop (initial URL and redirects) is checked via src/ssrf.js
// with `agent: false`, and Authorization/Cookie headers are stripped on cross-origin redirects.
import { request as httpRequest } from 'node:http'
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https'
import b4a from 'b4a'
import { checkUrlHost, guardedLookup, privateUrlsAllowed } from '../ssrf.js'

export function createGuardedHttpsAgent(allowPrivate = privateUrlsAllowed()) {
  if (typeof HttpsAgent !== 'function') return false
  return new HttpsAgent({
    keepAlive: true,
    maxSockets: 10,
    keepAliveMsecs: 15_000,
    lookup: guardedLookup(allowPrivate)
  })
}

// Blend in with a normal desktop browser so external hosts see ordinary traffic.
// Shared across discovery/art fetch paths; bump the Chrome version here once.
export const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const DEFAULT_UA = BROWSER_UA
const MAX_REDIRECTS = 6
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308])
const ALLOWED_PROXY_HEADERS = new Set([
  'referer',
  'origin',
  'user-agent',
  'accept',
  'accept-language'
])
const HEADER_CTRL_RE = /[\x00-\x1f\x7f]/
const MAX_PROXY_HEADER_LEN = 2048

export function sanitizeProxyHeaders(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' || HEADER_CTRL_RE.test(v)) continue
    const key = String(k).trim().toLowerCase()
    if (!ALLOWED_PROXY_HEADERS.has(key)) continue
    const val = v.trim()
    if (!val || val.length > MAX_PROXY_HEADER_LEN) continue
    out[key] = val
  }
  return out
}

function parseHttpUrl(rawUrl) {
  let u
  try {
    u = new URL(rawUrl)
  } catch (err) {
    void err
    throw Object.assign(new Error('Invalid URL'), { status: 400 })
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw Object.assign(new Error('Only http(s) URLs are allowed'), { status: 400 })
  }
  return u
}

function stripCrossOriginAuth(headers) {
  const out = {}
  for (const [k, v] of Object.entries(headers || {})) {
    const low = k.toLowerCase()
    if (low === 'authorization' || low === 'cookie') continue
    out[k] = v
  }
  return out
}

function encodeRequestBody(body, headers) {
  if (body === null || body === undefined) return { payload: null, headers }
  const out = { ...headers }
  const hasCT = Object.keys(out).some((k) => k.toLowerCase() === 'content-type')
  if (typeof body === 'string') {
    const buf = b4a.from(body, 'utf8')
    out['content-length'] = String(buf.byteLength)
    return { payload: buf, headers: out }
  }
  if (b4a.isBuffer(body) || body instanceof Uint8Array) {
    const buf = b4a.isBuffer(body) ? body : b4a.from(body)
    out['content-length'] = String(buf.byteLength)
    return { payload: buf, headers: out }
  }
  if (body instanceof URLSearchParams) {
    const buf = b4a.from(body.toString(), 'utf8')
    if (!hasCT) out['content-type'] = 'application/x-www-form-urlencoded'
    out['content-length'] = String(buf.byteLength)
    return { payload: buf, headers: out }
  }
  const buf = b4a.from(JSON.stringify(body), 'utf8')
  if (!hasCT) out['content-type'] = 'application/json'
  out['content-length'] = String(buf.byteLength)
  return { payload: buf, headers: out }
}

export function httpFetch(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    body = null,
    timeoutMs = 12_000,
    maxBytes = 8 * 1024 * 1024,
    redirects = 0,
    allowPrivate = privateUrlsAllowed(),
    binary = false,
    agent = false,
    // Optional policy check for every redirect hop (e.g. a privacy switch that turned on
    // mid-request); returning false fails the request instead of following the redirect.
    allowHop = null,
    // One deadline for the whole redirect chain; each hop gets only the time left.
    deadlineAt = Date.now() + timeoutMs
  } = opts

  return new Promise((resolve, reject) => {
    let u
    try {
      u = parseHttpUrl(url)
      checkUrlHost(u, allowPrivate)
    } catch (err) {
      reject(err)
      return
    }
    const baseHeaders = { 'user-agent': DEFAULT_UA, accept: '*/*', ...headers }
    const { payload, headers: reqHeaders } = encodeRequestBody(body, baseHeaders)
    const fn = u.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const done = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(val)
    }
    const reqAgent = u.protocol === 'https:' && agent ? agent : false
    const req = fn(
      u,
      { method, headers: reqHeaders, agent: reqAgent, lookup: guardedLookup(allowPrivate) },
      (res) => {
        const code = res.statusCode || 0
        if (REDIRECT_CODES.has(code) && res.headers.location && redirects < MAX_REDIRECTS) {
          res.resume?.()
          const nextUrl = new URL(res.headers.location, u)
          if (allowHop && !allowHop(nextUrl.href)) {
            done(Object.assign(new Error('Redirect blocked by request policy'), { status: 451 }))
            return
          }
          const nextHeaders = nextUrl.origin === u.origin ? headers : stripCrossOriginAuth(headers)
          const nextMethod = code === 307 || code === 308 ? method : 'GET'
          const nextBody = code === 307 || code === 308 ? body : null
          done(
            null,
            httpFetch(nextUrl.href, {
              ...opts,
              method: nextMethod,
              headers: nextHeaders,
              body: nextBody,
              redirects: redirects + 1,
              deadlineAt
            })
          )
          return
        }
        const chunks = []
        let total = 0
        res.on('data', (chunk) => {
          if (method === 'HEAD') return
          const buf = typeof chunk === 'string' ? b4a.from(chunk) : chunk
          total += buf.byteLength
          if (total > maxBytes) {
            req.destroy(
              Object.assign(new Error(`Response exceeded ${maxBytes} bytes`), { status: 502 })
            )
            return
          }
          chunks.push(buf)
        })
        res.on('end', () => {
          const all = b4a.concat(chunks)
          done(null, {
            status: code,
            headers: res.headers,
            url: u.href,
            body: binary ? all : b4a.toString(all, 'utf8')
          })
        })
        res.on('error', (err) => done(err))
      }
    )
    const timer = setTimeout(
      () => {
        req.destroy(
          Object.assign(new Error(`Request timed out after ${timeoutMs} ms`), { status: 504 })
        )
      },
      Math.max(0, deadlineAt - Date.now())
    )
    timer.unref?.()
    req.on('error', (err) => done(err))
    if (payload) req.write(payload)
    req.end()
  })
}

export async function httpJson(url, opts = {}) {
  const headers = { accept: 'application/json', ...opts.headers }
  const res = await httpFetch(url, { ...opts, headers, binary: false })
  let data = null
  if (res.body) {
    try {
      data = JSON.parse(res.body)
    } catch (err) {
      void err
      data = null
    }
  }
  return { ...res, data }
}

// Opens an upstream HTTP(S) media stream with SSRF checks and redirect auth-stripping.
// Caller owns destroying `req` and `res` when the downstream player disconnects.
export function openUpstreamStream(url, opts = {}) {
  const {
    method = 'GET',
    headers = {},
    timeoutMs = 20_000,
    redirects = 0,
    allowPrivate = privateUrlsAllowed(),
    agent = false,
    onAbort = null
  } = opts

  return new Promise((resolve, reject) => {
    let u
    try {
      u = parseHttpUrl(url)
      checkUrlHost(u, allowPrivate)
    } catch (err) {
      reject(err)
      return
    }
    const reqHeaders = {
      'user-agent': DEFAULT_UA,
      accept: '*/*',
      'accept-encoding': 'identity',
      ...headers
    }
    const isHttps = u.protocol === 'https:'
    const fn = isHttps ? httpsRequest : httpRequest
    const useAgent = isHttps && agent ? agent : false
    let settled = false
    let cleanupAbort = null
    const done = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      cleanupAbort?.()
      if (err) reject(err)
      else resolve(val)
    }
    const req = fn(
      u,
      { method, headers: reqHeaders, agent: useAgent, lookup: guardedLookup(allowPrivate) },
      (res) => {
        const code = res.statusCode || 0
        if (REDIRECT_CODES.has(code) && res.headers.location && redirects < MAX_REDIRECTS) {
          res.resume?.()
          const nextUrl = new URL(res.headers.location, u)
          const nextHeaders = nextUrl.origin === u.origin ? headers : stripCrossOriginAuth(headers)
          done(
            null,
            openUpstreamStream(nextUrl.href, {
              ...opts,
              headers: nextHeaders,
              redirects: redirects + 1
            })
          )
          return
        }
        done(null, { req, res, url: u.href, status: code, headers: res.headers })
      }
    )
    if (typeof onAbort === 'function') {
      cleanupAbort = onAbort(() => {
        req.destroy(Object.assign(new Error('Client aborted'), { status: 499, aborted: true }))
      })
    }
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('Upstream stream timed out'), { status: 504 }))
    }, timeoutMs)
    timer.unref?.()
    req.on('error', (err) => done(err))
    req.end()
  })
}
