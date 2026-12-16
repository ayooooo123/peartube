// What global search (src/search.js) reads from a query and a hit, and the relays that answered each file.
import b4a from 'b4a'
import { ID, parseUri } from './protocol.js'

export const MAX_URI = 2048 // UTF-8 bytes
const MAX_QUERY = 120
const MAX_WORDS = 8
const HOLDER_FILES = 64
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

// The relays that answered a hit for each file (`<blobs>:<blockOffset>`), the newest kept: 4 per file, 64 files.
export function createHolders() {
  const files = new Map() // file -> Set of relay hexes, newest last; newest file last
  return {
    add(entry, hex) {
      const file = `${entry.blobs}:${entry.blob.blockOffset}`
      const held = files.get(file) || new Set()
      files.delete(file)
      files.set(file, held)
      held.delete(hex)
      held.add(hex)
      if (held.size > HOLDERS_PER_FILE) held.delete(held.values().next().value)
      if (files.size > HOLDER_FILES) files.delete(files.keys().next().value)
    },
    // The ones in `live` first, then the newest.
    of(file, live) {
      const newest = [...(files.get(file) || [])].reverse()
      return [...newest.filter((hex) => live.has(hex)), ...newest.filter((hex) => !live.has(hex))]
    }
  }
}
