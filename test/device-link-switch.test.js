// A device link opens another account to check it. Until that check has passed, the files keep the old account, and
// nothing else may save. Made-up seeds, keys and creators only.
import test from 'node:test'
import assert from 'node:assert/strict'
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
import { basename, join } from 'node:path'
import Autobee from 'autobee'
import RocksDB from 'rocksdb-native'
import { Duplex } from 'streamx'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import { accountTopic, encryptAccountValue } from '../src/account-apply.js'
import { createDiscover } from '../src/discover.js'
import { createApi } from '../src/http.js'
import { deriveIdentityFromSeed } from '../src/mnemonic.js'
import { createAccountSync } from '../src/node/account.js'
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
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map(({ name }) => [name, readFileSync(join(dir, name), 'utf8')])
      .sort()
  )
const saved = (dir) => JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
const channelOf = (seed) => (seed ? deriveIdentityFromSeed(seed).channelKey : undefined)

// The folders a link can start from. In `half` a setup could not empty identity.json: the seed is readable too.
const STARTS = {
  guest: () => null,
  plain: () => {},
  vaulted: (identity) => identity.setupVault({ ...SETUP }),
  half: (identity) => {
    const setup = () => identity.setupVault({ ...SETUP })
    const failure = errorOf(() => withFs(noRename('identity.json')(), setup))
    assert.equal(failure, null, 'setup succeeds once vault.enc is in place')
  }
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
    assert.equal(s.identity.idVault?.channelKey, channelOf(NEW_SEED), 'the check sees the new one')
    assert.deepEqual(files(s.dir), s.before)
    s.tx.rollback()
    assert.deepEqual(files(s.dir), s.before)
    assertAccount(s, s.seed)
  })

  test(`${start}: a link that passed its check is saved, and leaves no readable old seed`, (t) => {
    const s = openSwitch(t, start)
    s.tx.commit()
    assert.ok('identity.json' in files(s.dir), 'the link is saved')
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

const fakeNet = () => {
  const topics = []
  return {
    topics,
    swarm: {
      keyPair: NoiseSecretStream.keyPair(),
      join: (topic) => {
        topics.push(topic.toString('hex'))
        return { refresh: async () => {}, destroy: async () => {} }
      },
      joinPeer: () => {}
    },
    lan: null,
    peerConns: new Set(),
    connListeners: new Set(),
    joinLanTopic: () => {},
    leaveLanTopic: () => {}
  }
}

const context = (identity, net, storage) => ({
  identity,
  net,
  opts: { storage },
  life: { closing: false, suspended: false },
  update: () => {},
  replication: { attachSecondaryStore: () => {}, detachSecondaryStore: () => {} }
})

// A TV that shows link codes, and phones that link it to their account.
function openTv(t, start) {
  const s = open(t, start)
  const net = fakeNet()
  const ctx = context(s.identity, net, s.dir)
  const events = []
  const listen = { event: () => {}, notify: () => {} }
  const host = createCandidateHost(ctx, {
    notify: () => listen.notify(),
    emitEvent: (ev) => {
      events.push(ev)
      listen.event(ev)
    }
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
  return { ...s, before: files(s.dir), ctx, host, link, listen, events, ends }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Links to NEW_SEED with a check that hangs until `release`. Resolves once the check runs.
async function openHangingLink(tv) {
  let release
  const result = new Promise((resolve) => (release = resolve))
  let linking
  await new Promise((resolve) => {
    const check = () => {
      resolve()
      return result
    }
    linking = tv.link(NEW_SEED, check).catch(() => {})
  })
  return async () => {
    release({ linked: true })
    await linking
    await wait(50)
  }
}

for (const start of Object.keys(STARTS)) {
  test(`${start}: a link cancelled or replaced during its check is over at once, and a late pass saves nothing`, async (t) => {
    for (const [name, end] of Object.entries({
      cancelled: (tv) => tv.host.cancel(),
      replaced: (tv) => tv.host.start({ deviceName: 'Made-up TV' })
    })) {
      const tv = openTv(t, start)
      const pass = await openHangingLink(tv)
      end(tv)
      assert.equal(tv.identity.idVault?.channelKey, channelOf(tv.seed), `${name}: back at once`)
      if (tv.seed) tv.identity.ensureVaultPersisted()
      await pass()
      assert.deepEqual(files(tv.dir), tv.before, name)
      assert.deepEqual(
        tv.ends().map((ev) => [ev.type, ev.reason]),
        name === 'cancelled' ? [['failed', 'cancelled']] : []
      )
      assertAccount(tv, tv.seed, name)
    }
  })
}

test('a newer code links its phone while the check of the first one hangs, whose late pass changes nothing', async (t) => {
  const tv = openTv(t, 'plain')
  const pass = await openHangingLink(tv)
  assert.equal((await tv.link(THIRD_SEED, null)).linked, true)
  await pass()
  assert.deepEqual(
    tv.ends().map((ev) => ev.type),
    ['linked']
  )
  assertAccount(tv, THIRD_SEED)
})

for (const start of Object.keys(STARTS)) {
  test(`${start}: a listener that cancels at any stage of the check leaves the old account`, async (t) => {
    for (const stage of ['reopening', 'verifying', 'refreshing']) {
      for (const from of ['event', 'notify']) {
        const what = `${stage}, ${from}`
        const tv = openTv(t, start)
        tv.listen[from] = () => {
          if (tv.host.status()?.state !== stage) return
          tv.listen[from] = () => {}
          tv.host.cancel()
        }
        const res = await tv.link(NEW_SEED, null).catch(() => null)
        await wait(20)
        assert.ok(!res?.linked, what)
        assert.deepEqual(
          tv.ends().map((ev) => [ev.type, ev.reason]),
          [['failed', 'cancelled']],
          what
        )
        assert.equal(tv.events.at(-1).type, 'failed', `${what}: no stage after the end`)
        assert.deepEqual(files(tv.dir), tv.before, what)
        assertAccount(tv, tv.seed, what)
      }
    }
  })
}

const FILM = 'imdb:tt0133093'
const place = (positionMs) => ({
  key: FILM,
  id: FILM,
  positionMs,
  durationMs: 600_000,
  updatedAt: 1_700_000_000_000 + positionMs
})
const savePlace = (account, positionMs) => account.put(`watch:${FILM}`, place(positionMs))
const placeIn = async (account) => (await account.get(`watch:${FILM}`))?.value.positionMs

// Runs `run` on the account of `seed` in the store of `dir`, as after a restart with the start options `opts`.
async function inAccount(t, dir, seed, run, opts = {}) {
  const identity = createIdentity({ storage: tempDir(t), masterSeed: seed })
  const ctx = context(identity, fakeNet(), dir)
  Object.assign(ctx.opts, opts)
  const account = await createAccountSync(ctx)
  try {
    return await run(account)
  } finally {
    await account.close()
  }
}

// A TV with the real account store. The film stands at 1000 in the old account and at 2000 in the new one.
async function openTvAccount(t, start) {
  const tv = openTv(t, start)
  if (tv.seed) await inAccount(t, tv.dir, tv.seed, (account) => savePlace(account, 1000))
  await inAccount(t, tv.dir, NEW_SEED, (account) => savePlace(account, 2000))
  // The open Autobee, for what the account's own calls cannot show: a record of another device, a moment in a write.
  let bee = null
  const { ready } = Autobee.prototype
  t.mock.method(Autobee.prototype, 'ready', function () {
    bee = this
    return ready.call(this)
  })
  tv.ctx.account = await createAccountSync(tv.ctx)
  t.after(() => tv.ctx.account.close())
  return { ...tv, account: tv.ctx.account, bee: () => bee }
}

for (const start of ['guest', 'plain', 'vaulted']) {
  for (const cancelled of [false, true]) {
    const end = cancelled ? 'cancelled' : 'failed'
    test(`${start}: during a check that is ${end} no screen reads or writes the new account`, async (t) => {
      const { account, ...tv } = await openTvAccount(t, start)
      const before = await account.status()
      const calls = {
        put: () => savePlace(account, 3000),
        del: () => account.del(`watch:${FILM}`),
        get: () => account.get(`watch:${FILM}`),
        state: () => account.state(),
        mergePlan: () => account.mergePlan(),
        claimDevice: () => account.claimDevice('Made-up TV'),
        revokeWriter: () => account.revokeWriter('ab'.repeat(32)),
        sealPending: async () =>
          tv.identity.sealPending({ type: 'put', key: `watch:${FILM}`, value: place(3000) })
      }
      const answers = {}
      let during = null
      await tv
        .link(NEW_SEED, async () => {
          during = await account.status()
          for (const [name, call] of Object.entries(calls)) {
            answers[name] = await call().then(
              () => 'done',
              (err) => err.message
            )
          }
          if (cancelled) tv.host.cancel()
          return { linked: cancelled }
        })
        .catch(() => {})
      for (const name of Object.keys(calls)) assert.equal(answers[name], STILL_CHECKING, name)
      assert.deepEqual([during.open, during.accountKey, during.recordCount], [false, '', 0])
      const after = await account.status()
      assert.deepEqual([after.open, after.accountKey], [before.open, before.accountKey])
      assert.equal(tv.identity.vaultStatus().pendingCount, 0)
      if (tv.seed) {
        assert.equal(await placeIn(account), 1000)
        await savePlace(account, 4000)
      }
      await account.close()
      assert.equal(await inAccount(t, tv.dir, NEW_SEED, placeIn), 2000)
      if (tv.seed) assert.equal(await inAccount(t, tv.dir, tv.seed, placeIn), 4000)
    })
  }

  test(`${start}: after a saved link the account writes go to the new account only`, async (t) => {
    const { account, ...tv } = await openTvAccount(t, start)
    assert.equal((await tv.link(NEW_SEED, null)).linked, true)
    assert.equal(await placeIn(account), 2000)
    await savePlace(account, 3000)
    await account.close()
    assert.equal(await inAccount(t, tv.dir, NEW_SEED, placeIn), 3000)
    if (tv.seed) assert.equal(await inAccount(t, tv.dir, tv.seed, placeIn), 1000)
  })
}

test('a write that the old account queued waits for it, and never goes to the linked one', async (t) => {
  const { account, identity } = await openTvAccount(t, 'vaulted')
  identity.lockVault()
  assert.equal((await savePlace(account, 3000)).queued, true)
  identity.unlockVault({ ...SETUP })
  const tx = identity.beginSeedSwitch(NEW_SEED)
  await account.open({ join: true })
  tx.commit()
  await account.open()
  await savePlace(account, 5000)
  await wait(100)
  assert.equal(await placeIn(account), 5000)
  assert.equal(identity.vaultStatus().pendingCount, 1)
  identity.switchMasterSeed(OLD_SEED)
  await account.open()
  for (let i = 0; i < 100 && identity.vaultStatus().pendingCount > 0; i++) await wait(50)
  assert.equal(await placeIn(account), 3000)
})

test('a call that began before the link neither opens the new account nor answers from it', async (t) => {
  const { account, ctx, identity } = await openTvAccount(t, 'plain')
  const topic = accountTopic(deriveIdentityFromSeed(NEW_SEED).accountKey).toString('hex')
  for (const call of [placeIn, (acc) => savePlace(acc, 3000), (acc) => acc.state()]) {
    const begun = call(account)
    const tx = identity.beginSeedSwitch(NEW_SEED)
    await assert.rejects(begun, { message: STILL_CHECKING })
    tx.rollback()
    await account.open()
    assert.equal(await placeIn(account), 1000)
  }
  assert.ok(!ctx.net.topics.includes(topic))
})

test('a write that began during the check is refused, also when the link is saved before it ends', async (t) => {
  const { account, identity } = await openTvAccount(t, 'plain')
  const tx = identity.beginSeedSwitch(NEW_SEED)
  await account.open({ join: true })
  const begun = savePlace(account, 3000)
  tx.commit()
  await assert.rejects(begun, { message: STILL_CHECKING })
  assert.equal(await placeIn(account), 2000)
})

test('an old account that still opened when a link began is open after it', async (t) => {
  const { account, ctx, identity } = await openTvAccount(t, 'plain')
  const topic = accountTopic(deriveIdentityFromSeed(OLD_SEED).accountKey).toString('hex')
  await account.suspend()
  ctx.net.topics.length = 0
  // The open asks for this key half way, with the store open and the account not yet.
  const { foundedKey } = identity
  let tx = null
  identity.foundedKey = () => {
    tx ??= identity.beginSeedSwitch(NEW_SEED)
    return foundedKey()
  }
  await account.open()
  tx.rollback()
  assert.deepEqual(ctx.net.topics, [], 'control: the open was stopped')
  await account.open()
  assert.ok(ctx.net.topics.includes(topic), 'its peers are looked for')
  assert.equal(await placeIn(account), 1000)
})

test('a link that ends while the new account still opens leaves the old one open', async (t) => {
  const { account, ctx, identity } = await openTvAccount(t, 'plain')
  const { accountKey } = await account.status()
  const topic = accountTopic(deriveIdentityFromSeed(NEW_SEED).accountKey).toString('hex')
  const joins = () => ctx.net.topics.filter((joined) => joined === topic).length
  for (const ms of [0, 1, 3, 10, 30]) {
    const tx = identity.beginSeedSwitch(NEW_SEED)
    const opening = account.open({ join: true })
    await wait(ms)
    tx.rollback()
    const joined = joins()
    await Promise.all([opening, account.open()])
    assert.equal(joins(), joined, `after ${ms} ms: the new account is not joined any more`)
    assert.equal((await account.status()).accountKey, accountKey, `after ${ms} ms`)
    assert.equal(await placeIn(account), 1000, `after ${ms} ms`)
  }
})

test('the screens hear of no account change during the check, and of the old account after it', async (t) => {
  const { account, identity } = await openTvAccount(t, 'plain')
  const tx = identity.beginSeedSwitch(NEW_SEED)
  let changes = 0
  account.onChange(() => changes++)
  await account.open({ join: true })
  await wait(50)
  assert.equal(changes, 0)
  tx.rollback()
  await account.open()
  assert.ok(changes > 0)
})

test('a write that a link overtakes before it is saved writes nothing', async (t) => {
  const { account, bee, identity } = await openTvAccount(t, 'plain')
  const calls = {
    put: () => savePlace(account, 3000),
    del: () => account.del(`watch:${FILM}`),
    revokeWriter: () => account.revokeWriter('ab'.repeat(32))
  }
  for (const [name, call] of Object.entries(calls)) {
    const { local, view } = bee()
    const { length } = local
    // The last look at the account before the write is saved.
    const { snapshot } = view
    let tx = null
    view.snapshot = (...args) => {
      tx ??= identity.beginSeedSwitch(NEW_SEED)
      return snapshot.apply(view, args)
    }
    await assert.rejects(call(), { message: STILL_CHECKING }, name)
    view.snapshot = snapshot
    assert.equal(local.length, length, name)
    tx.rollback()
    assert.equal(await placeIn(account), 1000, name)
  }
})

test('a write that a pause overtakes before it is saved writes nothing', async (t) => {
  const { account, bee, ctx } = await openTvAccount(t, 'plain')
  const { local, view } = bee()
  const { length } = local
  const { snapshot } = view
  view.snapshot = (...args) => {
    ctx.life.suspended = true
    return snapshot.apply(view, args)
  }
  await assert.rejects(savePlace(account, 3000), { message: /suspended/ })
  view.snapshot = snapshot
  assert.equal(local.length, length)
  ctx.life.suspended = false
  assert.equal(await placeIn(account), 1000)
})

test('a claim that a link or a pause overtakes before it is saved claims nothing', async (t) => {
  const tv = openTv(t, 'plain')
  tv.ctx.opts.join = true
  let bee = null
  const { ready, append } = Autobee.prototype
  t.mock.method(Autobee.prototype, 'ready', function () {
    bee = this
    return ready.call(this)
  })
  let appended = 0
  t.mock.method(Autobee.prototype, 'append', function (...args) {
    appended++
    return append.apply(this, args)
  })
  const account = (tv.ctx.account = await createAccountSync(tv.ctx))
  t.after(() => account.close())
  // A claim needs a peer.
  tv.ctx.net.peerConns.add({})
  const { view } = bee
  const { snapshot } = view
  const overtakenBy = (start) => {
    view.snapshot = (...args) => {
      start()
      return snapshot.apply(view, args)
    }
    return account.claimDevice('Made-up TV')
  }
  let tx = null
  const link = () => (tx ??= tv.identity.beginSeedSwitch(NEW_SEED))
  await assert.rejects(overtakenBy(link), { message: STILL_CHECKING })
  tx.rollback()
  await assert.rejects(
    overtakenBy(() => (tv.ctx.life.suspended = true)),
    { message: /suspended/ }
  )
  assert.equal(appended, 0)
})

// The app is going to sleep: the pause has begun, and the account of the link is still open.
for (const end of ['failed', 'cancelled']) {
  for (const next of ['resumed', 'closed']) {
    test(`a link that is ${end} while the app pauses shows no account of the link, ${next}`, async (t) => {
      const { account, ctx, ...tv } = await openTvAccount(t, 'plain')
      const own = account.localWriterKey()
      const events = []
      account.onChange(() =>
        events.push([tv.identity.idVault?.channelKey, account.localWriterKey()])
      )
      await tv
        .link(NEW_SEED, async () => {
          ctx.life.suspended = true
          if (end === 'cancelled') tv.host.cancel()
          return { linked: false }
        })
        .catch(() => {})
      const { open, accountKey } = await account.status()
      await wait(50)
      assert.deepEqual([open, accountKey], [false, ''])
      assert.deepEqual(events, [], 'nothing is announced in the pause')
      if (next === 'closed') {
        ctx.life.closing = true
        ctx.life.suspended = false
        await account.open()
        await account.close()
        return assert.deepEqual(events, [])
      }
      await account.suspend()
      ctx.life.suspended = false
      await account.resume()
      assert.deepEqual(events, [[channelOf(OLD_SEED), own]], 'one event, for the old account')
      assert.equal(await placeIn(account), 1000)
    })
  }
}

for (const [end, seed, linked] of [
  ['the same account is cancelled', OLD_SEED, false],
  ['the same account is saved', OLD_SEED, true],
  ['another account fails', NEW_SEED, false],
  ['another account is saved', NEW_SEED, true]
]) {
  test(`a record of another device during a check is announced when the link to ${end}`, async (t) => {
    const { account, bee, ...tv } = await openTvAccount(t, 'plain')
    const { accountEncryptionKey, accountKey } = deriveIdentityFromSeed(seed)
    const shown = []
    account.onChange(() => shown.push(tv.identity.idVault.channelKey))
    let during = null
    await tv
      .link(seed, async () => {
        const record = { logicalKey: `watch:${FILM}`, value: place(7000), rev: 9 }
        const op = encryptAccountValue(accountEncryptionKey, accountKey, record)
        await bee().append(Buffer.from(JSON.stringify(op)))
        await bee().updated()
        await wait(50)
        during = shown.length
        return { linked }
      })
      .catch(() => {})
    await account.status()
    await wait(50)
    assert.equal(during, 0, 'nothing is announced during the check')
    const back = seed === OLD_SEED || linked
    if (back) assert.equal(shown.length, 1, 'one event')
    assert.ok(shown.length > 0)
    assert.deepEqual([...new Set(shown)], [channelOf(back ? seed : OLD_SEED)])
    assert.equal(await placeIn(account), back ? 7000 : 1000)
  })
}

test('a link to the open account announces that account once', async (t) => {
  const { account, ...tv } = await openTvAccount(t, 'plain')
  let changes = 0
  account.onChange(() => changes++)
  assert.equal((await tv.link(OLD_SEED, null)).linked, true)
  await account.status()
  await wait(50)
  assert.equal(changes, 1)
})

for (const [name, seed] of [
  ['another account', NEW_SEED],
  ['the open account', OLD_SEED]
]) {
  test(`a link to ${name} that the app suspends before it opens is over, and the old account is back`, async (t) => {
    const { account, ctx, ...tv } = await openTvAccount(t, 'plain')
    tv.listen.event = ({ type }) => {
      if (type === 'verifying') ctx.life.suspended = true
    }
    await tv.link(seed, null).catch(() => {})
    assert.deepEqual(
      tv.ends().map((ev) => [ev.type, ev.reason]),
      [['failed', 'account_unavailable']]
    )
    assertAccount(tv, OLD_SEED)
    await account.suspend()
    ctx.life.suspended = false
    await account.resume()
    assert.equal(await placeIn(account), 1000)
  })
}

const OLD_ACCOUNT = deriveIdentityFromSeed(OLD_SEED).accountKey
const NEW_ACCOUNT = deriveIdentityFromSeed(NEW_SEED).accountKey
const writerKey = (account) => account.localWriterKey()

test('a link to an account that is open and only joined keeps it joined after a restart', async (t) => {
  const tv = openTv(t, 'plain')
  tv.ctx.opts.tracker = channelOf(OLD_SEED)
  const account = (tv.ctx.account = await createAccountSync(tv.ctx))
  t.after(() => account.close())
  assert.notEqual(writerKey(account), OLD_ACCOUNT, 'control: joined')
  assert.equal((await tv.link(OLD_SEED, null)).linked, true)
  await account.close()
  assert.notEqual(await inAccount(t, tv.dir, OLD_SEED, writerKey), OLD_ACCOUNT)
})

test('a link to the account that this device founded keeps its writer and its data', async (t) => {
  const { account, ...tv } = await openTvAccount(t, 'plain')
  assert.equal(writerKey(account), OLD_ACCOUNT, 'control: founded')
  assert.equal((await tv.link(OLD_SEED, null)).linked, true)
  assert.equal(writerKey(account), OLD_ACCOUNT)
  await savePlace(account, 3000)
  await account.close()
  assert.equal(await inAccount(t, tv.dir, OLD_SEED, writerKey), OLD_ACCOUNT)
  assert.equal(await inAccount(t, tv.dir, OLD_SEED, placeIn), 3000)
})

// As on a phone that made its own channel in this run.
const FOUNDS = { found: true, tracker: channelOf(OLD_SEED) }
// A device that joined its old account holds that account in the first namespace of the store. The linked account then
// lies in a namespace of its own.
for (const [name, start, opts] of [
  ['guest', 'guest', {}],
  ['plain', 'plain', FOUNDS],
  ['vaulted', 'vaulted', FOUNDS],
  ['a device that joined its old account', 'plain', { tracker: channelOf(OLD_SEED) }]
]) {
  test(`${name}: a linked account that no peer has served yet is joined, never founded`, async (t) => {
    const tv = openTv(t, start)
    Object.assign(tv.ctx.opts, opts)
    const account = (tv.ctx.account = await createAccountSync(tv.ctx))
    t.after(() => account.close())
    // The folder as an engine leaves it that is killed now.
    const killed = () => {
      const dir = tempDir(t)
      cpSync(tv.dir, dir, { recursive: true })
      return dir
    }
    const folders = {}
    const check = async () => {
      folders['killed before the save'] = killed()
      return { linked: true }
    }
    assert.equal((await tv.link(NEW_SEED, check)).linked, true)
    folders['killed after the save'] = killed()
    await account.suspend()
    await account.resume()
    assert.equal((await account.status()).accountKey, NEW_ACCOUNT)
    assert.notEqual(writerKey(account), NEW_ACCOUNT, 'after a pause')
    if (tv.vaulted) {
      tv.identity.lockVault()
      tv.identity.unlockVault({ ...SETUP })
      await account.open()
      assert.notEqual(writerKey(account), NEW_ACCOUNT, 'after a lock and an unlock')
    }
    await account.close()
    folders.closed = tv.dir
    for (const [name, dir] of Object.entries(folders)) {
      for (const tracker of [undefined, KEY, channelOf(NEW_SEED)]) {
        const writer = await inAccount(t, dir, NEW_SEED, writerKey, { tracker })
        assert.notEqual(writer, NEW_ACCOUNT, `${name}, tracker ${tracker}`)
      }
      const create = { found: true, tracker: channelOf(NEW_SEED) }
      const writer = await inAccount(t, dir, NEW_SEED, writerKey, create)
      assert.equal(writer, NEW_ACCOUNT, `${name}: an explicit Create founds`)
    }
  })
}

test('a link that failed still leaves its account to the device that founded it', async (t) => {
  const tv = openTv(t, 'guest')
  tv.ctx.account = await createAccountSync(tv.ctx)
  await tv.link(NEW_SEED, async () => ({ linked: false })).catch(() => {})
  await tv.ctx.account.close()
  assert.equal(tv.ends()[0].type, 'failed', 'control')
  assert.notEqual(await inAccount(t, tv.dir, NEW_SEED, writerKey), NEW_ACCOUNT)
})

test('an account that a start only joined, as on an iPhone, is founded by the next start as before', async (t) => {
  const dir = tempDir(t)
  assert.notEqual(await inAccount(t, dir, NEW_SEED, writerKey, { join: true }), NEW_ACCOUNT)
  assert.equal(await inAccount(t, dir, NEW_SEED, writerKey), NEW_ACCOUNT)
})

test('the mark of a linked account is on disk before the link is saved; without it the link fails', async (t) => {
  const steps = []
  const { flushWAL } = RocksDB.prototype
  let full = false
  t.mock.method(RocksDB.prototype, 'flushWAL', async function () {
    if (full) throw ioError()
    await flushWAL.call(this)
    steps.push('mark flushed')
  })
  const undo = patchFs({
    renameSync: (real) => (from, to) => {
      real(from, to)
      if (basename(to) === 'identity.json') steps.push('link saved')
    }
  })
  t.after(undo)
  const linkFrom = async () => {
    const tv = openTv(t, 'guest')
    tv.ctx.account = await createAccountSync(tv.ctx)
    t.after(() => tv.ctx.account.close())
    steps.length = 0
    await tv.link(NEW_SEED, null).catch(() => {})
    return tv
  }
  assertAccount(await linkFrom(), NEW_SEED)
  assert.deepEqual(steps.slice(0, 2), ['mark flushed', 'link saved'])
  full = true
  const tv = await linkFrom()
  assert.equal(tv.ends()[0].type, 'failed')
  assert.deepEqual(steps, [])
  assertAccount(tv, '')
})

test('a link that is not saved keeps the access keys, and an old account that was not saved yet', async (t) => {
  const ends = {
    rollback: (s, tx) => tx.rollback(),
    'failed save': (s, tx) => {
      const fault = noRename(s.vaulted ? 'vault.enc' : 'identity.json')
      assert.match(String(errorOf(() => withFs(fault(), () => tx.commit()))), /EIO/)
    }
  }
  for (const [name, end] of Object.entries(ends)) {
    for (const start of ['plain', 'vaulted']) {
      const what = `${name}, ${start}`
      const s = open(t, start)
      await s.identity.addAccessKey(ACCESS)
      const keys = [...s.identity.accessKeys]
      assert.equal(keys.length, 1, 'control')
      end(s, s.identity.beginSeedSwitch(NEW_SEED))
      assert.deepEqual([...s.identity.accessKeys], keys, what)
      assertAccount(s, OLD_SEED, what)
      assert.deepEqual([...restart(s).accessKeys], keys, `${what}: after a save and a restart`)
    }
    const dir = tempDir(t)
    const identity = createIdentity({ storage: dir, masterSeed: OLD_SEED })
    assert.equal(identity.isDirty(), true, 'control')
    end({ vaulted: false }, identity.beginSeedSwitch(NEW_SEED))
    assert.equal(identity.isDirty(), true, `${name}: still to be saved`)
    identity.ensureVaultPersisted()
    assert.equal(restart({ dir }).idVault?.channelKey, channelOf(OLD_SEED), name)
  }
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
