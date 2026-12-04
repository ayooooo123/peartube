// Transport-agnostic command, stream, and binary-art router shared between
// worklet HRPC (`worklet/hrpc-server.js`) and HTTP (`src/http.js`).
import b4a from 'b4a'
import { HEX64 } from './protocol.js'

function requireFeature(obj, label) {
  if (!obj) throw new Error(`${label} unavailable on this peer`)
  return obj
}

function buildHandlers(getState) {
  const S = () => {
    const st = getState()
    if (!st) throw new Error('Peer state not started')
    return st
  }

  return {
    // Settings
    'settings.get': async () => requireFeature(S().settings, 'Settings').view(),
    'settings.update': async (params = {}) => {
      const st = S()
      const settings = requireFeature(st.settings, 'Settings')
      const res = settings.update(params)
      if (res.live.length && st.applySettings) await st.applySettings(res.live)
      return { ...settings.view(), ...res }
    },

    // Identify & Acquire & Jobs
    identify: async ({ url } = {}) => {
      const st = S()
      return requireFeature(st.identify, 'Identify')(url)
    },
    acquire: async (params = {}) => {
      const st = S()
      const acq = requireFeature(st.acquirer, 'Acquirer')
      return acq.enqueue(params)
    },
    'jobs.list': async () => {
      const st = S()
      const jobs = st.acquirer ? st.acquirer.list() : []
      const providerJobs = st.mirror?.listJobs ? st.mirror.listJobs() : []
      return { jobs, providerJobs }
    },
    'jobs.get': async ({ id } = {}) => {
      const st = S()
      const job = st.acquirer?.get?.(id) || st.mirror?.getJob?.(id) || null
      if (!job) throw new Error('Job not found')
      return job
    },
    'jobs.delete': async ({ id } = {}) => {
      const st = S()
      if (st.acquirer?.cancel?.(id)) return { removed: true, id }
      if (st.mirror?.cancelJob?.(id)) return { removed: true, id }
      throw new Error('Job not found')
    },
    'jobs.retry': async ({ id } = {}) => requireFeature(S().acquirer, 'Acquirer').retry(id),
    'jobs.resume': async () => {
      const acq = requireFeature(S().acquirer, 'Acquirer')
      acq.kick?.()
      return { ok: true }
    },

    // Plugins, Mirror & Providers
    'plugins.list': async () => ({ plugins: S().mirror?.status?.() || [] }),
    'plugins.run': async ({ name, params = {} } = {}) =>
      requireFeature(S().mirror, 'Mirror host').run(name, params),
    'mirror.run': async (params = {}) =>
      requireFeature(S().mirror, 'Mirror host').run('feed-mirror', params),
    'providers.search': async ({ name, ...params } = {}) =>
      requireFeature(S().mirror, 'Mirror host').providerSearch(name, params),
    'providers.browse': async ({ name, ...params } = {}) =>
      requireFeature(S().mirror, 'Mirror host').providerBrowse(name, params),
    'providers.mirror': async ({ name, ...params } = {}) =>
      requireFeature(S().mirror, 'Mirror host').providerMirror(name, params),

    // Discover v2
    'discover.creators.list': async () => requireFeature(S().discover, 'Discover').listCreators(),
    'discover.creators.add': async (params = {}) =>
      requireFeature(S().discover, 'Discover').addCreator(params),
    'discover.creators.delete': async ({ id } = {}) =>
      requireFeature(S().discover, 'Discover').removeCreator(id),
    'discover.feed': async (params = {}) => requireFeature(S().discover, 'Discover').feed(params),
    'discover.browse': async (params = {}) =>
      requireFeature(S().discover, 'Discover').browse(params),
    'discover.watch': async (params = {}) => requireFeature(S().discover, 'Discover').watch(params),
    'discover.channel': async (params = {}) =>
      requireFeature(S().discover, 'Discover').channel(params),

    // External Streaming & Catalog
    'external.config.get': async () =>
      requireFeature(S().external, 'External streaming').getConfig(),
    'external.config.put': async (params = {}) =>
      requireFeature(S().external, 'External streaming').updateConfig(params),
    'external.test': async (params = {}) =>
      requireFeature(S().external, 'External streaming').testProvider(params),
    'external.search': async (params = {}) =>
      requireFeature(S().external, 'External streaming').search(params),
    'external.resolve': async (params = {}) =>
      requireFeature(S().external, 'External streaming').resolve(params),
    'external.refresh': async (params = {}) =>
      requireFeature(S().external, 'External streaming').refresh(params),
    'external.play': async (params = {}) =>
      requireFeature(S().external, 'External streaming').play(params),
    'external.prewarm': async (params = {}) =>
      requireFeature(S().external, 'External streaming').prewarm(params),
    'external.save': async (params = {}) =>
      requireFeature(S().external, 'External streaming').save(params),
    'catalog.browse': async (params = {}) =>
      requireFeature(S().external, 'Catalog').browseCatalog(params),
    'catalog.title': async ({ id, type = '' } = {}) =>
      requireFeature(S().external, 'Catalog').getTitle(id, type),

    // P2P Metadata
    'meta.sources.list': async () => {
      const meta = requireFeature(S().node?.meta, 'Metadata')
      return { sources: meta.listSources(), peerMesh: meta.peerMesh?.() || null }
    },
    'meta.sources.add': async ({ key } = {}) => {
      const st = S()
      const meta = requireFeature(st.node?.meta, 'Metadata')
      const source = await meta.addSource(key)
      st.onMetaSourcesChanged?.(meta.listSources())
      return { source, sources: meta.listSources() }
    },
    'meta.sources.delete': async ({ key } = {}) => {
      const st = S()
      const meta = requireFeature(st.node?.meta, 'Metadata')
      await meta.removeSource(key)
      st.onMetaSourcesChanged?.(meta.listSources())
      return { removed: true, sources: meta.listSources() }
    },
    'meta.search': async (params = {}) => requireFeature(S().node?.meta, 'Metadata').search(params),
    'meta.card': async ({ id } = {}) => requireFeature(S().node?.meta, 'Metadata').getCard(id),
    'meta.detail': async ({ id } = {}) => requireFeature(S().node?.meta, 'Metadata').getDetail(id),
    'meta.list': async ({ kind, slug } = {}) =>
      requireFeature(S().node?.meta, 'Metadata').getList(kind, slug),
    'meta.cache': async (params = {}) =>
      requireFeature(S().node?.meta, 'Metadata').cacheRecord(params),

    // Chromecast
    'chromecast.devices': async () => ({ devices: S().chromecast?.listDevices?.() || [] }),
    'chromecast.discover': async () => requireFeature(S().chromecast, 'Chromecast').discover(),
    'chromecast.status': async () => S().chromecast?.status?.() || { state: 'idle' },
    'chromecast.play': async (params = {}) =>
      requireFeature(S().chromecast, 'Chromecast').play(params),
    'chromecast.control': async (params = {}) =>
      requireFeature(S().chromecast, 'Chromecast').control(params),
    'chromecast.stop': async () => requireFeature(S().chromecast, 'Chromecast').stop()
  }
}

export function createPeerCommands(getState) {
  const handlers = buildHandlers(getState)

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
      if (!signal?.aborted) {
        onEvent({
          event: 'done',
          data: {
            query: all.query,
            sources: all.sources,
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

    if (kind === 'discover-thumb') {
      if (!st.discover?.fetchThumbnail) return empty
      const thumb = await st.discover.fetchThumbnail(id)
      if (!thumb?.bytes) return empty
      return {
        found: true,
        mime: thumb.mime || 'image/jpeg',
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
        mime: thumb.mime || 'image/jpeg',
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
