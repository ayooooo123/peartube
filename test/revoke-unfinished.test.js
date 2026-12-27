// A device removal has two parts: the channel and the account. When only the channel part landed, the person must
// learn it, and the next removal must finish the account part. That needs the account key in the device's record, so
// a rename must never drop it.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobee from 'autobee'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { deriveAccountSlotKey } from '../src/account-apply.js'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'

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

// The first truthy value of `fn`, or undefined after 20 seconds, so that a missing value fails an assertion.
async function poll(fn) {
  for (const end = Date.now() + 20_000; Date.now() < end;) {
    const value = await fn()
    if (value) return value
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
  return { founder, linked, founderKey: founder.status().writer, linkedKey, record, masterSeed }
}

const recordSlot = (masterSeed, key) =>
  deriveAccountSlotKey(deriveIdentityFromSeed(masterSeed).accountEncryptionKey, `device:${key}`)

// Like twoDevices, but storage refuses every account record about the linked device until `heal()`.
async function twoDevicesWithoutRecord(t) {
  const testnet = await createTestnet(3)
  const masterSeed = randomBytes(32).toString('hex')
  const at = { founder: tmp('founder'), linked: tmp('linked') }
  const open = (storage, opts = {}) =>
    createNode({ storage, bootstrap: testnet.bootstrap, masterSeed, ...opts })
  const nodes = { founder: await open(at.founder, { found: true }) }
  const tracker = (await nodes.founder.identity()).channel
  nodes.linked = await open(at.linked, { tracker, join: true })
  const linkedKey = nodes.linked.status().writer
  const slot = recordSlot(masterSeed, linkedKey)
  const { append } = Autobee.prototype
  let refused = 0
  Autobee.prototype.append = function (value, ...rest) {
    if (JSON.parse(b4a.toString(value)).slotKey === slot) {
      refused++
      return Promise.reject(new Error('no space left on device'))
    }
    return append.call(this, value, ...rest)
  }
  const heal = () => {
    Autobee.prototype.append = append
  }
  t.after(async () => {
    heal()
    await nodes.linked.close()
    await nodes.founder.close()
    await testnet.destroy()
  })
  await nodes.founder.grantWriter(linkedKey, { role: 'owner', alias: 'Phone B', indexer: true })
  const claim = await nodes.linked.claimWithSeed(masterSeed, { alias: 'Phone B' })
  assert.equal(claim.claimed, true)
  assert.ok(refused > 0, 'storage refused the record')
  await assertAccountAccepts(nodes.linked, nodes.founder)
  const restart = async (name) => {
    await nodes[name].close()
    nodes[name] = await open(at[name], name === 'linked' ? { tracker } : {})
  }
  return { nodes, linkedKey, heal, restart }
}

// `change` replaces what the first read of the device's account record returns while `fn` runs.
async function withChangedRecordRead({ founder, linkedKey, masterSeed }, change, fn) {
  const slot = `a/${recordSlot(masterSeed, linkedKey)}`
  const view = Object.getPrototypeOf(founder.channel.view)
  const { get } = view
  let changed = false
  view.get = async function (key, ...rest) {
    const node = await get.call(this, key, ...rest)
    if (changed || b4a.toString(key) !== slot) return node
    changed = true
    return change(node)
  }
  try {
    return await fn()
  } finally {
    view.get = get
    assert.equal(changed, true, 'the record was read')
  }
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

// The first read of the device's account record fails while `fn` runs. Later reads work.
async function withFailingRecordRead({ founder, linkedKey, masterSeed }, fn) {
  const { accountEncryptionKey } = deriveIdentityFromSeed(masterSeed)
  const slot = `a/${deriveAccountSlotKey(accountEncryptionKey, `device:${linkedKey}`)}`
  const view = Object.getPrototypeOf(founder.channel.view)
  const { get } = view
  let failed = false
  view.get = function (key, ...rest) {
    if (failed || b4a.toString(key) !== slot) return get.call(this, key, ...rest)
    failed = true
    return Promise.reject(new Error('block not available'))
  }
  try {
    return await fn()
  } finally {
    view.get = get
    assert.equal(failed, true, 'the rename read the record')
  }
}

// The message of the error that `promise` rejects with, or '' when it resolves.
const refusal = (promise) =>
  promise.then(
    () => '',
    (err) => err.message
  )
const deviceRecord = async (node, key) => (await node.accountGet(`device:${key}`))?.value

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
  const { founder, linked, linkedKey, record } = await twoDevices(t)
  await assertAccountAccepts(linked, founder)
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  assert.equal(await channelRemoved(founder, linkedKey), true)
  assert.equal(await listedRole(founder, linkedKey), undefined)
  assert.deepEqual(await deviceRecord(founder, linkedKey), record, 'the record proves the end')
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
  // Older versions wrote such a record for a rename under a locked vault: a name and no account key.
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

test('control: a rename keeps the account key, and the renamed device can be removed', async (t) => {
  const { founder, linked, linkedKey, record } = await twoDevices(t)
  const reply = await founder.renameWriter(linkedKey, 'Old phone')
  assert.deepEqual(reply, { renamed: true, writer: linkedKey, alias: 'Old phone' })
  const renamed = await deviceRecord(founder, linkedKey)
  assert.equal(renamed.name, 'Old phone')
  assert.equal(renamed.accountWriterKey, record.accountWriterKey)
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(linked, founder)
})

test('a rename under a locked vault is refused and changes nothing', async (t) => {
  const { founder, linkedKey, record } = await twoDevices(t)
  founder.setupVault({ passphrase: 'rename-locked', iterations: 10_000 })
  founder.lockVault()
  const message = await refusal(founder.renameWriter(linkedKey, 'Old phone'))
  assert.equal(message, 'Unlock your account, then rename this device.')
  assert.equal(founder.vaultStatus().pendingCount, 0, 'nothing waits for the unlock')
  founder.unlockVault({ passphrase: 'rename-locked' })
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
})

test('a rename that cannot read the record is refused and changes nothing', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linkedKey, record } = devices
  const message = await withFailingRecordRead(devices, () =>
    refusal(founder.renameWriter(linkedKey, 'Old phone'))
  )
  assert.equal(message, 'Could not rename this device. Try again.')
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
})

test('a device can be removed after a rename under a locked vault', async (t) => {
  const { founder, linked, linkedKey } = await twoDevices(t)
  founder.setupVault({ passphrase: 'rename-locked', iterations: 10_000 })
  founder.lockVault()
  await refusal(founder.renameWriter(linkedKey, 'Old phone'))
  founder.unlockVault({ passphrase: 'rename-locked' })
  await until(() => founder.vaultStatus().pendingCount === 0, 'the queued account writes')
  await founder.revokeWriter(linkedKey)
  await assertAccountRefuses(linked, founder)
})

test('a device can be removed after a rename that could not read its record', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linked, linkedKey } = devices
  await withFailingRecordRead(devices, () => refusal(founder.renameWriter(linkedKey, 'Old phone')))
  await founder.revokeWriter(linkedKey)
  await assertAccountRefuses(linked, founder)
})

test('a rename is refused when the vault locks during the read', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linked, linkedKey, record } = devices
  founder.setupVault({ passphrase: 'rename-race', iterations: 10_000 })
  const lock = (node) => {
    founder.lockVault()
    return node
  }
  const message = await withChangedRecordRead(devices, lock, () =>
    refusal(founder.renameWriter(linkedKey, 'Old phone'))
  )
  assert.equal(message, 'Unlock your account, then rename this device.')
  assert.equal(founder.vaultStatus().pendingCount, 0, 'nothing waits for the unlock')
  founder.unlockVault({ passphrase: 'rename-race' })
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(linked, founder)
})

test('a rename is refused when the record cannot be decrypted', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linkedKey, record } = devices
  const damage = (node) => {
    const rec = JSON.parse(b4a.toString(node.value))
    return { ...node, value: b4a.from(JSON.stringify({ ...rec, ct: '00'.repeat(32) })) }
  }
  const message = await withChangedRecordRead(devices, damage, () =>
    refusal(founder.renameWriter(linkedKey, 'Old phone'))
  )
  assert.equal(message, 'Could not rename this device. Try again.')
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
})

test('a rename without a record changes the channel name, and a late record keeps its key', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linked, linkedKey, record } = devices
  const reply = await withChangedRecordRead(
    devices,
    () => null,
    () => founder.renameWriter(linkedKey, 'Old phone')
  )
  assert.deepEqual(reply, { renamed: true, writer: linkedKey, alias: 'Old phone' })
  const { value } = await founder.channel.view.get(b4a.from(`writer/${linkedKey}`))
  const row = JSON.parse(b4a.toString(value))
  assert.equal(row.alias, 'Old phone')
  assert.equal(row.role, 'owner')
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(linked, founder)
})

test('a device record that failed to save is written after a restart', async (t) => {
  const { nodes, linkedKey, heal, restart } = await twoDevicesWithoutRecord(t)
  assert.equal(await deviceRecord(nodes.founder, linkedKey), undefined)
  heal()
  await restart('linked')
  const saved = await poll(
    async () => (await deviceRecord(nodes.founder, linkedKey))?.accountWriterKey
  )
  assert.match(String(saved), /^[0-9a-f]{64}$/, 'the account key reached the other device')
  assert.deepEqual(await nodes.founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(nodes.linked, nodes.founder)
})

test('a removed device without a record stays listed until its access ends', async (t) => {
  const { nodes, linkedKey, heal, restart } = await twoDevicesWithoutRecord(t)
  const reply = await nodes.founder.revokeWriter(linkedKey)
  assert.match(String(reply.unfinished), /may still change your account.*account key/i)
  assert.equal(await listedRole(nodes.founder, linkedKey), 'removed')
  await restart('founder')
  assert.equal(await listedRole(nodes.founder, linkedKey), 'removed', 'also after a restart')
  await assertAccountAccepts(nodes.linked, nodes.founder)
  heal()
  await restart('linked')
  const saved = await poll(
    async () => (await deviceRecord(nodes.founder, linkedKey))?.accountWriterKey
  )
  assert.match(String(saved), /^[0-9a-f]{64}$/, 'the account key reached the other device')
  assert.deepEqual(await nodes.founder.revokeWriter(linkedKey), finished(linkedKey))
  assert.equal(await listedRole(nodes.founder, linkedKey), undefined)
  await assertAccountRefuses(nodes.linked, nodes.founder)
})

test('a finished removal stays finished after a restart, also without its record', async (t) => {
  const { founder, linked, linkedKey, masterSeed } = await twoDevices(t)
  const storage = dirs.at(-2)
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(linked, founder)
  await founder.close()
  const reopened = await createNode({ storage, bootstrap: [], masterSeed })
  t.after(() => reopened.close())
  assert.deepEqual(await reopened.revokeWriter(linkedKey), finished(linkedKey))
  assert.equal(await listedRole(reopened, linkedKey), undefined)
  // Older versions deleted the record at the end of a removal.
  await reopened.accountDelete(`device:${linkedKey}`)
  assert.equal(await listedRole(reopened, linkedKey), undefined)
  assert.deepEqual(await reopened.revokeWriter(linkedKey), finished(linkedKey))
  assert.equal(await listedRole(reopened, linkedKey), undefined)
})

test('a device that is linked again is no longer listed as removed', async (t) => {
  const { founder, linkedKey } = await twoDevices(t)
  await founder.accountDelete(`device:${linkedKey}`)
  const reply = await founder.revokeWriter(linkedKey)
  assert.match(String(reply.unfinished), /account key/)
  assert.equal(await listedRole(founder, linkedKey), 'removed')
  await founder.grantWriter(linkedKey, { role: 'owner', alias: 'Phone B', indexer: true })
  const rows = (await founder.identity()).writers.filter((writer) => writer.key === linkedKey)
  assert.deepEqual(
    rows.map((row) => row.role),
    ['owner']
  )
})

test('a failed read of the account does not look like an empty device list', async (t) => {
  const { founder, linkedKey } = await twoDevices(t)
  assert.equal((await founder.identity()).devicesProblem, undefined)
  await withFailingAccountRevoke(founder, () => founder.revokeWriter(linkedKey))
  const view = Object.getPrototypeOf(founder.channel.view)
  const { createReadStream } = view
  view.createReadStream = function (range, ...rest) {
    if (range && b4a.toString(range.gte ?? b4a.alloc(0)) === 'a/')
      throw new Error('block not available')
    return createReadStream.call(this, range, ...rest)
  }
  try {
    assert.match(String((await founder.identity()).devicesProblem), /could not be read/)
  } finally {
    view.createReadStream = createReadStream
  }
  assert.equal((await founder.identity()).devicesProblem, undefined)
  assert.equal(await listedRole(founder, linkedKey), 'removed')
})

test('an account that locks during a read is not read as an empty account', async (t) => {
  const { founder } = await twoDevices(t)
  founder.setupVault({ passphrase: 'state-race', iterations: 10_000 })
  const view = Object.getPrototypeOf(founder.channel.view)
  const { createReadStream } = view
  let locked = false
  view.createReadStream = function (range, ...rest) {
    const rows = createReadStream.call(this, range, ...rest)
    if (locked || b4a.toString(range?.gte ?? b4a.alloc(0)) !== 'a/') return rows
    locked = true
    return (async function* () {
      const all = []
      for await (const row of rows) all.push(row)
      founder.lockVault()
      yield* all
    })()
  }
  let result
  try {
    result = await founder.accountState().then(
      (state) => `devices: ${Object.keys(state.devices).length}`,
      () => 'refused'
    )
  } finally {
    view.createReadStream = createReadStream
  }
  assert.equal(locked, true, 'the account was read')
  assert.equal(result, 'refused')
})
