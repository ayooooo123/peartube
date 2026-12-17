import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Corestore from 'corestore'
import hypercoreCrypto from 'hypercore-crypto'
import { createSources } from '../src/node/sources.js'

// A follow sent while an unfollow of the same channel cleans up waits for that cleanup. Side by
// side, the follow made a new record and joined the topic, and the unfollow's last
// `leaveOverlayTopic` then left it: the channel looked awake with no subscription.
test('a refollow waits for the unfollow of the same channel to leave its topic', async (t) => {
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
  const ctx = {
    opts: { storage: dir, worklet: false, maxActiveSources: 2, sources: [] },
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
