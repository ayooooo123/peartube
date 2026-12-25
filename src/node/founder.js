import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { logger } from '#logger'

// True when this store signs the base's genesis core: the signer is the local writer. A Create retried after a
// failed one reopens a bootstrap first opened by key without the signer, and that bootstrap session stays read-only.
export const signsGenesis = (bee) => bee.local.writable && b4a.equals(bee.local.key, bee.key)

// True when this store already opened the base `keyHex` in `ns` as its genesis writer: Autobee then records the
// genesis core as its own local writer. A store that joined records its own writer core there, so it never signs
// the genesis core. Probing a missing core must not create it: a core created by key never learns its signer.
export async function storeSignsGenesis(ns, keyHex) {
  const key = b4a.from(keyHex, 'hex')
  if (!(await ns.storage.hasCore(hypercoreCrypto.discoveryKey(key)))) return false
  const core = ns.get({ key, active: false })
  try {
    await core.ready()
    const local = await core.getUserData('autobee/local')
    return Boolean(local && b4a.equals(local, core.key))
  } finally {
    await core.close()
  }
}

// Once the channel is open: record it as founded and write its init when this store signs its genesis core.
// `founding`: opened as its founder, not by key. The active identity's genesis writer founds it, also over an
// earlier seed's channel (first launch); an older channel whose genesis key is still in the store must not take
// the record from the active identity. A Create killed between the save of vault.enc and of identity.json opens its
// channel by key at the next start, and still owes it the init.
export async function settleChannelFounder(ctx, channel, { primaryKey, founding }) {
  const genesis = signsGenesis(channel)
  const ownChannel = ctx.identity.idVault?.channelKey === primaryKey
  if (genesis && (ownChannel || !ctx.identity.foundedKey())) ctx.identity.markFounded(primaryKey)
  if (ctx.identity.isDirty()) {
    try {
      ctx.identity.saveIdentity()
    } catch (err) {
      // Best effort for the founder record, never for the words of this start: the app drops them once it answers.
      if (ctx.identity.wordsUnsaved()) throw err
      logger.warn('identity not saved at startup:', err?.message || err)
    }
  }
  if (genesis && (founding || ownChannel) && channel.local.length === 0) {
    await channel.append(
      b4a.from(
        JSON.stringify({
          type: 'init',
          owner: ctx.identity.idVault?.ownerPublicKey || undefined,
          epoch: 1
        })
      )
    )
    await channel.updated()
  }
}
