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
// Words split at spaces, ASCII punctuation, and the punctuation a phone keyboard types instead (’ “ ” – — … « » ·
// ¿ and CJK marks), so "Schindler’s List" splits like "Schindler's List". fold() has already turned fullwidth forms
// and no-break spaces into ASCII.
const SEP = /[\s!-/:-@[-`{-~\u00A1-\u00BF\u2010-\u2027\u2030-\u205E\u3000-\u303F]+/
const tokens = (s) =>
  fold(s)
    .split(SEP)
    .filter((w) => w.length >= 2)
// A query as words: folded, split as above, at most 8 words of 2 or more characters. No RegExp is built from it.
export function words(q) {
  return fold(q)
    .slice(0, MAX_QUERY)
    .split(SEP)
    .filter((w) => w.length >= 2)
    .slice(0, MAX_WORDS)
}

// ---- Relevance. A hit matches when every word of the query is in its folded text (title and id), in any order; a
// year (1900-2099) in the query is optional, since many titles do not carry one, unless the query is only years.
// Matches rank by how the title's words compare with the query's, never by where they were found:
//   exact   the same words in the same order ("Weeds" for weeds, "WALL·E" for wall-e, "The Office" for office)
//   prefix  the query's words start the title ("Weeds S01E01", "Weeds 2005 1080p")
//   phrase  the query's words stand together inside the title ("In the Weeds")
//   words   every query word is a whole word of the title, apart
//   part    the rest: a word only inside a longer one ("Weedsgiving"), or found in the id
// Year words are left out of that comparison. Within a level a title whose year is a query year comes first, one with
// only other years comes after one with none, and fewer extra words come first. A leading "the" or "an" does not count.
const YEAR = /^(19|20)\d\d$/
const ARTICLE = new Set(['the', 'an'])
const EXACT = 5
const PREFIX = 4
const PHRASE = 3
const WHOLE = 2
const PART = 1
const isYear = (w) => YEAR.test(w)
const required = (ws) => (ws.some((w) => !isYear(w)) ? ws.filter((w) => !isYear(w)) : ws)
const bare = (ws) => (ws.length > 1 && ARTICLE.has(ws[0]) ? ws.slice(1) : ws)

// Whether folded `text` holds every required word of `ws` (words()).
export const matches = (text, ws) => ws.length > 0 && required(ws).every((w) => text.includes(w))

function startsAt(t, q, at) {
  for (let i = 0; i < q.length; i++) if (t[at + i] !== q[i]) return false
  return true
}

// How well `title` answers query words `ws` (words()): higher first. Matching is matches()' call.
export function rankTitle(title, ws) {
  if (!ws.length) return 0
  const all = tokens(title)
  const core = required(ws)
  const onlyYears = core.length === ws.length && ws.every(isYear)
  const t = bare(onlyYears ? all : all.filter((w) => !isYear(w)))
  const q = bare(core)
  let level = PART
  if (t.length === q.length && startsAt(t, q, 0)) level = EXACT
  else if (startsAt(t, q, 0)) level = PREFIX
  else if (t.some((_, i) => i > 0 && startsAt(t, q, i))) level = PHRASE
  else if (q.every((w) => t.includes(w))) level = WHOLE
  let year = 0
  const asked = onlyYears ? [] : ws.filter(isYear)
  if (asked.length) {
    const has = all.filter(isYear)
    if (has.some((y) => asked.includes(y))) year = 1
    else if (has.length) year = -1
  }
  return level * 1000 + year * 100 - Math.min(99, Math.max(0, t.length - q.length))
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

// Items sorted by rankTitle() of `titleOf(item)` for `ws`, best first; equal ranks keep their order.
export function byRelevance(items, ws, titleOf) {
  return items
    .map((item, i) => ({ item, i, rank: rankTitle(titleOf(item), ws) }))
    .sort((a, b) => b.rank - a.rank || a.i - b.i)
    .map((r) => r.item)
}

// The files a relay offers (`{ entry, text }`, text folded) that answer words `ws` and/or id `mid`, best match first,
// so the relay's limit cuts noise, never the title asked for.
export function answerOrder(offered, ws, mid) {
  const found = []
  for (const { entry, text } of offered) {
    if (mid && entry.id !== mid && !entry.id.startsWith(mid + ':')) continue
    if (!ws.length || matches(text, ws)) found.push(entry)
  }
  return byRelevance(found, ws, (e) => e.title)
}

// An empty search run replacing `old`; `before` lets a cast of an old row still shown find its relays.
export function newRun(old, fields) {
  return {
    before: old?.gen === fields.gen && old.rows.size ? old : null,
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

// The relays that answered a hit for a file (`<blobs>:<blockOffset>`) in the searches kept (`runs`, newest last, each
// row's relays newest last): those in `live` first, then the newest, at most 4. Every result a search shows is a row
// of its run, so each keeps its relays as long as the search is kept.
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
