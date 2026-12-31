// A film played over HTTP is cache: on a full disk it gives back what is behind the player, and never what a player
// still needs. test/in-app-play-disk.test.js has the same for the player of the app.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs, {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import http from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import vm from 'node:vm'
import Corestore from 'corestore'
import Hypercore from 'hypercore'
import hypercoreCrypto from 'hypercore-crypto'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

const MiB = 1024 * 1024
const block = randomBytes(BLOB_BLOCK_SIZE)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Block `i` of each film: the number, then the same random bytes.
function filmBlock(i) {
  const out = Buffer.from(block)
  out.writeUInt32LE(i)
  return out
}

// Counts the bytes of a response that starts at block `from`, and compares them with the film.
function readFilm(res, from) {
  const seen = { bytes: 0, same: true }
  let film = null
  res.on('data', (chunk) => {
    for (let i = 0; i < chunk.length;) {
      const at = seen.bytes % BLOB_BLOCK_SIZE
      const part = chunk.subarray(i, i + BLOB_BLOCK_SIZE - at)
      if (at === 0) film = filmBlock(from + seen.bytes / BLOB_BLOCK_SIZE)
      seen.same &&= part.equals(film.subarray(at, at + part.length))
      seen.bytes += part.length
      i += part.length
    }
  })
  return seen
}

// Waits for `done`. The limit does not use Date, which some tests stop.
async function until(done, what, step = 10) {
  const end = performance.now() + 20_000
  while (!(await done())) {
    assert.ok(performance.now() < end, what)
    await sleep(step)
  }
}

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

// Copies a closed store. Its big files never change once they are written, so the copy links to them.
function copyStore(from, to) {
  fs.mkdirSync(to)
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)]
    if (entry.isDirectory()) copyStore(source, target)
    else if (/\.(sst|blob)$/.test(entry.name)) fs.linkSync(source, target)
    // CORESTORE names the file it was made as; a store without it writes a new one.
    else if (entry.name !== 'CORESTORE') fs.copyFileSync(source, target)
  }
}

function openNode(storage, opts) {
  return createNode({
    storage,
    worklet: true,
    suspendable: false,
    streamServer: false,
    join: false,
    bootstrap: [],
    ...opts
  })
}

// Connects the writer, which has every film, and returns how to cut it off.
function replicate(writer, node) {
  const from = writer.replicate(true)
  const to = node.store.replicate(false)
  from.on('error', () => {})
  to.on('error', () => {})
  from.pipe(to).pipe(from)
  return () => {
    from.destroy()
    to.destroy()
  }
}

// The stores of a writer with `films` and of a TV that took them from it, made once for all tests that use the same.
const madeStores = new Map()
after(() => {
  for (const { dir } of madeStores.values()) rmSync(dir, { recursive: true, force: true })
})
async function makeStores(films) {
  const made = madeStores.get(JSON.stringify(films))
  if (made) return made
  // The big film is made once: a set with more films starts from the stores of that film alone.
  const { film, ...others } = films
  const base = film === 512 && Object.keys(others).length ? await makeStores({ film }) : null
  const dir = mkdtempSync(join(tmpdir(), 'peartube-http-play-'))
  const refs = {}
  const all = { ...base?.refs }
  madeStores.set(JSON.stringify(films), { dir, refs: all })
  if (base) for (const name of ['writer', 'tv']) copyStore(join(base.dir, name), join(dir, name))
  const writer = new Corestore(join(dir, 'writer'))
  for (const [name, blocks] of Object.entries(base ? others : films)) {
    const core = writer.get({ name })
    await core.ready()
    for (let i = 0; i < blocks; i += 16) {
      await core.append(
        Array.from({ length: Math.min(16, blocks - i) }, (_, j) => filmBlock(i + j))
      )
    }
    const byteLength = blocks * BLOB_BLOCK_SIZE
    const blob = { blockOffset: 0, blockLength: blocks, byteOffset: 0, byteLength }
    refs[name] = { blobs: core.key.toString('hex'), blob, size: byteLength }
  }
  Object.assign(all, refs)
  fs.mkdirSync(join(dir, 'tv'), { recursive: true })
  const node = await openNode(join(dir, 'tv'))
  const cut = replicate(writer, node)
  for (const [name, { blobs, blob }] of Object.entries(refs)) {
    const core = node.store.get({ key: Buffer.from(blobs, 'hex') })
    await core.ready()
    // The end of the unfinished save has not arrived.
    const end = name === 'unfinished' ? blob.blockLength - 12 : blob.blockLength
    // In order, as a player reads: whole blob files hold one part of one film.
    await core.download({ start: 0, end, linear: true }).done()
    await core.close()
  }
  cut()
  // Out of the log, which a copy cannot link to.
  await node.store.storage.db.flush()
  await writer.storage.db.flush()
  await node.close()
  await writer.close()
  return madeStores.get(JSON.stringify(films))
}

// A TV node that holds replicas of `films` (name -> blocks), its media sessions wired as worklet/worker.js wires them.
// `disk.free` is the free space when it is set; what the store writes or gives back after that counts.
async function openTv(t, films, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-http-play-'))
  const storage = join(dir, 'tv')
  const made = await makeStores(films)
  const refs = structuredClone(made.refs)
  for (const name of ['writer', 'tv']) copyStore(join(made.dir, name), join(dir, name))
  const writer = new Corestore(join(dir, 'writer'))
  let node = null
  t.after(async () => {
    await node?.close()
    await writer.close()
    rmSync(dir, { recursive: true, force: true })
  })
  if (refs.unfinished) {
    const save = { key: 'unfinished', id: 'film:unfinished', title: 'Unfinished', at: 1 }
    writeFileSync(join(storage, 'pins.json'), JSON.stringify([{ ...save, ...refs.unfinished }]))
  }

  const disk = {
    size: Infinity,
    stuck: false,
    set free(bytes) {
      disk.size = bytesIn(storage) + bytes
    }
  }
  // An engine that asks for the free space without an end, and never lets a timer run, gets its room back after a
  // second. The test then fails instead of standing still too.
  let reads = 0
  let since = 0
  const timer = setInterval(() => (reads = 0), 100)
  t.after(() => clearInterval(timer))
  const { statfsSync } = fs
  t.mock.method(fs, 'statfsSync', (path) => {
    if (!String(path).startsWith(storage) || disk.size === Infinity) return statfsSync(path)
    if (reads++ === 0) since = performance.now()
    if (reads > 300 && performance.now() - since > 1000) {
      disk.stuck = true
      disk.size = Infinity
    }
    return { bavail: Math.max(0, disk.size - bytesIn(storage)), bsize: 1 }
  })
  syncBuiltinESMExports()
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })

  node = await openNode(storage, opts)
  const media = createMediaSessionManager({
    getStore: () => node.openStoreSession(),
    resolveBlob: node.resolveBlob,
    findEntry: node.findEntry,
    windowBytes: node.blobWindowBytes
  })
  node.registerMediaSessions(media)

  return { node, media, refs, disk, storage, connect: () => replicate(writer, node) }
}

async function held(node, { blobs, blob }, start = 0) {
  const core = node.store.get({ key: Buffer.from(blobs, 'hex'), active: false })
  await core.ready()
  const blocks = await core.count(blob.blockOffset + start, blob.blockOffset + blob.blockLength)
  await core.close()
  return blocks
}

// The first block that a trim must keep: 16 before the server's place. A paused player has taken less than the server
// has sent. How much less depends on the buffers of the kernel, so a test cannot name the block itself.
function firstKept(node, film) {
  return Math.max(0, Math.floor(placeOf(node, film) / BLOB_BLOCK_SIZE) - 16)
}

// The byte from which the server says that a player still needs the film.
function placeOf({ blobServer }, { blobs }) {
  assert.equal(typeof blobServer.trimPosition, 'function', 'the server knows the place of a player')
  return blobServer.trimPosition(blobs).position
}

// Runs the cleanup. The place is read at each clear, before it: from there on no block may go.
async function trimBehindPlace(node, film) {
  const core = await node.blobCore(film.blobs)
  const { clear } = core
  const kept = []
  core.clear = async (...args) => {
    const first = firstKept(node, film)
    kept.push([first, await core.count(first, 512)])
    return clear.apply(core, args)
  }
  try {
    await node.enforceCacheCeiling({ keepHex: film.blobs })
  } finally {
    core.clear = clear
  }
  for (const [first, blocks] of kept) {
    assert.equal(await held(node, film, first), blocks, `whole from block ${first} on`)
  }
}

// A player that reads the film over HTTP from block `from`, and waits once it has `blocks` blocks. Below 0: a suffix.
async function readHttp(node, ref, from, blocks) {
  const headers = { range: `bytes=${from * BLOB_BLOCK_SIZE}${from < 0 ? '' : '-'}` }
  const res = await new Promise((resolve, reject) => {
    http.get(node.streamUrl(ref), { headers, agent: false }, resolve).once('error', reject)
  })
  assert.equal(res.statusCode, 206)
  res.on('error', () => {})
  const seen = readFilm(res, from < 0 ? ref.blob.blockLength + from : from)
  const pause = () => {
    if (seen.bytes >= blocks * BLOB_BLOCK_SIZE) res.pause()
  }
  res.on('data', pause)
  await until(() => seen.bytes >= blocks * BLOB_BLOCK_SIZE || res.destroyed, 'the player gets data')
  assert.ok(seen.bytes >= blocks * BLOB_BLOCK_SIZE, 'the player gets all it asks for')
  const close = async () => {
    const open = node.blobServer.activeStreams
    res.destroy()
    await until(() => node.blobServer.activeStreams < open, 'its request ends')
  }
  // The paused player goes on to the end.
  close.rest = async () => {
    const all = Number(res.headers['content-length'])
    res.off('data', pause)
    res.resume()
    await until(() => seen.bytes >= all || res.destroyed, 'the player gets every byte')
    assert.equal(seen.bytes, all, 'the player gets every byte')
    assert.ok(seen.same, 'the bytes are those of the film')
  }
  return close
}

// The bytes that a request for `range` gets before it ends. `relay`: the web server to ask instead of the blob server.
function ask(node, ref, range, { relay = null, marks = {} } = {}) {
  return new Promise((resolve) => {
    const headers = { range: `bytes=${range}`, ...marks }
    const direct = node.streamUrl(ref)
    const url = relay ? `${relay}/v1/blob${new URL(direct).search}` : direct
    const req = http.get(url, { headers, agent: false }, (res) => {
      let bytes = 0
      res.on('data', (chunk) => (bytes += chunk.length))
      res.once('end', () => resolve(bytes))
      res.once('error', () => resolve(bytes))
    })
    req.once('error', () => resolve(0))
  })
}

// Asks for a block that is not here while there is no room for it.
function askWithoutRoom(node, ref, range, opts) {
  return withoutRoom(async () => {
    assert.equal(await ask(node, ref, range, opts), 0, 'it gets no data')
  })
}

async function withoutRoom(run) {
  const { get } = Hypercore.prototype
  let refusals = 0
  Hypercore.prototype.get = async function (...args) {
    try {
      return await get.apply(this, args)
    } catch (err) {
      if (err.status === 507) refusals++
      throw err
    }
  }
  try {
    await run()
  } finally {
    Hypercore.prototype.get = get
  }
  assert.equal(refusals, 1, 'it is refused for want of room')
}

// Sends a request that waits for data. Returns how its player closes.
async function openWithoutData({ node, film }, range, marks = {}) {
  const open = node.blobServer.activeStreams
  const headers = { range: `bytes=${range}`, ...marks }
  const req = http.get(node.streamUrl(film), { headers, agent: false }, (res) => {
    res.on('error', () => {})
    res.once('data', () => res.pause())
  })
  req.on('error', () => {})
  await until(() => node.blobServer.activeStreams > open, 'the request is open')
  await sleep(200)
  assert.equal(node.blobServer.activeStreams, open + 1, 'it waits for the block')
  return async () => {
    req.destroy()
    await until(() => node.blobServer.activeStreams <= open, 'its request ends')
  }
}

async function dropBlock({ node, film }, block = 300) {
  const core = await node.blobCore(film.blobs)
  await core.clear(block, block + 1)
  core.emit('append') // the engine counts the blocks again
  await sleep(200)
  return core
}

// Runs `fn` with a request that waits for block 300, which is not on this device, and then gets the block.
async function withoutBlock(tv, fn) {
  const { connect } = tv
  const core = await dropBlock(tv)
  await fn(`${300 * BLOB_BLOCK_SIZE}-`)
  const cut = connect()
  await core.download({ start: 300, end: 301 }).done()
  cut()
}

// Each plays a film of 512 blocks, and returns the first block that a player still needs and whether others go.
const httpPlays = {
  'one player that reads on gives back what is behind it': async ({ read }) => {
    await read(0, 300)
    return { needed: 300, trimmed: true }
  },
  'a seek back keeps the film from the new place on': async ({ read }) => {
    const close = await read(0, 400)
    await read(100, 1)
    await close()
    return { needed: 100, trimmed: true }
  },
  'of two players the one further back counts': async ({ read }) => {
    await read(100, 1)
    await read(300, 1)
    return { needed: 100, trimmed: true }
  },
  'a film that nobody played stays whole': async () => ({ needed: 0, trimmed: false }),
  'a player that stopped gives back what is behind its place': async ({ read }) => {
    const first = await read(0, 400)
    await first()
    const last = await read(100, 1)
    await last()
    return { needed: 100, trimmed: true }
  },
  'a look at the end of the film leaves the earlier place': async ({ node, film, read }) => {
    const close = await read(0, 100)
    await close()
    assert.equal(await ask(node, film, '-4096'), 4096)
    return { needed: 100, trimmed: true }
  },
  'a suffix read after a long play leaves the earlier place': async ({ node, film, read }) => {
    const close = await read(0, 200)
    await close()
    assert.equal(await ask(node, film, '-4096'), 4096)
    return { needed: 200, trimmed: true }
  },
  'a slow read of the end keeps its blocks from the player ahead of it': async ({ read }) => {
    await read(480, 1)
    const close = await read(200, 1)
    await close()
    await read(508, 1)
    return { needed: 480, trimmed: true }
  },
  'a request that is refused gives nothing back': async ({ read, refuse }) => {
    const close = await read(0, 100)
    await close()
    return { needed: 100, trimmed: true, after: await refuse() }
  },
  'a request that its player closes before any data gives nothing back': async (tv) => {
    const close = await tv.read(0, 100)
    await close()
    await withoutBlock(tv, async (range) => {
      const leave = await openWithoutData(tv, range)
      await leave()
    })
    return { needed: 100, trimmed: true }
  },
  'a request without room gives back nothing that another player needs': async (tv) => {
    const paused = await tv.read(100, 1)
    await withoutBlock(tv, async (range) => {
      tv.disk.free = 900 * MiB
      // Without a peer it waits for its place in the film, and never asks for room.
      const cut = tv.connect()
      await askWithoutRoom(tv.node, tv.film, range)
      cut()
    })
    return { paused, trimmed: true }
  },
  'a stopped player does not count once a cast reads the film': async ({ node, film, read }) => {
    const close = await read(0, 400)
    await close()
    node.trackRead(film.blobs)
    return { needed: 0, trimmed: false }
  },
  'a stopped player does not count once the film was cleared': async ({
    node,
    film,
    read,
    connect
  }) => {
    const close = await read(0, 400)
    await close()
    await node.clearCache(null)
    assert.equal(await held(node, film), 0)
    const cut = connect()
    const core = await node.blobCore(film.blobs)
    await core.download({ start: 0, end: 512, linear: true }).done()
    cut()
    return { needed: 0, trimmed: false }
  },
  'a seek back during the trim stops it': async ({ read, onClear }) => {
    await read(0, 400)
    let back = null
    onClear(async () => {
      // The trim holds the film, so this read gets its data only after it.
      back = read(80, 1)
      await sleep(500)
    })
    return { needed: 80, trimmed: true, after: () => back }
  },
  'a player that closes during the trim stops it': async ({ read, onClear }) => {
    onClear(await read(0, 400))
    return { needed: 8 + 64, trimmed: true }
  },
  'a request that waits for its first data gives nothing back, also beside a look at the end':
    async (tv) => {
      const close = await tv.read(0, 100)
      await close()
      await dropBlock(tv)
      await tv.read(-32, 1)
      await openWithoutData(tv, `${300 * BLOB_BLOCK_SIZE}-`)
      return { needed: 100, missing: 1, trimmed: true }
    },
  'a request that waits for its first data gives nothing back before anything was played': async (
    tv
  ) => {
    await dropBlock(tv)
    await openWithoutData(tv, `${300 * BLOB_BLOCK_SIZE}-`)
    return { needed: 0, missing: 1, trimmed: false }
  },
  'a seek forward that is refused makes room for its next try': async (tv) => {
    const close = await tv.read(0, 100)
    await close()
    await withoutBlock(tv, async (range) => {
      tv.disk.free = 900 * MiB
      const cut = tv.connect()
      await askWithoutRoom(tv.node, tv.film, range)
      cut()
    })
    assert.equal(placeOf(tv.node, tv.film), 300 * BLOB_BLOCK_SIZE, 'the place it asked for')
    return { needed: 300, trimmed: true }
  }
}
for (const [what, run] of Object.entries(httpPlays)) {
  test(`over HTTP on a full disk, ${what}`, { timeout: 180_000 }, async (t) => {
    const { node, refs, disk, connect } = await openTv(t, { film: 512 }, { streamServer: true })
    const { film } = refs
    const core = await node.blobCore(film.blobs)
    const { clear } = core
    const onClear = (fn) => {
      core.clear = async (...args) => {
        core.clear = clear
        await fn()
        return clear.apply(core, args)
      }
    }
    const read = (from, blocks) => readHttp(node, film, from, blocks)
    // Asks for a place past the end, and returns while the server still opens the film for it.
    const refuse = async () => {
      const { ready } = Hypercore.prototype
      let release
      const held = new Promise((resolve) => (release = resolve))
      let answer
      await new Promise((opening) => {
        Hypercore.prototype.ready = async function () {
          Hypercore.prototype.ready = ready
          opening()
          await held
          return ready.call(this)
        }
        const headers = { range: `bytes=${600 * BLOB_BLOCK_SIZE}-` }
        answer = new Promise((resolve, reject) => {
          http.get(node.streamUrl(film), { headers, agent: false }, resolve).once('error', reject)
        })
      })
      return async () => {
        release()
        const res = await answer
        res.resume()
        assert.equal(res.statusCode, 416)
      }
    }
    const tv = { node, film, disk, connect, read, onClear, refuse }
    const { needed, trimmed, missing = 0, after, paused } = await run(tv)
    disk.free = 900 * MiB
    if (paused) await trimBehindPlace(node, film)
    else {
      await node.enforceCacheCeiling({ keepHex: film.blobs })
      assert.equal(
        await held(node, film, needed),
        512 - needed - missing,
        'what a player still needs'
      )
    }
    assert.equal(
      (await held(node, film)) < 512 - missing,
      trimmed,
      'what is behind the player goes'
    )
    await after?.()
    await paused?.rest()
  })
}

// Runs `fn`, after which the paused reader that asked for `range` gets data, and waits until its response has had no
// room for more for 0.5 s. It watches before `fn`, because the first write can be the last one.
async function untilFull(range, fn) {
  const { write } = http.ServerResponse.prototype
  let out = null
  http.ServerResponse.prototype.write = function (...args) {
    if (this.req.headers.range === range) out = this
    return write.apply(this, args)
  }
  try {
    const result = await fn()
    // Counted, not timed: a test may have stopped the clock.
    for (let i = 0, full = 0; full < 10; i++) {
      assert.ok(
        i < 400,
        `the response to ${range} ${out ? 'is not full' : 'got no data'} after 20 s`
      )
      await sleep(50)
      full = out?.writableNeedDrain ? full + 1 : 0
    }
    return result
  } finally {
    http.ServerResponse.prototype.write = write
  }
}

// The viewer is at block 320. Another request waits for block 20, which nobody has. The trim keeps 16 blocks behind a
// place and the first 8 of the film, so a place at 20 leaves it nothing.
for (const [what, marks, frees] of [
  [
    'a hover that waits for good holds the trim for 30 s only',
    { 'x-peartube-probe': 'index' },
    true
  ],
  ['a player that waits for good holds the trim', {}, false]
]) {
  test(`over HTTP on a full disk, ${what}`, { timeout: 180_000 }, async (t) => {
    const { node, refs, disk, connect } = await openTv(t, { film: 512 }, { streamServer: true })
    const { film } = refs
    const viewer = await readHttp(node, film, 320, 1)
    const core = await dropBlock({ node, film }, 20)
    await openWithoutData({ node, film }, `${20 * BLOB_BLOCK_SIZE}-`, marks)
    const start = Date.now()
    let skew = 0
    t.mock.method(Date, 'now', () => start + skew)
    disk.free = 900 * MiB
    const trim = async () => {
      await trimBehindPlace(node, film)
      return held(node, film)
    }
    assert.equal(await trim(), 511, 'it holds the trim')
    skew = 25_000
    assert.equal(await trim(), 511, 'it still holds the trim')
    skew = 31_000
    const left = await trim()
    if (!frees) {
      assert.equal(left, 511, 'a player holds the trim for good')
      return viewer.rest()
    }
    assert.ok(left < 511, 'the watched part makes room')
    disk.free = Infinity
    const cut = connect()
    await untilFull(`bytes=${20 * BLOB_BLOCK_SIZE}-`, () =>
      core.download({ start: 0, end: 512 }).done()
    )
    cut()
    assert.equal(node.blobServer.activeStreams, 2, 'the hover is still open')
    disk.free = 900 * MiB
    await trim()
    const first = firstKept(node, film)
    assert.ok(first < 304, 'with new data its place counts again')
    assert.equal(await held(node, film, first), 512 - first, 'and it holds the trim')
    await viewer.rest()
  })
}

// A reader from block `from` to the end that pauses at its first data. `blocks(n)` waits up to 10 s for `n` blocks.
async function openPaused(node, ref, from, marks = {}) {
  const range = `bytes=${from * BLOB_BLOCK_SIZE}-`
  let seen
  const res = await untilFull(range, async () => {
    const res = await new Promise((resolve, reject) => {
      const headers = { range, ...marks }
      http.get(node.streamUrl(ref), { headers, agent: false }, resolve).once('error', reject)
    })
    res.on('error', () => {})
    seen = readFilm(res, from)
    res.once('data', () => res.pause())
    return res
  })
  const blocks = async (n) => {
    for (let i = 0; i < 100 && seen.bytes < n * BLOB_BLOCK_SIZE; i++) await sleep(100)
    assert.ok(seen.same, 'the bytes are those of the film')
    return seen.bytes / BLOB_BLOCK_SIZE
  }
  return { res, blocks }
}

// The film is whole and no peer has it: a block that goes is gone.
test(
  'over HTTP on a full disk, a viewer near the end that pauses for long gets the rest',
  { timeout: 180_000 },
  async (t) => {
    const { node, refs, disk } = await openTv(t, { film: 512 }, { streamServer: true })
    const { film } = refs
    const viewer = await openPaused(node, film, 480)
    const now = Date.now
    t.mock.method(Date, 'now', () => now() + 31_000)
    assert.equal(await ask(node, film, `${472 * BLOB_BLOCK_SIZE}-`), 40 * BLOB_BLOCK_SIZE)
    disk.free = 900 * MiB
    await node.enforceCacheCeiling({ keepHex: film.blobs })
    assert.ok((await held(node, film)) < 512, 'the watched part makes room')
    viewer.res.resume()
    assert.equal(await viewer.blocks(32), 32, 'the viewer gets every block')
  }
)

// The viewer is at block 320. A hover from block 20 pauses, goes on, and then waits for block 60, which nobody has.
test(
  'over HTTP on a full disk, the 30 s of a hover start again after a pause',
  { timeout: 180_000 },
  async (t) => {
    const { node, refs, disk } = await openTv(t, { film: 512 }, { streamServer: true })
    const { film } = refs
    const viewer = await readHttp(node, film, 320, 1)
    await dropBlock({ node, film }, 60)
    const hover = await openPaused(node, film, 20, { 'x-peartube-probe': 'index' })
    const start = Date.now()
    let skew = 31_000
    t.mock.method(Date, 'now', () => start + skew)
    disk.free = 900 * MiB
    const trim = async (from) => {
      await trimBehindPlace(node, film)
      return held(node, film, from)
    }
    const first = firstKept(node, film)
    assert.ok(first < 44, 'the place is the one of the hover')
    assert.equal(await trim(first), 511 - first, 'a paused hover holds the trim')
    disk.free = Infinity // on a full disk the missing block is refused at once
    hover.res.resume()
    assert.equal(await hover.blocks(40), 40, 'it goes on to the missing block')
    assert.equal(node.blobServer.activeStreams, 2, 'and waits for it')
    disk.free = 900 * MiB
    skew += 25_000
    assert.equal(await trim(44), 467, 'it holds the trim 25 s after the pause')
    skew += 6_000
    assert.ok((await trim(44)) < 467, 'it waited 30 s for data: the watched part makes room')
    await viewer.rest()
  }
)

// One request for each 16 MiB, as some players read, or 2 MiB, as the web player reads. The cap pass runs when none is
// open.
for (const [stepMiB, capMiB, films] of [
  [16, 128, { film: 512 }],
  [2, 24, { film: 192, idle: 64 }]
]) {
  test(
    `a film larger than the cap plays to its end over requests of ${stepMiB} MiB`,
    { timeout: 180_000 },
    async (t) => {
      const { node, refs, connect } = await openTv(t, films, { streamServer: true })
      const { film } = refs
      await node.clearCache(null)
      assert.equal(await held(node, film), 0)
      node.setCacheMaxBytes(capMiB * MiB)
      t.after(connect())
      const step = stepMiB * MiB
      for (let from = 0; from < film.size; from += step) {
        const got = await ask(node, film, `${from}-${from + step - 1}`)
        assert.equal(got, step, `the request at ${from / MiB} MiB is answered whole`)
        await node.enforceCacheCeiling()
      }
    }
  )
}

test(
  'a player reads into the last part with two requests at once',
  { timeout: 60_000 },
  async (t) => {
    const { node, refs } = await openTv(t, { film: 512 }, { streamServer: true })
    const { film } = refs
    const close = await readHttp(node, film, 488, 2) // ahead of the player until the other request ends
    const from = 472 * BLOB_BLOCK_SIZE
    assert.equal(
      await ask(node, film, `${from}-${488 * BLOB_BLOCK_SIZE - 1}`),
      16 * BLOB_BLOCK_SIZE
    )
    await close()
    assert.ok(placeOf(node, film) >= 490 * BLOB_BLOCK_SIZE)
  }
)

// The app's own pass has to make the room: no test calls it here.
const lessRoom = {
  'a lower cap': ({ node }) => node.setCacheMaxBytes(48 * MiB),
  'a disk that another app filled': ({ disk }) => (disk.free = 2040 * MiB)
}
for (const [what, shrink] of Object.entries(lessRoom)) {
  test(`a film plays on after ${what}`, { timeout: 180_000 }, async (t) => {
    const tv = await openTv(t, { film: 512 }, { streamServer: true })
    const { node, refs, connect } = tv
    const { film } = refs
    await node.clearCache(null)
    assert.equal(await held(node, film), 0)
    t.after(connect())
    const watched = 256 * BLOB_BLOCK_SIZE
    assert.equal(await ask(node, film, `0-${watched - 1}`), watched)
    assert.equal(await ask(node, film, '0-0'), 1, 'the player reads the header again')
    const core = await node.blobCore(film.blobs)
    let next = 256
    while (await core.has(next)) next++
    // Blocks that are only in the log of the store give no disk space back.
    await node.gcStorage()
    shrink(tv)
    const from = next * BLOB_BLOCK_SIZE
    const range = `${from}-${from + BLOB_BLOCK_SIZE - 1}`
    assert.equal(await ask(node, film, range), 0, 'there is no room yet')
    let got = 0
    for (let i = 0; i < 12 && got === 0; i++) {
      await sleep(1000)
      got = await ask(node, film, range)
    }
    assert.equal(got, BLOB_BLOCK_SIZE, 'a later try plays')
  })
}

// The index of a small film can start before its last tenth. The web player says that it reads the index.
for (const through of ['blob server', 'web server']) {
  test(
    `a marked index read through the ${through} is no place`,
    { timeout: 180_000 },
    async (t) => {
      const films = { film: 192, idle: 64 }
      const { node, refs, disk, connect } = await openTv(t, films, { streamServer: true })
      const { film, idle } = refs
      const opts = { marks: { 'x-peartube-probe': 'index' } }
      if (through === 'web server') {
        const api = createApi({ node, acquirer: null })
        await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
        t.after(() => new Promise((resolve) => api.close(resolve)))
        opts.relay = `http://127.0.0.1:${api.address().port}`
      }
      const index = 168
      const core = await node.blobCore(film.blobs)
      await core.clear(index, 192)
      core.emit('append') // the engine counts the blocks again
      await sleep(200)
      const before = await held(node, film)
      disk.free = 900 * MiB
      t.after(connect())
      assert.equal(await ask(node, film, '0-0'), 1)
      await askWithoutRoom(node, film, `${index * BLOB_BLOCK_SIZE}-${film.size - 1}`, opts)
      await until(async () => (await held(node, idle)) === 0, 'the pass ran', 200)
      await node.enforceCacheCeiling() // to the end of that pass
      assert.equal(await held(node, film), before, 'the film that nobody watched yet')
      assert.equal(placeOf(node, film), 1, 'the place is the header')
    }
  )
}

// The worker of the web player, open on `film` through the web server. A seek lands on the byte `player.place`.
async function openWebPlayer(t, node, film) {
  const api = createApi({ node, acquirer: null })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    api.closeAllConnections()
    return new Promise((resolve) => api.close(resolve))
  })
  const origin = `http://127.0.0.1:${api.address().port}`
  const player = { place: 0 }
  const memory = new WebAssembly.Memory({ initial: 256 })
  const abi = new TextEncoder().encode(
    '{"tier":"full","mode":{"mse":1},"step":{"eof":0,"yield":1},"limits":{}}'
  )
  new Uint8Array(memory.buffer).set(abi, 256)
  const wasm = {
    memory,
    pt_abi_json: () => 0,
    pt_json_ptr: () => 256,
    pt_json_len: () => abi.length,
    pt_alloc: () => 4096,
    pt_free: () => {},
    pt_configure: () => 0,
    pt_step: () => 1, // it waits for data
    pt_seek: () => 0,
    pt_seek_hint: () => 1,
    pt_out_dur: () => player.place,
    pt_cache_block_state: () => 0,
    pt_cache_seek_offset: () => BigInt(player.place),
    pt_cache_set_prewarm: () => {},
    pt_cache_promote_prewarm: () => 1
  }
  const self = { origin, performance, postMessage: () => {} }
  const ctx = vm.createContext({
    self,
    wasm,
    performance,
    URL,
    TextDecoder,
    TextEncoder,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch
  })
  vm.runInContext(
    readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8'),
    ctx
  )
  ctx.url = `${origin}/v1/blob${new URL(node.streamUrl(film)).search}`
  player.eval = (code) => vm.runInContext(code, ctx)
  player.send = (data) => self.onmessage({ data })
  player.eval(
    `activateWasm(globalThis.wasm); closed = false; configured = true; streamingMode = true; streamUrl = url; streamLen = ${film.size}; activeSeq = 1`
  )
  t.after(() => player.eval('closed = true; abortWorkerPrefetch(); abortSeekPrewarm(true)'))
  return player
}

test(
  'a hover on the seek bar that is refused gives nothing back',
  { timeout: 180_000 },
  async (t) => {
    const films = { film: 512, idle: 64 }
    const { node, refs, disk, connect } = await openTv(t, films, { streamServer: true })
    const { film, idle } = refs
    const core = await node.blobCore(film.blobs)
    await core.clear(256, 512)
    core.emit('append') // the engine counts the blocks again
    await sleep(200)
    const player = await openWebPlayer(t, node, film)
    const close = await readHttp(node, film, 0, 48)
    await close()
    const position = placeOf(node, film)
    const before = await held(node, film, 48)
    disk.free = 900 * MiB
    t.after(connect())
    player.place = 400 * BLOB_BLOCK_SIZE
    await withoutRoom(async () => {
      player.send({ cmd: 'prewarmSeek', time: 60 })
      await player.eval('seekPrewarm.promise')
    })
    await until(async () => (await held(node, idle)) === 0, 'the pass ran', 200)
    await node.enforceCacheCeiling() // to the end of that pass
    assert.equal(await held(node, film, 48), before, 'the film that nobody watched yet')
    assert.equal(placeOf(node, film), position, 'the viewer did not move')
  }
)

test('a click after the hover moves the place', { timeout: 60_000 }, async (t) => {
  const { node, refs } = await openTv(t, { film: 512 }, { streamServer: true })
  const { film } = refs
  const player = await openWebPlayer(t, node, film)
  const close = await readHttp(node, film, 0, 48)
  await close()
  const place = () => placeOf(node, film)
  const before = place()
  player.place = 300 * BLOB_BLOCK_SIZE
  player.send({ cmd: 'prewarmSeek', time: 60 })
  await player.eval('seekPrewarm.promise')
  assert.equal(player.eval('seekPrewarm.ready'), true, 'the worker holds the data')
  await until(() => node.blobServer.activeStreams === 0, 'the hover ends')
  assert.equal(place(), before, 'a hover is no place')
  player.send({ cmd: 'seek', seq: 2, time: 60, videoStream: 0, audioStream: -1, subStream: -1 })
  for (let i = 0; i < 200 && place() <= before; i++) await sleep(20)
  assert.ok(place() >= player.place, `the viewer is at ${place()}`)
})

// The hovered part serves the click, so the relay hears of it with the next read. Where that read would start in the
// last 16 MiB it counts as a look at the index, so a click before them reads from its landing. A known limit: after a
// click inside them playback stops at the cap until something else makes room.
for (const [where, at] of [
  ['before the last part makes room', 400],
  ['that ends where the last part begins makes room', 472],
  ['in the last part makes no room', 484]
]) {
  test(`a click on a finished hover ${where}`, { timeout: 180_000 }, async (t) => {
    const films = { film: 512, unfinished: 24 }
    const { node, refs, connect } = await openTv(t, films, { streamServer: true })
    const { film, unfinished } = refs
    const core = await node.blobCore(film.blobs)
    await core.clear(256, at)
    await core.clear(at + 8, 512)
    core.emit('append') // the engine counts the blocks again
    await sleep(200)
    // The save ends first: one that still loads is the newest film, and a pass then clears the film that waits.
    t.after(connect())
    for (let i = 0; i < 100 && (await held(node, unfinished)) < 24; i++) await sleep(100)
    const player = await openWebPlayer(t, node, film)
    const close = await readHttp(node, film, 0, 16)
    await close()
    node.setCacheMaxBytes((await held(node, film)) * BLOB_BLOCK_SIZE) // the film fills it
    player.place = at * BLOB_BLOCK_SIZE
    player.send({ cmd: 'prewarmSeek', time: 60 })
    await player.eval('seekPrewarm.promise')
    assert.equal(player.eval('seekPrewarm.ready'), true, 'the worker holds the data')
    player.send({ cmd: 'seek', seq: 2, time: 60, videoStream: 0, audioStream: -1, subStream: -1 })
    const pass = async () => {
      await sleep(500)
      await node.enforceCacheCeiling()
      return (await held(node, film)) - (await held(node, film, 256))
    }
    if (at < 480) {
      await until(async () => (await pass()) < 256, 'the part that was watched makes room')
      const goesOn = async () => (await held(node, film, at + 8)) > 0
      if (at === 400) await until(goesOn, 'the film goes on by itself', 200)
      // The next request of a player: the one in this test takes no block as whole and asks for the first one again.
      const next = `${(at + 8) * BLOB_BLOCK_SIZE}-${(at + 12) * BLOB_BLOCK_SIZE - 1}`
      // What the worker loads can take the room first: a player that is refused asks again.
      const answered = async () => (await ask(node, film, next)) === 4 * BLOB_BLOCK_SIZE
      await until(answered, 'the film goes on', 1000)
    } else {
      for (let i = 0; i < 4; i++) assert.equal(await pass(), 256, 'nothing is given back')
      assert.equal(await held(node, film, at + 8), 0, 'the film waits')
    }
    assert.equal(await held(node, unfinished), 24, 'the save stays')
  })
}

test('a short read further on does not move the place past the read that plays', async (t) => {
  const { node, refs } = await openTv(t, { film: 512 }, { streamServer: true })
  const { film } = refs
  const { blobServer } = node
  const close = await readHttp(node, film, 48, 8)
  await sleep(500) // it is full: the relay gives it no more
  const at = 300 * BLOB_BLOCK_SIZE
  assert.equal(await ask(node, film, `${at}-${at + 4095}`), 4096)
  await close()
  await until(() => blobServer.activeStreams === 0, 'its requests end')
  const position = placeOf(node, film)
  assert.ok(position >= 56 * BLOB_BLOCK_SIZE && position < at, `the viewer is at ${position}`)
})

for (const [what, off] of [
  ['a gap', -1],
  ['an overlap', 1]
]) {
  test(`two requests at once with ${what} keep the place of the earlier part`, async (t) => {
    const { node, refs } = await openTv(t, { film: 512 }, { streamServer: true })
    const { film } = refs
    const { blobServer } = node
    const close = await readHttp(node, film, 48, 8)
    await sleep(500) // it is full: the relay gives it no more
    const end = 48 * BLOB_BLOCK_SIZE + off
    assert.equal(await ask(node, film, `${end - 4096}-${end - 1}`), 4096)
    await close()
    await until(() => blobServer.activeStreams === 0, 'its requests end')
    assert.equal(placeOf(node, film), end)
  })
}

test('a long read that ends after a short one says where the viewer is', async (t) => {
  const { node, refs } = await openTv(t, { film: 512 }, { streamServer: true })
  const { film } = refs
  const { blobServer } = node
  const place = () => placeOf(node, film)
  const headers = { range: 'bytes=0-' }
  const res = await new Promise((resolve, reject) => {
    const req = http.get(node.streamUrl(film), { headers, agent: false }, resolve)
    req.once('error', reject)
  })
  res.on('error', () => {})
  let got = 0
  let end = 100 * BLOB_BLOCK_SIZE
  res.on('data', (chunk) => {
    got += chunk.length
    if (got >= end) res.pause()
  })
  await until(() => got >= end, 'the read gets data')
  // A second reader far behind holds the place back while both are open.
  const at = 40 * BLOB_BLOCK_SIZE
  const close = await readHttp(node, film, 40, 1)
  assert.ok(place() >= at && place() < end, `the earlier of the two, not ${place()}`)
  await close()
  end = 200 * BLOB_BLOCK_SIZE
  res.resume()
  await until(() => got >= end, 'the read goes on')
  res.destroy()
  await until(() => blobServer.activeStreams === 0, 'its request ends')
  assert.ok(place() >= end, `the viewer is at ${place()}`)
})

test('a film opened while the first pass of a start runs is kept', async (t) => {
  const { node, refs, disk } = await openTv(t, { one: 48, two: 48 })
  const { clear } = Hypercore.prototype
  let opened = null
  t.mock.method(Hypercore.prototype, 'clear', async function (...args) {
    if (!opened) {
      opened = refs.one.blobs === this.key.toString('hex') ? refs.two : refs.one
      await node.blobCore(opened.blobs)
    }
    return clear.apply(this, args)
  })
  disk.free = 900 * MiB
  await node.enforceCacheCeiling()
  const other = opened === refs.one ? refs.two : refs.one
  assert.equal(await held(node, other), 0, 'the pass ran')
  assert.equal(await held(node, opened), 48, 'the film that was opened')
})

// A player reads the end of the film for its index: after the header when it starts, or later when it seeks. The app's
// own pass runs next.
const end = `${512 * BLOB_BLOCK_SIZE - 4096}-`
const looks = {
  // The web player asks for the same range again and again (web/assets/player-worker.js).
  'is refused, also after the header': { here: false, ranges: [end, '0-0', end, end, end] },
  'is refused again and again as a suffix': { here: false, ranges: ['-4096', '-4096', '-4096'] },
  'is served': { here: true, ranges: ['-4096', end, end] },
  'is refused after a long play': { here: false, ranges: [end], played: 200 },
  'is served after a long play': { here: true, ranges: [end], played: 200 }
}
for (const [what, { here, ranges, played = 0 }] of Object.entries(looks)) {
  test(
    `a read of the end of a film that ${what} gives nothing back`,
    { timeout: 180_000 },
    async (t) => {
      const films = { film: 512, idle: 64 }
      const { node, refs, disk, connect } = await openTv(t, films, { streamServer: true })
      const { film, idle } = refs
      const core = await node.blobCore(film.blobs)
      await core.clear(256, here ? 511 : 512)
      core.emit('append') // the engine counts the blocks again
      await sleep(200)
      const close = await readHttp(node, film, 0, 200)
      await close()
      const before = await held(node, film, played)
      disk.free = 900 * MiB
      t.after(connect())
      // On a full disk each request makes a pass due, two seconds later.
      if (!played) assert.equal(await ask(node, film, '0-0'), 1)
      for (const range of ranges) {
        if (range === '0-0') assert.equal(await ask(node, film, range), 1)
        else if (here) assert.equal(await ask(node, film, range), 4096)
        else await askWithoutRoom(node, film, range)
      }
      await until(async () => (await held(node, idle)) === 0, 'the pass ran', 200)
      await node.enforceCacheCeiling() // to the end of that pass
      assert.equal(await held(node, film, played), before, 'the film that nobody watched yet')
    }
  )
}

test('a request without room deletes no saved or own title', { timeout: 180_000 }, async (t) => {
  const blocks = 192
  const films = { film: blocks, saved: blocks, unfinished: blocks }
  const { node, refs, disk, connect } = await openTv(t, films, { streamServer: true })
  await node.keepCopy(refs.saved.blobs)
  const upload = await node.publish(
    { id: 'film:upload', title: 'Upload' },
    Readable.from(Array(blocks).fill(block))
  )
  // Before the last part of the film, so that a request for it is a place, not a look.
  const missing = 150
  disk.free = 900 * MiB
  t.after(connect())
  await sleep(500) // the full disk stops the unfinished save, which a slow start can have begun
  for (const ref of [refs.unfinished, refs.saved]) {
    const core = await node.blobCore(ref.blobs)
    await core.clear(missing, missing + 1)
    core.emit('append') // the engine counts the blocks again
  }
  await sleep(200)
  const saving = await held(node, refs.unfinished)
  for (const ref of [refs.unfinished, refs.saved]) {
    const close = await readHttp(node, ref, 0, 60)
    await close()
    await askWithoutRoom(node, ref, `${missing * BLOB_BLOCK_SIZE}-`)
  }
  assert.equal(disk.stuck, false, 'the app does not stand still')
  await until(async () => (await held(node, refs.film)) === 0, 'the pass ran', 200)
  assert.ok((await held(node, refs.unfinished)) >= saving, 'unfinished save')
  assert.ok((await held(node, refs.saved)) >= blocks - 1, 'saved title')
  assert.equal(await held(node, upload), blocks, 'upload')
})

test(
  'a request for an idle film stops the cleanup that is about to clear it',
  { timeout: 180_000 },
  async (t) => {
    const films = { film: 64, idle: 64 }
    const { node, refs, disk } = await openTv(t, films, { streamServer: true })
    await node.blobCore(refs.film.blobs)
    await node.enforceCacheCeiling({ keepHex: refs.film.blobs })
    const { storage } = node.store
    const { getInfo } = storage
    const idle = hypercoreCrypto.discoveryKey(Buffer.from(refs.idle.blobs, 'hex'))
    let play = null
    storage.getInfo = async (discoveryKey, ...rest) => {
      const info = await getInfo.call(storage, discoveryKey, ...rest)
      if (!play && idle.equals(discoveryKey)) {
        play = readHttp(node, refs.idle, 0, 1).catch((err) => err)
        await sleep(500)
      }
      return info
    }
    disk.free = 900 * MiB
    await node.enforceCacheCeiling({ keepHex: refs.film.blobs })
    assert.ok(play, 'the cleanup came to the idle film')
    assert.equal(await held(node, refs.idle), 64, 'the film that is asked for stays whole')
    await play
  }
)

// The cap pass begins while a request plays and is held before its first delete. It stops, because the request ends.
test(
  'a cap pass that is asked for while another one runs makes room itself',
  { timeout: 60_000 },
  async (t) => {
    const { get } = Hypercore.prototype
    const inTrim = Promise.withResolvers()
    const ended = Promise.withResolvers()
    let core = null
    // Before the node closes, which waits for the pass: also after a failure or a time-out.
    t.after(() => {
      Hypercore.prototype.get = get
      if (core) delete core.count // the prototype's again
      inTrim.resolve()
      ended.resolve()
    })
    const { node, refs, connect } = await openTv(t, { film: 64 }, { streamServer: true })
    const { film } = refs
    await node.clearCache(null)
    node.setCacheMaxBytes(24 * MiB)
    t.after(connect())
    const last = 22 * MiB
    assert.equal(await ask(node, film, `0-${last - 1}`), last)
    core = await node.blobCore(film.blobs)
    const { count } = core
    // The last block of the request waits until the pass has read the place of the player, and the pass for its end.
    Hypercore.prototype.get = async function (index, ...rest) {
      const block = await get.call(this, index, ...rest)
      if (index === 47) await inTrim.promise
      return block
    }
    core.count = async (...args) => {
      inTrim.resolve()
      await ended.promise
      return count.apply(core, args)
    }
    let seen = 0
    let pass = null
    core.on('download', () => {
      if (++seen === 4) pass = node.enforceCacheCeiling()
    })
    assert.equal(await ask(node, film, `${last}-${24 * MiB - 1}`), 2 * MiB)
    assert.ok(pass, 'the cap pass began before the request ended')
    const second = node.enforceCacheCeiling()
    ended.resolve()
    await Promise.all([pass, second])
    assert.equal(
      await ask(node, film, `${24 * MiB}-${26 * MiB - 1}`),
      2 * MiB,
      'the next request is answered whole'
    )
  }
)
