// A film played inside the app is cache: on a full disk it gives its watched part back by the rules of a cast, and
// after its player closes all of it. A saved title, an unfinished save and an upload stay, also while they play.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import c from 'compact-encoding'
import Corestore from 'corestore'
import { createNode } from '../src/index.js'
import { blobSpecEncoding, createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const MiB = 1024 * 1024
const block = randomBytes(BLOB_BLOCK_SIZE)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function bytesIn(dir) {
  let sum = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    // A compaction can remove a file between the listing and the stat.
    sum += entry.isDirectory()
      ? bytesIn(path)
      : (statSync(path, { throwIfNoEntry: false })?.size ?? 0)
  }
  return sum
}

// A TV node that holds replicas of `films` (name -> blocks), its media sessions wired as worklet/worker.js wires them.
// `disk.free` is the free space when it is set; what the store writes or gives back after that counts.
async function openTv(t, films) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-in-app-play-'))
  const storage = join(dir, 'tv')
  fs.mkdirSync(storage)
  const writer = new Corestore(join(dir, 'writer'))
  let node = null
  t.after(async () => {
    await node?.close()
    await writer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const refs = {}
  for (const [name, blocks] of Object.entries(films)) {
    const core = writer.get({ name })
    await core.ready()
    for (let i = 0; i < blocks; i += 16) {
      await core.append(Array(Math.min(16, blocks - i)).fill(block))
    }
    const byteLength = blocks * BLOB_BLOCK_SIZE
    const blob = { blockOffset: 0, blockLength: blocks, byteOffset: 0, byteLength }
    refs[name] = { blobs: core.key.toString('hex'), blob, size: byteLength }
  }
  if (refs.unfinished) {
    const save = { key: 'unfinished', id: 'film:unfinished', title: 'Unfinished', at: 1 }
    writeFileSync(join(storage, 'pins.json'), JSON.stringify([{ ...save, ...refs.unfinished }]))
  }

  const disk = {
    size: Infinity,
    set free(bytes) {
      disk.size = bytesIn(storage) + bytes
    }
  }
  const { statfsSync } = fs
  t.mock.method(fs, 'statfsSync', (path) => {
    if (!String(path).startsWith(storage) || disk.size === Infinity) return statfsSync(path)
    return { bavail: Math.max(0, disk.size - bytesIn(storage)), bsize: 1 }
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  node = await createNode({
    storage,
    worklet: true,
    suspendable: false,
    streamServer: false,
    join: false,
    bootstrap: []
  })
  const media = createMediaSessionManager({
    getStore: () => node.openStoreSession(),
    resolveBlob: node.resolveBlob,
    findEntry: node.findEntry,
    windowBytes: node.blobWindowBytes
  })
  node.registerMediaSessions(media)

  const from = writer.replicate(true)
  const to = node.store.replicate(false)
  from.on('error', () => {})
  to.on('error', () => {})
  from.pipe(to).pipe(from)
  for (const [name, { blobs, blob }] of Object.entries(refs)) {
    const core = node.store.get({ key: Buffer.from(blobs, 'hex') })
    await core.ready()
    // The end of the unfinished save has not arrived.
    const end = name === 'unfinished' ? blob.blockLength - 12 : blob.blockLength
    // In order, as a player reads: whole blob files hold one part of one film.
    await core.download({ start: 0, end, linear: true }).done()
    await core.close()
  }
  from.destroy()
  to.destroy()
  return { node, media, refs, disk, storage }
}

// Plays from the start to `blocks` blocks, then waits there with the film open, as a paused player does.
async function play(media, { blobs, blob }, blocks = blob.blockLength) {
  const blobSpec = c.encode(blobSpecEncoding, blob)
  const { handle } = await media.open({ kind: 'p2p', blobs, blobSpec, purpose: 'play' })
  await media.readStream({ handle, offset: 0, length: blocks * BLOB_BLOCK_SIZE }, async () => true)
  return handle
}

async function held(node, { blobs, blob }, start = 0) {
  const core = node.store.get({ key: Buffer.from(blobs, 'hex'), active: false })
  await core.ready()
  const blocks = await core.count(blob.blockOffset + start, blob.blockOffset + blob.blockLength)
  await core.close()
  return blocks
}

// Moves the clock past the pause after a start, until `done` or for 20 s.
async function passTime(t, done) {
  const now = Date.now
  let skew = 0
  const clock = t.mock.method(Date, 'now', () => now() + skew)
  const end = now() + 20_000
  while (!(await done()) && now() < end) {
    await sleep(500)
    skew += 5000
  }
  clock.mock.restore()
  return done()
}

test('a film paused in the app is trimmed like a cast', { timeout: 180_000 }, async (t) => {
  // Blob files go only when all of a file is dead, so the film is several files long.
  const { node, media, refs, disk, storage } = await openTv(t, { film: 512 })
  const handle = await play(media, refs.film, 496)
  // Log files that are already spent do not count as space given back.
  await node.gcStorage()
  const before = bytesIn(storage)
  disk.free = 900 * MiB
  const freed = await passTime(t, () => bytesIn(storage) + 64 * MiB <= before)
  t.diagnostic(`paused film: disk ${before} -> ${bytesIn(storage)}`)
  assert.ok(freed, `the watched part stayed on disk: ${before} -> ${bytesIn(storage)}`)
  assert.equal(
    await held(node, refs.film, 496 - 128),
    16 + 128,
    'a skip back of 64 MiB stays local'
  )
  await media.close(handle)
})

test(
  'playing a saved title, an unfinished save or an upload keeps it',
  { timeout: 180_000 },
  async (t) => {
    const blocks = 192
    const films = { film: blocks, saved: blocks, unfinished: blocks }
    const { node, media, refs, disk } = await openTv(t, films)
    await node.keepCopy(refs.saved.blobs)
    const upload = await node.publish(
      { id: 'film:upload', title: 'Upload' },
      Readable.from(Array(blocks).fill(block))
    )
    // An unfinished save does not read to the end: its last blocks are missing.
    const handles = [
      await play(media, refs.film),
      await play(media, refs.saved),
      await play(media, refs.unfinished, blocks - 12),
      await play(media, upload)
    ]
    const saving = await held(node, refs.unfinished)
    disk.free = 900 * MiB
    const trimmed = await passTime(t, async () => (await held(node, refs.film)) < blocks)
    assert.ok(trimmed, 'the film that is only watched is trimmed')
    assert.equal(await held(node, refs.saved), blocks, 'saved title')
    assert.ok(saving >= blocks - 12)
    assert.equal(await held(node, refs.unfinished), saving, 'unfinished save')
    assert.equal(await held(node, upload), blocks, 'upload')
    for (const handle of handles) await media.close(handle)
  }
)

test('a closed player gives its film back to the disk', { timeout: 120_000 }, async (t) => {
  const blocks = 384
  const films = { film: blocks, saved: 24, unfinished: 24 }
  const { node, media, refs, disk, storage } = await openTv(t, films)
  await node.keepCopy(refs.saved.blobs)
  const handle = await play(media, refs.film)
  const saving = await held(node, refs.unfinished)
  await node.gcStorage()
  const playing = bytesIn(storage)
  // Inside the 2 GiB that the cache leaves free. The player closes at once, before any timer has seen it.
  disk.free = 1900 * MiB
  await media.close(handle)
  const end = Date.now() + 20_000
  // Only the disk is watched: counting blocks opens the film, and an opened film counts as read again.
  while (bytesIn(storage) + 96 * MiB > playing && Date.now() < end) await sleep(100)
  const closed = bytesIn(storage)
  t.diagnostic(`closed player: disk ${playing} -> ${closed}`)
  assert.ok(
    closed + 96 * MiB <= playing,
    `a closed player kept its film on disk: ${playing} -> ${closed}`
  )
  assert.equal(await held(node, refs.film), 0)
  assert.equal(await held(node, refs.saved), 24, 'saved title')
  assert.equal(await held(node, refs.unfinished), saving, 'unfinished save')
})
