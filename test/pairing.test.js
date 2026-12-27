import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Duplex } from 'streamx'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import * as protocolsMod from '../spec/protocols.js'
import { openChannel } from '../src/control-channel.js'
import { deriveIdentityFromSeed, generateMnemonic, mnemonicToMasterSeed } from '../src/mnemonic.js'
import { createIdentity } from '../src/node/identity.js'
const { PAIR } = protocolsMod
let nodePairingMod = null
try {
  nodePairingMod = await import('../src/node/pairing.js')
} catch (err) {
  void err
}
const { createDevicePairing } = nodePairingMod || {}
let pairingMod = null
try {
  pairingMod = await import('../src/pairing.js')
} catch (err) {
  void err
}
const {
  computePairRequestMac,
  computePairSasCode,
  createPairInvite,
  decryptPairPayload,
  derivePairKeys,
  derivePairSessionKey,
  encryptPairPayload,
  parsePairInvite
} = pairingMod || {}
const requirePairingModules = () => {
  assert.ok(PAIR, 'PAIR protocol must be exported from spec/protocols.js')
  assert.ok(nodePairingMod, 'src/node/pairing.js must exist')
  assert.ok(pairingMod, 'src/pairing.js must exist')
}
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'

const PHRASE_OWNER =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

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
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

test('pairing primitives: URI & Crockford code roundtrip, MAC, 4-digit SAS, and payload AEAD', () => {
  requirePairingModules()
  const sid = b4a.alloc(16, 0x12)
  const sec = b4a.alloc(32, 0x34)
  const pk = 'ab'.repeat(32)
  const invite = createPairInvite({
    sessionId: sid,
    inviteSecret: sec,
    peerKey: pk,
    lanHost: '10.0.10.10',
    lanPort: 41234
  })
  assert.ok(invite.uri.startsWith('peartube://pair/'))
  assert.ok(invite.code.startsWith('PT-'))
  assert.equal(invite.uri.includes('abandon'), false)

  const fromUri = parsePairInvite(invite.uri)
  assert.ok(b4a.equals(fromUri.sessionId, sid))
  assert.ok(b4a.equals(fromUri.inviteSecret, sec))
  assert.equal(fromUri.peerKey, pk)
  assert.equal(fromUri.lanHost, '10.0.10.10')
  assert.equal(fromUri.lanPort, 41234)

  const fromCode = parsePairInvite(invite.code.toLowerCase())
  assert.ok(b4a.equals(fromCode.sessionId, sid))
  assert.ok(b4a.equals(fromCode.inviteSecret, sec))

  const keys = derivePairKeys(sec)
  const candPub = b4a.alloc(32, 0x55)
  const invPub = b4a.alloc(32, 0x66)
  const nonceC = b4a.alloc(32, 0x77)
  const mac = computePairRequestMac(keys.inviteAuthKey, {
    sessionId: sid,
    candidatePub: candPub,
    inviterPub: invPub,
    nonceC,
    deviceName: 'Pixel 9'
  })
  assert.equal(mac.byteLength, 32)
  const sas = computePairSasCode(keys.inviteAuthKey, {
    sessionId: sid,
    candidatePub: candPub,
    inviterPub: invPub,
    nonceC
  })
  assert.match(sas, /^\d{4}$/)

  const sk = derivePairSessionKey(keys.inviteEncKey, {
    sessionId: sid,
    candidatePub: candPub,
    nonceC
  })
  const { nonce, ciphertext } = encryptPairPayload(sk, { mnemonic: PHRASE_OWNER, channelKey: pk })
  assert.equal(decryptPairPayload(sk, nonce, ciphertext).mnemonic, PHRASE_OWNER)
  assert.equal(decryptPairPayload(b4a.alloc(32, 9), nonce, ciphertext), null)
})

test('Keet blind-pairing E2E: approve matches 4-digit SAS, transfers vault, denies cleanly, and exposes HTTP + QR', async () => {
  requirePairingModules()
  const testnet = await createTestnet(3)
  const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-inv-'))
  const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-cand-'))
  const dirDeny = mkdtempSync(join(tmpdir(), 'pt-pair-deny-'))
  let inviter = null
  let candidate = null
  let deniedCand = null
  let srv = null
  try {
    inviter = await createNode({
      storage: dirInv,
      mnemonic: PHRASE_OWNER,
      found: true,
      bootstrap: testnet.bootstrap
    })
    candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap })
    deniedCand = await createNode({ storage: dirDeny, bootstrap: testnet.bootstrap })

    // Pre-populate synced account state on Inviter before pairing.
    await inviter.accountPut('watch:imdb:tt0110912', {
      key: 'imdb:tt0110912',
      id: 'imdb:tt0110912',
      positionMs: 321_000,
      durationMs: 9_240_000,
      updatedAt: 5000
    })

    // Test HTTP /v1/pair/* endpoints on Inviter (including QR SVG generation & auth guard).
    srv = createApi({ node: inviter, apiToken: 'pair-tok' })
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${srv.address().port}`
    const auth = { authorization: 'Bearer pair-tok', 'content-type': 'application/json' }
    assert.equal((await fetch(`${base}/v1/pair/status`)).status, 401)

    const startRes = await (
      await fetch(`${base}/v1/pair/start`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ deviceName: 'Home Relay' })
      })
    ).json()
    assert.equal(startRes.active, true)
    assert.ok(startRes.uri.startsWith('peartube://pair/'))
    assert.ok(startRes.code.startsWith('PT-'))
    assert.ok(startRes.qrSvg.includes('<svg'))

    // 1. Deny flow first: deniedCand joins with short code -> Inviter sees pendingRequest -> Inviter denies!
    const denyJoinPromise = deniedCand.pairJoin({
      code: startRes.code,
      deviceName: 'Stranger Phone',
      timeoutMs: 15_000
    })
    const denyPending = await waitFor(() => inviter.pairStatus().pendingRequest, {
      label: 'Inviter sees denied candidate'
    })
    assert.equal(denyPending.deviceName, 'Stranger Phone')
    assert.match(denyPending.sasCode, /^\d{4}$/)
    inviter.pairDeny(denyPending.requestId)
    await assert.rejects(denyJoinPromise, /denied/i)

    // 2. Approve flow: candidate joins with URI -> both compute identical 4-digit SAS -> Inviter approves via HTTP!
    const joinPromise = candidate.pairJoin({
      uri: startRes.uri,
      deviceName: 'Pixel 9',
      timeoutMs: 20_000,
      applyNow: false
    })
    const pending = await waitFor(() => inviter.pairStatus().pendingRequest, {
      label: 'Inviter sees Pixel 9 request'
    })
    const candJoining = await waitFor(() => candidate.pairStatus().joining, {
      label: 'Candidate displays SAS code'
    })
    assert.equal(pending.deviceName, 'Pixel 9')
    assert.equal(pending.sasCode, candJoining.sasCode)

    const approveRes = await (
      await fetch(`${base}/v1/pair/approve`, {
        method: 'POST',
        headers: auth,
        body: JSON.stringify({ requestId: pending.requestId })
      })
    ).json()
    assert.equal(approveRes.approved, true)
    assert.equal(inviter.pairStatus().active, false)

    const joined = await joinPromise
    assert.equal(joined.paired, true)
    assert.equal(joined.mnemonic, undefined)
    assert.equal(joined.masterSeed, b4a.toString(mnemonicToMasterSeed(PHRASE_OWNER), 'hex'))
    assert.equal(joined.channelKey, inviter.status().channel)
    assert.equal(joined.sasCode, pending.sasCode)

    // Reopen Candidate on linked storage using received masterSeed -> immediately syncs Account Autobee!
    await candidate.close()
    candidate = await createNode({
      storage: dirCand,
      replaceAccount: true,
      masterSeed: joined.masterSeed,
      join: true,
      bootstrap: testnet.bootstrap
    })
    await candidate.connectPeer(inviter.peerKey)
    const synced = await waitFor(
      async () => {
        const st = await candidate.accountState()
        return st.watchHistory['imdb:tt0110912']?.positionMs === 321_000 ? st : null
      },
      { label: 'Paired device automatically syncs Account Autobee after pairing' }
    )
    assert.equal(synced.watchHistory['imdb:tt0110912'].positionMs, 321_000)
  } finally {
    if (srv) await new Promise((resolve) => srv.close(() => resolve()))
    await Promise.allSettled([
      inviter?.close(),
      candidate?.close(),
      deniedCand?.close(),
      testnet.destroy()
    ])
    rmSync(dirInv, { recursive: true, force: true })
    rmSync(dirCand, { recursive: true, force: true })
    rmSync(dirDeny, { recursive: true, force: true })
  }
})

test('pairing candidate previously joined to another channel omits foreign writer key, syncs, and publishes after claim', async () => {
  requirePairingModules()
  const testnet = await createTestnet(3)
  const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-rejoin-inv-'))
  const dirOther = mkdtempSync(join(tmpdir(), 'pt-pair-rejoin-other-'))
  const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-rejoin-cand-'))
  const dirLinked = mkdtempSync(join(tmpdir(), 'pt-pair-rejoin-linked-'))
  let inviter = null
  let other = null
  let candidate = null
  let linked = null
  try {
    inviter = await createNode({
      storage: dirInv,
      mnemonic: PHRASE_OWNER,
      found: true,
      bootstrap: testnet.bootstrap
    })
    other = await createNode({
      storage: dirOther,
      mnemonic: generateMnemonic(12),
      found: true,
      bootstrap: testnet.bootstrap
    })
    await inviter.publish(
      { id: 'imdb:tt0000111', title: 'Inviter Movie', file: 'movie.mp4' },
      Readable.from([b4a.from('inviter-video-bytes')])
    )

    candidate = await createNode({
      storage: dirCand,
      tracker: other.status().channel,
      join: true,
      bootstrap: testnet.bootstrap
    })
    await candidate.connectPeer(other.peerKey)
    await candidate.channel.update()
    const foreignLocalHex = b4a.toString(candidate.channel.local.key, 'hex')

    const started = inviter.pairStart({ deviceName: 'Inviter Relay' })
    const joinPromise = candidate.pairJoin({
      uri: started.uri,
      deviceName: 'Previously Joined',
      timeoutMs: 20_000,
      applyNow: false
    })
    const pending = await waitFor(() => inviter.pairStatus().pendingRequest, {
      label: 'Inviter sees previously-joined candidate'
    })
    assert.equal(pending.channelWriterKey, '00'.repeat(32))
    await inviter.pairApprove(pending.requestId)

    const joined = await joinPromise
    assert.equal(joined.paired, true)
    assert.equal(joined.mnemonic, undefined)
    assert.equal(joined.masterSeed, b4a.toString(mnemonicToMasterSeed(PHRASE_OWNER), 'hex'))
    assert.equal(joined.channelKey, inviter.status().channel)

    const invIdentity = await inviter.identity()
    assert.equal(
      invIdentity.writers.some((w) => w.key === foreignLocalHex),
      false
    )

    await candidate.close()
    candidate = null
    linked = await createNode({
      storage: dirLinked,
      masterSeed: joined.masterSeed,
      join: true,
      bootstrap: testnet.bootstrap
    })
    assert.equal(linked.status().channel, inviter.status().channel)

    await linked.connectPeer(inviter.peerKey)
    const syncedEntries = await waitFor(
      async () => {
        const list = await linked.search('imdb:tt0000111')
        return list.length > 0 ? list : null
      },
      { label: 'Linked node syncs inviter catalog' }
    )
    assert.equal(syncedEntries[0].title, 'Inviter Movie')

    const claimed = await linked.claimWithSeed(joined.masterSeed, { alias: 'Previously Joined' })
    assert.equal(claimed.claimed, true)
    assert.equal(claimed.reopenNeeded, false)
    await linked.publish(
      { id: 'imdb:tt0000222', title: 'Paired Candidate Movie', file: 'cand.mp4' },
      Readable.from([b4a.from('candidate-video-bytes')])
    )
    const inviterSeen = await waitFor(
      async () => {
        const list = await inviter.search('imdb:tt0000222')
        return list.length > 0 ? list : null
      },
      { label: 'Inviter sees movie published by paired candidate' }
    )
    assert.equal(inviterSeen[0].title, 'Paired Candidate Movie')
  } finally {
    await Promise.allSettled([
      inviter?.close(),
      other?.close(),
      candidate?.close(),
      linked?.close(),
      testnet.destroy()
    ])
    rmSync(dirInv, { recursive: true, force: true })
    rmSync(dirOther, { recursive: true, force: true })
    rmSync(dirCand, { recursive: true, force: true })
    rmSync(dirLinked, { recursive: true, force: true })
  }
})

test('fresh-node pairJoin succeeds without pre-connecting and approve protects primary writer alias', async () => {
  requirePairingModules()
  const testnet = await createTestnet(3)
  try {
    for (let i = 0; i < 5; i++) {
      const dirInv = mkdtempSync(join(tmpdir(), `pt-pair-fresh-inv-${i}-`))
      const dirCand = mkdtempSync(join(tmpdir(), `pt-pair-fresh-cand-${i}-`))
      let inviter = null
      let candidate = null
      try {
        inviter = await createNode({
          storage: dirInv,
          mnemonic: PHRASE_OWNER,
          found: true,
          bootstrap: testnet.bootstrap
        })
        candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap })
        const started = inviter.pairStart({ deviceName: 'Inviter' })
        const joinPromise = candidate.pairJoin({
          uri: started.uri,
          deviceName: `Fresh-${i}`,
          timeoutMs: 15_000,
          applyNow: false
        })
        const pending = await waitFor(() => inviter.pairStatus().pendingRequest, {
          label: `Inviter sees fresh candidate ${i}`
        })
        await inviter.pairApprove(pending.requestId)
        const joined = await joinPromise
        assert.equal(joined.paired, true)
        assert.equal(joined.mnemonic, undefined)
        assert.equal(joined.masterSeed, b4a.toString(mnemonicToMasterSeed(PHRASE_OWNER), 'hex'))
        assert.equal(joined.channelKey, inviter.status().channel)
      } finally {
        await Promise.allSettled([inviter?.close(), candidate?.close()])
        rmSync(dirInv, { recursive: true, force: true })
        rmSync(dirCand, { recursive: true, force: true })
      }
    }

    const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-alias-inv-'))
    const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-alias-cand-'))
    let inviter = null
    let candidate = null
    let ctrl = null
    try {
      inviter = await createNode({
        storage: dirInv,
        mnemonic: PHRASE_OWNER,
        found: true,
        bootstrap: testnet.bootstrap
      })
      candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap })
      const primaryKey = inviter.status().channel
      const started = inviter.pairStart({ deviceName: 'Inviter' })
      const invite = parsePairInvite(started.uri)
      const keys = derivePairKeys(invite.inviteSecret)
      const conn = await candidate.connectPeer(inviter.peerKey)
      ctrl = await openChannel(
        conn,
        {
          spec: PAIR,
          label: 'DevicePair',
          refused: 'Refused',
          duplicate: 'Duplicate',
          timedOut: 'Timed out'
        },
        10_000
      )
      const nonceC = randomBytes(32)
      const mac = computePairRequestMac(keys.inviteAuthKey, {
        sessionId: invite.sessionId,
        candidatePub: candidate.swarm.keyPair.publicKey,
        inviterPub: conn.remotePublicKey,
        nonceC,
        deviceName: 'GenesisOverwrite'
      })
      const callPromise = ctrl.call(
        'request',
        {
          sessionId: invite.sessionId,
          nonceC,
          mac,
          deviceName: 'GenesisOverwrite',
          channelWriterKey: b4a.from(primaryKey, 'hex'),
          accountWriterKey: b4a.alloc(32)
        },
        10_000
      )
      const pending = await waitFor(() => inviter.pairStatus().pendingRequest, {
        label: 'Inviter sees genesis writerKey probe'
      })
      assert.equal(pending.channelWriterKey, primaryKey)
      await inviter.pairApprove(pending.requestId)
      const decision = await callPromise
      assert.equal(decision.approved, true)

      const idInfo = await inviter.identity()
      const primaryWriter = idInfo.writers.find((w) => w.key === primaryKey)
      assert.ok(primaryWriter)
      assert.notEqual(primaryWriter.alias, 'GenesisOverwrite')
    } finally {
      ctrl?.close()
      await Promise.allSettled([inviter?.close(), candidate?.close()])
      rmSync(dirInv, { recursive: true, force: true })
      rmSync(dirCand, { recursive: true, force: true })
    }
  } finally {
    await testnet.destroy()
  }
})

test(
  'Bug 2: short-code PT-... pairJoin ignores pre-connected unrelated & active-pairing strangers',
  { timeout: 90_000 },
  async () => {
    requirePairingModules()
    const testnet = await createTestnet(3)
    const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-b2-inv-'))
    const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-b2-cand-'))
    const dirStr1 = mkdtempSync(join(tmpdir(), 'pt-pair-b2-s1-'))
    const dirStr2 = mkdtempSync(join(tmpdir(), 'pt-pair-b2-s2-'))
    let inviter = null
    let candidate = null
    let strangerIdle = null
    let strangerActive = null
    try {
      inviter = await createNode({
        storage: dirInv,
        mnemonic: PHRASE_OWNER,
        found: true,
        bootstrap: testnet.bootstrap
      })
      candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap })
      strangerIdle = await createNode({
        storage: dirStr1,
        mnemonic: generateMnemonic(12),
        found: true,
        bootstrap: testnet.bootstrap
      })
      strangerActive = await createNode({
        storage: dirStr2,
        mnemonic: generateMnemonic(12),
        found: true,
        bootstrap: testnet.bootstrap
      })

      // Pre-connect candidate to an idle stranger and a stranger with its own active pairing session.
      strangerActive.pairStart({ deviceName: 'Wrong Host' })
      await Promise.all([
        candidate.connectPeer(strangerIdle.peerKey),
        candidate.connectPeer(strangerActive.peerKey)
      ])

      const started = inviter.pairStart({ deviceName: 'Real Inviter' })
      const joinPromise = candidate.pairJoin({
        code: started.code,
        deviceName: 'Candidate Phone',
        timeoutMs: 25_000,
        applyNow: false
      })
      const pending = await waitFor(() => inviter.pairStatus().pendingRequest, {
        label: 'Real Inviter receives short-code request despite strangers'
      })
      assert.equal(pending.deviceName, 'Candidate Phone')
      await inviter.pairApprove(pending.requestId)
      const joined = await joinPromise
      assert.equal(joined.paired, true)
      assert.equal(joined.mnemonic, undefined)
      assert.equal(joined.masterSeed, b4a.toString(mnemonicToMasterSeed(PHRASE_OWNER), 'hex'))
      assert.equal(strangerActive.pairStatus().pendingRequest, null)
    } finally {
      await Promise.allSettled([
        inviter?.close(),
        candidate?.close(),
        strangerIdle?.close(),
        strangerActive?.close(),
        testnet.destroy()
      ])
      rmSync(dirInv, { recursive: true, force: true })
      rmSync(dirCand, { recursive: true, force: true })
      rmSync(dirStr1, { recursive: true, force: true })
      rmSync(dirStr2, { recursive: true, force: true })
    }
  }
)

test('M1 Caveat 2: stale or same-candidate reconnect replaces pending request after validating session/MAC', async () => {
  requirePairingModules()
  const dir = mkdtempSync(join(tmpdir(), 'pt-pair-c2-'))
  const identity = createIdentity({ storage: dir, mnemonic: PHRASE_OWNER })
  const invKeyPair = NoiseSecretStream.keyPair()
  const candKeyPair = NoiseSecretStream.keyPair()
  const inviterPub = invKeyPair.publicKey
  const candPub = candKeyPair.publicKey
  const peerConns = new Set()
  const connListeners = new Set()
  const net = {
    swarm: {
      keyPair: invKeyPair,
      join: () => ({ refresh: () => Promise.resolve(), destroy: () => Promise.resolve() })
    },
    lan: null,
    peerConns,
    connListeners,
    joinLanTopic: () => {},
    leaveLanTopic: () => {}
  }
  const pairing = createDevicePairing({
    identity,
    net,
    channel: {
      primaryKey: identity.idVault.channelKey,
      channel: { writable: false },
      grantWriter: async () => {}
    },
    account: { open: async () => {}, claimDevice: async () => {} },
    life: { closing: false },
    update: () => {}
  })

  async function noisePair() {
    let aToB, bToA
    const a = new Duplex({
      write(data, cb) {
        bToA.push(data)
        cb(null)
      },
      final(cb) {
        bToA.push(null)
        cb(null)
      }
    })
    const b = new Duplex({
      write(data, cb) {
        aToB.push(data)
        cb(null)
      }
    })
    aToB = a
    bToA = b
    const sa = new NoiseSecretStream(false, a, { keyPair: invKeyPair })
    const sb = new NoiseSecretStream(true, b, { keyPair: candKeyPair })
    sa.on('error', () => {})
    sb.on('error', () => {})
    await Promise.all([sa.opened, sb.opened])
    return [sa, sb]
  }

  let ctrl1 = null
  let ctrl2 = null
  let invConn1 = null
  let candConn1 = null
  let invConn2 = null
  let candConn2 = null
  try {
    const started = pairing.start({ deviceName: 'Inviter' })
    const invite = parsePairInvite(started.uri)
    const keys = derivePairKeys(invite.inviteSecret)

    ;[invConn1, candConn1] = await noisePair()
    peerConns.add(invConn1)
    for (const fn of connListeners) fn(invConn1)

    ctrl1 = await openChannel(
      candConn1,
      { spec: PAIR, label: 'DevicePair', refused: 'r', duplicate: 'd', timedOut: 't' },
      5_000
    )
    const nonce1 = randomBytes(32)
    const mac1 = computePairRequestMac(keys.inviteAuthKey, {
      sessionId: invite.sessionId,
      candidatePub: candPub,
      inviterPub,
      nonceC: nonce1,
      deviceName: 'Phone-1'
    })
    const req1Promise = ctrl1.call(
      'request',
      {
        sessionId: invite.sessionId,
        nonceC: nonce1,
        mac: mac1,
        deviceName: 'Phone-1',
        channelWriterKey: b4a.alloc(32),
        accountWriterKey: b4a.alloc(32)
      },
      5_000
    )
    const pending1 = await waitFor(() => pairing.status().pendingRequest, {
      label: 'first pending request'
    })

    // Second socket from same candidatePub arrives before invConn1 closes (dual-socket asymmetric-close race).
    ;[invConn2, candConn2] = await noisePair()
    peerConns.add(invConn2)
    for (const fn of connListeners) fn(invConn2)

    ctrl2 = await openChannel(
      candConn2,
      { spec: PAIR, label: 'DevicePair', refused: 'r', duplicate: 'd', timedOut: 't' },
      5_000
    )
    // Bad MAC from an unauthenticated caller must be rejected BEFORE touching cur.pending.
    const badRes = await ctrl2.call(
      'request',
      {
        sessionId: invite.sessionId,
        nonceC: randomBytes(32),
        mac: b4a.alloc(32, 0xff),
        deviceName: 'Spoof',
        channelWriterKey: b4a.alloc(32),
        accountWriterKey: b4a.alloc(32)
      },
      5_000
    )
    assert.equal(badRes.approved, false)
    assert.equal(badRes.error, 'Pairing authentication failed')
    assert.equal(pairing.status().pendingRequest.requestId, pending1.requestId)

    const nonce2 = randomBytes(32)
    const mac2 = computePairRequestMac(keys.inviteAuthKey, {
      sessionId: invite.sessionId,
      candidatePub: candPub,
      inviterPub,
      nonceC: nonce2,
      deviceName: 'Phone-2'
    })
    const req2Promise = ctrl2.call(
      'request',
      {
        sessionId: invite.sessionId,
        nonceC: nonce2,
        mac: mac2,
        deviceName: 'Phone-2',
        channelWriterKey: b4a.alloc(32),
        accountWriterKey: b4a.alloc(32)
      },
      5_000
    )

    const res1 = await req1Promise
    assert.equal(res1.approved, false)
    assert.equal(res1.error, 'Pairing connection replaced')

    const pending2 = await waitFor(
      () =>
        pairing.status().pendingRequest?.requestId !== pending1.requestId
          ? pairing.status().pendingRequest
          : null,
      { label: 'replaced pending request' }
    )
    assert.equal(pending2.deviceName, 'Phone-2')

    // Delayed close on invConn1 must NOT clear the replacement pending2.
    invConn1.destroy()
    assert.equal(pairing.status().pendingRequest?.requestId, pending2.requestId)

    await pairing.approve(pending2.requestId)
    const res2 = await req2Promise
    assert.equal(res2.approved, true)
  } finally {
    ctrl1?.close()
    ctrl2?.close()
    invConn1?.destroy()
    candConn1?.destroy()
    invConn2?.destroy()
    candConn2?.destroy()
    pairing.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Bug 3: lockVault ends active pairing session and rejects in-flight pairJoin', async () => {
  requirePairingModules()
  const testnet = await createTestnet(3)
  const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-b3-inv-'))
  const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-b3-cand-'))
  let inviter = null
  let candidate = null
  try {
    inviter = await createNode({
      storage: dirInv,
      mnemonic: PHRASE_OWNER,
      found: true,
      bootstrap: testnet.bootstrap
    })
    candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap })
    inviter.setupVault({ passphrase: 'pair-lock-passphrase', iterations: 10_000 })

    const started = inviter.pairStart({ deviceName: 'Locked Host' })
    const joinPromise = candidate.pairJoin({
      uri: started.uri,
      deviceName: 'Cand',
      timeoutMs: 15_000,
      applyNow: false
    })
    await waitFor(() => inviter.pairStatus().pendingRequest, {
      label: 'pending request before lockVault'
    })

    inviter.lockVault()
    assert.equal(inviter.pairStatus().active, false)
    await assert.rejects(joinPromise, /locked/i)
  } finally {
    await Promise.allSettled([inviter?.close(), candidate?.close(), testnet.destroy()])
    rmSync(dirInv, { recursive: true, force: true })
    rmSync(dirCand, { recursive: true, force: true })
  }
})

test(
  'M1 Caveat 1: candidate joined to another channel reopens in same storage dir for new channel without STORAGE_CONFLICT',
  { timeout: 90_000 },
  async () => {
    requirePairingModules()
    const testnet = await createTestnet(3)
    const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-m1c1-inv-'))
    const dirOther = mkdtempSync(join(tmpdir(), 'pt-pair-m1c1-oth-'))
    const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-m1c1-cand-'))
    let inviter = null
    let other = null
    let candidate = null
    try {
      inviter = await createNode({
        storage: dirInv,
        mnemonic: PHRASE_OWNER,
        found: true,
        bootstrap: testnet.bootstrap
      })
      other = await createNode({
        storage: dirOther,
        mnemonic: generateMnemonic(12),
        found: true,
        bootstrap: testnet.bootstrap
      })
      await inviter.publish(
        { id: 'imdb:tt0000333', title: 'New Channel Film', file: 'new.mp4' },
        Readable.from([b4a.from('new-channel-bytes')])
      )
      await other.publish(
        { id: 'imdb:tt0000444', title: 'Other Channel Film', file: 'old.mp4' },
        Readable.from([b4a.from('other-channel-bytes')])
      )

      candidate = await createNode({
        storage: dirCand,
        tracker: other.status().channel,
        join: true,
        bootstrap: testnet.bootstrap
      })
      await candidate.connectPeer(other.peerKey)
      await waitFor(async () => (await candidate.search('imdb:tt0000444')).length > 0, {
        label: 'candidate syncs other channel'
      })
      await candidate.close()
      candidate = null

      // Reopen SAME dirCand with inviter's channel + mnemonic: must NOT throw STORAGE_CONFLICT.
      candidate = await createNode({
        storage: dirCand,
        tracker: inviter.status().channel,
        mnemonic: PHRASE_OWNER,
        join: true,
        bootstrap: testnet.bootstrap
      })
      assert.equal(candidate.status().channel, inviter.status().channel)
      await candidate.connectPeer(inviter.peerKey)
      const synced = await waitFor(
        async () => {
          const list = await candidate.search('imdb:tt0000333')
          return list.length > 0 ? list : null
        },
        { label: 'reopened candidate syncs inviter catalog in same dir' }
      )
      assert.equal(synced[0].title, 'New Channel Film')

      const claimed = await candidate.claimWithMnemonic(PHRASE_OWNER, { alias: 'SameDirDevice' })
      assert.equal(claimed.claimed, true)
      assert.equal(claimed.reopenNeeded, false)
      await candidate.close()
      candidate = null

      // Third reopen on dirCand persists cleanly.
      candidate = await createNode({
        storage: dirCand,
        tracker: inviter.status().channel,
        mnemonic: PHRASE_OWNER,
        join: true,
        bootstrap: testnet.bootstrap
      })
      assert.equal(candidate.status().channel, inviter.status().channel)
      const persisted = await candidate.search('imdb:tt0000333')
      assert.equal(persisted[0]?.title, 'New Channel Film')
    } finally {
      await Promise.allSettled([
        inviter?.close(),
        other?.close(),
        candidate?.close(),
        testnet.destroy()
      ])
      rmSync(dirInv, { recursive: true, force: true })
      rmSync(dirOther, { recursive: true, force: true })
      rmSync(dirCand, { recursive: true, force: true })
    }
  }
)

test(
  'Keet-style account pairing: device following a read-only foreign channel can pair another device onto its own account vault',
  { timeout: 60_000 },
  async () => {
    requirePairingModules()
    const testnet = await createTestnet(3)
    const dirForeign = mkdtempSync(join(tmpdir(), 'pt-pair-keet-for-'))
    const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-keet-inv-'))
    const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-keet-cand-'))
    const inviterPhrase = generateMnemonic(12)
    const expectedSeed = mnemonicToMasterSeed(inviterPhrase)
    const expected = deriveIdentityFromSeed(expectedSeed)
    let foreign = null
    let inviter = null
    let candidate = null
    try {
      foreign = await createNode({
        storage: dirForeign,
        mnemonic: generateMnemonic(12),
        found: true,
        bootstrap: testnet.bootstrap
      })
      inviter = await createNode({
        storage: dirInv,
        tracker: foreign.status().channel,
        mnemonic: inviterPhrase,
        bootstrap: testnet.bootstrap
      })
      candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap })

      assert.equal(inviter.status().channel, foreign.status().channel)
      assert.equal(inviter.status().writable, false)
      assert.notEqual(expected.channelKey, foreign.status().channel)

      const started = inviter.pairStart({ deviceName: 'Follower Inviter' })
      assert.equal(started.active, true)

      const joinPromise = candidate.pairJoin({
        uri: started.uri,
        deviceName: 'Second Device',
        timeoutMs: 20_000,
        applyNow: false
      })
      const pending = await waitFor(() => inviter.pairStatus().pendingRequest, {
        label: 'pending request on follower inviter'
      })
      assert.equal(pending.deviceName, 'Second Device')

      const approved = await inviter.pairApprove(pending.requestId)
      assert.equal(approved.approved, true)

      const joined = await joinPromise
      assert.equal(joined.paired, true)
      assert.equal(joined.channelKey, expected.channelKey)
      assert.equal(joined.accountKey, expected.accountKey)
      const derived = deriveIdentityFromSeed(joined.masterSeed)
      try {
        assert.equal(derived.channelKey, expected.channelKey)
      } finally {
        derived.zeroize()
      }
    } finally {
      expected.zeroize()
      await Promise.allSettled([
        foreign?.close(),
        inviter?.close(),
        candidate?.close(),
        testnet.destroy()
      ])
      rmSync(dirForeign, { recursive: true, force: true })
      rmSync(dirInv, { recursive: true, force: true })
      rmSync(dirCand, { recursive: true, force: true })
    }
  }
)
