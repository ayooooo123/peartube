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

// Applies the entries that this device wrote to one channel log. An `unnamed` core counts as a log only if it starts
// with a channel entry. Another one may be a log that cannot be read, so the list cannot be known.
async function readOwnLog(core, listed, removed, { unnamed = false } = {}) {
  const writer = b4a.toString(core.key, 'hex')
  for (let seq = 0; seq < core.length; seq++) {
    // A missing block came from another device with this key: this one keeps all that it writes.
    const block = await core.get(seq, { wait: false })
    const value = block && decodeOplog(block).value
    const op = value && decodeOp(value)
    if (unnamed && seq === 0 && !op) throw new Error(`Core ${writer} may be a channel log`)
    if (op?.type === 'remove') removed.add(op.key)
    if (op?.type !== 'announce') continue
    const key = `${op.id}/${writer}/${op.blobs}:${op.blob.blockOffset}`
    removed.delete(key)
    listed.set(key, op.blobs)
  }
}

// The files of other devices that this device listed in a channel and did not remove. They come from the logs this
// device wrote, one per channel it ever used. Those are whole on disk, so the answer needs no peer and no vault key,
// and it also holds while the channel loads, while an account moves, and after the device was paired again.
export async function listedByThisDevice(ctx) {
  const { store, coreStorage } = ctx.storage
  const discs = []
  for await (const { discoveryKey } of coreStorage.createCoreStream()) discs.push(discoveryKey)
  // The store records the name each core was made with. Media, views and the old Hyperbee have their own names. A log
  // has the name `local`, or none when it was made from a key.
  const otherCores = new Set()
  for await (const { alias, discoveryKey } of coreStorage.createAliasStream(null)) {
    if (alias.name !== 'local') otherCores.add(b4a.toString(discoveryKey, 'hex'))
  }
  const listed = new Map() // entry -> blobsHex
  const removed = new Set()
  for (let i = 0; i < discs.length; i += 256) {
    const batch = discs.slice(i, i + 256)
    const infos = await coreStorage.getInfos(batch, { auth: true, head: true, hints: false })
    for (let j = 0; j < batch.length; j++) {
      if (ctx.life.closing) return []
      if (!infos[j]?.auth?.keyPair || !infos[j].head?.length) continue
      const core = store.get({ discoveryKey: batch[j], active: false })
      try {
        await core.ready()
        // Autobee names the channel on each log this device writes. PearTube 0.4.42 used one that did not.
        const unnamed = !(await core.getUserData('referrer'))
        if (unnamed && otherCores.has(b4a.toString(batch[j], 'hex'))) continue
        await readOwnLog(core, listed, removed, { unnamed })
      } finally {
        await core.close().catch(() => {})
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
      await core.close().catch(() => {})
    }
  }
  return [...copies]
}

// The files this device saved from other devices (kept-copies.json): cache cleanup must never delete them. A missing
// or damaged list is `lost`: any cached file may then be a saved one, so nothing is deleted until `settle` has put
// the list together again from other evidence.
export function createKeptCopies(storage, { write = writeJsonState } = {}) {
  const file = join(storage, 'kept-copies.json')
  const backup = `${file}.bak`
  const kept = new Set()

  function load(path) {
    try {
      const list = readJsonState(path, { onMissing: null, validate: isKeptList })
      for (const hex of list || []) kept.add(hex)
      return Boolean(list)
    } catch (err) {
      logger.warn('blobs kept-copies load failed:', err?.message || err)
      // Only a damaged file that is safely set aside may be replaced.
      if (err?.code === 'STATE_FILE_CORRUPT' && err.quarantinePath) {
        salvage(err.quarantinePath)
        clearStateFileBlock(path)
      }
      return false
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

  let lost = !load(file)
  // The backup may be one change behind, so it is evidence and not the list.
  if (lost) load(backup)

  const save = (path, list) => write(path, [...list], { mode: 0o600, spaces: 0 })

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
    isLost: () => lost,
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
