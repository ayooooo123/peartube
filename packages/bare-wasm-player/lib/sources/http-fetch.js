import { checkAborted, createAbortController } from '../abort.js'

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

function linkSignal(parentSignal, timeoutMs) {
  const ctl = createAbortController()
  let timer = null
  let onParentAbort = null
  if (parentSignal) {
    if (parentSignal.aborted) {
      ctl.abort(parentSignal.reason)
    } else {
      onParentAbort = () => ctl.abort(parentSignal.reason)
      parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
  }
  if (timeoutMs > 0 && !ctl.signal.aborted) {
    timer = setTimeout(() => {
      ctl.abort(new Error(`HTTP request timed out after ${timeoutMs}ms`))
    }, timeoutMs)
  }
  return {
    ctl,
    cleanup() {
      if (timer !== null) clearTimeout(timer)
      if (parentSignal && onParentAbort) parentSignal.removeEventListener('abort', onParentAbort)
    }
  }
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
    this._activeControllers = new Set()
  }

  async _fetchWithGuards(init, signal) {
    const linked = linkSignal(signal, this._timeoutMs)
    this._activeControllers.add(linked.ctl)
    try {
      return await fetch(this.url, { ...init, signal: linked.ctl.signal })
    } finally {
      linked.cleanup()
      this._activeControllers.delete(linked.ctl)
    }
  }

  async size(opts = {}) {
    checkAborted(opts.signal)
    if (this._size !== null) return this._size
    if (this._closed) throw new Error('HttpRangeSource is closed')

    try {
      const head = await this._fetchWithGuards(
        { method: 'HEAD', headers: { ...this._headers } },
        opts.signal
      )
      if (head.ok) {
        const cl = Number(head.headers.get('content-length'))
        if (Number.isFinite(cl) && cl > 0) {
          this._size = cl
          return cl
        }
      }
    } catch (err) {
      if (opts.signal && opts.signal.aborted) throw err
    }

    const probe = await this._fetchWithGuards(
      { method: 'GET', headers: { ...this._headers, Range: 'bytes=0-0' } },
      opts.signal
    )
    if (probe.status !== 206 && probe.status !== 200) {
      throw new Error(`HTTP size probe failed with status ${probe.status}`)
    }
    const fromRange = parseContentRangeTotal(probe.headers.get('content-range'))
    if (fromRange !== null) {
      if (probe.body && typeof probe.body.cancel === 'function') {
        await probe.body.cancel().catch(() => {})
      }
      this._size = fromRange
      return fromRange
    }
    const cl = Number(probe.headers.get('content-length'))
    if (Number.isFinite(cl) && cl >= 0) {
      if (probe.body && typeof probe.body.cancel === 'function') {
        await probe.body.cancel().catch(() => {})
      }
      this._size = cl
      return cl
    }
    const buf = new Uint8Array(await probe.arrayBuffer())
    this._size = buf.byteLength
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

    const res = await this._fetchWithGuards(
      {
        method: 'GET',
        headers: { ...this._headers, Range: `bytes=${start}-${end}` }
      },
      opts.signal
    )
    if (res.status === 206) {
      const body = new Uint8Array(await res.arrayBuffer())
      return body.byteLength > want ? body.subarray(0, want) : body
    }
    if (res.status === 200) {
      const body = new Uint8Array(await res.arrayBuffer())
      const sliceEnd = Math.min(body.byteLength, start + want)
      return start < sliceEnd ? body.subarray(start, sliceEnd) : new Uint8Array(0)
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
    for (const ctl of [...this._activeControllers]) {
      ctl.abort()
    }
    this._activeControllers.clear()
  }
}

export default HttpRangeSource
