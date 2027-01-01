import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createNode } from '../src/index.js'
import { createNodeMethods } from '../worklet/node-methods.js'

const A =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

async function account(t) {
  const storage = mkdtempSync(join(tmpdir(), 'pt-double-account-'))
  const node = await createNode({ storage, mnemonic: B, bootstrap: [] })
  t.after(async () => {
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  const methods = createNodeMethods({ current: async () => node, update: () => node.status() })
  const payload = { mnemonic: B, alias: 'Phone' }
  const claimTwice = () => Promise.all([methods.claimDevice(payload), methods.claimDevice(payload)])
  return { node, methods, claimTwice }
}

test('double switch back to B cannot carry a pending write from A into B', async (t) => {
  const { node, methods, claimTwice } = await account(t)
  await node.setupVault({ kind: 'passphrase', passphrase: 'switch test', iterations: 10_000 })
  const key = 'watch:clip'
  const saved = await node.accountPut(key, { positionMs: 7000, durationMs: 180_000 })
  const original = node.vaultStatus().sealPublicKey
  await node.claimWithMnemonic(A)
  const owner = node.vaultStatus().sealPublicKey
  assert.notEqual(owner, original)
  const record = { type: 'put', key, value: { positionMs: 42000, durationMs: 180_000 } }
  const refused = assert.rejects(
    node.accountPut(key, record.value),
    /Account changed during the write/
  )
  const [claims] = await Promise.all([claimTwice(), refused])
  for (const claim of claims) assert.equal(claim.claimed, true)
  assert.equal(node.vaultStatus().sealPublicKey, original)
  await assert.rejects(
    methods.vaultSealPending({ owner, record }),
    /Account changed since the write began/
  )
  assert.equal(node.vaultStatus().pendingCount, 0)
  const current = await node.accountGet(key)
  assert.equal(current.rev, saved.rev)
  assert.equal(current.value.positionMs, 7000)
})

test('double pairing start before opening the device list leaves just one invitation joined', async (t) => {
  const { node, methods } = await account(t)
  const before = [...node.swarm.topics()].length
  const payload = { mode: 'inviter', deviceName: 'Phone' }
  const invitations = await Promise.all([methods.pairStart(payload), methods.pairStart(payload)])
  for (const invitation of invitations) assert.equal(invitation.active, true)
  const current = await methods.pairStatus()
  // Start replaces the previous invitation; only the last returned code may remain live.
  assert.equal(current.sessionId, invitations[1].sessionId)
  assert.equal([...node.swarm.topics()].length, before + 1)
  const cancelled = await Promise.all([methods.pairCancel(), methods.pairCancel()])
  for (const result of cancelled) assert.equal(result.active, false)
  assert.equal((await methods.pairStatus()).active, false)
  assert.equal([...node.swarm.topics()].length, before)
})

test('double device claim before opening the writer list creates one private link', async (t) => {
  const { node, claimTwice } = await account(t)
  const [first, second] = await claimTwice()
  assert.equal(first.claimed, true)
  assert.deepEqual(second, first)
  const { writers } = await node.identity()
  assert.deepEqual(
    writers.map((w) => [w.key, w.alias]),
    [[first.writer, 'Phone']]
  )
  const { devices } = await node.accountState()
  assert.deepEqual(Object.keys(devices), [first.writer])
  const link = await node.accountGet(`device:${first.writer}`)
  assert.equal(link.rev, 1)
  assert.equal(link.value.accountWriterKey, link.writer)
})
