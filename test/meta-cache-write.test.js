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
    const posterRes = await fetch(`${base}/v1/poster/tt0133093`, { redirect: 'manual' })
    assert.equal(posterRes.status, 200)
    assert.deepEqual(b4a.from(await posterRes.arrayBuffer()), VALID_PNG)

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
