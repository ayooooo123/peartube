// Isolated private Account Sync Autobee subsystem (<storage>/account-store/).
// Never attached to public store.replicate(conn); replicates ONLY over peers that mutually
// authenticate with accountAuthKey over peartube/account-auth/v1.
import Autobee from 'autobee'
import ProtomuxWakeup from 'protomux-wakeup'
import b4a from 'b4a'
import { logger } from '#logger'
import { join } from 'node:path'
import { HEX64, cleanText } from '../protocol.js'
import {
  accountTopic,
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
import { createAccountAuth } from './account-auth.js'
import { createRecordCounter } from './account-count.js'
import { openCorestore } from './corestore-open.js'
import { signsGenesis as localSignsGenesis, storeSignsGenesis } from './founder.js'
import {
  WORKLET_ACCOUNT_STORAGE_OPTS,
  announceAccountWakeup,
  createAccountFlush
} from './account-flush.js'
import { applied } from './channel.js'
import { dryRunAccountOp } from './dry-run.js'

export async function createAccountSync(ctx) {
  const {
    storage,
    join: joinOpt = false,
    worklet: isWorklet = false,
    blindMirrorAccount = false
  } = ctx.opts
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
  let lockEpoch = 0
  let viewUpdates = 0

  const writerCores = new Map()
  const changeListeners = new Set()
  const records = createRecordCounter()

  function serial(fn) {
    const next = lifecycle.then(fn)
    lifecycle = next.catch(() => {})
    return next
  }

  let flushScheduler = null

  function notifyChange() {
    lastSyncAt = Date.now()
    for (const fn of changeListeners) {
      try {
        fn()
        // ast-grep-ignore: js-no-empty-catch -- listener errors must not disrupt account sync
      } catch {}
    }
    if (flushScheduler && canFlush() && (ctx.identity.vaultStatus?.().pendingCount || 0) > 0) {
      void flushScheduler()
    }
    ctx.update()
  }

  function authKeyForSession() {
    if (blindMirror && ctx.opts.accountAuthKey && ctx.opts.accountAuthKey.byteLength === 32)
      return ctx.opts.accountAuthKey
    return ctx.identity.idVault?.accountAuthKey || null
  }

  const { authPeers, serveAuthOnConn, initiateAuthOnConn, onPeerConnection } = createAccountAuth(
    ctx,
    {
      getSession: () => ({ accountStore, accountWakeup, accountBee }),
      authKeyForSession,
      notifyChange
    }
  )
  ctx.net.connListeners.add(onPeerConnection)

  async function syncWriterCores() {
    if (!accountBee || !accountStore || ctx.life.closing) return
    const wanted = new Set()
    for await (const n of accountBee.view.createReadStream({
      gte: b4a.from('writer/'),
      lt: b4a.from('writer/\xff')
    })) {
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

  async function leaveTopic() {
    const sess = topicSession
    const topic = currentTopic
    topicSession = null
    currentTopic = null
    if (topic) ctx.net.leaveLanTopic('account:sync')
    if (sess && !ctx.life.closing) {
      let timer
      await Promise.race([
        sess.destroy?.().catch(() => {}),
        new Promise((resolve) => {
          timer = setTimeout(resolve, 2_000)
        })
      ]).finally(() => clearTimeout(timer))
    }
  }

  async function closeUnlocked() {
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
    records.reset()
    ctx.replication.detachSecondaryStore(st, wk)
    if (wk) wk.destroy()
    if (bee) await bee.close().catch(() => {})
    if (st) await st.close().catch(() => {})
  }

  async function openUnlocked({ resuming = false, join = false } = {}) {
    if (ctx.life.closing || (ctx.life.suspended && !resuming)) return
    const idVault = ctx.identity.idVault
    const meta = ctx.identity.vaultMetadata()
    const explicitKey = String(ctx.opts.accountKey || '')
      .trim()
      .toLowerCase()
    const hasExplicitMirror = Boolean(
      blindMirrorAccount && HEX64.test(explicitKey) && ctx.opts.accountAuthKey?.byteLength === 32
    )
    const canBlind = Boolean(hasExplicitMirror && (!idVault || idVault.accountKey !== explicitKey))
    if (!idVault && !canBlind) return
    const targetAccKey = canBlind ? explicitKey : idVault.accountKey
    if (accountStore && currentAccountKey === targetAccKey && blindMirror === canBlind) return
    const epoch = lockEpoch
    const cancelled = () => ctx.life.closing || epoch !== lockEpoch
    await closeUnlocked()
    if (cancelled()) return

    accountStore = (
      await openCorestore(accDir, isWorklet ? WORKLET_ACCOUNT_STORAGE_OPTS : undefined)
    ).store
    if (cancelled()) return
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
    let matchesLegacy =
      (!hasLocal && !refHex && !legacyHasOtherFounder) ||
      refHex === targetAccKey ||
      localHex === targetAccKey
    if (!matchesLegacy && hasLocal && !refHex) {
      const tb = legacyNs.get({ key: b4a.from(targetAccKey, 'hex'), active: false })
      await tb.ready()
      matchesLegacy = Boolean(
        (await tb.getUserData('autobee/local')) || (await tb.getUserData('autobase/local'))
      )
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

    if (cancelled()) return
    // A Create retried over an account first opened by key founded it there; that core never stores its signer.
    const isExistingFounder =
      (hasLocal && localHex === targetAccKey) || (await storeSignsGenesis(ns, targetAccKey))
    // Connecting to a home relay or third-party content tracker does NOT mean joining another
    // device's personal Account Autobee (which is keyed by idVault.accountKey).
    // "Create channel" (`found`) names its own channel as the tracker and founds the account too.
    const joiningOwnChannel = Boolean(
      !ctx.opts.found && ctx.opts.tracker && ctx.opts.tracker === idVault?.channelKey
    )
    const isNewFounder =
      !hasLocal &&
      !joinOpt &&
      !join &&
      !ctx.identity.isGuest() &&
      !joiningOwnChannel &&
      (!founded || founded === idVault.channelKey)
    const useFounder = Boolean(!canBlind && idVault && (isExistingFounder || isNewFounder))
    accountBee = new Autobee(ns, useFounder ? null : b4a.from(targetAccKey, 'hex'), {
      ...(useFounder ? { keyPair: idVault.accountKeyPair } : {}),
      apply: makeAccountApply(() => currentAccountKey),
      update: (_view, changes) => {
        viewUpdates++
        if (!changes.get('view').incremental) records.reset()
        syncWriterCores().catch(() => {})
        notifyChange()
        if (accountBee?.writable) scheduleFlush()
      },
      optimistic: true,
      isTrusted: makeAccountIsTrusted(() => currentAccountKey),
      wakeup: accountWakeup
    })
    await accountBee.ready()
    if (cancelled()) return

    if (useFounder && accountBee.local.length === 0 && localSignsGenesis(accountBee) && idVault) {
      await accountBee.append(
        b4a.from(JSON.stringify({ type: 'init', owner: idVault.ownerPublicKey }))
      )
      await accountBee.updated()
    }

    // Lock and close queue cleanup behind this open, but the swarm can already be gone.
    if (cancelled()) return
    currentTopic = accountTopic(currentAccountKey)
    topicSession = ctx.net.swarm.join(currentTopic, { server: true, client: true })
    ctx.net.joinLanTopic('account:sync', currentTopic)
    for (const conn of ctx.net.peerConns) {
      serveAuthOnConn(conn)
      initiateAuthOnConn(conn, true).catch(() => {})
    }
    notifyChange()
  }

  async function appendOp(op) {
    const bee = accountBee
    if (!bee || !ctx.identity.idVault || ctx.life.closing || ctx.life.suspended)
      throw new Error('Account sync requires an unlocked vault')
    if (!bee.writable && authPeers.size === 0 && ctx.net.peerConns.size === 0)
      throw new Error('Account sync requires a connected peer to index first write')
    const idVault = ctx.identity.idVault
    const writerHex = b4a.toString(bee.local.key, 'hex')
    const payload =
      !bee.writable && op.type !== 'claim'
        ? { ...op, claim: idVault.signClaim(currentAccountKey, writerHex) }
        : op
    const dry = await dryRunAccountOp(bee, payload, writerHex)
    // apply would drop a rejected op, so the caller must not report it as written.
    if (!dry.ok) {
      throw Object.assign(new Error(`Account write rejected: ${dry.reason}`), {
        code: 'ACCOUNT_WRITE_REJECTED'
      })
    }
    if (!dry.changed) return { skipped: true, ok: true, changed: false, reason: 'noop' }
    const before = bee.local.length
    const updatesBefore = viewUpdates
    await bee.append(b4a.from(JSON.stringify(payload)), { optimistic: !bee.writable })
    await bee.updated()
    const deadline = Date.now() + 15_000
    while (bee.local.length <= before) {
      if (ctx.life.closing || ctx.life.suspended || accountBee !== bee)
        throw new Error('Account sync closed before write was durable')
      if (Date.now() >= deadline) throw new Error('Timed out waiting for account write to index')
      await new Promise((resolve) => setTimeout(resolve, 250))
      await bee.update()
    }
    await syncWriterCores()
    announceAccountWakeup(accountWakeup, accountBee)
    // The view update of this write already told every listener, once the write could be read.
    if (viewUpdates === updatesBefore) notifyChange()
  }

  async function readCurrentRev(bee, slotKey) {
    await applied(bee)
    const n = await bee.view.get(b4a.from(`a/${slotKey}`))
    if (!n) return 0
    try {
      return Number(JSON.parse(b4a.toString(n.value))?.rev) || 0
    } catch {
      return 0
    }
  }

  const put = (logicalKey, value) => write(logicalKey, value, false)
  const del = (logicalKey) => write(logicalKey, undefined, true)

  async function write(logicalKey, value, deleted) {
    if (ctx.life.closing) throw new Error('Node closing')
    const { key, value: cleanValue } = deleted
      ? { key: canonicalizeAccountKey(logicalKey) }
      : canonicalizeAccountWrite(logicalKey, value)
    if (ctx.identity.isVaultConfigured() && ctx.identity.isVaultLocked()) {
      const sealed = ctx.identity.sealPending(
        deleted ? { type: 'del', key } : { type: 'put', key, value: cleanValue }
      )
      ctx.update()
      return deleted ? { key, deleted: true, ...sealed } : { key, ...sealed }
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    // The write belongs to the identity that is current now, not to one that replaces it later.
    const idVault = ctx.identity.idVault
    await serial(() => openUnlocked())
    const bee = accountBee
    // Close, lock or a replaced identity can land during the queue wait or the version read.
    const ensureOpen = () => {
      if (ctx.life.closing) throw new Error('Node closing')
      if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !bee || accountBee !== bee)
        throw new Error('Account sync unavailable while locked or suspended')
      if (ctx.identity.idVault !== idVault) throw new Error('Account changed during the write')
    }
    ensureOpen()
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const rev = (await readCurrentRev(bee, slotKey)) + 1
    ensureOpen()
    const ts = Date.now()
    const op = encryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, {
      logicalKey: key,
      deleted,
      value: cleanValue,
      rev,
      ts
    })
    await appendOp(op)
    return deleted
      ? { key, slotKey, rev, ts, deleted }
      : { key, value: cleanValue, slotKey, rev, ts }
  }

  async function claimDevice(alias = '') {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    const idVault = ctx.identity.idVault
    if (ctx.identity.isVaultLocked() || !idVault || !accountBee)
      throw new Error('Account sync unavailable while locked or suspended')
    const writerHex = b4a.toString(accountBee.local.key, 'hex')
    if (accountBee.writable) return { claimed: true, writer: writerHex }
    await appendOp({
      type: 'claim',
      sig: idVault.signClaim(currentAccountKey, writerHex),
      alias: cleanText(alias)
    })
    return { claimed: true, writer: writerHex }
  }

  async function revokeWriter(writerKey) {
    const wHex = String(writerKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) return { revoked: false }
    await serial(() => openUnlocked())
    if (!accountBee?.writable || wHex === b4a.toString(accountBee.local.key, 'hex'))
      return { revoked: false }
    await appendOp({ type: 'revoke', writer: wHex })
    return { revoked: true, writer: wHex }
  }

  async function readStateMaps() {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee)
      throw new Error('Account sync unavailable while locked or suspended')
    await applied(accountBee)
    const idVault = ctx.identity.idVault
    const decrypted = new Map()
    const tombstones = new Map()
    for await (const node of accountBee.view.createReadStream({
      gte: b4a.from('a/'),
      lt: b4a.from('a/\xff')
    })) {
      const slotKey = b4a.toString(node.key).slice(2)
      let rec = null
      try {
        rec = JSON.parse(b4a.toString(node.value))
      } catch {
        continue
      }
      const opened = decryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, {
        ...rec,
        slotKey
      })
      if (!opened) continue
      if (opened.d) {
        tombstones.set(opened.k, { rev: rec.rev, ts: rec.ts, writer: rec.writer })
        continue
      }
      decrypted.set(opened.k, { value: opened.v, rev: rec.rev, ts: rec.ts, writer: rec.writer })
    }
    return { decrypted, tombstones }
  }

  async function state() {
    const { decrypted, tombstones } = await readStateMaps()
    return groupAccountRecords(decrypted, tombstones)
  }

  async function get(logicalKey) {
    const key = canonicalizeAccountKey(logicalKey)
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee)
      throw new Error('Account sync unavailable while locked or suspended')
    await applied(accountBee)
    const idVault = ctx.identity.idVault
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const node = await accountBee.view.get(b4a.from(`a/${slotKey}`))
    if (!node) return null
    let rec = null
    try {
      rec = JSON.parse(b4a.toString(node.value))
    } catch {
      return null
    }
    const opened = decryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, {
      ...rec,
      slotKey
    })
    if (!opened || opened.d) return null
    const canon = canonicalizeAccountWrite(opened.k, opened.v, rec.ts || 0)
    return { key: canon.key, value: canon.value, rev: rec.rev, ts: rec.ts, writer: rec.writer }
  }

  async function mergePlan(localSnapshot = {}) {
    const remote = await state()
    return accountMergePlan(localSnapshot, remote)
  }

  async function status() {
    await lifecycle
    let recordCount = 0
    const bee = accountBee
    if (bee) {
      await applied(bee).catch(() => {})
      if (bee === accountBee) recordCount = await records.count(bee).catch(() => 0)
    }
    return {
      open: Boolean(accountBee),
      writable: Boolean(
        accountBee && !blindMirror && (accountBee.writable || ctx.identity.idVault)
      ),
      blindMirror,
      accountKey: currentAccountKey,
      authenticatedPeers: authPeers.size,
      recordCount,
      lastSyncAt
    }
  }

  const canFlush = () =>
    Boolean(
      accountBee &&
      (accountBee.writable || authPeers.size > 0) &&
      !ctx.life.closing &&
      !ctx.life.suspended &&
      !ctx.identity.isVaultLocked() &&
      ctx.identity.idVault
    )

  const { scheduleFlush } = createAccountFlush(ctx, { canFlush, put, del })
  flushScheduler = scheduleFlush
  const logVaultTransition = (err) => {
    logger.debug('account vault transition failed:', err?.message || err)
  }
  ctx.identity.onVaultLock(() => {
    lockEpoch++
    serial(() => closeUnlocked()).catch(logVaultTransition)
  })
  ctx.identity.onVaultUnlock(() =>
    serial(() => openUnlocked())
      .then(scheduleFlush)
      .catch(logVaultTransition)
  )
  await serial(() => openUnlocked())
  void scheduleFlush()

  const close = () => {
    ctx.net.connListeners.delete(onPeerConnection)
    return serial(() => closeUnlocked())
  }
  const onChange = (fn) => (changeListeners.add(fn), () => changeListeners.delete(fn))
  const localWriterKey = () => (accountBee ? b4a.toString(accountBee.local.key, 'hex') : '')
  const resume = () =>
    serial(() => openUnlocked({ resuming: true })).then(() => (canFlush() ? scheduleFlush() : null))
  return {
    open: (opts) => serial(() => openUnlocked(opts)),
    suspend: () => serial(() => closeUnlocked()),
    resume,
    close,
    put,
    del,
    get,
    mergePlan,
    claimDevice,
    revokeWriter,
    state,
    status,
    localWriterKey,
    onChange
  }
}
