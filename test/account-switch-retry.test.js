// When the node refuses an account write, Android seals the same record into the pending queue
// (AppModel.pushAccountPut and pushAccountDelete call the worklet's vaultSealPending). After an account switch the
// vault seals for the new account, and its unlock would replay the old account's record into the new one. The retry
// names the seal key of the account that sent the write, and the worklet seals it only while that key is current.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const PHRASE_A =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const CREDS = { passphrase: 'switch-retry-pass' }
// The write updates the progress of one title and the delete removes the progress of the other.
const WATCHED = 'imdb:tt0832001'
const REMOVED = 'imdb:tt0832002'

// Remove stores only after every test has run its own close hooks.
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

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
const position = async (node, key) =>
  (await node.accountGet(`watch:${key}`))?.value.positionMs ?? null
// Settles at once: null when the call went through, else the message of its refusal.
const refusal = (call) =>
  call.then(
    () => null,
    (err) => err.message
  )

// The records that the app seals again when the node refuses its put and its delete.
const RETRIES = [
  { type: 'put', key: `watch:${WATCHED}`, value: progress(WATCHED, 42_000) },
  { type: 'del', key: `watch:${REMOVED}` }
]

// B founds the node behind a vault and saves 7,000 ms on both titles.
async function vaultNodeOfB(t) {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-switch-retry-test-'))
  dirs.push(storage)
  const app = {
    node: await createNode({ storage, mnemonic: PHRASE_B, found: true, bootstrap: [] }),
    // The worklet's IPC methods over the current node, as the app calls them.
    methods: createNodeMethods({ current: async () => app.node, send: () => {} }),
    // Starts the write and the delete together: both wait for the account store.
    writes: () =>
      Promise.all([
        refusal(app.node.accountPut(`watch:${WATCHED}`, progress(WATCHED, 42_000))),
        refusal(app.node.accountDelete(`watch:${REMOVED}`))
      ]),
    // The app's retry of both refused writes, each bound to `owner`.
    async retry(owner) {
      const out = []
      for (const record of RETRIES)
        out.push(await refusal(app.methods.vaultSealPending({ record, owner })))
      return out
    },
    // An app restart: the node starts locked from its folder. Returns the records that B's unlock can open.
    async restart() {
      await app.node.close()
      app.node = await createNode({ storage, bootstrap: [] })
      return app.node.unlockVault(CREDS).pending
    }
  }
  t.after(() => app.node.close())
  await app.node.setupVault({ kind: 'passphrase', ...CREDS, iterations: 10_000, label: 'Phone' })
  for (const key of [WATCHED, REMOVED])
    await app.node.accountPut(`watch:${key}`, progress(key, 7_000))
  return app
}

test('a delete that names another account is refused, and one that names this account lands', async (t) => {
  const app = await vaultNodeOfB(t)
  const ownerB = app.node.vaultStatus().sealPublicKey
  await app.node.claimWithMnemonic(PHRASE_A)
  const ownerA = app.node.vaultStatus().sealPublicKey
  await app.node.claimWithMnemonic(PHRASE_B)
  const key = `watch:${REMOVED}`
  assert.equal(
    await refusal(app.methods.accountDelete({ key, owner: ownerA })),
    'Account changed since the write began'
  )
  assert.equal(await position(app.node, REMOVED), 7_000, "A's delete does not remove B's progress")
  assert.equal(await refusal(app.methods.accountDelete({ key, owner: ownerB })), null)
  assert.equal(await position(app.node, REMOVED), null)
})

test('a write refused by an account switch is not sealed for the account that replaced it', async (t) => {
  const app = await vaultNodeOfB(t)
  await app.node.claimWithMnemonic(PHRASE_A)
  // The seal key that the app's vault status names while A is current.
  const owner = app.node.vaultStatus().sealPublicKey
  const writes = app.writes()
  await app.node.claimWithMnemonic(PHRASE_B)
  assert.notEqual(app.node.vaultStatus().sealPublicKey, owner, 'the vault now seals for B')
  assert.deepEqual((await writes).map(Boolean), [true, true], "the node refuses both of A's writes")

  const retries = await app.retry(owner)
  assert.deepEqual(await app.restart(), [], "B's unlocked queue holds none of A's records")
  assert.equal(await position(app.node, WATCHED), 7_000, "A's progress does not replace B's")
  assert.equal(await position(app.node, REMOVED), 7_000, "A's delete does not remove B's progress")
  assert.deepEqual(retries, Array(2).fill('Account changed since the write began'))
})

// Control: the same retries without the switch reach B's account, so the test above can see a replay.
test('a write refused under the same account is still sealed for it and replayed', async (t) => {
  const app = await vaultNodeOfB(t)
  const owner = app.node.vaultStatus().sealPublicKey
  const writes = app.writes()
  // A lock refuses both writes; the vault keeps B's seal key.
  app.node.lockVault()
  assert.deepEqual((await writes).map(Boolean), [true, true], 'the lock refuses both writes')

  assert.deepEqual(await app.retry(owner), [null, null], "B's retries are sealed")
  assert.equal((await app.restart()).length, 2, "B's unlock opens both retries")
  await until(() => app.node.vaultStatus().pendingCount === 0, 15_000, 'pending drain')
  assert.equal(await position(app.node, WATCHED), 42_000)
  assert.equal(await position(app.node, REMOVED), null)
})
