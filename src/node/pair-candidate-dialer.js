import b4a from 'b4a'
import { randomBytes, randomUUID } from 'node:crypto'
import { PAIR_CANDIDATE } from '../../spec/protocols.js'
import { bufEqual } from '../crypto-primitives.js'
import { cleanName } from '../protocol.js'
import {
  PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES,
  PAIR_CANDIDATE_MAX_ERROR_BYTES,
  PAIR_CANDIDATE_MAX_NAME_BYTES,
  capUtf8Bytes,
  computePairCandidateAckMac,
  computePairCandidateOfferMac,
  computePairNonceCommit,
  computePairSasCode,
  derivePairCandidateKeys,
  parsePairCandidateInvite
} from '../pairing.js'
import {
  codedError,
  destroyTopicSession,
  encryptOwnerVaultPayload,
  isConnClosedErr,
  lockedVaultError,
  openPairProtoChannel,
  safeEmitResult,
  zeroizeBuf,
  zeroizeKeys
} from './pair-transport.js'
import { leavePeer } from './peer-refs.js'

export function createCandidateDialer(ctx, { notify, emitEvent } = {}) {
  let accepting = null
  let dials = 0
  let generation = { endedBy: '', ch: null }
  let connecting = null

  const endError = ({ endedBy }) =>
    endedBy === 'vault_locked' ? lockedVaultError() : codedError(endedBy)

  function endCurrent(reason) {
    const { ch } = generation
    generation.endedBy = reason
    generation = { endedBy: '', ch: null }
    connecting = null
    if (ch) safeEmitResult(ch, reason, { close: true })
  }

  function cleanup(cur, { notifyPeerReason = '' } = {}) {
    if (!cur) return
    if (accepting === cur) accepting = null
    const reason = notifyPeerReason
      ? capUtf8Bytes(notifyPeerReason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
      : ''
    safeEmitResult(cur.ctrl, reason, { close: true })
    ctx.net.leaveLanTopic(cur.lanTopicName)
    leavePeer(ctx.net.swarm, cur.lanTopicName, cur.peerKey)
    destroyTopicSession(ctx, cur.topicSess, 'pair-cand:dial')
    zeroizeBuf(cur.inviteSecret)
    zeroizeKeys(cur.keys)
    zeroizeBuf(cur.nonceO)
    zeroizeBuf(cur.nonceC)
  }

  function failSession(
    cur,
    step,
    reason,
    { notifyPeerReason = '', rolledBack = false, role = '' } = {}
  ) {
    cleanup(cur, { notifyPeerReason })
    emitEvent({
      type: 'failed',
      ...(role ? { role } : {}),
      sessionId: cur.sessionIdHex,
      step,
      reason,
      rolledBack
    })
    notify()
  }

  const unsubLock = ctx.identity.onVaultLock(() => {
    endCurrent('vault_locked')
    if (accepting)
      failSession(accepting, 'vault', 'vault_locked', { notifyPeerReason: 'vault_locked' })
  })

  async function accept({ uri = '', phoneName = '', deviceName = '', timeoutMs = 120_000 } = {}) {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw lockedVaultError()
    const invite = parsePairCandidateInvite(uri)
    const keys = derivePairCandidateKeys(invite.candidateSecret)
    const cleanPhoneName = capUtf8Bytes(
      cleanName(phoneName || deviceName, 'PearTube Phone'),
      PAIR_CANDIDATE_MAX_NAME_BYTES
    )
    if (accepting) cleanup(accepting, { notifyPeerReason: 'replaced' })
    endCurrent('replaced')
    const gen = generation

    const topicSess = ctx.net.swarm.join(keys.pairTopic, { server: false, client: true })
    const lanTopicName = `pair-cand:dial:${++dials}`
    ctx.net.joinLanTopic(lanTopicName, keys.pairTopic)
    const skipConns = new WeakSet()
    const deadline = Date.now() + timeoutMs
    const localPub = ctx.net.swarm.keyPair.publicKey
    let opened = null
    let nonceO = null
    let kept = false

    const onRemoteResult = (res, control) => {
      if (!accepting || accepting.ctrl !== control) return
      const cur = accepting
      cur.abortedReason = capUtf8Bytes(res?.reason || 'cancelled', PAIR_CANDIDATE_MAX_ERROR_BYTES)
      failSession(cur, 'remote', cur.abortedReason, { rolledBack: Boolean(res?.rolledBack) })
    }

    const stopIfEnded = () => {
      if (gen !== generation) throw endError(gen)
    }

    try {
      let ack = null
      let nonceOCommit = null
      while (true) {
        opened = await openPairProtoChannel(ctx, {
          invite,
          pairTopic: keys.pairTopic,
          topicSess,
          lanTopicName,
          deadline,
          skipConns,
          spec: PAIR_CANDIDATE,
          label: 'DevicePairCandidate',
          refused: 'The TV is not currently accepting pairing requests',
          duplicate: 'Candidate pairing already in progress with this device',
          timedOut: 'Timed out opening candidate pairing channel',
          unreachableMessage:
            'Could not reach the TV. Check the QR code and keep both devices online.',
          ended: () => gen !== generation && endError(gen),
          opening: (ch) => {
            gen.ch = ch
          },
          events: { result: onRemoteResult },
          onClose(_conn, closedCtrl) {
            if (accepting && accepting.ctrl === closedCtrl)
              failSession(accepting, 'connection', accepting.abortedReason || 'disconnected')
          }
        })
        const tvPub = opened.conn.remotePublicKey
        nonceO = randomBytes(32)
        nonceOCommit = computePairNonceCommit(nonceO)
        const mac = computePairCandidateOfferMac(keys.inviteAuthKey, {
          sessionId: invite.sessionId,
          ownerPub: localPub,
          candidatePub: tvPub,
          nonceOCommit,
          phoneName: cleanPhoneName
        })
        try {
          stopIfEnded()
          ack = await opened.ch.call(
            'offer',
            {
              sessionId: invite.sessionId,
              ownerPub: localPub,
              nonceOCommit,
              mac,
              phoneName: cleanPhoneName
            },
            Math.max(1_000, deadline - Date.now())
          )
        } catch (err) {
          const failedConn = opened.conn
          opened.ch.close()
          opened = null
          zeroizeBuf(nonceO)
          nonceO = null
          if (
            gen !== generation ||
            ctx.life.closing ||
            Date.now() >= deadline ||
            !isConnClosedErr(err, failedConn)
          )
            throw err
          skipConns.add(failedConn)
          continue
        }
        break
      }

      if (
        typeof ack?.error === 'string' &&
        b4a.byteLength(ack.error) > PAIR_CANDIDATE_MAX_ERROR_BYTES
      )
        throw codedError('error_too_long')
      if (!ack?.accepted) throw codedError(ack?.error || 'offer_rejected')
      if (
        typeof ack.deviceName !== 'string' ||
        b4a.byteLength(ack.deviceName) > PAIR_CANDIDATE_MAX_NAME_BYTES
      )
        throw codedError('name_too_long')

      const tvPub = opened.conn.remotePublicKey
      const expectedAckMac = computePairCandidateAckMac(keys.inviteAuthKey, {
        sessionId: invite.sessionId,
        candidatePub: tvPub,
        ownerPub: localPub,
        nonceOCommit,
        nonceC: ack.nonceC,
        deviceName: ack.deviceName
      })
      if (!bufEqual(expectedAckMac, ack.mac)) throw codedError('auth_failed')

      stopIfEnded()
      const revealAck = await opened.ch.call(
        'reveal',
        { sessionId: invite.sessionId, nonceO },
        Math.max(1_000, deadline - Date.now())
      )
      if (
        typeof revealAck?.error === 'string' &&
        b4a.byteLength(revealAck.error) > PAIR_CANDIDATE_MAX_ERROR_BYTES
      )
        throw codedError('error_too_long')
      if (!revealAck?.ok) throw codedError(revealAck?.error || 'reveal_failed')

      const sasCode = computePairSasCode(keys.inviteAuthKey, {
        sessionId: invite.sessionId,
        candidatePub: tvPub,
        ownerPub: localPub,
        nonceC: ack.nonceC,
        nonceO
      })

      const sessionIdHex = b4a.toString(invite.sessionId, 'hex')
      const requestId = randomUUID()
      const tvName = capUtf8Bytes(
        cleanName(ack.deviceName, 'PearTube TV'),
        PAIR_CANDIDATE_MAX_NAME_BYTES
      )
      stopIfEnded()
      accepting = {
        lanTopicName,
        requestId,
        sessionId: b4a.from(invite.sessionId),
        sessionIdHex,
        sasCode,
        deviceName: tvName,
        phoneName: cleanPhoneName,
        peerKey: b4a.toString(tvPub, 'hex'),
        candidatePub: b4a.from(tvPub),
        nonceC: b4a.from(ack.nonceC),
        nonceO,
        keys,
        inviteSecret: invite.candidateSecret,
        conn: opened.conn,
        ctrl: opened.ch,
        topicSess,
        startedAt: Date.now(),
        state: 'sas',
        abortedReason: ''
      }
      kept = true
      gen.ch = null

      emitEvent({
        type: 'sas',
        role: 'owner',
        sessionId: sessionIdHex,
        requestId,
        code: sasCode,
        deviceName: tvName,
        peerKey: accepting.peerKey
      })
      notify()

      return {
        mode: 'candidate',
        requestId,
        sessionId: sessionIdHex,
        sasCode,
        deviceName: tvName,
        peerKey: accepting.peerKey,
        state: 'sas'
      }
    } catch (err) {
      throw gen !== generation ? endError(gen) : err
    } finally {
      if (!kept) {
        opened?.ch?.close()
        ctx.net.leaveLanTopic(lanTopicName)
        leavePeer(ctx.net.swarm, lanTopicName, invite.peerKey)
        destroyTopicSession(ctx, topicSess, 'pair-cand:dial')
        zeroizeBuf(nonceO)
        zeroizeBuf(invite.candidateSecret)
        zeroizeKeys(keys)
      }
    }
  }

  function acceptOnce(opts = {}) {
    if (connecting && connecting.uri === opts.uri) return connecting.promise
    const run = { uri: opts.uri }
    run.promise = accept(opts).finally(() => {
      if (connecting === run) connecting = null
    })
    connecting = run
    return run.promise
  }

  async function approve(requestId = '') {
    const cur = accepting
    if (!cur || (requestId && cur.requestId !== requestId && cur.sessionIdHex !== requestId))
      throw new Error('No matching candidate pairing session waiting for approval')
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) {
      cleanup(cur, { notifyPeerReason: 'vault_locked' })
      notify()
      throw lockedVaultError()
    }
    if (cur.ctrl.closed || cur.conn.destroyed || cur.conn.destroying) {
      const reason = cur.abortedReason || 'disconnected'
      cleanup(cur)
      notify()
      throw codedError(reason)
    }

    const { accountChannelKey, encrypted } = encryptOwnerVaultPayload(ctx, {
      inviteEncKey: cur.keys.inviteEncKey,
      sessionId: cur.sessionId,
      candidatePub: cur.candidatePub,
      nonceC: cur.nonceC,
      nonceO: cur.nonceO,
      inviterName: cur.phoneName
    })
    if (encrypted.ciphertext.byteLength > PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES) {
      cleanup(cur, { notifyPeerReason: 'ciphertext_too_large' })
      notify()
      throw codedError('ciphertext_too_large')
    }

    cur.state = 'delivering'
    notify()
    try {
      const res = await cur.ctrl.call(
        'deliver',
        { sessionId: cur.sessionId, nonce: encrypted.nonce, ciphertext: encrypted.ciphertext },
        60_000
      )
      const linked = Boolean(res?.linked)
      const reason = capUtf8Bytes(res?.reason || '', PAIR_CANDIDATE_MAX_ERROR_BYTES)
      const rolledBack = Boolean(res?.rolledBack)
      if (linked) {
        cleanup(cur)
        emitEvent({
          type: 'linked',
          role: 'owner',
          sessionId: cur.sessionIdHex,
          channelKey: accountChannelKey,
          deviceName: cur.deviceName
        })
        notify()
      } else {
        failSession(cur, 'deliver', reason || 'failed', { rolledBack, role: 'owner' })
      }
      return {
        approved: linked,
        linked,
        reason,
        rolledBack,
        sasCode: cur.sasCode,
        deviceName: cur.deviceName,
        channelKey: accountChannelKey
      }
    } catch (err) {
      failSession(
        cur,
        'deliver',
        capUtf8Bytes(err?.code || err?.message || 'failed', PAIR_CANDIDATE_MAX_ERROR_BYTES),
        { role: 'owner' }
      )
      throw err
    }
  }

  function deny(requestId = '', reason = 'denied') {
    const cur = accepting
    if (!cur || (requestId && cur.requestId !== requestId && cur.sessionIdHex !== requestId))
      throw new Error('No matching candidate pairing session waiting for approval')
    const deviceName = cur.deviceName
    const cleanReason = capUtf8Bytes(reason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
    failSession(cur, 'approval', cleanReason, { notifyPeerReason: cleanReason })
    return { denied: true, deviceName }
  }

  function status() {
    if (!accepting) return null
    return {
      requestId: accepting.requestId,
      sessionId: accepting.sessionIdHex,
      sasCode: accepting.sasCode,
      deviceName: accepting.deviceName,
      peerKey: accepting.peerKey,
      state: accepting.state
    }
  }

  return {
    accept: acceptOnce,
    approve,
    deny,
    cancel: (reason = 'cancelled') => {
      const cleanReason = capUtf8Bytes(reason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
      endCurrent(cleanReason)
      if (accepting)
        failSession(accepting, 'cancelled', cleanReason, { notifyPeerReason: cleanReason })
    },
    status,
    hasAccepting: () => Boolean(accepting),
    close: () => {
      unsubLock()
      endCurrent('node_closed')
      if (accepting) cleanup(accepting, { notifyPeerReason: 'node_closed' })
    }
  }
}
