// One saved watch position must not make the app read the whole account again: the save is announced once, the settings
// sync reads its one record, and the status counts only the rows that changed.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import sodium from 'sodium-native'
import { createExternalStreaming } from '../src/external/manager.js'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const Hyperbee = createRequire(createRequire(import.meta.url).resolve('autobee'))('hyperbee2')

const PHRASE_A =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const CREDS = { passphrase: 'save-reads-pass' }

// Remove stores only after every test has run its own close hooks.
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
const tmp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-account-reads-test-'))
  dirs.push(dir)
  return dir
}

const watch = (key, positionMs) => ({
  key,
  id: key,
  positionMs,
  durationMs: 600_000,
  updatedAt: 1_700_000_000_000 + positionMs
})
const settings = (maxResolution, updatedAt) => ({ ranking: { maxResolution }, updatedAt })
const quiet = () => new Promise((resolve) => setTimeout(resolve, 400))

async function until(fn, label, ms = 45_000) {
  const end = Date.now() + ms
  for (;;) {
    if (await fn()) return
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

// Counts the account rows that streams return, and every record opened with the account key.
const reads = { rows: 0, decryptions: 0 }
const isRow = (item) => {
  const key = (item.left || item.right || item).key
  return b4a.toString(key.subarray(0, 2)) === 'a/'
}
// Runs `fn` once, when account records are about to be read.
let onRecordRead = null
function beforeRead(key) {
  const fn = onRecordRead
  if (!fn || !key || b4a.toString(key.subarray(0, 2)) !== 'a/') return
  onRecordRead = null
  fn()
}
for (const name of ['createReadStream', 'createDiffStream']) {
  const open = Hyperbee.prototype[name]
  Hyperbee.prototype[name] = function (...args) {
    beforeRead(args.at(-1)?.gte)
    const stream = open.apply(this, args)
    const push = stream.push
    stream.push = function (item) {
      if (item && isRow(item)) reads.rows++
      return push.call(this, item)
    }
    return stream
  }
}
const openBox = sodium.crypto_secretbox_open_easy
sodium.crypto_secretbox_open_easy = (...args) => {
  reads.decryptions++
  return openBox(...args)
}
const getRecord = Hyperbee.prototype.get
Hyperbee.prototype.get = function (key, ...args) {
  beforeRead(key)
  return getRecord.call(this, key, ...args)
}

async function openNode(t, opts = {}) {
  const node = await createNode({
    storage: tmp(),
    mnemonic: PHRASE_A,
    bootstrap: [],
    streamServer: false,
    ...opts
  })
  t.after(() => node.close())
  return node
}

function openExternal(t, getNode) {
  const external = createExternalStreaming({ storage: tmp(), getNode })
  t.after(() => external.close())
  return external
}
const resolution = (external) => external.getConfig().ranking.maxResolution

// The worklet around a node: `events` holds what the app receives.
function worklet(node) {
  const events = []
  const send = (msg) => events.push(msg.event)
  const methods = createNodeMethods({ current: async () => node, send, update() {} })
  node.onAccountChange(() => send({ event: 'account' }))
  return { events, methods }
}

test('a saved watch position is announced once and re-reads no other account row', async (t) => {
  const node = await openNode(t)
  const api = await openPeerApi({ node, storage: tmp(), listen: false })
  t.after(() => api.close())
  const { events, methods } = worklet(node)
  for (let i = 0; i < 30; i++)
    await methods.accountPut({ key: `watch:t${i}`, value: watch(`t${i}`, 1) })
  await methods.accountSyncStatus()
  await quiet()

  const statuses = []
  node.onAccountChange(() => statuses.push(methods.accountSyncStatus()))
  events.length = 0
  Object.assign(reads, { rows: 0, decryptions: 0 })
  await methods.accountPut({ key: 'watch:t3', value: watch('t3', 9_000) })
  await quiet()
  assert.deepEqual((await Promise.all(statuses)).at(-1).recordCount, 30)

  assert.deepEqual(events, ['account'], 'one save, one event')
  assert.ok(reads.rows <= 1, `read ${reads.rows} rows of 30 to announce one save`)
  assert.equal(reads.decryptions, 0, 'no record is opened to announce a save')
})

test('the event of a write comes when the new value can be read', async (t) => {
  const node = await openNode(t)
  const { events, methods } = worklet(node)
  const seen = []
  node.onAccountChange(() =>
    seen.push(node.accountGet('watch:t1').then((r) => r?.value.positionMs))
  )
  await methods.accountPut({ key: 'watch:t1', value: watch('t1', 1_000) })
  assert.deepEqual(await Promise.all(seen), [1_000])

  // Two quick writes: the last event shows the last value.
  await Promise.all([
    methods.accountPut({ key: 'watch:t1', value: watch('t1', 2_000) }),
    methods.accountPut({ key: 'watch:t2', value: watch('t2', 3_000) })
  ])
  const second = []
  node.onAccountChange(() => second.push(node.accountState()))
  await Promise.all([
    methods.accountPut({ key: 'watch:t1', value: watch('t1', 4_000) }),
    methods.accountPut({ key: 'watch:t2', value: watch('t2', 5_000) })
  ])
  await quiet()
  const last = (await Promise.all(second)).at(-1).watchHistory
  assert.deepEqual([last.t1.positionMs, last.t2.positionMs], [4_000, 5_000])

  events.length = 0
  await methods.accountDelete({ key: 'watch:t1' })
  await quiet()
  assert.deepEqual(events, ['account'], 'one delete, one event')
  assert.equal(await node.accountGet('watch:t1'), null)
})

test('a write that sends no change event of its own is still answered with one', async (t) => {
  const events = []
  const send = (msg) => events.push(msg.event)
  const still = {
    onAccountChange: () => () => {},
    accountPut: async () => ({}),
    accountDelete: async () => ({})
  }
  const idle = createNodeMethods({ current: async () => still, send, update() {} })
  await idle.accountPut({ key: 'watch:t1', value: watch('t1', 1) })
  await idle.accountDelete({ key: 'watch:t1' })
  assert.deepEqual(events, ['account', 'account'])

  const node = await openNode(t)
  const real = worklet(node)
  await assert.rejects(
    real.methods.accountPut({ key: '', value: {} }),
    /Invalid logical account key/
  )
  assert.deepEqual(real.events, [], 'a refused write announces nothing')
  node.setupVault({ ...CREDS, iterations: 10_000 })
  node.lockVault()
  await quiet()
  real.events.length = 0
  assert.equal(
    (await real.methods.accountPut({ key: 'watch:t1', value: watch('t1', 1) })).queued,
    true
  )
  assert.deepEqual(real.events, ['vault'], 'a queued write announces the vault')
})

test('the status count follows new rows, deletes, a lock and an unlock', async (t) => {
  const node = await openNode(t)
  const count = async () => (await node.accountSyncStatus()).recordCount
  assert.equal(await count(), 0)
  await node.accountPut('watch:t1', watch('t1', 1))
  await node.accountPut('watch:t2', watch('t2', 1))
  assert.equal(await count(), 2)
  await node.accountPut('watch:t2', watch('t2', 2))
  assert.equal(await count(), 2)
  // A deleted record keeps its row, so the deletion reaches the other devices.
  await node.accountDelete('watch:t1')
  assert.equal(await count(), 2)
  assert.deepEqual(await Promise.all([count(), count()]), [2, 2])
  onRecordRead = () => {
    throw new Error('a block is missing')
  }
  assert.equal(await count(), 0, 'a failed read')
  Object.assign(reads, { rows: 0 })
  assert.equal(await count(), 2)
  assert.equal(reads.rows, 2, 'a failed read is followed by a full one')

  node.setupVault({ ...CREDS, iterations: 10_000 })
  const during = count()
  node.lockVault()
  await during
  assert.equal(await count(), 0)
  node.unlockVault(CREDS)
  assert.equal(await count(), 2)
  await node.accountPut('watch:t3', watch('t3', 1))
  assert.equal(await count(), 3)
})

test('settings sync applies a newer record and ignores a missing or deleted one', async (t) => {
  const node = await openNode(t)
  const external = openExternal(t, () => node)
  const own = resolution(external)
  assert.equal(await external.syncFromAccount(), false, 'no record')
  assert.equal(resolution(external), own)

  // A key with spaces around it names the same record.
  await node.accountPut(' external:config ', settings('720p', Date.now() + 1_000))
  assert.equal(await external.syncFromAccount(), true)
  assert.equal(resolution(external), '720p')
  assert.equal(await external.syncFromAccount(), false, 'nothing new')

  await node.accountDelete('external:config')
  assert.equal(await external.syncFromAccount(), false, 'deleted record')
  assert.equal(resolution(external), '720p')
})

test('settings sync returns quietly for a locked vault and for a lock during its read', async (t) => {
  const node = await openNode(t)
  node.setupVault({ ...CREDS, iterations: 10_000 })
  await node.accountPut('external:config', settings('720p', Date.now() + 1_000))
  const external = openExternal(t, () => node)
  const own = resolution(external)

  onRecordRead = () => node.lockVault()
  assert.equal(await external.syncFromAccount(), false)
  assert.equal(onRecordRead, null, 'the lock came during the read')
  assert.equal(await external.syncFromAccount(), false)
  assert.equal(resolution(external), own)

  node.unlockVault(CREDS)
  assert.equal(await external.syncFromAccount(), true)
  assert.equal(resolution(external), '720p')
})

test('settings sync takes no settings from the account that was replaced during its read', async (t) => {
  const node = await openNode(t)
  await node.accountPut('external:config', settings('720p', Date.now() + 1_000))
  const external = openExternal(t, () => node)
  const own = resolution(external)

  let switched = null
  onRecordRead = () => {
    switched = node.claimWithMnemonic(PHRASE_B)
  }
  assert.equal(await external.syncFromAccount(), false)
  await switched
  assert.equal(resolution(external), own)
  assert.equal(await external.syncFromAccount(), false, 'the new account has no settings')
  assert.equal(resolution(external), own)
})

test(
  'a change from another device is announced once, applied and counted',
  { timeout: 120_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    t.after(() => testnet.destroy())
    const a = await openNode(t, { bootstrap: testnet.bootstrap })
    await a.accountPut('watch:a', watch('a', 1))
    const b = await openNode(t, { bootstrap: testnet.bootstrap, join: true })
    await b.connectPeer(a.peerKey)
    await until(async () => (await b.accountGet('watch:a')) !== null, "B reads A's record")

    // The first write also makes B a writer.
    const onB = worklet(b)
    await onB.methods.accountPut({ key: 'watch:b', value: watch('b', 1) })
    await until(async () => (await a.accountGet('watch:b')) !== null, "A reads B's record")
    await quiet()
    assert.deepEqual(onB.events, ['account'], 'the first write of a linked device')

    const external = openExternal(t, () => a)
    a.onAccountChange(() => external.syncFromAccount())
    const onA = worklet(a)
    onB.events.length = 0
    await onB.methods.accountPut({ key: 'watch:b', value: watch('b', 2_000) })
    await until(
      async () => (await a.accountGet('watch:b')).value.positionMs === 2_000,
      'the update'
    )
    await quiet()
    assert.deepEqual(onA.events, ['account'])
    assert.deepEqual(onB.events, ['account'])

    await b.accountPut('external:config', settings('720p', Date.now() + 1_000))
    await until(() => resolution(external) === '720p', "B's settings on A")

    // Both sides write at once, so one of them must reorder what it already counted.
    for (let i = 0; i < 5; i++) {
      await Promise.all([
        a.accountPut(`watch:a${i}`, watch(`a${i}`, 1)),
        b.accountPut(`watch:b${i}`, watch(`b${i}`, 1)),
        a.accountSyncStatus(),
        b.accountSyncStatus()
      ])
    }
    for (const node of [a, b]) {
      await until(async () => (await node.accountSyncStatus()).recordCount === 13, 'all 13 rows')
      assert.equal(Object.keys((await node.accountState()).watchHistory).length, 12)
    }
  }
)
