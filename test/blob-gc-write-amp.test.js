// The Pi TV receiver wrote ~10 MB/s to its SD card while a cast downloaded 1.6 MB/s: every automatic compaction
// copied the live blobs of the oldest quarter of `.blob` files into new ones (11.8 GB in 2.7 h), with no garbage to
// reclaim. A TV receiver copies no blobs in compactions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStorage } from '../src/node/storage.js'

const BLOCK = 8192 // over hypercore-storage's 4096-byte minBlobSize, so each block is a blob
const BATCH = 64

// As the TV receiver opens its storage (worklet/worker.js).
async function openWorkletStorage(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-'))
  const ctx = {
    opts: { storage: dir, worklet: true, suspendable: false },
    life: { closing: false },
    undo: []
  }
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

test('an automatic compaction on a TV receiver copies no live blobs into new files', async (t) => {
  const { blobFiles, property, writeBatches } = await openWorkletStorage(t)
  await writeBatches(8)
  const before = blobFiles()
  assert.equal(before.length, 8)
  // Eight L0 tables pass the trigger of 4: RocksDB compacts them in the background.
  await settled(property)
  assert.ok((await property('rocksdb.num-files-at-level0')) < 4, 'the L0 tables were compacted')
  assert.deepEqual(blobFiles(), before, 'the compaction kept every blob where it was written')
})

test('a clear of every block in a TV receiver blob file frees the file', async (t) => {
  const { core, db, blobFiles, writeBatches } = await openWorkletStorage(t)
  await writeBatches(4)
  const [first, ...rest] = blobFiles()
  await core.clear(0, BATCH)
  // As gcStorage does after a clear.
  await db.flush()
  await db.compactRange({ blobGarbageCollectionPolicy: 2, bottommostLevelCompaction: 2 })
  const after = blobFiles()
  assert.equal(after.includes(first), false, 'the dead file is gone')
  assert.deepEqual(
    rest.filter((f) => !after.includes(f)),
    [],
    'the files with live blocks stay'
  )
  assert.equal((await core.get(BATCH))[0], 2, 'a kept block reads back')
})
