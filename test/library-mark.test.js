// `libraryMark` tells the worker's 2 s check that a listed row may have changed. Each change here leaves every sum and
// every open core as it was.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { fastTimer } from './fast-timer.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(fn, what, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    assert.ok(Date.now() < end, `timed out: ${what}`)
    await sleep(100)
  }
}

const mark = (node) => {
  assert.equal(typeof node.libraryMark, 'function')
  return node.libraryMark()
}

// The mark once it stays the same for 1 s.
const stillMark = (node) =>
  until(async () => {
    const before = mark(node)
    await sleep(1_000)
    return mark(node) === before && before
  }, 'the network is quiet')

async function network(t) {
  const root = mkdtempSync(join(tmpdir(), 'peartube-library-mark-'))
  const testnet = await createTestnet(10)
  const nodes = []
  t.after(async () => {
    for (const node of nodes.reverse()) await node.close().catch(() => {})
    await testnet.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  return async (name) => {
    const node = await createNode({ storage: join(root, name), bootstrap: testnet.bootstrap })
    nodes.push(node)
    return node
  }
}

const publish = (node, id, bytes) => node.publish({ id, title: id }, Readable.from([bytes]))
const follow = (node, other) => node.addSource({ key: other.status().channel, kind: 'channel' })

test(
  'two kept films of one size that trade places change the mark',
  { timeout: 120_000 },
  async (t) => {
    const open = await network(t)
    const viewer = await open('viewer')
    const films = []
    for (const id of ['imdb:tt0000001', 'imdb:tt0000002']) {
      const publisher = await open(id.slice(5))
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
    const open = await network(t)
    const bytes = randomBytes(3 * 1024 * 1024 + 11)
    const viewer = await open('viewer')
    const copies = []
    for (const name of ['a', 'b', 'c']) {
      const node = await open(name)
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
