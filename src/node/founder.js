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
// A genesis core that can sign and has no writer record is repaired too: Autobee would make it the local writer.
//
// Answers with what this store knows about the base: `signsGenesis` (the base's genesis core is this store's own
// writer), `joined` (this store opened the base by key after a join) and `founding` (this device made the base, see
// `recordFounding`). A bare false cannot tell a channel this store only follows from one it never opened, and a caller
// that cannot tell them apart founds the channel the person joined, which gives that channel a second history.
// `founding` outranks `joined`: a store that joined first never gets that record.
//
// `unproven`: decides for a store that wrote in the genesis core and has neither a log of its own nor a mark.
export async function storeSignsGenesis(store, namespaces, keyHex, unproven = async () => true) {
  const key = b4a.from(keyHex, 'hex')
  if (!(await store.storage.hasCore(hypercoreCrypto.discoveryKey(key)))) {
    // Losing the bootstrap does not erase the referrer on a v0.5.0 tracker writer.
    const { joined, founding } = await ownLogs(store, namespaces, key)
    return { signsGenesis: false, joined: Boolean(joined) && !founding, founding }
  }
  const genesis = store.get({ key, active: false })
  try {
    await genesis.ready()
    const local = await genesis.getUserData('autobee/local')
    const legacy = await genesis.getUserData('autobase/local')
    const tracker = await genesis.getUserData('tracker/local')
    if (await genesis.getUserData(CREATED)) {
      return { signsGenesis: true, joined: false, founding: false }
    }
    const { joined, fresh, founding } = await ownLogs(store, namespaces, key)
    // Autobee reads its current pointer first and migrates an older Autobase pointer on open.
    const recorded = local || legacy
    const other = [recorded, legacy, tracker].find((writer) => writer && !b4a.equals(writer, key))
    const hasJoinEvidence = Boolean(joined || other) || !genesis.writable
    if ((recorded && !b4a.equals(recorded, key)) || (!recorded && !genesis.writable)) {
      // Join evidence (a referrer, a recorded non-creator local writer, or a non-signing creator core) always
      // beats an unbacked mark; only an earlier `peartube/founding` record outranks it.
      return { signsGenesis: false, joined: hasJoinEvidence && !founding, founding }
    }
    if (!local && legacy && !hasJoinEvidence) {
      return { signsGenesis: false, joined: false, founding: false }
    }
    if (founding) return { signsGenesis: true, joined: false, founding }
    // Without a record nothing here wrote the blocks of the genesis core: Autobee saves the record first.
    if (local && !hasJoinEvidence && genesis.length > 0 && (await unproven())) {
      return { signsGenesis: true, joined: false, founding }
    }
    await genesis.setUserData('autobee/local', joined || other || fresh)
    logger.event('warn', 'channel', 'own log restored', { joined: Boolean(joined) })
    return { signsGenesis: false, joined: true, founding }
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

// This store founded the base: the seed was made on this device, or the person chose "Create channel".
export const recordCreator = (bee) => bee.local.setUserData(CREATED, b4a.from([1]))

// This device made the base `keyHex`. Saved in the base's own namespace before its genesis core exists: after a kill
// between that core and CREATED, only this tells the creator from a linked device that a faulty start opened with the
// creator's key pair.
async function recordFounding(ns, keyHex) {
  const log = ns.get({ name: 'local', active: false })
  try {
    await log.ready()
    await log.setUserData(FOUNDING, b4a.from(keyHex, 'hex'))
  } finally {
    await log.close()
  }
}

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
const FOUNDING = 'peartube/founding'
const DAMAGED = 'peartube/damaged'

// `joined`: the log this store used after it opened the base by key, null when there is none or when the named log is
// the genesis core itself (channels from before the 12 words). `fresh`: the log a first open by key would use.
// `founding`: `recordFounding` ran for this base.
async function ownLogs(store, namespaces, key) {
  let joined = null
  let fresh = null
  let founding = false
  let longest = -1
  for (const name of new Set(namespaces)) {
    const ns = store.namespace(name)
    const log = ns.get({ name: 'local', active: false })
    try {
      await log.ready()
      fresh ||= log.key
      const decided = await log.getUserData(FOUNDING)
      if (decided && b4a.equals(decided, key)) founding = true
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
  return { joined, fresh, founding }
}

// The namespaces that hold a channel's own log: today's, v0.5.0's, and that of a first launch.
export const channelNamespaces = (keyHex) => [`channel:${keyHex}`, 'tracker', 'channel:primary']

// The identity's mark of a channel made here becomes `peartube/founding` only before the creator core exists and
// only when the store holds no join evidence for that channel. Join evidence always beats a mark, saved or not.
async function recordNewChannel(ctx) {
  const key = ctx.identity.newChannelKey()
  if (!key) return
  const { store } = ctx.storage
  const { joined, founding } = await storeSignsGenesis(store, channelNamespaces(key), key)
  if (joined) return ctx.identity.dropNewChannel()
  if (founding || (await holdsBlocks(store, key))) return
  if (await store.storage.hasCore(hypercoreCrypto.discoveryKey(b4a.from(key, 'hex')))) {
    return ctx.identity.dropNewChannel()
  }
  const ns = store.namespace(channelNamespaces(key)[0])
  try {
    await recordFounding(ns, key)
  } finally {
    await ns.close()
  }
}

// Before the channel opens: `createdHere` when this store created it or creates it now, and `keyPair` to open it as its
// founder, null to open it by key. A store that joined the channel must not found it, not even with no blocks: the
// join is the follower's record, and a second writer forks the channel for everyone.
export async function decideChannelFounder(ctx, keyHex, joining) {
  const { store } = ctx.storage
  await recordNewChannel(ctx)
  const opened = await storeSignsGenesis(store, channelNamespaces(keyHex), keyHex)
  const { signsGenesis: createdHere, founding } = opened
  const { idVault } = ctx.identity
  if (idVault?.channelKey !== keyHex) return { createdHere, keyPair: null }
  if (createdHere) {
    // A Create that was killed goes on, also when its words come back as a join.
    return { createdHere, keyPair: joining && !founding ? null : idVault.genesisKeyPair }
  }
  if (!founding || (await holdsBlocks(store, keyHex))) return { createdHere, keyPair: null }
  // An empty genesis core that was opened by key never learns its signer, and a locked start could not write in it.
  await store.purge(b4a.from(keyHex, 'hex'))
  return { createdHere: true, keyPair: idVault.genesisKeyPair }
}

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
// the record from the active identity. A Create killed between the save of vault.enc and of identity.json opens its
// channel by key at the next start, and still owes it the init.
export async function settleChannelFounder(ctx, channel, { primaryKey, founding }) {
  const genesis = signsGenesis(channel)
  if (founding && genesis) await recordCreator(channel)
  const ownChannel = ctx.identity.idVault?.channelKey === primaryKey
  if (genesis && (ownChannel || !ctx.identity.foundedKey())) ctx.identity.markFounded(primaryKey)
  ctx.identity.noteOpened(primaryKey)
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
