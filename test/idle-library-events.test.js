// The app reads its whole library again on each `update`, so an idle connection must send none, while each real change
// of the library still sends one. Runs the production worker against a publisher on a local testnet. The last tests are
// for `libraryMark`, which tells the worker's 2 s check that a listed row may have changed: each change there leaves
// every sum and every open core as it was.
import test, { describe } from 'node:test'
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

async function until(fn, what, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    assert.ok(Date.now() < end, `timed out: ${what}`)
    await sleep(100)
  }
}

// Shortens one timer of the product while a test runs: the calls of `name` for exactly `ms` made from `caller` (a
// function or file name in the stack). Every other timer keeps its time. The result counts the shortened calls.
function fastTimer(t, name, ms, fast, caller) {
  const real = globalThis[name]
  let used = 0
  const timer = (fn, delay, ...args) => {
    const hit = delay === ms && new Error().stack.includes(caller)
    if (hit) used++
    return real(fn, hit ? fast : delay, ...args)
  }
  // Keeps what hangs on the real one, such as its promise form.
  globalThis[name] = Object.setPrototypeOf(timer, real)
  t.after(() => {
    globalThis[name] = real
  })
  return () => used
}

// Bytes on each connection in every measurement of the speeds (500 ms), as a real idle peer sends them.
function keepTalking(t, node) {
  const timer = setInterval(() => {
    for (const conn of node.swarm.connections) conn.sendKeepAlive()
  }, 200)
  t.after(() => clearInterval(timer))
  return () => clearInterval(timer)
}

async function network(t) {
  const root = mkdtempSync(join(tmpdir(), 'peartube-idle-events-'))
  // On 3 nodes HyperDHT cannot learn its own address type, and a busy machine then leaves connections half open.
  const testnet = await createTestnet(10)
  const open = []
  t.after(async () => {
    for (const thing of open.reverse()) await thing.close().catch(() => {})
    await testnet.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  const start = async (name) => {
    const node = await createNode({ storage: join(root, name), bootstrap: testnet.bootstrap })
    open.push(node)
    return node
  }
  return { root, testnet, open, start }
}

async function world(t) {
  const { root, testnet, open, start: publisher } = await network(t)
  const pub = await publisher('pub')
  // The worker's transfer check runs every 2 s, and an update soon after another waits 1.5 s.
  const checks = fastTimer(t, 'setInterval', 2_000, 200, 'worklet/worker.js')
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
  // No update for two checks and the longest wait of an update.
  const quiet = async () => {
    const end = Date.now() + 30_000
    let last = count('update')
    for (let since = Date.now(); Date.now() - since < 700;) {
      assert.ok(Date.now() < end, 'an idle app still got updates after 30 s')
      await sleep(50)
      if (count('update') === last) continue
      last = count('update')
      since = Date.now()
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
    await sleep(1_300)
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
    // One more measurement of the speeds.
    await sleep(700)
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

// Side by side: each has its own nodes and network, and mostly waits.
describe('changes that no sum shows', { concurrency: true }, () => {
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

  const mark = (node) => {
    assert.equal(typeof node.libraryMark, 'function')
    return node.libraryMark()
  }

  // The mark once it stays the same for 500 ms.
  const stillMark = (node) =>
    until(async () => {
      const before = mark(node)
      await sleep(500)
      return mark(node) === before && before
    }, 'the network is quiet')

  const publish = (node, id, bytes) => node.publish({ id, title: id }, Readable.from([bytes]))
  const follow = (node, other) => node.addSource({ key: other.status().channel, kind: 'channel' })

  test(
    'two kept films of one size that trade places change the mark',
    { timeout: 120_000 },
    async (t) => {
      const { start } = await network(t)
      const viewer = await start('viewer')
      const films = []
      for (const id of ['imdb:tt0000001', 'imdb:tt0000002']) {
        const publisher = await start(id.slice(5))
        films.push(await publish(publisher, id, randomBytes(1024)))
        await follow(viewer, publisher)
      }
      const local = async () => {
        const rows = await viewer.search()
        return films.map((film) => rows.find((row) => row.id === film.id)?.local)
      }
      for (const film of films) {
        const core = await viewer.blobCore(film.blobs)
        viewer.lookupContent(film.blobs)
        await until(() => core.length > 0, 'the film is found')
        await core.download({ start: 0, end: core.length }).done()
      }
      await viewer.keepCopy(films[0].blobs, true)
      await until(async () => (await local())[0], 'the first film shows as saved')
      const before = await stillMark(viewer)
      const rows = await local()

      await viewer.keepCopy(films[0].blobs, false)
      await viewer.keepCopy(films[1].blobs, true)

      assert.notDeepEqual(await local(), rows, 'the rows changed')
      assert.notEqual(mark(viewer), before)
    }
  )

  test('a stream server that starts late changes the mark', async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'peartube-library-mark-'))
    const node = await createNode({ storage, bootstrap: [], streamServer: false })
    t.after(async () => {
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    await publish(node, 'imdb:tt0000001', randomBytes(1024))
    const url = async () => (await node.search())[0].streamUrl
    const old = await url()
    const before = mark(node)

    await node.ensureStreamServer()

    assert.notEqual(await url(), old, 'every row has a new address')
    assert.notEqual(mark(node), before)
  })

  test(
    'a read that moves from one other copy to the next changes the mark',
    { timeout: 180_000 },
    async (t) => {
      // A read waits 5 s for a peer of each copy that is gone.
      const waits = fastTimer(t, 'setTimeout', 5_000, 300, 'waitForPeer')
      const { start } = await network(t)
      const bytes = randomBytes(3 * 1024 * 1024 + 11)
      const viewer = await start('viewer')
      const copies = []
      for (const name of ['a', 'b', 'c']) {
        const node = await start(name)
        const film = await publish(node, 'imdb:tt0000001', bytes)
        copies.push({ node, blobs: film.blobs })
        await follow(viewer, node)
      }
      const row = await until(async () => {
        const [first] = await viewer.search()
        const entry = first && (await viewer.findEntry(first.key))
        return entry && viewer.entryHealth(entry).otherCopies === 2 && entry
      }, 'the three copies are one row')
      const listed = copies.find((copy) => copy.blobs === row.blobs)
      // With the last block of the listed copy, the viewer can prove the others equal.
      const core = await viewer.blobCore(listed.blobs)
      await until(() => core.length > 0, 'the listed copy is found')
      await core.get(core.length - 1)
      const serving = async () => {
        const found = await viewer.resolveBlob(core.key, { blob: row.blob })
        return found.key.toString('hex')
      }

      await listed.node.close()
      const first = await until(async () => {
        const hex = await serving()
        return hex !== listed.blobs && hex
      }, 'another copy serves')
      const gone = copies.find((copy) => copy.blobs === first)
      const next = copies.find((copy) => copy !== gone && copy !== listed)
      const nextCore = await viewer.blobCore(next.blobs)
      viewer.lookupContent(next.blobs)
      await until(() => nextCore.peers.length > 0 && nextCore.length > 0, 'the last copy is found')
      // The proof of equal bytes reads this block. Here already, it does not move the cached total.
      await nextCore.get(nextCore.length - 1)
      await gone.node.close()
      const goneCore = await viewer.blobCore(gone.blobs)
      await until(() => goneCore.peers.length === 0, 'the serving copy is gone')
      // Without the open cores: a lookup that ends at the same moment would move the mark too, and hide a missed swap.
      const totals = (value) => value.split('|')[0]
      const before = totals(await stillMark(viewer))

      assert.equal(await serving(), next.blobs)

      assert.notEqual(totals(mark(viewer)), before)
      assert.ok(waits() > 0, 'the waits for a peer were short')
    }
  )
})
