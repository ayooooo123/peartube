// A listing says 'discovering' only while a lookup for the file runs. A closed core, a file that needs no peer and a
// lookup that gave no answer are 'idle': nothing is being checked. On a local testnet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Duplex, Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import hypercoreCrypto from 'hypercore-crypto'
import Hyperswarm from 'hyperswarm'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'
import { createNetworkTopics } from '../src/node/network-topics.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-swarm-state-'))
const LOOKUP_MS = 15_000

async function until(fn, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function play(hit, range = null) {
  const res = await fetch(hit.streamUrl, range ? { headers: { Range: range } } : {})
  return Buffer.from(await res.arrayBuffer())
}

const row = async (node, id) => (await node.search(id))[0]

// The node gives updates for other reasons too: wait until none came for a while.
async function quiet(count) {
  for (let last = -1; last !== count();) {
    last = count()
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}

// A read 6 s from now, so that it starts a new lookup round.
function lookUpLater(t, node, blobs, ms = 6_000) {
  const realNow = Date.now
  const clock = t.mock.method(Date, 'now', () => realNow() + ms)
  node.lookupContent(blobs)
  clock.mock.restore()
}

// Records each time limit of a lookup, so that a test can say when it passes. Other parts of the node also have timers
// of 15 s, so only the ones that the lookups set count.
function lookupLimits(t) {
  const limits = []
  const realSetTimeout = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    const timer = realSetTimeout(fn, ms, ...args)
    if (ms === LOOKUP_MS && new Error().stack.includes('network-topics.js')) limits.push(fn)
    return timer
  })
  return limits
}

// A viewer that has read the start of the file and whose swarm flushes hang from then on.
async function hungViewer(t, id) {
  const { pub, channel, bootstrap } = await publisher(t, id, 6 * 1024 * 1024)
  const count = { updates: 0 }
  const viewer = await createNode({ storage: tmp(), bootstrap, onchange: () => count.updates++ })
  const flushes = []
  t.after(async () => {
    delete viewer.swarm.flush
    for (const resolve of flushes) resolve(true)
    await viewer.close()
  })
  await viewer.addSource({ key: channel, kind: 'channel' })
  const hit = await until(() => row(viewer, id))
  viewer.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  await play(hit, 'bytes=0-1023')
  return { viewer, pub, flushes, count }
}

// A publisher with one file, and the options of a viewer that follows it.
async function publisher(t, id, size, dhtNodes = 3) {
  const testnet = await createTestnet(dhtNodes)
  const seeder = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
  let closed = false
  const goOffline = async () => {
    if (closed) return
    closed = true
    await seeder.close()
    await testnet.destroy()
  }
  t.after(goOffline)
  const bytes = randomBytes(size)
  const pub = await seeder.publish({ id, title: 'Test file' }, Readable.from([bytes]))
  return {
    bytes,
    pub,
    seeder,
    testnet,
    goOffline,
    channel: seeder.status().channel,
    bootstrap: testnet.bootstrap
  }
}

// A viewer that lists the file but has not opened it, and that cannot reach the holder any more.
async function cutOffViewer(t, id, dhtNodes) {
  const { pub, seeder, testnet, channel, bootstrap } = await publisher(
    t,
    id,
    6 * 1024 * 1024,
    dhtNodes
  )
  const viewer = await createNode({ storage: tmp(), bootstrap })
  t.after(() => viewer.close())
  await viewer.addSource({ key: channel, kind: 'channel' })
  const hit = await until(() => row(viewer, id))
  const holder = Buffer.from(seeder.swarm.keyPair.publicKey).toString('hex')
  const topic = hypercoreCrypto.discoveryKey(Buffer.from(pub.blobs, 'hex'))
  // Whether a lookup of the file found the holder. Hyperswarm forgets a peer that it could not reach.
  const holderFound = () =>
    Boolean(viewer.swarm.peers.get(holder)?.topics.some((found) => topic.equals(found)))
  const tried = []
  const cut = () => {
    const { dht } = viewer.swarm
    const connect = dht.connect
    dht.connect = (key, opts) => {
      if (Buffer.from(key).toString('hex') === holder && holderFound()) tried.push(Date.now())
      const conn = connect.call(dht, key, opts)
      conn.destroy(new Error('no route'))
      return conn
    }
    for (const conn of viewer.swarm.connections) conn.destroy()
  }
  const settled = async () => {
    const answer = await until(async () => {
      const r = await row(viewer, id)
      return r.swarmState === 'settled' && r
    })
    assert.ok(answer, 'the lookup settles')
    assert.equal(answer.playable, false)
    return answer
  }
  const read = () => play(hit, 'bytes=0-1023').catch(() => {})
  return {
    viewer,
    pub,
    seeder,
    bootstrap,
    nodes: testnet.nodes,
    holderFound,
    tried,
    cut,
    settled,
    read
  }
}

test('a published file is idle: closed at rest, and while it plays with no peer', async (t) => {
  const node = await createNode({ storage: tmp(), bootstrap: [] })
  t.after(() => node.close())
  const id = 'mb:testowned:s01e01'
  const bytes = randomBytes(300_000)
  await node.publish({ id, title: 'Test file' }, Readable.from([bytes]))

  const rest = await row(node, id)
  assert.equal(rest.playable, true)
  assert.equal(rest.swarmState, 'idle', 'no lookup runs for a file that nobody plays')

  assert.deepEqual(await play(rest), bytes)
  assert.equal((await row(node, id)).swarmState, 'idle', 'a whole local file needs no lookup')
})

test(
  'a saved copy that plays offline does not stay discovering',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testsaved:s01e01'
    const { bytes, channel, bootstrap, goOffline } = await publisher(t, id, 700_000)
    const viewer = await createNode({ storage: tmp(), bootstrap })
    t.after(() => viewer.close())
    await viewer.addSource({ key: channel, kind: 'channel' })
    const hit = await until(() => row(viewer, id))
    assert.equal(hit.open, false)
    assert.equal(hit.swarmState, 'idle', 'a file that nobody opened is not being looked up')
    assert.deepEqual(await play(hit), bytes)

    // The only seeder leaves, so the verdict that counted it no longer stands.
    await goOffline()
    const alone = await until(async () => {
      const r = await row(viewer, id)
      return r.swarmState !== 'discovering' && r.seeders === 0 && r
    }, 30_000)
    assert.ok(alone, 'the open core leaves discovering when its seeder is gone')
    assert.equal(alone.playable, true)
  }
)

test(
  'a saved copy that plays after a restart with no network is idle',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testrestart:s01e01'
    const { bytes, channel, bootstrap, goOffline } = await publisher(t, id, 700_000)
    const storage = tmp()
    let viewer = await createNode({ storage, bootstrap })
    t.after(() => viewer.close())
    await viewer.addSource({ key: channel, kind: 'channel' })
    assert.deepEqual(await play(await until(() => row(viewer, id))), bytes)
    await viewer.close()
    await goOffline()

    viewer = await createNode({ storage, bootstrap: [] })
    await viewer.addSource({ key: channel, kind: 'channel' })
    const saved = await until(() => row(viewer, id))
    assert.equal(saved.cachedBytes, bytes.length)
    assert.deepEqual(await play(saved), bytes)
    const playing = await row(viewer, id)
    assert.equal(playing.open, true, 'the core that plays is open')
    assert.equal(playing.swarmState, 'idle', 'a complete file is not looked up')
  }
)

test(
  'a private-mode file that plays is idle, because private mode looks no file up',
  { timeout: 120_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const node = await createNode({
      storage: tmp(),
      bootstrap: testnet.bootstrap,
      privateRouting: true
    })
    t.after(async () => {
      await node.close()
      await testnet.destroy()
    })
    const id = 'mb:testprivate:s01e01'
    const bytes = randomBytes(300_000)
    await node.publish({ id, title: 'Test file' }, Readable.from([bytes]))
    assert.deepEqual(await play(await row(node, id)), bytes)
    node.lookupContent((await node.findEntry((await row(node, id)).key)).blobs)
    assert.equal((await row(node, id)).swarmState, 'idle')
  }
)

test(
  'a lookup that gets no answer is discovering for a limited time, and its end is reported',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testhung:s01e01'
    const limits = lookupLimits(t)
    const { viewer, pub, flushes, count } = await hungViewer(t, id)
    assert.equal((await row(viewer, id)).open, true)
    assert.equal((await row(viewer, id)).swarmState, 'discovering', 'the lookup runs')

    // Reads go on, and each starts a new round. The limit still runs from the first one.
    lookUpLater(t, viewer, pub.blobs)
    assert.equal((await row(viewer, id)).swarmState, 'discovering')
    // Nothing reads the listing between the limit and the count, because a read can give an update itself.
    await quiet(() => count.updates)
    const before = count.updates
    for (const fn of limits) fn()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(count.updates, before + 1, 'a client that saw discovering is told to read again')
    assert.equal((await row(viewer, id)).swarmState, 'idle', 'a hung lookup stops being reported')

    // The late answer of the latest round still settles the file.
    await until(() => flushes.length >= 2)
    for (const resolve of flushes) resolve(true)
    const settled = await until(async () => {
      const r = await row(viewer, id)
      return r.swarmState === 'settled' && r
    })
    assert.ok(settled, 'the answer that came late settles the file')
    assert.equal(settled.seeders, 1)
  }
)

test(
  'a settled answer says when the oldest query behind it started',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testlookedup:s01e01'
    const begin = Date.now()
    const { viewer, pub, flushes } = await hungViewer(t, id)
    const settled = () =>
      until(async () => {
        const r = await row(viewer, id)
        return r.swarmState === 'settled' && r
      })
    await until(() => flushes.length >= 1)
    assert.equal((await row(viewer, id)).lookedUpAt, undefined, 'no answer yet, so no time')
    delete viewer.swarm.flush
    for (const resolve of flushes) resolve(true)
    const first = await settled()
    assert.ok(first.lookedUpAt >= begin && first.lookedUpAt <= Date.now(), 'the first lookup')

    // From here each DHT query for the file ends when the test says so.
    const topic = hypercoreCrypto.discoveryKey(Buffer.from(pub.blobs, 'hex'))
    const { dht } = viewer.swarm
    const lookup = dht.lookup
    const answers = []
    dht.lookup = (target, opts) => {
      if (Buffer.compare(target, topic) !== 0) return lookup.call(dht, target, opts)
      const query = {
        successes: 0,
        errors: 0,
        closestNodes: [],
        destroy() {},
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise((resolve) =>
              answers.push((successes = 3, errors = 0) => {
                Object.assign(query, { successes, errors })
                resolve({ done: true })
              })
            )
        })
      }
      return query
    }
    t.after(() => delete dht.lookup)

    const base = Date.now()
    lookUpLater(t, viewer, pub.blobs, 6_000)
    await until(() => answers.length === 1)
    lookUpLater(t, viewer, pub.blobs, 40_000)
    assert.equal((await row(viewer, id)).lookedUpAt, undefined, 'the last answer no longer counts')
    answers[0]()
    const joined = await settled()
    assert.equal(answers.length, 1, 'the second round joined the running query')
    assert.ok(joined.lookedUpAt >= base + 6_000, 'the time of the query')
    assert.ok(joined.lookedUpAt < base + 40_000, 'not the time of the round that joined it')

    lookUpLater(t, viewer, pub.blobs, 80_000)
    await until(() => answers.length === 2)
    answers[1]()
    assert.ok((await settled()).lookedUpAt >= base + 80_000, 'a new round has a new time')

    // Hyperswarm asks by itself, and a round joins that query.
    viewer.swarm.status(topic).refresh()
    await until(() => answers.length === 3)
    lookUpLater(t, viewer, pub.blobs, 120_000)
    answers[2]()
    assert.equal((await settled()).lookedUpAt, undefined, 'a start that is not known is not given')
    assert.equal(answers.length, 3)

    lookUpLater(t, viewer, pub.blobs, 160_000)
    await until(() => answers.length === 4)
    answers[3](1, 3)
    assert.equal(
      (await settled()).lookedUpAt,
      undefined,
      'one answer among many failures proves nothing'
    )

    // A round whose query was answered still waits for its connections when the next round gets no answer.
    const held = []
    viewer.swarm.flush = () => new Promise((resolve) => held.push(resolve))
    lookUpLater(t, viewer, pub.blobs, 200_000)
    await until(() => answers.length === 5)
    answers[4]()
    await until(() => held.length >= 1)
    lookUpLater(t, viewer, pub.blobs, 240_000)
    await until(() => answers.length === 6)
    delete viewer.swarm.flush
    answers[5](0, 3)
    for (const resolve of held) resolve(true)
    assert.equal(
      (await settled()).lookedUpAt,
      undefined,
      'an unanswered query gets no time from another one'
    )
  }
)

test(
  'a lookup that no DHT node answered has no time, and a later answered one has its own',
  { timeout: 180_000 },
  async (t) => {
    const { viewer, pub, seeder, nodes, cut, settled, read } = await cutOffViewer(
      t,
      'mb:testunanswered:s01e01'
    )
    // The nodes ignore requests but keep their ports. A freed port can go to a node of another test, which answers.
    for (const { io } of nodes) t.mock.method(io, 'onrequest', () => {})
    cut()
    read()
    assert.equal((await settled()).lookedUpAt, undefined, 'nobody was asked, so nothing is known')

    for (const { io } of nodes) io.onrequest.mock.restore()
    // The viewer can have dropped the silent nodes from its table. An answer puts them back.
    for (const node of nodes)
      await viewer.swarm.dht.ping({ host: '127.0.0.1', port: node.address().port })
    await seeder.close()
    const base = Date.now()
    lookUpLater(t, viewer, pub.blobs, 6_000)
    const { lookedUpAt } = await settled()
    assert.ok(
      lookedUpAt >= base + 6_000 && lookedUpAt <= Date.now() + 6_000,
      'the time of the answered lookup'
    )
  }
)

test(
  'a lookup that DHT nodes answered has a time when nobody has the file',
  { timeout: 180_000 },
  async (t) => {
    const { seeder, cut, settled, read } = await cutOffViewer(t, 'mb:testnobody:s01e01')
    await seeder.close()
    cut()
    const begin = Date.now()
    read()
    const { lookedUpAt } = await settled()
    assert.ok(lookedUpAt >= begin && lookedUpAt <= Date.now(), 'the time of the lookup')
  }
)

test('a holder that was tried and not reached is an answer', { timeout: 180_000 }, async (t) => {
  const { tried, cut, settled, read } = await cutOffViewer(t, 'mb:testunreached:s01e01')
  cut()
  const begin = Date.now()
  read()
  const { lookedUpAt } = await settled()
  assert.ok(tried.length > 0, 'the lookup found the holder, and it was tried')
  assert.ok(lookedUpAt >= begin && lookedUpAt <= Date.now(), 'the time of the lookup')
})

// A viewer whose swarm has one place, which another device takes. A lookup finds the holder and cannot try it.
async function fullViewer(t, id, dhtNodes) {
  const base = await cutOffViewer(t, id, dhtNodes)
  const { viewer, seeder, bootstrap } = base
  const other = new Hyperswarm({ bootstrap })
  t.after(() => other.destroy())
  other.on('connection', (conn) => conn.on('error', () => {}))
  const shared = randomBytes(32)
  await other.join(shared, { server: true, client: false }).flushed()
  viewer.swarm.join(shared, { server: false, client: true })
  const connectedTo = (swarm) =>
    [...viewer.swarm.connections].some((conn) =>
      conn.remotePublicKey.equals(swarm.keyPair.publicKey)
    )
  assert.ok(await until(() => connectedTo(other)), 'the other device is connected')
  viewer.swarm.maxPeers = 1
  for (const conn of viewer.swarm.connections) {
    if (conn.remotePublicKey.equals(seeder.swarm.keyPair.publicKey)) conn.destroy()
  }
  await until(() => !connectedTo(seeder.swarm))
  const topic = hypercoreCrypto.discoveryKey(Buffer.from(base.pub.blobs, 'hex'))
  return { ...base, id, topic, other, connectedTo }
}

// The app goes to the background while the holder waits for a place. The lookup before that has no time.
async function suspendWhileHolderWaits({
  viewer,
  seeder,
  holderFound,
  connectedTo,
  settled,
  read
}) {
  read()
  await settled()
  const holder = Buffer.from(seeder.swarm.keyPair.publicKey).toString('hex')
  assert.ok(
    holderFound() && !connectedTo(seeder.swarm),
    'the holder was found and is not connected'
  )
  assert.equal(viewer.swarm.peers.get(holder).queued, true, 'the holder waits for a place')
  await viewer.suspend()
}

test(
  'a holder that waited for a place when the app was suspended is dialled after the resume',
  { timeout: 180_000 },
  async (t) => {
    const full = await fullViewer(t, 'mb:testqueued:s01e01', 6)
    const { viewer, seeder, connectedTo } = full
    await suspendWhileHolderWaits(full)
    // Only the viewer can dial: a call from the holder would connect the two as well.
    const holder = seeder.swarm.keyPair.publicKey
    const viewerKey = viewer.swarm.keyPair.publicKey
    const holderDials = seeder.swarm.dht.connect
    t.mock.method(seeder.swarm.dht, 'connect', function (key, opts) {
      const conn = holderDials.call(this, key, opts)
      if (viewerKey.equals(key)) conn.destroy(new Error('no route'))
      return conn
    })
    const viewerDials = t.mock.method(viewer.swarm.dht, 'connect')
    const dialled = () => viewerDials.mock.calls.some((call) => holder.equals(call.arguments[0]))
    viewer.swarm.maxPeers = 64
    await viewer.resume()
    assert.ok(await until(dialled, 20_000), 'the viewer dials the holder')
    assert.ok(await until(() => connectedTo(seeder.swarm), 20_000), 'the holder is connected')
  }
)

test(
  'a holder that left while the app was suspended does not keep the time from a new lookup',
  { timeout: 180_000 },
  async (t) => {
    const full = await fullViewer(t, 'mb:testleft:s01e01', 6)
    const { viewer, pub, seeder, settled } = full
    await suspendWhileHolderWaits(full)
    await seeder.close()
    viewer.swarm.maxPeers = 64
    await viewer.resume()
    // The resume looks the file up by itself. A round that joins that lookup has no time, so it must have ended.
    await until(async () => (await row(viewer, full.id)).swarmState !== 'discovering')
    await viewer.swarm.status(full.topic).flushed()
    const base = Date.now()
    lookUpLater(t, viewer, pub.blobs, 6_000)
    const { lookedUpAt } = await settled()
    assert.ok(
      lookedUpAt >= base + 6_000 && lookedUpAt <= Date.now() + 6_000,
      'the time of the new lookup'
    )
  }
)

test(
  'a holder that was found but not tried leaves the lookup without a time',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testuntried:s01e01'
    const { viewer, pub, seeder, other, connectedTo, holderFound, settled, read } =
      await fullViewer(t, id)
    read()
    const { lookedUpAt } = await settled()
    assert.ok(holderFound(), 'the lookup found the holder')
    assert.ok(connectedTo(other) && !connectedTo(seeder.swarm), 'the swarm is still full')
    assert.equal(lookedUpAt, undefined, 'a holder that nobody asked may have the file')

    await other.destroy()
    const base = Date.now()
    lookUpLater(t, viewer, pub.blobs, 6_000)
    const found = await until(async () => {
      const r = await row(viewer, id)
      return r.swarmState === 'settled' && r.seeders === 1 && r
    })
    assert.ok(found, 'the holder connects when there is room')
    assert.equal(found.playable, true)
    assert.ok(found.lookedUpAt >= base + 6_000, 'the time of the new lookup')
  }
)

test(
  'a holder that is still being dialled leaves the lookup without a time',
  { timeout: 180_000 },
  async (t) => {
    const { viewer, seeder, bootstrap, holderFound, settled, read } = await cutOffViewer(
      t,
      'mb:testdialling:s01e01'
    )
    const { swarm } = viewer
    const other = new Hyperswarm({ bootstrap })
    t.after(() => other.destroy())
    const shared = randomBytes(32)
    await other.join(shared, { server: true, client: false }).flushed()
    // From here on each dial hangs until the test ends it.
    const dials = []
    t.mock.method(swarm.dht, 'connect', (key) => {
      const conn = new Duplex({ read() {}, write() {} })
      conn.remotePublicKey = key
      dials.push(conn)
      return conn
    })
    const dialled = (peer) =>
      dials.find((conn) => !conn.destroyed && conn.remotePublicKey.equals(peer.keyPair.publicKey))
    try {
      swarm.join(shared, { server: false, client: true })
      assert.ok(await until(() => dialled(other)), 'the other device is being dialled')
      // That dial takes the only place.
      swarm.maxPeers = 1
      for (const conn of swarm.connections) conn.destroy()
      await until(() => swarm.connections.size === 0)

      const flush = t.mock.method(swarm, 'flush')
      read()
      await until(() => flush.mock.callCount() > 0 && swarm._pendingFlushes.length > 0)
      await new Promise((resolve) => setTimeout(resolve, 300))
      assert.ok(holderFound() && !dialled(seeder.swarm), 'the holder waits for a place')
      // The failed dial ends the flush, and its place goes to the holder.
      dialled(other).destroy(new Error('no route'))
      const { lookedUpAt } = await settled()
      assert.ok(dialled(seeder.swarm), 'the holder is being dialled')
      assert.equal(lookedUpAt, undefined, 'a holder that has not answered yet may have the file')
    } finally {
      swarm.dht.connect.mock.restore()
      for (const conn of dials) conn.destroy()
    }
  }
)

// Hyperswarm asks as soon as a topic is joined, so the first query is as old as the join.
test('the first query is as old as the join, and no start is known without the field that shows it', async (t) => {
  let now = 1_000_000
  t.mock.method(Date, 'now', () => now)
  const ctx = {
    opts: {},
    life: { closing: false, suspended: false },
    undo: [],
    replication: { registerTopic() {}, unregisterTopic() {}, registerDiscoveryKey() {} },
    channel: { usePrimary: () => false },
    blobs: { cachedBlobs: new Map(), isOwnedBlob: () => false, blobCores: new Map(), blobSlots: [] }
  }
  let discovery = { _currentRefresh: null }
  const swarm = {
    connections: [],
    join() {
      now += 1_000
      return { discovery, refresh: () => new Promise(() => {}), destroy: async () => {} }
    }
  }
  const { api } = await createNetworkTopics(ctx, {
    swarm,
    isPrivate: false,
    getLan: () => null,
    contentBucketTopic: null
  })
  t.after(() => {
    ctx.life.closing = true
    for (const undo of ctx.undo) undo()
  })
  const [first, second] = ['11'.repeat(32), '22'.repeat(32)]
  api.lookupContent(first)
  assert.equal(typeof api.lookupStartedAt, 'function', 'the network says when a lookup started')
  assert.equal(api.lookupStartedAt(first), 1_000_000, 'the time before the join')
  discovery = undefined
  api.lookupContent(second)
  assert.equal(api.lookupStartedAt(second), 0, 'no start is known')
})

test('the HTTP API does not say when a file was looked up', async (t) => {
  const entry = {
    key: 'k',
    id: 'mb:testhttp:s01e01',
    title: 'Test file',
    streamUrl: 'http://127.0.0.1:1/?key=x',
    swarmState: 'settled',
    lookedUpAt: 1
  }
  const node = {
    status: () => ({ peers: 0 }),
    search: async () => [entry],
    openUri: async () => ({ action: 'watch', entry }),
    findEntry: async () => ({ blobs: 'a'.repeat(64), blob: {}, size: 10 }),
    streamUrl: () => entry.streamUrl,
    heldBytes: async () => 0,
    entryHealth: () => ({ open: false, peers: 2, lookupStartedAt: 1 }),
    blobServer: {}
  }
  const api = createApi({ node, acquirer: null, cast: null, mirror: null, apiToken: null })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  for (const path of ['/v1/entries', `/v1/search?id=${encodeURIComponent(entry.id)}`]) {
    const res = await fetch(`http://127.0.0.1:${api.address().port}${path}`)
    const [listed] = (await res.json()).results
    assert.equal(listed.swarmState, 'settled', path)
    assert.equal('lookedUpAt' in listed, false, path)
  }
  const res = await fetch(`http://127.0.0.1:${api.address().port}/v1/open`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ uri: 'peartube://watch' })
  })
  const { lookedUpAt: _, ...rest } = entry
  assert.deepEqual(await res.json(), { action: 'watch', entry: rest }, '/v1/open')
  const info = await fetch(`http://127.0.0.1:${api.address().port}/v1/entries/info?key=k`)
  assert.deepEqual((await info.json()).health, { open: false, peers: 2 }, '/v1/entries/info')
})

test('a lookup that fails is idle at once', { timeout: 180_000 }, async (t) => {
  const id = 'mb:testfailed:s01e01'
  const { viewer, pub, flushes } = await hungViewer(t, id)
  await until(() => flushes.length >= 1)
  for (const resolve of flushes) resolve(true)
  assert.ok(await until(async () => (await row(viewer, id)).swarmState === 'settled'))

  // The DHT query of the next round fails when the test says so. The time limit is 15 s away.
  let fail = null
  viewer.swarm.dht.lookup = () => ({
    closestNodes: null,
    destroy() {},
    [Symbol.asyncIterator]: () => ({
      next: () =>
        new Promise((resolve, reject) => {
          fail = () => reject(new Error('dht down'))
        })
    })
  })
  t.after(() => delete viewer.swarm.dht.lookup)
  lookUpLater(t, viewer, pub.blobs)
  await until(() => fail)
  assert.equal((await row(viewer, id)).swarmState, 'discovering', 'the query runs')
  fail()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal((await row(viewer, id)).swarmState, 'idle', 'a failed lookup checks nothing')
})

test(
  'a lookup after a resume is discovering again, also when the time limit passed while suspended',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testresume:s01e01'
    const limits = lookupLimits(t)
    const { viewer, pub } = await hungViewer(t, id)
    const health = () => viewer.entryHealth(pub)
    assert.equal((await row(viewer, id)).swarmState, 'discovering')

    await viewer.suspend()
    assert.equal(health().open, true)
    assert.equal(health().discovering, false, 'a suspended swarm looks nothing up')
    for (const fn of limits.splice(0)) fn()
    await viewer.resume()
    assert.equal(health().discovering, false, 'no new round started yet')

    lookUpLater(t, viewer, pub.blobs, 12_000)
    assert.equal((await row(viewer, id)).swarmState, 'discovering', 'the new round runs')
    assert.equal(limits.length, 1, 'the new round has its own time limit')
    limits[0]()
    assert.equal((await row(viewer, id)).swarmState, 'idle')
  }
)
