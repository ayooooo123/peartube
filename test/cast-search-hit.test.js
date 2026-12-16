import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { parseUri } from '../src/protocol.js'

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const MiB = 1024 * 1024
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const coreOf = (hit) => parseUri(hit.magnetUrl).entry.blobs
const ID = 'imdb:tt4154796'

async function until(fn, label, ms = 60_000) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`)
    await sleep(250)
  }
}

// A film found by global search is cast with the hit's link, which names no channel (src/search.js), as `castLink`
// passes it on. The relay that answered holds the film whole but does not announce it, as a relay that holds more
// than it announces at once. The sender's warm-up fetched only the head and tail, so the middle of the film is on the
// relay alone. The film has the id `id`. With `decoys`, the relay also holds that many other versions of the same id.
// Returns the middle MiB the TV read, or less when the read gave up after 20 s.
async function castSearchHit(t, castLink, { id = ID, decoys = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-search-hit-'))
  const testnet = await createTestnet(3)
  const open = (name) => createNode({ storage: join(dir, name), bootstrap: testnet.bootstrap })
  const origin = await open('origin')
  const others = decoys ? await open('others') : null
  const relay = await open('relay')
  const sender = await open('sender')
  const tvNode = await open('tv')
  let load = null
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode,
    onCommand: async (cmd) => {
      if (cmd.action === 'load') load = cmd
    }
  })
  const cast = createCastController({
    storage: join(dir, 'sender-cast'),
    getNode: () => sender,
    getLanHost: () => null
  })
  const media = createMediaSessionManager({
    getStore: () => tvNode.openStoreSession(),
    resolveBlob: tvNode.resolveBlob,
    findEntry: (key) => tvNode.findEntry(key),
    windowBytes: tvNode.blobWindowBytes
  })
  tvNode.registerMediaSessions(media)
  t.after(async () => {
    await media.abortAll()
    await cast.close()
    await tv.close()
    for (const node of [tvNode, sender, relay, origin, others]) await node?.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  const bytes = randomBytes(12 * MiB)
  bytes.set([0x1a, 0x45, 0xdf, 0xa3], 0)
  await origin.publish({ id, title: 'Search Hit Cast' }, Readable.from([bytes]))
  // The relay offers its sources in the order it added them, so the other versions come first in its answer.
  for (let i = 0; i < decoys; i++) {
    const other = randomBytes(64 * 1024)
    other.set([0x1a, 0x45, 0xdf, 0xa3], 0)
    await others.publish({ id, title: `Other Cut ${i}` }, Readable.from([other]))
  }
  if (others)
    await relay.addSource({ key: others.status().channel, kind: 'channel', alias: 'others' })
  await relay.addSource({ key: origin.status().channel, kind: 'channel', alias: 'origin' })
  const held = await until(async () => {
    const rows = await relay.search(id)
    return rows.length === decoys + 1 && rows
  }, 'the relay to list every version')
  for (const row of held) await relay.pin(row.key)
  await until(
    async () => (await relay.search(id)).every((row) => row.cachedBytes >= row.size),
    'the relay to hold every version whole'
  )
  await origin.close()
  await others?.close()
  relay.serveSearch({ isMedia: () => true })

  const hit = await until(
    async () =>
      (await sender.searchGlobal({ query: 'Search Hit Cast' })).find(
        (row) => row.title === 'Search Hit Cast'
      ),
    'the sender to find the film by global search'
  )
  assert.ok(!hit.magnetUrl.includes('source='), 'a search hit names no channel')
  if (decoys) {
    const byId = await until(async () => {
      const rows = await sender.searchGlobal({ id })
      return rows.length >= 20 && rows
    }, 'the relay to answer the id')
    assert.ok(
      !byId.some((row) => coreOf(row) === coreOf(hit)),
      'the relay answers the id with other versions only'
    )
  }
  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, uri: castLink(hit.magnetUrl) })
  assert.ok(load?.mediaKey, 'the TV took the cast')

  const opened = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
  const offset = 6 * MiB
  const chunks = []
  const ac = new AbortController()
  const deadline = setTimeout(() => ac.abort(), 20_000)
  await media.readStream(
    { handle: opened.handle, offset, length: MiB },
    (chunk) => {
      chunks.push(Buffer.from(chunk))
    },
    ac.signal
  )
  clearTimeout(deadline)
  await media.close(opened.handle)
  return { got: Buffer.concat(chunks), want: bytes.subarray(offset, offset + MiB) }
}

test('a cast of a global-search hit reads the film from the relay that answered the search', async (t) => {
  const { got, want } = await castSearchHit(t, (uri) => uri)
  assert.equal(got.length, MiB, 'the TV read the middle of the film within 20 s')
  assert.equal(sha256(got), sha256(want))
})

// A relay answers an id with at most 20 versions, and the TV may read only what it answered with: when the cast film is
// not among them, the TV asks by title.
test('a cast of a search hit finds the relay by the title when the id brings 20 other versions', async (t) => {
  const { got, want } = await castSearchHit(t, (uri) => uri, { decoys: 20 })
  assert.equal(got.length, MiB, 'the TV read the middle of the film within 20 s')
  assert.equal(sha256(got), sha256(want))
})

// A link may name an id longer than the 80 characters global search takes: the TV goes straight to the title.
test('a cast of a search hit whose id is too long for global search finds the relay by the title', async (t) => {
  const longId = `clip:${'a'.repeat(76)}`
  const { got, want } = await castSearchHit(
    t,
    (uri) => {
      assert.equal(parseUri(uri).entry.id, longId, 'the hit names the long id')
      return uri
    },
    { id: longId }
  )
  assert.equal(got.length, MiB, 'the TV read the middle of the film within 20 s')
  assert.equal(sha256(got), sha256(want))
})

// The sender's parseUri makes up a clip: id for a link without one, and the TV gets that id: it finds the film by title.
test('a cast of a search hit without an id finds the relay by the title', async (t) => {
  const { got, want } = await castSearchHit(t, (uri) => {
    const link = uri.replace(/([?&])id=[^&]*&?/, '$1')
    assert.ok(
      !/[?&]id=/.test(link) && /[?&]title=/.test(link),
      `the link names a title, no id: ${link}`
    )
    return link
  })
  assert.equal(got.length, MiB, 'the TV read the middle of the film within 20 s')
  assert.equal(sha256(got), sha256(want))
})
