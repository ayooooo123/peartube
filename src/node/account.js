// Single-Corestore private Account Sync Autobee subsystem (`account:<accountKey>` namespace on main store).
// Replicates strictly over peers that pass the `protomux-wakeup` capability handshake (`accountWakeupCapability`).
import Autobee from 'autobee'
import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import sodium from 'sodium-native'
import { HEX64, cleanText } from '../protocol.js'
import {
  accountTopic,
  deriveAccountSlotKey,
  encryptAccountValue,
  makeAccountApply,
  makeAccountIsTrusted
} from '../account-apply.js'
import { canonicalizeAccountKey, canonicalizeAccountWrite } from '../account-sync.js'
import { createAccountDevices } from './account-devices.js'
import { createAccountFlush } from './account-flush.js'
import {
  broadcastAccountWakeup,
  createAccountReader,
  syncAccountWriterCores
} from './account-read.js'
import { applied } from './channel.js'
import { dryRunAccountOp } from './dry-run.js'

export async function createAccountSync(ctx) {
  const { join: joinOpt = false, blindMirrorAccount = false } = ctx.opts

  let accountBee = null
  let accountScope = ''
  let currentAccountKey = ''
  let currentCapBuf = null
  let currentCapDiscKey = null
  let authWakeupSession = null
  let blindMirror = false
  let lastSyncAt = 0
  let localClock = 0
  let topicSession = null
  let currentTopic = null
  let lifecycle = Promise.resolve()

  const authPeers = new Set()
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

  function capabilityForSession(canBlind) {
    if (canBlind) {
      if (ctx.opts.accountWakeupCapability?.byteLength === 32) {
        return ctx.opts.accountWakeupCapability
      }
      if (ctx.opts.accountAuthKey?.byteLength === 32) return ctx.opts.accountAuthKey
      return null
    }
    const idVault = ctx.identity.idVault
    if (idVault?.accountWakeupCapability?.byteLength === 32) return idVault.accountWakeupCapability
    if (idVault?.accountAuthKey?.byteLength === 32) return idVault.accountAuthKey
    return null
  }

  const syncWriterCores = () =>
    syncAccountWriterCores(ctx, { accountBee, accountScope, currentAccountKey, writerCores })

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
    if (authWakeupSession) {
      authWakeupSession.destroy()
      authWakeupSession = null
    }
    if (currentCapDiscKey) {
      ctx.replication.unregisterCapabilityScope(currentCapDiscKey)
      currentCapDiscKey = null
    }
    if (accountScope) {
      ctx.replication.revokeScopeOnAll(accountScope)
      accountScope = ''
    }
    if (currentCapBuf) {
      sodium.sodium_memzero(currentCapBuf)
      currentCapBuf = null
    }
    for (const c of writerCores.values()) await c.close().catch(() => {})
    writerCores.clear()
    const bee = accountBee
    accountBee = null
    currentAccountKey = ''
    blindMirror = false
    localClock = 0
    if (bee) await bee.close().catch(() => {})
  }

  async function readViewActiveClock() {
    if (!accountBee) return localClock
    await applied(accountBee)
    const n = await accountBee.view.get(b4a.from('meta/activeClock')).catch(() => null)
    const parsed = n ? Number(b4a.toString(n.value)) : 0
    const viewClock = Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0
    if (viewClock > localClock) localClock = viewClock
    return localClock
  }

  async function nextClock() {
    const base = await readViewActiveClock()
    localClock = Math.max(localClock, base) + 1
    return localClock
  }

  let devicesApi = null
  let readerApi = null

  async function hydrateChannelSnapshots() {
    if (!ctx.sources?.applyAccountSnapshots || !accountBee || blindMirror || !readerApi) return
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) return
    try {
      const snaps = await readerApi.listChannelSnapshots()
      ctx.sources.applyAccountSnapshots(snaps)
    } catch {
      // Best-effort preview hydration
    }
  }

  function onAccountViewUpdated() {
    notifyChange()
    if (accountBee?.writable) scheduleFlush()
    if (!blindMirror) {
      void devicesApi?.reconcileDeviceIdentities()
      void hydrateChannelSnapshots()
    }
  }

  async function openUnlocked({ resuming = false, join = false } = {}) {
    if (ctx.life.closing || (ctx.life.suspended && !resuming)) return
    const idVault = ctx.identity.idVault
    const meta = ctx.identity.vaultMetadata()
    const explicitKey = String(ctx.opts.accountKey || '')
      .trim()
      .toLowerCase()
    const hasExplicitCap = Boolean(
      ctx.opts.accountWakeupCapability?.byteLength === 32 ||
      ctx.opts.accountAuthKey?.byteLength === 32
    )
    const hasExplicitMirror = Boolean(
      blindMirrorAccount && HEX64.test(explicitKey) && hasExplicitCap
    )
    const canBlind = Boolean(hasExplicitMirror && (!idVault || idVault.accountKey !== explicitKey))
    if (!idVault && !canBlind) return
    const targetAccKey = canBlind ? explicitKey : idVault.accountKey
    if (accountBee && currentAccountKey === targetAccKey && blindMirror === canBlind) {
      if (!topicSession && currentAccountKey) {
        currentTopic = accountTopic(currentAccountKey)
        topicSession = ctx.net.swarm.join(currentTopic, { server: true, client: true })
        ctx.net.joinLanTopic('account:sync', currentTopic)
      }
      return
    }
    await closeUnlocked()

    const rawCap = capabilityForSession(canBlind)
    if (!rawCap || rawCap.byteLength !== 32) return

    const scopeId = `account:${targetAccKey}`
    const capBuf = b4a.from(rawCap)
    const capDiscKey = hypercoreCrypto.discoveryKey(capBuf)
    const wakeupCapability = { key: capBuf, discoveryKey: capDiscKey }

    currentAccountKey = targetAccKey
    accountScope = scopeId
    currentCapBuf = capBuf
    currentCapDiscKey = capDiscKey
    blindMirror = canBlind
    devicesApi?.resetRevokedGuard()

    const rawNs = ctx.storage.store.namespace(scopeId)
    const probeLocal = rawNs.get({ name: 'local', active: false })
    await probeLocal.ready()
    const localHex = b4a.toString(probeLocal.key, 'hex')
    const hasLocal = probeLocal.length > 0
    await probeLocal.close()

    const founded = ctx.identity.foundedKey() || meta?.founded || ''
    const isExistingFounder = hasLocal && localHex === targetAccKey
    const joiningOwnChannel = Boolean(ctx.opts.tracker && ctx.opts.tracker === idVault?.channelKey)
    const isNewFounder =
      !hasLocal &&
      !joinOpt &&
      !join &&
      !ctx.identity.isGuest() &&
      !idVault?.isDelegated &&
      !joiningOwnChannel &&
      (!founded || founded === idVault?.channelKey)
    const useFounder = Boolean(
      !canBlind && idVault && !idVault.isDelegated && (isExistingFounder || isNewFounder)
    )

    const scopedNs = ctx.replication.scopeStore(rawNs, scopeId)
    ctx.replication.registerKey(targetAccKey, scopeId)
    ctx.replication.registerCapabilityScope(capDiscKey, scopeId)

    authWakeupSession = ctx.replication.wakeup.session(capBuf, {
      discoveryKey: capDiscKey,
      onpeeradd(peer) {
        const conn = ctx.replication.connForStream(peer.stream)
        if (!conn || conn.destroyed) return
        if (!authPeers.has(conn)) {
          authPeers.add(conn)
          conn.once('close', () => authPeers.delete(conn))
        }
        ctx.replication.grantScope(conn, scopeId)
        accountBee?.update().catch(() => {})
        notifyChange()
      },
      onpeerremove(peer) {
        const conn = ctx.replication.connForStream(peer.stream)
        if (conn) authPeers.delete(conn)
      }
    })

    accountBee = new Autobee(scopedNs, useFounder ? null : b4a.from(targetAccKey, 'hex'), {
      ...(useFounder ? { keyPair: idVault.accountKeyPair } : {}),
      apply: makeAccountApply(() => currentAccountKey),
      update: () => {
        syncWriterCores().catch(() => {})
        onAccountViewUpdated()
      },
      optimistic: true,
      isTrusted: makeAccountIsTrusted(() => currentAccountKey),
      wakeup: ctx.replication.wakeup,
      wakeupCapability
    })
    await accountBee.ready()
    ctx.replication.registerCore(accountBee.bootstrap, scopeId)
    ctx.replication.registerCore(accountBee.local, scopeId)

    if (useFounder && accountBee.local.length === 0 && accountBee.bootstrap.writable && idVault) {
      await accountBee.append(
        b4a.from(JSON.stringify({ type: 'init', owner: idVault.ownerPublicKey }))
      )
      await accountBee.updated()
    }

    currentTopic = accountTopic(currentAccountKey)
    topicSession = ctx.net.swarm.join(currentTopic, { server: true, client: true })
    ctx.net.joinLanTopic('account:sync', currentTopic)
    await readViewActiveClock()
    notifyChange()
    void hydrateChannelSnapshots()
  }

  function buildAuthPayload(op, idVault, writerHex) {
    if (accountBee?.writable || op.type === 'claim') return op
    if (idVault.isDelegated && idVault.signAccountClaim) {
      return { ...op, ...idVault.signAccountClaim(currentAccountKey, writerHex) }
    }
    return { ...op, claim: idVault.signClaim(currentAccountKey, writerHex) }
  }

  async function appendOp(op) {
    const bee = accountBee
    const idVault = ctx.identity.idVault
    if (!bee || !idVault || ctx.life.closing || ctx.life.suspended) {
      throw new Error('Account sync requires an unlocked vault')
    }
    if (!bee.writable && authPeers.size === 0 && ctx.net.peerConns.size === 0) {
      throw new Error('Account sync requires a connected peer to index first write')
    }
    const writerHex = b4a.toString(bee.local.key, 'hex')
    const payload = buildAuthPayload(op, idVault, writerHex)
    const dry = await dryRunAccountOp(bee, payload, writerHex)
    if (!dry.ok || !dry.changed) {
      return { skipped: true, ok: dry.ok, changed: false, reason: dry.reason || 'noop' }
    }
    const before = bee.local.length
    await bee.append(b4a.from(JSON.stringify(payload)), { optimistic: !bee.writable })
    await bee.updated()
    const deadline = Date.now() + 15_000
    while (bee.local.length <= before) {
      if (ctx.life.closing || ctx.life.suspended || accountBee !== bee) {
        throw new Error('Account sync closed before write was durable')
      }
      if (!bee.writable && authPeers.size === 0 && ctx.net.peerConns.size === 0) {
        throw new Error('Account sync requires a connected peer to index write')
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting for account write to index')
      await new Promise((resolve) => setTimeout(resolve, 250))
      await bee.update()
    }
    await syncWriterCores()
    broadcastAccountWakeup(ctx, accountBee, currentCapBuf, currentCapDiscKey)
    notifyChange()
    return { skipped: false, ok: true, changed: true }
  }

  async function readCurrentRev(slotKey) {
    if (!accountBee) return 0
    await applied(accountBee)
    const n = await accountBee.view.get(b4a.from(`a/${slotKey}`))
    if (!n) return 0
    try {
      return Number(JSON.parse(b4a.toString(n.value))?.rev) || 0
    } catch {
      return 0
    }
  }

  async function writeSlot(key, value, { deleted = false, bootFrom, clock, ts } = {}) {
    await serial(() => openUnlocked())
    const idVault = ctx.identity.idVault
    if (ctx.identity.isVaultLocked() || !idVault || !accountBee) {
      throw new Error('Account sync unavailable while locked or suspended')
    }
    const slotKey = deriveAccountSlotKey(idVault.accountEncryptionKey, key)
    const rev = (await readCurrentRev(slotKey)) + 1
    const writeTs = Number.isSafeInteger(ts) && ts >= 0 ? ts : Date.now()
    const writeClock = Number.isSafeInteger(clock) && clock >= 1 ? clock : await nextClock()
    if (writeClock > localClock) localClock = writeClock
    const op = encryptAccountValue(idVault.accountEncryptionKey, currentAccountKey, {
      logicalKey: key,
      deleted,
      value,
      rev,
      ts: writeTs,
      clock: writeClock,
      ...(bootFrom !== undefined ? { bootFrom } : {})
    })
    const res = await appendOp(op)
    return {
      key,
      ...(deleted ? { deleted: true } : { value }),
      slotKey,
      rev,
      ts: writeTs,
      clock: writeClock,
      ok: res?.ok !== false,
      ...(res?.skipped ? { skipped: true, reason: res.reason } : {})
    }
  }

  async function put(logicalKey, value, opts = {}) {
    const { key, value: cleanValue } = canonicalizeAccountWrite(logicalKey, value)
    if (ctx.identity.isVaultConfigured() && ctx.identity.isVaultLocked()) {
      const sealed = ctx.identity.sealPending({ type: 'put', key, value: cleanValue })
      ctx.update()
      return { key, ...sealed }
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    return writeSlot(key, cleanValue, { ...opts, deleted: false })
  }

  async function del(logicalKey, opts = {}) {
    const key = canonicalizeAccountKey(logicalKey)
    if (ctx.identity.isVaultConfigured() && ctx.identity.isVaultLocked()) {
      const sealed = ctx.identity.sealPending({ type: 'del', key })
      ctx.update()
      return { key, deleted: true, ...sealed }
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    return writeSlot(key, null, { ...opts, deleted: true })
  }

  async function claimDevice(alias = '') {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await serial(() => openUnlocked())
    const idVault = ctx.identity.idVault
    if (ctx.identity.isVaultLocked() || !idVault || !accountBee) {
      throw new Error('Account sync unavailable while locked or suspended')
    }
    const writerHex = b4a.toString(accountBee.local.key, 'hex')
    if (accountBee.writable) return { claimed: true, writer: writerHex }
    if (idVault.isDelegated && idVault.signAccountClaim) {
      await appendOp({
        type: 'claim',
        ...idVault.signAccountClaim(currentAccountKey, writerHex),
        alias: cleanText(alias)
      })
    } else {
      await appendOp({
        type: 'claim',
        sig: idVault.signClaim(currentAccountKey, writerHex),
        alias: cleanText(alias)
      })
    }
    return { claimed: true, writer: writerHex }
  }

  async function revokeWriter(writerKey, devicePublicKey = '') {
    const wHex = String(writerKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(wHex)) throw new Error('Writer key must be 64 hex characters')
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) return { revoked: false }
    await serial(() => openUnlocked())
    if (!accountBee?.writable || wHex === b4a.toString(accountBee.local.key, 'hex')) {
      return { revoked: false }
    }
    const op = { type: 'revoke', writer: wHex }
    if (HEX64.test(String(devicePublicKey || '').toLowerCase())) {
      op.devicePublicKey = String(devicePublicKey).toLowerCase()
    }
    await appendOp(op)
    return { revoked: true, writer: wHex }
  }

  async function getSession(opts = {}) {
    if (opts.awaitLifecycle) await lifecycle
    return {
      accountBee,
      currentAccountKey,
      blindMirror,
      authPeersSize: authPeers.size,
      localClock,
      lastSyncAt
    }
  }

  function getSessionSync() {
    return {
      accountBee,
      currentAccountKey,
      blindMirror,
      authPeersSize: authPeers.size,
      localClock,
      lastSyncAt
    }
  }

  readerApi = createAccountReader(ctx, {
    ensureOpen: () => serial(() => openUnlocked()),
    put,
    getSession: (opts) => (opts?.awaitLifecycle ? getSession(opts) : getSessionSync()),
    hydrateChannelSnapshots
  })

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

  devicesApi = createAccountDevices(ctx, {
    readStateMaps: readerApi.readStateMaps,
    put,
    appendOp,
    closeUnlocked,
    getAccountBee: () => accountBee,
    isWritableOrConnected: () => Boolean(accountBee && (accountBee.writable || authPeers.size > 0))
  })

  ctx.identity.onVaultLock(() => {
    serial(() => closeUnlocked()).catch(() => {})
  })
  ctx.identity.onVaultUnlock(() => {
    serial(() => openUnlocked())
      .then(() => scheduleFlush())
      .catch(() => {})
  })

  await serial(() => openUnlocked())
  void scheduleFlush()

  return {
    open: (opts) => serial(() => openUnlocked(opts)),
    suspend: () => serial(() => leaveTopic().then(() => authPeers.clear())),
    resume: () =>
      serial(() => openUnlocked({ resuming: true })).then(() =>
        canFlush() ? scheduleFlush() : undefined
      ),
    close: () => serial(() => closeUnlocked()),
    put,
    set: put,
    del,
    get: readerApi.get,
    activeClock: readViewActiveClock,
    putChannelSnapshot: readerApi.putChannelSnapshot,
    listChannelSnapshots: readerApi.listChannelSnapshots,
    registerDeviceIdentity: devicesApi.registerDeviceIdentity,
    revokeDeviceIdentity: devicesApi.revokeDeviceIdentity,
    listDeviceIdentities: devicesApi.listDeviceIdentities,
    reconcileDeviceIdentities: devicesApi.reconcileDeviceIdentities,
    onDeviceRevoked: (fn) => {
      const u1 = devicesApi.onDeviceRevoked(fn)
      const u2 = ctx.identity.onDeviceRevoked(fn)
      return () => {
        u1()
        u2()
      }
    },
    mergePlan: readerApi.mergePlan,
    claimDevice,
    revokeWriter,
    state: readerApi.state,
    status: readerApi.status,
    localWriterKey: () => (accountBee ? b4a.toString(accountBee.local.key, 'hex') : ''),
    onChange: (fn) => {
      changeListeners.add(fn)
      return () => changeListeners.delete(fn)
    }
  }
}
