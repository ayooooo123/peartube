import test from 'node:test'
import assert from 'node:assert/strict'
import { createDiscoverVideo } from '../src/discover-video.js'

test('preferHomeRelay asks only the configured Home Relay and localizes stream URLs', async () => {
  const relayBase = 'http://192.0.2.10:8174'
  const audioToken = 'a'.repeat(48)
  const videoToken = 'b'.repeat(48)
  const calls = []
  const discover = createDiscoverVideo({
    fetchBytes: async () => {
      throw new Error('local fetch must not run for preferHomeRelay')
    },
    ubitInfo: async () => {
      throw new Error('local ubit must not run for preferHomeRelay')
    },
    homeRelayWatch: async (payload) => {
      calls.push(payload)
      return {
        baseUrl: relayBase,
        watch: {
          id: 'youtube:fJ9rUzIMcZQ',
          source: 'youtube',
          title: 'Bohemian Rhapsody',
          duration: 355,
          selectedQuality: 'audio',
          streamUrl: `/v1/discover/stream/${audioToken}`,
          directUrl: 'https://rr1.googlevideo.example/direct',
          qualities: [
            {
              id: '720p',
              label: '720p',
              height: 720,
              codec: 'vp9+opus',
              streamUrl: `/v1/discover/stream/${videoToken}`,
              directUrl: 'https://rr1.googlevideo.example/video'
            },
            {
              id: 'audio',
              label: 'Audio only',
              height: 0,
              codec: 'opus',
              streamUrl: `/v1/discover/stream/${audioToken}`,
              directUrl: 'https://rr1.googlevideo.example/audio'
            }
          ]
        }
      }
    }
  })
  const url = 'https://www.youtube.com/watch?v=fJ9rUzIMcZQ'
  const out = await discover.watch({
    url,
    source: 'youtube',
    quality: 'audio',
    audioOnly: true,
    preferHomeRelay: true
  })
  assert.deepEqual(calls, [{ url, source: 'youtube', quality: 'audio', audioOnly: true }])
  assert.match(out.streamUrl, /^\/v1\/discover\/stream\/[0-9a-f]{48}$/)
  const audio = out.qualities.find((q) => q.id === 'audio')
  assert.ok(audio)
  assert.equal(audio.streamUrl, out.streamUrl)
  assert.equal('directUrl' in audio, false)
  assert.equal('directUrl' in out.qualities[0], false)
  assert.equal('directUrl' in out, false)

  const unavailable = createDiscoverVideo({
    fetchBytes: async () => {
      throw new Error('local fetch must not run without a Home Relay')
    },
    ubitInfo: async () => {
      throw new Error('local ubit must not run without a Home Relay')
    }
  })
  await assert.rejects(
    unavailable.watch({ url, source: 'youtube', audioOnly: true, preferHomeRelay: true }),
    (err) => err?.status === 503
  )
})
