import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { REPO_ROOT as root, startBareRelay, writeE2eArtifact } from './helpers/relay.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'peartube-relay-shutdown-'))
const results = { startedAt: new Date().toISOString() }

after(() => {
  writeE2eArtifact('relay-shutdown-result.json', {
    ...results,
    finishedAt: new Date().toISOString()
  })
})

const probe = `
const emit = (event, more = {}) => console.log(JSON.stringify({ msg: 'probe', event, at: Date.now(), ...more }))
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const signalled = new Promise(resolve => process.once('SIGTERM', resolve))
`
const slowPlugin = (stopMs) =>
  probe +
  `
let hosts = 0
export default function ({ node }) {
  const host = ++hosts
  emit('host', { host })
  const close = node.close
  node.close = function (...args) {
    emit('node-close-entered', { host })
    const closing = close.apply(this, args)
    closing.then(() => emit('node-close-finished', { host }), () => emit('node-close-failed', { host }))
    return closing
  }
  process.on('exit', () => emit('exit', { host, storeClosed: node.store.closed }))
  return {
    name: 'probe-slow',
    async stop () {
      emit('stop-started', { plugin: 'slow', host })
      await signalled
      await sleep(${stopMs})
      emit('stop-finished', { plugin: 'slow', host })
    }
  }
}
`
const failPlugin =
  probe +
  `
export default () => ({
  name: 'probe-fail',
  stop () {
    emit('stop-started', { plugin: 'fail' })
    throw new Error('probe: this stop always fails')
  }
})
`
const signalPlugin =
  probe +
  `
export default () => {
  signalled.then(() => emit('signal-seen'))
  return { name: 'probe-signal' }
}
`
const holdPlugin = (release) =>
  probe +
  `
export default async function () {
  emit('factory-held')
  await ${release}
  emit('factory-returned')
  return { name: 'probe-hold', stop () { emit('stop-started', { plugin: 'hold' }) } }
}
`
const afterSignal = 'signalled.then(() => sleep(75))'
const whenReleased = "new Promise(resolve => process.once('SIGUSR2', resolve))"
const marksPlugin =
  probe +
  `
export default function ({ node }) {
  for (const [method, event] of [['put', 'put'], ['setCacheMaxBytes', 'change-began']]) {
    const real = node[method]
    node[method] = function (...args) {
      emit(event)
      return real.apply(this, args)
    }
  }
  return { name: 'probe-marks' }
}
`
const runMarker = (name) =>
  probe +
  `
export default () => ({ name: '${name}', run () { emit('run', { plugin: '${name}' }) } })
`
const markers = {
  '15-marks.mjs': marksPlugin,
  '40-backfill.mjs': runMarker('channel-backfill'),
  '41-rechunk.mjs': runMarker('blob-rechunk'),
  '42-media-check.mjs': runMarker('media-check')
}

const startRelay = (t, plugins, extraEnv = {}, script = join(root, 'bin/relay.js')) =>
  startBareRelay(t, { prefix: 'peartube-relay-shutdown-', plugins, extraEnv, script })

const probeEvent = (event, plugin) => (l) =>
  l.msg === 'probe' && l.event === event && (!plugin || l.plugin === plugin)
const namesOf = (run) => run.events.map((e) => (e.plugin ? `${e.event}:${e.plugin}` : e.event))
const traceOf = (run) =>
  `\n${namesOf(run).join(', ') || '(no probe events)'}\n${run.errors.slice(-5).join('\n')}`

function checkStop(run, plugins) {
  const { code, signal, events } = run
  const names = namesOf(run)
  const trace = traceOf(run)
  assert.deepEqual(
    events.filter((e) => e.event === 'host').map((e) => e.host),
    [1],
    'one plugin host: no replacement node was opened' + trace
  )
  for (const plugin of plugins) {
    assert.equal(
      names.filter((n) => n === `stop-started:${plugin}`).length,
      1,
      `the ${plugin} plugin's stop ran once` + trace
    )
  }
  const stopped = names.indexOf('stop-finished:slow')
  const entered = names.indexOf('node-close-entered')
  const finished = names.indexOf('node-close-finished')
  const exit = names.indexOf('exit')
  assert.ok(stopped !== -1, 'the slow stop finished' + trace)
  assert.ok(
    entered > stopped,
    'node.close() was called, and only after the slow stop had finished' + trace
  )
  assert.ok(finished > entered, 'node.close() finished' + trace)
  assert.ok(exit > finished, 'the process exited after node.close() had finished' + trace)
  assert.equal(events[exit].storeClosed, true, "the node's store was closed at exit" + trace)
  assert.equal(
    names.filter((n) => n === 'node-close-entered').length,
    1,
    'node.close() was called once' + trace
  )
  assert.deepEqual(
    { code, signal },
    { code: 0, signal: null },
    'the relay exited 0 by itself' + trace
  )
}

function importedFiles(storage) {
  let ledger
  try {
    ledger = readFileSync(join(storage, 'mirror-watch.json'), 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
  return Object.keys(JSON.parse(ledger))
}

function checkNothingStarted(run) {
  const trace = traceOf(run)
  assert.deepEqual(
    run.events.filter((e) => e.event === 'run').map((e) => e.plugin),
    [],
    'no plugin run started' + trace
  )
  assert.equal(
    run.events.filter((e) => e.event === 'put').length,
    0,
    'the folder import put no file' + trace
  )
  assert.deepEqual(importedFiles(run.storage), [], 'the folder import finished no file' + trace)
  assert.equal(
    run.ready,
    false,
    'a relay that is shutting down does not announce itself ready' + trace
  )
  assert.deepEqual(
    run.errors.filter((l) => l.includes('private guard failed to start')),
    [],
    'no warning about a guard that was never started' + trace
  )
}

function watchFolder(t, count) {
  const dir = tmp()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (let i = 0; i < count; i++) writeFileSync(join(dir, `Clip.${i}.mp4`), randomBytes(64 * 1024))
  return dir
}

const putSettings = (relay, body) =>
  fetch(relay.base + '/v1/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })

function change(relay, body) {
  const sent = { answered: false }
  Promise.allSettled([
    putSettings(relay, body).then(() => {
      sent.answered = true
    })
  ])
  return sent
}

async function saved(relay, key, value) {
  const end = Date.now() + 60_000
  const filePath = join(relay.storage, 'settings.json')
  for (;;) {
    let settings = {}
    if (existsSync(filePath)) {
      const raw = readFileSync(filePath, 'utf8')
      if (raw.trim().endsWith('}')) {
        try {
          settings = JSON.parse(raw)
        } catch (err) {
          settings = { _parseError: err.message }
        }
      }
    }
    if (settings[key] === value) return
    if (Date.now() > end) throw new Error(`Timed out: the relay saved ${key}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

async function signalDuringRestart(t, stopMs) {
  const relay = await startRelay(t, {
    '10-slow.mjs': slowPlugin(stopMs),
    '20-fail.mjs': failPlugin
  })
  await relay.seen('relay ready', (l) => l.msg === 'relay ready')
  Promise.allSettled([
    fetch(relay.base + '/v1/restart', {
      method: 'POST',
      headers: { 'content-type': 'application/json' }
    })
  ])
  await relay.seen('the restart reached the slow stop', probeEvent('stop-started', 'slow'))
  relay.signal()
  return relay.ended
}

test(
  "a shutdown signal during a restart waits for the restart's stop to close the node",
  { timeout: 120_000 },
  async (t) => {
    const result = (results.overlap = { pass: false })
    const run = await signalDuringRestart(t, 2150)
    Object.assign(result, { code: run.code, signal: run.signal, events: run.events })
    checkStop(run, ['slow', 'fail'])
    const stopped = run.events.find((e) => e.event === 'stop-finished')
    assert.ok(
      stopped.msAfterSignal >= 2000,
      `the stop outlasted the 2 s wait (${stopped.msAfterSignal} ms)`
    )
    result.pass = true
  }
)

test(
  'a restart opens no replacement node once shutdown has begun',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.noReplacement = { pass: false })
    const run = await signalDuringRestart(t, 300)
    Object.assign(result, { code: run.code, signal: run.signal, events: run.events })
    checkStop(run, ['slow', 'fail'])
    result.pass = true
  }
)

test('the markers appear on a relay that keeps running', { timeout: 120_000 }, async (t) => {
  const result = (results.markers = { pass: false })
  const relay = await startRelay(
    t,
    { '10-slow.mjs': slowPlugin(300), '20-fail.mjs': failPlugin, ...markers },
    { PEARTUBE_WATCH_DIR: watchFolder(t, 2) }
  )
  await relay.seen('relay ready', (l) => l.msg === 'relay ready')
  const res = await putSettings(relay, { cacheMaxGb: 1, rechunk: true, globalSearch: true })
  assert.equal(res.status, 200, 'the live change was applied')
  relay.signal()
  const run = await relay.ended
  const imported = importedFiles(run.storage)
  Object.assign(result, {
    code: run.code,
    signal: run.signal,
    events: run.events,
    imported: imported.length
  })
  checkStop(run, ['slow', 'fail'])
  const trace = traceOf(run)
  assert.deepEqual(
    run.events.filter((e) => e.event === 'run').map((e) => e.plugin),
    ['channel-backfill', 'blob-rechunk', 'media-check'],
    'the start ran the backfill, and the change started its two runs' + trace
  )
  assert.equal(
    run.events.filter((e) => e.event === 'put').length,
    2,
    'the folder import put both files' + trace
  )
  assert.equal(imported.length, 2, 'the folder import finished both files' + trace)
  assert.equal(
    run.events.filter((e) => e.event === 'change-began').length,
    1,
    'the change began' + trace
  )
  result.pass = true
})

test(
  'a shutdown signal during plugin loading stops every plugin before the node closes',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.loading = { pass: false })
    const relay = await startRelay(
      t,
      {
        '10-slow.mjs': slowPlugin(300),
        '20-fail.mjs': failPlugin,
        '30-hold.mjs': holdPlugin(afterSignal),
        ...markers
      },
      { PEARTUBE_WATCH_DIR: watchFolder(t, 8) }
    )
    await relay.seen('a plugin factory is held open', probeEvent('factory-held'))
    relay.signal()
    const run = await relay.ended
    Object.assign(result, {
      code: run.code,
      signal: run.signal,
      events: run.events,
      ready: run.ready
    })
    checkStop(run, ['slow', 'fail', 'hold'])
    checkNothingStarted(run)
    result.pass = true
  }
)

for (const [name, first, behind] of [
  ['rechunk', { cacheMaxGb: 1, rechunk: true }, { cacheMaxGb: 2 }],
  ['globalSearch', { cacheMaxGb: 1, globalSearch: true }, null]
]) {
  test(
    `a shutdown signal while a live ${name} change waits for the plugins starts no work`,
    { timeout: 120_000 },
    async (t) => {
      const result = (results[`change:${name}`] = { pass: false })
      const relay = await startRelay(
        t,
        {
          '10-slow.mjs': slowPlugin(300),
          '20-fail.mjs': failPlugin,
          '30-hold.mjs': holdPlugin(afterSignal),
          ...markers
        },
        { PEARTUBE_WATCH_DIR: watchFolder(t, 2) }
      )
      await relay.seen('a plugin factory is held open', probeEvent('factory-held'))
      const sent = change(relay, first)
      await relay.seen('the change began', probeEvent('change-began'))
      if (behind) {
        change(relay, behind)
        await saved(relay, 'cacheMaxGb', behind.cacheMaxGb)
      }
      assert.equal(sent.answered, false, 'the change waits for the plugins to load')
      relay.signal()
      const run = await relay.ended
      Object.assign(result, {
        code: run.code,
        signal: run.signal,
        events: run.events,
        ready: run.ready
      })
      checkStop(run, ['slow', 'fail', 'hold'])
      checkNothingStarted(run)
      assert.equal(
        run.events.filter((e) => e.event === 'change-began').length,
        1,
        'only the first change began' + traceOf(run)
      )
      result.pass = true
    }
  )
}

test(
  'a reopen asked for during plugin loading, then a shutdown signal, reports no guard failure',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.reopenWhileLoading = { pass: false })
    const relay = await startRelay(
      t,
      {
        '10-slow.mjs': slowPlugin(300),
        '20-fail.mjs': failPlugin,
        '30-hold.mjs': holdPlugin(whenReleased),
        ...markers
      },
      { PEARTUBE_WATCH_DIR: watchFolder(t, 2) }
    )
    await relay.seen('a plugin factory is held open', probeEvent('factory-held'))
    change(relay, { hiverelayReplicas: 4 })
    await saved(relay, 'hiverelayReplicas', 4)
    relay.release()
    await relay.seen('the reopen reached the slow stop', probeEvent('stop-started', 'slow'))
    relay.signal()
    const run = await relay.ended
    Object.assign(result, {
      code: run.code,
      signal: run.signal,
      events: run.events,
      ready: run.ready
    })
    checkStop(run, ['slow', 'fail', 'hold'])
    checkNothingStarted(run)
    result.pass = true
  }
)

const fakeGuard = `import process from 'node:process'
process.on('SIGTERM', () => process.exit(17))
setTimeout(() => process.exit(3), 60_000)
console.error(JSON.stringify({ msg: 'fake guard started', pid: process.pid }))
`

function fakeGuardTree(t) {
  const tree = tmp()
  t.after(() => rmSync(tree, { recursive: true, force: true }))
  for (const name of readdirSync(root)) {
    if (name.startsWith('.') || name === 'bin') continue
    symlinkSync(join(root, name), join(tree, name))
  }
  mkdirSync(join(tree, 'bin'))
  copyFileSync(join(root, 'bin/relay.js'), join(tree, 'bin/relay.js'))
  writeFileSync(join(tree, 'bin/private-relay.js'), fakeGuard)
  return tree
}

test(
  'a guard that started and then exits after the signal is reported',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.guardExitedAfterSignal = { pass: false })
    const relay = await startRelay(
      t,
      {
        '05-signal.mjs': signalPlugin,
        '10-slow.mjs': slowPlugin(300),
        '20-fail.mjs': failPlugin
      },
      { PEARTUBE_PRIVATE_GUARD: '1' },
      join(fakeGuardTree(t), 'bin/relay.js')
    )
    const { pid } = JSON.parse(
      await relay.seenError('the fake guard started', (l) => l.includes('fake guard started'))
    )
    relay.signal()
    await relay.seen('the signal reached the probe', probeEvent('signal-seen'))
    process.kill(pid, 'SIGTERM')
    const run = await relay.ended
    checkStop(run, ['slow', 'fail'])
    const reported = run.errors.filter((line) => line.includes('private guard failed to start'))
    assert.equal(reported.length, 1, 'a guard that started and then exited must be reported')
    assert.match(
      reported[0],
      /privateGuard: the guard exited \(17\)/,
      'the report must name the exit code'
    )
    assert.equal(
      run.ready,
      false,
      'a relay signalled before its guard was ready must not report ready'
    )
    Object.assign(result, { code: run.code, signal: run.signal, reported: reported[0] })
    result.pass = true
  }
)
