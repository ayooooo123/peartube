import { join } from 'node:path'
import {
  MAX_RECORDS,
  MAX_STORED,
  RECORD_TTL_MS,
  dedupeKey,
  matchesQuery,
  mergeRecords,
  packRecords,
  parseImdbFields,
  validateWireRecord,
  words
} from './magnet-record.js'
import { readJsonState, writeJsonState } from './state-file.js'
import { logger } from '#logger'

const MAX_REFUSED = 256
const WINDOW_MS = 10_000
const PER_CHANNEL = 4
const PER_NODE = 20

function overLimit(stamps, max, now) {
  while (stamps.length && now - stamps[0] > WINDOW_MS) stamps.shift()
  if (stamps.length >= max) return true
  stamps.push(now)
  return false
}

export function createMagnetStateHelpers({ storage, refusedTtlMs }) {
  const store = new Map()
  const refusedConns = new Map()
  const peerHits = new Map()
  const nodeHits = []
  const filePath = storage ? join(storage, 'magnet-index.json') : null

  function pruneExpired(now = Date.now()) {
    for (const [k, rec] of store) {
      if (now - rec.updatedAt > RECORD_TTL_MS) store.delete(k)
    }
  }

  function pruneRefused(now = Date.now()) {
    for (const [conn, until] of refusedConns) {
      if (until <= now || conn.destroyed) refusedConns.delete(conn)
    }
  }

  function isRefused(conn, now = Date.now()) {
    const until = refusedConns.get(conn)
    return until !== undefined && until > now
  }

  function markRefused(conn, now = Date.now()) {
    if (!conn || conn.destroyed) return
    pruneRefused(now)
    if (refusedConns.size >= MAX_REFUSED && !refusedConns.has(conn)) {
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
    refusedConns.set(conn, now + refusedTtlMs)
  }

  function loadStore() {
    if (!filePath) return
    let parsed
    try {
      parsed = readJsonState(filePath, {
        onMissing: () => null,
        validate: (val) =>
          Boolean(
            val && typeof val === 'object' && !Array.isArray(val) && Array.isArray(val.records)
          )
      })
    } catch (err) {
      logger.error('magnet-index.json load failed:', err?.message || err)
      return
    }
    if (!parsed) return
    const now = Date.now()
    for (const item of parsed.records) {
      const rec = validateWireRecord(item)
      if (!rec || now - rec.updatedAt > RECORD_TTL_MS) continue
      const k = dedupeKey(rec.infoHash, rec.fileIdx)
      const prev = store.get(k)
      store.delete(k)
      store.set(k, prev ? mergeRecords(prev, rec) : rec)
    }
    while (store.size > MAX_STORED) store.delete(store.keys().next().value)
  }

  function saveStore() {
    if (!filePath) return
    try {
      writeJsonState(
        filePath,
        { version: 1, records: [...store.values()] },
        { mode: 0o600, spaces: 0 }
      )
    } catch (err) {
      logger.warn('magnet-index.json save failed:', err?.message || err)
    }
  }

  function answerQuery(msg, control, { canServe, hexOf, served }) {
    if (!canServe()) throw new Error('off')
    const now = Date.now()
    const peer = hexOf(control.conn) || 'anon'
    let stamps = peerHits.get(peer)
    if (!stamps) {
      if (peerHits.size >= 256) peerHits.delete(peerHits.keys().next().value)
      stamps = []
      peerHits.set(peer, stamps)
    }
    if (served.has(control)) {
      served.delete(control)
      served.add(control)
    }
    if (overLimit(stamps, PER_CHANNEL, now) || overLimit(nodeHits, PER_NODE, now))
      throw new Error('busy')
    const parsedQuery = parseImdbFields(msg?.imdbId, msg?.mediaType, msg?.season, msg?.episode)
    const ws = words(msg?.q)
    if (!parsedQuery || (!ws.length && !parsedQuery.imdbId)) throw new Error('bad query')
    pruneExpired(now)
    const limit = Math.min(MAX_RECORDS, Math.max(1, Number(msg?.limit) || MAX_RECORDS))
    const q = { ...parsedQuery, ws }
    const matched = []
    for (const rec of store.values()) {
      if (matchesQuery(rec, q)) matched.push(rec)
    }
    matched.sort(
      (a, b) =>
        b.seeders - a.seeders || b.updatedAt - a.updatedAt || a.infoHash.localeCompare(b.infoHash)
    )
    return packRecords(matched, limit)
  }

  return {
    store,
    refusedConns,
    peerHits,
    pruneExpired,
    pruneRefused,
    isRefused,
    markRefused,
    loadStore,
    saveStore,
    answerQuery
  }
}
