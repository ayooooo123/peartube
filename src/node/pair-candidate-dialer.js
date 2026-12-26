// Dialer (Phone owner) side of QR-only peartube/pair-candidate/v1:
// Parses pk-pinned candidate QR (peartube://pair/<token>?m=c&pk=<tvKey>), requires unlocked vault,
// runs commit-reveal (`offer` with H(nonceO) -> verify TV `ack` -> `reveal` with nonceO -> 4-digit SAS),
// enforces strict wire field byte caps, and on explicit Phone approval delivers the encrypted owner vault.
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
import { removedDeviceError } from './device-removal.js'
import { leavePeer } from './peer-refs.js'

export function createCandidateDialer(ctx, { notify, emitEvent, removal = null } = {}) {
  let accepting = null
  let dials = 0 // the last dial's number, which names its LAN topic hold
  // The live accept's generation. A newer accept, a cancel, the vault lock and the close each end
  // it (its `endedBy` says which), so a handshake still under way then fails instead of showing its code.
  // Its `ch` is the pairing channel it opens: the end closes it, also before the TV answered, so
  // the TV hears nothing more of it and the accept after it can open its own.
  let generation = { endedBy: '', ch: null }
  // A second scan of the QR whose accept still connects joins that accept: a new one would end it
  // and then find the TV's channel already open. An ended accept is never joined.
  let connecting = null // { uri, promise }

  const endError = ({ endedBy }) => {
    if (endedBy === 'vault_locked') return lockedVaultError()
    if (endedBy === 'device_removed') return removedDeviceError()
    return Object.assign(new Error(endedBy), { code: endedBy })
  }

  function endCurrent(reason, peerReason = reason) {
    const { ch } = generation
    generation.endedBy = reason
    generation = { endedBy: '', ch: null }
    connecting = null
    if (!ch) return
    try {
      ch.emit('result', { linked: false, reason: peerReason, rolledBack: false })
      // ast-grep-ignore: js-no-empty-catch -- control channel may already be closed
    } catch {}
    ch.close()
  }

  function cleanup(cur, { notifyPeerReason = '' } = {}) {
    if (!cur) return
    if (accepting === cur) accepting = null
    if (notifyPeerReason && cur.ctrl && !cur.ctrl.closed) {
      const reason = capUtf8Bytes(notifyPeerReason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
      try {
        cur.ctrl.emit('result', { linked: false, reason, rolledBack: false })
        // ast-grep-ignore: js-no-empty-catch -- control channel may already be closed
      } catch {}
    }
    try {
      cur.ctrl?.close()
      // ast-grep-ignore: js-no-empty-catch -- control channel may already be closed
    } catch {}
    ctx.net.leaveLanTopic(cur.lanTopicName)
    leavePeer(ctx.net.swarm, cur.lanTopicName, cur.peerKey)
    if (cur.topicSess && !ctx.life.closing) cur.topicSess.destroy?.().catch(() => {})
    zeroizeBuf(cur.inviteSecret)
    zeroizeKeys(cur.keys)
    zeroizeBuf(cur.nonceO)
    zeroizeBuf(cur.nonceC)
  }

  const unsubLock = ctx.identity.onVaultLock(() => {
    endCurrent('vault_locked')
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

  function endAccepting(step, reason, peerReason = reason) {
    if (!accepting) return
    const sessionId = accepting.sessionIdHex
    cleanup(accepting, { notifyPeerReason: peerReason })
    emitEvent({ type: 'failed', role: 'owner', sessionId, step, reason, rolledBack: false })
    notify()
  }

  // The TV hears `cancelled`, a reason that every released TV app knows.
  const unsubRemoved = removal?.onRemoved(() => {
    endCurrent('device_removed', 'cancelled')
    endAccepting('removed', removedDeviceError().message, 'cancelled')
  })

  async function accept({ uri = '', phoneName = '', deviceName = '', timeoutMs = 120_000 } = {}) {
    const checking = removal?.check()
    if (checking) {
      const before = generation
      await checking
      if (before !== generation) throw endError(before)
    }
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
    // Each dial holds the LAN topic under its own name: two accepts run side by side, and the
    // first one's end released the other's hold.
    const dial = ++dials
    const lanTopicName = `pair-cand:dial:${dial}`
    ctx.net.joinLanTopic(lanTopicName, keys.pairTopic)
    const skipConns = new WeakSet()
    const deadline = Date.now() + timeoutMs
    const localPub = ctx.net.swarm.keyPair.publicKey
    let opened = null
    let nonceO = null
    let kept = false

    // The TV's `result` and the channel's close end only the session of the channel they came
    // on: a dial still in its handshake, or one another accept replaced, ended the session that
    // waits for approval.
    const onRemoteResult = (res, control) => {
      if (!accepting || accepting.ctrl !== control) return
      const cur = accepting
      cur.abortedReason = capUtf8Bytes(res?.reason || 'cancelled', PAIR_CANDIDATE_MAX_ERROR_BYTES)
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

    // An accept that a later accept, a cancel, the vault lock or the close ended sends nothing more
    // (its end told the TV why and closed its channel), and no code shows.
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
          // An accept that ended while it waited for the TV opens no channel: the accept after it opens one.
          ended: () => gen !== generation && endError(gen),
          opening: (ch) => {
            gen.ch = ch
          },
          events: { result: onRemoteResult },
          onClose(_conn, closedCtrl) {
            if (accepting && accepting.ctrl === closedCtrl) {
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
      ) {
        throw Object.assign(new Error('error_too_long'), { code: 'error_too_long' })
      }
      if (!ack?.accepted) {
        const reason = ack?.error || 'offer_rejected'
        throw Object.assign(new Error(reason), { code: reason })
      }
      if (
        typeof ack.deviceName !== 'string' ||
        b4a.byteLength(ack.deviceName) > PAIR_CANDIDATE_MAX_NAME_BYTES
      ) {
        throw Object.assign(new Error('name_too_long'), { code: 'name_too_long' })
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

      stopIfEnded()
      const revealAck = await opened.ch.call(
        'reveal',
        { sessionId: invite.sessionId, nonceO },
        Math.max(1_000, deadline - Date.now())
      )
      if (
        typeof revealAck?.error === 'string' &&
        b4a.byteLength(revealAck.error) > PAIR_CANDIDATE_MAX_ERROR_BYTES
      ) {
        throw Object.assign(new Error('error_too_long'), { code: 'error_too_long' })
      }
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
      const tvName = capUtf8Bytes(
        cleanName(ack.deviceName, 'PearTube TV'),
        PAIR_CANDIDATE_MAX_NAME_BYTES
      )
      // The newest accept took any earlier session when it started.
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
      gen.ch = null // the session's now: its end tells the TV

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
      // An accept that ended fails with why it ended, whatever its closed channel failed with.
      throw gen !== generation ? endError(gen) : err
    } finally {
      if (!kept) {
        opened?.ch?.close()
        ctx.net.leaveLanTopic(lanTopicName)
        leavePeer(ctx.net.swarm, lanTopicName, invite.peerKey)
        if (topicSess && !ctx.life.closing) topicSess.destroy?.().catch(() => {})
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

  function sessionFor(requestId) {
    const cur = accepting
    if (!cur || (requestId && cur.requestId !== requestId && cur.sessionIdHex !== requestId)) {
      throw new Error('No matching candidate pairing session waiting for approval')
    }
    return cur
  }

  async function approve(requestId = '') {
    const cur = sessionFor(requestId)
    // A failed check keeps the session for another try.
    const checking = removal?.check()
    if (checking) {
      await checking
      sessionFor(cur.requestId)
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
    if (encrypted.ciphertext.byteLength > PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES) {
      cleanup(cur, { notifyPeerReason: 'ciphertext_too_large' })
      notify()
      throw Object.assign(new Error('ciphertext_too_large'), { code: 'ciphertext_too_large' })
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
      const reason = capUtf8Bytes(res?.reason || '', PAIR_CANDIDATE_MAX_ERROR_BYTES)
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
        reason: capUtf8Bytes(err?.code || err?.message || 'failed', PAIR_CANDIDATE_MAX_ERROR_BYTES),
        rolledBack: false
      })
      notify()
      throw err
    }
  }

  function deny(requestId = '', reason = 'denied') {
    const cur = sessionFor(requestId)
    const deviceName = cur.deviceName
    const sessionIdHex = cur.sessionIdHex
    const cleanReason = capUtf8Bytes(reason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
    cleanup(cur, { notifyPeerReason: cleanReason })
    emitEvent({
      type: 'failed',
      role: 'owner',
      sessionId: sessionIdHex,
      step: 'approval',
      reason: cleanReason,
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
    accept: acceptOnce,
    approve,
    deny,
    cancel: (reason = 'cancelled') => {
      const cleanReason = capUtf8Bytes(reason, PAIR_CANDIDATE_MAX_ERROR_BYTES)
      endCurrent(cleanReason)
      endAccepting('cancelled', cleanReason)
    },
    status,
    hasAccepting: () => Boolean(accepting),
    close: () => {
      unsubLock()
      unsubRemoved?.()
      endCurrent('node_closed')
      if (accepting) cleanup(accepting, { notifyPeerReason: 'node_closed' })
    }
  }
}
