// Dialer side and delegated-payload adoption helpers for unified peartube/pair/v2 pairing.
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
import { parsePairCandidateInvite, parsePairInvite } from '../pairing.js'
import { cleanName, safeEqual } from '../protocol.js'
import { openPairV2Client, openWritableMailbox, readMailboxSealed } from './pair-v2-mailbox.js'
import { findPairConn, lockedVaultError, zeroizeBuf } from './pair-transport.js'
import { logger } from '#logger'

export function formatPairV2Status({ active, accepting, joining, lastEvent }) {
  const acceptSt = accepting
    ? {
        requestId: accepting.requestId,
        sessionId: accepting.sessionIdHex,
        sasCode: accepting.sasCode,
        deviceName: accepting.deviceName,
        peerKey: accepting.peerKey,
        state: accepting.state
      }
    : null
  if (active?.mode === 'candidate') {
    return {
      active: true,
      mode: 'candidate',
      sessionId: active.sessionIdHex,
      qrPayload: active.qrPayload,
      mailboxKey: active.keys.mailboxKey,
      expiresAt: active.expiresAt,
      state: active.state,
      phoneConnected: active.phoneConnected ? { ...active.phoneConnected } : null,
      sasCode: active.sasCode,
      joining: joining ? { ...joining } : null,
      accepting: acceptSt,
      lastEvent
    }
  }
  return {
    active: Boolean(active),
    mode: active ? 'inviter' : '',
    ...(active
      ? {
          sessionId: active.sessionIdHex,
          uri: active.uri,
          code: active.code,
          mailboxKey: active.keys.mailboxKey,
          expiresAt: active.expiresAt,
          pendingRequest: active.pending
            ? {
                requestId: active.pending.requestId,
                deviceName: active.pending.deviceName,
                sasCode: active.pending.sasCode,
                devicePublicKey: active.pending.devicePublicKey,
                peerKey: b4a.toString(active.pending.joinerPub, 'hex')
              }
            : null
        }
      : {}),
    joining: joining ? { ...joining } : null,
    accepting: acceptSt,
    lastEvent
  }
}

export async function applyDelegatedPayload(
  ctx,
  payload,
  devKp,
  { verifyLink = null, verifyCandidateLink = null, sessionIdHex = '' } = {}
) {
  if (ctx.identity.isVaultLocked()) throw lockedVaultError()
  const tx = ctx.identity.beginSeedSwitch()
  try {
    ctx.identity.adoptDelegatedCredentials(payload, devKp)
    if (ctx.account?.open) await ctx.account.open({ join: true })
    const verifier = verifyLink || verifyCandidateLink
    if (typeof verifier === 'function') {
      const check = await verifier({
        channelKey: payload.channelKey,
        accountKey: payload.accountKey,
        rootPublicKey: payload.rootPublicKey,
        devicePublicKey: devKp.publicKeyHex,
        sessionId: sessionIdHex
      })
      if (check && check.linked === false) {
        throw Object.assign(new Error(check.reason || 'verification_failed'), {
          code: check.reason || 'verification_failed'
        })
      }
    }
    tx.commit()
  } catch (err) {
    tx.rollback()
    throw err
  }
  const reopenNeeded = Boolean(
    ctx.channel?.isGuest || ctx.channel?.primaryKey !== payload.channelKey
  )
  if (!reopenNeeded && ctx.channel?.channel && !ctx.channel.channel.writable) {
    const wHex = b4a.toString(ctx.channel.channel.local.key, 'hex')
    const vault = ctx.identity.idVault
    if (vault?.signChannelClaim) {
      await ctx.channel
        .append({
          type: 'claim',
          ...vault.signChannelClaim(ctx.channel.primaryKey, wHex),
          alias: cleanName(payload.deviceName, 'New Device')
        })
        .catch((err) => {
          logger.debug('pair-v2-dial op failed:', err?.message || err)
        })
    }
  }
  return { reopenNeeded }
}

function awaitDirectDecision(wire, helloMsg, timeoutMs) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ closedEarly: true }), timeoutMs)
    timer.unref?.()
    wire.onMessage((msg) => {
      if (msg.type !== 'decision') return
      clearTimeout(timer)
      resolve(msg)
    })
    wire.onClose(() => {
      clearTimeout(timer)
      resolve({ closedEarly: true })
    })
    wire.send(helloMsg)
  })
}

export async function runPairV2Join(ctx, hooks, opts = {}) {
  const { setJoining, notify, verifyCandidateLink } = hooks
  const {
    uri = '',
    code = '',
    deviceName = '',
    timeoutMs = 120_000,
    applyNow = true,
    mailboxOnly = false
  } = opts
  const invite = parsePairInvite(uri || code)
  if (invite.mode === 'candidate') {
    throw new Error('Candidate pairing link (m=c) requires pairAccept')
  }
  const keys = derivePairV2Keys(invite.sessionId, invite.inviteSecret)
  const sessionIdHex = b4a.toString(invite.sessionId, 'hex')
  const cleanDevName = cleanName(deviceName, 'New Device')
  const devKp = ctx.identity.ensureDeviceKeyPair()
  const topicSess = ctx.net.swarm.join(keys.pairTopic, { server: true, client: true })
  ctx.net.joinLanTopic('pair-v2:join', keys.pairTopic)
  const deadline = Date.now() + timeoutMs
  let wire = null
  let sasCode = ''
  let sealedHex = ''

  try {
    if (!mailboxOnly) {
      const conn = await findPairConn(ctx, {
        invite,
        pairTopic: keys.pairTopic,
        topicSess,
        lanTopicName: 'pair-v2:join',
        timeoutMs: Math.min(30_000, Math.max(1_000, deadline - Date.now())),
        skipConns: new WeakSet(),
        unreachableMessage: 'Could not reach the other device'
      })
      wire = await openPairV2Client(conn, Math.min(15_000, Math.max(1_000, deadline - Date.now())))
      const localPub = ctx.net.swarm.keyPair.publicKey
      const inviterPub = conn.remotePublicKey
      sasCode = computePairV2Sas(invite.inviteSecret, inviterPub, localPub)
      setJoining({ sasCode, deviceName: cleanDevName, startedAt: Date.now() })
      notify()
      const mac = computePairV2Mac(keys.authKey, {
        role: 'hello',
        sessionId: invite.sessionId,
        inviterPub,
        joinerPub: localPub,
        devicePublicKey: devKp.publicKeyHex,
        sealPublicKey: devKp.sealPublicKey,
        deviceName: cleanDevName
      })
      const decision = await awaitDirectDecision(
        wire,
        {
          type: 'hello',
          sessionId: sessionIdHex,
          devicePublicKey: devKp.publicKeyHex,
          sealPublicKey: devKp.sealPublicKey,
          deviceName: cleanDevName,
          mac
        },
        Math.max(1_000, deadline - Date.now())
      )
      if (decision && decision.approved === false) {
        throw new Error(decision.error || 'Pairing was not approved')
      }
      if (decision?.sealed) sealedHex = decision.sealed
    }

    if (!sealedHex) {
      const mbRecord = await readMailboxSealed(ctx, sessionIdHex, keys.mailboxKeyBuf, {
        timeoutMs: Math.max(2_000, deadline - Date.now()),
        isCancelled: () => ctx.life.closing
      })
      if (!mbRecord?.approved || !mbRecord.sealed) {
        throw new Error(mbRecord?.error || 'Async pairing mailbox rejected')
      }
      sealedHex = mbRecord.sealed
      if (!sasCode && mbRecord.sasCode) sasCode = mbRecord.sasCode
    }

    const payload = unsealPairV2Envelope(sealedHex, devKp.sealKeyPair, devKp.publicKeyHex)
    if (!payload) throw new Error('Received invalid sealed pairing payload')

    let reopenNeeded = true
    if (applyNow && !ctx.identity.isVaultLocked()) {
      ;({ reopenNeeded } = await applyDelegatedPayload(ctx, payload, devKp, {
        verifyCandidateLink,
        sessionIdHex
      }))
    }
    return {
      paired: true,
      sasCode,
      channelKey: payload.channelKey,
      accountKey: payload.accountKey,
      rootPublicKey: payload.rootPublicKey,
      devicePublicKey: devKp.publicKeyHex,
      inviterDevicePublicKey: payload.inviterDevicePublicKey || '',
      mailboxKey: keys.mailboxKey,
      reopenNeeded
    }
  } finally {
    setJoining(null)
    wire?.close()
    ctx.net.leaveLanTopic('pair-v2:join')
    if (topicSess && !ctx.life.closing)
      topicSess.destroy?.().catch((err) => {
        logger.debug('pair-v2-dial op failed:', err?.message || err)
      })
    zeroizeBuf(invite.inviteSecret)
    keys.zeroize()
    notify()
  }
}

export async function runPairV2Accept(ctx, hooks, opts = {}) {
  const { setAccepting, cleanupCurrent, emitEvent, notify } = hooks
  const { uri = '', phoneName = '', deviceName = '', timeoutMs = 120_000 } = opts
  if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw lockedVaultError()
  const invite = parsePairCandidateInvite(uri)
  const keys = derivePairV2Keys(invite.sessionId, invite.candidateSecret)
  const sessionIdHex = b4a.toString(invite.sessionId, 'hex')
  const cleanPhoneName = cleanName(phoneName || deviceName, 'PearTube Phone')
  cleanupCurrent('replaced')
  const topicSess = ctx.net.swarm.join(keys.pairTopic, { server: false, client: true })
  ctx.net.joinLanTopic('pair-v2:dial', keys.pairTopic)
  const deadline = Date.now() + timeoutMs
  let kept = false
  let wire = null
  try {
    const conn = await findPairConn(ctx, {
      invite,
      pairTopic: keys.pairTopic,
      topicSess,
      lanTopicName: 'pair-v2:dial',
      timeoutMs: Math.min(30_000, Math.max(1_000, deadline - Date.now())),
      skipConns: new WeakSet(),
      unreachableMessage: 'Could not reach the TV'
    })
    wire = await openPairV2Client(conn, Math.min(15_000, Math.max(1_000, deadline - Date.now())))
    const localPub = ctx.net.swarm.keyPair.publicKey
    const tvPub = conn.remotePublicKey
    const mac = computePairV2Mac(keys.authKey, {
      role: 'offer',
      sessionId: invite.sessionId,
      inviterPub: localPub,
      joinerPub: tvPub,
      deviceName: cleanPhoneName
    })
    const ack = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for candidate ack')),
        15_000
      )
      timer.unref?.()
      wire.onMessage((msg) => {
        if (msg.type !== 'ack') return
        clearTimeout(timer)
        resolve(msg)
      })
      wire.onClose(() => {
        clearTimeout(timer)
        reject(new Error('Candidate connection closed'))
      })
      wire.send({ type: 'offer', sessionId: sessionIdHex, deviceName: cleanPhoneName, mac })
    })
    if (!ack?.accepted) throw new Error(ack?.error || 'offer_rejected')
    const expectedAck = computePairV2Mac(keys.authKey, {
      role: 'ack',
      sessionId: invite.sessionId,
      inviterPub: localPub,
      joinerPub: tvPub,
      devicePublicKey: ack.devicePublicKey || '',
      sealPublicKey: ack.sealPublicKey || '',
      deviceName: ack.deviceName || ''
    })
    if (!safeEqual(expectedAck, ack.mac || '')) throw new Error('auth_failed')
    const sasCode = computePairV2Sas(invite.candidateSecret, localPub, tvPub)
    const requestId = randomUUID()
    const tvName = cleanName(ack.deviceName, 'PearTube TV')
    const session = {
      requestId,
      sessionId: b4a.from(invite.sessionId),
      sessionIdHex,
      sessionSecret: invite.candidateSecret,
      keys,
      sasCode,
      deviceName: tvName,
      peerKey: b4a.toString(tvPub, 'hex'),
      devicePublicKey: String(ack.devicePublicKey || '').toLowerCase(),
      sealPublicKey: String(ack.sealPublicKey || '').toLowerCase(),
      conn,
      wire,
      topicSess,
      state: 'sas'
    }
    setAccepting(session)
    kept = true
    emitEvent({
      type: 'sas',
      role: 'owner',
      sessionId: sessionIdHex,
      requestId,
      code: sasCode,
      deviceName: tvName,
      peerKey: session.peerKey
    })
    notify()
    return {
      mode: 'candidate',
      requestId,
      sessionId: sessionIdHex,
      sasCode,
      deviceName: tvName,
      peerKey: session.peerKey,
      state: 'sas'
    }
  } finally {
    if (!kept) {
      wire?.close()
      ctx.net.leaveLanTopic('pair-v2:dial')
      if (topicSess && !ctx.life.closing)
        topicSess.destroy?.().catch((err) => {
          logger.debug('pair-v2-dial op failed:', err?.message || err)
        })
      zeroizeBuf(invite.candidateSecret)
      keys.zeroize()
    }
  }
}

export async function approveCandidateAccept(
  ctx,
  cur,
  { idVault, channelKey, retainMailbox, cleanup, notify }
) {
  const envelope = buildPairV2Envelope(idVault, {
    targetDevicePublicKey: cur.devicePublicKey,
    targetDeviceName: cur.deviceName,
    channelKey
  })
  const sealed = sealPairV2Envelope(envelope, cur.sealPublicKey)
  const mailbox = await openWritableMailbox(ctx, cur.sessionIdHex, cur.keys.mailboxKeyPair)
  await mailbox.appendSealed({
    v: 2,
    sessionId: cur.sessionIdHex,
    approved: true,
    sealed,
    sasCode: cur.sasCode
  })
  retainMailbox(mailbox, 60_000)

  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Timed out waiting for candidate result')),
      30_000
    )
    timer.unref?.()
    cur.wire.onMessage((msg) => {
      if (msg.type !== 'result') return
      clearTimeout(timer)
      resolve(msg)
    })
    cur.wire.send({
      type: 'deliver',
      sessionId: cur.sessionIdHex,
      sealed,
      mailboxKey: mailbox.keyHex
    })
  })
  cleanup(cur)
  notify()
  return {
    approved: Boolean(result.linked),
    linked: Boolean(result.linked),
    reason: result.reason || '',
    rolledBack: Boolean(result.rolledBack),
    sasCode: cur.sasCode,
    deviceName: cur.deviceName,
    channelKey,
    mailboxKey: mailbox.keyHex
  }
}
