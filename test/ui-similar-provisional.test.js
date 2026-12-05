import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const UI_SRC = readFileSync(join(ROOT, 'src/ui.js'), 'utf8')

function slice(from, to) {
  const start = UI_SRC.indexOf(from)
  const end = UI_SRC.indexOf(to, start)
  assert.ok(start > 0 && end > start, `expected ${from} in src/ui.js`)
  return UI_SRC.slice(start, end)
}

// The web client's Similar loader with a scripted relay. `answers` is consumed one per engine
// call: an object is the engine's JSON, null is a relay failure. `browseDown` fails that many
// genre-row calls before they recover.
function webClient(answers, { browseDown = 0 } = {}) {
  const calls = []
  const genreRow = [{ id: 'tt9000001', title: 'Genre Pick' }]
  const ctx = {
    S: { status: {} },
    similarTitlesCache: new Map(),
    similarQuerySpecs: () => [{ type: 'movie', list: 'top', genre: 'Action' }],
    rankSimilarTitles: (_target, items) => items,
    api: async (url) => {
      calls.push(url)
      if (url.startsWith('/v1/catalog/browse')) {
        if (browseDown-- > 0) throw new Error('relay unreachable')
        return { items: genreRow }
      }
      const next = answers.shift()
      if (!next) throw new Error('relay unreachable')
      return next
    }
  }
  const code = [
    slice('function normCatalogId', 'function findLibraryTileByImdb'),
    slice('async function loadSimilarTitles', 'function renderSimilarSection'),
    '({ loadSimilarTitles })'
  ].join('\n')
  const { loadSimilarTitles } = vm.runInNewContext(code, ctx)
  const engineCalls = () => calls.filter((url) => url.startsWith('/v1/catalog/similar/')).length
  return { loadSimilarTitles, engineCalls }
}

const TARGET = { imdbId: 'tt0381061', type: 'movie', title: 'Casino Royale', genres: ['Action'] }
const PROVISIONAL = { items: [{ id: 'tt0372784', title: 'Batman Begins' }], provisional: true }
const FINAL = { items: [{ id: 'tt2379713', title: 'Spectre' }] }
// Array.from builds a host-realm array (lists built inside the vm context are not).
const ids = (items) => Array.from(items, (item) => item.id)

test('Web UI asks again after a provisional Similar list instead of pinning it', async () => {
  const client = webClient([PROVISIONAL, FINAL])
  assert.deepEqual(ids(await client.loadSimilarTitles(TARGET)), ['tt0372784'])
  assert.deepEqual(ids(await client.loadSimilarTitles(TARGET)), ['tt2379713'])
  assert.equal(client.engineCalls(), 2)
})

test('Web UI does not pin the genre fallback built after a relay failure', async () => {
  const client = webClient([null, FINAL])
  assert.deepEqual(ids(await client.loadSimilarTitles(TARGET)), ['tt9000001'])
  assert.deepEqual(ids(await client.loadSimilarTitles(TARGET)), ['tt2379713'])
})

test('Web UI keeps a final Similar list for the session', async () => {
  const client = webClient([FINAL])
  await client.loadSimilarTitles(TARGET)
  assert.deepEqual(ids(await client.loadSimilarTitles(TARGET)), ['tt2379713'])
  assert.equal(client.engineCalls(), 1)
})

test('Web UI does not pin an empty list when the genre rows fail after an empty engine answer', async () => {
  const client = webClient([{ items: [] }, { items: [] }], { browseDown: 1 })
  assert.deepEqual(ids(await client.loadSimilarTitles(TARGET)), [])
  assert.deepEqual(ids(await client.loadSimilarTitles(TARGET)), ['tt9000001'])
  assert.equal(client.engineCalls(), 2)
})
