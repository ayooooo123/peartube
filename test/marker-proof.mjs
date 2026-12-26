import { makeApply, makeIsTrusted } from '../src/apply.js'
import { existsSync } from 'node:fs'
// Cleanup keeps the files that this device saved into a former channel, also when that channel's log does not name its
// channel. PearTube 0.4.42 wrote such logs, and an update does not add the name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobee from 'autobee'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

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

async function heldBlocks(node, op) {
  const core = await node.blobCore(op.blobs)
  return core.count(0, core.length)
}

// The channel log of PearTube 0.4.42: the core "local" of the namespace "tracker", without the name of its channel.
async function writeFormerLog(store, ops) {
  const owner = () => bee.key.toString('hex')
  const bee = new Autobee(store.namespace('tracker'), null, {
    apply: makeApply(owner),
    isTrusted: makeIsTrusted(owner),
    optimistic: false
  })
  await bee.ready()
  await bee.append(ops.map((op) => Buffer.from(JSON.stringify(op))))
  await bee.update()
  let indexed = 0
  for await (const row of bee.view.createReadStream())
    if (Buffer.from(row.value).includes(ops[1].blobs)) indexed++
  console.log({ indexed })
  assert.ok(indexed)
  const { key } = bee.local
  await bee.close()
  const log = store.get({ key, active: false })
  await log.ready()
  await log.setUserData('referrer', null)
  assert.equal(await log.getUserData('referrer'), null)
  assert.ok(log.writable && log.length >= ops.length)
  await log.close()
}

test('cleanup keeps files saved in a former channel whose log has no channel name', async (t) => {
  const dirs = []
  const folder = () => {
    dirs.push(mkdtempSync(join(tmpdir(), 'peartube-former-log-')))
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
  for (const n of [1, 2]) {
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
  const fetchWhole = async (id) => {
    const [found] = await until(async () => {
      const rows = await phone.search(id)
      return rows.length && rows
    }, id)
    const op = await phone.findEntry(found.key)
    const core = await phone.blobCore(op.blobs)
    await core.download({ start: 0, end: op.blob.blockLength }).done()
    return op
  }
  await fetchWhole('imdb:tt0000001')
  const saved = await fetchWhole('imdb:tt0000002')
  // This device's own media and logs are writable too. They must not make the list count as lost.
  const seed = randomBytes(32).toString('hex')
  await phone.claimWithSeed(seed)
  await phone.close()
  phone = null
  await publisher.close()
  publisher = null
  await testnet.destroy()
  testnet = null

  const { id, title, size, sha256, blobs, blob } = saved
  const former = [{ type: 'init' }, { type: 'announce', id, title, size, sha256, blobs, blob }]
  const start = async (edit) => {
    await phone?.close()
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    if (process.env.STALE === 'yes') {
      await stop()
      phone = await createNode({
        storage: folder(),
        bootstrap: [],
        worklet: true,
        masterSeed: seed
      })
      const previous = await phone.migrateLocalLibrary({ legacyDirs: [storage] })
      console.log({ initialComplete: previous.dirs[0]?.complete })
      assert.equal(previous.dirs[0]?.complete, true)
      await stop()
      phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    }
    await phone.keepCopy(saved.blobs)
    await edit(phone.store)
    await stop()
    // The list is gone at the next start, so the engine puts it together again from the logs.
    for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
    return storage
  }
  const stop = async () => {
    await phone.close()
    phone = null
  }

  const storage = await start((store) => writeFormerLog(store, former))
  console.log({ heldBefore: await heldBlocks(phone, saved) })
  await stop()
  phone = await createNode({ storage: folder(), bootstrap: [], worklet: true, masterSeed: seed })
  for (const name of [LIST, `${LIST}.bak`]) rmSync(join(storage, name), { force: true })
  await phone.clearCache(null)
  const reclaim = await phone.reclaimLegacyStorage({ legacyDirs: [storage] })
  const rows = await phone.search(id)
  let copiedBlocks = 0,
    sameHash = false
  for (const row of rows) {
    const dst = await phone.findEntry(row.key)
    if (dst.sha256 === saved.sha256) {
      sameHash = true
      copiedBlocks = await heldBlocks(phone, dst)
    }
  }
  console.log(
    JSON.stringify({
      legacyPresent: existsSync(storage),
      ...reclaim,
      matches: rows.length,
      sameHash,
      copiedBlocks
    })
  )
  assert.ok(existsSync(storage) || (sameHash && copiedBlocks === 3))
  assert.ok(reclaim.removed === 0 || (await phone.search(id)).length > 0)
})
