import { decodeOplog } from 'autobee/lib/encoding.js'
import b4a from 'b4a'
import { decodeOp } from '../protocol.js'

// The channel of a log that this device writes, or null for a media file. Autobee names it on each log before it writes
// there: `referrer`, or `autobee/local` alone on the first log of a channel founded here.
async function channelOfLog(core) {
  const referrer = await core.getUserData('referrer')
  if (referrer) return referrer
  return (await core.getUserData('autobee/local')) ? core.key : null
}

function announcedIn(value) {
  const op = value && decodeOp(value)
  return op?.type === 'announce' ? op.blobs : null
}

// Adds the files announced from `start` to `end` to `files`. False when a block is missing here.
async function readAnnounces(core, start, end, files) {
  let whole = true
  for (let seq = start; seq < end; seq++) {
    const block = await core.get(seq, { wait: false })
    if (!block) {
      whole = false
      continue
    }
    const blobs = announcedIn(decodeOplog(block).value)
    if (blobs) files.add(blobs)
  }
  return whole
}

// Whether a log is whole and of the open channel, or never announced a file.
async function readOwnLog(ctx, core, own) {
  const { channel, primaryKey } = ctx.channel
  await core.ready()
  const channelKey = await channelOfLog(core)
  if (!channelKey) return true
  const files = new Set()
  const { length } = core
  const whole = await readAnnounces(core, 0, length, files)
  for (const blobs of files) own.files.add(blobs)
  if (b4a.equals(core.key, channel.local.key)) own.length = length
  if (b4a.toString(channelKey, 'hex') !== primaryKey) return whole && files.size === 0
  // The list can know more of this log than this device does.
  const listed = await channel.system.get(core.key)
  return whole
}

// The files that this device ever announced, from the logs it writes itself, one per channel it used. A title that is
// in `files` was in a channel: when no list shows it, a person deleted it or the list is not loaded yet.
// `sure` is true only when a file that is not in `files` was never announced, and belongs to the channel that is open:
// every own log is whole, and no other channel was ever open here. `writer` and `length` say how far the open log was
// read. `assertNew` is the guard of a write (src/node/channel.js `append`).
export async function ownAnnounces(ctx) {
  const { store, coreStorage } = ctx.storage
  const { channel, primaryKey } = ctx.channel
  const own = { files: new Set(), sure: true, writer: channel.local.key, length: 0 }
  own.assertNew = async (blobs) => {
    if (await neverAnnounced(channel, own, blobs)) return
    throw new Error('This file may have been announced before')
  }
  for (const key of [ctx.identity.foundedKey(), ...ctx.identity.formerFoundedKeys()]) {
    if (key && key !== primaryKey) own.sure = false
  }

  const discs = []
  for await (const { discoveryKey } of coreStorage.createCoreStream()) discs.push(discoveryKey)
  for (let i = 0; i < discs.length; i += 256) {
    const batch = discs.slice(i, i + 256)
    const infos = await coreStorage.getInfos(batch, { auth: true, head: false, hints: false })
    for (let j = 0; j < batch.length; j++) {
      if (ctx.life.closing) own.sure = false
      if (ctx.life.closing) return own
      if (!infos[j]?.auth?.keyPair) continue
      const core = store.get({ discoveryKey: batch[j], active: false })
      const sure = await readOwnLog(ctx, core, own).finally(() => core.close().catch(() => {}))
      if (!sure) own.sure = false
    }
  }
  return own
}

// Whether `blobs` was still never announced: reads what this device wrote since `own`. Only this device can announce
// the file under its own writer key, and a delete names that key, so nobody can have deleted a file that is in no own
// log.
async function neverAnnounced(channel, own, blobs) {
  for (let tries = 0; tries < 100 && !channel.closing; tries++) {
    if (!own.sure || !b4a.equals(own.writer, channel.local.key)) return false
    const { length } = channel.local
    if (!(await readAnnounces(channel.local, own.length, length, own.files))) return false
    own.length = length
    const { queue, appendLength } = channel.writers.localWriter
    // Writes on their way from the queue to the log can be read in neither for a moment.
    if (channel.local.length === length && appendLength === length + queue.length + 1) {
      return !own.files.has(blobs) && !queue.some(({ value }) => announcedIn(value) === blobs)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return false
}
