// A HiveRelay that refuses is not asked again on every poll: a `/seed-core` that answers 401 or 403 is not retried
// until a forced run or a restart, and a relay that denies a core over `hiverelay-seed` is not offered that core
// again for a day. Both stand-ins are local; nothing here reaches a real HiveRelay.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import Corestore from 'corestore'
import Protomux from 'protomux'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import c from 'compact-encoding'
import b4a from 'b4a'
import {
  createHiverelaySeeder,
  seedRequestEncoding,
  seedAcceptEncoding,
  unseedRequestEncoding,
  seedDenyEncoding
} from '../src/hiverelay.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, ms, label) {
  const end = Date.now() + ms
  while (!fn()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await sleep(50)
  }
}

// The node surface the seeder reads, over a real Corestore for its beacons.
async function fakeNode(t, conns = []) {
  const store = new Corestore(mkdtempSync(join(tmpdir(), 'peartube-hr-refusals-')))
  await store.ready()
  t.after(() => store.close())
  const core = {
    key: randomBytes(32).toString('hex'),
    kind: 'channel',
    length: 1,
    byteLength: 1000
  }
  return {
    privateRouting: false,
    channel: { local: { keyPair: { secretKey: randomBytes(64) } } },
    store,
    swarm: {
      join: () => ({ destroy: async () => {}, flushed: async () => {} }),
      leave: async () => {},
      joinPeer: () => {},
      leavePeer: () => {}
    },
    onConnection: () => () => {},
    peerConnections: () => conns,
    seedableCores: () => [core],
    status: () => ({ channel: core.key }),
    core
  }
}

const traffic = { markBulk() {}, unmarkBulk() {}, info: () => ({}) }

test(
  'a /seed-core that answers 401 is not retried on the next run',
  { timeout: 30_000 },
  async (t) => {
    let posts = 0
    const srv = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/seed-core') posts++
      req.resume()
      res.writeHead(req.method === 'POST' ? 401 : 404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'Unauthorized — API key required for /seed-core' }))
    })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise((resolve) => srv.close(resolve)))
    const url = `http://127.0.0.1:${srv.address().port}`

    const node = await fakeNode(t)
    const seeder = createHiverelaySeeder({ node, relays: `${url}=wrong-key`, traffic })
    t.after(() => seeder.stop())

    await seeder.run({ once: true })
    assert.equal(posts, 1, 'the first run asks once')
    assert.equal(
      seeder.info().configuredRelays[0].refused,
      true,
      'the status shows the refused key'
    )
    await seeder.run({ once: true })
    assert.equal(posts, 1, 'a refused key is not sent again')
    await seeder.run({ once: true, force: true })
    assert.equal(posts, 2, 'a forced run tries the key again')
  }
)

test('a relay that denied a core is not offered it again', { timeout: 30_000 }, async (t) => {
  const relayKeys = NoiseSecretStream.keyPair(randomBytes(32))
  const local = new NoiseSecretStream(true)
  const remote = new NoiseSecretStream(false, null, { keyPair: relayKeys })
  local.rawStream.pipe(remote.rawStream).pipe(local.rawStream)
  t.after(() => {
    local.destroy()
    remote.destroy()
  })
  await Promise.all([local.opened, remote.opened])

  // The relay stand-in: it denies every request, with the code a relay in review mode sends.
  const requests = []
  const mux = Protomux.from(remote)
  let denyMsg = null
  const ch = mux.createChannel({ protocol: 'hiverelay-seed', handshake: c.raw })
  ch.addMessage({
    encoding: seedRequestEncoding,
    onmessage(msg) {
      requests.push(msg)
      denyMsg.send({
        appKey: msg.appKey,
        relayPubkey: relayKeys.publicKey,
        reasonCode: 'queued-for-review',
        detail: 'parked for operator approval',
        relaySignature: b4a.alloc(64)
      })
    }
  })
  ch.addMessage({ encoding: seedAcceptEncoding })
  ch.addMessage({ encoding: unseedRequestEncoding })
  denyMsg = ch.addMessage({ encoding: seedDenyEncoding })
  ch.open(b4a.from('{"major":1,"minor":0}'))

  const node = await fakeNode(t, [local])
  const seeder = createHiverelaySeeder({ node, discover: true, traffic })
  t.after(() => seeder.stop())

  await seeder.run({ once: true })
  await until(() => seeder.info().p2pDeniedRelays.length === 1, 5000, 'the denial')
  assert.equal(requests.length, 1, 'the first run offers the core')
  assert.equal(seeder.info().p2pDeniedRelays[0].reasonCode, 'queued-for-review')

  await seeder.run({ once: true })
  // Give a resent request the time to cross the stream.
  await sleep(300)
  assert.equal(requests.length, 1, 'the denied core is not offered again')
})
