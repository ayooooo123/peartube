// Classic Web Worker shim that lets web/assets/player-worker.js read local File/Blob
// byte ranges via Response(206) and FileReaderSync without modifying player-worker.js.
const LOCAL_URL_PREFIX = 'https://local.peartube.demo/'
const origFetch = self.fetch
const OrigXHR = self.XMLHttpRequest

let localUrl = ''
let localFile = null
let readerSync = null

function makeAbortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('The operation was aborted.', 'AbortError')
  }
  const err = new Error('The operation was aborted.')
  err.name = 'AbortError'
  return err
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
  if (!m || (m[1] === '' && m[2] === '')) return null
  if (totalSize <= 0) return null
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
    return {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(totalSize)
    }
  }
  return {
    'Accept-Ranges': 'bytes',
    'Content-Range': `bytes ${range.start}-${range.end}/${totalSize}`,
    'Content-Length': String(range.end - range.start + 1)
  }
}

function isStaleLocalUrl(url) {
  return typeof url === 'string' && url.startsWith(LOCAL_URL_PREFIX) && url !== localUrl
}

function getFileReaderSync() {
  if (!readerSync) {
    readerSync = new self.FileReaderSync()
  }
  return readerSync
}

self.fetch = async function localFileFetch(input, init) {
  const url = typeof input === 'string' ? input : input?.url || ''
  if (isStaleLocalUrl(url)) {
    return new Response(null, { status: 404 })
  }
  if (!localFile || !localUrl || url !== localUrl) {
    return origFetch.call(self, input, init)
  }
  if (init?.signal?.aborted) {
    throw makeAbortError()
  }
  const rangeHeader =
    readHeaderValue(init?.headers, 'range') || readHeaderValue(input?.headers, 'range')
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
  const body = range.full ? localFile : localFile.slice(range.start, range.end + 1)
  return new Response(body, {
    status: range.full ? 200 : 206,
    headers: buildRangeHeaders(range, totalSize)
  })
}

class LocalAwareXHR {
  constructor() {
    this._delegate = null
    this._isLocal = false
    this._isStale = false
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
    const isSyncGet = String(method || '').toUpperCase() === 'GET' && async === false
    if (isSyncGet && isStaleLocalUrl(url)) {
      this._isLocal = false
      this._isStale = true
      this._delegate = null
      this.readyState = 1
      return
    }
    if (isSyncGet && localFile && localUrl && url === localUrl) {
      this._isLocal = true
      this._isStale = false
      this._delegate = null
      this.readyState = 1
      return
    }
    this._isLocal = false
    this._isStale = false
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
    if (this._delegate) this._delegate.abort()
  }

  send(body) {
    if (this._delegate) {
      this._delegate.send(body)
      this.status = this._delegate.status
      this.readyState = this._delegate.readyState
      this.response = this._delegate.response
      return
    }
    if (this._isStale || !this._isLocal || !localFile) {
      this.status = 404
      this.readyState = 4
      this.response = new ArrayBuffer(0)
      return
    }
    const totalSize = Number(localFile.size) || 0
    const rangeHeader = this._reqHeaders.range || ''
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
    localFile = msg.file && typeof msg.file.slice === 'function' ? msg.file : null
    localUrl = typeof msg.url === 'string' ? msg.url : ''
    return
  }
  if (msg && msg.cmd === 'clearLocalFile') {
    localFile = null
    localUrl = ''
    return
  }
  if (typeof innerOnMessage === 'function') {
    return innerOnMessage.call(self, ev)
  }
}
