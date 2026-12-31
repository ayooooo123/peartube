// Google Cast (Chromecast) sender controller with fail-closed device codec gating.
import { isIP } from 'node:net'
import { CastClient, NS, APP, parseReceiverStatus } from './castv2.js'
import { profileForDevice } from './device-profile.js'
import { resolveForDevice } from './source-resolver.js'
import {
  discoverChromecasts,
  makeCastDevice,
  probeCastHost,
  publicCastDevice
} from './chromecast-discovery.js'
import { RECEIVER_HTML, RECEIVER_JS } from './chromecast-receiver.js'
import { logger } from '#logger'

export { RECEIVER_HTML, RECEIVER_JS }

const DIRECT_MEDIA_RE = /\.(mp4|m4v|m4a|webm|mkv|ts|m2ts|m3u8|mov|avi|mp3|ogg)(\?|$|&|#)/i
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const httpErr = (msg, status) => Object.assign(new Error(msg), { status })

function isDirectMediaUrl(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (DIRECT_MEDIA_RE.test(s)) return true
  try {
    const p = new URL(s, 'http://localhost').pathname
    return p.startsWith('/v1/blob') || p.startsWith('/v1/discover/stream/') || p.startsWith('/media/')
  } catch (err) {
    logger.debug('isDirectMediaUrl parse failed:', err?.message || err)
    return false
  }
}

function makeLanUrl(rawUrl, lanHost, apiPort) {
  const s = String(rawUrl || '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s)
      if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && lanHost) {
        u.hostname = lanHost
        if (apiPort && !u.port) u.port = String(apiPort)
      }
      return u.href
    } catch (err) {
      logger.debug('makeLanUrl parse failed:', err?.message || err)
      return s
    }
  }
  return s.startsWith('/') && lanHost && apiPort ? `http://${lanHost}:${apiPort}${s}` : s
}

function applyPlaybackFields(sess, src, duration) {
  if (typeof src.mediaSessionId === 'number') sess.mediaSessionId = src.mediaSessionId
  if (src.playerState) sess.playerState = src.playerState
  if (typeof src.currentTime === 'number') sess.currentTime = src.currentTime
  if (typeof duration === 'number') sess.duration = duration
}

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
      logger.debug('chromecast onchange failed:', err?.message || err)
    }
  }

  const devices = () => [...deviceMap.values()].map(publicCastDevice)

  function status() {
    const s = session
    return {
      active: Boolean(s?.active),
      device: s ? publicCastDevice(s.device) : null,
      playerState: s?.playerState || 'IDLE',
      currentTime: s?.currentTime ?? 0,
      duration: s?.duration ?? null,
      title: s?.title || '',
      mediaUrl: s?.mediaUrl || '',
      error: s ? s.error || null : lastError,
      formats: s ? s.formats || [] : lastFormats
    }
  }

  function failClosed(picked, profile) {
    lastError = picked.error
    lastFormats = picked.formats || []
    notify()
    const err = httpErr(picked.error || 'not playable on this device', 422)
    err.formats = picked.formats || []
    err.profile = { id: profile.id, name: profile.name }
    throw err
  }

  async function discover({ timeoutMs = 2000, host = '', hosts = [], port = 8009 } = {}) {
    const found = host
      ? [await probeHostFn(host, { port: Number(port) || 8009 })]
      : await discoverFn({
          timeoutMs: Number(timeoutMs) || 2000,
          hosts: Array.isArray(hosts) ? hosts.map((h) => String(h || '').trim()).filter(Boolean) : []
        })
    for (const dev of found) deviceMap.set(dev.id, dev)
    notify()
    return devices()
  }

  function resolveTargetDevice(payload) {
    let dev = payload.deviceId ? deviceMap.get(payload.deviceId) || null : null
    if (!dev && payload.host) {
      const h = String(payload.host).trim()
      dev = [...deviceMap.values()].find((d) => d.host === h) || null
      if (!dev) {
        if (!isIP(h)) throw httpErr('Invalid Chromecast host address', 400)
        dev = makeCastDevice(h, payload)
        deviceMap.set(dev.id, dev)
      }
    }
    if (!dev) throw httpErr('Select a Chromecast device or provide host', 400)
    if (payload.profileId || payload.userAgent || payload.model) {
      return {
        ...dev,
        profile: profileForDevice({
          model: payload.model || dev.model,
          userAgent: payload.userAgent || '',
          friendlyName: payload.name || dev.name,
          profileId: payload.profileId || ''
        })
      }
    }
    return dev
  }

  async function resolveMediaDescriptor(payload, lanHost, apiPort) {
    const titleOf = (fallback) => String(payload.title || fallback || 'PearTube Stream')
    if (Array.isArray(payload.formats) || payload.streamingData || Array.isArray(payload.qualities)) {
      return { descriptor: payload, title: titleOf(), preferRelayUrl: Boolean(payload.qualities) }
    }
    if (payload.key) {
      const node = getNode()
      if (!node) throw httpErr('Node is not ready', 503)
      const entry = await node.findEntry?.(payload.key)
      if (!entry) throw httpErr('Library entry not found', 404)
      const rawStreamUrl = node.streamUrl(entry)
      const mediaUrl =
        lanHost && apiPort
          ? `http://${lanHost}:${apiPort}/v1/blob${new URL(rawStreamUrl).search}`
          : rawStreamUrl
      const probed =
        typeof probeMedia === 'function'
          ? await probeMedia(rawStreamUrl).catch((err) => {
              logger.debug('chromecast probeMedia failed:', err?.message || err)
              return null
            })
          : null
      const descriptor = probed
        ? { url: mediaUrl, media: probed, title: entry.title }
        : { url: mediaUrl, container: payload.container || '', contentType: payload.contentType || '', title: entry.title }
      return { descriptor, title: titleOf(entry.title), preferRelayUrl: false }
    }

    const rawUrl = String(payload.url || payload.mediaUrl || payload.source || '').trim()
    if (!rawUrl) throw httpErr('url, mediaUrl, key, or formats is required', 400)

    const explicitMeta = Boolean(
      payload.media || payload.container || payload.video || payload.audio || payload.contentType
    )
    if (!explicitMeta) {
      const tokMatch = /\/v1\/discover\/stream\/([0-9a-f]{48})\b/i.exec(rawUrl)
      const tm = tokMatch ? getDiscover()?.describeStreamToken?.(tokMatch[1]) : null
      if (tm) {
        const url = makeLanUrl(tm.hls && tm.url ? tm.url : rawUrl, lanHost, apiPort)
        return { descriptor: { ...tm, url }, title: titleOf(), preferRelayUrl: false }
      }
    }
    if (explicitMeta || isDirectMediaUrl(rawUrl)) {
      return {
        descriptor: {
          url: makeLanUrl(rawUrl, lanHost, apiPort),
          contentType: payload.contentType,
          container: payload.container,
          video: payload.video,
          audio: payload.audio,
          height: payload.height,
          media: payload.media,
          hls: payload.hls
        },
        title: titleOf(rawUrl.split('/').pop()),
        preferRelayUrl: false
      }
    }
    if (typeof ubitInfo === 'function') {
      const info = await ubitInfo(rawUrl, { timeoutMs: 25_000 })
      return { descriptor: info, title: titleOf(info?.title || rawUrl), preferRelayUrl: false }
    }
    const discoverCtrl = getDiscover()
    if (discoverCtrl?.watch) {
      const watched = await discoverCtrl.watch({ url: rawUrl })
      return { descriptor: watched, title: titleOf(watched?.title || rawUrl), preferRelayUrl: true }
    }
    return { descriptor: { url: rawUrl }, title: titleOf(rawUrl), preferRelayUrl: false }
  }

  function applyMediaStatus(st, sess) {
    if (!st || typeof st !== 'object' || session !== sess) return
    applyPlaybackFields(sess, st, st.media?.duration)
    if (st.playerState === 'IDLE' && st.idleReason === 'ERROR') {
      sess.error = st.extendedStatus?.reason || 'Receiver media playback error'
    }
    notify()
  }

  function attachListeners(client, sess) {
    client.on('message', (msg) => {
      if (session !== sess) return
      const p = msg.payload
      if (msg.namespace === NS.MEDIA) {
        if (p?.type === 'MEDIA_STATUS' && Array.isArray(p.status) && p.status[0]) {
          applyMediaStatus(p.status[0], sess)
        } else if (p?.type === 'LOAD_FAILED' || p?.type === 'INVALID_REQUEST') {
          sess.error = p.reason || p.type
          notify()
        }
      } else if (msg.namespace === NS.PROBE && p) {
        if (p.type === 'stats' && p.stats) {
          applyPlaybackFields(sess, p.stats, p.stats.duration)
          if (Array.isArray(p.stats.errors) && p.stats.errors.length) {
            sess.error = p.stats.errors[p.stats.errors.length - 1]
          }
          notify()
        } else if (p.type === 'error') {
          sess.error = p.message || 'Receiver error'
          notify()
        }
      } else if (msg.namespace === NS.RECEIVER && p?.type === 'RECEIVER_STATUS') {
        const parsed = parseReceiverStatus(p.status)
        if (!parsed.valid) return logger.debug('ignoring malformed Chromecast RECEIVER_STATUS')
        if (parsed.app) {
          sess.sessionId = parsed.app.sessionId || sess.sessionId
          sess.transportId = parsed.app.transportId || sess.transportId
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
    const getApp = async () =>
      parseReceiverStatus(
        (await client.request('receiver-0', NS.RECEIVER, { type: 'GET_STATUS' }, 8000))?.status
      ).app
    let app = await getApp()
    if (!app) {
      const reply = await client.request(
        'receiver-0',
        NS.RECEIVER,
        { type: 'LAUNCH', appId: APP.DASHCAST },
        20_000
      )
      if (reply.type === 'LAUNCH_ERROR') {
        throw httpErr(`DashCast launch failed: ${reply.reason || 'unknown'}`, 502)
      }
      app = parseReceiverStatus(reply?.status).app
      const deadline = Date.now() + timeoutMs
      while (!app && Date.now() < deadline) {
        await sleep(launchPollMs)
        app = await getApp()
      }
    }
    if (!app?.transportId) throw httpErr('DashCast did not report a transportId', 502)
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

    // Fail-closed gate before opening any socket or launching DashCast.
    const resolveOpts = { preferRelayUrl, audioOnly: Boolean(payload.audioOnly) }
    const picked = resolveForDevice(descriptor, device.profile, resolveOpts)
    if (picked.error) failClosed(picked, device.profile)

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
        const readyPromise = client.waitFor(
          (m) => m.namespace === NS.PROBE && m.payload?.type === 'ready',
          readyTimeoutMs,
          'CAF receiver READY'
        )
        client.send(app.transportId, NS.DASHCAST, {
          url: `http://${lanHost}:${apiPort}/v1/chromecast/receiver`,
          force: true
        })
        const liveUa = (await readyPromise)?.payload?.capabilities?.ua
        if (liveUa) {
          const liveProfile = profileForDevice({
            model: device.model,
            userAgent: liveUa,
            friendlyName: device.name
          })
          const recheck = resolveForDevice(descriptor, liveProfile, resolveOpts)
          if (recheck.error) {
            await stopInternal(true)
            failClosed(recheck, liveProfile)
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
        throw httpErr(`Chromecast LOAD failed: ${loadReply.reason || loadReply.type}`, 502)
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
          logger.debug('chromecast client close failed:', closeErr?.message || closeErr)
        }
        session = null
        lastError = err.message
        lastFormats = err.formats || []
        notify()
      }
      throw err
    }
  }

  async function sendMediaOrProbe(mediaMsg, probeMsg, onProbe) {
    const { client, transportId, mediaSessionId } = session
    if (mediaSessionId != null) {
      const reply = await client.request(
        transportId,
        NS.MEDIA,
        { ...mediaMsg, mediaSessionId },
        8000
      )
      if (Array.isArray(reply.status) && reply.status[0]) applyMediaStatus(reply.status[0], session)
    } else {
      client.send(transportId, NS.PROBE, probeMsg)
      onProbe()
    }
    notify()
    return { ok: true, status: status() }
  }

  async function control(payload = {}) {
    if (!session || !session.active || !session.client) {
      throw httpErr('No active Chromecast session', 400)
    }
    const action = String(payload.action || '').trim().toLowerCase()
    if (action === 'volume') {
      const volume = {}
      if (typeof payload.level === 'number') volume.level = Math.max(0, Math.min(1, payload.level))
      if (typeof payload.muted === 'boolean') volume.muted = payload.muted
      await session.client.request('receiver-0', NS.RECEIVER, { type: 'SET_VOLUME', volume }, 8000)
      return { ok: true, status: status() }
    }
    if (action === 'play' || action === 'pause' || action === 'toggleplay') {
      const cmd =
        action === 'pause' || (action === 'toggleplay' && session.playerState !== 'PAUSED')
          ? 'PAUSE'
          : 'PLAY'
      return sendMediaOrProbe({ type: cmd }, { type: cmd.toLowerCase() }, () => {
        session.playerState = cmd === 'PAUSE' ? 'PAUSED' : 'PLAYING'
      })
    }
    if (action === 'seek') {
      const target =
        typeof payload.currentTime === 'number'
          ? Math.max(0, payload.currentTime)
          : Math.max(0, (session.currentTime || 0) + (Number(payload.deltaSec) || 0))
      return sendMediaOrProbe(
        { type: 'SEEK', currentTime: target },
        { type: 'seek', currentTime: target },
        () => {
          session.currentTime = target
        }
      )
    }
    throw httpErr(`Unsupported Chromecast control action: ${action}`, 400)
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
        logger.debug('chromecast STOP request failed:', err?.message || err)
      }
    }
    try {
      cur.client?.close()
    } catch (err) {
      logger.debug('chromecast close failed:', err?.message || err)
    }
    notify()
  }

  return {
    discover,
    devices,
    status,
    play,
    control,
    async stop() {
      await stopInternal(true)
      return { ok: true }
    },
    async close() {
      await stopInternal(true)
    }
  }
}
