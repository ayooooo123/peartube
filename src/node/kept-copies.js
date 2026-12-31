import { decodeOplog } from 'autobee/lib/encoding.js'
import b4a from 'b4a'
import Hyperbee from 'hyperbee2'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { META_WIRE_VERSION } from '../meta-wire.js'
import { HEX64, decodeOp } from '../protocol.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

export const KEPT_UNKNOWN =
  'PearTube cannot read its list of saved files, so it deleted nothing. Try again in a minute.'

const isKeptList = (list) =>
  Array.isArray(list) && list.every((hex) => typeof hex === 'string' && HEX64.test(hex))

// Applies the entries that this device wrote to one channel log. Returns false when a block is missing: a hole
// means the log no longer names every copy it once did, so what it lists is not the whole answer. So does an
// announcement without a file name. Up to 0.4.42 `epoch`, `claim` and `wrappedKey` had no rules: such an announcement
// names its file although decodeOp refuses it. One without a whole key is never removed.
async function readOwnLog(core, listed, removed) {
  const writer = b4a.toString(core.key, 'hex')
  for (let seq = 0; seq < core.length; seq++) {
    const block = await core.get(seq, { wait: false })
    if (!block) return false
    const value = decodeOplog(block).value
    // A metadata entry names no film. JSON never starts with this byte.
    if (!value?.length || value[0] === META_WIRE_VERSION) continue
    const op = JSON.parse(b4a.toString(value))
    if (op?.type === 'remove' && decodeOp(value)) removed.add(op.key)
    if (op?.type !== 'announce') continue
    if (typeof op.blobs !== 'string' || !HEX64.test(op.blobs)) return false
    const offset = op.blob?.blockOffset
    const whole = typeof op.id === 'string' && Number.isSafeInteger(offset) && offset >= 0
    const key = whole ? `${op.id}/${writer}/${op.blobs}:${offset}` : op
    removed.delete(key)
    listed.set(key, op.blobs)
  }
  return true
}

const OLD_ENTRY = /^entry\/[^/]+\/([0-9a-f]{64}):\d+$/

// The library of 0.4.42 and older (`bee`). A plugin could repost another device's file into it, so its entries count
// like those of a log. The old decoder took values that today's refuses, but the key names the file too. An entry that
// names none, or a missing block, throws: the whole answer is then unknown.
async function readOldLibrary(store, key, listed) {
  const bee = new Hyperbee(store.session(), {
    key,
    writable: false,
    autoUpdate: false,
    wait: false
  })
  try {
    await bee.ready()
    const range = { gte: b4a.from('entry/'), lt: b4a.from('entry/\xff') }
    for await (const { key, value } of bee.createReadStream(range)) {
      const op = decodeOp(value)
      const named = [OLD_ENTRY.exec(b4a.toString(key))?.[1], op?.type === 'announce' && op.blobs]
      if (!named.some(Boolean)) throw new Error('An old library entry names no file')
      for (const hex of named) if (hex) listed.set({}, hex) // no remove of a log can name it
    }
  } finally {
    await bee.close()
  }
}

// Only creation metadata identifies a core that is no channel log. Block sizes and undecodable bytes prove nothing.
const NOT_A_LOG = [
  /^blobs(-[1-9]\d*)?$/, // media
  /^video:[^/]+$/,
  /^autobee\/[a-z0-9]{52}\/(view\/)?(system|view)$/, // without `view/` up to 0.4.37
  /^hiverelay-beacon-(blobs|[0-9a-f]{16})$/, // announcements for seeding relays (src/hiverelay.js)
  /^(shard-\d+-\d+|search-snap-\d+)$/ // artwork and search data (meta-shards.js, meta-helpers.js)
]
const isNoLog = (name) => typeof name === 'string' && NOT_A_LOG.some((re) => re.test(name))

// Autobee names no channel on a log that it opened without a key: the log of a guest, and the one 0.4.42 and older
// made. That this store derives the signer proves that this device wrote it.
async function signersWithoutChannel(store) {
  const signers = []
  for (const name of ['channel:guest', 'tracker']) {
    const space = store.namespace(name)
    signers.push((await space.createKeyPair('local')).publicKey)
    await space.close()
  }
  return signers
}

// The files of other devices that this device listed in a channel and did not remove. They come from the logs this
// device wrote, one per channel it ever used. Those are whole on disk, so the answer needs no peer and no vault key,
// and it also holds while the channel loads, while an account moves, and after the device was paired again.
//
// `complete` is false when any of those logs could not be read whole: a list put together from part of the evidence
// must never stand in for the whole one, or a copy only a missing part named is treated as unreferenced.
export async function listedByThisDevice(ctx) {
  const { store, coreStorage } = ctx.storage
  const discs = []
  for await (const { discoveryKey } of coreStorage.createCoreStream()) discs.push(discoveryKey)
  const listed = new Map() // entry -> blobsHex
  const removed = new Set()
  const signers = await signersWithoutChannel(store)
  let complete = true
  for (let i = 0; i < discs.length; i += 256) {
    const batch = discs.slice(i, i + 256)
    const infos = await coreStorage.getInfos(batch, { auth: true, head: true, hints: false })
    for (let j = 0; j < batch.length; j++) {
      // The store was not read to the end, so nothing about it is provable.
      if (ctx.life.closing) return { copies: [], complete: false }
      const info = infos[j]
      if (!info?.auth) return { copies: [], complete: false }
      if (!info.auth.keyPair || isNoLog(info.core?.alias?.name)) continue
      if (info.head?.fork > 0) return { copies: [], complete: false }
      if (!info.head?.length) continue
      const core = store.get({ discoveryKey: batch[j], active: false })
      try {
        await core.ready()
        if (info.core?.alias?.name === 'bee') {
          await readOldLibrary(store, core.key, listed)
          continue
        }
        // Autobee names the channel on each log this device writes; a media file and a view have no such name. What
        // a core without that name lists is never used: an unrelated core could inject a remove and authorise the
        // very delete this guard exists to prevent. A log that lost its name leaves the answer incomplete.
        const own =
          (await core.getUserData('referrer')) ||
          signers.some((signer) => b4a.equals(signer, info.auth.keyPair.publicKey))
        complete = Boolean(own) && (await readOwnLog(core, listed, removed)) && complete
      } finally {
        // A close that failed may not have flushed what this core wrote, so nothing about it is provable.
        await core.close().catch(() => {
          complete = false
        })
      }
    }
  }
  const copies = new Set()
  for (const [key, hex] of listed) if (!removed.has(key)) copies.add(hex)
  for (const hex of copies) {
    const core = store.get({ key: b4a.from(hex, 'hex'), active: false })
    try {
      await core.ready()
      if (core.writable) copies.delete(hex)
    } finally {
      // A copy whose core could not be closed is a copy whose ownership was not proved, so it is kept.
      await core.close().catch(() => {
        copies.add(hex)
      })
    }
  }
  return { copies: [...copies], complete }
}

// The files this device saved from other devices (kept-copies.json): cache cleanup must never delete them. The list
// has three states and they are never collapsed into two: a valid ledger names copies, a valid EMPTY ledger with no
// contradictory backup names none, and anything else is `lost` (unknown) - any cached file may then be a saved one,
// so nothing is deleted until `settle` has put the list together again from other evidence.
export function createKeptCopies(storage, { write = writeJsonState, freshLocked = false } = {}) {
  const file = join(storage, 'kept-copies.json')
  const backup = `${file}.bak`
  const kept = new Set()

  // Resolves to 'read', 'missing' or 'unreadable'.
  function load(path) {
    try {
      const list = readJsonState(path, { onMissing: null, validate: isKeptList })
      for (const hex of list || []) kept.add(hex)
      return list ? 'read' : 'missing'
    } catch (err) {
      logger.warn('blobs kept-copies load failed:', err?.message || err)
      // Only a damaged file that is safely set aside may be replaced.
      if (err?.code === 'STATE_FILE_CORRUPT' && err.quarantinePath) {
        salvage(err.quarantinePath)
        clearStateFileBlock(path)
      }
      return 'unreadable'
    }
  }

  // A list that was cut short still names the copies before the cut.
  function salvage(path) {
    try {
      for (const [, hex] of readFileSync(path, 'utf8').matchAll(/"([0-9a-f]{64})"/g)) kept.add(hex)
    } catch (err) {
      logger.warn('blobs kept-copies salvage failed:', err?.message || err)
    }
  }

  const save = (path, list) => write(path, [...list], { mode: 0o600, spaces: 0 })

  // A save during a primary read failure can exist only in the backup.
  const primary = load(file)
  const primaryNames = primary === 'read' && kept.size > 0
  const second = load(backup)
  const named = kept.size > 0
  const readsEmpty = primary === 'read' && !named && second !== 'unreadable'
  const fresh = freshLocked && primary === 'missing' && second === 'missing'
  // The backup protects the copies it names, but it never settles the ledger: it is one change behind the file, so a
  // missing or unreadable primary beside a good backup is still unknown, and only the primary itself or the locked
  // proof can say what is kept.
  // A store this start proved empty under the store's own lock, with no ledger and no backup, holds nothing. That
  // is a KNOWN empty rather than an unknown one, and writing it makes the answer stable for the next start.
  if (fresh) {
    try {
      save(file, [])
    } catch (err) {
      logger.warn('blobs kept-copies empty write failed:', err?.message || err)
    }
  }
  // A ledger that names copies is the answer. An empty one is checked against this device's own logs first: a log may
  // still name a copy that the ledger dropped. Everything else is unknown until the rebuild settles it.
  let lost = !primaryNames && !fresh

  function saveList(list) {
    try {
      save(file, list)
    } catch (err) {
      // The list in memory is whole, so the next save may try again. A lost list never replaces an unreadable file.
      if (!lost) clearStateFileBlock(file)
      throw err
    }
    try {
      save(backup, list)
    } catch (err) {
      logger.warn('blobs kept-copies backup failed:', err?.message || err)
    }
  }

  return {
    has: (hex) => kept.has(hex),
    [Symbol.iterator]: () => kept.values(),
    // True only while the list is unknown. A valid empty ledger, and a store proved empty under its own lock, are
    // both known answers: only an unknown one holds cleanup off.
    isLost: () => lost,
    // True when the list on disk was read as empty and nothing contradicts it.
    readsEmpty: () => readsEmpty,
    // Persist first, then change memory: a failed write leaves both as they were. While the list is lost only the
    // backup is written, because the file itself would read as complete.
    set(hex, on) {
      if (on === kept.has(hex)) return
      const next = new Set(kept)
      if (on) next.add(hex)
      else next.delete(hex)
      if (lost) save(backup, next)
      else saveList(next)
      if (on) kept.add(hex)
      else kept.delete(hex)
    },
    // `found` names every copy, so it counts at once. A full disk that refuses the file must not keep cleanup off;
    // the next start puts the list together again.
    settle(found) {
      for (const hex of found) kept.add(hex)
      lost = false
      try {
        saveList(kept)
      } catch (err) {
        logger.warn('blobs kept-copies save failed:', err?.message || err)
      }
    }
  }
}
