// Account keys that stay on this device. The provider settings and the Soulseek login hold API keys and passwords, and
// a linked account can belong to another person. Older builds wrote them, so an account log or a queue may still hold
// such a record.
const DEVICE_ONLY = new Set(['external:config', 'soulseek:config'])
export const isDeviceOnly = (key) =>
  typeof key === 'string' && DEVICE_ONLY.has(key.trim().toLowerCase())

// The account reads and writes of the apps and the HTTP API. A device-only key reads as missing, and a write of one is
// skipped, which is not a failure.
export function accountItems({ get, put, del }) {
  const unlessDeviceOnly = (write) => async (key, value) =>
    isDeviceOnly(key)
      ? { key, skipped: true, ok: true, changed: false, reason: 'device_only' }
      : write(key, value)
  return {
    accountGet: async (key) => (isDeviceOnly(key) ? null : get(key)),
    accountPut: unlessDeviceOnly(put),
    accountDelete: unlessDeviceOnly(del)
  }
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
