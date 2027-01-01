// Transport-agnostic command, stream, and binary-art router shared between
// worklet HRPC (`worklet/hrpc-server.js`) and HTTP (`src/http.js`).
import b4a from 'b4a'
import { HEX64 } from './protocol.js'
import {
  cacheLocalMetaPayload,
  deleteMetaSource,
  getMetaCardSerialized,
  getMetaDetailSerialized,
  getMetaListSerialized,
  getMetaSegmentsSerialized,
  isClearnetMetaBlocked,
  listMetaSources,
  searchMetaSerialized,
  titleArt,
  updateMetaSources
} from './meta-http.js'
import { isStoryboardSheetToken } from './discover-storyboard.js'
import { withoutSubtitles } from './discover-video.js'

// Relay paths the app opens over the HTTP bridge: streams and caption tracks.
const BRIDGE_PATH = /^\/v1\/(?:external\/stream|discover\/stream|discover\/sub)\//

function requireFeature(obj, label) {
  if (!obj) throw new Error(`${label} unavailable on this peer`)
  return obj
}

const VIRTUAL_IPC_ORIGIN = 'http://peartube.ipc'

function hasProxyStreamPath(value) {
  if (typeof value === 'string') return BRIDGE_PATH.test(value)
  if (Array.isArray(value)) return value.some(hasProxyStreamPath)
  if (value && typeof value === 'object') {
    return Object.values(value).some(hasProxyStreamPath)
  }
  return false
}

function qualifyProxyStreamUrls(value, base) {
  const cleanBase = String(base || '').replace(/\/+$/, '')
  if (!cleanBase) return value
  if (typeof value === 'string') return BRIDGE_PATH.test(value) ? `${cleanBase}${value}` : value
  if (Array.isArray(value)) return value.map((item) => qualifyProxyStreamUrls(item, cleanBase))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = qualifyProxyStreamUrls(v, cleanBase)
    }
    return out
  }
  return value
}

function rewriteVirtualIpcUrls(value, base) {
  const cleanBase = String(base || '').replace(/\/+$/, '')
  if (!cleanBase) return value
  if (typeof value === 'string') {
    return value.startsWith(VIRTUAL_IPC_ORIGIN)
      ? `${cleanBase}${value.slice(VIRTUAL_IPC_ORIGIN.length)}`
      : value
  }
  if (Array.isArray(value)) return value.map((item) => rewriteVirtualIpcUrls(item, cleanBase))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = rewriteVirtualIpcUrls(v, cleanBase)
    }
    return out
  }
  return value
}

function buildHandlers(getState, { ensureHttpBridge = null, notify = null } = {}) {
  const S = () => {
    const st = getState()
    if (!st) throw new Error('Peer state not started')
    return st
  }
  const emitNotify = (st, ev = 'update') => {
    if (notify) notify(ev)
    else st.notify?.(ev)
  }

  return {
    // Settings
    'settings.get': async () => requireFeature(S().settings, 'Settings').view(),
    'settings.update': async (params = {}) => {
      const st = S()
      const settings = requireFeature(st.settings, 'Settings')
      // Same reply as PUT /v1/settings: changes apply before it, and a failed apply is a warning.
      const { changed } = settings.update(params)
      let warning
      if (changed.length) {
        try {
          await st.applySettings?.(changed)
        } catch (err) {
          warning = err.message
        }
      }
      return { changed, ...settings.view(), ...(warning ? { warning } : {}) }
    },

    // Identify & Acquire & Jobs
    identify: async ({ url } = {}) => {
      const st = S()
      return requireFeature(st.identify, 'Identify')(url)
    },
    acquire: async (params = {}) => {
      const st = S()
      const acq = requireFeature(st.acquirer, 'Acquirer')
      return acq.add(params)
    },
    'jobs.list': async () => {
      const st = S()
      const base = st.acquirer ? st.acquirer.list() : st.fallbackJobs?.() || []
      const extra = st.mirror?.listProviderJobs?.() || []
      return { jobs: extra.length ? [...base, ...extra] : base }
    },
    'jobs.get': async ({ id } = {}) => {
      const st = S()
      const job =
        (st.acquirer
          ? st.acquirer.get(id)
          : st.fallbackJobs?.().find((j) => j.jobId === id) || null) ||
        st.mirror?.getProviderJob?.(id) ||
        null
      if (!job) throw new Error('Job not found')
      return job
    },
    'jobs.delete': async ({ id } = {}) => {
      const st = S()
      const removed =
        (st.acquirer ? st.acquirer.cancel(id) : null) || st.mirror?.cancelProviderJob?.(id) || null
      if (!removed) throw new Error('Job not found')
      return removed
    },
    'jobs.retry': async ({ id } = {}) => {
      const st = S()
      return st.mirror?.retryProviderJob?.(id) || st.acquirer?.retry?.(id) || null
    },
    'jobs.resume': async () => {
      const st = S()
      st.acquirer?.kick?.()
      const resumed = st.mirror?.wakeProviderJobs?.() || 0
      return { resumed }
    },

    // Plugins, Mirror & Providers
    'plugins.list': async () => ({ plugins: S().mirror ? S().mirror.list() : [] }),
    'plugins.run': async ({ name, params = {} } = {}) =>
      requireFeature(S().mirror, 'Mirror host').run(name, params),
    'mirror.run': async (params = {}) => {
      const { plugin = 'http-acquire', ...payload } = params || {}
      return requireFeature(S().mirror, 'Mirror host').run(plugin, payload)
    },
    'providers.search': async ({ name, ...params } = {}) =>
      requireFeature(S().mirror, 'Mirror host').searchProvider(name, params),
    'providers.browse': async ({ name, ...params } = {}) =>
      requireFeature(S().mirror, 'Mirror host').browseProvider(name, params),
    'providers.mirror': async ({ name, ...params } = {}) =>
      requireFeature(S().mirror, 'Mirror host').mirrorProvider(name, params),

    // Discover v2
    'discover.creators.list': async () => requireFeature(S().discover, 'Discover').listCreators(),
    'discover.creators.search': async (params = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').searchCreatorsTypeahead(params, {
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.creators.add': async (params = {}) =>
      requireFeature(S().discover, 'Discover').followCreator(params),
    'discover.creators.delete': async ({ id } = {}) =>
      requireFeature(S().discover, 'Discover').unfollowCreator(id),
    'discover.feed': async (params = {}) => requireFeature(S().discover, 'Discover').feed(params),
    'discover.browse': async (params = {}) =>
      requireFeature(S().discover, 'Discover').browse(params),
    'discover.watch': async (params = {}) => {
      // Storyboards are optional clearnet egress: refuse them while a privacy mode is on.
      if (params?.storyboardOnly && isClearnetMetaBlocked(S())) return { storyboard: null }
      const watched = await requireFeature(S().discover, 'Discover').watch(params)
      const res = isClearnetMetaBlocked(S()) ? withoutSubtitles(watched) : watched
      if (ensureHttpBridge && hasProxyStreamPath(res)) {
        const bridge = await ensureHttpBridge({ bindAll: false, needBlobServer: false })
        if (bridge?.url) return qualifyProxyStreamUrls(res, bridge.url)
      }
      return res
    },
    'discover.channel': async (params = {}) =>
      requireFeature(S().discover, 'Discover').channel(params),
    'discover.albumArt': async (params = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').resolveAlbumArt(params, {
        meta: st.node?.meta || null,
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.music': async (params = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').discoverMusic(
        { ...params, query: params.query ?? params.q ?? '' },
        { meta: st.node?.meta || null, clearnetBlocked: isClearnetMetaBlocked(st) }
      )
    },
    'discover.music.artist': async (params = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').musicArtist(params, {
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.music.album': async (params = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').musicAlbum(params, {
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.music.radio': async (params = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').musicRadio(params, {
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.music.trackMeta': async (params = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').resolveTrackAlbumMeta(params, {
        meta: st.node?.meta || null,
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.spelling': async ({ q = '' } = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').fetchSpellingCorrection(q, {
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.actorHeadshot': async ({ name = '' } = {}) => {
      const st = S()
      return requireFeature(st.discover, 'Discover').fetchActorHeadshot(name, {
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
    },
    'discover.audio': async (params = {}) => {
      const st = S()
      const res = await requireFeature(st.discover, 'Discover').resolveAudio(params, {
        clearnetBlocked: isClearnetMetaBlocked(st)
      })
      if (ensureHttpBridge && hasProxyStreamPath(res)) {
        const bridge = await ensureHttpBridge({ bindAll: false, needBlobServer: false })
        if (bridge?.url) return qualifyProxyStreamUrls(res, bridge.url)
      }
      return res
    },

    // External Streaming & Catalog
    'external.config.get': async () =>
      requireFeature(S().external, 'External streaming').getConfig(),
    'external.config.put': async (params = {}) =>
      requireFeature(S().external, 'External streaming').updateConfig(params),
    'external.test': async (params = {}) =>
      requireFeature(S().external, 'External streaming').testTarget(params),
    'external.search': async (params = {}) =>
      requireFeature(S().external, 'External streaming').searchStreams(params),
    'external.resolve': async ({ candidateId, avoidProvider = '' } = {}) => {
      const res = await requireFeature(S().external, 'External streaming').resolveCandidate(
        candidateId,
        { avoidProvider }
      )
      if (ensureHttpBridge && hasProxyStreamPath(res)) {
        const bridge = await ensureHttpBridge({ bindAll: false, needBlobServer: false })
        if (bridge?.url) return qualifyProxyStreamUrls(res, bridge.url)
      }
      return res
    },
    'external.refresh': async ({ token } = {}) =>
      requireFeature(S().external, 'External streaming').refreshStream(token),
    'external.play': async (params = {}) => {
      const res = await requireFeature(S().external, 'External streaming').resolvePlay(params)
      if (ensureHttpBridge && hasProxyStreamPath(res)) {
        const bridge = await ensureHttpBridge({ bindAll: false, needBlobServer: false })
        if (bridge?.url) return qualifyProxyStreamUrls(res, bridge.url)
      }
      return res
    },
    'external.prewarm': async (params = {}) =>
      requireFeature(S().external, 'External streaming').prewarmPlay(params),
    'external.save': async (params = {}) =>
      requireFeature(S().external, 'External streaming').saveToPearTube(params),
    'catalog.browse': async (params = {}) =>
      requireFeature(S().external, 'Catalog').browseCatalog({
        type: params.type || 'movie',
        list: params.list || 'top',
        genre: params.genre || '',
        query: params.query ?? params.q ?? '',
        skip: Number(params.skip) || 0,
        seed: params.seed ?? '',
        scope: params.scope || ''
      }),
    'catalog.shelves': async (params = {}) =>
      requireFeature(S().external, 'Catalog').shelvesCatalog(params || {}),
    'catalog.title': async ({ id, type = '' } = {}) =>
      requireFeature(S().external, 'Catalog').titleDetail(id, { type }),
    'catalog.similar': async ({
      id,
      type = '',
      skip = 0,
      limit = 24,
      genres = [],
      title = '',
      year = null,
      seed = ''
    } = {}) =>
      requireFeature(S().external, 'Catalog').similarCatalog(id, {
        type,
        skip: Number(skip) || 0,
        limit: Number(limit) || 24,
        genres,
        title,
        year,
        seed
      }),

    // P2P Metadata
    'meta.sources.list': async () => {
      const st = S()
      requireFeature(st.node?.meta, 'Metadata')
      return listMetaSources(st)
    },
    'meta.sources.add': async (params = {}) => {
      const st = S()
      return updateMetaSources(st, params, {
        requireNode: (node) => requireFeature(node, 'Node'),
        notify: (ev) => emitNotify(st, ev)
      })
    },
    'meta.sources.delete': async ({ key } = {}) => {
      const st = S()
      return deleteMetaSource(st, key, {
        requireNode: (node) => requireFeature(node, 'Node'),
        notify: (ev) => emitNotify(st, ev)
      })
    },
    'meta.search': async ({ kind = '', type = '', q = '', limit = 20 } = {}) => {
      const meta = requireFeature(S().node?.meta, 'Metadata')
      return searchMetaSerialized(meta, { kind: kind || type, q, limit })
    },
    'meta.card': async ({ id } = {}) =>
      getMetaCardSerialized(requireFeature(S().node?.meta, 'Metadata'), id),
    'meta.detail': async ({ id } = {}) =>
      getMetaDetailSerialized(requireFeature(S().node?.meta, 'Metadata'), id),
    'meta.list': async ({ kind, slug } = {}) =>
      getMetaListSerialized(requireFeature(S().node?.meta, 'Metadata'), kind, slug),
    'meta.segments': async (params = {}) => getMetaSegmentsSerialized(S(), params),
    'meta.cache': async (params = {}) => {
      const st = S()
      return cacheLocalMetaPayload(st, params, {
        requireNode: (node) => requireFeature(node, 'Node')
      })
    },

    // Chromecast
    'chromecast.devices': async () => ({ devices: S().chromecast?.devices?.() || [] }),
    'chromecast.discover': async (params = {}) => ({
      devices: await requireFeature(S().chromecast, 'Chromecast').discover(params)
    }),
    'chromecast.status': async () => S().chromecast?.status?.() || { state: 'idle' },
    'chromecast.play': async (params = {}) => {
      let next = params
      if (ensureHttpBridge) {
        const needBlobServer = Boolean(
          params?.key || String(params?.url || '').includes('/v1/blob')
        )
        const bridge = await ensureHttpBridge({ bindAll: true, needBlobServer })
        if (bridge?.url) {
          next = rewriteVirtualIpcUrls(params, bridge.url)
          if (bridge.port && !next.apiPort) next = { ...next, apiPort: bridge.port }
        }
      }
      return requireFeature(S().chromecast, 'Chromecast').play(next)
    },
    'chromecast.control': async (params = {}) =>
      requireFeature(S().chromecast, 'Chromecast').control(params),
    'chromecast.stop': async () => requireFeature(S().chromecast, 'Chromecast').stop(),

    // Identity & Pairing
    'identity.get': async () => requireFeature(S().node, 'Node').identity(),
    'identity.ensureVault': async () => requireFeature(S().node, 'Node').ensureVault(),
    'pair.status': async () => requireFeature(S().node, 'Node').pairStatus(),
    'pair.start': async (params = {}) => requireFeature(S().node, 'Node').pairStart(params),
    'pair.cancel': async ({ reason = 'cancelled' } = {}) =>
      requireFeature(S().node, 'Node').pairCancel(reason),
    'pair.accept': async (params = {}) => requireFeature(S().node, 'Node').pairAccept(params),
    'pair.approve': async ({ requestId = '' } = {}) =>
      requireFeature(S().node, 'Node').pairApprove(requestId),
    'pair.deny': async ({ requestId = '', reason = 'denied' } = {}) =>
      requireFeature(S().node, 'Node').pairDeny(requestId, reason),
    'pair.join': async (params = {}) => requireFeature(S().node, 'Node').pairJoin(params)
  }
}

export function createPeerCommands(getState, opts = {}) {
  const handlers = buildHandlers(getState, opts)

  function has(method) {
    return Object.prototype.hasOwnProperty.call(handlers, method)
  }

  async function dispatchControl(method, params = {}) {
    const fn = handlers[method]
    if (!fn) throw new Error(`Unknown control method ${method}`)
    return await fn(params)
  }

  async function dispatchStream(method, params, onEvent, signal = null) {
    const st = getState()
    if (!st) throw new Error('Peer state not started')
    if (method === 'search.sources') {
      const mirror = requireFeature(st.mirror, 'Mirror host')
      const all = await mirror.searchSources(
        params || {},
        (part) => {
          if (signal?.aborted) return
          onEvent({ event: 'source', data: part })
        },
        signal
      )
      // The summary carries every row too: the apps' bridges (LoopbackApi.kt, LoopbackApi.swift, desktop api.rs)
      // build their answer from `done` alone.
      if (!signal?.aborted) {
        onEvent({
          event: 'done',
          data: {
            query: all.query,
            sources: all.sources,
            results: all.results,
            bySource: all.bySource,
            truncated: all.truncated,
            errors: all.errors
          }
        })
      }
      return
    }
    throw new Error(`Unknown streaming method ${method}`)
  }

  async function getArt({ kind = 'p2p', id = '', provider = '' } = {}) {
    const st = getState()
    const empty = { found: false, mime: '', etag: '', bytes: b4a.alloc(0) }
    if (!st || !id) return empty

    if (kind === 'p2p') {
      const hex = String(id).toLowerCase()
      if (!HEX64.test(hex) || !st.node?.meta?.getArt) return empty
      const art = await st.node.meta.getArt(hex)
      if (!art?.bytes) return empty
      return {
        found: true,
        mime: art.mime || 'image/webp',
        etag: `"${hex}"`,
        bytes: art.bytes
      }
    }

    // A title's art by IMDb id: `id` is `<tt>` or `<tt>:<hash>`, where the hash is art that the app already
    // knows. When clearnet art is allowed, only bytes that this device holds count, and a miss tells the app
    // to load the clearnet copy. Privacy modes wait on the peers instead.
    if (kind === 'poster' || kind === 'backdrop' || kind === 'logo') {
      const [tt, hash = ''] = String(id).split(':')
      const art = await titleArt(st.node?.meta, kind, tt, {
        local: !isClearnetMetaBlocked(st),
        hash
      })
      if (!art) return empty
      return {
        found: true,
        mime: art.mime || 'image/webp',
        etag: `"${art.hash}"`,
        bytes: art.bytes
      }
    }

    if (kind === 'discover-thumb') {
      if (!st.discover?.thumb) return empty
      // Checked per request, so a privacy mode turned on after the watch reply still holds.
      if (isStoryboardSheetToken(id) && isClearnetMetaBlocked(st)) return empty
      const thumb = await st.discover.thumb(id)
      if (!thumb?.bytes) return empty
      return {
        found: true,
        mime: thumb.type || thumb.mime || 'image/jpeg',
        etag: '',
        bytes: thumb.bytes
      }
    }

    if (kind === 'provider-thumb') {
      if (!st.mirror?.providerThumb || !provider) return empty
      const thumb = await st.mirror.providerThumb(provider, id)
      if (!thumb?.bytes) return empty
      return {
        found: true,
        mime: thumb.type || thumb.mime || 'image/jpeg',
        etag: '',
        bytes: thumb.bytes
      }
    }

    return empty
  }

  return {
    has,
    dispatchControl,
    dispatchStream,
    getArt
  }
}
