import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import createTestnet from 'hyperdht/testnet.js'
import hypercoreCrypto from 'hypercore-crypto'
import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'
import { createNetwork } from '../src/node/network.js'

// A minimal catalog-free ctx: enough for createNetwork to initialise a public swarm and hand back its
// discovery API (lookupContent / isDiscoverySettled) without a full node, storage, or channel.
function makeNetCtx(opts) {
  const noop = () => {}
  const replication = {
    registerTopic: noop,
    unregisterTopic: noop,
    registerDiscoveryKey: noop,
    attach: noop,
    grantScopeOnPeerTopics: noop,
    grantTopicsOnConn: noop,
    destroy: noop
  }
  const ctx = {
    opts,
    undo: [],
    life: { closing: false, suspended: false },
    storage: { isMobileWorklet: false },
    replication,
    channel: {
      usePrimary: () => false,
      primaryKey: '',
      channel: { key: null, discoveryKey: null, update: async () => {} },
      findingPeers: () => () => {}
    },
    blobs: {
      sourcePeers: new Set(),
      cachedBlobs: new Map(),
      blobSlots: [],
      ownedBlobs: new Map(),
      blobCores: new Map(),
      isOwnedBlob: () => false,
      ensureBlockCounter: noop,
      localBlocks: () => 0,
      hydrateOwned: async () => {}
    }
  }
  return ctx
}

const tick = () => new Promise((resolve) => setImmediate(resolve))
// A real DHT round on the testnet takes a few round trips: wait for it, but give up after about 5 s.
const until = async (ready) => {
  for (let i = 0; i < 500 && !ready(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
}
const keyHex = () => randomBytes(32).toString('hex')

test('a blob settles only when its discovery flush finishes; a failed flush keeps it discovering', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await testnet.destroy()
  })

  assert.equal(typeof net.isDiscoverySettled, 'function', 'network exposes isDiscoverySettled')

  // A DHT failure during discovery proves nothing about the seeder count, so the blob must stay
  // 'discovering' (never hidden as a dead swarm) rather than being marked settled with zero seeders.
  // The flush comes after the topic's DHT round, so wait until the round reached the rejecting stub before
  // the next case replaces it.
  const failing = keyHex()
  let rejected = 0
  net.swarm.flush = () => {
    rejected++
    return Promise.reject(new Error('dht down'))
  }
  net.lookupContent(failing)
  await until(() => rejected > 0)
  await tick()
  assert.ok(rejected > 0, 'the lookup round reached the rejecting flush')
  assert.equal(net.isDiscoverySettled(failing), false, 'rejected flush leaves the blob discovering')

  // Control: the same path marks the blob settled once its flush actually finishes.
  const settled = keyHex()
  net.swarm.flush = () => Promise.resolve()
  net.lookupContent(settled)
  await until(() => net.isDiscoverySettled(settled))
  assert.equal(net.isDiscoverySettled(settled), true, 'resolved flush marks the blob settled')
})

test('a failed topic lookup keeps the blob discovering until a later round succeeds', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await testnet.destroy()
  })
  assert.equal(typeof net.isDiscoverySettled, 'function', 'network exposes isDiscoverySettled')

  // The DHT query for the topic fails. Hyperswarm reports that round as false, but swarm.flush() still
  // resolves, so the blob must not settle with a seeder count that nobody looked up.
  const dht = net.swarm.dht
  const lookup = dht.lookup
  let queries = 0
  dht.lookup = () => {
    queries++
    return {
      closestNodes: null,
      destroy() {},
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('dht down')) })
    }
  }
  const hex = keyHex()
  net.lookupContent(hex)
  assert.equal(await net.swarm.flush(), true, 'the swarm flush ignores the failed topic round')
  await tick()
  assert.equal(queries, 1, 'the lookup queried the DHT once')
  assert.equal(
    net.isDiscoverySettled(hex),
    false,
    'a failed topic lookup leaves the blob discovering'
  )

  // The DHT answers again. The next read after the 5 s refresh gap starts a new round, which settles the blob.
  dht.lookup = lookup
  const later = Date.now() + 6_000
  const clock = t.mock.method(Date, 'now', () => later)
  net.lookupContent(hex)
  clock.mock.restore()
  await until(() => net.isDiscoverySettled(hex))
  assert.equal(net.isDiscoverySettled(hex), true, 'a later round that succeeds settles the blob')
})

test('a settled lookup lists the connected peers it found, so the catalog can wait for their ranges', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  const seeder = new Hyperswarm({ bootstrap: testnet.bootstrap })
  seeder.on('connection', (conn) => conn.on('error', () => {}))
  // The node's replication handles connection errors; this minimal ctx has none.
  net.swarm.on('connection', (conn) => conn.on('error', () => {}))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await seeder.destroy()
    await testnet.destroy()
  })
  assert.equal(typeof net.discoveredPeers, 'function', 'network exposes discoveredPeers')

  const hex = keyHex()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), { server: true, client: false })
    .flushed()
  net.lookupContent(hex)
  await until(() => net.isDiscoverySettled(hex))
  assert.equal(net.isDiscoverySettled(hex), true, 'the lookup settles')
  assert.deepEqual(
    net.discoveredPeers(hex).map((key) => b4a.toString(key, 'hex')),
    [b4a.toString(seeder.keyPair.publicKey, 'hex')],
    'the seeder that the lookup found and connected is listed'
  )
  assert.deepEqual(net.discoveredPeers(keyHex()), [], 'a blob with no lookup lists no peers')
})

test('a settled lookup goes stale when its seeder leaves, and a failed refresh keeps it discovering', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  const seeder = new Hyperswarm({ bootstrap: testnet.bootstrap })
  seeder.on('connection', (conn) => conn.on('error', () => {}))
  net.swarm.on('connection', (conn) => conn.on('error', () => {}))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await seeder.destroy()
    await testnet.destroy()
  })
  assert.equal(typeof net.discoveredPeers, 'function', 'network exposes discoveredPeers')

  const hex = keyHex()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), { server: true, client: false })
    .flushed()
  net.lookupContent(hex)
  await until(() => net.isDiscoverySettled(hex) && net.discoveredPeers(hex).length === 1)
  assert.equal(net.isDiscoverySettled(hex), true, 'the lookup that found the seeder settles')

  // The seeder leaves. The settled verdict counted it, so it no longer stands: the catalog would read the empty
  // peer list as a swarm with no seeders.
  await seeder.destroy()
  await until(() => net.discoveredPeers(hex).length === 0 && !net.isDiscoverySettled(hex))
  assert.equal(net.discoveredPeers(hex).length, 0, 'the seeder disconnected')
  assert.equal(net.isDiscoverySettled(hex), false, 'a seeder that left makes the verdict stale')

  // The next round fails at the DHT: the blob stays discovering.
  const dht = net.swarm.dht
  let queries = 0
  dht.lookup = () => {
    queries++
    return {
      closestNodes: null,
      destroy() {},
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('dht down')) })
    }
  }
  const later = Date.now() + 6_000
  const clock = t.mock.method(Date, 'now', () => later)
  net.lookupContent(hex)
  clock.mock.restore()
  await until(() => queries > 0)
  await net.swarm.flush()
  await tick()
  assert.equal(queries, 1, 'the refresh queried the DHT once')
  assert.equal(net.isDiscoverySettled(hex), false, 'a failed refresh keeps the blob discovering')
})

test('a refresh clears the verdict, and an older round that finishes late does not settle the blob', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await testnet.destroy()
  })
  assert.equal(typeof net.isDiscoverySettled, 'function', 'network exposes isDiscoverySettled')

  // A round settles.
  const hex = keyHex()
  net.lookupContent(hex)
  await until(() => net.isDiscoverySettled(hex))
  assert.equal(net.isDiscoverySettled(hex), true, 'the first round settles')

  // The second round holds at its flush; while it runs, the old verdict does not stand.
  const flushes = []
  const realNow = Date.now
  net.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  const clock = t.mock.method(Date, 'now', () => realNow() + 6_000)
  net.lookupContent(hex)
  assert.equal(net.isDiscoverySettled(hex), false, 'a refresh clears the last verdict')
  await until(() => flushes.length === 1)
  assert.equal(flushes.length, 1, 'the second round reached its flush')

  // A third round starts and fails at the DHT. Then the second round's flush finishes late.
  const dht = net.swarm.dht
  let queries = 0
  dht.lookup = () => {
    queries++
    return {
      closestNodes: null,
      destroy() {},
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('dht down')) })
    }
  }
  clock.mock.mockImplementation(() => realNow() + 12_000)
  net.lookupContent(hex)
  clock.mock.restore()
  await until(() => queries > 0)
  for (let i = 0; i < 20; i++) await tick()
  flushes[0](true)
  for (let i = 0; i < 20; i++) await tick()
  assert.equal(queries, 1, 'the third round queried the DHT once')
  assert.equal(net.isDiscoverySettled(hex), false, 'a late older round does not settle the blob')
})

test('a seeder that leaves before the flush ends keeps the round from settling', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  const seeder = new Hyperswarm({ bootstrap: testnet.bootstrap })
  seeder.on('connection', (conn) => conn.on('error', () => {}))
  net.swarm.on('connection', (conn) => conn.on('error', () => {}))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await seeder.destroy()
    await testnet.destroy()
  })
  assert.equal(typeof net.discoveredPeers, 'function', 'network exposes discoveredPeers')

  const hex = keyHex()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), { server: true, client: false })
    .flushed()
  // The round finds the seeder and connects to it, then holds at its flush.
  const flushes = []
  net.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  net.lookupContent(hex)
  await until(() => flushes.length === 1 && net.discoveredPeers(hex).length === 1)
  assert.equal(net.discoveredPeers(hex).length, 1, 'the round connected to the seeder')
  assert.equal(flushes.length, 1, 'the round reached its flush')

  // The sole seeder leaves before the flush ends. The round found it, so the verdict must not stand.
  await seeder.destroy()
  await until(() => net.discoveredPeers(hex).length === 0)
  assert.equal(net.discoveredPeers(hex).length, 0, 'the seeder disconnected')
  flushes[0](true)
  for (let i = 0; i < 20; i++) await tick()
  assert.equal(
    net.isDiscoverySettled(hex),
    false,
    'a seeder lost before the flush ended keeps the blob discovering'
  )
})

test('a topic added to a peer that is already connected counts for the round, also when the peer leaves before the flush ends', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  const seeder = new Hyperswarm({ bootstrap: testnet.bootstrap })
  seeder.on('connection', (conn) => conn.on('error', () => {}))
  net.swarm.on('connection', (conn) => conn.on('error', () => {}))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await seeder.destroy()
    await testnet.destroy()
  })

  // The seeder serves two blobs.
  const first = keyHex()
  const hex = keyHex()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(first, 'hex')), { server: true, client: false })
    .flushed()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), { server: true, client: false })
    .flushed()

  // The first lookup connects to the seeder.
  net.lookupContent(first)
  await until(() => net.isDiscoverySettled(first) && net.discoveredPeers(first).length === 1)
  assert.equal(net.discoveredPeers(first).length, 1, 'the first lookup found the seeder')
  assert.equal(net.swarm.connections.size, 1, 'the node is connected to the seeder')

  // The second round finds the seeder on the open connection. Hyperswarm adds the topic to its
  // record and opens no connection.
  let opened = 0
  net.swarm.on('connection', () => opened++)
  const flushes = []
  net.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  net.lookupContent(hex)
  await until(() => flushes.length === 1 && net.discoveredPeers(hex).length === 1)
  assert.equal(flushes.length, 1, 'the round reached its flush')
  assert.equal(
    net.discoveredPeers(hex).length,
    1,
    'the round found the seeder on the open connection'
  )
  assert.equal(opened, 0, 'no new connection opened, so the connection handler did not run')

  // The seeder leaves before the flush ends. Only the note taken when the connection closes
  // records the second topic for the round.
  await seeder.destroy()
  await until(() => net.discoveredPeers(hex).length === 0)
  assert.equal(net.discoveredPeers(hex).length, 0, 'the seeder disconnected')
  flushes[0](true)
  for (let i = 0; i < 20; i++) await tick()
  assert.equal(
    net.isDiscoverySettled(hex),
    false,
    'a peer found on an open connection and lost before the flush ended keeps the blob discovering'
  )
})

test('a peer that joins a round briefly keeps the blob discovering until a later round runs without it', async (t) => {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  const seeder = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const brief = new Hyperswarm({ bootstrap: testnet.bootstrap })
  seeder.on('connection', (conn) => conn.on('error', () => {}))
  brief.on('connection', (conn) => conn.on('error', () => {}))
  net.swarm.on('connection', (conn) => conn.on('error', () => {}))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    await seeder.destroy()
    await brief.destroy()
    await testnet.destroy()
  })

  // Two peers serve the blob.
  const hex = keyHex()
  const topic = hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex'))
  await seeder.join(topic, { server: true, client: false }).flushed()
  await brief.join(topic, { server: true, client: false }).flushed()

  // The round connects to both peers, then holds at its flush.
  const flushes = []
  net.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  net.lookupContent(hex)
  await until(() => flushes.length === 1 && net.discoveredPeers(hex).length === 2)
  assert.equal(flushes.length, 1, 'the round reached its flush')
  assert.equal(net.discoveredPeers(hex).length, 2, 'the round connected to both peers')

  // One peer leaves before the flush ends. Only the seeder is still connected.
  await brief.destroy()
  await until(() => net.discoveredPeers(hex).length === 1)
  assert.deepEqual(
    net.discoveredPeers(hex).map((key) => b4a.toString(key, 'hex')),
    [b4a.toString(seeder.keyPair.publicKey, 'hex')],
    'only the seeder is still connected'
  )

  // The round found the brief peer, so its verdict does not stand.
  flushes[0](true)
  for (let i = 0; i < 20; i++) await tick()
  assert.equal(
    net.isDiscoverySettled(hex),
    false,
    'the peer that joined briefly keeps the blob discovering'
  )

  // A later round runs with the real flush. It finds only the seeder.
  delete net.swarm.flush
  const later = Date.now() + 6_000
  const clock = t.mock.method(Date, 'now', () => later)
  net.lookupContent(hex)
  clock.mock.restore()
  await until(() => net.isDiscoverySettled(hex))
  assert.equal(
    net.isDiscoverySettled(hex),
    true,
    'a later round without the brief peer settles the blob'
  )
  assert.deepEqual(
    net.discoveredPeers(hex).map((key) => b4a.toString(key, 'hex')),
    [b4a.toString(seeder.keyPair.publicKey, 'hex')],
    'the later round lists only the seeder'
  )
})
