// Watch history rules of the account: the merge plan and "Clear history on all devices".
// A clear is one record per clear, `watch-cleared:<at>` with the value { at, seen }. The newest time counts, so no
// clear can replace another. A watch row last watched at or before that time is removed on every device.
// `seen` holds the times of the watch rows that the clearing device knew. When `at` lies in the future, one of the two
// clocks is wrong and `at` cannot tell what was watched after the clear. The device then removes the rows up to the
// newest time in `seen` that is not in the future, and the rows with exactly a time in `seen`. That keeps too much
// rather than too little. It stays with that answer, also when the wrong date comes: `firstSeen` holds when it first
// saw such a clear. Without that file a device goes by the date, as a newly linked device does.
const CLEAR_PREFIX = 'watch-cleared:'
const MAX_SEEN = 500
// Clocks that differ by less than this count as right.
const CLOCK_SLACK_MS = 60_000
// Before this date a clock has not been set yet, as on a TV that just started: its answer is not kept.
const CLOCK_SET_MS = Date.UTC(2026, 11, 1)
// A row this young was watched just now, whatever another device's clock says.
export const FRESH_MS = 30_000

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

export const watchClearKey = (at) => `${CLEAR_PREFIX}${at}`

// The time in a clear key, or 0 for any other key.
export function watchClearTime(key) {
  if (!key.startsWith(CLEAR_PREFIX)) return 0
  const at = Number(key.slice(CLEAR_PREFIX.length))
  return Number.isSafeInteger(at) && at > 0 ? at : 0
}

// A clear without `seen` was made while the vault was locked; the first unlock adds it.
export function normalizeWatchClear(key, value) {
  const at = watchClearTime(key)
  if (!Array.isArray(value?.seen)) return { at }
  const seen = value.seen.filter((t) => Number.isSafeInteger(t) && t > 0 && t <= at)
  return { at, seen: [...new Set(seen)].sort((a, b) => b - a).slice(0, MAX_SEEN) }
}

// What all clears in `records` ([key, value]) remove: rows up to `clearedAt`, and rows with a time in `times`.
// `rightAt` is the newest clear whose own time counts. `firstSeen` maps the time of each other clear to when this
// device first saw it.
export function watchClearOf(records, now, base = {}) {
  let { clearedAt = 0, rightAt = 0 } = base
  const times = [...(base.times || [])]
  const firstSeen = { ...base.firstSeen }
  for (const [key, value] of records) {
    const at = watchClearTime(key)
    if (!at) continue
    const { seen = [] } = normalizeWatchClear(key, value)
    let sawAt = firstSeen[at]
    if (sawAt === undefined && at > now + CLOCK_SLACK_MS) {
      sawAt = now
      if (now >= CLOCK_SET_MS) firstSeen[at] = now
    }
    if (sawAt === undefined) {
      rightAt = Math.max(rightAt, at)
      clearedAt = Math.max(clearedAt, at)
      continue
    }
    // A full list leaves out only rows that are older than all in it.
    const oldest = seen.length === MAX_SEEN ? seen.at(-1) : 0
    const upTo = seen.find((t) => t <= sawAt + CLOCK_SLACK_MS) ?? oldest
    clearedAt = Math.max(clearedAt, upTo)
    times.push(...seen.filter((t) => t > upTo))
  }
  return { clearedAt, rightAt, times, firstSeen }
}

export const isCleared = (at, { clearedAt, times }) =>
  (clearedAt > 0 && at <= clearedAt) || times.includes(at)

function collectLocalWatchMap(rawWatch, normalizeTsMs) {
  const localMap = new Map()
  const items = Array.isArray(rawWatch)
    ? rawWatch.map((v) => [String(v?.entryKey || v?.key || v?.id || '').trim(), v])
    : Object.entries(isPlainObj(rawWatch) ? rawWatch : {})
  for (const [mapKey, item] of items) {
    const entryKey = String(item?.entryKey || item?.key || mapKey || '').trim()
    if (entryKey) localMap.set(entryKey, { entryKey, updatedAt: normalizeTsMs(item?.updatedAt, 0) })
  }
  return localMap
}

export function planWatchHistory(
  local,
  remote,
  tombstones,
  { normalizeTsMs, normalizeWatchValue, now }
) {
  const localMap = collectLocalWatchMap(local.watchHistory, normalizeTsMs)
  const clear = {
    clearedAt: Number(remote.watchClearedAt) || 0,
    times: remote.watchClearedTimes || []
  }
  const remoteMap = new Map()
  for (const [rawKey, rawVal] of Object.entries(
    isPlainObj(remote.watchHistory) ? remote.watchHistory : {}
  )) {
    const entryKey = String(rawVal?.key || rawKey || '').trim()
    if (entryKey)
      remoteMap.set(entryKey, normalizeWatchValue(entryKey, isPlainObj(rawVal) ? rawVal : {}, 0))
  }
  const put = []
  const remove = new Set()
  for (const [entryKey, rVal] of remoteMap) {
    const tomb = tombstones[`watch:${entryKey}`]
    if (tomb && tomb.ts > rVal.updatedAt) continue
    const cur = localMap.get(entryKey)
    if (!cur || rVal.updatedAt > cur.updatedAt) put.push({ entryKey, ...rVal })
  }
  for (const [tKey, tomb] of Object.entries(tombstones)) {
    if (!tKey.startsWith('watch:')) continue
    const entryKey = tKey.slice(6)
    const cur = remoteMap.has(entryKey) ? null : localMap.get(entryKey)
    if (cur && (!tomb.ts || !cur.updatedAt || tomb.ts >= cur.updatedAt)) remove.add(entryKey)
  }
  for (const [entryKey, cur] of localMap) {
    if (remoteMap.has(entryKey) || !isCleared(cur.updatedAt, clear)) continue
    // The clear came from a clock that is a little ahead: a row watched just now has yet to be sent with a later time.
    if (clear.clearedAt > now && cur.updatedAt > now - FRESH_MS) continue
    remove.add(entryKey)
  }
  put.sort((a, b) => a.entryKey.localeCompare(b.entryKey))
  return { put, remove: [...remove].sort((a, b) => a.localeCompare(b)) }
}
