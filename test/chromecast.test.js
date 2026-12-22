import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PROFILES, parseChromeMajor, profileForDevice } from '../src/device-profile.js'
import { resolveForDevice } from '../src/source-resolver.js'
import { APP, CastClient, NS, decodeBody, encodeFrame, launchGate } from '../src/castv2.js'
import {
  buildMdnsQuery,
  extractDevicesFromRecords,
  parseMdnsPacket,
  parseSsdpResponse
} from '../src/chromecast-discovery.js'
import { createChromecastController } from '../src/cast-chromecast.js'
import { createApi } from '../src/http.js'

class MockCastClient extends EventEmitter {
  constructor(opts, handler) {
    super()
    this.opts = opts
    this.handler = handler
    this.sent = []
    this.connected = false
    this.closed = false
    this.requestId = 0
  }

  async connect() {
    this.connected = true
  }

  send(destination, namespace, payload) {
    this.sent.push({ destination, namespace, payload })
    this.handler?.onSend?.(this, { destination, namespace, payload })
  }

  async request(destination, namespace, payload) {
    const requestId = ++this.requestId
    const full = { ...payload, requestId }
    this.sent.push({ destination, namespace, payload: full })
    if (this.handler?.onRequest) {
      return this.handler.onRequest(this, { destination, namespace, payload: full })
    }
    return { type: 'OK', requestId }
  }

  waitFor(match, timeoutMs, label) {
    return new Promise((resolve, reject) => {
      const onMsg = (msg) => {
        if (!match(msg)) return
        clearTimeout(timer)
        this.off('message', onMsg)
        resolve(msg)
      }
      const timer = setTimeout(() => {
        this.off('message', onMsg)
        reject(new Error(`timeout waiting for ${label}`))
      }, timeoutMs)
      this.on('message', onMsg)
    })
  }

  close() {
    this.closed = true
    this.emit('close')
  }
}

test('device-profile classifies 2nd-gen vs Ultra/4K/Google TV/Shield', () => {
  const gen2Ua =
    'Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/90.0.4430.225 Safari/537.36 CrKey/1.56.500000'
  assert.equal(parseChromeMajor(gen2Ua), 90)

  const def = profileForDevice({})
  assert.equal(def.id, 'chromecast-2nd-gen')
  assert.deepEqual(def.containers, ['mp4'])
  assert.deepEqual(def.video, ['h264'])
  assert.deepEqual(def.audio, ['aac'])
  assert.equal(def.maxHeight, 1080)
  assert.equal(def.hls, false)

  assert.equal(
    profileForDevice({ model: 'Chromecast', userAgent: gen2Ua }).id,
    'chromecast-2nd-gen'
  )
  assert.equal(profileForDevice({ model: 'Eureka Dongle' }).id, 'chromecast-2nd-gen')
  assert.equal(profileForDevice({ model: 'Chromecast (3rd gen)' }).id, 'chromecast-2nd-gen')

  const ultra = profileForDevice({ model: 'Chromecast Ultra' })
  assert.equal(ultra.id, 'chromecast-ultra-4k')
  assert.deepEqual(ultra.containers, ['mp4', 'ts'])
  assert.deepEqual(ultra.video, ['h264', 'vp9', 'av1'])
  assert.deepEqual(ultra.audio, ['aac', 'opus'])
  assert.equal(ultra.maxHeight, 2160)
  assert.equal(ultra.hls, true)

  assert.equal(profileForDevice({ model: 'Chromecast with Google TV' }).id, 'chromecast-ultra-4k')
  assert.equal(profileForDevice({ model: 'SHIELD Android TV' }).id, 'chromecast-ultra-4k')
})

test('source-resolver selects MP4 H.264/AAC and enforces maxHeight + 1080p30 preference on 2nd-gen', () => {
  const ubitInfo = {
    id: 'YE7VzlLtp-4',
    formats: [
      {
        id: 'timeline-0',
        url: 'https://cdn.example/sb.jpg',
        ext: 'mhtml',
        vcodec: 'none',
        acodec: 'none'
      },
      {
        id: '313',
        url: 'https://cdn.example/4k.webm',
        ext: 'webm',
        vcodec: 'vp9',
        acodec: 'none',
        height: 2160
      },
      {
        id: '248',
        url: 'https://cdn.example/1080.webm',
        ext: 'webm',
        vcodec: 'vp9',
        acodec: 'opus',
        height: 1080
      },
      {
        id: '4kmp4',
        url: 'https://cdn.example/4k.mp4',
        ext: 'mp4',
        vcodec: 'avc1.640033',
        acodec: 'mp4a.40.2',
        height: 2160,
        fps: 30
      },
      {
        id: '1080p60',
        url: 'https://cdn.example/1080p60.mp4',
        ext: 'mp4',
        vcodec: 'avc1.64002a',
        acodec: 'mp4a.40.2',
        height: 1080,
        fps: 60
      },
      {
        id: '1080p30',
        url: 'https://cdn.example/1080p30.mp4',
        ext: 'mp4',
        vcodec: 'avc1.640029',
        acodec: 'mp4a.40.2',
        height: 1080,
        fps: 30
      },
      {
        id: '18',
        url: 'https://cdn.example/360.mp4',
        ext: 'mp4',
        vcodec: 'avc1.42001E',
        acodec: 'mp4a.40.2',
        height: 360,
        fps: 30
      }
    ]
  }

  const picked2nd = resolveForDevice(ubitInfo, PROFILES.chromecast2ndGen)
  assert.equal(picked2nd.error, undefined)
  assert.equal(picked2nd.url, 'https://cdn.example/1080p30.mp4')
  assert.equal(picked2nd.contentType, 'video/mp4')
  assert.equal(picked2nd.height, 1080)
  assert.equal(picked2nd.codec, 'h264')
  assert.equal(picked2nd.container, 'mp4')
  assert.equal(picked2nd.audioCodec, 'aac')

  const pickedUltra = resolveForDevice(ubitInfo, PROFILES.chromecastUltra4k)
  assert.equal(pickedUltra.url, 'https://cdn.example/4k.mp4')
  assert.equal(pickedUltra.height, 2160)
})

test('source-resolver handles InnerTube streamingData and discover-video qualities', () => {
  const innerTube = {
    streamingData: {
      formats: [
        {
          itag: 18,
          url: 'https://yt.example/18.mp4',
          mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"',
          height: 360,
          fps: 30
        }
      ],
      adaptiveFormats: [
        {
          itag: 248,
          url: 'https://yt.example/248.webm',
          mimeType: 'video/webm; codecs="vp9"',
          height: 1080
        },
        { itag: 251, url: 'https://yt.example/251.webm', mimeType: 'audio/webm; codecs="opus"' },
        {
          itag: 140,
          url: 'https://yt.example/140.m4a',
          mimeType: 'audio/mp4; codecs="mp4a.40.2"',
          averageBitrate: 128000
        }
      ]
    }
  }
  const ytPick = resolveForDevice(innerTube, PROFILES.chromecast2ndGen)
  assert.equal(ytPick.url, 'https://yt.example/18.mp4')
  assert.equal(ytPick.container, 'mp4')
  assert.equal(ytPick.codec, 'h264')
  assert.equal(ytPick.audioCodec, 'aac')

  const audioPick = resolveForDevice(innerTube, PROFILES.chromecast2ndGen, { audioOnly: true })
  assert.equal(audioPick.url, 'https://yt.example/140.m4a')
  assert.equal(audioPick.audioCodec, 'aac')

  const discoverWatch = {
    qualities: [
      { id: '1080p', height: 1080, codec: 'vp9+opus', streamUrl: '/v1/discover/stream/aaa' },
      {
        id: '720p',
        height: 720,
        codec: 'h264+aac',
        directUrl: 'https://cdn.example/720.mp4',
        streamUrl: '/v1/discover/stream/bbb'
      }
    ]
  }
  const discPick = resolveForDevice(discoverWatch, PROFILES.chromecast2ndGen, {
    preferRelayUrl: true
  })
  assert.equal(discPick.url, '/v1/discover/stream/bbb')
  assert.equal(discPick.container, 'mp4')
  assert.equal(discPick.codec, 'h264')
})

test('source-resolver fails closed on WebM-only, HLS-only, and over-maxHeight ladders for 2nd-gen', () => {
  const webmOnly = {
    formats: [
      {
        id: '248',
        url: 'https://cdn.example/v.webm',
        ext: 'webm',
        vcodec: 'vp9',
        acodec: 'opus',
        height: 1080
      },
      {
        id: '247',
        url: 'https://cdn.example/v720.webm',
        ext: 'webm',
        vcodec: 'vp9',
        acodec: 'opus',
        height: 720
      }
    ]
  }
  const resWebm = resolveForDevice(webmOnly, PROFILES.chromecast2ndGen)
  assert.equal(resWebm.error, 'not playable on this device')
  assert.equal(resWebm.url, undefined)
  assert.equal(resWebm.formats.length, 2)
  assert.deepEqual(resWebm.formats[0], {
    container: 'webm',
    video: 'vp9',
    audio: 'opus',
    height: 1080,
    protocol: 'http'
  })

  const hlsOnly = {
    formats: [
      {
        id: 'hls-720',
        url: 'https://cdn.example/chunklist.m3u8',
        proto: 'hls',
        ext: 'ts',
        vcodec: 'avc1.64001f',
        acodec: 'mp4a.40.2',
        height: 720
      }
    ]
  }
  const resHls2nd = resolveForDevice(hlsOnly, PROFILES.chromecast2ndGen)
  assert.equal(resHls2nd.error, 'not playable on this device')
  assert.equal(resHls2nd.formats[0].protocol, 'hls')

  const resHlsUltra = resolveForDevice(hlsOnly, PROFILES.chromecastUltra4k)
  assert.equal(resHlsUltra.error, undefined)
  assert.equal(resHlsUltra.url, 'https://cdn.example/chunklist.m3u8')
  assert.equal(resHlsUltra.container, 'ts')

  const only4k = {
    formats: [
      {
        id: '4k',
        url: 'https://cdn.example/4k.mp4',
        ext: 'mp4',
        vcodec: 'avc1.640033',
        acodec: 'mp4a.40.2',
        height: 2160
      }
    ]
  }
  assert.equal(
    resolveForDevice(only4k, PROFILES.chromecast2ndGen).error,
    'not playable on this device'
  )

  const hevcProbe = {
    url: 'http://192.168.1.5:8174/v1/blob?id=1',
    media: {
      container: 'mp4',
      video: [{ codec: 'hevc', width: 1920, height: 1080 }],
      audio: [{ codec: 'aac' }]
    }
  }
  assert.equal(
    resolveForDevice(hevcProbe, PROFILES.chromecast2ndGen).error,
    'not playable on this device'
  )
})

test('castv2 encodes/decodes frames, reassembles chunks, auto-pongs, and enforces read-only mode', () => {
  const payload = { type: 'LOAD', requestId: 7, title: 'Café 🎬', currentTime: 12.5 }
  const frame = encodeFrame({
    source: 'sender-1',
    destination: 'transport-42',
    namespace: NS.MEDIA,
    payload
  })
  const bodyLen = frame.readUInt32BE(0)
  assert.equal(bodyLen, frame.length - 4)
  const decoded = decodeBody(frame.subarray(4))
  assert.equal(decoded.source, 'sender-1')
  assert.equal(decoded.destination, 'transport-42')
  assert.equal(decoded.namespace, NS.MEDIA)
  assert.deepEqual(decoded.payload, payload)

  // Test fragmented + coalesced delivery and automatic PING -> PONG.
  const client = new CastClient({ host: '127.0.0.1', allowLaunch: false })
  const written = []
  client.socket = {
    destroyed: false,
    write: (buf) => written.push(buf),
    end: () => {},
    destroy: () => {}
  }
  const received = []
  client.on('message', (m) => received.push(m))

  const pingFrame = encodeFrame({
    source: 'receiver-0',
    destination: 'sender-peartube',
    namespace: NS.HEARTBEAT,
    payload: { type: 'PING' }
  })
  const combined = Buffer.concat([pingFrame, frame])
  client.onData(combined.subarray(0, 7))
  client.onData(combined.subarray(7, pingFrame.length + 5))
  client.onData(combined.subarray(pingFrame.length + 5))

  assert.equal(received.length, 1)
  assert.equal(received[0].payload.type, 'LOAD')
  assert.equal(written.length, 1)
  const pong = decodeBody(written[0].subarray(4))
  assert.equal(pong.namespace, NS.HEARTBEAT)
  assert.equal(pong.payload.type, 'PONG')

  assert.throws(
    () => client.send('receiver-0', NS.RECEIVER, { type: 'LAUNCH', appId: APP.DASHCAST }),
    /read-only/
  )
  assert.throws(() => client.send('t-1', NS.DASHCAST, { url: 'http://x' }), /read-only/)

  const gateRefuse = launchGate(
    { applications: [{ appId: APP.BACKDROP, displayName: 'Backdrop', isIdleScreen: true }] },
    { tvConfirmed: false }
  )
  assert.equal(gateRefuse.ok, false)
  const gatePass = launchGate(
    { applications: [{ appId: APP.BACKDROP, displayName: 'Backdrop', isIdleScreen: true }] },
    { tvConfirmed: true }
  )
  assert.equal(gatePass.ok, true)
})

test('chromecast-discovery builds mDNS query and parses mDNS + SSDP records', () => {
  const q = buildMdnsQuery('_googlecast._tcp.local')
  assert.ok(q.length > 20)
  assert.equal(q.readUInt16BE(4), 1)

  const encodeName = (name) =>
    Buffer.concat([
      ...name.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])),
      Buffer.from([0])
    ])
  const rr = (name, type, rdata) => {
    const head = Buffer.alloc(10)
    head.writeUInt16BE(type, 0)
    head.writeUInt16BE(1, 2)
    head.writeUInt32BE(120, 4)
    head.writeUInt16BE(rdata.length, 8)
    return Buffer.concat([encodeName(name), head, rdata])
  }
  const inst = 'LivingRoom._googlecast._tcp.local'
  const hostName = 'chromecast-lr.local'
  const srvRdata = Buffer.concat([Buffer.from([0, 0, 0, 0, 0x1f, 0x49]), encodeName(hostName)]) // port 8009
  const txtPairs = ['id=abc123', 'fn=Living Room TV', 'md=Chromecast']
  const txtRdata = Buffer.concat(
    txtPairs.map((p) => Buffer.concat([Buffer.from([p.length]), Buffer.from(p)]))
  )
  const aRdata = Buffer.from([192, 168, 8, 152])

  const header = Buffer.alloc(12)
  header.writeUInt16BE(0x8400, 2)
  header.writeUInt16BE(4, 6) // ANCOUNT = 4
  const pkt = Buffer.concat([
    header,
    rr('_googlecast._tcp.local', 12, encodeName(inst)),
    rr(inst, 33, srvRdata),
    rr(inst, 16, txtRdata),
    rr(hostName, 1, aRdata)
  ])

  const records = parseMdnsPacket(pkt)
  assert.equal(records.length, 4)
  const devs = extractDevicesFromRecords(records)
  assert.equal(devs.length, 1)
  assert.equal(devs[0].id, 'abc123')
  assert.equal(devs[0].name, 'Living Room TV')
  assert.equal(devs[0].host, '192.168.8.152')
  assert.equal(devs[0].port, 8009)
  assert.equal(devs[0].profile.id, 'chromecast-2nd-gen')

  const ssdp = parseSsdpResponse(
    'HTTP/1.1 200 OK\r\nLOCATION: http://192.168.8.152:8008/ssdp/device-desc.xml\r\nST: urn:dial-multiscreen-org:service:dial:1\r\n\r\n'
  )
  assert.equal(ssdp.location, 'http://192.168.8.152:8008/ssdp/device-desc.xml')
})

test('cast-chromecast fails closed with ZERO LOAD messages on WebM-only and HLS-only sources', async () => {
  const createdClients = []
  const controller = createChromecastController({
    getLanHost: () => '192.168.8.50',
    getApiPort: () => 8174,
    discoverFn: async () => [
      {
        id: 'cc-1',
        name: 'Guest TV',
        host: '192.168.8.152',
        port: 8009,
        model: 'Chromecast',
        profile: PROFILES.chromecast2ndGen,
        online: true
      }
    ],
    createClient: (opts) => {
      const c = new MockCastClient(opts)
      createdClients.push(c)
      return c
    }
  })

  await controller.discover()

  await assert.rejects(
    () =>
      controller.play({
        deviceId: 'cc-1',
        title: 'WebM clip',
        formats: [
          {
            id: '248',
            url: 'https://cdn.example/clip.webm',
            ext: 'webm',
            vcodec: 'vp9',
            acodec: 'opus',
            height: 1080
          }
        ]
      }),
    (err) => {
      assert.equal(err.status, 422)
      assert.equal(err.message, 'not playable on this device')
      assert.equal(err.formats.length, 1)
      assert.equal(err.formats[0].container, 'webm')
      return true
    }
  )

  await assert.rejects(
    () =>
      controller.play({
        deviceId: 'cc-1',
        title: 'HLS clip',
        url: 'https://cdn.example/live/playlist.m3u8'
      }),
    (err) => {
      assert.equal(err.status, 422)
      assert.equal(err.message, 'not playable on this device')
      assert.equal(err.formats[0].protocol, 'hls')
      return true
    }
  )

  // Guarantee zero TLS connections, zero LAUNCH, and zero LOAD messages were sent.
  assert.equal(createdClients.length, 0)
  assert.equal(controller.status().active, false)
  assert.equal(controller.status().error, 'not playable on this device')
})

test('cast-chromecast launches DashCast, loads receiver, sends LOAD, tracks MEDIA_STATUS, controls and stops', async () => {
  let mockClient = null
  const controller = createChromecastController({
    getLanHost: () => '192.168.8.50',
    getApiPort: () => 8174,
    readyTimeoutMs: 2000,
    launchPollMs: 10,
    discoverFn: async () => [
      {
        id: 'cc-2',
        name: 'Guest TV',
        host: '192.168.8.152',
        port: 8009,
        model: 'Chromecast',
        profile: PROFILES.chromecast2ndGen,
        online: true
      }
    ],
    createClient: (opts) => {
      mockClient = new MockCastClient(opts, {
        onSend(client, { namespace }) {
          if (namespace === NS.DASHCAST) {
            setImmediate(() => {
              client.emit('message', {
                namespace: NS.PROBE,
                payload: {
                  type: 'ready',
                  capabilities: { ua: 'Mozilla/5.0 Chrome/90.0.4430.225 CrKey/1.56.500000' }
                }
              })
            })
          }
        },
        onRequest(_client, { namespace, payload }) {
          if (namespace === NS.RECEIVER && payload.type === 'GET_STATUS') {
            return {
              type: 'RECEIVER_STATUS',
              requestId: payload.requestId,
              status: { applications: [{ appId: APP.BACKDROP, isIdleScreen: true }] }
            }
          }
          if (namespace === NS.RECEIVER && payload.type === 'LAUNCH') {
            return {
              type: 'RECEIVER_STATUS',
              requestId: payload.requestId,
              status: {
                applications: [{ appId: APP.DASHCAST, sessionId: 'sess-1', transportId: 'web-1' }]
              }
            }
          }
          if (namespace === NS.MEDIA && payload.type === 'LOAD') {
            return {
              type: 'MEDIA_STATUS',
              requestId: payload.requestId,
              status: [
                {
                  mediaSessionId: 9,
                  playerState: 'PLAYING',
                  currentTime: 1.5,
                  media: { duration: 120 }
                }
              ]
            }
          }
          if (namespace === NS.MEDIA && payload.type === 'PAUSE') {
            return {
              type: 'MEDIA_STATUS',
              requestId: payload.requestId,
              status: [
                {
                  mediaSessionId: 9,
                  playerState: 'PAUSED',
                  currentTime: 10.2,
                  media: { duration: 120 }
                }
              ]
            }
          }
          if (namespace === NS.MEDIA && payload.type === 'SEEK') {
            return {
              type: 'MEDIA_STATUS',
              requestId: payload.requestId,
              status: [
                {
                  mediaSessionId: 9,
                  playerState: 'PAUSED',
                  currentTime: payload.currentTime,
                  media: { duration: 120 }
                }
              ]
            }
          }
          return { type: 'RECEIVER_STATUS', requestId: payload.requestId }
        }
      })
      return mockClient
    }
  })

  await controller.discover()
  const res = await controller.play({
    deviceId: 'cc-2',
    title: 'Sample MP4',
    url: 'http://192.168.8.50:8776/media/h264-aac-720p.mp4'
  })

  assert.equal(res.ok, true)
  assert.equal(res.status.active, true)
  assert.equal(res.status.playerState, 'PLAYING')
  assert.equal(res.status.currentTime, 1.5)
  assert.equal(res.status.duration, 120)

  const dashcastMsg = mockClient.sent.find((m) => m.namespace === NS.DASHCAST)
  assert.equal(dashcastMsg.payload.url, 'http://192.168.8.50:8174/v1/chromecast/receiver')
  const loadMsg = mockClient.sent.find((m) => m.namespace === NS.MEDIA && m.payload.type === 'LOAD')
  assert.equal(loadMsg.payload.media.contentUrl, 'http://192.168.8.50:8776/media/h264-aac-720p.mp4')
  assert.equal(loadMsg.payload.media.contentType, 'video/mp4')

  const paused = await controller.control({ action: 'pause' })
  assert.equal(paused.status.playerState, 'PAUSED')

  const sought = await controller.control({ action: 'seek', currentTime: 45 })
  assert.equal(sought.status.currentTime, 45)

  await controller.control({ action: 'volume', level: 0.6 })
  assert.ok(
    mockClient.sent.some((m) => m.namespace === NS.RECEIVER && m.payload.type === 'SET_VOLUME')
  )

  const stopped = await controller.stop()
  assert.equal(stopped.ok, true)
  assert.ok(
    mockClient.sent.some(
      (m) =>
        m.namespace === NS.RECEIVER && m.payload.type === 'STOP' && m.payload.sessionId === 'sess-1'
    )
  )
  assert.equal(controller.status().active, false)
})

test('HTTP routes /v1/chromecast/* enforce owner guard, serve CAF receiver, and return 422 on fail-closed', async (t) => {
  let loadCount = 0
  const chromecast = createChromecastController({
    getLanHost: () => '127.0.0.1',
    getApiPort: () => 8174,
    readyTimeoutMs: 1000,
    launchPollMs: 10,
    discoverFn: async () => [
      {
        id: 'cc-http',
        name: 'Office TV',
        host: '192.168.8.152',
        port: 8009,
        model: 'Chromecast',
        profile: PROFILES.chromecast2ndGen,
        online: true
      }
    ],
    createClient: (opts) =>
      new MockCastClient(opts, {
        onSend(client, { namespace }) {
          if (namespace === NS.DASHCAST) {
            setImmediate(() =>
              client.emit('message', { namespace: NS.PROBE, payload: { type: 'ready' } })
            )
          }
        },
        onRequest(_client, { namespace, payload }) {
          if (namespace === NS.RECEIVER && payload.type === 'GET_STATUS') {
            return {
              type: 'RECEIVER_STATUS',
              requestId: payload.requestId,
              status: { applications: [] }
            }
          }
          if (namespace === NS.RECEIVER && payload.type === 'LAUNCH') {
            return {
              type: 'RECEIVER_STATUS',
              requestId: payload.requestId,
              status: {
                applications: [{ appId: APP.DASHCAST, sessionId: 's-http', transportId: 't-http' }]
              }
            }
          }
          if (namespace === NS.MEDIA && payload.type === 'LOAD') {
            loadCount++
            return {
              type: 'MEDIA_STATUS',
              requestId: payload.requestId,
              status: [
                {
                  mediaSessionId: 3,
                  playerState: 'PLAYING',
                  currentTime: 0,
                  media: { duration: 60 }
                }
              ]
            }
          }
          return { type: 'RECEIVER_STATUS', requestId: payload.requestId }
        }
      })
  })

  const api = createApi({ chromecast, apiToken: 'secret-token' })
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve))
  const port = api.address().port
  const base = `http://127.0.0.1:${port}`
  t.after(async () => {
    await chromecast.close()
    await new Promise((resolve) => api.close(resolve))
  })

  // Public CAF receiver HTML and JS must be readable without auth token (TV loads them over LAN).
  const htmlRes = await fetch(`${base}/v1/chromecast/receiver`)
  assert.equal(htmlRes.status, 200)
  assert.equal(htmlRes.headers.get('access-control-allow-origin'), '*')
  assert.equal(htmlRes.headers.get('accept-ranges'), 'bytes')
  const htmlText = await htmlRes.text()
  assert.ok(htmlText.includes('cast_receiver_framework.js'))
  assert.ok(htmlText.includes('/v1/chromecast/receiver.js'))

  const jsRes = await fetch(`${base}/v1/chromecast/receiver.js`)
  assert.equal(jsRes.status, 200)
  const jsText = await jsRes.text()
  assert.doesNotThrow(() => new Function(jsText), 'receiver.js must parse cleanly')

  // Owner guard blocks unauthenticated writes.
  const unauth = await fetch(`${base}/v1/chromecast/discover`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}'
  })
  assert.equal(unauth.status, 401)

  const authHeaders = { authorization: 'Bearer secret-token', 'content-type': 'application/json' }
  const discRes = await fetch(`${base}/v1/chromecast/discover`, {
    method: 'POST',
    headers: authHeaders,
    body: '{}'
  })
  assert.equal(discRes.status, 200)
  const discBody = await discRes.json()
  assert.equal(discBody.devices.length, 1)
  assert.equal(discBody.devices[0].id, 'cc-http')

  const devRes = await fetch(`${base}/v1/chromecast/devices`)
  assert.equal(devRes.status, 200)
  assert.equal((await devRes.json()).devices.length, 1)

  // Fail-closed 422 on WebM-only source; zero LOADs sent.
  const failRes = await fetch(`${base}/v1/chromecast/play`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      deviceId: 'cc-http',
      formats: [
        {
          id: '248',
          url: 'https://cdn.example/video.webm',
          ext: 'webm',
          vcodec: 'vp9',
          acodec: 'opus',
          height: 1080
        }
      ]
    })
  })
  assert.equal(failRes.status, 422)
  const failBody = await failRes.json()
  assert.equal(failBody.error, 'not playable on this device')
  assert.equal(failBody.formats.length, 1)
  assert.equal(failBody.profile.id, 'chromecast-2nd-gen')
  assert.equal(loadCount, 0)

  // Compatible MP4 succeeds with 200.
  const okRes = await fetch(`${base}/v1/chromecast/play`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      deviceId: 'cc-http',
      title: 'LAN Test MP4',
      url: 'http://192.168.8.50:8776/media/h264-aac-720p.mp4'
    })
  })
  assert.equal(okRes.status, 200)
  assert.equal(loadCount, 1)

  const stRes = await fetch(`${base}/v1/chromecast/status`)
  const stBody = await stRes.json()
  assert.equal(stBody.active, true)
  assert.equal(stBody.title, 'LAN Test MP4')

  const ctlRes = await fetch(`${base}/v1/chromecast/control`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ action: 'pause' })
  })
  assert.equal(ctlRes.status, 200)
  assert.equal((await ctlRes.json()).ok, true)

  const stopRes = await fetch(`${base}/v1/chromecast/stop`, {
    method: 'POST',
    headers: authHeaders,
    body: '{}'
  })
  assert.equal(stopRes.status, 200)
  assert.equal((await stopRes.json()).ok, true)
})

test('source-resolver accepts container="hls" with empty codec strings on 4K and cast-chromecast resolves /v1/discover/stream token metadata', async () => {
  const rmbHls = resolveForDevice(
    {
      formats: [
        {
          url: 'https://cdn.example/chunklist.m3u8',
          container: 'hls',
          vcodec: '',
          acodec: '',
          hls: true,
          height: 1080
        }
      ]
    },
    PROFILES.chromecastUltra4k
  )
  assert.equal(rmbHls.error, undefined)
  assert.equal(rmbHls.container, 'ts')
  assert.equal(rmbHls.codec, 'h264')
  assert.equal(rmbHls.audioCodec, 'aac')

  const token = 'a'.repeat(48)
  let loadedUrl = ''
  const cc = createChromecastController({
    getLanHost: () => '192.168.8.10',
    getApiPort: () => 8174,
    getDiscover: () => ({
      describeStreamToken: (tok) =>
        tok === token
          ? {
              url: 'https://cdn.example/video.mp4',
              streamUrl: `/v1/discover/stream/${token}`,
              container: 'mp4',
              video: 'h264',
              audio: 'aac',
              height: 720,
              hls: false,
              contentType: 'video/mp4'
            }
          : null
    }),
    createClient: (opts) =>
      new MockCastClient(opts, {
        onSend(client, { namespace }) {
          if (namespace === NS.DASHCAST) {
            setImmediate(() => {
              client.emit('message', {
                namespace: NS.PROBE,
                payload: {
                  type: 'ready',
                  capabilities: { ua: 'Mozilla/5.0 Chrome/90.0.4430.225 CrKey/1.56.500000' }
                }
              })
            })
          }
        },
        onRequest(_client, { namespace, payload }) {
          if (namespace === NS.RECEIVER && payload.type === 'GET_STATUS') {
            return {
              type: 'RECEIVER_STATUS',
              requestId: payload.requestId,
              status: {
                applications: [{ appId: APP.DASHCAST, sessionId: 's1', transportId: 't1' }]
              }
            }
          }
          if (namespace === NS.MEDIA && payload.type === 'LOAD') {
            loadedUrl = payload.media?.contentUrl || payload.media?.contentId || ''
            return {
              type: 'MEDIA_STATUS',
              requestId: payload.requestId,
              status: [{ mediaSessionId: 1, playerState: 'PLAYING', currentTime: 0 }]
            }
          }
          return { type: 'OK', requestId: payload.requestId }
        }
      })
  })
  const res = await cc.play({
    host: '192.168.8.55',
    url: `http://127.0.0.1:8174/v1/discover/stream/${token}`,
    title: 'Token Video'
  })
  assert.equal(res.ok, true)
  assert.equal(res.status.active, true)
  assert.equal(loadedUrl, `http://192.168.8.10:8174/v1/discover/stream/${token}`)
  await cc.stop()
})
