// A linked device that has never written to the account needs another device of the account for its first write. Until
// then the account refuses each write. The refused writes must reach the account later, without an action by the
// person, and must not replace what another device wrote after them.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const VAULT_KEY = '7b'.repeat(32)
const WATCH = 'watch:imdb:tt0832001'
const FOLLOW = 'discover:youtube:UC832'
const QUEUE = 'music:state'

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
const folder = (name) => {
  const dir = mkdtempSync(join(tmpdir(), `pt-refused-${name}-`))
  dirs.push(dir)
  return dir
}

async function until(fn, label, ms = 45_000) {
  const end = Date.now() + ms
  for (;;) {
    if (await fn()) return
    if (Date.now() > end) assert.fail(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const progress = (positionMs) => ({
  key: 'imdb:tt0832001',
  id: 'imdb:tt0832001',
  positionMs,
  durationMs: 600_000,
  updatedAt: Date.now()
})
const follow = { source: 'youtube', id: 'UC832', name: 'Synth', url: 'https://youtube.com/@synth' }
const queue = () => ({
  trackKey: 'song-2',
  queueKeys: ['song-1', 'song-2'],
  index: 1,
  positionMs: 9_000,
  updatedAt: Date.now()
})

async function setup(t) {
  const testnet = await createTestnet(3)
  const nodes = new Set()
  t.after(async () => {
    await Promise.allSettled([...nodes].map((node) => node.close()))
    await testnet.destroy()
  })
  const dirCreator = folder('creator')
  const dirLinked = folder('linked')
  const start = async (opts) => {
    const node = await createNode({ bootstrap: testnet.bootstrap, ...opts })
    nodes.add(node)
    return node
  }
  return {
    creator: () => start({ storage: dirCreator, mnemonic: PHRASE }),
    // `mnemonic` only on the first start: a restarted app has just its own files.
    linked: (opts = {}) => start({ storage: dirLinked, join: true, ...opts }),
    stop: async (node) => {
      nodes.delete(node)
      await node.close()
    }
  }
}

// The apps ignore the error of a refused write.
const send = (write) => write.then(() => {}).catch(() => {})
const position = async (node) => (await node.accountGet(WATCH))?.value.positionMs

for (const vault of ['no vault', 'a vault', 'a vault set up after the writes']) {
  test(
    `refused writes reach the account after a restart: ${vault}`,
    { timeout: 180_000 },
    async (t) => {
      const app = await setup(t)
      let linked = await app.linked({ mnemonic: PHRASE, bootstrap: [] })
      const lockUp = () => linked.setupVault({ vmkHex: VAULT_KEY, rawKeyHex: 'cd'.repeat(32) })
      if (vault === 'a vault') lockUp()
      await send(linked.accountPut(WATCH, progress(5_000)))
      await send(linked.accountPut(WATCH, progress(7_000)))
      await send(linked.accountPut(FOLLOW, follow))
      await send(linked.accountPut(QUEUE, queue()))
      assert.equal(await linked.accountGet(WATCH), null, 'the account has not taken the write')
      if (vault === 'a vault set up after the writes') lockUp()
      await app.stop(linked)

      linked = await app.linked(vault === 'no vault' ? {} : { vaultKey: VAULT_KEY })
      // A TV with a vault keeps no history of its own: it shows what this plan gives it.
      const plan = await linked.accountMergePlan({})
      assert.deepEqual(
        plan.watchHistory.put.map((entry) => entry.positionMs),
        [7_000],
        'the device still has the watch entry before the account takes it'
      )
      const creator = await app.creator()
      await linked.connectPeer(creator.peerKey)

      await until(async () => (await position(creator)) === 7_000, 'the watch entry is synced')
      await until(async () => await creator.accountGet(FOLLOW), 'the follow is synced')
      await until(async () => await creator.accountGet(QUEUE), 'the queue is synced')
      assert.deepEqual((await creator.accountGet(QUEUE)).value.queueKeys, ['song-1', 'song-2'])
      await until(() => linked.vaultStatus().pendingCount === 0, 'nothing waits any more')
      assert.equal((await creator.accountGet(WATCH)).rev, 1, 'only the last position is written')
    }
  )
}

test(
  'refused writes reach the account without a restart, when the other device comes online',
  { timeout: 180_000 },
  async (t) => {
    const app = await setup(t)
    const linked = await app.linked({ mnemonic: PHRASE })
    await send(linked.accountPut(WATCH, progress(5_000)))
    const creator = await app.creator()
    await linked.connectPeer(creator.peerKey)
    await until(async () => (await position(creator)) === 5_000, 'the watch entry is synced')
  }
)

test(
  'a refused write does not replace what another device wrote after it',
  { timeout: 180_000 },
  async (t) => {
    const app = await setup(t)
    const linked = await app.linked({ mnemonic: PHRASE })
    await send(linked.accountPut(WATCH, progress(5_000)))
    await send(linked.accountPut(FOLLOW, follow))
    await send(linked.accountPut('watch:deleted', progress(200)))
    await send(linked.accountPut(QUEUE, queue()))
    await new Promise((resolve) => setTimeout(resolve, 20))

    const creator = await app.creator()
    await creator.accountPut(WATCH, progress(300_000))
    await creator.accountPut('watch:deleted', progress(5_000))
    await creator.accountDelete('watch:deleted')
    await creator.accountPut(FOLLOW, follow)
    await creator.accountDelete(FOLLOW)
    await linked.connectPeer(creator.peerKey)

    // The queue shows that the refused writes were sent.
    await until(async () => await creator.accountGet(QUEUE), 'the queue is synced')
    await until(() => linked.vaultStatus().pendingCount === 0, 'nothing waits any more')
    assert.equal(await position(creator), 300_000, 'the newer position stays')
    assert.equal(await creator.accountGet(FOLLOW), null, 'the newer unfollow stays')
    assert.equal(await creator.accountGet('watch:deleted'), null, 'the deleted row stays deleted')
    assert.equal(await position(linked), 300_000)
  }
)

test(
  'an old account value does not undo a refused local change',
  { timeout: 180_000 },
  async (t) => {
    const app = await setup(t)
    const relay = 'ab'.repeat(32)
    const prefs = (relayThrough) => ({ privateRouting: false, relayThrough, bootstrap: [] })
    const creator = await app.creator()
    await creator.accountPut(FOLLOW, follow)
    await creator.accountPut('prefs:network', prefs([]))
    let linked = await app.linked({ mnemonic: PHRASE })
    await linked.connectPeer(creator.peerKey)
    await until(async () => await linked.accountGet('prefs:network'), 'the account is read')
    await app.stop(linked)
    await app.stop(creator)

    linked = await app.linked({ bootstrap: [] })
    // Control: the account's values apply to a device that changed nothing.
    const before = await linked.accountMergePlan({ networkPrefs: prefs([relay]) })
    assert.deepEqual(before.networkPrefs.apply?.relayThrough, [])
    assert.equal(before.discoverCreators.follow.length, 1)

    await send(linked.accountDelete(FOLLOW))
    await send(linked.accountPut('prefs:network', prefs([relay])))
    const plan = await linked.accountMergePlan({ networkPrefs: prefs([relay]) })
    assert.equal(plan.networkPrefs.apply, null, 'the new network setting stays')
    assert.deepEqual(plan.discoverCreators.follow, [], 'the unfollowed channel does not come back')
  }
)
