import b4a from 'b4a'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createAbortController } from './abort.js'

const WASM_FILES = {
  lite: '../../../web/assets/peartube_web_lite.wasm',
  full: '../../../web/assets/peartube_web.wasm'
}

const moduleCache = new Map()

function defaultWasmPath(tier) {
  const rel = tier === 'full' ? WASM_FILES.full : WASM_FILES.lite
  return fileURLToPath(new URL(rel, import.meta.url))
}

async function fetchWasmBytes(url) {
  const res = await fetch(url)
  if (!res.ok && res.status !== 206) {
    throw new Error(`Failed to fetch WASM module (${res.status}): ${url}`)
  }
  return new Uint8Array(await res.arrayBuffer())
}

export async function compileModule(opts = {}) {
  if (opts.wasmModule) return opts.wasmModule
  if (opts.wasmBytes) {
    const bytes =
      opts.wasmBytes instanceof Uint8Array ? opts.wasmBytes : new Uint8Array(opts.wasmBytes)
    return WebAssembly.compile(bytes)
  }

  let cacheKey
  let bytes
  if (opts.wasmUrl) {
    const u = typeof opts.wasmUrl === 'string' ? new URL(opts.wasmUrl) : opts.wasmUrl
    cacheKey = u.href
    if (!opts.noCache && moduleCache.has(cacheKey)) return moduleCache.get(cacheKey)
    bytes = u.protocol === 'file:' ? await readFile(fileURLToPath(u)) : await fetchWasmBytes(u.href)
  } else {
    const filePath = opts.wasmPath || defaultWasmPath(opts.tier || 'lite')
    cacheKey = filePath
    if (!opts.noCache && moduleCache.has(cacheKey)) return moduleCache.get(cacheKey)
    bytes = await readFile(filePath)
  }

  const mod = await WebAssembly.compile(bytes)
  if (!opts.noCache && cacheKey) moduleCache.set(cacheKey, mod)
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
