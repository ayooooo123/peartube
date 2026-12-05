import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'
import { openPeerApi } from '../src/peer-api.js'
import { createPeerCommands } from '../src/peer-commands.js'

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

test(
  'art-only POST /v1/meta/cache stores BLAKE2b art without creating a placeholder card',
  { timeout: 60_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-art-only-cache-'))
    const testnet = await createTestnet(2)
    const node = await createNode({ storage: dir, bootstrap: testnet.bootstrap })
    const srv = createApi({ node })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${srv.address().port}`

    t.after(async () => {
      await new Promise((resolve) => srv.close(resolve))
      await node.close()
      await testnet.destroy()
      rmSync(dir, { recursive: true, force: true })
    })

    const res = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0468569',
        posterBase64: b4a.toString(VALID_PNG, 'base64')
      })
    })
    assert.equal(res.status, 200)
    const body = await res.json()
    assert.equal(body.cached, true)
    assert.match(body.posterHash, /^[0-9a-f]{64}$/)
    assert.equal(body.posterUrl, `/v1/art/${body.posterHash}`)
    assert.equal(body.card, null, 'art-only write-back must not synthesize a placeholder card')

    const artRes = await fetch(`${base}/v1/art/${body.posterHash}`)
    assert.equal(artRes.status, 200)
    assert.deepEqual(b4a.from(await artRes.arrayBuffer()), VALID_PNG)

    const cardRes = await fetch(`${base}/v1/meta/card/imdb:tt0468569`)
    assert.equal(cardRes.status, 404, 'no placeholder card should exist after art-only write-back')

    // Subsequent write with a real title creates the card cleanly.
    const withTitle = await fetch(`${base}/v1/meta/cache`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'imdb:tt0468569',
        kind: 'movie',
        title: 'The Dark Knight',
        year: 2008
      })
    })
    assert.equal(withTitle.status, 200)
    const titled = await withTitle.json()
    assert.equal(titled.card.title, 'The Dark Knight')
  }
)

test(
  'detail-cache enforces strict detailCacheMaxBytes cap alongside entry count and scales under seedFullMetadata',
  { timeout: 60_000 },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'pt-detail-bytecap-'))
    const dirDefault = mkdtempSync(join(tmpdir(), 'pt-detail-defaultcap-'))
    const testnet = await createTestnet(2)
    const node = await createNode({
      storage: dir,
      bootstrap: testnet.bootstrap,
      detailCacheMax: 100,
      detailCacheMaxBytes: 700
    })
    const nodeDefault = await createNode({
      storage: dirDefault,
      bootstrap: testnet.bootstrap,
      worklet: true
    })

    t.after(async () => {
      await Promise.allSettled([node.close(), nodeDefault.close()])
      await testnet.destroy()
      rmSync(dir, { recursive: true, force: true })
      rmSync(dirDefault, { recursive: true, force: true })
    })

    const pad = 'a'.repeat(280)
    node.meta.cacheLocal({ id: 'imdb:tt0000001', detail: { synopsis: `1:${pad}` } })
    node.meta.cacheLocal({ id: 'imdb:tt0000002', detail: { synopsis: `2:${pad}` } })
    assert.ok(await node.meta.getDetail('imdb:tt0000001'))
    assert.ok(await node.meta.getDetail('imdb:tt0000002'))

    // Writing a 3rd ~310-byte record exceeds the 700-byte cap even though entry count (3) << 100.
    node.meta.cacheLocal({ id: 'imdb:tt0000003', detail: { synopsis: `3:${pad}` } })
    assert.equal(
      await node.meta.getDetail('imdb:tt0000001'),
      null,
      'oldest detail must be evicted when total byte budget is exceeded'
    )
    assert.ok(await node.meta.getDetail('imdb:tt0000002'))
    assert.ok(await node.meta.getDetail('imdb:tt0000003'))

    // Default budget scales up under seedFullMetadata.
    assert.equal(
      typeof nodeDefault.meta.cacheLimits,
      'function',
      'node.meta.cacheLimits must be exposed'
    )
    const baseLim = nodeDefault.meta.cacheLimits()
    nodeDefault.meta.setSeedFull(true)
    const seedLim = nodeDefault.meta.cacheLimits()
    assert.ok(
      seedLim.detailMaxBytes > baseLim.detailMaxBytes,
      'seedFullMetadata must expand detailMaxBytes limit'
    )
  }
)

async function pollUntil(fn, ms = 15_000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  return null
}

test(
  'signed Autobee removeKey tombstones are source-scoped, ignore non-existent keys, preserve local cache, and clear on unsubscribe',
  { timeout: 120_000 },
  async (t) => {
    const dirA = mkdtempSync(join(tmpdir(), 'pt-tomb-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-tomb-b-'))
    const dirL = mkdtempSync(join(tmpdir(), 'pt-tomb-l-'))
    const testnet = await createTestnet(4)
    const originA = await createNode({ storage: dirA, bootstrap: testnet.bootstrap })
    const laggingL = await createNode({ storage: dirL, bootstrap: testnet.bootstrap })
    let nodeB = await createNode({
      storage: dirB,
      bootstrap: testnet.bootstrap,
      tombstoneMax: 50
    })
    let peerApi = await openPeerApi({
      node: nodeB,
      storage: dirB,
      preferredPort: 0,
      listen: false
    })
    let originClosed = false

    t.after(async () => {
      await peerApi?.close().catch(() => {})
      const closers = [nodeB?.close(), laggingL.close()]
      if (!originClosed) closers.push(originA.close())
      await Promise.allSettled(closers)
      await testnet.destroy()
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
      rmSync(dirL, { recursive: true, force: true })
    })

    // Origin A creates a signed Autobee channel and publishes tt0111161 (and tt0111162).
    const ch = await originA.meta.createChannel({ alias: 'Signed Origin' })
    await originA.meta.putCard(ch.key, {
      id: 'imdb:tt0111161',
      kind: 'movie',
      title: 'The Shawshank Redemption',
      year: 1994
    })
    await originA.meta.putDetail(ch.key, {
      id: 'imdb:tt0111161',
      synopsis: 'Signed synopsis before removal.'
    })
    await originA.meta.putCard(ch.key, {
      id: 'imdb:tt0111162',
      kind: 'movie',
      title: 'Signed Shared Title',
      year: 1995
    })

    // Subscriber B has its OWN trusted local write-through cache for tt0133093 (never published by Origin A)
    // and tt0111162 (also published by Origin A).
    nodeB.meta.cacheLocal({
      id: 'imdb:tt0133093',
      kind: 'movie',
      title: 'The Matrix (Local)',
      year: 1999,
      detail: { synopsis: 'Subscriber local Matrix detail.' }
    })
    nodeB.meta.cacheLocal({
      id: 'imdb:tt0111162',
      kind: 'movie',
      title: 'Subscriber Local Shared Title',
      year: 1995
    })

    // Lagging Peer L holds stale copies of tt0111161 plus tt0068646 (never published by Origin A).
    laggingL.meta.cacheLocal({
      id: 'imdb:tt0111161',
      kind: 'movie',
      title: 'Stale Shawshank',
      year: 1994,
      detail: { synopsis: 'Stale lagging peer synopsis.' }
    })
    laggingL.meta.cacheLocal({
      id: 'imdb:tt0068646',
      kind: 'movie',
      title: 'The Godfather',
      year: 1972
    })

    // Peer B subscribes via production peer-commands (persisting metaSources in settings.json).
    const commands = createPeerCommands(() => peerApi.state)
    assert.equal(commands.has('meta.sources.add'), true, 'HRPC meta.sources.add must exist')
    await commands.dispatchControl('meta.sources.add', { key: ch.key })
    await nodeB.connectPeer(originA.peerKey)
    await nodeB.connectPeer(laggingL.peerKey)

    const synced = await pollUntil(async () => {
      const c = await nodeB.meta.getCard('imdb:tt0111161')
      return c?.source === ch.key ? c : null
    }, 15_000)
    assert.ok(synced, 'Peer B must sync signed card from Origin A')
    assert.equal(synced.title, 'The Shawshank Redemption')

    // Origin A tries to remove keys it NEVER published (tt0133093, tt0068646) AND keys it DID publish (tt0111161, tt0111162).
    await originA.meta.removeKey(ch.key, 'card/imdb:tt0133093')
    await originA.meta.removeKey(ch.key, 'detail/imdb:tt0133093')
    await originA.meta.removeKey(ch.key, 'card/imdb:tt0068646')
    await originA.meta.removeKey(ch.key, 'card/imdb:tt0111162')
    await originA.meta.removeKey(ch.key, 'card/imdb:tt0111161')
    await originA.meta.removeKey(ch.key, 'detail/imdb:tt0111161')

    // 1. Same-process suppression: tt0111161 is suppressed even with Lagging Peer L connected.
    const suppressed = await pollUntil(
      async () =>
        (await nodeB.meta.getCard('imdb:tt0111161')) === null &&
        (await nodeB.meta.getDetail('imdb:tt0111161')) === null,
      15_000
    )
    assert.ok(suppressed, 'Peer B must apply signed removal tombstones for keys source published')

    // Non-existent key removals MUST NOT create tombstones or delete subscriber's own local disk cache.
    const tombPath = join(dirB, 'meta-tombstones.json')
    assert.equal(existsSync(tombPath), true, 'meta-tombstones.json must be persisted on disk')
    assert.equal(statSync(tombPath).mode & 0o777, 0o600)
    const persisted = JSON.parse(readFileSync(tombPath, 'utf8'))
    assert.ok(
      persisted.some((p) => Array.isArray(p) && p[0] === ch.key && p[1] === 'card/imdb:tt0111161'),
      'source-scoped card tombstone must be persisted'
    )
    assert.ok(
      persisted.some(
        (p) => Array.isArray(p) && p[0] === ch.key && p[1] === 'detail/imdb:tt0111161'
      ),
      'source-scoped detail tombstone must be persisted'
    )
    assert.equal(
      persisted.some(
        (p) =>
          p[1] === 'card/imdb:tt0133093' ||
          p[1] === 'detail/imdb:tt0133093' ||
          p[1] === 'card/imdb:tt0068646'
      ),
      false,
      'removing keys never published by source must not create tombstones'
    )

    // Subscriber's own local disk cache is untouched for both unpublished (tt0133093) and shared (tt0111162) IDs.
    const localMatrix = await nodeB.meta.getCard('imdb:tt0133093')
    assert.equal(localMatrix?.source, 'local-cache')
    assert.equal(localMatrix?.title, 'The Matrix (Local)')
    const localMatrixDetail = await nodeB.meta.getDetail('imdb:tt0133093')
    assert.equal(localMatrixDetail?.synopsis, 'Subscriber local Matrix detail.')
    const localShared = await nodeB.meta.getCard('imdb:tt0111162')
    assert.equal(localShared?.source, 'local-cache')
    assert.equal(localShared?.title, 'Subscriber Local Shared Title')

    // 2. Restart Peer B via production openPeerApi (which re-adds metaSources from settings.json on reopen).
    originClosed = true
    await originA.close()
    await peerApi.close()
    peerApi = null
    await nodeB.close()

    nodeB = await createNode({
      storage: dirB,
      bootstrap: testnet.bootstrap,
      tombstoneMax: 50
    })
    peerApi = await openPeerApi({
      node: nodeB,
      storage: dirB,
      preferredPort: 0,
      listen: false
    })
    assert.ok(
      nodeB.meta.listSources().some((s) => s.key === ch.key),
      'openPeerApi startup must re-add persisted metaSources'
    )

    await nodeB.connectPeer(laggingL.peerKey)
    const liveCard = await pollUntil(() => nodeB.meta.getCard('imdb:tt0068646'), 15_000)
    assert.ok(liveCard, 'restarted Peer B must resolve unpublished key from Lagging Peer L')
    assert.equal(liveCard.title, 'The Godfather')

    assert.equal(
      await nodeB.meta.getCard('imdb:tt0111161'),
      null,
      'persisted source-scoped tombstone must suppress deleted card from lagging peer after restart'
    )
    assert.equal(
      await nodeB.meta.getDetail('imdb:tt0111161'),
      null,
      'persisted source-scoped tombstone must suppress deleted detail from lagging peer after restart'
    )

    // 3. Unsubscribing from Origin A (removeSource via meta.sources.delete) drops its tombstones in memory and on disk.
    const commands2 = createPeerCommands(() => peerApi.state)
    const delRes = await commands2.dispatchControl('meta.sources.delete', { key: ch.key })
    assert.equal(delRes.removed, true)
    const afterUnsub = JSON.parse(readFileSync(tombPath, 'utf8'))
    assert.equal(
      afterUnsub.some((p) => p[0] === ch.key),
      false,
      'unsubscribing from a source must purge its tombstones from disk'
    )
    const unblockedInMem = await pollUntil(() => nodeB.meta.getCard('imdb:tt0111161'), 15_000)
    assert.ok(unblockedInMem, 'unsubscribing must lift source-scoped tombstone in-memory')
    assert.equal(unblockedInMem.title, 'Stale Shawshank')

    // Confirm unsubscribe cleanup survives restart too.
    await peerApi.close()
    peerApi = null
    await nodeB.close()
    nodeB = await createNode({
      storage: dirB,
      bootstrap: testnet.bootstrap,
      tombstoneMax: 3
    })
    peerApi = await openPeerApi({
      node: nodeB,
      storage: dirB,
      preferredPort: 0,
      listen: false
    })
    assert.equal(nodeB.meta.listSources().length, 0)
    await nodeB.connectPeer(laggingL.peerKey)
    const unblockedAfterRestart = await pollUntil(
      () => nodeB.meta.getCard('imdb:tt0111161'),
      15_000
    )
    assert.ok(
      unblockedAfterRestart,
      'unsubscribed source tombstones must remain cleared across restart'
    )

    // 4. Verify tombstone store enforces tombstoneMax bound (3).
    const localCh = await nodeB.meta.createChannel({ alias: 'Bound Check' })
    for (const id of ['imdb:tt0000010', 'imdb:tt0000011', 'imdb:tt0000012', 'imdb:tt0000013']) {
      await nodeB.meta.putCard(localCh.key, { id, kind: 'movie', title: id })
      await nodeB.meta.removeKey(localCh.key, `card/${id}`)
    }
    const bounded = JSON.parse(readFileSync(tombPath, 'utf8'))
    assert.equal(bounded.length, 3, 'tombstone file must stay bounded by tombstoneMax')
    assert.deepEqual(bounded, [
      [localCh.key, 'card/imdb:tt0000011'],
      [localCh.key, 'card/imdb:tt0000012'],
      [localCh.key, 'card/imdb:tt0000013']
    ])
  }
)
