// Isolated private Account Sync Autobee subsystem (<storage>/account-store/).
// Never attached to public store.replicate(conn); replicates ONLY over peers that mutually
// authenticate with accountAuthKey over peartube/account-auth/v1.
import Autobee from 'autobee'
import Corestore from 'corestore'
import CoreStorage from 'hypercore-storage'
import ProtomuxWakeup from 'protomux-wakeup'
import b4a from 'b4a'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { ACCOUNT_AUTH } from '../../spec/protocols.js'
import { openChannel, serveChannel } from '../control-channel.js'
import { bufEqual } from '../crypto-primitives.js'
import { HEX64, cleanText } from '../protocol.js'
import {
  accountTopic,
  computeAccountAuthMac,
  decryptAccountValue,
  deriveAccountSlotKey,
  encryptAccountValue,
  makeAccountApply,
  makeAccountIsTrusted
} from '../account-apply.js'
import {
  accountMergePlan,
  canonicalizeAccountKey,
  canonicalizeAccountWrite,
  groupAccountRecords
} from '../account-sync.js'
import { applied } from './channel.js'

export async function createAccountSync (ctx) {
  const { storage, join: joinOpt = false, worklet: isWorklet = false, blindMirrorAccount = false } = ctx.opts
  const accDir = join(storage, 'account-store')

  let accountStore = null
  let accountBee = null
  let accountWakeup = null
  let currentAccountKey = ''
  let blindMirror = false
  let lastSyncAt = 0
  let topicSession = null
  let currentTopic = null
  let lifecycle = Promise.resolve()
  let flushing = null
  let flushAgain = false

  const writerCores = new Map()
  const authPeers = new Set() // authenticated conn objects
  const pendingNonces = new WeakMap() // conn -> { nonceA, nonceB }
  const servedConns = new WeakSet()
  const changeListeners = new Set()

  function serial (fn) {
    const next = lifecycle.then(fn)
    lifecycle = next.catch(() => {})
    return next
  }

  function notifyChange () {
    lastSyncAt = Date.now()
    for (const fn of changeListeners) {
      // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt account sync
      try { fn() } catch {}
    }
    ctx.update()
  }

  function authKeyForSession () {
    if (blindMirror && ctx.opts.accountAuthKey && ctx.opts.accountAuthKey.byteLength === 32) return ctx.opts.accountAuthKey
    if (ctx.identity.idVault?.accountAuthKey) return ctx.identity.idVault.accountAuthKey
    return null
  }

  function attachReplicatedConn (conn) {
    if (!accountStore || !accountWakeup || conn.destroyed) return
    if (!authPeers.has(conn)) {
      authPeers.add(conn)
      conn.once('close', () => { authPeers.delete(conn) })
      ctx.replication.attachSecondaryStore(conn, accountStore, accountWakeup)
    }
    if (accountBee) {
      for (const session of accountWakeup.getSessions(accountBee.key, { discoveryKey: accountBee.discoveryKey })) {
        // ast-grep-ignore: js-no-empty-catch -- wakeup broadcast is best-effort
        try { session.broadcastLookup() } catch {}
      }
      accountBee.update().catch(() => {})
    }
    notifyChange()
  }

  function serveAuthOnConn (conn) {
    if (servedConns.has(conn) || conn.destroyed) return
    servedConns.add(conn)
    serveChannel(conn, {
      spec: ACCOUNT_AUTH,
      label: 'AccountAuth',
      handlers: {
        hello ({ nonce: nonceA }) {
          const authKey = authKeyForSession()
          if (!authKey || !accountStore || !conn.remotePublicKey) throw new Error('Account sync unavailable')
          const nonceB = randomBytes(32)
          pendingNonces.set(conn, { nonceA: b4a.from(nonceA), nonceB })
          const mac = computeAccountAuthMac(authKey, {
            role: 'resp',
            initiatorPub: conn.remotePublicKey,
            responderPub: ctx.net.swarm.keyPair.publicKey,
            nonceA,
            nonceB
          })
          return { nonce: nonceB, mac }
        },
        confirm ({ nonceA, nonceB, mac }) {
          const authKey = authKeyForSession()
          const saved = pendingNonces.get(conn)
          pendingNonces.delete(conn)
          if (!authKey || !accountStore || !saved || !conn.remotePublicKey) return { ok: false }
          if (!bufEqual(saved.nonceA, nonceA) || !bufEqual(saved.nonceB, nonceB)) return { ok: false }
          const expected = computeAccountAuthMac(authKey, {
            role: 'init',
            initiatorPub: conn.remotePublicKey,
            responderPub: ctx.net.swarm.keyPair.publicKey,
            nonceA,
            nonceB
          })
          if (!bufEqual(expected, mac)) return { ok: false }
          attachReplicatedConn(conn)
          return { ok: true }
        }
      }
    })
  }

  async function initiateAuthOnConn (conn, force = false) {
    const rawAuthKey = authKeyForSession()
    if (!rawAuthKey || !accountStore || conn.destroyed || authPeers.has(conn) || !conn.remotePublicKey) return
    const authKey = b4a.from(rawAuthKey)
    const localPub = ctx.net.swarm.keyPair.publicKey
    const remotePub = conn.remotePublicKey
    if (!force && b4a.compare(localPub, remotePub) <= 0) { b4a.fill(authKey, 0); return }
    let ctrl = null
    try {
      ctrl = await openChannel(conn, {
        spec: ACCOUNT_AUTH,
        label: 'AccountAuth',
        refused: 'AccountAuth refused',
        duplicate: 'AccountAuth already open',
        timedOut: 'AccountAuth open timed out'
      }, 5_000)
      const nonceA = randomBytes(32)
      const res = await ctrl.call('hello', { nonce: nonceA }, 5_000)
      const expectedResp = computeAccountAuthMac(authKey, {
        role: 'resp',
        initiatorPub: localPub,
        responderPub: remotePub,
        nonceA,
        nonceB: res.nonce
      })
      if (!bufEqual(expectedResp, res.mac)) { ctrl.close(); return }
      const macA = computeAccountAuthMac(authKey, {
        role: 'init',
        initiatorPub: localPub,
        responderPub: remotePub,
        nonceA,
        nonceB: res.nonce
      })
      const ack = await ctrl.call('confirm', { nonceA, nonceB: res.nonce, mac: macA }, 5_000)
      if (ack?.ok) attachReplicatedConn(conn)
    // ast-grep-ignore: js-no-empty-catch -- non-owner peers refuse or time out account auth
    } catch {} finally {
      b4a.fill(authKey, 0)
      ctrl?.close()
    }
  }

  function onPeerConnection (conn) {
    if (!accountStore) return
    serveAuthOnConn(conn)
    initiateAuthOnConn(conn).catch(() => {})
  }
  ctx.net.connListeners.add(onPeerConnection)

  async function syncWriterCores () {
    if (!accountBee || !accountStore || ctx.life.closing) return
    const wanted = new Set()
    for await (const n of accountBee.view.createReadStream({ gte: b4a.from('writer/'), lt: b4a.from('writer/\xff') })) {
      const wHex = b4a.toString(n.key).slice(7)
      if (HEX64.test(wHex) && wHex !== currentAccountKey) wanted.add(wHex)
    }
    for (const [hex, c] of [...writerCores]) {
      if (!wanted.has(hex)) {
        writerCores.delete(hex)
        await c.close().catch(() => {})
      }
    }
    for (const hex of wanted) {
      if (writerCores.has(hex)) continue
      const c = accountStore.get({ key: b4a.from(hex, 'hex'), active: false })
      writerCores.set(hex, c)
      await c.ready().catch(() => {})
    }
  }

  async function leaveTopic () {
    const sess = topicSession
    const topic = currentTopic
    topicSession = null
    currentTopic = null
    if (topic) ctx.net.leaveLanTopic('account:sync')
    if (sess && !ctx.life.closing) {
      let timer
      await Promise.race([
        sess.destroy?.().catch(() => {}),
        new Promise(resolve => { timer = setTimeout(resolve, 2_000) })
      ]).finally(() => clearTimeout(timer))
    }
  }

  async function closeUnlocked () {
    await leaveTopic()
    authPeers.clear()
    for (const c of writerCores.values()) await c.close().catch(() => {})
    writerCores.clear()
    const bee = accountBee
    const wk = accountWakeup
    const st = accountStore
    accountBee = null
    accountWakeup = null
    accountStore = null
    currentAccountKey = ''
    blindMirror = false
    ctx.replication.detachSecondaryStore(st, wk)
    if (wk) wk.destroy()
    if (bee) await bee.close().catch(() => {})
    if (st) await st.close().catch(() => {})
  }

  async function openUnlocked ({ resuming = false } = {}) {
    if (ctx.life.closing || (ctx.life.suspended && !resuming)) return
    const idVault = ctx.identity.idVault
    const meta = ctx.identity.vaultMetadata()
    const explicitKey = String(ctx.opts.accountKey || '').trim().toLowerCase()
    const hasExplicitMirror = Boolean(blindMirrorAccount && HEX64.test(explicitKey) && ctx.opts.accountAuthKey?.byteLength === 32)
    const canBlind = Boolean(hasExplicitMirror && (!idVault || idVault.accountKey !== explicitKey))
    if (!idVault && !canBlind) return
    const targetAccKey = canBlind ? explicitKey : idVault.accountKey
    if (accountStore && currentAccountKey === targetAccKey && blindMirror === canBlind) return
    await closeUnlocked()

    const storageOpts = isWorklet
      ? {
          writeBufferSize: 4 * 1024 * 1024, maxOpenFiles: 16, maxBackgroundJobs: 2, maxFileOpeningThreads: 2,
          blockCache: false, tableCacheIndexAndFilterBlocks: false, topLevelIndexPinningTier: 0,
          partitionPinningTier: 0, unpartitionedPinningTier: 0, optimizeFiltersForMemory: true, treeCache: { maxSize: 128 }
        }
      : undefined
    const coreStorage = new CoreStorage(accDir, storageOpts)
    accountStore = new Corestore(coreStorage)
    await accountStore.ready()
    accountWakeup = new ProtomuxWakeup()
    currentAccountKey = targetAccKey
    blindMirror = canBlind

    const legacyNs = accountStore.namespace('account')
    const probeLocal = legacyNs.get({ name: 'local', active: false })
    await probeLocal.ready()
    let localHex = b4a.toString(probeLocal.key, 'hex')
    let hasLocal = probeLocal.length > 0
    const legacyRef = await probeLocal.getUserData('referrer')
    await probeLocal.close()
    const refHex = legacyRef ? b4a.toString(legacyRef, 'hex') : ''

    const founded = ctx.identity.foundedKey() || meta?.founded || ''
    let ns = legacyNs
    const legacyHasOtherFounder = Boolean(founded && idVault && founded !== idVault.channelKey)
    let matchesLegacy = (!hasLocal && !refHex && !legacyHasOtherFounder) || refHex === targetAccKey || localHex === targetAccKey
    if (!matchesLegacy && hasLocal && !refHex) {
      const tb = legacyNs.get({ key: b4a.from(targetAccKey, 'hex'), active: false })
      await tb.ready()
      matchesLegacy = Boolean((await tb.getUserData('autobee/local')) || (await tb.getUserData('autobase/local')))
      await tb.close()
    }
    if (!matchesLegacy) {
      await legacyNs.close()
      ns = accountStore.namespace(`account:${targetAccKey}`)
      const probeNs = ns.get({ name: 'local', active: false })
      await probeNs.ready()
      localHex = b4a.toString(probeNs.key, 'hex')
      hasLocal = probeNs.length > 0
      await probeNs.close()
    }

    const isExistingFounder = hasLocal && localHex === targetAccKey
    const isNewFounder = !hasLocal && !joinOpt && !ctx.opts.tracker && (!founded || founded === idVault.channelKey)
    const useFounder = Boolean(!canBlind && idVault && (isExistingFounder || isNewFounder))
    accountBee = new Autobee(ns, useFounder ? null : b4a.from(targetAccKey, 'hex'), {
      ...(useFounder ? { keyPair: idVault.accountKeyPair } : {}),
      apply: makeAccountApply(() => currentAccountKey),
      update: () => { syncWriterCores().catch(() => {}); notifyChange(); if (accountBee?.writable) scheduleFlush() },
      optimistic: true,
      isTrusted: makeAccountIsTrusted(() => currentAccountKey),
      wakeup: accountWakeup
    })
    await accountBee.ready()

    if (useFounder && accountBee.local.length === 0 && accountBee.bootstrap.writable && idVault) {
      await accountBee.append(b4a.from(JSON.stringify({ type: 'init', owner: idVault.ownerPublicKey })))
      await accountBee.updated()
    }

    currentTopic = accountTopic(currentAccountKey)
    topicSession = ctx.net.swarm.join(currentTopic, { server: true, client: true })
    ctx.net.joinLanTopic('account:sync', currentTopic)
    for (const conn of ctx.net.peerConns) {
      serveAuthOnConn(conn)
      initiateAuthOnConn(conn, true).catch(() => {})
    }
    notifyChange()
  }

  async function appendOp (op) {
    const bee = accountBee
    if (!bee || !ctx.identity.idVault || ctx.life.closing || ctx.life.suspended) throw new Error('Account sync requires an unlocked vault')
    if (!bee.writable && authPeers.size === 0 && ctx.net.peerConns.size === 0) throw new Error('Account sync requires a connected peer to index first write')
    const idVault = ctx.identity.idVault
    const writerHex = b4a.toString(bee.local.key, 'hex')
    const payload = (!bee.writable && op.type !== 'claim')
      ? { ...op, claim: idVault.signClaim(currentAccountKey, writerHex) }
      : op
    const before = bee.local.length
    await bee.append(b4a.from(JSON.stringify(payload)), { optimistic: !bee.writable })
    await bee.updated()
    const deadline = Date.now() + 15_000
    while (bee.local.length <= before) {
      if (ctx.life.closing || ctx.life.suspended || accountBee !== bee) throw new Error('Account sync closed before write was durable')
      if (!bee.writable && authPeers.size === 0 && ctx.net.peerConns.size === 0) throw new Error('Account sync requires a connected peer to index write')
      if (Date.now() >= deadline) throw new Error('Timed out waiting for account write to index')
      await new Promise(resolve => setTimeout(resolve, 250))
      await bee.update()
    }
    await syncWriterCores()
    if (accountWakeup && accountBee) {
      const hint = [{ key: accountBee.local.key, length: accountBee.local.length }]
      for (const session of accountWakeup.getSessions(accountBee.key, { discoveryKey: accountBee.discoveryKey })) {
        for (const peer of session.peers) {
          // ast-grep-ignore: js-no-empty-catch -- wakeup announce is best-effort
          try { session.announce(peer, hint) } catch {}
        }
        // ast-grep-ignore: js-no-empty-catch -- wakeup broadcast is best-effort
        try { session.broadcastLookup() } catch {}
      }
    }
    notifyChange()
  }

  async function readCurrentRev (slotKey) {
    if (!accountBee) return 0
    await applied(accountBee)
    const n = await accountBee.view.get(b4a.from(`a/${slotKey}`))
    if (!n) return 0
    try { return Number(JSON.parse(b4a.toString(n.value))?.rev) || 0 } catch { return 0 }
  }

  async function put (logicalKey, value) {
    const { key, value: cleanValue } = canonicalizeAccountWrite(logicalKey, value)
    if (ctx.identity.isVaultConfigured() && ctx.identity.isVaultLocked()) {
      const sealed = ctx.identity.sealPending({ type: 'put', key, value: cleanValue })
      ctx.update()
      return { key, ...sealed }
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee) throw new Error('Account sync unavailable while locked or suspended')
    const idVault = ctx.identity.idVault
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const rev = (await readCurrentRev(slotKey)) + 1
    const ts = Date.now()
    const op = encryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, { logicalKey: key, deleted: false, value: cleanValue, rev, ts })
    await appendOp(op)
    return { key, value: cleanValue, slotKey, rev, ts }
  }

  async function del (logicalKey) {
    const key = canonicalizeAccountKey(logicalKey)
    if (ctx.identity.isVaultConfigured() && ctx.identity.isVaultLocked()) {
      const sealed = ctx.identity.sealPending({ type: 'del', key })
      ctx.update()
      return { key, deleted: true, ...sealed }
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee) throw new Error('Account sync unavailable while locked or suspended')
    const idVault = ctx.identity.idVault
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const rev = (await readCurrentRev(slotKey)) + 1
    const ts = Date.now()
    const op = encryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, { logicalKey: key, deleted: true, rev, ts })
    await appendOp(op)
    return { key, slotKey, rev, ts, deleted: true }
  }

  async function claimDevice (alias = '') {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee) throw new Error('Account sync unavailable while locked or suspended')
    const writerHex = b4a.toString(accountBee.local.key, 'hex')
    if (accountBee.writable) return { claimed: true, writer: writerHex }
    await appendOp({ type: 'claim', sig: ctx.identity.idVault.signClaim(currentAccountKey, writerHex), alias: cleanText(alias) })
    return { claimed: true, writer: writerHex }
  }

  async function revokeWriter (writerKey) {
    const wHex = String(writerKey || '').trim().toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) return { revoked: false }
    await serial(() => openUnlocked())
    if (!accountBee?.writable || wHex === b4a.toString(accountBee.local.key, 'hex')) return { revoked: false }
    await appendOp({ type: 'revoke', writer: wHex })
    return { revoked: true, writer: wHex }
  }

  async function readStateMaps () {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee) throw new Error('Account sync unavailable while locked or suspended')
    await applied(accountBee)
    const idVault = ctx.identity.idVault
    const decrypted = new Map()
    const tombstones = new Map()
    for await (const node of accountBee.view.createReadStream({ gte: b4a.from('a/'), lt: b4a.from('a/\xff') })) {
      const slotKey = b4a.toString(node.key).slice(2)
      let rec = null
      try { rec = JSON.parse(b4a.toString(node.value)) } catch { continue }
      const opened = decryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, { ...rec, slotKey })
      if (!opened) continue
      if (opened.d) {
        tombstones.set(opened.k, { rev: rec.rev, ts: rec.ts, writer: rec.writer })
        continue
      }
      decrypted.set(opened.k, { value: opened.v, rev: rec.rev, ts: rec.ts, writer: rec.writer })
    }
    return { decrypted, tombstones }
  }

  async function state () {
    const { decrypted, tombstones } = await readStateMaps()
    return groupAccountRecords(decrypted, tombstones)
  }

  async function get (logicalKey) {
    const key = canonicalizeAccountKey(logicalKey)
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee) throw new Error('Account sync unavailable while locked or suspended')
    await applied(accountBee)
    const idVault = ctx.identity.idVault
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const node = await accountBee.view.get(b4a.from(`a/${slotKey}`))
    if (!node) return null
    let rec = null
    try { rec = JSON.parse(b4a.toString(node.value)) } catch { return null }
    const opened = decryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, { ...rec, slotKey })
    if (!opened || opened.d) return null
    const canon = canonicalizeAccountWrite(opened.k, opened.v, rec.ts || 0)
    return { key: canon.key, value: canon.value, rev: rec.rev, ts: rec.ts, writer: rec.writer }
  }

  async function mergePlan (localSnapshot = {}) {
    const remote = await state()
    return accountMergePlan(localSnapshot, remote)
  }

  async function status () {
    await lifecycle
    let recordCount = 0
    const bee = accountBee
    if (bee) {
      await applied(bee).catch(() => {})
      if (bee === accountBee) {
        try { for await (const _ of bee.view.createReadStream({ gte: b4a.from('a/'), lt: b4a.from('a/\xff') })) recordCount++ } catch { recordCount = 0 }
      }
    }
    return {
      open: Boolean(accountBee), writable: Boolean(accountBee && !blindMirror && (accountBee.writable || ctx.identity.idVault)),
      blindMirror, accountKey: currentAccountKey, authenticatedPeers: authPeers.size, recordCount, lastSyncAt
    }
  }

  const canFlush = () => Boolean(accountBee?.writable && !ctx.life.closing && !ctx.life.suspended && !ctx.identity.isVaultLocked() && ctx.identity.idVault)

  async function flushPending (pending, clearSealedPending) {
    if (!Array.isArray(pending) || pending.length === 0 || !canFlush()) return
    const consumed = []
    for (const item of pending) {
      if (!canFlush()) break
      const rec = item?.record
      if (!rec || typeof rec !== 'object') { if (item?.line) consumed.push(item.line); continue }
      try {
        if (rec.type === 'put' && typeof rec.key === 'string') await put(rec.key, rec.value)
        else if (rec.type === 'del' && typeof rec.key === 'string') await del(rec.key)
        else if ((rec.type === 'watchProgress' || rec.type === 'history') && typeof (rec.entryKey || rec.key || rec.id) === 'string') {
          const entryKey = rec.entryKey || rec.key || rec.id
          await put(`watch:${entryKey}`, {
            key: entryKey, id: rec.id || entryKey, positionMs: Number(rec.positionMs ?? rec.posMs) || 0,
            durationMs: Number(rec.durationMs) || 0, updatedAt: Number(rec.updatedAt || item.ts) || Date.now()
          })
        }
        if (item?.line) consumed.push(item.line)
      } catch (err) {
        if (!canFlush()) break
        if (err) continue
      }
    }
    if (consumed.length > 0 && typeof clearSealedPending === 'function') { clearSealedPending(consumed); ctx.update() }
  }

  function scheduleFlush () {
    if (!canFlush()) return Promise.resolve()
    if (flushing) { flushAgain = true; return flushing }
    flushing = (async () => {
      do {
        flushAgain = false
        if (!canFlush()) break
        await flushPending(ctx.identity.readSealedPending(), ctx.identity.clearSealedPending)
      } while (flushAgain && canFlush())
    })().catch(() => {}).finally(() => { flushing = null })
    return flushing
  }

  ctx.identity.onVaultLock(() => { serial(() => closeUnlocked()).catch(() => {}) })
  ctx.identity.onVaultUnlock(() => { serial(() => openUnlocked()).then(() => scheduleFlush()).catch(() => {}) })

  await serial(() => openUnlocked())
  void scheduleFlush()

  return {
    open: () => serial(() => openUnlocked()),
    suspend: () => serial(() => closeUnlocked()),
    resume: () => serial(() => openUnlocked({ resuming: true })).then(() => (canFlush() ? scheduleFlush() : undefined)),
    close: () => { ctx.net.connListeners.delete(onPeerConnection); return serial(() => closeUnlocked()) },
    put, del, get, mergePlan, claimDevice, revokeWriter, state, status,
    localWriterKey: () => (accountBee ? b4a.toString(accountBee.local.key, 'hex') : ''),
    onChange: fn => { changeListeners.add(fn); return () => changeListeners.delete(fn) }
  }
}
