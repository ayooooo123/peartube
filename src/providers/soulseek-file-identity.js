import { createHash } from 'node:crypto'
import { closeSync, lstatSync, openSync, readSync } from 'node:fs'
import process from 'node:process'
import b4a from 'b4a'

// A cross-volume copy changes inode. Record its content before publishing the copy.
export function copyDigest(path) {
  const hash = createHash('sha256')
  const buf = b4a.alloc(64 * 1024)
  const fd = openSync(path, 'r')
  try {
    let offset = 0
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, offset)
      if (!n) return hash.digest('hex')
      hash.update(buf.subarray(0, n))
      offset += n
    }
  } finally {
    closeSync(fd)
  }
}

// Match native dev:ino only when both numbers are exact; renames preserve this identity.
export function fileIdentity(path) {
  try {
    return identityAt(path)
  } catch {
    return undefined
  }
}

export function stampAt(path) {
  const st = lstatSync(path)
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
}

// An in-place edit preserves the inode, so check the digest and reject edits during the read.
export function holdsCopy(path, sha256) {
  if (typeof sha256 !== 'string') return false
  const before = stampAt(path)
  return copyDigest(path) === sha256 && stampAt(path) === before
}

// Once an edit invalidates a claim, never reclaim that file by inode alone.
export function heldByPlan(p, planned) {
  if (typeof p.identity !== 'string' || identityAt(planned) !== p.identity) return false
  if (holdsCopy(planned, p.sha256)) return true
  delete p.identity
  return false
}

export function identityAt(path) {
  if (process.platform === 'win32') return undefined
  const st = found(() => lstatSync(path))
  if (!st?.isFile() || !Number.isSafeInteger(st.dev) || !Number.isSafeInteger(st.ino))
    return undefined
  return `${st.dev}:${st.ino}`
}

// Only ENOENT proves absence. I/O failures must leave the recovery record intact.
export function found(read) {
  try {
    return read()
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}
export function setIdentity(p, identity) {
  if (identity) p.identity = identity
  else delete p.identity
}
