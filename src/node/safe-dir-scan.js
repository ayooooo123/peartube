import {
  constants as fsConstants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { logger } from '#logger'

const ALLOWED_ROOT_SYMLINKS = {
  darwin: { '/var': 'private/var', '/tmp': 'private/tmp', '/etc': 'private/etc' },
  linux: { '/home': 'var/home' }
}

const OPEN_DIR_FLAGS =
  (fsConstants?.O_RDONLY || 0) | (fsConstants?.O_NOFOLLOW || 0) | (fsConstants?.O_DIRECTORY || 0)

const DEFAULT_FS = {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
  platform: process.platform
}

const IGNORABLE_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])

export function createDirScanner(overrides = {}) {
  const fsOps = { ...DEFAULT_FS, ...overrides }
  const platform = fsOps.platform || process.platform
  let procFdSupported = null

  function tryLstat(path) {
    try {
      return fsOps.lstatSync(path)
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('storage-breakdown lstat failed:', path, err?.message || err)
      }
      return null
    }
  }

  function tryRealpath(path) {
    try {
      return fsOps.realpathSync(path)
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('storage-breakdown realpath failed:', path, err?.message || err)
      }
      return null
    }
  }

  function isAllowedSystemRootSymlink(cur) {
    const allowed = ALLOWED_ROOT_SYMLINKS[platform]
    const expected = allowed?.[cur]
    if (!expected) return false
    const real = tryRealpath(cur)
    return real === `/${expected}`
  }

  function hasUnsafeSymlinkPath(targetPath) {
    let cur = resolve(targetPath)
    const leaf = tryLstat(cur)
    if (!leaf || leaf.isSymbolicLink() || !leaf.isDirectory()) return true
    while (true) {
      const parent = dirname(cur)
      if (parent === cur) break
      cur = parent
      const st = tryLstat(cur)
      if (!st) return true
      if (st.isSymbolicLink()) {
        if (dirname(cur) !== sep || !isAllowedSystemRootSymlink(cur)) return true
      } else if (!st.isDirectory()) {
        return true
      }
    }
    return false
  }

  function sameDirIdentity(a, b) {
    if (!a || !b) return false
    if (!a.isDirectory() || !b.isDirectory()) return false
    if (a.dev === undefined || b.dev === undefined || a.ino === undefined || b.ino === undefined) {
      return false
    }
    return a.dev === b.dev && a.ino === b.ino
  }

  function safeClose(fd) {
    try {
      fsOps.closeSync(fd)
    } catch (err) {
      logger.debug('storage-breakdown closeSync failed:', err?.message || err)
    }
  }

  function probeProcFd(fd, expectedStat) {
    if (procFdSupported !== null) return procFdSupported
    if (platform !== 'linux') {
      procFdSupported = false
      return false
    }
    try {
      const procPath = `/proc/self/fd/${fd}`
      const st = fsOps.lstatSync(procPath)
      // On Linux /proc/self/fd/<fd> is a magic symlink; readdirSync opens the kernel inode directly.
      fsOps.readdirSync(procPath, { withFileTypes: true })
      procFdSupported = Boolean(st) && Boolean(expectedStat)
    } catch (err) {
      logger.debug('storage-breakdown /proc/self/fd unavailable:', err?.message || err)
      procFdSupported = false
    }
    return procFdSupported
  }

  function openVerifiedRoot(dirPath) {
    if (!dirPath) return null
    const absPath = resolve(dirPath)
    if (hasUnsafeSymlinkPath(absPath)) return null
    const pre = tryLstat(absPath)
    if (!pre || pre.isSymbolicLink() || !pre.isDirectory()) return null
    let fd = null
    try {
      fd = fsOps.openSync(absPath, OPEN_DIR_FLAGS)
      const meta = fsOps.fstatSync(fd)
      const realPath = tryRealpath(absPath)
      if (!sameDirIdentity(pre, meta) || !realPath) {
        safeClose(fd)
        return null
      }
      const post = tryLstat(absPath)
      if (!post || post.isSymbolicLink() || !sameDirIdentity(post, meta)) {
        safeClose(fd)
        return null
      }
      return { fd, path: absPath, realPath, stat: meta, useProcFd: probeProcFd(fd, meta) }
    } catch (err) {
      if (fd !== null) safeClose(fd)
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('storage-breakdown openRoot failed:', absPath, err?.message || err)
      }
      return null
    }
  }

  function dirAccessBase(handle) {
    return handle.useProcFd ? `/proc/self/fd/${handle.fd}` : handle.path
  }

  function isHandleStillValid(handle) {
    if (handle.useProcFd) return true
    const cur = tryLstat(handle.path)
    if (!cur || cur.isSymbolicLink() || !sameDirIdentity(cur, handle.stat)) return false
    const curReal = tryRealpath(handle.path)
    return curReal === handle.realPath
  }

  function openVerifiedSubdir(parent, name) {
    if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) {
      return null
    }
    const base = dirAccessBase(parent)
    const childAccessPath = join(base, name)
    const childLogicalPath = join(parent.path, name)
    const childRealPath = join(parent.realPath, name)
    const pre = tryLstat(childAccessPath)
    if (!pre || pre.isSymbolicLink() || !pre.isDirectory()) return null
    let fd = null
    try {
      fd = fsOps.openSync(childAccessPath, OPEN_DIR_FLAGS)
      const meta = fsOps.fstatSync(fd)
      if (!sameDirIdentity(pre, meta) || !isHandleStillValid(parent)) {
        safeClose(fd)
        return null
      }
      const post = tryLstat(childAccessPath)
      if (!post || post.isSymbolicLink() || !sameDirIdentity(post, meta)) {
        safeClose(fd)
        return null
      }
      if (!parent.useProcFd && tryRealpath(childLogicalPath) !== childRealPath) {
        safeClose(fd)
        return null
      }
      return {
        fd,
        path: childLogicalPath,
        realPath: childRealPath,
        stat: meta,
        useProcFd: parent.useProcFd
      }
    } catch (err) {
      if (fd !== null) safeClose(fd)
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('storage-breakdown openSubdir failed:', childLogicalPath, err?.message || err)
      }
      return null
    }
  }

  function readHandleEntries(handle) {
    const base = dirAccessBase(handle)
    if (!isHandleStillValid(handle)) return null
    let entries
    try {
      entries = fsOps.readdirSync(base, { withFileTypes: true })
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('storage-breakdown readdir failed:', handle.path, err?.message || err)
      }
      return null
    }
    if (!isHandleStillValid(handle)) return null
    return entries
  }

  function walkOpenDir(handle, maxDepth = 8, depth = 0) {
    if (depth > maxDepth) return { bytes: 0, files: 0 }
    const entries = readHandleEntries(handle)
    if (!entries) return { bytes: 0, files: 0 }
    const base = dirAccessBase(handle)
    let bytes = 0
    let files = 0
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        const child = openVerifiedSubdir(handle, ent.name)
        if (!child) continue
        try {
          const sub = walkOpenDir(child, maxDepth, depth + 1)
          bytes += sub.bytes
          files += sub.files
        } finally {
          safeClose(child.fd)
        }
      } else if (ent.isFile()) {
        const st = tryLstat(join(base, ent.name))
        if (!isHandleStillValid(handle)) return { bytes: 0, files: 0 }
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        bytes += st.size
        files++
      }
    }
    if (!isHandleStillValid(handle)) return { bytes: 0, files: 0 }
    return { bytes, files }
  }

  function safeDirStats(dirPath, maxDepth = 8) {
    const root = openVerifiedRoot(dirPath)
    if (!root) return { bytes: 0, files: 0 }
    try {
      return walkOpenDir(root, maxDepth, 0)
    } finally {
      safeClose(root.fd)
    }
  }

  function measureDirectChild(root, base, activeRoot, activePath, ent) {
    if (ent.isSymbolicLink()) return { item: null, invalid: false }
    if (ent.isDirectory()) {
      const child = openVerifiedSubdir(root, ent.name)
      if (!child) return { item: null, invalid: false }
      try {
        const { bytes, files } = walkOpenDir(child, 8, 0)
        const item = { name: ent.name, bytes, files }
        if (activePath !== null) {
          item.active = Boolean(activeRoot && sameDirIdentity(child.stat, activeRoot.stat))
        }
        return { item, invalid: false }
      } finally {
        safeClose(child.fd)
      }
    }
    if (!ent.isFile()) return { item: null, invalid: false }
    const st = tryLstat(join(base, ent.name))
    if (!isHandleStillValid(root)) return { item: null, invalid: true }
    if (!st || st.isSymbolicLink() || !st.isFile()) return { item: null, invalid: false }
    return { item: { name: ent.name, bytes: st.size, files: 1 }, invalid: false }
  }

  function listDirectSubdirs(parentDir, activePath = null) {
    const root = openVerifiedRoot(parentDir)
    if (!root) return []
    const activeRoot = activePath ? openVerifiedRoot(activePath) : null
    try {
      const entries = readHandleEntries(root)
      if (!entries) return []
      const base = dirAccessBase(root)
      const out = []
      for (const ent of entries) {
        const { item, invalid } = measureDirectChild(root, base, activeRoot, activePath, ent)
        if (invalid) return []
        if (item) out.push(item)
      }
      if (!isHandleStillValid(root)) return []
      return out.sort((a, b) => b.bytes - a.bytes)
    } finally {
      if (activeRoot) safeClose(activeRoot.fd)
      safeClose(root.fd)
    }
  }

  function scanDbDir(storage) {
    const empty = {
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
    const root = openVerifiedRoot(storage)
    if (!root) return empty
    let cs = null
    let db = null
    try {
      cs = openVerifiedSubdir(root, 'corestore')
      if (!cs) return empty
      db = openVerifiedSubdir(cs, 'db')
      if (!db) return empty
      const entries = readHandleEntries(db)
      if (!entries) return empty
      const base = dirAccessBase(db)
      const out = { ...empty }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue
        const st = tryLstat(join(base, ent.name))
        if (!isHandleStillValid(db)) return empty
        if (!st || st.isSymbolicLink() || !st.isFile()) continue
        const size = st.size
        out.totalBytes += size
        if (ent.name.endsWith('.blob')) {
          out.blobFileBytes += size
          out.blobFileCount++
        } else if (ent.name.endsWith('.sst')) {
          out.sstBytes += size
          out.sstCount++
        } else if (ent.name.endsWith('.log')) {
          out.walBytes += size
          out.walCount++
        } else {
          out.otherBytes += size
          out.otherCount++
        }
      }
      return isHandleStillValid(db) ? out : empty
    } finally {
      if (db) safeClose(db.fd)
      if (cs) safeClose(cs.fd)
      safeClose(root.fd)
    }
  }

  return { safeDirStats, listDirectSubdirs, scanDbDir }
}

const defaultScanner = createDirScanner()
export const safeDirStats = defaultScanner.safeDirStats
export const listDirectSubdirs = defaultScanner.listDirectSubdirs
export const scanDbDir = defaultScanner.scanDbDir
