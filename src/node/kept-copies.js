import { decodeOplog } from 'autobee/lib/encoding.js'
import b4a from 'b4a'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { HEX64, decodeOp } from '../protocol.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

export const KEPT_UNKNOWN =
  'PearTube cannot read its list of saved files, so it deleted nothing. Try again in a minute.'

const isKeptList = (list) =>
  Array.isArray(list) && list.every((hex) => typeof hex === 'string' && HEX64.test(hex))

// Applies the entries that this device wrote to one channel log. Returns false when a block is missing: a hole
// means the log no longer names every copy it once did, so what it lists is not the whole answer.
async function readOwnLog(core, listed, removed) {
  const writer = b4a.toString(core.key, 'hex')
  for (let seq = 0; seq < core.length; seq++) {
    const block = await core.get(seq, { wait: false })
    if (!block) return false
    const value = decodeOplog(block).value
    const op = value && decodeOp(value)
    if (op?.type === 'remove') removed.add(op.key)
    if (op?.type !== 'announce') continue
    const key = `${op.id}/${writer}/${op.blobs}:${op.blob.blockOffset}`
    removed.delete(key)
    listed.set(key, op.blobs)
  }
  return true
}

// Blocks of a channel log hold one small JSON entry each. A core with larger ones is media and is not searched.
const LOG_MAX_AVG_BLOCK = 64 * 1024

// True when a core without a channel name holds entries of a channel log: a log that lost its name. What it lists is
// never used, because nothing says which channel it belongs to. A media file or a view does not decode as entries.
async function isUnnamedLog(core) {
  if (core.byteLength / core.length > LOG_MAX_AVG_BLOCK) return false
  for (let seq = 0; seq < core.length; seq++) {
    const block = await core.get(seq, { wait: false })
    if (!block) continue
    let value
    try {
      value = decodeOplog(block).value
    } catch {
      return false
    }
    if (value && decodeOp(value)) return true
  }
  return false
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
  let complete = true
  for (let i = 0; i < discs.length; i += 256) {
    const batch = discs.slice(i, i + 256)
    const infos = await coreStorage.getInfos(batch, { auth: true, head: true, hints: false })
    for (let j = 0; j < batch.length; j++) {
      // The store was not read to the end, so nothing about it is provable.
      if (ctx.life.closing) return { copies: [], complete: false }
      if (!infos[j]?.auth?.keyPair || !infos[j].head?.length) continue
      const core = store.get({ discoveryKey: batch[j], active: false })
      try {
        await core.ready()
        // Autobee names the channel on each log this device writes; a media file and a view have no such name. What
        // a core without that name lists is never used: an unrelated core could inject a remove and authorise the
        // very delete this guard exists to prevent. A log that lost its name leaves the answer incomplete.
        if (await core.getUserData('referrer')) {
          complete = (await readOwnLog(core, listed, removed)) && complete
        } else if (await isUnnamedLog(core)) {
          complete = false
        }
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

  // The backup, one change behind, is read whenever the primary did not name anything: missing, unreadable or empty.
  // An empty primary beside a backup that names a copy, or that cannot be read, is a contradiction and not an empty
  // answer.
  const primary = load(file)
  const primaryNames = primary === 'read' && kept.size > 0
  const second = primaryNames ? null : load(backup)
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
    // both known answers: only an unknown one holds cleanup off. A channel log cut short looks exactly like one that
    // was never used, so the logs cannot stand in for this on their own.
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
