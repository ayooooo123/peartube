// The apps' remove (worklet `remove`, used by Android's "Remove from channel") deletes the copy this device staged
// for the item. Before, the copy stayed on disk with no library row, and Delete Copies could never reclaim it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createMirrorHost } from '../src/mirror.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const SIZE = 600 * 1024

test('remove deletes the staged copy of the removed item and keeps the others', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-remove-staged-'))
  const staging = join(storage, 'staging')
  mkdirSync(staging)
  for (const name of ['gone.mp4', 'kept.mp4']) writeFileSync(join(staging, name), randomBytes(SIZE))
  const node = await createNode({ storage, bootstrap: [] })
  const mirror = await createMirrorHost({ node, storage, acquirer: null, pollIntervalMs: 0 })
  t.after(async () => {
    await mirror.close()
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  let updates = 0
  const methods = createNodeMethods({
    current: async () => node,
    send: () => {},
    update: () => updates++,
    withDownload: (x) => x,
    getPeerApi: () => ({ storage, state: { mirror } }),
    ensureCast: async () => null,
    castOnLan: async () => null,
    getStorageContext: () => ({})
  })

  const entries = await node.search()
  const gone = entries.find((e) => e.title === 'gone')
  assert.ok(gone, 'startup imports the staged file')
  assert.equal((await mirror.stagedCopies()).files, 2)

  assert.deepEqual(await methods.remove({ key: gone.key }), { removed: true, key: gone.key })

  assert.equal(existsSync(join(staging, 'gone.mp4')), false, 'the removed staged copy is deleted')
  assert.ok(existsSync(join(staging, 'kept.mp4')), 'the other staged copy stays')
  assert.equal(
    (await node.search()).some((e) => e.title === 'gone'),
    false,
    'the item left the library'
  )
  assert.equal(
    (await mirror.stagedCopies()).files,
    1,
    'no staged copy is left without its library row'
  )
  assert.ok(updates > 0, 'the app is told to refresh')
})

test('remove keeps a different file that replaced the staged copy at the same path', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-remove-replaced-'))
  const staging = join(storage, 'staging')
  mkdirSync(staging)
  for (const name of ['resized.mp4', 'rewritten.mp4', 'same.mp4'])
    writeFileSync(join(staging, name), randomBytes(SIZE))
  const node = await createNode({ storage, bootstrap: [] })
  const mirror = await createMirrorHost({ node, storage, acquirer: null, pollIntervalMs: 0 })
  t.after(async () => {
    await mirror.close()
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  const entries = await node.search()
  const entry = (title) => {
    const e = entries.find((x) => x.title === title)
    assert.ok(e, `startup imports ${title}`)
    return e
  }
  const resized = entry('resized')
  const rewritten = entry('rewritten')
  const same = entry('same')

  // A different file now sits at each path and its import never ran, so the old ledger row stays.
  const resizedPath = join(staging, 'resized.mp4')
  writeFileSync(resizedPath, randomBytes(SIZE + 1))
  writeFileSync(`${resizedPath}.json`, '{}')
  // Same size and mtime, different bytes: only the hash tells them apart.
  const rewrittenPath = join(staging, 'rewritten.mp4')
  const { mtime } = statSync(rewrittenPath)
  writeFileSync(rewrittenPath, randomBytes(SIZE))
  utimesSync(rewrittenPath, mtime, mtime)
  writeFileSync(`${rewrittenPath}.json`, '{}')

  const fate = await mirror.forgetImported(
    [resized, rewritten, same].map(({ id, sha256 }) => ({ id, sha256 }))
  )
  assert.equal(fate.get(`${resized.id}/${resized.sha256}`), 'kept')
  assert.equal(fate.get(`${rewritten.id}/${rewritten.sha256}`), 'kept')
  assert.equal(fate.get(`${same.id}/${same.sha256}`), 'deleted')
  for (const p of [resizedPath, rewrittenPath]) {
    assert.ok(existsSync(p), 'the replacement file survives')
    assert.ok(existsSync(`${p}.json`), 'the replacement sidecar survives')
  }
  assert.equal(existsSync(join(staging, 'same.mp4')), false, 'the unchanged staged copy is deleted')
})

test(
  'remove keeps a staged copy whose album folder was moved out and linked back',
  {
    skip: process.platform === 'win32'
  },
  async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-remove-linked-album-'))
    const staging = join(storage, 'staging')
    const album = join(staging, 'Album')
    mkdirSync(album, { recursive: true })
    writeFileSync(join(album, 'moved.mp4'), randomBytes(SIZE))
    writeFileSync(join(album, 'missing.mp4'), randomBytes(SIZE))
    const node = await createNode({ storage, bootstrap: [] })
    const mirror = await createMirrorHost({ node, storage, acquirer: null, pollIntervalMs: 0 })
    t.after(async () => {
      await mirror.close()
      await node.close()
      rmSync(storage, { recursive: true, force: true })
    })
    const entries = await node.search()
    const moved = entries.find((e) => e.title === 'moved')
    const missing = entries.find((e) => e.title === 'missing')
    assert.ok(moved && missing, 'startup imports the staged files')

    // The album folder moves out of staging, and a link takes its place.
    const outside = join(storage, 'elsewhere')
    renameSync(album, outside)
    symlinkSync(outside, album)
    // One file is gone from the moved folder; its sidecar is still there.
    rmSync(join(outside, 'missing.mp4'))
    writeFileSync(join(outside, 'missing.mp4.json'), '{}')

    const fate = await mirror.forgetImported(
      [moved, missing].map(({ id, sha256 }) => ({ id, sha256 }))
    )
    assert.equal(fate.get(`${moved.id}/${moved.sha256}`), 'kept')
    assert.equal(fate.get(`${missing.id}/${missing.sha256}`), 'kept')
    assert.ok(existsSync(join(outside, 'missing.mp4.json')), 'the sidecar outside staging survives')
    assert.ok(existsSync(join(outside, 'moved.mp4')), 'the file outside staging survives')
  }
)

test('remove keeps a file that replaced the staged copy while it was hashed', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-remove-mid-hash-'))
  const staging = join(storage, 'staging')
  mkdirSync(staging)
  const path = join(staging, 'swapped.mp4')
  writeFileSync(path, randomBytes(SIZE))
  const node = await createNode({ storage, bootstrap: [] })
  const mirror = await createMirrorHost({ node, storage, acquirer: null, pollIntervalMs: 0 })
  const read = fs.createReadStream
  t.after(async () => {
    fs.createReadStream = read
    syncBuiltinESMExports()
    await mirror.close()
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  const swapped = (await node.search()).find((e) => e.title === 'swapped')
  assert.ok(swapped, 'startup imports the staged file')
  const replacement = randomBytes(SIZE)
  // The hash reads the recorded file while another file takes its path.
  fs.createReadStream = (file, ...rest) => {
    const stream = read(file, ...rest)
    if (file === path)
      stream.once('open', () => {
        writeFileSync(`${path}.new`, replacement)
        renameSync(`${path}.new`, path)
        writeFileSync(`${path}.json`, '{}')
      })
    return stream
  }
  syncBuiltinESMExports()

  const fate = await mirror.forgetImported([{ id: swapped.id, sha256: swapped.sha256 }])
  assert.equal(fate.get(`${swapped.id}/${swapped.sha256}`), 'kept')
  assert.deepEqual(readFileSync(path), replacement, 'the replacement keeps its bytes')
  assert.ok(existsSync(`${path}.json`), 'and its sidecar')
})
