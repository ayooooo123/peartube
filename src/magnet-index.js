// P2P public magnet index (`peartube/magnet-index/v1`): share and query normalized torrent magnet
// records across PearTube peers without querying external indexers from every client.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { MAGNET_INDEX } from '../spec/protocols.js'
import { openChannel, serveChannel } from './control-channel.js'
import { diversityBucketForAddress } from './private-overlay.js'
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

export { dedupeKey, fold, normalizeMagnetRecord, validateTrackerUrl, validateWireRecord, words }

export const MAGNET_INDEX_TOPIC = hypercoreCrypto.hash(b4a.from('peartube/magnet-index/v1/0'))

const ASK_CONNECTED = 16, ASK_TOPIC = 4, PER_BUCKET = 2, COLLECT_MS = 2000, ASK_TIMEOUT_MS = 3000
const IDLE_MS = 60_000, KEEP_RUNS = 8, FRESH_MS = 10_000
const REFRESH_COOLDOWN_MS = 2500, REFUSED_TTL_MS = 10_000, MAX_REFUSED = 256
const SERVE_CHANNELS = 64, WINDOW_MS = 10_000, PER_CHANNEL = 4, PER_NODE = 20

const hexOf = conn => conn.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : ''

function wake (run) {
  const ws = run.waiters
  if (!ws.length) return
  run.waiters = []
  for (const resolve of ws) resolve()
}

export function createMagnetIndex ({
  storage = null, swarm, peerConnections, connListeners, isPrivate, isLan, isSourcePeer,
  joinLanTopic = null, leaveLanTopic = null, onIndexConn = null, onUpdate = null,
  initialServe = true, idleMs = IDLE_MS, refreshCooldownMs = REFRESH_COOLDOWN_MS, refusedTtlMs = REFUSED_TTL_MS
}) {
  let closed = false, serving = Boolean(initialServe) && !isPrivate(), session = null, announce = null, idleTimer = null, current = null, lastRefresh = 0
  const store = new Map(), runs = new Map(), controls = new Map(), topicConns = new Map(), refusedConns = new Map()
  const served = new Set(), peerHits = new Map(), unpairs = new Map(), nodeHits = []
  const filePath = storage ? join(storage, 'magnet-index.json') : null

  function pruneExpired (now = Date.now()) {
    for (const [k, rec] of store) {
      if (now - rec.updatedAt > RECORD_TTL_MS) store.delete(k)
    }
  }

  function pruneRefused (now = Date.now()) {
    for (const [conn, until] of refusedConns) {
      if (until <= now || conn.destroyed) refusedConns.delete(conn)
    }
  }

  function isRefused (conn, now = Date.now()) {
    const until = refusedConns.get(conn)
    return until !== undefined && until > now
  }

  function markRefused (conn, now = Date.now()) {
    if (!conn || conn.destroyed) return
    pruneRefused(now)
    if (refusedConns.size >= MAX_REFUSED && !refusedConns.has(conn)) {
      let oldestConn = null
      let oldestUntil = Infinity
      for (const [c, until] of refusedConns) {
        if (until < oldestUntil) { oldestUntil = until; oldestConn = c }
      }
      if (oldestConn) refusedConns.delete(oldestConn)
    }
    refusedConns.set(conn, now + refusedTtlMs)
  }

  function loadStore () {
    if (!filePath) return
    let parsed
    try { parsed = JSON.parse(readFileSync(filePath, 'utf8')) } catch (err) { void err; return }
    if (!parsed || !Array.isArray(parsed.records)) return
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

  function saveStore () {
    if (!filePath) return
    mkdirSync(storage, { recursive: true })
    const tmp = `${filePath}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify({ version: 1, records: [...store.values()] }), { mode: 0o600 })
    renameSync(tmp, filePath)
  }

  function overLimit (stamps, max, now) {
    while (stamps.length && now - stamps[0] > WINDOW_MS) stamps.shift()
    if (stamps.length >= max) return true
    stamps.push(now)
    return false
  }

  async function answer (msg, control) {
    if (!serving || closed || isPrivate()) throw new Error('off')
    const now = Date.now()
    const peer = hexOf(control.conn) || 'anon'
    let stamps = peerHits.get(peer)
    if (!stamps) {
      if (peerHits.size >= 256) peerHits.delete(peerHits.keys().next().value)
      stamps = []
      peerHits.set(peer, stamps)
    }
    if (served.has(control)) { served.delete(control); served.add(control) }
    if (overLimit(stamps, PER_CHANNEL, now) || overLimit(nodeHits, PER_NODE, now)) throw new Error('busy')
    const parsedQuery = parseImdbFields(msg?.imdbId, msg?.mediaType, msg?.season, msg?.episode)
    const ws = words(msg?.q)
    if (!parsedQuery || (!ws.length && !parsedQuery.imdbId)) throw new Error('bad query')
    pruneExpired(now)
    const limit = Math.min(MAX_RECORDS, Math.max(1, Number(msg?.limit) || MAX_RECORDS))
    const q = { ...parsedQuery, ws }
    const matched = []
    for (const rec of store.values()) { if (matchesQuery(rec, q)) matched.push(rec) }
    matched.sort((a, b) => (b.seeders - a.seeders) || (b.updatedAt - a.updatedAt) || a.infoHash.localeCompare(b.infoHash))
    return packRecords(matched, limit)
  }

  function track (control) {
    served.add(control)
    for (const old of served) {
      if (served.size <= SERVE_CHANNELS) break
      if (old !== control) { served.delete(old); old.close() }
    }
  }

  function pair (conn) {
    if (!serving || closed || unpairs.has(conn) || conn.destroyed) return
    unpairs.set(conn, serveChannel(conn, {
      spec: MAGNET_INDEX, label: 'MagnetSearcher', handlers: { query: answer },
      onOpen: control => { onIndexConn?.(conn); track(control); controls.set(conn, Promise.resolve(control)); refusedConns.delete(conn) },
      onClose: control => { served.delete(control); controls.delete(conn) }
    }))
    conn.once('close', () => { unpairs.delete(conn); refusedConns.delete(conn) })
  }

  function syncAnnounce () {
    if (closed) return
    if (serving && !isPrivate() && store.size > 0) {
      if (!announce) announce = swarm.join(MAGNET_INDEX_TOPIC, { server: true, client: false })
      joinLanTopic?.('magnet-index:serve', MAGNET_INDEX_TOPIC)
      return
    }
    announce?.destroy().catch(() => {})
    announce = null
    leaveLanTopic?.('magnet-index:serve')
  }

  function serve (enabled = true) {
    if (closed) return false
    if (enabled && !isPrivate()) {
      serving = true
      for (const conn of peerConnections()) pair(conn)
      syncAnnounce()
      return true
    }
    serving = false
    for (const stop of unpairs.values()) stop()
    unpairs.clear()
    for (const control of served) control.close()
    served.clear()
    peerHits.clear()
    syncAnnounce()
    return false
  }

  async function publishMagnets (records, defaults = {}) {
    if (closed) throw new Error('Node is closing')
    if (isPrivate()) return { accepted: 0, updated: 0, duplicates: 0, rejected: 0, total: store.size, disabled: true }
    const items = Array.isArray(records) ? records : [records]
    let accepted = 0, updated = 0, duplicates = 0, rejected = 0
    pruneExpired()
    for (const item of items) {
      const rec = normalizeMagnetRecord(item, defaults)
      if (!rec) { rejected++; continue }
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
    if (accepted > 0 || updated > 0) { saveStore(); syncAnnounce() }
    return { accepted, updated, duplicates, rejected, total: store.size, disabled: false }
  }

  function control (conn) {
    let p = controls.get(conn)
    if (!p) {
      p = openChannel(conn, {
        spec: MAGNET_INDEX, label: 'MagnetRelay', handlers: { query: answer },
        onClose: c => { served.delete(c); controls.delete(conn) },
        refused: 'This peer does not serve magnet index',
        duplicate: 'A magnet index channel is already open with this peer',
        timedOut: 'Timed out opening the magnet index channel'
      }, ASK_TIMEOUT_MS)
      controls.set(conn, p)
      p.catch(() => { if (controls.get(conn) === p) controls.delete(conn) })
    }
    return p
  }

  function rollbackAsk (run, fromTopic, bucket) {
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

  function claimAsk (run, conn, hex, fromTopic) {
    if (!hex || conn.destroyed || run.asked.has(hex) || isRefused(conn)) return null
    let bucket = ''
    if (fromTopic) {
      if (run.topicAsked >= run.topicBudget) return null
      const raw = conn.rawStream
      bucket = diversityBucketForAddress(raw?.remoteHost, raw?.remotePort, true) || hex
      if ((run.buckets.get(bucket) || 0) >= PER_BUCKET) return null
      run.buckets.set(bucket, (run.buckets.get(bucket) || 0) + 1)
      run.topicAsked++
    } else {
      if (run.nonTopicAsked >= ASK_CONNECTED) return null
      run.nonTopicAsked++
    }
    run.asked.add(hex)
    return bucket
  }

  function applyQueryHits (run, hex, res) {
    const list = Array.isArray(res?.records) ? res.records.slice(0, MAX_RECORDS) : []
    let added = false
    for (const rawRec of list) {
      const rec = validateWireRecord(rawRec)
      if (!rec || !matchesQuery(rec, run)) continue
      const key = dedupeKey(rec.infoHash, rec.fileIdx)
      let row = run.rows.get(key)
      if (!row) {
        const exact = Boolean(run.imdbId && rec.imdbId === run.imdbId && (run.season === 0 || rec.season === run.season) && (run.episode === 0 || rec.episode === run.episode))
        row = { rec, relays: new Set(), exact: exact ? 1 : 0 }
        run.rows.set(key, row)
      } else row.rec = mergeRecords(row.rec, rec)
      if (!row.relays.has(hex)) { row.relays.add(hex); added = true }
    }
    if (added && run.delivered) onUpdate?.()
  }

  async function ask (run, conn, fromTopic) {
    const hex = hexOf(conn)
    const bucket = claimAsk(run, conn, hex, fromTopic)
    if (bucket === null) return
    run.pending++
    try {
      const c = await control(conn)
      const res = await c.call('query', { q: run.q, imdbId: run.imdbId, mediaType: run.mediaType, season: run.season, episode: run.episode, limit: MAX_RECORDS }, ASK_TIMEOUT_MS)
      run.answered++
      applyQueryHits(run, hex, res)
    } catch (err) {
      void err
      rollbackAsk(run, fromTopic, bucket)
      if (!closed) markRefused(conn)
    } finally {
      run.pending--
      wake(run)
    }
  }

  function onSwarmConnection (conn, peerInfo) {
    if (!session || !peerInfo?.topics?.some(t => b4a.equals(t, MAGNET_INDEX_TOPIC))) return
    topicConns.set(conn, peerInfo)
    conn.once('close', () => { topicConns.delete(conn); refusedConns.delete(conn) })
    pruneRefused()
    if (current && !isRefused(conn)) ask(current, conn, true)
  }

  function onConnection (conn) {
    pair(conn)
    pruneRefused()
    if (session && current && isLan(conn) && !isRefused(conn)) ask(current, conn, false)
  }
  swarm.on('connection', onSwarmConnection)
  connListeners.add(onConnection)

  function eligibleTopicConns (now = Date.now()) {
    pruneRefused(now)
    const out = []
    for (const conn of topicConns.keys()) {
      if (!conn.destroyed && !isRefused(conn, now)) out.push(conn)
    }
    return out
  }

  function refreshSession () {
    if (!session || closed) return
    const limit = Math.max(ASK_TOPIC, topicConns.size + ASK_TOPIC)
    const p = typeof session.refresh === 'function' ? session.refresh({ limit }) : null
    p?.catch?.(err => { void err })
  }

  function askCurrentPeers (run, topics) {
    const now = Date.now()
    pruneRefused(now)
    for (const conn of topics) {
      if (!conn.destroyed && !isRefused(conn, now)) ask(run, conn, true)
    }
    for (const conn of peerConnections()) {
      if (!topicConns.has(conn) && !conn.destroyed && !isRefused(conn, now)) ask(run, conn, false)
    }
  }

  function endSearch () {
    clearTimeout(idleTimer); idleTimer = null
    const prev = current; current = null
    lastRefresh = 0
    session?.destroy().catch(() => {}); session = null
    leaveLanTopic?.('magnet-index:ask')
    for (const [conn, peerInfo] of topicConns) {
      if (peerInfo.topics.every(t => b4a.equals(t, MAGNET_INDEX_TOPIC)) && !isLan(conn) && !isSourcePeer(hexOf(conn))) conn.destroy()
    }
    topicConns.clear()
    if (prev) wake(prev)
  }

  async function waitForAsks (run, waitForHits = false) {
    const deadline = Date.now() + COLLECT_MS
    while (!closed && session && !(run.pending === 0 && run.answered > 0 && (!waitForHits || run.rows.size > 0))) {
      const left = deadline - Date.now()
      if (left <= 0) return
      await new Promise(resolve => {
        let done = false
        const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve() }
        const timer = setTimeout(finish, left)
        run.waiters.push(finish)
      })
    }
  }

  async function fallbackRefresh (run) {
    const now = Date.now()
    const canRefresh = !closed && Boolean(session) && (!lastRefresh || now - lastRefresh >= refreshCooldownMs)
    if (!canRefresh) return !closed && Boolean(session)
    lastRefresh = now
    run.topicBudget += ASK_TOPIC
    refreshSession()
    askCurrentPeers(run, eligibleTopicConns(now))
    if (run.rows.size === 0) await waitForAsks(run, true)
    if (closed) throw new Error('Node is closing')
    return Boolean(session)
  }

  async function searchMagnets ({ query = '', title = '', id = null, imdbId = '', mediaType = '', type = '', season = 0, episode = 0, limit = MAX_RECORDS } = {}) {
    if (closed) throw new Error('Node is closing')
    if (isPrivate()) throw new Error('Magnet index search is off while traffic is routed privately')
    const imdb = parseImdbFields(imdbId || id, mediaType || type, season, episode)
    if (!imdb) throw new Error('Invalid IMDb query')
    const ws = words(query || title)
    if (!ws.length && !imdb.imdbId) throw new Error('Type at least 2 letters or an IMDb ID')
    const q = ws.join(' ')
    const runKey = `${q}\n${imdb.imdbId}\n${imdb.mediaType}\n${imdb.season}\n${imdb.episode}`
    let run = runs.get(runKey); runs.delete(runKey)
    if (!run || Date.now() - run.at > FRESH_MS || !run.rows.size) {
      run = { q, ws, ...imdb, at: Date.now(), rows: new Map(), asked: new Set(), buckets: new Map(), topicAsked: 0, topicBudget: ASK_TOPIC, nonTopicAsked: 0, answered: 0, pending: 0, delivered: false, waiters: [] }
    }
    runs.set(runKey, run)
    for (const k of runs.keys()) { if (runs.size <= KEEP_RUNS) break; runs.delete(k) }
    current = run
    const now = Date.now()
    const topics = eligibleTopicConns(now)
    const join = !session
    const refresh = !join && topics.length < ASK_TOPIC && (!lastRefresh || now - lastRefresh >= refreshCooldownMs)
    if (join || refresh) lastRefresh = now
    if (!session) {
      session = swarm.join(MAGNET_INDEX_TOPIC, { server: false, client: true, limit: ASK_TOPIC })
      joinLanTopic?.('magnet-index:ask', MAGNET_INDEX_TOPIC)
    } else if (refresh) {
      refreshSession()
    }
    clearTimeout(idleTimer)
    idleTimer = setTimeout(endSearch, idleMs)
    idleTimer.unref?.()
    askCurrentPeers(run, topics)
    const waitForHits = join || refresh
    if (run.answered === 0 || (waitForHits && run.rows.size === 0)) await waitForAsks(run, waitForHits)
    if (closed) throw new Error('Node is closing')
    if (!session) return []
    if (!waitForHits && run.rows.size === 0 && !(await fallbackRefresh(run))) return []
    run.delivered = true
    const maxOut = Math.min(MAX_RECORDS * ASK_TOPIC, Math.max(1, Number(limit) || MAX_RECORDS))
    const sorted = [...run.rows.values()].sort((a, b) => (b.exact - a.exact) || (b.relays.size - a.relays.size) || (b.rec.seeders - a.rec.seeders) || a.rec.infoHash.localeCompare(b.rec.infoHash))
    return sorted.slice(0, maxOut).map(({ rec, relays, exact }) => formatCandidate(rec, relays, Boolean(exact)))
  }

  loadStore()
  if (serving) serve(true)

  return {
    publishMagnets, searchMagnets, serve, size: () => store.size, suspend: endSearch,
    close () {
      closed = true; endSearch(); serve(false)
      refusedConns.clear()
      for (const run of runs.values()) wake(run)
      swarm.off('connection', onSwarmConnection)
      connListeners.delete(onConnection)
    }
  }
}
