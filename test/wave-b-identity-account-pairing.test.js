// Wave B verification suite: Delegated Identity v2 (SLIP-0010/0021 + proof chains),
// Single-Corestore Account Autobee with protomux-wakeup capabilities, monotonic activeClock / CAS bootFrom,
// Channel Snapshots instant preview hydration, Unified Async Sealed-Box pair/v2, and Multi-Profile Store.
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import Autobee from 'autobee'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import createTestnet from 'hyperdht/testnet.js'
import b4a from 'b4a'
import { encryptAccountValue, makeAccountApply } from '../src/account-apply.js'
import {
  ACCOUNT_ENC_V2_PATH,
  ACCOUNT_GENESIS_PATH,
  ACCOUNT_WAKEUP_V2_PATH,
  EPOCH_ROOT_V2_PATH,
  PROFILE_DISCOVERY_PATH,
  ROOT_IDENTITY_PATH,
  attestData,
  attestDevice,
  createBootstrapProof,
  deriveIdentityV2,
  deriveSlip10Ed25519,
  deriveSlip21Key,
  generateDeviceKeyPair,
  masterSeedToSlipSeed,
  mnemonicToSlipSeed,
  shortenDeviceProof,
  verifyAttestedData,
  verifyDeviceProof
} from '../src/device-identity.js'
import { createNode } from '../src/index.js'
import { dryRunAccountOp } from '../src/node/dry-run.js'
import { DEFAULT_PROFILE_GC_DELAY_MS, createProfileStore } from '../src/node/profile-store.js'
import { computePairV2Sas, sealPairV2Envelope } from '../src/pair-v2-crypto.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function makeTmpDir(prefix, t) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // best-effort temp cleanup
    }
  })
  return dir
}

async function waitFor(fn, timeoutMs = 20_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await fn()
    if (last) return last
    await sleep(intervalMs)
  }
  return last
}

async function waitPeerConnected(a, b, timeoutMs = 15_000) {
  return waitFor(() => {
    const hasB = [...a.peerConnections()].some(
      (c) =>
        !c.destroyed && c.remotePublicKey && b4a.toString(c.remotePublicKey, 'hex') === b.peerKey
    )
    const hasA = [...b.peerConnections()].some(
      (c) =>
        !c.destroyed && c.remotePublicKey && b4a.toString(c.remotePublicKey, 'hex') === a.peerKey
    )
    return hasA && hasB
  }, timeoutMs)
}

test('1. SLIP-0010 / SLIP-0021 determinism, proof chains, revocation, cycles, shortening, attestation, and golden vectors', () => {
  const vectors = JSON.parse(readFileSync('spec/wave-b-vectors.json', 'utf8'))

  // Cross-verify PBKDF2-HMAC-SHA512 against Node crypto
  const mSeed = mnemonicToSlipSeed(vectors.fromMnemonic.mnemonic)
  assert.equal(
    b4a.toString(mSeed, 'hex'),
    crypto.pbkdf2Sync(vectors.fromMnemonic.mnemonic, 'mnemonic', 2048, 64, 'sha512').toString('hex')
  )
  assert.equal(b4a.toString(mSeed, 'hex'), vectors.fromMnemonic.slipSeedHex)

  const idM = deriveIdentityV2(vectors.fromMnemonic.mnemonic)
  assert.equal(idM.rootPublicKey, vectors.fromMnemonic.rootPublicKey)
  assert.equal(idM.profileDiscoveryPublicKey, vectors.fromMnemonic.profileDiscoveryPublicKey)
  assert.equal(idM.accountV2Key, vectors.fromMnemonic.accountV2Key)
  assert.equal(
    b4a.toString(idM.accountEncryptionKey, 'hex'),
    vectors.fromMnemonic.accountEncryptionKeyHex
  )
  assert.equal(
    b4a.toString(idM.accountWakeupCapability, 'hex'),
    vectors.fromMnemonic.accountWakeupCapabilityHex
  )
  assert.equal(b4a.toString(idM.epochRootKey, 'hex'), vectors.fromMnemonic.epochRootKeyHex)

  // Verify masterSeed32 -> SLIP-0010/0021 vectors
  const msSlip = masterSeedToSlipSeed(vectors.fromMasterSeed32.masterSeed32Hex)
  assert.equal(b4a.toString(msSlip, 'hex'), vectors.fromMasterSeed32.slipSeedHex)
  const idS = deriveIdentityV2(vectors.fromMasterSeed32.masterSeed32Hex)
  assert.equal(idS.rootPublicKey, vectors.fromMasterSeed32.rootPublicKey)
  assert.equal(idS.accountV2Key, vectors.fromMasterSeed32.accountV2Key)
  assert.equal(
    b4a.toString(deriveSlip10Ed25519(msSlip, ROOT_IDENTITY_PATH).publicKey, 'hex'),
    vectors.fromMasterSeed32.rootPublicKey
  )
  assert.equal(
    b4a.toString(deriveSlip10Ed25519(msSlip, PROFILE_DISCOVERY_PATH).publicKey, 'hex'),
    vectors.fromMasterSeed32.profileDiscoveryPublicKey
  )
  assert.equal(
    b4a.toString(deriveSlip10Ed25519(msSlip, ACCOUNT_GENESIS_PATH).publicKey, 'hex'),
    vectors.fromMasterSeed32.accountV2PublicKey
  )
  assert.equal(
    b4a.toString(deriveSlip21Key(msSlip, ACCOUNT_ENC_V2_PATH), 'hex'),
    vectors.fromMasterSeed32.accountEncryptionKeyHex
  )
  assert.equal(
    b4a.toString(deriveSlip21Key(msSlip, ACCOUNT_WAKEUP_V2_PATH), 'hex'),
    vectors.fromMasterSeed32.accountWakeupCapabilityHex
  )
  assert.equal(
    b4a.toString(deriveSlip21Key(msSlip, EPOCH_ROOT_V2_PATH), 'hex'),
    vectors.fromMasterSeed32.epochRootKeyHex
  )

  // Proof chains + shortening + attestation
  const devA = generateDeviceKeyPair(b4a.from(vectors.proofChain.deviceA.seedHex, 'hex'))
  const devB = generateDeviceKeyPair(b4a.from(vectors.proofChain.deviceB.seedHex, 'hex'))
  const devC = generateDeviceKeyPair(b4a.from(vectors.proofChain.deviceC.seedHex, 'hex'))
  assert.equal(devA.publicKeyHex, vectors.proofChain.deviceA.publicKeyHex)
  assert.equal(devB.publicKeyHex, vectors.proofChain.deviceB.publicKeyHex)
  assert.equal(devC.publicKeyHex, vectors.proofChain.deviceC.publicKeyHex)

  const p1 = createBootstrapProof(idS.rootKeyPair, devA.publicKeyHex, 1700000000000)
  const p2 = attestDevice(p1, devA.secretKey, devB.publicKeyHex, 1700000001000)
  const p3 = attestDevice(p2, devB.secretKey, devC.publicKeyHex, 1700000002000)
  assert.deepEqual(p1, vectors.proofChain.bootstrapProof)
  assert.deepEqual(p2, vectors.proofChain.delegatedProof2Hop)
  assert.deepEqual(p3, vectors.proofChain.delegatedProof3Hop)

  assert.equal(verifyDeviceProof(p3, { expectedRoot: idS.rootPublicKey }), true)
  assert.equal(verifyDeviceProof(p3, { expectedRoot: 'ff'.repeat(32) }), false)
  // Revoking intermediate device B invalidates C's 3-hop chain
  assert.equal(
    verifyDeviceProof(p3, { expectedRoot: idS.rootPublicKey, revokedDevices: [devB.publicKeyHex] }),
    false
  )
  // Cycle rejection: cannot delegate back to A (already in chain) or root
  assert.throws(() => attestDevice(p2, devB.secretKey, devA.publicKeyHex), /Duplicate subject/)
  assert.throws(() => attestDevice(p2, devB.secretKey, idS.rootPublicKey), /root identity/)

  // Chain shortening: A (len 1) shortens C (len 3) -> len 2; B (len 2) cannot shorten C (len 3) because 2+1 >= 3
  const shortened = shortenDeviceProof(p1, devA.secretKey, p3, 1700000003000)
  assert.deepEqual(shortened, vectors.proofChain.shortenedProof)
  assert.equal(shortened.links.length, 2)
  assert.equal(
    verifyDeviceProof(shortened, {
      expectedRoot: idS.rootPublicKey,
      revokedDevices: [devB.publicKeyHex]
    }),
    true,
    'shortened proof bypasses revoked intermediate B'
  )
  assert.equal(shortenDeviceProof(p2, devB.secretKey, p3), null)

  // Data attestation
  const sig = attestData(
    devB.secretKey,
    vectors.proofChain.dataAttestation.domain,
    b4a.from(vectors.proofChain.dataAttestation.payloadUtf8)
  )
  assert.equal(sig, vectors.proofChain.dataAttestation.sigHex)
  assert.equal(
    verifyAttestedData(
      p2,
      vectors.proofChain.dataAttestation.domain,
      b4a.from(vectors.proofChain.dataAttestation.payloadUtf8),
      sig,
      { expectedRoot: idS.rootPublicKey }
    ),
    true
  )
  assert.equal(
    verifyAttestedData(
      p2,
      'wrong-domain',
      b4a.from(vectors.proofChain.dataAttestation.payloadUtf8),
      sig,
      { expectedRoot: idS.rootPublicKey }
    ),
    false
  )

  idM.zeroize()
  idS.zeroize()
  devA.zeroize()
  devB.zeroize()
  devC.zeroize()
})

test(
  '2. Single-Corestore Account Autobee: no account-store/ dir, syncs via protomux-wakeup capability, blocks wrong capability',
  { timeout: 60_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    t.after(() => testnet.destroy())

    const seedHex = 'a1'.repeat(32)
    const idV2 = deriveIdentityV2(seedHex)
    t.after(() => idV2.zeroize())

    const dirA = makeTmpDir('pt-wb-acc-a-', t)
    const dirB = makeTmpDir('pt-wb-acc-b-', t)
    const dirBad = makeTmpDir('pt-wb-acc-bad-', t)

    const nodeA = await createNode({
      storage: dirA,
      masterSeed: seedHex,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    const nodeB = await createNode({
      storage: dirB,
      masterSeed: seedHex,
      join: true,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    // Third node knows the exact accountKey, but has the WRONG wakeup capability!
    const nodeBad = await createNode({
      storage: dirBad,
      blindMirrorAccount: true,
      accountKey: idV2.accountV2Key,
      accountWakeupCapability: b4a.alloc(32, 0xee),
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    t.after(async () => {
      await Promise.all([
        nodeA.close().catch(() => {}),
        nodeB.close().catch(() => {}),
        nodeBad.close().catch(() => {})
      ])
    })

    // ZERO account-store directory on disk — everything lives in the single main corestore!
    assert.equal(existsSync(join(dirA, 'account-store')), false)
    assert.equal(existsSync(join(dirB, 'account-store')), false)
    assert.equal(existsSync(join(dirBad, 'account-store')), false)

    await nodeA.accountPut('watch:imdb:tt0133093', {
      id: 'imdb:tt0133093',
      positionMs: 42_000,
      durationMs: 120_000
    })

    // Connect A <-> B (matching capability) AND A <-> Bad (wrong capability)
    nodeB.joinPeer(nodeA.peerKey)
    nodeBad.joinPeer(nodeA.peerKey)
    assert.ok(await waitPeerConnected(nodeA, nodeB), 'A and B connected')
    assert.ok(await waitPeerConnected(nodeA, nodeBad), 'A and Bad connected')

    // B syncs the record via protomux-wakeup capability handshake
    const syncedOnB = await waitFor(async () => {
      const rec = await nodeB.accountGet('watch:imdb:tt0133093').catch(() => null)
      return rec?.value?.positionMs === 42_000 ? rec : null
    }, 15_000)
    assert.ok(syncedOnB, 'nodeB synced Account Autobee via protomux-wakeup capability')

    const stA = await nodeA.accountSyncStatus()
    const stB = await nodeB.accountSyncStatus()
    const stBad = await nodeBad.accountSyncStatus()
    assert.equal(stA.authenticatedPeers, 1, 'nodeA authenticated ONLY nodeB, NOT nodeBad')
    assert.equal(stB.authenticatedPeers, 1)
    assert.equal(
      stBad.authenticatedPeers,
      0,
      'wrong capability peer must have 0 authenticated peers'
    )
    assert.equal(stBad.recordCount, 0, 'wrong capability peer must sync 0 Account Autobee records')
  }
)

test('3. Monotonic activeClock beats skewed wall-clock ts and CAS bootFrom rejects stale concurrent transitions', async (t) => {
  const dir = makeTmpDir('pt-wb-clock-', t)
  const store = new Corestore(new CoreStorage(join(dir, 'corestore')))
  await store.ready()
  const v2 = deriveIdentityV2('b2'.repeat(32))
  let accHex = ''
  const bee = new Autobee(store.namespace('account:test'), null, {
    keyPair: v2.accountV2KeyPair,
    apply: makeAccountApply(() => accHex),
    optimistic: true
  })
  await bee.ready()
  accHex = b4a.toString(bee.key, 'hex')
  t.after(async () => {
    v2.zeroize()
    await bee.close().catch(() => {})
    await store.close().catch(() => {})
  })

  await bee.append(b4a.from(JSON.stringify({ type: 'init', owner: v2.rootPublicKey })))
  await bee.updated()
  const writerHex = b4a.toString(bee.local.key, 'hex')

  // Write at clock=5 with VERY OLD wall-clock ts=1000
  const opClock5 = encryptAccountValue(v2.accountEncryptionKey, accHex, {
    logicalKey: 'watch:imdb:tt1111111',
    value: { positionMs: 55_000 },
    rev: 1,
    ts: 1_000,
    clock: 5,
    bootFrom: 0
  })
  assert.deepEqual(await dryRunAccountOp(bee, opClock5, writerHex), { ok: true, changed: true })
  await bee.append(b4a.from(JSON.stringify(opClock5)))
  await bee.updated()

  const activeClockNode = await bee.view.get(b4a.from('meta/activeClock'))
  assert.equal(b4a.toString(activeClockNode.value), '5')

  // Lower clock=4 with HUGE future wall-clock ts=9_999_999_999_999 MUST be rejected!
  const opSkewedFuture = encryptAccountValue(v2.accountEncryptionKey, accHex, {
    logicalKey: 'watch:imdb:tt1111111',
    value: { positionMs: 1_000 },
    rev: 99,
    ts: 9_999_999_999_999,
    clock: 4
  })
  assert.deepEqual(await dryRunAccountOp(bee, opSkewedFuture, writerHex), {
    ok: false,
    reason: 'stale_clock'
  })

  // CAS bootFrom mismatch (expects curClock=3, actual is 5) MUST be rejected!
  const opBadCas = encryptAccountValue(v2.accountEncryptionKey, accHex, {
    logicalKey: 'watch:imdb:tt1111111',
    value: { positionMs: 66_000 },
    rev: 2,
    ts: 500,
    clock: 6,
    bootFrom: 3
  })
  assert.deepEqual(await dryRunAccountOp(bee, opBadCas, writerHex), {
    ok: false,
    reason: 'cas_mismatch'
  })
  // Even if forcefully appended to oplog, apply() ignores it!
  await bee.append(b4a.from(JSON.stringify(opBadCas)))
  await bee.updated()
  assert.equal(b4a.toString((await bee.view.get(b4a.from('meta/activeClock'))).value), '5')

  // Matching CAS bootFrom=5 -> clock=6 succeeds even with ts=1!
  const opGoodCas = encryptAccountValue(v2.accountEncryptionKey, accHex, {
    logicalKey: 'watch:imdb:tt1111111',
    value: { positionMs: 77_000 },
    rev: 2,
    ts: 1,
    clock: 6,
    bootFrom: 5
  })
  assert.deepEqual(await dryRunAccountOp(bee, opGoodCas, writerHex), { ok: true, changed: true })
  await bee.append(b4a.from(JSON.stringify(opGoodCas)))
  await bee.updated()
  assert.equal(b4a.toString((await bee.view.get(b4a.from('meta/activeClock'))).value), '6')
})

test(
  '4. Channel snapshots strip metadata (<=256 title, <=16 items, zero binary/art) and hydrate new device before channel sync',
  { timeout: 60_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    t.after(() => testnet.destroy())

    const seedHex = 'c3'.repeat(32)
    const dirA = makeTmpDir('pt-wb-snap-a-', t)
    const dirB = makeTmpDir('pt-wb-snap-b-', t)
    const fakeFollowedChannel = 'd4'.repeat(32)

    const nodeA = await createNode({
      storage: dirA,
      masterSeed: seedHex,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    const nodeB = await createNode({
      storage: dirB,
      masterSeed: seedHex,
      join: true,
      sources: [{ key: fakeFollowedChannel, kind: 'channel' }],
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    t.after(async () => {
      await Promise.all([nodeA.close().catch(() => {}), nodeB.close().catch(() => {})])
    })

    const longTitle = 'T'.repeat(400)
    const twentyItems = Array.from({ length: 20 }, (_, i) => ({
      id: `imdb:tt00000${String(i).padStart(2, '0')}`,
      title: `Movie ${i} ${'X'.repeat(300)}`,
      year: 2020 + (i % 5),
      kind: 'movie',
      duration: 5400 + i,
      blobs: 'e5'.repeat(32),
      posterBase64: 'SHOULD_BE_STRIPPED_BINARY_ART',
      rawBytes: '00112233'
    }))

    await nodeA.putChannelSnapshot(fakeFollowedChannel, {
      title: longTitle,
      count: 142,
      latest: twentyItems
    })

    nodeB.joinPeer(nodeA.peerKey)
    assert.ok(await waitPeerConnected(nodeA, nodeB), 'A and B connected')

    // B receives stripped snapshot via Account Autobee
    const snapsOnB = await waitFor(async () => {
      const list = await nodeB.listChannelSnapshots().catch(() => [])
      return list.length > 0 ? list : null
    }, 15_000)
    assert.ok(snapsOnB, 'nodeB synced channel snapshot via Account Autobee')
    const snap = snapsOnB[0]
    assert.equal(snap.key, fakeFollowedChannel)
    assert.equal(snap.title.length, 256, 'snapshot title clamped to <= 256 chars')
    assert.equal(snap.count, 142)
    assert.equal(snap.latest.length, 16, 'snapshot latest capped at <= 16 items')
    assert.equal(snap.latest[0].title.length, 256)
    assert.equal(snap.latest[0].posterBase64, undefined, 'binary/art stripped')
    assert.equal(snap.latest[0].rawBytes, undefined, 'extra fields stripped')

    // Immediately hydrates sources & catalog previews on B even though fakeFollowedChannel has NEVER synced!
    const hydratedSource = await waitFor(() => {
      const src = nodeB.listSources().find((s) => s.key === fakeFollowedChannel)
      return src?.preview ? src : null
    }, 5_000)
    assert.ok(hydratedSource, 'listSources shows snapshot preview before channel sync')
    assert.equal(hydratedSource.hydrated, false)
    assert.equal(hydratedSource.snapshotCount, 142)

    const previews = await nodeB.search(null, { source: fakeFollowedChannel })
    assert.equal(previews.length, 16, 'catalog search renders 16 instant snapshot previews')
    assert.equal(previews[0].preview, true)
    assert.equal(previews[0].id, 'imdb:tt0000000')
  }
)

test(
  '5a. Unified pair/v2 (direct + candidate): delegated proof without masterSeed, Account + Channel writes, chain shortening, and revocation auto-logout',
  { timeout: 90_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    t.after(() => testnet.destroy())

    const seedHex = '5a'.repeat(32)
    const dirA = makeTmpDir('pt-wb-pair-a-', t)
    const dirB = makeTmpDir('pt-wb-pair-b-', t)
    const dirC = makeTmpDir('pt-wb-pair-c-', t)

    const nodeA = await createNode({
      storage: dirA,
      masterSeed: seedHex,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    const idA = await nodeA.identity()
    // Open B targeting A's channel so B can immediately write to Channel Autobee after pairing
    const nodeB = await createNode({
      storage: dirB,
      tracker: idA.channel,
      join: true,
      guest: true,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    const nodeC = await createNode({
      storage: dirC,
      guest: true,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    t.after(async () => {
      await Promise.all([
        nodeA.close().catch(() => {}),
        nodeB.close().catch(() => {}),
        nodeC.close().catch(() => {})
      ])
    })

    // Confirm sealPairV2Envelope strictly refuses masterSeed
    const tmpDev = generateDeviceKeyPair()
    assert.throws(
      () => sealPairV2Envelope({ v: 2, masterSeed: seedHex }, tmpDev.sealPublicKey),
      /masterSeed/
    )
    tmpDev.zeroize()

    // Seed a local relay media blob on B BEFORE pairing so we can prove revocation auto-logout NEVER touches media blobs!
    const mediaCoreB = nodeB.store.get({ name: 'relay-media-preserved' })
    await mediaCoreB.ready()
    await mediaCoreB.append(b4a.from('precious-relay-media-block'))

    // Register Device A's identity (length 1 bootstrap proof)
    await nodeA.registerDeviceIdentity({ name: 'Phone A' })

    // Direct inviter -> joiner pair/v2
    const started = nodeA.pairStart({ deviceName: 'Phone A' })
    assert.equal(started.active, true)
    assert.equal(started.mode, 'inviter')
    assert.match(started.uri, /^peartube:\/\/pair\//)

    nodeB.joinPeer(nodeA.peerKey)
    assert.ok(await waitPeerConnected(nodeA, nodeB), 'A and B connected')

    const joinPromise = nodeB.pairJoin({ uri: started.uri, deviceName: 'Tablet B' })
    const pending = await waitFor(() => nodeA.pairStatus().pendingRequest, 15_000)
    assert.ok(pending, 'A received pair/v2 pending request')
    assert.match(pending.sasCode, /^\d{6}$/, '6-digit BLAKE2b SAS code')

    const joinStatus = nodeB.pairStatus().joining
    assert.equal(
      joinStatus.sasCode,
      pending.sasCode,
      'joiner and inviter derive identical 6-digit SAS'
    )

    const approved = await nodeA.pairApprove(pending.requestId)
    assert.equal(approved.approved, true)

    const joinRes = await joinPromise
    assert.equal(joinRes.paired, true)
    assert.equal(joinRes.sasCode, pending.sasCode)
    assert.equal(joinRes.masterSeed, undefined, 'pair/v2 NEVER returns or transfers masterSeed')

    // Verify B's identity.json on disk contains ZERO masterSeed!
    const bIdDisk = JSON.parse(readFileSync(join(dirB, 'identity.json'), 'utf8'))
    assert.equal(bIdDisk.masterSeed || '', '', 'delegated device never persists masterSeed')
    assert.equal(bIdDisk.delegated?.v, 2)
    assert.equal(bIdDisk.delegated?.deviceProof?.links?.length, 2, 'B holds 2-hop delegated proof')

    // B registers its own device identity & writes to Account Autobee WITHOUT masterSeed!
    await waitFor(async () => (await nodeB.accountSyncStatus()).authenticatedPeers >= 1, 15_000)
    await nodeB.registerDeviceIdentity({ name: 'Tablet B' })
    await nodeB.accountPut('watch:imdb:tt9999999', {
      id: 'imdb:tt9999999',
      positionMs: 12_345,
      durationMs: 90_000
    })

    const fromBOnA = await waitFor(async () => {
      const r = await nodeA.accountGet('watch:imdb:tt9999999').catch(() => null)
      return r?.value?.positionMs === 12_345 ? r : null
    }, 15_000)
    assert.ok(fromBOnA, 'A synced account write made by delegated device B without masterSeed')

    // B ALSO writes to Channel Autobee WITHOUT masterSeed (delegated channel-claim)!
    await nodeB.append({
      type: 'source',
      sourceKey: 'f6'.repeat(32),
      kind: 'channel',
      title: 'Published By Delegated B'
    })
    const pubSourcesOnA = await waitFor(async () => {
      const list = await nodeA.publishedSources().catch(() => [])
      return list.find((s) => s.key === 'f6'.repeat(32))
    }, 15_000)
    assert.ok(
      pubSourcesOnA,
      'A accepted Channel Autobee write from delegated device B without masterSeed'
    )

    // Candidate mode (C hosts QR -> B delegates to C producing 3-hop chain -> A auto-shortens C to 2-hop!)
    const candStarted = nodeC.pairStart({ mode: 'candidate', deviceName: 'TV C' })
    assert.equal(candStarted.mode, 'candidate')
    assert.match(candStarted.qrPayload, /^peartube:\/\/pair\/.*\?m=c&pk=/)

    nodeB.joinPeer(nodeC.peerKey)
    assert.ok(await waitPeerConnected(nodeB, nodeC), 'B and C connected')

    const acceptRes = await nodeB.pairAccept({ uri: candStarted.qrPayload, phoneName: 'Tablet B' })
    assert.match(acceptRes.sasCode, /^\d{6}$/)
    assert.equal(
      nodeC.pairStatus().sasCode,
      acceptRes.sasCode,
      'candidate mode 6-digit SAS matches'
    )

    const candApproved = await nodeB.pairApprove(acceptRes.requestId)
    assert.equal(candApproved.linked, true)

    const cIdDisk = JSON.parse(readFileSync(join(dirC, 'identity.json'), 'utf8'))
    assert.equal(cIdDisk.masterSeed || '', '', 'C has zero masterSeed')
    assert.equal(
      cIdDisk.delegated?.deviceProof?.links?.length,
      3,
      'C starts with 3-hop chain Root->A->B->C'
    )

    // C connects to A & registers its 3-hop identity -> A (length 1) automatically shortens C's proof to length 2!
    nodeC.joinPeer(nodeA.peerKey)
    assert.ok(await waitPeerConnected(nodeA, nodeC), 'A and C connected')
    await waitFor(async () => (await nodeC.accountSyncStatus()).authenticatedPeers >= 1, 15_000)
    await nodeC.registerDeviceIdentity({ name: 'TV C' })

    const shortenedOnC = await waitFor(async () => {
      const list = await nodeC.listDeviceIdentities().catch(() => [])
      const rec = list.find(
        (d) => d.devicePublicKey === cIdDisk.delegated.deviceProof.devicePublicKey
      )
      return rec?.proof?.links?.length === 2 ? rec : null
    }, 20_000)
    assert.ok(shortenedOnC, 'A automatically shortened C 3-hop proof to 2-hop in Account Autobee')

    // Revoke B via device-identity isActive = false -> B fires onDeviceRevoked & auto-logouts delegated creds!
    let revokedEvent = null
    nodeB.onDeviceRevoked((ev) => {
      revokedEvent = ev
    })
    await nodeA.revokeDeviceIdentity(joinRes.devicePublicKey)

    const fired = await waitFor(() => revokedEvent, 15_000)
    assert.ok(fired, 'B observed isActive=false and fired onDeviceRevoked')
    assert.equal(fired.devicePublicKey, joinRes.devicePublicKey)

    const bIdAfterRevoke = JSON.parse(readFileSync(join(dirB, 'identity.json'), 'utf8'))
    assert.equal(bIdAfterRevoke.delegated || null, null, 'B auto-logged-out delegated credentials')
    assert.equal(
      (await nodeB.accountSyncStatus()).open,
      false,
      'B closed Account Autobee on auto-logout'
    )

    // CRITICAL: B's pre-existing relay media blob in corestore MUST stay 100% intact!
    const preservedBlock = await mediaCoreB.get(0)
    assert.equal(
      b4a.toString(preservedBlock),
      'precious-relay-media-block',
      'revocation auto-logout NEVER touches corestore media blobs'
    )
    await mediaCoreB.close()
  }
)

test(
  '5b. Unified pair/v2 async mailbox: inviter closes right after pairApprove, joiner completes asynchronously from mirror',
  { timeout: 60_000 },
  async (t) => {
    const testnet = await createTestnet(3)
    t.after(() => testnet.destroy())

    const dirInviter = makeTmpDir('pt-wb-mb-inv-', t)
    const dirMirror = makeTmpDir('pt-wb-mb-mir-', t)
    const dirJoiner = makeTmpDir('pt-wb-mb-join-', t)

    const inviter = await createNode({
      storage: dirInviter,
      masterSeed: '7b'.repeat(32),
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    const mirror = await createNode({
      storage: dirMirror,
      guest: true,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    const joiner = await createNode({
      storage: dirJoiner,
      guest: true,
      bootstrap: testnet.bootstrap,
      streamServer: false
    })
    t.after(async () => {
      await Promise.all([
        inviter.close().catch(() => {}),
        mirror.close().catch(() => {}),
        joiner.close().catch(() => {})
      ])
    })

    // Inviter starts pairing session
    const started = inviter.pairStart({ deviceName: 'Inviter Laptop' })
    const mailboxKeyBuf = b4a.from(started.mailboxKey, 'hex')

    // Mirror opens read-only mailbox core, announces it as a blind mirror, and connects to Inviter
    const mirrorCore = mirror.store.get({ key: mailboxKeyBuf })
    await mirrorCore.ready()
    const mirrorTopic = mirror.swarm.join(mirrorCore.discoveryKey, { server: true, client: true })
    await mirrorTopic.flushed()
    mirror.joinPeer(inviter.peerKey)
    assert.ok(await waitPeerConnected(inviter, mirror), 'inviter and mirror connected')

    // Joiner connects to Inviter, initiates pairJoin (SAS matches)
    joiner.joinPeer(inviter.peerKey)
    assert.ok(await waitPeerConnected(inviter, joiner), 'inviter and joiner connected')

    const joinPromise = joiner.pairJoin({ uri: started.uri, deviceName: 'Async Joiner' })
    const pending = await waitFor(() => inviter.pairStatus().pendingRequest, 15_000)
    assert.ok(pending)

    // Verify SAS determinism helper matches
    const invPubBuf = b4a.from(inviter.peerKey, 'hex')
    const joinPubBuf = b4a.from(joiner.peerKey, 'hex')
    assert.equal(computePairV2Sas(b4a.alloc(32, 1), invPubBuf, joinPubBuf).length, 6)

    // Inviter approves with deliverDirect: false (writes ONLY to async mailbox Hypercore!)
    const approved = await inviter.pairApprove(pending.requestId, { deliverDirect: false })
    assert.equal(approved.approved, true)

    // Wait for Mirror to replicate block 0 of the mailbox Hypercore from Inviter
    const mirroredBlock = await mirrorCore.get(0, { timeout: 15_000 })
    assert.ok(mirroredBlock, 'mirror replicated sealed mailbox block')
    const mirroredJson = JSON.parse(b4a.toString(mirroredBlock))
    assert.equal(mirroredJson.v, 2)
    assert.equal(mirroredJson.masterSeed, undefined, 'mirror sees ZERO masterSeed')
    assert.equal(typeof mirroredJson.sealed, 'string', 'mirror sees ONLY opaque sealed ciphertext')

    // NOW CLOSE INVITER COMPLETELY BEFORE JOINER CONNECTS TO MIRROR!
    await inviter.close()

    // Connect Joiner to Mirror -> Joiner reads sealed mailbox block 0 asynchronously & completes pairing!
    joiner.joinPeer(mirror.peerKey)
    assert.ok(
      await waitPeerConnected(joiner, mirror),
      'joiner connected to mirror after inviter closed'
    )

    const joinRes = await joinPromise
    assert.equal(joinRes.paired, true)
    assert.equal(joinRes.sasCode, pending.sasCode)
    assert.equal(joinRes.masterSeed, undefined)
    assert.equal(joinRes.mailboxKey, started.mailboxKey)
    await mirrorCore.close()
  }
)

test('6. Multi-profile store preserves legacy relay corestore & media blobs, supports profile creation, switching, 30-day GC sweep, and selfDestructProfile', async (t) => {
  const rootDir = makeTmpDir('pt-wb-profiles-', t)

  // 1. Pre-populate a legacy relay storage (<rootDir>/corestore/) with a real published media blob!
  const legacyNode = await createNode({
    storage: rootDir,
    masterSeed: '9e'.repeat(32),
    streamServer: false
  })
  const mediaBytes = b4a.from('legacy-relay-video-payload-bytes-intact-12345')
  const published = await legacyNode.publish(
    { id: 'imdb:tt2026001', title: 'Legacy Relay Film' },
    Readable.from([mediaBytes])
  )
  await legacyNode.close()
  assert.equal(existsSync(join(rootDir, 'corestore')), true)
  assert.equal(existsSync(join(rootDir, 'profiles.json')), false)

  // 2. Initialize profile store on top of existing legacy storage
  const ps = createProfileStore(rootDir)
  const def = ps.activeProfile()
  assert.equal(def.id, 'default')
  assert.equal(def.dir, '.', 'legacy corestore preserved in place with dir "."')
  assert.equal(ps.resolveStorageDir('default'), ps.rootDir)
  assert.equal(existsSync(join(rootDir, 'corestore')), true)

  // Reopen default profile and prove pre-existing media block & announce are 100% readable!
  const reopened = await createNode({
    storage: ps.resolveStorageDir(),
    streamServer: false
  })
  t.after(() => reopened.close().catch(() => {}))
  const found = await reopened.search('imdb:tt2026001')
  assert.equal(found.length, 1, 'legacy channel announce intact')
  assert.equal(found[0].title, 'Legacy Relay Film')
  const blobCore = await reopened.blobCore(published.blobs)
  const block0 = await blobCore.get(published.blob.blockOffset)
  assert.ok(b4a.equals(block0, mediaBytes), 'legacy relay media blob bytes 100% intact')
  await reopened.close()

  // 3. Create & switch profiles
  const work = ps.createProfile({ id: 'work', label: 'Work Profile' })
  const temp = ps.createProfile({ id: 'temp', label: 'Temp Profile' })
  assert.equal(work.dir, 'profiles/work')
  assert.equal(temp.dir, 'profiles/temp')
  assert.equal(existsSync(ps.resolveStorageDir('work')), true)
  assert.equal(ps.listProfiles().length, 3)

  ps.switchProfile('work')
  assert.equal(ps.activeProfile().id, 'work')

  // 4. Delayed 30-day GC sweep
  const now = Date.now()
  const marked = ps.markProfileForGc('temp', DEFAULT_PROFILE_GC_DELAY_MS)
  assert.ok(marked.gcAt >= now + DEFAULT_PROFILE_GC_DELAY_MS - 1_000)
  assert.throws(() => ps.switchProfile('temp'), /marked for deletion/)
  assert.deepEqual(ps.sweepExpiredProfiles(now + 10 * 86_400_000), { swept: [] })
  assert.equal(existsSync(ps.resolveStorageDir('temp')), true)

  const tempDir = ps.resolveStorageDir('temp')
  const swept = ps.sweepExpiredProfiles(marked.gcAt + 1)
  assert.deepEqual(swept, { swept: ['temp'] })
  assert.equal(existsSync(tempDir), false, 'expired profile directory deleted on sweep')

  // 5. selfDestructProfile refuses root dir '.' without allowRoot: true, destroys secondary immediately
  assert.throws(() => ps.selfDestructProfile('default'), /allowRoot/)
  const workDir = ps.resolveStorageDir('work')
  const destroyed = ps.selfDestructProfile('work')
  assert.equal(destroyed.destroyed, true)
  assert.equal(existsSync(workDir), false, 'self-destructed profile directory removed immediately')
  assert.equal(ps.activeProfile().id, 'default', 'switched back to surviving default profile')
  assert.equal(existsSync(join(rootDir, 'corestore')), true, 'root relay corestore still untouched')
})
