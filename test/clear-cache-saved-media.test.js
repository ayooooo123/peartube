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
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { openReceiverStorage } from '../src/cast.js'
import { readJsonState } from '../src/state-file.js'
import { createAcquirer } from '../src/acquire.js'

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
        await run(phone)
        const left = {}
        const files = { streamed, copied, unlisted, unfinished, removed, published }
        for (const [name, op] of Object.entries(files)) {
          left[name] = await heldBlocks(phone, op.blobs)
        }
        await phone.close()
        phone = null
        assert.deepEqual(left, {
          streamed: 0,
          copied: 3,
          unlisted: 0,
          unfinished: 3,
          removed: 0,
          published: 3
        })
        assert.ok(JSON.parse(readFileSync(join(storage, LIST), 'utf8')).includes(copied.blobs))
      })
    }
  }

  // A damaged list may never authorise a cleanup. Five shapes, each leaving the copies listed somewhere on disk,
  // on both paths: the saved copies survive all of them.
  const damaged = {
    'a missing primary': (storage) => rmSync(join(storage, LIST), { force: true }),
    'both copies missing': (storage) => {
      rmSync(join(storage, LIST), { force: true })
      rmSync(join(storage, `${LIST}.bak`), { force: true })
    },
    'a stale backup': (storage) => {
      rmSync(join(storage, LIST), { force: true })
      writeFileSync(join(storage, `${LIST}.bak`), JSON.stringify([]))
    },
    'a valid empty list beside a backup that names copies': (storage) =>
      writeFileSync(join(storage, LIST), JSON.stringify([])),
    'a wrong-type entry while the copies are listed': (storage) =>
      writeFileSync(join(storage, LIST), JSON.stringify({ 0: copied.blobs }))
  }
  for (const [name, damage] of Object.entries(damaged)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} with ${name} keeps every saved copy`, async () => {
        const storage = folder()
        cpSync(original, storage, { recursive: true })
        damage(storage)
        phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
        await run(phone)
        for (const op of [copied, unfinished, published]) {
          assert.equal(
            await heldBlocks(phone, op.blobs),
            3,
            `${name}: a saved copy survived ${what}`
          )
        }
        await phone.close()
        phone = null
      })
    }
  }

  // The device moved to another channel, and the log of the first one lost its channel name. That log still lists the
  // saved copy, so the rebuilt list would miss it.
  for (const [what, run] of Object.entries(clean)) {
    await t.test(`${what} deletes nothing when a former log lost its channel name`, async () => {
      const storage = folder()
      cpSync(original, storage, { recursive: true })
      const former = await createNode({ storage, bootstrap: [], worklet: true, sources })
      const log = former.store.get({ key: Buffer.from(former.status().channel, 'hex') })
      await log.ready()
      await log.setUserData('referrer', null)
      assert.equal(await log.getUserData('referrer'), null)
      await log.close()
      await former.close()
      for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
      phone = await createNode({
        storage,
        bootstrap: [],
        worklet: true,
        sources,
        tracker: OTHER,
        join: true
      })
      await Promise.resolve(run(phone)).catch((err) => assert.match(err.message, /deleted nothing/))
      for (const op of [streamed, copied, unfinished, published]) {
        assert.equal(await heldBlocks(phone, op.blobs), 3)
      }
      await phone.close()
      phone = null
    })
  }

  for (const reason of ['cancel', 'failure', 'remove']) {
    await t.test(`shared copy survives ${reason} until its last reference goes`, async () => {
      const storage = folder()
      cpSync(original, storage, { recursive: true })
      phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
      const id = 'imdb:tt0000020'
      if (reason === 'remove') {
        await phone.append({ ...copied, id, title: 'Second entry' })
        await phone.remove((await find(id)).key)
      } else {
        let released
        const acquirer = createAcquirer(
          {
            keepCopy(hex, on) {
              const result = phone.keepCopy(hex, on)
              // An earlier job of this folder can fail first and release another film.
              if (on === false && hex === copied.blobs) released = result
              return result
            },
            async warm() {
              throw new Error('copy failed')
            }
          },
          join(storage, 'jobs.json'),
          { concurrency: reason === 'cancel' ? 0 : 1, maxAttempts: 1 }
        )
        try {
          const job = acquirer.add({
            id,
            title: 'Second entry',
            source: { url: 'https://example.invalid/film' },
            existing: copied
          })
          if (reason === 'cancel') acquirer.cancel(job.jobId)
          await until(() => released && true, 'release attempt')
          await released
        } finally {
          await acquirer.close()
        }
      }
      await phone.clearCache(null)
      assert.equal(await heldBlocks(phone, copied.blobs), 3)
      const own = (await phone.search(copied.id)).find((entry) => entry.local !== false)
      await phone.remove(own.key)
      await phone.clearCache(null)
      assert.equal(await heldBlocks(phone, copied.blobs), 0)
      await phone.close()
      phone = null
    })
  }

  function lostList() {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
    return storage
  }

  async function blocked(storage) {
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    await assert.rejects(phone.clearCache(null), /deleted nothing/)
    phone.setCacheMaxBytes(1)
    assert.equal((await phone.enforceCacheCeiling()).evicted, 0)
    for (const op of [streamed, copied, unfinished, published]) {
      assert.equal(await heldBlocks(phone, op.blobs), 3)
    }
    await phone.close()
    phone = null
  }

  await t.test('a quarantined queue blocks cleanup across a clean replacement', async () => {
    const storage = lostList()
    const file = join(storage, 'jobs.json')
    writeFileSync(file, readFileSync(file, 'utf8').slice(0, -1))
    assert.throws(() => readJsonState(file), { code: 'STATE_FILE_CORRUPT' })
    assert.ok(!existsSync(file))
    await blocked(storage)
    const next = folder()
    cpSync(storage, next, { recursive: true })
    writeFileSync(join(next, 'jobs.json'), '[]')
    await blocked(next)
  })

  await t.test('an invalid job record blocks cleanup', async () => {
    const storage = lostList()
    writeFileSync(join(storage, 'jobs.json'), '[null]')
    await blocked(storage)
  })

  for (const [what, run] of Object.entries(clean)) {
    await t.test(`${what} keeps a save completed during the scan`, async (t) => {
      const storage = lostList()
      const file = join(storage, 'jobs.json')
      phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
      const read = Hypercore.prototype.getUserData
      let finished = false
      t.mock.method(Hypercore.prototype, 'getUserData', function (name) {
        if (name === 'referrer' && !finished) {
          const jobs = JSON.parse(readFileSync(file, 'utf8'))
          assert.equal(jobs[0].status, 'announcing')
          Object.assign(jobs[0], { status: 'done', announcedVerified: true, announce: unfinished })
          writeFileSync(file, JSON.stringify(jobs))
          finished = true
        }
        return read.call(this, name)
      })
      await run(phone)
      t.mock.restoreAll()
      assert.ok(finished)
      assert.equal(await heldBlocks(phone, unfinished.blobs), 3)
      assert.equal(await heldBlocks(phone, streamed.blobs), 0)
      await phone.close()
      phone = null
    })
  }

  await t.test(
    'low disk receiver startup preserves saved files and reclaims only cache',
    async (t) => {
      const storage = folder()
      cpSync(original, storage, { recursive: true })
      const peer = join(storage, 'peer-old')
      mkdirSync(peer, { recursive: true })
      writeFileSync(join(peer, 'saved'), 'kept')
      t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }))
      syncBuiltinESMExports()
      try {
        openReceiverStorage(storage)
        assert.ok(existsSync(join(peer, 'saved')), 'receiver startup removed the saved peer folder')
        assert.equal(readFileSync(join(peer, 'saved'), 'utf8'), 'kept')
        phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
        await phone.enforceCacheCeiling()
        assert.equal(await heldBlocks(phone, copied.blobs), 3)
        assert.equal(await heldBlocks(phone, published.blobs), 3)
        assert.equal(await heldBlocks(phone, streamed.blobs), 0)
        assert.equal(phone.cacheRoomBytes(), 0)
        await phone.close()
        phone = null
        writeFileSync(join(storage, 'storage-format.json'), '{"format":2}')
        assert.throws(() => openReceiverStorage(storage), { code: 'STORAGE_FORMAT_TOO_NEW' })
      } finally {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      }
    }
  )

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

  await t.test('a list that cannot be written does not stop cleanup or lose a save', async () => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    rmSync(join(storage, LIST), { force: true })
    mkdirSync(join(storage, LIST))
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    phone.setCacheMaxBytes(1)
    await phone.enforceCacheCeiling()
    await phone.clearCache(null)
    assert.equal(await heldBlocks(phone, streamed.blobs), 0)
    for (const op of [copied, unfinished, published]) {
      assert.equal(await heldBlocks(phone, op.blobs), 3)
    }
    await phone.close()
    phone = null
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
