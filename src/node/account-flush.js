// Sends the account writes that wait in the sealed queue once the account can take them: after an unlock, at the
// start, and when the first other device of the account connects.
import { join } from 'node:path'
import { logger } from '#logger'
import { planWaiting } from '../account-queue.js'
import { normalizeTsMs } from '../account-sync.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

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

// The newest "Clear history" time this device knows, kept on disk so that it also counts while the vault is locked.
export function createWatchClear(ctx) {
  const file = join(ctx.opts.storage, 'watch-cleared.json')
  const owner = () =>
    ctx.identity.idVault?.sealPublicKey || ctx.identity.vaultMetadata?.()?.sealPublicKey || ''
  let saved = null
  function load() {
    try {
      return readJsonState(file, { onMissing: () => ({}) }) || {}
    } catch (err) {
      // The damaged file is set aside, and a new one may take its place.
      logger.warn('reading the last history clear failed:', err?.code || 'unknown')
      clearStateFileBlock(file)
      return {}
    }
  }
  function get() {
    saved ??= load()
    return saved.owner === owner() ? normalizeTsMs(saved.at, 0) : 0
  }
  function firstSeen() {
    get()
    return (saved.owner === owner() && saved.firstSeen) || {}
  }
  // The file holds no time of a watched row, because it is not sealed.
  function note({ rightAt, firstSeen: seen = firstSeen() }) {
    if (rightAt === get() && JSON.stringify(seen) === JSON.stringify(firstSeen())) return
    saved = { owner: owner(), at: rightAt, firstSeen: seen }
    try {
      writeJsonState(file, saved, { mode: 0o600 })
    } catch (err) {
      logger.warn('saving the last history clear failed:', err?.code || 'unknown')
    }
  }
  return { get, firstSeen, note }
}

// The rows that still wait. Watch rows that a clear removes leave the file here, before any row is sent.
export function readWaiting(ctx, accountClear) {
  const { gone, ...waiting } = planWaiting(
    ctx.identity.readSealedPending(),
    accountClear,
    Date.now()
  )
  if (gone.length > 0) {
    ctx.identity.clearSealedPending(gone)
    ctx.update()
  }
  return waiting
}

const stopsFlush = (err) =>
  err?.code === 'ACCOUNT_WRITE_TIMEOUT' || err?.reason === 'writer_revoked'

// `prepare` brings the account up to date and gives the rows that still wait.
export function createAccountFlush(
  ctx,
  { canFlush, put, del, prepare = async () => readWaiting(ctx) }
) {
  let flushing = null
  let flushAgain = false
  const sentListeners = new Set()
  // The queue can keep lines that only another identity can open. After a read finds nothing for this identity,
  // later flushes skip the read until the identity changes or the queue changes in any way.
  let idle = null
  const revision = () => ctx.identity.sealedPendingRevision?.()

  // `owner` is the account whose seal key read `pending`: a replaced identity stops the flush, so the next record
  // does not go to the new account.
  async function flushRows(rows, owner) {
    const sent = []
    for (const { key, value, deleted, at, queuedAt, line } of rows) {
      if (!canFlush() || ctx.identity.idVault?.accountKey !== owner) break
      try {
        const res = deleted ? await del(key, at, queuedAt) : await put(key, value, at, queuedAt)
        sent.push(line)
        for (const fn of sentListeners) fn(key, res)
      } catch (err) {
        // The row stays, once and in its place. No later row can pass what stopped this one.
        if (!canFlush() || stopsFlush(err)) break
      }
    }
    if (sent.length > 0) {
      ctx.identity.clearSealedPending(sent)
      ctx.update()
    }
    return sent.length > 0
  }

  // The account's answer for the waiting row of `key`, or null when it has none within `ms`.
  function sendNow(key, ms) {
    return new Promise((resolve) => {
      const done = (res) => {
        clearTimeout(timer)
        sentListeners.delete(listener)
        resolve(res)
      }
      const listener = (sentKey, res) => sentKey === key && done(res)
      const timer = setTimeout(() => done(null), ms)
      sentListeners.add(listener)
      void scheduleFlush()
    })
  }

  function scheduleFlush() {
    if (!canFlush()) return Promise.resolve()
    if (flushing) {
      flushAgain = true
      return flushing
    }
    flushing = (async () => {
      let progress = true
      let seen
      do {
        flushAgain = false
        if (!canFlush()) break
        const owner = ctx.identity.idVault?.accountKey
        if (idle && idle.owner === owner && idle.revision === revision()) break
        const { rows } = await prepare()
        seen = revision()
        idle = rows.length === 0 ? { owner, revision: seen } : null
        progress = await flushRows(rows, owner)
      } while (flushAgain && (progress || revision() !== seen) && canFlush())
    })()
      .catch((err) => {
        logger.debug('sending the waiting account writes failed:', err?.message || err)
      })
      .finally(() => {
        flushing = null
      })
    return flushing
  }

  return { scheduleFlush, sendNow }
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
