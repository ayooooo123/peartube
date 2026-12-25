// A person with two linked devices removes a video. The bytes may stay on the disk, because the other device can still
// list the same file, but no peer may read them any more: not a follower that was connected, not a new reader with the
// old link, not after a restart. A file that some entry still lists stays shared.
import test, { describe } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const ID = 'imdb:tt0000931'
const BLOCK = 512 * 1024
const REFUSED_MS = 6_000

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) assert.fail(`timed out: ${label}`)
    await delay(100)
  }
}

// Device A founds the channel; every further device is linked to it as an owner.
async function setup(t, devices, { blocks = 12 } = {}) {
  const net = await createTestnet(3)
  const open = new Set()
  const dirs = []
  t.after(async () => {
    for (const node of open) await node.close()
    await net.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })
  const tmp = (label) => {
    const dir = mkdtempSync(join(tmpdir(), `peartube-removed-${label}-`))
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
  const masterSeed = randomBytes(32).toString('hex')
  const aDir = tmp('a')
  const openA = (opts) => start({ storage: aDir, masterSeed, ...opts })
  const a = await openA()
  const channel = a.status().channel
  const linked = []
  for (let i = 1; i < devices; i++) {
    const storage = tmp(`linked${i}`)
    const openLinked = (opts) =>
      start({ storage, masterSeed, tracker: channel, join: true, ...opts })
    const node = await openLinked()
    await a.grantWriter(node.status().writer, { role: 'owner', alias: `Phone ${i}`, indexer: true })
    await node.claimWithSeed(masterSeed, { alias: `Phone ${i}` })
    await until(() => node.channel.writable, 45_000, 'a linked device can write')
    linked.push({ node, open: openLinked })
  }
  const film = randomBytes(blocks * BLOCK)
  const {
    key: _key,
    channel: _ch,
    streamUrl,
    magnetUrl,
    ...op
  } = await a.publish({ id: ID, title: 'Holiday film' }, Readable.from([film]))
  const entryKey = (await a.search(ID))[0].key
  for (const { node } of linked) await listed(node, 1)

  // One block of the film from `node`, or false when no peer gives it.
  async function read(node, index, { link = true, timeout = REFUSED_MS } = {}) {
    const core = await node.blobCore(op.blobs, link ? { sourceKey: channel } : {})
    node.lookupContent(op.blobs)
    const got = await core.get(index, { timeout }).catch((err) => {
      if (err.code === 'REQUEST_TIMEOUT') return null
      throw err
    })
    if (got) assert.ok(film.indexOf(got) >= 0, 'a block holds bytes of the film')
    return Boolean(got)
  }
  const follower = async () => {
    const node = await start({ storage: tmp('follower') })
    await node.addSource(channel)
    await listed(node, 1)
    return node
  }
  // A new reader with an empty store. `direct`: it dials the device and asks for the file before anything else.
  async function fresh(index, { link = true, direct = null, timeout } = {}) {
    const node = await start({ storage: tmp('fresh') })
    if (direct) await node.connectPeer(direct.peerKey)
    else if (link) await node.addSource(channel)
    const got = await read(node, index, { link: link && !direct, timeout })
    await stop(node)
    return got
  }
  // How much of the film is on the disk of `node`.
  async function held(node) {
    const core = node.store.get({ key: b4a.from(op.blobs, 'hex'), active: false })
    await core.ready()
    const count = await core.count(0, core.length)
    await core.close()
    return count
  }
  return { a, openA, stop, linked, op, entryKey, read, follower, fresh, held, blocks }
}

const listed = (node, count) =>
  until(
    async () => (await node.search(ID)).length === count,
    45_000,
    `the channel lists ${count} films`
  )

// Each refused read waits its whole time, so the reads that must all fail run side by side.
async function refused(reads) {
  const labels = Object.keys(reads)
  const got = await Promise.all(Object.values(reads))
  assert.deepEqual(
    labels.filter((_, i) => got[i] !== false),
    [],
    'these readers still got a block'
  )
}

describe('removed video, by number of linked devices', { concurrency: 3 }, () => {
  for (const devices of [1, 2, 3]) {
    test(
      `with ${devices} device(s), a removed video is shared with nobody, also after a restart`,
      {
        timeout: 240_000
      },
      async (t) => {
        const s = await setup(t, devices)
        const viewer = await s.follower()
        assert.ok(
          await s.read(viewer, 0, { timeout: 20_000 }),
          'control: the follower reads the film'
        )
        assert.ok(await s.fresh(1, { timeout: 20_000 }), 'control: a new reader with the link')
        assert.ok(await s.fresh(2, { link: false, timeout: 20_000 }), 'control: with the key only')
        assert.ok(await s.fresh(3, { direct: s.a, timeout: 20_000 }), 'control: a direct reader')

        await s.a.remove(s.entryKey)
        await refused({
          'the connected follower': s.read(viewer, 5),
          'a new reader with the old link': s.fresh(6),
          'a new reader with the key only': s.fresh(7, { link: false }),
          'a direct reader': s.fresh(8, { direct: s.a })
        })
        if (devices > 1) {
          assert.equal(
            await s.held(s.a),
            s.blocks,
            'nothing is deleted while another device is linked'
          )
        }

        await s.stop(s.a)
        const again = await s.openA()
        await listed(again, 0)
        await refused({
          'after a restart: the follower': s.read(viewer, 9),
          'after a restart: the old link': s.fresh(10),
          'after a restart: a direct reader': s.fresh(11, { direct: again })
        })
        if (devices > 1) {
          await again.clearCache()
          assert.equal(
            await s.held(again),
            s.blocks,
            'neither a restart nor Clear Cache deletes it'
          )
        }
      }
    )
  }
})

test('a reader in the middle of a download is cut off', { timeout: 120_000 }, async (t) => {
  const s = await setup(t, 2, { blocks: 60 })
  const viewer = await s.follower()
  let got = 0
  const download = (async () => {
    for (let i = 0; i < s.blocks; i++) {
      if (!(await s.read(viewer, i))) return
      got++
      await delay(100)
    }
  })()
  await until(() => got >= 5, 30_000, 'the download runs')
  await s.a.remove(s.entryKey)
  const atRemoval = got
  await download
  assert.ok(got <= atRemoval + 1, `${got - atRemoval} blocks came after the removal`)
  assert.ok(got < s.blocks, 'the download never completes')
})

test(
  'a removal made on another linked device stops the device that shares the file',
  {
    timeout: 120_000
  },
  async (t) => {
    const s = await setup(t, 2)
    const viewer = await s.follower()
    assert.ok(await s.read(viewer, 0, { timeout: 20_000 }), 'control: the follower reads the film')
    await s.linked[0].node.remove(s.entryKey)
    await listed(s.a, 0)
    await listed(viewer, 0)
    await refused({
      'the connected follower': s.read(viewer, 5),
      'a new reader with the old link': s.fresh(6)
    })
    assert.equal(await s.held(s.a), s.blocks, 'nothing is deleted')
  }
)

test(
  'a removal made without a network holds once the network is back',
  {
    timeout: 180_000
  },
  async (t) => {
    const s = await setup(t, 2)
    assert.ok(await s.fresh(0, { timeout: 20_000 }), 'control: a new reader with the link')
    await s.stop(s.linked[0].node)
    await s.stop(s.a)
    const offline = await s.openA({ bootstrap: [] })
    await offline.remove(s.entryKey)
    await s.stop(offline)
    const back = await s.openA()
    await refused({ 'the old link': s.fresh(1), 'a direct reader': s.fresh(2, { direct: back }) })
    assert.equal(await s.held(back), s.blocks, 'nothing is deleted')
  }
)

test(
  'a removal made on another device while this one was off holds after the start',
  {
    timeout: 180_000
  },
  async (t) => {
    const s = await setup(t, 2)
    assert.ok(await s.fresh(0, { timeout: 20_000 }), 'control: a new reader with the link')
    await s.stop(s.a)
    await s.linked[0].node.remove(s.entryKey)
    const back = await s.openA()
    await listed(back, 0)
    await refused({ 'the old link': s.fresh(1), 'a direct reader': s.fresh(2, { direct: back }) })
    assert.equal(await s.held(back), s.blocks, 'nothing is deleted')
  }
)

test('a file that another title lists stays shared', { timeout: 120_000 }, async (t) => {
  const s = await setup(t, 2)
  const viewer = await s.follower()
  await s.a.publishChannel({ ...s.op, id: 'imdb:tt0000932', title: 'Same file, other title' })
  await s.a.remove(s.entryKey)
  await listed(viewer, 0)
  assert.ok(await s.read(viewer, 5, { timeout: 20_000 }), 'the connected follower')
  assert.ok(await s.fresh(6, { timeout: 20_000 }), 'a new reader')
})

test(
  'a file that a title of another device lists stays shared',
  {
    timeout: 120_000
  },
  async (t) => {
    const s = await setup(t, 2)
    const viewer = await s.follower()
    const id = 'imdb:tt0000932'
    await s.linked[0].node.publishChannel({ ...s.op, id, title: 'Title of the phone' })
    await until(async () => (await s.a.search(id)).length === 1, 45_000, 'A lists the title of B')
    await s.a.remove(s.entryKey)
    await listed(viewer, 0)
    assert.ok(await s.read(viewer, 5, { timeout: 20_000 }), 'the connected follower')
    assert.ok(await s.fresh(6, { timeout: 20_000 }), 'a new reader')
  }
)

test(
  'a title of another device that arrives after the removal shares the file again',
  {
    timeout: 180_000
  },
  async (t) => {
    const s = await setup(t, 2)
    const viewer = await s.follower()
    assert.ok(await s.read(viewer, 0, { timeout: 20_000 }), 'control: the follower reads the film')
    await s.stop(s.linked[0].node)
    const phone = await s.linked[0].open({ bootstrap: [] })
    await phone.publishChannel({ ...s.op, title: 'Written on the phone meanwhile' })
    await s.stop(phone)
    await s.a.remove(s.entryKey)
    assert.equal(await s.read(viewer, 5), false, 'not shared after the removal')

    await s.linked[0].open()
    await listed(s.a, 1)
    await listed(viewer, 1)
    assert.ok(
      await s.read(viewer, 6, { timeout: 20_000 }),
      'the connected follower, without a restart'
    )
    assert.ok(await s.fresh(7, { timeout: 20_000 }), 'a new reader')
    await s.stop(s.a)
    await s.openA()
    assert.ok(await s.fresh(8, { timeout: 30_000 }), 'and after a restart')
  }
)

test('a renamed title stays shared', { timeout: 120_000 }, async (t) => {
  const s = await setup(t, 2)
  const viewer = await s.follower()
  await s.a.publishChannel({ ...s.op, title: 'Holiday film, new name' })
  await until(
    async () => (await viewer.search(ID))[0]?.title === 'Holiday film, new name',
    45_000,
    'the follower sees the new name'
  )
  assert.ok(await s.read(viewer, 5, { timeout: 20_000 }), 'the connected follower')
  assert.ok(await s.fresh(6, { timeout: 20_000 }), 'a new reader')
})
