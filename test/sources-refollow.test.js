import test, { after, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Autobee from 'autobee'
import b4a from 'b4a'
import Corestore from 'corestore'
import hypercoreCrypto from 'hypercore-crypto'
import { makeApply } from '../src/apply.js'
import { createSources } from '../src/node/sources.js'
import { runSourceRotationPass } from '../src/node/sources-view.js'

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-refollow-'))
  const store = new Corestore(join(dir, 'corestore'))
  await store.ready()
  const key = hypercoreCrypto.keyPair().publicKey.toString('hex')
  const topic = `channel:${key}`
  // As `network-topics.js` does: a join of a held id does nothing, and a leave deletes it.
  const topics = new Set()
  let purgeEntered
  const purging = new Promise((resolve) => {
    purgeEntered = resolve
  })
  let releasePurge
  const purgeHeld = new Promise((resolve) => {
    releasePurge = resolve
  })
  // An access link's epoch key save says it started, then waits, as it waits for the identity
  // another call holds.
  let saveEntered
  const saving = new Promise((resolve) => {
    saveEntered = resolve
  })
  let releaseSave
  const saveHeld = new Promise((resolve) => {
    releaseSave = resolve
  })
  const ctx = {
    opts: { storage: dir, worklet: false, maxActiveSources: 2, sources: [] },
    life: { closing: false, suspended: false },
    undo: [],
    identity: {
      isVaultConfigured: () => false,
      isVaultLocked: () => false,
      onVaultLock: () => () => {},
      onVaultUnlock: () => () => {},
      addAccessKey: async () => {
        saveEntered()
        await saveHeld
      }
    },
    channel: {
      primaryKey: 'a'.repeat(64),
      primaryCache: { entries: [], byId: new Map(), discovered: [] },
      markHasEntries: () => {},
      bumpView: () => {},
      viewEpoch: () => 1,
      releaseLanding: async (k, { purge = false } = {}) => {
        if (purge && k === key) {
          purgeEntered()
          await purgeHeld
        }
      }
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
      swarm: { flush: async () => {} },
      joinOverlayTopic: (id) => {
        topics.add(id)
      },
      leaveOverlayTopic: async (id) => {
        topics.delete(id)
      },
      refreshOverlayTopic: () => {},
      syncDiscovery: () => {}
    },
    update: () => {}
  }
  const sources = await createSources(ctx)
  t.after(async () => {
    ctx.life.closing = true
    await sources.close()
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await sources.addSource({ key, kind: 'channel' })
  assert.ok(topics.has(topic))
  return { ctx, sources, key, topic, topics, purging, releasePurge, saving, releaseSave }
}

// A follow sent while an unfollow of the same channel cleans up waits for that cleanup. Side by
// side, the follow made a new record and joined the topic, and the unfollow's last
// `leaveOverlayTopic` then left it: the channel looked awake with no subscription.
test('a refollow waits for the unfollow of the same channel to leave its topic', async (t) => {
  const { sources, key, topic, topics, purging, releasePurge } = await setup(t)
  const removing = sources.removeSource(key)
  await purging
  const following = sources.addSource({ key, kind: 'channel' })
  // A follow that does not wait wakes the channel and joins its topic here.
  await new Promise((resolve) => setTimeout(resolve, 300))
  releasePurge()
  assert.deepEqual(await removing, { removed: true })
  await following
  assert.ok(topics.has(topic), 'the unfollow left the topic of the channel followed again')
})

// Unfollow, follow, and unfollow again while the first unfollow still cleans up. The second
// unfollow found no record (the follow waited for the cleanup), answered `removed: false`, and the
// follow then subscribed the channel the user unfollowed last.
test('an unfollow sent after a waiting refollow runs after it', async (t) => {
  const { sources, key, topic, topics, purging, releasePurge } = await setup(t)
  const removing = sources.removeSource(key)
  await purging
  const following = sources.addSource({ key, kind: 'channel' })
  let answered = false
  const unfollowingAgain = sources.removeSource(key).then((res) => {
    answered = true
    return res
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  const answeredEarly = answered
  releasePurge()
  assert.equal(
    answeredEarly,
    false,
    'the second unfollow answered before the follow sent ahead of it'
  )
  assert.deepEqual(await removing, { removed: true })
  await following
  assert.deepEqual(await unfollowingAgain, { removed: true })
  assert.equal(topics.has(topic), false, 'the channel unfollowed last is still followed')
  assert.equal(sources.extraSources.has(key), false, 'the channel unfollowed last is still listed')
})

// An unfollow sent after an access link of the same channel runs after it, though the link first
// waits for the identity to save its epoch key. With its place taken after that wait, the unfollow
// ended first, finding nothing, and the link then followed the channel the user unfollowed last.
test('an unfollow sent after an access link runs after it', async (t) => {
  const { sources, topics, saving, releaseSave } = await setup(t)
  const key = hypercoreCrypto.keyPair().publicKey.toString('hex')
  const following = sources.addSource(`peartube://access/${key}:1:${'cd'.repeat(32)}`)
  await saving
  let answered = false
  const unfollowing = sources.removeSource(key).then((res) => {
    answered = true
    return res
  })
  await new Promise((resolve) => setTimeout(resolve, 100))
  const answeredEarly = answered
  releaseSave()
  assert.equal(
    answeredEarly,
    false,
    'the unfollow answered before the access link sent ahead of it'
  )
  assert.equal((await following).key, key)
  assert.deepEqual(await unfollowing, { removed: true })
  assert.equal(topics.has(`channel:${key}`), false, 'the channel unfollowed last is still followed')
  assert.equal(sources.extraSources.has(key), false, 'the channel unfollowed last is still listed')
})

// In the pool tests the two rounds run ten times faster: 150 ms while a channel is in its first sync,
// and 1.5 s after that. Every other timer keeps its length.
const SPEED = 10
const ROUND = 15_000 / SPEED
const realSetTimeout = globalThis.setTimeout
const fastRounds = Object.assign(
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
async function setupPool(
  t,
  count,
  { offline = [], delay = () => 100, dropFirst = [], pool = POOL } = {}
) {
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
      maxActiveSources: pool,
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

// The round alone, on a clock of one second a pass. A pool of eight closes the channel open longest.
function setupRounds(t, { loaded, dead, tries }) {
  let now = 1_767_000_000_000
  t.mock.method(Date, 'now', () => now)
  const channel = (hydrated) => (_, n) => ({
    key: `${hydrated ? 'loaded' : 'dead'}-${n}`,
    hydrated,
    bee: null,
    tries: hydrated ? 0 : tries,
    syncedAt: hydrated ? now - 1000 + n : 0,
    lookedAt: 0,
    settled: false,
    turns: []
  })
  const all = [
    ...Array.from({ length: dead }, channel(false)),
    ...Array.from({ length: loaded }, channel(true))
  ]
  const extraSources = new Map(all.map((s) => [s.key, s]))
  const open = []
  let round = 0
  const pass = async () => {
    now += 1000
    round++
    await runSourceRotationPass({
      ctx: { life: { closing: false } },
      extraSources,
      activeSourceCap: POOL,
      round,
      syncLimiter: null,
      refreshSourceCache: async () => {},
      wakeSource: async (key) => {
        const s = extraSources.get(key)
        if (open.length === POOL) open.shift().bee = null
        open.push(s)
        s.bee = {}
        s.turns.push(round)
        return s.bee
      }
    })
  }
  // The longest any of `list` went without a turn, the time before the first and after the last included.
  const longestWait = (list) =>
    Math.max(
      ...list.map((s) => {
        const at = [0, ...s.turns, round]
        return Math.max(...at.slice(1).map((r, i) => r - at[i]))
      })
    )
  return { all, pass, longestWait }
}

test('with more unreachable channels than places, each of them and each loaded one gets its turn', async (t) => {
  const { all, pass, longestWait } = setupRounds(t, { loaded: 60, dead: 10, tries: 8 })
  for (let i = 0; i < 200; i++) await pass()
  const late = longestWait(all.filter((s) => !s.hydrated))
  assert.ok(late <= 11, `a channel whose owner may be back waited ${late} rounds`)
  const asleep = longestWait(all.filter((s) => s.hydrated))
  assert.ok(asleep <= 70, `a loaded channel slept for ${asleep} rounds`)
})

test('loaded channels get turns while many others are in their first sync', async (t) => {
  const { all, pass, longestWait } = setupRounds(t, { loaded: 3, dead: 300, tries: 0 })
  for (let i = 0; i < 60; i++) await pass()
  const asleep = longestWait(all.filter((s) => s.hydrated))
  assert.ok(asleep <= 40, `a loaded channel slept for ${asleep} rounds`)
})

test('a refresh of an earlier opening does not end the turn of the next one', async () => {
  let release
  const held = new Promise((resolve) => {
    release = resolve
  })
  const s = {
    key: 'a',
    hydrated: true,
    bee: { update: () => held },
    tries: 0,
    syncedAt: 1,
    lookedAt: 1,
    settled: false
  }
  const pass = runSourceRotationPass({
    ctx: { life: { closing: false } },
    extraSources: new Map([[s.key, s]]),
    activeSourceCap: POOL,
    syncLimiter: null,
    refreshSourceCache: (src) => src.bee.update(),
    wakeSource: async () => null
  })
  await sleep(20)
  s.bee = { update: async () => {} }
  release()
  await pass
  assert.equal(s.settled, false, 'the new opening lost its turn')
  assert.equal(s.lookedAt, 1)
})

// The scheduler of the rounds on a test clock. None of the `dead` channels can be opened, so a try
// costs nothing. `pass` runs the next round and tells how long the scheduler waited for it.
async function setupClock(t, dead) {
  let now = 1_767_000_000_000
  let next = null
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms !== 1_500 && ms !== 15_000) return realSetTimeout(fn, ms, ...args)
    next = { fn, ms }
    return {}
  })
  const { ctx, sources, key, releasePurge } = await setup(t)
  releasePurge()
  await sources.removeSource(key)
  ctx.storage.store.namespace = () => {
    throw new Error('this channel cannot be opened')
  }
  const follow = async () => {
    const id = hypercoreCrypto.keyPair().publicKey.toString('hex')
    await sources.addSource({ key: id, kind: 'channel' }, { wake: false })
    return sources.extraSources.get(id)
  }
  for (let n = 0; n < dead; n++) await follow()
  const pass = async (peers) => {
    ctx.net.peerConns = { size: peers }
    const { fn, ms } = next
    now += ms
    await fn()
    return ms
  }
  // Runs rounds until the scheduler waits `ms` for the next one, and tells how much time went by.
  const passUntil = async (ms, peers) => {
    let waited = 0
    while (next.ms !== ms) {
      waited += await pass(peers)
      assert.ok(waited < 3_600_000, `no round of ${ms} ms within an hour`)
    }
    return waited
  }
  await pass(1)
  return { sources, follow, pass, passUntil }
}

test('a connection that comes and goes leaves five quiet minutes after every run of short rounds', async (t) => {
  const { pass } = await setupClock(t, 100)
  const quiet = []
  let rounds = 0
  for (let i = 0; i < 2_600; i++) {
    if ((await pass(i % 2)) === 15_000) rounds++
    else if (rounds > 0) {
      quiet.push(rounds)
      rounds = 0
    }
  }
  // The first new tries come at once: the ones before may all have been made without a network.
  assert.ok(quiet.length >= 4, `the short rounds stopped ${quiet.length} times`)
  assert.ok(
    quiet.slice(1).every((n) => n >= 20),
    `quiet rounds: ${quiet}`
  )
})

test('a connection that returns during the five minutes gives new tries when they end', async (t) => {
  const { pass, passUntil } = await setupClock(t, 3)
  await passUntil(15_000, 1)
  await pass(0)
  assert.equal(await passUntil(1_500, 1), 15_000, 'the first new tries came late')

  await passUntil(15_000, 1)
  await pass(1)
  await pass(0)
  const waited = await passUntil(1_500, 1)
  assert.ok(waited >= 240_000 && waited <= 315_000, `new tries came after ${waited} ms`)

  await passUntil(15_000, 1)
  for (let i = 0; i < 60; i++) assert.equal(await pass(1), 15_000, 'new tries without a reconnect')
})

test('new follows during the five minutes do not put the new tries off', async (t) => {
  for (const lastFollow of [240_000, 290_000]) {
    await t.test(`the last one after ${lastFollow / 1000} s`, async (t) => {
      const { sources, follow, pass, passUntil } = await setupClock(t, 3)
      await passUntil(15_000, 1)
      await pass(0)
      await passUntil(1_500, 1)
      await passUntil(15_000, 1)
      await pass(0)
      const [first] = sources.extraSources.values()
      let waited = 15_000
      let followAt = lastFollow - 240_000
      let newest = null
      for (let tries = first.tries; first.tries >= tries;) {
        tries = first.tries
        if (waited >= followAt) {
          newest = await follow()
          followAt += 240_000
        }
        const newestTries = newest?.tries
        waited += await pass(1)
        assert.ok(waited <= 345_000, `no new tries after ${waited} ms`)
        if (first.tries < tries)
          assert.ok(newestTries >= 8, `new tries while the newest channel had made ${newestTries}`)
      }
      assert.ok(waited >= 285_000, `new tries after only ${waited} ms`)
    })
  }
})

test('a suspend between two rounds gives the channels new tries', async (t) => {
  const { sources, pass, passUntil } = await setupClock(t, 3)
  await passUntil(15_000, 1)
  await pass(1)
  sources.suspend()
  assert.equal(await passUntil(1_500, 1), 15_000)
})

// Side by side: they wait on timers for most of their time.
describe('the pool of open channels', { concurrency: true }, () => {
  before(() => {
    globalThis.setTimeout = fastRounds
  })
  after(() => {
    globalThis.setTimeout = realSetTimeout
  })

  test('every online channel loads when more are followed than the pool holds', async (t) => {
    const { state, missing, sources } = await setupPool(t, 14, {
      delay: () => 250,
      dropFirst: [2, 11]
    })
    await until(
      () => `channels ${missing()} have no titles in the app`,
      8_000,
      () => missing().length === 0
    )
    assert.ok(sources.activeSources.size <= POOL)
    assert.ok(state.updates > 0)
  })

  test('an unreachable channel causes no steady updates, and its late owner is still found', async (t) => {
    const { pubs, state, missing } = await setupPool(t, 12, { offline: [3] })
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
    const { pubs, state, missing } = await setupPool(t, 12)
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

  test('the channel the user opened last stays open while others wait for their first sync', async (t) => {
    const offline = Array.from({ length: 19 }, (_, n) => n + 1)
    const { pubs, sources, missing } = await setupPool(t, 20, { offline })
    const staysOpen = async (pub) => {
      const bee = await sources.wakeSource(pub.key, { touch: true })
      const end = Date.now() + 2 * ROUND
      while (Date.now() < end) {
        assert.ok(sources.extraSources.get(pub.key).bee === bee, `channel ${pub.n} was closed`)
        await sleep(20)
      }
    }
    await until(
      () => 'the online channel has no titles in the app',
      8_000,
      () => !missing().includes(0)
    )
    await staysOpen(pubs[0])
    await staysOpen(pubs[19])
  })

  test('two channels in use both stay open and keep getting new titles', async (t) => {
    const offline = [2, 3, 4, 5, 6, 7, 8, 9]
    const { pubs, sources, state, missing } = await setupPool(t, 10, { offline })
    await until(
      () => `channels ${missing()} have no titles in the app`,
      8_000,
      () => missing().every((n) => n > 1)
    )
    const inUse = []
    for (const { key } of pubs.slice(0, 2)) inUse.push(await sources.wakeSource(key))
    const joins = state.joins()
    await until(
      () => 'a round that opens other channels',
      8_000,
      () => state.joins() >= joins + 2
    )
    await pubs[0].publish(1)
    const end = Date.now() + 2 * ROUND
    while (Date.now() < end) {
      for (const [n, bee] of inUse.entries())
        assert.ok(sources.extraSources.get(pubs[n].key).bee === bee, `channel ${n} was closed`)
      await sleep(20)
    }
    await until(
      () => 'the new title of the channel opened first',
      8_000,
      () => state.told.has(title(0, 1))
    )
  })

  // Channels 0 and 1 are in use, 0 first, and the only ones with an owner online.
  async function setupInUse(t) {
    const pool = await setupPool(t, 10, { offline: [2, 3, 4, 5, 6, 7, 8, 9] })
    const { pubs, sources, missing } = pool
    await until(
      () => `channels ${missing()} have no titles in the app`,
      8_000,
      () => missing().every((n) => n > 1)
    )
    for (const { key } of pubs.slice(0, 2)) await sources.wakeSource(key)
    const staysOpen = async (list) => {
      const bees = list.map(({ key }) => sources.extraSources.get(key).bee)
      const end = Date.now() + 2 * ROUND
      while (Date.now() < end) {
        for (const [i, { n, key }] of list.entries())
          assert.ok(
            bees[i] && sources.extraSources.get(key).bee === bees[i],
            `channel ${n} was closed`
          )
        await sleep(20)
      }
    }
    return { ...pool, staysOpen }
  }

  test('following one of two channels in use again keeps the other one open', async (t) => {
    const { pubs, sources, staysOpen } = await setupInUse(t)
    await sources.removeSource(pubs[1].key)
    await sources.addSource({ key: pubs[1].key, kind: 'channel' })
    await staysOpen(pubs.slice(0, 2))
  })

  test('a channel unfollowed while it opens takes no place from the two in use', async (t) => {
    const { ctx, pubs, sources, staysOpen } = await setupInUse(t)
    const asleep = () =>
      pubs.find(({ key }) => {
        const { bee, opening, closing } = sources.extraSources.get(key)
        return !bee && !opening && !closing
      })
    await until(() => 'a sleeping channel', 8_000, asleep)
    const { key } = asleep()
    let removing = null
    const join = ctx.net.joinOverlayTopic
    ctx.net.joinOverlayTopic = (id, ...rest) => {
      join(id, ...rest)
      if (id === `channel:${key}`) removing ||= sources.removeSource(key)
    }
    // The second call waits for the opening of the first, and hears of it after the unfollow.
    await Promise.all([sources.wakeSource(key), sources.wakeSource(key)])
    assert.deepEqual(await removing, { removed: true })
    await staysOpen(pubs.slice(0, 2))
  })

  test('a channel in use that a round opens again keeps its place', async (t) => {
    const { ctx, pubs, sources } = await setupPool(t, 4, { pool: 2 })
    // No rounds of its own: the calls below open the channels as a round does.
    ctx.life.suspended = true
    const roundOpens = (n) => sources.wakeSource(pubs[n].key, { touch: false })
    const isOpen = (n) => Boolean(sources.extraSources.get(pubs[n].key).bee)
    await sources.wakeSource(pubs[0].key)
    await sources.wakeSource(pubs[1].key)
    await roundOpens(2)
    assert.equal(isOpen(0), false)
    await roundOpens(0)
    await sources.removeSource(pubs[1].key)
    await roundOpens(2)
    await roundOpens(3)
    assert.deepEqual([0, 2, 3].filter(isOpen), [0, 3])

    // Two others are in use now: channel 0 goes back in line with the ones no user opened.
    await sources.wakeSource(pubs[2].key)
    await sources.wakeSource(pubs[3].key)
    assert.equal(isOpen(0), false)
    await roundOpens(0)
    assert.equal(sources.extraSources.get(pubs[0].key).touchedAt, 0)
  })

  test('the channels opened at boot give up their places like any other', async (t) => {
    const { pubs, sources } = await setupPool(t, 4, { pool: 2, delay: () => 20 })
    const held = new Set(pubs.slice(0, 2))
    await until(
      () => `channels ${[...held].map((p) => p.n)} never closed`,
      20 * ROUND,
      () => {
        for (const pub of held) if (!sources.extraSources.get(pub.key).bee) held.delete(pub)
        return held.size === 0
      }
    )
  })

  for (const pool of [1, 2]) {
    test(`with room for ${pool}, channels in use do not keep the others out`, async (t) => {
      const { pubs, sources, missing } = await setupPool(t, 4, { pool, delay: () => 20 })
      for (const { key } of pubs.slice(0, 2)) await sources.wakeSource(key)
      await until(
        () => `channels ${missing()} have no titles in the app`,
        20 * ROUND,
        () => missing().length === 0
      )
    })
  }

  test('a channel slower than its quick tries loads in the normal round', async (t) => {
    // Twelve channels nobody reaches keep every place contested while the slow one waits for its peer.
    const offline = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]
    const { missing } = await setupPool(t, 13, { offline, delay: (n) => (n === 12 ? 1_000 : 100) })
    await until(
      () => 'the slow channel',
      20 * ROUND,
      () => !missing().includes(12)
    )
  })

  test('tries made without a network do not slow the first syncs once it is back', async (t) => {
    const offline = Array.from({ length: 16 }, (_, n) => n)
    const { pubs, missing } = await setupPool(t, 16, { offline })
    await sleep(6 * ROUND)
    for (const pub of pubs) pub.online = true
    await until(
      () => `channels ${missing()} have no titles in the app`,
      3 * ROUND,
      () => missing().length === 0
    )
  })
})
