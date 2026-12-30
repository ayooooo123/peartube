// When a film that streams gives its watched blocks back: one rule for a cast (src/cast.js) and for a film played inside
// the app (src/node/blobs.js).
import { statfsSync } from 'node:fs'

// Watched blocks are trimmed only once free space falls under TRIM_FREE_BYTES (or three full windows, if larger),
// keeping BEHIND_SECONDS (a skip back stays local), every EVICT_EVERY_MS. Until the player reports a duration, a stream
// is assumed to run at a 4K remux's ~64 Mbps.
export const READ_AHEAD_SECONDS = 120
export const STREAM_RESERVE_BYTES = 1024 * 1024 * 1024
export const STREAM_FLOOR_BYTES = 256 * 1024 * 1024
export const DEFAULT_STREAM_BYTES_PER_SEC = 8 * 1024 * 1024
export const SETTLING_MS = 20_000
const BEHIND_SECONDS = 30
const TRIM_FREE_BYTES = 4 * 1024 * 1024 * 1024
const EVICT_EVERY_MS = 15_000

// Checks how much free flesh the filesystem still has for non-root UIDs before RocksDB gags on ENOSPC.
export function freeDiskBytes(dir) {
  try {
    const st = statfsSync(dir)
    return Number(st.bavail) * Number(st.bsize)
  } catch {
    return Infinity
  }
}

// How much to keep behind the player and how much to clear in one pass, or null while the disk has room.
export function evictPlan(free, rate) {
  if (free >= Math.max(TRIM_FREE_BYTES, 3 * rate * READ_AHEAD_SECONDS)) return null
  const keepBehindBytes =
    free < STREAM_RESERVE_BYTES
      ? 64 * 1024 * 1024
      : Math.max(64 * 1024 * 1024, Math.ceil(rate * BEHIND_SECONDS))
  const maxBytes = Math.max(128 * 1024 * 1024, Math.ceil(rate * (EVICT_EVERY_MS / 1000) * 2))
  return { keepBehindBytes, maxBytes }
}

// A player reads the end of the film for its index. That read says nothing about its place. `place`: where the player
// is, if that is known for sure, as in the app. A quarter into the film such a read is playback.
// Limit: on a full disk a resume inside this last part stays refused until something else frees space.
export function isTailProbe({ total, start, length, place = 0 }) {
  const tailZone = Math.min(16 * 1024 * 1024, Math.floor(total * 0.1))
  return (
    total >= 4 * 1024 * 1024 &&
    start > 0 &&
    start >= total - tailZone &&
    length <= tailZone &&
    place < total * 0.25
  )
}

// Whether an HTTP request shows where its player is. In the last part of the film only a request that goes on from the
// player's known `place` does, or at most one block of the web player after it: a jump there may be a look at the index.
export function requestPlays({ probe, index, range }, { total, start, length }, place) {
  if (probe || index || range?.suffix > 0) return false
  return !isTailProbe({ total, start, length }) || start <= place + 2 * 1024 * 1024
}

// Another core with the same file can serve a film: the one that gave data to a player last. `recs` are the readers now
// and the places where players stopped.
export function lastServedFrom(film, recs) {
  const readers = recs.filter((rec) => rec.film === film && rec.gave)
  return readers.sort((a, b) => b.turn - a.turn)[0]?.hex || film
}

// A film without a place is trimmed as one that nobody played since the start.
const MAX_PLACES = 500
export function rememberPlace(places, place) {
  places.delete(place.hex)
  places.set(place.hex, place)
  if (places.size > MAX_PLACES) places.delete(places.keys().next().value)
}

// The web player says where the viewer is. `request` is the note. It holds until a request that arrived later gives
// data (`readPlace`), and one that arrived earlier never moves the place. Returns the film's core, or null for no place.
export function notePlace(places, request, { info, reads, trimPosition }) {
  const hex = lastServedFrom(request.film, [...reads, ...places.values()])
  const total = info.blob.byteLength
  const start = info.range?.start
  const plays = requestPlays(info, { total, start, length: 1 }, trimPosition(hex)?.position)
  if (!(start < total) || !plays) return null
  const { gave } = places.get(hex) || {}
  const place = { ...request, hex, start, position: start, gave }
  rememberPlace(places, { ...place, note: request.arrived, holds: true })
  return hex
}

export function readPlace(places, read) {
  read.gave = true
  const place = places.get(read.hex)
  if (read.arrived > place?.note) place.holds = false
}

// A read ended. The place is that of the request that gave data last. An older one that ends later moves it back, but
// forward only when it went on exactly from there: where that is wrong, the trim only keeps more.
export function leavePlace(places, read) {
  const { arrived, start, position } = read
  const last = places.get(read.hex)
  if (arrived < last?.note) return
  const goesOn = last?.position === start && last.start < start
  if (read.turn < last?.turn && position > last.position && !goesOn) return
  const turn = Math.max(read.turn, last?.turn || 0)
  rememberPlace(places, { ...read, turn, gave: read.gave || last?.gave, note: last?.note })
}

// A disk inside the reserve trims every three seconds instead of every fifteen.
export function trimDue(free, sinceLastMs) {
  return sinceLastMs >= (free < STREAM_RESERVE_BYTES ? 3000 : EVICT_EVERY_MS)
}
