import { join } from 'node:path'
import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { MAGNET_INDEX } from '../spec/protocols.js'
import { readJsonState, writeJsonState } from './state-file.js'
import {
  ASK_TOPIC,
  FRESH_MS,
  IDLE_MS,
  KEEP_RUNS,
  REFRESH_COOLDOWN_MS,
  REFUSED_TTL_MS,
  createTopicQueryEngine,
  newRun
} from './search-query.js'
import {
  MAX_RECORDS,
  MAX_STORED,
  RECORD_TTL_MS,
  dedupeKey,
  fold,
  formatCandidate,
  matchesQuery,
  mergeRecords,
  normalizeMagnetRecord,
  packRecords,
  parseImdbFields,
  validateTrackerUrl,
  validateWireRecord,
  words
} from './magnet-record.js'
import { logger } from '#logger'

export { dedupeKey, fold, normalizeMagnetRecord, validateTrackerUrl, validateWireRecord, words }

export const MAGNET_INDEX_TOPIC = hypercoreCrypto.hash(b4a.from('peartube/magnet-index/v1/0'))

export function createMagnetIndex({
  storage = null,
  swarm,
  peerConnections,
  connListeners,
  isPrivate,
  isLan,
  isSourcePeer,
  joinLanTopic = null,
  leaveLanTopic = null,
  onIndexConn = null,
  onUpdate = null,
  initialServe = true,
  idleMs = IDLE_MS,
  refreshCooldownMs = REFRESH_COOLDOWN_MS,
  refusedTtlMs = REFUSED_TTL_MS
}) {
  let serving = Boolean(initialServe) && !isPrivate()
  let current = null
  const store = new Map()
  const runs = new Map()
  const filePath = storage ? join(storage, 'magnet-index.json') : null

  function pruneExpired(now = Date.now()) {
    for (const [k, rec] of store) {
      if (now - rec.updatedAt > RECORD_TTL_MS) store.delete(k)
    }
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

  function onQuery(msg, _control, now) {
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

  function applyQueryHits(run, _conn, hex, res) {
    const list = Array.isArray(res?.records) ? res.records.slice(0, MAX_RECORDS) : []
    let added = false
    for (const rawRec of list) {
      const rec = validateWireRecord(rawRec)
      if (!rec || !matchesQuery(rec, run)) continue
      const key = dedupeKey(rec.infoHash, rec.fileIdx)
      let row = run.rows.get(key)
      if (!row) {
        const exact = Boolean(
          run.imdbId &&
          rec.imdbId === run.imdbId &&
          (run.season === 0 || rec.season === run.season) &&
          (run.episode === 0 || rec.episode === run.episode)
        )
        row = { rec, relays: new Set(), exact: exact ? 1 : 0 }
        run.rows.set(key, row)
      } else row.rec = mergeRecords(row.rec, rec)
      if (!row.relays.has(hex)) {
        row.relays.add(hex)
        added = true
      }
    }
    if (added && run.delivered) onUpdate?.()
  }

  const engine = createTopicQueryEngine({
    topic: MAGNET_INDEX_TOPIC,
    lanTag: 'magnet-index',
    spec: MAGNET_INDEX,
    serveLabel: 'MagnetSearcher',
    openLabel: 'MagnetRelay',
    refused: 'This peer does not serve magnet index',
    duplicate: 'A magnet index channel is already open with this peer',
    timedOut: 'Timed out opening the magnet index channel',
    swarm,
    peerConnections,
    connListeners,
    isPrivate,
    isLan,
    isSourcePeer,
    joinLanTopic,
    leaveLanTopic,
    onServeConn: onIndexConn,
    canServe: () => serving,
    shouldAnnounce: () => serving && !isPrivate() && store.size > 0,
    onQuery,
    buildPayload: (run) => ({
      q: run.q,
      imdbId: run.imdbId,
      mediaType: run.mediaType,
      season: run.season,
      episode: run.episode,
      limit: MAX_RECORDS
    }),
    applyHits: applyQueryHits,
    getActiveRuns: () => [current],
    onEndSearch: () => {
      const prev = current
      current = null
      return prev
    },
    isWaitDone: (run, waitForHits) =>
      run.pending === 0 && run.answered > 0 && (!waitForHits || run.rows.size > 0),
    idleMs,
    refreshCooldownMs,
    refusedTtlMs
  })

  function serve(enabled = true) {
    if (engine.isClosed()) return false
    if (enabled && !isPrivate()) {
      serving = true
      engine.startServing()
      return true
    }
    serving = false
    engine.stopServing()
    return false
  }

  async function publishMagnets(records, defaults = {}) {
    if (engine.isClosed()) throw new Error('Node is closing')
    if (isPrivate())
      return {
        accepted: 0,
        updated: 0,
        duplicates: 0,
        rejected: 0,
        total: store.size,
        disabled: true
      }
    const items = Array.isArray(records) ? records : [records]
    let accepted = 0,
      updated = 0,
      duplicates = 0,
      rejected = 0
    pruneExpired()
    for (const item of items) {
      const rec = normalizeMagnetRecord(item, defaults)
      if (!rec) {
        rejected++
        continue
      }
      const k = dedupeKey(rec.infoHash, rec.fileIdx)
      const prev = store.get(k)
      if (prev) {
        const merged = mergeRecords(prev, rec)
        store.delete(k)
        store.set(k, merged)
        duplicates++
        if (JSON.stringify(merged) !== JSON.stringify(prev)) updated++
      } else {
        store.set(k, rec)
        accepted++
      }
    }
    while (store.size > MAX_STORED) store.delete(store.keys().next().value)
    if (accepted > 0 || updated > 0) {
      saveStore()
      engine.syncAnnounce()
    }
    return { accepted, updated, duplicates, rejected, total: store.size, disabled: false }
  }

  async function searchMagnets({
    query = '',
    title = '',
    id = null,
    imdbId = '',
    mediaType = '',
    type = '',
    season = 0,
    episode = 0,
    limit = MAX_RECORDS
  } = {}) {
    if (engine.isClosed()) throw new Error('Node is closing')
    if (isPrivate()) throw new Error('Magnet index search is off while traffic is routed privately')
    const imdb = parseImdbFields(imdbId || id, mediaType || type, season, episode)
    if (!imdb) throw new Error('Invalid IMDb query')
    const ws = words(query || title)
    if (!ws.length && !imdb.imdbId) throw new Error('Type at least 2 letters or an IMDb ID')
    const q = ws.join(' ')
    const runKey = `${q}\n${imdb.imdbId}\n${imdb.mediaType}\n${imdb.season}\n${imdb.episode}`
    let run = runs.get(runKey)
    runs.delete(runKey)
    if (!run || Date.now() - run.at > FRESH_MS || !run.rows.size) {
      run = newRun(null, { q, ws, ...imdb, topicBudget: ASK_TOPIC })
    }
    runs.set(runKey, run)
    while (runs.size > KEEP_RUNS) runs.delete(runs.keys().next().value)
    current = run
    const now = Date.now()
    const topics = engine.eligibleTopicConns(now)
    const waitForHits = engine.ensureSession(topics, now)
    engine.askCurrentPeers(run, topics)
    if (run.answered === 0 || (waitForHits && run.rows.size === 0))
      await engine.waitForAsks(run, waitForHits)
    if (engine.isClosed()) throw new Error('Node is closing')
    if (!engine.hasSession()) return []
    if (!waitForHits && run.rows.size === 0 && !(await engine.fallbackRefresh(run))) return []
    run.delivered = true
    const maxOut = Math.min(MAX_RECORDS * ASK_TOPIC, Math.max(1, Number(limit) || MAX_RECORDS))
    const sorted = [...run.rows.values()].sort(
      (a, b) =>
        b.exact - a.exact ||
        b.relays.size - a.relays.size ||
        b.rec.seeders - a.rec.seeders ||
        a.rec.infoHash.localeCompare(b.rec.infoHash)
    )
    return sorted
      .slice(0, maxOut)
      .map(({ rec, relays, exact }) => formatCandidate(rec, relays, Boolean(exact)))
  }

  loadStore()
  if (serving) serve(true)

  return {
    publishMagnets,
    searchMagnets,
    serve,
    size: () => store.size,
    suspend: engine.endSearch,
    close() {
      serving = false
      engine.close(runs.values())
    }
  }
}
