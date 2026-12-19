// Discover follows across a live account switch on one device. The list lives in the device's store folder
// (`discover.json`, or `discover.enc` under the device vault) and account sync only adds to it, so a switch
// A -> B -> A must show the same device list each time, and a change made under B must reach the list, the
// change event and the next open. Seeds are synthetic; no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import { openOrRecoverPeerApi, preserveDiscoverOwner } from '../worklet/helpers.js'

const ACCOUNT_A = 'a1'.repeat(32)
const ACCOUNT_B = 'b2'.repeat(32)
const X = { source: 'youtube', channelId: 'UCxxxxxxxxxxxxxxxxxxxxx1', name: 'Creator X' }
const Y = { source: 'youtube', channelId: 'UCyyyyyyyyyyyyyyyyyyyyy2', name: 'Creator Y' }
const follow = (c) => ({ ...c, url: `https://www.youtube.com/channel/${c.channelId}` })
const names = (api) =>
  api.state.discover
    .listCreators()
    .creators.map((c) => c.name)
    .sort()

// One app session: the worklet opens a node for the account, then the peer API on the same device folder.
// Every session also closes in `t.after`, so a failed assertion does not leave a node open.
async function openSession(t, storage, masterSeed, accountScopedDiscover = false) {
  if (accountScopedDiscover) preserveDiscoverOwner(storage)
  const node = await createNode({ storage, bootstrap: [], masterSeed, streamServer: false })
  let changes = 0
  const api = await openOrRecoverPeerApi({
    openPeerApi,
    node,
    storage,
    accountScopedDiscover,
    listen: false,
    onchange: () => {
      changes++
    }
  })
  let closing = null
  const close = () => {
    closing ??= api.close().finally(() => node.close())
    return closing
  }
  t.after(() => close().catch(() => {}))
  return { node, api, changes: () => changes, close }
}

test('Discover follows stay the device list across an A -> B -> A account switch', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-discover-switch-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))

  const a1 = await openSession(t, storage, ACCOUNT_A)
  await a1.api.state.discover.followCreator(follow(X))
  assert.deepEqual(names(a1.api), ['Creator X'])
  const channelA = a1.node.status().channel
  await a1.close()

  const b = await openSession(t, storage, ACCOUNT_B)
  assert.notEqual(b.node.status().channel, channelA, 'B must be a different account')
  assert.deepEqual(names(b.api), ['Creator X'], 'B opens with the device list')
  const before = b.changes()
  await b.api.state.discover.followCreator(follow(Y))
  assert.deepEqual(names(b.api), ['Creator X', 'Creator Y'])
  assert.ok(b.changes() > before, 'a follow under B must emit a change for the UI')
  await b.close()

  const a2 = await openSession(t, storage, ACCOUNT_A)
  assert.equal(a2.node.status().channel, channelA, 'back on account A')
  assert.deepEqual(names(a2.api), ['Creator X', 'Creator Y'], 'A sees the change made under B')
  await a2.close()
})

test('Mac Replace opens B without A’s follows; Import adds only the selected records', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-discover-mac-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const a = await openSession(t, storage, ACCOUNT_A, true)
  await a.api.state.discover.followCreator(follow(X))
  const [original] = a.api.state.discover.listCreators().creators
  await a.close()

  const b = await openSession(t, storage, ACCOUNT_B, true)
  assert.deepEqual(names(b.api), [], 'Replace must not open the previous account’s list')
  await b.api.state.discover.followCreator(follow(Y))
  await b.close()

  const back = await openSession(t, storage, ACCOUNT_A, true)
  assert.deepEqual(names(back.api), ['Creator X'], 'A still owns X and does not acquire Y')
  await back.close()

  const imported = await openSession(t, storage, ACCOUNT_B, true)
  assert.deepEqual(names(imported.api), ['Creator Y'])
  await imported.api.state.discover.followCreator(original)
  await imported.close()
  const restarted = await openSession(t, storage, ACCOUNT_B, true)
  assert.deepEqual(names(restarted.api), ['Creator X', 'Creator Y'])
})

test('a Mac upgrade straight into B reserves the old device list for A before replacing identity', async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'pt-discover-upgrade-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const legacy = await openSession(t, storage, ACCOUNT_A)
  await legacy.api.state.discover.followCreator(follow(X))
  await legacy.close()
  const b = await openSession(t, storage, ACCOUNT_B, true)
  assert.deepEqual(names(b.api), [])
  await b.api.state.discover.followCreator(follow(Y))
  await b.close()
  const restored = await openSession(t, storage, ACCOUNT_A, true)
  assert.deepEqual(names(restored.api), ['Creator X'])
})
