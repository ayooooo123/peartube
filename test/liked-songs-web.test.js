// The web page's Liked Songs against a scripted account: the page's own like code (src/ui.js) runs in a VM with
// its storage kept across reloads, and the account plans each merge with the relay's own planLibrarySet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import vm from 'node:vm'
import { createApi } from '../src/http.js'
import { page as html } from '../src/ui.js'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')

test('restoring music skips missing tracks and account-only likes without losing later tracks', () => {
  const accountLike = Symbol('account-only like')
  const entries = ['A', 'C', 'D'].map((key) => ({
    key,
    streamUrl: `/audio/${key}`,
    season: 1,
    episode: 1
  }))
  entries[2][accountLike] = 'sig:band|dawn'
  const ctx = {
    S: { entries },
    accountLike,
    musicRestored: false,
    musicStore: { keys: ['A', 'B', 'C', 'D'], i: 2, boundary: 3 },
    catalogFiles: () => new Map(entries.map((e) => [e.key, e])),
    queue: [],
    queueRevision: 0,
    musicAudio() {},
    setMediaSession() {},
    paintBar() {}
  }
  const line = (name) => html.split('\n').find((s) => s.startsWith(`const ${name} =`))
  const restore = html.slice(
    html.indexOf('function restoreMusic ('),
    html.indexOf('const musicHref =')
  )
  vm.runInNewContext(
    [line('playable'), line('canQueue'), restore, 'restoreMusic()'].join('\n'),
    ctx
  )
  assert.deepEqual(
    Array.from(ctx.queue, (e) => e.key),
    ['A', 'C']
  )
  assert.equal(ctx.queueIndex, 1)
  assert.equal(ctx.queueBoundary, 2)
})

// The account's per-item library rules and the song id rule the page embeds, loaded at run time by each test.
let R
async function load(path, what) {
  const url = new URL(path, import.meta.url)
  assert.ok(existsSync(url), what)
  return import(url.href)
}
async function rules() {
  // Exercise the page itself before asking for modules or fixtures absent on older releases.
  const helpers = html.slice(
    html.indexOf('const ACCENT_BASE'),
    html.indexOf('function mergeAlbums')
  )
  const identity = html.slice(
    html.indexOf('function canonicalSongId'),
    html.indexOf('function isLiked')
  )
  const legacy = html.slice(
    html.indexOf('function stripFeat'),
    html.indexOf('function canonicalSongId')
  )
  const actual = vm.runInNewContext(
    (helpers
      ? helpers + legacy
      : html.slice(html.indexOf('function fold('), html.indexOf('function mergeAlbums'))) +
      identity +
      '\ncanonicalSongId({key:"local"}, null)',
    { trackName: () => 'Dawn', accountLike: Symbol() }
  )
  assert.equal(actual, 'key:local', 'an artistless local song has its entry key on every device')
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
    url = url.replace(/[?&]libraryChannel=[^&]*/, '')
    if (url === '/v1/account/merge-plan') {
      const bytes = Buffer.byteLength(JSON.stringify(opts.body))
      state.sizes ??= []
      state.sizes.push(bytes)
      if (bytes > 65536 || state.sizes.length === state.interrupt)
        throw new Error('request refused')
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
      if (state.holdPuts) await new Promise((resolve) => held.push(resolve))
      if (state.putGate) await state.putGate
      if (state.offlinePuts) throw new Error('offline')
      if (opts.body.key === state.rejected) throw new Error('invalid key')
      const key = opts.body.key
      records.set(
        key.slice(5),
        R.library.normalizeLibraryValue(key, opts.body.value, ++clock.now, ts)
      )
      delete tombs[key]
      return { ok: true }
    }
    if (
      opts.method === 'DELETE' &&
      (url === '/v1/account/item' || url.startsWith('/v1/account/item?key='))
    ) {
      if (state.holdDeletes) await new Promise((resolve) => held.push(resolve))
      if (state.deleteGate) await state.deleteGate
      if (state.failDeletes > 0) {
        state.failDeletes--
        throw new Error('relay unreachable')
      }
      const key = opts.body?.key ?? decodeURIComponent(url.slice('/v1/account/item?key='.length))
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
function page(storage, acct, clock, channel = 'aaaa') {
  const elements = { recoverForm: {}, recoverInput: {} }
  const timers = new Set()
  const notices = []
  const session = (storage.session ??= new Map())
  let undo
  const ctx = {
    TextEncoder,
    navigator: { locks: storage.locks },
    $: (id) => elements[id],
    act: (_, fn) => fn(),
    say() {},
    refresh() {
      ctx.S.status = ctx.S.identity
    },
    sessionStorage: {
      getItem: (k) => session.get(k) ?? null,
      setItem: (k, v) => session.set(k, v),
      removeItem: (k) => session.delete(k),
      get length() {
        return session.size
      },
      key: (i) => [...session.keys()][i] ?? null
    },
    localStorage: {
      get length() {
        return storage.size
      },
      key: (i) => [...storage.keys()][i] ?? null,
      removeItem: (k) => storage.delete(k),
      getItem: (k) => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => {
        if (storage.ackFull && k.startsWith('peartube.likeAck.'))
          throw new Error('QuotaExceededError')
        if (
          storage.full &&
          (k.startsWith('peartube.likeEdit.') || k.startsWith('peartube.likeAck.'))
        )
          throw new Error('QuotaExceededError')
        storage.set(k, String(v))
      }
    },
    api: acct.api,
    Date: { now: () => clock.now },
    S: { settings: {}, entries: [], vault: null, status: { channel } },
    needsToken: false,
    tab: 'home',
    document: { querySelectorAll: () => [] },
    paintHearts() {},
    renderHome() {},
    renderMusic() {},
    toast(message, action) {
      notices.push(message)
      if (action) undo = action.onclick
    },
    trackName: (e) => e.title,
    tileOf: () => null,
    setTimeout(fn) {
      timers.add(fn)
      return fn
    },
    clearTimeout: (fn) => timers.delete(fn),
    ...R.songId
  }
  const code = [
    slice('const LIKED_KEY', 'function likedTrackPairs'),
    slice('function syncLikedUi', 'function heartBtn'),
    slice("$('recoverForm').onsubmit", 'function hexToBytes'),
    '({ likedMap, toggleLiked, syncLikedWithAccount, scan(entries) { S.entries = entries; if (typeof migrateLegacyLiked === "function") migrateLegacyLiked() } })'
  ].join('\n')
  const p = vm.runInNewContext(code, ctx)
  return {
    async restore(channel) {
      elements.recoverInput.value = channel
      await elements.recoverForm.onsubmit({ preventDefault() {} })
    },
    toggle: (e) => p.toggleLiked(e, null, null),
    undo: () => undo(),
    retries: () => timers.size,
    retry() {
      const [fn] = timers
      timers.delete(fn)
      fn()
    },
    notices,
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

for (const offline of [false, true]) {
  test(`quota preserves a re-like after a confirmed delete, offline=${offline}`, async () => {
    const { acct, load, storage } = await setup()
    const tab = load()
    tab.toggle(DAWN)
    await flush()
    tab.toggle(DAWN)
    await flush()
    assert.deepEqual(acct.ids(), [])
    storage.full = true
    acct.state.offlinePuts = offline
    tab.toggle(DAWN)
    await flush()
    assert.deepEqual(tab.liked(), ['sig:test band|dawn'])
    assert.match(tab.notices.at(-1), /storage/i)
    if (offline) assert.ok(tab.retries())
    else assert.deepEqual(acct.ids(), tab.liked())
    const restarted = load()
    assert.deepEqual(restarted.liked(), tab.liked())
    storage.full = false
    acct.state.offlinePuts = false
    await restarted.sync()
    assert.deepEqual(acct.ids(), ['sig:test band|dawn'])
    assert.deepEqual(load().liked(), acct.ids())
  })
}

for (const remove of [true, false]) {
  for (const full of [true, false]) {
    test(`confirmed quota edit yields to remote ${remove ? 'unlike' : 'like'} on reload, full=${full}`, async () => {
      const { acct, load, storage, clock } = await setup()
      const a = load()
      a.toggle(DAWN)
      await flush()
      if (remove) {
        a.toggle(DAWN)
        await flush()
      }
      storage.full = true
      a.toggle(DAWN)
      await flush()
      assert.deepEqual(acct.ids(), remove ? ['sig:test band|dawn'] : [])
      const b = page(new Map(), acct, clock)
      await b.sync()
      b.toggle(DAWN)
      await flush()
      const expected = remove ? [] : ['sig:test band|dawn']
      assert.deepEqual(acct.ids(), expected)
      storage.full = full
      const restarted = load()
      await restarted.sync()
      assert.deepEqual(acct.ids(), expected)
      assert.deepEqual(restarted.liked(), expected)
      assert.deepEqual(load().liked(), expected)
      storage.full = false
      const recovered = load()
      await recovered.sync()
      assert.deepEqual(recovered.liked(), expected)
      assert.deepEqual(acct.ids(), expected)
    })
  }
}

test('a held quota unlike cannot retire its newer unacknowledged re-like', async () => {
  const { acct, load, storage } = await setup()
  const a = load()
  a.toggle(DAWN)
  await flush()
  storage.full = true
  acct.state.holdDeletes = true
  a.toggle(DAWN)
  await flush()
  acct.state.offlinePuts = true
  a.toggle(DAWN)
  acct.release()
  await flush()
  assert.deepEqual(acct.ids(), [])
  const restarted = load()
  assert.deepEqual(restarted.liked(), ['sig:test band|dawn'])
  acct.state.offlinePuts = false
  await restarted.sync()
  assert.deepEqual(acct.ids(), restarted.liked())
})

for (const locked of [false, true]) {
  function withLocks(storage) {
    if (!locked) return
    let tail = Promise.resolve()
    storage.locks = {
      request(_, send) {
        const run = tail.then(send)
        tail = run.catch(() => {})
        return run
      }
    }
  }

  for (const remove of [true, false]) {
    test(`fresh tab honors remote ${remove ? 'unlike' : 'like'} after ack quota, locks=${locked}`, async () => {
      const { acct, load, storage, clock } = await setup()
      withLocks(storage)
      const a = load()
      if (!remove) {
        a.toggle(DAWN)
        await flush()
      }
      storage.ackFull = true
      a.toggle(DAWN)
      await flush()
      assert.deepEqual(acct.ids(), remove ? ['sig:test band|dawn'] : [])
      const b = page(new Map(), acct, clock)
      await b.sync()
      b.toggle(DAWN)
      await flush()
      const expected = remove ? [] : ['sig:test band|dawn']
      assert.deepEqual(acct.ids(), expected)
      for (const full of [true, false]) {
        storage.ackFull = full
        storage.session = new Map()
        const fresh = load()
        await fresh.sync()
        assert.deepEqual(acct.ids(), expected)
        assert.deepEqual(fresh.liked(), expected)
      }
    })
  }

  for (const relike of [false, true]) {
    for (const full of [true, false]) {
      test(`older retry cannot pass replacement relike=${relike}, full=${full}, locks=${locked}`, async () => {
        const { acct, load, storage } = await setup()
        withLocks(storage)
        const a = load()
        const expected = relike ? ['sig:test band|dawn'] : []
        if (relike) {
          a.toggle(DAWN)
          await flush()
        }
        acct.state.offlinePuts = !relike
        acct.state.failDeletes = relike ? 1 : 0
        a.toggle(DAWN)
        await flush()
        assert.ok(a.retries())
        acct.state.offlinePuts = false
        const put = Promise.withResolvers()
        const del = Promise.withResolvers()
        acct.state.putGate = put.promise
        acct.state.deleteGate = del.promise
        storage.full = full
        storage.session = new Map()
        const b = load()
        b.toggle(DAWN)
        await flush()
        a.retry()
        await flush()
        const [replacement, older] = relike ? [put, del] : [del, put]
        replacement.resolve()
        await flush()
        older.resolve()
        await flush()
        await a.sync()
        await b.sync()
        storage.session = new Map()
        const fresh = load()
        await fresh.sync()
        assert.deepEqual(acct.ids(), expected)
        for (const tab of [a, b, fresh]) assert.deepEqual(tab.liked(), expected)
      })

      test(`delayed other tab cannot undo relike=${relike}, full=${full}, locks=${locked}`, async () => {
        const { acct, load, storage } = await setup()
        withLocks(storage)
        const a = load()
        const liked = ['sig:test band|dawn']
        if (relike) {
          a.toggle(DAWN)
          await flush()
        }
        acct.state.holdDeletes = relike
        acct.state.holdPuts = !relike
        a.toggle(DAWN)
        await flush()
        storage.session = new Map()
        storage.full = full
        const b = load()
        assert.deepEqual(b.liked(), relike ? [] : liked)
        b.toggle(DAWN)
        await flush()
        assert.deepEqual(b.liked(), relike ? liked : [])
        if (full && !locked) {
          assert.ok(b.retries(), 'the replacement waits for the earlier write')
          const reopened = load()
          assert.deepEqual(reopened.liked(), relike ? liked : [])
        }
        acct.state.holdDeletes = acct.state.holdPuts = false
        acct.release()
        await flush()
        await b.sync()
        await a.sync()
        assert.deepEqual(acct.ids(), relike ? liked : [])
        assert.deepEqual(a.liked(), acct.ids())
        assert.deepEqual(b.liked(), acct.ids())
        storage.session = new Map()
        const fresh = load()
        await fresh.sync()
        assert.deepEqual(fresh.liked(), relike ? liked : [])
        assert.deepEqual(acct.ids(), fresh.liked())
      })
    }
  }

  for (const relike of [false, true]) {
    for (const reject of [false, true]) {
      test(`quota replacement relike=${relike} rejected=${reject} survives fresh sessions, locks=${locked}`, async () => {
        const { acct, load, storage } = await setup()
        withLocks(storage)
        const a = load()
        const liked = ['sig:test band|dawn']
        if (relike) {
          a.toggle(DAWN)
          await flush()
        }
        acct.state.offlinePuts = !relike
        acct.state.failDeletes = relike ? 1 : 0
        a.toggle(DAWN)
        await flush()
        assert.deepEqual(acct.ids(), relike ? liked : [])
        storage.full = true
        acct.state.offlinePuts = relike && reject
        acct.state.failDeletes = !relike && reject ? 1 : 0
        a.toggle(DAWN)
        await flush()
        if (reject) {
          assert.ok(a.retries())
          acct.state.offlinePuts = false
          const retry = load()
          await retry.sync()
          assert.deepEqual(retry.liked(), relike ? liked : [])
        }
        for (const full of [true, false]) {
          storage.full = full
          storage.session = new Map()
          const fresh = load()
          await fresh.sync()
          assert.deepEqual(acct.ids(), relike ? liked : [])
          assert.deepEqual(fresh.liked(), acct.ids())
        }
      })
    }
  }

  test(`a quota replacement cannot retire a different tab's newer pending edit, locks=${locked}`, async () => {
    const { acct, storage, load } = await setup()
    withLocks(storage)
    const a = load()
    acct.state.offlinePuts = true
    a.toggle(DAWN)
    await flush()
    storage.full = true
    acct.state.holdDeletes = true
    a.toggle(DAWN)
    await flush()
    storage.session = new Map()
    storage.full = false
    const b = load()
    b.toggle(DAWN)
    b.toggle(DAWN)
    await flush()
    acct.state.holdDeletes = false
    acct.release()
    await flush()
    acct.state.offlinePuts = false
    storage.session = new Map()
    const fresh = load()
    await fresh.sync()
    assert.deepEqual(acct.ids(), ['sig:test band|dawn'])
    assert.deepEqual(fresh.liked(), acct.ids())
  })

  test(`ack quota cannot roll back an online re-like when a held delete finishes, locks=${locked}`, async () => {
    const { acct, load, storage } = await setup()
    withLocks(storage)
    const a = load()
    a.toggle(DAWN)
    await flush()
    storage.ackFull = true
    acct.state.holdDeletes = true
    a.toggle(DAWN)
    await flush()
    storage.session = new Map()
    const newer = load()
    newer.toggle(DAWN)
    await flush()
    acct.state.holdDeletes = false
    acct.release()
    await flush()
    assert.deepEqual(acct.ids(), ['sig:test band|dawn'])
    storage.session = new Map()
    const fresh = load()
    await fresh.sync()
    assert.deepEqual(fresh.liked(), acct.ids())
  })

  test(`ack quota preserves a concurrent unconfirmed re-like in a fresh tab, locks=${locked}`, async () => {
    const { acct, load, storage } = await setup()
    withLocks(storage)
    const a = load()
    a.toggle(DAWN)
    await flush()
    storage.ackFull = true
    acct.state.holdDeletes = true
    a.toggle(DAWN)
    await flush()
    storage.session = new Map()
    const newer = load()
    acct.state.offlinePuts = true
    newer.toggle(DAWN)
    await flush()
    acct.release()
    await flush()
    assert.deepEqual(acct.ids(), [])
    storage.session = new Map()
    const fresh = load()
    assert.deepEqual(fresh.liked(), ['sig:test band|dawn'])
    acct.state.offlinePuts = false
    await fresh.sync()
    assert.deepEqual(acct.ids(), fresh.liked())
  })
}

test('a rejected key does not stall other songs, including after restart', async () => {
  const { acct, load } = await setup()
  const first = load()
  acct.state.rejected = 'like:sig:test band|dawn'
  first.toggle(DAWN)
  first.toggle(DUSK)
  await flush()
  assert.deepEqual(acct.ids(), ['sig:test band|dusk'])
  const restarted = load()
  await restarted.sync()
  assert.deepEqual(restarted.liked(), ['sig:test band|dawn', 'sig:test band|dusk'])
  acct.state.rejected = null
  await restarted.sync()
  assert.deepEqual(acct.ids(), restarted.liked())
})

test('a quota backup does not overwrite another tab’s subsequent unlike', async () => {
  const { acct, storage, load } = await setup()
  const first = load()
  first.toggle(DAWN)
  await flush()
  first.toggle(DAWN)
  await flush()
  storage.full = true
  acct.state.offlinePuts = true
  first.toggle(DAWN)
  await flush()
  const original = storage.session
  storage.session = new Map()
  storage.full = false
  acct.state.offlinePuts = false
  const second = load()
  second.toggle(DAWN)
  await flush()
  assert.deepEqual(acct.ids(), ['sig:test band|dawn'])
  second.toggle(DAWN)
  await flush()
  storage.session = original
  const restarted = load()
  await restarted.sync()
  assert.deepEqual(restarted.liked(), [])
  assert.deepEqual(acct.ids(), [])
})

const DAWN = { key: 'k:dawn', title: 'Dawn', music: { artist: 'Test Band' } }
const DUSK = { key: 'k:dusk', title: 'Dusk', music: { artist: 'Test Band' } }

async function setup() {
  await rules()
  const clock = { now: 1_000_000 }
  const acct = account(clock)
  const storage = new Map()
  return { clock, acct, storage, load: () => page(storage, acct, clock) }
}

async function restoreSetup() {
  const { clock, storage, acct: a } = await setup()
  const b = account(clock)
  let current = a
  const relay = {
    api(url, opts) {
      if (url === '/v1/identity/recover') {
        const channel = opts.body.mnemonic
        current = channel === 'aaaa' ? a : b
        return { channel }
      }
      return current.api(url, opts)
    }
  }
  return { clock, storage, a, b, relay, p: page(storage, relay, clock) }
}

test('restore cancels the retry timer and ignores a delayed Undo from the previous channel', async () => {
  const { a, b, p } = await restoreSetup()
  p.toggle(DAWN)
  await flush()
  a.state.failDeletes = 1
  p.toggle(DAWN)
  await flush()
  assert.equal(p.retries(), 1)
  await p.restore('bbbb')
  p.undo()
  await flush()
  assert.deepEqual(b.ids(), [])
  assert.deepEqual(p.liked(), [])
  assert.equal(p.retries(), 0)
  p.toggle(DUSK)
  p.toggle(DUSK)
  p.undo()
  await flush()
  assert.deepEqual(b.ids(), ['sig:test band|dusk'])
})

test('channel restore isolates a held merge, a pending unlike, and the previous library across reloads', async () => {
  const { clock, storage, a, b, relay, p } = await restoreSetup()
  p.toggle(DAWN)
  p.toggle(DUSK)
  await flush()
  a.state.failDeletes = 3
  p.toggle(DAWN)
  await flush()
  a.state.holdMerge = true
  a.records.set('key:late', { id: 'key:late', title: 'Late', likedAt: clock.now })
  const merging = p.sync()
  await flush()
  await p.restore('bbbb')
  a.release()
  await merging
  assert.deepEqual(p.liked(), [])
  await p.sync()
  const restarted = page(storage, relay, clock, 'bbbb')
  await restarted.sync()
  assert.deepEqual(restarted.liked(), [])
  assert.deepEqual(b.ids(), [])
  a.state.failDeletes = 0
  a.state.holdMerge = false
  await restarted.restore('aaaa')
  assert.deepEqual(restarted.liked(), ['sig:test band|dusk'])
  await restarted.sync()
  assert.deepEqual(a.ids(), ['key:late', 'sig:test band|dusk'])
  assert.deepEqual(b.ids(), [])
})

test('an old in-flight delete cannot drain its queued successor into the restored channel', async () => {
  const { clock, storage, a, b, p } = await restoreSetup()
  p.toggle(DAWN)
  await flush()
  a.state.holdDeletes = true
  p.toggle(DAWN)
  p.toggle(DUSK)
  await p.restore('bbbb')
  a.release()
  await flush()
  assert.deepEqual(b.ids(), [])
  assert.deepEqual(p.liked(), [])
  a.state.holdDeletes = false
  const restored = page(storage, a, clock)
  await restored.sync()
  assert.deepEqual(a.ids(), ['sig:test band|dusk'])
  assert.deepEqual(restored.liked(), a.ids())
})

test('after HTTP restore, stale like and follow requests cannot touch the replacement channel', async (t) => {
  let channel = 'aaaa'
  const writes = []
  const state = {
    node: {
      status: () => ({ channel }),
      accountPut: (key) => {
        writes.push(key)
        return {}
      },
      accountDelete: (key) => {
        writes.push(key)
        return {}
      },
      accountMergePlan: () => {
        writes.push('merge')
        return {}
      }
    },
    recoverMnemonic(next) {
      channel = next
      return { channel }
    }
  }
  const server = createApi(state)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const request = async (path, method, value) =>
    (
      await fetch(`http://127.0.0.1:${server.address().port}/v1/` + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(value)
      })
    ).status
  assert.equal(await request('identity/recover', 'POST', { mnemonic: 'bbbb' }), 200)
  for (const key of ['like:key:dawn', 'artist:band']) {
    assert.equal(await request('account/item?libraryChannel=aaaa', 'PUT', { key, value: {} }), 409)
    assert.equal(await request('account/item?libraryChannel=aaaa', 'DELETE', { key }), 409)
  }
  assert.equal(
    await request('account/merge-plan?libraryChannel=aaaa', 'POST', { localSnapshot: {} }),
    409
  )
  assert.deepEqual(writes, [])
  assert.equal(
    await request('account/item?libraryChannel=bbbb', 'PUT', { key: 'artist:new', value: {} }),
    200
  )
  assert.deepEqual(writes, ['artist:new'])
})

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

test('a UTF-8 snapshot at the relay limit fits; one extra byte moves the last song', async () => {
  for (const extra of [0, 1]) {
    const { storage, acct, load, clock } = await setup()
    const likedSongs = Array.from({ length: 600 }, (_, i) => ({
      id: `key:${i}:` + '音'.repeat(20),
      likedAt: clock.now
    }))
    const body = { localSnapshot: { likedSongs } }
    const pad = 65536 - Buffer.byteLength(JSON.stringify(body)) + extra
    likedSongs.at(-1).id += 'x'.repeat(pad)
    const songs = likedSongs.map(({ id }) => ({ id, title: 'Local', addedAt: clock.now }))
    storage.set('peartube.likedSongs.v1', JSON.stringify(songs))
    for (const { id } of songs) acct.records.set(id, { id, title: 'Local', likedAt: clock.now })
    await load().sync()
    assert.equal(acct.state.sizes.length, 1 + extra)
    assert.ok(acct.state.sizes.every((n) => n <= 65536))
    if (!extra) assert.equal(acct.state.sizes[0], 65536)
    assert.deepEqual(load().liked(), acct.ids())
  }
})

test('large multibyte snapshots retry whole plans, preserve newer local edits and reconcile every partition', async () => {
  const { storage, acct, load, clock } = await setup()
  const songs = Array.from({ length: 1200 }, (_, i) => ({
    id: 'key:' + '音'.repeat(19) + i,
    title: 'Local',
    addedAt: clock.now
  }))
  const dawn = 'sig:test band|dawn'
  songs.push({ id: dawn, title: 'Dawn', artist: 'Test Band', addedAt: clock.now })
  storage.set('peartube.likedSongs.v1', JSON.stringify(songs))
  for (const { id } of songs) acct.records.set(id, { id, title: 'Old', likedAt: 1 })
  const deleted = songs[1].id
  const changed = songs[1199].id
  await acct.api('/v1/account/item?key=' + encodeURIComponent('like:' + deleted), {
    method: 'DELETE'
  })
  acct.records.set(changed, { id: changed, title: 'Updated', likedAt: clock.now + 1 })
  acct.records.set('key:new', { id: 'key:new', title: 'New', likedAt: clock.now })
  acct.records.delete(songs[5].id)
  const p = load()
  acct.state.interrupt = 2
  await p.sync()
  assert.deepEqual(p.liked(), songs.map((r) => r.id).sort())
  assert.equal(acct.state.sizes.length, 2, 'reached the second bounded request')
  assert.ok(acct.state.sizes.every((n) => n <= 65536))
  acct.state.holdMerge = true
  const retry = p.sync()
  await flush()
  p.toggle(DAWN)
  await flush()
  acct.state.holdMerge = false
  acct.release()
  await retry
  assert.ok(acct.state.sizes.every((n) => n <= 65536))
  assert.ok(!acct.records.has(dawn))
  assert.ok(!acct.records.has(deleted))
  assert.ok(acct.records.has(songs[5].id))
  assert.deepEqual(load().liked(), acct.ids())
  const saved = JSON.parse(storage.get('peartube.likedSongs.v1'))
  assert.equal(saved.find((r) => r.id === changed).title, 'Updated')
  assert.equal(saved.find((r) => r.id === songs[4].id).title, 'Local')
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

test('an upgraded tab replays the old queue once without transferring it to a new channel', async () => {
  const { acct, load, storage, clock } = await setup()
  const id = 'sig:test band|dawn'
  const value = { id, title: 'Dawn', artist: 'Test Band', likedAt: clock.now }
  acct.records.set(id, value)
  storage.set('peartube.likedOwner.v1', 'aaaa')
  storage.set('peartube.likedSongs.v1', JSON.stringify([value]))
  storage.set('peartube.likedWrites.v1', JSON.stringify([{ id, op: 'del' }]))
  const b = account(clock)
  b.records.set(id, value)
  await page(storage, b, clock, 'bbbb').sync()
  assert.deepEqual(b.ids(), [id])
  const a = load()
  assert.deepEqual(a.liked(), [])
  await a.sync()
  assert.deepEqual(acct.ids(), [])
  acct.records.set(id, { ...value, likedAt: ++clock.now })
  await load().sync()
  assert.deepEqual(acct.ids(), [id])
  assert.deepEqual(load().liked(), [id])
})

test('a merge held in one tab cannot override a newer acknowledged edit in another', async () => {
  const { acct, load } = await setup()
  const a = load()
  a.toggle(DAWN)
  await flush()
  const b = load()
  await acct.api('/v1/account/item?key=' + encodeURIComponent('like:sig:test band|dawn'), {
    method: 'DELETE'
  })
  acct.state.holdMerge = true
  const merge = a.sync()
  await flush()
  b.toggle(DAWN)
  b.toggle(DAWN)
  await flush()
  acct.release()
  await merge
  assert.deepEqual(acct.ids(), ['sig:test band|dawn'])
  assert.deepEqual(a.liked(), acct.ids())
  assert.deepEqual(load().liked(), acct.ids())
})

test('two offline tabs remove different songs, then a new tab replays both deletes', async () => {
  const { acct, load, storage, clock } = await setup()
  const a = load()
  a.toggle(DAWN)
  a.toggle(DUSK)
  await flush()
  const b = load()
  assert.deepEqual(b.liked(), ['sig:test band|dawn', 'sig:test band|dusk'])
  acct.state.failDeletes = 20
  a.toggle(DAWN)
  b.toggle(DUSK)
  await flush()
  const other = account(clock)
  const foreign = page(storage, other, clock, 'bbbb')
  foreign.toggle(DAWN)
  await foreign.sync()
  assert.deepEqual(other.ids(), ['sig:test band|dawn'])
  const reopened = load()
  await reopened.sync()
  assert.deepEqual(reopened.liked(), [])
  acct.state.failDeletes = 0
  await reopened.sync()
  assert.deepEqual(acct.ids(), [])
  assert.deepEqual(load().liked(), [])
  assert.deepEqual(other.ids(), ['sig:test band|dawn'])
})

test('an older tab acknowledging a delete cannot erase a newer offline re-like', async () => {
  const { acct, load } = await setup()
  const a = load()
  a.toggle(DAWN)
  await flush()
  acct.state.holdDeletes = true
  a.toggle(DAWN)
  await flush()
  const b = load()
  assert.deepEqual(b.liked(), [])
  acct.state.offlinePuts = true
  b.toggle(DAWN)
  await flush()
  acct.state.holdDeletes = false
  acct.release()
  await flush()
  assert.deepEqual(acct.ids(), [])
  acct.state.offlinePuts = false
  const reopened = load()
  await reopened.sync()
  assert.deepEqual(acct.ids(), ['sig:test band|dawn'])
  assert.deepEqual(reopened.liked(), acct.ids())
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
