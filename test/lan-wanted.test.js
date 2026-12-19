import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { EventEmitter } from 'node:events'
import * as lan from '../src/lan.js'
import { createNetworkTopics } from '../src/node/network-topics.js'
import { mdnsBus } from './mdns.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const blobsHex = (n) => b4a.toString(b4a.alloc(32, n), 'hex')
const topicOf = (hex) => hypercoreCrypto.discoveryKey(b4a.from(hex, 'hex'))
const lanTokenOf = (hex) => lan.topicToken(topicOf(hex))

// A relay (announceCache) that holds whole copies of `held` files, none of them announced, on a swarm that records
// what it announces. The LAN is wired in as src/node/network.js wires it.
async function relayTopics(t, held, getLan) {
  const ctx = {
    opts: { announceCache: true },
    life: { closing: false, suspended: false },
    undo: [],
    replication: { registerTopic() {}, unregisterTopic() {}, registerDiscoveryKey() {} },
    channel: { usePrimary: () => false },
    blobs: {
      cachedBlobs: new Map(held.map((hex) => [hex, { length: 4, blocks: 4 }])),
      ownedBlobs: new Map(),
      isOwnedBlob: () => false,
      blobCores: new Map(),
      blobSlots: []
    }
  }
  const announced = new Set()
  const swarm = {
    join(topic, opts) {
      if (opts?.server) announced.add(b4a.toString(topic, 'hex'))
      return { refresh: async () => {}, destroy: async () => {} }
    }
  }
  const topics = await createNetworkTopics(ctx, {
    swarm,
    isPrivate: false,
    getLan,
    contentBucketTopic: null
  })
  t.after(() => {
    ctx.life.closing = true
    for (const undo of ctx.undo) undo()
  })
  const isAnnounced = (hex) => announced.has(b4a.toString(topicOf(hex), 'hex'))
  return { topics, isAnnounced, cachedBlobs: ctx.blobs.cachedBlobs }
}

async function until(fn, ms) {
  const end = Date.now() + ms
  while (!fn() && Date.now() < end) await sleep(50)
  return fn()
}

// A relay learns what a LAN peer looks up from its mDNS record, also when the record carries no address it can dial:
// the relay then advertises the file (src/node/network-topics.js), and the peer, which sees the relay, dials it.
test('LAN discovery reports the topics a peer advertises, even without an address to dial', async () => {
  assert.equal(typeof lan.topicToken, 'function', 'lan.js exports topicToken')
  const bus = mdnsBus()
  const topic = hypercoreCrypto.discoveryKey(b4a.alloc(32, 7))
  const relay = lan.createLan({
    host: '127.0.0.1',
    adapter: bus((service) => ({ ...service, addresses: [], referer: null }))
  })
  const tv = lan.createLan({ host: '127.0.0.1', adapter: bus() })
  const seen = []
  relay.on('remote-tokens', (tokens) => seen.push(...tokens))
  try {
    await Promise.all([relay.ready(), tv.ready()])
    tv.join(topic)
    const end = Date.now() + 3000
    while (!seen.includes(lan.topicToken(topic)) && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.ok(seen.includes(lan.topicToken(topic)), 'the relay saw the token the TV looks up')
  } finally {
    await relay.destroy()
    await tv.destroy()
  }
})

test('a relay announces a whole copy that a LAN peer looked up before its LAN was ready', async (t) => {
  const film = blobsHex(1)
  const bus = mdnsBus()
  // The TV looks the film up before the relay's LAN starts: its record arrives during the relay's first browse.
  const tv = lan.createLan({ host: '127.0.0.1', adapter: bus() })
  let relayLan = null
  t.after(async () => {
    await relayLan?.destroy()
    await tv.destroy()
  })
  await tv.ready()
  tv.join(topicOf(film))
  await sleep(200)
  const { topics, isAnnounced } = await relayTopics(t, [film], () => relayLan)
  relayLan = lan.createLan({ host: '127.0.0.1', adapter: bus() })
  topics.attachLan?.(relayLan)
  await relayLan.ready()
  topics.joinLan(relayLan)
  assert.ok(
    await until(() => isAnnounced(film), 3000),
    'the relay announces the film the TV looks up'
  )
})

test('a relay announces each wanted whole copy in turn, also those asked for within the gap', async (t) => {
  assert.equal(typeof lan.topicToken, 'function', 'lan.js exports topicToken')
  const first = blobsHex(2)
  const second = blobsHex(3)
  const fakeLan = Object.assign(new EventEmitter(), { join() {}, leave() {} })
  const { topics, isAnnounced } = await relayTopics(t, [first, second], () => fakeLan)
  topics.attachLan?.(fakeLan)
  topics.joinLan(fakeLan)
  fakeLan.emit('remote-tokens', [lanTokenOf(first)])
  fakeLan.emit('remote-tokens', [lanTokenOf(second)])
  assert.ok(
    await until(() => isAnnounced(first), 1000),
    'the first wanted file is announced at once'
  )
  assert.equal(isAnnounced(second), false, 'the next one waits for the gap')
  // No record repeats: mDNS may not send the peer's record again for a minute.
  assert.ok(
    await until(() => isAnnounced(second), 7000),
    'the second wanted file is announced after the gap'
  )
})

test('a relay announces a file a LAN peer asked for before the cache hydrated, once the node starts', async (t) => {
  assert.equal(typeof lan.topicToken, 'function', 'lan.js exports topicToken')
  const film = blobsHex(4)
  const fakeLan = Object.assign(new EventEmitter(), { join() {}, leave() {} })
  // src/index.js starts the LAN, then hydrates the cache, then starts the network: the first record finds no copy.
  const { topics, isAnnounced, cachedBlobs } = await relayTopics(t, [], () => fakeLan)
  topics.attachLan?.(fakeLan)
  topics.joinLan(fakeLan)
  fakeLan.emit('remote-tokens', [lanTokenOf(film)])
  await sleep(200)
  assert.equal(isAnnounced(film), false, 'nothing to announce before the cache hydrates')
  cachedBlobs.set(film, { length: 4, blocks: 4 })
  topics.api.start()
  // No record repeats: mDNS may not send the peer's record again for a minute.
  assert.ok(
    await until(() => isAnnounced(film), 1000),
    'the film is announced once the node starts'
  )
})
