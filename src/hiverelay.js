import { logger } from '#logger'
// Supplemental HiveRelay seeder bridge for PearTube (compatible with p2p-hiverelay v0.24.x & v0.26.x):
//   1. Operator / loopback HTTP relays (`PEARTUBE_HIVERELAYS=http://host:9100=TOKEN`): resolves relay pubkey,
//      dials directly via Hyperswarm, and pins channel + 512 KiB Hyperblobs cores via `POST /seed-core`.
//   2. Unauthenticated / open / allowlisted relays (`hiverelay-discovery-v1` DHT + public URLs without API key):
//      maintains a tiny wire-exact 2-core Hyperdrive v11/v13 beacon and broadcasts `hiverelay.seed-request.v3`
//      over the `hiverelay-seed` Protomux channel so existing HiveRelays swallow every PearTube core raw.
import { createHash } from 'node:crypto'
import sodium from 'sodium-native'
import b4a from 'b4a'
import * as peerRefs from './node/peer-refs.js'
import { onChannelReady } from './on-channel-ready.js'
import { parseHiverelayConfig, requestJson } from './hiverelay-http.js'
import {
  createSeedTransport,
  isZeroBuf,
  P2P_PAGE_SIZE,
  blake2bTopic,
  encodeHyperdriveHeader,
  encodeHyperdriveSingleRootNode,
  computeBoundBytes,
  signSeedRequest
} from './hiverelay-wire.js'

const logCloseError = (err) => logger.debug('HiveRelay close failed:', err?.message || err)
const HEX64 = /^[0-9a-f]{64}$/i
const DISCOVERY_EPOCH_MS = 60 * 60 * 1000
const P2P_PAGE_INTERVAL_MS = 750
const RELAY_DISCOVERY_TOPIC = blake2bTopic('hiverelay-discovery-v1')

export function createHiverelaySeeder({
  node,
  relays = [],
  apiKey = null,
  discover = false,
  replicas = 3,
  ttlDays = 30,
  includeCached = false,
  // The relay's traffic gate (src/traffic.js): HiveRelay connections are bulk, paced while people watch.
  traffic,
  // A relay opens `hiverelay-seed` on every connection from the start. A viewer app passes false: a relay marks the
  // peers it shares that channel with bulk, and the app opens it only once it recruits HiveRelays itself.
  wireAtStart = true,
  onchange = null
}) {
  const parsed = parseHiverelayConfig(relays, apiKey, discover)
  const targets = [...parsed.targets]
  let dhtDiscover = parsed.discover
  const enabled = () => !node.privateRouting && (targets.length > 0 || dhtDiscover)

  // Dedicated domain-separated Ed25519 publisher keypair so Blindspark allowlists never touch raw channel keys.
  // Cache before relock wipes the writer secret, even if nobody has asked for status yet.
  let publisherKeyPair = null
  let publisherPubkeyHex = ''
  function resolvePublisherKey() {
    if (publisherKeyPair) return publisherKeyPair
    const local = node.channel?.local
    if (!local) return null
    const secret = local.keyPair?.secretKey || node.store.primaryKey
    if (isZeroBuf(secret)) return null
    const seedMaterial = createHash('sha256')
      .update('peartube/hiverelay-publisher/v1')
      .update(secret)
      .digest()
    const publicKey = b4a.alloc(32)
    const secretKey = b4a.alloc(64)
    sodium.crypto_sign_seed_keypair(publicKey, secretKey, seedMaterial)
    publisherKeyPair = { publicKey, secretKey }
    publisherPubkeyHex = b4a.toString(publicKey, 'hex')
    return publisherKeyPair
  }

  let closed = false
  let activeRun = null
  let syncRerun = false
  let detachConnections = null
  let discoveryHandle = null
  const epochHandles = new Map()
  let epochTimer = null
  const joinedPeers = new Set()
  const httpPinned = new Map() // `${url}|${coreKey}` -> { boundBytes, length, at }
  // Relays whose `/seed-core` answered 401 or 403: the key is wrong, so it is not sent again until a forced run. A new
  // key takes a restart, which builds a new seeder.
  const httpRefused = new Set()
  const urlPubkeys = new Map() // url -> relayPubkeyHex
  let p2pCursor = 0
  let lastP2PPageAt = 0
  let beaconBlobs = null
  const beaconDbs = new Map() // coreKeyHex -> { key, discKey, byteLength, lastLen }
  const beaconAppToCore = new Map() // beaconAppKeyHex -> coreKeyHex
  const transport = createSeedTransport({
    node,
    traffic,
    urlPubkeys,
    beaconAppToCore,
    onchange,
    isClosed: () => closed
  })
  const { seedChannels, acceptedP2P, deniedP2P, attachConnection, sendOffers } = transport
  const cancelPublisher = onChannelReady(node, () => Boolean(resolvePublisherKey()))

  function syncEpochTopics() {
    if (closed || !dhtDiscover || node.privateRouting) return
    const bucket = Math.floor(Date.now() / DISCOVERY_EPOCH_MS)
    const wanted = new Map()
    for (const b of [bucket, bucket + 1]) {
      const t = blake2bTopic('hiverelay-discovery-v1-epoch-' + b)
      wanted.set(b4a.toString(t, 'hex'), t)
    }
    for (const [hex, h] of epochHandles) {
      if (!wanted.has(hex)) {
        epochHandles.delete(hex)
        h?.destroy?.().catch?.(logCloseError)
      }
    }
    for (const [hex, t] of wanted) {
      if (!epochHandles.has(hex))
        epochHandles.set(hex, node.swarm.join(t, { server: false, client: true }))
    }
  }

  function ensureSwarmWiring() {
    if (closed || node.privateRouting) return
    if (!detachConnections) {
      detachConnections = node.onConnection(attachConnection)
      for (const conn of node.peerConnections()) attachConnection(conn)
    }
    if (dhtDiscover && !discoveryHandle) {
      discoveryHandle = node.swarm.join(RELAY_DISCOVERY_TOPIC, { server: false, client: true })
      syncEpochTopics()
      epochTimer = setInterval(syncEpochTopics, 30 * 60_000)
      epochTimer.unref?.()
    }
  }

  async function ensureCoreBeacon(core) {
    if (!beaconBlobs) {
      beaconBlobs = node.store.get({ name: 'hiverelay-beacon-blobs' })
      await beaconBlobs.ready()
      node.swarm.join(beaconBlobs.discoveryKey, { server: true, client: true })
    }
    let entry = beaconDbs.get(core.key)
    if (entry && entry.lastLen === core.length) return entry
    const db = node.store.get({ name: `hiverelay-beacon-${core.key.slice(0, 16)}` })
    await db.ready()
    try {
      if (db.length === 0) {
        await db.append(encodeHyperdriveHeader(beaconBlobs.key))
      }
      if (!entry) {
        entry = {
          key: b4a.from(db.key),
          discKey: b4a.from(db.discoveryKey),
          byteLength: db.byteLength,
          lastLen: -1,
          session: null
        }
        beaconDbs.set(core.key, entry)
        beaconAppToCore.set(b4a.toString(entry.key, 'hex'), core.key)
      }
      const manifestBytes = b4a.from(
        JSON.stringify({
          name: `PearTube ${core.kind === 'channel' ? 'Channel' : 'Blob'} Core`,
          version: '1.0.0',
          description: 'PearTube supplemental Hypercore pin',
          entry: '/manifest.json',
          categories: ['media'],
          privacyTier: 'public',
          channel: node.status().channel,
          core: core.key,
          kind: core.kind
        })
      )
      const blockOffset = beaconBlobs.length
      const byteOffset = beaconBlobs.byteLength
      await beaconBlobs.append(manifestBytes)
      const blobId = {
        blockOffset,
        blockLength: 1,
        byteOffset,
        byteLength: manifestBytes.byteLength
      }
      await db.append(encodeHyperdriveSingleRootNode(db.length, '/manifest.json', blobId))
      entry.byteLength = db.byteLength
      entry.lastLen = core.length
      return entry
    } finally {
      await db.close().catch(logCloseError)
    }
  }

  async function ensureRelayConnected(url) {
    let pubkey = urlPubkeys.get(url) || null
    if (!pubkey) {
      for (const suffix of ['/.well-known/hiverelay.json', '/api/capabilities', '/status']) {
        const res = await requestJson(`${url}${suffix}`, { timeoutMs: 5000 }).catch(() => null)
        const candidate = res?.data?.pubkey || res?.data?.relayPubkey || res?.data?.publicKey
        if (typeof candidate === 'string' && HEX64.test(candidate)) {
          pubkey = candidate.toLowerCase()
          urlPubkeys.set(url, pubkey)
          break
        }
      }
    }
    if (!pubkey) return null
    if (!joinedPeers.has(pubkey)) {
      joinedPeers.add(pubkey)
      peerRefs.joinPeer(node.swarm, 'relay', pubkey)
    }
    const hasPeer = () =>
      [...node.peerConnections()].some(
        (conn) =>
          !conn.destroyed &&
          conn.remotePublicKey &&
          b4a.toString(conn.remotePublicKey, 'hex') === pubkey
      )
    const started = Date.now()
    let nextRejoin = started + 10_000
    while (!closed && !hasPeer() && Date.now() - started < 45_000) {
      if (Date.now() >= nextRejoin) {
        peerRefs.leavePeer(node.swarm, 'relay', pubkey)
        peerRefs.joinPeer(node.swarm, 'relay', pubkey)
        nextRejoin = Date.now() + 10_000
      }
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    for (const conn of node.peerConnections()) {
      if (conn.remotePublicKey && b4a.toString(conn.remotePublicKey, 'hex') === pubkey)
        traffic.markBulk(conn)
    }
    return pubkey
  }

  async function syncOnce({
    force = false,
    relays: extraRelays = null,
    discover: extraDiscover = null
  } = {}) {
    if (closed || node.privateRouting) {
      return { skipped: true, reason: node.privateRouting ? 'private_routing_enabled' : 'closed' }
    }
    if (extraRelays) {
      const added = parseHiverelayConfig(extraRelays, apiKey, false)
      for (const t of added.targets) {
        if (!targets.some((existing) => existing.url === t.url)) targets.push(t)
      }
      if (added.discover) dhtDiscover = true
    }
    if (extraDiscover === true) dhtDiscover = true
    if (!enabled()) return { skipped: true, reason: 'no_hiverelays_configured' }

    ensureSwarmWiring()
    const cores = node.seedableCores({ includeCached })
    if (cores.length === 0) {
      return { cores: 0, httpPinned: 0, p2pBroadcasts: 0, p2pAccepted: acceptedP2P.size }
    }

    let httpPinnedCount = 0
    let needP2PFallback = dhtDiscover
    const httpErrors = []

    for (const target of targets) {
      if (closed) break
      await ensureRelayConnected(target.url)
      if (force) httpRefused.delete(target.url)
      if (httpRefused.has(target.url)) {
        needP2PFallback = true
        continue
      }
      let unauthorized = false
      for (const core of cores) {
        const pinKey = `${target.url}|${core.key}`
        const prev = httpPinned.get(pinKey)
        const boundBytes = computeBoundBytes(core.byteLength)
        if (!force && prev && prev.boundBytes >= Math.ceil(core.byteLength * 1.1)) {
          httpPinnedCount++
          continue
        }
        const headers = target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}
        const res = await requestJson(`${target.url}/seed-core`, {
          method: 'POST',
          headers,
          body: { coreKey: core.key, maxStorageBytes: boundBytes },
          timeoutMs: 15_000
        }).catch((err) => ({ status: 0, error: err.message }))
        if (res.status === 200 && res.data?.ok) {
          httpPinned.set(pinKey, { boundBytes, length: core.length, at: Date.now() })
          httpPinnedCount++
        } else if (res.status === 401 || res.status === 403) {
          unauthorized = true
          httpRefused.add(target.url)
          onchange?.()
          break
        } else {
          httpErrors.push({
            url: target.url,
            core: core.key,
            error: res.data?.error || res.error || `HTTP ${res.status}`
          })
        }
      }
      if (unauthorized) needP2PFallback = true
    }

    let p2pBroadcasts = 0
    if (needP2PFallback && !closed) {
      const sinceLast = Date.now() - lastP2PPageAt
      if (lastP2PPageAt > 0 && sinceLast < P2P_PAGE_INTERVAL_MS) {
        await new Promise((resolve) => setTimeout(resolve, P2P_PAGE_INTERVAL_MS - sinceLast))
        if (closed) return { skipped: true, reason: 'closed' }
      }
      const targetReplicas = Math.max(1, Math.min(32, Number(replicas) || 3))
      const countAccepted = (keyHex) => {
        let n = 0
        for (const r of acceptedP2P.values()) if (r.cores.has(keyHex)) n++
        return n
      }
      const ordered = [...cores].sort((a, b) => {
        if ((a.kind === 'channel') !== (b.kind === 'channel')) return a.kind === 'channel' ? -1 : 1
        return (a.byteLength || 0) - (b.byteLength || 0)
      })
      const channelList = ordered.filter((c) => c.kind === 'channel')
      const blobPool = ordered.filter((c) => c.kind !== 'channel')
      const unseeded = blobPool.filter((c) => countAccepted(c.key) < targetReplicas)
      const activePool = unseeded.length > 0 ? unseeded : blobPool
      const head = channelList.filter((c) => force || countAccepted(c.key) < targetReplicas)
      const budget = Math.max(1, P2P_PAGE_SIZE - head.length)
      const page = [...head]
      if (activePool.length > 0) {
        const start = p2pCursor % activePool.length
        const take = Math.min(budget, activePool.length)
        for (let i = 0; i < take; i++) page.push(activePool[(start + i) % activePool.length])
        p2pCursor = (start + take) % activePool.length
      }
      // Only the beacons of the page on offer stay on the DHT. Every beacon ever offered used to keep its topic: one
      // announce per stored core for as long as the relay ran. A HiveRelay that accepts a core is already connected,
      // and Corestore serves it the beacon over that connection.
      const offered = new Set(page.map((core) => core.key))
      for (const [coreKey, entry] of beaconDbs) {
        if (offered.has(coreKey) || !entry.session) continue
        entry.session.destroy().catch(logCloseError)
        entry.session = null
      }
      const pubKey = resolvePublisherKey()
      const offers = []
      if (pubKey) {
        for (const core of page) {
          const drive = await ensureCoreBeacon(core)
          if (!drive.session)
            drive.session = node.swarm.join(drive.discKey, { server: true, client: true })
          const req = {
            appKey: drive.key,
            discoveryKeys: [b4a.from(core.key, 'hex')],
            replicationFactor: targetReplicas,
            geoPreference: '[]',
            maxStorageBytes: computeBoundBytes(
              (core.byteLength || 0) + drive.byteLength + beaconBlobs.byteLength
            ),
            bountyRate: 0,
            ttlSeconds: Math.max(1, Number(ttlDays) || 30) * 86_400,
            publisherPubkey: pubKey.publicKey,
            publisherSignature: b4a.alloc(64),
            revocable: 1,
            unseedFreezeMs: 0,
            durability: 0
          }
          req.publisherSignature = signSeedRequest(req, pubKey)
          offers.push({ coreKey: core.key, req })
        }
      }
      transport.setOffers(offers)

      if (seedChannels.size === 0 && dhtDiscover) {
        const waitEnd = Date.now() + 3000
        while (!closed && seedChannels.size === 0 && Date.now() < waitEnd) {
          await new Promise((resolve) => setTimeout(resolve, 150))
        }
      }
      lastP2PPageAt = Date.now()
      for (const [remoteHex, peer] of seedChannels) {
        if (peer.channel.opened && peer.sendMsg) {
          const peerDelta = Date.now() - (peer.lastSentAt || 0)
          if (peer.lastSentAt > 0 && peerDelta < P2P_PAGE_INTERVAL_MS) {
            await new Promise((resolve) => setTimeout(resolve, P2P_PAGE_INTERVAL_MS - peerDelta))
          }
          peer.lastSentAt = Date.now()
          p2pBroadcasts += sendOffers(remoteHex, peer.sendMsg, offers)
        }
      }
    }

    return {
      cores: cores.length,
      coreKeys: cores.map((item) => item.key),
      httpRelays: targets.length,
      httpPinned: httpPinnedCount,
      httpErrors,
      p2pPeers: seedChannels.size,
      p2pBroadcasts,
      p2pAccepted: acceptedP2P.size,
      p2pDenied: deniedP2P.size
    }
  }

  function run(payload = {}) {
    if (activeRun) {
      syncRerun = true
      return activeRun
    }
    activeRun = (async () => {
      try {
        let res
        do {
          syncRerun = false
          res = await syncOnce(payload)
        } while (syncRerun && !closed && !payload?.once)
        return res
      } finally {
        activeRun = null
      }
    })()
    return activeRun
  }

  function info() {
    resolvePublisherKey()
    return {
      enabled: enabled(),
      discover: dhtDiscover,
      publisherPubkey: publisherPubkeyHex,
      beaconDriveKey: beaconDbs.size
        ? b4a.toString(beaconDbs.values().next().value.key, 'hex')
        : null,
      httpPinnedCores: httpPinned.size,
      // Public status: scheme, host and path only, never credentials or a query string.
      configuredRelays: targets.map((t) => ({
        url: ((u) => u.protocol + '//' + u.host + u.pathname.replace(/\/+$/, ''))(new URL(t.url)),
        hasApiKey: Boolean(t.apiKey),
        pubkey: urlPubkeys.get(t.url) || null,
        refused: httpRefused.has(t.url)
      })),
      ...traffic.info(),
      p2pAcceptedRelays: [...acceptedP2P.entries()].map(([pubkey, { cores: _c, ...v }]) => ({
        pubkey,
        ...v
      })),
      p2pDeniedRelays: [
        ...new Map([...deniedP2P.values()].map(({ core: _c, ...v }) => [v.pubkey, v])).values()
      ]
    }
  }

  async function stop() {
    closed = true
    cancelPublisher?.()
    clearInterval(epochTimer)
    epochTimer = null
    detachConnections?.()
    detachConnections = null
    for (const pubkey of joinedPeers) peerRefs.leavePeer(node.swarm, 'relay', pubkey)
    joinedPeers.clear()
    // Shutdown path: start the public leave/destroy calls but don't wait on DHT unannounces;
    // the node's swarm.destroy({ force: true }) right after ends them.
    for (const [, h] of epochHandles) h?.destroy?.().catch?.(logCloseError)
    epochHandles.clear()
    if (discoveryHandle) {
      discoveryHandle.destroy?.().catch?.(logCloseError)
      discoveryHandle = null
    }
    for (const peer of seedChannels.values()) {
      try {
        peer.channel.close()
      } catch (err) {
        logCloseError(err)
      }
    }
    seedChannels.clear()
    for (const { session } of beaconDbs.values()) session?.destroy().catch(logCloseError)
    beaconDbs.clear()
    beaconAppToCore.clear()
    if (beaconBlobs) {
      node.swarm.leave(beaconBlobs.discoveryKey).catch(logCloseError)
      await beaconBlobs.close().catch(logCloseError)
      beaconBlobs = null
    }
  }

  // Wire every relay, not only recruiting ones: HiveRelays pull replicated channels from any seeder, and the
  // busy signal must reach replicas even when the bulk cap is off.
  if (wireAtStart) ensureSwarmWiring()

  return {
    name: 'hiverelay-seed',
    description:
      'Recruits existing HiveRelays (HTTP /seed-core + P2P hiverelay-seed DHT) as supplemental seeders for public channels & 512 KiB blobs',
    enabled,
    run,
    poll: () => (enabled() && !activeRun ? run({ once: true }) : null),
    stop,
    info
  }
}

// Wire formats: the Rust port generates its fixtures from these.
export {
  SEED_HANDSHAKE,
  seedRequestEncoding,
  seedAcceptEncoding,
  unseedRequestEncoding,
  seedDenyEncoding,
  signSeedRequest,
  computeBoundBytes,
  blake2bTopic,
  encodeHyperdriveHeader,
  encodeHyperdriveSingleRootNode
} from './hiverelay-wire.js'
