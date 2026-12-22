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
function setup(t, opts = {}) {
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
    },
    ...opts
  })
  t.after(() => gs.close())
  // The relay holds Harbour Light while `has()`, answers after `delayMs`, never if `silent()`, and like a real relay
  // answers at most `max` (4) queries in 10 s.
  async function connectRelay({
    delayMs = 0,
    has = () => true,
    silent = () => false,
    max = 4
  } = {}) {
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
          if (queries.length > max) throw new Error('busy')
          if (silent()) await new Promise(() => {})
          await sleep(delayMs)
          return { hits: has() && 'harbour light'.includes(q) ? [{ uri: HARBOUR }] : [] }
        }
      }
    })
    conns.add(clientConn)
    for (const fn of listeners) fn(clientConn)
    return queries
  }
  return { gs, connectRelay, updates: () => updates }
}

// Moves the clock `ms` ahead and keeps it running, so waits measured with Date.now() still end.
function jumpClock(t, ms) {
  if (t.ticking) return t.mock.timers.tick(ms)
  t.ticking = true
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + ms })
  const tick = setInterval(() => t.mock.timers.tick(50), 50)
  t.after(() => clearInterval(tick))
}

const ARGS = { query: 'harbour light', id: 'imdb:tt1234567' }
const FILE = `${'a'.repeat(64)}:0`
const asks = (queries) => queries.filter((q) => q === 'harbour light').length
const titles = (found) => found.map((r) => r.title)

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

// Every order of: the user's search and a prewarm with the same words and id starting, the first one returning
// (empty when no relay is there yet), the relay (answering in 450 ms) connecting, and 8 other prewarms filling the
// cache between the two or after. In each the relay is asked once per run, both callers get the hit unless the first
// returned before any relay, the search on screen shows it, and a cast link still names the relay.
test(
  'a search and a prewarm with the same words share one run in every order',
  { timeout: 30_000 },
  async (t) => {
    const others = ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh'].map((w) => `${w} episode`)
    const cells = []
    for (const first of ['foreground', 'background'])
      for (const snapshot of [false, true])
        for (const peer of ['before', 'between', 'after'])
          for (const evict of ['none', 'between', 'after'])
            cells.push({ first, snapshot, peer, evict })
    const run = async ({ first, snapshot, peer, evict }) => {
      const { gs, connectRelay } = setup(t)
      let queries = null
      const connect = async () => (queries = await connectRelay({ delayMs: 450, max: Infinity }))
      const fill = () =>
        Promise.all(others.map((query) => gs.searchGlobal({ query, background: true })))
      let filled = null
      if (peer === 'before') await connect()
      const a = gs.searchGlobal({ ...ARGS, background: first === 'background' })
      if (snapshot) await a
      else await sleep(50)
      if (evict === 'between') filled = fill()
      if (peer === 'between') await connect()
      const b = gs.searchGlobal({ ...ARGS, background: first !== 'background' })
      await sleep(50)
      if (peer === 'after') await connect()
      const [gotA, gotB] = (await Promise.all([a, b])).map(titles)
      await filled
      if (evict === 'after') await fill()
      const shown = titles(await gs.searchGlobal({ ...ARGS, cached: true }))
      return { a: gotA, b: gotB, asks: asks(queries), shown, holders: gs.holdersOf(FILE).length }
    }
    const got = await Promise.all(cells.map(async (c) => ({ ...c, ...(await run(c)) })))
    const hit = ['Harbour Light']
    const want = got.map((c) => ({
      ...c,
      a: c.snapshot && c.peer !== 'before' ? [] : hit,
      b: hit,
      // A prewarm that already returned and was pushed out of the cache has ended: the search after it is a new run.
      asks:
        c.first === 'background' && c.snapshot && c.peer === 'before' && c.evict === 'between'
          ? 2
          : 1,
      shown: hit,
      holders: 1
    }))
    assert.deepEqual(got, want)
  }
)

// Two callers of one run, one relay answering empty at once and one answering with the hit after the second joined.
for (const renewed of [false, true]) {
  test(
    `both callers of a ${renewed ? 'renewed' : 'first'} run get the hit of a slow relay after another answered empty`,
    { timeout: 20_000 },
    async (t) => {
      const cells = await Promise.all(
        ['foreground', 'background'].map(async (first) => {
          const { gs, connectRelay } = setup(t)
          const empty = await connectRelay({ has: () => false })
          const holder = await connectRelay({ delayMs: 400 })
          if (renewed) assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
          return { first, gs, empty, holder }
        })
      )
      if (renewed) jumpClock(t, 10_500)
      const got = await Promise.all(
        cells.map(async ({ first, gs, empty, holder }) => {
          const a = gs.searchGlobal({ ...ARGS, background: first === 'background' })
          await sleep(50)
          const b = gs.searchGlobal({ ...ARGS, background: first !== 'background' })
          const [gotA, gotB] = (await Promise.all([a, b])).map(titles)
          return { first, a: gotA, b: gotB, asks: [asks(empty), asks(holder)] }
        })
      )
      const hit = ['Harbour Light']
      const each = renewed ? 2 : 1
      assert.deepEqual(
        got,
        cells.map(({ first }) => ({ first, a: hit, b: hit, asks: [each, each] }))
      )
    }
  )
}

// A renewal that finds nothing: the second caller returns once both relays answered, the first waits on for a new one.
async function sharedRenewal(t) {
  const { gs, connectRelay } = setup(t)
  let has = true
  await connectRelay({ has: () => false })
  await connectRelay({ has: () => has, delayMs: 300 })
  assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
  has = false
  jumpClock(t, 10_500)
  let settled = false
  const first = gs.searchGlobal(ARGS).finally(() => (settled = true))
  await sleep(50)
  assert.deepEqual(await gs.searchGlobal({ ...ARGS, background: true }), [])
  assert.equal(settled, false, 'the first caller still waits')
  return { gs, first }
}

test(
  'a cast tap finds the old relay until the last caller of a shared refresh returns',
  { timeout: 20_000 },
  async (t) => {
    const { gs, first } = await sharedRenewal(t)
    assert.equal(gs.holdersOf(FILE).length, 1, 'one caller returned, the other still waits')
    assert.deepEqual(await first, [])
    assert.equal(gs.holdersOf(FILE).length, 0, 'gone once the last caller returned without it')
  }
)

test(
  'a shared refresh that a caller still waits on keeps the old relay for at most 60 s',
  { timeout: 20_000 },
  async (t) => {
    const { gs, first } = await sharedRenewal(t)
    assert.equal(gs.holdersOf(FILE).length, 1)
    jumpClock(t, 60_000)
    assert.equal(gs.holdersOf(FILE).length, 0)
    await first
  }
)

test('asked again after an empty answer, the relay is asked again and its new file is found', async (t) => {
  const { gs, connectRelay } = setup(t)
  let has = false
  const queries = await connectRelay({ has: () => has })
  assert.deepEqual(await gs.searchGlobal(ARGS), [])
  has = true
  const again = gs.searchGlobal({ ...ARGS, background: true })
  assert.deepEqual(titles(await again), ['Harbour Light'])
  assert.equal(asks(queries), 2)
  assert.deepEqual(titles(await gs.searchGlobal({ ...ARGS, cached: true })), ['Harbour Light'])
})

test(
  'past 10 s a prewarm starts a new run that the search on screen shares: a new relay is asked once',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay } = setup(t)
    const first = await connectRelay({ delayMs: 300 })
    assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
    jumpClock(t, 10_500)
    const prewarm = gs.searchGlobal({ ...ARGS, background: true })
    await sleep(50)
    const second = await connectRelay()
    assert.deepEqual(titles(await prewarm), ['Harbour Light'])
    assert.equal(asks(first), 2, 'the new run asks the first relay again')
    assert.equal(asks(second), 1, 'one ask for the shared run, not one per slot')
  }
)

test(
  'past 10 s a refresh no relay answers shows nothing old, but a cast of the row still shown finds its relay until it returns',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay } = setup(t)
    let silent = false
    const queries = await connectRelay({ silent: () => silent })
    assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
    silent = true
    jumpClock(t, 10_500)
    const refresh = gs.searchGlobal({ ...ARGS, background: true })
    await sleep(100)
    assert.equal(asks(queries), 2)
    assert.deepEqual(
      await gs.searchGlobal({ ...ARGS, cached: true }),
      [],
      'no old hit in the new run'
    )
    assert.equal(gs.holdersOf(FILE).length, 1, 'the cast tap still finds the relay')
    assert.deepEqual(await refresh, [])
    assert.equal(gs.holdersOf(FILE).length, 0, 'gone once the refresh returned without it')
  }
)

test(
  'with two relays, one answering a refresh empty and one still answering, a cast tap finds the relay until it returns',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay } = setup(t)
    let has = true
    const empty = await connectRelay({ has: () => false })
    const holder = await connectRelay({ has: () => has, delayMs: 300 })
    assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
    has = false
    jumpClock(t, 10_500)
    const refresh = gs.searchGlobal(ARGS)
    await sleep(100)
    assert.equal(asks(empty), 2, 'the empty relay answered the refresh')
    assert.equal(gs.holdersOf(FILE).length, 1, 'the other is still answering: the tap finds it')
    assert.deepEqual(await refresh, [])
    assert.equal(asks(holder), 2)
    assert.equal(gs.holdersOf(FILE).length, 0, 'it answered without the file')
  }
)

test(
  'a search asked again after a refresh that found nothing brings back no old hit or relay',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay } = setup(t)
    let has = true
    let silent = false
    const queries = await connectRelay({ has: () => has, silent: () => silent })
    assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
    has = false
    jumpClock(t, 10_500)
    assert.deepEqual(await gs.searchGlobal(ARGS), [])
    silent = true
    gs.searchGlobal(ARGS).catch(() => {})
    await sleep(100)
    assert.equal(asks(queries), 3)
    assert.deepEqual(await gs.searchGlobal({ ...ARGS, cached: true }), [])
    assert.equal(gs.holdersOf(FILE).length, 0)
  }
)

// After the lookup ends (suspend, the idle timeout, or suspend after another search took the screen), a search
// started 61 s later that no relay answers yet brings back no old hit or relay.
for (const end of ['suspend', 'idle', 'another search, then suspend']) {
  test(
    `a search after the lookup ended (${end}) brings back no old hit or relay`,
    { timeout: 20_000 },
    async (t) => {
      const { gs, connectRelay } = setup(t, end === 'idle' ? { idleMs: 150 } : {})
      let silent = false
      const queries = await connectRelay({ silent: () => silent })
      assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
      silent = true
      if (end === 'another search, then suspend') {
        jumpClock(t, 10_500)
        gs.searchGlobal(ARGS).catch(() => {})
        await sleep(100)
        gs.searchGlobal({ query: 'other film' }).catch(() => {})
        await sleep(100)
      }
      if (end === 'idle') await sleep(400)
      else gs.suspend()
      await sleep(100)
      jumpClock(t, 61_000)
      gs.searchGlobal(ARGS).catch(() => {})
      await sleep(100)
      assert.ok(asks(queries) >= 2)
      assert.deepEqual(await gs.searchGlobal({ ...ARGS, cached: true }), [])
      assert.equal(gs.holdersOf(FILE).length, 0)
    }
  )
}

test(
  'past 10 s a refresh that finds nothing shows nothing, and asked again it asks the relay again',
  { timeout: 20_000 },
  async (t) => {
    const { gs, connectRelay } = setup(t)
    let has = true
    const queries = await connectRelay({ has: () => has })
    assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
    has = false
    jumpClock(t, 10_500)
    assert.deepEqual(await gs.searchGlobal(ARGS), [])
    has = true
    assert.deepEqual(titles(await gs.searchGlobal(ARGS)), ['Harbour Light'])
    assert.equal(asks(queries), 3)
  }
)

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
