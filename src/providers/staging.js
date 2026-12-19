// What every source provider shares about the staging (import) folder: how an album folder is named and pinned, and
// how the files a relay put there itself are told from the owner's.
import { existsSync, readdirSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { readJsonState, writeJsonState } from '../state-file.js'

// A mirror told which album it fills pins its folder to that release in this dot file (skipped by the media walk);
// the importer then announces every file in the folder under it, whatever the files' tags say. Source bytes are never
// rewritten, so a mirrored file's sha256 is the hash of exactly what the source served. `{ release, title?, artist? }`:
// `artist` names the album's artist for files that carry no tags the importer reads (M4A).
export const ALBUM_PIN = '.peartube-album.json'

// The release that the ALBUM_PIN of `dir` names, or null when `dir` has no pin. Throws when a pin is there but cannot
// be read or names no release, or when only a moved-aside copy of a pin is there: then nothing shows whose folder it
// is, so no save may take it or write a new pin. The pin stays where it is (no quarantine). The loader keeps the
// path blocked after a failed read, so every later read fails too, also with the pin gone, until a read finds a
// valid pin.
export function pinnedRelease(dir) {
  return (
    readJsonState(join(dir, ALBUM_PIN), {
      onMissing: () => null,
      quarantine: false,
      validate: (pin) => typeof pin?.release === 'string' && pin.release !== ''
    })?.release ?? null
  )
}

// `yt:`, `sc:`, and `rmb:` are source-provider namespaces: an album saved from them never answers for an
// `mb:`/`discogs:`/`album:` release, so nobody asking for a release is handed a lossy copy.
export const RELEASE_ID =
  /^(mb:[0-9a-f]{32}|discogs:r\d{1,12}|album:[0-9a-f]{20}|yt:[0-9a-f]{20}|sc:[0-9a-f]{20}|rmb:[0-9a-f]{20})$/
// The files this relay mirrored into an album folder, by name, in this dot file. Deleting an entry deletes its file
// only when the file is listed here (or sits in `<storage>/staging`, where nothing else writes): a file the owner put
// in the import folder is theirs, and only its announce goes.
export const MIRRORED_LIST = '.peartube-mirrored.json'
export const STAGED_OWNERS = '.peartube-owners.json'

function readOwners(dir) {
  return readJsonState(join(dir, STAGED_OWNERS), {
    onMissing: () => null,
    quarantine: false,
    validate: (v) =>
      Boolean(
        v?.version === 1 &&
        v.owners &&
        typeof v.owners === 'object' &&
        !Array.isArray(v.owners) &&
        Object.values(v.owners).every((key) => typeof key === 'string' && key.trim())
      )
  })?.owners
}

// Persist before the move, not after: a crash can leave only the media and this note.
export function markStaged(dir, paths, accountKey) {
  if (!accountKey) throw new Error('Cannot place files without their account.')
  const owners = readOwners(dir) || {}
  for (const path of paths) owners[basename(path)] = accountKey
  writeJsonState(join(dir, STAGED_OWNERS), { version: 1, owners }, { mode: 0o600, spaces: 0 })
}

// A later user file can reuse the deleted name, including a case or Unicode alias.
export function forgetStaged(dir, file) {
  const owners = readOwners(dir)
  if (!owners) return
  const key = nameKey(file)
  let changed = false
  for (const name of Object.keys(owners)) {
    if (nameKey(name) !== key) continue
    delete owners[name]
    changed = true
  }
  if (changed)
    writeJsonState(join(dir, STAGED_OWNERS), { version: 1, owners }, { mode: 0o600, spaces: 0 })
}

// null means a user file; an empty key means unknown ownership, never an anonymous account.
export function stagedOwners(dir) {
  try {
    const owners = readOwners(dir)
    const list = readJsonState(join(dir, MIRRORED_LIST), {
      onMissing: () => null,
      quarantine: false,
      validate: Array.isArray
    })
    const mirrored = list && new Set(list.map(nameKey))
    const pinned = !list && existsSync(join(dir, ALBUM_PIN))
    const keyed = new Map()
    for (const [file, key] of Object.entries(owners || {})) {
      const normalized = nameKey(file)
      keyed.set(normalized, keyed.has(normalized) && keyed.get(normalized) !== key ? '' : key)
    }
    return (name) => {
      const key = nameKey(name)
      return keyed.get(key) ?? (pinned || mirrored?.has(key) ? '' : null)
    }
  } catch {
    // Unreadable ownership metadata cannot turn a provider file into an ordinary watch import.
    return () => ''
  }
}

// True when a file is at `path`, or its sidecar (`<path>.json`) is. A file placed beside a sidecar that another program
// wrote would pair with it: the import reads it as the file's sidecar, and a removal of the file deletes it.
export function nameTaken(path) {
  return existsSync(path) || existsSync(`${path}.json`)
}

// The last numbered name that `freePath` tries: `<stem> (999)<ext>`.
const LAST_FREE_NUMBER = 999

// The key by which a case-insensitive or normalization-insensitive volume (APFS, HFS+, NTFS, exFAT) can compare two
// names: `Clip` and `clip`, or `Café` in NFC and in NFD, can be one file there. Two names with one key are never given
// to two files, on any host.
const nameKey = (path) => path.toUpperCase().toLowerCase().normalize('NFC')

// The keys of the paths in `taken` and of the names in `dir` (none when `dir` is not made yet).
function takenKeys(dir, taken) {
  const keys = new Set()
  for (const path of taken || []) keys.add(nameKey(path))
  let names = []
  try {
    names = readdirSync(dir)
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  for (const n of names) keys.add(nameKey(join(dir, n)))
  return keys
}

// `<dir>/<name>`, or `<stem> (2)<ext>` up to `<stem> (999)<ext>` when that name is taken: a mirror never overwrites a
// file already there, or pairs with a sidecar already there. A name is taken when its key (`nameKey`) or the key of
// its sidecar (`<name>.json`) is the key of a name in `dir` or of a path in `taken`, or when `nameTaken` finds it.
// `taken`: paths already given to other files of the same placement, which are not on disk yet. Throws (`EEXIST`)
// when every one of those names is taken.
export function freePath(dir, name, taken = null) {
  return firstFree(dir, name, takenKeys(dir, taken))
}

function firstFree(dir, name, keys) {
  const ext = extname(name)
  const stem = basename(name, ext)
  for (let n = 1; n <= LAST_FREE_NUMBER; n++) {
    const candidate = join(dir, n === 1 ? name : `${stem} (${n})${ext}`)
    const key = nameKey(candidate)
    if (!keys.has(key) && !keys.has(`${key}.json`) && !nameTaken(candidate)) return candidate
  }
  throw Object.assign(
    new Error(
      `No free name for “${name}” in its folder: “${stem} (${LAST_FREE_NUMBER})${ext}” and every name before it are taken`
    ),
    { code: 'EEXIST' }
  )
}

// A free path in `dir` for each of `names`, all chosen before the first file moves: two files never get the same
// name or two names with one key, and a folder with no free name for one file fails the placement before it places
// any file.
export function freePaths(dir, names) {
  const keys = takenKeys(dir, null)
  return names.map((name) => {
    const dst = firstFree(dir, name, keys)
    keys.add(nameKey(dst))
    return dst
  })
}

// `s` cut to at most `max` UTF-8 bytes, between characters. A file name is limited in bytes (255 on most
// filesystems), not in characters: 84 Chinese characters are 252 bytes.
export function clipBytes(s, max) {
  let bytes = 0
  let out = ''
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    bytes += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes > max) break
    out += ch
  }
  return out
}

// One folder or file name: at most 140 characters and 180 bytes, which leaves room for a track number, an
// extension, a `[YouTube]` marker and a ` (2)` suffix under 255 bytes.
export function safeSegment(raw, fallback) {
  const clean = clipBytes(
    String(raw || '')
      .replace(/[/\\:*?"<>|\x00-\x1f]+/g, ' ')
      .replace(/^[.@\s]+/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 140),
    180
  ).replace(/[.\s]+$/, '')
  return clean || fallback
}

export function formatAlbumDir({ artist, album, year, fallbackTitle }) {
  if (artist && album) {
    return safeSegment(`${artist} - ${album}${year ? ` (${year})` : ''}`, 'Mirrored Album')
  }
  if (fallbackTitle) {
    const clean = String(fallbackTitle)
      .replace(/\s*·\s*/g, ' - ')
      .trim()
    return safeSegment(clean, 'Mirrored Album')
  }
  if (album) {
    return safeSegment(`${album}${year ? ` (${year})` : ''}`, 'Mirrored Album')
  }
  return 'Unknown Artist - Mirrored Album'
}

// Adds `names` to the folder's list of files this relay mirrored (MIRRORED_LIST), which deletion reads.
export function noteMirrored(dir, names) {
  const file = join(dir, MIRRORED_LIST)
  const list = readJsonState(file, {
    onMissing: () => [],
    validate: (val) => Array.isArray(val)
  })
  const next = [...new Set([...list, ...names])]
  writeJsonState(file, next, { spaces: 0 })
}
