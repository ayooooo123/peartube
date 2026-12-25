import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import Hypercore from 'hypercore'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

// Cleanup frees what streaming left behind. It never deletes media this device published or saved, also when the
// list of saved copies (kept-copies.json) is damaged or gone.
// A file is a saved one only when this device's channel or a save in jobs.json names it: a film streamed to its end
// is whole too, and must not stay on the disk for ever.
const BYTES = 3 * BLOB_BLOCK_SIZE
const LIST = 'kept-copies.json'

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function heldBlocks(node, blobs) {
  const core = await node.blobCore(blobs)
  return core.count(0, core.length)
}

test('cleanup keeps saved copies when their list is lost', async (t) => {
  const dirs = []
  const folder = () => {
    dirs.push(mkdtempSync(join(tmpdir(), 'peartube-saved-media-')))
    return dirs.at(-1)
  }
  let testnet = await createTestnet(3)
  let publisher = null
  let phone = null
  t.after(async () => {
    await phone?.close()
    await publisher?.close()
    await testnet?.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  publisher = await createNode({ storage: folder(), bootstrap: testnet.bootstrap })
  for (const n of [1, 2, 3, 5, 6]) {
    await publisher.publish(
      { id: `imdb:tt000000${n}`, title: `Sample ${n}` },
      Readable.from([randomBytes(BYTES)])
    )
  }
  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const original = folder()
  phone = await createNode({
    storage: original,
    bootstrap: testnet.bootstrap,
    worklet: true,
    sources
  })
  const find = (id) => until(async () => (await phone.search(id))[0], id)
  const fetchWhole = async (id) => {
    const op = await phone.findEntry((await find(id)).key)
    const core = await phone.blobCore(op.blobs)
    await core.download({ start: 0, end: op.blob.blockLength }).done()
    return op
  }
  const streamed = await fetchWhole('imdb:tt0000001')
  const copied = await fetchWhole('imdb:tt0000002')
  const unlisted = await fetchWhole('imdb:tt0000003')
  const unfinished = await fetchWhole('imdb:tt0000005')
  const removed = await fetchWhole('imdb:tt0000006')

  // A save that found the file on another device keeps that copy (src/acquire-copy.js), then lists it as its own.
  await phone.keepCopy(copied.blobs)
  await phone.append(copied)
  await phone.publish(
    { id: 'imdb:tt0000004', title: 'Published here' },
    Readable.from([randomBytes(BYTES)])
  )
  const published = await phone.findEntry((await find('imdb:tt0000004')).key)

  await phone.keepCopy(removed.blobs)
  await phone.append(removed)
  await phone.remove((await phone.search('imdb:tt0000006')).find((e) => e.local !== false).key)

  // One save was cut off before its entry was written. The other one's entry was removed from the library again.
  writeFileSync(
    join(original, 'jobs.json'),
    JSON.stringify([
      { jobId: 'a', status: 'announcing', existing: unfinished, announce: null },
      { jobId: 'b', status: 'done', announcedVerified: true, existing: removed, announce: removed }
    ])
  )

  // The publisher no longer lists the third file: a film from a channel the user left looks the same.
  const [gone] = await publisher.search('imdb:tt0000003')
  await publisher.remove(gone.key)
  await until(async () => (await phone.search('imdb:tt0000003')).length === 0, 'the removal')

  await phone.close()
  phone = null
  await publisher.close()
  publisher = null
  await testnet.destroy()
  testnet = null

  const lose = {
    'a missing list': (dir) => rmSync(join(dir, LIST), { force: true }),
    'an empty list': (dir) => writeFileSync(join(dir, LIST), ''),
    'a truncated list': (dir) => writeFileSync(join(dir, LIST), `["${copied.blobs.slice(0, 30)}`)
  }
  const clean = {
    'Clear Cache': (node) => node.clearCache(null),
    'automatic cleanup': (node) => {
      node.setCacheMaxBytes(1)
      return node.enforceCacheCeiling()
    }
  }
  // The own channel cannot be read whole in these. What the phone saved must be known all the same.
  const OTHER = 'c'.repeat(64)
  const states = {
    'a locked vault': async (storage) => {
      const node = await createNode({ storage, bootstrap: [], worklet: true, sources })
      node.setupVault({ passphrase: 'correct horse battery', iterations: 10_000 })
      await node.close()
      return {}
    },
    'a new channel that has not loaded': () => ({ tracker: OTHER, join: true }),
    'an account move that was cut off': async (storage) => {
      const opts = { tracker: OTHER, join: true }
      const node = await createNode({ storage, bootstrap: [], worklet: true, sources, ...opts })
      const move = node.migrateLocalLibrary().catch(() => {})
      await node.close()
      await move
      return opts
    }
  }
  for (const [state, enter] of Object.entries(states)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} with a missing list and ${state}`, async () => {
        const storage = folder()
        cpSync(original, storage, { recursive: true })
        const opts = await enter(storage)
        for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
        phone = await createNode({ storage, bootstrap: [], worklet: true, sources, ...opts })
        assert.equal(phone.vaultStatus().locked, state === 'a locked vault')
        await run(phone)
        const left = {}
        for (const [name, op] of Object.entries({ streamed, copied, unfinished, published })) {
          left[name] = await heldBlocks(phone, op.blobs)
        }
        await phone.close()
        phone = null
        assert.deepEqual(left, { streamed: 0, copied: 3, unfinished: 3, published: 3 })
      })
    }
  }
  for (const [how, damage] of Object.entries(lose)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} with ${how}`, async () => {
        const storage = folder()
        cpSync(original, storage, { recursive: true })
        damage(storage)
        rmSync(join(storage, `${LIST}.bak`), { force: true })
        phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
        // A damaged list stays lost, and cleanup deletes nothing. A missing one without a trace is a first update.
        const lost = how !== 'a missing list'
        if (lost && what === 'Clear Cache')
          await assert.rejects(run(phone), /does not free space on this device/)
        else await run(phone)
        const left = {}
        const files = { streamed, copied, unlisted, unfinished, removed, published }
        for (const [name, op] of Object.entries(files)) {
          left[name] = await heldBlocks(phone, op.blobs)
        }
        await phone.close()
        phone = null
        assert.deepEqual(left, {
          streamed: lost ? 3 : 0,
          copied: 3,
          unlisted: lost ? 3 : 0,
          unfinished: 3,
          removed: lost ? 3 : 0,
          published: 3
        })
        const names = join(storage, lost ? `${LIST}.bak` : LIST)
        assert.ok(JSON.parse(readFileSync(names, 'utf8')).includes(copied.blobs))
      })
    }
  }

  await t.test('the first cleanup pass makes a missing list, also under the limit', async () => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    rmSync(join(storage, LIST), { force: true })
    rmSync(join(storage, `${LIST}.bak`), { force: true })
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    phone.setCacheMaxBytes(1024 ** 4)
    assert.equal((await phone.enforceCacheCeiling()).evicted, 0)
    await phone.close()
    phone = null
    assert.ok(existsSync(join(storage, LIST)), 'the list is written again')
    assert.deepEqual(
      JSON.parse(readFileSync(join(storage, LIST), 'utf8')).sort(),
      [copied.blobs, unfinished.blobs].sort()
    )
  })

  await t.test(
    'a list that cannot be read or replaced stops cleanup and loses no save',
    async () => {
      const storage = folder()
      cpSync(original, storage, { recursive: true })
      rmSync(join(storage, LIST), { force: true })
      mkdirSync(join(storage, LIST))
      phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
      phone.setCacheMaxBytes(1)
      assert.equal((await phone.enforceCacheCeiling()).evicted, 0)
      await assert.rejects(phone.clearCache(null), /does not free space on this device/)
      for (const op of [streamed, copied, unfinished, published]) {
        assert.equal(await heldBlocks(phone, op.blobs), 3)
      }
      await phone.close()
      phone = null
    }
  )

  await t.test('a copy removed while the list is rebuilt stays removed', async (t) => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    const read = Hypercore.prototype.getUserData
    let reads = 0
    let release
    const gate = new Promise((resolve) => (release = resolve))
    t.mock.method(Hypercore.prototype, 'getUserData', async function (name) {
      if (name === 'referrer') {
        reads++
        await gate
      }
      return read.call(this, name)
    })
    const rebuild = phone.keepCopy(unfinished.blobs, true)
    await until(() => reads > 0, 'the rebuild')
    const removal = phone.keepCopy(copied.blobs, false)
    release()
    await Promise.all([rebuild, removal])
    t.mock.restoreAll()
    await phone.close()
    phone = null
    assert.ok(existsSync(join(storage, LIST)), 'the rebuild writes the list')
    assert.deepEqual(JSON.parse(readFileSync(join(storage, LIST), 'utf8')), [unfinished.blobs])
  })

  await t.test('one failed read of the log does not keep cleanup off after a save', async (t) => {
    const unread = (t) => {
      const read = Hypercore.prototype.getUserData
      t.mock.method(Hypercore.prototype, 'getUserData', function (name) {
        if (name === 'referrer') return Promise.reject(new Error('damaged'))
        return read.call(this, name)
      })
    }
    for (const good of ['the same run', 'the next start', 'the third start']) {
      const storage = folder()
      cpSync(original, storage, { recursive: true })
      for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
      const start = () => createNode({ storage, bootstrap: [], worklet: true, sources })
      phone = await start()
      unread(t)
      await phone.keepCopy(streamed.blobs, true)
      if (good !== 'the same run') {
        t.mock.restoreAll()
        await phone.close()
        phone = await start()
      }
      if (good === 'the third start') {
        unread(t)
        await assert.rejects(phone.clearCache(null), /Try again in a minute/)
        for (const op of [streamed, copied, unfinished, published])
          assert.equal(await heldBlocks(phone, op.blobs), 3, 'nothing goes while the log is unread')
        t.mock.restoreAll()
        await phone.close()
        phone = await start()
      }
      t.mock.restoreAll()
      assert.ok((await phone.clearCache(null)).clearedBytes > 0, `${good}: streamed media goes`)
      for (const op of [streamed, copied, unfinished, published])
        assert.equal(await heldBlocks(phone, op.blobs), 3, `${good}: ${op.title}`)
      await phone.close()
      phone = null
    }
  })

  await t.test('a log this device cannot read stops both cleanups and says so', async (t) => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    const read = Hypercore.prototype.getUserData
    t.mock.method(Hypercore.prototype, 'getUserData', function (name) {
      if (name === 'referrer') return Promise.reject(new Error('damaged'))
      return read.call(this, name)
    })
    await assert.rejects(phone.clearCache(null), /deleted nothing/)
    phone.setCacheMaxBytes(1)
    assert.equal((await phone.enforceCacheCeiling()).evicted, 0)
    t.mock.restoreAll()
    assert.equal(await heldBlocks(phone, copied.blobs), 3)
    assert.equal(await heldBlocks(phone, streamed.blobs), 3)
  })
})
