// The rule of src/node/link-check.js, second by second on a mocked clock: which connections a network change closes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import createTestnet from 'hyperdht/testnet.js'
import HyperDHT from 'hyperdht'
import { createLinkCheck } from '../src/node/link-check.js'
import { CAST } from '../spec/protocols.js'

// The relay that HyperDHT itself uses; not a direct dependency of this repo.
const { Server: BlindRelay } = createRequire(import.meta.resolve('hyperdht'))('blind-relay')

const LOOPBACK = { name: 'lo0', host: '127.0.0.1', internal: true }
const LINK_LOCAL = { name: 'awdl0', host: 'fe80::1', internal: false }
const WIFI = { name: 'en0', host: '192.0.2.10', internal: false }
const CELL = { name: 'pdp0', host: '198.51.100.7', internal: false }
const NO_LINK = [LOOPBACK, LINK_LOCAL]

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

function setup(t, conns) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const dht = Object.assign(new EventEmitter(), { udx: { bytesReceived: 1000 } })
  for (const conn of conns) {
    conn.rawStream.udx = dht.udx
    conn.receive = (bytes) => {
      conn.rawStream.bytesReceived += bytes
      dht.udx.bytesReceived += bytes
    }
  }
  const dialed = []
  const swarm = {
    dht,
    joinPeer: (key) => dialed.push(key.toString('hex')),
    leavePeer() {}
  }
  const life = { stopped: false }
  const arrive = () => (dht.udx.bytesReceived += 50)
  createLinkCheck({ swarm, conns: new Set(conns), stopped: () => life.stopped })
  return {
    dialed,
    life,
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

test('a dead connection is closed after 4.5 s and its peer is dialed at once', (t) => {
  const conn = fakeConn()
  const { change, wait, dialed } = setup(t, [conn])
  change([LOOPBACK, CELL])
  wait(4400)
  assert.equal(conn.destroying, false)
  wait(200)
  assert.equal(conn.destroying, true)
  assert.deepEqual(dialed, [conn.remotePublicKey.toString('hex')])
})

test('nothing is sent or closed while the network does not change', (t) => {
  const conn = fakeConn()
  const { wait } = setup(t, [conn])
  wait(60_000)
  assert.equal(conn.keepalives, 0)
  assert.equal(conn.destroying, false)
})

test('one answer ends the check of a connection, also when it takes 3 s', (t) => {
  const quick = fakeConn({ answerMs: 20 })
  const slow = fakeConn({ answerMs: 3000 })
  const { change, wait } = setup(t, [quick, slow])
  change([LOOPBACK, WIFI, CELL])
  wait(4500)
  const sent = [quick.keepalives, slow.keepalives]
  wait(60_000)
  assert.deepEqual([quick.destroying, slow.destroying], [false, false])
  assert.deepEqual([quick.keepalives, slow.keepalives], sent)
})

test('a connection with a long round trip gets eight of them', (t) => {
  const conn = fakeConn({ rtt: 1000 })
  const { change, wait } = setup(t, [conn])
  change([LOOPBACK, CELL])
  wait(8400)
  assert.equal(conn.destroying, false)
  wait(200)
  assert.equal(conn.destroying, true)
})

test('without a usable address nothing is closed, and a pending check ends', (t) => {
  const conn = fakeConn()
  const { change, wait } = setup(t, [conn])
  change([LOOPBACK, WIFI])
  wait(2000)
  change(NO_LINK)
  wait(60_000)
  assert.equal(conn.destroying, false)
})

test('while nothing at all arrives, every connection stays; the count starts when the network does', (t) => {
  const conn = fakeConn()
  const { change, wait, arrive } = setup(t, [conn])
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
  test(`late packets of the old network do not count, and the new one ${up ? 'works' : 'is down'}`, (t) => {
    const conn = fakeConn()
    const { change, wait, dialed } = setup(t, [conn])
    change([LOOPBACK, CELL], { dead: !up })
    conn.receive(1200)
    wait(60_000)
    assert.equal(conn.destroying, up)
    assert.equal(dialed.length, up ? 1 : 0)
  })

test('packets of a home-network connection do not show that the new network works', (t) => {
  const lan = fakeConn({ answerMs: 20 })
  const conn = fakeConn()
  const { change, wait } = setup(t, [lan, conn])
  lan.rawStream.udx = {}
  lan.receive = (bytes) => (lan.rawStream.bytesReceived += bytes)
  change([LOOPBACK, WIFI, CELL], { dead: true })
  lan.receive(1200)
  wait(60_000)
  assert.deepEqual([lan.destroying, conn.destroying], [false, false])
})

test('there and back within 4 s: a live connection stays, a dead one is closed and dialed once', (t) => {
  const live = fakeConn({ answerMs: 20 })
  const dead = fakeConn()
  const { change, wait, dialed } = setup(t, [live, dead])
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

test('changes every 3 s start the check again: only a quiet 4.5 s closes', (t) => {
  const conn = fakeConn()
  const { change, wait } = setup(t, [conn])
  for (const last of [WIFI, CELL, WIFI, CELL]) {
    change([LOOPBACK, last])
    wait(3000)
  }
  assert.equal(conn.destroying, false)
  wait(1600)
  assert.equal(conn.destroying, true)
})

test('a connection that carries cast control stays; one that casts nothing to the same end does not', (t) => {
  const cast = fakeConn()
  const plain = fakeConn()
  cast.userData.opened = ({ protocol }) => protocol === CAST.protocol
  const { change, wait } = setup(t, [cast, plain])
  change([LOOPBACK, CELL])
  wait(10_000)
  assert.deepEqual([cast.destroying, plain.destroying], [false, true])
})

test('a suspend during the check ends it, and nothing is dialed', (t) => {
  const conn = fakeConn()
  const { change, wait, dialed, life } = setup(t, [conn])
  change([LOOPBACK, CELL])
  wait(1000)
  life.stopped = true
  wait(1000)
  life.stopped = false // resumed
  wait(60_000)
  assert.equal(conn.destroying, false)
  assert.deepEqual(dialed, [])
})

test('a peer that reads nothing and knows no keepalive still answers, and so does one behind a relay', async (t) => {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  const node = () => {
    const dht = new HyperDHT({ bootstrap: testnet.bootstrap, host: '127.0.0.1' })
    t.after(() => dht.destroy({ force: true }))
    return dht
  }
  const [relayDht, there, here] = [node(), node(), node()]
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
  await new Promise((resolve) => setTimeout(resolve, 500))
  const conns = [direct, relayed]
  const before = conns.map((conn) => conn.rawStream.bytesReceived)
  createLinkCheck({ swarm: { dht: here }, conns: new Set(conns), stopped: () => false })
  here.emit('network-change', [LOOPBACK, WIFI])
  await new Promise((resolve) => setTimeout(resolve, 5000))
  conns.forEach((conn, i) => {
    assert.equal(conn.destroying, false)
    assert.ok(conn.rawStream.bytesReceived > before[i], 'the peer sent no answer')
  })
})
