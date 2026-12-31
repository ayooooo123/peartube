// Isolated private Account Sync Autobee subsystem (<storage>/account-store/).
// Never attached to public store.replicate(conn); replicates ONLY over peers that mutually
// authenticate with accountAuthKey over peartube/account-auth/v1.
import Autobee from 'autobee'
import ProtomuxWakeup from 'protomux-wakeup'
import b4a from 'b4a'
import { logger } from '#logger'
import { join } from 'node:path'
import { HEX64, cleanText } from '../protocol.js'
import { accountTopic, makeAccountApply, makeAccountIsTrusted } from '../account-apply.js'
import { accountMergePlan, canonicalizeAccountKey, groupAccountRecords } from '../account-sync.js'
import { overlayWaiting } from '../account-queue.js'
import { createAccountAuth } from './account-auth.js'
import { openCorestore } from './corestore-open.js'
import { signsGenesis as localSignsGenesis, storeSignsGenesis } from './founder.js'
import {
  WORKLET_ACCOUNT_STORAGE_OPTS,
  announceAccountWakeup,
  createWatchClear
} from './account-flush.js'
import { readRecord, readRecordMaps } from './account-records.js'
import { createAccountWriter, rejected } from './account-write.js'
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

  const watchClear = createWatchClear(ctx)
  const writerCores = new Map()
  const changeListeners = new Set()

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
    if (!dry.ok) throw rejected(dry.reason)
    if (!dry.changed) return { skipped: true, ok: true, changed: false, reason: 'noop' }
    const before = bee.local.length
    await bee.append(b4a.from(JSON.stringify(payload)), { optimistic: !bee.writable })
    await bee.updated()
    const deadline = Date.now() + 15_000
    while (bee.local.length <= before) {
      if (ctx.life.closing || ctx.life.suspended || accountBee !== bee)
        throw new Error('Account sync closed before write was durable')
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Timed out waiting for account write to index'), {
          code: 'ACCOUNT_WRITE_TIMEOUT'
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
      await bee.update()
    }
    await syncWriterCores()
    announceAccountWakeup(accountWakeup, accountBee)
    notifyChange()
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
    return readRecordMaps(accountBee, ctx.identity.idVault, currentAccountKey)
  }

  // Only what the account holds: an app may delete its own copy of an entry that is in here. A clear that waits on
  // this device already hides rows.
  async function state() {
    const { decrypted, tombstones, waiting } = await readAccount()
    return groupAccountRecords(decrypted, tombstones, waiting)
  }

  async function get(logicalKey) {
    const key = canonicalizeAccountKey(logicalKey)
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !accountBee)
      throw new Error('Account sync unavailable while locked or suspended')
    await applied(accountBee)
    return readRecord(accountBee, ctx.identity.idVault, currentAccountKey, key)
  }

  // What this device should show: the account's records with the waiting rows laid over them.
  async function mergePlan(localSnapshot = {}) {
    const { waiting, ...maps } = await readAccount()
    const { decrypted, tombstones } = overlayWaiting(maps, waiting.rows)
    return accountMergePlan(localSnapshot, groupAccountRecords(decrypted, tombstones, waiting))
  }

  async function status() {
    await lifecycle
    let recordCount = 0
    const bee = accountBee
    if (bee) {
      await applied(bee).catch(() => {})
      if (bee === accountBee) {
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

  const session = {
    get bee() {
      return accountBee
    },
    get store() {
      return accountStore
    },
    get accountKey() {
      return currentAccountKey
    },
    get writerCores() {
      return [...writerCores.values()]
    },
    authPeers
  }
  const { put, del, readAccount, scheduleFlush } = createAccountWriter(ctx, {
    session,
    canFlush,
    open: () => serial(() => openUnlocked()),
    appendOp,
    readMaps: readStateMaps,
    syncWriterCores,
    watchClear
  })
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
  // Whether this device created the account of the current identity. False while that is not certain: the account is
  // closed, or the identity has just changed and the open account is still the old one.
  const createdHere = () =>
    Boolean(
      accountBee &&
      !blindMirror &&
      ctx.identity.idVault?.accountKey === currentAccountKey &&
      localSignsGenesis(accountBee)
    )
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
    createdHere,
    onChange
  }
}
