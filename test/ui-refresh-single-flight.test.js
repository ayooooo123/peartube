import test from 'node:test'
import assert from 'node:assert/strict'
import { page } from '../src/ui.js'

// The relay page reads its whole state (/v1/entries is the full library, about 1 MB on a big relay) on refresh().
// Overlapping refreshes and a full re-read every 4 s while nothing changes flood a slow link and hold back the first
// paint, so refresh() runs one pass at a time and the idle tick reads only /v1/status.
const script = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)]
  .map((m) => m[1])
  .find((s) => s.includes('function refresh ()') && s.includes('function openPlayer ('))

function block(name) {
  const m = new RegExp('\\n(async )?function ' + name + ' \\(').exec(script)
  if (!m) return ''
  return script.slice(m.index + 1, script.indexOf('\n}\n', m.index) + 2)
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

// The boot note and the body as the page holds them; `hidden` and classes are all paintBoot touches.
function bootDom() {
  const el = () => {
    const classes = new Set()
    return {
      hidden: false,
      textContent: '',
      onclick: null,
      classList: {
        contains: (c) => classes.has(c),
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c))
      }
    }
  }
  return { bootNote: el(), bootMsg: el(), bootRetry: el(), body: el(), offlineBar: el() }
}

function harness({ jobs = [], loaded = true, hold = '' } = {}) {
  const calls = []
  const pending = []
  const held = []
  // While set, every /v1/* request fails with it: an Error with `status` is an HTTP answer, one without is a
  // failed fetch.
  let failure = null
  const api = (path) => {
    calls.push(path)
    return new Promise((resolve, reject) => {
      const answer = () =>
        failure
          ? reject(failure)
          : resolve(
              path === '/v1/entries'
                ? { results: [{ id: 'a' }] }
                : path === '/v1/jobs'
                  ? { jobs }
                  : {}
            )
      ;(path === hold ? held : pending).push({ answer, reject })
    })
  }
  const flush = async () => {
    while (pending.length) {
      pending.splice(0).forEach((p) => p.answer())
      await tick()
    }
  }
  // Answers (or fails) the held path, then lets everything after it finish.
  const release = async (err) => {
    held.splice(0).forEach((p) => (err ? p.reject(err) : p.answer()))
    await tick()
    await flush()
  }
  const dom = bootDom()
  const S = { status: {}, entries: [], jobs, plugins: [], settings: null, loaded, offline: false }
  const src = [
    'let pressing = false, refreshQueued = false, needsToken = false, extCfg = null, extCfgLoaded = false',
    "const tab = 'home', videoQueue = [], document = { visibilityState: 'visible' }",
    'const playerBlocking = () => false, plugin = () => ({}), srcActive = () => false',
    'const noop = () => {}',
    'const updateVideoQueueControls = noop, recordNetSample = noop, renderNetPill = noop, renderPills = noop',
    'const noticeJobs = noop, restoreMusic = noop, pollMirrors = noop',
    "const render = () => { if (typeof paintOfflineBar === 'function') paintOfflineBar() }",
    'const refreshSettingsView = noop, paintExternalSettings = noop, $ = (id) => dom[id] || null',
    'document.body = dom.body',
    block('paintBoot'),
    /\nlet refreshing = null, refreshAgain = false\n/.test(script)
      ? 'let refreshing = null, refreshAgain = false'
      : '',
    'let refreshTimer = 0, refreshBegan = -Infinity, eventOwed = false',
    'let refreshCount = 0, idleTicks = 0, statusAsked = false',
    'const READ_SILENCE_MS = 120000',
    "const vaultCheck = noop, readVault = () => api('/v1/vault/status').catch(noop)",
    block('soon'),
    block('refresh'),
    block('refreshNow'),
    block('noteRelayFailure'),
    block('paintOfflineBar'),
    block('refreshTick'),
    "return { refresh, paintBoot, tick: typeof refreshTick === 'function' ? refreshTick : null }"
  ].join('\n')
  const fns = new Function('api', 'S', 'dom', src)(api, S, dom)
  const failWith = (err) => {
    failure = err
  }
  return { ...fns, calls, flush, release, failWith, dom, S }
}

const httpError = (status) => Object.assign(new Error('The relay answered ' + status), { status })

test('a refresh the relay answers with an error is not reported as unreachable; a failed fetch is', async () => {
  const h = harness()
  h.failWith(httpError(503))
  await Promise.all([h.refresh(), h.flush()])
  assert.equal(h.S.offline, false, 'the relay answered, so it is reachable')
  assert.equal(h.S.relayError && h.S.relayError.status, 503)

  h.failWith(new TypeError('Failed to fetch'))
  await Promise.all([h.refresh(), h.flush()])
  assert.equal(h.S.offline, true, 'a fetch that never got an answer means offline')
  assert.equal(h.S.relayError, null)
})

test('after the library loaded, a relay answering 5xx keeps a visible signal until a full read succeeds', async () => {
  const h = harness()
  h.failWith(httpError(503))
  // Idle: the tick reads /v1/status only, and its 503 raises the signal.
  assert.equal(typeof h.tick, 'function', 'the 4 s tick is a named function')
  h.tick()
  await h.flush()
  assert.equal(h.dom.offlineBar.hidden, false, 'the idle status read shows the error')
  assert.match(h.dom.offlineBar.textContent, /answered with an error: The relay answered 503/)
  // A full refresh that fails the same way keeps it, instead of clearing what the status read raised.
  await Promise.all([h.refresh(), h.flush()])
  assert.equal(h.dom.offlineBar.hidden, false, 'the failed full refresh keeps the signal')
  assert.equal(h.S.entries.length, 0, 'the page keeps the library it had')

  // The relay answers again: the next tick reads the whole state once and clears the signal.
  h.failWith(null)
  h.calls.length = 0
  h.tick()
  await h.flush()
  await h.flush()
  assert.ok(h.calls.includes('/v1/entries'), 'recovery re-reads the library')
  assert.equal(h.dom.offlineBar.hidden, true)
  assert.equal(h.S.relayError, null)
})

test('refresh() calls during a refresh coalesce into one more pass, not parallel request sets', async () => {
  const h = harness()
  const runs = [h.refresh(), h.refresh(), h.refresh()]
  await h.flush()
  await Promise.all(runs)
  const entries = h.calls.filter((p) => p === '/v1/entries').length
  assert.equal(entries, 2, 'the first pass plus one follow-up for the calls that came while it ran')
  // A later call starts afresh once nothing runs.
  h.calls.length = 0
  const late = h.refresh()
  await h.flush()
  await late
  assert.equal(h.calls.filter((p) => p === '/v1/entries').length, 1)
})

test('the idle tick reads only /v1/status; a running job keeps the whole state fresh', async () => {
  const idle = harness()
  assert.ok(idle.tick, 'the 4 s tick is a named function')
  idle.tick()
  await idle.flush()
  assert.deepEqual(idle.calls, ['/v1/status'])

  const busy = harness({ jobs: [{ status: 'running' }] })
  busy.tick()
  await new Promise((resolve) => setTimeout(resolve, 300))
  await busy.flush()
  assert.ok(busy.calls.includes('/v1/entries'), 'a running job re-reads the library each tick')
})

// On a slow link /v1/entries takes seconds. Until it lands, the space below the nav bar must read as loading, not
// as an empty black page, and a failure must say so with a way to try again.
test('the loading state shows before /v1/entries answers and gives way to the library', async () => {
  const boot = page.match(/<[a-z]+ class="boot" id="bootNote"[^>]*>/)
  assert.ok(boot, 'the page has the boot note')
  assert.doesNotMatch(
    boot[0],
    /\bhidden\b/,
    'the loading note shows from the first byte, before any script runs'
  )

  const h = harness({ loaded: false, hold: '/v1/entries' })
  h.paintBoot() // the page paints its boot state before the first refresh
  const run = h.refresh()
  await h.flush()
  assert.equal(h.dom.bootNote.hidden, false, 'still loading while /v1/entries is out')
  assert.equal(h.dom.bootMsg.textContent, 'Loading the library…')
  assert.equal(h.dom.body.classList.contains('loaded'), false, 'the rooms stay hidden in place')

  await h.release()
  await run
  assert.equal(h.dom.bootNote.hidden, true, 'the loading note gives way once the library lands')
  assert.equal(h.dom.body.classList.contains('loaded'), true)
  assert.equal(h.S.entries.length, 1)
})

test('a failed /v1/entries turns the loading state into an error with a retry that loads the library', async () => {
  const h = harness({ loaded: false, hold: '/v1/entries' })
  const run = h.refresh()
  await h.flush()
  await h.release(Object.assign(new Error('The relay answered 500'), { status: 500 }))
  await run
  assert.equal(h.dom.bootNote.hidden, false)
  assert.equal(h.dom.bootNote.classList.contains('err'), true)
  assert.match(h.dom.bootMsg.textContent, /did not load: The relay answered 500/)
  assert.equal(h.dom.bootRetry.hidden, false, 'the error offers a retry')

  const retry = script.match(/\$\('bootRetry'\)\.onclick = ([^\n]+)/)
  assert.ok(retry, 'the retry button is wired')
  const calls = h.calls.length
  new Function('S', 'paintBoot', 'refresh', 'return ' + retry[1])(h.S, h.paintBoot, h.refresh)()
  assert.equal(h.dom.bootRetry.hidden, true, 'the retry shows loading again at once')
  await h.flush()
  await h.release()
  assert.ok(h.calls.slice(calls).includes('/v1/entries'), 'the retry asks for the library again')
  assert.equal(h.dom.bootNote.hidden, true)
  assert.equal(h.dom.body.classList.contains('loaded'), true)
})
