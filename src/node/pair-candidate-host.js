// Host (TV candidate) side of QR-only peartube/pair-candidate/v1:
// Guards locked vault before QR generation, pins TV Noise public key (pk) with 256-bit candidateSecret,
// caps valid offers at 1 per session with a 30s unrevealed timeout, runs commit-reveal (`offer` with
// H(nonceO) -> `ack` with fresh nonceC -> `reveal` with nonceO -> 4-digit SAS), enforces strict wire
// field byte caps, verifies delivered `channelKey`, saves the new seed only after its check, and emits UI events.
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
  lockedVaultError,
  verifySwitchedIdentity,
  zeroizeBuf,
  zeroizeKeys
} from './pair-transport.js'
import { logger } from '#logger'

const ZERO_32 = b4a.alloc(32)
const MAX_BAD_MACS = 5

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
  const unpairFns = new Map() // conn -> unpair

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

  function leaveTopics(cur) {
    if (!cur) return
    if (cur.qrKeys?.pairTopic) ctx.net.leaveLanTopic('pair-cand:host')
    if (!ctx.life.closing) cur.qrTopicSession?.destroy?.().catch(() => {})
  }

  function unpairAll() {
    for (const unpair of unpairFns.values()) {
      try {
        unpair()
        // ast-grep-ignore: js-no-empty-catch -- connection may already be closed when ending candidate pairing
      } catch {}
    }
    unpairFns.clear()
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
    if (cur.tx) {
      // Not saved: the old account is back at once, and its account sync as soon as the lifecycle queue gets there.
      cur.tx.rollback()
      ctx.account?.open().catch((err) => logger.warn('[pair] account sync:', err?.message || err))
    }
    clearTimeout(cur.timer)
    unpairAll()
    const cleanReason = capUtf8Bytes(reason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
    const peer = cur.peer
    if (closePeer && peer?.control && !peer.control.closed) {
      try {
        peer.control.emit('result', { linked: false, reason: cleanReason, rolledBack })
        // ast-grep-ignore: js-no-empty-catch -- peer control channel may already be closing
      } catch {}
      try {
        peer.control.close()
        // ast-grep-ignore: js-no-empty-catch -- peer control channel may already be closed
      } catch {}
    }
    leaveTopics(cur)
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
    ) {
      return rejectOffer('name_too_long')
    }
    if (!conn.remotePublicKey || !bufEqual(req.ownerPub, conn.remotePublicKey)) {
      return rejectOffer('invalid_peer')
    }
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

    // Security cap: at most 1 valid offer per session (same or different ownerPub). Any 2nd valid offer
    // immediately invalidates the session and zeroizes secrets to prevent online nonceC/SAS grinding.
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
      if (active === cur && cur.peer && !cur.peer.revealed) {
        failActive('reveal_timeout', 'reveal', { closePeer: true })
      }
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
    if (!cur || !peer || peer.conn !== conn || Date.now() > cur.expiresAt) {
      return { ok: false, error: 'invalid_session' }
    }
    if (peer.revealed || !bufEqual(req.sessionId, peer.matchedSessionId)) {
      return { ok: false, error: 'invalid_session' }
    }
    clearTimeout(peer.revealTimer)
    peer.revealTimer = null
    if (ctx.identity.isVaultLocked()) {
      failActive('vault_locked', 'vault')
      return { ok: false, error: 'vault_locked' }
    }
    const actualCommit = computePairNonceCommit(req.nonceO)
    if (!bufEqual(actualCommit, peer.nonceOCommit)) {
      failActive('commit_mismatch', 'reveal')
      return { ok: false, error: 'commit_mismatch' }
    }

    const localPub = ctx.net.swarm.keyPair.publicKey
    peer.nonceO = b4a.from(req.nonceO)
    peer.revealed = true
    const sasCode = computePairSasCode(peer.matchedKeys.inviteAuthKey, {
      sessionId: peer.matchedSessionId,
      candidatePub: localPub,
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
    if (!cur || !peer || peer.conn !== conn || Date.now() > cur.expiresAt) {
      return { linked: false, reason: 'invalid_session', rolledBack: false }
    }
    if (!bufEqual(req.sessionId, peer.matchedSessionId)) {
      return { linked: false, reason: 'invalid_session', rolledBack: false }
    }
    if (!peer.revealed || !peer.nonceO) {
      return { linked: false, reason: 'not_revealed', rolledBack: false }
    }
    if (cur.delivering) {
      return { linked: false, reason: 'already_delivering', rolledBack: false }
    }
    if (!req.ciphertext || req.ciphertext.byteLength > PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES) {
      failActive('ciphertext_too_large', 'decrypt')
      return { linked: false, reason: 'ciphertext_too_large', rolledBack: false }
    }
    if (ctx.identity.isVaultLocked()) {
      failActive('vault_locked', 'vault')
      return { linked: false, reason: 'vault_locked', rolledBack: false }
    }

    const parsed = decryptAndValidateDeliver(ctx.net.swarm.keyPair.publicKey, peer, req)
    if (!parsed.ok) {
      failActive(parsed.reason, parsed.step)
      return { linked: false, reason: parsed.reason, rolledBack: false }
    }
    if (ctx.identity.isVaultLocked()) {
      failActive('vault_locked', 'vault')
      return { linked: false, reason: 'vault_locked', rolledBack: false }
    }

    cur.delivering = true
    clearTimeout(cur.timer)
    try {
      cur.tx = ctx.identity.beginSeedSwitch(parsed.masterSeedHex)
    } catch (err) {
      const reason =
        err?.code === 'vault_locked' || /locked/i.test(err?.message || '')
          ? 'vault_locked'
          : 'switch_failed'
      failActive(reason, 'switch', { target: cur })
      return { linked: false, reason, rolledBack: false }
    }

    const emitStage = (stage) => {
      // A cancel or a newer code ended this link, also from a listener. `commit` then refuses too.
      if (active !== cur) throw new Error('replaced')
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

      try {
        cur.tx.commit()
      } catch (err) {
        if (!err.replaced) throw err
        // The new account is in its first file, so this device is linked. The next save finishes it.
        logger.warn('[pair] could not finish saving the linked account:', err.message)
      }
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
      const reason = capUtf8Bytes(
        err?.code || err?.message || 'verification_failed',
        PAIR_CANDIDATE_MAX_ERROR_BYTES
      )
      failActive(reason, 'verifying', { target: cur, rolledBack: true })
      return { linked: false, reason, rolledBack: true }
    }
  }

  function serveCandidateOnConn(conn) {
    if (!active || unpairFns.has(conn) || conn.destroyed || conn.destroying) return
    const unpair = serveChannel(conn, {
      spec: PAIR_CANDIDATE,
      label: 'DevicePairCandidate',
      // The phone's close and `result` end the session only on the channel its offer came on.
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
    unpairFns.set(conn, unpair)
    conn.once('close', () => {
      if (unpairFns.get(conn) === unpair) unpairFns.delete(conn)
    })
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
    const lanEp =
      ctx.net.lan?.port && ctx.net.lan?.host
        ? { host: ctx.net.lan.host, port: ctx.net.lan.port }
        : null
    const invite = createPairCandidateInvite({
      peerKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex'),
      lanHost: lanEp?.host || '',
      lanPort: lanEp?.port || 0
    })
    const qrKeys = derivePairCandidateKeys(invite.candidateSecret)
    const expiresAt = Date.now() + boundedTtl

    const qrTopicSession = ctx.net.swarm.join(qrKeys.pairTopic, { server: true, client: false })
    ctx.net.joinLanTopic('pair-cand:host', qrKeys.pairTopic)

    const timer = setTimeout(() => {
      failActive('expired', 'timeout', { closePeer: true })
    }, boundedTtl)
    timer.unref?.()

    active = {
      sessionId: invite.sessionId,
      sessionIdHex: invite.sessionIdHex,
      candidateSecret: invite.candidateSecret,
      qrKeys,
      qrTopicSession,
      qrPayload: invite.qrPayload,
      expiresAt,
      revealTimeoutMs: boundedRevealMs,
      deviceName: capUtf8Bytes(cleanName(deviceName, 'PearTube TV'), PAIR_CANDIDATE_MAX_NAME_BYTES),
      verifyLink: typeof verifyLink === 'function' ? verifyLink : null,
      state: 'waiting',
      phoneConnected: null,
      sasCode: '',
      validOffers: 0,
      badMacs: 0,
      delivering: false,
      tx: null,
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
      if (active)
        endActive(reason, {
          closePeer: true,
          emitFailed: true,
          step: 'cancelled',
          rolledBack: false
        })
    },
    status,
    close: () => {
      unsubLock()
      ctx.net.connListeners.delete(serveCandidateOnConn)
      if (active) endActive('node_closed', { closePeer: true, emitFailed: false })
    }
  }
}
