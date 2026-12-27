// A relay has no screen: a recovery through its API must keep the seed of the account before it, and a restart must
// open the recovered one. Real relay process (bin/relay.js under Bare), made-up accounts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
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

// This file carries its own scaffolding rather than a shared test helper: it must run on the tree it ships with, and
// the helper it once imported is not on every one. Accounts are made up; a failure names an account, never a seed.
function madeUpAccount(name) {
  const { mnemonic } = generateRecoveryPhrase(12)
  const seed = seedHexFromMnemonic(mnemonic)
  return { name, mnemonic, seed, channel: deriveIdentityFromSeed(seed).channelKey }
}

const nameOf = (seed, ...accounts) =>
  accounts.find((a) => a.seed === seed)?.name || (seed ? 'unknown account' : 'no account')

async function makeNet(t) {
  const testnet = await createTestnet(3)
  t.after(() => testnet.destroy())
  return testnet.bootstrap.map((b) => `${b.host}:${b.port}`)
}

const ROOT = fileURLToPath(new URL('..', import.meta.url))

const freePort = () =>
  new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })

async function startRelay(t, storage, bootstrap) {
  const port = await freePort()
  const proc = spawn(join(ROOT, 'node_modules/.bin/bare'), [join(ROOT, 'bin/relay.js')], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: storage,
      PEARTUBE_STORAGE: storage,
      PEARTUBE_API_PORT: String(port),
      PEARTUBE_API_HOST: '127.0.0.1',
      PEARTUBE_BOOTSTRAP: bootstrap.join(',')
    },
    stdio: ['ignore', 'pipe', 'ignore']
  })
  const exited = new Promise((resolve) => proc.once('exit', resolve))
  t.after(() => proc.kill('SIGKILL'))
  await new Promise((resolve, reject) => {
    createInterface({ input: proc.stdout }).on('line', (line) => {
      if (line.includes('relay ready')) resolve()
    })
    exited.then((code) => reject(new Error(`the relay exited with ${code}`)))
  })
  return {
    async api(path, body) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { 'content-type': 'application/json' },
        body: body && JSON.stringify(body)
      })
      const text = await res.text()
      return { status: res.status, text, data: JSON.parse(text) }
    },
    async kill() {
      proc.kill('SIGKILL')
      await exited
    }
  }
}

test(
  'a relay recovery keeps the old seed, and a restart opens the new account',
  { timeout: 120_000 },
  async (t) => {
    const storage = mkdtempSync(join(tmpdir(), 'pt-relay-account-'))
    t.after(() => rmSync(storage, { recursive: true, force: true }))
    const saved = () => JSON.parse(readFileSync(join(storage, 'identity.json'), 'utf8'))
    const bootstrap = await makeNet(t)
    const next = madeUpAccount('new')

    const relay = await startRelay(t, storage, bootstrap)
    const old = { name: 'old', seed: saved().masterSeed }
    // The answer comes only once another device of the account admits this one, and none is online here.
    relay.api('/v1/identity/recover', { mnemonic: next.mnemonic }).catch(() => {})
    const end = Date.now() + 20_000
    while ((await relay.api('/v1/identity')).data.channel !== next.channel) {
      assert.ok(Date.now() < end, 'the relay opens the recovered channel')
      await sleep(100)
    }
    assert.equal(nameOf(saved().masterSeed, old, next), 'new')
    assert.equal(saved().previousSeeds?.includes(old.seed), true, 'the old seed is kept')
    const shown = await relay.api('/v1/identity')
    for (const { seed } of [old, next])
      assert.equal(shown.text.includes(seed), false, 'no seed is shown')
    await relay.kill()

    const again = await startRelay(t, storage, bootstrap)
    const { data } = await again.api('/v1/identity')
    assert.equal(data.channel === next.channel, true, 'the recovered channel opens')
    assert.equal(nameOf(saved().masterSeed, old, next), 'new')
    assert.equal(saved().previousSeeds.includes(old.seed), true)
    await again.kill()
  }
)
