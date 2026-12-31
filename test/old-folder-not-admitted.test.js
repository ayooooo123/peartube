// A copy stores the bytes of a title first and publishes them after that. A device that may not publish in its channel
// must store nothing: it would wait there, and each start would store the same title again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs, { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import Autobee from 'autobee'
import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { CorestoreRX } from 'hypercore-storage/lib/tx.js'
import createTestnet from 'hyperdht/testnet.js'
import { makeApply, makeIsTrusted } from '../src/apply.js'
import { createDiscover } from '../src/discover.js'
import { createNode } from '../src/index.js'
import { LOCAL_DB_CF } from '../src/node/local-db.js'
import * as migrateHelpers from '../src/node/migrate-helpers.js'

const { entryFingerprint, readStoreStamp } = migrateHelpers
// Synthetic account seed.
const ACCOUNT = '44'.repeat(32)
const FILMS = ['imdb:tt9500001', 'imdb:tt9500002']
const EARLIER = 'imdb:tt9500003'
const LISTED = 'imdb:tt9500004'
const FILM_BYTES = 200_000
const REMOVED = {
  error: 'This device was removed from the channel',
  code: 'CHANNEL_NOT_WRITABLE'
}
const CLOSED = {
  error: 'Node closed before the channel admitted this device',
  code: undefined
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function until(what, fn, ms = 40_000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await fn()) return
  assert.fail(`timed out: ${what}`)
}
const tmp = (t, name) => {
  const dir = mkdtempSync(join(tmpdir(), `peartube-not-admitted-${name}-`))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function addFilms(node, ids) {
  const ops = []
  for (const id of ids) {
    const op = await node.put({ id, title: id }, Readable.from([randomBytes(FILM_BYTES)]))
    await node.append(op)
    ops.push(op)
  }
  return ops
}
const discoverIn = (storage) =>
  createDiscover({
    storage,
    fetchBytes: async () => {
      throw new Error('unexpected network fetch')
    }
  })

// A folder that an older build of this account left, with its films and one followed creator.
async function oldFolder(t, ids = FILMS, creator = 'a') {
  const dir = tmp(t, 'old')
  const node = await createNode({ storage: dir, bootstrap: [] })
  const ops = await addFilms(node, ids)
  await node.claimWithSeed(ACCOUNT)
  await node.close()
  const channelId = `UC${creator.repeat(22)}`
  await discoverIn(dir).followCreator({
    source: 'youtube',
    channelId,
    name: 'Old Creator',
    url: `https://www.youtube.com/channel/${channelId}`
  })
  return { dir, ops }
}

// The device that made the channel, closed.
async function creatorStore(t, use = async () => {}) {
  const storage = tmp(t, 'creator')
  const node = await createNode({ storage, bootstrap: [], masterSeed: ACCOUNT, found: true })
  await use(node)
  const { channel } = node.status()
  await node.close()
  return { storage, channel }
}

// One device that can be started again. Follows go to a list of its own.
function device(t, opts) {
  const discover = discoverIn(tmp(t, 'discover'))
  const { storage } = opts
  const follows = () => discover.listCreators().creators.length
  const self = { node: null, storage, imports: 0, follows }
  t.after(() => self.node?.close().catch(() => {}))
  self.start = async (more = {}) => {
    await self.node?.close()
    self.node = await createNode({ bootstrap: [], ...opts, ...more })
    return self.node
  }
  // What the app calls. A call that has no answer after a while gives 'waits'.
  self.reclaim = async (dirs) => {
    const res = await bounded(
      self.node.reclaimLegacyStorage({
        legacyDirs: dirs,
        importDiscoverFollows: (dir) => {
          self.imports++
          return discover.importLegacyFollows(dir)
        }
      })
    )
    if (res === 'waits') return res
    return { migrated: res.migrated, kept: res.kept }
  }
  self.migrate = (dirs, more = {}) =>
    self.node.migrateLocalLibrary({ legacyDirs: dirs, ...more }).then(
      (res) => ({
        migrated: res.migrated,
        errors: res.errors ?? [],
        complete: (res.dirs ?? []).map((d) => d.complete)
      }),
      (err) => ({ error: err.message, code: err.code })
    )
  return self
}
const bounded = (call, ms = 8000) => Promise.race([call, wait(ms).then(() => 'waits')])
const done = (migrated, folders = 1) => ({
  migrated,
  errors: [],
  complete: Array(folders).fill(true)
})

// The cores that can hold a whole film. A smaller rest of a copy is not seen.
async function storedBytes(node) {
  let bytes = 0
  for await (const discoveryKey of node.store.list()) {
    const core = node.store.get({ discoveryKey, active: false })
    await core.ready()
    if (core.byteLength >= FILM_BYTES) bytes += core.byteLength
    await core.close()
  }
  return bytes
}
// The announce records of each title in the channel. A search shows two copies of one title as one.
async function titlesOf(node, ids = FILMS) {
  const { channel } = node
  await bounded(
    channel.update().catch(() => {}),
    1000
  )
  const counts = ids.map(() => 0)
  for await (const { key } of channel.view.createReadStream()) {
    const at = ids.indexOf(b4a.toString(key).split('/')[0])
    if (at !== -1) counts[at]++
  }
  return counts
}
const named = (marker) => {
  const { titles, checkLog } = JSON.parse(marker)
  return { titles, checkLog }
}
const markersOf = (dir) =>
  readdirSync(dir)
    .filter((name) => name.startsWith('.migrated-to-'))
    .map((name) => readFileSync(join(dir, name), 'utf8'))

async function online(t) {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  return { bootstrap: testnet.bootstrap }
}
// Starts the first device beside the linked one until the linked one may write, then starts the linked one again.
async function admit(t, linked, storage) {
  const net = await online(t)
  const creator = await createNode({ storage, ...net })
  t.after(() => creator.close().catch(() => {}))
  await linked.start(net)
  await until('the linked device may write', () => linked.node.channel.writable)
  await linked.start(net)
  assert.equal(
    linked.node.channel.writable,
    true,
    'control: the grant is still there after a start'
  )
  return { creator, net }
}
const join1 = (channel, storage) => ({ storage, masterSeed: ACCOUNT, tracker: channel, join: true })

for (const earlier of [false, true]) {
  const name = earlier ? 'and a title of an earlier channel in its store' : 'and an old folder'
  test(
    `a device without a grant stores nothing: three starts ${name}`,
    { timeout: 200_000 },
    async (t) => {
      const { storage, channel } = await creatorStore(t)
      const own = tmp(t, 'linked')
      if (earlier) {
        const first = await createNode({ storage: own, bootstrap: [] })
        await addFilms(first, [EARLIER])
        await first.close()
      }
      const all = earlier ? [...FILMS, EARLIER] : FILMS
      const { dir } = await oldFolder(t)
      const linked = device(t, join1(channel, own))
      const seen = []
      const markers = []
      let before = null
      for (let i = 0; i < 3; i++) {
        const node = await linked.start()
        assert.equal(node.channel.writable, false, 'control: nobody admitted this device')
        before ??= await storedBytes(node)
        const answer = await linked.reclaim([dir])
        seen.push({
          answer,
          grown: (await storedBytes(node)) - before,
          imports: linked.imports,
          follows: linked.follows()
        })
        markers.push(markersOf(dir))
      }
      assert.deepEqual(
        seen,
        Array(3).fill({ answer: { migrated: 0, kept: 1 }, grown: 0, imports: 1, follows: 1 })
      )
      assert.equal(markers[0].length, 1, 'the marker of the follows')
      assert.deepEqual(markers[1], markers[0])
      assert.deepEqual(markers[2], markers[0])
      const { titles, follows, unmigrated, store } = JSON.parse(markers[0][0])
      assert.deepEqual(
        { titles, follows, unmigrated, store },
        { titles: [], follows: true, unmigrated: undefined, store: undefined }
      )

      const { creator } = await admit(t, linked, storage)
      assert.deepEqual(await linked.reclaim([dir]), { migrated: all.length, kept: 1 })
      assert.equal((await storedBytes(linked.node)) - before, FILMS.length * FILM_BYTES)
      const once = all.map(() => 1)
      assert.deepEqual(await titlesOf(linked.node, all), once)
      await until('the first device lists each title', async () =>
        (await titlesOf(creator, all)).every((n) => n > 0)
      )
      assert.deepEqual(await titlesOf(creator, all), once)
      assert.deepEqual([linked.imports, linked.follows()], [1, 1])
      assert.deepEqual(await bounded(linked.migrate([dir])), done(0))
    }
  )
}

test(
  'a version 2 marker keeps a deleted title deleted when the device waited for its grant',
  { timeout: 200_000 },
  async (t) => {
    const { dir, ops } = await oldFolder(t)
    // The user had the first film in the library and deleted it.
    const { storage, channel } = await creatorStore(t, async (node) => {
      await node.append(ops[0])
      await node.remove((await node.search(FILMS[0]))[0].key)
    })
    saveMarker(dir, channel, { version: 2, unmigrated: 0 })
    const linked = device(t, join1(channel, tmp(t, 'linked')))
    await linked.start()
    assert.deepEqual(await linked.reclaim([dir]), { migrated: 0, kept: 1 })
    const { titles, follows, checkLog } = JSON.parse(markersOf(dir)[0])
    assert.deepEqual({ titles, follows, checkLog }, { titles: [], follows: true, checkLog: true })
    await admit(t, linked, storage)
    assert.deepEqual(await linked.reclaim([dir]), { migrated: 1, kept: 1 })
    assert.deepEqual(await titlesOf(linked.node), [0, 1])
    assert.deepEqual(await bounded(linked.migrate([dir])), done(0))
  }
)

const saveMarker = (dir, to, fields) =>
  writeFileSync(
    join(dir, `.migrated-to-${to.slice(0, 16)}`),
    JSON.stringify({ to, at: 1, copied: 1, locked: 0, ...fields })
  )

// A device that was admitted and then removed, started again. The library lists the title `listed`.
async function removedDevice(t, listed, whileAdmitted = async () => {}) {
  const { storage, channel } = await creatorStore(t)
  const linked = device(t, join1(channel, tmp(t, 'linked')))
  const { creator, net } = await admit(t, linked, storage)
  await whileAdmitted(linked)
  await creator.append(listed)
  await until('the listed title arrives', async () => {
    return (await titlesOf(linked.node, [LISTED]))[0] === 1
  })
  const { writer } = linked.node.status()
  await creator.revokeWriter(writer)
  await until('the removal arrives', () => !linked.node.channel.writable)
  await linked.start(net)
  await until('the store holds the removal', () =>
    linked.node.channel.view.get(b4a.from(`revoked/${writer}`), { wait: false })
  )
  const grantAgain = async () => {
    await creator.grantWriter(writer, { role: 'owner' })
    await until('the new grant arrives', () => linked.node.channel.writable)
    await linked.start(net)
  }
  return { channel, creator, linked, grantAgain }
}

for (const [name, split] of [
  ['one folder', false],
  ['two folders, the second with a version 2 marker', true]
]) {
  const title = `a removed device stores nothing, and copies after a new grant: ${name}`
  test(title, { timeout: 200_000 }, async (t) => {
    const copied = await oldFolder(t, [EARLIER])
    const late = await oldFolder(t, split ? [FILMS[1], LISTED] : [...FILMS, LISTED])
    const listed = late.ops.at(-1)
    const dirs = [copied.dir, late.dir]
    const { channel, creator, linked, grantAgain } = await removedDevice(t, listed, async (self) =>
      assert.deepEqual(await self.reclaim([copied.dir]), { migrated: 1, kept: 1 })
    )
    if (split) {
      dirs.splice(1, 0, (await oldFolder(t, [FILMS[0]])).dir)
      saveMarker(late.dir, channel, { version: 2, unmigrated: 0 })
    }
    const before = await storedBytes(linked.node)
    const finished = markersOf(copied.dir)
    // One reclaim alone keeps what the scan found.
    const reclaim = await linked.reclaim(dirs)
    assert.deepEqual(
      {
        reclaim,
        grown: (await storedBytes(linked.node)) - before,
        titles: await titlesOf(linked.node),
        named: dirs.slice(1).map((dir) => markersOf(dir).map(named))
      },
      {
        reclaim: { migrated: 0, kept: dirs.length },
        grown: 0,
        titles: [0, 0],
        named: [
          ...(split ? [[{ titles: [], checkLog: undefined }]] : []),
          [{ titles: [entryFingerprint(listed)], checkLog: split || undefined }]
        ]
      }
    )
    assert.deepEqual(markersOf(copied.dir), finished, 'the finished folder stays finished')

    // The user deletes the listed title before the device may write again.
    await creator.remove((await creator.search(LISTED))[0].key)
    await until('the deletion arrives', async () => {
      return (await titlesOf(linked.node, [LISTED]))[0] === 0
    })
    await grantAgain()
    assert.deepEqual(await linked.reclaim(dirs), { migrated: 2, kept: dirs.length })
    assert.deepEqual(await titlesOf(linked.node, [...FILMS, LISTED]), [1, 1, 0])
    assert.equal((await storedBytes(linked.node)) - before, FILMS.length * FILM_BYTES)
  })
}

// The marker names a title that the user deleted. `force` asks for it again, but only a copy that goes on may forget.
for (const [name, earlierStop, fields] of [
  ['one folder', false, {}],
  ['a second folder after a stop', true, {}],
  ['a marker that waits for the channel log', false, { checkLog: true }],
  ['a finished folder', false, { unmigrated: 0 }]
]) {
  const title = `a forced copy that stops forgets no deleted title: ${name}`
  test(title, { timeout: 200_000 }, async (t) => {
    const { dir, ops } = await oldFolder(t, [EARLIER, LISTED])
    const [deleted, listed] = ops.map(entryFingerprint)
    const { channel, linked, grantAgain } = await removedDevice(t, ops[1])
    const dirs = [dir]
    if (earlierStop) dirs.unshift((await oldFolder(t, [FILMS[0]])).dir)
    const isFinished = fields.unmigrated === 0
    const { hash: store } = readStoreStamp(dir)
    saveMarker(dir, channel, {
      version: 3,
      titles: [deleted],
      ...fields,
      ...(isFinished ? { store } : {})
    })
    const [marker] = markersOf(dir)

    assert.deepEqual(await bounded(linked.migrate(dirs, { force: true })), REMOVED)
    const [after] = markersOf(dir)
    if (isFinished) assert.equal(after, marker, 'the marker of a finished folder stays')
    else {
      const want = { titles: [deleted, listed], checkLog: fields.checkLog }
      assert.deepEqual(named(after), want)
    }

    await grantAgain()
    const migrated = earlierStop ? 1 : 0
    assert.deepEqual(await linked.reclaim(dirs), { migrated, kept: dirs.length })
    assert.deepEqual(await titlesOf(linked.node, [EARLIER, LISTED]), [0, 1])
  })
}

test(
  'an error of a later folder does not hide why the copy stopped',
  { timeout: 200_000 },
  async (t) => {
    const last = await oldFolder(t, [LISTED])
    const { channel, linked } = await removedDevice(t, last.ops[0])
    const first = await oldFolder(t, [FILMS[0]])
    const broken = await oldFolder(t, [FILMS[1]])
    saveMarker(broken.dir, channel, { version: 2, unmigrated: 0 })
    const { node } = linked
    let failed = 0
    node.channel.system.bee.core.has = async () => {
      failed++
      throw new Error('the log cannot be read')
    }
    const before = await storedBytes(node)
    const dirs = [first.dir, broken.dir, last.dir]
    assert.deepEqual(await bounded(linked.migrate(dirs)), REMOVED)
    assert.deepEqual(await linked.reclaim(dirs), { migrated: 0, kept: 3 })
    assert.equal(failed, 2, 'control: both calls read the log')
    assert.deepEqual(
      dirs.map((dir) => markersOf(dir).map((marker) => JSON.parse(marker).titles)),
      [[[]], [[]], [[entryFingerprint(last.ops[0])]]]
    )
    assert.deepEqual([linked.imports, linked.follows()], [3, 1])
    assert.equal((await storedBytes(node)) - before, 0)
  }
)

test(
  'a removal that cannot be read does not count as no removal',
  { timeout: 200_000 },
  async (t) => {
    const { storage, channel } = await creatorStore(t)
    const { dir } = await oldFolder(t)
    const linked = device(t, join1(channel, tmp(t, 'linked')))
    const { creator } = await admit(t, linked, storage)
    const { node } = linked
    const { writer } = node.status()
    const removal = b4a.from(`revoked/${writer}`)
    await creator.revokeWriter(writer)
    await until('the removal arrives', () => !node.channel.writable)
    const { view } = node.channel
    await until('the store holds the removal', () =>
      view.get(removal, { wait: false }).catch(() => null)
    )
    assert.ok(await ownerHere(node), 'control: the owner record is in the store')

    const { get } = view
    let readable = 0
    let failed = 0
    view.get = async function (key, opts) {
      if (!b4a.equals(key, removal) || readable-- > 0) return get.call(this, key, opts)
      failed++
      throw Object.assign(new Error('Block not available'), { code: 'BLOCK_NOT_AVAILABLE' })
    }
    const before = await storedBytes(node)
    const copy = linked.migrate([dir])
    assert.deepEqual(
      {
        copy: await bounded(copy, 3000),
        reclaim: await linked.reclaim([dir]),
        grown: (await storedBytes(node)) - before,
        named: markersOf(dir).flatMap((marker) => JSON.parse(marker).titles)
      },
      { copy: 'waits', reclaim: { migrated: 0, kept: 1 }, grown: 0, named: [] }
    )
    assert.ok(failed > 0, 'control: the read failed')
    readable = Infinity
    assert.deepEqual(await bounded(copy, 15_000), REMOVED)
    // Only the stop can read the removal.
    readable = 1
    assert.deepEqual(await bounded(linked.migrate([dir])), REMOVED)
  }
)

test(
  'a copy that waits for the grant finishes in the same session, and a reclaim does not wait for it',
  { timeout: 200_000 },
  async (t) => {
    const { storage, channel } = await creatorStore(t)
    const own = tmp(t, 'linked')
    const first = await createNode({ storage: own, bootstrap: [] })
    await addFilms(first, [EARLIER])
    await first.close()
    const { dir } = await oldFolder(t, [FILMS[0]])
    const all = [FILMS[0], EARLIER]
    const net = await online(t)
    const linked = device(t, join1(channel, own))
    const node = await linked.start(net)
    assert.equal(node.channel.writable, false, 'control: nobody admitted this device')
    const before = await storedBytes(node)
    const copy = linked.migrate([dir])
    assert.deepEqual(
      {
        copy: await bounded(copy, 3000),
        reclaim: await linked.reclaim([dir]),
        follows: [linked.imports, linked.follows()],
        grown: (await storedBytes(node)) - before
      },
      { copy: 'waits', reclaim: { migrated: 0, kept: 1 }, follows: [1, 1], grown: 0 }
    )

    const creator = await createNode({ storage, ...net })
    t.after(() => creator.close().catch(() => {}))
    assert.deepEqual(await bounded(copy, 60_000), done(2))
    assert.equal((await storedBytes(node)) - before, FILM_BYTES)
    assert.deepEqual(await titlesOf(node, all), [1, 1])
    await until('the first device lists each title', async () =>
      (await titlesOf(creator, all)).every((n) => n > 0)
    )
    assert.deepEqual(await titlesOf(creator, all), [1, 1])
  }
)

for (const [name, end, answer] of [
  ['the node closes', (node) => node.close(), CLOSED],
  [
    'the node closes with an open vault',
    (node) => {
      node.setupVault({ passphrase: 'made up', iterations: 10_000 })
      const { configured, locked } = node.vaultStatus()
      assert.deepEqual({ configured, locked }, { configured: true, locked: false })
      return node.close()
    },
    CLOSED
  ],
  [
    'the vault locks',
    (node) => {
      node.setupVault({ passphrase: 'made up', iterations: 10_000 })
      node.lockVault()
    },
    { error: 'Vault is locked', code: undefined }
  ]
]) {
  test(`the wait for the grant ends when ${name}`, { timeout: 60_000 }, async (t) => {
    const { channel } = await creatorStore(t)
    const { dir } = await oldFolder(t)
    const linked = device(t, join1(channel, tmp(t, 'linked')))
    const node = await linked.start()
    const before = await storedBytes(node)
    const copy = linked.migrate([dir])
    assert.equal(await bounded(copy, 3000), 'waits')
    assert.equal((await storedBytes(node)) - before, 0)
    await end(node)
    assert.deepEqual(await bounded(copy, 15_000), answer)
    if (name === 'the vault locks') {
      assert.deepEqual(await linked.reclaim([dir]), { migrated: 0, kept: 1 })
    }
  })
}

// A channel from before the 12 words: its key is not made from the words, and its owner record names them.
async function olderChannel(t) {
  const storage = tmp(t, 'older')
  const store = new Corestore(
    new CoreStorage(join(storage, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  )
  let channel = ''
  const bee = new Autobee(store.namespace('channel:primary'), null, {
    apply: makeApply(() => channel),
    optimistic: true,
    isTrusted: makeIsTrusted(() => channel)
  })
  await bee.ready()
  channel = b4a.toString(bee.key, 'hex')
  await bee.append(b4a.from(JSON.stringify({ type: 'init', epoch: 1 })))
  await bee.updated()
  await bee.close()
  await store.close()
  writeFileSync(
    join(storage, 'identity.json'),
    JSON.stringify({ masterSeed: ACCOUNT, founded: channel })
  )
  return { storage, channel }
}
const ownerHere = (node) =>
  node.channel.view.get(b4a.from('meta/owner'), { wait: false }).catch(() => null)

// A device whose claim is valid, but its store does not hold the owner record that proves it. `admit` lets the record
// arrive. The library lists the title `listed`.
async function waitingDevice(t, listed) {
  const { storage, channel } = await olderChannel(t)
  const net = await online(t)
  const opts = { tracker: channel, masterSeed: ACCOUNT }
  const creator = await createNode({ storage, ...net, ...opts })
  t.after(() => creator.close().catch(() => {}))
  await creator.append(listed)

  let here = false
  let arrives
  const arrived = new Promise((resolve) => (arrives = resolve))
  const admit = () => {
    here = true
    arrives()
  }
  // A close waits for a copy that still reads the record, so this comes before the close of the device.
  t.after(admit)
  const linked = device(t, { storage: tmp(t, 'linked'), ...opts })
  await linked.start(net)
  await until('the listed title arrives', async () => {
    return (await titlesOf(linked.node, [LISTED]))[0] === 1
  })
  await until('the owner record arrives', () => ownerHere(linked.node))
  await linked.node.close()
  await creator.close()
  const { channel: own } = await linked.start()
  assert.equal(own.writable, false, 'control: nobody admitted this device')

  const { view } = own
  const { get } = view
  view.get = async function (key, opts) {
    if (!here && b4a.toString(key) === 'meta/owner') {
      if (opts)
        throw Object.assign(new Error('Block not available'), { code: 'BLOCK_NOT_AVAILABLE' })
      await arrived
    }
    return get.call(this, key, opts)
  }
  return { channel, linked, admit }
}

test(
  'a forced copy forgets a deleted title after a stop whose marker write was refused',
  { timeout: 200_000 },
  async (t) => {
    const first = await oldFolder(t, [FILMS[0]])
    const later = await oldFolder(t, [EARLIER, LISTED])
    const { channel, linked, admit } = await waitingDevice(t, later.ops[1])
    saveMarker(later.dir, channel, { version: 3, titles: [entryFingerprint(later.ops[0])] })

    const { renameSync } = fs
    const restore = () => {
      fs.renameSync = renameSync
      syncBuiltinESMExports()
    }
    t.after(restore)
    fs.renameSync = (from, to) => {
      if (String(to).startsWith(join(later.dir, '.migrated-to-'))) throw new Error('marker refused')
      return renameSync(from, to)
    }
    syncBuiltinESMExports()

    const dirs = [first.dir, later.dir]
    const copy = linked.migrate(dirs, { force: true })
    assert.equal(await bounded(copy, 3000), 'waits')
    restore()
    admit()
    assert.deepEqual(await bounded(copy, 20_000), done(2, 2))
    assert.deepEqual(await titlesOf(linked.node, [FILMS[0], EARLIER, LISTED]), [1, 1, 1])
  }
)

test(
  'a later folder that failed to open during the wait is copied by the same call',
  { timeout: 200_000 },
  async (t) => {
    const first = await oldFolder(t, [FILMS[0]])
    const later = await oldFolder(t, [FILMS[1]])
    const listed = await oldFolder(t, [LISTED])
    const { linked, admit } = await waitingDevice(t, listed.ops[0])

    // The database of the later folder opens, then the first read in it fails, once.
    const { _maybeRecover } = CoreStorage.prototype
    const { getHead } = CorestoreRX.prototype
    t.after(() => {
      CoreStorage.prototype._maybeRecover = _maybeRecover
      CorestoreRX.prototype.getHead = getHead
    })
    let failed = 0
    let fails = false
    CoreStorage.prototype._maybeRecover = async function (view) {
      await _maybeRecover.call(this, view)
      fails = failed === 0 && this.path === join(later.dir, 'corestore')
    }
    CorestoreRX.prototype.getHead = async function () {
      if (!fails) return getHead.call(this)
      fails = false
      failed++
      throw new Error('the storage head cannot be read')
    }

    const copy = linked.migrate([first.dir, later.dir])
    assert.equal(await bounded(copy, 3000), 'waits')
    admit()
    assert.deepEqual(await bounded(copy, 20_000), done(2, 2))
    assert.equal(failed, 1, 'control: the read failed')
    assert.deepEqual(await titlesOf(linked.node), [1, 1])
  }
)

// A read of `path` fails when `fails` says so for its number, from 1.
function failReads(t, path, fails) {
  const { openSync } = fs
  const self = { failed: 0 }
  self.restore = () => {
    fs.openSync = openSync
    syncBuiltinESMExports()
  }
  t.after(self.restore)
  let reads = 0
  fs.openSync = (file, ...rest) => {
    if (String(file) === path && fails(++reads)) {
      self.failed++
      throw Object.assign(new Error('the file cannot be read now'), { code: 'EIO' })
    }
    return openSync(file, ...rest)
  }
  syncBuiltinESMExports()
  return self
}
const markerPath = (dir, to) => join(dir, `.migrated-to-${to.slice(0, 16)}`)
const HISTORY = '.reclaim-history.json'
async function admittedDevice(t) {
  const { storage, channel } = await creatorStore(t)
  const self = device(t, { storage })
  await self.start()
  return { storage, channel, self }
}

for (const [name, nth] of [
  ['the copy', 1],
  ['the follow import', 2]
]) {
  test(
    `an unfollowed creator stays away when ${name} cannot read the marker of a later folder`,
    { timeout: 200_000 },
    async (t) => {
      const { channel } = await creatorStore(t)
      const first = await oldFolder(t, [FILMS[0]])
      const later = await oldFolder(t, [FILMS[1]], 'b')
      const last = await oldFolder(t, [EARLIER])
      saveMarker(later.dir, channel, { version: 3, titles: [], follows: true })
      const [marker] = markersOf(later.dir)
      const linked = device(t, join1(channel, tmp(t, 'linked')))
      assert.equal((await linked.start()).channel.writable, false, 'control: nobody admitted it')

      const dirs = [first.dir, later.dir, last.dir]
      const reads = failReads(t, markerPath(later.dir, channel), (n) => n === nth)
      assert.deepEqual(await linked.reclaim(dirs), { migrated: 0, kept: 3 })
      reads.restore()
      assert.equal(reads.failed, 1, 'control: the read failed')
      // The first and the last folder hold the other creator.
      assert.deepEqual([linked.imports, linked.follows()], [2, 1])
      assert.deepEqual(markersOf(later.dir), [marker])

      await linked.start()
      assert.deepEqual(await linked.reclaim(dirs), { migrated: 0, kept: 3 })
      assert.deepEqual([linked.imports, linked.follows()], [2, 1])
      assert.deepEqual(markersOf(later.dir), [marker])
    }
  )
}

test(
  'a marker that cannot be read once brings no deleted title back',
  { timeout: 200_000 },
  async (t) => {
    const { channel, self } = await admittedDevice(t)
    const { dir, ops } = await oldFolder(t, FILMS, 'b')
    const other = await oldFolder(t, [EARLIER])
    saveMarker(dir, channel, { version: 3, titles: [entryFingerprint(ops[0])] })
    const [marker] = markersOf(dir)
    const path = markerPath(dir, channel)

    for (const [migrated, more] of [
      [1, {}],
      [0, { force: true }]
    ]) {
      const reads = failReads(t, path, (n) => n === 1)
      const res = await bounded(self.migrate([dir, other.dir], more), 20_000)
      reads.restore()
      assert.equal(reads.failed, 1, 'control: the read failed')
      const { errors, ...rest } = res
      assert.deepEqual(rest, { migrated, complete: [false, true] })
      assert.equal(errors.length, 1)
      assert.match(errors[0], /cannot be read now/)
    }
    const reads = failReads(t, path, (n) => n === 1)
    assert.deepEqual(await self.reclaim([dir, other.dir]), { migrated: 0, kept: 2 })
    reads.restore()
    assert.deepEqual([self.imports, self.follows()], [1, 1], 'only the other folder')
    assert.deepEqual(markersOf(dir), [marker])
    assert.deepEqual(await titlesOf(self.node, [...FILMS, EARLIER]), [0, 0, 1])

    await self.start()
    assert.deepEqual(await self.reclaim([dir, other.dir]), { migrated: 1, kept: 2 })
    assert.deepEqual(await titlesOf(self.node, [...FILMS, EARLIER]), [0, 1, 1])
    assert.deepEqual([self.imports, self.follows()], [2, 2])
  }
)

for (const refused of [false, true]) {
  const name = refused
    ? 'is not written over when the old folder refuses its marker'
    : 'is not empty'
  test(`a history that cannot be read ${name}`, { timeout: 200_000 }, async (t) => {
    const { storage, channel, self } = await admittedDevice(t)
    const { dir, ops } = await oldFolder(t)
    const path = join(storage, HISTORY)
    const titles = [entryFingerprint(ops[0])]
    writeFileSync(path, JSON.stringify({ version: 1, to: channel, at: 1, titles, follows: [dir] }))
    const history = readFileSync(path, 'utf8')

    const { renameSync } = fs
    const allow = () => {
      fs.renameSync = renameSync
      syncBuiltinESMExports()
    }
    t.after(allow)
    if (refused) {
      fs.renameSync = (from, to) => {
        if (String(to) === markerPath(dir, channel)) throw new Error('marker refused')
        return renameSync(from, to)
      }
    }
    // With a refused marker the copy itself reads the history, and only the save cannot.
    const reads = failReads(t, path, (n) => !refused || n > 1)
    const copied = refused ? 1 : 0
    assert.deepEqual(await self.reclaim([dir]), { migrated: copied, kept: 1 })
    reads.restore()
    allow()
    assert.ok(reads.failed > 0, 'control: the read failed')
    assert.equal(readFileSync(path, 'utf8'), history)
    assert.deepEqual(markersOf(dir), [])
    assert.deepEqual(await titlesOf(self.node), [0, copied])
    assert.deepEqual([self.imports, self.follows()], [0, 0])

    await self.start()
    assert.deepEqual(await self.reclaim([dir]), { migrated: 1 - copied, kept: 1 })
    assert.deepEqual(await titlesOf(self.node), [0, 1])
    assert.deepEqual([self.imports, self.follows()], [0, 0])
  })
}

for (const damaged of ['no record', 'a damaged marker', 'a damaged history']) {
  test(`an old folder with ${damaged} is copied and its follows imported`, async (t) => {
    const { storage, channel, self } = await admittedDevice(t)
    const { dir } = await oldFolder(t)
    if (damaged === 'a damaged marker') writeFileSync(markerPath(dir, channel), '{"version":3,')
    if (damaged === 'a damaged history') writeFileSync(join(storage, HISTORY), '{"version":1,')
    assert.deepEqual(await self.reclaim([dir]), { migrated: 2, kept: 1 })
    assert.deepEqual(await titlesOf(self.node), [1, 1])
    assert.deepEqual([self.imports, self.follows()], [1, 1])
  })
}

for (const call of ['migrate', 'reclaim']) {
  test(
    `${call} copies at once with a claim that nobody has to grant`,
    { timeout: 120_000 },
    async (t) => {
      const { storage, channel } = await olderChannel(t)
      const { dir } = await oldFolder(t)
      const net = await online(t)
      const opts = { tracker: channel, masterSeed: ACCOUNT }
      const creator = await createNode({ storage, ...net, ...opts })
      t.after(() => creator.close().catch(() => {}))
      const linked = device(t, { storage: tmp(t, 'linked'), ...opts })
      await linked.start(net)
      await until('the owner record arrives', () => ownerHere(linked.node))
      await linked.node.close()
      await creator.close()
      const node = await linked.start()
      assert.equal(node.channel.writable, false, 'control: nobody admitted this device')
      assert.ok(await ownerHere(node), 'control: the owner record is in the store')
      const want = call === 'migrate' ? done(2) : { migrated: 2, kept: 1 }
      const before = await storedBytes(node)
      assert.deepEqual(await bounded(linked[call]([dir]), 20_000), want)
      assert.equal((await storedBytes(node)) - before, FILMS.length * FILM_BYTES)
      assert.deepEqual(await titlesOf(node), [1, 1])
    }
  )
}

for (const [name, folder] of [
  ['without a folder', async () => []],
  [
    'with a finished folder',
    async (t, to) => {
      const { dir } = await oldFolder(t)
      const { hash: store } = readStoreStamp(dir)
      const marker = {
        version: 3,
        to,
        at: 1,
        copied: 2,
        locked: 0,
        unmigrated: 0,
        titles: [],
        store
      }
      writeFileSync(join(dir, `.migrated-to-${to.slice(0, 16)}`), JSON.stringify(marker))
      return [dir]
    }
  ],
  ['with a folder that holds no title', async (t) => [(await oldFolder(t, [])).dir]]
]) {
  test(`a copy ${name} has nothing to wait for`, { timeout: 60_000 }, async (t) => {
    const { channel } = await creatorStore(t)
    const dirs = await folder(t, channel)
    const linked = device(t, join1(channel, tmp(t, 'linked')))
    const node = await linked.start()
    assert.equal(node.channel.writable, false, 'control: nobody admitted this device')
    assert.deepEqual(await bounded(linked.migrate(dirs)), done(0, dirs.length))
  })
}

// The log of an earlier channel names a title whose bytes this device does not hold, so it cannot publish it.
for (const late of [false, true]) {
  const name = late ? 'stays out when its bytes come after the check' : 'has nothing to wait for'
  test(`a title that this device cannot adopt ${name}`, { timeout: 60_000 }, async (t) => {
    const { channel } = await creatorStore(t)
    const own = tmp(t, 'linked')
    const first = await createNode({ storage: own, bootstrap: [] })
    const empty = first.store.get({ name: 'empty' })
    await empty.ready()
    const blobs = b4a.toString(empty.key, 'hex')
    const op = await first.put({ id: EARLIER, title: EARLIER }, Readable.from([randomBytes(1000)]))
    await first.append({ ...op, blobs })
    await empty.close()
    await first.close()

    const linked = device(t, join1(channel, own))
    const node = await linked.start()
    assert.equal(node.channel.writable, false, 'control: nobody admitted this device')
    const bytes = node.store.get({ name: 'empty' })
    await bytes.ready()
    assert.deepEqual([b4a.toString(bytes.key, 'hex'), bytes.length], [blobs, 0])
    let asked = 0
    const { get } = node.store
    node.store.get = function (opts) {
      const core = get.call(this, opts)
      if (!opts?.key || b4a.toString(opts.key, 'hex') !== blobs || ++asked > 1 || !late) return core
      const close = core.close.bind(core)
      core.close = async () => {
        await close()
        await bytes.append(randomBytes(1000))
      }
      return core
    }
    await wait(1000)
    const written = node.channel.local.length
    assert.deepEqual(await bounded(linked.migrate([])), done(0, 0))
    assert.deepEqual(
      { asked, blocks: bytes.length, written: node.channel.local.length - written },
      { asked: 1, blocks: late ? 1 : 0, written: 0 }
    )
    assert.deepEqual(await titlesOf(node, [EARLIER]), [0])
  })
}

// "Create channel" of a guest saves the words, and the next start founds their channel. This one dies between the two.
const KILLED_CREATE = `
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const { renameSync } = fs
let creating = false
fs.renameSync = (from, to) => {
  renameSync(from, to)
  if (creating && String(to).endsWith('identity.json')) process.kill(process.pid, 'SIGKILL')
}
syncBuiltinESMExports()
const { createNode } = await import(${JSON.stringify(new URL('../src/index.js', import.meta.url).href)})
const node = await createNode(JSON.parse(process.argv[1]))
creating = true
node.ensureVault()
`

for (const [name, opts, killed] of [
  ['a first launch', {}],
  ['a guest', { guest: true }],
  ['a new creator', { masterSeed: ACCOUNT, found: true }],
  ['a creator after a killed Create', {}, true]
]) {
  test(`${name} copies an old folder on its first start`, { timeout: 60_000 }, async (t) => {
    const { dir } = await oldFolder(t)
    const storage = tmp(t, 'new')
    if (killed) {
      const params = JSON.stringify({ storage, bootstrap: [], guest: true })
      const args = ['--input-type=module', '-e', KILLED_CREATE, params]
      const { signal, stderr } = spawnSync(process.execPath, args, {
        encoding: 'utf8',
        timeout: 30_000
      })
      assert.equal(signal, 'SIGKILL', stderr)
      const { masterSeed, founded } = JSON.parse(readFileSync(join(storage, 'identity.json')))
      assert.match(masterSeed, /^[0-9a-f]{64}$/, 'control: the words were saved')
      assert.equal(founded ?? '', '', 'control: the channel was not founded')
    }
    const self = device(t, { storage, ...opts })
    await self.start()
    assert.deepEqual(await self.reclaim([dir]), { migrated: 2, kept: 1 })
    assert.deepEqual(await bounded(self.migrate([dir])), done(0))
    assert.deepEqual(await titlesOf(self.node), [1, 1])
  })
}

// An old folder has no peers, so a block that it lacks never comes. The limits of these reads, for one test.
function shortLimits(t, step, entry) {
  const limits = migrateHelpers.OLD_READ_LIMITS ?? {}
  const before = { ...limits }
  Object.assign(limits, { step, entry })
  t.after(() => Object.assign(limits, before))
}
const openOldStore = async (dir) => {
  const path = join(dir, 'corestore')
  const store = new Corestore(new CoreStorage(path, { columnFamilies: [LOCAL_DB_CF] }))
  await store.ready()
  return store
}
// Takes blocks out of the channel in `dir`, so that its `step` waits: the system log for the open, or the last block of
// the writer's own log for the update.
async function loseBlock(dir, step) {
  let store = await openOldStore(dir)
  // The copy opens the channel that the folder's account made in this namespace.
  const nsName = 'tracker'
  const { founded: keyHex } = migrateHelpers.readLegacyIdentity(dir)
  const channelIn = (ns) =>
    new Autobee(ns, b4a.from(keyHex, 'hex'), {
      apply: makeApply(() => keyHex),
      optimistic: false,
      isTrusted: makeIsTrusted(() => keyHex)
    })
  const ns = store.namespace(nsName)
  const bee = channelIn(ns)
  await bee.ready()
  const { key, length } = step === 'open' ? bee.system.bee.core : bee.local
  assert.ok(length > 0, 'control: the folder holds the channel')
  await bee.close()
  await ns.close()
  const core = store.get({ key, active: false })
  await core.ready()
  await core.clear(step === 'open' ? 0 : length - 1, length)
  assert.equal(await core.has(0, length), false, 'control: a block is gone')
  assert.equal(core.length, length, 'control: the log is not shorter')
  await core.close()
  await store.close()

  store = await openOldStore(dir)
  const lossy = channelIn(store.namespace(nsName))
  const open = await bounded(
    lossy.ready().then(
      () => 'opens',
      () => 'fails'
    ),
    3000
  )
  assert.equal(open, step === 'open' ? 'waits' : 'opens', 'control: the step that waits')
  // An Autobee that is not closing throws when its store closes. This close can wait like the open.
  await bounded(lossy.close(), 1000)
  await store.close()
}
// `entries(list)` replaces the title list of each channel that opens from `dir`.
function replaceList(t, dir, entries) {
  const { update } = Autobee.prototype
  t.after(() => (Autobee.prototype.update = update))
  const self = { lists: 0 }
  Autobee.prototype.update = async function (...args) {
    const res = await update.apply(this, args)
    if (this.store?.storage?.path !== join(dir, 'corestore')) return res
    const { view } = this
    const read = view.createReadStream.bind(view)
    view.createReadStream = (opts) => {
      self.lists++
      return entries(read(opts))
    }
    return res
  }
  return self
}

for (const [step, lose] of [
  ['open', (t, dir) => loseBlock(dir, 'open')],
  ['update', (t, dir) => loseBlock(dir, 'update')],
  [
    'list',
    (t, dir) =>
      replaceList(t, dir, () => ({
        [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) })
      }))
  ]
]) {
  test(
    `a folder whose channel cannot ${step} without a lost block does not hold the run up`,
    { timeout: 120_000 },
    async (t) => {
      shortLimits(t, 4000, 1500)
      const { self } = await admittedDevice(t)
      const broken = await oldFolder(t, [FILMS[0]])
      const good = await oldFolder(t, [FILMS[1]], 'b')
      await lose(t, broken.dir)
      const dirs = [broken.dir, good.dir]
      const tooLong = ({ errors, ...rest }) => {
        assert.equal(errors.length, 1)
        assert.match(errors[0], /^legacy channel .* the read took too long$/)
        return rest
      }

      const first = await bounded(self.migrate(dirs), 30_000)
      assert.notEqual(first, 'waits', 'the run ended')
      assert.deepEqual(tooLong(first), { migrated: 1, complete: [false, true] })
      assert.deepEqual(await titlesOf(self.node), [0, 1])

      const importDiscoverFollows = () => ++self.imports > 0
      const reclaim = self.node.reclaimLegacyStorage({ legacyDirs: dirs, importDiscoverFollows })
      assert.equal((await bounded(reclaim, 30_000)).kept, 2)
      assert.equal(self.imports, 2, 'the follows of both folders')

      await self.start()
      const next = await bounded(self.migrate(dirs), 30_000)
      assert.deepEqual(tooLong(next), { migrated: 0, complete: [false, true] })
      const store = await openOldStore(broken.dir)
      await store.close()
    }
  )
}

// The app asks for the open account's Discover list at the time of the import, so a reclaim that outlives its account
// would find the next one's.
for (const switched of [false, true]) {
  test(
    `a reclaim that waits for a lost block ${switched ? 'imports nothing after an account switch' : 'imports once'}`,
    { timeout: 120_000 },
    async (t) => {
      shortLimits(t, 5000, 1500)
      const { channel, self } = await admittedDevice(t)
      const { dir } = await oldFolder(t, [FILMS[0]])
      await loseBlock(dir, 'update')
      const lists = { a: discoverIn(tmp(t, 'discover-a')), b: discoverIn(tmp(t, 'discover-b')) }
      const counts = () => [lists.a, lists.b].map((list) => list.listCreators().creators.length)
      const imports = []
      let open = 'a'
      const reclaim = () =>
        self.node.reclaimLegacyStorage({
          legacyDirs: [dir],
          importDiscoverFollows: (from) => {
            imports.push(open)
            return lists[open].importLegacyFollows(from)
          }
        })
      const marked = () => {
        const path = markerPath(dir, channel)
        return fs.existsSync(path) && JSON.parse(readFileSync(path, 'utf8')).follows === true
      }
      const { update } = Autobee.prototype
      t.after(() => (Autobee.prototype.update = update))
      let reading
      const waits = new Promise((resolve) => (reading = resolve))
      Autobee.prototype.update = function (...args) {
        if (this.store?.storage?.path === join(dir, 'corestore')) reading()
        return update.apply(this, args)
      }

      let ended = false
      const first = reclaim().finally(() => (ended = true))
      await waits
      if (switched) {
        await self.node.close()
        self.node = await createNode({
          storage: tmp(t, 'account-b'),
          bootstrap: [],
          masterSeed: '66'.repeat(32),
          found: true
        })
        open = 'b'
        assert.equal(ended, false, 'control: the reclaim of A outlives its account')
      }
      assert.notEqual(await bounded(first, 30_000), 'waits', 'the run ended')
      assert.deepEqual(imports, switched ? [] : ['a'])
      assert.deepEqual(counts(), switched ? [0, 0] : [1, 0])
      assert.equal(marked(), !switched, 'the mark says what was imported')

      await self.start()
      open = 'a'
      await bounded(reclaim(), 30_000)
      assert.deepEqual(imports, ['a'], 'imported once in all')
      assert.deepEqual(counts(), [1, 0])
      assert.equal(marked(), true)
    }
  )
}

test('a long list has the limit for each entry, not for all', { timeout: 120_000 }, async (t) => {
  const ids = [...FILMS, EARLIER, LISTED]
  shortLimits(t, 20_000, 2500)
  const { self } = await admittedDevice(t)
  const { dir } = await oldFolder(t, ids)
  const list = replaceList(t, dir, async function* (nodes) {
    for await (const node of nodes) {
      await wait(1000)
      yield node
    }
  })
  assert.deepEqual(await bounded(self.migrate([dir]), 60_000), done(4))
  assert.equal(list.lists, 1, 'control: the list was slow')
  assert.deepEqual(await titlesOf(self.node, ids), [1, 1, 1, 1])
})

function refuseMarker(t, path) {
  const { renameSync } = fs
  const allow = () => {
    fs.renameSync = renameSync
    syncBuiltinESMExports()
  }
  t.after(allow)
  fs.renameSync = (from, to) => {
    if (String(to) === path) throw new Error('marker refused')
    return renameSync(from, to)
  }
  syncBuiltinESMExports()
  return allow
}

test(
  'a history that cannot be read once at a save of the copy keeps the follows out of the run',
  { timeout: 120_000 },
  async (t) => {
    const { storage, channel, self } = await admittedDevice(t)
    const { dir } = await oldFolder(t)
    const path = join(storage, HISTORY)
    const history = JSON.stringify({ version: 1, to: channel, at: 1, titles: ['x'], follows: [] })
    writeFileSync(path, history)
    const allow = refuseMarker(t, markerPath(dir, channel))
    // The copy reads the history before it starts, and again to save its first title there.
    const reads = failReads(t, path, (n) => n === 2)
    const { migrated } = await self.reclaim([dir])
    reads.restore()
    allow()
    assert.equal(reads.failed, 1, 'control: the read failed')
    assert.equal(migrated, 1)
    assert.deepEqual([self.imports, self.follows()], [0, 0])
    assert.deepEqual(markersOf(dir), [])
    assert.equal(readFileSync(path, 'utf8'), history)

    await self.start()
    assert.deepEqual(await self.reclaim([dir]), { migrated: 1, kept: 1 })
    assert.deepEqual(await titlesOf(self.node), [1, 1])
    assert.deepEqual([self.imports, self.follows()], [1, 1])
  }
)

test(
  'a history that cannot be read once at a save of a stopped run keeps the follows out of the run',
  { timeout: 200_000 },
  async (t) => {
    const first = await oldFolder(t, [FILMS[0]])
    const later = await oldFolder(t, [LISTED], 'b')
    const { linked, channel } = await waitingDevice(t, later.ops[0])
    const path = join(linked.storage, HISTORY)
    const history = JSON.stringify({ version: 1, to: channel, at: 1, titles: ['x'], follows: [] })
    writeFileSync(path, history)
    const allow = refuseMarker(t, markerPath(later.dir, channel))
    // One read for each folder, then the save of the title of the later folder, which the library lists.
    const reads = failReads(t, path, (n) => n === 3)
    assert.deepEqual(await linked.reclaim([first.dir, later.dir]), { migrated: 0, kept: 2 })
    reads.restore()
    allow()
    assert.equal(reads.failed, 1, 'control: the read failed')
    assert.deepEqual([linked.imports, linked.follows()], [1, 1], 'only the first folder')
    assert.deepEqual(markersOf(later.dir), [])
    assert.equal(readFileSync(path, 'utf8'), history)
  }
)

test(
  'a folder whose store cannot be checked once stays out of the run',
  { timeout: 120_000 },
  async (t) => {
    const { self } = await admittedDevice(t)
    const { dir } = await oldFolder(t)
    const { statSync, existsSync } = fs
    const restore = () => {
      Object.assign(fs, { statSync, existsSync })
      syncBuiltinESMExports()
    }
    t.after(restore)
    let checks = 0
    const fails = (path) => String(path) === join(dir, 'corestore') && checks++ === 0
    fs.statSync = (path, ...rest) => {
      if (fails(path))
        throw Object.assign(new Error('the store cannot be checked'), { code: 'EIO' })
      return statSync(path, ...rest)
    }
    // It answers a check that failed with false.
    fs.existsSync = (path) => !fails(path) && existsSync(path)
    syncBuiltinESMExports()
    assert.deepEqual(await self.reclaim([dir]), { migrated: 0, kept: 1 })
    restore()
    assert.ok(checks > 0, 'control: the check failed')
    assert.deepEqual([self.imports, self.follows()], [0, 0])
    assert.deepEqual(markersOf(dir), [])

    await self.start()
    assert.deepEqual(await self.reclaim([dir]), { migrated: 2, kept: 1 })
    assert.deepEqual([self.imports, self.follows()], [1, 1])
  }
)

test('an admitted linked device copies an old folder', { timeout: 120_000 }, async (t) => {
  const { storage, channel } = await creatorStore(t)
  const { dir } = await oldFolder(t)
  const linked = device(t, join1(channel, tmp(t, 'linked')))
  await admit(t, linked, storage)
  assert.deepEqual(await linked.reclaim([dir]), { migrated: 2, kept: 1 })
  assert.deepEqual(await bounded(linked.migrate([dir])), done(0))
  assert.deepEqual(await titlesOf(linked.node), [1, 1])
  assert.deepEqual([linked.imports, linked.follows()], [1, 1])
})
