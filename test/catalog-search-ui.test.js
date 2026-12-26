// The movies-and-shows search renders browse results the moment the catalog answers; the IMDb title detail is
// added when it arrives and never replaces a newer query's rows. The code lives inside the page string; this
// test runs that exact code, sliced from the served page, in a VM.
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { page } from '../src/ui.js'

function loadSearch() {
  const begin = page.indexOf('// library-rank:begin')
  const end = page.indexOf('// catalog-search:end')
  assert.ok(begin >= 0 && end > begin, 'the page carries the catalog-search block')
  const out = {}
  vm.runInNewContext(
    page.slice(begin, end) +
      '\nObject.assign(globalThis.out, { catalogSearchRows, runCatalogSearch })',
    { out }
  )
  return out
}

const MOVIE = { imdbId: 'tt0133093', title: 'The Matrix', type: 'movie' }
const DETAIL = { imdbId: 'tt0999999', title: 'A Detail Title', type: 'movie' }

function deferred() {
  let resolve
  const promise = new Promise((r) => {
    resolve = r
  })
  return { promise, resolve }
}

test('browse results render before the IMDb title detail arrives', async () => {
  const { runCatalogSearch } = loadSearch()
  const rows = []
  const detail = deferred()
  const run = runCatalogSearch({
    words: 'matrix',
    cap: 12,
    movie: Promise.resolve({ items: [MOVIE] }),
    series: Promise.resolve({ items: [] }),
    detail: detail.promise,
    current: () => true,
    render: (items) => rows.push(Array.from(items, (i) => i.title)),
    fail: (err) => {
      throw err
    }
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(rows[0], ['The Matrix'], 'browse rows render while the detail is still pending')
  detail.resolve(DETAIL)
  await run
  assert.deepEqual(
    rows.at(-1),
    ['A Detail Title', 'The Matrix'],
    'the detail is added when it lands'
  )
})

test('a late detail for an older query never replaces a newer query', async () => {
  const { runCatalogSearch } = loadSearch()
  const rows = []
  let current = true
  const detail = deferred()
  const run = runCatalogSearch({
    words: 'matrix',
    cap: 12,
    movie: Promise.resolve({ items: [MOVIE] }),
    series: Promise.resolve({ items: [] }),
    detail: detail.promise,
    current: () => current,
    render: (items) => rows.push(Array.from(items, (i) => i.title)),
    fail: (err) => {
      throw err
    }
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(rows, [['The Matrix']])
  current = false // a newer search took over
  detail.resolve(DETAIL)
  await run
  assert.deepEqual(rows, [['The Matrix']], 'the stale detail added no row')
})

test('a detail already in the browse rows is not duplicated', () => {
  const { catalogSearchRows } = loadSearch()
  const items = catalogSearchRows([MOVIE], [], 'matrix', 12, MOVIE)
  assert.equal(items.length, 1)
  assert.equal(items[0], MOVIE)
})

test('a lone IMDb detail still shows when browse answers nothing', async () => {
  const { runCatalogSearch } = loadSearch()
  const rows = []
  await runCatalogSearch({
    words: 'tt0999999',
    cap: 12,
    movie: Promise.resolve({ items: [] }),
    series: Promise.resolve({ items: [] }),
    detail: Promise.resolve(DETAIL),
    current: () => true,
    render: (items) => rows.push(Array.from(items, (i) => i.title)),
    fail: (err) => {
      throw err
    }
  })
  assert.deepEqual(rows[0], [], 'the first render is empty')
  assert.deepEqual(rows.at(-1), ['A Detail Title'], 'the detail lands on its own')
})
