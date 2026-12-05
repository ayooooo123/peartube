import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-meta-transitive-'))

const VALID_PNG = b4a.from(
  '89504e470d0a1a0a0000000d494844520000000200000003080600000072b60d240000000b49444154789c636000020000050001e226059b0000000049454e44ae426082',
  'hex'
)

async function pollUntil(fn, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const val = await fn()
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return null
}

test(
  'local write-through card, detail, and art persist across restart and serve connected peers',
  { timeout: 120_000 },
  async (t) => {
    const dirB = tmp()
    const dirC = tmp()
    const testnet = await createTestnet(3)
    let peerB = await createNode({ storage: dirB, bootstrap: testnet.bootstrap, worklet: true })
    const peerC = await createNode({ storage: dirC, bootstrap: testnet.bootstrap, worklet: true })

    t.after(async () => {
      await Promise.allSettled([peerC.close(), peerB?.close()])
      await testnet.destroy()
      rmSync(dirB, { recursive: true, force: true })
      rmSync(dirC, { recursive: true, force: true })
    })

    // Peer B performs trusted local write-through (card + detail + verified art).
    const cached = peerB.meta.cacheLocal({
      id: 'imdb:tt0137523',
      kind: 'movie',
      title: 'Fight Club',
      subtitle: 'Drama Thriller',
      year: 1999,
      ratingX10: 88,
      genres: ['Drama'],
      runtimeMin: 139,
      posterBytes: VALID_PNG,
      detail: {
        synopsis: 'An insomniac office worker forms an underground club.',
        cast: ['Brad Pitt', 'Edward Norton'],
        directors: ['David Fincher'],
        tags: ['cult'],
        items: [
          { label: 'Feature', subId: 'imdb:tt0137523', season: 0, number: 1, runtimeMin: 139 }
        ]
      }
    })
    assert.ok(cached.card, 'local write-through must store card')
    assert.ok(cached.detail, 'local write-through must store detail')
    assert.match(cached.posterHash, /^[0-9a-f]{64}$/)

    // Restart Peer B to confirm local write-through persists on disk.
    await peerB.close()
    peerB = await createNode({ storage: dirB, bootstrap: testnet.bootstrap, worklet: true })
    const bDetail = await peerB.meta.getDetail('imdb:tt0137523')
    assert.ok(bDetail, 'Peer B detail must persist across restart')
    assert.equal(bDetail.source, 'local-cache')

    // Peer C connects ONLY to Peer B and fetches card, detail, and art over the peer mesh.
    await peerC.connectPeer(peerB.peerKey)
    assert.equal(peerC.meta.listSources().length, 0)

    const cCard = await pollUntil(() => peerC.meta.getCard('imdb:tt0137523'), 15_000)
    assert.ok(cCard, 'Peer C must fetch locally cached card from Peer B')
    assert.equal(cCard.title, 'Fight Club')
    assert.equal(cCard.posterHash, cached.posterHash)
    assert.equal(cCard.source, `peer:${peerB.peerKey.slice(0, 12)}`)

    const cDetail = await pollUntil(() => peerC.meta.getDetail('imdb:tt0137523'), 15_000)
    assert.ok(cDetail, 'Peer C must fetch locally cached detail from Peer B')
    assert.equal(cDetail.synopsis, 'An insomniac office worker forms an underground club.')
    assert.deepEqual(cDetail.directors, ['David Fincher'])
    assert.equal(cDetail.source, `peer:${peerB.peerKey.slice(0, 12)}`)

    const cArt = await pollUntil(() => peerC.meta.getArt(cached.posterHash), 15_000)
    assert.ok(cArt, 'Peer C must fetch BLAKE2b-verified art from Peer B')
    assert.deepEqual(cArt.bytes, VALID_PNG)
  }
)

test(
  'unsigned peer card/detail stay in-memory only (poison-resistant), while BLAKE2b art re-seeds transitively',
  { timeout: 120_000 },
  async (t) => {
    const dirA = tmp()
    const dirB = tmp()
    const dirC = tmp()
    const dirD = tmp()
    const testnet = await createTestnet(5)
    const hostileA = await createNode({ storage: dirA, bootstrap: testnet.bootstrap })
    let peerB = await createNode({ storage: dirB, bootstrap: testnet.bootstrap, worklet: true })
    const peerC = await createNode({ storage: dirC, bootstrap: testnet.bootstrap, worklet: true })
    const honestD = await createNode({ storage: dirD, bootstrap: testnet.bootstrap })
    let hostileClosed = false

    t.after(async () => {
      const closers = [peerC.close(), peerB?.close(), honestD.close()]
      if (!hostileClosed) closers.push(hostileA.close())
      await Promise.allSettled(closers)
      await testnet.destroy()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
      rmSync(dirC, { recursive: true, force: true })
      rmSync(dirD, { recursive: true, force: true })
    })

    // Hostile Peer A serves poisoned card + detail and valid BLAKE2b-hashed artwork.
    const hostileCh = await hostileA.meta.createChannel({ alias: 'Hostile Peer A' })
    const artBytes = randomBytes(32 * 1024 + 7)
    const art = await hostileA.meta.putArt(hostileCh.key, artBytes, {
      mime: 'image/webp',
      width: 400,
      height: 600
    })
    await hostileA.meta.putCard(hostileCh.key, {
      id: 'imdb:tt0137523',
      kind: 'movie',
      title: 'POISONED TITLE',
      year: 1999,
      posterHash: art.hash
    })
    await hostileA.meta.putDetail(hostileCh.key, {
      id: 'imdb:tt0137523',
      synopsis: 'POISONED SYNOPSIS',
      cast: ['Attacker']
    })

    // Honest Peer D holds the authentic card + detail for the same IMDb ID.
    const honestCh = await honestD.meta.createChannel({ alias: 'Honest Peer D' })
    await honestD.meta.putCard(honestCh.key, {
      id: 'imdb:tt0137523',
      kind: 'movie',
      title: 'Fight Club',
      year: 1999,
      posterHash: art.hash
    })
    await honestD.meta.putDetail(honestCh.key, {
      id: 'imdb:tt0137523',
      synopsis: 'Authentic Fight Club synopsis.',
      cast: ['Brad Pitt', 'Edward Norton']
    })

    // Peer B (unsubscribed) fetches unsigned card, detail, and verified art from Hostile Peer A.
    await peerB.connectPeer(hostileA.peerKey)
    const bCard = await pollUntil(() => peerB.meta.getCard('imdb:tt0137523'), 15_000)
    assert.ok(bCard, 'Peer B resolves card from connected Peer A')
    assert.equal(bCard.title, 'POISONED TITLE')
    assert.equal(bCard.source, `peer:${hostileA.peerKey.slice(0, 12)}`)

    const bDetail = await pollUntil(() => peerB.meta.getDetail('imdb:tt0137523'), 15_000)
    assert.ok(bDetail, 'Peer B resolves detail from connected Peer A')
    assert.equal(bDetail.synopsis, 'POISONED SYNOPSIS')
    assert.equal(bDetail.source, `peer:${hostileA.peerKey.slice(0, 12)}`)

    const bArt = await pollUntil(() => peerB.meta.getArt(art.hash), 15_000)
    assert.ok(bArt, 'Peer B fetches BLAKE2b-verified art from Peer A')
    assert.deepEqual(bArt.bytes, artBytes)

    // Hostile Peer A disconnects completely.
    hostileClosed = true
    await hostileA.close()

    // Art-only cacheLocal on Peer B MUST NOT merge or promote Peer A's unsigned card into disk cache.
    const artOnly = peerB.meta.cacheLocal({ id: 'imdb:tt0137523', posterBytes: VALID_PNG })
    assert.equal(artOnly.card, null, 'art-only local write must not promote unsigned peer card')

    // Peer C connects ONLY to Peer B:
    // - BLAKE2b artwork DOES re-seed transitively (content-addressed & hash-verified).
    // - Unsigned card and detail from Peer A MUST NOT be re-served by Peer B.
    await peerC.connectPeer(peerB.peerKey)
    const cArt = await pollUntil(() => peerC.meta.getArt(art.hash), 15_000)
    assert.ok(cArt, 'Peer C must fetch BLAKE2b-verified art transitively from Peer B')
    assert.deepEqual(cArt.bytes, artBytes)
    assert.equal(cArt.source, `peer:${peerB.peerKey.slice(0, 12)}`)

    const cCard = await peerC.meta.getCard('imdb:tt0137523')
    assert.equal(cCard, null, 'Peer B must not re-serve unsigned peer card to Peer C')
    const cDetail = await peerC.meta.getDetail('imdb:tt0137523')
    assert.equal(cDetail, null, 'Peer B must not re-serve unsigned peer detail to Peer C')

    // Restart Peer B: poisoned unsigned card/detail MUST NOT persist to disk,
    // and Peer B can resolve the authentic card/detail from Honest Peer D.
    await peerB.close()
    peerB = await createNode({ storage: dirB, bootstrap: testnet.bootstrap, worklet: true })
    assert.equal(
      await peerB.meta.getCard('imdb:tt0137523'),
      null,
      'unsigned peer card must not survive restart'
    )
    assert.equal(
      await peerB.meta.getDetail('imdb:tt0137523'),
      null,
      'unsigned peer detail must not survive restart'
    )

    await peerB.connectPeer(honestD.peerKey)
    const honestCard = await pollUntil(() => peerB.meta.getCard('imdb:tt0137523'), 15_000)
    assert.ok(honestCard, 'Peer B must resolve honest card after restart')
    assert.equal(honestCard.title, 'Fight Club')
    const honestDetail = await pollUntil(() => peerB.meta.getDetail('imdb:tt0137523'), 15_000)
    assert.ok(honestDetail, 'Peer B must resolve honest detail after restart')
    assert.equal(honestDetail.synopsis, 'Authentic Fight Club synopsis.')
  }
)
