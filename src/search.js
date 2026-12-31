import hypercoreCrypto from 'hypercore-crypto'
import b4a from 'b4a'
import { SEARCH } from '../spec/protocols.js'
import { describeEntry, formatWatchUri } from './protocol.js'
import {
  ASK_TIMEOUT_MS,
  ASK_TOPIC,
  FRESH_MS,
  IDLE_MS,
  KEEP_RUNS,
  MAX_URI,
  REFRESH_COOLDOWN_MS,
  REFUSED_TTL_MS,
  answerOrder,
  checkHit,
  createTopicQueryEngine,
  hexOf,
  holdersIn,
  newRun,
  validId
} from './search-query.js'
import { fold, rankTitle, words } from './search-rank.js'

export const SEARCH_TOPIC = hypercoreCrypto.hash(b4a.from('peartube/search/v2/0'))
const MAX_HITS = 20
const LIST_MS = 15_000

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
  let serving = null
  let current = null
  let prewarm = null
  let gen = 0
  let list = null
  let listAt = 0
  const runs = new Map()
  const inFlight = new Map()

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

  async function onQuery(msg, control) {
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
      if (!row.relays.delete(hex)) added = true
      row.relays.add(hex)
    }
    if (added && run.delivered) onUpdate?.()
  }

  const engine = createTopicQueryEngine({
    topic: SEARCH_TOPIC,
    lanTag: 'search',
    spec: SEARCH,
    serveLabel: 'Searcher',
    openLabel: 'Relay',
    refused: 'This peer does not answer searches',
    duplicate: 'A search channel is already open with this peer',
    timedOut: 'Timed out opening the search channel',
    swarm,
    peerConnections,
    connListeners,
    isPrivate,
    isLan,
    isSourcePeer,
    joinLanTopic,
    leaveLanTopic,
    onServeConn: onSearchConn,
    canServe: () => Boolean(serving),
    onQuery,
    buildPayload: (run) => ({ q: run.q, mid: run.mid || '', limit: MAX_HITS }),
    applyHits: applySearchHits,
    getActiveRuns: () => [current, prewarm],
    onEndSearch: () => {
      const prev = current
      gen++
      current = prewarm = null
      return prev
    },
    isWaitDone: (run, waitForHits) =>
      run.rows.size > 0 || (run.pending === 0 && run.answered > 0 && !waitForHits),
    idleMs,
    refreshCooldownMs,
    refusedTtlMs
  })

  function serve(opts) {
    if (engine.isClosed()) return
    list = null
    if (opts && !isPrivate()) {
      serving = { isMedia: opts.isMedia }
      engine.startServing()
      return
    }
    serving = null
    engine.stopServing()
  }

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

  async function searchGlobal({ query = '', id = null, limit, background, cached } = {}) {
    if (engine.isClosed()) throw new Error('Node is closing')
    if (isPrivate()) throw new Error('Global search is off while traffic is routed privately')
    const ws = words(query)
    const mid = validId(id)
    if (!ws.length && !mid) throw new Error('Type at least 2 letters')
    const q = ws.join(' ')
    const runKey = `${q}\n${mid || ''}`
    const max = Math.min(MAX_HITS * ASK_TOPIC, Math.max(1, Number(limit) || MAX_HITS))
    const same = (r) => r?.q === q && r.mid === mid
    let run = inFlight.get(runKey) ?? [current, prewarm].find(same) ?? runs.get(runKey)
    if (cached) return run === current || run?.at >= Date.now() - FRESH_MS ? rows(run, max) : []
    runs.delete(runKey)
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
      const topics = engine.eligibleTopicConns(now)
      const waitForHits = engine.ensureSession(topics, now)
      engine.askCurrentPeers(run, topics)
      if (!run.rows.size && (waitForHits || run.pending || !run.answered))
        await engine.waitForAsks(run, waitForHits)
      if (engine.isClosed()) throw new Error('Node is closing')
      if (!engine.hasSession()) return []
      if (!waitForHits && run.rows.size === 0 && !(await engine.fallbackRefresh(run))) return []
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

  const holdersOf = (file) => {
    const live = new Set([...peerConnections()].filter((c) => !c.destroyed).map(hexOf))
    const kept = [...runs.values(), ...inFlight.values(), current, prewarm].filter(Boolean)
    const old = kept.filter((r) => r.gen === gen && Date.now() - r.at < idleMs && r.before)
    return holdersIn(new Set([...old.map((r) => r.before), ...kept]), file, live)
  }

  async function askFile(conn, { id, title }) {
    const mid = validId(id) || ''
    const q = words(title).join(' ')
    if (engine.isClosed() || isPrivate() || (!q && !mid)) return
    const c = await engine.control(conn)
    await c.call('query', { q, mid, limit: MAX_HITS }, ASK_TIMEOUT_MS)
  }

  return {
    searchGlobal,
    searchRun: { current: () => (current?.gen === gen ? current : null), askMore: engine.askMore },
    holdersOf,
    askFile,
    serve,
    suspend: engine.endSearch,
    close() {
      serving = null
      list = null
      engine.close(runs.values())
    }
  }
}
