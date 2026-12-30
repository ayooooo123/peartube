// The account key survives a power cut and a second vault setup: the readable seed goes only after vault.enc is on disk
// and opens, and a setup never replaces the key of a vault that is there.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs, {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import sodium from 'sodium-native'
import { createDiscover } from '../src/discover.js'
import { createIdentity } from '../src/node/identity.js'
import { createVaultManager } from '../src/vault.js'

const SEED = '5a'.repeat(32)
const OTHER_SEED = '6b'.repeat(32)
const KEY = 'c1'.repeat(32)
const OTHER_KEY = 'd2'.repeat(32)
const PASS = { passphrase: 'first passphrase', iterations: 10_000 }
const EXISTS = /already has a vault/

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'vault-setup-safe-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// An account whose seed is readable in identity.json, as every device has it before a vault.
function openPlain(t) {
  const dir = tempDir(t)
  const identity = createIdentity({ storage: dir, masterSeed: SEED })
  identity.saveIdentity()
  assert.equal(readableSeed(dir), SEED, 'control: the seed starts out readable')
  return { dir, identity }
}

const vaultFile = (dir) => join(dir, 'vault.enc')
const readableSeed = (dir) =>
  JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8')).masterSeed

// The seed that a fresh start reads from vault.enc with these credentials.
function seedInVault(dir, creds) {
  return createVaultManager(dir).unlock(creds).masterSeed
}

// The same, or null when this start cannot open the vault.
function seedAfterRestart(dir, creds) {
  try {
    return seedInVault(dir, creds)
  } catch {
    return null
  }
}

function errorOf(run) {
  try {
    run()
    return null
  } catch (err) {
    return err
  }
}

const ioError = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })

// A bad disk: the new vault.enc changes once it is flushed, before anything reads it back.
const spoiled = (dir, change) => ({
  fsyncSync: (real) => (fd) => {
    real(fd)
    for (const file of readdirSync(dir).filter((name) => name.startsWith('vault.enc.tmp'))) {
      writeFileSync(join(dir, file), change(readFileSync(join(dir, file), 'utf8')))
    }
  }
})
const SPOILS = {
  'an empty file': () => '',
  'a file without its slots': (text) => JSON.stringify({ ...JSON.parse(text), slots: [] })
}

// The folder cannot be flushed once `file` was renamed into it.
function noFolderFlushAfter(file) {
  let renamed = false
  return {
    renameSync: (real) => (from, to) => {
      real(from, to)
      renamed ||= basename(to) === file
    },
    fsyncSync: (real) => (fd) => {
      if (renamed && fs.fstatSync(fd).isDirectory()) throw ioError()
      real(fd)
    }
  }
}

// Replaces the `fs` functions named in `patch` (each a function of the original) while `run` runs.
function withFs(patch, run) {
  const saved = Object.fromEntries(Object.keys(patch).map((name) => [name, fs[name]]))
  for (const [name, make] of Object.entries(patch)) fs[name] = make(saved[name])
  syncBuiltinESMExports()
  try {
    return run()
  } finally {
    Object.assign(fs, saved)
    syncBuiltinESMExports()
  }
}

// The file calls of `run` on vault.enc, identity.json and their folder, in order. A temp file counts as its target.
function fileCalls(dir, run) {
  const calls = []
  const open = new Map()
  const label = (path) => {
    if (path === dir) return 'folder'
    const name = basename(String(path))
    if (name.startsWith('vault.enc')) return 'vault'
    return name.startsWith('identity.json') ? 'identity' : null
  }
  const note = (what, target) => {
    const call = `${what} ${target}`
    if (target && calls.at(-1) !== call) calls.push(call)
  }
  const onPath = (what) => (real) =>
    function (path, ...rest) {
      note(what, label(path))
      return real(path, ...rest)
    }
  const onFd = (what) => (real) =>
    function (fd, ...rest) {
      note(what, open.get(fd))
      return real(fd, ...rest)
    }
  withFs(
    {
      openSync:
        (real) =>
        (path, ...rest) => {
          const fd = real(path, ...rest)
          open.set(fd, label(path))
          return fd
        },
      writeSync: onFd('write'),
      fsyncSync: onFd('flush'),
      writeFileSync: onPath('write'),
      readFileSync: onPath('read'),
      unlinkSync: onPath('delete'),
      renameSync: (real) => (from, to) => {
        note('rename', label(to))
        return real(from, to)
      }
    },
    run
  )
  return calls
}

const SAVE = (file) => [`write ${file}`, `flush ${file}`, `rename ${file}`, 'flush folder']
// The new vault.enc is read back beside the old one, and only then replaces it.
const SAVE_VAULT = SAVE('vault').toSpliced(2, 0, 'read vault')

test('setup empties the readable seed only after vault.enc is flushed, read back and in place', (t) => {
  const { dir, identity } = openPlain(t)
  const calls = fileCalls(dir, () => identity.setupVault({ ...PASS }))
  const written = calls.slice(0, calls.lastIndexOf('write identity'))
  assert.deepEqual(
    written.filter((call) => call !== 'read identity'),
    SAVE_VAULT
  )
  assert.deepEqual(calls.slice(written.length), SAVE('identity'))
  assert.equal(readableSeed(dir), '')
  assert.equal(seedInVault(dir, PASS), SEED)
})

test('every later save of the vault is flushed and read back too', async (t) => {
  const { dir, identity } = openPlain(t)
  identity.setupVault({ ...PASS })
  const saves = {
    'a second passphrase': () =>
      identity.addVaultSlot({ id: 'two', kind: 'passphrase', passphrase: 'second one' }),
    'its removal': () => identity.removeVaultSlot('two'),
    'a new account key': () => identity.switchMasterSeed(OTHER_SEED)
  }
  for (const [name, save] of Object.entries(saves)) {
    const calls = fileCalls(dir, save)
    assert.deepEqual(calls.slice(0, 5), SAVE_VAULT, name)
  }
  assert.equal(seedInVault(dir, PASS), OTHER_SEED)
})

test('a failed switch puts both files back with a flush, and never drops a vault before its seed is back', (t) => {
  const flushed = (calls, file) => {
    const at = calls.lastIndexOf(`rename ${file}`)
    return calls[at - 1] === `flush ${file}` && calls[at + 1] === 'flush folder'
  }
  const vaulted = openPlain(t)
  vaulted.identity.setupVault({ ...PASS })
  const before = readFileSync(vaultFile(vaulted.dir))
  const restore = vaulted.identity.beginSeedSwitch()
  vaulted.identity.switchMasterSeed(OTHER_SEED)
  vaulted.identity.lockVault()
  const back = fileCalls(vaulted.dir, () => restore.rollback())
  assert.ok(flushed(back, 'vault'), `vault.enc and its folder are flushed: ${back}`)
  assert.ok(flushed(back, 'identity'), `identity.json and its folder are flushed: ${back}`)
  assert.deepEqual(readFileSync(vaultFile(vaulted.dir)), before)

  // A vault set up and locked during the switch goes away again. Until the seed is readable it is the only copy.
  const plain = openPlain(t)
  const undo = plain.identity.beginSeedSwitch()
  plain.identity.setupVault({ ...PASS })
  plain.identity.lockVault()
  const calls = fileCalls(plain.dir, () => undo.rollback())
  assert.ok(
    calls.indexOf('rename identity') < calls.indexOf('delete vault'),
    `the seed is back first: ${calls}`
  )
  assert.equal(calls[calls.indexOf('delete vault') + 1], 'flush folder', 'the removal is flushed')
  assert.equal(existsSync(vaultFile(plain.dir)), false)
  assert.equal(readableSeed(plain.dir), SEED)
})

test('a failed switch puts back an identity.json that is not JSON, byte for byte', (t) => {
  const { dir, identity } = openPlain(t)
  identity.setupVault({ ...PASS })
  writeFileSync(join(dir, 'identity.json'), 'not { JSON')
  const vault = readFileSync(vaultFile(dir))
  const undo = identity.beginSeedSwitch()
  identity.switchMasterSeed(OTHER_SEED)
  identity.lockVault()
  assert.equal(
    errorOf(() => undo.rollback()),
    null
  )
  assert.equal(readFileSync(join(dir, 'identity.json'), 'utf8'), 'not { JSON')
  assert.deepEqual(readFileSync(vaultFile(dir)), vault)
})

test('a failed switch says when it cannot remove the new identity.json', (t) => {
  const identity = createIdentity({ storage: tempDir(t) })
  const undo = identity.beginSeedSwitch()
  identity.switchMasterSeed(OTHER_SEED)
  const noDelete = () => () => {
    throw ioError()
  }
  const failure = errorOf(() => withFs({ unlinkSync: noDelete }, () => undo.rollback()))
  assert.match(String(failure), /EIO/, 'the next start would open the other account')
})

for (const [spoil, change] of Object.entries(SPOILS)) {
  test(`${spoil} as the new vault.enc: a first setup keeps the readable seed`, (t) => {
    const { dir, identity } = openPlain(t)
    const failure = errorOf(() =>
      withFs(spoiled(dir, change), () => identity.setupVault({ ...PASS }))
    )
    assert.equal(readableSeed(dir), SEED, 'the only good copy of the seed stays')
    assert.ok(failure, 'setup says that it failed')
    assert.equal(identity.vaultStatus().configured, false)
    assert.deepEqual(
      readdirSync(dir).filter((name) => name.startsWith('vault.enc')),
      []
    )
    identity.setupVault({ ...PASS })
    assert.equal(seedInVault(dir, PASS), SEED, 'a retry works')
  })

  test(`${spoil} as the new vault.enc: a later save leaves the old vault, the only copy of the seed`, (t) => {
    const saves = {
      'the same setup sent again': (id) => id.setupVault({ ...PASS, vmkHex: KEY }),
      'a new slot': (id) => id.addVaultSlot({ ...PASS, kind: 'passphrase' }),
      'a slot removed': (id) => id.removeVaultSlot('two')
    }
    for (const [name, save] of Object.entries(saves)) {
      const { dir, identity } = openPlain(t)
      identity.setupVault({ ...PASS, vmkHex: KEY })
      identity.addVaultSlot({ ...PASS, id: 'two', kind: 'passphrase', passphrase: 'second one' })
      assert.equal(readableSeed(dir), '', 'control: the vault holds the only copy')
      const { slots } = identity.vaultStatus()
      const failure = errorOf(() => withFs(spoiled(dir, change), () => save(identity)))
      assert.equal(seedAfterRestart(dir, PASS), SEED, `${name}: the old slot still opens it`)
      assert.ok(failure, `${name}: the save says that it failed`)
      assert.deepEqual(identity.vaultStatus().slots, slots, name)
      assert.deepEqual(
        readdirSync(dir).filter((file) => file.includes('.tmp')),
        [],
        name
      )
    }
  })
}

// Each point where setup can no longer fail: vault.enc is in place, and the readable seed is not surely gone.
const WIPE_FAILS = {
  'identity.json cannot be written': {
    renameSync: (real) => (from, to) => {
      if (basename(to) === 'identity.json') throw ioError()
      real(from, to)
    }
  },
  'the emptied identity.json is not flushed': () => noFolderFlushAfter('identity.json'),
  'the new vault.enc is not flushed': () => noFolderFlushAfter('vault.enc')
}
for (const [name, patch] of Object.entries(WIPE_FAILS)) {
  const enroll = (t) => {
    const { dir, identity } = openPlain(t)
    const channel = identity.idVault.channelKey
    const fails = typeof patch === 'function' ? patch() : patch
    let res = null
    const failure = errorOf(() =>
      withFs(fails, () => {
        res = identity.setupVault({ vmkHex: KEY, slotKind: 'keychain' })
      })
    )
    assert.equal(failure, null, 'the vault is saved, so setup succeeded')
    assert.equal(res.vmkHex, KEY)
    assert.deepEqual([res.status.configured, res.status.seedOnDisk], [true, true])
    return { dir, identity, channel }
  }

  test(`${name}: setup succeeds, and the unlock after a restart empties the readable seed`, (t) => {
    const { dir, channel } = enroll(t)
    const next = createIdentity({ storage: dir })
    const { locked, seedOnDisk } = next.vaultStatus()
    assert.deepEqual([locked, seedOnDisk], [true, Boolean(readableSeed(dir))])
    const { status } = next.unlockVault({ vmkHex: KEY })
    assert.equal(next.idVault.channelKey, channel)
    assert.equal(readableSeed(dir), '')
    assert.equal(status.seedOnDisk, false)
  })

  test(`${name}: the next save, or a start with the key, empties the readable seed`, (t) => {
    const { dir, identity } = enroll(t)
    const started = createIdentity({ storage: dir, vaultKey: KEY })
    assert.equal(started.isDirty(), Boolean(readableSeed(dir)), 'the start saves what is dirty')
    identity.saveIdentity()
    assert.equal(readableSeed(dir), '')
    assert.equal(identity.vaultStatus().seedOnDisk, false)
    assert.equal(seedInVault(dir, { vmkHex: KEY }), SEED)
  })
}

test('a readable seed that the vault does not hold stays, with its access keys', (t) => {
  const { dir, identity } = openPlain(t)
  identity.setupVault({ ...PASS })
  const accessKeys = { [`${'ab'.repeat(32)}:1`]: 'cd'.repeat(32) }
  const other = { masterSeed: OTHER_SEED, accessKeys }
  writeFileSync(join(dir, 'identity.json'), JSON.stringify(other))
  const next = createIdentity({ storage: dir })
  assert.equal(next.vaultStatus().seedOnDisk, true)
  next.unlockVault({ ...PASS })
  next.saveIdentity()
  const kept = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
  assert.deepEqual([kept.masterSeed, kept.accessKeys], [OTHER_SEED, accessKeys])
  assert.equal(next.vaultStatus().seedOnDisk, true)
  assert.equal(seedInVault(dir, PASS), SEED)
})

// Setup could not empty identity.json, and then the account is switched: the old seed is readable until the commit.
function switchedAfterFailedWipe(t) {
  const { dir, identity } = openPlain(t)
  withFs(WIPE_FAILS['identity.json cannot be written'], () =>
    identity.setupVault({ vmkHex: KEY, slotKind: 'keychain' })
  )
  const tx = identity.beginSeedSwitch()
  identity.switchMasterSeed(OTHER_SEED)
  assert.equal(readableSeed(dir), SEED, 'a rollback still needs it')
  return { dir, identity, tx }
}

test('a committed switch empties the readable seed of the account it left, locked or not', (t) => {
  for (const lock of [false, true]) {
    const { dir, identity, tx } = switchedAfterFailedWipe(t)
    if (lock) identity.lockVault()
    tx.commit()
    assert.equal(readableSeed(dir), '')
    assert.equal(identity.vaultStatus().seedOnDisk, false)
    assert.equal(seedAfterRestart(dir, { vmkHex: KEY }), OTHER_SEED)
  }
})

test('a rolled back switch opens the old account, whose seed is still readable', (t) => {
  const { dir, identity, tx } = switchedAfterFailedWipe(t)
  tx.rollback()
  assert.equal(readableSeed(dir), SEED)
  assert.equal(identity.vaultStatus().seedOnDisk, true)
  assert.equal(seedAfterRestart(dir, { vmkHex: KEY }), SEED)
})

test('a committed switch keeps a readable seed of a third account, with its access keys', (t) => {
  const { dir, identity, tx } = switchedAfterFailedWipe(t)
  const third = {
    masterSeed: '7c'.repeat(32),
    accessKeys: { [`${'ab'.repeat(32)}:1`]: 'cd'.repeat(32) }
  }
  writeFileSync(join(dir, 'identity.json'), JSON.stringify(third))
  tx.commit()
  const kept = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
  assert.deepEqual([kept.masterSeed, kept.accessKeys], [third.masterSeed, third.accessKeys])
  assert.equal(identity.vaultStatus().seedOnDisk, true)
})

test('a committed switch stands when the old readable seed cannot be emptied', (t) => {
  const { dir, identity, tx } = switchedAfterFailedWipe(t)
  let tried = false
  const noWrite = (real) => (from, to) => {
    if (basename(to) !== 'identity.json') return real(from, to)
    tried = true
    throw ioError()
  }
  const failure = errorOf(() => withFs({ renameSync: noWrite }, () => tx.commit()))
  assert.equal(failure, null)
  assert.equal(tried, true, 'the commit tried to empty it')
  assert.equal(identity.vaultStatus().seedOnDisk, true)
  tx.rollback()
  assert.equal(seedAfterRestart(dir, { vmkHex: KEY }), OTHER_SEED)
})

test('a commit keeps the old readable seed while the new account is not surely on disk', (t) => {
  const { dir, identity } = openPlain(t)
  withFs(WIPE_FAILS['identity.json cannot be written'], () =>
    identity.setupVault({ vmkHex: KEY, slotKind: 'keychain' })
  )
  const tx = identity.beginSeedSwitch()
  const failure = errorOf(() =>
    withFs(noFolderFlushAfter('vault.enc'), () => identity.switchMasterSeed(OTHER_SEED))
  )
  assert.match(String(failure), /EIO/)
  tx.commit()
  assert.equal(readableSeed(dir), SEED)
  assert.equal(identity.vaultStatus().seedOnDisk, true)
})

test('a rollback that removes a vault opens the old account again, with its access keys', async (t) => {
  for (const save of ['saveIdentity', 'ensureVaultPersisted']) {
    const { dir, identity } = openPlain(t)
    const channel = identity.idVault.channelKey
    await identity.addAccessKey({ channel: 'ab'.repeat(32), epoch: 1, key: 'cd'.repeat(32) })
    const accessKeys = { [`${'ab'.repeat(32)}:1`]: 'cd'.repeat(32) }
    const tx = identity.beginSeedSwitch()
    identity.switchMasterSeed(OTHER_SEED)
    identity.setupVault({ ...PASS })
    identity.lockVault()
    tx.rollback()
    assert.equal(readableSeed(dir), SEED, 'control: the file is back')
    identity[save]()
    assert.equal(readableSeed(dir), SEED, `${save} saves the account that is on disk`)
    assert.equal(createIdentity({ storage: dir }).idVault.channelKey, channel)
    const saved = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
    assert.deepEqual(saved.accessKeys, accessKeys)
  }
})

test('a rollback that cannot flush identity.json keeps both accounts', (t) => {
  const { dir, identity } = openPlain(t)
  const channel = identity.idVault.channelKey
  const tx = identity.beginSeedSwitch()
  identity.switchMasterSeed(OTHER_SEED)
  identity.setupVault({ ...PASS })
  identity.lockVault()
  const failure = errorOf(() => withFs(noFolderFlushAfter('identity.json'), () => tx.rollback()))
  assert.match(String(failure), /EIO/)
  assert.equal(readableSeed(dir), SEED)
  assert.equal(
    existsSync(vaultFile(dir)),
    true,
    'the vault goes only after a flushed identity.json'
  )
  identity.unlockVault({ ...PASS })
  identity.saveIdentity()
  assert.equal(readableSeed(dir), SEED, 'the only copy of the first account stays')
  assert.equal(identity.vaultStatus().seedOnDisk, true)
  const next = createIdentity({ storage: dir })
  next.unlockVault({ ...PASS })
  next.saveIdentity()
  assert.equal(seedInVault(dir, PASS), OTHER_SEED)
  rmSync(vaultFile(dir))
  assert.equal(createIdentity({ storage: dir }).idVault.channelKey, channel)
})

test('a rollback that cannot flush vault.enc goes on with the vault and the files it put back', (t) => {
  for (const lock of [true, false]) {
    const { dir, identity } = openPlain(t)
    const channel = identity.idVault.channelKey
    identity.setupVault({ ...PASS })
    writeFileSync(join(dir, 'identity.json'), 'not { JSON')
    const tx = identity.beginSeedSwitch()
    identity.switchMasterSeed(OTHER_SEED)
    if (lock) identity.lockVault()
    const failure = errorOf(() => withFs(noFolderFlushAfter('vault.enc'), () => tx.rollback()))
    assert.match(String(failure), /EIO/)
    assert.equal(readFileSync(join(dir, 'identity.json'), 'utf8'), 'not { JSON')
    if (lock) identity.unlockVault({ ...PASS })
    assert.equal(identity.idVault.channelKey, channel)
    identity.saveIdentity()
    assert.equal(seedAfterRestart(dir, PASS), SEED)
  }
})

test('a rollback that cannot flush the removal of a vault knows that it is gone', (t) => {
  const { dir, identity } = openPlain(t)
  const tx = identity.beginSeedSwitch()
  identity.setupVault({ ...PASS })
  identity.lockVault()
  let removed = false
  const patch = {
    unlinkSync: (real) => (path) => {
      real(path)
      removed ||= basename(path) === 'vault.enc'
    },
    fsyncSync: (real) => (fd) => {
      if (removed) throw ioError()
      real(fd)
    }
  }
  const failure = errorOf(() => withFs(patch, () => tx.rollback()))
  assert.match(String(failure), /EIO/)
  assert.equal(existsSync(vaultFile(dir)), false)
  assert.equal(identity.vaultStatus().configured, false)
  assert.equal(readableSeed(dir), SEED)
})

test('a direct switch that fails leaves the engine with the account that is on disk', (t) => {
  for (const vaulted of [true, false]) {
    const { dir, identity } = openPlain(t)
    const channel = identity.idVault.channelKey
    if (vaulted) identity.setupVault({ ...PASS })
    const file = vaulted ? 'vault.enc' : 'identity.json'
    const onDisk = () => (vaulted ? seedAfterRestart(dir, PASS) : readableSeed(dir))
    const noRename = () => () => {
      throw ioError()
    }
    const early = errorOf(() =>
      withFs({ renameSync: noRename }, () => identity.switchMasterSeed(OTHER_SEED))
    )
    assert.match(String(early), /EIO/)
    assert.deepEqual([identity.idVault.channelKey, onDisk()], [channel, SEED])

    const late = errorOf(() =>
      withFs(noFolderFlushAfter(file), () => identity.switchMasterSeed(OTHER_SEED))
    )
    assert.match(String(late), /EIO/)
    assert.equal(onDisk(), OTHER_SEED, 'control: the new file is in place')
    assert.notEqual(identity.idVault.channelKey, channel)
    assert.equal(identity.isDirty(), true)
    const next = identity.idVault.channelKey
    assert.equal(identity.switchMasterSeed(OTHER_SEED).channelKey, next, 'a second try works')
    assert.equal(identity.isDirty(), false)
    if (vaulted) {
      identity.lockVault()
      identity.unlockVault({ ...PASS })
    }
    assert.equal(identity.idVault.channelKey, next)
    const restarted = createIdentity({ storage: dir })
    if (vaulted) restarted.unlockVault({ ...PASS })
    assert.equal(restarted.idVault.channelKey, next)
  }
})

test('a new vault.enc that was written well but does not open never replaces the old one', (t) => {
  const { dir, identity } = openPlain(t)
  identity.setupVault({ ...PASS, vmkHex: KEY })
  const before = readFileSync(vaultFile(dir))
  const real = sodium.crypto_secretbox_easy
  t.after(() => (sodium.crypto_secretbox_easy = real))
  sodium.crypto_secretbox_easy = (out, ...rest) => {
    real(out, ...rest)
    out[0] ^= 1
  }
  const failures = [
    () => identity.saveIdentity(),
    () => identity.setupVault({ vmkHex: KEY, slotKind: 'keychain' })
  ].map(errorOf)
  assert.deepEqual(readFileSync(vaultFile(dir)), before)
  assert.ok(failures.every(Boolean), 'both saves say that they failed')
})

test('a setup that names a slot without a wrapped key removes no slot', (t) => {
  for (const withKeychain of [true, false]) {
    const { dir, identity } = openPlain(t)
    const pass = { ...PASS, id: 'B', kind: 'passphrase' }
    if (withKeychain) {
      identity.setupVault({ vmkHex: KEY, slotKind: 'keychain' })
      identity.addVaultSlot(pass)
    } else {
      identity.setupVault({ vmkHex: KEY, slot: pass })
    }
    const { slots } = identity.vaultStatus()
    const again = identity.setupVault({ vmkHex: KEY, slot: { id: 'B', kind: 'keychain' } })
    assert.equal(seedAfterRestart(dir, PASS), SEED)
    assert.deepEqual(again.status.slots, slots)
  }
})

test('a switch to the same account, or without a vault, keeps the readable seed', (t) => {
  const plain = openPlain(t)
  const same = plain.identity.beginSeedSwitch()
  plain.identity.switchMasterSeed(SEED)
  same.commit()
  assert.equal(readableSeed(plain.dir), SEED)
  const other = plain.identity.beginSeedSwitch()
  plain.identity.switchMasterSeed(OTHER_SEED)
  other.commit()
  assert.equal(readableSeed(plain.dir), OTHER_SEED)
})

test('an account that was never saved stays unsaved until its vault is flushed', (t) => {
  const dir = tempDir(t)
  const identity = createIdentity({ storage: dir, masterSeed: SEED })
  assert.equal(identity.isDirty(), true, 'control')
  const failure = errorOf(() =>
    withFs(noFolderFlushAfter('vault.enc'), () => identity.setupVault({ ...PASS }))
  )
  assert.equal(failure, null)
  assert.equal(identity.isDirty(), true)
  assert.equal(identity.vaultStatus().seedOnDisk, false, 'no seed was ever readable')
  identity.saveIdentity()
  assert.equal(identity.isDirty(), false)
  assert.equal(seedInVault(dir, PASS), SEED)
})

test('a new slot whose folder flush fails is known to the engine, as it is on disk', (t) => {
  const { dir, identity } = openPlain(t)
  identity.setupVault({ ...PASS })
  const failure = errorOf(() =>
    withFs(noFolderFlushAfter('vault.enc'), () =>
      identity.addVaultSlot({ ...PASS, id: 'two', kind: 'passphrase' })
    )
  )
  assert.match(String(failure), /EIO/)
  const ids = (slots) => slots.map((slot) => slot.id)
  const onDisk = JSON.parse(readFileSync(vaultFile(dir), 'utf8')).slots
  assert.equal(onDisk.length, 2, 'control: the new file is in place')
  assert.deepEqual(ids(identity.vaultStatus().slots), ids(onDisk))
})

test('a refused or failed setup leaves a guest without an identity, and an identity as it was', (t) => {
  const noWrite = {
    renameSync: () => () => {
      throw Object.assign(new Error('EIO: i/o error, rename'), { code: 'EIO' })
    }
  }
  const attempts = {
    'a short passphrase': [{ passphrase: 'abc' }],
    'an unknown slot kind': [{ slotKind: 'retina' }],
    'a bad master key': [{ vmkHex: 'not a key' }],
    'no way to open it after a lost reply': [{ slotKind: 'keychain', slotLabel: 'Phone' }],
    'a failed write': [{ ...PASS }, noWrite]
  }
  const state = (identity) => ({
    channel: identity.idVault?.channelKey,
    guest: !identity.idVault,
    dirty: identity.isDirty(),
    configured: identity.vaultStatus().configured
  })
  for (const [name, [opts, patch = {}]] of Object.entries(attempts)) {
    const guestDir = tempDir(t)
    const guest = createIdentity({ storage: guestDir })
    const { dir, identity: owner } = openPlain(t)
    for (const [who, identity] of Object.entries({ guest, owner })) {
      const before = state(identity)
      assert.equal(before.guest, who === 'guest', 'control')
      assert.ok(
        errorOf(() => withFs(patch, () => identity.setupVault(opts))),
        `${who}, ${name}`
      )
      assert.deepEqual(state(identity), before, `${who}, ${name}`)
    }
    assert.equal(readableSeed(dir), SEED, name)
    guest.saveIdentity()
    assert.equal(readableSeed(guestDir), '', `${name}: a later save writes no identity`)
  }
})
for (const [name, patch] of Object.entries({
  'a full disk': {
    writeSync: (real) => (fd, data) => {
      real(fd, data.subarray(0, 8))
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    },
    writeFileSync: () => () => {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
    }
  },
  'a failed flush': {
    fsyncSync: () => () => {
      throw Object.assign(new Error('EIO: i/o error, fsync'), { code: 'EIO' })
    }
  }
})) {
  test(`${name}: a first setup keeps the seed readable, a later save keeps the old vault`, async (t) => {
    const { dir, identity } = openPlain(t)
    assert.throws(() => withFs(patch, () => identity.setupVault({ ...PASS })), /ENOSPC|EIO/)
    assert.equal(readableSeed(dir), SEED)
    assert.equal(existsSync(vaultFile(dir)), false)

    identity.setupVault({ ...PASS })
    const before = readFileSync(vaultFile(dir))
    assert.throws(
      () => withFs(patch, () => identity.addVaultSlot({ ...PASS, kind: 'passphrase' })),
      /ENOSPC|EIO/
    )
    assert.deepEqual(readFileSync(vaultFile(dir)), before)
    assert.equal(seedInVault(dir, PASS), SEED)
  })
}

test('a second setup without the key, or with another one, changes nothing', (t) => {
  for (const opts of [
    { passphrase: 'second passphrase', iterations: 10_000 },
    { vmkHex: OTHER_KEY, slotKind: 'keychain', slotLabel: 'New phone' }
  ]) {
    const { dir, identity } = openPlain(t)
    const first = identity.setupVault({ ...PASS, vmkHex: KEY })
    identity.addVaultSlot({ kind: 'passphrase', passphrase: 'another way in', iterations: 10_000 })
    const before = readFileSync(vaultFile(dir))
    let failure = null
    try {
      identity.setupVault(opts)
    } catch (err) {
      failure = err
    }
    assert.deepEqual(readFileSync(vaultFile(dir)), before, 'vault.enc keeps its bytes')
    assert.match(String(failure?.message), EXISTS)
    assert.equal(identity.reopenVaultKey(), first.vmkHex)
    for (const passphrase of [PASS.passphrase, 'another way in']) {
      assert.equal(seedInVault(dir, { passphrase }), SEED)
    }
  }
})

test('a second setup with the same key keeps the vault and adds only a new way in', (t) => {
  const { dir, identity } = openPlain(t)
  const keychain = { vmkHex: KEY, slotKind: 'keychain', slotLabel: 'My phone' }
  const [first] = identity.setupVault({ ...keychain }).status.slots
  identity.addVaultSlot({ kind: 'passphrase', ...PASS })

  // The answer to the first call was lost, and the app sends the same call again.
  const again = identity.setupVault({ ...keychain, vmkHex: KEY.toUpperCase() })
  assert.equal(again.vmkHex, KEY)
  assert.deepEqual(
    again.status.slots.map((slot) => slot.kind),
    ['keychain', 'passphrase']
  )
  assert.equal(again.status.slots[0].id, first.id)

  const added = identity.setupVault({ vmkHex: KEY, passphrase: 'added later', iterations: 10_000 })
  assert.equal(added.status.slots.length, 3)
  for (const creds of [{ vmkHex: KEY }, PASS, { passphrase: 'added later' }]) {
    assert.equal(seedInVault(dir, creds), SEED)
  }
  assert.equal(readableSeed(dir), '')
})

test('a setup with the same key replaces the slot of the same id, as adding a slot does', (t) => {
  const { dir, identity } = openPlain(t)
  const slot = { ...PASS, id: 'tv', kind: 'passphrase' }
  identity.setupVault({ vmkHex: KEY, slot })
  const again = identity.setupVault({ vmkHex: KEY, slot: { ...slot, passphrase: 'a newer one' } })
  assert.deepEqual(
    again.status.slots.map((s) => s.id),
    ['tv']
  )
  assert.equal(seedAfterRestart(dir, { passphrase: 'a newer one' }), SEED)
  assert.equal(seedAfterRestart(dir, PASS), null)
})

test('setup keeps a vault.enc that it cannot read', (t) => {
  for (const text of ['', '{ "v": 1, "nonce": "cut off he', '{"v":2,"nonce":"","ct":""}']) {
    const { dir, identity } = openPlain(t)
    writeFileSync(vaultFile(dir), text)
    let failure = null
    try {
      identity.setupVault({ ...PASS, vmkHex: KEY })
    } catch (err) {
      failure = err
    }
    assert.equal(readFileSync(vaultFile(dir), 'utf8'), text)
    assert.match(String(failure?.message), /vault\.enc.*cannot be read/)
    assert.equal(readableSeed(dir), SEED)
  }
})

test('follows sealed before a second setup still open after a lock, an unlock and a restart', async (t) => {
  const { dir, identity } = openPlain(t)
  identity.setupVault({ ...PASS })
  const openFollows = (id) =>
    createDiscover({
      storage: dir,
      fetchBytes: async () => {
        throw new Error('unexpected network fetch')
      },
      isVaultConfigured: id.isVaultConfigured,
      isVaultLocked: id.isVaultLocked,
      encryptAtRest: id.encryptAtRest,
      decryptAtRest: id.decryptAtRest
    })
  const names = (discover) => discover.listCreators().creators.map((creator) => creator.name)
  const discover = openFollows(identity)
  await discover.followCreator({
    source: 'rumble',
    id: 'rumble:c/CreatorOne',
    name: 'Creator One',
    url: 'https://rumble.com/c/CreatorOne'
  })
  // The app's own wiring (peer-api.js).
  identity.onVaultSetup(() => discover.reloadFromVault())
  identity.onVaultLock(() => discover.clearForVaultLock())
  identity.onVaultUnlock(() => discover.reloadFromVault())
  const ways = [PASS]
  try {
    identity.setupVault({ passphrase: 'second passphrase', iterations: 10_000 })
    ways.push({ passphrase: 'second passphrase' })
  } catch (err) {
    assert.match(err.message, EXISTS)
  }

  identity.lockVault()
  identity.unlockVault(ways.at(-1))
  assert.deepEqual(names(discover), ['Creator One'])

  const restarted = createIdentity({ storage: dir })
  restarted.unlockVault(ways.at(-1))
  assert.deepEqual(names(openFollows(restarted)), ['Creator One'])
})

test('a first setup answers each app as before', (t) => {
  const prf = { credentialId: 'Y3JlZC0x', saltHex: 'aa'.repeat(32), prfOutputHex: 'bb'.repeat(32) }
  const callers = {
    'web page, passphrase': [{ ...PASS, slotLabel: 'Passphrase' }, 'passphrase', PASS],
    'web page, passkey': [
      { kind: 'passkey', label: 'Passkey (localhost)', rpId: 'localhost', ...prf },
      'passkey',
      { prfOutputHex: prf.prfOutputHex }
    ],
    'phone, iPhone and Mac': [
      { vmkHex: KEY, slotKind: 'keychain', slotLabel: 'Phone' },
      'keychain',
      { vmkHex: KEY }
    ],
    TV: [{ ...PASS, slotLabel: 'Living room' }, 'passphrase', PASS]
  }
  for (const [name, [opts, kind, creds]] of Object.entries(callers)) {
    const { dir, identity } = openPlain(t)
    const res = identity.setupVault(opts)
    assert.match(res.vmkHex, /^[0-9a-f]{64}$/, name)
    if (opts.vmkHex) assert.equal(res.vmkHex, opts.vmkHex, name)
    assert.deepEqual([res.status.configured, res.status.locked], [true, false], name)
    assert.deepEqual(
      res.status.slots.map((slot) => slot.kind),
      [kind],
      name
    )
    assert.equal(readableSeed(dir), '', name)
    assert.equal(seedInVault(dir, creds), SEED, name)
  }
})
