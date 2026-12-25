import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { logger } from '#logger'
import { HEX64 } from '../protocol.js'
import { clearStateFileBlock, readJsonState, writeJsonState } from '../state-file.js'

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

// Reads one copy of the list: `list` is null when there is none to use, and `damaged` says that a file was there.
// A damaged file that is safely set aside may be replaced.
function read(path) {
  try {
    return { list: readJsonState(path, { onMissing: null, validate: Array.isArray }) }
  } catch (err) {
    logger.warn('blobs pins load failed:', err?.message || err)
    return { list: null, damaged: true, replace: Boolean(err?.quarantinePath) }
  }
}

// The downloads the user asked for (pins.json). Nothing else on the device names them, so a second copy is written
// after each change. The first start writes both files, also when they are empty: from then on a missing pins.json
// means that the file was lost, and the second copy replaces it. When neither can be read, `isLost` stays true, also
// after a restart (pins.lost): any cached file may then be a download, so no cleanup may choose what to delete.
export function createPinList(storage, { isNew = false, write = writeJsonState } = {}) {
  const file = join(storage, 'pins.json')
  const backup = `${file}.bak`
  const marker = join(storage, 'pins.lost')
  const save = (path, pins) => write(path, [...pins], { mode: 0o600 })

  const main = read(file)
  const second = main.list ? null : read(backup)
  const list = (main.list || second.list || []).filter(validPin)
  let lost = existsSync(marker)
  if (!main.list && !second.list && (main.damaged || second.damaged)) lost = true
  // A store that this start created holds no files yet, so nothing in it can be lost.
  if (isNew && lost) {
    rmSync(marker, { force: true })
    lost = false
  }

  function saveBackup(pins) {
    try {
      save(backup, pins)
    } catch (err) {
      logger.warn('blobs pins backup failed:', err?.message || err)
    }
  }

  // The marker comes first: without it, the new list would read as complete at the next start.
  try {
    if (lost) write(marker, true, { mode: 0o600 })
    if (!main.list) {
      if (main.replace) clearStateFileBlock(file)
      save(file, list)
    }
    if (second?.replace) clearStateFileBlock(backup)
    saveBackup(list)
  } catch (err) {
    logger.warn('blobs pins repair failed:', err?.message || err)
  }

  return {
    list,
    isLost: () => lost,
    save(pins) {
      const next = [...pins]
      save(file, next)
      saveBackup(next)
    }
  }
}
