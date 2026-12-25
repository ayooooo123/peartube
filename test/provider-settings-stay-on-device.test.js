// Provider settings (API keys, logins, relay token) stay on the device that has them. A linked account can belong to
// another person, so no way of linking may put them into its records. Every key here is made up.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import Corestore from 'corestore'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'
import { decryptAccountValue } from '../src/account-apply.js'
import { deriveIdentityFromSeed, mnemonicToMasterSeed } from '../src/mnemonic.js'

const PHRASE_OWNER =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_OTHER = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const FAKE = 'fake-secret'
const SETTINGS = {
  debrid: [{ id: 'd1', type: 'torbox', name: 'TorBox', apiKey: `${FAKE}-debrid` }],
  indexers: [
    {
      id: 'i1',
      type: 'torznab',
      name: 'Indexer',
      url: 'https://indexer.example/api',
      apiKey: `${FAKE}-indexer`
    }
  ],
  homeRelay: { enabled: true, url: 'https://relay.example', apiToken: `${FAKE}-relay` },
  tmdbApiKey: `${FAKE}-tmdb`
}
const MARK = 'imdb:tt0000042'
const progress = (updatedAt) => ({
  key: MARK,
  id: MARK,
  positionMs: 42_000,
  durationMs: 600_000,
  updatedAt
})

// Remove folders only after every test has run its own close hooks.
const dirs = []
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})
function folder() {
  const dir = mkdtempSync(join(tmpdir(), 'pt-provider-local-'))
  dirs.push(dir)
  return dir
}

async function waitFor(fn, label) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = await fn()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
  assert.fail(`Timed out: ${label}`)
}

async function open(t, storage, opts, wrap = (node) => node) {
  const node = await createNode({ storage, ...opts })
  const api = await openPeerApi({ node: wrap(node), storage, listen: false })
  let closing = null
  const close = () => (closing ??= api.close().then(() => node.close()))
  t.after(close)
  return { node, api, external: api.state.external, close }
}

const savedFile = (storage) => readFileSync(join(storage, 'external-providers.json'), 'utf8')

// Every account record in every log that this closed folder holds, also the ones that a later record replaced.
async function accountLog(storage, phrase) {
  const { accountKey, accountEncryptionKey } = deriveIdentityFromSeed(mnemonicToMasterSeed(phrase))
  const store = new Corestore(join(storage, 'account-store'))
  let text = ''
  try {
    for await (const discoveryKey of store.list()) {
      const core = store.get({ discoveryKey })
      await core.ready()
      for (let i = 0; i < core.length; i++) {
        const block = await core.get(i, { wait: false })
        if (block) text += b4a.toString(block) + '\n'
      }
    }
  } finally {
    await store.close()
  }
  return [...text.matchAll(/\{"type":"set"[^{}]*\}/g)]
    .map(([op]) => decryptAccountValue(accountEncryptionKey, accountKey, JSON.parse(op)))
    .filter(Boolean)
}

async function network(t) {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  const { bootstrap } = testnet
  const ownerDir = folder()
  const owner = await open(t, ownerDir, { mnemonic: PHRASE_OWNER, bootstrap })
  return { bootstrap, owner, ownerDir }
}

// The linked device saves one setting; then its watch record arrives on the owner's device, which is read.
async function saveThenReadOwner({ owner, ownerDir }, device, deviceDir) {
  await device.node.connectPeer(owner.node.peerKey)
  const view = await device.external.updateConfig({ shareMagnetIndex: false })
  assert.equal(view.shareMagnetIndex, false, 'the save succeeds')
  await device.node.accountPut(`watch:${MARK}`, progress(Date.now()))
  await waitFor(
    async () => (await owner.node.accountState()).watchHistory[MARK],
    'the owner gets the watch record of the linked device'
  )
  await device.close()
  await owner.close()

  const records = await accountLog(ownerDir, PHRASE_OWNER)
  assert.ok(
    records.some(({ k }) => k === `watch:${MARK}`),
    "control: the owner's log shows what the linked device wrote"
  )
  assert.equal(JSON.stringify(records).includes(FAKE), false, 'no key is in any record')
  assert.deepEqual(
    records.filter(({ k }) => k === 'external:config'),
    []
  )
  const saved = savedFile(deviceDir)
  for (const name of ['debrid', 'indexer', 'relay', 'tmdb'])
    assert.ok(saved.includes(`${FAKE}-${name}`), `the device keeps its ${name} key`)
}

test('link by code: the keys of this device stay out of the account', async (t) => {
  const net = await network(t)
  const dir = folder()
  const before = await open(t, dir, { mnemonic: PHRASE_OTHER, bootstrap: net.bootstrap })
  await before.external.updateConfig(SETTINGS)

  const invite = net.owner.node.pairStart({ deviceName: 'Owner' })
  const joining = before.node.pairJoin({ uri: invite.uri, deviceName: 'Phone', timeoutMs: 30_000 })
  const request = await waitFor(() => net.owner.node.pairStatus().pendingRequest, 'pair request')
  await net.owner.node.pairApprove(request.requestId)
  const { masterSeed } = await joining
  await before.close()

  const linked = await open(t, dir, { masterSeed, join: true, bootstrap: net.bootstrap })
  await saveThenReadOwner(net, linked, dir)
})

test('live pairing of a TV: the keys of this device stay out of the account', async (t) => {
  const net = await network(t)
  const dir = folder()
  const tv = await open(t, dir, { guest: true, bootstrap: net.bootstrap })
  await tv.external.updateConfig(SETTINGS)

  const invite = tv.node.pairStart({ mode: 'candidate', deviceName: 'TV' })
  const { requestId } = await net.owner.node.pairAccept({
    uri: invite.qrPayload,
    phoneName: 'Owner',
    timeoutMs: 30_000
  })
  assert.equal((await net.owner.node.pairApprove(requestId)).linked, true)
  await saveThenReadOwner(net, tv, dir)
})

test('sign-in with the 12 words: the keys of this device stay out of the account', async (t) => {
  const net = await network(t)
  const dir = folder()
  const guest = await open(t, dir, { guest: true, bootstrap: net.bootstrap })
  await guest.external.updateConfig(SETTINGS)
  await guest.close()

  const opts = { mnemonic: PHRASE_OWNER, join: true, bootstrap: net.bootstrap }
  const linked = await open(t, dir, opts)
  await saveThenReadOwner(net, linked, dir)
})

test('account switch: the keys of this device stay out of the second account', async (t) => {
  const net = await network(t)
  const dir = folder()
  const first = await open(t, dir, { mnemonic: PHRASE_OTHER, bootstrap: net.bootstrap })
  await first.external.updateConfig(SETTINGS)
  await first.node.claimWithMnemonic(PHRASE_OWNER)
  await first.close()

  const second = await open(t, dir, { join: true, bootstrap: net.bootstrap })
  assert.equal(second.node.status().channel, net.owner.node.status().channel)
  await saveThenReadOwner(net, second, dir)
})

test('provider settings that an older build queued are dropped, and the rest of the queue is sent', async (t) => {
  const dir = folder()
  const { node, close } = await open(t, dir, { mnemonic: PHRASE_OWNER, join: false })
  const passphrase = 'provider-settings-test'
  node.setupVault({ passphrase, iterations: 10_000 })
  node.lockVault()
  node.sealPending({ type: 'del', key: 'external:config' })
  node.sealPending({ type: 'put', key: 'external:config', value: { ...SETTINGS, updatedAt: 5 } })
  node.sealPending({ type: 'put', key: `watch:${MARK}`, value: progress(5) })
  assert.ok(node.vaultStatus().pendingCount >= 2, 'both keys wait in the queue')

  node.unlockVault({ passphrase })
  await waitFor(() => node.vaultStatus().pendingCount === 0, 'the queue is empty')
  const state = await node.accountState()
  assert.equal(state.watchHistory[MARK]?.positionMs, 42_000, 'the row after them is sent')
  assert.equal(state.raw['external:config'], undefined)

  // The generic account write of the app and HTTP APIs skips the same key, and reports no failure.
  const skipped = await node.accountPut('external:config', SETTINGS)
  assert.deepEqual([skipped.ok, skipped.skipped], [true, true])
  await node.accountDelete('external:config')
  await close()
  const records = await accountLog(dir, PHRASE_OWNER)
  assert.deepEqual([...new Set(records.map(({ k }) => k))], [`watch:${MARK}`])
})

test('a provider record in the account changes nothing here, also an empty one', async (t) => {
  const dir = folder()
  let record = null
  let accountChanged = () => {}
  const wrap = (node) => ({
    ...node,
    accountState: async () => ({ externalConfig: record, raw: {} }),
    onAccountChange: (fn) => {
      accountChanged = fn
      return () => {}
    }
  })
  const opts = { mnemonic: PHRASE_OWNER, join: false }
  const first = await open(t, dir, opts, wrap)
  await first.external.updateConfig(SETTINGS)
  const saved = savedFile(dir)

  const newer = Date.now() + 60_000
  const empty = { debrid: [], debridCleared: true, indexers: [], indexersCleared: true }
  const other = { debrid: [{ id: 'd2', type: 'torbox', name: 'Other', apiKey: 'other-key' }] }
  for (const [i, change] of [other, empty].entries()) {
    record = { ...change, tmdbApiKey: '', updatedAt: newer + i }
    accountChanged()
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(savedFile(dir), saved)
  }
  await first.close()

  const again = await open(t, dir, opts, wrap)
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(savedFile(dir), saved)
  assert.equal(again.external.getConfig().debrid[0].hasApiKey, true)
  assert.equal(again.external.getConfig().debrid[0].name, 'TorBox')
})
