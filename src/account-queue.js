// Rules for account writes that wait on this device until the account takes them. Pure: peartube-native runs the same
// cases (test/fixtures/account-queue.json).
// A waiting row needs no format version: `record.type` names its format, and a type this build does not know stays in
// the queue for a build that does.
import { canonicalizeAccountKey, canonicalizeAccountWrite, normalizeTsMs } from './account-sync.js'
import { FRESH_MS, isCleared, watchClearOf, watchClearTime } from './account-watch.js'

const isPlainObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function timeField(key) {
  if (key.startsWith('source:') || key.startsWith('discover:')) return 'addedAt'
  return key.startsWith('shelf:') ? 'visitedAt' : 'updatedAt'
}

// When the person made the entry, not when a device sent it. `ts` is for deletes and for values without a time.
export function entryTime(key, { value, deleted = false, ts = 0 }) {
  if (deleted) return normalizeTsMs(ts, 0)
  const own = isPlainObj(value) ? normalizeTsMs(value[timeField(key)], 0) : 0
  return watchClearTime(key) || own || normalizeTsMs(ts, 0)
}

// The time for a write made on this device now. `floor` is the newest time already known for the key; when a clock that
// is ahead wrote it, a write made just now still comes after it. A row that is older than that keeps its own time.
export function stampTime({ at, deleted = false }, floor, now) {
  if (deleted) return Math.max(at, floor + 1)
  return floor >= at && floor >= now && at >= now - FRESH_MS ? floor + 1 : at
}

// Whether a write replaces the entry the account holds: the newest entry counts. An edit can keep its time (a new name
// for a channel followed long ago), so at the same time another value is written. A delete stays, and so does a clear.
export function replacesEntry({ key, value, deleted, at }, held) {
  if (at !== held.at) return at > held.at
  if (deleted || held.deleted || watchClearTime(key)) return false
  return !sameEntry({ key, value }, held)
}

// Whether the account holds what the row says, apart from its time.
function sameEntry({ key, value, deleted }, held) {
  if (deleted || held.deleted) return Boolean(deleted && held.deleted)
  const plain = (entry) =>
    JSON.stringify(canonicalizeAccountWrite(key, withEntryTime(key, entry, held.at), held.at).value)
  return plain(value) === plain(held.value)
}

// What a waiting row writes over the entry the account holds, or null for nothing. A time in the future comes from a
// clock that is ahead, so it does not show that the entry is newer: a row that was queued when it was made takes the
// time after it. An old copy was queued long after its own time, and keeps that.
export function rowToSend(row, held, now) {
  const madeWhenQueued = Math.abs(row.queuedAt - row.at) <= FRESH_MS
  if (!madeWhenQueued || held.at <= now || held.at < row.at || watchClearTime(row.key))
    return replacesEntry(row, held) ? row : null
  if (sameEntry(row, held)) return null
  const at = held.at + 1
  return { ...row, at, value: withEntryTime(row.key, row.value, at) }
}

export function withEntryTime(key, value, at) {
  return isPlainObj(value) && !watchClearTime(key) ? { ...value, [timeField(key)]: at } : value
}

// The account write in one queue item, or null when this build cannot read it. `queuedAt` is when the row was sealed;
// later rewrites of the file keep the sealed line.
export function pendingWrite(item) {
  const rec = item?.record
  if (!isPlainObj(rec)) return null
  let { type, key, value } = rec
  if (type === 'watchProgress' || type === 'history') {
    const entryKey = rec.entryKey || rec.key || rec.id
    if (typeof entryKey !== 'string') return null
    type = 'put'
    key = `watch:${entryKey}`
    value = { ...rec, id: rec.id || entryKey, positionMs: rec.positionMs ?? rec.posMs }
  } else if (type === 'visitedShelf') {
    type = 'put'
    value = rec
  }
  if (typeof key !== 'string' || (type !== 'put' && type !== 'del')) return null
  try {
    if (type === 'del') {
      const ts = normalizeTsMs(rec.ts, item.ts)
      const at = normalizeTsMs(ts, 0)
      return { key: canonicalizeAccountKey(key), deleted: true, at, queuedAt: item.ts }
    }
    const canon = canonicalizeAccountWrite(key, value, item.ts)
    return {
      ...canon,
      deleted: false,
      at: entryTime(canon.key, { value: canon.value, ts: item.ts }),
      queuedAt: item.ts
    }
  } catch {
    return null
  }
}

// One row per key, the newest by entry time. Of two rows with one time, the later in the queue counts.
export function newestPerKey(items) {
  const newest = new Map()
  const replaced = []
  for (const item of items) {
    const write = pendingWrite(item)
    if (!write) continue
    const cur = newest.get(write.key)
    if (cur && cur.at > write.at) {
      replaced.push(item.line)
      continue
    }
    if (cur) {
      replaced.push(cur.line)
      newest.delete(write.key)
    }
    newest.set(write.key, { ...write, line: item.line })
  }
  return { rows: [...newest.values()], replaced }
}

// What still waits, after every clear this device knows. `accountClear` is what the account's own clears remove.
export function planWaiting(items, accountClear, now) {
  const { rows, replaced } = newestPerKey(items)
  const records = rows.filter(({ deleted }) => !deleted).map(({ key, value }) => [key, value])
  const clear = watchClearOf(records, now, accountClear)
  const expired = (row) => row.key.startsWith('watch:') && isCleared(row.at, clear)
  return {
    rows: rows.filter((row) => !expired(row)),
    gone: [...replaced, ...rows.filter(expired).map(({ line }) => line)],
    ...clear,
    clearWaiting: records.some(([key]) => watchClearTime(key) > 0)
  }
}

// Lays the waiting rows over the account's records, for what this device shows. The newer entry counts.
export function overlayWaiting({ decrypted, tombstones }, rows, now = Date.now()) {
  const records = new Map(decrypted)
  const deletes = new Map(tombstones)
  for (const waiting of rows) {
    const { key } = waiting
    const held = records.get(key) || { ...deletes.get(key), deleted: true }
    const row = rowToSend(waiting, { ...held, at: entryTime(key, held) }, now)
    if (!row) continue
    const { value, deleted, at } = row
    records.delete(key)
    deletes.delete(key)
    if (deleted) deletes.set(key, { rev: 0, ts: at, writer: '' })
    else records.set(key, { value, rev: 0, ts: at, writer: '' })
  }
  return { decrypted: records, tombstones: deletes }
}
