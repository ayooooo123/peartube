import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { startBareRelay, writeE2eArtifact } from './helpers/relay.mjs'

const results = { startedAt: new Date().toISOString() }

after(() => {
  writeE2eArtifact('relay-close-failure-result.json', {
    ...results,
    finishedAt: new Date().toISOString()
  })
})

const reason = 'probe: the channel did not close'
const unreadableReason = 'the reason could not be read'
const closeFailurePlugin = ({ holdMs = null, unreadable = false, sync = false }) => `
const emit = (event, more = {}) => console.log(JSON.stringify({ msg: 'probe', event, at: Date.now(), ...more }))
const signalled = new Promise(resolve => process.once('SIGTERM', resolve))
let hosts = 0
export default function ({ node }) {
  const host = ++hosts
  emit('host', { host })
  const fail = () => {
    emit('close-failed', { host })
    throw ${unreadable ? "new Proxy({}, { get () { throw new Error('probe: this value cannot be read') } })" : `new Error('${reason}')`}
  }
  ${sync ? 'node.close = fail' : 'node.channel.close = async () => fail()'}
  process.on('exit', () => emit('exit', { host, storeClosed: node.store.closed }))
  return {
    name: 'probe-close-failure',
    async stop () {
      emit('stop-started', { host })
      ${holdMs === null ? '' : `await signalled\n      await new Promise(resolve => setTimeout(resolve, ${holdMs}))`}
      emit('stop-finished', { host })
    }
  }
}
`

const startRelay = (t, probe = {}) =>
  startBareRelay(t, {
    prefix: 'peartube-relay-close-failure-',
    plugins: { 'probe.mjs': closeFailurePlugin(probe) },
    waitReady: true
  })

const namesOf = (run) => run.events.map((e) => e.event)
const traceOf = (run) =>
  `\n${namesOf(run).join(', ') || '(no probe events)'}\n${run.errors.slice(-5).join('\n')}`
const json = { 'content-type': 'application/json' }

function checkUncleanExit(run, expected = reason) {
  const { code, signal, events, errors } = run
  const trace = traceOf(run)
  assert.deepEqual(
    events.filter((e) => e.event === 'host').map((e) => e.host),
    [1],
    'one plugin host: no second node was opened' + trace
  )
  assert.equal(
    events.filter((e) => e.event === 'close-failed').length,
    1,
    'the node was asked to close once, and that close failed' + trace
  )
  const exit = events.find((e) => e.event === 'exit')
  assert.ok(exit, 'the relay exited by itself' + trace)
  assert.equal(
    exit.storeClosed,
    false,
    'the store was still open at exit, which is why an exit 0 would be wrong' + trace
  )
  assert.equal(
    errors.filter((l) => l.includes('relay did not stop cleanly') && l.includes(expected)).length,
    1,
    'the relay printed the failure once' + trace
  )
  assert.deepEqual(
    { code, signal },
    { code: 1, signal: null },
    'the relay exited 1 by itself' + trace
  )
}

async function refusedRestarts(relay, result, expected = reason) {
  for (const attempt of ['first', 'second']) {
    const res = await fetch(relay.base + '/v1/restart', { method: 'POST', headers: json })
    const reply = { status: res.status, body: await res.json() }
    result.replies.push(reply)
    assert.equal(reply.status, 500, `the ${attempt} restart failed: ${JSON.stringify(reply)}`)
    assert.ok(
      String(reply.body.error).includes('The node did not close: ' + expected),
      `the ${attempt} restart's reply names the failure: ${JSON.stringify(reply)}`
    )
    assert.deepEqual(
      relay.names().filter((n) => n === 'host'),
      ['host'],
      `no second node after the ${attempt} restart`
    )
  }
}

test(
  'a node that fails to close at shutdown is not a clean exit',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.shutdown = { pass: false })
    const relay = await startRelay(t)
    relay.signal()
    const run = await relay.ended
    Object.assign(result, run)
    checkUncleanExit(run)
    result.pass = true
  }
)

test(
  'a restart whose node fails to close reports it, opens no other node, and the exit is not clean',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.restart = { pass: false, replies: [] })
    const relay = await startRelay(t)
    await refusedRestarts(relay, result)
    const status = await fetch(relay.base + '/v1/status')
    assert.equal(status.status, 200, 'the API stays up without a node')
    relay.signal()
    const run = await relay.ended
    Object.assign(result, run)
    checkUncleanExit(run)
    result.pass = true
  }
)

test(
  'a settings change that reopens a node that fails to close carries the failure as its warning',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.settings = { pass: false })
    const relay = await startRelay(t)
    const res = await fetch(relay.base + '/v1/settings', {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ hiverelayReplicas: 4 })
    })
    const reply = await res.json()
    result.reply = { status: res.status, changed: reply.changed, warning: reply.warning }
    assert.equal(res.status, 200, 'the change was saved')
    assert.ok(
      String(reply.warning).includes(reason),
      `the reply's warning names the failure: ${JSON.stringify(result.reply)}`
    )
    relay.signal()
    const run = await relay.ended
    Object.assign(result, run)
    checkUncleanExit(run)
    result.pass = true
  }
)

test(
  'a shutdown signal during a restart whose node then fails to close is not a clean exit',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.signalDuringRestart = { pass: false })
    const relay = await startRelay(t, { holdMs: 300 })
    Promise.allSettled([fetch(relay.base + '/v1/restart', { method: 'POST', headers: json })])
    await relay.seen(
      'the restart reached the plugin stop',
      (l) => l.msg === 'probe' && l.event === 'stop-started'
    )
    relay.signal()
    const run = await relay.ended
    Object.assign(result, run)
    checkUncleanExit(run)
    const closed = run.events.find((e) => e.event === 'close-failed')
    assert.ok(
      closed.msAfterSignal > 0,
      `the node was closed after the signal (${closed.msAfterSignal} ms)` + traceOf(run)
    )
    result.pass = true
  }
)

test(
  'a node-close failure whose reason cannot be read is kept all the same',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.unreadable = { pass: false, replies: [] })
    const relay = await startRelay(t, { unreadable: true })
    await refusedRestarts(relay, result, unreadableReason)
    relay.signal()
    const run = await relay.ended
    Object.assign(result, run)
    checkUncleanExit(run, unreadableReason)
    result.pass = true
  }
)

test(
  'a node whose close() throws before it returns a promise is kept as a failure too',
  { timeout: 120_000 },
  async (t) => {
    const result = (results.sync = { pass: false, replies: [] })
    const relay = await startRelay(t, { sync: true })
    await refusedRestarts(relay, result)
    relay.signal()
    const run = await relay.ended
    Object.assign(result, run)
    checkUncleanExit(run)
    result.pass = true
  }
)
