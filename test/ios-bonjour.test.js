// Guards against writing raw unframed JSON to Bare.IPC from ios/bonjour.cjs once
// worklet/worker.js attaches bare-stow-runtime framing to Bare.IPC.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

test('ios/bonjour.cjs routes events via framed workerSend without raw Bare.IPC writes', (t) => {
  const previousBare = globalThis.Bare
  const bare = new EventEmitter()
  let rawWrites = 0
  bare.IPC = {
    write() {
      rawWrites++
    }
  }
  const framed = []
  bare.on('workerSend', (msg) => framed.push(msg))
  globalThis.Bare = bare
  const bonjourPath = require.resolve('../ios/bonjour.cjs')
  delete require.cache[bonjourPath]
  t.after(() => {
    delete require.cache[bonjourPath]
    if (previousBare === undefined) delete globalThis.Bare
    else globalThis.Bare = previousBare
  })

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

  assert.equal(rawWrites, 0, 'raw Bare.IPC.write must not be called when workerSend is registered')
  assert.equal(framed.length, 4)
  assert.deepEqual(
    framed.map((m) => [m.event, m.operation]),
    [
      ['bonjour', 'browse'],
      ['bonjour', 'publish'],
      ['bonjour', 'stop'],
      ['bonjour', 'stop']
    ]
  )
})

test('worklet/worker.js wires workerSend through its bare-stow framed sender', () => {
  const src = readFileSync(new URL('../worklet/worker.js', import.meta.url), 'utf8')
  assert.match(src, /Bare\.on\(['"]workerSend['"],\s*send\)/)
  assert.match(src, /Bare\.off\(['"]workerSend['"],\s*send\)/)
})
