import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import b4a from 'b4a'
import c from 'compact-encoding'
import { Duplex } from 'streamx'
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

test('media reads that a suspend ends close for their reader and raise no uncaught error', async (t) => {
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
  const suspends = []
  attachHrpcServer(serverSide, {
    workerMethods: {},
    getPeerCommands: () => null,
    getMediaSessions: () => ({
      readStream: () => new Promise((_resolve, reject) => suspends.push(reject))
    }),
    onHostEvent: () => {}
  })

  const closed = []
  let rx = b4a.alloc(0)
  clientSide.on('data', (chunk) => {
    rx = b4a.concat([rx, chunk])
    while (rx.length >= 4 && rx.length >= 4 + rx.readUInt32LE(0)) {
      const end = 4 + rx.readUInt32LE(0)
      const st = { start: 4, end, buffer: rx }
      const type = c.uint.decode(st)
      const id = c.uint.decode(st)
      if (type === 2) clientSide.write(encStreamFlags(id, 0x201, false))
      // STREAM_CLOSE (0x02)
      if (type === 3 && (c.uint.decode(st) & 0x02) !== 0) closed.push(id)
      rx = rx.subarray(end)
    }
  })

  for (const id of [1, 2, 3]) {
    clientSide.write(encReq(id, 1, encMediaReadReq(1, id * 1000, 1000)))
  }
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(suspends.length, 3, 'three reads are open')
  for (const reject of suspends) {
    reject(Object.assign(new Error('the node is suspending'), { code: 'MEDIA_SUSPENDED' }))
  }
  await new Promise((resolve) => setTimeout(resolve, 40))

  assert.deepEqual(closed, [1, 2, 3], 'no reader is left waiting')
  assert.deepEqual(uncaught, [], 'nothing reaches the app as a fatal error')
})
