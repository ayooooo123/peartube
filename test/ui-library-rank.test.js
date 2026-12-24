// The library search and the movies-and-shows box rank matches before their cap. The ranking code lives inside the
// page string; this test runs that exact code, sliced from the served page, in a VM.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { page } from '../src/ui.js'

function loadRank() {
  const begin = page.indexOf('// library-rank:begin')
  const end = page.indexOf('// library-rank:end')
  assert.ok(begin >= 0 && end > begin, 'the page carries the library-rank block')
  const out = {}
  vm.runInNewContext(
    page.slice(begin, end) + '\nObject.assign(globalThis.out, { rankedFirst, catalogRanked })',
    { out }
  )
  return out
}

const LIBRARY = [
  { title: 'In the Weeds', kind: 'movie' },
  { title: 'And the Weeds Grow Taller', kind: 'movie' },
  { title: 'Weeds S01E01', kind: 'video' },
  { title: 'Weeds S02E03 You Can Run', kind: 'video' },
  { title: 'Weeds', kind: 'show' },
  { title: 'Weedsgiving', kind: 'movie' }
]

test('weeds: the series Weeds leads the library list, episodes next, movies with weeds inside after', () => {
  const { rankedFirst } = loadRank()
  const { shown, total } = rankedFirst(LIBRARY, 'weeds', (t) => t.title, 12)
  assert.equal(total, 6)
  assert.deepEqual(
    shown.map((t) => t.title),
    [
      'Weeds',
      'Weeds S01E01',
      'Weeds S02E03 You Can Run',
      'In the Weeds',
      'And the Weeds Grow Taller',
      'Weedsgiving'
    ]
  )
})

test('the cap never cuts an exact match, wherever the library listed it', () => {
  const { rankedFirst } = loadRank()
  const many = [
    ...Array.from({ length: 20 }, (_, i) => ({ title: 'In the Weeds part ' + (i + 2) })),
    { title: 'Weeds' },
    { title: 'Weeds (2005)' }
  ]
  const { shown, total } = rankedFirst(many, 'weeds', (t) => t.title, 12)
  assert.equal(total, 22)
  assert.equal(shown.length, 12)
  assert.deepEqual(
    shown.slice(0, 2).map((t) => t.title),
    ['Weeds', 'Weeds (2005)']
  )
  const exacts = Array.from({ length: 15 }, () => ({ title: 'Weeds' }))
  assert.equal(
    rankedFirst([{ title: 'In the Weeds' }, ...exacts], 'weeds', (t) => t.title, 12).shown.length,
    15
  )
})

test('the office: a leading "the" does not count, so The Office beats titles that only hold both words', () => {
  const { rankedFirst } = loadRank()
  const items = [
    { title: 'Back at the Office' },
    { title: 'The Office Party' },
    { title: 'The Office' },
    { title: 'The Office (US)' }
  ]
  assert.deepEqual(
    rankedFirst(items, 'the office', (t) => t.title, 12).shown.map((t) => t.title),
    ['The Office', 'The Office Party', 'The Office (US)', 'Back at the Office']
  )
})

test('movies and shows box: one ranked list, so the series Weeds beats movies named after it', () => {
  const { catalogRanked } = loadRank()
  const movies = Array.from({ length: 6 }, (_, i) => ({
    title: [
      'In the Weeds',
      'And the Weeds Grow Taller',
      'Weeds of Wrath',
      'Into the Weeds',
      'The Weeds',
      'Weedy'
    ][i],
    type: 'movie'
  }))
  const series = [
    { title: 'Big Weeds Energy', type: 'series' },
    { title: 'Weeds', type: 'series', year: 2005 }
  ]
  const list = catalogRanked(movies, series, 'weeds', 12)
  assert.equal(list[0], series[1])
  assert.equal(
    list[1].title,
    'The Weeds',
    'leading "the" is ignored, the movie is exact too but the series leads'
  )
  assert.equal(list.length, 8)
  const office = catalogRanked(
    [{ title: 'Office Space', type: 'movie' }],
    [{ title: 'The Office', type: 'series' }],
    'the office',
    12
  )
  assert.deepEqual([...office.map((i) => i.type)], ['series', 'movie'])
})
