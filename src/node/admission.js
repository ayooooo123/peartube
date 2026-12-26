import { logger } from '#logger'

// A write by a device whose writer was revoked: apply would drop it, so the caller must not report it as written. It
// carries no `landing`, as nothing was appended; a retry writes again and succeeds once the device is linked again.
export function removedDeviceError() {
  return Object.assign(
    new Error('This device was removed from this channel, so the change was not saved.'),
    { code: 'CHANNEL_NOT_WRITABLE' }
  )
}

// A write this device cannot get admitted (not a writer, and apply refuses its claim or it has none) waits in Autobee
// until a grant arrives, which can be never. A bounded caller (src/acquire.js) gets CHANNEL_NOT_WRITABLE after `ms`
// from the call, whichever await the write is in. The write keeps waiting and may still land: the error carries it as
// `landing`, so a retry joins it instead of appending the op again. A device that is a writer by then keeps waiting.
export function boundAdmission(landing, ms, isWriter) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (isWriter()) return
      const err = new Error(
        'This device cannot add to this channel: it is not a writer, no claim of it was accepted, and no grant has arrived. Link the device to the channel again.'
      )
      logger.event('warn', 'channel', 'admission timed out', { code: 'CHANNEL_NOT_WRITABLE', ms })
      reject(Object.assign(err, { code: 'CHANNEL_NOT_WRITABLE', landing }))
    }, ms)
    timer.unref?.()
    landing.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      }
    )
  })
}
