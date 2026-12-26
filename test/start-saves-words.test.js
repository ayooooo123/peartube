// The words of a start reach the disk before any store opens, or the start fails. The app drops the words once the
// start answers, and after a kill the next start knows only what the disk holds.
// The two tests that take a read-only folder (chmod 0o500) skip as root: root writes through the mode, so the write
// that has to fail succeeds and the test would pass for the wrong reason. Every other run takes them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed, generateRecoveryPhrase } from '../src/mnemonic.js'
import { createIdentity } from '../src/node/identity.js'

// The base of this PR keeps the seed parsing in `identity.js`; this branch moves it to `seed-input.js`. Load
// whichever of the two the tree holds, so the proof gate can run this file on the base as well.
let seedInput = null
try {
  seedInput = await import('../src/node/seed-input.js')
} catch (err) {
  void err
}
const { seedHexFromMnemonic } = seedInput ?? (await import('../src/node/identity.js'))

// The production worklet runs in a process of its own, so that a kill is a SIGKILL, no shutdown. The child program is
// written beside each device at run time: the proof gate runs the base of the PR, which holds none of this file's new
// files, so the test carries its own scaffolding instead of importing a helper that the base does not have.
const HARNESS = new URL('./worklet-harness.js', import.meta.url).href
const CHILD = `// Messages: { call, params } answers { result } or { error }; { arm: { file, when, nth } } kills the process
// just before or just after the nth rename onto a file of that name, which is where a state file's write takes effect.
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

const { spawnProductionWorklet } = await import(${JSON.stringify(HARNESS)})
const worklet = await spawnProductionWorklet()

process.on('message', async ({ call, params, arm }) => {
  if (arm) {
    armed = { nth: 1, when: 'after', ...arm }
    return process.send({ result: true })
  }
  if (call === 'close') {
    await worklet.close()
    return process.exit(0)
  }
  if (call === 'events') return process.send({ result: worklet.events })
  try {
    process.send({ result: (await worklet.call(call, params)) ?? null })
  } catch (err) {
    process.send({ error: err?.message || String(err) })
  }
})
process.send({ result: 'ready' })
`

function madeUpAccount(name) {
  const { mnemonic } = generateRecoveryPhrase(12)
  const seed = seedHexFromMnemonic(mnemonic)
  return { name, mnemonic, seed, channel: deriveIdentityFromSeed(seed).channelKey }
}

async function spawnWorklet(program) {
  const child = fork(program, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal)))
  let turn = Promise.resolve()
  const answer = () =>
    new Promise((resolve, reject) => {
      const done = (fn, value) => {
        child.off('message', onMessage)
        child.off('exit', onExit)
        fn(value)
      }
      const onMessage = (m) =>
        m.error ? done(reject, new Error(m.error)) : done(resolve, m.result)
      const onExit = () => done(reject, Object.assign(new Error('worklet died'), { died: true }))
      child.on('message', onMessage)
      child.on('exit', onExit)
    })
  const ask = (msg) => {
    const next = turn.then(() => {
      const res = answer()
      child.send(msg)
      return res
    })
    turn = next.catch(() => {})
    return next
  }
  await answer()
  return {
    call: (call, params = {}) => ask({ call, params }),
    arm: (arm) => ask({ arm }),
    exited,
    async kill() {
      child.kill('SIGKILL')
      await exited
    },
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.send({ call: 'close' })
      await exited
    }
  }
}

async function makeDevice(t, bootstrap) {
  const root = mkdtempSync(join(tmpdir(), 'pt-start-account-'))
  const dir = mkdtempSync(join(tmpdir(), 'pt-worklet-child-'))
  const program = join(dir, 'worklet-child.mjs')
  writeFileSync(program, CHILD)
  const running = new Set()
  t.after(async () => {
    for (const w of running) await w.kill()
    rmSync(root, { recursive: true, force: true })
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    bootstrap,
    identityFile: join(root, 'node', 'identity.json'),
    settingsJson: {},
    async open() {
      const w = await spawnWorklet(program)
      running.add(w)
      w.exited.then(() => running.delete(w))
      w.start = (settings, extra = {}) =>
        w.call('start', {
          trackersDir: root,
          defaultFolder: 'node',
          settings: { lanDiscovery: false, bootstrap, ...settings },
          ...extra
        })
      return w
    },
    saved: () => JSON.parse(readFileSync(join(root, 'node', 'identity.json'), 'utf8'))
  }
}

async function makeNet(t) {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  return testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
}

const KEY = 'ab'.repeat(32)

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-start-words-'))
  t.after(() => {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
const saved = (dir) => {
  const file = join(dir, 'identity.json')
  // The base of this PR writes no identity file for these starts. Say so as an assertion: a bare read ends the
  // base run with ENOENT, and the proof gate reads that as a second failure beside the assertions.
  assert.equal(existsSync(file), true, 'the start saves the identity file')
  return JSON.parse(readFileSync(file, 'utf8'))
}

test('new words are saved when the identity opens, and only the mark makes them a new channel', (t) => {
  const mine = madeUpAccount('mine')
  const created = folder(t)
  createIdentity({ storage: created, masterSeed: mine.seed, found: true })
  assert.equal(saved(created).masterSeed === mine.seed, true)
  assert.equal(saved(created).newChannel, mine.channel)

  const typed = folder(t)
  createIdentity({ storage: typed, masterSeed: mine.seed })
  assert.equal(saved(typed).masterSeed === mine.seed, true)
  assert.equal(saved(typed).newChannel, undefined)
})

test('a store without an identity is not an empty folder: nothing is saved before it opens', (t) => {
  for (const store of ['corestore', 'account-store']) {
    const dir = folder(t)
    mkdirSync(join(dir, store))
    createIdentity({ storage: dir, masterSeed: madeUpAccount('mine').seed, found: true })
    assert.equal(existsSync(join(dir, 'identity.json')), false, store)
  }
})

test('an unreadable identity is refused and stays byte for byte', (t) => {
  const dir = folder(t)
  writeFileSync(join(dir, 'identity.json'), '{"masterSeed":')
  assert.throws(
    () => createIdentity({ storage: dir, masterSeed: madeUpAccount('mine').seed, found: true }),
    { code: 'IDENTITY_UNREADABLE' }
  )
  assert.equal(readFileSync(join(dir, 'identity.json'), 'utf8'), '{"masterSeed":')
})

test('a locked vault takes no words: Create fails, a start with typed words opens locked', (t) => {
  const dir = folder(t)
  const id = createIdentity({ storage: dir, masterSeed: madeUpAccount('first').seed, found: true })
  id.setupVault({ vmkHex: KEY, rawKeyHex: KEY })
  const files = ['identity.json', 'vault.enc'].map((name) => join(dir, name))
  const read = () => files.map((file) => readFileSync(file, 'utf8'))
  const before = read()
  const mine = madeUpAccount('mine')
  assert.throws(() => createIdentity({ storage: dir, masterSeed: mine.seed, found: true }), {
    code: 'vault_locked'
  })
  assert.deepEqual(read(), before)
  assert.equal(createIdentity({ storage: dir, masterSeed: mine.seed }).isVaultLocked(), true)
  assert.deepEqual(read(), before)
})

test(
  'Create over a locked vault never answers with a channel whose words nobody saved',
  { timeout: 60_000 },
  async (t) => {
    const device = await makeDevice(t, await makeNet(t))
    const first = madeUpAccount('first')
    const app = await device.open()
    await app.start({ tracker: first.channel, mnemonic: first.mnemonic, found: true })
    const setup = await app.call('vaultSetup', { rawKeyHex: KEY })
    await app.close()

    // The app lost its settings, so it shows the welcome screen and has no vault key.
    const again = await device.open()
    const mine = madeUpAccount('mine')
    await assert.rejects(
      again.start({ tracker: mine.channel, mnemonic: mine.mnemonic, found: true }),
      /Vault is locked/
    )
    await again.close()

    const unlocked = await device.open()
    const report = await unlocked.start(
      { tracker: '', mnemonic: '' },
      { vaultKey: setup.vmkHex || KEY }
    )
    assert.equal(report.channel, first.channel)
    assert.equal(report.writable, true)
    await unlocked.close()
  }
)

test('a start whose words cannot be saved fails', { skip: process.getuid?.() === 0 }, (t) => {
  const dir = folder(t)
  // The marker is there already, so the words are the first write.
  createIdentity({ storage: dir })
  chmodSync(dir, 0o500)
  assert.throws(() =>
    createIdentity({ storage: dir, masterSeed: madeUpAccount('mine').seed, found: true })
  )
})

test(
  'a start whose words cannot replace the account of the folder fails, and the folder keeps that account',
  { skip: process.getuid?.() === 0 },
  async (t) => {
    const dir = folder(t)
    const first = madeUpAccount('first')
    const open = (a, replaceAccount = false) =>
      createNode({
        storage: dir,
        bootstrap: [],
        lan: false,
        masterSeed: a.seed,
        found: true,
        replaceAccount
      })
    await (await open(first)).close()
    chmodSync(dir, 0o500)
    await assert.rejects(async () => {
      const node = await open(madeUpAccount('mine'), true)
      await node.close()
    })
    assert.equal(saved(dir).masterSeed === first.seed, true)
    chmodSync(dir, 0o700)
    const node = await createNode({ storage: dir, bootstrap: [], lan: false })
    t.after(() => node.close())
    assert.equal(node.status().channel, first.channel)
    assert.equal(node.status().writable, true)
  }
)

const vaultStart = (a, vaultKey) => [
  { tracker: a.channel, mnemonic: a.mnemonic, found: true },
  { vaultKey, replaceAccount: true }
]

// [the write that the kill follows or precedes, the account that the next start must open]
// identity.json gets the founder mark before vault.enc gets the seed, so the account changes with vault.enc.
const VAULT_KILLS = [
  [{ file: 'identity.json', when: 'before', nth: 1 }, 'first'],
  [{ file: 'identity.json', when: 'after', nth: 1 }, 'first'],
  [{ file: 'vault.enc', when: 'before', nth: 1 }, 'first'],
  [{ file: 'vault.enc', when: 'after', nth: 1 }, 'mine']
]
for (const [kill, opens] of VAULT_KILLS) {
  test(
    `Create over a vault, killed ${kill.when} write ${kill.nth} of ${kill.file}: the next start owns the ${opens} account`,
    { timeout: 60_000 },
    async (t) => {
      const device = await makeDevice(t, await makeNet(t))
      const accounts = { first: madeUpAccount('first'), mine: madeUpAccount('mine') }
      const app = await device.open()
      await app.start({
        tracker: accounts.first.channel,
        mnemonic: accounts.first.mnemonic,
        found: true
      })
      await app.call('accountPut', { key: 'prefs:network', value: { a: 1 } })
      const setup = await app.call('vaultSetup', { rawKeyHex: KEY })
      const vaultKey = setup.vmkHex || KEY
      await app.arm(kill)
      await assert.rejects(app.start(...vaultStart(accounts.mine, vaultKey)), /worklet died/)

      const again = await device.open()
      const report = await again.start({ tracker: '', mnemonic: '' }, { vaultKey })
      const name = Object.keys(accounts).find((key) => accounts[key].channel === report.channel)
      assert.equal(name, opens)
      assert.equal(report.writable, true, 'this device founded the channel')
      await again.call('accountPut', { key: 'prefs:network', value: { a: 2 } })
      await again.close()

      const record = JSON.parse(readFileSync(device.identityFile, 'utf8'))
      assert.equal(record.founded, accounts[opens].channel)
      assert.equal(existsSync(join(dirname(device.identityFile), 'vault.enc')), true)
    }
  )
}
