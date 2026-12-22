import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobee from 'autobee'
import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import createTestnet from 'hyperdht/testnet.js'
import { createPrivateGuard } from '../src/private-overlay.js'
import { deriveIdentity, formatAccessUri, mnemonicToMasterSeed } from '../src/mnemonic.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'
let accountApplyMod = null
try {
  accountApplyMod = await import('../src/account-apply.js')
} catch (err) {
  void err
}
const {
  accountTopic,
  computeAccountAuthMac,
  decodeAccountOp,
  decryptAccountValue,
  deriveAccountSlotKey,
  encryptAccountValue
} = accountApplyMod || {}
let accountSyncMod = null
try {
  accountSyncMod = await import('../src/account-sync.js')
} catch (err) {
  void err
}
const {
  accountMergePlan,
  canonicalizeAccountKey,
  canonicalizeAccountWrite,
  groupAccountRecords,
  normalizeTsMs
} = accountSyncMod || {}
const requireAccountModules = () => {
  assert.ok(accountApplyMod, 'src/account-apply.js must exist')
  assert.ok(accountSyncMod, 'src/account-sync.js must exist')
}

const PHRASE_A =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

async function waitFor(fn, { timeoutMs = 15_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

async function startLocalDht() {
  const testnet = await createTestnet(3)
  return {
    bootstrap: testnet.bootstrap,
    close: () => testnet.destroy()
  }
}

function scanDirContains(dir, needle) {
  const stack = [dir]
  const needleBuf = b4a.from(needle)
  while (stack.length) {
    const cur = stack.pop()
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name)
      if (ent.isDirectory()) {
        stack.push(full)
        continue
      }
      try {
        const data = readFileSync(full)
        if (data.includes(needleBuf)) return full
      } catch {
        // Ignore transient RocksDB files.
      }
    }
  }
  return null
}

test('account-apply crypto primitives: opaque slot key, AEAD roundtrip, cross-slot replay rejection', () => {
  requireAccountModules()
  const id = deriveIdentity(PHRASE_A)
  const slot1 = deriveAccountSlotKey(id.accountEncryptionKey, 'source:' + 'ab'.repeat(32))
  const slot2 = deriveAccountSlotKey(id.accountEncryptionKey, 'source:' + 'cd'.repeat(32))
  assert.equal(slot1.length, 64)
  assert.notEqual(slot1, slot2)
  assert.equal(accountTopic(id.accountKey).byteLength, 32)

  const op = encryptAccountValue(id.accountEncryptionKey, id.accountKey, {
    logicalKey: 'soulseek:config',
    value: { username: 'alice', password: 'secret-password', sharePublicMusic: true },
    rev: 1,
    ts: 1_764_000_000_000
  })
  assert.ok(decodeAccountOp(JSON.stringify(op)))
  assert.equal(JSON.stringify(op).includes('secret-password'), false)
  assert.equal(JSON.stringify(op).includes('soulseek'), false)

  const dec = decryptAccountValue(id.accountEncryptionKey, id.accountKey, op)
  assert.deepEqual(dec, {
    k: 'soulseek:config',
    d: false,
    v: { username: 'alice', password: 'secret-password', sharePublicMusic: true }
  })

  // Tampered slotKey or rev must fail authentication.
  assert.equal(decryptAccountValue(id.accountEncryptionKey, id.accountKey, { ...op, rev: 2 }), null)
  assert.equal(
    decryptAccountValue(id.accountEncryptionKey, id.accountKey, { ...op, slotKey: slot1 }),
    null
  )

  // Mutual auth MAC binds role, peer pubkeys, and nonces.
  const nA = b4a.alloc(32, 1)
  const nB = b4a.alloc(32, 2)
  const pA = b4a.alloc(32, 3)
  const pB = b4a.alloc(32, 4)
  const m1 = computeAccountAuthMac(id.accountAuthKey, {
    role: 'resp',
    initiatorPub: pA,
    responderPub: pB,
    nonceA: nA,
    nonceB: nB
  })
  const m2 = computeAccountAuthMac(id.accountAuthKey, {
    role: 'init',
    initiatorPub: pA,
    responderPub: pB,
    nonceA: nA,
    nonceB: nB
  })
  assert.equal(m1.byteLength, 32)
  assert.equal(b4a.equals(m1, m2), false)
})

test('two owner devices sync all state types, deletes, and stay isolated from public strangers', async () => {
  requireAccountModules()
  const dht = await startLocalDht()
  const dirA = mkdtempSync(join(tmpdir(), 'pt-acc-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-acc-b-'))
  const dirStranger = mkdtempSync(join(tmpdir(), 'pt-acc-s-'))
  let nodeA = null
  let nodeB = null
  let stranger = null
  try {
    nodeA = await createNode({ storage: dirA, mnemonic: PHRASE_A, bootstrap: dht.bootstrap })
    nodeB = await createNode({
      storage: dirB,
      mnemonic: PHRASE_A,
      join: true,
      bootstrap: dht.bootstrap
    })
    stranger = await createNode({
      storage: dirStranger,
      mnemonic: PHRASE_B,
      tracker: nodeA.status().channel,
      bootstrap: dht.bootstrap
    })

    // Connect both B (owner) and Stranger (public follower) to A directly.
    await Promise.all([nodeB.connectPeer(nodeA.peerKey), stranger.connectPeer(nodeA.peerKey)])

    // Write every synced data category on Device A.
    const chKey = 'aa'.repeat(32)
    await nodeA.accountPut(`source:${chKey}`, {
      key: chKey,
      kind: 'channel',
      alias: 'Movies Relay',
      addedAt: 1000
    })
    await nodeA.accountPut('watch:imdb:tt0133093', {
      key: 'imdb:tt0133093',
      id: 'imdb:tt0133093',
      positionMs: 420_000,
      durationMs: 8_160_000,
      updatedAt: 1001
    })
    await nodeA.accountPut('music:state', {
      trackKey: 'album:1:s01e01',
      queueKeys: ['album:1:s01e01'],
      index: 0,
      positionMs: 65_000,
      updatedAt: 1002
    })
    await nodeA.accountPut('discover:youtube:UC123', {
      source: 'youtube',
      id: 'UC123',
      name: 'Synth Channel',
      url: 'https://youtube.com/@synth',
      addedAt: 1003
    })
    await nodeA.accountPut(`access:${chKey}:1`, { channel: chKey, epoch: 1, key: 'cc'.repeat(32) })
    await nodeA.accountPut('soulseek:config', {
      username: 'owner-slsk',
      password: 'super-secret-slsk-pw',
      server: '',
      sharePublicMusic: true
    })
    await nodeA.accountPut('shelf:vinylpeer', {
      peer: 'vinylpeer',
      label: 'Vinyl Peer',
      visitedAt: 1004
    })
    await nodeA.accountPut('prefs:network', {
      privateRouting: false,
      relayThrough: [],
      bootstrap: []
    })
    await nodeA.accountPut('art:serj tankian::x games after party', {
      artist: 'Serj Tankian',
      album: 'X Games: After Party',
      url: 'https://is1-ssl.mzstatic.com/image/thumb/xgames/600x600bb.jpg',
      updatedAt: 1005
    })

    // Device B authenticates over peartube/account-auth/v1 and receives all synced categories.
    const stateB = await waitFor(
      async () => {
        const st = await nodeB.accountState()
        return st.sources.length === 1 &&
          st.soulseek?.username === 'owner-slsk' &&
          st.visitedShelves.length === 1 &&
          st.albumArt?.['serj tankian::x games after party']
          ? st
          : null
      },
      { label: 'Device B receives synced account state' }
    )

    assert.equal(stateB.sources[0].alias, 'Movies Relay')
    assert.equal(stateB.watchHistory['imdb:tt0133093'].positionMs, 420_000)
    assert.equal(stateB.musicState.positionMs, 65_000)
    assert.equal(stateB.discoverCreators[0].name, 'Synth Channel')
    assert.equal(stateB.accessKeys[`${chKey}:1`].key, 'cc'.repeat(32))
    assert.equal(stateB.soulseek.password, 'super-secret-slsk-pw')
    assert.equal(stateB.visitedShelves[0].peer, 'vinylpeer')
    assert.equal(
      stateB.albumArt['serj tankian::x games after party'].url,
      'https://is1-ssl.mzstatic.com/image/thumb/xgames/600x600bb.jpg'
    )

    // Device B deletes the followed channel; Device A must converge to deleted (tombstone, no resurrection).
    await nodeB.accountDelete(`source:${chKey}`)
    await waitFor(
      async () => {
        const st = await nodeA.accountState()
        return st.sources.length === 0
      },
      { label: 'Device A converges on tombstone delete from Device B' }
    )

    // Stranger connected on public channel has 0 authenticated account peers on A and zero account data.
    assert.equal((await nodeA.accountSyncStatus()).authenticatedPeers, 1)
    assert.equal((await stranger.accountSyncStatus()).authenticatedPeers, 0)
    assert.equal((await stranger.accountState()).soulseek, null)

    // Verify ZERO plaintext secrets or logical keys appear anywhere inside account-store on disk!
    assert.equal(scanDirContains(join(dirA, 'account-store'), 'super-secret-slsk-pw'), null)
    assert.equal(scanDirContains(join(dirA, 'account-store'), 'Movies Relay'), null)
    assert.equal(scanDirContains(join(dirA, 'account-store'), 'imdb:tt0133093'), null)
  } finally {
    await Promise.allSettled([nodeA?.close(), nodeB?.close(), stranger?.close(), dht.close()])
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(dirStranger, { recursive: true, force: true })
  }
})

test('blind-mirror locked relay syncs offline phones, and sealed pending deltas flush on unlock + HTTP API', async () => {
  requireAccountModules()
  const dht = await startLocalDht()
  const dirA = mkdtempSync(join(tmpdir(), 'pt-bm-a-'))
  const dirRelay = mkdtempSync(join(tmpdir(), 'pt-bm-r-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-bm-b-'))
  let phoneA = null
  let relay = null
  let phoneB = null
  let srv = null
  try {
    const id = deriveIdentity(PHRASE_A)

    // Home relay runs in locked blind-mirror mode: knows accountKey + accountAuthKey, ZERO accountEncryptionKey!
    relay = await createNode({
      storage: dirRelay,
      tracker: id.channelKey,
      blindMirrorAccount: true,
      accountKey: id.accountKey,
      accountAuthKey: id.accountAuthKey,
      bootstrap: dht.bootstrap
    })
    assert.equal((await relay.accountSyncStatus()).blindMirror, true)
    assert.equal((await relay.accountSyncStatus()).open, true)

    // Phone A connects to Relay, encrypts vault, locks, queues a sealed watch delta, unlocks, and syncs to Relay.
    phoneA = await createNode({ storage: dirA, mnemonic: PHRASE_A, bootstrap: dht.bootstrap })
    await phoneA.connectPeer(relay.peerKey)
    phoneA.setupVault({ passphrase: 'phone-a-passphrase', iterations: 10_000 })
    phoneA.lockVault()
    assert.equal((await phoneA.accountSyncStatus()).open, false)

    // Queue write-only sealed delta while locked (zero secret keys in RAM!).
    phoneA.sealPending({
      type: 'watchProgress',
      key: 'imdb:tt0816692',
      id: 'imdb:tt0816692',
      positionMs: 900_000,
      durationMs: 10_140_000
    })
    phoneA.unlockVault({ passphrase: 'phone-a-passphrase' })

    // Wait for Phone A to flush sealed delta and mirror ciphertext onto the locked Relay.
    await waitFor(
      async () => {
        const st = await relay.accountSyncStatus()
        return st.recordCount >= 1
      },
      { label: 'Blind-mirror relay receives encrypted record from Phone A' }
    )

    // Verify Relay disk holds ZERO plaintext of the movie id!
    assert.equal(scanDirContains(join(dirRelay, 'account-store'), 'tt0816692'), null)

    // Phone A goes completely offline!
    await phoneA.close()
    phoneA = null

    // Phone B boots later and connects ONLY to the locked blind-mirror Relay.
    phoneB = await createNode({
      storage: dirB,
      mnemonic: PHRASE_A,
      join: true,
      bootstrap: dht.bootstrap
    })
    await phoneB.connectPeer(relay.peerKey)

    const syncedOnB = await waitFor(
      async () => {
        const st = await phoneB.accountState()
        return st.watchHistory['imdb:tt0816692']?.positionMs === 900_000 ? st : null
      },
      {
        label:
          'Phone B syncs watch progress from locked blind-mirror relay while Phone A is offline'
      }
    )
    assert.equal(syncedOnB.watchHistory['imdb:tt0816692'].positionMs, 900_000)

    // Exercise owner-guarded /v1/account/* HTTP endpoints on Phone B.
    srv = createApi({ node: phoneB, apiToken: 'acc-tok' })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${srv.address().port}`
    const auth = { authorization: 'Bearer acc-tok', 'content-type': 'application/json' }

    assert.equal((await fetch(`${base}/v1/account/state`)).status, 401)
    const putRes = await fetch(`${base}/v1/account/item`, {
      method: 'PUT',
      headers: auth,
      body: JSON.stringify({ key: 'shelf:jazzpeer', value: { peer: 'jazzpeer', visitedAt: 2000 } })
    })
    assert.equal(putRes.status, 200)
    const getRes = await (await fetch(`${base}/v1/account/state`, { headers: auth })).json()
    assert.equal(getRes.visitedShelves.length, 1)
    assert.equal(getRes.visitedShelves[0].peer, 'jazzpeer')
  } finally {
    if (srv) await new Promise((resolve) => srv.close(() => resolve()))
    await Promise.allSettled([phoneA?.close(), phoneB?.close(), relay?.close(), dht.close()])
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirRelay, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('worklet mode opens account-store with low-memory RocksDB options', async () => {
  requireAccountModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-worklet-acc-'))
  let node = null
  try {
    node = await createNode({ storage: dir, worklet: true, bootstrap: [] })
    const st = await node.accountSyncStatus()
    assert.equal(st.open, true)
    assert.equal(st.writable, true)
    await node.accountPut('shelf:workletpeer', { peer: 'workletpeer', visitedAt: 1234 })
    const state = await node.accountState()
    assert.equal(state.visitedShelves.length, 1)
    assert.equal(state.visitedShelves[0].peer, 'workletpeer')
  } finally {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug 4: immediate re-lock after unlockVault preserves sealed-pending records until flush succeeds', async () => {
  requireAccountModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-b4-'))
  let node = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, bootstrap: [] })
    node.setupVault({ passphrase: 'flush-race-passphrase', iterations: 10_000 })
    node.lockVault()

    node.sealPending({
      type: 'watchProgress',
      key: 'imdb:tt1111111',
      id: 'imdb:tt1111111',
      positionMs: 11_000,
      durationMs: 100_000
    })
    node.sealPending({
      type: 'watchProgress',
      key: 'imdb:tt2222222',
      id: 'imdb:tt2222222',
      positionMs: 22_000,
      durationMs: 200_000
    })
    assert.equal(node.vaultStatus().pendingCount, 2)

    // Unlock and immediately lock synchronously before the async account flush can run.
    node.unlockVault({ passphrase: 'flush-race-passphrase' })
    node.lockVault()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(
      node.vaultStatus().pendingCount,
      2,
      'sealed-pending records must survive an interrupted unlock'
    )

    // Unlock cleanly and let flushPending converge both records and clear sealed-pending.
    node.unlockVault({ passphrase: 'flush-race-passphrase' })
    const st = await waitFor(
      async () => {
        if (node.vaultStatus().pendingCount !== 0) return null
        const acc = await node.accountState()
        return acc.watchHistory['imdb:tt1111111'] && acc.watchHistory['imdb:tt2222222'] ? acc : null
      },
      { label: 'second unlock flushes both sealed records and clears pendingCount' }
    )
    assert.equal(st.watchHistory['imdb:tt1111111'].positionMs, 11_000)
    assert.equal(st.watchHistory['imdb:tt2222222'].positionMs, 22_000)
  } finally {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug 5: suspend() releases account-store RocksDB lock even without vault, resume() restores it, and close() clears timers', async () => {
  requireAccountModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-b5-'))
  let node = null
  let probeStore = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, bootstrap: [] })
    assert.equal(node.vaultStatus().configured, false)
    await node.accountPut('shelf:preSuspend', { peer: 'preSuspend', visitedAt: 1000 })
    node.setCacheMaxBytes(100_000_000)

    await node.suspend()
    // Opening a fresh Corestore on <dir>/account-store proves the RocksDB LOCK was released on suspend().
    probeStore = new Corestore(new CoreStorage(join(dir, 'account-store')))
    await probeStore.ready()
    await probeStore.close()
    probeStore = null

    await node.resume()
    await node.accountPut('shelf:postResume', { peer: 'postResume', visitedAt: 2000 })
    const st = await node.accountState()
    assert.equal(st.visitedShelves.length, 2)
  } finally {
    await probeStore?.close().catch(() => {})
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('suspend() releases account-store RocksDB lock while vault is configured and unlocked, keeps vault unlocked on resume(), and allows immediate accountPut/accountState', async () => {
  requireAccountModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-vault-suspend-'))
  let node = null
  let probeStore = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, bootstrap: [] })
    node.setupVault({ passphrase: 'suspend-keep-unlocked-pass', iterations: 10_000 })
    assert.equal(node.vaultStatus().configured, true)
    assert.equal(node.vaultStatus().locked, false)

    await node.accountPut('shelf:beforeSuspend', { peer: 'beforeSuspend', visitedAt: 1000 })

    let lockEvents = 0
    node.onVaultLock(() => {
      lockEvents++
    })

    await node.suspend()
    assert.equal(lockEvents, 0)
    assert.equal(node.vaultStatus().locked, false)

    // Opening a fresh Corestore on <dir>/account-store proves the RocksDB LOCK was released on suspend().
    probeStore = new Corestore(new CoreStorage(join(dir, 'account-store')))
    await probeStore.ready()
    await probeStore.close()
    probeStore = null

    await node.resume()
    assert.equal(lockEvents, 0)
    assert.equal(node.vaultStatus().locked, false)
    assert.equal((await node.accountSyncStatus()).open, true)

    await node.accountPut('shelf:afterResume', { peer: 'afterResume', visitedAt: 2000 })
    const st = await node.accountState()
    assert.equal(st.visitedShelves.length, 2)
    assert.deepEqual(st.visitedShelves.map((s) => s.peer).sort(), ['afterResume', 'beforeSuspend'])

    let closeLockEvents = 0
    node.onVaultLock(() => {
      closeLockEvents++
    })
    await node.close()
    node = null
    assert.equal(closeLockEvents, 1)
  } finally {
    await probeStore?.close().catch(() => {})
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test(
  'Bug 14: privateRouting syncs Account Autobee and short-code PT-... pairing over 2-hop guards without connectPeer',
  { timeout: 120_000 },
  async () => {
    requireAccountModules()
    const testnet = await createTestnet(4)
    const guards = []
    let nodeA = null
    let nodeB = null
    let candidate = null
    const dirA = mkdtempSync(join(tmpdir(), 'pt-priv-acc-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-priv-acc-b-'))
    const dirCand = mkdtempSync(join(tmpdir(), 'pt-priv-pair-c-'))
    try {
      for (let i = 0; i < 2; i++) {
        guards.push(await createPrivateGuard({ host: '127.0.0.1', bootstrap: testnet.bootstrap }))
      }
      nodeA = await createNode({
        storage: dirA,
        mnemonic: PHRASE_A,
        bootstrap: testnet.bootstrap,
        privateRouting: true
      })
      nodeB = await createNode({
        storage: dirB,
        mnemonic: PHRASE_A,
        join: true,
        bootstrap: testnet.bootstrap,
        privateRouting: true
      })

      await nodeA.accountPut('shelf:privatePeer', { peer: 'privatePeer', visitedAt: 7777 })
      const synced = await waitFor(
        async () => {
          const st = await nodeB.accountState()
          return st.visitedShelves.some((s) => s.peer === 'privatePeer') ? st : null
        },
        { timeoutMs: 45_000, label: 'Account Autobee syncs over 2-hop guards without connectPeer' }
      )
      assert.equal(synced.visitedShelves[0].visitedAt, 7777)
      assert.equal(nodeB.status().routes.public.rxBytes, 0)
      assert.equal(nodeB.swarm.dht.privateRouting.exposureReport().directDestinationSends, 0)

      // Short-code PT-... pairing also discovers and completes over 2-hop guards without connectPeer.
      candidate = await createNode({
        storage: dirCand,
        bootstrap: testnet.bootstrap,
        privateRouting: true
      })
      const started = nodeA.pairStart({ deviceName: 'Private Inviter' })
      const joinPromise = candidate.pairJoin({
        code: started.code,
        deviceName: 'Private Cand',
        timeoutMs: 45_000,
        applyNow: false
      })
      const pending = await waitFor(() => nodeA.pairStatus().pendingRequest, {
        timeoutMs: 45_000,
        label: 'Private Inviter receives short-code request'
      })
      await nodeA.pairApprove(pending.requestId)
      const joined = await joinPromise
      assert.equal(joined.paired, true)
      assert.equal(joined.mnemonic, undefined)
      assert.equal(joined.masterSeed, b4a.toString(mnemonicToMasterSeed(PHRASE_A), 'hex'))
      assert.equal(candidate.status().routes.public.rxBytes, 0)
    } finally {
      await Promise.allSettled([
        nodeA?.close(),
        nodeB?.close(),
        candidate?.close(),
        ...guards.map((g) => g.close()),
        testnet.destroy()
      ])
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
      rmSync(dirCand, { recursive: true, force: true })
    }
  }
)

test('resume() with non-empty sealed-pending and unlocked vault flushes without deadlocking', async () => {
  requireAccountModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-resume-pending-'))
  let node = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, bootstrap: [] })
    node.setupVault({ passphrase: 'resume-pending-passphrase', iterations: 10_000 })
    node.lockVault()

    node.sealPending({
      type: 'put',
      key: 'shelf:resumepeer',
      value: { peer: 'resumepeer', visitedAt: 4242 }
    })
    assert.equal(node.vaultStatus().pendingCount, 1)

    await node.suspend()
    node.unlockVault({ passphrase: 'resume-pending-passphrase' })

    let timer = null
    try {
      await Promise.race([
        node.resume(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('node.resume() deadlocked')), 10_000)
        })
      ])
    } finally {
      clearTimeout(timer)
    }

    assert.equal(node.vaultStatus().pendingCount, 0)
    const st = await node.accountState()
    assert.equal(st.visitedShelves.length, 1)
    assert.equal(st.visitedShelves[0].peer, 'resumepeer')
    assert.equal(st.visitedShelves[0].visitedAt, 4242)

    await node.close()
    node = null
  } finally {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('account-sync canonicalization: normalizeTsMs, all 8 namespaces, 11-field music:state, access passUri, and generic LWW', () => {
  requireAccountModules()
  assert.equal(normalizeTsMs(1_700_000_000), 1_700_000_000_000)
  assert.equal(normalizeTsMs(1_764_000_000_000), 1_764_000_000_000)
  assert.equal(normalizeTsMs(1001), 1001)
  assert.equal(normalizeTsMs(0, 42), 42)
  assert.equal(normalizeTsMs(-5, 42), 42)

  const chHex = 'AB'.repeat(32)
  const keyHex = 'CD'.repeat(32)
  assert.equal(canonicalizeAccountKey(`source:${chHex}`), `source:${chHex.toLowerCase()}`)
  assert.equal(
    canonicalizeAccountKey('discover:YouTube:UC_MixedCase'),
    'discover:youtube:UC_MixedCase'
  )
  assert.equal(canonicalizeAccountKey(`access:${chHex}:2`), `access:${chHex.toLowerCase()}:2`)
  assert.throws(() => canonicalizeAccountKey('source:bad'), /64 hex/)
  assert.throws(() => canonicalizeAccountKey(`access:${chHex}:0`), /Account access key/)

  const wClamped = canonicalizeAccountWrite('watch:channel:abc/imdb:tt0133093', {
    id: 'imdb:tt0133093',
    positionMs: 999_999,
    durationMs: 500_000,
    updatedAt: 1_700_000_123
  })
  assert.equal(wClamped.key, 'watch:channel:abc/imdb:tt0133093')
  assert.deepEqual(wClamped.value, {
    key: 'channel:abc/imdb:tt0133093',
    id: 'imdb:tt0133093',
    positionMs: 500_000,
    durationMs: 500_000,
    updatedAt: 1_700_000_123_000
  })

  const wSynthetic = canonicalizeAccountWrite('watch:imdb:tt1', { posMs: -50, updatedAt: 1001 })
  assert.equal(wSynthetic.value.positionMs, 0)
  assert.equal(wSynthetic.value.durationMs, 0)
  assert.equal(wSynthetic.value.updatedAt, 1001)

  const mInvalidOrder = canonicalizeAccountWrite('music:state', {
    trackKey: 'track:2',
    queueKeys: ['track:1', 'track:2', 'track:3'],
    order: [0, 0, 1],
    index: 99,
    positionMs: -10,
    sourceLabel: 'Late Night',
    shuffle: 1,
    repeatMode: 'bogus',
    pausedForVideo: true,
    finished: false,
    updatedAt: 1_700_000_200
  })
  assert.deepEqual(mInvalidOrder.value, {
    trackKey: 'track:2',
    queueKeys: ['track:1', 'track:2', 'track:3'],
    order: [0, 1, 2],
    index: 2,
    positionMs: 0,
    sourceLabel: 'Late Night',
    shuffle: true,
    repeatMode: 'off',
    pausedForVideo: true,
    finished: false,
    updatedAt: 1_700_000_200_000
  })

  const mValidOrder = canonicalizeAccountWrite('music:state', {
    trackKey: 'track:3',
    queueKeys: ['track:1', 'track:2', 'track:3'],
    order: [2, 0, 1],
    index: 1,
    repeatMode: 'one',
    finished: true,
    updatedAt: 5000
  })
  assert.deepEqual(mValidOrder.value.order, [2, 0, 1])
  assert.equal(mValidOrder.value.index, 1)
  assert.equal(mValidOrder.value.repeatMode, 'one')
  assert.equal(mValidOrder.value.finished, true)

  const acc = canonicalizeAccountWrite(`access:${chHex}:3`, {
    channel: chHex,
    epoch: 3,
    key: keyHex,
    updatedAt: 1_700_000_300
  })
  assert.equal(acc.value.channel, chHex.toLowerCase())
  assert.equal(acc.value.key, keyHex.toLowerCase())
  assert.equal(acc.value.passUri, formatAccessUri(chHex.toLowerCase(), 3, keyHex.toLowerCase()))
  assert.equal(acc.value.updatedAt, 1_700_000_300_000)
  assert.throws(() => canonicalizeAccountWrite(`access:${chHex}:3`, { key: 'not-hex' }), /64 hex/)

  const slsk = canonicalizeAccountWrite('soulseek:config', {
    username: 'alice',
    sharePublicMusic: true,
    updatedAt: 1005
  })
  assert.deepEqual(slsk.value, {
    username: 'alice',
    server: '',
    sharePublicMusic: true,
    updatedAt: 1005
  })

  const shelf = canonicalizeAccountWrite('shelf:VinylPeer', {
    label: 'Vinyl Peer',
    trackCount: 12,
    folderCount: 2,
    visitedAt: 1_700_000_400
  })
  assert.equal(shelf.key, 'shelf:VinylPeer')
  assert.equal(shelf.value.visitedAt, 1_700_000_400_000)
  assert.equal(shelf.value.trackCount, 12)

  const net = canonicalizeAccountWrite('prefs:network', {
    privateRouting: true,
    relayThrough: [chHex, 'invalid'],
    bootstrap: ['dht.example.org:49737', '[::1]:49737'],
    updatedAt: 1006
  })
  assert.deepEqual(net.value, {
    privateRouting: true,
    relayThrough: [chHex.toLowerCase()],
    bootstrap: ['dht.example.org:49737'],
    updatedAt: 1006
  })

  const fav = canonicalizeAccountWrite('favorites:movies', {
    ids: ['tt1'],
    updatedAt: 1_700_000_500
  })
  assert.equal(fav.value.updatedAt, 1_700_000_500_000)

  const grouped = groupAccountRecords(
    new Map([
      [
        `source:${chHex}`,
        { value: { alias: 'Relay' }, rev: 1, ts: 1000, writer: chHex.toLowerCase() }
      ]
    ]),
    new Map([['watch:imdb:ttold', { rev: 2, ts: 2000, writer: chHex.toLowerCase() }]])
  )
  assert.equal(grouped.sources.length, 1)
  assert.equal(grouped.tombstones['watch:imdb:ttold'].rev, 2)

  const pureSrc = readFileSync(new URL('../src/account-sync.js', import.meta.url), 'utf8')
  assert.equal(/node:fs|node:crypto|\._(stream|core|dht|swarm|bee|store|mux)/.test(pureSrc), false)
})

test('accountMergePlan: LWW, tombstones, musicPlaying deferral, accessKeys filtering, visitedShelves cap, networkPrefs', () => {
  requireAccountModules()
  const ownCh = '11'.repeat(32)
  const trkCh = '22'.repeat(32)
  const addCh = '33'.repeat(32)
  const updCh = '44'.repeat(32)
  const delCh = '55'.repeat(32)
  const passCh = '66'.repeat(32)
  const passKey = '77'.repeat(32)
  const seenPassCh = '88'.repeat(32)

  const localShelves = Array.from({ length: 32 }, (_, i) => ({
    peer: `peer-${String(i).padStart(2, '0')}`,
    label: `Peer ${i}`,
    visitedAt: 10_000 + i
  }))

  const localSnapshot = {
    ownChannel: ownCh,
    trackerKey: trkCh,
    sources: [
      { key: ownCh, kind: 'channel', alias: 'Own' },
      { key: updCh, kind: 'channel', alias: 'Old Alias' },
      { key: delCh, kind: 'channel', alias: 'Deleted Elsewhere' }
    ],
    watchHistory: {
      'chA/tt1': {
        key: 'chA/tt1',
        id: 'imdb:tt1',
        positionMs: 10_000,
        durationMs: 100_000,
        updatedAt: 1_700_000_000_000
      },
      'chA/tt2': {
        key: 'chA/tt2',
        id: 'imdb:tt2',
        positionMs: 20_000,
        durationMs: 100_000,
        updatedAt: 1_700_000_500_000
      },
      'chA/ttDel': {
        key: 'chA/ttDel',
        id: 'imdb:ttDel',
        positionMs: 5_000,
        durationMs: 50_000,
        updatedAt: 1_700_000_100_000
      }
    },
    musicState: {
      trackKey: 't1',
      queueKeys: ['t1'],
      order: [0],
      index: 0,
      positionMs: 1000,
      updatedAt: 1_700_000_000_000
    },
    musicPlaying: true,
    discoverCreators: [
      { source: 'youtube', id: 'UC_KEEP', url: 'https://youtube.com/@keep', name: 'Keep' },
      { source: 'youtube', id: 'UC_GONE', url: 'https://youtube.com/@gone', name: 'Gone' }
    ],
    appliedAccessKeyIds: [`${seenPassCh}:1`],
    soulseek: {
      username: 'alice',
      password: 'local-secret-password',
      sharePublicMusic: false,
      updatedAt: 1_700_000_000_000
    },
    visitedShelves: localShelves,
    networkPrefs: {
      privateRouting: false,
      relayThrough: [],
      bootstrap: [],
      lanDiscovery: true,
      cacheMaxGb: 10
    }
  }

  const remoteState = {
    sources: [
      { key: ownCh, kind: 'channel', alias: 'Ignore Own' },
      { key: addCh, kind: 'channel', alias: 'New Channel' },
      { key: updCh, kind: 'channel', alias: 'Renamed Channel' }
    ],
    watchHistory: {
      'chA/tt1': {
        key: 'chA/tt1',
        id: 'imdb:tt1',
        positionMs: 45_000,
        durationMs: 100_000,
        updatedAt: 1_700_000_200
      },
      'chA/tt2': {
        key: 'chA/tt2',
        id: 'imdb:tt2',
        positionMs: 1_000,
        durationMs: 100_000,
        updatedAt: 1_700_000_100_000
      }
    },
    musicState: {
      trackKey: 't2',
      queueKeys: ['t1', 't2'],
      order: [1, 0],
      index: 0,
      positionMs: 9000,
      shuffle: true,
      repeatMode: 'all',
      updatedAt: 1_700_000_999_000
    },
    discoverCreators: [
      { source: 'youtube', id: 'UC_KEEP', url: 'https://youtube.com/@keep', name: 'Keep' },
      { source: 'youtube', id: 'UC_NEW', url: 'https://youtube.com/@new', name: 'New' },
      { source: 'youtube', id: 'UC_NEW', url: 'https://youtube.com/@new', name: 'Dup' }
    ],
    accessKeys: {
      [`${seenPassCh}:1`]: { channel: seenPassCh, epoch: 1, key: passKey },
      [`${passCh}:2`]: { channel: passCh, epoch: 2, key: passKey, updatedAt: 1_700_000_000 }
    },
    soulseek: { username: 'alice', sharePublicMusic: true, updatedAt: 1_700_000_500_000 },
    visitedShelves: [
      { peer: 'peer-00', visitedAt: 99_999, trackCount: 44 },
      { peer: 'peer-top', visitedAt: 200_000 }
    ],
    networkPrefs: {
      privateRouting: true,
      relayThrough: [addCh],
      bootstrap: ['dht.example.org:49737'],
      lanDiscovery: false,
      cacheMaxGb: 999
    },
    tombstones: {
      [`source:${delCh}`]: { rev: 2, ts: 1_700_000_900_000, writer: ownCh },
      'watch:chA/ttDel': { rev: 2, ts: 1_700_000_900_000, writer: ownCh },
      'discover:youtube:UC_GONE': { rev: 2, ts: 1_700_000_900_000, writer: ownCh },
      'shelf:peer-31': { rev: 2, ts: 1_700_000_900_000, writer: ownCh }
    }
  }

  const deferredPlan = accountMergePlan(localSnapshot, remoteState)
  assert.deepEqual(deferredPlan.sources.add, [
    { key: addCh, kind: 'channel', alias: 'New Channel' }
  ])
  assert.deepEqual(deferredPlan.sources.updateAlias, [{ key: updCh, alias: 'Renamed Channel' }])
  assert.deepEqual(deferredPlan.sources.remove, [delCh])
  assert.equal(deferredPlan.watchHistory.put.length, 1)
  assert.equal(deferredPlan.watchHistory.put[0].entryKey, 'chA/tt1')
  assert.equal(deferredPlan.watchHistory.put[0].updatedAt, 1_700_000_200_000)
  assert.deepEqual(deferredPlan.watchHistory.remove, ['chA/ttDel'])
  assert.equal(deferredPlan.musicState.apply, null)
  assert.equal(deferredPlan.musicState.deferred, true)
  assert.equal(deferredPlan.discoverCreators.follow.length, 1)
  assert.equal(deferredPlan.discoverCreators.follow[0].id, 'UC_NEW')
  assert.equal(deferredPlan.discoverCreators.remove.length, 1)
  assert.equal(deferredPlan.discoverCreators.remove[0].id, 'UC_GONE')
  assert.equal(deferredPlan.accessKeys.add.length, 1)
  assert.equal(deferredPlan.accessKeys.add[0].passUri, formatAccessUri(passCh, 2, passKey))
  assert.equal(deferredPlan.soulseek.apply.password, 'local-secret-password')
  assert.equal(deferredPlan.soulseek.apply.sharePublicMusic, true)
  assert.equal(deferredPlan.visitedShelves.changed, true)
  assert.equal(deferredPlan.visitedShelves.list.length, 30)
  assert.equal(deferredPlan.visitedShelves.list[0].peer, 'peer-top')
  assert.equal(deferredPlan.visitedShelves.list[1].peer, 'peer-00')
  assert.equal(
    deferredPlan.visitedShelves.list.some((s) => s.peer === 'peer-31'),
    false
  )
  assert.equal(deferredPlan.networkPrefs.restartNeeded, true)
  assert.equal(deferredPlan.networkPrefs.apply.privateRouting, true)
  assert.equal(deferredPlan.networkPrefs.apply.lanDiscovery, undefined)
  assert.equal(deferredPlan.networkPrefs.apply.cacheMaxGb, undefined)

  const readyPlan = accountMergePlan({ ...localSnapshot, musicPlaying: false }, remoteState)
  assert.equal(readyPlan.musicState.deferred, false)
  assert.equal(readyPlan.musicState.apply.trackKey, 't2')
  assert.deepEqual(readyPlan.musicState.apply.order, [1, 0])
  assert.equal(readyPlan.musicState.apply.repeatMode, 'all')
})

test('locked vault auto-seals accountPut/accountDelete, drains on unlock, exposes accountGet/accountMergePlan, and openUri returns access key', async () => {
  requireAccountModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-autoseal-'))
  let node = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, bootstrap: [] })
    const chKey = 'aa'.repeat(32)
    await node.accountPut(`source:${chKey}`, { key: chKey, kind: 'channel', alias: 'Initial' })

    node.setupVault({ passphrase: 'autoseal-passphrase', iterations: 10_000 })
    node.lockVault()
    assert.equal(node.vaultStatus().locked, true)

    const p1 = await node.accountPut('watch:ch/tt77', {
      id: 'imdb:tt77',
      positionMs: 12_000,
      durationMs: 60_000,
      updatedAt: 7000
    })
    const p2 = await node.accountPut('music:state', {
      trackKey: 'tr:1',
      queueKeys: ['tr:1', 'tr:2'],
      index: 1,
      positionMs: 4000,
      shuffle: true,
      repeatMode: 'all',
      updatedAt: 8000
    })
    const d1 = await node.accountDelete(`source:${chKey}`)
    assert.equal(p1.queued, true)
    assert.equal(p1.pendingCount, 1)
    assert.equal(p2.queued, true)
    assert.equal(p2.pendingCount, 2)
    assert.equal(d1.queued, true)
    assert.equal(d1.deleted, true)
    assert.equal(d1.pendingCount, 3)

    const pendingFile = readFileSync(join(dir, 'sealed-pending.ndjson'), 'utf8')
    assert.equal(pendingFile.includes('tt77'), false)
    assert.equal(pendingFile.includes('tr:1'), false)

    node.unlockVault({ passphrase: 'autoseal-passphrase' })
    const synced = await waitFor(
      async () => {
        if (node.vaultStatus().pendingCount !== 0) return null
        const st = await node.accountState()
        return st.watchHistory['ch/tt77'] && st.musicState?.trackKey === 'tr:1' ? st : null
      },
      { label: 'locked auto-sealed puts and deletes flush on unlock' }
    )

    assert.equal(synced.sources.length, 0)
    assert.ok(synced.tombstones[`source:${chKey}`])
    assert.deepEqual(synced.musicState.order, [0, 1])
    assert.equal(synced.musicState.shuffle, true)
    assert.equal(synced.musicState.repeatMode, 'all')

    const gotMusic = await node.accountGet('music:state')
    assert.equal(gotMusic.key, 'music:state')
    assert.equal(gotMusic.value.trackKey, 'tr:1')
    assert.equal(await node.accountGet(`source:${chKey}`), null)

    const plan = await node.accountMergePlan({
      ownChannel: node.status().channel,
      sources: [{ key: chKey, kind: 'channel', alias: 'Stale Local' }],
      watchHistory: {},
      musicState: { updatedAt: 1 },
      musicPlaying: false
    })
    assert.deepEqual(plan.sources.remove, [chKey])
    assert.equal(plan.watchHistory.put[0].entryKey, 'ch/tt77')
    assert.equal(plan.musicState.apply.trackKey, 'tr:1')

    const epKey = 'ef'.repeat(32)
    const opened = await node.openUri(formatAccessUri(chKey, 4, epKey))
    assert.equal(opened.action, 'access')
    assert.equal(opened.channel, chKey)
    assert.equal(opened.epoch, 4)
    assert.equal(opened.key, epKey)
  } finally {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('offline join:true suspend -> lockVault/accountPut -> unlockVault -> resume does not deadlock, preserves sealed-pending until writable, and drains once paired', async () => {
  requireAccountModules()
  const dht = await startLocalDht()
  const dirA = mkdtempSync(join(tmpdir(), 'pt-acc-join-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-acc-join-b-'))
  let nodeA = null
  let nodeB = null
  try {
    nodeB = await createNode({
      storage: dirB,
      mnemonic: PHRASE_A,
      join: true,
      bootstrap: dht.bootstrap
    })
    nodeB.setupVault({ passphrase: 'join-offline-passphrase', iterations: 10_000 })

    await nodeB.suspend()
    nodeB.lockVault()

    const queued = await nodeB.accountPut('watch:ch/ttjoin', {
      id: 'imdb:ttjoin',
      positionMs: 33_000,
      durationMs: 90_000,
      updatedAt: 9000
    })
    assert.equal(queued.queued, true)
    assert.equal(queued.pendingCount, 1)

    nodeB.unlockVault({ passphrase: 'join-offline-passphrase' })

    let timer = null
    try {
      await Promise.race([
        nodeB.resume(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('join:true node.resume() deadlocked')), 5_000)
        })
      ])
    } finally {
      clearTimeout(timer)
    }

    assert.equal(nodeB.vaultStatus().locked, false)
    assert.equal(nodeB.vaultStatus().pendingCount, 1)
    await assert.rejects(
      nodeB.accountPut('shelf:offline-unlocked', { peer: 'offline-unlocked', visitedAt: 100 }),
      /connected peer/i
    )

    // Come online with the owner founder peer, claim writer access, and verify sealed-pending drains automatically.
    nodeA = await createNode({ storage: dirA, mnemonic: PHRASE_A, bootstrap: dht.bootstrap })
    await nodeB.connectPeer(nodeA.peerKey)
    await nodeB.accountClaimDevice('Linked Phone')

    const synced = await waitFor(
      async () => {
        if (nodeB.vaultStatus().pendingCount !== 0) return null
        const st = await nodeA.accountState()
        return st.watchHistory['ch/ttjoin']?.positionMs === 33_000 ? st : null
      },
      { label: 'offline join:true sealed-pending drains once paired and writable' }
    )
    assert.equal(synced.watchHistory['ch/ttjoin'].positionMs, 33_000)
  } finally {
    await Promise.allSettled([nodeA?.close(), nodeB?.close(), dht.close()])
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

// Hyperswarm closes one of two connections that two peers dial to each other at the same time, so a device can have no
// peer for a moment while its account write waits. The claim must go on, and one claim must be in the log.
test(
  'a device claim goes on when its only connection drops after the append',
  { timeout: 60_000 },
  async (t) => {
    requireAccountModules()
    const dht = await startLocalDht()
    const dirA = mkdtempSync(join(tmpdir(), 'pt-acc-drop-a-'))
    const dirB = mkdtempSync(join(tmpdir(), 'pt-acc-drop-b-'))
    let nodeA = null
    let nodeB = null
    t.after(async () => {
      await Promise.allSettled([nodeA?.close(), nodeB?.close(), dht.close()])
      rmSync(dirA, { recursive: true, force: true })
      rmSync(dirB, { recursive: true, force: true })
    })
    nodeA = await createNode({ storage: dirA, mnemonic: PHRASE_A, bootstrap: dht.bootstrap })
    nodeB = await createNode({
      storage: dirB,
      mnemonic: PHRASE_A,
      join: true,
      bootstrap: dht.bootstrap
    })
    await nodeB.connectPeer(nodeA.peerKey)

    // Every connection of B closes right after the claim is appended, before the wait for it starts.
    const claims = []
    let peersAfterAppend = null
    const append = Autobee.prototype.append
    t.mock.method(Autobee.prototype, 'append', async function (value, opts) {
      const res = await append.call(this, value, opts)
      if (!opts?.optimistic || decodeAccountOp(value)?.type !== 'claim') return res
      claims.push(this)
      if (claims.length > 1) return res
      const conns = [...nodeB.swarm.connections]
      await Promise.all(
        conns.map(
          (conn) =>
            new Promise((resolve) => {
              conn.once('close', resolve)
              conn.destroy()
            })
        )
      )
      peersAfterAppend = nodeB.swarm.connections.size
      return res
    })

    const err = await nodeB.accountClaimDevice('Linked Phone').then(
      () => null,
      (e) => e
    )
    assert.equal(peersAfterAppend, 0, 'B had no peer when the wait started')
    assert.equal(err, null, `the claim goes on after the drop: ${err?.message}`)

    await nodeB.connectPeer(nodeA.peerKey)
    await waitFor(() => claims[0].writable, {
      timeoutMs: 30_000,
      label: 'the claim makes B a writer'
    })
    await nodeB.accountClaimDevice('Linked Phone')
    assert.equal(claims.length, 1, 'the claim was appended once')
  }
)

test('cold-start createNode({ mnemonic, join: true, vaultKey }) offline with non-empty sealed-pending returns promptly', async () => {
  requireAccountModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-cold-join-'))
  let node = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, join: true, bootstrap: [] })
    const setup = node.setupVault({ passphrase: 'cold-join-passphrase', iterations: 10_000 })
    node.lockVault()
    const sealed = node.sealPending({
      type: 'put',
      key: 'shelf:coldjoin',
      value: { peer: 'coldjoin', visitedAt: 5150 }
    })
    assert.equal(sealed.pendingCount, 1)
    await node.close()
    node = null

    let timer = null
    try {
      node = await Promise.race([
        createNode({
          storage: dir,
          mnemonic: PHRASE_A,
          join: true,
          vaultKey: setup.vmkHex,
          bootstrap: []
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('cold-start createNode(join:true, vaultKey) hung')),
            5_000
          )
        })
      ])
    } finally {
      clearTimeout(timer)
    }

    assert.equal(node.vaultStatus().locked, false)
    assert.equal(node.vaultStatus().pendingCount, 1)
  } finally {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
