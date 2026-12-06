import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCatalogService } from '../src/external/catalog.js'
import { closeDebridAgents, resolveWithDebrid } from '../src/external/debrid.js'
import { httpFetch } from '../src/external/http-client.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { createTorrentAdapter } from '../src/external/torrent.js'

const TEST_HASH = 'da4fc99a1204b3e505129668216adb42af37bec3'

async function listen(handler) {
  const server = createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections?.()
      })
  }
}

function json(res, body) {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

test('httpFetch without a privacy gate sends nothing', async (t) => {
  const hits = []
  const srv = await listen((req, res) => {
    hits.push(req.url)
    json(res, {})
  })
  t.after(srv.close)
  await assert.rejects(httpFetch(`${srv.base}/x`, { allowPrivate: true }), TypeError)
  assert.deepEqual(hits, [])
})

test('P2P-only metadata that turns on during a catalog redirect stops the next hop', async (t) => {
  let blocked = false
  const hits = []
  const srv = await listen((req, res) => {
    hits.push(req.url)
    if (req.url.startsWith('/catalog/')) {
      blocked = true
      res.writeHead(302, { location: '/moved.json' })
      res.end()
      return
    }
    json(res, { metas: [{ id: 'tt0133093', type: 'movie', name: 'The Matrix' }] })
  })
  t.after(srv.close)
  const catalog = createCatalogService({
    getNode: () => null,
    getCinemetaUrl: () => srv.base,
    isClearnetBlocked: () => blocked,
    allowPrivate: true
  })
  await assert.rejects(catalog.browse({ type: 'movie', list: 'top' }), { status: 451 })
  assert.deepEqual(hits, ['/catalog/movie/top.json'])
})

test('Private Routing that turns on during a pooled debrid request stops the stale-socket retry', async (t) => {
  closeDebridAgents()
  let privateRouting = false
  const seen = []
  const srv = await listen((req, res) => {
    const path = new URL(req.url, 'http://x').pathname
    seen.push(path)
    if (path === '/torrents/createtorrent')
      return json(res, { success: true, data: { torrent_id: 77 } })
    if (path === '/torrents/mylist') {
      // The switch turns on while this request is in flight, then the reused socket dies.
      privateRouting = true
      req.socket.destroy()
      return
    }
    json(res, { success: true, data: 'https://cdn.example.invalid/torbox/77/3.mkv' })
  })
  t.after(async () => {
    closeDebridAgents()
    await srv.close()
  })
  const providers = [{ id: 'tb', type: 'torbox', apiKey: 'k', baseUrl: srv.base, enabled: true }]
  await assert.rejects(
    resolveWithDebrid(
      providers,
      { infoHash: TEST_HASH, title: 'Feature Film 2025' },
      {},
      { allowPrivate: true, allowSend: () => !privateRouting }
    ),
    /blocked by privacy policy/
  )
  assert.deepEqual(seen, ['/torrents/createtorrent', '/torrents/mylist'])
})

test('Private Routing saved during a reopen keeps the provider gate closed while the node is gone', async (t) => {
  // The relay saves the setting, then closes the node (state.node is null) before it opens the
  // new one. A redirect that arrives in that gap must not be followed.
  let savedPrivateRouting = false
  let node = { privateRouting: false }
  const hits = []
  const srv = await listen((req, res) => {
    hits.push(req.url)
    if (req.url === '/user/me') {
      savedPrivateRouting = true
      node = null
      res.writeHead(302, { location: '/user/me/again' })
      res.end()
      return
    }
    json(res, { success: true, data: { email: 'user@example.invalid' } })
  })
  const dir = mkdtempSync(join(tmpdir(), 'peartube-privacy-reopen-'))
  const external = createExternalStreaming({
    storage: dir,
    getNode: () => node,
    isPrivateRoutingConfigured: () => savedPrivateRouting,
    allowPrivateUrls: true
  })
  t.after(async () => {
    await external.close()
    closeDebridAgents()
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await assert.rejects(
    external.testTarget({
      kind: 'debrid',
      config: { type: 'torbox', apiKey: 'k', baseUrl: srv.base, enabled: true }
    }),
    { status: 451 }
  )
  assert.deepEqual(hits, ['/user/me'])
})

test('the HTTP torrent engine adapter surfaces a privacy refusal', async (t) => {
  const hits = []
  const srv = await listen((req, res) => {
    hits.push(req.url)
    json(res, { hash: TEST_HASH })
  })
  t.after(srv.close)
  const torrent = createTorrentAdapter({
    getConfig: () => ({ enabled: true, engineUrl: srv.base }),
    allowPrivate: true,
    allowSend: () => false
  })
  await assert.rejects(torrent.resolveMagnet({ infoHash: TEST_HASH, title: 'Feature Film 2025' }), {
    status: 451
  })
  await assert.rejects(torrent.testConnection(), { status: 451 })
  assert.deepEqual(hits, [])
})
