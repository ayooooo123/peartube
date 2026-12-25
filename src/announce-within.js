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
// A write refused for now (CHANNEL_NOT_WRITABLE with its `landing`, src/node/admission.js) still runs: until it lands
// or fails, a retry gets that refusal again at once. `onLanded(key)` runs when a write lands, also after every caller
// stopped waiting for it.
export function joinedWrites(append, ms, onLanded) {
  const writes = new Map()
  return (key, ...args) => {
    let entry = writes.get(key)
    if (!entry) {
      const attempt = Promise.resolve().then(() => append(...args))
      entry = { attempt, refused: null }
      const write = attempt.catch((err) => {
        if (!err?.landing) throw err
        entry.refused = err
        return err.landing
      })
      writes.set(key, entry)
      write
        .then(
          () => onLanded(key),
          () => {}
        )
        .finally(() => writes.delete(key))
    }
    return announceWithin(entry.refused ? Promise.reject(entry.refused) : entry.attempt, ms)
  }
}
