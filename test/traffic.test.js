import test from 'node:test'
import assert from 'node:assert/strict'
import b4a from 'b4a'
import { createTrafficGate } from '../src/traffic.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const fakeConn = (key) => ({
  remotePublicKey: key,
  destroyed: false,
  rawBytesWritten: 0,
  pause: () => {},
  resume: () => {}
})

// Every relay marks its relay peers bulk, so a gate with no upload cap must still drop a closed bulk connection:
// before, each reconnect kept one more and `bulkPeers` grew until shutdown.
test('a closed bulk connection is dropped without an upload cap', async (t) => {
  const marks = []
  const gate = createTrafficGate({
    node: {
      privateRouting: false,
      peerConnections: () => [],
      onConnection: () => () => {},
      markBulkPeer: (hex, on) => marks.push([hex, on]),
      isSourcePeer: () => false
    }
  })
  t.after(() => gate.stop())
  const key = b4a.alloc(32, 0xaa)
  const hex = b4a.toString(key, 'hex')
  const first = fakeConn(key)
  gate.markBulk(first)

  // The peer reconnects: the old connection closes and a new one is marked.
  first.destroyed = true
  const second = fakeConn(key)
  gate.markBulk(second)
  await sleep(600)
  assert.equal(gate.info().bulkPeers, 1, 'only the live connection stays bulk')

  second.destroyed = true
  await sleep(600)
  assert.equal(gate.info().bulkPeers, 0)
  assert.deepEqual(
    marks,
    [
      [hex, true],
      [hex, true],
      [hex, false]
    ],
    'the peer stops being bulk once its last connection closes'
  )
})
