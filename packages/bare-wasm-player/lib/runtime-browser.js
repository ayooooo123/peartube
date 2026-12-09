import b4a from 'b4a'
import { createAbortController } from './abort.js'

const WASM_FILES = {
  lite: '../../../web/assets/peartube_web_lite.wasm',
  full: '../../../web/assets/peartube_web.wasm'
}

const moduleCache = new Map()

function resolveWasmUrl(opts) {
  if (opts.wasmUrl) return String(opts.wasmUrl)
  if (opts.wasmPath) return String(opts.wasmPath)
  const rel = opts.tier === 'full' ? WASM_FILES.full : WASM_FILES.lite
  return new URL(rel, import.meta.url).href
}

export async function compileModule(opts = {}) {
  if (opts.wasmModule) return opts.wasmModule
  if (opts.wasmBytes) {
    const bytes =
      opts.wasmBytes instanceof Uint8Array ? opts.wasmBytes : new Uint8Array(opts.wasmBytes)
    return WebAssembly.compile(bytes)
  }

  const url = resolveWasmUrl(opts)
  if (!opts.noCache && moduleCache.has(url)) return moduleCache.get(url)

  const resp = await fetch(url)
  if (!resp.ok && resp.status !== 206) {
    throw new Error(`Failed to fetch WASM module (${resp.status}): ${url}`)
  }

  let mod = null
  if (typeof WebAssembly.compileStreaming === 'function' && typeof resp.clone === 'function') {
    try {
      mod = await WebAssembly.compileStreaming(resp.clone())
    } catch (err) {
      void err
    }
  }
  if (!mod) {
    const bytes = await resp.arrayBuffer()
    mod = await WebAssembly.compile(bytes)
  }

  if (!opts.noCache) moduleCache.set(url, mod)
  return mod
}

export async function instantiateModule(mod, imports) {
  return WebAssembly.instantiate(mod, imports)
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
  if (typeof globalThis.performance === 'object' && globalThis.performance !== null) {
    return globalThis.performance.now()
  }
  return Date.now()
}

export { createAbortController }
