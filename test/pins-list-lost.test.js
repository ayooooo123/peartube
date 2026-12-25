// Cleanup never deletes a download (pins.json), also when the list of downloads is damaged or gone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const BLOCKS = 3
const LIST = 'pins.json'
const BACKUP = 'pins.json.bak'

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

test('cleanup keeps downloads when their list is lost', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-pins-'))
  let testnet = await createTestnet(3)
  let publisher = null
  let phone = null
  t.after(async () => {
    await phone?.close()
    await publisher?.close()
    await testnet?.destroy()
    rmSync(root, { recursive: true, force: true })
  })
  publisher = await createNode({ storage: join(root, 'publisher'), bootstrap: testnet.bootstrap })
  for (const [id, title] of [
    ['imdb:tt0000001', 'Streamed'],
    ['imdb:tt0000002', 'Downloaded']
  ]) {
    await publisher.publish({ id, title }, Readable.from([randomBytes(BLOCKS * BLOB_BLOCK_SIZE)]))
  }
  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const original = join(root, 'phone')
  phone = await createNode({
    storage: original,
    bootstrap: testnet.bootstrap,
    worklet: true,
    sources
  })
  const find = (id) => until(async () => (await phone.search(id))[0], id)
  const streamed = await phone.findEntry((await find('imdb:tt0000001')).key)
  const core = await phone.blobCore(streamed.blobs)
  await core.download({ start: 0, end: streamed.blob.blockLength }).done()
  const { key } = await find('imdb:tt0000002')
  const saved = await phone.findEntry(key)
  await phone.pin(key, true)
  await until(async () => (await heldBlocks(phone, saved.blobs)) === BLOCKS, 'the download')
  await phone.close()
  phone = null
  await publisher.close()
  publisher = null
  await testnet.destroy()
  testnet = null

  // An app that cannot open is no answer to a damaged list.
  const open = (storage) =>
    createNode({ storage, bootstrap: [], worklet: true, sources }).catch((err) =>
      assert.fail(`the app does not open: ${err.message}`)
    )
  const limit = (node) => {
    node.setCacheMaxBytes(1)
    return node.enforceCacheCeiling()
  }
  const lose = {
    'a missing list': (dir) => rmSync(join(dir, LIST)),
    'an empty file': (dir) => writeFileSync(join(dir, LIST), ''),
    'a truncated list': (dir) => writeFileSync(join(dir, LIST), `[{"key":"${key.slice(0, 9)}`)
  }
  const clean = { 'Clear Cache': (node) => node.clearCache(null), 'automatic cleanup': limit }
  let n = 0
  const copy = () => {
    const dir = join(root, `copy-${n++}`)
    cpSync(original, dir, { recursive: true })
    return dir
  }

  for (const [loss, damage] of Object.entries(lose)) {
    for (const [name, run] of Object.entries(clean)) {
      await t.test(`${loss}, ${name}: the second copy brings the download back`, async () => {
        const dir = copy()
        damage(dir)
        const node = await open(dir)
        try {
          assert.deepEqual(
            (await node.pins()).map((p) => p.key),
            [key],
            'the download is listed'
          )
          await run(node)
          assert.equal(await heldBlocks(node, saved.blobs), BLOCKS, 'the download stays')
          assert.equal(await heldBlocks(node, streamed.blobs), 0, 'the streamed film goes')
        } finally {
          await node.close()
        }
      })
    }
  }

  await t.test('no readable copy: nothing goes by itself, also after a restart', async () => {
    const dir = copy()
    writeFileSync(join(dir, LIST), '[')
    writeFileSync(join(dir, BACKUP), '[')
    for (const start of ['first', 'second']) {
      const node = await open(dir)
      try {
        await assert.rejects(node.clearCache(null), /cannot read its list of downloads/, start)
        await limit(node)
        assert.equal(await heldBlocks(node, saved.blobs), BLOCKS, `${start}: the download stays`)
        assert.equal(await heldBlocks(node, streamed.blobs), BLOCKS, `${start}: nothing goes`)
        // A download that is asked for now must not make the list read as complete.
        if (start === 'first') await node.pin(key, true)
        else assert.equal((await node.pins()).length, 1, 'the new download is listed')
      } finally {
        await node.close()
      }
    }
    const node = await open(dir)
    try {
      const [row] = await node.search('imdb:tt0000001')
      await node.clearCache(row.key)
      assert.equal(await heldBlocks(node, streamed.blobs), 0, 'a person can remove one title')
    } finally {
      await node.close()
    }
  })

  await t.test('a store from an older build gets its second copy at the first start', async () => {
    const dir = copy()
    rmSync(join(dir, BACKUP), { force: true })
    await (await open(dir)).close()
    rmSync(join(dir, LIST))
    const node = await open(dir)
    try {
      await node.clearCache(null)
      assert.equal(await heldBlocks(node, saved.blobs), BLOCKS, 'the download stays')
    } finally {
      await node.close()
    }
  })

  await t.test('a store that never had a download is not a lost one', async () => {
    const dir = copy()
    rmSync(join(dir, LIST))
    rmSync(join(dir, BACKUP), { force: true })
    const node = await open(dir)
    try {
      await node.clearCache(null)
      assert.equal(await heldBlocks(node, streamed.blobs), 0, 'cleanup works')
      assert.ok(existsSync(join(dir, LIST)), 'the empty list is written')
      assert.ok(existsSync(join(dir, BACKUP)), 'the second copy is written')
    } finally {
      await node.close()
    }
  })
})
