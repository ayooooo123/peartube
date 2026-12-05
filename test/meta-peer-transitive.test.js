import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-meta-transitive-'))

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
  'transitive peer re-seeding: Peer A -> Peer B -> Peer A disconnects -> Peer C fetches card, detail, and art from Peer B',
  { timeout: 120_000 },
  async (t) => {
    const dirA = tmp()
    const dirB = tmp()
    const dirC = tmp()
    const testnet = await createTestnet(4)
    const peerA = await createNode({ storage: dirA, bootstrap: testnet.bootstrap })
    const peerB = await createNode({ storage: dirB, bootstrap: testnet.bootstrap, worklet: true })
    const peerC = await createNode({ storage: dirC, bootstrap: testnet.bootstrap, worklet: true })
    let peerAClosed = false

    t.after(async () => {
      const closers = [peerC.close(), peerB.close()]
      if (!peerAClosed) closers.push(peerA.close())
      await Promise.allSettled(closers)
      await testnet.destroy()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
      rmSync(dirC, { recursive: true, force: true })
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

    const bCard = await pollUntil(() => peerB.meta.getCard('imdb:tt0137523'), 15_000)
    assert.ok(bCard, 'Peer B must fetch card from Peer A')
    assert.equal(bCard.title, 'Fight Club')
    const bDetail = await pollUntil(() => peerB.meta.getDetail('imdb:tt0137523'), 15_000)
    assert.ok(bDetail, 'Peer B must fetch detail from Peer A')
    assert.equal(bDetail.synopsis, 'An insomniac office worker forms an underground club.')
    const bArt = await pollUntil(() => peerB.meta.getArt(art.hash), 15_000)
    assert.ok(bArt, 'Peer B must fetch art from Peer A')
    assert.deepEqual(bArt.bytes, artBytes)

    // Peer A disconnects completely!
    peerAClosed = true
    await peerA.close()

    // Peer C connects ONLY to Peer B (zero metaSources) and retrieves card, detail, and art transitively!
    await peerC.connectPeer(peerB.peerKey)
    assert.equal(peerC.meta.listSources().length, 0)

    const cCard = await pollUntil(() => peerC.meta.getCard('imdb:tt0137523'), 4_000)
    assert.ok(cCard, 'Peer C must fetch card transitively from Peer B')
    assert.equal(cCard.title, 'Fight Club')
    assert.equal(cCard.posterHash, art.hash)
    assert.equal(cCard.source, `peer:${peerB.peerKey.slice(0, 12)}`)

    const cDetail = await pollUntil(() => peerC.meta.getDetail('imdb:tt0137523'), 4_000)
    assert.ok(cDetail, 'Peer C must fetch detail transitively from Peer B')
    assert.equal(cDetail.synopsis, 'An insomniac office worker forms an underground club.')
    assert.deepEqual(cDetail.directors, ['David Fincher'])
    assert.equal(cDetail.source, `peer:${peerB.peerKey.slice(0, 12)}`)

    const cArt = await pollUntil(() => peerC.meta.getArt(art.hash), 4_000)
    assert.ok(cArt, 'Peer C must fetch art transitively from Peer B')
    assert.deepEqual(cArt.bytes, artBytes)
    assert.equal(cArt.source, `peer:${peerB.peerKey.slice(0, 12)}`)
  }
)
