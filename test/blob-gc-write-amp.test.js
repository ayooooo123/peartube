// The Pi TV receiver wrote ~10 MB/s to its SD card while a cast downloaded 1.6 MB/s: every automatic compaction
// copied the live blobs of the oldest quarter of `.blob` files into new ones (11.8 GB in 2.7 h), with no garbage to
// reclaim. App worklets copy no blobs in compactions, and free partly dead files in one bounded pass instead.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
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

// Makes the blob garbage pass due: half the blob bytes are garbage. `passes` counts the full-database blob copies
// started, and a copy waits on `hold` when set; `cheap` counts every other compaction.
function dueBlobPass(t) {
  const RocksDB = createRequire(import.meta.url)('rocksdb-native')
  const getProperty = RocksDB.prototype.getProperty
  t.mock.method(RocksDB.prototype, 'getProperty', function (name) {
    if (name === 'rocksdb.live-blob-file-size' || name === 'rocksdb.live-blob-file-garbage-size')
      return Promise.resolve('1048576')
    return getProperty.call(this, name)
  })
  const compactRange = RocksDB.prototype.compactRange
  const counts = { passes: 0, cheap: 0, hold: null }
  t.mock.method(RocksDB.prototype, 'compactRange', async function (...args) {
    if (args.length === 1 && args[0]?.blobGarbageCollectionPolicy === 1) {
      counts.passes++
      // Held as a RocksDB call in flight, as the copy's native job is: a suspend waits for those.
      await this._state._runWithIO(() => counts.hold)
    } else counts.cheap++
    return compactRange.apply(this, args)
  })
  return counts
}

// A sender is ready to cast a film to a TV receiver node linked to its account, whose blob garbage pass is due
// (`dueBlobPass`).
// `lowDisk()` makes the TV's disk report almost no free space.
async function workletTv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-cast-'))
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const tvNode = await createNode({
    storage: join(dir, 'tv'),
    bootstrap: testnet.bootstrap,
    worklet: true,
    suspendable: false,
    tracker: (await sender.identity()).channel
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
    fs.statfsSync = statfsSync
    syncBuiltinESMExports()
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

  const counts = dueBlobPass(t)

  const statfsSync = fs.statfsSync
  const lowDisk = () => {
    fs.statfsSync = (path) => ({ ...statfsSync(path), bavail: 1, bsize: 4096 })
    syncBuiltinESMExports()
  }
  async function play() {
    await cast.castPlay({ receiverId: paired.id, key: published.key })
    assert.ok(load?.streamUrl, 'the TV was sent the HTTP route')
    return load
  }
  return { tvNode, counts, lowDisk, play }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// The TV's own player reads a cast over the receiver's HTTP route, which neither the blob server nor the media
// sessions see. The pass copies every live blob, so run during a cast it competed with the film for the SD card.
test('the blob garbage pass waits while a cast is read over HTTP', async (t) => {
  const { tvNode, counts, play } = await workletTv(t)
  const load = await play()
  const res = await new Promise((resolve, reject) => {
    request(load.streamUrl, resolve).once('error', reject).end()
  })
  assert.equal(res.statusCode, 200)
  await new Promise((resolve) => res.once('data', resolve))
  res.pause()
  await tvNode.gcStorage({ full: false })
  await tvNode.reclaimBlobGarbage?.()
  assert.equal(counts.passes, 0, 'no pass while the cast is being read')

  res.destroy()
  const end = Date.now() + 5_000
  while (counts.passes === 0 && Date.now() < end) {
    await sleep(100)
    await tvNode.reclaimBlobGarbage?.()
  }
  assert.equal(counts.passes, 1, 'the pass runs once the read has closed')
})

// A cast on a nearly full disk clears the cache before the TV opens the film, and the sender gives the TV 20 s. The
// clear frees wholly dead blob files; copying the live ones would take minutes on an SD card, so it waits.
test('a cast that starts on a nearly full disk does not wait for the blob garbage pass', async (t) => {
  const { counts, lowDisk, play } = await workletTv(t)
  lowDisk()
  await play()
  assert.ok(counts.cheap > 0, 'the low-disk clear compacted what it cleared')
  assert.equal(counts.passes, 0, 'the clear left the blob copy for later')
})

// RocksDB runs the copy as one job of minutes on an SD card. A cast that starts on a nearly full disk meanwhile must
// not wait for it behind the clear's own compaction.
test('a cast that starts on a nearly full disk does not wait for a blob copy already running', async (t) => {
  const { tvNode, counts, lowDisk, play } = await workletTv(t)
  let release = null
  counts.hold = new Promise((resolve) => {
    release = resolve
  })
  try {
    // A clear asks for the copy, which starts after a quiet minute.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await tvNode.gcStorage({ full: false })
    t.mock.timers.tick(60_000)
    t.mock.timers.reset()
    for (const end = Date.now() + 5_000; counts.passes === 0 && Date.now() < end;) await sleep(50)
    assert.equal(counts.passes, 1, 'the copy is running')

    lowDisk()
    const playing = play().then(() => 'opened')
    playing.catch(() => {})
    const outcome = await Promise.race([playing, sleep(8_000).then(() => 'waited')])
    assert.equal(outcome, 'opened', 'the TV opened the film while the copy ran')
  } finally {
    release()
  }
})

// iOS gives a suspending app 5 s, and the node's suspend waits for every RocksDB call in flight; the copy is one call
// of minutes on a big library. A phone's node never starts it.
test('a phone node suspends within the 5 s budget when the blob garbage pass is due', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-phone-'))
  const phone = await createNode({ storage: dir, bootstrap: [], worklet: true })
  t.after(async () => {
    await phone.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const counts = dueBlobPass(t)
  let release = null
  counts.hold = new Promise((resolve) => {
    release = resolve
  })
  try {
    await phone.gcStorage({ full: false })
    // As the quiet-minute timer does.
    phone.reclaimBlobGarbage?.()
    await sleep(500)
    const outcome = await Promise.race([
      phone.suspend().then(() => 'suspended'),
      sleep(5_000).then(() => 'waited')
    ])
    assert.equal(outcome, 'suspended', 'the suspend finished inside the budget')
    assert.equal(counts.passes, 0, 'the phone started no copy')
  } finally {
    release()
  }
})

// Linking a guest or standalone TV reopens its node, and the reopen waits for a running copy: past the TV's 60 s link
// deadline. So those TVs never copy, and pairing never waits on a copy.
test('a guest or standalone TV never starts a blob copy, so linking it never waits for one', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-unlinked-'))
  const guest = await createNode({
    storage: join(dir, 'guest'),
    bootstrap: [],
    worklet: true,
    suspendable: false,
    guest: true
  })
  const standalone = await createNode({
    storage: join(dir, 'standalone'),
    bootstrap: [],
    worklet: true,
    suspendable: false
  })
  t.after(async () => {
    await Promise.all([guest.close(), standalone.close()])
    rmSync(dir, { recursive: true, force: true })
  })
  const counts = dueBlobPass(t)
  await guest.reclaimBlobGarbage()
  await standalone.reclaimBlobGarbage()
  assert.equal(counts.passes, 0)
})

test('a linked TV starts no blob copy while it adds a device, and copies again once the pairing ends', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-linked-'))
  const tv = await createNode({
    storage: dir,
    bootstrap: [],
    worklet: true,
    suspendable: false,
    tracker: randomBytes(32).toString('hex')
  })
  t.after(async () => {
    await tv.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const counts = dueBlobPass(t)
  tv.pairStart({ deviceName: 'TV' })
  await tv.reclaimBlobGarbage()
  assert.equal(counts.passes, 0, 'no copy starts while the TV pairs')
  tv.pairCancel('cancelled')
  tv.pairStart({ deviceName: 'TV' })
  await tv.reclaimBlobGarbage()
  assert.equal(counts.passes, 0, 'no copy starts after a cancel and a new start')
  tv.pairCancel('cancelled')
  await tv.reclaimBlobGarbage()
  assert.equal(counts.passes, 1, 'the copy runs once no pairing is active')
})

// A guest or standalone TV never copies, so its cleared blocks stay on disk until every block in their file is
// cleared: they count against the cache budget, and evicting the oldest film clears its files.
test('a guest TV counts uncopied blob garbage against its cache budget and evicts the oldest film', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-blob-gc-budget-'))
  const pub = await createNode({ storage: join(dir, 'pub'), bootstrap: [] })
  const tv = await createNode({
    storage: join(dir, 'tv'),
    bootstrap: [],
    worklet: true,
    suspendable: false,
    guest: true
  })
  t.after(async () => {
    await Promise.all([tv.close(), pub.close()])
    rmSync(dir, { recursive: true, force: true })
  })
  const upstream = pub.store.replicate(true, { keepAlive: false })
  upstream.pipe(tv.store.replicate(false, { keepAlive: false })).pipe(upstream)
  const films = []
  for (let i = 0; i < 2; i++) {
    const { blobs } = await pub.put(
      { id: `imdb:tt920000${i + 1}`, title: `Garbage Budget ${i + 1}` },
      Readable.from([randomBytes(1536 * 1024)])
    )
    const core = await tv.blobCore(blobs)
    await core.update({ wait: true })
    await core.download({ start: 0, end: core.length }).done()
    films.push(core)
  }
  tv.setCacheMaxBytes(4 * 1024 * 1024)
  const RocksDB = createRequire(import.meta.url)('rocksdb-native')
  const getProperty = RocksDB.prototype.getProperty
  t.mock.method(RocksDB.prototype, 'getProperty', function (name) {
    if (name === 'rocksdb.live-blob-file-garbage-size')
      return Promise.resolve(String(2 * 1024 * 1024))
    return getProperty.call(this, name)
  })
  await tv.enforceCacheCeiling()
  assert.equal(await films[0].count(0, films[0].length), 0, 'the oldest film is evicted')
  assert.ok((await films[1].count(0, films[1].length)) > 0, 'the newest film stays')
})
