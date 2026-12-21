// Which searches a relay that connects late is asked: the user's (foreground) search first, then a running prewarm,
// never an older, ended or cached search, and never the same search twice.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Duplex } from 'streamx'
import SecretStream from '@hyperswarm/secret-stream'
import { createGlobalSearch } from '../src/search.js'
import { formatWatchUri } from '../src/protocol.js'
import { serveChannel } from '../src/control-channel.js'
import { SEARCH } from '../spec/protocols.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeSwarm() {
  const swarm = new EventEmitter()
  swarm.join = () => ({ destroy: async () => {} })
  return swarm
}

async function noisePair() {
  let rawB
  const rawA = new Duplex({
    write(data, cb) {
      rawB.push(data)
      cb(null)
    },
    final(cb) {
      rawB.push(null)
      cb(null)
    }
  })
  rawB = new Duplex({
    write(data, cb) {
      rawA.push(data)
      cb(null)
    },
    final(cb) {
      rawA.push(null)
      cb(null)
    }
  })
  const client = new SecretStream(true, rawA)
  const server = new SecretStream(false, rawB)
  await Promise.all([
    new Promise((resolve, reject) => {
      client.once('open', resolve)
      client.once('error', reject)
    }),
    new Promise((resolve, reject) => {
      server.once('open', resolve)
      server.once('error', reject)
    })
  ])
  return [client, server]
}

const HARBOUR = formatWatchUri({
  id: 'harbour-light',
  title: 'Harbour Light',
  sha256: 'a'.repeat(64),
  blobs: 'a'.repeat(64),
  blob: { blockOffset: 0, blockLength: 10, byteOffset: 0, byteLength: 5000 }
})

// A searcher on a LAN with no peers yet, and a way to connect a relay to it later.
function setup(t) {
  const swarm = fakeSwarm()
  const conns = new Set()
  const listeners = new Set()
  let updates = 0
  const gs = createGlobalSearch({
    swarm,
    peerConnections: () => conns,
    connListeners: listeners,
    isPrivate: () => false,
    isLan: () => true,
    isSourcePeer: () => false,
    publicEntries: async () => [],
    onUpdate: () => {
      updates++
    }
  })
  t.after(() => gs.close())
  // The relay holds Harbour Light, answers after `delayMs`, and like a real relay answers at most 4 queries in 10 s.
  async function connectRelay({ delayMs = 0 } = {}) {
    const [clientConn, serverConn] = await noisePair()
    t.after(() => {
      clientConn.destroy()
      serverConn.destroy()
    })
    const queries = []
    serveChannel(serverConn, {
      spec: SEARCH,
      label: 'Searcher',
      handlers: {
        query: async ({ q }) => {
          queries.push(q)
          if (queries.length > 4) throw new Error('busy')
          await sleep(delayMs)
          return { hits: 'harbour light'.includes(q) ? [{ uri: HARBOUR }] : [] }
        }
      }
    })
    conns.add(clientConn)
    for (const fn of listeners) fn(clientConn)
    return queries
  }
  return { gs, connectRelay, updates: () => updates }
}

test(
  'a relay that connects 3 s into a search is asked once and its late hit is shown',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay, updates } = setup(t)
    const t0 = Date.now()
    assert.deepEqual(await gs.searchGlobal({ query: 'harbour light' }), [])
    await sleep(3000 - (Date.now() - t0))
    const queries = await connectRelay({ delayMs: 800 })
    await sleep(300)
    // The TV refreshes while the relay is still answering: it waits for that answer, it does not ask again.
    const refreshed = await gs.searchGlobal({ query: 'harbour light' })
    assert.deepEqual(
      refreshed.map((r) => r.title),
      ['Harbour Light']
    )
    assert.ok(updates() >= 1, 'the late hit pushes an update')
    // What the TV reads on that update: the hits already in hand, without asking any relay.
    const shown = await gs.searchGlobal({ query: 'harbour light', cached: true })
    assert.deepEqual(
      shown.map((r) => r.title),
      ['Harbour Light']
    )
    assert.deepEqual(await gs.searchGlobal({ query: 'older query', cached: true }), [])
    assert.deepEqual(
      queries,
      ['harbour light'],
      'one query for the search, none for the cached reads'
    )
  }
)

test(
  'a prewarm started 20 ms after the selected search does not take the late relay from it',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay } = setup(t)
    const selected = gs.searchGlobal({ query: 'harbour light' })
    await sleep(20)
    const prewarm = gs.searchGlobal({ query: 'harbour', background: true })
    await sleep(500)
    const queries = await connectRelay()
    assert.deepEqual(
      (await selected).map((r) => r.title),
      ['Harbour Light']
    )
    assert.deepEqual(
      (await prewarm).map((r) => r.title),
      ['Harbour Light']
    )
    assert.deepEqual(
      queries,
      ['harbour light', 'harbour'],
      'the selected search first, then the prewarm'
    )
  }
)

test(
  'typed prefixes do not use up the late relay before the selected lookup',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay } = setup(t)
    const prefixes = ['ha', 'har', 'harb', 'harbo'].map((query) => gs.searchGlobal({ query }))
    const t0 = Date.now()
    const selected = gs.searchGlobal({ query: 'harbour light' })
    await sleep(200)
    const queries = await connectRelay()
    assert.deepEqual(
      (await selected).map((r) => r.title),
      ['Harbour Light']
    )
    assert.ok(Date.now() - t0 < 2500, `selected hit took ${Date.now() - t0} ms`)
    await Promise.all(prefixes)
    assert.deepEqual(queries, ['harbour light'])
  }
)

for (const first of ['foreground', 'background']) {
  test(
    `a ${first} search and one the other way with the same words, before any relay, share one ask`,
    { timeout: 20_000 },
    async (t) => {
      const { gs, connectRelay } = setup(t)
      const args = { query: 'harbour light', id: 'imdb:tt1234567' }
      const a = gs.searchGlobal({ ...args, background: first === 'background' })
      const b = gs.searchGlobal({ ...args, background: first !== 'background' })
      await sleep(50)
      const queries = await connectRelay()
      for (const found of await Promise.all([a, b]))
        assert.deepEqual(
          found.map((r) => r.title),
          ['Harbour Light']
        )
      assert.deepEqual(queries, ['harbour light'], 'one query, not one per search')
    }
  )
}

test(
  'the search on screen stays readable past 10 s while it takes late answers; an older one does not',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay, updates } = setup(t)
    assert.deepEqual(await gs.searchGlobal({ query: 'older query' }), [])
    assert.deepEqual(await gs.searchGlobal({ query: 'harbour light' }), [])
    // 10.5 s later, still inside the search's 60 s of taking answers, a relay connects and answers.
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10_500 })
    const queries = await connectRelay()
    for (let i = 0; i < 100 && !updates(); i++) await sleep(20)
    assert.deepEqual(queries, ['harbour light'])
    const shown = await gs.searchGlobal({ query: 'harbour light', cached: true })
    assert.deepEqual(
      shown.map((r) => r.title),
      ['Harbour Light']
    )
    assert.deepEqual(await gs.searchGlobal({ query: 'older query', cached: true }), [])
  }
)

test(
  'background searches that fill the cache do not lose the late hits of the search on screen',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay, updates } = setup(t)
    assert.deepEqual(await gs.searchGlobal({ query: 'harbour light' }), [])
    // Eight prewarms, e.g. sent by paired phones, push the search on screen out of the 8-run cache.
    const others = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh'].map((w) => `${w} episode`)
    await Promise.all(others.map((query) => gs.searchGlobal({ query, background: true })))
    const queries = await connectRelay()
    for (let i = 0; i < 100 && !updates(); i++) await sleep(20)
    assert.ok(queries.includes('harbour light'))
    const shown = await gs.searchGlobal({ query: 'harbour light', cached: true })
    assert.deepEqual(
      shown.map((r) => r.title),
      ['Harbour Light']
    )
    // A cast link for that hit still names the relay that answered it.
    assert.equal(gs.holdersOf(`${'a'.repeat(64)}:0`).length, 1)
  }
)

test('after a suspend a new relay is asked only the new search', { timeout: 20_000 }, async (t) => {
  const { gs, connectRelay } = setup(t)
  const old = gs.searchGlobal({ query: 'old harbour' })
  const oldPrewarm = gs.searchGlobal({ query: 'old light', background: true })
  await sleep(50)
  gs.suspend()
  await Promise.all([old, oldPrewarm])
  const fresh = gs.searchGlobal({ query: 'harbour light' })
  await sleep(200)
  const queries = await connectRelay()
  assert.deepEqual(
    (await fresh).map((r) => r.title),
    ['Harbour Light']
  )
  assert.deepEqual(queries, ['harbour light'])
})
