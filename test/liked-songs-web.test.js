// The web page's Liked Songs against a scripted account: the page's own like code (src/ui.js) runs in a VM with
// its storage kept across reloads, and the account plans each merge with the relay's own planLibrarySet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')

// The account's per-item library rules and the song id rule the page embeds, loaded at run time by each test.
let R
async function load(path, what) {
  const url = new URL(path, import.meta.url)
  assert.ok(existsSync(url), what)
  return import(url.href)
}
async function rules() {
  R ??= {
    library: await load(
      '../src/account-library.js',
      'src/account-library.js plans the account merge per library item'
    ),
    songId: await load('../src/song-id.js', 'src/song-id.js holds the song id rule the page embeds')
  }
}

function slice(from, to) {
  const start = UI_SRC.indexOf(from)
  const end = UI_SRC.indexOf(to, start)
  assert.ok(start > 0 && end > start, `expected ${from} in src/ui.js`)
  return UI_SRC.slice(start, end)
}

const ts = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : fallback)
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}

// The account: one record per like and a tombstone per delete. A held delete waits for release(); a failing one
// throws once per count.
function account(clock) {
  const records = new Map()
  const tombs = {}
  const held = []
  const state = { failDeletes: 0, holdDeletes: false }
  async function api(url, opts = {}) {
    if (url === '/v1/account/merge-plan') {
      const local = opts.body.localSnapshot.likedSongs
      const plan = {
        likedSongs: R.library.planLibrarySet(
          R.library.LIBRARY_SETS[0],
          local,
          [...records.values()],
          tombs,
          ts
        )
      }
      if (state.holdMerge) await new Promise((resolve) => held.push(resolve))
      return plan
    }
    if (opts.method === 'PUT' && url === '/v1/account/item') {
      const key = opts.body.key
      records.set(
        key.slice(5),
        R.library.normalizeLibraryValue(key, opts.body.value, ++clock.now, ts)
      )
      delete tombs[key]
      return { ok: true }
    }
    if (opts.method === 'DELETE' && url.startsWith('/v1/account/item?key=')) {
      if (state.holdDeletes) await new Promise((resolve) => held.push(resolve))
      if (state.failDeletes > 0) {
        state.failDeletes--
        throw new Error('relay unreachable')
      }
      const key = decodeURIComponent(url.slice('/v1/account/item?key='.length))
      records.delete(key.slice(5))
      tombs[key] = { ts: ++clock.now }
      return { ok: true }
    }
    throw new Error('unexpected call ' + url)
  }
  const release = () => held.splice(0).forEach((resolve) => resolve())
  return { api, records, state, release, ids: () => [...records.keys()].sort() }
}

// One load of the page. `storage` is its localStorage, kept across loads.
function page(storage, acct, clock) {
  const ctx = {
    localStorage: {
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v))
    },
    api: acct.api,
    Date: { now: () => clock.now },
    S: { settings: {}, entries: [], vault: null },
    needsToken: false,
    tab: 'home',
    document: { querySelectorAll: () => [] },
    paintHearts() {},
    renderHome() {},
    renderMusic() {},
    toast() {},
    trackName: (e) => e.title,
    tileOf: () => null,
    setTimeout: () => 0,
    clearTimeout() {},
    ...R.songId
  }
  const code = [
    slice('const LIKED_KEY', 'function likedTrackPairs'),
    slice('function syncLikedUi', 'function heartBtn'),
    '({ likedMap, toggleLiked, syncLikedWithAccount, scan(entries) { S.entries = entries; if (typeof migrateLegacyLiked === "function") migrateLegacyLiked() } })'
  ].join('\n')
  const p = vm.runInNewContext(code, ctx)
  return {
    toggle: (e) => p.toggleLiked(e, null, null),
    scan: p.scan,
    liked: () => Array.from(p.likedMap.keys()).sort(),
    // Each sync runs as if minutes passed since the last, as a page refresh does.
    async sync() {
      clock.now += 600_000
      await p.syncLikedWithAccount()
      await flush()
    }
  }
}

const DAWN = { key: 'k:dawn', title: 'Dawn', music: { artist: 'Test Band' } }
const DUSK = { key: 'k:dusk', title: 'Dusk', music: { artist: 'Test Band' } }

async function setup() {
  await rules()
  const clock = { now: 1_000_000 }
  const acct = account(clock)
  const storage = new Map()
  return { clock, acct, storage, load: () => page(storage, acct, clock) }
}

test('legacy title alone never identifies a track; a stored entry key does', async () => {
  const { storage, acct, load } = await setup()
  storage.set(
    'peartube.likedSongs.v1',
    JSON.stringify([
      { id: 'song:|dawn', title: 'Dawn' },
      { id: 'song:|dusk', title: 'Dusk', entryKey: 'k:dusk' }
    ])
  )
  const page = load()
  page.scan([DAWN, { key: 'other', title: 'Dawn', music: { artist: 'Other' } }, DUSK])
  await page.sync()
  assert.deepEqual(acct.ids(), ['key:k:dusk'])
  assert.deepEqual(load().liked(), ['key:k:dusk', 'song:|dawn'])
})

test('an artist-less like synced from another device stays one like after a reload', async () => {
  const { acct, load } = await setup()
  await acct.api('/v1/account/item', {
    method: 'PUT',
    body: {
      key: 'like:vid:AbC_12-xyz9',
      value: {
        title: 'Dawn',
        artist: '',
        externalVideoId: 'AbC_12-xyz9',
        entryKey: 'k:dawn',
        likedAt: 5
      }
    }
  })
  const first = load()
  await first.sync()
  assert.deepEqual(first.liked(), ['vid:AbC_12-xyz9'])

  const reloaded = load()
  assert.deepEqual(
    reloaded.liked(),
    ['vid:AbC_12-xyz9'],
    'the reload keeps the id the like was saved under'
  )
  await reloaded.sync()
  assert.deepEqual(reloaded.liked(), ['vid:AbC_12-xyz9'])
  assert.deepEqual(acct.ids(), ['vid:AbC_12-xyz9'])
})

test('an unlike whose account delete failed stays unliked across a reload and reaches the account', async () => {
  const { acct, load } = await setup()
  const first = load()
  first.toggle(DAWN)
  await flush()
  assert.deepEqual(acct.ids(), ['sig:test band|dawn'])

  acct.state.failDeletes = 2
  first.toggle(DAWN)
  await flush()
  assert.deepEqual(first.liked(), [])

  const reloaded = load()
  await reloaded.sync()
  assert.deepEqual(
    reloaded.liked(),
    [],
    'the account still holding the like does not bring it back'
  )

  const retried = load()
  await retried.sync()
  assert.deepEqual(acct.ids(), [], 'the delete goes out again until the account takes it')
  assert.deepEqual(retried.liked(), [])
})

test('two unlikes made together both reach the account when the first delete fails once', async () => {
  const { acct, load } = await setup()
  const p = load()
  p.toggle(DAWN)
  p.toggle(DUSK)
  await flush()
  assert.deepEqual(acct.ids(), ['sig:test band|dawn', 'sig:test band|dusk'])

  acct.state.holdDeletes = true
  acct.state.failDeletes = 1
  p.toggle(DAWN)
  p.toggle(DUSK)
  await flush()
  acct.state.holdDeletes = false
  acct.release()
  await flush()
  acct.release()
  await flush()

  await p.sync()
  await p.sync()
  assert.deepEqual(p.liked(), [])
  assert.deepEqual(acct.ids(), [], 'neither delete is lost')
})

test('a delayed merge cannot restore an acknowledged retry, but still imports other songs', async () => {
  const { acct, load } = await setup()
  const first = load()
  first.toggle(DAWN)
  await flush()
  acct.state.failDeletes = 1
  first.toggle(DAWN)
  await flush()

  await acct.api('/v1/account/item', {
    method: 'PUT',
    body: {
      key: 'like:sig:test band|dusk',
      value: { title: 'Dusk', artist: 'Test Band' }
    }
  })
  assert.deepEqual(acct.ids(), ['sig:test band|dawn', 'sig:test band|dusk'])
  acct.state.holdDeletes = true
  acct.state.holdMerge = true
  const page = load()
  const syncing = page.sync()
  acct.state.holdDeletes = false
  acct.release()
  await syncing
  assert.deepEqual(acct.ids(), ['sig:test band|dusk'])
  assert.deepEqual(page.liked(), acct.ids())
  assert.deepEqual(load().liked(), acct.ids())
})

test('a delayed removal cannot undo a new like acknowledged during the merge', async () => {
  const { acct, load } = await setup()
  const page = load()
  page.toggle(DAWN)
  await flush()
  await acct.api('/v1/account/item?key=' + encodeURIComponent('like:sig:test band|dawn'), {
    method: 'DELETE'
  })
  acct.state.holdMerge = true
  const syncing = page.sync()
  page.toggle(DAWN)
  page.toggle(DAWN)
  await flush()
  assert.deepEqual(acct.ids(), ['sig:test band|dawn'])
  acct.release()
  await syncing
  assert.deepEqual(load().liked(), acct.ids())

  acct.state.holdMerge = false
  await acct.api('/v1/account/item?key=' + encodeURIComponent('like:sig:test band|dawn'), {
    method: 'DELETE'
  })
  await page.sync()
  assert.deepEqual(load().liked(), [], 'a later valid removal still applies')
})

test('a like made while its unlike is still going out ends liked on the account', async () => {
  const { acct, load } = await setup()
  const p = load()
  p.toggle(DAWN)
  await flush()

  acct.state.holdDeletes = true
  p.toggle(DAWN)
  await flush()
  p.toggle(DAWN)
  await flush()
  acct.state.holdDeletes = false
  acct.release()
  await flush()

  await p.sync()
  assert.deepEqual(acct.ids(), ['sig:test band|dawn'], 'the like goes out after the delete')
  assert.deepEqual(p.liked(), ['sig:test band|dawn'])
})
