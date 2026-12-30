import Hyperswarm from 'hyperswarm'
import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { tuneUdxSocket } from '../lan.js'
import { createPrivateSwarm } from '../private-overlay.js'
import { SEARCH_TOPIC } from '../search.js'
import { MAGNET_INDEX_TOPIC } from '../magnet-index.js'
import { connectHomeRelay } from './home-relay.js'
import { createLinkCheck } from './link-check.js'
import { createNetworkTopics, scopeOfOverlayId } from './network-topics.js'
import { loadDhtNodes, saveDhtNodes } from './dht-cache.js'

const ignore = () => {}

const HEX64_CI = /^[0-9a-f]{64}$/i

// Coarse 256-bucket content discovery topic (`00`..`ff`), keyed by the first byte of a file's SHA-256.
export function contentBucketTopic(sha256Hex) {
  if (typeof sha256Hex !== 'string' || !HEX64_CI.test(sha256Hex))
    throw new Error('Expected a 64-character hex SHA-256 digest')
  return hypercoreCrypto.hash(
    b4a.from(`peartube/content-bucket/v1/${sha256Hex.slice(0, 2).toLowerCase()}`)
  )
}

export async function createNetwork(ctx) {
  const {
    bootstrap,
    privateHost = null,
    dhtPort,
    privateRouting = false,
    relayThrough = null
  } = ctx.opts
  const { allowedPeers = null, worklet: isWorklet = false, keyPair = null } = ctx.opts

  const host =
    privateHost ??
    (Array.isArray(bootstrap) && bootstrap.some((b) => String(b?.host || b).startsWith('127.'))
      ? '127.0.0.1'
      : undefined)
  const isPrivate = Boolean(privateRouting)
  const privateOpts =
    typeof privateRouting === 'object' && privateRouting !== null ? privateRouting : {}

  let allowedSet =
    Array.isArray(allowedPeers) && allowedPeers.length
      ? new Set(allowedPeers.map((k) => String(k).toLowerCase()))
      : null
  const lanPeers = new Set()
  const homeConns = new Set() // of `lanPeers`, those to the Home relay (`dialHome`)
  const hasLanPeer = (keyBuf) =>
    Boolean(
      keyBuf &&
      [...lanPeers].some(
        (c) => !c.destroyed && c.remotePublicKey && b4a.equals(c.remotePublicKey, keyBuf)
      )
    )
  // Never feed LAN peers into Hyperswarm's firewall: Hyperswarm bans rejected keys for life (`peerInfo.ban(true)`),
  // blinding cellular handoff once Wi-Fi drops; duplicate public sockets get destroyed cleanly on open instead.
  const firewall = (remotePublicKey) =>
    allowedSet ? !allowedSet.has(b4a.toString(remotePublicKey, 'hex')) : false
  const bucket = () => ({ closedRx: 0, closedTx: 0, prevRx: 0, prevTx: 0, downBps: 0, upBps: 0 })
  const traffic = { private: bucket(), public: bucket(), lan: bucket() }
  let prevRx = 0,
    prevTx = 0,
    prevAt = Date.now(),
    downBps = 0,
    upBps = 0
  const tuneDht = (inst) =>
    inst
      ?.ready?.()
      .then(() => {
        tuneUdxSocket(inst.io?.serverSocket)
        tuneUdxSocket(inst.io?.clientSocket)
      })
      .catch(() => {})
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
      const onTopic = (topic) => ctx.replication.grantTopicsOnConn(conn, [topic])
      peerInfo.on?.('topic', onTopic)
      conn.once('close', () => peerInfo.off?.('topic', onTopic))
    }
    conn.once('close', () => {
      peerConns.delete(conn)
      peerInfos.delete(conn)
      path.closedRx += conn.rawBytesRead || conn.rawStream?.bytesReceived || 0
      path.closedTx += conn.rawBytesWritten || conn.rawStream?.bytesTransmitted || 0
      const key = conn.remotePublicKey
      if (
        key &&
        ![...peerConns].some((c) => c.remotePublicKey && b4a.equals(c.remotePublicKey, key))
      )
        ctx.blobs.sourcePeers.delete(b4a.toString(key, 'hex'))
    })
    ctx.replication.attach(conn, peerInfo)
    for (const fn of connListeners) fn(conn)
  }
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
        // Deferring random punches only waits when a relay can carry the handshake meanwhile; without one, HyperDHT
        // aborts randomized-NAT punches for the first 20 s (hyperdht/lib/connect.js, roundPunch).
        deferRandomPunch: Boolean(relayThrough?.length),
        port: dhtPort || [0, 0],
        firewall,
        keyPair: keyPair || undefined,
        // Let Hyperswarm select relays on randomized networks as well as forced retries.
        relayThrough: relayThrough?.length
          ? relayThrough.map((key) => (typeof key === 'string' ? b4a.from(key, 'hex') : key))
          : undefined
      })
  const flushDhtCache = () =>
    !isPrivate && !bootstrap ? saveDhtNodes(ctx.opts.storage, swarm.dht) : 0
  if (!isPrivate) {
    tuneDht(swarm.dht)
    createLinkCheck({
      swarm,
      conns: peerConns,
      stopped: () => ctx.life.closing || ctx.life.suspended
    })
  }
  // dht-rpc takes another port without an error when the fixed one is busy, so a port forward would point at nothing.
  // It binds one tick after construction: listen in the same turn, with no await in between.
  if (!isPrivate && Number.isInteger(dhtPort) && dhtPort > 0) {
    swarm.dht.once('listening', () => {
      try {
        const bound = swarm.dht.localAddress()?.port
        if (Number.isInteger(bound) && bound > 0 && bound !== dhtPort)
          console.error(`Requested peer port ${dhtPort}; listening on ${bound}`)
      } catch (err) {
        if (!ctx.life.closing) console.error(`Peer port check failed: ${err?.message || err}`)
      }
    })
  }
  // The topics note each swarm connection that is kept, for the lookup round that runs (see `notePeer` there).
  // They exist only after the await below; no lookup runs before that, so a connection before then needs no note.
  let notePeer = () => {}
  swarm.on('connection', (conn, peerInfo) => {
    if (ctx.life.closing) {
      conn.on('error', ignore)
      conn.destroy()
      return
    }
    if (hasLanPeer(conn.remotePublicKey)) {
      // The Home relay's connection names no topics itself: it takes over those that the swarm found the relay on.
      for (const home of homeConns) {
        if (b4a.equals(home.remotePublicKey, conn.remotePublicKey))
          ctx.replication.grantTopicsOnConn(home, peerInfo?.topics || [])
      }
      conn.destroy()
      return
    }
    trackConn(conn, isPrivate ? traffic.private : traffic.public, peerInfo)
    notePeer(conn, peerInfo)
    conn.once('close', () => notePeer(conn, peerInfo))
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
  let lan = null
  const topics = await createNetworkTopics(ctx, {
    swarm,
    isPrivate,
    getLan: () => lan,
    contentBucketTopic
  })
  notePeer = topics.notePeer

  let refreshTimer = null

  async function setLan(factory) {
    const previous = lan
    lan = null
    await previous?.destroy()
    if (!factory || ctx.life.closing || isPrivate) return
    const next = factory(swarm.keyPair)
    next.on('connection', (conn, info) => {
      if (ctx.life.closing) {
        conn.on('error', ignore)
        conn.destroy()
        return
      }
      if (
        allowedSet &&
        conn.remotePublicKey &&
        !allowedSet.has(b4a.toString(conn.remotePublicKey, 'hex'))
      ) {
        conn.destroy()
        return
      }
      lanPeers.add(conn)
      conn.once('close', () => lanPeers.delete(conn))
      const topics = [...info.topics]
      if (info.home) {
        homeConns.add(conn)
        conn.once('close', () => homeConns.delete(conn))
        // With SEARCH_TOPIC alone, replication keeps the connection to search answers.
        topics.push(SEARCH_TOPIC)
      }
      if (conn.remotePublicKey) {
        for (const sc of swarm.connections) {
          if (
            !sc.destroyed &&
            sc.remotePublicKey &&
            b4a.equals(sc.remotePublicKey, conn.remotePublicKey)
          ) {
            if (info.home) topics.push(...(peerInfos.get(sc)?.topics || []))
            sc.destroy()
          }
        }
      }
      trackConn(conn, traffic.lan, { ...info, topics })
    })
    next.on('peer-topic', (conn, topic) => {
      ctx.replication.grantTopicsOnConn(conn, [topic])
    })
    topics.attachLan(next)
    try {
      await next.ready()
    } catch (err) {
      await next.destroy()
      throw err
    }
    if (ctx.life.closing) {
      await next.destroy()
      return
    }
    topics.joinLan(next)
    lan = next
  }

  // Dials the Home relay once at its LAN endpoint. `topics` are those of the channels that the relay carries; the
  // connection serves the ones that this node has joined.
  function dialHome(keyHex, { host, port, topics }) {
    if (!lan || ctx.life.closing) return Promise.resolve(null)
    return lan.dialOnce(b4a.from(keyHex, 'hex'), host, port, topics)
  }

  // Closes the connection if `dialHome` opened it: one that LAN discovery made stays.
  function closeHomeRelay(conn) {
    if (homeConns.has(conn)) conn.destroy()
  }

  async function initLan(createLan) {
    if (isPrivate) {
      refreshTimer = setInterval(() => {
        if (ctx.life.closing || swarm.connections.size >= 16) return
        for (const d of topics.api.discoveries.values()) d.refresh().catch(() => {})
      }, 20_000)
      refreshTimer?.unref?.()
      ctx.undo.push(() => clearInterval(refreshTimer))
      swarm.listen().catch(() => {})
    }
    await setLan(createLan).catch((err) =>
      console.error('LAN discovery did not start: ' + (err?.message || err))
    )
    ctx.undo.push(() => lan?.destroy())
  }

  let inflightRange = [12, 32]
  if (ctx.storage.isMobileWorklet) inflightRange = [6, 8]
  else if (isWorklet) inflightRange = [16, 48]
  function recommendedInflightRange(tier) {
    if (ctx.storage.isMobileWorklet) return [6, 8]
    if (swarm.recommendedInflightRange) return swarm.recommendedInflightRange(tier)
    if (isWorklet) return [16, 48]
    if (tier === 'seeder') return [16, 48]
    if (tier === 'peer') return [12, 32]
    return [8, 24]
  }
  async function close() {
    clearInterval(refreshTimer)
    refreshTimer = null
    clearInterval(topics.api.rotateTimer)
    await lan?.destroy()
    lan = null
    await destroySwarm()
  }

  // Bytes per route (live connections plus closed ones), whole-node totals, and rates; rates move at most every 500 ms.
  function sample() {
    let rttSum = 0,
      rttCount = 0,
      retransmits = 0,
      contributingPeers = 0
    const now = Date.now(),
      dt = now - prevAt
    function measure(path, connections) {
      let rxBytes = path.closedRx,
        txBytes = path.closedTx
      if (connections)
        for (const c of connections) {
          const crx = c.rawBytesRead || c.rawStream?.bytesReceived || 0
          if (crx > 0) contributingPeers++
          rxBytes += crx
          txBytes += c.rawBytesWritten || c.rawStream?.bytesTransmitted || 0
          const r = c.rawStream
          if (r?.rtt > 0) {
            rttSum += r.rtt
            rttCount++
          }
          if (r?.retransmits > 0) retransmits += r.retransmits
        }
      if (dt >= 500) {
        path.downBps = Math.max(0, Math.round(((rxBytes - path.prevRx) * 1000) / dt))
        path.upBps = Math.max(0, Math.round(((txBytes - path.prevTx) * 1000) / dt))
        path.prevRx = rxBytes
        path.prevTx = txBytes
      }
      return {
        peers: connections?.size || 0,
        rxBytes,
        txBytes,
        downBps: path.downBps,
        upBps: path.upBps
      }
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
      prevRx = rxBytes
      prevTx = txBytes
      prevAt = now
    }
    return {
      routes,
      rxBytes,
      txBytes,
      downBps,
      upBps,
      contributingPeers,
      rtt: rttCount ? Math.round(rttSum / rttCount) : 0,
      retransmits
    }
  }

  function setAllowedPeers(keys) {
    allowedSet =
      Array.isArray(keys) && keys.length ? new Set(keys.map((k) => String(k).toLowerCase())) : null
    if (swarm.peers) {
      for (const [hex, peerInfo] of swarm.peers) {
        if (!allowedSet || allowedSet.has(hex)) peerInfo.ban?.(false)
      }
    }
    if (allowedSet) {
      for (const conn of [...peerConns]) {
        if (conn.remotePublicKey && !allowedSet.has(b4a.toString(conn.remotePublicKey, 'hex')))
          conn.destroy()
      }
    }
  }

  return {
    swarm,
    destroySwarm,
    close,
    flushDhtCache,
    isPrivate: () => isPrivate,
    prefersLanWait: () => !isPrivate && Boolean(lan),
    supportsTopicDiscovery: () => Boolean(swarm.supportsTopicDiscovery?.() ?? true),
    recommendedInflightRange,
    ...topics.api,
    get lan() {
      return lan
    },
    hasLanPeer,
    lanPeers,
    peerConns,
    connListeners,
    sample,
    get refreshTimer() {
      return refreshTimer
    },
    setLan,
    initLan,
    dialHome,
    homeRelay: { connect: (relay) => connectHomeRelay(ctx, relay), close: closeHomeRelay },
    setAllowedPeers,
    inflightRange: () => inflightRange,
    setInflightRange: (r) => {
      inflightRange = r
    },
    get downBps() {
      return downBps
    },
    get upBps() {
      return upBps
    }
  }
}
