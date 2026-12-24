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
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

// Cleanup frees what streaming left behind. It never deletes media this device published or saved, also when the
// list of saved copies (kept-copies.json) is damaged or gone.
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
  for (const n of [1, 2, 3]) {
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

  // A save that found the file on another device keeps that copy (src/acquire-copy.js), then lists it as its own.
  await phone.keepCopy(copied.blobs)
  await phone.append(copied)
  await phone.publish(
    { id: 'imdb:tt0000004', title: 'Published here' },
    Readable.from([randomBytes(BYTES)])
  )
  const published = await phone.findEntry((await find('imdb:tt0000004')).key)

  // The publisher no longer lists the third file, so nothing says why the phone holds it.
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
        for (const [name, op] of Object.entries({ streamed, copied, unlisted, published })) {
          left[name] = await heldBlocks(phone, op.blobs)
        }
        await phone.close()
        phone = null
        assert.deepEqual(left, { streamed: 0, copied: 3, unlisted: 3, published: 3 })
        assert.ok(JSON.parse(readFileSync(join(storage, LIST), 'utf8')).includes(copied.blobs))
      })
    }
  }

  // Else every film streamed until the first eviction would look like a saved one.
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
      [copied.blobs, unlisted.blobs].sort()
    )
  })

  await t.test('a list that cannot be read or replaced stops both cleanups', async () => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    rmSync(join(storage, LIST), { force: true })
    mkdirSync(join(storage, LIST))
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    await assert.rejects(phone.clearCache(null), /deleted nothing/)
    const [entry] = await phone.search('imdb:tt0000001')
    await assert.rejects(phone.clearCache(entry.key), /deleted nothing/)
    phone.setCacheMaxBytes(1)
    assert.equal((await phone.enforceCacheCeiling()).evicted, 0)
    for (const op of [streamed, copied, unlisted, published]) {
      assert.equal(await heldBlocks(phone, op.blobs), 3)
    }
  })
})
