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
    /** A `peartube://watch/` link, which this TV opens on its own node. Empty for a load that plays [streamUrl]. */
    val watchLink: String = "",
    /** The phone's name for this load. /cast/state repeats it, so the phone knows which load the state is about. */
    val loadId: String = "",
    /** The tracks around this one, with this one at [queueIndex]. Empty for a single title. */
    val queue: List<TvRemoteLoadRequest> = emptyList(),
    val queueIndex: Int = 0,
) {
    /** The track [delta] places from this one, as a load of its own, or null at the end of the queue. */
    fun neighbour(delta: Int): TvRemoteLoadRequest? = queue.getOrNull(queueIndex + delta)
        ?.copy(loadId = loadId, queue = queue, queueIndex = queueIndex + delta, startPositionMs = 0L)
}

/** How far a load from a phone on this network is. `Handed`: a player of this TV took it. */
enum class TvLanPhase { Opening, Handed, Ended, Failed }

/** The last load that a phone on this network sent; [seq] is the cast load the players hold for it. */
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

/**
 * Pure HTTP/JSON codec for the LAN TV remote & cast receiver (`_peartube-tvcast._tcp`).
 * Matches the Apple TV `TvCastHttpCodec` contract while extending commands for full TV navigation.
 */
object TvRemoteHttpCodec {
    data class ParsedHttpRequest(
        val method: String,
        val path: String,
        val body: String,
    )

    fun parseHttpRequest(raw: String): ParsedHttpRequest? {
        val sepIdx = raw.indexOf("\r\n\r\n")
        if (sepIdx < 0) return null
        val head = raw.substring(0, sepIdx)
        val firstLine = head.lineSequence().firstOrNull()?.trim().orEmpty()
        val parts = firstLine.split(" ")
        if (parts.size < 2) return null
        val method = parts[0].uppercase(Locale.ROOT)
        val path = parts[1].substringBefore('?')
        val body = raw.substring(sepIdx + 4)
        return ParsedHttpRequest(method = method, path = path, body = body)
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

    // Exactly one file of one channel. Every other PearTube link (follow a channel, an access pass, pairing) is
    // refused: a load comes from any device on this network, and must change nothing here that stays.
    private val WATCH_LINK = Regex("""peartube://watch/([0-9a-f]{64}):\d{1,15}:\d{1,15}:\d{1,15}:\d{1,15}(\?[^\s#]*)?""")
    private const val MAX_WATCH_LINK = 4_096
    private const val MAX_QUEUE = 100

    /** The blob core that a watch link reads, or null when [link] is not a watch link. */
    fun watchLinkBlobs(link: String): String? =
        link.takeIf { it.length <= MAX_WATCH_LINK }?.let(WATCH_LINK::matchEntire)?.groupValues?.get(1)

    /** [link] with a blob core that no node knows, all else the same. */
    fun unknownWatchLink(link: String): String {
        val core = ByteArray(32).also(SecureRandom()::nextBytes).joinToString("") { "%02x".format(it) }
        return WATCH_LINK.matchEntire(link)?.groups?.get(1)?.range?.let { link.replaceRange(it, core) } ?: link
    }

    // An address inside the phone's own app, which older phone apps send for a library title.
    private fun isPhoneInternal(url: String): Boolean =
        runCatching { java.net.URI(url).host }.getOrNull().equals("peartube.ipc", ignoreCase = true)

    /** Null when [body] names nothing that this TV can open: no usable stream URL and no watch link. */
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
        return TvRemoteLoadRequest(
            streamUrl = streamUrl,
            title = obj.optString("title").ifBlank { entry?.optString("title").orEmpty() }.ifBlank { "PearTube Cast" },
            artist = obj.optString("artist").ifBlank { entry?.optString("artist").orEmpty() },
            album = obj.optString("album").ifBlank { entry?.optString("album").orEmpty() },
            artUrl = obj.optString("artUrl").ifBlank { entry?.optString("artUrl").orEmpty() },
            entryKey = obj.optString("entryKey").ifBlank { entry?.optString("key").orEmpty() },
            entryId = obj.optString("entryId").ifBlank { entry?.optString("id").orEmpty() },
            mediaKind = obj.optString("mediaKind").ifBlank { entry?.optString("mediaKind").orEmpty() },
            startPositionMs = obj.optLong("startPositionMs", 0L).coerceAtLeast(0L),
            watchLink = watchLink,
            loadId = obj.optString("loadId").trim().take(64),
        )
    }

    /**
     * Adds to [state] how far the phone's load [load] is: `opening`, `loaded` (the player state in [state] is about
     * it), `failed` with `loadError`, or `ended`. [playing] is the cast load that [state] shows, and [held] is true
     * while a player has the load but shows nothing of it yet.
     */
    fun putLanLoad(state: JSONObject, load: TvLanLoad, playing: Long?, held: Boolean): JSONObject {
        val loadState = when (load.phase) {
            TvLanPhase.Opening -> "opening"
            TvLanPhase.Failed -> "failed"
            TvLanPhase.Ended -> "ended"
            TvLanPhase.Handed -> if (playing == load.seq) "loaded" else if (held) "opening" else "ended"
        }
        if (loadState == "loaded") {
            // The phone's own key for the title, so it finds the track that a queue has reached.
            state.optJSONObject("entry")?.put("key", load.request.entryKey)
            state.put("hasNextTrack", load.request.neighbour(1) != null)
                .put("hasPrevTrack", load.request.neighbour(-1) != null)
        }
        return state.put("loadId", load.request.loadId).put("loadState", loadState).put("loadError", load.error)
    }

    fun decodeCommand(body: String): TvRemoteCommand? {
        val obj = runCatching { JSONObject(body) }.getOrNull() ?: return null
        val action = obj.optString("action").trim()
        if (action.isEmpty()) return null
        val positionMs = if (obj.has("positionMs") && !obj.isNull("positionMs")) {
            obj.optLong("positionMs", 0L).coerceAtLeast(0L)
        } else {
            null
        }
        val deltaMs = if (obj.has("deltaMs") && !obj.isNull("deltaMs")) {
            obj.optLong("deltaMs", 0L)
        } else {
            null
        }
        val stream = if (obj.has("stream") && !obj.isNull("stream")) {
            obj.optInt("stream", -1)
        } else {
            null
        }
        val volume = if (obj.has("volume") && !obj.isNull("volume")) {
            obj.optDouble("volume", -1.0).toFloat().takeIf { it in 0f..1f }
        } else {
            null
        }
        val muted = if (obj.has("muted") && !obj.isNull("muted")) {
            obj.optBoolean("muted")
        } else {
            null
        }
        return TvRemoteCommand(
            action = action,
            positionMs = positionMs,
            deltaMs = deltaMs,
            value = obj.optString("value").trim(),
            query = obj.optString("query").trim(),
            stream = stream,
            volume = volume,
            muted = muted,
        )
    }

    fun resolveTab(raw: String): TvTab? {
        return when (raw.trim().lowercase(Locale.ROOT)) {
            "home" -> TvTab.Home
            "library" -> TvTab.Library
            "listen" -> TvTab.Listen
            "discover" -> TvTab.Discover
            "search" -> TvTab.Search
            "providers", "settings" -> TvTab.Providers
            "account" -> TvTab.Account
            else -> null
        }
    }

    fun buildStateJson(
        video: TvRemoteVideoSnapshot?,
        music: TvMusicPlayerState,
        currentTab: TvTab,
        canGoBack: Boolean,
        volume: Float,
        muted: Boolean,
    ): JSONObject {
        val tabsArr = JSONArray().apply {
            TvTab.entries.forEach { put(it.name.lowercase(Locale.ROOT)) }
        }
        val capsArr = JSONArray().apply {
            put("dpad")
            put("volume")
            put("tabs")
            put("search")
            put("media")
            put("tracks")
            put("watchLink")
        }

        if (video != null) {
            val status = when {
                !video.error.isNullOrBlank() -> "error"
                video.ended -> "ended"
                video.buffering -> "buffering"
                video.playing -> "playing"
                else -> "paused"
            }
            val tracksArr = JSONArray()
            for (t in video.tracks) {
                tracksArr.put(
                    JSONObject()
                        .put("stream", t.stream)
                        .put("kind", t.kind)
                        .put("codec", t.codec)
                        .put("language", t.language.orEmpty())
                        .put("title", t.title.orEmpty()),
                )
            }
            val entry = JSONObject()
                .put("key", video.entryKey)
                .put("title", video.title)
                .put("subtitle", video.subtitle)
            return JSONObject()
                .put("status", status)
                .put("playing", video.playing)
                .put("buffering", video.buffering)
                .put("positionMs", video.positionMs.coerceAtLeast(0L))
                .put("durationMs", video.durationMs.coerceAtLeast(0L))
                .put("mediaKind", "video")
                .put("playbackKind", video.kind)
                .put("expanded", false)
                .put("entry", entry)
                .put("tracks", tracksArr)
                .put("audio", video.audioTrack ?: -2)
                .put("subtitleTrack", video.subtitleTrack ?: -2)
                .put("error", video.error.orEmpty())
                .put("currentTab", currentTab.name.lowercase(Locale.ROOT))
                .put("tabs", tabsArr)
                .put("canGoBack", true)
                .put("hasActiveVideo", true)
                .put("hasActiveMusic", music.isActive)
                .put("volume", volume.coerceIn(0f, 1f).toDouble())
                .put("muted", muted)
                .put("capabilities", capsArr)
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
            return JSONObject()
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
                .put("tracks", JSONArray())
                .put("audio", -2)
                .put("subtitleTrack", -2)
                .put("error", music.error.orEmpty())
                .put("currentTab", currentTab.name.lowercase(Locale.ROOT))
                .put("tabs", tabsArr)
                .put("canGoBack", canGoBack || music.expanded)
                .put("hasActiveVideo", false)
                .put("hasActiveMusic", true)
                .put("volume", volume.coerceIn(0f, 1f).toDouble())
                .put("muted", muted)
                .put("capabilities", capsArr)
        }

        return JSONObject()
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
            .put("tabs", tabsArr)
            .put("canGoBack", canGoBack)
            .put("hasActiveVideo", false)
            .put("hasActiveMusic", false)
            .put("volume", volume.coerceIn(0f, 1f).toDouble())
            .put("muted", muted)
            .put("capabilities", capsArr)
    }

    fun jsonHttpResponse(status: Int = 200, payload: JSONObject): ByteArray {
        val reason = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            404 -> "Not Found"
            else -> "Error"
        }
        val bodyBytes = payload.toString().toByteArray(Charsets.UTF_8)
        val headers = buildString {
            append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ").append(bodyBytes.size).append("\r\n")
            append("Connection: close\r\n")
            append("Access-Control-Allow-Origin: *\r\n")
            append("\r\n")
        }.toByteArray(Charsets.UTF_8)
        return headers + bodyBytes
    }
}

/**
 * Lightweight zero-dependency LAN HTTP server + NSD advertiser (`_peartube-tvcast._tcp`) on Android TV.
 * Allows any PearTube phone on the same LAN to inspect what is currently playing (local or cast),
 * navigate the TV app with a D-pad / tab bar / phone search keyboard, and control playback & volume.
 */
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

    /** Reads [name] only when the listener opens, so a default cannot replace a name learned meanwhile. */
    fun start(name: () -> String) = control.execute { listen(name()) }

    // Waits for the port, so call it off the main thread. The companion PR removes it.
    fun start(name: String) { control.submit { listen(name) }.get() }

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
                                runCatching { client.close() }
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

    // A late worker update can change the next advertisement, never start a listener.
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

    private fun close() {
        synchronized(lock) {
            unregisterNsdLocked()
            runCatching { serverSocket?.close() }
            serverSocket = null
            acceptThread = null
            for (client in clients) runCatching { client.close() }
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
                if (headerEnd >= 0 && total - headerEnd >= expectedBody) {
                    break
                }
            }
            val raw = String(buffer, 0, total, Charsets.UTF_8)
            val parsed = TvRemoteHttpCodec.parseHttpRequest(raw)
            if (socket.isClosed) return
            val response = if (parsed == null) {
                TvRemoteHttpCodec.jsonHttpResponse(
                    status = 400,
                    payload = JSONObject().put("error", "Malformed HTTP request"),
                )
            } else {
                dispatch(parsed)
            }
            output.write(response)
            output.flush()
        } catch (_: Exception) {
            // Transient LAN probe socket closed early.
        } finally {
            runCatching { socket.close() }
            synchronized(lock) { clients.remove(socket) }
        }
    }

    private fun dispatch(req: TvRemoteHttpCodec.ParsedHttpRequest): ByteArray {
        return when {
            req.method == "OPTIONS" -> {
                TvRemoteHttpCodec.jsonHttpResponse(200, JSONObject().put("ok", true))
            }
            req.method == "GET" && req.path == "/cast/state" -> {
                val stateObj = runCatching { stateProvider() }.getOrElse { JSONObject().put("status", "idle") }
                TvRemoteHttpCodec.jsonHttpResponse(
                    200,
                    JSONObject()
                        .put("deviceId", deviceId)
                        .put("name", deviceName)
                        .put("platform", "androidtv")
                        .put("state", stateObj),
                )
            }
            req.method == "POST" && req.path == "/cast/command" -> {
                val cmd = TvRemoteHttpCodec.decodeCommand(req.body)
                if (cmd == null) {
                    TvRemoteHttpCodec.jsonHttpResponse(400, JSONObject().put("error", "action is required"))
                } else {
                    runCatching { onCommand(cmd) }
                    val stateObj = runCatching { stateProvider() }.getOrElse { JSONObject().put("status", "idle") }
                    TvRemoteHttpCodec.jsonHttpResponse(
                        200,
                        JSONObject()
                            .put("ok", true)
                            .put("state", stateObj),
                    )
                }
            }
            req.method == "POST" && req.path == "/cast/load" -> {
                val load = TvRemoteHttpCodec.decodeLoad(req.body)
                if (load == null) {
                    TvRemoteHttpCodec.jsonHttpResponse(400, JSONObject().put("error", "This TV can't open that address"))
                } else {
                    runCatching { onLoad(load) }
                    val stateObj = runCatching { stateProvider() }.getOrElse { JSONObject().put("status", "loading") }
                    TvRemoteHttpCodec.jsonHttpResponse(
                        200,
                        JSONObject()
                            .put("ok", true)
                            .put("state", stateObj),
                    )
                }
            }
            else -> {
                TvRemoteHttpCodec.jsonHttpResponse(404, JSONObject().put("error", "Not found"))
            }
        }
    }
}
