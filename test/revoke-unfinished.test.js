// A device removal has two parts: the channel and the account. When only the channel part landed, the person must
// learn it, and the next removal must finish the account part.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobee from 'autobee'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'

const dirs = []
const tmp = (label) => {
  const dir = mkdtempSync(join(tmpdir(), `peartube-revoke-unfinished-${label}-`))
  dirs.push(dir)
  return dir
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

async function until(fn, label) {
  const end = Date.now() + 45_000
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

// `founder` created the account and `linked` joined it. Both are owners of the channel and of the account.
async function twoDevices(t) {
  const testnet = await createTestnet(3)
  const masterSeed = randomBytes(32).toString('hex')
  const founder = await createNode({
    storage: tmp('founder'),
    bootstrap: testnet.bootstrap,
    masterSeed,
    found: true
  })
  const linked = await createNode({
    storage: tmp('linked'),
    bootstrap: testnet.bootstrap,
    tracker: (await founder.identity()).channel,
    masterSeed,
    join: true
  })
  t.after(async () => {
    await linked.close()
    await founder.close()
    await testnet.destroy()
  })
  const linkedKey = linked.status().writer
  await founder.grantWriter(linkedKey, { role: 'owner', alias: 'Phone B', indexer: true })
  await linked.claimWithSeed(masterSeed, { alias: 'Phone B' })
  await until(() => linked.channel.writable && linked.channel.isIndexer, 'the link')
  const record = await until(
    async () => (await founder.accountGet(`device:${linkedKey}`))?.value,
    'the record of the linked device'
  )
  assert.match(record.accountWriterKey, /^[0-9a-f]{64}$/)
  return { founder, linked, founderKey: founder.status().writer, linkedKey, record }
}

// Storage refuses the account's `revoke` record while `fn` runs. The channel's own `revoke` record still lands.
async function withFailingAccountRevoke(node, fn) {
  const { accountKey } = await node.accountSyncStatus()
  const { append } = Autobee.prototype
  Autobee.prototype.append = function (value, ...rest) {
    if (
      b4a.toString(this.key, 'hex') === accountKey &&
      JSON.parse(b4a.toString(value)).type === 'revoke'
    )
      return Promise.reject(new Error('no space left on device'))
    return append.call(this, value, ...rest)
  }
  try {
    return await fn()
  } finally {
    Autobee.prototype.append = append
  }
}

let nextTitle = 1
async function savePosition(node, positionMs) {
  const id = `imdb:tt09${String(nextTitle++).padStart(5, '0')}`
  await node.accountPut(`watch:${id}`, {
    key: id,
    id,
    positionMs,
    durationMs: 600_000,
    updatedAt: Date.now()
  })
  return `watch:${id}`
}

const reads = (node, key, positionMs) =>
  until(async () => (await node.accountGet(key))?.value.positionMs === positionMs, `${key}`)

async function assertAccountAccepts(writer, reader) {
  await reads(reader, await savePosition(writer, 1_000), 1_000)
}

async function assertAccountRefuses(removed, keeper) {
  // The keeper writes after the removal, so once the removed device reads this it applied the removal too.
  await reads(removed, await savePosition(keeper, 2_000), 2_000)
  await assert.rejects(
    () => savePosition(removed, 3_000),
    (err) => err.code === 'ACCOUNT_WRITE_REJECTED',
    'the account refuses a write of the removed device'
  )
}

const channelRemoved = async (node, key) =>
  Boolean(await node.channel.view.get(b4a.from(`revoked/${key}`)))
const listedRole = async (node, key) =>
  (await node.identity()).writers.find((writer) => writer.key === key)?.role
const finished = (writer) => ({
  revoked: true,
  writer,
  purgeEntries: false,
  rotateEpoch: false
})

test('control: a normal removal takes both parts and replies as before', async (t) => {
  const { founder, linked, linkedKey } = await twoDevices(t)
  await assertAccountAccepts(linked, founder)
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  assert.equal(await channelRemoved(founder, linkedKey), true)
  assert.equal(await listedRole(founder, linkedKey), undefined)
  assert.equal(await founder.accountGet(`device:${linkedKey}`), null)
  await assertAccountRefuses(linked, founder)
})

test('a removal whose account part failed says that it is not finished', async (t) => {
  const { founder, linked, linkedKey, record } = await twoDevices(t)
  const reply = await withFailingAccountRevoke(founder, () => founder.revokeWriter(linkedKey))
  assert.equal(await channelRemoved(founder, linkedKey), true)
  await assertAccountAccepts(linked, founder)

  const { unfinished, ...rest } = reply
  assert.deepEqual(rest, finished(linkedKey), 'the reply still says that the channel part landed')
  assert.match(String(unfinished), /may still change your account.*remove it again/i)
  assert.deepEqual(
    (await founder.accountGet(`device:${linkedKey}`))?.value,
    record,
    'the record with the account key stays for the next try'
  )
  assert.equal(await listedRole(founder, linkedKey), 'removed', 'the person can remove it again')
})

test('a second removal finishes the account part', async (t) => {
  const { founder, linked, linkedKey } = await twoDevices(t)
  await withFailingAccountRevoke(founder, () => founder.revokeWriter(linkedKey))
  const again = await founder.revokeWriter(linkedKey)
  await assertAccountRefuses(linked, founder)
  assert.deepEqual(again, finished(linkedKey))
  assert.equal(await listedRole(founder, linkedKey), undefined)
  // A double tap, or a client that sends the request again.
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
})

test('a linked device finishes a half-done removal of the founder', async (t) => {
  const { founder, linked, founderKey } = await twoDevices(t)
  const reply = await withFailingAccountRevoke(linked, () => linked.revokeWriter(founderKey))
  await assertAccountAccepts(founder, linked)
  assert.match(String(reply.unfinished), /may still change your account/)
  assert.equal(await listedRole(linked, founderKey), 'removed')
  assert.deepEqual(await linked.revokeWriter(founderKey), finished(founderKey))
  await assertAccountRefuses(founder, linked)
  assert.equal(await listedRole(linked, founderKey), undefined)
})

test('a removal under a locked vault is not finished until the vault opens', async (t) => {
  const { founder, linked, linkedKey } = await twoDevices(t)
  founder.setupVault({ passphrase: 'revoke-unfinished', iterations: 10_000 })
  founder.lockVault()
  const reply = await founder.revokeWriter(linkedKey)
  assert.equal(await channelRemoved(founder, linkedKey), true)
  founder.unlockVault({ passphrase: 'revoke-unfinished' })
  await assertAccountAccepts(linked, founder)

  const { unfinished, ...rest } = reply
  assert.deepEqual(rest, finished(linkedKey))
  assert.match(String(unfinished), /may still change your account.*unlock/i)
  assert.equal(await listedRole(founder, linkedKey), 'removed')
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(linked, founder)
})

test('a removal without a known account key is not finished', async (t) => {
  const { founder, linked, linkedKey, record } = await twoDevices(t)
  // A rename under a locked vault writes such a record: a name and no account key.
  await founder.accountPut(`device:${linkedKey}`, { key: linkedKey, name: 'Phone B' })
  const reply = await founder.revokeWriter(linkedKey)
  assert.equal(await channelRemoved(founder, linkedKey), true)
  await assertAccountAccepts(linked, founder)

  const { unfinished, ...rest } = reply
  assert.deepEqual(rest, finished(linkedKey))
  assert.match(String(unfinished), /may still change your account.*account key/i)
  assert.equal(await listedRole(founder, linkedKey), 'removed')

  await linked.accountPut(`device:${linkedKey}`, record)
  await until(
    async () => (await founder.accountGet(`device:${linkedKey}`))?.value.accountWriterKey,
    'the account key'
  )
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(linked, founder)
})
