// Offline metadata search over snapshot index buckets (`idx/<kind>/<prefix>`, at most 48 hits each, best score first).
import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import { encodeIndexBucket, encodeSearchSnapshot } from '../src/meta-wire.js'
import { querySnapshotSearch } from '../src/node/meta-helpers.js'

const CAP = 48
let nextId = 1
const hit = (title, score, year = 2000) => ({
  id: `imdb:tt${String(nextId++).padStart(7, '0')}`,
  title,
  subtitle: '',
  year,
  score
})

// A source whose snapshot holds `buckets` ({ '<kind>/<prefix>': hits }); each read takes `delayMs`.
// `release()` answers every delayed read at once, so no timer outlives the test.
function fakeSource(key, buckets, delayMs = 0) {
  const coreKey = key.repeat(64).slice(0, 64)
  const pending = new Set()
  const later = (v) => {
    if (!delayMs) return Promise.resolve(v)
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        pending.delete(done)
        resolve(v)
      }
      const timer = setTimeout(done, delayMs)
      pending.add(done)
    })
  }
  const release = () => {
    delayMs = 0
    for (const done of pending) done()
  }
  const snapBee = {
    core: { length: 1 },
    get: (k) => {
      const [, kind, prefix] = b4a.toString(k).split('/')
      const hits = buckets[`${kind}/${prefix}`]
      return later(hits ? { value: encodeIndexBucket({ kind, prefix, hits, updatedAt: 1 }) } : null)
    }
  }
  const snapshot = encodeSearchSnapshot({ coreKey, generation: 1, updatedAt: 1, titleCount: 1 })
  return {
    key: key.repeat(64).slice(0, 64),
    bee: {
      update: async () => {},
      view: {
        get: async (k) => (b4a.toString(k) === 'meta/searchSnapshot' ? { value: snapshot } : null)
      }
    },
    snapCache: { coreKey, bee: snapBee },
    release
  }
}

const ctx = { replication: { registerKey() {} }, life: { closing: false } }
const search = (srcs, kind, query) =>
  querySnapshotSearch(ctx, new Map(srcs.map((s) => [s.key, s])), {
    kind,
    query,
    limit: 20,
    timeoutMs: 10_000
  })

// Built the way the mirror builds them: every title sits under its squashed 3-letter prefix and each word's prefix,
// and each bucket keeps only its 48 best-scored titles.
const office = hit('The Office', 10, 2005)
const theCrowd = Array.from({ length: 60 }, (_, i) => hit(`The Title ${i}`, 1000 - i))
const offCrowd = [hit('Office Space', 900, 1999), hit('The Offspring Live', 800), office]
const weeds = hit('Weeds', 5, 2005)
const weedCrowd = [
  hit('In the Weeds', 900, 2019),
  hit('Weedsgiving', 800),
  hit('Weeds of Wrath', 700),
  hit('Wee Sing', 600),
  weeds
]
const library = {
  'series/the': [...theCrowd, office].sort((a, b) => b.score - a.score).slice(0, CAP),
  'series/tit': theCrowd.slice(0, CAP),
  'series/off': offCrowd,
  'series/wee': weedCrowd,
  'series/spa': [offCrowd[0]],
  'series/wra': [weedCrowd[2]]
}

test('meta search: exact title first even when the "the" bucket is full', async () => {
  assert.ok(
    !library['series/the'].includes(office),
    'fixture: The Office fell out of the capped "the" bucket'
  )
  const src = fakeSource('a', library)
  for (const q of ['the office', 'The Office', 'office']) {
    const got = await search([src], 'series', q)
    assert.equal(got[0]?.title, 'The Office', `${q}: ${got.map((h) => h.title).join(' | ')}`)
  }
  const both = await search([src], '', 'the office')
  assert.equal(both[0]?.title, 'The Office')
})

test('meta search: weeds finds Weeds first, with or without its year', async () => {
  const src = fakeSource('a', library)
  for (const q of ['weeds', 'Weeds', 'weeds 2005']) {
    const got = await search([src], 'series', q)
    assert.equal(got[0]?.title, 'Weeds', `${q}: ${got.map((h) => h.title).join(' | ')}`)
    assert.equal(got[1]?.title, 'Weeds of Wrath', `${q}: prefix match next`)
  }
})

test('meta search: a slow source does not hold back the first results', async (t) => {
  const slow = fakeSource('b', { 'series/wee': [hit('Weeds Slow Copy', 1)] }, 2000)
  t.after(slow.release)
  const fast = fakeSource('a', library)
  const t0 = performance.now()
  const got = await search([slow, fast], 'series', 'weeds')
  const ms = performance.now() - t0
  assert.ok(ms < 200, `first results after ${ms.toFixed(0)} ms`)
  assert.equal(got[0]?.title, 'Weeds')
})
