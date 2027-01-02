import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Corestore from 'corestore'
import hypercoreCrypto from 'hypercore-crypto'
import { createSources } from '../src/node/sources.js'

async function setup(t, { followed = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-refollow-'))
  const store = new Corestore(join(dir, 'corestore'))
  await store.ready()
  const key = hypercoreCrypto.keyPair().publicKey.toString('hex')
  const topic = `channel:${key}`
  // As `network-topics.js` does: a join of a held id does nothing, and a leave deletes it.
  const topics = new Set()
  const effects = { joins: 0, purges: 0 }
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
          effects.purges++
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
        if (id === topic) effects.joins++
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

  if (followed) {
    await sources.addSource({ key, kind: 'channel' })
    assert.ok(topics.has(topic))
  }
  return { sources, key, topic, topics, purging, releasePurge, saving, releaseSave, effects }
}

// Both worklet addSource/removeSource and HTTP /v1/sources use this queue.
test('double follow joins once and double unfollow purges once', async (t) => {
  const { sources, key, topics, topic, purging, releasePurge, effects } = await setup(t, {
    followed: false
  })
  const channel = { key, kind: 'channel' }
  const [first, second] = await Promise.all([
    sources.addSource(channel),
    sources.addSource(channel)
  ])
  assert.equal(first.key, key)
  assert.deepEqual(second, first)
  assert.deepEqual([...sources.extraSources.keys()], [key])
  assert.ok(topics.has(topic))
  assert.equal(effects.joins, 1)

  const removals = Promise.all([sources.removeSource(key), sources.removeSource(key)])
  await purging
  releasePurge()
  assert.deepEqual(await removals, [{ removed: true }, { removed: false }])
  assert.equal(effects.purges, 1)
  assert.equal(sources.extraSources.has(key), false)
  assert.equal(topics.has(topic), false)
})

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
