import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { dirname } from 'node:path'
import { pid } from 'node:process'

let tmpCounter = 0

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
 * - ENOENT (first run): returns onMissing() without creating a file.
 * - Any other read error (EACCES, EISDIR, EIO): throws StateFileError('STATE_FILE_UNREADABLE')
 *   and leaves the path untouched.
 * - Parse or validation failure: moves the bad file aside to `<file>.corrupt-<ts>` and throws
 *   StateFileError('STATE_FILE_CORRUPT') so callers never silently save defaults over user data.
 */
export function readJsonState(
  filePath,
  { onMissing = () => null, validate = null, now = Date.now } = {}
) {
  let raw
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return typeof onMissing === 'function' ? onMissing() : onMissing
    }
    throw new StateFileError(
      'STATE_FILE_UNREADABLE',
      `Failed to read state file ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
    if (validate) {
      const ok = validate(parsed)
      if (ok === false) {
        throw new Error('State file failed schema validation')
      }
    }
  } catch (err) {
    const { quarantinePath, quarantineError } = quarantineOrRecordError(filePath, now)
    const where = quarantinePath
      ? ` (moved aside to ${quarantinePath})`
      : ' (quarantine failed; file kept in place)'
    throw new StateFileError(
      'STATE_FILE_CORRUPT',
      `Corrupt state file ${filePath}${where}: ${err?.message || String(err)}`,
      { filePath, quarantinePath, quarantineError, cause: err }
    )
  }

  return parsed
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
 */
export function writeJsonState(filePath, value, { mode = null, spaces = 2 } = {}) {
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
  const tmpPath = `${filePath}.tmp.${pid}.${tmpCounter}`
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
