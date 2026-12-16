// The Pi TV receiver wrote ~10 MB/s to its SD card while a cast downloaded 1.6 MB/s: every automatic compaction
// copied the live blobs of the oldest quarter of `.blob` files into new ones (11.8 GB in 2.7 h), with no garbage to
// reclaim. App worklets copy no blobs in compactions, and free partly dead files in one bounded pass instead.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { createStorage } from '../src/node/storage.js'

const BLOCK = 8192 // over hypercore-storage's 4096-byte minBlobSize, so each block is a blob
const BATCH = 64

async function openWorkletStorage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-'))
  const ctx = { opts: { storage: dir, worklet: true }, life: { closing: false }, undo: [] }
  const storage = await createStorage(ctx)
  t.after(async () => {
    await storage.store.close().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  })
  const core = storage.store.get({ name: 'film' })
  await core.ready()
  const db = storage.coreStorage.db
  const blobFiles = () =>
    readdirSync(join(dir, 'corestore', 'db'))
      .filter((f) => f.endsWith('.blob'))
      .sort()
  const property = async (name) => Number(await db.getProperty(name))
  // One flush per batch: one `.blob` file and one L0 table each.
  async function writeBatches(n) {
    for (let i = 0; i < n; i++) {
      await core.append(Array.from({ length: BATCH }, () => Buffer.alloc(BLOCK, i + 1)))
      await db.flush()
    }
  }
  return { storage, core, db, blobFiles, property, writeBatches }
}

async function settled(property) {
  const end = Date.now() + 10_000
  while (Date.now() < end) {
    if ((await property('rocksdb.num-files-at-level0')) < 4) {
      if ((await property('rocksdb.num-running-compactions')) === 0) return
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('automatic compaction did not finish')
}

test('an automatic compaction on an app worklet copies no live blobs into new files', async (t) => {
  const { blobFiles, property, writeBatches } = await openWorkletStorage(t)
  await writeBatches(8)
  const before = blobFiles()
  assert.equal(before.length, 8)
  // Eight L0 tables pass the trigger of 4: RocksDB compacts them in the background.
  await settled(property)
  assert.ok((await property('rocksdb.num-files-at-level0')) < 4, 'the L0 tables were compacted')
  assert.deepEqual(blobFiles(), before, 'the compaction kept every blob where it was written')
})

test('a clear that leaves blob files mostly dead is reclaimed by one pass', async (t) => {
  const { storage, core, db, blobFiles, property, writeBatches } = await openWorkletStorage(t)
  await writeBatches(4)
  // Three quarters of each file's blocks are cleared, so no file is wholly dead.
  for (let i = 0; i < 4; i++) await core.clear(i * BATCH, i * BATCH + (BATCH * 3) / 4)
  // As gcStorage does before the pass: the compaction that drops cleared blocks counts their garbage.
  await db.flush()
  await db.compactRange({ blobGarbageCollectionPolicy: 2, bottommostLevelCompaction: 2 })
  const live = BLOCK * BATCH
  assert.ok((await property('rocksdb.live-blob-file-size')) > 3 * live, 'the garbage is on disk')

  await storage.reclaimBlobGarbage?.()
  assert.ok(
    (await property('rocksdb.live-blob-file-size')) < 1.5 * live,
    'only the live quarter is left on disk'
  )
  assert.equal(await property('rocksdb.live-blob-file-garbage-size'), 0)
  assert.equal((await core.get(BATCH - 1))[0], 1, 'a kept block reads back')
  assert.ok(blobFiles().length >= 1)
})

// The TV's own player reads a cast over the receiver's HTTP route, which neither the blob server nor the media
// sessions see. The pass copies every live blob, so run during a cast it competed with the film for the SD card.
test('the blob garbage pass waits while a cast is read over HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-cast-'))
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const tvNode = await createNode({
    storage: join(dir, 'tv'),
    bootstrap: testnet.bootstrap,
    worklet: true
  })
  let load = null
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode,
    onCommand: async (cmd) => {
      if (cmd.action === 'load') load = cmd
    }
  })
  const cast = createCastController({
    storage: join(dir, 'sender-cast'),
    getNode: () => sender,
    getLanHost: () => null
  })
  t.after(async () => {
    await cast.close()
    await tv.close()
    await tvNode.close()
    await sender.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  const published = await sender.publish(
    { id: 'imdb:tt0093779', title: 'Cast While Reclaiming' },
    Readable.from([randomBytes(4 * 1024 * 1024)])
  )
  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, key: published.key })
  assert.ok(load?.streamUrl, 'the TV was sent the HTTP route')

  // Half the blob bytes are garbage, so the pass is due; each forced blob-GC compaction is one pass.
  const RocksDB = createRequire(import.meta.url)('rocksdb-native')
  const getProperty = RocksDB.prototype.getProperty
  t.mock.method(RocksDB.prototype, 'getProperty', function (name) {
    if (name === 'rocksdb.live-blob-file-size' || name === 'rocksdb.live-blob-file-garbage-size')
      return Promise.resolve('1048576')
    return getProperty.call(this, name)
  })
  const compactRange = RocksDB.prototype.compactRange
  let passes = 0
  t.mock.method(RocksDB.prototype, 'compactRange', function (...args) {
    if (args.some((a) => a?.blobGarbageCollectionPolicy === 1)) passes++
    return compactRange.apply(this, args)
  })

  const res = await new Promise((resolve, reject) => {
    request(load.streamUrl, resolve).once('error', reject).end()
  })
  assert.equal(res.statusCode, 200)
  await new Promise((resolve) => res.once('data', resolve))
  res.pause()
  await tvNode.gcStorage({ full: false })
  assert.equal(passes, 0, 'no pass while the cast is being read')

  res.destroy()
  const end = Date.now() + 5_000
  while (passes === 0 && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 100))
    await tvNode.gcStorage({ full: false })
  }
  assert.equal(passes, 1, 'the pass runs once the read has closed')
})
