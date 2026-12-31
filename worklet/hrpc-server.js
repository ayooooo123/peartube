// HRPC server adapter binding generated `spec/ipc-hrpc/index.js` onto a duplex IPC
// stream (such as `bare-stow-runtime`). Keeps media reads zero-JSON (60 KiB binary
// chunks with immediate AbortController cancellation on bare-rpc CANCEL = 4) and
// routes control commands across worker lifecycle methods and `src/peer-commands.js`.
import b4a from 'b4a'
import { Duplex } from 'streamx'
import { logger } from '#logger'
import HRPC from '../spec/ipc-hrpc/index.js'

const wellFormed = (_key, value) => (typeof value === 'string' ? value.toWellFormed() : value)

const SLOW_CALL_MS = 15_000

// A hung call leaves no error behind, so one still running after SLOW_CALL_MS is named; a failed one with its reason.
// Params are never logged: they carry seeds, vault keys and settings.
async function traced(method, fn) {
  const slow = setTimeout(
    () => logger.event('warn', 'rpc', 'call still running', { method, ms: SLOW_CALL_MS }),
    SLOW_CALL_MS
  )
  slow.unref?.()
  try {
    return await fn()
  } catch (err) {
    logger.event('warn', 'rpc', 'call failed', { method, error: err })
    throw err
  } finally {
    clearTimeout(slow)
  }
}

// Bare / QuickJS-NG worklets do not expose a global AbortController. Provide a
// minimal AbortController-compatible fallback so HRPC streaming cancellation
// works identically in Node and embedded Bare runtimes.
export function createAbortController() {
  if (typeof globalThis.AbortController === 'function') {
    return new globalThis.AbortController()
  }
  const listeners = new Set()
  const signal = {
    aborted: false,
    reason: undefined,
    onabort: null,
    addEventListener(type, fn, opts) {
      if (type !== 'abort' || typeof fn !== 'function' || signal.aborted) return
      listeners.add({ fn, once: Boolean(opts && typeof opts === 'object' && opts.once) })
    },
    removeEventListener(type, fn) {
      if (type !== 'abort' || typeof fn !== 'function') return
      for (const entry of listeners) {
        if (entry.fn === fn) listeners.delete(entry)
      }
    }
  }
  return {
    signal,
    abort(reason) {
      if (signal.aborted) return
      signal.aborted = true
      signal.reason = reason === undefined ? new Error('The operation was aborted') : reason
      const snapshot = [...listeners]
      listeners.clear()
      if (typeof signal.onabort === 'function') {
        signal.onabort({ type: 'abort', target: signal })
      }
      for (const entry of snapshot) {
        entry.fn({ type: 'abort', target: signal })
      }
    }
  }
}

// Any valid bare-rpc frame is <= 16 MiB, so byte 3 of its uint32le length prefix is 0x00.
// Any valid NDJSON line starts with '{' and printable ASCII in bytes 0..3 (byte 3 >= 0x20).
export function isBinaryRpcHeader(buf) {
  if (!buf || buf.byteLength < 4) return false
  return buf[3] === 0
}

function writeStreamChunk(stream, chunk) {
  if (stream.destroyed) return Promise.resolve(false)
  if (stream.write(chunk)) return Promise.resolve(true)
  return new Promise((resolve) => {
    const onDrain = () => {
      stream.removeListener('close', onClose)
      stream.removeListener('error', onClose)
      resolve(!stream.destroyed)
    }
    const onClose = () => {
      stream.removeListener('drain', onDrain)
      resolve(false)
    }
    stream.once('drain', onDrain)
    stream.once('close', onClose)
    stream.once('error', onClose)
  })
}

// `hrpc` drops the error of a stream it destroys, and the reader would take the bare close for the end of the film. So the
// error goes to the bare-rpc stream below it, which sends it with its code.
function failMediaRead(outStream, err) {
  if (outStream.destroyed) return
  if (outStream.writeStream) return outStream.writeStream.destroy(err)
  logger.event('warn', 'rpc', 'media read error not sent', { error: err })
  outStream.destroy(err)
}

export function attachHrpcServer(stream, handlers) {
  const { workerMethods, getPeerCommands, getMediaSessions, onHostEvent } = handlers

  const hrpc = new HRPC(stream)

  hrpc.onMediaOpen(async (req) => {
    const media = getMediaSessions()
    if (!media) throw new Error('Media sessions not started')
    return await media.open(req)
  })

  hrpc.onMediaRead(async (outStream) => {
    const req = outStream.data
    // The reader gets the error. Without a listener it would also be uncaught, which the app gets as `fatal`.
    outStream.on('error', () => {})
    const media = getMediaSessions()
    if (!media) {
      failMediaRead(outStream, new Error('Media sessions not started'))
      return
    }
    const ac = createAbortController()
    const abort = () => ac.abort()
    outStream.once('close', abort)
    outStream.once('error', abort)
    // A reader that cancels without an error closes only the bare-rpc stream: `hrpc` does not pass that on.
    outStream.writeStream?.once('close', () => outStream.destroy())
    let writing = false
    try {
      await media.readStream(
        req,
        async (chunk) => {
          writing = true
          const ok = await writeStreamChunk(outStream, chunk)
          writing = false
          if (!ok) ac.abort()
        },
        ac.signal
      )
      // The engine closed the film while its reader is paused, so that chunk is lost: a clean end would hide it.
      if (writing) failMediaRead(outStream, new Error('Unknown media handle'))
      else if (!outStream.destroyed) outStream.end()
    } catch (err) {
      failMediaRead(outStream, err)
    } finally {
      outStream.removeListener('close', abort)
      outStream.removeListener('error', abort)
    }
  })

  hrpc.onMediaClose(async (req) => {
    const media = getMediaSessions()
    if (!media) return { ok: false }
    return await media.close(req.handle)
  })

  hrpc.onArtGet(async (req) => {
    const peer = getPeerCommands()
    if (!peer) return { found: false, mime: '', etag: '', bytes: b4a.alloc(0) }
    return await peer.getArt(req)
  })

  hrpc.onControlCall((req) => {
    const method = req?.method || ''
    return traced(method, async () => {
      const params = req?.paramsJson ? JSON.parse(req.paramsJson) : {}
      let result
      if (Object.prototype.hasOwnProperty.call(workerMethods, method)) {
        result = (await workerMethods[method](params)) ?? null
      } else {
        const peer = getPeerCommands()
        if (!peer || !peer.has(method)) throw new Error(`Unknown method ${method}`)
        result = (await peer.dispatchControl(method, params)) ?? null
      }
      return { resultJson: JSON.stringify(result, wellFormed) }
    })
  })

  hrpc.onControlStream(async (outStream) => {
    const req = outStream.data
    const peer = getPeerCommands()
    if (!peer) {
      outStream.destroy(new Error('Peer commands unavailable'))
      return
    }
    const method = req?.method || ''
    const params = req?.paramsJson ? JSON.parse(req.paramsJson) : {}
    const ac = createAbortController()
    const abort = () => ac.abort()
    outStream.once('close', abort)
    outStream.once('error', abort)
    try {
      await peer.dispatchStream(
        method,
        params,
        async (item) => {
          const encoded = b4a.from(JSON.stringify(item, wellFormed))
          const ok = await writeStreamChunk(outStream, encoded)
          if (!ok) ac.abort()
        },
        ac.signal
      )
      if (!outStream.destroyed) outStream.end()
    } catch (err) {
      if (!ac.signal.aborted) logger.event('warn', 'rpc', 'stream failed', { method, error: err })
      if (!outStream.destroyed) outStream.destroy(err)
    } finally {
      outStream.removeListener('close', abort)
      outStream.removeListener('error', abort)
    }
  })

  hrpc.onHostEvent((msg) => {
    let payload = {}
    if (msg?.payloadJson) {
      try {
        payload = JSON.parse(msg.payloadJson)
      } catch (err) {
        void err
      }
    }
    onHostEvent?.({ event: msg?.name || '', ...payload })
  })

  function sendEvent(name, payload = {}) {
    try {
      hrpc.workerEvent({
        name,
        payloadJson: JSON.stringify(payload, wellFormed)
      })
    } catch (err) {
      void err
    }
  }

  return { hrpc, sendEvent }
}

// Automatically routes an IPC channel to HRPC (when the first 4 bytes are a valid
// bare-rpc <= 16 MiB uint32le length prefix) or legacy NDJSON (when ASCII JSON).
export function createProtocolBridge(channel, handlers) {
  const { workerMethods = {}, onHostEvent = null } = handlers
  let mode = null // 'hrpc' | 'ndjson'
  let pending = b4a.alloc(0)
  const pendingEvents = []
  let hrpcServer = null
  let hrpcPipe = null

  function emitMessage(msg) {
    if (mode === 'hrpc' && hrpcServer) {
      if (typeof msg?.event === 'string') {
        const { event, ...rest } = msg
        hrpcServer.sendEvent(event, rest)
      }
      return
    }
    if (mode === 'ndjson') {
      channel?.write(b4a.from(JSON.stringify(msg, wellFormed) + '\n'))
    }
  }

  function flushPendingEvents() {
    while (pendingEvents.length > 0) emitMessage(pendingEvents.shift())
  }

  async function handleJsonLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch (err) {
      void err
      emitMessage({ event: 'fatal', error: 'Malformed message from app' })
      return
    }
    try {
      if (typeof msg.event === 'string') {
        onHostEvent?.(msg)
        return
      }
      const method = workerMethods[msg.method]
      const result = await traced(msg.method, () => {
        if (!method) throw new Error(`Unknown method ${msg.method}`)
        return method(msg.params || {})
      })
      emitMessage({ id: msg.id, result: result ?? null })
    } catch (err) {
      emitMessage({ id: msg.id, error: err?.message || String(err) })
    }
  }

  function drainLines() {
    for (let i = b4a.indexOf(pending, 10); i !== -1; i = b4a.indexOf(pending, 10)) {
      const line = b4a.toString(pending.subarray(0, i))
      pending = pending.subarray(i + 1)
      if (line) handleJsonLine(line)
    }
  }

  function startHrpc(initialBytes) {
    mode = 'hrpc'
    hrpcPipe = new Duplex({
      write(chunk, cb) {
        if (channel.destroyed) return cb(null)
        if (channel.write(chunk)) return cb(null)
        const done = () => {
          channel.removeListener('drain', done)
          channel.removeListener('close', done)
          channel.removeListener('error', done)
          cb(null)
        }
        channel.once('drain', done)
        channel.once('close', done)
        channel.once('error', done)
      },
      final(cb) {
        channel.end()
        cb(null)
      }
    })
    hrpcServer = attachHrpcServer(hrpcPipe, handlers)
    flushPendingEvents()
    if (initialBytes.byteLength > 0) hrpcPipe.push(initialBytes)
  }

  channel.on('data', (chunk) => {
    const buf = typeof chunk === 'string' ? b4a.from(chunk) : chunk
    if (mode === 'hrpc') {
      hrpcPipe.push(buf)
      return
    }
    pending = b4a.concat([pending, buf])
    if (mode === null) {
      if (pending.byteLength < 4) return
      if (isBinaryRpcHeader(pending)) {
        const initial = pending
        pending = b4a.alloc(0)
        startHrpc(initial)
        return
      }
      mode = 'ndjson'
      flushPendingEvents()
    }
    drainLines()
  })

  function send(msg) {
    if (mode === null) {
      if (pendingEvents.length < 64) pendingEvents.push(msg)
      return
    }
    emitMessage(msg)
  }

  // Platform shims (such as ios/bonjour.cjs) cannot import the bridge directly;
  // route their host-bound events through Bare's event bus so they use HRPC or NDJSON
  // framing instead of writing raw bytes onto Bare.IPC.
  const onWorkerEvent = (msg) => {
    if (msg && typeof msg.event === 'string') send(msg)
  }
  const bare = globalThis.Bare
  bare?.on?.('workerEvent', onWorkerEvent)

  channel.on('end', () => {
    if (hrpcPipe) hrpcPipe.push(null)
  })

  channel.on('close', () => {
    bare?.off?.('workerEvent', onWorkerEvent)
    if (hrpcPipe && !hrpcPipe.destroyed) hrpcPipe.destroy()
  })

  return { send, getMode: () => mode }
}
