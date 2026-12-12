// Protomux guarded JSON transport and async mailbox Hypercore (`pair-v2:<sessionId>`) helpers
// for unified peartube/pair/v2 pairing.
import Protomux from 'protomux'
import b4a from 'b4a'
import c from 'compact-encoding'
import { guardedFrame } from '../guarded-frame.js'
import { PAIR_V2_MAX_FRAME_BYTES, PAIR_V2_PROTOCOL } from '../pair-v2-crypto.js'
import { logger } from '#logger'

const FRAME = guardedFrame(c.json, PAIR_V2_MAX_FRAME_BYTES)

export function createPairV2Wire(conn, { onMessage, onClose = null } = {}) {
  const mux = Protomux.from(conn)
  const ch = mux.createChannel({
    protocol: PAIR_V2_PROTOCOL,
    onclose() {
      onClose?.()
    }
  })
  if (!ch) return null
  const msg = ch.addMessage({
    encoding: FRAME,
    onmessage(data) {
      if (data !== null && typeof data === 'object') onMessage?.(data)
    }
  })
  ch.open()
  return {
    channel: ch,
    get closed() {
      return ch.closed
    },
    send(payload) {
      if (ch.closed) return false
      msg.send(payload)
      return true
    },
    close() {
      if (!ch.closed) ch.close()
    }
  }
}

export function pairPairV2Host(conn, onChannel) {
  const mux = Protomux.from(conn)
  const handler = () => {
    let messageHandler = null
    let closeHandler = null
    const ch = mux.createChannel({
      protocol: PAIR_V2_PROTOCOL,
      onclose() {
        closeHandler?.()
      }
    })
    if (!ch) return
    const msg = ch.addMessage({
      encoding: FRAME,
      onmessage(data) {
        if (data !== null && typeof data === 'object') messageHandler?.(data)
      }
    })
    ch.open()
    onChannel({
      channel: ch,
      get closed() {
        return ch.closed
      },
      onMessage(fn) {
        messageHandler = fn
      },
      onClose(fn) {
        closeHandler = fn
      },
      send(payload) {
        if (ch.closed) return false
        msg.send(payload)
        return true
      },
      close() {
        if (!ch.closed) ch.close()
      }
    })
  }
  mux.pair({ protocol: PAIR_V2_PROTOCOL }, handler)
  return () => {
    try {
      mux.unpair({ protocol: PAIR_V2_PROTOCOL })
      // ast-grep-ignore: js-no-empty-catch -- mux may already be destroyed on close
    } catch {}
  }
}

export function openPairV2Client(conn, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    const mux = Protomux.from(conn)
    if (mux.opened({ protocol: PAIR_V2_PROTOCOL })) {
      reject(new Error('Pairing already in progress with this device'))
      return
    }
    let settled = false
    let messageHandler = null
    let closeHandler = null
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      ch?.close()
      reject(Object.assign(new Error('Timed out opening pairing channel'), { code: 'ETIMEDOUT' }))
    }, timeoutMs)
    timer.unref?.()

    const ch = mux.createChannel({
      protocol: PAIR_V2_PROTOCOL,
      onopen() {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(wire)
      },
      onclose() {
        clearTimeout(timer)
        if (!settled) {
          settled = true
          reject(new Error('The other device is not currently accepting pairing requests'))
          return
        }
        closeHandler?.()
      }
    })
    if (!ch) {
      clearTimeout(timer)
      reject(new Error('Pairing already in progress with this device'))
      return
    }
    const msg = ch.addMessage({
      encoding: FRAME,
      onmessage(data) {
        if (data !== null && typeof data === 'object') messageHandler?.(data)
      }
    })
    const wire = {
      channel: ch,
      get closed() {
        return ch.closed
      },
      onMessage(fn) {
        messageHandler = fn
      },
      onClose(fn) {
        closeHandler = fn
      },
      send(payload) {
        if (ch.closed) return false
        msg.send(payload)
        return true
      },
      close() {
        if (!ch.closed) ch.close()
      }
    }
    ch.open()
  })
}

export async function openWritableMailbox(ctx, sessionIdHex, mailboxKeyPair) {
  const scopeId = `pair:${sessionIdHex}`
  const rawNs = ctx.storage.store.namespace(`pair-v2:${sessionIdHex}`)
  const scopedNs = ctx.replication.scopeStore(rawNs, scopeId)
  const core = scopedNs.get({ keyPair: mailboxKeyPair })
  await core.ready()
  ctx.replication.registerCore(core, scopeId)
  ctx.replication.registerTopic(core.discoveryKey, scopeId)
  const topicSession = ctx.net.swarm.join(core.discoveryKey, { server: true, client: true })
  ctx.net.joinLanTopic(`pair-mb:${sessionIdHex.slice(0, 12)}`, core.discoveryKey)
  for (const conn of ctx.net.peerConns) {
    ctx.replication.grantScope(conn, scopeId)
  }
  const onConn = (conn) => ctx.replication.grantScope(conn, scopeId)
  ctx.net.connListeners.add(onConn)

  let closed = false
  return {
    core,
    scopeId,
    keyHex: b4a.toString(core.key, 'hex'),
    discoveryKey: core.discoveryKey,
    async appendSealed(record) {
      if (closed) throw new Error('Pairing mailbox closed')
      await core.append(b4a.from(JSON.stringify(record)))
      return { keyHex: b4a.toString(core.key, 'hex'), length: core.length }
    },
    async close() {
      if (closed) return
      closed = true
      ctx.net.connListeners.delete(onConn)
      ctx.net.leaveLanTopic(`pair-mb:${sessionIdHex.slice(0, 12)}`)
      ctx.replication.unregisterTopic(core.discoveryKey, scopeId)
      if (topicSession && !ctx.life.closing)
        topicSession.destroy?.().catch((err) => {
          logger.debug('pair-v2-mailbox op failed:', err?.message || err)
        })
      await core.close().catch((err) => {
        logger.debug('pair-v2-mailbox op failed:', err?.message || err)
      })
    }
  }
}

async function tryReadMailboxBlock(core, timeoutMs) {
  try {
    const block = await core.get(0, { timeout: timeoutMs })
    if (!block) return null
    const parsed = JSON.parse(b4a.toString(block))
    return parsed !== null && typeof parsed === 'object' && parsed.v === 2 ? parsed : null
  } catch (err) {
    if (err?.code === 'REQUEST_TIMEOUT' || err?.code === 'BLOCK_NOT_AVAILABLE') return null
    throw err
  }
}

export async function readMailboxSealed(
  ctx,
  sessionIdHex,
  mailboxPublicKey,
  { timeoutMs = 60_000, isCancelled = null } = {}
) {
  const scopeId = `pair:${sessionIdHex}`
  const rawNs = ctx.storage.store.namespace(`pair-v2:${sessionIdHex}`)
  const scopedNs = ctx.replication.scopeStore(rawNs, scopeId)
  const core = scopedNs.get({ key: mailboxPublicKey })
  await core.ready()
  ctx.replication.registerCore(core, scopeId)
  ctx.replication.registerTopic(core.discoveryKey, scopeId)
  const topicSession = ctx.net.swarm.join(core.discoveryKey, { server: true, client: true })
  ctx.net.joinLanTopic(`pair-mb-r:${sessionIdHex.slice(0, 12)}`, core.discoveryKey)
  const onConn = (conn) => ctx.replication.grantScope(conn, scopeId)
  ctx.net.connListeners.add(onConn)
  for (const conn of ctx.net.peerConns) ctx.replication.grantScope(conn, scopeId)

  const deadline = Date.now() + timeoutMs
  try {
    while (!ctx.life.closing && Date.now() < deadline) {
      if (isCancelled?.()) throw new Error('Pairing cancelled')
      const remaining = Math.max(500, Math.min(2_500, deadline - Date.now()))
      try {
        const record = await tryReadMailboxBlock(core, remaining)
        if (record) return record
      } catch (err) {
        if (Date.now() >= deadline) throw err
      }
      await core.update({ wait: false }).catch((err) => {
        logger.debug('pair-v2-mailbox op failed:', err?.message || err)
      })
    }
    throw new Error('Timed out waiting for async pairing mailbox')
  } finally {
    ctx.net.connListeners.delete(onConn)
    ctx.net.leaveLanTopic(`pair-mb-r:${sessionIdHex.slice(0, 12)}`)
    ctx.replication.unregisterTopic(core.discoveryKey, scopeId)
    if (topicSession && !ctx.life.closing)
      topicSession.destroy?.().catch((err) => {
        logger.debug('pair-v2-mailbox op failed:', err?.message || err)
      })
    await core.close().catch((err) => {
      logger.debug('pair-v2-mailbox op failed:', err?.message || err)
    })
  }
}
