// Classic Web Worker shim that lets web/assets/player-worker.js read local File/Blob
// byte ranges via abort-aware Response(206) streams and FileReaderSync without modifying player-worker.js.
const LOCAL_URL_PREFIX = 'https://local.peartube.demo/'
const origFetch = self.fetch
const OrigXHR = self.XMLHttpRequest

let localUrl = ''
let localFile = null
let fileGen = 0
let readerSync = null
let trackedFullWasmUrl = ''
let trackedLiteWasmUrl = ''
const activeStreams = new Set()

function makeAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
}

function extractUrl(input) {
  if (typeof input === 'string') return input
  if (input && typeof input.href === 'string') return input.href
  if (input && typeof input.url === 'string') return input.url
  return ''
}

function readHeaderValue(headers, targetLower) {
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    return headers.get(targetLower) || ''
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (pair && String(pair[0]).toLowerCase() === targetLower) return String(pair[1] || '')
    }
    return ''
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === targetLower) return String(headers[key] || '')
  }
  return ''
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) {
    return { full: true, start: 0, end: totalSize > 0 ? totalSize - 1 : -1 }
  }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim())
  if (!m || (m[1] === '' && m[2] === '') || totalSize <= 0) return null
  let start = 0
  let end = totalSize - 1
  if (m[1] === '') {
    const suffix = Number(m[2])
    if (!Number.isFinite(suffix) || suffix <= 0) return null
    start = Math.max(0, totalSize - suffix)
  } else {
    start = Number(m[1])
    if (!Number.isFinite(start) || start < 0 || start >= totalSize) return null
    if (m[2] !== '') {
      const parsedEnd = Number(m[2])
      if (!Number.isFinite(parsedEnd) || parsedEnd < start) return null
      end = Math.min(totalSize - 1, parsedEnd)
    }
  }
  return { full: false, start, end }
}

function buildRangeHeaders(range, totalSize) {
  if (range.full) {
    return { 'Accept-Ranges': 'bytes', 'Content-Length': String(totalSize) }
  }
  return {
    'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
    'Content-Length': String(range.end - range.start + 1)
  }
}

function cancelActiveLocalStreams() {
  const list = [...activeStreams]
  activeStreams.clear()
  for (const cancel of list) {
    try {
      cancel(makeAbortError())
    } catch (err) {
      void err
    }
  }
}

function createAbortableBlobStream(blob, signal, expectedGen) {
  if (typeof ReadableStream !== 'function') return blob
  let innerReader = null
  let settled = false
  let onAbort = null
  let cancelToken = null

  function cleanup() {
    if (onAbort && signal && typeof signal.removeEventListener === 'function') {
      signal.removeEventListener('abort', onAbort)
    }
    onAbort = null
    if (cancelToken) {
      activeStreams.delete(cancelToken)
      cancelToken = null
    }
  }

  return new ReadableStream({
    start(controller) {
      const failWithAbort = (err) => {
        if (settled) return
        settled = true
        cleanup()
        if (innerReader) {
          try {
            innerReader.cancel(err).catch(() => {})
          } catch (cancelErr) {
            void cancelErr
          }
        }
        try {
          controller.error(err || makeAbortError())
        } catch (ctrlErr) {
          void ctrlErr
        }
      }
      cancelToken = failWithAbort
      activeStreams.add(cancelToken)
      if (signal) {
        onAbort = () => failWithAbort(makeAbortError())
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) {
          failWithAbort(makeAbortError())
          return
        }
      }
      if (expectedGen !== fileGen) {
        failWithAbort(makeAbortError())
        return
      }
      if (typeof blob.stream === 'function') {
        innerReader = blob.stream().getReader()
      }
    },
    async pull(controller) {
      if (settled) return
      if (signal?.aborted || expectedGen !== fileGen) {
        cancelToken?.(makeAbortError())
        return
      }
      try {
        if (innerReader) {
          const { done, value } = await innerReader.read()
          if (settled) return
          if (signal?.aborted || expectedGen !== fileGen) {
            cancelToken?.(makeAbortError())
            return
          }
          if (done) {
            settled = true
            cleanup()
            controller.close()
          } else if (value && value.byteLength > 0) {
            controller.enqueue(value)
          }
          return
        }
        const ab = await blob.arrayBuffer()
        if (settled) return
        if (signal?.aborted || expectedGen !== fileGen) {
          cancelToken?.(makeAbortError())
          return
        }
        if (ab.byteLength > 0) controller.enqueue(new Uint8Array(ab))
        settled = true
        cleanup()
        controller.close()
      } catch (err) {
        if (!settled) {
          settled = true
          cleanup()
          controller.error(err)
        }
      }
    },
    cancel(reason) {
      settled = true
      cleanup()
      if (innerReader) {
        try {
          return innerReader.cancel(reason)
        } catch (err) {
          void err
        }
      }
    }
  })
}

function getFileReaderSync() {
  if (!readerSync) readerSync = new self.FileReaderSync()
  return readerSync
}

function recordWasmUrls(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return
  try {
    const base = self.location?.href || undefined
    const full = base ? new URL(rawUrl, base).href : new URL(rawUrl).href
    trackedFullWasmUrl = full
    const idx = full.indexOf('/peartube_web.wasm')
    trackedLiteWasmUrl =
      idx >= 0
        ? full.slice(0, idx) + '/peartube_web_lite.wasm' + full.slice(idx + '/peartube_web.wasm'.length)
        : ''
  } catch (err) {
    void err
  }
}

function readWorkerWasmEncodedBytes() {
  let lite = 0
  let full = 0
  if (!trackedLiteWasmUrl && !trackedFullWasmUrl) return { lite, full }
  const entries = self.performance?.getEntriesByType?.('resource') || []
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    const name = typeof e?.name === 'string' ? e.name : ''
    const size = Number(e?.encodedBodySize) || 0
    if (size <= 0) continue
    if (!lite && trackedLiteWasmUrl && name === trackedLiteWasmUrl) lite = size
    else if (!full && trackedFullWasmUrl && name === trackedFullWasmUrl) full = size
  }
  return { lite, full }
}

self.fetch = async function localFileFetch(input, init) {
  const url = extractUrl(input)
  const isLocalVirtual = url.startsWith(LOCAL_URL_PREFIX)
  if (!isLocalVirtual && (!localUrl || url !== localUrl)) {
    return arguments.length <= 1 ? origFetch.call(self, input) : origFetch.call(self, input, init)
  }
  if (!localFile || !localUrl || url !== localUrl) {
    return new Response(null, { status: 404 })
  }
  const signal = init?.signal !== undefined ? init.signal : input?.signal
  if (signal?.aborted) {
    throw makeAbortError()
  }
  const hasInitHeaders = Boolean(init && init.headers !== undefined)
  const rangeHeader = hasInitHeaders
    ? readHeaderValue(init.headers, 'range')
    : readHeaderValue(input?.headers, 'range')
  const totalSize = Number(localFile.size) || 0
  if (totalSize === 0) {
    const status = rangeHeader ? 416 : 200
    const headers = rangeHeader
      ? { 'Content-Range': 'bytes */0' }
      : { 'Accept-Ranges': 'bytes', 'Content-Length': '0' }
    return new Response(rangeHeader ? null : new ArrayBuffer(0), { status, headers })
  }
  const range = parseByteRange(rangeHeader, totalSize)
  if (!range) {
    return new Response(null, {
      status: 416,
      headers: { 'Content-Range': `bytes */${totalSize}` }
    })
  }
  const myGen = fileGen
  const slice = range.full ? localFile : localFile.slice(range.start, range.end + 1)
  const body = createAbortableBlobStream(slice, signal, myGen)
  return new Response(body, {
    status: range.full ? 200 : 206,
    headers: buildRangeHeaders(range, totalSize)
  })
}

class LocalAwareXHR {
  constructor() {
    this._delegate = null
    this._isLocalVirtual = false
    this._openedUrl = ''
    this._openedGen = -1
    this._reqHeaders = {}
    this._resHeaders = {}
    this._responseType = ''
    this._timeout = 0
    this.status = 0
    this.readyState = 0
    this.response = null
  }

  get responseType() {
    return this._delegate ? this._delegate.responseType : this._responseType
  }

  set responseType(val) {
    this._responseType = val
    if (this._delegate) this._delegate.responseType = val
  }

  get timeout() {
    return this._delegate ? this._delegate.timeout : this._timeout
  }

  set timeout(val) {
    this._timeout = val
    if (this._delegate) this._delegate.timeout = val
  }

  open(method, url, async = true) {
    this._reqHeaders = {}
    this._resHeaders = {}
    const normUrl = extractUrl(url)
    const isSyncGet = String(method || '').toUpperCase() === 'GET' && async === false
    const matchesVirtual = normUrl.startsWith(LOCAL_URL_PREFIX) || (localUrl && normUrl === localUrl)
    if (isSyncGet && matchesVirtual) {
      this._isLocalVirtual = true
      this._openedUrl = normUrl
      this._openedGen = fileGen
      this._delegate = null
      this.status = 0
      this.response = null
      this.readyState = 1
      return
    }
    this._isLocalVirtual = false
    this._openedUrl = ''
    this._openedGen = -1
    this._delegate = new OrigXHR()
    if (this._responseType) this._delegate.responseType = this._responseType
    if (this._timeout) this._delegate.timeout = this._timeout
    this._delegate.open(method, url, async)
  }

  setRequestHeader(name, value) {
    if (this._delegate) {
      this._delegate.setRequestHeader(name, value)
      return
    }
    this._reqHeaders[String(name).toLowerCase()] = String(value)
  }

  getResponseHeader(name) {
    if (this._delegate) return this._delegate.getResponseHeader(name)
    const key = String(name || '').toLowerCase()
    return Object.prototype.hasOwnProperty.call(this._resHeaders, key)
      ? this._resHeaders[key]
      : null
  }

  abort() {
    if (this._delegate) {
      this._delegate.abort()
    }
    this._isLocalVirtual = false
    this._openedUrl = ''
    this._openedGen = -1
    this._reqHeaders = {}
    this._resHeaders = {}
    this.status = 0
    this.readyState = 0
    this.response = null
  }

  send(body) {
    if (this._delegate) {
      this._delegate.send(body)
      this.status = this._delegate.status
      this.readyState = this._delegate.readyState
      this.response = this._delegate.response
      return
    }
    const stale =
      !this._isLocalVirtual || !localFile || this._openedGen !== fileGen || this._openedUrl !== localUrl
    if (stale) {
      this.status = 404
      this.readyState = 4
      this.response = new ArrayBuffer(0)
      this._resHeaders = {}
      return
    }
    const totalSize = Number(localFile.size) || 0
    const rangeHeader = this._reqHeaders.range || ''
    if (totalSize === 0) {
      this.status = rangeHeader ? 416 : 200
      this.readyState = 4
      this.response = new ArrayBuffer(0)
      this._resHeaders = rangeHeader
        ? { 'content-range': 'bytes */0' }
        : { 'accept-ranges': 'bytes', 'content-length': '0' }
      return
    }
    const range = parseByteRange(rangeHeader, totalSize)
    if (!range) {
      this.status = 416
      this.readyState = 4
      this.response = new ArrayBuffer(0)
      this._resHeaders = { 'content-range': `bytes */${totalSize}` }
      return
    }
    const slice = range.full ? localFile : localFile.slice(range.start, range.end + 1)
    const ab = slice.size > 0 ? getFileReaderSync().readAsArrayBuffer(slice) : new ArrayBuffer(0)
    const rawHeaders = buildRangeHeaders(range, totalSize)
    const lowerHeaders = {}
    for (const key of Object.keys(rawHeaders)) {
      lowerHeaders[key.toLowerCase()] = rawHeaders[key]
    }
    this._resHeaders = lowerHeaders
    this.status = range.full ? 200 : 206
    this.readyState = 4
    this.response = ab
  }
}

self.XMLHttpRequest = LocalAwareXHR

self.importScripts('../assets/player-worker.js')

const innerOnMessage = self.onmessage
self.onmessage = function localWorkerOnMessage(ev) {
  const msg = ev?.data
  if (msg && msg.cmd === 'setLocalFile') {
    fileGen++
    cancelActiveLocalStreams()
    localFile = msg.file && typeof msg.file.slice === 'function' ? msg.file : null
    localUrl = typeof msg.url === 'string' ? msg.url : ''
    return
  }
  if (msg && msg.cmd === 'clearLocalFile') {
    fileGen++
    cancelActiveLocalStreams()
    localFile = null
    localUrl = ''
    return
  }
  if (msg && msg.cmd === 'wasmTiming') {
    const sizes = readWorkerWasmEncodedBytes()
    self.postMessage({ type: 'wasmTiming', liteEncodedBytes: sizes.lite, fullEncodedBytes: sizes.full })
    return
  }
  if (msg && (msg.cmd === 'warmup' || msg.cmd === 'open') && msg.wasmUrl) {
    recordWasmUrls(msg.wasmUrl)
  }
  if (typeof innerOnMessage === 'function') {
    return innerOnMessage.call(self, ev)
  }
}
