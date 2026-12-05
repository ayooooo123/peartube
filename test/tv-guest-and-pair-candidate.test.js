// Tests for TV First-Run Guest Boot (`opts.guest = true`) and Reverse-Direction
// Candidate QR Pairing (`peartube/pair-candidate/v1`, phone-only SAS approval).
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import b4a from 'b4a'
import NoiseSecretStream from '@hyperswarm/secret-stream'
import createTestnet from 'hyperdht/testnet.js'
import * as protocolsMod from '../spec/protocols.js'
import * as pairingMod from '../src/pairing.js'
import { openChannel } from '../src/control-channel.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed, generateMnemonic, mnemonicToMasterSeed } from '../src/mnemonic.js'
import { openPeerApi } from '../src/peer-api.js'
import { createPeerCommands } from '../src/peer-commands.js'
import { parseUri } from '../src/protocol.js'

const { PAIR_CANDIDATE } = protocolsMod
const {
  CANDIDATE_SHORT_ALPHABET,
  PAIR_DEFAULT_TTL_MS,
  computePairCandidateOfferMac,
  computePairRequestMac,
  computePairSasCode,
  createPairCandidateInvite,
  derivePairCandidateKeys,
  derivePairKeys,
  generateCandidateShortCode,
  normalizeCandidateShortCode,
  parsePairCandidateInvite
} = pairingMod

const PHRASE_PHONE =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const PHRASE_TV_OLD = 'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong'

function requireCandidateModules() {
  assert.ok(PAIR_CANDIDATE, 'PAIR_CANDIDATE must be exported from spec/protocols.js')
  assert.equal(PAIR_CANDIDATE.protocol, 'peartube/pair-candidate/v1')
  assert.deepEqual(
    PAIR_CANDIDATE.ops.map((o) => o.name),
    ['offer', 'deliver', 'result']
  )
  assert.equal(
    typeof createPairCandidateInvite,
    'function',
    'createPairCandidateInvite must be exported'
  )
  assert.equal(
    typeof parsePairCandidateInvite,
    'function',
    'parsePairCandidateInvite must be exported'
  )
  assert.equal(
    typeof derivePairCandidateKeys,
    'function',
    'derivePairCandidateKeys must be exported'
  )
  assert.equal(
    typeof generateCandidateShortCode,
    'function',
    'generateCandidateShortCode must be exported'
  )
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

      // Reuses receiver/transport keyPair and never writes identity.json or account-store.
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

      // ctx.channel, HTTP, /v1/external/*, /v1/discover/*, and peerCommands all keep working in guest mode.
      peerApi = await openPeerApi({
        node: guestNode,
        storage: dir,
        preferredPort: 0,
        allowPrivateUrls: true
      })
      await peerApi.ready
      const extCfgRes = await fetch(`${peerApi.url}/v1/external/config`)
      assert.equal(extCfgRes.status, 200)
      const discRes = await fetch(`${peerApi.url}/v1/discover/creators`)
      assert.equal(discRes.status, 200)
      const cmds = createPeerCommands(() => peerApi.state)
      const cmdId = await cmds.dispatchControl('identity.get')
      assert.equal(cmdId.guest, true)

      // Guest can publish a local blob into channel:guest without mutating identity.json.
      await guestNode.publish(
        { id: 'imdb:tt0000901', title: 'Guest Local Clip', file: 'guest.mp4' },
        Readable.from([b4a.from('guest-local-video-payload')])
      )
      assert.equal(existsSync(join(dir, 'identity.json')), false)

      // Guest -> Create channel: ensureVault() + reopen with guest: false, join: false + migrateLocalLibrary zero-copy.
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

test('2. Candidate QR payload & 8-char short code carry zero seed bytes, use unambiguous alphabet, and round-trip cleanly', () => {
  requireCandidateModules()
  const seedHex = b4a.toString(mnemonicToMasterSeed(PHRASE_PHONE), 'hex')
  const tvKey = 'cd'.repeat(32)

  // Verify unambiguous alphabet excludes 0/O/1/I/L across 200 generated codes.
  assert.doesNotMatch(CANDIDATE_SHORT_ALPHABET, /[0O1IL]/)
  for (let i = 0; i < 200; i++) {
    const code = generateCandidateShortCode()
    assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/)
    assert.doesNotMatch(code, /[0O1IL]/)
    assert.equal(normalizeCandidateShortCode(code.toLowerCase().replace('-', ' ')), code)
  }
  assert.equal(normalizeCandidateShortCode('0ABC-DEFG'), null)
  assert.equal(normalizeCandidateShortCode('OABC-DEFG'), null)
  assert.equal(normalizeCandidateShortCode('1ABC-DEFG'), null)
  assert.equal(normalizeCandidateShortCode('IABC-DEFG'), null)
  assert.equal(normalizeCandidateShortCode('LABC-DEFG'), null)

  const sid = b4a.alloc(16, 0x22)
  const sec = b4a.alloc(32, 0x44)
  const inv = createPairCandidateInvite({
    sessionId: sid,
    candidateSecret: sec,
    peerKey: tvKey,
    lanHost: '192.168.1.42',
    lanPort: 45123
  })
  assert.ok(inv.qrPayload.startsWith('peartube://pair/'))
  assert.ok(inv.qrPayload.includes('?m=c&'))
  assert.ok(inv.qrPayload.includes(`pk=${tvKey}`))
  assert.ok(inv.qrPayload.includes('lan=192.168.1.42%3A45123'))
  assert.equal(inv.qrPayload.includes(seedHex), false)
  assert.equal(inv.qrPayload.includes('abandon'), false)
  assert.equal(inv.shortCode.includes(seedHex.slice(0, 8)), false)

  const parsedUri = parseUri(inv.qrPayload)
  assert.equal(parsedUri.action, 'pair')
  assert.equal(parsedUri.mode, 'candidate')
  assert.equal(parsedUri.peerKey, tvKey)
  assert.equal(parsedUri.lanHost, '192.168.1.42')
  assert.equal(parsedUri.lanPort, 45123)

  const fromQr = parsePairCandidateInvite(inv.qrPayload)
  assert.equal(fromQr.via, 'qr')
  assert.ok(b4a.equals(fromQr.sessionId, sid))
  assert.ok(b4a.equals(fromQr.candidateSecret, sec))
  assert.equal(fromQr.peerKey, tvKey)

  const fromShort = parsePairCandidateInvite(inv.shortCode.toLowerCase())
  assert.equal(fromShort.via, 'shortCode')
  assert.equal(fromShort.shortCode, inv.shortCode)
  assert.equal(fromShort.sessionId.byteLength, 16)
  assert.equal(fromShort.candidateSecret.byteLength, 32)

  // Reject v1 inviter URI that lacks m=c.
  const v1Uri = `peartube://pair/${inv.qrPayload.split('peartube://pair/')[1].split('?')[0]}?pk=${tvKey}`
  assert.throws(() => parsePairCandidateInvite(v1Uri), /m=c/)

  // Verify candidate 4-digit SAS is domain-separated from v1 SAS.
  const candKeys = derivePairCandidateKeys(sec)
  const v1Keys = derivePairKeys(sec)
  const pubA = b4a.alloc(32, 0xaa)
  const pubB = b4a.alloc(32, 0xbb)
  const nC = b4a.alloc(32, 0xcc)
  const nO = b4a.alloc(32, 0xdd)
  const candSas = computePairSasCode(candKeys.inviteAuthKey, {
    sessionId: sid,
    candidatePub: pubA,
    ownerPub: pubB,
    nonceC: nC,
    nonceO: nO
  })
  const v1Sas = computePairSasCode(v1Keys.inviteAuthKey, {
    sessionId: sid,
    candidatePub: pubA,
    inviterPub: pubB,
    nonceC: nC
  })
  assert.match(candSas, /^\d{4}$/)
  assert.match(v1Sas, /^\d{4}$/)
  assert.notEqual(candSas, v1Sas)
})

test(
  '3. End-to-end peartube/pair-candidate/v1 (QR + short code + HTTP): phone-only SAS approval links guest TV and transitions cleanly',
  { timeout: 90_000 },
  async () => {
    requireCandidateModules()
    const testnet = await createTestnet(3)
    const dirTv = mkdtempSync(join(tmpdir(), 'pt-cand-tv-'))
    const dirPhone = mkdtempSync(join(tmpdir(), 'pt-cand-phone-'))
    const dirTvShort = mkdtempSync(join(tmpdir(), 'pt-cand-tv-short-'))
    let tv = null
    let phone = null
    let tvShort = null
    let tvSrv = null
    try {
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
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

      // Boot TV in guest mode and verify HTTP /v1/pair/start with mode: 'candidate'.
      tv = await createNode({ storage: dirTv, guest: true, bootstrap: testnet.bootstrap })
      await tv.publish(
        { id: 'imdb:tt0000888', title: 'TV Guest Clip', file: 'tv-guest.mp4' },
        Readable.from([b4a.from('tv-guest-video-bytes')])
      )
      assert.equal(existsSync(join(dirTv, 'identity.json')), false)
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      tvSrv = createApi({ node: tv, apiToken: 'tv-tok' })
      await new Promise((resolve) => tvSrv.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${tvSrv.address().port}`
      const auth = { authorization: 'Bearer tv-tok', 'content-type': 'application/json' }

      const beforeStart = Date.now()
      const started = await (
        await fetch(`${base}/v1/pair/start`, {
          method: 'POST',
          headers: auth,
          body: JSON.stringify({ mode: 'candidate', deviceName: 'Living Room TV' })
        })
      ).json()
      assert.equal(started.active, true)
      assert.equal(started.mode, 'candidate')
      assert.ok(started.qrPayload.startsWith('peartube://pair/'))
      assert.ok(started.qrPayload.includes('m=c'))
      assert.ok(started.qrSvg.includes('<svg'))
      assert.match(started.shortCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/)
      assert.ok(started.expiresAt >= beforeStart + PAIR_DEFAULT_TTL_MS - 5_000)

      // Phone scans QR -> sends offer -> both compute matching 4-digit SAS.
      const accepted = await phone.pairAccept({
        uri: started.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 20_000
      })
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

      // Phone-only approval (NO TV remote approve call needed!) triggers deliver -> TV verifies & links.
      const approved = await phone.pairApprove(accepted.requestId)
      assert.equal(approved.linked, true)
      assert.equal(approved.approved, true)
      assert.equal(approved.reason, '')
      assert.equal(approved.rolledBack, false)

      const types = tvEvents.map((e) => e.type)
      for (const expected of [
        'phoneConnected',
        'sas',
        'reopening',
        'verifying',
        'refreshing',
        'linked'
      ]) {
        assert.ok(
          types.includes(expected),
          `TV must emit ${expected} event (got: ${types.join(', ')})`
        )
      }
      assert.ok(types.indexOf('reopening') < types.indexOf('verifying'))
      assert.ok(types.indexOf('verifying') < types.indexOf('refreshing'))
      assert.ok(types.indexOf('refreshing') < types.indexOf('linked'))
      assert.equal(tv.pairStatus().active, false)

      // Reopen TV with guest: false, join: true on SAME storage dir (reads persisted seed from identity.json).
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

      // Migrate guest blob zero-copy into the linked owner channel (and verify cleanupGhosts support).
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

      // Also verify 8-char short code end-to-end without QR or peerKey hint (plus HTTP /v1/pair/accept & /v1/pair/approve).
      tvShort = await createNode({ storage: dirTvShort, guest: true, bootstrap: testnet.bootstrap })
      const phoneSrv = createApi({ node: phone, apiToken: 'phone-tok' })
      await new Promise((resolve) => phoneSrv.listen(0, '127.0.0.1', resolve))
      try {
        const phoneBase = `http://127.0.0.1:${phoneSrv.address().port}`
        const phoneAuth = { authorization: 'Bearer phone-tok', 'content-type': 'application/json' }
        const startedShort = tvShort.pairStart({ mode: 'candidate', deviceName: 'Bedroom TV' })
        const acceptedShort = await (
          await fetch(`${phoneBase}/v1/pair/accept`, {
            method: 'POST',
            headers: phoneAuth,
            body: JSON.stringify({
              code: startedShort.shortCode,
              phoneName: 'Owner Phone',
              timeoutMs: 25_000
            })
          })
        ).json()
        assert.equal(acceptedShort.sasCode, tvShort.pairStatus().sasCode)
        const resShort = await (
          await fetch(`${phoneBase}/v1/pair/approve`, {
            method: 'POST',
            headers: phoneAuth,
            body: JSON.stringify({ requestId: acceptedShort.requestId })
          })
        ).json()
        assert.equal(resShort.linked, true)
      } finally {
        await new Promise((resolve) => phoneSrv.close(() => resolve()))
      }
    } finally {
      if (tvSrv) await new Promise((resolve) => tvSrv.close(() => resolve()))
      await Promise.allSettled([tv?.close(), phone?.close(), tvShort?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
      rmSync(dirTvShort, { recursive: true, force: true })
    }
  }
)

test(
  '4. Bad candidateSecret, tampered MAC, and v1-labeled MAC replay are rejected with old identity unchanged',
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
        bootstrap: testnet.bootstrap
      })
      attacker = await createNode({
        storage: dirAttacker,
        mnemonic: generateMnemonic(12),
        bootstrap: testnet.bootstrap
      })
      const oldChannel = tv.status().channel
      const oldIdentityFile = readFileSync(join(dirTv, 'identity.json'), 'utf8')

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
      const ownerPub = attacker.swarm.keyPair.publicKey
      const tvPub = conn.remotePublicKey

      // (a) Wrong candidateSecret
      const wrongKeys = derivePairCandidateKeys(b4a.alloc(32, 0x99))
      const wrongMac = computePairCandidateOfferMac(wrongKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceO,
        phoneName: 'Bad Secret'
      })
      const resWrong = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceO,
          mac: wrongMac,
          phoneName: 'Bad Secret'
        },
        5_000
      )
      assert.equal(resWrong.accepted, false)
      assert.equal(resWrong.error, 'auth_failed')

      // (b) Tampered MAC (flip 1 bit of valid candidate MAC)
      const realKeys = derivePairCandidateKeys(parsed.candidateSecret)
      const goodMac = computePairCandidateOfferMac(realKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        ownerPub,
        candidatePub: tvPub,
        nonceO,
        phoneName: 'Tampered'
      })
      const tamperedMac = b4a.from(goodMac)
      tamperedMac[0] ^= 0x01
      const resTampered = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceO,
          mac: tamperedMac,
          phoneName: 'Tampered'
        },
        5_000
      )
      assert.equal(resTampered.accepted, false)
      assert.equal(resTampered.error, 'auth_failed')

      // (c) v1-labeled MAC replay (using peartube/pair/v1 key derivation & request MAC label)
      const v1Keys = derivePairKeys(parsed.candidateSecret)
      const v1Mac = computePairRequestMac(v1Keys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        candidatePub: ownerPub,
        inviterPub: tvPub,
        nonceC: nonceO,
        deviceName: 'V1 Replay'
      })
      const resV1 = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceO,
          mac: v1Mac,
          phoneName: 'V1 Replay'
        },
        5_000
      )
      assert.equal(resV1.accepted, false)
      assert.equal(resV1.error, 'auth_failed')

      // Also verify v1 MAC computed even with candidate inviteAuthKey fails due to 'cand' offer label.
      const v1LabelMac = computePairRequestMac(realKeys.inviteAuthKey, {
        sessionId: parsed.sessionId,
        candidatePub: ownerPub,
        inviterPub: tvPub,
        nonceC: nonceO,
        deviceName: 'V1 Label Replay'
      })
      const resV1Label = await ctrl.call(
        'offer',
        {
          sessionId: parsed.sessionId,
          ownerPub,
          nonceO,
          mac: v1LabelMac,
          phoneName: 'V1 Label Replay'
        },
        5_000
      )
      assert.equal(resV1Label.accepted, false)
      assert.equal(resV1Label.error, 'auth_failed')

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
  '5. Phone deny AND TV cancel/mismatch abort cleanly, zeroize secrets, and write no seed to disk',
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
      assert.equal(
        existsSync(join(dirTv, 'identity.json')),
        false,
        'no seed written to disk after phone deny'
      )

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
      assert.equal(
        existsSync(join(dirTv, 'identity.json')),
        false,
        'no seed written to disk after TV cancel'
      )
    } finally {
      await Promise.allSettled([tv?.close(), phone?.close(), testnet.destroy()])
      rmSync(dirTv, { recursive: true, force: true })
      rmSync(dirPhone, { recursive: true, force: true })
    }
  }
)

test(
  '6. Locked vault rejects pairStart(candidate) with vault_locked before QR; mid-flow vault lock returns linked:false with old identity unchanged',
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
        bootstrap: testnet.bootstrap
      })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        bootstrap: testnet.bootstrap
      })
      const oldChannel = tv.status().channel

      // Configure and lock vault on TV.
      tv.setupVault({ passphrase: 'tv-vault-passphrase', iterations: 10_000 })
      tv.lockVault()

      // Direct call rejects with vault_locked before generating QR.
      assert.throws(
        () => tv.pairStart({ mode: 'candidate' }),
        (err) => err?.code === 'vault_locked' && /vault_locked/.test(err.message)
      )
      assert.equal(tv.pairStatus().active, false)

      // HTTP /v1/pair/start also rejects with 423 + code: 'vault_locked'.
      tvSrv = createApi({ node: tv, apiToken: 'lock-tok' })
      await new Promise((resolve) => tvSrv.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${tvSrv.address().port}`
      const httpRes = await fetch(`${base}/v1/pair/start`, {
        method: 'POST',
        headers: { authorization: 'Bearer lock-tok', 'content-type': 'application/json' },
        body: JSON.stringify({ mode: 'candidate' })
      })
      assert.equal(httpRes.status, 423)
      const httpBody = await httpRes.json()
      assert.equal(httpBody.code, 'vault_locked')

      // Unlock TV, start candidate pairing, complete offer -> lock TV mid-flow -> Phone approves -> linked:false, rolledBack:true!
      tv.unlockVault({ passphrase: 'tv-vault-passphrase' })
      const started = tv.pairStart({ mode: 'candidate', deviceName: 'Vault TV' })
      const accepted = await phone.pairAccept({
        uri: started.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 15_000
      })
      assert.equal(accepted.sasCode, tv.pairStatus().sasCode)

      // Lock TV vault mid-flow before Phone sends deliver.
      tv.lockVault()
      const res = await phone.pairApprove(accepted.requestId)
      assert.equal(res.linked, false)
      assert.equal(res.reason, 'vault_locked')
      assert.equal(res.rolledBack, true)

      // Unlock TV again and verify old identity is completely intact.
      tv.unlockVault({ passphrase: 'tv-vault-passphrase' })
      assert.equal(tv.status().channel, oldChannel)
      assert.equal((await tv.identity()).channel, oldChannel)

      // Also verify locked Phone rejects pairAccept immediately with vault_locked.
      phone.setupVault({ passphrase: 'phone-vault-passphrase', iterations: 10_000 })
      phone.lockVault()
      const s2 = tv.pairStart({ mode: 'candidate', deviceName: 'Vault TV' })
      await assert.rejects(
        () => phone.pairAccept({ uri: s2.qrPayload, phoneName: 'Locked Phone' }),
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
  '7. channelKey mismatch and verification failure return linked:false and roll back cleanly leaving old identity untouched',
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
        bootstrap: testnet.bootstrap
      })
      phone = await createNode({
        storage: dirPhone,
        mnemonic: PHRASE_PHONE,
        bootstrap: testnet.bootstrap
      })
      const oldChannel = tv.status().channel
      const oldIdentityFile = readFileSync(join(dirTv, 'identity.json'), 'utf8')
      const tvEvents = []
      tv.onPairEvent((ev) => tvEvents.push(ev))

      // (a) Phone delivers valid seed paired with a mismatched channelKey.
      const started = tv.pairStart({ mode: 'candidate', deviceName: 'Mismatch TV' })
      const accepted = await phone.pairAccept({
        uri: started.qrPayload,
        phoneName: 'Owner Phone',
        timeoutMs: 15_000
      })
      const phoneSeedHex = b4a.toString(mnemonicToMasterSeed(PHRASE_PHONE), 'hex')
      const phoneDerived = deriveIdentityFromSeed(phoneSeedHex)
      const badChannelKey = 'ff'.repeat(32)
      try {
        const res = await phone.pairApprove(accepted.requestId, {
          overridePayload: {
            masterSeed: phoneSeedHex,
            channelKey: badChannelKey,
            accountKey: phoneDerived.accountKey,
            inviterName: 'Owner Phone'
          }
        })
        assert.equal(res.linked, false)
        assert.equal(res.reason, 'channel_mismatch')
        assert.equal(res.rolledBack, true)
      } finally {
        phoneDerived.zeroize()
      }
      assert.ok(
        tvEvents.some(
          (e) => e.type === 'failed' && e.reason === 'channel_mismatch' && e.rolledBack === true
        )
      )
      assert.equal(tv.status().channel, oldChannel)
      assert.equal(readFileSync(join(dirTv, 'identity.json'), 'utf8'), oldIdentityFile)

      // (b) Guest TV verification hook fails after switchMasterSeed -> rolls back and removes identity.json.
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
      assert.equal(
        existsSync(join(dirGuest, 'identity.json')),
        false,
        'rollback must remove newly written identity.json for guest TV'
      )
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
  '8. pairCancel invalidates old QR and short code immediately so scanning an old code fails cleanly',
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
        bootstrap: testnet.bootstrap
      })

      const oldSession = tv.pairStart({ mode: 'candidate', deviceName: 'Cancel TV' })
      tv.pairCancel()
      assert.equal(tv.pairStatus().active, false)

      // Pre-connect so the rejection is immediate rather than waiting on discovery timeout.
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

      // Even after starting a fresh candidate session on TV, scanning the OLD QR or OLD short code fails cleanly.
      const freshSession = tv.pairStart({ mode: 'candidate', deviceName: 'Cancel TV' })
      assert.notEqual(freshSession.sessionId, oldSession.sessionId)
      assert.notEqual(freshSession.shortCode, oldSession.shortCode)
      await assert.rejects(
        () =>
          phone.pairAccept({
            uri: oldSession.qrPayload,
            phoneName: 'Owner Phone',
            timeoutMs: 5_000
          }),
        /invalid_session/i
      )
      await assert.rejects(
        () =>
          phone.pairAccept({
            code: oldSession.shortCode,
            phoneName: 'Owner Phone',
            timeoutMs: 3_000
          }),
        /Timed out|Could not reach|invalid_session/i
      )

      // Positive control: the fresh QR succeeds cleanly!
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
