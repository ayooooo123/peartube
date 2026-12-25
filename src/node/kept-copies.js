import { decodeOplog } from 'autobee/lib/encoding.js'
import b4a from 'b4a'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { HEX64, decodeOp } from '../protocol.js'
import {
  clearStateFileBlock,
  hasSetAsideCopy,
  readJsonState,
  writeJsonState
} from '../state-file.js'

const KEPT_UNKNOWN =
  'PearTube cannot read its list of saved files, so it deleted nothing. Try again in a minute.'
const KEPT_LOST =
  'PearTube lost part of its list of saved files. To protect them, it does not free space on this device.'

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

// Reads one copy of the list. A missing copy is damaged too when a file set aside earlier proves that there was one.
function read(path) {
  try {
    const list = readJsonState(path, { onMissing: null, validate: isKeptList })
    return { list: list || [], complete: Boolean(list), damaged: !list && hasSetAsideCopy(path) }
  } catch (err) {
    logger.warn('blobs kept-copies load failed:', err?.message || err)
    // Once the damaged file is moved away, a new one may take its place.
    if (!existsSync(path)) clearStateFileBlock(path)
    return { list: [], complete: false, damaged: true }
  }
}

// The names in every file that is left of a list, also one set aside: a list that was cut short still names the
// copies before the cut.
function salvage(storage) {
  const found = []
  for (const entry of readdirSync(storage, { withFileTypes: true })) {
    if (!entry.name.startsWith('kept-copies.json')) continue
    const path = join(storage, entry.name, entry.isDirectory() ? 'data' : '')
    try {
      for (const [, hex] of readFileSync(path, 'utf8').matchAll(/"([0-9a-f]{64})"/g))
        found.push(hex)
    } catch (err) {
      logger.warn('blobs kept-copies salvage failed:', err?.message || err)
    }
  }
  return found
}

const FIRST_UPDATE = 'first-update'

function readMarker(path) {
  if (!existsSync(path)) return null
  try {
    const value = JSON.parse(readFileSync(path, 'utf8'))
    return value === FIRST_UPDATE ? value : value === true
  } catch (err) {
    logger.warn('blobs kept-copies marker unreadable:', err?.message || err)
    return false
  }
}

// The files this device saved from other devices (kept-copies.json): cache cleanup must never delete them. While the
// list is lost, any cached file may be a saved one, so nothing is deleted. `settle` adds the names that other
// evidence gives.
// - No trace of a list: a first update from a version that wrote none. `settle` makes the list complete. A list that
//   was deleted without a trace looks the same. A save before that writes the marker `"first-update"` and the second
//   copy: with both files whole or missing, the next start is still a first update.
// - Any trace (a damaged file, a file set aside, a second copy alone, or the marker kept-copies.lost): nothing proves
//   that all names were found, so the list stays lost, also after a restart. Only the second copy then holds the
//   names, because the file itself would read as complete. The marker is `true` once that copy has every name that
//   can be found, and `false` before.
export function createKeptCopies(storage, { isNew = false, write = writeJsonState } = {}) {
  const file = join(storage, 'kept-copies.json')
  const backup = `${file}.bak`
  const markerPath = join(storage, 'kept-copies.lost')
  const save = (path, list) => write(path, [...list], { mode: 0o600, spaces: 0 })
  const mark = (value) => write(markerPath, value, { mode: 0o600 })

  const hadFile = existsSync(file)
  const main = read(file)
  const second = read(backup)
  const noCopy = [main, second].every((copy) => !copy.complete && !copy.damaged)
  // In a store that this start created, a marker without any copy of a list, also none set aside, is a stray one.
  if (isNew && noCopy) rmSync(markerPath, { force: true })
  const marker = readMarker(markerPath)
  let firstUpdate = marker === FIRST_UPDATE && !main.damaged && !second.damaged
  const damaged = !firstUpdate && (marker !== null || (!main.complete && !noCopy))
  let lost = firstUpdate || damaged || !main.complete
  // `rebuilt`: memory has every name that can be found. `stored`: the disk has them too.
  let rebuilt = marker === true && second.complete && !hadFile
  let stored = rebuilt
  const kept = new Set(firstUpdate ? [...main.list, ...second.list] : main.list)
  if (damaged) for (const hex of rebuilt ? second.list : salvage(storage)) kept.add(hex)

  function saveBackup(list) {
    try {
      save(backup, list)
    } catch (err) {
      logger.warn('blobs kept-copies backup failed:', err?.message || err)
    }
  }

  function saveList(list) {
    try {
      save(file, list)
    } catch (err) {
      // The list in memory is whole, so the next save may try again.
      clearStateFileBlock(file)
      throw err
    }
    saveBackup(list)
    if (!firstUpdate) return
    // The marker goes last: until then the next start looks for the names again.
    try {
      rmSync(markerPath, { force: true })
      firstUpdate = false
    } catch (err) {
      logger.warn('blobs kept-copies marker not removed:', err?.message || err)
    }
  }

  // A failure at any step leaves the marker or another trace, and the next start looks for the names again.
  function storeLost() {
    if (!rebuilt) mark(false)
    save(backup, kept)
    if (rebuilt) mark(true)
    if (main.complete) rmSync(file, { force: true })
    stored = true
  }

  function tryStoreLost() {
    try {
      storeLost()
    } catch (err) {
      logger.warn('blobs kept-copies repair failed:', err?.message || err)
    }
  }

  function settle(found) {
    for (const hex of found) kept.add(hex)
    rebuilt = true
    if (damaged) {
      stored = false
      tryStoreLost()
      return
    }
    lost = false
    // A full disk that refuses the file must not keep cleanup off.
    try {
      saveList(kept)
    } catch (err) {
      logger.warn('blobs kept-copies save failed:', err?.message || err)
    }
  }

  if (damaged) {
    if (!stored) tryStoreLost()
  } else if (lost) {
    if (isNew) settle([])
  } else if (!second.complete) {
    // From now on a missing list leaves a trace.
    saveBackup(kept)
  }

  return {
    has: (hex) => kept.has(hex),
    [Symbol.iterator]: () => kept.values(),
    isLost: () => lost,
    // True while `settle` can still add names.
    needsRebuild: () => lost && !rebuilt,
    // Why cleanup is refused. After the rebuild a list that is still lost stays lost: a new try does not help.
    refusal: () => (rebuilt ? KEPT_LOST : KEPT_UNKNOWN),
    settle,
    // Persist first, then change memory: a failed write leaves both as they were.
    set(hex, on) {
      if (on === kept.has(hex)) return
      const next = new Set(kept)
      if (on) next.add(hex)
      else next.delete(hex)
      if (lost) {
        if (damaged && !stored) storeLost()
        if (!damaged && !firstUpdate) {
          mark(FIRST_UPDATE)
          firstUpdate = true
        }
        save(backup, next)
      } else saveList(next)
      if (on) kept.add(hex)
      else kept.delete(hex)
    }
  }
}
