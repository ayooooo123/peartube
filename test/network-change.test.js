// Which connections a network change closes (src/node/link-check.js), each time through a real `createNetwork`. The rule
// runs second by second on a mocked clock with made-up connections; then on real ones over a testnet: a connection that
// no longer carries packets must not hold back a new one to the same peer until it times out (over 10 s), and one that
// still works must stay.
import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import createTestnet from 'hyperdht/testnet.js'
import HyperDHT from 'hyperdht'
import { createNetwork } from '../src/node/network.js'
import { CAST } from '../spec/protocols.js'

// The relay that HyperDHT itself uses; not a direct dependency of this repo.
const { Server: BlindRelay } = createRequire(import.meta.resolve('hyperdht'))('blind-relay')

const LOOPBACK = { name: 'lo0', host: '127.0.0.1', family: 4, internal: true }
const LINK_LOCAL = { name: 'awdl0', host: 'fe80::1', family: 6, internal: false }
const WIFI = { name: 'en0', host: '192.0.2.10', family: 4, internal: false }
const CELL = { name: 'pdp0', host: '198.51.100.7', family: 4, internal: false }
const NO_LINK = [LOOPBACK, LINK_LOCAL]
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

// A connection whose peer answers a keepalive after `answerMs`; null never answers.
function fakeConn({ answerMs = null, rtt = 20 } = {}) {
  const conn = new EventEmitter()
  Object.assign(conn, {
    remotePublicKey: randomBytes(32),
    rawStream: { bytesReceived: 100, rtt },
    destroying: false,
    keepalives: 0,
    userData: { isProtomux: true, opened: () => false },
    sendKeepAlive() {
      if (conn.keepalives++ === 0 && answerMs !== null) setTimeout(() => conn.receive(20), answerMs)
    },
    destroy() {
      conn.destroying = true
      conn.emit('close')
    }
  })
  return conn
}

async function setup(t, conns) {
  const ctx = makeCtx([])
  const net = await createNetwork(ctx)
  const { swarm } = net
  const { dht } = swarm
  t.after(() => {
    t.mock.timers.reset()
    return net.close()
  })
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const udx = Object.defineProperty(dht.udx, 'bytesReceived', { value: 1000, writable: true })
  const dialed = []
  swarm.joinPeer = (key) => dialed.push(key.toString('hex'))
  swarm.leavePeer = () => {}
  for (const conn of conns) {
    conn.rawStream.udx = udx
    conn.receive = (bytes) => {
      conn.rawStream.bytesReceived += bytes
      udx.bytesReceived += bytes
    }
    swarm.emit('connection', conn, {})
  }
  const arrive = () => (udx.bytesReceived += 50)
  return {
    dialed,
    life: ctx.life,
    // The interfaces after a change. Unless `dead`, some packet of the new network arrives.
    change(interfaces, { dead = false } = {}) {
      dht.emit('network-change', interfaces)
      if (!dead) arrive()
    },
    arrive,
    wait(ms) {
      for (let i = 0; i < ms; i += 100) t.mock.timers.tick(100)
    }
  }
}

test('a dead connection is closed after 4.5 s and its peer is dialed at once', async (t) => {
  const conn = fakeConn()
  const { change, wait, dialed } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  wait(4400)
  assert.equal(conn.destroying, false)
  wait(200)
  assert.equal(conn.destroying, true)
  assert.deepEqual(dialed, [conn.remotePublicKey.toString('hex')])
})

test('nothing is sent or closed while the network does not change', async (t) => {
  const conn = fakeConn()
  const { wait } = await setup(t, [conn])
  wait(60_000)
  assert.equal(conn.keepalives, 0)
  assert.equal(conn.destroying, false)
})

test('one answer ends the check of a connection, also when it takes 3 s', async (t) => {
  const quick = fakeConn({ answerMs: 20 })
  const slow = fakeConn({ answerMs: 3000 })
  const { change, wait } = await setup(t, [quick, slow])
  change([LOOPBACK, WIFI, CELL])
  wait(4500)
  const sent = [quick.keepalives, slow.keepalives]
  wait(60_000)
  assert.deepEqual([quick.destroying, slow.destroying], [false, false])
  assert.deepEqual([quick.keepalives, slow.keepalives], sent)
})

test('a connection with a long round trip gets eight of them', async (t) => {
  const conn = fakeConn({ rtt: 1000 })
  const { change, wait } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  wait(8400)
  assert.equal(conn.destroying, false)
  wait(200)
  assert.equal(conn.destroying, true)
})

test('without a usable address nothing is closed, and a pending check ends', async (t) => {
  const conn = fakeConn()
  const { change, wait } = await setup(t, [conn])
  change([LOOPBACK, WIFI])
  wait(2000)
  change(NO_LINK)
  wait(60_000)
  assert.equal(conn.destroying, false)
})

test('while nothing at all arrives, every connection stays; the count starts when the network does', async (t) => {
  const conn = fakeConn()
  const { change, wait, arrive } = await setup(t, [conn])
  change([LOOPBACK, CELL], { dead: true })
  wait(6000)
  assert.equal(conn.destroying, false)
  arrive()
  wait(3900)
  assert.equal(conn.destroying, false)
  wait(200)
  assert.equal(conn.destroying, true)
})

for (const up of [true, false])
  test(`late packets of the old network do not count, and the new one ${up ? 'works' : 'is down'}`, async (t) => {
    const conn = fakeConn()
    const { change, wait, dialed } = await setup(t, [conn])
    change([LOOPBACK, CELL], { dead: !up })
    conn.receive(1200)
    wait(60_000)
    assert.equal(conn.destroying, up)
    assert.equal(dialed.length, up ? 1 : 0)
  })

test('packets of a home-network connection do not show that the new network works', async (t) => {
  const lan = fakeConn({ answerMs: 20 })
  const conn = fakeConn()
  const { change, wait } = await setup(t, [lan, conn])
  lan.rawStream.udx = {}
  lan.receive = (bytes) => (lan.rawStream.bytesReceived += bytes)
  change([LOOPBACK, WIFI, CELL], { dead: true })
  lan.receive(1200)
  wait(60_000)
  assert.deepEqual([lan.destroying, conn.destroying], [false, false])
})

test('there and back within 4 s: a live connection stays, a dead one is closed and dialed once', async (t) => {
  const live = fakeConn({ answerMs: 20 })
  const dead = fakeConn()
  const { change, wait, dialed } = await setup(t, [live, dead])
  change([LOOPBACK, WIFI, CELL])
  wait(200)
  change([LOOPBACK, CELL])
  wait(2500)
  live.keepalives = 0 // it answers again after the next change
  change([LOOPBACK, WIFI])
  wait(60_000)
  assert.deepEqual([live.destroying, dead.destroying], [false, true])
  assert.deepEqual(dialed, [dead.remotePublicKey.toString('hex')])
})

test('changes every 3 s start the check again: only a quiet 4.5 s closes', async (t) => {
  const conn = fakeConn()
  const { change, wait } = await setup(t, [conn])
  for (const last of [WIFI, CELL, WIFI, CELL]) {
    change([LOOPBACK, last])
    wait(3000)
  }
  assert.equal(conn.destroying, false)
  wait(1600)
  assert.equal(conn.destroying, true)
})

test('a connection that carries cast control stays; one that casts nothing to the same end does not', async (t) => {
  const cast = fakeConn()
  const plain = fakeConn()
  cast.userData.opened = ({ protocol }) => protocol === CAST.protocol
  const { change, wait } = await setup(t, [cast, plain])
  change([LOOPBACK, CELL])
  wait(10_000)
  assert.deepEqual([cast.destroying, plain.destroying], [false, true])
})

test('a suspend during the check ends it, and nothing is dialed', async (t) => {
  const conn = fakeConn()
  const { change, wait, dialed, life } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  wait(1000)
  life.suspended = true
  wait(1000)
  life.suspended = false // resumed
  wait(60_000)
  assert.equal(conn.destroying, false)
  assert.deepEqual(dialed, [])
})

test('a peer that reads nothing and knows no keepalive still answers, and so does one behind a relay', async (t) => {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  const node = () => {
    const dht = new HyperDHT({ bootstrap: testnet.bootstrap })
    t.after(() => dht.destroy({ force: true }))
    return dht
  }
  const [relayDht, there] = [node(), node()]
  const net = await createNetwork(makeCtx(testnet.bootstrap))
  t.after(() => net.close())
  const here = net.swarm.dht
  const relay = new BlindRelay({
    createStream: (opts) => relayDht.createRawStream({ ...opts, framed: true })
  })
  const relayServer = relayDht.createServer((socket) => {
    socket.on('error', () => {})
    relay.accept(socket, { id: socket.remotePublicKey }).on('error', () => {})
  })
  await relayServer.listen()

  const reach = async (serverOpts, connectOpts) => {
    const far = Promise.withResolvers()
    const server = there.createServer(serverOpts, far.resolve)
    await server.listen(HyperDHT.keyPair())
    const conn = here.connect(server.publicKey, connectOpts)
    conn.on('error', () => {})
    await conn.opened
    const other = await far.promise
    other.on('error', () => {})
    other.pause()
    other.setKeepAlive(0)
    conn.setKeepAlive(0)
    return conn
  }
  const direct = await reach({}, {})
  const relayed = await reach(
    { relayThrough: relayServer.publicKey, holepunch: () => false, shareLocalAddress: false },
    { relayThrough: relayServer.publicKey, fastOpen: false, localConnection: false }
  )
  const { serverSocket, clientSocket } = relayDht.io
  const relayPorts = [serverSocket, clientSocket].map((socket) => socket.address().port)
  const isRelayed = (conn) => relayPorts.includes(conn.rawStream.remotePort)
  assert.deepEqual([direct, relayed].map(isRelayed), [false, true])

  // Let the last packets of the setup land, so that only an answer to the check can count.
  await sleep(500)
  const conns = [direct, relayed]
  const before = conns.map((conn) => conn.rawStream.bytesReceived)
  for (const conn of conns) net.swarm.emit('connection', conn, {})
  here.emit('network-change', [LOOPBACK, WIFI])
  await sleep(5000)
  conns.forEach((conn, i) => {
    assert.equal(conn.destroying, false)
    assert.ok(conn.rawStream.bytesReceived > before[i], 'the peer sent no answer')
  })
})

// The open connection of `net` to its only peer, other than `old`; null after `ms`.
async function connection(net, ms, old = null) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) {
    for (const conn of net.peerConns) if (conn !== old && !conn.destroying) return conn
  }
  return null
}

async function pair(t) {
  const testnet = await createTestnet(4)
  const open = () => createNetwork(makeCtx(testnet.bootstrap))
  const [here, there] = [await open(), await open()]
  // The testnet goes last: a node that closes without one waits seconds for answers.
  t.after(async () => {
    await Promise.all([here.close(), there.close()])
    await testnet.destroy()
  })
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

  here.swarm.dht.emit('network-change', [LOOPBACK, CELL])
  assert.ok(await connection(here, 8000, conn), 'no new connection 8 s after the network change')
  assert.equal(conn.destroying, true)
})

test('repeated network changes keep a quiet connection that still works', async (t) => {
  const { here, conn } = await pair(t)
  for (const wait of [300, 1000, 6000]) {
    here.swarm.dht.emit('network-change', [LOOPBACK, CELL])
    await sleep(wait)
  }
  assert.equal(conn.destroying, false)
  assert.deepEqual([...here.peerConns], [conn])
})
