import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createCatalogService } from '../src/external/catalog.js'
import {
  DISCOVER_GENRES,
  DISCOVER_MOVIE_SHELF_SPECS,
  DISCOVER_SERIES_SHELF_SPECS,
  HOME_SHELF_SPECS,
  buildRecommendationSpecs,
  deduplicateShelves,
  mergePageItems,
  rankGenreSimilar,
  shuffleForSession
} from '../src/external/shelves.js'
import { createApi } from '../src/http.js'
import { createPeerCommands } from '../src/peer-commands.js'
import { closeHttpServer, listenHttp } from './helpers/common.mjs'

async function reqJson(port, method, path, body = null) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    ...(body ? { body: JSON.stringify(body) } : {})
  })
  const text = await res.text()
  return { status: res.status, data: text ? JSON.parse(text) : null }
}

function makeItem(n, type = 'movie', genres = ['Action']) {
  const tt = `tt${String(1000000 + n)}`
  return {
    imdb_id: tt,
    id: tt,
    type,
    name: `${type === 'series' ? 'Show' : 'Movie'} ${n}`,
    releaseInfo: String(2015 + (n % 10)),
    imdbRating: String((6.5 + (n % 30) * 0.1).toFixed(1)),
    genres,
    description: `Synopsis for item ${n}`
  }
}

async function startMockCinemeta(t, handler) {
  const hits = []
  const srv = createServer((req, res) => {
    hits.push(req.url)
    const reply = handler(req.url)
    if (!reply) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({}))
      return
    }
    res.writeHead(reply.status || 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply.body))
  })
  const { port } = await listenHttp(srv)
  t.after(() => closeHttpServer(srv))
  return { url: `http://127.0.0.1:${port}`, hits }
}

test('shuffleForSession is deterministic per (seed, scope) and pure', () => {
  const input = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
  const pageScope = (skip) => ['home_trending_movies', 'skip', skip].join(':')
  const firstPage = pageScope(0)
  const a1 = shuffleForSession(input, '42', firstPage)
  const a2 = shuffleForSession(input, 42, firstPage)
  const b = shuffleForSession(input, 42, pageScope(60))
  const c = shuffleForSession(input, 99, firstPage)
  const unshuffled = shuffleForSession(input, '', firstPage)

  assert.deepEqual(a1, a2, 'same numeric/string seed & scope produce identical order')
  assert.notDeepEqual(a1, input, 'seeded shuffle permutes list')
  assert.notDeepEqual(a1, b, 'different scope produces different order')
  assert.notDeepEqual(a1, c, 'different seed produces different order')
  assert.deepEqual(unshuffled, input, 'empty seed preserves original order')
  assert.deepEqual(
    [...a1].sort((x, y) => x - y),
    input,
    'shuffle is a bijection'
  )
})

test('deduplicateShelves and mergePageItems enforce zero duplicates across shelves', () => {
  const i1 = {
    imdbId: 'tt0000001',
    id: 'imdb:tt0000001',
    type: 'movie',
    title: 'Alpha',
    year: 2020
  }
  const i2 = { imdbId: 'tt0000002', id: 'imdb:tt0000002', type: 'movie', title: 'Beta', year: 2021 }
  const i3 = {
    imdbId: 'tt0000003',
    id: 'imdb:tt0000003',
    type: 'movie',
    title: 'Gamma',
    year: 2022
  }
  const i4 = {
    imdbId: 'tt0000004',
    id: 'imdb:tt0000004',
    type: 'movie',
    title: 'Delta',
    year: 2023
  }

  const deduped = deduplicateShelves(
    [
      { id: 's1', items: [i1, i2] },
      { id: 's2', items: [i2, i3, i4] }
    ],
    ['imdb:tt0000001']
  )
  assert.deepEqual(
    deduped[0].items.map((x) => x.imdbId),
    ['tt0000002']
  )
  assert.deepEqual(
    deduped[1].items.map((x) => x.imdbId),
    ['tt0000003', 'tt0000004']
  )

  const merged = mergePageItems([i1, i2], [i2, i3, i4], ['tt0000004'])
  assert.deepEqual(
    merged.map((x) => x.imdbId),
    ['tt0000001', 'tt0000002', 'tt0000003']
  )
})

test('buildRecommendationSpecs deduplicates by (type, genre) and strips episode suffixes', () => {
  const specs = buildRecommendationSpecs(
    [
      {
        imdbId: 'imdb:tt0903747:s01e02',
        title: 'Breaking Bad S01E02',
        mediaType: 'series',
        genres: ['Crime', 'Drama'],
        updatedAt: 300
      },
      {
        imdbId: 'tt0133093',
        title: 'The Matrix',
        type: 'movie',
        genres: ['Science Fiction', 'Action'],
        updatedAt: 200
      },
      {
        imdbId: 'tt0111161',
        title: 'Duplicate Crime Series',
        type: 'series',
        genres: ['Crime'],
        updatedAt: 100
      }
    ],
    { maxShelves: 3 }
  )
  assert.equal(specs.length, 2)
  assert.equal(specs[0].id, 'byw_tt0903747')
  assert.equal(specs[0].title, 'Because you watched Breaking Bad')
  assert.equal(specs[0].type, 'series')
  assert.equal(specs[0].seedImdb, 'tt0903747')
  assert.equal(specs[1].id, 'byw_tt0133093')
  assert.equal(specs[1].genre, 'Sci-Fi')
})

test('rankGenreSimilar ranks shared genres, era, and rating above unrelated titles', () => {
  const ranked = rankGenreSimilar({
    targetImdbId: 'tt0133093',
    targetTitle: 'The Matrix',
    targetType: 'movie',
    targetGenres: ['Sci-Fi', 'Action'],
    targetYear: 1999,
    candidates: [
      {
        imdbId: 'tt0133093',
        type: 'movie',
        title: 'The Matrix',
        genres: ['Sci-Fi', 'Action'],
        year: 1999,
        rating: '8.7'
      },
      {
        imdbId: 'tt0118929',
        type: 'movie',
        title: 'Dark City',
        genres: ['Sci-Fi', 'Action'],
        year: 1998,
        rating: '7.6'
      },
      {
        imdbId: 'tt0100001',
        type: 'movie',
        title: 'Random Romcom',
        genres: ['Comedy', 'Romance'],
        year: 1965,
        rating: '5.8'
      }
    ],
    sessionSeed: 'seed-1',
    limit: 10
  })
  assert.equal(ranked.length, 2)
  assert.equal(ranked[0].imdbId, 'tt0118929')
  assert.ok(!ranked.some((r) => r.imdbId === 'tt0133093'))
})

test('HTTP and HRPC /v1/catalog/shelves, /v1/catalog/browse (seed), /v1/catalog/title/:id (tvOS fields), and /v1/catalog/similar/:id fallback', async (t) => {
  const sharedMovie = makeItem(1, 'movie', ['Sci-Fi', 'Action'])
  const uniqueMovies = [2, 3, 4, 5, 6].map((n) => makeItem(n, 'movie', ['Sci-Fi', 'Action']))
  const seriesItems = [10, 11, 12].map((n) => makeItem(n, 'series', ['Drama']))
  const mock = await startMockCinemeta(t, (url) => {
    if (url.startsWith('/catalog/movie/top/genre=Sci-Fi')) {
      return { body: { metas: [sharedMovie, uniqueMovies[0], uniqueMovies[1]] } }
    }
    if (url.startsWith('/catalog/movie/top')) {
      return { body: { metas: [sharedMovie, ...uniqueMovies] } }
    }
    if (url.startsWith('/catalog/movie/imdbRating')) {
      return { body: { metas: [...uniqueMovies].reverse() } }
    }
    if (url.startsWith('/catalog/series/')) {
      return { body: { metas: seriesItems } }
    }
    if (url === '/meta/movie/tt0133093.json') {
      return {
        body: {
          meta: {
            imdb_id: 'tt0133093',
            type: 'movie',
            name: 'The Matrix',
            releaseInfo: '1999',
            imdbRating: '8.7',
            runtime: '136 min',
            genres: ['Action', 'Sci-Fi'],
            director: ['Lana Wachowski', 'Lilly Wachowski'],
            writer: ['Lilly Wachowski', 'Lana Wachowski'],
            cast: ['Keanu Reeves', 'Laurence Fishburne'],
            awards: 'Won 4 Oscars',
            country: 'United States, Australia',
            status: 'Released',
            trailers: [{ source: 'vKQi3bBA1y8', type: 'Trailer' }],
            videos: [
              {
                season: 1,
                episode: 1,
                name: 'Pilot',
                overview: 'Opening',
                released: '1999-03-31',
                rating: '8.9'
              }
            ]
          }
        }
      }
    }
    return null
  })

  let blocked = false
  const p2pListCard = {
    id: 'imdb:tt9999001',
    kind: 'movie',
    title: 'P2P Offline Film',
    year: 2024,
    ratingX10: 82,
    runtimeMin: 112,
    genres: ['Sci-Fi'],
    subtitle: 'Stored in P2P mesh',
    posterHash: 'a'.repeat(64)
  }
  const node = {
    search: async () => [],
    meta: {
      getCard: async () => null,
      getDetail: async () => null,
      getList: async (kind, slug) =>
        kind === 'movie' && slug === 'popular' ? { cards: [p2pListCard] } : null
    }
  }
  const catalog = createCatalogService({
    getNode: () => node,
    getCinemetaUrl: () => mock.url,
    isClearnetBlocked: () => blocked,
    allowPrivate: true
  })

  const state = {
    node,
    external: {
      browseCatalog: catalog.browse,
      titleDetail: catalog.titleDetail,
      similarCatalog: catalog.similar,
      shelvesCatalog: catalog.shelves
    }
  }
  const api = createApi(state)
  const { port: apiPort } = await listenHttp(api)
  t.after(() => closeHttpServer(api))
  const commands = createPeerCommands(() => state)

  // 1. Curated shelves progressive wave with zero cross-shelf duplicates (HTTP GET + HRPC parity)
  const httpWave = await reqJson(
    apiPort,
    'GET',
    '/v1/catalog/shelves?surface=home&offset=0&limit=3&seed=session-42'
  )
  assert.equal(httpWave.status, 200)
  assert.equal(httpWave.data.totalShelves, HOME_SHELF_SPECS.length)
  assert.equal(httpWave.data.hasMoreShelves, true)
  assert.equal(httpWave.data.genres.length, DISCOVER_GENRES.length)
  assert.equal(httpWave.data.shelves.length, 3)

  const seenAcrossWave = new Set()
  for (const shelf of httpWave.data.shelves) {
    for (const item of shelf.items) {
      assert.ok(!seenAcrossWave.has(item.imdbId), `duplicate ${item.imdbId} across shelves`)
      seenAcrossWave.add(item.imdbId)
    }
  }

  const hrpcWave = await commands.dispatchControl('catalog.shelves', {
    surface: 'home',
    offset: 0,
    limit: 3,
    seed: 'session-42'
  })
  assert.deepEqual(
    hrpcWave.shelves.map((s) => ({ id: s.id, ids: s.items.map((i) => i.imdbId) })),
    httpWave.data.shelves.map((s) => ({ id: s.id, ids: s.items.map((i) => i.imdbId) })),
    'HTTP and HRPC catalog.shelves must return identical deterministic shelves'
  )

  // 2. POST single-shelf pagination with sibling exclusion
  const skip = 0
  const pageRes = await reqJson(apiPort, 'POST', '/v1/catalog/shelves', {
    shelfId: 'home_scifi_movies',
    skip,
    seed: 'session-42',
    exclude: [sharedMovie.imdb_id]
  })
  assert.equal(pageRes.status, 200)
  assert.equal(pageRes.data.shelves.length, 1)
  assert.equal(pageRes.data.shelves[0].id, 'home_scifi_movies')
  assert.ok(
    !pageRes.data.shelves[0].items.some((i) => i.imdbId === sharedMovie.imdb_id),
    'excluded sibling ID must not appear'
  )

  // 3. Movie & Series surfaces expose expected registry counts
  const movieSpecs = await commands.dispatchControl('catalog.shelves', {
    surface: 'movies',
    specsOnly: true,
    limit: 20
  })
  const seriesSpecs = await commands.dispatchControl('catalog.shelves', {
    surface: 'series',
    specsOnly: true,
    limit: 20
  })
  assert.equal(movieSpecs.totalShelves, DISCOVER_MOVIE_SHELF_SPECS.length)
  assert.equal(seriesSpecs.totalShelves, DISCOVER_SERIES_SHELF_SPECS.length)

  // 4. Recommendations surface excludes watched titles
  const recRes = await reqJson(apiPort, 'POST', '/v1/catalog/shelves', {
    surface: 'recommendations',
    seed: 'rec-seed',
    watched: [
      {
        imdbId: sharedMovie.imdb_id,
        title: 'Watched Film',
        type: 'movie',
        genres: ['Sci-Fi'],
        updatedAt: 1000
      }
    ]
  })
  assert.equal(recRes.status, 200)
  assert.equal(recRes.data.shelves.length, 1)
  assert.equal(recRes.data.shelves[0].id, `byw_${sharedMovie.imdb_id}`)
  assert.ok(
    !recRes.data.shelves[0].items.some((i) => i.imdbId === sharedMovie.imdb_id),
    'already-watched seed title must be excluded from recommendations'
  )

  // 5. /v1/catalog/browse with seed deterministically shuffles
  const b1 = await reqJson(
    apiPort,
    'GET',
    '/v1/catalog/browse?type=movie&list=top&seed=abc&scope=grid'
  )
  const b2 = await commands.dispatchControl('catalog.browse', {
    type: 'movie',
    list: 'top',
    seed: 'abc',
    scope: 'grid'
  })
  assert.deepEqual(
    b1.data.items.map((x) => x.imdbId),
    b2.items.map((x) => x.imdbId)
  )

  // 6. /v1/catalog/title/:id exposes all 7 tvOS fields + episode rating
  const detRes = await reqJson(apiPort, 'GET', '/v1/catalog/title/tt0133093?type=movie')
  assert.equal(detRes.status, 200)
  assert.deepEqual(detRes.data.writer, ['Lilly Wachowski', 'Lana Wachowski'])
  assert.equal(detRes.data.awards, 'Won 4 Oscars')
  assert.equal(detRes.data.country, 'United States, Australia')
  assert.equal(detRes.data.status, 'Released')
  assert.equal(detRes.data.releaseInfo, '1999')
  assert.deepEqual(detRes.data.trailers, ['vKQi3bBA1y8'])
  assert.equal(detRes.data.episodes[0].rating, '8.9')

  // 7. /v1/catalog/similar/:id server-side genre fallback (missing seed -> provisional: true; fallback id -> provisional: false)
  const simMiss = await reqJson(
    apiPort,
    'GET',
    '/v1/catalog/similar/tt8888888?type=movie&genres=Sci-Fi,Action&year=2020&seed=abc'
  )
  assert.equal(simMiss.status, 200)
  assert.equal(simMiss.data.source, 'genre-fallback')
  assert.equal(simMiss.data.provisional, true)
  assert.ok(simMiss.data.items.length > 0)

  const simFallback = await commands.dispatchControl('catalog.similar', {
    id: 'fallback',
    type: 'movie',
    genres: ['Sci-Fi'],
    title: 'Unknown Local Film',
    seed: 'abc'
  })
  assert.equal(simFallback.source, 'genre-fallback')
  assert.equal(simFallback.provisional, false)
  assert.ok(simFallback.items.length > 0)

  // 8. Privacy gate blocks clearnet and falls back to P2P meta.getList
  blocked = true
  const hitsBefore = mock.hits.length
  const p2pShelves = await commands.dispatchControl('catalog.shelves', {
    surface: 'home',
    offset: 0,
    limit: 2
  })
  assert.equal(mock.hits.length, hitsBefore, 'zero clearnet hits when blocked')
  assert.equal(p2pShelves.source, 'p2p')
  assert.equal(p2pShelves.shelves[0].items.length, 1)
  assert.equal(p2pShelves.shelves[0].items[0].imdbId, 'tt9999001')
  assert.equal(p2pShelves.shelves[1].items.length, 0)

  const p2pSimilar = await commands.dispatchControl('catalog.similar', {
    id: 'fallback',
    type: 'movie',
    genres: ['Sci-Fi']
  })
  assert.equal(
    mock.hits.length,
    hitsBefore,
    'similar fallback makes zero clearnet hits when blocked'
  )
  assert.equal(p2pSimilar.source, 'p2p-only')
  assert.deepEqual(p2pSimilar.items, [])
})
