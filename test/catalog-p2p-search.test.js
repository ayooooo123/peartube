import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createCatalogService } from '../src/external/catalog.js'

test('P2P-only catalog search uses a followed snapshot', { timeout: 45_000 }, async (t) => {
  const network = await createTestnet(3)
  const root = mkdtempSync(join(tmpdir(), 'pt-catalog-search-'))
  const publisher = await createNode({
    storage: join(root, 'publisher'),
    bootstrap: network.bootstrap
  })
  const reader = await createNode({
    storage: join(root, 'reader'),
    bootstrap: network.bootstrap,
    worklet: true
  })
  const requests = []
  const server = createServer((req, res) => {
    requests.push(req.url)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ metas: [{ id: 'tt1234567', name: 'Cinemeta result' }] }))
  })
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    await Promise.all([reader.close(), publisher.close()])
    await network.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const catalog = createCatalogService({
    getNode: () => reader,
    getCinemetaUrl: () => `http://127.0.0.1:${server.address().port}`,
    isClearnetBlocked: reader.meta.isP2pOnly,
    allowPrivate: true
  })

  const channel = await publisher.meta.createChannel({ alias: 'Movie catalog' })
  const posterHash = 'ab'.repeat(32)
  const matrix = {
    id: 'imdb:tt0133093',
    title: 'The Matrix',
    subtitle: 'Sci-Fi',
    year: 1999,
    posterHash,
    score: 950
  }
  const more = Array.from({ length: 60 }, (_, i) => ({
    id: `imdb:tt${2000000 + i}`,
    title: `The Matrix ${i}`,
    score: 100 - i
  }))
  const series = { id: 'imdb:tt0106062', title: 'Matrix', year: 1993 }
  const unrelated = { id: 'discogs:12345', title: 'Matrix', score: 999 }
  await publisher.meta.publishSearchSnapshot(channel.key, {
    buckets: [
      { kind: 'movie', prefix: 'mat', hits: [matrix, unrelated, ...more] },
      { kind: 'series', prefix: 'mat', hits: [series] }
    ],
    titleCount: 63
  })
  reader.meta.setP2pOnly(true)
  await reader.meta.addSource(channel.uri)
  await t.waitFor(
    async () => {
      const hits = await reader.meta.searchIndex('movie', 'mat')
      const hit = hits.find((item) => item.id === matrix.id)
      assert.equal(hit?.source, channel.key)
      assert.equal(hit.posterHash, posterHash)
    },
    { timeout: 25_000 }
  )
  t.diagnostic('Control: the follower found The Matrix and its poster hash in the peer index')

  const query = { type: 'movie', query: 'mat' }
  await t.test(
    'cold query returns a catalog page with local artwork and library flags',
    async () => {
      const page = await catalog.browse(query)
      assert.equal(page.items.length, 60)
      assert.equal(page.source, 'p2p')
      assert.deepEqual(page.items[0], {
        imdbId: 'tt0133093',
        id: matrix.id,
        type: 'movie',
        title: matrix.title,
        year: 1999,
        rating: '',
        runtime: '',
        genres: [],
        description: 'Sci-Fi',
        poster: `/v1/art/${posterHash}`,
        backdrop: '/v1/backdrop/tt0133093',
        inLibrary: false,
        savedLocally: false,
        libraryCopies: 0
      })
      assert.equal(page.items.at(-1).id, more[58].id)
      // `skip` is the catalog page offset, not a test marker.
      const browseFrom = (skip) => catalog.browse({ ...query, skip })
      const next = await browseFrom(60)
      assert.deepEqual(
        next.items.map((item) => item.id),
        [more[59].id]
      )
      assert.deepEqual((await browseFrom(61)).items, [])
      const shows = await catalog.browse({ type: 'series', query: ' mat ' })
      assert.deepEqual(
        shows.items.map((item) => [item.id, item.type]),
        [[series.id, 'series']]
      )
      assert.deepEqual(requests, [])
    }
  )

  await t.test('switching modes bypasses a warm Cinemeta cache without fallback', async () => {
    reader.meta.setP2pOnly(false)
    const warm = await catalog.browse(query)
    assert.equal(warm.items[0].title, 'Cinemeta result')
    assert.deepEqual(await catalog.browse(query), warm)
    assert.equal((await catalog.browse()).source, 'cinemeta')
    const expected = ['/catalog/movie/top/search=mat.json', '/catalog/movie/top.json']
    assert.deepEqual(requests, expected)

    reader.meta.setP2pOnly(true)
    assert.equal((await catalog.browse(query)).items[0]?.id, matrix.id)
    assert.deepEqual((await catalog.browse({ query: 'missing' })).items, [])
    assert.deepEqual((await catalog.browse()).items, [])
    assert.deepEqual(requests, expected)
    reader.meta.setP2pOnly(false)
    assert.deepEqual(await catalog.browse(query), warm)
    assert.deepEqual(requests, expected)
  })
})
