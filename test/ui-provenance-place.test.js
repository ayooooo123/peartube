import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

// Every device of one account shares the account's channel, so an entry from the own channel can be whole here, in part
// here, or not here at all. The line under a title's name must say which, from the bytes held here.
const OWN = 'a'.repeat(64)
const ALICE = 'b'.repeat(64)
const MB = 1e6

function labels() {
  const pick = (re, what) => {
    const found = page.match(re)
    assert.ok(found, `expected ${what} in src/ui.js`)
    return found[0]
  }
  const source = [
    pick(/const size = n =>[^\n]+/, 'size'),
    pick(/const short = k =>[^\n]+/, 'short'),
    pick(/const isYt = e =>[^\n]+/, 'isYt'),
    pick(/const isSc = e =>[^\n]+/, 'isSc'),
    pick(/const hasYt = t =>[^\n]+/, 'hasYt'),
    pick(/const allYt = t =>[^\n]+/, 'allYt'),
    pick(/const saved = e =>[\s\S]*?(?=\nfunction keptBytes)/, 'the held-bytes helpers'),
    pick(/function sourceName \(key\) \{[\s\S]*?\n\}/, 'sourceName'),
    pick(/function provenanceData \(t, selected\) \{[\s\S]*?\n\}/, 'provenanceData')
  ].join('\n')
  const S = {
    sources: {
      sources: [
        { key: OWN, kind: 'channel', alias: '', primary: true, writable: true },
        { key: ALICE, kind: 'channel', alias: 'Alice', primary: false, writable: false }
      ]
    }
  }
  return new Function(
    'S',
    'commonQuality',
    'infoData',
    'resLabel',
    `${source}\nreturn { provenanceData, saved, partlyHere }`
  )(
    S,
    () => '',
    new Map(),
    () => ''
  )
}

const { provenanceData, saved, partlyHere } = labels()

const song = (over) => ({
  id: 'album:made-up:s01e01',
  source: OWN,
  size: 10 * MB,
  local: false,
  cachedBytes: 0,
  ...over
})
const kept = { local: true, cachedBytes: 10 * MB }
const cached = { cachedBytes: 10 * MB }
const part = { cachedBytes: 4 * MB }

function album(...songs) {
  const items = songs.map((over) => ({ e: song(over), alts: [] }))
  const tile = {
    kind: 'album',
    items,
    saved: items.filter((i) => saved(i.e)).length,
    partial: partlyHere(items)
  }
  const { summary, rows } = provenanceData(tile)
  return [summary, rows.find(([name]) => name === 'Origin')[1]]
}
function film(over) {
  const e = song({ id: 'imdb:tt0000001', ...over })
  const items = [{ e, alts: [] }]
  const tile = {
    kind: 'movie',
    items,
    saved: saved(e) ? 1 : 0,
    partial: partlyHere(items)
  }
  const { summary, rows } = provenanceData(tile, e)
  return [summary, rows.find(([name]) => name === 'Origin')[1]]
}

test('an own album says where its bytes are: whole here, part here, or not here', () => {
  assert.deepEqual(album(kept, kept), ['At Home · 20.0 MB', 'This relay (At Home)'])
  assert.deepEqual(album(cached, cached), ['On device · 20.0 MB', 'Cached on this relay'])
  assert.deepEqual(album(kept, {}), ['1 of 2 saved · 20.0 MB', 'This relay and peers'])
  assert.deepEqual(album(part, {}), ['Partly saved · 20.0 MB', 'This relay and peers'])
  assert.deepEqual(album({}, {}), ['On the network · 20.0 MB', 'Peer network'])
})

test('an own album mixed with YouTube copies does not claim files that are not here', () => {
  const yt = { id: 'yt:madeupvideo' }
  const origin = (...songs) => album(...songs)[1]
  assert.equal(origin(kept, { ...yt, ...kept }), 'This relay (At Home) · mixed with YouTube')
  assert.equal(origin(cached, { ...yt, ...cached }), 'Cached on this relay · mixed with YouTube')
  assert.equal(origin(part, yt), 'This relay and peers · mixed with YouTube')
  assert.equal(origin({}, yt), 'Peer network · mixed with YouTube')
})

test('an own film says where its bytes are', () => {
  assert.deepEqual(film(kept), ['At Home · 10.0 MB', 'This relay (At Home)'])
  assert.deepEqual(film(cached), ['On device · 10.0 MB', 'Cached on this relay'])
  assert.deepEqual(film(part), ['Partly saved · 10.0 MB', 'This relay and peers'])
  assert.deepEqual(film({}), ['On the network · 10.0 MB', 'Peer network'])
})

test('an album from a followed channel keeps the name of that channel', () => {
  const from = { source: ALICE }
  assert.equal(album({ ...from, ...kept }, from)[0], 'Alice · 1 of 2 saved · 20.0 MB')
  assert.equal(album({ ...from, ...part }, from)[0], 'Alice · Partly saved · 20.0 MB')
  assert.equal(album(from, from)[0], 'Alice · 20.0 MB')
})
