import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { lanAddress } from '../src/lan.js'

// A sender paired with a TV by its link, so the cast runs over the HyperDHT connection alone.
async function setup(t, { onCommand = async () => {}, lanHost = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-attach-'))
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const cast = createCastController({
    storage: join(dir, 'sender-cast'),
    getNode: () => sender,
    getLanHost: () => lanHost
  })
  const tvs = []
  // Another TV on the same DHT, paired with the sender.
  async function addTv(name, handler) {
    const node = await createNode({ storage: join(dir, name), bootstrap: testnet.bootstrap })
    const tv = await createReceiver({
      storage: join(dir, `${name}-cast`),
      port: 0,
      lanHost: null,
      node,
      onCommand: handler
    })
    tvs.push({ tv, node })
    return cast.pairReceiver({ uri: tv.info().pairingUri })
  }
  t.after(async () => {
    await cast.close()
    for (const { tv } of tvs) await tv.close()
    for (const node of [...tvs.map((x) => x.node), sender]) await node.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  const paired = await addTv('tv', onCommand)
  return { sender, cast, paired, addTv }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
  const [, played] = await Promise.allSettled([
    cast.castAttach({ receiverId: paired.id }),
    cast.castPlay({ receiverId: paired.id, key: film.key })
  ])
  assert.equal(played.status, 'fulfilled', played.reason?.message)
  assert.equal(played.value.session?.receiverId, paired.id)
  assert.equal(cast.status().session?.state?.entry?.id, 'imdb:tt0000003')
})

test('a TV slow to answer a cast does not hold up an attach to another TV', async (t) => {
  const { cast, paired, addTv } = await setup(t)
  // This TV takes the cast's load and never finishes playing it, so the cast waits out its 20 s command timeout.
  const slow = await addTv('slow-tv', () => new Promise(() => {}))
  const stuck = cast.castPlay({
    receiverId: slow.id,
    streamUrl: 'https://media.invalid/film.mkv',
    title: 'Never Answers'
  })
  stuck.catch(() => {})
  await sleep(500)
  const attach = cast.castAttach({ receiverId: paired.id })
  attach.catch(() => {})
  const first = await Promise.race([
    attach.then(() => 'attached'),
    sleep(10_000).then(() => 'waiting')
  ])
  assert.equal(first, 'attached', 'the healthy TV answers while the slow one still holds its cast')
  assert.equal(cast.status().session?.receiverId, paired.id)
})

test("a stream cast replaced by a newer one leaves the newer cast's stream playable", async (t) => {
  const lanHost = lanAddress(networkInterfaces())
  assert.ok(lanHost, 'this machine has a private LAN address to relay the stream on')
  const upstream = createServer((req, res) => res.end('film bytes'))
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => upstream.close(resolve)))
  const local = `http://127.0.0.1:${upstream.address().port}/film.mkv`
  const loads = new Map()
  const { cast, paired } = await setup(t, {
    lanHost,
    onCommand: async (cmd) => {
      if (cmd.action === 'load') loads.set(cmd.entry.title, cmd.streamUrl)
    }
  })

  // A first cast starts the sender's stream relay, so the two below share its one server.
  await cast.castPlay({ receiverId: paired.id, streamUrl: local, title: 'First' })
  const older = cast.castPlay({ receiverId: paired.id, streamUrl: local, title: 'Older' })
  const newer = cast.castPlay({ receiverId: paired.id, streamUrl: local, title: 'Newer' })
  const [, done] = await Promise.allSettled([older, newer])
  assert.equal(done.status, 'fulfilled', done.reason?.message)
  assert.ok(loads.get('Newer'), 'the TV got the newer cast')
  const res = await fetch(loads.get('Newer'))
  assert.equal(res.status, 200, "the older cast's cleanup left the newer stream in place")
  assert.equal(await res.text(), 'film bytes')
})
