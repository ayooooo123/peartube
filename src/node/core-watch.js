import b4a from 'b4a'
import { logger } from '#logger'

// Weakly observes every Corestore core for fork/truncation/repair/verification anomalies without pinning cores.
export function attachCoreAnomalyWatch(ctx) {
  const store = ctx.storage?.store
  if (typeof store?.watch !== 'function') return () => {}

  const monitors = new Map() // discoveryKey/key hex -> weak monitor session

  const onCore = (raw) => {
    if (ctx.life?.closing || !raw) return
    const key = raw.key || null
    const discoveryKey = raw.discoveryKey || null
    if (!key && !discoveryKey) return
    const id = discoveryKey ? b4a.toString(discoveryKey, 'hex') : b4a.toString(key, 'hex')
    if (monitors.has(id)) return

    const opts = key
      ? { key, discoveryKey: discoveryKey || undefined, weak: true, active: false }
      : { discoveryKey, weak: true, active: false }
    let session = null
    try {
      session = store.get(opts)
    } catch (err) {
      logger.debug('core-watch get failed:', id.slice(0, 12), err?.message || err)
      return
    }
    monitors.set(id, session)
    const tag = id.slice(0, 12)
    session.on('conflict', (len, fork) => logger.warn('hypercore conflict:', tag, { len, fork }))
    session.on('truncate', (to, fork) => logger.warn('hypercore truncate:', tag, { to, fork }))
    session.on('repairing', () => logger.warn('hypercore repairing:', tag))
    session.on('repair-failed', () => logger.warn('hypercore repair-failed:', tag))
    session.on('repaired', () => logger.warn('hypercore repaired:', tag))
    session.on('verification-error', (err) => {
      logger.warn('hypercore verification-error:', tag, err?.message || err)
    })
    session.on('invalid-request', (err) => {
      logger.warn('hypercore invalid-request:', tag, err?.message || err)
    })
    session.once('close', () => monitors.delete(id))
    session.ready().catch((err) => {
      monitors.delete(id)
      if (!ctx.life?.closing && err?.code !== 'STORAGE_EMPTY') {
        logger.debug('core-watch monitor ready failed:', tag, err?.message || err)
      }
    })
  }

  store.watch(onCore)

  return function unwatch() {
    store.unwatch?.(onCore)
    for (const session of [...monitors.values()]) {
      session.close().catch((err) => {
        logger.debug('core-watch monitor close failed:', err?.message || err)
      })
    }
    monitors.clear()
  }
}
