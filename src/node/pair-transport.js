// Shared transport, topic-matching, and secret-zeroization helpers for device pairing protocols
// (peartube/pair/v1 and peartube/pair-candidate/v1).
import b4a from 'b4a'
import sodium from 'sodium-native'
import { openChannel } from '../control-channel.js'
import { deriveIdentityFromSeed } from '../mnemonic.js'
import { decryptPairPayload, derivePairSessionKey } from '../pairing.js'
import { HEX64, cleanName } from '../protocol.js'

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

export function isUsableConn(conn, targetKey, skipConns) {
  if (!conn || conn.destroyed || conn.destroying || skipConns?.has(conn)) return false
  if (!conn.remotePublicKey) return false
  return !targetKey || b4a.equals(conn.remotePublicKey, targetKey)
}

export function isConnClosedErr(err, conn) {
  if (conn && (conn.destroyed || conn.destroying)) return true
  return /connection closed/i.test(err?.message || '')
}

function hasTopic(topics, wanted) {
  if (!wanted || !topics) return false
  for (const t of topics) {
    if (b4a.equals(t, wanted)) return true
  }
  return false
}

function findTopicConn(
  ctx,
  { pairTopic, topicSess, lanTopicName, timeoutMs, skipConns, unreachableMessage }
) {
  const swarm = ctx.net.swarm
  const lan = ctx.net.lan
  const connByKey = (keyBuf) => {
    for (const c of ctx.net.peerConns) {
      if (isUsableConn(c, keyBuf, skipConns)) return c
    }
    return null
  }
  if (swarm.peers) {
    for (const peerInfo of swarm.peers.values()) {
      if (!hasTopic(peerInfo?.topics, pairTopic)) continue
      const open = connByKey(peerInfo.publicKey)
      if (open) return Promise.resolve(open)
    }
  }
  return new Promise((resolve, reject) => {
    const peerTopicUnsubs = []
    const accept = (conn) => {
      if (!isUsableConn(conn, null, skipConns)) return
      settle(null, conn)
    }
    const watchPeerInfo = (conn, peerInfo) => {
      if (!peerInfo?.on) return
      const onTopic = (topic) => {
        if (!b4a.equals(topic, pairTopic)) return
        accept(conn || connByKey(peerInfo.publicKey))
      }
      peerInfo.on('topic', onTopic)
      peerTopicUnsubs.push(() => peerInfo.off?.('topic', onTopic))
    }
    const onSwarmConn = (conn, peerInfo) => {
      if (hasTopic(peerInfo?.topics, pairTopic)) accept(conn)
      else watchPeerInfo(conn, peerInfo)
    }
    const onLanConn = (conn, info) => {
      if (hasTopic(info?.topics, pairTopic)) accept(conn)
    }
    const onPeerTopic = (conn, topic) => {
      if (b4a.equals(topic, pairTopic)) accept(conn)
    }
    const retryTimer = setInterval(() => {
      topicSess?.refresh?.({ client: true }).catch(() => {})
    }, 1500)
    retryTimer.unref?.()
    const timer = setTimeout(() => settle(new Error(unreachableMessage)), timeoutMs)
    timer.unref?.()
    const settle = (err, conn) => {
      clearInterval(retryTimer)
      clearTimeout(timer)
      swarm.off?.('connection', onSwarmConn)
      swarm.off?.('peer-topic', onPeerTopic)
      lan?.off?.('connection', onLanConn)
      lan?.off?.('peer-topic', onPeerTopic)
      for (const unsub of peerTopicUnsubs) unsub()
      peerTopicUnsubs.length = 0
      if (err) reject(err)
      else resolve(conn)
    }
    swarm.on?.('connection', onSwarmConn)
    swarm.on?.('peer-topic', onPeerTopic)
    lan?.on?.('connection', onLanConn)
    lan?.on?.('peer-topic', onPeerTopic)
    if (swarm.peers) {
      for (const peerInfo of swarm.peers.values()) watchPeerInfo(null, peerInfo)
    }
    ctx.net.joinLanTopic(lanTopicName, pairTopic)
  })
}

export async function findPairConn(
  ctx,
  {
    invite,
    pairTopic,
    topicSess,
    lanTopicName,
    timeoutMs,
    skipConns,
    unreachableMessage,
    topicOnly = false
  }
) {
  const targetKey = invite.peerKey ? b4a.from(invite.peerKey, 'hex') : null
  if (topicOnly && !targetKey) {
    return findTopicConn(ctx, {
      pairTopic,
      topicSess,
      lanTopicName,
      timeoutMs,
      skipConns,
      unreachableMessage
    })
  }
  for (const conn of ctx.net.peerConns) {
    if (isUsableConn(conn, targetKey, skipConns)) return conn
  }
  return new Promise((resolve, reject) => {
    const onConn = (conn) => {
      if (!isUsableConn(conn, targetKey, skipConns)) return
      settle(null, conn)
    }
    const retryTimer = setInterval(() => {
      topicSess?.refresh?.({ client: true }).catch(() => {})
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
      if (invite.lanHost && invite.lanPort > 0) {
        ctx.net.lan?.dialDirect?.(invite.peerKey, invite.lanHost, invite.lanPort)
      }
      try {
        ctx.net.swarm.joinPeer(targetKey)
        // ast-grep-ignore: js-no-empty-catch -- peer join may be skipped if already joined
      } catch {}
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
    topicOnly = false,
    events = {},
    onClose = null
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
      unreachableMessage,
      topicOnly
    })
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
          onClose: onClose ? (ctrl) => onClose(conn, ctrl) : null
        },
        openMs
      )
      return { conn, ch }
    } catch (err) {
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
  if (!HEX64.test(masterSeedHex) || !HEX64.test(expectedChannelKey)) {
    return { ok: false, step: 'decrypt', reason: 'invalid_payload' }
  }

  const derived = deriveIdentityFromSeed(masterSeedHex)
  let derivedChannelKey = ''
  let derivedAccountKey = ''
  try {
    derivedChannelKey = derived.channelKey
    derivedAccountKey = derived.accountKey
  } finally {
    derived.zeroize()
  }
  if (derivedChannelKey !== expectedChannelKey) {
    return { ok: false, step: 'verify', reason: 'channel_mismatch' }
  }
  if (expectedAccountKey && derivedAccountKey !== expectedAccountKey) {
    return { ok: false, step: 'verify', reason: 'account_mismatch' }
  }
  return { ok: true, masterSeedHex, expectedChannelKey, derivedAccountKey, inviterName }
}

export async function verifySwitchedIdentity(ctx, { cur, info, verifyCandidateLink, emitEvent }) {
  if (ctx.identity.isVaultLocked()) throw lockedVaultError()
  // Always run built-in channel & account checks first; custom hooks run after and cannot bypass them.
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
  }
}
