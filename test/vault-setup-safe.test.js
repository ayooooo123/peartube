// The account key survives a power cut and a second vault setup: the readable seed goes only after vault.enc is on disk
// and opens, and a setup never replaces the key of a vault that is there.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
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

test('setup empties the readable seed only after vault.enc is flushed, in place and read back', (t) => {
  const { dir, identity } = openPlain(t)
  const calls = fileCalls(dir, () => identity.setupVault({ ...PASS }))
  assert.deepEqual(calls, [...SAVE('vault'), 'read vault', ...SAVE('identity')])
  assert.equal(readableSeed(dir), '')
  assert.equal(seedInVault(dir, PASS), SEED)
})

test('every later save of the vault is flushed too', async (t) => {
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
    assert.deepEqual(calls.slice(0, 4), SAVE('vault'), name)
  }
  assert.equal(seedInVault(dir, PASS), OTHER_SEED)
})

test('a failed switch puts both files back with a flush, and never drops a vault before its seed is back', (t) => {
  const flushedBefore = (calls, file) => {
    const at = calls.lastIndexOf(`rename ${file}`)
    return calls[at - 1] === `flush ${file}`
  }
  const vaulted = openPlain(t)
  vaulted.identity.setupVault({ ...PASS })
  const before = readFileSync(vaultFile(vaulted.dir))
  const restore = vaulted.identity.beginSeedSwitch()
  vaulted.identity.switchMasterSeed(OTHER_SEED)
  vaulted.identity.lockVault()
  const back = fileCalls(vaulted.dir, () => restore.rollback())
  assert.ok(flushedBefore(back, 'vault'), `vault.enc is flushed: ${back}`)
  assert.ok(flushedBefore(back, 'identity'), `identity.json is flushed: ${back}`)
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
  assert.equal(existsSync(vaultFile(plain.dir)), false)
  assert.equal(readableSeed(plain.dir), SEED)
})

test('a setup whose vault.enc is empty after the save keeps the readable seed', (t) => {
  const { dir, identity } = openPlain(t)
  // What a power cut leaves of a file that was renamed before its bytes were on disk.
  const emptied = (real) => (from, to) => {
    real(from, to)
    if (basename(to) === 'vault.enc') fs.truncateSync(to, 0)
  }
  let failure = null
  withFs({ renameSync: emptied }, () => {
    try {
      identity.setupVault({ ...PASS })
    } catch (err) {
      failure = err
    }
  })
  assert.equal(readableSeed(dir), SEED, 'the only good copy of the seed stays')
  assert.ok(failure, 'setup says that it failed')
  assert.equal(identity.vaultStatus().configured, false)
  assert.equal(existsSync(vaultFile(dir)), false, 'the next start finds no broken vault')
  identity.setupVault({ ...PASS })
  assert.equal(seedInVault(dir, PASS), SEED, 'a retry works')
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
      assert.throws(() => withFs(patch, () => identity.setupVault(opts)), `${who}, ${name}`)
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

test('the same setup sent again finishes one that could not empty the readable seed', (t) => {
  const { dir, identity } = openPlain(t)
  const setup = { vmkHex: KEY, slotKind: 'keychain' }
  const noIdentity = (real) => (from, to) => {
    if (basename(to) === 'identity.json') throw new Error('EIO: i/o error, rename')
    return real(from, to)
  }
  assert.throws(() => withFs({ renameSync: noIdentity }, () => identity.setupVault({ ...setup })))
  assert.equal(readableSeed(dir), SEED)
  assert.equal(seedInVault(dir, { vmkHex: KEY }), SEED)
  identity.setupVault({ ...setup })
  assert.equal(readableSeed(dir), '')
  assert.equal(seedInVault(dir, { vmkHex: KEY }), SEED)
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
