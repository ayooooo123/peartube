import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { waitFor } from './lib/assertions.mjs'
import { launchBrowser } from './lib/cdp-browser.mjs'
import { createLocalSwarm } from './lib/local-torrent-swarm.mjs'
import { startMockEcosystem } from './lib/mock-ecosystem.mjs'
import { startRelay, startTestnet } from './lib/relay-harness.mjs'

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8ffff3f0005fe02fea7d6a4a40000000049454e44ae426082',
  'hex'
)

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

function createPlayableMkv(dir, filename, secs = 5) {
  const outPath = join(dir, filename)
  execFileSync('ffmpeg', [
    '-loglevel',
    'error',
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=320x180:rate=24',
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=440:sample_rate=48000',
    '-t',
    String(secs),
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    '-g',
    '24',
    '-c:a',
    'aac',
    outPath
  ])
  return readFileSync(outPath)
}

function assertLoopbackOnlyRequests(requests, label) {
  const thirdParty = requests.filter((r) => {
    const url = String(r?.url || '')
    if (!url || url.startsWith('blob:') || url.startsWith('data:') || url === 'about:blank')
      return false
    try {
      const parsed = new URL(url)
      return parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost'
    } catch {
      return true
    }
  })
  assert.deepEqual(thirdParty, [], `${label}: unexpected third-party browser requests`)
}

async function clickRowButton(page, listSelector, rowMatch, btnLabel, tag) {
  const found = await waitFor(
    () =>
      page.evalJs(`(() => {
    const items = [...document.querySelectorAll(${JSON.stringify(`${listSelector} .item`)})]
    const needle = ${JSON.stringify(rowMatch.toLowerCase())}
    const wantBtn = ${JSON.stringify(btnLabel.toLowerCase())}
    for (const item of items) {
      if (!(item.textContent || '').toLowerCase().includes(needle)) continue
      const btn = [...item.querySelectorAll('button')].find(b => (b.textContent || '').trim().toLowerCase() === wantBtn)
      if (!btn) continue
      btn.setAttribute('data-e2e-pick', ${JSON.stringify(tag)})
      return true
    }
    return false
  })()`),
    {
      timeoutMs: 20_000,
      intervalMs: 100,
      label: `button "${btnLabel}" in ${listSelector} matching "${rowMatch}"`
    }
  )
  assert.equal(found, true)
  await page.click(`[data-e2e-pick="${tag}"]`)
}

async function waitForPlaybackAdvancing(page, label) {
  await page.waitForSelector('#playerModal.open', { visible: true, timeoutMs: 20_000 })
  await waitFor(
    () =>
      page.evalJs(`(() => {
      const modal = document.getElementById('playerModal')
      if (!modal || !modal.classList.contains('open')) return false
      const clock = (document.getElementById('pClock')?.textContent || '').split('/')[0] || ''
      return /[1-9]/.test(clock)
    })()`),
    { timeoutMs: 45_000, intervalMs: 200, label: `player clock advancing (${label})` }
  )
}

async function buildMediaEcosystem(cleanups) {
  const fixtureDir = mkdtempSync(join(tmpdir(), 'peartube-e2e-webui-'))
  cleanups.push(() => rmSync(fixtureDir, { recursive: true, force: true }))

  const movieBuf = createPlayableMkv(fixtureDir, 'matrix.mkv', 5)
  const ep1Buf = createPlayableMkv(fixtureDir, 'bb-s01e01.mkv', 5)
  const ep2Buf = createPlayableMkv(fixtureDir, 'bb-s01e02.mkv', 5)

  const swarm = await createLocalSwarm({ pieceLength: 16384 })
  cleanups.push(() => swarm.close())

  const movieFix = swarm.addTorrentFixture({
    name: 'The.Matrix.1999.1080p.BluRay.x264',
    files: [{ path: 'The.Matrix.1999.1080p.BluRay.x264.mkv', data: movieBuf }]
  })
  const seriesFix = swarm.addTorrentFixture({
    name: 'Breaking.Bad.S01.1080p.WEB-DL',
    files: [
      { path: 'Breaking.Bad.S01E01.mkv', data: ep1Buf },
      { path: 'Breaking.Bad.S01E02.mkv', data: ep2Buf }
    ]
  })

  const catalogMetas = [
    {
      id: 'tt0133093',
      type: 'movie',
      name: 'The Matrix',
      releaseInfo: '1999',
      imdbRating: '8.7',
      genres: ['Action', 'Sci-Fi']
    },
    {
      id: 'tt0903747',
      type: 'series',
      name: 'Breaking Bad',
      releaseInfo: '2008-2013',
      imdbRating: '9.5',
      genres: ['Crime', 'Drama'],
      videos: [
        { season: 1, episode: 1, number: 1, name: 'Pilot', released: '2008-01-20T00:00:00.000Z' },
        {
          season: 1,
          episode: 2,
          number: 2,
          name: 'Cat in the Bag',
          released: '2008-01-27T00:00:00.000Z'
        }
      ]
    }
  ]

  const eco = await startMockEcosystem({ catalogMetas })
  cleanups.push(() => eco.close())

  const posterUrl = eco.registerCdnFile('/cdn/poster.png', TINY_PNG, 'image/png')
  for (const meta of catalogMetas) {
    meta.poster = posterUrl
    meta.background = posterUrl
  }
  eco.setTorrents([
    {
      source: 'stremio',
      imdbId: 'tt0133093',
      title: 'The.Matrix.1999.1080p.BluRay.x264',
      filename: 'The.Matrix.1999.1080p.BluRay.x264.mkv',
      infoHash: movieFix.infoHash,
      fileIdx: 0,
      sizeBytes: movieBuf.length,
      seeders: 30,
      trackers: [swarm.trackerUrl]
    },
    {
      source: 'stremio',
      imdbId: 'tt0903747',
      season: 1,
      episode: 1,
      title: 'Breaking.Bad.S01E01.1080p.WEB-DL',
      filename: 'Breaking.Bad.S01E01.mkv',
      infoHash: seriesFix.infoHash,
      fileIdx: 0,
      sizeBytes: ep1Buf.length,
      seeders: 25,
      trackers: [swarm.trackerUrl]
    },
    {
      source: 'stremio',
      imdbId: 'tt0903747',
      season: 1,
      episode: 2,
      title: 'Breaking.Bad.S01E02.1080p.WEB-DL',
      filename: 'Breaking.Bad.S01E02.mkv',
      infoHash: seriesFix.infoHash,
      fileIdx: 1,
      sizeBytes: ep2Buf.length,
      seeders: 25,
      trackers: [swarm.trackerUrl]
    }
  ])

  return { eco, swarm, movieFix, seriesFix }
}

test(
  'S5.1 Web UI: auth login, #externalSettingsCard embedded BitTorrent controls & Stremio indexer config',
  { timeout: 90_000 },
  async (t) => {
    const cleanups = createCleanups()
    t.after(() => cleanups.run())

    const eco = await startMockEcosystem()
    cleanups.push(() => eco.close())
    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())

    const token = randomBytes(16).toString('hex')
    const relayA = await startRelay({
      runtime: 'js',
      token,
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => relayA.close())

    const browser = await launchBrowser()
    cleanups.push(() => browser.close())
    const page = await browser.openPage(relayA.url)
    cleanups.push(() => page.close())

    await page.waitForSelector('#authForm', { visible: true })
    await page.type('#tokenInput', 'wrong-token', { clear: true })
    await page.click('#authForm button[type="submit"]')
    await waitFor(
      () => page.evalJs("Boolean(document.getElementById('authMsg')?.textContent.trim())"),
      { timeoutMs: 10_000, label: 'auth error message' }
    )

    await page.type('#tokenInput', token, { clear: true })
    await page.click('#authForm button[type="submit"]')
    await waitFor(() => page.evalJs("document.getElementById('authForm')?.hidden === true"), {
      timeoutMs: 10_000,
      label: 'auth form hidden after sign in'
    })

    const preSignInErrors = page.getErrors()
    assert.ok(
      preSignInErrors.length <= 1,
      `Expected at most 1 auth error before sign-in, got: ${JSON.stringify(preSignInErrors)}`
    )
    for (const err of preSignInErrors) {
      assert.match(err, /401 \(Unauthorized\).*\/v1\/settings/)
    }

    await page.click('a[data-tab="settings"]')
    await page.waitForSelector('#externalSettingsCard', { visible: true })
    await page.waitForSelector('#extSettingsDyn', { visible: true })

    // Verify embedded BitTorrent & magnet-index controls in #externalSettingsCard.
    const cardState = await waitFor(
      () =>
        page.evalJs(`(() => {
    const card = document.getElementById('externalSettingsCard')
    const dyn = document.getElementById('extSettingsDyn')
    if (!card || !dyn) return null
    const text = card.textContent || ''
    if (text.includes('Loading providers')) return null
    const inputs = [...card.querySelectorAll('input, select')].map(el => ({
      id: el.id || '',
      name: el.name || '',
      type: el.type || el.tagName.toLowerCase(),
      label: el.closest('label, .field')?.textContent || ''
    }))
    return { text, inputs }
  })()`),
      { timeoutMs: 15_000, label: '#externalSettingsCard loaded' }
    )

    assert.equal(
      /needs_engine/i.test(cardState.text),
      false,
      'Settings UI must never expose needs_engine'
    )
    assert.match(
      cardState.text,
      /embedded/i,
      'Settings UI must indicate embedded BitTorrent engine'
    )
    assert.ok(
      cardState.inputs.some((i) => /cache/i.test(`${i.id} ${i.name} ${i.label}`)),
      'Settings UI must expose cacheMaxMb control'
    )
    assert.ok(
      cardState.inputs.some((i) => /seed/i.test(`${i.id} ${i.name} ${i.label}`)),
      'Settings UI must expose seedingEnabled control'
    )
    assert.ok(
      cardState.inputs.some((i) => /magnet/i.test(`${i.id} ${i.name} ${i.label}`)),
      'Settings UI must expose shareMagnetIndex control'
    )

    // Add mock Stremio indexer via UI form.
    await page.evalJs(`(() => {
    const sel = document.getElementById('extIxType')
    sel.value = 'stremio'
    sel.dispatchEvent(new Event('change', { bubbles: true }))
  })()`)
    await page.type('#extIxUrl', `${eco.baseUrl}/stremio`, { clear: true })
    await page.evalJs(`(() => {
    const btn = document.getElementById('extIxUrl')?.closest('form')?.querySelector('button[type="submit"]')
    if (btn) btn.setAttribute('data-e2e-pick', 'add-indexer')
  })()`)
    await page.click('[data-e2e-pick="add-indexer"]')
    await waitFor(
      () =>
        page.evalJs(
          "(document.getElementById('extCfgMsg')?.textContent || '').includes('Indexer saved.')"
        ),
      { timeoutMs: 15_000, label: '#extCfgMsg Indexer saved.' }
    )

    const cfgRes = await relayA.apiJson('/v1/external/config')
    assert.equal(cfgRes.status, 200)
    assert.equal(cfgRes.data.capabilities?.torrent?.mode, 'embedded')
    assert.equal(cfgRes.data.capabilities?.torrent?.available, true)
    assert.ok(Number.isFinite(cfgRes.data.torrent?.cacheMaxMb))
    assert.equal(typeof cfgRes.data.torrent?.seedingEnabled, 'boolean')
    assert.equal(typeof cfgRes.data.shareMagnetIndex, 'boolean')
    assert.ok(
      cfgRes.data.indexers.some((ix) => ix.type === 'stremio' && ix.url.includes(eco.baseUrl))
    )

    assert.equal(
      page.getErrors().length,
      preSignInErrors.length,
      `Unexpected errors after sign-in: ${JSON.stringify(page.getErrors().slice(preSignInErrors.length))}`
    )
    assertLoopbackOnlyRequests(page.getRequests(), 'S5.1')
  }
)

test(
  'S5.2 Web UI: Unified Find & Discover -> #extSourcesDlg -> embedded BitTorrent play -> Save to PearTube',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups()
    t.after(() => cleanups.run())

    const { eco } = await buildMediaEcosystem(cleanups)
    const testnet = await startTestnet(2)
    cleanups.push(() => testnet.close())

    const relayA = await startRelay({
      runtime: 'js',
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => relayA.close())

    const putCfg = await relayA.apiJson('/v1/external/config', {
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
    assert.equal(putCfg.data.capabilities?.torrent?.mode, 'embedded')
    assert.equal(putCfg.data.capabilities?.torrent?.available, true)

    const browser = await launchBrowser()
    cleanups.push(() => browser.close())
    const page = await browser.openPage(relayA.url, { token: relayA.token })
    cleanups.push(() => page.close())

    // Browse Discover -> Movies -> Sources -> Play via embedded BitTorrent -> Save to PearTube.
    await page.click('a[data-tab="discover"]')
    await page.waitForSelector('#extBrowseMovies', { visible: true })
    await page.click('#extBrowseMovies')
    await clickRowButton(page, '#extBrowseList', 'The Matrix', 'Sources', 'matrix-sources')

    await page.waitForSelector('dialog#extSourcesDlg[open]', { visible: true })
    await clickRowButton(page, '#extSourcesList', 'Magnet', 'Play', 'matrix-play-magnet')
    await waitForPlaybackAdvancing(page, 'S5.2 movie magnet')

    await page.waitForSelector('#pSavePtBtn', { visible: true })
    await page.click('#pSavePtBtn')
    await waitFor(
      async () => {
        const entriesRes = await relayA.apiJson('/v1/entries')
        if (entriesRes.status !== 200 || !Array.isArray(entriesRes.data?.results)) return false
        return entriesRes.data.results.some((e) => e.id === 'imdb:tt0133093' && e.local)
      },
      { timeoutMs: 30_000, intervalMs: 250, label: 'saved Matrix entry in /v1/entries' }
    )

    await page.click('#pCloseBtn')
    await waitFor(
      () => page.evalJs("!document.getElementById('playerModal')?.classList.contains('open')"),
      { timeoutMs: 10_000, label: 'playerModal closed' }
    )

    // Verify Discover -> Series -> Sources S1E1 opens episode magnet candidates.
    await page.click('#extBrowseSeries')
    await clickRowButton(page, '#extBrowseList', 'Breaking Bad', 'Sources S1E1', 'bb-s1e1-sources')
    await page.waitForSelector('dialog#extSourcesDlg[open]', { visible: true })
    const bbSourcesText = await waitFor(
      () =>
        page.evalJs(`(() => {
    const items = [...document.querySelectorAll('#extSourcesList .item')]
    return items.length ? items.map(i => i.textContent || '').join('\\n') : ''
  })()`),
      { timeoutMs: 20_000, label: 'Breaking Bad S01E01 sources in dialog' }
    )
    assert.match(bbSourcesText, /Breaking\.Bad\.S01E01|Magnet/i)
    await page.click('#extSourcesClose')

    // Fresh reload WITHOUT opening #settings: #srcInput Find/Search must surface BOTH PearTube stream and magnet candidates.
    await page.goto(relayA.url)
    await page.waitForSelector('#srcInput', { visible: true })
    await page.type('#srcInput', 'The Matrix', { clear: true })
    await page.press('Enter')

    await page.waitForSelector('#tab-search', { visible: true })
    await waitFor(
      () =>
        page.evalJs(`(() => {
      const lib = document.getElementById('findLib')?.textContent || ''
      const extCat = document.getElementById('extCatalogResults')?.textContent || ''
      const srcGrp = document.getElementById('srcGroups')?.textContent || ''
      return lib.includes('The Matrix') && (extCat.includes('The Matrix') || srcGrp.includes('The Matrix'))
    })()`),
      {
        timeoutMs: 20_000,
        label:
          'unified Find/Search surfacing both PearTube library and external movie/magnet hits without visiting #settings'
      }
    )

    await clickRowButton(
      page,
      '#extCatalogResults',
      'The Matrix',
      'Sources',
      'search-matrix-sources'
    )
    await page.waitForSelector('dialog#extSourcesDlg[open]', { visible: true })
    const combinedText = await waitFor(
      () =>
        page.evalJs(`(() => {
    const items = [...document.querySelectorAll('#extSourcesList .item')]
    if (items.length < 2) return ''
    return items.map(i => i.textContent || '').join('\\n')
  })()`),
      { timeoutMs: 20_000, label: 'combined PearTube Library + Magnet sources in #extSourcesDlg' }
    )

    assert.match(combinedText, /PearTube Library/i)
    assert.match(combinedText, /Magnet|MockStremio/i)

    await page.click('#extSourcesClose')
    await page.evalJs("location.hash = '#find/Breaking'")
    await page.waitForSelector('#tab-search', { visible: true })
    await waitFor(
      () =>
        page.evalJs(`(() => {
      const panel = document.getElementById('tab-search')
      const input = document.getElementById('srcInput')
      const lib = document.getElementById('findLib')?.textContent || ''
      return Boolean(panel && !panel.hidden && input && input.value === 'Breaking' && lib.trim().length > 0)
    })()`),
      { timeoutMs: 10_000, label: '#find hash alias sets #srcInput and renders #findLib' }
    )
    await page.click('#srcBtn')
    await waitFor(
      () =>
        page.evalJs(`(() => {
      const panel = document.getElementById('tab-search')
      const extCat = document.getElementById('extCatalogResults')?.textContent || ''
      const srcGrp = document.getElementById('srcGroups')?.textContent || ''
      return Boolean(panel && !panel.hidden && (extCat.includes('Breaking Bad') || srcGrp.includes('Breaking Bad')))
    })()`),
      { timeoutMs: 15_000, label: '#find hash alias routing to unified Search for Breaking Bad' }
    )

    assert.deepEqual(page.getErrors(), [])
    assertLoopbackOnlyRequests(page.getRequests(), 'S5.2')
  }
)

test(
  'S5.3 Web UI: Two-peer P2P magnet index discovery on Peer B UI with zero external indexer contact',
  { timeout: 120_000 },
  async (t) => {
    const cleanups = createCleanups()
    t.after(() => cleanups.run())

    const { eco } = await buildMediaEcosystem(cleanups)
    const testnet = await startTestnet(3)
    cleanups.push(() => testnet.close())

    const relayA = await startRelay({
      runtime: 'js',
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => relayA.close())

    const relayB = await startRelay({
      runtime: 'js',
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.baseUrl}/cinemeta`
    })
    cleanups.push(() => relayB.close())

    const cfgA = await relayA.apiJson('/v1/external/config', {
      method: 'PUT',
      body: {
        shareMagnetIndex: true,
        torrent: { enabled: true },
        indexers: [
          { type: 'stremio', name: 'MockStremio', url: `${eco.baseUrl}/stremio`, enabled: true }
        ]
      }
    })
    assert.equal(cfgA.status, 200)

    const cfgB = await relayB.apiJson('/v1/external/config', {
      method: 'PUT',
      body: {
        shareMagnetIndex: true,
        torrent: { enabled: true },
        indexers: []
      }
    })
    assert.equal(cfgB.status, 200)
    assert.equal(cfgB.data.capabilities?.torrent?.mode, 'embedded')

    // Peer A indexes Breaking Bad S01E01 and publishes to peartube/magnet-index/v1.
    const seedSearch = await relayA.apiJson('/v1/external/search', {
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
    assert.equal(seedSearch.status, 200)
    assert.ok(seedSearch.data.candidates.length >= 1)

    // Wait until Peer B sees Peer A's P2P magnet index record over testnet before driving Browser UI.
    eco.resetCounts()
    await waitFor(
      async () => {
        const res = await relayB.apiJson('/v1/external/search', {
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
        return (
          res.status === 200 &&
          res.data?.candidates?.some((c) => (c.indexers || []).includes('PearTube P2P'))
        )
      },
      { timeoutMs: 30_000, intervalMs: 400, label: 'Peer B P2P magnet index discovery' }
    )
    assert.equal(eco.counts.totalExternalIndexers, 0)

    const browser = await launchBrowser()
    cleanups.push(() => browser.close())
    const pageB = await browser.openPage(relayB.url, { token: relayB.token })
    cleanups.push(() => pageB.close())

    await pageB.click('a[data-tab="discover"]')
    await pageB.waitForSelector('#extBrowseSeries', { visible: true })
    await pageB.click('#extBrowseSeries')
    await clickRowButton(
      pageB,
      '#extBrowseList',
      'Breaking Bad',
      'Sources S1E1',
      'peerb-s1e1-sources'
    )

    await pageB.waitForSelector('dialog#extSourcesDlg[open]', { visible: true })
    await clickRowButton(pageB, '#extSourcesList', 'PearTube P2P', 'Play', 'peerb-play-p2p')
    assert.equal(
      eco.counts.totalExternalIndexers,
      0,
      'Peer B UI must never contact external indexers'
    )

    await waitForPlaybackAdvancing(pageB, 'S5.3 Peer B P2P magnet playback')
    assert.equal(eco.counts.totalExternalIndexers, 0)
    assert.deepEqual(pageB.getErrors(), [])
    assertLoopbackOnlyRequests(pageB.getRequests(), 'S5.3')
  }
)
