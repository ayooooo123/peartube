import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import createTestnet from 'hyperdht/testnet.js'
import {
  computePairRequestMac,
  computePairSasCode,
  createPairInvite,
  decryptPairPayload,
  derivePairKeys,
  derivePairSessionKey,
  encryptPairPayload,
  parsePairInvite
} from '../src/pairing.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'

const PHRASE_OWNER = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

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
    await new Promise(r => setTimeout(r, 80))
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`)
}

test('pairing primitives: URI & Crockford code roundtrip, MAC, 4-digit SAS, and payload AEAD', () => {
  const sid = b4a.alloc(16, 0x12)
  const sec = b4a.alloc(32, 0x34)
  const pk = 'ab'.repeat(32)
  const invite = createPairInvite({ sessionId: sid, inviteSecret: sec, peerKey: pk, lanHost: '10.0.10.10', lanPort: 41234 })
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
  const mac = computePairRequestMac(keys.inviteAuthKey, { sessionId: sid, candidatePub: candPub, inviterPub: invPub, nonceC, deviceName: 'Pixel 9' })
  assert.equal(mac.byteLength, 32)
  const sas = computePairSasCode(keys.inviteAuthKey, { sessionId: sid, candidatePub: candPub, inviterPub: invPub, nonceC })
  assert.match(sas, /^\d{4}$/)

  const sk = derivePairSessionKey(keys.inviteEncKey, { sessionId: sid, candidatePub: candPub, nonceC })
  const { nonce, ciphertext } = encryptPairPayload(sk, { mnemonic: PHRASE_OWNER, channelKey: pk })
  assert.equal(decryptPairPayload(sk, nonce, ciphertext).mnemonic, PHRASE_OWNER)
  assert.equal(decryptPairPayload(b4a.alloc(32, 9), nonce, ciphertext), null)
})

test('Keet blind-pairing E2E: approve matches 4-digit SAS, transfers vault, denies cleanly, and exposes HTTP + QR', async () => {
  const testnet = await createTestnet(3)
  const dirInv = mkdtempSync(join(tmpdir(), 'pt-pair-inv-'))
  const dirCand = mkdtempSync(join(tmpdir(), 'pt-pair-cand-'))
  const dirDeny = mkdtempSync(join(tmpdir(), 'pt-pair-deny-'))
  let inviter = null
  let candidate = null
  let deniedCand = null
  let srv = null
  try {
    inviter = await createNode({ storage: dirInv, mnemonic: PHRASE_OWNER, bootstrap: testnet.bootstrap })
    candidate = await createNode({ storage: dirCand, bootstrap: testnet.bootstrap })
    deniedCand = await createNode({ storage: dirDeny, bootstrap: testnet.bootstrap })

    // Pre-populate synced account state on Inviter before pairing.
    await inviter.accountPut('watch:imdb:tt0110912', { key: 'imdb:tt0110912', id: 'imdb:tt0110912', positionMs: 321_000, durationMs: 9_240_000, updatedAt: 5000 })

    // Test HTTP /v1/pair/* endpoints on Inviter (including QR SVG generation & auth guard).
    srv = createApi({ node: inviter, apiToken: 'pair-tok' })
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${srv.address().port}`
    const auth = { authorization: 'Bearer pair-tok', 'content-type': 'application/json' }
    assert.equal((await fetch(`${base}/v1/pair/status`)).status, 401)

    const startRes = await (await fetch(`${base}/v1/pair/start`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ deviceName: 'Home Relay' })
    })).json()
    assert.equal(startRes.active, true)
    assert.ok(startRes.uri.startsWith('peartube://pair/'))
    assert.ok(startRes.code.startsWith('PT-'))
    assert.ok(startRes.qrSvg.includes('<svg'))

    // 1. Deny flow first: deniedCand joins with short code -> Inviter sees pendingRequest -> Inviter denies!
    const denyJoinPromise = deniedCand.pairJoin({ code: startRes.code, deviceName: 'Stranger Phone', timeoutMs: 15_000 })
    const denyPending = await waitFor(() => inviter.pairStatus().pendingRequest, { label: 'Inviter sees denied candidate' })
    assert.equal(denyPending.deviceName, 'Stranger Phone')
    assert.match(denyPending.sasCode, /^\d{4}$/)
    inviter.pairDeny(denyPending.requestId)
    await assert.rejects(denyJoinPromise, /denied/i)

    // 2. Approve flow: candidate joins with URI -> both compute identical 4-digit SAS -> Inviter approves via HTTP!
    const joinPromise = candidate.pairJoin({ uri: startRes.uri, deviceName: 'Pixel 9', timeoutMs: 20_000, applyNow: false })
    const pending = await waitFor(() => inviter.pairStatus().pendingRequest, { label: 'Inviter sees Pixel 9 request' })
    const candJoining = await waitFor(() => candidate.pairStatus().joining, { label: 'Candidate displays SAS code' })
    assert.equal(pending.deviceName, 'Pixel 9')
    assert.equal(pending.sasCode, candJoining.sasCode)

    const approveRes = await (await fetch(`${base}/v1/pair/approve`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ requestId: pending.requestId })
    })).json()
    assert.equal(approveRes.approved, true)
    assert.equal(inviter.pairStatus().active, false)

    const joined = await joinPromise
    assert.equal(joined.paired, true)
    assert.equal(joined.mnemonic, PHRASE_OWNER)
    assert.equal(joined.channelKey, inviter.status().channel)
    assert.equal(joined.sasCode, pending.sasCode)

    // Reopen Candidate on linked storage using received mnemonic -> immediately syncs Account Autobee!
    await candidate.close()
    candidate = await createNode({ storage: dirCand, mnemonic: joined.mnemonic, join: true, bootstrap: testnet.bootstrap })
    await candidate.connectPeer(inviter.peerKey)
    const synced = await waitFor(async () => {
      const st = await candidate.accountState()
      return st.watchHistory['imdb:tt0110912']?.positionMs === 321_000 ? st : null
    }, { label: 'Paired device automatically syncs Account Autobee after pairing' })
    assert.equal(synced.watchHistory['imdb:tt0110912'].positionMs, 321_000)
  } finally {
    if (srv) await new Promise(resolve => srv.close(() => resolve()))
    await Promise.allSettled([inviter?.close(), candidate?.close(), deniedCand?.close(), testnet.destroy()])
    rmSync(dirInv, { recursive: true, force: true })
    rmSync(dirCand, { recursive: true, force: true })
    rmSync(dirDeny, { recursive: true, force: true })
  }
})
