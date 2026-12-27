// Tests for TV First-Run Guest Boot (`opts.guest = true`) and QR-Only Reverse-Direction
// Candidate Pairing (`peartube/pair-candidate/v1`, commit-reveal + phone-only SAS approval).
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Duplex } from 'streamx'
import b4a from 'b4a'
import sodium from 'sodium-native'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import createTestnet from 'hyperdht/testnet.js'
import * as protocolsMod from '../spec/protocols.js'
import * as pairingMod from '../src/pairing.js'
import { openChannel, serveChannel } from '../src/control-channel.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed, generateMnemonic, mnemonicToMasterSeed } from '../src/mnemonic.js'
import { createIdentity } from '../src/node/identity.js'
import { openPeerApi } from '../src/peer-api.js'
import { createPeerCommands } from '../src/peer-commands.js'
import { parseUri } from '../src/protocol.js'

let candHostMod = null
try {
  candHostMod = await import('../src/node/pair-candidate-host.js')
} catch (err) {
  void err
}
let candDialerMod = null
try {
  candDialerMod = await import('../src/node/pair-candidate-dialer.js')
} catch (err) {
  void err
}

const { PAIR_CANDIDATE } = protocolsMod
const {
  PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES,
  PAIR_CANDIDATE_MAX_ERROR_BYTES,
  PAIR_CANDIDATE_MAX_NAME_BYTES,
  PAIR_CANDIDATE_MAX_VALID_OFFERS,
  PAIR_CANDIDATE_REVEAL_TIMEOUT_MS,
  PAIR_DEFAULT_TTL_MS,
  computePairCandidateAckMac,
  computePairCandidateOfferMac,
  computePairNonceCommit,
  computePairRequestMac,
  computePairSasCode,
  createPairCandidateInvite,
  derivePairCandidateKeys,
  derivePairKeys,
  derivePairSessionKey,
  encryptPairPayload,
  parsePairCandidateInvite
} = pairingMod

const PHRASE_PHONE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_TV_OLD = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong'

// Frozen deterministic :cand:v1 golden vectors for byte-for-byte JS <-> Rust parity (peartube-native PR 2).
export const PAIR_CANDIDATE_GOLDEN_VECTORS = Object.freeze({
  inputs: Object.freeze({
    sessionIdHex: '11'.repeat(16),
    candidateSecretHex: '22'.repeat(32),
    candidatePubHex: '33'.repeat(32),
    ownerPubHex: '44'.repeat(32),
    nonceOHex: '55'.repeat(32),
    nonceCHex: '66'.repeat(32),
    payloadNonceHex: '77'.repeat(24),
    phoneName: 'Owner Phone',
    deviceName: 'Living Room TV',
    lanHost: '192.168.1.42',
    lanPort: 45123,
    payload: Object.freeze({
      masterSeed: 'aa'.repeat(32),
      channelKey: 'bb'.repeat(32),
      accountKey: 'cc'.repeat(32),
      inviterName: 'Owner Phone'
    })
  }),
  expected: Object.freeze({
    qrPayload:
      'peartube://pair/ERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIi?m=c&pk=3333333333333333333333333333333333333333333333333333333333333333&lan=192.168.1.42%3A45123',
    pairTopicHex: '3c58686152ba73202690f71e36dda7ec2ba74d7ff8945504f279d488d89c9a36',
    inviteAuthKeyHex: 'a09531f69094f17a98e887a98cbef06b478cf4d0a53aa3fd91211d2f1b0fabfc',
    inviteEncKeyHex: '56a025b20d5f803138194e221bf8aa2a80f61c62dfc767fe403291715c68326f',
    nonceOCommitHex: 'd653ac4d41878c5f395ab8e7508f4e74f31e7c47753d313e5828c1761eb0cca1',
    offerMacHex: '9ac02745e9110afab90eae5d5afd313aed9c9954f7ffa44dfe65302db4dcef76',
    ackMacHex: 'debc2286c12ba00fdb2fd32ab5391287edc2985a833a27d88a4f462171835a37',
    sasCode: '4926',
    sessionKeyHex: 'd6bf07b674e92a849876909035d8687c8b485376473c2ff72586489782dff1ae',
    ciphertextHex:
      '62197eca184ef25e769f1af0db66471865205e6191130a59a3e28a1a7bfbd661bcd0ccd8a8acd02e26eae6b2501c81ab8dd2bec018ae09579a95158d23ed4160488b9b3ba2fd69877ed518c2a53ac6de1282f51bf3f74b123e8799cf06f7f7eb3265c868c95959b6821dbe69c6895661f4a0805e5f23e3b71afb6e277dfa2bb6d95add99a51c3754d746ac7bd7bd96e4aea3d00552894e02e7a68f765519c163cde027982143a30b33217dafaf8612a352f27c09746539bafc9c2f0e0bfb1cb7bd1dccdb6466b44a2e7350b377d23759559f5e7beee5de5eb6aca6cb9a88f24d33e6aba2542eb3d61176a683543c6d5640ca4347c0c925270051d4e790c200a8cb87ccad672dde49335964e2bc11378249485f6d9e6dd4a214aff6681d'
  })
})

function requireCandidateModules() {
  assert.ok(PAIR_CANDIDATE, 'PAIR_CANDIDATE must be exported from spec/protocols.js')
  assert.equal(PAIR_CANDIDATE.protocol, 'peartube/pair-candidate/v1')
  assert.deepEqual(
    PAIR_CANDIDATE.ops.map((o) => o.name),
    ['offer', 'reveal', 'deliver', 'result']
  )
  assert.equal(typeof createPairCandidateInvite, 'function')
  assert.equal(typeof parsePairCandidateInvite, 'function')
  assert.equal(typeof derivePairCandidateKeys, 'function')
  assert.equal(typeof computePairNonceCommit, 'function')
  assert.equal(PAIR_CANDIDATE_MAX_VALID_OFFERS, 1)
  assert.equal(PAIR_CANDIDATE_REVEAL_TIMEOUT_MS, 30_000)
  assert.equal(PAIR_CANDIDATE_MAX_NAME_BYTES, 128)
  assert.equal(PAIR_CANDIDATE_MAX_ERROR_BYTES, 256)
  assert.equal(PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES, 4096)
  assert.ok(candHostMod?.createCandidateHost, 'src/node/pair-candidate-host.js must exist')
  assert.ok(candDialerMod?.createCandidateDialer, 'src/node/pair-candidate-dialer.js must exist')
}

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
    await new Promise((r) => setTimeout(r, 60))
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

async function noisePair(hostKeyPair, dialerKeyPair) {
  let aToB
  let bToA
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
  const sa = new NoiseSecretStream(false, a, { keyPair: hostKeyPair })
  const sb = new NoiseSecretStream(true, b, { keyPair: dialerKeyPair })
  sa.on('error', () => {})
  sb.on('error', () => {})
  await Promise.all([sa.opened, sb.opened])
  return [sa, sb]
}

// Test-only wire helper: executes offer -> reveal -> deliver with a custom payload over PAIR_CANDIDATE.
async function sendRawCandidateDeliver(
  dialerNode,
  tvNode,
  qrPayload,
  payloadObj,
  rawCiphertext = null
) {
  const parsed = parsePairCandidateInvite(qrPayload)
  const keys = derivePairCandidateKeys(parsed.candidateSecret)
  const conn = await dialerNode.connectPeer(tvNode.peerKey)
  const ctrl = await openChannel(
    conn,
    {
      spec: PAIR_CANDIDATE,
      label: 'DevicePairCandidate',
      refused: 'refused',
      duplicate: 'duplicate',
      timedOut: 'timedOut'
    },
    10_000
  )
  try {
    const nonceO = randomBytes(32)
    const nonceOCommit = computePairNonceCommit(nonceO)
    const ownerPub = dialerNode.swarm.keyPair.publicKey
    const tvPub = conn.remotePublicKey
    const mac = computePairCandidateOfferMac(keys.inviteAuthKey, {
      sessionId: parsed.sessionId,
      ownerPub,
      candidatePub: tvPub,
      nonceOCommit,
      phoneName: 'Owner Phone'
    })
    const ack = await ctrl.call(
      'offer',
      { sessionId: parsed.sessionId, ownerPub, nonceOCommit, mac, phoneName: 'Owner Phone' },
      5_000
    )
    assert.equal(ack.accepted, true)
    const rev = await ctrl.call('reveal', { sessionId: parsed.sessionId, nonceO }, 5_000)
    assert.equal(rev.ok, true)
    if (rawCiphertext) {
      return await ctrl.call(
        'deliver',
        { sessionId: parsed.sessionId, nonce: b4a.alloc(24, 1), ciphertext: rawCiphertext },
        10_000
      )
    }
    const sessionKey = derivePairSessionKey(keys.inviteEncKey, {
      sessionId: parsed.sessionId,
      candidatePub: tvPub,
      nonceC: ack.nonceC,
      nonceO
    })
    const enc = encryptPairPayload(sessionKey, payloadObj)
    sodium.sodium_memzero(sessionKey)
    return await ctrl.call(
      'deliver',
      { sessionId: parsed.sessionId, nonce: enc.nonce, ciphertext: enc.ciphertext },
      10_000
    )
  } finally {
    ctrl.close()
  }
}

test(
  '1. Guest boot mints no seed or founder, keeps ctx.channel & HTTP/external functional, and migrates guest blobs zero-copy on create-channel',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const dir = mkdtempSync(join(tmpdir(), 'pt-tv-guest-'))
    const fixedKeyPair = NoiseSecretStream.keyPair()
    let guestNode = null
    let peerApi = null
    let foundedNode = null
    try {
      guestNode = await createNode({
        storage: dir,
        guest: true,
        keyPair: fixedKeyPair,
        bootstrap: []
      })

      assert.equal(guestNode.peerKey, b4a.toString(fixedKeyPair.publicKey, 'hex'))
      assert.equal(
        existsSync(join(dir, 'identity.json')),
        false,
        'guest boot must not write identity.json'
      )
      assert.equal(
        existsSync(join(dir, 'account-store')),
        false,
        'guest boot must not open account-store'
      )

      const st = guestNode.status()
      assert.equal(st.guest, true)
      assert.equal(st.channel, '')
      assert.equal(st.tracker, '')
      assert.equal(st.writable, false)
      assert.deepEqual(st.sources, [])

      const id = await guestNode.identity()
      assert.equal(id.guest, true)
      assert.equal(id.channel, '')
      assert.equal(id.founded, '')
      assert.equal(id.mnemonicSet, false)
      assert.equal(id.role, null)
      assert.equal(id.writable, false)
      assert.deepEqual(id.writers, [])

      peerApi = await openPeerApi({
        node: guestNode,
        storage: dir,
        preferredPort: 0,
        allowPrivateUrls: true
      })
      await peerApi.ready
      assert.equal((await fetch(`${peerApi.url}/v1/external/config`)).status, 200)
      assert.equal((await fetch(`${peerApi.url}/v1/discover/creators`)).status, 200)
      const cmds = createPeerCommands(() => peerApi.state)
      assert.equal((await cmds.dispatchControl('identity.get')).guest, true)

      await guestNode.publish(
        { id: 'imdb:tt0000901', title: 'Guest Local Clip', file: 'guest.mp4' },
        Readable.from([b4a.from('guest-local-video-payload')])
      )
      assert.equal(existsSync(join(dir, 'identity.json')), false)

      const ensured = guestNode.ensureVault()
      assert.ok(ensured && ensured.channelKey.length === 64)
      assert.equal(ensured.reopenNeeded, true)
      assert.equal(existsSync(join(dir, 'identity.json')), true)
      const savedBeforeReopen = JSON.parse(readFileSync(join(dir, 'identity.json'), 'utf8'))
      assert.equal(savedBeforeReopen.founded, '')

      await peerApi.close()
      peerApi = null
      await guestNode.close()
      guestNode = null

      foundedNode = await createNode({ storage: dir, guest: false, join: false, bootstrap: [] })
      assert.equal(foundedNode.status().guest, false)
      assert.equal(foundedNode.status().channel, ensured.channelKey)
      assert.equal(foundedNode.status().writable, true)
      const foundedId = await foundedNode.identity()
      assert.equal(foundedId.guest, false)
      assert.equal(foundedId.founded, ensured.channelKey)

      const mig = await foundedNode.migrateLocalLibrary({ cleanupGhosts: true })
      assert.equal(mig.zeroCopy, 1, 'guest blob must adopt zero-copy into new founder channel')
      assert.equal(mig.copied, 0)
      const rows = await foundedNode.search('imdb:tt0000901')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].title, 'Guest Local Clip')
    } finally {
      if (peerApi) await peerApi.close().catch(() => {})
      await Promise.allSettled([guestNode?.close(), foundedNode?.close()])
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

test('2. QR-only candidate invite enforces pk-pinning, rejects short codes/missing pk, carries zero seed bytes, and matches :cand:v1 golden vectors', () => {
  requireCandidateModules()
  const seedHex = b4a.toString(mnemonicToMasterSeed(PHRASE_PHONE), 'hex')
  const { inputs, expected } = PAIR_CANDIDATE_GOLDEN_VECTORS

  // Reject missing pk on create and parse, plus unpinned short codes and v1 URIs without m=c.
  assert.throws(() => createPairCandidateInvite({ peerKey: '' }), /peer key \(pk\)/i)
  assert.throws(() => createPairCandidateInvite({ peerKey: 'not-hex' }), /peer key \(pk\)/i)
  assert.throws(() => parsePairCandidateInvite('ABCD-EFGH'), /pk-pinned/i)
  assert.throws(() => parsePairCandidateInvite('PT-AAAA-BBBB'), /pk-pinned/i)

  const sid = b4a.from(inputs.sessionIdHex, 'hex')
  const sec = b4a.from(inputs.candidateSecretHex, 'hex')
  const candPub = b4a.from(inputs.candidatePubHex, 'hex')
  const ownerPub = b4a.from(inputs.ownerPubHex, 'hex')
  const nonceO = b4a.from(inputs.nonceOHex, 'hex')
  const nonceC = b4a.from(inputs.nonceCHex, 'hex')
  const payloadNonce = b4a.from(inputs.payloadNonceHex, 'hex')

  const inv = createPairCandidateInvite({
    sessionId: sid,
    candidateSecret: sec,
    peerKey: inputs.candidatePubHex,
    lanHost: inputs.lanHost,
    lanPort: inputs.lanPort
  })
  assert.equal(inv.qrPayload, expected.qrPayload)
  assert.equal(inv.shortCode, undefined, 'PR 1 QR-only invite must not emit shortCode')
  assert.equal(inv.qrPayload.includes(seedHex), false)
  assert.equal(inv.qrPayload.includes('abandon'), false)

  const parsedUri = parseUri(inv.qrPayload)
  assert.equal(parsedUri.action, 'pair')
  assert.equal(parsedUri.mode, 'candidate')
  assert.equal(parsedUri.peerKey, inputs.candidatePubHex)
  assert.equal(parsedUri.lanHost, inputs.lanHost)
  assert.equal(parsedUri.lanPort, inputs.lanPort)

  const fromQr = parsePairCandidateInvite(inv.qrPayload)
  assert.equal(fromQr.via, 'qr')
  assert.ok(b4a.equals(fromQr.sessionId, sid))
  assert.ok(b4a.equals(fromQr.candidateSecret, sec))
  assert.equal(fromQr.peerKey, inputs.candidatePubHex)

  // Missing pk in a candidate URI must be rejected.
  const tokenPart = inv.qrPayload.split('peartube://pair/')[1].split('?')[0]
  assert.throws(
    () => parsePairCandidateInvite(`peartube://pair/${tokenPart}?m=c`),
    /peer key \(pk\)/i
  )
  assert.throws(
    () => parsePairCandidateInvite(`peartube://pair/${tokenPart}?pk=${inputs.candidatePubHex}`),
    /m=c/
  )

  // Verify every deterministic :cand:v1 cryptographic vector byte-for-byte (for Rust parity).
  const keys = derivePairCandidateKeys(sec)
  assert.equal(b4a.toString(keys.pairTopic, 'hex'), expected.pairTopicHex)
  assert.equal(b4a.toString(keys.inviteAuthKey, 'hex'), expected.inviteAuthKeyHex)
  assert.equal(b4a.toString(keys.inviteEncKey, 'hex'), expected.inviteEncKeyHex)

  const nonceOCommit = computePairNonceCommit(nonceO)
  assert.equal(b4a.toString(nonceOCommit, 'hex'), expected.nonceOCommitHex)

  const offerMac = computePairCandidateOfferMac(keys.inviteAuthKey, {
    sessionId: sid,
    ownerPub,
    candidatePub: candPub,
    nonceOCommit,
    phoneName: inputs.phoneName
  })
  assert.equal(b4a.toString(offerMac, 'hex'), expected.offerMacHex)

  const ackMac = computePairCandidateAckMac(keys.inviteAuthKey, {
    sessionId: sid,
    candidatePub: candPub,
    ownerPub,
    nonceOCommit,
    nonceC,
    deviceName: inputs.deviceName
  })
  assert.equal(b4a.toString(ackMac, 'hex'), expected.ackMacHex)

  const sasCode = computePairSasCode(keys.inviteAuthKey, {
    sessionId: sid,
    candidatePub: candPub,
    ownerPub,
    nonceC,
    nonceO
  })
  assert.equal(sasCode, expected.sasCode)

  const v1Keys = derivePairKeys(sec)
  const v1Sas = computePairSasCode(v1Keys.inviteAuthKey, {
    sessionId: sid,
    candidatePub: candPub,
    inviterPub: ownerPub,
    nonceC
  })
  assert.notEqual(sasCode, v1Sas)

  const sessionKey = derivePairSessionKey(keys.inviteEncKey, {
    sessionId: sid,
    candidatePub: candPub,
    nonceC,
    nonceO
  })
  assert.equal(b4a.toString(sessionKey, 'hex'), expected.sessionKeyHex)

  const enc = encryptPairPayload(sessionKey, inputs.payload, payloadNonce)
  assert.equal(b4a.toString(enc.ciphertext, 'hex'), expected.ciphertextHex)
})

test(
  '3. End-to-end QR-only peartube/pair-candidate/v1 + HTTP: commit-reveal & phone-only SAS approval links guest TV cleanly',
  { timeout: 90_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-phone-'))
    let tv = null
    let phone = null
    let tvSrv = null
    let phoneSrv = null
    try {
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        found: true,
        bootstrap: testnet.bootstrap
      })
      await phone.publish(
        { id: 'imdb:tt0000777', title: 'Owner Phone Movie', file: 'phone.mp4' },
        Readable.from([b4a.from('owner-phone-video-bytes')])
      )
      await phone.accountPut('watch:imdb:tt0000777', {
        key: 'imdb:tt0000777',
        id: 'imdb:tt0000777',
        positionMs: 42_000,
        durationMs: 600_000,
        updatedAt: 9000
      })

      tv = await createNode({ storage: dirTv, guest: true, bootstrap: testnet.bootstrap })
      await tv.publish(
        { id: 'imdb:tt0000888', title: 'TV Guest Clip', file: 'tv-guest.mp4' },
        Readable.from([b4a.from('tv-guest-video-bytes')])
      )
      assert.equal(existsSync(join(dirTv, 'identity.json')), false)
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      tvSrv = createApi({ node: tv, apiToken: 'tv-tok' })
      phoneSrv = createApi({ node: phone, apiToken: 'phone-tok' })
      await Promise.all([
        new Promise((resolve) => tvSrv.listen(0, '127.0.0.1', resolve)),
        new Promise((resolve) => phoneSrv.listen(0, '127.0.0.1', resolve))
      ])
      const tvBase = `http://127.0.0.1:${tvSrv.address().port}`
      const phoneBase = `http://127.0.0.1:${phoneSrv.address().port}`
      const tvAuth = { authorization: 'Bearer tv-tok', 'content-type': 'application/json' }
      const phoneAuth = { authorization: 'Bearer phone-tok', 'content-type': 'application/json' }

      const beforeStart = Date.now()
      const started = await (
        await fetch(`${tvBase}/v1/pair/start`, {
          method: 'POST',
          headers: tvAuth,
          body: JSON.stringify({ mode: 'candidate', deviceName: 'Living Room TV' })
        })
      ).json()
      assert.equal(started.active, true)
      assert.equal(started.mode, 'candidate')
      assert.ok(started.qrPayload.startsWith('peartube://pair/'))
      assert.ok(started.qrPayload.includes('m=c'))
      assert.ok(started.qrPayload.includes(`pk=${tv.peerKey}`))
      assert.equal(started.shortCode, undefined)
      assert.ok(started.qrSvg.includes('<svg'))
      assert.ok(started.expiresAt >= beforeStart + PAIR_DEFAULT_TTL_MS - 5_000)

      // Phone scans QR via HTTP /v1/pair/accept -> commit-reveal -> matching 4-digit SAS.
      const accepted = await (
        await fetch(`${phoneBase}/v1/pair/accept`, {
          method: 'POST',
          headers: phoneAuth,
          body: JSON.stringify({
            uri: started.qrPayload,
            phoneName: 'Owner Phone',
            timeoutMs: 20_000
          })
        })
      ).json()
      assert.equal(accepted.mode, 'candidate')
      assert.match(accepted.sasCode, /^\d{4}$/)
      assert.equal(accepted.deviceName, 'Living Room TV')

      const tvPhoneEv = await waitFor(() => tvEvents.find((e) => e.type === 'phoneConnected'), {
        label: 'TV phoneConnected event'
      })
      const tvSasEv = await waitFor(() => tvEvents.find((e) => e.type === 'sas'), {
        label: 'TV sas event'
      })
      assert.equal(tvPhoneEv.phoneName, 'Owner Phone')
      assert.equal(tvSasEv.code, accepted.sasCode)
      assert.equal(tv.pairStatus().sasCode, accepted.sasCode)

      // Phone-only approval via HTTP /v1/pair/approve triggers deliver -> TV verifies & links.
      const approved = await (
        await fetch(`${phoneBase}/v1/pair/approve`, {
          method: 'POST',
          headers: phoneAuth,
          body: JSON.stringify({ requestId: accepted.requestId })
        })
      ).json()
      assert.equal(approved.linked, true)
      assert.equal(approved.approved, true)
      assert.equal(approved.reason, '')
      assert.equal(approved.rolledBack, false)

      const types = tvEvents.map((e) => e.type)
      for (const exp of [
        'phoneConnected',
        'sas',
        'reopening',
        'verifying',
        'refreshing',
        'linked'
      ]) {
        assert.ok(types.includes(exp), `TV must emit ${exp} event (got: ${types.join(', ')})`)
      }
      assert.ok(types.indexOf('phoneConnected') < types.indexOf('sas'))
      assert.ok(types.indexOf('reopening') < types.indexOf('verifying'))
      assert.ok(types.indexOf('verifying') < types.indexOf('refreshing'))
      assert.ok(types.indexOf('refreshing') < types.indexOf('linked'))
      assert.equal(tv.pairStatus().active, false)

      // Reopen TV with guest: false, join: true on SAME storage dir.
      await new Promise((resolve) => tvSrv.close(() => resolve()))
      tvSrv = null
      await tv.close()
      tv = await createNode({
        storage: dirTv,
        guest: false,
        join: true,
        bootstrap: testnet.bootstrap
      })
      assert.equal(tv.status().guest, false)
      assert.equal(tv.status().channel, phone.status().channel)
      await tv.connectPeer(phone.peerKey)
      const syncedCatalog = await waitFor(
        async () => {
          const list = await tv.search('imdb:tt0000777')
          return list.length > 0 ? list : null
        },
        { label: 'Linked TV syncs owner catalog' }
      )
      assert.equal(syncedCatalog[0].title, 'Owner Phone Movie')
      const syncedAccount = await waitFor(
        async () => {
          const st = await tv.accountState()
          return st.watchHistory['imdb:tt0000777']?.positionMs === 42_000 ? st : null
        },
        { label: 'Linked TV syncs Account Autobee' }
      )
      assert.equal(syncedAccount.watchHistory['imdb:tt0000777'].positionMs, 42_000)

      const migLinked = await tv.migrateLocalLibrary({ legacyDirs: [], cleanupGhosts: true })
      assert.equal(
        migLinked.zeroCopy,
        1,
        'guest blob must adopt zero-copy after Guest -> Link account'
      )
      const migratedEntry = await waitFor(
        async () => {
          const list = await tv.search('imdb:tt0000888')
          return list.length > 0 ? list : null
        },
        { label: 'Migrated guest clip visible in linked channel' }
      )
      assert.equal(migratedEntry[0].title, 'TV Guest Clip')
    } finally {
      if (tvSrv) await new Promise((resolve) => tvSrv.close(() => resolve()))
      if (phoneSrv) await new Promise((resolve) => phoneSrv.close(() => resolve()))
      await Promise.allSettled([tv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '4. Bad secret, tampered MAC, v1-labeled MAC replay, wrong ownerPub, skipped reveal, and tampered reveal nonceO are rejected before SAS',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-badmac-tv-'))
    const dirAttacker = mkdtempSync(join(tmpdir(), 'pt-cand-badmac-atk-'))
    let tv = null
    let attacker = null
    let ctrl = null
    try {
      tv = await createNode({
        storage: dirTv,
        mnemonic: PHRASE_TV_OLD,
        found: true,
        bootstrap: testnet.bootstrap
      })
      attacker = await createNode({
        storage: dirAttacker,
        mnemonic: generateMnemonic(12),
        found: true,
        bootstrap: testnet.bootstrap
      })
      const oldChannel = tv.status().channel
      const oldIdentityFile = readFileSync(join(dirTv, 'identity.json'), 'utf8')
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      const started = tv.pairStart({ mode: 'candidate', deviceName: 'Protected TV' })
      const parsed = parsePairCandidateInvite(started.qrPayload)
      const conn = await attacker.connectPeer(tv.peerKey)
      ctrl = await openChannel(
        conn,
        {
          spec: PAIR_CANDIDATE,
          label: 'DevicePairCandidate',
          refused: 'refused',
          duplicate: 'duplicate',
          timedOut: 'timedOut'
        },
        10_000
      )

      const nonceO = randomBytes(32)
      const nonceOCommit = computePairNonceCommit(nonceO)
      const ownerPub = attacker.swarm.keyPair.publicKey
      const tvPub = conn.remotePublicKey
      const realKeys = derivePairCandidateKeys(parsed.candidateSecret)

      // (a) Wrong ownerPub (differs from Noise connection remotePublicKey)
      const fakePub = b4a.alloc(32, 0x11)
      const fakePubMac = computePairCandidateOfferMac(realKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub: fakePub,
        candidatePub: tvPub,
        nonceOCommit,
        phoneName: 'Wrong OwnerPub'
      })
      const resBadPub = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub: fakePub,
          nonceOCommit,
          mac: fakePubMac,
          phoneName: 'Wrong OwnerPub'
        },
        5_000
      )
      assert.equal(resBadPub.accepted, false)
      assert.equal(resBadPub.error, 'invalid_peer')

      // (b) Wrong candidateSecret
      const wrongKeys = derivePairCandidateKeys(b4a.alloc(32, 0x99))
      const wrongMac = computePairCandidateOfferMac(wrongKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceOCommit,
        phoneName: 'Bad Secret'
      })
      const resWrong = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceOCommit,
          mac: wrongMac,
          phoneName: 'Bad Secret'
        },
        5_000
      )
      assert.equal(resWrong.accepted, false)
      assert.equal(resWrong.error, 'auth_failed')

      // (c) Tampered 1-bit MAC
      const goodMac = computePairCandidateOfferMac(realKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceOCommit,
        phoneName: 'Tampered'
      })
      const tamperedMac = b4a.from(goodMac)
      tamperedMac[0] ^= 0x01
      const resTampered = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceOCommit,
          mac: tamperedMac,
          phoneName: 'Tampered'
        },
        5_000
      )
      assert.equal(resTampered.accepted, false)
      assert.equal(resTampered.error, 'auth_failed')

      // (d) v1-labeled MAC replay
      const v1Keys = derivePairKeys(parsed.candidateSecret)
      const v1Mac = computePairRequestMac(v1Keys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        candidatePub: ownerPub,
        inviterPub: tvPub,
        nonceC: nonceOCommit,
        deviceName: 'V1 Replay'
      })
      const resV1 = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceOCommit,
          mac: v1Mac,
          phoneName: 'V1 Replay'
        },
        5_000
      )
      assert.equal(resV1.accepted, false)
      assert.equal(resV1.error, 'auth_failed')

      const v1LabelMac = computePairRequestMac(realKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        candidatePub: ownerPub,
        inviterPub: tvPub,
        nonceC: nonceOCommit,
        deviceName: 'V1 Label Replay'
      })
      const resV1Label = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceOCommit,
          mac: v1LabelMac,
          phoneName: 'V1 Label Replay'
        },
        5_000
      )
      assert.equal(resV1Label.accepted, false)
      assert.equal(resV1Label.error, 'auth_failed')

      // (e) Commit-reveal integrity: valid offer accepted without showing SAS; skipping reveal rejected;
      //     tampered nonceO not matching nonceOCommit rejected BEFORE SAS is shown.
      const validOfferMac = computePairCandidateOfferMac(realKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceOCommit,
        phoneName: 'Commit Probe'
      })
      const offerAck = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceOCommit,
          mac: validOfferMac,
          phoneName: 'Commit Probe'
        },
        5_000
      )
      assert.equal(offerAck.accepted, true)
      assert.equal(tv.pairStatus().sasCode, '', 'SAS must NOT be shown before reveal succeeds')
      assert.equal(
        tvEvents.some((e) => e.type === 'sas'),
        false
      )

      const skipRevealRes = await ctrl.call(
        'deliver',
        { sessionId: parsed.sessionId, nonce: b4a.alloc(24), ciphertext: b4a.alloc(32) },
        5_000
      )
      assert.equal(skipRevealRes.linked, false)
      assert.equal(skipRevealRes.reason, 'not_revealed')

      const badNonceO = b4a.from(nonceO)
      badNonceO[0] ^= 0xff
      const badRevealRes = await ctrl.call(
        'reveal',
        { sessionId: parsed.sessionId, nonceO: badNonceO },
        5_000
      )
      assert.equal(badRevealRes.ok, false)
      assert.equal(badRevealRes.error, 'commit_mismatch')
      assert.equal(
        tvEvents.some((e) => e.type === 'sas'),
        false
      )
      assert.equal(tv.pairStatus().active, false)
      assert.equal(tv.status().channel, oldChannel)
      assert.equal(readFileSync(join(dirTv, 'identity.json'), 'utf8'), oldIdentityFile)
    } finally {
      ctrl?.close()
      await Promise.allSettled([tv?.close(), attacker?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirAttacker, { recursive: true, force: true })
    }
  }
)

test(
  '5. Phone deny AND TV cancel/mismatch abort cleanly and write no seed to disk',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-abort-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-abort-phone-'))
    let tv = null
    let phone = null
    try {
      tv = await createNode({ storage: dirTv, guest: true, bootstrap: testnet.bootstrap })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        found: true,
        bootstrap: testnet.bootstrap
      })
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      // (a) Phone denies after seeing SAS.
      const s1 = tv.pairStart({ mode: 'candidate', deviceName: 'Guest TV' })
      const acc1 = await phone.pairAccept({
        uri: s1.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 15_000
      })
      assert.equal(acc1.sasCode, tv.pairStatus().sasCode)
      const denied = phone.pairDeny(acc1.requestId)
      assert.equal(denied.denied, true)
      await waitFor(() => !tv.pairStatus().active, {
        label: 'TV clears active session after phone deny'
      })
      assert.ok(tvEvents.some((e) => e.type === 'failed' && e.reason === 'denied'))
      assert.equal(existsSync(join(dirTv, 'identity.json')), false, 'no seed written after deny')

      // (b) TV cancels / reports SAS mismatch while Phone waits to approve.
      const s2 = tv.pairStart({ mode: 'candidate', deviceName: 'Guest TV' })
      const acc2 = await phone.pairAccept({
        uri: s2.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 15_000
      })
      assert.equal(acc2.sasCode, tv.pairStatus().sasCode)
      tv.pairCancel('sas_mismatch')
      assert.equal(tv.pairStatus().active, false)
      await waitFor(() => !phone.pairStatus().accepting, {
        label: 'Phone clears accepting session after TV cancel'
      })
      await assert.rejects(() => phone.pairApprove(acc2.requestId), /No matching.*pairing/i)
      assert.equal(existsSync(join(dirTv, 'identity.json')), false, 'no seed written after cancel')
    } finally {
      await Promise.allSettled([tv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '6. Locked vault guards pairStart(candidate), pre-switch mid-flow lock, AND post-switch vault lock rollback without leaking epochKey',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-lock-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-lock-phone-'))
    let tv = null
    let phone = null
    let tvSrv = null
    try {
      tv = await createNode({
        storage: dirTv,
        mnemonic: PHRASE_TV_OLD,
        found: true,
        bootstrap: testnet.bootstrap
      })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        found: true,
        bootstrap: testnet.bootstrap
      })
      const oldChannel = tv.status().channel
      const phoneChannel = phone.status().channel
      assert.notEqual(oldChannel, phoneChannel)

      tv.setupVault({ passphrase: 'tv-vault-passphrase', iterations: 10_000 })
      tv.lockVault()

      assert.throws(
        () => tv.pairStart({ mode: 'candidate' }),
        (err) => err?.code === 'vault_locked' && /vault_locked/.test(err.message)
      )
      assert.equal(tv.pairStatus().active, false)

      tvSrv = createApi({ node: tv, apiToken: 'lock-tok' })
      await new Promise((resolve) => tvSrv.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${tvSrv.address().port}`
      const httpRes = await fetch(`${base}/v1/pair/start`, {
        method: 'POST',
        headers: { authorization: 'Bearer lock-tok', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'candidate' })
      })
      assert.equal(httpRes.status, 423)
      assert.equal((await httpRes.json()).code, 'vault_locked')

      // Pre-switch mid-flow lock
      tv.unlockVault({ passphrase: 'tv-vault-passphrase' })
      const started1 = tv.pairStart({ mode: 'candidate', deviceName: 'Vault TV' })
      const accepted1 = await phone.pairAccept({
        uri: started1.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 15_000
      })
      tv.lockVault()
      const res1 = await phone.pairApprove(accepted1.requestId)
      assert.equal(res1.linked, false)
      assert.equal(res1.reason, 'vault_locked')
      assert.equal(res1.rolledBack, false)

      // Post-switch mid-flow lock (inside verifyLink AFTER switchMasterSeed wrote vault.enc)
      tv.unlockVault({ passphrase: 'tv-vault-passphrase' })
      const started2 = tv.pairStart({
        mode: 'candidate',
        deviceName: 'Vault TV',
        verifyLink: async () => {
          tv.lockVault()
          return { linked: true }
        }
      })
      const accepted2 = await phone.pairAccept({
        uri: started2.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 15_000
      })
      const res2 = await phone.pairApprove(accepted2.requestId)
      assert.equal(res2.linked, false)
      assert.equal(res2.reason, 'vault_locked')
      assert.equal(res2.rolledBack, true)

      assert.equal(tv.vaultStatus().locked, true)
      assert.equal(tv.vaultStatus().channelKey, oldChannel)
      const lockedId = await tv.identity()
      assert.equal(lockedId.vaultLocked, true)
      assert.equal(lockedId.epochKey, undefined)
      assert.equal(lockedId.accessUri, undefined)

      tv.unlockVault({ passphrase: 'tv-vault-passphrase' })
      assert.equal(tv.status().channel, oldChannel)
      assert.equal((await tv.identity()).channel, oldChannel)
      assert.equal(tv.vaultStatus().channelKey, oldChannel)

      // Locked Phone rejects pairAccept immediately with vault_locked
      phone.setupVault({ passphrase: 'phone-vault-passphrase', iterations: 10_000 })
      phone.lockVault()
      const s3 = tv.pairStart({ mode: 'candidate', deviceName: 'Vault TV' })
      await assert.rejects(
        () => phone.pairAccept({ uri: s3.qrPayload, phoneName: 'Locked Phone' }),
        (err) => err?.code === 'vault_locked'
      )
    } finally {
      if (tvSrv) await new Promise((resolve) => tvSrv.close(() => resolve()))
      await Promise.allSettled([tv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '7. Pre-switch channelKey mismatch never calls switchMasterSeed; post-switch verifyLink failure rolls back guest identity.json',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-mismatch-tv-'))
    const dirGuest = mkdtempSync(join(tmpdir(), 'pt-cand-verifyfail-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-mismatch-phone-'))
    let tv = null
    let guestTv = null
    let phone = null
    try {
      tv = await createNode({
        storage: dirTv,
        mnemonic: PHRASE_TV_OLD,
        found: true,
        bootstrap: testnet.bootstrap
      })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        found: true,
        bootstrap: testnet.bootstrap
      })
      const oldChannel = tv.status().channel
      const oldIdentityFile = readFileSync(join(dirTv, 'identity.json'), 'utf8')
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      const started = tv.pairStart({ mode: 'candidate', deviceName: 'Mismatch TV' })
      const phoneSeedHex = b4a.toString(mnemonicToMasterSeed(PHRASE_PHONE), 'hex')
      const phoneDerived = deriveIdentityFromSeed(phoneSeedHex)
      try {
        const res = await sendRawCandidateDeliver(phone, tv, started.qrPayload, {
          masterSeed: phoneSeedHex,
          channelKey: 'ff'.repeat(32),
          accountKey: phoneDerived.accountKey,
          inviterName: 'Owner Phone'
        })
        assert.equal(res.linked, false)
        assert.equal(res.reason, 'channel_mismatch')
        assert.equal(res.rolledBack, false)
      } finally {
        phoneDerived.zeroize()
      }
      assert.equal(
        tvEvents.some((e) => e.type === 'reopening'),
        false
      )
      assert.ok(
        tvEvents.some(
          (e) => e.type === 'failed' && e.reason === 'channel_mismatch' && e.rolledBack === false
        )
      )
      assert.equal(tv.status().channel, oldChannel)
      assert.equal(readFileSync(join(dirTv, 'identity.json'), 'utf8'), oldIdentityFile)

      guestTv = await createNode({ storage: dirGuest, guest: true, bootstrap: testnet.bootstrap })
      const guestEvents = []
      guestTv.onPairEvent((ev) => guestEvents.push(ev))
      const s2 = guestTv.pairStart({
        mode: 'candidate',
        deviceName: 'Verify Fail TV',
        verifyLink: async () => ({ linked: false, reason: 'channel_unreachable' })
      })
      const acc2 = await phone.pairAccept({
        uri: s2.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 15_000
      })
      const res2 = await phone.pairApprove(acc2.requestId)
      assert.equal(res2.linked, false)
      assert.equal(res2.reason, 'channel_unreachable')
      assert.equal(res2.rolledBack, true)
      assert.ok(
        guestEvents.some(
          (e) =>
            e.type === 'failed' &&
            e.step === 'verifying' &&
            e.reason === 'channel_unreachable' &&
            e.rolledBack === true
        )
      )
      assert.equal(existsSync(join(dirGuest, 'identity.json')), false)
      assert.equal((await guestTv.identity()).guest, true)
      assert.equal((await guestTv.identity()).mnemonicSet, false)
    } finally {
      await Promise.allSettled([tv?.close(), guestTv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirGuest, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '8. pairCancel invalidates old QR immediately so scanning an old QR fails cleanly',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-cancel-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-cancel-phone-'))
    let tv = null
    let phone = null
    try {
      tv = await createNode({ storage: dirTv, guest: true, bootstrap: testnet.bootstrap })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        found: true,
        bootstrap: testnet.bootstrap
      })

      const oldSession = tv.pairStart({ mode: 'candidate', deviceName: 'Cancel TV' })
      tv.pairCancel()
      assert.equal(tv.pairStatus().active, false)

      await phone.connectPeer(tv.peerKey)
      await assert.rejects(
        () =>
          phone.pairAccept({
            uri: oldSession.qrPayload,
            phoneName: 'Owner Phone',
            timeoutMs: 5_000
          }),
        /not currently accepting|refused|expired|invalid_session/i
      )

      const freshSession = tv.pairStart({ mode: 'candidate', deviceName: 'Cancel TV' })
      assert.notEqual(freshSession.sessionId, oldSession.sessionId)
      await assert.rejects(
        () =>
          phone.pairAccept({
            uri: oldSession.qrPayload,
            phoneName: 'Owner Phone',
            timeoutMs: 5_000
          }),
        /invalid_session/i
      )

      // Positive control: fresh QR succeeds cleanly.
      const acc = await phone.pairAccept({
        uri: freshSession.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 10_000
      })
      assert.equal(acc.sasCode, tv.pairStatus().sasCode)
      const linked = await phone.pairApprove(acc.requestId)
      assert.equal(linked.linked, true)
    } finally {
      await Promise.allSettled([tv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '9. MAX_VALID_OFFERS=1: a 2nd valid offer (same or different ownerPub) is rejected and kills/zeroizes the active session',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-maxoffer-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-maxoffer-phone-'))
    let tv = null
    let phone = null
    let ctrl = null
    try {
      tv = await createNode({ storage: dirTv, guest: true, bootstrap: testnet.bootstrap })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        found: true,
        bootstrap: testnet.bootstrap
      })
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      const started = tv.pairStart({ mode: 'candidate', deviceName: 'One-Offer TV' })
      const parsed = parsePairCandidateInvite(started.qrPayload)
      const keys = derivePairCandidateKeys(parsed.candidateSecret)
      const conn = await phone.connectPeer(tv.peerKey)
      ctrl = await openChannel(
        conn,
        {
          spec: PAIR_CANDIDATE,
          label: 'DevicePairCandidate',
          refused: 'refused',
          duplicate: 'duplicate',
          timedOut: 'timedOut'
        },
        10_000
      )

      const ownerPub = phone.swarm.keyPair.publicKey
      const tvPub = conn.remotePublicKey

      // 1st valid offer succeeds.
      const c1 = computePairNonceCommit(randomBytes(32))
      const m1 = computePairCandidateOfferMac(keys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceOCommit: c1,
        phoneName: 'Phone 1'
      })
      const ack1 = await ctrl.call(
        'offer',
        { sessionId: parsed.sessionId, ownerPub, nonceOCommit: c1, mac: m1, phoneName: 'Phone 1' },
        5_000
      )
      assert.equal(ack1.accepted, true)
      assert.equal(tv.pairStatus().active, true)

      // 2nd valid offer on the same session must be rejected AND invalidate the active session immediately.
      const c2 = computePairNonceCommit(randomBytes(32))
      const m2 = computePairCandidateOfferMac(keys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceOCommit: c2,
        phoneName: 'Phone 1 Retry'
      })
      // Either structured offer_limit_exceeded or channel close after host endActive is an immediate abort.
      let ack2 = null
      try {
        ack2 = await ctrl.call(
          'offer',
          {
            sessionId: parsed.sessionId,
            ownerPub,
            nonceOCommit: c2,
            mac: m2,
            phoneName: 'Phone 1 Retry'
          },
          5_000
        )
      } catch (err) {
        assert.match(err.message, /closed/i)
      }
      if (ack2) {
        assert.equal(ack2.accepted, false)
        assert.equal(ack2.error, 'offer_limit_exceeded')
      }
      assert.equal(tv.pairStatus().active, false, '2nd valid offer must end the active session')
      assert.ok(
        tvEvents.some((e) => e.type === 'failed' && e.reason === 'offer_limit_exceeded'),
        'host must emit failed(offer_limit_exceeded)'
      )
    } finally {
      ctrl?.close()
      await Promise.allSettled([tv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '10. Wire field byte caps (phoneName/deviceName/ciphertext) and unrevealed peer timeout are strictly enforced',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-caps-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-caps-phone-'))
    let tv = null
    let phone = null
    let ctrl = null
    let fakeCtrlHost = null
    try {
      tv = await createNode({ storage: dirTv, guest: true, bootstrap: testnet.bootstrap })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        found: true,
        bootstrap: testnet.bootstrap
      })
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      // (a) Oversize phoneName (> 128 bytes) rejected cleanly by host.
      const s1 = tv.pairStart({ mode: 'candidate', deviceName: 'Caps TV', revealTimeoutMs: 250 })
      const p1 = parsePairCandidateInvite(s1.qrPayload)
      const k1 = derivePairCandidateKeys(p1.candidateSecret)
      const conn = await phone.connectPeer(tv.peerKey)
      ctrl = await openChannel(
        conn,
        {
          spec: PAIR_CANDIDATE,
          label: 'DevicePairCandidate',
          refused: 'refused',
          duplicate: 'duplicate',
          timedOut: 'timedOut'
        },
        10_000
      )
      const ownerPub = phone.swarm.keyPair.publicKey
      const tvPub = conn.remotePublicKey
      const c1 = computePairNonceCommit(randomBytes(32))
      const resBigName = await ctrl.call(
        'offer',
        {
          sessionId: p1.sessionId,
          ownerPub,
          nonceOCommit: c1,
          mac: b4a.alloc(32),
          phoneName: 'A'.repeat(PAIR_CANDIDATE_MAX_NAME_BYTES + 1)
        },
        5_000
      )
      assert.equal(resBigName.accepted, false)
      assert.equal(resBigName.error, 'name_too_long')

      // (b) Accepted-but-unrevealed peer times out after revealTimeoutMs and closes session cleanly.
      const validMac = computePairCandidateOfferMac(k1.inviteAuthKey, {
        sessionId: p1.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceOCommit: c1,
        phoneName: 'Slow Phone'
      })
      const offerAck = await ctrl.call(
        'offer',
        {
          sessionId: p1.sessionId,
          ownerPub,
          nonceOCommit: c1,
          mac: validMac,
          phoneName: 'Slow Phone'
        },
        5_000
      )
      assert.equal(offerAck.accepted, true)
      await waitFor(() => !tv.pairStatus().active, {
        timeoutMs: 3_000,
        label: 'unrevealed offer times out and closes session'
      })
      assert.ok(tvEvents.some((e) => e.type === 'failed' && e.reason === 'reveal_timeout'))
      ctrl.close()
      ctrl = null

      // (c) Oversize ciphertext (> 4096 bytes) rejected cleanly by host.
      const s2 = tv.pairStart({ mode: 'candidate', deviceName: 'Caps TV' })
      const bigCtRes = await sendRawCandidateDeliver(
        phone,
        tv,
        s2.qrPayload,
        null,
        b4a.alloc(PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES + 1, 0xab)
      )
      assert.equal(bigCtRes.linked, false)
      assert.equal(bigCtRes.reason, 'ciphertext_too_large')
      assert.equal(bigCtRes.rolledBack, false)

      // (d) Oversize deviceName (> 128 bytes) in TV offer-ack rejected cleanly by dialer.
      const fakeKeyPair = NoiseSecretStream.keyPair()
      const dialerKeyPair = NoiseSecretStream.keyPair()
      const dirFakeDialer = mkdtempSync(join(tmpdir(), 'pt-cand-bigdev-'))
      try {
        const dialerId = createIdentity({ storage: dirFakeDialer, mnemonic: PHRASE_PHONE })
        const [sa, sb] = await noisePair(fakeKeyPair, dialerKeyPair)
        const inv = createPairCandidateInvite({
          peerKey: b4a.toString(fakeKeyPair.publicKey, 'hex')
        })
        fakeCtrlHost = serveChannel(sa, {
          spec: PAIR_CANDIDATE,
          label: 'BigDevHost',
          handlers: {
            offer() {
              return {
                accepted: true,
                nonceC: randomBytes(32),
                mac: b4a.alloc(32),
                deviceName: 'T'.repeat(PAIR_CANDIDATE_MAX_NAME_BYTES + 1),
                error: ''
              }
            }
          }
        })
        const dialer = candDialerMod.createCandidateDialer(
          {
            identity: dialerId,
            net: {
              swarm: {
                keyPair: dialerKeyPair,
                join: () => ({
                  refresh: () => Promise.resolve(),
                  destroy: () => Promise.resolve()
                }),
                joinPeer: () => {}
              },
              lan: null,
              peerConns: new Set([sb]),
              connListeners: new Set(),
              joinLanTopic: () => {},
              leaveLanTopic: () => {}
            },
            life: { closing: false },
            update: () => {}
          },
          { notify: () => {}, emitEvent: () => {} }
        )
        await assert.rejects(
          () => dialer.accept({ uri: inv.qrPayload, phoneName: 'Phone', timeoutMs: 5_000 }),
          (err) => err?.code === 'name_too_long'
        )
        dialer.close()
        sa.destroy()
        sb.destroy()
      } finally {
        fakeCtrlHost?.()
        rmSync(dirFakeDialer, { recursive: true, force: true })
      }
    } finally {
      ctrl?.close()
      await Promise.allSettled([tv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '11. Stale guest:true on an already-seeded node never hides the existing seed or channel',
  { timeout: 60_000 },
  async () => {
    requireCandidateModules()
    const dir = mkdtempSync(join(tmpdir(), 'pt-stale-guest-'))
    let node1 = null
    let node2 = null
    try {
      node1 = await createNode({
        storage: dir,
        mnemonic: PHRASE_TV_OLD,
        found: true,
        bootstrap: []
      })
      const originalChannel = node1.status().channel
      assert.equal(node1.status().guest, false)
      assert.equal(node1.status().writable, true)
      await node1.close()
      node1 = null

      node2 = await createNode({ storage: dir, guest: true, bootstrap: [] })
      assert.equal(node2.status().guest, false, 'stale guest:true must not hide an existing seed')
      assert.equal(node2.status().channel, originalChannel)
      assert.equal(node2.status().writable, true)
      const id = await node2.identity()
      assert.equal(id.guest, false)
      assert.equal(id.channel, originalChannel)
      assert.equal(id.mnemonicSet, true)
    } finally {
      await Promise.allSettled([node1?.close(), node2?.close()])
      rmSync(dir, { recursive: true, force: true })
    }
  }
)

test(
  '12. Buffer zeroization and topic-leave verification on cancel, phone deny, and TTL timeout',
  { timeout: 30_000 },
  async () => {
    requireCandidateModules()
    const dirHost = mkdtempSync(join(tmpdir(), 'pt-zero-host-'))
    const dirDialer = mkdtempSync(join(tmpdir(), 'pt-zero-dialer-'))
    const hostId = createIdentity({ storage: dirHost, guest: true })
    const dialerId = createIdentity({ storage: dirDialer, mnemonic: PHRASE_PHONE })
    const hostKeyPair = NoiseSecretStream.keyPair()
    const dialerKeyPair = NoiseSecretStream.keyPair()

    const hostTopics = []
    const hostLanLeft = []
    const hostPeerConns = new Set()
    const hostConnListeners = new Set()
    const hostNet = {
      swarm: {
        keyPair: hostKeyPair,
        join(topic) {
          const rec = { topic: b4a.from(topic), destroyed: false }
          hostTopics.push(rec)
          return {
            refresh: () => Promise.resolve(),
            destroy: () => {
              rec.destroyed = true
              return Promise.resolve()
            }
          }
        }
      },
      lan: null,
      peerConns: hostPeerConns,
      connListeners: hostConnListeners,
      joinLanTopic: () => {},
      leaveLanTopic: (name) => hostLanLeft.push(name)
    }

    const dialerPeerConns = new Set()
    const dialerConnListeners = new Set()
    const dialerTopics = []
    const dialerLanJoined = []
    const dialerLanLeft = []
    const dialerNet = {
      swarm: {
        keyPair: dialerKeyPair,
        join(topic) {
          const rec = { topic: b4a.from(topic), destroyed: false }
          dialerTopics.push(rec)
          return {
            refresh: () => Promise.resolve(),
            destroy: () => {
              rec.destroyed = true
              return Promise.resolve()
            }
          }
        },
        joinPeer: () => {}
      },
      lan: null,
      peerConns: dialerPeerConns,
      connListeners: dialerConnListeners,
      joinLanTopic: (name) => dialerLanJoined.push(name),
      leaveLanTopic: (name) => dialerLanLeft.push(name)
    }

    const host = candHostMod.createCandidateHost(
      { identity: hostId, net: hostNet, life: { closing: false }, update: () => {} },
      { notify: () => {}, emitEvent: () => {} }
    )
    const dialer = candDialerMod.createCandidateDialer(
      { identity: dialerId, net: dialerNet, life: { closing: false }, update: () => {} },
      { notify: () => {}, emitEvent: () => {} }
    )

    const origMemzero = sodium.sodium_memzero
    const zeroedBufs = []
    sodium.sodium_memzero = (buf) => {
      zeroedBufs.push(buf)
      return origMemzero(buf)
    }

    const allZero = (buf) => buf.every((b) => b === 0)
    let sa = null
    let sb = null
    try {
      // (a) pairCancel leaves QR topic AND zeroizes all 3 host secret/key buffers.
      zeroedBufs.length = 0
      hostTopics.length = 0
      hostLanLeft.length = 0
      host.start({ deviceName: 'Zero TV' })
      assert.equal(hostTopics.length, 1, 'QR-only host must join exactly 1 pair topic')
      host.cancel('user_cancelled')
      assert.equal(
        hostTopics.every((t) => t.destroyed),
        true
      )
      assert.ok(hostLanLeft.includes('pair-cand:host'))
      assert.ok(
        zeroedBufs.length >= 3,
        `expected >=3 zeroized host buffers on cancel, got ${zeroedBufs.length}`
      )
      assert.equal(zeroedBufs.every(allZero), true)

      // (b) Phone deny destroys dialer & host topics AND zeroizes all secret/key/nonce buffers.
      zeroedBufs.length = 0
      hostTopics.length = 0
      dialerTopics.length = 0
      dialerLanJoined.length = 0
      dialerLanLeft.length = 0
      const started = host.start({ deviceName: 'Zero TV' })
      ;[sa, sb] = await noisePair(hostKeyPair, dialerKeyPair)
      hostPeerConns.add(sa)
      for (const fn of hostConnListeners) fn(sa)
      dialerPeerConns.add(sb)
      for (const fn of dialerConnListeners) fn(sb)

      const acc = await dialer.accept({
        uri: started.qrPayload,
        phoneName: 'Zero Phone',
        timeoutMs: 5_000
      })
      assert.equal(acc.sasCode, host.status().sasCode)
      dialer.deny(acc.requestId)
      await waitFor(() => !host.status(), { label: 'host ends session on deny' })
      assert.equal(
        hostTopics.every((t) => t.destroyed),
        true
      )
      assert.equal(
        dialerTopics.every((t) => t.destroyed),
        true
      )
      // The dial released the very LAN hold it took, and only that one.
      assert.equal(dialerLanJoined.length, 1, 'the accept takes one LAN hold')
      assert.match(dialerLanJoined[0], /^pair-cand:dial:\d+$/)
      assert.deepEqual(dialerLanLeft, dialerLanJoined)
      assert.ok(
        zeroedBufs.length >= 10,
        `expected >=10 zeroized buffers across host+dialer on deny, got ${zeroedBufs.length}`
      )
      assert.equal(zeroedBufs.every(allZero), true)

      // (c) TTL timeout destroys topic AND zeroizes all host secret/key buffers.
      zeroedBufs.length = 0
      hostTopics.length = 0
      hostLanLeft.length = 0
      host.start({ deviceName: 'Timeout TV', ttlMs: 1_000 })
      await waitFor(() => !host.status(), { timeoutMs: 3_000, label: 'host TTL timeout' })
      assert.equal(
        hostTopics.every((t) => t.destroyed),
        true
      )
      assert.ok(hostLanLeft.includes('pair-cand:host'))
      assert.ok(
        zeroedBufs.length >= 3,
        `expected >=3 zeroized host buffers on timeout, got ${zeroedBufs.length}`
      )
      assert.equal(zeroedBufs.every(allZero), true)
    } finally {
      sodium.sodium_memzero = origMemzero
      sa?.destroy()
      sb?.destroy()
      host.close()
      dialer.close()
      rmSync(dirHost, { recursive: true, force: true })
      rmSync(dirDialer, { recursive: true, force: true })
    }
  }
)

test(
  '13. Connection drop mid-deliver (between deliver and result) emits exactly one terminal event and keeps identity consistent',
  { timeout: 30_000 },
  async () => {
    requireCandidateModules()
    const runDropScenario = async ({ verifyShouldPass }) => {
      const dirHost = mkdtempSync(join(tmpdir(), 'pt-drop-host-'))
      const dirDialer = mkdtempSync(join(tmpdir(), 'pt-drop-dialer-'))
      const hostId = createIdentity({ storage: dirHost, guest: true })
      const dialerId = createIdentity({ storage: dirDialer, mnemonic: PHRASE_PHONE })
      const hostKeyPair = NoiseSecretStream.keyPair()
      const dialerKeyPair = NoiseSecretStream.keyPair()
      const makeNet = (keyPair) => ({
        swarm: {
          keyPair,
          join: () => ({ refresh: () => Promise.resolve(), destroy: () => Promise.resolve() }),
          joinPeer: () => {}
        },
        lan: null,
        peerConns: new Set(),
        connListeners: new Set(),
        joinLanTopic: () => {},
        leaveLanTopic: () => {}
      })
      const hostNet = makeNet(hostKeyPair)
      const dialerNet = makeNet(dialerKeyPair)
      const hostEvents = []
      const host = candHostMod.createCandidateHost(
        { identity: hostId, net: hostNet, life: { closing: false }, update: () => {} },
        { notify: () => {}, emitEvent: (ev) => hostEvents.push(ev) }
      )
      const dialer = candDialerMod.createCandidateDialer(
        { identity: dialerId, net: dialerNet, life: { closing: false }, update: () => {} },
        { notify: () => {}, emitEvent: () => {} }
      )

      let sa = null
      let sb = null
      try {
        let sawCloseMidDeliver = false
        const started = host.start({
          deviceName: 'Drop Race TV',
          verifyLink: async () => {
            // Destroy peer connection between deliver and result, and wait for host's socket
            // close event to fire so serveCandidateOnConn.onClose runs while handleDeliver is in flight.
            const closed = new Promise((resolve) => {
              if (sa.destroyed) return resolve()
              sa.once('close', resolve)
            })
            sb.destroy()
            sa.destroy()
            await closed
            await new Promise((r) => setTimeout(r, 25))
            sawCloseMidDeliver = true
            return verifyShouldPass
              ? { linked: true }
              : { linked: false, reason: 'mid_deliver_verify_failed' }
          }
        })
        ;[sa, sb] = await noisePair(hostKeyPair, dialerKeyPair)
        hostNet.peerConns.add(sa)
        for (const fn of hostNet.connListeners) fn(sa)
        dialerNet.peerConns.add(sb)
        for (const fn of dialerNet.connListeners) fn(sb)

        const acc = await dialer.accept({
          uri: started.qrPayload,
          phoneName: 'Drop Phone',
          timeoutMs: 5_000
        })
        assert.equal(acc.sasCode, host.status().sasCode)

        // Phone's pairApprove may reject/fail because the connection drops before result returns.
        await dialer.approve(acc.requestId).catch(() => {})
        await waitFor(() => !host.status() && sawCloseMidDeliver, {
          timeoutMs: 5_000,
          label: 'host finishes deliver after mid-deliver disconnect'
        })
        await new Promise((r) => setTimeout(r, 25))

        const terminalEvents = hostEvents.filter((e) => e.type === 'linked' || e.type === 'failed')
        assert.equal(
          terminalEvents.length,
          1,
          `expected exactly 1 terminal event, got ${JSON.stringify(terminalEvents)}`
        )

        if (verifyShouldPass) {
          assert.equal(terminalEvents[0].type, 'linked')
          assert.equal(hostId.isGuest(), false)
          assert.equal(hostId.idVault?.channelKey, dialerId.idVault.channelKey)
          assert.equal(hostId.idVault?.accountKey, dialerId.idVault.accountKey)
          const disk = JSON.parse(readFileSync(join(dirHost, 'identity.json'), 'utf8'))
          assert.equal(disk.masterSeed, b4a.toString(mnemonicToMasterSeed(PHRASE_PHONE), 'hex'))
        } else {
          assert.equal(terminalEvents[0].type, 'failed')
          assert.equal(terminalEvents[0].reason, 'mid_deliver_verify_failed')
          assert.equal(terminalEvents[0].step, 'verifying')
          assert.equal(terminalEvents[0].rolledBack, true)
          assert.equal(hostId.isGuest(), true)
          assert.equal(hostId.idVault, null)
          assert.equal(existsSync(join(dirHost, 'identity.json')), false)
        }
      } finally {
        sa?.destroy()
        sb?.destroy()
        host.close()
        dialer.close()
        rmSync(dirHost, { recursive: true, force: true })
        rmSync(dirDialer, { recursive: true, force: true })
      }
    }

    await runDropScenario({ verifyShouldPass: true })
    await runDropScenario({ verifyShouldPass: false })
  }
)
