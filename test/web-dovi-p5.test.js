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
    [0.04926, 0.152186, 0.000149],
    [0.01192, 0.02806, 0.03605]
  ],
  [
    [0.084997, 0.19307, 0.033431],
    [0.01695, 0.04433, 0.05518]
  ],
  [
    [0.126775, 0.239658, 0.074486],
    [0.02623, 0.06515, 0.07863]
  ],
  [
    [0.167396, 0.282683, 0.114745],
    [0.04006, 0.08607, 0.10158]
  ],
  [
    [0.213675, 0.331704, 0.158931],
    [0.05701, 0.11202, 0.1294]
  ],
  [
    [0.272701, 0.39554, 0.217233],
    [0.08145, 0.14825, 0.16954]
  ],
  [
    [0.342422, 0.468003, 0.28486],
    [0.11436, 0.19532, 0.21987]
  ],
  [
    [0.386968, 0.514617, 0.330777],
    [0.14136, 0.22843, 0.25689]
  ],
  [
    [0.355193, 0.486023, 0.299154],
    [0.11929, 0.20634, 0.23507]
  ]
]

// The same frame through libplacebo to PQ BT.2020 (no tone mapping: the frame peaks below the HDR target), as linear
// BT.709 with 1 = 203 nits: carrier block mean, then expected output.
const HDR_BLOCKS = [
  [
    [0.064437, 0.171138, 0.013917],
    [0.00038, 0.00154, 0.00215]
  ],
  [
    [0.120268, 0.232815, 0.069711],
    [0.00116, 0.00358, 0.00486]
  ],
  [
    [0.166186, 0.283542, 0.114905],
    [0.00218, 0.00629, 0.00843]
  ],
  [
    [0.228117, 0.348257, 0.174526],
    [0.00438, 0.01174, 0.01523]
  ],
  [
    [0.278922, 0.40176, 0.223453],
    [0.007, 0.01833, 0.02337]
  ],
  [
    [0.327545, 0.450721, 0.270345],
    [0.01068, 0.0267, 0.03334]
  ],
  [
    [0.343777, 0.470909, 0.287243],
    [0.01193, 0.03054, 0.03873]
  ],
  [
    [0.362332, 0.489644, 0.307873],
    [0.01453, 0.03471, 0.04421]
  ],
  [
    [0.380011, 0.50766, 0.32382],
    [0.01625, 0.03944, 0.04971]
  ]
]

function pageApi() {
  const scripts = [...page.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1])
  const main = scripts.find((s) => s.includes('function doviP5Shade ('))
  assert.ok(main, 'page script with the Dolby Vision pass')
  const start = main.indexOf('const DOVI_P5_HEADER = ')
  const end = main.indexOf('const doviGlMat = ', start)
  assert.ok(start >= 0 && end > start, 'Dolby Vision math block')
  const ctx = vm.createContext({})
  vm.runInContext(
    main.slice(start, end) + ';globalThis.api = { doviP5Parse, doviP5Uniforms, doviP5Shade }',
    ctx
  )
  return ctx.api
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

test('without the pass the same pixels turn green', () => {
  for (const [carrier, want] of BLOCKS) {
    const [r, g, b] = unfixedPixel(carrier)
    assert.ok(want[2] > want[1], 'libplacebo shows these blocks blue-teal')
    assert.ok(g > r + 0.05 && g > b + 0.05, `unfixed ${[r, g, b]} is not green`)
  }
})
