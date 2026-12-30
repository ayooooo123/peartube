// The app reads its whole library again on each `update`, so an idle connection must send none, while each real change
// of the library still sends one. Runs the production worker against a publisher on a local testnet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createLan } from '../src/lan.js'
import * as helpers from '../worklet/helpers.js'
import { mdnsBus } from './mdns.js'
import { spawnProductionWorklet } from './worklet-harness.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const rate = (st) => st.downBps + st.upBps

async function until(fn, what, ms = 30_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    assert.ok(Date.now() < end, `timed out: ${what}`)
    await sleep(100)
  }
}

// Bytes on each connection every 500 ms, as a real idle peer sends them.
function keepTalking(t, node) {
  const timer = setInterval(() => {
    for (const conn of node.swarm.connections) conn.sendKeepAlive()
  }, 500)
  t.after(() => clearInterval(timer))
  return () => clearInterval(timer)
}

async function world(t) {
  const root = mkdtempSync(join(tmpdir(), 'peartube-idle-events-'))
  // On 3 nodes HyperDHT cannot learn its own address type, and a busy machine then leaves connections half open.
  const testnet = await createTestnet(10)
  const open = []
  t.after(async () => {
    for (const thing of open.reverse()) await thing.close().catch(() => {})
    await testnet.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  const publisher = async (name) => {
    const node = await createNode({ storage: join(root, name), bootstrap: testnet.bootstrap })
    open.push(node)
    return node
  }
  const pub = await publisher('pub')
  const app = await spawnProductionWorklet()
  open.push(app)
  await app.call('start', {
    trackersDir: join(root, 'trackers'),
    defaultFolder: 'channels-v2',
    settings: {
      join: true,
      lan: false,
      bootstrap: testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
    }
  })
  const count = (event) => app.events.filter((e) => e.event === event).length
  const film = (node, n, size = 300_000) =>
    node.publish(
      { id: `imdb:tt000000${n}`, title: `Film ${n}` },
      Readable.from([randomBytes(size)])
    )
  const ids = async () => (await app.call('search')).map((row) => row.id).sort()
  // The rows as an app has them: read again only when an `update` came.
  const shown = async (check, what) => {
    let seen = -1
    return until(async () => {
      const now = count('update')
      if (now === seen) return false
      seen = now
      return check(await app.call('search'))
    }, what)
  }
  const quiet = async () => {
    const end = Date.now() + 30_000
    for (let last = -1; last !== count('update');) {
      assert.ok(Date.now() < end, 'an idle app still got an update every 5 s after 30 s')
      last = count('update')
      await sleep(5_000)
    }
  }
  return { publisher, pub, app, count, film, ids, shown, quiet }
}

test(
  'an idle peer sends no update, and each library change still does',
  { timeout: 240_000 },
  async (t) => {
    const { publisher, pub, app, count, film, shown, quiet } = await world(t)
    await film(pub, 1)
    await app.call('addSource', { key: pub.status().channel, kind: 'channel' })
    await shown((rows) => rows.length === 1, 'the titles of a new follow, once its channel synced')

    const stopTalking = keepTalking(t, pub)
    await quiet()
    const before = { update: count('update'), traffic: count('traffic') }
    await sleep(12_000)
    assert.equal(count('update') - before.update, 0, 'nothing changed in 12 s')
    assert.ok(count('traffic') - before.traffic >= 4, 'the speeds stay live')
    assert.ok(rate(await app.call('status')) > 0)

    const added = await film(pub, 2)
    await shown((rows) => rows.length === 2, 'a new title')

    await quiet()
    const [row] = (await app.call('search')).filter((r) => r.id === 'imdb:tt0000002')
    assert.equal(row.cachedBytes, 0)
    void app.call('warm', { key: row.key, full: true })
    await shown(
      (rows) => rows.some((r) => r.key === row.key && r.cachedBytes >= added.size),
      'a finished download'
    )

    await quiet()
    await pub.remove((await pub.search('imdb:tt0000001'))[0].key)
    await shown((rows) => rows.every((r) => r.id !== 'imdb:tt0000001'), 'a deleted title')

    const second = await publisher('second')
    await film(second, 3)
    await quiet()
    await app.call('addSource', { key: second.status().channel, kind: 'channel' })
    await shown((rows) => rows.some((r) => r.id === 'imdb:tt0000003'), 'a second follow')

    // What an app shows as the speed: the status it read on the last event of either kind.
    let speed = null
    let read = 0
    stopTalking()
    await pub.close()
    await second.close()
    await until(async () => {
      const events = count('update') + count('traffic')
      if (events !== read) speed = rate(await app.call('status'))
      read = events
      return speed === 0
    }, 'the last speed falls to 0')
    await sleep(5_000)
    if (count('update') + count('traffic') !== read) speed = rate(await app.call('status'))
    assert.equal(speed, 0)
  }
)

test('the transfer check tells speeds, rows and peers apart', () => {
  const sent = []
  assert.equal(typeof helpers.createTransferCheck, 'function')
  const check = helpers.createTransferCheck({
    update: () => sent.push('update'),
    traffic: () => sent.push('traffic')
  })
  const st = { downBps: 0, upBps: 0, inflightBlocks: 0, peers: 1, lanPeers: 0 }
  let mark = 'a'
  const node = { status: () => st, libraryMark: () => mark }
  const tick = (change = {}) => {
    Object.assign(st, change)
    sent.length = 0
    check(node)
    return sent.join()
  }
  assert.equal(tick(), 'update', 'titles can arrive between the first listing and the first check')
  assert.equal(tick(), '', 'an idle node')
  assert.equal(tick({ upBps: 300 }), 'traffic')
  assert.equal(tick(), 'traffic')
  assert.equal(tick({ upBps: 0 }), 'traffic', 'once more, so the speed falls to 0')
  assert.equal(tick(), '')
  assert.equal(tick({ lanPeers: 1 }), 'update', 'a LAN peer has no event of its own')
  mark = 'b'
  assert.equal(tick(), 'update', 'bytes arrived')
  assert.equal(tick(), '')
})

test(
  'a relay that answers a global search late sends an update by itself',
  { timeout: 60_000 },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'peartube-late-hit-'))
    const bus = mdnsBus()
    const lan = (keyPair) =>
      createLan({ host: '127.0.0.1', keyPair, adapter: bus(), dialAfter: 500 })
    const open = []
    t.after(async () => {
      for (const node of open.reverse()) await node.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    })
    const ask = { query: 'Harbour Light' }
    let searcher = null
    let shown = null
    searcher = await createNode({
      storage: join(root, 'searcher'),
      bootstrap: [],
      lan,
      onchange: async () => {
        const rows = (await searcher?.searchGlobal({ ...ask, cached: true })) || []
        if (rows.length) shown = rows
      }
    })
    open.push(searcher)
    assert.deepEqual(await searcher.searchGlobal(ask), [])

    const relay = await createNode({ storage: join(root, 'relay'), bootstrap: [], lan })
    open.push(relay)
    const bytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), randomBytes(200_000)])
    await relay.append(
      await relay.put({ id: 'imdb:tt0000101', title: 'Harbour Light' }, Readable.from([bytes]))
    )
    relay.serveSearch({ isMedia: () => true })

    await until(() => shown, 'the late answer reaches the app with no second ask')
    assert.equal(shown[0].id, 'imdb:tt0000101')
  }
)
