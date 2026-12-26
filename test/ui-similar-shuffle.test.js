import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const UI_SRC = readFileSync(join(ROOT, 'src/ui.js'), 'utf8')

function loadUiHelpers(seed) {
  const start = UI_SRC.indexOf('function hashScope32')
  const end = UI_SRC.indexOf('async function loadSimilarTitles')
  assert.ok(start > 0 && end > start, 'expected similar & shuffle helpers in src/ui.js')
  const normStart = UI_SRC.indexOf('function normCatalogId')
  const normEnd = UI_SRC.indexOf('function findLibraryTileByImdb')
  assert.ok(normStart > 0 && normEnd > normStart, 'expected normCatalogId in src/ui.js')

  const code = [
    `const shelfSessionSeed = ${seed >>> 0};`,
    UI_SRC.slice(normStart, normEnd),
    UI_SRC.slice(start, end),
    '({ shuffleForSession, similarQuerySpecs, rankSimilarTitles })'
  ].join('\n')
  return vm.runInNewContext(code, {})
}

test('Web UI session shuffle is deterministic per seed+scope and varies across seeds', () => {
  const items = Array.from({ length: 16 }, (_, i) => ({
    id: `tt${100000 + i}`,
    title: `Film ${i}`
  }))
  const a1 = loadUiHelpers(123456).shuffleForSession(items, 'home_trending_movies:p0')
  const a2 = loadUiHelpers(123456).shuffleForSession(items, 'home_trending_movies:p0')
  const b1 = loadUiHelpers(987654).shuffleForSession(items, 'home_trending_movies:p0')

  assert.deepEqual(
    a1.map((x) => x.id),
    a2.map((x) => x.id),
    'same seed and scope must stay stable across redraws'
  )
  assert.notDeepEqual(
    a1.map((x) => x.id),
    b1.map((x) => x.id),
    'different app-start seeds should produce fresh shelf order'
  )
  assert.deepEqual(
    a1.map((x) => x.id).sort(),
    items.map((x) => x.id).sort(),
    'shuffle must preserve all items without loss or duplication'
  )
})

test('Web UI similar ranker excludes self, deduplicates, and prefers multi-genre + closer-era matches', () => {
  const { similarQuerySpecs, rankSimilarTitles } = loadUiHelpers(424242)
  const specs = similarQuerySpecs('movie', ['Science Fiction', 'Thriller', 'Drama'])
  assert.deepEqual(JSON.parse(JSON.stringify(specs)), [
    { type: 'movie', list: 'top', genre: 'Sci-Fi' },
    { type: 'movie', list: 'imdbRating', genre: 'Sci-Fi' },
    { type: 'movie', list: 'top', genre: 'Thriller' }
  ])

  const target = {
    imdbId: 'tt0470752',
    type: 'movie',
    title: 'Ex Machina',
    year: 2014,
    genres: ['Sci-Fi', 'Thriller']
  }
  const ranked = rankSimilarTitles(
    target,
    [
      {
        imdbId: 'tt0470752',
        type: 'movie',
        title: 'Ex Machina',
        year: 2014,
        rating: '7.7',
        genres: ['Sci-Fi', 'Thriller']
      },
      {
        imdbId: 'tt2543164',
        type: 'movie',
        title: 'Arrival',
        year: 2016,
        rating: '7.9',
        genres: ['Sci-Fi', 'Thriller', 'Drama']
      },
      {
        imdbId: 'tt2543164',
        type: 'movie',
        title: 'Arrival',
        year: 2016,
        rating: '7.9',
        genres: ['Sci-Fi', 'Thriller']
      },
      {
        imdbId: 'tt0062622',
        type: 'movie',
        title: '2001',
        year: 1968,
        rating: '8.3',
        genres: ['Sci-Fi']
      },
      {
        imdbId: 'tt0110912',
        type: 'movie',
        title: 'Comedy Pick',
        year: 1994,
        rating: '6.0',
        genres: ['Comedy']
      }
    ],
    10
  )

  assert.equal(ranked.length, 3, 'must exclude self and deduplicate candidates')
  assert.equal(ranked[0].imdbId, 'tt2543164', 'multi-genre closer-era match must rank first')
  assert.ok(
    ranked.every((x) => x.imdbId !== 'tt0470752'),
    'must never include target title itself'
  )
})
