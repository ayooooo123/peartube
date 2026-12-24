import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { HEX64 } from '../protocol.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

export const KEPT_UNKNOWN =
  'PearTube cannot read its list of saved files, so it deleted nothing. Try again in a minute.'

const isKeptList = (list) =>
  Array.isArray(list) && list.every((hex) => typeof hex === 'string' && HEX64.test(hex))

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
    settle(found) {
      const next = new Set([...kept, ...found])
      saveList(next)
      for (const hex of next) kept.add(hex)
      lost = false
    }
  }
}
