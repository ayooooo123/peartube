package com.peartube.app

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

class AudioStreamCache(
    private val cacheDir: File,
    private val maxBytes: Long = DEFAULT_MAX_BYTES,
    private val maxTrackBytes: Long = DEFAULT_MAX_TRACK_BYTES,
) {
    private val inFlight = ConcurrentHashMap<String, CompletableDeferred<File?>>()
    private val pinnedKeys = ConcurrentHashMap.newKeySet<String>()
    private val pruneLock = Any()

    fun pin(cacheKey: String) {
        if (cacheKey.isNotBlank()) pinnedKeys.add(cacheKey)
    }

    fun unpin(cacheKey: String) {
        if (cacheKey.isNotBlank()) pinnedKeys.remove(cacheKey)
    }

    fun getCachedFile(cacheKey: String): File? {
        if (cacheKey.isBlank()) return null
        val file = fileFor(cacheKey)
        if (!file.isFile || file.length() <= 0L) return null
        if (!file.setLastModified(System.currentTimeMillis())) {
            // Read-only / virtual FS may ignore mtime updates; cached file is still valid.
        }
        return file
    }

    fun isCached(cacheKey: String): Boolean {
        if (cacheKey.isBlank()) return false
        val file = fileFor(cacheKey)
        return file.isFile && file.length() > 0L
    }

    data class CachedSourceMeta(
        val watchUrl: String = "",
        val source: String = "",
        val videoId: String = "",
    )

    fun saveSourceMeta(cacheKey: String, watchUrl: String, source: String = "", videoId: String = "") {
        val cleanUrl = watchUrl.trim()
        val cleanSource = source.trim()
        val cleanVid = videoId.trim()
        if (cacheKey.isBlank() || (cleanUrl.isEmpty() && cleanSource.isEmpty() && cleanVid.isEmpty())) return
        runCatching {
            cacheDir.mkdirs()
            val json = org.json.JSONObject()
                .put("url", cleanUrl)
                .put("source", cleanSource)
                .put("videoId", cleanVid)
                .toString()
            sourceFileFor(cacheKey).writeText(json, Charsets.UTF_8)
        }.onFailure { err ->
            android.util.Log.w("PearTube", "AudioStreamCache: source meta write failed for $cacheKey: ${err.message}")
        }
    }

    fun getSourceMeta(cacheKey: String): CachedSourceMeta? {
        if (cacheKey.isBlank()) return null
        val file = sourceFileFor(cacheKey)
        if (!file.isFile || file.length() <= 0L) return null
        return runCatching {
            val raw = file.readText(Charsets.UTF_8).trim()
            if (raw.startsWith("{")) {
                val obj = org.json.JSONObject(raw)
                CachedSourceMeta(
                    watchUrl = obj.optString("url").trim(),
                    source = obj.optString("source").trim(),
                    videoId = obj.optString("videoId").trim(),
                )
            } else {
                CachedSourceMeta(watchUrl = raw)
            }
        }.getOrNull()?.takeIf { it.watchUrl.isNotEmpty() || it.source.isNotEmpty() || it.videoId.isNotEmpty() }
    }

    fun totalCachedBytes(): Long {
        if (!cacheDir.isDirectory) return 0L
        return cacheDir.listFiles()
            ?.filter { it.isFile && it.name.endsWith(AUDIO_EXT) }
            ?.sumOf { it.length() }
            ?: 0L
    }

    suspend fun prefetch(cacheKey: String, url: String, userAgent: String = ""): File? =
        prefetchOnce(cacheKey, url) { downloadToCache(cacheKey, url, userAgent) }

    suspend fun prefetchParallel(cacheKey: String, url: String, userAgent: String = ""): File? =
        prefetchOnce(cacheKey, url) { downloadParallelToCache(cacheKey, url, userAgent) }

    suspend fun prefetchHlsAudio(cacheKey: String, playlistUrl: String, userAgent: String = ""): File? =
        prefetchOnce(cacheKey, playlistUrl) { downloadHlsToCache(cacheKey, playlistUrl, userAgent) }

    private suspend fun prefetchOnce(
        cacheKey: String,
        url: String,
        loader: suspend () -> File?,
    ): File? = withContext(Dispatchers.IO) {
        if (cacheKey.isBlank() || url.isBlank()) return@withContext null
        // Android's network_security_config blocks cleartext HttpURLConnection to non-loopback LAN hosts.
        if (url.startsWith("http://", ignoreCase = true) && !ExternalImageCache.isLoopbackUrl(url)) {
            return@withContext null
        }
        getCachedFile(cacheKey)?.let { return@withContext it }

        val mine = CompletableDeferred<File?>()
        val existing = inFlight.putIfAbsent(cacheKey, mine)
        if (existing != null) {
            return@withContext runCatching { existing.await() }.getOrNull()
        }
        try {
            val result = loader()
            mine.complete(result)
            result
        } catch (ce: CancellationException) {
            mine.complete(null)
            throw ce
        } catch (_: Exception) {
            mine.complete(null)
            null
        } finally {
            inFlight.remove(cacheKey, mine)
        }
    }

    private fun openConnection(url: String, userAgent: String, rangeHeader: String? = null): HttpURLConnection =
        FreshSessionNetwork.openFreshSessionConnection(URL(url)).apply {
            requestMethod = "GET"
            connectTimeout = CONNECT_TIMEOUT_MS
            readTimeout = READ_TIMEOUT_MS
            instanceFollowRedirects = true
            setRequestProperty("Accept-Encoding", "identity")
            if (rangeHeader != null) setRequestProperty("Range", rangeHeader)
            // A blank persisted user agent must not fall back to the runtime default (Dalvik).
            setRequestProperty("User-Agent", userAgent.ifBlank { ExternalDiscoveryApi.USER_AGENT })
        }

    private fun deleteTmp(tmp: File) {
        if (tmp.exists() && !tmp.delete()) {
            tmp.deleteOnExit()
        }
    }

    private fun disconnectQuietly(conn: HttpURLConnection?) {
        if (conn == null) return
        try {
            conn.disconnect()
        } catch (_: RuntimeException) {
            // Some HTTP stack implementations throw if already closed.
        }
    }

    private inline fun writeAtomically(cacheKey: String, write: (FileOutputStream) -> Boolean): File? {
        cacheDir.mkdirs()
        val tmp = tempFileFor(cacheKey)
        val target = fileFor(cacheKey)
        try {
            val ok = FileOutputStream(tmp).use { out ->
                val valid = write(out)
                if (valid) out.flush()
                valid
            }
            if (!ok) {
                deleteTmp(tmp)
                return null
            }
            if (target.exists() && !target.delete()) {
                deleteTmp(tmp)
                return null
            }
            if (!tmp.renameTo(target)) {
                deleteTmp(tmp)
                return null
            }
            pruneIfNeeded(keepKey = cacheKey)
            return target
        } catch (ce: CancellationException) {
            deleteTmp(tmp)
            throw ce
        } catch (_: Exception) {
            deleteTmp(tmp)
            return null
        }
    }

    private suspend fun downloadParallelToCache(cacheKey: String, url: String, userAgent: String): File? {
        val ua = userAgent.ifBlank { ExternalDiscoveryApi.USER_AGENT }
        var conn: HttpURLConnection? = null
        val firstBytes: ByteArray
        val totalExpected: Long
        val resolvedUrl: String
        val alreadyComplete: Boolean
        try {
            conn = openConnection(url, ua, "bytes=0-${PARALLEL_PROBE_BYTES - 1L}")
            val code = conn.responseCode
            if (code != 206 && code != 200) return null
            resolvedUrl = conn.url?.toString()?.takeIf { it.isNotBlank() } ?: url
            if (code == 206) {
                totalExpected = parseTotalFromContentRange(conn.getHeaderField("Content-Range")) ?: return null
                if (totalExpected <= 0L || totalExpected > maxTrackBytes) return null
                val out = ByteArrayOutputStream(PARALLEL_PROBE_BYTES.toInt())
                val buf = ByteArray(16 * 1024)
                conn.inputStream.use { inp ->
                    while (true) {
                        val n = inp.read(buf)
                        if (n < 0) break
                        if (out.size().toLong() + n > maxTrackBytes) return null
                        out.write(buf, 0, n)
                    }
                }
                firstBytes = out.toByteArray()
                alreadyComplete = firstBytes.size.toLong() >= totalExpected
            } else {
                val cl = conn.contentLengthLong
                if (cl > maxTrackBytes) return null
                val activeConn = conn
                return writeAtomically(cacheKey) { out ->
                    var written = 0L
                    val buf = ByteArray(32 * 1024)
                    activeConn.inputStream.use { inp ->
                        while (true) {
                            val n = inp.read(buf)
                            if (n < 0) break
                            written += n.toLong()
                            if (written > maxTrackBytes) return@writeAtomically false
                            out.write(buf, 0, n)
                        }
                    }
                    written > 0L && (cl <= 0L || written == cl)
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            return null
        } finally {
            disconnectQuietly(conn)
        }

        val parts: List<ByteArray?> = if (alreadyComplete) {
            emptyList()
        } else {
            val remStart = firstBytes.size.toLong()
            val remBytes = totalExpected - remStart
            val workerCount = when {
                remBytes <= 256 * 1024L -> 1
                remBytes <= 1024 * 1024L -> 2
                else -> PARALLEL_RANGE_WORKERS
            }
            val sliceSize = (remBytes + workerCount - 1L) / workerCount
            val ranges = ArrayList<Pair<Long, Long>>(workerCount)
            var cursor = remStart
            while (cursor < totalExpected) {
                val end = minOf(totalExpected - 1L, cursor + sliceSize - 1L)
                ranges.add(cursor to end)
                cursor = end + 1L
            }
            coroutineScope {
                ranges.map { (start, end) -> async(Dispatchers.IO) { fetchRangeExact(resolvedUrl, ua, start, end) } }.awaitAll()
            }
        }
        if (parts.any { it == null }) return null

        return writeAtomically(cacheKey) { out ->
            out.write(firstBytes)
            var written = firstBytes.size.toLong()
            for (part in parts) {
                val bytes = part ?: return@writeAtomically false
                out.write(bytes)
                written += bytes.size.toLong()
            }
            written == totalExpected
        }
    }

    private fun fetchRangeExact(url: String, userAgent: String, start: Long, end: Long): ByteArray? {
        val expected = (end - start + 1L).toInt()
        if (expected <= 0) return null
        var conn: HttpURLConnection? = null
        return try {
            conn = openConnection(url, userAgent, "bytes=$start-$end")
            if (conn.responseCode != 206) return null
            val out = ByteArrayOutputStream(expected)
            val buf = ByteArray(32 * 1024)
            conn.inputStream.use { inp ->
                while (true) {
                    val n = inp.read(buf)
                    if (n < 0) break
                    if (out.size() + n > expected) return null
                    out.write(buf, 0, n)
                }
            }
            if (out.size() == expected) out.toByteArray() else null
        } catch (_: Exception) {
            null
        } finally {
            disconnectQuietly(conn)
        }
    }

    private suspend fun downloadHlsToCache(cacheKey: String, playlistUrl: String, userAgent: String): File? {
        val ua = userAgent.ifBlank { ExternalDiscoveryApi.USER_AGENT }
        val m3u8Text = fetchSmallBytes(playlistUrl, ua, maxBytes = 512 * 1024)?.toString(Charsets.UTF_8) ?: return null
        val segmentUrls = parseHlsVodAudioPlaylist(m3u8Text, playlistUrl)
        if (segmentUrls.isEmpty() || segmentUrls.size > MAX_HLS_SEGMENTS) return null

        val sem = Semaphore(HLS_CONCURRENCY)
        val parts = coroutineScope {
            segmentUrls.map { segUrl ->
                async(Dispatchers.IO) { sem.withPermit { fetchSmallBytes(segUrl, ua, maxBytes = MAX_HLS_SEGMENT_BYTES) } }
            }.awaitAll()
        }
        if (parts.any { it == null || it.isEmpty() }) return null

        return writeAtomically(cacheKey) { out ->
            var written = 0L
            for (seg in parts) {
                val bytes = seg ?: return@writeAtomically false
                written += bytes.size.toLong()
                if (written > maxTrackBytes) return@writeAtomically false
                out.write(bytes)
            }
            written > 0L
        }
    }

    private fun fetchSmallBytes(url: String, userAgent: String, maxBytes: Int): ByteArray? {
        var conn: HttpURLConnection? = null
        return try {
            conn = openConnection(url, userAgent)
            if (conn.responseCode !in 200..299) return null
            val out = ByteArrayOutputStream(16 * 1024)
            val buf = ByteArray(16 * 1024)
            conn.inputStream.use { inp ->
                while (true) {
                    val n = inp.read(buf)
                    if (n < 0) break
                    if (out.size() + n > maxBytes) return null
                    out.write(buf, 0, n)
                }
            }
            out.toByteArray()
        } catch (_: Exception) {
            null
        } finally {
            disconnectQuietly(conn)
        }
    }

    fun putBytes(cacheKey: String, bytes: ByteArray): File? {
        if (cacheKey.isBlank() || bytes.isEmpty() || bytes.size.toLong() > maxTrackBytes) return null
        return writeAtomically(cacheKey) { out ->
            out.write(bytes)
            true
        }
    }

    fun clearUnpinned(keepKey: String? = null): Long {
        synchronized(pruneLock) {
            if (!cacheDir.isDirectory) return 0L
            val files = cacheDir.listFiles() ?: return 0L
            val keepSanitized = keepKey?.takeIf { it.isNotBlank() }?.let(::sanitizeKey)
            val pinnedSanitized = pinnedKeys.map(::sanitizeKey).toHashSet()
            var freed = 0L
            for (file in files) {
                if (!file.isFile) continue
                val base = when {
                    file.name.endsWith(AUDIO_EXT) -> file.name.removeSuffix(AUDIO_EXT)
                    file.name.endsWith(SRC_EXT) -> file.name.removeSuffix(SRC_EXT)
                    file.name.endsWith(TMP_EXT) -> file.name.removeSuffix(TMP_EXT)
                    else -> continue
                }
                if (base == keepSanitized || base in pinnedSanitized) continue
                val len = file.length()
                if (file.delete()) freed += len
            }
            return freed
        }
    }

    internal fun pruneIfNeeded(keepKey: String? = null) {
        synchronized(pruneLock) {
            if (!cacheDir.isDirectory) return
            val files = cacheDir.listFiles()?.filter { it.isFile && it.name.endsWith(AUDIO_EXT) } ?: return
            var total = files.sumOf { it.length() }
            if (total <= maxBytes) return

            val keepName = keepKey?.let { "${sanitizeKey(it)}$AUDIO_EXT" }
            val pinnedNames = pinnedKeys.map { "${sanitizeKey(it)}$AUDIO_EXT" }.toHashSet()
            val candidates = files.filter { it.name != keepName && it.name !in pinnedNames }.sortedBy { it.lastModified() }
            for (file in candidates) {
                if (total <= maxBytes) break
                val len = file.length()
                if (file.delete()) {
                    // Sidecar may not exist; File.delete() returns false without throwing.
                    File(cacheDir, file.name.removeSuffix(AUDIO_EXT) + SRC_EXT).delete()
                    total -= len
                }
            }
        }
    }

    private fun downloadToCache(cacheKey: String, url: String, userAgent: String): File? {
        var written = 0L
        var totalExpected = -1L
        return writeAtomically(cacheKey) { out ->
            val buf = ByteArray(32 * 1024)
            while (true) {
                val rangeEnd = if (totalExpected > 0L) minOf(totalExpected - 1L, written + CHUNK_BYTES - 1L) else written + CHUNK_BYTES - 1L
                var conn: HttpURLConnection? = null
                try {
                    conn = openConnection(url, userAgent, "bytes=$written-$rangeEnd")
                    val code = conn.responseCode
                    if (code != 206 && code != 200) return@writeAtomically false

                    if (code == 206) {
                        parseTotalFromContentRange(conn.getHeaderField("Content-Range"))?.let { totalExpected = it }
                    } else {
                        val cl = conn.contentLengthLong
                        if (cl > 0L) totalExpected = cl
                    }
                    if (totalExpected > maxTrackBytes) return@writeAtomically false

                    var chunkBytes = 0L
                    conn.inputStream.use { inp ->
                        while (true) {
                            val n = inp.read(buf)
                            if (n < 0) break
                            out.write(buf, 0, n)
                            written += n.toLong()
                            chunkBytes += n.toLong()
                            if (written > maxTrackBytes) return@writeAtomically false
                        }
                    }

                    if (code == 200) {
                        if (totalExpected > 0L && written < totalExpected) return@writeAtomically false
                        break
                    }
                    if (chunkBytes == 0L) return@writeAtomically false
                    if (totalExpected > 0L && written >= totalExpected) break
                    if (totalExpected <= 0L && chunkBytes < CHUNK_BYTES) break
                } finally {
                    disconnectQuietly(conn)
                }
            }
            written > 0L && (totalExpected <= 0L || written == totalExpected)
        }
    }

    private fun fileFor(cacheKey: String): File = File(cacheDir, "${sanitizeKey(cacheKey)}$AUDIO_EXT")

    private fun tempFileFor(cacheKey: String): File = File(cacheDir, "${sanitizeKey(cacheKey)}$TMP_EXT")

    private fun sourceFileFor(cacheKey: String): File = File(cacheDir, "${sanitizeKey(cacheKey)}$SRC_EXT")

    companion object {
        const val DEFAULT_MAX_BYTES: Long = 128L * 1024L * 1024L
        const val DEFAULT_MAX_TRACK_BYTES: Long = 48L * 1024L * 1024L
        private const val CHUNK_BYTES: Long = 1024L * 1024L
        private const val CONNECT_TIMEOUT_MS = 8_000
        private const val READ_TIMEOUT_MS = 15_000
        private const val HLS_CONCURRENCY = 4
        private const val PARALLEL_RANGE_WORKERS = 4
        private const val PARALLEL_PROBE_BYTES = 64L * 1024L
        private const val MAX_HLS_SEGMENTS = 120
        private const val MAX_HLS_SEGMENT_BYTES = 2 * 1024 * 1024
        private const val AUDIO_EXT = ".audio"
        private const val TMP_EXT = ".tmp"
        private const val SRC_EXT = ".src"
        private val HLS_MAP_URI_RE = Regex("""URI="([^"]+)"""")

        internal fun parseHlsVodAudioPlaylist(playlistText: String, baseUrl: String): List<String> {
            val base = runCatching { URL(baseUrl) }.getOrNull() ?: return emptyList()
            val out = ArrayList<String>(32)
            for (rawLine in playlistText.lineSequence()) {
                val line = rawLine.trim()
                if (line.isEmpty()) continue
                if (line.startsWith("#EXT-X-KEY", ignoreCase = true) && !line.contains("METHOD=NONE", ignoreCase = true)) {
                    // Encrypted HLS streams cannot be concatenated directly.
                    return emptyList()
                }
                if (line.startsWith("#EXT-X-MAP", ignoreCase = true)) {
                    val uri = HLS_MAP_URI_RE.find(line)?.groupValues?.getOrNull(1)?.trim().orEmpty()
                    if (uri.isNotEmpty()) runCatching { URL(base, uri).toString() }.getOrNull()?.let { out.add(it) }
                    continue
                }
                if (line.startsWith("#")) continue
                runCatching { URL(base, line).toString() }.getOrNull()?.let { out.add(it) }
            }
            return out
        }

        fun cacheKeyFor(track: TrackItem): String {
            val vid = track.externalVideoId.trim()
            if (vid.isNotEmpty()) return "yt_$vid"
            val url = track.entry.streamUrl.trim()
            if (url.startsWith("http://", ignoreCase = true) || url.startsWith("https://", ignoreCase = true)) {
                return "url_${sha256Short(url)}"
            }
            val sig = "${track.artist.trim().lowercase(Locale.ROOT)}|${track.title.trim().lowercase(Locale.ROOT)}"
            return if (sig != "|") "sig_${sha256Short(sig)}" else "key_${sha256Short(track.key)}"
        }

        internal fun parseTotalFromContentRange(header: String?): Long? {
            if (header.isNullOrBlank()) return null
            val slash = header.lastIndexOf('/')
            if (slash < 0 || slash + 1 >= header.length) return null
            return header.substring(slash + 1).trim().toLongOrNull()?.takeIf { it > 0L }
        }

        private fun sanitizeKey(raw: String): String =
            raw.replace(Regex("[^A-Za-z0-9_\\-]"), "_").take(64).ifEmpty { "track" }

        private fun sha256Short(text: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(text.toByteArray(Charsets.UTF_8))
            return buildString(24) {
                for (i in 0 until 12) append(String.format(Locale.ROOT, "%02x", digest[i].toInt() and 0xFF))
            }
        }
    }
}
