import b4a from 'b4a'
import hypercoreCrypto from 'hypercore-crypto'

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

// Names the account that a device link opened, on the local core of its namespace: another device founded it.
const LINKED = 'peartube/linked'

async function withLocalCore(ns, run) {
  const core = ns.get({ name: 'local', active: false })
  try {
    await core.ready()
    return await run(core)
  } finally {
    await core.close()
  }
}

// What the local core of `ns` tells before a base opens on it: its key, whether it has blocks, and the keys (hex or
// '') of the base that it joined and of the account that a device link opened.
export const readLocalCore = (ns) =>
  withLocalCore(ns, async (core) => {
    const keyIn = async (name) => {
      const key = await core.getUserData(name)
      return key ? b4a.toString(key, 'hex') : ''
    }
    return {
      localHex: b4a.toString(core.key, 'hex'),
      hasLocal: core.length > 0,
      refHex: await keyIn('referrer'),
      linkedHex: await keyIn(LINKED)
    }
  })

// Resolves once the mark is on disk, so that no saved link can be without it.
export const markLinked = (ns, keyHex) =>
  withLocalCore(ns, async (core) => {
    await core.setUserData(LINKED, b4a.from(keyHex, 'hex'))
    await ns.storage.db.flushWAL()
  })

// Once the channel is open: record it as founded and write its init when this store signs its genesis core.
// `founding`: opened as its founder, not by key. The active identity's genesis writer founds it, also over an
// earlier seed's channel (first launch); an older channel whose genesis key is still in the store must not take
// the record from the active identity.
export async function settleChannelFounder(ctx, channel, { primaryKey, founding }) {
  const genesis = signsGenesis(channel)
  const ownsRecord = !ctx.identity.foundedKey() || ctx.identity.idVault?.channelKey === primaryKey
  if (genesis && ownsRecord) ctx.identity.markFounded(primaryKey)
  if (ctx.identity.isDirty()) {
    try {
      ctx.identity.saveIdentity()
      // ast-grep-ignore: js-no-empty-catch -- best-effort identity persistence at startup
    } catch {}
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
