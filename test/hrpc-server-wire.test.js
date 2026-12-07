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
