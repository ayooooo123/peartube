import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import SecretStream from '@hyperswarm/secret-stream'
import { createCastController, createReceiver } from '../src/cast.js'

async function setup(t) {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-pending-stop-'))
  t.after(() => rmSync(storage, { recursive: true, force: true }))
  const loaded = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const commands = []
  let serve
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
      const sender = new SecretStream(true)
      const receiver = new SecretStream(false)
      sender.rawStream.pipe(receiver.rawStream).pipe(sender.rawStream)
      sender.on('error', () => {})
      receiver.on('error', () => {})
      t.after(() => {
        sender.destroy()
        receiver.destroy()
      })
      serve(receiver)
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
      if (cmd.action === 'load' && commands.length === 1) {
        loaded.resolve()
        await reply.promise
      }
    }
  })
  writeFileSync(
    join(storage, 'cast-receivers.json'),
    JSON.stringify([{ id: 'tv', publicKey: tv.publicKey, token: 't' }])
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
  return { cast, tv, first, reply, play, commands }
}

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

test('detaching during Load leaves playback on the TV', async (t) => {
  const { cast, tv, first, reply, commands } = await setup(t)
  await cast.castStop({ stopPlayback: false })
  reply.resolve()
  await first
  assert.deepEqual(commands, ['load'])
  assert.equal(tv.state().playing, true)
  assert.equal(cast.status().session, null)
})
