import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'
import { createClient } from '../src/cli/client.js'
import { serveNode } from '../src/cli/daemon.js'
import { formatWatchUri } from '../src/protocol.js'
import { listenHttp, sendJson } from './helpers/common.mjs'

const bin = fileURLToPath(new URL('../bin/peartube.js', import.meta.url))
async function run(...args) {
  const child = spawn(process.execPath, [bin, '--json', ...args], { timeout: 8000 })
  let out = ''
  let err = ''
  child.stdout.on('data', (s) => (out += s))
  child.stderr.on('data', (s) => (err += s))
  const [code] = await once(child, 'close')
  assert.notEqual(code, null, `CLI failed to exit: ${err}`)
  if (code) assert.equal(out, '')
  return { code, data: JSON.parse(code ? err : out) }
}

const temp = () => mkdtemp(join(tmpdir(), 'peartube-cli-'))
const cleanup = (dir) => rm(dir, { recursive: true, force: true })

test('CLI help and bad input exit before opening any profile', async () => {
  const help = await run('--help')
  assert.equal(help.code, 0)
  assert.ok(help.data.commands.includes('probe'))
  for (const args of [
    ['evict', ' ', '--apply'],
    ['evict', 'one', '--dry-run', '--apply'],
    ['status', '--connect', 'http://example.org'],
    ['cache', '--apply']
  ]) {
    const result = await run(...args)
    assert.equal(result.code, 2)
    assert.ok(result.data.error)
  }
})

test('embedded client releases the store and keeps its identity across invocations', async (t) => {
  const storage = await temp()
  t.after(() => cleanup(storage))
  const first = await run('identity', '--data', storage)
  assert.equal(first.code, 0, first.data.error)
  assert.match(first.data.writer, /^[a-f0-9]{64}$/)
  assert.equal('accessUri' in first.data, false)
  const next = await run('status', '--data', storage)
  assert.equal(next.code, 0, next.data.error)
  assert.equal(next.data.writer, first.data.writer)
  assert.equal(next.data.peers, 0)
})

test('daemon announces an ephemeral port, serves the CLI and releases storage on SIGTERM', async (t) => {
  const storage = await temp()
  const child = spawn(process.execPath, [bin, 'daemon', '--data', storage, '--json'], {
    timeout: 8000,
    killSignal: 'SIGKILL'
  })
  const closed = once(child, 'close')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM')
    await closed
    await cleanup(storage)
  })
  const stdout = createInterface({ input: child.stdout })
  const [line] = await Promise.race([once(stdout, 'line'), closed])
  const { port, online } = JSON.parse(line)
  assert.equal(online, false)
  const response = await run('torrent', '--connect', String(port))
  assert.equal(response.code, 0, response.data.error)
  assert.equal(response.data.indexerCount, 0)
  assert.equal('engineUrl' in response.data.torrent, false)
  const cli = createClient({ port })
  assert.deepEqual((await cli.cache()).entries, [])
  assert.deepEqual((await cli.pins()).pins, [])
  assert.deepEqual((await cli.peers()).connections, [])
  assert.equal((await cli.diagnostics()).channel.peers, 0)
  child.kill('SIGTERM')
  assert.deepEqual(await closed, [0, null])
})

test('probe measures the served blob range, rejecting a short non-final range', async (t) => {
  let total = 4
  const relay = await listenHttp((req, res) => {
    if (req.url.startsWith('/v1/entries')) {
      const streamUrl = relay.url + '/v1/blob'
      return sendJson(res, { results: [{ key: 'offset', size: 100000, streamUrl }] })
    }
    res.writeHead(206, { 'content-range': `bytes 0-3/${total}` })
    res.end('data')
  })
  t.after(relay.close)
  const client = createClient(relay)
  assert.equal((await client.probe('offset')).bytes, 4)
  total = 5
  await assert.rejects(client.probe('offset'), /Invalid playback range/)
})

test('probe rejects a peer-supplied external URL and never follows redirects', async (t) => {
  let link = 'https://example.org/v1/blob'
  let hits = 0
  const relay = await listenHttp((req, res) => {
    if (req.url.startsWith('/v1/entries')) {
      return sendJson(res, { results: [{ key: 'clip', size: 10, streamUrl: link }] })
    }
    hits++
    res.writeHead(302, { location: '/not-a-blob' })
    res.end()
  })
  t.after(relay.close)
  const client = createClient(relay)
  await assert.rejects(client.probe('clip'), /non-local/)
  assert.equal(hits, 0)
  link = relay.url + '/v1/blob'
  await assert.rejects(client.probe('clip'), /302/)
  assert.equal(hits, 1)
})

test('stock relay: exact preview, fail-closed saved copies, keyed clear only and no secrets', async (t) => {
  const clears = []
  const key = 'channel:sample/one?x&y'
  const cache = { key, size: 11, cachedBytes: 11, local: false, pinned: false }
  const node = {
    status: () => ({ peers: 2 }),
    identity: () => ({ role: 'viewer', epochKey: randomBytes(32), accessUri: 'private' }),
    search: async () => [
      cache,
      { ...cache, key: 'saved', local: true },
      { ...cache, key: 'partial-kept', cachedBytes: 5 },
      { ...cache, key: 'pin', pinned: true },
      { key: 'unknown', cachedBytes: 1 }
    ],
    clearCache: async (key) => {
      clears.push(key)
      return { clearedBytes: 11, reclaimedBytes: 0 }
    }
  }
  const api = createApi({ node })
  api.listen(0, '127.0.0.1')
  await once(api, 'listening')
  t.after(() => {
    api.close()
    api.closeAllConnections()
  })
  const port = api.address().port
  const client = createClient({ port })
  assert.deepEqual(await client.identity(), { role: 'viewer' })
  const preview = await run('--connect', String(port), 'evict', key)
  assert.equal(preview.code, 0)
  assert.deepEqual(preview.data, { dryRun: true, entry: cache })
  assert.deepEqual((await client.cache()).entries, [cache])
  await assert.rejects(client.evict('partial-kept'), /partial copies may be saved/)
  await assert.rejects(client.evict('partial-kept', { apply: true }), /partial copies may be saved/)
  for (const k of ['saved', 'pin', 'unknown', 'missing', '']) {
    await assert.rejects(client.evict(k, { apply: true }), /Refusing|No matching|exact catalog/)
  }
  const refused = await run('--connect', String(port), 'evict', 'saved', '--apply')
  assert.equal(refused.code, 1)
  assert.match(refused.data.error, /saved/)
  assert.deepEqual(clears, [])
  assert.equal((await client.evict(key, { apply: true })).clearedBytes, 11)
  assert.deepEqual(clears, [key])
  await assert.rejects(client.storage(), /unavailable/)
})

test('real node: inspect catalog, storage and first media range through loopback only', async (t) => {
  const storage = await temp()
  const net = await createTestnet(1)
  let node, server
  t.after(async () => {
    await server?.close()
    await node?.close()
    await net.destroy()
    await cleanup(storage)
  })
  node = await createNode({ storage, bootstrap: net.bootstrap })
  const token = randomBytes(32).toString('hex')
  server = await serveNode(node, { token })
  const { port } = server
  const client = createClient({ port, token })
  await assert.rejects(createClient({ port }).status(), /Unauthorized/)
  const blocked = await fetch(`http://127.0.0.1:${port}/v1/cache/clear`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'x-peartube-cli': '1' },
    body: JSON.stringify({ all: true })
  })
  assert.equal(blocked.status, 404)
  await node.publish(
    { id: 'imdb:tt9200001', title: 'CLI clip' },
    Readable.from([randomBytes(80000)])
  )
  const {
    results: [clip]
  } = await client.catalog({ q: 'clip' })
  assert.equal(clip.title, 'CLI clip')
  assert.equal('streamUrl' in clip, false)
  assert.equal((await client.blob(clip.key)).heldBytes, 80000)
  assert.ok((await client.storage()).summary.ownedBytes > 0)
  assert.ok((await client.cores()).seedable.some((c) => c.kind === 'blobs'))
  assert.equal(typeof (await client.dht()).nodes, 'number')
  await assert.rejects(client.evict(clip.key, { apply: true }), /saved/)
  const probe = await client.probe(clip.key)
  assert.equal(probe.bytes, 65536)
  assert.ok(probe.firstByteMs >= 0 && probe.totalMs >= probe.firstByteMs)
})

test(
  'keyed eviction drops a replicated stream but preserves another kept core',
  { timeout: 8000 },
  async (t) => {
    const dir = await temp()
    const net = await createTestnet(1)
    let pub, viewer, server, sender, receiver
    t.after(async () => {
      await server?.close()
      sender?.destroy()
      receiver?.destroy()
      await viewer?.close()
      await pub?.close()
      await net.destroy()
      await cleanup(dir)
    })
    pub = await createNode({ storage: join(dir, 'pub'), bootstrap: net.bootstrap })
    viewer = await createNode({ storage: join(dir, 'viewer'), bootstrap: net.bootstrap })
    sender = pub.store.replicate(true, { keepAlive: false })
    receiver = viewer.store.replicate(false, { keepAlive: false })
    sender.pipe(receiver).pipe(sender)
    async function copy(id) {
      const entry = await pub.put({ id, title: id }, Readable.from([randomBytes(524288)]))
      const { entry: watch } = await viewer.openUri(formatWatchUri(entry))
      const core = await viewer.blobCore(entry.blobs)
      await core.update({ wait: true })
      await core.download({ start: 0, end: 1 }).done()
      await viewer.refreshBlockCount(core)
      return { key: watch.key, hex: entry.blobs, core }
    }
    const kept = await copy('imdb:tt9200010')
    const cache = await copy('imdb:tt9200011')
    await viewer.keepCopy(kept.hex, true)
    server = await serveNode(viewer, {})
    const client = createClient(server)
    await assert.rejects(client.evict(kept.key, { apply: true }), /saved/)
    const preview = await client.evict(cache.key)
    assert.equal(preview.entry.cachedBytes, 524288)
    assert.equal(await cache.core.count(0, 1), 1)
    const result = await client.evict(cache.key, { apply: true })
    assert.equal(result.clearedBytes, 524288)
    assert.equal(await cache.core.count(0, 1), 0)
    assert.equal(await kept.core.count(0, 1), 1)

    // Leave a real kept download half-finished. Disconnect before openUri can warm its second block.
    const partial = await pub.put(
      { id: 'imdb:tt9200012', title: 'Partial' },
      Readable.from([randomBytes(2 * 524288)])
    )
    const core = await viewer.blobCore(partial.blobs)
    await core.update({ wait: true })
    await core.download({ start: 0, end: 1 }).done()
    sender.destroy()
    receiver.destroy()
    await pub.close()
    await viewer.keepCopy(partial.blobs, true)
    await viewer.refreshBlockCount(core)
    const { entry } = await viewer.openUri(formatWatchUri(partial))
    const [row] = await viewer.search(entry.id)
    assert.equal(row.local, false)
    assert.equal(row.cachedBytes, 524288)
    assert.equal(
      (await client.cache()).entries.some((e) => e.key === row.key),
      false
    )
    await assert.rejects(client.evict(row.key), /partial copies may be saved/)
    await assert.rejects(client.evict(row.key, { apply: true }), /partial copies may be saved/)
    assert.equal(await core.count(0, 2), 1)
  }
)
