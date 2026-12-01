// Real headless browser E2E verification for Web Relay UI Socratic Craft & Liked Songs upgrades.
// Boots a real PearTube node (`createNode` + isolated HyperDHT testnet) and real HTTP relay (`createApi`)
// in-process, ingests real FLAC audio and series episodes into Hyperblobs, and drives
// `$PUPPETEER_EXECUTABLE_PATH` over CDP.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'
import { createSettings } from '../src/settings.js'

const TOKEN = randomBytes(16).toString('hex')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
  '1f15c4890000000d49444154789c6360f8ffff3f0005fe02fea7d6a4a40000000049454e44ae426082',
  'hex'
)

function bytesFor (name, size = 128_000) {
  const out = Buffer.alloc(size)
  let block = createHash('sha256').update(name).digest()
  for (let i = 0; i < size; i += 32) {
    block.copy(out, i)
    block = createHash('sha256').update(block).digest()
  }
  return out
}

function makeFlacBytes ({ artist, album, title, trackNo, hz, secs = 30 }) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-craft-flac-'))
  const file = join(dir, `0${trackNo}.flac`)
  try {
    execFileSync('ffmpeg', [
      '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=${secs}`,
      '-metadata', 'title=' + title,
      '-metadata', 'artist=' + artist,
      '-metadata', 'album=' + album,
      '-metadata', 'track=' + String(trackNo),
      file
    ])
    return readFileSync(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function startArtStub () {
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (url.pathname === '/poster.png' || url.pathname === '/backdrop.png' || url.pathname === '/logo.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length })
      return res.end(req.method === 'HEAD' ? undefined : PNG)
    }
    res.writeHead(404)
    res.end()
  })
  const stub = { srv, base: '' }
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => {
    stub.base = 'http://127.0.0.1:' + srv.address().port
    resolve(stub)
  }))
}

async function waitForTab (port) {
  for (let i = 0; i < 100; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const target = list.find(t => t.type === 'page')
    if (target) return target
    await sleep(100)
  }
  return null
}

async function launchBrowser () {
  const exe = process.env.PUPPETEER_EXECUTABLE_PATH
  assert.ok(exe && existsSync(exe), 'PUPPETEER_EXECUTABLE_PATH must point at a Chromium-family browser')
  const dir = mkdtempSync(join(tmpdir(), 'peartube-craft-browser-'))
  const proc = spawn(exe, [
    '--headless=new',
    '--remote-debugging-port=0',
    '--user-data-dir=' + dir,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--enable-unsafe-swiftshader',
    '--disable-extensions',
    '--use-mock-keychain',
    '--password-store=basic',
    '--disable-sync',
    '--disable-features=BraveWallet,BraveRewards,BraveNews',
    '--autoplay-policy=no-user-gesture-required',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    'about:blank'
  ], { stdio: 'ignore' })
  const portFile = join(dir, 'DevToolsActivePort')
  let ws = null
  try {
    for (let i = 0; i < 200 && !existsSync(portFile); i++) await sleep(100)
    assert.ok(existsSync(portFile), 'browser did not write DevToolsActivePort')
    const port = readFileSync(portFile, 'utf8').split('\n')[0]
    const target = await waitForTab(port)
    assert.ok(target, 'browser opened no tab within 10 s')
    ws = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = reject
    })
  } catch (err) {
    proc.kill('SIGKILL')
    await sleep(300)
    rmSync(dir, { recursive: true, force: true })
    throw err
  }

  let seq = 0
  const pending = new Map()
  const issues = []
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) reject(new Error(m.error.message))
      else resolve(m.result)
      return
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      issues.push('console.error: ' + m.params.args.map(a => a.value ?? a.description).join(' '))
    }
    if (m.method === 'Runtime.exceptionThrown') {
      issues.push('exception: ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text))
    }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/^\[\.WebGL-[^\]]*\]GL Driver Message/.test(m.params.entry.text)) {
      issues.push('log.error: ' + m.params.entry.text + ' ' + (m.params.entry.url || ''))
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Runtime.enable')
  await send('Log.enable')
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false })

  const evaluate = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
    return r.result.value
  }
  const waitFor = async (expression, what, ms = 12_000) => {
    const until = Date.now() + ms
    let lastErr = null
    while (Date.now() < until) {
      try {
        if (await evaluate(`Boolean(${expression})`)) return
        lastErr = null
      } catch (err) {
        lastErr = err
      }
      await sleep(80)
    }
    throw new Error('timed out waiting for ' + what + (lastErr ? ' (' + lastErr.message + ')' : ''))
  }
  const close = async () => {
    try { ws.close() } catch (err) { void err }
    proc.kill('SIGTERM')
    await new Promise(resolve => {
      const t = setTimeout(() => { proc.kill('SIGKILL'); resolve() }, 3000)
      proc.once('exit', () => { clearTimeout(t); resolve() })
    })
    rmSync(dir, { recursive: true, force: true })
  }
  return { send, evaluate, waitFor, issues, close }
}

test('Socratic Craft & Liked Songs real browser E2E', { timeout: 120_000 }, async () => {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-craft-node-'))
  const artStub = await startArtStub()
  const testnet = await createTestnet(2)
  let node = null
  let apiSrv = null
  let browser = null

  try {
    node = await createNode({
      storage,
      bootstrap: testnet.bootstrap,
      streamHost: '127.0.0.1',
      streamPort: 0
    })

    // Ingest real 30s FLAC album tracks + 2 series episodes into the real PearTube node
    const track1 = makeFlacBytes({ artist: 'Test Band', album: 'First Light', title: 'Dawn (feat. Guest)', trackNo: 1, hz: 440, secs: 30 })
    const track2 = makeFlacBytes({ artist: 'Test Band', album: 'First Light', title: 'Horizon', trackNo: 2, hz: 550, secs: 30 })
    const op1 = await node.put({
      id: 'album:0123456789abcdef0123:s01e01',
      title: 'Test Band · First Light',
      music: { artist: 'Test Band', title: 'Dawn (feat. Guest)', year: 2025 }
    }, Readable.from([track1]))
    await node.append(op1)
    const op2 = await node.put({
      id: 'album:0123456789abcdef0123:s01e02',
      title: 'Test Band · First Light',
      music: { artist: 'Test Band', title: 'Horizon', year: 2025 }
    }, Readable.from([track2]))
    await node.append(op2)
    const ep1 = await node.put({
      id: 'imdb:tt0000002:s01e01',
      title: 'Night Ferry S01E01'
    }, Readable.from([bytesFor('ep1')]))
    await node.append(ep1)
    const ep2 = await node.put({
      id: 'imdb:tt0000002:s01e02',
      title: 'Night Ferry S01E02'
    }, Readable.from([bytesFor('ep2')]))
    await node.append(ep2)

    const settings = createSettings(storage, { PEARTUBE_LAN: '0', PEARTUBE_TOKEN: TOKEN })
    apiSrv = createApi({
      node,
      token: TOKEN,
      settings,
      cast: { status: () => ({ receivers: [], active: null }) },
      chromecast: { devices: () => [], status: () => ({ active: null }) },
      external: { getConfig: () => ({ capabilities: { ready: false }, providers: [], indexers: [] }) },
      posterUrl: async () => artStub.base + '/poster.png',
      backdropUrl: async () => artStub.base + '/backdrop.png',
      logoUrl: async () => artStub.base + '/logo.png'
    })
    await new Promise(resolve => apiSrv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${apiSrv.address().port}`

    browser = await launchBrowser()
    const { send, evaluate, waitFor, issues } = browser

    await send('Page.navigate', { url: base + '/#listen' })
    await waitFor(`document.readyState === 'complete' && !!$('authForm')`, 'page loaded')
    await evaluate(`localStorage.setItem('peartube.token', ${JSON.stringify(TOKEN)}); location.reload(); true`)
    await waitFor(`document.body?.classList.contains('loaded') && document.querySelectorAll('#albums .album-card').length === 1`, 'album card rendered on Listen')

    // 1. Optical Frame styling & zero resting corner play buttons on album cards
    const frameCheck = await evaluate(`(() => {
      const sleeve = document.querySelector('#albums .album-card .sleeve')
      const shadow = getComputedStyle(sleeve).boxShadow
      const afterShadow = getComputedStyle(sleeve, '::after').boxShadow
      const cornerPlays = document.querySelectorAll('#albums .album-card .album-play').length
      return { shadow, afterShadow, cornerPlays }
    })()`)
    assert.equal(frameCheck.cornerPlays, 0, 'no resting corner play badges on album cards')
    assert.ok(
      frameCheck.shadow.includes('140, 145, 160') || frameCheck.afterShadow.includes('140, 145, 160'),
      'optical hairline frame present on album sleeve: ' + JSON.stringify(frameCheck)
    )

    // Open album detail page
    await evaluate(`document.querySelector('#albums .album-card .album-open').click(); true`)
    await waitFor(`$('detailTitle')?.textContent === 'First Light'`, 'album detail page')

    // 2. Starring a song -> heart fills -> persists across full reload -> appears in #listen/liked -> unliking shows Undo -> Undo restores
    await evaluate(`document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn').click(); true`)
    await waitFor(`document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn')?.getAttribute('aria-pressed') === 'true'`, 'heart filled on album track')

    const storedLiked = await evaluate(`JSON.parse(localStorage.getItem('peartube.likedSongs.v1') || '[]')`)
    assert.equal(storedLiked.length, 1, 'one liked song stored in localStorage')
    assert.equal(storedLiked[0].id, 'song:test band|dawn', 'canonicalSongId stripped (feat. Guest)')

    // Reload and verify heart persists
    await evaluate(`window.__beforeReload = true`)
    await send('Page.reload', {})
    await waitFor(`!window.__beforeReload && document.body?.classList.contains('loaded') && $('detailTitle')?.textContent === 'First Light' && !!document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn')`, 'reloaded album detail')
    const afterReloadPressed = await evaluate(`document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn')?.getAttribute('aria-pressed')`)
    assert.equal(afterReloadPressed, 'true', 'liked heart persisted across full page reload')

    // Verify pinned Liked Songs tile on Home opens #listen/liked
    await evaluate(`location.hash = '#home'; true`)
    await waitFor(`!$('homePinned').hidden && $('homePinned').textContent.includes('Liked Songs')`, 'pinned Liked Songs tile on Home')
    await evaluate(`document.querySelector('#homePinned .liked-pin-link').click(); true`)
    await waitFor(`location.hash === '#listen/liked' && $('listenLiked').getAttribute('aria-pressed') === 'true' && document.querySelectorAll('#albums [data-track]').length === 1`, 'Liked view shows liked song')

    // Unlike -> Undo toast -> Undo restores
    await evaluate(`document.querySelector('#albums [data-track] .heart-btn').click(); true`)
    await waitFor(`!$('toast').hidden && !!document.querySelector('#toast .toast-act') && document.querySelectorAll('#albums [data-track]').length === 0`, 'Undo toast visible after unliking')
    await evaluate(`document.querySelector('#toast .toast-act').click(); true`)
    await waitFor(`document.querySelectorAll('#albums [data-track]').length === 1`, 'Undo restored liked song')

    // 3. Calm Provenance Truth Line on Album detail -> toggles 3-row disclosure panel
    await evaluate(`location.hash = '#listen'; true`)
    await waitFor(`document.querySelectorAll('#albums .album-card').length === 1`, 'back on Listen')
    await evaluate(`document.querySelector('#albums .album-card .album-open').click(); true`)
    await waitFor(`$('detailTitle')?.textContent === 'First Light'`, 'album detail for provenance')

    const albumProvBefore = await evaluate(`(() => {
      const btn = document.querySelector('#detail .prov-trigger')
      const panel = document.querySelector('#detail .prov-panel')
      return { text: btn?.textContent || '', expanded: btn?.getAttribute('aria-expanded'), hidden: panel?.hidden, rows: panel?.querySelectorAll('.prov-row').length || 0 }
    })()`)
    assert.ok(albumProvBefore.text.includes('At Home'), 'album provenance shows At Home: ' + albumProvBefore.text)
    assert.equal(albumProvBefore.expanded, 'false')
    assert.equal(albumProvBefore.hidden, true)
    assert.equal(albumProvBefore.rows, 3, 'provenance disclosure panel has 3 rows')

    await evaluate(`document.querySelector('#detail .prov-trigger').click(); true`)
    await waitFor(`document.querySelector('#detail .prov-trigger')?.getAttribute('aria-expanded') === 'true' && !document.querySelector('#detail .prov-panel').hidden`, 'album provenance panel expanded')

    // 4. Signal-Weave Scrubber -> seeking >= 15s shows Seek-Undo pill -> click restores -> #npClose dismisses dock
    await evaluate(`document.querySelector('#detail [data-album]').click(); true`)
    await waitFor(`!$('np').hidden && !$('npSeek').disabled && Number($('npSeek').max) >= 25`, 'audio dock active with 30s FLAC')

    const beforeSeek = await evaluate(`musicPosition()`)
    await evaluate(`(() => {
      const s = $('npSeek')
      s.value = '22'
      s.dispatchEvent(new Event('input'))
      s.dispatchEvent(new Event('change'))
      return true
    })()`)
    await waitFor(`!$('npSeekUndo').hidden && $('npSeekUndo').textContent.startsWith('Jump back to ')`, 'Seek-Undo pill visible after >= 15s seek')

    const jumpedPos = await evaluate(`musicPosition()`)
    assert.ok(jumpedPos >= 20, 'playback jumped to ~22s, got ' + jumpedPos)

    await evaluate(`$('npSeekUndo').click(); true`)
    await waitFor(`$('npSeekUndo').hidden`, 'Seek-Undo pill hidden after clicking Jump back')
    const restoredPos = await evaluate(`musicPosition()`)
    assert.ok(Math.abs(restoredPos - beforeSeek) < 3, `Seek-Undo restored timestamp near ${beforeSeek}s, got ${restoredPos}s`)

    // Dismiss dock cleanly via #npClose
    await evaluate(`$('npClose').click(); true`)
    await waitFor(`$('np').hidden && !document.body.classList.contains('np-on')`, 'dock dismissed cleanly by #npClose')

    // Series Title Detail: Cinema backdrop + 12-stop scrim + ClearLogo + Provenance + Blur unwatched spoilers toggle
    await evaluate(`location.hash = '#watch/series'; true`)
    await waitFor(`document.querySelectorAll('#entries .tile').length === 1`, 'series tile on Watch')
    await evaluate(`document.querySelector('#entries .tile').click(); true`)
    await waitFor(`$('detailTitle')?.textContent === 'Night Ferry'`, 'Night Ferry title detail')

    const titleCheck = await evaluate(`(() => {
      const hero = document.querySelector('#detail .cinema-hero')
      const scrim = document.querySelector('#detail .cinema-scrim')
      const provBtn = document.querySelector('#detail .prov-trigger')
      const spoilerBtn = $('spoilerBlurBtn')
      return { hasHero: Boolean(hero), hasScrim: Boolean(scrim), provText: provBtn?.textContent || '', hasSpoilerBtn: Boolean(spoilerBtn) }
    })()`)
    assert.equal(titleCheck.hasHero, true, 'Cinema backdrop hero rendered on IMDb title detail')
    assert.equal(titleCheck.hasScrim, true, '12-stop cubic scrim rendered')
    assert.ok(titleCheck.provText.includes('At Home'), 'title detail provenance truth line rendered')
    assert.equal(titleCheck.hasSpoilerBtn, true, 'Blur unwatched spoilers pill rendered for multi-episode series')

    await evaluate(`$('spoilerBlurBtn').click(); true`)
    await waitFor(`$('spoilerBlurBtn')?.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('#detail .spoiler-row').length === 2`, 'unwatched episodes blurred when spoiler pill toggled')

    // 5. Zero uncaught page errors or console errors
    assert.deepEqual(issues, [], 'zero uncaught page or console errors')
  } finally {
    if (browser) await browser.close()
    if (apiSrv) {
      apiSrv.closeAllConnections()
      await new Promise(resolve => apiSrv.close(resolve))
    }
    if (node) await node.close()
    await testnet.destroy()
    artStub.srv.closeAllConnections()
    artStub.srv.close()
    rmSync(storage, { recursive: true, force: true })
  }
})
