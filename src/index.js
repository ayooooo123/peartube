import b4a from 'b4a'
import { logger } from '#logger'
import { attachLogFile } from './diagnostics.js'
export { diagnosticsReport } from './diagnostics.js'
export { openStorageFolder } from './node/storage-format.js'
import { parseUri } from './protocol.js'
import { formatAccessUri, generateRecoveryPhrase } from './mnemonic.js'
import { createStorage } from './node/storage.js'
import { createLocalDb } from './node/local-db.js'
import { createRuntimeGuards } from './node/runtime-guards.js'
import { createIdentity } from './node/identity.js'
import { accountError, startReplacement } from './node/saved-account.js'
import { createReplication } from './node/replication.js'
import { createChannel } from './node/channel.js'
import { createBlobs } from './node/blobs.js'
import { createNetwork } from './node/network.js'
import { createTelemetry } from './node/telemetry.js'
import { createSources } from './node/sources.js'
import { createMeta } from './node/meta.js'
import { createCatalog } from './node/catalog.js'
import { createAccountSync } from './node/account.js'
import { createNodeRuntime } from './node/runtime.js'
import { claimChannel, createWriterChanges, overlayDeviceNames } from './node/devices.js'
import { createDevicePairing } from './node/pairing.js'
import { createMigrator } from './node/migrate.js'
import { attachCoreAnomalyWatch } from './node/core-watch.js'
import { createLifecycle } from './node/lifecycle.js'
import { createGlobalSearch } from './search.js'
import { createMagnetIndex } from './magnet-index.js'

// What status() reports before a node exists (an app can ask while a start is still queued). Same fields as status().
export function idleStatus() {
  const bucket = () => ({ peers: 0, rxBytes: 0, txBytes: 0, downBps: 0, upBps: 0 })
  return {
    guest: false,
    tracker: '',
    channel: '',
    writer: '',
    writable: false,
    channelProblem: '',
    blobs: '',
    blobBytes: 0,
    cachedBytes: 0,
    cacheMaxBytes: 0,
    peers: 0,
    lanPeers: 0,
    downBps: 0,
    upBps: 0,
    rxBytes: 0,
    txBytes: 0,
    routes: { private: bucket(), public: bucket(), lan: bucket() },
    inflightBlocks: 0,
    rtt: 0,
    retransmits: 0,
    sources: [],
    reciprocity: { tier: 'leecher', seededBytes: 0, contributingPeers: 0, ratio: 0, inflightMax: 0 }
  }
}

// listSources() as a host saves it: the channels followed, not the node's own writable one, as {key, kind, alias}.
// A followed tracker the user named stays, so its name survives the next save.
export function followedSources(list) {
  return list
    .filter((s) => !s.writable && (!s.primary || s.alias))
    .map(({ key, kind, alias }) => ({ key, kind, alias }))
}

// A node that fails partway through opening closes what it opened, so the same storage can be opened again.
export async function createNode(opts, finishStart = null) {
  const undo = []
  const replacement = opts.replaceAccount === true ? startReplacement() : null
  try {
    const node = await openNode(opts, undo, replacement)
    // Once open, the worklet owns close(). Its peer API and first report can still reject the start.
    undo.length = 0
    return finishStart ? await finishStart(node) : node
  } catch (err) {
    for (const fn of undo.reverse()) {
      try {
        await fn()
      } catch (err) {
        void err
      }
    }
    try {
      replacement?.rollback()
    } catch (failure) {
      const message = 'Could not restore the previous account'
      throw Object.assign(accountError('ACCOUNT_ROLLBACK_FAILED', message), { cause: failure })
    }
    throw err
  } finally {
    replacement?.clear()
  }
}

async function openNode(
  {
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
    // "Create channel": open the phrase's channel as its genesis writer (src/node/channel.js).
    found: foundOpt = false,
    // The person asked to restore or link this account: the start may replace the saved one (src/node/identity.js).
    replaceAccount = false,
    guest: guestOpt = false,
    sources: initialSources = [],
    allowedPeers = null,
    streamHost = '127.0.0.1',
    streamPort = 0,
    streamServer = true,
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
    // False where the host never suspends the node (the Android TV receiver): it may run RocksDB jobs of minutes,
    // which a phone's suspend (5 s on iOS) would wait for.
    suspendable = true,
    metaSources = [],
    p2pOnlyMetadata = false,
    seedFullMetadata = false,
    artCacheMaxBytes = null,
    cardCacheMax = null,
    detailCacheMax = null,
    detailCacheMaxBytes = null,
    tombstoneMax = null,
    shareMagnetIndex = true,
    magnetIndexIdleMs = undefined,
    // Test harnesses only: list announces that a fixture writer marked `synthetic`.
    includeSynthetic = false,
    // Fixture publishers only: every announce this node writes carries `synthetic: true`, so a normal peer never
    // lists it. A fixture node also needs a test swarm (`bootstrap`), never the public DHT.
    fixture = false,
    onchange = null
  },
  undo,
  replacement
) {
  if (fixture === true && !bootstrap) throw new Error('A fixture node needs a test swarm')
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
    found: Boolean(foundOpt),
    guest: Boolean(guestOpt),
    sources: initialSources,
    allowedPeers,
    streamHost,
    streamPort,
    streamServer,
    bootstrap,
    privateHost,
    dhtPort,
    privateRouting,
    relayThrough,
    lan: createLan,
    maxActiveSources,
    announceCache,
    keyPair,
    worklet: isWorklet,
    suspendable,
    metaSources,
    p2pOnlyMetadata,
    seedFullMetadata,
    artCacheMaxBytes,
    cardCacheMax,
    detailCacheMax,
    detailCacheMaxBytes,
    tombstoneMax,
    includeSynthetic: includeSynthetic === true || fixture === true,
    fixture: fixture === true,
    onchange
  }

  const ctx = {
    opts: parsedOpts,
    undo,
    life,
    update: () => {
      ctx.channel?.bumpView()
      if (onchange) queueMicrotask(onchange)
    }
  }

  const guards = createRuntimeGuards({ maxDelay: 100, syncConcurrency: isWorklet ? 2 : 4 })
  ctx.guards = guards
  ctx.backoff = guards.backoff
  ctx.offlineBoot = guards.offlineBoot
  ctx.onlineBoot = guards.onlineBoot
  undo.push(() => guards.destroy())

  ctx.offlineBoot.enter()
  // First: an identity this engine cannot read, or a folder a newer engine wrote, fails the open before any store
  // is created or opened in the folder.
  ctx.identity = createIdentity({
    ...parsedOpts,
    bestEffortVaultKey,
    replaceAccount: replaceAccount === true,
    replacement,
    onUpdate: () => ctx.update()
  })
  const { settingsAccount } = ctx.identity.accountStatus()
  // Words that are not the account's must not make the start a join either.
  if (settingsAccount && !ctx.identity.usesWords()) {
    parsedOpts.join = false
    logger.event('warn', 'identity', 'settings words not used', { settingsAccount })
  }
  parsedOpts.tracker = ctx.identity.startChannel(trackerOpt) || null
  if (trackerOpt && parsedOpts.tracker !== trackerOpt.trim().toLowerCase())
    logger.event('warn', 'identity', 'settings channel left by another account', {
      opened: parsedOpts.tracker
    })
  // This device made these words and has not founded their channel yet: it founds it now, also when an earlier start
  // was killed. An iPhone sends the words of "Create channel" without the channel key, which looks like a join.
  if (ctx.identity.seedIsNew()) {
    if (joinOpt) ctx.opts.tracker ||= ctx.identity.idVault?.channelKey
    Object.assign(ctx.opts, { join: false, found: true })
  }
  ctx.storage = await createStorage(ctx)
  attachLogFile(storage)
  logger.event('info', 'node', 'storage open', { worklet: isWorklet, guest: Boolean(guestOpt) })
  ctx.localDb = createLocalDb(ctx)
  await ctx.localDb.ready()
  undo.push(() => ctx.localDb.close())
  ctx.coreWatch = attachCoreAnomalyWatch(ctx)
  undo.push(() => ctx.coreWatch?.())
  ctx.replication = createReplication(ctx)
  ctx.channel = await createChannel(ctx)
  ctx.blobs = await createBlobs(ctx)
  ctx.net = await createNetwork(ctx)
  logger.event('info', 'node', 'network up')
  ctx.telemetry = createTelemetry(ctx)
  ctx.account = await createAccountSync(ctx)
  undo.push(() => ctx.account.close())
  ctx.sources = await createSources(ctx)
  ctx.offlineBoot.exit()
  ctx.meta = await createMeta(ctx)
  logger.event('info', 'node', 'open')

  async function claimWithSeed(seedHex, { alias = '' } = {}) {
    return claimChannel(ctx, ctx.identity.switchMasterSeed(seedHex), alias)
  }

  async function claimWithMnemonic(phrase, { alias = '' } = {}) {
    return claimChannel(ctx, ctx.identity.switchMnemonic(phrase), alias)
  }

  const writerChanges = createWriterChanges(ctx)

  async function rotateEpoch() {
    if (ctx.identity.isVaultLocked()) throw new Error('Vault is locked')
    if (!ctx.identity.idVault) throw new Error('Account vault required to rotate subscriber epochs')
    const nextEpoch = (await ctx.channel.currentChannelEpoch()) + 1
    await ctx.channel.append({ type: 'epoch', epoch: nextEpoch })
    const idVault = ctx.identity.idVault
    if (!idVault) throw new Error('Vault locked while rotating subscriber epochs')
    const epochKeyHex = b4a.toString(idVault.epochKey(ctx.channel.primaryKey, nextEpoch), 'hex')
    ctx.update()
    return {
      epoch: nextEpoch,
      epochKey: epochKeyHex,
      accessUri: formatAccessUri(ctx.channel.primaryKey, nextEpoch, epochKeyHex)
    }
  }

  async function identity() {
    const isGuest = Boolean(ctx.channel.isGuest)
    const [ep, role, rawWriters] = await Promise.all([
      ctx.channel.currentChannelEpoch(),
      ctx.channel.localRole(),
      ctx.channel.listWriters()
    ])
    const access = isGuest ? null : ctx.identity.epochAccess(ep, ctx.channel.primaryKey)
    const writers = isGuest ? [] : await overlayDeviceNames(ctx, rawWriters)
    return {
      channel: isGuest ? '' : ctx.channel.primaryKey,
      founded: ctx.identity.foundedKey() || '',
      writer: b4a.toString(ctx.channel.channel.local.key, 'hex'),
      role,
      writable:
        !isGuest &&
        !ctx.channel.waitsForCopy() &&
        Boolean(ctx.channel.channel.writable || role === 'owner'),
      ...ctx.identity.vaultIdentityFields(),
      guest: isGuest,
      writers,
      epoch: ep,
      ...(access ? { epochKey: access.epochKey, accessUri: access.accessUri } : {})
    }
  }

  function ensureVault() {
    const v = ctx.identity.ensureVaultPersisted()
    return {
      channelKey: v.channelKey,
      accountKey: v.accountKey,
      ownerPublicKey: v.ownerPublicKey,
      reopenNeeded: Boolean(ctx.channel.isGuest || ctx.channel.primaryKey !== v.channelKey)
    }
  }

  ctx.pairing = createDevicePairing(ctx, {
    claimWithSeed,
    claimWithMnemonic,
    inWriterOrder: writerChanges.inWriterOrder
  })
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
    isLan: (conn) => ctx.net.lanPeers.has(conn),
    isSourcePeer: (hex) => ctx.blobs.sourcePeers.has(hex),
    joinLanTopic: ctx.net.joinLanTopic,
    leaveLanTopic: ctx.net.leaveLanTopic,
    onUpdate: ctx.update
  }
  ctx.search = createGlobalSearch({
    ...searchHost,
    publicEntries: ctx.catalog.publicEntries,
    onSearchConn: (conn) => ctx.replication.markStrictIfUnscoped(conn, 'search'),
    allowCoreOnConn: (conn, blobsHex) => ctx.replication.allowCoreOnConn(conn, blobsHex)
  })
  ctx.magnetIndex = createMagnetIndex({
    ...searchHost,
    storage,
    onIndexConn: (conn) => ctx.replication.markStrictIfUnscoped(conn, 'magnet-index'),
    initialServe: shareMagnetIndex,
    ...(magnetIndexIdleMs !== undefined ? { idleMs: magnetIndexIdleMs } : {})
  })
  undo.push(() => {
    ctx.search.close()
    ctx.magnetIndex.close()
  })

  const { status, seedableCores, joinPeer, leavePeer, connectPeer, joinHolder } =
    createNodeRuntime(ctx)
  ctx.status = status

  const { suspend, resume, close } = createLifecycle(ctx)

  ctx.onlineBoot.enter()
  ctx.net.start()
  ctx.onlineBoot.exit()
  return {
    store: ctx.storage.store,
    localDb: ctx.localDb,
    backoff: ctx.backoff,
    offlineReady: () => ctx.offlineBoot.ready(),
    onlineReady: () => ctx.onlineBoot.ready(),
    findEntry: ctx.catalog.findEntry,
    sourceOf: ctx.catalog.sourceOf,
    blobCore: ctx.blobs.blobCore,
    seedableCores,
    privateRouting: ctx.net.isPrivate(),
    hasLan: () => Boolean(ctx.net.lan),
    lanEndpoint: () =>
      ctx.net.lan?.port && ctx.net.lan?.host
        ? {
            host: ctx.net.lan.host,
            port: ctx.net.lan.port,
            publicKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex')
          }
        : null,
    // This node's peer key, hex, as other peers and TV receivers name it.
    peerKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex'),
    joinPeer,
    leavePeer,
    connectPeer,
    homeRelay: ctx.net.homeRelay,
    isLanConnection: (conn) => ctx.net.lanPeers.has(conn),
    joinLanTopic: ctx.net.joinLanTopic,
    evictBehind: ctx.blobs.evictBehind,
    // hex -> the byte each video's player last read, over HTTP or the media session.
    streamProgress: ctx.blobs.streamProgress,
    trackRead: ctx.blobs.trackRead,
    refreshBlockCount: (core) => ctx.blobs.syncBlockCounter(core),
    channel: ctx.channel.channel,
    swarm: ctx.net.swarm,
    peerConnections: () => ctx.net.peerConns,
    onConnection: (fn) => {
      ctx.net.connListeners.add(fn)
      return () => ctx.net.connListeners.delete(fn)
    },
    search: ctx.catalog.search,
    // Global search (src/search.js): ask relays this node does not follow, and, on a relay, answer them.
    // A relay that lists fixture media marks those links; only a node that opts in keeps them.
    searchGlobal: async (query) => {
      const rows = await ctx.search.searchGlobal(query)
      return includeSynthetic === true
        ? rows
        : rows.filter((row) => !parseUri(row.magnetUrl).entry.synthetic)
    },
    serveSearch: ctx.search.serve,
    searchHolders: ctx.search.holdersOf,
    joinHolder,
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
    reclaimLegacyStorage: ctx.migrator.reclaimLegacyStorage,
    unpublishSource: ctx.channel.unpublishSource,
    publishedSources: ctx.channel.publishedSources,
    addSource: ctx.sources.addSource,
    removeSource: ctx.sources.removeSource,
    listSources: ctx.sources.listSources,
    meta: ctx.meta,
    focusSource: (key) => {
      const k = String(key || '')
        .trim()
        .toLowerCase()
      if (k && k === ctx.channel.primaryKey && ctx.channel.usePrimary()) {
        ctx.net.refreshOverlayTopic(`channel:${k}`)
        return Promise.resolve(true)
      }
      return ctx.sources.wakeSource(key, { touch: true }).then((b) => Boolean(b))
    },
    setPlayerActive: (active) => {
      ctx.blobs.setPlayerActive(active)
      return { ok: true }
    },
    activeSourceCount: () => ctx.sources.activeSources.size,
    overlayTopicCount: () => ctx.net.discoveries.size,
    discoveredSources: ctx.catalog.discoveredSources,
    openUri: ctx.catalog.openUri,
    warm: ctx.blobs.warm,
    // For a copy job that reads a core through `blobCore`: find the core's holders for the time of the read. Neither call announces a title or ends an announce.
    lookupContent: ctx.net.lookupContent,
    releaseContent: ctx.net.releaseContent,
    entryHealth: ctx.blobs.entryHealth,
    heldBytes: ctx.blobs.heldBytes,
    adoptOwned: ctx.blobs.adoptOwned,
    keepCopy: ctx.blobs.keepCopy,
    pin: ctx.blobs.pin,
    pins: ctx.blobs.listPins,
    identity,
    ensureVault,
    reopenVaultKey: ctx.identity.reopenVaultKey,
    encryptAtRest: ctx.identity.encryptAtRest,
    decryptAtRest: ctx.identity.decryptAtRest,
    vaultStatus: ctx.identity.vaultStatus,
    setupVault: ctx.identity.setupVault,
    unlockVault: (creds) => {
      if (ctx.life.closing) throw new Error('Node closing')
      return ctx.identity.unlockVault(creds)
    },
    lockVault: ctx.identity.lockVault,
    addVaultSlot: ctx.identity.addVaultSlot,
    removeVaultSlot: ctx.identity.removeVaultSlot,
    sealPending: ctx.identity.sealPending,
    onVaultLock: ctx.identity.onVaultLock,
    onVaultUnlock: ctx.identity.onVaultUnlock,
    onVaultSetup: ctx.identity.onVaultSetup,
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
    pairAccept: ctx.pairing.accept,
    onPairChange: ctx.pairing.onChange,
    onPairEvent: ctx.pairing.onEvent,
    grantWriter: writerChanges.grantWriter,
    renameWriter: writerChanges.renameWriter,
    revokeWriter: writerChanges.revokeWriter,
    claimWithSeed,
    claimWithMnemonic,
    generateRecoveryPhrase,
    rotateEpoch,
    setAllowedPeers: ctx.net.setAllowedPeers,
    clearCache: ctx.blobs.clearCache,
    setCacheMaxBytes: ctx.blobs.setCacheMaxBytes,
    enforceCacheCeiling: ctx.blobs.enforceCacheCeiling,
    gcStorage: ctx.blobs.gcStorage,
    reclaimBlobGarbage: ctx.blobs.reclaimBlobGarbage,
    compactClearedRange: ctx.blobs.compactClearedRange,
    storageUsage: ctx.storage.usage,
    storageBreakdown: ctx.storage.breakdown,
    telemetry: ctx.telemetry.snapshot,
    status,
    streamUrl: ctx.blobs.streamUrl,
    httpViewing: () => Date.now() - ctx.blobs.lastHttpViewAt() < 3000,
    markBulkPeer: (hex, on) => {
      if (hex) on ? ctx.blobs.bulkPeers.add(hex) : ctx.blobs.bulkPeers.delete(hex)
    },
    isSourcePeer: (hex) => ctx.blobs.sourcePeers.has(hex),
    get blobServer() {
      return ctx.blobs.server
    },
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
    get closing() {
      return ctx.life.closing
    }
  }
}
