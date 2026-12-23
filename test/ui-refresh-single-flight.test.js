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

function harness({ jobs = [], loaded = true } = {}) {
  const calls = []
  const pending = []
  const api = (path) => {
    calls.push(path)
    return new Promise((resolve) => {
      pending.push(() =>
        resolve(path === '/v1/entries' ? { results: [] } : path === '/v1/jobs' ? { jobs } : {})
      )
    })
  }
  const flush = async () => {
    while (pending.length) {
      pending.splice(0).forEach((done) => done())
      await tick()
    }
  }
  const S = { status: {}, entries: [], jobs, plugins: [], settings: null, loaded, offline: false }
  const src = [
    'let pressing = false, refreshQueued = false, needsToken = false, extCfg = null, extCfgLoaded = false',
    "const tab = 'home', videoQueue = [], document = { visibilityState: 'visible' }",
    'const playerBlocking = () => false, plugin = () => ({}), srcActive = () => false',
    'const noop = () => {}',
    'const updateVideoQueueControls = noop, recordNetSample = noop, renderNetPill = noop, renderPills = noop',
    'const noticeJobs = noop, restoreMusic = noop, paintBoot = noop, render = noop, pollMirrors = noop',
    'const refreshSettingsView = noop, paintExternalSettings = noop, $ = () => null',
    /\nlet refreshing = null, refreshAgain = false\n/.test(script)
      ? 'let refreshing = null, refreshAgain = false'
      : '',
    block('refresh'),
    block('refreshNow'),
    block('pollStatus'),
    block('refreshTick'),
    "return { refresh, tick: typeof refreshTick === 'function' ? refreshTick : null }"
  ].join('\n')
  const fns = new Function('api', 'S', src)(api, S)
  return { ...fns, calls, flush }
}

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
  await busy.flush()
  assert.ok(busy.calls.includes('/v1/entries'), 'a running job re-reads the library each tick')
})
