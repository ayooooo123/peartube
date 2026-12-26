import Autobee from 'autobee'
import Hyperblobs from 'hyperblobs'
import Hypercore from 'hypercore'
import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { HEX64, ROLES, cleanText, formatMetaUri, str } from '../protocol.js'
import {
  ART_BLOB_BLOCK_SIZE,
  ART_MIMES,
  artHashHex,
  canonicalMetaId,
  decodeArtPtr,
  decodeCard,
  decodeDetail,
  decodeShardEntry,
  encodeCard,
  encodeDetail,
  encodeMetaOp,
  metaDiscoveryTopic
} from '../meta-wire.js'
import { makeIsTrusted } from '../apply.js'
import { applied } from './channel.js'
import { createKeyOrder } from './key-order.js'
import {
  buildAndPublishSnapshot,
  isRemovableKey,
  makeMetaApply,
  mirrorMetaLanding,
  pad5,
  parseMetaSpec,
  querySnapshotList,
  querySnapshotSearch,
  registerKnownMetaCores,
  seedMetaSource
} from './meta-helpers.js'
import { cacheLocalMeta } from './meta-cache.js'
import { createMetaCaches } from './meta-tombstones.js'
import { createShardManager } from './meta-shards.js'
import { createMetaPeerMesh } from '../meta-peer.js'
import { createMetaSegmentsStore } from '../meta-segments-store.js'

export { makeMetaApply } from './meta-helpers.js'

const READ_TIMEOUT_MS = 10_000
const swallow = (err) => {
  void err
}

export async function createMeta(ctx) {
  const isWorklet = Boolean(ctx.opts.worklet)
  const maxOpenShards = isWorklet ? 4 : 16
  let p2pOnly = Boolean(ctx.opts.p2pOnlyMetadata)
  let globalSeedFull = Boolean(ctx.opts.seedFullMetadata)
  const caches = createMetaCaches(ctx, () => globalSeedFull)
  const { artCache, cardCache, detailCache, segmentsCache, removedMeta } = caches
  const sources = new Map() // metaKeyHex -> SourceState
  const inKeyOrder = createKeyOrder() // adds and removals of each channel, in request order
  let peerMesh = null
  const metaApplyHooks = caches.createApplyHooks(() => peerMesh)

  function sourceView(src) {
    return {
      key: src.key,
      uri: formatMetaUri(src.key, src.alias),
      alias: src.alias,
      writable: Boolean(src.bee.writable),
      writerKey: b4a.toString(src.bee.local.key, 'hex'),
      seedFull: Boolean(src.seedFull || globalSeedFull),
      active: true
    }
  }

  function requireSource(metaKey) {
    const k = String(metaKey || '')
      .trim()
      .toLowerCase()
    const src = sources.get(k)
    if (!src) throw new Error(`Unknown metadata channel: ${metaKey}`)
    return src
  }

  async function openMetaSource({ key, keyPair = null, alias = '', seedFull = false }) {
    const initScope = `meta:${key}`
    const ns = ctx.storage.store.namespace(initScope)
    const scopedNs = ctx.replication.scopeStore(ns, initScope)
    const wakeup = ctx.replication.wakeupFor(initScope)
    const src = {
      key,
      alias: cleanText(alias),
      seedFull: Boolean(seedFull),
      closed: false,
      ns,
      scopedNs,
      bee: null,
      ownShards: new Map(),
      shardGate: Promise.resolve(),
      landedCores: new Map(),
      seedCores: new Map(),
      snapCache: null,
      snapOpening: null
    }
    const bee = new Autobee(scopedNs, keyPair ? null : b4a.from(key, 'hex'), {
      ...(keyPair ? { keyPair } : {}),
      apply: makeMetaApply(() => b4a.toString(bee.key, 'hex'), metaApplyHooks),
      update: (_view, changes) => {
        mirrorMetaLanding(ctx, src, changes, globalSeedFull)
        if (src.seedFull || globalSeedFull)
          seedMetaSource(ctx, src, globalSeedFull).catch((err) => {
            void err
          })
        ctx.update()
      },
      optimistic: false,
      fastForward: true,
      isTrusted: makeIsTrusted(() => b4a.toString(bee.key, 'hex')),
      wakeup
    })
    src.bee = bee
    await bee.ready()
    const actualKey = b4a.toString(bee.key, 'hex')
    src.key = actualKey
    const scopeId = `meta:${actualKey}`
    if (scopeId !== initScope) ctx.replication.renameScope(initScope, scopeId)
    const topic = metaDiscoveryTopic(bee.key)
    ctx.replication.registerTopic(bee.discoveryKey, scopeId)
    ctx.replication.registerTopic(topic, scopeId)
    await registerKnownMetaCores(ctx, src)
    ctx.net.joinOverlayTopic(scopeId, bee.key, topic)
    ctx.net.syncDiscovery(() => ns.findingPeers())
    sources.set(actualKey, src)
    if (src.seedFull || globalSeedFull)
      seedMetaSource(ctx, src, globalSeedFull).catch((err) => {
        void err
      })
    return src
  }

  const onConn = (conn) => {
    if (ctx.life.closing || ctx.replication.isSearchOnlyConn?.(conn)) return
    for (const src of sources.values())
      src.bee.update().catch((err) => {
        void err
      })
  }
  ctx.net.connListeners.add(onConn)

  async function appendMeta(src, op) {
    await src.bee.update()
    if (!src.bee.writable) throw new Error('Metadata channel is not writable by this node')
    await src.bee.append(encodeMetaOp(op))
    await src.bee.updated()
    ctx.update()
  }

  async function createChannel({ alias = '', seedFull = false } = {}) {
    // Its record names the account as the owner.
    ctx.identity.markAccountUsed()
    const keyPair = hypercoreCrypto.keyPair()
    const manifest = {
      version: ctx.storage.store.manifestVersion,
      signers: [{ publicKey: keyPair.publicKey }]
    }
    const key = b4a.toString(Hypercore.key(manifest), 'hex')
    const cleanAlias = cleanText(alias)
    const src = await openMetaSource({
      key,
      keyPair,
      alias: cleanAlias,
      seedFull: Boolean(seedFull)
    })
    await appendMeta(src, {
      type: 'init',
      owner: ctx.identity.idVault?.ownerPublicKey || '',
      alias: cleanAlias
    })
    return sourceView(src)
  }

  async function addSource(spec, opts = {}) {
    const parsed = parseMetaSpec(spec, opts)
    // After the removals of this channel sent before it (their close destroys the wakeup at its
    // end, which a source opened earlier would lose), and before those sent after it.
    return inKeyOrder(parsed.key, async () => {
      const existing = sources.get(parsed.key)
      if (existing) {
        if (parsed.alias) existing.alias = parsed.alias
        if (parsed.seedFull !== undefined) {
          existing.seedFull = Boolean(parsed.seedFull)
          if (existing.seedFull || globalSeedFull)
            seedMetaSource(ctx, existing, globalSeedFull).catch((err) => {
              void err
            })
        }
        return sourceView(existing)
      }
      const src = await openMetaSource({
        key: parsed.key,
        alias: parsed.alias,
        seedFull: Boolean(parsed.seedFull)
      })
      return sourceView(src)
    })
  }

  async function closeSourceRecord(src) {
    src.closed = true
    const scopeId = `meta:${src.key}`
    const topic = metaDiscoveryTopic(src.bee.key)
    const tasks = [
      () => ctx.net.leaveOverlayTopic(scopeId),
      () => {
        ctx.replication.unregisterTopic(src.bee.discoveryKey, scopeId)
        ctx.replication.unregisterTopic(topic, scopeId)
      },
      () => src.snapCache?.bee?.close(),
      ...[...src.ownShards.values()].map((s) => () => s.core.close()),
      ...[...src.landedCores.values()].map((l) => () => l.core.close()),
      ...[...src.seedCores.values()].map((c) => () => c.close()),
      ...shards.drainForSource(src.key)
    ]
    src.snapCache = null
    src.ownShards.clear()
    src.landedCores.clear()
    src.seedCores.clear()
    await Promise.allSettled(tasks.map(async (fn) => fn()))
    await src.bee.close().catch((err) => {
      void err
    })
    ctx.replication.destroyWakeup(scopeId)
  }

  async function removeSource(key) {
    const k = String(key || '')
      .trim()
      .toLowerCase()
    // To the end of the close: an add of this channel sent meanwhile waits for it, and this waits
    // for an add sent before it.
    return inKeyOrder(k, async () => {
      const src = sources.get(k)
      if (!src) return { removed: false }
      sources.delete(k)
      removedMeta.clearSource(k)
      await closeSourceRecord(src)
      ctx.update()
      return { removed: true }
    })
  }

  function listSources() {
    return [...sources.values()].map(sourceView)
  }

  async function grantWriter(
    metaKey,
    writerHex,
    { role = 'writer', alias = '', indexer = false } = {}
  ) {
    const src = requireSource(metaKey)
    const wHex = String(writerHex || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    if (!ROLES.has(role)) throw new Error('Role must be owner, mod, or writer')
    const promoteIndexer = role === 'owner' && Boolean(indexer)
    const cleanAlias = cleanText(alias)
    await appendMeta(src, {
      type: 'grant',
      writer: wHex,
      role,
      alias: cleanAlias,
      indexer: promoteIndexer
    })
    return { granted: true, writer: wHex, role, alias: cleanAlias, indexer: promoteIndexer }
  }

  async function revokeWriter(metaKey, writerHex) {
    const src = requireSource(metaKey)
    const wHex = String(writerHex || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    if (wHex === src.key) throw new Error('Cannot revoke the metadata channel founder')
    await appendMeta(src, { type: 'revoke', writer: wHex })
    return { revoked: true, writer: wHex }
  }

  const shards = createShardManager(ctx, { maxOpenShards, appendMeta, requireSource })
  const { putArt, withShardCore } = shards

  const orderedSources = () =>
    [...sources.values()].sort(
      (a, b) => Number(Boolean(b.bee.writable)) - Number(Boolean(a.bee.writable))
    )

  // `localOnly` reads return only what this device already holds and never wait on peers for missing blocks.
  const readOpts = (localOnly) => (localOnly ? { wait: false } : { timeout: READ_TIMEOUT_MS })

  async function localGetArt(hashHex, { localOnly = false } = {}) {
    const hash = String(hashHex || '')
      .trim()
      .toLowerCase()
    if (!str(hash, HEX64)) throw new Error('Artwork hash must be 64 hex characters')
    const diskHit = artCache.get(hash)
    if (diskHit) return diskHit
    let mismatchErr = null
    for (const src of orderedSources()) {
      if (!localOnly) await applied(src.bee)
      const artNode = await src.bee.view
        .get(b4a.from(`art/${hash}`), readOpts(localOnly))
        .catch(() => null)
      if (!artNode) continue
      const ptr = decodeArtPtr(artNode.value)
      const shardNode = await src.bee.view
        .get(b4a.from(`shard/${pad5(ptr.shardId)}`), readOpts(localOnly))
        .catch(() => null)
      if (!shardNode) continue
      const shardEntry = decodeShardEntry(shardNode.value)
      const bytes = await withShardCore(src, shardEntry.coreKey, (core) => {
        const blobs = new Hyperblobs(core, { blockSize: ART_BLOB_BLOCK_SIZE })
        return blobs.get(ptr, readOpts(localOnly))
      }).catch(() => null)
      if (!bytes || bytes.byteLength === 0) continue
      if (artHashHex(bytes) !== hash) {
        mismatchErr = new Error(`Artwork hash verification failed for ${hash}`)
        continue
      }
      artCache.put(hash, bytes, { mimeCode: ptr.mime, width: ptr.width, height: ptr.height })
      return {
        bytes,
        mime: ART_MIMES[ptr.mime],
        width: ptr.width,
        height: ptr.height,
        hash,
        cached: false,
        source: src.key
      }
    }
    if (mismatchErr) throw mismatchErr
    return null
  }

  async function putCard(metaKey, card) {
    const src = requireSource(metaKey)
    const next = { ...card, updatedAt: card?.updatedAt ?? Date.now() }
    const encoded = encodeCard(next)
    await appendMeta(src, { type: 'putCard', card: next })
    return decodeCard(encoded)
  }

  async function putDetail(metaKey, detail) {
    const src = requireSource(metaKey)
    const next = { ...detail, updatedAt: detail?.updatedAt ?? Date.now() }
    const encoded = encodeDetail(next)
    await appendMeta(src, { type: 'putDetail', detail: next })
    return decodeDetail(encoded)
  }

  async function removeKey(metaKey, viewKey) {
    const src = requireSource(metaKey)
    const key = String(viewKey || '').trim()
    if (!isRemovableKey(key)) throw new Error('Key must start with card/, detail/, art/, or shard/')
    await appendMeta(src, { type: 'remove', key })
    return { removed: true, key }
  }

  async function sourceGetRecord(prefix, cid, decode, { localOnly = false } = {}) {
    for (const src of orderedSources()) {
      if (!localOnly) await applied(src.bee)
      const n = await src.bee.view
        .get(b4a.from(`${prefix}/${cid}`), readOpts(localOnly))
        .catch(() => null)
      if (n) return { ...decode(n.value), source: src.key }
    }
    return null
  }

  async function localGetRecord(prefix, id, decode, diskCache, opts = {}) {
    const cid = canonicalMetaId(id)
    if (!cid) return null
    const fromSource = await sourceGetRecord(prefix, cid, decode, opts)
    if (fromSource) return fromSource
    const cached = diskCache.get(cid)
    return cached ? { ...cached, source: 'local-cache' } : null
  }

  const localGetCard = (id, opts) => localGetRecord('card', id, decodeCard, cardCache, opts)
  const localGetDetail = (id, opts) => localGetRecord('detail', id, decodeDetail, detailCache, opts)
  const segStore = createMetaSegmentsStore(segmentsCache, () => peerMesh)

  peerMesh = createMetaPeerMesh({
    peerConnections: () => ctx.net.peerConns,
    connListeners: ctx.net.connListeners,
    allowConn: (conn) => !ctx.replication.isSearchOnlyConn?.(conn),
    localGetCard,
    localGetDetail,
    localGetArt,
    localGetSegments: segStore.getLocalSegments,
    artCache,
    segmentsCache
  })

  function cacheLocal(input) {
    const res = cacheLocalMeta(artCache, cardCache, detailCache, input)
    peerMesh.invalidateRecord(res.id)
    return res
  }

  function isBootstrappingSource() {
    const now = Date.now()
    for (const src of sources.values()) {
      if (src.bee.writable || (src.bee.view.head()?.length || 0) > 0) continue
      if (ctx.net.peerConns.size === 0) return true
      if (!src.syncStart) src.syncStart = now
      if (now - src.syncStart < 10_000) return true
    }
    return false
  }

  async function getRecord(id, { prefix, decode, diskCache, getMem, queryPeer }) {
    const cid = canonicalMetaId(id)
    if (!cid) return null
    const fromSource = await sourceGetRecord(prefix, cid, decode)
    if (fromSource) return fromSource
    const diskHit = diskCache.get(cid)
    if (diskHit) return { ...diskHit, source: 'local-cache' }
    if (removedMeta.has(`${prefix}/${cid}`, sources)) return null
    const memHit = getMem(cid)
    if (memHit) return memHit
    return isBootstrappingSource() ? null : queryPeer(cid)
  }

  const getCard = (id) =>
    getRecord(id, {
      prefix: 'card',
      decode: decodeCard,
      diskCache: cardCache,
      getMem: peerMesh.getCachedCard,
      queryPeer: peerMesh.queryCard
    })
  const getDetail = (id) =>
    getRecord(id, {
      prefix: 'detail',
      decode: decodeDetail,
      diskCache: detailCache,
      getMem: peerMesh.getCachedDetail,
      queryPeer: peerMesh.queryDetail
    })

  const getArt = async (hashHex) =>
    (await localGetArt(hashHex)) || (isBootstrappingSource() ? null : peerMesh.queryArt(hashHex))
  const LOCAL_ONLY = { localOnly: true }
  const getLocalCard = (id) => localGetCard(id, LOCAL_ONLY)
  const getLocalDetail = (id) => localGetDetail(id, LOCAL_ONLY)
  const getLocalArt = (hashHex) => localGetArt(hashHex, LOCAL_ONLY)

  async function listCards(metaKey) {
    const src = requireSource(metaKey)
    await applied(src.bee)
    const out = []
    for await (const n of src.bee.view.createReadStream({
      gte: b4a.from('card/'),
      lt: b4a.from('card/\xff')
    })) {
      try {
        out.push(decodeCard(n.value))
      } catch (err) {
        void err
      }
    }
    return out
  }

  const publishSearchSnapshot = (metaKey, opts = {}) =>
    buildAndPublishSnapshot(ctx, requireSource(metaKey), appendMeta, opts)
  const getList = (kind, slug) =>
    querySnapshotList(ctx, sources, { kind, slug, timeoutMs: READ_TIMEOUT_MS })
  const searchIndex = (kind, query, { limit = 20 } = {}) =>
    querySnapshotSearch(ctx, sources, { kind, query, limit, timeoutMs: READ_TIMEOUT_MS })

  for (const spec of Array.isArray(ctx.opts.metaSources) ? ctx.opts.metaSources : []) {
    await addSource(spec)
  }

  let closed = false
  async function close() {
    if (closed) return
    closed = true
    peerMesh.close()
    ctx.net.connListeners.delete(onConn)
    await shards.closeAll()
    const srcList = [...sources.values()]
    sources.clear()
    await Promise.allSettled(srcList.map(async (src) => closeSourceRecord(src)))
  }

  ctx.undo.push(() => close())

  return {
    createChannel,
    addSource,
    removeSource,
    listSources,
    grantWriter,
    revokeWriter,
    putArt,
    putCard,
    putDetail,
    removeKey,
    publishSearchSnapshot,
    cacheLocal,
    getCard,
    getDetail,
    getArt,
    ...segStore,
    getLocalCard,
    getLocalDetail,
    getLocalArt,
    getList,
    listCards,
    searchIndex,
    peerStats: () => peerMesh.stats(),
    cacheLimits: caches.limits,
    clearCaches: caches.clearCaches,
    isP2pOnly: () => p2pOnly,
    setP2pOnly: (on) => (p2pOnly = Boolean(on)),
    isSeedFull: () => globalSeedFull,
    setSeedFull: (on) => {
      globalSeedFull = Boolean(on)
      caches.applyLimits()
      for (const src of sources.values()) {
        if (src.seedFull || globalSeedFull) {
          seedMetaSource(ctx, src, globalSeedFull).catch(swallow)
        } else {
          for (const c of src.seedCores.values()) c.close().catch(swallow)
          src.seedCores.clear()
        }
      }
      return globalSeedFull
    },
    close
  }
}
