import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { deriveIdentity } from '../src/mnemonic.js'
import { createAccountSync } from '../src/node/account.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

// Remove stores only after every test has run its own close hooks.
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-account-shutdown-test-'))
  dirs.push(dir)
  return dir
}

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const progress = (key, positionMs) => ({
  key,
  id: key,
  positionMs,
  durationMs: 600_000,
  updatedAt: 1_700_000_000_000 + positionMs
})

// Account keys whose encryption key read runs `ctx.beforeVersionRead` once. write() reads that key
// to derive the slot key after its queue wait and checks, just before it reads the current version.
function vaultKeys(ctx) {
  const keys = deriveIdentity(PHRASE)
  return Object.create(keys, {
    accountEncryptionKey: {
      get() {
        const fn = ctx.beforeVersionRead
        ctx.beforeVersionRead = null
        fn?.()
        return keys.accountEncryptionKey
      }
    }
  })
}

// Minimal node context around the real account subsystem. `duringOpen` runs inside the account
// open, after the account store is ready and before the swarm join.
function accountCtx(storage) {
  const lockFns = new Set()
  const unlockFns = new Set()
  const joins = []
  let locked = false
  const ctx = {
    opts: { storage },
    life: { closing: false, suspended: false },
    update() {},
    duringOpen: null,
    beforeVersionRead: null,
    joins,
    net: {
      connListeners: new Set(),
      peerConns: new Set(),
      swarmClosed: false,
      swarm: {
        join(topic) {
          assert.equal(ctx.net.swarmClosed, false, 'must not join a closed swarm')
          joins.push(topic)
          return { destroy: async () => {} }
        }
      },
      joinLanTopic() {},
      leaveLanTopic() {}
    },
    replication: { attachSecondaryStore() {}, detachSecondaryStore() {} },
    identity: {
      idVault: null,
      vaultMetadata: () => null,
      foundedKey() {
        const fn = ctx.duringOpen
        ctx.duringOpen = null
        fn?.()
        return ''
      },
      isGuest: () => false,
      isVaultConfigured: () => true,
      isVaultLocked: () => locked,
      vaultStatus: () => ({ pendingCount: 0 }),
      readSealedPending: () => [],
      clearSealedPending() {},
      sealPending() {
        throw new Error('unexpected sealPending')
      },
      onVaultLock: (fn) => lockFns.add(fn),
      onVaultUnlock: (fn) => unlockFns.add(fn),
      markAccountUsed: () => {}
    },
    // Same order as identity.lockVault(): listeners first, then the keys go.
    lock() {
      for (const fn of lockFns) fn()
      ctx.identity.idVault.zeroize()
      ctx.identity.idVault = null
      locked = true
    },
    unlock() {
      ctx.identity.idVault = vaultKeys(ctx)
      locked = false
      for (const fn of unlockFns) fn()
    }
  }
  ctx.identity.idVault = vaultKeys(ctx)
  ctx.channel = { primaryKey: ctx.identity.idVault.channelKey, createdHere: true }
  return ctx
}

test('a vault lock during a pending account open stops it before the swarm join', async (t) => {
  const ctx = accountCtx(tmp())
  ctx.duringOpen = () => ctx.lock()
  const account = await createAccountSync(ctx)
  t.after(() => account.close())
  assert.equal(ctx.duringOpen, null, 'the lock ran inside the open')
  assert.equal((await account.status()).open, false)
  assert.deepEqual(ctx.joins, [], 'no swarm join after the lock')

  // Positive control: the same harness joins once when nothing cancels the open.
  ctx.unlock()
  assert.equal((await account.status()).open, true)
  assert.equal(ctx.joins.length, 1)
})

test('node close during a pending account open stops it before the closed swarm', async () => {
  const ctx = accountCtx(tmp())
  // Node close without a vault lock: only the closing flag can cancel the open.
  ctx.duringOpen = () => {
    ctx.life.closing = true
    ctx.net.swarmClosed = true
  }
  const account = await createAccountSync(ctx)
  assert.equal(ctx.duringOpen, null, 'the close ran inside the open')
  assert.deepEqual(ctx.joins, [])
  await account.close()
  assert.equal((await account.status()).open, false)
})

test('lock or close during the version read rejects the write without changing state', async (t) => {
  const storage = tmp()
  const ctx = accountCtx(storage)
  const account = await createAccountSync(ctx)
  const key = 'imdb:tt0133093'
  const position = async (acc) => (await acc.state()).watchHistory[key]?.positionMs
  await account.put(`watch:${key}`, progress(key, 10_000))

  ctx.beforeVersionRead = () => ctx.lock()
  await assert.rejects(account.put(`watch:${key}`, progress(key, 20_000)), /locked/)
  assert.equal(ctx.beforeVersionRead, null, 'the lock ran before the version read')
  ctx.unlock()
  assert.equal(await position(account), 10_000)

  // Node close without a vault lock: the account Autobee closes while the write reads its version.
  let closing = null
  ctx.beforeVersionRead = () => {
    ctx.life.closing = true
    closing = account.close()
  }
  await assert.rejects(account.del(`watch:${key}`), /Node closing/)
  assert.ok(closing, 'the close ran before the version read')
  await closing

  const reopened = await createAccountSync(accountCtx(storage))
  t.after(() => reopened.close())
  assert.equal(await position(reopened), 10_000)
})

test('a device removal or claim under one account does not reach the account that replaces it', async (t) => {
  const ctx = accountCtx(tmp())
  const account = await createAccountSync(ctx)
  t.after(() => account.close())
  const keys = ctx.identity.idVault
  const other = deriveIdentity(
    'legal winner thank year wave sausage worth useful legal winner thank yellow'
  )
  const device = 'cd'.repeat(32)
  const settled = async (request) => {
    ctx.identity.idVault = other
    const reply = request().then(
      () => 'done',
      () => 'refused'
    )
    ctx.identity.idVault = keys
    return reply
  }
  const removal = await settled(() => account.revokeWriter(device))
  assert.equal(await account.isRevoked(device), false, 'the other account keeps its device')
  assert.equal(removal, 'refused')
  assert.equal(await settled(() => account.claimDevice('Phone')), 'refused')

  // Control: the same removal lands under its own account.
  await account.revokeWriter(device)
  assert.equal(await account.isRevoked(device), true)
})

test('two accounts keep queued watch progress apart through close and restart', async (t) => {
  const key = 'imdb:tt0133093'
  const onlyB = 'imdb:tt0234215'
  const a = { opts: { storage: tmp(), bootstrap: [] }, creds: { passphrase: 'account-a-pass' } }
  const b = { opts: { storage: tmp(), bootstrap: [] }, creds: { passphrase: 'account-b-pass' } }
  t.after(() => Promise.all([a.node?.close(), b.node?.close()]))
  for (const [acc, label] of [
    [a, 'A'],
    [b, 'B']
  ]) {
    acc.node = await createNode(acc.opts)
    await acc.node.setupVault({ kind: 'passphrase', ...acc.creds, iterations: 10_000, label })
    acc.node.lockVault()
  }
  assert.equal((await a.node.accountPut(`watch:${key}`, progress(key, 11_000))).queued, true)
  assert.equal((await b.node.accountPut(`watch:${key}`, progress(key, 22_000))).queued, true)

  await a.node.close()
  assert.equal(b.node.vaultStatus().pendingCount, 1, 'closing A leaves B queue alone')
  assert.equal((await b.node.accountPut(`watch:${onlyB}`, progress(onlyB, 33_000))).queued, true)
  await b.node.close()

  const keys = []
  for (const [acc, count] of [
    [a, 1],
    [b, 2]
  ]) {
    acc.node = await createNode(acc.opts)
    assert.equal(acc.node.vaultStatus().pendingCount, count)
    await acc.node.unlockVault(acc.creds)
    await until(() => acc.node.vaultStatus().pendingCount === 0, 15_000, 'pending drain')
    keys.push((await acc.node.accountSyncStatus()).accountKey)
  }
  assert.notEqual(keys[0], keys[1], 'two distinct accounts')
  const stateA = await a.node.accountState()
  const stateB = await b.node.accountState()
  assert.equal(stateA.watchHistory[key].positionMs, 11_000)
  assert.equal(stateA.watchHistory[onlyB], undefined, 'B progress never reaches A')
  assert.equal(stateB.watchHistory[key].positionMs, 22_000)
  assert.equal(stateB.watchHistory[onlyB].positionMs, 33_000)
})

test('lock or close after the serial wait rejects account writes and deletes', async (t) => {
  const key = 'imdb:tt0133093'
  const creds = { passphrase: 'serial-wait-pass' }
  const opts = { storage: tmp(), bootstrap: [] }
  let node = await createNode(opts)
  t.after(() => node.close())
  await node.setupVault({ kind: 'passphrase', ...creds, iterations: 10_000, label: 'Phone' })
  await node.accountPut(`watch:${key}`, progress(key, 10_000))
  const position = async () => (await node.accountState()).watchHistory[key]?.positionMs

  // Each call passes the entry checks and waits on the account queue when the lock or close lands.
  const put = node.accountPut(`watch:${key}`, progress(key, 20_000))
  node.lockVault()
  await assert.rejects(put, /locked/)
  await node.unlockVault(creds)
  assert.equal(await position(), 10_000)

  const del = node.accountDelete(`watch:${key}`)
  node.lockVault()
  await assert.rejects(del, /locked/)
  await node.unlockVault(creds)
  assert.equal(await position(), 10_000)

  const late = [
    node.accountPut(`watch:${key}`, progress(key, 30_000)),
    node.accountDelete(`watch:${key}`)
  ].map((p) => assert.rejects(p, /Node closing/))
  await Promise.all([node.close(), ...late])
  assert.equal(node.vaultStatus().pendingCount, 0, 'a rejected write is not queued')

  node = await createNode(opts)
  await node.unlockVault(creds)
  assert.equal(await position(), 10_000)
})

test('close after the serial wait rejects account writes on a node without a vault', async (t) => {
  const key = 'imdb:tt0133093'
  const opts = { storage: tmp(), bootstrap: [] }
  let node = await createNode(opts)
  t.after(() => node.close())
  assert.equal(node.vaultStatus().configured, false)
  await node.accountPut(`watch:${key}`, progress(key, 10_000))

  // close() does not lock an unconfigured vault, so the keys stay in RAM during shutdown.
  const late = [
    node.accountPut(`watch:${key}`, progress(key, 30_000)),
    node.accountDelete(`watch:${key}`)
  ].map((p) => assert.rejects(p, /Node closing/))
  await Promise.all([node.close(), ...late])

  node = await createNode(opts)
  assert.equal((await node.accountState()).watchHistory[key].positionMs, 10_000)
})
