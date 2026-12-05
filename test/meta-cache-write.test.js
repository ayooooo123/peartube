import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'

const VALID_PNG = b4a.from(
  '89504e470d0a1a0a0000000d494844520000000200000003080600000072b60d240000000b49444154789c636000020000050001e226059b0000000049454e44ae426082',
  'hex'
)
// Minimal valid WebP VP8L header (16x12) accepted by sniffArtHeader.
const VALID_WEBP = (() => {
  const buf = b4a.alloc(28)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(20, 4)
  buf.write('WEBPVP8L', 8, 'latin1')
  buf.writeUInt32LE(8, 16)
  buf[20] = 0x2f
  const bits = ((16 - 1) & 0x3fff) | (((12 - 1) & 0x3fff) << 14)
  buf.writeUInt32LE(bits >>> 0, 21)
  return buf
})()

async function until(fn, ms, label) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`Timed out after ${ms}ms waiting for ${label}`)
}

test(
  'POST /v1/meta/cache stores downscaled poster/card on disk and serves connected peers over P2P',
  { timeout: 60_000 },
  async (t) => {
    const dirA = mkdtempSync(join(tmpdir(), 'pt-meta-cache-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-meta-cache-b-'))
    const testnet = await createTestnet(3)
    const nodeA = await createNode({ storage: dirA, bootstrap: testnet.bootstrap })
    const nodeB = await createNode({
      storage: dirB,
      bootstrap: testnet.bootstrap,
      tracker: nodeA.status().channel
    })
    const srv = createApi({ node: nodeA })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${srv.address().port}`

    t.after(async () => {
      await new Promise((resolve) => srv.close(resolve))
      await Promise.allSettled([nodeB.close(), nodeA.close()])
      await testnet.destroy()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    })

    // 1. Write poster + card metadata via POST /v1/meta/cache.
    const putPoster = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'tt0133093',
        kind: 'movie',
        title: 'The Matrix',
        year: 1999,
        ratingX10: 87,
        genres: ['Action', 'Sci-Fi'],
        posterBase64: b4a.toString(VALID_PNG, 'base64')
      })
    })
    assert.equal(putPoster.status, 200)
    const posterReply = await putPoster.json()
    assert.equal(posterReply.cached, true)
    assert.equal(posterReply.id, 'imdb:tt0133093')
    assert.match(posterReply.posterHash, /^[0-9a-f]{64}$/)
    assert.equal(posterReply.posterUrl, `/v1/art/${posterReply.posterHash}`)

    // 2. Second write adding backdropBase64 merges cleanly without dropping posterHash or title.
    const putBackdrop = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0133093',
        backdropBase64: b4a.toString(VALID_WEBP, 'base64')
      })
    })
    assert.equal(putBackdrop.status, 200)
    const backdropReply = await putBackdrop.json()
    assert.equal(backdropReply.posterHash, posterReply.posterHash)
    assert.match(backdropReply.backdropHash, /^[0-9a-f]{64}$/)
    assert.equal(backdropReply.card.title, 'The Matrix')
    assert.equal(backdropReply.card.year, 1999)

    // 3. Local GET /v1/meta/card and GET /v1/art serve the cached card & immutable artwork bytes.
    const cardRes = await fetch(`${base}/v1/meta/card/imdb:tt0133093`)
    assert.equal(cardRes.status, 200)
    const card = await cardRes.json()
    assert.equal(card.source, 'local-cache')
    assert.equal(card.posterUrl, `/v1/art/${posterReply.posterHash}`)
    assert.equal(card.backdropUrl, `/v1/art/${backdropReply.backdropHash}`)

    const artRes = await fetch(`${base}/v1/art/${posterReply.posterHash}`)
    assert.equal(artRes.status, 200)
    assert.equal(artRes.headers.get('content-type'), 'image/png')
    assert.deepEqual(b4a.from(await artRes.arrayBuffer()), VALID_PNG)

    // 4. Rejects non-image payloads with 400.
    const badRes = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0133093',
        posterBase64: b4a.toString(b4a.from('not-an-image'), 'base64')
      })
    })
    assert.equal(badRes.status, 400)

    // 5. Connected peer B (with zero subscribed metadata channels) resolves card & art from node A over P2P!
    await until(() => nodeB.peerConnections().size > 0, 20_000, 'nodeB connects to nodeA')
    const peerCard = await until(
      () => nodeB.meta.getCard('imdb:tt0133093'),
      15_000,
      'nodeB fetches cached card over P2P'
    )
    assert.equal(peerCard.id, 'imdb:tt0133093')
    assert.equal(peerCard.title, 'The Matrix')
    assert.equal(peerCard.posterHash, posterReply.posterHash)

    const peerArt = await nodeB.meta.getArt(posterReply.posterHash)
    assert.ok(peerArt, 'nodeB must fetch BLAKE2b-verified poster bytes from nodeA over P2P')
    assert.deepEqual(peerArt.bytes, VALID_PNG)
  }
)

test(
  'disk detail-cache persists across restart, enforces LRU eviction, and yields to signed Autobee catalogs',
  { timeout: 60_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-detail-cache-'))
    const testnet = await createTestnet(2)
    let node = await createNode({
      storage: dir,
      bootstrap: testnet.bootstrap,
      detailCacheMax: 2
    })
    const srv = createApi({ node })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${srv.address().port}`

    t.after(async () => {
      await new Promise((resolve) => srv.close(resolve))
      if (node) await node.close().catch(() => {})
      await testnet.destroy()
      rmSync(dir, { recursive: true, force: true })
    })

    // 1. Write 2 details via POST /v1/meta/cache (including detail-only payload without title/art).
    const put1 = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0133093',
        detail: {
          synopsis: 'Cached Matrix synopsis.',
          cast: ['Keanu Reeves'],
          directors: ['Lana Wachowski'],
          tags: ['Sci-Fi'],
          items: [
            {
              label: 'Feature',
              subId: 'imdb:tt0133093:s01e01',
              season: 1,
              number: 1,
              runtimeMin: 136
            }
          ],
          externalIds: [{ key: 'imdb', value: 'tt0133093' }]
        }
      })
    })
    assert.equal(put1.status, 200)
    const r1 = await put1.json()
    assert.equal(r1.detail.synopsis, 'Cached Matrix synopsis.')
    assert.equal(r1.detail.source, 'local-cache')

    const put2 = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0083658',
        detail: { synopsis: 'Cached Blade Runner synopsis.', cast: ['Harrison Ford'] }
      })
    })
    assert.equal(put2.status, 200)

    // Touch tt0133093 so tt0083658 becomes oldest.
    const touched = await node.meta.getDetail('imdb:tt0133093')
    assert.equal(touched.synopsis, 'Cached Matrix synopsis.')

    // Writing a 3rd detail evicts oldest (tt0083658) while keeping tt0133093 and tt0903747.
    const put3 = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0903747',
        detail: { synopsis: 'Cached Breaking Bad synopsis.', cast: ['Bryan Cranston'] }
      })
    })
    assert.equal(put3.status, 200)
    assert.equal(await node.meta.getDetail('imdb:tt0083658'), null, 'LRU must evict oldest detail')
    assert.equal((await node.meta.getDetail('imdb:tt0133093')).synopsis, 'Cached Matrix synopsis.')
    assert.equal(
      (await node.meta.getDetail('imdb:tt0903747')).synopsis,
      'Cached Breaking Bad synopsis.'
    )

    // 2. Rejects out-of-bounds detail payload with 400 (wire bounds enforcement).
    const badDetail = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0133093',
        detail: { cast: Array.from({ length: 80 }, (_, i) => `Actor ${i}`) }
      })
    })
    assert.equal(badDetail.status, 400)

    // 3. Persistence across node close + reopen.
    await node.close()
    node = await createNode({ storage: dir, bootstrap: testnet.bootstrap, detailCacheMax: 2 })
    const afterRestart = await node.meta.getDetail('imdb:tt0133093')
    assert.ok(afterRestart, 'detail-cache must persist across node restart')
    assert.equal(afterRestart.synopsis, 'Cached Matrix synopsis.')
    assert.equal(afterRestart.source, 'local-cache')

    // 4. Signed Autobee catalog ALWAYS wins over opportunistic local-cache.
    const ch = await node.meta.createChannel({ alias: 'Signed Catalog' })
    await node.meta.putDetail(ch.key, {
      id: 'imdb:tt0133093',
      synopsis: 'Signed Autobee Matrix synopsis.',
      cast: ['Keanu Reeves', 'Carrie-Anne Moss']
    })
    const signedDetail = await node.meta.getDetail('imdb:tt0133093')
    assert.equal(signedDetail.synopsis, 'Signed Autobee Matrix synopsis.')
    assert.equal(signedDetail.source, ch.key)
  }
)
