import { decodeOplog } from 'autobee/lib/encoding.js'
import b4a from 'b4a'
import { decodeOp } from '../protocol.js'

// The files announced in one log that this device writes, and whether the log is whole and of the open channel.
// Null for any other core: Autobee names the channel only on the logs.
async function readOwnLog(core, primaryKey) {
  await core.ready()
  const channelKey = await core.getUserData('referrer')
  if (!channelKey) return null
  const files = []
  let whole = true
  for (let seq = 0; seq < core.length; seq++) {
    const block = await core.get(seq, { wait: false })
    if (!block) {
      whole = false
      continue
    }
    const { value } = decodeOplog(block)
    const op = value && decodeOp(value)
    if (op?.type === 'announce') files.push(op.blobs)
  }
  const here = b4a.toString(channelKey, 'hex') === primaryKey
  return { files, sure: whole && (here || files.length === 0) }
}

// The files that this device ever announced, from the logs it writes itself, one per channel it used. A title that is
// in `files` was in a channel: when no list shows it, a person deleted it or the list is not loaded yet.
// `sure` is true only when a file that is not in `files` was never announced, and belongs to the channel that is open:
// every own log is whole, and no other channel was ever open here.
export async function ownAnnounces(ctx) {
  const { store, coreStorage } = ctx.storage
  const { channel, primaryKey } = ctx.channel
  const files = new Set()
  let sure = [ctx.identity.foundedKey(), ...ctx.identity.formerFoundedKeys()].every(
    (key) => !key || key === primaryKey
  )
  const applied = await channel.system.get(channel.local.key)
  if (applied && applied.length > channel.local.length) sure = false

  const discs = []
  for await (const { discoveryKey } of coreStorage.createCoreStream()) discs.push(discoveryKey)
  for (let i = 0; i < discs.length; i += 256) {
    const batch = discs.slice(i, i + 256)
    const infos = await coreStorage.getInfos(batch, { auth: true, head: true, hints: false })
    for (let j = 0; j < batch.length; j++) {
      if (ctx.life.closing) return { files, sure: false }
      if (!infos[j]?.auth?.keyPair || !infos[j].head?.length) continue
      const core = store.get({ discoveryKey: batch[j], active: false })
      const log = await readOwnLog(core, primaryKey).finally(() => core.close().catch(() => {}))
      if (!log) continue
      for (const blobs of log.files) files.add(blobs)
      if (!log.sure) sure = false
    }
  }
  return { files, sure }
}
