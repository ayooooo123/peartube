import { createHash } from 'node:crypto'
import { basename, extname, join } from 'node:path'
import { logger } from '#logger'
import { ID, MAX_TITLE } from './protocol.js'
import { ALBUM_PIN, RELEASE_ID, readHeadTags } from './providers/staging.js'
import { readJsonState } from './state-file.js'
import { albumKey } from './tags.js'

export function inferMediaMeta(filePath, sidecar = null, tags = null, album = null) {
  const stem = basename(filePath, extname(filePath))
  const id = typeof sidecar?.id === 'string' ? sidecar.id.toLowerCase() : ''
  if (id && ID.test(id)) {
    return {
      id,
      title: String(sidecar.title || stem).slice(0, MAX_TITLE)
    }
  }
  // Compilations and untagged tracks inherit the folder release, not an individual track artist.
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
  if (imdb) {
    const cleanTitle = stem
      .replace(/\btt\d{6,10}\b/gi, '')
      .replace(ep ? /\bs\d{2}e\d{2,3}\b/gi : /(?!)/, '')
      .replace(/[._-]+/g, ' ')
      .trim()
    const suffix = ep ? `:s${ep[1]}e${ep[2]}` : ''
    return { id: `imdb:${imdb[1].toLowerCase()}${suffix}`, title: cleanTitle || stem }
  }
  const slug = stem.toLowerCase().replace(/[^a-z0-9]+/g, '')
  const suffix =
    slug.length >= 4
      ? slug.slice(0, 24)
      : createHash('sha256').update(stem).digest('hex').slice(0, 12)
  return { id: `clip:${suffix}`, title: stem.replace(/[._]+/g, ' ').trim() || stem }
}

// The wire ID permits two disc digits and three track digits.
const clamp = (v, lo, hi) => (Number.isSafeInteger(v) && v >= lo ? Math.min(v, hi) : null)

function albumIdentity(group, ledgerKeyOf, ledger) {
  let mbid = null
  let discogs = null
  let tracks = 0
  const names = new Map()
  for (const file of group) {
    // Existing announces keep their release even if a new track has different tags.
    const hit = ledger[ledgerKeyOf(file)]?.id?.match(
      /^(mb:[0-9a-f]{32}|discogs:r\d{1,12}|album:[0-9a-f]{20}):s\d{2}e\d{2,3}$/
    )
    if (hit) {
      tracks++
      if (hit[1].startsWith('mb:')) mbid ||= hit[1].slice(3)
      if (hit[1].startsWith('discogs:r')) discogs ||= hit[1].slice('discogs:r'.length)
      continue
    }
    const tags = readHeadTags(file.full)
    if (!tags) continue
    tracks++
    if (tags.track) {
      mbid ||= tags.mbid
      discogs ||= tags.discogs
    }
    if (!tags.album) continue
    const artist = tags.albumArtist || tags.artist || ''
    const key = albumKey({ albumArtist: artist, album: tags.album, year: tags.year })
    const candidate = names.get(key)
    if (candidate) candidate.count++
    else names.set(key, { count: 1, tags, file: file.full })
  }
  // Map order breaks ties in favor of the first track's spelling.
  let best, winner
  for (const [key, candidate] of names) {
    if (winner && candidate.count <= winner.count) continue
    best = key
    winner = candidate
  }
  if (!best && !mbid && !discogs) return null
  const named = winner?.tags
  let release
  if (mbid) release = `mb:${mbid}`
  else if (discogs) release = `discogs:r${discogs}`
  else release = `album:${createHash('sha256').update(best).digest('hex').slice(0, 20)}`
  const title = [named?.albumArtist || named?.artist, named?.album]
    .filter(Boolean)
    .join(' · ')
    .slice(0, MAX_TITLE)
  return {
    release,
    title: title || basename(winner?.file || '') || 'Untitled album',
    tracks
  }
}

function readAlbumPin(folder) {
  try {
    const pin = readJsonState(join(folder, ALBUM_PIN), {
      onMissing: () => null,
      quarantine: false,
      validate: (val) => val !== null && typeof val === 'object' && !Array.isArray(val)
    })
    if (typeof pin?.release !== 'string' || !RELEASE_ID.test(pin.release)) return null
    return {
      release: pin.release,
      title: typeof pin.title === 'string' ? pin.title.slice(0, MAX_TITLE) : '',
      artist: typeof pin.artist === 'string' ? pin.artist.slice(0, MAX_TITLE) : ''
    }
  } catch (err) {
    logger.debug('mirror album pin read failed:', err?.message || err)
    return null
  }
}

export async function albumFor(group, root, ledgerKeyOf, ledger) {
  const identity = albumIdentity(group, ledgerKeyOf, ledger)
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
