// HRPC server adapter binding generated `spec/ipc-hrpc/index.js` onto a duplex IPC
// stream (such as `bare-stow-runtime`). Keeps media reads zero-JSON (60 KiB binary
// chunks, stopped at once through an AbortController when the app destroys the stream) and
// routes control commands across worker lifecycle methods and `src/peer-commands.js`.
// Never send CANCEL (type 4) here: the bare-rpc 1.5.0 inside `hrpc` closes the pipe on it.
import b4a from 'b4a'
import constants from 'bare-rpc/constants'
import messages from 'bare-rpc/messages'
import c from 'compact-encoding'
import { Duplex, getStreamError, isEnded } from 'streamx'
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
    const media = getMediaSessions()
    if (!media) {
      outStream.destroy(new Error('Media sessions not started'))
      return
    }
    const ac = createAbortController()
    const abort = () => ac.abort()
    outStream.once('close', abort)
    outStream.once('error', abort)
    try {
      await media.readStream(
        req,
        async (chunk) => {
          const ok = await writeStreamChunk(outStream, chunk)
          if (!ok) ac.abort()
        },
        ac.signal
      )
      if (!outStream.destroyed) outStream.end()
    } catch (err) {
      if (!outStream.destroyed) outStream.destroy(err)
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

// bare-rpc's own limit for one frame, its 4 length bytes included. A longer frame makes it destroy its stream, and the
// app then waits forever for every later answer.
export const MAX_FRAME_BYTES = 16 * 1024 * 1024
const MAX_DROPPED_BYTES = 256 * 1024 * 1024 // no app sends this much: the length itself is wrong

// Passes the app's bytes on in the buffers they came in, except the frames over the limit: `refuse(size, head)` gets the
// start of such a frame (length, type and id), and the rest is dropped as it comes. When it returns false, nothing passes
// any more. A length over MAX_DROPPED_BYTES is refused at once, with only those 4 bytes in `head`.
export function createFrameGuard(pass, refuse) {
  const head = b4a.alloc(14)
  let held = 0
  let left = 0 // bytes of the current frame still to come
  let dropping = false
  let closed = false
  return (chunk) => {
    let from = 0
    let at = 0
    while (!closed && at < chunk.byteLength) {
      if (left > 0) {
        const n = Math.min(left, chunk.byteLength - at)
        at += n
        left -= n
        if (dropping) from = at
        continue
      }
      dropping = false
      const next = held === 0 && chunk.byteLength - at >= 4 ? 4 + b4a.readUInt32LE(chunk, at) : 0
      left = next <= MAX_FRAME_BYTES ? next : 0
      if (left > 0) continue
      if (at > from) pass(chunk.subarray(from, at))
      head[held++] = chunk[at++]
      from = at
      if (held < 4) continue
      const size = 4 + b4a.readUInt32LE(head, 0)
      dropping = size > MAX_FRAME_BYTES
      if (dropping && size <= MAX_DROPPED_BYTES && held < head.byteLength) continue
      left = size - held
      held = 0
      if (!dropping) pass(b4a.from(head.subarray(0, 4)))
      else closed = refuse(size, head) === false
    }
    if (at > from) pass(from === 0 ? chunk : chunk.subarray(from))
  }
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

  function refuseFrame(bytes, head) {
    // Only a request can be refused alone. Without a stream piece or an answer, someone would wait or read a hole.
    let id = -1
    try {
      if (bytes <= MAX_DROPPED_BYTES && head[4] === constants.type.REQUEST)
        id = c.uint.decode({ start: 5, end: head.byteLength, buffer: head })
    } catch (err) {
      void err // not a number that bare-rpc accepts as an id
    }
    const closed = id < 0
    logger.event('error', 'rpc', 'message from the app is too large', { bytes, closed })
    if (closed) channel.destroy()
    else if (id > 0) {
      const error = { message: `Message too large: ${bytes} bytes`, code: 'MESSAGE_TOO_LARGE' }
      const reply = { type: constants.type.RESPONSE, id, stream: 0, error }
      hrpcPipe.write(c.encode(messages.header, reply))
    }
    return !closed
  }
  const feed = createFrameGuard((buf) => hrpcPipe.push(buf), refuseFrame)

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
    hrpcPipe.on('close', () => {
      if (channel.destroyed || isEnded(hrpcPipe)) return
      logger.event('error', 'rpc', 'pipe closed early', { error: getStreamError(hrpcPipe) })
    })
    hrpcServer = attachHrpcServer(hrpcPipe, handlers)
    flushPendingEvents()
    feed(initialBytes)
  }

  channel.on('data', (chunk) => {
    const buf = typeof chunk === 'string' ? b4a.from(chunk) : chunk
    if (mode === 'hrpc') {
      feed(buf)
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
