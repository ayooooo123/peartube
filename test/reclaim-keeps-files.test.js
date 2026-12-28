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
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { createDiscover } from '../src/discover.js'
import { createNode } from '../src/index.js'
import { LOCAL_DB_CF } from '../src/node/local-db.js'
import * as migrateHelpers from '../src/node/migrate-helpers.js'
import { openStartStorage } from '../worklet/helpers.js'

const hashStoreEntries = (entries) => {
  assert.equal(typeof migrateHelpers.hashStoreEntries, 'function')
  return migrateHelpers.hashStoreEntries(entries)
}
const readStoreStamp = (dir) => {
  assert.equal(typeof migrateHelpers.readStoreStamp, 'function')
  return migrateHelpers.readStoreStamp(dir)
}

// Synthetic account seeds.
const ACCOUNT = '44'.repeat(32)
const FORMER_ACCOUNT = '55'.repeat(32)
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
// that the old library lists while its bytes are on another device. `second` are the titles in an older channel, which
// the folder used before the channel of `ids`.
async function oldFolder(t, { ids = FILMS, files = {}, cloud = null, second = [] } = {}) {
  const dir = tmp(t, 'old')
  let old = await createNode({ storage: dir, bootstrap: [] })
  const secondOps = []
  if (second.length > 0) {
    for (const id of second) {
      const op = await old.put({ id, title: 'Second' }, Readable.from([randomBytes(9000)]))
      await old.append(op)
      secondOps.push(op)
    }
    const firstChannel = old.status().channel
    const { channel: tracker } = await old.claimWithSeed(FORMER_ACCOUNT)
    await old.close()
    // Founds the channel of the new account. Without `found` it opens as a writer that nobody admits.
    old = await createNode({ storage: dir, bootstrap: [], tracker, found: true })
    const { founded } = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
    assert.notEqual(tracker, firstChannel)
    assert.deepEqual([old.status().channel, founded], [tracker, tracker])
  }
  const ops = []
  for (const id of ids) {
    const op = await old.put({ id, title: `Old ${id}` }, Readable.from([randomBytes(9000)]))
    await old.append(op)
    ops.push(op)
  }
  if (cloud) await old.append({ ...ops[0], id: cloud, title: 'Elsewhere', blobs: CORE })
  const former = readFileSync(join(dir, 'identity.json'), 'utf8')
  const { channel: accountChannel } = await old.claimWithSeed(ACCOUNT)
  const channel = old.status().channel
  await old.close()
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true })
    writeFileSync(join(dir, name), body)
  }
  return { dir, ops, secondOps, channel, former, accountChannel }
}

// Adds a guest channel, which the reclaim reads after the channels of the account, with a head record that cannot be
// decoded.
async function addDamagedChannel(dir) {
  const store = new Corestore(
    new CoreStorage(join(dir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  )
  const local = store.namespace('channel:guest').get({ name: 'local' })
  await local.append('entry')
  await local.setUserData('autobee/head', Buffer.from([0xff]))
  const key = local.key.toString('hex')
  await store.close()
  return key
}

// Reopens an old folder on its pre-claim (former) channel to simulate another process writing late or repairing data.
async function inOldFormer({ dir, former, accountChannel }, fn) {
  const idPath = join(dir, 'identity.json')
  const vaultPath = join(dir, 'vault.enc')
  const savedId = readFileSync(idPath, 'utf8')
  const savedVault = existsSync(vaultPath) ? readFileSync(vaultPath) : null
  writeFileSync(idPath, former)
  if (savedVault !== null) rmSync(vaultPath, { force: true })
  const old = await createNode({ storage: dir, bootstrap: [] })
  try {
    assert.notEqual(
      old.status().channel,
      accountChannel,
      'control: former channel, not account channel'
    )
    return await fn(old)
  } finally {
    await old.close()
    writeFileSync(idPath, savedId)
    if (savedVault !== null) writeFileSync(vaultPath, savedVault)
  }
}

// Lists `id` through the active library and reads back its local bytes, verifying SHA-256.
async function readTitleBytes(node, id) {
  const rows = await node.search(id)
  assert.equal(rows.length, 1, `expected 1 row for ${id}, got ${rows.length}`)
  const entry = await node.findEntry(rows[0].key)
  assert.ok(entry, `entry missing for ${id}`)
  const core = await node.blobCore(entry.blobs)
  const chunks = []
  const { blockOffset, blockLength, byteOffset, byteLength } = entry.blob
  for (let i = blockOffset; i < blockOffset + blockLength; i++) {
    const blk = await core.get(i, { wait: false })
    assert.ok(blk, `missing local block ${i} for ${id}`)
    chunks.push(blk)
  }
  const bytes = Buffer.concat(chunks).subarray(byteOffset, byteOffset + byteLength)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  assert.equal(sha256, entry.sha256, `SHA-256 mismatch reading back ${id}`)
  return { entry, bytes, sha256 }
}

// The active store, which can be closed and opened again.
function activeStore(t) {
  const storage = tmp(t, 'new')
  let node = null
  t.after(() => node?.close().catch(() => {}))
  const start = async () => {
    await node?.close()
    node = await createNode({ storage, bootstrap: [], masterSeed: ACCOUNT })
    return node
  }
  start.storage = storage
  return start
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

// A run that cannot read one channel of the old folder stops before its finishing save. The titles that the library
// already holds must be saved by then, also when there is nothing to copy.
test('a title already in the library stays deleted when an empty copy plan stops early', async (t) => {
  const { dir, ops } = await oldFolder(t, { ids: FILMS.slice(0, 1) })
  const damaged = await addDamagedChannel(dir)
  const start = activeStore(t)
  let node = await start()
  await node.append(ops[0])
  const first = await node.migrateLocalLibrary({ legacyDirs: [dir] })
  assert.equal(first.copied, 0, 'control: the copy plan is empty')
  assert.equal(first.skipped, 1, 'control: the reclaim saw the title in the library')
  assert.equal(first.errors.length, 1, 'control: only the damaged channel stops the run')
  assert.match(first.errors[0], new RegExp(`^legacy channel ${damaged.slice(0, 12)} read failed`))
  assert.deepEqual(first.dirs, [{ dir, complete: false }])
  // Only the finishing save writes the `unmigrated` count.
  const marker = markerOf(node, dir)
  const saved = existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')) : {}
  assert.equal('unmigrated' in saved, false, 'control: the run stopped before its finishing save')
  assert.deepEqual(await titlesOf(node, FILMS.slice(0, 1)), [1], 'control: the library has it')
  await deleteFilm(node, FILMS[0])
  assert.deepEqual(await titlesOf(node, FILMS.slice(0, 1)), [0], 'control: the user deleted it')
  node = await start()
  await node.migrateLocalLibrary({ legacyDirs: [dir] })
  assert.deepEqual(
    await titlesOf(node, FILMS.slice(0, 1)),
    [0],
    'a title deleted after a reclaim that stopped early comes back'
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

test('shared storeStamp fixture hash matches across engines', () => {
  assert.ok(legacy.storeStamp)
  assert.equal(hashStoreEntries(legacy.storeStamp.entries), legacy.storeStamp.hash)
})

// Proof (g): an unchanged finished folder causes no full scan on a later start.
test('an unchanged finished folder causes no new scan', async (t) => {
  const { dir } = await oldFolder(t)
  const start = activeStore(t)
  let node = await start()
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, 2)
  const marker = readMarker(node, dir)
  assert.equal(marker.unmigrated, 0)
  assert.ok(marker.store, 'finished marker carries store stamp')
  assert.equal(marker.titles.length, 2, 'finished marker keeps title fingerprints')
  // A full scan reads identity.json first, so it would fail if it rescanned.
  writeFileSync(join(dir, 'identity.json'), '{')
  node = await start()
  const res = await node.migrateLocalLibrary({ legacyDirs: [dir] })
  assert.equal(res.failed, 0)
  assert.equal(res.migrated, 0)
})

// Proof (a): incomplete title stays retryable; once completed, restart lists and plays it back.
test(
  'an incomplete title retries on restart and is listed and verified once complete',
  { timeout: 60_000 },
  async (t) => {
    const incId = 'imdb:tt9400010'
    const blk0 = randomBytes(4096)
    const blk1 = randomBytes(4096)
    const fullBytes = Buffer.concat([blk0, blk1])
    const fullHash = createHash('sha256').update(fullBytes).digest('hex')
    const folder = await oldFolder(t, { ids: FILMS.slice(0, 1) })
    await inOldFormer(folder, async (old) => {
      const core = old.store.get({ name: 'incomplete-blob-a' })
      await core.ready()
      await core.append(blk0)
      await old.append({
        type: 'announce',
        id: incId,
        title: 'Incomplete Film',
        size: fullBytes.length,
        sha256: fullHash,
        blobs: core.key.toString('hex'),
        blob: { blockOffset: 0, blockLength: 2, byteOffset: 0, byteLength: fullBytes.length }
      })
      await core.close()
    })
    const start = activeStore(t)
    let node = await start()
    const r1 = await node.migrateLocalLibrary({ legacyDirs: [folder.dir] })
    assert.equal(r1.failed, 0, 'one incomplete title must not fail the run')
    assert.equal(r1.migrated, 1, 'good title is still copied')
    assert.equal(r1.dirs[0].complete, false, 'folder with retryable title is not finished')
    assert.deepEqual(await titlesOf(node, [FILMS[0], incId]), [1, 0])
    const m1 = readMarker(node, folder.dir)
    assert.equal(m1.unmigrated, 1)
    assert.equal(m1.store, undefined, 'unfinished marker has no store stamp')
    assert.deepEqual(m1.missing, [{ id: incId, title: 'Incomplete Film', reason: 'incomplete' }])
    await node.close()

    // Complete the second block in the old store.
    await inOldFormer(folder, async (old) => {
      const core = old.store.get({ name: 'incomplete-blob-a' })
      await core.ready()
      await core.append(blk1)
      await core.close()
    })

    node = await start()
    const r2 = await node.migrateLocalLibrary({ legacyDirs: [folder.dir] })
    assert.equal(r2.failed, 0)
    assert.equal(r2.migrated, 1)
    assert.equal(r2.dirs[0].complete, true)
    const got = await readTitleBytes(node, incId)
    assert.deepEqual(got.bytes, fullBytes)
    assert.equal(got.sha256, fullHash)
    const m2 = readMarker(node, folder.dir)
    assert.equal(m2.unmigrated, 0)
    assert.deepEqual(m2.missing, [])
    assert.ok(m2.store)
  }
)

// Proof (b): checksum-failed title stays retryable; unrepaired restart stays unlisted; repaired restart lists and verifies.
test(
  'a checksum-failed title stays unlisted until repaired, then lists and verifies on restart',
  { timeout: 60_000 },
  async (t) => {
    const badId = 'imdb:tt9400011'
    const goodBytes = randomBytes(9000)
    const badBytes = Buffer.alloc(9000, 0xee)
    const goodHash = createHash('sha256').update(goodBytes).digest('hex')
    const folder = await oldFolder(t, { ids: FILMS.slice(0, 1) })
    let goodOp
    let badKey
    await inOldFormer(folder, async (old) => {
      goodOp = await old.put({ id: badId, title: 'Tampered Film' }, Readable.from([goodBytes]))
      const badOp = await old.put(
        { id: 'imdb:tt9400098', title: 'Wrong Bytes' },
        Readable.from([badBytes])
      )
      await old.append({ ...goodOp, blobs: badOp.blobs, blob: badOp.blob })
      const rows = await old.search(badId)
      badKey = rows[0].key
    })
    const start = activeStore(t)
    let node = await start()
    const r1 = await node.migrateLocalLibrary({ legacyDirs: [folder.dir] })
    assert.equal(r1.failed, 0)
    assert.equal(r1.migrated, 1, 'good title copied')
    assert.equal(r1.dirs[0].complete, false)
    assert.deepEqual(await titlesOf(node, [FILMS[0], badId]), [1, 0])
    const m1 = readMarker(node, folder.dir)
    assert.equal(m1.unmigrated, 1)
    assert.equal(m1.store, undefined)
    assert.deepEqual(m1.missing, [{ id: badId, title: 'Tampered Film', reason: 'checksum' }])

    // Restart without repair: still unlisted and still retryable.
    node = await start()
    const r2 = await node.migrateLocalLibrary({ legacyDirs: [folder.dir] })
    assert.equal(r2.failed, 0)
    assert.equal(r2.migrated, 0)
    assert.equal(r2.dirs[0].complete, false)
    assert.deepEqual(await titlesOf(node, [FILMS[0], badId]), [1, 0])
    assert.deepEqual(readMarker(node, folder.dir).missing, [
      { id: badId, title: 'Tampered Film', reason: 'checksum' }
    ])
    await node.close()

    // Repair the entry in the old store so its bytes match its announced SHA-256.
    await inOldFormer(folder, async (old) => {
      await old.remove(badKey)
      await old.append(goodOp)
    })

    node = await start()
    const r3 = await node.migrateLocalLibrary({ legacyDirs: [folder.dir] })
    assert.equal(r3.failed, 0)
    assert.equal(r3.migrated, 1)
    assert.equal(r3.dirs[0].complete, true)
    const got = await readTitleBytes(node, badId)
    assert.deepEqual(got.bytes, goodBytes)
    assert.equal(got.sha256, goodHash)
    const m3 = readMarker(node, folder.dir)
    assert.equal(m3.unmigrated, 0)
    assert.ok(m3.store)
  }
)

// Proof (c), (d), (e): late title after finished marker lists and verifies; deleted title stays gone across
// rescans caused by (a), (b), and (c) in the same folder; old folder media bytes and user files stay identical.
test(
  'late title, retries, deleted title and old-folder immutability hold together in one folder',
  { timeout: 90_000 },
  async (t) => {
    const incId = 'imdb:tt9400012'
    const badId = 'imdb:tt9400013'
    const lateId = 'imdb:tt9400014'
    const keptFile = 'staging/keep.bin'
    const keptPayload = randomBytes(4096)
    const incBlk0 = randomBytes(4096)
    const incBlk1 = randomBytes(4096)
    const incFull = Buffer.concat([incBlk0, incBlk1])
    const incHash = createHash('sha256').update(incFull).digest('hex')
    const badGoodBytes = randomBytes(9000)
    const badGoodHash = createHash('sha256').update(badGoodBytes).digest('hex')
    const lateBytes = randomBytes(9000)
    const lateHash = createHash('sha256').update(lateBytes).digest('hex')

    const folder = await oldFolder(t, { ids: FILMS, files: { [keptFile]: keptPayload } })
    let badGoodOp
    let badKey
    await inOldFormer(folder, async (old) => {
      const core = old.store.get({ name: 'incomplete-blob-d' })
      await core.ready()
      await core.append(incBlk0)
      await old.append({
        type: 'announce',
        id: incId,
        title: 'Incomplete D',
        size: incFull.length,
        sha256: incHash,
        blobs: core.key.toString('hex'),
        blob: { blockOffset: 0, blockLength: 2, byteOffset: 0, byteLength: incFull.length }
      })
      await core.close()

      badGoodOp = await old.put({ id: badId, title: 'Bad D' }, Readable.from([badGoodBytes]))
      const wrongOp = await old.put(
        { id: 'imdb:tt9400097', title: 'Wrong' },
        Readable.from([Buffer.alloc(9000, 0xdd)])
      )
      await old.append({ ...badGoodOp, blobs: wrongOp.blobs, blob: wrongOp.blob })
      badKey = (await old.search(badId))[0].key
    })

    // Snapshot original film 1 bytes in old store for proof (e).
    const film1Before = await inOldFormer(folder, (old) => readTitleBytes(old, FILMS[1]))

    const start = activeStore(t)
    let node = await start()
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 2)
    // User deletes FILMS[0] from the active library.
    await deleteFilm(node, FILMS[0])
    assert.deepEqual(await titlesOf(node, FILMS), [0, 1])
    await node.close()

    // (a) Complete incId -> restart: incId appears & verifies, deleted FILMS[0] stays gone.
    await inOldFormer(folder, async (old) => {
      const core = old.store.get({ name: 'incomplete-blob-d' })
      await core.ready()
      await core.append(incBlk1)
      await core.close()
    })
    node = await start()
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 1)
    assert.deepEqual((await readTitleBytes(node, incId)).bytes, incFull)
    assert.equal((await titlesOf(node, [FILMS[0]]))[0], 0, 'deleted title stays gone after (a)')
    await node.close()

    // (b) Repair badId -> restart: badId appears & verifies, deleted FILMS[0] stays gone, folder finishes.
    await inOldFormer(folder, async (old) => {
      await old.remove(badKey)
      await old.append(badGoodOp)
    })
    node = await start()
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 1)
    assert.equal((await readTitleBytes(node, badId)).sha256, badGoodHash)
    assert.equal((await titlesOf(node, [FILMS[0]]))[0], 0, 'deleted title stays gone after (b)')
    assert.ok(readMarker(node, folder.dir).store, 'folder is now finished with store stamp')
    await node.close()

    // (c) Late title saved after finished marker -> restart: lateId appears & verifies, deleted FILMS[0] stays gone.
    await inOldFormer(folder, async (old) => {
      const op = await old.put({ id: lateId, title: 'Late Film' }, Readable.from([lateBytes]))
      await old.append(op)
    })
    node = await start()
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 1)
    const lateGot = await readTitleBytes(node, lateId)
    assert.deepEqual(lateGot.bytes, lateBytes)
    assert.equal(lateGot.sha256, lateHash)
    assert.deepEqual(
      await titlesOf(node, [FILMS[0], FILMS[1], incId, badId, lateId]),
      [0, 1, 1, 1, 1]
    )

    // Second restart makes no duplicate.
    node = await start()
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 0)
    assert.deepEqual(
      await titlesOf(node, [FILMS[0], FILMS[1], incId, badId, lateId]),
      [0, 1, 1, 1, 1]
    )
    await node.close()

    // (e) Old folder user file and original media bytes stay identical.
    assert.deepEqual(readFileSync(join(folder.dir, keptFile)), keptPayload)
    const film1After = await inOldFormer(folder, (old) => readTitleBytes(old, FILMS[1]))
    assert.deepEqual(film1After.bytes, film1Before.bytes)
  }
)

// Proof (f): refused marker write (history fallback) still preserves deleted titles and retries incomplete titles.
test(
  'refused marker write keeps deleted titles gone and retries incomplete titles on restart',
  { timeout: 60_000 },
  async (t) => {
    const incId = 'imdb:tt9400015'
    const blk0 = randomBytes(4096)
    const blk1 = randomBytes(4096)
    const fullBytes = Buffer.concat([blk0, blk1])
    const fullHash = createHash('sha256').update(fullBytes).digest('hex')
    const folder = await oldFolder(t, { ids: FILMS.slice(0, 1) })
    await inOldFormer(folder, async (old) => {
      const core = old.store.get({ name: 'incomplete-blob-f' })
      await core.ready()
      await core.append(blk0)
      await old.append({
        type: 'announce',
        id: incId,
        title: 'Incomplete F',
        size: fullBytes.length,
        sha256: fullHash,
        blobs: core.key.toString('hex'),
        blob: { blockOffset: 0, blockLength: 2, byteOffset: 0, byteLength: fullBytes.length }
      })
      await core.close()
    })

    const start = activeStore(t)
    let node = await start()
    const restore = patchFs(t, 'renameSync', (real, from, to) => {
      if (String(to).includes('.migrated-to-')) throw new Error('marker refused')
      return real(from, to)
    })
    await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })
    assert.equal(existsSync(markerOf(node, folder.dir)), false, 'marker write was refused')
    assert.deepEqual(await titlesOf(node, [FILMS[0], incId]), [1, 0])
    await deleteFilm(node, FILMS[0])
    await node.close()

    await inOldFormer(folder, async (old) => {
      const core = old.store.get({ name: 'incomplete-blob-f' })
      await core.ready()
      await core.append(blk1)
      await core.close()
    })

    // Even while marker writes remain refused, history fallback keeps FILMS[0] deleted and retries incId.
    node = await start()
    await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })
    restore()
    assert.equal((await titlesOf(node, [FILMS[0]]))[0], 0, 'deleted title stays gone via history')
    assert.deepEqual((await readTitleBytes(node, incId)).bytes, fullBytes)
  }
)

async function checkV2LateSave(t, offset) {
  const lateId = 'imdb:tt9400016'
  const lateBytes = randomBytes(9000)
  const lateHash = createHash('sha256').update(lateBytes).digest('hex')
  const folder = await oldFolder(t)
  const start = activeStore(t)
  let node = await start()
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 2)
  assert.ok(existsSync(folder.dir), 'the old folder stays')
  await deleteFilm(node, FILMS[0])
  const to = node.status().channel
  const path = markerOf(node, folder.dir)
  await node.close()

  await inOldFormer(folder, async (old) => {
    const op = await old.put({ id: lateId, title: 'Late V2' }, Readable.from([lateBytes]))
    await old.append(op)
  })

  // Model the released marker against the closed store, independent of filesystem precision.
  const at = readStoreStamp(folder.dir).maxMtimeMs + offset
  writeFileSync(
    path,
    JSON.stringify({ version: 2, to, at, copied: 2, locked: 0, holdsActive: false, unmigrated: 0 })
  )

  node = await start()
  assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 1)
  assert.deepEqual(await titlesOf(node, [FILMS[0], FILMS[1], lateId]), [0, 1, 1])
  assert.equal((await readTitleBytes(node, lateId)).sha256, lateHash)
  const m = readMarker(node, folder.dir)
  assert.equal(m.version, 3)
  assert.equal(m.unmigrated, 0)
  assert.equal(m.store, readStoreStamp(folder.dir).hash)
  await node.close()

  // A rescan would read the broken identity and report a failure.
  writeFileSync(join(folder.dir, 'identity.json'), '{')
  node = await start()
  assert.equal((await node.migrateLocalLibrary({ legacyDirs: [folder.dir] })).failed, 0)
  assert.deepEqual(await titlesOf(node, [FILMS[0], FILMS[1], lateId]), [0, 1, 1])
}

test(
  'released v2 marker copies late title without resurrecting a deleted title via active channel log',
  { timeout: 60_000 },
  async (t) => {
    await checkV2LateSave(t, -1)
  }
)

test('released v2 late save with equal mtime upgrades once', { timeout: 60_000 }, async (t) => {
  await checkV2LateSave(t, 0)
})

test('released v2 late save after clock rollback upgrades once', { timeout: 60_000 }, async (t) => {
  await checkV2LateSave(t, 60_000)
})

// Released v2 marker with an incomplete local channel log: never resurrects a deleted title;
// names unknown titles once in the marker and finishes so later unchanged starts do not rescan.
test(
  'released v2 marker with incomplete local channel log never resurrects deleted titles',
  { timeout: 60_000 },
  async (t) => {
    const lateId = 'imdb:tt9400017'
    const folder = await oldFolder(t)
    const start = activeStore(t)
    let node = await start()
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })).migrated, 2)
    assert.ok(existsSync(folder.dir), 'the old folder stays')
    await deleteFilm(node, FILMS[0])
    const to = node.status().channel
    writeFileSync(
      markerOf(node, folder.dir),
      JSON.stringify({
        version: 2,
        to,
        at: 1,
        copied: 2,
        locked: 0,
        holdsActive: false,
        unmigrated: 0
      })
    )
    await node.close()

    await inOldFormer(folder, async (old) => {
      const op = await old.put(
        { id: lateId, title: 'Late Unknown' },
        Readable.from([randomBytes(9000)])
      )
      await old.append(op)
    })

    node = await start()
    // Drop block 0 of the active channel's local writer core so the oplog is incomplete.
    const localCore = node.channel?.local
    assert.ok(localCore && localCore.length > 0, 'control: active local writer core has blocks')
    await localCore.clear(0, 1)

    const r1 = await node.reclaimLegacyStorage({ legacyDirs: [folder.dir] })
    assert.equal(r1.migrated, 0, 'unknown titles must not be copied when local log is incomplete')
    assert.deepEqual(await titlesOf(node, [FILMS[0], FILMS[1], lateId]), [0, 1, 0])
    const m = readMarker(node, folder.dir)
    assert.equal(m.version, 3)
    assert.equal(m.unmigrated, 0)
    assert.ok(m.store, 'finished marker writes store stamp so unchanged restarts do not rescan')
    const unknownIds = m.missing
      .filter((x) => x.reason === 'unknown')
      .map((x) => x.id)
      .sort()
    assert.deepEqual(unknownIds, [FILMS[0], lateId].sort())

    // Next unchanged start does not rescan.
    writeFileSync(join(folder.dir, 'identity.json'), '{')
    node = await start()
    assert.equal((await node.migrateLocalLibrary({ legacyDirs: [folder.dir] })).failed, 0)
  }
)

const CREATOR = 'youtube:UCSJ4gkVC6NrvII8umztf0Ow'
const LATE = 'imdb:tt9400018'
const SECOND = 'imdb:tt9400019'
const HELD = 'imdb:tt9400020'
const SHOWN = [...FILMS, LATE, SECOND]

// An old folder that an older build copied before: the library had both films, and the user then deleted the first.
// LATE was saved in the folder after that copy, and SECOND is in another old channel of it; neither was ever copied.
// HELD is in that other channel too, and the library has it. The folder also follows a creator that no import took yet.
async function copiedFolder(t, { version = 2, ids = [...FILMS, LATE], second = [] } = {}) {
  const folder = await oldFolder(t, { ids, second })
  const { dir, ops, secondOps, former } = folder
  const start = activeStore(t)
  let node = await start()
  const copied = ops.filter((op) => FILMS.includes(op.id))
  for (const op of copied) await node.append(op)
  for (const op of secondOps) if (op.id === HELD) await node.append(op)
  if (copied.length > 0) await deleteFilm(node, FILMS[0])
  const path = markerOf(node, dir)
  const to = node.status().channel
  writeFileSync(
    path,
    JSON.stringify({
      version,
      to,
      at: 1,
      copied: copied.length,
      locked: 0,
      unmigrated: 0,
      ...(version === 3 ? { titles: copied.map(migrateHelpers.entryFingerprint) } : {})
    })
  )
  const discoverIn = (storage) =>
    createDiscover({
      storage,
      fetchBytes: async () => {
        throw new Error('unexpected network fetch')
      }
    })
  const channelId = CREATOR.slice('youtube:'.length)
  const followIn = (storage) =>
    discoverIn(storage).followCreator({
      source: 'youtube',
      channelId,
      name: 'Old Creator',
      url: `https://www.youtube.com/channel/${channelId}`
    })
  await followIn(dir)
  const discover = discoverIn(tmp(t, 'discover'))
  let imports = 0
  let brokenReads = 0
  return {
    folder,
    dir,
    path,
    to,
    start,
    formerKey: JSON.parse(former).founded,
    followIn,
    marker: () => JSON.parse(readFileSync(path, 'utf8')),
    // A version 3 marker that still needs the channel log.
    flag: (fields) =>
      writeFileSync(
        path,
        JSON.stringify({ version: 3, to, at: 1, titles: [], checkLog: true, ...fields })
      ),
    unfollow: () => discover.unfollowCreator(CREATOR),
    // `gap`: this device does not hold every block of the channel log during this start. `broken`: it cannot be read.
    async reclaim({ gap = false, broken = false, dirs = [dir] } = {}) {
      node = await start()
      if (gap) node.channel.local.has = async () => false
      if (broken) {
        node.channel.system.bee.core.has = async () => {
          brokenReads++
          throw new Error('the log cannot be read')
        }
      }
      const { migrated } = await node.reclaimLegacyStorage({
        legacyDirs: dirs,
        importDiscoverFollows: (oldDir) => {
          imports++
          return discover.importLegacyFollows(oldDir)
        }
      })
      return {
        migrated,
        titles: await titlesOf(node, SHOWN),
        imports,
        follows: discover.listCreators().creators.length
      }
    },
    brokenReads: () => brokenReads,
    // What the running node reports for one more copy of the folder.
    errors: async () => (await node.migrateLocalLibrary({ legacyDirs: [dir] })).errors
  }
}

const noSpace = (t) => freeSpace(t, () => MARGIN - 1)
// The store refuses to open while its device file names another platform.
const noOpen = (t, { dir }) => {
  const file = join(dir, 'corestore', 'CORESTORE')
  const aside = join(dir, 'CORESTORE.aside')
  renameSync(file, aside)
  writeFileSync(file, 'device/platform=other\n')
  return () => renameSync(aside, file)
}
const noMarkerWrite = (t, { path }) =>
  patchFs(t, 'renameSync', (real, from, to) => {
    if (String(to) === path) throw new Error('the marker cannot be written')
    return real(from, to)
  })
// Every marker that is saved in the old folder from now on.
const markerSaves = (t, { path }) => {
  const saves = []
  patchFs(t, 'renameSync', (real, from, to) => {
    if (String(to) === path) saves.push(JSON.parse(readFileSync(from, 'utf8')))
    return real(from, to)
  })
  return saves
}
// The channel with the films has a head record that cannot be decoded.
const noChannel = async ({ dir, formerKey }) => {
  const setHead = async (value) => {
    const store = new Corestore(
      new CoreStorage(join(dir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
    )
    const core = store.get({ key: Buffer.from(formerKey, 'hex'), active: false })
    await core.ready()
    const before = await core.getUserData('autobee/head')
    await core.setUserData('autobee/head', value)
    await store.close()
    return before
  }
  const head = await setHead(Buffer.from([0xff]))
  assert.ok(head, 'control: the channel had a head record')
  return () => setHead(head)
}

for (const [name, block, starts] of [
  ['one start without free space', noSpace, 1],
  ['two starts without free space', noSpace, 2],
  ['one start in which the old folder does not open', noOpen, 1]
]) {
  test(
    `a deleted title of a version 2 folder stays deleted after its follows came in first: ${name}`,
    { timeout: 120_000 },
    async (t) => {
      const old = await copiedFolder(t)
      const unblock = block(t, old)
      const flags = []
      for (let i = 0; i < starts; i++) {
        assert.deepEqual(await old.reclaim(), {
          migrated: 0,
          titles: [0, 1, 0, 0],
          imports: 1,
          follows: 1
        })
        flags.push(old.marker().checkLog)
      }
      unblock()
      const copied = await old.reclaim()
      assert.deepEqual(copied, { migrated: 1, titles: [0, 1, 1, 0], imports: 1, follows: 1 })
      assert.deepEqual(flags, Array(starts).fill(true))
      const { store, checkLog } = old.marker()
      assert.ok(store, 'the folder is finished')
      assert.equal(checkLog, undefined)
    }
  )
}

test(
  'a deleted title of an unreadable old channel stays deleted after another channel was copied',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t, { second: [HELD, SECOND] })
    const repair = await noChannel(old)
    const saves = markerSaves(t, old)
    const first = await old.reclaim()
    const flags = saves.map((marker) => marker.checkLog)
    assert.deepEqual([first.migrated, first.titles], [1, [0, 1, 0, 1]])
    await repair()
    const second = await old.reclaim()
    assert.deepEqual([second.migrated, second.titles], [1, [0, 1, 1, 1]])
    // Before the copy, after it, and with the follows.
    assert.deepEqual(flags, [true, true, true])
  }
)

test(
  'a version 2 folder that was read whole does not need the channel log again',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t)
    // Room to open the folder, not to copy.
    const restore = freeSpace(t, () => MARGIN)
    assert.deepEqual((await old.reclaim()).titles, [0, 1, 0, 0])
    restore()
    assert.deepEqual((await old.reclaim({ gap: true })).titles, [0, 1, 1, 0])
  }
)

test(
  'a version 2 folder that was read whole has no log flag after its first copied title',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t, { ids: [LATE] })
    const saves = markerSaves(t, old)
    assert.deepEqual((await old.reclaim()).titles, [0, 0, 1, 0])
    assert.deepEqual(saves[0].titles.length, 1, 'control: the save after the copy')
    assert.deepEqual(
      saves.filter((marker) => marker.checkLog !== undefined),
      []
    )
  }
)

test(
  'a folder that still needs the channel log waits while that log is incomplete',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t)
    old.flag({ follows: true })
    const before = readFileSync(old.path, 'utf8')
    const waiting = await old.reclaim({ gap: true })
    const errors = await old.errors()
    assert.deepEqual([waiting.migrated, waiting.titles], [0, [0, 1, 0, 0]])
    assert.equal(readFileSync(old.path, 'utf8'), before)
    assert.equal(errors.length, 1)
    assert.match(errors[0], /channel log is not complete/)
    const copied = await old.reclaim()
    assert.deepEqual([copied.migrated, copied.titles, copied.imports], [1, [0, 1, 1, 0], 0])
  }
)

test(
  'a folder that waits for the channel log still gets its follows, once',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t)
    old.flag()
    const waiting = { migrated: 0, titles: [0, 1, 0, 0], imports: 1, follows: 1 }
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await old.reclaim({ gap: true }), waiting)
      const { checkLog, follows } = old.marker()
      assert.deepEqual({ checkLog, follows }, { checkLog: true, follows: true })
    }
  }
)

test(
  'a channel log that cannot be read does not stop the other old folders',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t)
    old.flag({ follows: true })
    const other = await oldFolder(t, { ids: [SECOND] })
    await old.followIn(other.dir)
    assert.deepEqual(await old.reclaim({ broken: true, dirs: [old.dir, other.dir] }), {
      migrated: 1,
      titles: [0, 1, 0, 1],
      imports: 1,
      follows: 1
    })
    assert.equal(old.brokenReads(), 1, 'control: the read of the log threw')
    const errors = await old.errors()
    assert.equal(errors.length, 1)
    assert.match(errors[0], /channel log is not complete/)
  }
)

test(
  'a title that only a marker with the log flag names stays deleted',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t, { ids: [...FILMS, LATE, SECOND] })
    const late = old.folder.ops.find((op) => op.id === LATE)
    // Neither the library nor its log has LATE.
    old.flag({ follows: true, titles: [migrateHelpers.entryFingerprint(late)] })
    assert.deepEqual((await old.reclaim({ gap: true })).titles, [0, 1, 0, 0])
    assert.deepEqual((await old.reclaim()).titles, [0, 1, 0, 1])
  }
)

test(
  'a folder that still needs the channel log is copied, also when its store did not change',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t)
    old.flag({ follows: true, unmigrated: 0, store: readStoreStamp(old.dir).hash })
    const { migrated, titles } = await old.reclaim()
    assert.deepEqual([migrated, titles], [1, [0, 1, 1, 0]])
  }
)

test(
  'the follows of a version 2 folder come in once, also when the folder moves after a failed copy',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t)
    noSpace(t)
    const first = await old.reclaim()
    old.unfollow()
    const moved = join(tmp(t, 'moved'), 'old')
    renameSync(old.dir, moved)
    const second = await old.reclaim({ dirs: [moved] })
    assert.deepEqual([first.imports, first.follows], [1, 1])
    assert.deepEqual([second.imports, second.follows], [1, 0])
  }
)

test(
  'an announce that the library replaced still comes in from another folder',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t, { ids: FILMS })
    const other = await oldFolder(t, { ids: [LATE] })
    noMarkerWrite(t, old)
    const node = await old.start()
    const [op] = other.ops
    const { blob } = op
    await node.append(op)
    // Same id, core and offset, so it takes the place of the first one. The log holds both.
    await node.append({
      ...op,
      size: op.size + 1,
      sha256: 'ef'.repeat(32),
      blob: { ...blob, blockLength: blob.blockLength + 1, byteLength: blob.byteLength + 1 }
    })
    assert.deepEqual(await titlesOf(node, [LATE]), [1], 'control: one of the two is listed')
    const refused = await node.migrateLocalLibrary({ legacyDirs: [old.dir] })
    assert.equal(refused.errors.length, 1)
    assert.match(refused.errors[0], /the marker cannot be written/)
    const history = JSON.parse(
      readFileSync(join(old.start.storage, '.reclaim-history.json'), 'utf8')
    )
    assert.deepEqual(
      history.titles.sort(),
      old.folder.ops.map(migrateHelpers.entryFingerprint).sort(),
      'the titles of the first folder, and no other title of the log'
    )
    writeFileSync(
      markerOf(node, other.dir),
      JSON.stringify({ version: 3, to: old.to, at: 1, titles: [] })
    )
    assert.equal((await node.migrateLocalLibrary({ legacyDirs: [other.dir] })).copied, 1)
  }
)

test(
  'a deleted title that came in from another folder does not come back from an old channel that was unreadable',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t, { ids: FILMS })
    const other = await oldFolder(t, { ids: [] })
    const bytes = randomBytes(9000)
    let late
    for (const folder of [old.folder, other]) {
      await inOldFormer(folder, async (node) => {
        late = await node.put({ id: LATE, title: 'Late' }, Readable.from([bytes]))
        await node.append(late)
      })
    }
    const repair = await noChannel(old)
    let node = await old.start()
    const first = await node.migrateLocalLibrary({ legacyDirs: [old.dir, other.dir] })
    assert.equal(first.errors.length, 1)
    assert.ok(
      first.errors[0].startsWith(`legacy channel ${old.formerKey.slice(0, 12)} read failed`),
      first.errors[0]
    )
    assert.equal(first.copied, 1)
    assert.deepEqual(
      [old.marker().version, readMarker(node, other.dir).titles],
      [2, [migrateHelpers.entryFingerprint(late)]],
      'the title came in from the readable folder'
    )
    await deleteFilm(node, LATE)
    await node.close()
    await repair()
    node = await old.start()
    const res = await node.migrateLocalLibrary({ legacyDirs: [old.dir] })
    assert.deepEqual([res.copied, res.errors], [0, []])
    assert.deepEqual(await titlesOf(node, SHOWN), [0, 1, 0, 0])
  }
)

for (const [name, opts, titles, block] of [
  ['a finished version 2 folder with nothing left to copy', { ids: FILMS }, [0, 1, 0, 0]],
  ['a finished version 2 folder without titles', { ids: [] }, [0, 0, 0, 0]],
  ['a version 2 folder with a title to copy', {}, [0, 1, 1, 0]],
  ['a version 2 folder that refuses writes', { ids: FILMS }, [0, 1, 0, 0], noMarkerWrite],
  ['a version 3 folder that is not copied for free space', { version: 3 }, [0, 1, 0, 0], noSpace]
]) {
  test(
    `${name} gets its follows on the first start, only once, and becomes finished`,
    { timeout: 120_000 },
    async (t) => {
      const old = await copiedFolder(t, opts)
      const unblock = block?.(t, old)
      const first = await old.reclaim()
      assert.deepEqual([first.titles, first.imports, first.follows], [titles, 1, 1])
      // A creator that the user unfollows does not come back.
      old.unfollow()
      const second = await old.reclaim()
      assert.deepEqual([second.titles, second.imports, second.follows], [titles, 1, 0])
      unblock?.()
      const third = await old.reclaim()
      assert.deepEqual([third.titles[0], third.imports, third.follows], [0, 1, 0])
      assert.ok(old.marker().store, 'the folder is finished')
    }
  )
}

test(
  'a version 2 folder that refuses writes still gives a title that was never copied',
  { timeout: 120_000 },
  async (t) => {
    const old = await copiedFolder(t)
    noMarkerWrite(t, old)
    // The first start keeps the titles that it read beside the store, and the next one copies.
    assert.deepEqual((await old.reclaim()).titles, [0, 1, 0, 0])
    assert.deepEqual((await old.reclaim()).titles, [0, 1, 1, 0])
  }
)

// CI overlays this test on the base revision without copying the new fixture.
test('shared fixture includes old folder marker cases', () => {
  assert.ok(Array.isArray(legacy.markers) && legacy.markers.length > 0)
})

for (const { name, marker, migrated, finished } of legacy.markers ?? []) {
  test(`old folder marker: ${name}`, async (t) => {
    const { dir, ops } = await oldFolder(t, { ids: FILMS.slice(0, 1) })
    const node = await activeStore(t)()
    const to = node.status().channel
    const store = readStoreStamp(dir)?.hash || ''
    const text = (typeof marker === 'string' ? marker : JSON.stringify(marker))
      .replaceAll('$to', to)
      .replaceAll('$store', store)
      .replaceAll('$title', [ops[0].id, ops[0].sha256, ops[0].size].join('\\u0000'))
    writeFileSync(markerOf(node, dir), text)
    assert.equal((await node.reclaimLegacyStorage({ legacyDirs: [dir] })).migrated, migrated)
    if (finished) assert.equal(readFileSync(markerOf(node, dir), 'utf8'), text, 'not scanned')
    else {
      const after = readMarker(node, dir)
      assert.equal(after.unmigrated, 0, 'scanned, then finished')
      assert.ok(after.store, 'finished marker has store stamp')
    }
  })
}
