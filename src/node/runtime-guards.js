// Shared runtime coordination primitives: event-loop backoff, two-phase boot guards,
// debounced scope locks, and bounded concurrency permits.
import TaskBackoff from 'task-backoff'
import ScopeLock from 'scope-lock'
import Promaphore from 'promaphore'
import ReadyGuard from 'ready-guard'
import b4a from 'b4a'
import { HEX64 } from '../protocol.js'
import { logger } from '#logger'

export const logQuiet = (label, fallback) => (err) => {
  logger.debug(label, err?.message || err)
  return fallback
}

export const closeQuiet = (resource, label) =>
  resource?.close ? resource.close().catch(logQuiet(label)) : Promise.resolve()

export async function broadcastWakeupUpdate(ctx, { scope, bee, timeoutMs = 2_000 }) {
  for (const session of ctx.replication.getWakeupSessions(scope, bee.key, {
    discoveryKey: bee.discoveryKey
  })) {
    try {
      session.broadcastLookup()
    } catch (err) {
      logger.debug('wakeup broadcastLookup failed:', err?.message || err)
    }
  }
  await Promise.race([
    bee.update().catch(logQuiet(`${scope} bee.update failed:`)),
    new Promise((r) => setTimeout(r, timeoutMs))
  ])
}

export async function reconcileWriterCores({
  bee,
  store,
  writerCores,
  selfKey,
  onOpen = null,
  timeoutMs = 0,
  isClosing = () => false
}) {
  if (isClosing() || !bee || !store) return
  const wanted = new Set()
  const opts = { gte: b4a.from('writer/'), lt: b4a.from('writer/\xff') }
  if (timeoutMs > 0) opts.timeout = timeoutMs
  for await (const n of bee.view.createReadStream(opts)) {
    const wHex = b4a.toString(n.key).slice(7)
    if (HEX64.test(wHex) && wHex !== selfKey) wanted.add(wHex)
  }
  if (isClosing()) return
  for (const [hex, c] of [...writerCores]) {
    if (!wanted.has(hex)) {
      writerCores.delete(hex)
      await closeQuiet(c, 'writer core close failed:')
    }
  }
  for (const hex of wanted) {
    if (writerCores.has(hex) || isClosing()) continue
    const c = store.get({ key: b4a.from(hex, 'hex'), active: false })
    onOpen?.(c)
    writerCores.set(hex, c)
    await c.ready().catch(logQuiet('writer core ready failed:'))
  }
}

export function createReadyGate() {
  const gate = new ReadyGuard()
  // Observe internal promise rejection so tearing down an unopened gate never triggers
  // unhandledRejection while explicit awaiters of gate.ready() still receive the error.
  gate.promise.catch((err) => {
    logger.debug('ready-gate closed before ready:', err?.message || err)
  })
  return gate
}

const BACKOFF_IDLE_MS = 5000

// TaskBackoff samples event-loop delay on a 10 ms timer for as long as it lives, which keeps an
// otherwise idle node waking ~110 times a second. Only scan loops consult it, so build the sampler
// on first use and drop it once nothing has asked for BACKOFF_IDLE_MS.
export function createLazyBackoff({ maxDelay = 100, idleMs = BACKOFF_IDLE_MS } = {}) {
  let inner = null
  let lastUse = 0
  let waiters = 0
  let idleTimer = null
  let destroyed = false

  function release() {
    idleTimer = null
    if (!inner) return
    if (waiters > 0) {
      arm(idleMs)
      return
    }
    const idle = Date.now() - lastUse
    if (idle < idleMs) {
      arm(idleMs - idle)
      return
    }
    inner.destroy()
    inner = null
  }

  function arm(ms) {
    idleTimer = setTimeout(release, ms)
    idleTimer.unref?.()
  }

  function use() {
    lastUse = Date.now()
    if (!inner) {
      inner = new TaskBackoff({ maxDelay, ref: false })
      arm(idleMs)
    }
    return inner
  }

  return {
    backoff() {
      return !destroyed && use().backoff()
    },
    async wait() {
      if (destroyed) return
      waiters++
      try {
        await use().wait()
      } finally {
        waiters--
        lastUse = Date.now()
      }
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      clearTimeout(idleTimer)
      idleTimer = null
      inner?.destroy()
      inner = null
    },
    get active() {
      return inner !== null
    },
    get destroyed() {
      return destroyed
    }
  }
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
  const backoff = createLazyBackoff({ maxDelay })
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
