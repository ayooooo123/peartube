import assert from 'node:assert/strict'
import test from 'node:test'
import { createCatalogService } from '../src/external/catalog.js'

async function loadSimilarModule() {
  try {
    return await import('../src/external/similar.js')
  } catch (err) {
    assert.fail(`Expected src/external/similar.js to exist: ${err.message}`)
  }
}

test('extractFranchiseInfo distinguishes subtitle franchises from generic single words', async () => {
  const { extractFranchiseInfo } = await loadSimilarModule()
  const btas = extractFranchiseInfo('Batman: The Animated Series')
  assert.equal(btas.hasSubtitle, true)
  assert.equal(btas.rootNorm, 'batman')
  assert.deepEqual(btas.queries, ['Batman'])

  const matrix = extractFranchiseInfo('The Matrix')
  assert.equal(matrix.hasSubtitle, false)
  assert.equal(matrix.fullNoArticle, 'matrix')
  assert.deepEqual(matrix.queries, ['Matrix'])

  const theBatman = extractFranchiseInfo('The Batman')
  assert.equal(theBatman.hasSubtitle, false)
  assert.equal(theBatman.fullNoArticle, 'batman')
  assert.deepEqual(theBatman.queries, ['Batman'])

  const dark = extractFranchiseInfo('Dark')
  assert.equal(dark.hasSubtitle, false)
  assert.equal(dark.fullNoArticle, 'dark')
  assert.deepEqual(dark.queries, ['Dark'])
})

test('Batman: The Animated Series ranks DCAU/Batman shows at top and crushes comedy/doc noise', async () => {
  const { rankSimilarCandidates } = await loadSimilarModule()
  const seed = {
    imdb_id: 'tt0103359',
    type: 'series',
    name: 'Batman: The Animated Series',
    releaseInfo: '1992–1995',
    genres: ['Animation', 'Action', 'Adventure'],
    cast: ['Kevin Conroy', 'Loren Lester', 'Efrem Zimbalist Jr.'],
    writer: ['Bill Finger', 'Carmine Infantino', 'Robert Kanigher'],
    country: 'United States',
    imdbRating: '9.0',
    description:
      'Billionaire Bruce Wayne leads a double life as Batman, defending Gotham City from costumed villains.'
  }

  const candidates = [
    {
      meta: {
        imdb_id: 'tt0063951',
        type: 'series',
        name: 'Sesame Street',
        releaseInfo: '1969–',
        genres: ['Animation', 'Comedy', 'Drama'],
        country: 'United States',
        imdbRating: '8.1'
      },
      signals: ['genre:Animation:imdbRating']
    },
    {
      meta: {
        imdb_id: 'tt20859904',
        type: 'series',
        name: 'Beavis and Butt-Head',
        releaseInfo: '2022–',
        genres: ['Animation', 'Comedy', 'Music'],
        country: 'United States',
        imdbRating: '8.0'
      },
      signals: ['genre:Animation:imdbRating']
    },
    {
      meta: {
        imdb_id: 'tt7965956',
        type: 'series',
        name: "Tesla's Death Ray: A Murder Declassified",
        releaseInfo: '2017',
        genres: ['Documentary', 'History'],
        cast: ['Kevin Conroy'],
        country: 'United States',
        imdbRating: '7.1'
      },
      signals: ['cast:Kevin Conroy']
    },
    {
      meta: {
        imdb_id: 'tt0147746',
        type: 'series',
        name: 'Batman Beyond',
        releaseInfo: '1999–2001',
        genres: ['Animation', 'Action', 'Adventure'],
        cast: ['Will Friedle', 'Kevin Conroy'],
        writer: ['Bill Finger', 'Bob Kane'],
        country: 'United States',
        imdbRating: '8.1',
        description: 'A teenager revives the mantle of Batman in a futuristic Gotham City.'
      },
      signals: ['franchise:Batman', 'writer:Bill Finger', 'cast:Kevin Conroy']
    },
    {
      meta: {
        imdb_id: 'tt0118266',
        type: 'series',
        name: 'The New Batman Adventures',
        releaseInfo: '1997–1999',
        genres: ['Animation', 'Action', 'Adventure'],
        cast: ['Kevin Conroy', 'Tara Strong'],
        writer: ['Bob Kane', 'Paul Dini'],
        country: 'United States',
        imdbRating: '8.4',
        description: 'The further and darker adventures of Batman in Gotham City.'
      },
      signals: ['franchise:Batman', 'cast:Kevin Conroy', 'hop2-writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt0275137',
        type: 'series',
        name: 'Justice League',
        releaseInfo: '2001–2004',
        genres: ['Animation', 'Action', 'Adventure'],
        cast: ['Carl Lumbly', 'Phil LaMarr'],
        writer: ['Bob Kane', 'Joe Shuster'],
        country: 'United States, South Korea',
        imdbRating: '8.5',
        description:
          'Seven of the world mightiest heroes form the Justice League to fight villains.'
      },
      signals: ['hop2-writer:Bob Kane', 'hop2-stem:Justice League']
    },
    {
      meta: {
        imdb_id: 'tt6025022',
        type: 'series',
        name: 'Justice League Unlimited',
        releaseInfo: '2004–2006',
        genres: ['Animation', 'Action', 'Adventure'],
        cast: ['George Newbern', 'Kevin Conroy'],
        writer: ['Jack Kirby'],
        country: 'United States',
        imdbRating: '8.7'
      },
      signals: ['cast:Kevin Conroy', 'hop2-stem:Justice League']
    },
    {
      meta: {
        imdb_id: 'tt0103359',
        type: 'series',
        name: 'Batman: The Animated Series',
        genres: ['Animation', 'Action', 'Adventure'],
        imdbRating: '9.0'
      },
      signals: ['franchise:Batman']
    }
  ]

  const ranked = rankSimilarCandidates(seed, candidates, { currentYear: 2026 })
  const ids = ranked.map((x) => x.imdbId)

  // Seed itself and narrator documentary are excluded
  assert.ok(!ids.includes('tt0103359'), 'seed must never recommend itself')
  assert.ok(!ids.includes('tt7965956'), 'unmatched documentary must be excluded')

  // Top 4 must be the DCAU shows, well ahead of Sesame Street and Beavis & Butt-Head
  const top4 = ids.slice(0, 4)
  assert.ok(top4.includes('tt0147746'), 'Batman Beyond in top 4')
  assert.ok(top4.includes('tt0118266'), 'The New Batman Adventures in top 4')
  assert.ok(top4.includes('tt6025022'), 'Justice League Unlimited in top 4')
  assert.ok(top4.includes('tt0275137'), 'Justice League in top 4')
  assert.ok(
    ids.indexOf('tt0275137') < ids.indexOf('tt0063951'),
    'Justice League beats Sesame Street'
  )
  assert.ok(
    ids.indexOf('tt0275137') < ids.indexOf('tt20859904'),
    'Justice League beats Beavis and Butt-Head'
  )
})

test('generic single-word titles do not get false franchise boosts; co-creators and quality win', async () => {
  const { buildSeedProfile, scoreSimilarCandidate } = await loadSimilarModule()
  const darkSeed = {
    imdb_id: 'tt5753856',
    type: 'series',
    name: 'Dark',
    releaseInfo: '2017–2020',
    genres: ['Crime', 'Drama', 'Mystery'],
    writer: ['Baran bo Odar', 'Jantje Friese'],
    country: 'Germany, United States',
    imdbRating: '8.7'
  }
  const profile = buildSeedProfile(darkSeed)
  const score1899 = scoreSimilarCandidate(
    profile,
    {
      imdb_id: 'tt9319668',
      type: 'series',
      name: '1899',
      releaseInfo: '2022',
      genres: ['Adventure', 'Drama', 'Thriller'],
      writer: ['Baran bo Odar', 'Jantje Friese'],
      country: 'Germany, United States',
      imdbRating: '7.3'
    },
    { signals: ['writer:Baran bo Odar', 'writer:Jantje Friese'], currentYear: 2026 }
  )

  const scoreDarkWinds = scoreSimilarCandidate(
    profile,
    {
      imdb_id: 'tt15017118',
      type: 'series',
      name: 'Dark Winds',
      releaseInfo: '2022',
      genres: ['Crime', 'Drama', 'Mystery'],
      country: 'United States',
      imdbRating: '7.7'
    },
    { signals: ['franchise:Dark'], currentYear: 2026 }
  )

  assert.ok(
    score1899 > scoreDarkWinds,
    `1899 (${score1899}) should outrank unrelated Dark Winds (${scoreDarkWinds})`
  )
})

test('shorts are filtered out and low-rated remakes are heavily penalized below acclaimed spin-offs', async () => {
  const { rankSimilarCandidates } = await loadSimilarModule()
  const bbSeed = {
    imdb_id: 'tt0903747',
    type: 'series',
    name: 'Breaking Bad',
    releaseInfo: '2008–2013',
    genres: ['Crime', 'Drama', 'Thriller'],
    cast: ['Bryan Cranston', 'Aaron Paul'],
    writer: ['Vince Gilligan'],
    country: 'United States',
    imdbRating: '9.5'
  }

  const ranked = rankSimilarCandidates(
    bbSeed,
    [
      {
        meta: {
          imdb_id: 'tt2387761',
          type: 'series',
          name: 'Breaking Bad: Original Minisodes',
          releaseInfo: '2009',
          genres: ['Short', 'Comedy', 'Crime'],
          writer: ['Vince Gilligan'],
          imdbRating: '7.5'
        },
        signals: ['franchise:Breaking Bad', 'writer:Vince Gilligan']
      },
      {
        meta: {
          imdb_id: 'tt3190448',
          type: 'series',
          name: 'Metástasis',
          releaseInfo: '2014',
          genres: ['Crime', 'Drama', 'Thriller'],
          writer: ['Vince Gilligan'],
          country: 'Colombia',
          imdbRating: '2.5'
        },
        signals: ['writer:Vince Gilligan']
      },
      {
        meta: {
          imdb_id: 'tt3032476',
          type: 'series',
          name: 'Better Call Saul',
          releaseInfo: '2015–2022',
          genres: ['Crime', 'Drama'],
          writer: ['Vince Gilligan'],
          country: 'United States',
          imdbRating: '9.0'
        },
        signals: ['writer:Vince Gilligan']
      }
    ],
    { currentYear: 2026 }
  )

  assert.equal(
    ranked.some((x) => x.imdbId === 'tt2387761'),
    false,
    'Short minisodes excluded'
  )
  assert.equal(ranked[0].imdbId, 'tt3032476', 'Better Call Saul ranked #1')
})

test('TMDB collaborative signal boosts matched recommendations', async () => {
  const { buildSeedProfile, scoreSimilarCandidate } = await loadSimilarModule()
  const seed = buildSeedProfile({
    imdb_id: 'tt0103359',
    type: 'series',
    name: 'Batman: The Animated Series',
    genres: ['Animation', 'Action', 'Adventure'],
    country: 'United States',
    imdbRating: '9.0'
  })
  const baseScore = scoreSimilarCandidate(
    seed,
    {
      imdb_id: 'tt1641384',
      type: 'series',
      name: 'Young Justice',
      releaseInfo: '2010–2022',
      genres: ['Animation', 'Action', 'Adventure'],
      country: 'United States',
      imdbRating: '8.6'
    },
    { signals: ['genre:Animation:top'], currentYear: 2026 }
  )

  const boostedScore = scoreSimilarCandidate(
    seed,
    {
      imdb_id: 'tt1641384',
      type: 'series',
      name: 'Young Justice',
      releaseInfo: '2010–2022',
      genres: ['Animation', 'Action', 'Adventure'],
      country: 'United States',
      imdbRating: '8.6'
    },
    { signals: ['genre:Animation:top', 'tmdb:rec:0'], currentYear: 2026 }
  )

  assert.ok(
    boostedScore > baseScore + 30,
    'TMDB collaborative recommendation meaningfully boosts rank'
  )
})

test('createSimilarEngine runs 2-hop discovery, caches pagination, and honors clearnet privacy gate', async () => {
  const { createSimilarEngine } = await loadSimilarModule()
  const hits = []
  const metaDb = {
    tt0103359: {
      imdb_id: 'tt0103359',
      type: 'series',
      name: 'Batman: The Animated Series',
      releaseInfo: '1992–1995',
      genres: ['Animation', 'Action', 'Adventure'],
      cast: ['Kevin Conroy'],
      writer: ['Bill Finger'],
      country: 'United States',
      imdbRating: '9.0'
    },
    tt0118266: {
      imdb_id: 'tt0118266',
      type: 'series',
      name: 'The New Batman Adventures',
      releaseInfo: '1997–1999',
      genres: ['Animation', 'Action', 'Adventure'],
      cast: ['Kevin Conroy'],
      writer: ['Bob Kane'],
      country: 'United States',
      imdbRating: '8.4'
    },
    tt0147746: {
      imdb_id: 'tt0147746',
      type: 'series',
      name: 'Batman Beyond',
      releaseInfo: '1999–2001',
      genres: ['Animation', 'Action', 'Adventure'],
      cast: ['Kevin Conroy'],
      writer: ['Bill Finger', 'Bob Kane'],
      country: 'United States',
      imdbRating: '8.1'
    },
    tt6025022: {
      imdb_id: 'tt6025022',
      type: 'series',
      name: 'Justice League Unlimited',
      releaseInfo: '2004–2006',
      genres: ['Animation', 'Action', 'Adventure'],
      cast: ['Kevin Conroy'],
      writer: ['Jack Kirby'],
      country: 'United States',
      imdbRating: '8.7'
    },
    tt5419200: {
      imdb_id: 'tt5419200',
      type: 'series',
      name: 'Justice League Action',
      releaseInfo: '2016–2018',
      genres: ['Animation', 'Action', 'Adventure'],
      cast: ['Kevin Conroy'],
      writer: ['Bob Kane'],
      country: 'United States',
      imdbRating: '7.5'
    },
    tt0275137: {
      imdb_id: 'tt0275137',
      type: 'series',
      name: 'Justice League',
      releaseInfo: '2001–2004',
      genres: ['Animation', 'Action', 'Adventure'],
      cast: ['Carl Lumbly'],
      writer: ['Bob Kane'],
      country: 'United States',
      imdbRating: '8.5'
    }
  }

  const fakeHttpJson = async (url) => {
    hits.push(url)
    const metaMatch = /\/meta\/(?:series|movie)\/(tt\d+)\.json$/.exec(url)
    if (metaMatch) {
      const m = metaDb[metaMatch[1]]
      return m ? { status: 200, data: { meta: m } } : { status: 404, data: {} }
    }
    if (url.includes('search=Batman')) {
      return {
        status: 200,
        data: {
          metas: [
            { id: 'tt0103359', name: 'Batman: The Animated Series', type: 'series' },
            { id: 'tt0118266', name: 'The New Batman Adventures', type: 'series' },
            { id: 'tt0147746', name: 'Batman Beyond', type: 'series' }
          ]
        }
      }
    }
    if (url.includes('search=Kevin%20Conroy')) {
      return {
        status: 200,
        data: {
          metas: [
            { id: 'tt0118266', name: 'The New Batman Adventures', type: 'series' },
            { id: 'tt0147746', name: 'Batman Beyond', type: 'series' },
            { id: 'tt6025022', name: 'Justice League Unlimited', type: 'series' },
            { id: 'tt5419200', name: 'Justice League Action', type: 'series' }
          ]
        }
      }
    }
    if (url.includes('search=Justice%20League') || url.includes('search=Bob%20Kane')) {
      return {
        status: 200,
        data: {
          metas: [{ id: 'tt0275137', name: 'Justice League', type: 'series' }]
        }
      }
    }
    return { status: 200, data: { metas: [] } }
  }

  let blocked = false
  const engine = createSimilarEngine({
    getCinemetaUrl: () => 'https://cinemeta.example',
    isClearnetBlocked: () => blocked,
    httpJsonFn: fakeHttpJson
  })

  const page1Opts = { type: 'series', limit: 3 }
  page1Opts['skip'] = 0
  const page1 = await engine.similar('imdb:tt0103359:s01e01', page1Opts)
  assert.equal(page1.source, 'cinemeta')
  assert.equal(page1.total, 5)
  assert.equal(page1.items.length, 3)
  assert.equal(page1.hasMore, true)

  const hitsAfterPage1 = hits.length
  const page2Opts = { type: 'series', limit: 3 }
  page2Opts['skip'] = 3
  const page2 = await engine.similar('tt0103359', page2Opts)
  assert.equal(hits.length, hitsAfterPage1, 'paginated page 2 must be served from cache')
  assert.equal(page2.items.length, 2)
  assert.equal(page2.hasMore, false)

  const allIds = [...page1.items, ...page2.items].map((x) => x.imdbId)
  assert.ok(allIds.includes('tt0275137'), '2-hop universe discovery found Justice League (2001)')
  assert.ok(allIds.includes('tt0118266'), 'found The New Batman Adventures')
  assert.ok(allIds.includes('tt0147746'), 'found Batman Beyond')

  // Privacy gate blocks all clearnet requests
  blocked = true
  const beforeBlocked = hits.length
  const p2pOnly = await engine.similar('tt0118266', { type: 'series' })
  assert.equal(hits.length, beforeBlocked, 'must make zero clearnet calls when blocked')
  assert.equal(p2pOnly.source, 'p2p-only')
  assert.deepEqual(p2pOnly.items, [])

  // Invalid IMDb ID throws 400
  await assert.rejects(
    () => engine.similar('not-an-imdb'),
    (err) => err.status === 400
  )
})

test('The Batman (2022) blends Batman movies with non-Batman thrillers and keeps Dark Knight above weak franchise entries', async () => {
  const { rankSimilarCandidates } = await loadSimilarModule()
  const seed = {
    imdb_id: 'tt1877830',
    type: 'movie',
    name: 'The Batman',
    releaseInfo: '2022',
    genres: ['Action', 'Crime', 'Drama'],
    director: ['Matt Reeves'],
    writer: ['Matt Reeves', 'Peter Craig', 'Bob Kane'],
    cast: ['Robert Pattinson', 'Zoë Kravitz'],
    country: 'United States',
    imdbRating: '7.8',
    description:
      'When a sadistic serial killer begins murdering key political figures in Gotham, Batman investigates corruption.'
  }

  const candidates = [
    {
      meta: {
        imdb_id: 'tt0372784',
        type: 'movie',
        name: 'Batman Begins',
        releaseInfo: '2005',
        genres: ['Action', 'Crime', 'Drama'],
        writer: ['Bob Kane', 'Christopher Nolan'],
        country: 'United States',
        imdbRating: '8.2'
      },
      signals: ['franchise:Batman', 'writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt0096895',
        type: 'movie',
        name: 'Batman',
        releaseInfo: '1989',
        genres: ['Action', 'Adventure'],
        writer: ['Bob Kane'],
        country: 'United States',
        imdbRating: '7.5'
      },
      signals: ['franchise:Batman', 'writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt0103776',
        type: 'movie',
        name: 'Batman Returns',
        releaseInfo: '1992',
        genres: ['Action', 'Crime', 'Fantasy'],
        writer: ['Bob Kane'],
        country: 'United States',
        imdbRating: '7.1'
      },
      signals: ['franchise:Batman', 'writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt2975590',
        type: 'movie',
        name: 'Batman v Superman: Dawn of Justice',
        releaseInfo: '2016',
        genres: ['Action', 'Adventure', 'Sci-Fi'],
        writer: ['Bob Kane'],
        country: 'United States',
        imdbRating: '6.4'
      },
      signals: ['franchise:Batman', 'writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt0112462',
        type: 'movie',
        name: 'Batman Forever',
        releaseInfo: '1995',
        genres: ['Action', 'Adventure'],
        writer: ['Bob Kane'],
        country: 'United States',
        imdbRating: '5.5'
      },
      signals: ['franchise:Batman', 'writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt0118688',
        type: 'movie',
        name: 'Batman & Robin',
        releaseInfo: '1997',
        genres: ['Action', 'Sci-Fi'],
        writer: ['Bob Kane'],
        country: 'United States',
        imdbRating: '3.8'
      },
      signals: ['franchise:Batman', 'writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt0468569',
        type: 'movie',
        name: 'The Dark Knight',
        releaseInfo: '2008',
        genres: ['Action', 'Crime', 'Drama'],
        writer: ['Bob Kane', 'Christopher Nolan'],
        country: 'United States',
        imdbRating: '9.1'
      },
      signals: ['writer:Bob Kane']
    },
    {
      meta: {
        imdb_id: 'tt0114369',
        type: 'movie',
        name: 'Seven',
        releaseInfo: '1995',
        genres: ['Crime', 'Drama', 'Mystery'],
        country: 'United States',
        imdbRating: '8.6',
        description: 'Two detectives hunt a sadistic serial killer murdering victims in the city.'
      },
      signals: ['genre:Crime:top']
    },
    {
      meta: {
        imdb_id: 'tt1856101',
        type: 'movie',
        name: 'Blade Runner 2049',
        releaseInfo: '2017',
        genres: ['Action', 'Drama', 'Mystery'],
        country: 'United States',
        imdbRating: '8.0'
      },
      signals: ['genre:Action:top']
    }
  ]

  const ranked = rankSimilarCandidates(seed, candidates, { currentYear: 2026 })
  const ids = ranked.map((x) => x.imdbId)
  const top8 = ids.slice(0, 8)

  assert.ok(top8.includes('tt0372784'), 'Batman Begins in top 8')
  assert.ok(top8.includes('tt0468569'), 'The Dark Knight in top 8')
  assert.ok(top8.includes('tt0114369'), 'non-Batman thriller Seven appears in top 8')
  assert.ok(top8.includes('tt1856101'), 'non-Batman movie Blade Runner 2049 appears in top 8')
  assert.ok(
    ids.indexOf('tt0468569') < ids.indexOf('tt0112462'),
    'The Dark Knight (9.1) must outrank Batman Forever (5.5)'
  )
  assert.ok(
    ids.indexOf('tt0114369') < ids.indexOf('tt0118688'),
    'Seven must outrank Batman & Robin (3.8)'
  )
})

test('createCatalogService.similar annotates library status and respects privacy', async () => {
  const catalog = createCatalogService({
    getNode: () => ({
      search: async () => [
        { id: 'imdb:tt0147746:s01e01', local: true, size: 100, cachedBytes: 100 }
      ]
    }),
    isClearnetBlocked: () => true
  })
  assert.equal(typeof catalog.similar, 'function', 'createCatalogService must expose similar()')
  const res = await catalog.similar('tt0103359', { type: 'series' })
  assert.equal(res.source, 'p2p-only')
  assert.deepEqual(res.items, [])
})

test('titleDetail keeps /v1/art/<hash> links for P2P art so IPC clients can route them', async () => {
  const posterHash = 'a'.repeat(64)
  const backdropHash = 'b'.repeat(64)
  const catalog = createCatalogService({
    getNode: () => ({
      search: async () => [],
      meta: {
        getCard: async (id) => ({ id, kind: 'movie', title: 'The Matrix', posterHash }),
        getDetail: async (id) => ({ id, backdropHash })
      }
    }),
    isClearnetBlocked: () => true
  })
  const detail = await catalog.titleDetail('tt0133093')
  assert.equal(detail.poster, `/v1/art/${posterHash}`)
  assert.equal(detail.backdrop, `/v1/art/${backdropHash}`)
})
