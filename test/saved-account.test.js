// What a start may do to the account saved in its folder (src/node/identity.js). Accounts are made up; a failure names
// no seed and no phrase. The kills are in start-keeps-account.test.js.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed, generateMnemonic } from '../src/mnemonic.js'

// The base of this PR keeps the seed parsing in `identity.js`; this branch moves it to `seed-input.js`. Load
// whichever of the two the tree holds, so the proof gate can run this file on the base as well.
let seedInput = null
try {
  seedInput = await import('../src/node/seed-input.js')
} catch (err) {
  void err
}
const { seedHexFromMnemonic } = seedInput ?? (await import('../src/node/identity.js'))

function madeUpAccount() {
  const mnemonic = generateMnemonic(12)
  const masterSeed = seedHexFromMnemonic(mnemonic)
  return { mnemonic, masterSeed, channel: deriveIdentityFromSeed(masterSeed).channelKey }
}

async function makeStore(t) {
  const testnet = await createTestnet(1)
  const storage = mkdtempSync(join(tmpdir(), 'pt-saved-account-'))
  const open = new Set()
  t.after(async () => {
    chmodSync(storage, 0o700)
    for (const node of open) await node.close()
    await testnet.destroy()
    rmSync(storage, { recursive: true, force: true })
  })
  const store = {
    storage,
    file: (name) => join(storage, name),
    identity: () => JSON.parse(readFileSync(join(storage, 'identity.json'), 'utf8')),
    async open(opts = {}) {
      const node = await createNode({ storage, bootstrap: testnet.bootstrap, ...opts })
      open.add(node)
      return node
    },
    async close(node) {
      open.delete(node)
      await node.close()
    },
    // One start and stop; the status is what an app would see.
    async visit(opts) {
      const node = await store.open(opts)
      const status = node.status()
      await store.close(node)
      return status
    }
  }
  return store
}

const same = (a, b, message) => assert.equal(a === b, true, message)
const seedIs = (store, account, message) =>
  same(store.identity().masterSeed, account.masterSeed, message)

// Every plain file beside the log stores.
function plainCopies(storage, seed) {
  return readdirSync(storage, { withFileTypes: true })
    .filter((e) => e.isFile() && readFileSync(join(storage, e.name)).includes(seed))
    .map((e) => e.name)
}

for (const [use, act] of [
  ['an account row', (n) => n.accountPut('prefs:network', { a: 1 })],
  ['a channel record', (n) => n.rotateEpoch()],
  [
    'an access key',
    (n) => n.addAccessKey({ channel: 'cd'.repeat(32), epoch: 1, key: 'ef'.repeat(32) })
  ],
  ['a vault', async (n) => n.setupVault({ passphrase: 'made up pass', iterations: 1000 })]
]) {
  test(`${use} fails when the unused mark cannot be cleared`, async (t) => {
    const store = await makeStore(t)
    const node = await store.open()
    const before = readFileSync(store.file('identity.json'), 'utf8')
    chmodSync(store.storage, 0o500)
    await assert.rejects(async () => act(node))
    chmodSync(store.storage, 0o700)
    same(readFileSync(store.file('identity.json'), 'utf8'), before, 'identity.json is as it was')
    assert.equal(await node.accountGet('prefs:network'), null)
    assert.equal(node.vaultStatus().configured, false)
    await store.close(node)
    const mine = madeUpAccount()
    same((await store.visit({ ...mine, masterSeed: null, found: true })).channel, mine.channel)
  })
}

test('an empty folder takes the account of the settings, as a relay does', async (t) => {
  const store = await makeStore(t)
  const mine = madeUpAccount()
  const status = await store.visit({ mnemonic: mine.mnemonic, tracker: mine.channel })
  seedIs(store, mine)
  assert.equal(status.settingsAccount, 'same')
})

test('an account that cannot be read is refused, whatever the start asks', async (t) => {
  const store = await makeStore(t)
  const old = madeUpAccount()
  const next = madeUpAccount()
  await store.visit({ masterSeed: old.masterSeed, join: true })
  for (const file of ['identity.json', 'vault.enc']) {
    const kept = file === 'identity.json' ? readFileSync(store.file(file)) : null
    writeFileSync(store.file(file), '{ "masterSeed": ')
    for (const ask of [{}, { found: true }, { replaceAccount: true }]) {
      await assert.rejects(store.open({ mnemonic: next.mnemonic, ...ask }), {
        code: 'IDENTITY_UNREADABLE'
      })
      same(readFileSync(store.file(file), 'utf8'), '{ "masterSeed": ')
    }
    if (kept) writeFileSync(store.file(file), kept)
  }
})

test('a locked vault takes no other account and keeps its bytes', async (t) => {
  const store = await makeStore(t)
  const old = madeUpAccount()
  const next = madeUpAccount()
  const node = await store.open({ masterSeed: old.masterSeed, join: true })
  const { vmkHex } = node.setupVault({ passphrase: 'made up pass', iterations: 1000 })
  await store.close(node)
  const bytes = () => readFileSync(store.file('vault.enc'), 'utf8')
  const before = bytes()

  const locked = await store.visit({ mnemonic: next.mnemonic })
  assert.equal(locked.settingsAccount, 'locked')
  same(locked.channel, old.channel)
  for (const ask of [{ found: true }, { replaceAccount: true }]) {
    await assert.rejects(store.open({ mnemonic: next.mnemonic, ...ask }), { code: 'vault_locked' })
  }
  same(bytes(), before, 'vault.enc is as it was')

  const unlocked = await store.visit({ mnemonic: next.mnemonic, vaultKey: vmkHex })
  assert.equal(unlocked.settingsAccount, 'different')
  same(unlocked.accountChannel, old.channel)
})

test('the old seed moves into the vault and leaves no plain copy', async (t) => {
  const store = await makeStore(t)
  const old = madeUpAccount()
  const next = madeUpAccount()
  await store.visit({ masterSeed: old.masterSeed, join: true })
  const node = await store.open({ mnemonic: next.mnemonic, join: true, replaceAccount: true })
  assert.deepEqual(plainCopies(store.storage, old.masterSeed), ['identity.json'])
  const { vmkHex } = node.setupVault({ passphrase: 'made up pass', iterations: 1000 })
  assert.deepEqual(plainCopies(store.storage, old.masterSeed), [])
  assert.deepEqual(plainCopies(store.storage, next.masterSeed), [])
  same(JSON.stringify(await node.identity()).includes(old.masterSeed), false, 'not in the answer')
  await store.close(node)

  // Kept inside the vault: the old account is known after an unlock, and can be the account again.
  const kept = await store.visit({ masterSeed: old.masterSeed, vaultKey: vmkHex })
  assert.equal(kept.settingsAccount, 'kept')
  const back = await store.visit({
    masterSeed: old.masterSeed,
    join: true,
    vaultKey: vmkHex,
    replaceAccount: true
  })
  same(back.accountChannel, old.channel)
  assert.deepEqual(plainCopies(store.storage, next.masterSeed), [])
})

for (const sealed of [false, true]) {
  const kind = sealed ? 'sealed' : 'plain'
  test(`a rejected link restores the ${kind} account before retry`, async (t) => {
    const store = await makeStore(t)
    const old = madeUpAccount()
    const next = madeUpAccount()
    const node = await store.open({ masterSeed: old.masterSeed, found: true })
    const vaultKey = sealed
      ? node.setupVault({ passphrase: 'made up pass', iterations: 1000 }).vmkHex
      : null
    await store.close(node)
    const link = { masterSeed: next.masterSeed, replaceAccount: true, vaultKey }
    await assert.rejects(store.open({ ...link, tracker: 'invalid' }), /Channel key/)
    const retry = await store.visit({ vaultKey })
    same(retry.accountChannel, old.channel, 'a retry without words reopens the previous account')
    same(retry.channel, old.channel)
    if (sealed) assert.deepEqual(plainCopies(store.storage, old.masterSeed), [])
    assert.deepEqual(plainCopies(store.storage, next.masterSeed), [])

    await store.visit({ ...link, join: true })
    const restarted = await store.visit({ vaultKey, mnemonic: old.mnemonic })
    same(restarted.accountChannel, next.channel, 'a successful link survives stale settings')
    assert.equal(restarted.settingsAccount, 'kept')
  })
}

for (const newer of [false, true]) {
  const problem = newer ? 'a newer identity' : 'a write failure'
  test(`rollback reports ${problem} without overwriting`, async (t) => {
    const store = await makeStore(t)
    const old = madeUpAccount()
    const next = madeUpAccount()
    const latest = madeUpAccount()
    await store.visit({ masterSeed: old.masterSeed, join: true })
    const opts = {
      storage: store.storage,
      masterSeed: next.masterSeed,
      replaceAccount: true,
      bootstrap: [],
      join: true
    }
    const failed = createNode(opts, async (node) => {
      await node.close()
      if (newer) {
        writeFileSync(
          store.file('identity.json'),
          JSON.stringify({ masterSeed: latest.masterSeed })
        )
      } else {
        chmodSync(store.storage, 0o500)
      }
      throw new Error('start rejected')
    })
    await assert.rejects(
      failed.then((node) => node.close()),
      { code: 'ACCOUNT_ROLLBACK_FAILED' }
    )
    chmodSync(store.storage, 0o700)
    seedIs(store, newer ? latest : next)
    if (!newer) same(store.identity().previousSeeds.includes(old.masterSeed), true)
  })
}

test('the channel key that a linked account left behind does not open', async (t) => {
  const store = await makeStore(t)
  const shared = madeUpAccount().channel
  const old = madeUpAccount()
  const next = madeUpAccount()
  // The old account wrote in a channel of somebody else.
  await store.visit({ masterSeed: old.masterSeed, tracker: shared })
  await store.visit({ masterSeed: next.masterSeed, join: true, replaceAccount: true })
  for (const key of [shared, old.channel]) {
    same((await store.visit({ tracker: key })).channel, next.channel, 'the own channel opens')
  }
})

// The settings still name the first launch's channel after Create.
test('opening the first launch channel after Create keeps both founded records', async (t) => {
  const store = await makeStore(t)
  const first = (await store.visit({})).channel
  const mine = madeUpAccount()
  await store.visit({ masterSeed: mine.masterSeed, tracker: mine.channel, found: true })
  const status = await store.visit({ tracker: first })
  same(status.channel, mine.channel, 'the own channel opens')
  same(status.writer, mine.channel, 'as its genesis writer')
  const { founded, formerFounded } = store.identity()
  same(founded, mine.channel, 'the founded record stays')
  same(
    formerFounded.length === 1 && formerFounded[0],
    first,
    'the older channel stays an import source'
  )
})

test('a channel that the person names on purpose opens, and the account stays', async (t) => {
  const store = await makeStore(t)
  const mine = madeUpAccount()
  const other = madeUpAccount().channel
  await store.visit({ masterSeed: mine.masterSeed, join: true })
  for (let i = 0; i < 2; i++) {
    const status = await store.visit({ tracker: other })
    same(status.channel, other)
    same(status.accountChannel, mine.channel)
    seedIs(store, mine)
  }
})

test('a refused Create writes in no log of the account', async (t) => {
  const store = await makeStore(t)
  const old = madeUpAccount()
  const node = await store.open({ mnemonic: old.mnemonic, found: true })
  await node.rotateEpoch()
  const { epoch } = await node.identity()
  await store.close(node)
  await assert.rejects(store.open({ mnemonic: madeUpAccount().mnemonic, found: true }), {
    code: 'ACCOUNT_EXISTS'
  })
  const again = await store.open({ tracker: old.channel })
  assert.equal((await again.identity()).epoch, epoch)
  assert.equal(again.status().writable, true)
  await again.rotateEpoch()
  assert.equal((await again.identity()).epoch, epoch + 1)
})
