import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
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

// Real files of 0.4 seconds as FFmpeg wrote them, 64x48 with AAC sound: H.264 in MP4, the same streams in Matroska,
// and HEVC (hvc1) in MP4.
const film = (name) => Buffer.from(FILMS[name], 'base64')
const FILMS = {
  // prettier-ignore
  'h264.mp4': `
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
cHBsAAAAAAAAAAAAAAAACGlsc3Q=`,
  // prettier-ignore
  'h264.mkv': `
GkXfo6NChoEBQveBAULygQRC84EIQoKIbWF0cm9za2FCh4EEQoWBAhhTgGcBAAAAAAAGNxFNm3TAv4R0GL+wTbuLU6uEFUmpZlOsgaFNu4tTq4QWVK5r
U6yBzE27jFOrhBJUw2dTrIIBxU27jFOrhBxTu2tTrIIGG+wBAAAAAAAAUwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAFUmpZqa/hH6FSbwq17GDD0JATYCETGF2ZldBhExhdmZEiYhAe+AAAAAAABZUrmtA
87+EcKjGM64BAAAAAAAAi9eBAXPFiAAAAAAAAAABnIEAIrWcg3VuZIaPVl9NUEVHNC9JU08vQVZDg4EBI+ODhAvrwgDglLCBQLqBMJqBAlWwiFW3gQFV
uIECVe6BAOwBAAAAAAAAAgAAY6KvAWQACv/hABlnZAAKrHIERHsBEAAAAwAQAAADAKDxIlhGAQAHaOhDgZSyLP34+ACuAQAAAAAAAFDXgQJzxYgAAAAA
AAAAApyBACK1nIN1bmSGhUFfQUFDVqqEAsSd5YOBAiPjg4QCxJ3l4ZGfgQG1iEDViIAAAAAAYmSBIFXugQBjooUTiFblABJUw2fwv4R+oMlOc3OyY8CL
Y8WIAAAAAAAAAAFnyKFFo4hEVVJBVElPTkSHkzAwOjAwOjAwLjQwMDAwMDAwMABzc7JjwItjxYgAAAAAAAAAAmfIoUWjiERVUkFUSU9ORIeTMDA6MDA6
MDAuNDQ2MDAwMDAwAB9DtnVD27+ElW7l2eeBAKPeggAAgAEwT6jMVKJUx+nM8T21bUkkkkkkkE9Oz07PTtmsMdOx1lZ0dnZ//UfY69c2DAyKgDGzZsGR
IkQMbNmwZFKillNm5UUsssssssssssssssssssssssssssssvKNAioEAAIAAAACCZYiBAH96QUZbW6/E4Kddj+a9LgozHTtBeOhzGmgh98r7N0BOz1ah
eL7Jqr6DUDSvj/eAd/j1n8CCiRu2eL7Yifc/WC6RYKlWCRrxQF6dNvBSodtX9DDaark9BHn2Ic97RikTlthYcnxTZ+tby181J2Ti7rOSA4IxKdEbjENH
WDzG/6P3ggAugAEakNqKcWS4slxZLh//d/+/xetX3//W/9/rri79//6v/z9+uL4/T/+r/9vjrWoDO7MMgzLIMDPPX6mK9hOLYEZGMRqIqNcVH0io+kVH
03cSoMc3Gp+SN6UwE2ojMijZFG9FG9EHoopw89Aa6ExU88888/CjyoIAXIABLO+L4GSeKd+P29f4+vp5cNVdrkaWD5MyXfeE751e40AfDYHvoAyfAGf3
APmbCfcg/8GCfdQf+AAuEP/DYHuQHxmCe2Xgo8SCAIuAAOwvh+BvbdeN/P/9r5/+f/0hfG9d6yWfb73g34YSlrlrlLDFFrlOeabrrq1syf5TrUkrCCqs
uFUxMajTMzBbgKPGggC5gAE+L4AysZv/3Tmu8n/7eP/P+bkves1iaqvfzqgStKYYZ4Z9A+2f/Tn+SyQWtstkXssjZtRUUWG9bQuWCNoiNoTBF6PEggDo
gAD0L4fgSnOd75//vft/7//pxJrOKZe9M9/rWxW9ZQ1V1fnWMUWrVWGpCCEla1tWZBVKuFOVZ57pC40s5OcCrXyjlIEAyAAAAAAMQZoILY//oX04L7yA
o8uCARaAAT4vgCSLGM3/73ivHef2+3/X/N3Wl71Ml71+nxqAHooWte4rZPUA22FgEFrRRbIxjaMVrLZ1ErGydLGy23IJ7QvlhoKminCjw4IBRYAA9C+K
AvJPVc9+v/7X6f+//6dWVrN8RvT17TYQ8iZCH3zvxmBhs41Po2alaqQKwzNR+7ugV9CgESl6l71sVX6jzIIBc4ABRC+L4CpV8zn9PX+euNXLkki5IkFy
Yz/ZPYbwTdcIxtHzHgUhj7RvH2LsNhcneNoqN4FJGfan5j7F2GwuTGNo+Y8BJGe4R8Cg1KHIggGiAAFML4vgFXu914eeNXLSS5JEkgTCfMn3LI3nh94T
5h7j4M7C+2IRmGcZDOwnzD3HwZ2F9tOgZhnD5nYQ2NAyB0n2xCOAm4EcdaKEARIJEBxTu2uXv4S+qBStu4+zgQC3iveBAfGCAjrwgWk=`,
  // prettier-ignore
  'hevc.mp4': `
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`
}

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
  const { outcome, loads } = await castByKey(t, film('h264.mp4'))
  assert.equal(outcome.ok, true, outcome.message)
  assert.equal(loads.length, 1)
  assert.equal(loads[0].contentType, 'video/mp4')
  assert.match(loads[0].contentUrl, /^http:\/\/192\.168\.8\.10:8174\/v1\/blob\?/)
})

test('a Matroska film of the library is refused before anything reaches the Chromecast', async (t) => {
  const { outcome, loads } = await castByKey(t, film('h264.mkv'))
  assert.equal(outcome.status, 422)
  assert.deepEqual(outcome.formats, [
    { container: 'mkv', video: 'h264', audio: 'aac', height: 48, protocol: 'http' }
  ])
  assert.deepEqual(loads, [])
})

test('an HEVC film in MP4 is refused for its codec, not its container', async (t) => {
  const { outcome, loads } = await castByKey(t, film('hevc.mp4'))
  assert.equal(outcome.status, 422)
  assert.deepEqual(outcome.formats, [
    { container: 'mp4', video: 'hevc', audio: 'aac', height: 48, protocol: 'http' }
  ])
  assert.deepEqual(loads, [])
})

test('the resolver knows the codec names that the probe gives', async () => {
  const bytes = film('h264.mp4')
  const media = await mediaInfo(async (start, end) => bytes.subarray(start, end + 1))
  assert.equal(normalizeVideoCodec(media.video[0].codec), 'h264')
  assert.equal(media.video[0].height, 48)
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
