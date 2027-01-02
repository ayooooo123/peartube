package com.peartube.shared

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.os.Build
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import com.peartube.app.SafeDirScanner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.Socket
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocketFactory

/**
 * 2-tier (in-memory LRU + persistent disk) cache and allowlisted HTTPS bitmap fetcher for
 * movie/series posters, backdrops, creator avatars, and album covers.
 */
object ExternalImageCache {
    private val is64Bit: Boolean by lazy {
        runCatching { Build.SUPPORTED_64_BIT_ABIS?.isNotEmpty() == true }.getOrDefault(false)
    }

    // Byte-budgeted in-memory LRU (in KiB): 32 MiB on 32-bit, 64 MiB on 64-bit, clamped safely to heap.
    private val maxMemoryKib: Int by lazy {
        val targetKib = if (is64Bit) 64 * 1024 else 32 * 1024
        val heapKib = (Runtime.getRuntime().maxMemory() / 1024L).toInt()
        if (heapKib > 0) targetKib.coerceAtMost((heapKib / 4).coerceAtLeast(16 * 1024)) else targetKib
    }

    private val cache by lazy {
        object : LruCache<String, ImageBitmap>(maxMemoryKib) {
            override fun sizeOf(key: String, value: ImageBitmap): Int {
                val bytes = runCatching { value.asAndroidBitmap().allocationByteCount }
                    .getOrElse { value.width * value.height * 4 }
                return (bytes / 1024).coerceAtLeast(1)
            }
        }
    }

    private val inFlight = ConcurrentHashMap<String, CompletableDeferred<Loaded?>>()

    /** Test hook: runs with the cache URL before each disk cache read. */
    @Volatile internal var diskReadHook: ((String) -> Unit)? = null

    /** Test hook: overrides [HttpURLConnection] creation for testing mid-flight disconnects against local sockets. */
    @Volatile internal var connectionFactoryForTesting: ((String) -> HttpURLConnection)? = null

    private class ClearnetAttempt(val conn: HttpURLConnection, val abortJob: Job) {
        @Volatile var canceled: Boolean = false
        val sockets = LinkedHashSet<Socket>()
    }

    private val clearnetLock = Any()
    private val activeClearnetAttempts = LinkedHashSet<ClearnetAttempt>()
    private val activeProxiedJobs = LinkedHashSet<Job>()
    private val clearnetAbortScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    @Volatile private var failClosedEnforced = false
    private val legacyOriginsLock = Any()
    private val rememberedLoopbackOrigins = LinkedHashSet<String>()
    private val defaultLegacyLoopbackOrigins = listOf("http://127.0.0.1:8174", "http://127.0.0.1:8176")
    private const val MAX_LEGACY_LOOPBACK_ORIGINS = 8

    private val failedUrls = ConcurrentHashMap<String, Long>()
    private val diskWriteCounter = AtomicInteger(0)
    private const val NEGATIVE_TTL_MS = 10 * 60_000L
    private const val SHORT_NEGATIVE_TTL_MS = 15_000L
    private const val MAX_DISK_FILES = 260
    private const val PRUNE_EVERY_N_WRITES = 32
    private const val DEFAULT_MAX_WIDTH_PX = 640
    private const val DEFAULT_MAX_HEIGHT_PX = 640
    private const val MAX_IMAGE_BYTES = 5 * 1024 * 1024
    private val YT_VIDEO_ID_RE = Regex("^[A-Za-z0-9_-]{11}$")
    private val HEX_CHARS = "0123456789abcdef".toCharArray()

    @Volatile
    private var diskCacheDir: File? = null

    private val allowedDomains = listOf(
        "ytimg.com",
        "ggpht.com",
        "googleusercontent.com",
        "mzstatic.com",
        "sndcdn.com",
        "metahub.space",
        "coverartarchive.org",
        "archive.org",
        "tmdb.org",
        "image.tmdb.org",
        "media-amazon.com",
        "fanart.tv",
        "thetvdb.com",
        "dzcdn.net",
        "deezer.com",
        "rumble.cloud",
        "rumble.com",
        "rmbl.ws",
        "1a-1791.com",
        "odycdn.com",
        "spee.ch",
        "bcbits.com",
        "discogs.com",
        "scdn.co",
        "lastfm.freetls.fastly.net",
        "musicbrainz.org",
    )

    fun init(context: Context) {
        val dir = File(context.cacheDir, "lumen-art")
        runDiscoverQuietly("art dir mkdirs") { dir.mkdirs() }
        diskCacheDir = dir
        loadPersistedLoopbackOrigins(dir)
    }

    internal fun diskDirectory(): File? = diskCacheDir

    internal fun setDiskDirectoryForTesting(dir: File?) {
        diskCacheDir = dir
        synchronized(legacyOriginsLock) {
            rememberedLoopbackOrigins.clear()
        }
        if (dir != null) {
            loadPersistedLoopbackOrigins(dir)
        }
    }

    private fun extractLoopbackOrigin(rawUrl: String?): String? {
        val clean = rawUrl?.trim()?.trimEnd('/').orEmpty()
        if (clean.isEmpty() || !isLoopbackUrl(clean) || isVirtualIpcUrl(clean)) return null
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        val host = uri.host?.lowercase(Locale.ROOT) ?: return null
        val port = uri.port
        return if (port > 0) "$scheme://$host:$port" else "$scheme://$host"
    }

    private fun loadPersistedLoopbackOrigins(dir: File) {
        val file = File(dir, "loopback-origins.txt")
        if (!file.isFile) return
        val lines = runCatching { file.readLines() }.getOrDefault(emptyList())
        synchronized(legacyOriginsLock) {
            for (line in lines) {
                extractLoopbackOrigin(line)?.let { rememberedLoopbackOrigins.add(it) }
            }
        }
    }

    /**
     * Records a non-IPC loopback origin (`http://127.0.0.1:<port>`, `http://localhost:<port>`,
     * `http://[::1]:<port>`) so pre-upgrade raw-key disk cache entries for relative `/v1/...` watch
     * records remain recoverable after restarts or upgrades onto `http://peartube.ipc`.
     */
    fun rememberLoopbackOrigin(rawUrl: String?) {
        val origin = extractLoopbackOrigin(rawUrl) ?: return
        val snapshot: List<String>
        synchronized(legacyOriginsLock) {
            if (rememberedLoopbackOrigins.contains(origin)) return
            rememberedLoopbackOrigins.add(origin)
            while (rememberedLoopbackOrigins.size > MAX_LEGACY_LOOPBACK_ORIGINS) {
                val oldest = rememberedLoopbackOrigins.firstOrNull() ?: break
                rememberedLoopbackOrigins.remove(oldest)
            }
            snapshot = rememberedLoopbackOrigins.toList()
        }
        val dir = diskCacheDir ?: return
        val content = (snapshot.joinToString("\n") + "\n").toByteArray(Charsets.UTF_8)
        writeDiskAtomic(File(dir, "loopback-origins.txt"), content)
    }

    fun knownLegacyLoopbackOrigins(): List<String> {
        val out = LinkedHashSet<String>()
        synchronized(legacyOriginsLock) {
            out.addAll(rememberedLoopbackOrigins)
        }
        out.addAll(defaultLegacyLoopbackOrigins)
        return out.toList()
    }

    private fun httpHost(rawUrl: String): String? {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("http://", ignoreCase = true) && !trimmed.startsWith("https://", ignoreCase = true)) {
            return null
        }
        return runCatching { URI(trimmed).host?.lowercase(Locale.ROOT) }.getOrNull()
    }

    fun isLoopbackUrl(rawUrl: String): Boolean {
        val host = httpHost(rawUrl) ?: return false
        return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]" || host == "peartube.ipc"
    }

    internal fun isVirtualIpcUrl(rawUrl: String): Boolean = httpHost(rawUrl) == "peartube.ipc"

    /** Rebases relative paths and loopback URLs onto [apiUrl] while preserving external URLs. */
    fun resolveLoopbackImageUrl(rawUrl: String?, apiUrl: String?): String {
        val clean = rawUrl?.trim().orEmpty()
        if (clean.isEmpty()) return ""
        val base = apiUrl?.trim()?.trimEnd('/').orEmpty()
        if (clean.startsWith("http://", ignoreCase = true) || clean.startsWith("https://", ignoreCase = true)) {
            if (base.isNotEmpty() && isLoopbackUrl(clean)) {
                val pathStart = clean.indexOf('/', startIndex = clean.indexOf("://") + 3)
                if (pathStart >= 0) return "$base${clean.substring(pathStart)}"
            }
            return clean
        }
        if (base.isEmpty()) return clean
        return if (clean.startsWith("/")) "$base$clean" else "$base/$clean"
    }

    internal fun extractYouTubeVideoId(externalUrl: String?): String? {
        val clean = externalUrl?.trim().orEmpty()
        if (clean.isEmpty()) return null
        val uri = runCatching { URI(clean) }.getOrNull() ?: return null
        val host = uri.host?.lowercase(Locale.ROOT).orEmpty().removePrefix("www.")
        val path = uri.path.orEmpty().trim('/')
        val candidate = when {
            host == "youtu.be" -> path.substringBefore('/')
            host in setOf("youtube.com", "m.youtube.com", "music.youtube.com") -> when {
                path == "watch" -> uri.rawQuery.orEmpty().split('&')
                    .firstOrNull { it.startsWith("v=") }?.removePrefix("v=")?.substringBefore('&').orEmpty()
                path.startsWith("shorts/") -> path.removePrefix("shorts/").substringBefore('/')
                path.startsWith("live/") -> path.removePrefix("live/").substringBefore('/')
                path.startsWith("embed/") -> path.removePrefix("embed/").substringBefore('/')
                else -> ""
            }
            else -> ""
        }
        return candidate.takeIf { YT_VIDEO_ID_RE.matches(it) }
    }

    internal fun extractP2pArtHash(req: ArtGetReq): String? = when {
        req.kind == "p2p" && req.id.length == 64 -> req.id
        req.id.contains(':') -> req.id.substringAfter(':').takeIf { it.length == 64 }
        else -> null
    }

    internal fun metahubArtUrl(tt: String, kind: String, size: String = "medium"): String? = when (kind) {
        "poster" -> "https://images.metahub.space/poster/$size/$tt/img"
        "backdrop", "background" -> "https://images.metahub.space/background/$size/$tt/img"
        "logo" -> "https://images.metahub.space/logo/$size/$tt/img"
        else -> null
    }

    /**
     * Local artwork routes (`/v1/discover/thumb/...`, `/v1/providers/.../thumb/...`) whose engine handlers
     * proxy uncached misses to clearnet. In fail-closed mode, already-cached local disk entries remain
     * readable, but live uncached fetches to the engine are suppressed so neither JS nor pinned Rust leaks.
     */
    internal fun isClearnetProxiedLocalArt(rawUrl: String): Boolean {
        val req = parseIpcArtUrl(rawUrl) ?: return false
        return req.kind == "discover-thumb" || req.kind == "provider-thumb"
    }

    internal fun updateFailClosedPolicy(failClosed: Boolean) {
        val attemptsToAbort: List<ClearnetAttempt>
        val jobsToCancel: List<Job>
        synchronized(clearnetLock) {
            failClosedEnforced = failClosed
            if (failClosed) {
                attemptsToAbort = if (activeClearnetAttempts.isNotEmpty()) {
                    activeClearnetAttempts.toList().also { list ->
                        for (attempt in list) attempt.canceled = true
                        activeClearnetAttempts.clear()
                    }
                } else {
                    emptyList()
                }
                jobsToCancel = if (activeProxiedJobs.isNotEmpty()) {
                    activeProxiedJobs.toList().also { activeProxiedJobs.clear() }
                } else {
                    emptyList()
                }
            } else {
                attemptsToAbort = emptyList()
                jobsToCancel = emptyList()
            }
        }
        for (job in jobsToCancel) {
            job.cancel(CancellationException("Clearnet-proxied artwork canceled by fail-closed policy"))
        }
        for (attempt in attemptsToAbort) {
            abortClearnetAttempt(attempt)
        }
    }

    private fun abortClearnetAttempt(attempt: ClearnetAttempt) {
        val socketsToClose: List<Socket>
        synchronized(clearnetLock) {
            attempt.canceled = true
            socketsToClose = attempt.sockets.toList()
            attempt.sockets.clear()
        }
        attempt.abortJob.cancel(CancellationException("Clearnet connection aborted by fail-closed policy"))
        for (sock in socketsToClose) {
            runDiscoverQuietly("abort socket close") { sock.close() }
        }
        if (socketsToClose.isNotEmpty()) {
            runDiscoverQuietly("abort conn disconnect") { attempt.conn.disconnect() }
        } else {
            // Plain HttpURLConnection.disconnect() on OpenJDK acquires MeteredStream.readLock,
            // which can block until readTimeout if another thread is inside input.read().
            clearnetAbortScope.launch { runDiscoverQuietly("abort conn disconnect") { attempt.conn.disconnect() } }
        }
    }

    private fun registerClearnetAttempt(conn: HttpURLConnection, parentJob: Job?): ClearnetAttempt? {
        synchronized(clearnetLock) {
            if (failClosedEnforced || DiscoveryMetaCache.isFailClosed()) {
                runDiscoverQuietly("blocked conn disconnect") { conn.disconnect() }
                return null
            }
            val attempt = ClearnetAttempt(conn, Job(parentJob))
            activeClearnetAttempts.add(attempt)
            return attempt
        }
    }

    private fun unregisterClearnetAttempt(attempt: ClearnetAttempt?) {
        if (attempt == null) return
        synchronized(clearnetLock) {
            activeClearnetAttempts.remove(attempt)
            attempt.sockets.clear()
        }
    }

    private suspend fun <T> runAbortableForAttempt(
        attempt: ClearnetAttempt?,
        block: () -> T,
    ): T? {
        if (attempt == null) return block()
        val deferred = CompletableDeferred<Result<T>>()
        clearnetAbortScope.launch {
            val res = try {
                Result.success(block())
            } catch (e: Exception) {
                Result.failure(e)
            }
            deferred.complete(res)
        }
        return try {
            val outcome = withContext(attempt.abortJob) { deferred.await() }
            outcome.getOrThrow()
        } catch (e: CancellationException) {
            if (!currentCoroutineContext().isActive) throw e
            null
        }
    }

    private fun failClosedSocketFactoryFor(
        delegate: SSLSocketFactory,
        attempt: ClearnetAttempt,
    ): SSLSocketFactory = object : SSLSocketFactory() {
        private fun checkedSocket(create: () -> Socket): Socket {
            val blockedBefore = synchronized(clearnetLock) {
                failClosedEnforced || DiscoveryMetaCache.isFailClosed() || attempt.canceled
            }
            if (blockedBefore) throw IOException("Clearnet connection blocked by fail-closed policy")
            val sock = create()
            val blockedAfter = synchronized(clearnetLock) {
                if (failClosedEnforced || DiscoveryMetaCache.isFailClosed() || attempt.canceled) {
                    true
                } else {
                    attempt.sockets.add(sock)
                    false
                }
            }
            if (blockedAfter) {
                runDiscoverQuietly("blocked socket close") { sock.close() }
                throw IOException("Clearnet connection aborted by fail-closed policy")
            }
            return sock
        }

        override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites
        override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites
        override fun createSocket(): Socket = checkedSocket { delegate.createSocket() }
        override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): Socket =
            checkedSocket { delegate.createSocket(s, host, port, autoClose) }
        override fun createSocket(host: String, port: Int): Socket =
            checkedSocket { delegate.createSocket(host, port) }
        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
            checkedSocket { delegate.createSocket(host, port, localHost, localPort) }
        override fun createSocket(host: InetAddress, port: Int): Socket =
            checkedSocket { delegate.createSocket(host, port) }
        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
            checkedSocket { delegate.createSocket(address, port, localAddress, localPort) }
    }

    private fun registerProxiedJob(job: Job): Boolean {
        synchronized(clearnetLock) {
            if (failClosedEnforced || DiscoveryMetaCache.isFailClosed()) return false
            activeProxiedJobs.add(job)
            return true
        }
    }

    private fun unregisterProxiedJob(job: Job) {
        synchronized(clearnetLock) {
            activeProxiedJobs.remove(job)
        }
    }

    internal fun isCompatibleLegacyLoopbackUrl(url: String, legacyUrl: String): Boolean {
        val cleanUrl = url.trim()
        val cleanLegacy = legacyUrl.trim()
        if (cleanLegacy.isEmpty() || !isLoopbackUrl(cleanUrl) || !isLoopbackUrl(cleanLegacy)) return false
        if (diskCacheKey(cleanLegacy) == diskCacheKey(cleanUrl)) return true
        val legacyReq = parseIpcArtUrl(cleanLegacy)
        val curReq = parseIpcArtUrl(cleanUrl)
        if (legacyReq != null && curReq != null && legacyReq.kind == "p2p" && legacyReq.id.length == 64) {
            val curHash = curReq.id.substringAfter(':', "")
            if (curHash.equals(legacyReq.id, ignoreCase = true)) return true
        }
        return false
    }

    /**
     * Canonical disk-cache key for [url]. Local loopback URLs (`127.0.0.1:<port>`, `localhost:<port>`,
     * `[::1]:<port>`, and `peartube.ipc`) collapse to a single host-independent origin so cached artwork
     * survives ephemeral loopback port changes and JS-HTTP <-> Rust-IPC upgrades.
     */
    internal fun diskCacheKey(url: String): String {
        val trimmed = url.trim()
        if (!isLoopbackUrl(trimmed)) return trimmed
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return trimmed
        val path = uri.rawPath.orEmpty()
        if (path.isEmpty()) return trimmed
        val query = uri.rawQuery?.takeIf { it.isNotEmpty() }?.let { "?$it" }.orEmpty()
        return "http://peartube.ipc$path$query"
    }

    fun isAllowedUrl(rawUrl: String): Boolean {
        val trimmed = rawUrl.trim()
        if (isLoopbackUrl(trimmed)) {
            val path = runCatching { URI(trimmed).rawPath.orEmpty() }.getOrDefault("")
            return path.startsWith("/v1/art/") ||
                path.startsWith("/v1/poster/") ||
                path.startsWith("/v1/backdrop/") ||
                path.startsWith("/v1/logo/") ||
                path.startsWith("/v1/discover/thumb/") ||
                path.startsWith("/v1/providers/")
        }
        if (!trimmed.startsWith("https://", ignoreCase = true)) return false
        val host = runCatching { URI(trimmed).host?.lowercase(Locale.ROOT) }.getOrNull() ?: return false
        return allowedDomains.any { domain -> host == domain || host.endsWith(".$domain") }
    }

    /**
     * The clearnet copy of a title's art, for a `/v1/<kind>/<tt>` request that the engine has no P2P bytes for.
     * The request id is `<tt>` or `<tt>:<hash>`.
     */
    internal fun clearnetArtUrl(req: ArtGetReq): String? =
        metahubArtUrl(req.id.substringBefore(':'), req.kind)

    private fun cacheKey(url: String, maxWidthPx: Int, maxHeightPx: Int): String =
        "$url|$maxWidthPx|$maxHeightPx"

    /**
     * URL whose cache entry holds the bytes fetched for [requestUrl] that arrived from [servedUrl]. Clearnet bytes
     * that stand in for a local P2P art URL are kept under the clearnet URL, so they never hide P2P art for that
     * title when it arrives later.
     */
    internal fun diskCacheUrl(requestUrl: String, servedUrl: String): String =
        if (isStandIn(requestUrl, servedUrl)) servedUrl else requestUrl

    private fun isStandIn(requestUrl: String, servedUrl: String): Boolean =
        isLoopbackUrl(requestUrl) && servedUrl.isNotEmpty() && !isLoopbackUrl(servedUrl)

    /** A decoded image, and whether clearnet bytes stand in for a local P2P art URL. */
    private class Fetched(val bitmap: Bitmap, val standIn: Boolean)

    /** A loaded image as shared with concurrent callers of [load]. */
    private class Loaded(val image: ImageBitmap, val standIn: Boolean)

    // Privacy modes can turn on while a load runs: a clearnet stand-in reaches a caller only if they still allow it.
    private fun publishable(loaded: Loaded?): ImageBitmap? =
        loaded?.takeUnless { it.standIn && DiscoveryMetaCache.isFailClosed() }?.image

    internal fun computeInSampleSize(
        srcWidth: Int,
        srcHeight: Int,
        maxWidthPx: Int,
        maxHeightPx: Int,
    ): Int {
        if (srcWidth <= 0 || srcHeight <= 0 || maxWidthPx <= 0 || maxHeightPx <= 0) return 1
        var sample = 1
        val halfW = srcWidth / 2
        val halfH = srcHeight / 2
        while ((halfW / sample) >= maxWidthPx && (halfH / sample) >= maxHeightPx) {
            sample *= 2
        }
        while ((srcWidth / sample) > maxWidthPx * 2 || (srcHeight / sample) > maxHeightPx * 2) {
            sample *= 2
        }
        return sample
    }

    private fun buildDecodeOptions(
        bounds: BitmapFactory.Options,
        maxWidthPx: Int,
        maxHeightPx: Int,
        opaque: Boolean,
    ): BitmapFactory.Options {
        val mime = bounds.outMimeType?.trim()?.lowercase(Locale.ROOT).orEmpty()
        val hasAlphaMime = mime == "image/png" || mime == "image/gif"
        return BitmapFactory.Options().apply {
            inSampleSize = computeInSampleSize(bounds.outWidth, bounds.outHeight, maxWidthPx, maxHeightPx)
            inPreferredConfig = if (opaque && !hasAlphaMime) Bitmap.Config.RGB_565 else Bitmap.Config.ARGB_8888
        }
    }

    private fun decodeSampledBitmap(
        bytes: ByteArray,
        maxWidthPx: Int = DEFAULT_MAX_WIDTH_PX,
        maxHeightPx: Int = DEFAULT_MAX_HEIGHT_PX,
        opaque: Boolean = true,
    ): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val opts = buildDecodeOptions(bounds, maxWidthPx, maxHeightPx, opaque)
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }

    fun get(
        url: String,
        maxWidthPx: Int = DEFAULT_MAX_WIDTH_PX,
        maxHeightPx: Int = DEFAULT_MAX_HEIGHT_PX,
    ): ImageBitmap? {
        val norm = normalizeImageUrl(url)
        if (norm.isEmpty()) return null
        val key = cacheKey(norm, maxWidthPx, maxHeightPx)
        return runCatching { synchronized(cache) { cache.get(key) } }.getOrNull()
    }

    fun getCachedBitmap(
        url: String,
        maxWidthPx: Int = DEFAULT_MAX_WIDTH_PX,
        maxHeightPx: Int = DEFAULT_MAX_HEIGHT_PX,
    ): Bitmap? = get(url, maxWidthPx, maxHeightPx)?.let { runCatching { it.asAndroidBitmap() }.getOrNull() }

    internal fun clearNegativeCache() {
        failedUrls.clear()
    }

    /** Clears cached artwork images on disk and in memory while keeping loopback-origins.txt. */
    fun clearDiskCache(): Long {
        failedUrls.clear()
        runDiscoverQuietly("clearDiskCache evictAll") { synchronized(cache) { cache.evictAll() } }
        return SafeDirScanner.purgeDirFiles(diskCacheDir, keepNames = setOf("loopback-origins.txt"))
    }

    internal fun clearNegativeEntry(rawUrl: String) {
        val norm = normalizeImageUrl(rawUrl)
        if (norm.isNotEmpty()) failedUrls.remove(norm)
    }

    internal fun negativeTtlMsFor(url: String): Long {
        if (isClearnetProxiedLocalArt(url)) return SHORT_NEGATIVE_TTL_MS
        val host = runCatching { URI(url).host?.lowercase(Locale.ROOT) }.getOrNull().orEmpty()
        if (host == "ytimg.com" || host.endsWith(".ytimg.com") ||
            host == "ggpht.com" || host.endsWith(".ggpht.com") ||
            host == "googleusercontent.com" || host.endsWith(".googleusercontent.com")
        ) {
            return SHORT_NEGATIVE_TTL_MS
        }
        return NEGATIVE_TTL_MS
    }

    fun put(
        url: String,
        bitmap: ImageBitmap,
        maxWidthPx: Int = DEFAULT_MAX_WIDTH_PX,
        maxHeightPx: Int = DEFAULT_MAX_HEIGHT_PX,
    ) {
        val norm = normalizeImageUrl(url)
        if (norm.isEmpty()) return
        val key = cacheKey(norm, maxWidthPx, maxHeightPx)
        runDiscoverQuietly("bitmap cache put") { synchronized(cache) { cache.put(key, bitmap) } }
    }

    private fun putAndroidBitmap(key: String, bmp: Bitmap): ImageBitmap {
        val img = bmp.asImageBitmap()
        runDiscoverQuietly("bitmap cache put") { synchronized(cache) { cache.put(key, img) } }
        return img
    }

    suspend fun load(
        rawUrl: String,
        maxWidthPx: Int = DEFAULT_MAX_WIDTH_PX,
        maxHeightPx: Int = DEFAULT_MAX_HEIGHT_PX,
        opaque: Boolean = true,
        legacyCacheUrls: List<String> = emptyList(),
    ): ImageBitmap? {
        val url = normalizeImageUrl(rawUrl)
        if (!isAllowedUrl(url)) return null
        if (DiscoveryMetaCache.isFailClosed() && !isLoopbackUrl(url)) return null
        val key = cacheKey(url, maxWidthPx, maxHeightPx)
        runCatching { synchronized(cache) { cache.get(key) } }.getOrNull()?.let { return it }

        val deferred = CompletableDeferred<Loaded?>()
        val existing = inFlight.putIfAbsent(key, deferred)
        if (existing != null) {
            return publishable(existing.await())
        }
        var result: Loaded? = null
        try {
            val fetched = fetchAndDecodeBitmap(url, maxWidthPx, maxHeightPx, opaque, legacyCacheUrls)
            // A clearnet stand-in stays out of the memory cache, so P2P art that arrives later replaces it.
            result = fetched?.let {
                if (it.standIn) Loaded(it.bitmap.asImageBitmap(), true) else Loaded(putAndroidBitmap(key, it.bitmap), false)
            }
            return publishable(result)
        } finally {
            inFlight.remove(key, deferred)
            deferred.complete(result)
        }
    }

    suspend fun loadBitmap(
        rawUrl: String,
        maxWidthPx: Int = DEFAULT_MAX_WIDTH_PX,
        maxHeightPx: Int = DEFAULT_MAX_HEIGHT_PX,
        opaque: Boolean = true,
        legacyCacheUrls: List<String> = emptyList(),
    ): Bitmap? {
        val url = normalizeImageUrl(rawUrl)
        if (!isAllowedUrl(url)) return null
        if (DiscoveryMetaCache.isFailClosed() && !isLoopbackUrl(url)) return null
        getCachedBitmap(url, maxWidthPx, maxHeightPx)?.let { return it }
        val fetched = fetchAndDecodeBitmap(url, maxWidthPx, maxHeightPx, opaque, legacyCacheUrls) ?: return null
        if (fetched.standIn) return fetched.bitmap.takeUnless { DiscoveryMetaCache.isFailClosed() }
        putAndroidBitmap(cacheKey(url, maxWidthPx, maxHeightPx), fetched.bitmap)
        return fetched.bitmap
    }

    private fun buildLegacyDiskCandidates(
        dir: File,
        trimmed: String,
        canonical: File,
        legacyCacheUrls: List<String>,
    ): LinkedHashMap<String, Pair<File, Boolean>> {
        val candidates = LinkedHashMap<String, Pair<File, Boolean>>()
        candidates[canonical.name] = canonical to false
        if (diskCacheKey(trimmed) != trimmed) {
            val legacySelf = File(dir, "${sha256Hex(trimmed)}.img")
            candidates.putIfAbsent(legacySelf.name, legacySelf to true)
        }
        for (rawLegacy in legacyCacheUrls) {
            val cleanLegacy = normalizeImageUrl(rawLegacy)
            if (isCompatibleLegacyLoopbackUrl(trimmed, cleanLegacy)) {
                val legacyFile = File(dir, "${sha256Hex(cleanLegacy)}.img")
                candidates.putIfAbsent(legacyFile.name, legacyFile to true)
            }
        }
        if (isLoopbackUrl(trimmed)) {
            val uri = runCatching { URI(trimmed) }.getOrNull()
            val path = uri?.rawPath.orEmpty()
            if (path.isNotEmpty()) {
                val query = uri?.rawQuery?.takeIf { it.isNotEmpty() }?.let { "?$it" }.orEmpty()
                for (origin in knownLegacyLoopbackOrigins()) {
                    val legacyFile = File(dir, "${sha256Hex("$origin$path$query")}.img")
                    candidates.putIfAbsent(legacyFile.name, legacyFile to true)
                }
            }
        }
        return candidates
    }

    private inline fun <T> readDiskCandidate(
        url: String,
        legacyCacheUrls: List<String>,
        decode: (file: File, bytes: ByteArray) -> T?,
    ): T? {
        diskReadHook?.invoke(url)
        val dir = diskCacheDir ?: return null
        val canonical = diskFileFor(url) ?: return null
        val candidates = buildLegacyDiskCandidates(dir, url.trim(), canonical, legacyCacheUrls)
        for ((file, needsMigration) in candidates.values) {
            if (!file.isFile || file.length() <= 0L) continue
            val bytes = runCatching { file.readBytes() }.getOrNull() ?: continue
            if (bytes.isEmpty()) continue
            val value = decode(file, bytes)
            if (value != null) {
                if (needsMigration) writeDiskAtomic(canonical, bytes)
                return value
            }
        }
        return null
    }

    internal fun readDiskBytes(url: String, legacyCacheUrls: List<String> = emptyList()): ByteArray? =
        readDiskCandidate(url, legacyCacheUrls) { _, bytes -> bytes }

    private fun readDisk(
        url: String,
        maxWidthPx: Int,
        maxHeightPx: Int,
        opaque: Boolean,
        legacyCacheUrls: List<String> = emptyList(),
    ): Bitmap? = readDiskCandidate(url, legacyCacheUrls) { file, bytes ->
        val bmp = runCatching { decodeSampledBitmap(bytes, maxWidthPx, maxHeightPx, opaque) }.getOrNull()
        if (bmp == null) runDiscoverQuietly("corrupt art delete") { file.delete() }
        bmp
    }

    // Privacy modes can turn on while a fetch runs, so every network hop reads them live.
    private fun blockedNow(url: String): Boolean =
        (failClosedEnforced || DiscoveryMetaCache.isFailClosed()) && !isLoopbackUrl(url)

    private fun blockedProxiedArtNow(url: String): Boolean =
        (failClosedEnforced || DiscoveryMetaCache.isFailClosed()) && isClearnetProxiedLocalArt(url)

    private fun failClosedActiveLocked(): Boolean = synchronized(clearnetLock) {
        failClosedEnforced || DiscoveryMetaCache.isFailClosed()
    }

    private fun resolveEngineArtRequest(ipcArtReq: ArtGetReq, supportsTitleArt: Boolean): ArtGetReq {
        val baseReq = engineArtReq(ipcArtReq, supportsTitleArt)
        if (supportsTitleArt || baseReq.kind == "p2p") return baseReq
        if (ipcArtReq.kind != "poster" && ipcArtReq.kind != "backdrop") return baseReq
        val tt = ipcArtReq.id.substringBefore(':')
        val cachedUrl = when (ipcArtReq.kind) {
            "poster" -> DiscoveryMetaCache.cachedImdbPosterUrl(tt)
            "backdrop" -> DiscoveryMetaCache.cachedImdbBackdropUrl(tt)
            else -> null
        } ?: return baseReq
        val parsed = parseIpcArtUrl(cachedUrl) ?: return baseReq
        val hash = extractP2pArtHash(parsed) ?: return baseReq
        return ArtGetReq("p2p", hash, "")
    }

    private suspend fun fetchAndDecodeBitmap(
        url: String,
        maxWidthPx: Int,
        maxHeightPx: Int,
        opaque: Boolean,
        legacyCacheUrls: List<String> = emptyList(),
    ): Fetched? = withContext(Dispatchers.IO) {
        if (blockedNow(url)) return@withContext null

        val failedAt = failedUrls[url]
        if (failedAt != null && System.currentTimeMillis() - failedAt < negativeTtlMsFor(url)) {
            return@withContext null
        }

        // Tier 2: Persistent disk cache (including pre-upgrade raw-origin loopback entries)
        val diskFile = diskFileFor(url)
        readDisk(url, maxWidthPx, maxHeightPx, opaque, legacyCacheUrls)?.let {
            return@withContext Fetched(it, standIn = false)
        }

        // In fail-closed mode, never ask the engine to fetch uncached clearnet-proxied discover/provider thumbs.
        if (blockedProxiedArtNow(url)) return@withContext null

        fun isHopBlocked(targetUrl: String): Boolean =
            blockedNow(targetUrl) || blockedProxiedArtNow(url) || blockedProxiedArtNow(targetUrl)

        // Tier 2.5: Direct HRPC binary artwork fetch for local peer URLs (zero loopback HTTP).
        // When this device holds no P2P bytes for a title's art (`/v1/poster/<tt>` and the like), the clearnet
        // copy loads instead unless privacy modes block it.
        var networkUrl = url
        val ipcArtReq = parseIpcArtUrl(url)
        val isVirtualIpc = isVirtualIpcUrl(url)
        val activeBridge = if (ipcArtReq != null) ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc } else null
        val waitingForIpcBridge = isVirtualIpc && (activeBridge == null || !ActiveEngineBridge.isApiReady())

        fun markFailedIfReady(): Fetched? {
            if (!waitingForIpcBridge) failedUrls[url] = System.currentTimeMillis()
            return null
        }

        if (ipcArtReq != null && activeBridge != null) {
            val isProxiedEngineFetch = isClearnetProxiedLocalArt(url)
            val proxyJob = if (isProxiedEngineFetch) {
                Job(coroutineContext[Job]).also { job ->
                    if (!registerProxiedJob(job)) {
                        job.cancel()
                        return@withContext null
                    }
                }
            } else {
                null
            }
            val ipcBytes = try {
                val fetchBlock: suspend () -> ByteArray? = {
                    val req = resolveEngineArtRequest(ipcArtReq, activeBridge.supportsTitleArt)
                    activeBridge.artGet(req)
                        .takeIf { it.found && it.bytes.isNotEmpty() && it.bytes.size <= MAX_IMAGE_BYTES }
                        ?.bytes
                }
                if (proxyJob != null) withContext(proxyJob) { fetchBlock() } else fetchBlock()
            } catch (e: CancellationException) {
                if (proxyJob != null && coroutineContext.isActive) return@withContext null
                throw e
            } catch (_: Exception) {
                null
            } finally {
                if (proxyJob != null) {
                    unregisterProxiedJob(proxyJob)
                    proxyJob.cancel()
                }
            }
            if (ipcBytes != null) {
                if (blockedProxiedArtNow(url)) return@withContext null
                val decoded = runCatching { decodeSampledBitmap(ipcBytes, maxWidthPx, maxHeightPx, opaque) }.getOrNull()
                if (blockedProxiedArtNow(url)) return@withContext null
                if (decoded != null) {
                    failedUrls.remove(url)
                    writeDiskAtomic(diskFile, ipcBytes)
                } else {
                    failedUrls[url] = System.currentTimeMillis()
                }
                return@withContext decoded?.let { Fetched(it, standIn = false) }
            }
            val fallback = clearnetArtUrl(ipcArtReq)?.takeUnless { blockedNow(it) }
                ?: return@withContext markFailedIfReady()
            networkUrl = fallback
        } else if (waitingForIpcBridge) {
            // `peartube.ipc` is a virtual non-DNS host; never open an HTTP socket to it when the HRPC bridge
            // is not attached (cold-start race or ABI v1 fallback). Fall back to clearnet title art if allowed,
            // otherwise return null without poisoning the 10-minute negative cache.
            val fallback = ipcArtReq?.let(::clearnetArtUrl)?.takeUnless { blockedNow(it) }
                ?: return@withContext null
            networkUrl = fallback
        }

        // Network fetch with explicit hop-by-hop redirect enforcement
        var currentUrl = networkUrl
        var conn: HttpURLConnection? = null
        var registeredClearnetAttempt: ClearnetAttempt? = null
        try {
            var redirects = 0
            while (true) {
                if (!isAllowedUrl(currentUrl) || isHopBlocked(currentUrl)) return@withContext null
                // A clearnet stand-in that loaded before comes from its own disk entry. Privacy modes can turn on
                // during that read, so check them again before the image is returned or a request starts.
                if (isStandIn(url, currentUrl)) {
                    val cached = readDisk(currentUrl, maxWidthPx, maxHeightPx, opaque)
                    if (blockedNow(currentUrl)) return@withContext null
                    if (cached != null) return@withContext Fetched(cached, standIn = true)
                }
                unregisterClearnetAttempt(registeredClearnetAttempt)
                registeredClearnetAttempt?.abortJob?.cancel()
                registeredClearnetAttempt = null
                conn?.let { runDiscoverQuietly("hop disconnect") { it.disconnect() } }
                val opened = (connectionFactoryForTesting?.invoke(currentUrl)
                    ?: (URL(currentUrl).openConnection() as HttpURLConnection)).apply {
                    requestMethod = "GET"
                    connectTimeout = 5_000
                    readTimeout = 8_000
                    instanceFollowRedirects = false
                    setRequestProperty(
                        "User-Agent",
                        "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
                    )
                    setRequestProperty("Accept", "image/webp,image/png,image/jpeg,image/gif,*/*;q=0.8")
                }
                conn = opened
                val isClearnetHop = !isLoopbackUrl(currentUrl)
                val requiresFailClosedAbort = isClearnetHop ||
                    isClearnetProxiedLocalArt(url) ||
                    isClearnetProxiedLocalArt(currentUrl)
                if (requiresFailClosedAbort) {
                    val attempt = registerClearnetAttempt(opened, coroutineContext[Job]) ?: return@withContext null
                    registeredClearnetAttempt = attempt
                    if (opened is HttpsURLConnection) {
                        opened.sslSocketFactory = failClosedSocketFactoryFor(opened.sslSocketFactory, attempt)
                    }
                    if (isClearnetHop) DiscoveryMetaCache.clearnetRequestHook?.invoke(currentUrl)
                    if (attempt.canceled || failClosedActiveLocked()) {
                        abortClearnetAttempt(attempt)
                        return@withContext null
                    }
                    // Explicitly connect and re-check policy immediately before responseCode sends HTTP headers;
                    // for HTTPS, failClosedSocketFactoryFor also blocks/closes sockets atomically under clearnetLock.
                    runAbortableForAttempt(attempt) { opened.connect() } ?: return@withContext null
                    if (attempt.canceled || failClosedActiveLocked()) {
                        abortClearnetAttempt(attempt)
                        return@withContext null
                    }
                } else if (isHopBlocked(currentUrl)) {
                    return@withContext null
                }
                val code = runAbortableForAttempt(registeredClearnetAttempt) { opened.responseCode }
                    ?: return@withContext null
                if (requiresFailClosedAbort && (registeredClearnetAttempt?.canceled == true || failClosedActiveLocked())) {
                    registeredClearnetAttempt?.let(::abortClearnetAttempt)
                        ?: runDiscoverQuietly("fail-closed disconnect") { opened.disconnect() }
                    return@withContext null
                }
                if (code in 300..399) {
                    val location = opened.getHeaderField("Location")?.trim().orEmpty()
                    if (location.isEmpty() || redirects >= 5) return@withContext markFailedIfReady()
                    val resolvedNext = runCatching { URL(URL(currentUrl), location).toString() }.getOrNull()
                    if (resolvedNext.isNullOrBlank()) return@withContext markFailedIfReady()
                    val nextUrl = normalizeImageUrl(resolvedNext)
                    if (blockedNow(nextUrl) || !isAllowedUrl(nextUrl)) return@withContext markFailedIfReady()
                    currentUrl = nextUrl
                    redirects++
                    continue
                }
                if (code !in 200..299) return@withContext markFailedIfReady()
                break
            }
            val activeConn = conn ?: return@withContext null
            val finalUrl = if (connectionFactoryForTesting != null) {
                currentUrl
            } else {
                activeConn.url?.toString().orEmpty().ifEmpty { currentUrl }
            }
            if (!isAllowedUrl(finalUrl) || isHopBlocked(finalUrl)) return@withContext null
            val bytes = runAbortableForAttempt(registeredClearnetAttempt) {
                activeConn.inputStream.use { input ->
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(16 * 1024)
                    var total = 0
                    while (true) {
                        if (registeredClearnetAttempt?.canceled == true || isHopBlocked(finalUrl)) {
                            return@runAbortableForAttempt null
                        }
                        val n = input.read(buf)
                        if (n < 0) break
                        if (registeredClearnetAttempt?.canceled == true || isHopBlocked(finalUrl)) {
                            return@runAbortableForAttempt null
                        }
                        total += n
                        if (total > MAX_IMAGE_BYTES) return@runAbortableForAttempt null
                        out.write(buf, 0, n)
                    }
                    out.toByteArray()
                }
            } ?: return@withContext null
            if (isHopBlocked(finalUrl)) return@withContext null
            val decoded = decodeSampledBitmap(bytes, maxWidthPx, maxHeightPx, opaque)
            if (isHopBlocked(finalUrl)) return@withContext null
            if (decoded != null) {
                failedUrls.remove(url)
                writeDiskAtomic(diskFileFor(diskCacheUrl(url, finalUrl)), bytes)
                if (!blockedNow(finalUrl) && !isLoopbackUrl(finalUrl)) {
                    DiscoveryMetaCache.writeThroughArtBytes(finalUrl, bytes, decoded)
                }
            } else {
                markFailedIfReady()
            }
            decoded?.let { Fetched(it, standIn = isStandIn(url, finalUrl)) }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        } finally {
            val attemptToClean = registeredClearnetAttempt
            unregisterClearnetAttempt(attemptToClean)
            attemptToClean?.abortJob?.cancel()
            if (attemptToClean?.canceled != true) {
                runDiscoverQuietly("fetch disconnect") { conn?.disconnect() }
            }
        }
    }

    internal fun diskFileFor(url: String): File? {
        val dir = diskCacheDir ?: return null
        return File(dir, "${sha256Hex(diskCacheKey(url))}.img")
    }

    /** Writes [bytes] to [target] through a unique temp file beside it. Returns true when the rename succeeds. */
    internal fun writeDiskAtomic(target: File?, bytes: ByteArray): Boolean {
        val file = target ?: return false
        val dir = file.parentFile ?: return false
        var tmp: File? = null
        var written = false
        runCatching {
            if (!dir.exists()) dir.mkdirs()
            val created = File.createTempFile("${file.name}.", ".tmp", dir)
            tmp = created
            created.writeBytes(bytes)
            written = created.renameTo(file)
            if (!written) runDiscoverQuietly("tmp delete") { created.delete() }
            if (diskWriteCounter.incrementAndGet() % PRUNE_EVERY_N_WRITES == 0) {
                pruneDiskCacheIfNeeded(dir)
            }
        }.onFailure {
            tmp?.let { runDiscoverQuietly("tmp delete") { it.delete() } }
        }
        return written
    }

    private fun pruneDiskCacheIfNeeded(dir: File) {
        val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".img") } ?: return
        if (files.size <= MAX_DISK_FILES) return
        files.sortBy { it.lastModified() }
        val toRemove = files.size - (MAX_DISK_FILES - 40)
        for (i in 0 until toRemove.coerceAtMost(files.size)) {
            runDiscoverQuietly("prune art") { files[i].delete() }
        }
    }

    internal fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(digest.size * 2)
        for (b in digest) {
            val v = b.toInt() and 0xFF
            sb.append(HEX_CHARS[v ushr 4])
            sb.append(HEX_CHARS[v and 0x0F])
        }
        return sb.toString()
    }

    private fun normalizeImageUrl(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.startsWith("//")) "https:$trimmed" else trimmed
    }
}
