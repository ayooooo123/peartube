import Autobee from 'autobee'
import b4a from 'b4a'
import { makeApply, makeIsTrusted } from '../apply.js'
import { logger } from '#logger'

function trackStoreSessions(store, tracked) {
  const proxy = Object.create(store)
  proxy.session = (opts) => {
    const child = store.session(opts)
    tracked.push(child)
    return trackStoreSessions(child, tracked)
  }
  proxy.namespace = (name, opts) => {
    const child = store.namespace(name, opts)
    tracked.push(child)
    return trackStoreSessions(child, tracked)
  }
  return proxy
}

/**
 * Opens an Autobee on a dedicated scoped Corestore namespace and closes every acquired
 * child session and namespace if `bee.ready()` fails or the source is torn down before publish.
 */
export async function openSourceBee(ctx, src, k, isStillActive) {
  const scopeId = `channel:${k}`
  const trackedSessions = []
  const beeNs = ctx.storage.store.namespace(scopeId)
  trackedSessions.push(beeNs)
  let bee = null
  let wakeupAllocated = false
  let topicRegistered = false
  let published = false

  const cleanupPartial = async () => {
    if (topicRegistered && bee?.discoveryKey) {
      ctx.replication.unregisterTopic?.(bee.discoveryKey, scopeId)
      topicRegistered = false
    }
    if (bee) {
      await bee.close().catch((err) => {
        logger.debug('partial source bee close failed:', k.slice(0, 12), err?.message || err)
      })
    }
    if (wakeupAllocated) {
      ctx.replication.destroyWakeup?.(scopeId)
      wakeupAllocated = false
    }
    for (let i = trackedSessions.length - 1; i >= 0; i--) {
      await trackedSessions[i].close().catch((err) => {
        logger.debug('partial source session close failed:', k.slice(0, 12), err?.message || err)
      })
    }
  }

  try {
    const subApply = makeApply(() => b4a.toString(bee.key, 'hex'))
    const scopedBeeNs = trackStoreSessions(
      ctx.replication.scopeStore(beeNs, scopeId),
      trackedSessions
    )
    const wakeup = ctx.replication.wakeupFor(scopeId)
    wakeupAllocated = Boolean(wakeup)
    bee = new Autobee(scopedBeeNs, b4a.from(k, 'hex'), {
      apply: subApply,
      update: (view, changes) => {
        ctx.channel.mirrorLanding(changes, k)
        src.rev++
        ctx.update()
      },
      optimistic: true,
      isTrusted: makeIsTrusted(() => b4a.toString(bee.key, 'hex')),
      wakeup
    })
    await bee.ready()
    if (!isStillActive()) {
      await cleanupPartial()
      return null
    }
    ctx.replication.registerTopic(bee.discoveryKey, scopeId)
    topicRegistered = true
    published = true
    return { bee, beeNs }
  } catch (err) {
    if (!published) await cleanupPartial()
    throw err
  }
}
