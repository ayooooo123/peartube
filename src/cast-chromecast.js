// Google Cast (Chromecast) sender controller with device-aware stream selection.
// Enforces fail-closed codec/container gating before connecting or sending LOAD.
import { isIP } from 'node:net'
import { CastClient, NS, APP } from './castv2.js'
import { profileForDevice } from './device-profile.js'
import { resolveForDevice } from './source-resolver.js'
import { discoverChromecasts, probeCastHost } from './chromecast-discovery.js'
import { RECEIVER_HTML, RECEIVER_JS } from './chromecast-receiver.js'
import {
  failClosedError,
  findDashCastApp,
  makeLanUrl,
  parseReceiverStatus,
  publicDevice,
  resolveChromecastMedia
} from './cast-chromecast-helpers.js'
import { logger } from '#logger'

export { RECEIVER_HTML, RECEIVER_JS }

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function createChromecastController({
  getNode = () => null,
  getLanHost = () => '',
  getApiPort = () => 8174,
  getDiscover = () => null,
  ubitInfo = null,
  probeMedia = null,
  createClient = (opts) => new CastClient(opts),
  discoverFn = discoverChromecasts,
  probeHostFn = probeCastHost,
  readyTimeoutMs = 15_000,
  launchPollMs = 500,
  onchange = null
} = {}) {
  const deviceMap = new Map()
  let session = null
  let lastError = null
  let lastFormats = []

  const notify = () => {
    try {
      onchange?.()
    } catch (err) {
      void err
    }
  }

  function devices() {
    return [...deviceMap.values()].map(publicDevice)
  }

  function status() {
    if (!session) {
      return {
        active: false,
        device: null,
        playerState: 'IDLE',
        currentTime: 0,
        duration: null,
        title: '',
        mediaUrl: '',
        error: lastError,
        formats: lastFormats
      }
    }
    return {
      active: Boolean(session.active),
      device: publicDevice(session.device),
      playerState: session.playerState || 'IDLE',
      currentTime: session.currentTime ?? 0,
      duration: session.duration ?? null,
      title: session.title || '',
      mediaUrl: session.mediaUrl || '',
      error: session.error || null,
      formats: session.formats || []
    }
  }

  async function discover({ timeoutMs = 2000, host = '', hosts = [], port = 8009 } = {}) {
    if (host) {
      const dev = await probeHostFn(host, { port: Number(port) || 8009 })
      deviceMap.set(dev.id, dev)
      notify()
      return devices()
    }
    const extraHosts = Array.isArray(hosts)
      ? hosts.map((h) => String(h || '').trim()).filter(Boolean)
      : []
    const found = await discoverFn({ timeoutMs: Number(timeoutMs) || 2000, hosts: extraHosts })
    for (const dev of found) {
      deviceMap.set(dev.id, dev)
    }
    notify()
    return devices()
  }

  function resolveTargetDevice(payload) {
    let dev = null
    if (payload.deviceId && deviceMap.has(payload.deviceId)) {
      dev = deviceMap.get(payload.deviceId)
    } else if (payload.host) {
      const h = String(payload.host).trim()
      for (const d of deviceMap.values()) {
        if (d.host === h) {
          dev = d
          break
        }
      }
      if (!dev) {
        if (!isIP(h))
          throw Object.assign(new Error('Invalid Chromecast host address'), { status: 400 })
        const port = Number(payload.port) || 8009
        const model = String(payload.model || 'Chromecast')
        const name = String(payload.name || h)
        dev = {
          id: `cast-${h.replace(/\./g, '-')}-${port}`,
          name,
          host: h,
          port,
          model,
          profile: profileForDevice({
            model,
            userAgent: payload.userAgent,
            friendlyName: name,
            profileId: payload.profileId
          }),
          online: true
        }
        deviceMap.set(dev.id, dev)
      }
    }
    if (!dev)
      throw Object.assign(new Error('Select a Chromecast device or provide host'), { status: 400 })
    if (payload.profileId || payload.userAgent || payload.model) {
      const refined = profileForDevice({
        model: payload.model || dev.model,
        userAgent: payload.userAgent || '',
        friendlyName: payload.name || dev.name,
        profileId: payload.profileId || ''
      })
      return { ...dev, profile: refined }
    }
    return dev
  }

  function resolveMediaDescriptor(payload, lanHost, apiPort) {
    return resolveChromecastMedia(payload, {
      lanHost,
      apiPort,
      getNode,
      getDiscover,
      ubitInfo,
      probeMedia
    })
  }

  function applyMediaStatus(st, sess) {
    if (!st || typeof st !== 'object' || session !== sess) return
    if (typeof st.mediaSessionId === 'number') sess.mediaSessionId = st.mediaSessionId
    if (st.playerState) sess.playerState = st.playerState
    if (typeof st.currentTime === 'number') sess.currentTime = st.currentTime
    if (typeof st.media?.duration === 'number') sess.duration = st.media.duration
    if (st.playerState === 'IDLE' && st.idleReason === 'ERROR') {
      sess.error = st.extendedStatus?.reason || 'Receiver media playback error'
    }
    notify()
  }

  function attachListeners(client, sess) {
    client.on('message', (msg) => {
      if (session !== sess) return
      if (msg.namespace === NS.MEDIA) {
        if (
          msg.payload?.type === 'MEDIA_STATUS' &&
          Array.isArray(msg.payload.status) &&
          msg.payload.status[0]
        ) {
          applyMediaStatus(msg.payload.status[0], sess)
        } else if (msg.payload?.type === 'LOAD_FAILED' || msg.payload?.type === 'INVALID_REQUEST') {
          sess.error = msg.payload.reason || msg.payload.type
          notify()
        }
        return
      }
      if (msg.namespace === NS.PROBE && msg.payload) {
        if (msg.payload.type === 'stats' && msg.payload.stats) {
          const s = msg.payload.stats
          if (typeof s.mediaSessionId === 'number') sess.mediaSessionId = s.mediaSessionId
          if (s.playerState) sess.playerState = s.playerState
          if (typeof s.currentTime === 'number') sess.currentTime = s.currentTime
          if (typeof s.duration === 'number') sess.duration = s.duration
          if (Array.isArray(s.errors) && s.errors.length) sess.error = s.errors[s.errors.length - 1]
          notify()
        } else if (msg.payload.type === 'error') {
          sess.error = msg.payload.message || 'Receiver error'
          notify()
        }
        return
      }
      if (msg.namespace === NS.RECEIVER && msg.payload?.type === 'RECEIVER_STATUS') {
        const parsed = parseReceiverStatus(msg.payload.status)
        if (!parsed.valid) {
          logger.debug('ignoring malformed Chromecast RECEIVER_STATUS')
          return
        }
        const { app } = parsed
        if (app) {
          sess.sessionId = app.sessionId || sess.sessionId
          sess.transportId = app.transportId || sess.transportId
        } else if (sess.launched) {
          sess.active = false
          sess.playerState = 'IDLE'
          notify()
        }
      }
    })
    client.on('close', () => {
      if (session !== sess) return
      sess.active = false
      sess.playerState = 'IDLE'
      notify()
    })
    client.on('socket-error', (err) => {
      if (session !== sess) return
      sess.error = err?.message || 'Chromecast connection error'
      notify()
    })
  }

  async function ensureDashCast(client, timeoutMs = 20_000) {
    const statusReply = await client.request(
      'receiver-0',
      NS.RECEIVER,
      { type: 'GET_STATUS' },
      8000
    )
    let app = findDashCastApp(statusReply?.status)
    if (!app) {
      const reply = await client.request(
        'receiver-0',
        NS.RECEIVER,
        { type: 'LAUNCH', appId: APP.DASHCAST },
        20_000
      )
      if (reply.type === 'LAUNCH_ERROR') {
        throw Object.assign(new Error(`DashCast launch failed: ${reply.reason || 'unknown'}`), {
          status: 502
        })
      }
      app = findDashCastApp(reply?.status)
      const deadline = Date.now() + timeoutMs
      while (!app && Date.now() < deadline) {
        await sleep(launchPollMs)
        const s = await client.request('receiver-0', NS.RECEIVER, { type: 'GET_STATUS' }, 8000)
        app = findDashCastApp(s?.status)
      }
    }
    if (!app?.transportId) {
      throw Object.assign(new Error('DashCast did not report a transportId'), { status: 502 })
    }
    return app
  }

  async function play(payload = {}) {
    const device = resolveTargetDevice(payload)
    const lanHost = String(payload.lanHost || getLanHost() || '').trim()
    const apiPort = Number(payload.apiPort || getApiPort() || 8174)
    const { descriptor, title, preferRelayUrl } = await resolveMediaDescriptor(
      payload,
      lanHost,
      apiPort
    )

    // Strict fail-closed gate BEFORE opening any socket or launching DashCast.
    const picked = resolveForDevice(descriptor, device.profile, {
      preferRelayUrl,
      audioOnly: Boolean(payload.audioOnly)
    })
    if (picked.error) {
      lastError = picked.error
      lastFormats = picked.formats || []
      notify()
      throw failClosedError(picked, device.profile)
    }

    const mediaUrl = makeLanUrl(picked.url, lanHost, apiPort)
    await stopInternal(false)

    const client = createClient({ host: device.host, port: device.port, allowLaunch: true })
    const sess = {
      active: false,
      launched: false,
      device,
      client,
      transportId: null,
      sessionId: null,
      mediaSessionId: null,
      playerState: 'BUFFERING',
      currentTime: Number(payload.currentTime) || 0,
      duration: null,
      title,
      mediaUrl,
      contentType: picked.contentType,
      error: null,
      formats: []
    }
    session = sess
    lastError = null
    lastFormats = []
    attachListeners(client, sess)

    try {
      await client.connect()
      client.send('receiver-0', NS.CONNECTION, { type: 'CONNECT' })
      const app = await ensureDashCast(client)
      sess.transportId = app.transportId
      sess.sessionId = app.sessionId || null
      sess.launched = true

      client.send(app.transportId, NS.CONNECTION, { type: 'CONNECT' })
      if (lanHost && apiPort && payload.skipReceiverNav !== true) {
        const receiverUrl = `http://${lanHost}:${apiPort}/v1/chromecast/receiver`
        const readyPromise = client.waitFor(
          (m) => m.namespace === NS.PROBE && m.payload?.type === 'ready',
          readyTimeoutMs,
          'CAF receiver READY'
        )
        client.send(app.transportId, NS.DASHCAST, { url: receiverUrl, force: true })
        const readyMsg = await readyPromise
        const liveUa = readyMsg?.payload?.capabilities?.ua
        if (liveUa) {
          const liveProfile = profileForDevice({
            model: device.model,
            userAgent: liveUa,
            friendlyName: device.name
          })
          const recheck = resolveForDevice(descriptor, liveProfile, {
            preferRelayUrl,
            audioOnly: Boolean(payload.audioOnly)
          })
          if (recheck.error) {
            await stopInternal(true)
            lastError = recheck.error
            lastFormats = recheck.formats || []
            notify()
            throw failClosedError(recheck, liveProfile)
          }
        }
      }

      const loadReply = await client.request(
        app.transportId,
        NS.MEDIA,
        {
          type: 'LOAD',
          autoplay: payload.autoplay !== false,
          currentTime: Number(payload.currentTime) || 0,
          media: {
            contentId: mediaUrl,
            contentUrl: mediaUrl,
            contentType: picked.contentType,
            streamType: 'BUFFERED',
            metadata: { metadataType: 0, title }
          }
        },
        15_000
      )

      if (loadReply.type === 'LOAD_FAILED' || loadReply.type === 'INVALID_REQUEST') {
        throw Object.assign(
          new Error(`Chromecast LOAD failed: ${loadReply.reason || loadReply.type}`),
          { status: 502 }
        )
      }
      sess.active = true
      if (Array.isArray(loadReply.status) && loadReply.status[0]) {
        applyMediaStatus(loadReply.status[0], sess)
      } else {
        sess.playerState = 'PLAYING'
        notify()
      }
      return { ok: true, resolved: picked, status: status() }
    } catch (err) {
      if (session === sess) {
        sess.active = false
        sess.error = err.message
        try {
          client.close()
        } catch (closeErr) {
          void closeErr
        }
        session = null
        lastError = err.message
        lastFormats = err.formats || []
        notify()
      }
      throw err
    }
  }

  async function control(payload = {}) {
    if (!session || !session.active || !session.client) {
      throw Object.assign(new Error('No active Chromecast session'), { status: 400 })
    }
    const action = String(payload.action || '')
      .trim()
      .toLowerCase()
    const { client, transportId, mediaSessionId } = session
    if (action === 'volume') {
      const volume = {}
      if (typeof payload.level === 'number') volume.level = Math.max(0, Math.min(1, payload.level))
      if (typeof payload.muted === 'boolean') volume.muted = payload.muted
      await client.request('receiver-0', NS.RECEIVER, { type: 'SET_VOLUME', volume }, 8000)
      return { ok: true, status: status() }
    }
    if (action === 'play' || action === 'pause' || action === 'toggleplay') {
      const isPaused = session.playerState === 'PAUSED'
      let cmd = 'PLAY'
      if (action === 'pause' || (action === 'toggleplay' && !isPaused)) cmd = 'PAUSE'
      if (mediaSessionId != null) {
        const reply = await client.request(
          transportId,
          NS.MEDIA,
          { type: cmd, mediaSessionId },
          8000
        )
        if (Array.isArray(reply.status) && reply.status[0])
          applyMediaStatus(reply.status[0], session)
      } else {
        client.send(transportId, NS.PROBE, { type: cmd.toLowerCase() })
        session.playerState = cmd === 'PAUSE' ? 'PAUSED' : 'PLAYING'
      }
      notify()
      return { ok: true, status: status() }
    }
    if (action === 'seek') {
      const target =
        typeof payload.currentTime === 'number'
          ? Math.max(0, payload.currentTime)
          : Math.max(0, (session.currentTime || 0) + (Number(payload.deltaSec) || 0))
      if (mediaSessionId != null) {
        const reply = await client.request(
          transportId,
          NS.MEDIA,
          { type: 'SEEK', mediaSessionId, currentTime: target },
          8000
        )
        if (Array.isArray(reply.status) && reply.status[0])
          applyMediaStatus(reply.status[0], session)
      } else {
        client.send(transportId, NS.PROBE, { type: 'seek', currentTime: target })
        session.currentTime = target
      }
      notify()
      return { ok: true, status: status() }
    }
    throw Object.assign(new Error(`Unsupported Chromecast control action: ${action}`), {
      status: 400
    })
  }

  async function stopInternal(sendStop) {
    const cur = session
    session = null
    if (!cur) return
    if (sendStop && cur.client && cur.sessionId) {
      try {
        await cur.client.request(
          'receiver-0',
          NS.RECEIVER,
          { type: 'STOP', sessionId: cur.sessionId },
          5000
        )
      } catch (err) {
        void err
      }
    }
    try {
      cur.client?.close()
    } catch (err) {
      void err
    }
    notify()
  }

  async function stop() {
    await stopInternal(true)
    return { ok: true }
  }

  async function close() {
    await stopInternal(true)
  }

  return { discover, devices, status, play, control, stop, close }
}
