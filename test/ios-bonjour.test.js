// Guards against writing raw frames to Bare.IPC from ios/bonjour.cjs:
// Bonjour messages must flow through worklet/hrpc-server.js so binary HRPC
// framing stays intact on iOS instead of triggering frameTooLarge.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { Duplex } from 'streamx'
import HRPC from '../spec/ipc-hrpc/index.js'
import { createProtocolBridge } from '../worklet/hrpc-server.js'

const require = createRequire(import.meta.url)

function createPipePair() {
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

test('ios/bonjour.cjs routes events through HRPC without writing to Bare.IPC', async (t) => {
  const previousBare = globalThis.Bare
  const bare = new EventEmitter()
  const rawWrites = []
  bare.IPC = {
    write(chunk) {
      rawWrites.push(chunk)
    }
  }
  globalThis.Bare = bare

  const [clientEnd, serverEnd] = createPipePair()
  createProtocolBridge(serverEnd, {
    workerMethods: {
      ping: async () => ({ ok: true })
    }
  })
  const client = new HRPC(clientEnd)
  const receivedEvents = []
  client.onWorkerEvent((msg) => {
    receivedEvents.push({ name: msg.name, payload: JSON.parse(msg.payloadJson) })
  })

  const bonjourPath = require.resolve('../ios/bonjour.cjs')
  delete require.cache[bonjourPath]
  t.after(() => {
    clientEnd.destroy()
    serverEnd.destroy()
    delete require.cache[bonjourPath]
    if (previousBare === undefined) delete globalThis.Bare
    else globalThis.Bare = previousBare
  })

  // Switch the bridge into HRPC mode just as ios/Runtime/WorkerRPC.swift does on startup.
  const firstPing = await client.controlCall({ method: 'ping', paramsJson: '{}' })
  assert.deepEqual(JSON.parse(firstPing.resultJson), { ok: true })

  const { Bonjour } = require(bonjourPath)
  const bonjour = new Bonjour()
  const browser = bonjour.find({ type: 'hyperdht-mdns', protocol: 'udp' })
  const pub = bonjour.publish({
    name: 'pt-test',
    type: 'peartube-cast',
    protocol: 'tcp',
    port: 8176
  })
  browser.stop()
  pub.stop()

  // Subsequent HRPC calls must still succeed (raw writes onto Bare.IPC corrupt HRPC framing).
  const secondPing = await client.controlCall({ method: 'ping', paramsJson: '{}' })
  assert.deepEqual(JSON.parse(secondPing.resultJson), { ok: true })

  assert.equal(rawWrites.length, 0, 'ios/bonjour.cjs must not write raw bytes onto Bare.IPC')
  assert.deepEqual(
    receivedEvents.map((e) => [e.name, e.payload.operation]),
    [
      ['bonjour', 'browse'],
      ['bonjour', 'publish'],
      ['bonjour', 'stop'],
      ['bonjour', 'stop']
    ]
  )
})
