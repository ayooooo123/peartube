// Guards against writing raw unframed JSON to Bare.IPC from ios/bonjour.cjs now that
// worklet/worker.js attaches bare-stow-runtime framing to Bare.IPC.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import b4a from 'b4a'

const require = createRequire(import.meta.url)

test('ios/bonjour.cjs writes valid bare-stow USER frames to Bare.IPC', (t) => {
  const previousBare = globalThis.Bare
  const bare = new EventEmitter()
  const frames = []
  bare.IPC = {
    write(chunk) {
      frames.push(chunk)
    }
  }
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

  assert.equal(frames.length, 4)
  const decoded = frames.map((frame) => {
    assert.ok(b4a.isBuffer(frame), 'frame must be a binary buffer')
    const declaredLen = b4a.readUInt32LE(frame, 0)
    assert.equal(declaredLen, frame.byteLength - 4, '4-byte LE length must match tag + payload')
    assert.equal(frame[4], 0x01, 'frame tag must be bare-stow USER (0x01)')
    const text = b4a.toString(frame.subarray(5))
    assert.ok(text.endsWith('\n'), 'JSON line payload must end with newline')
    return JSON.parse(text)
  })
  assert.deepEqual(
    decoded.map((m) => [m.event, m.operation]),
    [
      ['bonjour', 'browse'],
      ['bonjour', 'publish'],
      ['bonjour', 'stop'],
      ['bonjour', 'stop']
    ]
  )
})
