'use strict'
let binding = null
let bindingError = null
try {
  binding = require('../binding.js')
} catch (err) {
  bindingError = err
}

const MAX_READ_RANGE = 16 * 1024 * 1024

function wireCancel (opts) {
  const signal = opts?.signal || null
  if (!signal && !opts?.controller) return { cancel: null, cleanup: () => {} }
  const cancel = binding.createCancel()
  if (signal?.aborted) {
    binding.tripCancel(cancel)
    return { cancel, cleanup: () => {} }
  }
  const onAbort = () => binding.tripCancel(cancel)
  if (signal) signal.addEventListener('abort', onAbort, { once: true })
  if (opts?.controller) opts.controller.onabort = onAbort
  return {
    cancel,
    cleanup: () => {
      if (signal) signal.removeEventListener('abort', onAbort)
      if (opts?.controller && opts.controller.onabort === onAbort) opts.controller.onabort = null
    }
  }
}

function closedStatus () {
  return {
    available: false,
    enabled: false,
    mode: 'disabled',
    activeTorrents: 0,
    cacheBytes: 0,
    cacheMaxBytes: 0,
    seedingEnabled: false,
    httpPort: 0
  }
}

class TorrentEngine {
  constructor (config = {}) {
    if (!binding) {
      throw bindingError || new Error('peartube-torrent-bare native addon is unavailable on this platform')
    }
    const cfg = { enableHttpServer: true, ...config }
    this._handle = binding.create(JSON.stringify(cfg))
    this._closed = false
  }

  get closed () {
    return this._closed
  }

  get httpPort () {
    if (this._closed) return 0
    return binding.httpPort(this._handle) || 0
  }

  status () {
    if (this._closed) return closedStatus()
    const raw = binding.status(this._handle)
    if (!raw) return closedStatus()
    const parsed = JSON.parse(raw)
    if (parsed.httpPort === undefined) parsed.httpPort = this.httpPort
    return parsed
  }

  updateConfig (config = {}) {
    if (this._closed) throw new Error('BitTorrent engine is closed')
    const cfg = { enableHttpServer: true, ...config }
    binding.updateConfig(this._handle, JSON.stringify(cfg))
  }

  async resolveMagnet (magnet, opts = {}, cancelOpts = {}) {
    if (this._closed) {
      throw Object.assign(new Error('BitTorrent engine is closed'), { status: 400 })
    }
    const { cancel, cleanup } = wireCancel(cancelOpts)
    try {
      const payload = {
        ...(opts.fileIdx !== undefined && opts.fileIdx !== null ? { fileIdx: opts.fileIdx } : {}),
        ...(opts.title ? { title: String(opts.title) } : {}),
        ...(opts.season !== undefined && opts.season !== null ? { season: Number(opts.season) } : {}),
        ...(opts.episode !== undefined && opts.episode !== null ? { episode: Number(opts.episode) } : {}),
        ...(Array.isArray(opts.initialPeers) && opts.initialPeers.length ? { initialPeers: opts.initialPeers } : {}),
        ...(opts.timeoutMs ? { timeoutMs: Number(opts.timeoutMs) } : {})
      }
      const raw = await binding.resolveMagnet(this._handle, String(magnet || ''), JSON.stringify(payload), cancel)
      const res = JSON.parse(raw)
      if (!res.httpUrl && this.httpPort > 0 && res.sessionId) {
        res.httpUrl = `http://127.0.0.1:${this.httpPort}/stream/${res.sessionId}`
      }
      return { ...res, httpPort: this.httpPort }
    } finally {
      cleanup()
    }
  }

  async readRange (sessionId, start, endInclusive, cancelOpts = {}) {
    if (this._closed) {
      throw Object.assign(new Error('BitTorrent engine is closed'), { status: 400 })
    }
    const s = Number(start)
    const e = Number(endInclusive)
    if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || s < 0 || e < s || (e - s + 1) > MAX_READ_RANGE) {
      throw Object.assign(new Error(`Invalid or oversized readRange (${start}-${endInclusive})`), { status: 400 })
    }
    const { cancel, cleanup } = wireCancel(cancelOpts)
    try {
      const ab = await binding.readRange(this._handle, String(sessionId || ''), s, e, cancel)
      return Buffer.from(ab)
    } finally {
      cleanup()
    }
  }

  async releaseSession (sessionId) {
    if (this._closed || !sessionId) return { ok: true }
    const raw = await binding.releaseSession(this._handle, String(sessionId))
    return JSON.parse(raw)
  }

  close () {
    if (this._closed) return
    this._closed = true
    binding.destroy(this._handle)
  }
}

function createTorrentEngine (config = {}) {
  return new TorrentEngine(config)
}

exports.TorrentEngine = TorrentEngine
exports.createTorrentEngine = createTorrentEngine
exports.binding = binding
