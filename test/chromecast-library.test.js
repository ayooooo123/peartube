import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import createTestnet from 'hyperdht/testnet.js'
import { createChromecastController } from '../src/cast-chromecast.js'
import { APP, NS } from '../src/castv2.js'
import { createApi } from '../src/http.js'
import { createNode } from '../src/index.js'
import { mediaInfo } from '../src/resolution.js'
import { normalizeAudioCodec, normalizeVideoCodec } from '../src/source-resolver.js'

// One second of H.264 (160x120) and AAC, as FFmpeg wrote it; the .mkv holds the same streams.
const film = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url))

// A Chromecast that runs the receiver app already and plays each load.
class Chromecast extends EventEmitter {
  constructor(loads) {
    super()
    this.loads = loads
  }

  async connect() {}

  send(destination, namespace) {
    if (namespace === NS.DASHCAST) {
      setImmediate(() =>
        this.emit('message', { namespace: NS.PROBE, payload: { type: 'ready', capabilities: {} } })
      )
    }
  }

  async request(destination, namespace, payload) {
    if (namespace === NS.MEDIA && payload.type === 'LOAD') {
      this.loads.push(payload.media)
      const status = [{ mediaSessionId: 1, playerState: 'PLAYING', currentTime: 0 }]
      return { type: 'MEDIA_STATUS', status }
    }
    const applications = [{ appId: APP.DASHCAST, sessionId: 's1', transportId: 't1' }]
    return { type: 'RECEIVER_STATUS', status: { applications } }
  }

  waitFor(match) {
    return new Promise((resolve) => {
      const onMessage = (message) => {
        if (!match(message)) return
        this.off('message', onMessage)
        resolve(message)
      }
      this.on('message', onMessage)
    })
  }

  close() {}
}

// Publishes `bytes` on a real node and casts it by its key, with the media probe of the real API.
async function castByKey(t, bytes) {
  const dir = mkdtempSync(join(tmpdir(), 'peartube-chromecast-library-'))
  const testnet = await createTestnet(3)
  const node = await createNode({ storage: join(dir, 'node'), bootstrap: testnet.bootstrap })
  const api = createApi({ node })
  const loads = []
  const chromecast = createChromecastController({
    getLanHost: () => '192.168.8.10',
    getApiPort: () => 8174,
    getNode: () => node,
    probeMedia: (url) => api.probeMedia(url),
    createClient: () => new Chromecast(loads)
  })
  t.after(async () => {
    await chromecast.close()
    await node.close()
    await testnet.destroy()
    rmSync(dir, { recursive: true, force: true })
  })
  const { key } = await node.publish({ id: 'clip:tiny', title: 'Tiny' }, Readable.from([bytes]))
  const outcome = await chromecast.play({ host: '192.168.8.55', key }).catch((err) => err)
  return { outcome, loads }
}

test('an H.264 and AAC MP4 of the library plays on a 2nd-gen Chromecast', async (t) => {
  const { outcome, loads } = await castByKey(t, film('tiny-h264-aac.mp4'))
  assert.equal(outcome.ok, true, outcome.message)
  assert.equal(loads.length, 1)
  assert.equal(loads[0].contentType, 'video/mp4')
  assert.match(loads[0].contentUrl, /^http:\/\/192\.168\.8\.10:8174\/v1\/blob\?/)
})

test('a Matroska film of the library is refused before anything reaches the Chromecast', async (t) => {
  const { outcome, loads } = await castByKey(t, film('tiny-h264-aac.mkv'))
  assert.equal(outcome.status, 422)
  assert.deepEqual(outcome.formats, [
    { container: 'mkv', video: 'h264', audio: 'aac', height: 120, protocol: 'http' }
  ])
  assert.deepEqual(loads, [])
})

test('the resolver knows the codec names that the probe gives', async () => {
  const bytes = film('tiny-h264-aac.mp4')
  const media = await mediaInfo(async (start, end) => bytes.subarray(start, end + 1))
  assert.equal(normalizeVideoCodec(media.video[0].codec), 'h264')
  assert.equal(media.video[0].height, 120)
  assert.equal(normalizeAudioCodec(media.audio[0].codec), 'aac')
  // The other names of src/resolution.js for what a Chromecast profile lists or refuses.
  for (const [name, codec] of [
    ['HEVC', 'hevc'],
    ['AV1', 'av1'],
    ['VP9', 'vp9'],
    ['VP8', 'vp8']
  ]) {
    assert.equal(normalizeVideoCodec(name), codec)
  }
  for (const [name, codec] of [
    ['Opus', 'opus'],
    ['AC-3', 'ac3'],
    ['E-AC-3', 'eac3'],
    ['DTS-HD MA', 'dts'],
    ['TrueHD', 'dts'],
    ['FLAC', 'flac'],
    ['MP3', 'mp3']
  ]) {
    assert.equal(normalizeAudioCodec(name), codec)
  }
})
