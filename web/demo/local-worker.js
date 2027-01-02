// Classic Web Worker shim that lets web/assets/player-worker.js read local File/Blob
// byte ranges via abort-aware Response(206) streams and FileReaderSync without modifying player-worker.js.
const LOCAL_URL_PREFIX = 'https://local.peartube.demo/'
const origFetch = self.fetch
const OrigXHR = self.XMLHttpRequest

let localUrl = '', localFile = null, fileGen = 0, readerSync = null
let trackedFullWasmUrl = '', trackedLiteWasmUrl = ''
const activeStreams = new Set()

const makeAbortError = () =>
  typeof DOMException === 'function'
    ? new DOMException('The operation was aborted.', 'AbortError')
    : Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })

const extractUrl = (input) =>
  typeof input === 'string' ? input : typeof input?.href === 'string' ? input.href : typeof input?.url === 'string' ? input.url : ''

function readHeaderValue(headers, targetLower) {
  if (!headers) return ''
  if (typeof headers.get === 'function') return headers.get(targetLower) || ''
  if (Array.isArray(headers)) {
    const found = headers.find((p) => p && String(p[0]).toLowerCase() === targetLower)
    return found ? String(found[1] || '') : ''
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === targetLower)
  return key ? String(headers[key] || '') : ''
}

function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return { full: true, start: 0, end: totalSize > 0 ? totalSize - 1 : -1 }
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim())
  if (!m || (m[1] === '' && m[2] === '') || totalSize <= 0) return null
  let start = 0, end = totalSize - 1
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

const buildRangeHeaders = (range, totalSize) =>
  range.full
    ? { 'Accept-Ranges': 'bytes', 'Content-Length': String(totalSize) }
    : { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`, 'Content-Length': String(range.end - range.start + 1) }

function resolveLocalRange(rangeHeader, totalSize) {
  if (totalSize === 0) {
    return rangeHeader
      ? { status: 416, headers: { 'Content-Range': 'bytes */0' }, range: null }
      : { status: 200, headers: { 'Accept-Ranges': 'bytes', 'Content-Length': '0' }, range: { full: true, start: 0, end: -1 } }
  }
  const range = parseByteRange(rangeHeader, totalSize)
  if (!range) return { status: 416, headers: { 'Content-Range': `bytes */${totalSize}` }, range: null }
  return { status: range.full ? 200 : 206, headers: buildRangeHeaders(range, totalSize), range }
}

function cancelActiveLocalStreams() {
  const list = [...activeStreams]
  activeStreams.clear()
  for (const cancel of list) {
    try { cancel(makeAbortError()) } catch (err) { console.debug('cancel local stream:', err) }
  }
}

function createAbortableBlobStream(blob, signal, expectedGen) {
  if (typeof ReadableStream !== 'function') return blob
  let innerReader = null, settled = false, onAbort = null, cancelToken = null
  const cleanup = () => {
    if (onAbort && signal?.removeEventListener) signal.removeEventListener('abort', onAbort)
    onAbort = null
    if (cancelToken) { activeStreams.delete(cancelToken); cancelToken = null }
  }
  return new ReadableStream({
    start(controller) {
      const failWithAbort = (err) => {
        if (settled) return
        settled = true; cleanup()
        if (innerReader) {
          try { innerReader.cancel(err).catch((e) => console.debug('innerReader cancel:', e)) }
          catch (e) { console.debug('innerReader cancel sync:', e) }
        }
        try { controller.error(err || makeAbortError()) } catch (e) { console.debug('stream controller error:', e) }
      }
      cancelToken = failWithAbort; activeStreams.add(cancelToken)
      if (signal) {
        onAbort = () => failWithAbort(makeAbortError())
        signal.addEventListener('abort', onAbort, { once: true })
        if (signal.aborted) return failWithAbort(makeAbortError())
      }
      if (expectedGen !== fileGen) return failWithAbort(makeAbortError())
      if (typeof blob.stream === 'function') innerReader = blob.stream().getReader()
    },
    async pull(controller) {
      if (settled) return
      if (signal?.aborted || expectedGen !== fileGen) return cancelToken?.(makeAbortError())
      try {
        if (innerReader) {
          const { done, value } = await innerReader.read()
          if (settled) return
          if (signal?.aborted || expectedGen !== fileGen) return cancelToken?.(makeAbortError())
          if (done) { settled = true; cleanup(); controller.close() }
          else if (value?.byteLength > 0) controller.enqueue(value)
          return
        }
        const ab = await blob.arrayBuffer()
        if (settled) return
        if (signal?.aborted || expectedGen !== fileGen) return cancelToken?.(makeAbortError())
        if (ab.byteLength > 0) controller.enqueue(new Uint8Array(ab))
        settled = true; cleanup(); controller.close()
      } catch (err) {
        if (!settled) { settled = true; cleanup(); controller.error(err) }
      }
    },
    cancel(reason) {
      settled = true; cleanup()
      if (innerReader) {
        try { return innerReader.cancel(reason) } catch (err) { console.debug('cancel reader:', err) }
      }
    }
  })
}

function recordWasmUrls(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return
  try {
    const base = self.location?.href || undefined
    const full = base ? new URL(rawUrl, base).href : new URL(rawUrl).href
    trackedFullWasmUrl = full
    const idx = full.indexOf('/peartube_web.wasm')
    trackedLiteWasmUrl = idx >= 0 ? full.slice(0, idx) + '/peartube_web_lite.wasm' + full.slice(idx + '/peartube_web.wasm'.length) : ''
  } catch (err) { console.debug('recordWasmUrls:', err) }
}

function readWorkerWasmEncodedBytes() {
  let lite = 0, full = 0
  if (!trackedLiteWasmUrl && !trackedFullWasmUrl) return { lite, full }
  const entries = self.performance?.getEntriesByType?.('resource') || []
  for (let i = entries.length - 1; i >= 0; i--) {
    const name = typeof entries[i]?.name === 'string' ? entries[i].name : ''
    const size = Number(entries[i]?.encodedBodySize) || 0
    if (size <= 0) continue
    if (!lite && trackedLiteWasmUrl && name === trackedLiteWasmUrl) lite = size
    else if (!full && trackedFullWasmUrl && name === trackedFullWasmUrl) full = size
  }
  return { lite, full }
}

self.fetch = async function localFileFetch(input, init) {
  const url = extractUrl(input)
  if (!url.startsWith(LOCAL_URL_PREFIX) && (!localUrl || url !== localUrl)) {
    return arguments.length <= 1 ? origFetch.call(self, input) : origFetch.call(self, input, init)
  }
  if (!localFile || !localUrl || url !== localUrl) return new Response(null, { status: 404 })
  const signal = init?.signal !== undefined ? init.signal : input?.signal
  if (signal?.aborted) throw makeAbortError()
  const rangeHeader = init && init.headers !== undefined ? readHeaderValue(init.headers, 'range') : readHeaderValue(input?.headers, 'range')
  const totalSize = Number(localFile.size) || 0
  const resolved = resolveLocalRange(rangeHeader, totalSize)
  if (!resolved.range) return new Response(null, { status: resolved.status, headers: resolved.headers })
  if (totalSize === 0) return new Response(new ArrayBuffer(0), { status: 200, headers: resolved.headers })
  const slice = resolved.range.full ? localFile : localFile.slice(resolved.range.start, resolved.range.end + 1)
  return new Response(createAbortableBlobStream(slice, signal, fileGen), { status: resolved.status, headers: resolved.headers })
}

class LocalAwareXHR {
  constructor() {
    this._delegate = null; this._isLocalVirtual = false; this._openedUrl = ''; this._openedGen = -1
    this._reqHeaders = {}; this._resHeaders = {}; this._responseType = ''; this._timeout = 0
    this.status = 0; this.readyState = 0; this.response = null
  }
  get responseType() { return this._delegate ? this._delegate.responseType : this._responseType }
  set responseType(val) { this._responseType = val; if (this._delegate) this._delegate.responseType = val }
  get timeout() { return this._delegate ? this._delegate.timeout : this._timeout }
  set timeout(val) { this._timeout = val; if (this._delegate) this._delegate.timeout = val }
  open(method, url, async = true) {
    this._reqHeaders = {}; this._resHeaders = {}
    const normUrl = extractUrl(url)
    const isLocalSync = String(method || '').toUpperCase() === 'GET' && async === false &&
      (normUrl.startsWith(LOCAL_URL_PREFIX) || (localUrl && normUrl === localUrl))
    if (isLocalSync) {
      this._isLocalVirtual = true; this._openedUrl = normUrl; this._openedGen = fileGen; this._delegate = null
      this.status = 0; this.response = null; this.readyState = 1
      return
    }
    this._isLocalVirtual = false; this._openedUrl = ''; this._openedGen = -1
    this._delegate = new OrigXHR()
    if (this._responseType) this._delegate.responseType = this._responseType
    if (this._timeout) this._delegate.timeout = this._timeout
    this._delegate.open(method, url, async)
  }
  setRequestHeader(name, value) {
    if (this._delegate) return this._delegate.setRequestHeader(name, value)
    this._reqHeaders[String(name).toLowerCase()] = String(value)
  }
  getResponseHeader(name) {
    if (this._delegate) return this._delegate.getResponseHeader(name)
    const key = String(name || '').toLowerCase()
    return Object.prototype.hasOwnProperty.call(this._resHeaders, key) ? this._resHeaders[key] : null
  }
  abort() {
    this._delegate?.abort()
    this._isLocalVirtual = false; this._openedUrl = ''; this._openedGen = -1
    this._reqHeaders = {}; this._resHeaders = {}; this.status = 0; this.readyState = 0; this.response = null
  }
  send(body) {
    if (this._delegate) {
      this._delegate.send(body)
      this.status = this._delegate.status; this.readyState = this._delegate.readyState; this.response = this._delegate.response
      return
    }
    this.readyState = 4
    if (!this._isLocalVirtual || !localFile || this._openedGen !== fileGen || this._openedUrl !== localUrl) {
      this.status = 404; this.response = new ArrayBuffer(0); this._resHeaders = {}; return
    }
    const totalSize = Number(localFile.size) || 0
    const resolved = resolveLocalRange(this._reqHeaders.range || '', totalSize)
    this.status = resolved.status
    this._resHeaders = Object.fromEntries(Object.entries(resolved.headers).map(([k, v]) => [k.toLowerCase(), v]))
    if (!resolved.range || totalSize === 0) { this.response = new ArrayBuffer(0); return }
    const slice = resolved.range.full ? localFile : localFile.slice(resolved.range.start, resolved.range.end + 1)
    if (!readerSync) readerSync = new self.FileReaderSync()
    this.response = slice.size > 0 ? readerSync.readAsArrayBuffer(slice) : new ArrayBuffer(0)
  }
}

self.XMLHttpRequest = LocalAwareXHR
self.importScripts('../assets/player-worker.js')

const innerOnMessage = self.onmessage
self.onmessage = function localWorkerOnMessage(ev) {
  const msg = ev?.data
  if (msg?.cmd === 'setLocalFile' || msg?.cmd === 'clearLocalFile') {
    fileGen++; cancelActiveLocalStreams()
    localFile = msg.cmd === 'setLocalFile' && typeof msg.file?.slice === 'function' ? msg.file : null
    localUrl = msg.cmd === 'setLocalFile' && typeof msg.url === 'string' ? msg.url : ''
    return
  }
  if (msg?.cmd === 'wasmTiming') {
    const sizes = readWorkerWasmEncodedBytes()
    self.postMessage({ type: 'wasmTiming', liteEncodedBytes: sizes.lite, fullEncodedBytes: sizes.full })
    return
  }
  if ((msg?.cmd === 'warmup' || msg?.cmd === 'open') && msg.wasmUrl) recordWasmUrls(msg.wasmUrl)
  if (typeof innerOnMessage === 'function') return innerOnMessage.call(self, ev)
}
