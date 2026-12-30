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
import { openCorestore } from './corestore-open.js'
import {
  signsGenesis as localSignsGenesis,
  markLinked,
  readLocalCore,
  storeSignsGenesis
} from './founder.js'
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

  const writerCores = new Map()
  const changeListeners = new Set()
  // The open account changed while it was not shown, and no listener has heard of it yet.
  let unheard = false

  // The open session, or null while it is not that of the saved identity: a device link still checks its account, or
  // has just ended.
  function shownBee() {
    if (ctx.identity.isLinkOpen()) return null
    return blindMirror || currentAccountKey === ctx.identity.idVault?.accountKey ? accountBee : null
  }

  // No pause or lock stops the account.
  const isUsable = () =>
    !ctx.life.suspended && !ctx.identity.isVaultLocked() && Boolean(ctx.identity.idVault)

  function serial(fn) {
    const next = lifecycle.then(fn)
    lifecycle = next.catch(() => {})
    return next
  }

  let flushScheduler = null

  function notifyChange() {
    unheard = !shownBee() || ctx.life.suspended || ctx.life.closing
    if (unheard) return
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
    unheard = false
    ctx.replication.detachSecondaryStore(st, wk)
    if (wk) wk.destroy()
    if (bee) await bee.close().catch(() => {})
    if (st) await st.close().catch(() => {})
  }

  // Makes the open session that of the current identity. During a device link only its check (`join`) opens one.
  async function openUnlocked({ resuming = false, join = false } = {}) {
    if (ctx.life.closing || (ctx.life.suspended && !resuming)) return
    if (join !== ctx.identity.isLinkOpen()) return
    const idVault = ctx.identity.idVault
    const meta = ctx.identity.vaultMetadata()
    const explicitKey = String(ctx.opts.accountKey || '')
      .trim()
      .toLowerCase()
    const hasExplicitMirror = Boolean(
      blindMirrorAccount && HEX64.test(explicitKey) && ctx.opts.accountAuthKey?.byteLength === 32
    )
    const canBlind = Boolean(hasExplicitMirror && (!idVault || idVault.accountKey !== explicitKey))
    if (!idVault && !canBlind) return closeUnlocked()
    const targetAccKey = canBlind ? explicitKey : idVault.accountKey
    // `topicSession`: an open that was cancelled half way does not count. A link always opens anew, to leave its mark.
    if (!join && topicSession && currentAccountKey === targetAccKey && blindMirror === canBlind)
      return
    const epoch = lockEpoch
    const cancelled = () =>
      ctx.life.closing || epoch !== lockEpoch || ctx.identity.idVault !== idVault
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
    let local = await readLocalCore(legacyNs)
    const { hasLocal: hasLegacy, refHex } = local

    const founded = ctx.identity.foundedKey() || meta?.founded || ''
    let ns = legacyNs
    const legacyHasOtherFounder = Boolean(founded && idVault && founded !== idVault.channelKey)
    let matchesLegacy =
      (!hasLegacy && !refHex && !legacyHasOtherFounder) ||
      refHex === targetAccKey ||
      local.localHex === targetAccKey
    if (!matchesLegacy && hasLegacy && !refHex) {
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
      local = await readLocalCore(ns)
    }
    if (join) {
      await markLinked(ns, targetAccKey)
      local.linkedHex = targetAccKey
    }

    if (cancelled()) return
    // A Create retried over an account first opened by key founded it there; that core never stores its signer.
    const isExistingFounder =
      (local.hasLocal && local.localHex === targetAccKey) ||
      (await storeSignsGenesis(ns, targetAccKey))
    // Connecting to a home relay or third-party content tracker does NOT mean joining another
    // device's personal Account Autobee (which is keyed by idVault.accountKey).
    // "Create channel" (`found`) names its own channel as the tracker and founds the account too, also after a link.
    const ownTracker = Boolean(ctx.opts.tracker && ctx.opts.tracker === idVault?.channelKey)
    const isNewFounder =
      !local.hasLocal &&
      !joinOpt &&
      !ctx.identity.isGuest() &&
      (ownTracker ? ctx.opts.found : local.linkedHex !== targetAccKey) &&
      (!founded || founded === idVault.channelKey)
    const useFounder = Boolean(!canBlind && idVault && (isExistingFounder || isNewFounder))
    accountBee = new Autobee(ns, useFounder ? null : b4a.from(targetAccKey, 'hex'), {
      ...(useFounder ? { keyPair: idVault.accountKeyPair } : {}),
      apply: makeAccountApply(() => currentAccountKey),
      update: () => {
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

  // Appends to the account that `openSession` opened, or throws.
  async function appendOp({ idVault, bee, accountKey, ensureOpen }, op) {
    if (!bee.writable && authPeers.size === 0 && ctx.net.peerConns.size === 0)
      throw new Error('Account sync requires a connected peer to index first write')
    const writerHex = b4a.toString(bee.local.key, 'hex')
    const payload =
      !bee.writable && op.type !== 'claim'
        ? { ...op, claim: idVault.signClaim(accountKey, writerHex) }
        : op
    const dry = await dryRunAccountOp(bee, payload, writerHex)
    // apply would drop a rejected op, so the caller must not report it as written.
    if (!dry.ok) {
      throw Object.assign(new Error(`Account write rejected: ${dry.reason}`), {
        code: 'ACCOUNT_WRITE_REJECTED'
      })
    }
    if (!dry.changed) return { skipped: true, ok: true, changed: false, reason: 'noop' }
    ensureOpen()
    const before = bee.local.length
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
    notifyChange()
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

  // The open session of the identity that is current now. `ensureOpen` throws once a close, a pause, a lock, a device
  // link or another identity ended it.
  async function openSession() {
    ctx.identity.assertNoLink()
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    const idVault = ctx.identity.idVault
    await serial(() => openUnlocked())
    const bee = accountBee
    const ensureOpen = () => {
      ctx.identity.assertNoLink()
      if (ctx.life.closing) throw new Error('Node closing')
      if (!isUsable() || !bee || accountBee !== bee)
        throw new Error('Account sync unavailable while locked or suspended')
      if (ctx.identity.idVault !== idVault) throw new Error('Account changed meanwhile')
    }
    ensureOpen()
    return { idVault, bee, accountKey: currentAccountKey, ensureOpen }
  }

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
    const session = await openSession()
    const { idVault, accountKey } = session
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const rev = (await readCurrentRev(session.bee, slotKey)) + 1
    session.ensureOpen()
    const ts = Date.now()
    const op = encryptAccountValue(idVault.accountEncryptionKey, accountKey, {
      logicalKey: key,
      deleted,
      value: cleanValue,
      rev,
      ts
    })
    await appendOp(session, op)
    return deleted
      ? { key, slotKey, rev, ts, deleted }
      : { key, value: cleanValue, slotKey, rev, ts }
  }

  async function claimDevice(alias = '') {
    const session = await openSession()
    const { idVault, bee, accountKey } = session
    const writerHex = b4a.toString(bee.local.key, 'hex')
    if (bee.writable) return { claimed: true, writer: writerHex }
    const sig = idVault.signClaim(accountKey, writerHex)
    await appendOp(session, { type: 'claim', sig, alias: cleanText(alias) })
    return { claimed: true, writer: writerHex }
  }

  async function revokeWriter(writerKey) {
    const wHex = String(writerKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    const session = await openSession()
    const { bee } = session
    if (!bee.writable || wHex === b4a.toString(bee.local.key, 'hex')) return { revoked: false }
    await appendOp(session, { type: 'revoke', writer: wHex })
    return { revoked: true, writer: wHex }
  }

  async function readStateMaps() {
    const { idVault, bee, accountKey, ensureOpen } = await openSession()
    await applied(bee)
    ensureOpen()
    const decrypted = new Map()
    const tombstones = new Map()
    for await (const node of bee.view.createReadStream({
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
      const opened = decryptAccountValue(idVault.accountEncryptionKey, accountKey, {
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
    const { idVault, bee, accountKey, ensureOpen } = await openSession()
    await applied(bee)
    ensureOpen()
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const node = await bee.view.get(b4a.from(`a/${slotKey}`))
    if (!node) return null
    let rec = null
    try {
      rec = JSON.parse(b4a.toString(node.value))
    } catch {
      return null
    }
    const opened = decryptAccountValue(idVault.accountEncryptionKey, accountKey, {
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
    const bee = shownBee()
    if (bee) {
      await applied(bee).catch(() => {})
      if (bee === shownBee()) {
        try {
          for await (const _ of bee.view.createReadStream({
            gte: b4a.from('a/'),
            lt: b4a.from('a/\xff')
          }))
            recordCount++
        } catch {
          recordCount = 0
        }
      }
    }
    const open = shownBee()
    return {
      open: Boolean(open),
      writable: Boolean(open && !blindMirror && (open.writable || ctx.identity.idVault)),
      blindMirror,
      accountKey: open ? currentAccountKey : '',
      authenticatedPeers: authPeers.size,
      recordCount,
      lastSyncAt
    }
  }

  const canFlush = () =>
    Boolean(
      accountBee && (accountBee.writable || authPeers.size > 0) && !ctx.life.closing && isUsable()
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
    // Resolves with the key of the account whose session is open now, '' for none and in a pause. The end of a device
    // link calls it.
    open: (opts) =>
      serial(() => openUnlocked(opts)).then(() => {
        if (unheard && accountBee) notifyChange()
        return ctx.life.suspended ? '' : currentAccountKey
      }),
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
