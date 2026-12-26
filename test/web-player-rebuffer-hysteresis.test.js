import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const UI_SRC = readFileSync(new URL('../src/ui.js', import.meta.url), 'utf8')
const WORKER_SRC = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')

function extractFn(src, name) {
  const start = src.indexOf(`function ${name} (`)
  assert.ok(start >= 0, `expected function ${name} in src/ui.js`)
  const bodyStart = src.indexOf('{', start)
  let depth = 0
  for (let i = bodyStart; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`unclosed function ${name}`)
}

function createWorkerCtx() {
  const ctx = vm.createContext({
    self: {
      location: { origin: 'http://127.0.0.1:8174' },
      postMessage: () => {},
      addEventListener: () => {}
    },
    fetch: async () => {
      throw new Error('unexpected fetch')
    },
    WebAssembly: { instantiate: async () => ({ instance: { exports: {} } }) },
    URL,
    AbortController,
    performance,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
    ArrayBuffer,
    DataView,
    BigInt,
    Map,
    Set,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    console
  })
  vm.runInContext(WORKER_SRC, ctx)
  return ctx
}

test('computeRebufferExitSec scales exit cushion from bitrate pressure and consecutive rebuffer streak instead of thrashing at 0.65s', () => {
  const fnSrc = extractFn(UI_SRC, 'computeRebufferExitSec')
  const computeRebufferExitSec = vm.runInNewContext(`(${fnSrc})`, { Math })

  // Fast LAN link playing 10 Mbps video: exits promptly at 0.65 s.
  const fastExit = computeRebufferExitSec({
    duration: 7200,
    entry: { size: 9_000_000_000 }, // 1.25 MB/s
    measuredNetBps: 15_000_000, // 15 MB/s (pressure = 0.08)
    measuredSrttMs: 10,
    rebufStreak: 1,
    freeBaseMedia: 100
  })
  assert.equal(fastExit, 0.65, 'fast link exits rebuffer quickly at 0.65 s')

  // Tight VPN/Wi-Fi link (7.4 MB/s) playing 80 Mbps 4K remux (10.1 MB/s, pressure = 1.36): builds real cushion.
  const tight1 = computeRebufferExitSec({
    duration: 10140,
    entry: { size: 102_700_000_000 },
    measuredNetBps: 7_400_000,
    measuredSrttMs: 180,
    rebufStreak: 1,
    freeBaseMedia: 1500
  })
  const tight2 = computeRebufferExitSec({
    duration: 10140,
    entry: { size: 102_700_000_000 },
    measuredNetBps: 7_400_000,
    measuredSrttMs: 180,
    rebufStreak: 2,
    freeBaseMedia: 1500
  })
  assert.ok(tight1 >= 3.0, `tight link first rebuffer builds >=3.0s cushion, got ${tight1}`)
  assert.ok(tight2 > tight1, `consecutive rebuffer widens cushion (${tight2} > ${tight1})`)

  // Near EOF: never deadlocks waiting for more than remaining playback time.
  const nearEof = computeRebufferExitSec({
    duration: 1000,
    entry: { size: 10_000_000_000 },
    measuredNetBps: 5_000_000,
    measuredSrttMs: 200,
    rebufStreak: 3,
    freeBaseMedia: 998.5
  })
  assert.ok(nearEof <= 1.0, `near-EOF rebuffer exit caps to remaining duration, got ${nearEof}`)
})

test('netEst measures true wall-clock aggregate throughput via recordBytes and drainContinuousReader removes hardcoded retries <= 6 cap', () => {
  const ctx = createWorkerCtx()
  assert.equal(
    vm.runInContext('typeof netEst.recordBytes === "function"', ctx),
    true,
    'netEst defines recordBytes for rolling wall-clock aggregate throughput measurement'
  )
  // Feed 4 MiB over 500 ms wall clock -> true aggregate throughput is ~8 MB/s (not artificially multiplied by 4x).
  const agg = vm.runInContext(
    `
    netEst.reset();
    netEst.recordTransfer(2 * 1024 * 1024, 500);
    netEst.recordBytes(2 * 1024 * 1024, 1000);
    netEst.recordBytes(2 * 1024 * 1024, 1500);
    netEst.effectiveLinkBps();
    `,
    ctx
  )
  assert.ok(
    agg >= 7_000_000 && agg <= 9_500_000,
    `expected true aggregate ~8.39 MB/s (not 4x inflated ~16.8 MB/s), got ${agg}`
  )
  assert.doesNotMatch(
    WORKER_SRC,
    /if \(nextRetries <= 6\)/,
    'drainContinuousReader must not permanently abandon active streams after 6 retries'
  )
})
