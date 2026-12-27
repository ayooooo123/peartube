// A request that starts under one account must not read or write another account when the node's identity is replaced
// while the request waits for the account store.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import { createNode } from '../src/index.js'

const PHRASE_A =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const KEY = 'watch:imdb:tt0832001'
const PROGRESS = {
  key: 'imdb:tt0832001',
  id: 'imdb:tt0832001',
  positionMs: 42_000,
  durationMs: 600_000,
  updatedAt: 1_700_000_042_000
}

// Remove stores only after every test has run its own close hooks.
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// B founds the node, so B's account is writable on it and A's account has no writer here.
async function nodeFoundedByB(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-account-owner-test-'))
  dirs.push(dir)
  const node = await createNode({ storage: dir, mnemonic: PHRASE_B, found: true, bootstrap: [] })
  t.after(() => node.close())
  return node
}

const position = async (node) => (await node.accountGet(KEY))?.value.positionMs ?? null
// Settles at once, so a write that ends while the test replaces the identity is never an unhandled rejection.
const outcome = (write) =>
  write.then(
    () => 'saved',
    () => 'refused'
  )

test('watch progress put under one account does not land in the account that replaces it', async (t) => {
  const node = await nodeFoundedByB(t)
  await node.claimWithMnemonic(PHRASE_A)
  const put = outcome(node.accountPut(KEY, PROGRESS))
  // The put now waits for the account store; B replaces A before it writes.
  await node.claimWithMnemonic(PHRASE_B)
  assert.equal(await put, 'refused', "the put does not report A's progress as saved")
  assert.equal(await position(node), null, "B's account does not get A's progress")

  // Control: the same put under B lands, so the check above can see a write.
  await node.accountPut(KEY, PROGRESS)
  assert.equal(await position(node), PROGRESS.positionMs)
})

test('a read under one account does not answer with the account that replaces it', async (t) => {
  const node = await nodeFoundedByB(t)
  await node.accountPut(KEY, PROGRESS)
  const reads = [outcome(node.accountGet(KEY)), outcome(node.accountState())]
  await node.claimWithMnemonic(PHRASE_A)
  assert.deepEqual(await Promise.all(reads), ['refused', 'refused'])

  // Control: B reads its record once it is current again.
  await node.claimWithMnemonic(PHRASE_B)
  assert.equal(await position(node), PROGRESS.positionMs)
})

test('a device removal under one account leaves no note in the account that replaces it', async (t) => {
  const node = await nodeFoundedByB(t)
  const device = 'cd'.repeat(32)
  await node.grantWriter(device, { role: 'owner', alias: 'Phone' })
  await node.claimWithMnemonic(PHRASE_A)
  const view = Object.getPrototypeOf(node.channel.view)
  const { createReadStream } = view
  let switched
  view.createReadStream = function (range, ...rest) {
    if (!switched && b4a.toString(range?.gte ?? b4a.alloc(0)) === 'writer/')
      switched = node.claimWithMnemonic(PHRASE_B)
    return createReadStream.call(this, range, ...rest)
  }
  let removal
  try {
    removal = await outcome(node.revokeWriter(device))
  } finally {
    view.createReadStream = createReadStream
  }
  assert.ok(switched, 'B replaced A while the removal read the devices')
  await switched
  assert.equal(await node.accountGet(`removed:${device}`), null, "B's account gets no note")
  assert.equal(removal, 'refused')
})

test('a delete under one account does not remove the record of the account that replaces it', async (t) => {
  const node = await nodeFoundedByB(t)
  await node.accountPut(KEY, PROGRESS)
  await node.claimWithMnemonic(PHRASE_A)
  const del = outcome(node.accountDelete(KEY))
  await node.claimWithMnemonic(PHRASE_B)
  assert.equal(await del, 'refused', "the delete does not report A's delete as done")
  assert.equal(await position(node), PROGRESS.positionMs, "B's record stays")

  // Control: the same delete under B removes the record.
  await node.accountDelete(KEY)
  assert.equal(await position(node), null)
})
