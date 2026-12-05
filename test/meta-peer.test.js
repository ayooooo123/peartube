import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import Hypercore from 'hypercore'
import Hyperswarm from 'hyperswarm'
import hypercoreCrypto from 'hypercore-crypto'
import c from 'compact-encoding'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createPrivateGuard } from '../src/private-overlay.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-meta-peer-test-'))

async function loadMetaPeer() {
  let mod = null
  try {
    mod = await import('../src/meta-peer.js')
  } catch (err) {
    void err
  }
  assert.ok(mod, 'src/meta-peer.js must exist')
  return mod
}

async function until(fn, ms = 45_000, label = 'condition') {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

test(
  'zero-gatekeeper P2P metadata exchange over existing video channel connection with zero metaSources',
  { timeout: 90_000 },
  async (t) => {
    const metaPeer = await loadMetaPeer()
    assert.equal(metaPeer.META_QUERY_PROTOCOL, 'peartube/meta-query/v1')

    const testnet = await createTestnet(3)
    const relayA = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    t.after(async () => {
      await relayA.close()
      await testnet.destroy()
    })

    assert.equal(typeof relayA.meta.peerStats, 'function', 'node.meta.peerStats must exist')

    // Relay A publishes a regular video on its channel AND populates its own local metadata channel.
    const vidBytes = randomBytes(48 * 1024 + 11)
    await relayA.publish(
      { id: 'imdb:tt0133093', title: 'The Matrix 1999' },
      Readable.from([vidBytes])
    )

    const metaCh = await relayA.meta.createChannel({ alias: 'Relay A Metadata' })
    const artBytes = randomBytes(40 * 1024 + 19)
    const art = await relayA.meta.putArt(metaCh.key, artBytes, {
      mime: 'image/webp',
      width: 600,
      height: 900
    })
    await relayA.meta.putCard(metaCh.key, {
      id: 'imdb:tt0133093',
      kind: 'movie',
      title: 'The Matrix',
      subtitle: 'Sci-Fi Action',
      year: 1999,
      ratingX10: 87,
      genres: ['Action', 'Sci-Fi'],
      runtimeMin: 136,
      posterHash: art.hash
    })
    await relayA.meta.putDetail(metaCh.key, {
      id: 'imdb:tt0133093',
      synopsis: 'A computer hacker learns about the true nature of reality.',
      cast: ['Keanu Reeves', 'Laurence Fishburne'],
      directors: ['Lana Wachowski', 'Lilly Wachowski'],
      tags: ['cyberpunk'],
      items: [{ label: 'Feature', subId: 'imdb:tt0133093', season: 0, number: 1, runtimeMin: 136 }]
    })

    // Viewer B follows ONLY Relay A's video channel with ZERO metaSources!
    const viewerB = await createNode({
      storage: tmp(),
      bootstrap: testnet.bootstrap,
      worklet: true,
      tracker: relayA.status().channel
    })
    t.after(() => viewerB.close())

    assert.equal(
      viewerB.meta.listSources().length,
      0,
      'Viewer B must have zero subscribed metaSources'
    )

    await until(
      async () => {
        const res = await viewerB.search('imdb:tt0133093')
        return res.length > 0 && viewerB.peerConnections().size > 0
      },
      30_000,
      'Viewer B connects to Relay A over regular video channel'
    )

    const card = await viewerB.meta.getCard('imdb:tt0133093')
    assert.ok(card, 'Viewer B must fetch card permissionlessly from Relay A')
    assert.equal(card.title, 'The Matrix')
    assert.equal(card.year, 1999)
    assert.equal(card.posterHash, art.hash)
    assert.equal(card.source, `peer:${relayA.peerKey.slice(0, 12)}`)

    const cardCached = await viewerB.meta.getCard('imdb:tt0133093')
    assert.equal(cardCached.title, 'The Matrix')
    assert.ok(viewerB.meta.peerStats().cacheHits >= 1, 'second getCard must hit in-memory LRU')

    const detail = await viewerB.meta.getDetail('imdb:tt0133093')
    assert.ok(detail, 'Viewer B must fetch detail permissionlessly from Relay A')
    assert.equal(detail.synopsis, 'A computer hacker learns about the true nature of reality.')
    assert.deepEqual(detail.cast, ['Keanu Reeves', 'Laurence Fishburne'])
    assert.equal(detail.source, `peer:${relayA.peerKey.slice(0, 12)}`)

    const gotArt = await viewerB.meta.getArt(art.hash)
    assert.ok(gotArt, 'Viewer B must fetch BLAKE2b-verified artwork permissionlessly from Relay A')
    assert.equal(gotArt.cached, false)
    assert.equal(gotArt.mime, 'image/webp')
    assert.equal(gotArt.width, 600)
    assert.equal(gotArt.height, 900)
    assert.deepEqual(gotArt.bytes, artBytes)
    assert.equal(gotArt.source, `peer:${relayA.peerKey.slice(0, 12)}`)

    const gotArtDisk = await viewerB.meta.getArt(art.hash)
    assert.equal(gotArtDisk.cached, true, 'second getArt must hit flat disk LRU')
    assert.deepEqual(gotArtDisk.bytes, artBytes)

    assert.ok(
      relayA.meta.peerStats().requestsServed >= 3,
      'Relay A must record served metadata requests'
    )
    assert.ok(viewerB.meta.peerStats().peerHits >= 3, 'Viewer B must record peer mesh hits')
  }
)

test(
  'local override priority: Viewer B local metadata card ALWAYS wins over Relay A peer card',
  { timeout: 90_000 },
  async (t) => {
    await loadMetaPeer()

    const testnet = await createTestnet(3)
    const relayA = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    t.after(async () => {
      await relayA.close()
      await testnet.destroy()
    })

    await relayA.publish(
      { id: 'imdb:tt0083658', title: 'Blade Runner 1982' },
      Readable.from([randomBytes(32 * 1024)])
    )
    const relayMeta = await relayA.meta.createChannel({ alias: 'Relay A Meta' })
    await relayA.meta.putCard(relayMeta.key, {
      id: 'imdb:tt0083658',
      kind: 'movie',
      title: 'Relay A Blade Runner',
      year: 1982
    })

    const viewerB = await createNode({
      storage: tmp(),
      bootstrap: testnet.bootstrap,
      tracker: relayA.status().channel
    })
    t.after(() => viewerB.close())

    await until(
      async () => {
        const res = await viewerB.search('imdb:tt0083658')
        return res.length > 0 && viewerB.peerConnections().size > 0
      },
      30_000,
      'Viewer B syncs Relay A channel'
    )

    // First confirm Viewer B fetches Relay A's card via peer mesh (and caches it in peerMesh LRU).
    const peerCard = await viewerB.meta.getCard('imdb:tt0083658')
    assert.ok(peerCard)
    assert.equal(peerCard.title, 'Relay A Blade Runner')
    assert.ok(peerCard.source.startsWith('peer:'))

    // Now Viewer B creates its own local metadata card for the same ID: local MUST always win!
    const localCh = await viewerB.meta.createChannel({ alias: 'Viewer B Local' })
    await viewerB.meta.putCard(localCh.key, {
      id: 'imdb:tt0083658',
      kind: 'movie',
      title: 'Viewer B Director Cut',
      year: 1982
    })

    const localCard = await viewerB.meta.getCard('imdb:tt0083658')
    assert.ok(localCard)
    assert.equal(
      localCard.title,
      'Viewer B Director Cut',
      'local card must override Relay A card even after LRU fill'
    )
    assert.equal(localCard.source, localCh.key)
  }
)

test(
  'cryptographic tamper rejection + fallback: hostile peer art rejected and honest Relay A succeeds',
  { timeout: 90_000 },
  async (t) => {
    const {
      META_QUERY_PROTOCOL,
      KIND_ART,
      STATUS_OK,
      STATUS_NOT_FOUND,
      decodeMetaReq,
      encodeMetaRes
    } = await loadMetaPeer()

    const testnet = await createTestnet(3)
    const relayA = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    const hostile = new Hyperswarm({ bootstrap: testnet.bootstrap })
    const viewerB = await createNode({
      storage: tmp(),
      bootstrap: testnet.bootstrap,
      worklet: true
    })
    t.after(async () => {
      await Promise.allSettled([viewerB.close(), relayA.close(), hostile.destroy({ force: true })])
      await testnet.destroy()
    })

    const relayMeta = await relayA.meta.createChannel({ alias: 'Honest Relay A' })
    const validArtBytes = randomBytes(36 * 1024 + 5)
    const validArt = await relayA.meta.putArt(relayMeta.key, validArtBytes, {
      mime: 'image/webp',
      width: 500,
      height: 750
    })

    // Hostile peer answers IMMEDIATELY with tampered bytes (flipped byte) for any art request.
    const tamperedBytes = b4a.from(validArtBytes)
    tamperedBytes[0] ^= 0xff
    hostile.on('connection', (conn) => {
      const stream = Hypercore.createProtocolStream(conn)
      const mux = Hypercore.getProtocolMuxer(stream)
      mux.pair({ protocol: META_QUERY_PROTOCOL }, () => {
        const ch = mux.createChannel({ protocol: META_QUERY_PROTOCOL, id: null })
        if (!ch) return
        let resMsg = null
        ch.addMessage({
          encoding: c.buffer,
          onmessage(buf) {
            const req = decodeMetaReq(buf)
            if (!req || !resMsg) return
            if (req.kind === KIND_ART) {
              resMsg.send(
                encodeMetaRes({
                  reqId: req.reqId,
                  status: STATUS_OK,
                  mime: 1,
                  width: 500,
                  height: 750,
                  payload: tamperedBytes
                })
              )
            } else {
              resMsg.send(encodeMetaRes({ reqId: req.reqId, status: STATUS_NOT_FOUND }))
            }
          }
        })
        resMsg = ch.addMessage({ encoding: c.buffer })
        ch.open()
      })
    })
    await hostile.listen()

    const hostileKey = b4a.toString(hostile.keyPair.publicKey, 'hex')
    await viewerB.connectPeer(hostileKey)

    // Step 1: With ONLY hostile peer connected, Viewer B must reject tampered art and increment rejectedCorrupt.
    const onlyHostile = await viewerB.meta.getArt(validArt.hash)
    assert.equal(onlyHostile, null, 'tampered art from hostile peer must be rejected')
    assert.ok(
      viewerB.meta.peerStats().rejectedCorrupt >= 1,
      'rejectedCorrupt must increment on BLAKE2b mismatch'
    )

    // Step 2: Connect honest Relay A while hostile peer stays connected; Viewer B queries both in parallel,
    // rejects hostile's instant tampered reply, and transparently retrieves valid bytes from honest Relay A!
    await viewerB.connectPeer(relayA.peerKey)
    assert.ok(
      viewerB.peerConnections().size >= 2,
      'Viewer B must be connected to both hostile peer and honest Relay A'
    )

    const recovered = await viewerB.meta.getArt(validArt.hash)
    assert.ok(
      recovered,
      'Viewer B must fall back to honest Relay A when hostile peer serves tampered bytes'
    )
    assert.deepEqual(recovered.bytes, validArtBytes)
    assert.equal(recovered.mime, 'image/webp')
    assert.equal(recovered.source, `peer:${relayA.peerKey.slice(0, 12)}`)
    assert.ok(viewerB.meta.peerStats().rejectedCorrupt >= 1)
  }
)

test(
  '2-hop privateRouting zero-gatekeeper metadata exchange over stateless guards with zero public bytes',
  { timeout: 120_000 },
  async (t) => {
    await loadMetaPeer()

    const testnet = await createTestnet(4)
    const guards = []
    const nodes = []
    t.after(async () => {
      await Promise.allSettled(nodes.map((n) => n.close()))
      await Promise.allSettled(guards.map((g) => g.close()))
      await testnet.destroy()
    })

    guards.push(await createPrivateGuard({ host: '127.0.0.1', bootstrap: testnet.bootstrap }))
    guards.push(await createPrivateGuard({ host: '127.0.0.1', bootstrap: testnet.bootstrap }))

    const relayA = await createNode({
      storage: tmp(),
      bootstrap: testnet.bootstrap,
      privateRouting: true
    })
    nodes.push(relayA)

    await relayA.publish(
      { id: 'imdb:tt1375666', title: 'Inception 2010' },
      Readable.from([randomBytes(32 * 1024)])
    )
    const metaCh = await relayA.meta.createChannel({ alias: 'Private Relay Meta' })
    const artBytes = randomBytes(48 * 1024 + 9)
    const art = await relayA.meta.putArt(metaCh.key, artBytes, {
      mime: 'image/webp',
      width: 500,
      height: 750
    })
    await relayA.meta.putCard(metaCh.key, {
      id: 'imdb:tt1375666',
      kind: 'movie',
      title: 'Inception',
      subtitle: 'Sci-Fi Thriller',
      year: 2010,
      ratingX10: 88,
      posterHash: art.hash
    })
    await relayA.meta.putDetail(metaCh.key, {
      id: 'imdb:tt1375666',
      synopsis: 'A thief enters dreams to plant an idea.',
      directors: ['Christopher Nolan']
    })

    // Viewer B follows ONLY Relay A's video channel over 2-hop privateRouting with ZERO metaSources.
    const viewerB = await createNode({
      storage: tmp(),
      bootstrap: testnet.bootstrap,
      privateRouting: true,
      worklet: true,
      tracker: relayA.status().channel
    })
    nodes.push(viewerB)

    assert.equal(viewerB.meta.listSources().length, 0)

    await until(
      async () => {
        const res = await viewerB.search('imdb:tt1375666')
        return res.length > 0 && viewerB.peerConnections().size > 0
      },
      60_000,
      'private Viewer B connects to Relay A over 2-hop guards'
    )

    const card = await until(
      () => viewerB.meta.getCard('imdb:tt1375666'),
      30_000,
      'private Viewer B gets card via peer mesh'
    )
    assert.equal(card.title, 'Inception')
    assert.equal(card.source, `peer:${relayA.peerKey.slice(0, 12)}`)

    const detail = await viewerB.meta.getDetail('imdb:tt1375666')
    assert.ok(detail)
    assert.equal(detail.directors[0], 'Christopher Nolan')

    const gotArt = await viewerB.meta.getArt(art.hash)
    assert.ok(gotArt)
    assert.deepEqual(gotArt.bytes, artBytes)

    const vStat = viewerB.status()
    const rStat = relayA.status()
    assert.equal(vStat.routes.public.rxBytes, 0, 'private Viewer B must have zero public rxBytes')
    assert.equal(vStat.routes.public.txBytes, 0, 'private Viewer B must have zero public txBytes')
    assert.equal(rStat.routes.public.rxBytes, 0, 'private Relay A must have zero public rxBytes')
    assert.equal(rStat.routes.public.txBytes, 0, 'private Relay A must have zero public txBytes')
    assert.ok(
      vStat.routes.private.rxBytes > 0,
      'private Viewer B must receive bytes over 2-hop private route'
    )
    assert.equal(relayA.swarm.dht.privateRouting.exposureReport().directDestinationSends, 0)
    assert.equal(viewerB.swarm.dht.privateRouting.exposureReport().directDestinationSends, 0)
  }
)

test(
  'per-peer rate limiting returns busy cleanly and rejects bad/oversized requests without crashing',
  { timeout: 90_000 },
  async (t) => {
    const {
      META_QUERY_PROTOCOL,
      KIND_CARD,
      STATUS_OK,
      STATUS_BUSY,
      STATUS_BAD,
      encodeMetaReq,
      decodeMetaRes
    } = await loadMetaPeer()

    const testnet = await createTestnet(3)
    const relayA = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    const clientSwarm = new Hyperswarm({ bootstrap: testnet.bootstrap })
    t.after(async () => {
      await Promise.allSettled([relayA.close(), clientSwarm.destroy({ force: true })])
      await testnet.destroy()
    })

    const metaCh = await relayA.meta.createChannel({ alias: 'Rate Limit Meta' })
    await relayA.meta.putCard(metaCh.key, {
      id: 'imdb:tt0111161',
      kind: 'movie',
      title: 'The Shawshank Redemption',
      year: 1994
    })

    // Connect raw client to Relay A via Relay A's channel discovery key so Relay A pairs META_QUERY_PROTOCOL.
    let clientConn = null
    clientSwarm.on('connection', (conn) => {
      if (!clientConn) clientConn = conn
    })
    clientSwarm.join(hypercoreCrypto.discoveryKey(b4a.from(relayA.status().channel, 'hex')), {
      server: false,
      client: true
    })
    await until(() => Boolean(clientConn), 30_000, 'raw client connects to Relay A')

    const stream = Hypercore.createProtocolStream(clientConn)
    const mux = Hypercore.getProtocolMuxer(stream)
    const pending = new Map()
    let reqMsg = null

    const opened = new Promise((resolve, reject) => {
      const ch = mux.createChannel({
        protocol: META_QUERY_PROTOCOL,
        id: null,
        onopen() {
          resolve(ch)
        },
        onclose() {
          reject(new Error('channel closed unexpectedly'))
        }
      })
      reqMsg = ch.addMessage({ encoding: c.buffer })
      ch.addMessage({
        encoding: c.buffer,
        onmessage(buf) {
          const res = decodeMetaRes(buf)
          if (!res) return
          const fn = pending.get(res.reqId)
          if (fn) {
            pending.delete(res.reqId)
            fn(res)
          }
        }
      })
      ch.open()
    })
    const ch = await opened

    const sendRaw = (reqId, buf) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(reqId)
          reject(new Error(`req ${reqId} timed out`))
        }, 5_000)
        timer.unref?.()
        pending.set(reqId, (res) => {
          clearTimeout(timer)
          resolve(res)
        })
        reqMsg.send(buf)
      })

    // 1) Oversized request (> 512 bytes) -> STATUS_BAD (3), connection stays alive!
    const oversized = encodeMetaReq(1, KIND_CARD, 'a'.repeat(600))
    assert.ok(oversized.byteLength > 512)
    const badSizeRes = await sendRaw(1, oversized)
    assert.equal(badSizeRes.status, STATUS_BAD, 'request > 512 bytes must return status=3 (bad)')

    // 2) Bad key -> STATUS_BAD (3) (both req 1 and req 2 count against the 30-request rate window).
    const badKeyRes = await sendRaw(2, encodeMetaReq(2, KIND_CARD, 'not-a-canonical-id'))
    assert.equal(badKeyRes.status, STATUS_BAD, 'invalid key must return status=3 (bad)')

    // 3) Burst 35 valid requests in one 10 s window (PER_PEER_LIMIT = 30; 2 quota used by req 1+2 -> 28 OK, then 7 BUSY).
    const statuses = []
    for (let i = 0; i < 35; i++) {
      const id = 10 + i
      const res = await sendRaw(id, encodeMetaReq(id, KIND_CARD, 'imdb:tt0111161'))
      statuses.push(res.status)
    }
    const okCount = statuses.filter((s) => s === STATUS_OK).length
    const busyCount = statuses.filter((s) => s === STATUS_BUSY).length
    assert.equal(
      okCount,
      28,
      `expected 28 OK responses (plus 2 bad requests counted in window = 30), got ${okCount}`
    )
    assert.equal(busyCount, 7, `expected 7 BUSY responses after per-peer limit, got ${busyCount}`)
    assert.equal(
      clientConn.destroyed,
      false,
      'rate-limited connection must stay open cleanly without crashing'
    )
    ch.close()
  }
)

test(
  'transitive peer re-seeding: Peer A -> Peer B -> Peer A disconnects -> Peer C fetches card, detail, and art from Peer B',
  { timeout: 120_000 },
  async (t) => {
    await loadMetaPeer()

    const testnet = await createTestnet(4)
    const peerA = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
    const peerB = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap, worklet: true })
    const peerC = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap, worklet: true })
    let peerAClosed = false

    t.after(async () => {
      const closers = [peerC.close(), peerB.close()]
      if (!peerAClosed) closers.push(peerA.close())
      await Promise.allSettled(closers)
      await testnet.destroy()
    })

    // Peer A populates its local metadata channel with card, detail, and artwork.
    const metaCh = await peerA.meta.createChannel({ alias: 'Origin Peer A' })
    const artBytes = randomBytes(32 * 1024 + 7)
    const art = await peerA.meta.putArt(metaCh.key, artBytes, {
      mime: 'image/webp',
      width: 400,
      height: 600
    })
    await peerA.meta.putCard(metaCh.key, {
      id: 'imdb:tt0137523',
      kind: 'movie',
      title: 'Fight Club',
      subtitle: 'Drama Thriller',
      year: 1999,
      ratingX10: 88,
      genres: ['Drama'],
      runtimeMin: 139,
      posterHash: art.hash
    })
    await peerA.meta.putDetail(metaCh.key, {
      id: 'imdb:tt0137523',
      synopsis: 'An insomniac office worker forms an underground club.',
      cast: ['Brad Pitt', 'Edward Norton'],
      directors: ['David Fincher'],
      tags: ['cult'],
      items: [{ label: 'Feature', subId: 'imdb:tt0137523', season: 0, number: 1, runtimeMin: 139 }]
    })

    // Peer B connects to Peer A with ZERO subscribed metaSources and fetches card, detail, and art.
    await peerB.connectPeer(peerA.peerKey)
    assert.equal(peerB.meta.listSources().length, 0)

    const bCard = await until(
      () => peerB.meta.getCard('imdb:tt0137523'),
      20_000,
      'Peer B fetches card from Peer A'
    )
    assert.equal(bCard.title, 'Fight Club')
    const bDetail = await until(
      () => peerB.meta.getDetail('imdb:tt0137523'),
      20_000,
      'Peer B fetches detail from Peer A'
    )
    assert.equal(bDetail.synopsis, 'An insomniac office worker forms an underground club.')
    const bArt = await until(
      () => peerB.meta.getArt(art.hash),
      20_000,
      'Peer B fetches art from Peer A'
    )
    assert.deepEqual(bArt.bytes, artBytes)

    // Peer A disconnects completely!
    peerAClosed = true
    await peerA.close()

    // Peer C connects ONLY to Peer B (zero metaSources) and retrieves card, detail, and art transitively!
    await peerC.connectPeer(peerB.peerKey)
    assert.equal(peerC.meta.listSources().length, 0)

    const cCard = await until(
      () => peerC.meta.getCard('imdb:tt0137523'),
      20_000,
      'Peer C fetches card transitively from Peer B'
    )
    assert.equal(cCard.title, 'Fight Club')
    assert.equal(cCard.posterHash, art.hash)
    assert.equal(cCard.source, `peer:${peerB.peerKey.slice(0, 12)}`)

    const cDetail = await until(
      () => peerC.meta.getDetail('imdb:tt0137523'),
      20_000,
      'Peer C fetches detail transitively from Peer B'
    )
    assert.equal(cDetail.synopsis, 'An insomniac office worker forms an underground club.')
    assert.deepEqual(cDetail.directors, ['David Fincher'])
    assert.equal(cDetail.source, `peer:${peerB.peerKey.slice(0, 12)}`)

    const cArt = await until(
      () => peerC.meta.getArt(art.hash),
      20_000,
      'Peer C fetches art transitively from Peer B'
    )
    assert.deepEqual(cArt.bytes, artBytes)
    assert.equal(cArt.source, `peer:${peerB.peerKey.slice(0, 12)}`)
  }
)
