import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'

let tmpCounter = 0
const blockedPaths = new Set()
const explicitlyCleared = new Set()

export class StateFileError extends Error {
  constructor(
    code,
    message,
    { filePath, quarantinePath = null, quarantineError = null, cause = null } = {}
  ) {
    super(message, cause ? { cause } : undefined)
    this.name = 'StateFileError'
    this.code = code
    this.filePath = filePath
    this.quarantinePath = quarantinePath
    this.quarantineError = quarantineError
  }
}

function stateKey(filePath) {
  return resolve(filePath)
}

/**
 * Clears a write block recorded after a failed state-file load (for explicit recovery paths).
 */
export function clearStateFileBlock(filePath) {
  const key = stateKey(filePath)
  blockedPaths.delete(key)
  explicitlyCleared.add(key)
}

/**
 * Strictly validates UTF-8 bytes per RFC 3629 (rejecting invalid bytes, overlong encodings,
 * UTF-16 surrogates, >U+10FFFF, and truncated sequences) before decoding to a JS string.
 * Pure JS so it works identically in both Node and Bare (where global TextDecoder is absent).
 */
function decodeUtf8Strict(bytes) {
  let i = 0
  const len = bytes.length
  while (i < len) {
    const b0 = bytes[i]
    if (b0 <= 0x7f) {
      i += 1
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len || (bytes[i + 1] & 0xc0) !== 0x80) {
        throw new Error(`Invalid UTF-8 sequence at byte offset ${i}`)
      }
      i += 2
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) {
        throw new Error(`Truncated UTF-8 sequence at byte offset ${i}`)
      }
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      let okB1 = b1 >= 0x80 && b1 <= 0xbf
      if (b0 === 0xe0) {
        okB1 = b1 >= 0xa0 && b1 <= 0xbf
      } else if (b0 === 0xed) {
        okB1 = b1 >= 0x80 && b1 <= 0x9f
      }
      if (!okB1 || (b2 & 0xc0) !== 0x80) {
        throw new Error(`Invalid UTF-8 sequence at byte offset ${i}`)
      }
      i += 3
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) {
        throw new Error(`Truncated UTF-8 sequence at byte offset ${i}`)
      }
      const b1 = bytes[i + 1]
      const b2 = bytes[i + 2]
      const b3 = bytes[i + 3]
      let okB1 = b1 >= 0x80 && b1 <= 0xbf
      if (b0 === 0xf0) {
        okB1 = b1 >= 0x90 && b1 <= 0xbf
      } else if (b0 === 0xf4) {
        okB1 = b1 >= 0x80 && b1 <= 0x8f
      }
      if (!okB1 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        throw new Error(`Invalid UTF-8 sequence at byte offset ${i}`)
      }
      i += 4
    } else {
      throw new Error(`Invalid UTF-8 leading byte 0x${b0.toString(16)} at byte offset ${i}`)
    }
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8')
}

function isDirSyncUnsupported(err) {
  return (
    err?.code === 'EINVAL' ||
    err?.code === 'EBADF' ||
    err?.code === 'EPERM' ||
    err?.code === 'EISDIR' ||
    err?.code === 'ENOSYS'
  )
}

function syncParentDir(dirPath) {
  let fd = -1
  try {
    fd = openSync(dirPath, 'r')
    fsyncSync(fd)
  } catch (err) {
    if (!isDirSyncUnsupported(err)) throw err
  } finally {
    if (fd !== -1) {
      closeSync(fd)
    }
  }
}

function findQuarantineBackup(filePath) {
  const dir = dirname(filePath)
  const prefix = `${basename(filePath)}.corrupt-`
  let entries
  try {
    entries = readdirSync(dir)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw new StateFileError(
      'STATE_FILE_UNREADABLE',
      `Failed to inspect state directory for ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
  }
  const matches = entries.filter((name) => name.startsWith(prefix)).sort()
  return matches.length ? join(dir, matches[matches.length - 1]) : null
}

function isHardLinkUnsupported(err) {
  return (
    err?.code === 'EPERM' ||
    err?.code === 'EXDEV' ||
    err?.code === 'ENOSYS' ||
    err?.code === 'ENOTSUP' ||
    err?.code === 'EINVAL'
  )
}

function writeRawBytesExclusive(destPath, bytes) {
  let fd = -1
  try {
    fd = openSync(destPath, 'wx', 0o600)
    let offset = 0
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset)
      if (written <= 0) throw new Error('Short write while quarantining state file')
      offset += written
    }
    fsyncSync(fd)
    closeSync(fd)
    fd = -1
  } catch (err) {
    if (fd !== -1) closeSync(fd)
    if (err?.code !== 'EEXIST') cleanupTempFile(destPath)
    throw err
  }
}

function reserveQuarantineBackup(filePath, timestamp) {
  const base = `${filePath}.corrupt-${timestamp}`
  let copyBytes = null
  for (let i = 0; i <= 10_000; i++) {
    const candidate = i === 0 ? base : `${base}-${i}`
    if (!copyBytes) {
      try {
        linkSync(filePath, candidate)
        return candidate
      } catch (err) {
        if (err?.code === 'EEXIST') continue
        if (!isHardLinkUnsupported(err)) throw err
        copyBytes = readFileSync(filePath)
      }
    }
    try {
      writeRawBytesExclusive(candidate, copyBytes)
      return candidate
    } catch (err) {
      if (err?.code === 'EEXIST') continue
      throw err
    }
  }
  throw new StateFileError(
    'STATE_FILE_CORRUPT',
    `Could not allocate unique quarantine path for ${filePath}`,
    { filePath }
  )
}

/**
 * Atomically reserves a unique backup path and moves a corrupt state file aside without
 * overwriting any existing backup. Distinguishes a failed move from a post-move directory-sync error.
 */
export function quarantineStateFile(filePath, { now = Date.now } = {}) {
  const timestamp = now()
  const quarantinePath = reserveQuarantineBackup(filePath, timestamp)
  try {
    unlinkSync(filePath)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      cleanupTempFile(quarantinePath)
      throw err
    }
  }
  try {
    syncParentDir(dirname(filePath))
  } catch (err) {
    err.quarantinePath = quarantinePath
    throw err
  }
  return quarantinePath
}

function quarantineOrRecordError(filePath, now) {
  try {
    return { quarantinePath: quarantineStateFile(filePath, { now }), quarantineError: null }
  } catch (err) {
    return { quarantinePath: err?.quarantinePath || null, quarantineError: err }
  }
}

/**
 * Loads a persisted JSON state file.
 * - ENOENT (first run): returns onMissing() without creating a file, UNLESS an unrecovered
 *   quarantine backup (`<file>.corrupt-*`) or active write block exists for this path.
 * - Any other read error (EACCES, EISDIR, EIO): blocks writes to this path, leaves it untouched,
 *   and throws StateFileError('STATE_FILE_UNREADABLE').
 * - Malformed UTF-8, invalid JSON, or validation failure: atomically reserves `<file>.corrupt-<ts>`,
 *   moves the bad file aside, blocks blind writes until explicit recovery/reload, and throws
 *   StateFileError('STATE_FILE_CORRUPT').
 */
export function readJsonState(
  filePath,
  {
    onMissing = () => null,
    validate = null,
    now = Date.now,
    quarantine = true,
    allowEmpty = false
  } = {}
) {
  const key = stateKey(filePath)
  let rawBytes
  try {
    rawBytes = readFileSync(filePath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (!explicitlyCleared.has(key)) {
        const backup = findQuarantineBackup(filePath)
        if (backup || blockedPaths.has(key)) {
          blockedPaths.add(key)
          throw new StateFileError(
            'STATE_FILE_CORRUPT',
            `State file ${filePath} is quarantined awaiting recovery${backup ? ` (${backup})` : ''}`,
            { filePath, quarantinePath: backup }
          )
        }
      }
      blockedPaths.delete(key)
      return typeof onMissing === 'function' ? onMissing() : onMissing
    }
    explicitlyCleared.delete(key)
    blockedPaths.add(key)
    throw new StateFileError(
      'STATE_FILE_UNREADABLE',
      `Failed to read state file ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
  }

  let parsed
  try {
    const rawText = decodeUtf8Strict(rawBytes)
    if (allowEmpty && !rawText.trim()) {
      blockedPaths.delete(key)
      explicitlyCleared.delete(key)
      return typeof onMissing === 'function' ? onMissing() : onMissing
    }
    parsed = JSON.parse(rawText)
    if (validate) {
      const ok = validate(parsed)
      if (ok === false) {
        throw new Error('State file failed schema validation')
      }
    }
  } catch (err) {
    explicitlyCleared.delete(key)
    blockedPaths.add(key)
    const { quarantinePath, quarantineError } = quarantine
      ? quarantineOrRecordError(filePath, now)
      : { quarantinePath: null, quarantineError: null }
    let where = ' (file kept in place)'
    if (quarantine) {
      if (quarantinePath && quarantineError) {
        where = ` (moved aside to ${quarantinePath}; directory sync failed)`
      } else if (quarantinePath) {
        where = ` (moved aside to ${quarantinePath})`
      } else {
        where = ' (quarantine failed; file kept in place)'
      }
    }
    throw new StateFileError(
      'STATE_FILE_CORRUPT',
      `Corrupt state file ${filePath}${where}: ${err?.message || String(err)}`,
      { filePath, quarantinePath, quarantineError, cause: err }
    )
  }

  blockedPaths.delete(key)
  explicitlyCleared.delete(key)
  return parsed
}

function assertExistingTargetReadable(filePath, key) {
  let st
  try {
    st = lstatSync(filePath)
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (!explicitlyCleared.has(key)) {
        const backup = findQuarantineBackup(filePath)
        if (backup) {
          blockedPaths.add(key)
          throw new StateFileError(
            'STATE_FILE_BLOCKED',
            `Refusing to overwrite quarantined state file ${filePath} (${backup}); clear the block or recover first`,
            { filePath, quarantinePath: backup }
          )
        }
      }
      return
    }
    blockedPaths.add(key)
    throw new StateFileError(
      'STATE_FILE_UNREADABLE',
      `Refusing to overwrite inaccessible state file ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
  }
  if (st.isDirectory()) {
    blockedPaths.add(key)
    throw new StateFileError(
      'STATE_FILE_UNREADABLE',
      `Refusing to overwrite directory at state file path ${filePath}`,
      { filePath }
    )
  }
  try {
    accessSync(filePath, constants.R_OK)
  } catch (err) {
    blockedPaths.add(key)
    throw new StateFileError(
      'STATE_FILE_UNREADABLE',
      `Refusing to overwrite unreadable state file ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
  }
}

function writeAllSync(fd, data) {
  const buf = Buffer.from(data, 'utf8')
  let offset = 0
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset)
    if (written <= 0) {
      throw new Error('Short write while writing state file')
    }
    offset += written
  }
}

function cleanupTempFile(tmpPath) {
  try {
    unlinkSync(tmpPath)
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return err
    }
  }
  return null
}

/**
 * Durably writes a JSON state file via sibling temp file, fsync, atomic rename, and parent dir fsync.
 * Refuses to write when a prior load failed for this path (`STATE_FILE_BLOCKED`) or when an
 * existing file at the destination path is unreadable (`STATE_FILE_UNREADABLE`).
 */
export function writeJsonState(filePath, value, { mode = null, spaces = 2 } = {}) {
  const key = stateKey(filePath)
  if (blockedPaths.has(key)) {
    throw new StateFileError(
      'STATE_FILE_BLOCKED',
      `Refusing to overwrite state file ${filePath} after a failed load; clear the block or reload first`,
      { filePath }
    )
  }
  assertExistingTargetReadable(filePath, key)

  let payload
  try {
    payload = JSON.stringify(value, null, spaces)
  } catch (err) {
    throw new StateFileError(
      'STATE_FILE_WRITE_FAILED',
      `Failed to serialize state file ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
  }
  if (typeof payload !== 'string') {
    throw new StateFileError(
      'STATE_FILE_WRITE_FAILED',
      `State value for ${filePath} serialized to undefined`,
      {
        filePath
      }
    )
  }
  payload += '\n'

  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })

  tmpCounter += 1
  const tmpPath = `${filePath}.tmp.${process.pid}.${tmpCounter}`
  let fd = -1
  try {
    fd = openSync(tmpPath, 'wx', mode === null ? 0o666 : mode)
    writeAllSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd)
    fd = -1
    if (mode !== null) {
      chmodSync(tmpPath, mode)
    }
    renameSync(tmpPath, filePath)
    syncParentDir(dir)
    blockedPaths.delete(key)
    explicitlyCleared.delete(key)
  } catch (err) {
    if (fd !== -1) {
      closeSync(fd)
    }
    cleanupTempFile(tmpPath)
    throw new StateFileError(
      'STATE_FILE_WRITE_FAILED',
      `Failed to write state file ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
  }
}
