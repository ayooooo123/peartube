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
  const nodes = [founder]
  t.after(async () => {
    for (const node of nodes.reverse()) await node.close()
    await testnet.destroy()
  })
  const link = async (alias) => {
    const node = await createNode({
      storage: tmp('linked'),
      bootstrap: testnet.bootstrap,
      tracker: (await founder.identity()).channel,
      masterSeed,
      join: true
    })
    nodes.push(node)
    const key = node.status().writer
    await founder.grantWriter(key, { role: 'owner', alias, indexer: true })
    await node.claimWithSeed(masterSeed, { alias })
    await until(() => node.channel.writable && node.channel.isIndexer, 'the link')
    const record = await until(
      async () => (await founder.accountGet(`device:${key}`))?.value,
      'the record of the linked device'
    )
    assert.match(record.accountWriterKey, /^[0-9a-f]{64}$/)
    return { node, key, record }
  }
  const { node: linked, key: linkedKey, record } = await link('Phone B')
  const founderKey = founder.status().writer
  return { founder, linked, founderKey, linkedKey, record, masterSeed, link }
}

const recordSlot = (masterSeed, key, kind = 'device') =>
  deriveAccountSlotKey(deriveIdentityFromSeed(masterSeed).accountEncryptionKey, `${kind}:${key}`)

// Deletes the account record of the linked device. That device is closed first, because it would save its record again.
async function deleteRecord({ founder, linked, linkedKey }) {
  await linked.close()
  await founder.accountDelete(`device:${linkedKey}`)
}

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

// Storage refuses the account's note about the removal while `fn` runs.
async function withFailingNote({ linkedKey, masterSeed }, fn) {
  const slot = recordSlot(masterSeed, linkedKey, 'removed')
  const { append } = Autobee.prototype
  Autobee.prototype.append = function (value, ...rest) {
    if (JSON.parse(b4a.toString(value)).slotKey === slot)
      return Promise.reject(new Error('no space left on device'))
    return append.call(this, value, ...rest)
  }
  try {
    return await fn()
  } finally {
    Autobee.prototype.append = append
  }
}

// The channel's list of writers cannot be read while `fn` runs.
async function withFailingWriterList({ founder }, fn) {
  const view = Object.getPrototypeOf(founder.channel.view)
  const { createReadStream } = view
  let failed = false
  view.createReadStream = function (range, ...rest) {
    if (this !== founder.channel.view || b4a.toString(range?.gte ?? b4a.alloc(0)) !== 'writer/')
      return createReadStream.call(this, range, ...rest)
    failed = true
    throw Object.assign(new Error('block not available'), { code: 'BLOCK_NOT_AVAILABLE' })
  }
  try {
    return await fn()
  } finally {
    view.createReadStream = createReadStream
    assert.equal(failed, true, 'the list was read')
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

test('a rename that cannot read the list of devices is refused and changes nothing', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linkedKey, record } = devices
  const message = await withFailingWriterList(devices, () =>
    refusal(founder.renameWriter(linkedKey, 'Old phone'))
  )
  assert.equal(message, 'Could not rename this device. Try again.')
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
})

test('a rename without a record and without a key is refused and writes nothing', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linked, linkedKey, record, masterSeed } = devices
  const slot = recordSlot(masterSeed, linkedKey)
  const { append } = Autobee.prototype
  const writes = []
  Autobee.prototype.append = function (value, ...rest) {
    const op = value ? JSON.parse(b4a.toString(value)) : {}
    if (op.type === 'grant' || op.slotKey === slot) writes.push(op.type)
    return append.call(this, value, ...rest)
  }
  let message
  try {
    message = await withChangedRecordRead(
      devices,
      () => null,
      () => refusal(founder.renameWriter(linkedKey, 'Old phone'))
    )
  } finally {
    Autobee.prototype.append = append
  }
  assert.deepEqual(writes, [], 'no write to the channel or the account')
  assert.equal(
    message,
    'This device has not finished linking. Open PearTube on it, then try again.'
  )
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  await assertAccountRefuses(linked, founder)
})

test('a rename that ends after another device removed the writer does not bring it back', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linked, linkedKey, link } = devices
  const { node: helper } = await link('Tablet')
  const position = await savePosition(founder, 500)
  await reads(helper, position, 500)
  await reads(linked, position, 500)
  assert.equal(await listedRole(helper, linkedKey), 'owner')

  let paused
  let resume
  const atPause = new Promise((resolve) => (paused = resolve))
  const resumed = new Promise((resolve) => (resume = resolve))
  // The renaming device has not received the record of the linked device yet.
  const pause = async () => {
    paused()
    await resumed
    return null
  }
  const message = await withChangedRecordRead(devices, pause, async () => {
    const renamed = refusal(helper.renameWriter(linkedKey, 'Old phone'))
    try {
      await atPause
      await founder.revokeWriter(linkedKey)
      await until(() => channelRemoved(helper, linkedKey), 'the removal on the renaming device')
    } finally {
      resume()
    }
    return renamed
  })

  // The helper writes this after the rename, so who reads it has applied what the rename wrote.
  const later = 'ab'.repeat(32)
  await helper.grantWriter(later, { role: 'writer', alias: 'Later' })
  for (const [name, node] of Object.entries({ founder, helper, linked })) {
    await until(
      () => node.channel.view.get(b4a.from(`writer/${later}`)),
      `the later write: ${name}`
    )
    assert.equal(await channelRemoved(node, linkedKey), true, `still removed on: ${name}`)
  }
  assert.match(message, /has not finished linking/)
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

test('a device record that failed to save is written after an account change, without a restart', async (t) => {
  const { nodes, linkedKey, heal } = await twoDevicesWithoutRecord(t)
  heal()
  await assertAccountAccepts(nodes.founder, nodes.linked)
  const saved = await poll(
    async () => (await deviceRecord(nodes.founder, linkedKey))?.accountWriterKey
  )
  assert.match(String(saved), /^[0-9a-f]{64}$/, 'the account key reached the other device')
})

test('a saved device record is not written again at the next start', async (t) => {
  const { nodes, linkedKey, heal, restart } = await twoDevicesWithoutRecord(t)
  heal()
  await restart('linked')
  const row = () => nodes.founder.accountGet(`device:${linkedKey}`)
  const saved = await poll(async () => (await row())?.rev)
  assert.ok(saved, 'the record arrived')
  await restart('linked')
  for (let i = 0; i < 3; i++) await assertAccountAccepts(nodes.linked, nodes.founder)
  assert.equal((await row()).rev, saved)
})

test('a device that the channel did not remove is not listed as removed', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linkedKey } = devices
  // The account can bring the record of a device before the channel brings its grant.
  const early = 'cd'.repeat(32)
  await founder.accountPut(`device:${early}`, {
    key: early,
    name: 'Tablet',
    accountWriterKey: early
  })
  assert.equal(await listedRole(founder, early), undefined)

  // A removal that lands while the list is made must not give the device a second row.
  const view = Object.getPrototypeOf(founder.channel.view)
  const { createReadStream } = view
  let removal
  view.createReadStream = function (range, ...rest) {
    if (removal || b4a.toString(range?.gte ?? b4a.alloc(0)) !== 'a/')
      return createReadStream.call(this, range, ...rest)
    removal = withFailingAccountRevoke(founder, () => founder.revokeWriter(linkedKey))
    const read = () => createReadStream.call(this, range, ...rest)
    return (async function* () {
      await removal
      yield* read()
    })()
  }
  let writers
  try {
    writers = (await founder.identity()).writers
  } finally {
    view.createReadStream = createReadStream
  }
  assert.ok((await removal)?.unfinished, 'the removal landed during the list')
  assert.equal(writers.filter((writer) => writer.key === linkedKey).length, 1)
  assert.equal(await listedRole(founder, linkedKey), 'removed')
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
})

test('a removal before the account claim arrived is finished only with the key of that device', async (t) => {
  const testnet = await createTestnet(3)
  const masterSeed = randomBytes(32).toString('hex')
  const storage = tmp('founder')
  const open = (dir, opts) =>
    createNode({ storage: dir, bootstrap: testnet.bootstrap, masterSeed, ...opts })
  let founder = await open(storage, { found: true })
  const { channel } = await founder.identity()
  const linked = await open(tmp('linked'), { tracker: channel, join: true })
  t.after(async () => {
    await linked.close()
    await founder.close()
    await testnet.destroy()
  })
  const linkedKey = linked.status().writer
  await founder.grantWriter(linkedKey, { role: 'owner', alias: 'Phone B', indexer: true })

  const reply = await founder.revokeWriter(linkedKey)
  assert.match(String(reply.unfinished), /may still change your account.*account key/i)
  assert.equal(await listedRole(founder, linkedKey), 'removed')

  // The claim that was on its way, and the device's record after it.
  await reads(linked, await savePosition(founder, 500), 500)
  await linked.accountClaimDevice('Phone B')
  const key = await poll(async () => (await deviceRecord(founder, linkedKey))?.accountWriterKey)
  assert.match(String(key), /^[0-9a-f]{64}$/, 'the record arrived')
  await assertAccountAccepts(linked, founder)

  await founder.close()
  founder = await open(storage)
  assert.equal(await listedRole(founder, linkedKey), 'removed', 'the removal is offered again')
  assert.deepEqual(await founder.revokeWriter(linkedKey), finished(linkedKey))
  assert.equal(await listedRole(founder, linkedKey), undefined)
  await assertAccountRefuses(linked, founder)
})

test('a removal that cannot be noted is refused before the channel removes the device', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linkedKey } = devices
  await deleteRecord(devices)
  const remove = () => refusal(founder.revokeWriter(linkedKey))
  for (const [what, fault] of [
    ['note', withFailingNote],
    ['device record', withFailingRecordRead],
    ['writer list', withFailingWriterList]
  ]) {
    assert.equal(await fault(devices, remove), 'Could not remove this device. Try again.', what)
    assert.equal(await channelRemoved(founder, linkedKey), false, what)
    assert.equal(await listedRole(founder, linkedKey), 'owner', what)
  }
  const reply = await founder.revokeWriter(linkedKey)
  assert.match(String(reply.unfinished), /account key/)
  assert.equal(await listedRole(founder, linkedKey), 'removed')
})

test('control: a removal with a known account key needs no note and no writer list', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linked, linkedKey } = devices
  const reply = await withFailingNote(devices, () =>
    withFailingWriterList(devices, () => founder.revokeWriter(linkedKey))
  )
  assert.deepEqual(reply, finished(linkedKey))
  await assertAccountRefuses(linked, founder)
})

test('a removal under a locked vault stays listed after a restart before the unlock', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linkedKey } = devices
  const storage = dirs.at(-2)
  await deleteRecord(devices)
  founder.setupVault({ passphrase: 'note-restart', iterations: 10_000 })
  founder.lockVault()
  const reply = await founder.revokeWriter(linkedKey)
  assert.match(String(reply.unfinished), /unlock/i)
  await founder.close()
  const reopened = await createNode({ storage, bootstrap: [] })
  t.after(() => reopened.close())
  assert.equal(reopened.vaultStatus().locked, true)
  assert.ok(reopened.vaultStatus().pendingCount > 0, 'the note waits on disk')
  reopened.unlockVault({ passphrase: 'note-restart' })
  assert.equal(
    await poll(() => listedRole(reopened, linkedKey)),
    'removed',
    'the note was written after the unlock'
  )
})

test('a device with a lower role than before still stays listed after its removal', async (t) => {
  const { nodes, linkedKey } = await twoDevicesWithoutRecord(t)
  await nodes.founder.grantWriter(linkedKey, { role: 'writer', alias: 'Phone B' })
  assert.equal(await listedRole(nodes.founder, linkedKey), 'writer')
  const reply = await nodes.founder.revokeWriter(linkedKey)
  await assertAccountAccepts(nodes.linked, nodes.founder)
  assert.match(String(reply.unfinished), /may still change your account.*account key/i)
  assert.equal(await listedRole(nodes.founder, linkedKey), 'removed')
})

test('a device that is linked again is no longer listed as removed', async (t) => {
  const devices = await twoDevices(t)
  const { founder, linkedKey } = devices
  await deleteRecord(devices)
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

// Records every `revoke` and `epoch` record that reaches a log, the channel's or the account's, while `fn` runs.
// `before` can refuse one, and `landed` runs after it was written.
async function withWatchedRemoval({ before, landed }, fn) {
  const ops = []
  const { append } = Autobee.prototype
  Autobee.prototype.append = async function (value, ...rest) {
    const op = JSON.parse(b4a.toString(value))
    if (op.type !== 'revoke' && op.type !== 'epoch') return append.call(this, value, ...rest)
    before?.(op)
    const res = await append.call(this, value, ...rest)
    ops.push(op)
    landed?.(op)
    return res
  }
  try {
    return { reply: await fn().catch((err) => ({ refused: err.message })), ops }
  } finally {
    Autobee.prototype.append = append
  }
}
const epochOf = async (node) => (await node.identity()).epoch
const NO_PASS = { rotateEpoch: false, epoch: undefined, epochKey: undefined, accessUri: undefined }
const passOf = ({ rotateEpoch, epoch, epochKey, accessUri }) => ({
  rotateEpoch,
  epoch,
  epochKey,
  accessUri
})

test('an account switch after the channel removal is reported, and a retry finishes both parts', async (t) => {
  const { founder, linked, linkedKey, masterSeed, record } = await twoDevices(t)
  await assertAccountAccepts(linked, founder)
  const before = await epochOf(founder)

  let switched
  const { reply, ops } = await withWatchedRemoval(
    { landed: () => (switched ??= founder.claimWithSeed(randomBytes(32).toString('hex'))) },
    () => founder.revokeWriter(linkedKey, { rotateEpoch: true })
  )
  await switched
  assert.equal(reply.refused, undefined, 'the removal landed, so the reply is not a refusal')
  assert.equal(reply.revoked, true)
  assert.match(reply.unfinished, /may still change your account.*subscriber pass was not changed/)
  assert.deepEqual(passOf(reply), NO_PASS)
  assert.deepEqual(
    ops.map((op) => [op.type, op.writer]),
    [['revoke', linkedKey]],
    "only A's channel removal was written"
  )
  assert.equal(await deviceRecord(founder, linkedKey), undefined)
  assert.equal(await founder.accountGet(`removed:${linkedKey}`), null)

  await founder.claimWithSeed(masterSeed)
  await assertAccountAccepts(linked, founder)
  assert.deepEqual(await deviceRecord(founder, linkedKey), record)
  const again = await founder.revokeWriter(linkedKey, { rotateEpoch: true })
  assert.equal(again.unfinished, undefined)
  assert.equal(again.rotateEpoch, true)
  assert.equal(again.epoch, before + 1)
  assert.equal(await epochOf(founder), before + 1, 'the epoch advanced once')
  await assertAccountRefuses(linked, founder)
})

test('a removal whose pass rotation failed ends the account access and names only the rotation', async (t) => {
  const { founder, linked, linkedKey } = await twoDevices(t)
  await assertAccountAccepts(linked, founder)
  const before = await epochOf(founder)
  const { reply } = await withWatchedRemoval(
    {
      before: (op) => {
        if (op.type === 'epoch') throw new Error('no space left on device')
      }
    },
    () => founder.revokeWriter(linkedKey, { rotateEpoch: true })
  )
  await assertAccountRefuses(linked, founder)
  assert.equal(reply.refused, undefined, 'the removal landed, so the reply is not a refusal')
  assert.match(reply.unfinished, /removed the device.*subscriber pass was not changed/)
  assert.doesNotMatch(reply.unfinished, /account/)
  assert.deepEqual(passOf(reply), NO_PASS)
  assert.equal(await epochOf(founder), before)
  assert.equal(await listedRole(founder, linkedKey), undefined)
})

test('a pass rotation is not reported as done when the current epoch cannot be read', async (t) => {
  const { founder, linkedKey } = await twoDevices(t)
  await founder.rotateEpoch()
  const before = await epochOf(founder)
  const view = Object.getPrototypeOf(founder.channel.view)
  const { get } = view
  let landed = false
  view.get = function (key, ...rest) {
    if (!landed || this !== founder.channel.view || b4a.toString(key) !== 'meta/epoch')
      return get.call(this, key, ...rest)
    return Promise.reject(
      Object.assign(new Error('block not available'), { code: 'BLOCK_NOT_AVAILABLE' })
    )
  }
  let reply
  try {
    ;({ reply } = await withWatchedRemoval({ landed: () => (landed = true) }, () =>
      founder.revokeWriter(linkedKey, { rotateEpoch: true })
    ))
  } finally {
    view.get = get
  }
  assert.equal(reply.revoked, true)
  assert.match(String(reply.unfinished), /^The channel removed the device, but the subscriber pass/)
  assert.deepEqual(passOf(reply), NO_PASS)
  assert.equal(await epochOf(founder), before)
})

test('control: a removal refused before its channel write throws and changes nothing', async (t) => {
  const { founder, linked, linkedKey } = await twoDevices(t)
  const before = await epochOf(founder)
  const { reply, ops } = await withWatchedRemoval(
    {
      before: () => {
        throw new Error('no space left on device')
      }
    },
    () => founder.revokeWriter(linkedKey, { rotateEpoch: true })
  )
  assert.deepEqual(reply, { refused: 'no space left on device' })
  assert.deepEqual(ops, [])
  assert.equal(await channelRemoved(founder, linkedKey), false)
  assert.equal(await listedRole(founder, linkedKey), 'owner')
  assert.equal(await epochOf(founder), before)
  await assertAccountAccepts(linked, founder)
})

test('guard: a channel opened after the unlock purges and rotates in one removal', async (t) => {
  const storage = tmp('deferred')
  const guest = await createNode({ storage, bootstrap: [], guest: true })
  guest.ensureVault()
  const { vmkHex } = guest.setupVault({ passphrase: 'deferred', iterations: 10_000 })
  await guest.close()
  const node = await createNode({ storage, bootstrap: [] })
  t.after(() => node.close())
  assert.equal(node.status().channelProblem, 'waits-for-vault-unlock')
  node.unlockVault({ vmkHex })
  await node.whenChannelReady()
  const writer = randomBytes(32).toString('hex')
  await node.grantWriter(writer, { role: 'writer' })
  const before = await epochOf(node)
  const { reply, ops } = await withWatchedRemoval({}, () =>
    node.revokeWriter(writer, { purgeEntries: true, rotateEpoch: true })
  )
  assert.equal(reply.purgeEntries, true)
  assert.equal(reply.rotateEpoch, true)
  assert.deepEqual(
    ops.map((op) => [op.type, op.purgeEntries, op.epoch]),
    [
      ['revoke', true, undefined],
      ['epoch', undefined, before + 1]
    ]
  )
  const identity = await node.identity()
  assert.equal(identity.epoch, before + 1)
  assert.equal(reply.epoch, identity.epoch)
  assert.equal(reply.epochKey, identity.epochKey)
  assert.equal(reply.accessUri, identity.accessUri)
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
