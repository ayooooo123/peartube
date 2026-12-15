import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import createTestnet from 'hyperdht/testnet.js'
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
  const failing = keyHex()
  net.swarm.flush = () => Promise.reject(new Error('dht down'))
  net.lookupContent(failing)
  await tick()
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
