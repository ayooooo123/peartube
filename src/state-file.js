import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeSync
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import {
  decodeUtf8Strict,
  isDirSyncUnsupported,
  isHardLinkUnsupported,
  sameFileIdentity
} from './state-file-utf8.js'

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

export function syncParentDir(dirPath) {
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

export function findQuarantineBackup(filePath) {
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

function cleanupStageDir(stageDir) {
  try {
    rmdirSync(stageDir)
  } catch (err) {
    if (err?.code !== 'ENOENT') return err
  }
  return null
}

function createExclusiveStageDir(filePath) {
  for (let i = 0; i <= 10_000; i++) {
    tmpCounter += 1
    const stageDir = `${filePath}.quarantine-stage-${process.pid}-${tmpCounter}`
    try {
      mkdirSync(stageDir, { mode: 0o700 })
      return stageDir
    } catch (err) {
      if (err?.code === 'EEXIST') continue
      throw err
    }
  }
  throw new StateFileError(
    'STATE_FILE_CORRUPT',
    `Could not allocate exclusive quarantine stage dir for ${filePath}`,
    { filePath }
  )
}

function syncDirWithQuarantinePath(dirPath, quarantinePath) {
  try {
    syncParentDir(dirPath)
  } catch (err) {
    err.quarantinePath = quarantinePath
    throw err
  }
}

function writeUniqueBackupBytes(filePath, timestamp, bytes) {
  const base = `${filePath}.corrupt-${timestamp}`
  for (let i = 0; i <= 10_000; i++) {
    const candidate = i === 0 ? base : `${base}-${i}`
    try {
      writeRawBytesExclusive(candidate, bytes)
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

function publishStagedBackup(stagedPath, stageDir, filePath, timestamp) {
  const base = `${filePath}.corrupt-${timestamp}`
  let copyBytes = null
  for (let i = 0; i <= 10_000; i++) {
    const candidate = i === 0 ? base : `${base}-${i}`
    if (!copyBytes) {
      try {
        linkSync(stagedPath, candidate)
        try {
          unlinkSync(stagedPath)
        } finally {
          cleanupStageDir(stageDir)
        }
        return candidate
      } catch (err) {
        if (err?.code === 'EEXIST') continue
        if (!isHardLinkUnsupported(err)) throw err
        copyBytes = readFileSync(stagedPath)
      }
    }
    try {
      writeRawBytesExclusive(candidate, copyBytes)
      try {
        unlinkSync(stagedPath)
      } finally {
        cleanupStageDir(stageDir)
      }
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

function restoreStagedToLive(stagedPath, stageDir, filePath, timestamp) {
  try {
    linkSync(stagedPath, filePath)
    unlinkSync(stagedPath)
    cleanupStageDir(stageDir)
  } catch (err) {
    if (err?.code === 'EEXIST') {
      // Another writer already installed a newer live file; keep the displaced file as a backup.
      publishStagedBackup(stagedPath, stageDir, filePath, timestamp)
      return
    }
    throw err
  }
}

/**
 * Atomically moves a corrupt state file out of `filePath` via a single-syscall `renameSync`
 * into an exclusively created staging directory, then publishes it to an exclusively reserved
 * `<filePath>.corrupt-<ts>` backup without overwriting any existing backup or unlinking a
 * concurrently restored live file. Distinguishes a failed move from a post-move directory-sync error.
 */
export function quarantineStateFile(
  filePath,
  { now = Date.now, expectedStat = null, rawBytes = null } = {}
) {
  const timestamp = now()
  if (expectedStat) {
    let curStat = null
    try {
      curStat = lstatSync(filePath)
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err
    }
    if (!curStat || !sameFileIdentity(curStat, expectedStat)) {
      if (!rawBytes) return null
      const backupPath = writeUniqueBackupBytes(filePath, timestamp, rawBytes)
      syncDirWithQuarantinePath(dirname(filePath), backupPath)
      return backupPath
    }
  }

  const stageDir = createExclusiveStageDir(filePath)
  const stagedPath = `${stageDir}/data`
  try {
    renameSync(filePath, stagedPath)
  } catch (err) {
    cleanupStageDir(stageDir)
    if (err?.code === 'ENOENT' && rawBytes) {
      const backupPath = writeUniqueBackupBytes(filePath, timestamp, rawBytes)
      syncDirWithQuarantinePath(dirname(filePath), backupPath)
      return backupPath
    }
    throw err
  }

  if (expectedStat) {
    const stagedStat = lstatSync(stagedPath)
    if (!sameFileIdentity(stagedStat, expectedStat)) {
      restoreStagedToLive(stagedPath, stageDir, filePath, timestamp)
      if (!rawBytes) return null
      const backupPath = writeUniqueBackupBytes(filePath, timestamp, rawBytes)
      syncDirWithQuarantinePath(dirname(filePath), backupPath)
      return backupPath
    }
  }

  const quarantinePath = publishStagedBackup(stagedPath, stageDir, filePath, timestamp)
  syncDirWithQuarantinePath(dirname(filePath), quarantinePath)
  return quarantinePath
}

function quarantineOrRecordError(filePath, { now, expectedStat, rawBytes }) {
  try {
    return {
      quarantinePath: quarantineStateFile(filePath, { now, expectedStat, rawBytes }),
      quarantineError: null
    }
  } catch (err) {
    return { quarantinePath: err?.quarantinePath || null, quarantineError: err }
  }
}

function readBytesAndStat(filePath) {
  let fd = -1
  try {
    fd = openSync(filePath, 'r')
    const stat = fstatSync(fd)
    const chunks = []
    const buf = Buffer.alloc(Math.min(Math.max(stat.size || 4096, 4096), 65536))
    let pos = 0
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, pos)
      if (n <= 0) break
      chunks.push(Buffer.from(buf.subarray(0, n)))
      pos += n
    }
    return { rawBytes: Buffer.concat(chunks), stat }
  } finally {
    if (fd !== -1) closeSync(fd)
  }
}

/**
 * Loads a persisted JSON state file.
 * - ENOENT (first run): returns onMissing() without creating a file, UNLESS an unrecovered
 *   quarantine backup (`<file>.corrupt-*`) or active write block exists for this path.
 * - Any other read error (EACCES, EISDIR, EIO): blocks writes to this path, leaves it untouched,
 *   and throws StateFileError('STATE_FILE_UNREADABLE').
 * - Malformed UTF-8, invalid JSON, or validation failure: atomically stages and reserves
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
  let readStat
  try {
    ;({ rawBytes, stat: readStat } = readBytesAndStat(filePath))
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
      ? quarantineOrRecordError(filePath, { now, expectedStat: readStat, rawBytes })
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

// Replaces a file: a flushed sibling temp file, an atomic rename, a flushed folder. With `check`, the temp file must
// first read back as written and pass it. The error says in `replaced` if the new file is in place all the same.
function replaceFile(filePath, payload, mode, check = null) {
  tmpCounter += 1
  const tmpPath = `${filePath}.tmp.${process.pid}.${tmpCounter}`
  let fd = -1
  let replaced = false
  try {
    fd = openSync(tmpPath, 'wx', mode === null ? 0o666 : mode)
    writeAllSync(fd, payload)
    fsyncSync(fd)
    closeSync(fd)
    fd = -1
    if (mode !== null) chmodSync(tmpPath, mode)
    if (check && !(readFileSync(tmpPath, 'utf8') === payload && check(JSON.parse(payload)))) {
      throw new Error('The new file does not read back as written')
    }
    renameSync(tmpPath, filePath)
    replaced = true
    syncParentDir(dirname(filePath))
  } catch (err) {
    if (fd !== -1) closeSync(fd)
    cleanupTempFile(tmpPath)
    const failure = new StateFileError(
      'STATE_FILE_WRITE_FAILED',
      `Failed to write state file ${filePath}: ${err?.message || String(err)}`,
      { filePath, cause: err }
    )
    throw Object.assign(failure, { replaced })
  }
}

/**
 * Durably writes a JSON state file via sibling temp file, fsync, atomic rename, and parent dir fsync.
 * Refuses to write when a prior load failed for this path (`STATE_FILE_BLOCKED`) or when an
 * existing file at the destination path is unreadable (`STATE_FILE_UNREADABLE`).
 */
export function writeJsonState(filePath, value, { mode = null, spaces = 2, check = null } = {}) {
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

  mkdirSync(dirname(filePath), { recursive: true })
  replaceFile(filePath, payload, mode, check)
  blockedPaths.delete(key)
  explicitlyCleared.delete(key)
}

/**
 * Puts a private state file back as a snapshot saw it: its bytes, whatever they are, or no file. The error says in
 * `replaced` if that is done all the same, and only the folder was not flushed.
 */
export function restoreStateFile(filePath, raw) {
  if (raw) return replaceFile(filePath, raw, 0o600)
  const failure = cleanupTempFile(filePath)
  if (failure) throw failure
  try {
    syncParentDir(dirname(filePath))
  } catch (err) {
    throw Object.assign(err, { replaced: true })
  }
}
