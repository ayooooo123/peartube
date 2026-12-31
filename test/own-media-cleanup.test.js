import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import fs, {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Corestore from 'corestore'
import Hypercore from 'hypercore'
import createTestnet from 'hyperdht/testnet.js'
import Hyperbee from 'hyperbee2'
import {
  createEmbeddedTorrentResolver,
  registerTorrentAddon
} from '../src/external/embedded-torrent.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

// One store with every kind of file on it. Cleanup frees the streamed films and the torrent cache, and leaves each
// file the user published or saved whole, by sha256.
const BYTES = 3 * BLOB_BLOCK_SIZE
const LONG_BYTES = 32 * BLOB_BLOCK_SIZE // the trim behind a player leaves short files alone
const OTHER = 'c'.repeat(64)
const HALF_SAVED = `video:${'9'.repeat(32)}`
const OWN_IDS = { copied: 'imdb:tt0000020', long: 'imdb:tt0000021' }

function folderBytes(dir) {
  return readdirSync(dir, { recursive: true })
    .map((name) => statSync(join(dir, name), { throwIfNoEntry: false }))
    .reduce((sum, stat) => sum + (stat?.isFile() ? stat.size : 0), 0)
}

async function until(fn, label) {
  const end = Date.now() + 30_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// The sha256 of the blocks on this disk, or how many of them are left when some are gone.
async function digest(node, hex) {
  const core = node.store.get({ key: Buffer.from(hex, 'hex'), active: false })
  await core.ready()
  try {
    const held = await core.count(0, core.length)
    if (!core.length || held < core.length) return held
    const hash = createHash('sha256')
    for (let i = 0; i < core.length; i++) hash.update(await core.get(i, { wait: false }))
    return hash.digest('hex')
  } finally {
    await core.close()
  }
}

async function digests(node, files) {
  const out = {}
  for (const [name, hex] of Object.entries(files)) out[name] = await digest(node, hex)
  return out
}

test('a full torrent cache leaves half of the cap for films', () => {
  const limit = (cacheMaxBytes, cfg = { enabled: true }) =>
    createEmbeddedTorrentResolver({
      storage: tmpdir(),
      getConfig: () => cfg,
      getNode: () => ({ status: () => ({ cacheMaxBytes }) })
    }).status().cacheMaxBytes
  for (const cap of [1e9, 2e9]) {
    assert.ok(limit(cap) <= cap / 2, `a cap of ${cap}: ${limit(cap)}`)
    assert.ok(limit(cap) > cap / 2 - 1024 ** 2)
  }
  for (const cap of [5e9, 10e9, 0]) assert.equal(limit(cap), 2048 * 1024 ** 2)
  assert.equal(limit(2e9, { enabled: true, cacheMaxMb: 512 }), 512 * 1024 ** 2)
})

test('cleanup frees streamed films and never a saved or own file', async (t) => {
  const dirs = []
  const folder = () => {
    dirs.push(mkdtempSync(join(tmpdir(), 'peartube-own-media-')))
    return dirs.at(-1)
  }
  const testnet = await createTestnet(3)
  let publisher = null
  let phone = null
  t.after(async () => {
    await phone?.close()
    await publisher?.close()
    await testnet.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  publisher = await createNode({ storage: folder(), bootstrap: testnet.bootstrap })
  const names = ['streamed', 'copied', 'pinned', 'unfinished', 'gone', 'long']
  for (const [i, title] of names.entries()) {
    await publisher.publish(
      { id: `imdb:tt000000${i}`, title },
      Readable.from([randomBytes(title === 'long' ? LONG_BYTES : BYTES)])
    )
  }
  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const original = folder()
  const opts = { bootstrap: testnet.bootstrap, worklet: true, sources }
  phone = await createNode({ storage: original, ...opts })
  const ops = {}
  const keys = {}
  for (const [i, name] of names.entries()) {
    const id = `imdb:tt000000${i}`
    const found = await until(async () => (await phone.search(id))[0], id)
    const op = await phone.findEntry(found.key)
    const core = await phone.blobCore(op.blobs)
    await core.download({ start: 0, end: op.blob.blockLength }).done()
    ops[name] = op
    keys[name] = found.key
  }
  // A save that found the file on another device keeps that copy, then lists it as its own (src/acquire-copy.js).
  for (const name of ['copied', 'long']) {
    await phone.keepCopy(ops[name].blobs)
    await phone.append({ ...ops[name], id: OWN_IDS[name] })
  }
  await phone.pin(keys.pinned, true)
  const published = await phone.publish(
    { id: 'imdb:tt0000010', title: 'Published here' },
    Readable.from([randomBytes(BYTES)])
  )
  const publishedOp =
    published?.blobs !== undefined
      ? published
      : await phone.findEntry((await phone.search('imdb:tt0000010'))[0].key)
  // A download into this phone's own library that a kill cut off, and one that takes another device's copy.
  const half = phone.store.get({ name: HALF_SAVED })
  await half.append([randomBytes(BLOB_BLOCK_SIZE), randomBytes(BLOB_BLOCK_SIZE)])
  const halfHex = half.key.toString('hex')
  // This device also writes cores that are no channel log. They must not stop the cleanup.
  for (const name of ['shard-0-0', 'search-snap-1', 'hiverelay-beacon-blobs']) {
    const core = phone.store.get({ name })
    await core.append(Buffer.from('data'))
    await core.close()
  }
  await half.close()
  writeFileSync(
    join(original, 'jobs.json'),
    JSON.stringify([
      { jobId: 'a', status: 'copying', existing: ops.unfinished, announce: null },
      { jobId: 'b', status: 'queued' }
    ])
  )
  const torrentPiece = join('torrent-cache', 'd'.repeat(40), '0.bin')
  mkdirSync(join(original, 'torrent-cache', 'd'.repeat(40)), { recursive: true })
  writeFileSync(join(original, torrentPiece), randomBytes(BYTES))
  const saved = {
    published: publishedOp.blobs,
    copied: ops.copied.blobs,
    long: ops.long.blobs,
    pinned: ops.pinned.blobs,
    unfinished: ops.unfinished.blobs,
    half: halfHex
  }
  const cached = { streamed: ops.streamed.blobs, gone: ops.gone.blobs }
  const whole = await digests(phone, saved)
  for (const [name, sha] of Object.entries(whole)) assert.equal(String(sha).length, 64, name)
  const everything = { ...saved, ...cached }
  const wholeAll = await digests(phone, everything)
  // The publisher no longer lists this film, so no channel names it.
  await publisher.remove(keys.gone)
  await until(async () => (await phone.search('imdb:tt0000004')).length === 0, 'the removal')
  await phone.close()
  phone = null

  let external = null
  let phoneDir = null
  const close = async () => {
    await external?.close()
    external = null
    await phone?.close()
    phone = null
  }
  const open = async (storage, extra = {}) => {
    await close() // a failed case leaves its node open
    phone = await createNode({ storage, bootstrap: [], worklet: true, sources, ...extra }).catch(
      (err) => assert.fail(`no start: ${err.message}`)
    )
    phoneDir = storage
    external = createExternalStreaming({ storage, getNode: () => phone, embeddedTorrent: true })
    await external.applyNodeState()
    return phone
  }
  const torrentLeft = () => existsSync(join(phoneDir, torrentPiece))
  const copy = () => {
    const storage = folder()
    cpSync(original, storage, { recursive: true })
    return storage
  }
  const withList = (list) => {
    const storage = copy()
    for (const name of ['kept-copies.json', 'kept-copies.json.bak']) {
      writeFileSync(join(storage, name), JSON.stringify(list))
    }
    return storage
  }
  const clearAll = (node) => node.clearCache(null).catch((err) => assert.fail(err.message))
  const clean = {
    'Clear cache': clearAll,
    'the cap': (node) => {
      node.setCacheMaxBytes(1)
      return node.enforceCacheCeiling()
    }
  }
  async function deletesNothing(storage, run, extra) {
    const node = await open(storage, extra)
    await Promise.resolve(run(node)).catch((err) => assert.match(err.message, /deleted nothing/))
    const left = await digests(node, everything)
    const torrent = torrentLeft()
    const { complete, reason } = (await node.storageBreakdown()).summary
    await close()
    assert.deepEqual(left, wholeAll)
    assert.ok(torrent, 'the torrent cache stays')
    return { complete, reason }
  }
  // `former`: the phone moved to another channel, so its own files and copies are in no channel it opens.
  const channels = { own: {}, former: { tracker: OTHER, join: true } }
  for (const [channel, extra] of Object.entries(channels)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} on the ${channel} channel`, async () => {
        const node = await open(copy(), extra)
        await run(node)
        const left = await digests(node, saved)
        const freed = await digests(node, cached)
        const torrent = torrentLeft()
        await close()
        assert.deepEqual(left, whole)
        assert.deepEqual(freed, { streamed: 0, gone: 0 })
        assert.equal(torrent, false, 'the torrent cache is empty')
      })

      // An earlier release could drop a name from the list. This device's own log still has it.
      for (const list of [['e'.repeat(64)], []]) {
        const how = list.length ? 'a list without the copies' : 'an empty list'
        await t.test(`${what} on the ${channel} channel, ${how}`, async () => {
          const node = await open(withList(list), extra)
          await run(node)
          const left = await digests(node, saved)
          const freed = await digests(node, cached)
          await close()
          assert.deepEqual(left, whole)
          assert.deepEqual(freed, { streamed: 0, gone: 0 })
        })
      }
    }
  }

  for (const [channel, extra] of Object.entries(channels)) {
    await t.test(`the three sizes on the ${channel} channel`, async () => {
      const node = await open(copy(), extra)
      const rows = async () => {
        const { summary } = await node.storageBreakdown()
        const { savedBytes, cachedBytes, otherBytes, complete, reason } = summary
        return { savedBytes, cachedBytes, otherBytes, complete, reason }
      }
      // The database can still write or drop a log file: compare while the folder is at rest.
      let before = null
      let total = 0
      await until(async () => {
        total = folderBytes(phoneDir)
        before = await rows()
        return folderBytes(phoneDir) === total
      }, 'a folder at rest')
      assert.equal(before.savedBytes, 4 * BYTES + LONG_BYTES + 2 * BLOB_BLOCK_SIZE)
      assert.equal(before.cachedBytes, 3 * BYTES)
      assert.equal(before.savedBytes + before.cachedBytes + before.otherBytes, total)
      assert.equal(before.complete, true)
      assert.equal(before.reason, null)
      await clearAll(node)
      const after = await rows()
      await close()
      assert.equal(after.savedBytes, before.savedBytes)
      assert.equal(after.cachedBytes, 0)
    })
  }

  await t.test('the torrent cache counts under the cap', async () => {
    const node = await open(copy())
    node.setCacheMaxBytes(2 * BYTES + 2 * BLOB_BLOCK_SIZE)
    await node.enforceCacheCeiling()
    const films = await digests(node, cached)
    const torrent = torrentLeft()
    await close()
    assert.equal(torrent, false)
    assert.deepEqual(films, { streamed: wholeAll.streamed, gone: wholeAll.gone })
  })

  // Clear cache and the cap free the films here, but never the pieces that a player or a save still reads.
  const torrentUsers = {
    'a torrent that is open': async (storage) => {
      const node = await open(storage)
      registerTorrentAddon({
        createTorrentEngine: () => ({
          status: () => ({ activeTorrents: 1, cacheBytes: BYTES }),
          updateConfig() {},
          close() {}
        })
      })
      await external.close()
      const torrents = createEmbeddedTorrentResolver({ storage })
      await torrents.init({ enabled: true }, {})
      external = createExternalStreaming({
        storage,
        getNode: () => phone,
        nativeTorrentResolver: torrents
      })
      await external.applyNodeState()
      return node
    },
    'a save that reads from it': (storage) => {
      const url = 'http://peartube.internal/external/stream/token'
      const job = { jobId: 't', status: 'queued', existing: ops.unfinished, source: { url } }
      writeFileSync(join(storage, 'jobs.json'), JSON.stringify([job]))
      return open(storage)
    }
  }
  for (const [who, openWith] of Object.entries(torrentUsers)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} keeps the torrent cache for ${who}`, async () => {
        const node = await openWith(copy())
        await run(node)
        assert.deepEqual(await digests(node, cached), { streamed: 0, gone: 0 })
        assert.ok(torrentLeft())
        await close()
      })
    }
  }

  // The addon is registered at boot, as on a phone, and its torrent starts and ends.
  const openTorrents = async (storage) => {
    const node = await open(storage)
    const pieces = { bytes: BYTES }
    registerTorrentAddon({
      createTorrentEngine: () => {
        let active = 0
        let closed = false
        const start = async () => {
          if (closed) throw new Error('the engine is closed')
          active = 1
          return 'opened'
        }
        return {
          status: () => ({ activeTorrents: active, cacheBytes: pieces.bytes }),
          updateConfig() {},
          resolveMagnet: start,
          readRange: start,
          releaseSession: async () => {
            active = 0
          },
          close() {
            closed = true
          }
        }
      }
    })
    await external.close()
    const torrents = createEmbeddedTorrentResolver({ storage, getNode: () => phone })
    external = createExternalStreaming({
      storage,
      getNode: () => phone,
      nativeTorrentResolver: torrents
    })
    await external.applyNodeState()
    return { node, torrents, pieces }
  }

  for (const [what, run] of Object.entries(clean)) {
    await t.test(`${what} empties the torrent cache after the torrent ended`, async () => {
      const { node, torrents } = await openTorrents(copy())
      await torrents.resolveMagnet('magnet:')
      await torrents.releaseSession('session')
      await node.enforceCacheCeiling() // the pass that the release began
      assert.ok(torrentLeft(), 'no cap is set yet')
      await run(node)
      assert.equal(torrentLeft(), false, 'the torrent cache is empty')
      await close()
    })
  }

  await t.test('the end of a torrent starts the cap', async () => {
    const { node, torrents } = await openTorrents(copy())
    await torrents.resolveMagnet('magnet:')
    node.setCacheMaxBytes(1)
    await node.enforceCacheCeiling()
    assert.ok(torrentLeft(), 'the torrent plays')
    await torrents.releaseSession('session')
    // Well before the first pass that a new cap starts by itself, after 5 s.
    for (let i = 0; i < 20 && torrentLeft(); i++) await new Promise((r) => setTimeout(r, 100))
    assert.equal(torrentLeft(), false, 'the torrent cache is empty')
    await close()
  })

  await t.test('a torrent that ends during a pass starts one more', async (t) => {
    const { node, torrents } = await openTorrents(copy())
    await torrents.resolveMagnet('magnet:')
    node.setCacheMaxBytes(1)
    const { clear } = Hypercore.prototype
    let released = null
    // The pass left the open torrent alone, and deletes a film now.
    t.mock.method(Hypercore.prototype, 'clear', function (...args) {
      released ||= torrents.releaseSession('session')
      return clear.apply(this, args)
    })
    await node.enforceCacheCeiling()
    assert.ok(released, 'the pass deleted a film')
    await released
    for (let i = 0; i < 20 && torrentLeft(); i++) await new Promise((r) => setTimeout(r, 100))
    assert.equal(torrentLeft(), false, 'the torrent cache is empty')
    await close()
  })

  // Holds the next delete of a film until `open()`; `held` ends when a pass got there.
  const holdDelete = (t) => {
    const { clear } = Hypercore.prototype
    const gate = Promise.withResolvers()
    const held = Promise.withResolvers()
    t.mock.method(Hypercore.prototype, 'clear', async function (...args) {
      held.resolve(this.key.toString('hex'))
      await gate.promise
      return clear.apply(this, args)
    })
    return { held: held.promise, open: gate.resolve }
  }

  await t.test(
    'a pass that waits for another one does not start once the app closes',
    async (t) => {
      const { node, torrents } = await openTorrents(copy())
      await torrents.resolveMagnet('magnet:')
      node.setCacheMaxBytes(1)
      const remove = holdDelete(t)
      const running = node.enforceCacheCeiling()
      await remove.held
      await torrents.releaseSession('session')
      const waiting = node.enforceCacheCeiling()
      const closed = node.close()
      remove.open()
      await Promise.all([running, waiting, closed])
      assert.ok(torrentLeft(), 'nothing was deleted after the close began')
      await close()
    }
  )

  const openMedia = (node) => {
    const media = createMediaSessionManager({
      getStore: () => node.openStoreSession(),
      resolveBlob: node.resolveBlob,
      findEntry: node.findEntry,
      windowBytes: node.blobWindowBytes
    })
    node.registerMediaSessions(media)
    return media
  }

  await t.test('a torrent that grows during a pass gets one more pass', async (t) => {
    const { node, torrents, pieces } = await openTorrents(copy())
    openMedia(node)
    await torrents.resolveMagnet('magnet:')
    const left = async () => {
      const blocks = Object.values(cached).map(async (hex) => {
        const film = node.store.get({ key: Buffer.from(hex, 'hex'), active: false })
        await film.ready()
        const count = await film.count(0, film.length)
        await film.close()
        return count
      })
      return (await Promise.all(blocks)).filter((count) => count > 0).length
    }
    // Two films and the torrent have the same size, and the cap has room for two of the three and one block.
    node.setCacheMaxBytes(2.6 * BYTES)
    const remove = holdDelete(t)
    const running = node.enforceCacheCeiling()
    await remove.held
    pieces.bytes = 1e9
    // Longer than each timer that could start a pass by itself: all their calls wait for one more pass.
    await new Promise((r) => setTimeout(r, 8000))
    remove.open()
    const { evicted } = await running
    assert.equal(Math.round(evicted / BYTES), 1, 'the pass counted the old size')
    for (let i = 0; i < 50 && (await left()) > 0; i++) await new Promise((r) => setTimeout(r, 100))
    assert.equal(await left(), 0, 'one more pass counted the new size')
    assert.ok(torrentLeft(), 'the torrent plays')
    await close()
  })

  // A pass is held while it deletes one of the two films. The cap then has room for none, and `ask` makes its calls.
  // Resolves to the blocks that the other film has once these calls ended.
  const leftAfter = async (t, ask) => {
    const node = await open(copy())
    node.setCacheMaxBytes(1.6 * BYTES)
    const remove = holdDelete(t)
    const running = node.enforceCacheCeiling()
    const gone = await remove.held
    const other = Object.values(cached).find((hex) => hex !== gone)
    node.setCacheMaxBytes(1)
    let calls
    try {
      calls = await ask({ node, gone, other })
    } finally {
      remove.open()
    }
    await Promise.all([running, ...calls])
    t.mock.restoreAll()
    const film = node.store.get({ key: Buffer.from(other, 'hex'), active: false })
    await film.ready()
    const left = await film.count(0, film.length)
    await film.close()
    await close()
    return left
  }

  await t.test('the pass after a running one keeps every film that a caller named', async (t) => {
    const named = await leftAfter(t, ({ node, gone, other }) =>
      [other, gone].map((keepHex) => node.enforceCacheCeiling({ keepHex }))
    )
    assert.equal(named, 3, 'the film that a call named stays')
    const unnamed = await leftAfter(t, ({ node, gone }) => [
      node.enforceCacheCeiling({ keepHex: gone })
    ])
    assert.equal(unnamed, 0, 'the pass after the running one frees the film that no call named')
  })

  await t.test('a pass that starts before a waiting call keeps the film it named', async (t) => {
    const left = await leftAfter(t, async ({ node, gone, other }) => {
      // The check of the closed films, once a second, starts a pass 40 s after a close. It waits for the running pass
      // too, and wakes first.
      const { now } = Date
      let late = 0
      t.mock.method(Date, 'now', () => now() + late)
      const waits = Promise.withResolvers()
      let checks = 0
      const media = openMedia(node)
      t.mock.method(media, 'takeClosed', () => {
        if (++checks === 1) return [gone]
        late = 60_000
        waits.resolve()
        return []
      })
      await waits.promise
      return [node.enforceCacheCeiling({ keepHex: other })]
    })
    assert.equal(left, 3, 'the film that a waiting call named stays')
  })

  await t.test('a torrent that grows starts the cap', async () => {
    const { node, torrents, pieces } = await openTorrents(copy())
    openMedia(node)
    await torrents.resolveMagnet('magnet:')
    node.setCacheMaxBytes(1e9)
    pieces.bytes = 1e9
    const film = node.store.get({ key: Buffer.from(cached.streamed, 'hex'), active: false })
    await film.ready()
    // Before the first pass that a new cap starts by itself, after 7 s.
    for (let i = 0; i < 45 && (await film.count(0, film.length)) > 0; i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(await film.count(0, film.length), 0, 'the pass freed a film')
    await film.close()
    assert.ok(torrentLeft(), 'the torrent plays')
    await close()
  })

  const grows = {
    'a film that opens': ({ film }) => film(),
    'a download': async ({ film, low }) => {
      const core = await film()
      low()
      core.emit('download', 0, 1e9, null)
    },
    'a torrent that grows': ({ pieces }) => {
      pieces.bytes = 1e9
    }
  }
  for (const [what, grow] of Object.entries(grows)) {
    await t.test(`${what} on a full disk frees streamed films without a cap`, async (t) => {
      const { node, torrents, pieces } = await openTorrents(copy())
      const whole = await digests(node, saved)
      openMedia(node)
      await torrents.resolveMagnet('magnet:')
      assert.equal(node.setCacheMaxBytes(0), 0)
      const low = () => {
        t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }))
        syncBuiltinESMExports()
      }
      t.after(() => {
        t.mock.restoreAll()
        syncBuiltinESMExports()
      })
      if (what !== 'a download') low()
      await grow({ film: () => node.blobCore(cached.streamed), low, pieces })
      const other = node.store.get({ key: Buffer.from(cached.gone, 'hex'), active: false })
      await other.ready()
      for (let i = 0; i < 60 && (await other.count(0, other.length)) > 0; i++) {
        await new Promise((r) => setTimeout(r, 100))
      }
      assert.equal(await other.count(0, other.length), 0, 'the pass freed the other film')
      await other.close()
      assert.deepEqual(await digests(node, saved), whole)
      await close()
    })
  }

  await t.test('a big torrent without a cap reads the disk again only when it must', async (t) => {
    const { node, torrents, pieces } = await openTorrents(copy())
    let reads = 0
    let low = false
    const { statfsSync } = fs
    t.mock.method(fs, 'statfsSync', (...args) => {
      reads++
      return low ? { bavail: 1, bsize: 4096 } : statfsSync(...args)
    })
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })
    node.setCacheMaxBytes(0)
    openMedia(node)
    await torrents.resolveMagnet('magnet:')
    pieces.bytes = 1e9
    reads = 0
    await new Promise((r) => setTimeout(r, 5500))
    // One for the growth, and one when the start of the node opens a film.
    assert.ok(reads === 1 || reads === 2, `${reads} disk reads in five seconds`)
    const readsAgain = async (when) => {
      for (let i = 0; i < 60 && reads === 0; i++) await new Promise((r) => setTimeout(r, 100))
      assert.equal(reads, 1, `disk reads ${when}`)
    }
    reads = 0
    pieces.bytes += 256 * 1024 * 1024
    await readsAgain('after more growth')
    pieces.bytes = 0
    await new Promise((r) => setTimeout(r, 1500))
    reads = 0
    pieces.bytes = 300 * 1024 * 1024
    await readsAgain('after it shrank and grew again')
    low = true
    const now = Date.now
    t.mock.method(Date, 'now', () => now() + 31_000)
    const film = node.store.get({ key: Buffer.from(cached.streamed, 'hex'), active: false })
    await film.ready()
    for (let i = 0; i < 60 && (await film.count(0, film.length)) > 0; i++) {
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.equal(
      await film.count(0, film.length),
      0,
      'a disk that is full 30 s later starts a pass'
    )
    await film.close()
    await close()
  })

  for (const call of ['resolveMagnet', 'readRange']) {
    await t.test(`a cleanup during ${call} leaves the engine open`, async () => {
      const { torrents } = await openTorrents(copy())
      await torrents.init({ enabled: true }, {})
      const opening = torrents[call]('id').catch((err) => err.message)
      await torrents.clearCache()
      assert.equal(await opening, 'opened')
      assert.ok(torrentLeft())
      await close()
    })
  }

  await t.test('the trim behind a player keeps a copy that only the log names', async () => {
    const node = await open(withList(['e'.repeat(64)]))
    await node.blobCore(ops.long.blobs)
    await node.evictBehind(ops.long.blobs, ops.long.blob, {
      playheadByte: LONG_BYTES,
      keepBehindBytes: 0
    })
    const left = await digests(node, saved)
    await close()
    assert.deepEqual(left, whole)
  })

  for (const [what, run] of Object.entries(clean)) {
    for (const [how, jobs] of Object.entries({ cut: '[{"jobId":', 'not a job list': '[null]' })) {
      await t.test(`${what} deletes nothing when jobs.json is ${how}`, async () => {
        const storage = copy()
        writeFileSync(join(storage, 'jobs.json'), jobs)
        const state = await deletesNothing(storage, run)
        assert.deepEqual(state, { complete: false, reason: 'save-jobs' })
      })
    }

    await t.test(
      `${what} deletes nothing when jobs.json is cut after the logs were read`,
      async () => {
        const storage = copy()
        const state = await deletesNothing(storage, async (node) => {
          assert.equal((await node.storageBreakdown()).summary.complete, true)
          writeFileSync(join(storage, 'jobs.json'), '[{"jobId":')
          return run(node)
        })
        assert.deepEqual(state, { complete: false, reason: 'save-jobs' })
      }
    )

    for (const list of [['e'.repeat(64)], []]) {
      const how = list.length ? 'a list with names' : 'an empty list'
      await t.test(`${what} deletes nothing with a log without a name and ${how}`, async () => {
        const storage = withList(list)
        const node = await open(storage)
        const log = node.store.get({ key: Buffer.from(node.status().channel, 'hex') })
        await log.ready()
        await log.setUserData('referrer', null)
        await log.close()
        await close()
        const state = await deletesNothing(storage, run, channels.former)
        assert.deepEqual(state, { complete: false, reason: 'channels' })
      })
    }

    await t.test(`${what} loses no saved file when the app closes during it`, async () => {
      const storage = withList([])
      const node = await open(storage)
      const running = Promise.resolve(run(node)).catch(() => {})
      await close()
      await running
      const again = await open(storage)
      const left = await digests(again, saved)
      await close()
      assert.deepEqual(left, whole)
    })

    await t.test(`${what} frees a copy that the user removed, also after a restart`, async () => {
      const storage = withList([])
      const node = await open(storage)
      const own = await until(async () => (await node.search(OWN_IDS.copied))[0], 'the own entry')
      await node.remove(own.key)
      await close()
      const again = await open(storage)
      await run(again)
      const left = await digests(again, saved)
      await close()
      assert.deepEqual(left, { ...whole, copied: 0 })
    })

    const over = {
      cancelled: { status: 'cancelled' },
      finished: { status: 'done', announcedVerified: true }
    }
    for (const [state, fields] of Object.entries(over)) {
      await t.test(`${what} frees what only a ${state} save took`, async () => {
        const storage = copy()
        const job = { jobId: 'a', existing: ops.unfinished, announce: null, ...fields }
        writeFileSync(join(storage, 'jobs.json'), JSON.stringify([job]))
        const node = await open(storage)
        await run(node)
        const left = await digests(node, saved)
        await close()
        assert.deepEqual(left, { ...whole, unfinished: 0 })
      })
    }
  }

  // Runs `act` once, after the check of the logs read the save jobs for the first time.
  function duringCheck(node, act) {
    const { storage } = node.store
    const getInfos = storage.getInfos
    storage.getInfos = async function (...args) {
      const infos = await getInfos.apply(this, args)
      if (args[1]?.auth && args[1]?.head && args[1]?.hints === false && act) {
        const once = act
        act = null
        await once()
      }
      return infos
    }
  }

  await t.test('a save that finishes during the check keeps its copy', async () => {
    const storage = withList([])
    const node = await open(storage)
    // The logs count as read, and the finished save is no longer an active one.
    duringCheck(node, () => writeFileSync(join(storage, 'jobs.json'), '[]'))
    await clearAll(node)
    const left = await digests(node, saved)
    await close()
    assert.deepEqual(left, whole)
  })

  await t.test('a save that the user cancels during the check gives its copy back', async () => {
    const storage = withList([])
    const node = await open(storage)
    let released = null
    duringCheck(node, () => {
      const job = { jobId: 'a', status: 'cancelled', existing: ops.unfinished, announce: null }
      writeFileSync(join(storage, 'jobs.json'), JSON.stringify([job]))
      released = node.keepCopy(ops.unfinished.blobs, false)
    })
    await clearAll(node)
    await released
    await clearAll(node)
    const left = await digests(node, saved)
    await close()
    assert.deepEqual(left, { ...whole, unfinished: 0 })
  })

  await t.test('the cap counts again after the check found saved files', async () => {
    const node = await open(withList(['e'.repeat(64)]))
    // More than the streamed films, less than those and the copies that only the log names.
    node.setCacheMaxBytes(12 * BLOB_BLOCK_SIZE)
    const { evicted } = await node.enforceCacheCeiling()
    const left = await digests(node, everything)
    await close()
    assert.deepEqual(left, wholeAll)
    assert.equal(evicted, 0)
  })

  // 0.4.42 and older kept a library of their own. A repost could put another device's file in it (src/mirror.js there).
  const withOldLibrary = async ({ extra = {}, name = ops.gone.blobs } = {}) => {
    const storage = copy()
    const node = await open(storage)
    const bee = new Hyperbee(node.store.namespace('channel'), { writable: true, autoUpdate: false })
    await bee.ready()
    const { id, title, size, sha256, blobs, blob } = ops.gone
    for (const [key, value] of [
      ['source/x', '{}'],
      [
        `entry/${id}/${name}:${blob.blockOffset}`,
        { type: 'announce', id, title, size, sha256, blobs, blob, ...extra }
      ]
    ]) {
      const w = bee.write()
      w.tryPut(Buffer.from(key), Buffer.from(JSON.stringify(value)))
      await w.flush()
    }
    await bee.close()
    return storage
  }
  for (const [what, run] of Object.entries(clean)) {
    for (const [channel, extra] of Object.entries(channels)) {
      await t.test(
        `${what} on the ${channel} channel keeps a file of the old library`,
        async () => {
          const storage = await withOldLibrary()
          await close()
          const node = await open(storage, extra)
          await run(node)
          const left = await digests(node, everything)
          await close()
          assert.deepEqual(left, { ...wholeAll, streamed: 0 })
        }
      )
    }

    // The old decoder ignored fields that it did not know. Today's refuses this one.
    await t.test(`${what} keeps a file of an old entry that only its key names`, async () => {
      const storage = await withOldLibrary({ extra: { epoch: 0 } })
      await close()
      const node = await open(storage)
      await run(node)
      const left = await digests(node, everything)
      await close()
      assert.deepEqual(left, { ...wholeAll, streamed: 0 })
    })

    await t.test(`${what} deletes nothing when an old entry names no file`, async () => {
      const storage = await withOldLibrary({ extra: { epoch: 0 }, name: 'x' })
      await close()
      await deletesNothing(storage, run)
    })

    await t.test(`${what} deletes nothing when the old library has a hole`, async () => {
      const storage = await withOldLibrary()
      const core = phone.store.namespace('channel').get({ name: 'bee' })
      await core.ready()
      await core.clear(0, core.length)
      await core.close()
      await close()
      await deletesNothing(storage, run)
    })

    for (const record of ['existing', 'announce']) {
      for (const blobs of [[ops.unfinished.blobs], null, undefined]) {
        await t.test(
          `${what} deletes nothing when the ${record} record of a save has the name ${JSON.stringify(blobs)?.slice(0, 5)}`,
          async () => {
            const storage = copy()
            const job = { jobId: 'a', status: 'copying', [record]: { ...ops.unfinished, blobs } }
            writeFileSync(join(storage, 'jobs.json'), JSON.stringify([job]))
            const state = await deletesNothing(storage, run)
            assert.deepEqual(state, { complete: false, reason: 'save-jobs' })
          }
        )
      }
    }

    await t.test(`${what} works again after one failed read of the downloads`, async () => {
      const storage = copy()
      const path = join(storage, 'pins.json')
      renameSync(path, `${path}.away`)
      mkdirSync(path) // a read of a folder fails like a read that the disk refuses
      const node = await open(storage)
      await Promise.resolve(run(node)).catch((err) => assert.match(err.message, /deleted nothing/))
      assert.deepEqual(await digests(node, everything), wholeAll)
      rmSync(path, { recursive: true })
      renameSync(`${path}.away`, path)
      await clearAll(node)
      assert.deepEqual(await digests(node, everything), { ...wholeAll, streamed: 0, gone: 0 })
      assert.deepEqual(
        (await node.pins()).map((p) => p.key),
        [keys.pinned]
      )
      await close()
    })
  }

  await t.test('a new download works again after one failed read of the downloads', async () => {
    const storage = copy()
    const path = join(storage, 'pins.json')
    renameSync(path, `${path}.away`)
    mkdirSync(path)
    const node = await open(storage)
    rmSync(path, { recursive: true })
    renameSync(`${path}.away`, path)
    const result = await node.pin(keys.streamed, true).catch((err) => err.code)
    const listed = JSON.parse(readFileSync(path, 'utf8')).map((p) => p.key)
    await close()
    assert.deepEqual(result, { pinned: true })
    assert.deepEqual(listed.sort(), [keys.pinned, keys.streamed].sort())
  })

  await t.test('a download cannot be removed while the list of downloads is unread', async () => {
    const storage = copy()
    const path = join(storage, 'pins.json')
    rmSync(path)
    mkdirSync(path)
    const node = await open(storage)
    const result = await node.pin(keys.pinned, false).catch((err) => err.status)
    await close()
    assert.equal(result, 503)
  })

  await t.test('a download removed while it is looked up stays removed', async () => {
    const storage = copy()
    const path = join(storage, 'pins.json')
    // Each entry points at a newer file than the list does, so its lookup writes the download again.
    const [pin] = JSON.parse(readFileSync(path, 'utf8'))
    rmSync(path)
    mkdirSync(path)
    const node = await open(storage)
    rmSync(path, { recursive: true })
    const next = { ...pin, key: keys.streamed, blobs: ops.gone.blobs }
    writeFileSync(path, JSON.stringify([{ ...pin, blobs: ops.gone.blobs }, next]))
    const result = await node.pin(keys.pinned, false) // reads the list again and starts the lookup
    // The lookups run in order: once the second download is written, the first lookup has ended.
    const listed = () => JSON.parse(readFileSync(path, 'utf8'))
    await until(() => listed().some((p) => p.blobs === ops.streamed.blobs), 'the second lookup')
    const left = listed().map((p) => p.key)
    await close()
    assert.deepEqual(result, { pinned: false })
    assert.deepEqual(left, [keys.streamed])
  })

  const bad = {
    'one damaged entry': (pins) => JSON.stringify([{ ...pins[0], blob: null }]),
    'one damaged file name': (pins) => JSON.stringify([{ ...pins[0], blobs: [pins[0].blobs] }]),
    'a cut file': (pins) => JSON.stringify(pins).slice(0, -20)
  }
  for (const [how, damage] of Object.entries(bad)) {
    for (const [what, run] of Object.entries(clean)) {
      await t.test(`${what} with a pin list with ${how}`, async () => {
        const storage = copy()
        const path = join(storage, 'pins.json')
        writeFileSync(path, damage(JSON.parse(readFileSync(path, 'utf8'))))
        const state = await deletesNothing(storage, run)
        assert.deepEqual(state, { complete: false, reason: 'downloads' })
        // The damage must stay known after the app wrote the list again.
        const node = await open(storage)
        const result = await node.pin(keys.streamed, true).catch((err) => err.code)
        // A cut list is set aside and never replaced, so a new download is refused.
        assert.deepEqual(result, how === 'a cut file' ? 'STATE_FILE_BLOCKED' : { pinned: true })
        await close()
        await deletesNothing(storage, run)
      })
    }
  }

  // True once the block is here, false when the engine refuses to load it.
  const read = (core, block) =>
    core.get(block, { timeout: 10_000 }).then(
      () => true,
      (err) => {
        assert.equal(err.status, 507, err.message)
        return false
      }
    )
  // Loads a new film from another device.
  const load = {
    'a new film': async (node, { blobs }) => read(await node.blobCore(blobs), 0),
    'the start of the next film': async (node, film) => {
      await node.warm(film)
      const core = await node.blobCore(film.blobs)
      for (let i = 0; i < 30 && !(await core.has(0)); i++)
        await new Promise((r) => setTimeout(r, 100))
      return core.has(0)
    }
  }
  async function loads(t, storage, run, { cap = BYTES, low = false } = {}) {
    const writer = new Corestore(folder())
    const film = writer.get({ name: 'film' })
    await film.append([randomBytes(BLOB_BLOCK_SIZE), randomBytes(BLOB_BLOCK_SIZE)])
    const blob = { blockOffset: 0, blockLength: 2, byteOffset: 0, byteLength: film.byteLength }
    const node = await open(storage)
    const from = writer.replicate(true)
    const to = node.store.replicate(false)
    for (const stream of [from, to]) stream.on('error', () => {})
    from.pipe(to).pipe(from)
    const fillDisk = () => {
      t.mock.method(fs, 'statfsSync', () => ({ bavail: 1, bsize: 4096 }))
      syncBuiltinESMExports()
    }
    try {
      node.setCacheMaxBytes(cap)
      await node.enforceCacheCeiling()
      if (low) fillDisk()
      return await run(node, { blobs: film.key.toString('hex'), blob }, fillDisk)
    } finally {
      t.mock.restoreAll()
      syncBuiltinESMExports()
      from.destroy()
      to.destroy()
      await close()
      await writer.close()
    }
  }
  for (const [how, run] of Object.entries(load)) {
    for (const [what, damage] of Object.entries(bad)) {
      await t.test(`${how} loads with downloads over the cap and ${what}`, async (t) => {
        const storage = copy()
        const path = join(storage, 'pins.json')
        writeFileSync(path, damage(JSON.parse(readFileSync(path, 'utf8'))))
        assert.equal(await loads(t, storage, run), true, 'the first start')
        if (what === 'a cut file') {
          const left = readdirSync(storage).filter((name) => name.startsWith('pins.json'))
          assert.match(
            left.join(),
            /^pins\.json\.corrupt-[^,]*$/,
            'only the copy set aside is left'
          )
        }
        assert.equal(await loads(t, storage, run), true, 'the next start')
        assert.equal(await loads(t, storage, run, { low: true }), false, 'a full disk')
        const state = await deletesNothing(storage, clean['Clear cache'])
        assert.deepEqual(state, { complete: false, reason: 'downloads' })
      })
    }
    await t.test(`${how} over the cap is refused with a whole list of downloads`, async (t) => {
      assert.equal(await loads(t, copy(), run, { cap: 1 }), false)
    })
  }
  await t.test(
    'with a damaged list, an open film stops loading once the disk is full',
    async (t) => {
      const storage = copy()
      writeFileSync(join(storage, 'pins.json'), '[{}]')
      await loads(t, storage, async (node, { blobs }, fillDisk) => {
        const film = await node.blobCore(blobs)
        const local = await node.blobCore(cached.streamed)
        const player = film.session() // each player reads the film through a session of its own
        try {
          assert.equal(await read(player, 0), true, 'before the disk is full')
          fillDisk()
          assert.equal(await read(player, 1), false, 'the next missing block')
          assert.equal(await read(player, 0), true, 'the block that is here')
          for (let i = 0; i < local.length; i++)
            assert.equal(await read(local, i), true, 'a local film')
        } finally {
          await player.close()
        }
      })
    }
  )
  assert.ok(existsSync(join(original, torrentPiece)))
})
