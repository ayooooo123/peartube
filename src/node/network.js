import Hyperswarm from 'hyperswarm'
import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { tuneUdxSocket } from '../lan.js'
import { createPrivateSwarm } from '../private-overlay.js'
import { SEARCH_TOPIC } from '../search.js'
import { MAGNET_INDEX_TOPIC } from '../magnet-index.js'
import { HEX64, str } from '../protocol.js'
import { loadDhtNodes, saveDhtNodes } from './dht-cache.js'

const ignore = () => {}

// How many videos a node announces at once, and how often one past that cap gets its turn on the DHT.
const MAX_ANNOUNCED = 48
const ANNOUNCE_ROTATE_MS = 20_000
// Titles looked up at once: the one playing and the last few opened.
const MAX_LOOKUPS = 4
// Ephemeral watch-link source swarms and opt-in coarse 256-bucket content topics.
const MAX_EPHEMERAL_SOURCES = 4
const MAX_CONTENT_BUCKETS = 16
const HEX64_CI = /^[0-9a-f]{64}$/i

// Coarse 256-bucket content discovery topic (`00`..`ff`), keyed by the first byte of a file's SHA-256.
export function contentBucketTopic (sha256Hex) {
  if (typeof sha256Hex !== 'string' || !HEX64_CI.test(sha256Hex)) throw new Error('Expected a 64-character hex SHA-256 digest')
  return hypercoreCrypto.hash(b4a.from(`peartube/content-bucket/v1/${sha256Hex.slice(0, 2).toLowerCase()}`))
}

export async function createNetwork (ctx) {
  const { bootstrap, privateHost = null, dhtPort, privateRouting = false, relayThrough = null } = ctx.opts
  const { allowedPeers = null, worklet: isWorklet = false, announceCache = false, keyPair = null } = ctx.opts

  const host = privateHost ?? (Array.isArray(bootstrap) && bootstrap.some(b => String(b?.host || b).startsWith('127.')) ? '127.0.0.1' : undefined)
  const isPrivate = Boolean(privateRouting)
  const privateOpts = typeof privateRouting === 'object' && privateRouting !== null ? privateRouting : {}

  let allowedSet = Array.isArray(allowedPeers) && allowedPeers.length ? new Set(allowedPeers.map(k => String(k).toLowerCase())) : null
  const lanPeers = new Set()
  const hasLanPeer = keyBuf => Boolean(keyBuf && [...lanPeers].some(c => !c.destroyed && c.remotePublicKey && b4a.equals(c.remotePublicKey, keyBuf)))
  // Never feed LAN peers into Hyperswarm's firewall: Hyperswarm bans rejected keys for life (`peerInfo.ban(true)`),
  // blinding cellular handoff once Wi-Fi drops; duplicate public sockets get destroyed cleanly on open instead.
  const firewall = remotePublicKey => allowedSet ? !allowedSet.has(b4a.toString(remotePublicKey, 'hex')) : false
  const bucket = () => ({ closedRx: 0, closedTx: 0, prevRx: 0, prevTx: 0, downBps: 0, upBps: 0 })
  const traffic = { private: bucket(), public: bucket(), lan: bucket() }
  let prevRx = 0, prevTx = 0, prevAt = Date.now(), downBps = 0, upBps = 0
  const tuneDht = inst => inst?.ready?.().then(() => { tuneUdxSocket(inst.io?.serverSocket); tuneUdxSocket(inst.io?.clientSocket) }).catch(() => {})
  // Every replication connection, public swarm and LAN alike, for plugins that act per peer.
  const peerConns = new Set()
  const peerInfos = new Map() // conn -> peerInfo (for topic updates on already-open connections)
  const connListeners = new Set()
  ctx.replication.registerTopic(SEARCH_TOPIC, 'search')
  ctx.replication.registerTopic(MAGNET_INDEX_TOPIC, 'magnet-index')
  // Single-Corestore scoped replication: only attaches Hypercores and ProtomuxWakeup sessions
  // belonging to scopes this connection shares, preventing cross-channel/search discoveryKey leaks.
  const trackConn = (conn, path, peerInfo = null) => {
    tuneUdxSocket(conn.rawStream?.socket)
    tuneUdxSocket(conn.rawStream?.rawStream?.socket)
    peerConns.add(conn)
    if (peerInfo) {
      peerInfos.set(conn, peerInfo)
      const onTopic = topic => ctx.replication.grantTopicsOnConn(conn, [topic])
      peerInfo.on?.('topic', onTopic)
      conn.once('close', () => peerInfo.off?.('topic', onTopic))
    }
    conn.once('close', () => {
      peerConns.delete(conn)
      peerInfos.delete(conn)
      path.closedRx += conn.rawBytesRead || conn.rawStream?.bytesReceived || 0
      path.closedTx += conn.rawBytesWritten || conn.rawStream?.bytesTransmitted || 0
      const key = conn.remotePublicKey
      if (key && ![...peerConns].some(c => c.remotePublicKey && b4a.equals(c.remotePublicKey, key))) ctx.blobs.sourcePeers.delete(b4a.toString(key, 'hex'))
    })
    ctx.replication.attach(conn, peerInfo)
    for (const fn of connListeners) fn(conn)
  }
  const relayKeys = Array.isArray(relayThrough) && relayThrough.length
    ? relayThrough.map(k => (typeof k === 'string' ? b4a.from(k, 'hex') : k))
    : undefined
  const cachedNodes = !isPrivate && !bootstrap ? loadDhtNodes(ctx.opts.storage) : []
  const swarm = isPrivate
    ? await createPrivateSwarm({
        host,
        bootstrap,
        port: dhtPort || [0, 0],
        allowLoopback: privateOpts.allowLoopback,
        resolveAddress: privateOpts.resolveAddress,
        firewall,
        keyPair: keyPair || undefined
      })
    : new Hyperswarm({
        maxParallel: 16,
        bootstrap,
        nodes: cachedNodes.length ? cachedNodes : undefined,
        deferRandomPunch: true,
        port: dhtPort || [0, 0],
        firewall,
        keyPair: keyPair || undefined,
        relayThrough: relayKeys
      })
  const flushDhtCache = () => (!isPrivate && !bootstrap ? saveDhtNodes(ctx.opts.storage, swarm.dht) : 0)
  if (!isPrivate) tuneDht(swarm.dht)
  // dht-rpc takes another port without an error when the fixed one is busy, so a port forward would point at nothing.
  // It binds one tick after construction: listen in the same turn, with no await in between.
  if (!isPrivate && Number.isInteger(dhtPort) && dhtPort > 0) {
    swarm.dht.once('listening', () => {
      try {
        const bound = swarm.dht.localAddress()?.port
        if (Number.isInteger(bound) && bound > 0 && bound !== dhtPort) console.error(`Requested peer port ${dhtPort}; listening on ${bound}`)
      } catch (err) {
        if (!ctx.life.closing) console.error(`Peer port check failed: ${err?.message || err}`)
      }
    })
  }
  swarm.on('connection', (conn, peerInfo) => {
    if (ctx.life.closing) { conn.on('error', ignore); conn.destroy(); return }
    if (hasLanPeer(conn.remotePublicKey)) { conn.destroy(); return }
    trackConn(conn, isPrivate ? traffic.private : traffic.public, peerInfo)
    if (isPrivate) ctx.channel.channel.update().catch(() => {})
  })
  swarm.on('update', () => {
    for (const [conn, info] of peerInfos) ctx.replication.grantScopeOnPeerTopics(conn, info)
  })
  swarm.on('peer-topic', (conn, topic) => {
    ctx.replication.grantTopicsOnConn(conn, [topic])
  })
  swarm.on('source-join', (id, keyBuf) => {
    ctx.replication.registerTopic(hypercoreCrypto.discoveryKey(keyBuf), scopeOfOverlayId(id))
  })
  // destroy({ force: true }) skips clear(), so every topic's discovery and its ~10-min refresh timer outlived the
  // node and kept its process up. clear() destroys them; its unannounces end with the forced DHT destroy, except
  // the private overlay's, which withdraws rendezvous routes so readers stop dialing a dead peer and is awaited.
  const destroySwarm = async () => {
    const cleared = swarm.clear()
    if (isPrivate) await cleared
    await swarm.destroy({ force: true })
  }
  ctx.undo.push(destroySwarm)
  ctx.undo.push(() => {
    ctx.life.closing = true
    ctx.replication.destroy()
  })
  const discoveries = new Map()
  const lanTopics = new Map()
  const lastOverlayRefresh = new Map()
  // lanPeers declared above so swarm firewall yields to direct LAN sockets
  let lan = null

  function scopeOfOverlayId (id) {
    if (id.startsWith('source-swarm:')) return `channel:${id.slice(13)}`
    return id
  }

  const overlayDiscKeys = new Map() // id -> discKey

  function joinOverlayTopic (id, keyBuf, discKey) {
    if (discoveries.has(id)) return
    overlayDiscKeys.set(id, discKey)
    ctx.replication.registerTopic(discKey, scopeOfOverlayId(id))
    if (typeof swarm.joinSource === 'function') {
      discoveries.set(id, swarm.joinSource(id, keyBuf))
      return
    }
    const disc = swarm.join(discKey, { server: true, client: true })
    discoveries.set(id, disc)
    lanTopics.set(id, discKey)
    lan?.join(discKey)
  }

  // Trigger an immediate upstream Hyperswarm discovery refresh on a joined topic (rate-limited per topic) so
  // playback on a cold or stale client discovers a restarted or NAT-rebound relay without waiting 10 minutes.
  function refreshOverlayTopic (id, { minIntervalMs = 5_000 } = {}) {
    const disc = !ctx.life.closing && !ctx.life.suspended ? discoveries.get(id) : null
    const now = Date.now()
    if (!disc?.refresh || now - (lastOverlayRefresh.get(id) || 0) < minIntervalMs) return false
    lastOverlayRefresh.set(id, now)
    disc.refresh().catch(() => {})
    if (!isPrivate && lanTopics.get(id)) lan?.join(lanTopics.get(id))
    return true
  }

  const refreshAllOverlayTopics = opts => [...discoveries.keys()].filter(id => refreshOverlayTopic(id, opts)).length

  // A topic only this LAN hears: the peers on it connect to each other here, and it is never announced on the DHT.
  function joinLanTopic (id, topic) {
    if (isPrivate || lanTopics.has(id)) return
    lanTopics.set(id, topic)
    lan?.join(topic)
  }

  // Drops one hold on a LAN-only topic; the LAN leaves the topic once its last hold goes.
  function leaveLanTopic (id) {
    const topic = lanTopics.get(id)
    if (!topic) return
    lanTopics.delete(id)
    if (![...lanTopics.values()].some(held => b4a.equals(held, topic))) lan?.leave?.(topic)
  }

  // Two holds can share one topic: a followed channel and a watch link to it. Leaving one ends only that hold, and
  // the topic leaves the DHT and the LAN with its last hold.
  const ephemeralSources = new Set() // keyHex, LRU-ordered (oldest first)

  async function leaveOverlayTopic (id) {
    const disc = discoveries.get(id)
    const discKey = overlayDiscKeys.get(id) || lanTopics.get(id)
    discoveries.delete(id)
    overlayDiscKeys.delete(id)
    lanTopics.delete(id)
    lastOverlayRefresh.delete(id)
    if (id.startsWith('source-swarm:')) ephemeralSources.delete(id.slice(13))
    if (discKey) {
      const scope = scopeOfOverlayId(id)
      const stillHeldForScope = [...overlayDiscKeys.entries()].some(
        ([oid, dk]) => scopeOfOverlayId(oid) === scope && b4a.equals(dk, discKey)
      )
      if (!stillHeldForScope) ctx.replication.unregisterTopic(discKey, scope)
      if (![...lanTopics.values()].some(held => b4a.equals(held, discKey))) lan?.leave?.(discKey)
    }
    if (typeof swarm.leaveSource === 'function') await swarm.leaveSource(id).catch(() => {})
    else if (disc) await disc.destroy().catch(() => {})
  }

  // Joins a channel's swarm ephemerally for a watch link on both public Hyperswarm and 2-hop privateRouting,
  // capped at 4 holds. Eviction drops only `source-swarm:` and never touches a followed `channel:` topic.
  function joinEphemeralSource (sourceKeyHex) {
    if (ctx.life.closing || typeof sourceKeyHex !== 'string') return false
    const keyHex = sourceKeyHex.trim().toLowerCase()
    if (!HEX64.test(keyHex)) return false
    if (ephemeralSources.has(keyHex)) {
      ephemeralSources.delete(keyHex)
      ephemeralSources.add(keyHex)
      return true
    }
    const keyBuf = b4a.from(keyHex, 'hex')
    joinOverlayTopic(`source-swarm:${keyHex}`, keyBuf, hypercoreCrypto.discoveryKey(keyBuf))
    ephemeralSources.add(keyHex)
    while (ephemeralSources.size > MAX_EPHEMERAL_SOURCES) {
      const oldest = ephemeralSources.values().next().value
      ephemeralSources.delete(oldest)
      leaveOverlayTopic(`source-swarm:${oldest}`).catch(() => {})
    }
    return true
  }

  async function leaveEphemeralSource (sourceKeyHex) {
    if (typeof sourceKeyHex !== 'string') return false
    const keyHex = sourceKeyHex.trim().toLowerCase()
    if (!ephemeralSources.delete(keyHex)) return false
    await leaveOverlayTopic(`source-swarm:${keyHex}`)
    return true
  }

  // Opt-in coarse 256-bucket content swarming (`00`..`ff`), capped and strictly disabled under privateRouting.
  const contentBuckets = new Map() // prefix2 -> { prefix, topic, server, client, session }

  function dropBucket (prefix) {
    const held = contentBuckets.get(prefix)
    if (!held) return false
    contentBuckets.delete(prefix)
    ctx.replication.unregisterTopic(held.topic, `bucket:${prefix}`)
    held.session.destroy().catch(() => {})
    lan?.leave?.(held.topic)
    return true
  }

  function joinContentBucket (sha256Hex, { server = false, client = true } = {}) {
    if (isPrivate || ctx.life.closing || typeof sha256Hex !== 'string' || !HEX64_CI.test(sha256Hex)) return null
    const prefix = sha256Hex.slice(0, 2).toLowerCase()
    const wantServer = Boolean(server)
    const wantClient = Boolean(client)
    const existing = contentBuckets.get(prefix)
    if (existing) {
      contentBuckets.delete(prefix)
      contentBuckets.set(prefix, existing)
      if ((wantServer && !existing.server) || (wantClient && !existing.client)) {
        existing.server = existing.server || wantServer
        existing.client = existing.client || wantClient
        existing.session.refresh({ server: existing.server, client: existing.client }).catch(() => {})
      }
      return existing
    }
    if (contentBuckets.size >= MAX_CONTENT_BUCKETS) dropBucket(contentBuckets.keys().next().value)
    const topic = contentBucketTopic(sha256Hex)
    ctx.replication.registerTopic(topic, `bucket:${prefix}`)
    lan?.join(topic)
    const entry = {
      prefix,
      topic,
      server: wantServer,
      client: wantClient,
      session: swarm.join(topic, { server: wantServer, client: wantClient })
    }
    contentBuckets.set(prefix, entry)
    return entry
  }

  function leaveContentBucket (sha256OrPrefix) {
    if (typeof sha256OrPrefix !== 'string') return false
    const norm = sha256OrPrefix.trim().toLowerCase()
    if (!HEX64.test(norm) && !/^[0-9a-f]{2}$/.test(norm)) return false
    return dropBucket(norm.slice(0, 2))
  }

  // A video's DHT topic is its Hypercore discoveryKey, the one HiveRelays and every PearTube since v0.4.32 use.
  // Announcing it tells the DHT and the LAN that this address holds the video. So a node announces only what it
  // published, plus its complete cached copies when it is a relay (`announceCache`), and never looks peers up for
  // those. A title being read is looked up without announcing. A peer that is already connected (the channel's
  // swarm, the LAN) serves any video it stores over that connection with no topic at all.
  const announced = new Map() // blobsHex -> { topic, session }, least recently served first
  const lookups = new Map() // the same, least recently read first
  const lastLookupRefresh = new Map()
  const usable = hex => !isPrivate && !ctx.life.closing && str(hex, HEX64)
  const holdsAll = hex => {
    const meta = ctx.blobs.cachedBlobs.get(hex)
    return Boolean(meta && meta.length > 0 && meta.blocks >= meta.length)
  }
  function dropTopic (map, hex) {
    const held = map.get(hex)
    if (!held) return
    map.delete(hex)
    if (map === lookups) lastLookupRefresh.delete(hex)
    if (!announced.has(hex) && !lookups.has(hex)) {
      ctx.replication.unregisterTopic(held.topic, `watch:${hex}`)
    }
    held.session.destroy().catch(() => {})
    lan?.leave?.(held.topic)
  }
  function joinTopic (hex, opts) {
    const topic = hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex'))
    ctx.replication.registerTopic(topic, `watch:${hex}`)
    ctx.replication.registerDiscoveryKey(topic, `watch:${hex}`)
    lan?.join(topic)
    return { topic, session: swarm.join(topic, opts) }
  }
  // Asking again for a held topic only refreshes its place in line: a title being played is the last one dropped.
  function touch (map, hex) {
    const held = map.get(hex)
    if (!held) return false
    map.delete(hex)
    map.set(hex, held)
    return true
  }
  function announceContent (hex, evict = true) {
    if (!usable(hex) || touch(announced, hex)) return
    if (announced.size >= MAX_ANNOUNCED) {
      // Catalog reads never displace a topic just because a refresh saw a complete copy. Deliberate
      // joins still rotate the least recently served title out, owned or not: a finished download
      // walks the same queue, so a large library still gets its turn.
      if (!evict) return
      dropTopic(announced, announced.keys().next().value)
    }
    const looked = lookups.get(hex)
    lookups.delete(hex)
    looked?.session.refresh({ server: true, client: false }).catch(() => {})
    announced.set(hex, looked || joinTopic(hex, { server: true, client: false }))
  }
  function lookupContent (hex) {
    if (!usable(hex) || announced.has(hex)) return
    const now = Date.now()
    if (touch(lookups, hex)) {
      if (now - (lastLookupRefresh.get(hex) || 0) >= 5_000) {
        lastLookupRefresh.set(hex, now)
        lookups.get(hex)?.session.refresh?.().catch(() => {})
      }
      return
    }
    if (lookups.size >= MAX_LOOKUPS) dropTopic(lookups, lookups.keys().next().value)
    lastLookupRefresh.set(hex, now)
    lookups.set(hex, joinTopic(hex, { server: false, client: true }))
  }
  // A title about to be read: find its peers, unless this node holds all of it.
  function wantContent (hex) {
    if (ctx.blobs.isOwnedBlob(hex) || (announceCache && holdsAll(hex))) announceContent(hex)
    else if (!holdsAll(hex)) lookupContent(hex)
  }
  function leaveContent (hex) {
    dropTopic(announced, hex)
    dropTopic(lookups, hex)
  }
  // A reader that looked a title up itself has finished with it: the lookup ends. What this node announces stays announced.
  const releaseContent = hex => dropTopic(lookups, hex)
  // A complete cached copy seen while the catalog is listed: a relay announces it when a slot is free.
  const offerCopy = hex => { if (announceCache) announceContent(hex, false) }
  const bootSlots = []
  for (const s of ctx.blobs.blobSlots) {
    if (s.core.length > 0 && await s.core.count(0, s.core.length) > 0) bootSlots.push(s.key)
  }
  // Content past the cap gets its turn slowly, one complete copy at a time. The status poll used to
  // join every cached core it walked, which churned the DHT and evicted whatever it happened to see.
  const rotateTimer = setInterval(() => {
    if (ctx.life.closing || ctx.life.suspended) return
    const candidates = []
    if (announceCache) {
      for (const [hex, core] of ctx.blobs.blobCores) {
        if (announced.has(hex) || ctx.blobs.isOwnedBlob(hex) || !core.opened || core.length === 0) continue
        ctx.blobs.ensureBlockCounter(core, hex)
        if (ctx.blobs.localBlocks(core) >= core.length) candidates.push(hex)
      }
      for (const hex of ctx.blobs.cachedBlobs.keys()) {
        if (!announced.has(hex) && !ctx.blobs.blobCores.has(hex) && !ctx.blobs.isOwnedBlob(hex) && holdsAll(hex)) candidates.push(hex)
      }
    }
    for (const hex of ctx.blobs.ownedBlobs.keys()) if (!announced.has(hex)) candidates.push(hex)
    if (candidates.length > 0) announceContent(candidates[0])
  }, ANNOUNCE_ROTATE_MS)
  rotateTimer.unref?.()
  ctx.undo.push(() => clearInterval(rotateTimer))
  function syncDiscovery (findingPeersFn) {
    const done = findingPeersFn?.()
    if (!done) return
    const t = setTimeout(done, 3_000)
    t.unref?.()
    swarm.flush().then(done, done).finally(() => clearTimeout(t))
  }
  let started = false
  function start () {
    if (started || ctx.life.closing) return
    started = true
    for (const key of bootSlots) announceContent(key)
    for (const hex of ctx.blobs.ownedBlobs.keys()) {
      if (announced.size >= MAX_ANNOUNCED) break
      announceContent(hex)
    }
    if (ctx.channel.usePrimary()) {
      joinOverlayTopic(`channel:${ctx.channel.primaryKey}`, ctx.channel.channel.key, ctx.channel.channel.discoveryKey)
      syncDiscovery(() => ctx.channel.findingPeers())
      ctx.channel.channel.update().then(() => ctx.life.closing ? null : ctx.blobs.hydrateOwned()).catch(() => {})
    }
  }

  let refreshTimer = null

  async function setLan (factory) {
    const previous = lan
    lan = null
    await previous?.destroy()
    if (!factory || ctx.life.closing || isPrivate) return
    const next = factory(swarm.keyPair)
    next.on('connection', (conn, info) => {
      if (ctx.life.closing) { conn.on('error', ignore); conn.destroy(); return }
      if (allowedSet && conn.remotePublicKey && !allowedSet.has(b4a.toString(conn.remotePublicKey, 'hex'))) { conn.destroy(); return }
      lanPeers.add(conn)
      conn.once('close', () => lanPeers.delete(conn))
      if (conn.remotePublicKey) {
        for (const sc of swarm.connections) {
          if (!sc.destroyed && sc.remotePublicKey && b4a.equals(sc.remotePublicKey, conn.remotePublicKey)) sc.destroy()
        }
      }
      trackConn(conn, traffic.lan, info)
    })
    next.on('peer-topic', (conn, topic) => {
      ctx.replication.grantTopicsOnConn(conn, [topic])
    })
    try {
      await next.ready()
    } catch (err) {
      await next.destroy()
      throw err
    }
    if (ctx.life.closing) { await next.destroy(); return }
    for (const discKey of lanTopics.values()) next.join(discKey)
    for (const held of [...announced.values(), ...lookups.values(), ...contentBuckets.values()]) next.join(held.topic)
    lan = next
  }

  async function initLan (createLan) {
    if (isPrivate) {
      refreshTimer = setInterval(() => {
        if (ctx.life.closing || swarm.connections.size >= 16) return
        for (const d of discoveries.values()) d.refresh().catch(() => {})
      }, 20_000)
      refreshTimer?.unref?.()
      ctx.undo.push(() => clearInterval(refreshTimer))
      swarm.listen().catch(() => {})
    }
    await setLan(createLan).catch(err => console.error('LAN discovery did not start: ' + (err?.message || err)))
    ctx.undo.push(() => lan?.destroy())
  }

  let inflightRange = [12, 32]
  if (ctx.storage.isMobileWorklet) inflightRange = [6, 8]
  else if (isWorklet) inflightRange = [16, 48]
  function recommendedInflightRange (tier) {
    if (ctx.storage.isMobileWorklet) return [6, 8]
    if (swarm.recommendedInflightRange) return swarm.recommendedInflightRange(tier)
    if (isWorklet) return [16, 48]
    if (tier === 'seeder') return [16, 48]
    if (tier === 'peer') return [12, 32]
    return [8, 24]
  }
  async function close () {
    clearInterval(refreshTimer); refreshTimer = null
    clearInterval(rotateTimer)
    await lan?.destroy(); lan = null
    await destroySwarm()
  }

  // Bytes per route (live connections plus closed ones), whole-node totals, and rates; rates move at most every 500 ms.
  function sample () {
    let rttSum = 0, rttCount = 0, retransmits = 0, contributingPeers = 0
    const now = Date.now(), dt = now - prevAt
    function measure (path, connections) {
      let rxBytes = path.closedRx, txBytes = path.closedTx
      if (connections) for (const c of connections) {
        const crx = c.rawBytesRead || c.rawStream?.bytesReceived || 0
        if (crx > 0) contributingPeers++
        rxBytes += crx
        txBytes += c.rawBytesWritten || c.rawStream?.bytesTransmitted || 0
        const r = c.rawStream
        if (r?.rtt > 0) { rttSum += r.rtt; rttCount++ }
        if (r?.retransmits > 0) retransmits += r.retransmits
      }
      if (dt >= 500) {
        path.downBps = Math.max(0, Math.round(((rxBytes - path.prevRx) * 1000) / dt))
        path.upBps = Math.max(0, Math.round(((txBytes - path.prevTx) * 1000) / dt))
        path.prevRx = rxBytes; path.prevTx = txBytes
      }
      return { peers: connections?.size || 0, rxBytes, txBytes, downBps: path.downBps, upBps: path.upBps }
    }
    const routes = {
      private: measure(traffic.private, isPrivate ? swarm.connections : null),
      public: measure(traffic.public, isPrivate ? null : swarm.connections),
      lan: measure(traffic.lan, lanPeers)
    }
    const rxBytes = routes.private.rxBytes + routes.public.rxBytes + routes.lan.rxBytes
    const txBytes = routes.private.txBytes + routes.public.txBytes + routes.lan.txBytes
    if (dt >= 500) {
      downBps = Math.max(0, Math.round(((rxBytes - prevRx) * 1000) / dt))
      upBps = Math.max(0, Math.round(((txBytes - prevTx) * 1000) / dt))
      prevRx = rxBytes; prevTx = txBytes; prevAt = now
    }
    return { routes, rxBytes, txBytes, downBps, upBps, contributingPeers, rtt: rttCount ? Math.round(rttSum / rttCount) : 0, retransmits }
  }

  function setAllowedPeers (keys) {
    allowedSet = Array.isArray(keys) && keys.length ? new Set(keys.map(k => String(k).toLowerCase())) : null
    if (swarm.peers) {
      for (const [hex, peerInfo] of swarm.peers) {
        if (!allowedSet || allowedSet.has(hex)) peerInfo.ban?.(false)
      }
    }
    if (allowedSet) {
      for (const conn of [...peerConns]) {
        if (conn.remotePublicKey && !allowedSet.has(b4a.toString(conn.remotePublicKey, 'hex'))) conn.destroy()
      }
    }
  }

  return {
    swarm, destroySwarm, close, flushDhtCache,
    isPrivate: () => isPrivate, prefersLanWait: () => !isPrivate && Boolean(lan),
    supportsTopicDiscovery: () => Boolean(swarm.supportsTopicDiscovery?.() ?? true),
    recommendedInflightRange, syncDiscovery, start, isStarted: () => started,
    get lan () { return lan }, hasLanPeer, lanPeers, peerConns, connListeners, sample, discoveries,
    joinOverlayTopic, refreshOverlayTopic, refreshAllOverlayTopics, leaveOverlayTopic,
    joinEphemeralSource, leaveEphemeralSource, joinContentBucket, leaveContentBucket, contentBuckets,
    announceContent, lookupContent, wantContent, leaveContent, releaseContent, offerCopy,
    joinLanTopic, leaveLanTopic, rotateTimer, get refreshTimer () { return refreshTimer },
    setLan, initLan, setAllowedPeers,
    inflightRange: () => inflightRange, setInflightRange: r => { inflightRange = r },
    get downBps () { return downBps }, get upBps () { return upBps }
  }
}
