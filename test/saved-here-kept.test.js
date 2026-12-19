import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

// The relay's Kept total and the Library's "Saved here" filter must describe the same bytes: everything Kept counts
// is either on a title the filter lists or named apart as held by no title.
function helpers() {
  const script = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((m) => m[1])
    .find((s) => s.includes('const saved = e =>'))
  assert.ok(script, 'found the library script')
  const start = script.indexOf('const saved = e =>')
  const end = script.indexOf('const playable = e =>')
  assert.ok(start >= 0 && end > start, 'library helper block is contiguous')
  const block = script.slice(start, end)
  for (const name of ['heldHere', 'keptBytes'])
    assert.match(block, new RegExp('\\b' + name + '\\b'), name + ' is defined')
  return new Function('size', block + '\nreturn { saved, heldHere, keptBytes, keptText }')(
    (n) => n + ' B'
  )
}

const GB = 1e9
const file = (over) => ({ size: 10 * GB, local: false, cachedBytes: 0, ...over })
const tile = (...entries) => ({ items: entries.map((e) => ({ e })) })

// Each kind as the relay reports it: the status totals plus the entries /v1/entries lists for it.
const KINDS = {
  'own complete': {
    status: { blobBytes: 10 * GB },
    tiles: [tile(file({ local: true, cachedBytes: 10 * GB }))],
    unlisted: 0
  },
  'own partial': {
    status: { blobBytes: 4 * GB },
    tiles: [tile(file({ cachedBytes: 4 * GB }))],
    unlisted: 0
  },
  'mirrored complete': {
    status: { cachedBytes: 10 * GB },
    tiles: [tile(file({ cachedBytes: 10 * GB }))],
    unlisted: 0
  },
  'mirrored partial': {
    status: { cachedBytes: 3 * GB },
    tiles: [tile(file({ cachedBytes: 3 * GB }))],
    unlisted: 0
  },
  'series with one episode saved': {
    status: { cachedBytes: 10 * GB },
    tiles: [tile(file({ cachedBytes: 10 * GB }), file(), file())],
    unlisted: 0
  },
  'pinned complete': {
    status: { pinnedBytes: 10 * GB },
    tiles: [tile(file({ local: true, pinned: true, cachedBytes: 10 * GB }))],
    unlisted: 0
  },
  'orphan core': { status: { cachedBytes: 7 * GB }, tiles: [tile(file())], unlisted: 7 * GB },
  'dead space': {
    status: { cachedBytes: 12 * GB },
    tiles: [tile(file({ cachedBytes: 10 * GB }))],
    unlisted: 2 * GB
  }
}

function listedByFilter({ heldHere }, tiles) {
  let bytes = 0
  for (const t of tiles.filter(heldHere))
    for (const i of t.items) bytes += Math.min(i.e.cachedBytes, i.e.size)
  return bytes
}

for (const [kind, c] of Object.entries(KINDS)) {
  test('Saved here and Kept agree: ' + kind, () => {
    const h = helpers()
    const entries = c.tiles.flatMap((t) => t.items.map((i) => i.e))
    const kept = h.keptBytes(c.status, entries)
    const total =
      (c.status.blobBytes || 0) + (c.status.pinnedBytes || 0) + (c.status.cachedBytes || 0)
    assert.equal(kept.total, total, 'Kept counts every byte the relay stores')
    assert.equal(
      listedByFilter(h, c.tiles) + kept.unlisted,
      kept.total,
      'every kept byte is on a listed title or named apart'
    )
    assert.equal(kept.unlisted, c.unlisted, 'bytes no title points to are named, not hidden')
    if (c.unlisted)
      assert.match(h.keptText(c.status, entries), new RegExp(c.unlisted + ' B in no title'))
  })
}

test('Saved here and Kept agree over a library holding every kind at once', () => {
  const h = helpers()
  const tiles = Object.values(KINDS).flatMap((c) => c.tiles)
  const status = { blobBytes: 0, pinnedBytes: 0, cachedBytes: 0 }
  for (const c of Object.values(KINDS))
    for (const k of Object.keys(status)) status[k] += c.status[k] || 0
  const kept = h.keptBytes(
    status,
    tiles.flatMap((t) => t.items.map((i) => i.e))
  )
  assert.equal(kept.unlisted, 9 * GB)
  assert.equal(listedByFilter(h, tiles) + kept.unlisted, kept.total)
})
