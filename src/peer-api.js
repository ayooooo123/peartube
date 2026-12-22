// Full-peer loopback HTTP API shared by the Bare worklet (and tests), mirroring
// peartube-native's LoopbackApi so JS and Rust app engines keep feature parity:
//   - private peer settings (<storage>/settings.json, 0600) with live Soulseek updates
//   - direct-URL and ubit link identification + durable acquisitions (<storage>/jobs.json)
//   - local mirror host (watch-dir staging, direct Soulseek, YouTube, SoundCloud, Rumble)
//   - Discover v2 creator feeds, browse, and owner-guarded thumbnail proxy (<storage>/discover.json)
import os from 'node:os'
import { join } from 'node:path'
import { createAcquirer } from './acquire.js'
import { CINEMETA_URL, send as fetchArt } from './art.js'
import { createChromecastController } from './cast-chromecast.js'
import { createDiscover } from './discover.js'
import { createExternalStreaming } from './external/manager.js'
import { createApi } from './http.js'
import { downloadPage, identify, ubitInfo } from './identify.js'
import { lanAddress } from './lan.js'
import { createMirrorHost } from './mirror.js'
import { API_PORT } from './protocol.js'
import { createSettings } from './settings.js'
import { privateUrlsAllowed } from './ssrf.js'

const metahub = (kind, size) => async (imdb) =>
  `https://images.metahub.space/${kind}/${size}/${imdb}/img`

const MIRROR_LIVE_KEYS = new Set([
  'feeds',
  'replicate',
  'replicateSources',
  'replicateFreeGb',
  'replicateMbps',
  'globalSearch',
  'slskUser',
  'slskPass',
  'slskServer'
])

export const VIRTUAL_IPC_API_URL = 'http://peartube.ipc'

function listenHost(srv, preferredPort, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const tryBind = (port) => {
      const onError = () => {
        srv.removeListener('listening', onListen)
        if (port !== 0) tryBind(0)
        else resolve(null)
      }
      const onListen = () => {
        srv.removeListener('error', onError)
        const addr = srv.address()
        const urlHost = host === '0.0.0.0' ? '127.0.0.1' : host
        resolve(addr?.port ? `http://${urlHost}:${addr.port}` : null)
      }
      srv.once('error', onError)
      srv.once('listening', onListen)
      srv.listen(port, host)
    }
    tryBind(preferredPort)
  })
}

export async function openPeerApi({
  node,
  storage: nodeStorage,
  accountStorage: storage = nodeStorage,
  externalStorage = storage,
  legacyExternalStorageDirs = [],
  preferredPort = API_PORT,
  listen = true,
  getCast = () => null,
  extraStatus = null,
  onSourcesChanged = null,
  onchange = null,
  allowPrivateUrls = privateUrlsAllowed()
}) {
  const ubitConfigDir = join(storage, 'ubit')
  const jobsFile = join(storage, 'jobs.json')
  // Scope the whole peer tree before any provider can load, resume or sweep work.
  const allowLegacyRecovery = storage === nodeStorage
  const settings = createSettings(storage)
  const cfg = (key) => settings.get(key)
  let server = null
  let serverBoundAll = false
  let bridgeInit = null
  let url = null
  let mirrorHost = null
  let suspended = false

  const notify = (event = 'update') => {
    server?.notify(event)
  }
  const emitUpdate = () => {
    notify('update')
    onchange?.()
  }

  const replicateValue = () => {
    if (!cfg('replicate')) return false
    const sources = cfg('replicateSources')
    return sources.length ? sources : true
  }
  const mirrorConfig = () => ({
    feeds: cfg('feeds'),
    replicate: replicateValue(),
    replicateMinFreeBytes: Math.max(0, Number(cfg('replicateFreeGb')) || 0) * 1024 * 1024 * 1024,
    replicateMbps: Math.max(0, Number(cfg('replicateMbps')) || 0),
    mediaCheck: Boolean(cfg('globalSearch')),
    slskUser: cfg('slskUser'),
    slskPass: cfg('slskPass'),
    slskServer: cfg('slskServer')
  })
  const hiverelayOpt = () => {
    const relays = cfg('hiverelays')
    const discover = Boolean(cfg('hiverelayDiscover'))
    if (!relays.length && !discover) return null
    return {
      relays: relays.join(','),
      apiKey: cfg('hiverelayApiKey') || null,
      discover,
      replicas: Math.max(1, Number(cfg('hiverelayReplicas')) || 3),
      includeCached: Boolean(replicateValue()),
      uploadMbps: Math.max(0, Number(cfg('hiverelayUploadMbps')) || 0)
    }
  }
  const searchServe = () =>
    cfg('globalSearch') ? { isMedia: (key) => Boolean(state.mirror?.isMedia(key)) } : null

  const acquirer = createAcquirer(node, jobsFile, {
    concurrency: Math.max(1, Math.min(32, Number(cfg('acquireConcurrency')) || 2)),
    defaultChannel: Boolean(cfg('publishChannel')),
    ubitConfigDir,
    allowPrivateUrls,
    openInternalStream: (u, h, c) => state.external?.openAcquireStream(u, h, c),
    onDone: emitUpdate
  })

  const state = {
    node,
    acquirer,
    mirror: null,
    settings,
    discover: null,
    external: null,
    identify: (link) =>
      identify(link, { cinemetaUrl: cfg('cinemetaUrl') || CINEMETA_URL, configDir: ubitConfigDir }),
    posterUrl: metahub('poster', 'medium'),
    backdropUrl: metahub('background', 'large'),
    logoUrl: metahub('logo', 'medium'),
    p2pOnlyMetadata: () => Boolean(node.meta?.isP2pOnly?.() || cfg('p2pOnlyMetadata')),
    get cast() {
      return getCast()
    },
    extraStatus: () => (extraStatus ? extraStatus(url) : {}),
    notify: (event = 'update') => {
      notify(event)
      if (event === 'update') onchange?.()
    },
    onSourcesChanged,
    onMetaSourcesChanged: (list) => {
      try {
        settings.update({ metaSources: list.map((s) => s.key) })
      } catch (err) {
        void err
      }
    },
    async applySettings(changed) {
      const has = (key) => changed.includes(key)
      if (has('allowedPeers')) {
        const peers = cfg('allowedPeers')
        node.setAllowedPeers?.(peers.length ? peers : null)
      }
      if (has('acquireConcurrency')) {
        acquirer.setConcurrency?.(Math.max(1, Math.min(32, Number(cfg('acquireConcurrency')) || 2)))
      }
      if (has('cacheMaxGb')) {
        node.setCacheMaxBytes?.(Math.max(0, Number(cfg('cacheMaxGb')) || 0) * 1e9)
        state.external?.applyNodeState?.().catch((err) => {
          void err
        })
      }
      if (has('globalSearch')) node.serveSearch?.(searchServe())
      if (has('p2pOnlyMetadata')) node.meta?.setP2pOnly?.(Boolean(cfg('p2pOnlyMetadata')))
      if (has('seedFullMetadata')) node.meta?.setSeedFull?.(Boolean(cfg('seedFullMetadata')))
      if (has('metaSources') && node.meta) {
        const want = new Set(cfg('metaSources'))
        for (const s of node.meta.listSources()) {
          if (!want.has(s.key) && !s.writable) await node.meta.removeSource(s.key)
        }
        for (const key of want) await node.meta.addSource(key)
      }
      if (has('rechunk') && cfg('rechunk')) {
        await mirrorStarting
        state.mirror?.run('blob-rechunk').catch((err) => {
          void err
        })
      }
      if (changed.some((k) => MIRROR_LIVE_KEYS.has(k))) {
        await mirrorStarting
        state.mirror?.configure(mirrorConfig())
      }
    }
  }
  const initialAllowed = cfg('allowedPeers')
  if (initialAllowed.length) node.setAllowedPeers?.(initialAllowed)
  if (cfg('globalSearch')) node.serveSearch?.(searchServe())
  if (cfg('p2pOnlyMetadata')) node.meta?.setP2pOnly?.(true)
  if (cfg('seedFullMetadata')) node.meta?.setSeedFull?.(true)
  for (const key of cfg('metaSources')) {
    await node.meta?.addSource?.(key).catch((err) => {
      void err
    })
  }

  const fetchBytes = (targetUrl, opts = {}) =>
    fetchArt(targetUrl, {
      method: opts.method || 'GET',
      body: opts.body ?? null,
      binary: true,
      timeoutMs: opts.timeoutMs || 12_000,
      maxBytes: opts.maxBytes || 4 * 1024 * 1024,
      headers: opts.headers || {},
      allowPrivate: allowPrivateUrls
    })

  state.discover = createDiscover({
    storage,
    fetchBytes,
    ubitInfo: (u, opts) => ubitInfo(u, { configDir: ubitConfigDir, ...opts }),
    getMirror: () => state.mirror,
    getEntries: () => state.node?.search(null) ?? [],
    allowPrivateUrls,
    isVaultConfigured: () => Boolean(node.vaultStatus?.().configured),
    isVaultLocked: () => Boolean(node.vaultStatus?.().locked),
    encryptAtRest: node.encryptAtRest,
    decryptAtRest: node.decryptAtRest,
    onchange: emitUpdate
  })

  state.external = createExternalStreaming({
    storage,
    configStorage: allowLegacyRecovery && externalStorage ? externalStorage : storage,
    legacyConfigStorageDirs: allowLegacyRecovery ? legacyExternalStorageDirs : [],
    getNode: () => state.node,
    getAcquirer: () => state.acquirer,
    getCinemetaUrl: () => cfg('cinemetaUrl') || CINEMETA_URL,
    isClearnetMetaBlocked: () => Boolean(state.node?.privateRouting || state.p2pOnlyMetadata?.()),
    embeddedTorrent: true,
    allowPrivateUrls,
    onchange: emitUpdate
  })
  const unsubAcqUnlock = node.onVaultUnlock?.(() => {
    state.discover?.reloadFromVault?.()
    acquirer.kick?.()
  })
  const unsubDiscoverLock = node.onVaultLock?.(() => {
    state.discover?.clearForVaultLock?.()
  })
  const unsubDiscoverSetup = node.onVaultSetup?.(() => {
    state.discover?.reloadFromVault?.()
  })
  const unsubPairChange = node.onPairChange?.(() => notify('pair'))
  const unsubPairEvent = node.onPairEvent?.(() => notify('pair'))
  node.onAccountChange?.(() => {
    state.external?.syncFromAccount().catch(() => {})
  })
  await state.external.applyNodeState().catch(() => {})
  state.external.syncFromAccount().catch(() => {})

  state.chromecast = createChromecastController({
    getNode: () => state.node,
    getLanHost: () => {
      try {
        return lanAddress(os.networkInterfaces()) || ''
      } catch (err) {
        void err
        return ''
      }
    },
    getApiPort: () => server?.address()?.port || 0,
    getDiscover: () => state.discover,
    ubitInfo: (u, opts) => ubitInfo(u, { configDir: ubitConfigDir, ...opts }),
    probeMedia: (u) => server?.probeMedia?.(u),
    onchange: () => notify('chromecast')
  })

  if (listen) {
    server = createApi(state)
  }

  const mirrorStarting = createMirrorHost({
    node,
    storage,
    acquirer,
    mirrorChannel: Boolean(cfg('publishChannel')),
    rechunk: Boolean(cfg('rechunk')),
    watchDir: null,
    ...mirrorConfig(),
    hiverelay: hiverelayOpt(),
    slskListenPort: Number(cfg('slskListenPort')) || 0,
    slskShare: Boolean(cfg('slskShare')),
    slskShareMaxFiles: Number(cfg('slskShareMaxFiles')) || 2000,
    soulseekOpts: { persistJobs: true },
    youtube: {
      info: (query, opts) => ubitInfo(query, { configDir: ubitConfigDir, ...opts }),
      download: (pageUrl, dir, opts) =>
        downloadPage(pageUrl, dir, { configDir: ubitConfigDir, ...opts })
    },
    rumble: {
      info: (query, opts) => ubitInfo(query, { configDir: ubitConfigDir, ...opts })
    },
    pluginsDir: null,
    pollIntervalMs: 0,
    onchange: emitUpdate,
    onstarting: (host) => {
      mirrorHost = host
    }
  }).then(
    (mirror) => {
      state.mirror = mirror
      return mirror
    },
    (err) => {
      console.error('peer-api mirror failed to start:', err?.message || String(err))
      return null
    }
  )

  if (listen) {
    url = await listenHost(server, preferredPort, '127.0.0.1')
    if (!url) {
      server.closeAllConnections()
      server = null
    }
  } else {
    url = VIRTUAL_IPC_API_URL
  }

  async function ensureHttpBridge({ bindAll = false, needBlobServer = false } = {}) {
    if (needBlobServer) {
      await node.ensureStreamServer?.()
    }
    if (server && (!bindAll || serverBoundAll)) {
      return { url, port: server.address()?.port || 0 }
    }
    if (bridgeInit) {
      await bridgeInit
      if (server && (!bindAll || serverBoundAll)) {
        return { url, port: server.address()?.port || 0 }
      }
    }
    bridgeInit = (async () => {
      const next = createApi(state)
      const bound = await listenHost(next, 0, bindAll ? '0.0.0.0' : '127.0.0.1')
      if (!bound) {
        next.closeAllConnections()
        throw new Error('Failed to bind local HTTP bridge')
      }
      const prev = server
      server = next
      serverBoundAll = Boolean(bindAll)
      url = bound
      if (prev) {
        await new Promise((resolve) => {
          prev.close(() => resolve())
          prev.closeAllConnections()
        })
      }
      return { url: bound, port: next.address()?.port || 0 }
    })().finally(() => {
      bridgeInit = null
    })
    return await bridgeInit
  }

  async function close() {
    const openServer = server
    server = null
    if (openServer) {
      await new Promise((resolve) => {
        openServer.close(() => resolve())
        openServer.closeAllConnections()
      })
    }
    try {
      await mirrorHost?.close()
    } catch (err) {
      console.error('peer-api mirror close failed:', err?.message || String(err))
    }
    await mirrorStarting
    state.mirror = null
    mirrorHost = null
    unsubAcqUnlock?.()
    unsubDiscoverLock?.()
    unsubDiscoverSetup?.()
    unsubPairChange?.()
    unsubPairEvent?.()
    acquirer.close()
    state.acquirer = null
    try {
      await state.chromecast?.close()
    } catch (err) {
      console.error('peer-api chromecast close failed:', err?.message || String(err))
    }
    state.chromecast = null
    try {
      await state.external?.close()
    } catch (err) {
      console.error('peer-api external close failed:', err?.message || String(err))
    }
    state.node = null
  }

  function suspend() {
    suspended = true
    server?.closeIdleConnections?.()
  }

  function resume() {
    suspended = false
  }

  return {
    get url() {
      return url
    },
    get server() {
      return server
    },
    get suspended() {
      return suspended
    },
    state,
    storage,
    allowLegacyRecovery,
    settings,
    acquirer,
    discover: state.discover,
    external: state.external,
    ready: mirrorStarting,
    ensureHttpBridge,
    notify,
    suspend,
    resume,
    close
  }
}
