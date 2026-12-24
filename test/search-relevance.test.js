// What global search shows first for a title typed exactly, and how soon: the exact title leads (case, accents,
// punctuation, a phone's curly apostrophe and a year do not hide it), noise never pushes it past a relay's limit,
// and a fast relay's hits return without waiting for a slow one. Also: the apps' source-search bridge answer
// (`search.sources` over HRPC) carries the rows, since LoopbackApi.kt/.swift and desktop api.rs read only `done`.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Duplex } from 'streamx'
import SecretStream from '@hyperswarm/secret-stream'
import { createGlobalSearch } from '../src/search.js'
import { formatWatchUri } from '../src/protocol.js'
import { serveChannel } from '../src/control-channel.js'
import { createPeerCommands } from '../src/peer-commands.js'
import { SEARCH } from '../spec/protocols.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeSwarm() {
  const swarm = new EventEmitter()
  swarm.join = () => ({ destroy: async () => {} })
  return swarm
}

async function noisePair(t) {
  let rawB
  const rawA = new Duplex({
    write(data, cb) {
      rawB.push(data)
      cb(null)
    },
    final(cb) {
      rawB.push(null)
      cb(null)
    }
  })
  rawB = new Duplex({
    write(data, cb) {
      rawA.push(data)
      cb(null)
    },
    final(cb) {
      rawA.push(null)
      cb(null)
    }
  })
  const client = new SecretStream(true, rawA)
  const server = new SecretStream(false, rawB)
  await Promise.all(
    [client, server].map(
      (s) =>
        new Promise((resolve, reject) => {
          s.once('open', resolve)
          s.once('error', reject)
        })
    )
  )
  t.after(() => {
    client.destroy()
    server.destroy()
  })
  return [client, server]
}

let nextFile = 1 // 0 would give an all-zero sha256, which checkHit refuses
function entry(title, id = `t-${nextFile}`) {
  const n = nextFile++
  const hex = n.toString(16).padStart(2, '0').repeat(32)
  return {
    id,
    title,
    sha256: hex,
    blobs: hex,
    blob: { blockOffset: 0, blockLength: 10, byteOffset: 0, byteLength: 5000 }
  }
}

function newNode(t, conns, opts = {}) {
  const gs = createGlobalSearch({
    swarm: fakeSwarm(),
    peerConnections: () => conns,
    connListeners: new Set(),
    isPrivate: () => false,
    isLan: () => true,
    isSourcePeer: () => false,
    publicEntries: async () => [],
    ...opts
  })
  t.after(() => gs.close())
  return gs
}

// A searcher connected to real relays (src/search.js serving), each offering `entries` in that order.
async function searcherWith(t, ...relays) {
  const conns = new Set()
  for (const entries of relays) {
    const [a, b] = await noisePair(t)
    const relay = newNode(t, new Set([b]), { publicEntries: async () => entries })
    relay.serve({ isMedia: () => true })
    conns.add(a)
  }
  return newNode(t, conns)
}

const titles = (rows) => rows.map((r) => r.title)

test('weeds: the show leads, and 30 noisy partial hits ahead of it on the relay do not cut it', async (t) => {
  const noise = [
    ...Array.from({ length: 24 }, (_, i) => entry(`Weeds S0${1 + (i % 8)}E${10 + i} 1080p WEB`)),
    entry('And the Weeds Grow Taller (2021)'),
    entry('In the Weeds'),
    entry('Floating Weeds (1959)'),
    entry('Weedsgiving'),
    entry('Sacred Weeds'),
    entry('Wings to Weeds: Vegan Cooking Show')
  ]
  const show = entry('Weeds', 'imdb:tt0439100')
  // A second relay holds two of the noisy titles too, so noise has more relays than the show.
  const gs = await searcherWith(t, [...noise, show], [noise[24], noise[25]])
  const t0 = performance.now()
  const rows = await gs.searchGlobal({ query: 'weeds' })
  const ms = performance.now() - t0
  t.diagnostic(
    `weeds: first result in ${ms.toFixed(1)} ms, top 3 ${JSON.stringify(titles(rows).slice(0, 3))}`
  )
  assert.ok(titles(rows).includes('Weeds'), 'the show is among the hits')
  assert.equal(rows[0].title, 'Weeds', 'the show is the first hit')
  assert.match(
    rows[1].title,
    /^Weeds S0/,
    'its episodes come next, before titles that only contain the word'
  )
})

test('an exact title leads whatever its case, accents or punctuation', async (t) => {
  const cases = [
    ['WALL-E', ['A Wall of Noise', 'Wall Street', 'WALL·E']],
    ['spider man', ['Amazing Spider Monkeys', 'Spider-Man: Far From Home', 'Spider-Man']],
    ['AMELIE', ['Amelie and the Sea', 'Amélie']],
    ['the office', ['Office Space', 'Back to the Office', 'The Office']],
    ['office', ['Office Space', 'The Office']]
  ]
  for (const [query, list] of cases) {
    const gs = await searcherWith(
      t,
      list.map((title) => entry(title))
    )
    const rows = await gs.searchGlobal({ query })
    assert.equal(rows[0]?.title, list.at(-1), `"${query}" → ${JSON.stringify(titles(rows))}`)
  }
})

test("a phone's curly apostrophe finds a title typed with a straight one, and back", async (t) => {
  const gs = await searcherWith(t, [entry("Schindler's List"), entry('Schindler’s Ark')])
  assert.deepEqual(titles(await gs.searchGlobal({ query: 'Schindler’s list' })), [
    "Schindler's List"
  ])
  assert.deepEqual(titles(await gs.searchGlobal({ query: "schindler's ark" })), ['Schindler’s Ark'])
})

test('a year in the query ranks that year first and does not drop a title without one', async (t) => {
  const gs = await searcherWith(t, [
    entry('Dune (1984)'),
    entry('Dune: Part Two (2024)'),
    entry('Dune', 'imdb:tt1160419'),
    entry('Dune (2021)')
  ])
  const rows = titles(await gs.searchGlobal({ query: 'dune 2021' }))
  assert.equal(rows[0], 'Dune (2021)')
  assert.ok(rows.includes('Dune'), `a title with no year still matches: ${JSON.stringify(rows)}`)
  assert.ok(rows.indexOf('Dune') < rows.indexOf('Dune (1984)'), 'no year beats another year')
})

test('a fast relay answers the search without waiting for a slow one; the slow hit arrives as an update', async (t) => {
  const conns = new Set()
  const stub = async (delayMs, e) => {
    const [a, b] = await noisePair(t)
    serveChannel(b, {
      spec: SEARCH,
      label: 'Searcher',
      handlers: {
        query: async () => {
          await sleep(delayMs)
          return { hits: [{ uri: formatWatchUri(e) }] }
        }
      }
    })
    conns.add(a)
  }
  await stub(20, entry('Weeds', 'imdb:tt0439100'))
  await stub(1500, entry('In the Weeds'))
  let updates = 0
  const gs = newNode(t, conns, { onUpdate: () => updates++ })
  const t0 = performance.now()
  const first = await gs.searchGlobal({ query: 'weeds' })
  const ms = performance.now() - t0
  t.diagnostic(`weeds with a 1500 ms relay: first result in ${ms.toFixed(1)} ms`)
  assert.deepEqual(titles(first), ['Weeds'])
  assert.ok(ms < 700, `first result took ${ms.toFixed(0)} ms`)
  await sleep(1700 - (performance.now() - t0))
  assert.ok(updates >= 1, 'the slow answer pushes an update')
  assert.deepEqual(titles(await gs.searchGlobal({ query: 'weeds' })), ['Weeds', 'In the Weeds'])
})

test('search.sources over HRPC: the done summary carries every row', async () => {
  const fast = {
    source: 'youtube',
    results: [{ title: 'Weeds', source: 'youtube' }],
    truncated: false
  }
  const mirror = {
    async searchSources(query, onSource) {
      onSource(fast)
      return {
        query: query.query,
        sources: ['youtube'],
        results: fast.results,
        bySource: { youtube: 1 },
        truncated: { youtube: false },
        errors: []
      }
    }
  }
  const cmds = createPeerCommands(() => ({ mirror }))
  const events = []
  await cmds.dispatchStream('search.sources', { query: 'weeds', sources: ['youtube'] }, (e) =>
    events.push(e)
  )
  assert.deepEqual(events[0], { event: 'source', data: fast })
  assert.equal(events.at(-1).event, 'done')
  assert.deepEqual(events.at(-1).data.results, fast.results)
})
