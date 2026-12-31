// Builds before the present store layout kept any channel that the app opened under `tracker`, also one that belongs to
// another person. The migration must not take such a channel for an old one of this device: that would end the follow
// on every device of the account.
import test from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import { createNode } from '../src/index.js'
import { LOCAL_DB_CF } from '../src/node/local-db.js'

// Synthetic account seed.
const ACCOUNT = '44'.repeat(32)

const tmp = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-followed-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function start(t, opts) {
  const node = await createNode({ bootstrap: [], ...opts })
  // A close waits for the same lock as a migration that hangs.
  t.after(() => Promise.race([node.close(), new Promise((resolve) => setTimeout(resolve, 3000))]))
  return node
}

// A store of this device that holds the channel of another person as an older build left it: with that person's blocks,
// and under `tracker` a writer of this device that points to the channel.
async function followedStore(t, titles) {
  const owner = tmp(t)
  const node = await createNode({ storage: owner, bootstrap: [] })
  const key = node.status().channel
  for (let i = 0; i < titles; i++) {
    const op = await node.put(
      { id: `imdb:tt${i}`, title: `Film ${i}` },
      Readable.from([b4a.alloc(9000, i)])
    )
    await node.append(op)
  }
  await node.close()
  const dir = tmp(t)
  cpSync(join(owner, 'corestore'), join(dir, 'corestore'), { recursive: true })
  rmSync(join(dir, 'corestore', 'CORESTORE'))
  const storage = new CoreStorage(join(dir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  const store = new Corestore(storage)
  const local = store.namespace('tracker').get({ name: 'local' })
  await local.ready()
  await local.setUserData('referrer', b4a.from(key, 'hex'))
  await store.close()
  return { dir, key }
}

const migrate = (node, opts) =>
  Promise.race([
    node.migrateLocalLibrary(opts),
    new Promise((resolve) => setTimeout(resolve, 10_000, 'still waiting after 10 s'))
  ])

for (const titles of [0, 2]) {
  test(`an old folder with ${titles} titles of a followed channel does not end the follow`, async (t) => {
    const { dir, key } = await followedStore(t, titles)
    const source = { key, kind: 'channel', alias: 'A friend' }
    const node = await start(t, { storage: tmp(t), masterSeed: ACCOUNT, sources: [source] })
    await node.accountPut(`source:${key}`, source)
    const res = await migrate(node, { legacyDirs: [dir] })
    assert.equal(res.dirs?.[0].complete, true, JSON.stringify(res))
    assert.equal(res.copied, titles, 'the old folder was read')
    assert.deepEqual(res.cleanedSources, [])
    assert.ok(node.listSources().some((s) => s.key === key))
    assert.ok((await node.accountState()).sources.some((s) => s.key === key))
  })
}

test('a followed channel that is open in the same store does not block the migration', async (t) => {
  const { dir, key } = await followedStore(t, 1)
  const node = await start(t, {
    storage: dir,
    masterSeed: ACCOUNT,
    sources: [{ key, kind: 'channel', alias: 'A friend' }]
  })
  const res = await migrate(node)
  assert.deepEqual([res.errors, res.zeroCopy, res.cleanedSources], [[], 0, []], String(res))
  assert.ok(node.listSources().some((s) => s.key === key))
})

test('an old channel of this device that is open as a source moves, and its follow goes', async (t) => {
  const storage = tmp(t)
  const guest = await createNode({ storage, guest: true, bootstrap: [] })
  const { channel } = await guest.publish(
    { id: 'imdb:tt1', title: 'Film' },
    Readable.from([b4a.alloc(9000, 1)])
  )
  guest.ensureVault()
  await guest.close()
  const node = await start(t, { storage, sources: [{ key: channel, kind: 'channel', alias: '' }] })
  assert.notEqual(node.status().channel, channel)
  const res = await migrate(node)
  assert.deepEqual([res.zeroCopy, res.cleanedSources], [1, [channel]], JSON.stringify(res))
  assert.ok(!node.listSources().some((s) => s.key === channel))
})
