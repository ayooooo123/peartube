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
import { describeEntry, formatWatchUri } from './protocol.js'
import { diversityBucketForAddress } from './private-overlay.js'
import { MAX_URI, answerOrder, checkHit, holdersIn, newRun, validId } from './search-query.js'
import { fold, rankTitle, words } from './search-rank.js'

export const SEARCH_TOPIC = hypercoreCrypto.hash(b4a.from('peartube/search/v2/0'))
const MAX_HITS = 20
const ASK_CONNECTED = 16 // peers already connected that one search asks
const ASK_TOPIC = 4 // relays from the topic that one search asks
const PER_BUCKET = 2 // of those, at most this many from one /24 (IPv6 /48)
const COLLECT_MS = 2000 // a search returns at the first hits, or once asks answer, and no later than this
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

const hexOf = (conn) => (conn.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : '')

function wake(run) {
  const ws = run.waiters
  if (!ws.length) return
  run.waiters = []
  for (const resolve of ws) resolve()
}

export function createGlobalSearch({
  swarm,
  peerConnections,
  connListeners,
  isPrivate,
  isLan,
  isSourcePeer,
  joinLanTopic = null,
  leaveLanTopic = null,
  publicEntries,
  onSearchConn = null,
  allowCoreOnConn = null,
  onUpdate = null,
  idleMs = IDLE_MS,
  refreshCooldownMs = REFRESH_COOLDOWN_MS,
  refusedTtlMs = REFUSED_TTL_MS
}) {
  let closed = false
  let serving = null // { isMedia } while this node answers
  let session = null // the searcher's client lookup on the topic
  let announce = null // the relay's server announce on the topic
  let idleTimer = null
  let current = null // the user's newest search, asked of connections that open while it lasts
  let prewarm = null // a background search still collecting, asked of them after `current`
  let gen = 0 // counts lookups (`session`s); a run's `before` holds only within the lookup that renewed it
  let lastRefresh = 0
  const runs = new Map() // query key -> run, newest last
  const inFlight = new Map() // query key -> run a call still waits on, even if pushed out of `runs`
  const controls = new Map() // conn -> Promise<control>
  const topicConns = new Map() // conn -> peerInfo, for connections the search lookup dialed
  const refusedConns = new Map() // conn -> timestamp until refused peer is skipped
  const served = new Set() // open search channels, oldest first
  const peerHits = new Map() // peerHex -> stamp[]
  const unpairs = new Map() // conn -> stop answering
  const nodeHits = []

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

  // ---- answering (relay) ----

  let list = null
  let listAt = 0
  function offered() {
    if (!list || Date.now() - listAt > LIST_MS) {
      listAt = Date.now()
      list = publicEntries().then((entries) =>
        entries
          .filter((e) => serving?.isMedia(`${e.blobs}:${e.blob.blockOffset}`))
          .map((e) => ({ entry: e, text: fold(`${e.title} ${e.id}`) }))
      )
      list.catch(() => {
        list = null
      })
    }
    return list
  }

  function overLimit(stamps, max, now) {
    while (stamps.length && now - stamps[0] > WINDOW_MS) stamps.shift()
    if (stamps.length >= max) return true
    stamps.push(now)
    return false
  }

  async function answer(msg, control) {
    if (!serving || closed || isPrivate()) throw new Error('off')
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
    const ws = words(msg.q)
    const mid = validId(msg.mid)
    if (!ws.length && !mid) throw new Error('bad query')
    const limit = Math.min(MAX_HITS, Math.max(1, Number(msg.limit) || MAX_HITS))
    const hits = []
    for (const entry of answerOrder(await offered(), ws, mid)) {
      const uri = formatWatchUri(entry)
      if (b4a.byteLength(uri) <= MAX_URI) {
        allowCoreOnConn?.(control.conn, entry.blobs)
        hits.push({ uri })
      }
      if (hits.length >= limit) break
    }
    return { hits }
  }

  function track(control) {
    served.add(control)
    // The least recently used channel goes, never the connection under it.
    for (const old of served) {
      if (served.size <= SERVE_CHANNELS) break
      if (old !== control) {
        served.delete(old)
        old.close()
      }
    }
  }

  function pair(conn) {
    if (!serving || closed || unpairs.has(conn) || conn.destroyed) return
    unpairs.set(
      conn,
      serveChannel(conn, {
        spec: SEARCH,
        label: 'Searcher',
        handlers: { query: answer },
        onOpen: (control) => {
          onSearchConn?.(conn)
          track(control)
          controls.set(conn, Promise.resolve(control))
          refusedConns.delete(conn)
        },
        onClose: (control) => {
          served.delete(control)
          controls.delete(conn)
        }
      })
    )
    conn.once('close', () => {
      unpairs.delete(conn)
      refusedConns.delete(conn)
    })
  }

  // Answering on or off. `opts.isMedia(key)` says whether the file at `<blobs>:<blockOffset>` is media.
  function serve(opts) {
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

  // The id asked for first, then the title that answers the words best (src/search-rank.js rankTitle), then the
  // most relays.
  function rows(run, limit) {
    const out = [...run.rows.values()].sort(
      (a, b) =>
        b.exact - a.exact ||
        b.rank - a.rank ||
        b.relays.size - a.relays.size ||
        (a.entry.title > b.entry.title) - (a.entry.title < b.entry.title)
    )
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

  function control(conn) {
    let p = controls.get(conn)
    if (!p) {
      p = openChannel(
        conn,
        {
          spec: SEARCH,
          label: 'Relay',
          handlers: { query: answer },
          onClose: (c) => {
            served.delete(c)
            controls.delete(conn)
          },
          refused: 'This peer does not answer searches',
          duplicate: 'A search channel is already open with this peer',
          timedOut: 'Timed out opening the search channel'
        },
        ASK_TIMEOUT_MS
      )
      controls.set(conn, p)
      p.catch(() => {
        if (controls.get(conn) === p) controls.delete(conn)
      })
    }
    return p
  }

  function rollbackAsk(run, fromTopic, bucket) {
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

  function claimAsk(run, conn, hex, fromTopic) {
    if (!hex || conn.destroyed || run.asked.has(hex) || isRefused(conn)) return null
    let bucket = ''
    if (fromTopic) {
      if (run.topicAsked >= run.topicBudget + (run.late ? ASK_TOPIC : 0)) return null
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

  function applySearchHits(run, conn, hex, res) {
    const hits = Array.isArray(res?.hits) ? res.hits.slice(0, MAX_HITS) : []
    let added = false
    for (const hit of hits) {
      const entry = checkHit(hit)
      if (!entry) continue
      allowCoreOnConn?.(conn, entry.blobs)
      const b = entry.blob
      const key = `search/${entry.blobs}:${b.blockOffset}:${b.blockLength}:${b.byteOffset}:${b.byteLength}`
      let row = run.rows.get(key)
      if (!row) {
        const exact = run.mid && entry.id === run.mid ? 1 : 0
        row = { key, entry, relays: new Set(), exact, rank: rankTitle(entry.title, run.ws) }
        run.rows.set(key, row)
      }
      // Newest last: a cast link names the relays that answered most recently.
      if (!row.relays.delete(hex)) added = true
      row.relays.add(hex)
    }
    if (added && run.delivered) onUpdate?.()
  }

  async function ask(run, conn, fromTopic) {
    const hex = hexOf(conn)
    const bucket = claimAsk(run, conn, hex, fromTopic)
    if (bucket === null) return
    run.pending++
    try {
      const c = await control(conn)
      const res = await c.call(
        'query',
        { q: run.q, mid: run.mid || '', limit: MAX_HITS },
        ASK_TIMEOUT_MS
      )
      run.answered++
      applySearchHits(run, conn, hex, res)
    } catch {
      rollbackAsk(run, fromTopic, bucket)
      if (!closed) markRefused(conn)
    } finally {
      run.pending--
      wake(run)
    }
  }

  function onSwarmConnection(conn, peerInfo) {
    if (!session || !peerInfo?.topics?.some((t) => b4a.equals(t, SEARCH_TOPIC))) return
    topicConns.set(conn, peerInfo)
    conn.once('close', () => {
      topicConns.delete(conn)
      refusedConns.delete(conn)
    })
    pruneRefused()
    // The user's search first, then a prewarm still collecting; never a cached or ended search (4 queries per 10 s).
    for (const run of [current, prewarm]) if (run) ask(run, conn, true)
  }
  function onConnection(conn) {
    pair(conn)
    pruneRefused()
    if (session && isLan(conn)) for (const run of [current, prewarm]) if (run) ask(run, conn, false)
  }
  swarm.on('connection', onSwarmConnection)
  connListeners.add(onConnection)

  function eligibleTopicConns(now = Date.now()) {
    pruneRefused(now)
    const out = []
    for (const conn of topicConns.keys()) {
      if (!conn.destroyed && !isRefused(conn, now)) out.push(conn)
    }
    return out
  }

  function refreshSession() {
    if (!session || closed) return
    const limit = Math.max(ASK_TOPIC, topicConns.size + ASK_TOPIC)
    const p = typeof session.refresh === 'function' ? session.refresh({ limit }) : null
    p?.catch?.(() => {})
  }

  function askCurrentPeers(run, topics) {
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
  function endSearch() {
    clearTimeout(idleTimer)
    idleTimer = null
    const prev = current
    gen++
    current = prewarm = null
    lastRefresh = 0
    session?.destroy().catch(() => {})
    session = null
    leaveLanTopic?.('search:ask')
    for (const [conn, peerInfo] of topicConns) {
      const onlySearch = peerInfo.topics.every((t) => b4a.equals(t, SEARCH_TOPIC))
      if (!onlySearch || isLan(conn) || isSourcePeer(hexOf(conn))) continue
      conn.destroy()
    }
    topicConns.clear()
    if (prev) wake(prev)
  }

  // Waits until a relay answers with hits, or every in-flight ask finishes and at least one relay answered (with hits
  // when `waitForHits`), capped at COLLECT_MS. The first hits return at once: a slow relay's answer arrives after as an
  // update (onUpdate) instead of holding back the fast one's.
  // The timer stays ref'd while searchGlobal() is awaited so Node does not exit mid-wait; close() wakes all runs.
  async function waitForAsks(run, waitForHits = false) {
    const deadline = Date.now() + COLLECT_MS
    while (
      !closed &&
      session &&
      !(run.rows.size > 0 || (run.pending === 0 && run.answered > 0 && !waitForHits))
    ) {
      const left = deadline - Date.now()
      if (left <= 0) return
      await new Promise((resolve) => {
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

  // Asks the connected relays that `run` has not asked yet, and with `look` finds more of them.
  function askMore(run, look = true) {
    if (look) refreshSession()
    askCurrentPeers(run, eligibleTopicConns())
  }

  async function fallbackRefresh(run) {
    if (closed || !session) return false
    if (lastRefresh && Date.now() - lastRefresh < refreshCooldownMs) return true
    lastRefresh = Date.now()
    run.topicBudget += ASK_TOPIC
    askMore(run)
    if (run.rows.size === 0) await waitForAsks(run, true)
    if (closed) throw new Error('Node is closing')
    return Boolean(session)
  }

  // Rows for `query` (words in any order) and/or `id`, after asks answer or COLLECT_MS. Asked again within FRESH_MS
  // it returns the answers that arrived since; after that it is a new search, so a file published or removed since is seen.
  // `background` (a prewarm) does not replace the user's search; `cached` returns the rows in hand and asks no one.
  async function searchGlobal({ query = '', id = null, limit, background, cached } = {}) {
    if (closed) throw new Error('Node is closing')
    if (isPrivate()) throw new Error('Global search is off while traffic is routed privately')
    const ws = words(query)
    const mid = validId(id)
    if (!ws.length && !mid) throw new Error('Type at least 2 letters')
    const q = ws.join(' ')
    const runKey = `${q}\n${mid || ''}`
    const max = Math.min(MAX_HITS * ASK_TOPIC, Math.max(1, Number(limit) || MAX_HITS))
    // One live run per words and id, shared by the user's search and a prewarm, even if pushed out of `runs`. The
    // user's stays readable while it takes late answers; others while fresh.
    const same = (r) => r?.q === q && r.mid === mid
    let run = inFlight.get(runKey) ?? [current, prewarm].find(same) ?? runs.get(runKey)
    if (cached) return run === current || run?.at >= Date.now() - FRESH_MS ? rows(run, max) : []
    runs.delete(runKey)
    // Asked again once no call waits on it, after FRESH_MS or an empty answer: a new run, which asks every peer again.
    if (!run || (!run.busy && (Date.now() - run.at > FRESH_MS || (!run.rows.size && !run.pending))))
      run = newRun(run, { q, ws, mid, gen, topicBudget: ASK_TOPIC })
    runs.set(runKey, run)
    while (runs.size > KEEP_RUNS) runs.delete(runs.keys().next().value)
    if (!background || same(current)) current = run
    if (background || same(prewarm)) prewarm = run
    run.busy++
    inFlight.set(runKey, run)
    try {
      const now = Date.now()
      const topics = eligibleTopicConns(now)
      const join = !session
      const refresh =
        !join &&
        topics.length < ASK_TOPIC &&
        (!lastRefresh || now - lastRefresh >= refreshCooldownMs)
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
      // Rows in hand return at once; with none, a call that joined this run also waits for the relays still asked.
      if (!run.rows.size && (waitForHits || run.pending || !run.answered))
        await waitForAsks(run, waitForHits)
      if (closed) throw new Error('Node is closing')
      if (!session) return []
      if (!waitForHits && run.rows.size === 0 && !(await fallbackRefresh(run))) return []
      if (prewarm === run) prewarm = null
      run.delivered = true
      return rows(run, max)
    } finally {
      if (!--run.busy) {
        run.before = null
        inFlight.delete(runKey)
      }
    }
  }

  // The relays that answered a hit for the file at `<blobs>:<blockOffset>`, the ones this node is connected to first,
  // then the newest: a cast link names them, so the TV can ask them for it. Searches still live count even if pushed
  // out of `runs`, and a renewed run keeps the old one's relays (a screen may still show its rows) until its last
  // waiting call returns, the lookup ends or `idleMs` passes.
  const holdersOf = (file) => {
    const live = new Set([...peerConnections()].filter((c) => !c.destroyed).map(hexOf))
    const kept = [...runs.values(), ...inFlight.values(), current, prewarm].filter(Boolean)
    const old = kept.filter((r) => r.gen === gen && Date.now() - r.at < idleMs && r.before)
    return holdersIn(new Set([...old.map((r) => r.before), ...kept]), file, live)
  }

  // Asks the peer on `conn` for one file by its id and title. A relay lets the asker read the core of each file it
  // answers with on that connection, even on one it keeps to search; the answer itself is not used.
  async function askFile(conn, { id, title }) {
    const mid = validId(id) || ''
    const q = words(title).join(' ')
    if (closed || isPrivate() || (!q && !mid)) return
    const c = await control(conn)
    await c.call('query', { q, mid, limit: MAX_HITS }, ASK_TIMEOUT_MS)
  }

  return {
    searchGlobal,
    // `current`: the user's newest search. Null once its lookup ended, also when a later search goes on with that run.
    searchRun: { current: () => (current?.gen === gen ? current : null), askMore },
    holdersOf,
    askFile,
    serve,
    suspend: endSearch,
    close() {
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
