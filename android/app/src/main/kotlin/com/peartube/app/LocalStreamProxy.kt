package com.peartube.app

import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.runBlocking

/**
 * Lightweight loopback-only (127.0.0.1) HTTP Range proxy that bridges HTTPS audio streams
 * (e.g., YouTube audio/mp4, direct HTTPS audio links) and locally cached audio files into
 * PearTube's native Rust player (`peartube-media` / AAudio), using single-round-trip chunked
 * Range requests for fast startup and seeking.
 */
internal object LocalStreamProxy {
    private data class Target(
        @Volatile var url: String = "",
        val userAgent: String = "",
        val localFile: File? = null,
        /** Last redirect, tagged with the [url] it was reached from. */
        @Volatile var redirect: Pair<String, String>? = null,
        @Volatile var contentLength: Long = -1L,
        @Volatile var contentType: String = "audio/mp4",
        @Volatile var touchedAt: Long = 0L,
    ) {
        /** Outcome of the one re-resolve for each refused URL; guarded by the target's monitor. */
        val refreshes = HashMap<String, Boolean>()
    }

    private const val UPSTREAM_CHUNK_BYTES = 1024L * 1024L // 1 MiB chunks avoid upstream throttling
    private const val MAX_TARGETS = 32
    private const val MAX_REDIRECTS = 5
    private const val CONNECT_TIMEOUT_MS = 8_000
    private const val READ_TIMEOUT_MS = 15_000

    private val proxyStatus = Regex("""HTTP (?:GET|HEAD) http://127\.0\.0\.1:\d+/s/\S+ .*?status (\d{3})\b""")

    fun playbackError(message: String): String {
        val status = proxyStatus.find(message)?.groupValues?.get(1) ?: return message
        return "HTTP $status: audio stream request failed"
    }

    private val started = AtomicBoolean(false)
    private val targets = ConcurrentHashMap<String, Target>()
    private val touchSeq = AtomicLong(0L)
    private val pool = Executors.newCachedThreadPool()

    @Volatile
    private var serverPort: Int = 0

    @Volatile
    private var serverSocket: ServerSocket? = null

    fun resolvePlayerUrl(
        url: String,
        userAgent: String = "",
        contentLength: Long = -1L,
        contentType: String = "audio/mp4",
    ): String {
        val trimmed = url.trim()
        return if (trimmed.startsWith("https://", ignoreCase = true)) {
            register(trimmed, userAgent, contentLength, contentType)
        } else {
            trimmed
        }
    }

    fun register(
        httpsUrl: String,
        userAgent: String = "",
        contentLength: Long = -1L,
        contentType: String = "audio/mp4",
    ): String {
        ensureStarted()
        val port = serverPort
        if (port <= 0) return httpsUrl
        evictOldestTargetsIfNeeded()
        val token = UUID.randomUUID().toString().replace("-", "")
        targets[token] = Target(
            url = httpsUrl,
            userAgent = userAgent,
            contentLength = if (contentLength > 0L) contentLength else -1L,
            contentType = contentType.trim().ifBlank { "audio/mp4" },
            touchedAt = touchSeq.incrementAndGet(),
        )
        return "http://127.0.0.1:$port/s/$token"
    }

    fun registerFile(file: File, contentType: String = "audio/mp4"): String {
        ensureStarted()
        val port = serverPort
        if (port <= 0) return file.toURI().toString()
        evictOldestTargetsIfNeeded()
        val token = UUID.randomUUID().toString().replace("-", "")
        targets[token] = Target(
            localFile = file,
            contentLength = file.length(),
            contentType = contentType,
            touchedAt = touchSeq.incrementAndGet(),
        )
        return "http://127.0.0.1:$port/s/$token"
    }

    private fun evictOldestTargetsIfNeeded() {
        if (targets.size < MAX_TARGETS) return
        val overflow = targets.size - (MAX_TARGETS - 4)
        if (overflow <= 0) return
        targets.entries
            .sortedBy { it.value.touchedAt }
            .take(overflow)
            .forEach { targets.remove(it.key) }
    }

    private fun ensureStarted() {
        if (started.get() && serverPort > 0) return
        synchronized(this) {
            if (started.get() && serverPort > 0) return
            val ss = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
            serverSocket = ss
            serverPort = ss.localPort
            started.set(true)
            val acceptThread = Thread(
                {
                    while (!ss.isClosed) {
                        val client = try {
                            ss.accept()
                        } catch (_: Exception) {
                            break
                        }
                        pool.execute { handleClient(client) }
                    }
                },
                "PearTubeStreamProxy",
            )
            acceptThread.isDaemon = true
            acceptThread.start()
        }
    }

    private fun handleClient(socket: Socket) {
        try {
            socket.soTimeout = 20_000
            socket.tcpNoDelay = true
            val input = BufferedInputStream(socket.getInputStream())
            val output = BufferedOutputStream(socket.getOutputStream(), 32 * 1024)

            val requestLine = readLine(input) ?: return
            val parts = requestLine.split(' ')
            if (parts.size < 2) return
            val method = parts[0].uppercase(Locale.ROOT)
            val rawPath = parts[1].substringBefore('?')

            var rangeHeader: String? = null
            while (true) {
                val line = readLine(input) ?: break
                if (line.isEmpty()) break
                val colon = line.indexOf(':')
                if (colon > 0) {
                    val key = line.substring(0, colon).trim().lowercase(Locale.ROOT)
                    if (key == "range") {
                        rangeHeader = line.substring(colon + 1).trim()
                    }
                }
            }

            if (method != "GET" && method != "HEAD") {
                writeSimpleStatus(output, 405, "Method Not Allowed")
                return
            }

            val token = rawPath.removePrefix("/s/").trim()
            val target = targets[token]
            if (target == null) {
                writeSimpleStatus(output, 404, "Not Found")
                return
            }
            target.touchedAt = touchSeq.incrementAndGet()

            val localFile = target.localFile
            if (localFile != null) {
                serveLocalFile(localFile, target.contentType, method, rangeHeader, output)
                return
            }

            if (method == "HEAD") {
                var probeStatus = 200
                if (target.contentLength <= 0L) {
                    probeStatus = probeTarget(target)
                }
                val total = target.contentLength
                if (probeStatus !in 200..299 || total <= 0L) {
                    writeUpstreamFailure(output, probeStatus)
                    return
                }
                val contentType = target.contentType
                val sb = StringBuilder()
                sb.append("HTTP/1.1 200 OK\r\n")
                sb.append("Content-Type: $contentType\r\n")
                sb.append("Accept-Ranges: bytes\r\n")
                sb.append("Content-Length: $total\r\n")
                sb.append("Connection: close\r\n\r\n")
                output.write(sb.toString().toByteArray(Charsets.US_ASCII))
                output.flush()
                return
            }

            // A signed YouTube URL can return 403 by the time playback reaches the second MiB.
            // Keep oxideav's open-ended read on one response; a seek still starts at its requested byte.
            if (rangeHeader != null && rangeHeader.endsWith('-') &&
                URL(target.url).host.endsWith(".googlevideo.com", ignoreCase = true)
            ) {
                val start = parseRangeHint(rangeHeader)?.first
                if (start != null && rangeHeader == "bytes=$start-") {
                    serveUpstreamRange(target, start, rangeHeader, output)
                    return
                }
            }

            // Avoid an extra throwaway probe round-trip on the very first ranged GET request:
            // fetch the initial span (capped at 1 MiB) directly and learn total Content-Length from Content-Range.
            // Non-ranged requests (rangeHeader == null) go straight to direct passthrough without a 1 MiB cap.
            if (rangeHeader != null && target.contentLength <= 0L) {
                val hint = parseRangeHint(rangeHeader)
                if (hint != null) {
                    val end = minOf(hint.second ?: Long.MAX_VALUE, hint.first + UPSTREAM_CHUNK_BYTES - 1L)
                    serveUpstreamRange(target, hint.first, "bytes=${hint.first}-$end", output)
                    return
                }
                probeTarget(target)
            }
            val total = target.contentLength
            val contentType = target.contentType

            val requestedRange = parseRangeHeader(rangeHeader, total)
            if (requestedRange != null && total > 0L) {
                val (start, end) = requestedRange
                if (start < 0L || start >= total || end < start) {
                    writeSimpleStatus(output, 416, "Range Not Satisfiable")
                    return
                }
                // Cap each 206 span to 1 MiB (RFC 9110 §15.3.7 partial-span 206): oxideav-http
                // consumes the span and requests the next range on demand, avoiding wasted fetches
                // on seeks and letting us verify upstream HTTP status before writing headers.
                val spanEnd = minOf(end, start + UPSTREAM_CHUNK_BYTES - 1L)
                serveSingleSpan(target, start, spanEnd, total, contentType, output)
            } else {
                // Non-ranged request or unknown total length: direct passthrough.
                streamDirectPassthrough(target, rangeHeader, output)
            }
        } catch (_: Exception) {
            // Client closed socket on seek/stop or upstream interrupted; normal during playback.
        } finally {
            runCatching { socket.close() }
        }
    }

    private fun serveLocalFile(
        file: File,
        contentType: String,
        method: String,
        rangeHeader: String?,
        output: OutputStream,
    ) {
        if (!file.isFile) {
            writeSimpleStatus(output, 404, "Not Found")
            return
        }
        val total = file.length()
        if (total <= 0L) {
            writeSimpleStatus(output, 404, "Not Found")
            return
        }
        if (method == "HEAD") {
            val sb = StringBuilder()
            sb.append("HTTP/1.1 200 OK\r\n")
            sb.append("Content-Type: $contentType\r\n")
            sb.append("Accept-Ranges: bytes\r\n")
            sb.append("Content-Length: $total\r\n")
            sb.append("Connection: close\r\n\r\n")
            output.write(sb.toString().toByteArray(Charsets.US_ASCII))
            output.flush()
            return
        }
        val range = parseRangeHeader(rangeHeader, total)
        val start: Long
        val end: Long
        val statusCode: Int
        val statusText: String
        if (range != null) {
            start = range.first
            end = range.second
            if (start < 0L || start >= total || end < start) {
                writeSimpleStatus(output, 416, "Range Not Satisfiable")
                return
            }
            statusCode = 206
            statusText = "Partial Content"
        } else {
            start = 0L
            end = total - 1L
            statusCode = 200
            statusText = "OK"
        }
        val length = end - start + 1L
        val sb = StringBuilder()
        sb.append("HTTP/1.1 $statusCode $statusText\r\n")
        sb.append("Content-Type: $contentType\r\n")
        sb.append("Accept-Ranges: bytes\r\n")
        if (statusCode == 206) {
            sb.append("Content-Range: bytes $start-$end/$total\r\n")
        }
        sb.append("Content-Length: $length\r\n")
        sb.append("Connection: close\r\n\r\n")
        output.write(sb.toString().toByteArray(Charsets.US_ASCII))
        output.flush()

        val buf = ByteArray(64 * 1024)
        var remaining = length
        RandomAccessFile(file, "r").use { raf ->
            raf.seek(start)
            while (remaining > 0L) {
                val toRead = minOf(buf.size.toLong(), remaining).toInt()
                val n = raf.read(buf, 0, toRead)
                if (n < 0) break
                output.write(buf, 0, n)
                remaining -= n.toLong()
            }
        }
        output.flush()
    }

    private fun serveUpstreamRange(
        target: Target,
        start: Long,
        range: String,
        output: OutputStream,
    ) {
        var conn: HttpURLConnection? = null
        try {
            val up = openUpstream(target, range)
            conn = up.conn
            val code = conn.responseCode
            if (code != 206 && code != 200) {
                writeUpstreamFailure(output, code)
                return
            }
            if (code == 200 && start > 0L) {
                writeSimpleStatus(output, 502, "Bad Gateway")
                return
            }
            val ct = conn.contentType?.substringBefore(';')?.trim().orEmpty().ifBlank { target.contentType }
            val cr = conn.getHeaderField("Content-Range").orEmpty()
            val cl = conn.contentLengthLong
            val total = if (code == 206) AudioStreamCache.parseTotalFromContentRange(cr) else cl
            publish(target, up.origin) {
                target.contentType = ct
                if (total != null && total > 0L) target.contentLength = total
            }
            val statusText = if (code == 206) "Partial Content" else "OK"
            val sb = StringBuilder()
            sb.append("HTTP/1.1 $code $statusText\r\n")
            sb.append("Content-Type: $ct\r\n")
            if (code == 206) {
                sb.append("Accept-Ranges: bytes\r\n")
                if (cr.isNotBlank()) sb.append("Content-Range: $cr\r\n")
            }
            if (cl > 0L) sb.append("Content-Length: $cl\r\n")
            sb.append("Connection: close\r\n\r\n")
            output.write(sb.toString().toByteArray(Charsets.US_ASCII))
            output.flush()
            val buf = ByteArray(32 * 1024)
            var flushedFirst = false
            conn.inputStream.use { inp ->
                while (true) {
                    val n = inp.read(buf)
                    if (n < 0) break
                    output.write(buf, 0, n)
                    if (!flushedFirst) {
                        output.flush()
                        flushedFirst = true
                    }
                }
            }
            output.flush()
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    private fun parseRangeHint(raw: String?): Pair<Long, Long?>? {
        if (raw.isNullOrBlank()) return null
        val spec = raw.trim().removePrefix("bytes=").substringBefore(',').trim()
        val dash = spec.indexOf('-')
        if (dash <= 0) return null
        val start = spec.substring(0, dash).trim().toLongOrNull()?.takeIf { it >= 0L } ?: return null
        val right = spec.substring(dash + 1).trim()
        val end = if (right.isEmpty()) null else (right.toLongOrNull()?.takeIf { it >= start } ?: return null)
        return start to end
    }

    private fun probeTarget(target: Target): Int {
        var conn: HttpURLConnection? = null
        var lastStatus = 502
        try {
            val up = openUpstream(target, "bytes=0-1023")
            conn = up.conn
            val code = conn.responseCode
            lastStatus = code
            val ct = conn.contentType?.substringBefore(';')?.trim()
            val total = when (code) {
                206 -> AudioStreamCache.parseTotalFromContentRange(conn.getHeaderField("Content-Range").orEmpty())
                200 -> conn.contentLengthLong
                else -> null
            }
            publish(target, up.origin) {
                if (!ct.isNullOrBlank()) target.contentType = ct
                if (total != null && total > 0L) target.contentLength = total
            }
            runCatching { conn.inputStream.close() }
        } catch (_: Exception) {
            return 502
        } finally {
            runCatching { conn?.disconnect() }
        }
        if (target.contentLength > 0L && lastStatus in 200..299) {
            return 200
        }
        // Fallback: if Range GET returned 200 without Content-Length or 416, probe with upstream HEAD.
        if (lastStatus == 200 || lastStatus == 416) {
            var headConn: HttpURLConnection? = null
            try {
                val up = openUpstream(target, range = null, initialMethod = "HEAD")
                headConn = up.conn
                val headCode = headConn.responseCode
                lastStatus = headCode
                if (headCode in 200..299) {
                    val ct = headConn.contentType?.substringBefore(';')?.trim()
                    val cl = headConn.contentLengthLong
                    publish(target, up.origin) {
                        if (!ct.isNullOrBlank()) target.contentType = ct
                        if (cl > 0L) target.contentLength = cl
                    }
                    if (cl > 0L) return 200
                }
            } catch (_: Exception) {
                return 502
            } finally {
                runCatching { headConn?.disconnect() }
            }
        }
        return lastStatus
    }

    private fun serveSingleSpan(
        target: Target,
        start: Long,
        spanEnd: Long,
        total: Long,
        contentType: String,
        output: OutputStream,
    ) {
        var conn: HttpURLConnection? = null
        try {
            conn = openUpstream(target, "bytes=$start-$spanEnd").conn
            val code = conn.responseCode
            if (code == 200) {
                if (start > 0L) {
                    writeSimpleStatus(output, 502, "Bad Gateway")
                    return
                }
                val ct = conn.contentType?.substringBefore(';')?.trim().orEmpty().ifBlank { contentType }
                val cl = conn.contentLengthLong
                val sb = StringBuilder()
                sb.append("HTTP/1.1 200 OK\r\n")
                sb.append("Content-Type: $ct\r\n")
                if (cl > 0L) sb.append("Content-Length: $cl\r\n")
                sb.append("Connection: close\r\n\r\n")
                output.write(sb.toString().toByteArray(Charsets.US_ASCII))
                output.flush()
                val buf = ByteArray(32 * 1024)
                conn.inputStream.use { inp ->
                    while (true) {
                        val n = inp.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                    }
                }
                output.flush()
                return
            }
            if (code != 206) {
                writeUpstreamFailure(output, code)
                return
            }
            val expected = spanEnd - start + 1L
            val sb = StringBuilder()
            sb.append("HTTP/1.1 206 Partial Content\r\n")
            sb.append("Content-Type: $contentType\r\n")
            sb.append("Accept-Ranges: bytes\r\n")
            sb.append("Content-Range: bytes $start-$spanEnd/$total\r\n")
            sb.append("Content-Length: $expected\r\n")
            sb.append("Connection: close\r\n\r\n")
            output.write(sb.toString().toByteArray(Charsets.US_ASCII))
            output.flush()
            val buf = ByteArray(32 * 1024)
            var remaining = expected
            var flushedFirst = false
            conn.inputStream.use { inp ->
                while (remaining > 0L) {
                    val toRead = minOf(buf.size.toLong(), remaining).toInt()
                    val n = inp.read(buf, 0, toRead)
                    if (n < 0) break
                    output.write(buf, 0, n)
                    remaining -= n.toLong()
                    if (!flushedFirst) {
                        output.flush()
                        flushedFirst = true
                    }
                }
            }
            output.flush()
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    private fun streamDirectPassthrough(
        target: Target,
        rangeHeader: String?,
        output: OutputStream,
    ) {
        var conn: HttpURLConnection? = null
        try {
            val up = openUpstream(target, rangeHeader)
            conn = up.conn
            val code = conn.responseCode
            if (code !in 200..299) {
                writeSimpleStatus(output, 502, "Bad Gateway")
                return
            }
            val ct = conn.contentType?.substringBefore(';')?.trim().orEmpty().ifBlank { target.contentType }
            val cl = conn.contentLengthLong
            publish(target, up.origin) {
                target.contentType = ct
                if (code == 200 && cl > 0L && target.contentLength <= 0L) target.contentLength = cl
            }
            val cr = conn.getHeaderField("Content-Range")
            val statusText = if (code == 206) "Partial Content" else "OK"
            val sb = StringBuilder()
            sb.append("HTTP/1.1 $code $statusText\r\n")
            sb.append("Content-Type: $ct\r\n")
            sb.append("Accept-Ranges: bytes\r\n")
            if (!cr.isNullOrBlank()) sb.append("Content-Range: $cr\r\n")
            if (cl > 0L) sb.append("Content-Length: $cl\r\n")
            sb.append("Connection: close\r\n\r\n")
            output.write(sb.toString().toByteArray(Charsets.US_ASCII))
            output.flush()
            val buf = ByteArray(32 * 1024)
            var flushedFirst = false
            conn.inputStream.use { inp ->
                while (true) {
                    val n = inp.read(buf)
                    if (n < 0) break
                    output.write(buf, 0, n)
                    if (!flushedFirst) {
                        output.flush()
                        flushedFirst = true
                    }
                }
            }
            output.flush()
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    /**
     * Signed googlevideo URLs can be refused (403/410) long before they expire. Re-resolve the
     * same format once and retry; a second refusal reaches the player with its status.
     */
    private fun openUpstream(target: Target, range: String?, initialMethod: String = "GET"): Upstream {
        val used = target.url
        val conn = openUpstreamOnce(target, used, range, initialMethod)
        val code = conn.responseCode
        if ((code != 403 && code != 410) || !URL(used).host.endsWith(".googlevideo.com", ignoreCase = true)) {
            return Upstream(conn, used)
        }
        if (!refreshTarget(target, used)) return Upstream(conn, used)
        runCatching { conn.disconnect() }
        val fresh = target.url
        return Upstream(openUpstreamOnce(target, fresh, range, initialMethod), fresh)
    }

    /** An upstream response and the target URL it was requested from. */
    private class Upstream(val conn: HttpURLConnection, val origin: String)

    /**
     * Runs [write] only while [origin] is still the target's URL, so a request that started
     * before a re-resolve cannot put the old URL's redirect or metadata back.
     */
    private inline fun publish(target: Target, origin: String, write: () -> Unit) = synchronized(target) {
        if (target.url == origin) write()
    }

    /**
     * True when [target] now has a URL other than [refused]. Each refused URL is re-resolved once:
     * every request refused on it, concurrent or later, reuses that outcome, success or failure.
     */
    private fun refreshTarget(target: Target, refused: String): Boolean = synchronized(target) {
        target.refreshes.getOrPut(refused) {
            val fresh = runCatching {
                runBlocking { ExternalDiscoveryApi.refreshYouTubeAudioUrl(refused) }
            }.getOrNull()
            // The listed length may be missing, so the fresh URL's own 206 decides. Another
            // length means other bytes; offsets the player already holds would be wrong.
            val total = fresh?.let { rangeTotal(target, it) }
            if (fresh == null || total == null || (target.contentLength > 0L && total != target.contentLength)) {
                false
            } else {
                target.url = fresh
                target.redirect = null
                target.contentLength = total
                true
            }
        }
    }

    /** Total length from [url]'s own 206 `Content-Range`; null when it serves none. */
    private fun rangeTotal(target: Target, url: String): Long? {
        val conn = runCatching { openUpstreamOnce(target, url, "bytes=0-0", "GET") }.getOrNull() ?: return null
        return try {
            if (conn.responseCode != 206) {
                null
            } else {
                AudioStreamCache.parseTotalFromContentRange(conn.getHeaderField("Content-Range").orEmpty())
                    ?.takeIf { it > 0L }
            }
        } catch (_: Exception) {
            null
        } finally {
            runCatching { conn.inputStream.close() }
            runCatching { conn.disconnect() }
        }
    }

    private fun openUpstreamOnce(target: Target, origin: String, range: String?, initialMethod: String): HttpURLConnection {
        var currentUrl = target.redirect?.takeIf { it.first == origin }?.second ?: origin
        var method = initialMethod
        var redirects = 0
        while (true) {
            val conn = FreshSessionNetwork.openFreshSessionConnection(URL(currentUrl)).apply {
                requestMethod = method
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = false
                setRequestProperty("Accept-Encoding", "identity")
                // A blank registered user agent must not fall back to the runtime default (Dalvik).
                setRequestProperty("User-Agent", target.userAgent.ifBlank { ExternalDiscoveryApi.USER_AGENT })
                if (!range.isNullOrBlank()) {
                    setRequestProperty("Range", range)
                }
            }
            val code = try {
                conn.responseCode
            } catch (e: Exception) {
                runCatching { conn.disconnect() }
                throw e
            }
            val isRedirect = code == HttpURLConnection.HTTP_MOVED_PERM ||
                code == HttpURLConnection.HTTP_MOVED_TEMP ||
                code == HttpURLConnection.HTTP_SEE_OTHER ||
                code == 307 ||
                code == 308
            if (!isRedirect || redirects >= MAX_REDIRECTS) {
                if (code in 200..299 && currentUrl != origin) {
                    val reached = currentUrl
                    publish(target, origin) { target.redirect = origin to reached }
                }
                return conn
            }
            val location = conn.getHeaderField("Location")?.trim()
            if (location.isNullOrBlank()) {
                return conn
            }
            val parsedNext = try {
                URL(URL(currentUrl), location)
            } catch (_: Exception) {
                return conn
            }
            val scheme = parsedNext.protocol.lowercase(Locale.ROOT)
            if (scheme != "http" && scheme != "https") {
                return conn
            }
            val nextUrl = parsedNext.toString()
            runCatching { conn.inputStream.close() }
            runCatching { conn.disconnect() }
            currentUrl = nextUrl
            if (code == HttpURLConnection.HTTP_SEE_OTHER) {
                method = "GET"
            }
            redirects++
        }
    }

    internal fun parseRangeHeader(raw: String?, total: Long): Pair<Long, Long>? {
        if (raw.isNullOrBlank() || total <= 0L) return null
        val spec = raw.trim().removePrefix("bytes=").substringBefore(',').trim()
        val dash = spec.indexOf('-')
        if (dash < 0) return null
        val left = spec.substring(0, dash).trim()
        val right = spec.substring(dash + 1).trim()
        return if (left.isEmpty()) {
            val suffix = right.toLongOrNull() ?: return null
            if (suffix <= 0L) return null
            val start = (total - suffix).coerceAtLeast(0L)
            start to (total - 1L)
        } else {
            val start = left.toLongOrNull() ?: return null
            val end = if (right.isEmpty()) {
                total - 1L
            } else {
                (right.toLongOrNull() ?: return null).coerceAtMost(total - 1L)
            }
            start to end
        }
    }

    private fun writeUpstreamFailure(output: OutputStream, upstreamCode: Int) {
        val status = if (upstreamCode in 400..599) upstreamCode else 502
        val text = when (status) {
            403 -> "Forbidden"
            404 -> "Not Found"
            410 -> "Gone"
            416 -> "Range Not Satisfiable"
            429 -> "Too Many Requests"
            502 -> "Bad Gateway"
            503 -> "Service Unavailable"
            else -> "Upstream Error"
        }
        writeSimpleStatus(output, status, text)
    }

    private fun writeSimpleStatus(output: OutputStream, code: Int, text: String) {
        output.write("HTTP/1.1 $code $text\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(Charsets.US_ASCII))
        output.flush()
    }

    private fun readLine(input: InputStream): String? {
        val sb = StringBuilder(64)
        var prev = -1
        while (true) {
            val b = input.read()
            if (b == -1) return if (sb.isEmpty()) null else sb.toString()
            if (b == '\n'.code) {
                if (prev == '\r'.code && sb.isNotEmpty()) {
                    sb.setLength(sb.length - 1)
                }
                return sb.toString()
            }
            sb.append(b.toChar())
            prev = b
            if (sb.length > 8192) return sb.toString()
        }
    }
}
