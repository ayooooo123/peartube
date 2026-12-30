// Two real networks on a testnet, connected. After a network change, a connection that no longer carries packets must
// not hold back a new one to the same peer until it times out (over 10 s), and one that still works must stay.
import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { randomBytes } from 'node:crypto'
import createTestnet from 'hyperdht/testnet.js'
import { createNetwork } from '../src/node/network.js'

const INTERFACES = [
  { name: 'lo0', host: '127.0.0.1', family: 4, internal: true },
  { name: 'pdp0', host: '198.51.100.7', family: 4, internal: false }
]
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function makeCtx(bootstrap) {
  const noop = () => {}
  return {
    opts: { bootstrap },
    undo: [],
    life: { closing: false, suspended: false },
    storage: { isMobileWorklet: false },
    replication: {
      registerTopic: noop,
      unregisterTopic: noop,
      registerDiscoveryKey: noop,
      attach: (conn) => conn.on('error', noop),
      grantScopeOnPeerTopics: noop,
      grantTopicsOnConn: noop,
      destroy: noop
    },
    channel: {
      usePrimary: () => false,
      primaryKey: '',
      channel: { key: null, discoveryKey: null, update: async () => {} },
      findingPeers: () => () => {}
    },
    blobs: { sourcePeers: new Set(), blobSlots: [], ownedBlobs: new Map(), blobCores: new Map() }
  }
}

// The open connection of `net` to its only peer, other than `old`; null after `ms`.
async function connection(net, ms, old = null) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) {
    for (const conn of net.peerConns) if (conn !== old && !conn.destroying) return conn
  }
  return null
}

async function pair(t) {
  const testnet = await createTestnet(4)
  t.after(() => testnet.destroy())
  const open = async () => {
    const net = await createNetwork(makeCtx(testnet.bootstrap))
    t.after(() => net.close())
    return net
  }
  const [here, there] = [await open(), await open()]
  await there.swarm.listen()
  here.swarm.joinPeer(there.swarm.keyPair.publicKey)
  // Its lookup after a network change gets answers from the DHT: proof that the new network works.
  here.swarm.join(randomBytes(32))
  const conn = await connection(here, 15_000)
  const far = await connection(there, 15_000)
  assert.ok(conn && far, 'the testnet did not connect the two')
  // The app sends data on every connection as soon as it opens. Hyperswarm at the other end takes a second connection
  // from a peer only when the first one has carried bytes both ways; else the order of the two keys decides.
  conn.sendKeepAlive()
  far.sendKeepAlive()
  await sleep(200)
  return { here, conn, far }
}

test('after a network change, a peer behind a dead connection is dialed within seconds', async (t) => {
  const { here, conn, far } = await pair(t)
  // Both ends send into a socket that never answers, as after a move from Wi-Fi to mobile data.
  const hole = dgram.createSocket('udp4')
  t.after(() => hole.close())
  await new Promise((resolve) => hole.bind(0, '127.0.0.1', resolve))
  const { port } = hole.address()
  for (const { rawStream } of [conn, far])
    rawStream.changeRemote(rawStream.socket, rawStream.remoteId, port, '127.0.0.1')?.catch(() => {})
  await sleep(500)

  here.swarm.dht.emit('network-change', INTERFACES)
  assert.ok(await connection(here, 8000, conn), 'no new connection 8 s after the network change')
  assert.equal(conn.destroying, true)
})

test('repeated network changes keep a quiet connection that still works', async (t) => {
  const { here, conn } = await pair(t)
  for (const wait of [300, 1000, 6000]) {
    here.swarm.dht.emit('network-change', INTERFACES)
    await sleep(wait)
  }
  assert.equal(conn.destroying, false)
  assert.deepEqual([...here.peerConns], [conn])
})
