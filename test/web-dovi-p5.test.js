// Dolby Vision profile 5 colour pass: the worker WASM packs a real RPU, and the page math must reproduce libplacebo.
// Expected colours are libplacebo 7.360 output (apply_dolbyvision, bt.2390, sRGB BT.709) for 16x16 block means of the
// frame that carries the fixture RPU; the inputs are the same blocks as the browser decodes the BT.601 carrier.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { page } from '../src/ui.js'

const BLOCKS = [
  [
    [0.047196, 0.153744, -0.002459],
    [0.01192, 0.02806, 0.03605]
  ],
  [
    [0.082933, 0.194628, 0.030823],
    [0.01695, 0.04433, 0.05518]
  ],
  [
    [0.124711, 0.241216, 0.071878],
    [0.02623, 0.06515, 0.07863]
  ],
  [
    [0.165332, 0.284241, 0.112137],
    [0.04006, 0.08607, 0.10158]
  ],
  [
    [0.211611, 0.333262, 0.156323],
    [0.05701, 0.11202, 0.1294]
  ],
  [
    [0.270637, 0.397098, 0.214625],
    [0.08145, 0.14825, 0.16954]
  ],
  [
    [0.340358, 0.469561, 0.282252],
    [0.11436, 0.19532, 0.21987]
  ],
  [
    [0.384904, 0.516175, 0.328169],
    [0.14136, 0.22843, 0.25689]
  ],
  [
    [0.353129, 0.487581, 0.296546],
    [0.11929, 0.20634, 0.23507]
  ]
]

// The same frame through libplacebo to PQ BT.2020 (no tone mapping: the frame peaks below the HDR target), as linear
// BT.709 with 1 = 203 nits: carrier block mean, then expected output.
const HDR_BLOCKS = [
  [
    [0.062373, 0.172696, 0.011309],
    [0.00038, 0.00154, 0.00215]
  ],
  [
    [0.118204, 0.234373, 0.067103],
    [0.00116, 0.00358, 0.00486]
  ],
  [
    [0.164122, 0.2851, 0.112297],
    [0.00218, 0.00629, 0.00843]
  ],
  [
    [0.226053, 0.349815, 0.171918],
    [0.00438, 0.01174, 0.01523]
  ],
  [
    [0.276858, 0.403318, 0.220845],
    [0.007, 0.01833, 0.02337]
  ],
  [
    [0.325481, 0.452279, 0.267737],
    [0.01068, 0.0267, 0.03334]
  ],
  [
    [0.341713, 0.472467, 0.284635],
    [0.01193, 0.03054, 0.03873]
  ],
  [
    [0.360268, 0.491202, 0.305265],
    [0.01453, 0.03471, 0.04421]
  ],
  [
    [0.377947, 0.509218, 0.321212],
    [0.01625, 0.03944, 0.04971]
  ]
]

function pageApi() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('function doviP5Shade ('))
  assert.ok(main, 'page script with the Dolby Vision pass')
  const start = main.indexOf('const DOVI_P5_HEADER = ')
  const end = main.indexOf('// Draws each presented MSE frame keyed', start)
  assert.ok(start >= 0 && end > start, 'Dolby Vision math block')
  const ctx = vm.createContext({})
  vm.runInContext(
    main.slice(start, end) +
      ';globalThis.api = { doviP5Parse, doviP5Uniforms, doviP5Shade, doviP5ToneMap, doviPqOetf,' +
      ' doviP5Pack, DOVI_P5_WGSL, DOVI_P5_WGSL_FLOATS, DOVI_P5_LEN, createDoviP5Frames }',
    ctx
  )
  return ctx.api
}

// The page's player block run against browser stand-ins in `env`.
function playerApi(env) {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('function createDoviP5 ('))
  assert.ok(main, 'page script with the Dolby Vision player')
  const start = main.indexOf('const DOVI_P5_HEADER = ')
  const end = main.indexOf('function stopDoviP5 (', start)
  assert.ok(start >= 0 && end > start, 'Dolby Vision player block')
  const ctx = vm.createContext(env)
  vm.runInContext(main.slice(start, end) + ';globalThis.api = { createDoviP5 }', ctx)
  return ctx.api
}

// Float offsets of the WGSL uniform struct by the WGSL layout rules (every member here is 16-byte aligned).
function wgslLayout(wgsl) {
  const body = wgsl.match(/struct P\{([^}]*)\}/)[1]
  const size = (type) => {
    const arr = type.match(/^array<vec4f,(\d+)>$/)
    if (arr) return 4 * Number(arr[1])
    if (type === 'mat3x3f') return 12
    if (type === 'vec4f') return 4
    throw new Error('unexpected member type ' + type)
  }
  const at = {}
  let next = 0
  for (const member of body.split(/,(?![^<]*>)/)) {
    const [name, type] = member.split(':')
    at[name] = next
    next += size(type)
  }
  return { at, floats: next }
}

function packFixtureRpu() {
  const mod = new WebAssembly.Module(
    readFileSync(new URL('../web/assets/peartube_web_lite.wasm', import.meta.url))
  )
  const imports = {}
  for (const imp of WebAssembly.Module.imports(mod)) {
    if (imp.kind === 'function') (imports[imp.module] ??= {})[imp.name] = () => 0
  }
  const wasm = new WebAssembly.Instance(mod, imports).exports
  const hex = readFileSync(new URL('./fixtures/dovi-p5-rpu.hex', import.meta.url), 'utf8').replace(
    /\s+/g,
    ''
  )
  const nal = Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16))
  const ptr = wasm.pt_alloc(nal.length)
  new Uint8Array(wasm.memory.buffer, ptr, nal.length).set(nal)
  const len = wasm.pt_dovi_p5_params(ptr, nal.length)
  assert.ok(len > 0, 'WASM packs the fixture RPU')
  return new Uint8Array(wasm.memory.buffer, wasm.pt_out_ptr(), len).slice().buffer
}

// What a player shows without the pass: the IPT codes read as the BT.2020 PQ picture the original tags claim,
// clipped at SDR white and converted to BT.709 sRGB.
function unfixedPixel(carrier) {
  const [r, g, b] = carrier
  const y = 0.299 * r + 0.587 * g + 0.114 * b
  const cb = (b - y) / 1.772
  const cr = (r - y) / 1.402
  const kr = 0.2627
  const kb = 0.0593
  const rp = y + (2 - 2 * kr) * cr
  const bp = y + (2 - 2 * kb) * cb
  const gp = (y - kr * rp - kb * bp) / (1 - kr - kb)
  const pq = (v) => {
    const p = Math.pow(Math.max(v, 0), 4096 / (2523 * 128))
    return (
      (Math.pow(Math.max(p - 3424 / 4096, 0) / (2413 / 128 - (2392 / 128) * p), 16384 / 2610) *
        10000) /
      203
    )
  }
  const lin = [rp, gp, bp].map(pq)
  const m = [1.6605, -0.5876, -0.0728, -0.1246, 1.1329, -0.0083, -0.0182, -0.1006, 1.1187]
  return [0, 1, 2].map((i) => {
    const v = Math.min(
      Math.max(m[i * 3] * lin[0] + m[i * 3 + 1] * lin[1] + m[i * 3 + 2] * lin[2], 0),
      1
    )
    return v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055
  })
}

test('WASM packs the fixture RPU into one frame of shader parameters', () => {
  const { doviP5Parse } = pageApi()
  const frames = doviP5Parse(packFixtureRpu())
  assert.equal(frames.length, 1)
  assert.equal(frames[0].pts, 0)
  assert.equal(frames[0].set.length, 28 + 3 * 234)
})

test('profile 5 pass matches libplacebo on real RPU and pixel values', () => {
  const { doviP5Parse, doviP5Uniforms, doviP5Shade } = pageApi()
  const u = doviP5Uniforms(doviP5Parse(packFixtureRpu())[0].set)
  for (const [carrier, want] of BLOCKS) {
    const got = doviP5Shade(u, carrier)
    for (let i = 0; i < 3; i++) {
      assert.ok(
        Math.abs(got[i] - want[i]) < 0.004,
        `carrier ${carrier}: got ${got.map((v) => v.toFixed(5))}, libplacebo ${want}`
      )
    }
  }
})

test('HDR output matches libplacebo PQ output in linear light', () => {
  const { doviP5Parse, doviP5Uniforms, doviP5Shade } = pageApi()
  const u = doviP5Uniforms(doviP5Parse(packFixtureRpu())[0].set, true)
  for (const [carrier, want] of HDR_BLOCKS) {
    const got = doviP5Shade(u, carrier)
    for (let i = 0; i < 3; i++) {
      assert.ok(
        Math.abs(got[i] - want[i]) < 0.04 * want[i] + 3e-5,
        `carrier ${carrier}: got ${got.map((v) => v.toFixed(5))}, libplacebo ${want}`
      )
    }
  }
})

test('the WebGPU uniform buffer holds every uniform where the WGSL struct reads it', () => {
  const api = pageApi()
  const u = api.doviP5Uniforms(api.doviP5Parse(packFixtureRpu())[0].set, true)
  const f = api.doviP5Pack(u)
  const { at, floats } = wgslLayout(api.DOVI_P5_WGSL)
  assert.equal(floats, api.DOVI_P5_WGSL_FLOATS)
  assert.equal(f.length, floats)
  const same = (got, want, what) =>
    assert.deepEqual(Array.from(got), Array.from(want, Math.fround), what)
  same(f.subarray(at.piv, at.piv + 24), u.piv, 'piv')
  for (let c = 0; c < 3; c++)
    same(f.subarray(at.rng + 4 * c, at.rng + 4 * c + 2), u.rng.subarray(2 * c, 2 * c + 2), 'rng')
  same(f.subarray(at.coef, at.coef + 96), u.coef, 'coef')
  same(f.subarray(at.mmr, at.mmr + 576), u.mmr, 'mmr')
  // mat3x3f: three columns, each padded to a vec4.
  for (const name of ['nl', 'lms2rgb']) {
    for (let j = 0; j < 3; j++) {
      same(
        f.subarray(at[name] + 4 * j, at[name] + 4 * j + 3),
        [u[name][j], u[name][3 + j], u[name][6 + j]],
        name + ' column ' + j
      )
    }
  }
  same(f.subarray(at.off, at.off + 3), u.off, 'off')
  same(f.subarray(at.tone, at.tone + 4), u.tone, 'tone')
  same(f.subarray(at.knee, at.knee + 4), u.knee, 'knee')
  same(f.subarray(at.misc, at.misc + 2), [u.scale, u.gain], 'misc')
})

test('HDR output keeps content up to 1000 nits and maps brighter masters to 1000 nits', () => {
  const { doviP5Parse, doviP5Uniforms, doviP5ToneMap, doviPqOetf } = pageApi()
  const set = Float32Array.from(doviP5Parse(packFixtureRpu())[0].set)
  const pq = (nits) => doviPqOetf(nits / 10000)
  set[23] = pq(4000) // L1 max of a 4000-nit master
  const u = doviP5Uniforms(set, true)
  assert.ok(
    Math.abs(doviP5ToneMap(u, pq(4000)) - pq(1000)) < 1e-6,
    'the 4000-nit peak lands at 1000 nits'
  )
  for (const nits of [0.1, 10, 100]) {
    assert.ok(
      Math.abs(doviP5ToneMap(u, pq(nits)) - pq(nits)) < 0.002,
      `${nits} nits passes unchanged`
    )
  }
})

test('the frame store picks the parameters of the frame on screen', () => {
  const { createDoviP5Frames, DOVI_P5_LEN } = pageApi()
  const message = (marks, frames) => {
    const f = new Float64Array(2 + marks.length * DOVI_P5_LEN + frames.length * 2)
    f[0] = marks.length
    f[1] = frames.length
    marks.forEach((m, i) => {
      f[2 + i * DOVI_P5_LEN] = m
    })
    frames.forEach(([pts, set], j) => {
      f[2 + marks.length * DOVI_P5_LEN + j * 2] = pts
      f[3 + marks.length * DOVI_P5_LEN + j * 2] = set
    })
    return f.buffer
  }
  const video = { currentTime: 1 }
  const store = createDoviP5Frames(video)
  const mark = (t) => store.pick(t)?.[0] ?? null
  store.ingest(
    message(
      [1, 2],
      [
        [1, 0],
        [1.0417, 1],
        [1.0833, 0],
        [1.125, 1]
      ]
    )
  )
  assert.equal(mark(0.99), null, 'no parameters before the first frame')
  assert.equal(mark(0.9995), 1, 'mediaTime 0.5 ms early still finds its frame')
  assert.equal(mark(1.0397), 1, 'between frames: the earlier frame')
  assert.equal(mark(1.0412), 2, '90 kHz rounding: 0.5 ms early is the next frame')
  assert.equal(mark(50), 2, 'after the last frame: the last frame')
  store.ingest(
    message(
      [3],
      [
        [1, 0],
        [1.0833, 0]
      ]
    )
  )
  assert.equal(mark(1.05), 3, 'a resent segment replaces every frame in its span')
  assert.equal(mark(1.13), 2, 'frames after the resent segment stay')
  video.currentTime = 100
  store.ingest(message([4], [[100, 0]]))
  assert.equal(mark(1.05), null, 'frames 30 s behind playback are dropped')
  assert.equal(mark(100), 4)
})

test("a stopped player's late WebGPU setup leaves the next player's HDR canvas alone", async () => {
  // The page has one HDR canvas for every player, so its WebGPU context is shared as well.
  const log = []
  const gpuCtx = {
    config: null,
    configure(config) {
      this.config = config
      log.push(`configure ${config.device.owner}`)
    },
    unconfigure() {
      this.config = null
      log.push('unconfigure')
    },
    getConfiguration() {
      return this.config
    }
  }
  const hdrCanvas = {
    style: { display: 'block' },
    getContext: (kind) => (kind === 'webgpu' ? gpuCtx : null)
  }
  const device = (owner) => ({
    owner,
    lost: new Promise(() => {}),
    createShaderModule: () => ({ getCompilationInfo: async () => ({ messages: [] }) }),
    createRenderPipelineAsync: async () => ({ getBindGroupLayout: () => ({}) }),
    createSampler: () => ({}),
    createBuffer: () => ({}),
    destroy: () => log.push(`destroy ${owner}`)
  })
  // Each player's adapter request waits until the test hands it an owner.
  const adapters = []
  const { createDoviP5 } = playerApi({
    console,
    GPUBufferUsage: { UNIFORM: 64, COPY_DST: 8 },
    window: {
      matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} })
    },
    navigator: {
      gpu: {
        requestAdapter: () =>
          new Promise((resolve) => {
            adapters.push((owner) => resolve({ requestDevice: async () => device(owner) }))
          })
      }
    },
    $: (id) => (id === 'pDoviHdrCanvas' ? hdrCanvas : { style: {}, getContext: () => null })
  })
  const video = () => ({ requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {} })
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  }
  const failures = []
  const first = createDoviP5(video(), (err) => failures.push(err))
  first.stop()
  createDoviP5(video(), (err) => failures.push(err))
  assert.equal(adapters.length, 2, 'each player starts a WebGPU setup')

  adapters[1]('second')
  await settle()
  assert.deepEqual(log, ['configure second'], 'the playing pass configures the canvas')

  adapters[0]('first')
  await settle()
  assert.equal(gpuCtx.config?.device.owner, 'second', "the canvas keeps the playing pass's device")
  assert.deepEqual(
    log.filter((line) => line !== 'destroy first'),
    ['configure second'],
    'the stopped setup neither configures nor unconfigures the shared canvas'
  )
  assert.equal(hdrCanvas.style.display, 'block', 'the stopped setup does not hide the canvas')
  assert.deepEqual(failures, [])
})

test('without the pass the same pixels turn green', () => {
  for (const [carrier, want] of BLOCKS) {
    const [r, g, b] = unfixedPixel(carrier)
    assert.ok(want[2] > want[1], 'libplacebo shows these blocks blue-teal')
    assert.ok(g > r + 0.05 && g > b + 0.05, `unfixed ${[r, g, b]} is not green`)
  }
})

// The page's MSE probe: the block in the video open path that builds the codec list for the worker.
function mseProbe(window) {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('const supportedMseCodecs = []'))
  assert.ok(main, 'page script with the MSE codec probe')
  const start = main.indexOf(
    'const MS = window.MediaSource || window.ManagedMediaSource\n  const supportedMseCodecs'
  )
  const end = main.indexOf('const autoStart = {', start)
  assert.ok(start >= 0 && end > start, 'MSE codec probe block')
  const ctx = vm.createContext({ window })
  vm.runInContext(
    main.slice(start, end) +
      ';globalThis.out = { nativeDoviP5: typeof nativeDoviP5 === "boolean" ? nativeDoviP5 : undefined }',
    ctx
  )
  return ctx.out
}

test('the page asks for native profile 5 where MediaSource or ManagedMediaSource decodes dvh1.05', () => {
  const safari = { isTypeSupported: (t) => t.includes('hvc1') || t.includes('dvh1.05') }
  const chromium = { isTypeSupported: (t) => t.includes('hvc1') }
  assert.equal(mseProbe({ MediaSource: safari }).nativeDoviP5, true, 'Safari MediaSource')
  assert.equal(
    mseProbe({ ManagedMediaSource: safari }).nativeDoviP5,
    true,
    'Safari ManagedMediaSource'
  )
  assert.equal(mseProbe({ MediaSource: chromium }).nativeDoviP5, false, 'Chromium MediaSource')
  assert.equal(mseProbe({}).nativeDoviP5, false, 'no MSE')
})

test('the worker tells WASM which profile 5 path to use before every pt_open', async () => {
  const src = readFileSync(new URL('../web/assets/player-worker.js', import.meta.url), 'utf8')
  const calls = []
  const ctx = vm.createContext({
    self: { performance: { timeOrigin: 0, now: () => 0 }, postMessage: () => {}, onmessage: null },
    performance: { timeOrigin: 0, now: () => 0 },
    TextDecoder,
    TextEncoder,
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => ({ ok: false, status: 404 }),
    WebAssembly
  })
  vm.runInContext(src, ctx)
  ctx.fake = {
    pt_close: () => {},
    pt_alloc: () => 0,
    pt_free: () => {},
    pt_set_native_dovi_p5: (on) => calls.push('native ' + on),
    pt_open: () => calls.push('open') && -1
  }
  vm.runInContext(
    'wasm = fake; probeStream = async () => {}; ensureWasm = async () => wasm; readJson = () => ({ error: "stop" })',
    ctx
  )
  for (const nativeDoviP5 of [true, false]) {
    const msg = {
      cmd: 'open',
      seq: 1,
      streamUrl: 'http://media/a.mkv',
      ext: 'mkv',
      autoStart: { nativeDoviP5 }
    }
    vm.runInContext('activeSeq = 1', ctx)
    await ctx.handleCmd(msg)
  }
  assert.deepEqual(calls, ['native 1', 'open', 'native 0', 'open'])
})

test('both WASM tiers export the native profile 5 switch', () => {
  for (const tier of ['peartube_web.wasm', 'peartube_web_lite.wasm']) {
    const mod = new WebAssembly.Module(
      readFileSync(new URL('../web/assets/' + tier, import.meta.url))
    )
    const names = WebAssembly.Module.exports(mod).map((e) => e.name)
    assert.ok(names.includes('pt_set_native_dovi_p5'), tier + ' exports pt_set_native_dovi_p5')
  }
})
