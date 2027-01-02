import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { attach as attachStow } from 'bare-stow-protocol'

import { verifyByteSlices, waitFor } from './lib/assertions.mjs'
import { buildSyntheticMkv, createLocalSwarm } from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { startRelay, startTestnet } from './lib/relay-harness.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '../..')
const require = createRequire(import.meta.url)

const BARE_IPC_HARNESS = [
  "import net from 'bare-net'",
  "import env from 'bare-env'",
  "const sock = net.connect(Number(env.PEARTUBE_TEST_IPC_PORT), '127.0.0.1')",
  'Bare.IPC = sock',
  "sock.once('close', () => Bare.exit(0))",
  "sock.once('end', () => Bare.exit(0))",
  'await import(env.PEARTUBE_TEST_WORKER_URL)'
].join('\n')

function createCleanups() {
  const stack = []
  async function run() {
    const errors = []
    while (stack.length) {
      const fn = stack.pop()
      try {
        await fn()
      } catch (err) {
        errors.push(err)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'Cleanup failed')
  }
  return {
    push(fn) {
      stack.push(fn)
    },
    run
  }
}

function resolveBareBinary() {
  try {
    const bin = require('bare-runtime')()
    if (bin && existsSync(bin)) return bin
  } catch (err) {
    void err
  }
  const fallback = join(REPO_ROOT, 'node_modules/.bin/bare')
  if (!existsSync(fallback)) throw new Error(`Bare binary not found at ${fallback}`)
  return fallback
}

async function fetchRangeSlice(url, start, end) {
  const res = await fetch(url, { headers: { range: `bytes=${start}-${end}` } })
  assert.equal(
    res.status,
    206,
    `Expected 206 Partial Content for ${url} [${start}-${end}], got ${res.status}`
  )
  const contentRange = res.headers.get('content-range') || ''
  assert.ok(
    contentRange.startsWith(`bytes ${start}-${end}/`),
    `Unexpected Content-Range: ${contentRange}`
  )
  return Buffer.from(await res.arrayBuffer())
}

async function verifyStreamSlices(streamUrl, expectedBuf) {
  const head = await fetchRangeSlice(streamUrl, 0, 4095)
  verifyByteSlices(head, expectedBuf, 0)
  const midStart = Math.floor(expectedBuf.length / 2)
  const midEnd = midStart + 4095
  const mid = await fetchRangeSlice(streamUrl, midStart, midEnd)
  verifyByteSlices(mid, expectedBuf, midStart)
}

async function httpJson(baseUrl, path, init = {}) {
  const headers = { ...init.headers }
  let body = init.body
  if (body !== undefined && body !== null && typeof body === 'object') {
    body = JSON.stringify(body)
    headers['content-type'] = 'application/json'
  }
  const res = await fetch(`${baseUrl}${path}`, {
    method: init.method || 'GET',
    headers,
    body,
    signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 30_000)
  })
  const text = await res.text()
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = null
    }
  }
  return { status: res.status, headers: res.headers, data, text }
}

async function spawnBareWorklet(extraEnv = {}) {
  const pending = new Map()
  const events = []
  const logs = []
  let nextId = 1
  let socket = null
  let buf = ''

  function failPending(reason) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer)
      reject(new Error(reason))
    }
    pending.clear()
  }

  function handleLine(line) {
    const msg = JSON.parse(line)
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      clearTimeout(entry.timer)
      if (msg.error) entry.reject(new Error(msg.error))
      else entry.resolve(msg.result)
      return
    }
    events.push(msg)
  }

  const server = createTcpServer((conn) => {
    const channel = attachStow(conn)
    socket = channel
    channel.on('data', (chunk) => {
      buf += chunk.toString('utf8')
      for (let idx = buf.indexOf('\n'); idx !== -1; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (line) handleLine(line)
      }
    })
    channel.once('close', () => failPending('Worker IPC closed'))
    conn.once('close', () => failPending('Worker IPC closed'))
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const ipcPort = server.address().port
  const bareBin = resolveBareBinary()
  const workerUrl = pathToFileURL(join(REPO_ROOT, 'worklet/worker.js')).href

  const proc = spawn(bareBin, ['-e', BARE_IPC_HARNESS], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      ...extraEnv,
      PEARTUBE_TEST_IPC_PORT: String(ipcPort),
      PEARTUBE_TEST_WORKER_URL: workerUrl
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  proc.stdout.on('data', (d) => logs.push(d.toString('utf8')))
  proc.stderr.on('data', (d) => logs.push(d.toString('utf8')))

  const exited = new Promise((resolve) =>
    proc.once('exit', (code, signal) => resolve({ code, signal }))
  )

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Bare worklet IPC timed out: ${logs.join('')}`)),
        15_000
      )
      server.once('connection', () => {
        clearTimeout(timer)
        resolve()
      })
      exited.then((e) => {
        clearTimeout(timer)
        reject(new Error(`Bare worklet exited early (${JSON.stringify(e)}): ${logs.join('')}`))
      })
    })
  } catch (err) {
    await new Promise((resolve) => server.close(() => resolve()))
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    throw err
  }

  function call(method, params = {}, timeoutMs = 30_000) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      if (!socket || socket.destroyed) return reject(new Error('Worker IPC not connected'))
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Worker method ${method} timed out`))
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      socket.write(Buffer.from(`${JSON.stringify({ id, method, params })}\n`))
    })
  }

  async function closeCleanly(timeoutMs = 5_000) {
    failPending('Worker shutting down')
    if (socket && !socket.destroyed) {
      socket.end()
      socket.destroy()
    }
    const exitResult = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve(null), timeoutMs))
    ])
    await new Promise((resolve) => server.close(() => resolve()))
    return exitResult
  }

  async function close() {
    failPending('Worker shutting down')
    if (socket && !socket.destroyed) socket.destroy()
    await new Promise((resolve) => server.close(() => resolve()))
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill('SIGTERM')
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      }, 2_000)
      await exited
      clearTimeout(killTimer)
    }
  }

  return { call, events, closeCleanly, close }
}

test(
  'S6.1 Multi-runtime: JS bare relay <-> Rust peartube-relay HTTP /v1/external/*, embedded BitTorrent & PEARTUBE_WEB_DIR parity',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups()
    t.after(() => cleanups.run())

    const webDir = mkdtempSync(join(tmpdir(), 'peartube-e2e-web-'))
    cleanups.push(() => rmSync(webDir, { recursive: true, force: true }))

    const swarm = await createLocalSwarm({ pieceLength: 16384 })
    cleanups.push(() => swarm.close())
    const mkv = buildSyntheticMkv(128 * 1024, 42)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p.BluRay.x264',
      files: [{ path: 'The.Matrix.1999.1080p.BluRay.x264.mkv', data: mkv }]
    })

    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    eco.setTorrents([
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay.x264',
        filename: 'The.Matrix.1999.1080p.BluRay.x264.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 25,
        trackers: [swarm.trackerUrl]
      }
    ])

    const jsRelay = await startRelay({
      runtime: 'js',
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => jsRelay.close())

    // Stage PEARTUBE_WEB_DIR from the running JS relay's GET / + web/assets/* (opaque-box).
    const jsPageRes = await fetch(`${jsRelay.url}/`)
    assert.equal(jsPageRes.status, 200)
    const jsHtml = await jsPageRes.text()
    cpSync(join(REPO_ROOT, 'web/assets'), webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), jsHtml, 'utf8')

    const rustRelay = await startRelay({
      runtime: 'rust',
      cinemetaUrl: `${eco.baseUrl}/cinemeta`,
      env: { PEARTUBE_WEB_DIR: webDir }
    })
    cleanups.push(() => rustRelay.close())

    for (const relay of [jsRelay, rustRelay]) {
      const rootRes = await fetch(`${relay.url}/`)
      assert.equal(rootRes.status, 200)
      assert.equal(rootRes.headers.get('cross-origin-opener-policy'), 'same-origin')
      assert.equal(rootRes.headers.get('cross-origin-embedder-policy'), 'credentialless')
      assert.equal(await rootRes.text(), jsHtml, `${relay.runtime} / HTML must match JS relay`)

      for (const asset of ['/web/player-worker.js', '/web/peartube_web.wasm']) {
        const assetRes = await fetch(`${relay.url}${asset}`)
        assert.equal(assetRes.status, 200, `${relay.runtime} ${asset} failed`)
        assert.equal(assetRes.headers.get('cross-origin-opener-policy'), 'same-origin')
        assert.equal(assetRes.headers.get('cross-origin-embedder-policy'), 'credentialless')
      }

      const cfgRes = await relay.apiJson('/v1/external/config')
      assert.equal(cfgRes.status, 200)
      assert.equal(
        cfgRes.data.capabilities?.torrent?.available,
        true,
        `${relay.runtime}: torrent.available`
      )
      assert.equal(
        cfgRes.data.capabilities?.torrent?.mode,
        'embedded',
        `${relay.runtime}: torrent.mode`
      )

      const putRes = await relay.apiJson('/v1/external/config', {
        method: 'PUT',
        body: {
          shareMagnetIndex: true,
          torrent: { enabled: true },
          indexers: [
            { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
          ]
        }
      })
      assert.equal(putRes.status, 200)

      const searchRes = await relay.apiJson('/v1/external/search', {
        method: 'POST',
        body: {
          id: 'imdb:tt0133093',
          imdbId: 'tt0133093',
          type: 'movie',
          title: 'The Matrix',
          year: 1999
        }
      })
      assert.equal(searchRes.status, 200)
      assert.ok(
        searchRes.data.candidates.some((c) => c.infoHash === fixture.infoHash),
        `${relay.runtime} /v1/external/search missing fixture infoHash`
      )

      const playRes = await relay.apiJson('/v1/external/play', {
        method: 'POST',
        body: {
          id: 'imdb:tt0133093',
          imdbId: 'tt0133093',
          type: 'movie',
          title: 'The Matrix',
          year: 1999
        }
      })
      assert.equal(
        playRes.status,
        200,
        `${relay.runtime} /v1/external/play failed: ${playRes.text}`
      )
      assert.ok(playRes.data.streamUrl, `${relay.runtime} play missing streamUrl`)
      const streamUrl = new URL(playRes.data.streamUrl, relay.url).href
      await verifyStreamSlices(streamUrl, mkv)
    }
  }
)

test(
  'S6.2 Multi-runtime: Bidirectional JS Bare Relay <-> Rust peartube-relay P2P magnet-index exchange',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups()
    t.after(() => cleanups.run())

    const testnet = await startTestnet(3)
    cleanups.push(() => testnet.close())

    const swarm = await createLocalSwarm({ pieceLength: 16384 })
    cleanups.push(() => swarm.close())
    const mkvA = buildSyntheticMkv(96 * 1024, 11)
    const mkvB = buildSyntheticMkv(96 * 1024, 22)
    const movieFix = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p.BluRay.x264',
      files: [{ path: 'The.Matrix.1999.1080p.BluRay.x264.mkv', data: mkvA }]
    })
    const epFix = swarm.addTorrentFixture({
      name: 'Breaking.Bad.S01.1080p.WEB-DL',
      files: [
        { path: 'Breaking.Bad.S01E01.mkv', data: mkvB },
        { path: 'Breaking.Bad.S01E02.mkv', data: buildSyntheticMkv(64 * 1024, 33) }
      ]
    })

    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    eco.setTorrents([
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay.x264',
        filename: 'The.Matrix.1999.1080p.BluRay.x264.mkv',
        infoHash: movieFix.infoHash,
        fileIdx: 0,
        sizeBytes: mkvA.length,
        seeders: 20,
        trackers: [swarm.trackerUrl]
      },
      {
        source: 'torznab',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.1080p.WEB-DL',
        filename: 'Breaking.Bad.S01E01.mkv',
        infoHash: epFix.infoHash,
        fileIdx: 0,
        sizeBytes: mkvB.length,
        seeders: 18,
        trackers: [swarm.trackerUrl]
      }
    ])

    const jsRelay = await startRelay({
      runtime: 'js',
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => jsRelay.close())

    const rustRelay = await startRelay({
      runtime: 'rust',
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => rustRelay.close())

    // Direction 1: JS Relay pulls from Stremio -> publishes P2P magnet index -> Rust Relay discovers & streams.
    assert.equal(
      (
        await jsRelay.apiJson('/v1/external/config', {
          method: 'PUT',
          body: {
            shareMagnetIndex: true,
            torrent: { enabled: true },
            indexers: [
              { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
            ]
          }
        })
      ).status,
      200
    )
    assert.equal(
      (
        await rustRelay.apiJson('/v1/external/config', {
          method: 'PUT',
          body: { shareMagnetIndex: true, torrent: { enabled: true }, indexers: [] }
        })
      ).status,
      200
    )

    const jsSeed = await jsRelay.apiJson('/v1/external/search', {
      method: 'POST',
      body: {
        id: 'imdb:tt0133093',
        imdbId: 'tt0133093',
        type: 'movie',
        title: 'The Matrix',
        year: 1999
      }
    })
    assert.equal(jsSeed.status, 200)
    assert.ok(jsSeed.data.candidates.some((c) => c.infoHash === movieFix.infoHash))

    eco.resetCounts()
    const rustFound = await waitFor(
      async () => {
        const res = await rustRelay.apiJson('/v1/external/search', {
          method: 'POST',
          body: {
            id: 'imdb:tt0133093',
            imdbId: 'tt0133093',
            type: 'movie',
            title: 'The Matrix',
            year: 1999
          }
        })
        if (res.status !== 200) return null
        return res.data.candidates.find((c) => c.infoHash === movieFix.infoHash) || null
      },
      {
        timeoutMs: 30_000,
        intervalMs: 500,
        label: 'Rust relay discovering JS-published magnet over P2P'
      }
    )
    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.ok(
      (rustFound.indexers || []).includes('PearTube P2P') || rustFound.sourceKind === 'p2p-magnet'
    )

    const rustPlay = await rustRelay.apiJson('/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: rustFound.id }
    })
    assert.equal(rustPlay.status, 200, rustPlay.text)
    await verifyStreamSlices(new URL(rustPlay.data.streamUrl, rustRelay.url).href, mkvA)

    // Direction 2: Rust Relay pulls from Torznab -> publishes P2P magnet index -> JS Relay discovers & streams.
    assert.equal(
      (
        await jsRelay.apiJson('/v1/external/config', {
          method: 'PUT',
          body: { shareMagnetIndex: true, torrent: { enabled: true }, indexers: [] }
        })
      ).status,
      200
    )
    assert.equal(
      (
        await rustRelay.apiJson('/v1/external/config', {
          method: 'PUT',
          body: {
            shareMagnetIndex: true,
            torrent: { enabled: true },
            indexers: [
              {
                type: 'torznab',
                name: 'MockTorznab',
                url: `${eco.baseUrl}/torznab`,
                apiKey: 'k',
                enabled: true
              }
            ]
          }
        })
      ).status,
      200
    )

    const rustSeed = await rustRelay.apiJson('/v1/external/search', {
      method: 'POST',
      body: {
        id: 'imdb:tt0903747:s01e01',
        imdbId: 'tt0903747',
        type: 'series',
        title: 'Breaking Bad',
        season: 1,
        episode: 1
      }
    })
    assert.equal(rustSeed.status, 200)
    assert.ok(rustSeed.data.candidates.some((c) => c.infoHash === epFix.infoHash))

    eco.resetCounts()
    const jsFound = await waitFor(
      async () => {
        const res = await jsRelay.apiJson('/v1/external/search', {
          method: 'POST',
          body: {
            id: 'imdb:tt0903747:s01e01',
            imdbId: 'tt0903747',
            type: 'series',
            title: 'Breaking Bad',
            season: 1,
            episode: 1
          }
        })
        if (res.status !== 200) return null
        return res.data.candidates.find((c) => c.infoHash === epFix.infoHash) || null
      },
      {
        timeoutMs: 30_000,
        intervalMs: 500,
        label: 'JS relay discovering Rust-published magnet over P2P'
      }
    )
    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.ok(
      (jsFound.indexers || []).includes('PearTube P2P') || jsFound.sourceKind === 'p2p-magnet'
    )

    const jsPlay = await jsRelay.apiJson('/v1/external/resolve', {
      method: 'POST',
      body: { candidateId: jsFound.id }
    })
    assert.equal(jsPlay.status, 200, jsPlay.text)
    await verifyStreamSlices(new URL(jsPlay.data.streamUrl, jsRelay.url).href, mkvB)
  }
)

test(
  'S6.3 Multi-runtime: BareKit worklet (worklet/worker.js) Bare.IPC runtime, embedded BitTorrent & clean exit',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups()
    t.after(() => cleanups.run())

    const workDir = mkdtempSync(join(tmpdir(), 'peartube-e2e-worklet-'))
    cleanups.push(() => rmSync(workDir, { recursive: true, force: true }))

    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())

    const swarm = await createLocalSwarm({ pieceLength: 16384 })
    cleanups.push(() => swarm.close())
    const mkv = buildSyntheticMkv(96 * 1024, 77)
    const fixture = swarm.addTorrentFixture({
      name: 'The.Matrix.1999.1080p.BluRay.x264',
      files: [{ path: 'The.Matrix.1999.1080p.BluRay.x264.mkv', data: mkv }]
    })

    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    eco.setTorrents([
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p.BluRay.x264',
        filename: 'The.Matrix.1999.1080p.BluRay.x264.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 15,
        trackers: [swarm.trackerUrl]
      }
    ])

    const worker = await spawnBareWorklet({
      PEARTUBE_ALLOW_PRIVATE_URLS: '1',
      PEARTUBE_CINEMETA_URL: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => worker.close())

    await worker.call('init', { castStorage: join(workDir, 'cast') })
    const started = await worker.call('start', {
      trackersDir: join(workDir, 'trackers'),
      defaultFolder: 'default',
      settings: {
        bootstrap: testnet.bootstrapList.map((b) => `${b.host}:${b.port}`),
        lanDiscovery: false,
        privateRouting: false,
        p2pOnlyMetadata: true
      }
    })

    assert.match(started.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(started.tracker.length, 64)

    const st = await worker.call('status')
    assert.equal(st.apiUrl, started.apiUrl)
    assert.equal(st.tracker, started.tracker)

    const cfgRes = await httpJson(started.apiUrl, '/v1/external/config')
    assert.equal(cfgRes.status, 200)
    assert.equal(
      cfgRes.data.capabilities?.torrent?.available,
      true,
      'Worklet must expose embedded BitTorrent'
    )
    assert.equal(
      cfgRes.data.capabilities?.torrent?.mode,
      'embedded',
      'Worklet must report embedded mode'
    )

    const putCfg = await httpJson(started.apiUrl, '/v1/external/config', {
      method: 'PUT',
      body: {
        shareMagnetIndex: true,
        torrent: { enabled: true },
        indexers: [
          { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
        ]
      }
    })
    assert.equal(putCfg.status, 200)

    const searchRes = await httpJson(started.apiUrl, '/v1/external/search', {
      method: 'POST',
      body: {
        id: 'imdb:tt0133093',
        imdbId: 'tt0133093',
        type: 'movie',
        title: 'The Matrix',
        year: 1999
      }
    })
    assert.equal(searchRes.status, 200)
    assert.ok(searchRes.data.candidates.some((c) => c.infoHash === fixture.infoHash))

    const playRes = await httpJson(started.apiUrl, '/v1/external/play', {
      method: 'POST',
      body: {
        id: 'imdb:tt0133093',
        imdbId: 'tt0133093',
        type: 'movie',
        title: 'The Matrix',
        year: 1999
      }
    })
    assert.equal(playRes.status, 200, playRes.text)
    await verifyStreamSlices(new URL(playRes.data.streamUrl, started.apiUrl).href, mkv)

    const exitInfo = await worker.closeCleanly(5_000)
    assert.ok(exitInfo !== null, 'Worklet should exit cleanly on IPC socket close')
    assert.equal(exitInfo.code, 0, `Expected clean Bare.exit(0), got ${JSON.stringify(exitInfo)}`)
    assert.equal(exitInfo.signal, null)
  }
)

test(
  'S6.4 Multi-runtime: Client surface parity (desktop/, ios/, android/, native.lock, ui-page.test.js)',
  { timeout: 30_000 },
  () => {
    const lock = JSON.parse(readFileSync(join(REPO_ROOT, 'native.lock'), 'utf8'))
    assert.equal(lock.abiVersion, 1)
    for (const assetKey of ['android-arm64', 'android-arm64-dev', 'darwin-arm64', 'header']) {
      assert.ok(
        lock.assets?.[assetKey]?.file && lock.assets?.[assetKey]?.sha256,
        `native.lock missing asset ${assetKey}`
      )
    }
    for (const target of ['android-tv', 'android-app', 'desktop', 'ios', 'relay']) {
      assert.ok(
        ['js', 'rust'].includes(lock.engine?.[target]),
        `native.lock invalid engine for ${target}`
      )
    }

    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
    assert.ok(
      pkg.dependencies?.['peartube-torrent-bare'],
      'package.json must wire embedded peartube-torrent-bare addon'
    )

    const workletBuild = readFileSync(join(REPO_ROOT, 'worklet/build.mjs'), 'utf8')
    assert.ok(
      workletBuild.includes('worklet/worker.js') && workletBuild.includes('worklet/imports.json')
    )

    // Desktop wiring & /v1/external/* parity.
    const desktopCargo = readFileSync(join(REPO_ROOT, 'desktop/Cargo.toml'), 'utf8')
    assert.ok(desktopCargo.includes('engine-rust = []'))
    const desktopBuild = readFileSync(join(REPO_ROOT, 'desktop/build.rs'), 'utf8')
    assert.ok(
      desktopBuild.includes('CARGO_FEATURE_ENGINE_RUST') && desktopBuild.includes('bare_worklet')
    )
    const desktopBundle = readFileSync(join(REPO_ROOT, 'desktop/bundle.sh'), 'utf8')
    assert.ok(desktopBundle.includes('--engine') && desktopBundle.includes('engine-rust'))
    const desktopWorker = readFileSync(join(REPO_ROOT, 'desktop/src/worker.rs'), 'utf8')
    for (const sym of [
      'pt_abi_version',
      'pt_init',
      'pt_send_line',
      'pt_suspend',
      'pt_resume',
      'pt_shutdown'
    ]) {
      assert.ok(desktopWorker.includes(sym), `desktop/src/worker.rs missing ${sym}`)
    }
    const desktopExt = readFileSync(join(REPO_ROOT, 'desktop/src/external_api.rs'), 'utf8')
    for (const route of [
      '/v1/external/config',
      '/v1/external/search',
      '/v1/external/resolve',
      '/v1/external/play',
      '/v1/external/save'
    ]) {
      assert.ok(desktopExt.includes(route), `desktop/src/external_api.rs missing ${route}`)
    }
    const desktopDtos = readFileSync(join(REPO_ROOT, 'desktop/src/external_dto_gen.rs'), 'utf8')
    for (const field of ['cache_max_mb', 'seeding_enabled', 'share_magnet_index']) {
      assert.ok(
        desktopDtos.includes(`pub ${field}:`),
        `desktop/src/external_dto_gen.rs missing ${field}`
      )
    }

    // iOS wiring & /v1/external/* parity.
    const iosPrepare = readFileSync(join(REPO_ROOT, 'ios/prepare.mjs'), 'utf8')
    assert.ok(iosPrepare.includes('worklet/build.mjs') && iosPrepare.includes('BareKit.framework'))
    const iosEmbed = readFileSync(join(REPO_ROOT, 'ios/embed.sh'), 'utf8')
    assert.ok(iosEmbed.includes('worker.bundle') && iosEmbed.includes('Frameworks/'))
    const iosWorker = readFileSync(join(REPO_ROOT, 'ios/Runtime/Worker.swift'), 'utf8')
    assert.ok(iosWorker.includes('IPC(worklet: worklet)'))
    const iosExt = readFileSync(join(REPO_ROOT, 'ios/App/ExternalStreamingApi.swift'), 'utf8')
    assert.ok(iosExt.includes('v1/external/config'))
    const iosDtos = readFileSync(join(REPO_ROOT, 'ios/App/GeneratedExternalDtos.swift'), 'utf8')
    assert.match(iosDtos, /var mode:\s*String\s*=\s*"disabled"/)
    assert.ok(
      iosDtos.includes('var cacheMaxMb:') && iosDtos.includes('var seedingEnabled:'),
      'iOS must surface embedded torrent config'
    )

    // Android wiring & /v1/external/* parity.
    const androidGradle = readFileSync(join(REPO_ROOT, 'android/app/build.gradle.kts'), 'utf8')
    assert.ok(
      androidGradle.includes('peartube.engine') && androidGradle.includes('registerNativeEngine')
    )
    const androidWorklet = readFileSync(join(REPO_ROOT, 'android/worklet.mjs'), 'utf8')
    assert.ok(androidWorklet.includes('build.mjs') && androidWorklet.includes('android-arm64'))
    const androidJni = readFileSync(join(REPO_ROOT, 'android/jni/peartube_jni.c'), 'utf8')
    for (const sym of [
      'pt_abi_version',
      'pt_init',
      'pt_send_line',
      'pt_suspend',
      'pt_resume',
      'pt_shutdown'
    ]) {
      assert.ok(androidJni.includes(sym), `android/jni/peartube_jni.c missing ${sym}`)
    }
    const androidBridge = readFileSync(
      join(REPO_ROOT, 'android/app/src/main/kotlin/com/peartube/shared/EngineBridge.kt'),
      'utf8'
    )
    assert.ok(androidBridge.includes('EngineTransport'))
    const androidIpc = readFileSync(
      join(REPO_ROOT, 'android/app/src/main/kotlin/com/peartube/shared/IpcTransport.kt'),
      'utf8'
    )
    assert.ok(androidIpc.includes('EngineTransport'))
    const androidNative = readFileSync(
      join(REPO_ROOT, 'android/app/src/main/kotlin/com/peartube/shared/NativeTransport.kt'),
      'utf8'
    )
    assert.ok(androidNative.includes('EngineTransport'))
    const androidExt = readFileSync(
      join(REPO_ROOT, 'android/app/src/main/kotlin/com/peartube/app/ExternalStreamingApi.kt'),
      'utf8'
    )
    assert.ok(androidExt.includes('/v1/external/'))
    const androidDtos = readFileSync(
      join(REPO_ROOT, 'android/app/src/main/kotlin/com/peartube/shared/GeneratedExternalDtos.kt'),
      'utf8'
    )
    assert.match(
      androidDtos,
      /mode = extCleanString\(json, "mode"\)\.ifBlank \{[^\n]*"embedded" else "disabled"/
    )
    assert.ok(
      androidDtos.includes('val cacheMaxMb:') && androidDtos.includes('val seedingEnabled:'),
      'Android must surface embedded torrent config'
    )

    // Confirm single-file UI bundling consistency (src/ui.js + web/assets/*).
    execFileSync(process.execPath, ['--test', join(REPO_ROOT, 'test/ui-page.test.js')], {
      cwd: REPO_ROOT,
      stdio: 'pipe'
    })
  }
)
