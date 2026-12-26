import { logger } from '#logger'

// A locked node resolves whenChannelReady immediately without a channel. Listen for unlock too,
// and check again in case the channel was already opening when this host started.
export function onChannelReady(node, start) {
  let stopped = false
  let unsubscribe
  function cancel() {
    stopped = true
    unsubscribe?.()
  }
  function ready() {
    if (stopped || node.channel === null) return
    if (start() !== false) cancel()
  }
  function afterUnlock() {
    node
      .whenChannelReady()
      .then(ready)
      .catch((err) => logger.warn('channel startup failed:', err?.message || err))
  }
  ready()
  if (stopped || !node.whenChannelReady) return null
  unsubscribe = node.onVaultUnlock?.(afterUnlock)
  if (node.channel === null) afterUnlock()
  return cancel
}
