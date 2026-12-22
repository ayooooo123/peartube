// A listing says 'discovering' only while a lookup for the file runs. A closed core, a file that needs no peer and a
// lookup that gave no answer are 'idle': nothing is being checked. On a local testnet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-swarm-state-'))
const LOOKUP_MS = 15_000

async function until(fn, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function play(hit, range = null) {
  const res = await fetch(hit.streamUrl, range ? { headers: { Range: range } } : {})
  return Buffer.from(await res.arrayBuffer())
}

const row = async (node, id) => (await node.search(id))[0]

// A publisher with one file, and the options of a viewer that follows it.
async function publisher(t, id, size) {
  const testnet = await createTestnet(3)
  const seeder = await createNode({ storage: tmp(), bootstrap: testnet.bootstrap })
  let closed = false
  const goOffline = async () => {
    if (closed) return
    closed = true
    await seeder.close()
    await testnet.destroy()
  }
  t.after(goOffline)
  const bytes = randomBytes(size)
  const pub = await seeder.publish({ id, title: 'Test file' }, Readable.from([bytes]))
  return { bytes, pub, goOffline, channel: seeder.status().channel, bootstrap: testnet.bootstrap }
}

test('a published file is idle: closed at rest, and while it plays with no peer', async (t) => {
  const node = await createNode({ storage: tmp(), bootstrap: [] })
  t.after(() => node.close())
  const id = 'mb:testowned:s01e01'
  const bytes = randomBytes(300_000)
  await node.publish({ id, title: 'Test file' }, Readable.from([bytes]))

  const rest = await row(node, id)
  assert.equal(rest.playable, true)
  assert.equal(rest.swarmState, 'idle', 'no lookup runs for a file that nobody plays')

  assert.deepEqual(await play(rest), bytes)
  assert.equal((await row(node, id)).swarmState, 'idle', 'a whole local file needs no lookup')
})

test(
  'a saved copy that plays offline does not stay discovering',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testsaved:s01e01'
    const { bytes, channel, bootstrap, goOffline } = await publisher(t, id, 700_000)
    const storage = tmp()
    let viewer = await createNode({ storage, bootstrap })
    t.after(() => viewer.close())
    await viewer.addSource({ key: channel, kind: 'channel' })
    const hit = await until(() => row(viewer, id))
    assert.equal(hit.open, false)
    assert.equal(hit.swarmState, 'idle', 'a file that nobody opened is not being looked up')
    assert.deepEqual(await play(hit), bytes)

    // The only seeder leaves, so the verdict that counted it no longer stands.
    await goOffline()
    const alone = await until(async () => {
      const r = await row(viewer, id)
      return r.swarmState !== 'discovering' && r.seeders === 0 && r
    }, 30_000)
    assert.ok(alone, 'the open core leaves discovering when its seeder is gone')
    assert.equal(alone.playable, true)

    // The device starts again with no network. The saved copy plays and no lookup starts.
    await viewer.close()
    viewer = await createNode({ storage, bootstrap: [] })
    await viewer.addSource({ key: channel, kind: 'channel' })
    const saved = await until(() => row(viewer, id))
    assert.equal(saved.cachedBytes, bytes.length)
    assert.equal(saved.swarmState, 'idle', 'closed after a restart')
    assert.deepEqual(await play(saved), bytes)
    const playing = await row(viewer, id)
    assert.equal(playing.open, true, 'the core that plays is open')
    assert.equal(playing.swarmState, 'idle', 'a complete file is not looked up')
  }
)

test(
  'a private-mode file that plays is idle, because private mode looks no file up',
  { timeout: 120_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    const node = await createNode({
      storage: tmp(),
      bootstrap: testnet.bootstrap,
      privateRouting: true
    })
    t.after(async () => {
      await node.close()
      await testnet.destroy()
    })
    const id = 'mb:testprivate:s01e01'
    const bytes = randomBytes(300_000)
    await node.publish({ id, title: 'Test file' }, Readable.from([bytes]))
    assert.deepEqual(await play(await row(node, id)), bytes)
    node.lookupContent((await node.findEntry((await row(node, id)).key)).blobs)
    assert.equal((await row(node, id)).swarmState, 'idle')
  }
)

test(
  'a lookup that gets no answer is discovering for a limited time, and its end is reported',
  { timeout: 180_000 },
  async (t) => {
    const id = 'mb:testhung:s01e01'
    const { pub, channel, bootstrap } = await publisher(t, id, 6 * 1024 * 1024)
    // The time limit of a lookup passes when the test says so.
    const expire = []
    const realSetTimeout = globalThis.setTimeout
    t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
      const timer = realSetTimeout(fn, ms, ...args)
      if (ms === LOOKUP_MS) expire.push(fn)
      return timer
    })
    let updates = 0
    const viewer = await createNode({ storage: tmp(), bootstrap, onchange: () => updates++ })
    const flushes = []
    t.after(async () => {
      delete viewer.swarm.flush
      for (const resolve of flushes) resolve(true)
      await viewer.close()
    })
    await viewer.addSource({ key: channel, kind: 'channel' })
    const hit = await until(() => row(viewer, id))

    // Every flush of the viewer hangs, as on a network that drops all packets.
    viewer.swarm.flush = () => new Promise((resolve) => flushes.push(resolve))
    await play(hit, 'bytes=0-1023')
    assert.equal((await row(viewer, id)).open, true)
    assert.equal((await row(viewer, id)).swarmState, 'discovering', 'the lookup runs')

    // Reads go on, and each starts a new round. The limit still runs from the first one.
    const realNow = Date.now
    const clock = t.mock.method(Date, 'now', () => realNow() + 6_000)
    viewer.lookupContent(pub.blobs)
    clock.mock.restore()
    assert.equal((await row(viewer, id)).swarmState, 'discovering')
    const before = updates
    for (const fn of expire) fn()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal((await row(viewer, id)).swarmState, 'idle', 'a hung lookup stops being reported')
    assert.ok(updates > before, 'a client that saw discovering is told to read again')

    // The late answer of the latest round still settles the file.
    await until(() => flushes.length >= 2)
    for (const resolve of flushes) resolve(true)
    const settled = await until(async () => {
      const r = await row(viewer, id)
      return r.swarmState === 'settled' && r
    })
    assert.ok(settled, 'the answer that came late settles the file')
    assert.equal(settled.seeders, 1)
  }
)
