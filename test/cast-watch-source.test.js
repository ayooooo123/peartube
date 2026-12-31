import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'
import test from 'node:test'
import { parseUri } from '../src/protocol.js'
import { until } from './helpers/common.mjs'
import { publishAndRelayPin, setupCastNetwork, sha256 } from './helpers/p2p.mjs'

const MiB = 1024 * 1024
const ID = 'imdb:tt0371746'

test('a cast of a watch key names the channel the sender opened it from', async (t) => {
  let load = null
  const { origin, relay, sender, tv, cast, media } = await setupCastNetwork(t, {
    prefix: 'peartube-cast-watch-source-',
    nodeNames: ['origin', 'relay', 'sender', 'tv'],
    onLoad: (cmd) => {
      load = cmd
    }
  })
  const { bytes, channel } = await publishAndRelayPin(origin, relay, {
    id: ID,
    title: 'Watch Source Cast',
    sizeBytes: 12 * MiB
  })

  await sender.addSource({ key: channel, kind: 'channel', alias: 'origin' })
  const [listed] = await until(async () => {
    const rows = await sender.search(ID)
    return rows.length === 1 && rows
  }, 'the sender to list the film')
  assert.equal(parseUri(listed.magnetUrl).sourceKey, channel)
  const opened = await sender.openUri(listed.magnetUrl)
  assert.match(opened.entry.key, /^watch\//)

  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, key: opened.entry.key })
  assert.ok(load?.mediaKey, 'the TV took the cast')

  const session = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
  const offset = 6 * MiB
  const chunks = []
  const ac = new AbortController()
  const deadline = setTimeout(() => ac.abort(), 20_000)
  await media.readStream(
    { handle: session.handle, offset, length: MiB },
    (chunk) => {
      chunks.push(Buffer.from(chunk))
    },
    ac.signal
  )
  clearTimeout(deadline)
  await media.close(session.handle)
  const got = Buffer.concat(chunks)
  assert.equal(got.length, MiB, 'the TV read the middle of the film within 20 s')
  assert.equal(sha256(got), sha256(bytes.subarray(offset, offset + MiB)))
})

test('a cast keeps every copy of the file in the failover group', async (t) => {
  const { a, b, sender, tv, cast, loaded } = await setupCastNetwork(t, {
    prefix: 'peartube-cast-failover-',
    nodeNames: ['a', 'b', 'sender', 'tv'],
    withMedia: false
  })

  const bytes = randomBytes(2 * MiB)
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0)
  const meta = { id: ID, title: 'Failover Cast' }
  const a1 = await a.publish(meta, Readable.from([bytes]))
  const a2 = await a.publish(meta, Readable.from([bytes]))
  const b1 = await b.publish(meta, Readable.from([bytes]))
  assert.equal(new Set([a1.blobs, a2.blobs, b1.blobs]).size, 3, 'three uploads are three cores')
  const chanA = a.status().channel
  await sender.addSource({ key: chanA, kind: 'channel', alias: 'a' })
  await sender.addSource({ key: b.status().channel, kind: 'channel', alias: 'b' })
  const key = `channel:${chanA}/${a1.key}`
  const otherCopies = async () => sender.entryHealth(await sender.findEntry(key)).otherCopies
  await until(async () => {
    await sender.search(ID)
    return (await otherCopies()) === 2
  }, 'the sender to group the three copies')

  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, key })
  const load = loaded()
  assert.ok(load?.mediaKey, 'the TV took the cast')
  assert.equal(await otherCopies(), 2, "the sender keeps B's copy to fail over to")
})
