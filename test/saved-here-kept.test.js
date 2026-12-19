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
  const state = script.slice(script.indexOf('function tileState'))
  const tileState = state.slice(0, state.indexOf('\n}\n') + 2)
  assert.ok(tileState.startsWith('function tileState'), 'found tileState')
  // A page from before these helpers existed gets its own rules instead, so it fails on the bytes, not on a missing
  // name: the filter kept only titles saved whole, a partial tile was one with some cached bytes, and Kept showed
  // the cache alone.
  const before = {
    heldHere: (t) => t.items.every((i) => i.e.local || i.e.cachedBytes >= i.e.size),
    partlyHere: (rows) =>
      rows.some((i) => !(i.e.local || i.e.cachedBytes >= i.e.size) && i.e.cachedBytes > 0),
    keptBytes: (st) => ({ total: Number(st.cachedBytes) || 0, unlisted: 0 }),
    keptText: (st) => 'Kept ' + (Number(st.cachedBytes) || 0) + ' B'
  }
  const found = new Function(
    'size',
    block +
      '\n' +
      tileState +
      '\nreturn { saved, tileState, ' +
      Object.keys(before)
        .map((name) => `${name}: typeof ${name} === 'function' ? ${name} : null`)
        .join(', ') +
      ' }'
  )((n) => n + ' B')
  for (const name of Object.keys(before)) found[name] ??= before[name]
  return found
}

const GB = 1e9
const file = (over) => ({ size: 10 * GB, local: false, cachedBytes: 0, ...over })
const tile = (...entries) => ({ items: entries.map((e) => ({ e, alts: [] })) })
// An album row: the copy that plays and the other copies of the same track merged into it.
const track = (e, ...alts) => ({ items: [{ e, alts }] })
const filesOf = (tiles) => tiles.flatMap((t) => t.items.flatMap((i) => [i.e, ...i.alts]))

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
  'album track: another copy partly cached, the one that plays not': {
    status: { cachedBytes: 3 * GB },
    tiles: [track(file({ size: 20 * GB }), file({ size: 5 * GB, cachedBytes: 3 * GB }))],
    unlisted: 0
  },
  'album track: the copy that plays cached, another copy not': {
    status: { cachedBytes: 10 * GB },
    tiles: [track(file({ cachedBytes: 10 * GB }), file({ size: 20 * GB }))],
    unlisted: 0
  },
  // The listing keeps one entry per film; the bytes of the copy it played before failing over ride on that entry.
  "film failed over from one publisher's copy to another's": {
    status: { cachedBytes: 3 * GB + 1_000_000 },
    tiles: [tile(file({ cachedBytes: 3 * GB, copyBytes: 1_000_000 }))],
    unlisted: 0
  },
  'one orphan block, no titles': { status: { cachedBytes: 524_288 }, tiles: [], unlisted: 524_288 },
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
    for (const e of filesOf([t])) bytes += Math.min(e.cachedBytes, e.size) + (e.copyBytes || 0)
  return bytes
}

for (const [kind, c] of Object.entries(KINDS)) {
  test('Saved here and Kept agree: ' + kind, () => {
    const h = helpers()
    const entries = filesOf(c.tiles)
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

test('an album whose only bytes here are in another copy reads as partly saved', () => {
  const h = helpers()
  const rows = track(file({ size: 20 * GB }), file({ size: 5 * GB, cachedBytes: 3 * GB })).items
  const t = { kind: 'album', items: rows, saved: 0, partial: h.partlyHere(rows) }
  assert.ok(h.heldHere(t), 'Saved here lists it')
  assert.deepEqual(h.tileState(t), ['0 of 1 saved here', ''])
  const none = track(file({ size: 20 * GB }), file({ size: 5 * GB })).items
  assert.deepEqual(
    h.tileState({ kind: 'album', items: none, saved: 0, partial: h.partlyHere(none) }),
    ['On the network', '']
  )
})

test('two titles sharing one file both appear without hiding a 512 KiB orphan', () => {
  const h = helpers()
  const entries = [file({ cachedBytes: 28e6 }), file({ cachedBytes: 28e6, listedBytes: 0 })]
  assert.ok(entries.every((e) => h.heldHere(tile(e))))
  assert.equal(h.keptBytes({ cachedBytes: 28e6 + 524288 }, entries).unlisted, 524288)
})

test('Saved here and Kept agree over a library holding every kind at once', () => {
  const h = helpers()
  const tiles = Object.values(KINDS).flatMap((c) => c.tiles)
  const status = { blobBytes: 0, pinnedBytes: 0, cachedBytes: 0 }
  for (const c of Object.values(KINDS))
    for (const k of Object.keys(status)) status[k] += c.status[k] || 0
  const kept = h.keptBytes(status, filesOf(tiles))
  assert.equal(kept.unlisted, 9 * GB + 524_288)
  assert.equal(listedByFilter(h, tiles) + kept.unlisted, kept.total)
})
