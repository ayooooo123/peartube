// Watch progress that one identity queues while its vault is locked must stay queued for that identity when another
// identity on the same node flushes the queue, and must reach the first identity's account once it returns.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIdentity } from '../src/node/identity.js'
import { createAccountFlush } from '../src/node/account-flush.js'

const PHRASE_A =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const PASSPHRASE = 'account-queue-owner-test'

const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// The real identity and sealed queue drive the real flush. Only the account store is synthetic: `put` records the
// account that is current for each write, and every read of the queue is counted.
function flusher(identity) {
  const writes = []
  const counter = { reads: 0 }
  const ctx = {
    update() {},
    identity: {
      get idVault() {
        return identity.idVault
      },
      vaultStatus: () => identity.vaultStatus(),
      sealedPendingRevision: () => identity.sealedPendingRevision(),
      readSealedPending: () => {
        counter.reads++
        return identity.readSealedPending()
      },
      clearSealedPending: (lines) => identity.clearSealedPending(lines)
    }
  }
  const flush = createAccountFlush(ctx, {
    canFlush: () => true,
    put: async (key, value) =>
      writes.push({ account: identity.idVault.accountKey, key, positionMs: value.positionMs }),
    del: async () => assert.fail('no queued delete')
  })
  return { flush, writes, counter }
}

test("another identity's flush keeps A's locked progress, and A writes it once after a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-account-queue-test-'))
  dirs.push(dir)
  const node = createIdentity({ storage: dir, mnemonic: PHRASE_A })
  node.setupVault({ passphrase: PASSPHRASE, iterations: 10_000 })
  const accountA = node.idVault.accountKey
  node.lockVault()
  node.sealPending({
    type: 'watchProgress',
    key: 'imdb:tt0832001',
    id: 'imdb:tt0832001',
    positionMs: 42_000,
    durationMs: 600_000
  })
  // Control: a malformed line in the same queue is still removed, so B's flush does read the queue.
  appendFileSync(join(dir, 'sealed-pending.ndjson'), 'not-a-sealed-line\n', { mode: 0o600 })
  assert.equal(node.vaultStatus().pendingCount, 2)

  node.unlockVault({ passphrase: PASSPHRASE })
  node.switchMnemonic(PHRASE_B)
  const underB = flusher(node)
  await underB.flush.scheduleFlush()
  await underB.flush.scheduleFlush()
  assert.deepEqual(underB.writes, [], "B writes nothing from A's queue")
  assert.equal(node.vaultStatus().pendingCount, 1, "A's sealed item stays in the queue")
  assert.equal(underB.counter.reads, 1, 'B reads the unchanged queue once, not on every flush')

  node.switchMnemonic(PHRASE_A)
  node.lockVault()
  const restarted = createIdentity({ storage: dir })
  restarted.unlockVault({ passphrase: PASSPHRASE })
  assert.equal(restarted.idVault.accountKey, accountA)
  const underA = flusher(restarted)
  await underA.flush.scheduleFlush()
  await underA.flush.scheduleFlush()
  assert.deepEqual(
    underA.writes,
    [{ account: accountA, key: 'watch:imdb:tt0832001', positionMs: 42_000 }],
    'A writes its queued progress exactly once'
  )
  assert.equal(restarted.vaultStatus().pendingCount, 0)
})

test('progress that B queues after it skips foreign lines is read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-account-queue-test-'))
  dirs.push(dir)
  const node = createIdentity({ storage: dir, mnemonic: PHRASE_A })
  node.setupVault({ passphrase: PASSPHRASE, iterations: 10_000 })
  node.lockVault()
  node.sealPending({ type: 'watchProgress', key: 'imdb:tt0832001', positionMs: 42_000 })
  node.unlockVault({ passphrase: PASSPHRASE })
  node.switchMnemonic(PHRASE_B)
  const accountB = node.idVault.accountKey
  const underB = flusher(node)
  await underB.flush.scheduleFlush()
  assert.equal(underB.counter.reads, 1)

  node.sealPending({ type: 'watchProgress', key: 'imdb:tt0832002', positionMs: 7_000 })
  await underB.flush.scheduleFlush()
  assert.deepEqual(
    underB.writes,
    [{ account: accountB, key: 'watch:imdb:tt0832002', positionMs: 7_000 }],
    'B writes the progress that it queued'
  )
  assert.equal(node.vaultStatus().pendingCount, 1, "A's sealed item stays")
})

test('a queue that changes to the same size is read again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-account-queue-test-'))
  dirs.push(dir)
  const node = createIdentity({ storage: dir, mnemonic: PHRASE_A })
  node.setupVault({ passphrase: PASSPHRASE, iterations: 10_000 })
  node.lockVault()
  node.sealPending({ type: 'watchProgress', key: 'imdb:tt0832001', positionMs: 42_000 })
  node.unlockVault({ passphrase: PASSPHRASE })
  node.switchMnemonic(PHRASE_B)
  const accountB = node.idVault.accountKey
  const underB = flusher(node)
  await underB.flush.scheduleFlush()
  assert.equal(underB.counter.reads, 1)
  assert.equal(node.vaultStatus().pendingCount, 1, "B keeps A's sealed item")

  // The queue changes but keeps one line: A's item goes, and B queues its own.
  node.clearSealedPending()
  node.sealPending({ type: 'watchProgress', key: 'imdb:tt0832002', positionMs: 7_000 })
  assert.equal(node.vaultStatus().pendingCount, 1)
  await underB.flush.scheduleFlush()
  assert.deepEqual(
    underB.writes,
    [{ account: accountB, key: 'watch:imdb:tt0832002', positionMs: 7_000 }],
    'B writes the progress that it queued'
  )
  assert.equal(node.vaultStatus().pendingCount, 0)
})
