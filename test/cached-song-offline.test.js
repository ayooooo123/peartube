import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'

// Songs that a phone cached while it streamed them: what still plays after the publisher is gone.
const ANSWER_MS = 15_000
const SONG_BYTES = 4 * BLOB_BLOCK_SIZE + 1000
const HELD_BYTES = 2 * BLOB_BLOCK_SIZE

async function until(fn, ms, label) {
  const end = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 150))
  }
}

// The media sessions as worklet/worker.js builds them: mediaOpen and mediaRead call open() and readStream().
function mediaOf(node) {
  const media = createMediaSessionManager({
    getStore: () => node.openStoreSession(),
    resolveBlob: node.resolveBlob,
    findEntry: (key) => node.findEntry(key),
    windowBytes: node.blobWindowBytes
  })
  node.registerMediaSessions(media)
  return media
}

// Reads until the read ends, fails, or stays open for ANSWER_MS.
async function readSong(media, key, offset, length) {
  const { handle } = await media.open({ kind: 'p2p', key, purpose: 'play' })
  const chunks = []
  const ac = new AbortController()
  let timer = null
  const read = media
    .readStream(
      { handle, offset, length },
      (chunk) => void chunks.push(Buffer.from(chunk)),
      ac.signal
    )
    .then(
      () => ({ outcome: 'ended', error: null }),
      (error) => ({ outcome: 'failed', error })
    )
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, ANSWER_MS, { outcome: 'still waiting', error: null })
  })
  const result = await Promise.race([read, limit])
  clearTimeout(timer)
  ac.abort()
  await read
  await media.close(handle)
  return { ...result, bytes: Buffer.concat(chunks) }
}

test('with no peers a cached song plays whole, and a partly cached one plays as far as it is here', async (t) => {
  const dirs = [0, 1].map(() => mkdtempSync(join(tmpdir(), 'peartube-cached-song-')))
  let testnet = await createTestnet(3)
  let publisher = null
  let phone = null
  t.after(async () => {
    await phone?.close()
    await publisher?.close()
    await testnet?.destroy()
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  })

  publisher = await createNode({ storage: dirs[0], bootstrap: testnet.bootstrap })
  const songs = [1, 2].map((n) => ({
    id: `mb:syntheticalbum01:s01e0${n}`,
    title: `Artist A - Album A - 0${n} Song ${n}.flac`,
    bytes: randomBytes(SONG_BYTES)
  }))
  for (const [i, { id, title, bytes }] of songs.entries()) {
    const music = { artist: 'Artist A', title: `Song ${i + 1}` }
    await publisher.publish({ id, title, music }, Readable.from([bytes]))
  }

  const sources = [{ key: publisher.status().channel, kind: 'channel', alias: 'Publisher' }]
  const listed = (label) =>
    until(
      async () => {
        const list = await phone.search()
        const found = songs.map((song) => list.find((e) => e.id === song.id))
        return found.every(Boolean) ? found : null
      },
      30_000,
      label
    )

  phone = await createNode({
    storage: dirs[1],
    bootstrap: testnet.bootstrap,
    worklet: true,
    sources
  })
  const online = await listed('both songs to sync')
  const onlineMedia = mediaOf(phone)
  const first = await readSong(onlineMedia, online[0].key, 0, SONG_BYTES)
  assert.equal(first.outcome, 'ended')
  assert.ok(first.bytes.equals(songs[0].bytes), 'song 1 is read whole while the publisher is up')
  const second = await readSong(onlineMedia, online[1].key, 0, HELD_BYTES)
  assert.equal(second.outcome, 'ended')
  assert.equal(second.bytes.byteLength, HELD_BYTES)

  await phone.close()
  phone = null
  await publisher.close()
  publisher = null
  await testnet.destroy()
  testnet = null

  phone = await createNode({ storage: dirs[1], bootstrap: [], worklet: true, sources })
  const [whole, partial] = await listed('both songs after the restart')
  const media = mediaOf(phone)

  await t.test('the listing tells a whole song from a partly cached one', () => {
    assert.equal(whole.local, false, 'a cached song is not a saved one')
    assert.equal(whole.cachedBytes, SONG_BYTES)
    assert.ok(partial.cachedBytes > 0 && partial.cachedBytes < SONG_BYTES)
  })

  await t.test('the whole song returns its exact bytes', async () => {
    const { outcome, bytes } = await readSong(media, whole.key, 0, SONG_BYTES)
    assert.equal(outcome, 'ended')
    assert.ok(bytes.equals(songs[0].bytes))
  })

  await t.test('the partly cached song returns the part that is here', async () => {
    const { outcome, bytes } = await readSong(media, partial.key, 0, HELD_BYTES)
    assert.equal(outcome, 'ended')
    assert.ok(bytes.equals(songs[1].bytes.subarray(0, HELD_BYTES)))
  })
})
