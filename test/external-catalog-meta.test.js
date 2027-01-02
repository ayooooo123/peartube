import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createCatalogService } from '../src/external/catalog.js'

const VALID_PNG = b4a.from(
  '89504e470d0a1a0a0000000d494844520000000200000003080600000072b60d240000000b49444154789c636000020000050001e226059b0000000049454e44ae426082',
  'hex'
)

const MATRIX_META = {
  id: 'tt0133093',
  type: 'movie',
  name: 'The Matrix',
  releaseInfo: '1999',
  imdbRating: '8.7',
  runtime: '136 min',
  genres: ['Action', 'Sci-Fi'],
  description: 'Enriched movie synopsis from Cinemeta.',
  cast: ['Keanu Reeves', 'Laurence Fishburne'],
  director: ['Lana Wachowski']
}

const BB_META_BASE = {
  id: 'tt0903747',
  type: 'series',
  name: 'Breaking Bad',
  releaseInfo: '2008-2013',
  imdbRating: '9.5',
  runtime: '49 min',
  genres: ['Crime', 'Drama'],
  cast: ['Bryan Cranston', 'Aaron Paul'],
  director: ['Vince Gilligan']
}

async function setupCatalogHarness(t, prefix, { seriesMeta, serveCatalog = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const testnet = await createTestnet(2)
  const node = await createNode({ storage: dir, bootstrap: testnet.bootstrap })
  let cinemetaHits = 0
  let posterHits = 0
  const sendJson = (res, obj) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(obj))
  }
  const srv = createServer((req, res) => {
    if (serveCatalog && req.url === '/poster/tt0903747.png') {
      posterHits++
      res.writeHead(200, {
        'content-type': 'image/png',
        'content-length': String(VALID_PNG.byteLength)
      })
      res.end(VALID_PNG)
      return
    }
    if (serveCatalog && req.url === '/catalog/movie/top.json') {
      cinemetaHits++
      return sendJson(res, {
        metas: [{ ...MATRIX_META, description: 'Wake up, Neo.' }]
      })
    }
    if (req.url === '/meta/movie/tt0133093.json') {
      cinemetaHits++
      return sendJson(res, { meta: MATRIX_META })
    }
    if (req.url === '/meta/series/tt0903747.json') {
      cinemetaHits++
      const base = `http://127.0.0.1:${srv.address().port}`
      return sendJson(res, { meta: { ...BB_META_BASE, ...seriesMeta(base) } })
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const cinemetaUrl = `http://127.0.0.1:${srv.address().port}`
  t.after(async () => {
    await new Promise((resolve) => srv.close(resolve))
    await node.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    node,
    cinemetaUrl,
    getCinemetaHits: () => cinemetaHits,
    getPosterHits: () => posterHits
  }
}

test(
  'src/external/catalog.js maps P2P wire fields accurately and writes external fetches through to node.meta.cacheLocal',
  { timeout: 60_000 },
  async (t) => {
    const { node, cinemetaUrl, getCinemetaHits, getPosterHits } = await setupCatalogHarness(
      t,
      'pt-catalog-meta-',
      {
        serveCatalog: true,
        seriesMeta: (base) => ({
          description: 'A chemistry teacher turns to cooking.',
          poster: `${base}/poster/tt0903747.png`,
          videos: [
            { season: 0, episode: 1, name: 'Pilot Special' },
            { season: 1, episode: 1, name: 'Pilot' },
            { season: 1, episode: 2, name: 'Cat in the Bag' }
          ]
        })
      }
    )

    let clearnetBlocked = false
    const catalog = createCatalogService({
      getNode: () => node,
      getCinemetaUrl: () => cinemetaUrl,
      isClearnetBlocked: () => clearnetBlocked,
      allowPrivate: true
    })

    const browsed = await catalog.browse({ type: 'movie', list: 'top' })
    assert.equal(browsed.source, 'cinemeta')
    assert.equal(browsed.items.length, 1)
    const cachedBrowseCard = await node.meta.getCard('imdb:tt0133093')
    assert.ok(cachedBrowseCard, 'browse must write card through to node.meta.cacheLocal')
    assert.equal(cachedBrowseCard.title, 'The Matrix')
    assert.equal(cachedBrowseCard.year, 1999)
    assert.equal(cachedBrowseCard.ratingX10, 87)
    assert.equal(cachedBrowseCard.runtimeMin, 136)
    assert.deepEqual(cachedBrowseCard.genres, ['Action', 'Sci-Fi'])

    const extDetail = await catalog.titleDetail('imdb:tt0903747', { type: 'series' })
    assert.equal(extDetail.source, 'cinemeta')
    assert.equal(extDetail.title, 'Breaking Bad')
    assert.equal(extDetail.episodes.length, 3)

    for (let i = 0; i < 30; i++) {
      const c = await node.meta.getCard('imdb:tt0903747')
      if (c?.posterHash) break
      await new Promise((r) => setTimeout(r, 50))
    }
    const posterHits = getPosterHits()
    assert.ok(posterHits >= 1, 'poster art write-through must fetch poster bytes')

    clearnetBlocked = true
    const hitsBeforeP2p = getCinemetaHits()
    const catalogP2pOnly = createCatalogService({
      getNode: () => node,
      getCinemetaUrl: () => cinemetaUrl,
      isClearnetBlocked: () => true,
      allowPrivate: true
    })
    const p2pDetail = await catalogP2pOnly.titleDetail('imdb:tt0903747', { type: 'series' })
    const cinemetaHits = getCinemetaHits()
    assert.equal(cinemetaHits, hitsBeforeP2p, 'P2P-only titleDetail must make zero clearnet calls')
    assert.equal(p2pDetail.source, 'p2p')
    assert.equal(p2pDetail.title, 'Breaking Bad')
    assert.equal(p2pDetail.type, 'series')
    assert.equal(p2pDetail.year, 2008)
    assert.equal(p2pDetail.rating, '9.5')
    assert.equal(p2pDetail.runtime, '49 min')
    assert.deepEqual(p2pDetail.genres, ['Crime', 'Drama'])
    assert.equal(p2pDetail.description, 'A chemistry teacher turns to cooking.')
    assert.deepEqual(p2pDetail.cast, ['Bryan Cranston', 'Aaron Paul'])
    assert.deepEqual(p2pDetail.director, ['Vince Gilligan'])
    assert.match(p2pDetail.poster, /^\/v1\/art\/[0-9a-f]{64}$/)
    assert.equal(p2pDetail.episodes.length, 3)
    assert.equal(p2pDetail.episodes[0].season, 0)
    assert.equal(p2pDetail.episodes[0].episode, 1)
    assert.equal(p2pDetail.episodes[0].title, 'Pilot Special')
    assert.equal(p2pDetail.episodes[1].season, 1)
    assert.equal(p2pDetail.episodes[1].episode, 1)
    assert.equal(p2pDetail.episodes[1].title, 'Pilot')
    assert.equal(p2pDetail.episodes[2].title, 'Cat in the Bag')
  }
)

test(
  'src/external/catalog.js enriches card-only P2P hits (!p2pDetail) from Cinemeta while preserving P2P art',
  { timeout: 60_000 },
  async (t) => {
    const { node, cinemetaUrl, getCinemetaHits } = await setupCatalogHarness(
      t,
      'pt-catalog-enrich-',
      {
        seriesMeta: () => ({
          description: 'Enriched synopsis from Cinemeta.',
          videos: [
            { season: 0, episode: 1, name: 'Special 1' },
            { season: 1, episode: 1, name: 'Pilot' }
          ]
        })
      }
    )

    const cached = node.meta.cacheLocal({
      id: 'imdb:tt0903747',
      kind: 'series',
      title: 'Breaking Bad',
      year: 2008,
      ratingX10: 95,
      runtimeMin: 49,
      genres: ['Crime', 'Drama'],
      posterBytes: VALID_PNG
    })
    assert.equal(await node.meta.getDetail('imdb:tt0903747'), null)

    const catalog = createCatalogService({
      getNode: () => node,
      getCinemetaUrl: () => cinemetaUrl,
      isClearnetBlocked: () => false,
      allowPrivate: true
    })

    const enriched = await catalog.titleDetail('imdb:tt0903747', { type: 'series' })
    let cinemetaHits = getCinemetaHits()
    assert.equal(cinemetaHits, 1, 'card-only P2P hit must enrich detail via Cinemeta')
    assert.equal(enriched.source, 'cinemeta')
    assert.equal(enriched.poster, `/v1/art/${cached.posterHash}`)
    assert.equal(enriched.description, 'Enriched synopsis from Cinemeta.')
    assert.deepEqual(enriched.cast, ['Bryan Cranston', 'Aaron Paul'])
    assert.deepEqual(enriched.director, ['Vince Gilligan'])
    assert.equal(enriched.episodes.length, 2)
    assert.equal(enriched.episodes[0].season, 0)
    assert.equal(enriched.episodes[0].title, 'Special 1')

    const storedDetail = await node.meta.getDetail('imdb:tt0903747')
    assert.ok(storedDetail, 'enriched detail must be written back to node.meta')
    assert.equal(storedDetail.synopsis, 'Enriched synopsis from Cinemeta.')

    const cachedMovie = node.meta.cacheLocal({
      id: 'imdb:tt0133093',
      kind: 'movie',
      title: 'The Matrix',
      year: 1999,
      ratingX10: 87,
      runtimeMin: 136,
      genres: ['Action', 'Sci-Fi'],
      posterBytes: VALID_PNG
    })
    assert.equal(await node.meta.getDetail('imdb:tt0133093'), null)

    const enrichedMovie = await catalog.titleDetail('imdb:tt0133093', { type: 'movie' })
    cinemetaHits = getCinemetaHits()
    assert.equal(cinemetaHits, 2, 'card-only movie P2P hit must enrich detail via !p2pDetail')
    assert.equal(enrichedMovie.source, 'cinemeta')
    assert.equal(enrichedMovie.poster, `/v1/art/${cachedMovie.posterHash}`)
    assert.equal(enrichedMovie.description, 'Enriched movie synopsis from Cinemeta.')
    assert.deepEqual(enrichedMovie.cast, ['Keanu Reeves', 'Laurence Fishburne'])
    assert.deepEqual(enrichedMovie.director, ['Lana Wachowski'])

    const storedMovieDetail = await node.meta.getDetail('imdb:tt0133093')
    assert.ok(storedMovieDetail, 'enriched movie detail must be written back to node.meta')
    assert.equal(storedMovieDetail.synopsis, 'Enriched movie synopsis from Cinemeta.')
  }
)
