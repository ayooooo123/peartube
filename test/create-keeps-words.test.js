// "Create channel" shows 12 words once, and the app drops them when the engine's start answers. So the engine saves
// them before it opens any store, or the start fails. A device killed at any point still founds its own channel.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { nodeOptions, normalizeAppSettings } from '../src/app-settings.js'
import { createNode } from '../src/index.js'
import { deriveIdentity, generateRecoveryPhrase } from '../src/mnemonic.js'
import { createIdentity } from '../src/node/identity.js'
import { openPeerApi } from '../src/peer-api.js'

const VAULT_KEY = 'ab'.repeat(32)
const NO_SETTINGS = { tracker: '', mnemonic: '' }

const testnet = await createTestnet(3)
after(() => testnet.destroy())

// Seeds are compared to a boolean, so that a failure never prints one.
function madeUpAccount() {
  const { mnemonic } = generateRecoveryPhrase(12)
  const id = deriveIdentity(mnemonic)
  return { mnemonic, seed: id.masterSeedHex(), channel: id.channelKey }
}

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-create-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function saved(dir) {
  const file = join(dir, 'identity.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
}

// A full disk, for the state file of that name. Returns the function that ends it.
function fillDisk(t, name) {
  const rename = fs.renameSync
  const end = () => {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  t.after(end)
  fs.renameSync = (from, to) => {
    if (basename(String(to)) === name) throw new Error('no space left on device')
    return rename(from, to)
  }
  syncBuiltinESMExports()
  return end
}

test('Create saves its words before any store opens', (t) => {
  const dir = folder(t)
  const mine = madeUpAccount()
  createIdentity({ storage: dir, masterSeed: mine.seed, found: true })
  assert.equal(saved(dir).masterSeed === mine.seed, true, 'the words are on disk')
  assert.equal(saved(dir).newChannel, mine.channel)
})

test('words that link a device are saved before any store opens, without the mark of a new channel', (t) => {
  // Only the mark lets a start write the log of the creator, where a linked device must not write.
  const dir = folder(t)
  const theirs = madeUpAccount()
  createIdentity({ storage: dir, masterSeed: theirs.seed })
  assert.equal(saved(dir).masterSeed === theirs.seed, true, 'the words are on disk')
  assert.equal(saved(dir).newChannel, undefined)
  assert.equal(createIdentity({ storage: dir }).seedIsNew(), false, 'the next start founds nothing')
})

test('a store without an identity can be what is left of an account: Create saves nothing before it opens', (t) => {
  for (const store of ['corestore', 'account-store']) {
    const dir = folder(t)
    mkdirSync(join(dir, store))
    createIdentity({ storage: dir, masterSeed: madeUpAccount().seed, found: true })
    assert.equal(existsSync(join(dir, 'identity.json')), false, store)
  }
})

test('a locked vault takes no words: Create fails, a start with typed words opens locked', (t) => {
  const dir = folder(t)
  const id = createIdentity({ storage: dir, masterSeed: madeUpAccount().seed, found: true })
  id.setupVault({ vmkHex: VAULT_KEY, rawKeyHex: VAULT_KEY })
  const files = () => ['identity.json', 'vault.enc'].map((name) => readFileSync(join(dir, name)))
  const before = files()
  const mine = madeUpAccount()
  assert.throws(() => createIdentity({ storage: dir, masterSeed: mine.seed, found: true }), {
    code: 'vault_locked'
  })
  assert.equal(createIdentity({ storage: dir, masterSeed: mine.seed }).isVaultLocked(), true)
  assert.deepEqual(files(), before)
})

test('Create fails when its words cannot be saved', (t) => {
  const dir = folder(t)
  fillDisk(t, 'identity.json')
  assert.throws(
    () => createIdentity({ storage: dir, masterSeed: madeUpAccount().seed, found: true }),
    { code: 'STATE_FILE_WRITE_FAILED' }
  )
})

test('Create over an account fails when its words cannot be saved, and the account stays', async (t) => {
  const dir = folder(t)
  const first = madeUpAccount()
  const open = (opts) => createNode({ storage: dir, bootstrap: [], lan: false, ...opts })
  await (await open({ masterSeed: first.seed, found: true })).close()

  const endFullDisk = fillDisk(t, 'identity.json')
  await assert.rejects(
    async () => {
      const node = await open({
        masterSeed: madeUpAccount().seed,
        found: true,
        replaceAccount: true
      })
      await node.close()
    },
    { code: 'STATE_FILE_WRITE_FAILED' }
  )
  endFullDisk()

  assert.equal(saved(dir).masterSeed === first.seed, true)
  const node = await open({})
  t.after(() => node.close())
  assert.equal(node.status().channel, first.channel)
  assert.equal(node.status().writer, first.channel)
})

// The options of worklet/worker.js `start` for what an app sends.
function startOptions(storage, { settings, masterSeed = null }) {
  const opts = nodeOptions(
    { ...normalizeAppSettings(settings), masterSeed },
    { trackersDir: storage, defaultFolder: 'node' }
  )
  return { ...opts, storage, found: Boolean(settings.found), bootstrap: [], lan: false }
}

const created = (a) => ({ tracker: a.channel, mnemonic: a.mnemonic, found: true })

// ios/App/Models.swift `Settings.json`. The iPhone never names the channel, so its Create looks like a link.
const iPhoneSettings = {
  tracker: '',
  mnemonic: '',
  sources: [],
  relayThrough: [],
  bootstrap: [],
  lanDiscovery: true,
  privateRouting: false,
  cacheMaxGb: 10,
  configured: false
}

// `create`: the first start. `later`: every start after it, from the saved settings.
const APPS = {
  // ios/App/AppModel.swift confirmNewChannelPhraseAndStart
  iPhone: {
    create: (a) => ({ settings: { ...iPhoneSettings, found: true }, masterSeed: a.seed }),
    later: () => ({ settings: { ...iPhoneSettings, configured: true } })
  },
  // android/.../AppModel.kt confirmNewChannelPhraseAndStart and desktop/src/app.rs confirm_new_channel_phrase
  'Android and Mac': {
    create: (a) => ({ settings: created(a) }),
    later: (a) => ({ settings: { tracker: a.channel } })
  }
}
// The apps turn the vault on right after Create. Every later start then opens locked, and the person unlocks it.
function openVault(node, launch) {
  const slot = { vmkHex: VAULT_KEY, slotKind: 'keychain', slotLabel: 'phone' }
  if (launch === 0) return node.setupVault(slot)
  assert.equal(node.vaultStatus().locked, true)
  node.unlockVault({ vmkHex: VAULT_KEY })
}

const CREATES = Object.entries(APPS).flatMap(([app, starts]) => [
  [app, starts, false],
  [`${app}, with a vault`, starts, true]
])
for (const [app, { create, later }, vault] of CREATES) {
  test(`${app}: a created channel publishes at once and after a restart`, async (t) => {
    const dir = folder(t)
    const mine = madeUpAccount()
    const films = []
    for (const [id, sent] of [create(mine), later(mine), later(mine)].entries()) {
      const node = await createNode(startOptions(dir, sent))
      try {
        if (vault) openVault(node, id)
        const { channel, writer, writable } = node.status()
        const own = { channel: mine.channel, writer: mine.channel, writable: true }
        assert.deepEqual({ channel, writer, writable }, own, `start ${id}`)
        await node.accountPut(`watch:${id}`, { id, positionMs: 1, durationMs: 9, updatedAt: 9 })
        assert.ok(await node.accountGet(`watch:${id}`))
        const film = { id: `imdb:tt000010${id}`, title: `Film ${id}` }
        films.push((await node.publish(film, Readable.from([randomBytes(512)]))).key)
        for (const key of films) assert.ok(await node.findEntry(key), `start ${id} lists ${key}`)
      } finally {
        await node.close()
      }
    }
  })
}

test('Create counts for the words sent with it, not for another channel', async (t) => {
  const dir = folder(t)
  const other = madeUpAccount()
  const sent = {
    settings: { tracker: other.channel, found: true },
    masterSeed: madeUpAccount().seed
  }
  const node = await createNode(startOptions(dir, sent))
  t.after(() => node.close())
  assert.equal(node.status().channel, other.channel)
  assert.notEqual(node.status().writer, other.channel)
  assert.notEqual(saved(dir).founded, other.channel)
})

// The production worklet in a process of its own, so that a test can kill it as a phone does: SIGKILL, no shutdown.
// { arm: { file, when, nth } } kills it just before or just after the nth rename onto a file of that name, which is
// where the write of a state file takes effect.
const WORKLET = `
  import fs from 'node:fs'
  import { basename } from 'node:path'
  import { syncBuiltinESMExports } from 'node:module'
  const die = () => process.kill(process.pid, 'SIGKILL')
  let armed = null
  const rename = fs.renameSync
  fs.renameSync = (from, to) => {
    const hit = armed && basename(String(to)) === armed.file && --armed.nth === 0
    if (hit && armed.when === 'before') return die()
    rename(from, to)
    if (hit) die()
  }
  syncBuiltinESMExports()
  const { spawnProductionWorklet } = await import(${JSON.stringify(
    new URL('./worklet-harness.js', import.meta.url).href
  )})
  const worklet = await spawnProductionWorklet()
  process.on('disconnect', () => process.exit())
  process.on('message', async ({ call, params, arm }) => {
    if (arm) armed = arm
    if (call === 'close') {
      await worklet.close()
      process.exit()
    }
    try {
      process.send({ result: call ? await worklet.call(call, params) : {} })
    } catch (err) {
      process.send({ error: err?.message || String(err) })
    }
  })
  process.send({ result: {} })
`

// One device: its data folder, and the runs of its app. A call answers { result } or { error }.
function makeDevice(t) {
  const root = folder(t)
  const bootstrap = testnet.bootstrap.map(({ host, port }) => `${host}:${port}`)
  async function open() {
    const child = spawn(process.execPath, ['--input-type=module', '-e', WORKLET], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    })
    const exited = once(child, 'exit')
    const died = exited.then(() => ({ error: 'worklet died' }))
    const answer = () => Promise.race([once(child, 'message').then(([reply]) => reply), died])
    const ask = (message) => {
      const reply = answer()
      child.send(message)
      return reply
    }
    const kill = async () => {
      child.kill('SIGKILL')
      await exited
    }
    t.after(kill)
    assert.deepEqual(await answer(), { result: {} }, 'the worklet runs')
    return {
      kill,
      call: (call, params = {}) => ask({ call, params }),
      killAt: (arm) => ask({ arm }),
      start: (settings, extra = {}) =>
        ask({
          call: 'start',
          params: {
            trackersDir: root,
            defaultFolder: 'node',
            settings: { lanDiscovery: false, bootstrap, ...settings },
            ...extra
          }
        }),
      async close() {
        child.send({ call: 'close' })
        await exited
      }
    }
  }
  return { dir: join(root, 'node'), open }
}

async function assertFounded(app, { error, result }, channel) {
  assert.equal(error, undefined)
  assert.equal(result.channel, channel, 'the channel of the words opens')
  // A channel that waits for its first record also says `writable`, so only its log and a write that is read back count.
  const { writer, epoch } = (await app.call('identity')).result
  assert.equal(writer, channel, 'this device founded the channel')
  assert.equal((await app.call('rotateEpoch')).error, undefined)
  assert.equal((await app.call('identity')).result.epoch, epoch + 1, 'the channel takes a write')
  const put = await app.call('accountPut', { key: 'prefs:network', value: { a: 1 } })
  assert.equal(put.error, undefined, 'this device founded the account')
}

// An app saves the channel key only after the start answers, so a killed Create leaves it with empty settings.
const NEXT_STARTS = { 'Create again': created, 'a start with empty settings': () => NO_SETTINGS }
// Android starts its engine, which makes an account, before the welcome screen. An iPhone and a Mac do not.
const KILLED_CREATES = [
  { launch: false, nth: 1 },
  { launch: false, nth: 2 },
  { launch: true, nth: 1 }
]
for (const { launch, nth } of KILLED_CREATES) {
  for (const [name, settings] of Object.entries(NEXT_STARTS)) {
    const where = launch ? 'over the account of the first launch' : 'in an empty folder'
    const title = `Create ${where}, killed after save ${nth} of its words, then ${name}`
    test(title, { timeout: 60_000 }, async (t) => {
      const device = makeDevice(t)
      const mine = madeUpAccount()
      const app = await device.open()
      if (launch) assert.equal((await app.start(NO_SETTINGS)).error, undefined)
      await app.killAt({ file: 'identity.json', when: 'after', nth })
      const start = await app.start(created(mine))
      // An engine that saves everything at once has no second save: the kill then follows the start.
      if (start.result) await app.kill()
      else assert.equal(start.error, 'worklet died')
      assert.equal(saved(device.dir).masterSeed === mine.seed, true, 'the words are on disk')

      const again = await device.open()
      await assertFounded(again, await again.start(settings(mine)), mine.channel)
      await again.close()
    })
  }
}

async function makeVaultDevice(t) {
  const device = makeDevice(t)
  const first = madeUpAccount()
  const app = await device.open()
  await assertFounded(app, await app.start(created(first)), first.channel)
  const { result } = await app.call('vaultSetup', { rawKeyHex: VAULT_KEY })
  return { device, first, app, vaultKey: result?.vmkHex || VAULT_KEY }
}

test('Create over a locked vault fails, and its account stays', { timeout: 60_000 }, async (t) => {
  const { device, first, app, vaultKey } = await makeVaultDevice(t)
  await app.close()
  // The app lost its settings, so it shows the welcome screen and has no vault key.
  const locked = await device.open()
  const { error } = await locked.start(created(madeUpAccount()))
  assert.match(error || 'started', /Vault is locked/)
  await locked.close()
  const unlocked = await device.open()
  await assertFounded(unlocked, await unlocked.start(NO_SETTINGS, { vaultKey }), first.channel)
  await unlocked.close()
})

// A vault keeps the words in one file and the founder record in another. The record is written first, so the account
// changes with vault.enc. `opens`: the account of the next start.
const KILLED_VAULT_CREATES = [
  { file: 'identity.json', when: 'before', opens: 'first' },
  { file: 'identity.json', when: 'after', opens: 'first' },
  { file: 'vault.enc', when: 'before', opens: 'first' },
  { file: 'vault.enc', when: 'after', opens: 'mine' }
]
for (const { file, when, opens } of KILLED_VAULT_CREATES) {
  const title = `Create over a vault, killed ${when} the save of ${file}: the next start owns the ${opens} account`
  test(title, { timeout: 60_000 }, async (t) => {
    const { device, first, app, vaultKey } = await makeVaultDevice(t)
    const accounts = { first, mine: madeUpAccount() }
    await app.killAt({ file, when, nth: 1 })
    const { error } = await app.start(created(accounts.mine), { vaultKey, replaceAccount: true })
    assert.equal(error, 'worklet died')

    const again = await device.open()
    const { channel } = accounts[opens]
    await assertFounded(again, await again.start(NO_SETTINGS, { vaultKey }), channel)
    await again.close()
    assert.equal(saved(device.dir).founded, channel)
    assert.equal(existsSync(join(device.dir, 'vault.enc')), true)
  })
}

// The same two files as a Create that was killed there, but another device founded this channel and writes its log.
test(
  'words that link a device over a vault, killed after the save of vault.enc: the next start keeps its own log',
  { timeout: 60_000 },
  async (t) => {
    const { device, app, vaultKey } = await makeVaultDevice(t)
    const theirs = madeUpAccount()
    await app.killAt({ file: 'vault.enc', when: 'after', nth: 1 })
    const words = { tracker: '', mnemonic: theirs.mnemonic }
    const { error } = await app.start(words, { vaultKey, replaceAccount: true })
    assert.equal(error, 'worklet died')

    const again = await device.open()
    const { result } = await again.start(NO_SETTINGS, { vaultKey })
    assert.equal(result?.channel, theirs.channel, 'the channel of the words opens')
    const { writer } = (await again.call('identity')).result
    assert.notEqual(writer, theirs.channel, 'a linked device never writes the log of the creator')
    await again.close()
    assert.notEqual(saved(device.dir).founded, theirs.channel)
  }
)

// A start with a locked vault may open only the channel of the account in vault.enc. `founded` in identity.json can
// still name the account this device had before the link: the two files then disagree, and `founded` decides nothing.
// Only the store can say which channel this device holds: blocks of the vault's channel mean the account is here.
async function linkedOverVault(t, { killed, found = false }) {
  const { device, first, app, vaultKey } = await makeVaultDevice(t)
  const theirs = madeUpAccount()
  const words = found ? created(theirs) : { tracker: '', mnemonic: theirs.mnemonic }
  if (killed) {
    await app.killAt({ file: 'vault.enc', when: 'after', nth: 1 })
    const { error } = await app.start(words, { vaultKey, replaceAccount: true })
    assert.equal(error, 'worklet died')
  } else {
    assert.equal((await app.start(words, { vaultKey, replaceAccount: true })).error, undefined)
    await app.close()
  }
  return { device, first, theirs, vaultKey }
}

// R1b: the link finished and the app lost its settings, so the next start has no vault key. The store holds no block
// of the linked channel yet.
test(
  'a locked start over a vault opens no channel while the vault and the founder record disagree',
  { timeout: 60_000 },
  async (t) => {
    const { device, first, theirs, vaultKey } = await linkedOverVault(t, { killed: false })
    const locked = await device.open()
    const { result, error } = await locked.start(NO_SETTINGS)
    assert.equal(error, undefined)
    assert.notEqual(
      result?.channel,
      first.channel,
      'the channel of the account before the link never opens'
    )
    assert.equal(result?.channel, theirs.channel, 'the vault names the channel of the account')
    assert.equal(result?.writable, false, 'nothing is written while the vault is locked')
    assert.equal(
      result?.channelProblem,
      'waits-for-channel-copy',
      'the app can say why nothing shows'
    )

    // The unlock decides: the vault holds the words of the link.
    assert.equal((await locked.call('vaultUnlock', { vmkHex: vaultKey })).error, undefined)
    const after = (await locked.call('identity')).result
    assert.equal(
      after.channel,
      theirs.channel,
      'the channel of the account in vault.enc opens after the unlock'
    )
    assert.notEqual(
      after.writer,
      theirs.channel,
      'a linked device never writes the log of the creator'
    )
    await locked.close()
  }
)

// R1a: the link was killed between the two files of the vault. vault.enc holds the new words, identity.json the mark
// of the account before.
test(
  'the same after a kill between the founder record and the vault of a link',
  { timeout: 60_000 },
  async (t) => {
    const { device, first, theirs, vaultKey } = await linkedOverVault(t, { killed: true })
    const locked = await device.open()
    const { result, error } = await locked.start(NO_SETTINGS)
    assert.equal(error, undefined)
    assert.notEqual(
      result?.channel,
      first.channel,
      'the channel of the account before the link never opens'
    )
    assert.equal(result?.channel, theirs.channel, 'the vault names the channel of the account')
    assert.equal(result?.writable, false, 'nothing is written while the vault is locked')
    assert.equal(
      result?.channelProblem,
      'waits-for-channel-copy',
      'the app can say why nothing shows'
    )

    assert.equal((await locked.call('vaultUnlock', { vmkHex: vaultKey })).error, undefined)
    const after = (await locked.call('identity')).result
    assert.equal(
      after.channel,
      theirs.channel,
      'the channel of the account in vault.enc opens after the unlock'
    )
    assert.notEqual(
      after.writer,
      theirs.channel,
      'a linked device never writes the log of the creator'
    )
    await locked.close()
  }
)

test(
  'two locked starts after a killed Create over a vault write nothing and same-process unlock founds the new channel',
  { timeout: 60_000 },
  async (t) => {
    const { device, first, theirs, vaultKey } = await linkedOverVault(t, {
      killed: true,
      found: true
    })
    const firstLocked = await device.open()
    const firstStart = await firstLocked.start(NO_SETTINGS)
    assert.equal(firstStart.error, undefined)
    assert.notEqual(
      firstStart.result?.channel,
      first.channel,
      'the channel of the account before Create never opens'
    )
    assert.equal(
      firstStart.result?.channel,
      theirs.channel,
      'the vault names the channel of the account'
    )
    assert.equal(firstStart.result?.writer, '', 'no core or local log is opened while locked')
    assert.equal(firstStart.result?.writable, false, 'nothing is written while the vault is locked')
    assert.equal(
      firstStart.result?.channelProblem,
      'waits-for-vault-unlock',
      'the app can say why nothing shows while locked'
    )
    await firstLocked.close()

    const afterFirstLocked = await blocksOf(device.dir, [first.channel, theirs.channel])
    assert.equal(
      afterFirstLocked[theirs.channel],
      'no log',
      'nothing for the new channel is written to the store while locked'
    )
    assert.ok(afterFirstLocked[first.channel] > 0, 'the log of the old account stays untouched')

    const secondLocked = await device.open()
    const secondStart = await secondLocked.start(NO_SETTINGS)
    assert.equal(secondStart.error, undefined)
    assert.equal(secondStart.result?.channel, theirs.channel)
    assert.equal(secondStart.result?.writer, '')
    assert.equal(secondStart.result?.writable, false)
    assert.equal(secondStart.result?.channelProblem, 'waits-for-vault-unlock')

    assert.equal((await secondLocked.call('vaultUnlock', { vmkHex: vaultKey })).error, undefined)
    const afterUnlock = await secondLocked.call('status')
    assert.equal(afterUnlock.result?.writable, true, 'unlock opens the new channel writable')
    assert.equal(afterUnlock.result?.channelProblem, '', 'the locked problem clears on unlock')
    await assertFounded(secondLocked, afterUnlock, theirs.channel)
    await secondLocked.close()

    const afterPublish = await blocksOf(device.dir, [theirs.channel])
    assert.ok(afterPublish[theirs.channel] > 0, 'the genesis log holds the published records')
  }
)

test(
  'a deferred locked start starts its mirror host and derives the same HiveRelay publisher key after same-process unlock',
  { timeout: 60_000 },
  async (t) => {
    const { device, theirs, vaultKey } = await linkedOverVault(t, {
      killed: true,
      found: true
    })
    const lockedNode = await createNode({ storage: device.dir, bootstrap: testnet.bootstrap })
    t.after(() => lockedNode.close().catch(() => {}))
    // Compare a boolean: a failed comparison with a live channel prints its whole object graph and runs out of memory.
    assert.equal(
      Boolean(lockedNode.channel),
      false,
      'deferred locked start has no live channel yet'
    )
    assert.equal(lockedNode.status().channelProblem, 'waits-for-vault-unlock')

    const api = await openPeerApi({
      node: lockedNode,
      storage: device.dir,
      preferredPort: 0,
      listen: true
    })
    t.after(() => api.close().catch(() => {}))

    const getHiverelay = async (baseUrl) => {
      for (let i = 0; i < 40; i++) {
        const res = await fetch(`${baseUrl}/v1/plugins`)
        const { plugins = [] } = await res.json()
        const hr = plugins.find((p) => p.name === 'hiverelay-seed')
        if (hr) return hr
        await new Promise((r) => setTimeout(r, 50))
      }
      return null
    }

    const whileLocked = await getHiverelay(api.url)
    assert.ok(whileLocked, 'mirror host starts while deferred and exposes hiverelay-seed')
    assert.equal(
      whileLocked.publisherPubkey,
      '',
      'does not fall back to store.primaryKey while deferred'
    )

    const unlockRes = await fetch(`${api.url}/v1/vault/unlock`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ vmkHex: vaultKey })
    })
    assert.equal(unlockRes.status, 200, 'HTTP vault unlock succeeds')
    assert.ok(lockedNode.channel, 'node.channel getter reflects the live channel after unlock')
    assert.equal(lockedNode.channel.writable, true, 'channel opens writable in the creator log')
    assert.equal(lockedNode.status().writer, theirs.channel)

    const afterUnlock = await getHiverelay(api.url)
    assert.match(
      afterUnlock.publisherPubkey,
      /^[0-9a-f]{64}$/,
      'publisher key derived after unlock'
    )

    await api.close()
    await lockedNode.close()

    // Normal unlocked start on the same folder must derive the exact same publisher key.
    const unlockedNode = await createNode({
      storage: device.dir,
      vaultKey,
      bootstrap: testnet.bootstrap
    })
    t.after(() => unlockedNode.close().catch(() => {}))
    const unlockedApi = await openPeerApi({
      node: unlockedNode,
      storage: device.dir,
      preferredPort: 0,
      listen: true
    })
    t.after(() => unlockedApi.close().catch(() => {}))
    const normal = await getHiverelay(unlockedApi.url)
    assert.equal(
      afterUnlock.publisherPubkey,
      normal?.publisherPubkey,
      'deferred-then-unlocked publisher key equals normal unlocked start key'
    )
    await unlockedApi.close()
    await unlockedNode.close()
  }
)

test(
  'a locked start after a killed Create over a vault opens no old account and an unlocked restart founds the new one',
  { timeout: 60_000 },
  async (t) => {
    const { device, first, theirs, vaultKey } = await linkedOverVault(t, {
      killed: true,
      found: true
    })
    const locked = await device.open()
    const { result, error } = await locked.start(NO_SETTINGS)
    assert.equal(error, undefined)
    assert.notEqual(
      result?.channel,
      first.channel,
      'the channel of the account before Create never opens'
    )
    assert.equal(result?.channel, theirs.channel, 'the vault names the channel of the account')
    assert.equal(result?.writer, '', 'no core or local log is opened while locked')
    assert.equal(result?.writable, false, 'nothing is written while the vault is locked')
    assert.equal(result?.channelProblem, 'waits-for-vault-unlock')
    await locked.close()

    const whileLocked = await blocksOf(device.dir, [theirs.channel])
    assert.equal(whileLocked[theirs.channel], 'no log')

    const unlocked = await device.open()
    await assertFounded(unlocked, await unlocked.start(NO_SETTINGS, { vaultKey }), theirs.channel)
    await unlocked.close()
  }
)

// The blocks of the named channels as the store holds them, read after every writer of the folder has stopped.
async function blocksOf(dir, keys) {
  const load = (path) => import(new URL(path, import.meta.url).href)
  const { openCorestore } = await load('../src/node/corestore-open.js')
  const { LOCAL_DB_CF } = await load('../src/node/local-db.js')
  const { default: crypto } = await import('hypercore-crypto')
  const { store } = await openCorestore(join(dir, 'corestore'), { columnFamilies: [LOCAL_DB_CF] })
  const out = {}
  for (const hex of keys) {
    const key = Buffer.from(hex, 'hex')
    if (!(await store.storage.hasCore(crypto.discoveryKey(key)))) {
      out[hex] = 'no log'
      continue
    }
    const core = store.get({ key, active: false })
    await core.ready()
    out[hex] = core.length
    await core.close()
  }
  await store.close()
  return out
}

// Control: one account, the vault and the founder record name the same channel. Its library shows while locked.
test('a locked start of one account still opens its channel', { timeout: 60_000 }, async (t) => {
  const { device, first, app } = await makeVaultDevice(t)
  await app.close()
  const locked = await device.open()
  const { result, error } = await locked.start(NO_SETTINGS)
  assert.equal(error, undefined)
  assert.equal(
    result?.channel,
    first.channel,
    'the channel of the account shows while the vault is locked'
  )
  assert.equal(
    result?.channelProblem,
    '',
    'the library of the account shows, so there is no copy to wait for'
  )
  const identity = (await locked.call('identity')).result
  assert.equal(identity.founded, first.channel)
  // This device founded the channel, so autobee reads its own log out of the channel itself: the log of the founder
  // is the channel core. The start is by key, and the same log answers on every start.
  assert.equal(
    identity.writer,
    result.channel,
    'the log of this device is the channel core, because the channel was founded here'
  )
  assert.equal(
    result?.writable,
    true,
    'the founder keeps its own channel writable while the vault is locked'
  )
  const cores = (await locked.call('storageBreakdown')).result?.cores?.total
  await locked.close()

  const again = await device.open()
  const second = await again.start(NO_SETTINGS)
  assert.equal(second.result?.channel, first.channel)
  assert.equal((await again.call('identity')).result.writer, identity.writer, 'the same own log')
  assert.equal(
    (await again.call('storageBreakdown')).result?.cores?.total,
    cores,
    'a locked start adds no log'
  )
  await again.close()
})

// The open of a locked start must not leave a new own log behind, also when the vault's channel has no block here:
// a channel opened by key holds a waiting log of length 0 that this device never writes. `channel:primary` would hold
// a channel of its own instead, and its own log is the channel key itself.
test(
  'a locked start over a vault whose channel has no block here leaves no own log of this device',
  { timeout: 60_000 },
  async (t) => {
    const { device, theirs } = await linkedOverVault(t, { killed: false })
    const locked = await device.open()
    const { result, error } = await locked.start(NO_SETTINGS)
    assert.equal(error, undefined)
    assert.equal(result?.channel, theirs.channel)
    const identity = (await locked.call('identity')).result
    assert.notEqual(
      identity.writer,
      result.channel,
      'no channel of this device was founded: the vault channel is opened by key'
    )
    const cores = (await locked.call('storageBreakdown')).result?.cores?.total
    await locked.close()

    const again = await device.open()
    const second = await again.start(NO_SETTINGS)
    assert.equal(second.result?.channel, theirs.channel)
    assert.equal((await again.call('identity')).result.writer, identity.writer, 'the same own log')
    assert.equal(
      (await again.call('storageBreakdown')).result?.cores?.total,
      cores,
      'a locked start adds no log'
    )
    await again.close()
  }
)

// A kill between the open and the unlock of the mixed folder: the next start opens the vault account again and
// nothing of the account before the link was moved or deleted.
test(
  'a kill between the open and the unlock of the mixed folder leaves the vault account whole',
  { timeout: 60_000 },
  async (t) => {
    const { device, first, theirs, vaultKey } = await linkedOverVault(t, { killed: false })
    const locked = await device.open()
    const { result } = await locked.start(NO_SETTINGS)
    assert.equal(result?.channel, theirs.channel)
    await locked.kill()

    const again = await device.open()
    const second = await again.start(NO_SETTINGS)
    assert.equal(second.error, undefined)
    assert.equal(second.result?.channel, theirs.channel, 'the vault account opens after the kill')
    assert.equal(second.result?.writable, false)
    assert.equal((await again.call('vaultUnlock', { vmkHex: vaultKey })).error, undefined)
    const after = (await again.call('identity')).result
    assert.equal(after.channel, theirs.channel)
    assert.notEqual(
      after.writer,
      theirs.channel,
      'a linked device never writes the log of the creator'
    )
    await again.close()

    assert.equal(
      saved(device.dir).founded,
      first.channel,
      'the founder record of the account stays'
    )
    assert.equal(existsSync(join(device.dir, 'vault.enc')), true)
    const blocks = await blocksOf(device.dir, [first.channel, theirs.channel])
    assert.ok(blocks[first.channel] > 0, 'the log of the account before the link is still there')
  }
)
