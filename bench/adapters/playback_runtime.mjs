import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(HERE, '..', '..')
const PROFILES_PATH = path.join(REPO_ROOT, 'bench', 'netlab', 'profiles.json')
export const PROFILES = JSON.parse(fs.readFileSync(PROFILES_PATH, 'utf8'))

export class StepBudgetError extends Error {
  constructor(message = 'step_budget_exceeded') {
    super(message)
    this.name = 'StepBudgetError'
  }
}

export class SourceUnavailableError extends Error {
  constructor(message = 'source_unavailable') {
    super(message)
    this.name = 'SourceUnavailableError'
  }
}

export class ProtocolError extends Error {}

export function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--plan') out.plan = argv[++i]
    else if (a === '--out') out.out = argv[++i]
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error(`unknown argument: ${a}`)
  }
  return out
}

export function sha256Bytes(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

export function readJsonFile(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

export function writeJsonAtomic(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const tmp = `${p}.tmp.${process.pid}`
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n')
  fs.renameSync(tmp, p)
}

export function nowMs() {
  return performance.now()
}

export function elapsedMs(startVc, startReal, endVc, endReal) {
  return Math.max(0, endVc - startVc) + Math.max(0, endReal - startReal)
}

export function round3(v) {
  return Math.round(v * 1000) / 1000
}

export class WasmEngine {
  constructor(wasmBytes) {
    this.wasmBytes = wasmBytes
    this.wasm = null
    this.abi = null
    this.source = null
    this.lastMiss = null
    this.lastErrorText = ''
    this.decoderSessions = 0
  }

  async init() {
    let wasmRef = null
    const imports = {
      env: {
        host_stream_len: () => {
          if (!this.source) return 0n
          return BigInt(this.source.bytes.length)
        },
        host_read_at: (offset, dst, len) => {
          if (!this.source) return -2
          const off = Number(offset)
          const total = this.source.bytes.length
          if (off >= total) return 0
          const n = Math.min(Number(len), total - off)
          if (n <= 0) return 0
          const hit = this.source.readCached(off, off + n)
          if (!hit) {
            this.lastMiss = { off, len: n }
            return -2
          }
          const mem = new Uint8Array(wasmRef.memory.buffer, Number(dst), n)
          mem.set(hit.subarray(0, n))
          return n
        }
      }
    }
    const { instance } = await WebAssembly.instantiate(this.wasmBytes, imports)
    this.wasm = instance.exports
    wasmRef = this.wasm
    this.wasm.pt_abi_json()
    this.abi = this.readJson()
  }

  readJson() {
    const w = this.wasm
    const ptr = Number(w.pt_json_ptr()) >>> 0
    const len = Number(w.pt_json_len()) >>> 0
    if (!len) return {}
    const text = new TextDecoder().decode(new Uint8Array(w.memory.buffer, ptr, len))
    try {
      return JSON.parse(text)
    } catch (err) {
      return { raw: text, error: String(err) }
    }
  }

  beginCall(source) {
    this.source = source
    this.lastMiss = null
  }

  takeMiss(source) {
    const total = source.bytes.length
    let off = null
    let len = 0
    if (this.lastMiss) {
      off = this.lastMiss.off
      len = this.lastMiss.len
    } else {
      off = Number(this.wasm.pt_cache_miss_offset())
      len = Number(this.wasm.pt_cache_miss_len())
    }
    this.lastMiss = null
    if (off === null || !Number.isFinite(off) || off < 0 || off >= total || !(len > 0)) return null
    return { off, len: Math.min(len, total - off) }
  }

  lastError() {
    const j = this.readJson()
    return j.error || j.raw || 'unknown engine error'
  }

  readVideoFrame() {
    const w = this.wasm
    const ptr = Number(w.pt_out_ptr()) >>> 0
    const len = Number(w.pt_out_len()) >>> 0
    const view = new Uint8Array(w.memory.buffer, ptr, len)
    return {
      pts: Number(w.pt_out_pts()),
      pts_ms: Math.round(Number(w.pt_out_pts()) * 1000),
      pts_secs: Number(w.pt_out_pts()),
      w: Number(w.pt_out_w()),
      h: Number(w.pt_out_h()),
      bytes: len,
      hash: sha256Bytes(view),
      vc: 0,
      real: 0,
      frame_hash_ok: null
    }
  }

  readAudioChunk() {
    const w = this.wasm
    const len = Number(w.pt_out_len()) >>> 0
    return {
      pts: Number(w.pt_out_pts()),
      pts_secs: Number(w.pt_out_pts()),
      dur: Number(w.pt_out_dur()),
      rate: Number(w.pt_out_rate()),
      samples: Number(w.pt_out_samples()),
      bytes: len
    }
  }
}

export function runGenerator(driver, gen, { preemptAt = null, maxYields = 200000 } = {}) {
  let input
  let yields = 0
  while (true) {
    if (++yields > maxYields) throw new StepBudgetError('task_budget')
    const next = gen.next(input)
    if (next.done) return { done: true, value: next.value, yields }
    const task = next.value
    if (!task || typeof task !== 'object' || typeof task.latency_ms !== 'number') {
      throw new ProtocolError('generator yielded malformed task')
    }
    const finish = driver.vc + task.latency_ms
    if (preemptAt !== null && finish > preemptAt) {
      return { preempted: true, task, finish_vc: finish, yields }
    }
    driver.vc = finish
    input = task.response ? task.response() : {}
  }
}

export function runUntilStage(driver, gen, stopStages) {
  let input
  let yields = 0
  while (true) {
    if (++yields > 200000) throw new StepBudgetError('task_budget')
    const next = gen.next(input)
    if (next.done) return { done: true, value: next.value }
    const task = next.value
    if (!task || typeof task !== 'object' || typeof task.latency_ms !== 'number') {
      throw new ProtocolError('generator yielded malformed task')
    }
    if (stopStages.has(task.stage)) {
      return { stopped: true, task }
    }
    driver.vc += task.latency_ms
    input = task.response ? task.response() : {}
  }
}
