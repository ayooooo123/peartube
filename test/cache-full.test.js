// A full cache of films nobody watches makes room for the film that plays. A read is refused while less than one block
// of room is left, so the cleanup has to start there too, not only once the cache is over its limit.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hypercore from 'hypercore'
import { createNode } from '../src/index.js'
import { blobSpecEncoding, createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const MiB = 1024 * 1024
const RESERVE = 2 * 1024 * MiB
const LIMIT = 10e9 // the apps' default
const OLD = 4 // films nobody watches
const block = randomBytes(BLOB_BLOCK_SIZE)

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

// A node whose cache holds `OLD` whole films, and a peer that has them and one more. With `room` the old films count as
// large as a full 10 GB cache with that much room left; nothing of that size is written. `disk.free` is a stand-in for
// the free space: what the store writes or gives back after it was set counts.
async function openFull(t, { room = null, oldBlocks = 16, newBlocks, worklet = true }) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cache-full-'))
  const storage = join(dir, 'node')
  mkdirSync(storage)
  const writer = new Corestore(join(dir, 'writer'))
  let node = null
  t.after(async () => {
    await node?.close()
    await writer.close()
    t.mock.restoreAll()
    syncBuiltinESMExports()
    rmSync(dir, { recursive: true, force: true })
  })

  const disk = {
    size: Infinity,
    set free(bytes) {
      disk.size = bytesIn(storage) + bytes
    }
  }
  const { statfsSync } = fs
  t.mock.method(fs, 'statfsSync', (path) => {
    if (!String(path).startsWith(storage)) return statfsSync(path)
    if (disk.size === Infinity) return { bavail: 1000 * RESERVE, bsize: 1 }
    return { bavail: Math.max(0, disk.size - bytesIn(storage)), bsize: 1 }
  })
  syncBuiltinESMExports()

  const add = async (name, blocks) => {
    const core = writer.get({ name })
    await core.ready()
    for (let i = 0; i < blocks; i += 16) {
      await core.append(Array(Math.min(16, blocks - i)).fill(block))
    }
    const byteLength = blocks * BLOB_BLOCK_SIZE
    const blob = { blockOffset: 0, blockLength: blocks, byteOffset: 0, byteLength }
    return { blobs: core.key.toString('hex'), blob }
  }
  const old = []
  for (let i = 0; i < OLD; i++) old.push(await add(`old ${i}`, oldBlocks))
  const film = await add('film', newBlocks)

  if (room !== null) {
    const names = new Set(old.map((o) => o.blobs))
    const scale = (LIMIT - room) / (OLD * oldBlocks * BLOB_BLOCK_SIZE)
    const { get } = Object.getOwnPropertyDescriptor(Hypercore.prototype, 'byteLength')
    t.mock.getter(Hypercore.prototype, 'byteLength', function () {
      const bytes = get.call(this)
      return this.key && names.has(this.key.toString('hex')) ? Math.round(bytes * scale) : bytes
    })
  }

  node = await createNode({
    storage,
    worklet,
    suspendable: false,
    streamServer: false,
    join: false,
    bootstrap: []
  })
  const from = writer.replicate(true)
  const to = node.store.replicate(false)
  from.on('error', () => {})
  to.on('error', () => {})
  from.pipe(to).pipe(from)
  t.after(() => {
    from.destroy()
    to.destroy()
  })
  for (const { blobs, blob } of old) {
    const core = await node.blobCore(blobs)
    await core.download({ start: 0, end: blob.blockLength, linear: true }).done()
  }
  await node.ensureStreamServer()
  return { node, film, old, disk }
}

const oldHeld = async (node, old) => {
  let sum = 0
  for (const { blobs } of old) {
    const core = node.store.get({ key: Buffer.from(blobs, 'hex'), active: false })
    await core.ready()
    sum += await core.count(0, core.length)
    await core.close()
  }
  return sum
}

function request(url, start) {
  return new Promise((resolve) => {
    let bytes = 0
    let status = 0
    let right = true
    const done = (end) => resolve({ bytes, right, end: `${status} ${end}` })
    const req = http.get(url, { headers: { range: `bytes=${start}-` }, agent: false }, (res) => {
      status = res.statusCode
      res.on('data', (chunk) => {
        const at = (start + bytes) % BLOB_BLOCK_SIZE
        const same = Math.min(chunk.byteLength, BLOB_BLOCK_SIZE - at)
        right &&= chunk.subarray(0, same).equals(block.subarray(at, at + same))
        bytes += status === 206 ? chunk.byteLength : 0
      })
      res.once('end', () => done('end'))
      res.once('error', (err) => done(err.code))
    })
    req.once('error', (err) => done(err.code))
  })
}

// Plays as a player does: a read that breaks off is asked for again from the byte it reached. Between two tries runs
// `clean`. Stops when the film is whole here, or after three tries in a row that brought nothing.
async function watch(url, film, clean, from = 0) {
  const total = film.blob.byteLength
  const ends = []
  let got = from
  for (let empty = 0; got < total && empty < 3;) {
    const res = await request(url, got)
    assert.ok(res.right, 'the bytes are right')
    got += res.bytes
    ends.push(`${got / BLOB_BLOCK_SIZE}: ${res.end}`)
    empty = res.bytes > 0 ? 0 : empty + 1
    if (got < total) await clean()
  }
  return { got, blocks: got / BLOB_BLOCK_SIZE, ends }
}

// 12 blocks of room, then the limit.
const FULL = { room: 12.5 * BLOB_BLOCK_SIZE, newBlocks: 48 }

test('a film over HTTP plays on when the cache is full of films nobody watches', async (t) => {
  const { node, film, old } = await openFull(t, FULL)
  node.setCacheMaxBytes(LIMIT)
  const passes = []
  const played = await watch(node.streamUrl(film), film, async () => {
    passes.push((await node.enforceCacheCeiling()).evicted)
  })
  t.diagnostic(`answers ${JSON.stringify(played.ends)}`)
  t.diagnostic(`freed ${passes}; room ${node.cacheRoomBytes()}; old ${await oldHeld(node, old)}`)
  assert.equal(played.blocks, FULL.newBlocks, 'the film plays to its end')
})

test('a film in the app plays on when the cache is full of films nobody watches', async (t) => {
  const { node, film, old } = await openFull(t, FULL)
  node.setCacheMaxBytes(LIMIT)
  const media = createMediaSessionManager({
    getStore: () => node.openStoreSession(),
    resolveBlob: node.resolveBlob,
    findEntry: node.findEntry,
    windowBytes: node.blobWindowBytes
  })
  node.registerMediaSessions(media)
  t.after(() => media.abortAll())
  const blobSpec = c.encode(blobSpecEncoding, film.blob)
  const { handle } = await media.open({ kind: 'p2p', blobs: film.blobs, blobSpec, purpose: 'play' })
  let got = 0
  await media.readStream({ handle, offset: 0, length: film.blob.byteLength }, async (chunk) => {
    got += chunk.byteLength
  })
  const { evicted } = await node.enforceCacheCeiling()
  t.diagnostic(`freed ${evicted}; old ${await oldHeld(node, old)}`)
  assert.equal(got / BLOB_BLOCK_SIZE, FULL.newBlocks, 'the film plays to its end')
  assert.ok(evicted > 0, 'and an old film makes room')
})

test('Clear Cache lets a refused film play on', async (t) => {
  const { node, film } = await openFull(t, FULL)
  node.setCacheMaxBytes(LIMIT)
  const url = node.streamUrl(film)
  const first = await request(url, 0)
  await node.clearCache(null)
  const played = await watch(url, film, async () => {}, first.bytes)
  t.diagnostic(`first ${first.bytes / BLOB_BLOCK_SIZE}; then ${JSON.stringify(played.ends)}`)
  assert.equal(played.blocks, FULL.newBlocks, 'the film plays to its end')
})

test('a relay without a limit makes room for a film when the disk is low', async (t) => {
  const { node, film, old, disk } = await openFull(t, {
    oldBlocks: 32,
    newBlocks: 16,
    worklet: false
  })
  const before = await oldHeld(node, old)
  disk.free = RESERVE - 4 * MiB
  const url = node.streamUrl(film)
  const refused = await request(url, 0)
  assert.equal(refused.bytes, 0, 'the low disk refuses the film')
  // The refusal asks for a pass, which starts two seconds later. A slow machine only takes longer.
  const end = Date.now() + 90_000
  let left = before
  while (left === before && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    left = await oldHeld(node, old)
  }
  const own = before - left
  // A pass that is asked for by hand frees the films, so on failure only its start was missing.
  const byHand = own > 0 ? null : (await node.enforceCacheCeiling()).evicted
  t.diagnostic(`answer ${refused.end}; ${own} of ${before} old blocks freed; by hand ${byHand}`)
  assert.ok(own > 0, 'the refusal starts a cleanup')
  const played = await watch(url, film, () => node.enforceCacheCeiling())
  t.diagnostic(`answers ${JSON.stringify(played.ends)}`)
  assert.equal(played.blocks, 16, 'the film plays to its end')
})
