// A linked device holds the same 12 words as the device that created the channel, so it can derive the key of the
// creator's log. Writing there gives that log two histories: every peer that meets both closes it, and the channel
// takes no more writes. Only the store can say which device created the channel; the words and the settings cannot.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { brotliDecompressSync } from 'node:zlib'
import Autobee from 'autobee'
import b4a from 'b4a'
import Corestore from 'corestore'
import hypercoreCrypto from 'hypercore-crypto'
import CoreStorage from 'hypercore-storage'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { deriveIdentity } from '../src/mnemonic.js'

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const OTHER = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'
const { channelKey, accountKey, genesisKeyPair, accountKeyPair, ownerPublicKey } =
  deriveIdentity(PHRASE)
// The stores of a creator and of a linked device, as the real v0.5.0 engine wrote them, and the linked device's log.
// fixtures/v050-linked.mjs makes both values.
const LINKED_LOG = '6b7b75111c88be0e3eebf641d44340c00eba639f236448770eeacdaf86d2b718'
const V050_STORES =
  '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'

const root = mkdtempSync(join(tmpdir(), 'peartube-own-log-'))
after(() => rmSync(root, { recursive: true, force: true }))
let folders = 0
const emptyStore = () => {
  const dir = join(root, String(folders++))
  mkdirSync(dir)
  return dir
}
const v050Tar = brotliDecompressSync(Buffer.from(V050_STORES, 'base64'))
function v050Store(name) {
  const dir = emptyStore()
  execFileSync('tar', ['-xf', '-', '-C', dir], { input: v050Tar })
  return join(dir, name)
}

async function until(what, fn, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (await fn()) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  assert.fail(`timed out: ${what}`)
}
const publish = (node, id) =>
  node.publish({ id, title: `Film ${id}` }, Readable.from([Buffer.alloc(64, 7)]))
const holds = async (node, ids) => {
  for (const id of ids) if ((await node.search(id)).length === 0) return false
  return true
}
const founded = (storage) =>
  JSON.parse(readFileSync(join(storage, 'identity.json'), 'utf8')).founded || ''

async function offline(opts, use) {
  const node = await createNode({ bootstrap: [], ...opts })
  try {
    return await use(node)
  } finally {
    await node.close()
  }
}
const writerOf = (opts) => offline(opts, (node) => node.status().writer)

async function withStore(storage, use) {
  const columns = { columnFamilies: ['peartube/local-db'] }
  const store = new Corestore(new CoreStorage(join(storage, 'corestore'), columns))
  try {
    return await use(store)
  } finally {
    await store.close()
  }
}
// The blocks of the creator's log in this folder; reading them must not create the log.
const creatorBlocks = (storage) =>
  withStore(storage, async (store) => {
    const key = b4a.from(channelKey, 'hex')
    if (!(await store.storage.hasCore(hypercoreCrypto.discoveryKey(key)))) return 0
    const core = store.get({ key })
    await core.ready()
    return core.length
  })
const save = async (node, id) => {
  const op = await node.put({ id, title: `Film ${id}` }, Readable.from([Buffer.alloc(64, 7)]))
  await node.append(op, { unadmittedWaitMs: 500 })
}

// Runs a start in a process of its own and kills it (SIGKILL) at one step of the open of the channel PHRASE names:
// `core`: before the creator's log exists; `record`: that log exists, Autobee has not saved its local writer there;
// `mark`: Autobee saved it, the engine has not marked the log as created here; `referrer`: a join named its own log,
// and that log does not refer to the channel yet.
const KILLED_START = `
import fs from 'node:fs'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { basename } from 'node:path'
const Hypercore = createRequire(${JSON.stringify(import.meta.url)})('hypercore')
const { step, channelKey, opts, setupVaultOpts } = JSON.parse(process.argv[1])
const die = () => {
  process.kill(process.pid, 'SIGKILL')
  for (;;);
}
if (step === 'before-store' || step === 'before-vault' || step === 'after-vault') {
  const origRename = fs.renameSync
  fs.renameSync = (from, to) => {
    const name = basename(String(to))
    if (step === 'before-vault' && name === 'vault.enc') die()
    origRename(from, to)
    if (step === 'before-store' && name === 'identity.json') die()
    if (step === 'after-vault' && name === 'vault.enc') die()
  }
  syncBuiltinESMExports()
}
const { createNode } = await import(${JSON.stringify(new URL('../src/index.js', import.meta.url).href)})
const creatorLog = (key) => key?.toString('hex') === channelKey
const { createCore } = Hypercore
Hypercore.createCore = (storage, o) => {
  if (step === 'core' && creatorLog(o.key)) die()
  return createCore.call(Hypercore, storage, o)
}
const { setUserData } = Hypercore.prototype
Hypercore.prototype.setUserData = function (name, ...rest) {
  if (step === 'record' && name === 'autobee/local' && creatorLog(this.key)) die()
  if (step === 'mark' && name === 'peartube/created' && creatorLog(this.key)) die()
  if (step === 'referrer' && name === 'referrer' && !creatorLog(this.key)) die()
  return setUserData.call(this, name, ...rest)
}
const node = await createNode({ bootstrap: [], ...opts })
if (setupVaultOpts) node.setupVault(setupVaultOpts)
await node.close()
`
function killStart(step, opts, setupVaultOpts = null) {
  const { signal, stderr } = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      KILLED_START,
      JSON.stringify({ step, channelKey, opts, setupVaultOpts })
    ],
    { encoding: 'utf8', timeout: 60_000 }
  )
  assert.equal(signal, 'SIGKILL', `the start dies at step ${step}: ${stderr}`)
}

async function assertCreator(storage, opts, id, note) {
  const before = await creatorBlocks(storage)
  await offline({ storage, ...opts }, async (node) => {
    assert.equal(node.status().channel, channelKey, `${note}: opens the channel`)
    assert.equal(node.status().writer, channelKey, `${note}: writes in the creator's log`)
    assert.equal(node.status().writable, true, `${note}: may write`)
    await save(node, id)
    assert.equal((await node.search(id)).length, 1, `${note}: the item is in the library`)
    assert.ok(await node.channel.view.get(b4a.from('meta/owner')), `${note}: has its owner`)
  })
  assert.ok((await creatorBlocks(storage)) > before, `${note}: the creator's log took the item`)
}

// `admits`: the folder holds the creator's blocks, so the claim of this device admits its own log without a network.
async function assertLinked(storage, opts, note, admits = false) {
  const before = await creatorBlocks(storage)
  await offline({ storage, ...opts }, async (node) => {
    assert.equal(node.status().channel, channelKey, `${note}: opens the channel`)
    assert.notEqual(node.status().writer, channelKey, `${note}: has a log of its own`)
    if (admits) {
      await until(`${note}: the channel admits its log`, () => node.channel.writable)
      await save(node, 'imdb:tt0920099')
      assert.equal((await node.search('imdb:tt0920099')).length, 1, `${note}: publishes`)
      return
    }
    assert.equal(node.channel.writable, false, `${note}: waits until the channel admits it`)
    await assert.rejects(save(node, 'imdb:tt0920099'), `${note}: cannot publish yet`)
  })
  assert.equal(await creatorBlocks(storage), before, `${note}: the creator's log took nothing`)
}

// The log opened with the creator's key pair. That also replaces the store's record of this device's own log, so the
// store then names the creator's log as its writer, without the mark of a creator.
async function openAsCreator(dir, namespace, key, keyPair, use = async () => {}) {
  const store = new Corestore(dir)
  const bee = new Autobee(store.namespace(namespace), null, { keyPair, apply: async () => {} })
  await bee.ready()
  assert.equal(b4a.toString(bee.local.key, 'hex'), key, 'the fixture opens the creator log')
  await use(bee)
  await bee.close()
  await store.close()
}

test('a linked device keeps its own log on every start, with and without the channel in the settings', async () => {
  const storage = v050Store('linked')
  const starts = [
    {},
    {},
    { tracker: channelKey },
    {}, // "Save Channels" on Android cleared the channel key
    { mnemonic: PHRASE },
    { tracker: channelKey, mnemonic: PHRASE },
    { join: true },
    {}
  ]
  for (const [i, opts] of starts.entries()) {
    await offline({ storage, ...opts }, (node) => {
      assert.equal(node.status().channel, channelKey, `start ${i} opens the channel`)
      assert.equal(
        node.status().writer,
        LINKED_LOG,
        `start ${i} writes with the linked device's log`
      )
      assert.equal(node.status().writable, true, `start ${i} may write`)
    })
    assert.equal(
      founded(storage),
      '',
      `start ${i} does not record the linked device as the creator`
    )
  }
})

// "Save Channels" clears the saved channel, keeps the followed channels, and starts the engine again in the same app.
test('"Save Channels" on a linked phone keeps its own log', async (t) => {
  const { spawnProductionWorklet } = await import('./worklet-harness.js')
  const storageDir = v050Store('linked')
  const worklet = await spawnProductionWorklet()
  t.after(() => worklet.close())
  const offlineSettings = { bootstrap: ['127.0.0.1:9'], lanDiscovery: false }
  const linked = { ...offlineSettings, tracker: channelKey }
  const before = await worklet.call('start', { storageDir, settings: linked })
  assert.equal(before.writer, LINKED_LOG)

  const followed = `peartube://channel/${'ab'.repeat(32)}`
  const saved = await worklet.call('normalizeSettings', {
    settings: { ...offlineSettings, tracker: '', sources: followed },
    requireChannel: false
  })
  assert.equal(saved.tracker, '')
  assert.equal(saved.sources.length, 1)
  const after = await worklet.call('start', { storageDir, settings: saved })
  assert.equal(after.writer, LINKED_LOG)
  assert.equal(after.writable, true)
  assert.equal(after.tracker, channelKey, 'the account still shows its own channel')
})

test('the device that created the channel in v0.5.0 keeps the creator log on every start', async () => {
  const storage = v050Store('creator')
  for (const opts of [{}, { tracker: channelKey }, {}, { tracker: channelKey, mnemonic: PHRASE }]) {
    assert.equal(await writerOf({ storage, ...opts }), channelKey)
    assert.equal(founded(storage), channelKey)
  }
})

test('after the update both devices publish at the same moment and a follower sees both', async (t) => {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  const nodes = []
  t.after(() => Promise.allSettled(nodes.map((n) => n.close())))
  const open = async (opts) => {
    const node = await createNode({ bootstrap: testnet.bootstrap, ...opts })
    nodes.push(node)
    return node
  }
  const linkedStorage = v050Store('linked')
  await writerOf({ storage: linkedStorage }) // the second start without the settings is where the fault began
  const creator = await open({ storage: v050Store('creator') })
  const linked = await open({ storage: linkedStorage })
  // Two devices on one log corrupt it when both publish, so check the logs before the first publish.
  assert.equal(creator.status().writer, channelKey, "the creator writes in the creator's log")
  assert.equal(linked.status().writer, LINKED_LOG, 'the linked device writes in a log of its own')
  const follower = await open({ storage: emptyStore(), tracker: channelKey })
  await until('the follower has the v0.5.0 items', () =>
    holds(follower, ['imdb:tt0910001', 'imdb:tt0910002'])
  )

  const publishBoth = (own, other) =>
    assert.doesNotReject(
      Promise.all([publish(creator, own), publish(linked, other)]),
      'both devices may publish'
    )
  await publishBoth('imdb:tt0910003', 'imdb:tt0910004')
  await publishBoth('imdb:tt0910005', 'imdb:tt0910006')
  const all = [1, 2, 3, 4, 5, 6].map((n) => `imdb:tt091000${n}`)
  for (const [name, node] of Object.entries({ creator, linked, follower })) {
    await until(`${name} has every item`, () => holds(node, all))
  }
})

test('a linked device that a faulty start already opened as the creator goes back to its own log', async () => {
  for (const namespace of ['tracker', `channel:${channelKey}`]) {
    for (const opts of [{}, { tracker: channelKey }, { join: true }]) {
      const storage = v050Store('linked')
      await openAsCreator(join(storage, 'corestore'), namespace, channelKey, genesisKeyPair)
      await offline({ storage, ...opts }, (node) => {
        assert.equal(node.status().writer, LINKED_LOG)
        assert.equal(node.status().writable, true)
      })
      assert.equal(await writerOf({ storage }), LINKED_LOG, 'and stays there')
    }
  }
})

const CREATE = { tracker: channelKey, mnemonic: PHRASE, found: true }
const RETRIES = {
  'nothing sent': {},
  'the words without the mark': { mnemonic: PHRASE },
  'Create again': CREATE,
  'the words as a join': { tracker: channelKey, mnemonic: PHRASE, join: true }
}

for (const step of ['core', 'record', 'mark']) {
  test(`a first Create killed at step ${step} still founds its channel`, async () => {
    for (const [name, opts] of Object.entries(RETRIES)) {
      const storage = emptyStore()
      killStart(step, { storage, ...CREATE })
      assert.equal(await creatorBlocks(storage), 0)
      await assertCreator(storage, opts, 'imdb:tt0920001', name)
      await assertCreator(storage, {}, 'imdb:tt0920002', `${name}, next start`)
    }
  })

  // A first launch has an unused auto-account, so Create replaces it, saves its words before the store opens,
  // and records peartube/founding before creating the creator core.
  test(`a Create over a first launch killed at step ${step} still founds its channel`, async () => {
    for (const [name, opts] of Object.entries(RETRIES)) {
      const storage = emptyStore()
      await writerOf({ storage })
      killStart(step, { storage, ...CREATE })
      await assertCreator(storage, opts, 'imdb:tt0920003', name)
      await assertCreator(storage, {}, 'imdb:tt0920004', `${name}, next start`)
    }
  })
}

// Without peartube/founding in the store, an empty creator core cannot be told from a linked device's faulty open,
// so a saved newChannel mark alone never promotes it to creator.
test('a Create killed by an engine without the founding record stays on its own log', async () => {
  const storage = emptyStore()
  writeFileSync(
    join(storage, 'identity.json'),
    JSON.stringify({ masterSeed: deriveIdentity(PHRASE).masterSeedHex(), newChannel: channelKey })
  )
  const dir = join(storage, 'corestore')
  await openAsCreator(dir, `channel:${channelKey}`, channelKey, genesisKeyPair)
  await assertLinked(storage, {}, 'nothing sent without peartube/founding')
})

// A guest makes its words and seals them; the next start is locked. Deferred open writes nothing while locked,
// so unlocking in the SAME process (or on a later restart) founds the creator log. An older engine that opened
// the channel by key without peartube/founding stays read-only on its own log.
test('a channel made here and first opened by a locked start is founded on same-process unlock and on restart', async () => {
  const guest = async () => {
    const storage = emptyStore()
    const made = await offline({ storage, guest: true }, (node) => {
      const key = node.ensureVault().channelKey
      const { vmkHex } = node.setupVault({ passphrase: 'made up pass', iterations: 1000 })
      return { key, vaultKey: vmkHex }
    })
    return { storage, ...made }
  }
  const foundsOnRestart = async ({ storage, key, vaultKey }, note) => {
    await offline({ storage, vaultKey }, async (node) => {
      assert.equal(node.status().writer, key, `${note}: writes in the creator's log`)
      await save(node, 'imdb:tt0920008')
      assert.equal((await node.search('imdb:tt0920008')).length, 1)
    })
    await offline({ storage }, (node) => {
      assert.equal(node.status().writer, key, `${note}: a later locked start too`)
      assert.equal(node.channel.writable, true, `${note}: and it may write`)
    })
  }

  // Finding 3: locked restart, then unlockVault in the SAME process without restarting.
  const sameProcess = await guest()
  await offline({ storage: sameProcess.storage }, async (node) => {
    assert.equal(node.status().channel, sameProcess.key)
    assert.equal(node.status().writer, '', 'deferred locked start writes no core')
    assert.equal(node.status().writable, false, 'a locked start cannot sign')
    assert.equal(node.status().channelProblem, 'waits-for-vault-unlock')
    node.unlockVault({ vmkHex: sameProcess.vaultKey })
    await node.whenChannelReady()
    assert.ok(node.channel, 'node.channel becomes live after same-process unlock')
    assert.equal(node.status().writer, sameProcess.key, 'same-process unlock writes in creator log')
    assert.equal(node.channel.writable, true, 'same-process unlock opens creator log writable')
    await save(node, 'imdb:tt0920008')
    assert.equal((await node.search('imdb:tt0920008')).length, 1)
  })
  await offline({ storage: sameProcess.storage }, (node) => {
    assert.equal(node.status().writer, sameProcess.key, 'a later locked start stays on creator log')
    assert.equal(node.channel.writable, true)
  })

  // Locked restart followed by an unlocked restart also recovers.
  const lockedRestart = await guest()
  await offline({ storage: lockedRestart.storage }, (node) => {
    assert.equal(node.status().channel, lockedRestart.key)
    assert.equal(node.status().writer, '')
    assert.equal(node.status().writable, false, 'a locked start cannot sign')
  })
  await foundsOnRestart(lockedRestart, 'after a locked start and restart')

  // An older engine that opened the channel by key without peartube/founding stays read-only on its own log.
  const older = await guest()
  await withStore(older.storage, async (store) => {
    const key = b4a.from(older.key, 'hex')
    const bee = new Autobee(store.namespace(`channel:${older.key}`), key, { apply: async () => {} })
    await bee.ready()
    assert.notEqual(b4a.toString(bee.local.key, 'hex'), older.key)
    await bee.close()
  })
  await offline({ storage: older.storage, vaultKey: older.vaultKey }, async (node) => {
    assert.notEqual(node.status().writer, older.key, 'no purge without peartube/founding')
    assert.equal(node.channel.writable, false, 'older locked open stays read-only')
  })
})

// Finding 1: join evidence always beats a saved newChannel mark, whether left by #1086 or by a kill after saving
// words and mark before Corestore is read (#1106 variant).
test('join evidence always beats a saved newChannel mark (stale #1086 mark and pre-store-read kill)', async () => {
  const other = deriveIdentity(OTHER).channelKey
  const link = { tracker: channelKey, mnemonic: PHRASE, join: true }
  const createOther = { tracker: other, mnemonic: OTHER, found: true, replaceAccount: true }

  // Variant 1 (#1086 stale saved mark): device 2 joins A offline, creates B, has stale newChannel:A on disk, restarts.
  const stale = emptyStore()
  await assertLinked(stale, link, 'device 2 joins A offline')
  assert.equal(await writerOf({ storage: stale, ...createOther }), other, 'device 2 creates B')
  writeFileSync(
    join(stale, 'identity.json'),
    JSON.stringify({ masterSeed: deriveIdentity(PHRASE).masterSeedHex(), newChannel: channelKey })
  )
  await assertLinked(stale, {}, 'stale saved newChannel:A must not promote device 2 to creator')

  // Variant 2 (#1106 pre-store-read kill): killed after saving A's words and newChannel:A, before Corestore is read.
  const preRead = emptyStore()
  await assertLinked(preRead, link, 'device 2 joins A offline (kill variant)')
  assert.equal(await writerOf({ storage: preRead, ...createOther }), other, 'device 2 creates B')
  killStart('before-store', { storage: preRead, ...CREATE, replaceAccount: true })
  const onDisk = JSON.parse(readFileSync(join(preRead, 'identity.json'), 'utf8'))
  assert.equal(
    onDisk.newChannel,
    channelKey,
    'the killed start saved newChannel:A before store read'
  )
  await assertLinked(preRead, {}, 'pre-store-read kill must not promote device 2 to creator')
})

// Finding 2: a signable empty creator core with autobee/local naming a device writer (no referrer yet) is join evidence.
test('a join killed after autobee/local and before referrer on a signable empty core stays linked', async () => {
  const storage = emptyStore()
  await withStore(storage, async (store) => {
    const { publicKey } = genesisKeyPair
    const manifest = { version: store.manifestVersion, signers: [{ publicKey }] }
    const core = store.get({ keyPair: genesisKeyPair, manifest })
    await core.ready()
    assert.equal(b4a.toString(core.key, 'hex'), channelKey)
    assert.equal(core.writable, true)
    assert.equal(await core.getUserData('autobee/local'), null)
  })
  killStart('referrer', { storage, tracker: channelKey, mnemonic: PHRASE, join: true })
  const other = deriveIdentity(OTHER).channelKey
  assert.equal(
    await writerOf({ storage, tracker: other, mnemonic: OTHER, found: true, replaceAccount: true }),
    other,
    'creates B'
  )
  await assertLinked(
    storage,
    { ...CREATE, replaceAccount: true },
    'Finding 2: return to A with found:true stays linked'
  )
})

// Finding 4: setupVault saves the founding mark before vault.enc exists, and never loses an existing plaintext seed.
test('setupVault saves the founding mark before vault.enc and preserves an existing plaintext seed on kill', async () => {
  // Guest killed right after vault.enc is written: identity.json already holds newChannel (and no plaintext seed).
  const guestDir = emptyStore()
  const vmkHex = 'cd'.repeat(32)
  killStart(
    'after-vault',
    { storage: guestDir, guest: true },
    { passphrase: 'made up pass', iterations: 1000, vmkHex }
  )
  assert.ok(existsSync(join(guestDir, 'vault.enc')), 'vault.enc was written')
  assert.ok(
    existsSync(join(guestDir, 'identity.json')),
    'identity.json was written before vault.enc'
  )
  const idDisk = JSON.parse(readFileSync(join(guestDir, 'identity.json'), 'utf8'))
  assert.equal(idDisk.masterSeed || '', '', 'guest setupVault does not leak plaintext seed to disk')
  assert.ok(idDisk.newChannel, 'guest setupVault persisted newChannel before vault.enc')

  await offline({ storage: guestDir }, async (node) => {
    assert.equal(node.status().channel, idDisk.newChannel)
    assert.equal(node.status().writer, '')
    node.unlockVault({ vmkHex })
    await node.whenChannelReady()
    assert.equal(
      node.status().writer,
      idDisk.newChannel,
      'recovers as creator after same-process unlock'
    )
    assert.equal(node.channel.writable, true)
    await save(node, 'imdb:tt0920010')
    assert.equal((await node.search('imdb:tt0920010')).length, 1)
  })

  // Existing plaintext account killed right before vault.enc is written: plaintext seed stays intact.
  const plainDir = emptyStore()
  await assertCreator(plainDir, CREATE, 'imdb:tt0920011', 'existing plaintext creator')
  const seedBefore = JSON.parse(readFileSync(join(plainDir, 'identity.json'), 'utf8')).masterSeed
  assert.ok(seedBefore, 'plaintext seed exists before vault setup')
  killStart(
    'before-vault',
    { storage: plainDir },
    { passphrase: 'made up pass', iterations: 1000, vmkHex }
  )
  assert.equal(existsSync(join(plainDir, 'vault.enc')), false, 'vault.enc was not written')
  assert.equal(
    JSON.parse(readFileSync(join(plainDir, 'identity.json'), 'utf8')).masterSeed,
    seedBefore,
    'existing plaintext seed is preserved when killed before vault.enc'
  )
  await assertCreator(plainDir, {}, 'imdb:tt0920012', 'plain creator still opens after kill')
})

// Autobee takes a genesis core that can sign as the local writer when the core names none.
test("a linked device whose store can sign the creator's log, and names no writer, uses its own log", async () => {
  const creator = emptyStore()
  await assertCreator(creator, CREATE, 'imdb:tt0920006', 'the creator')
  for (const copied of [false, true]) {
    for (const [name, opts] of Object.entries(RETRIES)) {
      if (!opts.mnemonic || opts.found) continue
      const storage = emptyStore()
      await withStore(storage, async (store) => {
        const { publicKey } = genesisKeyPair
        const manifest = { version: store.manifestVersion, signers: [{ publicKey }] }
        const core = store.get({ keyPair: genesisKeyPair, manifest })
        await core.ready()
        assert.equal(b4a.toString(core.key, 'hex'), channelKey)
        assert.equal(core.writable, true)
        assert.equal(await core.getUserData('autobee/local'), null)
        if (copied) await withStore(creator, (from) => copyLog(from, store, core))
      })
      assert.equal((await creatorBlocks(storage)) > 0, copied)
      const note = `${name}, ${copied ? 'with' : 'without'} the creator's blocks`
      await assertLinked(storage, opts, note, copied)
      await assertLinked(storage, {}, `${note}, next start`, copied)
    }
  }
})

async function copyLog(from, to, core) {
  const source = from.get({ key: core.key })
  await source.ready()
  const [a, b] = [from.replicate(true), to.replicate(false)]
  a.on('error', () => {})
  b.on('error', () => {})
  a.pipe(b).pipe(a)
  await until('the copy has every block', async () => {
    await core.update()
    return core.length === source.length
  })
  await core.download({ start: 0, end: source.length }).done()
  a.destroy()
  b.destroy()
}

for (const step of ['record', 'referrer', null]) {
  const joined = step ? `a join killed at step ${step}` : 'a join'
  test(`${joined}, then Create of another channel: the joined channel stays the creator's`, async () => {
    const link = { tracker: channelKey, mnemonic: PHRASE, join: true }
    for (const [name, opts] of Object.entries(RETRIES)) {
      if (!opts.mnemonic) continue
      const storage = emptyStore()
      if (step) killStart(step, { storage, ...link })
      else await assertLinked(storage, link, 'the join')
      const other = deriveIdentity(OTHER).channelKey
      const create = { storage, tracker: other, mnemonic: OTHER, found: true, replaceAccount: true }
      assert.equal(await writerOf(create), other, 'this device founds its own channel')
      await assertLinked(storage, { ...opts, replaceAccount: true }, name)
      await offline(
        { storage, tracker: other, mnemonic: OTHER, replaceAccount: true },
        async (node) => {
          assert.equal(node.status().writer, other, 'and keeps it')
          await save(node, 'imdb:tt0920007')
        }
      )
    }
  })
}

test('words alone never make a device the creator', async () => {
  const storage = emptyStore()
  for (const opts of [{ mnemonic: PHRASE }, {}, { tracker: channelKey }]) {
    await offline({ storage, ...opts }, (node) => {
      assert.equal(node.status().channel, channelKey)
      assert.notEqual(node.status().writer, channelKey, 'it opens a log of its own')
      assert.equal(node.channel.writable, false, 'and waits until the channel admits it')
    })
    assert.equal(founded(storage), '')
  }
})

test('a creator that lost its store but kept its identity does not start the creator log again', async () => {
  const storage = v050Store('creator')
  rmSync(join(storage, 'corestore'), { recursive: true })
  assert.equal(founded(storage), channelKey)
  await offline({ storage }, (node) => {
    assert.notEqual(node.status().writer, channelKey)
    assert.equal(node.channel.writable, false)
  })
})

test('a new channel stays with its creator log, made on first launch or with "Create channel"', async () => {
  const firstLaunch = emptyStore()
  const made = await offline({ storage: firstLaunch }, (node) => node.status())
  assert.equal(made.writer, made.channel)
  assert.equal(await writerOf({ storage: firstLaunch }), made.channel)

  const created = emptyStore()
  const create = { storage: created, tracker: channelKey, mnemonic: PHRASE, found: true }
  assert.equal(await writerOf(create), channelKey)
  assert.equal(await writerOf({ storage: created }), channelKey)
  assert.equal(await writerOf({ storage: created, tracker: channelKey }), channelKey)
})

test('a guest that makes its seed in one start founds the channel in the next, and only once', async () => {
  const storage = emptyStore()
  const { channelKey: made } = await offline({ storage, guest: true }, (node) => node.ensureVault())
  await offline({ storage }, (node) => {
    assert.equal(node.status().writer, made)
    assert.equal(node.channel.writable, true)
  })
  assert.equal(await writerOf({ storage }), made)

  rmSync(join(storage, 'corestore'), { recursive: true })
  assert.notEqual(await writerOf({ storage }), made, 'the seed is not new any more')
})

test('a creator killed before its first record writes that record on the next start', async () => {
  const storage = emptyStore()
  const namespace = `channel:${channelKey}`
  // The mark that the engine stores when it founds a channel, before the first record.
  const mark = (bee) => bee.local.setUserData('peartube/created', b4a.from([1]))
  await openAsCreator(join(storage, 'corestore'), namespace, channelKey, genesisKeyPair, mark)
  await offline({ storage, mnemonic: PHRASE }, async (node) => {
    assert.equal(node.status().writer, channelKey)
    assert.ok(await node.channel.view.get(b4a.from('meta/owner')), 'the channel has its owner')
  })
})

test('the account log follows the same rule', async () => {
  const accountWriter = async (opts) => {
    await offline(opts, (node) =>
      until('the account opens', async () => (await node.accountSyncStatus()).open)
    )
    const store = new Corestore(join(opts.storage, 'account-store'))
    const log = store.get({ key: b4a.from(accountKey, 'hex') })
    await log.ready()
    const writer = b4a.toString(await log.getUserData('autobee/local'), 'hex')
    await store.close()
    return writer
  }
  const linked = v050Store('linked')
  const own = await accountWriter({ storage: linked })
  assert.notEqual(own, accountKey, 'a linked device does not found the account')
  assert.equal(await accountWriter({ storage: linked }), own)

  await openAsCreator(join(linked, 'account-store'), 'account', accountKey, accountKeyPair)
  assert.equal(await accountWriter({ storage: linked }), own, 'and goes back after a faulty start')

  // An engine before the fix wrote in the creator's account log on the first start, so no own log refers to it.
  const founded = v050Store('linked')
  const accountStore = join(founded, 'account-store')
  await openAsCreator(accountStore, 'account', accountKey, accountKeyPair, (bee) =>
    bee.append(b4a.from(JSON.stringify({ type: 'init', owner: ownerPublicKey })))
  )
  const repaired = await accountWriter({ storage: founded })
  assert.notEqual(
    repaired,
    accountKey,
    'the channel shows that this device did not create the account'
  )
  assert.equal(await accountWriter({ storage: founded }), repaired)

  // The same log on the device that created the channel stays with its creator.
  const creator = v050Store('creator')
  await openAsCreator(
    join(creator, 'account-store'),
    'account',
    accountKey,
    accountKeyPair,
    (bee) => bee.append(b4a.from(JSON.stringify({ type: 'init', owner: ownerPublicKey })))
  )
  assert.equal(await accountWriter({ storage: creator }), accountKey)

  const created = emptyStore()
  const create = { storage: created, tracker: channelKey, mnemonic: PHRASE, found: true }
  assert.equal(await accountWriter(create), accountKey)
  assert.equal(await accountWriter({ storage: created }), accountKey)
})

const position = (id) => ({ id, positionMs: 1, durationMs: 9 })

test('a linked device says that it waits for the first device, and stops waiting without a restart', async (t) => {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  const nodes = []
  t.after(() => Promise.allSettled(nodes.map((n) => n.close())))
  const open = async (name) => {
    const node = await createNode({ bootstrap: testnet.bootstrap, storage: v050Store(name) })
    nodes.push(node)
    return node
  }
  const problem = async (node) => (await node.accountSyncStatus()).problem

  const linked = await open('linked')
  await until('the linked device waits', async () => {
    return (await problem(linked)) === 'waits-for-device'
  })
  await assert.rejects(linked.accountPut('watch:early', position('early')))

  const creator = await open('creator')
  assert.equal(await problem(creator), '')
  await until('the linked device stops waiting', async () => (await problem(linked)) === '')
  await until('the linked device can save', () =>
    linked.accountPut('watch:late', position('late')).then(
      () => true,
      () => false
    )
  )
  await until('the creator reads it', () => creator.accountGet('watch:late'))
})

test('an account log with two histories takes no more entries, also after a restart', async (t) => {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  const stores = [v050Store('creator'), v050Store('creator')]
  // Each copy writes its own first block while the other is off. Hypercore compares the histories of two logs only when
  // one log is longer.
  for (const [i, storage] of stores.entries()) {
    await offline({ storage }, async (node) => {
      await node.accountPut(`watch:copy${i}`, position(`copy${i}`))
      if (i === 0) await node.accountPut('watch:longer', position('longer'))
      assert.equal((await node.accountSyncStatus()).problem, '')
    })
  }
  const nodes = []
  t.after(() => Promise.allSettled(nodes.map((n) => n.close())))
  for (const storage of stores) {
    nodes.push(await createNode({ bootstrap: testnet.bootstrap, storage }))
  }
  const refused = async (node) => {
    await assert.rejects(node.accountPut('watch:after', position('after')), {
      code: 'ACCOUNT_LOG_DAMAGED'
    })
    assert.equal(
      (await node.accountSyncStatus()).writable,
      false,
      'a damaged log takes no write, and the status has to say so'
    )
  }
  for (const node of nodes) {
    await until('the damage is seen', async () => {
      return (await node.accountSyncStatus()).problem === 'log-damaged'
    })
    await refused(node)
  }
  await Promise.all(nodes.splice(0).map((node) => node.close()))
  for (const [i, storage] of stores.entries()) {
    await offline({ storage }, async (node) => {
      assert.equal((await node.accountSyncStatus()).problem, 'log-damaged')
      await refused(node)
      assert.ok(await node.accountGet(`watch:copy${i}`), 'the saved entries can still be read')
    })
  }
})
