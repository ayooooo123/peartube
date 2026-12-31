// The Discover follow list under a vault: the relay seals it like the apps do, a lock empties the memory even when the
// disk refuses a write, and a stop or a full disk at any step loses no follow. Creators and pictures are synthetic.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs, {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDiscover } from '../src/discover.js'
import { createPeerCommands } from '../src/peer-commands.js'
import { createVaultManager } from '../src/vault.js'
import { startRelay } from './e2e_unified/lib/relay-harness.mjs'

const PASSPHRASE = 'synthetic-passphrase'
const VMK = '5a'.repeat(32)
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8ffff3f0005fe02fea7d6a4a40000000049454e44ae426082',
  'hex'
)

const channelId = (n) => `UCsynthetic${String(n).padStart(13, '0')}`
const creator = (n) => ({
  id: `youtube:${channelId(n)}`,
  source: 'youtube',
  name: `Secret Creator ${n}`,
  url: `https://www.youtube.com/channel/${channelId(n)}`,
  channelId: channelId(n),
  avatarUrl: `https://img.example/${n}.png`,
  followedAt: 1_000 + n
})
const names = (list) => list.map((c) => c.name).sort()
const plainFile = (dir) => join(dir, 'discover.json')
const sealedFile = (dir) => join(dir, 'discover.enc')
const savePlain = (dir, ...ns) =>
  writeFileSync(plainFile(dir), JSON.stringify({ version: 1, creators: ns.map(creator) }))

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'discover-lock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function readableNames(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && /Secret Creator/.test(readFileSync(join(dir, f.name), 'latin1')))
    .map((f) => f.name)
}

// A Discover with a real, unlocked vault. `disk.full` makes every sealed write fail; `lock` does what lockVault does:
// it swallows an error of the listener and locks all the same.
function openDiscover(
  t,
  { dir = tempDir(t), fetchBytes = async () => ({ status: 404 }), getEntries, ubitInfo } = {}
) {
  const vault = createVaultManager(dir)
  if (vault.isConfigured()) vault.unlock({ passphrase: PASSPHRASE })
  else {
    vault.setup({
      payload: { masterSeed: '11'.repeat(32) },
      slot: { kind: 'passphrase', label: 'Test', passphrase: PASSPHRASE, iterations: 10_000 }
    })
  }
  const disk = { full: false }
  const relay = { strayVaultFile: false }
  const discover = createDiscover({
    storage: dir,
    fetchBytes,
    getEntries,
    ubitInfo,
    isVaultConfigured: () => vault.isConfigured(),
    isVaultLocked: () => relay.strayVaultFile || vault.isLocked(),
    encryptAtRest: (payload) => {
      if (disk.full) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
      return vault.encryptPayload(payload)
    },
    decryptAtRest: (e) => vault.decryptPayload(e.nonce, e.ct)
  })
  const quietly = (fn) => {
    try {
      fn()
      // ast-grep-ignore: js-no-empty-catch -- node/identity.js drops listener errors the same way
    } catch {}
  }
  return {
    dir,
    disk,
    relay,
    vault,
    discover,
    listed: () => names(discover.listCreators().creators),
    lock: () => {
      quietly(() => discover.clearForVaultLock())
      vault.lock()
    },
    unlock: () => {
      vault.unlock({ passphrase: PASSPHRASE })
      quietly(() => discover.reloadFromVault())
    }
  }
}

test('a lock on a full disk still empties the memory and keeps the saved follows', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(1))
  const picture = app.discover.listCreators().creators[0].avatar.split('/').pop()
  const saved = readFileSync(sealedFile(app.dir))

  app.disk.full = true
  app.lock()
  assert.deepEqual(app.listed(), [], 'no name stays in memory')
  assert.equal(await app.discover.thumb(picture), null)
  assert.deepEqual(readFileSync(sealedFile(app.dir)), saved)

  app.disk.full = false
  app.unlock()
  assert.deepEqual(app.listed(), ['Secret Creator 1'])
})

test('a follow that a full disk refuses fails in front of the user, so a lock has nothing unsaved to lose', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(1))
  app.disk.full = true
  await assert.rejects(app.discover.followCreator(creator(2)))
  assert.deepEqual(app.listed(), ['Secret Creator 1'], 'the refused follow is not shown as saved')
})

test('an unlock on a full disk shows the follows, and the next follow does not replace them', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(1))
  app.lock()
  savePlain(app.dir, 2)

  app.disk.full = true
  app.unlock()
  assert.deepEqual(app.listed(), ['Secret Creator 1', 'Secret Creator 2'])
  assert.ok(existsSync(plainFile(app.dir)), 'the plain list stays until it is sealed')

  app.disk.full = false
  await app.discover.followCreator(creator(3))
  assert.deepEqual(openDiscover(t, { dir: app.dir }).listed(), [
    'Secret Creator 1',
    'Secret Creator 2',
    'Secret Creator 3'
  ])
})

// Deleting discover.json fails, everything else works.
function refusePlainDelete(t) {
  const real = fs.unlinkSync
  const restore = () => {
    fs.unlinkSync = real
    syncBuiltinESMExports()
  }
  fs.unlinkSync = (path) => {
    if (String(path).endsWith('discover.json')) {
      throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' })
    }
    return real(path)
  }
  syncBuiltinESMExports()
  t.after(restore)
  return restore
}

test('an unfollow after an unlock on a full disk does not come back', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(1))
  app.lock()
  savePlain(app.dir, 2)
  app.disk.full = true
  app.unlock()
  app.disk.full = false

  assert.equal(app.discover.unfollowCreator(creator(2).id).removed, true)
  assert.deepEqual(readableNames(app.dir), [])
  app.lock()
  app.unlock()
  assert.deepEqual(app.listed(), ['Secret Creator 1'])
})

test('an unfollow that the undeletable plain list would undo is refused', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(1))
  app.lock()
  savePlain(app.dir, 2)
  const restore = refusePlainDelete(t)
  app.unlock()

  assert.throws(() => app.discover.unfollowCreator(creator(2).id), { status: 503 })
  assert.deepEqual(app.listed(), ['Secret Creator 1', 'Secret Creator 2'], 'it is still followed')
  assert.equal(app.discover.unfollowCreator(creator(1).id).removed, true, 'this one stays gone')
  app.lock()
  app.unlock()
  assert.deepEqual(app.listed(), ['Secret Creator 2'])

  restore()
  assert.equal(app.discover.unfollowCreator(creator(2).id).removed, true)
  app.lock()
  app.unlock()
  assert.deepEqual(app.listed(), [])
})

for (const [step, act] of [
  ['follow', (app) => app.discover.followCreator(creator(4))],
  ['unfollow', (app) => app.discover.unfollowCreator(creator(1).id)],
  ['lock', () => {}]
]) {
  test(`a plain list that appears after the first was sealed survives a ${step}`, async (t) => {
    const app = openDiscover(t)
    await app.discover.followCreator(creator(1))
    app.lock()
    savePlain(app.dir, 2)
    app.unlock()
    assert.deepEqual(readableNames(app.dir), [], 'the first plain list is sealed')

    savePlain(app.dir, 3)
    await act(app)
    app.lock()
    app.unlock()
    assert.ok(app.listed().includes('Secret Creator 3'), `kept: ${app.listed()}`)
    assert.equal(app.listed().includes('Secret Creator 1'), step !== 'unfollow')
    assert.deepEqual(readableNames(app.dir), [])
  })
}

test('the plain list stays when the sealed copy lost a field of a record', (t) => {
  const dir = tempDir(t)
  savePlain(dir, 1)
  createDiscover({
    storage: dir,
    isVaultConfigured: () => true,
    isVaultLocked: () => false,
    encryptAtRest: (payload) => ({ nonce: '00', ct: JSON.stringify(payload) }),
    decryptAtRest: (e) => {
      const payload = JSON.parse(e.ct)
      for (const c of payload.creators) delete c.name
      return payload
    }
  })
  assert.ok(existsSync(plainFile(dir)), 'the only complete copy is kept')
})

// JSON writes half an emoji as an escape such as \ud83d. The Rust engine refuses the whole file for one of those.
for (const kind of ['plain', 'sealed']) {
  test(`a name cut through an emoji leaves no half character in the ${kind} list`, async (t) => {
    const cut = (n, length) => 'a'.repeat(length - 1) + '\u{1F600}'.slice(0, n)
    const before = {
      version: 1,
      creators: [
        { ...creator(1), name: cut(1, 120) },
        { id: 'newer:1', source: 'newer', name: cut(1, 120) }
      ]
    }
    const dir = tempDir(t)
    let app = null
    const open = () => {
      app = kind === 'sealed' ? openDiscover(t, { dir }) : null
      return app?.discover ?? createDiscover({ storage: dir })
    }
    if (kind === 'plain') writeFileSync(plainFile(dir), JSON.stringify(before))
    const discover = open()
    if (kind === 'sealed') {
      writeFileSync(sealedFile(dir), JSON.stringify(app.vault.encryptPayload(before)))
      discover.reloadFromVault()
    }
    const readSaved = () => {
      const file = JSON.parse(readFileSync((kind === 'sealed' ? sealedFile : plainFile)(dir)))
      return kind === 'sealed' ? app.vault.decryptPayload(file.nonce, file.ct) : file
    }
    const whole = (length) => `${'a'.repeat(length - 1)}\uFFFD`

    await discover.followCreator({ ...creator(2), name: cut(2, 120), handle: cut(2, 80) })
    if (kind === 'sealed') discover.reloadFromVault()
    await discover.followCreator({ ...creator(3), name: `${'a'.repeat(118)}\u{1F600}` })

    assert.doesNotMatch(JSON.stringify(readSaved()), /\\ud[89a-f]/i)
    assert.deepEqual(
      readSaved().creators.map((c) => [c.id, c.name]),
      [
        [creator(3).id, `${'a'.repeat(118)}\u{1F600}`],
        [creator(2).id, whole(120)],
        [creator(1).id, whole(120)],
        ['newer:1', whole(120)]
      ],
      'every record once, old and new, and a whole emoji unchanged'
    )
    const reopened = open().listCreators().creators
    assert.deepEqual(
      names(reopened),
      [whole(120), whole(120), `${'a'.repeat(118)}\u{1F600}`].sort()
    )
    assert.equal(reopened.find((c) => c.id === creator(2).id).handle, whole(80))
  })
}

const ids = (discover) => discover.listCreators().creators.map((c) => c.id)
const brokenChannel = { name: 'half\ud83d', displayName: 'Half' }
for (const [path, payload] of [
  ['the app', { ...creator(1), id: 'youtube:half\ud83d', channelId: 'half\ud83d' }],
  ['a PeerTube answer', { url: 'https://tube.example/c/half' }]
]) {
  test(`a new follow with a broken id from ${path} is refused and leaves nothing behind`, async (t) => {
    const fetchBytes = async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify(brokenChannel))
    })
    const app = openDiscover(t, { fetchBytes })
    const [follow] = await Promise.allSettled([app.discover.followCreator(payload)])
    app.discover.reloadFromVault()
    const reloaded = ids(app.discover)
    if (reloaded.length > 0) app.discover.unfollowCreator(reloaded[0])
    const nextStart = ids(openDiscover(t, { dir: app.dir }).discover)
    assert.deepEqual(
      { status: follow.reason?.status ?? 200, reloaded, nextStart },
      { status: 400, reloaded: [], nextStart: [] }
    )
  })
}

for (const kind of ['plain', 'sealed', 'plain beside a vault']) {
  test(`a broken id in an old ${kind} list can be removed for good`, async (t) => {
    const old = (half, n) => ({ ...creator(n), id: `youtube:old${half}` })
    // The first two ids are the same once they are whole. With a vault the lists are merged and the first one stays.
    // Without one both stay listed, and one unfollow removes both.
    const before = { version: 1, creators: [old('\ud83d', 2), old('\ud83e', 1), creator(3)] }
    const dir = tempDir(t)
    if (kind !== 'sealed') writeFileSync(plainFile(dir), JSON.stringify(before))
    const open = () =>
      kind === 'plain' ? createDiscover({ storage: dir }) : openDiscover(t, { dir }).discover
    if (kind === 'sealed') {
      const app = openDiscover(t, { dir })
      writeFileSync(sealedFile(dir), JSON.stringify(app.vault.encryptPayload(before)))
    }
    const discover = open()
    const whole = 'youtube:old\uFFFD'
    const same = kind === 'plain' ? [whole, whole] : [whole]
    const loaded = discover.listCreators().creators.map((c) => [c.id, c.name])
    await discover.followCreator(creator(4))
    discover.reloadFromVault()
    const reloaded = ids(discover)
    discover.unfollowCreator(reloaded.find((id) => id.startsWith('youtube:old')))
    assert.deepEqual(
      { loaded, reloaded, nextStart: ids(open()) },
      {
        loaded: [
          ...same.map((id, i) => [id, creator(2 - i).name]),
          [creator(3).id, creator(3).name]
        ],
        reloaded: [creator(4).id, ...same, creator(3).id],
        nextStart: [creator(4).id, creator(3).id]
      }
    )
    assert.equal(existsSync(plainFile(dir)), kind === 'plain')
  })
}

// Green on main too: guards that cleaning at the read does not change the merge of undamaged records.
test('the same creator in the sealed and the plain list stays as it is in the sealed list', (t) => {
  const { dir, vault } = openDiscover(t)
  const sealed = { ...creator(1), name: 'Sealed name', followedAt: 5_000 }
  writeFileSync(
    sealedFile(dir),
    JSON.stringify(vault.encryptPayload({ version: 1, creators: [sealed] }))
  )
  savePlain(dir, 1)
  for (const start of ['first', 'next']) {
    const { creators } = openDiscover(t, { dir }).discover.listCreators()
    assert.deepEqual(
      creators.map((c) => [c.id, c.name, c.followedAt]),
      [[creator(1).id, 'Sealed name', 5_000]],
      `${start} start`
    )
  }
  assert.equal(existsSync(plainFile(dir)), false)
})

// `during` runs while the follow of creator 1 still waits for its site.
async function followWhile(t, during) {
  const site = Promise.withResolvers()
  const app = openDiscover(t, { fetchBytes: () => site.promise })
  await app.discover.followCreator(creator(1))
  await app.discover.followCreator(creator(2))
  const follow = app.discover.followCreator({ url: creator(1).url })
  during(app)
  site.resolve({ status: 404 })
  const [result] = await Promise.allSettled([follow])
  app.lock()
  app.unlock()
  return { status: result.reason?.status ?? 200, listed: app.listed() }
}

test('a follow from before a lock does not undo a later unfollow', async (t) => {
  const end = await followWhile(t, (app) => {
    app.lock()
    app.unlock()
    app.discover.unfollowCreator(creator(1).id)
  })
  assert.deepEqual(end, { status: 409, listed: ['Secret Creator 2'] })
})

test('a follow from before a lock is refused after a quick unlock', async (t) => {
  const end = await followWhile(t, (app) => {
    app.lock()
    app.unlock()
  })
  assert.deepEqual(end, { status: 409, listed: ['Secret Creator 1', 'Secret Creator 2'] })
})

test('a waiting follow does not undo an unfollow of the same creator', async (t) => {
  const end = await followWhile(t, (app) => app.discover.unfollowCreator(creator(1).id))
  assert.deepEqual(end, { status: 409, listed: ['Secret Creator 2'] })
})

test('a waiting follow goes on when another creator is unfollowed', async (t) => {
  const end = await followWhile(t, (app) => app.discover.unfollowCreator(creator(2).id))
  assert.equal(end.status, 200)
  assert.equal(end.listed.length, 1)
})

const unreadable = { ...creator(7), url: null, note: 'kept as it is' }
const mixedList = { version: 1, creators: [unreadable, creator(1)] }

for (const [where, write] of [
  ['plain', (app) => writeFileSync(plainFile(app.dir), JSON.stringify(mixedList))],
  [
    'sealed',
    (app, sealed) => {
      writeFileSync(sealedFile(app.dir), JSON.stringify(sealed))
      savePlain(app.dir, 2)
    }
  ]
]) {
  test(`a record of the ${where} list that cannot be read is kept, and never shown`, async (t) => {
    const app = openDiscover(t)
    const sealed = app.vault.encryptPayload(mixedList)
    app.lock()
    write(app, sealed)
    app.unlock()
    const kept = (step) => {
      const { nonce, ct } = JSON.parse(readFileSync(sealedFile(app.dir), 'utf8'))
      const saved = app.vault.decryptPayload(nonce, ct).creators
      assert.deepEqual(
        saved.filter((c) => c.id === unreadable.id),
        [unreadable],
        step
      )
      assert.ok(!app.listed().includes(unreadable.name), step)
    }
    kept('after the unlock')
    assert.deepEqual(readableNames(app.dir), [], 'the plain file is gone')
    await app.discover.followCreator(creator(3))
    app.discover.unfollowCreator(creator(1).id)
    kept('after a follow and an unfollow')
    app.lock()
    app.unlock()
    await app.discover.followCreator(creator(4))
    kept('after a lock and a new follow')
  })
}

test('without a vault a record that cannot be read survives a follow', async (t) => {
  const dir = tempDir(t)
  writeFileSync(plainFile(dir), JSON.stringify(mixedList))
  const discover = createDiscover({ storage: dir })
  await discover.followCreator(creator(2))
  assert.deepEqual(names(discover.listCreators().creators), [
    'Secret Creator 1',
    'Secret Creator 2'
  ])
  const saved = JSON.parse(readFileSync(plainFile(dir), 'utf8')).creators
  assert.deepEqual(
    saved.filter((c) => c.id === unreadable.id),
    [unreadable]
  )
})

// An unfollow of creator 7, whose only or second saved record cannot be read. Creator 8 cannot be read either.
const unreadableOther = { ...creator(8), url: null }
for (const vaulted of [true, false]) {
  for (const twin of [true, false]) {
    const title = `an unfollow also removes the unreadable record of that creator (${vaulted ? 'vault' : 'no vault'}, ${twin ? 'beside a readable one' : 'alone'})`
    test(title, async (t) => {
      const dir = tempDir(t)
      const app = vaulted ? openDiscover(t, { dir }) : null
      app?.lock()
      const list = { version: 1, creators: [unreadable, unreadableOther] }
      writeFileSync(plainFile(dir), JSON.stringify(list))
      app?.unlock()
      const discover = app?.discover ?? createDiscover({ storage: dir })
      const saved = () => {
        const file = JSON.parse(readFileSync(vaulted ? sealedFile(dir) : plainFile(dir), 'utf8'))
        return (app ? app.vault.decryptPayload(file.nonce, file.ct) : file).creators
      }
      if (twin) await discover.followCreator(creator(7))

      if (app) {
        app.disk.full = true
        assert.throws(() => discover.unfollowCreator(unreadable.id))
        app.disk.full = false
        await discover.followCreator(creator(1))
        assert.ok(
          saved().some((c) => c.note === unreadable.note),
          'a refused unfollow drops nothing'
        )
        discover.unfollowCreator(creator(1).id)
      }

      assert.equal(discover.unfollowCreator(unreadable.id).removed, true)
      assert.deepEqual(saved(), [unreadableOther])
      await discover.followCreator(creator(2))
      app?.lock()
      app?.unlock()
      assert.deepEqual(
        saved().map((c) => c.id),
        [creator(2).id, unreadableOther.id]
      )
    })
  }
}

test('an unfollow whose save fails keeps the unreadable record of that creator, also after a restart', async (t) => {
  const first = openDiscover(t)
  await first.discover.followCreator(creator(7))
  first.lock()
  writeFileSync(plainFile(first.dir), JSON.stringify({ version: 1, creators: [unreadable] }))
  first.unlock()
  const kept = (app) => {
    const { nonce, ct } = JSON.parse(readFileSync(sealedFile(app.dir), 'utf8'))
    return app.vault.decryptPayload(nonce, ct).creators.filter((c) => c.note)
  }

  first.disk.full = true
  assert.throws(() => first.discover.unfollowCreator(unreadable.id), { code: 'ENOSPC' })
  first.disk.full = false
  assert.deepEqual(kept(first), [unreadable], 'the refused unfollow left the file alone')
  await first.discover.followCreator(creator(2))
  assert.deepEqual(kept(first), [unreadable], 'the next save still carries the record')

  const second = openDiscover(t, { dir: first.dir })
  assert.deepEqual(second.listed(), ['Secret Creator 2', 'Secret Creator 7'])
  assert.deepEqual(kept(second), [unreadable])
  assert.equal(second.discover.unfollowCreator(unreadable.id).removed, true)
  assert.deepEqual(kept(second), [])

  const third = openDiscover(t, { dir: first.dir })
  assert.deepEqual(third.listed(), ['Secret Creator 2'])
  assert.equal(third.discover.unfollowCreator(unreadable.id).removed, false)
})

test('an unfollow is refused while an undeletable plain list holds an unreadable record of that creator', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(7))
  app.lock()
  writeFileSync(plainFile(app.dir), JSON.stringify({ version: 1, creators: [unreadable] }))
  refusePlainDelete(t)
  app.unlock()
  assert.throws(() => app.discover.unfollowCreator(unreadable.id), { status: 503 })
  assert.deepEqual(app.listed(), ['Secret Creator 7'])
})

test('with the same creator in both files the sealed record wins', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(1))
  app.lock()
  writeFileSync(
    plainFile(app.dir),
    JSON.stringify({ version: 1, creators: [{ ...creator(1), name: 'Secret Creator old' }] })
  )
  app.unlock()
  assert.deepEqual(app.listed(), ['Secret Creator 1'])
  assert.deepEqual(readableNames(app.dir), [])
})

test('a follow under a locked vault is refused with the reason and the way out', async (t) => {
  const app = openDiscover(t)
  await app.discover.followCreator(creator(1))
  app.lock()
  const refusal = { status: 503, message: /vault is locked.*unlock it/i }
  await assert.rejects(app.discover.followCreator(creator(2)), refusal)
  assert.throws(() => app.discover.unfollowCreator(creator(1).id), refusal)
})

async function relayDiscover(options) {
  const file = new URL('../src/relay-discover.js', import.meta.url)
  assert.ok(existsSync(file), 'the relay has its own vault rules for Discover')
  return (await import(file.href)).createRelayDiscover(options)
}

test('a relay whose vault file cannot be read shows and takes no follow', async (t) => {
  const dir = tempDir(t)
  savePlain(dir, 1)
  writeFileSync(join(dir, 'vault.enc'), '{"v":1,"nonce":')
  const discover = await relayDiscover({ storage: dir, state: { node: null }, ubitConfigDir: dir })
  assert.deepEqual(names(discover.listCreators().creators), [])
  await assert.rejects(discover.followCreator(creator(2)), { status: 503 })
  assert.deepEqual(readableNames(dir), ['discover.json'], 'the list on disk is left alone')
})

test('a relay shows no follow once a vault file appears that its open node does not hold', async (t) => {
  const dir = tempDir(t)
  savePlain(dir, 1)
  const node = {
    vaultStatus: () => ({ configured: false, locked: false }),
    search: () => [],
    onVaultLock() {},
    onVaultUnlock() {},
    onVaultSetup() {}
  }
  const discover = await relayDiscover({ storage: dir, state: { node }, ubitConfigDir: dir })
  discover.nodeOpened(node)
  const picture = discover.listCreators().creators[0].avatar.split('/').pop()

  writeFileSync(join(dir, 'vault.enc'), '{}')
  assert.deepEqual(discover.listCreators().creators, [])
  const { creators, items, errors } = await discover.feed({ refresh: true })
  assert.deepEqual({ creators, items, errors }, { creators: [], items: [], errors: [] })
  assert.equal(await discover.thumb(picture), null)

  rmSync(join(dir, 'vault.enc'))
  assert.deepEqual(names(discover.listCreators().creators), ['Secret Creator 1'], 'nothing is lost')
})

test('a replaced relay node no longer changes the follow list', async (t) => {
  const dir = tempDir(t)
  savePlain(dir, 1)
  const state = { node: null }
  const discover = await relayDiscover({ storage: dir, state, ubitConfigDir: dir })
  const fakeNode = () => {
    const on = {}
    return {
      on,
      vaultStatus: () => ({ configured: false, locked: false }),
      onVaultLock: (fn) => (on.lock = fn),
      onVaultUnlock: (fn) => (on.unlock = fn),
      onVaultSetup: (fn) => (on.setup = fn)
    }
  }
  const open = (node) => {
    state.node = node
    discover.nodeOpened(node)
  }
  const old = fakeNode()
  open(old)
  discover.nodeClosing(old)
  const current = fakeNode()
  open(current)

  old.on.lock()
  assert.deepEqual(names(discover.listCreators().creators), ['Secret Creator 1'])
  current.on.lock()
  assert.deepEqual(names(discover.listCreators().creators), [], 'the open node still can')
})

test('the plain list is deleted only when the sealed one reads back', (t) => {
  const dir = tempDir(t)
  savePlain(dir, 1, 2)
  const discover = createDiscover({
    storage: dir,
    isVaultConfigured: () => true,
    isVaultLocked: () => false,
    encryptAtRest: () => ({ nonce: '00', ct: 'damaged' }),
    decryptAtRest: () => null
  })
  assert.ok(existsSync(plainFile(dir)), 'the only readable copy is kept')
  assert.equal(discover.listCreators().creators.length, 2)
})

test('a kill between the sealed write and the plain delete loses no follow', (t) => {
  const { dir } = openDiscover(t)
  rmSync(sealedFile(dir), { force: true })
  savePlain(dir, 1, 2)
  // The read-back runs right after the sealed file is on disk and before the plain one goes.
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { createDiscover } from ${JSON.stringify(new URL('../src/discover.js', import.meta.url).href)}
import { createVaultManager } from ${JSON.stringify(new URL('../src/vault.js', import.meta.url).href)}
const vault = createVaultManager(process.argv[1])
vault.unlock({ passphrase: ${JSON.stringify(PASSPHRASE)} })
createDiscover({
  storage: process.argv[1],
  isVaultConfigured: () => true,
  isVaultLocked: () => false,
  encryptAtRest: (p) => vault.encryptPayload(p),
  decryptAtRest: () => process.kill(process.pid, 'SIGKILL')
})`,
      dir
    ],
    { timeout: 30_000 }
  )
  assert.equal(child.signal, 'SIGKILL', `the sealed copy is read back: ${child.stderr}`)
  assert.ok(existsSync(sealedFile(dir)) && existsSync(plainFile(dir)), 'stopped between the two')

  assert.deepEqual(openDiscover(t, { dir }).listed(), ['Secret Creator 1', 'Secret Creator 2'])
  assert.deepEqual(readableNames(dir), [])
})

test('a picture that arrives after the lock is not kept', async (t) => {
  const site = Promise.withResolvers()
  const app = openDiscover(t, { fetchBytes: () => site.promise })
  await app.discover.followCreator(creator(1))
  const token = app.discover.listCreators().creators[0].avatar.split('/').pop()
  const running = app.discover.thumb(token)
  app.lock()
  site.resolve({ status: 200, headers: { 'content-type': 'image/png' }, body: TINY_PNG })
  assert.equal(await running, null)
  assert.equal(await app.discover.thumb(token), null, 'it is not in the picture cache either')
})

test('a feed that arrives after the lock is neither answered nor kept', async (t) => {
  let asked = 0
  const site = Promise.withResolvers()
  const app = openDiscover(t, {
    fetchBytes: () => {
      asked++
      return site.promise
    }
  })
  await app.discover.followCreator(creator(1))
  const running = app.discover.feed()
  app.lock()
  const entry = `<entry><yt:videoId>aaaaaaaaaaa</yt:videoId><yt:channelId>${channelId(1)}</yt:channelId><title>Secret Title</title><published>2026-12-01T00:00:00+00:00</published></entry>`
  site.resolve({
    status: 200,
    headers: {},
    body: Buffer.from(`<feed><title>C</title>${entry}</feed>`)
  })
  const late = await running
  assert.deepEqual([late.creators, late.items, late.errors], [[], [], []])

  app.unlock()
  const before = asked
  assert.equal((await app.discover.feed()).items.length, 1)
  assert.ok(asked > before, 'the late rows were not cached')
})

const rumble = {
  id: 'rumble:c/secret-one',
  source: 'rumble',
  name: 'Secret Creator 1',
  url: 'https://rumble.com/c/secret-one',
  channelId: 'c/secret-one'
}
const rumbleVideo = 'https://rumble.com/v1abc-demo.html'
// Opens a video of the followed Rumble creator and runs `during` while the answer waits for `waitsFor`. The channel
// lookup is watched without the bridge, as on a relay: the bridge's own correction would hide a wrong answer.
async function watchWhile(t, waitsFor, during) {
  let lookup = null
  const reached = Promise.withResolvers()
  const hold = async (step) => {
    if (lookup && step === waitsFor) {
      reached.resolve()
      await lookup.promise
    }
  }
  const app = openDiscover(t, {
    fetchBytes: async () => ({
      status: 200,
      body: Buffer.from(JSON.stringify({ author_name: 'One', author_url: rumble.url }))
    }),
    ubitInfo: async (url) => {
      if (url === rumble.url) {
        await hold('the channel lookup')
        return { entries: [] }
      }
      return {
        id: 'v1abc',
        title: 'Demo',
        formats: [{ url: 'https://cdn.example/a.mp4', height: 360 }]
      }
    }
  })
  await app.discover.followCreator(rumble)
  const commands = createPeerCommands(() => ({ settings: null, discover: app.discover }), {
    ensureHttpBridge: async () => {
      await hold('the stream bridge')
      return { url: 'http://127.0.0.1:1' }
    }
  })
  const watch = async () => {
    const params = { url: rumbleVideo }
    const video =
      waitsFor === 'the stream bridge'
        ? await commands.dispatchControl('discover.watch', params)
        : await app.discover.watch(params)
    return video.creator
  }
  assert.equal((await watch()).followed, true)
  lookup = Promise.withResolvers()
  const running = watch()
  await reached.promise
  during(app)
  lookup.resolve()
  return running
}

for (const waitsFor of ['the channel lookup', 'the stream bridge']) {
  for (const [what, during, followed] of [
    ['a lock', (app) => app.lock(), false],
    [
      'a lock, an unlock and an unfollow',
      (app) => {
        app.lock()
        app.unlock()
        app.discover.unfollowCreator(rumble.id)
      },
      false
    ],
    ['a vault file behind the open node', (app) => (app.relay.strayVaultFile = true), false],
    ['nothing', () => {}, true]
  ]) {
    test(`a video page that waits for ${waitsFor} says followed: ${followed} after ${what}`, async (t) => {
      const creator = await watchWhile(t, waitsFor, during)
      assert.equal(creator.url, rumble.url)
      assert.equal(creator.followed, followed)
    })
  }
}

test('a channel page from before a lock gives no saved name and no saved picture', async (t) => {
  let site = null
  const app = openDiscover(t, {
    fetchBytes: async (url) => {
      await site?.promise
      if (!url.endsWith('.png')) return { status: 404 }
      return { status: 200, headers: { 'content-type': 'image/png' }, body: TINY_PNG }
    }
  })
  await app.discover.followCreator(creator(1))
  const picture = app.discover.listCreators().creators[0].avatar.split('/').pop()
  site = Promise.withResolvers()
  const running = app.discover.channel({ creatorId: creator(1).id })
  app.lock()
  site.resolve()
  const [page] = await Promise.allSettled([running])
  assert.doesNotMatch(JSON.stringify(page.value ?? page.reason.message), /Secret Creator/)
  assert.equal(page.reason?.status, 503)
  assert.equal(await app.discover.thumb(picture), null)

  app.unlock()
  const { creator: shown } = await app.discover.channel({ creatorId: creator(1).id })
  assert.equal(shown.name, 'Secret Creator 1', 'after the unlock the page opens again')
})

test('a channel page gives no saved name once a vault file appears behind the open node', async (t) => {
  const dir = tempDir(t)
  // The address guard refuses this site at once, so nothing leaves the machine; the library is what the page waits for.
  const saved = {
    ...creator(1),
    id: 'peertube:one',
    source: 'peertube',
    url: 'http://127.0.0.1:1/c/one'
  }
  writeFileSync(plainFile(dir), JSON.stringify({ version: 1, creators: [saved] }))
  const library = Promise.withResolvers()
  const asked = Promise.withResolvers()
  const node = {
    vaultStatus: () => ({ configured: false, locked: false }),
    search: () => {
      asked.resolve()
      return library.promise
    },
    onVaultLock() {},
    onVaultUnlock() {},
    onVaultSetup() {}
  }
  const discover = await relayDiscover({ storage: dir, state: { node }, ubitConfigDir: dir })
  discover.nodeOpened(node)
  const picture = discover.listCreators().creators[0].avatar.split('/').pop()
  const running = discover.channel({ creatorId: saved.id })
  await asked.promise
  writeFileSync(join(dir, 'vault.enc'), '{}')
  library.resolve([])
  const [page] = await Promise.allSettled([running])
  assert.doesNotMatch(JSON.stringify(page.value ?? page.reason.message), /Secret Creator/)
  assert.equal(page.reason?.status, 503)
  assert.equal(await discover.thumb(picture), null)
})

for (const [source, record] of [
  ['youtube', creator(1)],
  [
    'soundcloud',
    {
      id: 'soundcloud:77',
      source: 'soundcloud',
      name: 'Secret Creator 1',
      url: 'https://soundcloud.com/secret-one',
      channelId: '77'
    }
  ]
]) {
  test(`a picture of a late ${source} feed cannot be fetched while that feed still waits`, async (t) => {
    let site = null
    let library = null
    const reachedLibrary = Promise.withResolvers()
    const pages = (url) => {
      if (/\.(png|jpg)/.test(url)) {
        return { status: 200, headers: { 'content-type': 'image/png' }, body: TINY_PNG }
      }
      if (url.includes('/tracks')) {
        const collection = [
          {
            id: 5,
            title: 'Secret Title',
            permalink_url: 'https://soundcloud.com/secret-one/five',
            artwork_url: 'https://i1.sndcdn.com/artworks-five-large.jpg'
          }
        ]
        return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ collection })) }
      }
      if (url.endsWith('app.js')) {
        return { status: 200, headers: {}, body: Buffer.from(`client_id:"${'a'.repeat(32)}"`) }
      }
      if (url.includes('soundcloud.com')) {
        const page = '<script crossorigin src="https://a-v2.sndcdn.com/assets/app.js"></script>'
        return { status: 200, headers: {}, body: Buffer.from(page) }
      }
      const entry = `<entry><yt:videoId>aaaaaaaaaaa</yt:videoId><yt:channelId>${channelId(1)}</yt:channelId><title>Secret Title</title><published>2026-12-01T00:00:00+00:00</published></entry>`
      return {
        status: 200,
        headers: {},
        body: Buffer.from(`<feed><title>C</title>${entry}</feed>`)
      }
    }
    const app = openDiscover(t, {
      fetchBytes: async (url) => {
        await site?.promise
        return pages(url)
      },
      getEntries: () => {
        if (library) reachedLibrary.resolve()
        return library?.promise ?? []
      }
    })
    await app.discover.followCreator(record)
    const [row] = (await app.discover.feed()).items
    const token = row.thumbnail.split('/').pop()

    site = Promise.withResolvers()
    library = Promise.withResolvers()
    const running = app.discover.feed({ refresh: true })
    app.lock()
    site.resolve()
    await reachedLibrary.promise
    assert.equal(await app.discover.thumb(token), null, 'the feed has not ended yet')
    library.resolve([])
    assert.deepEqual((await running).items, [])
    assert.equal(await app.discover.thumb(token), null)
  })
}

test(
  'a relay with a vault seals its follow list and honours the lock',
  { timeout: 240_000 },
  async (t) => {
    const dir = tempDir(t)
    savePlain(dir, 1)
    let relay = await startRelay({ env: { PEARTUBE_STORAGE: dir } })
    t.after(() => relay.close())
    const post = async (path, body = {}) => {
      const res = await relay.apiJson(path, { method: 'POST', body })
      return res.status
    }
    const listed = async () => names((await relay.apiJson('/v1/discover/creators')).data.creators)
    const both = ['Secret Creator 1', 'Secret Creator 2']

    assert.deepEqual(await listed(), ['Secret Creator 1'], 'no vault: the plain list, as before')
    assert.equal(await post('/v1/vault/setup', { passphrase: PASSPHRASE, vmkHex: VMK }), 200)
    assert.deepEqual(readableNames(dir), [], 'the vault setup seals the plain list')
    assert.equal(await post('/v1/discover/creators', creator(2)), 200)
    assert.deepEqual(readableNames(dir), [])
    assert.deepEqual(await listed(), both)

    assert.equal(await post('/v1/vault/lock'), 200)
    assert.deepEqual(await listed(), [], 'the lock reaches Discover')
    assert.equal(await post('/v1/discover/creators', creator(3)), 503)
    assert.equal(await post('/v1/vault/unlock', { passphrase: PASSPHRASE }), 200)
    assert.deepEqual(await listed(), both)

    assert.equal(await post('/v1/restart'), 200)
    assert.deepEqual(await listed(), [], 'the reopened node is locked')
    assert.equal(await post('/v1/vault/unlock', { passphrase: PASSPHRASE }), 200)
    assert.deepEqual(await listed(), both)

    await relay.close()
    // A plain list that an older relay left beside the vault.
    savePlain(dir, 4)
    relay = await startRelay({ env: { PEARTUBE_STORAGE: dir, PEARTUBE_VAULT_KEY: VMK } })
    assert.deepEqual(await listed(), [...both, 'Secret Creator 4'], 'the env key opens it at start')
    assert.deepEqual(readableNames(dir), [])
  }
)
