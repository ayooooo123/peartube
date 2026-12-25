// An app update can leave an old store folder behind. Reclaim copies the user's own titles out of it and deletes it.
// It copies nothing else, so a folder that still holds other files the user saved must stay.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'
import { openStartStorage } from '../worklet/helpers.js'

// Synthetic account seed: reclaim deletes only folders of the active account.
const ACCOUNT = '44'.repeat(32)
const CORE = 'ab'.repeat(32)

// An old store with one film of the account, then `files` as an older build left them beside it.
async function oldFolder(t, id, files = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-reclaim-old-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const old = await createNode({ storage: dir, bootstrap: [] })
  const op = await old.put({ id, title: `Old ${id}` }, Readable.from([randomBytes(9000)]))
  await old.append(op)
  await old.claimWithSeed(ACCOUNT)
  const channel = old.status().channel
  await old.close()
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return { dir, op, channel }
}

async function activeNode(t) {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-reclaim-new-'))
  const node = await createNode({ storage, bootstrap: [], masterSeed: ACCOUNT })
  t.after(async () => {
    await node.close().catch(() => {})
    rmSync(storage, { recursive: true, force: true })
  })
  return node
}

const pin = {
  key: 'kept-from-another-channel',
  id: 'imdb:tt9400099',
  title: 'Kept Film',
  blobs: CORE,
  blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 9000 },
  size: 9000,
  channel: 'cd'.repeat(32),
  at: 1
}

const saved = {
  'a download the user keeps from another channel': { 'pins.json': JSON.stringify([pin]) },
  'a mirrored copy the user keeps': { 'kept-copies.json': JSON.stringify([CORE]) },
  'a downloaded album that is not in the library yet': {
    'staging/Artist - Album (2020)/01 - Song.flac': randomBytes(4000)
  },
  'an unreadable list of kept downloads': { 'pins.json': '[{"key":' }
}

for (const [what, files] of Object.entries(saved)) {
  test(`reclaim keeps an old folder that holds ${what}`, { timeout: 60_000 }, async (t) => {
    const { dir } = await oldFolder(t, 'imdb:tt9400001', files)
    const node = await activeNode(t)
    // The second call reads the marker that the first one wrote.
    for (const migrated of [1, 0]) {
      const res = await node.reclaimLegacyStorage({ legacyDirs: [dir] })
      assert.deepEqual(
        { migrated: res.migrated, removed: res.removed, kept: res.kept },
        { migrated, removed: 0, kept: 1 }
      )
      for (const name of Object.keys(files)) assert.ok(existsSync(join(dir, name)), name)
    }
  })
}

test(
  'an update from a build before #769 keeps every saved file',
  { timeout: 60_000 },
  async (t) => {
    const song = 'staging/Artist - Album (2020)/01 - Song.flac'
    const files = {
      'pins.json': JSON.stringify([pin]),
      'kept-copies.json': JSON.stringify([CORE]),
      [song]: randomBytes(4000)
    }
    const { dir, channel } = await oldFolder(t, 'imdb:tt9400004', files)
    const root = mkdtempSync(join(tmpdir(), 'peartube-reclaim-update-'))
    const old = join(root, 'trackers', 'default')
    mkdirSync(dirname(old))
    renameSync(dir, old)
    const storage = join(root, 'node')
    // The settings of a real start name the channel as well as the seed.
    const names = { tracker: channel, masterSeed: ACCOUNT }
    openStartStorage(storage, names)
    const node = await createNode({ storage, bootstrap: [], ...names })
    t.after(async () => {
      await node.close().catch(() => {})
      rmSync(root, { recursive: true, force: true })
    })
    const res = await node.reclaimLegacyStorage({ legacyDirs: [old] })
    assert.equal(res.removed, 0)
    const [film] = await node.search('imdb:tt9400004')
    assert.equal(film.local, true, 'the film is still saved here')
    assert.deepEqual(readFileSync(join(storage, song)), files[song])
    assert.deepEqual(JSON.parse(readFileSync(join(storage, 'kept-copies.json'), 'utf8')), [CORE])
    assert.equal(JSON.parse(readFileSync(join(storage, 'pins.json'), 'utf8'))[0].key, pin.key)
  }
)

test('reclaim keeps the only copy of a title that the library lists without its bytes', async (t) => {
  const { dir, op } = await oldFolder(t, 'imdb:tt9400002')
  const node = await activeNode(t)
  await node.append(op)
  const [listed] = await node.search('imdb:tt9400002')
  assert.equal(listed.cachedBytes, 0, 'the new store holds none of the film')
  for (let i = 0; i < 2; i++) {
    const res = await node.reclaimLegacyStorage({ legacyDirs: [dir] })
    assert.deepEqual({ removed: res.removed, kept: res.kept }, { removed: 0, kept: 1 })
  }
  assert.ok(existsSync(join(dir, 'corestore')))
})

test('reclaim still deletes an old folder with nothing left to save', async (t) => {
  const { dir } = await oldFolder(t, 'imdb:tt9400003', {
    'pins.json': '[]',
    'kept-copies.json': '[]',
    'staging/Artist - Album (2020)/.peartube-mirrored.json': '{}'
  })
  const node = await activeNode(t)
  const res = await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  assert.deepEqual({ migrated: res.migrated, removed: res.removed }, { migrated: 1, removed: 1 })
  assert.equal(existsSync(dir), false)
  const [film] = await node.search('imdb:tt9400003')
  assert.equal(film.local, true)
})
