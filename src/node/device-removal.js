// Whether this device was removed from the account it holds the secret of. Pairing hands that secret
// on, so every pairing door asks here. This stops the app of a removed device; it does not stop a
// person who holds the secret or runs a changed app.
import b4a from 'b4a'
import { logger } from '#logger'
import { applied } from './channel.js'

const VIEW_READ_TIMEOUT_MS = 5_000

export const removedDeviceError = () =>
  Object.assign(
    new Error('This device was removed from the account. It cannot link other devices.'),
    { code: 'device_removed', status: 403 }
  )

const uncheckedDeviceError = (cause) =>
  Object.assign(
    new Error('Could not check that this device is still linked. Try again.', { cause }),
    { code: 'device_unchecked', status: 503 }
  )

export function createRemovalWatch(ctx) {
  const { identity } = ctx
  const { channel: bee, primaryKey, isGuest } = ctx.channel
  const listeners = new Set()
  // The owner key whose account removed this device. A switch to another account leaves it behind.
  let removedFrom = null

  // An accepted writer needs no read, so a linked device pairs offline too.
  const accepted = () => isGuest || bee.writable

  async function readRemoved() {
    const vault = identity.idVault
    if (!vault) return
    const { channelKey, ownerPublicKey } = vault
    const read = (key) => bee.view.get(b4a.from(key), { timeout: VIEW_READ_TIMEOUT_MS })
    let removed = false
    try {
      await applied(bee)
      // Not writable alone proves nothing: a device that just linked waits for its grant.
      if (!bee.writable && (await read(`revoked/${b4a.toString(bee.local.key, 'hex')}`))) {
        const owner = channelKey === primaryKey ? null : await read('meta/owner')
        removed =
          channelKey === primaryKey || (owner && b4a.toString(owner.value) === ownerPublicKey)
      }
    } catch (err) {
      throw uncheckedDeviceError(err)
    }
    removedFrom = removed ? ownerPublicKey : null
    if (!removed) return
    for (const fn of listeners) fn()
    throw removedDeviceError()
  }

  // Undefined for an accepted device. Else a promise: it rejects when the device was removed, and
  // when the channel cannot be read to tell.
  const check = () => (accepted() ? undefined : readRemoved())
  const refresh = () => {
    check()?.catch((err) => logger.event('info', 'pairing', 'removal check', { error: err }))
  }

  // For a door that hands out no secret yet: refuses a removal already known, and a read under way
  // closes the door behind it.
  function checkKnown() {
    if (accepted()) return
    if (removedFrom && identity.idVault?.ownerPublicKey === removedFrom) throw removedDeviceError()
    refresh()
  }

  bee.on('unwritable', refresh)
  const unsubUnlock = identity.onVaultUnlock(refresh)
  refresh()

  return {
    check,
    checkKnown,
    onRemoved: (fn) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    close: () => {
      bee.off('unwritable', refresh)
      unsubUnlock()
    }
  }
}
