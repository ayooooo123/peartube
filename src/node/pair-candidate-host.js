import b4a from 'b4a'
import { randomBytes } from 'node:crypto'
import { PAIR_CANDIDATE } from '../../spec/protocols.js'
import { serveChannel } from '../control-channel.js'
import { bufEqual } from '../crypto-primitives.js'
import { cleanName } from '../protocol.js'
import {
  PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES,
  PAIR_CANDIDATE_MAX_ERROR_BYTES,
  PAIR_CANDIDATE_MAX_NAME_BYTES,
  PAIR_CANDIDATE_MAX_VALID_OFFERS,
  PAIR_CANDIDATE_REVEAL_TIMEOUT_MS,
  PAIR_DEFAULT_TTL_MS,
  capUtf8Bytes,
  computePairCandidateAckMac,
  computePairCandidateOfferMac,
  computePairNonceCommit,
  computePairSasCode,
  createPairCandidateInvite,
  derivePairCandidateKeys
} from '../pairing.js'
import {
  decryptAndValidateDeliver,
  destroyTopicSession,
  lanEndpointFor,
  lockedVaultError,
  safeEmitResult,
  trackUnpair,
  unpairConnections,
  verifySwitchedIdentity,
  zeroizeBuf,
  zeroizeKeys
} from './pair-transport.js'

const ZERO_32 = b4a.alloc(32)
const MAX_BAD_MACS = 5
const deliverFail = (reason, rolledBack = false) => ({ linked: false, reason, rolledBack })

function rejectOffer(error) {
  return {
    accepted: false,
    nonceC: ZERO_32,
    mac: ZERO_32,
    deviceName: '',
    error: capUtf8Bytes(error, PAIR_CANDIDATE_MAX_ERROR_BYTES)
  }
}

export function createCandidateHost(ctx, { notify, emitEvent, verifyCandidateLink = null } = {}) {
  let active = null
  const unpairFns = new Map()

  function zeroizePeer(peer) {
    if (!peer) return
    clearTimeout(peer.revealTimer)
    peer.revealTimer = null
    zeroizeBuf(peer.nonceOCommit)
    zeroizeBuf(peer.nonceO)
    zeroizeBuf(peer.nonceC)
  }

  function zeroizeActive(cur) {
    if (!cur) return
    zeroizeBuf(cur.candidateSecret)
    zeroizeKeys(cur.qrKeys)
    zeroizePeer(cur.peer)
    cur.peer = null
  }

  function endActive(
    reason = 'cancelled',
    {
      closePeer = true,
      emitFailed = false,
      step = 'cancelled',
      rolledBack = false,
      target = null
    } = {}
  ) {
    const cur = active
    if (!cur || (target && cur !== target)) return
    active = null
    clearTimeout(cur.timer)
    unpairConnections(unpairFns)
    const cleanReason = capUtf8Bytes(reason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
    if (closePeer && cur.peer?.control && !cur.peer.control.closed)
      safeEmitResult(cur.peer.control, cleanReason, { rolledBack, close: true })
    if (cur.qrKeys?.pairTopic) ctx.net.leaveLanTopic('pair-cand:host')
    destroyTopicSession(ctx, cur.qrTopicSession, 'pair-cand:host')
    zeroizeActive(cur)
    if (emitFailed) {
      emitEvent({
        type: 'failed',
        sessionId: cur.sessionIdHex,
        step,
        reason: cleanReason,
        rolledBack
      })
    }
    notify()
  }

  const failActive = (reason, step, extra) =>
    endActive(reason, { closePeer: false, emitFailed: true, step, rolledBack: false, ...extra })

  function handleOffer(conn, req, control) {
    const cur = active
    if (!cur || Date.now() > cur.expiresAt) return rejectOffer('expired')
    if (ctx.identity.isVaultLocked()) {
      failActive('vault_locked', 'vault')
      return rejectOffer('vault_locked')
    }
    if (
      typeof req.phoneName !== 'string' ||
      b4a.byteLength(req.phoneName) > PAIR_CANDIDATE_MAX_NAME_BYTES
    )
      return rejectOffer('name_too_long')
    if (!conn.remotePublicKey || !bufEqual(req.ownerPub, conn.remotePublicKey))
      return rejectOffer('invalid_peer')
    if (!bufEqual(req.sessionId, cur.sessionId)) return rejectOffer('invalid_session')

    const localPub = ctx.net.swarm.keyPair.publicKey
    const phoneName = capUtf8Bytes(
      cleanName(req.phoneName, 'PearTube Phone'),
      PAIR_CANDIDATE_MAX_NAME_BYTES
    )
    const expectedMac = computePairCandidateOfferMac(cur.qrKeys.inviteAuthKey, {
      sessionId: cur.sessionId,
      ownerPub: conn.remotePublicKey,
      candidatePub: localPub,
      nonceOCommit: req.nonceOCommit,
      phoneName
    })
    if (!bufEqual(expectedMac, req.mac)) {
      cur.badMacs = (cur.badMacs || 0) + 1
      if (cur.badMacs >= MAX_BAD_MACS) failActive('auth_failed', 'offer')
      return rejectOffer('auth_failed')
    }

    // At most 1 valid offer per session prevents online nonceC/SAS grinding.
    if (cur.validOffers >= PAIR_CANDIDATE_MAX_VALID_OFFERS) {
      failActive('offer_limit_exceeded', 'offer', { closePeer: true })
      return rejectOffer('offer_limit_exceeded')
    }
    cur.validOffers += 1

    const nonceC = randomBytes(32)
    const ackMac = computePairCandidateAckMac(cur.qrKeys.inviteAuthKey, {
      sessionId: cur.sessionId,
      candidatePub: localPub,
      ownerPub: conn.remotePublicKey,
      nonceOCommit: req.nonceOCommit,
      nonceC,
      deviceName: cur.deviceName
    })
    const revealTimer = setTimeout(() => {
      if (active === cur && cur.peer && !cur.peer.revealed)
        failActive('reveal_timeout', 'reveal', { closePeer: true })
    }, cur.revealTimeoutMs)
    revealTimer.unref?.()

    cur.peer = {
      conn,
      control,
      ownerPub: b4a.from(conn.remotePublicKey),
      nonceOCommit: b4a.from(req.nonceOCommit),
      nonceO: null,
      nonceC,
      revealed: false,
      revealTimer,
      phoneName,
      sasCode: '',
      matchedSessionId: cur.sessionId,
      matchedKeys: cur.qrKeys
    }
    cur.state = 'offered'
    cur.sasCode = ''
    cur.phoneConnected = { phoneName, ownerPub: b4a.toString(conn.remotePublicKey, 'hex') }
    emitEvent({
      type: 'phoneConnected',
      sessionId: cur.sessionIdHex,
      phoneName,
      ownerPub: cur.phoneConnected.ownerPub
    })
    notify()

    return { accepted: true, nonceC, mac: ackMac, deviceName: cur.deviceName, error: '' }
  }

  function handleReveal(conn, req) {
    const cur = active
    const peer = cur?.peer
    if (
      !cur ||
      !peer ||
      peer.conn !== conn ||
      Date.now() > cur.expiresAt ||
      peer.revealed ||
      !bufEqual(req.sessionId, peer.matchedSessionId)
    )
      return { ok: false, error: 'invalid_session' }
    clearTimeout(peer.revealTimer)
    peer.revealTimer = null
    if (ctx.identity.isVaultLocked()) {
      failActive('vault_locked', 'vault')
      return { ok: false, error: 'vault_locked' }
    }
    if (!bufEqual(computePairNonceCommit(req.nonceO), peer.nonceOCommit)) {
      failActive('commit_mismatch', 'reveal')
      return { ok: false, error: 'commit_mismatch' }
    }
    peer.nonceO = b4a.from(req.nonceO)
    peer.revealed = true
    const sasCode = computePairSasCode(peer.matchedKeys.inviteAuthKey, {
      sessionId: peer.matchedSessionId,
      candidatePub: ctx.net.swarm.keyPair.publicKey,
      ownerPub: peer.ownerPub,
      nonceC: peer.nonceC,
      nonceO: peer.nonceO
    })
    peer.sasCode = sasCode
    cur.state = 'sas'
    cur.sasCode = sasCode
    emitEvent({
      type: 'sas',
      sessionId: cur.sessionIdHex,
      code: sasCode,
      phoneName: peer.phoneName
    })
    notify()
    return { ok: true, error: '' }
  }

  async function handleDeliver(conn, req) {
    const cur = active
    const peer = cur?.peer
    if (
      !cur ||
      !peer ||
      peer.conn !== conn ||
      Date.now() > cur.expiresAt ||
      !bufEqual(req.sessionId, peer.matchedSessionId)
    )
      return deliverFail('invalid_session')
    if (!peer.revealed || !peer.nonceO) return deliverFail('not_revealed')
    if (cur.delivering) return deliverFail('already_delivering')
    if (!req.ciphertext || req.ciphertext.byteLength > PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES) {
      failActive('ciphertext_too_large', 'decrypt')
      return deliverFail('ciphertext_too_large')
    }
    if (ctx.identity.isVaultLocked()) {
      failActive('vault_locked', 'vault')
      return deliverFail('vault_locked')
    }

    const parsed = decryptAndValidateDeliver(ctx.net.swarm.keyPair.publicKey, peer, req)
    if (!parsed.ok) {
      failActive(parsed.reason, parsed.step)
      return deliverFail(parsed.reason)
    }
    if (ctx.identity.isVaultLocked()) {
      failActive('vault_locked', 'vault')
      return deliverFail('vault_locked')
    }

    cur.delivering = true
    clearTimeout(cur.timer)
    let tx = null
    try {
      tx = ctx.identity.beginSeedSwitch()
      ctx.identity.switchMasterSeed(parsed.masterSeedHex)
    } catch (err) {
      const rolledBack = Boolean(tx)
      tx?.rollback()
      const reason =
        err?.code === 'vault_locked' || /locked/i.test(err?.message || '')
          ? 'vault_locked'
          : 'switch_failed'
      failActive(reason, 'switch', { target: cur, rolledBack })
      return deliverFail(reason, rolledBack)
    }

    const emitStage = (stage) => {
      cur.state = stage
      emitEvent({
        type: stage,
        sessionId: cur.sessionIdHex,
        channelKey: parsed.expectedChannelKey,
        accountKey: parsed.derivedAccountKey
      })
      notify()
    }

    try {
      emitStage('reopening')
      emitStage('verifying')
      await verifySwitchedIdentity(ctx, { cur, info: parsed, verifyCandidateLink, emitEvent })
      if (ctx.identity.isVaultLocked()) throw lockedVaultError()
      emitStage('refreshing')
      tx.commit()
      const reopenNeeded = Boolean(
        ctx.channel?.isGuest || ctx.channel?.primaryKey !== parsed.expectedChannelKey
      )
      cur.state = 'linked'
      emitEvent({
        type: 'linked',
        sessionId: cur.sessionIdHex,
        channelKey: parsed.expectedChannelKey,
        accountKey: parsed.derivedAccountKey,
        inviterName: parsed.inviterName,
        reopenNeeded
      })
      endActive('', { target: cur, closePeer: false, emitFailed: false })
      return { linked: true, reason: '', rolledBack: false }
    } catch (err) {
      tx.rollback()
      const reason = capUtf8Bytes(
        err?.code || err?.message || 'verification_failed',
        PAIR_CANDIDATE_MAX_ERROR_BYTES
      )
      failActive(reason, 'verifying', { target: cur, rolledBack: true })
      return deliverFail(reason, true)
    }
  }

  function serveCandidateOnConn(conn) {
    if (!active || unpairFns.has(conn) || conn.destroyed || conn.destroying) return
    const unpair = serveChannel(conn, {
      spec: PAIR_CANDIDATE,
      label: 'DevicePairCandidate',
      onClose(control) {
        if (active?.peer?.control !== control || active.delivering) return
        failActive('disconnected', 'connection')
      },
      handlers: {
        offer: (req, control) => handleOffer(conn, req, control),
        reveal: (req) => handleReveal(conn, req),
        deliver: (req) => handleDeliver(conn, req)
      },
      events: {
        result(res, control) {
          if (active?.peer?.control !== control || active.delivering) return
          const reason = capUtf8Bytes(res?.reason || 'denied', PAIR_CANDIDATE_MAX_ERROR_BYTES)
          failActive(reason, 'approval', { rolledBack: Boolean(res?.rolledBack) })
        }
      }
    })
    trackUnpair(unpairFns, conn, unpair)
  }

  ctx.net.connListeners.add(serveCandidateOnConn)
  const unsubLock = ctx.identity.onVaultLock(() => {
    if (active && !active.peer) failActive('vault_locked', 'vault', { closePeer: true })
  })

  function start({
    ttlMs = PAIR_DEFAULT_TTL_MS,
    revealTimeoutMs = PAIR_CANDIDATE_REVEAL_TIMEOUT_MS,
    deviceName = '',
    verifyLink = null
  } = {}) {
    if (ctx.identity.isVaultLocked()) throw lockedVaultError()
    endActive('replaced', { closePeer: true, emitFailed: false })
    const boundedTtl = Math.min(Math.max(1_000, Number(ttlMs) || PAIR_DEFAULT_TTL_MS), 15 * 60_000)
    const boundedRevealMs = Math.min(
      Math.max(100, Number(revealTimeoutMs) || PAIR_CANDIDATE_REVEAL_TIMEOUT_MS),
      120_000
    )
    const invite = createPairCandidateInvite({
      peerKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex'),
      ...lanEndpointFor(ctx)
    })
    const qrKeys = derivePairCandidateKeys(invite.candidateSecret)
    const qrTopicSession = ctx.net.swarm.join(qrKeys.pairTopic, { server: true, client: false })
    ctx.net.joinLanTopic('pair-cand:host', qrKeys.pairTopic)
    const timer = setTimeout(
      () => failActive('expired', 'timeout', { closePeer: true }),
      boundedTtl
    )
    timer.unref?.()

    active = {
      sessionId: invite.sessionId,
      sessionIdHex: invite.sessionIdHex,
      candidateSecret: invite.candidateSecret,
      qrKeys,
      qrTopicSession,
      qrPayload: invite.qrPayload,
      expiresAt: Date.now() + boundedTtl,
      revealTimeoutMs: boundedRevealMs,
      deviceName: capUtf8Bytes(cleanName(deviceName, 'PearTube TV'), PAIR_CANDIDATE_MAX_NAME_BYTES),
      verifyLink: typeof verifyLink === 'function' ? verifyLink : null,
      state: 'waiting',
      phoneConnected: null,
      sasCode: '',
      validOffers: 0,
      badMacs: 0,
      delivering: false,
      timer,
      peer: null
    }
    for (const conn of ctx.net.peerConns) serveCandidateOnConn(conn)
    notify()
    return status()
  }

  function status() {
    if (!active) return null
    return {
      active: true,
      mode: 'candidate',
      sessionId: active.sessionIdHex,
      qrPayload: active.qrPayload,
      expiresAt: active.expiresAt,
      state: active.state,
      phoneConnected: active.phoneConnected ? { ...active.phoneConnected } : null,
      sasCode: active.sasCode
    }
  }

  return {
    start,
    cancel: (reason = 'cancelled') => {
      if (active) failActive(reason, 'cancelled', { closePeer: true })
    },
    status,
    close: () => {
      unsubLock()
      ctx.net.connListeners.delete(serveCandidateOnConn)
      if (active) endActive('node_closed', { closePeer: true, emitFailed: false })
    }
  }
}
