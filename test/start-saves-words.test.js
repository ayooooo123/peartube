// The words of a start reach the disk before any store opens, or the start fails. The app drops the words once the
// start answers, and after a kill the next start knows only what the disk holds.
import test from 'node:test'
import assert from 'node:assert/strict'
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
import { createNode } from '../src/index.js'
import { createIdentity } from '../src/node/identity.js'
import { madeUpAccount, makeDevice, makeNet } from './worklet-device.js'

const KEY = 'ab'.repeat(32)

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pt-start-words-'))
  t.after(() => {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
const saved = (dir) => JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))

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
    const open = (a) =>
      createNode({ storage: dir, bootstrap: [], lan: false, masterSeed: a.seed, found: true })
    await (await open(first)).close()
    chmodSync(dir, 0o500)
    await assert.rejects(async () => {
      const node = await open(madeUpAccount('mine'))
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
  { vaultKey }
]

// [the write that the kill follows or precedes, the account that the next start must open]
const VAULT_KILLS = [
  [{ file: 'vault.enc', when: 'before', nth: 1 }, 'first'],
  [{ file: 'vault.enc', when: 'after', nth: 1 }, 'mine'],
  [{ file: 'identity.json', when: 'before', nth: 1 }, 'mine'],
  [{ file: 'identity.json', when: 'after', nth: 1 }, 'mine']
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
