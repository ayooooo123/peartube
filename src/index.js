import b4a from 'b4a'
import { BLOB_BLOCK_SIZE, HEX64, cleanText, str } from './protocol.js'
import { formatAccessUri, generateRecoveryPhrase } from './mnemonic.js'
import { createStorage } from './node/storage.js'
import { createIdentity } from './node/identity.js'
import { createReplication } from './node/replication.js'
import { createChannel } from './node/channel.js'
import { createBlobs } from './node/blobs.js'
import { createNetwork } from './node/network.js'
import { createTelemetry } from './node/telemetry.js'
import { createSources } from './node/sources.js'
import { createMeta } from './node/meta.js'
import { createCatalog } from './node/catalog.js'
import { createAccountSync } from './node/account.js'
import { overlayDeviceNames, recordSelfDeviceLink, renameDevice, revokeDevice } from './node/devices.js'
import { createDevicePairing } from './node/pairing.js'
import { createMigrator } from './node/migrate.js'
import { createGlobalSearch } from './search.js'
import { createMagnetIndex } from './magnet-index.js'

// What status() reports before a node exists (an app can ask while a start is still queued). Same fields as status().
export function idleStatus () {
  const bucket = () => ({ peers: 0, rxBytes: 0, txBytes: 0, downBps: 0, upBps: 0 })
  return {
    tracker: '', channel: '', writer: '', writable: false, blobs: '', blobBytes: 0, cachedBytes: 0, cacheMaxBytes: 0,
    peers: 0, lanPeers: 0, downBps: 0, upBps: 0, rxBytes: 0, txBytes: 0,
    routes: { private: bucket(), public: bucket(), lan: bucket() },
    inflightBlocks: 0, rtt: 0, retransmits: 0, sources: [],
    reciprocity: { tier: 'leecher', seededBytes: 0, contributingPeers: 0, ratio: 0, inflightMax: 0 }
  }
}

// listSources() as a host saves it: the channels followed, not the node's own writable one, as {key, kind, alias}.
// A followed tracker the user named stays, so its name survives the next save.
export function followedSources (list) {
  return list.filter(s => !s.writable && (!s.primary || s.alias)).map(({ key, kind, alias }) => ({ key, kind, alias }))
}

// A node that fails partway through opening closes what it opened, so the same storage can be opened again.
export async function createNode (opts) {
  const undo = []
  try {
    return await openNode(opts, undo)
  } catch (err) {
    for (const fn of undo.reverse()) {
      try { await fn() } catch {}
    }
    throw err
  }
}

async function openNode ({
  storage,
  tracker: trackerOpt = null,
  mnemonic: mnemonicOpt = null,
  masterSeed: masterSeedOpt = null,
  vaultKey = null,
  bestEffortVaultKey = false,
  blindMirrorAccount = false,
  accountKey = null,
  accountAuthKey = null,
  join: joinOpt = false,
  sources: initialSources = [],
  allowedPeers = null,
  streamHost = '127.0.0.1', streamPort = 0, streamServer = true,
  bootstrap,
  privateHost = null,
  dhtPort,
  privateRouting = false,
  relayThrough = null,
  lan: createLan = null,
  maxActiveSources = null,
  // A relay's job (bin/relay.js): announce the complete copies this node caches, not only what it published.
  announceCache = false,
  // This node's peer key. Fresh on every start unless given: a TV receiver keeps one, so its pairings last.
  keyPair = null,
  // Set by the apps' worklet (worklet/worker.js): small request windows for phones' UDP buffers.
  worklet: isWorklet = false,
  metaSources = [],
  p2pOnlyMetadata = false,
  seedFullMetadata = false,
  artCacheMaxBytes = null,
  shareMagnetIndex = true,
  magnetIndexIdleMs = undefined,
  onchange = null
}, undo) {
  const life = { closing: false, suspended: false }
  const parsedOpts = {
    storage,
    tracker: trackerOpt,
    mnemonic: mnemonicOpt,
    masterSeed: masterSeedOpt,
    vaultKey,
    blindMirrorAccount,
    accountKey,
    accountAuthKey,
    join: joinOpt,
    sources: initialSources,
    allowedPeers, streamHost, streamPort, streamServer, bootstrap,
    privateHost,
    dhtPort,
    privateRouting,
    relayThrough,
    lan: createLan,
    maxActiveSources,
    announceCache,
    keyPair,
    worklet: isWorklet,
    metaSources,
    p2pOnlyMetadata,
    seedFullMetadata,
    artCacheMaxBytes,
    onchange
  }

  const ctx = {
    opts: parsedOpts,
    undo,
    life,
    update: () => {
      ctx.channel?.bumpView()
      if (onchange) queueMicrotask(onchange)
    },
    storage: null,
    identity: null,
    replication: null,
    channel: null,
    blobs: null,
    net: null,
    sources: null,
    meta: null,
    catalog: null,
    status: null
  }

  ctx.storage = await createStorage(ctx)
  ctx.identity = createIdentity({ storage, mnemonic: mnemonicOpt, masterSeed: masterSeedOpt, vaultKey, bestEffortVaultKey, onUpdate: () => ctx.update() })
  ctx.replication = createReplication(ctx)
  ctx.channel = await createChannel(ctx)
  ctx.blobs = await createBlobs(ctx)
  ctx.net = await createNetwork(ctx)
  ctx.telemetry = createTelemetry(ctx)
  ctx.account = await createAccountSync(ctx)
  undo.push(() => ctx.account.close())
  ctx.sources = await createSources(ctx)
  ctx.meta = await createMeta(ctx)

  async function finalizeClaim (nextVault, alias) {
    if (nextVault.channelKey !== ctx.channel.primaryKey) {
      return { claimed: false, reopenNeeded: true, channel: nextVault.channelKey }
    }
    const writerHex = b4a.toString(ctx.channel.channel.local.key, 'hex')
    if (!ctx.channel.channel.writable) {
      await ctx.channel.append({ type: 'claim', sig: nextVault.signClaim(ctx.channel.primaryKey, writerHex), alias: cleanText(alias) })
    }
    await ctx.account.claimDevice(alias).catch(() => {})
    await recordSelfDeviceLink(ctx, alias)
    ctx.update()
    return { claimed: true, reopenNeeded: false, channel: ctx.channel.primaryKey, writer: writerHex }
  }

  async function claimWithSeed (seedHex, { alias = '' } = {}) {
    return finalizeClaim(ctx.identity.switchMasterSeed(seedHex), alias)
  }

  async function claimWithMnemonic (phrase, { alias = '' } = {}) {
    return finalizeClaim(ctx.identity.switchMnemonic(phrase), alias)
  }

  async function rotateEpoch () {
    if (ctx.identity.isVaultLocked()) throw new Error('Vault is locked')
    if (!ctx.identity.idVault) throw new Error('Account vault required to rotate subscriber epochs')
    const nextEpoch = (await ctx.channel.currentChannelEpoch()) + 1
    await ctx.channel.append({ type: 'epoch', epoch: nextEpoch })
    const epochKeyHex = b4a.toString(ctx.identity.idVault.epochKey(ctx.channel.primaryKey, nextEpoch), 'hex')
    ctx.update()
    return { epoch: nextEpoch, epochKey: epochKeyHex, accessUri: formatAccessUri(ctx.channel.primaryKey, nextEpoch, epochKeyHex) }
  }

  async function identity () {
    const [ep, role, rawWriters] = await Promise.all([ctx.channel.currentChannelEpoch(), ctx.channel.localRole(), ctx.channel.listWriters()])
    const [access, writers] = [ctx.identity.epochAccess(ep, ctx.channel.primaryKey), await overlayDeviceNames(ctx, rawWriters)]
    return {
      channel: ctx.channel.primaryKey, writer: b4a.toString(ctx.channel.channel.local.key, 'hex'),
      role, writable: Boolean(ctx.channel.channel.writable || role === 'owner'),
      ...ctx.identity.vaultIdentityFields(), writers, epoch: ep,
      ...(access ? { epochKey: access.epochKey, accessUri: access.accessUri } : {})
    }
  }

  ctx.pairing = createDevicePairing(ctx, { claimWithSeed, claimWithMnemonic })
  undo.push(() => ctx.pairing.close())
  ctx.migrator = createMigrator(ctx)
  await ctx.net.initLan(createLan)
  await ctx.blobs.startServer()
  ctx.catalog = createCatalog(ctx)
  const searchHost = {
    swarm: ctx.net.swarm,
    peerConnections: () => ctx.net.peerConns,
    connListeners: ctx.net.connListeners,
    isPrivate: () => ctx.net.isPrivate(),
    isLan: conn => ctx.net.lanPeers.has(conn),
    isSourcePeer: hex => ctx.blobs.sourcePeers.has(hex),
    joinLanTopic: ctx.net.joinLanTopic,
    leaveLanTopic: ctx.net.leaveLanTopic,
    onUpdate: ctx.update
  }
  ctx.search = createGlobalSearch({ ...searchHost, publicEntries: ctx.catalog.publicEntries, onSearchConn: conn => ctx.replication.markStrictIfUnscoped(conn, 'search'), allowCoreOnConn: (conn, blobsHex) => ctx.replication.allowCoreOnConn(conn, blobsHex) })
  ctx.magnetIndex = createMagnetIndex({ ...searchHost, storage, onIndexConn: conn => ctx.replication.markStrictIfUnscoped(conn, 'magnet-index'), initialServe: shareMagnetIndex, ...(magnetIndexIdleMs !== undefined ? { idleMs: magnetIndexIdleMs } : {}) })
  undo.push(() => { ctx.search.close(); ctx.magnetIndex.close() })

  // Tit-for-tat reciprocity: seeders holding cached/published blocks earn wider inflight windows than empty leechers.
  function applyReciprocity (seededBytes, txBytes, rxBytes, contributingPeers) {
    const tier = seededBytes > 0 && (txBytes > 0 || ctx.blobs.ownedBlobs.size > 0 || ctx.blobs.blobSlots.some(s => s.core.byteLength > 0) || seededBytes >= BLOB_BLOCK_SIZE)
      ? 'seeder'
      : (seededBytes > 0 || contributingPeers > 0 ? 'peer' : 'leecher')
    // Mobile/TV BareKit worklets share Android's 256 KiB rmem_max UDP socket; never let background cores blast [16,48] retransmits over Wi-Fi.
    // Measured 2026-10-29: widening this to [24,64] made a 5 GHz phone worse (erratic 0.9–15.9 MB/s,
    // decoded fps 15.7 → 11.5). Keep the small window until the socket buffers are tuned with evidence.
    const next = ctx.net.recommendedInflightRange(tier)
    const cur = ctx.net.inflightRange()
    if (cur[0] !== next[0] || cur[1] !== next[1]) ctx.net.setInflightRange(next)
    const ratio = rxBytes > 0 ? Math.round((txBytes / rxBytes) * 100) / 100 : (txBytes > 0 ? 1 : 0)
    return { tier, seededBytes, contributingPeers, ratio, inflightMax: next[1] }
  }

  function status () {
    const { routes, rxBytes, txBytes, downBps, upBps, contributingPeers, rtt, retransmits } = ctx.net.sample()
    let inflightBlocks = 0
    for (const c of ctx.blobs.blobCores.values()) {
      // Display only: Hypercore has no public in-flight count, so read it off the documented `core.peers`.
      for (const p of c.peers) inflightBlocks += p.inflight || 0
    }
    const cachedBytes = ctx.blobs.cachedTotalBytes()
    let ownedVideoBytes = 0
    for (const v of ctx.blobs.ownedBlobs.values()) ownedVideoBytes += v.byteLength
    const blobBytes = ownedVideoBytes + ctx.blobs.blobSlots.reduce((sum, s) => {
      if (s.core.length === 0 || s.core.byteLength === 0) return sum
      ctx.blobs.ensureBlockCounter(s.core)
      const blocks = ctx.blobs.localBlocks(s.core)
      if (blocks <= 0) return sum
      return sum + (blocks >= s.core.length ? s.core.byteLength : Math.round((blocks / s.core.length) * s.core.byteLength))
    }, 0)
    const reciprocity = applyReciprocity(blobBytes + cachedBytes, txBytes, rxBytes, contributingPeers)
    const writerHex = b4a.toString(ctx.channel.channel.local.key, 'hex')
    return {
      tracker: ctx.channel.usePrimary() || ctx.channel.hasEntries() ? ctx.channel.primaryKey : '',
      channel: ctx.channel.primaryKey,
      writer: writerHex,
      writable: Boolean(ctx.channel.channel.writable || writerHex === ctx.channel.primaryKey || (ctx.identity.idVault && ctx.identity.idVault.channelKey === ctx.channel.primaryKey)),
      blobs: ctx.blobs.blobsKey,
      blobBytes,
      cachedBytes,
      cacheMaxBytes: ctx.blobs.cacheMaxBytes,
      peers: ctx.net.swarm.connections.size,
      lanPeers: ctx.net.lanPeers.size,
      downBps,
      upBps,
      rxBytes,
      txBytes,
      routes,
      inflightBlocks,
      rtt,
      retransmits,
      sources: ctx.sources.listSources(),
      reciprocity
    }
  }
  ctx.status = status

  // Lays bare every non-empty unified Channel core, linked-device writer core, and 512 KiB video core for supplemental HiveRelays.
  function seedableCores ({ includeCached = false } = {}) {
    const out = []
    const seen = new Set()
    const pushCore = (key, kind, length, byteLength) => {
      if (!key || length <= 0 || seen.has(key)) return
      seen.add(key)
      out.push({ key, kind, length, byteLength })
    }
    const ch = ctx.channel.channel
    if (ch.bootstrap.length > 0 && (ctx.channel.hasEntries() || ctx.blobs.ownedBlobs.size > 0)) {
      pushCore(ctx.channel.primaryKey, 'channel', ch.bootstrap.length, ch.bootstrap.byteLength)
      // Once past Autobee's 16-flush fast-forward threshold, pin stamped system + view cores so cold followers land offline.
      if (ch.flushes >= 16) {
        const localHex = b4a.toString(ch.local.key, 'hex')
        if (localHex === ctx.channel.primaryKey || ctx.identity.idVault?.channelKey === ctx.channel.primaryKey) {
          for (const v of ch.views().slice(0, 2)) {
            if (!v?.key || v.length <= 0) continue
            // Only the length is known without opening the core; Hypercore's default block size estimates the bytes.
            pushCore(b4a.toString(v.key, 'hex'), 'channel', v.length, v.length * 4096)
          }
        }
        for (const [hex, lc] of ctx.channel.landedCores) {
          if (lc.opened && lc.length > 0) pushCore(hex, 'channel', lc.length, lc.byteLength)
        }
      }
    }
    for (const [wHex, wc] of ctx.channel.writerCores) {
      if (wc.opened && wc.length > 0) pushCore(wHex, 'channel', wc.length, wc.byteLength)
    }
    for (const [key, v] of ctx.blobs.ownedBlobs) {
      if (v.length > 0) pushCore(key, 'blobs', v.length, v.byteLength)
    }
    for (const s of ctx.blobs.blobSlots) {
      if (s.core.length > 0 && ctx.blobs.localBlocks(s.core) > 0) {
        pushCore(s.key, 'blobs', s.core.length, s.core.byteLength)
      }
    }
    if (includeCached) {
      for (const [k, c] of ctx.blobs.blobCores) {
        if (ctx.blobs.isOwnedBlob(k) || !c.opened || c.length === 0 || c.byteLength === 0) continue
        ctx.blobs.ensureBlockCounter(c, k)
        if (ctx.blobs.localBlocks(c) >= c.length) pushCore(k, 'blobs', c.length, c.byteLength)
      }
      for (const [k, meta] of ctx.blobs.cachedBlobs) {
        if (ctx.blobs.blobCores.has(k) || ctx.blobs.isOwnedBlob(k) || meta.length === 0 || meta.byteLength === 0) continue
        if (meta.blocks >= meta.length) pushCore(k, 'blobs', meta.length, meta.byteLength)
      }
    }
    return out
  }

  // One at a time, in the order of the calls: a resume that overtook a suspend in progress left the DHT suspended
  // under a node that reported itself resumed (Hyperswarm sets `suspended` at once but suspends its DHT later).
  let turn = Promise.resolve()
  const inOrder = work => { const done = turn.then(work); turn = done.catch(() => {}); return done }

  // Suspends swarm sockets before parking RocksDB + CORESTORE flock so iOS never slaughters backgrounded worklets.
  // Unlocked vault keys stay in RAM across brief suspend/resume cycles; close() and explicit lockVault() zeroize them.
  const suspend = () => inOrder(async () => {
    if (ctx.life.closing || ctx.life.suspended) return
    ctx.life.suspended = true
    ctx.search.suspend()
    ctx.magnetIndex.suspend()
    await ctx.account.suspend()
    await ctx.net.swarm.suspend()
    await ctx.storage.store.suspend()
  })

  const resume = () => inOrder(async () => {
    if (ctx.life.closing || !ctx.life.suspended) return
    await ctx.storage.store.resume()
    await ctx.net.swarm.resume()
    ctx.life.suspended = false
    await ctx.account.resume()
  })

  let closingPromise = null
  function close () {
    if (closingPromise) return closingPromise
    ctx.life.closing = true
    ctx.identity.lockVault()
    ctx.search.close()
    ctx.magnetIndex.close()
    closingPromise = (async () => {
      if (ctx.life.suspended) {
        await ctx.storage.store.resume().catch(() => {})
        ctx.life.suspended = false
      }
      await ctx.blobs.close()
      await ctx.meta.close()
      ctx.replication.destroy()
      ctx.pairing.close()
      await ctx.net.close()
      await ctx.account.close()
      await ctx.sources.close()
      await ctx.channel.close()
      await ctx.storage.store.close()
    })()
    return closingPromise
  }

  // Connects to a peer by key. `lanFirst`: a LAN dial was just started, so give it 1.5 s before also joining through
  // the DHT, which would otherwise open a second connection to the same peer.
  function joinPeer (keyHex, { lanFirst = false } = {}) {
    if (!str(keyHex, HEX64)) return
    const key = b4a.from(keyHex, 'hex')
    if (b4a.equals(key, ctx.net.swarm.keyPair.publicKey)) return
    const join = () => { try { ctx.net.swarm.joinPeer(key) } catch {} }
    if (!lanFirst || !ctx.net.prefersLanWait()) { join(); return () => {} }
    const t = setTimeout(() => { if (!ctx.life.closing && !ctx.net.hasLanPeer(key)) join() }, 1500)
    t.unref?.()
    return () => clearTimeout(t)
  }
  function leavePeer (keyHex) {
    if (!str(keyHex, HEX64)) return
    try { ctx.net.swarm.leavePeer?.(b4a.from(keyHex, 'hex')) } catch {}
  }
  // The connection to a peer: the open one, else a new one. `lan` is the peer's LAN endpoint when mDNS showed it
  // ({host, port}); that address is dialed first.
  function connectPeer (keyHex, { lan = null, timeoutMs = 30_000 } = {}) {
    if (!str(keyHex, HEX64)) return Promise.reject(new Error('A peer key is 64 hex characters'))
    const key = b4a.from(keyHex, 'hex')
    for (const conn of ctx.net.peerConns) {
      if (!conn.destroyed && conn.remotePublicKey && b4a.equals(conn.remotePublicKey, key)) return Promise.resolve(conn)
    }
    return new Promise((resolve, reject) => {
      let cancelLanFirst = null
      const settle = (err, conn) => {
        clearTimeout(timer)
        cancelLanFirst?.()
        ctx.net.connListeners.delete(onconn)
        if (err) {
          leavePeer(keyHex)
          reject(err)
        } else {
          resolve(conn)
        }
      }
      const onconn = conn => { if (conn.remotePublicKey && b4a.equals(conn.remotePublicKey, key)) settle(null, conn) }
      const timer = setTimeout(() => settle(new Error('The peer did not connect')), timeoutMs)
      timer.unref?.()
      ctx.net.connListeners.add(onconn)
      const dialed = Boolean(lan?.host && lan?.port && ctx.net.lan?.dialDirect)
      if (dialed) ctx.net.lan.dialDirect(keyHex, lan.host, lan.port)
      cancelLanFirst = joinPeer(keyHex, { lanFirst: dialed })
    })
  }
  ctx.net.start()
  return {
    store: ctx.storage.store,
    findEntry: ctx.catalog.findEntry,
    blobCore: ctx.blobs.blobCore,
    seedableCores,
    privateRouting: ctx.net.isPrivate(),
    hasLan: () => Boolean(ctx.net.lan),
    lanEndpoint: () => ctx.net.lan?.port && ctx.net.lan?.host ? { host: ctx.net.lan.host, port: ctx.net.lan.port, publicKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex') } : null,
    // This node's peer key, hex, as other peers and TV receivers name it.
    peerKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex'),
    joinPeer,
    leavePeer,
    connectPeer,
    isLanConnection: conn => ctx.net.lanPeers.has(conn),
    joinLanTopic: ctx.net.joinLanTopic,
    evictBehind: ctx.blobs.evictBehind,
    refreshBlockCount: core => ctx.blobs.syncBlockCounter(core),
    channel: ctx.channel.channel,
    swarm: ctx.net.swarm,
    peerConnections: () => ctx.net.peerConns,
    onConnection: fn => { ctx.net.connListeners.add(fn); return () => ctx.net.connListeners.delete(fn) },
    search: ctx.catalog.search,
    // Global search (src/search.js): ask relays this node does not follow, and, on a relay, answer them.
    searchGlobal: ctx.search.searchGlobal,
    serveSearch: ctx.search.serve,
    publishMagnets: ctx.magnetIndex.publishMagnets,
    searchMagnets: ctx.magnetIndex.searchMagnets,
    serveMagnetIndex: ctx.magnetIndex.serve,
    publicEntries: ctx.catalog.publicEntries,
    put: ctx.blobs.put,
    dropStore: ctx.blobs.dropStore,
    append: ctx.channel.append,
    publish: ctx.blobs.publish,
    publishChannel: ctx.blobs.publishChannel,
    remove: ctx.channel.remove,
    publishSource: ctx.channel.publishSource,
    syncLocalChannel: ctx.blobs.syncLocalChannel,
    rechunkLegacyBlobs: ctx.blobs.rechunkLegacyBlobs,
    migrateLocalLibrary: ctx.migrator.migrateLocalLibrary,
    unpublishSource: ctx.channel.unpublishSource,
    publishedSources: ctx.channel.publishedSources,
    addSource: ctx.sources.addSource,
    removeSource: ctx.sources.removeSource,
    listSources: ctx.sources.listSources,
    meta: ctx.meta,
    focusSource: key => {
      const k = String(key || '').trim().toLowerCase()
      if (k && k === ctx.channel.primaryKey && ctx.channel.usePrimary()) { ctx.net.refreshOverlayTopic(`channel:${k}`); return Promise.resolve(true) }
      return ctx.sources.wakeSource(key, { touch: true }).then(b => Boolean(b))
    },
    setPlayerActive: active => { ctx.blobs.setPlayerActive(active); return { ok: true } },
    activeSourceCount: () => ctx.sources.activeSources.size,
    overlayTopicCount: () => ctx.net.discoveries.size,
    discoveredSources: ctx.catalog.discoveredSources,
    openUri: ctx.catalog.openUri,
    warm: ctx.blobs.warm,
    // For a copy job that reads a core through `blobCore`: find the core's holders for the time of the read. Neither call announces a title or ends an announce.
    lookupContent: ctx.net.lookupContent,
    releaseContent: ctx.net.releaseContent,
    entryHealth: ctx.blobs.entryHealth,
    // Bytes of a file this node holds now, without asking any peer.
    heldBytes: async entry => ctx.blobs.isOwnedBlob(entry.blobs) ? entry.size : ctx.blobs.entryCachedBytes(ctx.blobs.blobCores.get(entry.blobs), entry),
    adoptOwned: ctx.blobs.adoptOwned,
    keepCopy: ctx.blobs.keepCopy,
    identity,
    reopenVaultKey: ctx.identity.reopenVaultKey,
    vaultStatus: ctx.identity.vaultStatus,
    setupVault: ctx.identity.setupVault,
    unlockVault: ctx.identity.unlockVault,
    lockVault: ctx.identity.lockVault,
    addVaultSlot: ctx.identity.addVaultSlot,
    removeVaultSlot: ctx.identity.removeVaultSlot,
    sealPending: ctx.identity.sealPending,
    onVaultLock: ctx.identity.onVaultLock,
    onVaultUnlock: ctx.identity.onVaultUnlock,
    accountState: ctx.account.state,
    accountGet: ctx.account.get,
    accountMergePlan: ctx.account.mergePlan,
    accountPut: ctx.account.put,
    accountDelete: ctx.account.del,
    accountClaimDevice: ctx.account.claimDevice,
    accountSyncStatus: ctx.account.status,
    onAccountChange: ctx.account.onChange,
    pairStart: ctx.pairing.start,
    pairCancel: ctx.pairing.cancel,
    pairStatus: ctx.pairing.status,
    pairApprove: ctx.pairing.approve,
    pairDeny: ctx.pairing.deny,
    pairJoin: ctx.pairing.join,
    onPairChange: ctx.pairing.onChange,
    grantWriter: ctx.channel.grantWriter,
    renameWriter: (writerKey, name) => renameDevice(ctx, writerKey, name),
    revokeWriter: (writerKey, opts) => revokeDevice(ctx, writerKey, opts),
    claimWithSeed,
    claimWithMnemonic,
    generateRecoveryPhrase,
    rotateEpoch,
    setAllowedPeers: ctx.net.setAllowedPeers,
    clearCache: ctx.blobs.clearCache,
    setCacheMaxBytes: ctx.blobs.setCacheMaxBytes,
    enforceCacheCeiling: ctx.blobs.enforceCacheCeiling,
    gcStorage: ctx.blobs.gcStorage,
    storageUsage: ctx.storage.usage,
    telemetry: ctx.telemetry.snapshot,
    status,
    streamUrl: ctx.blobs.streamUrl,
    httpViewing: () => Date.now() - ctx.blobs.lastHttpViewAt() < 3000,
    markBulkPeer: (hex, on) => { if (hex) on ? ctx.blobs.bulkPeers.add(hex) : ctx.blobs.bulkPeers.delete(hex) },
    isSourcePeer: hex => ctx.blobs.sourcePeers.has(hex),
    get blobServer () { return ctx.blobs.server },
    ensureStreamServer: () => ctx.blobs.ensureStreamServer(),
    blobWindowBytes: ctx.blobs.blobWindowBytes,
    resolveBlob: ctx.blobs.resolveBlob,
    registerMediaSessions: ctx.blobs.registerMediaSessions,
    openStoreSession: ctx.blobs.openStoreSession,
    setLan: ctx.net.setLan,
    lanStats: () => (ctx.net.lan ? ctx.net.lan.stats() : null),
    suspend,
    resume,
    close,
    get closing () { return ctx.life.closing }
  }
}
