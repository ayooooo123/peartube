// Pluggable Direct P2P BitTorrent magnet fallback adapter.
// Supports the in-process embedded BitTorrent engine (`peartube-torrent-bare`) or an
// optional configured HTTP BitTorrent streamer (e.g. TorrServer / local sidecar).
import { httpFetch, httpJson } from './http-client.js'
import { buildMagnet } from './release-parser.js'

const MAX_FILE_IDX = 4095

export function createTorrentAdapter({
  getConfig,
  nativeResolver = null,
  allowPrivate = false
} = {}) {
  function hasNative() {
    return (
      typeof nativeResolver === 'function' ||
      Boolean(nativeResolver && typeof nativeResolver.resolveMagnet === 'function')
    )
  }

  function status() {
    const cfg = getConfig?.() || {}
    if (hasNative()) {
      const st =
        nativeResolver && typeof nativeResolver === 'object' ? nativeResolver.status?.() || {} : {}
      if (!cfg.enabled) {
        return {
          available: false,
          mode: 'disabled',
          enabled: false,
          activeTorrents: Number(st.activeTorrents) || 0,
          cacheBytes: Number(st.cacheBytes) || 0,
          cacheMaxBytes: Number(st.cacheMaxBytes) || 0,
          seedingEnabled: false
        }
      }
      const fallbackMax = (Number(cfg.cacheMaxMb) || 2048) * 1024 * 1024
      return {
        available: true,
        mode: 'embedded',
        enabled: true,
        activeTorrents: Number(st.activeTorrents) || 0,
        cacheBytes: Number(st.cacheBytes) || 0,
        cacheMaxBytes: Number(st.cacheMaxBytes) || fallbackMax,
        seedingEnabled: Boolean(st.seedingEnabled ?? cfg.seedingEnabled)
      }
    }
    if (cfg.enabled && cfg.engineUrl) {
      return {
        available: true,
        mode: 'http-engine',
        enabled: true,
        engineUrl: cfg.engineUrl,
        activeTorrents: 0,
        cacheBytes: 0,
        cacheMaxBytes: 0,
        seedingEnabled: Boolean(cfg.seedingEnabled)
      }
    }
    return {
      available: false,
      mode: 'needs_engine',
      enabled: Boolean(cfg.enabled),
      activeTorrents: 0,
      cacheBytes: 0,
      cacheMaxBytes: 0,
      seedingEnabled: false
    }
  }

  async function testConnection(cfgOverride = null) {
    const cfg = cfgOverride || getConfig?.() || {}
    const engineUrl = typeof cfg.engineUrl === 'string' ? cfg.engineUrl.trim() : ''
    if (engineUrl) {
      const base = engineUrl.replace(/\/+$/, '')
      const res = await httpFetch(`${base}/echo`, { timeoutMs: 5_000, allowPrivate }).catch(
        (err) => {
          if (err?.code === 'ERR_SSRF' || err?.status === 400 || err?.status === 403) throw err
          return null
        }
      )
      if (res && res.status >= 200 && res.status < 300) {
        return { ok: true, detail: `BitTorrent engine reachable (${base})` }
      }
      const root = await httpFetch(base, { timeoutMs: 5_000, allowPrivate })
      if (root.status >= 200 && root.status < 400) {
        return { ok: true, detail: `BitTorrent engine reachable (${base})` }
      }
      throw Object.assign(new Error(`BitTorrent engine answered HTTP ${root.status}`), {
        status: 502
      })
    }
    if (hasNative()) {
      if (!cfg.enabled) {
        throw Object.assign(new Error('Direct BitTorrent fallback is disabled'), { status: 400 })
      }
      return { ok: true, detail: 'Embedded BitTorrent engine ready' }
    }
    throw Object.assign(new Error('Direct BitTorrent engine URL is not configured'), {
      status: 400
    })
  }

  async function resolveMagnet(candidate, sel = {}) {
    const cfg = getConfig?.() || {}
    if (!cfg.enabled) {
      throw Object.assign(new Error('Direct BitTorrent fallback is disabled'), { status: 400 })
    }
    let fileIdx
    if (candidate.fileIdx !== null && candidate.fileIdx !== undefined) {
      const raw = candidate.fileIdx
      const valid = typeof raw === 'number' || (typeof raw === 'string' && /^\d+$/.test(raw.trim()))
      const idx = valid ? Number(typeof raw === 'string' ? raw.trim() : raw) : NaN
      if (!Number.isInteger(idx) || idx < 0 || idx > MAX_FILE_IDX) {
        throw Object.assign(new Error(`Invalid torrent fileIdx: ${raw}`), { status: 400 })
      }
      fileIdx = idx
    }
    const magnet =
      candidate.magnet || buildMagnet(candidate.infoHash, candidate.title, candidate.trackers)
    if (!magnet) throw Object.assign(new Error('Candidate has no magnet link'), { status: 400 })

    if (hasNative()) {
      const opts = {
        ...sel,
        fileIdx,
        title: candidate.title || ''
      }
      const res =
        typeof nativeResolver === 'function'
          ? await nativeResolver(magnet, opts)
          : await nativeResolver.resolveMagnet(magnet, opts)
      if (res?.sessionId) {
        return {
          kind: 'torrent',
          sessionId: res.sessionId,
          httpPort: Number(res.httpPort || nativeResolver?.httpPort?.() || 0),
          url: res.httpUrl || res.url || '',
          filename: res.filename || candidate.filename || `${candidate.title || 'stream'}.mkv`,
          sizeBytes: Number(res.sizeBytes) || 0,
          provider: res.provider || 'bittorrent'
        }
      }
      return {
        kind: 'http',
        url: res?.url || '',
        filename: res?.filename || candidate.filename || `${candidate.title || 'stream'}.mkv`,
        sizeBytes: Number(res?.sizeBytes) || 0,
        provider: res?.provider || 'bittorrent'
      }
    }
    if (!cfg.engineUrl) {
      throw Object.assign(
        new Error(
          'No direct BitTorrent engine configured (set an engine URL or add a debrid provider)'
        ),
        { status: 501 }
      )
    }

    const base = cfg.engineUrl.replace(/\/+$/, '')
    const addRes = await httpJson(`${base}/torrents`, {
      method: 'POST',
      body: { action: 'add', link: magnet, title: candidate.title || '', save_to_db: false },
      timeoutMs: 12_000,
      allowPrivate
    }).catch(() => null)

    const hash = addRes?.data?.hash || candidate.infoHash
    const idx = fileIdx !== undefined ? fileIdx + 1 : 1
    const streamUrl = hash
      ? `${base}/stream?link=${encodeURIComponent(hash)}&index=${idx}&play`
      : `${base}/stream?link=${encodeURIComponent(magnet)}&index=${idx}&play`

    return {
      kind: 'http',
      url: streamUrl,
      filename: candidate.filename || `${candidate.title || 'stream'}.mkv`,
      sizeBytes: Number(candidate.sizeBytes) || 0,
      provider: 'bittorrent'
    }
  }

  return {
    status,
    testConnection,
    resolveMagnet,
    httpPort: () =>
      nativeResolver && typeof nativeResolver === 'object' ? nativeResolver.httpPort?.() || 0 : 0,
    readRange: (sessionId, start, endInclusive, opts) =>
      nativeResolver && typeof nativeResolver === 'object' && nativeResolver.readRange
        ? nativeResolver.readRange(sessionId, start, endInclusive, opts)
        : Promise.reject(Object.assign(new Error('readRange unavailable'), { status: 501 })),
    updateConfig: (cfg, opts) =>
      nativeResolver && typeof nativeResolver === 'object'
        ? nativeResolver.updateConfig?.(cfg, opts)
        : undefined,
    releaseSession: (sessionId) =>
      nativeResolver && typeof nativeResolver === 'object'
        ? nativeResolver.releaseSession?.(sessionId)
        : undefined,
    clearCache: () =>
      nativeResolver && typeof nativeResolver === 'object' && nativeResolver.clearCache
        ? nativeResolver.clearCache()
        : Promise.resolve({ reclaimedBytes: 0 }),
    cacheBytes: () => nativeResolver?.cacheBytes?.() || 0,
    inUse: () => Boolean(nativeResolver?.inUse?.()),
    close: () =>
      nativeResolver && typeof nativeResolver === 'object' ? nativeResolver.close?.() : undefined
  }
}
