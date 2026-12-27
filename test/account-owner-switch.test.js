// A request that starts under one account must not read or write another account when the node's identity is replaced
// while the request waits for the account store.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import { PAIR } from '../spec/protocols.js'
import { openChannel } from '../src/control-channel.js'
import { createNode } from '../src/index.js'
import { createWriterChanges } from '../src/node/devices.js'
import { computePairRequestMac, derivePairKeys, parsePairInvite } from '../src/pairing.js'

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

const DEVICE = 'ab'.repeat(32)
const deviceRole = async (node, key = DEVICE) =>
  (await node.identity()).writers.find((writer) => writer.key === key)?.role
const channelRemoved = async (node) =>
  Boolean(await node.channel.view.get(b4a.from(`revoked/${DEVICE}`)))
const saveDeviceRecord = (node) =>
  node.accountPut(`device:${DEVICE}`, {
    key: DEVICE,
    name: 'Original',
    accountWriterKey: 'ac'.repeat(32)
  })

for (const [what, mapped, ask] of [
  ['removal of a device without a record', false, (node) => node.revokeWriter(DEVICE)],
  ['removal of a device with a record', true, (node) => node.revokeWriter(DEVICE)],
  ['rename', true, (node) => node.renameWriter(DEVICE, 'From A')],
  ['grant', true, (node) => node.grantWriter(DEVICE, { role: 'writer', alias: 'From A' })]
]) {
  test(`a ${what} asked under one account changes nothing in the account that replaces it`, async (t) => {
    const node = await nodeFoundedByB(t)
    await node.grantWriter(DEVICE, { role: 'owner', alias: 'Phone' })
    if (mapped) await saveDeviceRecord(node)
    await node.claimWithMnemonic(PHRASE_A)
    const asked = outcome(ask(node))
    // B replaces A before the turn of the call, and asks for a change of its own behind it.
    const replaced = node.claimWithMnemonic(PHRASE_B)
    const later = 'ef'.repeat(32)
    const next = outcome(node.grantWriter(later, { role: 'writer', alias: 'Later' }))
    await replaced
    const result = await asked
    assert.equal(await next, 'saved', 'the call behind it still runs')
    assert.equal(await deviceRole(node, later), 'writer')

    assert.equal(await deviceRole(node), 'owner', "B's device keeps its role")
    assert.equal(await channelRemoved(node), false)
    assert.equal(await node.accountGet(`removed:${DEVICE}`), null)
    const name = (await node.accountGet(`device:${DEVICE}`))?.value.name
    assert.equal(name, mapped ? 'Original' : undefined)
    assert.equal(result, 'refused')
  })
}

for (const [what, mapped, ask] of [
  ['removal after its note', false, (node) => node.revokeWriter(DEVICE)],
  ['removal that needs no note', true, (node) => node.revokeWriter(DEVICE)],
  ['grant', true, (node) => node.grantWriter(DEVICE, { role: 'writer', alias: 'Late' })]
]) {
  test(`a ${what} does not write to the channel once another account replaced its own`, async (t) => {
    const node = await nodeFoundedByB(t)
    await node.grantWriter(DEVICE, { role: 'owner', alias: 'Phone' })
    if (mapped) await saveDeviceRecord(node)
    // The channel write is checked against a snapshot first. The other account arrives during that check.
    const channelView = node.channel.view
    const view = Object.getPrototypeOf(channelView)
    const { snapshot } = view
    let replaced
    view.snapshot = function (...args) {
      if (!replaced && this === channelView) replaced = node.claimWithMnemonic(PHRASE_A)
      return snapshot.apply(this, args)
    }
    let result
    try {
      result = await outcome(ask(node))
    } finally {
      view.snapshot = snapshot
    }
    assert.ok(replaced, 'A replaced B before the channel write')
    await replaced
    assert.equal(await channelRemoved(node), false)
    await node.claimWithMnemonic(PHRASE_B)
    assert.equal(await deviceRole(node), 'owner', 'the device is still listed, so nothing is lost')
    const note = await node.accountGet(`removed:${DEVICE}`)
    assert.equal(Boolean(note), what === 'removal after its note')
    assert.equal(result, 'refused')
  })
}

test('a writer change does not start for another account, or for an account that is not known', async () => {
  const identity = {
    idVault: { ownerPublicKey: 'a' },
    isVaultConfigured: () => true,
    vaultMetadata: () => ({ ownerPublicKey: '' })
  }
  const { inWriterOrder } = createWriterChanges({ identity })
  const started = []
  const ask = (name) =>
    inWriterOrder(() => started.push(name)).then(
      () => 'done',
      (err) => err.message
    )
  const refusal = 'Could not add this device. Try again.'

  const changed = ask('changed')
  identity.idVault = { ownerPublicKey: 'b' }
  assert.equal(await changed, refusal)

  identity.idVault = null
  assert.equal(await ask('not known'), refusal)

  // Control: a refused change does not block the next one.
  identity.idVault = { ownerPublicKey: 'b' }
  assert.equal(await ask('same'), 'done')
  assert.deepEqual(started, ['same'])
})

for (const switched of [true, false]) {
  const name = switched
    ? 'a pairing approved under one account grants nothing once another account replaced it'
    : 'control: a pairing approved under one account grants the device'
  test(name, async (t) => {
    const testnet = await createTestnet(3)
    const open = (opts) => {
      const storage = mkdtempSync(join(tmpdir(), 'peartube-account-owner-test-'))
      dirs.push(storage)
      return createNode({ storage, bootstrap: testnet.bootstrap, ...opts })
    }
    const inviter = await open({ mnemonic: PHRASE_B, found: true })
    const candidate = await open({})
    t.after(async () => {
      await candidate.close()
      await inviter.close()
      await testnet.destroy()
    })
    const invite = parsePairInvite(inviter.pairStart({ deviceName: 'Inviter' }).uri)
    const conn = await candidate.connectPeer(inviter.peerKey)
    const texts = { refused: 'Refused', duplicate: 'Duplicate', timedOut: 'Timed out' }
    const control = await openChannel(conn, { spec: PAIR, label: 'DevicePair', ...texts }, 10_000)
    // This version joins with an empty writer key and claims its place itself. The grant is for a request that names
    // the key, so the test sends one.
    const nonceC = randomBytes(32)
    const mac = computePairRequestMac(derivePairKeys(invite.inviteSecret).inviteAuthKey, {
      sessionId: invite.sessionId,
      candidatePub: candidate.swarm.keyPair.publicKey,
      inviterPub: conn.remotePublicKey,
      nonceC,
      deviceName: 'Phone'
    })
    const request = {
      sessionId: invite.sessionId,
      nonceC,
      mac,
      deviceName: 'Phone',
      channelWriterKey: b4a.from(DEVICE, 'hex'),
      accountWriterKey: b4a.alloc(32)
    }
    control.call('request', request, 30_000).catch(() => {})
    const end = Date.now() + 30_000
    let pending
    while (!(pending = inviter.pairStatus().pendingRequest)) {
      assert.ok(Date.now() < end, 'the pairing request arrived')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(pending.channelWriterKey, DEVICE)
    const approved = inviter.pairApprove(pending.requestId)
    if (switched) await inviter.claimWithMnemonic(PHRASE_A)
    await approved
    if (switched) await inviter.claimWithMnemonic(PHRASE_B)
    assert.equal(await deviceRole(inviter), switched ? undefined : 'owner')
  })
}

for (const lockedFirst of [false, true]) {
  const when = lockedFirst ? 'under a locked vault' : 'before a lock'
  test(`control: a removal asked ${when} still runs after the same account is unlocked`, async (t) => {
    const node = await nodeFoundedByB(t)
    await node.grantWriter(DEVICE, { role: 'owner', alias: 'Phone' })
    const creds = { passphrase: 'same-account', iterations: 10_000 }
    node.setupVault(creds)
    if (lockedFirst) node.lockVault()
    const removal = node.revokeWriter(DEVICE)
    if (!lockedFirst) node.lockVault()
    node.unlockVault(creds)
    assert.equal((await removal).revoked, true)
    assert.equal(await channelRemoved(node), true)
    assert.equal(await deviceRole(node), 'removed')
  })
}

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
