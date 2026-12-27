import b4a from 'b4a'
import { BLOB_BLOCK_SIZE, HEX64, str } from '../protocol.js'
import * as peerRefs from './peer-refs.js'

// How soon a holder that refused a cast's ask as busy is asked again, doubling up to the most. A relay counts searches
// in 10 s windows (src/search.js).
const ASK_RETRY_MS = 2000
const ASK_RETRY_MAX_MS = 30_000
// A holder still busy after this long is not asked again.
const ASK_RETRY_FOR_MS = 120_000
// After a cast stops, an outgoing connection to a holder it dialed that opens within this long is closed: leaving a
// peer cancels no dial already under way or queued. At most this many stopped holders are watched.
const LEFT_HOLDER_MS = 120_000
const MAX_LEFT_HOLDERS = 64
// Answers after which asking again cannot help: the peer does not serve search, or not to this node.
const FINAL_ASK_ERRORS = new Set(['off', 'bad query', 'This peer does not answer searches'])

export function createNodeRuntime(ctx) {
  // Holders a stopped cast dialed: peer hex -> until when. One listener serves them all, so a stop leaves no listener
  // behind, whether the peer is online or not.
  const leftHolders = new Map()
  ctx.net.connListeners.add((conn) => {
    if (!leftHolders.size || !conn.isInitiator || !conn.remotePublicKey) return
    const hex = b4a.toString(conn.remotePublicKey, 'hex')
    const until = leftHolders.get(hex)
    if (until === undefined) return
    leftHolders.delete(hex)
    if (until < Date.now() || ctx.net.swarm.peers?.get(hex)?.explicit) return
    if (ctx.replication.markStrictIfUnscoped(conn, 'search')) conn.destroy()
  })
  function leftHolder(hex) {
    const now = Date.now()
    for (const [k, until] of leftHolders) if (until < now) leftHolders.delete(k)
    leftHolders.delete(hex)
    leftHolders.set(hex, now + LEFT_HOLDER_MS)
    if (leftHolders.size > MAX_LEFT_HOLDERS) leftHolders.delete(leftHolders.keys().next().value)
  }

  // Tit-for-tat reciprocity: seeders holding cached/published blocks earn wider inflight windows than empty leechers.
  function applyReciprocity(seededBytes, txBytes, rxBytes, contributingPeers) {
    let tier = 'leecher'
    if (
      seededBytes > 0 &&
      (txBytes > 0 ||
        ctx.blobs.ownedBlobs.size > 0 ||
        ctx.blobs.blobSlots.some((s) => s.core.byteLength > 0) ||
        seededBytes >= BLOB_BLOCK_SIZE)
    ) {
      tier = 'seeder'
    } else if (seededBytes > 0 || contributingPeers > 0) {
      tier = 'peer'
    }
    // Mobile/TV BareKit worklets share Android's 256 KiB rmem_max UDP socket; never let background cores blast [16,48] retransmits over Wi-Fi.
    // Measured 2026-10-29: widening this to [24,64] made a 5 GHz phone worse (erratic 0.9-15.9 MB/s,
    // decoded fps 15.7 -> 11.5). Keep the small window until the socket buffers are tuned with evidence.
    const next = ctx.net.recommendedInflightRange(tier)
    const cur = ctx.net.inflightRange()
    if (cur[0] !== next[0] || cur[1] !== next[1]) ctx.net.setInflightRange(next)
    let ratio = 0
    if (rxBytes > 0) ratio = Math.round((txBytes / rxBytes) * 100) / 100
    else if (txBytes > 0) ratio = 1
    return { tier, seededBytes, contributingPeers, ratio, inflightMax: next[1] }
  }

  function status() {
    const { routes, rxBytes, txBytes, downBps, upBps, contributingPeers, rtt, retransmits } =
      ctx.net.sample()
    let inflightBlocks = 0
    for (const c of ctx.blobs.blobCores.values()) {
      // Display only: Hypercore has no public in-flight count, so read it off the documented `core.peers`.
      for (const p of c.peers) inflightBlocks += p.inflight || 0
    }
    const cachedBytes = ctx.blobs.cachedTotalBytes()
    let ownedVideoBytes = 0
    for (const v of ctx.blobs.ownedBlobs.values()) ownedVideoBytes += v.byteLength
    const blobBytes =
      ownedVideoBytes +
      ctx.blobs.blobSlots.reduce((sum, s) => {
        if (s.core.length === 0 || s.core.byteLength === 0) return sum
        ctx.blobs.ensureBlockCounter(s.core)
        const blocks = ctx.blobs.localBlocks(s.core)
        if (blocks <= 0) return sum
        return (
          sum +
          (blocks >= s.core.length
            ? s.core.byteLength
            : Math.round((blocks / s.core.length) * s.core.byteLength))
        )
      }, 0)
    const reciprocity = applyReciprocity(
      blobBytes + cachedBytes,
      txBytes,
      rxBytes,
      contributingPeers
    )
    const ch = ctx.channel.channel
    const writerHex = ch ? b4a.toString(ch.local.key, 'hex') : ''
    const isGuest = Boolean(ctx.channel.isGuest)
    const showPrimary = !isGuest && (ctx.channel.usePrimary() || ctx.channel.hasEntries())
    const waitsForUnlock = Boolean(ctx.channel.waitsForUnlock?.())
    const waitsForCopy = ctx.channel.waitsForCopy()
    const writable =
      !isGuest &&
      !waitsForUnlock &&
      !waitsForCopy &&
      Boolean(
        ch?.writable ||
        writerHex === ctx.channel.primaryKey ||
        ctx.identity.idVault?.channelKey === ctx.channel.primaryKey
      )
    // Why this device cannot publish now, '' when it can or when it only follows the channel.
    let channelProblem = ''
    if (waitsForUnlock) channelProblem = 'waits-for-vault-unlock'
    else if (waitsForCopy) channelProblem = 'waits-for-channel-copy'
    return {
      guest: isGuest,
      tracker: showPrimary ? ctx.channel.primaryKey : '',
      channel: isGuest ? '' : ctx.channel.primaryKey,
      writer: writerHex,
      ...ctx.identity.accountStatus(),
      writable,
      channelProblem,
      blobs: ctx.blobs.blobsKey,
      blobBytes,
      cachedBytes,
      pinnedBytes: ctx.blobs.heldTotalBytes(),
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
      sources: isGuest
        ? ctx.sources.listSources().filter((s) => !s.primary)
        : ctx.sources.listSources(),
      reciprocity
    }
  }

  // Lays bare every non-empty unified Channel core, linked-device writer core, and 512 KiB video core for supplemental HiveRelays.
  function seedableCores({ includeCached = false } = {}) {
    const out = []
    const seen = new Set()
    const pushCore = (key, kind, length, byteLength) => {
      if (!key || length <= 0 || seen.has(key)) return
      seen.add(key)
      out.push({ key, kind, length, byteLength })
    }
    const ch = ctx.channel.channel
    const hasChannelData = Boolean(
      ch && ch.bootstrap.length > 0 && (ctx.channel.hasEntries() || ctx.blobs.ownedBlobs.size > 0)
    )
    if (hasChannelData) {
      pushCore(ctx.channel.primaryKey, 'channel', ch.bootstrap.length, ch.bootstrap.byteLength)
    }
    // Once past Autobee's 16-flush fast-forward threshold, pin stamped system + view cores so cold followers land offline.
    if (hasChannelData && ch.flushes >= 16) {
      const localHex = b4a.toString(ch.local.key, 'hex')
      const isPrimaryOwner =
        localHex === ctx.channel.primaryKey ||
        ctx.identity.idVault?.channelKey === ctx.channel.primaryKey
      if (isPrimaryOwner) {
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
        if (
          ctx.blobs.blobCores.has(k) ||
          ctx.blobs.isOwnedBlob(k) ||
          meta.length === 0 ||
          meta.byteLength === 0
        )
          continue
        if (meta.blocks >= meta.length) pushCore(k, 'blobs', meta.length, meta.byteLength)
      }
    }
    return out
  }

  // Connects to a peer by key. `lanFirst`: a LAN dial was just started, so give it 1.5 s before also joining through
  // the DHT, which would otherwise open a second connection to the same peer. `owner` is the part of the node that
  // joins (peer-refs.js): the peer stays joined until its last owner leaves it.
  function joinPeer(keyHex, { lanFirst = false, owner = 'node' } = {}) {
    if (!str(keyHex, HEX64)) return
    const key = b4a.from(keyHex, 'hex')
    if (b4a.equals(key, ctx.net.swarm.keyPair.publicKey)) return
    if (!lanFirst || !ctx.net.prefersLanWait()) {
      peerRefs.joinPeer(ctx.net.swarm, owner, keyHex)
      return () => {}
    }
    peerRefs.namePeer(ctx.net.swarm, owner, keyHex)
    const join = () => {
      try {
        ctx.net.swarm.joinPeer(key)
      } catch (err) {
        void err
      }
    }
    const t = setTimeout(() => {
      if (!ctx.life.closing && !ctx.net.hasLanPeer(key)) join()
    }, 1500)
    t.unref?.()
    return () => clearTimeout(t)
  }

  function leavePeer(keyHex, { owner = 'node' } = {}) {
    if (!str(keyHex, HEX64)) return
    peerRefs.leavePeer(ctx.net.swarm, owner, keyHex)
  }

  // The connection to a peer: the open one, else a new one. `lan` is the peer's LAN endpoint when mDNS showed it
  // ({host, port}); that address is dialed first.
  function connectPeer(keyHex, { lan = null, timeoutMs = 30_000, owner = 'node' } = {}) {
    if (!str(keyHex, HEX64)) return Promise.reject(new Error('A peer key is 64 hex characters'))
    const key = b4a.from(keyHex, 'hex')
    for (const conn of ctx.net.peerConns) {
      if (!conn.destroyed && conn.remotePublicKey && b4a.equals(conn.remotePublicKey, key))
        return Promise.resolve(conn)
    }
    return new Promise((resolve, reject) => {
      let cancelLanFirst = null
      const settle = (err, conn) => {
        clearTimeout(timer)
        cancelLanFirst?.()
        ctx.net.connListeners.delete(onconn)
        if (err) {
          leavePeer(keyHex, { owner })
          reject(err)
        } else {
          resolve(conn)
        }
      }
      const onconn = (conn) => {
        if (conn.remotePublicKey && b4a.equals(conn.remotePublicKey, key)) settle(null, conn)
      }
      const timer = setTimeout(() => settle(new Error('The peer did not connect')), timeoutMs)
      timer.unref?.()
      ctx.net.connListeners.add(onconn)
      const dialed = Boolean(lan?.host && lan?.port && ctx.net.lan?.dialDirect)
      if (dialed) ctx.net.lan.dialDirect(keyHex, lan.host, lan.port)
      cancelLanFirst = joinPeer(keyHex, { lanFirst: dialed, owner })
    })
  }

  // Reads one file (`entry`) from a peer named as holding it, a cast link's `peers`. On each connection to the peer,
  // this node asks the peer for the file by its id and title (a relay grants the file's core to a peer that asks, even
  // on a connection it keeps to search), and only then offers that core alone there. The peer is dialed only when no
  // connection is open (or once that one closes) and no other part of the node has joined it. A connection made for
  // it is kept to that core like a search connection, so the peer can read nothing else here. Returns the function
  // that stops: it leaves the peer and closes the connections this made, unless something else uses them by then.
  function joinHolder(keyHex, entry) {
    const blobsHex = entry?.blobs
    if (!str(keyHex, HEX64) || !str(blobsHex, HEX64)) return () => {}
    const key = b4a.from(keyHex, 'hex')
    if (b4a.equals(key, ctx.net.swarm.keyPair.publicKey)) return () => {}
    leftHolders.delete(keyHex)
    const isPeer = (conn) =>
      !conn.destroyed && conn.remotePublicKey && b4a.equals(conn.remotePublicKey, key)
    const made = new Set()
    let stopped = false
    let joined = false
    const join = () => {
      if (stopped || joined || ctx.net.swarm.peers?.get(keyHex)?.explicit) return
      joined = true
      joinPeer(keyHex, { owner: 'cast:holder' })
    }
    // A relay answers a few searches per peer each window and refuses the rest as 'busy'; it grants the core only on
    // an answer, so a busy relay is asked again, less often each time, until it answers, says a final no, the cast
    // ends, or ASK_RETRY_FOR_MS passes.
    const use = async (conn) => {
      const giveUpAt = Date.now() + ASK_RETRY_FOR_MS
      for (let wait = ASK_RETRY_MS; ; wait = Math.min(wait * 2, ASK_RETRY_MAX_MS)) {
        const err = await ctx.search.askFile(conn, entry).then(
          () => null,
          (e) => e
        )
        if (stopped || conn.destroyed) return
        if (!err || FINAL_ASK_ERRORS.has(err.message)) break
        if (Date.now() + wait > giveUpAt) return
        await new Promise((resolve) => setTimeout(resolve, wait).unref?.())
        if (stopped || conn.destroyed) return
      }
      ctx.replication.allowCoreOnConn(conn, blobsHex)
    }
    const onconn = (conn) => {
      if (stopped || !isPeer(conn)) return
      if (joined) {
        ctx.replication.markStrictIfUnscoped(conn, 'search')
        made.add(conn)
        conn.once('close', () => made.delete(conn))
      }
      use(conn)
    }
    ctx.net.connListeners.add(onconn)
    const open = [...ctx.net.peerConns].find(isPeer)
    if (open) {
      use(open)
      open.once('close', join)
    } else {
      join()
    }
    return () => {
      if (stopped) return
      stopped = true
      ctx.net.connListeners.delete(onconn)
      open?.off('close', join)
      // Leaving a peer does not close an open connection to it.
      for (const conn of made) if (ctx.replication.isSearchOnlyConn(conn)) conn.destroy()
      made.clear()
      if (!joined) return
      leavePeer(keyHex, { owner: 'cast:holder' })
      // A dial still under way or queued opens a connection with no scope after this.
      leftHolder(keyHex)
    }
  }

  return { status, seedableCores, joinPeer, leavePeer, connectPeer, joinHolder }
}
