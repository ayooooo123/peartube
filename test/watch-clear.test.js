// "Clear watch history on all your devices", on two real devices of one account. The rules themselves have their cases
// in account-queue-rules.test.js.
import test, { after, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const VAULT_KEY = '7b'.repeat(32)
const YEAR = 365 * 24 * 3600_000
const FOLLOW = 'discover:youtube:UC832'
const follow = { source: 'youtube', id: 'UC832', name: 'Synth', url: 'https://youtube.com/@synth' }

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

async function until(fn, label, ms = 45_000) {
  const end = performance.now() + ms
  for (;;) {
    if (await fn()) return
    if (performance.now() > end) assert.fail(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function setup(t) {
  const testnet = await createTestnet(3)
  const nodes = new Set()
  t.after(async () => {
    await Promise.allSettled([...nodes].map((node) => node.close()))
    await testnet.destroy()
  })
  const start = (name) => {
    const storage = mkdtempSync(join(tmpdir(), `pt-clear-${name}-`))
    dirs.push(storage)
    return async (opts) => {
      const node = await createNode({ bootstrap: testnet.bootstrap, storage, ...opts })
      nodes.add(node)
      return node
    }
  }
  const creator = start('creator')
  const startLinked = start('linked')
  const linked = (opts) => startLinked({ join: true, ...opts })
  const stop = async (node) => {
    nodes.delete(node)
    await node.close()
  }
  return {
    creator: () => creator({ mnemonic: PHRASE }),
    linked,
    file: (name) => join(dirs.at(-1), name),
    stop,
    // A device started with `bootstrap: []` has no network. This starts it again with one.
    online: async (node, peer) => {
      await stop(node)
      const next = await linked()
      await next.connectPeer(peer.peerKey)
      return next
    }
  }
}

const write = (node, key, value) =>
  node.accountPut(key, value).catch((err) => assert.fail(`${key} must be kept: ${err.message}`))
const put = (node, id, updatedAt) =>
  write(node, `watch:${id}`, { id, positionMs: 1_000, durationMs: 9_000, updatedAt })
const clear = (node, at) => write(node, `watch-cleared:${at}`, { at })
const titles = async (node) => Object.keys((await node.accountState()).watchHistory).sort()
const same = async (node, expected) =>
  JSON.stringify(await titles(node)) === JSON.stringify(expected)
// What the device removes from its own list of `ids`, all last watched at the given times.
const removed = async (node, local) => {
  const watchHistory = Object.fromEntries(
    Object.entries(local).map(([id, updatedAt]) => [id, { id, positionMs: 1_000, updatedAt }])
  )
  return (await node.accountMergePlan({ watchHistory })).watchHistory.remove
}

for (const vault of [false, true]) {
  test(
    `a clear that waits keeps its time and what was watched after it, ${vault ? 'with' : 'without'} a vault`,
    { timeout: 180_000 },
    async (t) => {
      const app = await setup(t)
      const now = Date.now()
      const creator = await app.creator()
      await put(creator, 'other-old', now - 60_000)
      await creator.accountPut(FOLLOW, follow)
      await app.stop(creator)

      let linked = await app.linked({ mnemonic: PHRASE, bootstrap: [] })
      if (vault) linked.setupVault({ vmkHex: VAULT_KEY, rawKeyHex: 'cd'.repeat(32) })
      await put(linked, 'old', now - 50_000)
      const at = now - 40_000
      const reply = await clear(linked, at)
      assert.equal(reply.queued, true)
      assert.equal(reply.pendingCount, 1, 'the waiting watch row is gone, the clear waits')
      assert.equal((await put(linked, 'late', now - 45_000)).reason, 'cleared')
      await put(linked, 'new', now - 30_000)
      assert.equal((await clear(linked, at)).pendingCount, 2, 'the same clear again adds no row')
      await app.stop(linked)

      linked = await app.linked(vault ? { vaultKey: VAULT_KEY } : {})
      const state = await linked.accountState()
      assert.equal(state.watchClearedAt, at)
      assert.equal(state.watchClearWaiting, true)
      assert.deepEqual(await removed(linked, { old: now - 50_000, new: now - 30_000 }), ['old'])

      const back = await app.creator()
      await linked.connectPeer(back.peerKey)
      for (const node of [back, linked]) await until(() => same(node, ['new']), 'the clear is seen')
      await until(() => linked.vaultStatus().pendingCount === 0, 'nothing waits any more')
      await clear(linked, at)
      for (const node of [back, linked]) {
        const { watchClearedAt, watchClearWaiting, discoverCreators } = await node.accountState()
        assert.equal(watchClearedAt, at, 'the clear keeps its first time')
        assert.equal(watchClearWaiting, false)
        assert.equal(discoverCreators.length, 1, 'the follow stays')
      }
      assert.deepEqual(await titles(back), ['new'])
    }
  )
}

test(
  'a clear from a clock a year ahead leaves what another device watched after it',
  { timeout: 180_000 },
  async (t) => {
    const app = await setup(t)
    const now = Date.now()
    const creator = await app.creator()
    await put(creator, 'known', now - 60_000)
    await put(creator, 'known-ahead', now + YEAR - 1_000)
    await clear(creator, now + YEAR)

    // This device was offline: its row was watched after the clear, by the right clock.
    let linked = await app.linked({ mnemonic: PHRASE, bootstrap: [] })
    await put(linked, 'offline', now)
    linked = await app.online(linked, creator)
    await until(() => same(linked, ['offline']), 'only the row after the clear is left')
    const local = { known: now - 60_000, 'known-ahead': now + YEAR - 1_000, offline: now }
    assert.deepEqual(await removed(linked, local), ['known', 'known-ahead'])

    // Progress goes on with normal times, and stays the newest.
    const later = Date.now()
    await put(linked, 'offline', later)
    assert.equal((await linked.accountGet('watch:offline')).value.updatedAt, later)

    // The wrong date comes: the answer of this device does not change, also after a restart and a vault lock.
    linked.setupVault({ vmkHex: VAULT_KEY, rawKeyHex: 'cd'.repeat(32) })
    await app.stop(linked)
    await app.stop(creator)
    t.after(() => mock.timers.reset())
    mock.timers.enable({ apis: ['Date'], now: now + 2 * YEAR })
    const answer = app.file('watch-cleared.json')
    const text = readFileSync(answer, 'utf8')
    assert.ok(!text.includes(String(now - 60_000)), 'the file names no time of a watched row')
    for (let restart = 0; restart < 2; restart++) {
      const again = await app.linked({ vaultKey: VAULT_KEY, bootstrap: [] })
      assert.deepEqual(await titles(again), ['offline'])
      again.lockVault()
      again.unlockVault({ rawKeyHex: 'cd'.repeat(32) })
      assert.deepEqual(await titles(again), ['offline'])
      assert.deepEqual(await removed(again, local), ['known', 'known-ahead'])
      await app.stop(again)
    }
  }
)

test(
  'a device that first receives a clear after its wrong date hides rows for itself only',
  { timeout: 180_000 },
  async (t) => {
    const app = await setup(t)
    const now = Date.now()
    const creator = await app.creator()
    await put(creator, 'known', now - 60_000)
    await clear(creator, now + YEAR)
    await put(creator, 'after', now)
    assert.deepEqual(await titles(creator), ['after'])
    const before = await creator.accountGet('watch:after')

    t.after(() => mock.timers.reset())
    let linked = await app.linked({ mnemonic: PHRASE, bootstrap: [] })
    await linked.accountState()
    mock.timers.enable({ apis: ['Date'], now: now + 2 * YEAR })
    await put(linked, 'waiting-old', now)
    await linked.accountPut(FOLLOW, { ...follow, addedAt: now })
    await linked.accountPut('shelf:peer-1', { peer: 'peer-1', visitedAt: now })
    await linked.accountPut('music:state', { trackKey: 's', queueKeys: ['s'], updatedAt: now })
    await put(linked, 'waiting-new', now + 2 * YEAR)
    linked = await app.online(linked, creator)
    await until(() => same(linked, ['waiting-new']), 'the late device hides all up to the clear')
    await until(() => same(creator, ['after', 'waiting-new']), 'the other device keeps its rows')
    assert.deepEqual(await removed(linked, { after: now, known: now - 60_000 }), ['after', 'known'])
    await until(() => linked.vaultStatus().pendingCount === 0, 'nothing waits any more')
    const { raw } = await creator.accountState()
    for (const key of [FOLLOW, 'shelf:peer-1', 'music:state'])
      assert.ok(raw[key], `${key} waited too, and is sent`)
    assert.deepEqual(await creator.accountGet('watch:after'), before, 'nothing was sent for it')
  }
)

for (const [name, first, second] of [
  ['normal', YEAR, 0],
  ['again a year ahead', YEAR, YEAR + 1],
  ['normal, after one from a clock behind', -30_000, 0]
]) {
  test(
    `a second clear removes what the first one left: ${name}`,
    { timeout: 180_000 },
    async (t) => {
      const app = await setup(t)
      const now = Date.now()
      const creator = await app.creator()
      await put(creator, 'known', now - 60_000)
      await clear(creator, now + first)
      let linked = await app.linked({ mnemonic: PHRASE, bootstrap: [] })
      await put(linked, 'left', now - 20_000)
      linked = await app.online(linked, creator)
      for (const node of [creator, linked])
        await until(() => same(node, ['left']), 'the first clear left the row')

      await clear(creator, second ? now + second : Date.now())
      for (const node of [creator, linked]) await until(() => same(node, []), 'both are empty')
      assert.deepEqual(await removed(linked, { left: now - 20_000 }), ['left'])
      const after = Date.now() + 5
      await put(linked, 'after', after)
      for (const node of [creator, linked])
        await until(() => same(node, ['after']), 'the row stays')
    }
  )
}

test(
  'a clear with a right clock hides all on a new device, and on one that lost its answer file',
  { timeout: 180_000 },
  async (t) => {
    const app = await setup(t)
    const now = Date.now()
    const creator = await app.creator()
    for (let n = 0; n < 600; n++) await put(creator, `film-${n}`, now - 100_000 + n)
    await clear(creator, now)
    let linked = await app.linked({ mnemonic: PHRASE })
    await linked.connectPeer(creator.peerKey)
    const seesClear = async () => (await linked.accountState()).watchClearedAt === now
    await until(seesClear, 'the new device has the clear')
    assert.deepEqual(await titles(linked), [])
    const unknown = { 'film-1': now - 99_999, unknown: now - 200_000 }
    assert.deepEqual(await removed(linked, unknown), ['film-1', 'unknown'])

    for (const damage of [
      (file) => writeFileSync(file, '{"at":'),
      (file) => rmSync(file, { force: true })
    ]) {
      await app.stop(linked)
      damage(app.file('watch-cleared.json'))
      linked = await app.linked({ bootstrap: [] })
      assert.ok(await seesClear())
      assert.deepEqual(await titles(linked), [])
      assert.deepEqual(await removed(linked, unknown), ['film-1', 'unknown'])
    }
  }
)

test('many clears that wait stay one small row, with the known rows', async (t) => {
  const app = await setup(t)
  const now = Date.now()
  let linked = await app.linked({ mnemonic: PHRASE, bootstrap: [] })
  for (let n = 0; n < 20; n++) await put(linked, `film-${n}`, now - 1_000 + n)
  for (let n = 0; n < 50; n++) await clear(linked, now + n)
  assert.equal(linked.vaultStatus().pendingCount, 1)
  t.diagnostic(`${readFileSync(app.file('sealed-pending.ndjson')).length} bytes`)
  const creator = await app.creator()
  linked = await app.online(linked, creator)
  const clears = async () =>
    Object.entries((await creator.accountState()).raw).filter(([key]) =>
      key.startsWith('watch-cleared:')
    )
  await until(async () => (await clears()).length === 1, 'the clear is sent')
  assert.equal((await clears())[0][1].value.seen.length, 20)

  // Later clears in the account do not repeat the times.
  for (let n = 1; n <= 10; n++) await clear(creator, now + 100 + n)
  const sizes = (await clears()).map(([, { value }]) => value.seen.length)
  assert.equal(
    sizes.reduce((a, b) => a + b),
    20
  )
})
