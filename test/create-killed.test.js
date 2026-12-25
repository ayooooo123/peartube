// "Create channel" killed between the save of its words and the first record in the channel's log. The next start may
// ask for Create again, only name the words' channel, or name nothing: this device founds the channel in each case.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { deriveIdentityFromSeed, generateRecoveryPhrase } from '../src/mnemonic.js'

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

const nameOf = (seed, ...accounts) =>
  accounts.find((a) => a.seed === seed)?.name || (seed ? 'unknown account' : 'no account')

async function makeNet(t) {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  return testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
}

const RETRIES = [
  ['Create again', (a) => ({ tracker: a.channel, mnemonic: a.mnemonic, found: true })],
  ['a start with the channel only', (a) => ({ tracker: a.channel, mnemonic: '' })],
  ['a start with empty settings', () => ({ tracker: '', mnemonic: '' })]
]
const [[, create]] = RETRIES

for (const nth of [1, 2]) {
  for (const [name, settings] of RETRIES) {
    test(
      `Create killed after write ${nth} of identity.json, then ${name}`,
      { timeout: 60_000 },
      async (t) => {
        const device = await makeDevice(t, await makeNet(t))
        const app = await device.open()
        // As AppModel.kt does: the engine starts with empty settings before the welcome screen.
        await app.start({ tracker: '', mnemonic: '' })
        const mine = madeUpAccount('mine')
        await app.arm({ file: 'identity.json', when: 'after', nth })
        // An engine that saves everything in one write has no second one: the kill then comes after the start.
        const start = await app.start(create(mine)).then(
          () => 'started',
          (err) => err.message
        )
        if (nth === 2 && start === 'started') await app.kill()
        else assert.equal(start, 'worklet died')
        assert.equal(nameOf(device.saved().masterSeed, mine), 'mine', 'the words were saved')

        const again = await device.open()
        const report = await again.start(settings(mine))
        assert.equal(report.channel === mine.channel, true, 'the new channel opens')
        assert.equal(report.writable, true, 'this device founded the channel')
        const row = await again.call('accountPut', { key: 'prefs:network', value: { a: 1 } }).then(
          () => 'written',
          (err) => err.message
        )
        assert.equal(row, 'written', 'this device founded the account')
        await again.call('rotateEpoch')
        await again.close()
      }
    )
  }
}
