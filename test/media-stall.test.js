import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import b4a from 'b4a'
import { CAST } from '../spec/protocols.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

async function loadStallGuard() {
  const modPath = join(ROOT, 'src/media-stall.js')
  assert.ok(existsSync(modPath), 'expected src/media-stall.js to exist')
  return (await import(pathToFileURL(modPath).href)).createStallGuard
}

// A peer of a Hypercore as the guard sees it: requests in flight, a connection with byte counters, and its channels.
function fakePeer(keyByte, { inflight = 1, cast = false, dataProcessing = 0 } = {}) {
  const peer = {
    inflight,
    dataProcessing,
    remotePublicKey: b4a.alloc(32, keyByte),
    stream: {
      rawBytesRead: 0,
      rawStream: { bytesReceived: 0 },
      destroyed: false,
      destroy() {
        this.destroyed = true
      }
    },
    protomux: { opened: ({ protocol }) => cast && protocol === CAST.protocol }
  }
  return peer
}

function harness(t, createStallGuard, stallMs) {
  let clock = 0
  const guard = createStallGuard({ stallMs, now: () => clock })
  const core = Object.assign(new EventEmitter(), { peers: [] })
  const logs = []
  const original = console.error
  console.error = (line) => logs.push(String(line))
  t.after(() => (console.error = original))
  const w = guard.watch(core, { hex: 'ab'.repeat(32), position: () => 0 })
  t.after(() => w.stop())
  // Moves the clock in `step` ms steps, as the timer would check, calling each(t) first.
  const runTo = (to, each = () => {}, step = 100) => {
    while (clock < to) {
      clock += step
      each(clock)
      w.check()
    }
  }
  return { core, logs, runTo, watch: w, block: (from) => core.emit('download', 0, 1024, from) }
}

test('the wait grows with the gap between blocks, so a slow read that still moves is not reset', async (t) => {
  const createStallGuard = await loadStallGuard()
  const { core, runTo, block } = harness(t, createStallGuard, 1000)
  const peer = fakePeer(1)
  core.peers.push(peer)
  // Packets flow and a block completes every 2 s, so the wait becomes 3 x 2 s = 6 s. Then the connection goes silent.
  for (let at = 2000; at <= 6000; at += 2000) {
    runTo(at, () => (peer.stream.rawStream.bytesReceived += 1400))
    block(peer)
  }
  runTo(6000 + 5000)
  assert.equal(
    peer.stream.destroyed,
    false,
    'no reset after 5 s of silence when blocks came every 2 s'
  )
  runTo(6000 + 6100)
  assert.equal(peer.stream.destroyed, true, 'a reset once the silence passes 3 gaps')
})

test('a peer idle without requests gets the full wait once a new request goes out', async (t) => {
  const createStallGuard = await loadStallGuard()
  const { core, runTo } = harness(t, createStallGuard, 1000)
  const peer = fakePeer(1, { inflight: 0 })
  core.peers.push(peer)
  // The player holds back for 5.5 s, then asks again: the silence before the request does not count against it.
  runTo(5500)
  peer.inflight = 1
  runTo(6900)
  assert.equal(
    peer.stream.destroyed,
    false,
    'no reset 1.4 s into a 1 s wait that started with the request'
  )
  runTo(7000)
  assert.equal(
    peer.stream.destroyed,
    true,
    'a reset once the request has gone unanswered for the wait'
  )
})

test('a request sent between two checks gets the full wait from the first check that sees it', async (t) => {
  const createStallGuard = await loadStallGuard()
  const { core, runTo } = harness(t, createStallGuard, 6000)
  const peer = fakePeer(1, { inflight: 0 })
  core.peers.push(peer)
  // The timer checks every stallMs / 4 = 1.5 s. The peer is idle at the 6 s check and gets a request before the 7.5 s
  // check, for example at 7.4 s.
  runTo(6000, () => {}, 1500)
  peer.inflight = 1
  runTo(12_000, () => {}, 1500)
  assert.equal(
    peer.stream.destroyed,
    false,
    'no reset 4.5 s after the first check that saw the request'
  )
  runTo(18_000, () => {}, 1500)
  assert.equal(
    peer.stream.destroyed,
    true,
    'a reset once the request has gone unanswered for the wait'
  )
})

test('a paused cast logs no stall and leaves the wait for the next real stall unchanged', async (t) => {
  const createStallGuard = await loadStallGuard()
  const { core, logs, runTo, watch, block } = harness(t, createStallGuard, 1000)
  const peer = fakePeer(1, { inflight: 0 })
  core.peers.push(peer)
  // Blocks every 200 ms, then the player holds the read back for 30 s. One prefetched block lands meanwhile.
  for (let at = 200; at <= 1000; at += 200) {
    runTo(at)
    block(peer)
  }
  watch.pause?.()
  runTo(15_000)
  block(peer)
  runTo(31_000)
  assert.deepEqual(logs, [], 'a read the player holds back is no stall')
  // Playback resumes, one block arrives, then the connection wedges with a request in flight.
  watch.resume?.()
  runTo(31_200)
  block(peer)
  peer.inflight = 1
  runTo(33_500)
  assert.equal(
    peer.stream.destroyed,
    true,
    'the wedge is reset after about the 1 s wait, not 3 x the 30 s pause'
  )
})

test('a connection that receives packets is kept although no block completes', async (t) => {
  const createStallGuard = await loadStallGuard()
  const { core, runTo } = harness(t, createStallGuard, 1000)
  const peer = fakePeer(1)
  core.peers.push(peer)
  // Packets of one large block arrive; the frame, and so rawBytesRead, completes only at the end.
  runTo(5000, () => (peer.stream.rawStream.bytesReceived += 1400))
  assert.equal(peer.stream.destroyed, false)
})

test('a connection that carries cast control or has no requests is kept; a wedged one is reset', async (t) => {
  const createStallGuard = await loadStallGuard()
  const { core, logs, runTo } = harness(t, createStallGuard, 1000)
  const cast = fakePeer(1, { cast: true })
  const idle = fakePeer(2, { inflight: 0 })
  const wedged = fakePeer(3)
  // Its data arrived, so Hypercore counts no request, but the read waits while that data is verified and stored.
  const processing = fakePeer(4, { inflight: 0, dataProcessing: 2 })
  core.peers.push(cast, idle, wedged, processing)
  // The first report (1 s) finds the peers quiet for less than the wait; the next one (2 s) acts.
  runTo(2100)
  assert.equal(cast.stream.destroyed, false, 'closing the cast control link would end the cast')
  assert.equal(idle.stream.destroyed, false)
  assert.equal(wedged.stream.destroyed, true)
  assert.match(logs.at(-1), /peer 01010101 .*kept: carries cast control/)
  assert.match(logs.at(-1), /peer 03030303 .*reset 1\/4/)
  assert.equal(processing.stream.destroyed, false)
  assert.match(logs.at(-1), /peer 02020202 inflight=0 processing=0 .*kept: no requests/)
  assert.match(
    logs.at(-1),
    /peer 04040404 inflight=0 processing=2 .*kept: its data is being processed/
  )
  assert.doesNotMatch(logs.join('\n'), /\d+\.\d+\.\d+\.\d+/, 'no peer address in the log')
})

test('a peer is reset at most 4 times, each wait twice the one before', async (t) => {
  const createStallGuard = await loadStallGuard()
  const { core, runTo } = harness(t, createStallGuard, 1000)
  const resetAt = []
  core.peers.push(fakePeer(9))
  // Each reset closes the connection and discovery dials the same peer again on a fresh one.
  runTo(40_000, (now) => {
    if (!core.peers[0].stream.destroyed) return
    resetAt.push(now - 100)
    core.peers[0] = fakePeer(9)
  })
  assert.equal(resetAt.length, 4, `resets at ${resetAt}`)
  const waits = resetAt.slice(1).map((at, i) => at - resetAt[i])
  for (const [i, wait] of waits.entries()) {
    assert.ok(wait >= 1000 * 2 ** (i + 1), `wait ${i + 1} was ${wait} ms`)
  }
})
