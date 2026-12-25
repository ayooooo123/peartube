// Writes to the private account: stamps each entry with its time, queues what the account cannot take yet, and sends
// the waiting rows later. `session` gives the open account of the moment.
import b4a from 'b4a'
import { deriveAccountSlotKey, encryptAccountValue } from '../account-apply.js'
import {
  entryTime,
  newestPerKey,
  replacesEntry,
  rowToSend,
  stampTime,
  withEntryTime
} from '../account-queue.js'
import { canonicalizeAccountKey, canonicalizeAccountWrite } from '../account-sync.js'
import { normalizeWatchClear, watchClearOf, watchClearTime } from '../account-watch.js'
import { createAccountFlush, readWaiting } from './account-flush.js'
import { isRevoked, readVersion } from './account-records.js'
import { applied } from './channel.js'

// How long a write waits for the account's answer before the app hears that it is queued.
const SEND_NOW_MS = 5_000

export const rejected = (reason) =>
  Object.assign(new Error(`Account write rejected: ${reason}`), {
    code: 'ACCOUNT_WRITE_REJECTED',
    reason
  })

export function createAccountWriter(
  ctx,
  { session, canFlush, open, appendOp, readMaps, syncWriterCores, watchClear }
) {
  const slotOf = (idVault, key) => deriveAccountSlotKey(idVault.accountEncryptionKey, key)

  // Seals the write into the queue; it is on disk when this returns.
  function queueWrite({ key, value, deleted, at }) {
    const sealed = ctx.identity.sealPending(
      deleted ? { type: 'del', key, ts: at } : { type: 'put', key, value }
    )
    ctx.update()
    return deleted ? { key, deleted, ...sealed } : { key, ...sealed }
  }

  // The write with the time it counts from, or null for a watch row that a clear already removed.
  function stamped({ key, value, deleted }, floor) {
    const now = Date.now()
    // A clear keeps the time the app gave it: a later time would also remove what was watched after the tap.
    if (!deleted && watchClearTime(key)) return { key, value, deleted, at: value.at }
    const clearedAt = key.startsWith('watch:') ? watchClear.get() : 0
    const made = deleted ? now : entryTime(key, { value, ts: now })
    const at = stampTime({ at: made, deleted }, Math.max(floor, clearedAt), now)
    if (!deleted && at <= clearedAt) return null
    return { key, value: at === made ? value : withEntryTime(key, value, at), deleted, at }
  }

  async function appendRow({ key, value, deleted, at }, rev) {
    const { idVault } = ctx.identity
    const op = encryptAccountValue(idVault.accountEncryptionKey, session.accountKey, {
      logicalKey: key,
      deleted,
      value,
      rev,
      ts: at
    })
    await appendOp(op)
    const slotKey = slotOf(idVault, key)
    return deleted ? { key, slotKey, rev, ts: at, deleted } : { key, value, slotKey, rev, ts: at }
  }

  // The account holds this value already, or a newer entry: nothing is written.
  const notNewer = (key) => ({ key, skipped: true, ok: true, changed: false, reason: 'newer' })

  // Sends one waiting row with the time it was made. The row may leave the queue only when the account holds it, or a
  // newer entry.
  async function replay(waiting) {
    const { bee, accountKey } = session
    const { idVault } = ctx.identity
    const { key } = waiting
    const version = () => readVersion(bee, idVault, accountKey, key, slotOf(idVault, key))
    const current = await version()
    if (session.bee !== bee || ctx.identity.idVault !== idVault)
      throw new Error('Account changed during the write')
    const row = rowToSend(waiting, current, Date.now())
    if (!row) return notNewer(key)
    const res = await appendRow(row, current.rev + 1)
    await applied(bee)
    if ((await version()).at < row.at) throw new Error('Account did not take the write')
    return res
  }

  // Asks the other devices for the newest account log, so that a waiting row meets the newest entry of its key.
  async function catchUp() {
    const { bee, store, accountKey } = session
    if (!bee || !store || session.authPeers.size === 0) return
    const end = Date.now() + SEND_NOW_MS
    const until = async (done) => {
      while (!(await done())) {
        if (Date.now() >= end || session.bee !== bee) return false
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      return true
    }
    // A log has no peer for a moment after the sign-in, and `update` does not wait for the first one. The view shows
    // a log only after its blocks arrive, which `bee.update` does not wait for either.
    const newest = async (core) => {
      await core.ready()
      if (!(await until(() => core.writable || core.peers.length > 0))) return false
      await core.update({ wait: true })
      const { key, length } = core
      if (length === 0) return false
      await bee.update()
      return until(() => bee.system.has({ key, length }))
    }
    const within = (promise) => {
      let timer
      const limit = new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), Math.max(0, end - Date.now()))
      })
      return Promise.race([promise.catch(() => false), limit]).finally(() => clearTimeout(timer))
    }
    const head = store.get({ key: b4a.from(accountKey, 'hex') })
    const found = await within(newest(head))
    await head.close().catch(() => {})
    // A device that never wrote has no other way to know what the account holds: its rows go on waiting.
    if (!found && !bee.writable) throw new Error('The account log did not arrive')
    await syncWriterCores()
    await within(Promise.all(session.writerCores.map(newest)))
    await within(bee.update())
  }

  // The account's records with the rows that still wait beside them. Every reader takes this way, so a clear counts
  // for all of them.
  async function readAccount() {
    const maps = await readMaps()
    const records = [...maps.decrypted].map(([key, rec]) => [key, rec.value])
    const waiting = readWaiting(
      ctx,
      watchClearOf(records, Date.now(), { firstSeen: watchClear.firstSeen() })
    )
    watchClear.note(waiting)
    return { ...maps, waiting }
  }

  const waitingRows = () => newestPerKey(ctx.identity.readSealedPending()).rows

  // The clear with the times of the watch rows that this device knows now. A time that a clear in the account has
  // already is left out, so clears in a row stay small.
  async function withSeen(row) {
    const { decrypted } = await readMaps()
    const seen = new Set(waitingRows().flatMap(({ value }) => value?.seen || []))
    for (const { key, at } of waitingRows()) if (key.startsWith('watch:')) seen.add(at)
    for (const [key, rec] of decrypted) if (key.startsWith('watch:')) seen.add(entryTime(key, rec))
    for (const { value } of decrypted.values()) for (const at of value?.seen || []) seen.delete(at)
    return { ...row, value: normalizeWatchClear(row.key, { seen: [...seen] }) }
  }

  // Completes the waiting clears, before other devices can add rows that this device did not know at the clear.
  async function addSeen() {
    const { idVault } = ctx.identity
    for (const row of waitingRows()) {
      if (row.deleted || !watchClearTime(row.key) || row.value.seen) continue
      const complete = await withSeen(row)
      if (ctx.identity.idVault !== idVault) return
      queueWrite(complete)
      // It holds what the earlier waiting clears held, so they need not wait any more.
      const older = ({ key }) => watchClearTime(key) > 0 && watchClearTime(key) < row.at
      const lines = waitingRows().filter(older)
      if (lines.length > 0) ctx.identity.clearSealedPending(lines.map(({ line }) => line))
    }
  }

  const { scheduleFlush, sendNow } = createAccountFlush(ctx, {
    canFlush,
    prepare: async () => {
      await addSeen()
      await catchUp()
      return (await readAccount()).waiting
    },
    put: (key, value, at, queuedAt) => replay({ key, value, deleted: false, at, queuedAt }),
    del: (key, at, queuedAt) => replay({ key, deleted: true, at, queuedAt })
  })

  async function write(logicalKey, value, deleted) {
    if (ctx.life.closing) throw new Error('Node closing')
    const asked = deleted
      ? { key: canonicalizeAccountKey(logicalKey), deleted }
      : { ...canonicalizeAccountWrite(logicalKey, value), deleted }
    const { key } = asked
    const clears = !deleted && watchClearTime(key) > 0
    const cleared = { key, skipped: true, ok: true, changed: false, reason: 'cleared' }
    // A clear that is sent again keeps what it said the first time.
    const waitsAlready = () => clears && waitingRows().some((waiting) => waiting.key === key)
    if (ctx.identity.isVaultConfigured() && ctx.identity.isVaultLocked()) {
      const row = stamped(asked, 0)
      if (!row) return cleared
      const queued = queueWrite(row)
      if (clears) watchClear.note({ rightAt: Math.max(watchClear.get(), row.at) })
      return queued
    }
    if (ctx.identity.isVaultLocked() || !ctx.identity.idVault) throw new Error('Vault is locked')
    // The write belongs to the identity that is current now, not to one that replaces it later.
    const idVault = ctx.identity.idVault
    await open()
    const { bee, accountKey } = session
    // Close, lock or a replaced identity can land during the queue wait or the version read.
    const ensureOpen = () => {
      if (ctx.life.closing) throw new Error('Node closing')
      if (ctx.identity.isVaultLocked() || !ctx.identity.idVault || !bee || session.bee !== bee)
        throw new Error('Account sync unavailable while locked or suspended')
      if (ctx.identity.idVault !== idVault) throw new Error('Account changed during the write')
    }
    ensureOpen()
    let row
    let result
    // The first write of a linked device needs another device of the account, so its row is on disk before any wait.
    const waits = !bee.writable
    if (waits) {
      if (await isRevoked(bee)) throw rejected('writer_revoked')
      ensureOpen()
      row = stamped(asked, 0)
      if (!row) return cleared
      const { pendingCount } = ctx.identity.vaultStatus()
      result = waitsAlready() ? { key, queued: true, pendingCount } : queueWrite(row)
      if (clears) await addSeen()
    }
    const current = { rev: 0, at: 0 }
    try {
      await applied(bee)
      Object.assign(current, await readVersion(bee, idVault, accountKey, key, slotOf(idVault, key)))
      ensureOpen()
    } catch (err) {
      if (waits) return result
      throw err
    }
    if (!waits) {
      row = stamped(asked, current.at)
      if (!row) return cleared
      if (!replacesEntry(row, current)) return notNewer(key)
      if (clears) {
        row = await withSeen(row)
        ensureOpen()
      }
      try {
        result = await appendRow(row, current.rev + 1)
      } catch (err) {
        if (err?.code !== 'ACCOUNT_WRITE_TIMEOUT') throw err
        result = queueWrite(row)
      }
    } else {
      // Another device's clock is ahead: the row takes the later time.
      const later = current.at >= row.at ? stamped(asked, current.at) : null
      if (later && later.at > row.at) {
        row = later
        result = queueWrite(row)
      }
      if (canFlush()) result = (await sendNow(row.key, SEND_NOW_MS)) || result
    }
    // After the clear itself is safe: a stop between the two steps leaves rows that the next read removes.
    if (clears) await readAccount().catch(() => {})
    if (clears && result.queued)
      return { ...result, pendingCount: ctx.identity.vaultStatus().pendingCount }
    return result
  }

  return {
    put: (logicalKey, value) => write(logicalKey, value, false),
    del: (logicalKey) => write(logicalKey, undefined, true),
    readAccount,
    scheduleFlush
  }
}
