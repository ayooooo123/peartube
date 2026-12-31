import b4a from 'b4a'
import { logger } from '#logger'

const POLL_MS = 500
const VIEW_READ_TIMEOUT_MS = 5_000

// Whether a title that this device publishes now lands: 'open' (it is a writer, or the title can carry a claim that
// src/apply.js accepts), 'waiting' (no grant yet, or a record cannot be read), 'locked' or 'removed'. A failed read
// proves nothing: only a read that finds no removal means "not removed". The default reads only what this device holds.
export async function publishState(ctx, read = { wait: false }) {
  const { channel } = ctx.channel
  if (channel.writable) return 'open'
  if (ctx.identity.isVaultLocked()) return 'locked'
  const get = (key) => channel.view.get(b4a.from(key), read)
  let removed = null
  let owner = null
  try {
    removed = await get(`revoked/${b4a.toString(channel.local.key, 'hex')}`)
    if (!removed) owner = await get('meta/owner')
  } catch (err) {
    logger.debug('channel record not readable yet:', err?.message || err)
  }
  // The reads take time, and the state can change during them.
  if (channel.writable) return 'open'
  if (ctx.identity.isVaultLocked()) return 'locked'
  if (removed) return 'removed'
  const { idVault } = ctx.identity
  return owner && idVault && b4a.toString(owner.value) === idVault.ownerPublicKey
    ? 'open'
    : 'waiting'
}

const notWritable = (message) => Object.assign(new Error(message), { code: 'CHANNEL_NOT_WRITABLE' })

// Resolves once this device may publish. `state` is what stopped the caller. No time limit: a grant can come much
// later. A locked vault cannot claim, and a removed device gets no grant by itself, so both reject, as a close does.
export async function untilMayPublish(ctx, state) {
  for (;;) {
    // First: a close also locks the vault.
    if (ctx.life.closing) throw new Error('Node closed before the channel admitted this device')
    if (state === 'locked') throw new Error('Vault is locked')
    if (state === 'removed') throw notWritable('This device was removed from the channel')
    if (state === 'open') return
    // Before the check, so that runs which stop again do not follow each other without a pause.
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    // Asks the peers for the records too.
    state = await publishState(ctx, { timeout: VIEW_READ_TIMEOUT_MS })
  }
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
