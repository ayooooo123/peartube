import {
  constants as fsConstants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync
} from 'node:fs'
import { resolve } from 'node:path'
import { logger } from '#logger'

const ALLOWED_SYSTEM_SYMLINKS = {
  linux: {
    '/home': 'var/home',
    '/data/data': 'data/user/0',
    '/data/user/0': 'data/data'
  },
  darwin: {
    '/var': 'private/var',
    '/tmp': 'private/tmp',
    '/etc': 'private/etc'
  }
}

const DEFAULT_FS = {
  constants: fsConstants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  platform: process.platform
}

const IGNORABLE_FS_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'])

export function createDirScanner(overrides = {}) {
  const fsOps = { ...DEFAULT_FS, ...overrides }
  const platform = fsOps.platform || process.platform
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

  function openRootFd() {
    if (openDirFlags === null) return null
    try {
      return fsOps.openSync('/', openDirFlags)
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan root open failed:', err?.message || err)
      }
      return null
    }
  }

  function checkProcFdSupport() {
    if (openDirFlags === null) return false
    if (procFdSupported !== null) return procFdSupported
    const rootFd = openRootFd()
    if (rootFd === null) {
      procFdSupported = false
      return false
    }
    try {
      const fdStat = fsOps.fstatSync(rootFd)
      const dotStat = fsOps.lstatSync(`/proc/self/fd/${rootFd}/.`)
      if (!fdStat.isDirectory() || !dotStat.isDirectory() || !sameDirIdentity(fdStat, dotStat)) {
        procFdSupported = false
        return false
      }
      fsOps.readdirSync(`/proc/self/fd/${rootFd}`, { withFileTypes: true })
      procFdSupported = true
    } catch (err) {
      logger.debug('safe-dir-scan /proc/self/fd unavailable:', err?.message || err)
      procFdSupported = false
    } finally {
      safeClose(rootFd)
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

  function resolveAllowedSystemSymlink(parentFd, curPath, seg) {
    const allowedMap = ALLOWED_SYSTEM_SYMLINKS[platform]
    const fullPath = `${curPath}/${seg}`
    const expectedTarget = allowedMap?.[fullPath]
    if (!expectedTarget) return null
    try {
      const rawTarget = String(fsOps.readlinkSync(`/proc/self/fd/${parentFd}/${seg}`) || '')
      const normalized = rawTarget.replace(/^\/+/, '').replace(/\/+$/, '')
      return normalized === expectedTarget ? expectedTarget.split('/') : null
    } catch (err) {
      if (!IGNORABLE_FS_CODES.has(err?.code)) {
        logger.debug('safe-dir-scan readlink failed:', err?.message || err)
      }
      return null
    }
  }

  function openAnchoredDir(dirPath) {
    if (!checkProcFdSupport()) return { available: false, fd: null, stat: null }
    if (!dirPath || typeof dirPath !== 'string') return { available: true, fd: null, stat: null }
    const abs = resolve(dirPath)
    if (!abs.startsWith('/')) return { available: true, fd: null, stat: null }

    let curFd = openRootFd()
    if (curFd === null) return { available: false, fd: null, stat: null }
    let curPath = ''
    let hopped = 0
    const queue = abs.split('/').filter(Boolean)

    while (queue.length > 0) {
      const seg = queue.shift()
      if (!seg || seg === '.' || seg === '..') {
        safeClose(curFd)
        return { available: true, fd: null, stat: null }
      }
      const { fd: nextFd, code } = openChildDirFd(curFd, seg)
      if (nextFd !== null) {
        safeClose(curFd)
        curFd = nextFd
        curPath = `${curPath}/${seg}`
        continue
      }
      if ((code === 'ELOOP' || code === 'ENOTDIR') && hopped < 1) {
        const redirectSegments = resolveAllowedSystemSymlink(curFd, curPath, seg)
        if (redirectSegments) {
          safeClose(curFd)
          curFd = openRootFd()
          if (curFd === null) return { available: false, fd: null, stat: null }
          curPath = ''
          hopped++
          queue.unshift(...redirectSegments)
          continue
        }
      }
      safeClose(curFd)
      return { available: true, fd: null, stat: null }
    }

    try {
      const st = fsOps.fstatSync(curFd)
      if (!st.isDirectory()) {
        safeClose(curFd)
        return { available: true, fd: null, stat: null }
      }
      return { available: true, fd: curFd, stat: st }
    } catch (err) {
      logger.debug('safe-dir-scan fstat failed:', err?.message || err)
      safeClose(curFd)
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
