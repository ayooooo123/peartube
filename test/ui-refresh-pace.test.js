import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

// A busy relay sends many events a second. The page answers them with full refreshes, and each one reads the whole
// library. So events are paced; the vault's own check and the user's buttons are not.
const script = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  .map((m) => m[1])
  .find((s) => s.includes('function refresh ()') && s.includes('function openPlayer ('))

// A top-level function, `const x = …` line or `let …` line of the page, or '' when this version has none.
function piece(re) {
  const m = re.exec(script)
  if (!m) return ''
  const text = script.slice(m.index + 1)
  return /^(async )?function /.test(text)
    ? text.slice(0, text.indexOf('\n}\n') + 2)
    : text.slice(0, text.indexOf('\n'))
}
const fn = (name) => piece(new RegExp('\\n(async )?function ' + name + ' \\('))
const line = (start) => piece(new RegExp('\\n' + start))

const flushLines = [...script.matchAll(/^ *(if \(refreshQueued.*)$/gm)].map((m) => m[1])

// The page's own code on a clock of its own. Each request takes `took` ms.
function openPage({ took = 100, vault = null } = {}) {
  let now = 10_000
  // How far the computer's clock was moved.
  let moved = 0
  let id = 0
  const timers = new Map()
  const calls = []
  // slowList: the library comes in this many parts, 10 s apart. stopAfter: it goes silent after that many.
  // hold: requests of these paths wait for release(). answers: what a path says instead of the usual.
  const net = { hang: false, fail: false, took, slowList: 0, stopAfter: Infinity }
  net.hold = new Set()
  net.answers = {}
  const held = []
  const at = (ms, run) => {
    timers.set(++id, { at: now + Math.max(0, Number(ms) || 0), run })
    return id
  }
  const fetch = async (path, { signal } = {}) => {
    const answer = net.answers[path]
    if (net.hold.has(path)) {
      calls.push({ path, at: now })
      await new Promise((resolve, reject) => {
        const wait = { path, resolve }
        held.push(wait)
        signal?.addEventListener('abort', () => {
          held.splice(held.indexOf(wait), 1)
          reject(new Error('aborted'))
        })
      })
      return new Response(JSON.stringify(answer || {}), { status: answer?.error || 200 })
    }
    return new Promise((resolve, reject) => {
      calls.push({ path, at: now })
      signal?.addEventListener('abort', () => reject(new Error('aborted')))
      if (net.hang) return
      if (net.fail) return at(net.took, () => reject(new TypeError('Failed to fetch')))
      if (answer?.error)
        return at(net.took, () => resolve(new Response('{}', { status: answer.error })))
      const data = answer
        ? answer
        : path === '/v1/entries'
          ? { results: [{ id: 'a' }] }
          : path === '/v1/jobs'
            ? { jobs: [] }
            : path === '/v1/vault/status'
              ? { ...vault }
              : {}
      const bytes = new TextEncoder().encode(JSON.stringify(data) + ' '.repeat(200))
      const parts = (path === '/v1/entries' && net.slowList) || 1
      const { stopAfter } = net
      const body = new ReadableStream({
        start(c) {
          signal?.addEventListener('abort', () => c.error(new Error('aborted')))
          const send = (i) => {
            if (signal?.aborted || i >= stopAfter) return
            const size = Math.ceil(bytes.length / parts)
            const part = bytes.slice(i * size, (i + 1) * size)
            if (part.length) c.enqueue(part)
            if (i + 1 >= parts) return c.close()
            at(10_000, () => send(i + 1))
          }
          at(net.took, () => send(0))
        }
      })
      at(net.took, () => resolve(new Response(body, { status: 200 })))
    })
  }
  const waiting = (path) => held.filter((h) => h.path === path).length
  const release = (path) => {
    for (let i = held.length - 1; i >= 0; i--)
      if (held[i].path === path) held.splice(i, 1)[0].resolve()
  }
  const S = {
    status: {},
    entries: [],
    jobs: [],
    plugins: [],
    settings: {},
    identity: {},
    vault: vault && { ...vault },
    loaded: true,
    offline: false
  }
  const src = [
    'let pressing = false, refreshQueued = false, needsToken = false, extCfg = null, extCfgLoaded = false',
    "let token = '', emptyAsked = false",
    "const tab = 'home', videoQueue = [], discState = {}",
    'let eventsOpened = false',
    "let comeBack = null; const document = { visibilityState: 'visible', addEventListener: (_, run) => { comeBack = run } }",
    'let blocked = false',
    'const playerBlocking = () => blocked, plugin = () => ({}), srcActive = () => false, noop = () => {}',
    'const updateVideoQueueControls = noop, recordNetSample = noop, noticeJobs = noop, restoreMusic = noop',
    'const pollMirrors = noop, render = noop, refreshSettingsView = noop, paintExternalSettings = noop',
    "const renderDiscoverV2 = noop, DISC_UNKNOWN = ''",
    'const paintBoot = noop, discVaultTurned = noop, reloadDiscover = noop, askEmptyAgain = () => false',
    'const authHeaders = () => ({}), signInFirst = () => new Error("sign in"), $ = () => null',
    'const loadCast = noop, loadChromecast = noop, askGlobal = async () => {}, events = {}',
    fn('api'),
    fn('readJson'),
    line('let refreshing = null'),
    line('let refreshTimer = 0'),
    line('let refreshCount = 0'),
    line('const READ_SILENCE_MS'),
    line('const soon = ') || fn('soon'),
    fn('refresh'),
    fn('refreshNow'),
    fn('flushRefresh'),
    fn('noteRelayFailure'),
    line('let vaultAsked = 0'),
    line('let vaultNews = 0'),
    line('let vaultError = '),
    line('const vaultKnown = '),
    line('const vaultClear = '),
    line('const vaultLocked = '),
    fn('askVault'),
    line('const VAULT_PAUSE_MS'),
    line('let vaultRead = null'),
    fn('readVault'),
    fn('setVault'),
    fn('vaultCheck'),
    line('events.onopen = '),
    // What an event, a return to the front and the 4 s tick do.
    script.slice(
      script.indexOf('\nevents.onmessage = '),
      script.indexOf('\nsetInterval(() => { if (tvsOpen()')
    ),
    // The places that start the read which waited for a press or the player.
    `const flushes = [${flushLines.map((l) => `() => { ${l} }`)}]`,
    'return { refresh, flushes, comeBack, hide: () => { document.visibilityState = "hidden" }, connect: () => events.onopen?.(), block: (on) => { blocked = on }, event: () => events.onmessage({ data: \'{"event":"update"}\' }) }'
  ].join('\n')
  const setInterval = (run, ms) => {
    const again = () => {
      run()
      at(ms, again)
    }
    at(ms, again)
  }
  const own = new Function('fetch', 'S', 'setTimeout', 'clearTimeout', 'setInterval', 'Date', src)(
    fetch,
    S,
    (run, ms) => at(ms, run),
    (t) => timers.delete(t),
    setInterval,
    { now: () => now + moved }
  )
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  // Runs the page's clock forward, one timer at a time.
  const pass = async (ms) => {
    const end = now + ms
    for (;;) {
      await settle()
      let next = null
      for (const [key, t] of timers)
        if (t.at <= end && (!next || t.at < next.t.at)) next = { key, t }
      if (!next) break
      timers.delete(next.key)
      now = Math.max(now, next.t.at)
      next.t.run()
    }
    now = end
  }
  const reads = (path = '/v1/entries') => calls.filter((c) => c.path === path).map((c) => c.at)
  const moveClock = (ms) => (moved += ms)
  return { ...own, S, net, pass, reads, waiting, release, moveClock, now: () => now }
}

test('the first event after a quiet time refreshes the page 250 ms later', async () => {
  const p = openPage()
  await p.pass(20_000)
  const t = p.now()
  p.event()
  await p.pass(1000)
  assert.deepEqual(
    p.reads().map((at) => at - t),
    [250]
  )
})

test('a clock set back an hour does not hold a refresh for longer than 4 s', async () => {
  const p = openPage()
  p.refresh()
  await p.pass(1000)
  p.moveClock(-3_600_000)
  const t = p.now()
  p.event()
  await p.pass(5000)
  assert.equal(p.reads().find((at) => at > t) - t, 4000)
})

test('an event never starts a pending wait again', async () => {
  const p = openPage()
  const t = p.now()
  for (let i = 0; i < 10; i++) {
    p.event()
    await p.pass(50)
  }
  assert.deepEqual(
    p.reads().map((at) => at - t),
    [250],
    'ten events, 50 ms apart, do not push the refresh away'
  )
})

test('a refresh for an event begins at least 4 s after the last refresh began', async () => {
  const p = openPage()
  p.refresh()
  await p.pass(1000)
  p.event()
  await p.pass(10_000)
  const [first, second, ...more] = p.reads()
  assert.equal(second - first, 4000)
  assert.deepEqual(more, [])
})

test('steady events for 60 s: the page keeps refreshing, once every 4 s', async () => {
  for (const every of [50, 200, 333, 1000]) {
    const p = openPage()
    for (let t = 0; t < 60_000; t += every) {
      p.event()
      await p.pass(every)
    }
    const at = p.reads()
    assert.ok(at.length >= 12 && at.length <= 16, `an event every ${every} ms: ${at.length} reads`)
    for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= 4000)
  }
})

test('events during a refresh get exactly one more refresh after it', async () => {
  for (const took of [1000, 9000]) {
    const p = openPage({ took })
    p.refresh()
    for (let i = 1; i <= 9; i++) {
      await p.pass(took / 10)
      p.event()
    }
    await p.pass(60_000)
    const [first, second, ...more] = p.reads()
    assert.ok(second >= first + took, 'never two at once')
    assert.deepEqual(more, [], `a refresh of ${took} ms gets one more, not ${more.length + 1}`)
  }
})

test('a button does not wait for the pace', async () => {
  const p = openPage()
  p.refresh()
  await p.pass(1000)
  p.event()
  await p.pass(500)
  const t = p.now()
  p.refresh()
  await p.pass(10_000)
  assert.equal(p.reads()[1], t, 'the refresh of the button begins at once')
  assert.equal(p.reads().length, 2, 'it also answers the event that was waiting')
})

test('the vault check does not wait for the pace', async () => {
  const p = openPage({ vault: { configured: true, locked: false } })
  p.refresh()
  await p.pass(2000)
  const t = p.now()
  p.event()
  await p.pass(1000)
  assert.deepEqual(
    p.reads('/v1/vault/status').filter((at) => at >= t),
    [t],
    'the event asks for the vault at once'
  )
  assert.equal(p.reads().length, 1, 'the library still waits')
})

test('a page that comes back to the front checks the vault at once and refreshes at the pace', async () => {
  const p = openPage({ vault: { configured: true, locked: false } })
  const began = p.now()
  p.refresh()
  assert.deepEqual(p.reads('/v1/vault/status'), [began], 'a refresh reads the vault too')
  await p.pass(1500)
  const t = p.now()
  p.comeBack()
  await p.pass(3000)
  assert.equal(p.reads('/v1/vault/status')[1], t)
  assert.deepEqual(p.reads(), [began, began + 4000])
})

test('a refresh that fails or hangs does not block the next one for good', async () => {
  const failed = openPage()
  failed.net.fail = true
  failed.refresh()
  await failed.pass(1000)
  assert.equal(failed.S.offline, true)
  failed.net.fail = false
  failed.event()
  await failed.pass(5000)
  assert.equal(failed.S.offline, false)

  for (const what of ['every read', 'the vault read']) {
    const p = openPage({ vault: { configured: true, locked: false } })
    if (what === 'every read') p.net.hang = true
    else p.net.hold.add('/v1/vault/status')
    p.refresh()
    await p.pass(10_000)
    p.net.hang = false
    p.net.hold.clear()
    p.S.entries = []
    p.event()
    await p.pass(150_000)
    assert.equal(p.S.offline, false, what)
    assert.equal(p.S.entries.length, 1, `${what}: the library is read again`)
  }
})

test('a slow library that keeps coming for 3 minutes still loads', async () => {
  const p = openPage()
  p.net.slowList = 20
  p.refresh()
  await p.pass(180_000)
  assert.equal(p.S.entries.length, 0, 'still on its way')
  await p.pass(20_000)
  assert.equal(p.S.entries.length, 1)
  assert.equal(p.S.offline, false)
  assert.equal(p.reads().length, 1, 'one read, not cut and started again')
})

test('a library that goes silent half way ends after 2 minutes: the rows stay and the next refresh runs', async () => {
  const p = openPage()
  p.S.entries = [{ id: 'old' }]
  p.net.slowList = 18
  p.net.stopAfter = 3
  p.refresh()
  await p.pass(130_000)
  assert.equal(p.S.offline, false, '110 s after the last byte the read goes on')
  await p.pass(12_000)
  assert.equal(p.S.offline, true, 'silent for 2 minutes: ended')
  assert.deepEqual(p.S.entries, [{ id: 'old' }])
  p.net.slowList = 0
  p.event()
  await p.pass(5000)
  assert.equal(p.S.offline, false)
  assert.deepEqual(p.S.entries, [{ id: 'a' }])
})

const LOCKED = { configured: true, locked: true }

test('a vault set up and locked elsewhere is seen without any event', async () => {
  const p = openPage({ vault: { configured: false, locked: false } })
  await p.pass(1000)
  p.net.answers['/v1/vault/status'] = LOCKED
  await p.pass(8000)
  assert.equal(p.S.vault.locked, true)
})

test('a lock elsewhere is seen without any event while a job runs and the library read is stuck', async () => {
  const p = openPage({ vault: { configured: true, locked: false } })
  p.S.jobs = [{ status: 'running' }]
  p.net.hold.add('/v1/entries')
  p.refresh()
  await p.pass(3000)
  p.net.answers['/v1/vault/status'] = LOCKED
  await p.pass(8000)
  assert.equal(p.S.vault.locked, true)
})

test('a lock elsewhere is seen in a hidden tab while a job runs and the library read is stuck', async () => {
  const p = openPage({ vault: { configured: true, locked: false } })
  p.hide()
  p.S.jobs = [{ status: 'running' }]
  p.net.hold.add('/v1/entries')
  await p.pass(9000)
  p.net.answers['/v1/vault/status'] = LOCKED
  await p.pass(8000)
  assert.equal(p.S.vault.locked, true)
})

test('an idle status answer from before a full read does not undo it', async () => {
  const p = openPage()
  p.net.answers['/v1/status'] = { from: 'old' }
  p.net.hold.add('/v1/status')
  await p.pass(4500)
  assert.equal(p.reads('/v1/status').length, 1, 'the idle read is out')
  p.net.hold.clear()
  p.net.answers['/v1/status'] = { from: 'new' }
  p.refresh()
  await p.pass(1000)
  p.release('/v1/status')
  await p.pass(100)
  assert.equal(p.S.status.from, 'new')
})

test('the early status of a first load that failed does not undo a later read', async () => {
  const p = openPage()
  p.S.loaded = false
  p.net.answers['/v1/status'] = { from: 'old' }
  p.net.hold.add('/v1/status')
  p.net.answers['/v1/entries'] = { error: 503 }
  p.refresh()
  await p.pass(1000)
  p.net.hold.clear()
  p.net.answers = { '/v1/status': { from: 'new' } }
  p.refresh()
  await p.pass(1000)
  p.release('/v1/status')
  await p.pass(100)
  assert.equal(p.S.status.from, 'new')
})

test('the header has the status of the first load before the library is here', async () => {
  const p = openPage()
  p.S.loaded = false
  p.net.answers['/v1/status'] = { peers: 3 }
  p.net.hold.add('/v1/entries')
  p.refresh()
  await p.pass(1000)
  assert.equal(p.S.status.peers, 3)
})

test('a slow idle status read is not asked a second time beside it', async () => {
  const p = openPage()
  p.net.hold.add('/v1/status')
  await p.pass(30_000)
  assert.equal(p.reads('/v1/status').length, 1)
})

test('a button ends after its own pass, also while a job runs on a slow relay', async () => {
  const p = openPage({ took: 9000 })
  p.S.jobs = [{ status: 'running' }]
  p.net.answers['/v1/jobs'] = { jobs: p.S.jobs }
  const t = p.now()
  let ended = 0
  p.refresh().then(() => (ended = p.now()))
  await p.pass(40_000)
  assert.equal(ended - t, 9000)
})

test('an idle page reads everything once a minute, for news that came through no event', async () => {
  const p = openPage()
  p.refresh()
  await p.pass(1000)
  await p.pass(184_000)
  const [first, ...later] = p.reads()
  assert.equal(later.length, 3)
  for (const [i, at] of later.entries())
    assert.ok(Math.abs(at - first - 60_000 * (i + 1)) <= 1000, `${at - first} ms`)
})

test('a stream that connects again asks for what it missed; the first connection asks nothing', async () => {
  const p = openPage()
  p.connect()
  await p.pass(1000)
  assert.deepEqual(p.reads(), [])
  p.connect()
  await p.pass(1000)
  assert.equal(p.reads().length, 1)
})

test('a job that copies keeps the whole state fresh', async () => {
  const p = openPage()
  p.S.jobs = [{ status: 'copying' }]
  await p.pass(5000)
  assert.equal(p.reads().length, 1)
})

test('behind the full-screen player the tick asks only for the vault', async () => {
  const p = openPage({ vault: { configured: true, locked: false } })
  p.block(true)
  await p.pass(9000)
  assert.equal(p.reads('/v1/status').length, 0)
  assert.equal(p.reads('/v1/vault/status').length, 2)
})

test('a player that closes just before a waiting refresh starts one full read, not two', async () => {
  assert.equal(flushLines.length, 3, 'a press ends, the player shrinks, the player closes')
  for (const i of flushLines.keys()) {
    const p = openPage()
    p.block(true)
    p.event()
    await p.pass(1000)
    p.event()
    await p.pass(230)
    p.block(false)
    p.flushes[i]()
    await p.pass(3000)
    assert.equal(p.reads().length, 1, flushLines[i])
  }
})

test('a failed read ends the library download beside it: trying again has one, and only its answer counts', async () => {
  const p = openPage()
  p.net.hold.add('/v1/entries')
  p.net.answers['/v1/entries'] = { results: [{ id: 'old' }] }
  p.net.answers['/v1/status'] = { error: 503 }
  p.refresh()
  await p.pass(1000)
  assert.equal(p.S.relayError?.status, 503, 'the error is that of the read that failed')
  assert.equal(p.S.offline, false)
  assert.equal(p.waiting('/v1/entries'), 0, 'the download has ended')
  p.net.answers = { '/v1/entries': { results: [{ id: 'new' }] } }
  p.refresh()
  await p.pass(1000)
  assert.equal(p.waiting('/v1/entries'), 1)
  assert.equal(p.S.relayError.status, 503, 'nothing changes before the next answer')
  p.release('/v1/entries')
  await p.pass(100)
  assert.deepEqual(p.S.entries, [{ id: 'new' }])
  assert.equal(p.S.relayError, null)
  assert.equal(p.S.offline, false)
})

test('a failed read does not end the vault read beside it', async () => {
  const p = openPage({ vault: { configured: true, locked: false } })
  p.net.hold.add('/v1/vault/status')
  p.net.answers = { '/v1/vault/status': LOCKED, '/v1/status': { error: 503 } }
  p.refresh()
  await p.pass(1000)
  assert.equal(p.S.relayError?.status, 503)
  p.release('/v1/vault/status')
  await p.pass(100)
  assert.equal(p.S.vault.locked, true)
})

test('opening settings shows a pairing that is already under way', async () => {
  const S = { vault: {} }
  const load = new Function(
    'S',
    'api',
    'let settingsLoaded, needsToken = false, tab = ""; const render = () => {}, loadExternalConfig = render, readVault = render\n' +
      fn('loadSettings') +
      '\nreturn loadSettings'
  )(S, async (path) => ({ path }))
  await load()
  assert.equal(S.pair?.path, '/v1/pair/status')
})

test('behind the full-screen player, events do not make the page ask again and again', async () => {
  const p = openPage()
  p.block(true)
  p.event()
  await p.pass(30_000)
  assert.deepEqual(p.reads(), [])
})
