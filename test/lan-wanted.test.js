import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import * as lan from '../src/lan.js'
import { mdnsBus } from './mdns.js'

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
