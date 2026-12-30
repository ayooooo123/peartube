import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { HEX64, str } from '../protocol.js'
import { topicToken } from '../lan.js'
import { logger } from '#logger'

function topicError(err) {
  logger.debug('Discovery topic update failed:', err?.code || err?.name)
}

// How many videos a node announces at once, and how often one past that cap gets its turn on the DHT.
const MAX_ANNOUNCED = 48
const ANNOUNCE_ROTATE_MS = 20_000
// Titles looked up at once: the one playing and the last few opened.
const MAX_LOOKUPS = 4
// How long a lookup without an answer counts as running. A DHT query or a swarm flush can hang offline.
const LOOKUP_MS = 15_000
// Ephemeral watch-link source swarms and opt-in coarse 256-bucket content topics.
const MAX_EPHEMERAL_SOURCES = 4
const MAX_CONTENT_BUCKETS = 16

export function scopeOfOverlayId(id) {
  if (id.startsWith('source-swarm:')) return `channel:${id.slice(13)}`
  return id
}

export async function createNetworkTopics(ctx, { swarm, isPrivate, getLan, contentBucketTopic }) {
  const { announceCache = false } = ctx.opts
  const discoveries = new Map()
  const lanTopics = new Map()
  const lastOverlayRefresh = new Map()

  const overlayDiscKeys = new Map() // id -> discKey

  function joinOverlayTopic(id, keyBuf, discKey) {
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
    getLan()?.join(discKey)
  }

  // Trigger an immediate upstream Hyperswarm discovery refresh on a joined topic (rate-limited per topic) so
  // playback on a cold or stale client discovers a restarted or NAT-rebound relay without waiting 10 minutes.
  function refreshOverlayTopic(id, { minIntervalMs = 5_000 } = {}) {
    const disc = !ctx.life.closing && !ctx.life.suspended ? discoveries.get(id) : null
    const now = Date.now()
    if (!disc?.refresh || now - (lastOverlayRefresh.get(id) || 0) < minIntervalMs) return false
    lastOverlayRefresh.set(id, now)
    disc.refresh().catch(topicError)
    if (!isPrivate && lanTopics.get(id)) getLan()?.join(lanTopics.get(id))
    return true
  }

  const refreshAllOverlayTopics = (opts) =>
    [...discoveries.keys()].filter((id) => refreshOverlayTopic(id, opts)).length

  // A topic only this LAN hears: the peers on it connect to each other here, and it is never announced on the DHT.
  function joinLanTopic(id, topic) {
    if (isPrivate || lanTopics.has(id)) return
    lanTopics.set(id, topic)
    getLan()?.join(topic)
  }

  // Drops one hold on a LAN-only topic; the LAN leaves the topic once its last hold goes.
  function leaveLanTopic(id) {
    const topic = lanTopics.get(id)
    if (!topic) return
    lanTopics.delete(id)
    if (![...lanTopics.values()].some((held) => b4a.equals(held, topic))) getLan()?.leave?.(topic)
  }

  // Two holds can share one topic: a followed channel and a watch link to it. Leaving one ends only that hold, and
  // the topic leaves the DHT and the LAN with its last hold.
  const ephemeralSources = new Set() // keyHex, LRU-ordered (oldest first)

  async function leaveOverlayTopic(id) {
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
      if (![...lanTopics.values()].some((held) => b4a.equals(held, discKey)))
        getLan()?.leave?.(discKey)
    }
    if (typeof swarm.leaveSource === 'function') await swarm.leaveSource(id).catch(topicError)
    else if (disc) await disc.destroy().catch(topicError)
  }

  // Joins a channel's swarm ephemerally for a watch link on both public Hyperswarm and 2-hop privateRouting,
  // capped at 4 holds. Eviction drops only `source-swarm:` and never touches a followed `channel:` topic.
  function joinEphemeralSource(sourceKeyHex) {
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
      leaveOverlayTopic(`source-swarm:${oldest}`).catch(topicError)
    }
    return true
  }

  async function leaveEphemeralSource(sourceKeyHex) {
    if (typeof sourceKeyHex !== 'string') return false
    const keyHex = sourceKeyHex.trim().toLowerCase()
    if (!ephemeralSources.delete(keyHex)) return false
    await leaveOverlayTopic(`source-swarm:${keyHex}`)
    return true
  }

  // Opt-in coarse 256-bucket content swarming (`00`..`ff`), capped and strictly disabled under privateRouting.
  const contentBuckets = new Map() // prefix2 -> { prefix, topic, server, client, session }

  function dropBucket(prefix) {
    const held = contentBuckets.get(prefix)
    if (!held) return false
    contentBuckets.delete(prefix)
    ctx.replication.unregisterTopic(held.topic, `bucket:${prefix}`)
    held.session.destroy().catch(topicError)
    getLan()?.leave?.(held.topic)
    return true
  }

  function joinContentBucket(sha256Hex, { server = false, client = true } = {}) {
    if (
      isPrivate ||
      ctx.life.closing ||
      typeof sha256Hex !== 'string' ||
      !HEX64.test(sha256Hex.toLowerCase())
    )
      return null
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
        existing.session
          .refresh({ server: existing.server, client: existing.client })
          .catch(topicError)
      }
      return existing
    }
    if (contentBuckets.size >= MAX_CONTENT_BUCKETS) dropBucket(contentBuckets.keys().next().value)
    const topic = contentBucketTopic(sha256Hex)
    ctx.replication.registerTopic(topic, `bucket:${prefix}`)
    getLan()?.join(topic)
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

  function leaveContentBucket(sha256OrPrefix) {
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
  // Whether a lookup for this blob runs now. Reads during playback start round after round, so the limit runs from
  // the first round that is still unanswered, not from the latest. A caller that sees a lookup run is told when it
  // ends: no other event reports a lookup that found no peer.
  function isLookingUp(hex) {
    const held = lookups.get(hex)
    if (!held?.searching || swarm.suspended || ctx.life.suspended) return false
    held.reported = true
    return true
  }
  function startSearch(held, startedAt) {
    if (held.unanswered) return
    held.unanswered = true
    // Hyperswarm also asks by itself every ten minutes. A later round joins such a query, whose start is not known.
    // The field that shows it is private: without it, no start is known.
    const running = held.session.discovery?._currentRefresh
    held.startedAt = running === undefined || (running && held.round > 1) ? 0 : startedAt
    held.searching = true
    held.searchTimer = setTimeout(() => endSearch(held), LOOKUP_MS)
    held.searchTimer.unref?.()
  }
  // A suspend aborts the queries, and the time limit can pass while the node sleeps. After a resume, the next round
  // is a new search with its own limit.
  function endSearches() {
    for (const held of lookups.values()) {
      held.unanswered = false
      endSearch(held)
    }
  }
  function endSearch(held) {
    if (!held.searching) return
    clearTimeout(held.searchTimer)
    held.searching = false
    if (!held.reported) return
    held.reported = false
    if (!ctx.life.closing && ctx.opts.onchange) queueMicrotask(ctx.opts.onchange)
  }
  // A blob's discovery settles once the latest lookup round for its own topic finishes and the swarm flushes the
  // connections it found. The verdict holds only while every peer that the round found is still connected, also a
  // peer that left before the flush ended: a seeder that left makes the verdict stale until a later round settles
  // again. The seeder count is not known yet either: each found peer must still open the core and send its ranges
  // (`rangesKnown` in blobs.js checks that against `discoveredPeers`). Reading this never touches the DHT, and a
  // catalog listing never writes it.
  function isDiscoverySettled(hex) {
    const held = lookups.get(hex)
    if (held?.settled !== true) return false
    const connected = new Set(discoveredPeers(hex).map(keyHex))
    return held.found.every((key) => connected.has(key))
  }
  // When the oldest query behind the latest round started, or 0 when that is not known or the round proves nothing.
  const lookupStartedAt = (hex) => lookups.get(hex)?.startedAt || 0
  // The connected peers that the swarm found on this blob's topic. Hyperswarm records every topic it found a
  // peer on.
  function discoveredPeers(hex) {
    const held = lookups.get(hex)
    if (!held) return []
    const found = []
    for (const conn of swarm.connections) {
      const info = swarm.peers.get(b4a.toString(conn.remotePublicKey, 'hex'))
      if (info?.topics.some((t) => b4a.equals(t, held.topic))) found.push(conn.remotePublicKey)
    }
    return found
  }
  const keyHex = (key) => b4a.toString(key, 'hex')
  // A round counts every peer that is connected on its topic at any moment while it runs. Hyperswarm can add a
  // topic to the record of a peer that is already connected, so network.js notes each swarm connection that it
  // keeps when it connects and again when it disconnects.
  function notePeer(conn, info) {
    if (!info) return
    for (const held of lookups.values()) {
      if (held.seen && info.topics.some((t) => b4a.equals(t, held.topic)))
        held.seen.add(keyHex(conn.remotePublicKey))
    }
  }
  // One lookup round for a held topic; a round already in flight is joined, not repeated. Hyperswarm reports
  // a failed topic query as false (or a rejection when joined), and swarm.flush() resolves true anyway, so
  // only the topic's own result counts. A failed round proves nothing about the seeder count: the blob does not
  // settle until a later round for the same topic succeeds. A suspended swarm runs no query at all.
  // Each round clears the last verdict, and only the latest round may settle: an older round that finishes late
  // says nothing about the peers now.
  function lookupRound(hex, held, startedAt) {
    const round = (held.round || 0) + 1
    held.round = round
    held.settled = false
    held.seen = new Set(discoveredPeers(hex).map(keyHex))
    startSearch(held, startedAt)
    const latest = () => lookups.get(hex) === held && held.round === round
    const refreshed = held.session.refresh()
    // The query that this round started or joined. The field is private: without it, no answer is known.
    const query = held.session.discovery?._activeQuery
    refreshed
      .then(async (found) => {
        if (found === false || swarm.suspended || !latest()) return
        await swarm.flush()
        if (!latest()) return
        for (const key of discoveredPeers(hex)) held.seen.add(keyHex(key))
        held.found = [...held.seen]
        held.settled = true
        // A lookup that no DHT node answers also ends without an error, as on a network that blocks UDP. It says
        // nothing about who has the file, and neither does one where most nodes failed to answer. A swarm at its
        // connection limit ends the flush while found peers still wait in its queue or are being dialled: they may
        // have the file. The field with the running dials is private: without it, no answer is known.
        const dials = swarm._allConnections
        const connected = new Set(held.found)
        const untried = [...swarm.peers.values()].some(
          ({ queued, publicKey, topics }) =>
            (queued || dials?.has(publicKey)) &&
            !connected.has(keyHex(publicKey)) &&
            topics.some((t) => b4a.equals(t, held.topic))
        )
        if (!dials || untried || !(query?.successes > query?.errors)) held.startedAt = 0
      })
      .catch(topicError)
      .then(() => {
        if (held.round !== round) return
        held.unanswered = false
        endSearch(held)
      })
  }
  const usable = (hex) => !isPrivate && !ctx.life.closing && str(hex, HEX64)
  const holdsAll = (hex) => {
    const meta = ctx.blobs.cachedBlobs.get(hex)
    return Boolean(meta && meta.length > 0 && meta.blocks >= meta.length)
  }
  function dropTopic(map, hex) {
    const held = map.get(hex)
    if (!held) return
    map.delete(hex)
    if (map === lookups) {
      lastLookupRefresh.delete(hex)
      endSearch(held)
    }
    if (!announced.has(hex) && !lookups.has(hex)) {
      ctx.replication.unregisterTopic(held.topic, `watch:${hex}`)
    }
    held.session.destroy().catch(topicError)
    getLan()?.leave?.(held.topic)
  }
  function joinTopic(hex, opts) {
    const topic = hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex'))
    ctx.replication.registerTopic(topic, `watch:${hex}`)
    ctx.replication.registerDiscoveryKey(topic, `watch:${hex}`)
    getLan()?.join(topic)
    return { topic, session: swarm.join(topic, opts) }
  }
  // Asking again for a held topic only refreshes its place in line: a title being played is the last one dropped.
  function touch(map, hex) {
    const held = map.get(hex)
    if (!held) return false
    map.delete(hex)
    map.set(hex, held)
    return true
  }
  function announceContent(hex, evict = true) {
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
    if (looked) endSearch(looked)
    looked?.session.refresh({ server: true, client: false }).catch(topicError)
    announced.set(hex, looked || joinTopic(hex, { server: true, client: false }))
  }
  function lookupContent(hex) {
    if (!usable(hex) || announced.has(hex)) return
    const now = Date.now()
    if (touch(lookups, hex)) {
      if (now - (lastLookupRefresh.get(hex) || 0) >= 5_000) {
        lastLookupRefresh.set(hex, now)
        lookupRound(hex, lookups.get(hex), now)
      }
      return
    }
    if (lookups.size >= MAX_LOOKUPS) dropTopic(lookups, lookups.keys().next().value)
    lastLookupRefresh.set(hex, now)
    const held = joinTopic(hex, { server: false, client: true })
    lookups.set(hex, held)
    // The join above already started the first query, so its time is from before the join.
    lookupRound(hex, held, now)
  }
  // A title about to be read: find its peers, unless this node holds all of it.
  function wantContent(hex) {
    if (ctx.blobs.isOwnedBlob(hex) || (announceCache && holdsAll(hex))) announceContent(hex)
    else if (!holdsAll(hex)) lookupContent(hex)
  }
  function leaveContent(hex) {
    dropTopic(announced, hex)
    dropTopic(lookups, hex)
  }
  // A reader that looked a title up itself has finished with it: the lookup ends. What this node announces stays announced.
  const releaseContent = (hex) => dropTopic(lookups, hex)
  // A complete cached copy seen while the catalog is listed: a relay announces it when a slot is free.
  const offerCopy = (hex) => {
    if (announceCache) announceContent(hex, false)
  }
  const bootSlots = []
  for (const s of ctx.blobs.blobSlots) {
    if (s.core.length > 0 && (await s.core.count(0, s.core.length)) > 0) bootSlots.push(s.key)
  }
  // Content past the cap gets its turn slowly, one complete copy at a time. The status poll used to
  // join every cached core it walked, which churned the DHT and evicted whatever it happened to see.
  const rotateTimer = setInterval(() => {
    if (ctx.life.closing || ctx.life.suspended) return
    const candidates = []
    if (announceCache) {
      for (const [hex, core] of ctx.blobs.blobCores) {
        if (announced.has(hex) || ctx.blobs.isOwnedBlob(hex) || !core.opened || core.length === 0)
          continue
        ctx.blobs.ensureBlockCounter(core, hex)
        if (ctx.blobs.localBlocks(core) >= core.length) candidates.push(hex)
      }
      for (const hex of ctx.blobs.cachedBlobs.keys()) {
        if (
          !announced.has(hex) &&
          !ctx.blobs.blobCores.has(hex) &&
          !ctx.blobs.isOwnedBlob(hex) &&
          holdsAll(hex)
        )
          candidates.push(hex)
      }
    }
    for (const hex of ctx.blobs.ownedBlobs.keys()) if (!announced.has(hex)) candidates.push(hex)
    if (candidates.length > 0) announceContent(candidates[0])
  }, ANNOUNCE_ROTATE_MS)
  rotateTimer.unref?.()
  ctx.undo.push(() => clearInterval(rotateTimer))
  function syncDiscovery(findingPeersFn) {
    const done = findingPeersFn?.()
    if (!done) return
    const t = setTimeout(done, 3_000)
    t.unref?.()
    swarm
      .flush()
      .then(done, done)
      .finally(() => clearTimeout(t))
  }
  let started = false
  function start() {
    if (started || ctx.life.closing) return
    started = true
    for (const key of bootSlots) announceContent(key)
    for (const hex of ctx.blobs.ownedBlobs.keys()) {
      if (announced.size >= MAX_ANNOUNCED) break
      announceContent(hex)
    }
    if (ctx.channel.usePrimary()) {
      joinOverlayTopic(
        `channel:${ctx.channel.primaryKey}`,
        ctx.channel.channel.key,
        ctx.channel.channel.discoveryKey
      )
      syncDiscovery(() => ctx.channel.findingPeers())
      ctx.channel.channel
        .update()
        .then(() => (ctx.life.closing ? null : ctx.blobs.hydrateOwned()))
        .then(scheduleLanDrain)
        .catch(topicError)
    }
    // The LAN browses before the cache hydrates (src/index.js), so a first drain can find nothing held and stop.
    scheduleLanDrain()
  }

  // A LAN peer looks a file up that this node holds whole but does not announce (past MAX_ANNOUNCED, waiting for its
  // turn in the rotation): announce it now, so the peer finds this node on the LAN and the DHT. A LAN record does not
  // say whether a token is a lookup or an announce, so other relays' announces match too: these announces take their
  // own LAN_SLOTS, oldest out first, and at most one new file every LAN_GAP_MS, so they never churn the rotation.
  // Tokens seen in the gap wait in lanDemand, as mDNS may not repeat a record for a minute.
  const LAN_SLOTS = 8
  const LAN_GAP_MS = 5_000
  const LAN_DEMAND_MAX = 1024
  const LAN_DEMAND_TTL_MS = 5 * 60_000
  const lanAnnounced = new Set() // blobsHex announced for a LAN peer, oldest first
  const lanDemand = new Map() // LAN token -> when a peer last advertised it, oldest first
  let lastLanAnnounce = 0
  let lanTimer = null
  ctx.undo.push(() => clearTimeout(lanTimer))
  const lanTokens = new Map() // blobsHex -> its LAN token
  function lanToken(hex) {
    let tok = lanTokens.get(hex)
    if (!tok) {
      if (lanTokens.size >= 8192) lanTokens.clear()
      tok = topicToken(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')))
      lanTokens.set(hex, tok)
    }
    return tok
  }
  function lanWanted(wanted) {
    for (const hex of ctx.blobs.ownedBlobs.keys()) {
      if (!announced.has(hex) && wanted.has(lanToken(hex))) return hex
    }
    if (!announceCache) return null
    for (const hex of ctx.blobs.cachedBlobs.keys()) {
      if (!announced.has(hex) && wanted.has(lanToken(hex)) && holdsAll(hex)) return hex
    }
    return null
  }
  function onLanWants(tokens) {
    if (!Array.isArray(tokens) || ctx.life.closing) return
    const now = Date.now()
    for (const tok of tokens) {
      if (typeof tok !== 'string') continue
      lanDemand.delete(tok)
      lanDemand.set(tok, now)
    }
    while (lanDemand.size > LAN_DEMAND_MAX) lanDemand.delete(lanDemand.keys().next().value)
    scheduleLanDrain()
  }
  function scheduleLanDrain() {
    if (lanTimer || !lanDemand.size || ctx.life.closing) return
    lanTimer = setTimeout(drainLanDemand, Math.max(0, lastLanAnnounce + LAN_GAP_MS - Date.now()))
    lanTimer.unref?.()
  }
  // Announces one wanted file this node holds, then waits LAN_GAP_MS for the next. Nothing held: it stops until a
  // record brings new tokens.
  function drainLanDemand() {
    lanTimer = null
    if (ctx.life.closing || ctx.life.suspended) return
    const now = Date.now()
    for (const [tok, at] of lanDemand) {
      if (now - at <= LAN_DEMAND_TTL_MS) break
      lanDemand.delete(tok)
    }
    const hex = lanWanted(new Set(lanDemand.keys()))
    if (!hex) return
    lanDemand.delete(lanToken(hex))
    lastLanAnnounce = now
    for (const old of lanAnnounced) {
      if (!announced.has(old)) lanAnnounced.delete(old)
    }
    if (lanAnnounced.size >= LAN_SLOTS) {
      const oldest = lanAnnounced.values().next().value
      lanAnnounced.delete(oldest)
      dropTopic(announced, oldest)
    }
    // The slot freed above, or the least recently served title when the pool is not full yet.
    announceContent(hex)
    if (announced.has(hex)) lanAnnounced.add(hex)
    scheduleLanDrain()
  }

  // Before the LAN starts browsing: the first records arrive while it opens.
  function attachLan(next) {
    next.on('remote-tokens', onLanWants)
  }

  function joinLan(next) {
    for (const discKey of lanTopics.values()) next.join(discKey)
    for (const held of [...announced.values(), ...lookups.values(), ...contentBuckets.values()])
      next.join(held.topic)
  }
  return {
    attachLan,
    joinLan,
    notePeer,
    api: {
      syncDiscovery,
      start,
      isStarted: () => started,
      isDiscoverySettled,
      isLookingUp,
      lookupStartedAt,
      endSearches,
      discoveredPeers,
      discoveries,
      joinOverlayTopic,
      refreshOverlayTopic,
      refreshAllOverlayTopics,
      leaveOverlayTopic,
      joinEphemeralSource,
      leaveEphemeralSource,
      joinContentBucket,
      leaveContentBucket,
      contentBuckets,
      announceContent,
      lookupContent,
      wantContent,
      leaveContent,
      releaseContent,
      offerCopy,
      joinLanTopic,
      leaveLanTopic,
      rotateTimer
    }
  }
}
