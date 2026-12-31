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

// The page's own code on a clock of its own. Each request takes `took` ms.
function openPage({ took = 100, vault = null } = {}) {
  let now = 10_000
  // How far the computer's clock was moved.
  let moved = 0
  let id = 0
  const timers = new Map()
  const calls = []
  // slowList: the library comes in this many parts, 10 s apart. stopAfter: it goes silent after that many.
  const net = { hang: false, fail: false, took, holdVault: false, slowList: 0, stopAfter: Infinity }
  const at = (ms, run) => {
    timers.set(++id, { at: now + Math.max(0, Number(ms) || 0), run })
    return id
  }
  const fetch = (path, { signal } = {}) =>
    new Promise((resolve, reject) => {
      calls.push({ path, at: now })
      signal?.addEventListener('abort', () => reject(new Error('aborted')))
      if (net.hang || (net.holdVault && path === '/v1/vault/status')) return
      if (net.fail) return at(net.took, () => reject(new TypeError('Failed to fetch')))
      const data =
        path === '/v1/entries'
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
    line('const READ_SILENCE_MS'),
    line('const soon = ') || fn('soon'),
    fn('refresh'),
    fn('refreshNow'),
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
    // What an event, a return to the front and the 4 s tick do.
    script.slice(
      script.indexOf('\nevents.onmessage = '),
      script.indexOf('\nsetInterval(() => { if (tvsOpen()')
    ),
    'return { refresh, comeBack, block: (on) => { blocked = on }, event: () => events.onmessage({ data: \'{"event":"update"}\' }) }'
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
  return { ...own, S, net, pass, reads, moveClock, now: () => now }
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

  for (const what of ['hang', 'holdVault']) {
    const p = openPage({ vault: { configured: true, locked: false } })
    p.net[what] = true
    p.refresh()
    await p.pass(10_000)
    p.net[what] = false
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

test('behind the full-screen player, events do not make the page ask again and again', async () => {
  const p = openPage()
  p.block(true)
  p.event()
  await p.pass(30_000)
  assert.deepEqual(p.reads(), [])
})
