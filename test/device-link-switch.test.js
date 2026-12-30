// A device link opens another account to check it. Until that check has passed, the files keep the old account, and
// nothing else may save. Made-up seeds, keys and creators only.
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
import { Duplex } from 'streamx'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { createDiscover } from '../src/discover.js'
import { createApi } from '../src/http.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'
import { createIdentity } from '../src/node/identity.js'
import { createCandidateDialer } from '../src/node/pair-candidate-dialer.js'
import { createCandidateHost } from '../src/node/pair-candidate-host.js'

const OLD_SEED = '5a'.repeat(32)
const NEW_SEED = '6b'.repeat(32)
const THIRD_SEED = '7c'.repeat(32)
const KEY = 'c1'.repeat(32)
const SETUP = { passphrase: 'made-up passphrase', iterations: 10_000 }
const ACCESS = { channel: 'ab'.repeat(32), epoch: 1, key: 'cd'.repeat(32) }
const NO_SETUP =
  'A device link is in progress, so no vault was made. Try again when it has finished.'
const STILL_CHECKING = 'Another device link is still being checked. Try again in a moment.'

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'device-link-switch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function errorOf(run) {
  try {
    run()
    return null
  } catch (err) {
    return err
  }
}

// Replaces the `fs` functions named in `patch` (each a function of the original) until the returned undo runs.
function patchFs(patch) {
  const saved = Object.fromEntries(Object.keys(patch).map((name) => [name, fs[name]]))
  for (const [name, make] of Object.entries(patch)) fs[name] = make(saved[name])
  syncBuiltinESMExports()
  return () => {
    Object.assign(fs, saved)
    syncBuiltinESMExports()
  }
}

function withFs(patch, run) {
  const undo = patchFs(patch)
  try {
    return run()
  } finally {
    undo()
  }
}

const ioError = () => Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })

const noRename = (file) => () => ({
  renameSync: (real) => (from, to) => {
    if (basename(to) === file) throw ioError()
    real(from, to)
  }
})

// The folder cannot be flushed once `file` was renamed into it.
const noFolderFlush = (file) => () => {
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

const files = (dir) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), 'utf8')])
  )
const saved = (dir) => JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
const channelOf = (seed) => (seed ? deriveIdentityFromSeed(seed).channelKey : undefined)

// The folders a link can start from. In `half` a setup could not empty identity.json: the seed is readable too.
const STARTS = {
  guest: () => null,
  plain: () => {},
  vaulted: (identity) => identity.setupVault({ ...SETUP }),
  half: (identity) => withFs(noRename('identity.json')(), () => identity.setupVault({ ...SETUP }))
}

function open(t, start) {
  const dir = tempDir(t)
  const seed = start === 'guest' ? '' : OLD_SEED
  if (seed) writeFileSync(join(dir, 'identity.json'), JSON.stringify({ masterSeed: seed }))
  const identity = createIdentity({ storage: dir, guest: !seed })
  STARTS[start](identity)
  return { dir, identity, seed, vaulted: start === 'vaulted' || start === 'half' }
}

function openSwitch(t, start = 'plain') {
  const s = open(t, start)
  return { ...s, before: files(s.dir), tx: s.identity.beginSeedSwitch(NEW_SEED) }
}

function restart({ dir, vaulted }) {
  const identity = createIdentity({ storage: dir, guest: true })
  if (vaulted) identity.unlockVault({ ...SETUP })
  return identity
}

// The account is open now, and still there after a restart, a save and another restart.
function assertAccount(s, seed, what = '') {
  if (s.identity.isVaultLocked()) s.identity.unlockVault({ ...SETUP })
  assert.equal(s.identity.idVault?.channelKey, channelOf(seed), `${what}: the account is open`)
  assert.equal(restart(s).idVault?.channelKey, channelOf(seed), `${what}: after a restart`)
  if (!seed) return assert.equal(s.identity.isGuest(), true, what)
  s.identity.saveIdentity()
  assert.equal(s.identity.isDirty(), false, what)
  assert.equal(restart(s).idVault?.channelKey, channelOf(seed), `${what}: after a save`)
}

for (const start of Object.keys(STARTS)) {
  test(`${start}: an open link changes no file, and neither does its rollback`, (t) => {
    const s = openSwitch(t, start)
    assert.equal(s.identity.idVault.channelKey, channelOf(NEW_SEED), 'the check sees the new one')
    assert.deepEqual(files(s.dir), s.before)
    s.tx.rollback()
    assert.deepEqual(files(s.dir), s.before)
    assertAccount(s, s.seed)
  })

  test(`${start}: a link that passed its check is saved, and leaves no readable old seed`, (t) => {
    const s = openSwitch(t, start)
    s.tx.commit()
    assert.equal(saved(s.dir).masterSeed, s.vaulted ? '' : NEW_SEED)
    assert.equal(s.identity.vaultStatus().seedOnDisk, false)
    assertAccount(s, NEW_SEED)
  })

  test(`${start}: a link that cannot be saved goes back to the old account`, (t) => {
    const s = openSwitch(t, start)
    const fault = noRename(s.vaulted ? 'vault.enc' : 'identity.json')
    const failure = errorOf(() => withFs(fault(), () => s.tx.commit()))
    assert.match(String(failure), /EIO/)
    assert.ok(!failure.replaced)
    assert.deepEqual(files(s.dir), s.before)
    s.tx.rollback()
    assertAccount(s, s.seed)
    s.identity.setupVault({ ...SETUP, vmkHex: s.identity.reopenVaultKey() || '' })
    if (s.seed) assertAccount({ ...s, vaulted: true }, s.seed, 'setup works again')
  })
}

test('a readable file that is not JSON stays as it is until the link is saved', (t) => {
  const s = open(t, 'vaulted')
  writeFileSync(join(s.dir, 'identity.json'), 'not { JSON')
  const before = files(s.dir)
  const tx = s.identity.beginSeedSwitch(NEW_SEED)
  s.identity.lockVault()
  tx.rollback()
  assert.deepEqual(files(s.dir), before)
})

// The switch is saved once its first file is in place, whatever fails after that. The way back is gone.
const LATE_FAULTS = [
  ['guest', 'the folder flush', noFolderFlush('identity.json')],
  ['plain', 'the folder flush', noFolderFlush('identity.json')],
  ['vaulted', 'the folder flush of vault.enc', noFolderFlush('vault.enc')],
  ['vaulted', 'identity.json', noRename('identity.json')],
  ['half', 'the folder flush of vault.enc', noFolderFlush('vault.enc')],
  ['half', 'identity.json', noRename('identity.json')],
  ['half', 'the folder flush of identity.json', noFolderFlush('identity.json')]
]
const SWITCHES = {
  'a link': (identity) => {
    const tx = identity.beginSeedSwitch(NEW_SEED)
    return { save: () => tx.commit(), undo: () => tx.rollback() }
  },
  'a direct switch': (identity) => ({
    save: () => identity.switchMasterSeed(NEW_SEED),
    undo: () => {}
  })
}
for (const [kind, begin] of Object.entries(SWITCHES)) {
  test(`${kind} whose first file is in place stays, and the next save finishes it`, (t) => {
    const finish = {
      'a save': (identity) => identity.saveIdentity(),
      ensureVaultPersisted: (identity) => identity.ensureVaultPersisted(),
      'the same switch again': (identity) => identity.switchMasterSeed(NEW_SEED),
      'a lock and an unlock': (identity, vaulted) => {
        if (!vaulted) return identity.saveIdentity()
        identity.lockVault()
        identity.unlockVault({ ...SETUP })
      }
    }
    for (const [start, what, fault] of LATE_FAULTS) {
      for (const [how, retry] of Object.entries(finish)) {
        const name = `${start}, ${what}, ${how}`
        const s = open(t, start)
        const { save, undo } = begin(s.identity)
        const failure = errorOf(() => withFs(fault(), save))
        assert.match(String(failure), /EIO/, name)
        assert.equal(failure.replaced, true, name)
        undo()
        assert.equal(s.identity.idVault.channelKey, channelOf(NEW_SEED), name)
        assert.equal(s.identity.isDirty(), true, name)
        assert.equal(restart(s).idVault.channelKey, channelOf(NEW_SEED), name)
        retry(s.identity, s.vaulted)
        assert.equal(saved(s.dir).masterSeed, s.vaulted ? '' : NEW_SEED, name)
        assertAccount(s, NEW_SEED, name)
      }
    }
  })
}

test('the old readable seed stays until the vault of the new account is surely on disk', (t) => {
  for (const [kind, begin] of Object.entries(SWITCHES)) {
    const s = open(t, 'half')
    const { save } = begin(s.identity)
    errorOf(() => withFs(noFolderFlush('vault.enc')(), save))
    assert.equal(saved(s.dir).masterSeed, OLD_SEED, kind)
    assert.equal(s.identity.vaultStatus().seedOnDisk, true, kind)
  }
})

test('a switch back after a half saved one is written, not skipped', (t) => {
  for (const [start, what, fault] of LATE_FAULTS) {
    const s = open(t, start)
    errorOf(() => withFs(fault(), () => s.identity.switchMasterSeed(NEW_SEED)))
    s.identity.switchMasterSeed(OLD_SEED)
    assertAccount(s, OLD_SEED, `${start}, ${what}`)
  }
})

test('a switch keeps the readable seed of a third account, with its access keys', (t) => {
  for (const [kind, begin] of Object.entries(SWITCHES)) {
    const s = open(t, 'half')
    const { save } = begin(s.identity)
    const third = { masterSeed: THIRD_SEED, accessKeys: { [`${ACCESS.channel}:1`]: ACCESS.key } }
    writeFileSync(join(s.dir, 'identity.json'), JSON.stringify(third))
    save()
    const { masterSeed, accessKeys } = saved(s.dir)
    assert.deepEqual({ masterSeed, accessKeys }, third, kind)
    assert.equal(s.identity.vaultStatus().seedOnDisk, true, kind)
  }
})

test('a link to the account that is open keeps it', (t) => {
  for (const start of ['plain', 'vaulted']) {
    for (const end of ['commit', 'rollback']) {
      const s = open(t, start)
      s.identity.beginSeedSwitch(OLD_SEED)[end]()
      assertAccount(s, OLD_SEED, `${start}, ${end}`)
    }
  }
})

test('a lock during the check drops the new account, also when it is unlocked again', (t) => {
  for (const start of ['vaulted', 'half']) {
    for (const [name, end] of Object.entries({
      locked: () => {},
      'unlocked again': (identity) => identity.unlockVault({ ...SETUP })
    })) {
      const s = openSwitch(t, start)
      s.identity.lockVault()
      end(s.identity)
      const failure = errorOf(() => s.tx.commit())
      assert.equal(failure?.code, 'vault_locked', name)
      s.tx.rollback()
      assert.equal(s.identity.isVaultLocked(), name === 'locked')
      assertAccount(s, OLD_SEED, `${start}, ${name}`)
      s.identity.beginSeedSwitch(NEW_SEED).commit()
      assertAccount(s, NEW_SEED, 'the next link works')
    }
  }
})

test('an unlock of the open vault during the check drops the new account', (t) => {
  for (const end of ['commit', 'rollback']) {
    const s = open(t, 'vaulted')
    const before = files(s.dir)
    const tx = s.identity.beginSeedSwitch(NEW_SEED)
    s.identity.unlockVault({ ...SETUP })
    if (end === 'commit') assert.throws(() => tx.commit(), { code: 'vault_locked' })
    else tx.rollback()
    assert.deepEqual(files(s.dir), before, `${end}: nothing is written`)
    assertAccount(s, OLD_SEED, end)
  }
})

test('nothing else is saved while a link is open, and everything works after it', async (t) => {
  const slot = { ...SETUP, id: 'two', kind: 'passphrase' }
  const calls = {
    setupVault: [{ ...SETUP, vmkHex: KEY }],
    beginSeedSwitch: [THIRD_SEED],
    switchMasterSeed: [THIRD_SEED],
    addVaultSlot: [slot],
    removeVaultSlot: ['two'],
    addAccessKey: [ACCESS],
    saveIdentity: [],
    ensureVaultPersisted: []
  }
  for (const [name, args] of Object.entries(calls)) {
    const text = name === 'setupVault' ? NO_SETUP : STILL_CHECKING
    for (const start of ['guest', 'plain', 'vaulted']) {
      const s = open(t, start)
      if (start === 'vaulted') s.identity.addVaultSlot(slot)
      const before = files(s.dir)
      const tx = s.identity.beginSeedSwitch(NEW_SEED)
      await assert.rejects(
        async () => s.identity[name](...args),
        { code: 'seed_switch_in_progress', message: text },
        `${name}, ${start}`
      )
      assert.deepEqual(files(s.dir), before, `${name}, ${start}: nothing is written`)
      assert.equal(s.identity.idVault.channelKey, channelOf(NEW_SEED))
      assert.equal(s.identity.accessKeys.size, 0)
      tx.commit()
      assertAccount(s, NEW_SEED, `${name}, ${start}`)
    }
  }
})

function assertRefused({ dir, identity }) {
  const before = files(dir)
  assert.throws(() => identity.setupVault({ ...SETUP }), { message: NO_SETUP })
  assert.deepEqual(files(dir), before, 'a refused setup writes nothing')
  assert.equal(identity.vaultStatus().configured, false)
}

function assertSetupKeeps(s, seed) {
  s.identity.setupVault({ ...SETUP })
  assert.equal(saved(s.dir).masterSeed, '', 'the readable seed is gone')
  assertAccount({ ...s, vaulted: true }, seed, 'after setup')
}

test('setup during an open switch is refused; it works after the switch, saved or not', (t) => {
  for (const [end, seed] of Object.entries({ commit: NEW_SEED, rollback: OLD_SEED })) {
    const s = openSwitch(t)
    assertRefused(s)
    s.tx[end]()
    assertAccount(s, seed, end)
    assertSetupKeeps(s, seed)
  }
})

// A cancelled pairing leaves its switch open until its check ends, and a new pairing can start before that.
test('a second switch is refused while one is open, so its end cannot let setup in', (t) => {
  const s = openSwitch(t)
  assert.throws(() => s.identity.beginSeedSwitch(THIRD_SEED), {
    code: 'seed_switch_in_progress',
    message: STILL_CHECKING
  })
  assertRefused(s)
  s.tx.rollback()
  assertAccount(s, OLD_SEED)
  const next = s.identity.beginSeedSwitch(THIRD_SEED)
  s.tx.rollback()
  assert.throws(() => s.tx.commit(), 'an ended link cannot be saved')
  assertRefused(s)
  next.commit()
  assertSetupKeeps(s, THIRD_SEED)
})

test('POST /v1/vault/setup is refused during an open switch and works after it', async (t) => {
  const s = openSwitch(t)
  const { setupVault, vaultStatus } = s.identity
  const node = { setupVault, vaultStatus, status: () => ({ peers: 0 }) }
  const api = createApi({ node, acquirer: null, cast: null })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => api.close(resolve)))
  const setup = async () => {
    const res = await fetch(`http://127.0.0.1:${api.address().port}/v1/vault/setup`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(SETUP)
    })
    return { status: res.status, body: await res.json() }
  }
  const refused = await setup()
  assert.deepEqual([refused.status, refused.body.error], [400, NO_SETUP])
  assert.deepEqual(files(s.dir), s.before, 'a refused setup writes nothing')

  s.tx.commit()
  const done = await setup()
  assert.equal(done.status, 200)
  assert.equal(done.body.status.configured, true)
})

test('follows survive a setup during a switch that then fails while the vault is locked', (t) => {
  const s = openSwitch(t)
  const creator = {
    id: 'youtube:made-up',
    source: 'youtube',
    handle: '',
    name: 'Made Up',
    url: 'https://example.org/made-up',
    channelId: 'made-up',
    avatarUrl: '',
    followedAt: 1
  }
  const list = { version: 1, creators: [creator] }
  writeFileSync(join(s.dir, 'discover.json'), JSON.stringify(list))
  const openDiscover = (identity) =>
    createDiscover({
      storage: s.dir,
      isVaultConfigured: () => identity.vaultStatus().configured,
      isVaultLocked: () => identity.vaultStatus().locked,
      encryptAtRest: identity.encryptAtRest,
      decryptAtRest: identity.decryptAtRest
    })
  const names = (discover) => discover.listCreators().creators.map((c) => c.name)
  const discover = openDiscover(s.identity)
  s.identity.onVaultSetup(discover.reloadFromVault)
  s.identity.onVaultLock(discover.clearForVaultLock)
  assert.deepEqual(names(discover), ['Made Up'])
  errorOf(() => s.identity.setupVault({ ...SETUP }))
  s.identity.lockVault()
  s.tx.rollback()
  assert.deepEqual(names(openDiscover(createIdentity({ storage: s.dir }))), ['Made Up'])
})

async function noisePair(hostKeyPair, phoneKeyPair) {
  const end = (peer) =>
    new Duplex({
      write(data, cb) {
        peer().push(data)
        cb(null)
      }
    })
  const a = end(() => b)
  const b = end(() => a)
  const pair = [
    new NoiseSecretStream(false, a, { keyPair: hostKeyPair }),
    new NoiseSecretStream(true, b, { keyPair: phoneKeyPair })
  ]
  for (const conn of pair) conn.on('error', () => {})
  await Promise.all(pair.map((conn) => conn.opened))
  return pair
}

const fakeNet = () => ({
  swarm: {
    keyPair: NoiseSecretStream.keyPair(),
    join: () => ({ refresh: async () => {}, destroy: async () => {} }),
    joinPeer: () => {}
  },
  lan: null,
  peerConns: new Set(),
  connListeners: new Set(),
  joinLanTopic: () => {},
  leaveLanTopic: () => {}
})

// A TV that shows link codes, and phones that link it to their account.
function openTv(t, start) {
  const s = open(t, start)
  const net = fakeNet()
  const events = []
  const context = (identity, ownNet) => ({
    identity,
    net: ownNet,
    life: { closing: false },
    update: () => {}
  })
  const host = createCandidateHost(context(s.identity, net), {
    notify: () => {},
    emitEvent: (ev) => events.push(ev)
  })
  t.after(() => host.close())
  const link = async (seed, verifyLink) => {
    const { qrPayload } = host.start({ deviceName: 'Made-up TV', verifyLink })
    const phoneNet = fakeNet()
    const identity = createIdentity({ storage: tempDir(t), masterSeed: seed })
    const phone = createCandidateDialer(context(identity, phoneNet), {
      notify: () => {},
      emitEvent: () => {}
    })
    const [tvEnd, phoneEnd] = await noisePair(net.swarm.keyPair, phoneNet.swarm.keyPair)
    t.after(() => {
      phone.close()
      tvEnd.destroy()
      phoneEnd.destroy()
    })
    for (const [n, conn] of [
      [net, tvEnd],
      [phoneNet, phoneEnd]
    ]) {
      n.peerConns.add(conn)
      for (const fn of n.connListeners) fn(conn)
    }
    const offer = { uri: qrPayload, phoneName: 'Made-up phone', timeoutMs: 5_000 }
    const { requestId } = await phone.accept(offer)
    return phone.approve(requestId)
  }
  const ends = () => events.filter((ev) => ev.type === 'linked' || ev.type === 'failed')
  return { ...s, before: files(s.dir), host, link, ends }
}

for (const start of Object.keys(STARTS)) {
  test(`${start}: a link cancelled or replaced during its check is not saved when the check passes`, async (t) => {
    for (const [name, end] of Object.entries({
      cancelled: (tv) => tv.host.cancel(),
      replaced: (tv) => tv.host.start({ deviceName: 'Made-up TV' })
    })) {
      const tv = openTv(t, start)
      let checked
      const passed = new Promise((resolve) => (checked = resolve))
      const linking = tv
        .link(NEW_SEED, async () => {
          end(tv)
          setTimeout(checked, 50)
          return { linked: true }
        })
        .catch(() => {})
      await Promise.all([linking, passed])
      assert.deepEqual(files(tv.dir), tv.before, name)
      assert.deepEqual(
        tv.ends().map((ev) => [ev.type, ev.reason]),
        name === 'cancelled' ? [['failed', 'cancelled']] : []
      )
      assertAccount(tv, tv.seed, name)
    }
  })
}

test('a second link during a check is refused with a text for the user, and the first one still links', async (t) => {
  const tv = openTv(t, 'plain')
  // The new code ends the first phone's connection, so only the second phone's answer counts here.
  const second = await new Promise((resolve) => {
    const check = async () => {
      resolve(await tv.link(THIRD_SEED, null).catch((err) => err))
      return { linked: true }
    }
    tv.link(NEW_SEED, check).catch(() => {})
  })
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(second.linked, false)
  assert.equal(second.reason, STILL_CHECKING)
  assert.deepEqual(
    tv.ends().map((ev) => [ev.type, ev.reason]),
    [['failed', STILL_CHECKING]]
  )
  assertAccount(tv, OLD_SEED, 'the second code replaced the first link')
  assert.equal((await tv.link(NEW_SEED, null)).linked, true)
  assertAccount(tv, NEW_SEED)
})

test('a link whose first file is in place is reported as linked; one that wrote nothing as failed', async (t) => {
  const faults = [
    ...LATE_FAULTS.map(([start, , fault]) => [start, fault, true]),
    ['guest', noRename('identity.json'), false],
    ['vaulted', noRename('vault.enc'), false]
  ]
  for (const [start, fault, linked] of faults) {
    const tv = openTv(t, start)
    let undo = () => {}
    const res = await tv
      .link(NEW_SEED, async () => {
        undo = patchFs(fault())
        return { linked: true }
      })
      .finally(() => undo())
    assert.equal(res.linked, linked, start)
    assert.deepEqual(
      tv.ends().map((ev) => ev.type),
      [linked ? 'linked' : 'failed']
    )
    assertAccount(tv, linked ? NEW_SEED : tv.seed, start)
  }
})

test('a refused switch leaves the folder without an identity as it was', (t) => {
  const s = open(t, 'guest')
  assert.throws(() => s.identity.beginSeedSwitch('not a seed'))
  assert.equal(s.identity.isGuest(), true)
  assert.equal(existsSync(join(s.dir, 'identity.json')), false)
  s.identity.beginSeedSwitch(NEW_SEED).commit()
  assertAccount(s, NEW_SEED)
})
