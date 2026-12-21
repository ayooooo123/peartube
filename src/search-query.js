// What global search (src/search.js) reads from a query and a hit, and the relays that answered each file.
import b4a from 'b4a'
import { ID, parseUri } from './protocol.js'

export const MAX_URI = 2048 // UTF-8 bytes
const MAX_QUERY = 120
const MAX_WORDS = 8
const HOLDERS_PER_FILE = 4

// A query and a title fold the same way: case, width and the accents of Latin and Greek letters go; a mark stays
// where its script uses it as a letter (Cyrillic й and ё, Indic, Arabic). Turkish has two i's; both fold to i,
// and a Greek final sigma folds to σ. No Unicode property escapes: the apps' worklet runs QuickJS.
const ACCENT_BASE =
  /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u2C60-\u2C7F\uA720-\uA7FF\u0370-\u03FF\u1F00-\u1FFF]/
export function fold(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/(.)[\u0300-\u036F]+/g, (all, base) => (ACCENT_BASE.test(base) ? base : all))
    .replace(/ı/g, 'i')
    .replace(/ς/g, 'σ')
}
// A query as words: folded, split at spaces and ASCII punctuation, at most 8 words of 2 or more characters. No
// RegExp is built from it.
export function words(q) {
  return fold(q)
    .slice(0, MAX_QUERY)
    .split(/[\s!-/:-@[-`{-~]+/)
    .filter((w) => w.length >= 2)
    .slice(0, MAX_WORDS)
}
export const validId = (mid) =>
  typeof mid === 'string' && mid.length <= 80 && ID.test(mid.toLowerCase())
    ? mid.toLowerCase()
    : null

// A hit as the watch entry it names, or null. Hits are a stranger's claims: only the shape is checked here, and
// Hypercore checks every byte the link later reads.
export function checkHit(hit) {
  if (!hit || typeof hit.uri !== 'string' || b4a.byteLength(hit.uri) > MAX_URI) return null
  let parsed
  try {
    parsed = parseUri(hit.uri)
  } catch {
    return null
  }
  if (parsed.action !== 'watch') return null
  const { entry } = parsed
  if (!(entry.blob.byteLength > 0) || entry.blob.blockLength > 2 ** 20 || /^0+$/.test(entry.sha256))
    return null
  return entry
}

// A new search run, replacing `old` (if any) for the same words and id. A renewed one keeps the last rows it had
// (`before`) to show, with their relays, until a relay answers it; the TV that showed `old` still gets updates.
export function newRun(old, fields) {
  const before = old?.rows.size ? old : old?.before
  if (before) before.before = null
  return {
    before,
    busy: 0,
    at: Date.now(),
    rows: new Map(),
    asked: new Set(),
    buckets: new Map(),
    topicAsked: 0,
    nonTopicAsked: 0,
    pending: 0,
    answered: 0,
    delivered: Boolean(old?.delivered),
    waiters: [],
    ...fields
  }
}

// The relays that answered a hit for a file (`<blobs>:<blockOffset>`) in the searches kept (`runs`, a Map or Set,
// newest last, each row's relays newest last): those in `live` first, then the newest, at most 4. Every result a
// search shows is a row of its run, so each keeps its relays as long as the search is kept.
export function holdersIn(runs, file, live) {
  const newest = new Set()
  for (const run of [...runs.values()].reverse()) {
    for (const { entry, relays } of run.rows.values()) {
      if (`${entry.blobs}:${entry.blob.blockOffset}` !== file) continue
      for (const hex of [...relays].reverse()) newest.add(hex)
    }
  }
  const all = [...newest]
  return [...all.filter((hex) => live.has(hex)), ...all.filter((hex) => !live.has(hex))].slice(
    0,
    HOLDERS_PER_FILE
  )
}
