// An account PearTube makes silently keeps its 12 words, sealed, until the person confirms a backup. The words must
// open the account, never lie in a file or a log as text, and be gone after the backup.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIdentity } from '../src/node/identity.js'
import { createVaultManager } from '../src/vault.js'
import { deriveIdentity, sealForPublicKey } from '../src/mnemonic.js'
import { spawnProductionWorklet } from './worklet-harness.js'

const PHRASE = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
const OTHER = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage above'
const VAULT_KEY = '5a'.repeat(32)
const SEED = 'a1'.repeat(32)

function folder(t, identity = null) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-recovery-words-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  if (identity) writeFileSync(join(dir, 'identity.json'), JSON.stringify(identity))
  return dir
}

function filesWith(dir, text) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => readFileSync(path).includes(text))
}

const savedRecovery = (dir) => JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8')).recovery
const status = (id) => id.vaultIdentityFields().wordsBackup
const code = (value) => (err) => err.code === value

// An engine that does not keep the words fails here by assertion, not by a missing method.
function open(opts) {
  const id = createIdentity(opts)
  assert.equal(typeof id.recoveryWords, 'function', 'this engine keeps the words')
  return id
}

test('vault off: the words outlive a restart, then a confirmed backup erases them', (t) => {
  const storage = folder(t)
  const { channelKey } = open({ storage }).ensureVaultPersisted()

  const id = open({ storage })
  assert.equal(status(id), 'needed')
  const { mnemonic, channelKey: shownFor } = id.recoveryWords()
  assert.equal(shownFor, channelKey)
  assert.equal(deriveIdentity(mnemonic).channelKey, channelKey, 'the words open the account')
  assert.deepEqual(filesWith(storage, mnemonic), [])

  assert.throws(() => id.confirmRecoveryWords(), code('wrong_recovery_words'))
  assert.throws(() => id.confirmRecoveryWords({ mnemonic: OTHER }), code('wrong_recovery_words'))
  assert.equal(id.recoveryWords().mnemonic, mnemonic, 'a wrong answer erases nothing')

  const typed = `  ${mnemonic.toUpperCase().replaceAll(' ', '  ')} `
  assert.deepEqual(id.confirmRecoveryWords({ mnemonic: typed }), { wordsBackup: 'confirmed' })
  assert.throws(() => id.recoveryWords(), code('no_recovery_words'))
  assert.deepEqual(savedRecovery(storage), { channelKey, sealedWords: '' })

  const reopened = open({ storage })
  assert.equal(status(reopened), 'confirmed')
  assert.equal(reopened.ensureVaultPersisted().channelKey, channelKey, 'the account stays')
})

test('vault on: a locked vault says a backup is needed but gives no words', (t) => {
  const storage = folder(t)
  const id = open({ storage })
  const { channelKey } = id.ensureVaultPersisted()
  const { mnemonic } = id.recoveryWords()
  id.setupVault({ vmkHex: VAULT_KEY, rawKeyHex: VAULT_KEY })

  const locked = open({ storage })
  assert.equal(status(locked), 'needed')
  assert.throws(() => locked.recoveryWords(), code('vault_locked'))
  assert.throws(() => locked.confirmRecoveryWords({ mnemonic }), code('vault_locked'))
  assert.deepEqual(filesWith(storage, mnemonic), [])

  locked.unlockVault({ rawKeyHex: VAULT_KEY })
  assert.equal(locked.recoveryWords().mnemonic, mnemonic)
  locked.confirmRecoveryWords({ mnemonic })
  locked.lockVault()
  assert.equal(status(locked), 'confirmed')
  assert.deepEqual(savedRecovery(storage), { channelKey, sealedWords: '' })

  const reopened = open({ storage, vaultKey: VAULT_KEY })
  assert.throws(() => reopened.recoveryWords(), code('no_recovery_words'))
})

test('a confirm that cannot be saved keeps the words', (t) => {
  const storage = folder(t)
  const id = open({ storage })
  id.ensureVaultPersisted()
  const { mnemonic } = id.recoveryWords()

  // A folder in the place of the file: every save fails, also for root.
  const file = join(storage, 'identity.json')
  renameSync(file, `${file}.kept`)
  mkdirSync(file)
  assert.throws(() => id.confirmRecoveryWords({ mnemonic }), code('STATE_FILE_UNREADABLE'))
  assert.equal(status(id), 'needed')
  assert.equal(id.recoveryWords().mnemonic, mnemonic)
})

test('an account made before the words were kept says so and stays as it is', (t) => {
  const storage = folder(t, { masterSeed: SEED })
  const id = open({ storage })
  id.ensureVaultPersisted()
  id.saveIdentity()
  assert.equal(status(id), 'unknown')
  assert.throws(() => id.recoveryWords(), code('no_recovery_words'))
  assert.throws(() => id.confirmRecoveryWords({ mnemonic: PHRASE }), code('wrong_recovery_words'))
  assert.equal(savedRecovery(storage), undefined)
  assert.equal(JSON.parse(readFileSync(join(storage, 'identity.json'))).masterSeed, SEED)
})

test('an update from 0.5.0 seals the plain words it finds', async (t) => {
  const { channelKey } = deriveIdentity(PHRASE)

  await t.test('in identity.json', (t) => {
    const storage = folder(t, { mnemonic: PHRASE })
    assert.deepEqual(filesWith(storage, PHRASE), [join(storage, 'identity.json')], 'control')
    open({ storage }).saveIdentity()
    assert.deepEqual(filesWith(storage, PHRASE), [])
    const id = open({ storage })
    assert.equal(status(id), 'needed')
    assert.deepEqual(id.recoveryWords().mnemonic, PHRASE)
    assert.equal(id.ensureVaultPersisted().channelKey, channelKey)
  })

  await t.test('in a vault payload, opened at start or unlocked later', (t) => {
    for (const atStart of [true, false]) {
      const storage = folder(t, { masterSeed: '' })
      createVaultManager(storage).setup({
        payload: { mnemonic: PHRASE, accessKeys: {} },
        metadata: { channelKey },
        vmkHex: VAULT_KEY,
        slot: { kind: 'keychain', rawKeyHex: VAULT_KEY }
      })
      const id = open({ storage, vaultKey: atStart ? VAULT_KEY : null })
      if (atStart) id.saveIdentity()
      else id.unlockVault({ rawKeyHex: VAULT_KEY })
      const reopened = open({ storage, vaultKey: VAULT_KEY })
      assert.equal(reopened.recoveryWords().mnemonic, PHRASE)
      assert.deepEqual(filesWith(storage, PHRASE), [])
    }
  })

  await t.test('but not words of another account beside the seed', (t) => {
    const storage = folder(t, { masterSeed: SEED, mnemonic: PHRASE })
    const id = open({ storage })
    id.saveIdentity()
    assert.equal(status(id), 'unknown')
  })
})

test('the words of one account are never shown or erased for another', (t) => {
  const storage = folder(t)
  const id = open({ storage })
  id.ensureVaultPersisted()
  const { mnemonic } = id.recoveryWords()

  const undone = id.beginSeedSwitch()
  id.switchMnemonic(OTHER)
  assert.equal(status(id), 'unknown')
  assert.throws(() => id.recoveryWords(), code('no_recovery_words'))
  assert.throws(() => id.confirmRecoveryWords({ mnemonic }), code('wrong_recovery_words'))
  undone.rollback()
  assert.equal(id.recoveryWords().mnemonic, mnemonic, 'a failed switch keeps the words')
  assert.equal(open({ storage }).recoveryWords().mnemonic, mnemonic)
})

test('words another program sealed to this account are not shown', (t) => {
  const storage = folder(t, { mnemonic: PHRASE })
  open({ storage }).saveIdentity()
  const file = join(storage, 'identity.json')
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  const reveal = (sealedWords) => {
    saved.recovery.sealedWords = sealedWords
    writeFileSync(file, JSON.stringify(saved))
    return open({ storage }).recoveryWords().mnemonic
  }
  const mine = deriveIdentity(PHRASE).sealPublicKey
  assert.equal(reveal(sealForPublicKey(PHRASE, mine)), PHRASE, 'control: its own words are shown')
  assert.throws(() => reveal(sealForPublicKey(OTHER, mine)), code('no_recovery_words'))
  const theirs = deriveIdentity(OTHER).sealPublicKey
  assert.throws(() => reveal(sealForPublicKey(OTHER, theirs)), code('no_recovery_words'))
})

test('a worklet start that moves in a 0.5.0 store keeps its words', async (t) => {
  const { channelKey } = deriveIdentity(PHRASE)
  const root = folder(t)
  const trackersDir = join(root, 'trackers')
  const old = join(trackersDir, channelKey)
  mkdirSync(join(old, 'corestore'), { recursive: true })
  writeFileSync(join(old, 'identity.json'), JSON.stringify({ mnemonic: PHRASE }))
  const worklet = await spawnProductionWorklet()
  t.after(() => worklet.close())
  await worklet.call('start', {
    trackersDir,
    defaultFolder: 'channels-v2',
    storageDir: join(root, 'node'),
    settings: { join: false, lan: false, bootstrap: [] },
    guest: false
  })
  assert.equal(existsSync(old), false, 'control: the old store moved')
  assert.equal((await worklet.call('identity')).wordsBackup, 'needed')
  assert.equal((await worklet.call('recoveryWords')).mnemonic, PHRASE)
  assert.equal((await worklet.call('identity')).channel, channelKey)
  await worklet.close()
  assert.deepEqual(filesWith(root, PHRASE), [])
})

test('the production worklet gives the words once asked, and no file or log line holds them', async (t) => {
  const trackersDir = folder(t)
  const lines = []
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    t.mock.method(console, level, (...args) => lines.push(args.map(String).join(' ')))
  }
  const start = {
    trackersDir,
    defaultFolder: 'channels-v2',
    settings: { join: false, lan: false, bootstrap: [] },
    guest: false
  }
  const open = async () => {
    const worklet = await spawnProductionWorklet()
    t.after(() => worklet.close())
    await worklet.call('start', start)
    return worklet
  }

  let worklet = await open()
  assert.equal((await worklet.call('identity', { revealMnemonic: true })).wordsBackup, 'needed')
  const { mnemonic, channelKey } = await worklet.call('recoveryWords')
  assert.equal(deriveIdentity(mnemonic).channelKey, channelKey)
  await assert.rejects(() => worklet.call('confirmRecoveryWords', { mnemonic: OTHER }))
  // A call that fails with the words in its request is logged; its log line must not carry them.
  await assert.rejects(() =>
    worklet.call('confirmRecoveryWords', { mnemonic: `${mnemonic} extra` })
  )
  const reply = JSON.stringify(await worklet.call('identity', { revealMnemonic: true }))
  const report = JSON.stringify(await worklet.call('diagnostics'))
  assert.match(report, /confirmRecoveryWords/, 'control: the failed call reached the log')
  await worklet.close()

  worklet = await open()
  assert.equal((await worklet.call('recoveryWords')).mnemonic, mnemonic)
  assert.equal((await worklet.call('confirmRecoveryWords', { mnemonic })).wordsBackup, 'confirmed')
  await assert.rejects(() => worklet.call('recoveryWords'))
  await worklet.close()

  for (const [where, text] of [
    ['the identity reply', reply],
    ['the diagnostics report', report],
    ['the console', lines.join('\n')]
  ]) {
    assert.ok(!text.includes(mnemonic), `${where} holds the words`)
  }
  assert.notDeepEqual(filesWith(trackersDir, channelKey), [], 'control: the scan reads the files')
  assert.deepEqual(filesWith(trackersDir, mnemonic), [])
})
