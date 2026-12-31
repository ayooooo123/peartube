// Embedded in-process BitTorrent engine lifecycle & internal acquire stream bridge.
// Wraps `peartube-torrent-bare` lazily so Node, Bare, and BareKit worklets share one
// config/lifecycle adapter while keeping `bin/relay.js` and `src/external/manager.js` lean.
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { Readable } from 'streamx'
import { logger } from '#logger'
import { INTERNAL_STREAM_PREFIX } from '../acquire-jobs.js'
import { dirBytesSafe, purgeDirContentsSafe } from '../node/safe-dir-scan.js'
import { createDebridClient, resolveWithDebrid } from './debrid.js'
import { homeRelayAuth } from './home-relay.js'
import { httpJson } from './http-client.js'
import { testIndexer } from './indexers.js'
import { testNntpServer } from './usenet.js'

const RANGE_CHUNK_BYTES = 512 * 1024

// BareKit worklets on macOS/iOS (JSC/QuickJS) do not support dynamic `import()`, so
// `worklet/worker.js` statically imports `peartube-torrent-bare` and registers it here at boot.
let registeredTorrentAddon = null
export function registerTorrentAddon(mod) {
  const resolved = mod?.createTorrentEngine ? mod : mod?.default
  if (typeof resolved?.createTorrentEngine === 'function' && resolved.binding !== null)
    registeredTorrentAddon = resolved
}

function effectiveCacheMaxMb(cfg, cacheMaxGb) {
  const base = Number(cfg?.cacheMaxMb) || 2048
  const gb = Number(cacheMaxGb) || 0
  // Half of the cap: a full torrent cache must leave room to stream a film.
  if (gb > 0) return Math.max(64, Math.min(base, Math.floor((gb * 1e9) / 2 / 1024 ** 2)))
  return base
}

function buildEngineConfig(storage, cfg = {}, { privateRouting = false, cacheMaxGb = 0 } = {}) {
  return {
    storageDir: join(storage, 'torrent-cache'),
    enabled: cfg.enabled !== false,
    cacheMaxMb: effectiveCacheMaxMb(cfg, cacheMaxGb),
    maxConnections: Number(cfg.maxConnections) || 64,
    seedingEnabled: Boolean(cfg.seedingEnabled),
    maxUploadKbps: Number(cfg.maxUploadKbps) || 0,
    seedRatioLimit: Number.isFinite(Number(cfg.seedRatioLimit)) ? Number(cfg.seedRatioLimit) : 1.0,
    dhtEnabled: Boolean(cfg.dhtEnabled ?? true) && !privateRouting,
    lsdEnabled: !privateRouting,
    trackersEnabled: true,
    enableHttpServer: true
  }
}

export function createEmbeddedTorrentResolver({ storage, getConfig = null, getNode = null } = {}) {
  const cacheDir = join(storage, 'torrent-cache')
  let engine = null
  let loading = null
  let opening = 0
  let idleBytes = null // the cache folder's size while no engine writes to it
  let closed = false
  let unavailable = false
  let lastSig = ''
  let pendingCfg = null
  let pendingOpts = null

  function currentOpts() {
    const node = getNode?.()
    const st = node?.status?.()
    const maxBytes = Number(st?.cacheMaxBytes) || 0
    return {
      privateRouting: Boolean(node?.privateRouting),
      cacheMaxGb: maxBytes > 0 ? maxBytes / 1e9 : 0
    }
  }

  async function ensureEngine(cfgOverride = null, optsOverride = null) {
    if (closed || unavailable) return null
    if (engine) return engine
    if (loading) return loading
    loading = (async () => {
      try {
        const mod = registeredTorrentAddon || (await import('peartube-torrent-bare'))
        if (closed) return null
        const createFn = mod.createTorrentEngine || mod.default?.createTorrentEngine
        if (typeof createFn !== 'function') {
          unavailable = true
          return null
        }
        const cfg = cfgOverride || pendingCfg || getConfig?.() || {}
        const opts = optsOverride || pendingOpts || currentOpts()
        const engineCfg = buildEngineConfig(storage, cfg, opts)
        engine = createFn(engineCfg)
        idleBytes = null
        lastSig = JSON.stringify(engineCfg)
        return engine
      } catch (err) {
        if (globalThis.Bare)
          console.error(
            '[peartube-torrent-bare] load failed:',
            err?.stack || err?.message || String(err)
          )
        unavailable = true
        return null
      }
    })()
    // Not inside the task: a registered addon ends it before `loading` is set.
    loading.finally(() => {
      loading = null
    })
    return loading
  }

  // Counted before the first await, so that no cleanup closes the engine in between.
  async function useEngine(fn) {
    opening++
    try {
      const eng = await ensureEngine()
      if (!eng) {
        throw Object.assign(new Error('Embedded BitTorrent engine is unavailable'), { status: 501 })
      }
      return await fn(eng)
    } finally {
      opening--
    }
  }

  return {
    init: (cfg, opts) => ensureEngine(cfg, opts),
    status() {
      if (closed || !engine) {
        const cfg = pendingCfg || getConfig?.() || {}
        const maxMb = effectiveCacheMaxMb(cfg, (pendingOpts || currentOpts()).cacheMaxGb)
        return {
          available: !closed && !unavailable && Boolean(cfg.enabled),
          enabled: Boolean(cfg.enabled),
          mode: cfg.enabled ? 'embedded' : 'disabled',
          activeTorrents: 0,
          cacheBytes: 0,
          cacheMaxBytes: maxMb * 1024 * 1024,
          seedingEnabled: Boolean(cfg.seedingEnabled)
        }
      }
      return engine.status()
    },
    httpPort: () => (engine && !closed ? engine.httpPort : 0),
    resolveMagnet: (magnet, opts = {}) => useEngine((eng) => eng.resolveMagnet(magnet, opts)),
    readRange: (sessionId, start, endInclusive, opts = {}) =>
      useEngine((eng) => eng.readRange(sessionId, start, endInclusive, opts)),
    async updateConfig(cfg, opts = null) {
      if (closed) return
      pendingCfg = cfg || null
      pendingOpts = opts || null
      const eng = engine || (loading ? await loading : null)
      if (!eng || closed) return
      const resolvedOpts = opts || currentOpts()
      const nextCfg = buildEngineConfig(storage, cfg || getConfig?.() || {}, resolvedOpts)
      const sig = JSON.stringify(nextCfg)
      if (sig === lastSig) return
      eng.updateConfig(nextCfg)
      lastSig = sig
    },
    async releaseSession(sessionId) {
      if (!engine || closed || !sessionId) return
      await engine.releaseSession(sessionId).catch(() => {})
      getNode?.()
        ?.enforceCacheCeiling?.({ fresh: true })
        .catch(() => {})
    },
    cacheBytes() {
      if (engine) return Number(engine.status?.()?.cacheBytes) || 0
      idleBytes ??= dirBytesSafe(cacheDir)
      return idleBytes
    },
    // The engine keeps a torrent from its first read until the player's stream token ends, also while it is paused.
    inUse: () => Boolean(loading) || opening > 0 || Number(engine?.status?.()?.activeTorrents) > 0,
    async clearCache() {
      if (closed) return { reclaimedBytes: 0 }
      if (loading) {
        try {
          await loading
        } catch (err) {
          logger.debug('embedded-torrent clearCache load wait failed:', err?.message || err)
        }
      }
      if (engine) {
        const st = engine.status?.() || {}
        if (opening > 0 || Number(st.activeTorrents) > 0) return { reclaimedBytes: 0 }
        engine.close()
        engine = null
        lastSig = ''
      }
      const reclaimedBytes = purgeDirContentsSafe(cacheDir)
      idleBytes = null
      return { reclaimedBytes }
    },
    async close() {
      if (closed) return
      closed = true
      if (loading) await loading.catch(() => {})
      if (engine) {
        engine.close()
        engine = null
      }
    }
  }
}

export function isInternalExternalStreamUrl(url) {
  return typeof url === 'string' && url.startsWith(INTERNAL_STREAM_PREFIX)
}

export function extractInternalStreamToken(url) {
  if (!isInternalExternalStreamUrl(url)) return ''
  return url.slice(INTERNAL_STREAM_PREFIX.length).split(/[?#]/)[0]
}

export function buildInternalStreamUrl(token) {
  return `${INTERNAL_STREAM_PREFIX}${token}`
}

export function openLoopbackTorrentRequest({
  port,
  sessionId,
  method = 'GET',
  range = '',
  timeoutMs = 20_000
}) {
  return new Promise((resolve, reject) => {
    let settled = false
    const done = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(val)
    }
    const headers = { accept: '*/*', 'accept-encoding': 'identity' }
    if (range) headers.range = range
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: `/stream/${encodeURIComponent(sessionId)}`,
        method,
        headers,
        agent: false
      },
      (res) => {
        done(null, { req, res, status: res.statusCode || 200, headers: res.headers })
      }
    )
    const timer = setTimeout(() => {
      req.destroy(Object.assign(new Error('Embedded torrent stream timed out'), { status: 504 }))
    }, timeoutMs)
    timer.unref?.()
    req.on('error', (err) => done(err))
    req.end()
  })
}

export function openTorrentAcquireStream({ resolved, torrent, headers = {}, controller = null }) {
  const port = Number(resolved.httpPort || torrent?.httpPort?.() || 0)
  if (port > 0 && resolved.sessionId) {
    return new Promise((resolve, reject) => {
      if (controller?.aborted) return reject(new Error('Cancelled'))
      const reqHeaders = { accept: '*/*', 'accept-encoding': 'identity' }
      if (headers.range) reqHeaders.range = headers.range
      let settled = false
      const onAbort = () => req.destroy(new Error('Cancelled'))
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          path: `/stream/${encodeURIComponent(resolved.sessionId)}`,
          method: 'GET',
          headers: reqHeaders,
          agent: false
        },
        (res) => {
          if (settled) return
          settled = true
          if (controller && controller.onabort === onAbort) controller.onabort = null
          if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300) {
            res.resume?.()
            reject(
              Object.assign(new Error(`Source answered ${res.statusCode}`), {
                status: res.statusCode
              })
            )
            return
          }
          resolve(res)
        }
      )
      if (controller) controller.onabort = onAbort
      req.once('error', (err) => {
        if (settled) return
        settled = true
        if (controller && controller.onabort === onAbort) controller.onabort = null
        reject(err)
      })
      req.end()
    })
  }

  const total = Number(resolved.sizeBytes) || 0
  const m = /^bytes=(\d+)-(\d*)$/i.exec(String(headers.range || ''))
  const start = m ? Number(m[1]) : 0
  const end = m && m[2] ? Math.min(total - 1, Number(m[2])) : Math.max(0, total - 1)
  if (total <= 0 || start >= total || end < start) {
    return Promise.reject(Object.assign(new Error('Source answered 416'), { status: 416 }))
  }
  const len = end - start + 1
  const outHdrs = {
    'content-length': String(len),
    'accept-ranges': 'bytes',
    ...(m ? { 'content-range': `bytes ${start}-${end}/${total}` } : {})
  }
  const stream = Readable.from(
    (async function* () {
      for (let pos = start; pos <= end;) {
        if (controller?.aborted) throw new Error('Cancelled')
        const chunkEnd = Math.min(end, pos + RANGE_CHUNK_BYTES - 1)
        const buf = await torrent.readRange(resolved.sessionId, pos, chunkEnd, { controller })
        if (!buf || buf.byteLength === 0) break
        yield buf
        pos += buf.byteLength
      }
    })()
  )
  stream.statusCode = m ? 206 : 200
  stream.headers = outHdrs
  return Promise.resolve(stream)
}

export async function runExternalConnectionTest({
  saved,
  torrent,
  allowPrivateUrls,
  kind,
  config: item = {},
  id = ''
}) {
  if (kind === 'debrid') {
    const existing = id ? saved.debrid.find((d) => d.id === id) : null
    const merged = { ...existing, ...item, apiKey: item.apiKey || existing?.apiKey || '' }
    return createDebridClient(merged, {
      timeoutMs: 10_000,
      allowPrivate: allowPrivateUrls
    }).testAccount()
  }
  if (kind === 'indexer') {
    const existing = id ? saved.indexers.find((i) => i.id === id) : null
    const merged = { ...existing, ...item, apiKey: item.apiKey || existing?.apiKey || '' }
    return testIndexer(merged, {
      timeoutMs: 10_000,
      allowPrivate: allowPrivateUrls,
      allowLan: true
    })
  }
  if (kind === 'usenet') {
    const existing = id ? saved.usenet.servers.find((s) => s.id === id) : null
    const merged = { ...existing, ...item, password: item.password || existing?.password || '' }
    return testNntpServer(merged, { timeoutMs: 10_000 })
  }
  if (kind === 'torrent') {
    const patch = item && typeof item === 'object' ? item : {}
    return torrent.testConnection({ ...saved.torrent, ...patch })
  }
  if (kind === 'homeRelay') {
    const url = (item.url || saved.homeRelay.url || '').replace(/\/+$/, '')
    const token = item.apiToken || saved.homeRelay.apiToken || ''
    if (!url) throw Object.assign(new Error('Home relay URL is required'), { status: 400 })
    const res = await httpJson(`${url}/v1/status`, {
      headers: homeRelayAuth(token),
      timeoutMs: 8_000,
      allowPrivate: allowPrivateUrls,
      allowLan: true
    })
    if (res.status !== 200 || !res.data?.tracker)
      throw new Error(`Home relay answered HTTP ${res.status}`)
    return { ok: true, detail: `Relay ready (channel ${String(res.data.tracker).slice(0, 12)}…)` }
  }
  throw Object.assign(new Error(`Unknown test target: ${kind}`), { status: 400 })
}

const REFRESH_COOLDOWN_MS = 5_000

export async function refreshHttpTokenEntry({ entry, cfg, allowPrivateUrls, force = false }) {
  if (!entry || entry.resolved?.kind !== 'http') return false
  const candidate = entry.meta?.candidate
  if (!candidate || candidate.kind === 'direct' || candidate.kind === 'nzb') return false
  if (entry.refreshPromise) return entry.refreshPromise
  const now = Date.now()
  if (!force && entry.lastRefreshedAt && now - entry.lastRefreshedAt < REFRESH_COOLDOWN_MS) {
    return false
  }
  const activeProviders = (cfg?.debrid || []).filter((d) => d && d.enabled !== false && d.apiKey)
  if (!activeProviders.length) return false

  const preferredId = entry.resolved.providerId
  const ordered = preferredId
    ? [...activeProviders].sort(
        (a, b) => (a.id === preferredId ? -1 : 0) - (b.id === preferredId ? -1 : 0)
      )
    : activeProviders

  const task = (async () => {
    try {
      const fresh = await resolveWithDebrid(ordered, candidate, entry.meta, {
        allowPrivate: allowPrivateUrls
      })
      if (!fresh?.url) return false
      const prevSize = Number(entry.resolved.sizeBytes) || 0
      const nextSize = Number(fresh.sizeBytes) || 0
      if (prevSize > 0 && nextSize > 0 && prevSize !== nextSize) return false
      entry.resolved.url = fresh.url
      if (fresh.provider) entry.resolved.provider = fresh.provider
      if (fresh.providerId) entry.resolved.providerId = fresh.providerId
      if (!prevSize && nextSize > 0) entry.resolved.sizeBytes = nextSize
      entry.lastRefreshedAt = Date.now()
      return true
    } catch (err) {
      void err
      entry.lastRefreshedAt = Date.now()
      return false
    } finally {
      entry.refreshPromise = null
    }
  })()
  entry.refreshPromise = task
  return task
}

export async function resolveDebridWithTorrentFallback({
  cfg,
  candidate,
  meta,
  torrent,
  allowPrivateUrls,
  avoidProvider = ''
}) {
  try {
    const sel = avoidProvider ? { ...meta, avoidProvider } : meta
    const dRes = await resolveWithDebrid(cfg.debrid, candidate, sel, {
      allowPrivate: allowPrivateUrls
    })
    return { kind: 'http', ...dRes }
  } catch (debridErr) {
    if (!cfg.torrent.enabled) throw debridErr
    try {
      return await torrent.resolveMagnet(candidate, meta)
    } catch (btErr) {
      throw Object.assign(
        new Error(`${debridErr.message}; BitTorrent fallback failed: ${btErr.message}`),
        { status: btErr.status || debridErr.status || 502 }
      )
    }
  }
}
