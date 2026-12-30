import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobee from 'autobee'
import b4a from 'b4a'
import Corestore from 'corestore'
import { makeApply } from '../src/apply.js'
import { createSources } from '../src/node/sources.js'

// The pool's two rounds run ten times faster here: 150 ms while a channel is in its first sync, and
// 1.5 s after that. Every other timer keeps its length.
const SPEED = 10
const ROUND = 15_000 / SPEED
const realSetTimeout = globalThis.setTimeout
globalThis.setTimeout = Object.assign(
  (fn, ms, ...args) => realSetTimeout(fn, ms === 1_500 || ms === 15_000 ? ms / SPEED : ms, ...args),
  realSetTimeout
)

const POOL = 8
const sleep = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms))
const title = (n, i) => `Film ${n}.${i} 2026`

async function until(what, ms, ready) {
  const end = Date.now() + ms
  while (!ready()) {
    if (Date.now() > end) assert.fail(`not within ${ms} ms: ${what()}`)
    await sleep(20)
  }
}

// `count` channels, each with its own store, and one follower whose pool holds eight. A channel in
// the pool gets its connection `delay` ms after its topic is joined, and loses it when the topic is
// left, so a channel that is closed too early gets nothing.
async function setup(t, count, { offline = [], delay = () => 100, dropFirst = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-pool-'))
  const pubs = []
  for (let n = 0; n < count; n++) {
    const store = new Corestore(join(dir, `pub-${n}`))
    const bee = new Autobee(store, null, { apply: makeApply(() => b4a.toString(bee.key, 'hex')) })
    await bee.ready()
    const pub = { n, store, bee, online: !offline.includes(n), connections: 0 }
    pub.key = b4a.toString(bee.key, 'hex')
    pub.publish = (i) =>
      bee.append(
        b4a.from(
          JSON.stringify({
            type: 'announce',
            id: `imdb:tt${1_000_000 + n * 1000 + i}`,
            title: title(n, i),
            size: 1000,
            sha256: b4a.toString(b4a.alloc(32, n + 1), 'hex'),
            blobs: b4a.toString(b4a.alloc(32, n + 101), 'hex'),
            blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 1000 },
            at: 1_767_000_000_000 + i
          })
        )
      )
    await bee.append(b4a.from(JSON.stringify({ type: 'init' })))
    await pub.publish(0)
    pubs.push(pub)
  }

  const store = new Corestore(join(dir, 'viewer'))
  await store.ready()
  const joined = new Map()
  const peerConns = new Set()
  let joins = 0
  const connect = (pub, hold) => {
    hold.timer = realSetTimeout(() => {
      if (!pub.online) return connect(pub, hold)
      const a = store.replicate(true)
      const b = pub.store.replicate(false)
      a.on('error', () => {})
      b.on('error', () => {})
      a.pipe(b).pipe(a)
      hold.streams = [a, b]
      peerConns.add(a)
      if (pub.connections++ === 0 && dropFirst.includes(pub.n)) {
        drop(hold)
        connect(pub, hold)
      }
    }, delay(pub.n))
  }
  const drop = (hold) => {
    clearTimeout(hold.timer)
    for (const stream of hold.streams || []) {
      peerConns.delete(stream)
      stream.destroy()
    }
    hold.streams = null
  }
  const state = { updates: 0, told: new Set(), joins: () => joins }
  let sources = null
  let epoch = 1
  const titles = () =>
    [...(sources?.extraSources.values() || [])].flatMap((s) => s.entries.map((e) => e.entry.title))
  const ctx = {
    opts: {
      storage: dir,
      worklet: true,
      maxActiveSources: POOL,
      sources: pubs.map(({ key }) => ({ key, kind: 'channel' }))
    },
    life: { closing: false, suspended: false },
    undo: [],
    identity: {
      isVaultConfigured: () => false,
      isVaultLocked: () => false,
      onVaultLock: () => () => {},
      onVaultUnlock: () => () => {}
    },
    channel: {
      primaryKey: 'a'.repeat(64),
      primaryCache: { entries: [], byId: new Map(), discovered: [] },
      markHasEntries: () => {},
      mirrorLanding: () => {},
      bumpView: () => epoch++,
      viewEpoch: () => epoch,
      releaseLanding: async () => {}
    },
    storage: { store },
    replication: {
      registerKey: () => {},
      scopeStore: (ns) => ns,
      wakeupFor: () => null,
      destroyWakeup: () => {},
      registerTopic: () => {},
      unregisterTopic: () => {},
      getWakeupSessions: () => []
    },
    net: {
      peerConns,
      swarm: { flush: async () => {} },
      joinOverlayTopic: (id) => {
        joins++
        const hold = {}
        joined.set(id, hold)
        connect(
          pubs.find((p) => id === `channel:${p.key}`),
          hold
        )
      },
      leaveOverlayTopic: async (id) => {
        if (joined.has(id)) drop(joined.get(id))
        joined.delete(id)
      },
      refreshOverlayTopic: () => {},
      syncDiscovery: () => {}
    },
    // As in the node: an update also moves the epoch. `told` is what an app that reads the library at
    // each update has seen.
    update: () => {
      epoch++
      state.updates++
      state.told = new Set(titles())
    }
  }
  sources = await createSources(ctx)
  t.after(async () => {
    ctx.life.closing = true
    for (const hold of joined.values()) drop(hold)
    await sources.close()
    await store.close()
    for (const pub of pubs) {
      await pub.bee.close()
      await pub.store.close()
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const missing = () => pubs.filter((p) => !state.told.has(title(p.n, 0))).map((p) => p.n)
  return { ctx, pubs, sources, state, missing }
}

// Side by side: they wait on timers for most of their time.
describe('the pool of open channels', { concurrency: true }, () => {
  test('every online channel loads when more are followed than the pool holds', async (t) => {
    const { state, missing, sources } = await setup(t, 14, { delay: () => 250, dropFirst: [2, 11] })
    await until(
      () => `channels ${missing()} have no titles in the app`,
      8_000,
      () => missing().length === 0
    )
    assert.ok(sources.activeSources.size <= POOL)
    assert.ok(state.updates > 0)
  })

  test('an unreachable channel causes no steady updates, and its late owner is still found', async (t) => {
    const { pubs, state, missing } = await setup(t, 12, { offline: [3] })
    await until(
      () => `channels ${missing()} have no titles in the app`,
      8_000,
      () => missing().every((n) => n === 3)
    )
    // Long enough for its quick tries to run out.
    await sleep(3 * ROUND)

    const before = { updates: state.updates, joins: state.joins() }
    await sleep(3 * ROUND)
    assert.equal(state.updates - before.updates, 0, 'updates were sent with nothing new to show')
    const opened = state.joins() - before.joins
    assert.ok(opened > 0, 'sleeping channels are no longer visited')
    assert.ok(
      opened <= 8,
      `${opened} channels were opened in three rounds: two a round is the pace`
    )

    pubs[3].online = true
    await until(
      () => 'the channel whose owner came online late',
      5 * ROUND,
      () => missing().length === 0
    )
  })

  test('a new title in any followed channel, open or asleep, still reaches the app', async (t) => {
    const { pubs, state, missing } = await setup(t, 12)
    await until(
      () => `channels ${missing()} have no titles in the app`,
      8_000,
      () => missing().length === 0
    )
    await sleep(ROUND)
    for (const pub of pubs) await pub.publish(1)
    await until(
      () => `new titles of ${pubs.filter((p) => !state.told.has(title(p.n, 1))).map((p) => p.n)}`,
      8 * ROUND,
      () => pubs.every((p) => state.told.has(title(p.n, 1)))
    )
  })

  test('a channel slower than its quick tries loads in the normal round', async (t) => {
    // Twelve channels nobody reaches keep every place contested while the slow one waits for its peer.
    const offline = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    const { missing } = await setup(t, 13, { offline, delay: (n) => (n === 12 ? 1_000 : 100) })
    await until(
      () => 'the slow channel',
      20 * ROUND,
      () => !missing().includes(12)
    )
  })

  test('tries made without a network do not slow the first syncs once it is back', async (t) => {
    const offline = Array.from({ length: 16 }, (_, n) => n)
    const { pubs, missing } = await setup(t, 16, { offline })
    await sleep(6 * ROUND)
    for (const pub of pubs) pub.online = true
    await until(
      () => `channels ${missing()} have no titles in the app`,
      3 * ROUND,
      () => missing().length === 0
    )
  })
})
