// An app update can leave an old store folder behind. Reclaim copies the user's own titles out of it, once, and never
// deletes it: the folder can hold user data that no engine copies.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'
import { openStartStorage } from '../worklet/helpers.js'

// Synthetic account seed.
const ACCOUNT = '44'.repeat(32)
const CORE = 'ab'.repeat(32)
const FILMS = ['imdb:tt9400001', 'imdb:tt9400002']
const { legacy } = JSON.parse(
  readFileSync(new URL('./fixtures/storage-format.json', import.meta.url), 'utf8')
)

const tmp = (t, name) => {
  const dir = mkdtempSync(join(tmpdir(), `peartube-reclaim-${name}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// An old store with the films of the account, then `files` as an older build left them beside it. `cloud` is a title
// that the old library lists while its bytes are on another device.
async function oldFolder(t, { ids = FILMS, files = {}, cloud = null } = {}) {
  const dir = tmp(t, 'old')
  const old = await createNode({ storage: dir, bootstrap: [] })
  const ops = []
  for (const id of ids) {
    const op = await old.put({ id, title: `Old ${id}` }, Readable.from([randomBytes(9000)]))
    await old.append(op)
    ops.push(op)
  }
  if (cloud) await old.append({ ...ops[0], id: cloud, title: 'Elsewhere', blobs: CORE })
  await old.claimWithSeed(ACCOUNT)
  const channel = old.status().channel
  await old.close()
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return { dir, ops, channel }
}

// The active store, which can be closed and opened again.
function activeStore(t) {
  const storage = tmp(t, 'new')
  let node = null
  t.after(() => node?.close().catch(() => {}))
  return async () => {
    await node?.close()
    node = await createNode({ storage, bootstrap: [], masterSeed: ACCOUNT })
    return node
  }
}

const markerOf = (node, dir) => join(dir, `.migrated-to-${node.status().channel.slice(0, 16)}`)
const readMarker = (node, dir) => {
  let marker = null
  try {
    marker = JSON.parse(readFileSync(markerOf(node, dir), 'utf8'))
  } catch {}
  assert.ok(marker, 'the old folder stays, with a readable marker')
  return marker
}
const titlesOf = async (node, ids = FILMS) =>
  (await Promise.all(ids.map((id) => node.search(id)))).map((found) => found.length)
const deleteFilm = async (node, id) => node.remove((await node.search(id))[0].key)

function hashes(dir) {
  const out = {}
  for (const f of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!f.isFile()) continue
    const path = join(f.parentPath, f.name)
    out[path.slice(dir.length)] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  return out
}

// Without the marker and the database, whose own files change whenever a store opens.
const userFiles = (dir) =>
  Object.fromEntries(
    Object.entries(hashes(dir)).filter(([name]) => !/^\/(corestore\/|\.migrated-to-)/.test(name))
  )

function patchFs(t, name, fn) {
  const real = fs[name]
  const restore = () => {
    fs[name] = real
    syncBuiltinESMExports()
  }
  fs[name] = (...args) => fn(real, ...args)
  syncBuiltinESMExports()
  t.after(restore)
  return restore
}
const freeSpace = (t, bytes) =>
  patchFs(t, 'statfsSync', () => ({ bsize: 1, bavail: bytes(), blocks: 1e12, bfree: bytes() }))

test('reclaim copies an old folder once and never deletes it', { timeout: 60_000 }, async (t) => {
  const files = {
    'pins.json': JSON.stringify([{ key: 'kept-from-another-channel', blobs: CORE }]),
    'kept-copies.json': JSON.stringify([CORE]),
    'jobs.json': JSON.stringify([{ id: 'job', status: 'ready' }]),
    'staging/Artist - Album (2020)/01 - Song.flac': randomBytes(4000)
  }
  const { dir } = await oldFolder(t, { files })
  const start = activeStore(t)
  let before = null
  let cores = 0
  for (const migrated of [2, 0, 0]) {
    const node = await start()
    // Only now: this process writes its log in the old folder until another store opens.
    before ||= userFiles(dir)
    const res = await node.reclaimLegacyStorage({ legacyDirs: [dir] })
    assert.equal(res.migrated, migrated)
    assert.deepEqual(
      { removed: res.removed, freedBytes: res.freedBytes, kept: res.kept },
      { removed: 0, freedBytes: 0, kept: 1 }
    )
    assert.ok(res.keptBytes > 18_000, 'the bytes that stay are reported')
    assert.deepEqual(await titlesOf(node), [1, 1], 'no title is doubled')
    let held = 0
    for await (const _ of node.store.list()) held++
    if (cores) assert.equal(held, cores, 'a later start adds no core')
    cores = held
    assert.deepEqual(userFiles(dir), before, 'the copy leaves the files of the user as they are')
  }
})

test(
  'an update from a build before #769 keeps every saved file',
  { timeout: 60_000 },
  async (t) => {
    const song = 'staging/Artist - Album (2020)/01 - Song.flac'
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
    const files = {
      'pins.json': JSON.stringify([pin]),
      'kept-copies.json': JSON.stringify([CORE]),
      [song]: randomBytes(4000)
    }
    const { dir, channel } = await oldFolder(t, { files })
    const root = tmp(t, 'update')
    const old = join(root, 'trackers', 'default')
    mkdirSync(dirname(old))
    renameSync(dir, old)
    const storage = join(root, 'node')
    // The settings of a real start name the channel as well as the seed.
    const names = { tracker: channel, masterSeed: ACCOUNT }
    openStartStorage(storage, names)
    const node = await createNode({ storage, bootstrap: [], ...names })
    t.after(() => node.close().catch(() => {}))
    const res = await node.reclaimLegacyStorage({ legacyDirs: [old] })
    assert.equal(res.removed, 0)
    const [film] = await node.search(FILMS[0])
    assert.equal(film.local, true, 'the film is still saved here')
    assert.deepEqual(readFileSync(join(storage, song)), files[song])
    assert.deepEqual(JSON.parse(readFileSync(join(storage, 'kept-copies.json'), 'utf8')), [CORE])
    assert.equal(JSON.parse(readFileSync(join(storage, 'pins.json'), 'utf8'))[0].key, pin.key)
  }
)

const MARGIN = 512 * 1024 * 1024
for (const [name, free, files] of [
  ['the disk is almost full: the folder is not even opened', MARGIN - 1, hashes],
  // One film would still fit. The copy starts only when all of them do.
  ['the films do not all fit', MARGIN + 9000, userFiles]
]) {
  test(`no title is copied without room for it, and a later start finishes: ${name}`, async (t) => {
    const { dir } = await oldFolder(t)
    const start = activeStore(t)
    const restore = freeSpace(t, () => free)
    let node = await start()
    const before = files(dir)
    const res = await node.reclaimLegacyStorage({ legacyDirs: [dir] })
    assert.equal(res.migrated, 0)
    assert.deepEqual(await titlesOf(node), [0, 0])
    assert.deepEqual(files(dir), before)
    assert.equal(existsSync(markerOf(node, dir)), false)
    restore()
    node = await start()
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, 2)
    assert.deepEqual(await titlesOf(node), [1, 1])
  })
}

test('a title that the user deletes after the copy stays deleted', async (t) => {
  const { dir } = await oldFolder(t)
  const start = activeStore(t)
  let node = await start()
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  await deleteFilm(node, FILMS[0])
  node = await start()
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  assert.deepEqual(await titlesOf(node), [0, 1])
})

test('a title that the user deletes during an unfinished copy stays deleted', async (t) => {
  const { dir } = await oldFolder(t)
  const start = activeStore(t)
  let node = await start()
  // The disk fills up after the first film.
  const restore = freeSpace(t, () => (node && existsSync(markerOf(node, dir)) ? 0 : 1e12))
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, 1)
  restore()
  const copied = (await titlesOf(node)).indexOf(1)
  await deleteFilm(node, FILMS[copied])
  node = await start()
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, 1)
  const want = [1, 1]
  want[copied] = 0
  assert.deepEqual(await titlesOf(node), want)
})

test('a title that was in the library before the copy and is then deleted stays deleted', async (t) => {
  const { dir, ops } = await oldFolder(t)
  const start = activeStore(t)
  let node = await start()
  await node.append(ops[0])
  // Room to open the folder, not to copy: the title above is already known by then.
  const restore = freeSpace(t, () => MARGIN)
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  restore()
  await deleteFilm(node, FILMS[0])
  node = await start()
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, 1)
  assert.deepEqual(await titlesOf(node), [0, 1])
})

test('a stop between the copy of a title and its line in the marker makes no double', async (t) => {
  const { dir } = await oldFolder(t)
  const start = activeStore(t)
  let node = await start()
  const restore = patchFs(t, 'renameSync', (real, from, to) => {
    if (String(to).includes('.migrated-to-')) throw new Error('stopped before the marker')
    return real(from, to)
  })
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  restore()
  assert.equal(existsSync(markerOf(node, dir)), false)
  assert.equal((await titlesOf(node)).filter((n) => n === 1).length, 1, 'control: one film copied')
  node = await start()
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, 1)
  assert.deepEqual(await titlesOf(node), [1, 1])
})

test('a title deleted after a failed marker write does not come back', async (t) => {
  const { dir } = await oldFolder(t)
  const start = activeStore(t)
  const node = await start()
  // The old folder refuses every marker line.
  const restore = patchFs(t, 'renameSync', (real, from, to) => {
    if (String(to).includes('.migrated-to-')) throw new Error('the marker cannot be written')
    return real(from, to)
  })
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  restore()
  assert.equal(existsSync(markerOf(node, dir)), false, 'the marker write failed')
  const i = (await titlesOf(node)).indexOf(1)
  assert.equal(i, 0, 'one title reached the library before the failure')
  await deleteFilm(node, FILMS[i])
  assert.deepEqual(await titlesOf(node), [0, 0])
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  assert.equal(
    (await titlesOf(node))[i],
    0,
    'a title deleted after a failed marker write comes back'
  )
})

test('a title already in the library does not come back after a failed marker write', async (t) => {
  const { dir, ops } = await oldFolder(t, { ids: FILMS.slice(0, 1) })
  const start = activeStore(t)
  const node = await start()
  // The library holds the old folder's only title before the reclaim, so there is nothing to copy.
  await node.append(ops[0])
  assert.deepEqual(await titlesOf(node, FILMS.slice(0, 1)), [1])
  const restore = patchFs(t, 'renameSync', (real, from, to) => {
    if (String(to).includes('.migrated-to-')) throw new Error('the marker cannot be written')
    return real(from, to)
  })
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  restore()
  assert.equal(existsSync(markerOf(node, dir)), false, 'the marker write failed')
  await deleteFilm(node, FILMS[0])
  assert.deepEqual(await titlesOf(node, FILMS.slice(0, 1)), [0])
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  assert.equal(
    (await titlesOf(node, FILMS.slice(0, 1)))[0],
    0,
    'a title already in the library comes back after a failed marker write'
  )
})

test('a title is listed in the marker only after the library holds it', async (t) => {
  const { dir } = await oldFolder(t, { ids: FILMS.slice(0, 1) })
  const start = activeStore(t)
  const node = await start()
  let heldWhenListed = null
  const listed = []
  patchFs(t, 'renameSync', (real, from, to) => {
    if (String(to).includes('.migrated-to-') && heldWhenListed === null) {
      heldWhenListed = titlesOf(node, FILMS.slice(0, 1))
      listed.push(...JSON.parse(readFileSync(from, 'utf8')).titles)
    }
    return real(from, to)
  })
  await node.reclaimLegacyStorage({ legacyDirs: [dir] })
  assert.equal(listed.length, 1)
  assert.deepEqual(await heldWhenListed, [1])
})

test('a title whose bytes are not whole is named once and causes no new scan', async (t) => {
  const { dir } = await oldFolder(t, { cloud: 'imdb:tt9400003' })
  const start = activeStore(t)
  let node = await start()
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, 2)
  const { unmigrated, missing } = readMarker(node, dir)
  assert.equal(unmigrated, 1)
  assert.deepEqual(missing, [{ id: 'imdb:tt9400003', title: 'Elsewhere', reason: 'incomplete' }])
  // A scan reads identity.json first, so it would fail on this one.
  writeFileSync(join(dir, 'identity.json'), '{')
  node = await start()
  assert.equal((await node.migrateLocalLibrary({ legacyDirs: [dir] })).failed, 0)
})

for (const { name, marker, migrated, finished } of legacy.markers) {
  test(`old folder marker: ${name}`, async (t) => {
    const { dir, ops } = await oldFolder(t, { ids: FILMS.slice(0, 1) })
    const node = await activeStore(t)()
    const to = node.status().channel
    const text = (typeof marker === 'string' ? marker : JSON.stringify(marker))
      .replaceAll('$to', to)
      .replaceAll('$title', [ops[0].id, ops[0].sha256, ops[0].size].join('\\u0000'))
    writeFileSync(markerOf(node, dir), text)
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, migrated)
    if (finished) assert.equal(readFileSync(markerOf(node, dir), 'utf8'), text, 'not scanned')
    else assert.equal(readMarker(node, dir).unmigrated, 0, 'scanned, then finished')
  })
}
