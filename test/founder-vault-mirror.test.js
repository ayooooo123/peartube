import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Corestore from 'corestore'
import { createNode } from '../src/index.js'
import { createHiverelaySeeder } from '../src/hiverelay.js'
import { createMirrorHost } from '../src/mirror.js'
import { generateMnemonic } from '../src/mnemonic.js'
// A namespace import: the base of this PR has no `decideChannelFounder`, and its other rows must still load there.
import * as founder from '../src/node/founder.js'
import { createIdentity } from '../src/node/identity.js'
import { readJsonState, writeJsonState } from '../src/state-file.js'

const vmkHex = 'ab'.repeat(32)
const creds = { vmkHex, rawKeyHex: vmkHex }

function folder(t) {
  const storage = mkdtempSync(join(tmpdir(), 'pt-unlock-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  return storage
}

function saved(storage) {
  return readJsonState(join(storage, 'identity.json')) ?? {}
}

test('a tracker referrer survives loss of the genesis core and vetoes a stale Create', async (t) => {
  for (const legacy of [true, false]) {
    const storage = folder(t)
    const identity = createIdentity({ storage, mnemonic: generateMnemonic(12), found: true })
    const key = identity.idVault.channelKey
    assert.equal(saved(storage).newChannel, key, 'Create saves the mark of its new channel')
    assert.equal(identity.newChannelKey(), key)
    const store = new Corestore(join(storage, 'corestore'))
    try {
      await store.ready()
      const current = store.namespace(`channel:${key}`)
      const writer = (legacy ? store.namespace('tracker') : current).get({ name: 'local' })
      await writer.ready()
      await writer.setUserData('referrer', Buffer.from(key, 'hex'))
      await writer.close()
      const ctx = { identity, storage: { store } }
      const decision = await founder.decideChannelFounder(ctx, key, false)
      const local = current.get({ name: 'local' })
      await local.ready()
      assert.equal(Boolean(await local.getUserData('peartube/founding')), false, 'no founding mark')
      assert.equal(Boolean(decision.keyPair), false, 'never hand out the creator signer')
      assert.equal(decision.createdHere, false)
      assert.equal(identity.newChannelKey(), '')
    } finally {
      await store.close()
    }
  }
})

test('a guest retry never puts a plaintext seed beside the founding mark', (t) => {
  const storage = folder(t)
  let identity = createIdentity({ storage, guest: true })
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt === 2) identity = createIdentity({ storage, guest: true })
    assert.throws(() => identity.setupVault({ vmkHex: 'bad' }), /Vault master key/)
    assert.equal(existsSync(join(storage, 'vault.enc')), false)
    const marker = saved(storage)
    assert.equal(marker.newChannel, identity.idVault.channelKey)
    assert.equal(Boolean(marker.masterSeed || marker.mnemonic), false, `attempt ${attempt + 1}`)
  }
  identity.setupVault(creds)
  const reopened = createIdentity({ storage, vaultKey: vmkHex })
  assert.equal(reopened.idVault.channelKey, saved(storage).newChannel)
})

test('both unlock paths scrub interrupted plaintext migrations but keep the marker', (t) => {
  for (const atStart of [false, true]) {
    for (const words of [false, true]) {
      const storage = folder(t)
      const mnemonic = generateMnemonic(12)
      const identity = createIdentity({ storage, mnemonic, found: true })
      const { masterSeed, newChannel } = saved(storage)
      assert.ok(masterSeed && newChannel)
      identity.setupVault(creds)
      const leftover = { newChannel, extra: 'keep', ...(words ? { mnemonic } : { masterSeed }) }
      writeJsonState(join(storage, 'identity.json'), leftover, { mode: 0o600 })
      const opened = createIdentity({ storage, vaultKey: atStart ? vmkHex : null })
      if (!atStart) {
        assert.throws(() => opened.unlockVault({ vmkHex: 'ff'.repeat(32) }))
        assert.ok(saved(storage).masterSeed || saved(storage).mnemonic)
        opened.unlockVault(creds)
      }
      assert.equal(opened.idVault.channelKey, newChannel)
      const clean = saved(storage)
      assert.equal(Boolean(clean.masterSeed || clean.mnemonic), false, 'plaintext after unlock')
      assert.equal(clean.newChannel, newChannel)
      assert.equal(clean.extra, 'keep')
    }
  }
})

test('a deferred mirror counts or migrates exactly once after unlock unless closed', async (t) => {
  const storage = folder(t)
  createIdentity({ storage, guest: true }).setupVault(creds)
  const node = await createNode({ storage, bootstrap: [], lan: false })
  const hosts = []
  try {
    assert.equal(Boolean(node.channel), false)
    const calls = []
    const migrate = node.rechunkLegacyBlobs
    node.rechunkLegacyBlobs = (opts) => {
      calls.push([Boolean(node.channel), opts.limit])
      return migrate(opts)
    }
    for (const rechunk of [false, true, true]) {
      hosts.push(await createMirrorHost({ node, storage, rechunk, pollIntervalMs: 0 }))
    }
    await hosts.pop().close()
    assert.deepEqual(calls, [], 'no migration or count while locked')
    for (let i = 0; i < 2; i++) {
      node.unlockVault(creds)
      await node.whenChannelReady()
      assert.deepEqual(calls, [
        [true, 0],
        [true, Infinity]
      ])
      node.lockVault()
    }
  } finally {
    for (const host of hosts) await host.close()
    await node.close()
  }
})

test('first HiveRelay status after relock never derives from a wiped writer secret', async (t) => {
  const storage = folder(t)
  const identity = createIdentity({ storage, guest: true })
  identity.setupVault(creds)
  identity.lockVault()
  const node = {
    privateRouting: true,
    channel: null,
    onVaultUnlock: identity.onVaultUnlock,
    whenChannelReady: async () => {}
  }
  identity.onVaultUnlock(({ idVault }) => {
    node.channel = { local: { keyPair: idVault.genesisKeyPair } }
  })
  const seed = () => {
    const plugin = createHiverelaySeeder({ node, traffic: { info: () => ({}) } })
    t.after(() => plugin.stop())
    return plugin
  }
  let deferred
  assert.doesNotThrow(() => (deferred = seed()), 'the seeder starts before the channel opens')
  identity.unlockVault(creds)
  await node.whenChannelReady()
  const expected = seed().info().publisherPubkey
  assert.match(expected, /^[a-f0-9]{64}$/)
  identity.lockVault()
  assert.ok(node.channel.local.keyPair.secretKey.every((byte) => byte === 0))
  assert.equal(deferred.info().publisherPubkey, expected, 'same key as an unlocked start')
  const late = seed()
  assert.equal(late.info().publisherPubkey, '', 'a wiped writer cannot sign')
  identity.unlockVault(creds)
  await node.whenChannelReady()
  assert.equal(late.info().publisherPubkey, expected)
})
