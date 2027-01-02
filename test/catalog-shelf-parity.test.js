import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DISCOVER_GENRES,
  buildRecommendationSpecs,
  buildSimilarFallbackQueries,
  deduplicateShelves,
  mergePageItems,
  rankGenreSimilar,
  shuffleForSession,
  specsForSurface,
  watchedImdbSet
} from '../src/external/shelves.js'

const movie = (n) => ({
  imdbId: `tt${String(n).padStart(7, '0')}`,
  type: 'movie',
  title: `Movie ${n}`
})

test('curated_registries_have_expected_counts_and_unique_ids', () => {
  for (const [surface, count, types] of [
    ['home', 20, ['movie', 'series']],
    ['movies', 16, ['movie']],
    ['series', 14, ['series']]
  ]) {
    const specs = specsForSurface(surface)
    assert.equal(specs.length, count, surface)
    assert.equal(new Set(specs.map((s) => s.id)).size, count, surface)
    assert.deepEqual(new Set(specs.map((s) => s.type)), new Set(types), surface)
  }
  assert.equal(DISCOVER_GENRES.length, 15)
  assert.deepEqual(DISCOVER_GENRES[0], { id: '', label: 'All' })
})

test('merge_page_items_preserves_existing_and_excludes_duplicates_and_siblings', () => {
  const incoming = [
    { ...movie(11), title: 'Second duplicate' },
    movie(12),
    movie(13),
    { ...movie(13), imdbId: 'TT0000013', title: 'Third duplicate' },
    movie(14)
  ]
  const merged = mergePageItems([movie(10), movie(11)], incoming, ['imdb:tt0000012'])
  assert.deepEqual(merged, [movie(10), movie(11), movie(13), movie(14)])
})

test('build_recommendation_shelves_dedupes_by_type_and_genre_and_respects_filter_and_limit', () => {
  const watched = [
    {
      ...movie(133093),
      title: 'The Matrix',
      genres: ['Science Fiction', 'Action'],
      updatedAt: 400
    },
    { ...movie(816692), title: 'Interstellar', genres: ['Sci-Fi', 'Drama'], updatedAt: 350 },
    {
      imdbId: 'tt0903747',
      type: 'series',
      title: 'Breaking Bad',
      genres: ['Crime', 'Drama'],
      updatedAt: 500
    },
    { ...movie(111161), title: 'The Shawshank Redemption', genres: ['Drama'], updatedAt: 300 },
    { ...movie(468569), title: 'The Dark Knight', genres: ['Action'], updatedAt: 200 },
    { ...movie(9999999), genres: [], updatedAt: 999 }
  ]
  const specs = buildRecommendationSpecs(watched, { maxShelves: 3 })
  assert.deepEqual(
    specs.map((s) => [s.title, s.type, s.genre, s.list, s.seedImdb]),
    [
      ['Because you watched Breaking Bad', 'series', 'Crime', 'imdbRating', 'tt0903747'],
      ['Because you watched The Matrix', 'movie', 'Sci-Fi', 'imdbRating', 'tt0133093'],
      ['Because you watched The Shawshank Redemption', 'movie', 'Drama', 'imdbRating', 'tt0111161']
    ]
  )
  assert.deepEqual(buildRecommendationSpecs(watched, { typeFilter: 'series' }), [specs[0]])
  assert.deepEqual(watchedImdbSet(watched), new Set(watched.map((w) => w.imdbId)))
})

test('paginated_append_with_sibling_exclusion_keeps_zero_duplicates_across_surface', () => {
  const hero = movie(100)
  const [first, sibling] = deduplicateShelves(
    [
      { id: 's1', items: [movie(101), movie(102)] },
      { id: 's2', items: [movie(103), movie(104)] }
    ],
    [hero.imdbId]
  )
  const excluded = [hero.imdbId, ...sibling.items.map((item) => item.imdbId)]
  const items = mergePageItems(first.items, [hero, movie(103), movie(105)], excluded)
  assert.deepEqual(items, [movie(101), movie(102), movie(105)])
  const shelves = deduplicateShelves([{ ...first, items }, sibling], [hero.imdbId])
  assert.deepEqual(
    shelves.map((s) => s.items),
    [items, [movie(103), movie(104)]]
  )
})

test('shuffle_for_session_is_deterministic_and_varies_across_seeds_and_scopes', () => {
  const input = Array.from({ length: 24 }, (_, i) => i)
  const seed = 0x123456789abcdef0n
  const scope = 'home_trending_movies:p0'
  const order = shuffleForSession(input, seed, scope)
  assert.deepEqual(order, shuffleForSession(input, seed, scope))
  assert.notDeepEqual(order, shuffleForSession(input, seed + 1n, scope))
  assert.notDeepEqual(order, shuffleForSession(input, seed, 'home_scifi_movies:p0'))
  assert.deepEqual(shuffleForSession([], seed, scope), [])
  assert.deepEqual(shuffleForSession([7], seed, scope), [7])
})

test('shuffled_page_merge_preserves_existing_prefix_stability', () => {
  const page = (skip) =>
    shuffleForSession(
      Array.from({ length: 10 }, (_, i) => movie(skip + i + 1)),
      99,
      `shelf_a:skip:${skip}`
    )
  const first = page(0)
  const second = page(10)
  const expected = [...first, ...second]
  assert.deepEqual(mergePageItems(first, second), expected)
})

test('similar_query_specs_normalizes_genres_and_handles_zero_one_two_plus', () => {
  const genres = ['Science Fiction', 'Action & Adventure', 'Thriller']
  assert.deepEqual(buildSimilarFallbackQueries('movie', genres), [
    { type: 'movie', list: 'top', genre: 'Sci-Fi' },
    { type: 'movie', list: 'imdbRating', genre: 'Sci-Fi' },
    { type: 'movie', list: 'top', genre: 'Action' }
  ])
  assert.deepEqual(buildSimilarFallbackQueries('series', ['Sci-Fi & Fantasy', 'Science Fiction']), [
    { type: 'series', list: 'top', genre: 'Sci-Fi' },
    { type: 'series', list: 'imdbRating', genre: 'Sci-Fi' }
  ])
  assert.deepEqual(buildSimilarFallbackQueries('series', ['UnknownGenre']), [
    { type: 'series', list: 'top', genre: '' },
    { type: 'series', list: 'imdbRating', genre: '' }
  ])
})

test('rank_similar_titles_excludes_self_dedups_and_ranks_by_genres_year_and_rating', () => {
  const candidate = (imdbId, title, year, rating, ...genres) => ({
    imdbId,
    title,
    type: 'movie',
    year,
    rating,
    genres
  })
  const query = {
    targetImdbId: 'tt0133093',
    targetTitle: 'The Matrix',
    targetType: 'movie',
    targetGenres: ['Sci-Fi', 'Action'],
    targetYear: 1999,
    sessionSeed: 42,
    candidates: [
      candidate('IMDB:TT0133093', 'Matrix Alias', 1999, '8.7', 'Sci-Fi', 'Action'),
      candidate('tt9999991', '  the matrix ', 1999, '8.7', 'Sci-Fi', 'Action'),
      candidate('tt0000888', 'Unrelated Comedy', 1960, '5.0', 'Comedy'),
      candidate('tt0095016', 'Die Hard', 1988, '8.2', 'Action', 'Thriller'),
      candidate('tt0238380', 'Equilibrium', 2002, '7.3', 'Action', 'Sci-Fi', 'Drama'),
      candidate('tt0118929', 'Dark City', 1998, '7.6', 'Science Fiction', 'Action'),
      candidate('TT0118929', 'Dark City Dup', 1998, '7.6', 'Sci-Fi', 'Action')
    ]
  }
  const ranked = rankGenreSimilar({ ...query, limit: 10 })
  assert.deepEqual(
    ranked.map((item) => item.imdbId),
    ['tt0118929', 'tt0238380', 'tt0095016', 'tt0000888']
  )
  assert.deepEqual(rankGenreSimilar({ ...query, limit: 2 }), ranked.slice(0, 2))
})
