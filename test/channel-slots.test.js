import test from 'node:test'
import { logger } from '#logger'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import crypto from 'hypercore-crypto'
import sodium from 'sodium-universal'
import { channelSlots } from '../src/node/channel-slots.js'
import { createNetworkTopics } from '../src/node/network-topics.js'
import { createLifecycle } from '../src/node/lifecycle.js'
const key = (n) => Buffer.alloc(32, n)
const hex = (n) => key(n).toString('hex')
const id = (n) => `channel:${hex(n)}`
const topic = (n) => crypto.discoveryKey(key(n))
async function fixture(t, isPrivate = false) {
  const sessions = new Set(),
    lan = new Set(),
    scopes = new Set(),
    privateIds = new Set()
  const swarm = {
    join(topic, opts) {
      assert.ok(!isPrivate)
      const session = {
        topic,
        opts,
        refreshes: 0,
        async refresh() {
          this.refreshes++
        },
        async destroy() {
          sessions.delete(session)
        },
      }
      sessions.add(session)
      return session
    },
    async suspend() {
      assert.equal(sessions.size, 0)
    },
    async resume() {},
  }
  if (isPrivate) {
    swarm.joinSource = (id) => {
      privateIds.add(id)
      return {}
    }
    swarm.leaveSource = async (id) => {
      privateIds.delete(id)
    }
  }
  const ctx = {
    opts: {},
    life: {},
    undo: [],
    channel: { primaryKey: hex(1) },
    blobs: { blobSlots: [], ownedBlobs: new Map(), cachedBlobs: new Map() },
    replication: {
      registerTopic: (_, id) => scopes.add(id),
      unregisterTopic: (_, id) => scopes.delete(id),
      registerDiscoveryKey() {},
    },
    sources: {},
    storage: { store: { async suspend() {}, async resume() {} } },
    account: { async suspend() {}, async resume() {} },
    search: { suspend() {} },
    magnetIndex: { suspend() {} },
  }
  const net = await createNetworkTopics(ctx, {
    swarm,
    isPrivate,
    getLan: () => ({
      join: (t) => lan.add(t.toString('hex')),
      leave: (t) => lan.delete(t.toString('hex')),
    }),
  })
  ctx.net = { ...net.api, swarm }
  t.after(async () => {
    for (const undo of ctx.undo) await undo()
  })
  return {
    ...net.api,
    allow: net.allowLate,
    join: (n) => net.api.joinOverlayTopic(id(n), key(n), topic(n)),
    sessions,
    lan,
    scopes,
    privateIds,
    life: createLifecycle(ctx),
  }
}
test('capacity, duplicate IDs, pin churn, promotion, renewal and lifecycle', async (t) => {
  const f = await fixture(t)
  for (let n = 1; n <= 12; n++) {
    f.join(n)
    f.join(n)
  }
  assert.equal(f.sessions.size, 8)
  assert.equal(f.lan.size, 12)
  assert.equal(f.scopes.size, 12)
  assert.equal(f.allow(topic(12)), false)
  assert.ok(f.allow(topic(1)))
  f.refreshAllOverlayTopics()
  await tick()
  assert.equal(f.allow(topic(12)), false)
  f.refreshOverlayTopic(id(12), { minIntervalMs: 0 })
  await tick()
  assert.ok(f.allow(topic(12)))
  assert.ok(f.allow(topic(1)))
  const active = [...f.sessions].find((s) => s.topic.equals(topic(12)))
  f.refreshOverlayTopic(id(12), { minIntervalMs: 0 })
  assert.equal(active.refreshes, 1)
  await f.life.suspend()
  assert.equal(f.sessions.size, 0)
  assert.equal(f.allow(topic(1)), false)
  await f.life.resume()
  assert.equal(f.sessions.size, 8)
  assert.ok(f.allow(topic(1)))
  assert.ok(f.allow(topic(12)))
  await f.leaveOverlayTopic(id(1))
  await tick()
  assert.equal(f.sessions.size, 8)
  assert.ok(!f.scopes.has(id(1)))
  await f.channelSlots.close()
  assert.equal(f.sessions.size, 0)
  assert.equal(f.allow(topic(12)), false)
})
test('channel refresh reports failure without changing the synchronous throttle', async (t) => {
  const f = await fixture(t)
  const warn = t.mock.method(logger, 'warn', () => {})
  f.join(1)
  const [session] = f.sessions
  const failure = new Error('refresh rejected')
  session.refresh = async () => {
    throw failure
  }
  assert.equal(f.refreshOverlayTopic(id(1)), true)
  await tick()
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ['Overlay discovery refresh failed:', failure.message],
  ])
  assert.equal(f.refreshOverlayTopic(id(1)), false)
  await assert.rejects(f.discoveries.get(id(1)).refresh(), (err) => err === failure)
})
test('failed channel retirement reports the error and frees capacity', async (t) => {
  const warn = t.mock.method(logger, 'warn', () => {})
  const slots = channelSlots(
    {
      join(topic) {
        return {
          async destroy() {
            if (topic === 1) throw new Error('retirement rejected')
          },
        }
      },
    },
    1,
  )
  t.after(() => slots.close())
  const first = slots.hold('first', 1, false)
  slots.hold('next', 2, false)
  assert.equal(slots.allows('next'), false)
  await first.destroy()
  await tick()
  assert.equal(slots.allows('next'), true)
  assert.deepEqual(warn.mock.calls.map((call) => call.arguments), [
    ['Channel discovery retirement failed:', 'retirement rejected'],
  ])
})
test('release while retiring, duplicate key pins and bounded suspend', async () => {
  let finish
  const gate = new Promise((r) => {
    finish = r
  })
  const opened = []
  const slots = channelSlots(
    {
      join(k) {
        opened.push(k)
        return { destroy: () => gate, async refresh() {} }
      },
    },
    1,
    5,
  )
  const a = slots.hold('a', 1, true),
    b = slots.hold('a', 1, false),
    c = slots.hold('c', 3, false)
  await c.refresh()
  assert.deepEqual(opened, [1])
  await a.destroy()
  await a.destroy()
  await c.destroy()
  await b.destroy()
  slots.hold('d', 4, true)
  assert.deepEqual(opened, [1])
  assert.equal(slots.allows('d'), false)
  await slots.suspend()
  slots.resume()
  assert.deepEqual(opened, [1])
  finish()
  await tick()
  assert.deepEqual(opened, [1, 4])
  await slots.close()
})
test('private bypass, watch alias, LAN and synthetic media/key continuity', async (t) => {
  const p = await fixture(t, true)
  p.join(2)
  assert.equal(p.channelSlots, null)
  assert.ok(p.privateIds.has(id(2)))
  assert.equal(p.lan.size, 0)
  await p.leaveOverlayTopic(id(2))
  assert.equal(p.privateIds.size, 0)
  const f = await fixture(t)
  for (let i = 1; i <= 9; i++) f.join(i)
  assert.ok(!f.allow(topic(9)))
  f.joinEphemeralSource(hex(9))
  assert.ok(f.allow(topic(9)))
  await f.leaveEphemeralSource(hex(9))
  assert.ok(!f.allow(topic(9)))
  assert.ok(f.scopes.has(id(9)))
  assert.ok(f.lan.has(topic(9).toString('hex')))
  const media = Buffer.from('synthetic media')
  const mediaKey = key(44)
  const nonce = Buffer.alloc(sodium.crypto_secretbox_NONCEBYTES, 6)
  const box = Buffer.alloc(media.length + sodium.crypto_secretbox_MACBYTES)
  const keys = new Map([[topic(44).toString('hex'), key(23)]])
  sodium.crypto_secretbox_easy(box, media, nonce, key(23))
  f.lookupContent(mediaKey.toString('hex'))
  const lookup = [...f.sessions].find((s) => s.topic.equals(crypto.discoveryKey(mediaKey)))
  assert.deepEqual(lookup.opts, { server: false, client: true })
  await f.channelSlots.suspend()
  f.channelSlots.resume()
  assert.ok(f.sessions.has(lookup))
  assert.deepEqual(lookup.topic, topic(44))
  const output = Buffer.alloc(media.length)
  assert.equal(sodium.crypto_secretbox_open_easy(output, box, nonce, key(24)), false)
  const secret = keys.get(lookup.topic.toString('hex'))
  assert.ok(sodium.crypto_secretbox_open_easy(output, box, nonce, secret))
  assert.deepEqual(output, media)
  assert.ok(f.scopes.has(`watch:${hex(44)}`))
  f.leaveContent(hex(44))
  assert.ok(!f.sessions.has(lookup))
})
