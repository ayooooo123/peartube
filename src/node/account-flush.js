// Drains sealed-pending offline account writes once the vault unlocks and the Account Autobee is writable.
import { logger } from '#logger'
import { canonicalizeAccountKey, canonicalizeAccountWrite } from '../account-sync.js'

export const WORKLET_ACCOUNT_STORAGE_OPTS = {
  writeBufferSize: 4 * 1024 * 1024,
  maxOpenFiles: 16,
  maxBackgroundJobs: 2,
  maxFileOpeningThreads: 2,
  blockCache: false,
  tableCacheIndexAndFilterBlocks: false,
  topLevelIndexPinningTier: 0,
  partitionPinningTier: 0,
  unpartitionedPinningTier: 0,
  optimizeFiltersForMemory: true,
  treeCache: { maxSize: 128 }
}

// The account write a queued record asks for, or null for a record type the flush ignores. Throws when the
// write is one the account refuses (an unknown key or an invalid value): it can never succeed on a retry.
function queuedOp(rec, item) {
  if (rec.type === 'put' && typeof rec.key === 'string') {
    canonicalizeAccountWrite(rec.key, rec.value)
    return { key: rec.key, value: rec.value }
  }
  if (rec.type === 'del' && typeof rec.key === 'string') {
    canonicalizeAccountKey(rec.key)
    return { key: rec.key, del: true }
  }
  const entryKey = rec.entryKey || rec.key || rec.id
  if ((rec.type === 'watchProgress' || rec.type === 'history') && typeof entryKey === 'string') {
    const op = {
      key: `watch:${entryKey}`,
      value: {
        key: entryKey,
        id: rec.id || entryKey,
        positionMs: Number(rec.positionMs ?? rec.posMs) || 0,
        durationMs: Number(rec.durationMs) || 0,
        updatedAt: Number(rec.updatedAt || item.ts) || Date.now()
      }
    }
    canonicalizeAccountWrite(op.key, op.value)
    return op
  }
  return null
}

export function createAccountFlush(ctx, { canFlush, put, del }) {
  let flushing = null
  let flushAgain = false
  // The queue can keep lines that only another identity can open. After a read finds nothing for this identity,
  // later flushes skip the read until the identity changes or the queue changes in any way.
  let idle = null
  const revision = () => ctx.identity.sealedPendingRevision?.()

  // `owner` is the account whose seal key read `pending`: a replaced identity stops the flush, so the next record
  // does not go to the new account.
  async function flushPending(pending, clearSealedPending, owner) {
    if (!Array.isArray(pending) || pending.length === 0 || !canFlush()) return
    const consumed = []
    for (const item of pending) {
      if (!canFlush() || ctx.identity.idVault?.accountKey !== owner) break
      const rec = item?.record
      if (!rec || typeof rec !== 'object') {
        if (item?.line) consumed.push(item.line)
        continue
      }
      let op
      try {
        op = queuedOp(rec, item)
      } catch (err) {
        logger.warn('account flush dropped a queued write the account refuses:', err.message)
        if (item?.line) consumed.push(item.line)
        continue
      }
      try {
        if (op?.del) await del(op.key)
        else if (op) await put(op.key, op.value)
        if (item?.line) consumed.push(item.line)
      } catch (err) {
        if (!canFlush()) break
        if (err) continue
      }
    }
    if (consumed.length > 0 && typeof clearSealedPending === 'function') {
      clearSealedPending(consumed)
      ctx.update()
    }
  }

  function scheduleFlush() {
    if (!canFlush()) return Promise.resolve()
    if (flushing) {
      flushAgain = true
      return flushing
    }
    flushing = (async () => {
      do {
        flushAgain = false
        if (!canFlush()) break
        const owner = ctx.identity.idVault?.accountKey
        if (idle && idle.owner === owner && idle.revision === revision()) break
        const pending = ctx.identity.readSealedPending()
        idle = pending.length === 0 ? { owner, revision: revision() } : null
        await flushPending(pending, ctx.identity.clearSealedPending, owner)
      } while (flushAgain && canFlush())
    })()
      .catch(() => {})
      .finally(() => {
        flushing = null
      })
    return flushing
  }

  return { scheduleFlush }
}

export function announceAccountWakeup(accountWakeup, accountBee) {
  if (!accountWakeup || !accountBee) return
  const hint = [{ key: accountBee.local.key, length: accountBee.local.length }]
  for (const session of accountWakeup.getSessions(accountBee.key, {
    discoveryKey: accountBee.discoveryKey
  })) {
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
