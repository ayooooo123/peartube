// Files that no loaded channel lists can be named and played, so that a person can decide what to do with them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const BYTES = Math.ceil(1_200_000 / BLOB_BLOCK_SIZE) * BLOB_BLOCK_SIZE

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('files that no channel lists are shown with a name if one is known, and play offline', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-unlisted-'))
  const testnet = await createTestnet(3)
  const open = []
  const start = async (opts) => {
    const node = await createNode({ worklet: true, ...opts })
    open.push(node)
    return node
  }
  t.after(async () => {
    for (const node of open) await node.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  const publisher = await start({
    storage: join(dir, 'publisher'),
    bootstrap: testnet.bootstrap,
    worklet: false
  })
  const bytes = {}
  for (const [id, title, size] of [
    ['imdb:tt0000001', 'Streamed', BYTES],
    ['imdb:tt0000002', 'Saved', 2 * BYTES],
    ['imdb:tt0000003', 'Small', BLOB_BLOCK_SIZE]
  ]) {
    bytes[title] = randomBytes(size)
    await publisher.publish({ id, title }, Readable.from([bytes[title]]))
  }

  const storage = join(dir, 'phone')
  let phone = await start({
    storage,
    bootstrap: testnet.bootstrap,
    sources: [{ key: publisher.status().channel, kind: 'channel' }]
  })
  assert.equal(typeof phone.unlistedFiles, 'function', 'the engine lists files without a channel')
  const ops = {}
  for (const [id, title] of [
    ['imdb:tt0000001', 'Streamed'],
    ['imdb:tt0000002', 'Saved'],
    ['imdb:tt0000003', 'Small']
  ]) {
    const row = await until(async () => (await phone.search(id))[0], id)
    const op = await phone.findEntry(row.key)
    const core = await phone.blobCore(op.blobs)
    await core.download({ start: 0, end: op.blob.blockLength }).done()
    ops[title] = op
  }
  assert.deepEqual(
    await phone.unlistedFiles(),
    [],
    'a file that a followed channel lists is not shown'
  )
  // This device listed the file once, so its own log still names it after the entry is gone.
  await phone.append(ops.Saved)
  await phone.close()

  // The follow is gone and the device joined another channel, so no loaded channel lists the files.
  phone = await start({
    storage,
    bootstrap: [],
    tracker: randomBytes(32).toString('hex'),
    join: true
  })
  const files = await until(async () => {
    const list = await phone.unlistedFiles()
    return list.length === 2 && list
  }, 'both unlisted files')
  assert.deepEqual(
    files.map((f) => [f.title, f.size, f.localBytes]),
    [
      ['Saved', 2 * BYTES, 2 * BYTES],
      [null, BYTES, BYTES]
    ],
    'largest first, a name only from evidence, and no small core'
  )

  for (const [i, title] of ['Saved', 'Streamed'].entries()) {
    const { entry } = await phone.openUri(files[i].link)
    const res = await fetch(phone.streamUrl(await phone.findEntry(entry.key)))
    assert.equal(res.status, 200)
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(bytes[title]), `${title} plays whole`)
  }
  assert.equal((await phone.unlistedFiles()).length, 2, 'a file that was played stays on the list')
  const report = JSON.stringify(await phone.storageBreakdown())
  assert.ok(!report.includes(ops.Streamed.blobs), 'the report that people share has no full key')
})
