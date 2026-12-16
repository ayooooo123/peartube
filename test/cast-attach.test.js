import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'

// A sender paired with a TV by its link, so the cast runs over the HyperDHT connection alone.
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-attach-'))
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const tvNode = await createNode({ storage: join(dir, 'tv'), bootstrap: testnet.bootstrap })
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode,
    onCommand: async () => {}
  })
  const cast = createCastController({
    storage: join(dir, 'sender-cast'),
    getNode: () => sender,
    getLanHost: () => null
  })
  t.after(async () => {
    await cast.close()
    await tv.close()
    for (const node of [tvNode, sender]) await node.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  return { sender, cast, paired }
}

test('attaches asked at once while the TV has not answered share one session', async (t) => {
  const { cast, paired } = await setup(t)
  const asks = [1, 2, 3].map(() => cast.castAttach({ receiverId: paired.id }))
  const results = await Promise.allSettled(asks)
  for (const r of results) {
    assert.equal(r.status, 'fulfilled', r.reason?.message)
    assert.equal(r.value.session?.receiverId, paired.id)
  }
  assert.equal(
    cast.status().session?.receiverId,
    paired.id,
    'the sender holds a session with the TV'
  )
})

test('a cast asked while an attach is opening opens its own session', async (t) => {
  const { sender, cast, paired } = await setup(t)
  const film = await sender.publish(
    { id: 'imdb:tt0000003', title: 'Attach Then Cast' },
    Readable.from([randomBytes(1024 * 1024)])
  )
  const attach = cast.castAttach({ receiverId: paired.id })
  const played = await cast.castPlay({ receiverId: paired.id, key: film.key })
  assert.equal(played.session?.receiverId, paired.id)
  await attach.catch(() => {})
  assert.equal(cast.status().session?.state?.entry?.id, 'imdb:tt0000003')
})
