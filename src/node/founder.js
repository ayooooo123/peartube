import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'
import { logger } from '#logger'

// True when this store signs the base's genesis core: the signer is the local writer. A Create retried after a
// failed one reopens a bootstrap first opened by key without the signer, and that bootstrap session stays read-only.
export const signsGenesis = (bee) => bee.local.writable && b4a.equals(bee.local.key, bee.key)

// True when this store already opened the base `keyHex` in `ns` as its genesis writer: Autobee then records the
// genesis core as its own local writer. A store that joined records its own writer core there, so it never signs
// the genesis core. Probing a missing core must not create it: a core created by key never learns its signer.
//
// The words and the settings never decide this. Every device of an account can derive the creator's key pair, and a
// linked device that wrote with it gave the creator's log a second history, which stops the channel for everyone.
// Opening as the creator also replaced the record of the device's own log, so such a store is repaired here: an own
// log that refers to this base outranks the record, unless this store founded the base (CREATED). When nothing is
// proven, the base opens by key with an own log: that can never fork, and it waits until the base admits it.
//
// Answers with what this store knows about the base: `signsGenesis` (the base's genesis core is this store's own
// writer) and `joined` (a log of this store opened the base by key after a join). A bare false cannot tell a channel
// this store only follows from one it never opened, and a caller that cannot tell them apart founds the channel the
// person joined, which gives that channel a second history.
//
// `unproven`: decides for a store that wrote in the genesis core and has neither a log of its own nor a mark.
export async function storeSignsGenesis(store, namespaces, keyHex, unproven = async () => true) {
  const key = b4a.from(keyHex, 'hex')
  const unopened = { signsGenesis: false, joined: false }
  if (!(await store.storage.hasCore(hypercoreCrypto.discoveryKey(key)))) return unopened
  const genesis = store.get({ key, active: false })
  try {
    await genesis.ready()
    const local = await genesis.getUserData('autobee/local')
    if (!local) return unopened
    if (!b4a.equals(local, key)) {
      // The record names a log of this store's own: it opened the base as a joined device, not as its creator.
      const { joined } = await ownLogs(store, namespaces, key)
      return { signsGenesis: false, joined: Boolean(joined) }
    }
    if (await genesis.getUserData(CREATED)) return { signsGenesis: true, joined: false }
    const { joined, fresh } = await ownLogs(store, namespaces, key)
    if (!joined && genesis.length > 0 && (await unproven()))
      return { signsGenesis: true, joined: false }
    await genesis.setUserData('autobee/local', joined || fresh)
    logger.event('warn', 'channel', 'own log restored', { joined: Boolean(joined) })
    return { signsGenesis: false, joined: Boolean(joined) }
  } finally {
    await genesis.close()
  }
}

// A log that already has blocks here was founded somewhere: founding it again would give it a second history.
export async function holdsBlocks(store, keyHex) {
  const key = b4a.from(keyHex, 'hex')
  if (!(await store.storage.hasCore(hypercoreCrypto.discoveryKey(key)))) return false
  const core = store.get({ key, active: false })
  try {
    await core.ready()
    return core.length > 0
  } finally {
    await core.close()
  }
}

// True when this store holds a writable core of the base that it does not sign: a start opened the base with the
// creator's key pair and left no record of it (a kill between the open and the record), so the core can sign but the
// store never recorded itself as the writer. Founding that again gives the creator's log a second history here, so an
// open must never take it. The store decides this; the words and the settings cannot, because every device of an
// account can derive the creator's key pair.
export async function holdsWritableBootstrap(store, keyHex) {
  const key = b4a.from(keyHex, 'hex')
  if (!(await store.storage.hasCore(hypercoreCrypto.discoveryKey(key)))) return false
  const core = store.get({ key, active: false })
  try {
    await core.ready()
    return core.writable
  } finally {
    await core.close()
  }
}

// True when this start may found the base here: the store holds no block of it and no writable core of it that it does
// not sign. The caller adds that the words are new to this folder. A store that already took the base once, with the
// creator's key pair and no record, keeps it read-only instead: the store decides, never the words or the mark.
export async function canFoundHere(store, keyHex) {
  if (await holdsBlocks(store, keyHex)) return false
  return !(await holdsWritableBootstrap(store, keyHex))
}

// This store founded the base: the seed was made on this device, or the person chose "Create channel".
export const recordCreator = (bee) => bee.local.setUserData(CREATED, b4a.from([1]))

// Hypercore closes a log for good when it meets two signed histories of it, but it does not remember that after a
// restart: the log then takes blocks again that no other device accepts. So the store remembers it, beside the log.
// Resolves to true when the log is already known to be damaged. The async `onDamage` gets a function that saves the
// mark: call it later, not at once, because Hypercore closes every open session of the log right after the event.
export async function watchDamage(store, keyHex, onDamage) {
  const key = b4a.from(keyHex, 'hex')
  const core = store.get({ key, active: false, weak: true })
  await core.ready()
  core.once('conflict', () => {
    logger.event('error', 'account', 'log damaged', { key: keyHex })
    onDamage(async () => {
      const damaged = store.get({ key, active: false })
      try {
        await damaged.setUserData(DAMAGED, b4a.from([1]))
      } finally {
        await damaged.close()
      }
    }).catch((err) => logger.warn('damaged log not closed cleanly:', err?.message || err))
  })
  return Boolean(await core.getUserData(DAMAGED))
}

const CREATED = 'peartube/created'
const DAMAGED = 'peartube/damaged'

// `joined`: the log this store used after it opened the base by key, null when there is none or when the named log is
// the genesis core itself (channels from before the 12 words). `fresh`: the log a first open by key would use.
async function ownLogs(store, namespaces, key) {
  let joined = null
  let fresh = null
  let longest = -1
  for (const name of new Set(namespaces)) {
    const ns = store.namespace(name)
    const log = ns.get({ name: 'local', active: false })
    try {
      await log.ready()
      fresh ||= log.key
      const referrer = await log.getUserData('referrer')
      const refers = referrer && b4a.equals(referrer, key) && !b4a.equals(log.key, key)
      if (refers && log.length > longest) {
        joined = log.key
        longest = log.length
      }
    } finally {
      await log.close()
      await ns.close()
    }
  }
  return { joined, fresh }
}

// The namespaces that hold a channel's own log: today's, v0.5.0's, and that of a first launch.
export const channelNamespaces = (keyHex) => [`channel:${keyHex}`, 'tracker', 'channel:primary']

// True when this store founded the account of the active identity, or founds it now. Only the device that created the
// account's channel may found it: every linked device can derive the same key pair.
export async function foundsAccount(ctx, store, { names, hasLocal, localHex, joining }) {
  const { accountKey, channelKey } = ctx.identity.idVault
  if (hasLocal && localHex === accountKey) return true
  // Connecting to a home relay or third-party content tracker does NOT mean joining another device's personal
  // Account Autobee: the device's own channel then stays closed, and its store still says who created it.
  const createdChannel = async () =>
    ctx.channel.primaryKey === channelKey
      ? ctx.channel.createdHere
      : ctx.identity.seedIsNew() ||
        (await storeSignsGenesis(ctx.storage.store, channelNamespaces(channelKey), channelKey))
          .signsGenesis
  // A linked device could write in the creator's account log before this rule: the log alone proves nothing.
  if ((await storeSignsGenesis(store, names, accountKey, createdChannel)).signsGenesis) return true
  if (hasLocal || joining || ctx.identity.isGuest()) return false
  return (await createdChannel()) && !(await holdsBlocks(store, accountKey))
}

// Once the channel is open: record it as founded and write its init when this store signs its genesis core.
// `founding`: opened as its founder, not by key. The active identity's genesis writer founds it, also over an
// earlier seed's channel (first launch); an older channel whose genesis key is still in the store must not take
// the record from the active identity.
export async function settleChannelFounder(ctx, channel, { primaryKey, founding }) {
  const genesis = signsGenesis(channel)
  if (founding && genesis) await recordCreator(channel)
  const ownsRecord = !ctx.identity.foundedKey() || ctx.identity.idVault?.channelKey === primaryKey
  if (genesis && ownsRecord) ctx.identity.markFounded(primaryKey)
  if (ctx.identity.isDirty()) {
    try {
      ctx.identity.saveIdentity()
    } catch (err) {
      // Best effort for the founder record, never for the words of this start: the app drops them once it answers.
      if (ctx.identity.wordsUnsaved()) throw err
      logger.warn('identity not saved at startup:', err?.message || err)
    }
  }
  if (founding && genesis && channel.local.length === 0) {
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
