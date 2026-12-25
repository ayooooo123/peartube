// Account keys that this device must not write. The provider settings hold API keys and logins, and a linked account
// can belong to another person. Older builds wrote them, so an account log or a queue may still hold such a record.
const isDeviceOnly = (key) =>
  typeof key === 'string' && key.trim().toLowerCase() === 'external:config'

// Every account write of the apps and the HTTP API. A device-only key is skipped, which is not a failure.
export function accountWrites({ put, del }) {
  const unlessDeviceOnly = (write) => async (key, value) =>
    isDeviceOnly(key)
      ? { key, skipped: true, ok: true, changed: false, reason: 'device_only' }
      : write(key, value)
  return { accountPut: unlessDeviceOnly(put), accountDelete: unlessDeviceOnly(del) }
}

// The sealed queue without device-only rows: no reader gets them, and a read that prunes the queue deletes them.
export function dropDeviceOnly(queue) {
  function readSealedPending(sealKeyPair, opts = {}) {
    const items = queue.readSealedPending(sealKeyPair, opts)
    const drop = items.filter(({ record }) => isDeviceOnly(record?.key))
    if (drop.length === 0) return items
    if (opts.pruneUnreadable) queue.clearSealedPending(drop.map(({ line }) => line))
    return items.filter((item) => !drop.includes(item))
  }
  return { ...queue, readSealedPending }
}
