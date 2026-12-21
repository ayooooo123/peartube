import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import SecretStream from '@hyperswarm/secret-stream'
import Protomux from 'protomux'
import { createCastController, createReceiver } from '../src/cast.js'

// `reuse` dials as the node does: an open connection to the TV is the one a dial returns. `onStop` runs before the TV
// answers a Stop.
async function setup(t, { batchClose = false, beforeDial, reuse = false, onStop } = {}) {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-pending-stop-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const loaded = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const commands = []
  let serve
  let dials = 0
  let firstChannel
  let live = null
  const node = {
    peerKey: 'ab'.repeat(32),
    joinLanTopic() {},
    lanEndpoint: () => null,
    status: () => ({ peers: 0, lanPeers: 1 }),
    isLanConnection: () => true,
    peerConnections: () => [],
    onConnection(fn) {
      serve = fn
      return () => {
        serve = null
      }
    },
    async connectPeer() {
      const n = ++dials
      if (beforeDial) await beforeDial(n)
      if (reuse && live && !live.destroyed) return live
      const sender = new SecretStream(true)
      live = sender
      const receiver = new SecretStream(false)
      sender.rawStream.pipe(receiver.rawStream).pipe(sender.rawStream)
      sender.on('error', () => {})
      receiver.on('error', () => {})
      t.after(() => {
        sender.destroy()
        receiver.destroy()
      })
      serve(receiver)
      if (n === 1) firstChannel = () => [...Protomux.from(receiver)][0]
      return sender
    }
  }
  const tv = await createReceiver({
    storage: join(storage, 'tv'),
    node,
    port: 0,
    openAuth: true,
    async onCommand(cmd) {
      commands.push(cmd.action)
      if (cmd.action === 'stop') await onStop?.()
      if (cmd.action === 'load' && commands.length === 1) {
        loaded.resolve()
        await reply.promise
        if (batchClose) {
          const channel = firstChannel()
          channel.cork()
          setImmediate(() => {
            channel.close()
            channel.uncork()
          })
        }
      }
    }
  })
  writeFileSync(
    join(storage, 'cast-receivers.json'),
    JSON.stringify([
      { id: 'tv', publicKey: tv.publicKey, token: 't' },
      { id: 'second', publicKey: 'bb'.repeat(32), token: 't' }
    ])
  )
  const cast = createCastController({ storage, getNode: () => node })
  t.after(async () => {
    reply.resolve()
    await cast.close()
    await tv.close()
  })
  const play = (title) =>
    cast.castPlay({ receiverId: 'tv', title, streamUrl: `https://media.example/${title}` })
  const first = Promise.allSettled([play('A')])
  await Promise.race([loaded.promise, first])
  assert.equal(tv.state().playing, true)
  return { cast, tv, first, reply, play, commands, disconnect: () => firstChannel().close() }
}

test('Stop during a replacement dial stops the acknowledged film', async (t) => {
  const dial = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { cast, tv, first, reply, play, commands } = await setup(t, {
    async beforeDial(n) {
      if (n !== 2) return
      dial.resolve()
      await resume.promise
    }
  })
  reply.resolve()
  assert.equal((await first)[0].status, 'fulfilled')
  const next = Promise.allSettled([play('B')])
  await dial.promise
  const stop = cast.castStop()
  resume.resolve()
  await stop
  assert.equal((await next)[0].status, 'rejected')
  assert.equal(tv.state().playing, false)
  assert.deepEqual(commands, ['load', 'stop'])
})

test('a refused Load is not a Stop target while a second TV connects', async (t) => {
  const dial = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { cast, first, reply, commands } = await setup(t, {
    async beforeDial(n) {
      if (n !== 2) return
      dial.resolve()
      await resume.promise
    }
  })
  reply.reject(new Error('TV refused Load'))
  const [failed] = await first
  assert.match(failed.reason.message, /TV refused Load/)
  const next = Promise.allSettled([
    cast.castPlay({ receiverId: 'second', streamUrl: 'https://media.example/B' })
  ])
  await dial.promise
  await cast.castStop()
  resume.resolve()
  assert.equal((await next)[0].status, 'rejected')
  assert.deepEqual(commands, ['load'])
})

test('Stop reaches the playing TV during reconnect after an acknowledged Load', async (t) => {
  const dial = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { cast, tv, first, reply, commands, disconnect } = await setup(t, {
    async beforeDial(n) {
      if (n !== 2) return
      dial.resolve()
      await resume.promise
    }
  })
  reply.resolve()
  assert.equal((await first)[0].status, 'fulfilled')
  disconnect()
  await dial.promise
  const stopping = cast.castStop()
  resume.resolve()
  await stopping
  assert.equal(tv.state().playing, false)
  assert.deepEqual(commands, ['load', 'stop'])
})

for (const method of ['castStop', 'castControl']) {
  test(`${method} stops a TV before its Load reply and leaves the next film alone`, async (t) => {
    const { cast, tv, first, reply, play, commands } = await setup(t)
    const [stop] = await Promise.allSettled([cast[method]({ action: 'stop' })])
    assert.equal(tv.state().playing, false)
    assert.equal(stop.status, 'fulfilled')
    await play('B')
    reply.resolve()
    const [old] = await first
    assert.equal(old.status, 'rejected')
    assert.deepEqual(commands, ['load', 'stop', 'load'])
    assert.equal(tv.state().entry.title, 'B')
    assert.equal(tv.state().playing, true)
    assert.equal(cast.status().session.receiverId, 'tv')
  })
}

for (const order of ['stop first', 'reply first', 'replacement', 'failed replacement']) {
  test(`another Play on the same TV while A awaits Load: ${order}`, async (t) => {
    const dial = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const { cast, tv, first, reply, play, commands } = await setup(t, {
      async beforeDial(n) {
        if (n !== 2) return
        dial.resolve()
        if (order === 'failed replacement') throw new Error('B failed to connect')
        await resume.promise
      }
    })
    const next = Promise.allSettled([play('B')])
    if (order === 'stop first') {
      await cast.castStop()
      reply.resolve()
    } else {
      reply.resolve()
      await dial.promise
      if (order === 'failed replacement') await next
      if (order === 'reply first') {
        const stop = cast.castStop()
        resume.resolve()
        await stop
      } else if (order === 'failed replacement') await cast.castStop()
    }
    resume.resolve()
    await first
    const [b] = await next
    if (order === 'replacement') {
      assert.equal(b.status, 'fulfilled')
      assert.equal(tv.state().entry.title, 'B')
      assert.equal(tv.state().playing, true)
      assert.deepEqual(commands, ['load', 'load'])
    } else {
      assert.equal(tv.state().playing, false)
      assert.equal(b.status, 'rejected')
      assert.deepEqual(commands, ['load', 'stop'])
    }
  })
}

for (const outcome of ['stop', 'unreachable', 'new play']) {
  test(`Stop while a batched Load close reconnects: ${outcome}`, async (t) => {
    const dial = Promise.withResolvers()
    const resume = Promise.withResolvers()
    let dials = 0
    const { cast, tv, first, reply, play, commands } = await setup(t, {
      batchClose: true,
      async beforeDial(n) {
        dials++
        if (n === 1) return
        dial.resolve()
        await resume.promise
        if (outcome === 'unreachable') throw new Error('The peer did not connect')
      }
    })
    reply.resolve()
    await Promise.race([dial.promise, first])
    assert.equal(dials, 2)
    const stop = cast.castStop()
    const replacement = outcome === 'new play' ? play('B') : null
    resume.resolve()
    await stop
    await first
    if (replacement) {
      await replacement
      assert.equal(tv.state().entry.title, 'B')
      assert.equal(tv.state().playing, true)
      assert.equal(commands.at(-1), 'load')
    } else if (outcome === 'stop') {
      assert.equal(tv.state().playing, false)
      assert.deepEqual(commands, ['load', 'stop'])
    } else {
      assert.equal(cast.status().session, null)
      assert.ok(dials <= 3)
      assert.deepEqual(commands, ['load'])
    }
  })
}

test('Stop reaches the TV on the reconnect in flight when no later dial connects', async (t) => {
  const dial = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { cast, tv, first, reply, commands } = await setup(t, {
    batchClose: true,
    async beforeDial(n) {
      if (n === 1) return
      if (n > 2) throw new Error('The peer did not connect')
      dial.resolve()
      await resume.promise
    }
  })
  reply.resolve()
  await Promise.race([dial.promise, first])
  const stop = Promise.allSettled([cast.castControl({ action: 'stop' })])
  resume.resolve()
  const [result] = await stop
  await first
  assert.equal(tv.state().playing, false)
  assert.equal(result.status, 'fulfilled', result.reason?.message)
  assert.deepEqual(commands, ['load', 'stop'])
})

// Fails by assertion, not by the test's timeout, when `promise` stalls.
async function within(promise, what) {
  const stalled = Symbol('stalled')
  const value = await Promise.race([promise, delay(5000, stalled, { ref: false })])
  assert.notEqual(value, stalled, `${what} stalled`)
  return value
}

test('a Play sent while a Stop-only dial waits on the TV plays once that Stop ends', async (t) => {
  const stopping = Promise.withResolvers()
  const held = Promise.withResolvers()
  const { cast, tv, first, reply, play, commands } = await setup(t, {
    batchClose: true,
    reuse: true,
    async beforeDial(n) {
      if (n === 2) throw new Error('The peer did not connect')
    },
    async onStop() {
      stopping.resolve()
      await held.promise
    }
  })
  reply.resolve()
  await within(first, 'the first Play')
  const stop = cast.castStop()
  await within(stopping.promise, 'the Stop-only dial')
  const next = Promise.allSettled([play('B')])
  held.resolve()
  await within(stop, 'Stop')
  const [b] = await within(next, 'the Play')
  assert.equal(b.status, 'fulfilled', b.reason?.message)
  assert.deepEqual(commands, ['load', 'stop', 'load'])
  assert.equal(tv.state().entry.title, 'B')
  assert.equal(tv.state().playing, true)
})

test('a stalled reconnect bounds Stop and cannot deliver it after the deadline', async (t) => {
  const dial = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const { cast, first, reply, commands } = await setup(t, {
    batchClose: true,
    async beforeDial(n) {
      if (n === 1) return
      dial.resolve()
      await resume.promise
    }
  })
  reply.resolve()
  await Promise.race([dial.promise, first])
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const stop = Promise.allSettled([cast.castControl({ action: 'stop' })])
  t.mock.timers.tick(10_000)
  const [result] = await stop
  t.mock.timers.reset()
  resume.resolve()
  await first
  assert.match(result.reason?.message ?? '', /timed out/)
  assert.equal(cast.status().session, null)
  assert.deepEqual(commands, ['load'])
})

test('detaching during Load leaves playback on the TV', async (t) => {
  const { cast, tv, first, reply, commands } = await setup(t)
  await cast.castStop({ stopPlayback: false })
  reply.resolve()
  await first
  assert.deepEqual(commands, ['load'])
  assert.equal(tv.state().playing, true)
  assert.equal(cast.status().session, null)
})
