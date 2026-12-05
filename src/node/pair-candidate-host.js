// Host (TV candidate) side of peartube/pair-candidate/v1:
// Guards locked vault before QR generation, serves `offer` and `deliver`, computes 4-digit SAS,
// verifies delivered `channelKey`, switches seed with atomic rollback, and emits UI progress events.
import b4a from 'b4a'
import { randomBytes } from 'node:crypto'
import { PAIR_CANDIDATE } from '../../spec/protocols.js'
import { serveChannel } from '../control-channel.js'
import { bufEqual } from '../crypto-primitives.js'
import { cleanName } from '../protocol.js'
import {
  PAIR_DEFAULT_TTL_MS,
  computePairCandidateAckMac,
  computePairCandidateOfferMac,
  computePairSasCode,
  createPairCandidateInvite,
  deriveCandidateShortSession,
  derivePairCandidateKeys
} from '../pairing.js'
import {
  decryptAndValidateDeliver,
  lockedVaultError,
  zeroizeBuf,
  zeroizeKeys
} from './pair-transport.js'

const ZERO_32 = b4a.alloc(32)
const MAX_BAD_MACS = 5

function safeBeginSeedSwitch(identity) {
  if (typeof identity.beginSeedSwitch === 'function') return identity.beginSeedSwitch()
  return { commit() {}, rollback() {} }
}

function rejectOffer(error) {
  return { accepted: false, nonceC: ZERO_32, mac: ZERO_32, deviceName: '', error }
}

export function createCandidateHost(ctx, { notify, emitEvent, verifyCandidateLink = null } = {}) {
  let active = null
  const unpairFns = new Map() // conn -> unpair

  function zeroizeActive(cur) {
    if (!cur) return
    zeroizeBuf(cur.candidateSecret)
    zeroizeKeys(cur.qrKeys)
    zeroizeBuf(cur.shortSecret)
    zeroizeKeys(cur.shortKeys)
    if (cur.peer) {
      zeroizeBuf(cur.peer.nonceO)
      zeroizeBuf(cur.peer.nonceC)
      cur.peer = null
    }
  }

  function leaveTopics(cur) {
    if (!cur) return
    if (cur.qrKeys?.pairTopic) ctx.net.leaveLanTopic('pair-cand:host')
    if (cur.shortKeys?.pairTopic) ctx.net.leaveLanTopic('pair-cand:host-short')
    if (!ctx.life.closing) {
      cur.qrTopicSession?.destroy?.().catch(() => {})
      cur.shortTopicSession?.destroy?.().catch(() => {})
    }
  }

  function unpairAll() {
    for (const unpair of unpairFns.values()) {
      try {
        unpair()
      } catch (err) {
        void err
      }
    }
    unpairFns.clear()
  }

  function endActive(
    reason = 'cancelled',
    { closePeer = true, emitFailed = false, step = 'cancelled', rolledBack = false } = {}
  ) {
    const cur = active
    if (!cur) return
    active = null
    clearTimeout(cur.timer)
    unpairAll()
    const peer = cur.peer
    if (closePeer && peer?.control && !peer.control.closed) {
      try {
        peer.control.emit('result', { linked: false, reason, rolledBack })
      } catch (err) {
        void err
      }
      try {
        peer.control.close()
      } catch (err) {
        void err
      }
    }
    leaveTopics(cur)
    zeroizeActive(cur)
    if (emitFailed) {
      emitEvent({ type: 'failed', sessionId: cur.sessionIdHex, step, reason, rolledBack })
    }
    notify()
  }

  function matchSession(cur, sessionId) {
    if (bufEqual(sessionId, cur.sessionId))
      return { matchedSessionId: cur.sessionId, matchedKeys: cur.qrKeys }
    if (cur.shortSessionId && bufEqual(sessionId, cur.shortSessionId)) {
      return { matchedSessionId: cur.shortSessionId, matchedKeys: cur.shortKeys }
    }
    return null
  }

  function handleOffer(conn, req, control) {
    const cur = active
    if (!cur || Date.now() > cur.expiresAt) return rejectOffer('expired')
    if (ctx.identity.isVaultLocked()) {
      endActive('vault_locked', {
        closePeer: false,
        emitFailed: true,
        step: 'vault',
        rolledBack: true
      })
      return rejectOffer('vault_locked')
    }
    if (!conn.remotePublicKey || !bufEqual(req.ownerPub, conn.remotePublicKey))
      return rejectOffer('invalid_peer')
    const matched = matchSession(cur, req.sessionId)
    if (!matched) return rejectOffer('invalid_session')

    const localPub = ctx.net.swarm.keyPair.publicKey
    const phoneName = cleanName(req.phoneName, 'PearTube Phone')
    const expectedMac = computePairCandidateOfferMac(matched.matchedKeys.inviteAuthKey, {
      sessionId: matched.matchedSessionId,
      ownerPub: conn.remotePublicKey,
      candidatePub: localPub,
      nonceO: req.nonceO,
      phoneName
    })
    if (!bufEqual(expectedMac, req.mac)) {
      cur.badMacs = (cur.badMacs || 0) + 1
      if (cur.badMacs >= MAX_BAD_MACS) {
        endActive('auth_failed', {
          closePeer: false,
          emitFailed: true,
          step: 'offer',
          rolledBack: false
        })
      }
      return rejectOffer('auth_failed')
    }

    if (cur.peer) {
      const p = cur.peer
      const replaceable =
        p.control?.closed ||
        p.conn.destroyed ||
        p.conn.destroying ||
        bufEqual(p.ownerPub, conn.remotePublicKey)
      if (!replaceable) return rejectOffer('busy')
      zeroizeBuf(p.nonceO)
      zeroizeBuf(p.nonceC)
      cur.peer = null
    }

    const nonceC = randomBytes(32)
    const sasCode = computePairSasCode(matched.matchedKeys.inviteAuthKey, {
      sessionId: matched.matchedSessionId,
      candidatePub: localPub,
      ownerPub: conn.remotePublicKey,
      nonceC,
      nonceO: req.nonceO
    })
    const ackMac = computePairCandidateAckMac(matched.matchedKeys.inviteAuthKey, {
      sessionId: matched.matchedSessionId,
      candidatePub: localPub,
      ownerPub: conn.remotePublicKey,
      nonceO: req.nonceO,
      nonceC,
      deviceName: cur.deviceName
    })

    cur.peer = {
      conn,
      control,
      ownerPub: b4a.from(conn.remotePublicKey),
      nonceO: b4a.from(req.nonceO),
      nonceC,
      phoneName,
      sasCode,
      matchedSessionId: matched.matchedSessionId,
      matchedKeys: matched.matchedKeys
    }
    cur.state = 'sas'
    cur.sasCode = sasCode
    cur.phoneConnected = { phoneName, ownerPub: b4a.toString(conn.remotePublicKey, 'hex') }

    emitEvent({
      type: 'phoneConnected',
      sessionId: cur.sessionIdHex,
      phoneName,
      ownerPub: cur.phoneConnected.ownerPub
    })
    emitEvent({ type: 'sas', sessionId: cur.sessionIdHex, code: sasCode, phoneName })
    notify()

    return { accepted: true, nonceC, mac: ackMac, deviceName: cur.deviceName, error: '' }
  }

  async function verifySwitchedIdentity(cur, info) {
    if (ctx.identity.isVaultLocked()) throw lockedVaultError()
    const verifier = cur.verifyLink || verifyCandidateLink
    if (typeof verifier === 'function') {
      const check = await verifier({
        channelKey: info.expectedChannelKey,
        accountKey: info.derivedAccountKey,
        inviterName: info.inviterName,
        sessionId: cur.sessionIdHex,
        emitProgress: (ev) => emitEvent({ sessionId: cur.sessionIdHex, ...ev })
      })
      if (check && check.linked === false) {
        throw Object.assign(new Error(check.reason || 'verification_failed'), {
          code: check.reason || 'verification_failed'
        })
      }
      return
    }
    if (ctx.identity.idVault?.channelKey !== info.expectedChannelKey) {
      throw Object.assign(new Error('channel_mismatch'), { code: 'channel_mismatch' })
    }
    if (ctx.account?.open) {
      await ctx.account.open({ join: true })
      const accSt = await ctx.account.status?.()
      if (accSt?.accountKey && accSt.accountKey !== info.derivedAccountKey) {
        throw Object.assign(new Error('account_mismatch'), { code: 'account_mismatch' })
      }
    }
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
    if (ctx.identity.isVaultLocked()) {
      endActive('vault_locked', {
        closePeer: false,
        emitFailed: true,
        step: 'vault',
        rolledBack: true
      })
      return { linked: false, reason: 'vault_locked', rolledBack: true }
    }

    const parsed = decryptAndValidateDeliver(ctx.net.swarm.keyPair.publicKey, peer, req)
    if (!parsed.ok) {
      endActive(parsed.reason, {
        closePeer: false,
        emitFailed: true,
        step: parsed.step,
        rolledBack: true
      })
      return { linked: false, reason: parsed.reason, rolledBack: true }
    }
    if (ctx.identity.isVaultLocked()) {
      endActive('vault_locked', {
        closePeer: false,
        emitFailed: true,
        step: 'vault',
        rolledBack: true
      })
      return { linked: false, reason: 'vault_locked', rolledBack: true }
    }

    let tx = null
    try {
      tx = safeBeginSeedSwitch(ctx.identity)
      ctx.identity.switchMasterSeed(parsed.masterSeedHex)
    } catch (err) {
      tx?.rollback()
      const reason =
        err?.code === 'vault_locked' || /locked/i.test(err?.message || '')
          ? 'vault_locked'
          : 'switch_failed'
      endActive(reason, { closePeer: false, emitFailed: true, step: 'switch', rolledBack: true })
      return { linked: false, reason, rolledBack: true }
    }

    try {
      cur.state = 'reopening'
      emitEvent({
        type: 'reopening',
        sessionId: cur.sessionIdHex,
        channelKey: parsed.expectedChannelKey,
        accountKey: parsed.derivedAccountKey
      })
      notify()

      cur.state = 'verifying'
      emitEvent({
        type: 'verifying',
        sessionId: cur.sessionIdHex,
        channelKey: parsed.expectedChannelKey,
        accountKey: parsed.derivedAccountKey
      })
      notify()

      await verifySwitchedIdentity(cur, parsed)
      if (ctx.identity.isVaultLocked()) throw lockedVaultError()

      cur.state = 'refreshing'
      emitEvent({
        type: 'refreshing',
        sessionId: cur.sessionIdHex,
        channelKey: parsed.expectedChannelKey,
        accountKey: parsed.derivedAccountKey
      })
      notify()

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
      endActive('', { closePeer: false, emitFailed: false })
      return { linked: true, reason: '', rolledBack: false }
    } catch (err) {
      tx.rollback()
      const reason = err?.code || err?.message || 'verification_failed'
      endActive(reason, { closePeer: false, emitFailed: true, step: 'verifying', rolledBack: true })
      return { linked: false, reason, rolledBack: true }
    }
  }

  function serveCandidateOnConn(conn) {
    if (!active || unpairFns.has(conn) || conn.destroyed || conn.destroying) return
    const unpair = serveChannel(conn, {
      spec: PAIR_CANDIDATE,
      label: 'DevicePairCandidate',
      onClose() {
        if (active?.peer?.conn !== conn) return
        const p = active.peer
        zeroizeBuf(p.nonceO)
        zeroizeBuf(p.nonceC)
        active.peer = null
        active.phoneConnected = null
        active.sasCode = ''
        if (active.state === 'sas') {
          active.state = 'waiting'
          emitEvent({
            type: 'failed',
            sessionId: active.sessionIdHex,
            step: 'connection',
            reason: 'disconnected',
            rolledBack: false
          })
          notify()
        }
      },
      handlers: {
        offer: (req, control) => handleOffer(conn, req, control),
        deliver: (req) => handleDeliver(conn, req)
      },
      events: {
        result(res) {
          if (active?.peer?.conn !== conn) return
          const reason = res?.reason || 'denied'
          endActive(reason, {
            closePeer: false,
            emitFailed: true,
            step: 'approval',
            rolledBack: Boolean(res?.rolledBack)
          })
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
    if (active && !active.peer) {
      endActive('vault_locked', {
        closePeer: true,
        emitFailed: true,
        step: 'vault',
        rolledBack: false
      })
    }
  })

  function start({ ttlMs = PAIR_DEFAULT_TTL_MS, deviceName = '', verifyLink = null } = {}) {
    if (ctx.identity.isVaultLocked()) throw lockedVaultError()
    endActive('replaced', { closePeer: true, emitFailed: false })
    const boundedTtl = Math.min(Math.max(1_000, Number(ttlMs) || PAIR_DEFAULT_TTL_MS), 15 * 60_000)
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
    const shortInfo = deriveCandidateShortSession(invite.shortCode)
    const shortKeys = derivePairCandidateKeys(shortInfo.candidateSecret)
    const expiresAt = Date.now() + boundedTtl

    const qrTopicSession = ctx.net.swarm.join(qrKeys.pairTopic, { server: true, client: true })
    const shortTopicSession = ctx.net.swarm.join(shortKeys.pairTopic, {
      server: true,
      client: true
    })
    ctx.net.joinLanTopic('pair-cand:host', qrKeys.pairTopic)
    ctx.net.joinLanTopic('pair-cand:host-short', shortKeys.pairTopic)

    const timer = setTimeout(() => {
      endActive('expired', {
        closePeer: true,
        emitFailed: true,
        step: 'timeout',
        rolledBack: false
      })
    }, boundedTtl)
    timer.unref?.()

    active = {
      sessionId: invite.sessionId,
      sessionIdHex: invite.sessionIdHex,
      candidateSecret: invite.candidateSecret,
      qrKeys,
      shortSessionId: shortInfo.sessionId,
      shortSecret: shortInfo.candidateSecret,
      shortKeys,
      qrTopicSession,
      shortTopicSession,
      qrPayload: invite.qrPayload,
      uri: invite.qrPayload,
      shortCode: invite.shortCode,
      code: invite.shortCode,
      expiresAt,
      deviceName: cleanName(deviceName, 'PearTube TV'),
      verifyLink: typeof verifyLink === 'function' ? verifyLink : null,
      state: 'waiting',
      phoneConnected: null,
      sasCode: '',
      badMacs: 0,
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
      uri: active.uri,
      shortCode: active.shortCode,
      code: active.code,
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
