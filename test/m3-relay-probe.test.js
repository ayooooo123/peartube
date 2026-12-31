// Regression tests for M3 Bugs 7, 8, and 9:
// - Bug 7: internal media header probes (x-peartube-probe: 1) never advance blobServer progress or httpViewing
// - Bug 8: Stremio /stream skips remote unplayed entry probes while probing local/held/open entries safely
// - Bug 9: bin/relay.js applies PEARTUBE_CACHE_MAX_GB on startup and across /v1/restart
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import b4a from 'b4a'
import Corestore from 'corestore'
import Hyperblobs from 'hyperblobs'
import { createBlobRangeServer } from '../src/blob-server.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const tmp = (label) => mkdtempSync(join(tmpdir(), `peartube-m3-probe-${label}-`))

function box(type, payload) {
  const buf = Buffer.alloc(8 + payload.length)
  buf.writeUInt32BE(buf.length, 0)
  buf.write(type, 4, 4, 'ascii')
  payload.copy(buf, 8)
  return buf
}

function buildTrailingMoovMp4({ width = 1920, height = 1080, mdatBytes = 128 * 1024 } = {}) {
  const ftyp = box('ftyp', Buffer.from('isom0000isom', 'ascii'))
  const mdat = box('mdat', Buffer.alloc(mdatBytes))
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(10_000, 16)
  const tkhd = Buffer.alloc(84)
  tkhd.writeUInt32BE(width * 65536, 76)
  tkhd.writeUInt32BE(height * 65536, 80)
  const hdlr = Buffer.alloc(24)
  hdlr.write('vide', 8, 4, 'ascii')
  const avc1 = Buffer.alloc(78)
  avc1.writeUInt16BE(width, 24)
  avc1.writeUInt16BE(height, 26)
  const stsd = Buffer.alloc(8 + 8 + avc1.length)
  stsd.writeUInt32BE(1, 4)
  box('avc1', avc1).copy(stsd, 8)
  const stbl = box('stbl', box('stsd', stsd))
  const minf = box('minf', stbl)
  const mdia = box('mdia', Buffer.concat([box('hdlr', hdlr), minf]))
  const trak = box('trak', Buffer.concat([box('tkhd', tkhd), mdia]))
  const moov = box('moov', Buffer.concat([box('mvhd', mvhd), trak]))
  return Buffer.concat([ftyp, mdat, moov])
}

function httpGet(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () =>
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) })
      )
      res.on('error', reject)
    })
    req.on('error', reject)
    req.end()
  })
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createNetServer()
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

test(
  'Bug 7: x-peartube-probe reads isolate progress and head-resolve without blocking playback tracking',
  { timeout: 30_000 },
  async (t) => {
    const dir = tmp('bug7-blob')
    const store = new Corestore(dir)
    await store.ready()
    const core = store.get({ name: 'probe-test' })
    await core.ready()
    const blobs = new Hyperblobs(core)
    const payload = randomBytes(16 * 1024)
    const blob = await blobs.put(payload)
    const resolveCalls = []
    const srv = createBlobRangeServer(store, {
      host: '127.0.0.1',
      token: 'probe-tok',
      resolve: (_key, info) => {
        resolveCalls.push({ head: info.head, probe: info.probe })
        return { key: core.key }
      }
    })
    await srv.listen()
    t.after(async () => {
      await srv.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const link = srv.getLink(core.key, { blob })
    const hex = b4a.toString(core.key, 'hex')

    // Probe request near EOF serves bytes cleanly but passes head: true to resolve and does not touch progress.
    const probeRes = await httpGet(link, { range: 'bytes=12000-14047', 'x-peartube-probe': '1' })
    assert.equal(probeRes.status, 206)
    assert.deepEqual(probeRes.body, payload.subarray(12000, 14048))
    assert.deepEqual(resolveCalls[0], { head: true, probe: true })
    assert.equal(srv.streamProgress().get(hex), undefined, 'probe must not advance streamProgress')

    // Real playback request without x-peartube-probe passes head: false and records progress.
    const playRes = await httpGet(link, { range: 'bytes=0-1023' })
    assert.equal(playRes.status, 206)
    assert.deepEqual(playRes.body, payload.subarray(0, 1024))
    assert.deepEqual(resolveCalls[1], { head: false, probe: false })
    assert.equal(
      srv.streamProgress().get(hex),
      1024,
      'non-probe playback must advance streamProgress'
    )
  }
)

test(
  'Bug 7: /v1/entries/info?read=1 probes trailing moov without setting progress or httpViewing',
  { timeout: 30_000 },
  async (t) => {
    const dir = tmp('bug7-node')
    const mp4 = buildTrailingMoovMp4({ width: 1920, height: 1080, mdatBytes: 128 * 1024 })
    const node = await createNode({ storage: dir, bootstrap: [] })
    const api = createApi({ node, acquirer: null })
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
    t.after(async () => {
      await new Promise((resolve) => api.close(resolve))
      await node.close()
      rmSync(dir, { recursive: true, force: true })
    })

    const entry = await node.publish(
      { id: 'imdb:tt7700001', title: 'Probe Clip' },
      Readable.from([mp4])
    )
    const base = `http://127.0.0.1:${api.address().port}`
    const infoRes = await fetch(
      `${base}/v1/entries/info?key=${encodeURIComponent(entry.key)}&read=1`
    )
    assert.equal(infoRes.status, 200)
    const infoJson = await infoRes.json()
    assert.equal(infoJson.media?.video?.[0]?.width, 1920)
    assert.equal(infoJson.media?.video?.[0]?.height, 1080)
    assert.equal(
      node.blobServer.streamProgress().get(entry.blobs),
      undefined,
      'read=1 probe must not set streamProgress'
    )
    assert.equal(node.httpViewing(), false, 'read=1 probe must not trigger httpViewing()')

    const blobRes = await fetch(`${base}/v1/blob${new URL(node.streamUrl(entry)).search}`, {
      headers: { range: 'bytes=0-1023' }
    })
    assert.equal(blobRes.status, 206)
    await blobRes.arrayBuffer()
    assert.ok(
      (node.blobServer.streamProgress().get(entry.blobs) || 0) >= 1024,
      'real /v1/blob playback updates streamProgress'
    )
    assert.equal(node.httpViewing(), true, 'real /v1/blob playback activates httpViewing()')
  }
)

test(
  'Bug 8: Stremio /stream skips remote unplayed probes and safely handles entryView without blobs/blob',
  { timeout: 30_000 },
  async (t) => {
    const mp4 = buildTrailingMoovMp4({ width: 1920, height: 1080, mdatBytes: 64 * 1024 })
    const blobHits = []
    const fakeBlobSrv = createHttpServer((req, res) => {
      blobHits.push({ url: req.url, probe: req.headers['x-peartube-probe'] || null })
      const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range || '')
      if (!m) {
        res.writeHead(200, { 'content-length': String(mp4.length) })
        return res.end(mp4)
      }
      const start = Number(m[1])
      const end = Math.min(mp4.length - 1, Number(m[2]))
      const slice = mp4.subarray(start, end + 1)
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${mp4.length}`,
        'content-length': String(slice.length),
        'accept-ranges': 'bytes'
      })
      res.end(slice)
    })
    await new Promise((resolve) => fakeBlobSrv.listen(0, '127.0.0.1', resolve))
    const blobPort = fakeBlobSrv.address().port

    const remoteKey = 'a'.repeat(64)
    const openKey = 'b'.repeat(64)
    const localKey = 'c'.repeat(64)
    const lockedKey = 'd'.repeat(64)
    const sourceHex = 'e'.repeat(64)
    const mkSearchView = (overrides) => ({
      key: remoteKey,
      id: 'imdb:tt8800001',
      title: 'Remote Movie',
      size: mp4.length,
      sha256: 'f'.repeat(64),
      local: false,
      cachedBytes: 0,
      private: false,
      epoch: 0,
      locked: false,
      source: sourceHex,
      sourceKind: 'channel',
      streamUrl: `http://127.0.0.1:${blobPort}/?key=${overrides.key}&blob=1&type=video%2Fmp4`,
      magnetUrl: null,
      ...overrides
    })

    const rawByKey = new Map([
      [
        remoteKey,
        {
          key: remoteKey,
          blobs: sourceHex,
          blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: mp4.length },
          size: mp4.length
        }
      ],
      [
        openKey,
        {
          key: openKey,
          blobs: sourceHex,
          blob: { blockOffset: 0, blockLength: 1, byteOffset: 0, byteLength: mp4.length },
          size: mp4.length
        }
      ]
    ])
    const entriesByQuery = {
      'imdb:tt8800001': [
        mkSearchView({ key: remoteKey, id: 'imdb:tt8800001', title: 'Remote Unplayed' })
      ],
      'imdb:tt8800002': [
        mkSearchView({ key: lockedKey, id: 'imdb:tt8800002', title: 'Locked Entry', locked: true })
      ],
      'imdb:tt8800003': [
        mkSearchView({ key: openKey, id: 'imdb:tt8800003', title: 'Remote Open' })
      ],
      'imdb:tt8800004': [
        mkSearchView({
          key: localKey,
          id: 'imdb:tt8800004',
          title: 'Local Cached',
          local: true,
          cachedBytes: mp4.length
        })
      ]
    }
    const fakeNode = {
      blobServer: { host: '127.0.0.1', port: blobPort },
      search: async (q) => entriesByQuery[q] || [],
      findEntry: async (k) => rawByKey.get(k) || null,
      entryHealth: (entry) => ({ open: entry.key === openKey }),
      heldBytes: async () => 0
    }
    const api = createApi({ node: fakeNode, acquirer: null })
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
    t.after(async () => {
      await new Promise((resolve) => api.close(resolve))
      await new Promise((resolve) => fakeBlobSrv.close(resolve))
    })
    const base = `http://127.0.0.1:${api.address().port}`

    // 1. Remote unplayed entry must not trigger any blobServer probe
    const remoteRes = await (await fetch(`${base}/stream/movie/tt8800001.json`)).json()
    assert.equal(remoteRes.streams.length, 1)
    assert.equal(remoteRes.streams[0].name, 'PearTube (channel)')
    assert.equal(blobHits.length, 0, 'remote unplayed entry must make zero blobServer requests')

    // 2. Locked search entry lacking blobs/blob must not throw or probe
    const lockedRes = await (await fetch(`${base}/stream/movie/tt8800002.json`)).json()
    assert.equal(lockedRes.streams.length, 1)
    assert.equal(lockedRes.streams[0].name, 'PearTube (channel)')
    assert.equal(blobHits.length, 0, 'locked entry must make zero blobServer requests')

    // 3. Remote entry whose core is already open DOES probe via findEntry + x-peartube-probe: 1
    const openRes = await (await fetch(`${base}/stream/movie/tt8800003.json`)).json()
    assert.equal(openRes.streams[0].name, 'PearTube (channel)\n1080p')
    assert.ok(
      blobHits.length > 0 && blobHits.every((h) => h.probe === '1'),
      'open entry probes with x-peartube-probe: 1'
    )

    // The web server passes on the web player's `index` mark. `1` is only for its own reads, never from a client.
    for (const [mark, passed] of [
      ['index', 'index'],
      ['1', null],
      ['other', null]
    ]) {
      blobHits.length = 0
      const headers = { range: 'bytes=0-0', 'x-peartube-probe': mark }
      await (await fetch(`${base}/v1/blob?key=${openKey}&blob=1`, { headers })).arrayBuffer()
      assert.deepEqual(
        blobHits.map((h) => h.probe),
        [passed],
        `a client that sends ${mark}`
      )
    }

    // 4. Locally held entry fast-paths to probe and reports resolution
    blobHits.length = 0
    const localRes = await (await fetch(`${base}/stream/movie/tt8800004.json`)).json()
    assert.equal(localRes.streams[0].name, 'PearTube (Local)\n1080p')
    assert.ok(
      blobHits.length > 0 && blobHits.every((h) => h.probe === '1'),
      'local entry probes with x-peartube-probe: 1'
    )
  }
)

test(
  'Bug 9: bin/relay.js applies PEARTUBE_CACHE_MAX_GB on startup and across /v1/restart',
  { timeout: 45_000 },
  async (t) => {
    const dir = tmp('bug9-relay')
    const pluginsDir = join(dir, 'empty-plugins')
    mkdirSync(pluginsDir, { recursive: true })
    const port = await freePort()
    const bareBin = join(ROOT, 'node_modules/.bin/bare')
    const relayScript = join(ROOT, 'bin/relay.js')
    const child = spawn(bareBin, [relayScript], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH || '',
        PEARTUBE_STORAGE: dir,
        PEARTUBE_API_HOST: '127.0.0.1',
        PEARTUBE_API_PORT: String(port),
        PEARTUBE_HTTPS_PORT: '0',
        PEARTUBE_BOOTSTRAP: '127.0.0.1:1',
        PEARTUBE_LAN: '0',
        PEARTUBE_CACHE_MAX_GB: '3',
        PEARTUBE_PLUGINS_DIR: pluginsDir
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    t.after(async () => {
      if (child.exitCode === null) {
        child.kill('SIGTERM')
        await Promise.race([
          once(child, 'exit'),
          new Promise((resolve) => setTimeout(resolve, 4000))
        ])
        if (child.exitCode === null) child.kill('SIGKILL')
      }
      rmSync(dir, { recursive: true, force: true })
    })

    const rl = createInterface({ input: child.stdout })
    let readySeen = false
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('relay did not emit ready within 20s')),
        20_000
      )
      rl.on('line', (line) => {
        try {
          const msg = JSON.parse(line)
          if (msg.msg === 'relay ready') {
            readySeen = true
            clearTimeout(timer)
            resolve()
          }
        } catch (err) {
          void err
        }
      })
      child.once('exit', (code) => {
        if (!readySeen) {
          clearTimeout(timer)
          reject(new Error(`relay exited early with code ${code}`))
        }
      })
    })
    rl.close()

    const base = `http://127.0.0.1:${port}`
    const st1 = await (await fetch(`${base}/v1/status`)).json()
    assert.equal(st1.cacheMaxBytes, 3_000_000_000, 'startup applies PEARTUBE_CACHE_MAX_GB')

    const restartRes = await fetch(`${base}/v1/restart`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    })
    assert.equal(restartRes.status, 200)
    const st2 = await (await fetch(`${base}/v1/status`)).json()
    assert.equal(st2.cacheMaxBytes, 3_000_000_000, '/v1/restart preserves PEARTUBE_CACHE_MAX_GB')
  }
)
