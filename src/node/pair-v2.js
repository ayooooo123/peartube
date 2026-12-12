// Unified async sealed-box device pairing state machine (peartube/pair/v2).
// Handles both `mode: 'inviter'` and `mode: 'candidate'` with 6-digit BLAKE2b SAS,
// X25519 crypto_box_seal delegated credential envelopes (NEVER masterSeed), and async mailbox Hypercores.
import b4a from 'b4a'
import { randomUUID } from 'node:crypto'
import {
  buildPairV2Envelope,
  computePairV2Mac,
  computePairV2Sas,
  derivePairV2Keys,
  sealPairV2Envelope,
  unsealPairV2Envelope
} from '../pair-v2-crypto.js'
import { PAIR_DEFAULT_TTL_MS, createPairCandidateInvite, createPairInvite } from '../pairing.js'
import { cleanName, safeEqual } from '../protocol.js'
import {
  applyDelegatedPayload,
  approveCandidateAccept,
  formatPairV2Status,
  runPairV2Accept,
  runPairV2Join
} from './pair-v2-dial.js'
import { openWritableMailbox, pairPairV2Host } from './pair-v2-mailbox.js'
import { lockedVaultError, zeroizeBuf } from './pair-transport.js'
import { logger } from '#logger'

export function createPairV2(ctx, { verifyCandidateLink = null } = {}) {
  let active = null
  let accepting = null
  let joining = null
  let lastEvent = null
  const changeListeners = new Set()
  const eventListeners = new Set()
  const unpairFns = new Map()
  const retainedMailboxes = new Set()

  function emitEvent(ev) {
    lastEvent = { ...ev, at: Date.now() }
    for (const fn of eventListeners) {
      try {
        fn(lastEvent)
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt pairing
      } catch {}
    }
  }

  const status = () => formatPairV2Status({ active, accepting, joining, lastEvent })

  function notify() {
    const snap = status()
    for (const fn of changeListeners) {
      try {
        fn(snap)
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt pairing
      } catch {}
    }
    ctx.update()
  }

  function unpairAll() {
    for (const unpair of unpairFns.values()) unpair()
    unpairFns.clear()
  }

  function retainMailbox(mailbox, ttlMs) {
    if (!mailbox) return
    const entry = { mailbox, timer: null }
    retainedMailboxes.add(entry)
    entry.timer = setTimeout(
      () => {
        retainedMailboxes.delete(entry)
        mailbox.close().catch((err) => {
          logger.debug('pair-v2 op failed:', err?.message || err)
        })
      },
      Math.max(5_000, ttlMs)
    )
    entry.timer.unref?.()
  }

  function endActive(reason = 'Pairing session cancelled', { keepMailbox = false } = {}) {
    const cur = active
    if (!cur) return
    active = null
    clearTimeout(cur.timer)
    unpairAll()
    if (cur.pending?.wire && !cur.pending.wire.closed) {
      cur.pending.wire.send({ type: 'decision', approved: false, error: reason })
      cur.pending.wire.close()
    }
    if (cur.peer?.wire && !cur.peer.wire.closed) {
      cur.peer.wire.send({ type: 'result', linked: false, reason, rolledBack: false })
      cur.peer.wire.close()
    }
    ctx.net.leaveLanTopic('pair-v2:host')
    if (cur.topicSession && !ctx.life.closing)
      cur.topicSession.destroy?.().catch((err) => {
        logger.debug('pair-v2 op failed:', err?.message || err)
      })
    if (cur.mailboxPromise) {
      cur.mailboxPromise
        .then((mb) => {
          if (keepMailbox && !ctx.life.closing) {
            retainMailbox(mb, Math.max(15_000, cur.expiresAt - Date.now()))
          } else {
            mb.close().catch((err) => {
              logger.debug('pair-v2 op failed:', err?.message || err)
            })
          }
        })
        .catch((err) => {
          logger.debug('pair-v2 op failed:', err?.message || err)
        })
    }
    zeroizeBuf(cur.sessionSecret)
    cur.keys?.zeroize()
    notify()
  }

  function cleanupAccepting(cur, notifyReason = '') {
    if (!cur) return
    if (accepting === cur) accepting = null
    if (notifyReason && cur.wire && !cur.wire.closed) {
      cur.wire.send({ type: 'result', linked: false, reason: notifyReason, rolledBack: false })
    }
    cur.wire?.close()
    ctx.net.leaveLanTopic('pair-v2:dial')
    if (cur.topicSess && !ctx.life.closing)
      cur.topicSess.destroy?.().catch((err) => {
        logger.debug('pair-v2 op failed:', err?.message || err)
      })
    zeroizeBuf(cur.sessionSecret)
    cur.keys?.zeroize()
  }

  function handleInviterMessage(cur, conn, wire, msg) {
    if (msg.type !== 'hello') return
    if (!conn.remotePublicKey || msg.sessionId !== cur.sessionIdHex) {
      wire.send({ type: 'decision', approved: false, error: 'Invalid pairing session' })
      return
    }
    const deviceName = cleanName(msg.deviceName, 'New Device')
    const expectedMac = computePairV2Mac(cur.keys.authKey, {
      role: 'hello',
      sessionId: cur.sessionId,
      inviterPub: ctx.net.swarm.keyPair.publicKey,
      joinerPub: conn.remotePublicKey,
      devicePublicKey: msg.devicePublicKey || '',
      sealPublicKey: msg.sealPublicKey || '',
      deviceName
    })
    if (!safeEqual(expectedMac, msg.mac || '')) {
      wire.send({ type: 'decision', approved: false, error: 'Pairing authentication failed' })
      return
    }
    const sasCode = computePairV2Sas(
      cur.sessionSecret,
      ctx.net.swarm.keyPair.publicKey,
      conn.remotePublicKey
    )
    const requestId = randomUUID()
    cur.pending = {
      requestId,
      deviceName,
      sasCode,
      conn,
      wire,
      joinerPub: b4a.from(conn.remotePublicKey),
      devicePublicKey: String(msg.devicePublicKey || '').toLowerCase(),
      sealPublicKey: String(msg.sealPublicKey || '').toLowerCase()
    }
    emitEvent({
      type: 'sas',
      role: 'inviter',
      sessionId: cur.sessionIdHex,
      requestId,
      code: sasCode,
      deviceName
    })
    notify()
  }

  async function handleCandidateMessage(cur, conn, wire, msg) {
    if (msg.type === 'offer') {
      if (!conn.remotePublicKey || msg.sessionId !== cur.sessionIdHex) {
        wire.send({ type: 'ack', accepted: false, error: 'invalid_session' })
        return
      }
      const phoneName = cleanName(msg.deviceName, 'PearTube Phone')
      const expectedMac = computePairV2Mac(cur.keys.authKey, {
        role: 'offer',
        sessionId: cur.sessionId,
        inviterPub: conn.remotePublicKey,
        joinerPub: ctx.net.swarm.keyPair.publicKey,
        deviceName: phoneName
      })
      if (!safeEqual(expectedMac, msg.mac || '')) {
        wire.send({ type: 'ack', accepted: false, error: 'auth_failed' })
        return
      }
      const devKp = cur.deviceKeyPair
      const ackMac = computePairV2Mac(cur.keys.authKey, {
        role: 'ack',
        sessionId: cur.sessionId,
        inviterPub: conn.remotePublicKey,
        joinerPub: ctx.net.swarm.keyPair.publicKey,
        devicePublicKey: devKp.publicKeyHex,
        sealPublicKey: devKp.sealPublicKey,
        deviceName: cur.deviceName
      })
      const sasCode = computePairV2Sas(
        cur.sessionSecret,
        conn.remotePublicKey,
        ctx.net.swarm.keyPair.publicKey
      )
      cur.peer = { conn, wire, ownerPub: b4a.from(conn.remotePublicKey), phoneName, sasCode }
      cur.state = 'sas'
      cur.sasCode = sasCode
      cur.phoneConnected = { phoneName, ownerPub: b4a.toString(conn.remotePublicKey, 'hex') }
      wire.send({
        type: 'ack',
        accepted: true,
        devicePublicKey: devKp.publicKeyHex,
        sealPublicKey: devKp.sealPublicKey,
        deviceName: cur.deviceName,
        mac: ackMac
      })
      emitEvent({
        type: 'phoneConnected',
        sessionId: cur.sessionIdHex,
        phoneName,
        ownerPub: cur.phoneConnected.ownerPub
      })
      emitEvent({ type: 'sas', sessionId: cur.sessionIdHex, code: sasCode, phoneName })
      notify()
      return
    }
    if (msg.type === 'deliver' && cur.peer?.conn === conn) {
      const payload = unsealPairV2Envelope(
        msg.sealed,
        cur.deviceKeyPair.sealKeyPair,
        cur.deviceKeyPair.publicKeyHex
      )
      if (!payload) {
        wire.send({ type: 'result', linked: false, reason: 'invalid_payload', rolledBack: false })
        return
      }
      try {
        const { reopenNeeded } = await applyDelegatedPayload(ctx, payload, cur.deviceKeyPair, {
          verifyLink: cur.verifyLink,
          verifyCandidateLink,
          sessionIdHex: cur.sessionIdHex
        })
        wire.send({ type: 'result', linked: true, reason: '', rolledBack: false })
        emitEvent({
          type: 'linked',
          sessionId: cur.sessionIdHex,
          channelKey: payload.channelKey,
          accountKey: payload.accountKey,
          rootPublicKey: payload.rootPublicKey,
          reopenNeeded
        })
        endActive('', { keepMailbox: false })
      } catch (err) {
        const reason = err?.code || err?.message || 'verification_failed'
        wire.send({ type: 'result', linked: false, reason, rolledBack: true })
        emitEvent({
          type: 'failed',
          sessionId: cur.sessionIdHex,
          step: 'verifying',
          reason,
          rolledBack: true
        })
        endActive(reason)
      }
    }
  }

  function serveOnConn(conn) {
    if (!active || unpairFns.has(conn) || conn.destroyed || conn.destroying) return
    const unpair = pairPairV2Host(conn, (wire) => {
      wire.onMessage((msg) => {
        const cur = active
        if (!cur || Date.now() > cur.expiresAt) return
        if (cur.mode === 'inviter') handleInviterMessage(cur, conn, wire, msg)
        else
          handleCandidateMessage(cur, conn, wire, msg).catch((err) => {
            logger.debug('pair-v2 op failed:', err?.message || err)
          })
      })
      wire.onClose(() => {
        if (active?.pending?.wire === wire) {
          active.pending = null
          notify()
        }
      })
    })
    unpairFns.set(conn, unpair)
    conn.once('close', () => {
      if (unpairFns.get(conn) === unpair) unpairFns.delete(conn)
    })
  }

  ctx.net.connListeners.add(serveOnConn)
  const unsubLock = ctx.identity.onVaultLock(() => endActive('Vault locked'))

  function start({
    mode = 'inviter',
    ttlMs = PAIR_DEFAULT_TTL_MS,
    deviceName = '',
    verifyLink = null
  } = {}) {
    const isCandidate = mode === 'candidate'
    if (isCandidate) {
      if (ctx.identity.isVaultLocked()) throw lockedVaultError()
    } else {
      if (ctx.identity.isVaultLocked()) throw new Error('Unlock your vault before adding a device')
      const vault = ctx.identity.idVault || ctx.identity.ensureVault?.()
      if (!vault) throw new Error('Unlock your vault before adding a device')
    }
    endActive('Replaced by a new pairing session')
    const boundedTtl = Math.min(Math.max(1_000, Number(ttlMs) || PAIR_DEFAULT_TTL_MS), 15 * 60_000)
    const lanEp =
      ctx.net.lan?.port && ctx.net.lan?.host
        ? { host: ctx.net.lan.host, port: ctx.net.lan.port }
        : null
    const peerKey = b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex')
    const invite = isCandidate
      ? createPairCandidateInvite({
          peerKey,
          lanHost: lanEp?.host || '',
          lanPort: lanEp?.port || 0
        })
      : createPairInvite({ peerKey, lanHost: lanEp?.host || '', lanPort: lanEp?.port || 0 })
    const sessionSecret = isCandidate ? invite.candidateSecret : invite.inviteSecret
    const keys = derivePairV2Keys(invite.sessionId, sessionSecret)
    const expiresAt = Date.now() + boundedTtl
    const topicSession = ctx.net.swarm.join(keys.pairTopic, { server: true, client: true })
    ctx.net.joinLanTopic('pair-v2:host', keys.pairTopic)
    const timer = setTimeout(() => endActive('Pairing session expired'), boundedTtl)
    timer.unref?.()

    const mailboxPromise = isCandidate
      ? null
      : openWritableMailbox(ctx, invite.sessionIdHex, keys.mailboxKeyPair)
    active = {
      mode: isCandidate ? 'candidate' : 'inviter',
      sessionId: invite.sessionId,
      sessionIdHex: invite.sessionIdHex,
      sessionSecret,
      keys,
      topicSession,
      mailboxPromise,
      uri: invite.uri || '',
      code: invite.code || '',
      qrPayload: invite.qrPayload || '',
      expiresAt,
      deviceName: cleanName(deviceName, isCandidate ? 'PearTube TV' : 'PearTube Device'),
      deviceKeyPair: isCandidate ? ctx.identity.ensureDeviceKeyPair() : null,
      verifyLink: typeof verifyLink === 'function' ? verifyLink : null,
      state: 'waiting',
      phoneConnected: null,
      sasCode: '',
      timer,
      pending: null,
      peer: null
    }
    for (const conn of ctx.net.peerConns) serveOnConn(conn)
    notify()
    return status()
  }

  async function approve(requestId = '', { deliverDirect = true } = {}) {
    const idVault = ctx.identity.idVault
    if (ctx.identity.isVaultLocked() || !idVault) throw lockedVaultError()
    const channelKey = idVault.channelKey || ctx.channel?.primaryKey || ''

    if (!active?.pending && accepting) {
      const cur = accepting
      if (requestId && cur.requestId !== requestId && cur.sessionIdHex !== requestId) {
        throw new Error('No matching pairing session waiting for approval')
      }
      return approveCandidateAccept(ctx, cur, {
        idVault,
        channelKey,
        retainMailbox,
        cleanup: cleanupAccepting,
        notify
      })
    }

    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId)) {
      throw new Error('No matching pairing request waiting for approval')
    }
    const envelope = buildPairV2Envelope(idVault, {
      targetDevicePublicKey: req.devicePublicKey,
      targetDeviceName: req.deviceName,
      channelKey
    })
    const sealed = sealPairV2Envelope(envelope, req.sealPublicKey)
    const mailbox = await cur.mailboxPromise
    await mailbox.appendSealed({
      v: 2,
      sessionId: cur.sessionIdHex,
      approved: true,
      sealed,
      sasCode: req.sasCode
    })
    cur.pending = null
    if (req.wire && !req.wire.closed) {
      req.wire.send({
        type: 'decision',
        approved: true,
        asyncMailbox: !deliverDirect,
        mailboxKey: mailbox.keyHex,
        ...(deliverDirect ? { sealed } : {}),
        error: ''
      })
    }
    endActive('Pairing completed', { keepMailbox: true })
    return {
      approved: true,
      deviceName: req.deviceName,
      sasCode: req.sasCode,
      devicePublicKey: req.devicePublicKey,
      mailboxKey: mailbox.keyHex
    }
  }

  function deny(requestId = '', reason = 'denied') {
    if (!active?.pending && accepting) {
      const cur = accepting
      if (requestId && cur.requestId !== requestId && cur.sessionIdHex !== requestId) {
        throw new Error('No matching pairing session waiting for approval')
      }
      const name = cur.deviceName
      cleanupAccepting(cur, reason)
      notify()
      return { denied: true, deviceName: name }
    }
    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId)) {
      throw new Error('No matching pairing request waiting for approval')
    }
    cur.pending = null
    if (req.wire && !req.wire.closed) {
      req.wire.send({ type: 'decision', approved: false, error: 'Pairing denied by device owner' })
    }
    notify()
    return { denied: true, deviceName: req.deviceName }
  }

  return {
    start,
    cancel: (reason = 'cancelled') => {
      endActive(reason)
      if (accepting) {
        cleanupAccepting(accepting, reason)
        notify()
      }
      return status()
    },
    status,
    approve,
    deny,
    join: (opts) =>
      runPairV2Join(
        ctx,
        {
          setJoining: (next) => {
            joining = next
          },
          notify,
          verifyCandidateLink
        },
        opts
      ),
    accept: (opts) =>
      runPairV2Accept(
        ctx,
        {
          setAccepting: (next) => {
            accepting = next
          },
          cleanupCurrent: (reason) => cleanupAccepting(accepting, reason),
          emitEvent,
          notify
        },
        opts
      ),
    onChange: (fn) => {
      changeListeners.add(fn)
      return () => changeListeners.delete(fn)
    },
    onEvent: (fn) => {
      eventListeners.add(fn)
      return () => eventListeners.delete(fn)
    },
    close: () => {
      unsubLock()
      ctx.net.connListeners.delete(serveOnConn)
      endActive('Node closed', { keepMailbox: false })
      if (accepting) cleanupAccepting(accepting, 'node_closed')
      for (const entry of [...retainedMailboxes]) {
        clearTimeout(entry.timer)
        retainedMailboxes.delete(entry)
        entry.mailbox.close().catch((err) => {
          logger.debug('pair-v2 op failed:', err?.message || err)
        })
      }
    }
  }
}
