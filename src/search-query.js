// What global search (src/search.js) reads from a query and a hit, and the relays that answered each file.
import b4a from 'b4a'
import { ID, parseUri } from './protocol.js'
import { diversityBucketForAddress } from './private-overlay.js'
import { byRelevance, matches } from './search-rank.js'

export const MAX_URI = 2048 // UTF-8 bytes
const HOLDERS_PER_FILE = 4
const MAX_REFUSED = 256

export function createRefusedConns(ttlMs, maxRefused = MAX_REFUSED) {
  const refusedConns = new Map()
  const pruneRefused = (now = Date.now()) => {
    for (const [conn, until] of refusedConns) {
      if (until <= now || conn.destroyed) refusedConns.delete(conn)
    }
  }
  const isRefused = (conn, now = Date.now()) => {
    const until = refusedConns.get(conn)
    return until !== undefined && until > now
  }
  const markRefused = (conn, now = Date.now()) => {
    if (!conn || conn.destroyed) return
    pruneRefused(now)
    if (refusedConns.size >= maxRefused && !refusedConns.has(conn)) {
      let oldestConn = null
      let oldestUntil = Infinity
      for (const [c, until] of refusedConns) {
        if (until < oldestUntil) {
          oldestUntil = until
          oldestConn = c
        }
      }
      if (oldestConn) refusedConns.delete(oldestConn)
    }
    refusedConns.set(conn, now + ttlMs)
  }
  return { refusedConns, pruneRefused, isRefused, markRefused }
}

export function rollbackAsk(run, fromTopic, bucket) {
  if (fromTopic) {
    if (run.topicAsked > 0) run.topicAsked--
    if (bucket) {
      const count = run.buckets.get(bucket) || 0
      if (count <= 1) run.buckets.delete(bucket)
      else run.buckets.set(bucket, count - 1)
    }
    return
  }
  if (run.nonTopicAsked > 0) run.nonTopicAsked--
}

export function claimAsk(run, conn, hex, fromTopic, { isRefused, topicBudget, perBucket, askConnected }) {
  if (!hex || conn.destroyed || run.asked.has(hex) || isRefused(conn)) return null
  let bucket = ''
  if (fromTopic) {
    if (run.topicAsked >= topicBudget) return null
    const raw = conn.rawStream
    bucket = diversityBucketForAddress(raw?.remoteHost, raw?.remotePort, true) || hex
    if ((run.buckets.get(bucket) || 0) >= perBucket) return null
    run.buckets.set(bucket, (run.buckets.get(bucket) || 0) + 1)
    run.topicAsked++
  } else {
    if (run.nonTopicAsked >= askConnected) return null
    run.nonTopicAsked++
  }
  run.asked.add(hex)
  return bucket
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
    late: 0, // the Plays that wait on it: meanwhile it may ask more relays (src/external/peer-play.js)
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
