// A device with a Home relay URL connects to that relay over the LAN, before any search:
//   1. with the peer key from the relay's status, and the first search has the relay's file;
//   2. without a key (an older relay): the keys on the search topic are tried at the relay's LAN endpoint alone;
//   3. a wrong key is refused, and so is a status that names an address other than the relay's own;
//   4. again after the relay restarts on another port;
//   5. a relay that is down, or that answers slowly, holds up neither the public search nor its result;
//   6. with no Home relay URL set, nothing is read and nothing is dialed;
//   7. only the URL decides that: the switch beside it says where saves go, and an empty URL closes the connection;
//   8. what answers at the URL and is not the relay gets no token and is asked less and less often;
//   9. an older relay costs at most 16 dials, and none after the URL is gone;
//  10. a channel that the device follows syncs on this connection, also when it replaces the public one.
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
  const seen = { count: 0, saves: 0, headers: [] }
  const server = createServer((req, res) => {
    if (req.url === '/v1/status') {
      seen.count++
      seen.headers.push(req.headers)
      const body = status()
      if (body) res.end(JSON.stringify(body))
    } else if (req.url === '/v1/acquire') {
      seen.saves++
      req.resume()
      res.end(JSON.stringify({ jobId: 'relay-job' }))
    } else {
      // The same server is the indexer of the save test.
      res.end(
        JSON.stringify({ streams: [{ title: `${TITLE} 1080p`, url: `${seen.url}/film.mp4` }] })
      )
    }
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

async function openDevice(s, url, { getAcquirer = null, ...opts } = {}) {
  const node = await createNode({ storage: join(s.dir, 'device'), bootstrap: [], lan, ...opts })
  const external = createExternalStreaming({
    storage: join(s.dir, 'device-external'),
    getNode: () => node,
    getAcquirer,
    allowPrivateUrls: true
  })
  s.defer(async () => {
    await external.close()
    await node.close()
  })
  if (url) await external.updateConfig({ homeRelay: { enabled: false, url } })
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
    await external.updateConfig({ homeRelay: { enabled: true, url: '' } })
    await sleep(1500)
    assert.equal(http.count, 0)
    assert.equal(lookups.length, 0)
    assert.equal(node.status().lanPeers, 0)
  }
)

test(
  'only the URL decides the dial, only the switch where saves go',
  { timeout: 60_000 },
  async (t) => {
    const s = scratch(t)
    const relay = await openRelay(s)
    const http = await serveStatus(s, () => statusOf(relay))
    const local = []
    const getAcquirer = () => ({ add: (job) => local.push(job) && { jobId: 'local-job' } })
    const { node, external } = await openDevice(s, http.url, { getAcquirer })
    await until(() => node.status().lanPeers === 1, 'the connection with the switch off')

    await external.updateConfig({ indexers: [{ type: 'stremio', name: 'Films', url: http.url }] })
    const found = await external.searchStreams({ id: ID, type: 'movie', title: TITLE })
    const save = { candidateId: found.candidates[0].id, id: ID, title: TITLE }
    assert.equal((await external.saveToPearTube(save)).target, 'local')
    assert.equal(local.length, 1)
    assert.equal(http.saves, 0)

    // A change of the switch alone keeps the URL.
    await external.updateConfig({ homeRelay: { enabled: true } })
    assert.equal(external.getConfig().homeRelay.url, http.url)
    assert.equal((await external.saveToPearTube(save)).target, 'relay')
    assert.equal(http.saves, 1)
    await external.updateConfig({ homeRelay: { enabled: false } })
    assert.equal(external.getConfig().homeRelay.url, http.url)
    assert.equal(node.status().lanPeers, 1)
  }
)

test('an empty URL closes the connection and ends the retries', { timeout: 60_000 }, async (t) => {
  const s = scratch(t)
  const relay = await openRelay(s)
  const http = await serveStatus(s, () => statusOf(relay))
  const { node, external } = await openDevice(s, http.url)
  await until(() => node.status().lanPeers === 1, 'the Home relay connection')

  await external.updateConfig({ homeRelay: { enabled: false, url: '' } })
  await until(() => node.status().lanPeers === 0, 'the connection to close', 5000)
  const reads = http.count
  await sleep(2500)
  assert.equal(http.count, reads)
  assert.equal(node.status().lanPeers, 0)
})

// LAN discovery that notes each dial and answers it after `pause` ms, with the connection when `dials` is set.
function spyLan({ dials = false, pause = 40 } = {}) {
  const seen = []
  const factory = (keyPair) => {
    const own = lan(keyPair)
    const dialOnce = own.dialOnce?.bind(own)
    own.dialOnce = async (key, host, port, topics) => {
      seen.push(key.toString('hex'))
      const conn = dials ? await dialOnce(key, host, port, topics) : null
      await sleep(pause)
      return conn
    }
    return own
  }
  return { seen, factory }
}

// A device on a testnet where 20 keys announce the search topic, and an older relay's status, which names no key.
async function deviceAmongAnnouncers(s) {
  const testnet = await createTestnet(3)
  s.defer(() => testnet.destroy())
  for (let i = 0; i < 20; i++)
    await testnet.nodes[0].announce(SEARCH_TOPIC, hypercoreCrypto.keyPair()).finished()
  // One answer only: the second try waits for its status, so the dials seen are those of the first.
  const status = { lan: { host: HOST, port: 4100 }, channel: '' }
  const http = await serveStatus(s, () => (http.count === 1 ? status : null))
  const { seen, factory } = spyLan()
  const { external } = await openDevice(s, http.url, { bootstrap: testnet.bootstrap, lan: factory })
  return { http, seen, external }
}

test('an older relay costs at most 16 dials', { timeout: 60_000 }, async (t) => {
  const { http, seen } = await deviceAmongAnnouncers(scratch(t))
  await until(() => http.count >= 2, 'the end of the first try')
  assert.equal(new Set(seen).size, 16)
  assert.equal(seen.length, 16)
})

test('an empty URL ends the dials to an older relay', { timeout: 60_000 }, async (t) => {
  const { seen, external } = await deviceAmongAnnouncers(scratch(t))
  await until(() => seen.length >= 2, 'the first dials')
  await external.updateConfig({ homeRelay: { enabled: false, url: '' } })
  const dialed = seen.length
  await sleep(1000)
  assert.equal(seen.length, dialed)
})

test('a dial that opens after the URL is gone is closed', { timeout: 60_000 }, async (t) => {
  const s = scratch(t)
  const relay = await openRelay(s)
  const http = await serveStatus(s, () => statusOf(relay))
  const { factory } = spyLan({ dials: true, pause: 500 })
  const { node, external } = await openDevice(s, http.url, { lan: factory })
  await until(() => node.status().lanPeers === 1, 'the open connection')
  await external.updateConfig({ homeRelay: { enabled: false, url: '' } })
  await until(() => node.status().lanPeers === 0, 'the connection to close', 5000)
})

test('a password in the URL is not sent', { timeout: 60_000 }, async (t) => {
  const s = scratch(t)
  const http = await serveStatus(s, () => ({ status: 'ok' }))
  const url = http.url.replace('http://', 'http://alice:wonderland@')
  const { external } = await openDevice(s, url)
  await until(() => http.count >= 1, 'a request')
  assert.deepEqual(
    http.headers.filter((h) => /authorization|alice|wonderland/i.test(JSON.stringify(h))),
    []
  )
  assert.equal(external.getConfig().homeRelay.url, url, 'the setting keeps it, for saves')
})

// Account Sync copies the URL to the user's other devices, and away from home another machine can have its address.
test(
  'a stranger at the URL gets no token and is asked less and less often',
  { timeout: 60_000 },
  async (t) => {
    const s = scratch(t)
    const requests = []
    const strangers = {
      '/page': (res) => res.end('<html>router</html>'),
      '/missing': (res) => res.writeHead(404).end(),
      '/json': (res) => res.end('{"status":"ok"}'),
      '/elsewhere': (res) => res.writeHead(302, { location: '/target' }).end(),
      '/hangup': (res) => res.destroy()
    }
    const server = createServer((req, res) => {
      requests.push(req)
      strangers[req.url.replace('/v1/status', '')]?.(res)
    })
    await new Promise((resolve) => server.listen(0, HOST, resolve))
    s.defer(async () => server.close())

    const link = await import('../src/external/home-relay.js').catch(() => ({}))
    assert.equal(typeof link.createHomeRelayLink, 'function', 'the node keeps a Home relay link')
    const dials = []
    let port = 4100
    const node = {
      lanEndpoint: () => ({ host: '192.0.2.20', port }),
      homeRelay: { connect: async (relay) => dials.push(relay) && null, close() {} }
    }
    const links = Object.keys(strangers).map((path) => {
      const homeRelay = {
        enabled: true,
        url: `http://${HOST}:${server.address().port}${path}`,
        apiToken: 'owner-token'
      }
      const own = link.createHomeRelayLink({
        getNode: () => node,
        store: { get: () => ({ homeRelay }) },
        allowPrivate: true,
        retryMinMs: 20,
        homeMaxMs: 20,
        awayMaxMs: 60_000,
        lookMs: 50
      })
      s.defer(async () => own.close())
      own.update()
      return own
    })
    const asked = (path) => requests.filter((req) => req.url === `${path}/v1/status`).length
    await sleep(1500)
    for (const path of Object.keys(strangers)) {
      assert.ok(asked(path) >= 2 && asked(path) <= 8, `${path} was asked ${asked(path)} times`)
    }
    assert.ok(!requests.some((req) => req.url === '/target'), 'no redirect is followed')
    assert.ok(!requests.some((req) => req.headers.authorization), 'no token is sent')
    assert.deepEqual(dials, [])

    // Back on another network, the relay is asked at once and not after the long wait.
    await until(() => asked('/json') >= 7, 'a wait of more than a second')
    const before = asked('/json')
    port = 4200
    await until(() => asked('/json') > before, 'a try on the new network', 500)
    for (const own of links) own.close()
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
