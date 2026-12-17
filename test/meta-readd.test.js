import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Corestore from 'corestore'
import { createMeta } from '../src/node/meta.js'

// An add of a metadata channel sent while its removal still closes waits for that close. Side by
// side, the add opened the channel and made its wakeup, and the close then destroyed the wakeup of
// the scope: the channel subscribed again had no wakeup until a restart.
test('a metadata channel added again waits for its removal to close', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-meta-readd-'))
  const store = new Corestore(join(dir, 'corestore'))
  await store.ready()
  const wakeups = new Set()
  let requests = 0
  let leaveEntered
  const leaving = new Promise((resolve) => {
    leaveEntered = resolve
  })
  let releaseLeave
  const leaveHeld = new Promise((resolve) => {
    releaseLeave = resolve
  })
  let holdLeave = false
  const ctx = {
    opts: { storage: dir, worklet: false },
    life: { closing: false, suspended: false },
    undo: [],
    identity: { idVault: null },
    storage: { store },
    replication: {
      registerKey: () => {},
      scopeStore: (ns) => ns,
      wakeupFor: (scope) => {
        requests++
        wakeups.add(scope)
        return null
      },
      destroyWakeup: (scope) => {
        wakeups.delete(scope)
      },
      renameScope: (from, to) => {
        if (wakeups.delete(from)) wakeups.add(to)
      },
      registerTopic: () => {},
      unregisterTopic: () => {},
      isSearchOnlyConn: () => false
    },
    net: {
      connListeners: new Set(),
      peerConns: new Map(),
      joinOverlayTopic: () => {},
      leaveOverlayTopic: async () => {
        if (!holdLeave) return
        leaveEntered()
        await leaveHeld
      },
      syncDiscovery: () => {}
    },
    update: () => {}
  }
  const meta = await createMeta(ctx)
  t.after(async () => {
    ctx.life.closing = true
    for (const undo of ctx.undo.reverse()) await undo()
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const channel = await meta.createChannel()
  const scope = `meta:${channel.key}`
  assert.ok(wakeups.has(scope), 'the channel has its wakeup')

  holdLeave = true
  const removing = meta.removeSource(channel.key)
  await leaving
  holdLeave = false
  const adding = meta.addSource(channel.uri)
  // Opening obtains the wakeup synchronously, before the first await.
  const openedEarly = requests > 1
  releaseLeave()
  assert.equal(openedEarly, false, 'reopened the wakeup before its destruction')
  assert.deepEqual(await removing, { removed: true })
  await adding
  assert.ok(wakeups.has(scope), 'the removal destroyed the wakeup of the channel added again')
  assert.ok(
    meta.listSources().some((src) => src.key === channel.key),
    'the channel is subscribed again'
  )
})
