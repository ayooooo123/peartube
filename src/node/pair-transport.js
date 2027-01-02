import b4a from 'b4a'
import sodium from 'sodium-native'
import { logger } from '#logger'
import { openChannel } from '../control-channel.js'
import { deriveIdentityFromSeed } from '../mnemonic.js'
import {
  PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES,
  decryptPairPayload,
  derivePairSessionKey,
  encryptPairPayload
} from '../pairing.js'
import { HEX64, cleanName } from '../protocol.js'
import { joinPeer } from './peer-refs.js'

export const codedError = (code) => Object.assign(new Error(code), { code })

export function zeroizeBuf(buf) {
  if (buf && buf.byteLength > 0) sodium.sodium_memzero(buf)
}

export function zeroizeKeys(keys) {
  if (!keys) return
  zeroizeBuf(keys.inviteAuthKey)
  zeroizeBuf(keys.inviteEncKey)
}

export function lockedVaultError() {
  return Object.assign(new Error('vault_locked'), { code: 'vault_locked', status: 423 })
}

export function lanEndpointFor(ctx) {
  return ctx.net.lan?.port && ctx.net.lan?.host
    ? { lanHost: ctx.net.lan.host, lanPort: ctx.net.lan.port }
    : { lanHost: '', lanPort: 0 }
}

export function destroyTopicSession(ctx, sess, label) {
  if (sess && !ctx.life.closing) {
    sess
      .destroy?.()
      .catch((err) => logger.debug(`${label} topic destroy failed:`, err?.message || err))
  }
}

export function unpairConnections(unpairFns) {
  for (const unpair of unpairFns.values()) {
    try {
      unpair()
    } catch (err) {
      logger.debug('pair unpair failed:', err?.message || err)
    }
  }
  unpairFns.clear()
}

export function trackUnpair(unpairFns, conn, unpair) {
  unpairFns.set(conn, unpair)
  conn.once('close', () => {
    if (unpairFns.get(conn) === unpair) unpairFns.delete(conn)
  })
}

export function safeEmitResult(ctrl, reason, { rolledBack = false, close = false } = {}) {
  if (!ctrl) return
  if (reason && !ctrl.closed) {
    try {
      ctrl.emit('result', { linked: false, reason, rolledBack })
    } catch (err) {
      logger.debug('pair result emit skipped:', err?.message || err)
    }
  }
  if (close) {
    try {
      ctrl.close()
    } catch (err) {
      logger.debug('pair control close skipped:', err?.message || err)
    }
  }
}

export function encryptOwnerVaultPayload(
  ctx,
  { inviteEncKey, sessionId, candidatePub, nonceC, nonceO, inviterName }
) {
  const idVault = ctx.identity.idVault
  const accountChannelKey = idVault.channelKey || ctx.channel?.primaryKey || ''
  const sessionKey = derivePairSessionKey(inviteEncKey, {
    sessionId,
    candidatePub,
    nonceC,
    ...(nonceO ? { nonceO } : {})
  })
  try {
    return {
      accountChannelKey,
      encrypted: encryptPairPayload(sessionKey, {
        masterSeed: idVault.masterSeedHex(),
        channelKey: accountChannelKey,
        accountKey: idVault.accountKey || '',
        inviterName
      })
    }
  } finally {
    zeroizeBuf(sessionKey)
  }
}

export function isUsableConn(conn, targetKey, skipConns) {
  if (!conn || conn.destroyed || conn.destroying || skipConns?.has(conn)) return false
  if (!conn.remotePublicKey) return false
  return !targetKey || b4a.equals(conn.remotePublicKey, targetKey)
}

export function isConnClosedErr(err, conn) {
  if (conn && (conn.destroyed || conn.destroying)) return true
  return /connection closed/i.test(err?.message || '')
}

export async function findPairConn(
  ctx,
  { invite, pairTopic, topicSess, lanTopicName, timeoutMs, skipConns, unreachableMessage }
) {
  const targetKey = invite.peerKey ? b4a.from(invite.peerKey, 'hex') : null
  for (const conn of ctx.net.peerConns) {
    if (isUsableConn(conn, targetKey, skipConns)) return conn
  }
  return new Promise((resolve, reject) => {
    const onConn = (conn) => {
      if (isUsableConn(conn, targetKey, skipConns)) settle(null, conn)
    }
    const retryTimer = setInterval(() => {
      topicSess
        ?.refresh?.({ client: true })
        .catch((err) => logger.debug('pair topic refresh failed:', err?.message || err))
    }, 1500)
    retryTimer.unref?.()
    const timer = setTimeout(() => settle(new Error(unreachableMessage)), timeoutMs)
    timer.unref?.()
    const settle = (err, conn) => {
      clearInterval(retryTimer)
      clearTimeout(timer)
      ctx.net.connListeners.delete(onConn)
      if (err) reject(err)
      else resolve(conn)
    }
    ctx.net.connListeners.add(onConn)
    if (invite.peerKey) {
      if (invite.lanHost && invite.lanPort > 0)
        ctx.net.lan?.dialDirect?.(invite.peerKey, invite.lanHost, invite.lanPort)
      joinPeer(ctx.net.swarm, lanTopicName, invite.peerKey)
    }
    ctx.net.joinLanTopic(lanTopicName, pairTopic)
  })
}

export async function openPairProtoChannel(ctx, opts) {
  const {
    invite,
    pairTopic,
    topicSess,
    lanTopicName,
    deadline,
    skipConns,
    spec,
    label,
    refused,
    duplicate,
    timedOut,
    unreachableMessage,
    events = {},
    onClose = null,
    ended = () => null,
    opening = null
  } = opts
  const hasTarget = Boolean(invite.peerKey)
  while (true) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error(timedOut)
    const conn = await findPairConn(ctx, {
      invite,
      pairTopic,
      topicSess,
      lanTopicName,
      timeoutMs: Math.min(30_000, remaining),
      skipConns,
      unreachableMessage
    })
    const end = ended()
    if (end) throw end
    if (conn.destroyed || conn.destroying) {
      skipConns.add(conn)
      continue
    }
    try {
      const openMs = Math.min(hasTarget ? 15_000 : 5_000, Math.max(1_000, deadline - Date.now()))
      const ch = await openChannel(
        conn,
        {
          spec,
          label,
          refused,
          duplicate,
          timedOut,
          events,
          onCreate: opening,
          onClose: onClose ? (ctrl) => onClose(conn, ctrl) : null
        },
        openMs
      )
      return { conn, ch }
    } catch (err) {
      const end = ended()
      if (end) throw end
      const retryable =
        isConnClosedErr(err, conn) ||
        (!hasTarget &&
          (err?.message === refused || err?.message === timedOut || err?.code === 'ETIMEDOUT'))
      if (ctx.life.closing || Date.now() >= deadline || !retryable) throw err
      skipConns.add(conn)
    }
  }
}

export function decryptAndValidateDeliver(localPub, peer, req) {
  if (!req.ciphertext || req.ciphertext.byteLength > PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES)
    return { ok: false, step: 'decrypt', reason: 'ciphertext_too_large' }
  const sessionKey = derivePairSessionKey(peer.matchedKeys.inviteEncKey, {
    sessionId: peer.matchedSessionId,
    candidatePub: localPub,
    nonceC: peer.nonceC,
    nonceO: peer.nonceO
  })
  let payload = null
  try {
    payload = decryptPairPayload(sessionKey, req.nonce, req.ciphertext)
  } finally {
    zeroizeBuf(sessionKey)
  }

  const masterSeedHex =
    typeof payload?.masterSeed === 'string' ? payload.masterSeed.trim().toLowerCase() : ''
  const expectedChannelKey =
    typeof payload?.channelKey === 'string' ? payload.channelKey.trim().toLowerCase() : ''
  const expectedAccountKey =
    typeof payload?.accountKey === 'string' ? payload.accountKey.trim().toLowerCase() : ''
  const inviterName = cleanName(payload?.inviterName || peer.phoneName, 'PearTube Phone')
  if (!HEX64.test(masterSeedHex) || !HEX64.test(expectedChannelKey))
    return { ok: false, step: 'decrypt', reason: 'invalid_payload' }

  const derived = deriveIdentityFromSeed(masterSeedHex)
  let derivedChannelKey = ''
  let derivedAccountKey = ''
  try {
    derivedChannelKey = derived.channelKey
    derivedAccountKey = derived.accountKey
  } finally {
    derived.zeroize()
  }
  if (derivedChannelKey !== expectedChannelKey)
    return { ok: false, step: 'verify', reason: 'channel_mismatch' }
  if (expectedAccountKey && derivedAccountKey !== expectedAccountKey)
    return { ok: false, step: 'verify', reason: 'account_mismatch' }
  return { ok: true, masterSeedHex, expectedChannelKey, derivedAccountKey, inviterName }
}

export async function verifySwitchedIdentity(ctx, { cur, info, verifyCandidateLink, emitEvent }) {
  if (ctx.identity.isVaultLocked()) throw lockedVaultError()
  // Always run built-in channel & account checks first; custom hooks cannot bypass them.
  if (ctx.identity.idVault?.channelKey !== info.expectedChannelKey)
    throw codedError('channel_mismatch')
  if (ctx.account?.open) {
    await ctx.account.open({ join: true })
    const accSt = await ctx.account.status?.()
    if (accSt?.accountKey && accSt.accountKey !== info.derivedAccountKey)
      throw codedError('account_mismatch')
  }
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
    if (check && check.linked === false) throw codedError(check.reason || 'verification_failed')
  }
}
