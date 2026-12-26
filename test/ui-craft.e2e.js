// Real headless browser E2E verification for Web Relay UI Socratic Craft & Liked Songs upgrades.
// Boots a real PearTube node (`createNode` + isolated HyperDHT testnet) and real HTTP relay (`createApi`)
// in-process, ingests real FLAC audio and series episodes into Hyperblobs, and drives
// `$PUPPETEER_EXECUTABLE_PATH` over CDP.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import createTestnet from 'hyperdht/testnet.js'
import { createNode } from '../src/index.js'
import { createApi } from '../src/http.js'
import { page } from '../src/ui.js'
import { createSettings } from '../src/settings.js'
import { createCatalog } from '../src/node/catalog.js'
import { makeAvailabilityCtx } from './catalog-availability.test.js'

const TOKEN = randomBytes(16).toString('hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010806000000' +
    '1f15c4890000000d49444154789c6360f8ffff3f0005fe02fea7d6a4a40000000049454e44ae426082',
  'hex'
)

function bytesFor(name, size = 128_000) {
  const out = Buffer.alloc(size)
  let block = createHash('sha256').update(name).digest()
  for (let i = 0; i < size; i += 32) {
    block.copy(out, i)
    block = createHash('sha256').update(block).digest()
  }
  return out
}

function makeFlacBytes({ artist, album, title, trackNo, hz, secs = 30 }) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-craft-flac-'))
  const file = join(dir, `0${trackNo}.flac`)
  try {
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=${hz}:sample_rate=44100:duration=${secs}`,
      '-metadata',
      'title=' + title,
      '-metadata',
      'artist=' + artist,
      '-metadata',
      'album=' + album,
      '-metadata',
      'track=' + String(trackNo),
      file
    ])
    return readFileSync(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function startArtStub() {
  const srv = createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    if (
      url.pathname === '/poster.png' ||
      url.pathname === '/backdrop.png' ||
      url.pathname === '/logo.png'
    ) {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': PNG.length })
      return res.end(req.method === 'HEAD' ? undefined : PNG)
    }
    res.writeHead(404)
    res.end()
  })
  const stub = { srv, base: '' }
  return new Promise((resolve) =>
    srv.listen(0, '127.0.0.1', () => {
      stub.base = 'http://127.0.0.1:' + srv.address().port
      resolve(stub)
    })
  )
}

async function waitForTab(port) {
  for (let i = 0; i < 100; i++) {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
    const target = list.find((t) => t.type === 'page')
    if (target) return target
    await sleep(100)
  }
  return null
}

async function launchBrowser() {
  const exe = process.env.PUPPETEER_EXECUTABLE_PATH
  assert.ok(
    exe && existsSync(exe),
    'PUPPETEER_EXECUTABLE_PATH must point at a Chromium-family browser'
  )
  const dir = mkdtempSync(join(tmpdir(), 'peartube-craft-browser-'))
  const proc = spawn(
    exe,
    [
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
    ],
    { stdio: 'ignore', detached: true }
  )
  // detached makes Chrome lead its own process group. Kill the whole group: helper processes that outlive the
  // main process keep writing to the profile, and rmSync then fails with ENOTEMPTY (seen on CI, also after retries).
  const stop = async () => {
    const exited =
      proc.exitCode === null &&
      proc.signalCode === null &&
      new Promise((resolve) => proc.once('exit', resolve))
    try {
      process.kill(-proc.pid, 'SIGKILL')
    } catch (err) {
      if (err.code !== 'ESRCH') throw err // ESRCH: the group has already gone.
    }
    if (exited) await exited
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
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
    await stop()
    throw err
  }

  let seq = 0
  const pending = new Map()
  const issues = []
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) reject(new Error(m.error.message))
      else resolve(m.result)
      return
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      issues.push('console.error: ' + m.params.args.map((a) => a.value ?? a.description).join(' '))
    }
    if (m.method === 'Runtime.exceptionThrown') {
      issues.push(
        'exception: ' +
          (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text)
      )
    }
    if (
      m.method === 'Log.entryAdded' &&
      m.params.entry.level === 'error' &&
      !/^\[\.WebGL-[^\]]*\]GL Driver Message/.test(m.params.entry.text)
    ) {
      issues.push('log.error: ' + m.params.entry.text + ' ' + (m.params.entry.url || ''))
    }
  }
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
  await send('Runtime.enable')
  await send('Log.enable')
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false
  })

  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text)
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
    try {
      ws.close()
    } catch (err) {
      void err
    }
    await stop()
  }
  return { send, evaluate, waitFor, issues, close }
}

async function withLibrary(
  results,
  run,
  { resolved = results[0], audio, entries, sources = [] } = {}
) {
  const externalPlays = []
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0]
    if (path.startsWith('/gone/')) return req.socket.destroy()
    if (audio && path.startsWith('/audio/')) {
      res.setHeader('content-type', 'audio/flac')
      res.setHeader('accept-ranges', 'bytes')
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '')
      if (!range) return res.end(audio)
      const start = Number(range[1])
      const end = range[2] ? Math.min(Number(range[2]), audio.length - 1) : audio.length - 1
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${audio.length}`,
        'content-length': end - start + 1
      })
      return res.end(audio.subarray(start, end + 1))
    }
    res.setHeader('content-type', path === '/' ? 'text/html' : 'application/json')
    if (path === '/v1/entries/info' && sources.length) {
      const key = new URL(req.url, 'http://localhost').searchParams.get('key')
      const media = sources.find((source) => source.key === key)?.media
      return res.end(JSON.stringify({ media }))
    }
    if (path === '/v1/entries' && entries?.(res)) return
    if (path === '/v1/external/search')
      return res.end(
        JSON.stringify({
          peartube: {
            library: [results.at(-1)],
            global: [{ magnetUrl: 'magnet:?episode', title: 'Remote' }]
          }
        })
      )
    if (path === '/v1/open') return res.end(JSON.stringify({ entry: resolved }))
    if (path === '/v1/external/config')
      return res.end(JSON.stringify({ capabilities: { ready: true } }))
    if (path === '/v1/external/play') {
      externalPlays.push(path)
      return res.end(JSON.stringify({ mode: 'peartube', entry: resolved }))
    }
    res.end(
      path === '/'
        ? page
        : JSON.stringify({ results, sources, jobs: [], plugins: [], settings: {} })
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  let browser
  try {
    browser = await launchBrowser()
    await run(browser, `http://127.0.0.1:${server.address().port}/`, externalPlays)
  } finally {
    await browser?.close()
    server.close()
  }
}

// The catalog exposes just the best publisher. A download can change that
// representative while a previously selected occurrence stays in the queue.
async function publisherSwitch(file) {
  const specs = [1, 2].map((n) => ({
    cached: n === 1 ? 20 : 10,
    entry: {
      type: 'announce',
      id: file.id,
      title: file.title,
      size: 100,
      sha256: file.sha256,
      blobs: String(n).repeat(64),
      blob: { blockOffset: 0, blockLength: 10, byteOffset: 0, byteLength: 100 }
    }
  }))
  const { ctx } = makeAvailabilityCtx(specs)
  for (const [i, s] of specs.entries())
    ctx.blobs.cachedBlobs.set(s.entry.blobs, { blocks: i ? 1 : 2, length: 10, byteLength: 100 })
  ctx.blobs.entryCachedBytes = async (_, entry) =>
    ctx.blobs.cachedBlobs.get(entry.blobs).blocks * 10
  const catalog = createCatalog(ctx)
  const [before] = await catalog.search()
  ctx.blobs.cachedBlobs.get(specs[1].entry.blobs).blocks = 6
  const [after] = await catalog.search()
  assert.notEqual(before.key, after.key)
  assert.deepEqual([before.cachedBytes, after.cachedBytes], [20, 60])
  return [before, after].map((row, i) => ({
    ...file,
    key: row.key,
    size: row.size,
    cachedBytes: row.cachedBytes,
    streamUrl: i ? file.streamUrl + '-new' : file.streamUrl
  }))
}

let queueAudio
for (const action of [
  'next',
  'ended',
  'previous',
  'shuffle',
  'repeat',
  'alternate',
  'restored',
  'resume',
  'pause row',
  'pause album',
  'resume row',
  'resume album',
  'resume missing',
  'replacement row',
  'replacement album',
  'replacement transport',
  'replacement missing',
  'replacement distinct',
  'replacement stale seek',
  'publisher row',
  'publisher album',
  'publisher reload',
  'publisher upcoming',
  'publisher legacy',
  'publisher private',
  'replacement leave row',
  'replacement leave album',
  'replacement leave transport',
  'replacement leave network row',
  'replacement leave network album',
  'replacement leave network smaller row',
  'replacement leave network smaller album',
  'replacement leave network larger row',
  'replacement leave network larger album',
  'replacement enter row',
  'replacement enter album',
  'replacement enter transport',
  'into saved row',
  'into saved album',
  'out of saved row',
  'out of saved album',
  'replay album',
  'replay transport',
  'replay missing',
  'regular'
]) {
  test(`Music queue after eviction: ${action}`, async () => {
    queueAudio ??= makeFlacBytes({
      artist: 'Band',
      album: 'Album',
      title: 'Dawn',
      trackNo: 1,
      hz: 440,
      secs: 90
    })
    const results = ['Dawn', 'Beacon', 'Coda'].map((key, i) => ({
      key,
      title: 'Band · Album',
      music: { artist: 'Band', album: 'Album', title: key },
      id: 'mb:album:s01e0' + (i + 1),
      seriesKey: 'album',
      season: 1,
      episode: i + 1,
      sha256: String(i).repeat(64),
      size: 100,
      cachedBytes: 50,
      streamUrl: '/audio/' + key
    }))
    const publisher = action.startsWith('publisher ') && (await publisherSwitch(results[2]))
    if (action === 'publisher private') publisher[0].private = true
    if (publisher) results[2] = publisher[0]
    const replacement = action.startsWith('replacement ')
    const network = action.includes('network ')
    const smaller = action.includes('smaller')
    const mergedNetwork = smaller || action.includes('larger')
    if (
      action === 'alternate' ||
      action === 'resume' ||
      mergedNetwork ||
      (replacement && !network && action !== 'replacement missing')
    ) {
      const song = results[replacement ? 2 : action === 'resume' ? 0 : 1]
      results.push({
        ...song,
        key: 'copy',
        id: song.id.replace('album', 'other'),
        seriesKey: 'other',
        size: smaller ? 120 : 80,
        cachedBytes: mergedNetwork ? 0 : song.cachedBytes,
        sha256: '3'.repeat(64),
        streamUrl: '/audio/copy'
      })
    }
    await withLibrary(
      results,
      async ({ send, evaluate, waitFor }, base) => {
        await send('Page.navigate', { url: base + '#listen' })
        await waitFor(`document.querySelector('#albums .album-open')`, 'album')
        const transition = action.includes('saved ')
        const replay = action.startsWith('replay ')
        const enter = action.startsWith('replacement enter')
        const leave = action.startsWith('replacement leave')
        if (action !== 'regular' && !action.startsWith('into saved') && !enter)
          await evaluate(`$('listenSaved').click()`)
        await evaluate(`document.querySelector('#albums .album-open').click()`)
        await waitFor(`document.querySelector('#detailBody [data-album]')`, 'album Play')
        const resumeLast = action.startsWith('resume ') || transition || replacement || publisher
        const last = action === 'previous' || action === 'repeat' || resumeLast || replay
        await evaluate(
          `document.querySelectorAll('#detailBody .track-play')[${last ? 2 : 0}].click()`
        )
        await waitFor(
          `audioEl && !audioEl.paused && audioEl.readyState >= 2`,
          'initial audio playing'
        )
        if (transition) {
          await evaluate(`location.hash = '#listen'`)
          await waitFor(
            `tab === 'listen' && document.querySelector('#albums .album-open')`,
            'return to Listen'
          )
          await evaluate(
            `$('listenSaved').click(); document.querySelector('#albums .album-open').click()`
          )
          await waitFor(
            `tab === 'album' && document.querySelector('#detailBody [data-album]')`,
            'changed filter'
          )
          assert.equal(await evaluate('savedMusicView()'), action.startsWith('into saved'))
          await evaluate(
            `document.querySelector('#detailBody [data-track="Coda"] .track-play').click()`
          )
          assert.equal(await evaluate('audioEl.paused'), true)
        }
        if (replay) {
          await evaluate('audioEl.currentTime = audioEl.duration - 0.1')
          await waitFor(`npState === 'done'`, 'finished queue')
          results[0].cachedBytes = 0
          const missing = action === 'replay missing'
          if (missing) for (const song of results) song.cachedBytes = 0
          await evaluate('refresh()')
          await waitFor('S.entries[0].cachedBytes === 0', 'first evicted')
          await evaluate(
            action === 'replay album'
              ? `document.querySelector('#detailBody [data-album]').click()`
              : 'transportAction.Play()'
          )
          assert.equal(
            await evaluate('audioEl.src'),
            base + 'audio/' + (missing ? 'Coda' : 'Beacon')
          )
          assert.equal(await evaluate('queueIndex'), missing ? 2 : 1)
          assert.deepEqual(await evaluate('queue.map(e => e.key)'), ['Dawn', 'Beacon', 'Coda'])
          assert.equal(await evaluate('audioEl.paused'), missing)
          return
        }
        const pause = action.startsWith('pause ')
        if (pause) await waitFor('audioEl.currentTime > 0.1', 'audio progressed')
        else await evaluate('audioEl.pause()')
        if (resumeLast) {
          await waitFor('audioEl.seekable.length && audioEl.seekable.end(0) > 77', 'seekable FLAC')
          await evaluate('audioEl.currentTime = 77')
          await waitFor('!audioEl.seeking && audioEl.currentTime >= 77', 'paused at 77 seconds')
        }
        if (publisher) {
          await evaluate(`addToQueue([S.entries[0]], false, 'Dawn')`)
          if (
            [
              'publisher reload',
              'publisher upcoming',
              'publisher legacy',
              'publisher private'
            ].includes(action)
          ) {
            const upcoming = action === 'publisher upcoming'
            const legacy = action === 'publisher legacy'
            const restricted = action === 'publisher private'
            if (upcoming) {
              await evaluate('playAt(1); audioEl.pause()')
              await waitFor('audioEl.readyState >= 2', 'second song loaded')
              await evaluate('audioEl.currentTime = 77; saveMusic(true)')
            }
            if (legacy)
              await evaluate(
                `(() => { const {files, ...old} = JSON.parse(localStorage.getItem(MUSIC_KEY)); localStorage.setItem(MUSIC_KEY, JSON.stringify(old)) })()`
              )
            else results[2] = publisher[1]
            if (restricted)
              assert.equal(
                await evaluate(
                  `JSON.stringify(JSON.parse(localStorage.getItem(MUSIC_KEY)).files || []).includes(S.entries[2].sha256)`
                ),
                false
              )
            const before = await evaluate('performance.timeOrigin')
            await send('Page.reload')
            await waitFor(`performance.timeOrigin !== ${before} && musicRestored`, 'restored music')
            if (restricted) {
              assert.equal(await evaluate('queue.length'), 0)
              return
            }
            assert.deepEqual(await evaluate('queue.map(e=>e.key)'), [
              'Dawn',
              'Beacon',
              results[2].key,
              'Dawn'
            ])
            assert.deepEqual(await evaluate('queue.map(e=>e.savedOnly)'), [true, true, true, true])
            assert.equal(await evaluate('queueIndex'), upcoming ? 1 : 2)
            await evaluate('musicToggle()')
            await waitFor('audioEl.readyState >= 2 && !audioEl.seeking', 'resumed after reload')
            assert.equal(await evaluate('audioEl.currentTime >= 77'), true)
            if (upcoming) await evaluate('musicNext()')
            assert.equal(await evaluate('audioEl.src'), base + results[2].streamUrl.slice(1))
            return
          }
          results[2] = publisher[1]
          await evaluate('refresh()')
          await waitFor(`S.entries[2].cachedBytes === 60`, 'new publisher')
          await evaluate(
            action.endsWith(' row')
              ? `document.querySelectorAll('#detailBody .track-play')[2].click()`
              : `document.querySelector('#detailBody [data-album]').click()`
          )
          assert.equal(await evaluate('audioEl.src'), base + 'audio/Coda-new')
          await waitFor('audioEl.readyState >= 2 && !audioEl.seeking', 'publisher loaded')
          assert.equal(await evaluate('audioEl.currentTime >= 77'), true)
          assert.deepEqual(await evaluate('queue.map(e=>e.key)'), [
            'Dawn',
            'Beacon',
            publisher[1].key,
            'Dawn'
          ])
          return
        }
        if (replacement) {
          await evaluate(`addToQueue([S.entries[0]], false, 'Dawn')`)
          results[2].cachedBytes = 0
          await evaluate('refresh()')
          await waitFor('S.entries[2].cachedBytes === 0', 'Coda evicted')
          if (network)
            await evaluate(
              `window.requestsBefore = performance.getEntriesByName(audioEl.src).length`
            )
          const displayed = leave && !smaller ? 'Coda' : 'copy'
          if (enter || leave) {
            await evaluate(`location.hash = '#listen'`)
            await waitFor(
              `tab === 'listen' && document.querySelector('#albums .album-open')`,
              'Listen after eviction'
            )
            await evaluate(
              `$('listenSaved').click(); document.querySelector('#albums .album-open').click()`
            )
            await waitFor(
              `tab === 'album' && document.querySelector('#detailBody [data-track="${displayed}"] .track-play')`,
              'visible copy'
            )
            assert.equal(await evaluate('savedMusicView()'), enter)
          }
          if (network) {
            assert.equal(await evaluate('audioEl.paused'), true)
            assert.equal(
              await evaluate(
                'performance.getEntriesByName(audioEl.src).length === window.requestsBefore'
              ),
              true
            )
            await evaluate(
              action.endsWith(' row')
                ? `document.querySelector('#detailBody [data-track="${displayed}"] .track-play').click()`
                : `document.querySelector('#detailBody [data-album]').click()`
            )
            assert.equal(await evaluate('audioEl.paused'), false)
            assert.equal(await evaluate('audioEl.src'), base + 'audio/Coda')
            assert.equal(await evaluate('audioEl.currentTime >= 77'), true)
            assert.deepEqual(await evaluate('queue.map(e => e.key)'), [
              'Dawn',
              'Beacon',
              'Coda',
              'Dawn'
            ])
            assert.equal(await evaluate('queueIndex'), 2)
            await evaluate('musicNext(); musicPrev()')
            assert.equal(await evaluate('audioEl.src'), base + 'audio/Beacon')
            assert.equal(await evaluate('queueIndex'), 1)
            results[0].cachedBytes = 0
            await evaluate('refresh()')
            await waitFor('S.entries[0].cachedBytes === 0', 'manual song evicted')
            assert.equal(await evaluate('musicNext()'), false)
            assert.equal(await evaluate('audioEl.src'), base + 'audio/Beacon')
            return
          }
          const missing = action === 'replacement missing'
          const distinct = action === 'replacement distinct'
          const stale = action === 'replacement stale seek'
          const click =
            {
              'replacement leave row': `document.querySelector('#detailBody [data-track="Coda"] .track-play').click()`,
              'replacement enter row': `document.querySelector('#detailBody [data-track="copy"] .track-play').click()`,
              'replacement leave album': `document.querySelector('#detailBody [data-album]').click()`,
              'replacement enter album': `document.querySelector('#detailBody [data-album]').click()`,
              'replacement row': `document.querySelector('#detailBody [data-track="copy"] .track-play').click()`,
              'replacement album': `document.querySelector('#detailBody [data-album]').click()`,
              'replacement distinct': `document.querySelector('#detailBody [data-track="Beacon"] .track-play').click()`,
              'replacement stale seek': 'transportAction.Play(); musicNext()'
            }[action] || 'transportAction.Play()'
          await evaluate(click)
          if (!missing)
            await waitFor(
              '!audioEl.paused && audioEl.readyState >= 2 && !audioEl.seeking',
              'playing selected copy'
            )
          const expected = missing ? 'Coda' : distinct ? 'Beacon' : stale ? 'Dawn' : 'copy'
          assert.equal(await evaluate('audioEl.src'), base + 'audio/' + expected)
          assert.equal(await evaluate('queue[queueIndex].key'), expected)
          assert.equal(await evaluate('audioEl.paused'), missing)
          assert.equal(await evaluate('audioEl.currentTime >= 77'), !distinct && !stale)
          if (enter || leave) {
            await waitFor(
              `document.querySelector('#detailBody [data-track="${displayed}"].now .track-play[aria-label="Pause Coda"]')`,
              'current logical track'
            )
            await evaluate(
              `document.querySelector('#detailBody [data-track="${displayed}"] .track-play').click()`
            )
            assert.equal(await evaluate('audioEl.paused'), true)
          }
          if (!distinct)
            assert.deepEqual(await evaluate('queue.map(e => e.key)'), [
              'Dawn',
              'Beacon',
              missing ? 'Coda' : 'copy',
              'Dawn'
            ])
          return
        }
        if (action === 'shuffle') await evaluate('shuffleUpcoming()')
        if (action === 'repeat') await evaluate('transportAction.Repeat()')
        const evicted =
          action === 'repeat' || action === 'resume' ? 0 : action === 'shuffle' ? 2 : 1
        results[evicted].cachedBytes = 0
        if (action === 'resume missing') results[2].cachedBytes = 0
        if (action === 'restored') {
          const before = await evaluate('performance.timeOrigin')
          await send('Page.reload')
          await waitFor(
            `performance.timeOrigin !== ${before} && queue.length === 3`,
            'queue restored'
          )
        } else {
          await evaluate('refresh()')
          await waitFor(`S.entries[${evicted}].cachedBytes === 0`, 'refreshed catalog')
        }
        if (resumeLast) {
          const missing = action === 'resume missing'
          const selector = action.endsWith(' row')
            ? '[data-track="Coda"] .track-play'
            : '[data-album]'
          const state = await evaluate(`(() => {
            const changes = new MutationObserver(() => {})
            changes.observe(audioEl, { attributes: true, attributeFilter: ['src'] })
            ${missing ? 'musicToggle()' : `document.querySelector('#detailBody ${selector}').click()`}
            const writes = changes.takeRecords().length
            changes.disconnect()
            return [queue[queueIndex].key, audioEl.currentTime >= 77, audioEl.paused, writes]
          })()`)
          assert.deepEqual(state, ['Coda', true, missing, 0])
          assert.equal(await evaluate('audioEl.src'), base + 'audio/Coda')
          assert.deepEqual(await evaluate('queue.map(e => e.key)'), ['Dawn', 'Beacon', 'Coda'])
          if (missing)
            assert.match(await evaluate(`$('toast').textContent`), /no longer saved here/)
          return
        }
        if (pause) {
          const selector =
            action === 'pause row' ? '[data-track="Dawn"] .track-play' : '[data-album]'
          const result = await evaluate(`(() => {
            const q = queue, at = audioEl.currentTime
            const changes = new MutationObserver(() => {})
            changes.observe(audioEl, { attributes: true, attributeFilter: ['src'] })
            const play = audioEl.play
            let calls = 0
            audioEl.play = function () { calls++; return play.call(this) }
            document.querySelector('#detailBody ${selector}').click()
            audioEl.play = play
            const writes = changes.takeRecords().length
            changes.disconnect()
            return [audioEl.paused, queue === q, audioEl.currentTime >= at, calls, writes]
          })()`)
          assert.deepEqual(result, [true, true, true, 0, 0])
          await evaluate('musicToggle()')
          await waitFor('!audioEl.paused', 'resumed Dawn')
          assert.equal(await evaluate('audioEl.src'), base + 'audio/Dawn')
          await evaluate('musicNext()')
        } else if (action === 'ended') {
          await evaluate(`audioEl.currentTime = audioEl.duration - 0.1; musicToggle()`)
          await waitFor(`queueIndex !== 0`, 'automatic advance')
        } else
          await evaluate(
            action === 'resume'
              ? 'musicToggle()'
              : action === 'previous'
                ? 'musicPrev()'
                : 'musicNext()'
          )
        const expected =
          {
            previous: 'Dawn',
            repeat: 'Beacon',
            shuffle: 'Beacon',
            alternate: 'copy',
            resume: 'copy',
            regular: 'Beacon'
          }[action] || 'Coda'
        assert.equal(await evaluate('audioEl.src'), base + 'audio/' + expected)
        assert.equal(await evaluate('queue[queueIndex].key'), expected)
      },
      { audio: queueAudio }
    )
  })
}

for (const action of ['Add to queue', 'Queue', 'mixed', 'evicted']) {
  test(`Saved movie manual queue: ${action}`, async () => {
    const results = ['seeded', 'partial'].map((key, i) => ({
      key,
      id: 'imdb:tt0133093',
      title: 'Versions',
      streamUrl: '/video/' + key,
      size: i ? 1080 : 4096,
      cachedBytes: i ? 50 : 0,
      seeders: i ? 0 : 5,
      sha256: String(i).repeat(64)
    }))
    if (action === 'Queue')
      results.push({
        ...results[1],
        key: 'other',
        size: 800,
        streamUrl: '/video/other',
        sha256: '2'.repeat(64)
      })
    await withLibrary(results, async ({ send, evaluate, waitFor }, base, externalPlays) => {
      await send('Page.navigate', { url: base + '#watch' })
      await waitFor(`document.querySelector('#watchHero a') && S.settings`, 'movie')
      await evaluate(`loadExternalConfig()`)
      assert.equal(await evaluate('extCfg.capabilities.ready'), true)
      await evaluate(`$('watchSaved').click(); document.querySelector('#watchHero a').click()`)
      const button = (name) =>
        `[...document.querySelectorAll('#detailBody button')].find(b => b.textContent === '${name}')`
      await waitFor(button(action === 'Queue' ? 'Queue' : 'Add to queue'), 'movie queue button')
      const first = action === 'mixed' || action === 'evicted' ? 'Play' : action
      await evaluate(
        `${first === 'Play' ? "document.querySelector('#detailBody [data-play]')" : button(first)}.click()`
      )
      await waitFor('playerEntry', 'initial movie')
      assert.equal(await evaluate('playerEntry.streamUrl'), '/video/partial')
      assert.equal(externalPlays.length, 0)
      if (first !== 'Play') return
      await evaluate(`$('pMiniBtn').click(); location.hash = '#search/Versions'`)
      await waitFor(`tab === 'search' && document.querySelector('#findLib [data-tile]')`, 'Find')
      await evaluate(`document.querySelector('#findLib [data-tile]').click()`)
      await waitFor(
        `tab === 'title' && document.querySelectorAll('#detailBody .row-item').length === 2`,
        'regular detail'
      )
      await evaluate(
        `[...document.querySelectorAll('#detailBody button')].filter(b => b.textContent === 'Queue').at(-1).click()`
      )
      assert.deepEqual(await evaluate('videoQueue.map(q => q.entry.key)'), ['partial', 'partial'])
      await evaluate(`$('pNextBtn').click()`)
      await waitFor(`playerEntry.key === 'seeded'`, 'regular entry uses resolver')
      assert.equal(externalPlays.length, 1)
      await evaluate(`$('pMiniBtn').click()`)
      if (action === 'evicted') {
        results[1].cachedBytes = 0
        await evaluate('refresh()')
        await waitFor(`S.entries.find(e => e.key === 'partial').cachedBytes === 0`, 'eviction')
      }
      await evaluate('playVideoQueueAt(0)')
      assert.equal(
        await evaluate('playerEntry.streamUrl'),
        action === 'evicted' ? '/video/seeded' : '/video/partial'
      )
      assert.equal(externalPlays.length, 1)
      assert.equal(await evaluate('videoQueueIdx'), action === 'evicted' ? 1 : 0)
    })
  })
}

for (const action of [
  'manual',
  'automatic',
  'full manual',
  'full automatic',
  'mini manual',
  'mini automatic',
  'find matching',
  'find other',
  'find locked',
  'find private',
  'sources matching',
  'sources other',
  'sources locked',
  'sources private',
  'detail library',
  'detail global',
  'detail library fresh',
  'detail global fresh',
  'detail library versions',
  'detail global versions',
  'detail global versions dialog first',
  'detail global versions refresh first',
  'detail library versions automatic',
  'detail global versions automatic',
  'detail library versions unrestricted',
  'detail global versions unrestricted',
  'detail normal versions',
  ...['library', 'global'].flatMap((source) =>
    ['switch', 'switch automatic', 'switch unrestricted', 'same', 'same unrestricted'].map(
      (mode) => `detail ${source} versions ${mode}`
    )
  ),
  'detail library locked',
  'detail global locked',
  'detail global private',
  'stage evicted',
  'stage failed',
  'stage success',
  'stage delayed',
  'stage superseded',
  'stage clip evicted',
  'stage clip failed',
  'stage clip success',
  'stage countdown success',
  'stage countdown failed',
  'stage countdown superseded',
  'reverse',
  'unavailable',
  'direct forward',
  'direct backward',
  'direct available',
  'publisher direct',
  'publisher automatic',
  'publisher hash',
  'publisher size',
  'publisher locked',
  'publisher private'
]) {
  test(`Saved episode traversal: ${action}`, async () => {
    const results = ['first', 'middle', 'last'].map((key, i) => ({
      key,
      title: 'Episodes',
      id: 'imdb:tt0133093:s01e0' + (i + 1),
      season: 1,
      episode: i + 1,
      sha256: String(i).repeat(64),
      size: 1080,
      cachedBytes: 50,
      streamUrl: '/video/' + key
    }))
    if (action.startsWith('detail ')) {
      const version = {
        ...results[0],
        key: 'version',
        sha256: 'f'.repeat(64),
        cachedBytes: 0,
        streamUrl: '/video/version',
        locked: action.endsWith('locked'),
        private: action.endsWith('private')
      }
      const versions = action.includes('versions')
      const saved = !action.endsWith('unrestricted')
      const normal = action === 'detail normal versions'
      if (versions)
        results.push({
          ...results[1],
          key: 'large',
          size: 4096,
          sha256: 'e'.repeat(64),
          cachedBytes: 0,
          streamUrl: '/video/large'
        })
      const global = action.includes('global')
      const dialogFirst = action.endsWith('dialog first')
      const refreshFirst = action.endsWith('refresh first')
      const remote = { ...version, key: 'watch/remote' }
      let releaseRefresh
      let intercept
      if (!global) results.push(version)
      const switching = action.includes(' switch')
      const same = action.includes(' same')
      if (switching || same) results[0].local = true
      const fresh = action.endsWith('fresh') || (versions && !switching && !same)
      await withLibrary(
        results,
        async ({ send, evaluate, waitFor }, base, externalPlays) => {
          await send('Page.navigate', { url: base + '#watch' })
          await waitFor(`document.querySelector('#watchHero .primary')`, 'watch hero')
          if (switching ? !saved : saved) await evaluate(`$('watchSaved').click()`)
          if (!fresh || normal) {
            await evaluate(`document.querySelector('#watchHero .primary').click()`)
            await waitFor(`playerEntry?.key === 'first'`, 'initial show')
            if (normal) {
              await evaluate('playNextQueuedVideo()')
              assert.equal(await evaluate('playerEntry.streamUrl'), '/video/middle')
              assert.equal(externalPlays.length, 0)
              return
            }
            await evaluate(`$('pMiniBtn').click()`)
          }
          if (switching || same) {
            assert.equal(await evaluate('videoQueue[1].savedOnly'), switching ? !saved : saved)
            await evaluate(
              `enqueueVideo(videoEntry(S.entries[2],'Manual')); window.initialQueue = videoQueue`
            )
            if (switching) await evaluate(`$('watchSaved').click()`)
          }
          await evaluate(`document.querySelector('#watchHero a').click()`)
          const sources = `[...document.querySelectorAll('#detailBody button')].find(b=>b.textContent==='Sources')`
          await waitFor(
            `savedWatchView() === ${saved} && tab === 'title' && ${sources}`,
            'series detail'
          )
          await evaluate(`(${sources}).click()`)
          await waitFor(
            `document.querySelectorAll('#extSourcesList .primary').length === 2`,
            'sources dialog'
          )
          if (global) {
            assert.equal(await evaluate(`S.entries.some(e=>e.sha256==='${version.sha256}')`), false)
            if (refreshFirst)
              await evaluate(`(() => {
              const close = closeOverlay
              closeOverlay = async (...args) => {
                await new Promise(resolve => { window.finishDialog = resolve })
                return close(...args)
              }
            })()`)
            intercept = (res) => {
              intercept = null
              results.push(remote)
              const finish = () => res.end(JSON.stringify({ results }))
              if (dialogFirst) releaseRefresh = finish
              else finish()
              return true
            }
          }
          await evaluate(
            `dismissToast(); document.querySelectorAll('#extSourcesList .primary')[${global ? 1 : 0}].click()`
          )
          if (refreshFirst) {
            await waitFor(
              `window.finishDialog && S.entries.some(e=>e.key==='watch/remote')`,
              'refresh before close'
            )
            await evaluate('window.finishDialog()')
          }
          await waitFor(
            `playerEntry?.streamUrl === '/video/version' || $('toast').textContent.includes('not available') || $('toast').textContent.includes('no longer saved')`,
            'selected source'
          )
          if (dialogFirst) {
            assert.equal(await evaluate(`S.entries.some(e=>e.key==='watch/remote')`), false)
            releaseRefresh()
            await waitFor(`S.entries.some(e=>e.key==='watch/remote')`, 'refresh after close')
          }
          const denied = version.locked || version.private
          assert.equal(
            await evaluate('playerEntry.streamUrl'),
            denied ? '/video/first' : '/video/version'
          )
          assert.equal(await evaluate('videoQueueIdx'), 0)
          if (versions) {
            if (action.endsWith('automatic')) {
              await evaluate(`player.ended=true; startVideoAutoAdvance(player,'Middle')`)
              await waitFor('videoQueueIdx !== 0', 'automatic version selection')
            } else await evaluate('playNextQueuedVideo()')
            assert.equal(await evaluate('videoQueueIdx'), 1)
            assert.equal(await evaluate('videoQueue[1].entry.key'), saved ? 'middle' : 'large')
            assert.equal(await evaluate('videoQueue[1].savedOnly'), saved)
            if (saved) {
              assert.equal(await evaluate('playerEntry.streamUrl'), '/video/middle')
              assert.equal(externalPlays.length, 0)
            }
            if (switching || same) {
              assert.equal(await evaluate('videoQueue === window.initialQueue'), same)
              assert.equal(await evaluate(`videoQueue.some(q=>q.title==='Manual')`), same)
            }
            return
          }
          assert.deepEqual(
            await evaluate('videoQueue.slice(1).map(q=>[q.entry.key,q.savedOnly])'),
            [
              ['middle', true],
              ['last', true]
            ]
          )
          results[1].cachedBytes = 0
          await evaluate('playNextQueuedVideo()')
          assert.equal(await evaluate('playerEntry.streamUrl'), '/video/last')
          assert.equal(externalPlays.length, 0)
        },
        { resolved: remote, entries: (res) => intercept?.(res) }
      )
      return
    }
    if (action.startsWith('stage ')) {
      results.push(
        ...results.slice(0, 2).map((e, i) => ({
          ...e,
          id: e.id.replace('0133093', '9999999'),
          title: 'Other',
          key: 'other' + i,
          streamUrl: '/video/other' + i
        }))
      )
      const clip = action.startsWith('stage clip')
      if (clip)
        for (const e of results.slice(3))
          Object.assign(e, { id: 'clip:' + e.key, title: e.key, season: null, episode: null })
      let intercept
      await withLibrary(
        results,
        async ({ send, evaluate, waitFor }, base) => {
          await send('Page.navigate', { url: base + '#watch' })
          await waitFor(`document.querySelector('#watchHero .primary')`, 'watch hero')
          await evaluate(
            `$('watchSaved').click(); const firstShow = libraryTiles().find(t=>t.items.some(i=>i.e.key==='first')); startShowQueue(firstShow,firstShow.items[0],false,0)`
          )
          await waitFor(`playerEntry?.key === 'first'`, 'initial show')
          await evaluate(`$('pMiniBtn').click()`)
          if (action.startsWith('stage countdown')) {
            await evaluate(`player.ended=true; startVideoAutoAdvance(player,'Middle')`)
            await waitFor(`$('pUpNextText').textContent.endsWith('1s')`, 'last countdown second')
            let release
            const started = new Promise((resolve) => {
              intercept = (res) => {
                intercept = null
                release = () => {
                  if (action.endsWith('failed')) res.writeHead(503)
                  res.end(JSON.stringify({ results }))
                }
                resolve()
                return true
              }
            })
            await evaluate('void (window.selected = playVideoQueueAt(2))')
            await started
            await evaluate(`new Promise(resolve=>setTimeout(resolve,1150))`)
            const pending = await evaluate('playerEntry.key')
            const suspended = await evaluate(
              `!$('pUpNext').hidden && $('pUpNextText').textContent.endsWith('1s')`
            )
            if (action.endsWith('superseded'))
              await evaluate(
                `startVideoQueue([videoEntry(S.entries[3],'Other','',false)],0,{direct:true})`
              )
            release()
            await evaluate('window.selected')
            assert.equal(pending, 'first')
            assert.equal(suspended, true)
            if (action.endsWith('failed'))
              await waitFor(`playerEntry.key === 'middle'`, 'countdown resumed')
            assert.equal(
              await evaluate('playerEntry.key'),
              action.endsWith('failed')
                ? 'middle'
                : action.endsWith('superseded')
                  ? 'other0'
                  : 'last'
            )
            assert.equal(await evaluate('Boolean(videoAutoTimer)'), false)
            return
          }
          const select = clip
            ? `play(S.entries[3],0)`
            : `(() => {const t = libraryTiles().find(t=>t.items.some(i=>i.e.key==='other0')); startShowQueue(t,t.items[0],false,0)})()`
          if (action.endsWith('evicted')) results[3].cachedBytes = 0
          if (action.endsWith('failed'))
            intercept = (res) => {
              res.writeHead(503)
              res.end('{}')
              return true
            }
          if (action === 'stage delayed' || action === 'stage superseded') {
            let release
            const started = new Promise((resolve) => {
              intercept = (res) => {
                release = () => res.end(JSON.stringify({ results }))
                intercept = null
                resolve()
                return true
              }
            })
            if (action === 'stage superseded') {
              await evaluate(
                `void (window.pendingShow = startVideoQueue([videoEntry(S.entries[3], 'Other', '', true)]))`
              )
              await started
              await evaluate(
                `startVideoQueue([videoEntry(S.entries[2], 'Last', '', false)], 0, { direct: true })`
              )
              release()
              await evaluate('window.pendingShow')
              assert.equal(await evaluate('playerEntry.key'), 'last')
              assert.deepEqual(await evaluate('videoQueue.map(q=>q.entry.key)'), ['last'])
              return
            }
            await evaluate(select)
            await started
            await evaluate('void playNextQueuedVideo()')
            release()
            await waitFor(`playerEntry?.key !== 'first'`, 'newer selection')
            assert.equal(await evaluate('playerEntry.key'), 'middle')
            assert.equal(await evaluate('videoQueueIdx'), 1)
            return
          }
          await evaluate(select)
          if (action.endsWith('success')) {
            await waitFor(`playerEntry.key === 'other0'`, 'replacement playback')
            assert.equal(await evaluate('videoQueueIdx'), 0)
            assert.deepEqual(await evaluate('videoQueue.map(q=>q.entry.key)'), ['other0', 'other1'])
            return
          }
          await waitFor(
            `$('toast').textContent.includes(${JSON.stringify(action.endsWith('failed') ? 'Could not check' : 'no longer saved')})`,
            'selection declined'
          )
          intercept = null
          assert.equal(await evaluate('playerEntry.key'), 'first')
          assert.equal(await evaluate('videoQueueIdx'), 0)
          assert.deepEqual(await evaluate('videoQueue.map(q=>q.entry.key)'), [
            'first',
            'middle',
            'last'
          ])
          await evaluate('playNextQueuedVideo()')
          assert.equal(await evaluate('playerEntry.key'), 'middle')
        },
        { entries: (res) => intercept?.(res) }
      )
      return
    }
    if (action.startsWith('find ') || action.startsWith('sources ')) {
      const remote = { ...results[1], key: 'remote', streamUrl: '/video/remote', cachedBytes: 0 }
      if (action.endsWith(' other')) {
        remote.id = 'imdb:tt0133093:s01e04'
        remote.episode = 4
        remote.sha256 = '4'.repeat(64)
      }
      if (action.endsWith(' locked')) remote.locked = true
      if (action.endsWith(' private')) remote.private = true
      await withLibrary(
        results,
        async ({ send, evaluate, waitFor }, base) => {
          await send('Page.navigate', { url: base + '#search/Episodes' })
          await waitFor('S.entries.length === 3', 'library loaded')
          await evaluate(
            action.startsWith('sources ')
              ? `pearTubeSourceRow({entry:{title:'Episodes',magnetUrl:'magnet:?episode'},isGlobal:true},'globalMsg').querySelector('.primary').click()`
              : `renderGlobal([{title:'Episodes',magnetUrl:'magnet:?episode'}]); document.querySelector('#globalResults .primary').click()`
          )
          await waitFor(
            `playerEntry || $('toast').textContent.includes('not available')`,
            'relay response'
          )
          assert.equal(
            await evaluate('playerEntry?.streamUrl || null'),
            action.endsWith(' matching')
              ? '/video/middle'
              : action.endsWith(' other')
                ? '/video/remote'
                : null
          )
        },
        { resolved: remote }
      )
      return
    }
    const publisher = action.startsWith('publisher ') && (await publisherSwitch(results[1]))
    if (publisher) results[1] = publisher[0]
    await withLibrary(results, async ({ send, evaluate, waitFor }, base, externalPlays) => {
      await send('Page.navigate', { url: base + '#watch' })
      await waitFor(`document.querySelector('#watchHero .primary')`, 'watch hero')
      await evaluate(
        `$('watchSaved').click(); document.querySelector('#watchHero .primary').click()`
      )
      await waitFor(`playerEntry && videoQueue.length === 3`, 'episode queue')
      if (action === 'reverse' || action === 'direct backward')
        await evaluate('playVideoQueueAt(2)')
      if (!action.startsWith('full ')) await evaluate(`$('pMiniBtn').click()`)
      results[1].cachedBytes = 0
      if (action.startsWith('full ') || action.startsWith('mini ')) {
        if (action.endsWith('automatic')) {
          await evaluate(`player.ended = true; startVideoAutoAdvance(player, 'Episodes')`)
          await waitFor('!videoAutoTimer', 'countdown finished')
        } else await evaluate(`$('pNextBtn').click()`)
        await waitFor('videoQueueIdx !== 0', 'advanced')
        assert.equal(await evaluate('playerEntry.streamUrl'), '/video/last')
        assert.equal(await evaluate('videoQueueIdx'), 2)
        assert.equal(externalPlays.length, 0)
        return
      }
      if (action === 'unavailable') results[2].cachedBytes = 0
      if (publisher) {
        const kind = action.split(' ')[1]
        results[1] = publisher[1]
        if (kind === 'hash') results[1].sha256 = 'f'.repeat(64)
        if (kind === 'size') results[1].size++
        if (kind === 'locked' || kind === 'private') results[1][kind] = true
        await evaluate('refresh()')
        await waitFor('S.entries[1].cachedBytes === 60', 'publisher switched')
        if (kind === 'automatic') {
          await evaluate(`player.ended = true; startVideoAutoAdvance(player, 'Episodes')`)
          await waitFor('!videoAutoTimer && videoQueueIdx === 1', 'automatic publisher selection')
        } else await evaluate('playVideoQueueAt(1)')
        const allowed = kind === 'direct' || kind === 'automatic'
        assert.equal(
          await evaluate('playerEntry.streamUrl'),
          allowed ? '/video/middle-new' : '/video/first'
        )
        assert.equal(await evaluate('videoQueueIdx'), allowed ? 1 : 0)
        assert.equal(externalPlays.length, 0)
        return
      }
      await evaluate('refresh()')
      await waitFor('S.entries[1].cachedBytes === 0', 'middle evicted')
      if (action.startsWith('direct')) {
        const available = action === 'direct available'
        const index = action === 'direct forward' ? 0 : 2
        if (!available) {
          await evaluate('playVideoQueueAt(1)')
          assert.equal(await evaluate('videoQueueIdx'), index)
          await evaluate('dismissToast()')
        }
        const samePlayer = await evaluate(`(async () => {
          $('pMiniRestore').click()
          const before = player
          $('pQueueBtn').click()
          $('videoQueueList').children[${available ? 2 : 1}].querySelector('.primary').click()
          await overlayBacking
          return player === before
        })()`)
        await waitFor(
          available
            ? 'videoQueueIdx === 2'
            : `$('toast').textContent.includes('no longer saved here')`,
          'selection resolved'
        )
        assert.equal(await evaluate('videoQueueIdx'), index)
        assert.equal(await evaluate('playerEntry.streamUrl'), results[index].streamUrl)
        assert.equal(externalPlays.length, 0)
        if (!available) {
          assert.equal(samePlayer, true)
          assert.match(await evaluate(`$('toast').textContent`), /no longer saved here/)
        }
        return
      }
      if (action === 'automatic') {
        await evaluate(`player.ended = true; startVideoAutoAdvance(player, 'Episodes')`)
        await waitFor('!videoAutoTimer', 'countdown complete')
      } else if (action === 'reverse') await evaluate('playNextQueuedVideo(-1)')
      else await evaluate(`$('pNextBtn').click()`)
      const expected = action === 'reverse' || action === 'unavailable' ? 0 : 2
      if (action !== 'unavailable') await waitFor(`videoQueueIdx === ${expected}`, 'queue advanced')
      assert.equal(await evaluate('videoQueueIdx'), expected)
      assert.equal(await evaluate('playerEntry.streamUrl'), results[expected].streamUrl)
      assert.equal(externalPlays.length, 0)
      if (action === 'unavailable') assert.equal(await evaluate(`$('pNextBtn').hidden`), true)
    })
  })
}

for (const savedOnly of [false, true]) {
  for (const locked of [false, true]) {
    test(`Episode Continue: locked ${locked}, Saved here ${savedOnly}`, async () => {
      const results = ['first', 'second'].map((key, i) => ({
        key,
        title: 'Episodes',
        id: 'imdb:tt0133093:s01e0' + (i + 1),
        season: 1,
        episode: i + 1,
        sha256: String(i).repeat(64),
        size: 1080,
        cachedBytes: 1080,
        streamUrl: '/video/' + key,
        locked: i === 1 && locked
      }))
      results.push({
        ...results[0],
        key: 'film',
        id: 'imdb:tt9999999',
        title: 'Film',
        season: null,
        episode: null,
        sha256: 'a'.repeat(64),
        streamUrl: '/video/film'
      })
      await withLibrary(results, async ({ send, evaluate, waitFor }, base, externalPlays) => {
        await send('Page.navigate', { url: base + '#watch' })
        await waitFor(`document.querySelector('#watchHero .primary')`, 'watch hero')
        await evaluate(
          `watchStore[watchId(S.entries[1])] = { at: 77, dur: 300, t: Date.now() }; renderLibrary(true)`
        )
        if (savedOnly) await evaluate(`$('watchSaved').click()`)
        await waitFor(
          `document.querySelector('#watchHero .primary').textContent.includes('Continue')`,
          'continue'
        )
        await evaluate(`document.querySelector('#watchHero .primary').click()`)
        if (!locked) await waitFor('playerEntry', 'continued episode')
        assert.equal(await evaluate('playerEntry?.key || null'), locked ? null : 'second')
        assert.equal(await evaluate('videoQueueIdx'), locked ? -1 : 1)
        if (!locked) {
          await evaluate(
            `$('pMiniBtn').click(); enqueueVideo(videoEntry(S.entries[2], 'Film', 'Movie')); document.querySelector('#watchHero .primary').click()`
          )
          assert.equal(await evaluate('playerEntry.streamUrl'), '/video/second')
          assert.deepEqual(await evaluate('videoQueue.map(q => q.entry.key)'), [
            'first',
            'second',
            'film'
          ])
        }
        assert.equal(externalPlays.length, 0)
      })
    })
  }
}

for (const saved of [false, true]) {
  test(`Movie version attribution: Saved here ${saved}`, async () => {
    const sources = ['Alpha', 'Beta'].map((alias, i) => ({
      key: alias,
      alias,
      media: {
        container: 'mkv',
        subtitles: [],
        video: [{ codec: i ? 'AV1' : 'HEVC' }],
        audio: [{ codec: i ? 'AAC' : 'AC3' }]
      }
    }))
    const results = sources.map(({ key }, i) => ({
      id: 'imdb:tt0133093',
      title: 'Versions',
      key,
      source: key,
      sha256: String(i).repeat(64),
      streamUrl: '/video/' + key,
      magnetUrl: 'peartube://watch/' + key,
      size: i ? 2000000 : 4000000,
      cachedBytes: i ? 500000 : 0
    }))
    const chosen = saved ? 'Beta' : 'Alpha'
    await withLibrary(
      results,
      async ({ send, evaluate, waitFor }, base) => {
        await send('Page.navigate', { url: base + '#watch' })
        await waitFor(`document.querySelector('#watchHero a')`, 'movie')
        if (saved) await evaluate(`$('watchSaved').click()`)
        await evaluate(`document.querySelector('#watchHero a').click()`)
        await waitFor(`document.querySelector('#detailBody .prov-trigger')`, 'movie details')
        const actions = `document.querySelector('#detailBody .page-acts')`
        assert.equal(
          await evaluate(`${actions}.querySelector('[data-download]').href`),
          base + 'video/' + chosen + '?download=Versions'
        )
        await evaluate(`${actions}.querySelector('.dots').click()`)
        const copy = `[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent==='Copy link')`
        await waitFor(copy, 'copy action')
        assert.equal(await evaluate(`(${copy}).title`), 'peartube://watch/' + chosen)
        await evaluate(`closeOverlay('ui')`)
        await evaluate(`readInfo('${chosen}', true)`)
        await evaluate(`readInfo('${saved ? 'Alpha' : 'Beta'}', true)`)
        const facts = await evaluate(
          `document.querySelector('#detailBody .page-head .facts').textContent`
        )
        assert.match(facts, /2 versions/)
        assert.match(facts, new RegExp('from ' + chosen))
        const rows = `[...document.querySelectorAll('#detailBody .prov-row .pv')].map(el=>el.textContent)`
        const [origin, availability, format] = await evaluate(rows)
        assert.equal(origin, chosen + ' (followed channel)')
        assert.match(availability, /of 2 saved/)
        const bytes = await evaluate(`size(${saved ? 2000000 : 4000000})`)
        assert.equal(format, (saved ? 'AV1 · AAC' : 'HEVC · AC3') + ' · ' + bytes)
        assert.match(
          await evaluate(`document.querySelector('#detailBody .prov-text').textContent`),
          new RegExp('^' + chosen + '.*' + bytes + '$')
        )
        await evaluate(`${actions}.querySelector('[data-play]').click()`)
        await waitFor('playerEntry', 'movie playback')
        assert.equal(await evaluate('playerEntry.streamUrl'), '/video/' + chosen)
      },
      { sources }
    )
  })
}

for (const scenario of ['regular', 'reload', 'back', 'eviction']) {
  test(`Movie detail playback after ${scenario}`, async () => {
    const regular = scenario === 'regular'
    const results = [regular ? 'partial' : 'remote', regular ? 'complete' : 'partial'].map(
      (key, i) => ({
        key,
        id: 'imdb:tt0133093',
        title: 'Versions',
        streamUrl: '/video/' + key,
        size: i ? 1080 : 4096,
        cachedBytes: key === 'complete' ? 1080 : key === 'partial' ? 50 : 0,
        local: key === 'complete',
        seeders: 0,
        sha256: String(i).repeat(64)
      })
    )
    await withLibrary(
      results,
      async ({ send, evaluate, waitFor }, base) => {
        await send('Page.navigate', { url: base + '#watch' })
        await waitFor(`document.querySelector('#watchHero a')`, 'movie')
        if (!regular) await evaluate(`$('watchSaved').click()`)
        await evaluate(`document.querySelector('#watchHero a').click()`)
        const ready = `tab === 'title' && document.querySelector('#detailBody [data-play]')`
        await waitFor(ready, 'movie detail')
        if (scenario === 'reload' || scenario === 'back') {
          const before = await evaluate('performance.timeOrigin')
          await send('Page.reload')
          await waitFor(`performance.timeOrigin !== ${before} && ${ready}`, 'reloaded detail')
          if (scenario === 'back') {
            await evaluate('history.back()')
            await waitFor(`tab === 'watch'`, 'Watch')
            assert.equal(await evaluate(`$('watchSaved').getAttribute('aria-pressed')`), 'true')
            await evaluate('history.forward()')
            await waitFor(ready, 'forward to detail')
          }
        }
        if (scenario === 'eviction') {
          results[1].cachedBytes = 0
          await evaluate('refresh()')
          assert.equal(
            await evaluate(`document.querySelectorAll('#detailBody [data-play]').length`),
            0
          )
          assert.match(await evaluate(`$('detailBody').innerText`), /no longer saved here/i)
          return
        }
        await waitFor('S.settings', 'settings available after navigation')
        await evaluate('loadExternalConfig()')
        assert.equal(await evaluate('extCfg.capabilities.ready'), true)
        await evaluate(`document.querySelector('#detailBody [data-play]').click()`)
        await waitFor('playerEntry', 'video selection')
        assert.equal(
          await evaluate('playerEntry.streamUrl'),
          regular ? '/video/complete' : '/video/partial'
        )
      },
      { resolved: results[regular ? 1 : 0] }
    )
  })
}

test('Saved here prefers a partly held version over the external resolver', async () => {
  const results = ['remote', 'held'].map((key, i) => ({
    key,
    id: 'imdb:tt0133093',
    title: 'Versions',
    streamUrl: '/video/' + key,
    size: i ? 1080 : 4096,
    cachedBytes: i ? 50 : 0,
    sha256: String(i).repeat(64)
  }))
  await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
    await send('Page.navigate', { url: base + '#watch' })
    await waitFor(`document.querySelector('#watchHero a')`, 'movie')
    await evaluate(`$('watchSaved').click(); document.querySelector('#watchHero a').click()`)
    await waitFor(`document.querySelector('#detailBody [data-play]')`, 'version')
    await evaluate(`loadExternalConfig()`)
    assert.equal(await evaluate('extCfg.capabilities.ready'), true)
    await evaluate(`document.querySelector('#detailBody [data-play]').click()`)
    await waitFor('playerEntry', 'video selection')
    assert.equal(await evaluate('playerEntry.key'), 'held')
  })
})

for (const evict of [false, true]) {
  test(
    evict
      ? 'Album Play drops a queued track evicted on refresh'
      : 'Artist Play follows album order, not song name',
    async () => {
      const results = ['Dawn', 'Beacon'].map((key, i) => ({
        key,
        title: 'Band - Album S01E0' + (i + 1),
        music: { artist: 'Band', album: 'Album', title: key },
        id: 'mb:album:s01e0' + (i + 1),
        seriesKey: 'album',
        season: 1,
        episode: i + 1,
        sha256: String(i).repeat(64),
        size: 100,
        cachedBytes: 50,
        streamUrl: '/audio/' + key
      }))
      await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
        await send('Page.navigate', { url: base + (evict ? '#listen' : '#listen/artists') })
        const link = evict ? '#albums .album-open' : '#albums .artist-card'
        await waitFor(`document.querySelector('${link}')`, 'Listen card')
        await evaluate(`$('listenSaved').click(); document.querySelector('${link}').click()`)
        const play = `document.querySelector('#detailBody .page-acts .primary')`
        await waitFor(play, 'play button')
        await evaluate(`${play}.click()`)
        if (evict) {
          assert.deepEqual(await evaluate('queue.map(e => e.key)'), ['Dawn', 'Beacon'])
          await evaluate('musicAudio().pause()')
          results[1].cachedBytes = 0
          await evaluate('refresh()')
          await waitFor(
            `document.querySelectorAll('#detailBody [data-track]').length === 1`,
            'eviction'
          )
          await evaluate(`${play}.click()`)
        }
        assert.deepEqual(
          await evaluate('queue.map(e => e.key)'),
          evict ? ['Dawn'] : ['Dawn', 'Beacon']
        )
        assert.equal(await evaluate('musicAudio().src'), base + 'audio/Dawn')
      })
    }
  )
}

for (const show of [false, true]) {
  for (const savedOnly of [false, true]) {
    test(`Watch hero: ${show ? 'episodes' : 'versions'}, Saved here ${savedOnly}`, async () => {
      const results = ['remote', 'held'].map((key, i) => ({
        key,
        title: show ? 'Episodes' : 'Versions',
        id: 'imdb:tt0133093' + (show ? ':s01e0' + (i + 1) : ''),
        season: show ? 1 : null,
        episode: show ? i + 1 : null,
        sha256: String(i).repeat(64),
        size: i ? 1080 : 4096,
        cachedBytes: i ? 1080 : 0,
        streamUrl: '/video/' + key
      }))
      results.push({ ...results[0], id: 'imdb:tt9999999', title: 'Z', key: 'other' })
      await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
        await send('Page.navigate', { url: base + '#watch' })
        await waitFor(`document.querySelector('#watchHero .primary')`, 'watch hero')
        if (savedOnly) await evaluate(`$('watchSaved').click()`)
        await evaluate(`document.querySelector('#watchHero .primary').click()`)
        await waitFor(`playerEntry`, 'selected playback file')
        assert.equal(await evaluate('playerEntry.key'), savedOnly ? 'held' : 'remote')
        if (show && savedOnly)
          assert.deepEqual(await evaluate('videoQueue.map(q => q.entry.key)'), ['held'])
      })
    })
  }
}

for (const [origin, action] of [
  ['album', 'Play'],
  ['artist', 'Play'],
  ['artist', 'row'],
  ['album', 'row'],
  ['artist', 'Shuffle'],
  ['nested', 'Shuffle'],
  ['regular', 'Play'],
  ['find', 'Play']
]) {
  test(`Listen details: ${origin} ${action} chooses the expected audio and queue`, async () => {
    const results = ['remote', 'held', 'second', 'away'].map((key, i) => {
      const episode = Math.max(i, 1)
      const release = i === 1 ? 'alternate' : 'album'
      return {
        key,
        title: 'Band - Album S01E0' + episode,
        music: { artist: 'Band', album: 'Album', title: 'Song ' + episode },
        id: 'mb:' + release + ':s01e0' + episode,
        seriesKey: release,
        season: 1,
        episode,
        sha256: String(i).repeat(64),
        size: i ? 100 : 200,
        cachedBytes: i === 1 || i === 2 ? 50 : 0,
        streamUrl: '/audio/' + key
      }
    })
    await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
      const artist = origin === 'artist' || origin === 'nested'
      await send('Page.navigate', { url: base + (artist ? '#listen/artists' : '#listen') })
      const link = artist ? '#albums .artist-card' : '#albums .album-open'
      await waitFor(`document.querySelector('${link}')`, 'Listen card')
      if (origin !== 'regular') await evaluate(`$('listenSaved').click()`)
      if (origin === 'find') {
        await evaluate(`location.hash = '#search/Album'`)
        await waitFor(`document.querySelector('#findLib .album-open')`, 'Find album')
        await evaluate(`document.querySelector('#findLib .album-open').click()`)
      } else await evaluate(`document.querySelector('${link}').click()`)
      if (origin === 'nested') {
        await waitFor(
          `tab === 'artist' && document.querySelector('#detailBody .album-open')`,
          'artist albums'
        )
        await evaluate(`document.querySelector('#detailBody .album-open').click()`)
      }
      const page = origin === 'artist' ? 'artist' : 'album'
      await waitFor(
        `tab === '${page}' && document.querySelector('#detailBody .page-acts .primary')`,
        page
      )
      const button =
        action === 'row'
          ? `document.querySelector('#detailBody .track-play')`
          : action === 'Shuffle'
            ? `[...document.querySelectorAll('#detailBody .page-acts button')].find(b => b.textContent === 'Shuffle')`
            : `document.querySelector('#detailBody .page-acts .primary')`
      const playback = await evaluate(
        `(() => { ${button}.click(); return [musicAudio().src, queue.map(e => e.key)] })()`
      )
      const restricted = origin !== 'regular' && origin !== 'find'
      const expected = restricted ? ['held', 'second'] : ['remote', 'second', 'away']
      assert.equal(
        playback[0],
        base + 'audio/' + (action === 'Shuffle' ? playback[1][0] : expected[0])
      )
      assert.deepEqual(playback[1].sort(), expected.sort())
    })
  })
}

const SHUFFLE_ALL = '[data-testid="library.shuffleAll"]'
const demoTrack = (name, i, extra) => ({
  key: name,
  title: 'Band - Album S01E0' + (i + 1),
  music: { artist: 'Band', album: 'Album', title: name },
  id: 'mb:album:s01e0' + (i + 1),
  seriesKey: 'album',
  season: 1,
  episode: i + 1,
  sha256: String(i).repeat(64),
  size: 100,
  cachedBytes: 0,
  streamUrl: '/audio/' + name,
  ...extra
})

for (const width of [390, 1440]) {
  test(`Shuffle all plays the tracks that Listen lists, at ${width} px`, async () => {
    const results = [
      demoTrack('Ash', 0, { cachedBytes: 100 }),
      demoTrack('Birch', 1),
      demoTrack('Cedar', 2, { cachedBytes: 100 }),
      demoTrack('Locked', 3, { locked: true }),
      demoTrack('Unavailable', 4, { streamUrl: null }),
      { key: 'film', title: 'Film', id: 'imdb:tt0000001', size: 100, streamUrl: '/video/film' }
    ]
    await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false
      })
      await send('Page.navigate', { url: base + '#listen' })
      await waitFor(`document.querySelector('#albums .album-card')`, 'albums')
      const row = () =>
        evaluate(`(() => {
          const b = document.querySelector('${SHUFFLE_ALL}')
          if (!b || !b.offsetParent) return null
          const { left, top, width, height } = b.getBoundingClientRect()
          const count = $('musicCount')
          return {
            name: b.textContent,
            disabled: b.disabled,
            count: count.offsetParent ? count.textContent : '',
            box: { left, top, width, height, list: $('albums').getBoundingClientRect().top }
          }
        })()`)
      // Math.random is fixed for the tap, so the first track is known.
      const tap = (random) =>
        evaluate(`(() => {
          const real = Math.random
          Math.random = () => ${random}
          document.querySelector('${SHUFFLE_ALL}').click()
          Math.random = real
          return { keys: queue.map(e => e.key), at: queueIndex, src: musicAudio().src, from: queueTitle }
        })()`)
      const filter = (words) =>
        evaluate(
          `$('trackFilter').value = '${words}'; $('trackFilter').dispatchEvent(new Event('input'))`
        )

      const { box, ...albums } = (await row()) || {}
      assert.deepEqual(albums, { name: 'Shuffle all', disabled: false, count: '' })
      const space = await evaluate(`$('listenRow').getBoundingClientRect().toJSON()`)
      assert.equal(box.left, space.left)
      if (width < 600) assert.deepEqual([box.width, box.height], [space.width, 48])
      else {
        assert.equal(box.height, 44)
        assert.ok(box.width < 240, 'the button is as wide as its words')
      }

      const last = { at: 0, src: base + 'audio/Birch', from: 'Library' }
      assert.deepEqual(await tap(0), { keys: ['Birch', 'Cedar', 'Ash'], ...last })
      assert.deepEqual(await tap(0.99), {
        keys: ['Ash', 'Birch', 'Cedar'],
        ...last,
        src: base + 'audio/Ash'
      })

      // A press from the keyboard shuffles, and the focus stays on the button for the next press.
      await evaluate(`musicStop(); document.querySelector('${SHUFFLE_ALL}').focus()`)
      for (const type of ['keyDown', 'keyUp'])
        await send('Input.dispatchKeyEvent', {
          type,
          key: 'Enter',
          code: 'Enter',
          windowsVirtualKeyCode: 13,
          text: type === 'keyDown' ? '\r' : undefined
        })
      await waitFor(`queue.length === 3`, 'the queue from the keyboard')
      await evaluate(`renderMusic(true)`)
      assert.deepEqual(
        await evaluate(
          `[document.activeElement.dataset.testid, getComputedStyle(document.activeElement).outlineStyle]`
        ),
        ['library.shuffleAll', 'solid']
      )

      for (const view of ['artists', 'tracks']) {
        await evaluate(`location.hash = '#listen/${view}'`)
        await waitFor(`listenView() === '${view}' && tab === 'listen'`, view)
        assert.deepEqual((await tap(0)).keys.sort(), ['Ash', 'Birch', 'Cedar'], view)
      }
      assert.deepEqual(
        await evaluate(
          `[...document.querySelectorAll('.tracks-thead .th-btn')].map(b => b.textContent)`
        ),
        ['#', 'Title', 'Artist', 'Album', 'Quality', 'Time']
      )

      await filter('birch')
      const one = await row()
      assert.deepEqual([one.disabled, one.count], [false, '1 track'])
      assert.deepEqual(await tap(0), { keys: ['Birch'], ...last })
      await filter('nothing')
      const none = await row()
      assert.deepEqual([none.disabled, none.count], [true, '0 tracks'])
      assert.deepEqual(none.box, one.box, 'no layout shift with no match')
      await filter('')
      await evaluate(`$('listenSaved').click()`)
      assert.equal((await row()).count, '2 tracks')
      assert.deepEqual((await tap(0)).keys.sort(), ['Ash', 'Cedar'])

      await evaluate(`musicStop(); $('listenSaved').click(); $('listenLiked').click()`)
      await waitFor(`listenView() === 'liked'`, 'Liked')
      assert.equal(await row(), null, 'Liked has its own actions')
      assert.deepEqual(
        await evaluate(`[...$('listenActs').querySelectorAll('button')].map(b => b.textContent)`),
        ['Play', 'Shuffle']
      )
    })
  })
}

test('Listen without music has no Shuffle all', async () => {
  const film = { key: 'film', title: 'Film', id: 'imdb:tt0000001', size: 1, streamUrl: '/video/1' }
  await withLibrary([film], async ({ send, evaluate, waitFor }, base) => {
    await send('Page.navigate', { url: base + '#listen' })
    await waitFor(`document.querySelector('#albums .empty')`, 'the empty note')
    assert.deepEqual(
      await evaluate(
        `[...document.querySelectorAll('${SHUFFLE_ALL}')].map(b => b.offsetParent !== null)`
      ),
      [false]
    )
  })
})

// Each way to shuffle: the page it is on, and the press. Math.random is fixed, so the order is known.
const shuffleButton = (box) =>
  `[...document.querySelectorAll('${box} button')].find(b => b.textContent === 'Shuffle')`
const SHUFFLES = {
  'Shuffle all': ['#listen/tracks', `document.querySelector('${SHUFFLE_ALL}')`],
  'Liked Songs': ['#listen/liked', shuffleButton('#listenActs')],
  'the Home card': ['#home', shuffleButton('#homeHero')],
  'an album': ['album', shuffleButton('#detailBody .page-acts')],
  'an artist': ['#artist/Band', shuffleButton('#detailBody .page-acts')],
  'the music bar': ['#listen/tracks', `$('npShuffle')`]
}
const endOfLoad = `npState === 'playing' || (npState === 'error' && npError !== 'Could not play this track')`

for (const [name, [place, button]] of Object.entries(SHUFFLES)) {
  test(`Shuffle from ${name} goes on past a track that does not play`, async () => {
    const audio = makeFlacBytes({
      artist: 'Band',
      album: 'Album',
      title: 'Tone',
      trackNo: 1,
      hz: 440,
      secs: 30
    })
    const results = ['Ash', 'Birch', 'Cedar'].map((track, i) => demoTrack(track, i))
    const bar = name === 'the music bar'
    // The bar keeps the track that plays and swaps the other two, so its next track is Cedar.
    results[bar ? 2 : 0].streamUrl = '/broken/track'
    await withLibrary(
      results,
      async ({ send, evaluate, waitFor }, base) => {
        await send('Page.navigate', { url: base + '#listen/tracks' })
        await waitFor(`document.querySelectorAll('#albums [data-track]').length === 3`, 'tracks')
        await evaluate(`(() => {
          Math.random = () => 0.99
          for (const b of document.querySelectorAll('#albums .heart-btn')) b.click()
          for (const like of likedMap.values()) like.addedAt = 1
          const album = '#album/' + encodeURIComponent(libraryTiles()[0].key)
          location.hash = '${place}' === 'album' ? album : '${place}'
        })()`)
        if (bar) {
          await evaluate(`startQueue(libraryTiles()[0].items.map(i => i.e), null, 'Album')`)
          await waitFor(`npState === 'playing'`, 'the first track')
        }
        await waitFor(`${button}?.offsetParent`, 'the Shuffle button')
        // One call presses and reads: between two calls the track can already fail.
        const pressed = await evaluate(`(() => {
          ${button}.click()
          if (${bar}) $('npNext').click()
          return [npState, queue[queueIndex].key]
        })()`)
        assert.deepEqual(pressed, ['loading', bar ? 'Cedar' : 'Ash'])
        await waitFor(endOfLoad, 'the end of a load')
        assert.deepEqual(await evaluate(`[npState, queue[queueIndex].key]`), ['playing', 'Birch'])
      },
      { audio }
    )
  })
}

// The page asks the relay why a track failed. Here the answer comes after the switch to another track.
for (const [name, press, next] of [
  ['Next', `$('npNext').click()`, 'Cedar'],
  ['Previous', `$('npPrev').click()`, 'Ash'],
  ['Shuffle on the album page', `${shuffleButton('#detailBody .page-acts')}.click()`, 'Ash']
]) {
  test(`A late answer about a broken track leaves the track that ${name} chose`, async () => {
    const audio = makeFlacBytes({
      artist: 'Band',
      album: 'Album',
      title: 'Tone',
      trackNo: 1,
      hz: 440,
      secs: 30
    })
    const results = ['Ash', 'Birch', 'Cedar'].map((track, i) => demoTrack(track, i))
    results[1].streamUrl = '/broken/Birch'
    await withLibrary(
      results,
      async ({ send, evaluate, waitFor }, base) => {
        await send('Page.navigate', { url: base + '#listen/tracks' })
        await waitFor(`document.querySelectorAll('#albums [data-track]').length === 3`, 'tracks')
        await evaluate(`(() => {
          Math.random = () => 0.99
          const real = window.fetch
          window.fetch = (url, opts) =>
            String(url).includes('/broken/')
              ? new Promise((resolve) => { window.answer = () => resolve(real(url, opts)) })
              : real(url, opts)
          location.hash = '#album/' + encodeURIComponent(libraryTiles()[0].key)
        })()`)
        const shuffle = shuffleButton('#detailBody .page-acts')
        await waitFor(`${shuffle}?.offsetParent`, 'the album page')
        await evaluate(`${shuffle}.click()`)
        await waitFor(`npState === 'playing'`, 'the first track')
        await evaluate(`$('npNext').click()`)
        await waitFor(`npState === 'error' && window.answer`, 'the broken track')
        await evaluate(press)
        await waitFor(`npState === 'playing'`, 'the chosen track')
        await evaluate(`window.answer()`)
        await sleep(300)
        assert.deepEqual(
          await evaluate(
            `[npState, queue[queueIndex].key, npError, audioEl.paused, document.body.innerText.includes('Could not play')]`
          ),
          ['playing', next, '', false, false]
        )
      },
      { audio }
    )
  })
}

test('A shuffle still goes on past a broken track after a reload', async () => {
  const audio = makeFlacBytes({
    artist: 'Band',
    album: 'Album',
    title: 'Tone',
    trackNo: 1,
    hz: 440,
    secs: 30
  })
  const results = ['Ash', 'Birch', 'Cedar'].map((name, i) => demoTrack(name, i))
  await withLibrary(
    results,
    async ({ send, evaluate, waitFor }, base) => {
      await send('Page.navigate', { url: base + '#listen' })
      await waitFor(`document.querySelector('#albums .album-card')`, 'albums')
      await evaluate(`Math.random = () => 0.99; document.querySelector('${SHUFFLE_ALL}').click()`)
      await waitFor(`npState === 'playing'`, 'the first track')
      results[1].streamUrl = '/broken/Birch'
      const before = await evaluate('performance.timeOrigin')
      await send('Page.reload')
      await waitFor(`performance.timeOrigin !== ${before} && queue.length === 3`, 'the saved queue')
      await evaluate(`$('npNext').click()`)
      await waitFor(endOfLoad, 'the end of a load')
      assert.deepEqual(await evaluate(`[npState, queue[queueIndex].key]`), ['playing', 'Cedar'])
    },
    { audio }
  )
})

test('A shuffle stays on its track when the relay is out of reach', async () => {
  const results = ['Ash', 'Birch', 'Cedar'].map((name, i) => demoTrack(name, i))
  results[0].streamUrl = '/gone/Ash'
  await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
    await send('Page.navigate', { url: base + '#listen' })
    await waitFor(`document.querySelector('#albums .album-card')`, 'albums')
    await evaluate(`Math.random = () => 0.99; document.querySelector('${SHUFFLE_ALL}').click()`)
    await waitFor(endOfLoad, 'the end of a load')
    assert.deepEqual(await evaluate(`[npState, queue[queueIndex].key, npError]`), [
      'error',
      'Ash',
      'Could not reach the relay'
    ])
  })
})

test('A list in order waits on a broken track, and a shuffle where all are broken ends', async () => {
  const audio = makeFlacBytes({
    artist: 'Band',
    album: 'Album',
    title: 'Tone',
    trackNo: 1,
    hz: 440,
    secs: 30
  })
  const results = ['Ash', 'Birch', 'Cedar'].map((name, i) => demoTrack(name, i))
  results[0].streamUrl = '/broken/Ash'
  await withLibrary(
    results,
    async ({ send, evaluate, waitFor }, base) => {
      await send('Page.navigate', { url: base + '#listen/tracks' })
      await waitFor(`document.querySelectorAll('#albums [data-track]').length === 3`, 'tracks')
      const settle = () => waitFor(endOfLoad, 'the end of a load')
      const state = () => evaluate(`[npState, queue[queueIndex].key]`)

      await evaluate(`startQueue(libraryTiles()[0].items.map(i => i.e), null, 'Album')`)
      await settle()
      assert.deepEqual(await state(), ['error', 'Ash'], 'a list in order waits on its track')

      const first = await evaluate(`(() => {
        Math.random = () => 0.99
        document.querySelector('${SHUFFLE_ALL}')?.click()
        return [npState, queue[queueIndex].key, queueTitle]
      })()`)
      assert.deepEqual(first, ['loading', 'Ash', 'Library'])
      await settle()
      assert.deepEqual(await state(), ['playing', 'Birch'])

      // Where no track plays, the shuffle ends, also with Repeat on.
      await evaluate(`(() => {
        for (const e of S.entries) e.streamUrl = '/broken/' + e.key
        repeatList = true
        document.querySelector('${SHUFFLE_ALL}').click()
      })()`)
      await settle()
      await sleep(500)
      assert.deepEqual(await state(), ['error', 'Cedar'])
    },
    { audio }
  )
})

for (const liked of [false, true]) {
  test(`Saved here plays the held alternate in ${liked ? 'Liked' : 'Tracks'}`, async () => {
    const results = ['remote', 'held'].map((key, i) => ({
      key,
      title: 'Band - Album S01E01',
      music: { artist: 'Band', album: 'Album', title: 'Song' },
      id: 'mb:' + key + ':s01e01',
      seriesKey: key,
      season: 1,
      episode: 1,
      sha256: String(i).repeat(64),
      size: i ? 100 : 200,
      cachedBytes: i ? 50 : 0,
      streamUrl: '/audio/' + key
    }))
    await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
      await send('Page.navigate', { url: base + '#listen/tracks' })
      await waitFor(`document.querySelectorAll('#albums [data-track]').length === 1`, 'merged song')
      if (liked) {
        await evaluate(
          `document.querySelector('#albums .heart-btn').click(); $('listenLiked').click()`
        )
        await waitFor(`$('listenLiked').getAttribute('aria-pressed') === 'true'`, 'Liked')
      }
      await evaluate(`$('listenSaved').click()`)
      const play = liked ? '#listenActs .primary' : SHUFFLE_ALL
      const url = await evaluate(
        `(() => { document.querySelector('${play}')?.click(); return musicAudio().src })()`
      )
      assert.equal(url, base + 'audio/held')
    })
  })
}

test('Saved here limits Watch details but not the same series opened from Find', async () => {
  const results = ['remote', 'held'].map((key, i) => ({
    key,
    title: 'Episodes',
    id: 'imdb:tt0133093:s01e0' + (i + 1),
    season: 1,
    episode: i + 1,
    size: 100,
    cachedBytes: i ? 100 : 0,
    streamUrl: '/video/' + key,
    sha256: String(i).repeat(64)
  }))
  await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
    await send('Page.navigate', { url: base + '#watch' })
    await waitFor(`document.querySelector('#watchHero a')`, 'hero')
    await evaluate(`$('watchSaved').click(); document.querySelector('#watchHero a').click()`)
    const rows = `document.querySelectorAll('#detailBody .page-body .row-item').length`
    await waitFor(`tab === 'title' && ${rows}`, 'Watch series')
    assert.equal(await evaluate(rows), 1)
    await evaluate(`location.hash = '#search/Episodes'`)
    await waitFor(
      `tab === 'search' && document.querySelector('#findLib [data-tile]')`,
      'Find series'
    )
    await evaluate(`document.querySelector('#findLib [data-tile]').click()`)
    await waitFor(`tab === 'title' && ${rows}`, 'Find details')
    assert.equal(await evaluate(rows), 2)
  })
})

test('Saved here filters Tracks, Liked and Shuffle all within a partial album', async () => {
  const results = ['Held', 'Remote'].map((name, i) => ({
    key: name,
    title: 'Band - Album S01E0' + (i + 1),
    music: { artist: 'Band', album: 'Album', title: name },
    id: 'mb:album:s01e0' + (i + 1),
    seriesKey: 'album',
    season: 1,
    episode: i + 1,
    sha256: String(i).repeat(64),
    size: 100,
    cachedBytes: i ? 0 : 50,
    streamUrl: '/audio/' + name
  }))
  await withLibrary(results, async ({ send, evaluate, waitFor }, base) => {
    const url = base + '#listen/tracks'
    await send('Page.navigate', { url })
    const rows = `document.querySelectorAll('#albums [data-track]')`
    await waitFor(`${rows}.length === 2`, 'both tracks')
    await evaluate(`for (const row of ${rows}) row.querySelector('.heart-btn').click()`)
    await evaluate(`$('listenLiked').click()`)
    await waitFor(`location.hash === '#listen/liked' && ${rows}.length === 2`, 'both likes')
    await evaluate(`$('listenSaved').click()`)
    assert.equal(await evaluate(`${rows}.length`), 1, 'one saved like')
    await evaluate(`location.hash = '#listen/tracks'`)
    await waitFor(`$('listenLiked').getAttribute('aria-pressed') === 'false'`, 'Tracks')
    assert.equal(await evaluate(`${rows}.length`), 1, 'one saved track')
    assert.deepEqual(
      await evaluate(
        `(() => { document.querySelector('${SHUFFLE_ALL}')?.click(); return queue.map(e => e.key) })()`
      ),
      ['Held']
    )
    await evaluate(`$('listenSaved').click()`)
    assert.equal(await evaluate(`${rows}.length`), 2, 'unfiltered tracks')
  })
})

test('Socratic Craft & Liked Songs real browser E2E', { timeout: 120_000 }, async () => {
  const storage = mkdtempSync(join(tmpdir(), 'peartube-craft-node-'))
  const artStub = await startArtStub()
  const testnet = await createTestnet(2)
  let node = null
  let apiSrv = null
  let browser = null
  let failure = null

  try {
    node = await createNode({
      storage,
      bootstrap: testnet.bootstrap,
      streamHost: '127.0.0.1',
      streamPort: 0
    })

    // Ingest real 30s FLAC album tracks + 2 series episodes into the real PearTube node
    const track1 = makeFlacBytes({
      artist: 'Test Band',
      album: 'First Light',
      title: 'Dawn (feat. Guest)',
      trackNo: 1,
      hz: 440,
      secs: 30
    })
    const track2 = makeFlacBytes({
      artist: 'Test Band',
      album: 'First Light',
      title: 'Horizon',
      trackNo: 2,
      hz: 550,
      secs: 30
    })
    const op1 = await node.put(
      {
        id: 'album:0123456789abcdef0123:s01e01',
        title: 'Test Band · First Light',
        music: { artist: 'Test Band', title: 'Dawn (feat. Guest)', year: 2025 }
      },
      Readable.from([track1])
    )
    await node.append(op1)
    const op2 = await node.put(
      {
        id: 'album:0123456789abcdef0123:s01e02',
        title: 'Test Band · First Light',
        music: { artist: 'Test Band', title: 'Horizon', year: 2025 }
      },
      Readable.from([track2])
    )
    await node.append(op2)
    const ep1 = await node.put(
      {
        id: 'imdb:tt0000002:s01e01',
        title: 'Night Ferry S01E01'
      },
      Readable.from([bytesFor('ep1')])
    )
    await node.append(ep1)
    const ep2 = await node.put(
      {
        id: 'imdb:tt0000002:s01e02',
        title: 'Night Ferry S01E02'
      },
      Readable.from([bytesFor('ep2')])
    )
    await node.append(ep2)

    const settings = createSettings(storage, { PEARTUBE_LAN: '0', PEARTUBE_TOKEN: TOKEN })
    let statusOverride = null
    apiSrv = createApi({
      node,
      token: TOKEN,
      settings,
      extraStatus: () => statusOverride || {},
      cast: { status: () => ({ receivers: [], active: null }) },
      chromecast: { devices: () => [], status: () => ({ active: null }) },
      // An empty catalog with the same methods as src/external/manager.js: Home asks it for shelves and titles.
      external: {
        getConfig: () => ({ capabilities: { ready: false }, providers: [], indexers: [] }),
        browseCatalog: async () => ({ items: [], source: 'cinemeta' }),
        titleDetail: async () => {
          throw Object.assign(new Error('Title metadata not found'), { status: 404 })
        },
        similarCatalog: async () => ({ items: [] })
      },
      discover: {
        listCreators: () => ({ creators: [] }),
        feed: async () => ({ creators: [], items: [], errors: [], updatedAt: Date.now() }),
        browse: async ({ query }) => ({
          creators: [
            {
              id: 'yt:demo',
              source: 'youtube',
              name: 'Signal Lab',
              url: 'https://youtube.com/@signallab',
              followed: false
            }
          ],
          items: [
            {
              id: 'yt:demo-1',
              acquireId: 'clip:demo1',
              source: 'youtube',
              title: `${query} Session Live`,
              creatorName: 'Signal Lab',
              duration: 420,
              publishedAt: Date.now() - 3600_000,
              url: 'https://youtube.com/watch?v=demo1'
            }
          ],
          errors: []
        })
      },
      posterUrl: async () => artStub.base + '/poster.png',
      backdropUrl: async () => artStub.base + '/backdrop.png',
      logoUrl: async () => artStub.base + '/logo.png'
    })
    await new Promise((resolve) => apiSrv.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${apiSrv.address().port}`

    browser = await launchBrowser()
    const { send, evaluate, waitFor, issues } = browser

    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'dark' }]
    })
    await send('Page.navigate', { url: base + '/#listen' })
    await waitFor(`document.readyState === 'complete' && !!$('authForm')`, 'page loaded')
    await evaluate(
      `localStorage.setItem('peartube.token', ${JSON.stringify(TOKEN)}); location.reload(); true`
    )
    await waitFor(
      `document.body?.classList.contains('loaded') && document.querySelectorAll('#albums .album-card').length === 1`,
      'album card rendered on Listen'
    )

    // 1. Optical Frame styling & zero resting corner play buttons on album cards (both dark & light color schemes)
    // Listen can render its album grid again just after the first paint, so the card read here may be gone for a
    // moment (CI: "getComputedStyle ... parameter 1 is not of type 'Element'"). Read again until a sleeve is there.
    const readSleeveFrame = async () => {
      await waitFor(
        `document.querySelector('#albums .album-card .sleeve')`,
        'album sleeve rendered'
      )
      return evaluate(`(() => {
        const sleeve = document.querySelector('#albums .album-card .sleeve')
        const shadow = getComputedStyle(sleeve).boxShadow
        const afterShadow = getComputedStyle(sleeve, '::after').boxShadow
        const cornerPlays = document.querySelectorAll('#albums .album-card .album-play').length
        return { shadow, afterShadow, cornerPlays }
      })()`)
    }
    const frameCheck = await readSleeveFrame()
    assert.equal(frameCheck.cornerPlays, 0, 'no resting corner play badges on album cards')
    assert.ok(
      frameCheck.shadow.includes('140, 145, 160') ||
        frameCheck.afterShadow.includes('140, 145, 160'),
      'optical hairline frame present on album sleeve: ' + JSON.stringify(frameCheck)
    )
    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'light' }]
    })
    const lightFrameCheck = await readSleeveFrame()
    assert.ok(
      lightFrameCheck.shadow.includes('13, 16, 22') ||
        lightFrameCheck.afterShadow.includes('13, 16, 22'),
      'light optical hairline frame present on album sleeve: ' + JSON.stringify(lightFrameCheck)
    )
    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'dark' }]
    })

    // Open album detail page
    await evaluate(`document.querySelector('#albums .album-card .album-open').click(); true`)
    await waitFor(`$('detailTitle')?.textContent === 'First Light'`, 'album detail page')

    // 2. Starring a song -> heart fills -> persists across full reload -> appears in #listen/liked -> unliking shows Undo -> Undo restores
    await evaluate(
      `document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn').click(); true`
    )
    await waitFor(
      `document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn')?.getAttribute('aria-pressed') === 'true'`,
      'heart filled on album track'
    )

    const storedLiked = await evaluate(
      `JSON.parse(localStorage.getItem('peartube.likedSongs.v1') || '[]')`
    )
    assert.equal(storedLiked.length, 1, 'one liked song stored in localStorage')
    assert.equal(storedLiked[0].id, 'song:test band|dawn', 'canonicalSongId stripped (feat. Guest)')

    // Reload and verify heart persists
    await evaluate(`window.__beforeReload = true`)
    await send('Page.reload', {})
    await waitFor(
      `!window.__beforeReload && document.body?.classList.contains('loaded') && $('detailTitle')?.textContent === 'First Light' && !!document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn')`,
      'reloaded album detail'
    )
    const afterReloadPressed = await evaluate(
      `document.querySelector('#detail [data-track][data-name="Dawn (feat. Guest)"] .heart-btn')?.getAttribute('aria-pressed')`
    )
    assert.equal(afterReloadPressed, 'true', 'liked heart persisted across full page reload')

    // Verify pinned Liked Songs tile on Home opens #listen/liked
    await evaluate(`location.hash = '#home'; true`)
    await waitFor(
      `!$('homePinned').hidden && $('homePinned').textContent.includes('Liked Songs')`,
      'pinned Liked Songs tile on Home'
    )
    await evaluate(`document.querySelector('#homePinned .liked-pin-link').click(); true`)
    await waitFor(
      `location.hash === '#listen/liked' && $('listenLiked').getAttribute('aria-pressed') === 'true' && document.querySelectorAll('#albums [data-track]').length === 1`,
      'Liked view shows liked song'
    )

    // Unlike -> Undo toast -> Undo restores
    await evaluate(`document.querySelector('#albums [data-track] .heart-btn').click(); true`)
    await waitFor(
      `!$('toast').hidden && !!document.querySelector('#toast .toast-act') && document.querySelectorAll('#albums [data-track]').length === 0`,
      'Undo toast visible after unliking'
    )
    await evaluate(`document.querySelector('#toast .toast-act').click(); true`)
    await waitFor(
      `document.querySelectorAll('#albums [data-track]').length === 1`,
      'Undo restored liked song'
    )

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
    assert.ok(
      albumProvBefore.text.includes('At Home'),
      'album provenance shows At Home: ' + albumProvBefore.text
    )
    assert.equal(albumProvBefore.expanded, 'false')
    assert.equal(albumProvBefore.hidden, true)
    assert.equal(albumProvBefore.rows, 3, 'provenance disclosure panel has 3 rows')

    await evaluate(`document.querySelector('#detail .prov-trigger').click(); true`)
    await waitFor(
      `document.querySelector('#detail .prov-trigger')?.getAttribute('aria-expanded') === 'true' && !document.querySelector('#detail .prov-panel').hidden`,
      'album provenance panel expanded'
    )

    // 4. Signal-Weave Scrubber -> seeking >= 15s shows Seek-Undo pill -> click restores -> #npClose dismisses dock
    await evaluate(`document.querySelector('#detail [data-album]').click(); true`)
    await waitFor(
      `!$('np').hidden && !$('npSeek').disabled && Number($('npSeek').max) >= 25`,
      'audio dock active with 30s FLAC'
    )

    const beforeSeek = await evaluate(`musicPosition()`)
    await evaluate(`(() => {
      const s = $('npSeek')
      s.value = '22'
      s.dispatchEvent(new Event('input'))
      s.dispatchEvent(new Event('change'))
      return true
    })()`)
    await waitFor(
      `!$('npSeekUndo').hidden && $('npSeekUndo').textContent.startsWith('Jump back to ')`,
      'Seek-Undo pill visible after >= 15s seek'
    )

    const jumpedPos = await evaluate(`musicPosition()`)
    assert.ok(jumpedPos >= 20, 'playback jumped to ~22s, got ' + jumpedPos)

    await evaluate(`$('npSeekUndo').click(); true`)
    await waitFor(`$('npSeekUndo').hidden`, 'Seek-Undo pill hidden after clicking Jump back')
    const restoredPos = await evaluate(`musicPosition()`)
    assert.ok(
      Math.abs(restoredPos - beforeSeek) < 3,
      `Seek-Undo restored timestamp near ${beforeSeek}s, got ${restoredPos}s`
    )

    // Dismiss dock cleanly via #npClose
    await evaluate(`$('npClose').click(); true`)
    await waitFor(
      `$('np').hidden && !document.body.classList.contains('np-on')`,
      'dock dismissed cleanly by #npClose'
    )

    // Series Title Detail: Cinema backdrop + 12-stop scrim + ClearLogo + Provenance + Blur unwatched spoilers toggle
    await evaluate(`location.hash = '#watch/series'; true`)
    await waitFor(
      `document.querySelectorAll('#entries .tile').length === 1`,
      'series tile on Watch'
    )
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
    assert.ok(
      titleCheck.provText.includes('At Home'),
      'title detail provenance truth line rendered'
    )
    assert.equal(
      titleCheck.hasSpoilerBtn,
      true,
      'Blur unwatched spoilers pill rendered for multi-episode series'
    )

    await evaluate(`$('spoilerBlurBtn').click(); true`)
    await waitFor(
      `$('spoilerBlurBtn')?.getAttribute('aria-pressed') === 'true' && document.querySelectorAll('#detail .spoiler-row').length === 2`,
      'unwatched episodes blurred when spoiler pill toggled'
    )

    const shotsDir = process.env.PEARTUBE_CRAFT_SHOTS_DIR
    if (shotsDir) mkdirSync(shotsDir, { recursive: true })
    const saveShot = async (name) => {
      if (!shotsDir) return
      const { data } = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(shotsDir, name), Buffer.from(data, 'base64'))
    }

    // 5. Work item A: Top bar keeps #srcInput visible, usable, and inside the window across middle widths (701–1099 px),
    // both in the plain bar and with status pills showing (offline, read-only, restart needed, active add), on Home and Search.
    await evaluate(`location.hash = '#home'; true`)
    await waitFor(`!$('tab-home').hidden`, 'back on Home before middle-width check')
    const measureBar = () =>
      evaluate(`(() => {
      const input = $('srcInput')
      const rooms = document.querySelector('.rooms')
      const netPill = $('netPill')
      const moreBtn = $('moreBtn')
      const pills = $('pills')
      const top = document.querySelector('.bar')
      const spark = document.querySelector('.net-pill-spark')
      const r = input.getBoundingClientRect()
      const rr = rooms.getBoundingClientRect()
      const nr = netPill.getBoundingClientRect()
      const mr = moreBtn.getBoundingClientRect()
      const pr = pills.getBoundingClientRect()
      const tr = top.getBoundingClientRect()
      return {
        visible: input.offsetParent !== null,
        testId: input.dataset.testid || '',
        left: r.left,
        right: r.right,
        width: r.width,
        roomsRight: rr.right,
        netPillLeft: nr.left,
        moreRight: mr.right,
        pillsRight: pr.right,
        pillsVisible: pills.offsetParent !== null,
        sparkDisplay: getComputedStyle(spark).display,
        barHeight: tr.height,
        overflowX: document.documentElement.scrollWidth - window.innerWidth
      }
    })()`)

    for (const width of [701, 760, 768, 820, 860, 861, 900, 1099]) {
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 720,
        deviceScaleFactor: 1,
        mobile: false
      })
      await waitFor(`window.innerWidth === ${width}`, `viewport resized to ${width}px`)
      const bar = await measureBar()
      assert.equal(bar.visible, true, `#srcInput must stay visible at ${width}px`)
      assert.equal(bar.testId, 'search.field', '#srcInput carries data-testid="search.field"')
      assert.equal(bar.sparkDisplay, 'none', `.net-pill-spark hidden at ${width}px`)
      assert.ok(
        bar.width >= 120,
        `#srcInput must stay usable (>= 120px wide) at ${width}px, got ${bar.width}`
      )
      assert.ok(
        bar.left >= bar.roomsRight - 1 && bar.right <= bar.netPillLeft + 1,
        `#srcInput must sit between rooms and #netPill at ${width}px: ${JSON.stringify(bar)}`
      )
      assert.ok(
        bar.moreRight <= width + 0.5 && bar.overflowX <= 0,
        `top bar must stay inside window at ${width}px: ${JSON.stringify(bar)}`
      )
      assert.ok(
        bar.barHeight <= 72,
        `plain top bar must remain a single row at ${width}px, got height ${bar.barHeight}`
      )
      if (width === 900) await saveShot('middle-width-900.png')
    }

    // Pause the page's 4 s background poll timer so deterministic refresh() calls never race with it during
    // the status-pill and /v1/status P2P statistics checks.
    await evaluate(
      `for (let i = 1, max = setInterval(() => {}, 99999); i <= max; i++) clearInterval(i); true`
    )

    // Draw all four real status-pill states through the page's own renderPills() (with 128 peers from GET /v1/status).
    statusOverride = {
      peers: 128,
      routes: { lan: { peers: 8 }, public: { peers: 112 }, private: { peers: 8 } }
    }
    await evaluate('refresh()')
    await waitFor(
      `$('netPillPeers')?.textContent === '128 peers'`,
      '128 peers loaded from GET /v1/status'
    )
    const pillCases = [
      {
        name: 'offline',
        expect: 'The relay cannot be reached',
        setup: 'S.offline = true; S.jobs = []; S.settings = null; needsToken = false; token = tok'
      },
      {
        name: 'adding',
        expect: 'Adding 45%',
        setup:
          'S.offline = false; S.jobs = [{ plugin: "soulseek", status: "transferring", bytes: 45, total: 100 }]; S.settings = null; needsToken = false; token = tok'
      },
      {
        name: 'restart',
        expect: 'Restart to apply 1 change',
        setup:
          'S.offline = false; S.jobs = []; S.settings = { restartNeeded: ["lan"] }; needsToken = false; token = tok'
      },
      {
        name: 'readonly',
        expect: 'Read-only until you sign in',
        setup: 'S.offline = false; S.jobs = []; S.settings = null; needsToken = true; token = ""'
      },
      {
        name: 'combined',
        expect: 'Adding 45%',
        setup:
          'S.offline = false; S.jobs = [{ plugin: "soulseek", status: "transferring", bytes: 45, total: 100 }]; S.settings = { restartNeeded: ["lan"] }; needsToken = false; token = tok'
      }
    ]
    for (const route of ['#home', '#search']) {
      await evaluate(`location.hash = ${JSON.stringify(route)}; true`)
      await waitFor(
        route === '#home' ? `!$('tab-home').hidden` : `!$('tab-search').hidden`,
        `opened ${route} for status-pill check`
      )
      for (const width of [701, 768, 820, 861, 900]) {
        await send('Emulation.setDeviceMetricsOverride', {
          width,
          height: 720,
          deviceScaleFactor: 1,
          mobile: false
        })
        await waitFor(
          `window.innerWidth === ${width}`,
          `viewport ${width}px on ${route} with status pill`
        )
        for (const pc of pillCases) {
          const bar = await evaluate(`(() => {
            const prev = { offline: S.offline, jobs: S.jobs, settings: S.settings, needsToken, token }
            const tok = prev.token
            try {
              ${pc.setup}
              renderPills()
              const input = $('srcInput')
              const moreBtn = $('moreBtn')
              const pills = $('pills')
              const r = input.getBoundingClientRect()
              const mr = moreBtn.getBoundingClientRect()
              const pr = pills.getBoundingClientRect()
              return {
                visible: input.offsetParent !== null,
                width: r.width,
                moreRight: mr.right,
                pillsRight: pr.right,
                pillsVisible: pills.offsetParent !== null,
                pillsText: pills.textContent || '',
                overflowX: document.documentElement.scrollWidth - window.innerWidth
              }
            } finally {
              S.offline = prev.offline; S.jobs = prev.jobs; S.settings = prev.settings
              needsToken = prev.needsToken; token = prev.token
              renderPills()
            }
          })()`)
          assert.equal(
            bar.visible,
            true,
            `#srcInput visible on ${route} (${pc.name}) at ${width}px`
          )
          assert.equal(
            bar.pillsVisible,
            true,
            `status pill (${pc.name}) visible on ${route} at ${width}px`
          )
          assert.ok(
            bar.pillsText.includes(pc.expect),
            `renderPills() drew ${pc.name} pill on ${route} at ${width}px: ${bar.pillsText}`
          )
          assert.ok(
            bar.width >= 120,
            `#srcInput usable (>= 120px) on ${route} (${pc.name}) at ${width}px, got ${bar.width}`
          )
          assert.ok(
            bar.moreRight <= width + 0.5,
            `#moreBtn stays on-screen on ${route} (${pc.name}) at ${width}px: ${JSON.stringify(bar)}`
          )
          assert.ok(
            bar.pillsRight <= width + 0.5 && bar.overflowX <= 0,
            `no sideways overflow on ${route} (${pc.name}) at ${width}px: ${JSON.stringify(bar)}`
          )
        }
      }
    }
    statusOverride = null
    await evaluate(`location.hash = '#home'; refresh()`)
    await waitFor(
      `!$('tab-home').hidden && $('netPillPeers')?.textContent === '0 peers'`,
      'restored Home after status-pill check'
    )

    // Verify #srcInput is actively usable at 900 px via a real pointer click and real keyboard input
    await send('Emulation.setDeviceMetricsOverride', {
      width: 900,
      height: 720,
      deviceScaleFactor: 1,
      mobile: false
    })
    await waitFor(`window.innerWidth === 900`, 'viewport 900px for typing check')
    const box = await evaluate(
      `(() => { const r = $('srcInput').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`
    )
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1
    })
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: box.x,
      y: box.y,
      button: 'left',
      clickCount: 1
    })
    for (const ch of 'First Light') {
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        text: ch,
        unmodifiedText: ch,
        key: ch
      })
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch })
    }
    await waitFor(
      `!$('tab-search').hidden && $('findLib').textContent.includes('First Light')`,
      'typing real keys into middle-width #srcInput filters the library'
    )
    for (let i = 0; i < 'First Light'.length; i++) {
      await send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8
      })
      await send('Input.dispatchKeyEvent', {
        type: 'keyUp',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8
      })
    }
    await waitFor(`$('srcInput').value === ''`, 'clearing #srcInput with Backspace')

    // 6. Work item B: P2P statistics v1 ("Connections, not locations") alongside existing Globe/Swarm/Flow views on #sharing
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1200,
      height: 980,
      deviceScaleFactor: 1,
      mobile: false
    })
    await evaluate(`$('netPill').click(); true`)
    await waitFor(
      `!$('tab-sharing').hidden && !!$('p2pStats') && !!document.querySelector('#netSection canvas.net-canvas')`,
      'P2P statistics v1 panel and Globe view rendered on #sharing'
    )

    const stats = await evaluate(`(() => {
      const panel = $('p2pStats')
      const section = $('netSection')
      const bands = [...panel.querySelectorAll('.p2p-band')].map(el => ({ route: el.dataset.route, text: el.textContent }))
      const views = [...section.querySelectorAll('.net-head .seg-btn')].map(el => el.textContent.trim())
      const sparkLines = panel.querySelectorAll('#p2pSpark path.line').length
      const meter = $('p2pMeter')
      return {
        text: section.textContent,
        canvases: section.querySelectorAll('canvas.net-canvas').length,
        hasNetCards: Boolean(section.querySelector('.net-cards')),
        views,
        bands,
        sparkLines,
        hasMeter: Boolean(meter && meter.querySelector('.give') && meter.querySelector('.take')),
        peersText: $('p2pPeersText')?.textContent || '',
        downRate: $('p2pDownRate')?.textContent || '',
        upRate: $('p2pUpRate')?.textContent || '',
        rxTotal: $('p2pRxTotal')?.textContent || '',
        txTotal: $('p2pTxTotal')?.textContent || ''
      }
    })()`)
    assert.equal(
      stats.canvases,
      1,
      'existing Globe canvas view remains rendered alongside P2P statistics v1'
    )
    assert.equal(
      stats.hasNetCards,
      true,
      'existing Network sparkline/reciprocity/route cards remain intact'
    )
    assert.deepEqual(
      stats.views,
      ['Globe', 'Swarm', 'Flow'],
      'Globe, Swarm, and Flow view switcher preserved'
    )
    assert.ok(
      stats.text.includes('Connections, not locations'),
      'panel shows Connections, not locations'
    )
    assert.ok(
      stats.peersText.includes('peer'),
      'panel shows connected peer count: ' + stats.peersText
    )
    assert.ok(
      stats.downRate.length > 0 && stats.upRate.length > 0,
      'panel shows receive and share rates'
    )
    assert.ok(
      stats.rxTotal.includes('total') && stats.txTotal.includes('total'),
      'panel shows receive and share byte totals'
    )
    assert.equal(stats.sparkLines, 2, 'speed line SVG renders both Receiving and Sharing series')
    assert.equal(stats.hasMeter, true, 'give-and-take meter renders send and receive segments')
    assert.deepEqual(
      stats.bands.map((b) => b.route),
      ['lan', 'public', 'private'],
      'route bands cover LAN, public, and private'
    )
    assert.ok(
      stats.bands[0].text.includes('Home network') &&
        stats.bands[1].text.includes('Internet') &&
        stats.bands[2].text.includes('Private route'),
      'route bands show plain names'
    )

    // Drive P2P statistics v1 through the real GET /v1/status endpoint (via extraStatus + refresh()), zero S.status writes
    await evaluate(
      `p2pHist.down.length = 0; p2pHist.up.length = 0; p2pHist.ts.length = 0; netHist.down.length = 0; netHist.up.length = 0; true`
    )
    const statusSamples = [
      {
        peers: 6,
        lanPeers: 2,
        downBps: 420_000,
        upBps: 180_000,
        rxBytes: 42_000_000,
        txBytes: 50_000_000
      },
      {
        peers: 6,
        lanPeers: 2,
        downBps: 1_250_000,
        upBps: 640_000,
        rxBytes: 96_000_000,
        txBytes: 112_000_000
      },
      {
        peers: 6,
        lanPeers: 2,
        downBps: 980_000,
        upBps: 920_000,
        rxBytes: 140_000_000,
        txBytes: 180_000_000
      },
      {
        peers: 6,
        lanPeers: 2,
        downBps: 1_840_000,
        upBps: 1_120_000,
        rxBytes: 184_000_000,
        txBytes: 248_000_000,
        cachedBytes: 512_000_000,
        cacheMaxBytes: 4_000_000_000,
        reciprocity: { ratio: 1.35 },
        routes: {
          lan: {
            peers: 2,
            downBps: 1_100_000,
            upBps: 720_000,
            rxBytes: 112_000_000,
            txBytes: 164_000_000
          },
          public: {
            peers: 3,
            downBps: 620_000,
            upBps: 340_000,
            rxBytes: 60_000_000,
            txBytes: 72_000_000
          },
          private: {
            peers: 1,
            downBps: 120_000,
            upBps: 60_000,
            rxBytes: 12_000_000,
            txBytes: 12_000_000
          }
        }
      }
    ]
    for (const s of statusSamples) {
      statusOverride = s
      await evaluate('refresh()')
    }
    const activeStats = await evaluate(`(() => {
      const lineDs = [...document.querySelectorAll('#p2pSpark path.line')].map(el => el.getAttribute('d') || '')
      return {
        peersText: $('p2pPeersText').textContent,
        pillPeers: $('netPillPeers').textContent,
        pillTitle: $('netPill').title,
        downRate: $('p2pDownRate').textContent,
        rxTotal: $('p2pRxTotal').textContent,
        upRate: $('p2pUpRate').textContent,
        txTotal: $('p2pTxTotal').textContent,
        peak: $('p2pPeak').textContent,
        span: $('p2pSpan').textContent,
        kept: $('p2pKept').textContent,
        ratio: $('p2pRatio').textContent,
        meterKey: $('p2pMeterKey').textContent,
        giveW: document.querySelector('#p2pMeter .give').style.width,
        takeW: document.querySelector('#p2pMeter .take').style.width,
        lineDs,
        bandPeers: [...document.querySelectorAll('#p2pStats .p2p-band-peers')].map(el => el.textContent),
        bandBars: [...document.querySelectorAll('#p2pStats .p2p-band-bar i')].map(el => parseFloat(el.style.width) || 0),
        bandRates: [...document.querySelectorAll('#p2pStats .p2p-band-rate')].map(el => el.textContent),
        bandBytes: [...document.querySelectorAll('#p2pStats .p2p-band-bytes')].map(el => el.textContent)
      }
    })()`)
    assert.equal(
      activeStats.peersText,
      '6 peers connected',
      'panel reflects live connected peer total from GET /v1/status'
    )
    assert.equal(
      activeStats.pillPeers,
      '6 peers',
      'top bar pill reflects live peer total from GET /v1/status'
    )
    assert.equal(
      activeStats.pillTitle,
      'Network and sharing',
      '#netPill keeps its original static title'
    )
    assert.equal(activeStats.downRate, '1.8 MB/s', 'Receiving rate matches status.downBps')
    assert.equal(activeStats.rxTotal, '184.0 MB total', 'Receiving total matches status.rxBytes')
    assert.equal(activeStats.upRate, '1.1 MB/s', 'Sharing rate matches status.upBps')
    assert.equal(activeStats.txTotal, '248.0 MB total', 'Sharing total matches status.txBytes')
    assert.equal(activeStats.peak, 'Peak 1.8 MB/s', 'Peak speed matches highest sample')
    assert.ok(
      activeStats.span === '4 samples' || /^Last \d+ s$/.test(activeStats.span),
      'Speed caption reflects real sample count/span: ' + activeStats.span
    )
    // Kept is the node's own files plus the scripted 512 MB of cache. That cache backs no title in this library, so
    // Kept names it apart from the titles it counts.
    const ownBytes = node.status().blobBytes
    assert.ok(ownBytes > 0, 'the node owns the ingested tracks and episodes')
    assert.equal(
      activeStats.kept,
      'Kept ' +
        ((ownBytes + 512_000_000) / 1e6).toFixed(1) +
        ' MB · cache 512.0 MB of 4.0 GB · 512.0 MB in no title',
      'Kept line: total, cache against its cap, bytes in no title'
    )
    assert.equal(activeStats.ratio, '1.35x', 'give-and-take ratio renders cleanly')
    assert.ok(
      activeStats.meterKey.includes('Shared 248.0 MB') &&
        activeStats.meterKey.includes('Received 184.0 MB'),
      'meter key renders Shared and Received totals'
    )
    assert.ok(
      parseFloat(activeStats.giveW) > 50 && parseFloat(activeStats.takeW) > 30,
      'give-and-take meter reflects send/receive balance: ' + JSON.stringify(activeStats)
    )
    assert.ok(
      activeStats.lineDs.every(
        (d) =>
          d.startsWith('M') &&
          new Set(
            d
              .split(/[ML]/)
              .filter(Boolean)
              .map((p) => p.split(' ')[1])
          ).size >= 3
      ),
      'both speed sparkline paths plot varying sample points: ' + JSON.stringify(activeStats.lineDs)
    )
    assert.deepEqual(
      activeStats.bandPeers,
      ['2 peers', '3 peers', '1 peer'],
      'route bands display per-band peer counts'
    )
    assert.ok(
      activeStats.bandBars[1] > activeStats.bandBars[0] &&
        activeStats.bandBars[0] > activeStats.bandBars[2] &&
        activeStats.bandBars[2] > 0,
      'route band bars reflect peer proportions: ' + JSON.stringify(activeStats.bandBars)
    )
    assert.ok(
      activeStats.bandRates[0].includes('1.1 MB/s') &&
        activeStats.bandBytes[0].includes('112.0 MB'),
      'route band renders per-band rate and byte totals'
    )

    // Hidden-tab pause guard & separate history caps (existing sparklines stay 40; P2P panel caps at 75)
    const spanAndCaps = await evaluate(`(() => {
      const now = Date.now()
      p2pHist.ts = [now - 3_600_000, now - 8000, now - 4000, now]
      const afterHiddenTab = p2pHistSpanLabel()
      p2pHist.ts = Array.from({ length: 46 }, (_, i) => now - (45 - i) * 4000)
      const contiguous3Min = p2pHistSpanLabel()
      for (let i = 0; i < 85; i++) recordNetSample({ downBps: 1000 * i, upBps: 500 * i })
      return { afterHiddenTab, contiguous3Min, oldCap: netHist.down.length, p2pCap: p2pHist.down.length }
    })()`)
    assert.equal(
      spanAndCaps.afterHiddenTab,
      '4 samples',
      'hidden-tab gap describes sample count instead of misleading Last 60 min'
    )
    assert.equal(
      spanAndCaps.contiguous3Min,
      'Last 3 min',
      'contiguous 4 s samples show measured elapsed span'
    )
    assert.equal(
      spanAndCaps.oldCap,
      40,
      'existing network sparkline history stays capped at 40 samples'
    )
    assert.equal(spanAndCaps.p2pCap, 75, 'P2P statistics panel history caps at 75 samples')
    statusOverride = null
    await saveShot('p2p-stats-v1.png')

    // 7. Work item C: Discover quiet craft unification — no competing input at rest, borderless topic rail,
    // collapsible Follow creator disclosure, optical-framed drop cards, and all tested sections intact.
    await send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value: 'dark' }]
    })
    await evaluate(`location.hash = '#discover'; true`)
    await waitFor(
      `!$('tab-discover').hidden && document.querySelectorAll('#discTopics .chip').length === 6 && document.querySelectorAll('#discArtists .chip').length === 1`,
      'Discover loaded with topics and artists'
    )

    const discRest = await evaluate(`(() => ({
      followWrapHidden: $('discFollowWrap').hidden,
      followInputVisible: $('discFollowInput').offsetParent !== null,
      followExpanded: $('discFollowToggle').getAttribute('aria-expanded'),
      topicCount: document.querySelectorAll('#discTopics .chip').length,
      hasMoviesBtn: $('extBrowseMovies').offsetParent !== null,
      hasSeriesBtn: $('extBrowseSeries').offsetParent !== null,
      shelvesText: $('discShelves').textContent.trim(),
      artists: [...document.querySelectorAll('#discArtists .chip')].map(el => el.textContent.trim())
    }))()`)
    assert.equal(
      discRest.followWrapHidden,
      true,
      'Follow creator form is tucked behind disclosure at rest'
    )
    assert.equal(
      discRest.followInputVisible,
      false,
      'Discover shows no competing resting text input'
    )
    assert.equal(
      discRest.followExpanded,
      'false',
      'Follow creator toggle reports aria-expanded=false at rest'
    )
    assert.equal(discRest.topicCount, 6, 'Discover renders 6 topic chips in borderless rail')
    assert.equal(discRest.hasMoviesBtn, true, 'Movies and shows keeps #extBrowseMovies visible')
    assert.equal(discRest.hasSeriesBtn, true, 'Movies and shows keeps #extBrowseSeries visible')
    assert.equal(
      discRest.shelvesText,
      'A Soulseek shelf you open from Search shows here.',
      'Shelves empty copy preserved'
    )
    assert.deepEqual(
      discRest.artists,
      ['Test Band'],
      'More from artists you have shows library artist'
    )
    await saveShot('discover-resting.png')

    // Search your sources focuses top-bar #srcInput
    await evaluate(`$('discAsk').click(); true`)
    const askFocused = await evaluate(`document.activeElement === $('srcInput')`)
    assert.equal(askFocused, true, 'Search your sources focuses the top-bar search input')

    // Follow creator disclosure opens, focuses #discFollowInput, and closes on Escape
    await waitFor(`!$('discFollowToggle').disabled`, 'Follow creator toggle enabled')
    await evaluate(`$('discFollowToggle').click(); true`)
    await waitFor(
      `!$('discFollowWrap').hidden && $('discFollowToggle').getAttribute('aria-expanded') === 'true' && document.activeElement === $('discFollowInput')`,
      'Follow creator disclosure opens and focuses input'
    )
    await evaluate(
      `$('discFollowInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); true`
    )
    await waitFor(
      `$('discFollowWrap').hidden && $('discFollowToggle').getAttribute('aria-expanded') === 'false'`,
      'Escape closes empty Follow creator disclosure'
    )

    // Browsing a topic renders borderless optical-framed .disc-card / .disc-thumb cards
    await evaluate(
      `document.querySelector('#discTopics .chip[data-fk="disc-topic-Music"]').click(); true`
    )
    await waitFor(
      `document.querySelectorAll('#discFeedGrid .disc-card').length === 1`,
      'topic browse rendered Discover card'
    )
    const discCardCheck = await evaluate(`(() => {
      const card = document.querySelector('#discFeedGrid .disc-card')
      const thumb = document.querySelector('#discFeedGrid .disc-thumb')
      return {
        cardBg: getComputedStyle(card).backgroundColor,
        cardBorder: getComputedStyle(card).borderTopWidth,
        thumbShadow: getComputedStyle(thumb).boxShadow
      }
    })()`)
    assert.equal(discCardCheck.cardBorder, '0px', 'Discover drop cards are borderless')
    assert.ok(
      discCardCheck.thumbShadow.includes('140, 145, 160'),
      'Discover drop thumbnail carries optical hairline frame: ' + JSON.stringify(discCardCheck)
    )
    await saveShot('discover-browse.png')

    // 8. Zero uncaught page errors or console errors
    assert.deepEqual(issues, [], 'zero uncaught page or console errors')
  } catch (err) {
    failure = err
  }
  // Each close runs even when an earlier one throws: a skipped close leaves a handle open, and the process then
  // hangs to the job timeout. Cleanup errors are not lost: they fail the test next to the body's own error.
  const cleanupErrors = []
  const cleanup = async (fn) => {
    try {
      await fn()
    } catch (err) {
      cleanupErrors.push(err)
    }
  }
  await cleanup(() => browser?.close())
  await cleanup(async () => {
    if (!apiSrv) return
    apiSrv.closeAllConnections()
    await new Promise((resolve) => apiSrv.close(resolve))
  })
  await cleanup(() => node?.close())
  await cleanup(() => testnet.destroy())
  await cleanup(() => {
    artStub.srv.closeAllConnections()
    return new Promise((resolve) => artStub.srv.close(resolve))
  })
  await cleanup(() => rmSync(storage, { recursive: true, force: true }))
  if (failure && cleanupErrors.length)
    throw new AggregateError([failure, ...cleanupErrors], failure.message)
  if (failure) throw failure
  if (cleanupErrors.length)
    throw new AggregateError(
      cleanupErrors,
      'cleanup failed: ' + cleanupErrors.map((e) => e.message).join('; ')
    )
})
