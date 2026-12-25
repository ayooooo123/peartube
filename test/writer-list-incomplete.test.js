// Removing a video deletes its file only when this device is the channel's sole writer. When the list of writers cannot
// be read to its end, another linked device may still list the same file, so the file stays.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import b4a from 'b4a'
import Hyperblobs from 'hyperblobs'
import hypercoreCrypto from 'hypercore-crypto'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const ID = 'imdb:tt0000941'
const BLOCK = 512 * 1024
const BLOCKS = 4

async function until(fn, label) {
  const end = Date.now() + 45_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) assert.fail(`timed out: ${label}`)
    await delay(100)
  }
}

async function setup(t) {
  const net = await createTestnet(3)
  const open = new Set()
  const dirs = []
  t.after(async () => {
    for (const node of open) await node.close()
    await net.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  const tmp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-writer-list-'))
    dirs.push(dir)
    return dir
  }
  const start = async (opts) => {
    const node = await createNode({ bootstrap: net.bootstrap, ...opts })
    open.add(node)
    return node
  }
  const stop = async (node) => {
    open.delete(node)
    await node.close()
  }
  return { tmp, start, stop }
}

// How many blocks of `hex` this node has on its disk.
async function held(node, hex, start = 0, end = BLOCKS) {
  const key = b4a.from(hex, 'hex')
  if (!(await node.store.storage.hasCore(hypercoreCrypto.discoveryKey(key)))) return 0
  const core = node.store.get({ key, active: false })
  await core.ready()
  const count = await core.count(start, end)
  await core.close()
  return count
}

const unavailable = () => Object.assign(new Error('Request timed out'), { code: 'REQUEST_TIMEOUT' })

// A read of the writer list that ends early, as when its next block sits only on a peer that is away.
const BREAKS = {
  'the first record': (view) => breakStream(view, async function* () {}),
  'the middle of the list': (view, self) =>
    breakStream(view, async function* (records) {
      let own = 0
      for await (const record of records) {
        if (!b4a.toString(record.key).endsWith(self)) continue
        own++
        yield record
      }
      assert.equal(own, 1, 'premise: one record is read before the end')
    }),
  'the record of a removed founder': (view) => breakGet(view, 'revoked/')
}

function breakStream(view, before) {
  const real = view.createReadStream
  view.createReadStream = function (opts) {
    const stream = real.call(this, opts)
    if (!opts?.gte || b4a.toString(opts.gte) !== 'writer/') return stream
    return (async function* () {
      yield* before(stream)
      throw unavailable()
    })()
  }
}

function breakGet(view, prefix) {
  const real = view.get
  view.get = function (key, opts) {
    if (b4a.toString(key).startsWith(prefix)) return Promise.reject(unavailable())
    return real.call(this, key, opts)
  }
}

for (const [where, breakRead] of Object.entries(BREAKS)) {
  test(
    `a file that a second device lists stays when the writer list ends at ${where}`,
    {
      timeout: 180_000
    },
    async (t) => {
      const s = await setup(t)
      const masterSeed = randomBytes(32).toString('hex')
      const aDir = s.tmp()
      const bDir = s.tmp()
      let a = await s.start({ storage: aDir, masterSeed })
      const channel = a.status().channel
      const openB = () => s.start({ storage: bDir, masterSeed, tracker: channel, join: true })
      let b = await openB()
      const self = a.status().writer
      await a.grantWriter(self, { role: 'owner', alias: 'Phone A', indexer: true })
      await a.grantWriter(b.status().writer, { role: 'owner', alias: 'Phone B', indexer: true })
      await until(() => b.channel.writable, 'B can write')
      const {
        key,
        channel: _,
        streamUrl,
        magnetUrl,
        ...op
      } = await a.publish(
        { id: ID, title: 'The film' },
        Readable.from([randomBytes(BLOCKS * BLOCK)])
      )
      await until(async () => (await b.search(ID)).length === 1, 'B lists the film')

      // B lists the same file while A is off, so A cannot know when it removes its own title.
      await s.stop(a)
      await b.publishChannel({ ...op, title: 'Kept by phone B' })
      await s.stop(b)
      a = await s.start({ storage: aDir, masterSeed })
      const [entry] = await until(async () => {
        const found = await a.search(ID)
        return found.length === 1 && found
      }, 'A lists its film')

      breakRead(a.channel.view, self)
      const shown = (await a.identity()).writers
      assert.ok(
        shown.some((w) => w.self),
        'the device screen still shows what could be read'
      )
      await a.remove(entry.key)
      assert.equal(await held(a, op.blobs), BLOCKS, 'the file stays on the disk')
      const { owned } = (await a.storageBreakdown()).cores
      assert.ok(owned.localBytes >= BLOCKS * BLOCK, 'the storage page counts the file')

      b = await openB()
      await until(async () => (await a.search(ID))[0]?.title === 'Kept by phone B', 'B entry on A')
      const core = await b.blobCore(op.blobs, { sourceKey: channel })
      await b.lookupContent(op.blobs)
      const block = await core.get(2, { timeout: 30_000 }).catch((err) => err)
      assert.ok(b4a.isBuffer(block), `the second device plays the film (${block?.code})`)
    }
  )
}

test('a single device still frees the file at once', { timeout: 60_000 }, async (t) => {
  const s = await setup(t)
  const a = await s.start({ storage: s.tmp() })
  const film = await a.publish(
    { id: ID, title: 'The film' },
    Readable.from([randomBytes(BLOCKS * BLOCK)])
  )
  assert.equal(await held(a, film.blobs), BLOCKS, 'control: the file is there')
  await a.remove((await a.search(ID))[0].key)
  assert.equal(await held(a, film.blobs), 0, 'the file is gone')
})

// The old shared file is split into one file per video. A title that another device wrote still points at the old
// place, and this device may not rewrite it.
for (const role of ['writer', 'owner whose role record cannot be read']) {
  test(
    `splitting a shared file keeps the part another device lists: ${role}`,
    {
      timeout: 120_000
    },
    async (t) => {
      const s = await setup(t)
      const a = await s.start({ storage: s.tmp() })
      const b = await s.start({ storage: s.tmp(), tracker: a.status().channel, join: true })
      const bWriter = b.status().writer
      await a.grantWriter(bWriter, { role: role.split(' ')[0], alias: 'Phone B' })
      await until(() => b.channel.writable, 'B can write')

      const slot = b.store.get({ name: 'blobs' })
      await slot.ready()
      const blobs = new Hyperblobs(slot, { blockSize: 64 * 1024 })
      const files = [randomBytes(300 * 1024), randomBytes(300 * 1024)]
      const ops = []
      for (const [i, bytes] of files.entries()) {
        ops.push({
          type: 'announce',
          id: `imdb:tt000095${i}`,
          title: `Old film ${i}`,
          size: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          blobs: b4a.toString(slot.key, 'hex'),
          blob: await blobs.put(bytes)
        })
        await b.publishChannel(ops[i])
      }
      await slot.close()
      // A lists film 0 as well; film 1 is the control that only B lists.
      await a.publishChannel({ ...ops[0], title: 'Title of phone A' })
      await until(
        async () =>
          await b.channel.view.get(
            b4a.from(`${ops[0].id}/${a.status().writer}/${ops[0].blobs}:${ops[0].blob.blockOffset}`)
          ),
        'B holds the title of A'
      )
      const left = ({ blobs: hex, blob }) =>
        held(b, hex, blob.blockOffset, blob.blockOffset + blob.blockLength)

      if (role !== 'writer') breakGet(b.channel.view, `writer/${bWriter}`)
      const done = await b.rechunkLegacyBlobs({ foreground: true })
      assert.equal(done.migrated, 2, 'both films moved to their own file')
      assert.equal(await left(ops[1]), 0, 'the old copy that nobody lists is freed')
      assert.equal(await left(ops[0]), ops[0].blob.blockLength, 'the part phone A lists stays')
    }
  )
}
