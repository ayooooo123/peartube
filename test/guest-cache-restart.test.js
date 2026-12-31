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
import Hyperbee from 'hyperbee2'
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
  const oldLog = async (node, space, ops = () => [saved], channel = null) => {
    const log = new Autobee(node.store.namespace(space), null, {
      apply: async () => {}
    })
    await log.ready()
    for (const op of ops(log.local.key.toString('hex')))
      await log.append(Buffer.from(typeof op === 'string' ? op : JSON.stringify(op)))
    if (channel) await log.local.setUserData('referrer', channel)
    await log.close()
  }
  // 0.4.42 had no rule for `epoch`, `claim` and `wrappedKey`. Today's decoder refuses these values.
  const refused = { ...saved, epoch: 0 }
  const remove = (writer, id = saved.id) => ({
    type: 'remove',
    key: `${id}/${writer}/${saved.blobs}:${saved.blob.blockOffset}`
  })
  // What a relay writes when it mirrors metadata by itself: a channel of its own with binary entries.
  const metadata = async (node) => {
    const { key } = await node.meta.createChannel({ alias: 'Local Relay' })
    await node.meta.putDetail(key, { id: 'imdb:tt0000001', synopsis: 'Streamed' })
    const art = await node.meta.putArt(key, randomBytes(64), { width: 2, height: 3 })
    assert.ok(art.hash)
  }
  const written = {
    'a metadata channel': metadata,
    'a guest log beside a metadata channel': async (node) => {
      await metadata(node)
      await node.append(saved)
    },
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
    'the old library beside a remove of its entry in a log': async (node) => {
      const options = { writable: true, autoUpdate: false }
      const bee = new Hyperbee(node.store.namespace('channel'), options)
      await bee.ready()
      const write = bee.write()
      const key = `entry/${saved.id}/${saved.blobs}:${saved.blob.blockOffset}`
      write.tryPut(Buffer.from(key), Buffer.from(JSON.stringify(saved)))
      await write.flush()
      await bee.close()
      await oldLog(node, 'tracker', () => [{ type: 'remove', key: `bee/${saved.blobs}` }])
    },
    'an unknown log': (node) => oldLog(node, 'other'),
    'an old log with epoch 0': (node) => oldLog(node, 'tracker', () => [refused]),
    'an old log with an odd claim and key': (node) =>
      oldLog(node, 'tracker', () => [{ ...saved, claim: 'x', wrappedKey: 'x' }]),
    'a channel log with epoch 0': (node) =>
      oldLog(node, 'former', () => [refused], Buffer.alloc(32, 9)),
    'an old log with a remove that no channel applies': (node) =>
      oldLog(node, 'tracker', (writer) => [saved, { ...remove(writer), claim: 'x' }]),
    'an old log with an id that is no text': (node) =>
      oldLog(node, 'tracker', (writer) => [{ ...saved, id: 1 }, remove(writer, 1)]),
    'an old log with epoch 0 and a later remove': (node) =>
      oldLog(node, 'tracker', (writer) => [refused, remove(writer)]),
    'an announcement without a file name': (node) =>
      oldLog(node, 'tracker', () => [{ ...saved, blobs: saved.blobs.slice(1) }]),
    'an announcement with a list as file name': (node) =>
      oldLog(node, 'tracker', () => [{ ...saved, blobs: [saved.blobs] }]),
    'a log value that cannot be read': (node) => oldLog(node, 'tracker', () => ['{']),
    'a log value that is neither JSON nor metadata': (node) =>
      oldLog(node, 'tracker', () => ['\u0002\u0001'])
  }
  const stops = new Set([
    'an unknown log',
    'an announcement without a file name',
    'an announcement with a list as file name',
    'a log value that cannot be read',
    'a log value that is neither JSON nor metadata'
  ])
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
        const unknownLog = stops.has(log)
        const gone = log === 'a metadata channel' || log.endsWith('a later remove')
        const does = unknownLog
          ? 'deletes nothing beside'
          : gone
            ? 'frees both films beside'
            : 'keeps the copy named in'
        await t.test(`${what} of ${who} ${does} ${log}`, async () => {
          const storage = folder()
          cpSync(folderOf, storage, { recursive: true })
          const node = await start({ ...opts, storage, bootstrap: [] })
          const said = await Promise.resolve(run(node)).then(
            () => '',
            (err) => err.message
          )
          assert.equal(await heldBlocks(node, shared.blobs), gone ? 0 : BLOCKS, 'the saved copy')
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
