// A device with a Home relay URL connects to that relay over the LAN, before any search:
//   1. with the peer key from the relay's status, and the first search has the relay's file;
//   2. without a key (an older relay): the keys on the search topic are tried at the relay's LAN endpoint alone;
//   3. a wrong key is refused, and so is a status that names an address other than the relay's own;
//   4. again after the relay restarts on another port;
//   5. a relay that is down, or that answers slowly, holds up neither the public search nor its result;
//   6. with no Home relay URL set, nothing is read and nothing is dialed;
//   7. a channel that the device follows syncs on this connection, also when it replaces the public one.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import hypercoreCrypto from 'hypercore-crypto'
import createTestnet from 'hyperdht/testnet.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { createNode } from '../src/index.js'
import { createLan } from '../src/lan.js'
import * as relayHelpers from '../src/relay-helpers.js'
import { SEARCH_TOPIC } from '../src/search.js'

const TITLE = 'Harbour Light'
const ID = 'imdb:tt0000101'
const HOST = '127.0.0.1'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, label, ms = 15_000) {
  const end = Date.now() + ms
  for (;;) {
    if (await fn()) return
    assert.ok(Date.now() < end, `timed out waiting for ${label}`)
    await sleep(50)
  }
}

// mDNS that reaches nobody: the two devices are in different subnets.
const silent = {
  advertise: () => ({ stop: async () => {} }),
  browse: () => ({ stop: async () => {} })
}
const lan = (keyPair) => createLan({ host: HOST, keyPair, adapter: silent })

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-home-relay-'))
  const closers = []
  t.after(async () => {
    for (const close of closers.reverse()) await close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  })
  return { dir, defer: (fn) => closers.push(fn) }
}

async function openRelay(s, opts = {}) {
  const node = await createNode({ storage: join(s.dir, 'relay'), bootstrap: [], lan, ...opts })
  s.defer(() => node.close())
  return node
}

async function addFilm(node, meta = { id: ID, title: TITLE }) {
  await node.append(await node.put(meta, Readable.from([randomBytes(300_000)])))
  node.serveSearch({ isMedia: () => true })
}

// The relay's /v1/status. `status()` may return null, for a relay that takes the request and never answers.
async function serveStatus(s, status) {
  const seen = { count: 0 }
  const server = createServer((req, res) => {
    seen.count++
    const body = req.url === '/v1/status' ? status() : null
    if (body) res.end(JSON.stringify(body))
  })
  await new Promise((resolve) => server.listen(0, HOST, resolve))
  s.defer(async () => {
    server.closeAllConnections()
    server.close()
  })
  seen.url = `http://${HOST}:${server.address().port}`
  return seen
}

// A relay's status as an older relay gives it, without its peer key, and with it.
const keyless = (node) => {
  const { host, port } = node.lanEndpoint()
  return { ...node.status(), lan: { host, port } }
}
const statusOf = (node) => ({ ...keyless(node), peerKey: node.peerKey })

async function openDevice(s, url, opts = {}) {
  const node = await createNode({ storage: join(s.dir, 'device'), bootstrap: [], lan, ...opts })
  const external = createExternalStreaming({
    storage: join(s.dir, 'device-external'),
    getNode: () => node,
    allowPrivateUrls: true
  })
  s.defer(async () => {
    await external.close()
    await node.close()
  })
  if (url) await external.updateConfig({ homeRelay: { enabled: true, url } })
  await external.applyNodeState()
  return { node, external }
}

test(
  'the peer key in the status connects the relay before the first search',
  { timeout: 60_000 },
  async (t) => {
    const s = scratch(t)
    const relay = await openRelay(s)
    await addFilm(relay)
    const http = await serveStatus(s, () => statusOf(relay))
    const { node } = await openDevice(s, http.url)
    await until(() => node.status().lanPeers === 1, 'the Home relay connection')

    const [row] = await node.searchGlobal({ query: TITLE })
    assert.equal(row?.id, ID, 'the first search has the file of the relay')
  }
)

test(
  'a status without a key: only the key that answers at the relay connects',
  { timeout: 90_000 },
  async (t) => {
    const s = scratch(t)
    const testnet = await createTestnet(3)
    s.defer(() => testnet.destroy())
    const { bootstrap } = testnet
    const relay = await openRelay(s, { bootstrap })
    await addFilm(relay)
    const stranger = await createNode({ storage: join(s.dir, 'stranger'), bootstrap, lan })
    s.defer(() => stranger.close())
    stranger.serveSearch({ isMedia: () => true })
    await relay.swarm.flush()
    await stranger.swarm.flush()

    const http = await serveStatus(s, () => keyless(relay))
    const { node } = await openDevice(s, http.url, { bootstrap })
    await until(() => node.status().lanPeers === 1, 'the Home relay connection')
    const keys = [...node.peerConnections()].map((c) => c.remotePublicKey.toString('hex'))
    assert.deepEqual(keys, [relay.peerKey], 'no other announcer of the topic was connected')

    const [row] = await node.searchGlobal({ query: TITLE })
    assert.equal(row?.id, ID)
  }
)

test(
  'a relay names its LAN endpoint and the key that answers there',
  { timeout: 30_000 },
  async (t) => {
    const relay = await openRelay(scratch(t))
    const { host, port } = relay.lanEndpoint()
    assert.equal(typeof relayHelpers.lanStatus, 'function', 'the relay names its LAN endpoint')
    assert.deepEqual(relayHelpers.lanStatus(relay), { lan: { host, port }, peerKey: relay.peerKey })
    assert.deepEqual(relayHelpers.lanStatus(null), { lan: null, peerKey: null })
  }
)

test('a wrong key is refused', { timeout: 60_000 }, async (t) => {
  const s = scratch(t)
  const relay = await openRelay(s)
  const wrong = hypercoreCrypto.keyPair().publicKey.toString('hex')
  const http = await serveStatus(s, () => ({ ...statusOf(relay), peerKey: wrong }))
  const { node } = await openDevice(s, http.url)
  await until(() => http.count >= 3, 'three tries')
  assert.equal(node.status().lanPeers, 0)
  assert.equal(relay.status().lanPeers, 0)
})

test('a dial that opens at another address is closed', { timeout: 30_000 }, async (t) => {
  const s = scratch(t)
  const open = async () => {
    const own = createLan({ host: HOST, adapter: silent })
    s.defer(() => own.destroy())
    await own.ready()
    return own
  }
  const [relay, other, device] = [await open(), await open(), await open()]
  relay.join(SEARCH_TOPIC)
  other.join(SEARCH_TOPIC)
  // A relay's LAN node forwards a handshake to a peer that announced itself there: the dial then opens at that peer.
  const connect = device.dht.connect.bind(device.dht)
  device.dht.connect = (key, opts) => {
    const at = key.equals(other.keyPair.publicKey) ? other : relay
    const nodes = [{ host: HOST, port: at.port }]
    return connect(key, { ...opts, nodes, relayAddresses: nodes })
  }

  assert.equal(typeof device.dialOnce, 'function', 'LAN discovery dials one exact address')
  const dial = (peer) => device.dialOnce(peer.keyPair.publicKey, HOST, relay.port)
  assert.ok(!(await dial(other)), 'no connection to the other peer')
  assert.equal(device.connections.size, 0)
  assert.ok(await dial(relay), 'the relay itself connects')
})

test('a status that names another address is not followed', { timeout: 60_000 }, async (t) => {
  const s = scratch(t)
  const relay = await openRelay(s)
  const http = await serveStatus(s, () => {
    const status = statusOf(relay)
    return { ...status, lan: { ...status.lan, host: '192.0.2.10' } }
  })
  const dialed = []
  const spy = (keyPair) => {
    const own = lan(keyPair)
    const dialOnce = own.dialOnce.bind(own)
    own.dialOnce = (key, host, port) => {
      dialed.push(host)
      return dialOnce(key, host, port)
    }
    return own
  }
  await openDevice(s, http.url, { lan: spy })
  await until(() => http.count >= 3, 'three tries')
  assert.deepEqual(dialed, [])
})

test('a relay that restarts on another port is connected again', { timeout: 90_000 }, async (t) => {
  const s = scratch(t)
  const keyPair = hypercoreCrypto.keyPair()
  let relay = await openRelay(s, { keyPair })
  await addFilm(relay)
  const http = await serveStatus(s, () => (relay ? statusOf(relay) : {}))
  const { node } = await openDevice(s, http.url)
  await until(() => node.status().lanPeers === 1, 'the first connection')
  const before = relay.lanEndpoint().port

  await relay.close()
  relay = null
  await until(() => node.status().lanPeers === 0, 'the connection to close')
  const taken = createLan({ host: HOST, port: before, adapter: silent })
  s.defer(() => taken.destroy())
  await taken.ready()
  relay = await openRelay(s, { keyPair })
  relay.serveSearch({ isMedia: () => true })
  assert.notEqual(relay.lanEndpoint().port, before)

  await until(() => node.status().lanPeers === 1, 'the connection on the new port', 30_000)
  const [row] = await node.searchGlobal({ query: TITLE })
  assert.equal(row?.id, ID)
})

for (const [name, status] of [
  ['is down', null],
  ['never answers', () => null]
]) {
  test(
    `a Home relay that ${name} does not hold up the public search`,
    { timeout: 90_000 },
    async (t) => {
      const s = scratch(t)
      const testnet = await createTestnet(3)
      s.defer(() => testnet.destroy())
      const { bootstrap } = testnet
      const relay = await openRelay(s, { bootstrap })
      await addFilm(relay)
      await relay.swarm.flush()
      const url = status ? (await serveStatus(s, status)).url : `http://${HOST}:9`
      const { node } = await openDevice(s, url, { bootstrap })

      const [row] = await node.searchGlobal({ query: TITLE })
      assert.equal(row?.id, ID, 'the first search has the file that a public relay offers')
      assert.equal(node.status().lanPeers, 0)
    }
  )
}

test(
  'with no Home relay URL nothing is read, looked up or dialed',
  { timeout: 60_000 },
  async (t) => {
    const s = scratch(t)
    const relay = await openRelay(s)
    const http = await serveStatus(s, () => statusOf(relay))
    const { node, external } = await openDevice(s, null)
    const lookups = []
    const lookup = node.swarm.dht.lookup
    node.swarm.dht.lookup = function (topic, opts) {
      if (SEARCH_TOPIC.equals(topic)) lookups.push(topic)
      return lookup.call(this, topic, opts)
    }
    await external.updateConfig({ homeRelay: { enabled: false, url: http.url } })
    await sleep(1500)
    assert.equal(http.count, 0)
    assert.equal(lookups.length, 0)
    assert.equal(node.status().lanPeers, 0)
  }
)

test(
  'a followed channel syncs over the Home relay connection alone',
  { timeout: 60_000 },
  async (t) => {
    const s = scratch(t)
    const relay = await openRelay(s)
    await addFilm(relay)
    const http = await serveStatus(s, () => statusOf(relay))
    const { node } = await openDevice(s, http.url)
    await node.addSource({ key: relay.status().channel, kind: 'channel', alias: 'relay' })
    await until(async () => (await node.search(ID)).length === 1, 'the film of the channel', 30_000)
  }
)

test(
  'a followed channel keeps syncing on the Home relay connection',
  { timeout: 90_000 },
  async (t) => {
    const s = scratch(t)
    const testnet = await createTestnet(3)
    s.defer(() => testnet.destroy())
    const { bootstrap } = testnet
    const relay = await openRelay(s, { bootstrap })
    await addFilm(relay)
    const { node, external } = await openDevice(s, null, { bootstrap })
    await node.addSource({ key: relay.status().channel, kind: 'channel', alias: 'relay' })
    await until(
      async () => (await node.search(ID)).length === 1,
      'the first film over the public swarm',
      30_000
    )

    // The status names no channel: what the public connection was for has to carry over.
    const http = await serveStatus(s, () => ({ ...statusOf(relay), channel: '', sources: [] }))
    await external.updateConfig({ homeRelay: { enabled: true, url: http.url } })
    await until(
      () => node.status().lanPeers === 1 && node.status().peers === 0,
      'the Home relay connection to take over'
    )
    await addFilm(relay, { id: 'imdb:tt0000102', title: 'Second Film' })
    await until(
      async () => (await node.search('imdb:tt0000102')).length === 1,
      'the second film',
      30_000
    )
  }
)
