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

test('words that link a device are saved only once its store is open', (t) => {
  // A start that finds saved words and no store opens the log of the creator, where a linked device must not write.
  const dir = folder(t)
  createIdentity({ storage: dir, masterSeed: madeUpAccount().seed })
  assert.equal(existsSync(join(dir, 'identity.json')), false)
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
      const node = await open({ masterSeed: madeUpAccount().seed, found: true })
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

// A vault keeps the words in one file and the founder record in another. `opens`: the account of the next start.
const KILLED_VAULT_CREATES = [
  { file: 'vault.enc', when: 'before', opens: 'first' },
  { file: 'vault.enc', when: 'after', opens: 'mine' },
  { file: 'identity.json', when: 'before', opens: 'mine' },
  { file: 'identity.json', when: 'after', opens: 'mine' }
]
for (const { file, when, opens } of KILLED_VAULT_CREATES) {
  const title = `Create over a vault, killed ${when} the save of ${file}: the next start owns the ${opens} account`
  test(title, { timeout: 60_000 }, async (t) => {
    const { device, first, app, vaultKey } = await makeVaultDevice(t)
    const accounts = { first, mine: madeUpAccount() }
    await app.killAt({ file, when, nth: 1 })
    const { error } = await app.start(created(accounts.mine), { vaultKey })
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
    const { error } = await app.start({ tracker: '', mnemonic: theirs.mnemonic }, { vaultKey })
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
