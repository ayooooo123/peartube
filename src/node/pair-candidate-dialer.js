// Dialer (Phone owner) side of peartube/pair-candidate/v1:
// Parses candidate QR (m=c) or 8-char short code, requires unlocked vault, runs commit-reveal
// (`offer` with H(nonceO) -> verify TV `ack` -> `reveal` with nonceO -> 4-digit SAS), and on
// explicit Phone approval delivers the encrypted owner vault.
import b4a from 'b4a'
import { randomBytes, randomUUID } from 'node:crypto'
import { PAIR_CANDIDATE } from '../../spec/protocols.js'
import { bufEqual } from '../crypto-primitives.js'
import { cleanName } from '../protocol.js'
import {
  computePairCandidateAckMac,
  computePairCandidateOfferMac,
  computePairNonceCommit,
  computePairSasCode,
  derivePairCandidateKeys,
  derivePairSessionKey,
  encryptPairPayload,
  parsePairCandidateInvite
} from '../pairing.js'
import {
  isConnClosedErr,
  lockedVaultError,
  openPairProtoChannel,
  zeroizeBuf,
  zeroizeKeys
} from './pair-transport.js'

export function createCandidateDialer(ctx, { notify, emitEvent } = {}) {
  let accepting = null

  function cleanup(cur, { notifyPeerReason = '' } = {}) {
    if (!cur) return
    if (accepting === cur) accepting = null
    if (notifyPeerReason && cur.ctrl && !cur.ctrl.closed) {
      try {
        cur.ctrl.emit('result', { linked: false, reason: notifyPeerReason, rolledBack: false })
        // ast-grep-ignore: js-no-empty-catch -- control channel may already be closed
      } catch {}
    }
    try {
      cur.ctrl?.close()
      // ast-grep-ignore: js-no-empty-catch -- control channel may already be closed
    } catch {}
    ctx.net.leaveLanTopic('pair-cand:dial')
    if (cur.topicSess && !ctx.life.closing) cur.topicSess.destroy?.().catch(() => {})
    zeroizeBuf(cur.inviteSecret)
    zeroizeKeys(cur.keys)
    zeroizeBuf(cur.nonceO)
    zeroizeBuf(cur.nonceC)
  }

  const unsubLock = ctx.identity.onVaultLock(() => {
    if (!accepting) return
    const cur = accepting
    cleanup(cur, { notifyPeerReason: 'vault_locked' })
    emitEvent({
      type: 'failed',
      sessionId: cur.sessionIdHex,
      step: 'vault',
      reason: 'vault_locked',
      rolledBack: false
    })
    notify()
  })

  async function accept({
    uri = '',
    code = '',
    phoneName = '',
    deviceName = '',
    timeoutMs = 120_000
  } = {}) {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw lockedVaultError()
    const invite = parsePairCandidateInvite(uri || code)
    const keys = derivePairCandidateKeys(invite.candidateSecret)
    const cleanPhoneName = cleanName(phoneName || deviceName, 'PearTube Phone')
    if (accepting) cleanup(accepting, { notifyPeerReason: 'replaced' })

    const topicSess = ctx.net.swarm.join(keys.pairTopic, { server: false, client: true })
    ctx.net.joinLanTopic('pair-cand:dial', keys.pairTopic)
    const skipConns = new WeakSet()
    const deadline = Date.now() + timeoutMs
    const localPub = ctx.net.swarm.keyPair.publicKey
    let opened = null
    let nonceO = null
    let kept = false

    const onRemoteResult = (res) => {
      if (!accepting) return
      const cur = accepting
      cur.abortedReason = res?.reason || 'cancelled'
      cleanup(cur)
      emitEvent({
        type: 'failed',
        sessionId: cur.sessionIdHex,
        step: 'remote',
        reason: cur.abortedReason,
        rolledBack: Boolean(res?.rolledBack)
      })
      notify()
    }

    try {
      let ack = null
      let nonceOCommit = null
      while (true) {
        opened = await openPairProtoChannel(ctx, {
          invite,
          pairTopic: keys.pairTopic,
          topicSess,
          lanTopicName: 'pair-cand:dial',
          deadline,
          skipConns,
          spec: PAIR_CANDIDATE,
          label: 'DevicePairCandidate',
          refused: 'The TV is not currently accepting pairing requests',
          duplicate: 'Candidate pairing already in progress with this device',
          timedOut: 'Timed out opening candidate pairing channel',
          unreachableMessage:
            'Could not reach the TV. Check the code and keep both devices online.',
          topicOnly: !invite.peerKey,
          events: { result: onRemoteResult },
          onClose(closedConn) {
            if (accepting && accepting.conn === closedConn) {
              const cur = accepting
              cleanup(cur)
              emitEvent({
                type: 'failed',
                sessionId: cur.sessionIdHex,
                step: 'connection',
                reason: cur.abortedReason || 'disconnected',
                rolledBack: false
              })
              notify()
            }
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
          if (ctx.life.closing || Date.now() >= deadline || !isConnClosedErr(err, failedConn))
            throw err
          skipConns.add(failedConn)
          continue
        }
        const retryWrongHost =
          !ack?.accepted &&
          !invite.peerKey &&
          (ack?.error === 'invalid_session' || ack?.error === 'expired')
        if (retryWrongHost && Date.now() < deadline) {
          opened.ch.close()
          skipConns.add(opened.conn)
          opened = null
          zeroizeBuf(nonceO)
          nonceO = null
          continue
        }
        break
      }

      if (!ack?.accepted) {
        const reason = ack?.error || 'offer_rejected'
        throw Object.assign(new Error(reason), { code: reason })
      }
      const tvPub = opened.conn.remotePublicKey
      const expectedAckMac = computePairCandidateAckMac(keys.inviteAuthKey, {
        sessionId: invite.sessionId,
        candidatePub: tvPub,
        ownerPub: localPub,
        nonceOCommit,
        nonceC: ack.nonceC,
        deviceName: ack.deviceName
      })
      if (!bufEqual(expectedAckMac, ack.mac)) {
        throw Object.assign(new Error('auth_failed'), { code: 'auth_failed' })
      }

      const revealAck = await opened.ch.call(
        'reveal',
        { sessionId: invite.sessionId, nonceO },
        Math.max(1_000, deadline - Date.now())
      )
      if (!revealAck?.ok) {
        const reason = revealAck?.error || 'reveal_failed'
        throw Object.assign(new Error(reason), { code: reason })
      }

      const sasCode = computePairSasCode(keys.inviteAuthKey, {
        sessionId: invite.sessionId,
        candidatePub: tvPub,
        ownerPub: localPub,
        nonceC: ack.nonceC,
        nonceO
      })

      const sessionIdHex = b4a.toString(invite.sessionId, 'hex')
      const requestId = randomUUID()
      const tvName = cleanName(ack.deviceName, 'PearTube TV')
      accepting = {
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
    } finally {
      if (!kept) {
        opened?.ch?.close()
        ctx.net.leaveLanTopic('pair-cand:dial')
        if (topicSess && !ctx.life.closing) topicSess.destroy?.().catch(() => {})
        zeroizeBuf(nonceO)
        zeroizeBuf(invite.candidateSecret)
        zeroizeKeys(keys)
      }
    }
  }

  async function approve(requestId = '') {
    const cur = accepting
    if (!cur || (requestId && cur.requestId !== requestId && cur.sessionIdHex !== requestId)) {
      throw new Error('No matching candidate pairing session waiting for approval')
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) {
      cleanup(cur, { notifyPeerReason: 'vault_locked' })
      notify()
      throw lockedVaultError()
    }
    if (cur.ctrl.closed || cur.conn.destroyed || cur.conn.destroying) {
      const reason = cur.abortedReason || 'disconnected'
      cleanup(cur)
      notify()
      throw Object.assign(new Error(reason), { code: reason })
    }

    const idVault = ctx.identity.idVault
    const accountChannelKey = idVault.channelKey || ctx.channel?.primaryKey || ''
    const sessionKey = derivePairSessionKey(cur.keys.inviteEncKey, {
      sessionId: cur.sessionId,
      candidatePub: cur.candidatePub,
      nonceC: cur.nonceC,
      nonceO: cur.nonceO
    })
    let encrypted
    try {
      encrypted = encryptPairPayload(sessionKey, {
        masterSeed: idVault.masterSeedHex(),
        channelKey: accountChannelKey,
        accountKey: idVault.accountKey || '',
        inviterName: cur.phoneName
      })
    } finally {
      zeroizeBuf(sessionKey)
    }

    cur.state = 'delivering'
    notify()
    try {
      const res = await cur.ctrl.call(
        'deliver',
        {
          sessionId: cur.sessionId,
          nonce: encrypted.nonce,
          ciphertext: encrypted.ciphertext
        },
        60_000
      )
      const linked = Boolean(res?.linked)
      const reason = res?.reason || ''
      const rolledBack = Boolean(res?.rolledBack)
      cleanup(cur)
      if (linked) {
        emitEvent({
          type: 'linked',
          role: 'owner',
          sessionId: cur.sessionIdHex,
          channelKey: accountChannelKey,
          deviceName: cur.deviceName
        })
      } else {
        emitEvent({
          type: 'failed',
          role: 'owner',
          sessionId: cur.sessionIdHex,
          step: 'deliver',
          reason: reason || 'failed',
          rolledBack
        })
      }
      notify()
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
      cleanup(cur)
      emitEvent({
        type: 'failed',
        role: 'owner',
        sessionId: cur.sessionIdHex,
        step: 'deliver',
        reason: err?.code || err?.message || 'failed',
        rolledBack: false
      })
      notify()
      throw err
    }
  }

  function deny(requestId = '', reason = 'denied') {
    const cur = accepting
    if (!cur || (requestId && cur.requestId !== requestId && cur.sessionIdHex !== requestId)) {
      throw new Error('No matching candidate pairing session waiting for approval')
    }
    const deviceName = cur.deviceName
    const sessionIdHex = cur.sessionIdHex
    cleanup(cur, { notifyPeerReason: reason })
    emitEvent({
      type: 'failed',
      role: 'owner',
      sessionId: sessionIdHex,
      step: 'approval',
      reason,
      rolledBack: false
    })
    notify()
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
    accept,
    approve,
    deny,
    cancel: (reason = 'cancelled') => {
      if (!accepting) return
      const cur = accepting
      cleanup(cur, { notifyPeerReason: reason })
      emitEvent({
        type: 'failed',
        role: 'owner',
        sessionId: cur.sessionIdHex,
        step: 'cancelled',
        reason,
        rolledBack: false
      })
      notify()
    },
    status,
    hasAccepting: () => Boolean(accepting),
    close: () => {
      unsubLock()
      if (accepting) cleanup(accepting, { notifyPeerReason: 'node_closed' })
    }
  }
}
