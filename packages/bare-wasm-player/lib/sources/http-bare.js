import b4a from 'b4a'
import http from 'bare-http1'
import https from 'bare-https'
import { checkAborted, createAbortError } from '../abort.js'

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

function inferExtFromUrl(urlStr) {
  try {
    const pathname = new URL(urlStr).pathname
    const dot = pathname.lastIndexOf('.')
    const slash = pathname.lastIndexOf('/')
    if (dot <= slash || dot === pathname.length - 1) return ''
    return pathname.slice(dot + 1).toLowerCase()
  } catch (err) {
    void err
    return ''
  }
}

function parseContentRangeTotal(header) {
  if (typeof header !== 'string') return null
  const slash = header.lastIndexOf('/')
  if (slash < 0) return null
  const totalStr = header.slice(slash + 1).trim()
  if (totalStr === '*') return null
  const n = Number(totalStr)
  return Number.isFinite(n) && n >= 0 ? n : null
}

function normalizeHeaders(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  for (const [k, v] of Object.entries(raw)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v)
  }
  return out
}

function doRequest(urlStr, opts) {
  const { method, headers, signal, timeoutMs, activeReqs, redirects = 0 } = opts
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError(signal.reason))
      return
    }
    const parsed = new URL(urlStr)
    const mod = parsed.protocol === 'https:' ? https : http
    let settled = false
    let timer = null
    let onAbort = null
    let req = null

    const finish = (err, res) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      if (req && activeReqs) activeReqs.delete(req)
      if (err) reject(err)
      else resolve(res)
    }

    req = mod.request(parsed, { method, headers }, (res) => {
      const status = res.statusCode || 0
      const resHeaders = normalizeHeaders(res.headers)
      if (REDIRECT_STATUSES.has(status) && resHeaders.location && redirects < MAX_REDIRECTS) {
        res.destroy()
        const nextUrl = new URL(resHeaders.location, parsed).href
        doRequest(nextUrl, { ...opts, redirects: redirects + 1 }).then(
          (r) => finish(null, r),
          (e) => finish(e)
        )
        return
      }
      const chunks = []
      let total = 0
      res.on('data', (chunk) => {
        chunks.push(chunk)
        total += chunk.byteLength
      })
      res.on('end', () => {
        const merged = chunks.length === 0 ? new Uint8Array(0) : b4a.concat(chunks, total)
        const body = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
        finish(null, { status, headers: resHeaders, body })
      })
      res.on('error', (err) => finish(err))
    })

    if (activeReqs) activeReqs.add(req)
    req.on('error', (err) => finish(err))

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        req.destroy()
        finish(new Error(`HTTP request timed out after ${timeoutMs}ms`))
      }, timeoutMs)
    }

    if (signal) {
      onAbort = () => {
        req.destroy()
        finish(createAbortError(signal.reason))
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }

    req.end()
  })
}

export class HttpRangeSource {
  constructor(url, opts = {}) {
    if (typeof url !== 'string' || url.length === 0) {
      throw new TypeError('HttpRangeSource requires a URL string')
    }
    this.url = url
    this.ext = opts.ext !== undefined ? opts.ext : inferExtFromUrl(url)
    this._headers = opts.headers ? { ...opts.headers } : {}
    this._timeoutMs = opts.timeoutMs || 30_000
    this._chunkSize = Math.max(16 * 1024, opts.chunkSize || 256 * 1024)
    this._size = typeof opts.size === 'number' && opts.size >= 0 ? opts.size : null
    this._closed = false
    this._activeReqs = new Set()
  }

  async size(opts = {}) {
    checkAborted(opts.signal)
    if (this._size !== null) return this._size
    if (this._closed) throw new Error('HttpRangeSource is closed')

    try {
      const head = await doRequest(this.url, {
        method: 'HEAD',
        headers: { ...this._headers },
        signal: opts.signal,
        timeoutMs: this._timeoutMs,
        activeReqs: this._activeReqs
      })
      if (head.status >= 200 && head.status < 300) {
        const cl = Number(head.headers['content-length'])
        if (Number.isFinite(cl) && cl > 0) {
          this._size = cl
          return cl
        }
      }
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err
    }

    const probe = await doRequest(this.url, {
      method: 'GET',
      headers: { ...this._headers, Range: 'bytes=0-0' },
      signal: opts.signal,
      timeoutMs: this._timeoutMs,
      activeReqs: this._activeReqs
    })
    if (probe.status !== 206 && probe.status !== 200) {
      throw new Error(`HTTP size probe failed with status ${probe.status}`)
    }
    const fromRange = parseContentRangeTotal(probe.headers['content-range'])
    if (fromRange !== null) {
      this._size = fromRange
      return fromRange
    }
    const cl = Number(probe.headers['content-length'])
    if (Number.isFinite(cl) && cl >= 0) {
      this._size = cl
      return cl
    }
    this._size = probe.body.byteLength
    return this._size
  }

  async read(offset, length, opts = {}) {
    checkAborted(opts.signal)
    if (this._closed || length <= 0) return new Uint8Array(0)
    const start = Math.max(0, Math.trunc(offset))
    const totalSize = await this.size(opts)
    if (start >= totalSize) return new Uint8Array(0)
    const end = Math.min(totalSize - 1, start + Math.trunc(length) - 1)
    const want = end - start + 1

    const res = await doRequest(this.url, {
      method: 'GET',
      headers: { ...this._headers, Range: `bytes=${start}-${end}` },
      signal: opts.signal,
      timeoutMs: this._timeoutMs,
      activeReqs: this._activeReqs
    })
    if (res.status === 206) {
      return res.body.byteLength > want ? res.body.subarray(0, want) : res.body
    }
    if (res.status === 200) {
      const sliceEnd = Math.min(res.body.byteLength, start + want)
      return start < sliceEnd ? res.body.subarray(start, sliceEnd) : new Uint8Array(0)
    }
    throw new Error(`HTTP Range request failed with status ${res.status}`)
  }

  async *createReadStream(offset = 0, end = undefined, opts = {}) {
    checkAborted(opts.signal)
    const totalSize = await this.size(opts)
    let pos = Math.max(0, Math.trunc(offset))
    const limit = end === undefined ? totalSize : Math.min(totalSize, Math.trunc(end))
    while (pos < limit) {
      checkAborted(opts.signal)
      const chunkLen = Math.min(this._chunkSize, limit - pos)
      const chunk = await this.read(pos, chunkLen, opts)
      if (chunk.byteLength === 0) break
      yield chunk
      pos += chunk.byteLength
    }
  }

  async close() {
    this._closed = true
    for (const req of [...this._activeReqs]) {
      req.destroy()
    }
    this._activeReqs.clear()
  }
}

export default HttpRangeSource
