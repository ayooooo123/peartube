// Global search (peartube/search/v2): ask relays this node does not follow for media they hold, on the connections
// the swarm already makes (src/control-channel.js), and answer such asks when this node is a relay that opted in
// (the `globalSearch` setting). A hit is a watch link without `source=`, for a file the answering relay holds whole
// and has checked is media, so the searcher reads it from that relay on the same connection.
//   searcher -> relay   query `search-query {q, mid, limit}` (mid '' = none)
//   relay -> searcher   `search-hits {hits: [{uri}]}`, or an error whose message says why ('busy', 'off', 'bad query')
// Relays announce one topic; a searcher looks it up only while it searches, and closes what it dialed for search
// a minute after its last search. A peer on another version refuses the channel and is simply not asked.
import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { SEARCH } from '../spec/protocols.js'
import { openChannel, serveChannel } from './control-channel.js'
import { ID, describeEntry, formatWatchUri, parseUri } from './protocol.js'
import { diversityBucketForAddress } from './private-overlay.js'

export const SEARCH_TOPIC = hypercoreCrypto.hash(b4a.from('peartube/search/v2/0'))
const MAX_HITS = 20
const MAX_URI = 2048 // UTF-8 bytes
const MAX_QUERY = 120
const MAX_WORDS = 8
const ASK_CONNECTED = 16 // peers already connected that one search asks
const ASK_TOPIC = 4 // relays from the topic that one search asks
const PER_BUCKET = 2 // of those, at most this many from one /24 (IPv6 /48)
const COLLECT_MS = 2000 // a search returns once asks answer, and no later than this; later answers push an update
const ASK_TIMEOUT_MS = 3000
const IDLE_MS = 60_000 // after the last search the lookup ends and search-only connections close
const KEEP_RUNS = 8
const FRESH_MS = 10_000 // the same search asked again after this asks every relay again, so newer files show up
const REFRESH_COOLDOWN_MS = 2500
const REFUSED_TTL_MS = 10_000
const MAX_REFUSED = 256
const LIST_MS = 15_000 // a relay rebuilds its list of offered files at most this often
const SERVE_CHANNELS = 64
const WINDOW_MS = 10_000
const PER_CHANNEL = 4 // queries per window from one channel
const PER_NODE = 20 // queries per window for the whole node

const hexOf = conn => conn.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : ''

function wake (run) {
  const ws = run.waiters
  if (!ws.length) return
  run.waiters = []
  for (const resolve of ws) resolve()
}

// A query and a title fold the same way: case, width and the accents of Latin and Greek letters go; a mark stays
// where its script uses it as a letter (Cyrillic й and ё, Indic, Arabic). Turkish has two i's; both fold to i,
// and a Greek final sigma folds to σ. No Unicode property escapes: the apps' worklet runs QuickJS.
const ACCENT_BASE = /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF\u2C60-\u2C7F\uA720-\uA7FF\u0370-\u03FF\u1F00-\u1FFF]/
function fold (s) {
  return String(s || '').toLowerCase().normalize('NFKD')
    .replace(/(.)[\u0300-\u036F]+/g, (all, base) => ACCENT_BASE.test(base) ? base : all)
    .replace(/ı/g, 'i')
    .replace(/ς/g, 'σ')
}
// A query as words: folded, split at spaces and ASCII punctuation, at most 8 words of 2 or more characters. No
// RegExp is built from it.
function words (q) {
  return fold(q).slice(0, MAX_QUERY).split(/[\s!-/:-@[-`{-~]+/).filter(w => w.length >= 2).slice(0, MAX_WORDS)
}
const validId = mid => typeof mid === 'string' && mid.length <= 80 && ID.test(mid.toLowerCase()) ? mid.toLowerCase() : null

// A hit as the watch entry it names, or null. Hits are a stranger's claims: only the shape is checked here, and
// Hypercore checks every byte the link later reads.
function checkHit (hit) {
  if (!hit || typeof hit.uri !== 'string' || b4a.byteLength(hit.uri) > MAX_URI) return null
  let parsed
  try { parsed = parseUri(hit.uri) } catch { return null }
  if (parsed.action !== 'watch') return null
  const { entry } = parsed
  if (!(entry.blob.byteLength > 0) || entry.blob.blockLength > 2 ** 20 || /^0+$/.test(entry.sha256)) return null
  return entry
}

export function createGlobalSearch ({
  swarm, peerConnections, connListeners, isPrivate, isLan, isSourcePeer,
  joinLanTopic = null, leaveLanTopic = null, publicEntries,
  onSearchConn = null, allowCoreOnConn = null, onUpdate = null,
  idleMs = IDLE_MS, refreshCooldownMs = REFRESH_COOLDOWN_MS, refusedTtlMs = REFUSED_TTL_MS
}) {
  let closed = false
  let serving = null // { isMedia } while this node answers
  let session = null // the searcher's client lookup on the topic
  let announce = null // the relay's server announce on the topic
  let idleTimer = null
  let current = null // the newest search, asked of connections that open while it lasts
  let lastRefresh = 0
  const runs = new Map() // query key -> run, newest last
  const controls = new Map() // conn -> Promise<control>
  const topicConns = new Map() // conn -> peerInfo, for connections the search lookup dialed
  const refusedConns = new Map() // conn -> timestamp until refused peer is skipped
  const served = new Set() // open search channels, oldest first
  const peerHits = new Map() // peerHex -> stamp[]
  const unpairs = new Map() // conn -> stop answering
  const nodeHits = []
  const holders = new Map() // `blobs:blockOffset` -> relay hexes that answered a hit for that file, newest file last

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

  // ---- answering (relay) ----

  let list = null
  let listAt = 0
  function offered () {
    if (!list || Date.now() - listAt > LIST_MS) {
      listAt = Date.now()
      list = publicEntries().then(entries => entries
        .filter(e => serving?.isMedia(`${e.blobs}:${e.blob.blockOffset}`))
        .map(e => ({ entry: e, text: fold(`${e.title} ${e.id}`) })))
      list.catch(() => { list = null })
    }
    return list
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
    const ws = words(msg.q)
    const mid = validId(msg.mid)
    if (!ws.length && !mid) throw new Error('bad query')
    const limit = Math.min(MAX_HITS, Math.max(1, Number(msg.limit) || MAX_HITS))
    const hits = []
    for (const { entry, text } of await offered()) {
      if (mid && entry.id !== mid && !entry.id.startsWith(mid + ':')) continue
      if (!ws.every(w => text.includes(w))) continue
      const uri = formatWatchUri(entry)
      if (b4a.byteLength(uri) <= MAX_URI) {
        allowCoreOnConn?.(control.conn, entry.blobs)
        hits.push({ uri })
      }
      if (hits.length >= limit) break
    }
    return { hits }
  }

  function track (control) {
    served.add(control)
    // The least recently used channel goes, never the connection under it.
    for (const old of served) {
      if (served.size <= SERVE_CHANNELS) break
      if (old !== control) { served.delete(old); old.close() }
    }
  }

  function pair (conn) {
    if (!serving || closed || unpairs.has(conn) || conn.destroyed) return
    unpairs.set(conn, serveChannel(conn, {
      spec: SEARCH,
      label: 'Searcher',
      handlers: { query: answer },
      onOpen: control => {
        onSearchConn?.(conn)
        track(control)
        controls.set(conn, Promise.resolve(control))
        refusedConns.delete(conn)
      },
      onClose: control => {
        served.delete(control)
        controls.delete(conn)
      }
    }))
    conn.once('close', () => { unpairs.delete(conn); refusedConns.delete(conn) })
  }

  // Answering on or off. `opts.isMedia(key)` says whether the file at `<blobs>:<blockOffset>` is media.
  function serve (opts) {
    if (closed) return
    if (opts && !isPrivate()) {
      serving = { isMedia: opts.isMedia }
      list = null
      for (const conn of peerConnections()) pair(conn)
      if (!announce) announce = swarm.join(SEARCH_TOPIC, { server: true, client: false })
      joinLanTopic?.('search:serve', SEARCH_TOPIC)
      return
    }
    serving = null
    list = null
    for (const stop of unpairs.values()) stop()
    unpairs.clear()
    for (const control of served) control.close()
    served.clear()
    peerHits.clear()
    announce?.destroy().catch(() => {})
    announce = null
    leaveLanTopic?.('search:serve')
  }

  // ---- asking (any node) ----

  function rows (run, limit) {
    const out = [...run.rows.values()].sort((a, b) =>
      (b.exact - a.exact) || (b.relays.size - a.relays.size) || (a.entry.title < b.entry.title ? -1 : a.entry.title > b.entry.title ? 1 : 0))
    return out.slice(0, limit).map(({ key, entry, relays }) => ({
      key,
      id: entry.id,
      title: entry.title,
      size: entry.size,
      sha256: entry.sha256,
      relays: relays.size,
      ...describeEntry(entry.id, entry.title),
      magnetUrl: formatWatchUri(entry)
    }))
  }

  function control (conn) {
    let p = controls.get(conn)
    if (!p) {
      p = openChannel(conn, {
        spec: SEARCH,
        label: 'Relay',
        handlers: { query: answer },
        onClose: c => { served.delete(c); controls.delete(conn) },
        refused: 'This peer does not answer searches',
        duplicate: 'A search channel is already open with this peer',
        timedOut: 'Timed out opening the search channel'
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

  function applySearchHits (run, conn, hex, res) {
    const hits = Array.isArray(res?.hits) ? res.hits.slice(0, MAX_HITS) : []
    let added = false
    for (const hit of hits) {
      const entry = checkHit(hit)
      if (!entry) continue
      allowCoreOnConn?.(conn, entry.blobs)
      const b = entry.blob
      const file = `${entry.blobs}:${b.blockOffset}`
      const held = holders.get(file) || new Set()
      holders.delete(file)
      holders.set(file, held)
      if (held.size < 4) held.add(hex)
      if (holders.size > 64) holders.delete(holders.keys().next().value)
      const key = `search/${entry.blobs}:${b.blockOffset}:${b.blockLength}:${b.byteOffset}:${b.byteLength}`
      let row = run.rows.get(key)
      if (!row) {
        row = { key, entry, relays: new Set(), exact: run.mid && entry.id === run.mid ? 1 : 0 }
        run.rows.set(key, row)
      }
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
      const res = await c.call('query', { q: run.q, mid: run.mid || '', limit: MAX_HITS }, ASK_TIMEOUT_MS)
      run.answered++
      applySearchHits(run, conn, hex, res)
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
    if (!session || !peerInfo?.topics?.some(t => b4a.equals(t, SEARCH_TOPIC))) return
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

  // Ends the lookup and closes the connections only it made: not LAN links, not peers in a shared topic, and not a
  // peer that has served this node a block (a hit being played).
  function endSearch () {
    clearTimeout(idleTimer)
    idleTimer = null
    const prev = current
    current = null
    lastRefresh = 0
    session?.destroy().catch(err => { void err })
    session = null
    leaveLanTopic?.('search:ask')
    for (const [conn, peerInfo] of topicConns) {
      const onlySearch = peerInfo.topics.every(t => b4a.equals(t, SEARCH_TOPIC))
      if (!onlySearch || isLan(conn) || isSourcePeer(hexOf(conn))) continue
      conn.destroy()
    }
    topicConns.clear()
    if (prev) wake(prev)
  }

  // Waits until every in-flight ask finishes and at least one relay answered, capped at COLLECT_MS.
  // The timer stays ref'd while searchGlobal() is awaited so Node does not exit mid-wait; close() wakes all runs.
  async function waitForAsks (run, waitForHits = false) {
    const deadline = Date.now() + COLLECT_MS
    while (!closed && session && !(run.pending === 0 && run.answered > 0 && (!waitForHits || run.rows.size > 0))) {
      const left = deadline - Date.now()
      if (left <= 0) return
      await new Promise(resolve => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve()
        }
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

  // Rows for `query` (words in any order) and/or `id`, after asks answer or COLLECT_MS. Asked again within FRESH_MS
  // it returns the answers that arrived since; after that it is a new search, so a file published or removed since is seen.
  async function searchGlobal ({ query = '', id = null, limit = MAX_HITS } = {}) {
    if (closed) throw new Error('Node is closing')
    if (isPrivate()) throw new Error('Global search is off while traffic is routed privately')
    const ws = words(query)
    const mid = validId(id)
    if (!ws.length && !mid) throw new Error('Type at least 2 letters')
    const q = ws.join(' ')
    const runKey = `${q}\n${mid || ''}`
    let run = runs.get(runKey)
    runs.delete(runKey)
    if (!run || Date.now() - run.at > FRESH_MS || !run.rows.size) {
      run = { q, mid, at: Date.now(), rows: new Map(), asked: new Set(), buckets: new Map(), topicAsked: 0, topicBudget: ASK_TOPIC, nonTopicAsked: 0, pending: 0, answered: 0, delivered: false, waiters: [] }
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
      session = swarm.join(SEARCH_TOPIC, { server: false, client: true, limit: ASK_TOPIC })
      joinLanTopic?.('search:ask', SEARCH_TOPIC)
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
    return rows(run, Math.min(MAX_HITS * ASK_TOPIC, Math.max(1, Number(limit) || MAX_HITS)))
  }

  return {
    searchGlobal,
    // The relays that answered a hit for the file at `<blobs>:<blockOffset>`: a cast link names them, so the TV can
    // ask them for it.
    holdersOf: file => [...(holders.get(file) || [])],
    serve,
    suspend: endSearch,
    close () {
      closed = true
      endSearch()
      serve(null)
      refusedConns.clear()
      for (const run of runs.values()) wake(run)
      swarm.off('connection', onSwarmConnection)
      connListeners.delete(onConnection)
    }
  }
}
