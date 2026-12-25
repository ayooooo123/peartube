// Contract & headless CDP browser checks for unified Web Relay UI in src/ui.js.
import assert from 'node:assert/strict'
import { createServer as createHttpServer } from 'node:http'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { page as uiHtml } from '../src/ui.js'
import { waitFor } from './e2e_unified/lib/assertions.mjs'
import { launchBrowser } from './e2e_unified/lib/cdp-browser.mjs'
import { buildSyntheticMkv, createLocalSwarm } from './e2e_unified/lib/local-torrent-swarm.mjs'
import { startRelay, startTestnet } from './e2e_unified/lib/relay-harness.mjs'

const BROWSER_CANDIDATES = [
  process.env.PUPPETEER_EXECUTABLE_PATH || '',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/brave-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser'
].filter(Boolean)

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8ffff3f0005fe02fea7d6a4a40000000049454e44ae426082',
  'hex'
)

function hasBrowserBinary() {
  return BROWSER_CANDIDATES.some((p) => existsSync(p))
}

function listenHttp(handler) {
  return new Promise((resolve, reject) => {
    const srv = createHttpServer(handler)
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(() => r()))
      })
    })
  })
}

async function createUiMockEcosystem(swarm, mediaSize) {
  let baseUrl = ''
  const srv = await listenHttp(async (req, res) => {
    const u = new URL(req.url, baseUrl)
    const sendJson = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (
      u.pathname === '/cinemeta/catalog/movie/top.json' ||
      u.pathname.startsWith('/cinemeta/catalog/movie/search=')
    ) {
      return sendJson(200, {
        metas: [
          {
            id: 'tt0133093',
            type: 'movie',
            name: 'The Matrix',
            releaseInfo: '1999',
            poster: `${baseUrl}/poster/tt0133093.png`,
            description: 'Cyberpunk test title'
          }
        ]
      })
    }
    if (
      u.pathname === '/cinemeta/catalog/series/top.json' ||
      u.pathname.startsWith('/cinemeta/catalog/series/search=')
    ) {
      return sendJson(200, {
        metas: [
          {
            id: 'tt0944947',
            type: 'series',
            name: 'Game of Thrones',
            releaseInfo: '2011',
            poster: `${baseUrl}/poster/tt0944947.png`,
            description: 'Series test title'
          }
        ]
      })
    }
    if (u.pathname === '/cinemeta/meta/movie/tt0133093.json') {
      return sendJson(200, {
        meta: {
          id: 'tt0133093',
          type: 'movie',
          name: 'The Matrix',
          releaseInfo: '1999',
          poster: `${baseUrl}/poster/tt0133093.png`
        }
      })
    }
    if (u.pathname === '/cinemeta/meta/series/tt0944947.json') {
      return sendJson(200, {
        meta: {
          id: 'tt0944947',
          type: 'series',
          name: 'Game of Thrones',
          releaseInfo: '2011',
          poster: `${baseUrl}/poster/tt0944947.png`,
          videos: [{ id: 'tt0944947:1:1', season: 1, episode: 1, title: 'Winter Is Coming' }]
        }
      })
    }
    if (u.pathname.startsWith('/poster/')) {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(TINY_PNG.length) })
      res.end(TINY_PNG)
      return
    }
    if (u.pathname === '/stremio/manifest.json') {
      return sendJson(200, { id: 'mock.ui', name: 'MockUI', version: '1.0.0' })
    }
    if (u.pathname.startsWith('/stremio/stream/')) {
      return sendJson(200, {
        streams: [
          {
            name: 'MockUI\n1080p',
            title: 'The.Matrix.1999.1080p.BluRay.x264',
            infoHash: swarm.infoHash,
            fileIdx: 0,
            sources: [`tracker:${swarm.trackerUrl}`],
            behaviorHints: { filename: 'The.Matrix.1999.1080p.mkv', videoSize: mediaSize }
          }
        ]
      })
    }
    res.writeHead(404)
    res.end('not found')
  })
  baseUrl = srv.url
  return srv
}

test('src/ui.js single-file markup and controls match M4 unified UI contract', () => {
  assert.ok(
    uiHtml.includes('id="extUnifiedWrap"'),
    'Discover search includes unified streams section'
  )
  assert.ok(uiHtml.includes('id="extUnifiedResults"'), 'Unified streams list element exists')
  assert.ok(uiHtml.includes("id: 'extTorrentForm'"), 'Settings includes embedded BitTorrent form')
  assert.ok(
    uiHtml.includes("id: 'extTorrentEnabled'"),
    'Settings includes embedded BitTorrent toggle'
  )
  assert.ok(
    uiHtml.includes("id: 'extShareMagnetIndex'"),
    'Settings includes shareMagnetIndex toggle'
  )
  assert.ok(
    uiHtml.includes("id: 'extAllowClearnet'"),
    'Settings includes allowExternalOverClearnet toggle'
  )
  assert.ok(uiHtml.includes("'Sources S1E1'"), 'Discover series row uses Sources S1E1 button label')
  assert.equal(uiHtml.includes('needs_engine'), false, 'Web UI must never reference needs_engine')
  assert.equal(
    uiHtml.includes('extState.config'),
    false,
    'Dead extState.config reference must stay removed'
  )
  assert.ok(
    uiHtml.includes('if (S.settings && !needsToken) loadExternalConfig()'),
    'External config preload is auth-gated'
  )
})

test(
  'Web UI loads external config after auth, renders Sources S1E1, unified search, and embedded BT settings',
  {
    skip: !hasBrowserBinary() ? 'Chromium/Brave executable not installed' : false
  },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'peartube-unified-ui-'))
    const mediaBytes = buildSyntheticMkv(128 * 1024)
    let swarm = null
    let eco = null
    let testnet = null
    let relay = null
    let gatedRelay = null
    let browser = null

    t.after(async () => {
      await Promise.allSettled([
        browser?.close(),
        relay?.close(),
        gatedRelay?.close(),
        testnet?.close(),
        eco?.close(),
        swarm?.close()
      ])
      rmSync(dir, { recursive: true, force: true })
    })

    swarm = await createLocalSwarm()
    const fixture = swarm.addTorrentFixture({
      files: [{ path: 'The.Matrix.1999.1080p.mkv', data: mediaBytes }]
    })
    eco = await createUiMockEcosystem(
      { infoHash: fixture.infoHash, trackerUrl: swarm.trackerUrl },
      mediaBytes.length
    )
    testnet = await startTestnet(2)

    relay = await startRelay({
      runtime: 'js',
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.url}/cinemeta`
    })

    const putRes = await relay.apiJson('/v1/external/config', {
      method: 'PUT',
      body: {
        shareMagnetIndex: true,
        torrent: { enabled: true, dhtEnabled: false },
        indexers: [{ type: 'stremio', url: `${eco.url}/stremio`, enabled: true }]
      }
    })
    assert.equal(putRes.status, 200)

    browser = await launchBrowser()
    const page = await browser.openPage(relay.url)

    await waitFor(() => page.evalJs('typeof extCfg !== "undefined" && Boolean(extCfg)'), {
      label: 'startup extCfg load'
    })

    // Discover Movies shows 'Sources', Series shows 'Sources S1E1'
    await page.click('a[data-tab="discover"]')
    // The creators' answer changes the height of the feed above the chips. A click measured before it misses the chip.
    await waitFor(() => page.evalJs('discState.loaded && !discState.loadingCreators'), {
      label: 'Discover creators load'
    })
    await page.waitForSelector('#extBrowseMovies', { visible: true })
    await page.click('#extBrowseMovies')
    await waitFor(
      () =>
        page.evalJs(`(() => {
    const btns = [...document.querySelectorAll('#extBrowseList button')].map(b => b.textContent.trim())
    return btns.includes('Sources')
  })()`),
      { label: 'Discover Movies Sources button' }
    )

    await page.click('#extBrowseSeries')
    await waitFor(
      () =>
        page.evalJs(`(() => {
    const btns = [...document.querySelectorAll('#extBrowseList button')].map(b => b.textContent.trim())
    return btns.includes('Sources S1E1')
  })()`),
      { label: 'Discover Series Sources S1E1 button' }
    )

    // Unified search renders #extUnifiedWrap in #tab-search
    await page.type('#srcInput', 'tt0133093', { clear: true })
    await page.click('#srcBtn')
    await waitFor(
      () =>
        page.evalJs(`(() => {
    const wrap = document.getElementById('extUnifiedWrap')
    return wrap && !wrap.hidden && document.querySelectorAll('#extUnifiedResults .item').length >= 1
  })()`),
      { label: 'unified stream results rendered in Find' }
    )

    // Settings card renders embedded BitTorrent controls and Test BitTorrent succeeds
    await page.click('a[data-tab="settings"]')
    await page.waitForSelector('#extTorrentForm', { visible: true })
    const btSummary = await page.evalJs(
      'document.getElementById("externalSettingsCard")?.textContent || ""'
    )
    assert.ok(
      btSummary.includes('BitTorrent & P2P Magnet Index'),
      'BitTorrent & P2P settings header rendered'
    )
    await page.evalJs(`(() => {
    const btns = [...document.querySelectorAll('#externalSettingsCard button')]
    const btn = btns.find(b => b.textContent.trim() === 'Test BitTorrent')
    btn.click()
  })()`)
    await waitFor(
      () =>
        page.evalJs(`(() => {
    const t = document.getElementById('toast')?.textContent || ''
    const m = document.getElementById('extCfgMsg')?.textContent || ''
    return t.includes('BitTorrent') || m.includes('BitTorrent')
  })()`),
      { label: 'Test BitTorrent result toast' }
    )
    // What Save would send, with private routing off and then on.
    const sends = (priv) =>
      page.evalJs(`(() => {
        const was = S.status.privateRouting
        S.status.privateRouting = ${priv}
        paintExternalSettings()
        const patch = torrentPatch()
        S.status.privateRouting = was
        paintExternalSettings()
        return ['dhtEnabled' in patch.torrent, 'shareMagnetIndex' in patch]
      })()`)
    assert.deepEqual(await sends(false), [true, true], 'Save sends both P2P switches')
    assert.deepEqual(await sends(true), [false, false], 'Private routing keeps the saved values')
    assert.deepEqual(
      page.getErrors(),
      [],
      'no page errors or 4xx/5xx requests on authenticated page'
    )

    // Token-gated relay startup does NOT trigger 401 before sign-in
    gatedRelay = await startRelay({
      runtime: 'js',
      bootstrap: testnet.bootstrap,
      cinemetaUrl: `${eco.url}/cinemeta`,
      token: 'secret-token-123'
    })
    const gatedPage = await browser.openPage(gatedRelay.url)
    await waitFor(
      () =>
        gatedPage.evalJs(
          'Boolean(document.getElementById("authForm") && !document.getElementById("authForm").hidden)'
        ),
      {
        label: 'authForm visible on token-protected relay'
      }
    )
    const early401s = gatedPage
      .getRequests()
      .filter((r) => r.url.includes('/v1/external/config') && r.status === 401)
    assert.deepEqual(early401s, [], 'must not request /v1/external/config before owner signs in')
  }
)
