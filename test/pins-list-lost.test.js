// Cleanup never deletes a download (pins.json), also when the list of downloads is damaged or gone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'
import { writeJsonState } from '../src/state-file.js'

// An engine without this module keeps one unprotected list. Each test then fails for that reason, not on the import.
const pinListFile = new URL('../src/node/pin-list.js', import.meta.url)
const pinList = existsSync(pinListFile) ? await import(pinListFile.href) : null
function createPinList(...args) {
  assert.ok(pinList, 'the engine has no protected list of downloads')
  return pinList.createPinList(...args)
}

const BLOCKS = 3
const LIST = 'pins.json'
const BACKUP = 'pins.json.bak'

const pin = (key) => ({
  key,
  blobs: Buffer.from(key).toString('hex').padEnd(64, '0'),
  blob: { blockOffset: 0, blockLength: 1 }
})
const [A, B, C] = ['a', 'b', 'c'].map(pin)
const BAD = { key: 'bad' }
const keys = (pins) => pins.map((p) => p.key).sort()
const diskFull = () => {
  throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
}

// A store folder with these files; a string is written as it is.
function store(t, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-pin-list-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const [name, value] of Object.entries(files)) {
    writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value))
  }
  return dir
}

function assertSetAside(dir, name, value) {
  const aside = readdirSync(dir).filter((f) => f.startsWith(`${name}.corrupt-`))
  assert.equal(aside.length, 1, `the damaged ${name} is set aside`)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, aside[0]), 'utf8')), value)
}

for (const [name, list, backup, listed] of [
  ['all entries bad, no second copy', [BAD, null], null, []],
  ['one bad entry, no second copy', [A, BAD, B], null, ['a', 'b']],
  ['a bad entry in both copies', [A, BAD], [BAD, B], ['a', 'b']],
  ['a second copy without a download that the list has', [A, BAD, B], [A], ['a', 'b']]
]) {
  test(`bad entries: ${name}: the good ones stay and the list is lost`, (t) => {
    const dir = store(t, { [LIST]: list, ...(backup && { [BACKUP]: backup }) })
    for (const start of ['first', 'second']) {
      const pins = createPinList(dir)
      assert.equal(pins.isLost(), true, `${start} start: the list is lost`)
      assert.deepEqual(keys(pins.list), listed, `${start} start: the good entries are listed`)
    }
    assertSetAside(dir, LIST, list)
  })
}

for (const [name, list] of [
  ['all entries bad', [BAD]],
  ['one bad entry', [A, BAD, B]]
]) {
  test(`bad entries: ${name}, complete second copy: nothing is lost`, (t) => {
    const dir = store(t, { [LIST]: list, [BACKUP]: [A, B, C] })
    for (const start of ['first', 'second']) {
      const pins = createPinList(dir)
      assert.deepEqual(keys(pins.list), ['a', 'b', 'c'], `${start} start: the full list`)
      assert.equal(pins.isLost(), false, `${start} start: not lost`)
    }
    assertSetAside(dir, LIST, list)
  })
}

test('both copies damaged and a full disk: still lost at the next start', (t) => {
  const dir = store(t, { [LIST]: '[', [BACKUP]: '[' })
  assert.equal(createPinList(dir, { write: diskFull }).isLost(), true, 'first start')
  assert.equal(createPinList(dir, { write: diskFull }).isLost(), true, 'second start, disk full')
  assert.equal(createPinList(dir).isLost(), true, 'third start, disk works')
  assert.ok(existsSync(join(dir, 'pins.lost')), 'the marker is written')
  assert.equal(createPinList(dir).isLost(), true, 'fourth start')
})

for (const name of [LIST, BACKUP]) {
  for (const aside of ['corrupt-1700000000000', 'quarantine-stage-4242-1']) {
    test(`no copy but ${name}.${aside}: the list is lost`, (t) => {
      const dir = store(t)
      const path = join(dir, `${name}.${aside}`)
      if (aside.startsWith('corrupt')) writeFileSync(path, '[')
      else {
        // What a full disk leaves when the damaged file is moved but cannot get its final name.
        mkdirSync(path)
        writeFileSync(join(path, 'data'), '[')
      }
      const pins = createPinList(dir)
      assert.equal(pins.isLost(), true, 'a file set aside proves that there was a list')
      assert.doesNotThrow(() => pins.save([A]), 'a new download can be saved')
      const again = createPinList(dir)
      assert.equal(again.isLost(), true, 'also after a restart')
      assert.deepEqual(keys(again.list), ['a'])
    })
  }
}

for (const [name, files] of [
  ['both copies damaged', { [LIST]: '[', [BACKUP]: '[' }],
  ['no list and a damaged second copy', { [BACKUP]: '[' }]
]) {
  test(`${name}: a download saved after a full disk does not hide the loss`, (t) => {
    const dir = store(t, files)
    let write = diskFull
    const pins = createPinList(dir, { write: (...args) => write(...args) })
    write = writeJsonState
    assert.doesNotThrow(() => pins.save([A]), 'the download is saved')
    const again = createPinList(dir)
    assert.equal(again.isLost(), true, 'still lost after a restart')
    assert.deepEqual(keys(again.list), ['a'])
  })
}

test('while the list is lost, a save fails when the marker cannot be written', (t) => {
  const dir = store(t, { [BACKUP]: '[' })
  const write = (path, ...rest) =>
    path.endsWith('pins.lost') ? diskFull() : writeJsonState(path, ...rest)
  const pins = createPinList(dir, { write })
  assert.throws(() => pins.save([A]), /no space left/, 'no save without the marker')
  assert.equal(existsSync(join(dir, LIST)), false, 'the list is not written')
})

test('a new store and a store that never had a list are not lost', (t) => {
  for (const isNew of [true, false]) {
    const dir = store(t)
    assert.equal(createPinList(dir, { isNew }).isLost(), false)
    assert.equal(createPinList(dir).isLost(), false, 'also after a restart')
  }
  const dir = store(t, { 'pins.lost': true })
  assert.equal(createPinList(dir, { isNew: true }).isLost(), false, 'a new store holds nothing')
  assert.equal(createPinList(dir).isLost(), false, 'and stays so')
})

test('a store without its media folder keeps the loss of a damaged list', (t) => {
  const dir = store(t, { [LIST]: '[', [BACKUP]: '[' })
  for (const start of ['first', 'second']) {
    assert.equal(createPinList(dir, { isNew: true }).isLost(), true, `${start} start: lost`)
  }
  // The files set aside are proof enough, also when a full disk left nothing else.
  for (const name of [LIST, BACKUP, 'pins.lost']) rmSync(join(dir, name), { force: true })
  assert.equal(createPinList(dir, { isNew: true }).isLost(), true, 'only files set aside')
})

test('a list restored from the second copy stays complete beside the file set aside', (t) => {
  const dir = store(t, { [LIST]: '[', [BACKUP]: [A, B] })
  // The restored list cannot be written at first, so the next start needs the second copy again.
  for (const write of [diskFull, undefined, undefined]) {
    const pins = createPinList(dir, { write })
    assert.equal(pins.isLost(), false)
    assert.deepEqual(keys(pins.list), ['a', 'b'])
  }
  assert.ok(readdirSync(dir).some((f) => f.startsWith(`${LIST}.corrupt-`)))
  assert.deepEqual(keys(JSON.parse(readFileSync(join(dir, LIST), 'utf8'))), ['a', 'b'])
})

test('a damaged second copy is replaced from a complete list', (t) => {
  const dir = store(t, { [LIST]: [A], [BACKUP]: '[' })
  createPinList(dir, { write: diskFull })
  const pins = createPinList(dir)
  assert.equal(pins.isLost(), false)
  assert.deepEqual(keys(JSON.parse(readFileSync(join(dir, BACKUP), 'utf8'))), ['a'])
})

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
