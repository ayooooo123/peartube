// The AVI demuxer's packet times are the display clock, but a decoder can release a picture on
// the packet after the one that carried it. A no-B-frame MPEG-4 AVI releases the first picture on
// the 40 ms-later packet; its label must come from the picture's container stamp, not that packet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const wasmPath = join(root, 'web/assets/peartube_web.wasm')
// Generated with:
// ffmpeg -nostdin -v error -y -f lavfi -i testsrc2=size=32x32:rate=25 -frames:v 10 \
//   -c:v mpeg4 -g 25 -bf 0 -q:v 5 -an test/fixtures/avi-no-bframes.avi
const fixturePath = join(root, 'test/fixtures/avi-no-bframes.avi')
const FPS = 25
const FRAMES = 6

const ABI = await (async () => {
  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {
    env: { host_stream_len: () => 0n, host_read_at: () => 0 }
  })
  instance.exports.pt_abi_json()
  const ptr = instance.exports.pt_json_ptr() >>> 0
  const len = instance.exports.pt_json_len() >>> 0
  return JSON.parse(
    new TextDecoder().decode(new Uint8Array(instance.exports.memory.buffer, ptr, len))
  )
})()

test('AVI labels without B-frames start at the first packet time', async () => {
  const bytes = readFileSync(fixturePath)
  let wasm = null
  const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {
    env: {
      host_stream_len: () => BigInt(bytes.length),
      host_read_at: (pos, dst, len) => {
        const offset = Number(pos)
        if (offset >= bytes.length) return 0
        const n = Math.min(len, bytes.length - offset)
        new Uint8Array(wasm.memory.buffer, dst, n).set(bytes.subarray(offset, offset + n))
        return n
      }
    }
  })
  wasm = instance.exports
  const json = () =>
    JSON.parse(
      new TextDecoder().decode(
        new Uint8Array(wasm.memory.buffer, wasm.pt_json_ptr() >>> 0, wasm.pt_json_len() >>> 0)
      )
    )
  assert.equal(wasm.pt_open(0, 0), 0)
  const manifest = json()
  assert.equal(
    wasm.pt_configure(manifest.defaultVideo, manifest.defaultAudio, -1, ABI.mode.software),
    0
  )
  const labels = []
  for (let guard = 0; guard < 100000 && labels.length < FRAMES; guard++) {
    const step = wasm.pt_step()
    assert.ok(step >= 0, 'decode must not fail: ' + JSON.stringify(json()))
    if (step === ABI.step.eof) break
    if (step === ABI.step.videoYuv420) {
      labels.push(wasm.pt_out_pts())
      wasm.pt_set_clock(labels.length / FPS)
    }
  }
  assert.equal(labels.length, FRAMES)
  for (let i = 0; i < FRAMES; i++) {
    assert.ok(
      Math.abs(labels[i] - i / FPS) < 0.001,
      `frame ${i} must be labeled ${(i / FPS).toFixed(3)} s, not ${labels[i].toFixed(3)} s`
    )
  }
})
