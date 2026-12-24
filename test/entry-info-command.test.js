import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { randomBytes } from 'node:crypto'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { createPeerCommands } from '../src/peer-commands.js'

// "fLaC", then one STREAMINFO block: 44100 Hz, 2 channels, 16 bits, 88200 samples.
function flacFile() {
  const info = Buffer.alloc(34)
  Buffer.from([0x0a, 0xc4, 0x42, 0xf0, 0x00, 0x01, 0x58, 0x88]).copy(info, 10)
  return Buffer.concat([
    Buffer.from('fLaC'),
    Buffer.from([0x80, 0, 0, 34]),
    info,
    randomBytes(4096)
  ])
}
const FLAC_MEDIA = {
  container: 'flac',
  duration: 2,
  video: [],
  audio: [{ codec: 'FLAC', channels: 2, language: null, name: null, rate: 44100, depth: 16 }],
  subtitles: []
}

// A node as a phone runs it, with every store session a header read opens recorded.
async function phone(t) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-entry-info-'))
  const real = await createNode({
    storage: dir,
    bootstrap: [],
    worklet: true,
    streamServer: false
  })
  t.after(async () => {
    await real.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const opened = []
  const node = Object.create(real, {
    openStoreSession: {
      value: () => {
        const store = real.openStoreSession()
        opened.push(store)
        return store
      }
    }
  })
  const commands = createPeerCommands(() => state)
  const state = { node }
  assert.ok(commands.has('entries.info'), 'the engine has an entries.info command')
  return { node, opened, info: (params) => commands.dispatchControl('entries.info', params) }
}

// An announce of a file whose bytes no reachable peer has.
const elsewhere = (node, extra = {}) =>
  node.publishChannel({
    id: 'imdb:tt0000002',
    title: 'Distant Tone',
    size: 4096,
    sha256: randomBytes(32).toString('hex'),
    blobs: randomBytes(32).toString('hex'),
    blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: 4096 },
    ...extra
  })

async function until(check, message) {
  const deadline = Date.now() + 10_000
  while (!check()) {
    assert.ok(Date.now() < deadline, message)
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

test('entries.info reads a held file without a blob server, as the HTTP route does', async (t) => {
  const { node, opened, info } = await phone(t)
  const { key } = await node.publish(
    { id: 'imdb:tt0000001', title: 'Test Tone' },
    Readable.from([flacFile()])
  )

  const reply = await info({ key })
  assert.deepEqual(reply.media, FLAC_MEDIA)
  assert.equal(reply.mediaDeferred, false)
  assert.equal(typeof reply.health.peers, 'number', 'the in-process caller is the owner')
  assert.equal(node.blobServer, null, 'no server was started')
  await until(() => opened.length > 0 && opened.every((s) => s.closed), 'the read closes its store')

  // Its own state, so the route reads the header itself instead of finding the one the command kept.
  const api = createApi({ node, apiToken: null })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  t.after(() => api.close())
  const url = `http://127.0.0.1:${api.address().port}/v1/entries/info?key=${encodeURIComponent(key)}`
  const routed = await (await fetch(url)).json()
  assert.deepEqual(routed.media, reply.media)
  assert.equal(routed.mediaDeferred, reply.mediaDeferred)
  assert.equal(typeof routed.health.peers, 'number')
})

test('entries.info opens a file that is not here only when asked to read it', async (t) => {
  const { node, opened, info } = await phone(t)
  const { key } = await elsewhere(node)

  const deferred = await info({ key })
  assert.equal(deferred.mediaDeferred, true)
  assert.equal(deferred.media, undefined)
  assert.equal(deferred.health.open, false)
  assert.equal(opened.length, 0, 'nothing was opened')
  assert.equal(node.entryHealth(await node.findEntry(key)).open, false, 'the core stays closed')

  const late = await info({ key, read: '1' })
  assert.equal(late.mediaDeferred, false)
  assert.equal(late.media, undefined, 'a header that is not here in time is left out')
  assert.equal(opened.length, 1)
  await until(() => opened[0].closed, 'the read left running closes its store')

  await info({ key, read: '1' })
  assert.equal(opened.length, 2, 'asking again reads again after a failed read')
  await until(() => opened[1].closed, 'the second read closes its store too')
})

test('entries.info does not read a locked private file', async (t) => {
  const { node, opened, info } = await phone(t)
  // A wrapped key that no key of this device opens.
  const { key } = await elsewhere(node, { epoch: 1, wrappedKey: randomBytes(72).toString('hex') })
  const reply = await info({ key, read: true })
  assert.equal(reply.media, null)
  assert.equal(reply.mediaDeferred, false)
  assert.equal(opened.length, 0, 'nothing was opened')
  assert.equal(reply.health.open, false)
})

test('entries.info rejects an unknown key', async (t) => {
  const { info } = await phone(t)
  await assert.rejects(info({ key: 'imdb:tt0000009/none' }), /No such entry/)
  await assert.rejects(info(), /No such entry/)
})
