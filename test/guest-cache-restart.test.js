// A guest store has no channel log, so its list of saved copies is the only evidence of what it keeps. A list that
// reads as empty is a known answer there; an empty list beside a backup that names a copy is not.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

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
  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const original = folder()
  const guest = { guest: true, worklet: true, sources }
  const first = await start({ ...guest, storage: original, bootstrap: testnet.bootstrap })
  const entry = await until(async () => (await first.search('imdb:tt0000001'))[0], 'the entry')
  const { blobs, blob } = await first.findEntry(entry.key)
  const core = await first.blobCore(blobs)
  await core.download({ start: 0, end: blob.blockLength }).done()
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

  for (const [what, run] of Object.entries(clean)) {
    await t.test(`${what} frees the streamed film`, async () => {
      // Not read before the cleanup: the ceiling keeps the film that was opened last. The cases below, on copies of the
      // same store, prove that its blocks are there.
      const node = await restart()
      await run(node)
      assert.equal(await heldBlocks(node, blobs), 0)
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
