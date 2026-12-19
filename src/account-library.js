import { cleanText } from './protocol.js'

// Library collections sync one account record per item: like:<song id> for Liked Songs, artist:<id> for followed
// artists. Each add is a put and each remove a delete, so edits made on different devices all survive.
// A song id is a stable id the apps derive (sig:, vid:, key:) and keeps its case. An artist id is the artist's
// name, so case and spacing fold: "Daft Punk" followed on one device and "daft  punk" on another are one artist.
export const LIBRARY_SETS = [
  { name: 'likedSongs', prefix: 'like:', at: 'likedAt', id: (s) => s.trim() },
  {
    name: 'followedArtists',
    prefix: 'artist:',
    at: 'followedAt',
    id: (s) => s.toLowerCase().replace(/\s+/g, ' ').trim()
  }
]

const cleanField = (v) => (typeof v === 'string' ? cleanText(v).trim() : '')
const httpUrl = (v) => (typeof v === 'string' && /^https?:\/\//i.test(v.trim()) ? v.trim() : '')

// A liked song: metadata only, enough for every device to list it and find or stream a copy.
function normalizeLikeValue(id, obj, now, normalizeTsMs) {
  const streamSource = cleanField(obj.externalStreamSource)
  return {
    id,
    title: cleanField(obj.title),
    artist: cleanField(obj.artist),
    album: cleanField(obj.album),
    albumKey: cleanField(obj.albumKey),
    entryKey: cleanField(obj.entryKey),
    artUrl: httpUrl(obj.artUrl),
    albumBrowseId: cleanField(obj.albumBrowseId),
    externalVideoId: cleanField(obj.externalVideoId),
    ...(streamSource ? { externalStreamSource: streamSource } : {}),
    likedAt: normalizeTsMs(obj.likedAt ?? obj.timestampMs ?? obj.addedAt, now)
  }
}

// A followed artist. Its song list is a cache each device fetches again, so it never syncs.
function normalizeFollowedArtistValue(id, obj, now, normalizeTsMs) {
  return {
    id,
    browseId: cleanField(obj.browseId),
    name: cleanField(obj.name),
    artUrl: httpUrl(obj.artUrl),
    followedAt: normalizeTsMs(obj.followedAt ?? obj.favoritedAtMs, now)
  }
}

// The canonical key of a library item, or null when the key names no library collection.
export function canonicalizeLibraryKey(trimmed, lower) {
  for (const set of LIBRARY_SETS) {
    if (!lower.startsWith(set.prefix)) continue
    const id = set.id(trimmed.slice(set.prefix.length))
    if (!id) throw new Error(`Account ${set.prefix.slice(0, -1)} key requires an id`)
    return `${set.prefix}${id}`
  }
  return null
}

// The normalized value of a library item, or null when the key names no library collection.
export function normalizeLibraryValue(key, obj, now, normalizeTsMs) {
  if (key.startsWith('like:')) return normalizeLikeValue(key.slice(5), obj, now, normalizeTsMs)
  if (key.startsWith('artist:'))
    return normalizeFollowedArtistValue(key.slice(7), obj, now, normalizeTsMs)
  return null
}
