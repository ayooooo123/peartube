import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'

import { verifyByteSlices, waitFor } from './lib/assertions.mjs'
import { launchBrowser } from './lib/cdp-browser.mjs'
import { buildSyntheticMkv, createLocalSwarm } from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { freePort, startRelay } from './lib/relay-harness.mjs'

const RUNTIME = process.env.PEARTUBE_E2E_RUNTIME === 'rust' ? 'rust' : 'js'

function createCleanup(t) {
  const cleanups = []
  t.after(async () => {
    const errs = []
    while (cleanups.length) {
      const fn = cleanups.pop()
      try {
        await fn()
      } catch (err) {
        errs.push(err)
      }
    }
    if (errs.length === 1) throw errs[0]
    if (errs.length > 1) throw new AggregateError(errs, 'Teardown failed')
  })
  return (fn) => cleanups.push(fn)
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function playMode(data) {
  const m = data?.mode
  const k = data?.kind
  if (m === 'needs_engine' || k === 'needs_engine') return 'needs_engine'
  if (m === 'peartube' || (m === undefined && k === 'peartube')) return 'peartube'
  if (m === 'external' || (m === undefined && k === 'stream')) return 'external'
  return m ?? k ?? null
}

function playToken(data) {
  return data?.token || data?.streamToken || ''
}

function playCanSave(data) {
  if (typeof data?.canSaveToPearTube === 'boolean') return data.canSaveToPearTube
  if (typeof data?.canSave === 'boolean') return data.canSave
  return undefined
}

async function fetchStream(relay, streamUrl, init = {}) {
  const res = await fetch(`${relay.url}${streamUrl}`, {
    method: init.method || 'GET',
    headers: init.headers || {},
    signal: init.signal ?? AbortSignal.timeout(init.timeoutMs ?? 20_000)
  })
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, headers: res.headers, buf }
}

async function openBrowserPage(defer, url, opts = {}) {
  const browser = await launchBrowser(opts)
  defer(() => browser.close())
  const page = await browser.openPage(url, { token: opts.token })
  defer(() => page.close())
  return page
}

// ===========================================================================
// F7: Unified Streams + Magnets Cascade & Save Boundaries (6 tests)
// ===========================================================================

test('T2-F7-01: privateRouting=true blocks /v1/external/{play,resolve,test} (403) until allowExternalOverClearnet=true', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({
    runtime: RUNTIME,
    env: { PEARTUBE_PRIVATE_ROUTING: '1' }
  })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(65_536, 71)
  const fixture = swarm.addTorrentFixture({
    name: 'PrivateGateFilm',
    files: [{ path: 'PrivateGate.mkv', data: mkv }]
  })
  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'PrivateGate.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  const cfg = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: true },
      shareMagnetIndex: true,
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
      ]
    }
  })
  assert.equal(cfg.status, 200)
  assert.equal(cfg.data.torrent?.dhtEnabled, false)
  assert.equal(cfg.data.shareMagnetIndex, false)

  eco.resetCounts()
  const playBlocked = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(playBlocked.status, 403)
  assert.match(String(playBlocked.data?.error || ''), /allowExternalOverClearnet|private/i)

  const testBlocked = await relay.apiJson('/v1/external/test', {
    method: 'POST',
    body: { kind: 'indexer', config: { type: 'stremio', url: `${eco.baseUrl}/stremio` } }
  })
  assert.equal(testBlocked.status, 403)

  const searchBlocked = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.ok(
    searchBlocked.status === 403 ||
      (searchBlocked.status === 200 && (searchBlocked.data?.candidates || []).length === 0),
    `Expected 403 or empty search, got ${searchBlocked.status}`
  )
  assert.equal(eco.counts.totalExternalIndexers, 0)

  const override = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: { allowExternalOverClearnet: true }
  })
  assert.equal(override.status, 200)
  assert.equal(override.data.torrent?.dhtEnabled, false)
  assert.equal(override.data.shareMagnetIndex, false)

  const playAllowed = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(
    playAllowed.status,
    200,
    `Expected 200 after clearnet override, got ${playAllowed.status}: ${playAllowed.text}`
  )
  assert.equal(playMode(playAllowed.data), 'external')
})

test('T2-F7-02: preferExternal=true bypasses local PearTube library entry', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem({ tbToken: 'tb-pref-ext' })
  defer(() => eco.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const localMkv = buildSyntheticMkv(49_152, 72)
  const extMkv = buildSyntheticMkv(65_536, 73)
  const localUrl = eco.registerCdnFile('/cdn/local-matrix.mkv', localMkv, 'video/x-matroska')
  const extHash = 'abababababababababababababababababababab'
  eco.registerCdnFile(`/cdn/${extHash}`, extMkv, 'video/x-matroska')
  eco.setDebridCached({ [extHash]: true })
  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'The.Matrix.1999.External.1080p',
      infoHash: extHash,
      fileIdx: 0,
      sizeBytes: extMkv.length
    }
  ])

  const acq = await relay.apiJson('/v1/acquire', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', title: 'The Matrix 1999', source: { url: localUrl } }
  })
  assert.equal(acq.status, 200)

  await waitFor(
    async () => {
      const r = await relay.apiJson('/v1/search?id=imdb%3Att0133093')
      return r.status === 200 && r.data?.results?.some((e) => e.size > 0)
    },
    { timeoutMs: 15_000, intervalMs: 150, label: 'local entry acquired in PearTube library' }
  )

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      debrid: [
        {
          type: 'torbox',
          name: 'TorBox',
          apiKey: 'tb-pref-ext',
          baseUrl: `${eco.baseUrl}/tb`,
          enabled: true
        }
      ],
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
      ]
    }
  })

  const defaultPlay = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(defaultPlay.status, 200)
  assert.equal(playMode(defaultPlay.data), 'peartube')

  const extPlay = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', preferExternal: true }
  })
  assert.equal(extPlay.status, 200)
  assert.equal(playMode(extPlay.data), 'external')
  assert.equal(playCanSave(extPlay.data), true)
  assert.match(extPlay.data.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)

  const part = await fetchStream(relay, extPlay.data.streamUrl, {
    headers: { range: 'bytes=0-4095' }
  })
  assert.equal(part.status, 206)
  verifyByteSlices(part.buf, extMkv, 0)
})

test('T2-F7-03: invalid/expired candidateId and invalid/expired /v1/external/save inputs return exact 4xx errors', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem({ tbToken: 'tb-save-err' })
  defer(() => eco.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const badCand = await relay.apiJson('/v1/external/resolve', {
    method: 'POST',
    body: { candidateId: 'nonexistent-0000' }
  })
  assert.equal(badCand.status, 404)

  const emptySave = await relay.apiJson('/v1/external/save', {
    method: 'POST',
    body: {}
  })
  assert.equal(emptySave.status, 400)

  const badTokSave = await relay.apiJson('/v1/external/save', {
    method: 'POST',
    body: { token: 'a'.repeat(48) }
  })
  assert.equal(badTokSave.status, 404)

  const hash = 'cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd'
  const buf = buildSyntheticMkv(32_768, 74)
  eco.registerCdnFile(`/cdn/${hash}`, buf, 'video/x-matroska')
  eco.setDebridCached({ [hash]: true })
  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'SaveTarget.1080p',
      infoHash: hash,
      fileIdx: 0,
      sizeBytes: buf.length
    }
  ])

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      debrid: [
        {
          type: 'torbox',
          name: 'TorBox',
          apiKey: 'tb-save-err',
          baseUrl: `${eco.baseUrl}/tb`,
          enabled: true
        }
      ],
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
      ],
      homeRelay: { enabled: false, url: '' }
    }
  })
  const played = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(played.status, 200)

  const streamTok = playToken(played.data)
  assert.ok(streamTok.length > 0, 'Expected stream token from /v1/external/play')
  const noHomeRelay = await relay.apiJson('/v1/external/save', {
    method: 'POST',
    body: { token: streamTok, target: 'relay' }
  })
  assert.equal(noHomeRelay.status, 400)
})

test('T2-F7-04: all external indexers failing or unreachable yields graceful error/empty cascade without crash', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const deadPort = await freePort()
  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      indexers: [
        {
          type: 'stremio',
          name: 'Broken404',
          url: `${eco.baseUrl}/nonexistent-404`,
          enabled: true
        },
        { type: 'torznab', name: 'DeadPort', url: `http://127.0.0.1:${deadPort}`, enabled: true }
      ]
    }
  })

  const search = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(search.status, 200)
  assert.deepEqual(search.data?.candidates, [])
  const searchErrors = Array.isArray(search.data?.errors)
    ? search.data.errors
    : search.data?.warnings
  assert.ok(Array.isArray(searchErrors) && searchErrors.length >= 2)

  const play = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.ok(play.status === 404 || play.status === 502, `Expected 404 or 502, got ${play.status}`)

  const st = await relay.apiJson('/v1/status')
  assert.equal(st.status, 200)
})

test('T2-F7-05: ranking exclusion boundaries reject CAM, 3D, oversized >maxSizeGb, and excludedTerms', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const goodMkv = buildSyntheticMkv(65_536, 75)
  const goodFixture = swarm.addTorrentFixture({
    name: 'Movie.1999.720p.WEB-DL',
    files: [{ path: 'Movie.1999.720p.WEB-DL.mkv', data: goodMkv }]
  })

  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'Movie.1999.HDCAM.x264',
      infoHash: '1010101010101010101010101010101010101011',
      fileIdx: 0,
      sizeBytes: 1_000_000_000
    },
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'Movie.1999.3D.HSBS.1080p',
      infoHash: '1010101010101010101010101010101010101012',
      fileIdx: 0,
      sizeBytes: 2_000_000_000
    },
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'Movie.1999.2160p.REMUX',
      infoHash: '1010101010101010101010101010101010101013',
      fileIdx: 0,
      sizeBytes: 25 * 1024 ** 3
    },
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'Movie.1999.1080p.BadGroup',
      infoHash: '1010101010101010101010101010101010101014',
      fileIdx: 0,
      sizeBytes: 2_000_000_000
    },
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'Movie.1999.720p.WEB-DL',
      infoHash: goodFixture.infoHash,
      fileIdx: 0,
      sizeBytes: goodMkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      ranking: {
        maxResolution: '1080p',
        maxSizeGb: 10,
        excludeCam: true,
        exclude3d: true,
        excludedTerms: ['badgroup']
      },
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
      ]
    }
  })

  const search = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(search.status, 200)
  const cands = search.data?.candidates || []
  assert.equal(cands.length, 5)
  const rejected = cands.filter((c) => c.rejected)
  const accepted = cands.filter((c) => !c.rejected)
  assert.equal(rejected.length, 4)
  for (const r of rejected) assert.ok(String(r.rejectedReason || '').length > 0)
  assert.equal(accepted.length, 1)
  assert.ok(accepted[0].title.includes('720p'))

  const played = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(played.status, 200)
  assert.ok(played.data.candidate?.title?.includes('720p'))
})

test('T2-F7-06: requireOwner, CORS, 413 body cap, 400 malformed JSON, KEEP_SECRET preservation & token-gated stream', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem({ tbToken: 'tb-tok-cors' })
  defer(() => eco.close())
  const relay = await startRelay({ runtime: RUNTIME, token: 'secret-tok-123' })
  defer(() => relay.close())

  const unauth = await relay.apiJson('/v1/external/config', { noAuth: true })
  assert.equal(unauth.status, 401)
  assert.equal(unauth.headers.get('access-control-allow-origin'), null)

  const badOrigin = await relay.apiJson('/v1/external/config', {
    headers: { origin: 'https://evil.example' }
  })
  assert.equal(badOrigin.status, 403)

  const badJson = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{broken-json'
  })
  assert.equal(badJson.status, 400)

  const tooBig = await relay.apiJson('/v1/external/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'x'.repeat(70_000) })
  })
  assert.equal(tooBig.status, 413)

  const mkv = buildSyntheticMkv(32_768, 76)
  const hash = 'efefefefefefefefefefefefefefefefefefefef'
  eco.registerCdnFile(`/cdn/${hash}`, mkv, 'video/x-matroska')
  eco.setDebridCached({ [hash]: true })
  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'Cors.Stream.1080p',
      infoHash: hash,
      fileIdx: 0,
      sizeBytes: mkv.length
    }
  ])

  const savedCfg = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      debrid: [
        {
          id: 'd1',
          type: 'torbox',
          name: 'TorBox',
          apiKey: 'tb-tok-cors',
          baseUrl: `${eco.baseUrl}/tb`,
          enabled: true
        }
      ],
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
      ]
    }
  })
  assert.equal(savedCfg.status, 200)
  assert.equal(savedCfg.data.debrid[0].hasApiKey, true)
  assert.equal('apiKey' in savedCfg.data.debrid[0], false)
  assert.equal(savedCfg.text.includes('tb-tok-cors'), false)

  const keptCfg = await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      debrid: [
        {
          id: 'd1',
          type: 'torbox',
          name: 'TorBox',
          apiKey: '__KEEP__',
          baseUrl: `${eco.baseUrl}/tb`,
          enabled: true
        }
      ]
    }
  })
  assert.equal(keptCfg.status, 200)
  assert.equal(keptCfg.data.debrid[0].hasApiKey, true)

  const played = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(played.status, 200)

  const streamRes = await fetchStream(relay, played.data.streamUrl, {
    headers: { range: 'bytes=0-1023' }
  })
  assert.equal(streamRes.status, 206)
  assert.equal(streamRes.headers.get('access-control-allow-origin'), '*')
  verifyByteSlices(streamRes.buf, mkv, 0)
})

// ===========================================================================
// F8: Web UI & Multi-Runtime Boundary / Error Isolation (6 tests)
// ===========================================================================

test('T2-F8-01: Web UI auth token gate rejects bad token (#authForm / #authMsg) and unlocks on valid token', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({ runtime: RUNTIME, token: 'ui-secret-999' })
  defer(() => relay.close())

  const page = await openBrowserPage(defer, relay.url)
  await page.waitForSelector('#authForm', { visible: true })

  await page.type('#tokenInput', 'wrong-token', { clear: true })
  await page.click('#authForm button[type="submit"]')

  await waitFor(
    () => page.evalJs("document.querySelector('#authMsg').textContent.trim().length > 0"),
    { timeoutMs: 8_000, intervalMs: 50, label: 'auth error message on wrong token' }
  )
  assert.equal(await page.evalJs("document.querySelector('#authForm').hidden"), false)
  assert.equal(await page.evalJs("localStorage.getItem('peartube.token')"), null)

  await page.type('#tokenInput', 'ui-secret-999', { clear: true })
  await page.click('#authForm button[type="submit"]')

  await waitFor(() => page.evalJs("document.querySelector('#authForm').hidden === true"), {
    timeoutMs: 8_000,
    intervalMs: 50,
    label: 'auth form hides on valid token'
  })
  assert.equal(await page.evalJs("localStorage.getItem('peartube.token')"), 'ui-secret-999')

  const uncaught = page.getErrors().filter((e) => e.startsWith('exception:'))
  assert.deepEqual(uncaught, [])
})

test('T2-F8-02: Web UI #settings invalid provider/indexer input shows inline #extCfgMsg error without crashing', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const page = await openBrowserPage(defer, `${relay.url}/#settings`, { token: relay.token })
  await page.waitForSelector('#externalSettingsCard', { visible: true })
  await page.waitForSelector('#extDebridKey', { visible: true })
  await page.waitForSelector('#extIxUrl', { visible: true })

  await page.evalJs(`(() => {
    const btn = document.querySelector('#extDebridKey')?.closest('form')?.querySelector('button[type="submit"]')
    if (!btn) throw new Error('Debrid submit button missing')
    btn.click()
  })()`)
  await waitFor(
    () =>
      page.evalJs(
        "document.querySelector('#extCfgMsg').classList.contains('err') && document.querySelector('#extCfgMsg').textContent.trim().length > 0"
      ),
    { timeoutMs: 5_000, intervalMs: 50, label: 'empty debrid key inline error' }
  )

  await page.type('#extIxUrl', 'ftp://bad.invalid', { clear: true })
  await page.evalJs(`(() => {
    const btn = document.querySelector('#extIxUrl')?.closest('form')?.querySelector('button[type="submit"]')
    if (!btn) throw new Error('Indexer submit button missing')
    btn.click()
  })()`)
  await waitFor(
    () => page.evalJs("/http/i.test(document.querySelector('#extCfgMsg').textContent)"),
    { timeoutMs: 5_000, intervalMs: 50, label: 'invalid indexer URL inline error' }
  )

  const cfg = await relay.apiJson('/v1/external/config')
  assert.equal(cfg.status, 200)
  assert.equal(cfg.data.indexers.length, 0)

  const uncaught = page.getErrors().filter((e) => e.startsWith('exception:'))
  assert.deepEqual(uncaught, [])
})

test('T2-F8-03: Web UI Find short/empty & nonexistent query renders graceful empty state with zero horizontal overflow', async (t) => {
  const defer = createCleanup(t)
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const page = await openBrowserPage(defer, `${relay.url}/#search`, { token: relay.token })
  await page.waitForSelector('#srcInput', { visible: true })

  await page.type('#srcInput', 'a', { clear: true })
  await page.click('#srcBtn')
  await waitFor(
    () =>
      page.evalJs(
        "document.querySelector('#findLib').textContent.includes('Nothing in your library') && document.querySelector('#globalMsg').textContent.includes('2 letters')"
      ),
    { timeoutMs: 8_000, intervalMs: 50, label: 'short query empty library and 2-letter notice' }
  )

  await page.type('#srcInput', 'zzzznonexistent9999', { clear: true })
  await page.click('#srcBtn')
  await waitFor(
    () =>
      page.evalJs("document.querySelector('#findLib').textContent.includes('zzzznonexistent9999')"),
    { timeoutMs: 8_000, intervalMs: 50, label: 'nonexistent query empty notice' }
  )

  const overflow = await page.evalJs('document.documentElement.scrollWidth <= window.innerWidth')
  assert.equal(overflow, true, 'Web UI search view must not overflow horizontally')
  assert.deepEqual(
    page.getErrors().filter((e) => e.startsWith('exception:')),
    []
  )
})

test('T2-F8-04: Web UI dialog#extSourcesDlg displays indexer error cleanly and closes without uncaught exceptions', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const relay = await startRelay({ runtime: RUNTIME, cinemetaUrl: `${eco.baseUrl}/cinemeta` })
  defer(() => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      indexers: [
        { type: 'stremio', name: 'Broken404', url: `${eco.baseUrl}/nonexistent-404`, enabled: true }
      ]
    }
  })

  const page = await openBrowserPage(defer, `${relay.url}/#discover`, { token: relay.token })
  await page.waitForSelector('#extBrowseMovies', { visible: true })
  await page.click('#extBrowseMovies')
  await page.waitForSelector('#extBrowseList .item', { visible: true })

  await page.evalJs(`(() => {
    const btns = [...document.querySelectorAll('#extBrowseList .item button')]
    const srcBtn = btns.find(b => b.textContent.trim() === 'Sources')
    if (!srcBtn) throw new Error('Sources button missing')
    srcBtn.click()
  })()`)

  await page.waitForSelector('dialog#extSourcesDlg[open]', { visible: true })
  await waitFor(
    () =>
      page.evalJs(
        "document.querySelector('#extSourcesMsg').textContent.includes('Broken404') || document.querySelector('#extSourcesMsg').textContent.includes('No sources')"
      ),
    { timeoutMs: 10_000, intervalMs: 50, label: 'extSourcesDlg error/empty status message' }
  )

  await page.click('#extSourcesClose')
  await waitFor(() => page.evalJs("!document.querySelector('#extSourcesDlg').open"), {
    timeoutMs: 5_000,
    intervalMs: 50,
    label: 'extSourcesDlg closes'
  })
  assert.deepEqual(
    page.getErrors().filter((e) => e.startsWith('exception:')),
    []
  )
})

test('T2-F8-05: Web UI browser never leaks direct requests to external hosts during Discover & Torrent Play', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME, cinemetaUrl: `${eco.baseUrl}/cinemeta` })
  defer(() => relay.close())

  const mkv = buildSyntheticMkv(65_536, 85)
  const fixture = swarm.addTorrentFixture({
    name: 'NoLeakFilm',
    files: [{ path: 'NoLeak.mkv', data: mkv }]
  })
  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'The.Matrix.1999.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])
  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
      ]
    }
  })

  const page = await openBrowserPage(defer, `${relay.url}/#discover`, { token: relay.token })
  await page.waitForSelector('#extBrowseMovies', { visible: true })
  await page.click('#extBrowseMovies')
  await page.waitForSelector('#extBrowseList .item', { visible: true })

  await page.evalJs(`(() => {
    const btns = [...document.querySelectorAll('#extBrowseList .item button')]
    const srcBtn = btns.find(b => b.textContent.trim() === 'Sources')
    if (!srcBtn) throw new Error('Sources button missing')
    srcBtn.click()
  })()`)

  await page.waitForSelector('#extSourcesList .item', { visible: true })
  await page.click('#extSourcesList .item button.primary')
  await page.waitForSelector('#playerModal.open', { visible: true, timeoutMs: 8_000 })

  const reqs = page.getRequests()
  assert.ok(reqs.length > 0)
  for (const r of reqs) {
    const allowed =
      r.url.startsWith(relay.url) || r.url.startsWith('data:') || r.url.startsWith('blob:')
    assert.equal(allowed, true, `Browser must never request external host directly: ${r.url}`)
    assert.equal(
      r.url.includes(eco.baseUrl),
      false,
      `Browser leaked request to mock ecosystem: ${r.url}`
    )
  }
  assert.deepEqual(
    page.getErrors().filter((e) => e.startsWith('exception:')),
    []
  )
})

test('T2-F8-06: negative HTTP contract parity & clean relay shutdown with active external torrent session', async (t) => {
  const defer = createCleanup(t)
  const eco = await startMockEcosystem()
  defer(() => eco.close())
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  defer(() => swarm.close())
  const relay = await startRelay({ runtime: RUNTIME })
  defer(() => relay.close())

  const postCfg = await relay.apiJson('/v1/external/config', { method: 'POST', body: {} })
  assert.equal(postCfg.status, 404)

  const badTitle = await relay.apiJson('/v1/catalog/title/invalid-id')
  assert.equal(badTitle.status, 400)

  const badStream = await fetchStream(relay, '/v1/external/stream/not48hex')
  assert.equal(badStream.status, 404)

  const mkv = buildSyntheticMkv(65_536, 86)
  const fixture = swarm.addTorrentFixture({
    name: 'ActiveShutdownFilm',
    files: [{ path: 'ActiveShutdown.mkv', data: mkv }]
  })
  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'ActiveShutdown.1080p',
      infoHash: fixture.infoHash,
      fileIdx: 0,
      sizeBytes: mkv.length,
      trackers: [swarm.trackerUrl]
    }
  ])
  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
      ]
    }
  })

  const play = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie' }
  })
  assert.equal(play.status, 200)

  const part = await fetchStream(relay, play.data.streamUrl, { headers: { range: 'bytes=0-4095' } })
  assert.equal(part.status, 206)

  const pid = relay.pid
  const dir = relay.storageDir
  await relay.close()
  assert.equal(isPidAlive(pid), false)
  assert.equal(existsSync(dir), false)
  await waitFor(() => swarm.stats(fixture.infoHash).connectedPeers === 0, {
    timeoutMs: 5_000,
    intervalMs: 100,
    label: 'swarm connectedPeers drop to 0 after relay close'
  })
})
