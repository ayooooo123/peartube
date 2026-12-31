// A lost list of saved copies stays unknown in a guest store. A list that reads as empty is a known answer there, once
// the logs of this device name no more; an empty list beside a backup that names a copy is not.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import Autobee from 'autobee'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'

const LIST = 'kept-copies.json'
const BLOCKS = 3
const BYTES = BLOCKS * 512 * 1024

async function until(read, what) {
  const end = Date.now() + 30_000
  while (Date.now() < end) {
    const value = await read()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timed out: ${what}`)
}

async function heldBlocks(node, blobs) {
  const core = await node.blobCore(blobs)
  return core.count(0, core.length)
}

test('a guest that only streams can free its cache after a restart', async (t) => {
  const dirs = []
  const folder = () => {
    dirs.push(mkdtempSync(join(tmpdir(), 'peartube-guest-cache-')))
    return dirs.at(-1)
  }
  const open = new Set()
  const start = async (opts) => {
    const node = await createNode(opts)
    open.add(node)
    return node
  }
  const stop = async (node) => {
    open.delete(node)
    await node.close()
  }
  const testnet = await createTestnet(3)
  t.after(async () => {
    for (const node of open) await node.close()
    await testnet.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  const publisher = await start({ storage: folder(), bootstrap: testnet.bootstrap })
  await publisher.publish(
    { id: 'imdb:tt0000001', title: 'Streamed' },
    Readable.from([randomBytes(BYTES)])
  )
  const shared = await publisher.put(
    { id: 'imdb:tt0000002', title: 'First half' },
    Readable.from([randomBytes(2 * BYTES)])
  )
  await publisher.publishChannel({
    ...shared,
    size: BYTES,
    blob: { ...shared.blob, byteLength: BYTES, blockLength: BLOCKS }
  })
  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const original = folder()
  const guest = { guest: true, worklet: true, sources }
  const first = await start({ ...guest, storage: original, bootstrap: testnet.bootstrap })
  const entry = await until(async () => (await first.search('imdb:tt0000001'))[0], 'the entry')
  const { blobs, blob } = await first.findEntry(entry.key)
  const core = await first.blobCore(blobs)
  await core.download({ start: 0, end: blob.blockLength }).done()
  const partial = await first.blobCore(shared.blobs)
  await partial.download({ start: BLOCKS, end: 2 * BLOCKS }).done()
  assert.equal(partial.length, 2 * BLOCKS)
  assert.equal(await partial.count(0, BLOCKS), 0)
  await stop(first)
  await stop(publisher)
  assert.ok(existsSync(join(original, LIST)), 'a new store records that it keeps nothing')
  assert.deepEqual(JSON.parse(readFileSync(join(original, LIST), 'utf8')), [])

  const restart = (damage) => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    damage?.(storage)
    return start({ ...guest, storage, bootstrap: [] })
  }
  await t.test('a partial replica catalog cannot reclaim a saved tail to make room', async () => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    const node = await start({ ...guest, storage, bootstrap: [] })
    await node.keepCopy(shared.blobs)
    const mirror = await createMirrorHost({
      node,
      storage,
      replicate: true,
      replicateMinFreeBytes: Number.MAX_SAFE_INTEGER,
      pollIntervalMs: 0
    })
    try {
      await until(
        () =>
          mirror
            .list()
            .find((p) => p.name === 'p2p-replicate' && !p.replicating && p.skippedDiskFull),
        'disk refusal'
      )
      const core = await node.blobCore(shared.blobs)
      assert.equal(await core.count(BLOCKS, 2 * BLOCKS), BLOCKS)
    } finally {
      await mirror.close()
      await stop(node)
    }
  })

  const clean = {
    'Clear Cache': (node) => node.clearCache(null),
    'automatic cleanup': (node) => {
      node.setCacheMaxBytes(1)
      return node.enforceCacheCeiling()
    }
  }
  const unknown = {
    'names a copy': (dir) => writeFileSync(join(dir, `${LIST}.bak`), JSON.stringify([blobs])),
    'cannot be read': (dir) => writeFileSync(join(dir, `${LIST}.bak`), '{')
  }

  // Autobee names no channel on a log that it opened without a key, and both lists read as empty.
  const saved = { type: 'announce', id: 'imdb:tt0000003', title: 'Saved', ...shared }
  const oldLog = async (node, space) => {
    const log = new Autobee(node.store.namespace(space), null, {
      apply: async () => {}
    })
    await log.ready()
    await log.append(Buffer.from(JSON.stringify(saved)))
    await log.close()
  }
  const written = {
    'a guest log': (node) => node.append(saved),
    'the log of 0.4.42': (node) => oldLog(node, 'tracker'),
    'the log and the views of 0.4.37': async (node) => {
      await oldLog(node, 'tracker')
      for (const view of ['view', 'system']) {
        const core = node.store.get({ name: `autobee/${'a'.repeat(52)}/${view}` })
        await core.append(Buffer.from('x'))
        await core.close()
      }
    },
    'an unknown log': (node) => oldLog(node, 'other')
  }
  for (const [log, write] of Object.entries(written)) {
    const folderOf = folder()
    cpSync(original, folderOf, { recursive: true })
    const before = await start({ ...guest, storage: folderOf, bootstrap: [] })
    await write(before)
    await stop(before)
    for (const name of [LIST, `${LIST}.bak`]) writeFileSync(join(folderOf, name), '[]')
    for (const [who, opts] of [
      ['a guest', guest],
      ['an account', { worklet: true, sources }]
    ]) {
      for (const [what, run] of Object.entries(clean)) {
        const unknownLog = log === 'an unknown log'
        const does = unknownLog ? 'deletes nothing beside' : 'keeps the copy named in'
        await t.test(`${what} of ${who} ${does} ${log}`, async () => {
          const storage = folder()
          cpSync(folderOf, storage, { recursive: true })
          const node = await start({ ...opts, storage, bootstrap: [] })
          const said = await Promise.resolve(run(node)).then(
            () => '',
            (err) => err.message
          )
          assert.equal(await heldBlocks(node, shared.blobs), BLOCKS, 'the saved copy')
          assert.equal(await heldBlocks(node, blobs), unknownLog ? BLOCKS : 0, 'the streamed film')
          if (what === 'Clear Cache') assert.equal(/deleted nothing/.test(said), unknownLog)
          await stop(node)
        })
      }
    }
  }

  for (const [what, run] of Object.entries(clean)) {
    await t.test(`${what} refuses a missing guest list even on a shared partial core`, async () => {
      const node = await restart((dir) => {
        for (const name of [LIST, `${LIST}.bak`]) rmSync(join(dir, name), { force: true })
      })
      node.setCacheMaxBytes(1)
      await Promise.resolve(run(node)).catch((err) => assert.match(err.message, /deleted nothing/))
      const core = await node.blobCore(shared.blobs)
      assert.equal(await core.count(BLOCKS, 2 * BLOCKS), BLOCKS)
      assert.equal(await heldBlocks(node, blobs), BLOCKS)
      await assert.rejects(core.get(0, { timeout: 500 }), { status: 507 })
      assert.equal(node.cacheRoomBytes(), 0)
      assert.ok(await core.get(BLOCKS, { wait: false }))
      await stop(node)
    })
    await t.test(`${what} frees the streamed film`, async () => {
      // Not read before the cleanup: the ceiling keeps the film that was opened last. The cases below, on copies of the
      // same store, prove that its blocks are there.
      const node = await restart()
      await run(node)
      assert.equal(await heldBlocks(node, blobs), 0)
      assert.equal(await heldBlocks(node, shared.blobs), 0)
      await stop(node)
    })
    for (const [how, damage] of Object.entries(unknown)) {
      await t.test(`${what} deletes nothing when the backup ${how}`, async () => {
        const node = await restart(damage)
        await Promise.resolve(run(node)).catch((err) =>
          assert.match(err.message, /deleted nothing/)
        )
        assert.equal(await heldBlocks(node, blobs), BLOCKS)
        await stop(node)
      })
    }
  }
})
