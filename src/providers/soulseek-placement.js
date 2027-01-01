import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import process from 'node:process'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import b4a from 'b4a'
import { ID } from '../protocol.js'
import { ALBUM_PIN, freePath, freePaths, noteMirrored } from './staging.js'
import { syncParentDir, writeJsonState } from '../state-file.js'
import { logger } from '#logger'

const PART_DIR_PREFIX = '.slsk-part-'
const PART_DIR_NAME = /^\.slsk-part-[A-Za-z0-9]{6}$/
const PART_NAME_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const PART_OWNER = 'owner'
const PART_FILE = 'part'
const PART_INTO = 'into'

// A cross-volume copy changes inode. Record its content before publishing the copy.
function copyDigest(path) {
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
function fileIdentity(path) {
  try {
    return identityAt(path)
  } catch {
    return undefined
  }
}

function stampAt(path) {
  const st = lstatSync(path)
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
}

// An in-place edit preserves the inode, so check the digest and reject edits during the read.
function holdsCopy(path, sha256) {
  if (typeof sha256 !== 'string') return false
  const before = stampAt(path)
  return copyDigest(path) === sha256 && stampAt(path) === before
}

// Once an edit invalidates a claim, never reclaim that file by inode alone.
function heldByPlan(p, planned) {
  if (typeof p.identity !== 'string' || identityAt(planned) !== p.identity) return false
  if (holdsCopy(planned, p.sha256)) return true
  delete p.identity
  return false
}

function identityAt(path) {
  if (process.platform === 'win32') return undefined
  const st = found(() => lstatSync(path))
  if (!st?.isFile() || !Number.isSafeInteger(st.dev) || !Number.isSafeInteger(st.ino))
    return undefined
  return `${st.dev}:${st.ino}`
}

// Only ENOENT proves absence. I/O failures must leave the recovery record intact.
function found(read) {
  try {
    return read()
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

function isThere(path) {
  return found(() => statSync(path)) !== null
}

function planRoot(placing) {
  const root = placing[0]?.root
  return typeof root === 'string' ? resolve(root) : null
}

function hasEntries(path) {
  try {
    return readdirSync(path).length > 0
  } catch {
    return false
  }
}

function setIdentity(p, identity) {
  if (identity) p.identity = identity
  else delete p.identity
}

// Publish without replacing a racing file. Cross-device copies keep a recovery note until listed.
export function moveIntoPlace(from, to, partDir, link = linkSync) {
  const free = () => {
    if (isThere(to))
      throw Object.assign(new Error(`${basename(to)} is already in the folder`), { code: 'EEXIST' })
  }
  free()
  // A link, unlike a rename, fails on a file that appears at `to` after the check.
  let linked = true
  try {
    link(from, to)
  } catch (err) {
    if (err?.code === 'EEXIST') free()
    linked = false
    logger.debug(
      `soulseek link of ${basename(from)} failed, copying it instead:`,
      err?.message || err
    )
  }
  if (linked) return rmSync(from, { force: true })
  const part = join(partDir, PART_FILE)
  const into = join(partDir, PART_INTO)
  if (isThere(into))
    throw Object.assign(new Error('an earlier move in the temp folder has not finished'), {
      code: 'EEXIST'
    })
  copyFileSync(from, part)
  syncFile(part)
  free()
  const note = {
    from: resolve(from),
    to: resolve(to),
    size: statSync(part).size,
    sha256: copyDigest(part)
  }
  writeFileSync(into, JSON.stringify(note))
  // A direct copy would expose incomplete media to the scanner: the whole, synced copy is linked, or renamed.
  // Only a failed link takes the fallback: a part that does not go after a link keeps its note for the restart.
  let published = false
  try {
    linkSync(part, to)
    published = true
  } catch (err) {
    // Without hard links, reserve the destination exclusively and verify it before renaming.
    if (!['EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'EPERM'].includes(err?.code)) throw err
    let ours = true
    try {
      closeSync(openSync(to, 'wx'))
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
      ours = false
    }
    if (ours) {
      const reserved = { ...note, reserved: true, reservedIdentity: fileIdentity(to) }
      writeFileSync(into, JSON.stringify(reserved))
      syncFile(into)
      // The name may have changed hands while the note synced.
      ours = holdsReservation(reserved)
    }
    if (!ours) {
      // The note goes first: a note without its part copy says that the copy landed.
      rmSync(into, { force: true })
      rmSync(part, { force: true })
      throw Object.assign(new Error(`${basename(to)} is already in the folder`), { code: 'EEXIST' })
    }
    try {
      renameSync(part, to)
    } catch (err) {
      if (err?.code !== 'EXDEV') throw err
      rmSync(to)
      throw new Error(`the temp folder is on another drive than ${dirname(to)}`)
    }
    syncParentDir(dirname(to))
  }
  if (published) rmSync(part)
  rmSync(from, { force: true })
}

function holdsReservation(note) {
  const st = found(() => lstatSync(note.to))
  return (
    !!st?.isFile() &&
    st.size === 0 &&
    (!note.reservedIdentity || identityAt(note.to) === note.reservedIdentity)
  )
}

function syncFile(path) {
  const fd = openSync(path, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// A crash must never leave an unlisted copy without its recovery note.
export function listPlaced(dir, name, partDir) {
  noteMirrored(dir, [name])
  rmSync(join(partDir, PART_INTO), { force: true })
}

export function writeSidecar(file, text) {
  if (!isThere(`${file}.json`)) writeJsonState(`${file}.json`, JSON.parse(text), { spaces: 0 })
}

export function cleanupDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true })
    // ast-grep-ignore: js-no-empty-catch -- best-effort removal of temp staging directory
  } catch {}
}

export function createPlacement({ storage, stagingRoot, saveJobs, moveFile }) {
  function placeDownloads(
    job,
    workDir,
    finalAlbumDir,
    downloaded,
    { single, callerRelease, callerId, placed }
  ) {
    mkdirSync(finalAlbumDir, { recursive: true })
    // Without a list a pinned folder treats unrelated files as mirrored.
    noteMirrored(finalAlbumDir, [])
    const pinPath = join(finalAlbumDir, ALBUM_PIN)
    if (callerRelease)
      writeFileSync(
        pinPath,
        JSON.stringify({
          release: callerRelease,
          ...(single ? { title: single.albumTitle } : {})
        }) + '\n'
      )
    else if (single && !existsSync(pinPath))
      writeFileSync(
        pinPath,
        JSON.stringify({ release: single.release, title: single.albumTitle }) + '\n'
      )
    const sidecar =
      downloaded.length === 1 && !single && !callerRelease && callerId && ID.test(callerId)
        ? JSON.stringify({ id: callerId, title: job.title })
        : null
    const dsts = freePaths(
      finalAlbumDir,
      downloaded.map((d) => (single ? single.file : d.name))
    )
    // Persist the whole plan, including its original mount, before moving the first file.
    const placing = downloaded.map((d, i) => {
      const p = {
        from: basename(d.tmpPath),
        to: relative(stagingRoot, dsts[i]),
        root: resolve(stagingRoot),
        ...(sidecar ? { sidecar } : {}),
        // A restart verifies identity and content before claiming a file.
        sha256: copyDigest(d.tmpPath)
      }
      setIdentity(p, fileIdentity(d.tmpPath))
      return p
    })
    // Save the plan and saved status atomically to prevent a second download.
    recordPartDir(job, stagingRoot, { placing, phase: 'importing', saved: true })
    try {
      for (const [i, d] of downloaded.entries()) {
        const dst = dsts[i]
        placed.add(basename(dst))
        moveFile(d.tmpPath, dst, job.partDir.dir)
        // A cross-device move changes inode.
        setIdentity(job.placing[i], fileIdentity(dst))
        // Write the sidecar before listing clears the recovery note.
        if (sidecar) writeSidecar(dst, sidecar)
        listPlaced(finalAlbumDir, basename(dst), job.partDir.dir)
      }
    } finally {
      if (removePartDir(job.partDir, stagingRoot)) delete job.partDir
    }
    delete job.placing
    saveJobs()
    cleanupDir(workDir)
  }

  // Keep the plan and the only complete downloads until every move has been reconciled.
  function finishPlacing(job, workDir) {
    const named = planRoot(job.placing)
    const root = named ?? resolve(stagingRoot)
    // A new temp folder would overwrite the recovery record of the old one.
    if (job.partDir)
      return `the temp folder ${job.partDir.dir} of an earlier placement could not be removed`
    if (!importFolderUp(root)) return `the import folder ${root} is not available`
    let partDir
    try {
      // Backfill legacy plans before moving anything: a restart may select a different import root.
      partDir = recordPartDir(job, root, {
        placing: job.placing.map((p) => {
          const entry = named ? { ...p } : { ...p, root }
          if (typeof p?.from === 'string' && p.from === basename(p.from)) {
            const src = join(workDir, p.from)
            if (!entry.identity) setIdentity(entry, fileIdentity(src))
            const digest = typeof entry.sha256 === 'string' ? null : found(() => copyDigest(src))
            if (digest) entry.sha256 = digest
          }
          return entry
        })
      })
    } catch (err) {
      return err?.message || String(err)
    }
    const placing = job.placing
    const reserved = placing.map((p) => resolve(root, String(p?.to || '')))
    let failure = null
    try {
      for (const [i, p] of placing.entries()) {
        const planned = reserved[i]
        if (
          !planned.startsWith(root + sep) ||
          typeof p.from !== 'string' ||
          p.from !== basename(p.from)
        )
          continue
        try {
          const others = reserved.filter((_, j) => j !== i)
          const saved = { src: join(workDir, p.from), sha256: p.sha256 }
          let dst = placeSaved(saved, planned, others, partDir.dir, (free) => {
            // Persist a new destination before a rename so recovery can recognize it.
            const to = p.to
            p.to = relative(root, free)
            if (!saveJobs()) {
              p.to = to
              throw new Error(
                'The job list could not be saved, so no file was moved. The download is kept.'
              )
            }
          })
          if (dst) {
            reserved[i] = dst
            p.to = relative(root, dst)
            // Cross-device copies change inode.
            setIdentity(p, fileIdentity(dst))
          } else if (heldByPlan(p, planned)) {
            // The move may have landed before the list update.
            dst = planned
          } else continue
          if (typeof p.sidecar === 'string') writeSidecar(dst, p.sidecar)
          listPlaced(dirname(dst), basename(dst), partDir.dir)
        } catch (err) {
          failure ||= err?.message || String(err)
          logger.warn('soulseek placement finish failed:', failure)
          // Listing a later entry must not clear this move's recovery note, nor one that cannot be looked up.
          let noted
          try {
            noted = isThere(join(partDir.dir, PART_INTO))
          } catch {
            noted = true
          }
          if (noted) break
        }
      }
    } finally {
      // Keep the record if the drive went offline.
      if (removePartDir(partDir, root)) delete job.partDir
    }
    if (failure) return failure
    delete job.placing
    cleanupDir(workDir)
    return null
  }

  // Only local staging can be recreated; a missing or empty mount may be offline.
  function importFolderUp(root) {
    return resolve(root) === resolve(storage, 'staging') || hasEntries(resolve(root))
  }

  function recordPartDir(job, root, fields = {}) {
    mkdirSync(root, { recursive: true })
    const partDir = { dir: freePartDir(root), token: randomUUID() }
    const before = Object.fromEntries(
      [...Object.keys(fields), 'partDir'].map((key) => [key, job[key]])
    )
    const restore = () => {
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete job[key]
        else job[key] = value
      }
    }
    Object.assign(job, fields, { partDir })
    if (!saveJobs()) {
      restore()
      throw new Error(
        'The job list could not be saved, so no file was moved. The download is kept.'
      )
    }
    let made = false
    try {
      mkdirSync(partDir.dir, { mode: 0o700 })
      made = true
      writeFileSync(join(partDir.dir, PART_OWNER), partDir.token)
      return partDir
    } catch (err) {
      // Keep the owner record if cleanup fails.
      if (!made || removeEmptyDir(partDir.dir)) {
        restore()
        saveJobs()
      }
      throw err
    }
  }

  function freePartDir(root) {
    for (;;) {
      let name = ''
      for (const byte of randomBytes(6)) name += PART_NAME_CHARS[byte % PART_NAME_CHARS.length]
      const dir = join(root, `${PART_DIR_PREFIX}${name}`)
      if (!isThere(dir)) return dir
    }
  }

  function removeEmptyDir(dir) {
    try {
      rmSync(join(dir, PART_OWNER), { force: true })
      rmdirSync(dir)
      return true
    } catch (err) {
      logger.warn('soulseek temp folder removal failed:', err?.message || err)
      return false
    }
  }

  // Never remove a directory whose owner or mount cannot be established.
  function removePartDir(record, root) {
    const dir = record?.dir
    if (!partDirIn(record, root)) return true
    try {
      if (readFileSync(join(dir, PART_OWNER), 'utf8') !== record.token) return true
      // A landed copy needs its note until the mirrored list is durable.
      if (landedNote(record)) return false
      // The note goes first: a note without its part copy says that the copy landed.
      rmSync(join(dir, PART_INTO), { force: true })
      rmSync(join(dir, PART_FILE), { force: true })
      rmSync(join(dir, PART_OWNER))
      rmdirSync(dir)
      return true
    } catch (err) {
      // ENOENT can mean the entire import drive went offline.
      if (err?.code === 'ENOENT') return importFolderUp(root)
      logger.warn('soulseek temp folder removal failed:', err?.message || err)
      return false
    }
  }

  function partDirIn(record, root) {
    return (
      typeof record?.dir === 'string' &&
      typeof record.token === 'string' &&
      dirname(resolve(record.dir)) === resolve(root) &&
      PART_DIR_NAME.test(basename(record.dir))
    )
  }

  function recoverPlacement(job, workDir) {
    const { partDir, placing } = job
    if (partDir) {
      const root = (Array.isArray(placing) && planRoot(placing)) || resolve(stagingRoot)
      if (
        landStoppedMove(partDir, placing, workDir, root, saveJobs) !== false &&
        removePartDir(partDir, root)
      ) {
        delete job.partDir
      }
    }
    return placing ? finishPlacing(job, workDir) : null
  }

  // After publication the part is gone or hard-linked to its destination.
  function landedNote(record, note = moveNote(record)) {
    if (!note) return null
    const part = join(record.dir, PART_FILE)
    const stat = found(() => lstatSync(note.to))
    if (isThere(part)) {
      // A stop before the rename over the empty file that the move reserved (`moveIntoPlace`): the copy is the part.
      if (note.reserved === true) return holdsReservation(note) ? note : null
      const identity = identityAt(part)
      if (!identity || identity !== identityAt(note.to)) return null
    }
    return stat?.isFile() && stat.size === note.size ? note : null
  }

  function moveNote(record) {
    const owner = found(() => readFileSync(join(record.dir, PART_OWNER), 'utf8'))
    if (owner !== record.token) return null
    const text = found(() => readFileSync(join(record.dir, PART_INTO), 'utf8'))
    if (text === null) return null
    let note
    try {
      note = JSON.parse(text)
    } catch {
      return null
    }
    return typeof note?.from === 'string' && typeof note.to === 'string' ? note : null
  }

  // Reconcile a published copy before releasing its source or deleting the recovery note.
  function landStoppedMove(record, placing, workDir, root, save) {
    if (!Array.isArray(placing) || !partDirIn(record, root)) return
    let note, landed, published
    try {
      note = moveNote(record)
      landed = landedNote(record, note)
      published = !!note && !isThere(join(record.dir, PART_FILE))
    } catch (err) {
      logger.warn('soulseek finding a stopped move failed:', err?.message || err)
      return
    }
    const to = note && resolve(note.to)
    const p = placing.find(
      (p) =>
        typeof p?.from === 'string' &&
        p.from === basename(p.from) &&
        resolve(workDir, p.from) === note?.from
    )
    if (!p || !to.startsWith(resolve(root) + sep)) return
    // Persist loss of ownership before releasing the note that proves it.
    const forget = () => {
      delete p.identity
      delete p.sha256
      return save()
    }
    // A published copy that is no longer whole at the name is not this download: the note goes with the temp folder
    // (`removePartDir`).
    if (!landed) return published ? forget() : undefined
    let expected
    try {
      // Old notes need the original download as proof. Keep both paths and the note on mismatch.
      const source = found(() => copyDigest(note.from))
      expected = note.sha256 ?? source
      const part = join(record.dir, PART_FILE)
      const held = note.reserved === true && isThere(part)
      const stamp = () => stampAt(to)
      // The file at the name is not this copy: the note goes, so the temp folder can go and the download takes a free
      // name. The download stays.
      const notOurs = () => {
        if (!forget()) return false
        rmSync(join(record.dir, PART_INTO))
      }
      const before = held ? null : stamp()
      if (!expected || (source && source !== expected)) return
      if (copyDigest(held ? part : to) !== expected) return held ? undefined : notOurs()
      // The name may have changed hands while the files were read.
      if (held) {
        if (!holdsReservation(note)) return
        renameSync(part, to)
        syncParentDir(dirname(to))
      } else if (stamp() !== before) return notOurs()
      rmSync(note.from, { force: true })
    } catch (err) {
      logger.warn('soulseek source removal failed:', err?.message || err)
      return
    }
    p.to = relative(resolve(root), to)
    setIdentity(p, fileIdentity(to))
    p.sha256 = expected
    try {
      if (typeof p.sidecar === 'string') writeSidecar(to, p.sidecar)
      listPlaced(dirname(to), basename(to), record.dir)
    } catch (err) {
      logger.warn('soulseek finishing a stopped move failed:', err?.message || err)
    }
  }

  // Content alone cannot prove ownership: only a move by this placement makes a file removable.
  function placeSaved({ src, sha256 }, planned, reserved, partDir, renamed) {
    if (!isThere(src)) return null
    // A link that landed before its source could go (`moveIntoPlace`): the planned name is this download while it holds
    // the download's bytes. An edit in place changes both names: null leaves the claim to `heldByPlan`.
    const identity = identityAt(src)
    if (identity && identityAt(planned) === identity) {
      if (!holdsCopy(planned, sha256)) return null
      rmSync(src)
      return planned
    }
    const dst = freePath(dirname(planned), basename(planned), reserved)
    if (dst !== planned) renamed(dst)
    mkdirSync(dirname(dst), { recursive: true })
    moveFile(src, dst, partDir)
    return dst
  }

  return { placeDownloads, recoverPlacement }
}
