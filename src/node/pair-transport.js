// Shared transport, verification, and secret-zeroization helpers for device pairing protocols
// (peartube/pair/v1 and peartube/pair-candidate/v1).
import b4a from 'b4a'
import sodium from 'sodium-native'
import { openChannel } from '../control-channel.js'
import { deriveIdentityFromSeed } from '../mnemonic.js'
import {
  PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES,
  decryptPairPayload,
  derivePairSessionKey
} from '../pairing.js'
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

// The peers that pairing dials named for themselves, per swarm, by dial (the dial's LAN topic
// name). A dial owns its peer's name when no other part of the node had named the peer, or
// another dial owns it; a dial that found the peer named elsewhere holds nothing, so its end
// leaves the peer named.
const peerHolds = new WeakMap()

function holdPeer(swarm, id, key) {
  let holds = peerHolds.get(swarm)
  if (!holds) peerHolds.set(swarm, (holds = new Map()))
  const hex = b4a.toString(key, 'hex')
  if (!holds.has(id) && ([...holds.values()].includes(hex) || !swarm.peers?.get(hex)?.explicit)) {
    holds.set(id, hex)
  }
  try {
    swarm.joinPeer(key)
    // ast-grep-ignore: js-no-empty-catch -- peer join may be skipped if already joined
  } catch {}
}

// The dial `id` ended: the swarm leaves its peer when that dial named the peer and no other dial
// still holds it.
export function releasePeer(swarm, id) {
  const holds = peerHolds.get(swarm)
  const hex = holds?.get(id)
  if (!hex) return
  holds.delete(id)
  if (![...holds.values()].includes(hex)) swarm.leavePeer?.(b4a.from(hex, 'hex'))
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
      holdPeer(ctx.net.swarm, lanTopicName, targetKey)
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
      unreachableMessage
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
  if (!req.ciphertext || req.ciphertext.byteLength > PAIR_CANDIDATE_MAX_CIPHERTEXT_BYTES) {
    return { ok: false, step: 'decrypt', reason: 'ciphertext_too_large' }
  }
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
