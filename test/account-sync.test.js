import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import createTestnet from 'hyperdht/testnet.js'
import { createPrivateGuard } from '../src/private-overlay.js'
import { deriveIdentity, mnemonicToMasterSeed } from '../src/mnemonic.js'
import {
  accountTopic,
  computeAccountAuthMac,
  decodeAccountOp,
  decryptAccountValue,
  deriveAccountSlotKey,
  encryptAccountValue
} from '../src/account-apply.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'

const PHRASE_A = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_B = 'legal winner thank year wave sausage worth useful legal winner thank yellow'

async function waitFor (fn, { timeoutMs = 15_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastErr = null
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch (err) {
      lastErr = err
    }
    await new Promise(r => setTimeout(r, 100))
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

async function startLocalDht () {
  const testnet = await createTestnet(3)
  return {
    bootstrap: testnet.bootstrap,
    close: () => testnet.destroy()
  }
}

function scanDirContains (dir, needle) {
  const stack = [dir]
  const needleBuf = b4a.from(needle)
  while (stack.length) {
    const cur = stack.pop()
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, ent.name)
      if (ent.isDirectory()) { stack.push(full); continue }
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
  assert.equal(decryptAccountValue(id.accountEncryptionKey, id.accountKey, { ...op, slotKey: slot1 }), null)

  // Mutual auth MAC binds role, peer pubkeys, and nonces.
  const nA = b4a.alloc(32, 1)
  const nB = b4a.alloc(32, 2)
  const pA = b4a.alloc(32, 3)
  const pB = b4a.alloc(32, 4)
  const m1 = computeAccountAuthMac(id.accountAuthKey, { role: 'resp', initiatorPub: pA, responderPub: pB, nonceA: nA, nonceB: nB })
  const m2 = computeAccountAuthMac(id.accountAuthKey, { role: 'init', initiatorPub: pA, responderPub: pB, nonceA: nA, nonceB: nB })
  assert.equal(m1.byteLength, 32)
  assert.equal(b4a.equals(m1, m2), false)
})

test('two owner devices sync all state types, deletes, and stay isolated from public strangers', async () => {
  const dht = await startLocalDht()
  const dirA = mkdtempSync(join(tmpdir(), 'pt-acc-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'pt-acc-b-'))
  const dirStranger = mkdtempSync(join(tmpdir(), 'pt-acc-s-'))
  let nodeA = null
  let nodeB = null
  let stranger = null
  try {
    nodeA = await createNode({ storage: dirA, mnemonic: PHRASE_A, bootstrap: dht.bootstrap })
    nodeB = await createNode({ storage: dirB, mnemonic: PHRASE_A, join: true, bootstrap: dht.bootstrap })
    stranger = await createNode({ storage: dirStranger, mnemonic: PHRASE_B, tracker: nodeA.status().channel, bootstrap: dht.bootstrap })

    // Connect both B (owner) and Stranger (public follower) to A directly.
    await Promise.all([
      nodeB.connectPeer(nodeA.peerKey),
      stranger.connectPeer(nodeA.peerKey)
    ])

    // Write every synced data category on Device A.
    const chKey = 'aa'.repeat(32)
    await nodeA.accountPut(`source:${chKey}`, { key: chKey, kind: 'channel', alias: 'Movies Relay', addedAt: 1000 })
    await nodeA.accountPut('watch:imdb:tt0133093', { key: 'imdb:tt0133093', id: 'imdb:tt0133093', positionMs: 420_000, durationMs: 8_160_000, updatedAt: 1001 })
    await nodeA.accountPut('music:state', { trackKey: 'album:1:s01e01', queueKeys: ['album:1:s01e01'], index: 0, positionMs: 65_000, updatedAt: 1002 })
    await nodeA.accountPut('discover:youtube:UC123', { source: 'youtube', id: 'UC123', name: 'Synth Channel', url: 'https://youtube.com/@synth', addedAt: 1003 })
    await nodeA.accountPut(`access:${chKey}:1`, { channel: chKey, epoch: 1, key: 'cc'.repeat(32) })
    await nodeA.accountPut('soulseek:config', { username: 'owner-slsk', password: 'super-secret-slsk-pw', server: '', sharePublicMusic: true })
    await nodeA.accountPut('shelf:vinylpeer', { peer: 'vinylpeer', label: 'Vinyl Peer', visitedAt: 1004 })
    await nodeA.accountPut('prefs:network', { privateRouting: false, relayThrough: [], bootstrap: [] })
    await nodeA.accountPut('art:serj tankian::x games after party', { artist: 'Serj Tankian', album: 'X Games: After Party', url: 'https://is1-ssl.mzstatic.com/image/thumb/xgames/600x600bb.jpg', updatedAt: 1005 })

    // Device B authenticates over peartube/account-auth/v1 and receives all synced categories.
    const stateB = await waitFor(async () => {
      const st = await nodeB.accountState()
      return st.sources.length === 1 && st.soulseek?.username === 'owner-slsk' && st.visitedShelves.length === 1 && st.albumArt?.['serj tankian::x games after party'] ? st : null
    }, { label: 'Device B receives synced account state' })

    assert.equal(stateB.sources[0].alias, 'Movies Relay')
    assert.equal(stateB.watchHistory['imdb:tt0133093'].positionMs, 420_000)
    assert.equal(stateB.musicState.positionMs, 65_000)
    assert.equal(stateB.discoverCreators[0].name, 'Synth Channel')
    assert.equal(stateB.accessKeys[`${chKey}:1`].key, 'cc'.repeat(32))
    assert.equal(stateB.soulseek.password, 'super-secret-slsk-pw')
    assert.equal(stateB.visitedShelves[0].peer, 'vinylpeer')
    assert.equal(stateB.albumArt['serj tankian::x games after party'].url, 'https://is1-ssl.mzstatic.com/image/thumb/xgames/600x600bb.jpg')

    // Device B deletes the followed channel; Device A must converge to deleted (tombstone, no resurrection).
    await nodeB.accountDelete(`source:${chKey}`)
    await waitFor(async () => {
      const st = await nodeA.accountState()
      return st.sources.length === 0
    }, { label: 'Device A converges on tombstone delete from Device B' })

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
    phoneA.sealPending({ type: 'watchProgress', key: 'imdb:tt0816692', id: 'imdb:tt0816692', positionMs: 900_000, durationMs: 10_140_000 })
    phoneA.unlockVault({ passphrase: 'phone-a-passphrase' })

    // Wait for Phone A to flush sealed delta and mirror ciphertext onto the locked Relay.
    await waitFor(async () => {
      const st = await relay.accountSyncStatus()
      return st.recordCount >= 1
    }, { label: 'Blind-mirror relay receives encrypted record from Phone A' })

    // Verify Relay disk holds ZERO plaintext of the movie id!
    assert.equal(scanDirContains(join(dirRelay, 'account-store'), 'tt0816692'), null)

    // Phone A goes completely offline!
    await phoneA.close()
    phoneA = null

    // Phone B boots later and connects ONLY to the locked blind-mirror Relay.
    phoneB = await createNode({ storage: dirB, mnemonic: PHRASE_A, join: true, bootstrap: dht.bootstrap })
    await phoneB.connectPeer(relay.peerKey)

    const syncedOnB = await waitFor(async () => {
      const st = await phoneB.accountState()
      return st.watchHistory['imdb:tt0816692']?.positionMs === 900_000 ? st : null
    }, { label: 'Phone B syncs watch progress from locked blind-mirror relay while Phone A is offline' })
    assert.equal(syncedOnB.watchHistory['imdb:tt0816692'].positionMs, 900_000)

    // Exercise owner-guarded /v1/account/* HTTP endpoints on Phone B.
    srv = createApi({ node: phoneB, apiToken: 'acc-tok' })
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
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
    if (srv) await new Promise(resolve => srv.close(() => resolve()))
    await Promise.allSettled([phoneA?.close(), phoneB?.close(), relay?.close(), dht.close()])
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirRelay, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
  }
})

test('worklet mode opens account-store with low-memory RocksDB options', async () => {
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
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-b4-'))
  let node = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, bootstrap: [] })
    node.setupVault({ passphrase: 'flush-race-passphrase', iterations: 10_000 })
    node.lockVault()

    node.sealPending({ type: 'watchProgress', key: 'imdb:tt1111111', id: 'imdb:tt1111111', positionMs: 11_000, durationMs: 100_000 })
    node.sealPending({ type: 'watchProgress', key: 'imdb:tt2222222', id: 'imdb:tt2222222', positionMs: 22_000, durationMs: 200_000 })
    assert.equal(node.vaultStatus().pendingCount, 2)

    // Unlock and immediately lock synchronously before the async account flush can run.
    node.unlockVault({ passphrase: 'flush-race-passphrase' })
    node.lockVault()
    await new Promise(r => setTimeout(r, 150))
    assert.equal(node.vaultStatus().pendingCount, 2, 'sealed-pending records must survive an interrupted unlock')

    // Unlock cleanly and let flushPending converge both records and clear sealed-pending.
    node.unlockVault({ passphrase: 'flush-race-passphrase' })
    const st = await waitFor(async () => {
      if (node.vaultStatus().pendingCount !== 0) return null
      const acc = await node.accountState()
      return acc.watchHistory['imdb:tt1111111'] && acc.watchHistory['imdb:tt2222222'] ? acc : null
    }, { label: 'second unlock flushes both sealed records and clears pendingCount' })
    assert.equal(st.watchHistory['imdb:tt1111111'].positionMs, 11_000)
    assert.equal(st.watchHistory['imdb:tt2222222'].positionMs, 22_000)
  } finally {
    await node?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug 5: suspend() releases account-store RocksDB lock even without vault, resume() restores it, and close() clears timers', async () => {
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

test('Bug 14: privateRouting syncs Account Autobee and short-code PT-... pairing over 2-hop guards without connectPeer', { timeout: 120_000 }, async () => {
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
    nodeA = await createNode({ storage: dirA, mnemonic: PHRASE_A, bootstrap: testnet.bootstrap, privateRouting: true })
    nodeB = await createNode({ storage: dirB, mnemonic: PHRASE_A, join: true, bootstrap: testnet.bootstrap, privateRouting: true })

    await nodeA.accountPut('shelf:privatePeer', { peer: 'privatePeer', visitedAt: 7777 })
    const synced = await waitFor(async () => {
      const st = await nodeB.accountState()
      return st.visitedShelves.some(s => s.peer === 'privatePeer') ? st : null
    }, { timeoutMs: 45_000, label: 'Account Autobee syncs over 2-hop guards without connectPeer' })
    assert.equal(synced.visitedShelves[0].visitedAt, 7777)
    assert.equal(nodeB.status().routes.public.rxBytes, 0)
    assert.equal(nodeB.swarm.dht.privateRouting.exposureReport().directDestinationSends, 0)

    // Short-code PT-... pairing also discovers and completes over 2-hop guards without connectPeer.
    candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap, privateRouting: true })
    const started = nodeA.pairStart({ deviceName: 'Private Inviter' })
    const joinPromise = candidate.pairJoin({ code: started.code, deviceName: 'Private Cand', timeoutMs: 45_000, applyNow: false })
    const pending = await waitFor(() => nodeA.pairStatus().pendingRequest, { timeoutMs: 45_000, label: 'Private Inviter receives short-code request' })
    await nodeA.pairApprove(pending.requestId)
    const joined = await joinPromise
    assert.equal(joined.paired, true)
    assert.equal(joined.mnemonic, undefined)
    assert.equal(joined.masterSeed, b4a.toString(mnemonicToMasterSeed(PHRASE_A), 'hex'))
    assert.equal(candidate.status().routes.public.rxBytes, 0)
  } finally {
    await Promise.allSettled([nodeA?.close(), nodeB?.close(), candidate?.close(), ...guards.map(g => g.close()), testnet.destroy()])
    rmSync(dirA, { recursive: true, force: true })
    rmSync(dirB, { recursive: true, force: true })
    rmSync(dirCand, { recursive: true, force: true })
  }
})

test('resume() with non-empty sealed-pending and unlocked vault flushes without deadlocking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pt-acc-resume-pending-'))
  let node = null
  try {
    node = await createNode({ storage: dir, mnemonic: PHRASE_A, bootstrap: [] })
    node.setupVault({ passphrase: 'resume-pending-passphrase', iterations: 10_000 })
    node.lockVault()

    node.sealPending({ type: 'put', key: 'shelf:resumepeer', value: { peer: 'resumepeer', visitedAt: 4242 } })
    assert.equal(node.vaultStatus().pendingCount, 1)

    await node.suspend()
    node.unlockVault({ passphrase: 'resume-pending-passphrase' })

    let timer = null
    try {
      await Promise.race([
        node.resume(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('node.resume() deadlocked')), 10_000) })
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
