package com.peartube.receiver

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.util.Log
import com.peartube.app.player.Track
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

data class TvRemoteLoadRequest(
    val streamUrl: String,
    val title: String,
    val artist: String = "",
    val album: String = "",
    val artUrl: String = "",
    val entryKey: String = "",
    val entryId: String = "",
    val mediaKind: String = "",
    val startPositionMs: Long = 0L,
    val watchLink: String = "",
    val loadId: String = "",
    val queue: List<TvRemoteLoadRequest> = emptyList(),
    val queueIndex: Int = 0,
) {
    fun neighbour(delta: Int): TvRemoteLoadRequest? = queue.getOrNull(queueIndex + delta)
        ?.copy(loadId = loadId, queue = queue, queueIndex = queueIndex + delta, startPositionMs = 0L)
}

enum class TvLanPhase { Opening, Handed, Ended, Failed }

data class TvLanLoad(
    val request: TvRemoteLoadRequest,
    val seq: Long,
    val phase: TvLanPhase = TvLanPhase.Opening,
    val error: String = "",
)

data class TvRemoteCommand(
    val action: String,
    val positionMs: Long? = null,
    val deltaMs: Long? = null,
    val value: String = "",
    val query: String = "",
    val stream: Int? = null,
    val volume: Float? = null,
    val muted: Boolean? = null,
)

data class TvRemoteVideoSnapshot(
    val title: String,
    val subtitle: String = "",
    val entryKey: String = "",
    val kind: String = "video",
    val playing: Boolean = false,
    val buffering: Boolean = false,
    val ended: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val tracks: List<Track> = emptyList(),
    val audioTrack: Int? = null,
    val subtitleTrack: Int? = null,
    val error: String? = null,
    val castSeq: Long? = null,
)

interface TvRemoteVideoController {
    fun play()
    fun pause()
    fun togglePlay()
    fun seekTo(positionMs: Long)
    fun skipBy(deltaMs: Long)
    fun selectAudio(stream: Int)
    fun selectSubtitle(stream: Int)
    fun stop()
    fun showHud()
}

object TvRemoteHttpCodec {
    data class ParsedHttpRequest(val method: String, val path: String, val body: String)

    // Exactly one file of one channel; every other PearTube link is refused so LAN loads cannot mutate state.
    private val WATCH_LINK = Regex("""peartube://watch/([0-9a-f]{64}):\d{1,15}:\d{1,15}:\d{1,15}:\d{1,15}(\?[^\s#]*)?""")
    private const val MAX_WATCH_LINK = 4_096
    private const val MAX_QUEUE = 100
    private val CAPABILITIES = listOf("dpad", "volume", "tabs", "search", "media", "tracks", "watchLink")

    fun parseHttpRequest(raw: String): ParsedHttpRequest? {
        val sepIdx = raw.indexOf("\r\n\r\n")
        if (sepIdx < 0) return null
        val parts = raw.substring(0, sepIdx).lineSequence().firstOrNull()?.trim().orEmpty().split(" ")
        if (parts.size < 2) return null
        return ParsedHttpRequest(parts[0].uppercase(Locale.ROOT), parts[1].substringBefore('?'), raw.substring(sepIdx + 4))
    }

    fun parseContentLength(head: String): Int {
        for (line in head.split("\r\n")) {
            val idx = line.indexOf(':')
            if (idx > 0 && line.substring(0, idx).trim().equals("content-length", ignoreCase = true)) {
                return line.substring(idx + 1).trim().toIntOrNull()?.coerceAtLeast(0) ?: 0
            }
        }
        return 0
    }

    fun watchLinkBlobs(link: String): String? =
        link.takeIf { it.length <= MAX_WATCH_LINK }?.let(WATCH_LINK::matchEntire)?.groupValues?.get(1)

    fun unknownWatchLink(link: String): String {
        val core = ByteArray(32).also(SecureRandom()::nextBytes).joinToString("") { "%02x".format(it) }
        return WATCH_LINK.matchEntire(link)?.groups?.get(1)?.range?.let { link.replaceRange(it, core) } ?: link
    }

    private fun isPhoneInternal(url: String): Boolean =
        runCatching { java.net.URI(url).host }.getOrNull().equals("peartube.ipc", ignoreCase = true)

    fun decodeLoad(body: String): TvRemoteLoadRequest? {
        val obj = runCatching { JSONObject(body) }.getOrNull() ?: return null
        val load = decodeTitle(obj) ?: return null
        val items = obj.optJSONArray("queue") ?: return load
        if (items.length() > MAX_QUEUE) return null
        val queue = (0 until items.length()).map { i -> items.optJSONObject(i)?.let(::decodeTitle) ?: return null }
        val index = obj.optInt("queueIndex", 0)
        return if (index in queue.indices) load.copy(queue = queue, queueIndex = index) else load
    }

    private fun decodeTitle(obj: JSONObject): TvRemoteLoadRequest? {
        val watchLink = obj.optString("watchLink").trim()
        if (watchLink.isNotEmpty() && watchLinkBlobs(watchLink) == null) return null
        val streamUrl = obj.optString("streamUrl").trim().takeUnless(::isPhoneInternal).orEmpty()
        if (streamUrl.isEmpty() && watchLink.isEmpty()) return null
        val entry = obj.optJSONObject("entry")
        fun field(key: String, entryKey: String = key): String =
            obj.optString(key).ifBlank { entry?.optString(entryKey).orEmpty() }
        return TvRemoteLoadRequest(
            streamUrl = streamUrl,
            title = field("title").ifBlank { "PearTube Cast" },
            artist = field("artist"),
            album = field("album"),
            artUrl = field("artUrl"),
            entryKey = field("entryKey", "key"),
            entryId = field("entryId", "id"),
            mediaKind = field("mediaKind"),
            startPositionMs = obj.optLong("startPositionMs", 0L).coerceAtLeast(0L),
            watchLink = watchLink,
            loadId = obj.optString("loadId").trim().take(64),
        )
    }

    fun putLanLoad(state: JSONObject, load: TvLanLoad, playing: Long?, held: Boolean): JSONObject {
        val loadState = when (load.phase) {
            TvLanPhase.Opening -> "opening"
            TvLanPhase.Failed -> "failed"
            TvLanPhase.Ended -> "ended"
            TvLanPhase.Handed -> if (playing == load.seq) "loaded" else if (held) "opening" else "ended"
        }
        if (loadState == "loaded") {
            state.optJSONObject("entry")?.put("key", load.request.entryKey)
            state.put("hasNextTrack", load.request.neighbour(1) != null)
                .put("hasPrevTrack", load.request.neighbour(-1) != null)
        }
        return state.put("loadId", load.request.loadId).put("loadState", loadState).put("loadError", load.error)
    }

    private inline fun <T> JSONObject.optPresent(key: String, read: JSONObject.(String) -> T): T? =
        if (has(key) && !isNull(key)) read(key) else null

    fun decodeCommand(body: String): TvRemoteCommand? {
        val obj = runCatching { JSONObject(body) }.getOrNull() ?: return null
        val action = obj.optString("action").trim()
        if (action.isEmpty()) return null
        return TvRemoteCommand(
            action = action,
            positionMs = obj.optPresent("positionMs") { optLong(it, 0L).coerceAtLeast(0L) },
            deltaMs = obj.optPresent("deltaMs") { optLong(it, 0L) },
            value = obj.optString("value").trim(),
            query = obj.optString("query").trim(),
            stream = obj.optPresent("stream") { optInt(it, -1) },
            volume = obj.optPresent("volume") { optDouble(it, -1.0).toFloat().takeIf { v -> v in 0f..1f } },
            muted = obj.optPresent("muted") { optBoolean(it) },
        )
    }

    fun resolveTab(raw: String): TvTab? = when (raw.trim().lowercase(Locale.ROOT)) {
        "home" -> TvTab.Home
        "library" -> TvTab.Library
        "listen" -> TvTab.Listen
        "discover" -> TvTab.Discover
        "search" -> TvTab.Search
        "providers", "settings" -> TvTab.Providers
        "account" -> TvTab.Account
        else -> null
    }

    fun buildStateJson(
        video: TvRemoteVideoSnapshot?,
        music: TvMusicPlayerState,
        currentTab: TvTab,
        canGoBack: Boolean,
        volume: Float,
        muted: Boolean,
    ): JSONObject {
        val base = JSONObject()
            .put("status", "idle")
            .put("playing", false)
            .put("buffering", false)
            .put("positionMs", 0L)
            .put("durationMs", 0L)
            .put("mediaKind", "none")
            .put("expanded", false)
            .put("tracks", JSONArray())
            .put("audio", -2)
            .put("subtitleTrack", -2)
            .put("currentTab", currentTab.name.lowercase(Locale.ROOT))
            .put("tabs", JSONArray(TvTab.entries.map { it.name.lowercase(Locale.ROOT) }))
            .put("canGoBack", canGoBack)
            .put("hasActiveVideo", video != null)
            .put("hasActiveMusic", music.isActive)
            .put("volume", volume.coerceIn(0f, 1f).toDouble())
            .put("muted", muted)
            .put("capabilities", JSONArray(CAPABILITIES))

        if (video != null) {
            val status = when {
                !video.error.isNullOrBlank() -> "error"
                video.ended -> "ended"
                video.buffering -> "buffering"
                video.playing -> "playing"
                else -> "paused"
            }
            val tracksArr = JSONArray().apply {
                for (t in video.tracks) {
                    put(
                        JSONObject()
                            .put("stream", t.stream)
                            .put("kind", t.kind)
                            .put("codec", t.codec)
                            .put("language", t.language.orEmpty())
                            .put("title", t.title.orEmpty()),
                    )
                }
            }
            return base
                .put("status", status)
                .put("playing", video.playing)
                .put("buffering", video.buffering)
                .put("positionMs", video.positionMs.coerceAtLeast(0L))
                .put("durationMs", video.durationMs.coerceAtLeast(0L))
                .put("mediaKind", "video")
                .put("playbackKind", video.kind)
                .put("entry", JSONObject().put("key", video.entryKey).put("title", video.title).put("subtitle", video.subtitle))
                .put("tracks", tracksArr)
                .put("audio", video.audioTrack ?: -2)
                .put("subtitleTrack", video.subtitleTrack ?: -2)
                .put("error", video.error.orEmpty())
                .put("canGoBack", true)
        }

        if (music.isActive) {
            val status = when {
                !music.error.isNullOrBlank() -> "error"
                music.buffering -> "buffering"
                music.playing -> "playing"
                else -> "paused"
            }
            val entry = JSONObject()
                .put("key", music.currentTrack?.entry?.key.orEmpty())
                .put("title", music.displayTitle)
                .put("artist", music.artist)
                .put("album", music.albumTitle)
                .put("subtitle", listOf(music.artist, music.albumTitle).filter { it.isNotBlank() }.joinToString(" · "))
            return base
                .put("status", status)
                .put("playing", music.playing)
                .put("buffering", music.buffering)
                .put("positionMs", music.positionMs.coerceAtLeast(0L))
                .put("durationMs", music.durationMs.coerceAtLeast(0L))
                .put("mediaKind", "music")
                .put("playbackKind", if (music.isCast) "cast" else "local")
                .put("expanded", music.expanded)
                .put("hasNextTrack", music.index + 1 < music.queue.size)
                .put("hasPrevTrack", music.index > 0)
                .put("entry", entry)
                .put("error", music.error.orEmpty())
                .put("canGoBack", canGoBack || music.expanded)
        }

        return base
    }

    fun jsonHttpResponse(status: Int = 200, payload: JSONObject): ByteArray {
        val reason = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            404 -> "Not Found"
            else -> "Error"
        }
        val bodyBytes = payload.toString().toByteArray(Charsets.UTF_8)
        val headers = "HTTP/1.1 $status $reason\r\n" +
            "Content-Type: application/json; charset=utf-8\r\n" +
            "Content-Length: ${bodyBytes.size}\r\n" +
            "Connection: close\r\n" +
            "Access-Control-Allow-Origin: *\r\n\r\n"
        return headers.toByteArray(Charsets.UTF_8) + bodyBytes
    }
}

class TvRemoteServer(
    private val context: Context,
    private val stateProvider: () -> JSONObject,
    private val onCommand: (TvRemoteCommand) -> Unit,
    private val onLoad: (TvRemoteLoadRequest) -> Unit,
) {
    private val lock = Any()
    private val pool: ExecutorService = Executors.newCachedThreadPool()
    // Binding must not block the main thread. One thread keeps call order, so the last request wins.
    private val control: ExecutorService = Executors.newSingleThreadExecutor()
    private var serverSocket: ServerSocket? = null
    private val clients = mutableSetOf<Socket>()
    private var acceptThread: Thread? = null
    private var nsdListener: NsdManager.RegistrationListener? = null
    private var nsdManager: NsdManager? = null

    @Volatile var deviceId: String = loadOrCreateFallbackId()
        private set
    @Volatile var deviceName: String = "PearTube TV"
        private set
    @Volatile var listeningPort: Int = 0
        private set

    fun start(name: () -> String) = control.execute { listen(name()) }

    fun stop() = control.execute(::close)

    private fun listen(name: String) {
        synchronized(lock) {
            updateIdentityLocked(name, "")
            if (serverSocket == null || serverSocket?.isClosed == true) {
                val ss = runCatching { ServerSocket(0, 32, InetAddress.getByName("0.0.0.0")) }.getOrNull() ?: return
                serverSocket = ss
                listeningPort = ss.localPort
                acceptThread = Thread(
                    {
                        while (!ss.isClosed) {
                            val client = try {
                                ss.accept()
                            } catch (_: Exception) {
                                break
                            }
                            val accepted = synchronized(lock) { serverSocket === ss && clients.add(client) }
                            if (!accepted) {
                                closeQuietly(client)
                                break
                            }
                            pool.execute { handleClient(client) }
                        }
                    },
                    "PearTubeTvRemoteServer",
                ).apply {
                    isDaemon = true
                    start()
                }
                registerNsdLocked()
            }
        }
    }

    fun updateIdentity(name: String, id: String) = control.execute {
        synchronized(lock) { updateIdentityLocked(name, id) }
    }

    private fun updateIdentityLocked(name: String, id: String) {
        val cleanName = name.trim().ifEmpty { deviceName }
        val cleanId = id.trim().ifEmpty { deviceId }
        if (cleanName == deviceName && cleanId == deviceId) return
        deviceName = cleanName
        deviceId = cleanId
        if (serverSocket?.isClosed == false) {
            unregisterNsdLocked()
            registerNsdLocked()
        }
    }

    private fun closeQuietly(closeable: AutoCloseable?) {
        if (closeable == null) return
        runCatching { closeable.close() }.onFailure { Log.w("PearTubeTV", "TvRemoteServer close failed: ${it.message}") }
    }

    private fun close() {
        synchronized(lock) {
            unregisterNsdLocked()
            closeQuietly(serverSocket)
            serverSocket = null
            acceptThread = null
            clients.forEach(::closeQuietly)
            clients.clear()
            listeningPort = 0
        }
    }

    private fun loadOrCreateFallbackId(): String {
        val prefs = context.getSharedPreferences("peartube_tv_remote", Context.MODE_PRIVATE)
        val saved = prefs.getString("device_id", null)?.trim().orEmpty()
        if (saved.isNotEmpty()) return saved
        val fresh = UUID.randomUUID().toString().replace("-", "").lowercase(Locale.ROOT)
        prefs.edit().putString("device_id", fresh).apply()
        return fresh
    }

    private fun registerNsdLocked() {
        val port = listeningPort
        if (port <= 0) return
        val mgr = context.getSystemService(Context.NSD_SERVICE) as? NsdManager ?: return
        nsdManager = mgr
        val info = NsdServiceInfo().apply {
            serviceName = deviceName
            serviceType = "_peartube-tvcast._tcp."
            setPort(port)
            setAttribute("id", deviceId)
            setAttribute("name", deviceName)
            setAttribute("platform", "androidtv")
            setAttribute("v", "2")
        }
        val listener = object : NsdManager.RegistrationListener {
            override fun onServiceRegistered(serviceInfo: NsdServiceInfo) {
                Log.i("PearTubeTV", "TvRemoteServer registered NSD: ${serviceInfo.serviceName} port=$port")
            }
            override fun onRegistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                Log.w("PearTubeTV", "TvRemoteServer NSD registration failed: $errorCode")
            }
            override fun onServiceUnregistered(serviceInfo: NsdServiceInfo) = Unit
            override fun onUnregistrationFailed(serviceInfo: NsdServiceInfo, errorCode: Int) = Unit
        }
        nsdListener = listener
        runCatching { mgr.registerService(info, NsdManager.PROTOCOL_DNS_SD, listener) }
            .onFailure { err -> Log.w("PearTubeTV", "TvRemoteServer NSD register threw: ${err.message}") }
    }

    private fun unregisterNsdLocked() {
        val mgr = nsdManager
        val listener = nsdListener
        nsdListener = null
        if (mgr != null && listener != null) {
            runCatching { mgr.unregisterService(listener) }
                .onFailure { err -> Log.w("PearTubeTV", "TvRemoteServer NSD unregister failed: ${err.message}") }
        }
    }

    private fun handleClient(socket: Socket) {
        try {
            socket.soTimeout = 8_000
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream())
            val buffer = ByteArray(65_536)
            var total = 0
            var headerEnd = -1
            var expectedBody = 0
            while (total < buffer.size) {
                val n = input.read(buffer, total, buffer.size - total)
                if (n <= 0) break
                total += n
                if (headerEnd < 0) {
                    val str = String(buffer, 0, total, Charsets.UTF_8)
                    val idx = str.indexOf("\r\n\r\n")
                    if (idx >= 0) {
                        headerEnd = idx + 4
                        expectedBody = TvRemoteHttpCodec.parseContentLength(str.substring(0, idx))
                    }
                }
                if (headerEnd >= 0 && total - headerEnd >= expectedBody) break
            }
            val parsed = TvRemoteHttpCodec.parseHttpRequest(String(buffer, 0, total, Charsets.UTF_8))
            if (socket.isClosed) return
            val response = parsed?.let(::dispatch)
                ?: TvRemoteHttpCodec.jsonHttpResponse(400, JSONObject().put("error", "Malformed HTTP request"))
            output.write(response)
            output.flush()
            // Drain unread overflow bytes (e.g. >64 KiB body) so closing the socket sends TCP FIN instead of RST.
            val leftover = input.available()
            if (leftover > 0) input.skip(leftover.toLong())
        } catch (_: Exception) {
            // Transient LAN probe socket closed early.
        } finally {
            closeQuietly(socket)
            synchronized(lock) { clients.remove(socket) }
        }
    }

    private fun currentStateOr(fallbackStatus: String): JSONObject =
        runCatching { stateProvider() }.getOrElse { JSONObject().put("status", fallbackStatus) }

    private fun dispatch(req: TvRemoteHttpCodec.ParsedHttpRequest): ByteArray = when {
        req.method == "OPTIONS" -> TvRemoteHttpCodec.jsonHttpResponse(200, JSONObject().put("ok", true))
        req.method == "GET" && req.path == "/cast/state" -> TvRemoteHttpCodec.jsonHttpResponse(
            200,
            JSONObject()
                .put("deviceId", deviceId)
                .put("name", deviceName)
                .put("platform", "androidtv")
                .put("state", currentStateOr("idle")),
        )
        req.method == "POST" && req.path == "/cast/command" -> {
            val cmd = TvRemoteHttpCodec.decodeCommand(req.body)
            if (cmd == null) {
                TvRemoteHttpCodec.jsonHttpResponse(400, JSONObject().put("error", "action is required"))
            } else {
                runCatching { onCommand(cmd) }.onFailure { Log.w("PearTubeTV", "onCommand failed: ${it.message}") }
                TvRemoteHttpCodec.jsonHttpResponse(200, JSONObject().put("ok", true).put("state", currentStateOr("idle")))
            }
        }
        req.method == "POST" && req.path == "/cast/load" -> {
            val load = TvRemoteHttpCodec.decodeLoad(req.body)
            if (load == null) {
                TvRemoteHttpCodec.jsonHttpResponse(400, JSONObject().put("error", "This TV can't open that address"))
            } else {
                runCatching { onLoad(load) }.onFailure { Log.w("PearTubeTV", "onLoad failed: ${it.message}") }
                TvRemoteHttpCodec.jsonHttpResponse(200, JSONObject().put("ok", true).put("state", currentStateOr("loading")))
            }
        }
        else -> TvRemoteHttpCodec.jsonHttpResponse(404, JSONObject().put("error", "Not found"))
    }
}
