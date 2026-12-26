// Shared runtime coordination primitives: event-loop backoff, two-phase boot guards,
// debounced scope locks, and bounded concurrency permits.
import TaskBackoff from 'task-backoff'
import ScopeLock from 'scope-lock'
import Promaphore from 'promaphore'
import ReadyGuard from 'ready-guard'
import { logger } from '#logger'

export function createReadyGate() {
  const gate = new ReadyGuard()
  // Observe internal promise rejection so tearing down an unopened gate never triggers
  // unhandledRejection while explicit awaiters of gate.ready() still receive the error.
  gate.promise.catch((err) => {
    logger.debug('ready-gate closed before ready:', err?.message || err)
  })
  return gate
}

export async function yieldIfBusy(backoff) {
  if (!backoff || backoff.destroyed) return
  await backoff.wait()
}

export async function withPermits(sem, fn) {
  if (!sem) return fn()
  const acquired = await sem.wait()
  if (!acquired) return undefined
  try {
    return await fn()
  } finally {
    sem.signal()
  }
}

export function createDebouncedLock() {
  return new ScopeLock({ debounce: true })
}

export function createSyncLimiter(concurrency = 4) {
  return new Promaphore(Math.max(1, Number(concurrency) || 1))
}

export function createRuntimeGuards({ maxDelay = 100, syncConcurrency = 4 } = {}) {
  const backoff = new TaskBackoff({ maxDelay, ref: false })
  const offlineBoot = createReadyGate()
  const onlineBoot = createReadyGate()
  const syncLimiter = createSyncLimiter(syncConcurrency)
  let destroyed = false

  function destroy(err) {
    if (destroyed) return
    destroyed = true
    backoff.destroy()
    syncLimiter.destroy()
    offlineBoot.destroy(err)
    onlineBoot.destroy(err)
  }

  return {
    backoff,
    offlineBoot,
    onlineBoot,
    syncLimiter,
    destroy,
    get destroyed() {
      return destroyed
    }
  }
}
