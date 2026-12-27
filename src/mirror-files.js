import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { basename, dirname, extname, join, sep } from 'node:path'
import { createHash } from 'node:crypto'
import b4a from 'b4a'
import { ID, MAX_TITLE, MEDIA_FILE } from './protocol.js'
import { albumKey, parseTags } from './tags.js'
import { readJsonState } from './state-file.js'
import { logger } from '#logger'
import { ALBUM_PIN, RELEASE_ID } from './providers/staging.js'

// Infers a canonical PearTube ID (`imdb:tt...:s01e02`, `mb:<release>:s01e03`, `album:<hash>:s01e03`,
// `imdb:tt...`, or `clip:<slug>`) from a filename, its own tags, or a sidecar.
//
// Music comes first when the file carries tags: an album's identity is the release, not the file name, and a folder of
// "01 - Intro.flac" files names nothing. The album is decided once per folder (`albumIdentity`) and handed in, because
// a compilation names a different artist on every track and a folder where only some rips carry a MusicBrainz id must
// still be one album. `title` is the album on every track, the way an episode's title is its show's name: the clients
// name a group from its first row, so a track's own name travels in `music` instead.
export function inferMediaMeta(filePath, sidecar = null, tags = null, album = null) {
  const stem = basename(filePath, extname(filePath))
  if (sidecar && typeof sidecar.id === 'string' && ID.test(sidecar.id.toLowerCase())) {
    return {
      id: sidecar.id.toLowerCase(),
      title: String(sidecar.title || stem).slice(0, MAX_TITLE)
    }
  }
  // A file in an album folder joins that album even when its own tags are missing or partial: its track number is
  // its own, else the leading number in its name ("03 - ..."), else the caller passes the position it sits at. A
  // folder of untagged rips is exactly the case tags exist to rescue, so it must not fall through to `clip:`; nor
  // must a lone untagged track in a folder pinned to its album (a single-track mirror).
  // No release means no album identity (no tag in the folder names one): `album.release` would print as "undefined".
  if (album?.release && (tags || album.tracks > 1 || album.pinned)) {
    const fromName = /^(\d{1,3})\b/.exec(stem)
    const track =
      clamp(tags?.track, 1, 999) ||
      clamp(fromName && Number(fromName[1]), 1, 999) ||
      clamp(album.position, 1, 999)
    if (track) {
      const disc = clamp(tags?.disc, 1, 99) || 1
      const se = `s${String(disc).padStart(2, '0')}e${String(track).padStart(2, '0')}`
      const named = tags?.title || (/^\d{1,3}\s*[-._ ]+\s*(.+)$/.exec(stem) || [])[1] || stem
      return {
        id: `${album.release}:${se}`,
        title: album.title,
        music: {
          title: named,
          artist: tags?.artist || tags?.albumArtist || album.artist || undefined
        }
      }
    }
  }
  const imdb = stem.match(/\b(tt\d{6,10})\b/i)
  const ep = stem.match(/\bs(\d{2})e(\d{2,3})\b/i)
  if (imdb && ep) {
    const cleanTitle = stem
      .replace(/\btt\d{6,10}\b/gi, '')
      .replace(/\bs\d{2}e\d{2,3}\b/gi, '')
      .replace(/[._-]+/g, ' ')
      .trim()
    return { id: `imdb:${imdb[1].toLowerCase()}:s${ep[1]}e${ep[2]}`, title: cleanTitle || stem }
  }
  if (imdb) {
    const cleanTitle = stem
      .replace(/\btt\d{6,10}\b/gi, '')
      .replace(/[._-]+/g, ' ')
      .trim()
    return { id: `imdb:${imdb[1].toLowerCase()}`, title: cleanTitle || stem }
  }
  const slug = stem.toLowerCase().replace(/[^a-z0-9]+/g, '')
  const suffix =
    slug.length >= 4
      ? slug.slice(0, 24)
      : createHash('sha256').update(stem).digest('hex').slice(0, 12)
  return { id: `clip:${suffix}`, title: stem.replace(/[._]+/g, ' ').trim() || stem }
}

// The id suffix is `s<disc>e<track>`: two digits each, three for a track, so an out-of-range or unparseable number
// would produce an id `decodeOp` rejects and abort the whole scan. Clamp instead, and let `null` mean "not stated".
const clamp = (v, lo, hi) => (Number.isSafeInteger(v) && v >= lo ? Math.min(v, hi) : null)

// One album's identity, from every tagged file in its folder rather than from any single one of them.
//
// The release id wins when the folder agrees on one: it is what makes two rips of the same album land on the same
// tracks, and it survives a rename. The convention tags only some files of a folder, so one id from any file that has
// it is taken. Without one, the album's names and year are hashed; the year is the first four digits only, since a
// reissue and a full date would otherwise split one album, and `albumKey` folds case, punctuation and accents so a
// differently-typed folder still agrees.
function albumIdentity(files) {
  let mbid = null
  let discogs = null
  const names = new Map()
  // Every tagged file names the album, numbered or not (a vinyl rip tags no track numbers); only a numbered one, or
  // a file already announced under a release, vouches for a release id.
  for (const t of files) {
    if (!t) continue
    if (!mbid && t.track && t.mbid) mbid = t.mbid
    if (!discogs && t.track && t.discogs) discogs = t.discogs
    if (t.album) {
      const artist = t.albumArtist || t.artist || ''
      const key = albumKey({ albumArtist: artist, album: t.album, year: t.year })
      names.set(key, (names.get(key) || 0) + 1)
    }
  }
  // The most common album across the folder: a bonus track or a guest credit does not rename the release.
  const best = [...names.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
  if (!best && !mbid && !discogs) return null
  const named = [...files].find(
    (t) =>
      t &&
      t.album &&
      albumKey({ albumArtist: t.albumArtist || t.artist || '', album: t.album, year: t.year }) ===
        best
  )
  let release
  if (mbid) release = `mb:${mbid}`
  else if (discogs) release = `discogs:r${discogs}`
  else release = `album:${createHash('sha256').update(best).digest('hex').slice(0, 20)}`
  const title = [named?.albumArtist || named?.artist, named?.album]
    .filter(Boolean)
    .join(' · ')
    .slice(0, MAX_TITLE)
  // A track with no number of its own takes the place it sorts at, so a folder of untagged rips is still one album.
  return {
    release,
    title: title || basename(named?.file || '') || 'Untitled album',
    tracks: files.filter(Boolean).length
  }
}

// The release a folder is pinned to (`<folder>/.peartube-album.json` `{ release, title?, artist? }`), or null. Dot
// names are skipped by the media walk, so the pin is never itself imported.
function readAlbumPin(folder) {
  try {
    const pin = readJsonState(join(folder, ALBUM_PIN), { quarantine: false })
    if (typeof pin?.release !== 'string' || !RELEASE_ID.test(pin.release)) return null
    return {
      release: pin.release,
      title: typeof pin.title === 'string' ? pin.title.slice(0, MAX_TITLE) : '',
      artist: typeof pin.artist === 'string' ? pin.artist.slice(0, MAX_TITLE) : ''
    }
  } catch {
    return null
  }
}

// The stat of the file at `full` when it holds the bytes with `sha256` and the name still leads to that file,
// unchanged, after the read; else null. The bytes come from one open file. A name that leads to a FIFO or a device
// must not hold the read or the stop: the open does not wait where the system allows it, and only a regular file is
// read.
export async function landedFile(full, sha256) {
  const fd = openSync(full, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0))
  let stream = null
  try {
    const read = fstatSync(fd)
    if (!read.isFile()) return null
    const hash = createHash('sha256')
    stream = createReadStream(full, { fd })
    for await (const chunk of stream) hash.update(chunk)
    const now = lstatSync(full, { throwIfNoEntry: false })
    const same =
      now && ['ino', 'dev', 'size', 'mtimeMs', 'ctimeMs'].every((k) => now[k] === read[k])
    return same && hash.digest('hex') === sha256 ? read : null
  } finally {
    // The stream closes the file once it ends or fails; with no stream, the file is closed here.
    if (stream) stream.destroy()
    else closeSync(fd)
  }
}

// Whether files can be created in `dir` (made if missing): a read-only bind mount reports as present but refuses writes.
export function writableDir(dir) {
  const probe = join(
    dir,
    `.peartube-write-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
  )
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(probe, '')
    unlinkSync(probe)
    return true
  } catch {
    return false
  }
}

// Whether `full` is still the file a ledger `row` recorded: a plain file of its size, mtime and sha256, in a folder
// that a link does not redirect out of `root`.
export async function isRecordedFile(full, row, root) {
  // The folder first: a missing file behind a redirected folder must not count as gone.
  const real = realpathSync(dirname(full))
  const realRoot = realpathSync(root)
  if (real !== realRoot && !real.startsWith(realRoot + sep)) return false
  const st = lstatSync(full)
  if (!st.isFile() || st.size !== row.size || Math.trunc(st.mtimeMs) !== row.mtimeMs) return false
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(full)) hash.update(chunk)
  return hash.digest('hex') === row.sha256 && sameFile(lstatSync(full), st)
}

// Whether the stat `now` of a path is the file of the earlier stat `then`, unchanged.
export function sameFile(now, then) {
  return (
    now.isFile() &&
    now.ino === then.ino &&
    now.dev === then.dev &&
    now.size === then.size &&
    now.mtimeMs === then.mtimeMs &&
    now.ctimeMs === then.ctimeMs
  )
}

// The tag read is bounded and never through the blob server: a core must not be opened just to name a track, and the
// announce is written from the staged file before the core exists. 1 MiB covers a FLAC picture block plus every
// comment an album carries; a file whose tags sit past it falls back to its name, as before. Synchronous, because a
// scan names every file of an album before it writes any of them, and the whole read is a few ms off page cache.
const TAG_BYTES = 1024 * 1024
export function readTags(full) {
  let fd = -1
  try {
    fd = openSync(full, 'r')
    const buf = b4a.alloc(Math.min(fstatSync(fd).size, TAG_BYTES))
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
      } catch (err) {
        logger.debug('mirror tag fd close failed:', err?.message || err)
      }
    }
  }
}

// Album folders are one level deep, so the walk cannot follow a directory into itself and cannot loop. `withFileTypes`
// reports a directory by its own type, not by what a symlink points at, so a symlinked folder is skipped instead of
// publishing files from outside the import folder. Dot and `@` names are skipped, which keeps macOS `._01.flac` and
// Synology's `@eaDir` out; both would otherwise match MEDIA_FILE and land as clips.
const SKIP_NAME = /^[.@]/
const cmpName = (a, b) => {
  if (a.name < b.name) return -1
  if (a.name > b.name) return 1
  return 0
}
export function listMedia(root) {
  const out = []
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const dirent of entries.sort(cmpName)) {
    const name = dirent.name
    if (SKIP_NAME.test(name)) continue
    const full = join(root, name)
    if (dirent.isDirectory()) {
      let kids
      try {
        kids = readdirSync(full, { withFileTypes: true })
      } catch {
        continue
      }
      for (const kid of kids.sort(cmpName)) {
        if (SKIP_NAME.test(kid.name) || kid.isDirectory() || !MEDIA_FILE.test(kid.name)) continue
        const path = join(full, kid.name)
        const st = statOf(path)
        if (st) out.push({ rel: `${name}/${kid.name}`, dir: name, full: path, st })
      }
      continue
    }
    if (!MEDIA_FILE.test(name)) continue
    const st = statOf(full)
    if (st) out.push({ rel: name, dir: null, full, st })
  }
  return out
}
function statOf(path) {
  try {
    const st = statSync(path)
    return st.isFile() && st.size > 0 ? st : null
  } catch {
    return null
  }
}

// One album's identity per folder, decided from every file in it that has tags, before the first track is read.
// Files already imported contribute the id they were stored with, so adding a track to an album that is already on
// the channel does not renumber its neighbours when the new file's tags read differently. A folder pinned to a
// release (`.peartube-album.json`, written by a mirror that was told which album it fills) takes that release
// over anything its files' tags say.
export async function albumFor(group, root, ledgerKeyOf, watchLedger) {
  const tags = []
  for (const f of group) {
    const prev = watchLedger[ledgerKeyOf(f)]
    const hit = prev?.id?.match(
      /^(mb:[0-9a-f]{32}|discogs:r\d{1,12}|album:[0-9a-f]{20}):s\d{2}e\d{2,3}$/
    )
    if (hit)
      tags.push({
        track: 1,
        mbid: hit[1].startsWith('mb:') ? hit[1].slice(3) : null,
        discogs: hit[1].startsWith('discogs:r') ? hit[1].slice('discogs:r'.length) : null
      })
    else tags.push(readTags(f.full))
  }
  const identity = albumIdentity(tags.map((t, i) => (t ? { ...t, file: group[i].full } : null)))
  const pinned = readAlbumPin(join(root, group[0].dir))
  if (!pinned) return identity
  return {
    release: pinned.release,
    title: pinned.title || identity?.title || group[0].dir,
    artist: pinned.artist,
    tracks: group.length,
    pinned: true
  }
}
