import assert from 'node:assert/strict'
import test from 'node:test'
import b4a from 'b4a'
import { Duplex } from 'streamx'
import HRPC from '../spec/ipc-hrpc/index.js'
import * as hrpcServer from '../worklet/hrpc-server.js'

function createLinkedStreams() {
  let a = null
  let b = null
  a = new Duplex({
    write(chunk, cb) {
      b.push(chunk)
      cb(null)
    },
    final(cb) {
      b.push(null)
      cb(null)
    }
  })
  b = new Duplex({
    write(chunk, cb) {
      a.push(chunk)
      cb(null)
    },
    final(cb) {
      a.push(null)
      cb(null)
    }
  })
  return [a, b]
}

test('HRPC controlStream and mediaRead work without global AbortController (Bare/QuickJS-NG)', async () => {
  assert.equal(
    typeof hrpcServer.createAbortController,
    'function',
    'worklet/hrpc-server.js must export createAbortController fallback for Bare/QuickJS-NG'
  )

  const savedAbortController = globalThis.AbortController
  globalThis.AbortController = undefined

  try {
    const fallbackAc = hrpcServer.createAbortController()
    let fired = 0
    const onOnce = () => {
      fired += 1
    }
    fallbackAc.signal.addEventListener('abort', onOnce, { once: true })
    assert.equal(fallbackAc.signal.aborted, false)
    fallbackAc.abort()
    fallbackAc.abort()
    assert.equal(fallbackAc.signal.aborted, true)
    assert.equal(fired, 1)

    const [clientPipe, serverPipe] = createLinkedStreams()
    let seenControlSignal = null
    let seenMediaSignal = null

    hrpcServer.attachHrpcServer(serverPipe, {
      workerMethods: {},
      getPeerCommands: () => ({
        has: () => true,
        async dispatchStream(method, params, onEvent, signal) {
          seenControlSignal = signal
          assert.equal(method, 'search.sources')
          assert.equal(params.query, 'batman')
          assert.equal(signal.aborted, false)
          await onEvent({ event: 'done', data: { query: 'batman', sources: [] } })
        }
      }),
      getMediaSessions: () => ({
        async readStream(req, onChunk, signal) {
          seenMediaSignal = signal
          let abortedCalled = 0
          const onAbort = () => {
            abortedCalled += 1
          }
          signal.addEventListener('abort', onAbort, { once: true })
          signal.removeEventListener('abort', onAbort)
          assert.equal(abortedCalled, 0)
          assert.equal(signal.aborted, false)
          await onChunk(b4a.from('hello'))
        }
      })
    })

    const client = new HRPC(clientPipe)

    // 1. Streaming search (controlStream) must not fail with AbortController missing
    let controlErr = null
    const controlEvents = []
    try {
      const stream = client.controlStream({
        method: 'search.sources',
        paramsJson: JSON.stringify({ query: 'batman' })
      })
      for await (const chunk of stream) {
        controlEvents.push(JSON.parse(b4a.toString(chunk)))
      }
    } catch (err) {
      controlErr = err
    }
    assert.equal(
      controlErr,
      null,
      `controlStream failed without global AbortController: ${controlErr?.message}`
    )
    assert.equal(controlEvents.length, 1)
    assert.equal(controlEvents[0].event, 'done')
    assert.ok(seenControlSignal && typeof seenControlSignal.addEventListener === 'function')

    // 2. Streaming media read (mediaRead) must not fail with AbortController missing
    let mediaErr = null
    const chunks = []
    try {
      const stream = client.mediaRead({ handle: 1, offset: 0, length: 5, chunkBytes: 4096 })
      for await (const chunk of stream) {
        chunks.push(chunk)
      }
    } catch (err) {
      mediaErr = err
    }
    assert.equal(
      mediaErr,
      null,
      `mediaRead failed without global AbortController: ${mediaErr?.message}`
    )
    assert.equal(b4a.toString(b4a.concat(chunks)), 'hello')
    assert.ok(seenMediaSignal && typeof seenMediaSignal.addEventListener === 'function')

    clientPipe.destroy()
    serverPipe.destroy()
  } finally {
    globalThis.AbortController = savedAbortController
  }
})
