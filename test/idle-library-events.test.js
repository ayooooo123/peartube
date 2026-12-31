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
import { fastTimer } from './fast-timer.js'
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

// Bytes on each connection in every tick of the transfer check, as a real idle peer sends them.
function keepTalking(t, node) {
  const timer = setInterval(() => {
    for (const conn of node.swarm.connections) conn.sendKeepAlive()
  }, 200)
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
  // The worker's transfer check runs every 2 s, and an update soon after another waits 1.5 s. The speeds need 500 ms
  // between two checks.
  const checks = fastTimer(t, 'setInterval', 2_000, 600, 'worklet/worker.js')
  fastTimer(t, 'setTimeout', 1_500, 300, 'worklet/helpers.js')
  const app = await spawnProductionWorklet()
  open.push(app)
  assert.equal(checks(), 1, 'the transfer check runs at test speed')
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
  // The rows as an app has them after `act`: read again only when an `update` came since.
  const shown = async (act, check, what) => {
    let seen = count('update')
    await act()
    return until(async () => {
      const now = count('update')
      if (now === seen) return false
      seen = now
      return check(await app.call('search'))
    }, what)
  }
  // Two checks and the longest wait of an update.
  const quiet = async () => {
    const end = Date.now() + 30_000
    for (let last = -1; last !== count('update');) {
      assert.ok(Date.now() < end, 'an idle app still got an update every 1.5 s after 30 s')
      last = count('update')
      await sleep(1_500)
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
    const follow = (node) => app.call('addSource', { key: node.status().channel, kind: 'channel' })
    await shown(
      () => follow(pub),
      (rows) => rows.length === 1,
      'the titles of a new follow, once its channel synced'
    )

    const stopTalking = keepTalking(t, pub)
    await quiet()
    const before = { update: count('update'), traffic: count('traffic') }
    const read = await app.call('status')
    await sleep(4_000)
    const now = await app.call('status')
    assert.equal(count('update') - before.update, 0, 'nothing changed in 6 checks')
    assert.ok(count('traffic') - before.traffic >= 4, 'the speeds stay live')
    const { traffic } = app.events.findLast((e) => e.event === 'traffic')
    assert.ok(rate(traffic || {}) > 0, 'the event carries the speeds')
    const moved = Object.keys(now).filter(
      (key) => JSON.stringify(read[key]) !== JSON.stringify(now[key])
    )
    assert.deepEqual(
      moved.filter((key) => !(key in traffic)),
      [],
      'the event carries every value of the status that moved'
    )

    let added
    await shown(
      async () => (added = await film(pub, 2)),
      (rows) => rows.length === 2,
      'a new title'
    )

    await quiet()
    const [row] = (await app.call('search')).filter((r) => r.id === 'imdb:tt0000002')
    assert.equal(row.cachedBytes, 0)
    await shown(
      () => void app.call('warm', { key: row.key, full: true }),
      (rows) => rows.some((r) => r.key === row.key && r.cachedBytes >= added.size),
      'a finished download'
    )

    await quiet()
    const [gone] = await pub.search('imdb:tt0000001')
    await shown(
      () => pub.remove(gone.key),
      (rows) => rows.every((r) => r.id !== 'imdb:tt0000001'),
      'a deleted title'
    )

    const second = await publisher('second')
    await film(second, 3)
    await quiet()
    await shown(
      () => follow(second),
      (rows) => rows.some((r) => r.id === 'imdb:tt0000003'),
      'a second follow'
    )

    // What an app shows as the speed: the last `traffic`, or the status it read on a later `update`.
    let speed = null
    let handled = app.events.length
    const show = async () => {
      while (handled < app.events.length) {
        const e = app.events[handled++]
        if (e.event === 'traffic') speed = rate(e.traffic)
        if (e.event === 'update') speed = rate(await app.call('status'))
      }
      return speed
    }
    stopTalking()
    await pub.close()
    await second.close()
    await until(async () => (await show()) === 0, 'the last speed falls to 0')
    await sleep(1_500)
    assert.equal(await show(), 0)
  }
)

test('the transfer check tells speeds, rows and peers apart', () => {
  const sent = []
  const carried = []
  assert.equal(typeof helpers.createTransferCheck, 'function')
  const check = helpers.createTransferCheck({
    update: () => sent.push('update'),
    traffic: (values) => {
      sent.push('traffic')
      carried.push(values)
    }
  })
  const st = { downBps: 0, upBps: 0, inflightBlocks: 0, peers: 1, lanPeers: 0 }
  let mark = 'a'
  let node = { status: () => st, libraryMark: () => mark }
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
  assert.equal(carried.at(-1)?.upBps, 0)
  assert.equal(tick(), '')
  assert.equal(tick({ inflightBlocks: 2 }), 'traffic', 'blocks asked for, none here yet')
  assert.equal(carried.at(-1)?.inflightBlocks, 2)
  assert.equal(tick({ inflightBlocks: 0 }), 'traffic')
  assert.equal(tick({ peers: 2 }), 'update', 'a peer came')
  assert.equal(tick({ lanPeers: 1 }), 'update', 'a LAN peer has no event of its own')
  mark = 'b'
  assert.equal(tick(), 'update', 'bytes arrived')
  assert.equal(tick(), '')
  node = { ...node }
  assert.equal(tick(), 'update', 'another node with the same mark')
  assert.equal(tick(), '')
  mark = 'c'
  check.updateSent?.(node)
  assert.equal(tick(), '', 'the engine sent this change itself')
  mark = 'd'
  assert.equal(tick(), 'update', 'a change after that update')
})

test('a status answer is never older than the events before it', async () => {
  assert.equal(typeof helpers.readStatus, 'function')
  let downBps = 300
  let found
  let node = { discoveredSources: () => new Promise((resolve) => (found = resolve)) }
  const read = () =>
    helpers.readStatus(
      () => node,
      () => ({ downBps })
    )

  const first = read()
  downBps = 0
  found(['x'])
  assert.deepEqual(await first, { downBps: 0, discoveredSources: ['x'] })

  const second = read()
  node = { discoveredSources: async () => [] }
  found(['of the old account'])
  assert.deepEqual((await second).discoveredSources, [])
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
