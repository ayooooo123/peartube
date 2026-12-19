// Clear Cache said 0 B while 349 MB stayed on a Pixel 5a: dead blob space in a `.blob` file that also held saved
// media, 68 rotated RocksDB info logs, and the Rust engine's art cache. Every class of byte the node stores is either
// freed by Clear Cache or kept and shown in the storage breakdown under a named category.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createNode } from '../src/index.js'
import { isDirScanSupported } from '../src/node/safe-dir-scan.js'

const KiB = 1024
const OWNED_BYTES = 1024 * KiB
const SCRATCH_BLOCKS = 384 // 3 MiB of 8 KiB blocks: each over hypercore-storage's 4096-byte minBlobSize

function treeBytes(path) {
  const st = lstatSync(path)
  if (st.isSymbolicLink()) return 0
  if (!st.isDirectory()) return st.size
  let sum = 0
  for (const name of readdirSync(path)) sum += treeBytes(join(path, name))
  return sum
}

const blobFileBytes = (dir) =>
  readdirSync(join(dir, 'corestore', 'db'))
    .filter((f) => f.endsWith('.blob'))
    .reduce((sum, f) => sum + lstatSync(join(dir, 'corestore', 'db', f)).size, 0)

const oldLogs = (dbDir) => readdirSync(dbDir).filter((f) => f.startsWith('LOG.old.'))

// One row per storage class: the path as the app's own code names it, what Clear Cache does to it, and the
// breakdown category that counts it while it stays.
const ROWS = [
  { path: 'corestore/db/LOG.old.1700000000000001', bytes: 48 * KiB, expect: 'removed' },
  { path: 'corestore/db/LOG.old.1700000000000002', bytes: 48 * KiB, expect: 'removed' },
  { path: 'account-store/db/LOG.old.1700000000000001', bytes: 32 * KiB, expect: 'removed' },
  { path: 'meta-art-cache/0123abcd.bin', bytes: 40 * KiB, expect: 'removed' },
  { path: 'tmp/partial.part', bytes: 24 * KiB, expect: 'removed' },
  { path: 'meta-card-cache/0123abcd.card.tmp-lost', bytes: 8 * KiB, expect: 'removed' },
  { path: 'staging/Artist - Song.flac', bytes: 96 * KiB, expect: 'kept', category: 'downloads' },
  {
    path: '.slsk-job-7f3a/Artist - Song.flac',
    bytes: 80 * KiB,
    expect: 'kept',
    category: 'unfinished'
  },
  { path: 'soulseek-jobs.json', bytes: 2 * KiB, expect: 'kept', category: 'unfinished' },
  { path: 'meta-channel.json', bytes: 1 * KiB, expect: 'kept', category: 'appData' },
  { path: 'vault.enc', bytes: 4 * KiB, expect: 'kept', category: 'account' },
  { path: 'my-notes.txt', bytes: 3 * KiB, expect: 'kept', category: 'unknown' }
]

test('Clear Cache frees every removable storage class, keeps user data, and the breakdown names every byte', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-clear-classes-'))
  // As the phone app opens its node: a suspendable worklet.
  let node = await createNode({ storage: dir, bootstrap: [], worklet: true })
  t.after(async () => {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  // Dead blob space beside saved media: blocks a cleared core leaves in the `.blob` file that also holds an owned
  // file's blocks. Its compaction frees only wholly dead files, so this stays unless the live blobs are copied out.
  const scratch = node.store.get({ name: 'scratch' })
  await scratch.ready()
  await scratch.append(Array.from({ length: SCRATCH_BLOCKS }, () => randomBytes(8 * KiB)))
  await node.publish(
    { id: 'imdb:tt7700001', title: 'Owned Film' },
    Readable.from([randomBytes(OWNED_BYTES)])
  )
  await node.gcStorage({ full: false })
  await scratch.clear(0, SCRATCH_BLOCKS)
  await scratch.close()
  const deadAndLive = blobFileBytes(dir)
  assert.ok(
    deadAndLive >= OWNED_BYTES + SCRATCH_BLOCKS * 8 * KiB,
    `blob files hold both (${deadAndLive})`
  )

  for (const row of ROWS) {
    mkdirSync(join(dir, row.path, '..'), { recursive: true })
    writeFileSync(join(dir, row.path), randomBytes(row.bytes))
  }

  // A cast on a nearly full disk waits on its clear and has no room for a copy: that clear never copies.
  await node.clearCache(null, { copyBlobs: false })
  assert.ok(blobFileBytes(dir) >= deadAndLive - 64 * KiB, 'the cast clear copied no live blobs')

  const res = await node.clearCache(null)
  const left = blobFileBytes(dir)
  assert.ok(
    left < OWNED_BYTES + 256 * KiB,
    `Clear Cache freed the dead blob space (${left} of ${deadAndLive} left)`
  )
  assert.ok(
    res.reclaimedBytes >= SCRATCH_BLOCKS * 8 * KiB,
    `reported as freed (${res.reclaimedBytes})`
  )
  for (const row of ROWS) {
    assert.equal(
      existsSync(join(dir, row.path)),
      row.expect === 'kept',
      `${row.path}: ${row.expect}`
    )
  }
  assert.ok(!existsSync(join(dir, 'meta-art-cache')), 'the ownerless art cache folder is gone')
  const film = (await node.search(null)).find((r) => r.id === 'imdb:tt7700001')
  assert.ok(film?.local, 'the saved film stays on the device')

  if (isDirScanSupported()) {
    const report = await node.storageBreakdown()
    const byId = Object.fromEntries((report.categories || []).map((c) => [c.id, c.bytes]))
    for (const row of ROWS.filter((r) => r.expect === 'kept')) {
      assert.ok((byId[row.category] || 0) >= row.bytes, `${row.path} counted under ${row.category}`)
    }
    assert.ok((byId.saved || 0) >= OWNED_BYTES * 0.9, `the saved film counted (${byId.saved})`)
    assert.ok(!byId.volunteer, 'no volunteer cache left')
    const sum = Object.values(byId).reduce((a, b) => a + b, 0)
    assert.equal(sum, report.storageBytes, 'the categories add up to the storage folder')
    const onDisk = treeBytes(dir)
    assert.ok(
      Math.abs(onDisk - report.storageBytes) <= 64 * KiB,
      `the total matches the disk (${onDisk})`
    )
  }

  // Reopen: RocksDB rotates its info log at each open, and the node keeps one old log, so they cannot pile up.
  await node.close()
  for (let i = 0; i < 4; i++)
    writeFileSync(join(dir, 'corestore', 'db', `LOG.old.170000000000001${i}`), 'x')
  node = await createNode({ storage: dir, bootstrap: [], worklet: true })
  assert.ok(oldLogs(join(dir, 'corestore', 'db')).length <= 1, 'one old info log kept at open')
})

test('Remove all saved media frees this device only: entries stay listed and no channel op is written', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-remove-saved-'))
  const node = await createNode({ storage: dir, bootstrap: [], worklet: true })
  t.after(async () => {
    await node.close()
    rmSync(dir, { recursive: true, force: true })
  })
  // A is most of the blob bytes, so freeing it leaves the file mostly dead and Clear Cache copies B out.
  const a = await node.publish(
    { id: 'imdb:tt7700011', title: 'Mine A' },
    Readable.from([randomBytes(3 * OWNED_BYTES)])
  )
  const b = await node.publish(
    { id: 'imdb:tt7700012', title: 'Mine B' },
    Readable.from([randomBytes(OWNED_BYTES)])
  )
  const keyOf = async (id) => (await node.search(null)).find((r) => r.id === id)
  const rowA = await keyOf('imdb:tt7700011')
  await node.pin(rowA.key, true)
  const ops = node.channel.local.length
  await node.gcStorage({ full: false })
  const before = blobFileBytes(dir)
  assert.ok(a && b && before >= 2 * OWNED_BYTES, `both files on disk (${before})`)

  assert.equal(typeof node.removeSavedMedia, 'function', 'the node offers Remove all saved media')
  // By default a file this channel published is kept: this device may hold its only copy.
  const first = await node.removeSavedMedia()
  assert.deepEqual(
    first.onlyCopy.map((r) => r.title).sort(),
    ['Mine A', 'Mine B'],
    'both owned files listed as only copies'
  )
  assert.equal((await node.pins()).length, 0, 'the pin is released')
  assert.ok((await keyOf('imdb:tt7700011')).local, 'an unticked owned file stays')

  // A ticked one is freed here, stays in the library, and nothing is unpublished.
  const second = await node.removeSavedMedia({ include: [rowA.key] })
  assert.deepEqual(
    second.onlyCopy.map((r) => r.title),
    ['Mine B']
  )
  const afterA = await keyOf('imdb:tt7700011')
  assert.ok(afterA, 'the entry is still listed')
  assert.equal(afterA.local, false, 'its bytes are gone from this device')
  assert.ok((await keyOf('imdb:tt7700012')).local, 'the unticked file stays')
  assert.equal(node.channel.local.length, ops, 'no channel op was written')
  assert.ok(
    blobFileBytes(dir) < before - 2 * OWNED_BYTES,
    `the freed blocks left the disk (${blobFileBytes(dir)})`
  )
})
