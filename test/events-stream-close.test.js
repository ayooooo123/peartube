import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createNode } from '../src/index.js'
import { openPeerApi } from '../src/peer-api.js'

// A settings restart closes the peer API. A client that holds /v1/events open must neither keep it from closing nor
// wait on the old server for ever.
test('closing the peer API ends an open event stream', { timeout: 60_000 }, async (t) => {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-events-close-'))
  const node = await createNode({ storage, bootstrap: [{ host: '127.0.0.1', port: 9 }] })
  let peerApi = null
  t.after(async () => {
    await peerApi?.close()
    await node.close()
    rmSync(storage, { recursive: true, force: true })
  })
  peerApi = await openPeerApi({ node, storage, preferredPort: 0 })
  await peerApi.ready

  const res = await fetch(`${peerApi.url}/v1/events`)
  assert.equal(res.status, 200)
  const reader = res.body.getReader()
  assert.equal((await reader.read()).done, false, 'the stream sends data when it opens')

  const ended = (async () => {
    try {
      while (!(await reader.read()).done);
    } catch {
      // The server may also cut the connection.
    }
    return 'ended'
  })()
  const late = (name) => new Promise((resolve) => setTimeout(resolve, 10_000, name).unref())
  const closing = peerApi.close().then(() => 'closed')
  peerApi = null
  assert.equal(await Promise.race([closing, late('close hangs')]), 'closed')
  assert.equal(await Promise.race([ended, late('stream stays open')]), 'ended')
})

// Bare closes a GET request as soon as it has been read, Node only when the connection ends. The relay and the apps run
// on Bare, so the same script runs on both. It prints one JSON object of what it saw.
const script = (src) => `
const { createApi } = await import(${JSON.stringify(src('src/http.js'))})
const net = globalThis.Bare
  ? (await import(${JSON.stringify(src('node_modules/bare-net/index.js'))})).default
  : await import('node:net')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (fn) => {
  for (let i = 0; i < 500 && !fn(); i++) await sleep(10)
}
const api = createApi({ node: null, acquirer: null, fallbackStatus: {} })
// The server's own set of listeners: the one that a response is added to. Counts each removal that removed one.
const responses = new Set()
let listeners = null
let removed = 0
const { add, delete: drop } = Set.prototype
Set.prototype.add = function (value) {
  if (this !== responses && has.call(responses, value)) listeners = this
  return add.call(this, value)
}
Set.prototype.delete = function (value) {
  const gone = drop.call(this, value)
  if (gone && this === listeners) removed++
  return gone
}
const { has } = Set.prototype
let last = null
api.prependListener('request', (req, res) => responses.add((last = res)))
await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
const connect = async () => {
  const socket = net.connect(api.address().port, '127.0.0.1')
  socket.text = ''
  socket.ended = false
  socket.on('error', () => {})
  socket.on('data', (data) => { socket.text += data.toString() })
  socket.on('end', () => { socket.ended = true })
  socket.on('close', () => { socket.ended = true })
  socket.write('GET /v1/events HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n')
  await until(() => socket.text.includes(': connected'))
  socket.res = last
  return socket
}
const events = (socket) => socket.text.split('"event":"update"').length - 1
const out = {}

const page = await connect()
await sleep(1000)
out.heldAfter1s = listeners.size
api.notify('update')
await sleep(300)
out.lateEvents = events(page)

// Each way for a page to go: how often it was removed, and what the page that stays saw.
const leave = async (name, go) => {
  const socket = await connect()
  await sleep(50)
  const held = listeners.size
  const removedBefore = removed
  const seen = events(page)
  await go(socket)
  await until(() => listeners.size < held)
  await sleep(100)
  out[name] = { held, left: listeners.size, removed: removed - removedBefore, stayed: events(page) - seen }
}
await leave('close', (socket) => socket.end())
await leave('abort', (socket) => socket.destroy())
await leave('goneDuringWrite', async (socket) => {
  socket.destroy()
  for (let i = 0; i < 5; i++) {
    api.notify('update')
    await sleep(5)
  }
})
await leave('writeError', async (socket) => {
  socket.res.write = () => { throw new Error('made-up write error') }
  api.notify('update')
  await sleep(50)
  socket.destroy()
})

const before = removed
for (let i = 0; i < 20; i++) {
  const socket = await connect()
  socket.destroy()
}
await until(() => listeners.size <= 1)
await sleep(100)
out.reconnects = { left: listeners.size, removed: removed - before }

// As bin/relay.js shuts down.
api.close()
api.closeAllConnections()
await until(() => page.ended)
out.shutdown = { ended: page.ended, left: listeners.size }
console.log(JSON.stringify(out))
if (globalThis.Bare) Bare.exit(0)
process.exit(0)
`

for (const runtime of ['Bare', 'Node']) {
  test(`on ${runtime}, an open event stream keeps getting events until its page goes away`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-events-'))
    try {
      const file = join(dir, 'run.mjs')
      writeFileSync(
        file,
        script((path) => pathToFileURL(join(process.cwd(), path)).href)
      )
      const bin =
        runtime === 'Bare' ? join(process.cwd(), 'node_modules/.bin/bare') : process.execPath
      const run = spawnSync(bin, [file], { encoding: 'utf8', timeout: 45_000 })
      assert.equal(run.status, 0, run.stderr)
      const out = JSON.parse(run.stdout.trim().split('\n').pop())
      assert.equal(out.lateEvents, 1, 'an event sent 1 s after the page connected arrives')
      assert.equal(out.heldAfter1s, 1)
      assert.deepEqual(out.close, { held: 2, left: 1, removed: 1, stayed: 0 })
      assert.deepEqual(out.abort, { held: 2, left: 1, removed: 1, stayed: 0 })
      assert.deepEqual(out.goneDuringWrite, { held: 2, left: 1, removed: 1, stayed: 5 })
      assert.deepEqual(out.writeError, { held: 2, left: 1, removed: 1, stayed: 1 })
      assert.deepEqual(out.reconnects, { left: 1, removed: 20 })
      assert.deepEqual(out.shutdown, { ended: true, left: 0 })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
}
