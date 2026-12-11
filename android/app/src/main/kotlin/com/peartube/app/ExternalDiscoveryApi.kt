package com.peartube.app

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.os.Build
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.graphics.asImageBitmap
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.ArtGetReq
import com.peartube.shared.engineArtReq
import com.peartube.shared.parseIpcArtUrl
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.Socket
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocketFactory
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.resume

enum class DiscoverTab(val label: String) {
    All("Everything"),
    Cinema("Movies & TV"),
    Videos("Videos"),
    Music("Music"),
}

data class CreatorSuggestion(
    val id: String,
    val name: String,
    val handle: String,
    val subscribers: String,
    val avatarUrl: String,
    val url: String,
    val source: String = "youtube",
    val verified: Boolean = false,
    val peartubeChannel: DiscoveredSource? = null,
)

data class SuggestedArtist(
    val name: String,
    val genre: String,
    val artUrl: String,
)

data class SuggestedSong(
    val id: String,
    val title: String,
    val artist: String,
    val album: String,
    val durationSecs: Int,
    val artUrl: String,
    val previewUrl: String,
)

data class SuggestedAlbum(
    val title: String,
    val artist: String,
    val year: String,
    val artUrl: String,
)

data class MusicDiscoverData(
    val mood: String,
    val query: String,
    val artists: List<SuggestedArtist> = emptyList(),
    val songs: List<SuggestedSong> = emptyList(),
    val albums: List<SuggestedAlbum> = emptyList(),
)

data class MusicMood(
    val id: String,
    val label: String,
    val terms: List<String>,
)

val MUSIC_MOODS: List<MusicMood> = listOf(
    MusicMood("featured", "Essential", listOf("Miles Davis", "Radiohead", "Daft Punk", "Frank Ocean")),
    MusicMood("jazz", "Jazz", listOf("John Coltrane", "Bill Evans", "Miles Davis", "Kamasi Washington")),
    MusicMood("electronic", "Electronic", listOf("Daft Punk", "Aphex Twin", "Four Tet", "Boards of Canada")),
    MusicMood("indie", "Indie & Alt", listOf("Radiohead", "Tame Impala", "Beach House", "Khruangbin")),
    MusicMood("hiphop", "Hip-Hop", listOf("Kendrick Lamar", "MF DOOM", "J Dilla", "A Tribe Called Quest")),
    MusicMood("ambient", "Ambient", listOf("Brian Eno", "Nils Frahm", "Max Richter", "Ryuichi Sakamoto")),
    MusicMood("soul", "Soul & R&B", listOf("Frank Ocean", "Erykah Badu", "Marvin Gaye", "D'Angelo")),
    MusicMood("rock", "Rock", listOf("Pink Floyd", "Fleetwood Mac", "Talking Heads", "Led Zeppelin")),
)

data class CinemaDiscoverItem(
    val imdbId: String,
    val kind: String,
    val title: String,
    val year: String,
    val rating: String,
    val runtime: String,
    val genres: List<String>,
    val description: String,
    val posterUrl: String,
    val backdropUrl: String,
    val cast: List<String>,
)

data class CinemaDiscoverData(
    val genre: String,
    val movies: List<CinemaDiscoverItem> = emptyList(),
    val series: List<CinemaDiscoverItem> = emptyList(),
)

data class CinemaEpisodeMeta(
    val season: Int,
    val episode: Int,
    val name: String,
    val overview: String,
    val thumbnailUrl: String,
)

data class CinemaTitleMeta(
    val imdbId: String,
    val kind: String,
    val title: String,
    val year: String,
    val rating: String,
    val runtime: String,
    val genres: List<String>,
    val description: String,
    val cast: List<String>,
    val posterUrl: String,
    val backdropUrl: String,
    val episodes: Map<Pair<Int, Int>, CinemaEpisodeMeta> = emptyMap(),
)

data class ExternalVideoPick(
    val videoId: String,
    val title: String,
    val channelName: String,
    val channelUrl: String,
    val durationText: String,
    val publishedText: String,
    val thumbUrl: String,
    val watchUrl: String,
)

const val YT_VISIONOS_USER_AGENT =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15"

const val YT_ANDROID_USER_AGENT =
    "com.google.android.youtube/20.10.38 (Linux; U; Android 15) gzip"

const val YT_IOS_USER_AGENT =
    "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"

const val YT_ANDROID_VR_USER_AGENT =
    "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"

const val YT_TV_EMBEDDED_USER_AGENT =
    "Mozilla/5.0 (PlayStation; PlayStation 4/12.00) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Safari/605.1.15"

data class ResolvedAudioStream(
    val videoId: String,
    val streamUrl: String,
    val durationMs: Long,
    val userAgent: String,
    val watchUrl: String,
    val source: String = AudioStreamSource.YOUTUBE.id,
    val isHls: Boolean = false,
    val contentType: String = "audio/mp4",
    val contentLength: Long = -1L,
)

data class AudioStreamResolveOutcome(
    val stream: ResolvedAudioStream? = null,
    val errorMessage: String? = null,
    val networkBlocked: Boolean = false,
)

data class RadioTrackSuggestion(
    val videoId: String,
    val title: String,
    val artist: String,
    val album: String,
    val durationSecs: Int,
    val artUrl: String,
)

data class ResolvedTrackAlbumMeta(
    val album: String = "",
    val albumBrowseId: String = "",
    val artist: String = "",
    val year: String = "",
    val artUrl: String = "",
    val trackNumber: Int? = null,
    val mbid: String = "",
    val dzAlbum: String = "",
)

data class YtmArtistSummary(
    val browseId: String,
    val name: String,
    val subscribers: String = "",
    val artUrl: String = "",
)

data class YtmSongItem(
    val videoId: String,
    val title: String,
    val artist: String,
    val artistBrowseId: String = "",
    val album: String = "",
    val albumBrowseId: String = "",
    val durationText: String = "",
    val durationSecs: Int = 0,
    val playsText: String = "",
    val artUrl: String = "",
)

data class YtmAlbumSummary(
    val browseId: String,
    val title: String,
    val artist: String = "",
    val year: String = "",
    val subtitle: String = "",
    val artUrl: String = "",
)

data class YtmSearchResult(
    val query: String,
    val artists: List<YtmArtistSummary> = emptyList(),
    val songs: List<YtmSongItem> = emptyList(),
    val albums: List<YtmAlbumSummary> = emptyList(),
) {
    val isEmpty: Boolean get() = artists.isEmpty() && songs.isEmpty() && albums.isEmpty()
    val totalCount: Int get() = artists.size + songs.size + albums.size
}

data class YtmArtistPage(
    val browseId: String,
    val name: String,
    val monthlyListeners: String = "",
    val description: String = "",
    val artUrl: String = "",
    val topSongs: List<YtmSongItem> = emptyList(),
    val albums: List<YtmAlbumSummary> = emptyList(),
    val singles: List<YtmAlbumSummary> = emptyList(),
    val relatedArtists: List<YtmArtistSummary> = emptyList(),
    val songsBrowseId: String = "",
    val songsBrowseParams: String = "",
    val albumsBrowseId: String = "",
    val albumsBrowseParams: String = "",
    val singlesBrowseId: String = "",
    val singlesBrowseParams: String = "",
    val radioPlaylistId: String = "",
    val radioParams: String = "",
    val radioVideoId: String = "",
)

data class YtmAlbumPage(
    val browseId: String,
    val title: String,
    val artist: String = "",
    val artistBrowseId: String = "",
    val year: String = "",
    val subtitle: String = "",
    val artUrl: String = "",
    val tracks: List<YtmSongItem> = emptyList(),
)

val CINEMA_GENRES: List<String> = listOf(
    "Popular",
    "Top Rated",
    "Sci-Fi",
    "Drama",
    "Action",
    "Thriller",
    "Comedy",
    "Documentary",
    "Animation",
)

val FEATURED_CREATORS: List<CreatorSuggestion> = listOf(
    CreatorSuggestion(
        id = "youtube:@mkbhd",
        name = "Marques Brownlee",
        handle = "@mkbhd",
        subscribers = "Tech & reviews",
        avatarUrl = "",
        url = "https://www.youtube.com/@mkbhd",
        source = "youtube",
    ),
    CreatorSuggestion(
        id = "youtube:@veritasium",
        name = "Veritasium",
        handle = "@veritasium",
        subscribers = "Science & physics",
        avatarUrl = "",
        url = "https://www.youtube.com/@veritasium",
        source = "youtube",
    ),
    CreatorSuggestion(
        id = "youtube:@kurzgesagt",
        name = "Kurzgesagt",
        handle = "@kurzgesagt",
        subscribers = "Animated explainers",
        avatarUrl = "",
        url = "https://www.youtube.com/@kurzgesagt",
        source = "youtube",
    ),
    CreatorSuggestion(
        id = "youtube:@3blue1brown",
        name = "3Blue1Brown",
        handle = "@3blue1brown",
        subscribers = "Visual math",
        avatarUrl = "",
        url = "https://www.youtube.com/@3blue1brown",
        source = "youtube",
    ),
    CreatorSuggestion(
        id = "youtube:@Nerdwriter1",
        name = "Nerdwriter1",
        handle = "@Nerdwriter1",
        subscribers = "Film & art essays",
        avatarUrl = "",
        url = "https://www.youtube.com/@Nerdwriter1",
        source = "youtube",
    ),
    CreatorSuggestion(
        id = "youtube:@LinusTechTips",
        name = "Linus Tech Tips",
        handle = "@LinusTechTips",
        subscribers = "Hardware & tech",
        avatarUrl = "",
        url = "https://www.youtube.com/@LinusTechTips",
        source = "youtube",
    ),
)

data class PreviewState(
    val activeId: String? = null,
    val loading: Boolean = false,
    val playing: Boolean = false,
    val error: String? = null,
)

/**
 * Wraps Android MediaPlayer for 30-second iTunes song previews inside the Music Discover room.
 */
class MusicPreviewPlayer(
    private val onStartingPreview: () -> Unit,
) {
    private val _state = MutableStateFlow(PreviewState())
    val state: StateFlow<PreviewState> = _state.asStateFlow()

    private var player: MediaPlayer? = null

    @Synchronized
    fun toggle(songId: String, previewUrl: String) {
        if (previewUrl.isBlank()) return
        val cur = _state.value
        if (cur.activeId == songId && (cur.playing || cur.loading)) {
            stop()
            return
        }
        stop()
        onStartingPreview()
        _state.value = PreviewState(activeId = songId, loading = true, playing = false)
        try {
            val mp = MediaPlayer().apply {
                setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                setDataSource(previewUrl)
                setOnPreparedListener { ready ->
                    synchronized(this@MusicPreviewPlayer) {
                        if (player !== ready) {
                            runCatching { ready.release() }
                            return@synchronized
                        }
                        try {
                            ready.start()
                            _state.value = PreviewState(activeId = songId, loading = false, playing = true)
                        } catch (e: Exception) {
                            stop()
                            _state.value = PreviewState(error = e.message ?: "Preview failed to play")
                        }
                    }
                }
                setOnCompletionListener {
                    synchronized(this@MusicPreviewPlayer) {
                        if (player === it) {
                            stop()
                        }
                    }
                }
                setOnErrorListener { mpErr, _, _ ->
                    synchronized(this@MusicPreviewPlayer) {
                        if (player === mpErr) {
                            stop()
                            _state.value = PreviewState(error = "Preview unavailable")
                        }
                    }
                    true
                }
                prepareAsync()
            }
            player = mp
        } catch (e: Exception) {
            stop()
            _state.value = PreviewState(error = e.message ?: "Preview failed")
        }
    }

    @Synchronized
    fun stop() {
        val current = player
        player = null
        if (current != null) {
            runCatching {
                current.setOnPreparedListener(null)
                current.setOnCompletionListener(null)
                current.setOnErrorListener(null)
                if (current.isPlaying) current.stop()
            }
            runCatching { current.reset() }
            runCatching { current.release() }
        }
        if (_state.value.activeId != null || _state.value.loading || _state.value.playing) {
            _state.value = PreviewState()
        }
    }
}

private val IMDB_TT_RE = Regex("^(tt[0-9]+)(?::[a-zA-Z0-9_-]+)*$", RegexOption.IGNORE_CASE)
private val IMDB_ENTRY_RE = Regex("^imdb:(tt[0-9]+)(?::[a-zA-Z0-9_-]+)*$", RegexOption.IGNORE_CASE)

fun extractImdbId(raw: String?): String? {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    val match = IMDB_TT_RE.matchEntire(trimmed) ?: IMDB_ENTRY_RE.matchEntire(trimmed)
    return match?.groupValues?.getOrNull(1)?.lowercase(Locale.ROOT)
}

fun imdbPosterUrl(imdb: String?): String? {
    val tt = extractImdbId(imdb) ?: return null
    ExternalDiscoveryApi.cachedImdbPosterUrl(tt)?.let { return it }
    if (ExternalDiscoveryApi.isFailClosed()) {
        return ExternalDiscoveryApi.localLegacyArtUrl(tt, isBackdrop = false)
    }
    return "https://images.metahub.space/poster/medium/$tt/img"
}

fun imdbBackdropUrl(imdb: String?): String? {
    val tt = extractImdbId(imdb) ?: return null
    ExternalDiscoveryApi.cachedImdbBackdropUrl(tt)?.let { return it }
    if (ExternalDiscoveryApi.isFailClosed()) {
        return ExternalDiscoveryApi.localLegacyArtUrl(tt, isBackdrop = true)
    }
    return "https://images.metahub.space/background/medium/$tt/img"
}

fun imdbHeroBackdropUrl(imdb: String?): String? {
    val tt = extractImdbId(imdb) ?: return null
    ExternalDiscoveryApi.cachedImdbBackdropUrl(tt)?.let { return it }
    if (ExternalDiscoveryApi.isFailClosed()) {
        return ExternalDiscoveryApi.localLegacyArtUrl(tt, isBackdrop = true)
    }
    return "https://images.metahub.space/background/large/$tt/img"
}

fun imdbLogoUrl(imdb: String?): String? {
    val tt = extractImdbId(imdb) ?: return null
    if (ExternalDiscoveryApi.isFailClosed()) {
        return ExternalDiscoveryApi.localLegacyArtUrl(tt, kind = "logo")
    }
    return "https://images.metahub.space/logo/medium/$tt/img"
}

/**
 * Ordered, deduplicated artwork URLs for cinema hero banners so titles whose
 * high-res IMDb backdrop 404s automatically fall back to the standard backdrop
 * or poster instead of rendering an empty black box.
 */
fun resolveCinemaHeroImageCandidates(
    imdbId: String?,
    explicitBackdrop: String = "",
    explicitPoster: String = "",
): List<String> = buildList {
    fun addCandidate(url: String?) {
        val clean = url?.trim().orEmpty()
        if (clean.isNotEmpty() && clean !in this) add(clean)
    }
    addCandidate(explicitBackdrop)
    addCandidate(imdbHeroBackdropUrl(imdbId))
    addCandidate(imdbBackdropUrl(imdbId))
    addCandidate(explicitPoster)
    addCandidate(imdbPosterUrl(imdbId))
}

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
        runCatching { dir.mkdirs() }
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

    fun isLoopbackUrl(rawUrl: String): Boolean {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("http://", ignoreCase = true) && !trimmed.startsWith("https://", ignoreCase = true)) {
            return false
        }
        val host = runCatching { URI(trimmed).host?.lowercase(Locale.ROOT) }.getOrNull() ?: return false
        return host == "127.0.0.1" || host == "localhost" || host == "::1" || host == "[::1]" || host == "peartube.ipc"
    }

    internal fun isVirtualIpcUrl(rawUrl: String): Boolean {
        val trimmed = rawUrl.trim()
        if (!trimmed.startsWith("http://", ignoreCase = true) && !trimmed.startsWith("https://", ignoreCase = true)) {
            return false
        }
        return runCatching { URI(trimmed).host?.lowercase(Locale.ROOT) }.getOrNull() == "peartube.ipc"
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
            runCatching { sock.close() }
        }
        if (socketsToClose.isNotEmpty()) {
            runCatching { attempt.conn.disconnect() }
        } else {
            // Plain HttpURLConnection.disconnect() on OpenJDK acquires MeteredStream.readLock,
            // which can block until readTimeout if another thread is inside input.read().
            clearnetAbortScope.launch { runCatching { attempt.conn.disconnect() } }
        }
    }

    private fun registerClearnetAttempt(conn: HttpURLConnection, parentJob: Job?): ClearnetAttempt? {
        synchronized(clearnetLock) {
            if (failClosedEnforced || ExternalDiscoveryApi.isFailClosed()) {
                runCatching { conn.disconnect() }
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
        private fun checkAllowed() {
            val blocked = synchronized(clearnetLock) {
                failClosedEnforced || ExternalDiscoveryApi.isFailClosed() || attempt.canceled
            }
            if (blocked) {
                throw IOException("Clearnet connection blocked by fail-closed policy")
            }
        }

        private fun trackSocket(sock: Socket): Socket {
            val blocked = synchronized(clearnetLock) {
                if (failClosedEnforced || ExternalDiscoveryApi.isFailClosed() || attempt.canceled) {
                    true
                } else {
                    attempt.sockets.add(sock)
                    false
                }
            }
            if (blocked) {
                runCatching { sock.close() }
                throw IOException("Clearnet connection aborted by fail-closed policy")
            }
            return sock
        }

        override fun getDefaultCipherSuites(): Array<String> = delegate.defaultCipherSuites

        override fun getSupportedCipherSuites(): Array<String> = delegate.supportedCipherSuites

        override fun createSocket(): Socket {
            checkAllowed()
            return trackSocket(delegate.createSocket())
        }

        override fun createSocket(s: Socket, host: String, port: Int, autoClose: Boolean): Socket {
            checkAllowed()
            return trackSocket(delegate.createSocket(s, host, port, autoClose))
        }

        override fun createSocket(host: String, port: Int): Socket {
            checkAllowed()
            return trackSocket(delegate.createSocket(host, port))
        }

        override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket {
            checkAllowed()
            return trackSocket(delegate.createSocket(host, port, localHost, localPort))
        }

        override fun createSocket(host: InetAddress, port: Int): Socket {
            checkAllowed()
            return trackSocket(delegate.createSocket(host, port))
        }

        override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket {
            checkAllowed()
            return trackSocket(delegate.createSocket(address, port, localAddress, localPort))
        }
    }

    private fun registerProxiedJob(job: Job): Boolean {
        synchronized(clearnetLock) {
            if (failClosedEnforced || ExternalDiscoveryApi.isFailClosed()) {
                return false
            }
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
    internal fun clearnetArtUrl(req: ArtGetReq): String? {
        val tt = req.id.substringBefore(':')
        return when (req.kind) {
            "poster" -> "https://images.metahub.space/poster/medium/$tt/img"
            "backdrop" -> "https://images.metahub.space/background/medium/$tt/img"
            "logo" -> "https://images.metahub.space/logo/medium/$tt/img"
            else -> null
        }
    }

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
        loaded?.takeUnless { it.standIn && ExternalDiscoveryApi.isFailClosed() }?.image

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
        filePath: String,
        maxWidthPx: Int = DEFAULT_MAX_WIDTH_PX,
        maxHeightPx: Int = DEFAULT_MAX_HEIGHT_PX,
        opaque: Boolean = true,
    ): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(filePath, bounds)
        val opts = buildDecodeOptions(bounds, maxWidthPx, maxHeightPx, opaque)
        return BitmapFactory.decodeFile(filePath, opts)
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

    internal fun clearNegativeEntry(rawUrl: String) {
        val norm = normalizeImageUrl(rawUrl)
        if (norm.isNotEmpty()) {
            failedUrls.remove(norm)
        }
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
        runCatching { synchronized(cache) { cache.put(key, bitmap) } }
    }

    private fun putAndroidBitmap(key: String, bmp: Bitmap): ImageBitmap {
        val img = bmp.asImageBitmap()
        runCatching { synchronized(cache) { cache.put(key, img) } }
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
        if (ExternalDiscoveryApi.isFailClosed() && !isLoopbackUrl(url)) return null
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
        if (ExternalDiscoveryApi.isFailClosed() && !isLoopbackUrl(url)) return null
        getCachedBitmap(url, maxWidthPx, maxHeightPx)?.let { return it }
        val fetched = fetchAndDecodeBitmap(url, maxWidthPx, maxHeightPx, opaque, legacyCacheUrls) ?: return null
        if (fetched.standIn) return fetched.bitmap.takeUnless { ExternalDiscoveryApi.isFailClosed() }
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
                    val candidateUrl = "$origin$path$query"
                    val legacyFile = File(dir, "${sha256Hex(candidateUrl)}.img")
                    candidates.putIfAbsent(legacyFile.name, legacyFile to true)
                }
            }
        }
        return candidates
    }

    internal fun readDiskBytes(url: String, legacyCacheUrls: List<String> = emptyList()): ByteArray? {
        diskReadHook?.invoke(url)
        val dir = diskCacheDir ?: return null
        val canonical = diskFileFor(url) ?: return null
        val trimmed = url.trim()
        val candidates = buildLegacyDiskCandidates(dir, trimmed, canonical, legacyCacheUrls)
        for ((file, needsMigration) in candidates.values) {
            if (!file.isFile || file.length() <= 0L) continue
            val bytes = runCatching { file.readBytes() }.getOrNull()
            if (bytes != null && bytes.isNotEmpty()) {
                if (needsMigration) {
                    writeDiskAtomic(canonical, bytes)
                }
                return bytes
            }
        }
        return null
    }

    private fun readDisk(
        url: String,
        maxWidthPx: Int,
        maxHeightPx: Int,
        opaque: Boolean,
        legacyCacheUrls: List<String> = emptyList(),
    ): Bitmap? {
        diskReadHook?.invoke(url)
        val dir = diskCacheDir ?: return null
        val canonical = diskFileFor(url) ?: return null
        val trimmed = url.trim()
        val candidates = buildLegacyDiskCandidates(dir, trimmed, canonical, legacyCacheUrls)
        for ((file, needsMigration) in candidates.values) {
            if (!file.isFile || file.length() <= 0L) continue
            val bytes = runCatching { file.readBytes() }.getOrNull() ?: continue
            val bmp = if (bytes.isNotEmpty()) {
                runCatching { decodeSampledBitmap(bytes, maxWidthPx, maxHeightPx, opaque) }.getOrNull()
            } else {
                null
            }
            if (bmp != null) {
                if (needsMigration) {
                    writeDiskAtomic(canonical, bytes)
                }
                return bmp
            }
            runCatching { file.delete() }
        }
        return null
    }

    // Privacy modes can turn on while a fetch runs, so every network hop reads them live.
    private fun blockedNow(url: String): Boolean =
        (failClosedEnforced || ExternalDiscoveryApi.isFailClosed()) && !isLoopbackUrl(url)

    private fun blockedProxiedArtNow(url: String): Boolean =
        (failClosedEnforced || ExternalDiscoveryApi.isFailClosed()) && isClearnetProxiedLocalArt(url)

    private fun failClosedActiveLocked(): Boolean = synchronized(clearnetLock) {
        failClosedEnforced || ExternalDiscoveryApi.isFailClosed()
    }

    private fun resolveEngineArtRequest(ipcArtReq: ArtGetReq, supportsTitleArt: Boolean): ArtGetReq {
        val baseReq = engineArtReq(ipcArtReq, supportsTitleArt)
        if (supportsTitleArt || baseReq.kind == "p2p") return baseReq
        if (ipcArtReq.kind != "poster" && ipcArtReq.kind != "backdrop") return baseReq
        val tt = ipcArtReq.id.substringBefore(':')
        val cachedUrl = when (ipcArtReq.kind) {
            "poster" -> ExternalDiscoveryApi.cachedImdbPosterUrl(tt)
            "backdrop" -> ExternalDiscoveryApi.cachedImdbBackdropUrl(tt)
            else -> null
        } ?: return baseReq
        val parsed = parseIpcArtUrl(cachedUrl) ?: return baseReq
        val hash = when {
            parsed.kind == "p2p" && parsed.id.length == 64 -> parsed.id
            parsed.id.contains(':') -> parsed.id.substringAfter(':').takeIf { it.length == 64 }
            else -> null
        } ?: return baseReq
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
        if (blockedProxiedArtNow(url)) {
            return@withContext null
        }

        // Tier 2.5: Direct HRPC binary artwork fetch for local peer URLs (zero loopback HTTP).
        // When this device holds no P2P bytes for a title's art (`/v1/poster/<tt>` and the like), the clearnet
        // copy loads instead unless privacy modes block it.
        var networkUrl = url
        val ipcArtReq = parseIpcArtUrl(url)
        val isVirtualIpc = isVirtualIpcUrl(url)
        val activeBridge = if (ipcArtReq != null) ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc } else null
        val waitingForIpcBridge = isVirtualIpc && (activeBridge == null || !ActiveEngineBridge.isApiReady())
        if (ipcArtReq != null && activeBridge != null) {
            val isProxiedEngineFetch = isClearnetProxiedLocalArt(url)
            val ipcBytes = if (isProxiedEngineFetch) {
                val proxyJob = Job(coroutineContext[Job])
                if (!registerProxiedJob(proxyJob)) {
                    proxyJob.cancel()
                    return@withContext null
                }
                try {
                    withContext(proxyJob) {
                        val req = resolveEngineArtRequest(ipcArtReq, activeBridge.supportsTitleArt)
                        activeBridge.artGet(req).takeIf { it.found && it.bytes.isNotEmpty() && it.bytes.size <= 5 * 1024 * 1024 }?.bytes
                    }
                } catch (e: CancellationException) {
                    if (!coroutineContext.isActive) throw e
                    return@withContext null
                } catch (_: Exception) {
                    null
                } finally {
                    unregisterProxiedJob(proxyJob)
                    proxyJob.cancel()
                }
            } else {
                try {
                    val req = resolveEngineArtRequest(ipcArtReq, activeBridge.supportsTitleArt)
                    activeBridge.artGet(req).takeIf { it.found && it.bytes.isNotEmpty() && it.bytes.size <= 5 * 1024 * 1024 }?.bytes
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    null
                }
            }
            if (ipcBytes != null) {
                // Re-check fail-closed after an in-flight engine proxy discover/provider fetch completes
                // so a privacy toggle mid-flight never writes or returns proxied clearnet bytes.
                if (blockedProxiedArtNow(url)) {
                    return@withContext null
                }
                val decoded = runCatching { decodeSampledBitmap(ipcBytes, maxWidthPx, maxHeightPx, opaque) }.getOrNull()
                if (blockedProxiedArtNow(url)) {
                    return@withContext null
                }
                if (decoded != null) {
                    failedUrls.remove(url)
                    writeDiskAtomic(diskFile, ipcBytes)
                } else {
                    failedUrls[url] = System.currentTimeMillis()
                }
                return@withContext decoded?.let { Fetched(it, standIn = false) }
            }
            val fallback = clearnetArtUrl(ipcArtReq)?.takeUnless { blockedNow(it) }
            if (fallback == null) {
                if (!waitingForIpcBridge) {
                    failedUrls[url] = System.currentTimeMillis()
                }
                return@withContext null
            }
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
                if (!isAllowedUrl(currentUrl)) return@withContext null
                if (blockedNow(currentUrl)) return@withContext null
                if (blockedProxiedArtNow(url) || blockedProxiedArtNow(currentUrl)) {
                    return@withContext null
                }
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
                conn?.let { runCatching { it.disconnect() } }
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
                    if (isClearnetHop) {
                        ExternalDiscoveryApi.clearnetRequestHook?.invoke(currentUrl)
                    }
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
                } else if (blockedNow(currentUrl) || blockedProxiedArtNow(url) || blockedProxiedArtNow(currentUrl)) {
                    return@withContext null
                }
                val code = runAbortableForAttempt(registeredClearnetAttempt) { opened.responseCode }
                    ?: return@withContext null
                if (requiresFailClosedAbort && (registeredClearnetAttempt?.canceled == true || failClosedActiveLocked())) {
                    registeredClearnetAttempt?.let(::abortClearnetAttempt) ?: runCatching { opened.disconnect() }
                    return@withContext null
                }
                if (code in 300..399) {
                    val location = opened.getHeaderField("Location")?.trim().orEmpty()
                    if (location.isEmpty() || redirects >= 5) {
                        if (!waitingForIpcBridge) failedUrls[url] = System.currentTimeMillis()
                        return@withContext null
                    }
                    val resolvedNext = runCatching { URL(URL(currentUrl), location).toString() }.getOrNull()
                    if (resolvedNext.isNullOrBlank()) {
                        if (!waitingForIpcBridge) failedUrls[url] = System.currentTimeMillis()
                        return@withContext null
                    }
                    val nextUrl = normalizeImageUrl(resolvedNext)
                    if (blockedNow(nextUrl)) {
                        if (!waitingForIpcBridge) failedUrls[url] = System.currentTimeMillis()
                        return@withContext null
                    }
                    if (!isAllowedUrl(nextUrl)) {
                        if (!waitingForIpcBridge) failedUrls[url] = System.currentTimeMillis()
                        return@withContext null
                    }
                    currentUrl = nextUrl
                    redirects++
                    continue
                }
                if (code !in 200..299) {
                    if (!waitingForIpcBridge) failedUrls[url] = System.currentTimeMillis()
                    return@withContext null
                }
                break
            }
            val activeConn = conn ?: return@withContext null
            val finalUrl = if (connectionFactoryForTesting != null) {
                currentUrl
            } else {
                activeConn.url?.toString().orEmpty().ifEmpty { currentUrl }
            }
            if (!isAllowedUrl(finalUrl)) return@withContext null
            if (blockedNow(finalUrl) || blockedProxiedArtNow(url) || blockedProxiedArtNow(finalUrl)) {
                return@withContext null
            }
            val bytes = runAbortableForAttempt(registeredClearnetAttempt) {
                activeConn.inputStream.use { input ->
                    val out = ByteArrayOutputStream()
                    val buf = ByteArray(16 * 1024)
                    var total = 0
                    while (true) {
                        if (registeredClearnetAttempt?.canceled == true ||
                            blockedNow(finalUrl) ||
                            blockedProxiedArtNow(url) ||
                            blockedProxiedArtNow(finalUrl)
                        ) {
                            return@runAbortableForAttempt null
                        }
                        val n = input.read(buf)
                        if (n < 0) break
                        if (registeredClearnetAttempt?.canceled == true ||
                            blockedNow(finalUrl) ||
                            blockedProxiedArtNow(url) ||
                            blockedProxiedArtNow(finalUrl)
                        ) {
                            return@runAbortableForAttempt null
                        }
                        total += n
                        if (total > 5 * 1024 * 1024) return@runAbortableForAttempt null
                        out.write(buf, 0, n)
                    }
                    out.toByteArray()
                }
            } ?: return@withContext null
            if (blockedNow(finalUrl) || blockedProxiedArtNow(url) || blockedProxiedArtNow(finalUrl)) {
                return@withContext null
            }
            val decoded = decodeSampledBitmap(bytes, maxWidthPx, maxHeightPx, opaque)
            if (blockedNow(finalUrl) || blockedProxiedArtNow(url) || blockedProxiedArtNow(finalUrl)) {
                return@withContext null
            }
            if (decoded != null) {
                failedUrls.remove(url)
                writeDiskAtomic(diskFileFor(diskCacheUrl(url, finalUrl)), bytes)
                if (!blockedNow(finalUrl) && !isLoopbackUrl(finalUrl)) {
                    ExternalDiscoveryApi.writeThroughArtBytes(finalUrl, bytes, decoded)
                }
            } else if (!waitingForIpcBridge) {
                failedUrls[url] = System.currentTimeMillis()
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
                runCatching { conn?.disconnect() }
            }
        }
    }

    internal fun diskFileFor(url: String): File? {
        val dir = diskCacheDir ?: return null
        return File(dir, "${sha256Hex(diskCacheKey(url))}.img")
    }

    internal fun writeDiskAtomic(target: File?, bytes: ByteArray) {
        val file = target ?: return
        val dir = file.parentFile ?: return
        var tmp: File? = null
        runCatching {
            if (!dir.exists()) dir.mkdirs()
            val created = File.createTempFile("${file.name}.", ".tmp", dir)
            tmp = created
            created.writeBytes(bytes)
            if (!created.renameTo(file)) {
                runCatching { created.delete() }
            }
            if (diskWriteCounter.incrementAndGet() % PRUNE_EVERY_N_WRITES == 0) {
                pruneDiskCacheIfNeeded(dir)
            }
        }.onFailure {
            tmp?.let { runCatching { it.delete() } }
        }
    }

    private fun pruneDiskCacheIfNeeded(dir: File) {
        val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".img") } ?: return
        if (files.size <= MAX_DISK_FILES) return
        files.sortBy { it.lastModified() }
        val toRemove = files.size - (MAX_DISK_FILES - 40)
        for (i in 0 until toRemove.coerceAtMost(files.size)) {
            runCatching { files[i].delete() }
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

    private val HEX_CHARS = "0123456789abcdef".toCharArray()

    private fun normalizeImageUrl(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.startsWith("//")) "https:$trimmed" else trimmed
    }
}

/**
 * Pure Kotlin HttpURLConnection + org.json client for YouTube creator typeahead and Apple iTunes music discovery.
 */
object ExternalDiscoveryApi {
    private const val CONNECT_TIMEOUT_MS = 5_000
    private const val READ_TIMEOUT_MS = 7_000
    internal const val RESOLVE_AUDIO_TIMEOUT_MS = 15_000L
    private const val VISITOR_DATA_CONNECT_TIMEOUT_MS = 3_000
    private const val VISITOR_DATA_READ_TIMEOUT_MS = 3_500
    private const val AUDIO_PLAYER_CONNECT_TIMEOUT_MS = 4_000
    private const val AUDIO_PLAYER_READ_TIMEOUT_MS = 4_500
    internal const val MAX_HTTP_THREADS = 12
    private val httpExecutor = ThreadPoolExecutor(
        MAX_HTTP_THREADS,
        MAX_HTTP_THREADS,
        60L,
        TimeUnit.SECONDS,
        LinkedBlockingQueue(),
    ) { runnable ->
        Thread(runnable, "PearTubeDiscoverHttp").apply { isDaemon = true }
    }.apply {
        allowCoreThreadTimeOut(true)
    }
    const val USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    private const val YT_CONSENT_COOKIE = "CONSENT=YES+cb.20210328-17-p0.en+FX+417"
    private val HANDLE_RE = Regex("^[A-Za-z0-9._-]{2,40}$")
    private val ARTWORK_SIZE_RE = Regex("/\\d+x\\d+bb(\\.[a-zA-Z0-9]+)$")
    private val ARTIST_SPLIT_RE = Regex(
        "\\s*(?:,|&|\\band\\b|\\bfeat\\.?|\\bft\\.?|\\bfeaturing\\b|\\bwith\\b|\\bx\\b)\\s*",
        RegexOption.IGNORE_CASE,
    )
    private val YEAR_FOUR_RE = Regex("(19|20)[0-9]{2}")
    private val RUNTIME_MINS_RE = Regex("^([0-9]+)\\s*(?:min|mins|m)\\b", RegexOption.IGNORE_CASE)
    private val TITLE_STRIP_EP_RE = Regex("\\s+S[0-9]+E[0-9]+$", RegexOption.IGNORE_CASE)
    private val TITLE_STRIP_PAREN_YEAR_RE = Regex("\\s+\\((19|20)[0-9]{2}\\)$")
    private val albumArtUrlCache = ConcurrentHashMap<String, String>()
    private val albumArtNegativeCache = ConcurrentHashMap<String, Long>()
    private val albumArtInFlight = ConcurrentHashMap<String, CompletableDeferred<String?>>()
    private val trackAlbumMetaCache = ConcurrentHashMap<String, Pair<Long, ResolvedTrackAlbumMeta>>()
    private val titleImdbCache = ConcurrentHashMap<String, String>()
    private val titleMetaCache = ConcurrentHashMap<String, CinemaTitleMeta>()
    private val imdbPosterUrlCache = ConcurrentHashMap<String, String>()
    private val imdbBackdropUrlCache = ConcurrentHashMap<String, String>()
    private val imdbP2pMissCache = ConcurrentHashMap<String, Long>()
    private val cinemaDiscoverCache = ConcurrentHashMap<String, CinemaDiscoverData>()
    private val externalVideosCache = ConcurrentHashMap<String, Pair<Long, List<ExternalVideoPick>>>()
    private val resolvedAudioCache = ConcurrentHashMap<String, Pair<Long, ResolvedAudioStream>>()
    private val radioNextCache = ConcurrentHashMap<String, Pair<Long, List<RadioTrackSuggestion>>>()
    private val ytmSearchCache = ConcurrentHashMap<String, Pair<Long, YtmSearchResult>>()
    private val ytmArtistCache = ConcurrentHashMap<String, Pair<Long, YtmArtistPage>>()
    private val ytmArtistSongsCache = ConcurrentHashMap<String, Pair<Long, List<YtmSongItem>>>()
    private val ytmArtistReleasesCache = ConcurrentHashMap<String, Pair<Long, List<YtmAlbumSummary>>>()
    private val ytmAlbumCache = ConcurrentHashMap<String, Pair<Long, YtmAlbumPage>>()
    private val VISITOR_DATA_RE = Regex("\"VISITOR_DATA\"\\s*:\\s*\"([^\"]+)\"")
    private val SW_VISITOR_DATA_RE = Regex("\"(Cg[A-Za-z0-9_%=-]{100,})\"")
    private val YT_THUMB_SIZE_RE = Regex("=w\\d+-h\\d+[^&\\s]*$")
    private val DURATION_MMSS_RE = Regex("^\\d{1,2}:\\d{2}(?::\\d{2})?$")
    @Volatile private var cachedVisitorData: Pair<Long, String>? = null
    private val swVisitorDataInFlight = AtomicReference<CompletableDeferred<String>?>(null)
    @Volatile private var cachedFeaturedCreators: List<CreatorSuggestion>? = null
    @Volatile private var localApiBaseUrl: String? = null
    @Volatile private var failClosedMeta: Boolean = false
    @Volatile internal var clearnetRequestHook: ((String) -> Unit)? = null
    private val _localMetaEpoch = MutableStateFlow(0)
    val localMetaEpoch: StateFlow<Int> = _localMetaEpoch.asStateFlow()
    private val localMetaClient = LoopbackApi { localApiBaseUrl }
    private val metaWritebackScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val metaWritebackChannel = Channel<JSONObject>(capacity = 64)
    private val metaWritebackSeen = ConcurrentHashMap.newKeySet<String>()
    private val METAHUB_ART_URL_RE = Regex(
        "^https://images\\.metahub\\.space/(poster|background)/[^/]+/(tt[0-9]{5,10})/img(?:\\?.*)?$",
        RegexOption.IGNORE_CASE,
    )
    private const val MAX_META_WRITEBACK_ART_BYTES = 256 * 1024

    init {
        metaWritebackScope.launch {
            for (payload in metaWritebackChannel) {
                runCatching { localMetaClient.postMetaCache(payload) }
            }
        }
    }
    private const val CINEMA_DISCOVER_DISK_TTL_MS = 30 * 60_000L
    private const val EXTERNAL_VIDEOS_TTL_MS = 15 * 60_000L
    private const val RESOLVED_AUDIO_TTL_MS = 30 * 60_000L
    private const val RADIO_NEXT_TTL_MS = 15 * 60_000L
    private const val YTM_CACHE_TTL_MS = 15 * 60_000L
    private const val YTM_SEARCH_SONGS_PARAMS = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D"
    private const val YTM_SEARCH_ARTISTS_PARAMS = "EgWKAQIgAWoKEAkQBRAKEAMQBA%3D%3D"
    private const val VISITOR_DATA_TTL_MS = 15 * 60_000L
    private const val P2P_MISS_TTL_MS = 2 * 60_000L

    private fun rebaseP2pArtHashCache(
        cache: ConcurrentHashMap<String, String>,
        kind: String,
        newBase: String?,
    ) {
        val preserved = HashMap<String, String>()
        for ((tt, existingUrl) in cache.entries) {
            val req = parseIpcArtUrl(existingUrl) ?: continue
            val hash = when {
                req.kind == "p2p" && req.id.length == 64 -> req.id
                req.id.contains(':') -> req.id.substringAfter(':').takeIf { it.length == 64 }
                else -> null
            } ?: continue
            preserved[tt] = if (newBase.isNullOrEmpty()) {
                "/v1/$kind/$tt?hash=$hash"
            } else {
                "$newBase/v1/$kind/$tt?hash=$hash"
            }
        }
        cache.clear()
        cache.putAll(preserved)
    }

    /**
     * Thread-safe runtime configuration for P2P-first metadata & fail-closed privacy mode.
     * Updated by [AppModel] whenever the loopback API URL, Private Routing, or P2P-only toggle changes.
     */
    fun configureLocalMeta(apiBaseUrl: String?, failClosed: Boolean) {
        val normalized = apiBaseUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() }
        val changed = localApiBaseUrl != normalized || failClosedMeta != failClosed
        localApiBaseUrl = normalized
        failClosedMeta = failClosed
        ExternalImageCache.updateFailClosedPolicy(failClosed)
        ActiveEngineBridge.setApiReady(normalized != null)
        if (normalized != null) {
            ExternalImageCache.rememberLoopbackOrigin(normalized)
        }
        if (changed) {
            titleMetaCache.clear()
            cinemaDiscoverCache.clear()
            titleImdbCache.clear()
            // Preserve verified 64-hex P2P art hashes across origin, null-restart, and privacy transitions so pinned
            // Rust ABI v2 can still resolve locally held P2P artwork in private mode, while dropping clearnet URLs.
            rebaseP2pArtHashCache(imdbPosterUrlCache, "poster", normalized)
            rebaseP2pArtHashCache(imdbBackdropUrlCache, "backdrop", normalized)
            imdbP2pMissCache.clear()
            albumArtNegativeCache.clear()
            ytmSearchCache.clear()
            ytmArtistCache.clear()
            ytmArtistSongsCache.clear()
            ytmArtistReleasesCache.clear()
            ytmAlbumCache.clear()
            trackAlbumMetaCache.clear()
            metaWritebackSeen.clear()
            ExternalImageCache.clearNegativeCache()
            _localMetaEpoch.value = _localMetaEpoch.value + 1
        }
    }

    internal fun clearImdbArtUrlCachesForTesting() {
        imdbPosterUrlCache.clear()
        imdbBackdropUrlCache.clear()
    }

    fun isFailClosed(): Boolean = failClosedMeta

    fun currentLocalApiBaseUrl(): String? = localApiBaseUrl

    private fun resolveCachedImdbArtUrl(raw: String?): String? {
        val clean = raw?.trim().orEmpty()
        if (clean.isEmpty()) return null
        if (!clean.startsWith("/")) return clean
        val base = localApiBaseUrl
            ?: if (ActiveEngineBridge.current()?.isBinaryRpc == true) "http://peartube.ipc" else return null
        return "$base$clean"
    }

    fun cachedImdbPosterUrl(tt: String): String? = resolveCachedImdbArtUrl(imdbPosterUrlCache[tt])

    fun cachedImdbBackdropUrl(tt: String): String? = resolveCachedImdbArtUrl(imdbBackdropUrlCache[tt])

    internal fun localLegacyArtUrl(tt: String, isBackdrop: Boolean): String? =
        localLegacyArtUrl(tt, kind = if (isBackdrop) "backdrop" else "poster")

    internal fun localLegacyArtUrl(tt: String, kind: String): String? {
        val base = localApiBaseUrl ?: return null
        return "$base/v1/$kind/$tt"
    }

    private fun resolveLocalArtUrl(rawPath: String?, hashFallback: String = ""): String {
        val base = localApiBaseUrl
            ?: if (ActiveEngineBridge.current()?.isBinaryRpc == true) "http://peartube.ipc" else return ""
        val path = rawPath?.trim().orEmpty().ifBlank {
            if (hashFallback.length == 64) "/v1/art/$hashFallback" else ""
        }
        if (path.isEmpty()) return ""
        return resolveLoopbackThumbUrl(base, path).orEmpty()
    }

    private fun rememberCardArtAndThumb(card: MetaCard, posterUrl: String, backdropUrl: String) {
        val tt = extractImdbId(card.id)
        if (tt != null) {
            if (posterUrl.isNotBlank()) imdbPosterUrlCache[tt] = posterUrl
            if (backdropUrl.isNotBlank()) imdbBackdropUrlCache[tt] = backdropUrl
        }
        if (card.thumbHash.isNotBlank()) {
            ThumbHash.rememberThumbHash(card.id, card.thumbHash)
            if (tt != null) {
                ThumbHash.rememberThumbHash("imdb:$tt", card.thumbHash)
                ThumbHash.rememberThumbHash(tt, card.thumbHash)
            }
            if (posterUrl.isNotBlank()) ThumbHash.rememberThumbHash(posterUrl, card.thumbHash)
            if (backdropUrl.isNotBlank()) ThumbHash.rememberThumbHash(backdropUrl, card.thumbHash)
        }
    }

    private fun canWriteThroughLocalMeta(): Boolean {
        if (failClosedMeta) return false
        return localApiBaseUrl != null || ActiveEngineBridge.current()?.isBinaryRpc == true
    }

    private fun enqueueMetaWriteback(dedupKey: String, payload: JSONObject) {
        if (!canWriteThroughLocalMeta()) return
        if (metaWritebackSeen.contains(dedupKey)) return
        if (metaWritebackChannel.trySend(payload).isSuccess) {
            if (metaWritebackSeen.size >= 1024) metaWritebackSeen.clear()
            metaWritebackSeen.add(dedupKey)
        }
    }

    internal fun parseMetahubArtUrl(url: String): Pair<String, Boolean>? {
        val m = METAHUB_ART_URL_RE.matchEntire(url.trim()) ?: return null
        val slot = m.groupValues[1].lowercase(Locale.ROOT)
        val tt = m.groupValues[2].lowercase(Locale.ROOT)
        return tt to (slot == "background")
    }

    private fun parseMetaYear(raw: String): Int =
        YEAR_FOUR_RE.find(raw)?.value?.toIntOrNull() ?: 0

    private fun parseMetaRatingX10(raw: String): Int {
        val v = raw.trim().toDoubleOrNull() ?: return 0
        if (!v.isFinite() || v <= 0.0) return 0
        return Math.round(v * 10.0).toInt().coerceIn(1, 100)
    }

    private fun parseMetaRuntimeMin(raw: String): Int {
        val m = Regex("(\\d+)").find(raw) ?: return 0
        val n = m.groupValues[1].toIntOrNull() ?: return 0
        return n.coerceIn(0, 0xffff)
    }

    internal fun buildMetaCardCachePayload(item: CinemaDiscoverItem): JSONObject? {
        val tt = extractImdbId(item.imdbId) ?: return null
        val title = item.title.trim()
        if (title.isEmpty()) return null
        return JSONObject().apply {
            put("id", "imdb:$tt")
            put("kind", if (item.kind.equals("series", ignoreCase = true)) "series" else "movie")
            put("title", title)
            val year = parseMetaYear(item.year)
            if (year > 0) put("year", year)
            val ratingX10 = parseMetaRatingX10(item.rating)
            if (ratingX10 > 0) put("ratingX10", ratingX10)
            val runtimeMin = parseMetaRuntimeMin(item.runtime)
            if (runtimeMin > 0) put("runtimeMin", runtimeMin)
            if (item.genres.isNotEmpty()) put("genres", JSONArray(item.genres.take(16)))
        }
    }

    internal fun buildMetaDetailCachePayload(meta: CinemaTitleMeta): JSONObject? {
        val tt = extractImdbId(meta.imdbId) ?: return null
        val title = meta.title.trim()
        if (title.isEmpty()) return null
        val itemsArr = JSONArray()
        meta.episodes.values
            .sortedWith(compareBy<CinemaEpisodeMeta> { it.season }.thenBy { it.episode })
            .take(512)
            .forEach { ep ->
                if (ep.season >= 0 && ep.episode > 0) {
                    val sPad = ep.season.toString().padStart(2, '0')
                    val ePad = ep.episode.toString().padStart(2, '0')
                    itemsArr.put(
                        JSONObject().apply {
                            put("label", ep.name.ifBlank { "Episode ${ep.episode}" })
                            put("subId", "imdb:$tt:s${sPad}e${ePad}")
                            put("season", ep.season)
                            put("number", ep.episode)
                            put("runtimeMin", 0)
                        },
                    )
                }
            }
        val detailObj = JSONObject().apply {
            put("synopsis", meta.description)
            put("cast", JSONArray(meta.cast.take(64)))
            put("directors", JSONArray())
            put("tags", JSONArray(meta.genres.take(32)))
            put("items", itemsArr)
            put(
                "externalIds",
                JSONArray().put(
                    JSONObject().put("key", "imdb").put("value", tt),
                ),
            )
        }
        return JSONObject().apply {
            put("id", "imdb:$tt")
            put("kind", if (meta.kind.equals("series", ignoreCase = true)) "series" else "movie")
            put("title", title)
            val year = parseMetaYear(meta.year)
            if (year > 0) put("year", year)
            val ratingX10 = parseMetaRatingX10(meta.rating)
            if (ratingX10 > 0) put("ratingX10", ratingX10)
            val runtimeMin = parseMetaRuntimeMin(meta.runtime)
            if (runtimeMin > 0) put("runtimeMin", runtimeMin)
            if (meta.genres.isNotEmpty()) put("genres", JSONArray(meta.genres.take(16)))
            put("detail", detailObj)
        }
    }

    internal fun writeThroughTitleMeta(meta: CinemaTitleMeta) {
        if (!canWriteThroughLocalMeta()) return
        val payload = buildMetaDetailCachePayload(meta) ?: return
        val tt = extractImdbId(meta.imdbId) ?: return
        enqueueMetaWriteback("detail:$tt", payload)
    }

    internal fun writeThroughDiscoverItems(items: List<CinemaDiscoverItem>) {
        if (!canWriteThroughLocalMeta()) return
        for (item in items.take(40)) {
            val tt = extractImdbId(item.imdbId) ?: continue
            val payload = buildMetaCardCachePayload(item) ?: continue
            enqueueMetaWriteback("card:$tt", payload)
        }
    }

    internal fun writeThroughArtBytes(url: String, rawBytes: ByteArray, decoded: Bitmap) {
        if (!canWriteThroughLocalMeta()) return
        val (tt, isBackdrop) = parseMetahubArtUrl(url) ?: return
        val slot = if (isBackdrop) "backdrop" else "poster"
        val dedupKey = "art:$tt:$slot"
        if (metaWritebackSeen.contains(dedupKey)) return
        val outBytes = if (rawBytes.size in 1..MAX_META_WRITEBACK_ART_BYTES) {
            rawBytes
        } else {
            val baos = ByteArrayOutputStream()
            val ok = runCatching { decoded.compress(Bitmap.CompressFormat.JPEG, 82, baos) }.getOrDefault(false)
            if (!ok) return
            val compressed = baos.toByteArray()
            if (compressed.isEmpty() || compressed.size > MAX_META_WRITEBACK_ART_BYTES) return
            compressed
        }
        val b64 = Base64.getEncoder().encodeToString(outBytes)
        val payload = JSONObject().apply {
            put("id", "imdb:$tt")
            put(if (isBackdrop) "backdropBase64" else "posterBase64", b64)
        }
        enqueueMetaWriteback(dedupKey, payload)
    }

    /**
     * Resolves an IMDb poster URL P2P-first (populating cached ThumbHash + local `/v1/art/:hash`),
     * honoring fail-closed privacy mode.
     */
    suspend fun resolveImdbPosterUrl(imdb: String?): String? = withContext(Dispatchers.IO) {
        val tt = extractImdbId(imdb) ?: return@withContext null
        cachedImdbPosterUrl(tt)?.let { return@withContext it }
        if (localApiBaseUrl != null) {
            val missedAt = imdbP2pMissCache[tt]
            if (missedAt == null || System.currentTimeMillis() - missedAt >= P2P_MISS_TTL_MS) {
                val card = localMetaClient.getMetaCard("imdb:$tt")
                if (card != null) {
                    val posterUrl = resolveLocalArtUrl(card.posterUrl, card.posterHash)
                    val backdropUrl = resolveLocalArtUrl(card.backdropUrl, card.backdropHash)
                    rememberCardArtAndThumb(card, posterUrl, backdropUrl)
                    imdbP2pMissCache.remove(tt)
                    if (posterUrl.isNotBlank()) return@withContext posterUrl
                } else {
                    imdbP2pMissCache[tt] = System.currentTimeMillis()
                }
            }
        }
        if (failClosedMeta) return@withContext null
        "https://images.metahub.space/poster/medium/$tt/img"
    }

    /**
     * Resolves an IMDb backdrop & poster fallback URL P2P-first (populating cached ThumbHash + local `/v1/art/:hash`),
     * honoring fail-closed privacy mode.
     */
    suspend fun resolveImdbArtUrls(imdb: String?): Pair<String?, String?> = withContext(Dispatchers.IO) {
        val tt = extractImdbId(imdb) ?: return@withContext (null to null)
        val cachedBackdrop = cachedImdbBackdropUrl(tt)
        val cachedPoster = cachedImdbPosterUrl(tt)
        if (cachedBackdrop != null || cachedPoster != null) {
            return@withContext (cachedBackdrop to cachedPoster)
        }
        if (localApiBaseUrl != null) {
            val missedAt = imdbP2pMissCache[tt]
            if (missedAt == null || System.currentTimeMillis() - missedAt >= P2P_MISS_TTL_MS) {
                val card = localMetaClient.getMetaCard("imdb:$tt")
                if (card != null) {
                    val posterUrl = resolveLocalArtUrl(card.posterUrl, card.posterHash)
                    val backdropUrl = resolveLocalArtUrl(card.backdropUrl, card.backdropHash)
                    rememberCardArtAndThumb(card, posterUrl, backdropUrl)
                    imdbP2pMissCache.remove(tt)
                    if (backdropUrl.isNotBlank() || posterUrl.isNotBlank()) {
                        return@withContext (backdropUrl.ifBlank { null } to posterUrl.ifBlank { null })
                    }
                } else {
                    imdbP2pMissCache[tt] = System.currentTimeMillis()
                }
            }
        }
        if (failClosedMeta) return@withContext (null to null)
        "https://images.metahub.space/background/medium/$tt/img" to "https://images.metahub.space/poster/medium/$tt/img"
    }

    fun cachedTitleImdb(title: String, isSeries: Boolean): String? {
        val key = titleImdbCacheKey(title, isSeries) ?: return null
        return titleImdbCache[key]?.takeIf { it.isNotEmpty() }
    }

    fun cachedTitleMeta(imdb: String?, isSeries: Boolean): CinemaTitleMeta? {
        val tt = extractImdbId(imdb) ?: return null
        val kind = if (isSeries) "series" else "movie"
        return titleMetaCache["$kind:$tt"]
    }

    suspend fun resolveTitleImdb(title: String, isSeries: Boolean): String? = withContext(Dispatchers.IO) {
        val cleanTitle = cleanLookupTitle(title)
        val key = titleImdbCacheKey(cleanTitle, isSeries) ?: return@withContext null
        titleImdbCache[key]?.let { cached ->
            return@withContext cached.takeIf { it.isNotEmpty() }
        }
        val kind = if (isSeries) "series" else "movie"

        // Step 1: P2P metadata search first
        if (localApiBaseUrl != null) {
            val hits = localMetaClient.searchMeta(kind = kind, query = cleanTitle, limit = 8)
            val targetFold = fold(cleanTitle)
            val best = hits.firstOrNull { extractImdbId(it.id) != null && fold(it.title) == targetFold }
                ?: hits.firstOrNull { extractImdbId(it.id) != null }
            val tt = best?.let { extractImdbId(it.id) }
            if (tt != null) {
                val posterUrl = resolveLocalArtUrl(best.posterUrl, best.posterHash)
                if (posterUrl.isNotBlank()) imdbPosterUrlCache[tt] = posterUrl
                if (best.thumbHash.isNotBlank()) {
                    ThumbHash.rememberThumbHash("imdb:$tt", best.thumbHash)
                    ThumbHash.rememberThumbHash(tt, best.thumbHash)
                    if (posterUrl.isNotBlank()) ThumbHash.rememberThumbHash(posterUrl, best.thumbHash)
                }
                titleImdbCache[key] = tt
                return@withContext tt
            }
        }

        // Step 2: Fail closed when Private Routing or P2P-only metadata is active
        if (failClosedMeta) return@withContext null

        val diskDir = ExternalImageCache.diskDirectory()
        val idFile = diskDir?.let { File(it, "imdb_${ExternalImageCache.sha256Hex(key)}.id") }
        if (idFile != null && idFile.isFile) {
            val saved = runCatching { idFile.readText(Charsets.UTF_8).trim() }.getOrNull()
            if (saved != null) {
                titleImdbCache[key] = saved
                return@withContext saved.takeIf { it.isNotEmpty() }
            }
        }
        val encoded = URLEncoder.encode(cleanTitle, "UTF-8").replace("+", "%20")
        val body = httpGetText(
            url = "https://v3-cinemeta.strem.io/catalog/$kind/top/search=$encoded.json",
            headers = mapOf("Accept" to "application/json"),
        ) ?: return@withContext null

        val resolved = parseCinemetaSearchBestImdb(body, cleanTitle).orEmpty()
        titleImdbCache[key] = resolved
        if (idFile != null) {
            runCatching {
                idFile.parentFile?.mkdirs()
                idFile.writeText(resolved, Charsets.UTF_8)
            }
        }
        resolved.takeIf { it.isNotEmpty() }
    }

    suspend fun loadTitleMeta(imdb: String?, isSeries: Boolean): CinemaTitleMeta? = withContext(Dispatchers.IO) {
        val tt = extractImdbId(imdb) ?: return@withContext null
        val kind = if (isSeries) "series" else "movie"
        val cacheKey = "$kind:$tt"
        titleMetaCache[cacheKey]?.let { return@withContext it }

        // Step 1: Query local P2P metadata card & detail first
        if (localApiBaseUrl != null) {
            val canonicalId = "imdb:$tt"
            val (card, detail) = coroutineScope {
                val c = async { localMetaClient.getMetaCard(canonicalId) }
                val d = async { localMetaClient.getMetaDetail(canonicalId) }
                c.await() to d.await()
            }
            if (card != null || detail != null) {
                val posterUrl = resolveLocalArtUrl(card?.posterUrl, card?.posterHash.orEmpty())
                    .ifBlank { if (failClosedMeta) "" else "https://images.metahub.space/poster/medium/$tt/img" }
                val backdropUrl = resolveLocalArtUrl(detail?.backdropUrl ?: card?.backdropUrl, detail?.backdropHash?.ifBlank { card?.backdropHash.orEmpty() } ?: card?.backdropHash.orEmpty())
                    .ifBlank { if (failClosedMeta) "" else "https://images.metahub.space/background/medium/$tt/img" }
                if (card != null) {
                    rememberCardArtAndThumb(card, posterUrl, backdropUrl)
                } else if (backdropUrl.isNotBlank()) {
                    imdbBackdropUrlCache[tt] = backdropUrl
                }
                val episodes = LinkedHashMap<Pair<Int, Int>, CinemaEpisodeMeta>()
                for (item in detail?.items.orEmpty()) {
                    val s = item.season ?: continue
                    val e = item.number ?: continue
                    if (s <= 0 || e <= 0) continue
                    episodes[s to e] = CinemaEpisodeMeta(
                        season = s,
                        episode = e,
                        name = item.label,
                        overview = "",
                        thumbnailUrl = if (failClosedMeta) "" else "https://episodes.metahub.space/$tt/$s/$e/w780.jpg",
                    )
                }
                val rating = card?.ratingX10?.let { "%.1f".format(Locale.ROOT, it / 10.0) }.orEmpty()
                val runtime = card?.runtimeMin?.let { formatCinemaRuntime("$it min") }.orEmpty()
                val meta = CinemaTitleMeta(
                    imdbId = tt,
                    kind = card?.kind?.takeIf { it.isNotBlank() } ?: kind,
                    title = card?.title.orEmpty(),
                    year = card?.year?.toString().orEmpty(),
                    rating = rating,
                    runtime = runtime,
                    genres = card?.genres.orEmpty(),
                    description = detail?.synopsis?.ifBlank { card?.subtitle.orEmpty() } ?: card?.subtitle.orEmpty(),
                    cast = detail?.cast.orEmpty(),
                    posterUrl = posterUrl,
                    backdropUrl = backdropUrl,
                    episodes = episodes,
                )
                titleMetaCache[cacheKey] = meta
                return@withContext meta
            }
        }

        // Step 2: Privacy fail-closed — zero clearnet Cinemeta/Metahub calls
        if (failClosedMeta) return@withContext null

        // Step 3: Clearnet fallback (disk cache + Cinemeta)
        val diskDir = ExternalImageCache.diskDirectory()
        val metaFile = diskDir?.let { File(it, "meta_${kind}_${tt}.json") }
        if (metaFile != null && metaFile.isFile && metaFile.length() > 0L) {
            val savedText = runCatching { metaFile.readText(Charsets.UTF_8) }.getOrNull()
            val fromDisk = savedText?.let { parseCinemetaTitleMeta(it, tt, kind) }
            if (fromDisk != null) {
                titleMetaCache[cacheKey] = fromDisk
                writeThroughTitleMeta(fromDisk)
                return@withContext fromDisk
            } else {
                runCatching { metaFile.delete() }
            }
        }

        val body = httpGetText(
            url = "https://v3-cinemeta.strem.io/meta/$kind/$tt.json",
            headers = mapOf("Accept" to "application/json"),
        ) ?: return@withContext null

        val parsed = parseCinemetaTitleMeta(body, tt, kind) ?: return@withContext null
        titleMetaCache[cacheKey] = parsed
        writeThroughTitleMeta(parsed)
        if (metaFile != null) {
            runCatching {
                metaFile.parentFile?.mkdirs()
                val tmp = File(metaFile.parentFile, "${metaFile.name}.tmp")
                tmp.writeText(body, Charsets.UTF_8)
                if (!tmp.renameTo(metaFile)) tmp.delete()
            }
        }
        parsed
    }

    private fun cinemaGenreToSlugs(genre: String): List<String> {
        val lower = genre.trim().lowercase(Locale.ROOT)
        return when (lower) {
            "", "popular" -> listOf("popular", "top")
            "top rated", "top-rated" -> listOf("top-rated", "top_rated")
            else -> {
                val slug = lower.replace(Regex("[^a-z0-9]+"), "-").trim('-')
                if (slug.isEmpty()) listOf("popular") else listOf("genre/$slug", slug, "popular/$slug")
            }
        }
    }

    private suspend fun fetchLocalMetaListForSlugs(kind: String, slugs: List<String>): MetaList? {
        for (slug in slugs) {
            val list = localMetaClient.getMetaList(kind, slug)
            if (list != null && list.cards.isNotEmpty()) return list
        }
        return null
    }

    private fun metaCardToCinemaDiscoverItem(card: MetaCard, fallbackKind: String): CinemaDiscoverItem {
        val tt = extractImdbId(card.id) ?: card.id
        val posterUrl = resolveLocalArtUrl(card.posterUrl, card.posterHash)
            .ifBlank { if (failClosedMeta || !tt.startsWith("tt")) "" else "https://images.metahub.space/poster/medium/$tt/img" }
        val backdropUrl = resolveLocalArtUrl(card.backdropUrl, card.backdropHash)
            .ifBlank { if (failClosedMeta || !tt.startsWith("tt")) "" else "https://images.metahub.space/background/medium/$tt/img" }
        rememberCardArtAndThumb(card, posterUrl, backdropUrl)
        return CinemaDiscoverItem(
            imdbId = tt,
            kind = card.kind.ifBlank { fallbackKind },
            title = card.title,
            year = card.year?.toString().orEmpty(),
            rating = card.ratingX10?.let { "%.1f".format(Locale.ROOT, it / 10.0) }.orEmpty(),
            runtime = card.runtimeMin?.let { formatCinemaRuntime("$it min") }.orEmpty(),
            genres = card.genres,
            description = card.subtitle,
            posterUrl = posterUrl,
            backdropUrl = backdropUrl,
            cast = emptyList(),
        )
    }

    suspend fun discoverCinema(genre: String = "Popular"): CinemaDiscoverData = withContext(Dispatchers.IO) {
        val normGenre = genre.trim().ifBlank { "Popular" }
        cinemaDiscoverCache[normGenre]?.let { return@withContext it }

        // Step 1: Query local P2P metadata lists first
        if (localApiBaseUrl != null) {
            val slugs = cinemaGenreToSlugs(normGenre)
            val (movieList, seriesList) = coroutineScope {
                val m = async { fetchLocalMetaListForSlugs("movie", slugs) }
                val s = async { fetchLocalMetaListForSlugs("series", slugs) }
                m.await() to s.await()
            }
            val p2pMovies = movieList?.cards.orEmpty()
                .filter { it.title.isNotBlank() }
                .map { metaCardToCinemaDiscoverItem(it, "movie") }
            val p2pSeries = seriesList?.cards.orEmpty()
                .filter { it.title.isNotBlank() }
                .map { metaCardToCinemaDiscoverItem(it, "series") }
            if (p2pMovies.isNotEmpty() || p2pSeries.isNotEmpty()) {
                val data = CinemaDiscoverData(genre = normGenre, movies = p2pMovies, series = p2pSeries)
                cinemaDiscoverCache[normGenre] = data
                return@withContext data
            }
        }

        // Step 2: Fail closed with zero clearnet calls
        if (failClosedMeta) return@withContext CinemaDiscoverData(genre = normGenre)

        // Step 3: Clearnet fallback (disk cache + Cinemeta catalog)
        val diskDir = ExternalImageCache.diskDirectory()
        val diskKey = ExternalImageCache.sha256Hex(normGenre.lowercase(Locale.ROOT))
        val movieFile = diskDir?.let { File(it, "cinema_movie_${diskKey}.json") }
        val seriesFile = diskDir?.let { File(it, "cinema_series_${diskKey}.json") }
        val now = System.currentTimeMillis()
        if (movieFile != null && seriesFile != null &&
            movieFile.isFile && seriesFile.isFile &&
            now - movieFile.lastModified() < CINEMA_DISCOVER_DISK_TTL_MS &&
            now - seriesFile.lastModified() < CINEMA_DISCOVER_DISK_TTL_MS
        ) {
            val mText = runCatching { movieFile.readText(Charsets.UTF_8) }.getOrNull()
            val sText = runCatching { seriesFile.readText(Charsets.UTF_8) }.getOrNull()
            if (!mText.isNullOrBlank() && !sText.isNullOrBlank()) {
                val movies = parseCinemetaCatalog(mText, "movie")
                val series = parseCinemetaCatalog(sText, "series")
                if (movies.isNotEmpty() || series.isNotEmpty()) {
                    val data = CinemaDiscoverData(genre = normGenre, movies = movies, series = series)
                    cinemaDiscoverCache[normGenre] = data
                    return@withContext data
                }
            }
        }

        val isPopular = normGenre.equals("Popular", ignoreCase = true)
        val isTopRated = normGenre.equals("Top Rated", ignoreCase = true)
        val encodedGenre = URLEncoder.encode(normGenre, "UTF-8").replace("+", "%20")
        val moviesUrl = when {
            isPopular -> "https://cinemeta-catalogs.strem.io/top/catalog/movie/top.json"
            isTopRated -> "https://cinemeta-catalogs.strem.io/imdbRating/catalog/movie/imdbRating.json"
            else -> "https://cinemeta-catalogs.strem.io/top/catalog/movie/top/genre=$encodedGenre.json"
        }
        val seriesUrl = when {
            isPopular -> "https://cinemeta-catalogs.strem.io/top/catalog/series/top.json"
            isTopRated -> "https://cinemeta-catalogs.strem.io/imdbRating/catalog/series/imdbRating.json"
            else -> "https://cinemeta-catalogs.strem.io/top/catalog/series/top/genre=$encodedGenre.json"
        }

        val (moviesBody, seriesBody) = coroutineScope {
            val m = async { httpGetText(moviesUrl, mapOf("Accept" to "application/json")) }
            val s = async { httpGetText(seriesUrl, mapOf("Accept" to "application/json")) }
            m.await() to s.await()
        }

        val movies = moviesBody?.let { parseCinemetaCatalog(it, "movie") }.orEmpty()
        val series = seriesBody?.let { parseCinemetaCatalog(it, "series") }.orEmpty()
        val data = CinemaDiscoverData(genre = normGenre, movies = movies, series = series)
        if (movies.isNotEmpty() || series.isNotEmpty()) {
            cinemaDiscoverCache[normGenre] = data
            writeThroughDiscoverItems(movies)
            writeThroughDiscoverItems(series)
            if (movieFile != null && !moviesBody.isNullOrBlank()) {
                runCatching {
                    movieFile.parentFile?.mkdirs()
                    movieFile.writeText(moviesBody, Charsets.UTF_8)
                }
            }
            if (seriesFile != null && !seriesBody.isNullOrBlank()) {
                runCatching {
                    seriesFile.parentFile?.mkdirs()
                    seriesFile.writeText(seriesBody, Charsets.UTF_8)
                }
            }
        }
        data
    }

    suspend fun fetchFeaturedCreators(): List<CreatorSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        cachedFeaturedCreators?.let { return@withContext it }
        val resolved = coroutineScope {
            FEATURED_CREATORS.map { fallback ->
                async {
                    val handle = fallback.handle.removePrefix("@").trim()
                    val direct = if (handle.isNotEmpty()) fetchDirectYouTubeHandle(handle) else null
                    val live = if (direct != null && direct.avatarUrl.isNotBlank()) {
                        direct
                    } else if (handle.isNotEmpty()) {
                        fetchYouTubeChannelSearch("@$handle").firstOrNull { cand ->
                            cand.handle.removePrefix("@").equals(handle, ignoreCase = true) && cand.avatarUrl.isNotBlank()
                        } ?: fetchYouTubeChannelSearch("@$handle").firstOrNull { it.avatarUrl.isNotBlank() }
                            ?: direct
                    } else {
                        null
                    }
                    if (live != null) {
                        live.copy(
                            name = fallback.name.ifBlank { live.name },
                            subscribers = live.subscribers.ifBlank { fallback.subscribers },
                            avatarUrl = live.avatarUrl.ifBlank { fallback.avatarUrl },
                        )
                    } else {
                        fallback
                    }
                }
            }.awaitAll()
        }
        if (resolved.any { it.avatarUrl.isNotBlank() }) {
            cachedFeaturedCreators = resolved
        }
        resolved
    }

    suspend fun discoverYouTubeVideos(topic: String = "Featured"): List<ExternalVideoPick> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        val normTopic = topic.trim().ifBlank { "Featured" }
        val cacheKey = normTopic.lowercase(Locale.ROOT)
        val now = System.currentTimeMillis()
        externalVideosCache[cacheKey]?.let { (cachedAt, cachedList) ->
            if (now - cachedAt < EXTERNAL_VIDEOS_TTL_MS && cachedList.isNotEmpty()) {
                return@withContext cachedList
            }
        }

        val searchQuery = when (cacheKey) {
            "featured" -> "video essay cinema science tech documentary"
            "documentaries" -> "full documentary science history nature"
            "tech" -> "tech review engineering deep dive"
            "science" -> "science physics space explained"
            "film essays" -> "film essay cinematography analysis"
            "podcasts" -> "podcast interview longform conversation"
            "gaming" -> "game design retrospective documentary"
            else -> normTopic
        }

        val encoded = URLEncoder.encode(searchQuery, "UTF-8")
        val html = httpGetText(
            url = "https://www.youtube.com/results?search_query=$encoded&sp=EgIQAQ%3D%3D",
            headers = mapOf(
                "User-Agent" to USER_AGENT,
                "Accept-Language" to "en-US,en;q=0.9",
                "Cookie" to YT_CONSENT_COOKIE,
            ),
        ) ?: return@withContext emptyList()

        val json = extractYtInitialData(html) ?: return@withContext emptyList()
        val parsed = parseYouTubeVideoSearch(json)
        if (parsed.isNotEmpty()) {
            externalVideosCache[cacheKey] = System.currentTimeMillis() to parsed
        }
        parsed
    }

    private data class YtAudioClientProfile(
        val nameId: String,
        val clientName: String,
        val clientVersion: String,
        val userAgent: String,
        val extraFields: Map<String, Any> = emptyMap(),
    )

    private val ytAudioClientLadder = listOf(
        YtAudioClientProfile(
            nameId = "101",
            clientName = "VISIONOS",
            clientVersion = "1.02",
            userAgent = YT_VISIONOS_USER_AGENT,
            extraFields = mapOf(
                "deviceMake" to "Apple",
                "deviceModel" to "RealityDevice17,1",
                "osName" to "visionOS",
                "osVersion" to "26.5.23O471",
            ),
        ),
        YtAudioClientProfile(
            nameId = "3",
            clientName = "ANDROID",
            clientVersion = "20.10.38",
            userAgent = YT_ANDROID_USER_AGENT,
            extraFields = mapOf(
                "androidSdkVersion" to 35,
            ),
        ),
        YtAudioClientProfile(
            nameId = "5",
            clientName = "IOS",
            clientVersion = "20.10.4",
            userAgent = YT_IOS_USER_AGENT,
            extraFields = mapOf(
                "deviceMake" to "Apple",
                "deviceModel" to "iPhone16,2",
                "osName" to "iPhone",
                "osVersion" to "18.3.2.22D82",
            ),
        ),
        YtAudioClientProfile(
            nameId = "28",
            clientName = "ANDROID_VR",
            clientVersion = "1.65.10",
            userAgent = YT_ANDROID_VR_USER_AGENT,
            extraFields = mapOf(
                "deviceMake" to "Oculus",
                "deviceModel" to "Quest 3",
                "osName" to "Android",
                "osVersion" to "12L",
                "androidSdkVersion" to 32,
            ),
        ),
        // Embedded/TV players run inside trusted host apps and rarely see the
        // visitor sign-in wall, so they extend the ladder on flagged routes.
        YtAudioClientProfile(
            nameId = "85",
            clientName = "TVHTML5_SIMPLY_EMBEDDED_PLAYER",
            clientVersion = "2.0",
            userAgent = YT_TV_EMBEDDED_USER_AGENT,
            extraFields = mapOf(
                "clientScreen" to "EMBED",
            ),
        ),
        YtAudioClientProfile(
            nameId = "56",
            clientName = "WEB_EMBEDDED_PLAYER",
            clientVersion = "1.20250310.01.00",
            userAgent = YT_TV_EMBEDDED_USER_AGENT,
            extraFields = mapOf(
                "clientScreen" to "EMBED",
            ),
        ),
    )

    private suspend fun tryYouTubeAudioPlayerLadder(
        cleanId: String,
        initialVisitor: String,
    ): Pair<AudioStreamResolveOutcome, String> {
        var activeVisitor = initialVisitor
        var lastFailure: AudioStreamResolveOutcome? = null
        for (profile in ytAudioClientLadder) {
            currentCoroutineContext().ensureActive()
            val clientObj = JSONObject()
                .put("clientName", profile.clientName)
                .put("clientVersion", profile.clientVersion)
                .put("hl", "en")
                .put("gl", "US")
                .apply {
                    for ((k, v) in profile.extraFields) {
                        put(k, v)
                    }
                    if (activeVisitor.isNotEmpty()) put("visitorData", activeVisitor)
                }
            val payload = JSONObject()
                .put("videoId", cleanId)
                .put("contentCheckOk", true)
                .put("racyCheckOk", true)
                .put("context", JSONObject().put("client", clientObj))
            val headers = LinkedHashMap<String, String>().apply {
                put("Content-Type", "application/json")
                put("User-Agent", profile.userAgent)
                put("X-YouTube-Client-Name", profile.nameId)
                put("X-YouTube-Client-Version", profile.clientVersion)
                if (activeVisitor.isNotEmpty()) put("X-Goog-Visitor-Id", activeVisitor)
            }
            val body = httpPostText(
                url = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
                body = payload.toString(),
                headers = headers,
                connectTimeoutMs = AUDIO_PLAYER_CONNECT_TIMEOUT_MS,
                readTimeoutMs = AUDIO_PLAYER_READ_TIMEOUT_MS,
            ) ?: continue
            val nextVisitor = runCatching {
                JSONObject(body)
                    .optJSONObject("responseContext")
                    ?.optString("visitorData")
                    .orEmpty()
                    .trim()
            }.getOrDefault("")
            if (nextVisitor.isNotEmpty()) {
                activeVisitor = nextVisitor
            }
            val outcome = parseYouTubeAudioStreamOutcome(body, cleanId, profile.userAgent)
            if (outcome.stream != null) {
                return outcome to activeVisitor
            }
            if (!outcome.errorMessage.isNullOrBlank()) {
                lastFailure = outcome
            }
            if (outcome.networkBlocked) {
                // Egress-level bot check: stop hammering remaining InnerTube client profiles
                // so we do not amplify rate-limiting on this IP.
                break
            }
        }
        return (lastFailure ?: AudioStreamResolveOutcome()) to activeVisitor
    }

    internal fun extractAudioStreamFromDiscoverWatch(
        watch: DiscoverWatchResult,
        videoId: String,
        source: String = AudioStreamSource.HOME_RELAY.id,
    ): ResolvedAudioStream? {
        val audioQuality = watch.qualities.firstOrNull {
            it.id.equals("audio", ignoreCase = true) && it.streamUrl.isNotBlank()
        }
        val rawUrl = (audioQuality?.streamUrl?.takeIf { it.isNotBlank() } ?: watch.streamUrl).trim()
        if (rawUrl.isEmpty()) return null
        val absoluteUrl = if (rawUrl.startsWith("/")) {
            val base = localApiBaseUrl?.trimEnd('/') ?: return null
            "$base$rawUrl"
        } else {
            rawUrl
        }
        if (!absoluteUrl.startsWith("http://", ignoreCase = true) &&
            !absoluteUrl.startsWith("https://", ignoreCase = true)
        ) {
            return null
        }
        val durMs = (watch.duration ?: 0L).coerceAtLeast(0L) * 1000L
        return ResolvedAudioStream(
            videoId = videoId,
            streamUrl = absoluteUrl,
            durationMs = durMs,
            userAgent = "",
            watchUrl = "https://www.youtube.com/watch?v=$videoId",
            source = source,
        )
    }

    private suspend fun resolveYouTubeAudioViaEngineWatch(
        cleanId: String,
        preferHomeRelay: Boolean = false,
    ): ResolvedAudioStream? {
        if (localApiBaseUrl == null && ActiveEngineBridge.current()?.isBinaryRpc != true) return null
        val watch = localMetaClient.discoverWatch(
            url = "https://www.youtube.com/watch?v=$cleanId",
            source = "youtube",
            quality = "audio",
            audioOnly = true,
            preferHomeRelay = preferHomeRelay,
        ).getOrNull() ?: return null
        return extractAudioStreamFromDiscoverWatch(
            watch = watch,
            videoId = cleanId,
            source = if (preferHomeRelay) AudioStreamSource.HOME_RELAY.id else AudioStreamSource.YOUTUBE.id,
        )
    }

    suspend fun resolveYouTubeAudioStream(
        videoId: String,
        totalTimeoutMs: Long = RESOLVE_AUDIO_TIMEOUT_MS,
    ): ResolvedAudioStream? = resolveYouTubeAudioStreamOutcome(videoId, totalTimeoutMs).stream

    suspend fun resolveYouTubeAudioStreamOutcome(
        videoId: String,
        totalTimeoutMs: Long = RESOLVE_AUDIO_TIMEOUT_MS,
        excludeSources: Set<AudioStreamSource> = emptySet(),
    ): AudioStreamResolveOutcome = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext AudioStreamResolveOutcome()
        val cleanId = videoId.trim()
        if (cleanId.isEmpty()) return@withContext AudioStreamResolveOutcome()
        val now = System.currentTimeMillis()
        resolvedAudioCache[cleanId]?.let { (ts, cached) ->
            val src = AudioStreamSource.fromId(cached.source)
            if (now - ts < RESOLVED_AUDIO_TTL_MS && (src == null || src !in excludeSources)) {
                return@withContext AudioStreamResolveOutcome(stream = cached)
            }
        }
        withTimeoutOrNull(totalTimeoutMs.coerceAtLeast(1L)) {
            var outcome = AudioStreamResolveOutcome()
            val ytAllowed = AudioStreamSource.YOUTUBE !in excludeSources &&
                AudioStreamBalancer.isAvailable(AudioStreamSource.YOUTUBE)

            if (ytAllowed) {
                val hadCachedVisitor = cachedVisitorData?.let { (ts, vd) ->
                    now - ts < VISITOR_DATA_TTL_MS && vd.isNotEmpty()
                } == true
                val visitorData = fetchYouTubeVisitorData(cleanId)
                currentCoroutineContext().ensureActive()

                val firstAttempt = tryYouTubeAudioPlayerLadder(cleanId, visitorData)
                outcome = firstAttempt.first
                var nextVisitor = firstAttempt.second
                if (outcome.networkBlocked) {
                    AudioStreamBalancer.recordBotBlocked(
                        source = AudioStreamSource.YOUTUBE,
                        reason = outcome.errorMessage,
                    )
                    // Fresh-session retry: the active route just saw a visitor
                    // check, so present a brand-new session (fresh visitorData,
                    // new sockets, rotated source address) instead of hammering
                    // the same warmed-up connection.
                    FreshSessionNetwork.rotateSourceAddress()
                    val freshVisitor = fetchYouTubeVisitorData(cleanId, forceFresh = true)
                    val freshToUse = freshVisitor.ifEmpty { visitorData }
                    val (freshOutcome, freshVisitorOut) = tryYouTubeAudioPlayerLadder(cleanId, freshToUse)
                    if (freshOutcome.stream != null) {
                        outcome = freshOutcome
                        nextVisitor = freshVisitorOut
                    } else if (freshOutcome.networkBlocked) {
                        outcome = freshOutcome
                    }
                    // Otherwise keep the original blocked outcome so the balancer
                    // cooldown still applies.
                } else if (outcome.stream == null && hadCachedVisitor) {
                    // Retry once with a fresh visitor_id only when the failure is not an egress bot-check.
                    val freshVisitor = fetchYouTubeVisitorData(cleanId, forceFresh = true)
                    if (freshVisitor.isNotEmpty() && freshVisitor != visitorData) {
                        val (retryOutcome, retryVisitor) = tryYouTubeAudioPlayerLadder(cleanId, freshVisitor)
                        if (retryOutcome.stream != null) {
                            outcome = retryOutcome
                            nextVisitor = retryVisitor
                        } else if (retryOutcome.networkBlocked) {
                            outcome = retryOutcome
                            AudioStreamBalancer.recordBotBlocked(
                                source = AudioStreamSource.YOUTUBE,
                                reason = retryOutcome.errorMessage,
                            )
                        }
                    }
                }
                val resolvedStream = outcome.stream
                if (resolvedStream != null) {
                    AudioStreamBalancer.recordSuccess(AudioStreamSource.YOUTUBE)
                    if (nextVisitor.isNotEmpty()) {
                        cachedVisitorData = System.currentTimeMillis() to nextVisitor
                    }
                    resolvedAudioCache[cleanId] = System.currentTimeMillis() to resolvedStream
                    return@withTimeoutOrNull outcome
                }
            } else if (AudioStreamBalancer.isYouTubeBotBlocked()) {
                outcome = AudioStreamResolveOutcome(
                    stream = null,
                    errorMessage = "YouTube is blocking streaming from this network (bot check).",
                    networkBlocked = true,
                )
            }

            // Fallback through the configured Home Relay via engine discover.watch HRPC.
            // Pass preferHomeRelay = true when direct YouTube is bot-blocked so the local engine
            // does not re-hammer YouTube from this same blocked IP.
            val homeRelayAllowed = AudioStreamSource.HOME_RELAY !in excludeSources &&
                AudioStreamBalancer.isAvailable(AudioStreamSource.HOME_RELAY)
            if (homeRelayAllowed) {
                currentCoroutineContext().ensureActive()
                val preferRelayOnly = outcome.networkBlocked || AudioStreamBalancer.isYouTubeBotBlocked()
                val engineStream = resolveYouTubeAudioViaEngineWatch(cleanId, preferHomeRelay = preferRelayOnly)
                if (engineStream != null) {
                    AudioStreamBalancer.recordSuccess(AudioStreamSource.HOME_RELAY)
                    resolvedAudioCache[cleanId] = System.currentTimeMillis() to engineStream
                    return@withTimeoutOrNull AudioStreamResolveOutcome(stream = engineStream)
                } else if (preferRelayOnly) {
                    AudioStreamBalancer.recordFailure(
                        source = AudioStreamSource.HOME_RELAY,
                        reason = "Home Relay unavailable",
                    )
                }
            }

            if (!outcome.errorMessage.isNullOrBlank()) {
                logDiscoverWarn("YouTube audio resolve refused for $cleanId: ${outcome.errorMessage}")
            }
            outcome
        } ?: AudioStreamResolveOutcome()
    }

    /** Pre-warms YouTube VISITOR_DATA so Track 0 stream resolution skips a round-trip. */
    suspend fun warmYouTubeVisitorData(): String = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext ""
        fetchYouTubeVisitorData(videoId = "")
    }

    internal fun clearVisitorDataCacheForTesting() {
        cachedVisitorData = null
        swVisitorDataInFlight.getAndSet(null)?.cancel()
    }

    private suspend fun fetchYouTubeVisitorIdFromEndpoint(): String {
        val visionClient = JSONObject()
            .put("clientName", "VISIONOS")
            .put("clientVersion", "1.02")
            .put("deviceMake", "Apple")
            .put("deviceModel", "RealityDevice17,1")
            .put("osName", "visionOS")
            .put("osVersion", "26.5.23O471")
            .put("hl", "en")
            .put("gl", "US")
        val body = httpPostText(
            url = "https://www.youtube.com/youtubei/v1/visitor_id?prettyPrint=false",
            body = JSONObject().put("context", JSONObject().put("client", visionClient)).toString(),
            headers = mapOf(
                "Content-Type" to "application/json",
                "User-Agent" to YT_VISIONOS_USER_AGENT,
                "X-YouTube-Client-Name" to "101",
                "X-YouTube-Client-Version" to "1.02",
            ),
            connectTimeoutMs = VISITOR_DATA_CONNECT_TIMEOUT_MS,
            readTimeoutMs = VISITOR_DATA_READ_TIMEOUT_MS,
        ) ?: return ""
        return runCatching {
            JSONObject(body)
                .optJSONObject("responseContext")
                ?.optString("visitorData")
                .orEmpty()
                .trim()
        }.getOrDefault("")
    }

    private suspend fun fetchYouTubeVisitorData(videoId: String, forceFresh: Boolean = false): String {
        val now = System.currentTimeMillis()
        if (!forceFresh) {
            cachedVisitorData?.let { (ts, vd) ->
                if (now - ts < VISITOR_DATA_TTL_MS && vd.isNotEmpty()) return vd
            }
        }
        val fromVisitorId = fetchYouTubeVisitorIdFromEndpoint()
        if (fromVisitorId.isNotEmpty()) {
            if (!forceFresh) {
                cachedVisitorData = System.currentTimeMillis() to fromVisitorId
            }
            return fromVisitorId
        }
        // Fallback to lightweight sw.js_data (~few KB) over downloading full watch-page HTML.
        val fromSw = fetchSwVisitorDataDeduplicated()
        if (fromSw.isNotEmpty()) {
            return fromSw
        }
        if (videoId.isBlank()) return ""
        currentCoroutineContext().ensureActive()
        val watchHtml = httpGetText(
            url = "https://www.youtube.com/watch?v=$videoId&bpctr=9999999999&has_verified=1",
            headers = mapOf(
                "User-Agent" to USER_AGENT,
                "Accept-Language" to "en-US,en;q=0.9",
                "Cookie" to YT_CONSENT_COOKIE,
            ),
            connectTimeoutMs = VISITOR_DATA_CONNECT_TIMEOUT_MS,
            readTimeoutMs = VISITOR_DATA_READ_TIMEOUT_MS,
        )
        val fromWatch = watchHtml?.let { extractVisitorData(it) }.orEmpty()
        if (fromWatch.isNotEmpty() && !forceFresh) {
            cachedVisitorData = System.currentTimeMillis() to fromWatch
        }
        return fromWatch
    }

    private suspend fun fetchSwVisitorDataDeduplicated(): String {
        val mine = CompletableDeferred<String>()
        if (!swVisitorDataInFlight.compareAndSet(null, mine)) {
            val existing = swVisitorDataInFlight.get()
            if (existing != null) {
                return try {
                    existing.await()
                } catch (e: CancellationException) {
                    currentCoroutineContext().ensureActive()
                    ""
                }
            }
        }
        var result = ""
        try {
            val sw = httpGetText(
                url = "https://www.youtube.com/sw.js_data",
                headers = mapOf("User-Agent" to USER_AGENT),
                connectTimeoutMs = VISITOR_DATA_CONNECT_TIMEOUT_MS,
                readTimeoutMs = VISITOR_DATA_READ_TIMEOUT_MS,
            )
            result = sw?.let { extractSwVisitorData(it) }.orEmpty()
            if (result.isNotEmpty()) {
                cachedVisitorData = System.currentTimeMillis() to result
            }
            mine.complete(result)
            return result
        } catch (e: CancellationException) {
            mine.cancel(e)
            throw e
        } catch (_: Exception) {
            mine.complete("")
            return ""
        } finally {
            swVisitorDataInFlight.compareAndSet(mine, null)
        }
    }

    internal fun extractSwVisitorData(body: String): String {
        return SW_VISITOR_DATA_RE.find(body)?.groupValues?.getOrNull(1)?.trim().orEmpty()
    }

    internal fun extractVisitorData(html: String): String {
        return VISITOR_DATA_RE.find(html)?.groupValues?.getOrNull(1)?.trim().orEmpty()
    }

    suspend fun resolveFullSongStream(artist: String, title: String): ResolvedAudioStream? =
        resolveFullSongStreamOutcome(artist, title).stream

    suspend fun resolveFullSongStreamOutcome(
        artist: String,
        title: String,
        expectedDurationSec: Int = 0,
        excludeSources: Set<AudioStreamSource> = emptySet(),
    ): AudioStreamResolveOutcome = resolveBestAudioStreamOutcome(
        videoId = "",
        artist = artist,
        title = title,
        expectedDurationSec = expectedDurationSec,
        excludeSources = excludeSources,
    )

    internal fun parseDiscoverAudioOutcome(json: JSONObject, fallbackVideoId: String = ""): AudioStreamResolveOutcome {
        val streamUrl = json.optString("streamUrl").trim()
        val networkBlocked = json.optBoolean("networkBlocked", false)
        val errMsg = json.optString("error").trim().takeIf { it.isNotEmpty() }
        if (networkBlocked) {
            AudioStreamBalancer.recordBotBlocked(AudioStreamSource.YOUTUBE, reason = errMsg)
        }
        if (streamUrl.startsWith("http://", ignoreCase = true) ||
            streamUrl.startsWith("https://", ignoreCase = true)
        ) {
            val sourceId = json.optString("source").trim().ifEmpty { AudioStreamSource.YOUTUBE.id }
            AudioStreamSource.fromId(sourceId)?.let { AudioStreamBalancer.recordSuccess(it) }
            val resolvedVid = json.optString("videoId").trim().ifEmpty { fallbackVideoId }
            val isHls = json.optBoolean("isHls", false)
            val resolvedWatchUrl = json.optString("watchUrl").trim().ifEmpty {
                if (resolvedVid.isNotEmpty()) {
                    "https://www.youtube.com/watch?v=$resolvedVid"
                } else if (!isHls) {
                    streamUrl
                } else {
                    ""
                }
            }
            val explicitContentType = json.optString("contentType").trim()
            val resolved = ResolvedAudioStream(
                videoId = resolvedVid,
                streamUrl = streamUrl,
                durationMs = json.optLong("durationMs", 0L).coerceAtLeast(0L),
                userAgent = json.optString("userAgent").trim(),
                watchUrl = resolvedWatchUrl,
                source = sourceId,
                isHls = isHls,
                contentType = explicitContentType.ifEmpty { "audio/mp4" },
                contentLength = if (explicitContentType.isNotEmpty()) {
                    json.optLong("contentLength", -1L).takeIf { it > 0L } ?: -1L
                } else {
                    -1L
                },
            )
            return AudioStreamResolveOutcome(stream = resolved)
        }
        return AudioStreamResolveOutcome(
            stream = null,
            errorMessage = errMsg,
            networkBlocked = networkBlocked,
        )
    }

    internal suspend fun raceFirstAudioStream(
        tasks: List<suspend () -> ResolvedAudioStream?>,
    ): ResolvedAudioStream? {
        if (tasks.isEmpty()) return null
        if (tasks.size == 1) return runCatching { tasks[0]() }.getOrNull()
        return coroutineScope {
            val channel = Channel<ResolvedAudioStream?>(tasks.size)
            val jobs = tasks.map { task ->
                launch(Dispatchers.IO) {
                    val result = try {
                        task()
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Exception) {
                        null
                    }
                    channel.trySend(result)
                }
            }
            var winner: ResolvedAudioStream? = null
            try {
                for (i in 0 until tasks.size) {
                    val item = channel.receive()
                    if (item != null) {
                        winner = item
                        break
                    }
                }
            } finally {
                jobs.forEach { it.cancel() }
                channel.close()
            }
            winner
        }
    }

    /**
     * Unified multi-source audio resolver with automatic bot-check circuit breaking and parallel
     * source racing:
     * 1. Primary path: Rust `peartube-native` + `ubit` (`discover.audio` HRPC) racing
     *    YouTube / Home Relay / Bandcamp / SoundCloud / Audius / Odysee concurrently.
     * 2. Fallback path (when engine bridge is not active): parallel Kotlin racing across the
     *    same providers so startup stays ~400–600 ms.
     */
    suspend fun resolveBestAudioStreamOutcome(
        videoId: String = "",
        artist: String = "",
        title: String = "",
        expectedDurationSec: Int = 0,
        excludeSources: Set<AudioStreamSource> = emptySet(),
    ): AudioStreamResolveOutcome = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext AudioStreamResolveOutcome()
        val cleanVid = videoId.trim()
        val cleanArtist = artist.trim()
        val cleanTitle = title.trim()
        if (cleanVid.isEmpty() && cleanArtist.isEmpty() && cleanTitle.isEmpty()) {
            return@withContext AudioStreamResolveOutcome()
        }

        val cacheKey = if (cleanVid.isNotEmpty()) {
            cleanVid
        } else {
            "${cleanArtist.lowercase(Locale.ROOT)}|${cleanTitle.lowercase(Locale.ROOT)}"
        }
        val now = System.currentTimeMillis()
        resolvedAudioCache[cacheKey]?.let { (ts, cached) ->
            val src = AudioStreamSource.fromId(cached.source)
            if (now - ts < RESOLVED_AUDIO_TTL_MS && (src == null || src !in excludeSources)) {
                return@withContext AudioStreamResolveOutcome(stream = cached)
            }
        }

        // Primary unified path: delegate to `peartube-native` (`discover.audio` over HRPC, powered
        // by in-process `ubit` extractors + parallel source racing).
        if (localApiBaseUrl != null || ActiveEngineBridge.current()?.isBinaryRpc == true) {
            val engineJson = localMetaClient.discoverAudio(
                videoId = cleanVid,
                artist = cleanArtist,
                title = cleanTitle,
                durationSec = expectedDurationSec,
                excludeSources = excludeSources.map { it.id }.toSet(),
                preferWebm = true,
            ).getOrNull()
            if (engineJson != null) {
                val engineOutcome = parseDiscoverAudioOutcome(engineJson, fallbackVideoId = cleanVid)
                val engineStream = engineOutcome.stream
                if (engineStream != null) {
                    resolvedAudioCache[cacheKey] = System.currentTimeMillis() to engineStream
                    return@withContext engineOutcome
                }
                if (!engineOutcome.errorMessage.isNullOrBlank()) {
                    return@withContext engineOutcome
                }
            }
        }

        var lastOutcome = AudioStreamResolveOutcome()
        val resolvedVid = cleanVid
        val hasMeta = cleanArtist.isNotEmpty() || cleanTitle.isNotEmpty()
        val ytOk = AudioStreamSource.YOUTUBE !in excludeSources &&
            AudioStreamBalancer.isAvailable(AudioStreamSource.YOUTUBE)
        val bcOk = hasMeta && AudioStreamSource.BANDCAMP !in excludeSources &&
            AudioStreamBalancer.isAvailable(AudioStreamSource.BANDCAMP)
        val scOk = hasMeta && AudioStreamSource.SOUNDCLOUD !in excludeSources &&
            AudioStreamBalancer.isAvailable(AudioStreamSource.SOUNDCLOUD)
        val audiusOk = hasMeta && AudioStreamSource.AUDIUS !in excludeSources &&
            AudioStreamBalancer.isAvailable(AudioStreamSource.AUDIUS)
        val odyseeOk = hasMeta && AudioStreamSource.ODYSEE !in excludeSources &&
            AudioStreamBalancer.isAvailable(AudioStreamSource.ODYSEE)

        var winner: ResolvedAudioStream? = null

        if (resolvedVid.isNotEmpty()) {
            val ytOrRelayEligible = ytOk || (AudioStreamSource.HOME_RELAY !in excludeSources &&
                AudioStreamBalancer.isAvailable(AudioStreamSource.HOME_RELAY))
            if (ytOrRelayEligible) {
                currentCoroutineContext().ensureActive()
                val ytOutcome = resolveYouTubeAudioStreamOutcome(
                    videoId = resolvedVid,
                    excludeSources = excludeSources,
                )
                if (ytOutcome.stream != null) {
                    winner = ytOutcome.stream
                } else {
                    lastOutcome = ytOutcome
                }
            } else if (AudioStreamBalancer.isYouTubeBotBlocked()) {
                lastOutcome = AudioStreamResolveOutcome(
                    stream = null,
                    errorMessage = "YouTube is blocking streaming from this network (bot check).",
                    networkBlocked = true,
                )
            }
            if (winner == null) {
                val primaryFallbacks = buildList<suspend () -> ResolvedAudioStream?> {
                    if (bcOk) add { resolveBandcampAudioStream(cleanArtist, cleanTitle, expectedDurationSec, resolvedVid) }
                    if (scOk) add { resolveSoundCloudAudioStream(cleanArtist, cleanTitle, expectedDurationSec, resolvedVid) }
                }
                winner = raceFirstAudioStream(primaryFallbacks)
            }
        } else {
            // No videoId (e.g. iTunes album track): race Bandcamp + YouTube + SoundCloud concurrently
            // so the fastest matching provider wins in ~400–600 ms instead of waiting on sequential misses.
            val primaryRace = buildList<suspend () -> ResolvedAudioStream?> {
                if (bcOk) add { resolveBandcampAudioStream(cleanArtist, cleanTitle, expectedDurationSec, "") }
                if (ytOk && hasMeta) {
                    add {
                        val vid = findMatchingYouTubeVideoId(cleanArtist, cleanTitle, expectedDurationSec)
                        if (vid.isNotEmpty()) {
                            resolveYouTubeAudioStreamOutcome(vid, excludeSources = excludeSources).stream
                        } else {
                            null
                        }
                    }
                }
                if (scOk) add { resolveSoundCloudAudioStream(cleanArtist, cleanTitle, expectedDurationSec, "") }
            }
            winner = raceFirstAudioStream(primaryRace)
        }

        if (winner == null) {
            val secondaryRace = buildList<suspend () -> ResolvedAudioStream?> {
                if (audiusOk) add { resolveAudiusAudioStream(cleanArtist, cleanTitle, expectedDurationSec, resolvedVid) }
                if (odyseeOk) add { resolveOdyseeAudioStream(cleanArtist, cleanTitle, expectedDurationSec, resolvedVid) }
            }
            winner = raceFirstAudioStream(secondaryRace)
        }

        if (winner != null) {
            AudioStreamSource.fromId(winner.source)?.let { AudioStreamBalancer.recordSuccess(it) }
            resolvedAudioCache[cacheKey] = System.currentTimeMillis() to winner
            return@withContext AudioStreamResolveOutcome(stream = winner)
        }

        val finalMessage = when {
            lastOutcome.networkBlocked || AudioStreamBalancer.isYouTubeBotBlocked() ->
                "YouTube is bot-checking this network and no fallback source matched this track — try Find Lossless on Soulseek."
            cleanVid.isEmpty() ->
                "Not available to stream right now — try Find Lossless on Soulseek."
            !lastOutcome.errorMessage.isNullOrBlank() ->
                lastOutcome.errorMessage
            else ->
                "Track stream is not available right now — try Find Lossless on Soulseek."
        }
        AudioStreamResolveOutcome(
            stream = null,
            errorMessage = finalMessage,
            networkBlocked = lastOutcome.networkBlocked,
        )
    }

    private suspend fun findMatchingYouTubeVideoId(
        cleanArtist: String,
        cleanTitle: String,
        expectedDurationSec: Int,
    ): String {
        val cleanedTitle = TrackMatchVerifier.cleanTitleForQuery(cleanTitle).ifBlank { cleanTitle }
        val baseQuery = listOf(cleanArtist, cleanedTitle).filter { it.isNotEmpty() }.joinToString(" ")
        if (baseQuery.length < 2) return ""
        val ytmSongs = searchYouTubeMusic(baseQuery, skipLocalMeta = true).songs
        currentCoroutineContext().ensureActive()
        val ytmPick = ytmSongs.firstOrNull { song ->
            song.videoId.isNotBlank() &&
                TrackMatchVerifier.isStrongMatch(
                    targetArtist = cleanArtist,
                    targetTitle = cleanTitle,
                    candArtist = song.artist,
                    candTitle = song.title,
                    candDurationSec = song.durationSecs,
                    expectedDurationSec = expectedDurationSec,
                )
        }
        if (ytmPick != null) return ytmPick.videoId

        val candidates = discoverYouTubeVideos("$baseQuery official audio").ifEmpty {
            currentCoroutineContext().ensureActive()
            discoverYouTubeVideos(baseQuery)
        }
        val ytPick = candidates.firstOrNull { cand ->
            cand.videoId.isNotBlank() &&
                TrackMatchVerifier.isStrongMatch(
                    targetArtist = cleanArtist,
                    targetTitle = cleanTitle,
                    candArtist = cand.channelName,
                    candTitle = cand.title,
                    candDurationSec = parseDurationTextSeconds(cand.durationText) ?: 0,
                    expectedDurationSec = expectedDurationSec,
                )
        }
        return ytPick?.videoId.orEmpty()
    }

    private val BANDCAMP_TRALBUM_RE = Regex("""data-tralbum="([^"]+)"""")

    internal fun parseBandcampTralbumStream(
        pageHtml: String,
        targetArtist: String,
        targetTitle: String,
        expectedDurationSec: Int = 0,
        pageUrl: String = "",
        fallbackVideoId: String = "",
    ): ResolvedAudioStream? {
        val encodedJson = BANDCAMP_TRALBUM_RE.find(pageHtml)?.groupValues?.getOrNull(1)?.trim().orEmpty()
        if (encodedJson.isEmpty()) return null
        val jsonText = unescapeHtmlEntities(encodedJson)
        val root = runCatching { JSONObject(jsonText) }.getOrNull() ?: return null
        val artistName = root.optString("artist").trim()
        val trackInfo = root.optJSONArray("trackinfo") ?: return null
        if (trackInfo.length() == 0) return null

        val isSingleTrackPage = trackInfo.length() == 1
        var best: JSONObject? = null
        for (i in 0 until trackInfo.length()) {
            val item = trackInfo.optJSONObject(i) ?: continue
            val candTitle = item.optString("title").trim()
            val durSec = item.optDouble("duration", 0.0).toInt().coerceAtLeast(0)
            val fileObj = item.optJSONObject("file") ?: continue
            val hasStream = fileObj.optString("mp3-128").trim().isNotEmpty() || fileObj.keys().hasNext()
            if (!hasStream) continue
            if (TrackMatchVerifier.isStrongMatch(
                    targetArtist = targetArtist,
                    targetTitle = targetTitle,
                    candArtist = artistName,
                    candTitle = candTitle,
                    candDurationSec = durSec,
                    expectedDurationSec = expectedDurationSec,
                )
            ) {
                best = item
                break
            }
            if (isSingleTrackPage && best == null) {
                // Single track page already matched in autocomplete; double-check artist/title.
                if (TrackMatchVerifier.isStrongMatch(
                        targetArtist = targetArtist,
                        targetTitle = targetTitle,
                        candArtist = artistName.ifBlank { targetArtist },
                        candTitle = candTitle,
                        candDurationSec = durSec,
                        expectedDurationSec = expectedDurationSec,
                    )
                ) {
                    best = item
                }
            }
        }
        val picked = best ?: return null
        val fileObj = picked.optJSONObject("file") ?: return null
        var rawUrl = fileObj.optString("mp3-128").trim()
        if (rawUrl.isEmpty()) {
            val keys = fileObj.keys()
            while (keys.hasNext()) {
                val candUrl = fileObj.optString(keys.next()).trim()
                if (candUrl.isNotEmpty()) {
                    rawUrl = candUrl
                    break
                }
            }
        }
        val streamUrl = when {
            rawUrl.startsWith("//") -> "https:$rawUrl"
            rawUrl.startsWith("https://", ignoreCase = true) -> rawUrl
            else -> return null
        }
        val durMs = (picked.optDouble("duration", 0.0) * 1000.0).toLong().coerceAtLeast(0L)
        return ResolvedAudioStream(
            videoId = fallbackVideoId,
            streamUrl = streamUrl,
            durationMs = durMs,
            userAgent = USER_AGENT,
            watchUrl = pageUrl.ifBlank {
                if (fallbackVideoId.isNotBlank()) "https://www.youtube.com/watch?v=$fallbackVideoId" else ""
            },
            source = AudioStreamSource.BANDCAMP.id,
            isHls = false,
            contentType = "audio/mpeg",
        )
    }

    private fun unescapeHtmlEntities(raw: String): String {
        if (!raw.contains('&')) return raw
        return raw
            .replace("&quot;", "\"")
            .replace("&#34;", "\"")
            .replace("&apos;", "'")
            .replace("&#39;", "'")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&")
    }

    internal suspend fun resolveBandcampAudioStream(
        artist: String,
        title: String,
        expectedDurationSec: Int = 0,
        fallbackVideoId: String = "",
    ): ResolvedAudioStream? {
        val cleanedTitle = TrackMatchVerifier.cleanTitleForQuery(title).ifBlank { title }
        val query = listOf(artist, cleanedTitle).filter { it.isNotBlank() }.joinToString(" ").trim()
        if (query.length < 2) return null

        val payload = JSONObject()
            .put("search_text", query)
            .put("search_filter", "")
            .put("full_page", false)
            .put("fan_id", JSONObject.NULL)
        val searchBody = httpPostText(
            url = "https://bandcamp.com/api/bcsearch_public_api/1/autocomplete_elastic",
            body = payload.toString(),
            headers = mapOf(
                "Content-Type" to "application/json",
                "User-Agent" to USER_AGENT,
                "Accept" to "application/json",
            ),
            connectTimeoutMs = 5_000,
            readTimeoutMs = 8_000,
        )
        if (searchBody == null) {
            AudioStreamBalancer.recordFailure(AudioStreamSource.BANDCAMP, reason = "autocomplete failed")
            return null
        }
        val results = runCatching {
            JSONObject(searchBody).optJSONObject("auto")?.optJSONArray("results")
        }.getOrNull() ?: return null

        val candidateUrls = ArrayList<String>(4)
        for (i in 0 until results.length()) {
            val item = results.optJSONObject(i) ?: continue
            val type = item.optString("type").trim().lowercase(Locale.ROOT)
            if (type != "t" && type != "a") continue
            val candName = item.optString("name").trim()
            val bandName = item.optString("band_name").trim()
            val urlPath = item.optString("item_url_path").trim().ifBlank { item.optString("item_url_root").trim() }
            if (!urlPath.startsWith("https://", ignoreCase = true)) continue
            if (type == "t") {
                if (!TrackMatchVerifier.isStrongMatch(
                        targetArtist = artist,
                        targetTitle = title,
                        candArtist = bandName,
                        candTitle = candName,
                        expectedDurationSec = expectedDurationSec,
                    )
                ) {
                    continue
                }
                candidateUrls.add(0, urlPath)
            } else if (type == "a" && artist.isNotBlank()) {
                // Keep matching artist albums as secondary candidates if the track wasn't indexed standalone.
                val artistTokens = TrackMatchVerifier.meaningfulTokens(
                    extractPrimaryArtist(artist).ifBlank { artist },
                )
                val bandTokens = TrackMatchVerifier.meaningfulTokens(bandName).toSet()
                if (artistTokens.isNotEmpty() && artistTokens.all { it in bandTokens }) {
                    candidateUrls.add(urlPath)
                }
            }
        }

        for (pageUrl in candidateUrls.distinct().take(3)) {
            currentCoroutineContext().ensureActive()
            val html = httpGetText(
                url = pageUrl,
                headers = mapOf("User-Agent" to USER_AGENT),
                connectTimeoutMs = 5_000,
                readTimeoutMs = 8_000,
            ) ?: continue
            val resolved = parseBandcampTralbumStream(
                pageHtml = html,
                targetArtist = artist,
                targetTitle = title,
                expectedDurationSec = expectedDurationSec,
                pageUrl = pageUrl,
                fallbackVideoId = fallbackVideoId,
            )
            if (resolved != null) return resolved
        }
        return null
    }

    @Volatile
    private var cachedSoundCloudClientId: Pair<Long, String>? = null
    private val SC_CLIENT_ID_TTL_MS = 30 * 60_000L
    private val SC_SCRIPT_RE = Regex("""https://a-v2\.sndcdn\.com/assets/[^"'\s]+\.js""")
    private val SC_CLIENT_ID_RE = Regex("""client_id\s*[:=]\s*["']([a-zA-Z0-9]{20,40})["']""")

    private suspend fun fetchSoundCloudClientId(forceFresh: Boolean = false): String {
        val now = System.currentTimeMillis()
        if (!forceFresh) {
            cachedSoundCloudClientId?.let { (ts, cid) ->
                if (now - ts < SC_CLIENT_ID_TTL_MS && cid.isNotEmpty()) return cid
            }
        }
        val html = httpGetText(
            url = "https://soundcloud.com",
            headers = mapOf("User-Agent" to USER_AGENT),
            connectTimeoutMs = 5_000,
            readTimeoutMs = 8_000,
        ) ?: return ""
        SC_CLIENT_ID_RE.find(html)?.groupValues?.getOrNull(1)?.let { cid ->
            cachedSoundCloudClientId = System.currentTimeMillis() to cid
            return cid
        }
        val scripts = SC_SCRIPT_RE.findAll(html).map { it.value }.distinct().take(10).toList()
        for (scriptUrl in scripts) {
            currentCoroutineContext().ensureActive()
            val js = httpGetText(
                url = scriptUrl,
                headers = mapOf("User-Agent" to USER_AGENT),
                connectTimeoutMs = 5_000,
                readTimeoutMs = 8_000,
            ) ?: continue
            SC_CLIENT_ID_RE.find(js)?.groupValues?.getOrNull(1)?.let { cid ->
                cachedSoundCloudClientId = System.currentTimeMillis() to cid
                return cid
            }
        }
        return ""
    }

    internal suspend fun resolveSoundCloudAudioStream(
        artist: String,
        title: String,
        expectedDurationSec: Int = 0,
        fallbackVideoId: String = "",
    ): ResolvedAudioStream? {
        val cleanedTitle = TrackMatchVerifier.cleanTitleForQuery(title).ifBlank { title }
        val query = listOf(artist, cleanedTitle).filter { it.isNotBlank() }.joinToString(" ").trim()
        if (query.length < 2) return null

        var clientId = fetchSoundCloudClientId(forceFresh = false)
        if (clientId.isEmpty()) {
            AudioStreamBalancer.recordFailure(AudioStreamSource.SOUNDCLOUD, reason = "missing client_id")
            return null
        }
        val encoded = URLEncoder.encode(query, "UTF-8")
        var body = httpGetText(
            url = "https://api-v2.soundcloud.com/search/tracks?q=$encoded&limit=10&client_id=$clientId",
            headers = mapOf("User-Agent" to USER_AGENT, "Accept" to "application/json"),
            connectTimeoutMs = 5_000,
            readTimeoutMs = 8_000,
        )
        if (body == null) {
            // Retry once with a fresh client_id in case SoundCloud rotated it.
            val freshCid = fetchSoundCloudClientId(forceFresh = true)
            if (freshCid.isNotEmpty() && freshCid != clientId) {
                clientId = freshCid
                body = httpGetText(
                    url = "https://api-v2.soundcloud.com/search/tracks?q=$encoded&limit=10&client_id=$clientId",
                    headers = mapOf("User-Agent" to USER_AGENT, "Accept" to "application/json"),
                    connectTimeoutMs = 5_000,
                    readTimeoutMs = 8_000,
                )
            }
        }
        if (body == null) {
            AudioStreamBalancer.recordFailure(AudioStreamSource.SOUNDCLOUD, reason = "search failed")
            return null
        }

        val collection = runCatching { JSONObject(body).optJSONArray("collection") }.getOrNull() ?: return null
        for (i in 0 until collection.length()) {
            val item = collection.optJSONObject(i) ?: continue
            val policy = item.optString("policy").trim()
            if (policy.isNotEmpty() && !policy.equals("ALLOW", ignoreCase = true)) continue
            val candTitle = item.optString("title").trim()
            val candArtist = item.optJSONObject("user")?.optString("username").orEmpty().trim()
            val durMs = item.optLong("duration", 0L).coerceAtLeast(0L)
            val durSec = (durMs / 1000L).toInt()
            if (!TrackMatchVerifier.isStrongMatch(
                    targetArtist = artist,
                    targetTitle = title,
                    candArtist = candArtist,
                    candTitle = candTitle,
                    candDurationSec = durSec,
                    expectedDurationSec = expectedDurationSec,
                )
            ) {
                continue
            }
            val transcodings = item.optJSONObject("media")?.optJSONArray("transcodings") ?: continue
            val trackAuth = item.optString("track_authorization").trim()
            val permalink = item.optString("permalink_url").trim()

            data class ScTrans(val url: String, val isHls: Boolean, val contentType: String, val priority: Int)
            val candidates = ArrayList<ScTrans>()
            for (j in 0 until transcodings.length()) {
                val tr = transcodings.optJSONObject(j) ?: continue
                val trUrl = tr.optString("url").trim()
                if (trUrl.isEmpty()) continue
                val fmt = tr.optJSONObject("format") ?: continue
                val proto = fmt.optString("protocol").trim().lowercase(Locale.ROOT)
                val mime = fmt.optString("mime_type").trim().lowercase(Locale.ROOT)
                val preset = tr.optString("preset").trim().lowercase(Locale.ROOT)
                when {
                    proto == "progressive" && mime.contains("mpeg") ->
                        candidates.add(ScTrans(trUrl, isHls = false, contentType = "audio/mpeg", priority = 0))
                    proto == "progressive" && mime.contains("mp4") ->
                        candidates.add(ScTrans(trUrl, isHls = false, contentType = "audio/mp4", priority = 1))
                    proto == "hls" && mime.contains("mp4") && preset.contains("160") ->
                        candidates.add(ScTrans(trUrl, isHls = true, contentType = "audio/mp4", priority = 2))
                    proto == "hls" && mime.contains("mp4") ->
                        candidates.add(ScTrans(trUrl, isHls = true, contentType = "audio/mp4", priority = 3))
                    proto == "hls" && mime.contains("mpeg") && !mime.contains("mpegurl") ->
                        candidates.add(ScTrans(trUrl, isHls = true, contentType = "audio/mpeg", priority = 4))
                }
            }
            for (cand in candidates.sortedBy { it.priority }) {
                currentCoroutineContext().ensureActive()
                val sep = if (cand.url.contains('?')) "&" else "?"
                val authPart = if (trackAuth.isNotEmpty()) {
                    "&track_authorization=${URLEncoder.encode(trackAuth, "UTF-8")}"
                } else {
                    ""
                }
                val resolveBody = httpGetText(
                    url = "${cand.url}${sep}client_id=$clientId$authPart",
                    headers = mapOf("User-Agent" to USER_AGENT, "Accept" to "application/json"),
                    connectTimeoutMs = 5_000,
                    readTimeoutMs = 8_000,
                ) ?: continue
                val mediaUrl = runCatching { JSONObject(resolveBody).optString("url").trim() }.getOrDefault("")
                if (mediaUrl.startsWith("https://", ignoreCase = true)) {
                    return ResolvedAudioStream(
                        videoId = fallbackVideoId,
                        streamUrl = mediaUrl,
                        durationMs = durMs,
                        userAgent = USER_AGENT,
                        watchUrl = permalink.ifBlank {
                            if (fallbackVideoId.isNotBlank()) "https://www.youtube.com/watch?v=$fallbackVideoId" else ""
                        },
                        source = AudioStreamSource.SOUNDCLOUD.id,
                        isHls = cand.isHls,
                        contentType = cand.contentType,
                    )
                }
            }
        }
        return null
    }

    internal suspend fun resolveAudiusAudioStream(
        artist: String,
        title: String,
        expectedDurationSec: Int = 0,
        fallbackVideoId: String = "",
    ): ResolvedAudioStream? {
        val cleanedTitle = TrackMatchVerifier.cleanTitleForQuery(title).ifBlank { title }
        val query = listOf(artist, cleanedTitle).filter { it.isNotBlank() }.joinToString(" ").trim()
        if (query.length < 2) return null
        val encoded = URLEncoder.encode(query, "UTF-8")
        val body = httpGetText(
            url = "https://discoveryprovider.audius.co/v1/tracks/search?query=$encoded&app_name=PearTube",
            headers = mapOf("User-Agent" to USER_AGENT, "Accept" to "application/json"),
            connectTimeoutMs = 5_000,
            readTimeoutMs = 8_000,
        )
        if (body == null) {
            AudioStreamBalancer.recordFailure(AudioStreamSource.AUDIUS, reason = "search failed")
            return null
        }
        val data = runCatching { JSONObject(body).optJSONArray("data") }.getOrNull() ?: return null
        for (i in 0 until minOf(data.length(), 10)) {
            val item = data.optJSONObject(i) ?: continue
            if (item.has("is_streamable") && !item.optBoolean("is_streamable", true)) continue
            val tid = item.optString("id").trim()
            if (tid.isEmpty()) continue
            val candTitle = item.optString("title").trim()
            val candArtist = item.optJSONObject("user")?.optString("name").orEmpty().trim()
            val durSec = item.optInt("duration", 0).coerceAtLeast(0)
            if (!TrackMatchVerifier.isStrongMatch(
                    targetArtist = artist,
                    targetTitle = title,
                    candArtist = candArtist,
                    candTitle = candTitle,
                    candDurationSec = durSec,
                    expectedDurationSec = expectedDurationSec,
                )
            ) {
                continue
            }
            val streamUrl = "https://discoveryprovider.audius.co/v1/tracks/$tid/stream?app_name=PearTube"
            if (!verifyRangeStreamReachable(streamUrl, USER_AGENT)) continue
            val permalink = item.optString("permalink").trim().let {
                if (it.startsWith("/")) "https://audius.co$it" else it
            }
            return ResolvedAudioStream(
                videoId = fallbackVideoId,
                streamUrl = streamUrl,
                durationMs = durSec * 1000L,
                userAgent = USER_AGENT,
                watchUrl = permalink.ifBlank {
                    if (fallbackVideoId.isNotBlank()) "https://www.youtube.com/watch?v=$fallbackVideoId" else streamUrl
                },
                source = AudioStreamSource.AUDIUS.id,
                isHls = false,
                contentType = "audio/mpeg",
            )
        }
        return null
    }

    internal suspend fun resolveOdyseeAudioStream(
        artist: String,
        title: String,
        expectedDurationSec: Int = 0,
        fallbackVideoId: String = "",
    ): ResolvedAudioStream? {
        val cleanedTitle = TrackMatchVerifier.cleanTitleForQuery(title).ifBlank { title }
        val query = listOf(artist, cleanedTitle).filter { it.isNotBlank() }.joinToString(" ").trim()
        if (query.length < 2) return null
        val encoded = URLEncoder.encode(query, "UTF-8")
        val searchBody = httpGetText(
            url = "https://lighthouse.odysee.tv/search?s=$encoded&size=6",
            headers = mapOf("User-Agent" to USER_AGENT, "Accept" to "application/json"),
            connectTimeoutMs = 5_000,
            readTimeoutMs = 8_000,
        )
        if (searchBody == null) {
            AudioStreamBalancer.recordFailure(AudioStreamSource.ODYSEE, reason = "search failed")
            return null
        }
        val hits = runCatching { JSONArray(searchBody) }.getOrNull() ?: return null
        for (i in 0 until minOf(hits.length(), 6)) {
            val item = hits.optJSONObject(i) ?: continue
            val name = item.optString("name").trim()
            val claimId = item.optString("claimId").trim()
            if (name.isEmpty() || claimId.isEmpty()) continue
            val humanName = name.replace('-', ' ')
            if (!TrackMatchVerifier.isStrongMatch(
                    targetArtist = artist,
                    targetTitle = title,
                    candArtist = "",
                    candTitle = humanName,
                    expectedDurationSec = expectedDurationSec,
                )
            ) {
                continue
            }
            currentCoroutineContext().ensureActive()
            val reqJson = JSONObject()
                .put("method", "get")
                .put("params", JSONObject().put("uri", "lbry://$name#$claimId"))
            val getBody = httpPostText(
                url = "https://api.na-backend.odysee.com/api/v1/proxy",
                body = reqJson.toString(),
                headers = mapOf("Content-Type" to "application/json", "User-Agent" to USER_AGENT),
                connectTimeoutMs = 5_000,
                readTimeoutMs = 8_000,
            ) ?: continue
            val streamUrl = runCatching {
                JSONObject(getBody).optJSONObject("result")?.optString("streaming_url").orEmpty().trim()
            }.getOrDefault("")
            if (!streamUrl.startsWith("https://", ignoreCase = true)) continue
            if (!verifyRangeStreamReachable(streamUrl, USER_AGENT)) continue
            return ResolvedAudioStream(
                videoId = fallbackVideoId,
                streamUrl = streamUrl,
                durationMs = expectedDurationSec * 1000L,
                userAgent = USER_AGENT,
                watchUrl = "https://odysee.com/$name:$claimId",
                source = AudioStreamSource.ODYSEE.id,
                isHls = false,
                contentType = "video/mp4",
            )
        }
        return null
    }

    private fun verifyRangeStreamReachable(url: String, userAgent: String): Boolean {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 5_000
                readTimeout = 6_000
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", userAgent)
                setRequestProperty("Accept-Encoding", "identity")
                setRequestProperty("Range", "bytes=0-0")
            }
            val code = conn.responseCode
            val ok = code == 206 || (code == 200 && conn.contentLengthLong > 0L)
            runCatching { conn.inputStream.close() }
            ok
        } catch (_: Exception) {
            false
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    /**
     * Fetches YouTube Music's curated RDAMVM Up Next radio queue for infinite playback (matching RiPlay/RiMusic).
     * Resolves a pure ATV seed videoId from artist+title when the currently playing track is a local library file.
     */
    suspend fun fetchRadioNext(
        seedVideoId: String?,
        artist: String,
        title: String,
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 14,
    ): List<RadioTrackSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        val seedId = seedVideoId?.trim()?.takeIf { it.length == 11 } ?: run {
            val baseQuery = listOf(artist.trim(), title.trim()).filter { it.isNotEmpty() }.joinToString(" ")
            if (baseQuery.length < 2) return@withContext emptyList()
            val ytmSeed = searchYouTubeMusic(baseQuery, skipLocalMeta = true).songs
                .firstOrNull { it.videoId.length == 11 }
                ?.videoId
            ytmSeed ?: run {
                currentCoroutineContext().ensureActive()
                val candidates = discoverYouTubeVideos("$baseQuery official audio").ifEmpty {
                    currentCoroutineContext().ensureActive()
                    discoverYouTubeVideos(baseQuery)
                }
                val pick = candidates.firstOrNull { (parseDurationTextSeconds(it.durationText) ?: 0) in 60..900 }
                    ?: candidates.firstOrNull()
                pick?.videoId?.trim().orEmpty()
            }
        }
        if (seedId.length != 11) return@withContext emptyList()
        currentCoroutineContext().ensureActive()

        val now = System.currentTimeMillis()
        val rawList = radioNextCache[seedId]?.takeIf { now - it.first < RADIO_NEXT_TTL_MS }?.second ?: run {
            val payload = JSONObject()
                .put("videoId", seedId)
                .put("playlistId", "RDAMVM$seedId")
                .put("isAudioOnly", true)
            val body = ytmPost("next", payload) ?: return@withContext emptyList()
            val parsed = parseYouTubeRadioNext(body, excludeVideoIds = setOf(seedId), limit = 40)
            if (parsed.isNotEmpty()) {
                radioNextCache[seedId] = System.currentTimeMillis() to parsed
            }
            parsed
        }
        val excluded = excludeVideoIds + seedId
        rawList.filter { it.videoId !in excluded }.take(limit)
    }

    /**
     * Fetches YouTube Music's official Artist Radio station (`RDEM...` / `RDAMPL...` from `startRadioButton`).
     */
    suspend fun fetchPlaylistRadio(
        playlistId: String,
        params: String = "",
        seedVideoId: String = "",
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 35,
    ): List<RadioTrackSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        val pid = playlistId.trim()
        if (pid.isEmpty()) return@withContext emptyList()
        val cacheKey = "pl:$pid|${params.trim()}"
        val now = System.currentTimeMillis()
        val rawList = radioNextCache[cacheKey]?.takeIf { now - it.first < RADIO_NEXT_TTL_MS }?.second ?: run {
            val payload = JSONObject()
                .put("playlistId", pid)
                .put("isAudioOnly", true)
                .apply {
                    if (params.isNotBlank()) put("params", params.trim())
                    if (seedVideoId.trim().length == 11) put("videoId", seedVideoId.trim())
                }
            val body = ytmPost("next", payload) ?: return@withContext emptyList()
            val parsed = parseYouTubeRadioNext(body, excludeVideoIds = emptySet(), limit = 50)
            if (parsed.isNotEmpty()) {
                radioNextCache[cacheKey] = System.currentTimeMillis() to parsed
            }
            parsed
        }
        rawList.filter { it.videoId !in excludeVideoIds }.take(limit)
    }

    internal fun parseYouTubeRadioNext(
        body: String,
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 20,
    ): List<RadioTrackSuggestion> {
        return try {
            val root = JSONObject(body)
            val out = ArrayList<RadioTrackSuggestion>()
            val seen = HashSet<String>(excludeVideoIds)
            collectRadioRenderers(root, out, seen, limit)
            out
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            emptyList()
        }
    }

    private fun collectRadioRenderers(
        node: Any?,
        out: MutableList<RadioTrackSuggestion>,
        seen: MutableSet<String>,
        limit: Int,
    ) {
        if (node == null || out.size >= limit) return
        when (node) {
            is JSONObject -> {
                val renderer = node.optJSONObject("playlistPanelVideoRenderer")
                if (renderer != null) {
                    parseRadioRenderer(renderer)?.let { track ->
                        if (seen.add(track.videoId)) {
                            out.add(track)
                        }
                    }
                    if (out.size >= limit) return
                }
                val keys = node.keys()
                while (keys.hasNext() && out.size < limit) {
                    val key = keys.next()
                    if (key == "playlistPanelVideoRenderer") continue
                    collectRadioRenderers(node.opt(key), out, seen, limit)
                }
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    if (out.size >= limit) break
                    collectRadioRenderers(node.opt(i), out, seen, limit)
                }
            }
        }
    }

    private fun parseRadioRenderer(r: JSONObject): RadioTrackSuggestion? {
        val videoId = r.optString("videoId").trim()
        if (videoId.length != 11) return null
        val rawTitle = readYtText(r.optJSONObject("title")).trim()
        if (rawTitle.isEmpty()) return null
        val durationText = readYtText(r.optJSONObject("lengthText")).trim()
        val durationSecs = parseDurationTextSeconds(durationText) ?: return null
        // Skip very short bumpers or hour-long full-album compilations in radio autoplay.
        if (durationSecs < 45 || durationSecs > 1200) return null

        val shortByline = readYtText(r.optJSONObject("shortBylineText")).trim()
        val longRuns = r.optJSONObject("longBylineText")?.optJSONArray("runs")
        var artist = shortByline
        var album = ""
        if (longRuns != null) {
            for (i in 0 until longRuns.length()) {
                val run = longRuns.optJSONObject(i) ?: continue
                val text = run.optString("text").trim()
                if (text.isEmpty() || text == "•" || text == "·" || text == "&" || text == ",") continue
                val pageType = run.optJSONObject("navigationEndpoint")
                    ?.optJSONObject("browseEndpoint")
                    ?.optJSONObject("browseEndpointContextSupportedConfigs")
                    ?.optJSONObject("browseEndpointContextMusicConfig")
                    ?.optString("pageType")
                    .orEmpty()
                if (artist.isEmpty() && (pageType.contains("ARTIST") || i == 0)) {
                    artist = text
                } else if (album.isEmpty() && pageType == "MUSIC_PAGE_TYPE_ALBUM") {
                    album = text
                }
            }
        }
        val cleanedTitle = cleanMediaTitle(rawTitle).ifBlank { rawTitle }
        val cleanedArtist = cleanChannelName(artist.substringBefore(" • ").substringBefore(" · ").trim())
        val rawThumb = lastThumbnailUrl(r.optJSONObject("thumbnail")?.optJSONArray("thumbnails"))
        val upsizedThumb = normalizeThumb(rawThumb).let { url ->
            if (url.contains("lh3.googleusercontent.com")) {
                YT_THUMB_SIZE_RE.replace(url, "=w544-h544-l90-rj")
            } else {
                url.ifBlank { "https://i.ytimg.com/vi/$videoId/hqdefault.jpg" }
            }
        }
        return RadioTrackSuggestion(
            videoId = videoId,
            title = cleanedTitle,
            artist = cleanedArtist,
            album = album,
            durationSecs = durationSecs,
            artUrl = upsizedThumb,
        )
    }

    private suspend fun ytmPost(
        endpoint: String,
        payload: JSONObject,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String? {
        val clientVersion = "1.20261101.01.00"
        payload.put(
            "context",
            JSONObject().put(
                "client",
                JSONObject()
                    .put("clientName", "WEB_REMIX")
                    .put("clientVersion", clientVersion)
                    .put("hl", "en")
                    .put("gl", "US"),
            ),
        )
        return httpPostText(
            url = "https://music.youtube.com/youtubei/v1/$endpoint?prettyPrint=false",
            body = payload.toString(),
            headers = mapOf(
                "Content-Type" to "application/json",
                "User-Agent" to USER_AGENT,
                "Origin" to "https://music.youtube.com",
                "Referer" to "https://music.youtube.com/",
                "Accept-Language" to "en-US,en;q=0.9",
                "X-YouTube-Client-Name" to "67",
                "X-YouTube-Client-Version" to clientVersion,
                "Cookie" to YT_CONSENT_COOKIE,
            ),
            connectTimeoutMs = connectTimeoutMs,
            readTimeoutMs = readTimeoutMs,
        )
    }

    private fun upsizeYtmThumb(rawUrl: String, fallbackVideoId: String = ""): String {
        val norm = normalizeThumb(rawUrl)
        return when {
            norm.contains("googleusercontent.com") -> YT_THUMB_SIZE_RE.replace(norm, "=w544-h544-l90-rj")
            norm.isNotEmpty() -> norm
            fallbackVideoId.length == 11 -> "https://i.ytimg.com/vi/$fallbackVideoId/hqdefault.jpg"
            else -> ""
        }
    }

    /**
     * Resolves canonical album metadata (album name, browseId, year, track number, high-res art)
     * for a streaming song when the search/source row omitted its album.
     */
    suspend fun resolveTrackAlbumMeta(
        videoId: String?,
        artist: String,
        title: String,
        albumBrowseId: String = "",
    ): ResolvedTrackAlbumMeta? = withContext(Dispatchers.IO) {
        val cleanVid = videoId?.trim().orEmpty()
        val cleanArtist = artist.trim()
        val cleanTitle = title.trim()
        val cleanBrowseId = albumBrowseId.trim()
        val cacheKey = when {
            cleanVid.length == 11 -> "vid:$cleanVid"
            cleanBrowseId.isNotEmpty() -> "bid:$cleanBrowseId|${fold(cleanTitle)}"
            else -> "sig:${fold(cleanArtist)}|${fold(cleanTitle)}"
        }
        val now = System.currentTimeMillis()
        trackAlbumMetaCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }

        // Step 1: Query local P2P metadata first whenever loopback API is configured
        if (localApiBaseUrl != null) {
            val term = listOf(extractPrimaryArtist(cleanArtist), cleanTitle)
                .filter { it.isNotBlank() }
                .joinToString(" ")
            if (term.length >= 2) {
                val hits = localMetaClient.searchMeta(kind = "album", query = term, limit = 6)
                val first = hits.firstOrNull { it.title.isNotBlank() }
                if (first != null) {
                    val artUrl = resolveLocalArtUrl(first.posterUrl, first.posterHash)
                    if (first.thumbHash.isNotBlank()) {
                        ThumbHash.rememberThumbHash(first.id, first.thumbHash)
                        if (artUrl.isNotBlank()) ThumbHash.rememberThumbHash(artUrl, first.thumbHash)
                    }
                    val localResolved = ResolvedTrackAlbumMeta(
                        album = first.title,
                        albumBrowseId = first.id,
                        artist = first.subtitle.ifBlank { cleanArtist },
                        year = first.year?.toString().orEmpty(),
                        artUrl = artUrl,
                    )
                    trackAlbumMetaCache[cacheKey] = System.currentTimeMillis() to localResolved
                    if (artUrl.isNotBlank()) {
                        rememberAlbumArtUrl(localResolved.artist, localResolved.album, artUrl)
                    }
                    return@withContext localResolved
                }
            }
        }

        // Step 2: Fail closed with zero clearnet calls
        if (failClosedMeta) return@withContext null

        var resolved: ResolvedTrackAlbumMeta? = null
        if (cleanVid.length == 11) {
            val nextBody = ytmPost(
                "next",
                JSONObject()
                    .put("videoId", cleanVid)
                    .put("isAudioOnly", true),
            )
            if (nextBody != null) {
                resolved = parseYtmNextTrackMeta(nextBody, cleanVid)
            }
        }

        val targetBrowseId = resolved?.albumBrowseId?.takeIf { it.isNotBlank() } ?: cleanBrowseId
        val needsAlbumTitle = resolved?.album.isNullOrBlank() ||
            resolved?.album.equals(cleanTitle, ignoreCase = true)
        if (targetBrowseId.isNotEmpty() && (needsAlbumTitle || resolved?.trackNumber == null)) {
            val albumPage = loadYtmAlbum(
                browseId = targetBrowseId,
                artist = resolved?.artist?.ifBlank { cleanArtist } ?: cleanArtist,
                albumTitle = resolved?.album.orEmpty(),
            )
            if (albumPage != null) {
                val trackIdx = albumPage.tracks.indexOfFirst { t ->
                    (cleanVid.length == 11 && t.videoId == cleanVid) ||
                        (cleanTitle.isNotBlank() && fold(t.title) == fold(cleanTitle))
                }.takeIf { it >= 0 }?.plus(1)
                resolved = ResolvedTrackAlbumMeta(
                    album = albumPage.title.ifBlank { resolved?.album.orEmpty() },
                    albumBrowseId = albumPage.browseId.ifBlank { targetBrowseId },
                    artist = albumPage.artist.ifBlank { resolved?.artist.orEmpty() }.ifBlank { cleanArtist },
                    year = albumPage.year.ifBlank { resolved?.year.orEmpty() },
                    artUrl = albumPage.artUrl.ifBlank { resolved?.artUrl.orEmpty() },
                    trackNumber = trackIdx ?: resolved?.trackNumber,
                )
            }
        }

        // Enrich with canonical studio-album IDs (Deezer album ID and/or MusicBrainz release UUID)
        // and replace compilation/soundtrack guesses with the real studio album.
        val needsCanonical = resolved == null ||
            resolved.album.isBlank() ||
            isLikelyCompilationAlbum(resolved.album) ||
            (resolved.mbid.isBlank() && resolved.dzAlbum.isBlank())
        if (needsCanonical) {
            val primaryArt = extractPrimaryArtist(cleanArtist)
            val term = listOf(primaryArt, cleanTitle).filter { it.isNotBlank() }.joinToString(" ")
            if (term.length >= 2) {
                // 1. Structured Deezer artist + track query: fast, high studio-album accuracy, canonical album ID.
                val dzQuery = if (primaryArt.isNotBlank() && cleanTitle.isNotBlank()) {
                    "artist:\"$primaryArt\" track:\"$cleanTitle\""
                } else {
                    term
                }
                val dzEncoded = URLEncoder.encode(dzQuery, "UTF-8")
                val dzBody = httpGetText(
                    url = "https://api.deezer.com/search/track?q=$dzEncoded&limit=8",
                    headers = mapOf("Accept" to "application/json"),
                )
                val fromDz = dzBody?.let { parseDeezerTrackAlbumMeta(it, cleanArtist, cleanTitle) }

                // 2. MusicBrainz official studio-album lookup (canonical mbid -> Cover Art Archive).
                var fromMb: ResolvedTrackAlbumMeta? = null
                if (primaryArt.isNotBlank() && cleanTitle.isNotBlank()) {
                    val mbQ = URLEncoder.encode("recording:\"$cleanTitle\" AND artist:\"$primaryArt\"", "UTF-8")
                    val mbBody = httpGetText(
                        url = "https://musicbrainz.org/ws/2/recording?query=$mbQ&fmt=json&limit=8",
                        headers = mapOf(
                            "Accept" to "application/json",
                            "User-Agent" to USER_AGENT,
                        ),
                    )
                    fromMb = mbBody?.let { parseMusicBrainzTrackAlbumMeta(it, cleanArtist, cleanTitle) }
                }

                // 3. iTunes fallback only if both Deezer and MusicBrainz missed a studio album.
                var fromItunes: ResolvedTrackAlbumMeta? = null
                val haveStudio = (fromMb != null && !isLikelyCompilationAlbum(fromMb.album)) ||
                    (fromDz != null && !isLikelyCompilationAlbum(fromDz.album))
                if (!haveStudio && (resolved == null || resolved.album.isBlank())) {
                    val encoded = URLEncoder.encode(term, "UTF-8")
                    val body = httpGetText(
                        url = "https://itunes.apple.com/search?term=$encoded&media=music&entity=song&limit=15",
                        headers = mapOf("Accept" to "application/json"),
                    )
                    fromItunes = body?.let { parseItunesTrackAlbumMeta(it, cleanArtist, cleanTitle) }
                }

                val bestStudio = listOfNotNull(fromMb, fromDz, fromItunes)
                    .firstOrNull { it.album.isNotBlank() && !isLikelyCompilationAlbum(it.album) }
                    ?: listOfNotNull(fromDz, fromMb, fromItunes).firstOrNull { it.album.isNotBlank() }

                if (bestStudio != null) {
                    val replaceExistingAlbum = resolved == null ||
                        resolved.album.isBlank() ||
                        isLikelyCompilationAlbum(resolved.album)
                    resolved = ResolvedTrackAlbumMeta(
                        album = if (replaceExistingAlbum) bestStudio.album else resolved?.album.orEmpty(),
                        albumBrowseId = resolved?.albumBrowseId.orEmpty(),
                        artist = resolved?.artist?.takeIf { it.isNotBlank() } ?: bestStudio.artist,
                        year = resolved?.year?.takeIf { it.isNotBlank() }
                            ?: fromMb?.year?.takeIf { it.isNotBlank() }
                            ?: fromItunes?.year?.takeIf { it.isNotBlank() }
                            ?: bestStudio.year,
                        artUrl = if (replaceExistingAlbum) {
                            fromDz?.artUrl?.takeIf { it.isNotBlank() }
                                ?: fromMb?.artUrl?.takeIf { it.isNotBlank() }
                                ?: bestStudio.artUrl
                        } else {
                            resolved?.artUrl?.takeIf { it.isNotBlank() }
                                ?: fromDz?.artUrl?.takeIf { it.isNotBlank() }
                                ?: bestStudio.artUrl
                        },
                        trackNumber = resolved?.trackNumber ?: bestStudio.trackNumber,
                        mbid = fromMb?.mbid?.takeIf { it.isNotBlank() } ?: resolved?.mbid.orEmpty(),
                        dzAlbum = fromDz?.dzAlbum?.takeIf { it.isNotBlank() } ?: resolved?.dzAlbum.orEmpty(),
                    )
                }
            }
        }

        if (resolved != null && (resolved.album.isNotBlank() || resolved.artUrl.isNotBlank())) {
            trackAlbumMetaCache[cacheKey] = System.currentTimeMillis() to resolved
            if (resolved.album.isNotBlank() && resolved.artUrl.isNotBlank()) {
                rememberAlbumArtUrl(resolved.artist.ifBlank { cleanArtist }, resolved.album, resolved.artUrl)
            }
        }
        resolved
    }

    internal fun parseYtmNextTrackMeta(body: String, targetVideoId: String): ResolvedTrackAlbumMeta? {
        return try {
            val root = JSONObject(body)
            var matched: ResolvedTrackAlbumMeta? = null
            var firstAny: ResolvedTrackAlbumMeta? = null
            fun walk(node: Any?) {
                if (matched != null || node == null) return
                when (node) {
                    is JSONObject -> {
                        val r = node.optJSONObject("playlistPanelVideoRenderer")
                        if (r != null) {
                            val vid = r.optString("videoId").trim()
                            val runs = r.optJSONObject("longBylineText")?.optJSONArray("runs")
                            var artist = ""
                            var album = ""
                            var albumBrowseId = ""
                            var year = ""
                            if (runs != null) {
                                for (i in 0 until runs.length()) {
                                    val run = runs.optJSONObject(i) ?: continue
                                    val text = run.optString("text").trim()
                                    if (text.isEmpty() || text == "•" || text == "·" || text == "&" || text == ",") continue
                                    val be = run.optJSONObject("navigationEndpoint")?.optJSONObject("browseEndpoint")
                                    val bid = be?.optString("browseId").orEmpty().trim()
                                    val pt = be?.optJSONObject("browseEndpointContextSupportedConfigs")
                                        ?.optJSONObject("browseEndpointContextMusicConfig")
                                        ?.optString("pageType")
                                        .orEmpty()
                                    when {
                                        pt == "MUSIC_PAGE_TYPE_ARTIST" && artist.isEmpty() -> artist = text
                                        pt == "MUSIC_PAGE_TYPE_ALBUM" && album.isEmpty() -> {
                                            album = text
                                            albumBrowseId = bid
                                        }
                                        YEAR_FOUR_RE.matches(text) && year.isEmpty() -> year = text
                                        artist.isEmpty() && i == 0 -> artist = text
                                    }
                                }
                            }
                            if (artist.isEmpty()) {
                                artist = readYtText(r.optJSONObject("shortBylineText")).trim()
                            }
                            val thumb = upsizeYtmThumb(
                                lastThumbnailUrl(r.optJSONObject("thumbnail")?.optJSONArray("thumbnails")),
                                fallbackVideoId = vid,
                            )
                            val candidate = ResolvedTrackAlbumMeta(
                                album = album.trim(),
                                albumBrowseId = albumBrowseId,
                                artist = cleanChannelName(artist.substringBefore(" • ").substringBefore(" · ").trim()),
                                year = year,
                                artUrl = thumb,
                            )
                            if (firstAny == null) firstAny = candidate
                            if (targetVideoId.isEmpty() || vid == targetVideoId) {
                                matched = candidate
                            }
                            return
                        }
                        val keys = node.keys()
                        while (keys.hasNext() && matched == null) {
                            val key = keys.next()
                            if (key == "playlistPanelVideoRenderer") continue
                            walk(node.opt(key))
                        }
                    }
                    is JSONArray -> {
                        for (i in 0 until node.length()) {
                            if (matched != null) break
                            walk(node.opt(i))
                        }
                    }
                }
            }
            walk(root)
            matched ?: firstAny
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun isLikelyCompilationAlbum(albumName: String): Boolean {
        val f = fold(albumName)
        if (f.isEmpty()) return false
        return f.contains("greatest hits") ||
            f.contains("best of") ||
            f.contains("anthology") ||
            f.contains("compilation") ||
            f.contains("soundtrack") ||
            f.contains("motion picture") ||
            f.contains("original score") ||
            f.contains("essential") ||
            f.contains("now that s what i call") ||
            f.contains("x games") ||
            f.contains("hits of") ||
            f.contains("various artists")
    }

    internal fun parseItunesTrackAlbumMeta(
        body: String,
        artist: String,
        title: String,
    ): ResolvedTrackAlbumMeta? {
        return try {
            val root = JSONObject(body)
            val arr = root.optJSONArray("results") ?: return null
            val targetTitle = fold(title)
            val targetArtist = fold(extractPrimaryArtist(artist))
            val wantsLive = targetTitle.contains("live") || targetTitle.contains("unplugged") || targetTitle.contains("acoustic")
            var bestScore = Int.MIN_VALUE
            var bestYear = Int.MAX_VALUE
            var best: ResolvedTrackAlbumMeta? = null
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val col = obj.optString("collectionName").trim()
                val trk = obj.optString("trackName").trim()
                val art = obj.optString("artistName").trim()
                val colArt = obj.optString("collectionArtistName").trim()
                if (col.isEmpty() || trk.isEmpty()) continue
                val fCol = fold(col)
                val fTrk = fold(trk)
                val fArt = fold(art)
                val fColArt = fold(colArt)
                var score = 0
                when {
                    targetTitle.isNotEmpty() && fTrk == targetTitle -> score += 60
                    targetTitle.isNotEmpty() && (fTrk.contains(targetTitle) || targetTitle.contains(fTrk)) -> score += 30
                    targetTitle.isNotEmpty() -> score -= 40
                }
                when {
                    targetArtist.isNotEmpty() && fArt == targetArtist -> score += 50
                    targetArtist.isNotEmpty() && (fArt.contains(targetArtist) || targetArtist.contains(fArt)) -> score += 25
                    targetArtist.isNotEmpty() -> score -= 50
                }
                // Strongly prefer the artist's own studio album over Various Artists compilations, soundtracks, or singles.
                if (fColArt == "various artists" || fColArt.contains("various")) score -= 55
                if (isLikelyCompilationAlbum(col)) score -= 45
                if (!wantsLive && (fCol.contains("live at") || fCol.contains("live in") || fCol.contains("unplugged") || fTrk.contains("live"))) {
                    score -= 30
                }
                if (col.endsWith(" - Single", ignoreCase = true) || fCol == fTrk) score -= 20
                if (fCol.contains("karaoke") || fCol.contains("tribute") || fCol.contains("instrumental")) score -= 70
                val trackCount = obj.optInt("trackCount", 0)
                if (trackCount >= 5) score += 15 else if (trackCount in 1..2) score -= 15
                if (fCol.contains("deluxe") || fCol.contains("expanded") || fCol.contains("remaster")) score -= 5

                val release = obj.optString("releaseDate").trim()
                val yr = if (release.length >= 4 && release.substring(0, 4).all { it.isDigit() }) {
                    release.substring(0, 4)
                } else {
                    ""
                }
                val yrNum = yr.toIntOrNull() ?: Int.MAX_VALUE
                val betterScore = score > bestScore
                val tieEarlier = kotlin.math.abs(score - bestScore) <= 5 && yrNum < bestYear
                if ((betterScore || tieEarlier) && score >= 40) {
                    bestScore = score
                    bestYear = yrNum
                    val rawArt = obj.optString("artworkUrl100").ifBlank { obj.optString("artworkUrl60") }
                    val artUrl = upsizeArtworkUrl(rawArt).takeIf { ExternalImageCache.isAllowedUrl(it) }.orEmpty()
                    val trackNo = obj.optInt("trackNumber", 0).takeIf { it > 0 }
                    best = ResolvedTrackAlbumMeta(
                        album = col.removeSuffix(" - Single").removeSuffix(" - EP").trim(),
                        artist = art.ifBlank { artist },
                        year = yr,
                        artUrl = artUrl,
                        trackNumber = trackNo,
                    )
                }
            }
            best
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun parseDeezerTrackAlbumMeta(
        body: String,
        artist: String,
        title: String,
    ): ResolvedTrackAlbumMeta? {
        return try {
            val root = JSONObject(body)
            val arr = root.optJSONArray("data") ?: return null
            val targetTitle = fold(title)
            val targetArtist = fold(extractPrimaryArtist(artist))
            var bestScore = Int.MIN_VALUE
            var best: ResolvedTrackAlbumMeta? = null
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val trk = obj.optString("title").trim()
                val art = obj.optJSONObject("artist")?.optString("name").orEmpty().trim()
                val albObj = obj.optJSONObject("album")
                val col = albObj?.optString("title").orEmpty().trim()
                if (col.isEmpty() || trk.isEmpty()) continue
                val fCol = fold(col)
                val fTrk = fold(trk)
                val fArt = fold(art)
                var score = 0
                when {
                    targetTitle.isNotEmpty() && fTrk == targetTitle -> score += 60
                    targetTitle.isNotEmpty() && (fTrk.contains(targetTitle) || targetTitle.contains(fTrk)) -> score += 30
                    targetTitle.isNotEmpty() -> score -= 40
                }
                when {
                    targetArtist.isNotEmpty() && fArt == targetArtist -> score += 50
                    targetArtist.isNotEmpty() && (fArt.contains(targetArtist) || targetArtist.contains(fArt)) -> score += 25
                    targetArtist.isNotEmpty() -> score -= 50
                }
                if (isLikelyCompilationAlbum(col)) score -= 45
                if (fCol == fTrk) score -= 15
                if (fCol.contains("karaoke") || fCol.contains("tribute") || fCol.contains("lullaby") || fArt.contains("karaoke")) {
                    score -= 75
                }
                if (score > bestScore && score >= 45) {
                    bestScore = score
                    val cover = albObj?.optString("cover_big").orEmpty()
                        .ifBlank { albObj?.optString("cover_xl").orEmpty() }
                        .ifBlank { albObj?.optString("cover_medium").orEmpty() }
                        .trim()
                        .takeIf { ExternalImageCache.isAllowedUrl(it) }
                        .orEmpty()
                    val dzId = albObj?.optLong("id", 0L)?.takeIf { it > 0L }?.toString().orEmpty()
                    best = ResolvedTrackAlbumMeta(
                        album = col,
                        artist = art.ifBlank { artist },
                        year = "",
                        artUrl = cover,
                        trackNumber = null,
                        dzAlbum = dzId,
                    )
                }
            }
            best
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun parseMusicBrainzTrackAlbumMeta(
        body: String,
        artist: String,
        title: String,
    ): ResolvedTrackAlbumMeta? {
        return try {
            val root = JSONObject(body)
            val recs = root.optJSONArray("recordings") ?: return null
            val targetTitle = fold(title)
            val targetArtist = fold(extractPrimaryArtist(artist))
            var bestRank = Int.MIN_VALUE
            var bestYear = Int.MAX_VALUE
            var best: ResolvedTrackAlbumMeta? = null
            for (i in 0 until recs.length()) {
                val rec = recs.optJSONObject(i) ?: continue
                val mbScore = rec.optInt("score", 0)
                if (mbScore < 70) continue
                val recTitle = rec.optString("title").trim()
                val fRecTitle = fold(recTitle)
                if (targetTitle.isNotEmpty() && fRecTitle != targetTitle && !fRecTitle.contains(targetTitle) && !targetTitle.contains(fRecTitle)) {
                    continue
                }
                val credits = rec.optJSONArray("artist-credit")
                val recArtist = credits?.optJSONObject(0)?.optString("name").orEmpty().trim()
                val fRecArt = fold(recArtist)
                if (targetArtist.isNotEmpty() && fRecArt.isNotEmpty() && fRecArt != targetArtist && !fRecArt.contains(targetArtist) && !targetArtist.contains(fRecArt)) {
                    continue
                }
                val releases = rec.optJSONArray("releases") ?: continue
                for (j in 0 until releases.length()) {
                    val rel = releases.optJSONObject(j) ?: continue
                    val status = rel.optString("status").trim()
                    if (status.isNotEmpty() && !status.equals("Official", ignoreCase = true)) continue
                    val rg = rel.optJSONObject("release-group") ?: continue
                    val primaryType = rg.optString("primary-type").trim()
                    if (!primaryType.equals("Album", ignoreCase = true)) continue
                    val secTypes = rg.optJSONArray("secondary-types")
                    var excluded = false
                    if (secTypes != null) {
                        for (k in 0 until secTypes.length()) {
                            val st = secTypes.optString(k).lowercase(Locale.ROOT)
                            if (st in setOf("compilation", "soundtrack", "live", "remix", "dj-mix", "mixtape/street")) {
                                excluded = true
                                break
                            }
                        }
                    }
                    if (excluded) continue
                    val relTitle = rel.optString("title").trim()
                    if (relTitle.isEmpty() || isLikelyCompilationAlbum(relTitle)) continue
                    val relId = rel.optString("id").trim()
                    val rgId = rg.optString("id").trim()
                    val hexMbid = relId.lowercase(Locale.ROOT).replace("-", "")
                    if (hexMbid.length != 32 || !hexMbid.all { it in '0'..'9' || it in 'a'..'f' }) continue
                    val date = rel.optString("date").ifBlank { rec.optString("first-release-date") }.trim()
                    val yr = if (date.length >= 4 && date.substring(0, 4).all { it.isDigit() }) date.substring(0, 4) else ""
                    val yrNum = yr.toIntOrNull() ?: Int.MAX_VALUE
                    val rank = mbScore + (if (fRecTitle == targetTitle) 20 else 0) + (if (fRecArt == targetArtist) 20 else 0)
                    if (yrNum < bestYear || (yrNum == bestYear && rank > bestRank)) {
                        bestYear = yrNum
                        bestRank = rank
                        val artUrl = if (rgId.length == 36) {
                            "https://coverartarchive.org/release-group/$rgId/front-500"
                        } else {
                            "https://coverartarchive.org/release/$relId/front-500"
                        }
                        best = ResolvedTrackAlbumMeta(
                            album = relTitle,
                            artist = recArtist.ifBlank { artist },
                            year = yr,
                            artUrl = artUrl,
                            mbid = hexMbid,
                        )
                    }
                }
            }
            best
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    suspend fun searchYouTubeMusic(
        query: String,
        skipLocalMeta: Boolean = false,
    ): YtmSearchResult = withContext(Dispatchers.IO) {
        val clean = query.trim()
        if (clean.length < 2) return@withContext YtmSearchResult(query = clean)
        val baseKey = clean.lowercase(Locale.ROOT)
        val cacheKey = if (skipLocalMeta) "ytm:$baseKey" else baseKey
        val now = System.currentTimeMillis()
        ytmSearchCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        // Step 1: Query local P2P metadata first whenever loopback API is configured
        // (skipped by callers that strictly require YouTube videoId / YTM browseId).
        if (!skipLocalMeta && localApiBaseUrl != null) {
            val metaTimeoutMs = if (failClosedMeta) 8_000 else 800
            val (albumHits, artistHits) = coroutineScope {
                val a = async { localMetaClient.searchMeta(kind = "album", query = clean, limit = 12, readTimeoutMs = metaTimeoutMs) }
                val ar = async { localMetaClient.searchMeta(kind = "artist", query = clean, limit = 8, readTimeoutMs = metaTimeoutMs) }
                a.await() to ar.await()
            }
            val albums = albumHits.mapNotNull { hit ->
                if (hit.title.isBlank()) return@mapNotNull null
                val artUrl = resolveLocalArtUrl(hit.posterUrl, hit.posterHash)
                if (hit.thumbHash.isNotBlank()) {
                    ThumbHash.rememberThumbHash(hit.id, hit.thumbHash)
                    if (artUrl.isNotBlank()) ThumbHash.rememberThumbHash(artUrl, hit.thumbHash)
                    albumArtCacheKey(hit.subtitle, hit.title)?.let { ThumbHash.rememberThumbHash("alb:$it", hit.thumbHash) }
                }
                if (artUrl.isNotBlank() && hit.subtitle.isNotBlank()) {
                    rememberAlbumArtUrl(hit.subtitle, hit.title, artUrl)
                }
                YtmAlbumSummary(
                    browseId = hit.id,
                    title = hit.title,
                    artist = hit.subtitle,
                    year = hit.year?.toString().orEmpty(),
                    subtitle = hit.subtitle,
                    artUrl = artUrl,
                )
            }
            val artists = artistHits.mapNotNull { hit ->
                if (hit.title.isBlank()) return@mapNotNull null
                val artUrl = resolveLocalArtUrl(hit.posterUrl, hit.posterHash)
                if (hit.thumbHash.isNotBlank()) {
                    ThumbHash.rememberThumbHash(hit.id, hit.thumbHash)
                    if (artUrl.isNotBlank()) ThumbHash.rememberThumbHash(artUrl, hit.thumbHash)
                }
                YtmArtistSummary(
                    browseId = hit.id,
                    name = hit.title,
                    subscribers = hit.subtitle,
                    artUrl = artUrl,
                )
            }
            val res = YtmSearchResult(query = clean, artists = artists, songs = emptyList(), albums = albums)
            if (!res.isEmpty) {
                ytmSearchCache[baseKey] = System.currentTimeMillis() to res
                return@withContext res
            }
        }
        // Step 2: Fail closed with zero clearnet calls
        if (failClosedMeta) return@withContext YtmSearchResult(query = clean)
        currentCoroutineContext().ensureActive()
        val (topBody, songsBody, artistsBody) = coroutineScope {
            val top = async { ytmPost("search", JSONObject().put("query", clean)) }
            val songs = async {
                ytmPost(
                    "search",
                    JSONObject().put("query", clean).put("params", YTM_SEARCH_SONGS_PARAMS),
                )
            }
            val artists = async {
                ytmPost(
                    "search",
                    JSONObject().put("query", clean).put("params", YTM_SEARCH_ARTISTS_PARAMS),
                )
            }
            Triple(top.await(), songs.await(), artists.await())
        }
        val parsed = mergeYtmSearchResponses(clean, topBody, songsBody, artistsBody)
        val finalResult = if (!parsed.isEmpty) {
            parsed
        } else {
            currentCoroutineContext().ensureActive()
            searchItunesMusicCatalog(clean)
        }
        if (!finalResult.isEmpty) {
            val cachedAt = System.currentTimeMillis()
            ytmSearchCache["ytm:$baseKey"] = cachedAt to finalResult
            if (!skipLocalMeta) {
                ytmSearchCache[baseKey] = cachedAt to finalResult
            }
        }
        finalResult
    }

    internal fun mergeYtmSearchResponses(
        query: String,
        topBody: String?,
        songsBody: String?,
        artistsBody: String?,
    ): YtmSearchResult {
        val top = topBody?.let { parseYtmSearch(it, query) } ?: YtmSearchResult(query = query)
        val filteredSongs = songsBody?.let { parseYtmSearch(it, query) } ?: YtmSearchResult(query = query)
        val filteredArtists = artistsBody?.let { parseYtmSearch(it, query) } ?: YtmSearchResult(query = query)

        val mergedArtists = ArrayList<YtmArtistSummary>()
        val seenArtistIds = HashSet<String>()
        for (a in top.artists + filteredArtists.artists) {
            if (a.browseId.isNotBlank() && seenArtistIds.add(a.browseId)) {
                mergedArtists.add(a)
                if (mergedArtists.size >= 15) break
            }
        }

        val mergedSongs = ArrayList<YtmSongItem>()
        val seenSongIds = HashSet<String>()
        // Prefer official Songs-filtered ATV hits first, then any ATV song from the top-result view.
        for (s in filteredSongs.songs + top.songs) {
            if (s.videoId.isNotBlank() && seenSongIds.add(s.videoId)) {
                mergedSongs.add(s)
                if (mergedSongs.size >= 20) break
            }
        }

        return YtmSearchResult(
            query = query,
            artists = mergedArtists,
            songs = mergedSongs,
            albums = top.albums.take(12),
        )
    }

    private fun formatDurationSeconds(secs: Int): String {
        if (secs <= 0) return ""
        val mins = secs / 60
        val rem = secs % 60
        return "$mins:${rem.toString().padStart(2, '0')}"
    }

    internal suspend fun searchItunesMusicCatalog(query: String): YtmSearchResult {
        val rows = fetchItunesSongs(query, 28)
        if (rows.isEmpty()) return YtmSearchResult(query = query)
        val disc = parseItunesDiscovery("featured", query, rows)
        val artists = disc.artists.take(10).map { a ->
            YtmArtistSummary(
                browseId = "itunes:artist:${a.name}",
                name = a.name,
                subscribers = a.genre.ifBlank { "Artist" },
                artUrl = a.artUrl,
            )
        }
        val songs = disc.songs.take(20).map { s ->
            YtmSongItem(
                videoId = "",
                title = s.title,
                artist = s.artist,
                artistBrowseId = if (s.artist.isNotBlank()) "itunes:artist:${s.artist}" else "",
                album = s.album,
                albumBrowseId = if (s.album.isNotBlank()) "itunes:album:${s.artist}|${s.album}" else "",
                durationText = formatDurationSeconds(s.durationSecs),
                durationSecs = s.durationSecs,
                artUrl = s.artUrl,
            )
        }
        val albums = disc.albums.take(12).map { alb ->
            YtmAlbumSummary(
                browseId = "itunes:album:${alb.artist}|${alb.title}",
                title = alb.title,
                artist = alb.artist,
                year = alb.year,
                subtitle = listOfNotNull(alb.artist.takeIf { it.isNotBlank() }, alb.year.takeIf { it.isNotBlank() }).joinToString(" • "),
                artUrl = alb.artUrl,
            )
        }
        return YtmSearchResult(query = query, artists = artists, songs = songs, albums = albums)
    }

    private suspend fun loadItunesArtistPage(artistName: String, browseId: String): YtmArtistPage? {
        val clean = artistName.trim().ifBlank { browseId.removePrefix("itunes:artist:").trim() }
        if (clean.length < 2) return null
        val rows = fetchItunesSongs(clean, 36)
        if (rows.isEmpty()) return null
        val disc = parseItunesDiscovery("featured", clean, rows)
        val targetFold = fold(clean)
        val matchedSongs = disc.songs.filter { fold(it.artist).contains(targetFold) }.ifEmpty { disc.songs }
        val matchedAlbums = disc.albums.filter { fold(it.artist).contains(targetFold) }.ifEmpty { disc.albums }
        val art = disc.artists.firstOrNull { fold(it.name) == targetFold }?.artUrl
            ?: matchedSongs.firstOrNull()?.artUrl.orEmpty()
        return YtmArtistPage(
            browseId = browseId.ifBlank { "itunes:artist:$clean" },
            name = clean,
            artUrl = art,
            topSongs = matchedSongs.take(15).map { s ->
                YtmSongItem(
                    videoId = "",
                    title = s.title,
                    artist = s.artist,
                    album = s.album,
                    durationText = formatDurationSeconds(s.durationSecs),
                    durationSecs = s.durationSecs,
                    artUrl = s.artUrl,
                )
            },
            albums = matchedAlbums.take(12).map { alb ->
                YtmAlbumSummary(
                    browseId = "itunes:album:${alb.artist}|${alb.title}",
                    title = alb.title,
                    artist = alb.artist,
                    year = alb.year,
                    artUrl = alb.artUrl,
                )
            },
        )
    }

    private suspend fun loadItunesAlbumPage(artist: String, albumTitle: String, browseId: String): YtmAlbumPage? {
        val rawSpec = browseId.removePrefix("itunes:album:")
        val cleanArtist = artist.trim().ifBlank { rawSpec.substringBefore('|', "").trim() }
        val cleanAlbum = albumTitle.trim().ifBlank { rawSpec.substringAfter('|', "").trim() }
        val query = listOf(cleanArtist, cleanAlbum).filter { it.isNotEmpty() }.joinToString(" ")
        if (query.length < 2) return null
        val rows = fetchItunesSongs(query, 30)
        if (rows.isEmpty()) return null
        val disc = parseItunesDiscovery("featured", query, rows)
        val albumFold = fold(cleanAlbum)
        val tracks = disc.songs.filter { albumFold.isEmpty() || fold(it.album).contains(albumFold) }.ifEmpty { disc.songs }
        val first = tracks.firstOrNull() ?: return null
        return YtmAlbumPage(
            browseId = browseId.ifBlank { "itunes:album:$cleanArtist|$cleanAlbum" },
            title = cleanAlbum.ifBlank { first.album.ifBlank { query } },
            artist = cleanArtist.ifBlank { first.artist },
            artUrl = first.artUrl,
            tracks = tracks.take(25).map { s ->
                YtmSongItem(
                    videoId = "",
                    title = s.title,
                    artist = s.artist,
                    album = s.album,
                    durationText = formatDurationSeconds(s.durationSecs),
                    durationSecs = s.durationSecs,
                    artUrl = s.artUrl,
                )
            },
        )
    }

    internal fun isYtmArtistBrowseId(rawId: String): Boolean {
        val clean = rawId.trim()
        if (clean.isEmpty() || clean.contains(':')) return false
        return clean.startsWith("UC") || clean.startsWith("MPAD") || clean.startsWith("FE")
    }

    internal fun isYtmAlbumBrowseId(rawId: String): Boolean {
        val clean = rawId.trim()
        if (clean.isEmpty() || clean.contains(':')) return false
        return clean.startsWith("MPREb_") || clean.startsWith("OLAK5uy_") || clean.startsWith("FE")
    }

    suspend fun loadYtmArtist(browseId: String?, artistName: String = ""): YtmArtistPage? = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext null
        val rawId = browseId?.trim().orEmpty()
        val resolvedName = artistName.trim().ifBlank { rawId.removePrefix("itunes:artist:").trim() }
        val resolvedId = rawId.takeIf { isYtmArtistBrowseId(it) } ?: run {
            if (resolvedName.length < 2) return@withContext null
            val res = searchYouTubeMusic(resolvedName, skipLocalMeta = true)
            val targetFold = fold(resolvedName)
            res.artists.firstOrNull { isYtmArtistBrowseId(it.browseId) && fold(it.name) == targetFold }?.browseId
                ?: res.artists.firstOrNull { isYtmArtistBrowseId(it.browseId) }?.browseId
                ?: res.songs.firstOrNull { isYtmArtistBrowseId(it.artistBrowseId) }?.artistBrowseId
                .orEmpty()
        }
        val cacheKey = resolvedId.ifEmpty { "itunes:artist:$resolvedName" }
        val now = System.currentTimeMillis()
        ytmArtistCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        currentCoroutineContext().ensureActive()
        val ytmParsed = if (resolvedId.isNotEmpty()) {
            ytmPost("browse", JSONObject().put("browseId", resolvedId))
                ?.let { parseYtmArtistPage(it, resolvedId, fallbackName = resolvedName) }
        } else {
            null
        }
        val parsed = ytmParsed ?: run {
            currentCoroutineContext().ensureActive()
            loadItunesArtistPage(resolvedName, cacheKey)
        } ?: return@withContext null
        ytmArtistCache[cacheKey] = System.currentTimeMillis() to parsed
        parsed
    }

    suspend fun loadYtmAlbum(
        browseId: String?,
        artist: String = "",
        albumTitle: String = "",
    ): YtmAlbumPage? = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext null
        val rawId = browseId?.trim().orEmpty()
        val resolvedId = rawId.takeIf { isYtmAlbumBrowseId(it) } ?: run {
            val query = listOf(artist.trim(), albumTitle.trim()).filter { it.isNotEmpty() }.joinToString(" ")
            if (query.length < 2) return@withContext null
            val res = searchYouTubeMusic(query, skipLocalMeta = true)
            val targetAlbum = fold(albumTitle)
            res.albums.firstOrNull { isYtmAlbumBrowseId(it.browseId) && targetAlbum.isNotEmpty() && fold(it.title).contains(targetAlbum) }?.browseId
                ?: res.albums.firstOrNull { isYtmAlbumBrowseId(it.browseId) }?.browseId
                ?: res.songs.firstOrNull { isYtmAlbumBrowseId(it.albumBrowseId) }?.albumBrowseId
                .orEmpty()
        }
        val cacheKey = resolvedId.ifEmpty { rawId.ifBlank { "itunes:album:${artist.trim()}|${albumTitle.trim()}" } }
        val now = System.currentTimeMillis()
        ytmAlbumCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        val ytmParsed = if (resolvedId.isNotEmpty()) {
            ytmPost("browse", JSONObject().put("browseId", resolvedId))
                ?.let { parseYtmAlbumPage(it, resolvedId, fallbackTitle = albumTitle, fallbackArtist = artist) }
        } else {
            null
        }
        val parsed = ytmParsed ?: loadItunesAlbumPage(artist, albumTitle, cacheKey) ?: return@withContext null
        ytmAlbumCache[cacheKey] = System.currentTimeMillis() to parsed
        parsed
    }

    internal fun parseYtmSearch(body: String, query: String): YtmSearchResult {
        return try {
            val root = JSONObject(body)
            val artists = ArrayList<YtmArtistSummary>()
            val songs = ArrayList<YtmSongItem>()
            val albums = ArrayList<YtmAlbumSummary>()
            val seenArtists = HashSet<String>()
            val seenSongs = HashSet<String>()
            val seenAlbums = HashSet<String>()
            collectYtmSearchItems(root, artists, songs, albums, seenArtists, seenSongs, seenAlbums)
            YtmSearchResult(
                query = query,
                artists = artists.take(15),
                songs = songs.take(20),
                albums = albums.take(12),
            )
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            YtmSearchResult(query = query)
        }
    }

    private fun collectYtmSearchItems(
        node: Any?,
        artists: MutableList<YtmArtistSummary>,
        songs: MutableList<YtmSongItem>,
        albums: MutableList<YtmAlbumSummary>,
        seenArtists: MutableSet<String>,
        seenSongs: MutableSet<String>,
        seenAlbums: MutableSet<String>,
        defaultArtist: String = "",
    ) {
        if (node == null) return
        when (node) {
            is JSONObject -> {
                val card = node.optJSONObject("musicCardShelfRenderer")
                if (card != null) {
                    parseYtmCardShelfTopResult(card, artists, songs, albums, seenArtists, seenSongs, seenAlbums)
                }
                val row = node.optJSONObject("musicResponsiveListItemRenderer")
                if (row != null) {
                    parseYtmListRow(row, artists, songs, albums, seenArtists, seenSongs, seenAlbums, defaultArtist)
                    return
                }
                val keys = node.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    if (k == "musicCardShelfRenderer" || k == "musicResponsiveListItemRenderer") continue
                    collectYtmSearchItems(node.opt(k), artists, songs, albums, seenArtists, seenSongs, seenAlbums, defaultArtist)
                }
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    collectYtmSearchItems(node.opt(i), artists, songs, albums, seenArtists, seenSongs, seenAlbums, defaultArtist)
                }
            }
        }
    }

    private fun extractMusicVideoType(node: Any?, skipContents: Boolean = false): String {
        if (node == null) return ""
        when (node) {
            is JSONObject -> {
                val direct = node.optString("musicVideoType").trim()
                if (direct.isNotEmpty()) return direct
                val keys = node.keys()
                while (keys.hasNext()) {
                    val key = keys.next()
                    if (skipContents && key == "contents") continue
                    val found = extractMusicVideoType(node.opt(key), skipContents = false)
                    if (found.isNotEmpty()) return found
                }
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    val found = extractMusicVideoType(node.opt(i), skipContents = false)
                    if (found.isNotEmpty()) return found
                }
            }
        }
        return ""
    }

    /**
     * Only official YouTube Music audio tracks (`MUSIC_VIDEO_TYPE_ATV`) belong in Music search results;
     * regular YouTube videos (`UGC` / `OMV`) and podcast episodes (`PODCAST_EPISODE`) are excluded.
     */
    private fun isPureYtmSong(node: JSONObject, subtitle: String, skipContents: Boolean = false): Boolean {
        val vtype = extractMusicVideoType(node, skipContents = skipContents)
        if (vtype.isNotEmpty()) return vtype == "MUSIC_VIDEO_TYPE_ATV"
        val firstPart = subtitle.substringBefore("•").trim()
        if (firstPart.equals("Video", ignoreCase = true) ||
            firstPart.equals("Episode", ignoreCase = true) ||
            firstPart.equals("Podcast", ignoreCase = true) ||
            firstPart.equals("Playlist", ignoreCase = true) ||
            firstPart.equals("Profile", ignoreCase = true) ||
            firstPart.equals("Show", ignoreCase = true)
        ) {
            return false
        }
        if (subtitle.contains(" views", ignoreCase = true)) return false
        return true
    }

    private fun parseYtmCardShelfTopResult(
        card: JSONObject,
        artists: MutableList<YtmArtistSummary>,
        songs: MutableList<YtmSongItem>,
        albums: MutableList<YtmAlbumSummary>,
        seenArtists: MutableSet<String>,
        seenSongs: MutableSet<String>,
        seenAlbums: MutableSet<String>,
    ) {
        val titleRuns = card.optJSONObject("title")?.optJSONArray("runs")
        val title = readYtText(card.optJSONObject("title")).trim()
        val subtitle = readYtText(card.optJSONObject("subtitle")).trim()
        val nav = titleRuns?.optJSONObject(0)?.optJSONObject("navigationEndpoint")
            ?: card.optJSONObject("onTap")
        val browse = nav?.optJSONObject("browseEndpoint")
        val browseId = browse?.optString("browseId").orEmpty().trim()
        val pageType = browse?.optJSONObject("browseEndpointContextSupportedConfigs")
            ?.optJSONObject("browseEndpointContextMusicConfig")
            ?.optString("pageType")
            .orEmpty()
        val watchVideoId = nav?.optJSONObject("watchEndpoint")?.optString("videoId").orEmpty().trim()
        val thumb = upsizeYtmThumb(
            lastThumbnailUrl(
                card.optJSONObject("thumbnail")
                    ?.optJSONObject("musicThumbnailRenderer")
                    ?.optJSONObject("thumbnail")
                    ?.optJSONArray("thumbnails"),
            ),
            fallbackVideoId = watchVideoId,
        )
        val nestedDefaultArtist = if (pageType == "MUSIC_PAGE_TYPE_ARTIST" && title.isNotEmpty()) title else ""
        when {
            pageType == "MUSIC_PAGE_TYPE_ARTIST" && browseId.isNotEmpty() && title.isNotEmpty() -> {
                if (seenArtists.add(browseId)) {
                    val subs = subtitle.substringAfter("•", "").trim().ifBlank { subtitle }
                    artists.add(0, YtmArtistSummary(browseId = browseId, name = title, subscribers = subs, artUrl = thumb))
                }
            }
            pageType == "MUSIC_PAGE_TYPE_ALBUM" && browseId.isNotEmpty() && title.isNotEmpty() -> {
                if (seenAlbums.add(browseId)) {
                    val year = YEAR_FOUR_RE.find(subtitle)?.value.orEmpty()
                    val artistPart = subtitle.split("•").map { it.trim() }
                        .firstOrNull { it.isNotEmpty() && !it.equals("Album", true) && !it.equals("EP", true) && !it.equals("Single", true) && !YEAR_FOUR_RE.matches(it) }
                        .orEmpty()
                    albums.add(0, YtmAlbumSummary(browseId = browseId, title = title, artist = artistPart, year = year, subtitle = subtitle, artUrl = thumb))
                }
            }
            watchVideoId.length == 11 && title.isNotEmpty() && isPureYtmSong(card, subtitle, skipContents = true) -> {
                if (seenSongs.add(watchVideoId)) {
                    val parts = subtitle.split("•").map { it.trim() }
                    val durText = parts.firstOrNull { DURATION_MMSS_RE.matches(it) }.orEmpty()
                    val artistPart = parts.firstOrNull {
                        it.isNotEmpty() && !it.equals("Song", true) && !it.equals("Video", true) && !DURATION_MMSS_RE.matches(it) && !it.contains("plays", true) && !it.contains("views", true)
                    }.orEmpty()
                    val menuAlbumBrowseId = extractMenuAlbumBrowseId(card.optJSONObject("menu"))
                    songs.add(
                        0,
                        YtmSongItem(
                            videoId = watchVideoId,
                            title = cleanMediaTitle(title).ifBlank { title },
                            artist = cleanChannelName(artistPart),
                            albumBrowseId = menuAlbumBrowseId,
                            durationText = durText,
                            durationSecs = parseDurationTextSeconds(durText) ?: 0,
                            artUrl = thumb,
                        ),
                    )
                }
            }
        }
        val contents = card.optJSONArray("contents")
        if (contents != null) {
            for (i in 0 until contents.length()) {
                collectYtmSearchItems(
                    contents.opt(i),
                    artists,
                    songs,
                    albums,
                    seenArtists,
                    seenSongs,
                    seenAlbums,
                    defaultArtist = nestedDefaultArtist,
                )
            }
        }
    }

    private fun extractMenuAlbumBrowseId(menu: JSONObject?): String {
        val items = menu?.optJSONObject("menuRenderer")?.optJSONArray("items") ?: return ""
        for (i in 0 until items.length()) {
            val be = items.optJSONObject(i)
                ?.optJSONObject("menuNavigationItemRenderer")
                ?.optJSONObject("navigationEndpoint")
                ?.optJSONObject("browseEndpoint")
                ?: continue
            val pt = be.optJSONObject("browseEndpointContextSupportedConfigs")
                ?.optJSONObject("browseEndpointContextMusicConfig")
                ?.optString("pageType")
                .orEmpty()
            if (pt == "MUSIC_PAGE_TYPE_ALBUM") {
                val bid = be.optString("browseId").trim()
                if (bid.isNotEmpty()) return bid
            }
        }
        return ""
    }

    private fun parseYtmListRow(
        r: JSONObject,
        artists: MutableList<YtmArtistSummary>,
        songs: MutableList<YtmSongItem>,
        albums: MutableList<YtmAlbumSummary>,
        seenArtists: MutableSet<String>,
        seenSongs: MutableSet<String>,
        seenAlbums: MutableSet<String>,
        defaultArtist: String = "",
    ) {
        val flex = r.optJSONArray("flexColumns") ?: return
        val col0 = flex.optJSONObject(0)?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")?.optJSONObject("text")
        val col1 = flex.optJSONObject(1)?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")?.optJSONObject("text")
        val title = readYtText(col0).trim()
        if (title.isEmpty()) return
        val subtitle = readYtText(col1).trim()
        val nav = r.optJSONObject("navigationEndpoint")
        val browse = nav?.optJSONObject("browseEndpoint")
        val browseId = browse?.optString("browseId").orEmpty().trim()
        val pageType = browse?.optJSONObject("browseEndpointContextSupportedConfigs")
            ?.optJSONObject("browseEndpointContextMusicConfig")
            ?.optString("pageType")
            .orEmpty()
        val videoId = r.optJSONObject("playlistItemData")?.optString("videoId").orEmpty().trim()
            .ifBlank {
                col0?.optJSONArray("runs")?.optJSONObject(0)
                    ?.optJSONObject("navigationEndpoint")
                    ?.optJSONObject("watchEndpoint")
                    ?.optString("videoId")
                    .orEmpty()
                    .trim()
            }
        val thumb = upsizeYtmThumb(
            lastThumbnailUrl(
                r.optJSONObject("thumbnail")
                    ?.optJSONObject("musicThumbnailRenderer")
                    ?.optJSONObject("thumbnail")
                    ?.optJSONArray("thumbnails"),
            ),
            fallbackVideoId = videoId,
        )

        when {
            pageType == "MUSIC_PAGE_TYPE_ARTIST" && browseId.isNotEmpty() -> {
                if (seenArtists.add(browseId)) {
                    val subs = subtitle.substringAfter("•", "").trim()
                    artists.add(YtmArtistSummary(browseId = browseId, name = title, subscribers = subs, artUrl = thumb))
                }
            }
            pageType == "MUSIC_PAGE_TYPE_ALBUM" && browseId.isNotEmpty() -> {
                if (seenAlbums.add(browseId)) {
                    val year = YEAR_FOUR_RE.find(subtitle)?.value.orEmpty()
                    val artistPart = subtitle.split("•").map { it.trim() }
                        .firstOrNull { it.isNotEmpty() && !it.equals("Album", true) && !it.equals("EP", true) && !it.equals("Single", true) && !YEAR_FOUR_RE.matches(it) }
                        .orEmpty()
                    albums.add(YtmAlbumSummary(browseId = browseId, title = title, artist = artistPart, year = year, subtitle = subtitle, artUrl = thumb))
                }
            }
            videoId.length == 11 && isPureYtmSong(r, subtitle) -> {
                if (seenSongs.add(videoId)) {
                    parseYtmSongFromRow(r, videoId, title, thumb, defaultArtist = defaultArtist)?.let { songs.add(it) }
                }
            }
        }
    }

    private fun parseYtmSongFromRow(
        r: JSONObject,
        videoId: String,
        rawTitle: String,
        thumb: String,
        defaultArtist: String = "",
        defaultAlbum: String = "",
    ): YtmSongItem? {
        val flex = r.optJSONArray("flexColumns")
        var artist = ""
        var artistBrowseId = ""
        var album = ""
        var albumBrowseId = ""
        var durationText = ""
        var playsText = ""

        if (flex != null) {
            for (c in 1 until flex.length()) {
                val runs = flex.optJSONObject(c)
                    ?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")
                    ?.optJSONObject("text")
                    ?.optJSONArray("runs") ?: continue
                for (i in 0 until runs.length()) {
                    val run = runs.optJSONObject(i) ?: continue
                    val text = run.optString("text").trim()
                    if (text.isEmpty() || text == "•" || text == "·" || text == "&" || text == ",") continue
                    val be = run.optJSONObject("navigationEndpoint")?.optJSONObject("browseEndpoint")
                    val bid = be?.optString("browseId").orEmpty().trim()
                    val pt = be?.optJSONObject("browseEndpointContextSupportedConfigs")
                        ?.optJSONObject("browseEndpointContextMusicConfig")
                        ?.optString("pageType")
                        .orEmpty()
                    when {
                        pt == "MUSIC_PAGE_TYPE_ARTIST" -> {
                            if (artist.isEmpty()) {
                                artist = text
                                artistBrowseId = bid
                            }
                        }
                        pt == "MUSIC_PAGE_TYPE_ALBUM" -> {
                            if (album.isEmpty()) {
                                album = text
                                albumBrowseId = bid
                            }
                        }
                        DURATION_MMSS_RE.matches(text) -> durationText = text
                        text.contains("play", ignoreCase = true) || text.contains("view", ignoreCase = true) -> playsText = text
                        !text.equals("Song", true) && !text.equals("Video", true) && artist.isEmpty() && c == 1 -> {
                            artist = text
                        }
                    }
                }
            }
        }
        if (albumBrowseId.isEmpty()) {
            albumBrowseId = extractMenuAlbumBrowseId(r.optJSONObject("menu"))
        }
        if (durationText.isEmpty()) {
            val fixed = r.optJSONArray("fixedColumns")
            val fixedText = readYtText(
                fixed?.optJSONObject(0)
                    ?.optJSONObject("musicResponsiveListItemFixedColumnRenderer")
                    ?.optJSONObject("text"),
            ).trim()
            if (DURATION_MMSS_RE.matches(fixedText)) {
                durationText = fixedText
            }
        }
        val cleanTitle = cleanMediaTitle(rawTitle).ifBlank { rawTitle }
        val cleanArtist = cleanChannelName(artist.ifBlank { defaultArtist })
        return YtmSongItem(
            videoId = videoId,
            title = cleanTitle,
            artist = cleanArtist,
            artistBrowseId = artistBrowseId,
            album = album.ifBlank { defaultAlbum },
            albumBrowseId = albumBrowseId,
            durationText = durationText,
            durationSecs = parseDurationTextSeconds(durationText) ?: 0,
            playsText = playsText,
            artUrl = thumb,
        )
    }

    internal fun parseYtmArtistPage(body: String, browseId: String, fallbackName: String = ""): YtmArtistPage? {
        return try {
            val root = JSONObject(body)
            val headerObj = root.optJSONObject("header")
            val immersive = headerObj?.optJSONObject("musicImmersiveHeaderRenderer")
            val visual = headerObj?.optJSONObject("musicVisualHeaderRenderer")
            val hdr = immersive ?: visual
            val name = readYtText(hdr?.optJSONObject("title")).trim().ifBlank { fallbackName.trim() }
            if (name.isEmpty()) return null
            val listeners = readYtText(immersive?.optJSONObject("monthlyListenerCount")).trim()
                .ifBlank { readYtText(immersive?.optJSONObject("subscriptionButton")?.optJSONObject("subscribeButtonRenderer")?.optJSONObject("longSubscriberCountText")).trim() }
            val description = readYtText(immersive?.optJSONObject("description")).trim()
            val radioWatch = (immersive?.optJSONObject("startRadioButton") ?: visual?.optJSONObject("startRadioButton"))
                ?.optJSONObject("buttonRenderer")
                ?.optJSONObject("navigationEndpoint")
                ?.optJSONObject("watchEndpoint")
            val radioPlaylistId = radioWatch?.optString("playlistId").orEmpty().trim()
            val radioParams = radioWatch?.optString("params").orEmpty().trim()
            val radioVideoId = radioWatch?.optString("videoId").orEmpty().trim()
            val artUrl = upsizeYtmThumb(
                lastThumbnailUrl(
                    hdr?.optJSONObject("thumbnail")
                        ?.optJSONObject("musicThumbnailRenderer")
                        ?.optJSONObject("thumbnail")
                        ?.optJSONArray("thumbnails")
                        ?: visual?.optJSONObject("foregroundThumbnail")
                            ?.optJSONObject("musicThumbnailRenderer")
                            ?.optJSONObject("thumbnail")
                            ?.optJSONArray("thumbnails"),
                ),
            )

            val topSongs = ArrayList<YtmSongItem>()
            val albums = ArrayList<YtmAlbumSummary>()
            val singles = ArrayList<YtmAlbumSummary>()
            val related = ArrayList<YtmArtistSummary>()
            val seenSongs = HashSet<String>()
            val seenAlbums = HashSet<String>()
            val seenRelated = HashSet<String>()
            var songsBrowseId = ""
            var songsBrowseParams = ""
            var albumsBrowseId = ""
            var albumsBrowseParams = ""
            var singlesBrowseId = ""
            var singlesBrowseParams = ""

            fun walk(node: Any?) {
                when (node) {
                    is JSONObject -> {
                        val shelf = node.optJSONObject("musicShelfRenderer")
                        if (shelf != null) {
                            val shelfTitle = readYtText(shelf.optJSONObject("title")).trim()
                            val isNonSongShelf = shelfTitle.contains("video", ignoreCase = true) ||
                                shelfTitle.contains("podcast", ignoreCase = true) ||
                                shelfTitle.contains("episode", ignoreCase = true)
                            if (!isNonSongShelf) {
                                if (songsBrowseId.isEmpty()) {
                                    val bottomBe = shelf.optJSONObject("bottomEndpoint")?.optJSONObject("browseEndpoint")
                                        ?: shelf.optJSONObject("title")?.optJSONArray("runs")?.optJSONObject(0)
                                            ?.optJSONObject("navigationEndpoint")?.optJSONObject("browseEndpoint")
                                    val bid = bottomBe?.optString("browseId").orEmpty().trim()
                                    if (bid.isNotEmpty()) {
                                        songsBrowseId = bid
                                        songsBrowseParams = bottomBe?.optString("params").orEmpty().trim()
                                    }
                                }
                                val items = shelf.optJSONArray("contents")
                                if (items != null) {
                                    for (i in 0 until items.length()) {
                                        val r = items.optJSONObject(i)?.optJSONObject("musicResponsiveListItemRenderer") ?: continue
                                        val vid = r.optJSONObject("playlistItemData")?.optString("videoId").orEmpty().trim()
                                        if (vid.length != 11 || !seenSongs.add(vid)) continue
                                        val flex = r.optJSONArray("flexColumns") ?: continue
                                        val rawTitle = readYtText(
                                            flex.optJSONObject(0)?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")?.optJSONObject("text"),
                                        ).trim()
                                        if (rawTitle.isEmpty()) continue
                                        val sub = readYtText(
                                            flex.optJSONObject(1)?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")?.optJSONObject("text"),
                                        ).trim()
                                        if (!isPureYtmSong(r, sub)) continue
                                        val thumb = upsizeYtmThumb(
                                            lastThumbnailUrl(
                                                r.optJSONObject("thumbnail")
                                                    ?.optJSONObject("musicThumbnailRenderer")
                                                    ?.optJSONObject("thumbnail")
                                                    ?.optJSONArray("thumbnails"),
                                            ),
                                            fallbackVideoId = vid,
                                        )
                                        parseYtmSongFromRow(r, vid, rawTitle, thumb, defaultArtist = name)?.let {
                                            topSongs.add(it.copy(artistBrowseId = it.artistBrowseId.ifBlank { browseId }))
                                        }
                                    }
                                }
                            }
                            return
                        }
                        val carousel = node.optJSONObject("musicCarouselShelfRenderer")
                        if (carousel != null) {
                            val headerRenderer = carousel.optJSONObject("header")
                                ?.optJSONObject("musicCarouselShelfBasicHeaderRenderer")
                            val shelfTitle = readYtText(headerRenderer?.optJSONObject("title")).trim()
                            val isSinglesShelf = shelfTitle.contains("single", ignoreCase = true) || shelfTitle.contains("ep", ignoreCase = true)
                            val isAlbumsShelf = shelfTitle.contains("album", ignoreCase = true)
                            val moreBe = headerRenderer?.optJSONObject("moreContentButton")
                                ?.optJSONObject("buttonRenderer")
                                ?.optJSONObject("navigationEndpoint")
                                ?.optJSONObject("browseEndpoint")
                                ?: headerRenderer?.optJSONObject("title")?.optJSONArray("runs")?.optJSONObject(0)
                                    ?.optJSONObject("navigationEndpoint")?.optJSONObject("browseEndpoint")
                            val moreBid = moreBe?.optString("browseId").orEmpty().trim()
                            val moreParams = moreBe?.optString("params").orEmpty().trim()
                            if (moreBid.isNotEmpty()) {
                                if (isSinglesShelf && singlesBrowseId.isEmpty()) {
                                    singlesBrowseId = moreBid
                                    singlesBrowseParams = moreParams
                                } else if (isAlbumsShelf && albumsBrowseId.isEmpty()) {
                                    albumsBrowseId = moreBid
                                    albumsBrowseParams = moreParams
                                }
                            }
                            val items = carousel.optJSONArray("contents")
                            if (items != null) {
                                for (i in 0 until items.length()) {
                                    val card = items.optJSONObject(i)?.optJSONObject("musicTwoRowItemRenderer") ?: continue
                                    val itemTitle = readYtText(card.optJSONObject("title")).trim()
                                    if (itemTitle.isEmpty()) continue
                                    val sub = readYtText(card.optJSONObject("subtitle")).trim()
                                    val be = card.optJSONObject("navigationEndpoint")?.optJSONObject("browseEndpoint")
                                    val bid = be?.optString("browseId").orEmpty().trim()
                                    val pt = be?.optJSONObject("browseEndpointContextSupportedConfigs")
                                        ?.optJSONObject("browseEndpointContextMusicConfig")
                                        ?.optString("pageType")
                                        .orEmpty()
                                    val thumb = upsizeYtmThumb(
                                        lastThumbnailUrl(
                                            card.optJSONObject("thumbnailRenderer")
                                                ?.optJSONObject("musicThumbnailRenderer")
                                                ?.optJSONObject("thumbnail")
                                                ?.optJSONArray("thumbnails"),
                                        ),
                                    )
                                    if (pt == "MUSIC_PAGE_TYPE_ALBUM" && bid.isNotEmpty() && seenAlbums.add(bid)) {
                                        val yr = YEAR_FOUR_RE.find(sub)?.value.orEmpty()
                                        val summary = YtmAlbumSummary(
                                            browseId = bid,
                                            title = itemTitle,
                                            artist = name,
                                            year = yr,
                                            subtitle = sub,
                                            artUrl = thumb,
                                        )
                                        if (isSinglesShelf) singles.add(summary) else albums.add(summary)
                                    } else if (pt == "MUSIC_PAGE_TYPE_ARTIST" && bid.isNotEmpty() && bid != browseId && seenRelated.add(bid)) {
                                        related.add(YtmArtistSummary(browseId = bid, name = itemTitle, subscribers = sub, artUrl = thumb))
                                    }
                                }
                            }
                            return
                        }
                        val keys = node.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            if (k == "musicShelfRenderer" || k == "musicCarouselShelfRenderer") continue
                            walk(node.opt(k))
                        }
                    }
                    is JSONArray -> {
                        for (i in 0 until node.length()) walk(node.opt(i))
                    }
                }
            }
            walk(root)
            if (hdr == null && topSongs.isEmpty() && albums.isEmpty() && singles.isEmpty() && related.isEmpty()) {
                return null
            }
            YtmArtistPage(
                browseId = browseId,
                name = name,
                monthlyListeners = listeners,
                description = description,
                artUrl = artUrl,
                topSongs = topSongs.take(30),
                albums = albums.take(40),
                singles = singles.take(40),
                relatedArtists = related.take(12),
                songsBrowseId = songsBrowseId,
                songsBrowseParams = songsBrowseParams,
                albumsBrowseId = albumsBrowseId,
                albumsBrowseParams = albumsBrowseParams,
                singlesBrowseId = singlesBrowseId,
                singlesBrowseParams = singlesBrowseParams,
                radioPlaylistId = radioPlaylistId,
                radioParams = radioParams,
                radioVideoId = radioVideoId,
            )
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    /**
     * Loads the full song discography for an artist using YouTube Music's "See all" songs browse endpoint
     * (following up to 3 continuation pages, capped at 300 deduplicated pure ATV songs).
     */
    suspend fun loadYtmArtistAllSongs(
        songsBrowseId: String,
        songsBrowseParams: String = "",
        artistName: String = "",
        artistBrowseId: String = "",
    ): List<YtmSongItem> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        val bid = songsBrowseId.trim()
        if (bid.isEmpty()) return@withContext emptyList()
        val cacheKey = "$bid|${songsBrowseParams.trim()}"
        val now = System.currentTimeMillis()
        ytmArtistSongsCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        val collected = ArrayList<YtmSongItem>()
        val seen = HashSet<String>()
        val firstPayload = JSONObject().put("browseId", bid).apply {
            if (songsBrowseParams.isNotBlank()) put("params", songsBrowseParams.trim())
        }
        var body = ytmPost("browse", firstPayload)
        var pages = 0
        while (body != null && pages < 4 && collected.size < 300) {
            val (rows, nextToken) = parseYtmArtistSongsPage(body, artistName, artistBrowseId)
            for (song in rows) {
                if (seen.add(song.videoId)) {
                    collected.add(song)
                    if (collected.size >= 300) break
                }
            }
            pages += 1
            if (nextToken.isNullOrBlank() || collected.size >= 300) break
            body = ytmPost("browse", JSONObject().put("continuation", nextToken))
        }
        if (collected.isNotEmpty()) {
            ytmArtistSongsCache[cacheKey] = System.currentTimeMillis() to collected
        }
        collected
    }

    internal fun parseYtmArtistSongsPage(
        body: String,
        artistName: String = "",
        artistBrowseId: String = "",
    ): Pair<List<YtmSongItem>, String?> {
        return try {
            val root = JSONObject(body)
            val songs = ArrayList<YtmSongItem>()
            val seen = HashSet<String>()
            var nextContinuation: String? = null

            fun walk(node: Any?) {
                when (node) {
                    is JSONObject -> {
                        if (nextContinuation == null) {
                            val token = node.optJSONObject("nextContinuationData")
                                ?.optString("continuation")
                                ?.trim()
                                .orEmpty()
                                .ifBlank {
                                    node.optJSONObject("continuationEndpoint")
                                        ?.optJSONObject("continuationCommand")
                                        ?.optString("token")
                                        ?.trim()
                                        .orEmpty()
                                }
                            if (token.isNotEmpty()) nextContinuation = token
                        }
                        val r = node.optJSONObject("musicResponsiveListItemRenderer")
                        if (r != null) {
                            val vid = r.optJSONObject("playlistItemData")?.optString("videoId").orEmpty().trim()
                            if (vid.length == 11 && seen.add(vid)) {
                                val flex = r.optJSONArray("flexColumns")
                                val rawTitle = readYtText(
                                    flex?.optJSONObject(0)?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")?.optJSONObject("text"),
                                ).trim()
                                val sub = readYtText(
                                    flex?.optJSONObject(1)?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")?.optJSONObject("text"),
                                ).trim()
                                if (rawTitle.isNotEmpty() && isPureYtmSong(r, sub)) {
                                    val thumb = upsizeYtmThumb(
                                        lastThumbnailUrl(
                                            r.optJSONObject("thumbnail")
                                                ?.optJSONObject("musicThumbnailRenderer")
                                                ?.optJSONObject("thumbnail")
                                                ?.optJSONArray("thumbnails"),
                                        ),
                                        fallbackVideoId = vid,
                                    )
                                    parseYtmSongFromRow(r, vid, rawTitle, thumb, defaultArtist = artistName)?.let {
                                        songs.add(it.copy(artistBrowseId = it.artistBrowseId.ifBlank { artistBrowseId }))
                                    }
                                }
                            }
                            return
                        }
                        val keys = node.keys()
                        while (keys.hasNext()) {
                            walk(node.opt(keys.next()))
                        }
                    }
                    is JSONArray -> {
                        for (i in 0 until node.length()) walk(node.opt(i))
                    }
                }
            }
            walk(root)
            songs to nextContinuation
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            emptyList<YtmSongItem>() to null
        }
    }

    /**
     * Loads the full Albums or Singles & EPs discography for an artist via YouTube Music's `MPAD...` endpoint.
     */
    suspend fun loadYtmArtistAllReleases(
        browseId: String,
        params: String = "",
        artistName: String = "",
    ): List<YtmAlbumSummary> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        val bid = browseId.trim()
        if (bid.isEmpty()) return@withContext emptyList()
        val cacheKey = "$bid|${params.trim()}"
        val now = System.currentTimeMillis()
        ytmArtistReleasesCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        val payload = JSONObject().put("browseId", bid).apply {
            if (params.isNotBlank()) put("params", params.trim())
        }
        val body = ytmPost("browse", payload) ?: return@withContext emptyList()
        val parsed = parseYtmArtistReleasesList(body, artistName)
        if (parsed.isNotEmpty()) {
            ytmArtistReleasesCache[cacheKey] = System.currentTimeMillis() to parsed
        }
        parsed
    }

    internal fun parseYtmArtistReleasesList(body: String, artistName: String = ""): List<YtmAlbumSummary> {
        return try {
            val root = JSONObject(body)
            val releases = ArrayList<YtmAlbumSummary>()
            val seen = HashSet<String>()

            fun walk(node: Any?) {
                when (node) {
                    is JSONObject -> {
                        val card = node.optJSONObject("musicTwoRowItemRenderer")
                        if (card != null) {
                            val title = readYtText(card.optJSONObject("title")).trim()
                            val sub = readYtText(card.optJSONObject("subtitle")).trim()
                            val be = card.optJSONObject("navigationEndpoint")?.optJSONObject("browseEndpoint")
                            val bid = be?.optString("browseId").orEmpty().trim()
                            val pt = be?.optJSONObject("browseEndpointContextSupportedConfigs")
                                ?.optJSONObject("browseEndpointContextMusicConfig")
                                ?.optString("pageType")
                                .orEmpty()
                            if (title.isNotEmpty() && bid.isNotEmpty() &&
                                (pt == "MUSIC_PAGE_TYPE_ALBUM" || bid.startsWith("MPREb_")) &&
                                seen.add(bid)
                            ) {
                                val thumb = upsizeYtmThumb(
                                    lastThumbnailUrl(
                                        card.optJSONObject("thumbnailRenderer")
                                            ?.optJSONObject("musicThumbnailRenderer")
                                            ?.optJSONObject("thumbnail")
                                            ?.optJSONArray("thumbnails"),
                                    ),
                                )
                                val yr = YEAR_FOUR_RE.find(sub)?.value.orEmpty()
                                releases.add(
                                    YtmAlbumSummary(
                                        browseId = bid,
                                        title = title,
                                        artist = artistName,
                                        year = yr,
                                        subtitle = sub,
                                        artUrl = thumb,
                                    ),
                                )
                            }
                            return
                        }
                        val keys = node.keys()
                        while (keys.hasNext()) {
                            walk(node.opt(keys.next()))
                        }
                    }
                    is JSONArray -> {
                        for (i in 0 until node.length()) walk(node.opt(i))
                    }
                }
            }
            walk(root)
            releases.take(120)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            emptyList()
        }
    }

    internal fun parseYtmAlbumPage(
        body: String,
        browseId: String,
        fallbackTitle: String = "",
        fallbackArtist: String = "",
    ): YtmAlbumPage? {
        return try {
            val root = JSONObject(body)
            var title = fallbackTitle.trim()
            var artist = fallbackArtist.trim()
            var artistBrowseId = ""
            var subtitle = ""
            var year = ""
            var artUrl = ""
            val tracks = ArrayList<YtmSongItem>()
            val seen = HashSet<String>()

            fun walk(node: Any?) {
                when (node) {
                    is JSONObject -> {
                        val hdr = node.optJSONObject("musicResponsiveHeaderRenderer")
                            ?: node.optJSONObject("musicDetailHeaderRenderer")
                        if (hdr != null) {
                            val t = readYtText(hdr.optJSONObject("title")).trim()
                            if (t.isNotEmpty()) title = t
                            val sub = readYtText(hdr.optJSONObject("subtitle")).trim()
                            if (sub.isNotEmpty()) {
                                subtitle = sub
                                year = YEAR_FOUR_RE.find(sub)?.value.orEmpty()
                            }
                            val strapRuns = hdr.optJSONObject("straplineTextOne")?.optJSONArray("runs")
                            val strapText = readYtText(hdr.optJSONObject("straplineTextOne")).trim()
                            if (strapText.isNotEmpty()) {
                                artist = cleanChannelName(strapText)
                                val firstBid = strapRuns?.optJSONObject(0)
                                    ?.optJSONObject("navigationEndpoint")
                                    ?.optJSONObject("browseEndpoint")
                                    ?.optString("browseId")
                                    .orEmpty()
                                    .trim()
                                if (firstBid.isNotEmpty()) artistBrowseId = firstBid
                            }
                            val thumbRaw = lastThumbnailUrl(
                                hdr.optJSONObject("thumbnail")
                                    ?.optJSONObject("musicThumbnailRenderer")
                                    ?.optJSONObject("thumbnail")
                                    ?.optJSONArray("thumbnails"),
                            )
                            if (thumbRaw.isNotEmpty()) artUrl = upsizeYtmThumb(thumbRaw)
                        }
                        val row = node.optJSONObject("musicResponsiveListItemRenderer")
                        if (row != null) {
                            val vid = row.optJSONObject("playlistItemData")?.optString("videoId").orEmpty().trim()
                            if (vid.length == 11 && seen.add(vid)) {
                                val flex = row.optJSONArray("flexColumns")
                                val rawTrackTitle = readYtText(
                                    flex?.optJSONObject(0)?.optJSONObject("musicResponsiveListItemFlexColumnRenderer")?.optJSONObject("text"),
                                ).trim()
                                if (rawTrackTitle.isNotEmpty()) {
                                    parseYtmSongFromRow(
                                        r = row,
                                        videoId = vid,
                                        rawTitle = rawTrackTitle,
                                        thumb = artUrl.ifBlank { "https://i.ytimg.com/vi/$vid/hqdefault.jpg" },
                                        defaultArtist = artist,
                                        defaultAlbum = title,
                                    )?.let { song ->
                                        tracks.add(
                                            song.copy(
                                                album = title,
                                                albumBrowseId = browseId,
                                                artist = song.artist.ifBlank { artist },
                                                artistBrowseId = song.artistBrowseId.ifBlank { artistBrowseId },
                                                artUrl = artUrl.ifBlank { song.artUrl },
                                            ),
                                        )
                                    }
                                }
                            }
                            return
                        }
                        val keys = node.keys()
                        while (keys.hasNext()) {
                            val k = keys.next()
                            if (k == "musicResponsiveListItemRenderer") continue
                            walk(node.opt(k))
                        }
                    }
                    is JSONArray -> {
                        for (i in 0 until node.length()) walk(node.opt(i))
                    }
                }
            }
            walk(root)
            if (title.isEmpty() && tracks.isEmpty()) return null
            YtmAlbumPage(
                browseId = browseId,
                title = title,
                artist = artist,
                artistBrowseId = artistBrowseId,
                year = year,
                subtitle = subtitle,
                artUrl = artUrl,
                tracks = tracks,
            )
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun parseYouTubeAudioStream(
        body: String,
        videoId: String,
        userAgent: String = YT_VISIONOS_USER_AGENT,
    ): ResolvedAudioStream? = parseYouTubeAudioStreamOutcome(body, videoId, userAgent).stream

    internal fun parseYouTubeAudioStreamOutcome(
        body: String,
        videoId: String,
        userAgent: String = YT_VISIONOS_USER_AGENT,
    ): AudioStreamResolveOutcome {
        return try {
            val root = JSONObject(body)
            val playability = root.optJSONObject("playabilityStatus")
            val status = playability?.optString("status").orEmpty().trim()
            if (status != "OK") {
                val reason = playability?.optString("reason").orEmpty().trim()
                val isBotCheck = reason.contains("not a bot", ignoreCase = true)
                val message = when {
                    isBotCheck ->
                        "YouTube is blocking streaming from this network (bot check). Switch VPN or network, or play from your library."
                    status == "LOGIN_REQUIRED" && reason.isNotBlank() ->
                        "YouTube refused this track ($reason)."
                    status == "LOGIN_REQUIRED" ->
                        "YouTube requires sign-in for this track."
                    reason.isNotBlank() ->
                        "YouTube could not play this track: $reason"
                    else -> null
                }
                return AudioStreamResolveOutcome(
                    stream = null,
                    errorMessage = message,
                    networkBlocked = isBotCheck,
                )
            }
            val streamingData = root.optJSONObject("streamingData")
                ?: return AudioStreamResolveOutcome()
            val formats = streamingData.optJSONArray("adaptiveFormats")
            data class AudioCand(
                val url: String,
                val isWebm: Boolean,
                val isMp4: Boolean,
                val contentType: String,
                val bitrate: Long,
                val durationMs: Long,
                val contentLength: Long,
            )
            val allAudio = ArrayList<AudioCand>()
            if (formats != null) {
                for (i in 0 until formats.length()) {
                    val f = formats.optJSONObject(i) ?: continue
                    val mime = f.optString("mimeType").trim()
                    val url = f.optString("url").trim()
                    if (url.isEmpty() || !mime.startsWith("audio/", ignoreCase = true)) continue
                    val baseMime = mime.substringBefore(';').trim().lowercase(Locale.ROOT)
                    val bitrate = f.optLong("bitrate", 0L).coerceAtLeast(0L)
                    val approxDur = f.optString("approxDurationMs").toLongOrNull()
                        ?: f.optLong("approxDurationMs", 0L)
                    val contentLen = (
                        f.optString("contentLength").toLongOrNull()
                            ?: f.optLong("contentLength", -1L)
                        ).takeIf { it > 0L } ?: -1L
                    allAudio.add(
                        AudioCand(
                            url = url,
                            isWebm = baseMime == "audio/webm",
                            isMp4 = baseMime == "audio/mp4",
                            contentType = baseMime.ifBlank { "audio/mp4" },
                            bitrate = bitrate,
                            durationMs = approxDur.coerceAtLeast(0L),
                            contentLength = contentLen,
                        ),
                    )
                }
            }
            if (allAudio.isEmpty()) {
                val progressive = streamingData.optJSONArray("formats")
                if (progressive != null) {
                    for (i in 0 until progressive.length()) {
                        val f = progressive.optJSONObject(i) ?: continue
                        val url = f.optString("url").trim()
                        if (url.isEmpty()) continue
                        val mime = f.optString("mimeType").trim()
                        val baseMime = mime.substringBefore(';').trim().lowercase(Locale.ROOT)
                        val bitrate = f.optLong("bitrate", 0L).coerceAtLeast(0L)
                        val approxDur = f.optString("approxDurationMs").toLongOrNull()
                            ?: f.optLong("approxDurationMs", 0L)
                        val contentLen = (
                            f.optString("contentLength").toLongOrNull()
                                ?: f.optLong("contentLength", -1L)
                            ).takeIf { it > 0L } ?: -1L
                        allAudio.add(
                            AudioCand(
                                url = url,
                                isWebm = baseMime == "audio/webm",
                                isMp4 = baseMime == "video/mp4" || baseMime == "audio/mp4",
                                contentType = baseMime.ifBlank { "audio/mp4" },
                                bitrate = bitrate,
                                durationMs = approxDur.coerceAtLeast(0L),
                                contentLength = contentLen,
                            ),
                        )
                    }
                }
            }
            if (allAudio.isEmpty()) return AudioStreamResolveOutcome()
            // Prefer WebM/Opus (itag 251): EBML Info + Tracks + Cues sit in the first ~1 KiB, so
            // oxideav-mkv opens on the first read (~300 ms) instead of oxideav-mp4 walking every
            // DASH moof fragment to EOF across serial Range chunks (~4–20 s).
            val webmPool = allAudio.filter { it.isWebm }
            val mp4Pool = allAudio.filter { it.isMp4 }
            val chosenPool = when {
                webmPool.isNotEmpty() -> webmPool
                mp4Pool.isNotEmpty() -> mp4Pool
                else -> allAudio
            }
            val best = chosenPool.maxByOrNull { it.bitrate }
                ?: return AudioStreamResolveOutcome()
            val fallbackDurMs = root.optJSONObject("videoDetails")
                ?.optString("lengthSeconds")
                ?.toLongOrNull()
                ?.takeIf { it > 0L }
                ?.times(1000L)
                ?: 0L
            val durMs = if (best.durationMs > 0L) best.durationMs else fallbackDurMs
            AudioStreamResolveOutcome(
                stream = ResolvedAudioStream(
                    videoId = videoId,
                    streamUrl = best.url,
                    durationMs = durMs,
                    userAgent = userAgent,
                    watchUrl = "https://www.youtube.com/watch?v=$videoId",
                    contentType = best.contentType,
                    contentLength = best.contentLength,
                ),
            )
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            AudioStreamResolveOutcome()
        }
    }

    private fun parseDurationTextSeconds(raw: String): Int? {
        val parts = raw.trim().split(':')
        if (parts.size < 2 || parts.size > 3) return null
        var total = 0
        for (part in parts) {
            val n = part.trim().toIntOrNull() ?: return null
            if (n < 0) return null
            total = total * 60 + n
        }
        return total
    }

    private fun cleanLookupTitle(raw: String): String {
        var cleaned = raw.trim().replace(TITLE_STRIP_EP_RE, "").trim()
        val withoutParenYear = cleaned.replace(TITLE_STRIP_PAREN_YEAR_RE, "").trim()
        if (withoutParenYear.isNotEmpty()) cleaned = withoutParenYear
        return cleaned
    }

    private fun titleImdbCacheKey(title: String, isSeries: Boolean): String? {
        val cleaned = cleanLookupTitle(title).lowercase(Locale.ROOT)
        if (cleaned.length < 2) return null
        return "${if (isSeries) "series" else "movie"}|$cleaned"
    }

    internal fun formatCinemaRuntime(raw: String): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() || trimmed.equals("null", ignoreCase = true) || trimmed.equals("N/A", ignoreCase = true)) {
            return ""
        }
        val match = RUNTIME_MINS_RE.find(trimmed)
        val totalMins = match?.groupValues?.getOrNull(1)?.toIntOrNull()
        if (totalMins != null && totalMins >= 60) {
            val hrs = totalMins / 60
            val mins = totalMins % 60
            return if (mins > 0) "${hrs}h ${mins}m" else "${hrs}h"
        }
        return trimmed
    }

    internal fun parseCinemetaCatalog(body: String, kind: String): List<CinemaDiscoverItem> {
        return try {
            val root = JSONObject(body)
            val metas = root.optJSONArray("metas") ?: return emptyList()
            val out = ArrayList<CinemaDiscoverItem>()
            val seen = HashSet<String>()
            for (i in 0 until metas.length()) {
                val obj = metas.optJSONObject(i) ?: continue
                val tt = extractImdbId(obj.optString("imdb_id").ifBlank { obj.optString("id") }) ?: continue
                if (!seen.add(tt)) continue
                val title = obj.optString("name").trim()
                if (title.isEmpty()) continue
                val year = extractCinemaYear(obj.optString("releaseInfo").ifBlank { obj.optString("year") })
                val rating = cleanCinemaField(obj.optString("imdbRating"))
                val runtime = formatCinemaRuntime(obj.optString("runtime"))
                val genres = readStringArray(obj.optJSONArray("genres") ?: obj.optJSONArray("genre"))
                val description = cleanCinemaField(obj.optString("description"))
                val cast = readStringArray(obj.optJSONArray("cast"))
                val rawPoster = normalizeThumb(obj.optString("poster"))
                val posterUrl = rawPoster.takeIf { ExternalImageCache.isAllowedUrl(it) }
                    ?: imdbPosterUrl(tt).orEmpty()
                val rawBackdrop = normalizeThumb(obj.optString("background"))
                val backdropUrl = rawBackdrop.takeIf { ExternalImageCache.isAllowedUrl(it) }
                    ?: imdbBackdropUrl(tt).orEmpty()
                out.add(
                    CinemaDiscoverItem(
                        imdbId = tt,
                        kind = kind,
                        title = title,
                        year = year,
                        rating = rating,
                        runtime = runtime,
                        genres = genres,
                        description = description,
                        posterUrl = posterUrl,
                        backdropUrl = backdropUrl,
                        cast = cast,
                    ),
                )
                if (out.size >= 24) break
            }
            out
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            emptyList()
        }
    }

    internal fun parseCinemetaTitleMeta(body: String, fallbackImdb: String, kind: String): CinemaTitleMeta? {
        return try {
            val root = JSONObject(body)
            val meta = root.optJSONObject("meta") ?: return null
            val tt = extractImdbId(meta.optString("imdb_id").ifBlank { meta.optString("id") }) ?: fallbackImdb
            val title = meta.optString("name").trim()
            val year = extractCinemaYear(meta.optString("releaseInfo").ifBlank { meta.optString("year") })
            val rating = cleanCinemaField(meta.optString("imdbRating"))
            val runtime = formatCinemaRuntime(meta.optString("runtime"))
            val genres = readStringArray(meta.optJSONArray("genres") ?: meta.optJSONArray("genre"))
            val description = cleanCinemaField(meta.optString("description"))
            val cast = readStringArray(meta.optJSONArray("cast"))
            val rawPoster = normalizeThumb(meta.optString("poster"))
            val posterUrl = rawPoster.takeIf { ExternalImageCache.isAllowedUrl(it) }
                ?: imdbPosterUrl(tt).orEmpty()
            val rawBackdrop = normalizeThumb(meta.optString("background"))
            val backdropUrl = rawBackdrop.takeIf { ExternalImageCache.isAllowedUrl(it) }
                ?: imdbBackdropUrl(tt).orEmpty()

            val episodes = LinkedHashMap<Pair<Int, Int>, CinemaEpisodeMeta>()
            val videos = meta.optJSONArray("videos")
            if (videos != null) {
                for (i in 0 until videos.length()) {
                    val v = videos.optJSONObject(i) ?: continue
                    val season = v.optInt("season", -1)
                    val ep = v.optInt("episode", v.optInt("number", -1))
                    if (season <= 0 || ep <= 0) continue
                    val epName = cleanCinemaField(v.optString("name").ifBlank { v.optString("title") })
                    val overview = cleanCinemaField(v.optString("overview").ifBlank { v.optString("description") })
                    val rawThumb = normalizeThumb(v.optString("thumbnail"))
                    val thumbUrl = rawThumb.takeIf { ExternalImageCache.isAllowedUrl(it) }
                        ?: "https://episodes.metahub.space/$tt/$season/$ep/w780.jpg"
                    episodes[season to ep] = CinemaEpisodeMeta(
                        season = season,
                        episode = ep,
                        name = epName,
                        overview = overview,
                        thumbnailUrl = thumbUrl,
                    )
                }
            }

            CinemaTitleMeta(
                imdbId = tt,
                kind = kind,
                title = title,
                year = year,
                rating = rating,
                runtime = runtime,
                genres = genres,
                description = description,
                cast = cast,
                posterUrl = posterUrl,
                backdropUrl = backdropUrl,
                episodes = episodes,
            )
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun parseCinemetaSearchBestImdb(body: String, targetTitle: String): String? {
        return try {
            val root = JSONObject(body)
            val metas = root.optJSONArray("metas") ?: return null
            val targetFold = targetTitle.trim().lowercase(Locale.ROOT)
            var fallback: String? = null
            for (i in 0 until metas.length()) {
                val obj = metas.optJSONObject(i) ?: continue
                val tt = extractImdbId(obj.optString("imdb_id").ifBlank { obj.optString("id") }) ?: continue
                if (fallback == null) fallback = tt
                val name = obj.optString("name").trim().lowercase(Locale.ROOT)
                if (name == targetFold) return tt
            }
            fallback
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    private fun extractCinemaYear(raw: String): String {
        val cleaned = cleanCinemaField(raw)
        if (cleaned.isEmpty()) return ""
        return YEAR_FOUR_RE.find(cleaned)?.value.orEmpty()
    }

    private fun cleanCinemaField(raw: String): String {
        val trimmed = raw.trim()
        return if (trimmed.isEmpty() || trimmed.equals("null", ignoreCase = true) || trimmed.equals("N/A", ignoreCase = true)) {
            ""
        } else {
            trimmed
        }
    }

    private fun readStringArray(arr: JSONArray?): List<String> {
        if (arr == null || arr.length() == 0) return emptyList()
        val list = ArrayList<String>(arr.length())
        for (i in 0 until arr.length()) {
            val item = cleanCinemaField(arr.optString(i))
            if (item.isNotEmpty()) list.add(item)
        }
        return list
    }

    @Volatile
    var onAlbumArtRemembered: ((artist: String, album: String, url: String) -> Unit)? = null

    fun albumArtSyncKey(artist: String, album: String): String? {
        val b = fold(album)
        if (b.isEmpty()) return null
        val a = fold(artist)
        return "art:$a::$b"
    }

    fun rememberAlbumArtUrl(artist: String, album: String, artUrl: String, notifySync: Boolean = true) {
        val cleanUrl = artUrl.trim()
        if (cleanUrl.isEmpty() || !ExternalImageCache.isAllowedUrl(cleanUrl)) return
        val keys = LinkedHashSet<String>(2)
        albumArtCacheKey(artist, album)?.let { keys.add(it) }
        val primary = extractPrimaryArtist(artist)
        if (primary.isNotBlank() && !primary.equals(artist.trim(), ignoreCase = true)) {
            albumArtCacheKey(primary, album)?.let { keys.add(it) }
        }
        val diskDir = ExternalImageCache.diskDirectory()
        for (key in keys) {
            albumArtUrlCache[key] = cleanUrl
            albumArtNegativeCache.remove(key)
            if (diskDir != null) {
                runCatching {
                    diskDir.mkdirs()
                    val metaFile = File(diskDir, "alb_${ExternalImageCache.sha256Hex(key)}.url")
                    val tmp = File(diskDir, "${metaFile.name}.tmp")
                    tmp.writeText(cleanUrl, Charsets.UTF_8)
                    if (!tmp.renameTo(metaFile)) tmp.delete()
                }
            }
        }
        if (notifySync && cleanUrl.startsWith("https://", ignoreCase = true)) {
            onAlbumArtRemembered?.invoke(artist, album, cleanUrl)
        }
    }

    internal fun clearAlbumArtMemoryCacheForTesting() {
        albumArtUrlCache.clear()
        albumArtNegativeCache.clear()
        albumArtInFlight.clear()
    }

    fun cachedAlbumArtUrl(artist: String, album: String): String? {
        val key = albumArtCacheKey(artist, album) ?: return null
        albumArtUrlCache[key]?.takeIf { it.isNotEmpty() }?.let { return it }
        val primary = extractPrimaryArtist(artist)
        if (primary.isNotBlank() && !primary.equals(artist.trim(), ignoreCase = true)) {
            albumArtCacheKey(primary, album)?.let { pk ->
                albumArtUrlCache[pk]?.takeIf { it.isNotEmpty() }?.let { return it }
            }
        }
        return null
    }

    private fun readDiskCachedAlbumArtUrl(artist: String, album: String, key: String): String? {
        val diskDir = ExternalImageCache.diskDirectory() ?: return null
        val candidateKeys = buildList {
            add(key)
            val primary = extractPrimaryArtist(artist)
            if (primary.isNotBlank() && !primary.equals(artist.trim(), ignoreCase = true)) {
                albumArtCacheKey(primary, album)?.let { add(it) }
            }
        }
        for (ck in candidateKeys) {
            val metaFile = File(diskDir, "alb_${ExternalImageCache.sha256Hex(ck)}.url")
            if (metaFile.isFile) {
                val saved = runCatching { metaFile.readText(Charsets.UTF_8).trim() }.getOrNull().orEmpty()
                if (saved.isNotEmpty() && ExternalImageCache.isAllowedUrl(saved)) {
                    if (!failClosedMeta || ExternalImageCache.isLoopbackUrl(saved)) {
                        return saved
                    }
                }
            }
        }
        return null
    }

    suspend fun resolveAlbumArtUrl(artist: String, album: String): String? = withContext(Dispatchers.IO) {
        val key = albumArtCacheKey(artist, album) ?: return@withContext null
        cachedAlbumArtUrl(artist, album)?.let { cached ->
            if (!failClosedMeta || ExternalImageCache.isLoopbackUrl(cached)) {
                return@withContext cached
            }
        }

        // Step 0: Instant disk URL cache hit BEFORE any P2P meta.search IPC or network call.
        readDiskCachedAlbumArtUrl(artist, album, key)?.let { saved ->
            albumArtUrlCache[key] = saved
            val primary = extractPrimaryArtist(artist)
            if (primary.isNotBlank() && !primary.equals(artist.trim(), ignoreCase = true)) {
                albumArtCacheKey(primary, album)?.let { pk -> albumArtUrlCache[pk] = saved }
            }
            return@withContext saved
        }

        val failedAt = albumArtNegativeCache[key]
        if (failedAt != null && System.currentTimeMillis() - failedAt < 30_000L) {
            return@withContext null
        }

        // Deduplicate concurrent lookups for the same album (e.g. 14 track rows rendering at once).
        val deferred = CompletableDeferred<String?>()
        val existing = albumArtInFlight.putIfAbsent(key, deferred)
        if (existing != null) {
            val awaited = existing.await()
            return@withContext awaited?.takeIf { !failClosedMeta || ExternalImageCache.isLoopbackUrl(it) }
        }

        var result: String? = null
        try {
            val cleanArtist = extractPrimaryArtist(artist)
            val cleanAlbum = stripAlbumEditionTags(album).ifBlank { album.trim() }
            val term = if (cleanArtist.equals(cleanAlbum, ignoreCase = true)) {
                cleanArtist
            } else {
                listOf(cleanArtist, cleanAlbum).filter { it.isNotBlank() }.joinToString(" ")
            }
            if (term.length < 2) return@withContext null

            // Step 1: Check local P2P metadata search for album artwork on disk miss
            if (localApiBaseUrl != null || ActiveEngineBridge.current()?.isBinaryRpc == true) {
                val hits = localMetaClient.searchMeta(kind = "album", query = term, limit = 6)
                val targetAlbum = fold(cleanAlbum)
                val targetArtist = fold(cleanArtist)
                val matched = hits.firstOrNull { hit ->
                    val fTitle = fold(hit.title)
                    val fSub = fold(hit.subtitle)
                    (targetAlbum.isEmpty() || fTitle == targetAlbum || fTitle.contains(targetAlbum) || targetAlbum.contains(fTitle)) &&
                        (targetArtist.isEmpty() || fSub.isEmpty() || fSub.contains(targetArtist) || targetArtist.contains(fSub)) &&
                        (!hit.posterUrl.isNullOrBlank() || hit.posterHash.length == 64 || hit.thumbHash.isNotBlank())
                }
                if (matched != null) {
                    val p2pUrl = resolveLocalArtUrl(matched.posterUrl, matched.posterHash)
                    if (matched.thumbHash.isNotBlank()) {
                        ThumbHash.rememberThumbHash("alb:$key", matched.thumbHash)
                        if (p2pUrl.isNotBlank()) ThumbHash.rememberThumbHash(p2pUrl, matched.thumbHash)
                    }
                    if (p2pUrl.isNotBlank()) {
                        rememberAlbumArtUrl(artist, album, p2pUrl)
                        result = p2pUrl
                        return@withContext p2pUrl
                    }
                }
            }

            // Step 2: Fail closed when Private Routing or P2P-only metadata is active
            if (failClosedMeta) return@withContext null

            val encoded = URLEncoder.encode(term, "UTF-8")
            // Query iTunes and Deezer album catalogs concurrently so albums missed by iTunes
            // (e.g. Mezmerize, Toxicity) resolve in one round-trip instead of two sequential waits.
            var resolved = coroutineScope {
                val itunesJob = async {
                    httpGetText(
                        url = "https://itunes.apple.com/search?term=$encoded&media=music&entity=album&limit=8",
                        headers = mapOf("Accept" to "application/json"),
                    )?.let { pickBestItunesAlbumArt(it, cleanArtist, cleanAlbum) }.orEmpty()
                }
                val deezerJob = async {
                    httpGetText(
                        url = "https://api.deezer.com/search/album?q=$encoded&limit=6",
                        headers = mapOf("Accept" to "application/json"),
                    )?.let { pickBestDeezerAlbumArt(it, cleanArtist, cleanAlbum) }.orEmpty()
                }
                val itunesArt = itunesJob.await()
                if (itunesArt.isNotEmpty()) {
                    deezerJob.cancel()
                    itunesArt
                } else {
                    deezerJob.await()
                }
            }

            // Fall back to Deezer track search for singles / EPs / SoundCloud-sourced tracks.
            if (resolved.isEmpty()) {
                val dzTrackBody = httpGetText(
                    url = "https://api.deezer.com/search/track?q=$encoded&limit=6",
                    headers = mapOf("Accept" to "application/json"),
                )
                resolved = dzTrackBody?.let { parseDeezerTrackAlbumMeta(it, cleanArtist, cleanAlbum)?.artUrl }.orEmpty()
            }

            // Fall back to MusicBrainz release-group -> Cover Art Archive for indie/archive releases.
            if (resolved.isEmpty() && cleanAlbum.isNotEmpty()) {
                val mbQ = if (cleanArtist.isEmpty()) {
                    "releasegroup:\"$cleanAlbum\""
                } else {
                    "releasegroup:\"$cleanAlbum\" AND artist:\"$cleanArtist\""
                }
                val mbBody = httpGetText(
                    url = "https://musicbrainz.org/ws/2/release-group/?query=${URLEncoder.encode(mbQ, "UTF-8")}&fmt=json&limit=5",
                    headers = mapOf(
                        "Accept" to "application/json",
                        "User-Agent" to USER_AGENT,
                    ),
                )
                resolved = mbBody?.let { pickBestMusicBrainzReleaseGroupCover(it, cleanArtist, cleanAlbum) }.orEmpty()
            }

            // Fall back to YouTube Music album/song search when iTunes & Deezer miss.
            if (resolved.isEmpty()) {
                val ytm = searchYouTubeMusic(term)
                val targetAlbum = fold(cleanAlbum)
                val targetArtist = fold(cleanArtist)
                val matchedAlbum = ytm.albums.firstOrNull { alb ->
                    val fTitle = fold(alb.title)
                    val fArt = fold(alb.artist)
                    (targetAlbum.isEmpty() || fTitle == targetAlbum || fTitle.contains(targetAlbum) || targetAlbum.contains(fTitle)) &&
                        (targetArtist.isEmpty() || fArt.isEmpty() || fArt.contains(targetArtist) || targetArtist.contains(fArt)) &&
                        alb.artUrl.isNotBlank()
                } ?: ytm.albums.firstOrNull { alb ->
                    val fTitle = fold(alb.title)
                    targetAlbum.isNotEmpty() && (fTitle == targetAlbum || fTitle.contains(targetAlbum)) && alb.artUrl.isNotBlank()
                }
                val matchedSong = if (matchedAlbum == null) {
                    ytm.songs.firstOrNull { s ->
                        val fArt = fold(s.artist)
                        val fTitle = fold(s.title)
                        s.artUrl.isNotBlank() &&
                            (targetArtist.isEmpty() || fArt.contains(targetArtist) || targetArtist.contains(fArt)) &&
                            (targetAlbum.isEmpty() || fold(s.album).contains(targetAlbum) || fTitle.contains(targetAlbum))
                    }
                } else {
                    null
                }
                resolved = (matchedAlbum?.artUrl ?: matchedSong?.artUrl).orEmpty()
                    .takeIf { ExternalImageCache.isAllowedUrl(it) }
                    .orEmpty()
            }

            if (resolved.isNotEmpty()) {
                rememberAlbumArtUrl(artist, album, resolved)
                result = resolved
                return@withContext resolved
            }
            albumArtNegativeCache[key] = System.currentTimeMillis()
            null
        } finally {
            albumArtInFlight.remove(key, deferred)
            deferred.complete(result)
        }
    }

    internal fun stripAlbumEditionTags(raw: String): String {
        var cur = raw.trim()
        val noiseKeys = listOf(
            "soundcloud", "youtube", "rumble", "flac", "mp3", "aac", "opus", "24bit",
            "remaster", "deluxe", "expanded", "explicit", "clean", "bonus", "edition",
            "anniversary", "special", "standard", "complete", "soundtrack", "original", "version",
        )
        while (true) {
            val trimmed = cur.trimEnd()
            val next = when {
                trimmed.endsWith("]") && trimmed.lastIndexOf('[') > 0 -> {
                    val idx = trimmed.lastIndexOf('[')
                    val tag = trimmed.substring(idx + 1, trimmed.length - 1).lowercase(Locale.ROOT)
                    if (noiseKeys.any { tag.contains(it) }) trimmed.substring(0, idx).trimEnd() else null
                }
                trimmed.endsWith(")") && trimmed.lastIndexOf('(') > 0 -> {
                    val idx = trimmed.lastIndexOf('(')
                    val tag = trimmed.substring(idx + 1, trimmed.length - 1).lowercase(Locale.ROOT)
                    if (noiseKeys.any { tag.contains(it) }) trimmed.substring(0, idx).trimEnd() else null
                }
                else -> null
            }
            if (next != null && next.isNotEmpty() && next.length < cur.length) {
                cur = next
            } else {
                break
            }
        }
        return cur
    }

    internal fun pickBestMusicBrainzReleaseGroupCover(body: String, artist: String, album: String): String? {
        return try {
            val root = JSONObject(body)
            val rgs = root.optJSONArray("release-groups") ?: return null
            val targetAlbum = fold(album)
            val targetArtist = fold(artist)
            for (i in 0 until rgs.length()) {
                val rg = rgs.optJSONObject(i) ?: continue
                if (rg.optInt("score", 0) < 70) continue
                val rgId = rg.optString("id").trim()
                if (rgId.length != 36) continue
                val rgTitle = fold(rg.optString("title"))
                if (targetAlbum.isNotEmpty() &&
                    rgTitle != targetAlbum &&
                    !rgTitle.contains(targetAlbum) &&
                    !targetAlbum.contains(rgTitle)
                ) {
                    continue
                }
                val rgArtist = fold(rg.optJSONArray("artist-credit")?.optJSONObject(0)?.optString("name").orEmpty())
                if (targetArtist.isNotEmpty() &&
                    rgArtist.isNotEmpty() &&
                    rgArtist != targetArtist &&
                    !rgArtist.contains(targetArtist) &&
                    !targetArtist.contains(rgArtist)
                ) {
                    continue
                }
                val candidate = "https://coverartarchive.org/release-group/$rgId/front-500"
                if (ExternalImageCache.isAllowedUrl(candidate)) return candidate
            }
            null
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun pickBestDeezerAlbumArt(body: String, artist: String, album: String): String? {
        return try {
            val root = JSONObject(body)
            val arr = root.optJSONArray("data") ?: return null
            val targetAlbum = fold(album)
            val targetArtist = fold(artist)
            val wantsInstrumental = targetAlbum.contains("instrumental") || targetAlbum.contains("karaoke")
            val wantsComp = isLikelyCompilationAlbum(album)
            var bestScore = Int.MIN_VALUE
            var bestUrl: String? = null
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val title = item.optString("title").trim()
                val art = item.optJSONObject("artist")?.optString("name").orEmpty().trim()
                val cover = item.optString("cover_big")
                    .ifBlank { item.optString("cover_xl") }
                    .ifBlank { item.optString("cover_medium") }
                    .trim()
                    .takeIf { ExternalImageCache.isAllowedUrl(it) } ?: continue
                val fTitle = fold(title)
                val fArt = fold(art)
                var score = 0
                when {
                    targetAlbum.isNotEmpty() && fTitle == targetAlbum -> score += 80
                    targetAlbum.isNotEmpty() && (fTitle.contains(targetAlbum) || targetAlbum.contains(fTitle)) -> score += 45
                    targetAlbum.isNotEmpty() -> score -= 60
                }
                when {
                    targetArtist.isNotEmpty() && fArt == targetArtist -> score += 60
                    targetArtist.isNotEmpty() && (fArt.contains(targetArtist) || targetArtist.contains(fArt)) -> score += 35
                    targetArtist.isNotEmpty() -> score -= 60
                }
                if (!wantsComp && isLikelyCompilationAlbum(title)) score -= 35
                if (!wantsInstrumental && (fTitle.contains("karaoke") || fTitle.contains("instrumental") || fTitle.contains("tribute") || fArt.contains("karaoke"))) {
                    score -= 80
                }
                if (score > bestScore && score >= 50) {
                    bestScore = score
                    bestUrl = cover
                }
            }
            bestUrl
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun pickBestItunesAlbumArt(body: String, artist: String, album: String): String? {
        return try {
            val root = JSONObject(body)
            val arr = root.optJSONArray("results") ?: return null
            val targetAlbum = fold(album)
            val targetArtist = fold(artist)
            val wantsSingle = targetAlbum.contains("single")
            val wantsRemix = targetAlbum.contains("remix") || targetAlbum.contains("b sides")
            val wantsInstrumental = targetAlbum.contains("instrumental") || targetAlbum.contains("karaoke")
            var bestScore = Int.MIN_VALUE
            var bestUrl: String? = null
            for (i in 0 until arr.length()) {
                val item = arr.optJSONObject(i) ?: continue
                val col = item.optString("collectionName").trim()
                val art = item.optString("artistName").trim()
                val rawArt = item.optString("artworkUrl100").ifBlank { item.optString("artworkUrl60") }
                val upsized = upsizeArtworkUrl(rawArt).takeIf { ExternalImageCache.isAllowedUrl(it) } ?: continue
                val fCol = fold(col)
                val fArt = fold(art)
                var score = 0
                when {
                    targetAlbum.isNotEmpty() && fCol == targetAlbum -> score += 80
                    targetAlbum.isNotEmpty() && (fCol.contains(targetAlbum) || targetAlbum.contains(fCol)) -> score += 45
                    targetAlbum.isNotEmpty() -> score -= 60
                }
                when {
                    targetArtist.isNotEmpty() && fArt == targetArtist -> score += 60
                    targetArtist.isNotEmpty() && (fArt.contains(targetArtist) || targetArtist.contains(fArt)) -> score += 35
                    targetArtist.isNotEmpty() -> score -= 60
                }
                if (!wantsSingle && (col.endsWith(" - Single", ignoreCase = true) || col.endsWith(" - EP", ignoreCase = true))) {
                    score -= 25
                }
                if (!wantsRemix && (fCol.contains("remix") || fCol.contains("b sides") || fCol.contains("drumless"))) {
                    score -= 30
                }
                if (!wantsInstrumental && (fCol.contains("instrumental") || fCol.contains("karaoke") || fCol.contains("tribute") || fCol.contains("cover"))) {
                    score -= 70
                }
                if (score > bestScore && score >= 50) {
                    bestScore = score
                    bestUrl = upsized
                }
            }
            bestUrl
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    internal fun albumArtThumbKey(artist: String, album: String): String? =
        albumArtCacheKey(artist, album)?.let { "alb:$it" }

    private fun albumArtCacheKey(artist: String, album: String): String? {
        val a = fold(artist)
        val b = fold(album)
        if (b.isEmpty()) return null
        return "$a|$b"
    }

    /**
     * Fast pre-flight spelling correction via YouTube/Google Suggest.
     * Skipped when [failClosedMeta] (`p2pOnlyMetadata`) is active.
     * Returns a corrected query only when [SearchRanking.isSpellingCorrection] validates it as
     * a real typo fix (e.g. "nivk fuentes" -> "nick fuentes"), never a longer completion.
     */
    internal fun pickSpellingCorrection(rawQuery: String, suggestions: List<String>): String? {
        val trimmed = rawQuery.trim()
        val qNorm = SearchRanking.normalize(trimmed)
        if (qNorm.length < 4) return null
        // If Google Suggest recognizes the exact query (or completions starting with it, e.g.
        // "delete" -> ["deleted", "delete", "delete ninajirachi"]), never silently rewrite it.
        for (s in suggestions) {
            val sNorm = SearchRanking.normalize(s)
            if (sNorm == qNorm || sNorm.startsWith("$qNorm ")) {
                return null
            }
        }
        val cap = minOf(suggestions.size, 4)
        for (i in 0 until cap) {
            val cand = suggestions[i].trim()
            if (SearchRanking.isSpellingCorrection(trimmed, cand)) {
                return cand
            }
        }
        return null
    }

    suspend fun fetchSpellingCorrection(rawQuery: String): String? = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext null
        val trimmed = rawQuery.trim()
        if (trimmed.length < 4 || trimmed.length > 80 || trimmed.startsWith("@") || isSearchLink(trimmed)) {
            return@withContext null
        }
        try {
            val encoded = URLEncoder.encode(trimmed, "UTF-8")
            val url = "https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=$encoded"
            val body = httpGetText(
                url = url,
                headers = mapOf("Accept" to "application/json"),
            ) ?: return@withContext null
            val arr = JSONArray(body)
            val suggestionsArr = arr.optJSONArray(1) ?: return@withContext null
            val list = ArrayList<String>(suggestionsArr.length())
            for (i in 0 until suggestionsArr.length()) {
                val s = suggestionsArr.optString(i).trim()
                if (s.isNotEmpty()) list.add(s)
            }
            pickSpellingCorrection(trimmed, list)
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            null
        }
    }

    suspend fun searchCreatorsTypeahead(query: String): List<CreatorSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        val trimmed = query.trim()
        if (trimmed.length < 2) return@withContext emptyList()
        if (trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true) ||
            trimmed.startsWith("peartube://", ignoreCase = true)
        ) {
            return@withContext emptyList()
        }

        val cleanHandle = trimmed.removePrefix("@").trim()
        val tryDirectHandle = trimmed.startsWith("@") || (!trimmed.contains(' ') && HANDLE_RE.matches(cleanHandle))

        coroutineScope {
            val directDeferred = if (tryDirectHandle && cleanHandle.length >= 2) {
                async { fetchDirectYouTubeHandle(cleanHandle) }
            } else {
                null
            }
            val searchDeferred = async { fetchYouTubeChannelSearch(trimmed) }

            val direct = directDeferred?.await()
            val searchResults = searchDeferred.await()

            val combined = ArrayList<CreatorSuggestion>()
            val seen = HashSet<String>()

            fun addUnique(item: CreatorSuggestion) {
                val handleKey = item.handle.removePrefix("@").lowercase(Locale.ROOT)
                val urlKey = item.url.lowercase(Locale.ROOT)
                val idKey = item.id.lowercase(Locale.ROOT)
                val dedupKey = handleKey.ifBlank { idKey.ifBlank { urlKey } }
                if (dedupKey.isNotEmpty() && seen.add(dedupKey)) {
                    combined.add(item)
                }
            }

            if (direct != null) {
                addUnique(direct)
            }
            searchResults.forEach { addUnique(it) }
            combined.take(8)
        }
    }

    suspend fun discoverMusic(
        mood: String,
        query: String = "",
        seedArtists: List<String> = emptyList(),
    ): MusicDiscoverData = withContext(Dispatchers.IO) {
        val cleanQuery = query.trim()
        val normalizedMood = mood.trim().lowercase(Locale.ROOT).ifBlank { "featured" }

        // Step 1: Query local P2P metadata first whenever loopback API is configured
        if (localApiBaseUrl != null) {
            val albums = ArrayList<SuggestedAlbum>()
            val artists = ArrayList<SuggestedArtist>()
            val seenArtists = HashSet<String>()
            if (cleanQuery.isNotEmpty()) {
                val metaTimeoutMs = if (failClosedMeta) 8_000 else 800
                val hits = localMetaClient.searchMeta(kind = "album", query = cleanQuery, limit = 20, readTimeoutMs = metaTimeoutMs)
                for (hit in hits) {
                    if (hit.title.isBlank()) continue
                    val artUrl = resolveLocalArtUrl(hit.posterUrl, hit.posterHash)
                    if (hit.thumbHash.isNotBlank()) {
                        ThumbHash.rememberThumbHash(hit.id, hit.thumbHash)
                        if (artUrl.isNotBlank()) ThumbHash.rememberThumbHash(artUrl, hit.thumbHash)
                        albumArtThumbKey(hit.subtitle, hit.title)?.let { ThumbHash.rememberThumbHash(it, hit.thumbHash) }
                    }
                    if (artUrl.isNotBlank() && hit.subtitle.isNotBlank()) {
                        rememberAlbumArtUrl(hit.subtitle, hit.title, artUrl)
                    }
                    albums.add(
                        SuggestedAlbum(
                            title = hit.title,
                            artist = hit.subtitle,
                            year = hit.year?.toString().orEmpty(),
                            artUrl = artUrl,
                        ),
                    )
                    val aName = hit.subtitle.trim()
                    if (aName.isNotEmpty() && seenArtists.add(aName.lowercase(Locale.ROOT))) {
                        artists.add(SuggestedArtist(name = aName, genre = "Music", artUrl = artUrl))
                    }
                }
            } else {
                val listTimeoutMs = if (failClosedMeta) 8_000 else 1_200
                val list = localMetaClient.getMetaList("album", normalizedMood, readTimeoutMs = listTimeoutMs)
                    ?: if (normalizedMood != "featured") {
                        localMetaClient.getMetaList("album", "featured", readTimeoutMs = listTimeoutMs)
                    } else {
                        null
                    }
                for (card in list?.cards.orEmpty()) {
                    if (card.title.isBlank()) continue
                    val artUrl = resolveLocalArtUrl(card.posterUrl, card.posterHash)
                    rememberCardArtAndThumb(card, artUrl, "")
                    if (card.thumbHash.isNotBlank()) {
                        albumArtThumbKey(card.subtitle, card.title)?.let { ThumbHash.rememberThumbHash(it, card.thumbHash) }
                    }
                    if (artUrl.isNotBlank() && card.subtitle.isNotBlank()) {
                        rememberAlbumArtUrl(card.subtitle, card.title, artUrl)
                    }
                    albums.add(
                        SuggestedAlbum(
                            title = card.title,
                            artist = card.subtitle,
                            year = card.year?.toString().orEmpty(),
                            artUrl = artUrl,
                        ),
                    )
                    val aName = card.subtitle.trim()
                    if (aName.isNotEmpty() && seenArtists.add(aName.lowercase(Locale.ROOT))) {
                        artists.add(
                            SuggestedArtist(
                                name = aName,
                                genre = card.genres.firstOrNull().orEmpty().ifBlank { "Music" },
                                artUrl = artUrl,
                            ),
                        )
                    }
                }
            }
            if (albums.isNotEmpty() || artists.isNotEmpty()) {
                return@withContext MusicDiscoverData(
                    mood = normalizedMood,
                    query = cleanQuery,
                    artists = artists,
                    songs = emptyList(),
                    albums = albums,
                )
            }
        }

        // Step 2: Fail closed with zero clearnet calls
        if (failClosedMeta) {
            return@withContext MusicDiscoverData(mood = normalizedMood, query = cleanQuery)
        }

        // For explicit music search queries, prefer YouTube Music (pure ATV songs + full artist catalog)
        // so niche/hardstyle/electronic artists not returned by iTunes song search still appear.
        if (cleanQuery.isNotEmpty()) {
            val ytm = searchYouTubeMusic(cleanQuery)
            if (!ytm.isEmpty) {
                return@withContext MusicDiscoverData(
                    mood = normalizedMood,
                    query = cleanQuery,
                    artists = ytm.artists.take(12).map { a ->
                        SuggestedArtist(
                            name = a.name,
                            genre = a.subscribers.ifBlank { "Artist" },
                            artUrl = a.artUrl,
                        )
                    },
                    songs = ytm.songs.take(16).map { s ->
                        SuggestedSong(
                            id = s.videoId.ifBlank { "${s.artist}|${s.title}" },
                            title = s.title,
                            artist = s.artist,
                            album = s.album,
                            durationSecs = s.durationSecs,
                            artUrl = s.artUrl,
                            previewUrl = "",
                        )
                    },
                    albums = ytm.albums.take(12).map { alb ->
                        SuggestedAlbum(
                            title = alb.title,
                            artist = alb.artist,
                            year = alb.year,
                            artUrl = alb.artUrl,
                        )
                    },
                )
            }
        }

        val termsWithLimit: List<Pair<String, Int>> = when {
            cleanQuery.isNotEmpty() -> listOf(cleanQuery to 45)
            normalizedMood == "library" && seedArtists.isNotEmpty() -> {
                seedArtists
                    .map { it.trim() }
                    .filter { it.isNotEmpty() }
                    .distinctBy { it.lowercase(Locale.ROOT) }
                    .take(3)
                    .map { it to 16 }
            }
            else -> {
                val preset = MUSIC_MOODS.firstOrNull { it.id == normalizedMood } ?: MUSIC_MOODS.first()
                preset.terms.take(4).map { it to 12 }
            }
        }

        val batches = coroutineScope {
            termsWithLimit.map { (term, limit) ->
                async { fetchItunesSongs(term, limit) }
            }.awaitAll()
        }

        // Round-robin interleave so every artist/seed gets represented in the top rows.
        val interleaved = ArrayList<JSONObject>()
        val maxLen = batches.maxOfOrNull { it.size } ?: 0
        for (i in 0 until maxLen) {
            for (batch in batches) {
                if (i < batch.size) {
                    interleaved.add(batch[i])
                }
            }
        }

        parseItunesDiscovery(normalizedMood, cleanQuery, interleaved)
    }

    private suspend fun fetchDirectYouTubeHandle(handle: String): CreatorSuggestion? {
        val encoded = URLEncoder.encode(handle, "UTF-8").replace("+", "%20")
        val html = httpGetText(
            url = "https://www.youtube.com/@$encoded",
            headers = mapOf(
                "User-Agent" to USER_AGENT,
                "Accept-Language" to "en-US,en;q=0.9",
                "Cookie" to YT_CONSENT_COOKIE,
            ),
        ) ?: return null
        val json = extractYtInitialData(html) ?: return null
        return parseDirectYouTubeChannel(json, handle)
    }

    private suspend fun fetchYouTubeChannelSearch(query: String): List<CreatorSuggestion> {
        val encoded = URLEncoder.encode(query, "UTF-8")
        val html = httpGetText(
            url = "https://www.youtube.com/results?search_query=$encoded&sp=EgIQAg%3D%3D",
            headers = mapOf(
                "User-Agent" to USER_AGENT,
                "Accept-Language" to "en-US,en;q=0.9",
                "Cookie" to YT_CONSENT_COOKIE,
            ),
        ) ?: return emptyList()
        val json = extractYtInitialData(html) ?: return emptyList()
        return parseYouTubeChannelSearch(json)
    }

    private suspend fun fetchItunesSongs(term: String, limit: Int): List<JSONObject> {
        val encoded = URLEncoder.encode(term, "UTF-8")
        val body = httpGetText(
            url = "https://itunes.apple.com/search?term=$encoded&media=music&entity=song&limit=$limit",
            headers = mapOf("Accept" to "application/json"),
        ) ?: return emptyList()
        return try {
            val root = JSONObject(body)
            val arr = root.optJSONArray("results") ?: return emptyList()
            List(arr.length()) { arr.optJSONObject(it) }.filterNotNull()
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun logDiscoverWarn(msg: String) {
        runCatching { android.util.Log.w("PearTubeDiscover", msg) }
    }

    internal suspend fun httpPostText(
        url: String,
        body: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String? {
        if (!ExternalImageCache.isLoopbackUrl(url)) {
            if (failClosedMeta) return null
            clearnetRequestHook?.invoke(url)
        }
        currentCoroutineContext().ensureActive()
        return executeCancellableHttp { activeConn, isCancelled ->
            var conn: HttpURLConnection? = null
            try {
                if (isCancelled()) return@executeCancellableHttp null
                conn = FreshSessionNetwork.openFreshSessionConnection(URL(url)).apply {
                    requestMethod = "POST"
                    connectTimeout = connectTimeoutMs.coerceAtLeast(1)
                    readTimeout = readTimeoutMs.coerceAtLeast(1)
                    instanceFollowRedirects = true
                    doOutput = true
                    setRequestProperty("User-Agent", USER_AGENT)
                    headers.forEach { (k, v) -> setRequestProperty(k, v) }
                }
                activeConn.set(conn)
                if (isCancelled()) return@executeCancellableHttp null
                val payloadBytes = body.toByteArray(Charsets.UTF_8)
                conn.outputStream.use { it.write(payloadBytes) }
                val code = conn.responseCode
                if (code !in 200..299) {
                    logDiscoverWarn("POST $url -> HTTP $code")
                    return@executeCancellableHttp null
                }
                conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                    val sb = StringBuilder()
                    val buf = CharArray(8192)
                    var total = 0
                    while (!isCancelled()) {
                        val n = reader.read(buf)
                        if (n < 0) break
                        total += n
                        if (total > 2_500_000) break
                        sb.append(buf, 0, n)
                    }
                    if (isCancelled()) null else sb.toString()
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (!isCancelled()) {
                    logDiscoverWarn("POST $url failed: ${e.javaClass.simpleName}: ${e.message}")
                }
                null
            } finally {
                activeConn.compareAndSet(conn, null)
                runCatching { conn?.disconnect() }
            }
        }
    }

    internal suspend fun httpGetText(
        url: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String? {
        if (!ExternalImageCache.isLoopbackUrl(url)) {
            if (failClosedMeta) return null
            clearnetRequestHook?.invoke(url)
        }
        currentCoroutineContext().ensureActive()
        return executeCancellableHttp { activeConn, isCancelled ->
            var currentUrl = url
            for (hop in 0..3) {
                if (isCancelled()) return@executeCancellableHttp null
                var conn: HttpURLConnection? = null
                try {
                    conn = FreshSessionNetwork.openFreshSessionConnection(URL(currentUrl)).apply {
                        requestMethod = "GET"
                        connectTimeout = connectTimeoutMs.coerceAtLeast(1)
                        readTimeout = readTimeoutMs.coerceAtLeast(1)
                        instanceFollowRedirects = false
                        setRequestProperty("User-Agent", USER_AGENT)
                        headers.forEach { (k, v) -> setRequestProperty(k, v) }
                    }
                    activeConn.set(conn)
                    if (isCancelled()) return@executeCancellableHttp null
                    val code = conn.responseCode
                    if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                        val loc = conn.getHeaderField("Location")?.trim().orEmpty()
                        if (loc.isEmpty() || hop == 3) return@executeCancellableHttp null
                        val next = runCatching { URL(URL(currentUrl), loc).toString() }.getOrNull()
                            ?: return@executeCancellableHttp null
                        if (!next.startsWith("https://", ignoreCase = true)) return@executeCancellableHttp null
                        currentUrl = next
                        continue
                    }
                    if (code !in 200..299) {
                        logDiscoverWarn("GET $currentUrl -> HTTP $code")
                        return@executeCancellableHttp null
                    }
                    return@executeCancellableHttp conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                        val sb = StringBuilder()
                        val buf = CharArray(8192)
                        var total = 0
                        while (!isCancelled()) {
                            val n = reader.read(buf)
                            if (n < 0) break
                            total += n
                            if (total > 2_500_000) break
                            sb.append(buf, 0, n)
                        }
                        if (isCancelled()) null else sb.toString()
                    }
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    if (!isCancelled()) {
                        logDiscoverWarn("GET $currentUrl failed: ${e.javaClass.simpleName}: ${e.message}")
                    }
                    return@executeCancellableHttp null
                } finally {
                    activeConn.compareAndSet(conn, null)
                    runCatching { conn?.disconnect() }
                }
            }
            null
        }
    }

    private suspend fun executeCancellableHttp(
        block: (activeConn: AtomicReference<HttpURLConnection?>, isCancelled: () -> Boolean) -> String?,
    ): String? = suspendCancellableCoroutine { cont ->
        val cancelled = AtomicBoolean(false)
        val resumed = AtomicBoolean(false)
        val activeConn = AtomicReference<HttpURLConnection?>(null)
        val future = try {
            httpExecutor.submit {
                if (cancelled.get()) {
                    if (resumed.compareAndSet(false, true) && cont.isActive) {
                        cont.resume(null)
                    }
                    return@submit
                }
                var result: String? = null
                try {
                    result = block(activeConn) { cancelled.get() || Thread.currentThread().isInterrupted }
                } catch (e: Throwable) {
                    if (e is CancellationException) throw e
                    result = null
                } finally {
                    if (resumed.compareAndSet(false, true) && cont.isActive) {
                        cont.resume(result)
                    }
                }
            }
        } catch (_: Exception) {
            if (resumed.compareAndSet(false, true) && cont.isActive) {
                cont.resume(null)
            }
            return@suspendCancellableCoroutine
        }
        cont.invokeOnCancellation {
            cancelled.set(true)
            resumed.set(true)
            activeConn.getAndSet(null)?.let { conn -> runCatching { conn.disconnect() } }
            future.cancel(true)
        }
    }

    internal fun extractPrimaryArtist(rawArtist: String): String {
        val trimmed = rawArtist.trim()
        if (trimmed.isEmpty()) return ""
        val first = ARTIST_SPLIT_RE.split(trimmed, limit = 2).firstOrNull()?.trim().orEmpty()
        return first.ifBlank { trimmed }
    }

    internal fun upsizeArtworkUrl(rawUrl: String): String {
        val trimmed = rawUrl.trim()
        if (trimmed.isEmpty()) return ""
        val https = when {
            trimmed.startsWith("//") -> "https:$trimmed"
            trimmed.startsWith("http://", ignoreCase = true) -> "https://${trimmed.substring(7)}"
            else -> trimmed
        }
        return ARTWORK_SIZE_RE.replace(https, "/600x600bb$1")
    }

    internal fun parseItunesDiscovery(
        mood: String,
        query: String,
        results: List<JSONObject>,
    ): MusicDiscoverData {
        val artists = ArrayList<SuggestedArtist>()
        val seenArtists = HashSet<String>()
        val songs = ArrayList<SuggestedSong>()
        val seenSongs = HashSet<String>()
        val albums = ArrayList<SuggestedAlbum>()
        val seenAlbums = HashSet<String>()

        for (item in results) {
            val rawArtist = item.optString("artistName").trim()
            val primaryArtist = extractPrimaryArtist(rawArtist)
            val trackName = item.optString("trackName").trim()
            val collectionName = item.optString("collectionName").trim()
            val artUrl = upsizeArtworkUrl(
                item.optString("artworkUrl100").ifBlank { item.optString("artworkUrl60") },
            )
            val genre = item.optString("primaryGenreName").trim()
            val previewUrl = item.optString("previewUrl").trim()
            val trackId = item.optLong("trackId", 0L)
            val durationSecs = (item.optLong("trackTimeMillis", 0L) / 1000L).toInt().coerceAtLeast(0)
            val releaseDate = item.optString("releaseDate").trim()
            val year = if (releaseDate.length >= 4 && releaseDate.substring(0, 4).all { it.isDigit() }) {
                releaseDate.substring(0, 4)
            } else {
                ""
            }

            if (primaryArtist.isNotEmpty() && artists.size < 8) {
                val aKey = primaryArtist.lowercase(Locale.ROOT)
                if (seenArtists.add(aKey)) {
                    artists.add(
                        SuggestedArtist(
                            name = primaryArtist,
                            genre = genre.ifBlank { "Music" },
                            artUrl = artUrl,
                        ),
                    )
                }
            }

            if (trackName.isNotEmpty() && rawArtist.isNotEmpty() && songs.size < 12) {
                val sKey = "${primaryArtist.lowercase(Locale.ROOT)}|${trackName.lowercase(Locale.ROOT)}"
                if (seenSongs.add(sKey)) {
                    val id = if (trackId > 0L) "itunes:$trackId" else "itunes:$sKey"
                    songs.add(
                        SuggestedSong(
                            id = id,
                            title = trackName,
                            artist = rawArtist,
                            album = collectionName,
                            durationSecs = durationSecs,
                            artUrl = artUrl,
                            previewUrl = previewUrl,
                        ),
                    )
                }
            }

            if (collectionName.isNotEmpty() && primaryArtist.isNotEmpty() && albums.size < 8) {
                val albKey = "${primaryArtist.lowercase(Locale.ROOT)}|${collectionName.lowercase(Locale.ROOT)}"
                if (seenAlbums.add(albKey)) {
                    albums.add(
                        SuggestedAlbum(
                            title = collectionName,
                            artist = primaryArtist,
                            year = year,
                            artUrl = artUrl,
                        ),
                    )
                }
            }
        }

        return MusicDiscoverData(
            mood = mood,
            query = query,
            artists = artists,
            songs = songs,
            albums = albums,
        )
    }

    internal fun extractYtInitialData(html: String): JSONObject? {
        val markers = listOf("var ytInitialData = ", "window[\"ytInitialData\"] = ", "ytInitialData = ")
        var startIdx = -1
        for (marker in markers) {
            val pos = html.indexOf(marker)
            if (pos >= 0) {
                val brace = html.indexOf('{', pos + marker.length)
                if (brace >= 0) {
                    startIdx = brace
                    break
                }
            }
        }
        if (startIdx < 0) return null

        var depth = 0
        var inString = false
        var escaped = false
        var endIdx = -1
        for (i in startIdx until html.length) {
            val ch = html[i]
            if (inString) {
                if (escaped) {
                    escaped = false
                } else if (ch == '\\') {
                    escaped = true
                } else if (ch == '"') {
                    inString = false
                }
            } else {
                when (ch) {
                    '"' -> inString = true
                    '{' -> depth++
                    '}' -> {
                        depth--
                        if (depth == 0) {
                            endIdx = i
                            break
                        }
                    }
                }
            }
        }
        if (endIdx <= startIdx) return null
        return try {
            JSONObject(html.substring(startIdx, endIdx + 1))
        } catch (_: Exception) {
            null
        }
    }

    internal fun parseDirectYouTubeChannel(root: JSONObject, fallbackHandle: String): CreatorSuggestion? {
        val meta = root.optJSONObject("metadata")?.optJSONObject("channelMetadataRenderer")
        val header = root.optJSONObject("header")
        val pageHeader = header?.optJSONObject("pageHeaderRenderer")
        val pageModel = pageHeader?.optJSONObject("content")?.optJSONObject("pageHeaderViewModel")
        val c4 = header?.optJSONObject("c4TabbedHeaderRenderer")

        val channelId = meta?.optString("externalId").orEmpty()
            .ifBlank { c4?.optString("channelId").orEmpty() }
        val name = meta?.optString("title").orEmpty()
            .ifBlank { pageHeader?.optString("pageTitle").orEmpty() }
            .ifBlank { c4?.optString("title").orEmpty() }
            .trim()
        if (name.isEmpty()) return null

        val canonicalUrl = meta?.optString("channelUrl").orEmpty().ifBlank {
            val vanity = meta?.optString("vanityChannelUrl").orEmpty()
            if (vanity.isNotBlank()) vanity else "https://www.youtube.com/@$fallbackHandle"
        }

        var handle = ""
        var subscribers = ""
        val metaRows = pageModel
            ?.optJSONObject("metadata")
            ?.optJSONObject("contentMetadataViewModel")
            ?.optJSONArray("metadataRows")
        if (metaRows != null) {
            for (r in 0 until metaRows.length()) {
                val parts = metaRows.optJSONObject(r)?.optJSONArray("metadataParts") ?: continue
                for (p in 0 until parts.length()) {
                    val text = parts.optJSONObject(p)?.optJSONObject("text")?.optString("content").orEmpty().trim()
                    if (text.startsWith("@") && handle.isEmpty()) {
                        handle = text
                    } else if (text.contains("subscriber", ignoreCase = true) && subscribers.isEmpty()) {
                        subscribers = text
                    }
                }
            }
        }

        if (handle.isEmpty()) {
            val c4Handle = readYtText(c4?.optJSONObject("channelHandleText"))
            handle = c4Handle.ifBlank { "@${fallbackHandle.removePrefix("@")}" }
        }
        if (subscribers.isEmpty()) {
            subscribers = readYtText(c4?.optJSONObject("subscriberCountText"))
        }

        val avatar = lastThumbnailUrl(meta?.optJSONObject("avatar")?.optJSONArray("thumbnails"))
            .ifBlank {
                lastThumbnailUrl(
                    pageModel?.optJSONObject("image")
                        ?.optJSONObject("decoratedAvatarViewModel")
                        ?.optJSONObject("avatar")
                        ?.optJSONObject("avatarViewModel")
                        ?.optJSONObject("image")
                        ?.optJSONArray("sources"),
                )
            }
            .ifBlank { lastThumbnailUrl(c4?.optJSONObject("avatar")?.optJSONArray("thumbnails")) }

        return CreatorSuggestion(
            id = if (channelId.isNotBlank()) "youtube:$channelId" else "youtube:${handle.lowercase(Locale.ROOT)}",
            name = name,
            handle = handle,
            subscribers = subscribers,
            avatarUrl = normalizeThumb(avatar),
            url = if (handle.startsWith("@")) "https://www.youtube.com/$handle" else canonicalUrl,
            source = "youtube",
        )
    }

    internal fun parseYouTubeChannelSearch(root: JSONObject): List<CreatorSuggestion> {
        val found = ArrayList<CreatorSuggestion>()
        collectChannelRenderers(root, found, limit = 10)
        return found
    }

    internal fun parseYouTubeVideoSearch(json: JSONObject): List<ExternalVideoPick> {
        val found = ArrayList<ExternalVideoPick>()
        val seen = HashSet<String>()
        collectVideoRenderers(json, found, seen, limit = 14)
        return found
    }

    private fun collectVideoRenderers(
        node: Any?,
        out: MutableList<ExternalVideoPick>,
        seen: MutableSet<String>,
        limit: Int,
    ) {
        if (node == null || out.size >= limit) return
        when (node) {
            is JSONObject -> {
                val renderer = node.optJSONObject("videoRenderer")
                if (renderer != null) {
                    parseVideoRenderer(renderer)?.let { pick ->
                        if (seen.add(pick.videoId)) {
                            out.add(pick)
                        }
                    }
                    if (out.size >= limit) return
                }
                val keys = node.keys()
                while (keys.hasNext() && out.size < limit) {
                    val key = keys.next()
                    if (key == "videoRenderer") continue
                    collectVideoRenderers(node.opt(key), out, seen, limit)
                }
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    if (out.size >= limit) break
                    collectVideoRenderers(node.opt(i), out, seen, limit)
                }
            }
        }
    }

    private fun parseVideoRenderer(r: JSONObject): ExternalVideoPick? {
        val videoId = r.optString("videoId").trim()
        if (videoId.isEmpty()) return null
        val durationText = readYtText(r.optJSONObject("lengthText")).trim()
        if (durationText.isEmpty()) return null
        val title = readYtText(r.optJSONObject("title")).trim()
        if (title.isEmpty()) return null

        val ownerObj = r.optJSONObject("ownerText")
            ?: r.optJSONObject("longBylineText")
            ?: r.optJSONObject("shortBylineText")
        val channelName = readYtText(ownerObj).trim()
        val channelEndpoint = ownerObj
            ?.optJSONArray("runs")
            ?.optJSONObject(0)
            ?.optJSONObject("navigationEndpoint")
            ?.optJSONObject("browseEndpoint")
        val canonicalBase = channelEndpoint?.optString("canonicalBaseUrl").orEmpty().trim()
        val browseId = channelEndpoint?.optString("browseId").orEmpty().trim()
        val channelUrl = when {
            canonicalBase.startsWith("/") -> "https://www.youtube.com$canonicalBase"
            browseId.isNotEmpty() -> "https://www.youtube.com/channel/$browseId"
            else -> ""
        }
        val publishedText = readYtText(r.optJSONObject("publishedTimeText")).trim()

        return ExternalVideoPick(
            videoId = videoId,
            title = title,
            channelName = channelName,
            channelUrl = channelUrl,
            durationText = durationText,
            publishedText = publishedText,
            thumbUrl = "https://i.ytimg.com/vi/$videoId/hqdefault.jpg",
            watchUrl = "https://www.youtube.com/watch?v=$videoId",
        )
    }

    private fun collectChannelRenderers(node: Any?, out: MutableList<CreatorSuggestion>, limit: Int) {
        if (node == null || out.size >= limit) return
        when (node) {
            is JSONObject -> {
                val renderer = node.optJSONObject("channelRenderer")
                if (renderer != null) {
                    parseChannelRenderer(renderer)?.let { out.add(it) }
                    if (out.size >= limit) return
                }
                val keys = node.keys()
                while (keys.hasNext() && out.size < limit) {
                    val key = keys.next()
                    if (key == "channelRenderer") continue
                    collectChannelRenderers(node.opt(key), out, limit)
                }
            }
            is JSONArray -> {
                for (i in 0 until node.length()) {
                    if (out.size >= limit) break
                    collectChannelRenderers(node.opt(i), out, limit)
                }
            }
        }
    }

    private fun parseChannelRenderer(r: JSONObject): CreatorSuggestion? {
        val channelId = r.optString("channelId").trim()
        val name = readYtText(r.optJSONObject("title")).trim()
        if (name.isEmpty()) return null

        val canonicalBase = r.optJSONObject("navigationEndpoint")
            ?.optJSONObject("browseEndpoint")
            ?.optString("canonicalBaseUrl")
            .orEmpty()
            .trim()

        val subText = readYtText(r.optJSONObject("subscriberCountText")).trim()
        val vidText = readYtText(r.optJSONObject("videoCountText")).trim()

        // YouTube's modern layout often places @handle in subscriberCountText and subscriber count in videoCountText.
        val handle = when {
            subText.startsWith("@") -> subText
            canonicalBase.startsWith("/@") -> canonicalBase.removePrefix("/")
            else -> ""
        }
        val subscribers = when {
            vidText.contains("subscriber", ignoreCase = true) -> vidText
            subText.contains("subscriber", ignoreCase = true) -> subText
            else -> ""
        }

        val url = when {
            handle.startsWith("@") -> "https://www.youtube.com/$handle"
            canonicalBase.startsWith("/") -> "https://www.youtube.com$canonicalBase"
            channelId.isNotEmpty() -> "https://www.youtube.com/channel/$channelId"
            else -> return null
        }

        val avatar = lastThumbnailUrl(r.optJSONObject("thumbnail")?.optJSONArray("thumbnails"))
        val badges = r.optJSONArray("ownerBadges")
        var verified = false
        if (badges != null) {
            for (i in 0 until badges.length()) {
                val style = badges.optJSONObject(i)
                    ?.optJSONObject("metadataBadgeRenderer")
                    ?.optString("style")
                    .orEmpty()
                if (style.contains("VERIFIED", ignoreCase = true)) {
                    verified = true
                    break
                }
            }
        }
        return CreatorSuggestion(
            id = if (channelId.isNotEmpty()) "youtube:$channelId" else "youtube:${url.lowercase(Locale.ROOT)}",
            name = name,
            handle = handle,
            subscribers = subscribers,
            avatarUrl = normalizeThumb(avatar),
            url = url,
            verified = verified,
            source = "youtube",
        )
    }

    private fun readYtText(obj: JSONObject?): String {
        if (obj == null) return ""
        val simple = obj.optString("simpleText")
        if (simple.isNotEmpty()) return simple
        val runs = obj.optJSONArray("runs") ?: return ""
        val sb = StringBuilder()
        for (i in 0 until runs.length()) {
            sb.append(runs.optJSONObject(i)?.optString("text").orEmpty())
        }
        return sb.toString()
    }

    private fun lastThumbnailUrl(arr: JSONArray?): String {
        if (arr == null || arr.length() == 0) return ""
        for (i in arr.length() - 1 downTo 0) {
            val url = arr.optJSONObject(i)?.optString("url").orEmpty().trim()
            if (url.isNotEmpty()) return url
        }
        return ""
    }

    private fun normalizeThumb(raw: String): String {
        val trimmed = raw.trim()
        return when {
            trimmed.startsWith("//") -> "https:$trimmed"
            trimmed.startsWith("http://", ignoreCase = true) -> "https://${trimmed.substring(7)}"
            else -> trimmed
        }
    }
}
