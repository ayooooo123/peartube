import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { HEX64 } from '../protocol.js'
import {
  clearStateFileBlock,
  hasSetAsideCopy,
  readJsonState,
  writeJsonState
} from '../state-file.js'

export const PINS_UNKNOWN =
  'PearTube cannot read its list of downloads, so it deleted nothing. You can still remove one title at a time.'

function validPin(p) {
  return (
    p &&
    typeof p.key === 'string' &&
    p.key.length > 0 &&
    HEX64.test(p.blobs) &&
    Number.isSafeInteger(p.blob?.blockOffset) &&
    Number.isSafeInteger(p.blob?.blockLength) &&
    p.blob.blockOffset >= 0 &&
    p.blob.blockLength >= 0
  )
}

// Reads one copy of the list: `list` holds its valid entries. One bad entry makes the copy damaged, and the file is
// set aside. A missing copy is damaged too when a file set aside earlier proves that there was one.
function read(path) {
  let list = []
  const validate = (value) => {
    if (!Array.isArray(value)) return false
    list = value.filter(validPin)
    return list.length === value.length
  }
  try {
    const found = readJsonState(path, { onMissing: null, validate })
    return { list, complete: found !== null, damaged: found === null && hasSetAsideCopy(path) }
  } catch (err) {
    logger.warn('blobs pins load failed:', err?.message || err)
    // Once the damaged file is moved away, a new one may take its place.
    if (!existsSync(path)) clearStateFileBlock(path)
    return { list, complete: false, damaged: true }
  }
}

// The downloads the user asked for (pins.json). Nothing else on the device names them, so a second copy is written
// after each change. The first start writes both files, also when they are empty: from then on a missing pins.json
// means that the file was lost, and the second copy replaces it. When neither copy is complete, the list holds the
// valid entries of both, and `isLost` stays true, also after a restart (pins.lost): any cached file may then be a
// download, so no cleanup may choose what to delete.
export function createPinList(storage, { isNew = false, write = writeJsonState } = {}) {
  const file = join(storage, 'pins.json')
  const backup = `${file}.bak`
  const marker = join(storage, 'pins.lost')
  const save = (path, pins) => write(path, [...pins], { mode: 0o600 })

  const main = read(file)
  const second = read(backup)
  let list = main.list
  let marked = existsSync(marker)
  let lost = marked
  if (!main.complete) {
    const keys = new Set(main.list.map((p) => p.key))
    const extra = second.list.filter((p) => !keys.has(p.key))
    // A second copy without a download that the damaged list still names missed a change, so it is not complete.
    const secondKeys = new Set(second.list.map((p) => p.key))
    const restored = second.complete && main.list.every((p) => secondKeys.has(p.key))
    list = restored ? second.list : [...main.list, ...extra]
    if (!restored && (main.damaged || second.damaged)) lost = true
  }
  // In a store that this start created, a marker without any copy of a list, also none set aside, is a stray one.
  const noCopy = [main, second].every((copy) => !copy.complete && !copy.damaged)
  if (isNew && noCopy && lost) {
    rmSync(marker, { force: true })
    marked = false
    lost = false
  }

  // The marker comes before the list: without it, the new list would read as complete at the next start.
  function saveList(pins) {
    if (lost && !marked) {
      write(marker, true, { mode: 0o600 })
      marked = true
    }
    save(file, pins)
  }

  function saveBackup(pins) {
    try {
      save(backup, pins)
    } catch (err) {
      logger.warn('blobs pins backup failed:', err?.message || err)
    }
  }

  try {
    if (!main.complete) saveList(list)
    saveBackup(list)
  } catch (err) {
    logger.warn('blobs pins repair failed:', err?.message || err)
  }

  return {
    list,
    isLost: () => lost,
    save(pins) {
      const next = [...pins]
      saveList(next)
      saveBackup(next)
    }
  }
}
