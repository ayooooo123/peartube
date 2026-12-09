import b4a from 'b4a'
import fs from 'bare-fs'
import hrtime from 'bare-hrtime'
import { fileURLToPath } from 'bare-url'
import { createAbortController } from './abort.js'

const WASM_FILES = {
  lite: '../../../web/assets/peartube_web_lite.wasm',
  full: '../../../web/assets/peartube_web.wasm'
}

const moduleCache = new Map()
let cachedWasmApi = null

async function getWasmApi() {
  if (cachedWasmApi) return cachedWasmApi
  if (typeof globalThis.WebAssembly === 'object' && globalThis.WebAssembly !== null) {
    cachedWasmApi = globalThis.WebAssembly
    return cachedWasmApi
  }
  const mod = await import('bare-wasm')
  cachedWasmApi = mod.default || mod
  return cachedWasmApi
}

function defaultWasmPath(tier) {
  const rel = tier === 'full' ? WASM_FILES.full : WASM_FILES.lite
  return fileURLToPath(new URL(rel, import.meta.url))
}

function readFileAsync(filePath) {
  return new Promise((resolve, reject) => {
    fs.readFile(filePath, (err, data) => {
      if (err) reject(err)
      else resolve(data)
    })
  })
}

function resolvePathOverride(opts) {
  if (opts.wasmPath) return opts.wasmPath
  if (opts.wasmUrl) {
    const u = typeof opts.wasmUrl === 'string' ? new URL(opts.wasmUrl) : opts.wasmUrl
    if (u.protocol === 'file:') return fileURLToPath(u)
  }
  return defaultWasmPath(opts.tier || 'lite')
}

async function withLoopRef(fn) {
  // Bare's V8 background WebAssembly compile/instantiate threads do not ref the
  // libuv loop; hold a lightweight timer while the promise is pending so short
  // scripts cannot exit mid-compile.
  const keepAlive = setInterval(() => {}, 60_000)
  try {
    return await fn()
  } finally {
    clearInterval(keepAlive)
  }
}

export async function compileModule(opts = {}) {
  const Wasm = await getWasmApi()
  if (opts.wasmModule) return opts.wasmModule
  if (opts.wasmBytes) {
    const bytes =
      opts.wasmBytes instanceof Uint8Array ? opts.wasmBytes : new Uint8Array(opts.wasmBytes)
    return withLoopRef(() => Wasm.compile(bytes))
  }
  const filePath = resolvePathOverride(opts)
  if (!opts.noCache && moduleCache.has(filePath)) {
    return moduleCache.get(filePath)
  }
  const bytes = await readFileAsync(filePath)
  const mod = await withLoopRef(() => Wasm.compile(bytes))
  if (!opts.noCache) moduleCache.set(filePath, mod)
  return mod
}

export async function instantiateModule(mod, imports) {
  const Wasm = await getWasmApi()
  return withLoopRef(() => Wasm.instantiate(mod, imports))
}

export function utf8Encode(str) {
  if (!str) return new Uint8Array(0)
  const buf = b4a.from(String(str), 'utf8')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

export function utf8Decode(bytes) {
  if (!bytes || bytes.byteLength === 0) return ''
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return b4a.toString(u8, 'utf8')
}

export function nowMs() {
  if (typeof hrtime === 'function' && typeof hrtime.bigint === 'function') {
    return Number(hrtime.bigint()) / 1e6
  }
  if (typeof hrtime === 'function') {
    const [sec, ns] = hrtime()
    return sec * 1000 + ns / 1e6
  }
  return Date.now()
}

export { createAbortController }
