import { logger } from '#logger'

async function runCloseStep(errors, label, fn) {
  try {
    await fn()
  } catch (err) {
    errors.push(err)
    try {
      logger.warn(`node close step failed (${label}):`, err?.message || err)
    } catch {
      logger.warn(`node close step failed (${label}): (unreadable error)`)
    }
  }
}

// Serializes suspend, resume, and close through one queue so close() never races an in-flight suspend()
// and a resume() never overtakes an in-flight suspend().
export function createLifecycle(ctx) {
  let turn = Promise.resolve()
  const inOrder = (work) => {
    const done = turn.then(work)
    turn = done.catch(() => {})
    return done
  }

  // Parks RocksDB + CORESTORE flock BEFORE suspending network sockets so OS background kill deadlines
  // never catch an open WAL/flock. Unlocked vault keys stay in RAM across brief suspend/resume cycles;
  // close() and explicit lockVault() zeroize them.
  const suspend = () =>
    inOrder(async () => {
      if (ctx.life.closing || ctx.life.suspended) return
      ctx.life.suspended = true
      ctx.net.flushDhtCache?.()
      await ctx.localDb?.suspend?.()
      // A failed WAL sync is logged, not fatal: parking RocksDB and the flock before the OS deadline matters more.
      await ctx.storage.flushWal?.().catch((err) => {
        logger.warn('storage WAL sync before suspend failed:', err?.message || err)
      })
      try {
        await ctx.storage.store.suspend()
      } catch (err) {
        // A partial suspend (RocksDB parked, flock release failed) is rolled back. If the rollback fails, the store
        // stays marked suspended so the next resume() reopens it.
        try {
          await ctx.storage.store.resume()
          ctx.localDb?.resume?.()
          ctx.life.suspended = false
        } catch (rollbackErr) {
          logger.warn('store suspend rollback failed:', rollbackErr?.message || rollbackErr)
        }
        throw err
      }
      ctx.search.suspend()
      ctx.magnetIndex.suspend()
      await ctx.account.suspend()
      await ctx.blobs.suspend?.()
      const { swarm } = ctx.net
      await swarm.suspend()
      // Hyperswarm ends its suspend with an empty queue, but the peers of the old one stay marked as queued. It would
      // never dial or forget them again. A private swarm has no `peers`.
      for (const info of swarm.peers?.values() ?? []) info.queued = false
    })

  const resume = () =>
    inOrder(async () => {
      if (ctx.life.closing || !ctx.life.suspended) return
      await ctx.storage.store.resume()
      ctx.localDb?.resume?.()
      ctx.blobs.resume?.()
      ctx.net.endSearches?.()
      await ctx.net.swarm.resume()
      ctx.life.suspended = false
      await ctx.account.resume()
    })

  let closingPromise = null
  function close() {
    if (closingPromise) return closingPromise
    ctx.life.closing = true
    ctx.identity.lockVault()
    closingPromise = inOrder(async () => {
      const errors = []
      await runCloseStep(errors, 'search', () => ctx.search.close())
      await runCloseStep(errors, 'magnetIndex', () => ctx.magnetIndex.close())
      await runCloseStep(errors, 'coreWatch', () => ctx.coreWatch?.())
      await runCloseStep(errors, 'guards', () => ctx.guards?.destroy?.())
      if (ctx.life.suspended) {
        await runCloseStep(errors, 'store.resume', () => ctx.storage.store.resume())
        ctx.life.suspended = false
      }
      await runCloseStep(errors, 'dhtCache', () => ctx.net.flushDhtCache?.())
      await runCloseStep(errors, 'net', () => ctx.net.close())
      await runCloseStep(errors, 'replication', () => ctx.replication.destroy())
      await runCloseStep(errors, 'blobs', () => ctx.blobs.close())
      await runCloseStep(errors, 'meta', () => ctx.meta.close())
      await runCloseStep(errors, 'pairing', () => ctx.pairing.close())
      await runCloseStep(errors, 'account', () => ctx.account.close())
      await runCloseStep(errors, 'sources', () => ctx.sources.close())
      await runCloseStep(errors, 'channel', () => ctx.channel.close())
      await runCloseStep(errors, 'localDb', () => ctx.localDb?.close?.())
      // Only flush WAL and close Corestore when every corestore-holding subsystem closed cleanly;
      // closing the store underneath a failed child handle masks unclean relay exits.
      if (errors.length === 0) {
        await runCloseStep(errors, 'flushWal', () => ctx.storage.flushWal?.())
        await runCloseStep(errors, 'store', () => ctx.storage.store.close())
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length > 1) throw new AggregateError(errors, 'Multiple errors during node close')
    })
    return closingPromise
  }

  return { suspend, resume, close }
}
