import {
  constants as fsConstants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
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

function tryLstat(path) {
  try {
    return lstatSync(path)
  } catch (err) {
    if (err?.code !== 'ENOENT')
      logger.debug('storage-breakdown lstat failed:', path, err?.message || err)
    return null
  }
}

function tryRealpath(path) {
  try {
    return realpathSync(path)
  } catch (err) {
    if (err?.code !== 'ENOENT')
      logger.debug('storage-breakdown realpath failed:', path, err?.message || err)
    return null
  }
}

function isAllowedSystemRootSymlink(cur) {
  const expected = ALLOWED_ROOT_SYMLINKS[process.platform]?.[cur]
  if (!expected) return false
  try {
    return readlinkSync(cur).replace(/^\/+/, '') === expected
  } catch {
    return false
  }
}

export function hasUnsafeSymlinkPath(targetPath) {
  if (!targetPath) return true
  const abs = resolve(targetPath)
  const leaf = tryLstat(abs)
  if (!leaf || leaf.isSymbolicLink()) return true
  let cur = dirname(abs)
  while (cur && cur !== dirname(cur)) {
    const st = tryLstat(cur)
    if (!st) return true
    if (st.isSymbolicLink()) {
      const parent = dirname(cur)
      if (parent !== dirname(parent) || !isAllowedSystemRootSymlink(cur)) return true
    } else if (!st.isDirectory()) {
      return true
    }
    cur = dirname(cur)
  }
  return false
}

function isInsideRoot(realPath, rootReal) {
  const prefix = rootReal.endsWith(sep) ? rootReal : rootReal + sep
  return realPath === rootReal || realPath.startsWith(prefix)
}

function sameDirIdentity(a, b) {
  return Boolean(a && b && a.dev === b.dev && a.ino === b.ino && a.real === b.real)
}

function verifyDir(cur, rootReal = null) {
  if (hasUnsafeSymlinkPath(cur)) return null
  const pre = tryLstat(cur)
  if (!pre || pre.isSymbolicLink() || !pre.isDirectory()) return null
  const real = tryRealpath(cur)
  if (!real || (rootReal && !isInsideRoot(real, rootReal))) return null
  let fd = -1
  try {
    fd = openSync(cur, OPEN_DIR_FLAGS)
    const opened = fstatSync(fd)
    if (!opened.isDirectory() || opened.dev !== pre.dev || opened.ino !== pre.ino) return null
    return { dev: opened.dev, ino: opened.ino, real }
  } catch (err) {
    if (err?.code !== 'ENOENT')
      logger.debug('storage-breakdown dir open failed:', cur, err?.message || err)
    return null
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
      } catch (err) {
        logger.debug('storage-breakdown dir close failed:', cur, err?.message || err)
      }
    }
  }
}

function readVerifiedDir(cur, rootReal, opts) {
  const before = verifyDir(cur, rootReal)
  if (!before) return null
  let entries
  try {
    entries = opts ? readdirSync(cur, opts) : readdirSync(cur)
  } catch (err) {
    if (err?.code !== 'ENOENT')
      logger.debug('storage-breakdown readdir failed:', cur, err?.message || err)
    return null
  }
  const after = verifyDir(cur, rootReal)
  if (!sameDirIdentity(before, after)) return null
  return { entries, meta: before }
}

export function safeDirStats(dir, maxDepth = 6) {
  let bytes = 0
  let files = 0
  const root = verifyDir(dir)
  if (!root) return { bytes, files }
  const walk = (cur, depth) => {
    if (depth > maxDepth) return
    const res = readVerifiedDir(cur, root.real, { withFileTypes: true })
    if (!res) return
    let dirBytes = 0
    let dirFiles = 0
    const childDirs = []
    for (const ent of res.entries) {
      if (ent.isSymbolicLink()) continue
      const full = join(cur, ent.name)
      const st = tryLstat(full)
      if (!st || st.isSymbolicLink()) continue
      if (st.isDirectory()) childDirs.push(full)
      else if (st.isFile()) {
        dirBytes += st.size
        dirFiles++
      }
    }
    if (!sameDirIdentity(res.meta, verifyDir(cur, root.real))) return
    bytes += dirBytes
    files += dirFiles
    for (const child of childDirs) walk(child, depth + 1)
  }
  walk(dir, 0)
  return { bytes, files }
}

export function listDirectSubdirs(parentDir, activeDir = null) {
  const root = verifyDir(parentDir)
  if (!root) return []
  const res = readVerifiedDir(parentDir, root.real, { withFileTypes: true })
  if (!res) return []
  const activeReal = activeDir && !hasUnsafeSymlinkPath(activeDir) ? tryRealpath(activeDir) : null
  const out = []
  for (const ent of res.entries) {
    if (ent.isSymbolicLink()) continue
    const full = join(parentDir, ent.name)
    const st = tryLstat(full)
    if (!st || st.isSymbolicLink()) continue
    if (!st.isDirectory() && !st.isFile()) continue
    const isDir = st.isDirectory()
    const childMeta = isDir ? verifyDir(full, root.real) : null
    if (isDir && !childMeta) continue
    const { bytes, files } = isDir ? safeDirStats(full) : { bytes: st.size, files: 1 }
    const active = activeReal ? { active: Boolean(childMeta && childMeta.real === activeReal) } : {}
    out.push({ name: ent.name, ...active, bytes, files })
  }
  if (!sameDirIdentity(res.meta, verifyDir(parentDir, root.real))) return []
  out.sort((a, b) => b.bytes - a.bytes)
  return out
}

export function scanDbDir(storage) {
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
  const root = verifyDir(storage)
  if (!root) return empty
  const dbDir = join(storage, 'corestore', 'db')
  const res = readVerifiedDir(dbDir, root.real, { withFileTypes: true })
  if (!res) return empty
  const out = { ...empty }
  for (const ent of res.entries) {
    if (ent.isSymbolicLink()) continue
    const name = ent.name
    const st = tryLstat(join(dbDir, name))
    if (!st || st.isSymbolicLink() || !st.isFile()) continue
    const size = st.size
    out.totalBytes += size
    if (name.endsWith('.blob')) {
      out.blobFileBytes += size
      out.blobFileCount++
    } else if (name.endsWith('.sst')) {
      out.sstBytes += size
      out.sstCount++
    } else if (name.endsWith('.log')) {
      out.walBytes += size
      out.walCount++
    } else {
      out.otherBytes += size
      out.otherCount++
    }
  }
  return sameDirIdentity(res.meta, verifyDir(dbDir, root.real)) ? out : empty
}
