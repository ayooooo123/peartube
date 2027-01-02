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

async function setupDiscoveryNet(t, seederCount = 0) {
  const testnet = await createTestnet(4)
  const net = await createNetwork(makeNetCtx({ bootstrap: testnet.bootstrap }))
  const seeders = Array.from({ length: seederCount }, () => {
    const s = new Hyperswarm({ bootstrap: testnet.bootstrap })
    s.on('connection', (conn) => conn.on('error', () => {}))
    return s
  })
  if (seederCount > 0) net.swarm.on('connection', (conn) => conn.on('error', () => {}))
  t.after(async () => {
    clearInterval(net.rotateTimer)
    clearInterval(net.refreshTimer)
    await net.destroySwarm()
    for (const s of seeders) await s.destroy()
    await testnet.destroy()
  })
  return { net, seeder: seeders[0], seeders }
}

function stubFailingDht(net) {
  const dht = net.swarm.dht
  const orig = dht.lookup
  let queries = 0
  dht.lookup = () => {
    queries++
    return {
      closestNodes: null,
      destroy() {},
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('dht down')) })
    }
  }
  return {
    getQueries: () => queries,
    restore: () => {
      dht.lookup = orig
    }
  }
}

test('a blob settles only when its discovery flush finishes; a failed flush keeps it discovering', async (t) => {
  const { net } = await setupDiscoveryNet(t)

  assert.equal(typeof net.isDiscoverySettled, 'function', 'network exposes isDiscoverySettled')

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

  const settled = keyHex()
  net.swarm.flush = () => Promise.resolve()
  net.lookupContent(settled)
  await until(() => net.isDiscoverySettled(settled))
  assert.equal(net.isDiscoverySettled(settled), true, 'resolved flush marks the blob settled')
})

test('a failed topic lookup keeps the blob discovering until a later round succeeds', async (t) => {
  const { net } = await setupDiscoveryNet(t)
  assert.equal(typeof net.isDiscoverySettled, 'function', 'network exposes isDiscoverySettled')

  const stub = stubFailingDht(net)
  const hex = keyHex()
  net.lookupContent(hex)
  assert.equal(await net.swarm.flush(), true, 'the swarm flush ignores the failed topic round')
  await tick()
  const queries = stub.getQueries()
  assert.equal(queries, 1, 'the lookup queried the DHT once')
  assert.equal(
    net.isDiscoverySettled(hex),
    false,
    'a failed topic lookup leaves the blob discovering'
  )

  stub.restore()
  const later = Date.now() + 6_000
  const clock = t.mock.method(Date, 'now', () => later)
  net.lookupContent(hex)
  clock.mock.restore()
  await until(() => net.isDiscoverySettled(hex))
  assert.equal(net.isDiscoverySettled(hex), true, 'a later round that succeeds settles the blob')
})

test('a settled lookup lists the connected peers it found, so the catalog can wait for their ranges', async (t) => {
  const { net, seeder } = await setupDiscoveryNet(t, 1)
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
  const { net, seeder } = await setupDiscoveryNet(t, 1)
  assert.equal(typeof net.discoveredPeers, 'function', 'network exposes discoveredPeers')

  const hex = keyHex()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), { server: true, client: false })
    .flushed()
  net.lookupContent(hex)
  await until(() => net.isDiscoverySettled(hex) && net.discoveredPeers(hex).length === 1)
  assert.equal(net.isDiscoverySettled(hex), true, 'the lookup that found the seeder settles')

  await seeder.destroy()
  await until(() => net.discoveredPeers(hex).length === 0 && !net.isDiscoverySettled(hex))
  assert.equal(net.discoveredPeers(hex).length, 0, 'the seeder disconnected')
  assert.equal(net.isDiscoverySettled(hex), false, 'a seeder that left makes the verdict stale')

  const stub = stubFailingDht(net)
  const later = Date.now() + 6_000
  const clock = t.mock.method(Date, 'now', () => later)
  net.lookupContent(hex)
  clock.mock.restore()
  await until(() => stub.getQueries() > 0)
  await net.swarm.flush()
  await tick()
  const queries = stub.getQueries()
  assert.equal(queries, 1, 'the refresh queried the DHT once')
  assert.equal(net.isDiscoverySettled(hex), false, 'a failed refresh keeps the blob discovering')
})

test('a refresh clears the verdict, and an older round that finishes late does not settle the blob', async (t) => {
  const { net } = await setupDiscoveryNet(t)
  assert.equal(typeof net.isDiscoverySettled, 'function', 'network exposes isDiscoverySettled')

  const hex = keyHex()
  net.lookupContent(hex)
  await until(() => net.isDiscoverySettled(hex))
  assert.equal(net.isDiscoverySettled(hex), true, 'the first round settles')

  const flushes = []
  const realNow = Date.now
  net.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  const clock = t.mock.method(Date, 'now', () => realNow() + 6_000)
  net.lookupContent(hex)
  assert.equal(net.isDiscoverySettled(hex), false, 'a refresh clears the last verdict')
  await until(() => flushes.length === 1)
  assert.equal(flushes.length, 1, 'the second round reached its flush')

  const stub = stubFailingDht(net)
  clock.mock.mockImplementation(() => realNow() + 12_000)
  net.lookupContent(hex)
  clock.mock.restore()
  await until(() => stub.getQueries() > 0)
  for (let i = 0; i < 20; i++) await tick()
  flushes[0](true)
  for (let i = 0; i < 20; i++) await tick()
  const queries = stub.getQueries()
  assert.equal(queries, 1, 'the third round queried the DHT once')
  assert.equal(net.isDiscoverySettled(hex), false, 'a late older round does not settle the blob')
})

test('a seeder that leaves before the flush ends keeps the round from settling', async (t) => {
  const { net, seeder } = await setupDiscoveryNet(t, 1)
  assert.equal(typeof net.discoveredPeers, 'function', 'network exposes discoveredPeers')

  const hex = keyHex()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), { server: true, client: false })
    .flushed()
  const flushes = []
  net.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  net.lookupContent(hex)
  await until(() => flushes.length === 1 && net.discoveredPeers(hex).length === 1)
  assert.equal(net.discoveredPeers(hex).length, 1, 'the round connected to the seeder')
  assert.equal(flushes.length, 1, 'the round reached its flush')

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
  const { net, seeder } = await setupDiscoveryNet(t, 1)

  const first = keyHex()
  const hex = keyHex()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(first, 'hex')), { server: true, client: false })
    .flushed()
  await seeder
    .join(hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex')), { server: true, client: false })
    .flushed()

  net.lookupContent(first)
  await until(() => net.isDiscoverySettled(first) && net.discoveredPeers(first).length === 1)
  assert.equal(net.discoveredPeers(first).length, 1, 'the first lookup found the seeder')
  assert.equal(net.swarm.connections.size, 1, 'the node is connected to the seeder')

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
  const {
    net,
    seeders: [seeder, brief]
  } = await setupDiscoveryNet(t, 2)

  const hex = keyHex()
  const topic = hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex'))
  await seeder.join(topic, { server: true, client: false }).flushed()
  await brief.join(topic, { server: true, client: false }).flushed()

  const flushes = []
  net.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
  net.lookupContent(hex)
  await until(() => flushes.length === 1 && net.discoveredPeers(hex).length === 2)
  assert.equal(flushes.length, 1, 'the round reached its flush')
  assert.equal(net.discoveredPeers(hex).length, 2, 'the round connected to both peers')

  await brief.destroy()
  await until(() => net.discoveredPeers(hex).length === 1)
  assert.deepEqual(
    net.discoveredPeers(hex).map((key) => b4a.toString(key, 'hex')),
    [b4a.toString(seeder.keyPair.publicKey, 'hex')],
    'only the seeder is still connected'
  )

  flushes[0](true)
  for (let i = 0; i < 20; i++) await tick()
  assert.equal(
    net.isDiscoverySettled(hex),
    false,
    'the peer that joined briefly keeps the blob discovering'
  )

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
