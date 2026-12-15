// How long the acquirer's channel write waits to be admitted when this device is not a writer yet, with or without a
// claim (src/node/channel.js `append`). It is under the 60 s announce attempt, so a job shows CHANNEL_NOT_WRITABLE.
export const UNADMITTED_WAIT = { unadmittedWaitMs: 20_000 }

// A channel write (src/node/channel.js `append`) waits on Autobee and has no limit of its own. A file that is saved must
// not wait behind it at "Saving" forever: after `ms` this rejects with ANNOUNCE_TIMEOUT. The write keeps running.
export function announceWithin(write, ms) {
  let timer = null
  const limit = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const err = new Error(
        `Adding to the library took over ${Math.ceil(ms / 1000)} s. It keeps trying.`
      )
      reject(Object.assign(err, { code: 'ANNOUNCE_TIMEOUT' }))
    }, ms)
    timer.unref?.()
  })
  return Promise.race([write, limit]).finally(() => clearTimeout(timer))
}

// One channel write per key: a retry joins the write that still runs instead of appending the op a second time.
// `onLanded(key)` runs when a write lands, also after every caller stopped waiting for it.
export function joinedWrites(append, ms, onLanded) {
  const writes = new Map()
  return (key, op) => {
    let write = writes.get(key)
    if (!write) {
      write = Promise.resolve().then(() => append(op))
      writes.set(key, write)
      write
        .then(
          () => onLanded(key),
          () => {}
        )
        .finally(() => writes.delete(key))
    }
    return announceWithin(write, ms)
  }
}
