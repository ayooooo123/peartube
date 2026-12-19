import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import b4a from 'b4a'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperblobs from 'hyperblobs'
import createTestnet from 'hyperdht/testnet.js'
import { createReceiver } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { blobSpecEncoding, createMediaSessionManager } from '../src/media-session.js'
import { formatWatchUri } from '../src/protocol.js'

const MiB = 1024 * 1024
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('a suspend ends a read the player holds back', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-media-suspend-'))
  const store = new Corestore(dir)
  t.after(async () => {
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const core = store.get({ name: 'film' })
  await core.ready()
  const blob = await new Hyperblobs(core).put(randomBytes(2 * MiB))
  const mgr = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (key) => ({ key, active: false })
  })
  t.after(() => mgr.abortAll())
  const opened = await mgr.open({
    kind: 'p2p',
    key: 'film',
    blobs: b4a.toString(core.key, 'hex'),
    blobSpec: c.encode(blobSpecEncoding, blob),
    purpose: 'play'
  })

  // The player takes the first chunk and then holds the read back: its write never drains.
  let release
  const held = new Promise((resolve) => (release = resolve))
  let gotChunk
  const firstChunk = new Promise((resolve) => (gotChunk = resolve))
  const read = mgr
    .readStream({ handle: opened.handle, offset: 0, length: blob.byteLength }, () => {
      gotChunk()
      return held
    })
    .then(
      () => 'ended',
      (err) => err.code
    )
  await firstChunk
  mgr.suspend()
  const outcome = await Promise.race([read, sleep(1000).then(() => 'still waiting on the player')])
  release()
  await read
  mgr.resume()
  assert.equal(outcome, 'MEDIA_SUSPENDED', 'the suspend ended the held-back read at once')
})

test('a cast load whose film does not open leaves the holders it joined', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-failed-load-'))
  const testnet = await createTestnet(3)
  const tvNode = await createNode({ storage: join(dir, 'tv'), bootstrap: testnet.bootstrap })
  const tv = await createReceiver({
    storage: join(dir, 'tv-cast'),
    port: 0,
    lanHost: null,
    node: tvNode
  })
  t.after(async () => {
    await tv.close()
    await tvNode.close().catch(() => {})
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  const film = await tvNode.publish(
    { id: 'imdb:tt0371746', title: 'Failed Load' },
    Readable.from([randomBytes(MiB)])
  )
  // A global-search link: it names the relays that hold the film.
  const holder = 'ab'.repeat(32)
  const magnetUrl = formatWatchUri(await tvNode.findEntry(film.key), '', '', [holder])
  const joined = new Set()
  tvNode.joinHolder = (hex) => {
    joined.add(hex)
    return () => joined.delete(hex)
  }
  tvNode.blobCore = async () => {
    throw new Error('the film does not open')
  }

  await assert.rejects(
    tv.command({ action: 'load', entry: { id: 'imdb:tt0371746', title: 'Failed' }, magnetUrl }),
    /the film does not open/
  )
  assert.deepEqual([...joined], [], 'the failed load left the holder it joined')
})
