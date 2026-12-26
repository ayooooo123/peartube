// Two connected devices of one account. A device that sends its old local copy must not replace what the other device
// wrote later, and an edit must not get lost.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const PHRASE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const HOUR = 3_600_000
const FOLLOW = 'discover:youtube:UC832'

async function until(fn, label) {
  const end = performance.now() + 45_000
  while (!(await fn())) {
    if (performance.now() > end) assert.fail(`timed out: ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

test('two connected devices that both write', { timeout: 180_000 }, async (t) => {
  const testnet = await createTestnet(3)
  const nodes = []
  const start = async (opts) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-stale-'))
    const node = await createNode({ bootstrap: testnet.bootstrap, storage, ...opts })
    nodes.push({ node, storage })
    return node
  }
  t.after(async () => {
    await Promise.allSettled(nodes.map(({ node }) => node.close()))
    await testnet.destroy()
    for (const { storage } of nodes) rmSync(storage, { recursive: true, force: true })
  })
  const a = await start({ mnemonic: PHRASE })
  const b = await start({ mnemonic: PHRASE, join: true })
  await b.connectPeer(a.peerKey)
  const now = Date.now()
  const film = (node, id, positionMs, updatedAt) =>
    node.accountPut(`watch:${id}`, { id, positionMs, durationMs: 600_000, updatedAt })
  const position = async (node, id) => (await node.accountGet(`watch:${id}`))?.value.positionMs
  const both = async (read, want, label) => {
    for (const node of [a, b]) await until(async () => (await read(node)) === want, label)
  }
  await until(async () => (await b.accountSyncStatus()).authenticatedPeers > 0, 'signed in')
  await film(b, 'first', 1, now)
  await until(async () => (await b.accountSyncStatus()).writable, 'b may write')
  await both((node) => position(node, 'first'), 1, 'the first entry is synced')

  await t.test('an old local copy does not replace a newer entry', async () => {
    await film(a, 'film', 5_000, now - HOUR)
    await both((node) => position(node, 'film'), 5_000, 'the entry is synced')
    const res = await film(b, 'film', 100, now - 2 * HOUR)
    assert.equal(await position(b, 'film'), 5_000)
    assert.equal(res.skipped, true)
    assert.equal(res.changed, false)
    assert.equal(res.reason, 'newer')
  })

  await t.test('a write made now on a clock that is behind counts', async () => {
    await film(a, 'ahead', 5_000, now + HOUR)
    await both((node) => position(node, 'ahead'), 5_000, 'the entry is synced')
    await film(b, 'ahead', 7_000, Date.now())
    await both((node) => position(node, 'ahead'), 7_000, 'the new position is synced')
  })

  await t.test('a new name counts when the follow keeps its time', async () => {
    const name = async (node) => (await node.accountGet(FOLLOW))?.value.name
    const rename = (node, to) =>
      node.accountPut(FOLLOW, { source: 'youtube', id: 'UC832', name: to, addedAt: now - HOUR })
    for (const [node, to] of [
      [a, 'One'],
      [b, 'Two'],
      [b, 'Three']
    ]) {
      await rename(node, to)
      await both(name, to, `the name ${to} is synced`)
    }
    const { rev } = await b.accountGet(FOLLOW)
    await rename(b, 'Three')
    assert.equal((await b.accountGet(FOLLOW)).rev, rev, 'the same entry is not written again')
  })

  await t.test('a delete stays when a copy with the same time comes after it', async () => {
    await film(a, 'gone', 5_000, now - HOUR)
    await both((node) => position(node, 'gone'), 5_000, 'the entry is synced')
    await a.accountDelete('watch:gone')
    await both((node) => position(node, 'gone'), undefined, 'the delete is synced')
    const { ts } = (await b.accountState()).tombstones['watch:gone']
    const res = await film(b, 'gone', 5_000, ts)
    assert.equal(res.reason, 'newer')
    // The next entry of the same device tells that the other one has seen everything before it.
    await film(b, 'after', 1, now)
    await both((node) => position(node, 'after'), 1, 'the next entry is synced')
    for (const node of [a, b]) assert.equal(await position(node, 'gone'), undefined)
  })

  for (const [order, first, second] of [
    ['older copy first', [a, 100, 2 * HOUR], [b, 5_000, HOUR]],
    ['newer copy first', [b, 5_000, HOUR], [a, 100, 2 * HOUR]]
  ]) {
    await t.test(`both devices send their old copies, ${order}`, async () => {
      for (const [node, positionMs, age] of [first, second]) {
        await film(node, order, positionMs, now - age)
        const rows = async (other) => Boolean(await other.accountGet(`watch:${order}`))
        await both(rows, true, 'the copy is synced')
      }
      await both((node) => position(node, order), 5_000, 'the newer copy is on both devices')
    })
  }
})
