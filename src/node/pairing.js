import b4a from 'b4a'
import { randomUUID } from 'node:crypto'
import { logger } from '#logger'
import { PAIR } from '../../spec/protocols.js'
import { serveChannel } from '../control-channel.js'
import { bufEqual } from '../crypto-primitives.js'
import { cleanName } from '../protocol.js'
import {
  PAIR_DEFAULT_TTL_MS,
  computePairRequestMac,
  computePairSasCode,
  createPairInvite,
  derivePairKeys
} from '../pairing.js'
import { createCandidateHost } from './pair-candidate-host.js'
import { createCandidateDialer } from './pair-candidate-dialer.js'
import {
  destroyTopicSession,
  encryptOwnerVaultPayload,
  lanEndpointFor,
  trackUnpair,
  unpairConnections,
  zeroizeBuf
} from './pair-transport.js'
import { runPairJoin } from './pair-v1-join.js'

const ZERO_NONCE = b4a.alloc(24)
const rejectPair = (error) => ({
  approved: false,
  nonce: ZERO_NONCE,
  ciphertext: b4a.alloc(0),
  error
})

export function createDevicePairing(
  ctx,
  {
    claimWithSeed = null,
    claimWithMnemonic = null,
    verifyCandidateLink = null,
    inWriterOrder = (fn) => fn()
  } = {}
) {
  let active = null
  const joinCodes = new Map()
  let joinAttempts = 0
  let lastEvent = null
  const changeListeners = new Set()
  const eventListeners = new Set()
  const unpairFns = new Map()

  const callListeners = (set, arg, label) => {
    for (const fn of set) {
      try {
        fn(arg)
      } catch (err) {
        logger.debug(`pair ${label} listener error:`, err?.message || err)
      }
    }
  }
  function emitEvent(ev) {
    lastEvent = { ...ev, at: Date.now() }
    callListeners(eventListeners, lastEvent, 'event')
  }
  function notify() {
    callListeners(changeListeners, status(), 'change')
    ctx.update()
  }

  const candHost = createCandidateHost(ctx, { notify, emitEvent, verifyCandidateLink })
  const candDialer = createCandidateDialer(ctx, { notify, emitEvent })

  function shownJoining() {
    let newest = null
    for (const code of joinCodes.values()) newest = code
    return newest ? { ...newest } : null
  }

  function status() {
    const hostSt = candHost.status()
    const acceptSt = candDialer.status()
    if (hostSt) return { ...hostSt, joining: shownJoining(), accepting: acceptSt, lastEvent }
    return {
      active: Boolean(active),
      mode: active ? 'inviter' : '',
      ...(active
        ? {
            sessionId: b4a.toString(active.sessionId, 'hex'),
            uri: active.uri,
            code: active.code,
            expiresAt: active.expiresAt,
            pendingRequest: active.pending
              ? {
                  requestId: active.pending.requestId,
                  deviceName: active.pending.deviceName,
                  sasCode: active.pending.sasCode,
                  channelWriterKey: active.pending.channelWriterKeyHex,
                  peerKey: active.pending.candidatePub
                    ? b4a.toString(active.pending.candidatePub, 'hex')
                    : ''
                }
              : null
          }
        : {}),
      joining: shownJoining(),
      accepting: acceptSt,
      lastEvent
    }
  }

  function endActive(denyReason = 'Pairing session cancelled') {
    const cur = active
    if (!cur) return
    active = null
    clearTimeout(cur.timer)
    unpairConnections(unpairFns)
    if (cur.pending) {
      const resolve = cur.pending.resolve
      cur.pending = null
      resolve(rejectPair(denyReason))
    }
    if (cur.pairTopic) ctx.net.leaveLanTopic('pair:host')
    destroyTopicSession(ctx, cur.topicSession, 'pair:host')
    zeroizeBuf(cur.inviteSecret)
    zeroizeBuf(cur.inviteAuthKey)
    zeroizeBuf(cur.inviteEncKey)
    notify()
  }

  function servePairOnConn(conn) {
    if (!active || unpairFns.has(conn) || conn.destroyed || conn.destroying) return
    const unpair = serveChannel(conn, {
      spec: PAIR,
      label: 'DevicePair',
      onClose() {
        if (active?.pending?.conn !== conn) return
        const p = active.pending
        active.pending = null
        p.resolve(rejectPair('Pairing connection closed'))
        notify()
      },
      handlers: {
        async request(req, control) {
          const cur = active
          if (!cur || cur.consumed || Date.now() > cur.expiresAt)
            return rejectPair('Pairing session expired or inactive')
          if (!conn.remotePublicKey || !bufEqual(req.sessionId, cur.sessionId))
            return rejectPair('Invalid pairing session')
          const deviceName = cleanName(req.deviceName, 'New Device')
          const expectedMac = computePairRequestMac(cur.inviteAuthKey, {
            sessionId: cur.sessionId,
            candidatePub: conn.remotePublicKey,
            inviterPub: ctx.net.swarm.keyPair.publicKey,
            nonceC: req.nonceC,
            deviceName
          })
          if (!bufEqual(expectedMac, req.mac)) return rejectPair('Pairing authentication failed')
          if (cur.pending) {
            const p = cur.pending
            const stale =
              p.control?.closed ||
              p.conn.destroyed ||
              p.conn.destroying ||
              bufEqual(p.candidatePub, conn.remotePublicKey)
            if (!stale) return rejectPair('Another device is already waiting for approval')
            cur.pending = null
            p.resolve(rejectPair('Pairing connection replaced'))
          }
          const sasCode = computePairSasCode(cur.inviteAuthKey, {
            sessionId: cur.sessionId,
            candidatePub: conn.remotePublicKey,
            inviterPub: ctx.net.swarm.keyPair.publicKey,
            nonceC: req.nonceC
          })
          const requestId = randomUUID()
          const remaining = Math.max(1_000, cur.expiresAt - Date.now())
          return new Promise((resolve) => {
            const reqTimer = setTimeout(() => {
              if (active?.pending?.requestId === requestId) {
                active.pending = null
                notify()
              }
              resolve(rejectPair('Approval timed out'))
            }, remaining)
            reqTimer.unref?.()
            cur.pending = {
              requestId,
              deviceName,
              sasCode,
              conn,
              control,
              candidatePub: b4a.from(conn.remotePublicKey),
              nonceC: b4a.from(req.nonceC),
              channelWriterKeyHex: b4a.toString(req.channelWriterKey, 'hex'),
              accountWriterKeyHex: b4a.toString(req.accountWriterKey, 'hex'),
              stopTimer: () => clearTimeout(reqTimer),
              resolve: (decision) => {
                clearTimeout(reqTimer)
                resolve(decision)
              }
            }
            notify()
          })
        }
      }
    })
    trackUnpair(unpairFns, conn, unpair)
  }

  ctx.net.connListeners.add(servePairOnConn)
  const unsubLock = ctx.identity.onVaultLock(() => endActive('Vault locked'))

  function start({
    mode = 'inviter',
    ttlMs = PAIR_DEFAULT_TTL_MS,
    revealTimeoutMs = undefined,
    deviceName = '',
    verifyLink = null
  } = {}) {
    if (mode === 'candidate') {
      endActive('Replaced by a candidate pairing session')
      return candHost.start({ ttlMs, revealTimeoutMs, deviceName, verifyLink })
    }
    if (ctx.identity.isVaultLocked()) throw new Error('Unlock your vault before adding a device')
    const idVault = ctx.identity.idVault || ctx.identity.ensureVault?.()
    if (!idVault) throw new Error('Unlock your vault before adding a device')
    candHost.cancel('replaced')
    endActive('Replaced by a new pairing session')
    const boundedTtl = Math.min(Math.max(15_000, Number(ttlMs) || PAIR_DEFAULT_TTL_MS), 15 * 60_000)
    const invite = createPairInvite({
      peerKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex'),
      ...lanEndpointFor(ctx)
    })
    const keys = derivePairKeys(invite.inviteSecret)
    const expiresAt = Date.now() + boundedTtl
    const topicSession = ctx.net.swarm.join(keys.pairTopic, { server: true, client: true })
    ctx.net.joinLanTopic('pair:host', keys.pairTopic)
    const timer = setTimeout(() => endActive('Pairing session expired'), boundedTtl)
    timer.unref?.()
    active = {
      sessionId: invite.sessionId,
      inviteSecret: invite.inviteSecret,
      inviteAuthKey: keys.inviteAuthKey,
      inviteEncKey: keys.inviteEncKey,
      pairTopic: keys.pairTopic,
      topicSession,
      uri: invite.uri,
      code: invite.code,
      expiresAt,
      deviceName: cleanName(deviceName, 'PearTube Device'),
      timer,
      pending: null
    }
    for (const conn of ctx.net.peerConns) servePairOnConn(conn)
    notify()
    return status()
  }

  async function approve(requestId) {
    if (!active?.pending && candDialer.hasAccepting()) return candDialer.approve(requestId)
    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId))
      throw new Error('No matching pairing request waiting for approval')
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    const { accountChannelKey, encrypted } = encryptOwnerVaultPayload(ctx, {
      inviteEncKey: cur.inviteEncKey,
      sessionId: cur.sessionId,
      candidatePub: req.candidatePub,
      nonceC: req.nonceC,
      inviterName: cur.deviceName
    })
    // Claim the pending request before the first await so a concurrent cancel/timeout cannot deny it.
    cur.pending = null
    cur.consumed = true
    req.stopTimer()
    if (
      ctx.channel?.channel?.writable &&
      ctx.channel.primaryKey === accountChannelKey &&
      req.channelWriterKeyHex &&
      !/^0+$/.test(req.channelWriterKeyHex) &&
      req.channelWriterKeyHex !== ctx.channel.primaryKey
    ) {
      await inWriterOrder(() =>
        ctx.channel.grantWriter(req.channelWriterKeyHex, {
          role: 'owner',
          alias: req.deviceName,
          indexer: true
        })
      ).catch((err) => logger.debug('pair approve grantWriter failed:', err?.message || err))
    }
    req.resolve({
      approved: true,
      nonce: encrypted.nonce,
      ciphertext: encrypted.ciphertext,
      error: ''
    })
    if (active === cur) endActive('Pairing completed')
    return { approved: true, deviceName: req.deviceName, sasCode: req.sasCode }
  }

  function deny(requestId, reason = 'denied') {
    if (!active?.pending && candDialer.hasAccepting()) return candDialer.deny(requestId, reason)
    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId))
      throw new Error('No matching pairing request waiting for approval')
    const resolve = req.resolve
    cur.pending = null
    resolve(rejectPair('Pairing denied by device owner'))
    notify()
    return { denied: true, deviceName: req.deviceName }
  }

  function join(opts = {}) {
    const attempt = ++joinAttempts
    joinCodes.set(attempt, null)
    return runPairJoin(
      ctx,
      {
        claimWithSeed,
        claimWithMnemonic,
        lanTopicName: `pair:join:${attempt}`,
        setJoining: (next) => {
          if (joinCodes.has(attempt)) joinCodes.set(attempt, next || null)
        },
        notify
      },
      opts
    ).finally(() => {
      joinCodes.delete(attempt)
      notify()
    })
  }

  return {
    start,
    cancel: (reason = 'cancelled') => {
      endActive('Pairing session cancelled')
      candHost.cancel(reason)
      candDialer.cancel(reason)
      return status()
    },
    status,
    approve,
    deny,
    join,
    accept: candDialer.accept,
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
      ctx.net.connListeners.delete(servePairOnConn)
      candHost.close()
      candDialer.close()
      endActive('Node closed')
    }
  }
}
