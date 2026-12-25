import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'

import { verifyByteSlices, waitFor } from './lib/assertions.mjs'
import { launchBrowser } from './lib/cdp-browser.mjs'
import { buildSyntheticMkv, createLocalSwarm } from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { startRelay, startTestnet } from './lib/relay-harness.mjs'

const RUNTIME = process.env.PEARTUBE_E2E_RUNTIME === 'rust' ? 'rust' : 'js'
const testCleanups = new WeakMap()

async function drainCleanups(stack) {
  const errs = []
  while (stack.length) {
    const cleanup = stack.pop()
    try {
      await cleanup()
    } catch (err) {
      errs.push(err)
    }
  }
  if (errs.length === 1) throw errs[0]
  if (errs.length > 1) throw new AggregateError(errs, 'test cleanup failed')
}

function onCleanup(t, fn) {
  let stack = testCleanups.get(t)
  if (!stack) {
    stack = []
    testCleanups.set(t, stack)
    t.after(() => drainCleanups(stack))
  }
  stack.push(fn)
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

async function fetchStream(url, init = {}) {
  const res = await fetch(url, {
    method: init.method || 'GET',
    headers: init.headers || {},
    signal: AbortSignal.timeout(init.timeoutMs ?? 20_000)
  })
  const buf = Buffer.from(await res.arrayBuffer())
  return { status: res.status, headers: res.headers, buf }
}

function resolveAbsoluteStreamUrl(relay, streamUrl) {
  if (/^https?:\/\//i.test(streamUrl)) return streamUrl
  return `${relay.url}${streamUrl}`
}

async function ingestViaAcquire(relay, { id, title, url }) {
  const acqRes = await relay.apiJson('/v1/acquire', {
    method: 'POST',
    body: { id, title, source: { url } }
  })
  assert.equal(acqRes.status, 200)
  return waitFor(
    async () => {
      const res = await relay.apiJson(`/v1/search?id=${encodeURIComponent(id)}`)
      if (res.status !== 200) return null
      const list = Array.isArray(res.data?.results) ? res.data.results : []
      const ready = list.find((e) => e.local || (e.size > 0 && e.cachedBytes >= e.size))
      return ready || null
    },
    { timeoutMs: 20_000, intervalMs: 100, label: `acquire ${id}` }
  )
}

async function enableGlobalSearchAndVerifyMedia(relay) {
  const setRes = await relay.apiJson('/v1/settings', {
    method: 'PUT',
    body: { globalSearch: true }
  })
  assert.equal(setRes.status, 200)
  await relay.apiJson('/v1/plugins/media-check/run', { method: 'POST', body: {} })
  await waitFor(
    async () => {
      const pRes = await relay.apiJson('/v1/plugins')
      if (pRes.status !== 200) return false
      const mc = (pRes.data?.plugins || []).find((p) => p.name === 'media-check')
      return Boolean(mc && mc.mediaFiles >= 1)
    },
    { timeoutMs: 15_000, intervalMs: 200, label: 'media-check marks ingested file as media' }
  )
}

function getPearTubeHits(searchData) {
  if (Array.isArray(searchData?.peartubeHits)) return searchData.peartubeHits
  const lib = Array.isArray(searchData?.peartube?.library) ? searchData.peartube.library : []
  const glob = Array.isArray(searchData?.peartube?.global) ? searchData.peartube.global : []
  return [...lib, ...glob]
}

function normalizePlayResult(data) {
  assert.ok(data && typeof data === 'object', 'expected play/resolve response object')
  const mode = data.mode ?? (data.kind === 'stream' ? 'external' : data.kind)
  const streamUrl = data.streamUrl || data.entry?.streamUrl || ''
  const token = data.token ?? data.streamToken ?? ''
  const canSave =
    typeof data.canSaveToPearTube === 'boolean' ? data.canSaveToPearTube : data.canSave
  let source = data.source || ''
  if (!source && data.entry) {
    if (data.entry.sourceKind === 'peartube-library' || data.entry.local === true)
      source = 'library'
    else if (data.entry.sourceKind === 'peartube-global' || data.entry.local === false)
      source = 'global'
  }
  return {
    mode,
    source,
    streamUrl,
    token,
    canSave,
    provider: data.provider || '',
    entry: data.entry || null
  }
}

async function openUiPage(t, relay, hashPath = '') {
  const browser = await launchBrowser()
  onCleanup(t, () => browser.close())
  const target = hashPath ? `${relay.url}/${hashPath}` : relay.url
  const page = await browser.openPage(target)
  onCleanup(t, () => page.close())
  return { browser, page }
}

async function clickDiscoverSources(page, tag = 'discover') {
  const marked = await page.evalJs(`(() => {
    const btns = [...document.querySelectorAll('#extBrowseList .item .acts button')]
    const btn = btns.find(b => b.textContent.trim() === 'Sources')
    if (!btn) return false
    btn.setAttribute('data-e2e-sources', ${JSON.stringify(tag)})
    return true
  })()`)
  assert.equal(marked, true, 'expected Sources button in #extBrowseList .item .acts')
  await page.click(`[data-e2e-sources="${tag}"]`)
  await page.waitForSelector('dialog#extSourcesDlg[open]', { visible: true })
}

async function setSelectValue(page, sel, value) {
  await page.waitForSelector(sel, { visible: true })
  await page.evalJs(`(() => {
    const el = document.querySelector(${JSON.stringify(sel)})
    el.value = ${JSON.stringify(value)}
    el.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
}

async function submitFormForInput(page, inputSel, tag) {
  const marked = await page.evalJs(`(() => {
    const form = document.querySelector(${JSON.stringify(inputSel)})?.closest('form')
    const btn = form?.querySelector('button[type="submit"]')
    if (!btn) return false
    btn.setAttribute('data-e2e-submit', ${JSON.stringify(tag)})
    return true
  })()`)
  assert.equal(marked, true, `submit button not found for ${inputSel}`)
  await page.click(`[data-e2e-submit="${tag}"]`)
}

// ============================================================================
// F7: Unified Streams + Magnets Cascade & Save to PearTube (/v1/external/*)
// ============================================================================

test('F7.T1: /v1/external/search combines PearTube library, PearTube global/P2P magnet index, and external indexer candidates', async (t) => {
  const testnet = await startTestnet(3)
  onCleanup(t, () => testnet.close())

  const hashP2P = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const hashExt = 'abababababababababababababababababababab'
  const mkv = buildSyntheticMkv(65_536, 201)
  const eco = await startMockEcosystem({
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0903747',
        season: 1,
        episode: 1,
        title: 'Breaking.Bad.S01E01.P2P.1080p',
        filename: 'Breaking.Bad.S01E01.P2P.1080p.mkv',
        infoHash: hashP2P,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 30,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const cdnUrl = eco.registerCdnFile('/cdn/bb-s01e01-f7-t1.mkv', mkv, 'video/x-matroska')

  const relayA = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
  onCleanup(t, () => relayA.close())

  const relayB = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
  onCleanup(t, () => relayB.close())

  await relayB.apiJson('/v1/settings', { method: 'PUT', body: { globalSearch: true } })

  await relayA.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: true,
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })
  await relayB.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      shareMagnetIndex: true,
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  await ingestViaAcquire(relayA, {
    id: 'imdb:tt0903747:s01e01',
    title: 'Breaking Bad S01E01',
    url: cdnUrl
  })
  await enableGlobalSearchAndVerifyMedia(relayA)

  const seedMag = await relayA.apiJson('/v1/external/search', {
    method: 'POST',
    body: {
      id: 'imdb:tt0903747:s01e01',
      type: 'series',
      season: 1,
      episode: 1,
      title: 'Breaking Bad'
    }
  })
  assert.equal(seedMag.status, 200)
  assert.ok(getPearTubeHits(seedMag.data).length >= 1, 'Relay A returns local PearTube library hit')
  assert.ok(seedMag.data.candidates.some((c) => String(c.infoHash || '').toLowerCase() === hashP2P))

  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0903747',
      season: 1,
      episode: 1,
      title: 'Breaking.Bad.S01E01.External.1080p',
      filename: 'Breaking.Bad.S01E01.External.1080p.mkv',
      infoHash: hashExt,
      fileIdx: 0,
      sizeBytes: mkv.length,
      seeders: 42,
      trackers: ['http://127.0.0.1:9999/announce']
    }
  ])
  eco.resetCounts()

  const combined = await waitFor(
    async () => {
      const res = await relayB.apiJson('/v1/external/search', {
        method: 'POST',
        body: {
          id: 'imdb:tt0903747:s01e01',
          type: 'series',
          season: 1,
          episode: 1,
          title: 'Breaking Bad'
        }
      })
      if (res.status !== 200) return null
      const ptHits = getPearTubeHits(res.data)
      const list = Array.isArray(res.data?.candidates) ? res.data.candidates : []
      const p2pHit = list.find(
        (c) =>
          String(c.infoHash || '').toLowerCase() === hashP2P &&
          (c.sourceKind === 'p2p-magnet' || (c.indexers || []).includes('PearTube P2P'))
      )
      const extHit = list.find(
        (c) =>
          String(c.infoHash || '').toLowerCase() === hashExt &&
          (c.indexers || []).includes('MockStremio')
      )
      return ptHits.length >= 1 && p2pHit && extHit ? res.data : null
    },
    {
      timeoutMs: 20_000,
      intervalMs: 400,
      label: 'Peer B combines PearTube global hit + P2P magnet + external indexer'
    }
  )

  assert.ok(eco.counts.stremio >= 1)
  for (const c of combined.candidates) {
    assert.equal('magnet' in c, false)
    assert.equal('directUrl' in c, false)
  }
})

test('F7.T2: play cascade priority #1 — local PearTube library hits first without external calls', async (t) => {
  const mkv = buildSyntheticMkv(65_536, 202)
  const eco = await startMockEcosystem({
    rdToken: 'rd-secret',
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p',
        infoHash: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 40,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const cdnUrl = eco.registerCdnFile('/cdn/matrix-local.mkv', mkv, 'video/x-matroska')

  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      debrid: [
        {
          id: 'rd1',
          type: 'realdebrid',
          name: 'Real-Debrid',
          apiKey: 'rd-secret',
          baseUrl: `${eco.baseUrl}/rd`
        }
      ],
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  await ingestViaAcquire(relay, { id: 'imdb:tt0133093', title: 'The Matrix 1999', url: cdnUrl })
  eco.resetCounts()

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix', year: 1999 }
  })
  assert.equal(playRes.status, 200)
  const play = normalizePlayResult(playRes.data)
  assert.equal(play.mode, 'peartube')
  assert.equal(play.source, 'library')
  assert.equal(play.canSave, false)
  assert.ok(play.streamUrl.includes('/v1/blob?'))

  const slice = await fetchStream(resolveAbsoluteStreamUrl(relay, play.streamUrl), {
    headers: { range: 'bytes=0-1023' }
  })
  assert.equal(slice.status, 206)
  verifyByteSlices(slice.buf, mkv, 0)
  assert.equal(eco.counts.totalExternalIndexers, 0)
  assert.equal(eco.counts.rd, 0)
})

test('F7.T3: play cascade priority #2 — remote PearTube searchGlobal hit played before external indexers', async (t) => {
  const testnet = await startTestnet(3)
  onCleanup(t, () => testnet.close())

  const mkv = buildSyntheticMkv(65_536, 203)
  const eco = await startMockEcosystem({
    rdToken: 'rd-secret',
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p',
        infoHash: 'cccccccccccccccccccccccccccccccccccccccc',
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 40,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const cdnUrl = eco.registerCdnFile('/cdn/matrix-global.mkv', mkv, 'video/x-matroska')

  const relayA = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
  onCleanup(t, () => relayA.close())

  const relayB = await startRelay({ runtime: RUNTIME, bootstrap: testnet.bootstrap })
  onCleanup(t, () => relayB.close())

  await relayB.apiJson('/v1/settings', { method: 'PUT', body: { globalSearch: true } })

  await ingestViaAcquire(relayA, { id: 'imdb:tt0133093', title: 'The Matrix 1999', url: cdnUrl })
  await enableGlobalSearchAndVerifyMedia(relayA)

  await waitFor(
    async () => {
      const res = await relayB.apiJson('/v1/external/search', {
        method: 'POST',
        body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix' }
      })
      if (res.status !== 200) return false
      return getPearTubeHits(res.data).length >= 1
    },
    { timeoutMs: 20_000, intervalMs: 400, label: 'Peer B discovers global PearTube hit' }
  )

  await relayB.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      debrid: [
        {
          id: 'rd1',
          type: 'realdebrid',
          name: 'Real-Debrid',
          apiKey: 'rd-secret',
          baseUrl: `${eco.baseUrl}/rd`
        }
      ],
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  eco.resetCounts()

  const playRes = await relayB.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix' }
  })
  assert.equal(playRes.status, 200)
  const play = normalizePlayResult(playRes.data)
  assert.equal(play.mode, 'peartube')
  assert.equal(play.source, 'global')
  assert.ok(play.streamUrl.includes('/v1/blob?'))

  const slice = await fetchStream(resolveAbsoluteStreamUrl(relayB, play.streamUrl), {
    headers: { range: 'bytes=0-1023' }
  })
  assert.equal(slice.status, 206)
  verifyByteSlices(slice.buf, mkv, 0)
  assert.equal(eco.counts.totalExternalIndexers, 0)
  assert.equal(eco.counts.rd, 0)
})

test('F7.T4: play cascade priority #3 — Debrid cached stream preferred with zero auto-save to PearTube', async (t) => {
  const hashCached = 'dddddddddddddddddddddddddddddddddddddddd'
  const mkv = buildSyntheticMkv(65_536, 204)
  const eco = await startMockEcosystem({
    tbToken: 'tb-secret',
    debridCached: { [hashCached]: true },
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt1111111',
        title: 'Cached.Film.2024.1080p',
        filename: 'Cached.Film.2024.1080p.mkv',
        infoHash: hashCached,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 15,
        trackers: ['http://127.0.0.1:9999/announce']
      }
    ]
  })
  onCleanup(t, () => eco.close())

  eco.registerCdnFile(`/cdn/${hashCached}`, mkv, 'video/x-matroska')

  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      debrid: [
        {
          id: 'tb1',
          type: 'torbox',
          name: 'TorBox',
          apiKey: 'tb-secret',
          baseUrl: `${eco.baseUrl}/tb`
        }
      ],
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt1111111', type: 'movie', title: 'Cached Film', year: 2024 }
  })
  assert.equal(playRes.status, 200)
  const play = normalizePlayResult(playRes.data)
  assert.equal(play.mode, 'external')
  assert.equal(play.provider, 'torbox')
  assert.equal(play.canSave, true)
  assert.match(play.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)

  const slice = await fetchStream(`${relay.url}${play.streamUrl}`, {
    headers: { range: 'bytes=0-4095' }
  })
  assert.equal(slice.status, 206)
  verifyByteSlices(slice.buf, mkv, 0)

  const ptSearch = await relay.apiJson('/v1/search?id=imdb%3Att1111111')
  assert.equal(ptSearch.status, 200)
  assert.deepEqual(ptSearch.data.results, [])
})

test('F7.T5: debrid cache miss falls back seamlessly to embedded BitTorrent streaming', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(96_000, 205)
  const fixture = swarm.addTorrentFixture({
    name: 'Swarm.Fallback.2024',
    files: [{ path: 'Swarm.Fallback.2024.mkv', data: mkv }]
  })

  const eco = await startMockEcosystem({
    tbToken: 'tb-secret',
    debridCached: {},
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt2222222',
        title: 'Swarm.Fallback.2024',
        filename: 'Swarm.Fallback.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 25,
        trackers: [swarm.trackerUrl]
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      debrid: [
        {
          id: 'tb1',
          type: 'torbox',
          name: 'TorBox',
          apiKey: 'tb-secret',
          baseUrl: `${eco.baseUrl}/tb`
        }
      ],
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  const playRes = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt2222222', type: 'movie', title: 'Swarm Fallback', year: 2024 }
  })
  assert.equal(playRes.status, 200)
  const play = normalizePlayResult(playRes.data)
  assert.equal(play.mode, 'external')
  assert.match(play.streamUrl, /^\/v1\/external\/stream\/[0-9a-f]{48}$/)

  const slice = await fetchStream(`${relay.url}${play.streamUrl}`, {
    headers: { range: 'bytes=16384-32767' }
  })
  assert.equal(slice.status, 206)
  verifyByteSlices(slice.buf, mkv, 16_384)
})

test('F7.T6: directed POST /v1/external/save ingests embedded BitTorrent stream and subsequent play hits PearTube library', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(96_000, 206)
  const fixture = swarm.addTorrentFixture({
    name: 'Save.Torrent.Film.2024',
    files: [{ path: 'Save.Torrent.Film.2024.mkv', data: mkv }]
  })

  const eco = await startMockEcosystem({
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt3333333',
        title: 'Save.Torrent.Film.2024',
        filename: 'Save.Torrent.Film.2024.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 25,
        trackers: [swarm.trackerUrl]
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  const playExt = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt3333333', type: 'movie', title: 'Saved Torrent Film', year: 2024 }
  })
  assert.equal(playExt.status, 200)
  const playExtNorm = normalizePlayResult(playExt.data)
  assert.equal(playExtNorm.mode, 'external')
  assert.equal(playExtNorm.canSave, true)
  assert.ok(playExtNorm.token, 'expected stream token from external play')

  const saveRes = await relay.apiJson('/v1/external/save', {
    method: 'POST',
    body: {
      token: playExtNorm.token,
      id: 'imdb:tt3333333',
      title: 'Saved Torrent Film',
      year: 2024,
      target: 'local'
    }
  })
  assert.equal(saveRes.status, 200)
  assert.equal(saveRes.data.target, 'local')
  assert.equal(saveRes.data.id, 'imdb:tt3333333')
  assert.ok(saveRes.data.job)

  await waitFor(
    async () => {
      const res = await relay.apiJson('/v1/search?id=imdb%3Att3333333')
      if (res.status !== 200) return false
      const list = Array.isArray(res.data?.results) ? res.data.results : []
      return list.some((e) => e.local || (e.size > 0 && e.cachedBytes >= e.size))
    },
    { timeoutMs: 25_000, intervalMs: 150, label: 'saved torrent ingested into PearTube library' }
  )

  const playPt = await relay.apiJson('/v1/external/play', {
    method: 'POST',
    body: { id: 'imdb:tt3333333', type: 'movie', title: 'Saved Torrent Film', year: 2024 }
  })
  assert.equal(playPt.status, 200)
  const playPtNorm = normalizePlayResult(playPt.data)
  assert.equal(playPtNorm.mode, 'peartube')
  assert.equal(playPtNorm.source, 'library')

  const fullPt = await fetchStream(resolveAbsoluteStreamUrl(relay, playPtNorm.streamUrl))
  assert.equal(fullPt.status, 200)
  assert.equal(sha256Hex(fullPt.buf), fixture.files[0].sha256)
})

// ============================================================================
// F8: Client Web UI Unified Search/Playback & Multi-Runtime Parity
// ============================================================================

test('F8.T1: Web UI #settings updates External Providers and Embedded BitTorrent config without leaking secrets', async (t) => {
  const eco = await startMockEcosystem({ tbToken: 'tb-ui-secret-key-999' })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME, cinemetaUrl: `${eco.baseUrl}/cinemeta` })
  onCleanup(t, () => relay.close())

  const { page } = await openUiPage(t, relay, '#settings')
  await page.waitForSelector('#externalSettingsCard', { visible: true })
  await page.waitForSelector('#extDebridKey', { visible: true })

  await setSelectValue(page, '#extDebridType', 'torbox')
  await page.type('#extDebridKey', 'tb-ui-secret-key-999', { clear: true })
  await submitFormForInput(page, '#extDebridKey', 'submit-debrid')

  await waitFor(
    async () => {
      const txt = await page.evalJs("document.querySelector('#extSettingsDyn')?.innerText || ''")
      return txt.includes('TorBox')
    },
    { timeoutMs: 10_000, intervalMs: 100, label: 'TorBox rendered in #extSettingsDyn' }
  )

  await setSelectValue(page, '#extIxType', 'stremio')
  await page.type('#extIxUrl', `${eco.baseUrl}/stremio`, { clear: true })
  await submitFormForInput(page, '#extIxUrl', 'submit-indexer')

  await waitFor(
    async () => {
      const txt = await page.evalJs("document.querySelector('#extSettingsDyn')?.innerText || ''")
      return txt.includes('stremio')
    },
    { timeoutMs: 10_000, intervalMs: 100, label: 'Stremio indexer rendered in #extSettingsDyn' }
  )
  await page.click('#externalSettingsCard .save')
  await waitFor(() => page.evalJs("document.querySelector('#toast').textContent === 'Saved'"), {
    timeoutMs: 10_000,
    intervalMs: 100,
    label: 'external settings saved'
  })

  await page.goto(`${relay.url}/#settings`)
  await page.waitForSelector('#externalSettingsCard', { visible: true })

  await waitFor(
    async () => {
      const txt = await page.evalJs("document.querySelector('#extSettingsDyn')?.innerText || ''")
      return txt.includes('TorBox') && txt.includes('stremio')
    },
    { timeoutMs: 10_000, intervalMs: 100, label: 'persisted settings visible after reload' }
  )

  const bodyText = await page.evalJs('document.body.innerText')
  assert.equal(bodyText.includes('tb-ui-secret-key-999'), false)

  const cardText = await page.evalJs("document.querySelector('#externalSettingsCard').innerText")
  assert.match(cardText, /embedded|bittorrent|torrent/i)

  const cfgRes = await relay.apiJson('/v1/external/config')
  assert.equal(cfgRes.status, 200)
  assert.equal(cfgRes.data.capabilities.ready, true)
  assert.equal(cfgRes.data.capabilities.torrent.mode, 'embedded')
  assert.deepEqual(page.getErrors(), [])
})

test('F8.T2: Web UI #discover catalog browse + dialog#extSourcesDlg shows magnet candidates and launches playback', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(96_000, 211)
  const fixture = swarm.addTorrentFixture({
    name: 'The.Matrix.1999.1080p',
    files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
  })

  const eco = await startMockEcosystem({
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p',
        filename: 'The.Matrix.1999.1080p.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 40,
        trackers: [swarm.trackerUrl]
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME, cinemetaUrl: `${eco.baseUrl}/cinemeta` })
  onCleanup(t, () => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  const { page } = await openUiPage(t, relay, '#discover')
  await page.waitForSelector('#extBrowseMovies', { visible: true })
  await page.click('#extBrowseMovies')
  await page.waitForSelector('#extBrowseList .item', { visible: true })

  await clickDiscoverSources(page, 'f8-t2')
  await page.waitForSelector('#extSourcesList .item', { visible: true })

  await page.click('#extSourcesList .item .acts button.primary')
  await page.waitForSelector('#playerModal.open', { visible: true })

  const saveHidden = await page.evalJs("document.querySelector('#pSavePtBtn').hidden")
  assert.equal(saveHidden, false)
  const pTitle = await page.evalJs("document.querySelector('#pTitle').textContent")
  assert.ok(pTitle.length > 0)

  await waitFor(() => page.getRequests().some((r) => r.url.includes('/v1/external/stream/')), {
    timeoutMs: 10_000,
    intervalMs: 100,
    label: 'player requested /v1/external/stream/'
  })
  assert.deepEqual(page.getErrors(), [])
})

test('F8.T3: Web UI Find (#srcInput / #tab-search) unified lookup surfaces PearTube hits & magnet candidates', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(80_000, 212)
  const fixture = swarm.addTorrentFixture({
    name: 'The.Matrix.1999.1080p',
    files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
  })

  const eco = await startMockEcosystem({
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p',
        filename: 'The.Matrix.1999.1080p.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 40,
        trackers: [swarm.trackerUrl]
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const libUrl = eco.registerCdnFile('/cdn/matrix-lib.mkv', mkv, 'video/x-matroska')

  const relay = await startRelay({ runtime: RUNTIME, cinemetaUrl: `${eco.baseUrl}/cinemeta` })
  onCleanup(t, () => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })
  await ingestViaAcquire(relay, { id: 'imdb:tt0133093', title: 'The Matrix 1999', url: libUrl })

  const { page } = await openUiPage(t, relay)
  await page.waitForSelector('#srcInput', { visible: true })
  await page.type('#srcInput', 'Matrix', { clear: true })

  await waitFor(
    () =>
      page.evalJs(
        "!document.querySelector('#tab-search').hidden && (location.hash.startsWith('#search/') || location.hash.startsWith('#find/'))"
      ),
    { timeoutMs: 5_000, intervalMs: 50, label: '#tab-search opened with search hash' }
  )
  await waitFor(
    () =>
      page.evalJs("(document.querySelector('#findLib')?.innerText || '').includes('The Matrix')"),
    { timeoutMs: 5_000, intervalMs: 50, label: 'local library match rendered in #findLib' }
  )

  await page.click('#srcBtn')

  await waitFor(
    () =>
      page.evalJs(`(() => {
      const extWrap = document.querySelector('#extCatalogWrap')
      const cat = document.querySelector('#extCatalogResults')?.innerText || ''
      const grp = document.querySelector('#srcGroups')?.innerText || ''
      const hasInlineMagnet = /The\\.Matrix\\.1999\\.1080p|MockStremio|Magnet/i.test(cat + '\\n' + grp)
      const hasCatalogRow = Boolean(extWrap && !extWrap.hidden && cat.includes('The Matrix'))
      return hasInlineMagnet || hasCatalogRow
    })()`),
    { timeoutMs: 10_000, intervalMs: 100, label: 'external/magnet results shown in #tab-search' }
  )

  const inlineMagnet = await page.evalJs(`(() => {
    const cat = document.querySelector('#extCatalogResults')?.innerText || ''
    const grp = document.querySelector('#srcGroups')?.innerText || ''
    return /The\\.Matrix\\.1999\\.1080p|MockStremio|Magnet/i.test(cat + '\\n' + grp)
  })()`)

  if (!inlineMagnet) {
    const clicked = await page.evalJs(`(() => {
      const items = [...document.querySelectorAll('#extCatalogResults .item')]
      const row = items.find(el => (el.textContent || '').includes('The Matrix'))
      const btn = [...(row?.querySelectorAll('button') || [])].find(b => /sources/i.test(b.textContent || ''))
      if (!btn) return false
      btn.setAttribute('data-e2e-sources', 'matrix')
      return true
    })()`)
    assert.equal(clicked, true, 'expected Sources button on #extCatalogResults Matrix row')
    await page.click('[data-e2e-sources="matrix"]')
    await page.waitForSelector('dialog#extSourcesDlg[open]', { visible: true })
    const sourcesText = await waitFor(
      () =>
        page.evalJs(`(() => {
        const items = [...document.querySelectorAll('#extSourcesList .item')]
        if (items.length < 2) return ''
        return items.map(i => i.textContent || '').join('\\n')
      })()`),
      {
        timeoutMs: 10_000,
        intervalMs: 100,
        label: 'PearTube + magnet candidates in #extSourcesList'
      }
    )
    assert.match(sourcesText, /PearTube/i)
    assert.match(sourcesText, /The\.Matrix\.1999\.1080p|MockStremio|Magnet/i)
  }

  const reqs = page.getRequests()
  for (const r of reqs) {
    assert.equal(
      r.url.startsWith(eco.baseUrl),
      false,
      `browser leaked request to mock ecosystem: ${r.url}`
    )
    assert.ok(
      r.url.startsWith(relay.url) || r.url.startsWith('data:') || r.url.startsWith('blob:'),
      `unexpected external browser request: ${r.url}`
    )
  }
  assert.deepEqual(page.getErrors(), [])
})

test('F8.T4: Web UI #playerModal Save to PearTube button (#pSavePtBtn) ingests stream into library', async (t) => {
  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  onCleanup(t, () => swarm.close())

  const mkv = buildSyntheticMkv(80_000, 213)
  const fixture = swarm.addTorrentFixture({
    name: 'The.Matrix.1999.1080p',
    files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mkv }]
  })

  const eco = await startMockEcosystem({
    torrents: [
      {
        source: 'stremio',
        imdbId: 'tt0133093',
        title: 'The.Matrix.1999.1080p',
        filename: 'The.Matrix.1999.1080p.mkv',
        infoHash: fixture.infoHash,
        fileIdx: 0,
        sizeBytes: mkv.length,
        seeders: 40,
        trackers: [swarm.trackerUrl]
      }
    ]
  })
  onCleanup(t, () => eco.close())

  const relay = await startRelay({ runtime: RUNTIME, cinemetaUrl: `${eco.baseUrl}/cinemeta` })
  onCleanup(t, () => relay.close())

  await relay.apiJson('/v1/external/config', {
    method: 'PUT',
    body: {
      torrent: { enabled: true, dhtEnabled: false },
      indexers: [
        { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
      ]
    }
  })

  const { page } = await openUiPage(t, relay, '#discover')
  await page.waitForSelector('#extBrowseMovies', { visible: true })
  await page.click('#extBrowseMovies')
  await page.waitForSelector('#extBrowseList .item', { visible: true })
  await clickDiscoverSources(page, 'f8-t4')
  await page.waitForSelector('#extSourcesList .item', { visible: true })
  await page.click('#extSourcesList .item .acts button.primary')
  await page.waitForSelector('#playerModal.open #pSavePtBtn:not([hidden])', { visible: true })

  await page.click('#pSavePtBtn')

  await waitFor(
    async () => {
      const res = await relay.apiJson('/v1/entries')
      if (res.status !== 200) return false
      const list = Array.isArray(res.data?.results) ? res.data.results : []
      return list.some(
        (e) => e.id === 'imdb:tt0133093' && (e.local || (e.size > 0 && e.cachedBytes >= e.size))
      )
    },
    { timeoutMs: 25_000, intervalMs: 150, label: 'saved entry appears in /v1/entries' }
  )

  await page.goto(`${relay.url}/#watch`)
  await waitFor(
    () =>
      page.evalJs("(document.querySelector('#entries')?.innerText || '').includes('The Matrix')"),
    { timeoutMs: 10_000, intervalMs: 100, label: 'saved title rendered in #watch' }
  )
  assert.deepEqual(page.getErrors(), [])
})

test('F8.T5: Web UI #find/<query> alias & #settings Network privateRouting reflection', async (t) => {
  const relay = await startRelay({ runtime: RUNTIME })
  onCleanup(t, () => relay.close())

  const { page } = await openUiPage(t, relay, '#find/Matrix')
  await page.waitForSelector('#tab-search:not([hidden])', { visible: true })
  const inputVal = await page.evalJs("document.querySelector('#srcInput').value")
  assert.equal(inputVal, 'Matrix')

  await page.goto(`${relay.url}/#settings`)
  await page.waitForSelector('#set-privateRouting', { visible: true })

  const settingsRes = await relay.apiJson('/v1/settings')
  assert.equal(settingsRes.status, 200)
  const expectedPriv = Boolean(settingsRes.data.settings.privateRouting.value)
  const uiPriv = await page.evalJs("Boolean(document.querySelector('#set-privateRouting').checked)")
  assert.equal(uiPriv, expectedPriv)
  assert.deepEqual(page.getErrors(), [])
})

test('F8.T6: Multi-runtime HTTP parity check across configured runtimes', async (t) => {
  const eco = await startMockEcosystem({ tbToken: 'tb-parity-secret' })
  onCleanup(t, () => eco.close())

  const runtimes = process.env.PEARTUBE_E2E_RUNTIME === 'both' ? ['js', 'rust'] : [RUNTIME]

  for (const runtime of runtimes) {
    const relay = await startRelay({
      runtime,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    onCleanup(t, () => relay.close())

    const putRes = await relay.apiJson('/v1/external/config', {
      method: 'PUT',
      body: {
        torrent: { enabled: true, cacheMaxMb: 128, dhtEnabled: false },
        debrid: [
          {
            id: 'tb1',
            type: 'torbox',
            name: 'TorBox',
            apiKey: 'tb-parity-secret',
            baseUrl: `${eco.baseUrl}/tb`
          }
        ],
        indexers: [
          { id: 'ix-stremio', type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio` }
        ]
      }
    })
    assert.equal(putRes.status, 200)
    assert.equal(putRes.text.includes('tb-parity-secret'), false)
    assert.equal(putRes.data.capabilities.torrent.available, true)
    assert.equal(putRes.data.capabilities.torrent.mode, 'embedded')
    assert.equal(putRes.data.capabilities.ready, true)

    const searchRes = await relay.apiJson('/v1/external/search', {
      method: 'POST',
      body: { id: 'imdb:tt0133093', type: 'movie', title: 'The Matrix' }
    })
    assert.equal(searchRes.status, 200)
    assert.ok(Array.isArray(searchRes.data.candidates))
    assert.ok(Array.isArray(getPearTubeHits(searchRes.data)))

    const manifestRes = await relay.apiJson('/manifest.json')
    assert.equal(manifestRes.status, 200)
    assert.equal(manifestRes.data.id, 'org.peartube.p2p')
  }
})
