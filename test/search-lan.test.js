// Global search over LAN discovery and wait/update behavior:
// 1. A searcher with no followed channels and no public DHT finds and reads a film from a relay on the same LAN.
// 2. A cold search that returns empty still emits onUpdate when a LAN relay connects and answers later.
// 3. A relay whose search call fails does not count as answered and does not cut the collect window short.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import b4a from 'b4a'
import { Duplex } from 'streamx'
import SecretStream from '@hyperswarm/secret-stream'
import { createNode } from '../src/index.js'
import { createLan } from '../src/lan.js'
import { createGlobalSearch, SEARCH_TOPIC } from '../src/search.js'
import { formatWatchUri } from '../src/protocol.js'
import { serveChannel } from '../src/control-channel.js'
import { SEARCH } from '../spec/protocols.js'
import { mdnsBus } from './mdns.js'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-search-lan-'))
const sha = buf => createHash('sha256').update(buf).digest('hex')
const mkv = size => { const b = randomBytes(size); b.set([0x1a, 0x45, 0xdf, 0xa3], 0); return b }

function fakeSwarm () {
  const swarm = new EventEmitter()
  swarm.joins = []
  swarm.join = (topic, opts) => {
    const rec = { topic, opts, destroyed: false, destroy: async () => { rec.destroyed = true } }
    swarm.joins.push(rec)
    return rec
  }
  return swarm
}

async function noisePair () {
  let rawB
  const rawA = new Duplex({
    write (data, cb) { rawB.push(data); cb(null) },
    final (cb) { rawB.push(null); cb(null) }
  })
  rawB = new Duplex({
    write (data, cb) { rawA.push(data); cb(null) },
    final (cb) { rawA.push(null); cb(null) }
  })
  const client = new SecretStream(true, rawA)
  const server = new SecretStream(false, rawB)
  await Promise.all([
    new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject) }),
    new Promise((resolve, reject) => { server.once('open', resolve); server.once('error', reject) })
  ])
  return [client, server]
}

test('global search finds and plays a film over LAN alone with no followed channels and no DHT', { timeout: 60_000 }, async t => {
  const bus = mdnsBus()
  const lanFactory = () => kp => createLan({ host: '127.0.0.1', keyPair: kp, adapter: bus(), dialAfter: 500 })
  const closers = []
  t.after(async () => {
    for (const close of closers.reverse()) await close().catch(() => {})
  })

  // Isolated nodes with no DHT bootstrap at all: LAN mDNS is the only way they can meet.
  const relay = await createNode({ storage: tmp(), bootstrap: [], lan: lanFactory() })
  closers.push(() => relay.close())
  const film = mkv(1024 * 1024 + 17)
  const op = await relay.put({ id: 'imdb:tt0000101', title: 'Harbour Light' }, Readable.from([film]))
  await relay.append(op)
  relay.serveSearch({ isMedia: () => true })

  let updates = 0
  const searcher = await createNode({ storage: tmp(), bootstrap: [], lan: lanFactory(), onchange: () => { updates++ } })
  closers.push(() => searcher.close())

  // Searcher follows no channels: starts with 0 LAN peers.
  assert.equal(searcher.status().lanPeers, 0)

  const started = Date.now()
  let rows = await searcher.searchGlobal({ query: 'Harbour Light' })
  if (!rows.length) {
    const deadline = Date.now() + 10_000
    while (!rows.length && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 200))
      rows = await searcher.searchGlobal({ query: 'Harbour Light' })
    }
  }
  assert.equal(rows.length, 1, `expected 1 LAN search hit (elapsed ${Date.now() - started}ms, updates=${updates})`)
  assert.equal(rows[0].id, 'imdb:tt0000101')
  assert.equal(rows[0].sha256, op.sha256)
  assert.ok(searcher.status().lanPeers >= 1, 'searcher connected to the relay over LAN')

  // Verify the watch link from the LAN hit streams the exact bytes.
  const opened = await searcher.openUri(rows[0].magnetUrl)
  const res = await fetch(opened.entry.streamUrl)
  assert.equal(res.status, 200)
  const got = Buffer.from(await res.arrayBuffer())
  assert.equal(sha(got), sha(film))
})

test('cold search returning empty still fires onUpdate when a LAN relay connects later', { timeout: 30_000 }, async t => {
  const swarm = fakeSwarm()
  const conns = new Set()
  const listeners = new Set()
  const lanConns = new Set()
  const lanJoined = new Map()
  let updates = 0
  const gs = createGlobalSearch({
    swarm,
    peerConnections: () => conns,
    connListeners: listeners,
    isPrivate: () => false,
    isLan: c => lanConns.has(c),
    isSourcePeer: () => false,
    joinLanTopic: (id, topic) => lanJoined.set(id, topic),
    leaveLanTopic: id => lanJoined.delete(id),
    publicEntries: async () => [],
    onUpdate: () => { updates++ }
  })
  t.after(() => gs.close())

  // 1. Cold search with 0 connected peers: waits the full collect window and returns [].
  const t0 = Date.now()
  const first = await gs.searchGlobal({ query: 'harbour light' })
  const elapsed = Date.now() - t0
  assert.deepEqual(first, [])
  assert.ok(elapsed >= 1800, `cold search returned too early (${elapsed}ms)`)
  assert.ok(lanJoined.has('search:ask') && b4a.equals(lanJoined.get('search:ask'), SEARCH_TOPIC))

  // 2. Relay connects over LAN AFTER the first search returned []: onUpdate must fire with the hit.
  const [clientConn, serverConn] = await noisePair()
  t.after(() => { clientConn.destroy(); serverConn.destroy() })
  const uri = formatWatchUri({
    id: 'imdb:tt0000101',
    title: 'Harbour Light',
    sha256: 'a'.repeat(64),
    blobs: 'b'.repeat(64),
    blob: { blockOffset: 0, blockLength: 10, byteOffset: 0, byteLength: 5000 }
  })
  serveChannel(serverConn, {
    spec: SEARCH,
    label: 'Searcher',
    handlers: { query: async () => ({ hits: [{ uri }] }) }
  })
  conns.add(clientConn)
  lanConns.add(clientConn)
  for (const fn of listeners) fn(clientConn)

  const deadline = Date.now() + 3000
  while (updates === 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 25))
  assert.ok(updates >= 1, 'onUpdate must fire when a late hit arrives after an empty cold search')

  // 3. Follow-up search returns the hit immediately (< 300 ms).
  const t1 = Date.now()
  const second = await gs.searchGlobal({ query: 'harbour light' })
  assert.equal(second.length, 1)
  assert.equal(second[0].title, 'Harbour Light')
  assert.ok(Date.now() - t1 < 300, 'follow-up after answered relay must return immediately')

  // 4. Serving and searching hold LAN topics independently.
  gs.serve({ isMedia: () => true })
  assert.ok(lanJoined.has('search:serve'))
  gs.suspend()
  assert.equal(lanJoined.has('search:ask'), false, 'suspend releases search:ask')
  assert.equal(lanJoined.has('search:serve'), true, 'suspend keeps search:serve')
  gs.serve(null)
  assert.equal(lanJoined.has('search:serve'), false, 'serve(null) releases search:serve')
})

test('a failed search call does not count as answered or cut the collect window short', { timeout: 20_000 }, async t => {
  const swarm = fakeSwarm()
  const [clientConn, serverConn] = await noisePair()
  t.after(() => { clientConn.destroy(); serverConn.destroy() })
  serveChannel(serverConn, {
    spec: SEARCH,
    label: 'Searcher',
    handlers: { query: async () => { throw new Error('busy') } }
  })
  const conns = new Set([clientConn])
  const listeners = new Set()
  const gs = createGlobalSearch({
    swarm,
    peerConnections: () => conns,
    connListeners: listeners,
    isPrivate: () => false,
    isLan: () => true,
    isSourcePeer: () => false,
    publicEntries: async () => []
  })
  t.after(() => gs.close())

  const started = Date.now()
  const rows = await gs.searchGlobal({ query: 'harbour light' })
  const elapsed = Date.now() - started
  assert.deepEqual(rows, [])
  assert.ok(elapsed >= 1800, `failed search call ended wait early (${elapsed}ms)`)
})

function makeSecretStreamPair (t) {
  const a = new SecretStream(true)
  const b = new SecretStream(false)
  a.rawStream.pipe(b.rawStream).pipe(a.rawStream)
  a.on('error', () => {})
  b.on('error', () => {})
  t.after(() => { a.destroy(); b.destroy() })
  return { a, b }
}

function makeTestWatchUri (id, title, fill = 'a') {
  return formatWatchUri({
    id,
    title,
    sha256: fill.repeat(64),
    blobs: fill.repeat(64),
    blob: { blockOffset: 0, blockLength: 10, byteOffset: 0, byteLength: 5000 }
  })
}

test('global search refreshSession, fallbackRefresh past ASK_TOPIC, rollbackAsk, and refusedConns TTL', { timeout: 30_000 }, async t => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  let onSwarmConn = null
  let refreshCalls = 0
  let lastLimit = 0
  let onRefresh = null
  const conns = new Set()
  const listeners = new Set()
  const swarm = {
    on (ev, fn) { if (ev === 'connection') onSwarmConn = fn },
    off () {},
    join (_topic, opts) {
      if (opts?.client) {
        return {
          refresh (rOpts = {}) {
            refreshCalls++
            lastLimit = rOpts.limit || 0
            onRefresh?.(refreshCalls, lastLimit)
            return Promise.resolve()
          },
          destroy: async () => {}
        }
      }
      return { destroy: async () => {} }
    }
  }
  const gs = createGlobalSearch({
    swarm,
    peerConnections: () => conns,
    connListeners: listeners,
    isPrivate: () => false,
    isLan: () => false,
    isSourcePeer: () => false,
    publicEntries: async () => [],
    refreshCooldownMs: 50,
    refusedTtlMs: 2500
  })
  t.after(() => gs.close())

  const callCounts = []
  const peerHandles = []
  const connectTopicPeer = async (i, { hits = [], matchMid = '', refuse = false } = {}) => {
    const { a, b } = makeSecretStreamPair(t)
    await Promise.all([a.opened, b.opened])
    let calls = 0
    let serving = !refuse
    const stop = serveChannel(b, {
      spec: SEARCH,
      label: 'Searcher',
      handlers: {
        query: msg => {
          calls++
          if (!serving) throw new Error('off')
          if (matchMid && msg?.mid !== matchMid) return { hits: [] }
          return { hits }
        }
      }
    })
    conns.add(a)
    onSwarmConn(a, { topics: [SEARCH_TOPIC] })
    callCounts[i] = () => calls
    peerHandles[i] = { a, b, stop, setServing: v => { serving = v } }
    return peerHandles[i]
  }

  // Open session with a seed peer so onSwarmConn registers 4 topic peers into topicConns.
  const { a: seedA, b: seedB } = makeSecretStreamPair(t)
  await Promise.all([seedA.opened, seedB.opened])
  serveChannel(seedB, {
    spec: SEARCH,
    label: 'Searcher',
    handlers: { query: () => ({ hits: [{ uri: makeTestWatchUri('imdb:tt0000001', 'Seed Film', '1') }] }) }
  })
  conns.add(seedA)
  const seedRows = await gs.searchGlobal({ id: 'imdb:tt0000001' })
  assert.equal(seedRows.length, 1)
  conns.delete(seedA)

  for (let i = 0; i < 4; i++) await connectTopicPeer(i, { hits: [] })
  await sleep(70)
  const beforeFallback = Array.from({ length: 4 }, (_, i) => callCounts[i]())

  // 4 topic peers (>= ASK_TOPIC) answer [] -> fallbackRefresh expands budget, calls refresh({ limit: 8 }), discovers 5th peer.
  let peer5Connected = false
  onRefresh = async () => {
    if (peer5Connected) return
    peer5Connected = true
    await connectTopicPeer(4, {
      matchMid: 'imdb:tt0133093',
      hits: [{ uri: makeTestWatchUri('imdb:tt0133093', 'The Matrix', '2') }]
    })
  }
  const started = Date.now()
  const matrixRows = await gs.searchGlobal({ id: 'imdb:tt0133093' })
  assert.equal(matrixRows.length, 1, 'fallbackRefresh discovered 5th peer past ASK_TOPIC')
  assert.equal(matrixRows[0].id, 'imdb:tt0133093')
  assert.equal(refreshCalls, 1)
  assert.equal(lastLimit, 8)
  assert.ok(Date.now() - started < 1000, 'fast fallback answer completed without full collect timeout')
  for (let i = 0; i < 4; i++) assert.equal(callCounts[i]() - beforeFallback[i], 1, `peer ${i} queried once`)

  // Cooldown gates immediate repeat refresh; once cooldown expires, refresh increments.
  await gs.searchGlobal({ id: 'imdb:tt9999991' })
  assert.equal(refreshCalls, 1, 'cooldown gates immediate repeat refresh')
  await sleep(70)
  await gs.searchGlobal({ id: 'imdb:tt9999992' })
  assert.equal(refreshCalls, 2, 'refresh runs after cooldown expires')

  // Refused peer rolls back budget, keeps conn open, skips during refusedTtlMs, then recovers after expiry.
  const { a: refConn } = await connectTopicPeer(5, {
    refuse: false,
    hits: [{ uri: makeTestWatchUri('imdb:tt0903747:s01e01', 'Breaking Bad S01E01', '3') }]
  })
  await sleep(60)
  peerHandles[5].setServing(false)
  const beforeRefusal = callCounts[5]()
  await gs.searchGlobal({ id: 'imdb:tt0903747:s01e01' })
  assert.equal(refConn.destroyed, false, 'refusing peer connection is not destroyed')
  const callsAtRefusal = callCounts[5]()
  assert.equal(callsAtRefusal - beforeRefusal, 1)

  peerHandles[5].setServing(true)
  await sleep(60)
  const skipped = await gs.searchGlobal({ id: 'imdb:tt0903747:s01e01' })
  assert.deepEqual(skipped, [])
  assert.equal(callCounts[5](), callsAtRefusal, 'refused peer skipped within refusedTtlMs')

  await sleep(60)
  const recovered = await gs.searchGlobal({ id: 'imdb:tt0903747:s01e01' })
  assert.equal(recovered.length, 1, 'peer queried again after refusedTtlMs')
  assert.equal(recovered[0].id, 'imdb:tt0903747:s01e01')
})

test('stale search session discovers late relay on refresh even within FRESH_MS after empty search', { timeout: 20_000 }, async t => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
  let onSwarmConn = null
  let refreshCalls = 0
  let onRefresh = null
  const conns = new Set()
  const listeners = new Set()
  const swarm = {
    on (ev, fn) { if (ev === 'connection') onSwarmConn = fn },
    off () {},
    join (_topic, opts) {
      if (opts?.client) {
        return {
          refresh () {
            refreshCalls++
            onRefresh?.(refreshCalls)
            return Promise.resolve()
          },
          destroy: async () => {}
        }
      }
      return { destroy: async () => {} }
    }
  }
  const gs = createGlobalSearch({
    swarm,
    peerConnections: () => conns,
    connListeners: listeners,
    isPrivate: () => false,
    isLan: () => false,
    isSourcePeer: () => false,
    publicEntries: async () => [],
    refreshCooldownMs: 50
  })
  t.after(() => gs.close())

  // Cold empty search opens session and returns [] (run.rows.size === 0).
  const first = await gs.searchGlobal({ query: 'stale session movie' })
  assert.deepEqual(first, [])
  assert.equal(refreshCalls, 0)

  // Late relay joins only when session.refresh() runs.
  let lateConnected = false
  onRefresh = async () => {
    if (lateConnected) return
    lateConnected = true
    const { a, b } = makeSecretStreamPair(t)
    await Promise.all([a.opened, b.opened])
    serveChannel(b, {
      spec: SEARCH,
      label: 'Searcher',
      handlers: {
        query: () => ({ hits: [{ uri: makeTestWatchUri('imdb:tt0000777', 'Stale Session Movie', '7') }] })
      }
    })
    conns.add(a)
    onSwarmConn(a, { topics: [SEARCH_TOPIC] })
  }

  await sleep(70)
  // Immediate repeat search within FRESH_MS must NOT cache empty run and MUST call refresh().
  const second = await gs.searchGlobal({ query: 'stale session movie' })
  assert.equal(refreshCalls, 1)
  assert.equal(second.length, 1)
  assert.equal(second[0].title, 'Stale Session Movie')
})
