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

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

test('a cast load names a key the TV reads the film by over its media session, as it reads its library', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-cast-media-key-'))
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const tvNode = await createNode({ storage: join(dir, 'tv'), bootstrap: testnet.bootstrap })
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
  // The TV worker's media sessions, wired as worklet/worker.js wires them to the node.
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
    await tvNode.close()
    await sender.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  const bytes = randomBytes(1024 * 1024 + 77)
  const published = await sender.publish(
    { id: 'imdb:tt0088763', title: 'Direct Cast' },
    Readable.from([bytes])
  )
  const paired = await cast.pairReceiver({ uri: tv.info().pairingUri })
  await cast.castPlay({ receiverId: paired.id, key: published.key, startPositionMs: 2500 })

  assert.equal(load?.mode, 'p2p')
  assert.ok(load.mediaKey, 'the load names the key the TV node resolves the film by')
  assert.notEqual(load.mediaKey, published.key, "the TV's key, not the sender's")

  const opened = await media.open({ kind: 'p2p', key: load.mediaKey, purpose: 'play' })
  assert.equal(opened.size, bytes.length)
  const chunks = []
  await media.readStream({ handle: opened.handle, offset: 0, length: opened.size }, (chunk) => {
    chunks.push(Buffer.from(chunk))
  })
  assert.equal(sha256(Buffer.concat(chunks)), sha256(bytes))
  // The cast's read-ahead and trimming follow this byte when no HTTP reader is open.
  assert.ok([...tvNode.streamProgress().values()].includes(bytes.length))
  await media.close(opened.handle)
})
