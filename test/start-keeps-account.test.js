// A phrase, seed or channel key left in an app's settings.json must never replace the account saved on the device.
// Every case drives the production worklet with the calls that an app makes, in the app's order, and a kill is a
// SIGKILL of the worklet's process. Accounts are made up; a failure names an account, never a seed or a phrase.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { deriveIdentityFromSeed, formatAccessUri, generateRecoveryPhrase } from '../src/mnemonic.js'

// The base of this PR keeps the seed parsing in `identity.js`; this branch moves it to `seed-input.js`. Load
// whichever of the two the tree holds, so the proof gate can run this file on the base as well.
let seedInput = null
try {
  seedInput = await import('../src/node/seed-input.js')
} catch (err) {
  void err
}
const { seedHexFromMnemonic } = seedInput ?? (await import('../src/node/identity.js'))

// This file carries its own scaffolding rather than a shared test helper: it must run on the tree it ships with, and
// the helper it once imported is not on every one. Accounts are made up; a failure names an account, never a seed.
// The production worklet's child program is therefore written beside each device at run time.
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

// The production worklet runs in a process of its own, so that a kill is a SIGKILL.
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

const nameOf = (seed, ...accounts) =>
  accounts.find((a) => a.seed === seed)?.name || (seed ? 'unknown account' : 'no account')

async function makeNet(t) {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  return testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
}

// v0.5.0 kept the phrase typed into Settings in settings.json; a newer app still loads it from there.
async function deviceWithOldPhrase(t, old) {
  const device = await makeDevice(t, await makeNet(t))
  device.settingsJson = { tracker: old.channel, mnemonic: old.mnemonic }
  const app = await device.open()
  await app.start(device.settingsJson)
  assert.equal(nameOf(device.saved().masterSeed, old), 'old', 'the device starts with its account')
  return { device, app }
}

// The calls and settings saves of each app, in its order. `save` is the app's settings.json write; `sent` is a call that
// answers only when another device of the account admits this one, and none is online here.
const claim = (secret) => ({
  name: 'claimDevice',
  run: (s) => s.app.call('claimDevice', secret(s.next))
})
const claimSent = (secret) => ({ ...claim(secret), name: 'second claimDevice', sent: true })
const save = (settings) => ({
  name: 'settings save',
  run: (s) => {
    s.device.settingsJson = settings(s.next)
  }
})
const start = (settings, extra = () => ({})) => ({
  name: 'start',
  run: (s) => s.app.start(settings(s.next), extra(s.next))
})
const seedOf = (a) => ({ masterSeed: a.seed })
const phraseOf = (a) => ({ mnemonic: a.mnemonic })
const linked = (a) => ({ tracker: a.channel, mnemonic: '' })
const unnamed = () => ({ tracker: '', mnemonic: '' })

const asked = (secret) => (a) => ({ ...secret(a), replaceAccount: true })

// Every app: the engine saves the account, then the app its settings, then the claim that may wait for another device.
const ORDERS = {
  link: [start(linked, asked(seedOf)), save(linked), claimSent(seedOf)],
  'iPhone, restore': [
    start(unnamed, asked(seedOf)),
    start(linked, asked(seedOf)),
    save(linked),
    claimSent(seedOf)
  ],
  'restore from typed words': [
    start(
      (a) => ({ tracker: '', mnemonic: a.mnemonic }),
      asked(() => ({}))
    ),
    save(linked),
    claimSent(phraseOf)
  ]
}

// The orders of the apps before this rule. None of them sends the mark.
const OLD_ORDERS = {
  // AppModel.kt applyLinkedAccount
  'Android phone, link': [claim(seedOf), start(linked, seedOf), claimSent(seedOf), save(linked)],
  // AppModel.kt applyLinkedAccount with a typed phrase and no seed
  'Android phone, restore': [
    claim(phraseOf),
    start((a) => ({ tracker: a.channel, mnemonic: a.mnemonic })),
    claimSent(phraseOf),
    save(linked)
  ],
  // AppModel.swift applyLinkedAccount
  'iPhone, link': [save(linked), start(linked, seedOf), claimSent(seedOf)],
  // AppModel.swift applyLinkedAccount, channel not known yet
  'iPhone, restore': [
    save(unnamed),
    start((a) => ({ tracker: '', mnemonic: a.mnemonic }), seedOf),
    save(linked),
    start(linked, seedOf),
    claimSent(seedOf)
  ],
  // app.rs complete_account_link
  'Mac, link': [save(linked), start(linked, seedOf), claimSent(seedOf)],
  'Mac, restore': [
    save(linked),
    start((a) => ({ tracker: a.channel, mnemonic: a.mnemonic })),
    claimSent(phraseOf)
  ]
}

async function runUntil(s, steps, last) {
  for (const [i, step] of steps.entries()) {
    if (i > last) return
    const done = Promise.resolve(step.run(s))
    if (!step.sent) await done
    else {
      done.catch(() => {})
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
  }
}

// The account on disk at the kill is the account after the next start, whatever settings.json still says.
async function restartKeepsAccount({ device, old, next }, { whole = true } = {}) {
  const atKill = nameOf(device.saved().masterSeed, old, next)
  assert.notEqual(atKill, 'unknown account')
  const again = await device.open()
  const report = await again.start(device.settingsJson)
  assert.equal(nameOf(device.saved().masterSeed, old, next), atKill, 'the saved account stays')
  const own = atKill === 'old' ? old : next
  assert.equal(report.accountChannel === own.channel, true, 'the status names the saved account')
  if (whole) assert.equal(report.channel === own.channel, true, 'account and channel are one')
  await again.close()
  return atKill
}

function killCase(name, body) {
  test(name, { timeout: 60_000 }, async (t) => {
    const old = madeUpAccount('old')
    const next = madeUpAccount('new')
    await body({ ...(await deviceWithOldPhrase(t, old)), old, next })
  })
}

killCase('a link rejected by the peer API reopens the previous account', async (s) => {
  // The peer API reads its own settings only after the node and its channel opened.
  const file = join(dirname(s.device.identityFile), 'settings.json')
  writeFileSync(file, '{')
  await assert.rejects(s.app.start(linked(s.next), asked(seedOf)(s.next)), /settings\.json/)
  writeFileSync(file, '{}')
  await s.app.close()
  assert.equal(await restartKeepsAccount(s), 'old')
})

for (const [order, steps] of Object.entries(ORDERS)) {
  for (const [last, step] of steps.entries()) {
    killCase(`${order}: killed after step ${last + 1}, ${step.name}`, async (s) => {
      await runUntil(s, steps, last)
      await s.app.kill()
      assert.equal(await restartKeepsAccount(s), 'new')
    })
  }
  for (const when of ['before', 'after']) {
    killCase(`${order}: killed just ${when} identity.json is written`, async (s) => {
      await s.app.arm({ file: 'identity.json', when })
      await assert.rejects(runUntil(s, steps, steps.length), /worklet died/)
      await s.app.exited
      assert.equal(await restartKeepsAccount(s), when === 'before' ? 'old' : 'new')
    })
  }
}

// The older order can leave the new channel key beside the old account; the status shows it, the seed is safe.
for (const [order, steps] of Object.entries(OLD_ORDERS)) {
  for (const [last, step] of steps.entries()) {
    killCase(`old order, ${order}: killed after step ${last + 1}, ${step.name}`, async (s) => {
      await runUntil(s, steps, last)
      await s.app.kill()
      await restartKeepsAccount(s, { whole: false })
    })
  }
}

// A caller that forgot the mark: the start works with the saved account, says so, and writes no other seed.
for (const [secret, params] of [
  ['seed', (a) => [linked(a), seedOf(a)]],
  ['words', (a) => [{ tracker: '', mnemonic: a.mnemonic }, {}]]
]) {
  killCase(`a start with another ${secret} and no mark keeps the saved account`, async (s) => {
    const report = await s.app.start(...params(s.next))
    assert.equal(report.settingsAccount, 'different')
    assert.equal(report.accountChannel === s.old.channel, true)
    const after = s.device.saved()
    assert.equal(nameOf(after.masterSeed, s.old, s.next), 'old')
    assert.equal(after.previousSeeds, undefined)
    await s.app.close()
  })
}

// The app is not killed: it starts the engine again with the settings that it still holds in memory.
test(
  'the engine starts again during a link with the settings from before it',
  { timeout: 60_000 },
  async (t) => {
    const old = madeUpAccount('old')
    const next = madeUpAccount('new')
    const s = { ...(await deviceWithOldPhrase(t, old)), old, next }
    await runUntil(s, ORDERS.link, 0)
    await s.app.start(s.device.settingsJson)
    assert.equal(nameOf(s.device.saved().masterSeed, old, next), 'new')
    await s.app.close()
  }
)

// Live pairing: the engine takes the account from the other device before any app hears of it (TvFirstRunState.kt).
for (const last of ['linked event', 'start with the linked channel', 'settings save']) {
  test(`live pairing: killed after ${last}`, { timeout: 60_000 }, async (t) => {
    const old = madeUpAccount('old')
    const next = madeUpAccount('new')
    const s = { ...(await deviceWithOldPhrase(t, old)), old, next }
    const phoneDevice = await makeDevice(t, s.device.bootstrap)
    const phone = await phoneDevice.open()
    await phone.start({ tracker: next.channel }, { masterSeed: next.seed })

    const invite = await s.app.call('pairStart', { mode: 'candidate', deviceName: 'TV' })
    const accepted = await phone.call('pairAccept', { uri: invite.qrPayload, timeoutMs: 15_000 })
    const approved = await phone.call('pairApprove', { requestId: accepted.requestId })
    assert.equal(approved.linked, true)
    assert.equal(
      nameOf(s.device.saved().masterSeed, old, next),
      'new',
      'live pairing saved the account'
    )
    if (last !== 'linked event') await s.app.start(linked(next))
    if (last === 'settings save') s.device.settingsJson = linked(next)
    await s.app.kill()
    assert.equal(await restartKeepsAccount(s), 'new')
    await phone.close()
  })
}

const identityOf = (device) => {
  const { masterSeed, autoAccount = '', previousSeeds = [] } = device.saved()
  return { masterSeed, autoAccount, previousSeeds }
}
const accessUri = formatAccessUri('cd'.repeat(32), 1, 'ef'.repeat(32))
const created = (a) => ({ tracker: a.channel, mnemonic: a.mnemonic, found: true })

// A new phone: AppModel.kt starts the engine before the welcome screen, with empty settings.
async function newPhone(t) {
  const device = await makeDevice(t, await makeNet(t))
  const app = await device.open()
  await app.start(unnamed())
  return { device, app }
}

test(
  'Create replaces an account that nobody used, and keeps its seed',
  { timeout: 60_000 },
  async (t) => {
    const { device, app } = await newPhone(t)
    const auto = identityOf(device)
    assert.equal(auto.autoAccount === deriveIdentityFromSeed(auto.masterSeed).channelKey, true)
    const mine = madeUpAccount('mine')
    const report = await app.start(created(mine))
    assert.equal(report.channel === mine.channel, true)
    const saved = identityOf(device)
    assert.equal(nameOf(saved.masterSeed, mine), 'mine')
    assert.equal(saved.autoAccount, '')
    assert.equal(saved.previousSeeds.length, 1)
    assert.equal(saved.previousSeeds[0] === auto.masterSeed, true)
    // The same words again are a retry after a kill, not another account.
    assert.equal((await app.start(created(mine))).channel === mine.channel, true)
    await app.close()
  }
)

// The app shows its welcome screen again when a kill came before it noted that onboarding is done. Words made then are
// refused: the app must offer the channel of the first words, or ask before it replaces it.
test(
  'Create killed after its words were saved, then Create with other words',
  { timeout: 60_000 },
  async (t) => {
    const { device, app } = await newPhone(t)
    const [first, second] = [madeUpAccount('first'), madeUpAccount('second')]
    await app.arm({ file: 'identity.json', when: 'after' })
    await assert.rejects(app.start(created(first)), /worklet died/)
    const again = await device.open()
    const before = readFileSync(device.identityFile, 'utf8')
    await assert.rejects(again.start(created(second)), /ACCOUNT_EXISTS/)
    assert.equal(readFileSync(device.identityFile, 'utf8') === before, true, 'nothing was written')
    // Continue with the channel that is on the device.
    assert.equal((await again.start(unnamed())).channel === first.channel, true)
    // Or a new one after a clear question: the first words stay kept.
    const report = await again.start(created(second), { replaceAccount: true })
    assert.equal(report.channel === second.channel, true)
    assert.equal(device.saved().previousSeeds.includes(first.seed), true)
    await again.close()
  }
)

test('new words are made only where Create can use them', { timeout: 60_000 }, async (t) => {
  const { device, app } = await newPhone(t)
  const storageDir = dirname(device.identityFile)
  const words = async (w, extra = {}) =>
    (await w.call('generateRecoveryPhrase', { storageDir, ...extra })).mnemonic.split(' ').length
  assert.equal(await words(app, { storageDir: `${storageDir}-none` }), 12, 'no folder yet')
  assert.equal(await words(app), 12, 'an account that nobody used')
  await app.start(created(madeUpAccount('mine')))
  await assert.rejects(words(app), /ACCOUNT_EXISTS/)
  await app.kill()

  // iPhone and Mac ask before any node runs.
  const again = await device.open()
  await assert.rejects(words(again), /ACCOUNT_EXISTS/)
  assert.equal(await words(again, { replaceAccount: true }), 12, 'the person was asked')
  await again.start(unnamed())
  await again.call('vaultSetup', { passphrase: 'made up pass', iterations: 1000 })
  await again.kill()
  const locked = await device.open()
  await assert.rejects(words(locked), /ACCOUNT_EXISTS/)
  writeFileSync(device.identityFile, '{ "masterSeed": ')
  await assert.rejects(words(locked), /cannot read/)
  await locked.close()
})

// With a vault the words go into vault.enc and the founder record into identity.json: a kill at each write leaves the
// whole old account or the whole new one, and the new one is founded.
for (const [file, when, expected] of [
  ['identity.json', 'after', 'old'],
  ['vault.enc', 'before', 'old'],
  ['vault.enc', 'after', 'new']
]) {
  test(
    `Create over an account in a vault, killed just ${when} the write of ${file}`,
    { timeout: 60_000 },
    async (t) => {
      const old = madeUpAccount('old')
      const next = madeUpAccount('new')
      const device = await makeDevice(t, await makeNet(t))
      const app = await device.open()
      await app.start(created(old))
      const { vmkHex } = await app.call('vaultSetup', {
        passphrase: 'made up pass',
        iterations: 1000
      })
      await app.arm({ file, when })
      await assert.rejects(
        app.start(created(next), { replaceAccount: true, vaultKey: vmkHex }),
        /worklet died/
      )
      const again = await device.open()
      const report = await again.start(unnamed(), { vaultKey: vmkHex })
      const opened = [old, next].find((a) => a.channel === report.channel)
      assert.equal(opened?.name, expected)
      assert.equal(report.writable, true, 'this device founded the channel that opens')
      await again.call('accountPut', { key: 'prefs:network', value: { a: 1 } })
      await again.close()
    }
  )
}

for (const [use, act] of [
  ['an account row', (app) => app.call('accountPut', { key: 'prefs:network', value: { a: 1 } })],
  ['a channel record', (app) => app.call('rotateEpoch')],
  ['an access key', (app) => app.call('openUri', { uri: accessUri })],
  ['a vault', (app) => app.call('vaultSetup', { passphrase: 'made up pass', iterations: 1000 })]
]) {
  for (const when of ['before', 'after']) {
    test(
      `${use} ends the unused mark, killed just ${when} the save`,
      { timeout: 60_000 },
      async (t) => {
        const { device, app } = await newPhone(t)
        const auto = identityOf(device)
        await app.arm({ file: 'identity.json', when })
        await assert.rejects(act(app), /worklet died/)
        const saved = identityOf(device)
        assert.equal(saved.masterSeed === auto.masterSeed, true)
        assert.equal(Boolean(saved.autoAccount), when === 'before')
        const again = await device.open()
        const create = again.start(created(madeUpAccount('mine')))
        if (when === 'before') await create
        else {
          await assert.rejects(create, /ACCOUNT_EXISTS/)
          assert.equal(identityOf(device).masterSeed === auto.masterSeed, true)
        }
        await again.close()
      }
    )
  }
}

async function until(read, label) {
  for (let i = 0; i < 100; i++) {
    const value = await read()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
  throw new Error(`timed out: ${label}`)
}

test(
  'a code pairing keeps the seed of the account that it replaces',
  { timeout: 60_000 },
  async (t) => {
    const [old, next] = [madeUpAccount('old'), madeUpAccount('new')]
    const { device, app: joiner } = await deviceWithOldPhrase(t, old)
    const owner = await makeDevice(t, device.bootstrap)
    const app = await owner.open()
    await app.start(created(next))
    const { uri } = await app.call('pairStart', { deviceName: 'Phone' })
    const joined = joiner.call('pairJoin', { uri, deviceName: 'TV', timeoutMs: 30_000 })
    const { requestId } = await until(
      async () => (await app.call('pairStatus')).pendingRequest,
      'the pairing request'
    )
    await app.call('pairApprove', { requestId })
    await joined
    assert.equal(nameOf(device.saved().masterSeed, old, next), 'new')
    assert.equal(device.saved().previousSeeds?.includes(old.seed), true, 'the old seed is kept')
    await joiner.kill()
    // The settings still hold the old phrase and channel.
    const again = await device.open()
    const report = await again.start(device.settingsJson)
    assert.equal(report.channel === next.channel, true)
    assert.equal(nameOf(device.saved().masterSeed, old, next), 'new')
    await again.close()
    await app.close()
  }
)

// The seed leaves the device in the answer, so the mark must be gone from the disk before it is sent.
for (const kind of ['code', 'live']) {
  for (const when of ['before', 'after']) {
    test(
      `a ${kind} pairing answer ends the unused mark, killed just ${when} the save`,
      { timeout: 60_000 },
      async (t) => {
        const { device, app } = await newPhone(t)
        const auto = identityOf(device)
        const other = await makeDevice(t, device.bootstrap)
        const joiner = await other.open()
        await joiner.start(unnamed(), { guest: true })
        let requestId = ''
        let joined = null
        if (kind === 'code') {
          const { uri } = await app.call('pairStart', { deviceName: 'Phone' })
          joined = joiner.call('pairJoin', { uri, deviceName: 'TV', timeoutMs: 15_000 })
          joined.catch(() => {})
          const status = await until(async () => {
            return (await app.call('pairStatus')).pendingRequest
          }, 'the pairing request')
          requestId = status.requestId
        } else {
          const invite = await joiner.call('pairStart', { mode: 'candidate', deviceName: 'TV' })
          const accepted = await app.call('pairAccept', {
            uri: invite.qrPayload,
            timeoutMs: 15_000
          })
          requestId = accepted.requestId
        }
        await app.arm({ file: 'identity.json', when })
        await assert.rejects(app.call('pairApprove', { requestId }), /worklet died/)
        const saved = identityOf(device)
        assert.equal(saved.masterSeed === auto.masterSeed, true)
        assert.equal(Boolean(saved.autoAccount), when === 'before')
        if (joined) await assert.rejects(joined)
        assert.equal(existsSync(other.identityFile), false, 'the other device got no account')
        await joiner.close()
      }
    )
  }
}

// AppModel.kt: the start loop, reclaimLegacyStorageOnce, refresh, syncFromAccount and refreshPairStatus, then the
// welcome screen, which may stay open for long.
test('an Android launch leaves the account unused for Create', { timeout: 60_000 }, async (t) => {
  const { device, app } = await newPhone(t)
  const auto = identityOf(device)
  const launch = async () => {
    await app.call('reclaimLegacyStorage', { legacyDirs: [] })
    for (const call of ['status', 'search', 'identity', 'vaultStatus', 'accountSyncStatus'])
      await app.call(call)
    await app.call('accountMergePlan', { localSnapshot: {} })
    await app.call('pairStatus')
  }
  await launch()
  await new Promise((resolve) => setTimeout(resolve, 10_000))
  await launch()
  await app.kill()
  const again = await device.open()
  await again.start(unnamed())
  assert.equal(Boolean(auto.autoAccount), true)
  assert.equal(identityOf(device).autoAccount === auto.autoAccount, true)
  await again.call('generateRecoveryPhrase', { wordCount: 12 })
  const mine = madeUpAccount('mine')
  assert.equal((await again.start(created(mine))).channel === mine.channel, true)
  await again.close()
})

// The words are typed on a new phone while nothing else is online; the person gives up and makes a new channel.
test('a lost phone: a new channel, then the old words again', { timeout: 60_000 }, async (t) => {
  const lost = madeUpAccount('lost')
  const mine = madeUpAccount('mine')
  const bootstrap = await makeNet(t)
  const oldDevice = await makeDevice(t, bootstrap)
  let oldApp = await oldDevice.open()
  await oldApp.start(created(lost))
  const row = { watchedAt: 7 }
  await oldApp.call('accountPut', { key: 'prefs:network', value: row })
  await oldApp.close()

  const device = await makeDevice(t, bootstrap)
  const app = await device.open()
  await app.start(unnamed())
  await app.start({ tracker: '', mnemonic: lost.mnemonic }, { replaceAccount: true })
  await assert.rejects(app.start(created(mine)), /ACCOUNT_EXISTS/)
  const fresh = await app.start(created(mine), { replaceAccount: true })
  assert.equal(fresh.channel === mine.channel, true)
  assert.equal(identityOf(device).previousSeeds.includes(lost.seed), true, 'the old seed is kept')

  const back = await app.start({ tracker: '', mnemonic: lost.mnemonic }, { replaceAccount: true })
  assert.equal(back.channel === lost.channel, true)
  assert.equal(back.accountChannel === lost.channel, true)
  assert.equal(identityOf(device).previousSeeds.includes(mine.seed), true, 'the new one too')

  oldApp = await oldDevice.open()
  await oldApp.start({ tracker: lost.channel, mnemonic: '' })
  await until(async () => (await app.call('status')).writable, 'the new phone joins the channel')
  await until(async () => (await app.call('accountGet', { key: 'prefs:network' })) !== null, 'row')
  // One log per device: both write, and each reads the other's channel record.
  await app.call('rotateEpoch')
  const epoch = (await app.call('identity')).epoch
  await until(async () => (await oldApp.call('identity')).epoch === epoch, 'the epoch arrives')
  const writers = [await app.call('status'), await oldApp.call('status')].map((s) => s.writer)
  assert.equal(new Set(writers).size, 2)
  await app.close()
  await oldApp.close()
})

test('Create never replaces an account without the mark', { timeout: 60_000 }, async (t) => {
  const { device, app } = await deviceWithOldPhrase(t, madeUpAccount('old'))
  const before = readFileSync(device.identityFile, 'utf8')
  await assert.rejects(app.start(created(madeUpAccount('mine'))), /ACCOUNT_EXISTS/)
  assert.equal(readFileSync(device.identityFile, 'utf8') === before, true, 'nothing was written')
  await app.close()
})
