// A film played inside the app is cache: on a full disk it gives its watched part back by the rules of a cast, and
// after its player closes all of it. A saved title, an unfinished save and an upload stay, also while they play.
import test from 'node:test'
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
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hypercore from 'hypercore'
import hypercoreCrypto from 'hypercore-crypto'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { blobSpecEncoding, createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE, formatWatchUri } from '../src/protocol.js'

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
async function openTv(t, films, opts = {}) {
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
    bootstrap: [],
    ...opts
  })
  const media = createMediaSessionManager({
    getStore: () => node.openStoreSession(),
    resolveBlob: node.resolveBlob,
    findEntry: node.findEntry,
    windowBytes: node.blobWindowBytes
  })
  node.registerMediaSessions(media)

  // Connects the writer, which has every film, and returns how to cut it off.
  const connect = () => {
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
  const cut = connect()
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
  return { node, media, refs, disk, storage, connect }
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

// A player that reads the film over HTTP from block `from`, and waits once it has `blocks` blocks. Below 0: a suffix.
async function readHttp(node, ref, from, blocks) {
  const headers = { range: `bytes=${from * BLOB_BLOCK_SIZE}${from < 0 ? '' : '-'}` }
  const res = await new Promise((resolve, reject) => {
    http.get(node.streamUrl(ref), { headers, agent: false }, resolve).once('error', reject)
  })
  assert.equal(res.statusCode, 206)
  res.on('error', () => {})
  let got = 0
  await new Promise((resolve) => {
    res.on('data', (chunk) => {
      got += chunk.length
      if (got < blocks * BLOB_BLOCK_SIZE) return
      res.pause()
      resolve()
    })
  })
  return async () => {
    const open = node.blobServer.activeStreams
    res.destroy()
    while (node.blobServer.activeStreams >= open) await sleep(10)
  }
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
  while (node.blobServer.activeStreams === open) await sleep(10)
  await sleep(200)
  assert.equal(node.blobServer.activeStreams, open + 1, 'it waits for the block')
  return async () => {
    req.destroy()
    while (node.blobServer.activeStreams > open) await sleep(10)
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
    await tv.read(100, 1)
    await withoutBlock(tv, async (range) => {
      tv.disk.free = 900 * MiB
      // Without a peer it waits for its place in the film, and never asks for room.
      const cut = tv.connect()
      await askWithoutRoom(tv.node, tv.film, range)
      cut()
    })
    return { needed: 100, trimmed: true }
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
    const { position } = tv.node.blobServer.trimPosition(tv.film.blobs)
    assert.equal(position, 300 * BLOB_BLOCK_SIZE, 'the place it asked for')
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
    const { needed, trimmed, missing = 0, after } = await run(tv)
    disk.free = 900 * MiB
    await node.enforceCacheCeiling({ keepHex: film.blobs })
    assert.equal(
      await held(node, film, needed),
      512 - needed - missing,
      'what a player still needs'
    )
    assert.equal(
      (await held(node, film)) < 512 - missing,
      trimmed,
      'what is behind the player goes'
    )
    await after?.()
  })
}

// Runs `fn`, after which a paused reader gets data, and waits until that response has had no room for more for 0.5 s.
async function untilFull(fn) {
  const { write } = http.ServerResponse.prototype
  let out = null
  http.ServerResponse.prototype.write = function (...args) {
    out = this
    return write.apply(this, args)
  }
  try {
    const result = await fn()
    for (let full = 0; full < 10; full = out?.writableNeedDrain ? full + 1 : 0) await sleep(50)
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
    await readHttp(node, film, 320, 1)
    const core = await dropBlock({ node, film }, 20)
    await openWithoutData({ node, film }, `${20 * BLOB_BLOCK_SIZE}-`, marks)
    const start = Date.now()
    let skew = 0
    t.mock.method(Date, 'now', () => start + skew)
    disk.free = 900 * MiB
    const trim = async () => {
      await node.enforceCacheCeiling({ keepHex: film.blobs })
      assert.equal(await held(node, film, 320), 192, 'what the viewer still needs')
      return held(node, film)
    }
    assert.equal(await trim(), 511, 'it holds the trim')
    skew = 25_000
    assert.equal(await trim(), 511, 'it still holds the trim')
    skew = 31_000
    const left = await trim()
    if (!frees) return assert.equal(left, 511, 'a player holds the trim for good')
    assert.ok(left < 511, 'the watched part makes room')
    disk.free = Infinity
    const cut = connect()
    await untilFull(() => core.download({ start: 0, end: 320 }).done())
    cut()
    assert.equal(node.blobServer.activeStreams, 2, 'the hover is still open')
    disk.free = 900 * MiB
    await trim()
    assert.equal(await held(node, film, 20), 492, 'with new data it holds the trim again')
  })
}

// A reader from block `from` to the end that pauses at its first data. `blocks(n)` waits up to 10 s for `n` blocks.
async function openPaused(node, ref, from, marks = {}) {
  const headers = { range: `bytes=${from * BLOB_BLOCK_SIZE}-`, ...marks }
  const res = await new Promise((resolve, reject) => {
    http.get(node.streamUrl(ref), { headers, agent: false }, resolve).once('error', reject)
  })
  res.on('error', () => {})
  let got = 0
  await untilFull(() => {
    res.on('data', (chunk) => (got += chunk.length))
    res.once('data', () => res.pause())
  })
  const blocks = async (n) => {
    for (let i = 0; i < 100 && got < n * BLOB_BLOCK_SIZE; i++) await sleep(100)
    return got / BLOB_BLOCK_SIZE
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
    await readHttp(node, film, 320, 1)
    await dropBlock({ node, film }, 60)
    const hover = await openPaused(node, film, 20, { 'x-peartube-probe': 'index' })
    const start = Date.now()
    let skew = 31_000
    t.mock.method(Date, 'now', () => start + skew)
    disk.free = 900 * MiB
    const trim = async (from) => {
      await node.enforceCacheCeiling({ keepHex: film.blobs })
      assert.equal(await held(node, film, 320), 192, 'what the viewer still needs')
      return held(node, film, from)
    }
    assert.equal(await trim(20), 491, 'a paused hover holds the trim')
    disk.free = Infinity // on a full disk the missing block is refused at once
    hover.res.resume()
    assert.equal(await hover.blocks(40), 40, 'it goes on to the missing block')
    assert.equal(node.blobServer.activeStreams, 2, 'and waits for it')
    disk.free = 900 * MiB
    skew += 25_000
    assert.equal(await trim(44), 467, 'it holds the trim 25 s after the pause')
    skew += 6_000
    assert.ok((await trim(44)) < 467, 'it waited 30 s for data: the watched part makes room')
  }
)

// One request for each 16 MiB, as some players read, or 2 MiB, as the web player reads. The cap pass runs when none is
// open.
for (const [stepMiB, capMiB] of [
  [16, 128],
  [2, 24]
]) {
  test(
    `a film larger than the cap plays to its end over requests of ${stepMiB} MiB`,
    { timeout: 180_000 },
    async (t) => {
      const { node, refs, connect } = await openTv(t, { film: 512 }, { streamServer: true })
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
    assert.ok(node.blobServer.trimPosition(film.blobs).position >= 490 * BLOB_BLOCK_SIZE)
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
      for (let i = 0; i < 20 && (await held(node, idle)) > 0; i++) await sleep(1000)
      assert.equal(await held(node, idle), 0, 'the pass ran')
      await node.enforceCacheCeiling() // to the end of that pass
      assert.equal(await held(node, film), before, 'the film that nobody watched yet')
      assert.equal(node.blobServer.trimPosition(film.blobs).position, 1, 'the place is the header')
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
    const { position } = node.blobServer.trimPosition(film.blobs)
    const before = await held(node, film, 48)
    disk.free = 900 * MiB
    t.after(connect())
    player.place = 400 * BLOB_BLOCK_SIZE
    await withoutRoom(async () => {
      player.send({ cmd: 'prewarmSeek', time: 60 })
      await player.eval('seekPrewarm.promise')
    })
    for (let i = 0; i < 20 && (await held(node, idle)) > 0; i++) await sleep(1000)
    assert.equal(await held(node, idle), 0, 'the pass ran')
    await node.enforceCacheCeiling() // to the end of that pass
    assert.equal(await held(node, film, 48), before, 'the film that nobody watched yet')
    assert.equal(
      node.blobServer.trimPosition(film.blobs).position,
      position,
      'the viewer did not move'
    )
  }
)

test('a click after the hover moves the place', { timeout: 60_000 }, async (t) => {
  const { node, refs } = await openTv(t, { film: 512 }, { streamServer: true })
  const { film } = refs
  const player = await openWebPlayer(t, node, film)
  const close = await readHttp(node, film, 0, 48)
  await close()
  const place = () => node.blobServer.trimPosition(film.blobs).position
  const before = place()
  player.place = 300 * BLOB_BLOCK_SIZE
  player.send({ cmd: 'prewarmSeek', time: 60 })
  await player.eval('seekPrewarm.promise')
  assert.equal(player.eval('seekPrewarm.ready'), true, 'the worker holds the data')
  while (node.blobServer.activeStreams > 0) await sleep(10)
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
  ['that reaches into the last part makes room', 476],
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
    for (let i = 0; i < 10; i++) {
      await sleep(500)
      await node.enforceCacheCeiling()
    }
    const watched = (await held(node, film)) - (await held(node, film, 256))
    if (at < 480) {
      assert.ok(watched < 256, 'the part that was watched makes room')
      if (at === 400) assert.ok((await held(node, film, at + 8)) > 0, 'the film goes on by itself')
      // The next request of a player: the one in this test takes no block as whole and asks for the first one again.
      const next = `${(at + 8) * BLOB_BLOCK_SIZE}-${(at + 12) * BLOB_BLOCK_SIZE - 1}`
      assert.equal(await ask(node, film, next), 4 * BLOB_BLOCK_SIZE, 'the film goes on')
    } else {
      assert.equal(watched, 256, 'nothing is given back')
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
  while (blobServer.activeStreams > 0) await sleep(10)
  const { position } = blobServer.trimPosition(film.blobs)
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
    while (blobServer.activeStreams > 0) await sleep(10)
    assert.equal(blobServer.trimPosition(film.blobs).position, end)
  })
}

test('a long read that ends after a short one says where the viewer is', async (t) => {
  const { node, refs } = await openTv(t, { film: 512 }, { streamServer: true })
  const { film } = refs
  const { blobServer } = node
  const place = () => blobServer.trimPosition(film.blobs).position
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
  while (got < end) await sleep(10)
  // A second reader far behind holds the place back while both are open.
  const at = 40 * BLOB_BLOCK_SIZE
  const close = await readHttp(node, film, 40, 1)
  assert.ok(place() >= at && place() < end, `the earlier of the two, not ${place()}`)
  await close()
  end = 200 * BLOB_BLOCK_SIZE
  res.resume()
  while (got < end) await sleep(10)
  res.destroy()
  while (blobServer.activeStreams > 0) await sleep(10)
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
  'is refused': { here: false, ranges: [end] },
  'is refused again after the header': { here: false, ranges: [end, '0-0', end] },
  // The web player asks for the same range again and again (web/assets/player-worker.js).
  'is refused three times': { here: false, ranges: [end, end, end] },
  'is refused as a suffix': { here: false, ranges: ['-4096'] },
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
      for (let i = 0; i < 20 && (await held(node, idle)) > 0; i++) await sleep(1000)
      assert.equal(await held(node, idle), 0, 'the pass ran')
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
  for (let i = 0; i < 20 && (await held(node, refs.film)) > 0; i++) await sleep(1000)
  assert.equal(await held(node, refs.film), 0, 'the pass ran')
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
    // Open, as it is while a peer reads it: the trim passes over a core that is not.
    await node.blobCore(upload.blobs)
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
  const clock = movableClock(t)
  await media.close(handle)
  await clock.hold()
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

// A clock that `pass` moves on until `done`, or for `ms`. It never goes back.
function movableClock(t) {
  const now = Date.now
  let skew = 0
  let stopped = null
  t.mock.method(Date, 'now', () => stopped ?? now() + skew)
  return {
    advance: (ms) => (skew += ms),
    stop: () => (stopped = Date.now()),
    start: () => (stopped = null),
    // The 40 s for which a closed film is kept, from the tick that saw the close.
    async hold() {
      await sleep(2500)
      skew += 40_000
    },
    async pass(done, ms = 20_000) {
      const end = now() + ms
      while (!(await done()) && now() < end) {
        await sleep(500)
        skew += 5000
      }
      return done()
    }
  }
}

const openFilm = (media, { blobs, blob }) =>
  media.open({ kind: 'p2p', blobs, blobSpec: c.encode(blobSpecEncoding, blob), purpose: 'play' })

test('a film that two players read is not trimmed', { timeout: 180_000 }, async (t) => {
  const blocks = 192
  const films = { film: blocks, twice: blocks, cast: blocks }
  const { node, media, refs, disk } = await openTv(t, films)
  const clock = movableClock(t)
  // One player waits at 16 MiB, the other one at the end.
  await play(media, refs.twice, 32)
  await play(media, refs.twice)
  await play(media, refs.cast)
  const endCast = node.trackRead(refs.cast.blobs)
  // A handle that never read is no second player.
  await openFilm(media, refs.film)
  await play(media, refs.film)
  disk.free = 900 * MiB
  const trimmed = await clock.pass(async () => (await held(node, refs.film)) < blocks)
  assert.ok(trimmed, 'the film with one player is trimmed')
  await clock.pass(() => false, 3000)
  assert.equal(await held(node, refs.twice), blocks, 'two players in the app')
  assert.equal(await held(node, refs.cast), blocks, 'a player in the app and a cast')
  endCast()
  assert.ok(await clock.pass(async () => (await held(node, refs.cast)) < blocks), 'the cast ended')
})

test(
  'a seek does not trim what the read before it still needs',
  { timeout: 180_000 },
  async (t) => {
    const blocks = 192
    const { node, media, refs, disk } = await openTv(t, { film: blocks })
    const clock = movableClock(t)
    const { handle } = await openFilm(media, refs.film)
    const slow = { handle, offset: 32 * BLOB_BLOCK_SIZE, length: 4 * BLOB_BLOCK_SIZE }
    let release
    const held16 = new Promise((resolve) => (release = resolve))
    const slowRead = media.readStream(slow, () => held16)
    const all = { handle, offset: 0, length: blocks * BLOB_BLOCK_SIZE }
    await media.readStream(all, async () => true)
    disk.free = 900 * MiB
    await clock.pass(() => false, 6000)
    assert.equal(await held(node, refs.film, 32), blocks - 32, 'the slow read keeps its blocks')
    release(true)
    await slowRead
    await media.readStream(all, async () => true)
    assert.ok(
      await clock.pass(async () => (await held(node, refs.film)) < blocks),
      'one read is left'
    )
  }
)

test(
  'a seek back during a trim keeps what the player went back to',
  { timeout: 180_000 },
  async (t) => {
    const { node, media, refs } = await openTv(t, { film: 192 })
    const { blobs, blob } = refs.film
    const handle = await play(media, refs.film)
    const core = await node.blobCore(blobs)
    const { clear } = core
    let release
    const drained = new Promise((resolve) => (release = resolve))
    let back
    // The first clear waits until the player went back to block 100.
    core.clear = async (...args) => {
      core.clear = clear
      const read = { handle, offset: 100 * BLOB_BLOCK_SIZE, length: 4 * BLOB_BLOCK_SIZE }
      back = media.readStream(read, () => drained)
      while (media.streamProgress().get(blobs) > 104 * BLOB_BLOCK_SIZE) await sleep(10)
      return clear.apply(core, args)
    }
    const plan = { playheadByte: 192 * BLOB_BLOCK_SIZE, keepBehindBytes: 8 * MiB }
    await node.evictBehind(blobs, blob, plan)
    const left = await held(node, refs.film)
    const kept = await held(node, refs.film, 72)
    release(true)
    await back
    assert.ok(left < 192, 'the trim began')
    assert.equal(kept, 120, 'the blocks around the new place')
  }
)

test('a trim stops when its player closes', { timeout: 180_000 }, async (t) => {
  const { node, media, refs } = await openTv(t, { film: 192 })
  const { blobs, blob } = refs.film
  const handle = await play(media, refs.film)
  const core = await node.blobCore(blobs)
  const { clear } = core
  // During the first clear a cast takes over from the player.
  core.clear = async (...args) => {
    core.clear = clear
    await media.close(handle)
    node.trackRead(blobs)
    return clear.apply(core, args)
  }
  const plan = { playheadByte: 192 * BLOB_BLOCK_SIZE, keepBehindBytes: 8 * MiB }
  await node.evictBehind(blobs, blob, plan)
  assert.equal(await held(node, refs.film), 128, 'only the first clear')
})

test('a resume gives the player its time to settle again', { timeout: 180_000 }, async (t) => {
  const blocks = 192
  const { node, media, refs, disk } = await openTv(t, { film: blocks })
  const clock = movableClock(t)
  await play(media, refs.film)
  clock.advance(60_000)
  media.suspend()
  disk.free = 900 * MiB
  media.resume()
  await sleep(4000)
  assert.equal(await held(node, refs.film), blocks, 'nothing goes right after the resume')
  assert.ok(await clock.pass(async () => (await held(node, refs.film)) < blocks), 'trimmed later')
})

test('a film opened again is not trimmed at its old place', { timeout: 180_000 }, async (t) => {
  const blocks = 192
  const { node, media, refs, disk } = await openTv(t, { film: blocks })
  const clock = movableClock(t)
  await media.close(await play(media, refs.film))
  await openFilm(media, refs.film)
  disk.free = 900 * MiB
  await clock.pass(() => false, 6000)
  assert.equal(await held(node, refs.film), blocks)
})

test('a player that closes during a cache pass is not missed', { timeout: 180_000 }, async (t) => {
  const blocks = 192
  const { node, media, refs, disk, storage } = await openTv(t, { film: blocks })
  const handle = await play(media, refs.film)
  await node.gcStorage()
  const playing = bytesIn(storage)
  disk.free = 1900 * MiB
  const { streamingHexes } = media
  media.streamingHexes = () => {
    media.streamingHexes = streamingHexes
    const seen = streamingHexes()
    media.close(handle)
    return seen
  }
  await movableClock(t).hold()
  const end = Date.now() + 15_000
  while (bytesIn(storage) + 48 * MiB > playing && Date.now() < end) await sleep(100)
  assert.equal(await held(node, refs.film), 0, 'the film of the closed player goes')
})

test(
  'trimming a film keeps the film beside it in the same core',
  { timeout: 180_000 },
  async (t) => {
    const { node, media, refs, disk } = await openTv(t, { both: 288 })
    const clock = movableClock(t)
    const part = (first, count) => ({
      blobs: refs.both.blobs,
      blob: {
        blockOffset: first,
        blockLength: count,
        byteOffset: first * BLOB_BLOCK_SIZE,
        byteLength: count * BLOB_BLOCK_SIZE
      }
    })
    const beside = part(0, 96)
    const film = part(96, 192)
    await play(media, film)
    disk.free = 900 * MiB
    assert.ok(
      await clock.pass(async () => (await held(node, refs.both)) < 288),
      'the core is trimmed'
    )
    assert.equal(await held(node, beside), 96, 'the film beside it')
    const left = await held(node, film)
    await node.enforceCacheCeiling()
    assert.equal(
      await held(node, beside),
      96,
      'the film beside it, after a pass of the cache limit'
    )
    assert.ok((await held(node, film)) <= left)
  }
)

test(
  'the cache limit trims the film that plays, not one that is only open',
  { timeout: 180_000 },
  async (t) => {
    const { node, media, refs, disk } = await openTv(t, { both: 288 })
    const part = (first, count) => ({
      blobs: refs.both.blobs,
      blob: {
        blockOffset: first,
        blockLength: count,
        byteOffset: first * BLOB_BLOCK_SIZE,
        byteLength: count * BLOB_BLOCK_SIZE
      }
    })
    const unread = part(0, 96)
    const film = part(96, 192)
    await openFilm(media, unread)
    await play(media, film)
    disk.free = 900 * MiB
    await node.enforceCacheCeiling()
    assert.equal(await held(node, unread), 96, 'the film that is only open')
    assert.ok((await held(node, film)) < 192, 'the film that plays is trimmed')
  }
)

test(
  'a closed film that is still cast goes when the cast ends',
  { timeout: 180_000 },
  async (t) => {
    const blocks = 192
    const { node, media, refs, disk, storage } = await openTv(t, { film: blocks })
    const clock = movableClock(t)
    const handle = await play(media, refs.film)
    const endCast = node.trackRead(refs.film.blobs)
    await node.gcStorage()
    const playing = bytesIn(storage)
    disk.free = 1900 * MiB
    await media.close(handle)
    await sleep(3000)
    clock.advance(11 * 60_000)
    await sleep(2000)
    assert.equal(await held(node, refs.film), blocks, 'the cast still reads the film')
    endCast()
    await clock.hold()
    const end = Date.now() + 15_000
    while (bytesIn(storage) + 48 * MiB > playing && Date.now() < end) await sleep(100)
    assert.equal(await held(node, refs.film), 0, 'the film goes once nothing reads it')
  }
)

test(
  'the cache limit forgets the place of a player that closed',
  { timeout: 180_000 },
  async (t) => {
    const { node, media, refs, disk } = await openTv(t, { other: 24, film: 192 })
    await play(media, refs.other).then((handle) => media.close(handle))
    await sleep(2500)
    // Before the film, which is then the one used last.
    const other = await node.blobCore(refs.other.blobs)
    await sleep(10)
    const handle = await play(media, refs.film)
    // The cast is at 16 MiB, far behind the player.
    node.trackRead(refs.film.blobs)
    // The player closes while the other film is cleared.
    const { close } = other
    other.close = async (...args) => {
      await media.close(handle)
      return close.apply(other, args)
    }
    disk.free = 900 * MiB
    await node.enforceCacheCeiling()
    assert.equal(media.activeCount, 0, 'the player closed during the pass')
    assert.equal(await held(node, refs.other), 0, 'the other film goes')
    assert.equal(await held(node, refs.film), 192, 'the blocks that the cast reads next')
  }
)

test('a close counts for ten minutes, not for ever', { timeout: 180_000 }, async (t) => {
  const blocks = 128
  const { node, media, refs, disk, storage } = await openTv(t, { old: blocks, film: blocks })
  const clock = movableClock(t)
  await media.close(await play(media, refs.old))
  await sleep(2500)
  const handle = await play(media, refs.film)
  clock.advance(11 * 60_000)
  await sleep(1500)
  // Something other than a player reads the old film now.
  await node.resolveBlob(Buffer.from(refs.old.blobs, 'hex'), { blob: refs.old.blob })
  await node.gcStorage()
  const playing = bytesIn(storage)
  disk.free = 1900 * MiB
  await media.close(handle)
  await clock.hold()
  const end = Date.now() + 20_000
  while (bytesIn(storage) + 32 * MiB > playing && Date.now() < end) await sleep(100)
  await sleep(1000)
  assert.equal(await held(node, refs.film), 0, 'the film of the closed player goes')
  assert.equal(await held(node, refs.old), blocks, 'the film that is read now stays')
})

test('a closed film is kept 40 s for a second Play', { timeout: 180_000 }, async (t) => {
  const blocks = 48
  const realNow = Date.now
  // A film on a disk over its limit, whose player has just closed. `left` counts its blocks without touching it.
  async function closeFilm(t, films = {}) {
    const tv = await openTv(t, { film: blocks, ...films })
    const clock = movableClock(t)
    const handle = await play(tv.media, tv.refs.film)
    const core = await tv.node.blobCore(tv.refs.film.blobs)
    const left = async () => (core.closed ? 0 : core.count(0, blocks))
    const gone = async () => {
      for (let i = 0; i < 100 && (await left()) > 0; i++) await sleep(100)
      return (await left()) === 0
    }
    tv.disk.free = 1900 * MiB
    await tv.media.close(handle)
    return { ...tv, clock, left, gone }
  }

  await t.test('Play again finds the film', async (t) => {
    const { node, media, refs, clock, left } = await closeFilm(t)
    // Play opens the link of the film at once, before any timer has seen the close. Its player opens the film later.
    const link = formatWatchUri({ ...refs.film, id: 'film:again', title: 'Again' })
    const { entry } = await node.openUri(link)
    await sleep(2500)
    clock.advance(25_000)
    await sleep(4000)
    assert.equal(await left(), blocks, 'the film that Play chose')
    const { handle } = await media.open({ kind: 'p2p', key: entry.key, purpose: 'play' })
    clock.advance(20_000)
    await sleep(2500)
    assert.equal(await left(), blocks, 'the film that plays again')
    await media.close(handle)
  })

  await t.test('the film goes after 40 s, touched or not', async (t) => {
    const { node, refs, clock, left, gone } = await closeFilm(t)
    await sleep(2500)
    clock.advance(30_000)
    await sleep(2500)
    assert.equal(await left(), blocks, 'before the 40 s, though nothing touched it')
    for (let i = 0; i < 3; i++) {
      await node.blobCore(refs.film.blobs)
      await sleep(500)
    }
    clock.advance(10_000)
    assert.ok(await gone(), 'after the 40 s, though it was touched')
  })

  await t.test('the next film takes its place, opened in the same millisecond', async (t) => {
    const { node, media, refs, clock, disk, left } = await closeFilm(t, { next: blocks })
    const handle = await play(media, refs.next)
    clock.stop()
    await node.blobCore(refs.film.blobs)
    await node.blobCore(refs.next.blobs)
    clock.start()
    disk.free = 1900 * MiB
    await node.enforceCacheCeiling()
    assert.equal(await left(), 0, 'the closed film')
    assert.ok((await held(node, refs.next)) > 0, 'the film that plays')
    await media.close(handle)
  })
  assert.equal(Date.now, realNow, 'the test clock is gone')

  await t.test('the next film can take its place at once', async (t) => {
    const { node, media, refs, disk, left } = await closeFilm(t, { next: blocks })
    const handle = await play(media, refs.next)
    disk.free = 1900 * MiB
    await node.enforceCacheCeiling()
    assert.equal(await left(), 0, 'the closed film')
    assert.ok((await held(node, refs.next)) > 0, 'the film that plays')
    await media.close(handle)
  })
})
