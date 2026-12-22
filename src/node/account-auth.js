// Mutual-auth handshake (peartube/account-auth/v1) guarding isolated Account Autobee replication.
import b4a from 'b4a'
import { randomBytes } from 'node:crypto'
import { ACCOUNT_AUTH } from '../../spec/protocols.js'
import { computeAccountAuthMac } from '../account-apply.js'
import { openChannel, serveChannel } from '../control-channel.js'
import { bufEqual } from '../crypto-primitives.js'

export function createAccountAuth(ctx, { getSession, authKeyForSession, notifyChange }) {
  const authPeers = new Set()
  const pendingNonces = new WeakMap()
  const servedConns = new WeakSet()

  // Attaches `conn` to the account of `session`, the store its auth began with; a later session never takes it.
  function attachReplicatedConn(conn, session) {
    const { accountStore, accountWakeup, accountBee } = getSession()
    if (!session || accountStore !== session || !accountWakeup || conn.destroyed) return false
    if (!authPeers.has(conn)) {
      authPeers.add(conn)
      conn.once('close', () => {
        authPeers.delete(conn)
      })
      ctx.replication.attachSecondaryStore(conn, accountStore, accountWakeup)
    }
    if (accountBee) {
      for (const session of accountWakeup.getSessions(accountBee.key, {
        discoveryKey: accountBee.discoveryKey
      })) {
        try {
          session.broadcastLookup()
          // ast-grep-ignore: js-no-empty-catch -- wakeup broadcast is best-effort
        } catch {}
      }
      accountBee.update().catch(() => {})
    }
    notifyChange()
    return true
  }

  // A handshake begun under `session` that a vault restart outran attaches nothing, and the restart's own auth found its
  // channel still open: once that channel closed, auth starts again under the current session.
  function reauthIfStale(conn, session) {
    const { accountStore } = getSession()
    if (session && accountStore && accountStore !== session && !authPeers.has(conn))
      initiateAuthOnConn(conn, true).catch(() => {})
  }

  // The answering side. A channel this device opens needs it too: when both sides start auth at the same time, protomux
  // joins the two opens into one channel, and each side asks the other on it.
  function answering(conn) {
    let session = null // the store the served handshake began with
    return {
      spec: ACCOUNT_AUTH,
      label: 'AccountAuth',
      onClose() {
        reauthIfStale(conn, session)
        session = null
      },
      handlers: {
        hello({ nonce: nonceA }) {
          const authKey = authKeyForSession()
          const { accountStore } = getSession()
          if (!authKey || !accountStore || !conn.remotePublicKey)
            throw new Error('Account sync unavailable')
          const nonceB = randomBytes(32)
          session = accountStore
          pendingNonces.set(conn, { nonceA: b4a.from(nonceA), nonceB, accountStore })
          const mac = computeAccountAuthMac(authKey, {
            role: 'resp',
            initiatorPub: conn.remotePublicKey,
            responderPub: ctx.net.swarm.keyPair.publicKey,
            nonceA,
            nonceB
          })
          return { nonce: nonceB, mac }
        },
        confirm({ nonceA, nonceB, mac }) {
          const authKey = authKeyForSession()
          const { accountStore } = getSession()
          const saved = pendingNonces.get(conn)
          pendingNonces.delete(conn)
          if (!authKey || !accountStore || !saved || !conn.remotePublicKey) return { ok: false }
          if (!bufEqual(saved.nonceA, nonceA) || !bufEqual(saved.nonceB, nonceB))
            return { ok: false }
          const expected = computeAccountAuthMac(authKey, {
            role: 'init',
            initiatorPub: conn.remotePublicKey,
            responderPub: ctx.net.swarm.keyPair.publicKey,
            nonceA,
            nonceB
          })
          if (!bufEqual(expected, mac)) return { ok: false }
          return { ok: attachReplicatedConn(conn, saved.accountStore) }
        }
      }
    }
  }

  function serveAuthOnConn(conn) {
    if (servedConns.has(conn) || conn.destroyed) return
    servedConns.add(conn)
    serveChannel(conn, answering(conn))
  }

  async function initiateAuthOnConn(conn, force = false, again = false) {
    const rawAuthKey = authKeyForSession()
    const { accountStore } = getSession()
    if (
      !rawAuthKey ||
      !accountStore ||
      conn.destroyed ||
      authPeers.has(conn) ||
      !conn.remotePublicKey
    )
      return
    const authKey = b4a.from(rawAuthKey)
    const localPub = ctx.net.swarm.keyPair.publicKey
    const remotePub = conn.remotePublicKey
    if (!force && b4a.compare(localPub, remotePub) <= 0) {
      b4a.fill(authKey, 0)
      return
    }
    let ctrl = null
    let unanswered = false
    try {
      ctrl = await openChannel(
        conn,
        {
          ...answering(conn),
          refused: 'AccountAuth refused',
          duplicate: 'AccountAuth already open',
          timedOut: 'AccountAuth open timed out'
        },
        5_000
      )
      const nonceA = randomBytes(32)
      const res = await ctrl.call('hello', { nonce: nonceA }, 5_000)
      const expectedResp = computeAccountAuthMac(authKey, {
        role: 'resp',
        initiatorPub: localPub,
        responderPub: remotePub,
        nonceA,
        nonceB: res.nonce
      })
      if (!bufEqual(expectedResp, res.mac)) {
        ctrl.close()
        return
      }
      const macA = computeAccountAuthMac(authKey, {
        role: 'init',
        initiatorPub: localPub,
        responderPub: remotePub,
        nonceA,
        nonceB: res.nonce
      })
      const ack = await ctrl.call('confirm', { nonceA, nonceB: res.nonce, mac: macA }, 5_000)
      if (ack?.ok) attachReplicatedConn(conn, accountStore)
    } catch (err) {
      // A peer that is not of this account refuses, or lets the call time out.
      unanswered = err.code === 'UNKNOWN_OP'
    } finally {
      b4a.fill(authKey, 0)
      ctrl?.close()
      reauthIfStale(conn, accountStore)
    }
    // A peer of an earlier version answers nothing on a channel that it opened, and does not try again. Its serving side
    // answers the next one.
    if (unanswered && !again) await initiateAuthOnConn(conn, true, true)
  }

  function onPeerConnection(conn) {
    if (!getSession().accountStore) return
    serveAuthOnConn(conn)
    initiateAuthOnConn(conn).catch(() => {})
  }

  return { authPeers, serveAuthOnConn, initiateAuthOnConn, onPeerConnection }
}
