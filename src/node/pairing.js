// Keet-style blind-pairing node subsystem (peartube/pair/v1):
// Inviter hosts a 5-minute ephemeral invite with explicit owner approval + 4-digit SAS check code;
// Candidate connects over LAN/Hyperswarm, displays the same SAS code, receives the encrypted owner vault,
// and immediately claims ownership.
import b4a from 'b4a'
import sodium from 'sodium-native'
import { randomBytes, randomUUID } from 'node:crypto'
import { PAIR } from '../../spec/protocols.js'
import { openChannel, serveChannel } from '../control-channel.js'
import { bufEqual } from '../crypto-primitives.js'
import { deriveIdentityFromSeed, mnemonicToMasterSeed, validateMnemonic } from '../mnemonic.js'
import { HEX64, cleanName } from '../protocol.js'
import {
  PAIR_DEFAULT_TTL_MS,
  computePairRequestMac,
  computePairSasCode,
  createPairInvite,
  decryptPairPayload,
  derivePairKeys,
  derivePairSessionKey,
  encryptPairPayload,
  parsePairInvite
} from '../pairing.js'

const ZERO_NONCE = b4a.alloc(24)

function zeroizeBuf (buf) {
  if (buf && buf.byteLength > 0) sodium.sodium_memzero(buf)
}

function isUsableConn (conn, targetKey, skipConns) {
  if (!conn || conn.destroyed || conn.destroying || skipConns?.has(conn)) return false
  if (!conn.remotePublicKey) return false
  return !targetKey || b4a.equals(conn.remotePublicKey, targetKey)
}

function isConnClosedErr (err, conn) {
  if (conn && (conn.destroyed || conn.destroying)) return true
  return /connection closed/i.test(err?.message || '')
}

export function createDevicePairing (ctx, { claimWithSeed = null, claimWithMnemonic = null } = {}) {
  let active = null // { sessionId, inviteSecret, inviteAuthKey, inviteEncKey, pairTopic, topicSession, uri, code, expiresAt, deviceName, timer, pending }
  let joining = null // { sasCode, deviceName, startedAt }
  const changeListeners = new Set()
  const unpairFns = new Map() // conn -> unpair

  function notify () {
    const snap = status()
    for (const fn of changeListeners) {
      // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt pairing
      try { fn(snap) } catch {}
    }
    ctx.update()
  }

  function status () {
    return {
      active: Boolean(active),
      ...(active ? {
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
              peerKey: active.pending.candidatePub ? b4a.toString(active.pending.candidatePub, 'hex') : ''
            }
          : null
      } : {}),
      joining: joining ? { ...joining } : null
    }
  }

  function endActive (denyReason = 'Pairing session cancelled') {
    const cur = active
    if (!cur) return
    active = null
    clearTimeout(cur.timer)
    for (const unpair of unpairFns.values()) {
      // ast-grep-ignore: js-no-empty-catch -- connection may already be closed when ending pairing
      try { unpair() } catch {}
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

  function servePairOnConn (conn) {
    if (!active || unpairFns.has(conn) || conn.destroyed || conn.destroying) return
    const unpair = serveChannel(conn, {
      spec: PAIR,
      label: 'DevicePair',
      onClose () {
        if (active?.pending?.conn !== conn) return
        const p = active.pending
        active.pending = null
        p.resolve({ approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Pairing connection closed' })
        notify()
      },
      handlers: {
        async request (req, control) {
          const cur = active
          if (!cur || Date.now() > cur.expiresAt) {
            return { approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Pairing session expired or inactive' }
          }
          if (!conn.remotePublicKey || !bufEqual(req.sessionId, cur.sessionId)) {
            return { approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Invalid pairing session' }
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
            return { approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Pairing authentication failed' }
          }
          if (cur.pending) {
            const p = cur.pending
            const stale = p.control?.closed || p.conn.destroyed || p.conn.destroying || bufEqual(p.candidatePub, conn.remotePublicKey)
            if (!stale) {
              return { approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Another device is already waiting for approval' }
            }
            cur.pending = null
            p.resolve({ approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Pairing connection replaced' })
          }
          const sasCode = computePairSasCode(cur.inviteAuthKey, {
            sessionId: cur.sessionId,
            candidatePub: conn.remotePublicKey,
            inviterPub: ctx.net.swarm.keyPair.publicKey,
            nonceC: req.nonceC
          })
          const requestId = randomUUID()
          const remaining = Math.max(1_000, cur.expiresAt - Date.now())
          return new Promise(resolve => {
            const reqTimer = setTimeout(() => {
              if (active?.pending?.requestId === requestId) {
                active.pending = null
                notify()
              }
              resolve({ approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Approval timed out' })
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
              resolve: decision => { clearTimeout(reqTimer); resolve(decision) }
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

  function start ({ ttlMs = PAIR_DEFAULT_TTL_MS, deviceName = '' } = {}) {
    if (ctx.identity.isVaultLocked()) {
      throw new Error('Unlock your vault before adding a device')
    }
    const idVault = ctx.identity.idVault || ctx.identity.ensureVault?.()
    if (!idVault) {
      throw new Error('Unlock your vault before adding a device')
    }
    endActive('Replaced by a new pairing session')
    const boundedTtl = Math.min(Math.max(15_000, Number(ttlMs) || PAIR_DEFAULT_TTL_MS), 15 * 60_000)
    const lanEp = ctx.net.lan?.port && ctx.net.lan?.host ? { host: ctx.net.lan.host, port: ctx.net.lan.port } : null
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

  async function approve (requestId) {
    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId)) {
      throw new Error('No matching pairing request waiting for approval')
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) {
      throw new Error('Vault is locked')
    }
    const idVault = ctx.identity.idVault
    const sessionKey = derivePairSessionKey(cur.inviteEncKey, {
      sessionId: cur.sessionId,
      candidatePub: req.candidatePub,
      nonceC: req.nonceC
    })
    const accountChannelKey = idVault.channelKey || ctx.channel?.primaryKey || ''
    try {
      if (
        ctx.channel?.channel?.writable &&
        ctx.channel.primaryKey === accountChannelKey &&
        req.channelWriterKeyHex &&
        !/^0+$/.test(req.channelWriterKeyHex) &&
        req.channelWriterKeyHex !== ctx.channel.primaryKey
      ) {
        await ctx.channel.grantWriter(req.channelWriterKeyHex, { role: 'owner', alias: req.deviceName, indexer: true }).catch(() => {})
      }
      const { nonce, ciphertext } = encryptPairPayload(sessionKey, {
        masterSeed: idVault.masterSeedHex(),
        channelKey: accountChannelKey,
        accountKey: idVault.accountKey,
        inviterName: cur.deviceName
      })
      const resolve = req.resolve
      cur.pending = null
      resolve({ approved: true, nonce, ciphertext, error: '' })
      endActive('Pairing completed')
      return { approved: true, deviceName: req.deviceName, sasCode: req.sasCode }
    } finally {
      zeroizeBuf(sessionKey)
    }
  }

  function deny (requestId) {
    const cur = active
    const req = cur?.pending
    if (!cur || !req || (requestId && req.requestId !== requestId)) {
      throw new Error('No matching pairing request waiting for approval')
    }
    const resolve = req.resolve
    cur.pending = null
    resolve({ approved: false, nonce: ZERO_NONCE, ciphertext: b4a.alloc(0), error: 'Pairing denied by device owner' })
    notify()
    return { denied: true, deviceName: req.deviceName }
  }

  async function findInviterConn ({ invite, pairTopic, topicSess, timeoutMs, skipConns }) {
    const targetKey = invite.peerKey ? b4a.from(invite.peerKey, 'hex') : null
    for (const conn of ctx.net.peerConns) {
      if (isUsableConn(conn, targetKey, skipConns)) return conn
    }
    return new Promise((resolve, reject) => {
      const onConn = conn => {
        if (!isUsableConn(conn, targetKey, skipConns)) return
        settle(null, conn)
      }
      const retryTimer = setInterval(() => {
        topicSess?.refresh?.({ client: true }).catch(() => {})
      }, 1500)
      retryTimer.unref?.()
      const timer = setTimeout(() => settle(new Error('Could not reach the other device. Check the code and keep both devices online.')), timeoutMs)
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
        if (invite.lanHost && invite.lanPort > 0) ctx.net.lan?.dialDirect?.(invite.peerKey, invite.lanHost, invite.lanPort)
        // ast-grep-ignore: js-no-empty-catch -- peer join may be skipped if already joined
        try { ctx.net.swarm.joinPeer(targetKey) } catch {}
      }
      ctx.net.joinLanTopic('pair:join', pairTopic)
    })
  }

  async function openPairChannel ({ invite, pairTopic, topicSess, deadline, skipConns }) {
    const hasTarget = Boolean(invite.peerKey)
    while (true) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('Timed out opening pairing channel')
      const conn = await findInviterConn({
        invite,
        pairTopic,
        topicSess,
        timeoutMs: Math.min(30_000, remaining),
        skipConns
      })
      if (conn.destroyed || conn.destroying) {
        skipConns.add(conn)
        continue
      }
      try {
        const openMs = Math.min(hasTarget ? 15_000 : 5_000, Math.max(1_000, deadline - Date.now()))
        const ch = await openChannel(conn, {
          spec: PAIR,
          label: 'DevicePair',
          refused: 'The other device is not currently accepting pairing requests',
          duplicate: 'Pairing already in progress with this device',
          timedOut: 'Timed out opening pairing channel'
        }, openMs)
        return { conn, ch }
      } catch (err) {
        const retryable = isConnClosedErr(err, conn) || (!hasTarget && (
          err?.message === 'The other device is not currently accepting pairing requests' ||
          err?.message === 'Timed out opening pairing channel' ||
          err?.code === 'ETIMEDOUT'
        ))
        if (ctx.life.closing || Date.now() >= deadline || !retryable) throw err
        skipConns.add(conn)
      }
    }
  }

  async function join ({ uri = '', code = '', deviceName = '', timeoutMs = 120_000, applyNow = true } = {}) {
    const invite = parsePairInvite(uri || code)
    const keys = derivePairKeys(invite.inviteSecret)
    const cleanDevName = cleanName(deviceName, 'New Device')
    const topicSess = ctx.net.swarm.join(keys.pairTopic, { server: true, client: true })
    ctx.net.joinLanTopic('pair:join', keys.pairTopic)
    const skipConns = new WeakSet()
    const deadline = Date.now() + timeoutMs
    let ctrl = null
    let sessionKey = null
    try {
      const localPub = ctx.net.swarm.keyPair.publicKey
      let nonceC = null
      let sasCode = ''
      let decision = null
      while (true) {
        const opened = await openPairChannel({ invite, pairTopic: keys.pairTopic, topicSess, deadline, skipConns })
        ctrl = opened.ch
        const inviterPub = opened.conn.remotePublicKey
        nonceC = randomBytes(32)
        const mac = computePairRequestMac(keys.inviteAuthKey, {
          sessionId: invite.sessionId,
          candidatePub: localPub,
          inviterPub,
          nonceC,
          deviceName: cleanDevName
        })
        sasCode = computePairSasCode(keys.inviteAuthKey, {
          sessionId: invite.sessionId,
          candidatePub: localPub,
          inviterPub,
          nonceC
        })
        joining = { sasCode, deviceName: cleanDevName, startedAt: Date.now() }
        notify()
        try {
          decision = await ctrl.call('request', {
            sessionId: invite.sessionId,
            nonceC,
            mac,
            deviceName: cleanDevName,
            channelWriterKey: b4a.alloc(32),
            accountWriterKey: b4a.alloc(32)
          }, Math.max(1_000, deadline - Date.now()))
        } catch (err) {
          ctrl?.close()
          ctrl = null
          joining = null
          notify()
          if (ctx.life.closing || Date.now() >= deadline || !isConnClosedErr(err, opened.conn)) throw err
          skipConns.add(opened.conn)
          continue
        }
        const retryErr = !decision?.approved && !invite.peerKey && (
          decision?.error === 'Invalid pairing session' ||
          decision?.error === 'Pairing session expired or inactive'
        )
        if (retryErr && Date.now() < deadline) {
          ctrl?.close()
          ctrl = null
          joining = null
          notify()
          skipConns.add(opened.conn)
          continue
        }
        break
      }

      if (!decision?.approved) {
        throw new Error(decision?.error || 'Pairing was not approved')
      }
      sessionKey = derivePairSessionKey(keys.inviteEncKey, {
        sessionId: invite.sessionId,
        candidatePub: localPub,
        nonceC
      })
      const payload = decryptPairPayload(sessionKey, decision.nonce, decision.ciphertext)
      let masterSeedHex = ''
      if (payload && typeof payload.masterSeed === 'string' && HEX64.test(payload.masterSeed.trim().toLowerCase())) {
        masterSeedHex = payload.masterSeed.trim().toLowerCase()
      } else if (payload && validateMnemonic(payload.mnemonic)) {
        const seedBuf = mnemonicToMasterSeed(payload.mnemonic)
        masterSeedHex = b4a.toString(seedBuf, 'hex')
        zeroizeBuf(seedBuf)
      }
      if (!masterSeedHex) {
        throw new Error('Received invalid pairing payload')
      }
      const derived = deriveIdentityFromSeed(masterSeedHex)
      try {
        if (payload.channelKey && derived.channelKey !== payload.channelKey) {
          throw new Error('Pairing channel key mismatch')
        }
      } finally {
        derived.zeroize()
      }

      let claimResult = { claimed: false, reopenNeeded: true }
      if (applyNow && !ctx.identity.isVaultLocked()) {
        if (claimWithSeed) {
          claimResult = await claimWithSeed(masterSeedHex, { alias: cleanDevName })
        } else if (claimWithMnemonic && payload.mnemonic) {
          claimResult = await claimWithMnemonic(payload.mnemonic, { alias: cleanDevName })
        }
        if (!claimResult.reopenNeeded) {
          await ctx.account.open()
          await ctx.account.claimDevice(cleanDevName).catch(() => {})
        }
      }
      return {
        paired: true,
        sasCode,
        masterSeed: masterSeedHex,
        channelKey: payload.channelKey || '',
        accountKey: payload.accountKey || '',
        inviterName: payload.inviterName || '',
        reopenNeeded: Boolean(claimResult.reopenNeeded)
      }
    } finally {
      joining = null
      ctrl?.close()
      ctx.net.leaveLanTopic('pair:join')
      if (topicSess && !ctx.life.closing) topicSess.destroy?.().catch(() => {})
      zeroizeBuf(sessionKey)
      zeroizeBuf(invite.inviteSecret)
      zeroizeBuf(keys.inviteAuthKey)
      zeroizeBuf(keys.inviteEncKey)
      notify()
    }
  }

  return {
    start,
    cancel: () => { endActive('Pairing session cancelled'); return status() },
    status,
    approve,
    deny,
    join,
    onChange: fn => { changeListeners.add(fn); return () => changeListeners.delete(fn) },
    close: () => {
      unsubLock()
      ctx.net.connListeners.delete(servePairOnConn)
      endActive('Node closed')
    }
  }
}
