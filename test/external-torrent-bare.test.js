// Bare runtime integration test for peartube-torrent-bare + openPeerApi + local swarm + saveToPearTube.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { buildSyntheticMkv, createLocalSwarm } from './e2e_unified/lib/local-torrent-swarm.mjs'

function runBareEval (code, env = {}) {
  return new Promise((resolve, reject) => {
    const bareBin = join(process.cwd(), 'node_modules/.bin/bare')
    const child = spawn(bareBin, ['-e', code], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d.toString('utf8') })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`Bare test timed out\nstdout: ${stdout}\nstderr: ${stderr}`))
    }, 45_000)
    child.once('exit', code => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
    child.once('error', err => {
      clearTimeout(timer)
      reject(err)
    })
  })
}

test('Bare runtime loads peartube-torrent-bare, streams HTTP 206 from local swarm, saves to PearTube, and exits cleanly', async t => {
  const torrentMod = await import('peartube-torrent-bare')
  if (!torrentMod.binding) {
    assert.equal(torrentMod.binding, null, 'native prebuild is absent on this platform; module loads without crashing')
    return
  }
  const tmp = mkdtempSync(join(tmpdir(), 'peartube-bt-bare-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const swarm = await createLocalSwarm({ pieceLength: 32768 })
  t.after(() => swarm.close())

  const mkv = buildSyntheticMkv(1024 * 1024, 55)
  const fixture = swarm.addTorrentFixture({
    name: 'BareRuntimeFilm.2024.1080p',
    files: [{ path: 'BareRuntimeFilm.2024.1080p.mkv', data: mkv }]
  })

  let mockUrl = ''
  const mockSrv = createHttpServer((req, res) => {
    const u = new URL(req.url, mockUrl)
    if (u.pathname === '/stremio/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'bare.mock', name: 'BareMock', version: '1.0.0' }))
      return
    }
    if (u.pathname.startsWith('/stremio/stream/')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        streams: [{
          name: 'BareMock\n1080p',
          title: 'BareRuntimeFilm.2024.1080p',
          infoHash: fixture.infoHash,
          fileIdx: 0,
          sources: [`tracker:${swarm.trackerUrl}`],
          behaviorHints: { filename: 'BareRuntimeFilm.2024.1080p.mkv', videoSize: mkv.length }
        }]
      }))
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise(resolve => mockSrv.listen(0, '127.0.0.1', resolve))
  mockUrl = `http://127.0.0.1:${mockSrv.address().port}`
  t.after(() => new Promise(r => mockSrv.close(() => r())))

  const storageDir = join(tmp, 'peer-storage')
  const script = `
import 'bare-process/global'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import b4a from 'b4a'
import { createNode } from './src/index.js'
import { openPeerApi } from './src/peer-api.js'

const check = (cond, msg) => { if (!cond) throw new Error(msg) }

function httpCall (baseUrl, path, { method = 'GET', body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(path, baseUrl)
    const reqHdrs = { ...headers }
    const payload = body ? JSON.stringify(body) : null
    if (payload) {
      reqHdrs['content-type'] = 'application/json'
      reqHdrs['content-length'] = String(b4a.byteLength(payload))
    }
    const req = httpRequest(u, { method, headers: reqHdrs }, res => {
      const chunks = []
      res.on('data', c => chunks.push(typeof c === 'string' ? b4a.from(c) : c))
      res.on('end', () => {
        const buf = b4a.concat(chunks)
        let data = null
        try { data = JSON.parse(b4a.toString(buf, 'utf8')) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, buf, data })
      })
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}

const node = await createNode({ storage: ${JSON.stringify(storageDir)}, join: false, lan: null, worklet: true })
const peerApi = await openPeerApi({ node, storage: ${JSON.stringify(storageDir)}, preferredPort: 0, allowPrivateUrls: true })

const cfgRes = await httpCall(peerApi.url, '/v1/external/config')
check(cfgRes.status === 200, 'config status ' + cfgRes.status)
check(cfgRes.data.capabilities.torrent.mode === 'embedded', 'mode ' + cfgRes.data.capabilities.torrent.mode)
check(cfgRes.data.capabilities.torrent.available === true, 'available')

const putRes = await httpCall(peerApi.url, '/v1/external/config', {
  method: 'PUT',
  body: {
    torrent: { enabled: true, dhtEnabled: false },
    indexers: [{ id: 'st', type: 'stremio', url: ${JSON.stringify(mockUrl + '/stremio')}, enabled: true }]
  }
})
check(putRes.status === 200, 'put status')

const playRes = await httpCall(peerApi.url, '/v1/external/play', {
  method: 'POST',
  body: { id: 'imdb:tt0133093', type: 'movie', title: 'BareRuntimeFilm', year: 2024 }
})
check(playRes.status === 200, 'play status ' + playRes.status)
check(playRes.data.mode === 'external', 'play mode')
check(playRes.data.provider === 'bittorrent', 'provider')
check(playRes.data.canSaveToPearTube === true, 'canSaveToPearTube')

const head = await httpCall(peerApi.url, playRes.data.streamUrl, { method: 'HEAD' })
check(head.status === 200, 'head status')
check(Number(head.headers['content-length']) === ${mkv.length}, 'head len')

const r206 = await httpCall(peerApi.url, playRes.data.streamUrl, { headers: { range: 'bytes=65536-131071' } })
check(r206.status === 206, '206 status ' + r206.status)
check(r206.buf.byteLength === 65536, '206 len ' + r206.buf.byteLength)

const full = await httpCall(peerApi.url, playRes.data.streamUrl)
check(full.status === 200, 'full status')
check(createHash('sha256').update(full.buf).digest('hex') === ${JSON.stringify(fixture.files[0].sha256)}, 'sha256 mismatch')

const saveRes = await httpCall(peerApi.url, '/v1/external/save', {
  method: 'POST',
  body: { token: playRes.data.token, id: 'imdb:tt0133093', title: 'BareRuntimeFilm', year: 2024, target: 'local' }
})
check(saveRes.status === 200, 'save status')

let done = false
const deadline = Date.now() + 20000
while (Date.now() < deadline) {
  const j = await httpCall(peerApi.url, '/v1/jobs/' + saveRes.data.job.jobId)
  if (j.data && j.data.status === 'done') { done = true; break }
  await new Promise(r => setTimeout(r, 80))
}
check(done, 'Expected Bare saveToPearTube job to complete')

const ptPlay = await httpCall(peerApi.url, '/v1/external/play', {
  method: 'POST',
  body: { id: 'imdb:tt0133093', type: 'movie', title: 'BareRuntimeFilm', year: 2024 }
})
check(ptPlay.status === 200 && ptPlay.data.mode === 'peartube' && ptPlay.data.source === 'library', 'peartube-first play')

await peerApi.close()
await node.close()
console.log('BARE_TORRENT_OK')
`

  const res = await runBareEval(script, {})
  assert.equal(res.code, 0, `Bare exited ${res.code}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`)
  assert.ok(res.stdout.includes('BARE_TORRENT_OK'), `Missing marker in stdout: ${res.stdout}`)
})

test('close/destroy rejects in-flight resolveMagnet & readRange with BT_CLOSED and rejects invalid external handles in Node and Bare', async t => {
  const torrentMod = await import('peartube-torrent-bare')
  if (!torrentMod.binding) {
    assert.throws(() => torrentMod.createTorrentEngine({}), /Cannot find addon|unavailable/i)
    return
  }
  const { createServer: createTcpServer } = await import('node:net')
  const tmp = mkdtempSync(join(tmpdir(), 'peartube-bt-cabi-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const blackholeSockets = new Set()
  const blackholeSrv = createTcpServer(sock => {
    blackholeSockets.add(sock)
    sock.on('close', () => blackholeSockets.delete(sock))
  })
  await new Promise(resolve => blackholeSrv.listen(0, '127.0.0.1', resolve))
  const blackholePort = blackholeSrv.address().port
  t.after(() => {
    for (const s of blackholeSockets) s.destroy()
    return new Promise(r => blackholeSrv.close(() => r()))
  })

  const swarm = await createLocalSwarm({ pieceLength: 32768 })
  t.after(() => swarm.close())
  const mkv = buildSyntheticMkv(16 * 1024 * 1024, 66)
  const fixture = swarm.addTorrentFixture({
    name: 'CloseReject.2024.1080p',
    files: [{ path: 'CloseReject.2024.1080p.mkv', data: mkv }]
  })

  // Node: in-flight resolveMagnet + readRange reject with BT_CLOSED on close(), plus type-tag & post-destroy checks
  const { TorrentEngine, binding } = await import('peartube-torrent-bare')
  const stallMagnet = `magnet:?xt=urn:btih:${'a'.repeat(40)}&x.pe=127.0.0.1:${blackholePort}`

  const nodeEng1 = new TorrentEngine({ storageDir: join(tmp, 'node-eng1'), dhtEnabled: false, lsdEnabled: false })
  const nodeTimer = setTimeout(() => {}, 5000)
  t.after(() => clearTimeout(nodeTimer))
  const inflightResolve = [
    nodeEng1.resolveMagnet(stallMagnet, { timeoutMs: 25_000 }),
    nodeEng1.resolveMagnet(stallMagnet, { timeoutMs: 25_000 })
  ]
  await new Promise(r => setTimeout(r, 150))
  nodeEng1.close()
  for (const p of inflightResolve) {
    await assert.rejects(p, err => err && err.code === 'BT_CLOSED', 'Node resolveMagnet must reject with BT_CLOSED')
  }
  clearTimeout(nodeTimer)

  const nodeEng2 = new TorrentEngine({
    storageDir: join(tmp, 'node-eng2'),
    dhtEnabled: false,
    lsdEnabled: false,
    prewarmBytes: 0
  })
  const nodeSess = await nodeEng2.resolveMagnet(fixture.magnet, { fileIdx: 0 })
  await swarm.close()
  const nodeRangeP = nodeEng2.readRange(nodeSess.sessionId, 12 * 1024 * 1024, 12 * 1024 * 1024 + 65535)
  await new Promise(r => setTimeout(r, 100))
  nodeEng2.close()
  await assert.rejects(nodeRangeP, err => err && err.code === 'BT_CLOSED', 'Node readRange must reject with BT_CLOSED')

  const rawNodeEng = binding.create(JSON.stringify({ storageDir: join(tmp, 'node-raw'), dhtEnabled: false, lsdEnabled: false }))
  const rawNodeCancel = binding.createCancel()
  assert.throws(() => binding.status(rawNodeCancel), err => err && err.code === 'EINVAL')
  assert.throws(() => binding.httpPort(rawNodeCancel), err => err && err.code === 'EINVAL')
  assert.throws(() => binding.destroy(rawNodeCancel), err => err && err.code === 'EINVAL')
  assert.throws(() => binding.tripCancel(rawNodeEng), err => err && err.code === 'EINVAL')
  assert.throws(() => binding.resolveMagnet(rawNodeEng, stallMagnet, '{}', rawNodeEng), err => err && err.code === 'EINVAL')
  assert.throws(() => binding.readRange(rawNodeEng, 's', 0, 10, rawNodeEng), err => err && err.code === 'EINVAL')
  binding.destroy(rawNodeEng)
  assert.equal(binding.status(rawNodeEng), null)
  assert.equal(binding.httpPort(rawNodeEng), 0)
  binding.destroy(rawNodeEng)

  // Recreate a fresh swarm for Bare readRange in-flight close test
  const bareSwarm = await createLocalSwarm({ pieceLength: 32768 })
  t.after(() => bareSwarm.close())
  const bareFixture = bareSwarm.addTorrentFixture({
    name: 'BareCloseReject.2024.1080p',
    files: [{ path: 'BareCloseReject.2024.1080p.mkv', data: mkv }]
  })
  const ctrlSrv = createHttpServer(async (_req, res) => {
    await bareSwarm.close()
    res.writeHead(200)
    res.end('ok')
  })
  await new Promise(resolve => ctrlSrv.listen(0, '127.0.0.1', resolve))
  const ctrlUrl = `http://127.0.0.1:${ctrlSrv.address().port}`
  t.after(() => new Promise(r => ctrlSrv.close(() => r())))

  // Bare: same in-flight close rejection, type-tag, and post-destroy probes
  const bareScript = `
import 'bare-process/global'
import { request as httpRequest } from 'node:http'
import { join } from 'node:path'
import { TorrentEngine, binding } from 'peartube-torrent-bare'

const check = (cond, msg) => { if (!cond) throw new Error(msg) }
const checkRejectsClosed = async (p, label) => {
  let caught = null
  try { await p } catch (err) { caught = err }
  check(caught && caught.code === 'BT_CLOSED', label + ' expected BT_CLOSED, got ' + (caught && (caught.code || caught.message)))
}
const checkThrowsEinval = (fn, label) => {
  let caught = null
  try { fn() } catch (err) { caught = err }
  check(caught && caught.code === 'EINVAL', label + ' expected EINVAL, got ' + (caught && (caught.code || caught.message)))
}
const closeSwarm = () => new Promise((resolve, reject) => {
  const req = httpRequest(${JSON.stringify(ctrlUrl)}, res => { res.resume(); res.on('end', resolve) })
  req.on('error', reject)
  req.end()
})

const tmpDir = ${JSON.stringify(tmp)}
const stallMagnet = ${JSON.stringify(stallMagnet)}

const eng1 = new TorrentEngine({ storageDir: join(tmpDir, 'bare-eng1'), dhtEnabled: false, lsdEnabled: false })
const keepAlive = setTimeout(() => {}, 5000)
const p1 = eng1.resolveMagnet(stallMagnet, { timeoutMs: 25000 })
const p2 = eng1.resolveMagnet(stallMagnet, { timeoutMs: 25000 })
await new Promise(r => setTimeout(r, 150))
eng1.close()
await checkRejectsClosed(p1, 'bare resolveMagnet 1')
await checkRejectsClosed(p2, 'bare resolveMagnet 2')
clearTimeout(keepAlive)

const eng2 = new TorrentEngine({ storageDir: join(tmpDir, 'bare-eng2'), dhtEnabled: false, lsdEnabled: false, prewarmBytes: 0 })
const sess = await eng2.resolveMagnet(${JSON.stringify(bareFixture.magnet)}, { fileIdx: 0 })
await closeSwarm()
const rp = eng2.readRange(sess.sessionId, 12 * 1024 * 1024, 12 * 1024 * 1024 + 65535)
await new Promise(r => setTimeout(r, 100))
eng2.close()
await checkRejectsClosed(rp, 'bare readRange')

const rawEng = binding.create(JSON.stringify({ storageDir: join(tmpDir, 'bare-raw'), dhtEnabled: false, lsdEnabled: false }))
const rawCancel = binding.createCancel()
checkThrowsEinval(() => binding.status(rawCancel), 'bare status(cancel)')
checkThrowsEinval(() => binding.httpPort(rawCancel), 'bare httpPort(cancel)')
checkThrowsEinval(() => binding.destroy(rawCancel), 'bare destroy(cancel)')
checkThrowsEinval(() => binding.tripCancel(rawEng), 'bare tripCancel(eng)')
checkThrowsEinval(() => binding.resolveMagnet(rawEng, stallMagnet, '{}', rawEng), 'bare resolveMagnet(..., eng)')
checkThrowsEinval(() => binding.readRange(rawEng, 's', 0, 10, rawEng), 'bare readRange(..., eng)')
binding.destroy(rawEng)
check(binding.status(rawEng) === null, 'bare post-destroy status must be null')
check(binding.httpPort(rawEng) === 0, 'bare post-destroy httpPort must be 0')
binding.destroy(rawEng)
console.log('BARE_CABI_HARDENING_OK')
`
  const bareRes = await runBareEval(bareScript, {})
  assert.equal(bareRes.code, 0, `Bare CABI test exited ${bareRes.code}\nstdout: ${bareRes.stdout}\nstderr: ${bareRes.stderr}`)
  assert.ok(bareRes.stdout.includes('BARE_CABI_HARDENING_OK'), `Missing marker: ${bareRes.stdout}`)
})
