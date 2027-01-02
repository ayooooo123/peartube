import b4a from 'b4a'
import { openChannel, serveChannel } from './control-channel.js'
import { ID, parseUri } from './protocol.js'
import { diversityBucketForAddress } from './private-overlay.js'
import { byRelevance, matches } from './search-rank.js'
import { logger } from '#logger'

export const MAX_URI = 2048
export const ASK_CONNECTED = 16
export const ASK_TOPIC = 4
export const PER_BUCKET = 2
export const COLLECT_MS = 2000
export const ASK_TIMEOUT_MS = 3000
export const IDLE_MS = 60_000
export const KEEP_RUNS = 8
export const FRESH_MS = 10_000
export const REFRESH_COOLDOWN_MS = 2500
export const REFUSED_TTL_MS = 10_000

const HOLDERS_PER_FILE = 4
const MAX_REFUSED = 256
const SERVE_CHANNELS = 64
const WINDOW_MS = 10_000
const PER_CHANNEL = 4
const PER_NODE = 20

export const hexOf = (conn) =>
  conn.remotePublicKey ? b4a.toString(conn.remotePublicKey, 'hex') : ''

export function wake(run) {
  const ws = run.waiters
  if (!ws.length) return
  run.waiters = []
  for (const resolve of ws) resolve()
}

function overLimit(stamps, max, now) {
  while (stamps.length && now - stamps[0] > WINDOW_MS) stamps.shift()
  if (stamps.length >= max) return true
  stamps.push(now)
  return false
}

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

export function claimAsk(
  run,
  conn,
  hex,
  fromTopic,
  { isRefused, topicBudget, perBucket, askConnected }
) {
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

export function answerOrder(offered, ws, mid) {
  const found = []
  for (const { entry, text } of offered) {
    if (mid && entry.id !== mid && !entry.id.startsWith(mid + ':')) continue
    if (!ws.length || matches(text, ws)) found.push(entry)
  }
  return byRelevance(found, ws, (e) => e.title)
}

export function newRun(old, fields) {
  return {
    before: old && old.gen === fields.gen && old.rows.size ? old : null,
    busy: 0,
    late: 0,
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

export function createTopicQueryEngine({
  topic,
  lanTag,
  spec,
  serveLabel,
  openLabel,
  refused,
  duplicate,
  timedOut,
  swarm,
  peerConnections,
  connListeners,
  isPrivate,
  isLan,
  isSourcePeer,
  joinLanTopic = null,
  leaveLanTopic = null,
  onServeConn = null,
  canServe,
  shouldAnnounce = null,
  onQuery,
  buildPayload,
  applyHits,
  getActiveRuns,
  onEndSearch = null,
  isWaitDone,
  idleMs = IDLE_MS,
  refreshCooldownMs = REFRESH_COOLDOWN_MS,
  refusedTtlMs = REFUSED_TTL_MS
}) {
  let closed = false
  let session = null
  let announce = null
  let idleTimer = null
  let lastRefresh = 0
  const controls = new Map()
  const topicConns = new Map()
  const served = new Set()
  const unpairs = new Map()
  const peerHits = new Map()
  const nodeHits = []
  const { refusedConns, pruneRefused, isRefused, markRefused } = createRefusedConns(refusedTtlMs)

  async function answer(msg, control) {
    if (!canServe() || closed || isPrivate()) throw new Error('off')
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
    return onQuery(msg, control, now)
  }

  function track(control) {
    served.add(control)
    for (const old of served) {
      if (served.size <= SERVE_CHANNELS) break
      if (old !== control) {
        served.delete(old)
        old.close()
      }
    }
  }

  function pair(conn) {
    if (!canServe() || closed || unpairs.has(conn) || conn.destroyed) return
    unpairs.set(
      conn,
      serveChannel(conn, {
        spec,
        label: serveLabel,
        handlers: { query: answer },
        onOpen: (control) => {
          onServeConn?.(conn)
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

  function syncAnnounce() {
    if (closed) return
    const want = shouldAnnounce ? shouldAnnounce() : canServe() && !isPrivate()
    if (want) {
      if (!announce) announce = swarm.join(topic, { server: true, client: false })
      joinLanTopic?.(`${lanTag}:serve`, topic)
      return
    }
    announce
      ?.destroy()
      .catch((err) => logger.debug(`${lanTag} announce destroy failed:`, err?.message || err))
    announce = null
    leaveLanTopic?.(`${lanTag}:serve`)
  }

  function startServing() {
    for (const conn of peerConnections()) pair(conn)
    syncAnnounce()
  }

  function stopServing() {
    for (const stop of unpairs.values()) stop()
    unpairs.clear()
    for (const control of served) control.close()
    served.clear()
    peerHits.clear()
    syncAnnounce()
  }

  function control(conn) {
    let p = controls.get(conn)
    if (!p) {
      p = openChannel(
        conn,
        {
          spec,
          label: openLabel,
          handlers: { query: answer },
          onClose: (c) => {
            served.delete(c)
            controls.delete(conn)
          },
          refused,
          duplicate,
          timedOut
        },
        ASK_TIMEOUT_MS
      )
      controls.set(conn, p)
      p.catch((err) => {
        if (controls.get(conn) === p) controls.delete(conn)
        logger.debug(`${lanTag} control open failed:`, err?.message || err)
      })
    }
    return p
  }

  async function ask(run, conn, fromTopic) {
    const hex = hexOf(conn)
    const bucket = claimAsk(run, conn, hex, fromTopic, {
      isRefused,
      topicBudget: run.topicBudget + (run.late ? ASK_TOPIC : 0),
      perBucket: PER_BUCKET,
      askConnected: ASK_CONNECTED
    })
    if (bucket === null) return
    run.pending++
    try {
      const c = await control(conn)
      const res = await c.call('query', buildPayload(run), ASK_TIMEOUT_MS)
      run.answered++
      applyHits(run, conn, hex, res)
    } catch (err) {
      logger.debug(`${lanTag} ask failed:`, err?.message || err)
      rollbackAsk(run, fromTopic, bucket)
      if (!closed) markRefused(conn)
    } finally {
      run.pending--
      wake(run)
    }
  }

  function onSwarmConnection(conn, peerInfo) {
    if (!session || !peerInfo?.topics?.some((t) => b4a.equals(t, topic))) return
    topicConns.set(conn, peerInfo)
    conn.once('close', () => {
      topicConns.delete(conn)
      refusedConns.delete(conn)
    })
    pruneRefused()
    for (const run of getActiveRuns()) if (run) ask(run, conn, true)
  }

  function onConnection(conn) {
    pair(conn)
    pruneRefused()
    if (session && isLan(conn)) for (const run of getActiveRuns()) if (run) ask(run, conn, false)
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
    p?.catch?.((err) => logger.debug(`${lanTag} session refresh failed:`, err?.message || err))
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

  function endSearch() {
    clearTimeout(idleTimer)
    idleTimer = null
    const prev = onEndSearch?.()
    lastRefresh = 0
    session
      ?.destroy()
      .catch((err) => logger.debug(`${lanTag} session destroy failed:`, err?.message || err))
    session = null
    leaveLanTopic?.(`${lanTag}:ask`)
    for (const [conn, peerInfo] of topicConns) {
      const onlyTopic = peerInfo.topics.every((t) => b4a.equals(t, topic))
      if (!onlyTopic || isLan(conn) || isSourcePeer(hexOf(conn))) continue
      conn.destroy()
    }
    topicConns.clear()
    if (prev) wake(prev)
  }

  async function waitForAsks(run, waitForHits = false) {
    const deadline = Date.now() + COLLECT_MS
    while (!closed && session && !isWaitDone(run, waitForHits)) {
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

  function ensureSession(topics, now = Date.now()) {
    const join = !session
    const refresh =
      !join && topics.length < ASK_TOPIC && (!lastRefresh || now - lastRefresh >= refreshCooldownMs)
    if (join || refresh) lastRefresh = now
    if (!session) {
      session = swarm.join(topic, { server: false, client: true, limit: ASK_TOPIC })
      joinLanTopic?.(`${lanTag}:ask`, topic)
    } else if (refresh) {
      refreshSession()
    }
    clearTimeout(idleTimer)
    idleTimer = setTimeout(endSearch, idleMs)
    idleTimer.unref?.()
    return join || refresh
  }

  function askMore(run, look = true) {
    if (look) refreshSession()
    askCurrentPeers(run, eligibleTopicConns())
  }

  async function fallbackRefresh(run) {
    if (closed || !session) return false
    const now = Date.now()
    if (lastRefresh && now - lastRefresh < refreshCooldownMs) return true
    lastRefresh = now
    run.topicBudget += ASK_TOPIC
    askMore(run)
    if (run.rows.size === 0) await waitForAsks(run, true)
    if (closed) throw new Error('Node is closing')
    return Boolean(session)
  }

  function close(runsToWake) {
    closed = true
    endSearch()
    stopServing()
    refusedConns.clear()
    for (const run of runsToWake) wake(run)
    swarm.off('connection', onSwarmConnection)
    connListeners.delete(onConnection)
  }

  return {
    control,
    askMore,
    askCurrentPeers,
    eligibleTopicConns,
    ensureSession,
    waitForAsks,
    fallbackRefresh,
    startServing,
    stopServing,
    syncAnnounce,
    endSearch,
    close,
    isClosed: () => closed,
    hasSession: () => Boolean(session)
  }
}
