package com.peartube.app

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.io.ByteArrayOutputStream
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors

data class LanTvCastDevice(
    val id: String,
    val name: String,
    val host: String,
    val port: Int,
    val platform: String = "tvos",
) {
    val isAndroidTv: Boolean
        get() = platform.equals("androidtv", ignoreCase = true)

    val platformLabel: String
        get() = if (isAndroidTv) "Android TV" else "Apple TV"
}

data class LanTvTrackInfo(
    val stream: Int,
    val kind: String,
    val codec: String = "",
    val language: String = "",
    val title: String = "",
) {
    val displayLabel: String
        get() = listOf(title, language.uppercase(Locale.ROOT), codec.uppercase(Locale.ROOT))
            .firstOrNull { it.isNotBlank() } ?: "Track $stream"
}

data class LanTvCastSession(
    val device: LanTvCastDevice,
    val status: String = "idle",
    val playing: Boolean = false,
    val buffering: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val mediaKind: String = "none",
    val playbackKind: String = "",
    val expanded: Boolean = false,
    val hasNextTrack: Boolean = false,
    val hasPrevTrack: Boolean = false,
    val title: String = "",
    val subtitle: String = "",
    val artist: String = "",
    val album: String = "",
    val error: String? = null,
    val currentTab: String = "home",
    val tabs: List<String> = emptyList(),
    val canGoBack: Boolean = false,
    val hasActiveVideo: Boolean = false,
    val hasActiveMusic: Boolean = false,
    val volume: Float = 1f,
    val muted: Boolean = false,
    val tracks: List<LanTvTrackInfo> = emptyList(),
    val audioTrack: Int = -2,
    val subtitleTrack: Int = -2,
    val capabilities: Set<String> = emptySet(),
    val entryKey: String = "",
    /** The last load a phone sent this TV: `opening`, `loaded`, `failed` or `ended`. Empty on an older TV app. */
    val loadId: String = "",
    val loadState: String = "",
    val loadError: String = "",
) {
    val active: Boolean
        get() = status != "idle" && status != "ended" && (playing || buffering || title.isNotBlank())

    val hasMedia: Boolean
        get() = active

    val supportsVolume: Boolean
        get() = "volume" in capabilities || device.isAndroidTv

    val supportsDpad: Boolean
        get() = "dpad" in capabilities || device.isAndroidTv || tabs.isNotEmpty()
}

object LanTvRemoteLogic {
    private fun norm(raw: String): String =
        raw.trim().lowercase(Locale.ROOT).replace(Regex("[^a-z0-9]+"), "")

    fun findMatchingLanDevice(receiver: CastReceiver, lanDevices: List<LanTvCastDevice>): LanTvCastDevice? {
        if (lanDevices.isEmpty()) return null
        val recId = receiver.id.trim()
        if (recId.isNotEmpty()) {
            lanDevices.firstOrNull { it.id.equals(recId, ignoreCase = true) }?.let { return it }
        }
        val recName = norm(receiver.name)
        if (recName.isNotEmpty()) {
            lanDevices.firstOrNull { norm(it.name) == recName }?.let { return it }
        }
        return null
    }

    /**
     * The LAN TV list after discovery resolved [found]. A TV listed under the same id keeps its address until the new
     * one [answered]: mDNS caches can still hold the record of a TV process that was killed, with a port that is now
     * closed, beside the TV's current one.
     */
    fun withFound(devices: List<LanTvCastDevice>, found: LanTvCastDevice, answered: Boolean): List<LanTvCastDevice> {
        val i = devices.indexOfFirst { it.id == found.id }
        return when {
            i < 0 -> devices + found
            answered -> devices.toMutableList().also { it[i] = found }
            else -> devices
        }
    }

    fun unmatchedLanDevices(receivers: List<CastReceiver>, lanDevices: List<LanTvCastDevice>): List<LanTvCastDevice> {
        if (receivers.isEmpty()) return lanDevices
        val matchedIds = receivers.mapNotNull { findMatchingLanDevice(it, lanDevices)?.id }.toSet()
        return lanDevices.filter { it.id !in matchedIds }
    }

    fun isSameTv(castSession: CastSession?, lanSession: LanTvCastSession?): Boolean {
        if (castSession == null || lanSession == null) return false
        val recId = castSession.receiverId.trim()
        val devId = lanSession.device.id.trim()
        if (recId.isNotEmpty() && devId.isNotEmpty() && recId.equals(devId, ignoreCase = true)) {
            return true
        }
        val recName = norm(castSession.receiverName)
        val devName = norm(lanSession.device.name)
        return recName.isNotEmpty() && recName == devName
    }
}

/**
 * Discovers and controls PearTube Apple TV (`_peartube-tvcast._tcp`) receivers on the local LAN.
 * Includes a single-token ephemeral LAN HTTP relay when casting loopback phone streams (such as
 * cached audio or P2P `/v1/blob` endpoints) so Apple TV can stream audio directly from the phone.
 */
object LanTvCastClient {
    const val SERVICE_TYPE = "_peartube-tvcast._tcp."

    private val relayPool = Executors.newCachedThreadPool()
    private val relayLock = Any()
    @Volatile private var relaySocket: ServerSocket? = null
    @Volatile private var relayToken: String = ""
    @Volatile private var relayUpstreamUrl: String = ""

    fun exposeLoopbackUrlForLan(loopbackUrl: String): String {
        val clean = loopbackUrl.trim()
        val parsed = runCatching { URL(clean) }.getOrNull() ?: return clean
        val host = parsed.host.lowercase(Locale.ROOT)
        if (host != "127.0.0.1" && host != "localhost") return clean
        val lanIp = findLanIpv4Address() ?: return clean
        synchronized(relayLock) {
            var ss = relaySocket
            if (ss == null || ss.isClosed) {
                ss = ServerSocket(0, 16, InetAddress.getByName("0.0.0.0"))
                relaySocket = ss
                val acceptSocket = ss
                val t = Thread(
                    {
                        while (!acceptSocket.isClosed) {
                            val client = try {
                                acceptSocket.accept()
                            } catch (_: Exception) {
                                break
                            }
                            relayPool.execute { handleRelayClient(client) }
                        }
                    },
                    "PearTubeAppleTvStreamRelay",
                )
                t.isDaemon = true
                t.start()
            }
            val token = UUID.randomUUID().toString().replace("-", "")
            relayToken = token
            relayUpstreamUrl = clean
            return "http://$lanIp:${ss.localPort}/r/$token"
        }
    }

    fun clearRelay() {
        synchronized(relayLock) {
            relayToken = ""
            relayUpstreamUrl = ""
            runCatching { relaySocket?.close() }
            relaySocket = null
        }
    }

    private fun handleRelayClient(socket: Socket) {
        try {
            socket.soTimeout = 20_000
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream())
            val headerBytes = ByteArray(8192)
            var total = 0
            while (total < headerBytes.size) {
                val b = input.read()
                if (b == -1) break
                headerBytes[total++] = b.toByte()
                if (total >= 4 &&
                    headerBytes[total - 4] == '\r'.code.toByte() &&
                    headerBytes[total - 3] == '\n'.code.toByte() &&
                    headerBytes[total - 2] == '\r'.code.toByte() &&
                    headerBytes[total - 1] == '\n'.code.toByte()
                ) {
                    break
                }
            }
            val headText = String(headerBytes, 0, total, Charsets.UTF_8)
            val lines = headText.split("\r\n")
            val reqParts = lines.firstOrNull()?.split(" ").orEmpty()
            val method = reqParts.getOrNull(0)?.uppercase(Locale.ROOT) ?: "GET"
            val path = reqParts.getOrNull(1)?.substringBefore('?').orEmpty()
            val expectedToken = relayToken
            val upstream = relayUpstreamUrl
            if (expectedToken.isEmpty() || upstream.isEmpty() || path != "/r/$expectedToken") {
                output.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                output.flush()
                return
            }
            val rangeHeader = lines.drop(1).firstOrNull { it.startsWith("Range:", ignoreCase = true) }
                ?.substringAfter(':')?.trim()
            val conn = (URL(upstream).openConnection() as HttpURLConnection).apply {
                requestMethod = if (method == "HEAD") "HEAD" else "GET"
                connectTimeout = 8_000
                readTimeout = 20_000
                if (!rangeHeader.isNullOrBlank()) setRequestProperty("Range", rangeHeader)
            }
            try {
                val code = conn.responseCode
                val reason = conn.responseMessage ?: if (code == 206) "Partial Content" else "OK"
                val sb = StringBuilder()
                sb.append("HTTP/1.1 $code $reason\r\n")
                conn.contentType?.let { sb.append("Content-Type: $it\r\n") }
                conn.getHeaderField("Content-Length")?.let { sb.append("Content-Length: $it\r\n") }
                conn.getHeaderField("Content-Range")?.let { sb.append("Content-Range: $it\r\n") }
                sb.append("Accept-Ranges: bytes\r\n")
                sb.append("Connection: close\r\n\r\n")
                output.write(sb.toString().toByteArray(Charsets.UTF_8))
                if (method != "HEAD") {
                    val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                    stream?.use { src ->
                        val buf = ByteArray(32_768)
                        while (true) {
                            val n = src.read(buf)
                            if (n <= 0) break
                            output.write(buf, 0, n)
                        }
                    }
                }
                output.flush()
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            // Client closed or timed out.
        } finally {
            runCatching { socket.close() }
        }
    }

    private fun findLanIpv4Address(): String? = runCatching {
        val ifaces = NetworkInterface.getNetworkInterfaces() ?: return null
        while (ifaces.hasMoreElements()) {
            val nif = ifaces.nextElement()
            if (!nif.isUp || nif.isLoopback || nif.isVirtual) continue
            val addrs = nif.inetAddresses
            while (addrs.hasMoreElements()) {
                val addr = addrs.nextElement()
                if (addr is Inet4Address && !addr.isLoopbackAddress && addr.isSiteLocalAddress) {
                    val ip = addr.hostAddress
                    if (!ip.isNullOrBlank()) return ip
                }
            }
        }
        null
    }.getOrNull()

    fun nsdInfoToDevice(info: NsdServiceInfo): LanTvCastDevice? {
        val attrs = info.attributes.orEmpty()
        fun attr(key: String): String = attrs[key]?.toString(Charsets.UTF_8)?.trim().orEmpty()
        val hostAddr = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            info.hostAddresses.firstOrNull { it is Inet4Address }?.hostAddress
                ?: info.hostAddresses.firstOrNull()?.hostAddress
        } else {
            @Suppress("DEPRECATION")
            info.host?.hostAddress
        }?.trim().orEmpty()
        if (hostAddr.isBlank() || info.port <= 0) return null
        val name = attr("name").ifBlank { info.serviceName?.trim().orEmpty() }.ifBlank { "Apple TV" }
        val id = attr("id").ifBlank { "tvos-${hostAddr.replace('.', '-')}-${info.port}" }
        val platform = attr("platform").ifBlank { "tvos" }
        return LanTvCastDevice(id = id, name = name, host = hostAddr, port = info.port, platform = platform)
    }

    fun startDiscovery(
        context: Context,
        onFound: (LanTvCastDevice) -> Unit,
    ): () -> Unit {
        val nsd = runCatching { context.getSystemService(NsdManager::class.java) }.getOrNull()
            ?: return {}
        var active = true
        val listener = object : NsdManager.DiscoveryListener {
            override fun onStartDiscoveryFailed(serviceType: String?, errorCode: Int) {}
            override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) {}
            override fun onDiscoveryStarted(serviceType: String?) {}
            override fun onDiscoveryStopped(serviceType: String?) {}
            override fun onServiceLost(serviceInfo: NsdServiceInfo?) {}
            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                if (!active) return
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    runCatching {
                        nsd.registerServiceInfoCallback(
                            serviceInfo,
                            relayPool,
                            object : NsdManager.ServiceInfoCallback {
                                override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {}
                                override fun onServiceLost() {}
                                override fun onServiceInfoCallbackUnregistered() {}
                                override fun onServiceUpdated(updated: NsdServiceInfo) {
                                    val dev = nsdInfoToDevice(updated)
                                    if (dev != null) {
                                        onFound(dev)
                                        runCatching { nsd.unregisterServiceInfoCallback(this) }
                                    }
                                }
                            },
                        )
                    }
                } else {
                    @Suppress("DEPRECATION")
                    runCatching {
                        nsd.resolveService(
                            serviceInfo,
                            object : NsdManager.ResolveListener {
                                override fun onResolveFailed(info: NsdServiceInfo?, errorCode: Int) {}
                                override fun onServiceResolved(resolved: NsdServiceInfo) {
                                    nsdInfoToDevice(resolved)?.let(onFound)
                                }
                            },
                        )
                    }
                }
            }
        }
        runCatching { nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener) }
        return {
            if (active) {
                active = false
                runCatching { nsd.stopServiceDiscovery(listener) }
            }
        }
    }

    /** Sends [title]; [queue] holds the tracks around it, with [title] at [queueIndex]. */
    suspend fun load(
        device: LanTvCastDevice,
        title: LanTvTitle,
        loadId: String,
        queue: List<LanTvTitle> = emptyList(),
        queueIndex: Int = 0,
    ): Result<LanTvCastSession> = withContext(Dispatchers.IO) {
        val streamUrl = if (title.streamUrl.isEmpty()) "" else exposeLoopbackUrlForLan(title.streamUrl)
        val body = title.copy(streamUrl = streamUrl).json().put("loadId", loadId)
        if (queue.size > 1) {
            val (items, index) = LanTvLoad.queueJson(queue, queueIndex)
            body.put("queue", items).put("queueIndex", index)
        }
        postJson(device, "/cast/load", body).map { parseSession(device, it.optJSONObject("state")) }
    }

    suspend fun command(
        device: LanTvCastDevice,
        action: String,
        positionMs: Long? = null,
        deltaMs: Long? = null,
        value: String? = null,
        query: String? = null,
        stream: Int? = null,
        volume: Float? = null,
        muted: Boolean? = null,
    ): Result<LanTvCastSession> = withContext(Dispatchers.IO) {
        val body = buildCommandJson(
            action = action,
            positionMs = positionMs,
            deltaMs = deltaMs,
            value = value,
            query = query,
            stream = stream,
            volume = volume,
            muted = muted,
        )
        if (action == "stop") clearRelay()
        postJson(device, "/cast/command", body).map { parseSession(device, it.optJSONObject("state")) }
    }

    fun buildCommandJson(
        action: String,
        positionMs: Long? = null,
        deltaMs: Long? = null,
        value: String? = null,
        query: String? = null,
        stream: Int? = null,
        volume: Float? = null,
        muted: Boolean? = null,
    ): JSONObject = JSONObject().put("action", action).apply {
        positionMs?.let { put("positionMs", it) }
        deltaMs?.let { put("deltaMs", it) }
        if (!value.isNullOrBlank()) put("value", value)
        if (!query.isNullOrBlank()) put("query", query)
        stream?.let { put("stream", it) }
        volume?.let { put("volume", it.coerceIn(0f, 1f).toDouble()) }
        muted?.let { put("muted", it) }
    }

    suspend fun fetchState(device: LanTvCastDevice): Result<LanTvCastSession> = withContext(Dispatchers.IO) {
        lanHttpRequest(device, method = "GET", path = "/cast/state", payload = null)
            .map { parseSession(device, it.optJSONObject("state")) }
    }

    private fun postJson(device: LanTvCastDevice, path: String, payload: JSONObject): Result<JSONObject> =
        lanHttpRequest(device, method = "POST", path = path, payload = payload)

    /**
     * Restricts LAN TV remote HTTP traffic strictly to RFC1918 / loopback / link-local / ULA / `.local`
     * hosts so public-internet traffic always remains governed by `network_security_config.xml`.
     */
    fun isPrivateLanHost(rawHost: String): Boolean {
        val clean = rawHost.trim().trimStart('[').trimEnd(']').substringBefore('%').lowercase(Locale.ROOT)
        if (clean.isEmpty()) return false
        if (clean == "localhost" || clean.endsWith(".local")) return true
        val addr = runCatching { InetAddress.getByName(clean) }.getOrNull() ?: return false
        if (addr.isLoopbackAddress || addr.isLinkLocalAddress || addr.isSiteLocalAddress) return true
        if (addr is Inet6Address) {
            val b0 = addr.address.firstOrNull()?.toInt()?.and(0xFF) ?: return false
            // RFC 4193 Unique Local Address (fc00::/7)
            if ((b0 and 0xFE) == 0xFC) return true
        }
        return false
    }

    /**
     * Raw TCP HTTP/1.1 client for local-network TV remote calls (`_peartube-tvcast._tcp`).
     * Uses `java.net.Socket` restricted to [isPrivateLanHost] so Android's loopback-only
     * `network_security_config.xml` continues blocking public cleartext HTTP while allowing
     * local Wi-Fi TV remote control.
     */
    internal fun lanHttpRequest(
        device: LanTvCastDevice,
        method: String,
        path: String,
        payload: JSONObject?,
    ): Result<JSONObject> = runCatching {
        require(isPrivateLanHost(device.host)) { "Refusing non-LAN TV remote host: ${device.host}" }
        require(device.port in 1..65535) { "Invalid TV remote port: ${device.port}" }
        val bodyBytes = payload?.toString()?.toByteArray(Charsets.UTF_8) ?: ByteArray(0)
        val hostHeader = if (device.host.contains(':')) "[${device.host}]:${device.port}" else "${device.host}:${device.port}"
        val reqHead = buildString {
            append(method).append(' ').append(path).append(" HTTP/1.1\r\n")
            append("Host: ").append(hostHeader).append("\r\n")
            if (payload != null) {
                append("Content-Type: application/json; charset=utf-8\r\n")
                append("Content-Length: ").append(bodyBytes.size).append("\r\n")
            }
            append("Accept: application/json\r\n")
            append("Connection: close\r\n")
            append("\r\n")
        }.toByteArray(Charsets.UTF_8)

        val socket = Socket()
        try {
            socket.connect(InetSocketAddress(device.host, device.port), 4_000)
            socket.soTimeout = 6_000
            val out = BufferedOutputStream(socket.getOutputStream())
            out.write(reqHead)
            if (bodyBytes.isNotEmpty()) out.write(bodyBytes)
            out.flush()

            val input = BufferedInputStream(socket.getInputStream())
            val rawOut = ByteArrayOutputStream()
            val buf = ByteArray(8_192)
            var headerEnd = -1
            var contentLength = -1
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                rawOut.write(buf, 0, n)
                if (rawOut.size() > 1_048_576) error("TV remote response too large")
                if (headerEnd < 0) {
                    val bytes = rawOut.toByteArray()
                    val headIdx = findHttpHeaderEnd(bytes)
                    if (headIdx >= 0) {
                        headerEnd = headIdx + 4
                        val headStr = String(bytes, 0, headIdx, Charsets.UTF_8)
                        contentLength = parseHttpContentLength(headStr)
                    }
                }
                if (headerEnd >= 0 && contentLength >= 0 && rawOut.size() - headerEnd >= contentLength) {
                    break
                }
            }
            val full = rawOut.toByteArray()
            val sep = findHttpHeaderEnd(full)
            if (sep < 0) error("Malformed HTTP response from ${device.name}")
            val headText = String(full, 0, sep, Charsets.UTF_8)
            val statusLine = headText.lineSequence().firstOrNull().orEmpty()
            val code = statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: 0
            val bodyStart = sep + 4
            val bodyLen = if (contentLength >= 0) {
                minOf(contentLength, full.size - bodyStart).coerceAtLeast(0)
            } else {
                (full.size - bodyStart).coerceAtLeast(0)
            }
            val bodyText = String(full, bodyStart, bodyLen, Charsets.UTF_8).trim()
            if (code !in 200..299) {
                error("${device.name} returned HTTP $code")
            }
            JSONObject(bodyText.ifBlank { "{}" })
        } finally {
            runCatching { socket.close() }
        }
    }

    private fun findHttpHeaderEnd(bytes: ByteArray): Int {
        for (i in 0 until bytes.size - 3) {
            if (bytes[i] == '\r'.code.toByte() &&
                bytes[i + 1] == '\n'.code.toByte() &&
                bytes[i + 2] == '\r'.code.toByte() &&
                bytes[i + 3] == '\n'.code.toByte()
            ) {
                return i
            }
        }
        return -1
    }

    private fun parseHttpContentLength(head: String): Int {
        for (line in head.split("\r\n")) {
            val idx = line.indexOf(':')
            if (idx > 0 && line.substring(0, idx).trim().equals("content-length", ignoreCase = true)) {
                return line.substring(idx + 1).trim().toIntOrNull()?.coerceAtLeast(0) ?: -1
            }
        }
        return -1
    }

    fun parseSession(device: LanTvCastDevice, st: JSONObject?): LanTvCastSession {
        if (st == null) return LanTvCastSession(device = device)
        val entry = st.optJSONObject("entry")
        val tabsList = buildList {
            val arr = st.optJSONArray("tabs")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val v = arr.optString(i).trim()
                    if (v.isNotEmpty()) add(v)
                }
            }
        }
        val capsSet = buildSet {
            val arr = st.optJSONArray("capabilities")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val v = arr.optString(i).trim()
                    if (v.isNotEmpty()) add(v)
                }
            }
        }
        val trackList = buildList {
            val arr = st.optJSONArray("tracks")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val t = arr.optJSONObject(i) ?: continue
                    val stream = t.optInt("stream", -1)
                    val kind = t.optString("kind").trim()
                    if (stream >= 0 && kind.isNotEmpty()) {
                        add(
                            LanTvTrackInfo(
                                stream = stream,
                                kind = kind,
                                codec = t.optString("codec").trim(),
                                language = t.optString("language").trim(),
                                title = t.optString("title").trim(),
                            ),
                        )
                    }
                }
            }
        }
        return LanTvCastSession(
            device = device,
            status = st.optString("status", "idle"),
            playing = st.optBoolean("playing", false),
            buffering = st.optBoolean("buffering", false),
            positionMs = st.optLong("positionMs", 0L),
            durationMs = st.optLong("durationMs", 0L),
            mediaKind = st.optString("mediaKind", "none"),
            playbackKind = st.optString("playbackKind", ""),
            expanded = st.optBoolean("expanded", false),
            hasNextTrack = st.optBoolean("hasNextTrack", false),
            hasPrevTrack = st.optBoolean("hasPrevTrack", false),
            title = entry?.optString("title").orEmpty(),
            subtitle = entry?.optString("subtitle").orEmpty(),
            artist = entry?.optString("artist").orEmpty(),
            album = entry?.optString("album").orEmpty(),
            error = st.optString("error").takeIf { it.isNotBlank() },
            currentTab = st.optString("currentTab", "home").ifBlank { "home" },
            tabs = tabsList,
            canGoBack = st.optBoolean("canGoBack", false),
            hasActiveVideo = st.optBoolean("hasActiveVideo", false),
            hasActiveMusic = st.optBoolean("hasActiveMusic", false),
            volume = st.optDouble("volume", 1.0).toFloat().coerceIn(0f, 1f),
            muted = st.optBoolean("muted", false),
            tracks = trackList,
            audioTrack = st.optInt("audio", -2),
            subtitleTrack = st.optInt("subtitleTrack", -2),
            capabilities = capsSet,
            entryKey = entry?.optString("key").orEmpty(),
            loadId = st.optString("loadId"),
            loadState = st.optString("loadState"),
            loadError = st.optString("loadError"),
        )
    }
}
