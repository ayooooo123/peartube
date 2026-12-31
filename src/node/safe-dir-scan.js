import {
  constants as fsConstants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  rmSync,
  unlinkSync
} from 'node:fs'
import { arch, platform } from 'node:os'
import { join, resolve } from 'node:path'
import { logger } from '#logger'

// Scans start at the directory the app names (its own private storage), opened with O_NOFOLLOW, and walk down
// through kernel fds (/proc/self/fd) so a child swapped for a symlink mid-scan is never followed. They never start
// at `/`: Android apps cannot read `/data`, and app data paths reach their dir through the `/data/user/0` link.

// The kernel ABI values of O_DIRECTORY / O_NOFOLLOW on Linux and Android. bare-fs (the worklet's `node:fs`)
// exports neither, so without these the scan reports "unavailable" on every phone.
export function linuxOpenFlags(os, cpu) {
  if (os !== 'linux' && os !== 'android') return null
  if (cpu === 'arm64' || cpu === 'arm') return { O_DIRECTORY: 0o40000, O_NOFOLLOW: 0o100000 }
  if (cpu === 'x64' || cpu === 'ia32' || cpu === 'riscv64') {
    return { O_DIRECTORY: 0o200000, O_NOFOLLOW: 0o400000 }
  }
  return null
}

const DEFAULT_FS = {
  constants: { ...linuxOpenFlags(platform(), arch()), ...fsConstants },
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync
}

const IGNORABLE_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])

export function createDirScanner(overrides = {}) {
  const fsOps = { ...DEFAULT_FS, ...overrides }
  const fsConsts = fsOps.constants || {}
  const hasStrictFlags =
    typeof fsConsts.O_NOFOLLOW === 'number' &&
    typeof fsConsts.O_DIRECTORY === 'number' &&
    fsConsts.O_NOFOLLOW !== 0 &&
    fsConsts.O_DIRECTORY !== 0
  const openDirFlags = hasStrictFlags
    ? (fsConsts.O_RDONLY || 0) | fsConsts.O_NOFOLLOW | fsConsts.O_DIRECTORY
    : null
  let procFdSupported = null

  function safeClose(fd) {
    if (fd === null || fd === undefined) return
    try {
      fsOps.closeSync(fd)
    } catch (err) {
      logger.debug('safe-dir-scan close failed:', err?.message || err)
    }
  }

  function sameDirIdentity(a, b) {
    if (!a || !b) return false
    return a.dev === b.dev && a.ino === b.ino
  }

  // /proc/self/fd must resolve an open fd back to the same directory, or nothing here is safe to run.
  function checkProcFdSupport() {
    if (openDirFlags === null) return false
    if (procFdSupported !== null) return procFdSupported
    let probeFd = null
    try {
      probeFd = fsOps.openSync('/proc/self/fd', openDirFlags)
      const fdStat = fsOps.fstatSync(probeFd)
      const dotStat = fsOps.lstatSync(`/proc/self/fd/${probeFd}/.`)
      if (!fdStat.isDirectory() || !dotStat.isDirectory() || !sameDirIdentity(fdStat, dotStat)) {
        procFdSupported = false
        return false
      }
      fsOps.readdirSync(`/proc/self/fd/${probeFd}`, { withFileTypes: true })
      procFdSupported = true
    } catch (err) {
      logger.debug('safe-dir-scan /proc/self/fd unavailable:', err?.message || err)
      procFdSupported = false
    } finally {
      safeClose(probeFd)
    }
    return procFdSupported
  }

  function openChildDirFd(parentFd, name) {
    if (!name || name === '.' || name === '..' || name.includes('/')) {
      return { fd: null, code: 'EINVAL' }
    }
    try {
      return { fd: fsOps.openSync(`/proc/self/fd/${parentFd}/${name}`, openDirFlags), code: null }
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan child open failed:', err?.code || err?.message || err)
      }
      return { fd: null, code: err?.code || 'EIO' }
    }
  }

  function openAnchoredDir(dirPath) {
    if (!checkProcFdSupport()) return { available: false, fd: null, stat: null }
    if (!dirPath || typeof dirPath !== 'string') return { available: true, fd: null, stat: null }
    const abs = resolve(dirPath)
    let fd = null
    try {
      fd = fsOps.openSync(abs, openDirFlags)
      const st = fsOps.fstatSync(fd)
      if (!st.isDirectory()) {
        safeClose(fd)
        return { available: true, fd: null, stat: null }
      }
      return { available: true, fd, stat: st }
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan open failed:', err?.code || err?.message || err)
      }
      safeClose(fd)
      return { available: true, fd: null, stat: null }
    }
  }

  function readFdEntries(fd) {
    try {
      return fsOps.readdirSync(`/proc/self/fd/${fd}`, { withFileTypes: true })
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan readdir failed:', err?.message || err)
      }
      return []
    }
  }

  function lstatFdChild(fd, name) {
    if (!name || name === '.' || name === '..' || name.includes('/')) return null
    try {
      return fsOps.lstatSync(`/proc/self/fd/${fd}/${name}`)
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan child lstat failed:', err?.message || err)
      }
      return null
    }
  }

  function walkOpenFd(fd, maxDepth = 8, depth = 0) {
    if (depth > maxDepth) return { bytes: 0, files: 0 }
    let bytes = 0
    let files = 0
    for (const ent of readFdEntries(fd)) {
      if (!ent?.name || ent.name === '.' || ent.name === '..' || ent.name.includes('/')) continue
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        const { fd: childFd } = openChildDirFd(fd, ent.name)
        if (childFd === null) continue
        try {
          const sub = walkOpenFd(childFd, maxDepth, depth + 1)
          bytes += sub.bytes
          files += sub.files
        } finally {
          safeClose(childFd)
        }
      } else {
        const st = lstatFdChild(fd, ent.name)
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        bytes += st.size || 0
        files++
      }
    }
    return { bytes, files }
  }

  function safeDirStats(dirPath, maxDepth = 8) {
    const opened = openAnchoredDir(dirPath)
    if (!opened.available) return { available: false, bytes: 0, files: 0 }
    if (opened.fd === null) return { available: true, bytes: 0, files: 0 }
    try {
      return { available: true, ...walkOpenFd(opened.fd, maxDepth, 0) }
    } finally {
      safeClose(opened.fd)
    }
  }

  function measureDirectChild(parentFd, ent, activeStat) {
    if (!ent?.name || ent.name === '.' || ent.name === '..' || ent.name.includes('/')) return null
    if (ent.isSymbolicLink()) return null
    if (!ent.isDirectory()) {
      const st = lstatFdChild(parentFd, ent.name)
      if (!st || st.isSymbolicLink() || !st.isFile()) return null
      return { name: ent.name, active: false, bytes: st.size || 0, files: 1 }
    }
    const { fd: childFd } = openChildDirFd(parentFd, ent.name)
    if (childFd === null) return null
    try {
      const childStat = fsOps.fstatSync(childFd)
      if (!childStat.isDirectory()) return null
      const sub = walkOpenFd(childFd, 8, 0)
      return {
        name: ent.name,
        active: Boolean(activeStat && sameDirIdentity(childStat, activeStat)),
        bytes: sub.bytes,
        files: sub.files
      }
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan child stat failed:', err?.message || err)
      }
      return null
    } finally {
      safeClose(childFd)
    }
  }

  function listDirectSubdirs(parentDir, activePath = null) {
    const parent = openAnchoredDir(parentDir)
    if (!parent.available) return { available: false, entries: [] }
    if (parent.fd === null) return { available: true, entries: [] }

    let activeStat = null
    if (activePath) {
      const activeOpened = openAnchoredDir(activePath)
      if (activeOpened.fd !== null) {
        activeStat = activeOpened.stat
        safeClose(activeOpened.fd)
      }
    }

    const out = []
    try {
      for (const ent of readFdEntries(parent.fd)) {
        const item = measureDirectChild(parent.fd, ent, activeStat)
        if (item) out.push(item)
      }
    } finally {
      safeClose(parent.fd)
    }
    out.sort((a, b) => b.bytes - a.bytes)
    return { available: true, entries: out }
  }

  function scanDbDir(storage) {
    const stats = {
      available: false,
      totalBytes: 0,
      blobFileBytes: 0,
      blobFileCount: 0,
      sstBytes: 0,
      sstCount: 0,
      walBytes: 0,
      walCount: 0,
      otherBytes: 0,
      otherCount: 0
    }
    if (!checkProcFdSupport()) return stats
    stats.available = true

    const storageOpened = openAnchoredDir(storage)
    if (storageOpened.fd === null) return stats

    let corestoreFd = null
    let dbFd = null
    try {
      const cs = openChildDirFd(storageOpened.fd, 'corestore')
      if (cs.fd === null) return stats
      corestoreFd = cs.fd
      const db = openChildDirFd(corestoreFd, 'db')
      if (db.fd === null) return stats
      dbFd = db.fd

      for (const ent of readFdEntries(dbFd)) {
        if (!ent?.name || ent.name === '.' || ent.name === '..' || ent.name.includes('/')) continue
        if (ent.isSymbolicLink()) continue
        const st = lstatFdChild(dbFd, ent.name)
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        const size = st.size || 0
        stats.totalBytes += size
        if (ent.name.endsWith('.blob')) {
          stats.blobFileBytes += size
          stats.blobFileCount++
        } else if (ent.name.endsWith('.sst')) {
          stats.sstBytes += size
          stats.sstCount++
        } else if (ent.name.endsWith('.log')) {
          stats.walBytes += size
          stats.walCount++
        } else {
          stats.otherBytes += size
          stats.otherCount++
        }
      }
    } finally {
      safeClose(dbFd)
      safeClose(corestoreFd)
      safeClose(storageOpened.fd)
    }
    return stats
  }

  return { isSupported: checkProcFdSupport, safeDirStats, listDirectSubdirs, scanDbDir }
}

const defaultScanner = createDirScanner()
export const isDirScanSupported = defaultScanner.isSupported
export const safeDirStats = defaultScanner.safeDirStats
export const listDirectSubdirs = defaultScanner.listDirectSubdirs
export const scanDbDir = defaultScanner.scanDbDir

/** Bytes of the regular files at [path] and below it, without following symlinks. Works on every platform. */
export function dirBytesSafe(path) {
  let names
  try {
    const stat = lstatSync(path)
    if (stat.isFile()) return stat.size
    if (!stat.isDirectory()) return 0
    names = readdirSync(path)
  } catch (err) {
    if (!IGNORABLE_FS_CODES.has(err?.code)) {
      logger.debug('safe-dir-scan size failed:', err?.code || err?.message || err)
    }
    return 0
  }
  return names.reduce((bytes, name) => bytes + dirBytesSafe(join(path, name)), 0)
}

/**
 * Deletes regular files and real subdirectories inside [dir] without following symlinks
 * and without removing [dir] itself. Returns total bytes of regular files deleted.
 */
export function purgeDirContentsSafe(dir, maxDepth = 8) {
  if (!dir || typeof dir !== 'string') return 0
  let rootStat
  try {
    rootStat = lstatSync(dir)
  } catch (err) {
    if (!IGNORABLE_FS_CODES.has(err?.code)) {
      logger.debug('safe-dir-scan purge stat failed:', err?.code || err?.message || err)
    }
    return 0
  }
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return 0

  function walkAndDelete(currentDir, depth) {
    if (depth > maxDepth) return 0
    let entries
    try {
      entries = readdirSync(currentDir)
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan purge readdir failed:', err?.code || err?.message || err)
      }
      return 0
    }
    let freed = 0
    for (const name of entries) {
      if (!name || name === '.' || name === '..') continue
      const full = join(currentDir, name)
      let st
      try {
        st = lstatSync(full)
      } catch (err) {
        if (!IGNORABLE_FS_CODES.has(err?.code)) {
          logger.debug('safe-dir-scan purge child stat failed:', err?.code || err?.message || err)
        }
        continue
      }
      if (st.isSymbolicLink()) continue
      if (st.isFile()) {
        try {
          unlinkSync(full)
          freed += Number(st.size) || 0
        } catch (err) {
          if (!IGNORABLE_FS_CODES.has(err?.code)) {
            logger.debug('safe-dir-scan purge unlink failed:', err?.code || err?.message || err)
          }
        }
      } else if (st.isDirectory()) {
        freed += walkAndDelete(full, depth + 1)
        try {
          rmSync(full, { recursive: false, force: true })
        } catch (err) {
          if (!IGNORABLE_FS_CODES.has(err?.code)) {
            logger.debug('safe-dir-scan purge rmdir failed:', err?.code || err?.message || err)
          }
        }
      }
    }
    return freed
  }

  return walkAndDelete(dir, 0)
}
