// A damaged list of saved copies (kept-copies.json) stays lost: cleanup deletes nothing, also after a restart. PearTube
// 0.5.0 wrote the list in place, so a kill or a full disk left an empty or cut file. 0.4.43 and older never wrote it,
// so a store without any trace of a list is a normal first update.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const BLOCKS = 3
const LIST = 'kept-copies.json'
const BACKUP = `${LIST}.bak`
const REFUSED = {
  message:
    'PearTube lost part of its list of saved files. To protect them, it does not free space on this device.'
}

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('cleanup and a list of saved copies that was damaged', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'peartube-kept-lost-'))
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
  for (const n of [1, 2, 3]) {
    await publisher.publish(
      { id: `imdb:tt000000${n}`, title: `Sample ${n}` },
      Readable.from([randomBytes(BLOCKS * BLOB_BLOCK_SIZE)])
    )
  }
  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const original = join(root, 'phone')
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
  const streamed = await fetchWhole('imdb:tt0000001')
  const listed = await fetchWhole('imdb:tt0000002')
  await phone.keepCopy(listed.blobs)
  await phone.append(listed)
  // No log and no job names this copy. Only this direct call makes one: no way for a person to do so is known. It
  // stands for any save that the other evidence does not show.
  const unnamed = await fetchWhole('imdb:tt0000003')
  await phone.keepCopy(unnamed.blobs)
  await phone.close()
  phone = null
  await publisher.close()
  publisher = null
  await testnet.destroy()
  testnet = null

  let n = 0
  const copy = () => {
    const dir = join(root, `copy-${n++}`)
    cpSync(original, dir, { recursive: true })
    // PearTube 0.5.0 wrote one file only.
    rmSync(join(dir, BACKUP), { force: true })
    return dir
  }
  const open = async (storage) => {
    // A failed case leaves its node open.
    await phone?.close()
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources })
  }
  const close = async () => {
    await phone.close()
    phone = null
  }
  const held = async () => {
    const left = {}
    for (const [name, op] of Object.entries({ streamed, listed, unnamed })) {
      const core = await phone.blobCore(op.blobs)
      left[name] = await core.count(0, core.length)
    }
    return left
  }
  const ALL = { streamed: BLOCKS, listed: BLOCKS, unnamed: BLOCKS }
  const assertRefused = async (when) => {
    phone.setCacheMaxBytes(1)
    const { evicted } = await phone.enforceCacheCeiling()
    assert.deepEqual({ evicted, ...(await held()) }, { evicted: 0, ...ALL }, `${when}: limit`)
    await assert.rejects(phone.clearCache(null), REFUSED, `${when}: Clear Cache is refused`)
    assert.deepEqual(await held(), ALL, `${when}: nothing goes`)
  }

  for (const [name, content] of [
    ['an empty file', ''],
    ['half a file', `["${listed.blobs}","${unnamed.blobs.slice(0, 30)}`],
    ['an object', '{}'],
    ['a list of numbers', '[1]']
  ]) {
    await t.test(`${name}: cleanup deletes nothing, also after a restart`, async () => {
      const dir = copy()
      writeFileSync(join(dir, LIST), content)
      for (const when of ['first start', 'second start']) {
        await open(dir)
        await assertRefused(when)
        await close()
      }
    })
  }

  await t.test('no trace of a list: streamed media goes, a saved copy stays', async () => {
    const dir = copy()
    rmSync(join(dir, LIST))
    for (const when of ['first start', 'second start']) {
      await open(dir)
      await phone.clearCache(null)
      const left = await held()
      assert.deepEqual([left.streamed, left.listed], [0, BLOCKS], when)
      await close()
    }
    assert.deepEqual(JSON.parse(readFileSync(join(dir, LIST), 'utf8')), [listed.blobs])
  })

  await t.test('a save and a removal while the list is lost survive a restart', async () => {
    const dir = copy()
    writeFileSync(join(dir, LIST), `["${listed.blobs}","${unnamed.blobs}"`)
    await open(dir)
    // The removal comes first: the damaged file and this device's log still name that copy.
    await phone.keepCopy(listed.blobs, false)
    await phone.keepCopy(streamed.blobs, true)
    await close()
    for (const when of ['second start', 'third start']) {
      await open(dir)
      await assertRefused(when)
      await close()
      assert.equal(existsSync(join(dir, LIST)), false, 'the list does not read as complete')
      assert.deepEqual(
        JSON.parse(readFileSync(join(dir, BACKUP), 'utf8')).sort(),
        [streamed.blobs, unnamed.blobs].sort(),
        when
      )
    }
  })

  // A store whose own channel log misses the block that names the listed copy. The gap is made by hand here.
  const copyWithGap = async () => {
    const dir = copy()
    await open(dir)
    const own = (await phone.search('imdb:tt0000002')).find((e) => e.local !== false)
    const writer = own.key.split('/')[1]
    const log = phone.store.get({ key: Buffer.from(writer, 'hex'), active: false })
    await log.ready()
    let gap = 0
    for (let seq = 1; seq < log.length; seq++) {
      if (Buffer.from(await log.get(seq)).includes(listed.blobs)) gap = seq
    }
    assert.ok(log.writable && gap > 0, 'the log names the copy after its first block')
    await log.clear(gap)
    assert.equal(await log.has(gap), false)
    await log.close()
    await close()
    for (const name of [LIST, BACKUP]) rmSync(join(dir, name), { force: true })
    return dir
  }

  await t.test('a damaged list and a gap in the log: lost, and changes are saved', async () => {
    const dir = await copyWithGap()
    writeFileSync(join(dir, LIST), `["${unnamed.blobs}"`)
    await open(dir)
    await assert.rejects(phone.clearCache(null), REFUSED, 'the pass that rebuilds is refused too')
    await assertRefused('first start')
    await phone.keepCopy(streamed.blobs, true)
    await phone.keepCopy(unnamed.blobs, false)
    await close()
    await open(dir)
    await assertRefused('second start')
    await close()
    assert.deepEqual(JSON.parse(readFileSync(join(dir, BACKUP), 'utf8')), [streamed.blobs])
  })

  await t.test('no trace of a list and a gap in the log: cleanup still works', async () => {
    const dir = await copyWithGap()
    for (const when of ['first start', 'second start']) {
      await open(dir)
      await phone.clearCache(null)
      assert.equal((await held()).streamed, 0, when)
      await close()
    }
  })

  await t.test(
    'a save in the first moments of a first update does not make a lost list',
    async () => {
      const dir = copy()
      rmSync(join(dir, LIST))
      await open(dir)
      await phone.keepCopy(unnamed.blobs)
      await close()
      await open(dir)
      await phone.clearCache(null)
      assert.deepEqual(await held(), { ...ALL, streamed: 0 })
      await close()
    }
  )
})
