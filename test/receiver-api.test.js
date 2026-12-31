import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createTcpServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { attach as attachStow } from 'bare-stow-protocol'
import createTestnet from 'hyperdht/testnet.js'
import { createCastController, receiverKeyPair } from '../src/cast.js'
import { createNode } from '../src/index.js'
import { deriveIdentityFromSeed, mnemonicToMasterSeed } from '../src/mnemonic.js'
import { openPeerApi } from '../src/peer-api.js'

const ROOT = new URL('..', import.meta.url).pathname
const BARE_BIN = join(ROOT, 'node_modules/.bin/bare')
const WORKER_URL = new URL('../worklet/worker.js', import.meta.url).href
const TEST_MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'

const BARE_HARNESS = [
  "import net from 'bare-net'",
  "import env from 'bare-env'",
  "const sock = net.connect(Number(env.PEARTUBE_TEST_IPC_PORT), '127.0.0.1')",
  'Bare.IPC = sock',
  "sock.once('close', () => Bare.exit(0))",
  "sock.once('end', () => Bare.exit(0))",
  'await import(env.PEARTUBE_TEST_WORKER_URL)'
].join('\n')

function reqJson(baseUrl, path, { method = 'GET', headers = {}, body } = {}) {
  const u = new URL(path, baseUrl)
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers }
    let payload = null
    if (body !== undefined) {
      payload = JSON.stringify(body)
      if (!reqHeaders['content-type']) reqHeaders['content-type'] = 'application/json'
      reqHeaders['content-length'] = String(Buffer.byteLength(payload))
    }
    const req = httpRequest(
      {
        host: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.once('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          let json = null
          try {
            json = text ? JSON.parse(text) : null
          } catch {
            json = { raw: text }
          }
          resolve({ status: res.statusCode, json, text })
        })
        res.once('error', reject)
      }
    )
    req.once('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 100, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function spawnBareWorker(extraEnv = {}) {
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

  function handleMessage(msg) {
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
        if (!line) continue
        handleMessage(JSON.parse(line))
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

  const proc = spawn(BARE_BIN, ['-e', BARE_HARNESS], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...extraEnv,
      PEARTUBE_TEST_IPC_PORT: String(ipcPort),
      PEARTUBE_TEST_WORKER_URL: WORKER_URL
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  proc.stdout.on('data', (d) => logs.push(d.toString('utf8')))
  proc.stderr.on('data', (d) => logs.push(d.toString('utf8')))

  const exited = new Promise((resolve) =>
    proc.once('exit', (code, signal) => resolve({ code, signal }))
  )

  await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Bare worker IPC timed out: ${logs.join('')}`)),
      15_000
    )
    server.once('connection', () => {
      clearTimeout(timer)
      resolve()
    })
    exited.then((e) => {
      clearTimeout(timer)
      reject(new Error(`Bare worker exited early (${JSON.stringify(e)}): ${logs.join('')}`))
    })
  })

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

  return { call, events, close }
}

// prettier-ignore
test('receiverStart starts openPeerApi, returns apiUrl, serves /v1/external/* + /v1/catalog/*, and enforces owner guard', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-api-'))
  const castStorage = join(dir, 'cast')
  const peerStorage = join(dir, 'peer')
  const worker = await spawnBareWorker()
  t.after(async () => {
    await worker.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await worker.call('init', { castStorage })
  const rec = await worker.call('receiverStart', {
    peerStorage,
    name: 'Living Room TV',
    openAuth: false,
    settings: { lanDiscovery: false }
  })

  const expectedPk = Buffer.from(receiverKeyPair(castStorage).publicKey).toString('hex')
  assert.match(rec.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(rec.name, 'Living Room TV')
  assert.equal(rec.publicKey, expectedPk)
  assert.equal(rec.authRequired, true)
  assert.equal(rec.pairCode.length, 6)
  assert.ok(rec.pairingUri.startsWith('peartube://receiver/'))

  const st = await worker.call('status')
  assert.equal(st.apiUrl, rec.apiUrl)
  assert.equal(st.tracker.length, 64)

  const castSt = await worker.call('castStatus')
  assert.ok(castSt.receiverMode)
  assert.equal(castSt.receiverMode.publicKey, expectedPk)
  assert.equal(castSt.receiverMode.pairingUri, rec.pairingUri)
  assert.equal(castSt.receiverMode.state.status, 'idle')

  const apiPort = new URL(rec.apiUrl).port
  const httpStatus = await reqJson(rec.apiUrl, '/v1/status')
  assert.equal(httpStatus.status, 200)
  assert.equal(httpStatus.json.apiUrl, rec.apiUrl)
  assert.equal(httpStatus.json.tracker, st.tracker)

  const extCfg = await reqJson(rec.apiUrl, '/v1/external/config')
  assert.equal(extCfg.status, 200)
  assert.ok(extCfg.json.capabilities)
  assert.ok(Array.isArray(extCfg.json.debrid))
  assert.ok(Array.isArray(extCfg.json.indexers))

  const putCfg = await reqJson(rec.apiUrl, '/v1/external/config', {
    method: 'PUT',
    body: { ranking: { maxResolution: '1080p', preferHdr: false } }
  })
  assert.equal(putCfg.status, 200)
  assert.equal(putCfg.json.ranking.maxResolution, '1080p')
  if (process.platform !== 'win32') {
    const extCfgPath = join(castStorage, 'external-providers.json')
    assert.equal(existsSync(extCfgPath), true)
    assert.equal(statSync(extCfgPath).mode & 0o777, 0o600)
  }

  // Owner guard blocks DNS-rebinding Host and cross-origin reads on /v1/external/config.
  const rebound = await reqJson(rec.apiUrl, '/v1/external/config', {
    headers: { host: `attacker.example:${apiPort}`, origin: `http://attacker.example:${apiPort}` }
  })
  assert.equal(rebound.status, 403)
  const crossOrigin = await reqJson(rec.apiUrl, '/v1/external/config', {
    headers: { origin: 'http://evil.example' }
  })
  assert.equal(crossOrigin.status, 403)

  // Keep test deterministic offline: switch metadata to P2P-only and verify /v1/catalog/browse + /v1/catalog/title.
  const setP2pMeta = await reqJson(rec.apiUrl, '/v1/settings', {
    method: 'PUT',
    body: { p2pOnlyMetadata: true }
  })
  assert.equal(setP2pMeta.status, 200, setP2pMeta.text)

  const browse = await reqJson(rec.apiUrl, '/v1/catalog/browse?type=movie&list=top')
  assert.equal(browse.status, 200, browse.text)
  assert.ok(Array.isArray(browse.json.items))
  assert.equal(browse.json.source, 'p2p-only')

  const badTitle = await reqJson(rec.apiUrl, '/v1/catalog/title/invalid-id')
  assert.equal(badTitle.status, 400)
})

// prettier-ignore
test('receiverStart applies settings when !node and dispatches receiverCommand + receiverReportState', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-cmd-'))
  const castStorage = join(dir, 'cast')
  const peerStorage = join(dir, 'peer')
  const testnet = await createTestnet(3)
  const sender = await createNode({ storage: join(dir, 'sender'), bootstrap: testnet.bootstrap })
  const cast = createCastController({ storage: join(dir, 'sender-cast'), getNode: () => sender })
  const worker = await spawnBareWorker()

  t.after(async () => {
    await cast.close()
    await sender.close()
    await worker.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })

  await worker.call('init', { castStorage })
  const bootstrap = testnet.bootstrap.map(b => `${b.host}:${b.port}`)
  const rec = await worker.call('receiverStart', {
    peerStorage,
    name: 'Configured TV',
    openAuth: false,
    settings: { bootstrap, lanDiscovery: false, privateRouting: false, cacheMaxGb: 6, p2pOnlyMetadata: true }
  })

  assert.match(rec.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  const st = await worker.call('status')
  assert.equal(st.apiUrl, rec.apiUrl)
  assert.equal(st.cacheMaxBytes, 6 * 1e9)

  const media = Buffer.alloc(64 * 1024, 0x2a)
  const published = await sender.publish({ id: 'imdb:tt0133093', title: 'TV Cast Test' }, Readable.from([media]))
  const paired = await cast.pairReceiver({ uri: rec.pairingUri })
  await cast.castPlay({ receiverId: paired.id, key: published.key, startPositionMs: 2500 })

  const cmdEvt = await waitFor(
    () => worker.events.find(e => e.event === 'receiverCommand' && e.command?.action === 'load'),
    { label: 'receiverCommand load event' }
  )
  assert.equal(cmdEvt.command.startPositionMs, 2500)
  assert.ok(cmdEvt.command.streamUrl.startsWith('http://127.0.0.1:'))

  await worker.call('receiverReportState', {
    state: { playing: true, buffering: false, positionMs: 4200, durationMs: 60_000 }
  })
  const castSt = await worker.call('castStatus')
  assert.equal(castSt.receiverMode.state.playing, true)
  assert.equal(castSt.receiverMode.state.positionMs, 4200)
})

// prettier-ignore
test('a receiverStart on an open node changes the cap that it names, and no other', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-cap-'))
  const worker = await spawnBareWorker()
  t.after(async () => {
    await worker.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await worker.call('init', { castStorage: join(dir, 'cast') })
  const start = (settings) =>
    worker.call('receiverStart', {
      peerStorage: join(dir, 'peer'),
      settings: { bootstrap: [], lanDiscovery: false, ...settings }
    })
  const cap = async () => (await worker.call('status')).cacheMaxBytes
  const { apiUrl } = await start({ cacheMaxGb: 20 })
  const torrent = { cacheMaxMb: 8192 }
  const put = await reqJson(apiUrl, '/v1/external/config', { method: 'PUT', body: { torrent } })
  assert.equal(put.status, 200)
  const engineMb = async () =>
    (await reqJson(apiUrl, '/v1/external/config')).json.capabilities.torrent.cacheMaxBytes / 1024 ** 2

  await t.test('settings without a cap keep 20 GB', async () => {
    await start({})
    assert.equal(await cap(), 20 * 1e9)
  })
  await t.test('settings without a cap keep Unlimited', async () => {
    await worker.call('setCacheMax', { maxBytes: 0 })
    await start({})
    assert.equal(await cap(), 0)
  })
  await t.test('the cap reaches the torrent engine', async () => {
    assert.equal(await engineMb(), 8192)
    await start({ cacheMaxGb: 6 })
    assert.equal(await cap(), 6 * 1e9)
    assert.equal(await engineMb(), Math.floor(3e9 / 1024 ** 2))
  })
})

// prettier-ignore
test('start({ useReceiverKey: true }) followed by receiverStart preserves receiverKeyPair, node, and apiUrl', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-reopen-'))
  const castStorage = join(dir, 'cast')
  const peerStorage = join(dir, 'peer')
  const trackersDir = join(dir, 'trackers')
  const worker = await spawnBareWorker()

  t.after(async () => {
    await worker.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const expectedPk = Buffer.from(receiverKeyPair(castStorage).publicKey).toString('hex')
  await worker.call('init', { castStorage })

  // Initial TV boot before account pairing.
  const firstRec = await worker.call('receiverStart', {
    peerStorage,
    name: 'Bedroom TV',
    openAuth: true
  })
  assert.equal(firstRec.publicKey, expectedPk)
  assert.match(firstRec.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  const firstTracker = (await worker.call('status')).tracker

  // Account linking / reopen with useReceiverKey: true, followed by receiverStart.
  const started = await worker.call('start', {
    trackersDir,
    defaultFolder: 'default',
    settings: { bootstrap: [], lanDiscovery: false, mnemonic: TEST_MNEMONIC, p2pOnlyMetadata: true },
    useReceiverKey: true
  })
  assert.match(started.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.notEqual(started.tracker, firstTracker)

  const secondRec = await worker.call('receiverStart', {
    peerStorage,
    name: 'Paired Bedroom TV',
    openAuth: false
  })
  assert.equal(secondRec.apiUrl, started.apiUrl)
  assert.equal(secondRec.publicKey, expectedPk)
  assert.equal(secondRec.name, 'Paired Bedroom TV')
  assert.equal(secondRec.authRequired, true)

  const stAfter = await worker.call('status')
  assert.equal(stAfter.tracker, started.tracker)
  assert.equal(stAfter.apiUrl, started.apiUrl)

  const castAfter = await worker.call('castStatus')
  assert.ok(castAfter.receiverMode)
  assert.equal(castAfter.receiverMode.publicKey, expectedPk)

  const cfg = await reqJson(secondRec.apiUrl, '/v1/external/config')
  assert.equal(cfg.status, 200)
  const browse = await reqJson(secondRec.apiUrl, '/v1/catalog/browse?type=movie&list=top')
  assert.equal(browse.status, 200, browse.text)
  assert.ok(Array.isArray(browse.json.items))
  assert.equal(browse.json.source, 'p2p-only')
})

// prettier-ignore
test('start({ masterSeed, useReceiverKey: true }) joins paired channel in linked storage and receiverStart preserves receiverKeyPair + apiUrl', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-seed-'))
  const castStorage = join(dir, 'cast')
  const peerStorage = join(dir, 'peer')
  const trackersDir = join(dir, 'trackers')
  const worker = await spawnBareWorker()

  t.after(async () => {
    await worker.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const expectedPk = Buffer.from(receiverKeyPair(castStorage).publicKey).toString('hex')
  const masterSeed = mnemonicToMasterSeed(TEST_MNEMONIC).toString('hex')
  const expectedChannelKey = deriveIdentityFromSeed(masterSeed).channelKey

  await worker.call('init', { castStorage })
  const started = await worker.call('start', {
    trackersDir,
    defaultFolder: 'default',
    settings: { bootstrap: [], lanDiscovery: false, p2pOnlyMetadata: true },
    masterSeed,
    useReceiverKey: true
  })
  assert.match(started.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(started.tracker, expectedChannelKey)
  assert.notEqual(started.writer, expectedChannelKey)
  assert.equal(existsSync(join(trackersDir, 'default', 'identity.json')), true)
  assert.equal(existsSync(join(trackersDir, 'linked')), false)
  const linkedIdentity = JSON.parse(readFileSync(join(trackersDir, 'default', 'identity.json'), 'utf8'))
  assert.equal(linkedIdentity.masterSeed, masterSeed)
  assert.ok(!linkedIdentity.founded)

  const rec = await worker.call('receiverStart', {
    peerStorage,
    name: 'MasterSeed TV',
    openAuth: false
  })
  assert.equal(rec.apiUrl, started.apiUrl)
  assert.equal(rec.publicKey, expectedPk)
  assert.equal(rec.name, 'MasterSeed TV')

  const st = await worker.call('status')
  assert.equal(st.apiUrl, started.apiUrl)
  assert.equal(st.tracker, expectedChannelKey)

  const castSt = await worker.call('castStatus')
  assert.ok(castSt.receiverMode)
  assert.equal(castSt.receiverMode.publicKey, expectedPk)

  const cfg = await reqJson(rec.apiUrl, '/v1/external/config')
  assert.equal(cfg.status, 200)
  const browse = await reqJson(rec.apiUrl, '/v1/catalog/browse?type=movie&list=top')
  assert.equal(browse.status, 200, browse.text)
  assert.equal(browse.json.source, 'p2p-only')
})

// prettier-ignore
test('receiverStart validates init and settings before tearing down running receiver or mutating peerStorage', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-order-'))
  const castStorage = join(dir, 'cast')
  const peerA = join(dir, 'peer-a')
  const peerB = join(dir, 'peer-b')
  const worker = await spawnBareWorker()

  t.after(async () => {
    await worker.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await assert.rejects(
    worker.call('receiverStart', { peerStorage: peerA }),
    /init with its cast storage first/
  )

  await worker.call('init', { castStorage })
  const recDefault = await worker.call('receiverStart', {
    peerStorage: null,
    name: 'Default Storage TV',
    openAuth: false,
    settings: { bootstrap: [], lanDiscovery: false, p2pOnlyMetadata: true }
  })
  assert.match(recDefault.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  const putDefault = await reqJson(recDefault.apiUrl, '/v1/external/config', {
    method: 'PUT',
    body: { ranking: { preferHdr: false } }
  })
  assert.equal(putDefault.status, 200)
  assert.equal(existsSync(join(castStorage, 'external-providers.json')), true)
  assert.equal(existsSync(join(peerA, 'external-providers.json')), false)

  const recA = await worker.call('receiverStart', {
    peerStorage: peerA,
    name: 'Storage A TV',
    openAuth: false,
    settings: { bootstrap: [], lanDiscovery: false, p2pOnlyMetadata: true }
  })
  assert.match(recA.apiUrl, /^http:\/\/127\.0\.0\.1:\d+$/)
  const putA = await reqJson(recA.apiUrl, '/v1/external/config', {
    method: 'PUT',
    body: { ranking: { maxResolution: '1080p', preferHdr: false } }
  })
  assert.equal(putA.status, 200)
  assert.equal(existsSync(join(castStorage, 'external-providers.json')), true)
  assert.equal(existsSync(join(peerA, 'external-providers.json')), false)

  await assert.rejects(
    worker.call('receiverStart', {
      peerStorage: peerB,
      settings: { mnemonic: 'invalid mnemonic phrase', lanDiscovery: false }
    }),
    /Recovery phrase must be 12 or 24 English recovery words/
  )

  const stAfter = await worker.call('status')
  assert.equal(stAfter.apiUrl, recA.apiUrl)
  const castAfter = await worker.call('castStatus')
  assert.equal(castAfter.receiverMode.state.status, 'idle')

  const cfgAfter = await reqJson(recA.apiUrl, '/v1/external/config')
  assert.equal(cfgAfter.status, 200)
  assert.equal(cfgAfter.json.ranking.maxResolution, '1080p')
  assert.equal(cfgAfter.json.ranking.preferHdr, false)
  assert.equal(existsSync(peerB), false)
})

async function startExternalMockServers() {
  const mediaBytes = Buffer.alloc(64 * 1024, 0x33)
  mediaBytes.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01], 0)
  const infoHash = 'a'.repeat(40)
  let httpUrl = ''

  const httpSrv = createHttpServer((req, res) => {
    const u = new URL(req.url, httpUrl)
    const p = u.pathname
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (p === '/rd/user') {
      if (req.headers.authorization !== 'Bearer rd-tok')
        return sendJson(401, { error: 'bad_token' })
      return sendJson(200, { username: 'rd-tester', type: 'premium' })
    }
    if (p === '/rd/torrents/addMagnet') return sendJson(201, { id: 'rd-job-1' })
    if (p === '/rd/torrents/selectFiles/rd-job-1') {
      res.writeHead(204)
      res.end()
      return
    }
    if (p === '/rd/torrents/info/rd-job-1') {
      return sendJson(200, {
        id: 'rd-job-1',
        status: 'downloaded',
        files: [{ id: 1, path: '/The.Matrix.1999.1080p.mkv', bytes: mediaBytes.length }],
        links: ['https://real-debrid.example/d/LINK1']
      })
    }
    if (p === '/rd/unrestrict/link') {
      return sendJson(200, {
        download: `${httpUrl}/media/clip.mkv`,
        filename: 'The.Matrix.1999.1080p.mkv',
        filesize: mediaBytes.length
      })
    }
    if (p === '/stremio/manifest.json')
      return sendJson(200, { id: 'mock.stremio', name: 'MockStremio', version: '1.0.0' })
    if (p === '/torznab') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      if (u.searchParams.get('t') === 'caps') {
        res.end('<caps><searching><movie-search available="yes"/></searching></caps>')
        return
      }
      res.end(
        `<rss><channel><item><title>The.Matrix.1999.1080p.mkv</title><torznab:attr name="infohash" value="${infoHash}"/><torznab:attr name="seeders" value="20"/><torznab:attr name="size" value="${mediaBytes.length}"/></item></channel></rss>`
      )
      return
    }
    if (p === '/torrent/echo') return sendJson(200, { ok: true })
    if (p === '/relay/v1/status') return sendJson(200, { tracker: '1'.repeat(64) })
    if (p === '/media/clip.mkv') {
      const range = req.headers.range
      if (range) {
        const m = /bytes=(\d+)-(\d*)/.exec(range)
        const start = m ? Number(m[1]) : 0
        const end =
          m && m[2] ? Math.min(mediaBytes.length - 1, Number(m[2])) : mediaBytes.length - 1
        const slice = mediaBytes.subarray(start, end + 1)
        res.writeHead(206, {
          'content-type': 'video/x-matroska',
          'accept-ranges': 'bytes',
          'content-range': `bytes ${start}-${end}/${mediaBytes.length}`,
          'content-length': String(slice.length)
        })
        res.end(req.method === 'HEAD' ? undefined : slice)
        return
      }
      res.writeHead(200, {
        'content-type': 'video/x-matroska',
        'accept-ranges': 'bytes',
        'content-length': String(mediaBytes.length)
      })
      res.end(req.method === 'HEAD' ? undefined : mediaBytes)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve, reject) => {
    httpSrv.once('error', reject)
    httpSrv.listen(0, '127.0.0.1', resolve)
  })
  httpUrl = `http://127.0.0.1:${httpSrv.address().port}`

  const nntpSrv = createTcpServer((sock) => {
    sock.write('200 MockNNTP ready\r\n')
    let buf = ''
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1')
      for (let idx = buf.indexOf('\r\n'); idx !== -1; idx = buf.indexOf('\r\n')) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        if (line.startsWith('AUTHINFO USER ')) sock.write('381 Pass required\r\n')
        else if (line.startsWith('AUTHINFO PASS ')) sock.write('281 Auth ok\r\n')
        else if (line === 'QUIT') {
          sock.write('205 Bye\r\n')
          sock.end()
        } else sock.write('500 Unknown\r\n')
      }
    })
  })
  await new Promise((resolve, reject) => {
    nntpSrv.once('error', reject)
    nntpSrv.listen(0, '127.0.0.1', resolve)
  })
  const nntpPort = nntpSrv.address().port

  return {
    httpUrl,
    nntpPort,
    close: () =>
      Promise.all([
        new Promise((resolve) => httpSrv.close(() => resolve())),
        new Promise((resolve) => nntpSrv.close(() => resolve()))
      ])
  }
}

// prettier-ignore
test('receiverStart allows loopback provider tests for all 5 kinds while refusing 169.254.169.254', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-ext-test-'))
  const mocks = await startExternalMockServers()
  const worker = await spawnBareWorker({ PEARTUBE_ALLOW_PRIVATE_URLS: '0' })

  t.after(async () => {
    await worker.close()
    await mocks.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await worker.call('init', { castStorage: join(dir, 'cast') })
  const rec = await worker.call('receiverStart', {
    peerStorage: join(dir, 'peer'),
    name: 'Provider Test TV',
    openAuth: false,
    settings: { bootstrap: [], lanDiscovery: false, p2pOnlyMetadata: true }
  })

  const putCfg = await reqJson(rec.apiUrl, '/v1/external/config', {
    method: 'PUT',
    body: {
      debrid: [{ id: 'rd1', type: 'realdebrid', name: 'RD', apiKey: 'rd-tok', baseUrl: `${mocks.httpUrl}/rd` }],
      indexers: [{ id: 'ix1', type: 'stremio', name: 'MockStremio', url: `${mocks.httpUrl}/stremio` }],
      usenet: { servers: [{ id: 'nntp1', name: 'MockNNTP', host: '127.0.0.1', port: mocks.nntpPort, tls: false, username: 'u', password: 'p' }] },
      torrent: { enabled: true, engineUrl: `${mocks.httpUrl}/torrent` },
      homeRelay: { enabled: true, url: `${mocks.httpUrl}/relay`, apiToken: 'relay-tok' }
    }
  })
  assert.equal(putCfg.status, 200, putCfg.text)

  for (const target of [
    { kind: 'debrid', id: 'rd1' },
    { kind: 'indexer', id: 'ix1' },
    { kind: 'usenet', id: 'nntp1' },
    { kind: 'torrent' },
    { kind: 'homeRelay' }
  ]) {
    const res = await reqJson(rec.apiUrl, '/v1/external/test', { method: 'POST', body: target })
    assert.equal(res.status, 200, `Expected 200 for ${target.kind}, got ${res.status}: ${res.text}`)
    assert.equal(res.json.ok, true)
  }

  for (const blocked of [
    { kind: 'debrid', config: { type: 'realdebrid', apiKey: 'k', baseUrl: 'http://169.254.169.254' } },
    { kind: 'indexer', config: { type: 'stremio', url: 'http://169.254.169.254' } },
    { kind: 'torrent', config: { engineUrl: 'http://169.254.169.254:8090' } },
    { kind: 'homeRelay', config: { url: 'http://169.254.169.254:8174' } }
  ]) {
    const res = await reqJson(rec.apiUrl, '/v1/external/test', { method: 'POST', body: blocked })
    assert.equal(res.status, 403, `Expected 403 for link-local ${blocked.kind}, got ${res.status}: ${res.text}`)
    assert.match(res.json.error, /link-local/)
  }
})

// prettier-ignore
test('resolve + save with 16-hex candidateId as id or omitted id falls back to canonical clip:... and completes', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-rec-ext-save-'))
  const mocks = await startExternalMockServers()
  const worker = await spawnBareWorker({ PEARTUBE_ALLOW_PRIVATE_URLS: '0' })

  t.after(async () => {
    await worker.close()
    await mocks.close()
    rmSync(dir, { recursive: true, force: true })
  })

  await worker.call('init', { castStorage: join(dir, 'cast') })
  const rec = await worker.call('receiverStart', {
    peerStorage: join(dir, 'peer'),
    name: 'Save Test TV',
    openAuth: false,
    settings: { bootstrap: [], lanDiscovery: false, p2pOnlyMetadata: true }
  })

  const putCfg = await reqJson(rec.apiUrl, '/v1/external/config', {
    method: 'PUT',
    body: {
      debrid: [{ id: 'rd1', type: 'realdebrid', name: 'RD', apiKey: 'rd-tok', baseUrl: `${mocks.httpUrl}/rd` }],
      indexers: [{ id: 'ix1', type: 'torznab', name: 'MockTorznab', url: `${mocks.httpUrl}/torznab` }]
    }
  })
  assert.equal(putCfg.status, 200, putCfg.text)

  const searchRes = await reqJson(rec.apiUrl, '/v1/external/search', {
    method: 'POST',
    body: { query: 'The Matrix' }
  })
  assert.equal(searchRes.status, 200, searchRes.text)
  assert.ok(searchRes.json.candidates.length >= 1)
  const cand = searchRes.json.candidates[0]
  assert.match(cand.id, /^[0-9a-f]{16}$/)

  const resolved = await reqJson(rec.apiUrl, '/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: cand.id }
  })
  assert.equal(resolved.status, 200, resolved.text)
  assert.ok(resolved.json.token)

  // Case 1: caller passes 16-hex candidateId as `id` (reproducing Desktop HUD Save).
  const saveHex = await reqJson(rec.apiUrl, '/v1/external/save', {
    method: 'POST',
    body: { token: resolved.json.token, id: cand.id, title: cand.title, target: 'local' }
  })
  assert.equal(saveHex.status, 200, saveHex.text)
  assert.match(saveHex.json.id, /^clip:[0-9a-f]{16}$/)
  assert.ok(saveHex.json.job?.jobId)

  const doneHex = await waitFor(async () => {
    const jobsRes = await reqJson(rec.apiUrl, '/v1/jobs')
    const job = (jobsRes.json?.jobs || []).find(j => j.jobId === saveHex.json.job.jobId)
    if (!job) return null
    if (job.status === 'failed') throw new Error(`Save job failed: ${job.error}`)
    return job.status === 'done' ? job : null
  }, { label: 'save job with 16-hex candidateId as id' })
  assert.equal(doneHex.status, 'done')
  assert.equal(doneHex.id, saveHex.json.id)

  // Case 2: caller resolves/saves with omitted `id`.
  const saveOmitted = await reqJson(rec.apiUrl, '/v1/external/save', {
    method: 'POST',
    body: { candidateId: cand.id, title: 'The Matrix Omitted Id', target: 'local' }
  })
  assert.equal(saveOmitted.status, 200, saveOmitted.text)
  assert.match(saveOmitted.json.id, /^clip:[0-9a-f]{16}$/)
  assert.ok(saveOmitted.json.job?.jobId)

  const doneOmitted = await waitFor(async () => {
    const jobsRes = await reqJson(rec.apiUrl, '/v1/jobs')
    const job = (jobsRes.json?.jobs || []).find(j => j.jobId === saveOmitted.json.job.jobId)
    if (!job) return null
    if (job.status === 'failed') throw new Error(`Save job failed: ${job.error}`)
    return job.status === 'done' ? job : null
  }, { label: 'save job with omitted id' })
  assert.equal(doneOmitted.status, 'done')
  assert.equal(doneOmitted.id, saveOmitted.json.id)
})

// prettier-ignore
test('openPeerApi respects PEARTUBE_ALLOW_PRIVATE_URLS when allowPrivateUrls is omitted', { timeout: 60_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-peer-api-env-'))
  const mocks = await startExternalMockServers()
  const prevPrivate = process.env.PEARTUBE_ALLOW_PRIVATE_URLS
  let node = null
  let api = null

  t.after(async () => {
    if (prevPrivate === undefined) delete process.env.PEARTUBE_ALLOW_PRIVATE_URLS
    else process.env.PEARTUBE_ALLOW_PRIVATE_URLS = prevPrivate
    if (api) await api.close()
    if (node) await node.close()
    await mocks.close()
    rmSync(dir, { recursive: true, force: true })
  })

  delete process.env.PEARTUBE_ALLOW_PRIVATE_URLS
  node = await createNode({ storage: dir, join: false, worklet: true })
  api = await openPeerApi({ node, storage: dir, preferredPort: 0 })

  const blocked = await reqJson(api.url, '/v1/external/test', {
    method: 'POST',
    body: { kind: 'homeRelay', config: { url: `${mocks.httpUrl}/relay` } }
  })
  assert.equal(blocked.status, 403)
  assert.match(blocked.json.error, /loopback/)

  await api.close()
  api = null

  process.env.PEARTUBE_ALLOW_PRIVATE_URLS = '1'
  api = await openPeerApi({ node, storage: dir, preferredPort: 0 })

  const allowed = await reqJson(api.url, '/v1/external/test', {
    method: 'POST',
    body: { kind: 'homeRelay', config: { url: `${mocks.httpUrl}/relay` } }
  })
  assert.equal(allowed.status, 200, allowed.text)
  assert.equal(allowed.json.ok, true)
})
