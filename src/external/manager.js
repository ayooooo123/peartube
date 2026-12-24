// Unified External Streaming & MediaStorm Orchestrator for PearTube relays and apps.
// Coordinates:
//   - PearTube-first Play Cascade (local/followed -> P2P global -> external indexers + providers)
//   - Ephemeral Range-capable HTTP stream proxy (`/v1/external/stream/:token`)
//   - Directed PearTube ingestion (`saveToPearTube`: local acquirer or paired home-relay handoff)
//   - Encrypted Account Sync push/pull (`external:config`)
import { createHash } from 'node:crypto'
import { ID, str } from '../protocol.js'
import { privateUrlsAllowed } from '../ssrf.js'
import { createCatalogService } from './catalog.js'
import {
  createEmbeddedTorrentResolver,
  extractInternalStreamToken,
  openTorrentAcquireStream,
  refreshHttpTokenEntry,
  resolveDebridWithTorrentFallback,
  runExternalConnectionTest
} from './embedded-torrent.js'
import { httpJson } from './http-client.js'
import { formatAcquireTitle, parseCanonicalId, pickPlayableLibraryEntry } from './ids.js'
import {
  directPlayUrlFor,
  releaseProxiedStreamSession,
  resolveDirectCandidate,
  resolveSaveUpstreamUrl,
  serveProxiedStream
} from './proxy.js'
import { createHomeRelayLink, homeRelayAuth } from './home-relay.js'
import { createStreamSessions } from './sessions.js'
import { createExternalStore } from './store.js'
import { createTorrentAdapter } from './torrent.js'
import { executeUnifiedSearch, formatPlayResponse, normalizeSearchRequest } from './unified.js'
import { resolveUsenetCandidate } from './usenet.js'

export function createExternalStreaming({
  storage,
  configStorage = storage,
  legacyConfigStorageDirs = [],
  getNode,
  getAcquirer,
  getCinemetaUrl,
  isClearnetMetaBlocked = () => false,
  nativeTorrentResolver = null,
  embeddedTorrent = false,
  allowPrivateUrls = privateUrlsAllowed(),
  onchange = null
}) {
  const store = createExternalStore(configStorage || storage, {
    legacyStorageDirs: legacyConfigStorageDirs
  })
  const resolver =
    nativeTorrentResolver ||
    (embeddedTorrent
      ? createEmbeddedTorrentResolver({ storage, getConfig: () => store.get().torrent, getNode })
      : null)
  const torrent = createTorrentAdapter({
    getConfig: () => store.get().torrent,
    nativeResolver: resolver,
    allowPrivate: allowPrivateUrls
  })
  const catalog = createCatalogService({
    getNode,
    getCinemetaUrl,
    getTmdbApiKey: () => store.get().tmdbApiKey || '',
    isClearnetBlocked: isClearnetMetaBlocked,
    allowPrivate: allowPrivateUrls
  })

  const homeRelay = createHomeRelayLink({ getNode, store, allowPrivate: allowPrivateUrls })

  const prewarmInFlight = new Map()
  const sessions = createStreamSessions({
    onRelease(entry) {
      if (entry?.resolved?.kind === 'torrent' && entry.resolved.sessionId) {
        Promise.resolve(torrent.releaseSession?.(entry.resolved.sessionId)).catch(() => {})
      }
      releaseProxiedStreamSession(entry?.resolved)
    }
  })

  function assertExternalAllowed() {
    const node = getNode?.()
    if (node?.privateRouting && !store.get().allowExternalOverClearnet) {
      throw Object.assign(
        new Error(
          'External providers are blocked while Private Routing is on (enable allowExternalOverClearnet in External Providers settings to override)'
        ),
        { status: 403 }
      )
    }
  }

  const isPrivateRouting = () => Boolean(getNode?.()?.privateRouting)

  function maskView(view) {
    if (!isPrivateRouting()) return view
    return { ...view, shareMagnetIndex: false, torrent: { ...view.torrent, dhtEnabled: false } }
  }

  async function applyNodeState() {
    homeRelay.update()
    const cfg = store.get()
    const priv = isPrivateRouting()
    const node = getNode?.()
    node?.serveMagnetIndex?.(Boolean(cfg.shareMagnetIndex !== false && !priv))
    const maxBytes = Number(node?.status?.()?.cacheMaxBytes) || 0
    await torrent.updateConfig?.(cfg.torrent, {
      privateRouting: priv,
      cacheMaxGb: maxBytes > 0 ? maxBytes / 1e9 : 0
    })
  }

  async function pushConfigToAccountSync() {
    const node = getNode?.()
    if (!node?.accountPut || node.vaultStatus?.()?.locked) return
    await node.accountPut('external:config', store.exportForSync()).catch((err) => {
      void err
    })
  }

  async function syncFromAccount() {
    const node = getNode?.()
    if (!node?.accountState) return false
    if (node.vaultStatus?.()?.locked) return false
    const acc = await node.accountState().catch(() => null)
    const remote = acc?.externalConfig || acc?.raw?.['external:config']?.value
    if (!remote) return false
    const changed = store.importFromSync(remote)
    if (changed) {
      sessions.clearPrewarm()
      await applyNodeState()
      onchange?.()
    }
    return changed
  }

  function capabilities() {
    const cfg = store.get()
    const activeDebrid = cfg.debrid.filter((d) => d.enabled && d.apiKey)
    const activeIndexers = cfg.indexers.filter((i) => i.enabled)
    const activeUsenet =
      cfg.usenet.servers.filter((s) => s.enabled && s.host).length > 0 ||
      (cfg.usenet.bridge.enabled && Boolean(cfg.usenet.bridge.url))
    const tStatus = torrent.status()
    return {
      debridCount: activeDebrid.length,
      indexerCount: activeIndexers.length,
      usenetReady: activeUsenet,
      torrent: tStatus,
      torrentAvailable: Boolean(tStatus.available),
      torrentMode: tStatus.mode,
      p2pMagnetIndex: Boolean(cfg.shareMagnetIndex !== false && !isPrivateRouting()),
      homeRelayConfigured: Boolean(cfg.homeRelay.enabled && cfg.homeRelay.url),
      ready: Boolean(
        tStatus.available || activeDebrid.length > 0 || activeUsenet || activeIndexers.length > 0
      )
    }
  }

  function getConfig() {
    return { ...maskView(store.view()), capabilities: capabilities() }
  }

  async function updateConfig(patch) {
    const view = store.update(patch)
    sessions.clearPrewarm()
    await applyNodeState()
    await pushConfigToAccountSync()
    onchange?.()
    return { ...maskView(view), capabilities: capabilities() }
  }

  async function testTarget(opts = {}) {
    assertExternalAllowed()
    return runExternalConnectionTest({ saved: store.get(), torrent, allowPrivateUrls, ...opts })
  }

  async function runUnifiedSearch(rawReq = {}, includePearTube = true) {
    const { ranked, meta, response } = await executeUnifiedSearch({
      rawReq,
      includePearTube,
      node: getNode?.(),
      cfg: store.get(),
      allowPrivateUrls,
      getCachedCandidatesForId: sessions.getCachedCandidatesForId
    })
    for (const c of ranked) sessions.rememberCandidate(c, meta)
    return response
  }

  function searchStreams(req = {}) {
    return runUnifiedSearch(req, true)
  }

  async function resolveCandidateObject(candidate, meta, { avoidProvider = '' } = {}) {
    assertExternalAllowed()
    const cfg = store.get()
    let resolved = null
    if (candidate.kind === 'direct' && candidate.directUrl) {
      resolved = resolveDirectCandidate(candidate)
    } else if (candidate.kind === 'nzb') {
      resolved = await resolveUsenetCandidate(cfg.usenet, candidate, {
        allowPrivate: allowPrivateUrls
      })
    } else if (cfg.debrid.some((d) => d.enabled && d.apiKey)) {
      resolved = await resolveDebridWithTorrentFallback({
        cfg,
        candidate,
        meta,
        torrent,
        allowPrivateUrls,
        avoidProvider
      })
    } else if (cfg.torrent.enabled) {
      resolved = await torrent.resolveMagnet(candidate, meta)
    } else {
      throw Object.assign(
        new Error(
          'Configure a debrid provider, Usenet server, or direct BitTorrent engine to stream this release'
        ),
        { status: 400 }
      )
    }

    const token = sessions.registerToken(resolved, { ...meta, candidate })
    const canSave =
      (resolved.kind === 'http' && Boolean(resolved.url)) ||
      (resolved.kind === 'torrent' && Boolean(resolved.sessionId))
    return formatPlayResponse({
      mode: 'external',
      token,
      streamUrl: `/v1/external/stream/${token}`,
      directUrl: directPlayUrlFor(resolved),
      filename: resolved.filename,
      sizeBytes: resolved.sizeBytes,
      provider: resolved.provider,
      cached: Boolean(candidate.cached),
      candidate: {
        id: candidate.id,
        title: candidate.title,
        kind: candidate.kind,
        badges: candidate.badges || [],
        cached: Boolean(candidate.cached),
        sizeBytes: candidate.sizeBytes || resolved.sizeBytes || 0,
        indexers: candidate.indexers || []
      },
      canSaveToPearTube: canSave,
      homeRelayConfigured: Boolean(cfg.homeRelay.enabled && cfg.homeRelay.url)
    })
  }

  async function resolveCandidate(candidateId, { avoidProvider = '' } = {}) {
    const cached = sessions.getCandidate(candidateId)
    if (!cached) throw Object.assign(new Error('Release expired; search again'), { status: 404 })
    return resolveCandidateObject(cached.candidate, cached.meta, { avoidProvider })
  }

  async function resolvePlay(rawReq = {}) {
    const { req, queryText } = normalizeSearchRequest(rawReq)
    const parsed = parseCanonicalId(req)
    const node = getNode?.()
    const avoidProvider = String(req.avoidProvider || '').trim()
    if (req.candidateId) {
      return resolveCandidate(req.candidateId, { avoidProvider })
    }

    const canFallbackExternal =
      capabilities().ready && !(node?.privateRouting && !store.get().allowExternalOverClearnet)
    if (!req.preferExternal && node && parsed.id) {
      const localHits = await node.search(parsed.id).catch(() => [])
      const preferred = await pickPlayableLibraryEntry(node, localHits, canFallbackExternal)
      if (preferred) {
        return formatPlayResponse({
          mode: 'peartube',
          source: 'library',
          entry: preferred,
          streamUrl: preferred.streamUrl,
          canSaveToPearTube: false,
          candidates: []
        })
      }
    }

    const cacheKey = parsed.id ? `${req.preferExternal ? 'ext:' : ''}${parsed.id}` : ''
    if (!req.skipCache && cacheKey) {
      const warmed = sessions.getPrewarmed(cacheKey)
      if (
        warmed &&
        (!avoidProvider ||
          String(warmed.provider || '').toLowerCase() !== avoidProvider.toLowerCase())
      ) {
        return { ...warmed, prewarmed: true }
      }
    }

    if (!req.preferExternal && node && parsed.id && !node.privateRouting) {
      const gRes = await node
        .searchGlobal({ id: parsed.id, query: req.title || '', background: req._prewarm === true })
        .catch(() => null)
      let hits = []
      if (Array.isArray(gRes?.hits)) hits = gRes.hits
      else if (Array.isArray(gRes)) hits = gRes
      const exact = hits.find((h) => h.id === parsed.id && h.magnetUrl)
      if (exact) {
        const opened = await node.openUri(exact.magnetUrl).catch(() => null)
        if (opened?.entry) {
          return formatPlayResponse({
            mode: 'peartube',
            source: 'global',
            entry: opened.entry,
            streamUrl: opened.entry.streamUrl,
            canSaveToPearTube: false,
            candidates: []
          })
        }
      }
    }

    assertExternalAllowed()
    if (!parsed.id && !queryText) {
      throw Object.assign(new Error('Missing media id or query'), { status: 400 })
    }
    const searchRes = await runUnifiedSearch(
      { ...req, _skipP2pMagnets: Boolean(req.preferExternal) },
      false
    )
    const playable = searchRes.candidates
      .filter((c) => !c.rejected)
      .map((c) => sessions.getCandidate(c.id))
      .filter(Boolean)

    if (!playable.length) {
      throw Object.assign(
        new Error('No streams found on PearTube or configured external indexers'),
        { status: 404 }
      )
    }

    const attempts = []
    for (const item of playable.slice(0, 8)) {
      try {
        const result = await resolveCandidateObject(item.candidate, item.meta, { avoidProvider })
        const full = { ...result, candidates: searchRes.candidates, errors: searchRes.errors }
        const hasDebrid = store.get().debrid.some((d) => d.enabled && d.apiKey)
        if (cacheKey && !avoidProvider && !(hasDebrid && result.provider === 'bittorrent')) {
          sessions.rememberPrewarmed(cacheKey, full)
        }
        return full
      } catch (err) {
        attempts.push(`${item.candidate.title.slice(0, 48)}: ${err.message}`)
      }
    }
    throw Object.assign(new Error(`Could not resolve a playable stream: ${attempts.join(' | ')}`), {
      status: 502
    })
  }

  async function prewarmPlay(req = {}) {
    const parsed = parseCanonicalId(req)
    const cacheKey = parsed.id ? `${req.preferExternal ? 'ext:' : ''}${parsed.id}` : ''
    if (!cacheKey) return { ok: false, id: '', reason: 'Missing canonical media id' }
    const existing = sessions.getPrewarmed(cacheKey)
    if (existing) return { ok: true, id: parsed.id, mode: existing.mode, cached: true }
    if (prewarmInFlight.has(cacheKey)) {
      const res = await prewarmInFlight.get(cacheKey).catch(() => null)
      return res
        ? { ok: true, id: parsed.id, mode: res.mode, cached: true }
        : { ok: false, id: parsed.id }
    }
    const task = resolvePlay({ ...req, _prewarm: true }).then((res) => {
      sessions.rememberPrewarmed(cacheKey, res)
      return res
    })
    prewarmInFlight.set(cacheKey, task)
    try {
      const res = await task
      return { ok: true, id: parsed.id, mode: res.mode, cached: false }
    } catch (err) {
      return { ok: false, id: parsed.id, reason: err?.message || String(err) }
    } finally {
      prewarmInFlight.delete(cacheKey)
    }
  }

  async function saveToPearTube(req = {}, { requestOrigin = '' } = {}) {
    const cfg = store.get()
    let active = null
    let tok = req.token || req.streamToken || ''
    let meta = parseCanonicalId(req)
    let fallbackTitle = req.title || ''

    if (tok) {
      active = sessions.getActiveToken(tok)
      if (!active) throw Object.assign(new Error('Stream session expired'), { status: 404 })
    } else if (req.candidateId) {
      const res = await resolveCandidate(req.candidateId)
      tok = res.token
      active = sessions.getActiveToken(tok)
    }

    // A Discover video has no stream token: the home relay saves its page URL itself.
    const pageUrl = !tok && !req.candidateId && req.target === 'relay' && typeof req.url === 'string'
      ? req.url.trim()
      : ''
    if (pageUrl) {
      if (!/^https?:\/\//i.test(pageUrl)) throw Object.assign(new Error('Invalid page url'), { status: 400 })
      if (!cfg.homeRelay.enabled || !cfg.homeRelay.url) {
        throw Object.assign(new Error('Home relay is not enabled or configured'), { status: 400 })
      }
      const mediaId = str(req.id, ID) ? req.id : ''
      const title = fallbackTitle || pageUrl
      const base = cfg.homeRelay.url.replace(/\/+$/, '')
      const body = { title, source: { url: pageUrl, page: true, audio: false }, private: Boolean(req.private) }
      if (mediaId) body.id = mediaId
      const res = await httpJson(`${base}/v1/acquire`, {
        method: 'POST',
        headers: homeRelayAuth(cfg.homeRelay.apiToken),
        body,
        timeoutMs: 15_000,
        allowPrivate: allowPrivateUrls,
        allowLan: true
      })
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(
          new Error(res.data?.error || `Home relay refused acquire (HTTP ${res.status})`),
          { status: 502 }
        )
      }
      return { target: 'relay', job: res.data, id: res.data?.id || mediaId, title }
    }
    if (!active)
      throw Object.assign(new Error('No stream token or candidateId provided'), { status: 400 })
    if (!meta.id && str(active.meta?.id, ID)) meta = active.meta
    if (!fallbackTitle) fallbackTitle = active.meta?.title || active.resolved.filename || ''

    const target = req.target || (cfg.homeRelay.enabled && cfg.homeRelay.url ? 'relay' : 'local')
    if (target !== 'local' && target !== 'relay') {
      throw Object.assign(new Error(`Unsupported save target: ${target}`), { status: 400 })
    }
    if (target === 'relay' && (!cfg.homeRelay.enabled || !cfg.homeRelay.url)) {
      throw Object.assign(new Error('Home relay is not enabled or configured'), { status: 400 })
    }

    const upstreamUrl = resolveSaveUpstreamUrl({
      resolved: active.resolved,
      target,
      requestOrigin,
      token: tok
    })

    const mediaId = str(meta.id, ID)
      ? meta.id
      : `clip:${createHash('sha256').update(`${fallbackTitle}:${Date.now()}`).digest('hex').slice(0, 16)}`
    sessions.deletePrewarm(mediaId)
    sessions.deletePrewarm(`ext:${mediaId}`)
    const title = formatAcquireTitle({ title: fallbackTitle, year: req.year || meta.year }, meta)

    if (target === 'relay') {
      const base = cfg.homeRelay.url.replace(/\/+$/, '')
      const res = await httpJson(`${base}/v1/acquire`, {
        method: 'POST',
        headers: homeRelayAuth(cfg.homeRelay.apiToken),
        body: { id: mediaId, title, source: { url: upstreamUrl }, private: Boolean(req.private) },
        timeoutMs: 15_000,
        allowPrivate: allowPrivateUrls,
        allowLan: true
      })
      if (res.status < 200 || res.status >= 300) {
        throw Object.assign(
          new Error(res.data?.error || `Home relay refused acquire (HTTP ${res.status})`),
          { status: 502 }
        )
      }
      return { target: 'relay', job: res.data, id: mediaId, title }
    }

    const acquirer = getAcquirer?.()
    if (!acquirer) throw Object.assign(new Error('Local acquirer is unavailable'), { status: 404 })
    const job = acquirer.add({
      id: mediaId,
      title,
      source: { url: upstreamUrl },
      channel: req.channel,
      private: Boolean(req.private)
    })
    onchange?.()
    return { target: 'local', job, id: mediaId, title }
  }

  function openAcquireStream(url, headers, controller) {
    const tok = extractInternalStreamToken(url)
    const active = tok ? sessions.getActiveToken(tok) : null
    if (!active || active.resolved.kind !== 'torrent') {
      return Promise.reject(Object.assign(new Error('Stream session expired'), { status: 404 }))
    }
    return openTorrentAcquireStream({ resolved: active.resolved, torrent, headers, controller })
  }

  async function refreshStream(token, opts = {}) {
    assertExternalAllowed()
    const active = sessions.getActiveToken(token)
    if (!active) throw Object.assign(new Error('Stream session expired'), { status: 404 })
    sessions.invalidatePrewarmForToken(token)
    const refreshed = await refreshHttpTokenEntry({
      entry: active,
      cfg: store.get(),
      allowPrivateUrls,
      force: opts.force !== false
    })
    return {
      ok: true,
      refreshed,
      token,
      streamUrl: `/v1/external/stream/${token}`,
      directUrl: directPlayUrlFor(active.resolved),
      provider: active.resolved.provider || ''
    }
  }

  async function proxyStream(token, req, res, cors = {}) {
    const active = sessions.getActiveToken(token)
    if (!active) {
      res.writeHead(404, { ...cors, 'content-type': 'application/json' })
      return res.end(JSON.stringify({ error: 'Stream session expired' }))
    }
    return serveProxiedStream({
      resolved: active.resolved,
      torrent,
      req,
      res,
      cors,
      allowPrivateUrls
    })
  }

  async function recoverFromLegacyStorage(dirs = []) {
    if (!store.recoverLegacyStorage(dirs)) return false
    sessions.clearPrewarm()
    await applyNodeState()
    await pushConfigToAccountSync()
    onchange?.()
    return true
  }

  async function close() {
    homeRelay.close()
    sessions.clearAll()
    await torrent.close?.()
  }

  return {
    getConfig,
    updateConfig,
    applyNodeState,
    syncFromAccount,
    recoverFromLegacyStorage,
    capabilities,
    testTarget,
    searchStreams,
    resolveCandidate,
    refreshStream,
    resolvePlay,
    prewarmPlay,
    saveToPearTube,
    openAcquireStream,
    proxyStream,
    close,
    clearCache: async () => {
      sessions.clearPrewarm()
      return (await torrent.clearCache?.()) || { reclaimedBytes: 0 }
    },
    browseCatalog: catalog.browse,
    titleDetail: catalog.titleDetail,
    similarCatalog: catalog.similar
  }
}
