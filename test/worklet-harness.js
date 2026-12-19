// Runs the production worklet/worker.js in this Node process, as the Bare host does, over in-process HRPC pipes.
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Duplex } from 'streamx'
import HRPC from '../spec/ipc-hrpc/index.js'

export const WORKER_URL = new URL('../worklet/worker.js', import.meta.url)
const ADDONS_URL = new URL('../worklet/addons.js', import.meta.url).href
const CALL_TIMEOUT_MS = 20_000
export const CLOSE_TIMEOUT_MS = 5_000
// Register a minimal Bare-host shim loader once so Node can import and execute the
// literal production `worklet/worker.js` endpoint directly over in-process HRPC pipes.
let loaderRegistered = false
function ensureWorkerLoader() {
  if (loaderRegistered) return
  loaderRegistered = true
  const hooksSource = `
    const ADDONS_URL = ${JSON.stringify(ADDONS_URL)}
    export async function resolve(specifier, context, nextResolve) {
      if (specifier === 'bare-process/global') return { url: 'peartube-shim:bare-process-global', shortCircuit: true }
      if (specifier === 'bare-os') return { url: 'node:os', shortCircuit: true }
      if (specifier === 'bare-stow-runtime') return { url: 'peartube-shim:bare-stow-runtime', shortCircuit: true }
      if (specifier === 'suspendify') return { url: 'peartube-shim:suspendify', shortCircuit: true }
      const resolved = await nextResolve(specifier, context)
      if (resolved.url.split('?')[0] === ADDONS_URL) {
        return { url: 'peartube-shim:addons', shortCircuit: true }
      }
      return resolved
    }
    export async function load(url, context, nextLoad) {
      if (url === 'peartube-shim:bare-process-global' || url === 'peartube-shim:addons') {
        return { format: 'module', source: 'export {}', shortCircuit: true }
      }
      if (url === 'peartube-shim:bare-stow-runtime') {
        return {
          format: 'module',
          source: 'export default { attach(ipc) { return globalThis.__peartubeStowAttach(ipc) } }',
          shortCircuit: true
        }
      }
      if (url === 'peartube-shim:suspendify') {
        return {
          format: 'module',
          source: 'export default class Suspendify { constructor(h) { this._h = h } suspend() { return Promise.resolve(this._h.suspend()) } resume() { return Promise.resolve(this._h.resume()) } }',
          shortCircuit: true
        }
      }
      return nextLoad(url, context)
    }
  `
  register(`data:text/javascript;base64,${Buffer.from(hooksSource).toString('base64')}`)
}

function createPipePair() {
  let a = null
  let b = null
  a = new Duplex({
    write(chunk, cb) {
      if (!b.destroyed) b.push(chunk)
      cb(null)
    },
    final(cb) {
      if (!b.destroyed) b.push(null)
      cb(null)
    }
  })
  b = new Duplex({
    write(chunk, cb) {
      if (!a.destroyed) a.push(chunk)
      cb(null)
    },
    final(cb) {
      if (!a.destroyed) a.push(null)
      cb(null)
    }
  })
  return [a, b]
}

export function withDeadline(promise, ms, label) {
  let timer = null
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Deadline exceeded (${ms}ms) for ${label}`)), ms)
      timer.unref?.()
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

export async function waitFor(
  fn,
  { timeoutMs = 15_000, probeTimeoutMs = 3_000, intervalMs = 25, label = 'condition' } = {}
) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now())
    const val = await withDeadline(
      Promise.resolve().then(fn),
      Math.min(probeTimeoutMs, remaining),
      `probe ${label}`
    )
    if (val) return val
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`)
}

let workerInstanceSeq = 0
let spawnQueue = Promise.resolve()

/**
 * Loads a fresh isolated instance of the REAL production `worklet/worker.js` module
 * over an in-process binary HRPC Duplex pipe pair.
 */
export function spawnProductionWorklet({ argv = [] } = {}) {
  const next = spawnQueue.then(async () => {
    ensureWorkerLoader()
    const [clientStream, serverStream] = createPipePair()
    const events = []
    let stopWorker = null
    let readyCalled = false

    const prevBare = globalThis.Bare
    const prevAttach = globalThis.__peartubeStowAttach
    globalThis.Bare = {
      IPC: serverStream,
      argv,
      on() {
        return this
      },
      off() {
        return this
      },
      listeners() {
        return []
      },
      emit() {}
    }
    const hostListeners = {}
    globalThis.__peartubeStowAttach = (ipc) => ({
      // The real runtime is an event emitter that relays host control frames such as `configure`.
      on(name, fn) {
        hostListeners[name] = fn
        return this
      },
      run(getFactory) {
        const factory = getFactory()
        stopWorker = factory({ ipc }, () => {
          readyCalled = true
        })
      }
    })
    try {
      const url = `${pathToFileURL(fileURLToPath(WORKER_URL)).href}?session=${++workerInstanceSeq}`
      await import(url)
    } finally {
      if (prevBare === undefined) delete globalThis.Bare
      else globalThis.Bare = prevBare
      if (prevAttach === undefined) delete globalThis.__peartubeStowAttach
      else globalThis.__peartubeStowAttach = prevAttach
    }
    assert.equal(readyCalled, true, 'production worklet/worker.js must call ready()')
    assert.equal(typeof stopWorker, 'function', 'production worklet/worker.js must return stop()')
    // bare-stow-runtime exits the worker once the host's grace passes, so teardown must be sized from it.
    assert.equal(
      typeof hostListeners.configure,
      'function',
      "production worklet/worker.js must read the host's shutdown grace from `configure`"
    )
    hostListeners.configure({ grace: 5000 })

    const hrpc = new HRPC(clientStream)
    hrpc.onWorkerEvent(({ name, payloadJson }) => {
      let payload = {}
      if (payloadJson) {
        try {
          payload = JSON.parse(payloadJson)
        } catch (err) {
          payload = { parseError: err?.message || String(err), raw: payloadJson }
        }
      }
      events.push({ event: name || '', ...payload })
    })

    let closed = false
    async function call(method, params = {}, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
      const res = await withDeadline(
        hrpc.controlCall({ method, paramsJson: JSON.stringify(params) }),
        timeoutMs,
        `HRPC ${method}`
      )
      if (res.error) throw new Error(res.error)
      return res.resultJson ? JSON.parse(res.resultJson) : {}
    }

    async function close() {
      if (closed) return
      closed = true
      try {
        await withDeadline(Promise.resolve(stopWorker?.()), CLOSE_TIMEOUT_MS, 'worklet stop()')
      } catch (err) {
        void err
      } finally {
        clientStream.destroy()
        serverStream.destroy()
      }
    }

    return {
      call,
      events,
      waitForEvent: (predicate, opts) => waitFor(() => events.find(predicate), opts),
      close
    }
  })
  spawnQueue = next.catch((err) => {
    void err
  })
  return next
}
