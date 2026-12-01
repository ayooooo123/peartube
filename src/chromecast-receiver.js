// Ported CAF v3 Web Receiver HTML and Chrome-90-compatible script served by the relay
// at /v1/chromecast/receiver and /v1/chromecast/receiver.js.
// External dependency loaded by the TV browser: Google Cast Application Framework v3 SDK
// with skipPlayersLoad=true so no extra player bundles are fetched.

export const RECEIVER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>PearTube Cast Receiver</title>
<style>
  html, body {
    margin: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #000;
    color: #e6e8ec;
    font: 16px/1.4 system-ui, -apple-system, sans-serif;
  }
  #player {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    background: #000;
    object-fit: contain;
  }
  #hud {
    position: fixed;
    left: 24px;
    bottom: 24px;
    max-width: calc(100vw - 48px);
    padding: 12px 16px;
    border-radius: 8px;
    background: rgba(12, 16, 22, 0.78);
    border: 1px solid rgba(255, 255, 255, 0.12);
    font: 13px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace;
    white-space: pre-wrap;
    pointer-events: none;
  }
</style>
<script src="https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js"></script>
</head>
<body>
<video id="player" class="castMediaElement" playsinline></video>
<div id="hud">PearTube Cast Receiver: initializing</div>
<script src="/v1/chromecast/receiver.js"></script>
</body>
</html>
`

export const RECEIVER_JS = `'use strict'
;(function () {
  var PROBE_NS = 'urn:x-cast:com.peartube.probe'
  var CAF_SDK_URL = 'https://www.gstatic.com/cast/sdk/libs/caf_receiver/v3/cast_receiver_framework.js'
  var DEFAULT_STATS_INTERVAL_MS = 1000

  var video = document.getElementById('player')
  var hud = document.getElementById('hud')
  var bootAt = performance.now()
  var elapsedMs = function () { return Math.round(performance.now() - bootAt) }

  var state = {
    ready: false,
    appData: null,
    mediaSessionId: null,
    playerState: 'IDLE',
    srcPath: null,
    title: null,
    waits: 0,
    stalls: 0,
    rateBase: null,
    errors: [],
    senders: [],
    statsIntervalMs: DEFAULT_STATS_INTERVAL_MS,
    statsTimer: null,
    hudTimer: null,
    notes: []
  }

  var capabilities = null
  var capabilitiesReady = null
  var ctx = null
  var playerManager = null

  function errText (err) {
    if (!err) return 'unknown error'
    if (typeof err === 'string') return err
    return String(err.message || err.reason || err)
  }

  function recordError (msg) {
    state.errors.push(String(msg))
    if (state.errors.length > 8) state.errors.shift()
  }

  function note (line) {
    state.notes.push((elapsedMs() / 1000).toFixed(1) + 's ' + line)
    if (state.notes.length > 5) state.notes.shift()
    renderHud()
  }

  function sanitizePath (rawUrl) {
    try { return new URL(rawUrl).pathname } catch (_) { return null }
  }

  function validateMediaUrl (rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
    try {
      var u = new URL(rawUrl.trim())
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
      return u.href
    } catch (_) { return null }
  }

  function inferContentType (rawUrl, explicit) {
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
    var path = (sanitizePath(rawUrl) || '').toLowerCase()
    if (path.endsWith('.webm')) return 'video/webm'
    if (path.endsWith('.ts') || path.endsWith('.m2ts')) return 'video/mp2t'
    if (path.endsWith('.mkv')) return 'video/x-matroska'
    if (path.endsWith('.m3u8')) return 'application/x-mpegURL'
    if (path.endsWith('.m4a')) return 'audio/mp4'
    if (path.endsWith('.mp3')) return 'audio/mpeg'
    return 'video/mp4'
  }

  function renderHud () {
    if (!hud) return
    var cur = Number.isFinite(video.currentTime) ? video.currentTime.toFixed(1) : '0.0'
    var dur = Number.isFinite(video.duration) ? video.duration.toFixed(1) : '?'
    var q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null
    var decoded = q ? q.totalVideoFrames : 0
    var dropped = q ? q.droppedVideoFrames : 0
    var head = 'PearTube Cast Receiver  ready=' + state.ready +
      '  state=' + state.playerState +
      '  session=' + (state.mediaSessionId !== null ? state.mediaSessionId : '-') + '\\n' +
      'media ' + cur + 's / ' + dur + 's  ' +
      video.videoWidth + 'x' + video.videoHeight +
      '  frames=' + decoded + ' dropped=' + dropped +
      '  rs=' + video.readyState
    hud.textContent = head + (state.notes.length ? '\\n' + state.notes.join('\\n') : '')
    hud.style.opacity = state.playerState === 'PLAYING' && video.readyState >= 3 ? '0.15' : '1'
  }

  function probeCapabilities () {
    if (capabilitiesReady) return capabilitiesReady
    capabilitiesReady = (async function () {
      var MS = window.MediaSource || window.ManagedMediaSource
      var probeVideo = document.createElement('video')
      var CODEC_TYPES = [
        'video/mp4; codecs="avc1.640028"',
        'video/mp4; codecs="avc1.640029"',
        'video/mp4; codecs="avc1.64002a"',
        'video/mp4; codecs="hvc1.1.6.L150.90"',
        'video/mp4; codecs="av01.0.08M.08"',
        'video/webm; codecs="vp9"',
        'audio/mp4; codecs="mp4a.40.2"',
        'audio/webm; codecs="opus"',
        'video/mp2t; codecs="avc1.640028,mp4a.40.2"'
      ]
      var mediaTable = {}
      for (var i = 0; i < CODEC_TYPES.length; i++) {
        var mime = CODEC_TYPES[i]
        mediaTable[mime] = {
          mse: MS ? Boolean(MS.isTypeSupported(mime)) : false,
          canPlay: probeVideo.canPlayType(mime)
        }
      }
      var simdWasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])
      var wasm = { webAssembly: typeof WebAssembly === 'object', simdValidate: false }
      if (wasm.webAssembly) {
        wasm.simdValidate = WebAssembly.validate(simdWasm)
      }
      var fw = window.cast && window.cast.framework
      capabilities = {
        ua: navigator.userAgent,
        isSecureContext: Boolean(window.isSecureContext),
        screen: { width: screen.width, height: screen.height, dpr: window.devicePixelRatio || 1 },
        wasm: wasm,
        media: { mediaSource: Boolean(window.MediaSource), table: mediaTable },
        playerEngine: 'native-caf-video',
        sdkVersion: (fw && fw.VERSION) || null
      }
      return capabilities
    })()
    return capabilitiesReady
  }

  function resetSessionTelemetry (srcPath, title) {
    state.mediaSessionId = null
    state.srcPath = srcPath || null
    state.title = title || null
    state.waits = 0
    state.stalls = 0
    state.rateBase = null
    state.errors = []
  }

  function collectStats () {
    var quality = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null
    var b = video.buffered
    var cur = Number.isFinite(video.currentTime) ? video.currentTime : 0
    var dur = Number.isFinite(video.duration) ? video.duration : null
    var bufferAhead = (b && b.length > 0) ? +(b.end(b.length - 1) - cur).toFixed(2) : 0
    var cafState = playerManager && typeof playerManager.getPlayerState === 'function'
      ? playerManager.getPlayerState()
      : state.playerState
    return {
      ms: elapsedMs(),
      ready: state.ready,
      appId: state.appData ? state.appData.id : null,
      mediaSessionId: state.mediaSessionId,
      playerState: cafState || state.playerState,
      currentTime: +cur.toFixed(3),
      duration: dur !== null ? +dur.toFixed(3) : null,
      paused: Boolean(video.paused),
      muted: Boolean(video.muted),
      ended: Boolean(video.ended),
      readyState: video.readyState,
      videoWidth: video.videoWidth || 0,
      videoHeight: video.videoHeight || 0,
      decodedFrames: quality ? quality.totalVideoFrames : null,
      droppedFrames: quality ? quality.droppedVideoFrames : null,
      bufferAhead: bufferAhead,
      waits: state.waits,
      stalls: state.stalls,
      srcPath: state.srcPath,
      title: state.title,
      errors: state.errors.slice(-5)
    }
  }

  function sendProbe (senderId, payload) {
    if (!ctx || !state.ready) return
    try { ctx.sendCustomMessage(PROBE_NS, senderId || undefined, payload) } catch (err) {
      recordError('sendCustomMessage: ' + errText(err))
    }
  }

  function broadcastProbe (payload) {
    if (!ctx || !state.ready) return
    if (state.senders.length > 0) {
      for (var i = 0; i < state.senders.length; i++) sendProbe(state.senders[i], payload)
      return
    }
    sendProbe(undefined, payload)
  }

  function startStatsTimer (intervalMs) {
    var ms = Number(intervalMs)
    if (Number.isFinite(ms) && ms >= 250 && ms <= 10000) state.statsIntervalMs = Math.round(ms)
    if (state.statsTimer) clearInterval(state.statsTimer)
    state.statsTimer = setInterval(function () {
      renderHud()
      if (!state.ready) return
      if (state.mediaSessionId !== null || video.currentTime > 0 || !video.paused) {
        broadcastProbe({ type: 'stats', trigger: 'interval', stats: collectStats() })
      }
    }, state.statsIntervalMs)
  }

  function stopStatsTimer () {
    if (state.statsTimer) { clearInterval(state.statsTimer); state.statsTimer = null }
  }

  function loadMediaViaCaf (opts) {
    var fw = window.cast && window.cast.framework
    var mediaUrl = validateMediaUrl(opts.url)
    if (!mediaUrl) return { ok: false, error: 'invalid or missing media URL (http/https required)' }
    var contentType = inferContentType(mediaUrl, opts.contentType)
    var title = typeof opts.title === 'string' && opts.title.trim() ? opts.title.trim() : 'PearTube Stream'
    var autoplay = opts.autoplay !== false
    var currentTime = Number.isFinite(Number(opts.currentTime)) && Number(opts.currentTime) >= 0 ? Number(opts.currentTime) : 0

    var mediaInfo = new fw.messages.MediaInformation()
    mediaInfo.contentId = mediaUrl
    mediaInfo.contentUrl = mediaUrl
    mediaInfo.contentType = contentType
    mediaInfo.streamType = fw.messages.StreamType.BUFFERED
    var metadata = new fw.messages.GenericMediaMetadata()
    metadata.title = title
    mediaInfo.metadata = metadata

    var loadRequest = new fw.messages.LoadRequestData()
    loadRequest.media = mediaInfo
    loadRequest.autoplay = autoplay
    loadRequest.currentTime = currentTime

    resetSessionTelemetry(sanitizePath(mediaUrl), title)
    if (opts.statsIntervalMs) startStatsTimer(opts.statsIntervalMs)
    else if (!state.statsTimer) startStatsTimer(DEFAULT_STATS_INTERVAL_MS)

    note('CAF load ' + (state.srcPath || contentType))
    try {
      Promise.resolve(playerManager.load(loadRequest)).catch(function (err) {
        var msg = errText(err)
        recordError('load: ' + msg)
        note('load failed: ' + msg)
        broadcastProbe({ type: 'error', stage: 'load', message: msg, stats: collectStats() })
      })
    } catch (err) {
      var msg = errText(err)
      recordError('load: ' + msg)
      note('load failed: ' + msg)
      return { ok: false, error: msg }
    }
    return { ok: true, srcPath: state.srcPath, contentType: contentType, title: title }
  }

  video.addEventListener('waiting', function () { state.waits++; note('waiting') })
  video.addEventListener('stalled', function () { state.stalls++; note('stalled') })
  video.addEventListener('loadedmetadata', function () {
    note('meta ' + video.videoWidth + 'x' + video.videoHeight)
  })
  video.addEventListener('playing', function () { note('playing'); renderHud() })
  video.addEventListener('error', function () {
    var e = video.error
    var msg = e ? ('media code ' + e.code + (e.message ? ' ' + e.message : '')) : 'unknown media error'
    recordError(msg)
    note('error: ' + msg)
    broadcastProbe({ type: 'error', stage: 'video', message: msg, stats: collectStats() })
  })

  async function initReceiver () {
    await probeCapabilities()
    var fw = window.cast && window.cast.framework
    if (!fw || !fw.CastReceiverContext) {
      var msg = 'CAF v3 SDK did not load from ' + CAF_SDK_URL
      recordError(msg)
      note(msg)
      return
    }
    ctx = fw.CastReceiverContext.getInstance()
    playerManager = ctx.getPlayerManager()
    if (typeof playerManager.setMediaElement === 'function') playerManager.setMediaElement(video)

    playerManager.setMessageInterceptor(fw.messages.MessageType.LOAD, function (loadRequestData) {
      var media = loadRequestData && loadRequestData.media
      var validUrl = validateMediaUrl(media && (media.contentUrl || media.contentId))
      if (!validUrl) {
        var err = new fw.messages.ErrorData(fw.messages.ErrorType.LOAD_FAILED)
        err.reason = fw.messages.ErrorReason.INVALID_REQUEST
        recordError('LOAD rejected: invalid media URL')
        return err
      }
      media.contentUrl = validUrl
      media.contentId = media.contentId || validUrl
      media.contentType = inferContentType(validUrl, media.contentType)
      if (!media.streamType) media.streamType = fw.messages.StreamType.BUFFERED
      if (loadRequestData.autoplay === undefined) loadRequestData.autoplay = true
      var title = (media.metadata && media.metadata.title) || 'PearTube Stream'
      resetSessionTelemetry(sanitizePath(validUrl), title)
      if (!state.statsTimer) startStatsTimer(DEFAULT_STATS_INTERVAL_MS)
      note('LOAD ' + (state.srcPath || media.contentType))
      return loadRequestData
    })

    playerManager.setMessageInterceptor(fw.messages.MessageType.MEDIA_STATUS, function (mediaStatus) {
      if (mediaStatus) {
        if (typeof mediaStatus.mediaSessionId === 'number') state.mediaSessionId = mediaStatus.mediaSessionId
        if (mediaStatus.playerState) state.playerState = mediaStatus.playerState
      }
      return mediaStatus
    })

    var evTypes = fw.events.EventType
    playerManager.addEventListener(evTypes.MEDIA_STATUS, function (ev) {
      if (ev && ev.mediaStatus) {
        if (typeof ev.mediaStatus.mediaSessionId === 'number') state.mediaSessionId = ev.mediaStatus.mediaSessionId
        if (ev.mediaStatus.playerState) state.playerState = ev.mediaStatus.playerState
      }
      renderHud()
      broadcastProbe({ type: 'stats', trigger: 'MEDIA_STATUS', stats: collectStats() })
    })

    var lifecycle = [evTypes.PLAYER_LOAD_COMPLETE, evTypes.PLAYING, evTypes.PAUSE, evTypes.BUFFERING, evTypes.MEDIA_FINISHED]
    for (var k = 0; k < lifecycle.length; k++) {
      (function (evName) {
        if (!evName) return
        playerManager.addEventListener(evName, function () {
          state.playerState = playerManager.getPlayerState() || state.playerState
          broadcastProbe({ type: 'stats', trigger: evName, stats: collectStats() })
        })
      })(lifecycle[k])
    }

    playerManager.addEventListener(evTypes.ERROR, function (ev) {
      var detail = ev && (ev.detailedErrorCode || ev.reason || ev.error)
      var msg = 'CAF player error: ' + errText(detail)
      recordError(msg)
      note(msg)
      broadcastProbe({ type: 'error', stage: 'caf-player', message: msg, stats: collectStats() })
    })

    var sysEv = fw.system.EventType
    ctx.addEventListener(sysEv.READY, function (ev) {
      state.ready = true
      var d = (ev && ev.data) || {}
      state.appData = { id: d.id || null, name: d.name || null, sessionId: d.sessionId || null }
      note('CAF READY app=' + (state.appData.id || 'unknown'))
      broadcastProbe({ type: 'ready', appData: state.appData, capabilities: capabilities, stats: collectStats() })
    })
    ctx.addEventListener(sysEv.SENDER_CONNECTED, function (ev) {
      var sid = ev && ev.senderId
      if (sid && state.senders.indexOf(sid) === -1) state.senders.push(sid)
      sendProbe(sid, { type: 'capabilities', ready: state.ready, appData: state.appData, capabilities: capabilities, stats: collectStats() })
    })
    ctx.addEventListener(sysEv.SENDER_DISCONNECTED, function (ev) {
      var sid = ev && ev.senderId
      state.senders = state.senders.filter(function (s) { return s !== sid })
    })
    ctx.addEventListener(sysEv.SHUTDOWN, function () {
      stopStatsTimer()
      if (state.hudTimer) clearInterval(state.hudTimer)
    })

    ctx.addCustomMessageListener(PROBE_NS, function (ev) {
      var senderId = ev && ev.senderId
      if (senderId && state.senders.indexOf(senderId) === -1) state.senders.push(senderId)
      var msg = ev && ev.data
      if (typeof msg === 'string') { try { msg = JSON.parse(msg) } catch (_) { msg = { type: 'raw' } } }
      if (!msg || typeof msg !== 'object') return
      var reqId = msg.requestId !== undefined ? msg.requestId : null
      if (msg.type === 'ping') {
        sendProbe(senderId, { type: 'pong', requestId: reqId, ms: elapsedMs() })
      } else if (msg.type === 'capabilities') {
        probeCapabilities().then(function (caps) {
          sendProbe(senderId, { type: 'capabilities', requestId: reqId, ready: state.ready, appData: state.appData, capabilities: caps })
        })
      } else if (msg.type === 'stats') {
        sendProbe(senderId, { type: 'stats', requestId: reqId, trigger: 'request', stats: collectStats() })
      } else if (msg.type === 'launch' || msg.type === 'load') {
        var res = loadMediaViaCaf({
          url: msg.url || msg.src || msg.mediaUrl || msg.contentUrl,
          contentType: msg.contentType, title: msg.title, autoplay: msg.autoplay,
          currentTime: msg.currentTime, statsIntervalMs: msg.statsIntervalMs
        })
        sendProbe(senderId, res.ok
          ? { type: 'launch-ack', ok: true, requestId: reqId, srcPath: res.srcPath, contentType: res.contentType, title: res.title }
          : { type: 'launch-ack', ok: false, requestId: reqId, error: res.error })
      } else if (msg.type === 'pause') {
        playerManager.pause()
        sendProbe(senderId, { type: 'ack', action: 'pause', requestId: reqId })
      } else if (msg.type === 'play') {
        playerManager.play()
        sendProbe(senderId, { type: 'ack', action: 'play', requestId: reqId })
      } else if (msg.type === 'seek' && Number.isFinite(Number(msg.currentTime))) {
        playerManager.seek(Number(msg.currentTime))
        sendProbe(senderId, { type: 'ack', action: 'seek', currentTime: Number(msg.currentTime), requestId: reqId })
      } else if (msg.type === 'stop') {
        playerManager.stop()
        stopStatsTimer()
        sendProbe(senderId, { type: 'ack', action: 'stop', requestId: reqId })
      }
    })

    var opts = new fw.CastReceiverOptions()
    opts.disableIdleTimeout = true
    opts.skipPlayersLoad = true
    opts.customNamespaces = {}
    opts.customNamespaces[PROBE_NS] = fw.system.MessageType.JSON
    note('starting CAF v3')
    ctx.start(opts)
    state.hudTimer = setInterval(renderHud, 1000)
  }

  initReceiver()
})()
`
