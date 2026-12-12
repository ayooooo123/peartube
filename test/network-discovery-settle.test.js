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
  await tick()
  assert.equal(net.isDiscoverySettled(settled), true, 'resolved flush marks the blob settled')
})
