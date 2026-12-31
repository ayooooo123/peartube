import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import b4a from 'b4a'
import c from 'compact-encoding'
import Corestore from 'corestore'
import Hyperblobs from 'hyperblobs'
import { Duplex } from 'streamx'
import { logger } from '#logger'
import HRPC from '../spec/ipc-hrpc/index.js'
import { blobSpecEncoding, createMediaSessionManager } from '../src/media-session.js'
import { BLOB_BLOCK_SIZE } from '../src/protocol.js'
import { attachHrpcServer } from '../worklet/hrpc-server.js'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

function frame(body) {
  const out = b4a.allocUnsafe(4 + body.length)
  out.writeUInt32LE(body.length, 0)
  body.copy(out, 4)
  return out
}

function encReq(id, cmd, body) {
  const st = { start: 0, end: 0, buffer: null }
  c.uint.preencode(st, 1)
  c.uint.preencode(st, id)
  c.uint.preencode(st, cmd)
  c.uint.preencode(st, 0)
  c.buffer.preencode(st, body)
  st.buffer = b4a.allocUnsafe(st.end)
  c.uint.encode(st, 1)
  c.uint.encode(st, id)
  c.uint.encode(st, cmd)
  c.uint.encode(st, 0)
  c.buffer.encode(st, body)
  return frame(st.buffer)
}

function encStreamFlags(id, flags, withErr = false) {
  const st = { start: 0, end: 0, buffer: null }
  c.uint.preencode(st, 3)
  c.uint.preencode(st, id)
  c.uint.preencode(st, flags)
  if (withErr) {
    c.utf8.preencode(st, 'Cancelled')
    c.utf8.preencode(st, 'CANCELLED')
    c.int.preencode(st, 0)
  }
  st.buffer = b4a.allocUnsafe(st.end)
  c.uint.encode(st, 3)
  c.uint.encode(st, id)
  c.uint.encode(st, flags)
  if (withErr) {
    c.utf8.encode(st, 'Cancelled')
    c.utf8.encode(st, 'CANCELLED')
    c.int.encode(st, 0)
  }
  return frame(st.buffer)
}

function encMediaReadReq(handle, offset, length) {
  const st = { start: 0, end: 0, buffer: null }
  c.uint.preencode(st, handle)
  c.uint.preencode(st, offset)
  c.uint.preencode(st, length)
  st.buffer = b4a.allocUnsafe(st.end)
  c.uint.encode(st, handle)
  c.uint.encode(st, offset)
  c.uint.encode(st, length)
  return st.buffer
}

test('Android BareRpc cancel uses STREAM_DESTROY without TYPE_CANCEL and hrpc-server survives MKV tail seek', async () => {
  const bareRpcKt = readFileSync(
    join(ROOT, 'android/app/src/main/kotlin/com/peartube/shared/BareRpc.kt'),
    'utf8'
  )
  const cancelStart = bareRpcKt.indexOf('fun cancel(reason: String')
  const cancelEnd = bareRpcKt.indexOf('class BareRpcSession', cancelStart)
  assert.ok(cancelStart > 0 && cancelEnd > cancelStart, 'located BareRpcIncomingStream.cancel')
  const cancelBlock = bareRpcKt.slice(cancelStart, cancelEnd)
  assert.equal(
    cancelBlock.includes('encodeCancel'),
    false,
    'BareRpcIncomingStream.cancel must not send TYPE_CANCEL (4), which hrpc bare-rpc@1.5.0 rejects with UNKNOWN_MESSAGE'
  )
  assert.equal(
    cancelBlock.includes('encodeStreamDestroy'),
    true,
    'BareRpcIncomingStream.cancel must send STREAM_DESTROY'
  )

  const serverSide = new Duplex({
    write(data, cb) {
      clientSide.push(data)
      cb(null)
    }
  })
  const clientSide = new Duplex({
    write(data, cb) {
      serverSide.push(data)
      cb(null)
    }
  })

  let serverErr = null
  serverSide.on('error', (err) => {
    serverErr = err
  })

  const tailOffset = 66_935_000_000
  const tailPayload = b4a.alloc(120_000, 0x5a)
  let firstAborted = false
  attachHrpcServer(serverSide, {
    workerMethods: {},
    getPeerCommands: () => null,
    getMediaSessions: () => ({
      open: async () => ({
        handle: 1,
        size: 66_935_604_754,
        seekable: true,
        mime: 'video/x-matroska',
        ext: 'mkv',
        suggestedFilename: 'movie.mkv'
      }),
      readStream: async (req, emit, signal) => {
        if (req.offset === 0) {
          signal?.addEventListener('abort', () => {
            firstAborted = true
          })
          for (let i = 0; i < 10; i++) {
            if (signal?.aborted) return
            await emit(b4a.alloc(60_000, 0x1a))
            await new Promise((resolve) => setTimeout(resolve, 10))
          }
          return
        }
        assert.equal(req.offset, tailOffset, '64-bit tail seek offset survives HRPC decode')
        await emit(tailPayload.subarray(0, 60_000))
        await emit(tailPayload.subarray(60_000))
      },
      close: async () => ({ ok: true })
    }),
    onHostEvent: () => {}
  })

  let rx = b4a.alloc(0)
  const tailChunks = []
  let tailDone = false
  let seekSent = false

  const finished = new Promise((resolve) => {
    clientSide.on('data', (chunk) => {
      rx = b4a.concat([rx, chunk])
      while (rx.length >= 4) {
        const len = rx.readUInt32LE(0)
        if (rx.length < 4 + len) break
        const body = rx.subarray(4, 4 + len)
        rx = rx.subarray(4 + len)
        const st = { start: 0, end: body.length, buffer: body }
        const type = c.uint.decode(st)
        const id = c.uint.decode(st)
        if (type === 2) {
          const hasErr = c.bool.decode(st)
          const sf = c.uint.decode(st)
          if (!hasErr && (sf & 1) !== 0) {
            clientSide.write(encStreamFlags(id, 0x201, false))
          }
        } else if (type === 3) {
          const sf = c.uint.decode(st)
          if ((sf & 0x10) !== 0) {
            const buf = c.buffer.decode(st)
            if (id === 1 && !seekSent) {
              seekSent = true
              clientSide.write(encStreamFlags(1, 0x2c0, true))
              clientSide.write(encReq(2, 1, encMediaReadReq(1, tailOffset, 120_000)))
            } else if (id === 2) {
              tailChunks.push(buf)
            }
          }
          if ((sf & 0x22) !== 0 && id === 2) {
            tailDone = true
            resolve()
          }
        }
      }
    })
  })

  clientSide.write(encReq(1, 1, encMediaReadReq(1, 0, 8 * 1024 * 1024)))
  await Promise.race([finished, new Promise((resolve) => setTimeout(resolve, 2_000))])

  assert.equal(serverErr, null, 'hrpc server must not fail on stream cancel + tail seek')
  assert.equal(firstAborted, true, 'initial read stream aborts on STREAM_DESTROY')
  assert.equal(tailDone, true, 'tail seek read stream completes cleanly')
  assert.ok(b4a.equals(b4a.concat(tailChunks), tailPayload), 'tail seek yields exact bytes')
})

test('hrpc-server honors bare-rpc STREAM_PAUSE and STREAM_RESUME backpressure without tearing down IPC', async () => {
  const bareRpcKt = readFileSync(
    join(ROOT, 'android/app/src/main/kotlin/com/peartube/shared/BareRpc.kt'),
    'utf8'
  )
  assert.equal(
    bareRpcKt.includes('fun encodeStreamPause('),
    true,
    'BareRpcWire must encode STREAM_PAUSE for off-heap ring backpressure'
  )
  assert.equal(
    bareRpcKt.includes('fun encodeStreamResume('),
    true,
    'BareRpcWire must encode STREAM_RESUME for off-heap ring backpressure'
  )

  const serverSide = new Duplex({
    write(data, cb) {
      clientSide.push(data)
      cb(null)
    }
  })
  const clientSide = new Duplex({
    write(data, cb) {
      serverSide.push(data)
      cb(null)
    }
  })

  let serverErr = null
  serverSide.on('error', (err) => {
    serverErr = err
  })

  const totalChunks = 8
  const chunkSize = 60 * 1024
  let emittedCount = 0
  attachHrpcServer(serverSide, {
    workerMethods: {},
    getPeerCommands: () => null,
    getMediaSessions: () => ({
      open: async () => ({
        handle: 1,
        size: totalChunks * chunkSize,
        seekable: true,
        mime: 'video/x-matroska',
        ext: 'mkv',
        suggestedFilename: 'movie.mkv'
      }),
      readStream: async (_req, emit, signal) => {
        for (let i = 0; i < totalChunks; i++) {
          if (signal?.aborted) return
          emittedCount++
          await emit(b4a.alloc(chunkSize, i + 1))
        }
      },
      close: async () => ({ ok: true })
    }),
    onHostEvent: () => {}
  })

  let rx = b4a.alloc(0)
  const received = []
  let paused = false
  let done = false
  let resolvePaused
  let resolveDone
  const pausedPromise = new Promise((resolve) => {
    resolvePaused = resolve
  })
  const donePromise = new Promise((resolve) => {
    resolveDone = resolve
  })

  clientSide.on('data', (chunk) => {
    rx = b4a.concat([rx, chunk])
    while (rx.length >= 4) {
      const len = rx.readUInt32LE(0)
      if (rx.length < 4 + len) break
      const body = rx.subarray(4, 4 + len)
      rx = rx.subarray(4 + len)
      const st = { start: 0, end: body.length, buffer: body }
      const type = c.uint.decode(st)
      const id = c.uint.decode(st)
      if (type === 2) {
        const hasErr = c.bool.decode(st)
        const sf = c.uint.decode(st)
        if (!hasErr && (sf & 1) !== 0) {
          clientSide.write(encStreamFlags(id, 0x201, false))
        }
      } else if (type === 3) {
        const sf = c.uint.decode(st)
        if ((sf & 0x10) !== 0) {
          received.push(c.buffer.decode(st))
          if (!paused && received.length === 1) {
            paused = true
            // STREAM_RESPONSE (0x200) | STREAM_PAUSE (0x04)
            clientSide.write(encStreamFlags(id, 0x204, false))
            resolvePaused()
          }
        }
        if ((sf & 0x22) !== 0) {
          done = true
          resolveDone()
        }
      }
    }
  })

  clientSide.write(encReq(1, 1, encMediaReadReq(1, 0, totalChunks * chunkSize)))
  await Promise.race([pausedPromise, new Promise((resolve) => setTimeout(resolve, 2_000))])
  assert.equal(paused, true, 'sent STREAM_PAUSE after first chunk')

  // Allow any already-scheduled microtasks to settle; corked stream must stop before finishing all chunks.
  await new Promise((resolve) => setTimeout(resolve, 40))
  const emittedWhilePaused = emittedCount
  assert.ok(
    emittedWhilePaused < totalChunks,
    `corked outStream must pause producer before EOF (emitted ${emittedWhilePaused}/${totalChunks})`
  )

  // STREAM_RESPONSE (0x200) | STREAM_RESUME (0x08)
  clientSide.write(encStreamFlags(1, 0x208, false))
  await Promise.race([donePromise, new Promise((resolve) => setTimeout(resolve, 2_000))])

  assert.equal(serverErr, null, 'hrpc server must not fail on STREAM_PAUSE / STREAM_RESUME')
  assert.equal(done, true, 'stream finishes cleanly after STREAM_RESUME')
  assert.equal(received.length, totalChunks, 'all chunks arrive in order after resume')
  for (let i = 0; i < totalChunks; i++) {
    assert.equal(received[i].byteLength, chunkSize)
    assert.equal(received[i][0], i + 1)
  }
})

// Media reads over real frames. `answers[id]` is what the reader of request `id` got: its bytes, then how the read ended.
function mediaReader(t, readStream) {
  const uncaught = []
  const onUncaught = (err) => uncaught.push(err.message)
  process.on('uncaughtException', onUncaught)
  t.after(() => process.off('uncaughtException', onUncaught))

  const serverSide = new Duplex({
    write(data, cb) {
      clientSide.push(data)
      cb(null)
    }
  })
  const clientSide = new Duplex({
    write(data, cb) {
      serverSide.push(data)
      cb(null)
    }
  })
  attachHrpcServer(serverSide, {
    workerMethods: {},
    getPeerCommands: () => null,
    getMediaSessions: () => (readStream ? { readStream } : null),
    onHostEvent: () => {}
  })

  const answers = {}
  let rx = b4a.alloc(0)
  clientSide.on('data', (chunk) => {
    rx = b4a.concat([rx, chunk])
    while (rx.length >= 4 && rx.length >= 4 + rx.readUInt32LE(0)) {
      const end = 4 + rx.readUInt32LE(0)
      const st = { start: 4, end, buffer: rx }
      const type = c.uint.decode(st)
      const id = c.uint.decode(st)
      if (type === 2) {
        answers[id] = { bytes: '', ends: [] }
        clientSide.write(encStreamFlags(id, 0x201, false))
      } else if (type === 3) {
        const flags = c.uint.decode(st)
        if (flags & 0x10) answers[id].bytes += b4a.toString(c.buffer.decode(st))
        else if (flags & 0x80) answers[id].ends.push([flags, c.utf8.decode(st), c.utf8.decode(st)])
        else if (flags & 0x22) answers[id].ends.push([flags])
      }
      rx = rx.subarray(end)
    }
  })
  return {
    answers,
    uncaught,
    read: (id, length = 1000) =>
      clientSide.write(encReq(id, 1, encMediaReadReq(1, id * 1000, length))),
    pause: (id) => clientSide.write(encStreamFlags(id, 0x204, false)),
    cancel: (id, withErr) => clientSide.write(encStreamFlags(id, withErr ? 0x2c0 : 0x240, withErr))
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40))
const suspending = () =>
  Object.assign(new Error('the node is suspending'), { code: 'MEDIA_SUSPENDED' })
const CLOSE = 0x202
const CLOSE_ERROR = 0x282
const END = 0x220

test('a suspend ends every open media read with its error and code', async (t) => {
  const suspends = []
  const { answers, uncaught, read } = mediaReader(
    t,
    () => new Promise((_resolve, reject) => suspends.push(reject))
  )
  for (const id of [1, 2, 3]) read(id)
  await settle()
  assert.equal(suspends.length, 3, 'three reads are open')
  for (const reject of suspends) reject(suspending())
  await settle()

  const ended = { bytes: '', ends: [[CLOSE_ERROR, 'the node is suspending', 'MEDIA_SUSPENDED']] }
  assert.deepEqual(answers, { 1: ended, 2: ended, 3: ended })
  assert.deepEqual(uncaught, [], 'nothing reaches the app as a fatal error')
})

test('a failed media read raises no uncaught error', async (t) => {
  const { uncaught, read } = mediaReader(t, async () => {
    throw suspending()
  })
  read(1)
  await settle()
  assert.deepEqual(uncaught, [])
})

test('a media read that fails after some bytes gives those bytes and the error, not a clean end', async (t) => {
  const { answers, read } = mediaReader(t, async (_req, emit) => {
    await emit(b4a.from('film'))
    await settle()
    throw suspending()
  })
  read(1)
  await settle()
  await settle()

  assert.deepEqual(answers[1], {
    bytes: 'film',
    ends: [[CLOSE_ERROR, 'the node is suspending', 'MEDIA_SUSPENDED']]
  })
})

test('a media read that can never work fails for its reader', async (t) => {
  const { answers, read } = mediaReader(t, async () => {
    throw new Error('Unknown media handle')
  })
  read(1)
  await settle()

  assert.deepEqual(answers[1], { bytes: '', ends: [[CLOSE_ERROR, 'Unknown media handle', '']] })
})

test('a media read before the engine has media sessions fails for its reader', async (t) => {
  const { answers, uncaught, read } = mediaReader(t, null)
  read(1)
  await settle()

  assert.deepEqual(answers[1], {
    bytes: '',
    ends: [[CLOSE_ERROR, 'Media sessions not started', '']]
  })
  assert.deepEqual(uncaught, [])
})

test('a normal end, a closed handle and a cancelled media read carry no error of the engine', async (t) => {
  const stops = {}
  const { answers, uncaught, read, cancel } = mediaReader(t, async (req, emit, signal) => {
    await emit(b4a.from('film'))
    if (req.offset === 1000) return
    await new Promise((resolve) => {
      stops[req.offset] = resolve
      signal.addEventListener('abort', resolve)
    })
  })
  for (const id of [1, 2, 3, 4]) read(id)
  await settle()
  // The app closes the handle: the media manager stops the read without an error.
  stops[2000]()
  // A seek or a stop: the reader cancels.
  cancel(3, false)
  cancel(4, true)
  await settle()

  assert.deepEqual(answers[1], { bytes: 'film', ends: [[END]] }, 'the end of the film')
  assert.deepEqual(answers[2], { bytes: 'film', ends: [[END]] }, 'closed by the app')
  assert.deepEqual(answers[3], { bytes: 'film', ends: [[CLOSE]] }, 'cancelled')
  // bare-rpc hands the reader its own words back.
  assert.deepEqual(answers[4], { bytes: 'film', ends: [[CLOSE_ERROR, 'Cancelled', 'CANCELLED']] })
  assert.deepEqual(uncaught, [])
})

// A film in the real media session manager, open as handle 1. `open` is what the engine still holds for its reads.
async function openFilm(t, { onDevice, beforeWrite = () => {} }) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-hrpc-wire-'))
  const store = new Corestore(dir)
  const core = store.get({ name: 'film' })
  await core.ready()
  const blob = await new Hyperblobs(core, { blockSize: BLOB_BLOCK_SIZE }).put(
    b4a.alloc(1_200_000, 1)
  )
  // Without its blocks and without a peer, a read waits for ever.
  if (!onDevice) await core.clear(0, core.length)
  const media = createMediaSessionManager({
    getStore: () => store.session(),
    resolveBlob: async (key) => ({ key, active: false }),
    sniffTimeoutMs: 20
  })
  t.after(async () => {
    await media.abortAll()
    await store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const hex = b4a.toString(core.key, 'hex')
  await media.open({
    kind: 'p2p',
    key: 'film',
    blobs: hex,
    blobSpec: c.encode(blobSpecEncoding, blob),
    purpose: 'play'
  })

  const streams = []
  const signals = []
  const onMediaRead = HRPC.prototype.onMediaRead
  t.mock.method(HRPC.prototype, 'onMediaRead', function (handler) {
    return onMediaRead.call(this, (outStream) => {
      streams.push(outStream)
      return handler(outStream)
    })
  })
  let reads = 0
  let writes = 0
  let written = 0
  const readStream = async (req, emit, signal) => {
    reads++
    signals.push(signal)
    const counted = async (chunk) => {
      writes++
      beforeWrite(++written)
      await emit(chunk)
      writes--
    }
    try {
      await media.readStream(req, counted, signal)
    } finally {
      reads--
    }
  }
  const open = () => ({
    reads,
    writes,
    streams: streams.filter((s) => !s.destroyed || !s.writeStream.destroyed).length,
    listeners:
      streams.reduce((n, s) => n + s.listenerCount('close') + s.listenerCount('drain'), 0) +
      signals.reduce((n, s) => n + getEventListeners(s, 'abort').length, 0)
  })
  return { hex, media, readStream, open }
}

const NOTHING = { reads: 0, writes: 0, streams: 0, listeners: 0 }
// The film is on a real disk, so a busy machine can need more than one settle. The asserts say if it never came.
async function until(check) {
  for (let i = 0; i < 50 && !check(); i++) await settle()
  await settle()
}
const nothing = (open) => until(() => isDeepStrictEqual(open(), NOTHING))

for (const withErr of [false, true]) {
  const how = withErr ? 'with an error' : 'without an error'

  test(`a reader that cancels ${how} while its media read waits for bytes leaves nothing open`, async (t) => {
    const { readStream, open } = await openFilm(t, { onDevice: false })
    const { answers, uncaught, read, cancel } = mediaReader(t, readStream)
    read(1, 1_000_000)
    await until(() => open().reads === 1 && answers[1])
    assert.equal(open().reads, 1, 'the read waits')
    assert.equal(answers[1].bytes, '')
    cancel(1, withErr)
    await nothing(open)

    assert.deepEqual(open(), NOTHING)
    assert.deepEqual(uncaught, [])
  })

  test(`a paused reader that cancels ${how} leaves nothing open`, async (t) => {
    const { readStream, open } = await openFilm(t, { onDevice: true })
    const { uncaught, read, pause, cancel } = mediaReader(t, readStream)
    read(1, 1_000_000)
    pause(1)
    await until(() => open().writes === 1)
    assert.equal(open().writes, 1, 'a write waits for the reader')
    cancel(1, withErr)
    await nothing(open)

    assert.deepEqual(open(), NOTHING)
    assert.deepEqual(uncaught, [])
  })
}

test('a film that is closed while its reader is paused leaves nothing open', async (t) => {
  const { media, readStream, open } = await openFilm(t, { onDevice: true })
  const { answers, uncaught, read, pause } = mediaReader(t, readStream)
  read(1, 1_000_000)
  pause(1)
  await until(() => open().writes === 1)
  assert.equal(open().writes, 1, 'a write waits for the reader')
  await media.close(1)
  await nothing(open)

  assert.deepEqual(open(), NOTHING)
  assert.deepEqual(answers[1].ends, [[CLOSE_ERROR, 'Unknown media handle', '']])
  assert.deepEqual(uncaught, [])
})

// How the engine itself closes films (src/node/blobs.js): one film at a vault lock or when its cache is cleared, or all
// of them but the one to keep.
for (const [how, only, opts] of [
  ['one film', true, {}],
  ['all films', false, {}],
  ['all films but another', false, { exceptHex: 'ab'.repeat(32) }]
]) {
  test(`a paused reader never gets a short film with a clean end when the engine closes ${how}`, async (t) => {
    // The last of the two chunks waits for the reader.
    const { hex, media, readStream, open } = await openFilm(t, {
      onDevice: true,
      beforeWrite: (n) => n === 2 && pause(1)
    })
    const { answers, uncaught, read, pause } = mediaReader(t, readStream)
    read(1, 122_880)
    await until(() => answers[1]?.bytes.length === 61_440 && open().writes === 1)
    assert.equal(open().writes, 1, 'the last chunk waits for the reader')
    await media.abortAll(only ? hex : null, opts)
    await nothing(open)

    assert.equal(answers[1].bytes.length, 61_440)
    assert.deepEqual(answers[1].ends, [[CLOSE_ERROR, 'Unknown media handle', '']])
    assert.deepEqual(open(), NOTHING)
    assert.deepEqual(uncaught, [])
  })
}

test('with an hrpc that has no writeStream a failed media read still closes, and the log says so', async (t) => {
  const onMediaRead = HRPC.prototype.onMediaRead
  t.mock.method(HRPC.prototype, 'onMediaRead', function (handler) {
    return onMediaRead.call(this, (outStream) =>
      handler(
        new Proxy(outStream, {
          get(target, name) {
            if (name === 'writeStream') return undefined
            const value = target[name]
            return typeof value === 'function' ? value.bind(target) : value
          }
        })
      )
    )
  })
  const log = t.mock.method(logger, 'event', () => {})
  const { answers, uncaught, read } = mediaReader(t, async () => {
    throw suspending()
  })
  read(1)
  await settle()

  assert.deepEqual(answers[1], { bytes: '', ends: [[CLOSE]] })
  assert.deepEqual(uncaught, [])
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments[2]),
    ['media read error not sent']
  )
})
