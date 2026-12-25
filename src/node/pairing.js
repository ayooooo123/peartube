// Keet-style blind-pairing node subsystem (peartube/pair/v1):
// Inviter hosts a 5-minute ephemeral invite with explicit owner approval + 4-digit SAS check code;
// Candidate connects over LAN/Hyperswarm, displays the same SAS code, receives the encrypted owner vault,
// and immediately claims ownership.
import b4a from 'b4a'
import { randomUUID } from 'node:crypto'
import { PAIR } from '../../spec/protocols.js'
import { serveChannel } from '../control-channel.js'
import { bufEqual } from '../crypto-primitives.js'
import { cleanName } from '../protocol.js'
import {
  PAIR_DEFAULT_TTL_MS,
  computePairRequestMac,
  computePairSasCode,
  createPairInvite,
  derivePairKeys,
  derivePairSessionKey,
  encryptPairPayload
} from '../pairing.js'
import { createRemovalWatch } from './device-removal.js'
import { createCandidateHost } from './pair-candidate-host.js'
import { createCandidateDialer } from './pair-candidate-dialer.js'
import { zeroizeBuf } from './pair-transport.js'
import { runPairJoin } from './pair-v1-join.js'

const ZERO_NONCE = b4a.alloc(24)

export function createDevicePairing(
  ctx,
  {
    claimWithSeed = null,
    claimWithMnemonic = null,
    verifyCandidateLink = null,
    inWriterOrder = (fn) => fn(),
    removal = createRemovalWatch(ctx)
  } = {}
) {
  let active = null // { sessionId, inviteSecret, inviteAuthKey, inviteEncKey, pairTopic, topicSession, uri, code, expiresAt, deviceName, timer, pending }
  // Each live pairJoin attempt's verification code ({ sasCode, deviceName, startedAt } or null),
  // in start order. Attempts run side by side (a retry with another code while the first still
  // looks for its inviter): the device shows the newest attempt's code, so a late answer of an
  // older one neither replaces it nor clears it.
  const joinCodes = new Map()
  let joinAttempts = 0
  let lastEvent = null
  const changeListeners = new Set()
  const eventListeners = new Set()
  const unpairFns = new Map() // conn -> unpair

  function emitEvent(ev) {
    lastEvent = { ...ev, at: Date.now() }
    for (const fn of eventListeners) {
      try {
        fn(lastEvent)
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt pairing
      } catch {}
    }
  }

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

  const candHost = createCandidateHost(ctx, { notify, emitEvent, verifyCandidateLink })
  const candDialer = createCandidateDialer(ctx, { notify, emitEvent, removal })

  function shownJoining() {
    let newest = null
    for (const code of joinCodes.values()) newest = code
    return newest ? { ...newest } : null
  }

  function status() {
    const hostSt = candHost.status()
    const acceptSt = candDialer.status()
    if (hostSt) {
      return {
        ...hostSt,
        joining: shownJoining(),
        accepting: acceptSt,
        lastEvent
      }
    }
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
    for (const unpair of unpairFns.values()) {
      try {
        unpair()
        // ast-grep-ignore: js-no-empty-catch -- connection may already be closed when ending pairing
      } catch {}
    }
    unpairFns.clear()
    if (cur.pending) {
      const resolve = cur.pending.resolve
      cur.pending = null
      resolve({ approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: denyReason })
    }
    if (cur.pairTopic) ctx.net.leaveLanTopic('pair:host')
    if (cur.topicSession && !ctx.life.closing) cur.topicSession.destroy?.().catch(() => {})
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
        p.resolve({
          approved: false,
          nonce: ZERO_NONCE,
          ciphertext: b4a.alloc(0),
          error: 'Pairing connection closed'
        })
        notify()
      },
      handlers: {
        async request(req, control) {
          const cur = active
          if (!cur || cur.consumed || Date.now() > cur.expiresAt) {
            return {
              approved: false,
              nonce: ZERO_NONCE,
              ciphertext: b4a.alloc(0),
              error: 'Pairing session expired or inactive'
            }
          }
          if (!conn.remotePublicKey || !bufEqual(req.sessionId, cur.sessionId)) {
            return {
              approved: false,
              nonce: ZERO_NONCE,
              ciphertext: b4a.alloc(0),
              error: 'Invalid pairing session'
            }
          }
          const deviceName = cleanName(req.deviceName, 'New Device')
          const expectedMac = computePairRequestMac(cur.inviteAuthKey, {
            sessionId: cur.sessionId,
            candidatePub: conn.remotePublicKey,
            inviterPub: ctx.net.swarm.keyPair.publicKey,
            nonceC: req.nonceC,
            deviceName
          })
          if (!bufEqual(expectedMac, req.mac)) {
            return {
              approved: false,
              nonce: ZERO_NONCE,
              ciphertext: b4a.alloc(0),
              error: 'Pairing authentication failed'
            }
          }
          if (cur.pending) {
            const p = cur.pending
            const stale =
              p.control?.closed ||
              p.conn.destroyed ||
              p.conn.destroying ||
              bufEqual(p.candidatePub, conn.remotePublicKey)
            if (!stale) {
              return {
                approved: false,
                nonce: ZERO_NONCE,
                ciphertext: b4a.alloc(0),
                error: 'Another device is already waiting for approval'
              }
            }
            cur.pending = null
            p.resolve({
              approved: false,
              nonce: ZERO_NONCE,
              ciphertext: b4a.alloc(0),
              error: 'Pairing connection replaced'
            })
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
              resolve({
                approved: false,
                nonce: ZERO_NONCE,
                ciphertext: b4a.alloc(0),
                error: 'Approval timed out'
              })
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
    unpairFns.set(conn, unpair)
    conn.once('close', () => {
      if (unpairFns.get(conn) === unpair) unpairFns.delete(conn)
    })
  }

  ctx.net.connListeners.add(servePairOnConn)
  const unsubLock = ctx.identity.onVaultLock(() => endActive('Vault locked'))
  // The reason goes to the new device, so it names the other one.
  const unsubRemoved = removal?.onRemoved(() =>
    endActive('The other device was removed from the account')
  )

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
    if (ctx.identity.isVaultLocked()) {
      throw new Error('Unlock your vault before adding a device')
    }
    const idVault = ctx.identity.idVault || ctx.identity.ensureVault?.()
    if (!idVault) {
      throw new Error('Unlock your vault before adding a device')
    }
    removal?.checkKnown()
    candHost.cancel('replaced')
    endActive('Replaced by a new pairing session')
    const boundedTtl = Math.min(Math.max(15_000, Number(ttlMs) || PAIR_DEFAULT_TTL_MS), 15 * 60_000)
    const lanEp =
      ctx.net.lan?.port && ctx.net.lan?.host
        ? { host: ctx.net.lan.host, port: ctx.net.lan.port }
        : null
    const invite = createPairInvite({
      peerKey: b4a.toString(ctx.net.swarm.keyPair.publicKey, 'hex'),
      lanHost: lanEp?.host || '',
      lanPort: lanEp?.port || 0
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
    // The removal already closed the request: say why instead of "no matching request".
    removal?.checkKnown()
    if (!active?.pending && candDialer.hasAccepting()) {
      return candDialer.approve(requestId)
    }
    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId)) {
      throw new Error('No matching pairing request waiting for approval')
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) {
      throw new Error('Vault is locked')
    }
    // An accepted device waits for nothing here. A failed check keeps the request for another try.
    const checking = removal?.check()
    if (checking) {
      await checking
      if (active !== cur || cur.pending !== req) {
        throw new Error('No matching pairing request waiting for approval')
      }
    }
    const idVault = ctx.identity.idVault
    const sessionKey = derivePairSessionKey(cur.inviteEncKey, {
      sessionId: cur.sessionId,
      candidatePub: req.candidatePub,
      nonceC: req.nonceC
    })
    const accountChannelKey = idVault.channelKey || ctx.channel?.primaryKey || ''
    let encrypted
    try {
      encrypted = encryptPairPayload(sessionKey, {
        masterSeed: idVault.masterSeedHex(),
        channelKey: accountChannelKey,
        accountKey: idVault.accountKey,
        inviterName: cur.deviceName
      })
    } finally {
      zeroizeBuf(sessionKey)
    }
    // The request is this approve's from here, before its first await: a cancel, a vault lock, a
    // close or the request's timer sent behind it no longer deny it, so the device is approved
    // exactly when its writer is granted and this approve says so. The single-use invite takes no
    // other request while the grant runs.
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
      // A writer change, in the node's order of them: a rename of this writer reads its role
      // after this grant, or writes before it.
      await inWriterOrder(() =>
        ctx.channel.grantWriter(req.channelWriterKeyHex, {
          role: 'owner',
          alias: req.deviceName,
          indexer: true
        })
      ).catch(() => {})
    }
    // The removal can arrive during the grant: the secret leaves this device only below.
    try {
      await removal?.check()
    } catch (err) {
      req.resolve({
        approved: false,
        nonce: ZERO_NONCE,
        ciphertext: b4a.alloc(0),
        error: 'The other device could not approve the link'
      })
      if (active === cur) endActive('Pairing session cancelled')
      throw err
    }
    req.resolve({
      approved: true,
      nonce: encrypted.nonce,
      ciphertext: encrypted.ciphertext,
      error: ''
    })
    // An end that ran during the grant ended this session already; a session started since is not
    // this approve's to end.
    if (active === cur) endActive('Pairing completed')
    return { approved: true, deviceName: req.deviceName, sasCode: req.sasCode }
  }

  function deny(requestId, reason = 'denied') {
    if (!active?.pending && candDialer.hasAccepting()) {
      return candDialer.deny(requestId, reason)
    }
    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId)) {
      throw new Error('No matching pairing request waiting for approval')
    }
    const resolve = req.resolve
    cur.pending = null
    resolve({
      approved: false,
      nonce: ZERO_NONCE,
      ciphertext: b4a.alloc(0),
      error: 'Pairing denied by device owner'
    })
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
      unsubRemoved?.()
      removal?.close()
      ctx.net.connListeners.delete(servePairOnConn)
      candHost.close()
      candDialer.close()
      endActive('Node closed')
    }
  }
}
