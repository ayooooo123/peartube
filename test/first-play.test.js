// The first press of Play starts a film that a relay holds, also when that relay connects or answers after the search
// has returned: when nothing else plays the title, Play waits 3 s more on the same search. That asks no relay twice,
// so nobody else's search pays for it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { Duplex } from 'streamx'
import SecretStream from '@hyperswarm/secret-stream'
import { SEARCH } from '../spec/protocols.js'
import { serveChannel } from '../src/control-channel.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { formatCandidate } from '../src/magnet-record.js'
import { formatWatchUri, parseUri } from '../src/protocol.js'
import { SEARCH_TOPIC, createGlobalSearch } from '../src/search.js'

const SALT = { id: 'imdb:tt9900001', title: 'Salt Meridian', year: 2021 }
const NOBODYS = { id: 'imdb:tt9900002', title: 'Salt Meridian', year: 2000 }
const THIRD = { id: 'imdb:tt9900003', title: 'Glass Orchard', year: 2019 }
const NOT_FOUND = '404 No streams found on PearTube or configured external indexers'
const entryOf = (id, title, hex) => ({
  id,
  title,
  sha256: hex.repeat(64),
  blobs: hex.repeat(64),
  blob: { blockOffset: 0, blockLength: 10, byteOffset: 0, byteLength: 5000 }
})
const FILM = entryOf(SALT.id, 'Salt Meridian (2021)', 'a')
const HARBOUR = entryOf('imdb:tt9900004', 'Harbour Light', 'b')
const FERN = entryOf('imdb:tt9900005', 'Copper Fern', 'c')
const ORCHARD = entryOf(THIRD.id, 'Glass Orchard (2019)', 'd')
// A release of the film in the torrent index.
const releaseOf = (hex) =>
  formatCandidate(
    {
      infoHash: hex.repeat(40),
      fileIdx: 0,
      title: 'Salt Meridian',
      releaseName: 'Salt.Meridian.2021.1080p.BluRay.x264-GRP',
      seeders: 50,
      trackers: [],
      updatedAt: Date.now()
    },
    new Set(['c'.repeat(64)]),
    true
  )

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const between = (ms, from, to) =>
  assert.ok(ms >= from && ms <= to, `expected ${from} to ${to} ms, took ${ms} ms`)

// Runs the test on a clock that moves 20 ms once the work of the last step is done, so no limit below depends on how
// fast the machine is.
function mockClock(t) {
  let running = true
  t.after(() => (running = false))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const step = async () => {
    while (running) {
      for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve))
      if (running) t.mock.timers.tick(20)
    }
  }
  step()
}

function duplexPair() {
  const pair = [0, 1].map(
    (i) =>
      new Duplex({
        write(data, cb) {
          pair[1 - i].push(data)
          cb(null)
        },
        final(cb) {
          pair[1 - i].push(null)
          cb(null)
        }
      })
  )
  return pair
}

function tmp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-first-play-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const RESOLVED = {
  kind: 'torrent',
  sessionId: 'sess-1',
  filename: 'salt.mkv',
  sizeBytes: 1024,
  provider: 'bittorrent'
}

function openExternal(t, node, resolveMagnet = async () => RESOLVED) {
  const external = createExternalStreaming({
    storage: tmp(t),
    getNode: () => node,
    getAcquirer: () => null,
    nativeTorrentResolver: {
      status: () => ({ available: true, enabled: true, mode: 'embedded' }),
      resolveMagnet
    }
  })
  t.after(() => external.close())
  return external
}

// One press of Play: what it ended with, and after how long.
async function press(external, { film = SALT, cancelled } = {}) {
  const t0 = Date.now()
  const out = await external.resolvePlay(film, { cancelled }).then(
    (res) => res.entry?.title || res.provider,
    (err) => `${err.status} ${err.message}`
  )
  return { out, ms: Date.now() - t0 }
}

function fakeSwarm() {
  const swarm = new EventEmitter()
  swarm.lookups = 0
  const refresh = async () => ++swarm.lookups > 0
  swarm.join = () => {
    refresh()
    return { refresh, destroy: async () => {} }
  }
  return swarm
}

function newSearch(t, opts) {
  const search = createGlobalSearch({
    swarm: fakeSwarm(),
    isPrivate: () => false,
    isLan: () => false,
    isSourcePeer: () => false,
    publicEntries: async () => [],
    ...opts
  })
  t.after(() => search.close())
  return search
}

// The real Play path and the real search, on a swarm where the test connects the relays.
function setup(t, { searchMagnets = async () => [], resolveMagnet } = {}) {
  mockClock(t)
  const swarm = fakeSwarm()
  const conns = new Set()
  const lan = new Set()
  const connListeners = new Set()
  const opened = []
  const search = newSearch(t, {
    swarm,
    peerConnections: () => conns,
    connListeners,
    isLan: (conn) => lan.has(conn)
  })
  const node = {
    privateRouting: false,
    search: async () => [],
    searchGlobal: search.searchGlobal,
    searchRun: search.searchRun,
    searchMagnets,
    openUri: async (uri) => {
      opened.push(uri)
      return { entry: { ...parseUri(uri).entry, streamUrl: '/v1/blob' } }
    }
  }
  const external = openExternal(t, node, resolveMagnet)

  // Connects a relay, found on the search topic or on the LAN. It holds `entries` and answers after `delayMs`, or is a
  // real relay with its real limit on questions (`real`). Returns what it was asked.
  async function connect({ entries = [], delayMs = 0, ...how } = {}) {
    const [a, b] = duplexPair()
    const client = new SecretStream(true, a)
    const server = new SecretStream(false, b)
    t.after(() => {
      client.destroy()
      server.destroy()
    })
    await Promise.all(
      [client, server].map((s) => new Promise((resolve) => s.once('open', resolve)))
    )
    const asked = []
    if (how.real) {
      const relay = newSearch(t, {
        peerConnections: () => new Set([server]),
        connListeners: new Set(),
        publicEntries: async () => entries
      })
      relay.serve({ isMedia: () => true })
    } else {
      serveChannel(server, {
        spec: SEARCH,
        label: 'Searcher',
        handlers: {
          query: async ({ mid }) => {
            asked.push(mid)
            await sleep(delayMs)
            return {
              hits: entries.filter((e) => e.id === mid).map((e) => ({ uri: formatWatchUri(e) }))
            }
          }
        }
      })
    }
    // In the order of the node (src/node/network.js).
    if (how.lan) lan.add(client)
    conns.add(client)
    for (const fn of connListeners) fn(client)
    if (!how.lan) swarm.emit('connection', client, { topics: [SEARCH_TOPIC] })
    return asked
  }
  // An app that has searched before, as after a minute of use.
  const warmUp = async () => {
    await search.searchGlobal({ query: 'something else' })
    await sleep(5000)
  }
  return { swarm, conns, search, external, connect, opened, warmUp }
}

for (const lan of [false, true]) {
  const what = lan ? 'LAN peer' : 'relay'
  test(`a ${what} that comes online 2.5 s after the press plays at once`, async (t) => {
    const { external, connect, opened } = setup(t)
    const playing = press(external)
    await sleep(2500)
    const asked = await connect({ entries: [FILM], lan })
    const { out, ms } = await playing
    assert.equal(out, FILM.title)
    between(ms, 2500, 2800)
    assert.deepEqual(asked, [SALT.id], 'asked once')
    assert.equal(opened.length, 1)
  })
}

for (const warm of [false, true]) {
  const when = warm ? 'was connected' : 'connects'
  test(`a relay that ${when} at the press and answers after 2.6 s plays`, async (t) => {
    const { external, connect, warmUp } = setup(t)
    if (warm) await warmUp()
    const relay = { entries: [FILM], delayMs: 2600 }
    let asked = warm ? await connect(relay) : null
    if (warm) await sleep(5000)
    const before = asked?.length ?? 0
    const playing = press(external)
    asked ??= await connect(relay)
    const { out, ms } = await playing
    assert.equal(out, FILM.title)
    between(ms, 2600, 2900)
    assert.deepEqual(asked.slice(before), [SALT.id], 'asked once')
  })
}

test('a late relay plays when the release found elsewhere fails', async (t) => {
  const { external, connect } = setup(t, {
    searchMagnets: async () => [releaseOf('e')],
    resolveMagnet: async () => {
      throw new Error('no peers')
    }
  })
  const playing = press(external)
  await sleep(2500)
  await connect({ entries: [FILM] })
  assert.equal((await playing).out, FILM.title)
})

// A search asks four relays, and more only after it looked again.
for (const at of [500, 2500]) {
  test(`a fifth relay that connects after ${at} ms plays when the first four lack the film`, async (t) => {
    const { external, connect } = setup(t)
    const playing = press(external)
    for (let i = 0; i < 4; i++) await connect()
    await sleep(at)
    const asked = await connect({ entries: [FILM] })
    const { out, ms } = await playing
    assert.equal(out, FILM.title)
    between(ms, Math.max(at, 1980), Math.max(at, 1980) + 300)
    assert.deepEqual(asked, [SALT.id], 'asked once')
  })
}

test('five connected relays: a slow answer of the fifth is not taken for a no', async (t) => {
  const { external, connect, warmUp } = setup(t)
  await warmUp()
  for (let i = 0; i < 4; i++) await connect()
  await connect({ entries: [FILM], delayMs: 2600 })
  await sleep(11_000)
  const { out, ms } = await press(external)
  assert.equal(out, FILM.title)
  between(ms, 2600, 2900)
})

// The search itself takes 2 s, as on main, then Play waits 3 s.
for (const [what, relay] of [
  ['no relay', null],
  ['a relay that lacks it', {}],
  ['a relay that never answers', { delayMs: 60_000 }]
]) {
  test(`a film nobody has, with ${what}: one more lookup, then the 404`, async (t) => {
    const { swarm, external, connect } = setup(t)
    const playing = press(external)
    const asked = relay && (await connect(relay))
    const { out, ms } = await playing
    assert.equal(out, NOT_FOUND)
    between(ms, 4980, 5200)
    assert.equal(swarm.lookups, 2)
    await sleep(10_000)
    assert.equal(swarm.lookups, 2, 'and nothing looks later')
    if (relay) assert.deepEqual(asked, [SALT.id], 'asked once')
  })
}

test('two quick presses share one more lookup', async (t) => {
  const { swarm, external } = setup(t)
  const playing = press(external)
  await sleep(100)
  await Promise.all([playing, press(external)])
  assert.equal(swarm.lookups, 2)
})

test('another search 0.9 s into the wait still looks for new relays', async (t) => {
  const { swarm, search, external, connect } = setup(t)
  const playing = press(external)
  await connect()
  await sleep(2900)
  const before = swarm.lookups
  const other = search.searchGlobal({ query: HARBOUR.title })
  await sleep(200)
  await connect({ entries: [HARBOUR], real: true })
  assert.deepEqual(
    (await other).map((r) => r.title),
    [HARBOUR.title]
  )
  assert.equal(swarm.lookups, before + 1)
  await playing
})

test('a newer search ends the wait and keeps the late relay', async (t) => {
  const { search, external, connect, opened } = setup(t)
  const playing = press(external)
  await sleep(2500)
  const other = search.searchGlobal({ query: HARBOUR.title })
  await sleep(500)
  const asked = await connect({ entries: [FILM] })
  const { out, ms } = await playing
  assert.equal(out, NOT_FOUND)
  between(ms, 2500, 2600)
  await other
  await sleep(10_000)
  assert.ok(!asked.includes(SALT.id))
  assert.deepEqual(opened, [])
})

test('a Play leaves the relay free for two searches and the Play of a third film', async (t) => {
  const { search, external, connect } = setup(t)
  const playing = press(external)
  await connect({ entries: [HARBOUR, FERN, ORCHARD], real: true })
  assert.equal((await playing).out, NOT_FOUND)
  for (const { title } of [HARBOUR, FERN]) {
    const rows = await search.searchGlobal({ query: title })
    assert.deepEqual(
      rows.map((r) => r.title),
      [title]
    )
  }
  assert.equal((await press(external, { film: THIRD })).out, ORCHARD.title)
})

// A relay answers four questions in 10 s, so the Play that ended must not ask one that connects later.
for (const how of ['the 404', 'a cancel']) {
  test(`after ${how} a new relay is free for three searches and a Play`, async (t) => {
    const { conns, search, external, connect } = setup(t)
    let cancelled = false
    const playing = press(external, { cancelled: () => cancelled })
    for (let i = 0; i < 4; i++) await connect()
    await sleep(2400)
    cancelled = how === 'a cancel'
    assert.equal((await playing).out, NOT_FOUND)
    for (const conn of conns) conn.destroy()
    await sleep(100)
    await connect({ entries: [HARBOUR, FERN, ORCHARD], real: true })
    for (const { title } of [HARBOUR, FERN, ORCHARD]) {
      const rows = await search.searchGlobal({ query: title })
      assert.deepEqual(
        rows.map((r) => r.title),
        [title]
      )
    }
    assert.equal((await press(external, { film: THIRD })).out, ORCHARD.title)
  })
}

// Two presses share one search. The first is cancelled at 2.5 s, the fifth relay connects at 3 s.
for (const [when, releaseMs] of [
  ['while the second waits', 0],
  ['before the second waits', 3000]
]) {
  test(`the first press ends, a fifth relay connects ${when}: the second plays it`, async (t) => {
    let searches = 0
    const { external, connect } = setup(t, {
      searchMagnets: async () => {
        if (searches++ === 0) await sleep(releaseMs)
        return []
      }
    })
    let cancelled = false
    const first = press(external, { cancelled: () => cancelled })
    for (let i = 0; i < 4; i++) await connect()
    await sleep(600)
    const second = press(external)
    await sleep(1900)
    cancelled = true
    assert.equal((await first).out, NOT_FOUND)
    await sleep(500)
    const asked = await connect({ entries: [FILM] })
    assert.equal((await second).out, FILM.title)
    assert.deepEqual(asked, [SALT.id], 'asked once')
  })
}

for (const how of ['cancel', 'close', 'suspend']) {
  test(`${how} ends the wait: the answer that comes after it is not opened`, async (t) => {
    const { search, external, connect, opened } = setup(t)
    let cancelled = false
    const playing = press(external, { cancelled: () => cancelled })
    await connect({ entries: [FILM], delayMs: 2800 })
    await sleep(2400)
    if (how === 'cancel') cancelled = true
    else search[how]()
    const { out, ms } = await playing
    assert.equal(out, NOT_FOUND)
    between(ms, 2400, 2500)
    await sleep(10_000)
    assert.deepEqual(opened, [])
  })
}

test('a press before a suspend stays ended when the same search goes on at once', async (t) => {
  const { search, external, connect, opened } = setup(t)
  const playing = press(external)
  const asked = await connect({ entries: [FILM], delayMs: 2800, lan: true })
  await sleep(2400)
  search.suspend()
  const same = search.searchGlobal({ id: SALT.id, query: SALT.title })
  assert.equal((await playing).out, NOT_FOUND)
  assert.deepEqual(
    (await same).map((r) => r.title),
    [FILM.title]
  )
  assert.deepEqual(asked, [SALT.id], 'on the question that was open')
  await sleep(10_000)
  assert.deepEqual(opened, [])
})

test('a press before a suspend stays ended after the resume; a new press plays', async (t) => {
  const { search, external, connect, opened } = setup(t)
  const playing = press(external)
  await sleep(2400)
  search.suspend()
  await sleep(600)
  const again = press(external)
  await sleep(500)
  await connect({ entries: [FILM] })
  const { out, ms } = await playing
  assert.equal(out, NOT_FOUND)
  between(ms, 2400, 2500)
  assert.equal((await again).out, FILM.title)
  await sleep(10_000)
  assert.equal(opened.length, 1)
})

test('a relay that answers at once is not slower', async (t) => {
  const { external, connect } = setup(t)
  const playing = press(external)
  await connect({ entries: [FILM], delayMs: 100 })
  const { out, ms } = await playing
  assert.equal(out, FILM.title)
  between(ms, 100, 400)
})

test('a release found elsewhere does not wait for the relays', async (t) => {
  const { external } = setup(t, { searchMagnets: async () => [releaseOf('b')] })
  const { out, ms } = await press(external)
  assert.equal(out, 'bittorrent')
  between(ms, 1980, 2100)
})

test('a prewarm does not wait for late relays', async (t) => {
  const { external, connect } = setup(t)
  const t0 = Date.now()
  const warming = external.prewarmPlay(SALT)
  const asked = await connect()
  assert.equal((await warming).ok, false)
  between(Date.now() - t0, 1980, 2100)
  assert.deepEqual(asked, [SALT.id])
})

test('HTTP: Play is told when its client drops the request', { timeout: 20_000 }, async (t) => {
  const plays = []
  const external = {
    resolvePlay: (req, { cancelled = () => null } = {}) =>
      new Promise((resolve) => plays.push({ cancelled, resolve }))
  }
  const srv = createApi({ node: null, external, fallbackStatus: { peers: 0 } })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const started = async (n) => {
    for (let i = 0; plays.length < n && i < 500; i++) await sleep(10)
    assert.equal(plays.length, n)
    return plays[n - 1]
  }
  const ask = (title, signal) =>
    fetch(`http://127.0.0.1:${srv.address().port}/v1/external/play`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ title }),
      signal
    })

  const done = ask('Kept')
  const kept = await started(1)
  const early = kept.cancelled()
  kept.resolve({ mode: 'external' })
  assert.equal((await done).status, 200)

  const ctl = new AbortController()
  const dropped = ask('Dropped', ctl.signal).catch((err) => err.name)
  const play = await started(2)
  ctl.abort()
  assert.equal(await dropped, 'AbortError')
  for (let i = 0; !play.cancelled() && i < 300; i++) await sleep(10)
  const cancelled = play.cancelled()
  play.resolve({ mode: 'external' })
  assert.deepEqual([early, cancelled], [false, true])
})

// A real swarm: the relay announces itself only after the lookup that Play started has finished.
test('a relay that comes online during the first press plays', { timeout: 90_000 }, async (t) => {
  const testnet = await createTestnet(3)
  const nodes = []
  t.after(async () => {
    for (const node of nodes) await node.close()
    await testnet.destroy()
  })
  const open = async () => {
    const node = await createNode({ storage: tmp(t), bootstrap: testnet.bootstrap })
    nodes.push(node)
    return node
  }
  const relay = await open()
  const put = { id: SALT.id, title: FILM.title }
  await relay.append(await relay.put(put, Readable.from([Buffer.alloc(100_000, 1)])))
  const external = openExternal(t, await open())
  const nobody = await press(external)
  t.diagnostic(`nobody online: ${nobody.out} after ${nobody.ms} ms`)
  assert.equal(nobody.out, NOT_FOUND)

  const second = openExternal(t, await open())
  const playing = press(second)
  await sleep(2500)
  relay.serveSearch({ isMedia: () => true })
  const { out, ms } = await playing
  t.diagnostic(`relay online after 2500 ms: ${out} after ${ms} ms`)
  // Main needs a second press here; either way the app is warm after it.
  await press(second)
  await sleep(3000)
  const lacks = await press(second, { film: NOBODYS })
  t.diagnostic(`relay connected without the film: ${lacks.out} after ${lacks.ms} ms`)
  assert.equal(out, FILM.title)
  assert.equal(lacks.out, NOT_FOUND)
})
