// Regression tests for M3 Bugs 11, 12, 13, and 16a/b:
// - Bug 11: unique DOM ids across rendered page (`pairMsg` once in #pairCard, `tvPairMsg` in #tvsDlg)
// - Bug 12: mini-player does not block refresh(), and setMiniPlayer(true) flushes queued refresh
// - Bug 13: body.np-on .yt-pick accounts for --np-band
// - Bug 16a/b: player-worker.js cacheEvict + manifest.limits + sync XHR timeout/4xx/200-offset guards,
//   and src/ui.js 48-block prefetchDone pruning + cacheEvict handling
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { page } from '../src/ui.js'

function getMainScript() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find(
    (s) => s.includes('function refresh ()') && s.includes('function openPlayer (')
  )
  assert.ok(main, 'main inline script found in src/ui.js page')
  return main
}

function sliceBetween(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker)
  assert.ok(start >= 0, `marker not found: ${startMarker}`)
  const end = src.indexOf(endMarker, start)
  assert.ok(end > start, `end marker not found: ${endMarker}`)
  return src.slice(start, end)
}

function loadWorkerSandbox({ putBlockReturn = -1, xhrFactory } = {}) {
  const workerSrc = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
  const posted = []
  let capturedImports = null
  const mem = new WebAssembly.Memory({ initial: 4 })
  const abiJson = JSON.stringify({
    mode: { software: 0, webcodecs: 1, mse: 2 },
    limits: { maxCacheBlocks: 48, prefetchInFlight: 6, prefetchLookahead: 24 }
  })
  let nextPtr = 4096
  let lastJsonBytes = new Uint8Array(0)
  const exports = {
    memory: mem,
    pt_alloc: (size) => {
      const p = nextPtr
      nextPtr += Math.max(64, size)
      return p
    },
    pt_free: () => {},
    pt_abi_json: () => {
      lastJsonBytes = new TextEncoder().encode(abiJson)
      new Uint8Array(mem.buffer, 512, lastJsonBytes.length).set(lastJsonBytes)
    },
    pt_json_ptr: () => 512,
    pt_json_len: () => lastJsonBytes.length,
    pt_cache_clear_all: () => {},
    pt_cache_put_head: () => {},
    pt_cache_put_block: (_idx, _ptr, _len) =>
      typeof putBlockReturn === 'function' ? putBlockReturn(_idx) : putBlockReturn,
    pt_cache_set_partial: () => {},
    pt_cache_reset_stream: () => {},
    pt_cache_take_read_req: () => 0,
    pt_open: () => {
      lastJsonBytes = new TextEncoder().encode(JSON.stringify({ duration: 10, tracks: [] }))
      new Uint8Array(mem.buffer, 512, lastJsonBytes.length).set(lastJsonBytes)
      return 0
    },
    pt_configure: () => 0,
    pt_close: () => {}
  }

  const selfObj = {
    performance: { timeOrigin: 0, now: () => Date.now() },
    postMessage: (msg) => posted.push(msg && typeof msg === 'object' ? { ...msg } : msg),
    onmessage: null
  }
  const ctx = vm.createContext({
    self: selfObj,
    performance: selfObj.performance,
    TextDecoder,
    TextEncoder,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Uint8Array,
    ArrayBuffer,
    BigInt,
    Map,
    Promise,
    Math,
    Number,
    JSON,
    Error,
    fetch: async () => ({
      status: 206,
      headers: { get: (name) => (name === 'Content-Range' ? 'bytes 0-15/8388608' : null) },
      arrayBuffer: async () => new ArrayBuffer(16)
    }),
    WebAssembly: {
      instantiateStreaming: null,
      instantiate: async (_bytes, imports) => {
        capturedImports = imports
        return { instance: { exports } }
      }
    },
    XMLHttpRequest:
      xhrFactory ||
      function MockXhr() {
        this.open = () => {}
        this.setRequestHeader = () => {}
        this.send = () => {
          this.status = 404
          this.response = new ArrayBuffer(0)
        }
      }
  })
  vm.runInContext(workerSrc, ctx)
  return {
    selfObj,
    posted,
    getImports: () => capturedImports,
    exports,
    mem,
    evalInWorker: (code) => vm.runInContext(code, ctx)
  }
}

test('Bug 11: rendered page has zero duplicate ids and wires #tvsDlg to tvPairMsg', () => {
  const counts = new Map()
  for (const m of page.matchAll(/\bid="([^"]+)"/g)) {
    counts.set(m[1], (counts.get(m[1]) || 0) + 1)
  }
  const dups = [...counts.entries()].filter(([, n]) => n > 1)
  assert.deepEqual(dups, [], `expected zero duplicate ids, found ${JSON.stringify(dups)}`)
  assert.equal(counts.get('pairMsg'), 1, 'pairMsg appears exactly once (in #pairCard)')
  assert.equal(counts.get('tvPairMsg'), 1, 'tvPairMsg appears exactly once (in #tvsDlg)')

  const tvsDlg = sliceBetween(page, '<dialog id="tvsDlg"', '</dialog>')
  assert.ok(tvsDlg.includes('id="tvPairMsg"'), '#tvsDlg uses id="tvPairMsg"')
  assert.ok(!tvsDlg.includes('id="pairMsg"'), '#tvsDlg must not use id="pairMsg"')

  const tvsScript = sliceBetween(
    getMainScript(),
    'function openTvs (opener)',
    'function castControl (body)'
  )
  assert.ok(tvsScript.includes("say('tvPairMsg', '')"), 'openTvs clears tvPairMsg')
  assert.ok(tvsScript.includes("}, 'tvPairMsg')"), 'pairForm.onsubmit passes tvPairMsg to act')
  assert.ok(!tvsScript.includes("'pairMsg'"), 'TV pairing script must not reference pairMsg')
})

test('Bug 12: refresh() runs in mini-player mode and setMiniPlayer(true) flushes queued refresh', async () => {
  const script = getMainScript()
  const refreshSrc = sliceBetween(script, 'const playerBlocking', 'let settingsShown =')
  const miniSrc = sliceBetween(
    script,
    'function setMiniPlayer (mini)',
    'function closePlayer (opts = {})'
  )

  const classes = new Set()
  const apiCalls = []
  let renderCount = 0
  const timers = []
  const modalEl = {
    classList: {
      contains: (c) => classes.has(c),
      toggle: (c, force) => {
        if (force) classes.add(c)
        else classes.delete(c)
      },
      remove: (c) => classes.delete(c)
    },
    setAttribute: () => {}
  }
  const ctx = vm.createContext({
    pressing: false,
    refreshQueued: false,
    player: { paused: true },
    needsToken: false,
    tab: 'home',
    S: { loaded: false, settings: null, jobs: [], entries: [], status: {} },
    $: (id) => (id === 'playerModal' ? modalEl : null),
    api: async (path) => {
      apiCalls.push(path)
      if (path === '/v1/entries') return { results: [] }
      if (path === '/v1/jobs') return { jobs: [] }
      if (path === '/v1/plugins') return { plugins: [] }
      return {}
    },
    paintBoot: () => {},
    render: () => {
      renderCount++
    },
    noticeJobs: () => {},
    restoreMusic: () => {},
    recordNetSample: () => {},
    pollMirrors: () => {},
    srcActive: () => false,
    discState: { feedRefreshing: false, feedLoading: false },
    refreshSettingsView: () => {},
    showPlayerChrome: () => {},
    playerState: 0,
    playerSeq: 0,
    document: { fullscreenElement: null },
    history: { state: null, pushState: () => {} },
    setTimeout: (fn, ms) => timers.push({ fn, ms })
  })
  vm.runInContext(`${refreshSrc}\n${miniSrc}`, ctx)

  // Fullscreen playback defers refresh
  await vm.runInContext('refresh()', ctx)
  assert.equal(ctx.refreshQueued, true, 'fullscreen player queues refresh')
  assert.equal(apiCalls.length, 0, 'fullscreen player does not fetch API')
  assert.equal(renderCount, 0, 'fullscreen player does not render')

  // Minimizing flushes refreshQueued via setTimeout(refresh, 0)
  vm.runInContext('setMiniPlayer(true)', ctx)
  assert.equal(classes.has('mini'), true)
  assert.equal(ctx.refreshQueued, false, 'setMiniPlayer(true) clears refreshQueued')
  assert.equal(timers.length, 1)
  assert.equal(timers[0].ms, 0)

  await timers[0].fn()
  assert.ok(apiCalls.includes('/v1/status'), 'flushed refresh fetches /v1/status in mini mode')
  assert.equal(renderCount, 1, 'mini-player mode renders updated relay state')

  // Active pointer drag still defers even in mini mode
  ctx.pressing = true
  const beforeCalls = apiCalls.length
  await vm.runInContext('refresh()', ctx)
  assert.equal(ctx.refreshQueued, true)
  assert.equal(apiCalls.length, beforeCalls)
})

test('Bug 13: body.np-on .yt-pick adds var(--np-band) above --np-h and --nav-h', () => {
  const match = page.match(/body\.np-on\s+\.yt-pick\s*\{[^}]*\}/)
  assert.ok(match, 'body.np-on .yt-pick CSS rule exists')
  assert.ok(match[0].includes('var(--np-h)'), 'includes --np-h')
  assert.ok(match[0].includes('var(--np-band)'), 'includes --np-band')
  assert.ok(match[0].includes('var(--nav-h)'), 'includes --nav-h')
})

test('Bug 16a: player-worker emits manifest.limits and cacheEvict; src/ui.js caps prefetchDone at 48', async () => {
  let evictVal = -1
  const sb = loadWorkerSandbox({ putBlockReturn: () => evictVal })
  await sb.selfObj.onmessage({ data: { cmd: 'warmup', wasmUrl: 'http://127.0.0.1/w.wasm' } })
  await sb.selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 2,
      streamUrl: 'http://127.0.0.1/blob',
      wasmUrl: 'http://127.0.0.1/w.wasm'
    }
  })
  // Wait for queued async cmdChain
  await new Promise((resolve) => setTimeout(resolve, 20))

  const manifestMsg = sb.posted.find((m) => m.type === 'manifest')
  assert.ok(manifestMsg, 'manifest message posted')
  assert.equal(manifestMsg.limits?.maxCacheBlocks, 48, 'manifest carries ABI.limits.maxCacheBlocks')

  // storeBlockInRust posts cacheEvict only when evicted >= 0
  sb.posted.length = 0
  evictVal = -1
  sb.evalInWorker('closed = false; activeSeq = 2; storeBlockInRust(5, new Uint8Array([1, 2, 3]))')
  assert.equal(
    sb.posted.some((m) => m.type === 'cacheEvict'),
    false,
    'no cacheEvict when pt_cache_put_block returns -1'
  )

  evictVal = 1
  sb.evalInWorker('storeBlockInRust(49, new Uint8Array([1, 2, 3]))')
  assert.deepEqual(
    sb.posted.find((m) => m.type === 'cacheEvict'),
    { type: 'cacheEvict', seq: 2, block: 1 }
  )

  // Verify src/ui.js prefetchDone cap (48) and cacheEvict deletion using the real pumpPrefetch code
  const script = getMainScript()
  const pumpSrc = sliceBetween(
    script,
    'function pumpPrefetch (p)',
    '  p.pumpPrefetch = pumpPrefetch'
  )
  const p = {
    seq: 1,
    worker: { postMessage: () => {} },
    streamUrl: 'http://127.0.0.1/blob',
    fileBlocks: 200,
    lastReadBlock: 10,
    prefetchEvictBefore: 6,
    prefetchEndBlock: 10,
    prefetchDone: new Set(),
    prefetchInFlight: new Map()
  }
  for (let i = 0; i < 60; i++) p.prefetchDone.add(i)

  const uiCtx = vm.createContext({
    player: p,
    streamBlockBytes: 2 * 1024 * 1024,
    maxCacheBlocks: 48,
    effectiveHidden: () => false,
    fetch: () =>
      Promise.resolve({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) }),
    AbortController,
    setTimeout,
    clearTimeout,
    Number,
    Math
  })
  vm.runInContext(pumpSrc, uiCtx)
  uiCtx.pumpPrefetch(p)
  assert.equal(
    p.prefetchDone.size,
    48,
    'pumpPrefetch prunes prefetchDone down to maxCacheBlocks (48)'
  )
  assert.equal(p.prefetchDone.has(0), false, 'blocks < evictBefore are pruned first')
  assert.equal(p.prefetchDone.has(59), true, 'newest blocks remain cached')

  // Backward seek case: all 55 blocks are >= evictBefore (0), so oldest Set keys are evicted down to 48.
  p.prefetchDone.clear()
  for (let i = 20; i < 75; i++) p.prefetchDone.add(i)
  p.lastReadBlock = 0
  p.prefetchEvictBefore = 0
  p.prefetchEndBlock = 0
  uiCtx.pumpPrefetch(p)
  assert.equal(
    p.prefetchDone.size,
    48,
    'pumpPrefetch caps size at 48 even when all keys >= evictBefore'
  )
  assert.equal(p.prefetchDone.has(20), false, 'oldest Set keys are evicted after backward seek')
  assert.equal(p.prefetchDone.has(74), true, 'newest Set keys remain after backward seek')

  // Simulate cacheEvict handler from src/ui.js
  assert.ok(
    script.includes("else if (m.type === 'cacheEvict') {\n      p.prefetchDone.delete(m.block)"),
    'src/ui.js deletes m.block on cacheEvict'
  )
  assert.ok(
    script.includes('m.limits?.maxCacheBlocks > 0'),
    'src/ui.js updates maxCacheBlocks from worker limits'
  )
})

test('Bug 16b: readAtSync sets xhr.timeout, breaks on 4xx, rejects 200 for nonzero offset, and emits cacheEvict on non-full reads', async () => {
  const attempts = []
  let scenario = '404'
  function MockXhr() {
    this._throwTimeout = false
    Object.defineProperty(this, 'timeout', {
      get() {
        return this._t || 0
      },
      set(v) {
        if (scenario === 'timeout-throws') throw new Error('unsupported')
        this._t = v
      }
    })
    this.open = (_m, _u, asyncFlag) => {
      this._async = asyncFlag
    }
    this.setRequestHeader = (k, v) => {
      if (k === 'Range') this._range = v
    }
    this.send = () => {
      attempts.push({ timeout: this.timeout, range: this._range, async: this._async })
      if (scenario === '404') {
        this.status = 404
        this.response = new ArrayBuffer(0)
        return
      }
      if (scenario === '200-nonzero') {
        this.status = 200
        this.response = new Uint8Array([1, 2, 3, 4]).buffer
        return
      }
      if (scenario === 'partial-hit' || scenario === 'timeout-throws') {
        this.status = 206
        this.response = new Uint8Array([9, 8, 7, 6]).buffer
      }
    }
  }

  const sb = loadWorkerSandbox({ putBlockReturn: -1, xhrFactory: MockXhr })
  await sb.selfObj.onmessage({
    data: {
      cmd: 'open',
      seq: 7,
      streamUrl: 'http://127.0.0.1/blob',
      wasmUrl: 'http://127.0.0.1/w.wasm'
    }
  })
  await new Promise((resolve) => setTimeout(resolve, 20))
  sb.evalInWorker('closed = false; activeSeq = 7; streamingMode = true; streamLen = 8388608')
  const hostReadAt = sb.getImports().env.host_read_at

  // 1. Terminal 4xx breaks on first attempt (no 3x retry) and emits cacheEvict in streamingMode
  attempts.length = 0
  sb.posted.length = 0
  scenario = '404'
  assert.equal(hostReadAt(0n, 1024, 16), -1)
  assert.equal(attempts.length, 1, '404 stops after 1 attempt without retrying')
  assert.equal(attempts[0].timeout, 10000, 'streaming mode sets 10s XHR timeout')
  assert.deepEqual(
    sb.posted.find((m) => m.type === 'cacheEvict'),
    { type: 'cacheEvict', seq: 7, block: 0 }
  )

  // 2. HTTP 200 with fetchStart > 0 is rejected (not treated as range slice)
  attempts.length = 0
  sb.posted.length = 0
  scenario = '200-nonzero'
  assert.equal(hostReadAt(BigInt(2 * 1024 * 1024 + 512 * 1024), 1024, 4), -1)
  assert.equal(attempts.length, 3, '200 on nonzero fetchStart is rejected')
  assert.deepEqual(
    sb.posted.find((m) => m.type === 'cacheEvict'),
    { type: 'cacheEvict', seq: 7, block: 1 }
  )

  // 3. Partial-window hit (bOff > 262144) succeeds AND clears prefetchDone via cacheEvict
  attempts.length = 0
  sb.posted.length = 0
  scenario = 'partial-hit'
  assert.equal(hostReadAt(BigInt(512 * 1024), 1024, 4), 4)
  assert.deepEqual(Array.from(new Uint8Array(sb.mem.buffer, 1024, 4)), [9, 8, 7, 6])
  assert.deepEqual(
    sb.posted.find((m) => m.type === 'cacheEvict'),
    { type: 'cacheEvict', seq: 7, block: 0 }
  )

  // 4. Probe mode uses 15s timeout and tolerates xhr.timeout setter throwing
  attempts.length = 0
  sb.posted.length = 0
  scenario = 'timeout-throws'
  sb.evalInWorker('streamingMode = false')
  assert.equal(hostReadAt(0n, 1024, 4), 4)
  assert.equal(
    sb.posted.some((m) => m.type === 'cacheEvict'),
    false,
    'probe mode does not emit cacheEvict'
  )
})
