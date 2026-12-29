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

// A player that has hardly begun reads the end of the film for its index. That read says nothing about its place.
export function isTailProbe({ total, start, length, place }) {
  const tailZone = Math.min(16 * 1024 * 1024, Math.floor(total * 0.1))
  return (
    total >= 4 * 1024 * 1024 &&
    start > 0 &&
    start >= total - tailZone &&
    length <= tailZone &&
    place < total * 0.25
  )
}

// Where the last player of each film stopped, by core key. A trim starts there between two requests.
export function createStops() {
  const stoppedAt = new Map()
  const refusedAt = new Map() // the block near the end that had no room, since the last read that got its data
  return {
    get: (hex) => stoppedAt.get(hex),
    forget(hex) {
      stoppedAt.delete(hex)
      refusedAt.delete(hex)
    },
    // A request ended at `position`. `refused`: the block that had no room for it, or null. That counts too: only a trim
    // behind the place it asked for makes room for the next try. A request that does not play may be a look for the
    // index: only the second refusal of the same block counts, with no read served in between.
    leave(hex, { plays, position, refused }) {
      const again = refused !== null && refusedAt.get(hex) === refused
      if (plays || again) stoppedAt.set(hex, position)
      if (plays || refused === null) refusedAt.delete(hex)
      else refusedAt.set(hex, refused)
    }
  }
}

// A disk inside the reserve trims every three seconds instead of every fifteen.
export function trimDue(free, sinceLastMs) {
  return sinceLastMs >= (free < STREAM_RESERVE_BYTES ? 3000 : EVICT_EVERY_MS)
}
