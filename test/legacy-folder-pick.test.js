// A phone that ran a build before #769 can hold two old store folders of one user. The update must open the one whose
// writer works, and that writer's log may only grow: a second history of one log splits the channel for every peer.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import fsNative from 'fs-native-extensions'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'
import { LOCAL_DB_CF } from '../src/node/local-db.js'
import { adoptLegacyNodeStore, openStartStorage } from '../worklet/helpers.js'

const OPTS = { bootstrap: [], worklet: true, streamServer: false }
const SEED_A = 'a1'.repeat(32)
const SEED_B = 'b2'.repeat(32)

const channelOf = (seed) => {
  const id = deriveIdentityFromSeed(seed)
  const key = id.channelKey
  id.zeroize()
  return key
}

const announce = (id) => ({
  type: 'announce',
  id,
  title: id,
  blobs: 'a'.repeat(64),
  blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1024 },
  size: 1024,
  sha256: 'd'.repeat(64)
})

function phone(t) {
  const root = mkdtempSync(join(tmpdir(), 'pt-folder-pick-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, trackers: join(root, 'trackers'), node: join(root, 'node') }
}

// A folder of an older build: opened with `names`, then closed. Returns its channel and its writer.
async function oldFolder(dir, names, title = '') {
  const n = await createNode({ storage: dir, ...OPTS, ...names })
  try {
    if (title) await n.append(announce(title))
    const { channel, writer } = await n.identity()
    return { dir, channel, writer }
  } finally {
    await n.close()
  }
}

// The length of the log `key` in a closed store, and the hash of its first `at` blocks.
async function logOf(dir, key, at = null) {
  const store = new Corestore(
    new CoreStorage(join(dir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  )
  try {
    const core = store.get({ key: b4a.from(key, 'hex') })
    await core.ready()
    const length = at ?? core.length
    return { length: core.length, hash: b4a.toString(await core.treeHash(length), 'hex') }
  } finally {
    await store.close()
  }
}

// Three starts with the same settings: the writer stays `writer`, and its log keeps every block it had.
async function startsKeepWriter(p, names, { channel, writer, before, title }) {
  let had = before
  for (let start = 1; start <= 3; start++) {
    openStartStorage(p.node, names)
    const n = await createNode({ storage: p.node, ...OPTS, ...names })
    try {
      const id = await n.identity()
      assert.equal(id.channel, channel, `start ${start}: channel`)
      assert.equal(id.writer, writer, `start ${start}: writer`)
      if (title) assert.equal((await n.search(title)).length, 1, `start ${start}: ${title}`)
      await n.append(announce(`imdb:tt770000${start}`), { unadmittedWaitMs: 5000 })
    } finally {
      await n.close()
    }
    const now = await logOf(p.node, writer, had.length)
    assert.ok(now.length > had.length, `start ${start}: the log grew`)
    assert.equal(now.hash, had.hash, `start ${start}: the old blocks are unchanged`)
    had = await logOf(p.node, writer)
  }
}

test("the account's own phrase opens the folder that founded its channel", async (t) => {
  const p = phone(t)
  const own = await oldFolder(join(p.trackers, 'channels-v2'), { masterSeed: SEED_A }, 'imdb:tt1')
  // The phrase pasted again with no other device online: a second folder with a writer nobody admitted.
  const names = { masterSeed: SEED_A, join: true }
  const linked = await oldFolder(join(p.trackers, 'linked'), names)
  assert.equal(linked.channel, own.channel)
  assert.notEqual(linked.writer, own.writer)
  const before = await logOf(own.dir, own.writer)
  await startsKeepWriter(p, names, { ...own, before, title: 'imdb:tt1' })
  assert.ok(existsSync(join(linked.dir, 'corestore')), 'the other folder stays')
})

test('settings that name no account open the default folder of the older build', async (t) => {
  for (const name of ['channels-v2', 'default']) {
    const p = phone(t)
    const own = await oldFolder(join(p.trackers, name), { masterSeed: SEED_A }, 'imdb:tt2')
    const linked = await oldFolder(join(p.trackers, 'linked'), { masterSeed: SEED_B, join: true })
    const before = await logOf(own.dir, own.writer)
    await startsKeepWriter(p, {}, { ...own, before, title: 'imdb:tt2' })
    assert.ok(existsSync(join(linked.dir, 'corestore')), 'the other folder stays')
  }
})

test("the account's own channel key opens its founder, not the folder named after the key", async (t) => {
  const p = phone(t)
  const own = await oldFolder(join(p.trackers, 'channels-v2'), { masterSeed: SEED_A }, 'imdb:tt3')
  const names = { tracker: own.channel }
  const guest = await oldFolder(join(p.trackers, own.channel), names)
  assert.notEqual(guest.writer, own.writer)
  const before = await logOf(own.dir, own.writer)
  await startsKeepWriter(p, names, { ...own, before, title: 'imdb:tt3' })
  assert.ok(existsSync(join(guest.dir, 'corestore')), 'the other folder stays')
})

test('a joined folder never founds the channel of another device', async (t) => {
  const p = phone(t)
  // The other device founded the channel. This phone only joined it, then its settings stopped naming it.
  const other = await oldFolder(join(p.root, 'other-device'), { masterSeed: SEED_B }, 'imdb:tt4')
  const linked = await oldFolder(join(p.trackers, 'linked'), { masterSeed: SEED_B, join: true })
  assert.notEqual(linked.writer, other.writer)
  openStartStorage(p.node, {})
  const n = await createNode({ storage: p.node, ...OPTS })
  try {
    assert.notEqual((await n.identity()).writer, other.writer, "the other device's log")
  } finally {
    await n.close()
  }
  assert.ok(existsSync(join(linked.dir, 'corestore')))
})

test('the same folder is chosen each time, whatever the sizes and whatever cannot be read', (t) => {
  const key = channelOf(SEED_A)
  const store = (p, name, identity, bytes = 0) => {
    const dir = join(p.trackers, name)
    mkdirSync(join(dir, 'corestore'), { recursive: true })
    writeFileSync(join(dir, 'corestore', 'data'), Buffer.alloc(bytes))
    const body = typeof identity === 'string' ? identity : JSON.stringify(identity)
    writeFileSync(join(dir, 'identity.json'), body)
  }
  const joined = { masterSeed: SEED_A, founded: '' }
  const founder = { masterSeed: SEED_A, founded: key }
  const named = { tracker: key }
  const seeded = { masterSeed: SEED_A }
  const cases = [
    // [what, folders, settings, the folder that moves]
    ['the founder', { linked: joined, 'channels-v2': founder }, seeded, 'channels-v2'],
    ['two joined folders, seed', { zz: joined, linked: joined }, seeded, 'linked'],
    ['two joined folders, key', { linked: joined, [key]: joined }, named, key],
    ['two founders, seed', { 'channels-v2': founder, linked: founder }, seeded, 'linked'],
    [
      'a founder with another seed',
      { 'channels-v2': { masterSeed: SEED_B, founded: key }, [key]: joined },
      { ...named, ...seeded },
      key
    ],
    [
      'an unreadable folder beside a match',
      { 'channels-v2': '{', linked: joined },
      seeded,
      'linked'
    ],
    ['an unreadable default folder', { 'channels-v2': '{', linked: joined }, {}, 'channels-v2'],
    ['no default folder', { zz: founder, bb: founder, linked: joined }, {}, 'bb'],
    ['nothing that founded a channel', { aa: joined, linked: joined }, {}, null]
  ]
  for (const [what, folders, names, moves] of cases) {
    // The folder that must not move holds far more data; then the other way around.
    for (const big of [false, true]) {
      const p = phone(t)
      for (const [name, identity] of Object.entries(folders))
        store(p, name, identity, (name === moves) === big ? 1 << 20 : 0)
      cpSync(p.trackers, join(p.root, 'before'), { recursive: true })
      const moved = adoptLegacyNodeStore(p.node, names)
      assert.equal(moved, moves && join(p.trackers, moves), what)
      for (const name of Object.keys(folders))
        if (name !== moves) assert.ok(existsSync(join(p.trackers, name, 'corestore', 'data')), what)
    }
  }
})

test('an old folder that another process has open is not moved', async (t) => {
  const p = phone(t)
  await oldFolder(join(p.trackers, 'channels-v2'), { masterSeed: SEED_A }, 'imdb:tt1')
  for (const name of ['CORESTORE', 'db/LOCK']) {
    // A second handle on the file conflicts like one of another process.
    const fd = openSync(join(p.trackers, 'channels-v2', 'corestore', name), 'r+')
    try {
      assert.equal(fsNative.tryLock(fd), true)
      assert.throws(() => adoptLegacyNodeStore(p.node, {}), /open in another process/)
    } finally {
      closeSync(fd)
    }
    assert.ok(existsSync(join(p.trackers, 'channels-v2', 'corestore')), name)
    assert.ok(!existsSync(p.node), name)
  }
  assert.equal(adoptLegacyNodeStore(p.node, {}), join(p.trackers, 'channels-v2'))
})

test('a node/ that is in use is left alone', (t) => {
  const p = phone(t)
  mkdirSync(join(p.trackers, 'channels-v2', 'corestore'), { recursive: true })
  writeFileSync(join(p.trackers, 'channels-v2', 'identity.json'), '{}')
  mkdirSync(p.node)
  writeFileSync(join(p.node, 'identity.json'), '{}')
  assert.equal(adoptLegacyNodeStore(p.node, {}), null)
  assert.ok(existsSync(join(p.trackers, 'channels-v2', 'corestore')))
})
