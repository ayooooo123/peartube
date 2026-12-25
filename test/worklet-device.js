// One made-up device for a test: its data folder, the settings.json its app last saved, and the production worklet in
// a process of its own, so that a kill is a SIGKILL. A failure names an account, never a seed or a phrase.
import { fork } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'
import { deriveIdentityFromSeed, generateRecoveryPhrase } from '../src/mnemonic.js'
import { seedHexFromMnemonic } from '../src/node/seed-input.js'

const CHILD = fileURLToPath(new URL('./fixtures/worklet-child.mjs', import.meta.url))

export function madeUpAccount(name) {
  const { mnemonic } = generateRecoveryPhrase(12)
  const seed = seedHexFromMnemonic(mnemonic)
  return { name, mnemonic, seed, channel: deriveIdentityFromSeed(seed).channelKey }
}

async function spawnWorklet() {
  const child = fork(CHILD, { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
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

export async function makeDevice(t, bootstrap) {
  const root = mkdtempSync(join(tmpdir(), 'pt-start-account-'))
  const running = new Set()
  t.after(async () => {
    for (const w of running) await w.kill()
    rmSync(root, { recursive: true, force: true })
  })
  return {
    bootstrap,
    identityFile: join(root, 'node', 'identity.json'),
    settingsJson: {},
    async open() {
      const w = await spawnWorklet()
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

export const nameOf = (seed, ...accounts) =>
  accounts.find((a) => a.seed === seed)?.name || (seed ? 'unknown account' : 'no account')

export async function makeNet(t) {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  return testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
}
