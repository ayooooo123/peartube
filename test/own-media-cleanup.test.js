import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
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

// One store with every kind of file on it. Cleanup frees the streamed films and the torrent cache, and leaves each
// file the user published or saved whole, by sha256.
const BYTES = 3 * BLOB_BLOCK_SIZE
const LONG_BYTES = 32 * BLOB_BLOCK_SIZE // the trim behind a player leaves short files alone
const OTHER = 'c'.repeat(64)
const HALF_SAVED = `video:${'9'.repeat(32)}`
const OWN_IDS = { copied: 'imdb:tt0000020', long: 'imdb:tt0000021' }

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// The sha256 of the blocks on this disk, or how many of them are left when some are gone.
async function digest(node, hex) {
  const core = node.store.get({ key: Buffer.from(hex, 'hex'), active: false })
  await core.ready()
  try {
    const held = await core.count(0, core.length)
    if (!core.length || held < core.length) return held
    const hash = createHash('sha256')
    for (let i = 0; i < core.length; i++) hash.update(await core.get(i, { wait: false }))
    return hash.digest('hex')
  } finally {
    await core.close()
  }
}

async function digests(node, files) {
  const out = {}
  for (const [name, hex] of Object.entries(files)) out[name] = await digest(node, hex)
  return out
}

test('cleanup frees streamed films and never a saved or own file', async (t) => {
  const dirs = []
  const folder = () => {
    dirs.push(mkdtempSync(join(tmpdir(), 'peartube-own-media-')))
    return dirs.at(-1)
  }
  const testnet = await createTestnet(3)
  let publisher = null
  let phone = null
  t.after(async () => {
    await phone?.close()
    await publisher?.close()
    await testnet.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  publisher = await createNode({ storage: folder(), bootstrap: testnet.bootstrap })
  const names = ['streamed', 'copied', 'pinned', 'unfinished', 'gone', 'long']
  for (const [i, title] of names.entries()) {
    await publisher.publish(
      { id: `imdb:tt000000${i}`, title },
      Readable.from([randomBytes(title === 'long' ? LONG_BYTES : BYTES)])
    )
  }
  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const original = folder()
  const opts = { bootstrap: testnet.bootstrap, worklet: true, sources }
  phone = await createNode({ storage: original, ...opts })
  const ops = {}
  const keys = {}
  for (const [i, name] of names.entries()) {
    const id = `imdb:tt000000${i}`
    const found = await until(async () => (await phone.search(id))[0], id)
    const op = await phone.findEntry(found.key)
    const core = await phone.blobCore(op.blobs)
    await core.download({ start: 0, end: op.blob.blockLength }).done()
    ops[name] = op
    keys[name] = found.key
  }
  // A save that found the file on another device keeps that copy, then lists it as its own (src/acquire-copy.js).
  for (const name of ['copied', 'long']) {
    await phone.keepCopy(ops[name].blobs)
    await phone.append({ ...ops[name], id: OWN_IDS[name] })
  }
  await phone.pin(keys.pinned, true)
  const published = await phone.publish(
    { id: 'imdb:tt0000010', title: 'Published here' },
    Readable.from([randomBytes(BYTES)])
  )
  const publishedOp =
    published?.blobs !== undefined
      ? published
      : await phone.findEntry((await phone.search('imdb:tt0000010'))[0].key)
  // A download into this phone's own library that a kill cut off, and one that takes another device's copy.
  const half = phone.store.get({ name: HALF_SAVED })
  await half.append([randomBytes(BLOB_BLOCK_SIZE), randomBytes(BLOB_BLOCK_SIZE)])
  const halfHex = half.key.toString('hex')
  await half.close()
  writeFileSync(
    join(original, 'jobs.json'),
    JSON.stringify([{ jobId: 'a', status: 'copying', existing: ops.unfinished, announce: null }])
  )
  const torrentPiece = join('torrent-cache', 'd'.repeat(40), '0.bin')
  mkdirSync(join(original, 'torrent-cache', 'd'.repeat(40)), { recursive: true })
  writeFileSync(join(original, torrentPiece), randomBytes(BYTES))
  const saved = {
    published: publishedOp.blobs,
    copied: ops.copied.blobs,
    long: ops.long.blobs,
    pinned: ops.pinned.blobs,
    unfinished: ops.unfinished.blobs,
    half: halfHex
  }
  const cached = { streamed: ops.streamed.blobs, gone: ops.gone.blobs }
  const whole = await digests(phone, saved)
  for (const [name, sha] of Object.entries(whole)) assert.equal(String(sha).length, 64, name)
  const everything = { ...saved, ...cached }
  const wholeAll = await digests(phone, everything)
  // The publisher no longer lists this film, so no channel names it.
  await publisher.remove(keys.gone)
  await until(async () => (await phone.search('imdb:tt0000004')).length === 0, 'the removal')
  await phone.close()
  phone = null

  const open = async (storage, extra = {}) => {
    await phone?.close() // a failed case leaves its node open
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources, ...extra })
    return phone
  }
  const copy = () => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    return storage
  }
  const withList = (list) => {
    const storage = copy()
    for (const name of ['kept-copies.json', 'kept-copies.json.bak']) {
      writeFileSync(join(storage, name), JSON.stringify(list))
    }
    return storage
  }
  const close = async () => {
    await phone.close()
    phone = null
  }
  const clean = {
    'Clear cache': (node) => node.clearCache(null),
    'the cap': (node) => {
      node.setCacheMaxBytes(1)
      return node.enforceCacheCeiling()
    }
  }
  async function deletesNothing(storage, run, extra) {
    const node = await open(storage, extra).catch((err) => assert.fail(`no start: ${err.message}`))
    await Promise.resolve(run(node)).catch((err) => assert.match(err.message, /deleted nothing/))
    const left = await digests(node, everything)
    await close()
    assert.deepEqual(left, wholeAll)
  }
  // `former`: the phone moved to another channel, so its own files and copies are in no channel it opens.
  const channels = { own: {}, former: { tracker: OTHER, join: true } }
  for (const [channel, extra] of Object.entries(channels)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} on the ${channel} channel`, async () => {
        const node = await open(copy(), extra)
        await run(node)
        const left = await digests(node, saved)
        const freed = await digests(node, cached)
        await close()
        assert.deepEqual(left, whole)
        assert.deepEqual(freed, { streamed: 0, gone: 0 })
      })

      // An earlier release could drop a name from the list. This device's own log still has it.
      for (const list of [['e'.repeat(64)], []]) {
        const how = list.length ? 'a list without the copies' : 'an empty list'
        await t.test(`${what} on the ${channel} channel, ${how}`, async () => {
          const node = await open(withList(list), extra)
          await run(node)
          const left = await digests(node, saved)
          const freed = await digests(node, cached)
          await close()
          assert.deepEqual(left, whole)
          assert.deepEqual(freed, { streamed: 0, gone: 0 })
        })
      }
    }
  }

  await t.test('the trim behind a player keeps a copy that only the log names', async () => {
    const node = await open(withList(['e'.repeat(64)]))
    await node.blobCore(ops.long.blobs)
    await node.evictBehind(ops.long.blobs, ops.long.blob, {
      playheadByte: LONG_BYTES,
      keepBehindBytes: 0
    })
    const left = await digests(node, saved)
    await close()
    assert.deepEqual(left, whole)
  })

  for (const [what, run] of Object.entries(clean)) {
    for (const [how, jobs] of Object.entries({ cut: '[{"jobId":', 'not a job list': '[null]' })) {
      await t.test(`${what} deletes nothing when jobs.json is ${how}`, async () => {
        const storage = copy()
        writeFileSync(join(storage, 'jobs.json'), jobs)
        await deletesNothing(storage, run)
      })
    }

    for (const list of [['e'.repeat(64)], []]) {
      const how = list.length ? 'a list with names' : 'an empty list'
      await t.test(`${what} deletes nothing with a log without a name and ${how}`, async () => {
        const storage = withList(list)
        const node = await open(storage)
        const log = node.store.get({ key: Buffer.from(node.status().channel, 'hex') })
        await log.ready()
        await log.setUserData('referrer', null)
        await log.close()
        await close()
        await deletesNothing(storage, run, channels.former)
      })
    }

    await t.test(`${what} loses no saved file when the app closes during it`, async () => {
      const storage = withList([])
      const node = await open(storage)
      const running = Promise.resolve(run(node)).catch(() => {})
      await close()
      await running
      const again = await open(storage)
      const left = await digests(again, saved)
      await close()
      assert.deepEqual(left, whole)
    })

    await t.test(`${what} frees a copy that the user removed, also after a restart`, async () => {
      const storage = withList([])
      const node = await open(storage)
      const own = await until(async () => (await node.search(OWN_IDS.copied))[0], 'the own entry')
      await node.remove(own.key)
      await close()
      const again = await open(storage)
      await run(again)
      const left = await digests(again, saved)
      await close()
      assert.deepEqual(left, { ...whole, copied: 0 })
    })

    const over = {
      cancelled: { status: 'cancelled' },
      finished: { status: 'done', announcedVerified: true }
    }
    for (const [state, fields] of Object.entries(over)) {
      await t.test(`${what} frees what only a ${state} save took`, async () => {
        const storage = copy()
        const job = { jobId: 'a', existing: ops.unfinished, announce: null, ...fields }
        writeFileSync(join(storage, 'jobs.json'), JSON.stringify([job]))
        const node = await open(storage)
        await run(node)
        const left = await digests(node, saved)
        await close()
        assert.deepEqual(left, { ...whole, unfinished: 0 })
      })
    }
  }

  const bad = {
    'one damaged entry': (pins) => JSON.stringify([{ ...pins[0], blob: null }]),
    'a cut file': (pins) => JSON.stringify(pins).slice(0, -20)
  }
  for (const [how, damage] of Object.entries(bad)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} with a pin list with ${how}`, async () => {
        const storage = copy()
        const path = join(storage, 'pins.json')
        writeFileSync(path, damage(JSON.parse(readFileSync(path, 'utf8'))))
        await deletesNothing(storage, run)
        // The damage must stay known after the app wrote the list again.
        const node = await open(storage)
        await node.pin(keys.streamed, true).catch(() => {})
        await close()
        await deletesNothing(storage, run)
      })
    }
  }
  assert.ok(existsSync(join(original, torrentPiece)))
})
