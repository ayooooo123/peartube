// Dialer (candidate) side of peartube/pair/v1: connects to inviter host, sends authenticated request,
// verifies SAS + decrypts masterSeed payload, and optionally claims ownership immediately.
import b4a from 'b4a'
import { randomBytes } from 'node:crypto'
import { PAIR } from '../../spec/protocols.js'
import { deriveIdentityFromSeed, mnemonicToMasterSeed, validateMnemonic } from '../mnemonic.js'
import { HEX64, cleanName } from '../protocol.js'
import {
  computePairRequestMac,
  computePairSasCode,
  decryptPairPayload,
  derivePairKeys,
  derivePairSessionKey,
  parsePairInvite
} from '../pairing.js'
import { isConnClosedErr, openPairProtoChannel, zeroizeBuf } from './pair-transport.js'
import { leavePeer } from './peer-refs.js'

export async function runPairJoin(
  ctx,
  { claimWithSeed, claimWithMnemonic, lanTopicName, setJoining, notify },
  opts = {}
) {
  const { uri = '', code = '', deviceName = '', timeoutMs = 120_000, applyNow = true } = opts
  const invite = parsePairInvite(uri || code)
  if (invite.mode === 'candidate') {
    throw new Error('Candidate pairing link (m=c) requires pairAccept')
  }
  const keys = derivePairKeys(invite.inviteSecret)
  const cleanDevName = cleanName(deviceName, 'New Device')
  const topicSess = ctx.net.swarm.join(keys.pairTopic, { server: true, client: true })
  // Each attempt holds the LAN topic under its own name: one ending beside another released the
  // other's hold.
  ctx.net.joinLanTopic(lanTopicName, keys.pairTopic)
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
      const opened = await openPairProtoChannel(ctx, {
        invite,
        pairTopic: keys.pairTopic,
        topicSess,
        lanTopicName,
        deadline,
        skipConns,
        spec: PAIR,
        label: 'DevicePair',
        refused: 'The other device is not currently accepting pairing requests',
        duplicate: 'Pairing already in progress with this device',
        timedOut: 'Timed out opening pairing channel',
        unreachableMessage:
          'Could not reach the other device. Check the code and keep both devices online.'
      })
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
      setJoining({ sasCode, deviceName: cleanDevName, startedAt: Date.now() })
      notify()
      try {
        decision = await ctrl.call(
          'request',
          {
            sessionId: invite.sessionId,
            nonceC,
            mac,
            deviceName: cleanDevName,
            channelWriterKey: b4a.alloc(32),
            accountWriterKey: b4a.alloc(32)
          },
          Math.max(1_000, deadline - Date.now())
        )
      } catch (err) {
        ctrl?.close()
        ctrl = null
        setJoining(null)
        notify()
        if (ctx.life.closing || Date.now() >= deadline || !isConnClosedErr(err, opened.conn))
          throw err
        skipConns.add(opened.conn)
        continue
      }
      const retryErr =
        !decision?.approved &&
        !invite.peerKey &&
        (decision?.error === 'Invalid pairing session' ||
          decision?.error === 'Pairing session expired or inactive')
      if (retryErr && Date.now() < deadline) {
        ctrl?.close()
        ctrl = null
        setJoining(null)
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
    if (
      payload &&
      typeof payload.masterSeed === 'string' &&
      HEX64.test(payload.masterSeed.trim().toLowerCase())
    ) {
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
    setJoining(null)
    ctrl?.close()
    ctx.net.leaveLanTopic(lanTopicName)
    if (invite.peerKey) leavePeer(ctx.net.swarm, lanTopicName, invite.peerKey)
    if (topicSess && !ctx.life.closing) topicSess.destroy?.().catch(() => {})
    zeroizeBuf(sessionKey)
    zeroizeBuf(invite.inviteSecret)
    zeroizeBuf(keys.inviteAuthKey)
    zeroizeBuf(keys.inviteEncKey)
    notify()
  }
}
