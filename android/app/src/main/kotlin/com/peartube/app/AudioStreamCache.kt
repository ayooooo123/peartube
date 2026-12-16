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

/**
 * Bounded on-disk LRU cache for prefetched streaming audio tracks (next 2–3 songs in the queue).
 * Pure JVM (no Android framework dependencies) so it is directly unit-testable.
 *
 * Files are written atomically (`<key>.tmp` -> `<key>.audio`) only when the complete track matches
 * the upstream length, preventing truncated audio from ever entering the cache.
 */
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

    fun evictIfUnverified(cacheKey: String) {
        if (cacheKey.isBlank()) return
        val file = fileFor(cacheKey)
        if (!file.isFile) return
        val meta = getSourceMeta(cacheKey)
        val verified = meta != null &&
            !isDisabledThirdPartySource(meta.source, meta.watchUrl) &&
            isVerifiedAllowedSource(meta.source, meta.watchUrl)
        if (!verified) {
            runCatching { file.delete() }
            runCatching { sourceFileFor(cacheKey).delete() }
        }
    }

    fun getCachedFile(cacheKey: String, requireVerifiedSource: Boolean = false): File? {
        if (cacheKey.isBlank()) return null
        val file = fileFor(cacheKey)
        if (!file.isFile || file.length() <= 0L) return null
        val meta = getSourceMeta(cacheKey)
        val invalidOrigin = if (meta == null) {
            requireVerifiedSource
        } else {
            isDisabledThirdPartySource(meta.source, meta.watchUrl) ||
                (requireVerifiedSource && !isVerifiedAllowedSource(meta.source, meta.watchUrl))
        }
        if (invalidOrigin) {
            runCatching { file.delete() }
            runCatching { sourceFileFor(cacheKey).delete() }
            return null
        }
        runCatching { file.setLastModified(System.currentTimeMillis()) }
        return file
    }

    fun isCached(cacheKey: String, requireVerifiedSource: Boolean = false): Boolean {
        if (cacheKey.isBlank()) return false
        val file = fileFor(cacheKey)
        if (!file.isFile || file.length() <= 0L) return false
        val meta = getSourceMeta(cacheKey)
        val invalidOrigin = if (meta == null) {
            requireVerifiedSource
        } else {
            isDisabledThirdPartySource(meta.source, meta.watchUrl) ||
                (requireVerifiedSource && !isVerifiedAllowedSource(meta.source, meta.watchUrl))
        }
        if (invalidOrigin) {
            runCatching { file.delete() }
            runCatching { sourceFileFor(cacheKey).delete() }
            return false
        }
        return true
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

    /**
     * Downloads and caches the full audio track at [url] under [cacheKey] if not already cached.
     * Deduplicates concurrent calls for the same [cacheKey].
     */
    suspend fun prefetch(
        cacheKey: String,
        url: String,
        userAgent: String = "",
        requireVerifiedSource: Boolean = false,
    ): File? = withContext(Dispatchers.IO) {
        if (cacheKey.isBlank() || url.isBlank()) return@withContext null
        // Android's network_security_config blocks cleartext HttpURLConnection to non-loopback LAN hosts
        // (NativePlayer streams LAN Home Relay proxy URLs directly via Rust HTTP).
        if (url.startsWith("http://", ignoreCase = true) && !ExternalImageCache.isLoopbackUrl(url)) {
            return@withContext null
        }
        getCachedFile(cacheKey, requireVerifiedSource = requireVerifiedSource)?.let { return@withContext it }

        val mine = CompletableDeferred<File?>()
        val existing = inFlight.putIfAbsent(cacheKey, mine)
        if (existing != null) {
            return@withContext runCatching { existing.await() }.getOrNull()
        }

        var result: File? = null
        try {
            result = downloadToCache(cacheKey, url, userAgent)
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

    /**
     * Downloads and caches an audio track using up to 4 parallel byte-range requests so
     * demuxers that scan the full file on open (such as `oxideav-mp3`) open in ~10 ms from
     * local flash instead of walking serial 1 MiB HTTP chunks over the network.
     */
    suspend fun prefetchParallel(
        cacheKey: String,
        url: String,
        userAgent: String = "",
        requireVerifiedSource: Boolean = false,
    ): File? = withContext(Dispatchers.IO) {
        if (cacheKey.isBlank() || url.isBlank()) return@withContext null
        if (url.startsWith("http://", ignoreCase = true) && !ExternalImageCache.isLoopbackUrl(url)) {
            return@withContext null
        }
        getCachedFile(cacheKey, requireVerifiedSource = requireVerifiedSource)?.let { return@withContext it }

        val mine = CompletableDeferred<File?>()
        val existing = inFlight.putIfAbsent(cacheKey, mine)
        if (existing != null) {
            return@withContext runCatching { existing.await() }.getOrNull()
        }

        var result: File? = null
        try {
            result = downloadParallelToCache(cacheKey, url, userAgent)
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

    private suspend fun downloadParallelToCache(
        cacheKey: String,
        url: String,
        userAgent: String,
    ): File? {
        val ua = userAgent.ifBlank { ExternalDiscoveryApi.USER_AGENT }
        var conn: HttpURLConnection? = null
        var firstBytes: ByteArray
        var totalExpected: Long
        var resolvedUrl: String
        var alreadyComplete = false
        try {
            conn = FreshSessionNetwork.openFreshSessionConnection(URL(url)).apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("Range", "bytes=0-${PARALLEL_PROBE_BYTES - 1L}")
                setRequestProperty("User-Agent", ua)
            }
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
                // Server ignored Range and streamed the entire body in one response.
                val cl = conn.contentLengthLong
                if (cl > maxTrackBytes) return null
                cacheDir.mkdirs()
                val tmp = tempFileFor(cacheKey)
                val target = fileFor(cacheKey)
                var written = 0L
                try {
                    FileOutputStream(tmp).use { out ->
                        val buf = ByteArray(32 * 1024)
                        conn.inputStream.use { inp ->
                            while (true) {
                                val n = inp.read(buf)
                                if (n < 0) break
                                written += n.toLong()
                                if (written > maxTrackBytes) return null
                                out.write(buf, 0, n)
                            }
                        }
                        out.flush()
                    }
                    if (written <= 0L || (cl > 0L && written != cl)) {
                        runCatching { tmp.delete() }
                        return null
                    }
                    if (target.exists()) target.delete()
                    if (!tmp.renameTo(target)) {
                        runCatching { tmp.delete() }
                        return null
                    }
                    pruneIfNeeded(keepKey = cacheKey)
                    return target
                } catch (ce: CancellationException) {
                    runCatching { tmp.delete() }
                    throw ce
                } catch (_: Exception) {
                    runCatching { tmp.delete() }
                    return null
                }
            }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            return null
        } finally {
            runCatching { conn?.disconnect() }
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
                ranges.map { (start, end) ->
                    async(Dispatchers.IO) {
                        fetchRangeExact(resolvedUrl, ua, start, end)
                    }
                }.awaitAll()
            }
        }
        if (parts.any { it == null }) return null

        cacheDir.mkdirs()
        val tmp = tempFileFor(cacheKey)
        val target = fileFor(cacheKey)
        var written = 0L
        try {
            FileOutputStream(tmp).use { out ->
                out.write(firstBytes)
                written += firstBytes.size.toLong()
                for (part in parts) {
                    val bytes = part ?: return null
                    out.write(bytes)
                    written += bytes.size.toLong()
                }
                out.flush()
            }
            if (written != totalExpected) {
                runCatching { tmp.delete() }
                return null
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                runCatching { tmp.delete() }
                return null
            }
            pruneIfNeeded(keepKey = cacheKey)
            return target
        } catch (ce: CancellationException) {
            runCatching { tmp.delete() }
            throw ce
        } catch (_: Exception) {
            runCatching { tmp.delete() }
            return null
        }
    }

    private fun fetchRangeExact(
        url: String,
        userAgent: String,
        start: Long,
        end: Long,
    ): ByteArray? {
        val expected = (end - start + 1L).toInt()
        if (expected <= 0) return null
        var conn: HttpURLConnection? = null
        return try {
            conn = FreshSessionNetwork.openFreshSessionConnection(URL(url)).apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("Range", "bytes=$start-$end")
                setRequestProperty("User-Agent", userAgent)
            }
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
            runCatching { conn?.disconnect() }
        }
    }

    /**
     * Downloads and assembles a VOD HLS audio playlist (e.g. SoundCloud `aac_160k` fMP4 or MP3
     * HLS segments) atomically into the on-disk audio cache so [LocalStreamProxy.registerFile]
     * can serve it with exact `Content-Length` and full byte-range seeking.
     */
    suspend fun prefetchHlsAudio(
        cacheKey: String,
        playlistUrl: String,
        userAgent: String = "",
        requireVerifiedSource: Boolean = false,
    ): File? = withContext(Dispatchers.IO) {
        if (cacheKey.isBlank() || playlistUrl.isBlank()) return@withContext null
        if (playlistUrl.startsWith("http://", ignoreCase = true) && !ExternalImageCache.isLoopbackUrl(playlistUrl)) {
            return@withContext null
        }
        getCachedFile(cacheKey, requireVerifiedSource = requireVerifiedSource)?.let { return@withContext it }

        val mine = CompletableDeferred<File?>()
        val existing = inFlight.putIfAbsent(cacheKey, mine)
        if (existing != null) {
            return@withContext runCatching { existing.await() }.getOrNull()
        }

        var result: File? = null
        try {
            result = downloadHlsToCache(cacheKey, playlistUrl, userAgent)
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

    private suspend fun downloadHlsToCache(
        cacheKey: String,
        playlistUrl: String,
        userAgent: String,
    ): File? {
        val ua = userAgent.ifBlank { ExternalDiscoveryApi.USER_AGENT }
        val m3u8Text = fetchSmallBytes(playlistUrl, ua, maxBytes = 512 * 1024)
            ?.toString(Charsets.UTF_8)
            ?: return null
        val (mediaPlaylistText, mediaBaseUrl) = run {
            val childUrl = resolveHlsMasterAudioPlaylistUrl(m3u8Text, playlistUrl)
            if (childUrl != null) {
                if (childUrl.startsWith("http://", ignoreCase = true) &&
                    !ExternalImageCache.isLoopbackUrl(childUrl)
                ) {
                    return null
                }
                val childText = fetchSmallBytes(childUrl, ua, maxBytes = 512 * 1024)
                    ?.toString(Charsets.UTF_8)
                    ?: return null
                childText to childUrl
            } else {
                m3u8Text to playlistUrl
            }
        }
        if (!isCompletedHlsVodPlaylist(mediaPlaylistText)) return null
        val segmentUrls = parseHlsVodAudioPlaylist(mediaPlaylistText, mediaBaseUrl)
        if (segmentUrls.isEmpty() || segmentUrls.size > MAX_HLS_SEGMENTS) return null

        cacheDir.mkdirs()
        val tmp = tempFileFor(cacheKey)
        val target = fileFor(cacheKey)
        var written = 0L
        var committed = false
        try {
            // Stream segments in bounded sliding batches so peak RAM stays <= HLS_CONCURRENCY * MAX_HLS_SEGMENT_BYTES
            // and abort immediately once written bytes exceed maxTrackBytes.
            FileOutputStream(tmp).use { out ->
                for (batchStart in segmentUrls.indices step HLS_CONCURRENCY) {
                    val batchEnd = minOf(batchStart + HLS_CONCURRENCY, segmentUrls.size)
                    val batchBytes = coroutineScope {
                        (batchStart until batchEnd).map { idx ->
                            async(Dispatchers.IO) {
                                fetchSmallBytes(segmentUrls[idx], ua, maxBytes = MAX_HLS_SEGMENT_BYTES)
                            }
                        }.awaitAll()
                    }
                    for (seg in batchBytes) {
                        val bytes = seg ?: return null
                        if (bytes.isEmpty()) return null
                        written += bytes.size.toLong()
                        if (written > maxTrackBytes) {
                            return null
                        }
                        out.write(bytes)
                    }
                }
                out.flush()
            }
            if (written <= 0L) return null
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) return null
            committed = true
            pruneIfNeeded(keepKey = cacheKey)
            return target
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Exception) {
            return null
        } finally {
            if (!committed) {
                runCatching { tmp.delete() }
            }
        }
    }

    private fun fetchSmallBytes(url: String, userAgent: String, maxBytes: Int): ByteArray? {
        var conn: HttpURLConnection? = null
        return try {
            conn = FreshSessionNetwork.openFreshSessionConnection(URL(url)).apply {
                requestMethod = "GET"
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("User-Agent", userAgent)
            }
            val code = conn.responseCode
            if (code !in 200..299) return null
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
            runCatching { conn?.disconnect() }
        }
    }

    /** Stores already-fetched bytes atomically (primarily for tests and direct local ingestion). */
    fun putBytes(cacheKey: String, bytes: ByteArray): File? {
        if (cacheKey.isBlank() || bytes.isEmpty() || bytes.size.toLong() > maxTrackBytes) return null
        cacheDir.mkdirs()
        val tmp = tempFileFor(cacheKey)
        val target = fileFor(cacheKey)
        return try {
            FileOutputStream(tmp).use { out ->
                out.write(bytes)
                out.flush()
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                tmp.delete()
                null
            } else {
                pruneIfNeeded(keepKey = cacheKey)
                target
            }
        } catch (_: Exception) {
            runCatching { tmp.delete() }
            null
        }
    }

    /** Clears all unpinned cached tracks (excluding [keepKey]), returning total bytes freed. */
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
                if (file.delete()) {
                    freed += len
                }
            }
            return freed
        }
    }

    internal fun pruneIfNeeded(keepKey: String? = null) {
        synchronized(pruneLock) {
            if (!cacheDir.isDirectory) return
            val files = cacheDir.listFiles()
                ?.filter { it.isFile && it.name.endsWith(AUDIO_EXT) }
                ?: return
            var total = files.sumOf { it.length() }
            if (total <= maxBytes) return

            val keepName = keepKey?.let { "${sanitizeKey(it)}$AUDIO_EXT" }
            val pinnedNames = pinnedKeys.map { "${sanitizeKey(it)}$AUDIO_EXT" }.toHashSet()
            val candidates = files
                .filter { it.name != keepName && it.name !in pinnedNames }
                .sortedBy { it.lastModified() }

            for (file in candidates) {
                if (total <= maxBytes) break
                val len = file.length()
                if (file.delete()) {
                    // The sidecar may not exist; File.delete() reports that as false and never throws here.
                    File(cacheDir, file.name.removeSuffix(AUDIO_EXT) + SRC_EXT).delete()
                    total -= len
                }
            }
        }
    }

    private fun downloadToCache(cacheKey: String, url: String, userAgent: String): File? {
        cacheDir.mkdirs()
        val tmp = tempFileFor(cacheKey)
        val target = fileFor(cacheKey)
        var written = 0L
        var totalExpected = -1L
        try {
            FileOutputStream(tmp).use { out ->
                val buf = ByteArray(32 * 1024)
                while (true) {
                    val rangeEnd = if (totalExpected > 0L) {
                        minOf(totalExpected - 1L, written + CHUNK_BYTES - 1L)
                    } else {
                        written + CHUNK_BYTES - 1L
                    }
                    var conn: HttpURLConnection? = null
                    try {
                        conn = FreshSessionNetwork.openFreshSessionConnection(URL(url)).apply {
                            requestMethod = "GET"
                            connectTimeout = CONNECT_TIMEOUT_MS
                            readTimeout = READ_TIMEOUT_MS
                            instanceFollowRedirects = true
                            setRequestProperty("Accept-Encoding", "identity")
                            setRequestProperty("Range", "bytes=$written-$rangeEnd")
                            // A blank persisted user agent must not fall back to the runtime default (Dalvik).
                            setRequestProperty("User-Agent", userAgent.ifBlank { ExternalDiscoveryApi.USER_AGENT })
                        }
                        val code = conn.responseCode
                        if (code != 206 && code != 200) return null

                        if (code == 206) {
                            parseTotalFromContentRange(conn.getHeaderField("Content-Range"))?.let { parsed ->
                                totalExpected = parsed
                            }
                        } else {
                            val cl = conn.contentLengthLong
                            if (cl > 0L) totalExpected = cl
                        }

                        if (totalExpected > maxTrackBytes) return null

                        var chunkBytes = 0L
                        conn.inputStream.use { inp ->
                            while (true) {
                                val n = inp.read(buf)
                                if (n < 0) break
                                out.write(buf, 0, n)
                                written += n.toLong()
                                chunkBytes += n.toLong()
                                if (written > maxTrackBytes) return null
                            }
                        }

                        if (code == 200) {
                            // Server ignored Range and streamed the entire body in one response.
                            if (totalExpected > 0L && written < totalExpected) return null
                            break
                        }
                        if (chunkBytes == 0L) return null
                        if (totalExpected > 0L && written >= totalExpected) break
                        if (totalExpected <= 0L && chunkBytes < CHUNK_BYTES) break
                    } finally {
                        runCatching { conn?.disconnect() }
                    }
                }
                out.flush()
            }

            if (written <= 0L) {
                runCatching { tmp.delete() }
                return null
            }
            if (totalExpected > 0L && written != totalExpected) {
                runCatching { tmp.delete() }
                return null
            }
            if (target.exists()) target.delete()
            if (!tmp.renameTo(target)) {
                runCatching { tmp.delete() }
                return null
            }
            pruneIfNeeded(keepKey = cacheKey)
            return target
        } catch (ce: CancellationException) {
            runCatching { tmp.delete() }
            throw ce
        } catch (_: Exception) {
            runCatching { tmp.delete() }
            return null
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
        private val HLS_BANDWIDTH_RE = Regex("""BANDWIDTH=(\d+)""", RegexOption.IGNORE_CASE)
        private val HLS_CODECS_RE = Regex("""(?:^|[:,])\s*CODECS="([^"]+)"""", RegexOption.IGNORE_CASE)

        private fun classifyHlsVariantCodecs(line: String): Int {
            // Return tier: 0 = explicit audio-only, 1 = muxed audio+video, 2 = unspecified codecs,
            // -1 = explicitly video-only (must not be picked for music playback).
            val raw = HLS_CODECS_RE.find(line)?.groupValues?.getOrNull(1)?.trim().orEmpty()
            if (raw.isEmpty()) return 2
            val codecs = raw.split(',').map { it.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }
            if (codecs.isEmpty()) return 2
            val hasAudio = codecs.any { c ->
                c.startsWith("mp4a") ||
                    c.startsWith("opus") ||
                    c.startsWith("ac-3") ||
                    c.startsWith("ec-3") ||
                    c.startsWith("mp3") ||
                    c.startsWith("flac") ||
                    c.startsWith("vorbis") ||
                    c.startsWith("alac") ||
                    c.startsWith("aac")
            }
            val hasVideo = codecs.any { c ->
                c.startsWith("avc1") ||
                    c.startsWith("avc3") ||
                    c.startsWith("hvc1") ||
                    c.startsWith("hev1") ||
                    c.startsWith("dvh1") ||
                    c.startsWith("dvhe") ||
                    c.startsWith("vp09") ||
                    c.startsWith("vp9") ||
                    c.startsWith("vp08") ||
                    c.startsWith("vp8") ||
                    c.startsWith("av01") ||
                    c.startsWith("mp4v")
            }
            if (!hasAudio) return -1
            return if (!hasVideo) 0 else 1
        }
        private val DISABLED_THIRD_PARTY_SOURCES = setOf("bandcamp", "soundcloud", "audius", "odysee")
        private val DISABLED_THIRD_PARTY_HOSTS = setOf(
            "bandcamp.com",
            "bcbits.com",
            "soundcloud.com",
            "sndcdn.com",
            "audius.co",
            "odysee.com",
        )

        internal fun isDisabledThirdPartySource(source: String, url: String = ""): Boolean {
            val cleanSource = source.trim().lowercase(Locale.ROOT)
            if (cleanSource == "url") return false
            if (cleanSource in DISABLED_THIRD_PARTY_SOURCES) return true
            val cleanUrl = url.trim()
            if (cleanUrl.isEmpty()) return false
            val host = runCatching { URL(cleanUrl).host.lowercase(Locale.ROOT) }.getOrNull().orEmpty()
            if (host.isEmpty()) return false
            return DISABLED_THIRD_PARTY_HOSTS.any { domain ->
                host == domain || host.endsWith(".$domain")
            }
        }

        internal fun isVerifiedAllowedSource(source: String, url: String = ""): Boolean {
            val cleanSource = source.trim().lowercase(Locale.ROOT)
            if (cleanSource == "url") return true
            if (isDisabledThirdPartySource(source, url)) return false
            if (cleanSource == "youtube" || cleanSource == "home_relay") return true
            val cleanUrl = url.trim()
            if (cleanUrl.isEmpty()) return false
            val host = runCatching { URL(cleanUrl).host.lowercase(Locale.ROOT) }.getOrNull().orEmpty()
            return host == "youtube.com" ||
                host.endsWith(".youtube.com") ||
                host == "youtu.be" ||
                host == "googlevideo.com" ||
                host.endsWith(".googlevideo.com")
        }

        internal fun isCompletedHlsVodPlaylist(playlistText: String): Boolean =
            playlistText.lineSequence().any { it.trim().equals("#EXT-X-ENDLIST", ignoreCase = true) }

        internal fun resolveHlsMasterAudioPlaylistUrl(playlistText: String, baseUrl: String): String? {
            val lines = playlistText.lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.toList()
            val isMaster = lines.any {
                it.startsWith("#EXT-X-STREAM-INF:", ignoreCase = true) ||
                    it.startsWith("#EXT-X-MEDIA:", ignoreCase = true)
            }
            if (!isMaster) return null
            val base = runCatching { URL(baseUrl) }.getOrNull() ?: return null

            var defaultAudioUrl: String? = null
            var autoselectAudioUrl: String? = null
            var firstAudioUrl: String? = null
            for (line in lines) {
                if (!line.startsWith("#EXT-X-MEDIA:", ignoreCase = true)) continue
                if (!line.contains("TYPE=AUDIO", ignoreCase = true)) continue
                val uri = HLS_MAP_URI_RE.find(line)?.groupValues?.getOrNull(1)?.trim().orEmpty()
                if (uri.isEmpty()) continue
                val resolved = runCatching { URL(base, uri).toString() }.getOrNull() ?: continue
                if (firstAudioUrl == null) firstAudioUrl = resolved
                if (autoselectAudioUrl == null && line.contains("AUTOSELECT=YES", ignoreCase = true)) {
                    autoselectAudioUrl = resolved
                }
                if (defaultAudioUrl == null && line.contains("DEFAULT=YES", ignoreCase = true)) {
                    defaultAudioUrl = resolved
                }
            }
            (defaultAudioUrl ?: autoselectAudioUrl ?: firstAudioUrl)?.let { return it }

            var bestVariantUrl: String? = null
            var bestTier = Int.MAX_VALUE
            var bestBandwidth = Long.MAX_VALUE
            var i = 0
            while (i < lines.size) {
                val line = lines[i]
                if (line.startsWith("#EXT-X-STREAM-INF:", ignoreCase = true)) {
                    val tier = classifyHlsVariantCodecs(line)
                    val bw = HLS_BANDWIDTH_RE.find(line)?.groupValues?.getOrNull(1)?.toLongOrNull()
                        ?: Long.MAX_VALUE
                    var j = i + 1
                    while (j < lines.size && lines[j].startsWith("#")) j++
                    if (j < lines.size) {
                        if (tier >= 0) {
                            val resolved = runCatching { URL(base, lines[j]).toString() }.getOrNull()
                            val isBetter = bestVariantUrl == null ||
                                tier < bestTier ||
                                (tier == bestTier && bw < bestBandwidth)
                            if (resolved != null && isBetter) {
                                bestVariantUrl = resolved
                                bestTier = tier
                                bestBandwidth = bw
                            }
                        }
                        i = j + 1
                        continue
                    }
                }
                i++
            }
            return bestVariantUrl
        }

        internal fun sniffAssembledMediaContentType(file: File, fallback: String = "audio/mp4"): String {
            val head = ByteArray(256)
            val n = runCatching {
                file.inputStream().use { it.read(head) }
            }.getOrDefault(0)
            detectContainerContentType(head, n)?.let { return it }

            // RFC 8216 packed HLS AAC segments begin with an ID3v2 timestamp tag before the
            // ADTS frame sync. Skip past any leading ID3v2 tag before deciding AAC vs MP3.
            if (n >= 10 &&
                head[0] == 'I'.code.toByte() &&
                head[1] == 'D'.code.toByte() &&
                head[2] == '3'.code.toByte()
            ) {
                val flags = head[5].toInt() and 0xFF
                val tagSize = ((head[6].toInt() and 0x7F) shl 21) or
                    ((head[7].toInt() and 0x7F) shl 14) or
                    ((head[8].toInt() and 0x7F) shl 7) or
                    (head[9].toInt() and 0x7F)
                val footerBytes = if ((flags and 0x10) != 0) 10 else 0
                val payloadOffset = 10L + tagSize.toLong() + footerBytes.toLong()
                val afterTag = ByteArray(256)
                val m = runCatching {
                    java.io.RandomAccessFile(file, "r").use { raf ->
                        if (payloadOffset < raf.length()) {
                            raf.seek(payloadOffset)
                            raf.read(afterTag)
                        } else {
                            0
                        }
                    }
                }.getOrDefault(0)
                detectContainerContentType(afterTag, m)?.let { return it }
                return "audio/mpeg"
            }

            val cleanFallback = fallback.trim().lowercase(Locale.ROOT)
            return if (cleanFallback.isBlank() || cleanFallback.contains("mpegurl")) {
                "audio/mp4"
            } else {
                fallback
            }
        }

        private fun detectContainerContentType(buf: ByteArray, len: Int): String? {
            if (len >= 8) {
                val box = String(buf, 4, 4, Charsets.US_ASCII)
                if (box == "ftyp" || box == "styp" || box == "moov" || box == "moof") {
                    return "audio/mp4"
                }
            }
            if (len >= 4 &&
                buf[0] == 0x1A.toByte() &&
                buf[1] == 0x45.toByte() &&
                buf[2] == 0xDF.toByte() &&
                buf[3] == 0xA3.toByte()
            ) {
                return "audio/webm"
            }
            if (len >= 4 &&
                buf[0] == 'O'.code.toByte() &&
                buf[1] == 'g'.code.toByte() &&
                buf[2] == 'g'.code.toByte() &&
                buf[3] == 'S'.code.toByte()
            ) {
                return "audio/ogg"
            }
            if (len >= 189 && buf[0] == 0x47.toByte() && buf[188] == 0x47.toByte()) {
                return "video/mp2t"
            }
            if (len >= 2 && (buf[0].toInt() and 0xFF) == 0xFF) {
                val b1 = buf[1].toInt() and 0xFF
                if ((b1 and 0xF6) == 0xF0) return "audio/aac"
                if ((b1 and 0xE0) == 0xE0) return "audio/mpeg"
            }
            return null
        }

        internal fun parseHlsVodAudioPlaylist(playlistText: String, baseUrl: String): List<String> {
            val base = runCatching { URL(baseUrl) }.getOrNull() ?: return emptyList()
            val out = ArrayList<String>(32)
            for (rawLine in playlistText.lineSequence()) {
                val line = rawLine.trim()
                if (line.isEmpty()) continue
                if (line.startsWith("#EXT-X-STREAM-INF:", ignoreCase = true) ||
                    line.startsWith("#EXT-X-MEDIA:", ignoreCase = true)
                ) {
                    // Master manifests list child playlists, not audio segments.
                    return emptyList()
                }
                if (line.startsWith("#EXT-X-KEY", ignoreCase = true) &&
                    !line.contains("METHOD=NONE", ignoreCase = true)
                ) {
                    // Encrypted HLS streams cannot be concatenated directly.
                    return emptyList()
                }
                if (line.startsWith("#EXT-X-BYTERANGE", ignoreCase = true)) {
                    // Byte-range HLS playlists cannot be concatenated via full-URI GETs.
                    return emptyList()
                }
                if (line.startsWith("#EXT-X-MAP", ignoreCase = true)) {
                    if (line.contains("BYTERANGE=", ignoreCase = true)) {
                        return emptyList()
                    }
                    val uri = HLS_MAP_URI_RE.find(line)?.groupValues?.getOrNull(1)?.trim().orEmpty()
                    if (uri.isNotEmpty()) {
                        runCatching { URL(base, uri).toString() }.getOrNull()?.let { out.add(it) }
                    }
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
            val artist = track.artist.trim().lowercase(Locale.ROOT)
            val title = track.title.trim().lowercase(Locale.ROOT)
            if (artist.isNotEmpty() || title.isNotEmpty()) {
                val dur = track.expectedDurationSec.coerceAtLeast(0)
                val sig = "v2|${artist.length}:$artist|${title.length}:$title|$dur"
                return "sig2_${sha256Short(sig)}"
            }
            return "key_${sha256Short(track.key)}"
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
            val sb = StringBuilder(24)
            for (i in 0 until 12) {
                sb.append(String.format(Locale.ROOT, "%02x", digest[i].toInt() and 0xFF))
            }
            return sb.toString()
        }
    }
}
