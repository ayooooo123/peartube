// Read-side helpers for the Single-Corestore Account Sync Autobee: decrypted state scans,
// single-key lookups, channel snapshots, and status reporting.
import b4a from 'b4a'
import { decryptAccountValue, deriveAccountSlotKey } from '../account-apply.js'
import {
  accountMergePlan,
  canonicalizeAccountKey,
  canonicalizeAccountWrite,
  groupAccountRecords
} from '../account-sync.js'
import { HEX64 } from '../protocol.js'
import { applied } from './channel.js'
import { logger } from '#logger'

export async function syncAccountWriterCores(
  ctx,
  { accountBee, accountScope, currentAccountKey, writerCores }
) {
  if (!accountBee || !accountScope || ctx.life.closing) return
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
      await c.close().catch((err) => {
        logger.debug('account-read op failed:', err?.message || err)
      })
    }
  }
  for (const hex of wanted) {
    if (writerCores.has(hex)) continue
    const c = ctx.storage.store.get({ key: b4a.from(hex, 'hex'), active: false })
    ctx.replication.registerCore(c, accountScope)
    writerCores.set(hex, c)
    await c.ready().catch((err) => {
      logger.debug('account-read op failed:', err?.message || err)
    })
  }
}

export function broadcastAccountWakeup(ctx, accountBee, capBuf, capDiscKey) {
  if (!capBuf || !capDiscKey || !accountBee) return
  const hint = [{ key: accountBee.local.key, length: accountBee.local.length }]
  for (const session of ctx.replication.wakeup.getSessions(capBuf, { discoveryKey: capDiscKey })) {
    for (const peer of session.peers) {
      try {
        session.announce(peer, hint)
        // ast-grep-ignore: js-no-empty-catch -- wakeup announce is best-effort
      } catch {}
    }
    try {
      session.broadcastLookup()
      // ast-grep-ignore: js-no-empty-catch -- wakeup broadcast is best-effort
    } catch {}
  }
}

export function createAccountReader(ctx, { ensureOpen, put, getSession, hydrateChannelSnapshots }) {
  async function readStateMaps() {
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    await ensureOpen()
    const idVault = ctx.identity.idVault
    const { accountBee, currentAccountKey } = getSession()
    if (ctx.identity.isVaultLocked() || !idVault || !accountBee) {
      throw new Error('Account sync unavailable while locked or suspended')
    }
    await applied(accountBee)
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
      const meta = { clock: rec.clock || rec.rev, rev: rec.rev, ts: rec.ts, writer: rec.writer }
      if (opened.d) tombstones.set(opened.k, meta)
      else decrypted.set(opened.k, { value: opened.v, ...meta })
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
    await ensureOpen()
    const idVault = ctx.identity.idVault
    const { accountBee, currentAccountKey } = getSession()
    if (ctx.identity.isVaultLocked() || !idVault || !accountBee) {
      throw new Error('Account sync unavailable while locked or suspended')
    }
    await applied(accountBee)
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
    return {
      key: canon.key,
      value: canon.value,
      clock: rec.clock || rec.rev,
      rev: rec.rev,
      ts: rec.ts,
      writer: rec.writer
    }
  }

  async function putChannelSnapshot(channelKey, snapshot, opts = {}) {
    const cleanKey = String(channelKey || '')
      .trim()
      .toLowerCase()
    if (!HEX64.test(cleanKey)) throw new Error('Channel key must be 64 hex characters')
    const res = await put(`snapshot:${cleanKey}`, snapshot, opts)
    void hydrateChannelSnapshots()
    return res
  }

  async function listChannelSnapshots() {
    const { decrypted } = await readStateMaps()
    const out = []
    for (const [k, item] of decrypted) {
      if (!k.startsWith('snapshot:')) continue
      out.push(canonicalizeAccountWrite(k, item.value, item.ts || 0).value)
    }
    out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.key.localeCompare(b.key))
    return out
  }

  async function status() {
    const sess = await getSession({ awaitLifecycle: true })
    let recordCount = 0
    const bee = sess.accountBee
    if (bee) {
      await applied(bee).catch((err) => {
        logger.debug('account-read op failed:', err?.message || err)
      })
      if (bee === getSession().accountBee) {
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
    const latest = getSession()
    return {
      open: Boolean(latest.accountBee),
      writable: Boolean(
        latest.accountBee &&
        !latest.blindMirror &&
        (latest.accountBee.writable || ctx.identity.idVault)
      ),
      blindMirror: latest.blindMirror,
      accountKey: latest.currentAccountKey,
      authenticatedPeers: latest.authPeersSize,
      activeClock: latest.localClock,
      recordCount,
      lastSyncAt: latest.lastSyncAt
    }
  }

  return {
    readStateMaps,
    state,
    get,
    putChannelSnapshot,
    listChannelSnapshots,
    status,
    mergePlan: async (localSnapshot = {}) => accountMergePlan(localSnapshot, await state())
  }
}
