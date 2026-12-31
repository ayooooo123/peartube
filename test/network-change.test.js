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
import { openChannel, serveChannel } from '../src/control-channel.js'
import { CAST, PAIR, PAIR_CANDIDATE } from '../spec/protocols.js'

// The relay that HyperDHT itself uses; not a direct dependency of this repo.
const { Server: BlindRelay } = createRequire(import.meta.resolve('hyperdht'))('blind-relay')

const LOOPBACK = { name: 'lo0', host: '127.0.0.1', family: 4, internal: true }
const WIFI = { name: 'en0', host: '192.0.2.10', family: 4, internal: false }
const CELL = { name: 'pdp0', host: '198.51.100.7', family: 4, internal: false }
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

// A connection to a peer that the swarm wants. The peer answers the first keepalive that is not lost, after `answerMs`;
// null never answers. A close takes `closeMs`.
function fakeConn({ answerMs = null, lost = 0, rtt = 20, closeMs = 0 } = {}) {
  const conn = new EventEmitter()
  Object.assign(conn, {
    remotePublicKey: randomBytes(32),
    rawStream: { bytesReceived: 100, rtt },
    peer: { explicit: true, banned: false, topics: [] },
    destroying: false,
    keepalives: 0,
    userData: { isProtomux: true, opened: () => false },
    sendKeepAlive() {
      if (conn.keepalives++ === lost && answerMs !== null) {
        setTimeout(() => conn.receive(20), answerMs)
      }
    },
    destroy() {
      conn.destroying = true
      if (closeMs) setTimeout(() => conn.emit('close'), closeMs)
      else conn.emit('close')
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
    swarm.peers.clear()
    return net.close()
  })
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const udx = Object.defineProperty(dht.udx, 'bytesReceived', { value: 1000, writable: true })
  // The DHT nodes this node knows, and how long each takes to answer a ping; null never answers.
  const nodes = { hosts: ['203.0.113.5'], gone: [], answerMs: 20, pings: 0 }
  dht.nodes.toArray = () => nodes.hosts.map((host) => ({ host, port: 49737 }))
  dht.ping = (node, { retry } = {}) => {
    nodes.pings++
    const { answerMs } = nodes
    // As in dht-rpc: up to four tries of 1 s each, or only one. A later reply is dropped.
    const answers = answerMs !== null && !nodes.gone.includes(node.host)
    const inTime = answers && answerMs < (retry === false ? 1000 : 4000)
    return new Promise((resolve) => inTime && setTimeout(resolve, answerMs))
  }
  const dialed = []
  const left = []
  swarm.joinPeer = (key) => dialed.push(key.toString('hex'))
  swarm.leavePeer = (key) => left.push(key.toString('hex'))
  for (const conn of conns) {
    conn.rawStream.udx = udx
    conn.receive = (bytes) => {
      conn.rawStream.bytesReceived += bytes
      udx.bytesReceived += bytes
    }
    if (conn.peer) swarm.peers.set(conn.remotePublicKey.toString('hex'), conn.peer)
    swarm.emit('connection', conn, {})
  }
  return {
    swarm,
    nodes,
    dialed,
    left,
    life: ctx.life,
    // The interfaces after a change. A reply to an older DHT request always comes in 640 ms later.
    change(interfaces) {
      dht.emit('network-change', interfaces)
      setTimeout(() => (udx.bytesReceived += 50), 640)
    },
    async wait(ms) {
      for (let i = 0; i < ms; i += 100) {
        t.mock.timers.tick(100)
        await new Promise(setImmediate) // the promises of this tick settle before the next one
      }
    }
  }
}

test('a dead connection is closed after 4.5 s and its peer is dialed at once', async (t) => {
  const conn = fakeConn()
  const { change, wait, dialed, left } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  await wait(4400)
  assert.equal(conn.destroying, false)
  await wait(200)
  assert.equal(conn.destroying, true)
  assert.deepEqual(dialed, [conn.remotePublicKey.toString('hex')])
  assert.deepEqual(left, dialed) // one dial, not a standing order
})

test('nothing is sent or closed while the network does not change', async (t) => {
  const conn = fakeConn()
  const { wait, nodes } = await setup(t, [conn])
  await wait(60_000)
  assert.equal(conn.keepalives, 0)
  assert.equal(nodes.pings, 0)
  assert.equal(conn.destroying, false)
})

test('one answer ends the check of a connection, also when it takes 3 s', async (t) => {
  const quick = fakeConn({ answerMs: 20 })
  const slow = fakeConn({ answerMs: 3000 })
  const { change, wait } = await setup(t, [quick, slow])
  change([LOOPBACK, WIFI, CELL])
  await wait(4500)
  const sent = [quick.keepalives, slow.keepalives]
  await wait(60_000)
  assert.deepEqual([quick.destroying, slow.destroying], [false, false])
  assert.deepEqual([quick.keepalives, slow.keepalives], sent)
})

test('a connection with a long round trip gets eight of them', async (t) => {
  const conn = fakeConn({ rtt: 1000 })
  const { change, wait } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  await wait(8400)
  assert.equal(conn.destroying, false)
  await wait(200)
  assert.equal(conn.destroying, true)
})

test('a late reply to an older DHT request is no proof: only answers to new pings count', async (t) => {
  const conn = fakeConn()
  const { change, wait, nodes } = await setup(t, [conn])
  nodes.answerMs = null
  change([LOOPBACK, CELL])
  await wait(10_000)
  assert.equal(conn.destroying, false)
  nodes.answerMs = 20 // the network works from now on
  await wait(3900)
  assert.equal(conn.destroying, false)
  await wait(700)
  assert.equal(conn.destroying, true)
})

test('answers to the pings of an earlier change do not count after a further one', async (t) => {
  const conn = fakeConn()
  const { change, wait, nodes } = await setup(t, [conn])
  nodes.answerMs = 3900
  change([LOOPBACK, WIFI])
  await wait(4300)
  nodes.answerMs = null
  change([LOOPBACK, CELL])
  await wait(60_000)
  assert.equal(conn.destroying, false)
})

test('a DHT that answers for one more second and then stops closes nothing', async (t) => {
  const conn = fakeConn()
  const { change, wait, nodes } = await setup(t, [conn])
  change([LOOPBACK, WIFI])
  await wait(1500)
  nodes.answerMs = null // out of reach of the old Wi-Fi
  await wait(60_000)
  assert.equal(conn.destroying, false)
})

test('a slow DHT delays the close', async (t) => {
  const conn = fakeConn()
  const { change, wait, nodes } = await setup(t, [conn])
  nodes.answerMs = 3000
  change([LOOPBACK, CELL])
  await wait(7000)
  assert.equal(conn.destroying, false)
  await wait(1000)
  assert.equal(conn.destroying, true)
})

test('a DHT node in the home network is no proof of the internet', async (t) => {
  const conn = fakeConn()
  const { change, wait, nodes } = await setup(t, [conn])
  nodes.hosts = ['192.168.1.5', '10.0.0.7']
  change([LOOPBACK, WIFI])
  await wait(60_000)
  assert.equal(conn.destroying, false)
})

test('every peer silent for 3 s while the DHT answers: nothing closes', async (t) => {
  const conns = [1, 2, 3].map(() => fakeConn({ answerMs: 3000 }))
  const { change, wait, dialed } = await setup(t, conns)
  change([LOOPBACK, CELL])
  await wait(60_000)
  assert.equal(conns.filter((conn) => conn.destroying).length, 0)
  assert.deepEqual(dialed, [])
})

test('a connection that loses the first keepalives stays when a later one is answered', async (t) => {
  const conn = fakeConn({ answerMs: 20, lost: 5 })
  const { change, wait } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  await wait(60_000)
  assert.equal(conn.destroying, false)
})

test('a home-network connection that answers stays while the internet works', async (t) => {
  const lan = fakeConn({ answerMs: 20 })
  const { change, wait } = await setup(t, [lan])
  lan.rawStream.udx = {} // a home-network connection has a UDX of its own
  lan.receive = (bytes) => (lan.rawStream.bytesReceived += bytes)
  change([LOOPBACK, WIFI, CELL])
  await wait(60_000)
  assert.equal(lan.destroying, false)
})

test('two DHT nodes that are gone do not hide that a third one answers', async (t) => {
  const conn = fakeConn()
  const { change, wait, nodes } = await setup(t, [conn])
  nodes.hosts = ['203.0.113.5', '203.0.113.6', '203.0.113.7']
  nodes.gone = nodes.hosts.slice(0, 2)
  change([LOOPBACK, CELL])
  await wait(4600)
  assert.equal(conn.destroying, true)
})

test('late packets of the old network do not keep a dead connection', async (t) => {
  const conn = fakeConn()
  const { change, wait } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  conn.receive(1200)
  await wait(60_000)
  assert.equal(conn.destroying, true)
})

const TOPIC = randomBytes(32)
const ON_TOPIC = { explicit: false, banned: false, topics: [TOPIC] }
const LOOKUP = { isClient: true, _clientSessions: 1, isServer: true, destroying: null }
for (const [name, peer, closes, discovery = LOOKUP] of [
  ['with an owner', { explicit: true, banned: false, topics: [] }, true],
  ['on a topic still looked up', ON_TOPIC, true],
  [
    'on a topic only announced',
    ON_TOPIC,
    false,
    { ...LOOKUP, isClient: false, _clientSessions: 0 }
  ],
  ['on a topic being left', ON_TOPIC, false, { ...LOOKUP, destroying: Promise.resolve() }],
  ['that only dialed us', { explicit: false, banned: false, topics: [] }, false],
  ['no longer followed', { explicit: false, banned: false, topics: [randomBytes(32)] }, false],
  ['that is banned', { explicit: true, banned: true, topics: [TOPIC] }, false],
  ['known from the home network only', null, false]
])
  test(`a silent peer ${name} is ${closes ? 'closed and dialed' : 'left alone'}`, async (t) => {
    const conn = Object.assign(fakeConn(), { peer })
    const { change, wait, swarm, dialed } = await setup(t, [conn])
    swarm.status = (key) => (key === TOPIC ? discovery : null)
    change([LOOPBACK, CELL])
    await wait(60_000)
    assert.deepEqual([conn.destroying, dialed.length], closes ? [true, 1] : [false, 0])
  })

test('a peer unfollowed during the check is left alone', async (t) => {
  const conn = fakeConn()
  const { change, wait } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  await wait(4000)
  conn.peer.explicit = false
  await wait(60_000)
  assert.equal(conn.destroying, false)
})

test('a peer unfollowed while its dead connection closes is not dialed', async (t) => {
  const conn = fakeConn({ closeMs: 300 })
  const { change, wait, dialed } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  await wait(4600)
  assert.equal(conn.destroying, true)
  conn.peer.explicit = false
  await wait(60_000)
  assert.deepEqual(dialed, [])
})

for (const [name, record, dials] of [
  ['is replaced by a banned one', { explicit: true, banned: true, topics: [] }, 0],
  ['goes with it, as after an incoming connection,', undefined, 1]
])
  test(`a peer whose record ${name} while its dead connection closes is dialed ${dials} times`, async (t) => {
    const conn = fakeConn({ closeMs: 300 })
    const { change, wait, dialed, swarm } = await setup(t, [conn])
    change([LOOPBACK, CELL])
    await wait(4600)
    assert.equal(conn.destroying, true)
    const hex = conn.remotePublicKey.toString('hex')
    if (record) swarm.peers.set(hex, record)
    else swarm.peers.delete(hex)
    await wait(60_000)
    assert.equal(dialed.length, dials)
  })

test('the check ends with its last connection', async (t) => {
  const conn = fakeConn()
  const { change, wait, nodes } = await setup(t, [conn])
  nodes.answerMs = null
  change([LOOPBACK, CELL])
  await wait(2000)
  assert.ok(nodes.pings > 0, 'no DHT node was asked')
  conn.destroy() // it timed out
  await wait(500)
  const { pings } = nodes
  await wait(60_000)
  assert.equal(nodes.pings, pings)
})

test('there and back within 4 s: a live connection stays, a dead one is closed and dialed once', async (t) => {
  const live = fakeConn({ answerMs: 20 })
  const dead = fakeConn()
  const { change, wait, dialed } = await setup(t, [live, dead])
  change([LOOPBACK, WIFI, CELL])
  await wait(200)
  change([LOOPBACK, CELL])
  await wait(2500)
  live.keepalives = 0 // it answers again after the next change
  change([LOOPBACK, WIFI])
  await wait(60_000)
  assert.deepEqual([live.destroying, dead.destroying], [false, true])
  assert.deepEqual(dialed, [dead.remotePublicKey.toString('hex')])
})

test('changes every 3 s start the check again: only a quiet 4.5 s closes', async (t) => {
  const conn = fakeConn()
  const { change, wait } = await setup(t, [conn])
  for (const last of [WIFI, CELL, WIFI, CELL]) {
    change([LOOPBACK, last])
    await wait(3000)
  }
  assert.equal(conn.destroying, false)
  await wait(1600)
  assert.equal(conn.destroying, true)
})

test('a connection that carries cast control stays; one that casts nothing to the same end does not', async (t) => {
  const cast = fakeConn()
  const plain = fakeConn()
  cast.userData.opened = ({ protocol }) => protocol === CAST.protocol
  const { change, wait } = await setup(t, [cast, plain])
  change([LOOPBACK, CELL])
  await wait(10_000)
  assert.deepEqual([cast.destroying, plain.destroying], [false, true])
})

test('a suspend during the check ends it, and nothing is dialed', async (t) => {
  const conn = fakeConn()
  const { change, wait, dialed, life } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  await wait(1000)
  life.suspended = true
  await wait(1000)
  life.suspended = false // resumed
  await wait(60_000)
  assert.equal(conn.destroying, false)
  assert.deepEqual(dialed, [])
})

test('a suspend while a dead connection closes: its peer is not dialed', async (t) => {
  const conn = fakeConn({ closeMs: 300 })
  const { change, wait, dialed, life } = await setup(t, [conn])
  change([LOOPBACK, CELL])
  await wait(4600)
  assert.equal(conn.destroying, true)
  life.suspended = true
  await wait(1000)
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
  // A lookup follows each network change, as in the app, so DHT replies come in that answer no ping of the check.
  here.swarm.join(randomBytes(32))
  const conn = await connection(here, 15_000)
  const far = await connection(there, 15_000)
  assert.ok(conn && far, 'the testnet did not connect the two')
  // The app sends data on every connection as soon as it opens. Hyperswarm at the other end takes a second connection
  // from a peer only when the first one has carried bytes both ways; else the order of the two keys decides.
  conn.sendKeepAlive()
  far.sendKeepAlive()
  await sleep(200)
  return { here, there, conn, far }
}

// Both ends send into a socket that never answers, as after a move from Wi-Fi to mobile data.
async function goDead(t, conns) {
  const hole = dgram.createSocket('udp4')
  t.after(() => hole.close())
  await new Promise((resolve) => hole.bind(0, '127.0.0.1', resolve))
  const { port } = hole.address()
  for (const { rawStream } of conns)
    rawStream.changeRemote(rawStream.socket, rawStream.remoteId, port, '127.0.0.1')?.catch(() => {})
}

const PAIR_REQUEST = {
  sessionId: randomBytes(16),
  nonceC: randomBytes(32),
  mac: randomBytes(32),
  deviceName: 'Phone',
  channelWriterKey: randomBytes(32),
  accountWriterKey: randomBytes(32)
}
const DELIVERY = {
  sessionId: randomBytes(16),
  nonce: randomBytes(24),
  ciphertext: randomBytes(64)
}
for (const [step, spec, name, value] of [
  ['approval', PAIR, 'request', PAIR_REQUEST],
  ['delivery', PAIR_CANDIDATE, 'deliver', DELIVERY]
])
  test(`a pairing that waits for ${step} keeps its connection`, async (t) => {
    const { here, there, conn, far } = await pair(t)
    const asked = Promise.withResolvers()
    const handlers = { [name]: () => (asked.resolve(), new Promise(() => {})) }
    serveChannel(far, { spec, label: 'Test', handlers })
    const channel = await openChannel(conn, { spec, label: 'Test' })
    channel.call(name, value, 60_000).catch(asked.reject)
    await asked.promise
    await goDead(t, [conn, far])
    for (const { swarm } of [here, there]) swarm.dht.emit('network-change', [LOOPBACK, CELL])
    await sleep(5500)
    assert.deepEqual([conn.destroying, far.destroying], [false, false])
  })

test('after a network change, a peer behind a dead connection is dialed within seconds', async (t) => {
  const { here, conn, far } = await pair(t)
  await goDead(t, [conn, far])
  await sleep(500)

  here.swarm.dht.emit('network-change', [LOOPBACK, CELL])
  assert.ok(await connection(here, 8000, conn), 'no new connection 8 s after the network change')
  assert.equal(conn.destroying, true)
})

// As in our search: a standing announcement of a topic, and beside it a lookup that ends. The peer had dialed us, so
// only the lookup finds it again. Real sessions: this also fails if Hyperswarm's private session count goes away.
test('a dead incoming connection is replaced only while a lookup can find its peer', async (t) => {
  const run = async (lookupEnds) => {
    const { here: peer, there: node, conn: far, far: conn } = await pair(t)
    const topic = randomBytes(32)
    await peer.swarm.join(topic, { server: true, client: false }).flushed()
    node.swarm.join(topic, { server: true, client: false })
    const lookup = node.swarm.join(topic, { server: false, client: true })
    await lookup.flushed()
    const { explicit, topics } = node.swarm.peers.get(conn.remotePublicKey.toString('hex'))
    assert.deepEqual([explicit, topics.length], [false, 1], 'the lookup did not find the peer')
    await goDead(t, [conn, far])
    node.swarm.dht.emit('network-change', [LOOPBACK, CELL])
    await sleep(2000)
    if (lookupEnds) await lookup.destroy()
    await sleep(3500)
    const closed = conn.destroying
    return [closed, closed && Boolean(await connection(node, 3000, conn))]
  }
  const [ended, goesOn] = await Promise.all([run(true), run(false)])
  assert.deepEqual({ ended, goesOn }, { ended: [false, false], goesOn: [true, true] })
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
