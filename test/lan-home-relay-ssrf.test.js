// SSRF LAN allowance tests for owner-configured Home Relay and Indexers.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runExternalConnectionTest } from '../src/external/embedded-torrent.js'
import { httpFetch, httpJson, openUpstreamStream } from '../src/external/http-client.js'
import { searchIndexers, testIndexer } from '../src/external/indexers.js'
import { createExternalStreaming } from '../src/external/manager.js'
import { executeUnifiedSearch } from '../src/external/search-job.js'
import { checkUrlHost, guardedLookup } from '../src/ssrf.js'

function findLocalLanIpv4() {
  const ifaces = networkInterfaces()
  for (const entries of Object.values(ifaces)) {
    for (const addr of entries || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue
      const parts = addr.address.split('.').map(Number)
      if (parts.length !== 4) continue
      const [a, b] = parts
      const isRfc1918 = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
      const isCgnat = a === 100 && b >= 64 && b <= 127
      if (isRfc1918 || isCgnat) return addr.address
    }
  }
  return null
}

test('checkUrlHost allows RFC 1918, CGNAT/Tailscale, and IPv6 ULA only with allowLan while still refusing loopback and link-local', () => {
  const lanUrls = [
    'http://10.0.40.100:8174/v1/status',
    'http://192.168.1.50:8174/v1/status',
    'http://172.16.0.10:9696/api',
    'http://100.64.1.2:8174/v1/status',
    'http://[fd00::1]:8174/v1/status'
  ]

  for (const raw of lanUrls) {
    const u = new URL(raw)
    assert.throws(
      () => checkUrlHost(u, false),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && /private/.test(err.message),
      `Expected ${raw} to be refused by default`
    )
    assert.doesNotThrow(() => checkUrlHost(u, 'lan'), `Expected ${raw} to be allowed with 'lan'`)
    assert.doesNotThrow(
      () => checkUrlHost(u, { allowLan: true }),
      `Expected ${raw} to be allowed with { allowLan: true }`
    )
    assert.doesNotThrow(
      () => checkUrlHost(u, true),
      `Expected ${raw} to be allowed with allowPrivate=true`
    )
  }

  const stillBlockedInLan = [
    { url: 'http://169.254.169.254/latest/meta-data', reason: /link-local/ },
    { url: 'http://[fe80::1]:8174/v1/status', reason: /link-local/ },
    { url: 'http://127.0.0.1:8174/v1/status', reason: /loopback/ },
    { url: 'http://[::1]:8174/v1/status', reason: /loopback/ },
    { url: 'http://0.0.0.0:8174/v1/status', reason: /unspecified/ },
    { url: 'http://224.0.0.1:8174/v1/status', reason: /reserved/ }
  ]

  for (const { url, reason } of stillBlockedInLan) {
    const u = new URL(url)
    assert.throws(
      () => checkUrlHost(u, 'lan'),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && reason.test(err.message),
      `Expected ${url} to stay refused with 'lan'`
    )
    assert.throws(
      () => checkUrlHost(u, { allowLan: true }),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && reason.test(err.message),
      `Expected ${url} to stay refused with { allowLan: true }`
    )
  }

  // Full allowPrivate=true retains backwards compatibility: loopback allowed, link-local still refused.
  assert.doesNotThrow(() => checkUrlHost(new URL('http://127.0.0.1:8174'), true))
  assert.doesNotThrow(() => checkUrlHost(new URL('http://[::1]:8174'), true))
  assert.throws(
    () => checkUrlHost(new URL('http://169.254.169.254'), true),
    (err) => err?.code === 'ERR_SSRF' && /link-local/.test(err.message)
  )
  assert.throws(
    () => checkUrlHost(new URL('http://[fe80::1]:8174'), true),
    (err) => err?.code === 'ERR_SSRF' && /link-local/.test(err.message)
  )
})

test('guardedLookup("lan") refuses localhost resolution as loopback', async () => {
  const lookup = guardedLookup('lan')
  await assert.rejects(
    new Promise((resolve, reject) => {
      lookup('localhost', {}, (err, addr) => (err ? reject(err) : resolve(addr)))
    }),
    (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && /loopback/.test(err.message)
  )
})

test('httpJson, httpFetch, and openUpstreamStream enforce allowLan policy accurately', async () => {
  // Without allowLan, RFC 1918 fails with ERR_SSRF immediately.
  for (const url of [
    'http://10.0.40.100:8174/v1/status',
    'http://192.168.1.50:8174/v1/status',
    'http://172.16.0.10:9696/api',
    'http://100.64.1.2:8174/v1/status',
    'http://[fd00::1]:8174/v1/status'
  ]) {
    await assert.rejects(
      httpJson(url, { allowPrivate: false, timeoutMs: 250 }),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && /private/.test(err.message)
    )
  }

  // With allowLan: true, loopback and link-local still reject with ERR_SSRF.
  for (const [url, reason] of [
    ['http://169.254.169.254/latest/meta-data', /link-local/],
    ['http://[fe80::1]:8174/v1/status', /link-local/],
    ['http://127.0.0.1:8174/v1/status', /loopback/],
    ['http://[::1]:8174/v1/status', /loopback/]
  ]) {
    await assert.rejects(
      httpJson(url, { allowPrivate: false, allowLan: true, timeoutMs: 250 }),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && reason.test(err.message)
    )
    await assert.rejects(
      openUpstreamStream(url, { allowPrivate: false, allowLan: true, timeoutMs: 250 }),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && reason.test(err.message)
    )
  }

  // With allowLan: true, RFC 1918 passes the SSRF guard (fails only at transport/timeout if unreachable).
  await assert.rejects(
    httpFetch('http://192.168.1.50:1/v1/status', {
      allowPrivate: false,
      allowLan: true,
      timeoutMs: 150
    }),
    (err) => err?.code !== 'ERR_SSRF'
  )
})

test('runExternalConnectionTest allows LAN homeRelay and indexers while still blocking loopback, link-local, and LAN debrid', async (t) => {
  const saved = {
    debrid: [],
    indexers: [],
    usenet: { servers: [], bridge: {} },
    torrent: {},
    homeRelay: { enabled: false, url: '', apiToken: '' }
  }
  const dummyTorrent = { testConnection: async () => ({ ok: true }) }

  // Loopback and link-local MUST stay refused for homeRelay and indexer when allowPrivateUrls is false.
  for (const [url, reason] of [
    ['http://169.254.169.254:8174', /link-local/],
    ['http://[fe80::1]:8174', /link-local/],
    ['http://127.0.0.1:8174', /loopback/],
    ['http://[::1]:8174', /loopback/]
  ]) {
    await assert.rejects(
      runExternalConnectionTest({
        saved,
        torrent: dummyTorrent,
        allowPrivateUrls: false,
        kind: 'homeRelay',
        config: { url }
      }),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && reason.test(err.message)
    )
    await assert.rejects(
      runExternalConnectionTest({
        saved,
        torrent: dummyTorrent,
        allowPrivateUrls: false,
        kind: 'indexer',
        config: { type: 'stremio', url }
      }),
      (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && reason.test(err.message)
    )
  }

  // Debrid MUST NOT gain allowLan: RFC 1918 debrid baseUrl stays blocked when allowPrivateUrls=false.
  await assert.rejects(
    runExternalConnectionTest({
      saved,
      torrent: dummyTorrent,
      allowPrivateUrls: false,
      kind: 'debrid',
      config: { type: 'realdebrid', apiKey: 'tok', baseUrl: 'http://10.0.40.100:8174/rd' }
    }),
    (err) => err?.code === 'ERR_SSRF' && err?.status === 403 && /private/.test(err.message)
  )

  // Live positive control on a real local RFC 1918 / CGNAT interface if available on this host.
  const lanIp = findLocalLanIpv4()
  if (!lanIp) return

  const infoHash = 'b'.repeat(40)
  const acquiredPayloads = []
  const srv = createHttpServer((req, res) => {
    const u = new URL(req.url, `http://${lanIp}`)
    if (u.pathname === '/v1/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ tracker: 'a'.repeat(64) }))
      return
    }
    if (u.pathname === '/v1/acquire' && req.method === 'POST') {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.once('end', () => {
        acquiredPayloads.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ jobId: 'lan-job-1', status: 'queued' }))
      })
      return
    }
    if (u.pathname === '/stremio/manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ id: 'lan.stremio', name: 'LanStremio', version: '1.0.0' }))
      return
    }
    if (u.pathname === '/stremio/stream/movie/tt0133093.json') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          streams: [
            {
              name: 'LanDirect',
              title: 'LAN Direct Stream 1080p',
              url: 'https://cdn.example.com/movie.mkv'
            }
          ]
        })
      )
      return
    }
    if (u.pathname === '/torznab') {
      res.writeHead(200, { 'content-type': 'application/xml' })
      if (u.searchParams.get('t') === 'caps') {
        res.end('<caps><searching><movie-search available="yes"/></searching></caps>')
        return
      }
      res.end(
        `<rss><channel><item><title>LAN.Movie.2025.1080p.mkv</title><torznab:attr name="infohash" value="${infoHash}"/><torznab:attr name="seeders" value="15"/></item></channel></rss>`
      )
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((resolve, reject) => {
    srv.once('error', reject)
    srv.listen(0, lanIp, resolve)
  })
  t.after(() => new Promise((resolve) => srv.close(() => resolve())))
  const baseUrl = `http://${lanIp}:${srv.address().port}`

  // Positive control: homeRelay test succeeds over LAN IP with allowPrivateUrls=false.
  let hrRes
  await assert.doesNotReject(async () => {
    hrRes = await runExternalConnectionTest({
      saved,
      torrent: dummyTorrent,
      allowPrivateUrls: false,
      kind: 'homeRelay',
      config: { url: baseUrl }
    })
  })
  assert.equal(hrRes.ok, true)

  // Positive control: Stremio and Torznab indexer tests succeed over LAN IP with allowPrivateUrls=false.
  let stRes
  await assert.doesNotReject(async () => {
    stRes = await runExternalConnectionTest({
      saved,
      torrent: dummyTorrent,
      allowPrivateUrls: false,
      kind: 'indexer',
      config: { type: 'stremio', url: `${baseUrl}/stremio` }
    })
  })
  assert.equal(stRes.ok, true)

  let tzRes
  await assert.doesNotReject(async () => {
    tzRes = await runExternalConnectionTest({
      saved,
      torrent: dummyTorrent,
      allowPrivateUrls: false,
      kind: 'indexer',
      config: { type: 'torznab', url: `${baseUrl}/torznab` }
    })
  })
  assert.equal(tzRes.ok, true)

  // Direct testIndexer without allowLan still refuses LAN IP (control proving allowLan is the gate).
  await assert.rejects(
    testIndexer({ type: 'stremio', url: `${baseUrl}/stremio` }, { allowPrivate: false }),
    (err) => err?.code === 'ERR_SSRF' && /private/.test(err.message)
  )

  // searchIndexers with allowLan: true returns candidates; without allowLan records SSRF error.
  const allowedSearch = await searchIndexers(
    [
      {
        id: 'lan-tz',
        type: 'torznab',
        name: 'LanProwlarr',
        url: `${baseUrl}/torznab`,
        enabled: true
      }
    ],
    { query: 'LAN Movie' },
    { allowPrivate: false, allowLan: true }
  )
  assert.equal(allowedSearch.errors.length, 0)
  assert.equal(allowedSearch.candidates.length, 1)
  assert.equal(allowedSearch.candidates[0].infoHash, infoHash)

  const blockedSearch = await searchIndexers(
    [
      {
        id: 'lan-tz',
        type: 'torznab',
        name: 'LanProwlarr',
        url: `${baseUrl}/torznab`,
        enabled: true
      }
    ],
    { query: 'LAN Movie' },
    { allowPrivate: false, allowLan: false }
  )
  assert.equal(blockedSearch.candidates.length, 0)
  assert.equal(blockedSearch.errors.length, 1)
  assert.match(blockedSearch.errors[0].error, /private/)

  // executeUnifiedSearch passes allowLan: true for owner-configured indexers.
  const unified = await executeUnifiedSearch({
    rawReq: { query: 'LAN Movie' },
    includePearTube: false,
    node: null,
    cfg: {
      allowExternalOverClearnet: true,
      shareMagnetIndex: false,
      indexers: [
        {
          id: 'lan-tz',
          type: 'torznab',
          name: 'LanProwlarr',
          url: `${baseUrl}/torznab`,
          enabled: true
        }
      ],
      debrid: [],
      ranking: {},
      homeRelay: { enabled: true, url: baseUrl, apiToken: '' }
    },
    allowPrivateUrls: false
  })
  assert.equal(unified.response.errors.length, 0)
  assert.equal(unified.ranked.length, 1)

  // createExternalStreaming.saveToPearTube hands off to a LAN homeRelay with allowPrivateUrls=false.
  const dir = mkdtempSync(join(tmpdir(), 'peartube-lan-relay-'))
  const ext = createExternalStreaming({
    storage: dir,
    getNode: () => null,
    getAcquirer: () => null,
    allowPrivateUrls: false
  })
  t.after(async () => {
    await ext.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await ext.updateConfig({
    indexers: [
      {
        id: 'lan-st',
        type: 'stremio',
        name: 'LanStremio',
        url: `${baseUrl}/stremio`,
        enabled: true
      }
    ],
    homeRelay: { enabled: true, url: baseUrl, apiToken: 'lan-tok' }
  })
  const searchOut = await ext.searchStreams({
    id: 'imdb:tt0133093',
    type: 'movie',
    title: 'Matrix'
  })
  assert.equal(searchOut.candidates.length, 1)
  let savedRelay
  await assert.doesNotReject(async () => {
    savedRelay = await ext.saveToPearTube({
      candidateId: searchOut.candidates[0].id,
      id: 'imdb:tt0133093',
      title: 'Matrix',
      target: 'relay'
    })
  })
  assert.equal(savedRelay.target, 'relay')
  assert.equal(savedRelay.job.jobId, 'lan-job-1')
  assert.equal(acquiredPayloads.length, 1)
  assert.equal(acquiredPayloads[0].id, 'imdb:tt0133093')
})
