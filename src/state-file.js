import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { dirname, resolve } from 'node:path'
import process from 'node:process'

let tmpCounter = 0
const blockedPaths = new Set()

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
  blockedPaths.delete(stateKey(filePath))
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

function nextQuarantinePath(filePath, timestamp) {
  const base = `${filePath}.corrupt-${timestamp}`
  if (!existsSync(base)) return base
  for (let i = 1; i <= 10_000; i++) {
    const candidate = `${base}-${i}`
    if (!existsSync(candidate)) return candidate
  }
  throw new StateFileError(
    'STATE_FILE_CORRUPT',
    `Could not allocate unique quarantine path for ${filePath}`,
    {
      filePath
    }
  )
}

/**
 * Moves a corrupt state file aside so its bytes are preserved and never overwritten.
 */
export function quarantineStateFile(filePath, { now = Date.now } = {}) {
  const timestamp = now()
  const quarantinePath = nextQuarantinePath(filePath, timestamp)
  renameSync(filePath, quarantinePath)
  syncParentDir(dirname(filePath))
  return quarantinePath
}

function quarantineOrRecordError(filePath, now) {
  try {
    return { quarantinePath: quarantineStateFile(filePath, { now }), quarantineError: null }
  } catch (err) {
    return { quarantinePath: null, quarantineError: err }
  }
}

/**
 * Loads a persisted JSON state file.
 * - ENOENT (first run): clears any write block and returns onMissing() without creating a file.
 * - Any other read error (EACCES, EISDIR, EIO): blocks writes to this path, leaves it untouched,
 *   and throws StateFileError('STATE_FILE_UNREADABLE').
 * - Malformed UTF-8, invalid JSON, or validation failure: moves the bad file aside to
 *   `<file>.corrupt-<ts>`, blocks blind writes until explicit recovery/reload, and throws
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
      blockedPaths.delete(key)
      return typeof onMissing === 'function' ? onMissing() : onMissing
    }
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
    blockedPaths.add(key)
    const { quarantinePath, quarantineError } = quarantine
      ? quarantineOrRecordError(filePath, now)
      : { quarantinePath: null, quarantineError: null }
    let where = ' (file kept in place)'
    if (quarantine) {
      where = quarantinePath
        ? ` (moved aside to ${quarantinePath})`
        : ' (quarantine failed; file kept in place)'
    }
    throw new StateFileError(
      'STATE_FILE_CORRUPT',
      `Corrupt state file ${filePath}${where}: ${err?.message || String(err)}`,
      { filePath, quarantinePath, quarantineError, cause: err }
    )
  }

  blockedPaths.delete(key)
  return parsed
}

function assertExistingTargetReadable(filePath, key) {
  let st
  try {
    st = lstatSync(filePath)
  } catch (err) {
    if (err?.code === 'ENOENT') return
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
