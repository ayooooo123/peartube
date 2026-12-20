// Soulseek provider plugin for PearTube relays:
//   - Lazily loads `peartube-soulseek-bare` inside this Bare process (reports `unavailable` when no prebuild matches)
//   - Reads `slskUser`, `slskPass`, `slskServer` and `slskListenPort` from settings.json; inert (`not_configured`)
//     until user and password are set
//   - Searches Soulseek peers, ranking candidates by open slots + empty queue, queue depth, and lossless depth/rate
//   - Browses one peer's shared media (cached in memory for a few minutes) so a folder can be inspected before mirroring
//   - Downloads albums one folder deep into `<staging>/<Artist> - <Album> (<Year>)/` (the relay's swept import folder),
//     never rewriting peer bytes; a caller-supplied release id pins the folder to that album, then triggers a scan.
//     A single track lands in its album's folder as `NN - Title.ext`, or fails when nothing names its album
//   - Jobs report `queued` (waiting on the peer) / `transferring` / `failed` with a plain reason; a peer that never
//     answers or never connects back fails the job instead of leaving it at 0 bytes
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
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
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import b4a from 'b4a'
import { ID, MAX_TITLE, MEDIA_FILE } from '../protocol.js'
import { albumKey, parseTags } from '../tags.js'
import {
  ALBUM_PIN,
  formatAlbumDir,
  freePath,
  freePaths,
  noteMirrored,
  safeSegment
} from './staging.js'
import { readJsonState, syncParentDir, writeJsonState } from '../state-file.js'
import { logger } from '#logger'

// Maximum normalised file candidates returned by `POST /v1/providers/soulseek/search` after ranking.
export const SOULSEEK_SEARCH_CAP = 200
const DEFAULT_SERVER = 'vps.slsknet.org:2271'
// Peers open file connections back to this TCP port; it must be published/forwarded for downloads to arrive.
export const DEFAULT_LISTEN_PORT = 50300
export const DEFAULT_SHARE_MAX_FILES = 2000
const TAG_READ_LIMIT = 1024 * 1024
const BROWSE_TIMEOUT_MS = 30_000
const BROWSE_TTL_MS = 5 * 60_000
const BROWSE_CACHE_MAX = 16
// The addon drops a closed client's pending replies, so calls still waiting on it reject with this `reason` instead.
const SESSION_CLOSED = 'session-closed'
// A download whose peer never answers (no queue place, no transfer) or says "ready" but never opens the file
// connection is failed with the reason; a peer that reported a queue place is waited on.
const NO_ANSWER_MS = 3 * 60_000
const NO_CONNECT_MS = 90_000
const DURABLE_RETRY_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000, 300_000]
const MAX_AUTO_WAKE_RESUMES = 3
const STALE_JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000
const JOBS_FILENAME = 'soulseek-jobs.json'

// The temp folder a placement makes for itself in the import folder (`recordPartDir`). Its `owner` file holds a random
// token that the job records before the first copy: a name alone does not make a folder the job's.
const PART_DIR_PREFIX = '.slsk-part-'
const PART_DIR_NAME = /^\.slsk-part-[A-Za-z0-9]{6}$/
const PART_NAME_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
const PART_OWNER = 'owner'
const PART_FILE = 'part'
const PART_INTO = 'into'

const placingError = (failure) =>
  `Moving the saved files into the import folder failed: ${failure}. The app tries again when it restarts.`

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

// A plain file's identity on disk, `dev:ino` in decimal as the native engine writes it; a rename keeps it, so a
// placement that finds it at the planned name knows the file there is its download. Undefined off Unix (as natively),
// for anything but a plain file, and for a number past 2^53 that bare-fs and Node's non-bigint stat cannot hold exactly.
function fileIdentity(path) {
  try {
    return identityAt(path)
  } catch {
    return undefined
  }
}

// The file at `path` as it is read: a new file or an edit in place changes it.
function stampAt(path) {
  const st = lstatSync(path)
  return `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`
}

// Whether the file at `path` holds the bytes whose SHA-256 is `sha256`, unchanged while they were read. An edit in
// place keeps a file's identity, so only its bytes show that it is still the download. No `sha256` (a plan of an
// earlier version) proves nothing.
function holdsCopy(path, sha256) {
  if (typeof sha256 !== 'string') return false
  const before = stampAt(path)
  return copyDigest(path) === sha256 && stampAt(path) === before
}

// Whether the file at `planned` is the download of the plan entry `p`: it has the identity in the plan and still the
// download's bytes (`holdsCopy`). A file with the identity and other bytes was edited in place: the plan forgets it,
// and keeps the download's SHA-256, so a later start never takes the edited bytes as the download's.
function heldByPlan(p, planned) {
  if (typeof p.identity !== 'string' || identityAt(planned) !== p.identity) return false
  if (holdsCopy(planned, p.sha256)) return true
  delete p.identity
  return false
}

// `fileIdentity` for a recovery: a lookup that fails other than by a missing path (`found`) throws, and is never
// another file.
function identityAt(path) {
  if (process.platform === 'win32') return undefined
  const st = found(() => lstatSync(path))
  if (!st?.isFile() || !Number.isSafeInteger(st.dev) || !Number.isSafeInteger(st.ino))
    return undefined
  return `${st.dev}:${st.ino}`
}

// What `read` returns, or null only when its path is not found (ENOENT). Any other failure (a folder that denies
// access, a drive that fails) throws: a recovery that cannot see a file keeps what proves it, says why, and tries
// again at the next start.
function found(read) {
  try {
    return read()
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

// Whether `path` is there, through a link: false only when it is not found (`found`).
function isThere(path) {
  return found(() => statSync(path)) !== null
}

// The import folder that a plan was made in (absolute), when the plan records it.
function planRoot(placing) {
  const root = placing[0]?.root
  return typeof root === 'string' ? resolve(root) : null
}

// Whether `path` is a folder that can be read and holds an entry. A missing, unreadable or empty folder answers false.
function hasEntries(path) {
  try {
    return readdirSync(path).length > 0
  } catch {
    return false
  }
}

// Sets or clears a plan entry's `identity`; an entry without one is written without the field.
function setIdentity(p, identity) {
  if (identity) p.identity = identity
  else delete p.identity
}

// Moves `from` to `to`, and never replaces a file at `to`. When a link cannot move it (another file system), it copies
// into `partDir`, the placement's own temp folder on the side of `to`, and publishes without replacing a racing file.
// The copy is on the disk before the source can go. Before publication, a
// note in the temp folder (`PART_INTO`) names the source, `to` and the copy's size: a stop after publication leaves a
// new file that the saved plan does not know, and the next placement finds by the note that the copy landed
// (`landStoppedMove`). The note stays after the move: only `listPlaced` lets it go, once the file is on the list of
// mirrored files. A temp folder that still holds a note takes no other move. `link` is for tests.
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
    // A volume without links (exFAT) takes a rename of the copy within the volume, over an empty file that holds the
    // name for it: a file that appears at the name keeps its bytes. The note says `reserved` once the empty file is
    // ours, so a stop before the rename leaves an empty file that the next start fills (`landStoppedMove`).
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

// Whether the noted name is still the empty file that the move reserved (`moveIntoPlace`).
function holdsReservation(note) {
  const st = found(() => lstatSync(note.to))
  return (
    !!st?.isFile() &&
    st.size === 0 &&
    (!note.reservedIdentity || identityAt(note.to) === note.reservedIdentity)
  )
}

// Puts the bytes of the file `path` on the disk.
function syncFile(path) {
  const fd = openSync(path, 'r+')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// Puts the file `name`, which a placement moved into `dir`, on the list of mirrored files, which removal reads. Only
// then the note of a move across file systems in the placement's temp folder `partDir` goes (`moveIntoPlace`): until
// the list holds the file, the note is the proof that the file at its name is the download.
export function listPlaced(dir, name, partDir) {
  noteMirrored(dir, [name])
  rmSync(join(partDir, PART_INTO), { force: true })
}

// Writes `text`, the sidecar of the placed file `file` (`<file>.json`: the id and title of a clip or film), unless one
// is there. The write is durable and whole (`writeJsonState`): the note of a move goes only after it (`listPlaced`),
// and a sidecar that a stop cut would never be written again.
export function writeSidecar(file, text) {
  if (!isThere(`${file}.json`)) writeJsonState(`${file}.json`, JSON.parse(text), { spaces: 0 })
}

// BareKit worklets on macOS/iOS (JSC/QuickJS) do not support dynamic `import()`, so
// `worklet/worker.js` statically imports `peartube-soulseek-bare` and registers it here at boot.
let registeredSoulseekAddon = null
export function registerSoulseekAddon(mod) {
  const resolved = mod?.Soulseek ? mod : mod?.default
  if (typeof resolved?.Soulseek === 'function') registeredSoulseekAddon = resolved
}

function isTransientError(err) {
  const msg = String(err?.message || err || '')
  if (
    msg === 'Cancelled' ||
    err?.reason === 'unplaced' ||
    err?.status === 400 ||
    err?.status === 422
  )
    return false
  if (msg.includes('refused the file:') || /upload denied/i.test(msg)) return false
  return true
}

function existingTrackSize(tmpDest, item, completedFiles, destName) {
  if (!existsSync(tmpDest)) return 0
  let existingSize = 0
  try {
    existingSize = statSync(tmpDest).size || 0
  } catch {
    // ast-grep-ignore: js-no-empty-catch -- unreadable partial treated as missing
    return 0
  }
  const recordedDone = completedFiles.includes(destName)
  if ((recordedDone && existingSize > 0) || (item.size > 0 && existingSize === item.size)) {
    return existingSize
  }
  return 0
}

function partLen(dest) {
  try {
    return statSync(`${dest}.part`).size || 0
  } catch {
    // ast-grep-ignore: js-no-empty-catch -- missing .part file means 0 bytes resumed
    return 0
  }
}

// Plain-English reason for a failed browse or download; `reason` tags the cause so `info()` can flag the listen port.
function peerError(err, username, port, secrets) {
  const msg = String(err?.message || err || '')
  const at = port ? `port ${port}` : 'its Soulseek port'
  if (/indirect connection/i.test(msg)) {
    return Object.assign(
      new Error(
        `Could not connect to ${username}: it is offline, or behind a firewall while peers cannot reach this relay on ${at}.`
      ),
      { status: 502, reason: 'no-inbound' }
    )
  }
  if (/timed out/i.test(msg)) {
    return Object.assign(
      new Error(
        `${username} did not answer: it may be offline, or unable to reach this relay on ${at}.`
      ),
      { status: 504, reason: 'no-answer' }
    )
  }
  const denied = /upload denied by peer: (.*)$/i.exec(msg)
  if (denied)
    return Object.assign(
      new Error(
        `${username} refused the file: ${scrub(denied[1] || 'no reason given', secrets).replace(/\.+$/, '')}.`
      ),
      { status: 502, reason: 'refused' }
    )
  if (/upload failed/i.test(msg))
    return Object.assign(
      new Error(`${username} could not send the file (upload failed on their side).`),
      { status: 502, reason: 'refused' }
    )
  return Object.assign(new Error(scrub(msg || 'Soulseek request failed', secrets)), {
    status: Number(err?.status) || 502,
    reason: 'error'
  })
}

function parseServer(raw) {
  const clean = String(raw || '').trim() || DEFAULT_SERVER
  const m = /^([a-z0-9.:[\]-]{1,253}):(\d{1,5})$/i.exec(clean)
  const port = m ? Number(m[2]) : 2271
  return m && port >= 1 && port <= 65535
    ? { host: m[1].replace(/^\[|\]$/g, ''), port }
    : { host: 'vps.slsknet.org', port: 2271 }
}

function scrub(text, secrets) {
  let out = String(text || '')
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 2) out = out.split(s).join('[redacted]')
  }
  return out
}

// The album release a caller names: `mb:<32hex>`, `discogs:r<n>` or `album:<20hex>`, bare or as a track id
// (`mb:<32hex>:s01e02`), or a bare/hyphenated MusicBrainz release id.
function parseRelease(raw) {
  if (typeof raw !== 'string') return null
  const clean = raw.trim().toLowerCase()
  const m = /^(mb:[0-9a-f]{32}|discogs:r\d{1,12}|album:[0-9a-f]{20})(?::s\d{2}e\d{2,3})?$/.exec(
    clean
  )
  if (m) return m[1]
  const mb = clean.replace(/^mb:/, '').replace(/-/g, '')
  return /^[0-9a-f]{32}$/.test(mb) ? `mb:${mb}` : null
}

// The album a peer's folder names: `Artist - Album (Year)`, or `Album` under an `Artist` folder, or `Year - Album`
// under one. A `CD1`/`Disc 2` folder is a disc of the album above it.
function peerFolderHint(files) {
  const first = String(files[0]?.filename || files[0] || '').replace(/\\/g, '/')
  const parts = first
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('@@'))
  if (parts.length < 2) return null
  const at =
    parts.length >= 3 && /^(cd|disc|disk)\s*\d{1,2}$/i.test(parts[parts.length - 2])
      ? parts.length - 3
      : parts.length - 2
  const albumDir = parts[at]
  const parentDir = at >= 1 ? parts[at - 1] : ''
  const yearMatch = /\b(1[89]\d{2}|20\d{2})\b/.exec(albumDir)
  const year = yearMatch ? yearMatch[1] : null
  const stripped = albumDir
    .replace(/\(\s*(1[89]\d{2}|20\d{2})\s*\)|\[\s*(1[89]\d{2}|20\d{2})\s*\]/g, '')
    .trim()
  const split = stripped.split(/\s+[-–—]\s+/)
  if (split.length >= 2 && /^(1[89]\d{2}|20\d{2})$/.test(split[0].trim())) {
    return { artist: parentDir, album: split.slice(1).join(' - ').trim(), year }
  }
  if (split.length >= 2) {
    return { artist: split[0].trim(), album: split.slice(1).join(' - ').trim(), year }
  }
  return { artist: parentDir, album: stripped || albumDir, year }
}

// Where one mirrored track goes, or why it cannot go anywhere. A lone file has no neighbours to name its album, so it
// needs its own: the album from its tags, else from its folder on the peer ("Artist - Album (Year)"); the track
// number from its tags, else the caller's, else the leading number of its file name, else the place it sorts at in
// its folder on the peer (`position`; vinyl rips are named by side, "A1".."B6"). Its folder is pinned to that
// release (the one the importer would hash from the same names, so it joins the rest of the album) and the file is
// named `NN - Title.ext`. Without an album or a number it is an error, never a clip.
export function placeSingleTrack({
  tags,
  filename,
  release = null,
  track: givenTrack = null,
  position = null,
  fallbackTitle = ''
}) {
  const path = String(filename || '').replace(/\\/g, '/')
  const leaf = path.split('/').pop() || ''
  const ext = extname(leaf) || '.flac'
  const stem = basename(leaf, extname(leaf))
  const hint = peerFolderHint([path])
  const taggedAlbum = Boolean(tags?.album)
  const artist =
    (taggedAlbum
      ? tags.albumArtist || tags.artist
      : hint?.artist || tags?.albumArtist || tags?.artist) || ''
  const album = (taggedAlbum ? tags.album : hint?.album) || ''
  const year = (taggedAlbum ? tags.year : hint?.year || tags?.year) || ''
  if (!album && !release && !tags?.mbid && !tags?.discogs) {
    return {
      error: `Could not place “${leaf}”: it has no album tag and its folder on the peer does not name an album. Mirror its whole folder instead.`
    }
  }
  const fromName = /^(\d{1,3})(?!\d)/.exec(stem)
  const track = tags?.track || givenTrack || (fromName ? Number(fromName[1]) : 0) || position || 0
  if (!(track >= 1 && track <= 999)) {
    return {
      error: `Could not place “${leaf}”: neither its tags, its file name nor its folder on the peer give a track number.`
    }
  }
  const title =
    tags?.title ||
    stem
      .replace(fromName ? /^\d{1,3}\s*[-._ ]*\s*/ : /^[a-h]\d{1,2}(?!\d)\s*[-._ ]*\s*/i, '')
      .trim() ||
    stem
  let pin = release
  if (!pin) {
    if (tags?.mbid) {
      pin = `mb:${tags.mbid}`
    } else if (tags?.discogs) {
      pin = `discogs:r${tags.discogs}`
    } else {
      pin = `album:${createHash('sha256')
        .update(albumKey({ albumArtist: artist, album, year }))
        .digest('hex')
        .slice(0, 20)}`
    }
  }
  return {
    // A release known only by its id still gets a folder of its own, never one shared with other unnamed albums.
    folder: formatAlbumDir({
      artist,
      album,
      year,
      fallbackTitle: album ? '' : fallbackTitle || `Release ${pin.replace(/:/g, ' ')}`
    }),
    file:
      safeSegment(`${String(track).padStart(2, '0')} - ${title}`, String(track).padStart(2, '0')) +
      ext,
    release: pin,
    albumTitle: [artist, album].filter(Boolean).join(' · ').slice(0, MAX_TITLE),
    trackTitle: title,
    from: release ? 'release' : taggedAlbum || tags?.mbid || tags?.discogs ? 'tags' : 'peer folder'
  }
}

function readHeadTags(filePath) {
  let fd = -1
  try {
    fd = openSync(filePath, 'r')
    const buf = b4a.alloc(Math.min(fstatSync(fd).size, TAG_READ_LIMIT))
    let read = 0
    while (read < buf.length) {
      const n = readSync(fd, buf, read, buf.length - read, read)
      if (n <= 0) break
      read += n
    }
    return parseTags(read === buf.length ? buf : buf.subarray(0, read))
  } catch {
    return null
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd)
        // ast-grep-ignore: js-no-empty-catch -- best-effort fd cleanup after reading tags
      } catch {}
    }
  }
}

// One raw addon record (search hit or browse entry) in the shape the API returns, or null when it is not media.
function normalizeRecord(h) {
  if (!h || typeof h.username !== 'string' || typeof h.filename !== 'string') return null
  const filename = h.filename.trim()
  const username = h.username.trim()
  if (!username || !filename || !MEDIA_FILE.test(filename.replace(/\\/g, '/'))) return null
  const queue =
    Number.isFinite(Number(h.queue)) && Number(h.queue) >= 0 ? Math.trunc(Number(h.queue)) : 0
  const size =
    Number.isFinite(Number(h.size)) && Number(h.size) >= 0 ? Math.trunc(Number(h.size)) : 0
  const opt = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.trunc(Number(v)) : null)
  return {
    username,
    slots: Boolean(h.slots),
    queue,
    filename,
    size,
    bitrate: opt(h.bitrate),
    sample_rate: opt(h.sample_rate),
    bit_depth: opt(h.bit_depth),
    length: opt(h.length ?? h.length_secs)
  }
}

function cmpCodeUnits(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

// Normalises and ranks raw Soulseek search hits:
//   1. Open upload slots AND empty queue (`slots && queue === 0`) first
//   2. Smaller queue depth (`queue` ascending)
//   3. Higher bit depth, sample rate, and bitrate
export function normalizeSoulseekCandidates(hits, cap = SOULSEEK_SEARCH_CAP) {
  const out = []
  for (const h of Array.isArray(hits) ? hits : []) {
    const rec = normalizeRecord(h)
    if (rec) out.push(rec)
  }
  out.sort((a, b) => {
    const aReady = a.slots && a.queue === 0 ? 1 : 0
    const bReady = b.slots && b.queue === 0 ? 1 : 0
    if (aReady !== bReady) return bReady - aReady
    if (a.queue !== b.queue) return a.queue - b.queue
    if (a.slots !== b.slots) return a.slots ? -1 : 1
    const aDepth = a.bit_depth || 0
    const bDepth = b.bit_depth || 0
    if (aDepth !== bDepth) return bDepth - aDepth
    const aRate = a.sample_rate || 0
    const bRate = b.sample_rate || 0
    if (aRate !== bRate) return bRate - aRate
    const aBr = a.bitrate || 0
    const bBr = b.bitrate || 0
    if (aBr !== bBr) return bBr - aBr
    const al = a.filename.toLowerCase()
    const bl = b.filename.toLowerCase()
    if (al !== bl) return cmpCodeUnits(al, bl)
    return cmpCodeUnits(a.filename, b.filename)
  })
  return out.slice(0, Math.max(1, Math.min(cap, SOULSEEK_SEARCH_CAP)))
}

// A peer's browse reply as `{ username, files, tracks, size }`: media files only (same row shape as search),
// ordered by path so a client can group them into folders in one pass.
export function normalizeSoulseekBrowse(records, username) {
  const files = []
  let size = 0
  for (const h of Array.isArray(records) ? records : []) {
    const rec = normalizeRecord(h && typeof h.username !== 'string' ? { ...h, username } : h)
    if (!rec) continue
    files.push(rec)
    size += rec.size
  }
  files.sort((a, b) => cmpCodeUnits(a.filename, b.filename))
  return { username, files, tracks: files.length, size }
}

export function createSoulseekPlugin({
  storage,
  // The folder mirrors land in: the relay passes the root `watch-dir` sweeps; a bare plugin uses `<storage>/staging`.
  stagingRoot = join(storage, 'staging'),
  stagingLabel = 'storage',
  // `(place, ctx, { cancelled }) => scan result`: the host runs `place` once no other import holds the folder and
  // imports in the same step. Without it (a bare plugin) the files are only placed.
  placeAndScan = null,
  slskUser = '',
  slskPass = '',
  slskServer = DEFAULT_SERVER,
  searchTimeoutMs = 5000,
  // 0 lets the OS pick a port each start, which cannot be published; the relay setting defaults to 50300.
  slskListenPort = DEFAULT_LISTEN_PORT,
  // Advertise and serve the album folders to peers; the addon caps the index at `slskShareMaxFiles`.
  slskShare = false,
  slskShareMaxFiles = DEFAULT_SHARE_MAX_FILES,
  browseTimeoutMs = BROWSE_TIMEOUT_MS,
  noAnswerMs = NO_ANSWER_MS,
  noConnectMs = NO_CONNECT_MS,
  persistJobs = false,
  onchange = null,
  loadAddon = null,
  // `(from, to, partDir)`: moves one downloaded file into its album folder (`moveIntoPlace`).
  moveFile = moveIntoPlace
}) {
  const listenPort =
    Number.isInteger(Number(slskListenPort)) &&
    Number(slskListenPort) >= 0 &&
    Number(slskListenPort) <= 65535
      ? Number(slskListenPort)
      : DEFAULT_LISTEN_PORT
  let creds = {
    user: String(slskUser || '').trim(),
    pass: String(slskPass || ''),
    server: String(slskServer || DEFAULT_SERVER).trim() || DEFAULT_SERVER
  }
  let addonState = 'unloaded' // 'unloaded' | 'loaded' | 'unavailable'
  let addonMod = null
  let addonPromise = null
  let addonError = null
  let client = null
  let clientKey = ''
  const clientCalls = new WeakMap() // client -> Set of reject functions for its calls still waiting on the addon
  let loginPromise = null
  let closed = false
  const jobs = new Map() // jobId -> job record for /v1/jobs progress
  const jobMeta = new Map() // jobId -> { request, items, workDir, completedFiles, activeRunner, transientFailure, autoResumes }
  const wakeListeners = new Set()
  let hostCtx = null
  const browseCache = new Map() // username -> { at, promise }
  // Evidence about the listen port this session: failures that mean "a peer could not reach us", and transfers that
  // moved bytes. The relay cannot probe its own public port, so the UI warns from these.
  let inboundFailures = 0
  let lastInboundFailure = null
  let transfersOk = 0

  const secrets = () => [creds.pass, creds.user].filter(Boolean)
  const configured = () => Boolean(creds.user && creds.pass)

  async function ensureAddon() {
    if (addonState === 'loaded') return addonMod
    if (addonState === 'unavailable') return null
    if (!addonPromise) {
      addonPromise = (async () => {
        try {
          const mod = loadAddon
            ? await loadAddon()
            : registeredSoulseekAddon || (await import('peartube-soulseek-bare'))
          const resolved = mod?.Soulseek ? mod : mod?.default
          if (typeof resolved?.Soulseek !== 'function')
            throw new Error('Invalid Soulseek addon export')
          addonMod = resolved
          addonState = 'loaded'
          return addonMod
        } catch (err) {
          addonError = String(err?.message || err || 'unknown error').slice(0, 240)
          if (globalThis.Bare)
            console.error(
              '[peartube-soulseek-bare] load failed:',
              err?.stack || err?.message || String(err)
            )
          addonState = 'unavailable'
          return null
        } finally {
          addonPromise = null
        }
      })()
    }
    return addonPromise
  }

  // Settles with the addon call, or rejects with SESSION_CLOSED when its client closes first.
  function whileOpen(c, call) {
    const calls = clientCalls.get(c)
    if (!calls) return call
    return new Promise((resolve, reject) => {
      calls.add(reject)
      call.then(
        (value) => {
          calls.delete(reject)
          resolve(value)
        },
        (err) => {
          calls.delete(reject)
          reject(err)
        }
      )
    })
  }

  function closeClient() {
    loginPromise = null
    clientKey = ''
    // A peer's cached browse came over the closed session: the next browse asks again on the new one.
    browseCache.clear()
    if (!client) return
    const c = client
    client = null
    try {
      c.close()
      // ast-grep-ignore: js-no-empty-catch -- best-effort close of stale Soulseek client handle
    } catch {}
    const calls = clientCalls.get(c)
    clientCalls.delete(c)
    for (const reject of calls || []) {
      reject(
        Object.assign(
          new Error('The Soulseek connection closed before the request finished. Try again.'),
          { status: 503, reason: SESSION_CLOSED }
        )
      )
    }
  }

  async function ensureLoggedIn() {
    if (closed) throw Object.assign(new Error('Soulseek plugin is closed'), { status: 503 })
    if (!configured())
      throw Object.assign(new Error('Soulseek credentials are not configured'), { status: 400 })
    const mod = await ensureAddon()
    if (!mod) {
      const detail = addonError ? ` (${addonError})` : ''
      throw Object.assign(new Error(`Soulseek addon is unavailable on this platform${detail}`), {
        status: 503
      })
    }
    const { host, port } = parseServer(creds.server)
    const wantKey = `${host}:${port}\n${creds.user}\n${creds.pass}`
    if (client && clientKey !== wantKey) closeClient()
    if (!client) {
      // The addon takes its share options from the environment when a client is made (its constructor has only
      // `listenPort`), so the relay's settings are handed over there, overriding any env value the host set.
      process.env.PEARTUBE_SLSK_SHARE = slskShare ? '1' : '0'
      process.env.PEARTUBE_SLSK_SHARE_MAX_FILES = String(slskShareMaxFiles)
      client = new mod.Soulseek({ listenPort })
      clientKey = wantKey
      clientCalls.set(client, new Set())
    }
    const st = client.state()
    if (st?.connected && st?.logged_in) return client
    if (!loginPromise) {
      // A login outlived by its client (closed on a settings change) must not close or clear the next one's.
      const c = client
      const pending = whileOpen(c, c.login(host, port, creds.user, creds.pass))
        .then((res) => {
          if (!res?.logged_in) throw new Error('Soulseek login rejected')
          return c
        })
        .catch((err) => {
          if (err?.reason === SESSION_CLOSED) throw err
          if (client === c) closeClient()
          throw Object.assign(
            new Error(scrub(err?.message || 'Soulseek login failed', secrets())),
            { status: 502 }
          )
        })
        .finally(() => {
          if (loginPromise === pending) loginPromise = null
        })
      loginPromise = pending
    }
    return loginPromise
  }

  async function search({ query, limit = SOULSEEK_SEARCH_CAP, timeoutMs = searchTimeoutMs } = {}) {
    if (!configured()) {
      await ensureAddon()
      throw Object.assign(new Error('Soulseek is not configured'), { status: 400 })
    }
    const q = String(query || '').trim()
    if (!q) throw Object.assign(new Error('query is required'), { status: 400 })
    const c = await ensureLoggedIn()
    const cap =
      Number.isFinite(Number(limit)) && Number(limit) > 0
        ? Math.min(Math.trunc(Number(limit)), SOULSEEK_SEARCH_CAP)
        : SOULSEEK_SEARCH_CAP
    const waitMs =
      Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) >= 50
        ? Math.min(Math.trunc(Number(timeoutMs)), 30_000)
        : searchTimeoutMs
    let hits
    try {
      hits = await whileOpen(c, c.search(q, waitMs))
    } catch (err) {
      if (err?.reason === SESSION_CLOSED) throw err
      throw Object.assign(new Error(scrub(err?.message || 'Soulseek search failed', secrets())), {
        status: 502
      })
    }
    const candidates = normalizeSoulseekCandidates(hits, cap)
    remember(candidates)
    return {
      candidates,
      cap: SOULSEEK_SEARCH_CAP,
      truncated: Array.isArray(hits) && hits.length > candidates.length
    }
  }

  // The port peers are told to connect back to: the bound port once a client exists, else the configured one.
  const advertisedPort = () => (client ? Number(client.state()?.listen_port) || 0 : listenPort)

  // Files this relay has seen a peer share (search hits, browse replies), so a mirror request that names a file by its
  // bare name, or without a size, still asks for the peer's real path and can show a percentage from the start.
  const seenFiles = new Map()
  function remember(rows) {
    if (seenFiles.size > 50_000) seenFiles.clear()
    for (const r of rows) {
      const file = { filename: r.filename, size: r.size }
      seenFiles.set(r.username + '\n' + r.filename, file)
      seenFiles.set(
        r.username + '\n' + basename(r.filename.replace(/\\/g, '/')).toLowerCase(),
        file
      )
    }
  }
  const knownFile = (user, filename) =>
    seenFiles.get(user + '\n' + filename) ||
    (/[\\/]/.test(filename) ? null : seenFiles.get(user + '\n' + filename.toLowerCase())) ||
    null

  function notePeerFailure(err) {
    if (err?.reason !== 'no-inbound' && err?.reason !== 'no-answer') return
    inboundFailures++
    lastInboundFailure = Date.now()
  }

  // A peer's shared media, cached per username for BROWSE_TTL_MS (a concurrent second call shares the same request).
  async function browse({ username, refresh = false } = {}) {
    if (!configured()) {
      await ensureAddon()
      throw Object.assign(new Error('Soulseek is not configured'), { status: 400 })
    }
    const user = String(username || '').trim()
    if (!user) throw Object.assign(new Error('username is required'), { status: 400 })
    const hit = browseCache.get(user)
    if (hit && !refresh && Date.now() - hit.at < BROWSE_TTL_MS) {
      const res = await hit.promise
      return { ...res, cached: true }
    }
    const c = await ensureLoggedIn()
    const at = Date.now()
    const promise = whileOpen(c, c.browse(user, browseTimeoutMs)).then(
      (records) => {
        const res = { ...normalizeSoulseekBrowse(records, user), at }
        remember(res.files)
        return res
      },
      (err) => {
        if (browseCache.get(user)?.promise === promise) browseCache.delete(user)
        if (err?.reason === SESSION_CLOSED) throw err
        const e = peerError(err, user, advertisedPort(), secrets())
        notePeerFailure(e)
        onchange?.()
        throw e
      }
    )
    browseCache.delete(user)
    browseCache.set(user, { at, promise })
    while (browseCache.size > BROWSE_CACHE_MAX) browseCache.delete(browseCache.keys().next().value)
    return { ...(await promise), cached: false }
  }

  function notifyWake() {
    for (const fn of [...wakeListeners]) fn()
  }

  function waitBackoff(job, waitMs) {
    return new Promise((resolve, reject) => {
      if (closed || job.cancelled) return reject(new Error('Cancelled'))
      let done = false
      const finish = (err) => {
        if (done) return
        done = true
        clearTimeout(timer)
        clearInterval(poll)
        wakeListeners.delete(onWake)
        if (err) reject(err)
        else resolve()
      }
      const onWake = () => finish(closed || job.cancelled ? new Error('Cancelled') : null)
      const timer = setTimeout(() => finish(null), waitMs)
      const poll = setInterval(() => {
        if (closed || job.cancelled) finish(new Error('Cancelled'))
      }, 200)
      timer.unref?.()
      poll.unref?.()
      wakeListeners.add(onWake)
    })
  }

  // Writes the job list. Returns false when the write failed (it logs a warning): only the save of a placement plan
  // must hold up the work that follows it.
  function saveJobs() {
    if (!persistJobs || !storage) return true
    const now = Date.now()
    const snapshot = []
    for (const [id, j] of jobs) {
      if (j.cancelled || j.status === 'cancelled') continue
      const meta = jobMeta.get(id)
      if (!meta) continue
      snapshot.push({
        id,
        request: meta.request,
        items: meta.items,
        completedFiles: meta.completedFiles,
        status: j.status,
        created: j.created,
        updated: now,
        bytes: j.bytes || 0,
        total: j.total ?? null,
        file: j.file || '',
        fileIndex: j.fileIndex || 1,
        error: j.error || null,
        note: j.note || null,
        ...(j.saved ? { saved: true } : {}),
        ...(j.placing ? { placing: j.placing } : {}),
        ...(j.partDir ? { partDir: j.partDir } : {}),
        transientFailure: Boolean(meta.transientFailure),
        autoResumes: Number(meta.autoResumes) || 0
      })
    }
    const path = join(storage, JOBS_FILENAME)
    try {
      writeJsonState(path, { version: 1, jobs: snapshot }, { mode: 0o600, spaces: 0 })
    } catch (err) {
      logger.warn('soulseek jobs save failed:', err?.message || err)
      return false
    }
    return true
  }

  function loadPersistedJobs() {
    if (!persistJobs || !storage) return
    const path = join(storage, JOBS_FILENAME)
    let parsed = null
    try {
      parsed = readJsonState(path, {
        onMissing: () => null,
        validate: (val) =>
          Boolean(val && typeof val === 'object' && !Array.isArray(val) && Array.isArray(val.jobs))
      })
    } catch (err) {
      logger.error('soulseek jobs load failed:', err?.message || err)
      return
    }
    if (!parsed) return
    const now = Date.now()
    for (const entry of parsed.jobs) {
      if (
        !entry?.id ||
        !Array.isArray(entry.items) ||
        !entry.items.length ||
        !entry.request?.username ||
        entry.items.some(
          (item) =>
            !item ||
            typeof item !== 'object' ||
            typeof item.base !== 'string' ||
            typeof item.filename !== 'string'
        )
      )
        continue
      const workDir = join(storage, `.slsk-job-${entry.id}`)
      const age = now - Math.max(Number(entry.updated) || 0, Number(entry.created) || 0)
      // A job with a pending `placing` keeps its download folder at any age: it holds the only full copy.
      if (
        !Array.isArray(entry.placing) &&
        age > STALE_JOB_TTL_MS &&
        (entry.status === 'done' || entry.status === 'failed')
      ) {
        cleanupDir(workDir)
        continue
      }
      let status = 'queued'
      if (entry.status === 'done') status = 'done'
      else if (entry.status === 'failed') status = 'failed'
      else if (
        entry.status !== 'queued' &&
        entry.status !== 'transferring' &&
        entry.status !== 'announcing'
      )
        continue
      // A saved album whose library write still ran at close: the next import adds its files; a new download would
      // place a second copy. A job with a plan is saved too, also one that an earlier version left unsaved: the plan
      // puts its files in the import folder.
      const saved = Boolean(entry.saved) || Array.isArray(entry.placing)
      const closedWhileSaving = saved && status === 'queued'
      if (closedWhileSaving) status = 'failed'
      // The temp folder that a stopped placement left goes once every job is loaded (below).
      const partDir = entry.partDir || null
      // A plan is finished once every job is loaded (below): its temp folder goes on the saved job list first.
      const placing = Array.isArray(entry.placing) ? entry.placing : null
      let error = entry.error || null
      if (closedWhileSaving || placing)
        error = 'The app closed before the file reached the library. The next import adds it.'

      let diskBytes = 0
      if (status !== 'done' && existsSync(workDir)) {
        const seenNames = new Set()
        for (let i = 0; i < entry.items.length; i++) {
          const item = entry.items[i]
          let destName = item.base
          if (seenNames.has(destName.toLowerCase())) {
            const ext = extname(destName)
            destName = `${String(i + 1).padStart(2, '0')} - ${basename(destName, ext)}${ext}`
          }
          seenNames.add(destName.toLowerCase())
          const dest = join(workDir, destName)
          try {
            diskBytes += statSync(dest).size || 0
          } catch {
            // ast-grep-ignore: js-no-empty-catch -- incomplete track falls back to .part length
            diskBytes += partLen(dest)
          }
        }
      }
      const bytes =
        status === 'done' ? Number(entry.bytes) || 0 : Math.max(diskBytes, Number(entry.bytes) || 0)
      const items = entry.items
      const albumTotal = items.every((f) => f.size > 0)
        ? items.reduce((sum, f) => sum + f.size, 0)
        : null
      const callerId = entry.request.callerId || ''
      const callerRelease = entry.request.callerRelease || null
      const rawTitle = entry.request.rawTitle || ''
      let phase = 'queued'
      if (status === 'failed') phase = 'failed'
      else if (status === 'done') phase = 'completed'
      const job = {
        jobId: entry.id,
        id: callerId && ID.test(callerId) ? callerId : callerRelease,
        title: rawTitle || peerFolderHint(items)?.album || 'Album download',
        plugin: 'soulseek',
        channel: true,
        private: false,
        status,
        created: Number(entry.created) || now,
        peer: entry.request.username,
        file: entry.file || basename(items[0].filename.replace(/\\/g, '/')),
        fileIndex: Math.max(1, Math.min(Number(entry.fileIndex) || 1, items.length)),
        fileCount: items.length,
        phase,
        queuePlace: null,
        speed: 0,
        listenPort: 0,
        bytes,
        total: entry.total ?? albumTotal,
        error,
        ...(entry.note ? { note: entry.note } : {}),
        ...(saved ? { saved: true } : {}),
        ...(placing ? { placing } : {}),
        ...(partDir ? { partDir } : {}),
        ...(status === 'done' ? { size: bytes, sha256s: [] } : {}),
        cancelled: false,
        progressAt: now
      }
      jobs.set(entry.id, job)
      jobMeta.set(entry.id, {
        request: entry.request,
        items,
        workDir,
        completedFiles: Array.isArray(entry.completedFiles) ? [...entry.completedFiles] : [],
        activeRunner: false,
        transientFailure: Boolean(entry.transientFailure),
        autoResumes: Number(entry.autoResumes) || 0
      })
    }
    for (const [id, job] of jobs) {
      const { workDir } = jobMeta.get(id)
      // The temp folder that a stopped placement left goes before the placement is tried again. Its record stays while
      // the folder does not go (the drive is offline or read-only): it is the only way to find the copy that a stopped
      // move left there.
      if (job.partDir && removeStalePartDir(job.partDir, job.placing, workDir, saveJobs))
        delete job.partDir
      if (!job.placing) continue
      const unplaced = finishPlacing(job, workDir)
      if (unplaced) job.error = placingError(unplaced)
    }
    if (jobs.size > 0) saveJobs()
  }

  // A placement of `job` the process did not finish: `placing` was saved before the first file moved. Moves what is
  // still in the download folder `workDir`, so the next import finds every file and nothing is downloaded again.
  // Returns null once every file is in place (the plan goes), else the first error: then the plan and the download
  // folder stay for the next restart, because the download folder can hold the only full copy of a track.
  function finishPlacing(job, workDir) {
    const named = planRoot(job.placing)
    const root = named ?? resolve(stagingRoot)
    // A temp folder of an earlier placement that did not go keeps the only record of its copy: a new one would take
    // the job's record.
    if (job.partDir)
      return `the temp folder ${job.partDir.dir} of an earlier placement could not be removed`
    if (!importFolderUp(root)) return `the import folder ${root} is not available`
    let partDir
    try {
      // A plan from before plans named their import folder takes the one it places into, in the same save as the
      // record of the temp folder: a later start that falls back to another folder (the drive is offline) still
      // looks for the temp folder, and places, there.
      // A plan entry without an identity or a SHA-256 (an earlier version wrote none) takes its download's in the
      // same save: a rename keeps both, so a stop after the move and before the next save still finds which file at
      // `to` is this download, and lists it as mirrored.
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
    // Every planned destination, then the name each file moved to: a file moved to a new name does not take a name
    // that another file of the plan holds, in any case or Unicode form (`freePath`).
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
          // This file's own planned name is not reserved against itself.
          const others = reserved.filter((_, j) => j !== i)
          const saved = { src: join(workDir, p.from), sha256: p.sha256 }
          let dst = placeSaved(saved, planned, others, partDir.dir, (free) => {
            // A new name goes into the plan before the move: after a stop past the rename, the file at that name
            // is this download by the identity in the plan, and the next start lists it.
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
            // A copy across file systems is a new file: a list write that fails below keeps the proof of which file
            // at `to` is this download.
            setIdentity(p, fileIdentity(dst))
          } else if (heldByPlan(p, planned)) {
            // The download moved before the stop, and the list write after it may not have landed. A lookup that fails
            // (an album folder that denies access) keeps the plan for the next start.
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
      // A temp folder that does not go keeps its record, so a restart removes the copy that a stopped move left.
      if (removePartDir(partDir, root)) delete job.partDir
    }
    if (failure) return failure
    delete job.placing
    cleanupDir(workDir)
    return null
  }

  // Whether the import folder `root` is there. Only the storage's own `staging` folder is never a mount: it may be
  // made. Any other import folder, the current one too, is not there while it is missing, cannot be read or holds no
  // entry at all: an unmounted drive leaves no folder or an empty one, and files would go to the disk under it, where
  // no import looks once the drive is back. The album folder of a plan is an entry, so a folder that holds it is
  // there; so is a library that holds anything after its album folder was deleted. A read-only folder fails at the
  // temp folder, and waits too.
  function importFolderUp(root) {
    return resolve(root) === resolve(storage, 'staging') || hasEntries(resolve(root))
  }

  // Saves the record of a new temp folder of a placement of `job` on the job list, with `fields` (the plan of a first
  // placement), then makes the folder, in the import folder `root` so that its copies are on the file system of the
  // album folders. A stop at any point leaves no temp folder without its record, and a stop in the middle of a copy
  // leaves a part copy that a restart can find and remove. Throws when the list cannot be saved or the folder cannot be
  // made; then nothing of the placement is left, and the job is as it was.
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
      // The record goes with the folder. If this save fails, the record of a folder that is not there goes at the next
      // start that finds the import folder.
      if (!made || removeEmptyDir(partDir.dir)) {
        restore()
        saveJobs()
      }
      throw err
    }
  }

  // A name for a new temp folder in `root` that no file takes.
  function freePartDir(root) {
    for (;;) {
      const name = [...randomBytes(6)].map((byte) => PART_NAME_CHARS[byte % 62]).join('')
      const dir = join(root, `${PART_DIR_PREFIX}${name}`)
      if (!isThere(dir)) return dir
    }
  }

  // Removes a temp folder that this placement just made, with the part of its owner file that was written. Answers
  // whether the folder is gone.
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

  // Removes the two files that a placement puts in its temp folder, then the folder if it is empty. A folder is the
  // placement's only when it is directly in the import folder `root` and its `owner` file holds the recorded token.
  // Any other folder, and any other file in the folder, stays. Answers whether nothing of the placement can be left
  // there: false while a file of the folder does not go, or the folder is not found without proof that the drive is
  // there.
  function removePartDir(record, root = stagingRoot) {
    const dir = record?.dir
    if (!partDirIn(record, root)) return true
    try {
      if (readFileSync(join(dir, PART_OWNER), 'utf8') !== record.token) return true
      // The note of a copy that landed is the only proof that the file at its name is that download: the folder and
      // its record stay until the source goes and the list holds the file (`landStoppedMove`), which lets it go.
      if (landedNote(record)) return false
      // The note goes first: a note without its part copy says that the copy landed.
      rmSync(join(dir, PART_INTO), { force: true })
      rmSync(join(dir, PART_FILE), { force: true })
      rmSync(join(dir, PART_OWNER))
      rmdirSync(dir)
      return true
    } catch (err) {
      // A folder that is not found is gone only while the import folder is there (`importFolderUp`): an unmounted
      // drive leaves no folder or an empty one, and the drive still holds the temp folder.
      if (err?.code === 'ENOENT') return importFolderUp(root)
      logger.warn('soulseek temp folder removal failed:', err?.message || err)
      return false
    }
  }

  // Whether `record` names a temp folder directly in the import folder `root`, with a temp folder's name.
  function partDirIn(record, root) {
    return (
      typeof record?.dir === 'string' &&
      typeof record.token === 'string' &&
      dirname(resolve(record.dir)) === resolve(root) &&
      PART_DIR_NAME.test(basename(record.dir))
    )
  }

  // Removes the temp folder that a stopped placement of `placing` left, before the placement is tried again: its part
  // copy can take the room that the new copy needs. The folder is in the import folder of the plan. A move across file
  // systems that stopped after its copy landed is finished first (`landStoppedMove`, which `save`s the job list).
  // Answers whether the record can go.
  function removeStalePartDir(record, placing, workDir, save) {
    const root = (Array.isArray(placing) && planRoot(placing)) || resolve(stagingRoot)
    return (
      landStoppedMove(record, placing, workDir, root, save) !== false && removePartDir(record, root)
    )
  }

  // The note of the move whose copy landed in the placement's temp folder `record`, or null. The copy landed when the
  // folder holds the note and either no part copy or a second link to the same file, and a file of the copy's
  // size is at the noted name. No note, or one that a stop cut: the copy did not land. A lookup that fails other than
  // by a missing path (`found`) throws, and is never a copy that did not land: the note stays.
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

  // The note of a move in the placement's temp folder `record`, or null.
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

  // A move across file systems (`moveIntoPlace`) that stopped after the rename of its copy, or whose source did not
  // go, left both files. When the temp folder holds the note of a copy that landed (`landedNote`) in the import folder
  // `root`, the source in the download folder `workDir` goes, then the steps that follow a move: the sidecar and the
  // list of mirrored files, and only then the note (`listPlaced`). The plan entry names where the file is, so the
  // placement does not copy it again. A source that does not go, or a list that is not written, keeps the note, and
  // the placement waits.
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
    // The plan forgets which file at the name is this download, on the saved job list first: the note is the proof
    // that the saved identity is wrong, so it stays (false) while the list cannot be saved.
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

  // Moves one saved download `src` to its `planned` name, or to a free name (`freePath`) when a file or a sidecar in
  // the folder, or a path in `reserved`, takes that name in any case or Unicode form; `renamed` takes that free name
  // before the move, and a throw keeps the download where it is. Returns where it went. Returns
  // null when `src` is gone: then only the plan's `identity` (`fileIdentity`) shows which file at the planned name is
  // this download. A file at the planned name is never taken as this download for its bytes alone: only a file that
  // this placement moved is the provider's, and only that file can be removed.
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

  async function loginWithBackoff(job) {
    const maxAttempts = persistJobs ? DURABLE_RETRY_BACKOFF_MS.length : 0
    for (let attempt = 0; attempt <= maxAttempts; attempt++) {
      if (closed || job.cancelled) throw new Error('Cancelled')
      try {
        return await ensureLoggedIn()
      } catch (err) {
        if (attempt === maxAttempts || closed || job.cancelled || !isTransientError(err)) throw err
        const waitMs = DURABLE_RETRY_BACKOFF_MS[attempt]
        Object.assign(job, {
          status: 'queued',
          phase: 'retrying',
          queuePlace: null,
          speed: 0,
          note: `Waiting for Soulseek connection — retrying in ${Math.round(waitMs / 1000)}s (${attempt + 1}/${maxAttempts})…`,
          progressAt: Date.now()
        })
        saveJobs()
        onchange?.()
        await waitBackoff(job, waitMs)
      }
    }
    throw Object.assign(new Error('Soulseek login failed'), { status: 502 })
  }

  async function executeJob(jobId, initialClient, ctx) {
    const job = jobs.get(jobId)
    const meta = jobMeta.get(jobId)
    if (!job || !meta) throw new Error('Job not found')
    const { request, items, workDir } = meta
    const { username, callerId, callerRelease, rawTitle, callerTrack } = request
    const albumTotal = () =>
      items.every((f) => f.size > 0) ? items.reduce((sum, f) => sum + f.size, 0) : null
    mkdirSync(workDir, { recursive: true, mode: 0o700 })

    const downloadAttempt = (activeClient, item, tmpDest, onProgress) =>
      new Promise((resolve, reject) => {
        let phase = 'queued'
        let since = Date.now()
        let answered = false
        let bytes = 0
        let settled = false
        const finish = (fn) => (value) => {
          if (settled) return
          settled = true
          clearInterval(watchdog)
          fn(value)
        }
        const ok = finish(resolve)
        const fail = finish(reject)
        const port = advertisedPort()
        const watchdog = setInterval(() => {
          if (closed || job.cancelled) return fail(new Error('Cancelled'))
          const idle = Date.now() - since
          if (phase === 'connecting' && idle > noConnectMs) {
            fail(
              Object.assign(
                new Error(
                  `${username} was ready to send but could not connect to this relay on port ${port || '(none)'}.`
                ),
                { reason: 'no-inbound' }
              )
            )
          } else if (phase === 'queued' && !answered && idle > noAnswerMs) {
            fail(
              Object.assign(
                new Error(
                  `${username} never answered in ${Math.round(noAnswerMs / 60_000) || 1} min: it may be offline, or unable to reach this relay on port ${port || '(none)'}.`
                ),
                { reason: 'no-answer' }
              )
            )
          } else if (phase === 'transferring' && idle > noAnswerMs) {
            fail(
              Object.assign(
                new Error(
                  `${username} stopped sending: no data for ${Math.round(noAnswerMs / 60_000) || 1} min.`
                ),
                { reason: 'stalled' }
              )
            )
          }
        }, 1000)
        watchdog.unref?.()
        whileOpen(
          activeClient,
          activeClient.download(username, item.filename, tmpDest, (prog) => {
            if (settled) return
            const next = String(prog?.phase || phase)
            const got = Number(prog?.bytes) || 0
            if (next !== phase || got > bytes) since = Date.now()
            phase = next
            bytes = Math.max(bytes, got)
            if (Number.isInteger(prog?.queue) && prog.queue >= 0) answered = true
            onProgress(prog, phase)
          })
        ).then(ok, (err) =>
          fail(err?.reason === SESSION_CLOSED ? err : peerError(err, username, port, secrets()))
        )
      })

    const downloadOne = async (activeClientRef, item, tmpDest, onProgress) => {
      const maxRetries = persistJobs ? DURABLE_RETRY_BACKOFF_MS.length : 3
      let activeClient = activeClientRef.client
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          const res = await downloadAttempt(activeClient, item, tmpDest, onProgress)
          activeClientRef.client = activeClient
          return res
        } catch (err) {
          // A download cut off by a settings change starts again on the new connection.
          const retryable =
            err?.reason === SESSION_CLOSED ||
            (persistJobs
              ? isTransientError(err)
              : /server session disconnected/i.test(String(err?.message || '')))
          if (attempt === maxRetries || closed || job.cancelled || !retryable) throw err
          const waitMs = persistJobs ? DURABLE_RETRY_BACKOFF_MS[attempt] : 2000 * (attempt + 1)
          Object.assign(job, {
            status: 'queued',
            phase: persistJobs ? 'retrying' : 'queued',
            queuePlace: null,
            speed: 0,
            ...(persistJobs
              ? {
                  note: `Connection paused — retrying in ${Math.round(waitMs / 1000)}s (${attempt + 1}/${maxRetries})…`
                }
              : {}),
            progressAt: Date.now()
          })
          saveJobs()
          onchange?.()
          await waitBackoff(job, waitMs)
          try {
            activeClient = await ensureLoggedIn()
            // ast-grep-ignore: js-no-empty-catch -- keep the existing client when reconnect has not finished yet; the next download attempt will surface any persistent login error
          } catch {}
        }
      }
    }

    let completedBytes = 0
    let lastNotify = 0
    const downloaded = []
    meta.activeRunner = true
    try {
      const activeClientRef = { client: initialClient || (await loginWithBackoff(job)) }
      for (let i = 0; i < items.length; i++) {
        if (closed || job.cancelled) throw new Error('Cancelled')
        const item = items[i]
        const usedNames = new Set(downloaded.map((d) => d.name.toLowerCase()))
        let destName = item.base
        if (usedNames.has(destName.toLowerCase())) {
          const ext = extname(destName)
          destName = `${String(i + 1).padStart(2, '0')} - ${basename(destName, ext)}${ext}`
        }
        const tmpDest = join(workDir, destName)

        const existingSize = persistJobs
          ? existingTrackSize(tmpDest, item, meta.completedFiles, destName)
          : 0
        if (existingSize > 0) {
          completedBytes += existingSize
          job.bytes = completedBytes
          job.file = basename(item.filename.replace(/\\/g, '/'))
          job.fileIndex = i + 1
          if (job.total != null && completedBytes > job.total) job.total = completedBytes
          downloaded.push({ name: destName, tmpPath: tmpDest, size: existingSize })
          continue
        }

        const existingPart = persistJobs ? partLen(tmpDest) : 0
        Object.assign(job, {
          status: 'queued',
          phase: 'queued',
          queuePlace: null,
          speed: 0,
          ...(persistJobs ? { bytes: completedBytes + existingPart } : {}),
          progressAt: Date.now(),
          file: basename(item.filename.replace(/\\/g, '/')),
          fileIndex: i + 1
        })
        if (persistJobs) delete job.note
        onchange?.()
        let rateAt = 0
        let rateBytes = 0
        const res = await downloadOne(activeClientRef, item, tmpDest, (prog, phase) => {
          const cur = Number(prog?.bytes) || 0
          const tot = Number(prog?.total) || 0
          if (tot > item.size) {
            item.size = tot
            const t = albumTotal()
            if (t != null) job.total = Math.max(job.total || 0, t)
          }
          const statusChanged = job.phase !== phase
          const now = Date.now()
          if (statusChanged || completedBytes + cur > job.bytes) job.progressAt = now
          job.phase = phase
          job.status = phase === 'transferring' || phase === 'completed' ? 'transferring' : 'queued'
          job.queuePlace =
            Number.isInteger(prog?.queue) && prog.queue >= 0 ? prog.queue : job.queuePlace
          job.bytes = completedBytes + cur
          if (phase !== 'transferring') {
            rateAt = 0
            job.speed = 0
          } else if (!rateAt) {
            rateAt = now
            rateBytes = job.bytes
          } else if (now - rateAt >= 1000) {
            const inst = ((job.bytes - rateBytes) * 1000) / (now - rateAt)
            job.speed = Math.round(job.speed ? job.speed * 0.5 + inst * 0.5 : inst)
            rateAt = now
            rateBytes = job.bytes
          }
          if (statusChanged || now - lastNotify >= 350) {
            lastNotify = now
            onchange?.()
          }
        })
        const finalSize = Number(res?.size) || statSync(tmpDest).size
        if (finalSize > item.size) item.size = finalSize
        completedBytes += finalSize
        if (finalSize > 0) transfersOk++
        job.bytes = completedBytes
        job.speed = 0
        if (persistJobs) delete job.note
        if (job.total != null && completedBytes > job.total) job.total = completedBytes
        if (!meta.completedFiles.includes(destName)) meta.completedFiles.push(destName)
        downloaded.push({ name: destName, tmpPath: tmpDest, size: finalSize })
        saveJobs()
        onchange?.()
      }

      if (closed || job.cancelled) throw new Error('Cancelled')
      job.status = 'announcing'
      job.phase = 'waiting'
      onchange?.()

      const tagList = downloaded.map((d) => readHeadTags(d.tmpPath))
      const lone = downloaded.length === 1 && !(callerId && ID.test(callerId) && !callerRelease)
      const needsPlace =
        lone &&
        !tagList[0]?.track &&
        !callerTrack &&
        !/^\d{1,3}(?!\d)/.test(basename(items[0].base, extname(items[0].base)))
      const single = lone
        ? placeSingleTrack({
            tags: tagList[0],
            filename: items[0].filename,
            release: callerRelease,
            track: callerTrack,
            position: needsPlace ? await folderPosition(username, items[0].filename) : null,
            fallbackTitle: rawTitle
          })
        : null
      if (single?.error)
        throw Object.assign(new Error(single.error), { status: 422, reason: 'unplaced' })
      const firstNamed = tagList.find((t) => t && (t.album || t.albumArtist || t.artist))
      const hint = peerFolderHint(items)
      const folderName = single
        ? single.folder
        : formatAlbumDir({
            artist: firstNamed?.albumArtist || firstNamed?.artist || hint?.artist || '',
            album: firstNamed?.album || hint?.album || '',
            year: firstNamed?.year || hint?.year || '',
            fallbackTitle: rawTitle
          })
      if (single) {
        if (!rawTitle)
          job.title = [single.trackTitle, single.albumTitle]
            .filter(Boolean)
            .join(' · ')
            .slice(0, MAX_TITLE)
        if (single.from === 'peer folder')
          job.note = `No album tag: placed in “${folderName}” from the peer's folder name.`
      } else if (!rawTitle && (firstNamed?.album || hint?.album)) {
        job.title =
          [
            firstNamed?.albumArtist || firstNamed?.artist || hint?.artist,
            firstNamed?.album || hint?.album
          ]
            .filter(Boolean)
            .join(' · ')
            .slice(0, MAX_TITLE) || folderName
      }

      if (closed || job.cancelled) throw new Error('Cancelled')
      const finalAlbumDir = join(stagingRoot, folderName)
      const placed = new Set()
      const place = () => {
        mkdirSync(finalAlbumDir, { recursive: true })
        // The list comes before the pin: a folder with a pin and no list counts every file in it as mirrored, and a
        // stop before the moves must not leave the files of another program in such a folder.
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
        const moves = downloaded.map((d, i) => ({ d, dst: dsts[i] }))
        // The plan is saved before the first file moves: a process that stops between two moves, or before the next
        // save, comes back with `placing` and finishes the moves (`finishPlacing`). It must not download again: the
        // next import adds the files. `root` is the import folder at plan time: a restart can sweep another folder
        // (this one was read-only or gone), and the files still go here.
        const placing = moves.map(({ d, dst }) => {
          const p = {
            from: basename(d.tmpPath),
            to: relative(stagingRoot, dst),
            root: resolve(stagingRoot),
            ...(sidecar ? { sidecar } : {}),
            // The download's bytes: a restart claims a file at `to` as this download only while it holds them
            // (`holdsCopy`), since an edit in place keeps the identity.
            sha256: copyDigest(d.tmpPath)
          }
          setIdentity(p, fileIdentity(d.tmpPath))
          return p
        })
        // The plan, its temp folder and `saved` are saved in one step: a job with a plan is saved, so it is never
        // downloaded again (`retryJob`). A plan that is not saved cannot finish after a stop between two moves: no
        // file moves, the job keeps no plan and may still be retried, and the downloads stay in the download folder.
        recordPartDir(job, stagingRoot, { placing, phase: 'importing', saved: true })
        try {
          for (const [i, { d, dst }] of moves.entries()) {
            placed.add(basename(dst))
            moveFile(d.tmpPath, dst, job.partDir.dir)
            // A copy across file systems is a new file: the plan takes its identity, so a list write that fails below
            // leaves the proof of which file at `to` is this download (the failed job's save writes the plan).
            setIdentity(job.placing[i], fileIdentity(dst))
            // The sidecar, then the list, before the note of a copy goes: once the note is gone, a restart's
            // `finishPlacing` that finds this file's download gone skips it, so what it would write must be on the
            // disk already. Noted as it lands: only the list keeps the file on the list of files the relay mirrored.
            if (sidecar) writeSidecar(dst, sidecar)
            listPlaced(finalAlbumDir, basename(dst), job.partDir.dir)
          }
        } finally {
          // A temp folder that does not go (the drive went offline) keeps its record, so a restart removes the copy
          // that a stopped move left in it.
          if (removePartDir(job.partDir, stagingRoot)) delete job.partDir
        }
        delete job.placing
        saveJobs()
        cleanupDir(workDir)
        onchange?.()
      }
      let finalScan = { scanned: 0, ingested: 0, items: [] }
      if (placeAndScan)
        finalScan = await placeAndScan(place, ctx, {
          cancelled: () => closed || job.cancelled,
          awaitLate: false
        })
      else place()
      const mine = (it) => placed.has(it.file) && it.rel === `${folderName}/${it.file}`
      // A placed file counts only on evidence: this import's write of it landed (with the sha256 of the bytes
      // written), or the ledger records it from an earlier import (src/providers/save-jobs.js `finishSave`).
      const wrote = new Map((finalScan?.items || []).filter(mine).map((it) => [it.file, it.sha256]))
      const recorded = finalScan?.recorded
      const shaOf = (name) => wrote.get(name) ?? recorded?.(`${folderName}/${name}`) ?? null
      const finish = (sha256s) => {
        Object.assign(job, {
          status: 'done',
          error: null,
          size: completedBytes,
          bytes: completedBytes,
          total: completedBytes,
          sha256s
        })
        saveJobs()
        onchange?.()
      }
      // A track the import refused is not in the library: the job fails with the reason, never "done". The files stay
      // saved for the next import; `saved` keeps Retry from downloading and placing them a second time.
      const notAdded = (count, reason) =>
        placed.size === 1
          ? `The track was not added to the library: ${reason}. The file is saved, and the next import tries it again.`
          : `${count} of ${placed.size} tracks were not added to the library: ${reason}. The files are saved, and the next import tries them again.`
      // The files are saved, but a channel write ran past its limit (src/mirror.js `scanFolder`). The job is not done
      // until that write lands: it shows the reason meanwhile.
      const pending = (finalScan?.late || []).filter(mine)
      const open = new Set(
        [...(finalScan?.failed || []), ...pending].filter(mine).map((it) => it.file)
      )
      // A placed file with no evidence is not in the library: the import stopped before it (at a close), or another
      // write of that path still ran. It fails the job as a refused file does; at a close, the job is kept for the
      // restart, which reports it.
      const missed = recorded ? [...placed].filter((n) => !open.has(n) && !shaOf(n)) : []
      const refused = [
        ...(finalScan?.failed || []).filter(mine),
        ...missed.map((file) => ({ file, error: 'the import did not reach it' }))
      ]
      const shas = [...placed]
        .filter((n) => !open.has(n))
        .map(shaOf)
        .filter(Boolean)
      if (pending.length) {
        Object.assign(job, { phase: 'importing', error: pending[0].error })
        saveJobs()
        onchange?.()
        Promise.all(pending.map((it) => it.written)).then((ops) => {
          if (closed || job.cancelled || job.status !== 'announcing') return
          const lost = ops.filter((op) => !op).length
          if (!lost && !refused.length) return finish([...shas, ...ops.map((op) => op.sha256)])
          Object.assign(job, {
            status: 'failed',
            phase: 'failed',
            error: notAdded(lost + refused.length, refused[0]?.error || 'the library write failed')
          })
          saveJobs()
          onchange?.()
        })
      } else if (refused.length)
        throw Object.assign(new Error(notAdded(refused.length, refused[0].error)), { status: 500 })
      else finish(shas)
      return {
        jobId,
        folder: folderName,
        files: downloaded.length,
        bytes: completedBytes,
        ingested: finalScan?.ingested || 0,
        ...(pending.length ? { pending: pending.length } : {}),
        items: finalScan?.items || [],
        ...(single
          ? {
              placed: {
                file: [...placed][0],
                from: single.from,
                release: single.release,
                note: job.note || null
              }
            }
          : {})
      }
    } catch (err) {
      if (persistJobs && closed && !job.cancelled) {
        Object.assign(job, { status: 'queued', phase: 'queued', queuePlace: null, speed: 0 })
        saveJobs()
        throw Object.assign(new Error('Cancelled'), { status: 502 })
      }
      if (!persistJobs || job.cancelled) cleanupDir(workDir)
      if (!job.cancelled) {
        job.status = 'failed'
        job.phase = 'failed'
        job.error = scrub(err?.message || String(err), secrets())
        meta.transientFailure = !job.saved && isTransientError(err)
        if (job.saved) job.note = 'The files are saved, and the next import tries them again.'
        else if (persistJobs) job.note = 'Progress saved — tap Retry to continue.'
        notePeerFailure(err)
      }
      job.speed = 0
      saveJobs()
      onchange?.()
      throw Object.assign(new Error(job.error || 'Cancelled'), { status: err?.status || 502 })
    } finally {
      meta.activeRunner = false
    }
  }

  function trimJobs() {
    if (jobs.size <= 48) return
    for (const [id, j] of jobs) {
      // A job with a pending `placing` holds the only full copy of its tracks in its download folder.
      if (j.placing) continue
      if (j.status === 'done' || j.status === 'failed' || j.status === 'cancelled') {
        const meta = jobMeta.get(id)
        if (persistJobs && meta?.workDir) cleanupDir(meta.workDir)
        jobs.delete(id)
        jobMeta.delete(id)
        if (jobs.size <= 32) break
      }
    }
  }

  async function mirror(payload = {}, ctx) {
    if (!configured()) {
      await ensureAddon()
      throw Object.assign(new Error('Soulseek is not configured'), { status: 400 })
    }
    const username = String(payload.username || '').trim()
    if (!username) throw Object.assign(new Error('username is required'), { status: 400 })
    const rawFiles = Array.isArray(payload.files) ? payload.files : []
    const items = []
    for (const entry of rawFiles) {
      const named = typeof entry === 'string' ? entry.trim() : String(entry?.filename || '').trim()
      if (!named) continue
      const known = knownFile(username, named)
      const filename = known ? known.filename : named
      const normPath = filename.replace(/\\/g, '/')
      const base = basename(normPath)
      if (!base || !MEDIA_FILE.test(base)) continue
      const size =
        typeof entry === 'object' &&
        entry !== null &&
        Number.isFinite(Number(entry.size)) &&
        Number(entry.size) > 0
          ? Math.trunc(Number(entry.size))
          : known?.size || 0
      items.push({ filename, base: safeSegment(base, 'track.flac'), size })
    }
    if (!items.length)
      throw Object.assign(new Error('files must list at least one audio file'), { status: 400 })

    const c = await ensureLoggedIn()
    const callerId = typeof payload.id === 'string' ? payload.id.trim().toLowerCase() : ''
    const callerRelease = parseRelease(callerId) || parseRelease(payload.releaseId)
    const rawTitle =
      typeof payload.title === 'string' ? payload.title.trim().slice(0, MAX_TITLE) : ''
    // A caller that names the track (`mb:<release>:s01e05`) gives its number to a lone file with none of its own.
    const callerTrack = Number(/:s\d{2}e(\d{2,3})$/.exec(callerId)?.[1]) || null

    const jobId = randomUUID()
    // The album's size once every file's size is known (from the caller, an earlier search or browse, or the peer as
    // each transfer starts); null until then, so a percentage is never computed against a partial sum.
    const albumTotal = () =>
      items.every((f) => f.size > 0) ? items.reduce((sum, f) => sum + f.size, 0) : null
    const job = {
      jobId,
      id: callerId && ID.test(callerId) ? callerId : callerRelease,
      title: rawTitle || peerFolderHint(items)?.album || 'Album download',
      plugin: 'soulseek',
      channel: true,
      private: false,
      // 'queued' (waiting on the peer) | 'transferring' | 'announcing' | 'done' | 'failed' | 'cancelled'
      status: 'queued',
      created: Date.now(),
      peer: username,
      file: basename(items[0].filename.replace(/\\/g, '/')),
      fileIndex: 1,
      fileCount: items.length,
      // The addon's transfer phase: 'queued' | 'connecting' | 'transferring' | 'completed' | 'failed' | 'cancelled'
      phase: 'queued',
      queuePlace: null,
      speed: 0,
      listenPort: advertisedPort(),
      bytes: 0,
      total: albumTotal(),
      error: null,
      cancelled: false,
      progressAt: Date.now()
    }
    if (ctx) hostCtx = ctx
    trimJobs()
    jobs.set(jobId, job)
    const workDir = join(storage, persistJobs ? `.slsk-job-${jobId}` : `.slsk-tmp-${jobId}`)
    jobMeta.set(jobId, {
      request: { username, callerId, callerRelease, rawTitle, callerTrack },
      items,
      workDir,
      completedFiles: [],
      activeRunner: false,
      transientFailure: false,
      autoResumes: 0
    })
    saveJobs()
    onchange?.()

    mkdirSync(workDir, { recursive: true, mode: 0o700 })

    const runDownload = () => executeJob(jobId, c, ctx)

    if (payload.wait === true) {
      return runDownload()
    }
    runDownload().catch(() => {})
    return { queued: true, job: publicSlskJob(job) }
  }

  function cleanupDir(dir) {
    try {
      rmSync(dir, { recursive: true, force: true })
      // ast-grep-ignore: js-no-empty-catch -- best-effort removal of temp staging directory
    } catch {}
  }

  // The place `filename` sorts at among the media files of its folder on the peer (1-based), from the peer's share
  // list (cached after a browse, else asked for now), or null. Names sort the way a person reads them, so "A2"
  // comes before "A10" and side A before side B.
  async function folderPosition(username, filename) {
    const norm = (s) => String(s).replace(/\\/g, '/')
    const want = norm(filename)
    const dir = want.slice(0, want.lastIndexOf('/') + 1)
    const parts = (s) =>
      s
        .toLowerCase()
        .split(/(\d+)/)
        .map((p, i) => (i % 2 ? Number(p) : p))
    const natural = (a, b) => {
      const x = parts(a)
      const y = parts(b)
      for (let i = 0; i < Math.min(x.length, y.length); i++)
        if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1
      return x.length - y.length
    }
    try {
      const { files } = await browse({ username })
      const names = files
        .map((f) => norm(f.filename))
        .filter((f) => f.startsWith(dir) && !f.slice(dir.length).includes('/'))
        .sort(natural)
      const at = names.indexOf(want)
      return at >= 0 ? at + 1 : null
    } catch {
      return null
    }
  }

  // `idleMs`: how long a waiting or transferring job has gone without a phase change or a new byte, so a client can
  // tell a slow peer from a stuck one without comparing clocks.
  function publicSlskJob({ cancelled: _c, progressAt, placing, partDir: _d, ...rest }) {
    const waiting = rest.status === 'queued' || rest.status === 'transferring'
    return {
      ...rest,
      ...(persistJobs && rest.status === 'failed' && (!rest.saved || placing)
        ? { retryable: true }
        : {}),
      idleMs: waiting ? Date.now() - progressAt : null
    }
  }

  function listJobs() {
    return [...jobs.values()].map(publicSlskJob)
  }

  function getJob(jobId) {
    const j = jobs.get(jobId)
    return j ? publicSlskJob(j) : null
  }

  function cancelJob(jobId) {
    const j = jobs.get(jobId)
    if (!j) return null
    const meta = jobMeta.get(jobId)
    // Cancel works until this album's own import starts: while it waits for another import, nothing is placed yet.
    if (
      j.status === 'queued' ||
      j.status === 'transferring' ||
      (j.status === 'announcing' && j.phase === 'waiting')
    ) {
      j.cancelled = true
      j.status = 'cancelled'
      notifyWake()
      if (persistJobs && meta && !meta.activeRunner) cleanupDir(meta.workDir)
      saveJobs()
      onchange?.()
      return publicSlskJob(j)
    }
    if (j.status !== 'announcing') {
      // A job with files not yet placed holds the only full copy: it goes only once the moves succeed.
      if (j.placing && meta) {
        // A temp folder that a restart could not remove goes first: its part copy can take the room that the moves
        // need.
        if (removeStalePartDir(j.partDir, j.placing, meta.workDir, saveJobs)) delete j.partDir
        const failure = finishPlacing(j, meta.workDir)
        if (failure) {
          j.error = placingError(failure)
          saveJobs()
          onchange?.()
          return publicSlskJob(j)
        }
      }
      if (persistJobs && meta?.workDir) cleanupDir(meta.workDir)
      jobs.delete(jobId)
      jobMeta.delete(jobId)
      saveJobs()
      onchange?.()
      return { ...publicSlskJob(j), status: 'removed' }
    }
    return publicSlskJob(j)
  }

  function retryJob(jobId, ctx) {
    if (!persistJobs || closed) return null
    if (ctx) hostCtx = ctx
    const j = jobs.get(jobId)
    const meta = jobMeta.get(jobId)
    if (!j || !meta) return null
    if (j.status !== 'failed' || meta.activeRunner) return publicSlskJob(j)
    // A saved job holds its downloads: a retry finishes their moves into the import folder and never downloads again.
    if (j.saved) {
      if (!j.placing) return publicSlskJob(j)
      // A temp folder that a restart could not remove goes first: its part copy can take the room that the moves need.
      if (removeStalePartDir(j.partDir, j.placing, meta.workDir, saveJobs)) delete j.partDir
      const failure = finishPlacing(j, meta.workDir)
      j.error = failure
        ? placingError(failure)
        : 'The files are in the import folder. The next import adds them.'
      saveJobs()
      onchange?.()
      return publicSlskJob(j)
    }
    Object.assign(j, {
      status: 'queued',
      phase: 'queued',
      error: null,
      cancelled: false,
      speed: 0,
      queuePlace: null,
      progressAt: Date.now()
    })
    delete j.note
    meta.transientFailure = false
    meta.autoResumes = 0
    saveJobs()
    onchange?.()
    executeJob(jobId, null, ctx || hostCtx).catch(() => {})
    return publicSlskJob(j)
  }

  function resumePersisted(ctx) {
    if (ctx) hostCtx = ctx
    if (!persistJobs || closed || !configured()) return
    let started = false
    for (const [id, j] of jobs) {
      const meta = jobMeta.get(id)
      if (!meta || meta.activeRunner || j.cancelled || j.status !== 'queued') continue
      j.progressAt = Date.now()
      started = true
      executeJob(id, null, ctx || hostCtx).catch(() => {})
    }
    if (started) onchange?.()
  }

  function wakeJobs(ctx) {
    if (ctx) hostCtx = ctx
    notifyWake()
    if (!persistJobs || closed || !configured()) return 0
    let active = 0
    let started = false
    for (const [id, j] of jobs) {
      const meta = jobMeta.get(id)
      if (!meta || j.cancelled) continue
      if (meta.activeRunner) {
        active++
        continue
      }
      // A saved album is imported by the next scan; resuming it would download and place it a second time.
      if (j.saved) continue
      const resumeQueued = j.status === 'queued'
      const resumeTransient =
        j.status === 'failed' && meta.transientFailure && meta.autoResumes < MAX_AUTO_WAKE_RESUMES
      if (resumeQueued || resumeTransient) {
        if (resumeTransient) meta.autoResumes++
        Object.assign(j, {
          status: 'queued',
          phase: 'queued',
          error: null,
          speed: 0,
          queuePlace: null,
          progressAt: Date.now()
        })
        delete j.note
        active++
        started = true
        executeJob(id, null, ctx || hostCtx).catch(() => {})
      }
    }
    if (started) {
      saveJobs()
      onchange?.()
    }
    return active
  }

  function configure({ slskUser: nextUser, slskPass: nextPass, slskServer: nextServer } = {}) {
    let changed = false
    if (nextUser !== undefined && String(nextUser).trim() !== creds.user) {
      creds.user = String(nextUser).trim()
      changed = true
    }
    if (nextPass !== undefined && String(nextPass) !== creds.pass) {
      creds.pass = String(nextPass)
      changed = true
    }
    if (nextServer !== undefined) {
      const s = String(nextServer).trim() || DEFAULT_SERVER
      if (s !== creds.server) {
        creds.server = s
        changed = true
      }
    }
    if (changed) {
      closeClient()
      if (configured() && addonState === 'unloaded') {
        ensureAddon().then(
          () => {
            onchange?.()
          },
          () => {}
        )
      }
      onchange?.()
      if (persistJobs) wakeJobs(hostCtx)
    }
  }

  function info() {
    // Probe addon availability lazily when configured, or report current known state without crashing.
    const isCfg = configured()
    const activeJobs = [...jobs.values()].filter(
      (j) => j.status === 'queued' || j.status === 'transferring' || j.status === 'announcing'
    ).length
    if (addonState === 'unavailable') {
      return {
        status: 'unavailable',
        available: false,
        configured: isCfg,
        connected: false,
        activeJobs,
        searchCap: SOULSEEK_SEARCH_CAP
      }
    }
    const st = client ? client.state() : null
    let status = 'configured'
    if (!isCfg) status = 'not configured'
    else if (st?.logged_in) status = 'connected'
    return {
      status,
      available: addonState === 'loaded' ? true : null,
      configured: isCfg,
      connected: Boolean(st?.logged_in),
      activeJobs,
      searchCap: SOULSEEK_SEARCH_CAP,
      // Where mirrors land, by kind only ('import folder' | 'storage' …): /v1/plugins is public and never names a path.
      staging: stagingLabel,
      // Port peers connect back to: the bound port once signed in (0 = the configured port could not be opened),
      // null before the first sign-in. `listenPortSetting` 0 means "OS picks one each start".
      listenPort: st ? Number(st.listen_port) || 0 : null,
      listenPortSetting: listenPort,
      // This session's evidence: peers that could not reach us vs transfers that moved bytes.
      inboundFailures,
      lastInboundFailure,
      transfersOk
    }
  }

  async function stop() {
    closed = true
    for (const j of jobs.values()) {
      if (persistJobs) {
        if (
          j.status === 'queued' ||
          j.status === 'transferring' ||
          (j.status === 'announcing' && j.phase === 'waiting')
        ) {
          j.status = 'queued'
          j.phase = 'queued'
          j.speed = 0
          j.queuePlace = null
        }
      } else {
        if (j.status === 'queued' || j.status === 'transferring') j.cancelled = true
        // A mirror waiting for another import has placed nothing: closing ends it as a cancel, not as a failure.
        if (j.status === 'announcing' && j.phase === 'waiting') {
          j.cancelled = true
          j.status = 'cancelled'
        }
      }
    }
    notifyWake()
    saveJobs()
    closeClient()
  }

  if (persistJobs) loadPersistedJobs()
  // Probe addon availability lazily when configured so /v1/plugins stays unconfigured-inert when credentials are empty,
  // and reports `unavailable` when configured on a platform without a prebuild.
  if (configured())
    ensureAddon().then(
      () => {
        onchange?.()
      },
      () => {}
    )

  return {
    name: 'soulseek',
    description:
      'Finds and mirrors lossless albums from Soulseek peers into the one-level album staging folder',
    async run(payload = {}, ctx) {
      if (!configured()) {
        await ensureAddon()
        return {
          skipped: true,
          status: addonState === 'unavailable' ? 'unavailable' : 'not configured'
        }
      }
      if (payload?.action === 'browse') return browse(payload)
      if (
        payload?.action === 'search' ||
        (typeof payload?.query === 'string' && !Array.isArray(payload?.files))
      ) {
        return search(payload)
      }
      if (Array.isArray(payload?.files)) {
        return mirror(payload, ctx)
      }
      await ensureLoggedIn()
      return { ok: true, ...info() }
    },
    search,
    browse,
    mirror,
    configure,
    listJobs,
    getJob,
    cancelJob,
    retryJob,
    wakeJobs,
    resumePersisted,
    stop,
    info
  }
}
