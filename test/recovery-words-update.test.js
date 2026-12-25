// The update from 0.5.0, which kept the 12 words as text in identity.json. test/fixtures/v0.5.0-folder was written by
// the released 0.5.0 app (synthetic account, one title), less the files RocksDB makes again: its logs and options.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sodium from 'sodium-native'
import { createIdentity } from '../src/node/identity.js'
import { spawnProductionWorklet } from './worklet-harness.js'

const OLD = fileURLToPath(new URL('./fixtures/v0.5.0-folder', import.meta.url))
const KEY = '5a'.repeat(32)
// The identity.json of that folder. The CI proof job runs this file on main without the fixtures or any helper that a
// PR adds, so the text and the child process below are in this file.
const OLD_IDENTITY = `{
  "mnemonic": "nice meat addict lawn save bench sport draft parent picture record isolate",
  "founded": "ca52464954e49c4383cdd27e267e6fedc038050fac1a69f6a752ee1eff11eeb2",
  "accessKeys": {}
}`
const { mnemonic: WORDS, founded: CHANNEL } = JSON.parse(OLD_IDENTITY)

if (process.argv[2] === 'save-until') saveUntil(...process.argv.slice(3))

// Runs in a child process: saves, and stops at the `step`-th file operation of that save. `crash`: the process dies
// there, a write half done. `full`: the disk refuses that operation and every later one. `lost`: from there on, writes
// report success and store nothing.
function saveUntil(storage, action, fault, stepArg) {
  const step = Number(stepArg)
  const id = createIdentity({ storage })
  let calls = 0
  for (const name of [
    'openSync',
    'writeSync',
    'writeFileSync',
    'fsyncSync',
    'chmodSync',
    'renameSync'
  ]) {
    const real = fs[name]
    fs[name] = (...args) => {
      if (name === 'openSync' && !String(args[1]).startsWith('w')) return real(...args)
      calls++
      if (fault === 'lost' && name === 'writeSync' && calls >= step) {
        return Buffer.byteLength(args[1])
      }
      if (fault === 'full' && calls >= step) {
        throw Object.assign(new Error(`ENOSPC: no space left on device, ${name}`), {
          code: 'ENOSPC'
        })
      }
      if (fault === 'crash' && calls === step) {
        if (name.startsWith('write')) {
          const bytes = Buffer.from(args[1])
          real(args[0], bytes.subarray(0, bytes.length >> 1))
        }
        process.kill(process.pid, 'SIGKILL')
      }
      return real(...args)
    }
  }
  syncBuiltinESMExports()
  try {
    if (action === 'vault') id.setupVault({ rawKeyHex: KEY })
    else id.saveIdentity()
  } catch {
    process.exit(3)
  }
  process.exit(0)
}

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-words-update-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function oldIdentity(t) {
  const dir = temp(t)
  writeFileSync(join(dir, 'identity.json'), OLD_IDENTITY)
  return dir
}

const holdWords = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(WORDS))

function assertKept(storage, when) {
  const vaultKey = existsSync(join(storage, 'vault.enc')) ? KEY : null
  let id
  assert.doesNotThrow(() => {
    id = createIdentity({ storage, vaultKey })
  }, when)
  assert.equal(id.vaultIdentityFields().wordsBackup, 'needed', when)
  assert.equal(id.recoveryWords().mnemonic, WORDS, when)
  assert.equal(id.ensureVaultPersisted().channelKey, CHANNEL, when)
}

test('a 0.5.0 folder opens as the same account with the same titles and 12 words', async (t) => {
  assertKept(oldIdentity(t), 'identity.json alone')

  const root = temp(t)
  const trackersDir = join(root, 'trackers')
  cpSync(OLD, join(trackersDir, 'channels-v2'), { recursive: true })
  assert.equal(readFileSync(join(OLD, 'identity.json'), 'utf8'), OLD_IDENTITY)
  assert.equal(holdWords(root).length, 1, 'control: the old file holds the words as text')

  for (const start of ['first start', 'restart']) {
    const worklet = await spawnProductionWorklet()
    t.after(() => worklet.close())
    await worklet.call('start', {
      trackersDir,
      defaultFolder: 'channels-v2',
      storageDir: join(root, 'node'),
      settings: { join: false, lan: false, bootstrap: [] },
      guest: false
    })
    const identity = await worklet.call('identity')
    assert.equal(identity.channel, CHANNEL, start)
    assert.equal(identity.wordsBackup, 'needed', start)
    assert.equal((await worklet.call('recoveryWords')).mnemonic, WORDS, start)
    assert.match(JSON.stringify(await worklet.call('search', { query: 'fixture' })), /Fixture film/)
    await worklet.close()
    assert.deepEqual(holdWords(root), [], start)
  }
})

for (const action of ['save', 'vault']) {
  const what = action === 'save' ? 'the first save' : 'turning on the vault before any save'
  for (const fault of ['crash', 'full', 'lost']) {
    test(`${what} keeps the words at every step: ${fault}`, (t) => {
      let step = 0
      for (let done = false; !done;) {
        const storage = oldIdentity(t)
        const args = [import.meta.filename, 'save-until', storage, action, fault, String(++step)]
        const child = spawnSync(process.execPath, args)
        done = child.status === 0
        const stopped = fault === 'crash' ? child.signal === 'SIGKILL' : child.status === 3
        assert.ok(done || stopped, `step ${step}: ${child.stderr}`)
        assertKept(storage, `step ${step}`)
        if (done) assert.deepEqual(holdWords(storage), [])
        assert.ok(step < 100, 'the save ends')
      }
      assert.ok(step > 2, 'control: the save met the fault')
    })
  }
}

test('a seal that does not open leaves the 0.5.0 file as it was', (t) => {
  const storage = oldIdentity(t)
  const seal = sodium.crypto_box_seal
  t.after(() => {
    sodium.crypto_box_seal = seal
  })
  sodium.crypto_box_seal = (sealed) => sealed.fill(1)
  assert.throws(() => createIdentity({ storage }).saveIdentity(), /do not open/)
  assert.equal(readFileSync(join(storage, 'identity.json'), 'utf8'), OLD_IDENTITY)
})

test('a 0.5.0 account whose vault is on and locked still says it needs a backup', (t) => {
  const storage = oldIdentity(t)
  createIdentity({ storage }).setupVault({ rawKeyHex: KEY })
  const locked = createIdentity({ storage })
  assert.equal(locked.vaultIdentityFields().wordsBackup, 'needed')
  assert.throws(
    () => locked.recoveryWords(),
    (err) => err.code === 'vault_locked'
  )
  assert.deepEqual(holdWords(storage), [])
  locked.unlockVault({ rawKeyHex: KEY })
  assert.equal(locked.recoveryWords().mnemonic, WORDS)
})
