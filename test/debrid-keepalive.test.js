import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import * as debrid from '../src/external/debrid.js'

const { checkDebridCache, createDebridClient, resolveWithDebrid } = debrid
const closeDebridAgents = () => debrid.closeDebridAgents?.()

const TEST_HASH = 'da4fc99a1204b3e505129668216adb42af37bec3'

function handleMockTorboxRequest(req, res, seen) {
  const url = new URL(req.url, 'http://127.0.0.1')
  seen.push(url.pathname)
  res.setHeader('content-type', 'application/json')
  if (url.pathname === '/torrents/checkcached') {
    res.end(JSON.stringify({ success: true, data: { [TEST_HASH]: true } }))
    return
  }
  if (url.pathname === '/torrents/createtorrent') {
    res.end(JSON.stringify({ success: true, data: { torrent_id: 77 } }))
    return
  }
  if (url.pathname === '/torrents/mylist') {
    res.end(
      JSON.stringify({
        success: true,
        data: {
          id: 77,
          download_present: true,
          files: [{ id: 3, name: 'Feature.Film.2025.1080p.mkv', size: 4_000_000_000 }]
        }
      })
    )
    return
  }
  if (url.pathname === '/torrents/requestdl') {
    res.end(JSON.stringify({ success: true, data: 'https://cdn.example.invalid/torbox/77/3.mkv' }))
    return
  }
  if (url.pathname === '/user/me') {
    res.end(JSON.stringify({ success: true, data: { email: 'user@example.invalid' } }))
    return
  }
  res.statusCode = 404
  res.end(JSON.stringify({ detail: 'not found' }))
}

function listenServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    const onListen = () => {
      const { port } = server.address()
      resolve(port)
    }
    if (host) server.listen(0, host, onListen)
    else server.listen(0, onListen)
  })
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

test('TorBox sequential calls reuse one keep-alive connection across checkDebridCache and resolveWithDebrid', async () => {
  closeDebridAgents()
  let connections = 0
  const seen = []
  const server = createHttpServer((req, res) => handleMockTorboxRequest(req, res, seen))
  server.on('connection', () => {
    connections += 1
  })
  const port = await listenServer(server)
  const providers = [
    {
      id: 'tb',
      type: 'torbox',
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}`,
      enabled: true
    }
  ]
  const candidate = { infoHash: TEST_HASH, title: 'Feature Film 2025' }

  try {
    const checked = await checkDebridCache(providers, [candidate], {
      allowPrivate: true,
      allowSend: () => true
    })
    assert.equal(checked[0].cached, true)

    const resolved = await resolveWithDebrid(
      providers,
      checked[0],
      {},
      { allowPrivate: true, allowSend: () => true }
    )
    assert.equal(resolved.url, 'https://cdn.example.invalid/torbox/77/3.mkv')
    assert.deepEqual(seen, [
      '/torrents/checkcached',
      '/torrents/createtorrent',
      '/torrents/mylist',
      '/torrents/requestdl'
    ])
    assert.equal(connections, 1, 'all 4 sequential TorBox API calls should reuse 1 TCP socket')

    // Negative control: disabling pooling must open 4 separate sockets for the same 4 requests.
    const beforeControl = connections
    await checkDebridCache(providers, [candidate], {
      allowPrivate: true,
      agent: false,
      allowSend: () => true
    })
    await resolveWithDebrid(
      providers,
      candidate,
      {},
      { allowPrivate: true, agent: false, allowSend: () => true }
    )
    assert.equal(connections - beforeControl, 4, 'unpooled control must open 1 socket per request')
  } finally {
    closeDebridAgents()
    await closeServer(server)
  }
})

test('Real-Debrid sequential resolveMagnet calls reuse one keep-alive connection', async () => {
  closeDebridAgents()
  let connections = 0
  const seen = []
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    seen.push(`${req.method} ${url.pathname}`)
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/torrents/addMagnet') {
      res.end(JSON.stringify({ id: 'rd-99' }))
      return
    }
    if (url.pathname === '/torrents/info/rd-99') {
      res.end(
        JSON.stringify({
          id: 'rd-99',
          status: 'downloaded',
          files: [{ id: 1, path: '/Movie.2025.mkv', bytes: 2_000_000_000 }],
          links: ['https://hoster.example.invalid/l/1']
        })
      )
      return
    }
    if (url.pathname === '/torrents/selectFiles/rd-99') {
      res.statusCode = 204
      res.end()
      return
    }
    if (url.pathname === '/unrestrict/link') {
      res.end(
        JSON.stringify({
          download: 'https://cdn.example.invalid/rd/movie.mkv',
          filename: 'Movie.2025.mkv',
          filesize: 2_000_000_000
        })
      )
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ error: 'not found' }))
  })
  server.on('connection', () => {
    connections += 1
  })
  const port = await listenServer(server)
  const providers = [
    {
      id: 'rd',
      type: 'realdebrid',
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}`,
      enabled: true
    }
  ]

  try {
    const resolved = await resolveWithDebrid(
      providers,
      { infoHash: TEST_HASH, title: 'Movie 2025' },
      {},
      { allowPrivate: true, allowSend: () => true }
    )
    assert.equal(resolved.url, 'https://cdn.example.invalid/rd/movie.mkv')
    assert.equal(seen.length, 5)
    assert.equal(connections, 1, 'all 5 Real-Debrid calls should reuse 1 TCP socket')
  } finally {
    closeDebridAgents()
    await closeServer(server)
  }
})

test('stale keep-alive socket reset recovers once for GET, while fresh socket errors do not retry', async () => {
  closeDebridAgents()
  let connections = 0
  let droppedStale = false
  const seen = []
  const server = createHttpServer((req, res) => {
    if (!droppedStale && req.method === 'GET' && req.url.startsWith('/torrents/mylist')) {
      // Simulate upstream closing a reused idle keep-alive socket before replying to GET.
      droppedStale = true
      req.socket.destroy()
      return
    }
    handleMockTorboxRequest(req, res, seen)
  })
  server.on('connection', () => {
    connections += 1
  })
  const port = await listenServer(server)
  const providers = [
    {
      id: 'tb',
      type: 'torbox',
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}`,
      enabled: true
    }
  ]
  const candidate = { infoHash: TEST_HASH, title: 'Feature Film 2025' }

  try {
    await checkDebridCache(providers, [candidate], { allowPrivate: true, allowSend: () => true })
    assert.equal(connections, 1)

    let resolved = null
    let resolveErr = null
    try {
      resolved = await resolveWithDebrid(
        providers,
        candidate,
        {},
        { allowPrivate: true, allowSend: () => true }
      )
    } catch (err) {
      resolveErr = err
    }
    assert.equal(
      resolveErr,
      null,
      `expected stale keep-alive GET reset to recover: ${resolveErr?.message}`
    )
    assert.equal(droppedStale, true)
    assert.equal(resolved.url, 'https://cdn.example.invalid/torbox/77/3.mkv')
    assert.equal(connections, 2, 'should open 1 fresh socket after stale GET reset and reuse it')
    assert.deepEqual(seen, [
      '/torrents/checkcached',
      '/torrents/createtorrent',
      '/torrents/mylist',
      '/torrents/requestdl'
    ])
  } finally {
    closeDebridAgents()
    await closeServer(server)
  }

  // Fresh (non-reused) socket resets must NOT retry.
  let freshConnections = 0
  const dropServer = createHttpServer((req) => {
    req.socket.destroy()
  })
  dropServer.on('connection', () => {
    freshConnections += 1
  })
  const dropPort = await listenServer(dropServer)
  try {
    const client = createDebridClient(
      { id: 'tb-drop', type: 'torbox', apiKey: 'k', baseUrl: `http://127.0.0.1:${dropPort}` },
      { allowPrivate: true, allowSend: () => true }
    )
    await assert.rejects(() => client.testAccount())
    assert.equal(freshConnections, 1, 'fresh socket failure must not silently retry')
  } finally {
    closeDebridAgents()
    await closeServer(dropServer)
  }
})

test('dropped reused POST does not retry or double-submit createtorrent', async () => {
  closeDebridAgents()
  let connections = 0
  let arrivals = 0
  const seen = []
  const server = createHttpServer((req, res) => {
    if (req.method === 'POST' && req.url === '/torrents/createtorrent') {
      arrivals += 1
      req.resume()
      req.once('end', () => req.socket.destroy())
      return
    }
    handleMockTorboxRequest(req, res, seen)
  })
  server.on('connection', () => {
    connections += 1
  })
  const port = await listenServer(server)
  const providers = [
    {
      id: 'tb',
      type: 'torbox',
      apiKey: 'test-key',
      baseUrl: `http://127.0.0.1:${port}`,
      enabled: true
    }
  ]
  const candidate = { infoHash: TEST_HASH, title: 'Feature Film 2025' }

  try {
    await checkDebridCache(providers, [candidate], { allowPrivate: true, allowSend: () => true })
    assert.equal(connections, 1)

    await assert.rejects(() =>
      resolveWithDebrid(providers, candidate, {}, { allowPrivate: true, allowSend: () => true })
    )
    assert.equal(arrivals, 1, 'dropped POST must arrive exactly once and never auto-retry')
    assert.equal(connections, 1, 'dropped POST must not open a retry connection')
  } finally {
    closeDebridAgents()
    await closeServer(server)
  }
})

test('strict allowPrivate=false pool is isolated from allowPrivate=true pooled sockets at connect lookup', async () => {
  closeDebridAgents()
  const seen = []
  const server = createHttpServer((req, res) => handleMockTorboxRequest(req, res, seen))
  const port = await listenServer(server, null)
  const cfg = {
    id: 'tb',
    type: 'torbox',
    apiKey: 'test-key',
    baseUrl: `http://localhost:${port}`
  }

  try {
    const allowedClient = createDebridClient(cfg, { allowPrivate: true, allowSend: () => true })
    const ok = await allowedClient.testAccount()
    assert.equal(ok.ok, true)
    assert.equal(seen.length, 1)

    const strictClient = createDebridClient(cfg, { allowPrivate: false, allowSend: () => true })
    await assert.rejects(() => strictClient.testAccount(), /Refusing to fetch/)
    assert.equal(
      seen.length,
      1,
      'strict SSRF call to localhost must invoke lookup and not reuse allowPrivate=true socket'
    )
  } finally {
    closeDebridAgents()
    await closeServer(server)
  }
})

test('HTTPS TLS pool reuses one secureConnection across sequential TorBox calls and exits cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-debrid-tls-'))
  const keyPath = join(dir, 'key.pem')
  const certPath = join(dir, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1'
    ],
    { stdio: 'ignore' }
  )

  let tlsConnections = 0
  const seen = []
  const server = createHttpsServer(
    { key: readFileSync(keyPath), cert: readFileSync(certPath) },
    (req, res) => handleMockTorboxRequest(req, res, seen)
  )
  server.on('secureConnection', () => {
    tlsConnections += 1
  })
  const port = await listenServer(server)
  const debridUrl = pathToFileURL(join(process.cwd(), 'src/external/debrid.js')).href
  const childScript = `
    import assert from 'node:assert/strict'
    import { checkDebridCache, resolveWithDebrid } from ${JSON.stringify(debridUrl)}
    const providers = [{ id: 'tb', type: 'torbox', apiKey: 'k', baseUrl: 'https://127.0.0.1:${port}', enabled: true }]
    const candidate = { infoHash: '${TEST_HASH}', title: 'Feature Film 2025' }
    const checked = await checkDebridCache(providers, [candidate], { allowPrivate: true, allowSend: () => true })
    assert.equal(checked[0].cached, true)
    const resolved = await resolveWithDebrid(providers, checked[0], {}, { allowPrivate: true, allowSend: () => true })
    assert.equal(resolved.url, 'https://cdn.example.invalid/torbox/77/3.mkv')
    // Intentionally do NOT call closeDebridAgents() or process.exit(): idle keep-alive sockets must be unref'd.
  `

  try {
    const runErr = await new Promise((resolve) => {
      execFile(
        process.execPath,
        ['--input-type=module', '-e', childScript],
        {
          env: { ...process.env, NODE_EXTRA_CA_CERTS: certPath },
          timeout: 10_000
        },
        (err, _stdout, stderr) => {
          resolve(err ? new Error(stderr || err.message) : null)
        }
      )
    })
    assert.equal(runErr, null, `HTTPS child script failed: ${runErr?.message}`)
    assert.deepEqual(seen, [
      '/torrents/checkcached',
      '/torrents/createtorrent',
      '/torrents/mylist',
      '/torrents/requestdl'
    ])
    assert.equal(tlsConnections, 1, 'all 4 sequential HTTPS TorBox calls should reuse 1 TLS socket')
  } finally {
    await closeServer(server)
    rmSync(dir, { recursive: true, force: true })
  }
})
