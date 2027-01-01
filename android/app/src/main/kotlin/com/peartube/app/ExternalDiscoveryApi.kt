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
    /** Identity of the chosen YouTube format: itag, audio track id and xtags. */
    val youTubeFormat: String = "",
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
                            runQuietly("preview release") { ready.release() }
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
            runQuietly("preview stop") {
                current.setOnPreparedListener(null)
                current.setOnCompletionListener(null)
                current.setOnErrorListener(null)
                if (current.isPlaying) current.stop()
            }
            runQuietly("preview reset") { current.reset() }
            runQuietly("preview release") { current.release() }
        }
        if (_state.value.activeId != null || _state.value.loading || _state.value.playing) {
            _state.value = PreviewState()
        }
    }
}

private inline fun runQuietly(op: String, block: () -> Unit) {
    runCatching(block).onFailure { android.util.Log.d("PearTubeDiscover", "$op failed", it) }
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
        runQuietly("art dir mkdirs") { dir.mkdirs() }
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
            runQuietly("abort socket close") { sock.close() }
        }
        if (socketsToClose.isNotEmpty()) {
            runQuietly("abort conn disconnect") { attempt.conn.disconnect() }
        } else {
            // Plain HttpURLConnection.disconnect() on OpenJDK acquires MeteredStream.readLock,
            // which can block until readTimeout if another thread is inside input.read().
            clearnetAbortScope.launch { runQuietly("abort conn disconnect") { attempt.conn.disconnect() } }
        }
    }

    private fun registerClearnetAttempt(conn: HttpURLConnection, parentJob: Job?): ClearnetAttempt? {
        synchronized(clearnetLock) {
            if (failClosedEnforced || ExternalDiscoveryApi.isFailClosed()) {
                runQuietly("blocked conn disconnect") { conn.disconnect() }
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
                runQuietly("blocked socket close") { sock.close() }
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

    /** Clears cached artwork images on disk and in memory while keeping loopback-origins.txt. */
    fun clearDiskCache(): Long {
        failedUrls.clear()
        runCatching { synchronized(cache) { cache.evictAll() } }
            .onFailure { err ->
                try {
                    android.util.Log.w("ExternalImageCache", "clearDiskCache evictAll failed", err)
                } catch (_: RuntimeException) {
                    // JVM unit tests without android.util.Log stub
                }
            }
        return SafeDirScanner.purgeDirFiles(diskCacheDir, keepNames = setOf("loopback-origins.txt"))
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
        runQuietly("bitmap cache put") { synchronized(cache) { cache.put(key, bitmap) } }
    }

    private fun putAndroidBitmap(key: String, bmp: Bitmap): ImageBitmap {
        val img = bmp.asImageBitmap()
        runQuietly("bitmap cache put") { synchronized(cache) { cache.put(key, img) } }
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
            runQuietly("corrupt art delete") { file.delete() }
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
                conn?.let { runQuietly("hop disconnect") { it.disconnect() } }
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
                    registeredClearnetAttempt?.let(::abortClearnetAttempt) ?: runQuietly("fail-closed disconnect") { opened.disconnect() }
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
                runQuietly("fetch disconnect") { conn?.disconnect() }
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
            if (!written) {
                runQuietly("tmp delete") { created.delete() }
            }
            if (diskWriteCounter.incrementAndGet() % PRUNE_EVERY_N_WRITES == 0) {
                pruneDiskCacheIfNeeded(dir)
            }
        }.onFailure {
            tmp?.let { runQuietly("tmp delete") { it.delete() } }
        }
        return written
    }

    private fun pruneDiskCacheIfNeeded(dir: File) {
        val files = dir.listFiles { f -> f.isFile && f.name.endsWith(".img") } ?: return
        if (files.size <= MAX_DISK_FILES) return
        files.sortBy { it.lastModified() }
        val toRemove = files.size - (MAX_DISK_FILES - 40)
        for (i in 0 until toRemove.coerceAtMost(files.size)) {
            runQuietly("prune art") { files[i].delete() }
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
                runQuietly("meta writeback") { localMetaClient.postMetaCache(payload) }
            }
        }
    }
    private const val CINEMA_DISCOVER_DISK_TTL_MS = 30 * 60_000L
    private const val EXTERNAL_VIDEOS_TTL_MS = 15 * 60_000L
    private const val RESOLVED_AUDIO_TTL_MS = 30 * 60_000L

    /** The late-range probe reads this many bytes near [LATE_PROBE_MEDIA_MS] of media. */
    private const val LATE_PROBE_BYTES = 1024L
    private const val LATE_PROBE_MEDIA_MS = 90_000L
    private const val LATE_PROBE_TIMEOUT_MS = 5_000
    /** Fresh visitors tried when googlevideo cuts a reply after about a minute. */
    private const val LATE_PROBE_FRESH_VISITORS = 3

    /** Text-search audio sources that the engine's `discover.audio` must never use for a track. */
    private val TEXT_SEARCH_AUDIO_SOURCES = setOf(
        AudioStreamSource.BANDCAMP,
        AudioStreamSource.SOUNDCLOUD,
        AudioStreamSource.AUDIUS,
        AudioStreamSource.ODYSEE,
    )
    private const val RADIO_NEXT_TTL_MS = 15 * 60_000L
    private const val YTM_CACHE_TTL_MS = 15 * 60_000L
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

    private fun hasEngineEndpoint(): Boolean =
        localApiBaseUrl != null || ActiveEngineBridge.current()?.isBinaryRpc == true

    private fun canWriteThroughLocalMeta(): Boolean = !failClosedMeta && hasEngineEndpoint()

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
        if (!hasEngineEndpoint()) return@withContext null
        val browse = localMetaClient.browseCatalog(type = kind, list = "top", query = cleanTitle).getOrNull()
            ?: return@withContext null

        val resolved = pickBestCatalogSearchImdb(browse.items, cleanTitle).orEmpty()
        titleImdbCache[key] = resolved
        if (idFile != null) {
            runQuietly("write titleImdb") {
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

        // Step 2: Privacy fail-closed — zero clearnet/engine-catalog calls
        if (failClosedMeta) return@withContext null

        // Step 3: Offline disk cache -> engine /v1/catalog/title/:id
        val diskDir = ExternalImageCache.diskDirectory()
        val metaFile = diskDir?.let { File(it, "meta_${kind}_${tt}.json") }
        if (metaFile != null && metaFile.isFile && metaFile.length() > 0L) {
            val savedText = runCatching { metaFile.readText(Charsets.UTF_8) }.getOrNull()
            val fromDisk = savedText?.let { raw ->
                runCatching {
                    val detail = CatalogTitleDetail.from(JSONObject(raw), localApiBaseUrl)
                    if (detail.title.isNotBlank() || detail.imdbId.isNotBlank()) {
                        catalogTitleDetailToCinemaMeta(detail, tt, kind)
                    } else {
                        null
                    }
                }.getOrNull()
            }
            if (fromDisk != null) {
                titleMetaCache[cacheKey] = fromDisk
                writeThroughTitleMeta(fromDisk)
                return@withContext fromDisk
            } else {
                runQuietly("delete corrupt meta") { metaFile.delete() }
            }
        }

        if (!hasEngineEndpoint()) return@withContext null
        val encodedTt = URLEncoder.encode(tt, "UTF-8").replace("+", "%20")
        val json = localMetaClient.requestJson(
            method = "GET",
            path = "/v1/catalog/title/$encodedTt?type=$kind",
            readTimeoutMs = 15_000,
        ).getOrNull() ?: return@withContext null
        val parsed = catalogTitleDetailToCinemaMeta(CatalogTitleDetail.from(json, localApiBaseUrl), tt, kind)
        titleMetaCache[cacheKey] = parsed
        writeThroughTitleMeta(parsed)
        writeDiskCacheText(metaFile, json.toString(), atomic = true)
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

        // Step 2: Fail closed with zero clearnet/engine-catalog calls
        if (failClosedMeta) return@withContext CinemaDiscoverData(genre = normGenre)

        // Step 3: Offline disk cache -> engine /v1/catalog/browse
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
            val mItems = runCatching {
                CatalogBrowseResult.from(JSONObject(movieFile.readText(Charsets.UTF_8)), localApiBaseUrl).items
            }.getOrNull()
            val sItems = runCatching {
                CatalogBrowseResult.from(JSONObject(seriesFile.readText(Charsets.UTF_8)), localApiBaseUrl).items
            }.getOrNull()
            if (mItems != null && sItems != null) {
                val movies = catalogBrowseItemsToCinema(mItems, "movie")
                val series = catalogBrowseItemsToCinema(sItems, "series")
                if (movies.isNotEmpty() || series.isNotEmpty()) {
                    val data = CinemaDiscoverData(genre = normGenre, movies = movies, series = series)
                    cinemaDiscoverCache[normGenre] = data
                    return@withContext data
                }
            }
        }

        if (!hasEngineEndpoint()) return@withContext CinemaDiscoverData(genre = normGenre)
        val isPopular = normGenre.equals("Popular", ignoreCase = true)
        val isTopRated = normGenre.equals("Top Rated", ignoreCase = true)
        val listId = if (isTopRated) "imdbRating" else "top"
        val genreParam = if (isPopular || isTopRated) "" else normGenre
        val genreQuery = genreParam.takeIf { it.isNotEmpty() }?.let { "&genre=${URLEncoder.encode(it, "UTF-8")}" }.orEmpty()

        val (moviesJson, seriesJson) = coroutineScope {
            val m = async {
                localMetaClient.requestJson("GET", "/v1/catalog/browse?type=movie&list=$listId$genreQuery", readTimeoutMs = 15_000).getOrNull()
            }
            val s = async {
                localMetaClient.requestJson("GET", "/v1/catalog/browse?type=series&list=$listId$genreQuery", readTimeoutMs = 15_000).getOrNull()
            }
            m.await() to s.await()
        }

        val movies = moviesJson?.let { catalogBrowseItemsToCinema(CatalogBrowseResult.from(it, localApiBaseUrl).items, "movie") }.orEmpty()
        val series = seriesJson?.let { catalogBrowseItemsToCinema(CatalogBrowseResult.from(it, localApiBaseUrl).items, "series") }.orEmpty()
        val data = CinemaDiscoverData(genre = normGenre, movies = movies, series = series)
        if (movies.isNotEmpty() || series.isNotEmpty()) {
            cinemaDiscoverCache[normGenre] = data
            writeThroughDiscoverItems(movies)
            writeThroughDiscoverItems(series)
            moviesJson?.let { writeDiskCacheText(movieFile, it.toString()) }
            seriesJson?.let { writeDiskCacheText(seriesFile, it.toString()) }
        }
        data
    }

    suspend fun fetchFeaturedCreators(): List<CreatorSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta) return@withContext emptyList()
        cachedFeaturedCreators?.let { return@withContext it }
        if (!hasEngineEndpoint()) return@withContext FEATURED_CREATORS
        val resolved = coroutineScope {
            FEATURED_CREATORS.map { fallback ->
                async {
                    val handle = fallback.handle.removePrefix("@").trim()
                    val hits = if (handle.isNotEmpty()) searchCreatorsTypeahead("@$handle") else emptyList()
                    val live = hits.firstOrNull { cand ->
                        cand.handle.removePrefix("@").equals(handle, ignoreCase = true) && cand.avatarUrl.isNotBlank()
                    } ?: hits.firstOrNull { it.avatarUrl.isNotBlank() } ?: hits.firstOrNull()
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
        if (!hasEngineEndpoint()) return@withContext emptyList()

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

        val items = localMetaClient.browseDiscover(
            query = searchQuery,
            sources = listOf("youtube"),
            limit = 20,
        ).getOrNull()?.items.orEmpty()
        val parsed = discoverBrowseItemsToVideoPicks(items, localApiBaseUrl)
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

    private suspend fun postYouTubePlayer(
        cleanId: String,
        profile: YtAudioClientProfile,
        visitor: String,
    ): String? {
        val clientObj = JSONObject()
            .put("clientName", profile.clientName)
            .put("clientVersion", profile.clientVersion)
            .put("hl", "en")
            .put("gl", "US")
            .apply {
                for ((k, v) in profile.extraFields) {
                    put(k, v)
                }
                if (visitor.isNotEmpty()) put("visitorData", visitor)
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
            if (visitor.isNotEmpty()) put("X-Goog-Visitor-Id", visitor)
        }
        return httpPostText(
            url = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
            body = payload.toString(),
            headers = headers,
            connectTimeoutMs = AUDIO_PLAYER_CONNECT_TIMEOUT_MS,
            readTimeoutMs = AUDIO_PLAYER_READ_TIMEOUT_MS,
        )
    }

    private data class YouTubeStreamOrigin(
        val videoId: String,
        val profile: YtAudioClientProfile,
        val format: String,
    )

    /** Which video and client signed each recently resolved googlevideo URL. */
    private val youTubeStreamOrigins = java.util.Collections.synchronizedMap(
        object : LinkedHashMap<String, YouTubeStreamOrigin>() {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, YouTubeStreamOrigin>) = size > 64
        },
    )

    private fun itagOf(url: String): String? = Regex("""[?&]itag=(\d+)""").find(url)?.groupValues?.get(1)

    /**
     * A new signed URL for the format behind [refusedUrl] once googlevideo starts refusing it:
     * the same video, client and user agent, and the same itag and audio track. Null when
     * [refusedUrl] was not resolved here, or the player no longer offers that exact format.
     */
    internal suspend fun refreshYouTubeAudioUrl(refusedUrl: String): String? = withContext(Dispatchers.IO) {
        val origin = youTubeStreamOrigins[refusedUrl] ?: return@withContext null
        var lastUrl: String? = null
        for (attempt in 0..LATE_PROBE_FRESH_VISITORS) {
            val visitor = fetchYouTubeVisitorData(origin.videoId, forceFresh = attempt > 0)
            if (attempt > 0 && visitor.isEmpty()) break
            val body = postYouTubePlayer(origin.videoId, origin.profile, visitor) ?: return@withContext lastUrl
            val streamingData = runCatching { JSONObject(body).optJSONObject("streamingData") }.getOrNull()
                ?: return@withContext lastUrl
            val same = youTubeAudioCandidates(streamingData).filter { it.formatId == origin.format }
            val best = pickYouTubeAudio(same) ?: return@withContext lastUrl
            youTubeStreamOrigins[best.url] = origin
            lastUrl = best.url
            if (!isLateRangeRefused(best.url, best.contentLength, best.durationMs, origin.profile.userAgent)) {
                if (attempt > 0) cachedVisitorData = System.currentTimeMillis() to visitor
                return@withContext best.url
            }
            // googlevideo cuts this visitor's URLs after about a minute: never mint with it again.
            // The sw.js_data fallback caches even fresh visitors, so clear after every refusal.
            cachedVisitorData = null
        }
        lastUrl
    }

    /**
     * Whether googlevideo refuses a range near the one-minute mark of [url]. Replies minted for
     * a flagged visitor serve only about the first minute of media, then answer 403.
     * HLS, non-googlevideo hosts and unknown sizes are never reported refused.
     */
    private fun isLateRangeRefused(
        url: String,
        contentLength: Long,
        durationMs: Long,
        userAgent: String,
        isHls: Boolean = false,
    ): Boolean {
        if (isHls || contentLength <= LATE_PROBE_BYTES || durationMs <= 0L) return false
        val host = runCatching { URL(url).host.lowercase() }.getOrNull() ?: return false
        if (host != "googlevideo.com" && !host.endsWith(".googlevideo.com")) return false
        val start = minOf(
            contentLength - LATE_PROBE_BYTES,
            contentLength * minOf(LATE_PROBE_MEDIA_MS, durationMs) / durationMs,
        )
        val probeUrl = url + (if ('?' in url) "&" else "?") + "range=$start-${start + LATE_PROBE_BYTES - 1}"
        var conn: HttpURLConnection? = null
        return try {
            conn = FreshSessionNetwork.openFreshSessionConnection(URL(probeUrl)).apply {
                requestMethod = "GET"
                connectTimeout = LATE_PROBE_TIMEOUT_MS
                readTimeout = LATE_PROBE_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", userAgent)
            }
            val code = conn.responseCode
            if (code == 403) {
                logDiscoverWarn("googlevideo refused the late range at byte $start (HTTP 403)")
                true
            } else {
                if (code !in 200..299) logDiscoverWarn("late range probe at byte $start -> HTTP $code")
                false
            }
        } catch (e: Exception) {
            logDiscoverWarn("late range probe failed: ${e.javaClass.simpleName}: ${e.message}")
            false
        } finally {
            conn?.disconnect()
        }
    }

    private fun isLateRangeRefused(stream: ResolvedAudioStream): Boolean =
        isLateRangeRefused(stream.streamUrl, stream.contentLength, stream.durationMs, stream.userAgent, stream.isHls)

    private class AudioCand(
        val url: String,
        val formatId: String,
        val isWebm: Boolean,
        val isMp4: Boolean,
        val contentType: String,
        val bitrate: Long,
        val durationMs: Long,
        val contentLength: Long,
    )

    /** Playable audio formats: adaptive audio, or progressive formats when there is none. */
    private fun youTubeAudioCandidates(streamingData: JSONObject): List<AudioCand> {
        fun read(list: String, accept: (String) -> Boolean): List<AudioCand> {
            val formats = streamingData.optJSONArray(list) ?: return emptyList()
            val out = ArrayList<AudioCand>()
            for (i in 0 until formats.length()) {
                val f = formats.optJSONObject(i) ?: continue
                val url = f.optString("url").trim()
                val mime = f.optString("mimeType").trim()
                if (url.isEmpty() || !accept(mime)) continue
                val baseMime = mime.substringBefore(';').trim().lowercase(Locale.ROOT)
                val approxDur = f.optString("approxDurationMs").toLongOrNull()
                    ?: f.optLong("approxDurationMs", 0L)
                val contentLen = (
                    f.optString("contentLength").toLongOrNull()
                        ?: f.optLong("contentLength", -1L)
                    ).takeIf { it > 0L } ?: -1L
                val itag = f.optString("itag").ifEmpty { itagOf(url).orEmpty() }
                val track = f.optJSONObject("audioTrack")?.optString("id").orEmpty()
                out.add(
                    AudioCand(
                        url = url,
                        formatId = "$itag|$track|${f.optString("xtags")}",
                        isWebm = baseMime == "audio/webm",
                        isMp4 = baseMime == "audio/mp4" || baseMime == "video/mp4",
                        contentType = baseMime.ifBlank { "audio/mp4" },
                        bitrate = f.optLong("bitrate", 0L).coerceAtLeast(0L),
                        durationMs = approxDur.coerceAtLeast(0L),
                        contentLength = contentLen,
                    ),
                )
            }
            return out
        }
        return read("adaptiveFormats") { it.startsWith("audio/", ignoreCase = true) }
            .ifEmpty { read("formats") { true } }
    }

    private fun pickYouTubeAudio(candidates: List<AudioCand>): AudioCand? {
        // Prefer WebM/Opus (itag 251): EBML Info + Tracks + Cues sit in the first ~1 KiB, so
        // oxideav-mkv opens on the first read (~300 ms) instead of oxideav-mp4 walking every
        // DASH moof fragment to EOF across serial Range chunks (~4–20 s).
        val webmPool = candidates.filter { it.isWebm }
        val mp4Pool = candidates.filter { it.isMp4 }
        val chosenPool = when {
            webmPool.isNotEmpty() -> webmPool
            mp4Pool.isNotEmpty() -> mp4Pool
            else -> candidates
        }
        return chosenPool.maxByOrNull { it.bitrate }
    }

    private suspend fun tryYouTubeAudioPlayerLadder(
        cleanId: String,
        initialVisitor: String,
    ): Pair<AudioStreamResolveOutcome, String> {
        var activeVisitor = initialVisitor
        var lastFailure: AudioStreamResolveOutcome? = null
        for (profile in ytAudioClientLadder) {
            currentCoroutineContext().ensureActive()
            val body = postYouTubePlayer(cleanId, profile, activeVisitor) ?: continue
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
                youTubeStreamOrigins[outcome.stream.streamUrl] =
                    YouTubeStreamOrigin(cleanId, profile, outcome.stream.youTubeFormat)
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
        val rawUrl = audioQuality?.streamUrl?.trim() ?: return null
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
                val firstStream = outcome.stream
                if (firstStream != null) {
                    AudioStreamBalancer.recordSuccess(AudioStreamSource.YOUTUBE)
                    var resolvedStream: ResolvedAudioStream = firstStream
                    var refused = isLateRangeRefused(resolvedStream)
                    if (refused) {
                        // googlevideo cuts this visitor's replies after about a minute of media:
                        // drop it and mint again with fresh visitors.
                        cachedVisitorData = null
                        for (attempt in 1..LATE_PROBE_FRESH_VISITORS) {
                            currentCoroutineContext().ensureActive()
                            val freshVisitor = fetchYouTubeVisitorData(cleanId, forceFresh = true)
                            if (freshVisitor.isEmpty()) break
                            val (retryOutcome, retryVisitor) = tryYouTubeAudioPlayerLadder(cleanId, freshVisitor)
                            val retryStream = retryOutcome.stream ?: break
                            outcome = retryOutcome
                            nextVisitor = retryVisitor
                            resolvedStream = retryStream
                            refused = isLateRangeRefused(retryStream)
                            if (!refused) break
                        }
                    }
                    if (!refused) {
                        if (nextVisitor.isNotEmpty()) {
                            cachedVisitorData = System.currentTimeMillis() to nextVisitor
                        }
                        resolvedAudioCache[cleanId] = System.currentTimeMillis() to resolvedStream
                    } else {
                        // The sw.js_data fallback caches even fresh visitors: drop the cut one.
                        cachedVisitorData = null
                    }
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
     * Audio resolver with automatic bot-check circuit breaking. It plays only authentic YouTube audio:
     * 1. Primary path: Rust `peartube-native` + `ubit` (`discover.audio` HRPC).
     * 2. Fallback path (when the engine has no `discover.audio`): direct YouTube, then the configured
     *    Home Relay. A metadata-only track first resolves to a strongly matching YouTube video.
     * It never falls back to a Bandcamp, SoundCloud, Audius, or Odysee text search: those matches
     * played live recordings, covers, and remixes under the original song's title and artwork.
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
                // Engines older than peartube-native #114 still race these text searches unless excluded.
                excludeSources = (excludeSources + TEXT_SEARCH_AUDIO_SOURCES).mapTo(HashSet()) { it.id },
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
        var winner: ResolvedAudioStream? = null
        val ytOrRelayEligible = (AudioStreamSource.YOUTUBE !in excludeSources &&
            AudioStreamBalancer.isAvailable(AudioStreamSource.YOUTUBE)) ||
            (AudioStreamSource.HOME_RELAY !in excludeSources &&
                AudioStreamBalancer.isAvailable(AudioStreamSource.HOME_RELAY))
        if (ytOrRelayEligible) {
            val resolvedVid = cleanVid.ifEmpty {
                findMatchingYouTubeVideoId(cleanArtist, cleanTitle, expectedDurationSec)
            }
            if (resolvedVid.isNotEmpty()) {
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
            }
        } else if (AudioStreamBalancer.isYouTubeBotBlocked()) {
            lastOutcome = AudioStreamResolveOutcome(
                stream = null,
                errorMessage = "YouTube is blocking streaming from this network (bot check).",
                networkBlocked = true,
            )
        }

        if (winner != null) {
            AudioStreamSource.fromId(winner.source)?.let { AudioStreamBalancer.recordSuccess(it) }
            resolvedAudioCache[cacheKey] = System.currentTimeMillis() to winner
            return@withContext AudioStreamResolveOutcome(stream = winner)
        }

        val finalMessage = when {
            lastOutcome.networkBlocked || AudioStreamBalancer.isYouTubeBotBlocked() ->
                "YouTube is bot-checking this network and no Home Relay stream is available — try Find Lossless on Soulseek."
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
        // optString turns a JSON null into "null"; read the artist names as strings only.
        val artistName = (root.opt("artist") as? String).orEmpty().trim()
        val trackInfo = root.optJSONArray("trackinfo") ?: return null
        val remixerNamedTokens = TrackMatchVerifier.meaningfulTokens(targetTitle).toSet()

        for (i in 0 until trackInfo.length()) {
            val item = trackInfo.optJSONObject(i) ?: continue
            val candTitle = item.optString("title").trim()
            // Split releases and compilations name each track's own artist; it wins over the album's.
            val ownArtist = (item.opt("artist") as? String)?.trim()?.takeIf { it.isNotEmpty() }
            val durSec = item.optDouble("duration", 0.0).toInt().coerceAtLeast(0)
            val fileObj = item.optJSONObject("file") ?: continue
            val rawUrl = ((fileObj.opt("mp3-128") as? String)
                ?: fileObj.keys().asSequence().firstNotNullOfOrNull { fileObj.opt(it) as? String })
                .orEmpty()
                .trim()
            if (rawUrl.isEmpty()) continue
            fun matches(candArtist: String) = TrackMatchVerifier.isStrongMatch(
                targetArtist = targetArtist,
                targetTitle = targetTitle,
                candArtist = candArtist,
                candTitle = candTitle,
                candDurationSec = durSec,
                expectedDurationSec = expectedDurationSec,
                strictArtistField = true,
            )
            // Remix releases name the remixer as the track artist. When the target title names that
            // remixer, the album artist must match instead.
            val remixerNamed = ownArtist != null && TrackMatchVerifier.meaningfulTokens(ownArtist).let { toks ->
                toks.isNotEmpty() && toks.all { it in remixerNamedTokens }
            }
            if (!(matches(ownArtist ?: artistName) || (remixerNamed && matches(artistName)))) continue
            val streamUrl = when {
                rawUrl.startsWith("//") -> "https:$rawUrl"
                rawUrl.startsWith("https://") -> rawUrl
                else -> continue
            }
            return resolvedBandcampStream(item, streamUrl, pageUrl, fallbackVideoId)
        }
        return null
    }

    private fun resolvedBandcampStream(
        picked: JSONObject,
        streamUrl: String,
        pageUrl: String,
        fallbackVideoId: String,
    ): ResolvedAudioStream {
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

    private fun JSONObject.optStr(key: String): String =
        if (isNull(key)) "" else optString(key, "").trim()

    private fun resolveEngineAssetUrl(raw: String, apiBaseUrl: String? = localApiBaseUrl): String {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return ""
        if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
            val base = apiBaseUrl?.trimEnd('/')
                ?: if (ActiveEngineBridge.current()?.isBinaryRpc == true) "http://peartube.ipc" else return ""
            return "$base$trimmed"
        }
        return normalizeThumb(trimmed)
    }

    internal fun parseEngineRadioTracks(
        json: JSONObject,
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 20,
        apiBaseUrl: String? = localApiBaseUrl,
    ): List<RadioTrackSuggestion> {
        val arr = json.optJSONArray("tracks") ?: return emptyList()
        val out = ArrayList<RadioTrackSuggestion>(minOf(arr.length(), limit))
        val seen = HashSet<String>(excludeVideoIds)
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val vid = obj.optStr("videoId")
            val title = obj.optStr("title")
            if (vid.length != 11 || title.isEmpty() || !seen.add(vid)) continue
            val art = resolveEngineAssetUrl(obj.optStr("artUrl"), apiBaseUrl)
                .ifBlank { "https://i.ytimg.com/vi/$vid/hqdefault.jpg" }
            out.add(
                RadioTrackSuggestion(
                    videoId = vid,
                    title = title,
                    artist = obj.optStr("artist"),
                    album = obj.optStr("album"),
                    durationSecs = obj.optInt("durationSecs", 0).coerceAtLeast(0),
                    artUrl = art,
                ),
            )
            if (out.size >= limit) break
        }
        return out
    }

    suspend fun fetchRadioNext(
        seedVideoId: String?,
        artist: String,
        title: String,
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 14,
    ): List<RadioTrackSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext emptyList()
        val seedId = seedVideoId?.trim()?.takeIf { it.length == 11 }.orEmpty()
        val cleanArtist = artist.trim()
        val cleanTitle = title.trim()
        if (seedId.isEmpty() && cleanArtist.isEmpty() && cleanTitle.isEmpty()) return@withContext emptyList()
        val cacheKey = seedId.ifEmpty { "q:${fold(cleanArtist)}|${fold(cleanTitle)}" }
        val now = System.currentTimeMillis()
        val rawList = radioNextCache[cacheKey]?.takeIf { now - it.first < RADIO_NEXT_TTL_MS }?.second ?: run {
            val payload = JSONObject()
                .put("limit", maxOf(limit, 35))
                .apply {
                    if (seedId.isNotEmpty()) put("seedVideoId", seedId)
                    if (cleanArtist.isNotEmpty()) put("artist", cleanArtist)
                    if (cleanTitle.isNotEmpty()) put("title", cleanTitle)
                    if (excludeVideoIds.isNotEmpty()) put("excludeVideoIds", JSONArray(excludeVideoIds.toList()))
                }
            val json = localMetaClient.requestJson("POST", "/v1/discover/music/radio", body = payload, readTimeoutMs = 15_000)
                .getOrNull() ?: return@withContext emptyList()
            val parsed = parseEngineRadioTracks(json, excludeVideoIds = if (seedId.isNotEmpty()) setOf(seedId) else emptySet(), limit = 40)
            if (parsed.isNotEmpty()) radioNextCache[cacheKey] = System.currentTimeMillis() to parsed
            parsed
        }
        val excluded = if (seedId.isNotEmpty()) excludeVideoIds + seedId else excludeVideoIds
        rawList.filter { it.videoId !in excluded }.take(limit)
    }

    suspend fun fetchPlaylistRadio(
        playlistId: String,
        params: String = "",
        seedVideoId: String = "",
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 35,
    ): List<RadioTrackSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext emptyList()
        val pid = playlistId.trim()
        if (pid.isEmpty()) return@withContext emptyList()
        val cacheKey = "pl:$pid|${params.trim()}"
        val now = System.currentTimeMillis()
        val rawList = radioNextCache[cacheKey]?.takeIf { now - it.first < RADIO_NEXT_TTL_MS }?.second ?: run {
            val payload = JSONObject()
                .put("playlistId", pid)
                .put("limit", maxOf(limit, 50))
                .apply {
                    if (params.isNotBlank()) put("params", params.trim())
                    if (seedVideoId.trim().length == 11) put("seedVideoId", seedVideoId.trim())
                }
            val json = localMetaClient.requestJson("POST", "/v1/discover/music/radio", body = payload, readTimeoutMs = 15_000)
                .getOrNull() ?: return@withContext emptyList()
            val parsed = parseEngineRadioTracks(json, excludeVideoIds = emptySet(), limit = 50)
            if (parsed.isNotEmpty()) radioNextCache[cacheKey] = System.currentTimeMillis() to parsed
            parsed
        }
        rawList.filter { it.videoId !in excludeVideoIds }.take(limit)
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

    internal fun parseEngineTrackAlbumMeta(
        json: JSONObject,
        fallbackArtist: String = "",
        apiBaseUrl: String? = localApiBaseUrl,
    ): ResolvedTrackAlbumMeta? {
        val album = json.optStr("album")
        val artUrl = resolveEngineAssetUrl(json.optStr("artUrl"), apiBaseUrl)
            .takeIf { ExternalImageCache.isAllowedUrl(it) }
            .orEmpty()
        val mbid = json.optStr("mbid")
        val dzAlbum = json.optStr("dzAlbum")
        if (album.isEmpty() && artUrl.isEmpty() && mbid.isEmpty() && dzAlbum.isEmpty()) return null
        val trackNum = if (!json.isNull("trackNumber")) json.optInt("trackNumber", 0).takeIf { it > 0 } else null
        return ResolvedTrackAlbumMeta(
            album = album,
            albumBrowseId = json.optStr("albumBrowseId"),
            artist = json.optStr("artist").ifBlank { fallbackArtist },
            year = json.optStr("year"),
            artUrl = artUrl,
            trackNumber = trackNum,
            mbid = mbid,
            dzAlbum = dzAlbum,
        )
    }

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
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext null

        val params = buildList {
            if (cleanVid.length == 11) add("videoId=${URLEncoder.encode(cleanVid, "UTF-8")}")
            if (cleanArtist.isNotEmpty()) add("artist=${URLEncoder.encode(cleanArtist, "UTF-8")}")
            if (cleanTitle.isNotEmpty()) add("title=${URLEncoder.encode(cleanTitle, "UTF-8")}")
            if (cleanBrowseId.isNotEmpty()) add("albumBrowseId=${URLEncoder.encode(cleanBrowseId, "UTF-8")}")
        }
        if (params.isEmpty()) return@withContext null
        val json = localMetaClient.requestJson(
            method = "GET",
            path = "/v1/discover/music/track-meta?${params.joinToString("&")}",
            readTimeoutMs = 12_000,
        ).getOrNull() ?: return@withContext null
        val resolved = parseEngineTrackAlbumMeta(json, fallbackArtist = cleanArtist) ?: return@withContext null
        trackAlbumMetaCache[cacheKey] = System.currentTimeMillis() to resolved
        if (resolved.album.isNotBlank() && resolved.artUrl.isNotBlank()) {
            rememberAlbumArtUrl(resolved.artist.ifBlank { cleanArtist }, resolved.album, resolved.artUrl)
        }
        resolved
    }

    private fun formatDurationSeconds(secs: Int): String {
        if (secs <= 0) return ""
        val mins = secs / 60
        val rem = secs % 60
        return "$mins:${rem.toString().padStart(2, '0')}"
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

    private fun parseEngineYtmArtists(arr: JSONArray?, apiBaseUrl: String? = localApiBaseUrl): List<YtmArtistSummary> {
        if (arr == null) return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val name = obj.optString("name").trim()
                if (name.isEmpty()) continue
                val browseId = obj.optString("browseId").trim().ifBlank { "itunes:artist:$name" }
                add(
                    YtmArtistSummary(
                        browseId = browseId,
                        name = name,
                        subscribers = obj.optString("subscribers").trim().ifBlank { obj.optString("genre").trim() },
                        artUrl = resolveEngineAssetUrl(obj.optString("artUrl"), apiBaseUrl),
                    ),
                )
            }
        }
    }

    private fun parseEngineYtmSongs(arr: JSONArray?, apiBaseUrl: String? = localApiBaseUrl): List<YtmSongItem> {
        if (arr == null) return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val title = obj.optString("title").trim()
                if (title.isEmpty()) continue
                val vid = obj.optString("videoId").trim()
                val durSecs = obj.optInt("durationSecs", 0).coerceAtLeast(0)
                val durText = obj.optString("durationText").trim().ifBlank { formatDurationSeconds(durSecs) }
                add(
                    YtmSongItem(
                        videoId = vid,
                        title = title,
                        artist = obj.optString("artist").trim(),
                        artistBrowseId = obj.optString("artistBrowseId").trim(),
                        album = obj.optString("album").trim(),
                        albumBrowseId = obj.optString("albumBrowseId").trim(),
                        durationText = durText,
                        durationSecs = durSecs,
                        playsText = obj.optString("playsText").trim(),
                        artUrl = resolveEngineAssetUrl(obj.optString("artUrl"), apiBaseUrl),
                    ),
                )
            }
        }
    }

    private fun parseEngineYtmAlbums(arr: JSONArray?, apiBaseUrl: String? = localApiBaseUrl): List<YtmAlbumSummary> {
        if (arr == null) return emptyList()
        return buildList(arr.length()) {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val title = obj.optString("title").trim()
                if (title.isEmpty()) continue
                val artist = obj.optString("artist").trim()
                val browseId = obj.optString("browseId").trim().ifBlank { "itunes:album:$artist|$title" }
                add(
                    YtmAlbumSummary(
                        browseId = browseId,
                        title = title,
                        artist = artist,
                        year = obj.optString("year").trim(),
                        subtitle = obj.optString("subtitle").trim(),
                        artUrl = resolveEngineAssetUrl(obj.optString("artUrl"), apiBaseUrl),
                    ),
                )
            }
        }
    }

    internal fun parseEngineYtmSearch(
        json: JSONObject,
        query: String,
        apiBaseUrl: String? = localApiBaseUrl,
    ): YtmSearchResult = YtmSearchResult(
        query = json.optString("query").trim().ifBlank { query },
        artists = parseEngineYtmArtists(json.optJSONArray("artists"), apiBaseUrl).take(15),
        songs = parseEngineYtmSongs(json.optJSONArray("songs"), apiBaseUrl).take(20),
        albums = parseEngineYtmAlbums(json.optJSONArray("albums"), apiBaseUrl).take(12),
    )

    internal fun parseEngineYtmArtistPage(
        json: JSONObject,
        fallbackBrowseId: String,
        fallbackName: String = "",
        apiBaseUrl: String? = localApiBaseUrl,
    ): YtmArtistPage? {
        val name = json.optString("name").trim().ifBlank { fallbackName.trim() }
        val browseId = json.optString("browseId").trim().ifBlank { fallbackBrowseId }
        val topSongs = parseEngineYtmSongs(json.optJSONArray("topSongs"), apiBaseUrl)
        val albums = parseEngineYtmAlbums(json.optJSONArray("albums"), apiBaseUrl)
        val singles = parseEngineYtmAlbums(json.optJSONArray("singles"), apiBaseUrl)
        val related = parseEngineYtmArtists(json.optJSONArray("relatedArtists"), apiBaseUrl)
        if (name.isEmpty() && topSongs.isEmpty() && albums.isEmpty()) return null
        return YtmArtistPage(
            browseId = browseId,
            name = name,
            monthlyListeners = json.optString("monthlyListeners").trim(),
            description = json.optString("description").trim(),
            artUrl = resolveEngineAssetUrl(json.optString("artUrl"), apiBaseUrl),
            topSongs = topSongs,
            albums = albums,
            singles = singles,
            relatedArtists = related,
            songsBrowseId = json.optString("songsBrowseId").trim(),
            songsBrowseParams = json.optString("songsBrowseParams").trim(),
            albumsBrowseId = json.optString("albumsBrowseId").trim(),
            albumsBrowseParams = json.optString("albumsBrowseParams").trim(),
            singlesBrowseId = json.optString("singlesBrowseId").trim(),
            singlesBrowseParams = json.optString("singlesBrowseParams").trim(),
            radioPlaylistId = json.optString("radioPlaylistId").trim(),
            radioParams = json.optString("radioParams").trim(),
            radioVideoId = json.optString("radioVideoId").trim(),
        )
    }

    internal fun parseEngineYtmAlbumPage(
        json: JSONObject,
        fallbackBrowseId: String,
        fallbackTitle: String = "",
        fallbackArtist: String = "",
        apiBaseUrl: String? = localApiBaseUrl,
    ): YtmAlbumPage? {
        val title = json.optString("title").trim().ifBlank { fallbackTitle.trim() }
        val tracks = parseEngineYtmSongs(json.optJSONArray("tracks"), apiBaseUrl)
        if (title.isEmpty() && tracks.isEmpty()) return null
        return YtmAlbumPage(
            browseId = json.optString("browseId").trim().ifBlank { fallbackBrowseId },
            title = title,
            artist = json.optString("artist").trim().ifBlank { fallbackArtist.trim() },
            artistBrowseId = json.optString("artistBrowseId").trim(),
            year = json.optString("year").trim(),
            subtitle = json.optString("subtitle").trim(),
            artUrl = resolveEngineAssetUrl(json.optString("artUrl"), apiBaseUrl),
            tracks = tracks,
        )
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
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext YtmSearchResult(query = clean)
        currentCoroutineContext().ensureActive()
        val payload = JSONObject()
            .put("mood", "featured")
            .put("query", clean)
            .put("skipLocalMeta", true)
        val json = localMetaClient.requestJson("POST", "/v1/discover/music", body = payload, readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext YtmSearchResult(query = clean)
        val finalResult = parseEngineYtmSearch(json, clean)
        if (!finalResult.isEmpty) {
            val cachedAt = System.currentTimeMillis()
            ytmSearchCache["ytm:$baseKey"] = cachedAt to finalResult
            if (!skipLocalMeta) {
                ytmSearchCache[baseKey] = cachedAt to finalResult
            }
        }
        finalResult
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
        if (!hasEngineEndpoint()) return@withContext null
        currentCoroutineContext().ensureActive()
        val params = buildList {
            if (resolvedId.isNotEmpty()) add("browseId=${URLEncoder.encode(resolvedId, "UTF-8")}")
            if (resolvedName.isNotEmpty()) add("name=${URLEncoder.encode(resolvedName, "UTF-8")}")
            add("section=page")
        }
        val json = localMetaClient.requestJson(
            method = "GET",
            path = "/v1/discover/music/artist?${params.joinToString("&")}",
            readTimeoutMs = 15_000,
        ).getOrNull() ?: return@withContext null
        val parsed = parseEngineYtmArtistPage(json, cacheKey, fallbackName = resolvedName) ?: return@withContext null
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
        val resolvedId = rawId.takeIf { isYtmAlbumBrowseId(it) }.orEmpty()
        val cacheKey = resolvedId.ifEmpty { rawId.ifBlank { "itunes:album:${artist.trim()}|${albumTitle.trim()}" } }
        val now = System.currentTimeMillis()
        ytmAlbumCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        if (!hasEngineEndpoint()) return@withContext null
        val params = buildList {
            if (resolvedId.isNotEmpty()) add("browseId=${URLEncoder.encode(resolvedId, "UTF-8")}")
            if (artist.isNotBlank()) add("artist=${URLEncoder.encode(artist.trim(), "UTF-8")}")
            if (albumTitle.isNotBlank()) add("title=${URLEncoder.encode(albumTitle.trim(), "UTF-8")}")
        }
        if (params.isEmpty()) return@withContext null
        val json = localMetaClient.requestJson(
            method = "GET",
            path = "/v1/discover/music/album?${params.joinToString("&")}",
            readTimeoutMs = 15_000,
        ).getOrNull() ?: return@withContext null
        val parsed = parseEngineYtmAlbumPage(json, cacheKey, fallbackTitle = albumTitle, fallbackArtist = artist)
            ?: return@withContext null
        ytmAlbumCache[cacheKey] = System.currentTimeMillis() to parsed
        parsed
    }

    suspend fun loadYtmArtistAllSongs(
        songsBrowseId: String,
        songsBrowseParams: String = "",
        artistName: String = "",
        artistBrowseId: String = "",
    ): List<YtmSongItem> = withContext(Dispatchers.IO) {
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext emptyList()
        val bid = songsBrowseId.trim()
        if (bid.isEmpty()) return@withContext emptyList()
        val cacheKey = "$bid|${songsBrowseParams.trim()}"
        val now = System.currentTimeMillis()
        ytmArtistSongsCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        val q = buildList {
            add("browseId=${URLEncoder.encode(bid, "UTF-8")}")
            add("section=songs")
            if (songsBrowseParams.isNotBlank()) add("params=${URLEncoder.encode(songsBrowseParams.trim(), "UTF-8")}")
            if (artistName.isNotBlank()) add("name=${URLEncoder.encode(artistName.trim(), "UTF-8")}")
        }
        val json = localMetaClient.requestJson("GET", "/v1/discover/music/artist?${q.joinToString("&")}", readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext emptyList()
        val parsed = parseEngineYtmSongs(json.optJSONArray("songs")).map { song ->
            song.copy(
                artist = song.artist.ifBlank { artistName.trim() },
                artistBrowseId = song.artistBrowseId.ifBlank { artistBrowseId.trim() },
            )
        }
        if (parsed.isNotEmpty()) ytmArtistSongsCache[cacheKey] = System.currentTimeMillis() to parsed
        parsed
    }

    suspend fun loadYtmArtistAllReleases(
        browseId: String,
        params: String = "",
        artistName: String = "",
    ): List<YtmAlbumSummary> = withContext(Dispatchers.IO) {
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext emptyList()
        val bid = browseId.trim()
        if (bid.isEmpty()) return@withContext emptyList()
        val cacheKey = "$bid|${params.trim()}"
        val now = System.currentTimeMillis()
        ytmArtistReleasesCache[cacheKey]?.let { (ts, cached) ->
            if (now - ts < YTM_CACHE_TTL_MS) return@withContext cached
        }
        val q = buildList {
            add("browseId=${URLEncoder.encode(bid, "UTF-8")}")
            add("section=releases")
            if (params.isNotBlank()) add("params=${URLEncoder.encode(params.trim(), "UTF-8")}")
            if (artistName.isNotBlank()) add("name=${URLEncoder.encode(artistName.trim(), "UTF-8")}")
        }
        val json = localMetaClient.requestJson("GET", "/v1/discover/music/artist?${q.joinToString("&")}", readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext emptyList()
        val parsed = parseEngineYtmAlbums(json.optJSONArray("releases"))
        if (parsed.isNotEmpty()) ytmArtistReleasesCache[cacheKey] = System.currentTimeMillis() to parsed
        parsed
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
            val best = pickYouTubeAudio(youTubeAudioCandidates(streamingData)) ?: return AudioStreamResolveOutcome()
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
                    youTubeFormat = best.formatId,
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

    internal fun catalogBrowseItemsToCinema(items: List<CatalogBrowseItem>, kind: String): List<CinemaDiscoverItem> {
        val out = ArrayList<CinemaDiscoverItem>(minOf(items.size, 24))
        val seen = HashSet<String>()
        for (item in items) {
            val tt = extractImdbId(item.imdbId.ifBlank { item.id }) ?: continue
            if (!seen.add(tt)) continue
            val title = item.title.trim()
            if (title.isEmpty()) continue
            val posterUrl = item.poster.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbPosterUrl(tt).orEmpty()
            val backdropUrl = item.backdrop.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbBackdropUrl(tt).orEmpty()
            out.add(
                CinemaDiscoverItem(
                    imdbId = tt,
                    kind = kind,
                    title = title,
                    year = item.year?.takeIf { it > 0 }?.toString().orEmpty(),
                    rating = item.rating.trim(),
                    runtime = formatCinemaRuntime(item.runtime),
                    genres = item.genres,
                    description = item.description.trim(),
                    posterUrl = posterUrl,
                    backdropUrl = backdropUrl,
                    cast = emptyList(),
                ),
            )
            if (out.size >= 24) break
        }
        return out
    }

    internal fun catalogTitleDetailToCinemaMeta(
        detail: CatalogTitleDetail,
        fallbackImdb: String,
        fallbackKind: String,
    ): CinemaTitleMeta {
        val tt = extractImdbId(detail.imdbId.ifBlank { detail.id }) ?: fallbackImdb
        val posterUrl = detail.poster.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbPosterUrl(tt).orEmpty()
        val backdropUrl = detail.backdrop.takeIf { ExternalImageCache.isAllowedUrl(it) } ?: imdbBackdropUrl(tt).orEmpty()
        val episodes = LinkedHashMap<Pair<Int, Int>, CinemaEpisodeMeta>()
        for (ep in detail.episodes) {
            if (ep.season <= 0 || ep.episode <= 0) continue
            val thumbUrl = ep.thumbnail.takeIf { ExternalImageCache.isAllowedUrl(it) }
                ?: if (failClosedMeta) "" else "https://episodes.metahub.space/$tt/${ep.season}/${ep.episode}/w780.jpg"
            episodes[ep.season to ep.episode] = CinemaEpisodeMeta(
                season = ep.season,
                episode = ep.episode,
                name = ep.title.trim(),
                overview = ep.overview.trim(),
                thumbnailUrl = thumbUrl,
            )
        }
        return CinemaTitleMeta(
            imdbId = tt,
            kind = detail.type.ifBlank { fallbackKind },
            title = detail.title.trim(),
            year = detail.year?.takeIf { it > 0 }?.toString().orEmpty(),
            rating = detail.rating.trim(),
            runtime = formatCinemaRuntime(detail.runtime),
            genres = detail.genres,
            description = detail.description.trim(),
            cast = detail.cast,
            posterUrl = posterUrl,
            backdropUrl = backdropUrl,
            episodes = episodes,
        )
    }

    internal fun pickBestCatalogSearchImdb(items: List<CatalogBrowseItem>, targetTitle: String): String? {
        val targetFold = targetTitle.trim().lowercase(Locale.ROOT)
        var fallback: String? = null
        for (item in items) {
            val tt = extractImdbId(item.imdbId.ifBlank { item.id }) ?: continue
            if (fallback == null) fallback = tt
            if (item.title.trim().lowercase(Locale.ROOT) == targetFold) return tt
        }
        return fallback
    }

    private val YT_URL_VID_RE = Regex("(?:[?&]v=|youtu\\.be/|/shorts/)([A-Za-z0-9_-]{11})")

    internal fun discoverBrowseItemsToVideoPicks(
        items: List<DiscoverItem>,
        apiBaseUrl: String? = localApiBaseUrl,
    ): List<ExternalVideoPick> {
        val out = ArrayList<ExternalVideoPick>(minOf(items.size, 14))
        val seen = HashSet<String>()
        for (item in items) {
            if (item.isLive) continue
            val durSec = item.durationSec?.toInt() ?: 0
            if (durSec <= 0) continue
            val videoId = item.itemId.trim().takeIf { it.length == 11 }
                ?: YT_URL_VID_RE.find(item.url)?.groupValues?.getOrNull(1)
                ?: continue
            if (!seen.add(videoId)) continue
            val title = item.title.trim()
            if (title.isEmpty()) continue
            val resolvedThumb = item.thumbnail.trim().let { raw ->
                when {
                    raw.isEmpty() -> ""
                    raw.startsWith("/") -> apiBaseUrl?.trimEnd('/')?.let { "$it$raw" }.orEmpty()
                    else -> normalizeThumb(raw)
                }
            }.ifBlank { "https://i.ytimg.com/vi/$videoId/hqdefault.jpg" }
            out.add(
                ExternalVideoPick(
                    videoId = videoId,
                    title = title,
                    channelName = item.creatorName.trim(),
                    channelUrl = item.creatorUrl.trim(),
                    durationText = formatDurationSeconds(durSec),
                    publishedText = item.publishedText.trim(),
                    thumbUrl = resolvedThumb,
                    watchUrl = item.url.trim().ifBlank { "https://www.youtube.com/watch?v=$videoId" },
                ),
            )
            if (out.size >= 14) break
        }
        return out
    }

    @Volatile
    var onAlbumArtRemembered: ((artist: String, album: String, url: String) -> Unit)? = null

    fun albumArtSyncKey(artist: String, album: String): String? {
        val b = fold(album)
        if (b.isEmpty()) return null
        val a = fold(artist)
        return "art:$a::$b"
    }

    /**
     * Remembers [artUrl] as the art of [album]. Returns false when the URL is empty or not allowed, when there is no
     * art cache folder, or when a write to that folder fails.
     */
    fun rememberAlbumArtUrl(artist: String, album: String, artUrl: String, notifySync: Boolean = true): Boolean {
        val cleanUrl = artUrl.trim()
        if (cleanUrl.isEmpty() || !ExternalImageCache.isAllowedUrl(cleanUrl)) return false
        val keys = LinkedHashSet<String>(2)
        albumArtCacheKey(artist, album)?.let { keys.add(it) }
        val primary = extractPrimaryArtist(artist)
        if (primary.isNotBlank() && !primary.equals(artist.trim(), ignoreCase = true)) {
            albumArtCacheKey(primary, album)?.let { keys.add(it) }
        }
        val diskDir = ExternalImageCache.diskDirectory()
        var onDisk = diskDir != null
        for (key in keys) {
            albumArtUrlCache[key] = cleanUrl
            albumArtNegativeCache.remove(key)
            if (diskDir != null) {
                val written = runCatching {
                    diskDir.mkdirs()
                    // Each write gets its own temp file: the account merge writes here from an IO thread
                    // while players write from the main thread.
                    ExternalImageCache.writeDiskAtomic(
                        File(diskDir, "alb_${ExternalImageCache.sha256Hex(key)}.url"),
                        cleanUrl.toByteArray(Charsets.UTF_8),
                    )
                }.getOrDefault(false)
                if (!written) onDisk = false
            }
        }
        if (notifySync && cleanUrl.startsWith("https://", ignoreCase = true)) {
            onAlbumArtRemembered?.invoke(artist, album, cleanUrl)
        }
        return onDisk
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
            if (failClosedMeta || !hasEngineEndpoint()) return@withContext null

            val payload = JSONObject()
                .put("artist", cleanArtist)
                .put("album", cleanAlbum)
            val json = localMetaClient.requestJson(
                method = "POST",
                path = "/v1/discover/album-art",
                body = payload,
                readTimeoutMs = 12_000,
            ).getOrNull()
            val resolved = json?.let { resp ->
                val th = resp.optStr("thumbHash")
                val candidates = buildList {
                    val primary = resp.optStr("artUrl")
                    if (primary.isNotEmpty()) add(primary)
                    val arr = resp.optJSONArray("coverUrls")
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val u = if (arr.isNull(i)) "" else arr.optString(i, "").trim()
                            if (u.isNotEmpty()) add(u)
                        }
                    }
                }
                val picked = candidates
                    .map { resolveEngineAssetUrl(it) }
                    .firstOrNull { it.isNotEmpty() && ExternalImageCache.isAllowedUrl(it) }
                    .orEmpty()
                if (th.isNotEmpty()) {
                    ThumbHash.rememberThumbHash("alb:$key", th)
                    if (picked.isNotEmpty()) ThumbHash.rememberThumbHash(picked, th)
                }
                picked
            }.orEmpty()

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

    internal fun albumArtThumbKey(artist: String, album: String): String? =
        albumArtCacheKey(artist, album)?.let { "alb:$it" }

    private fun albumArtCacheKey(artist: String, album: String): String? {
        val a = fold(artist)
        val b = fold(album)
        if (b.isEmpty()) return null
        return "$a|$b"
    }

    internal fun pickSpellingCorrection(rawQuery: String, suggestions: List<String>): String? {
        val trimmed = rawQuery.trim()
        val qNorm = SearchRanking.normalize(trimmed)
        if (qNorm.length < 4) return null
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
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext null
        val trimmed = rawQuery.trim()
        if (trimmed.length < 4 || trimmed.length > 80 || trimmed.startsWith("@") || isSearchLink(trimmed)) {
            return@withContext null
        }
        val json = localMetaClient.requestJson(
            method = "GET",
            path = "/v1/discover/spelling?q=${URLEncoder.encode(trimmed, "UTF-8")}",
            readTimeoutMs = 5_000,
        ).getOrNull() ?: return@withContext null
        val suggestionsArr = json.optJSONArray("suggestions")
        val suggestions = buildList {
            if (suggestionsArr != null) {
                for (i in 0 until suggestionsArr.length()) {
                    val s = suggestionsArr.optString(i).trim()
                    if (s.isNotEmpty()) add(s)
                }
            }
        }
        if (suggestions.isNotEmpty()) {
            pickSpellingCorrection(trimmed, suggestions)
        } else {
            val corrected = json.optStr("corrected")
            corrected.takeIf { it.isNotEmpty() && SearchRanking.isSpellingCorrection(trimmed, it) }
        }
    }

    internal fun parseEngineCreatorSuggestions(
        json: JSONObject,
        apiBaseUrl: String? = localApiBaseUrl,
    ): List<CreatorSuggestion> {
        val arr = json.optJSONArray("results") ?: return emptyList()
        val out = ArrayList<CreatorSuggestion>(minOf(arr.length(), 8))
        val seen = HashSet<String>()
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val name = obj.optStr("name")
            val url = obj.optStr("url")
            if (name.isEmpty() || url.isEmpty()) continue
            val handle = obj.optStr("handle")
            val id = obj.optStr("id").ifBlank { "youtube:${url.lowercase(Locale.ROOT)}" }
            val dedupKey = handle.removePrefix("@").lowercase(Locale.ROOT).ifBlank { id.lowercase(Locale.ROOT) }
            if (!seen.add(dedupKey)) continue
            out.add(
                CreatorSuggestion(
                    id = id,
                    name = name,
                    handle = handle,
                    subscribers = obj.optStr("subscribers").ifBlank { obj.optStr("subtitle") },
                    avatarUrl = resolveEngineAssetUrl(obj.optStr("avatarUrl"), apiBaseUrl),
                    url = url,
                    source = obj.optStr("source").ifBlank { "youtube" },
                    verified = obj.optBoolean("verified", false),
                ),
            )
            if (out.size >= 8) break
        }
        return out
    }

    suspend fun searchCreatorsTypeahead(query: String): List<CreatorSuggestion> = withContext(Dispatchers.IO) {
        if (failClosedMeta || !hasEngineEndpoint()) return@withContext emptyList()
        val trimmed = query.trim()
        if (trimmed.length < 2) return@withContext emptyList()
        if (trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true) ||
            trimmed.startsWith("peartube://", ignoreCase = true)
        ) {
            return@withContext emptyList()
        }
        val json = localMetaClient.requestJson(
            method = "GET",
            path = "/v1/discover/creators/search?q=${URLEncoder.encode(trimmed, "UTF-8")}&limit=8",
            readTimeoutMs = 10_000,
        ).getOrNull() ?: return@withContext emptyList()
        parseEngineCreatorSuggestions(json)
    }

    internal fun parseEngineMusicDiscover(
        json: JSONObject,
        mood: String,
        query: String,
        apiBaseUrl: String? = localApiBaseUrl,
    ): MusicDiscoverData {
        val artists = buildList {
            val arr = json.optJSONArray("artists")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val name = obj.optString("name").trim()
                    if (name.isEmpty()) continue
                    add(
                        SuggestedArtist(
                            name = name,
                            genre = obj.optString("genre").trim().ifBlank { obj.optString("subscribers").trim() }.ifBlank { "Music" },
                            artUrl = resolveEngineAssetUrl(obj.optString("artUrl"), apiBaseUrl),
                        ),
                    )
                }
            }
        }
        val songs = buildList {
            val arr = json.optJSONArray("songs")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val title = obj.optString("title").trim()
                    val artist = obj.optString("artist").trim()
                    if (title.isEmpty()) continue
                    val vid = obj.optString("videoId").trim()
                    add(
                        SuggestedSong(
                            id = obj.optString("id").trim().ifBlank { vid.ifBlank { "$artist|$title" } },
                            title = title,
                            artist = artist,
                            album = obj.optString("album").trim(),
                            durationSecs = obj.optInt("durationSecs", 0).coerceAtLeast(0),
                            artUrl = resolveEngineAssetUrl(obj.optString("artUrl"), apiBaseUrl),
                            previewUrl = obj.optString("previewUrl").trim(),
                        ),
                    )
                }
            }
        }
        val albums = buildList {
            val arr = json.optJSONArray("albums")
            if (arr != null) {
                for (i in 0 until arr.length()) {
                    val obj = arr.optJSONObject(i) ?: continue
                    val title = obj.optString("title").trim()
                    if (title.isEmpty()) continue
                    add(
                        SuggestedAlbum(
                            title = title,
                            artist = obj.optString("artist").trim(),
                            year = obj.optString("year").trim(),
                            artUrl = resolveEngineAssetUrl(obj.optString("artUrl"), apiBaseUrl),
                        ),
                    )
                }
            }
        }
        return MusicDiscoverData(
            mood = json.optString("mood").trim().ifBlank { mood },
            query = json.optString("query").trim().ifBlank { query },
            artists = artists.take(12),
            songs = songs.take(16),
            albums = albums.take(12),
        )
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
        if (failClosedMeta || !hasEngineEndpoint()) {
            return@withContext MusicDiscoverData(mood = normalizedMood, query = cleanQuery)
        }

        val payload = JSONObject()
            .put("mood", normalizedMood)
            .put("query", cleanQuery)
            .apply {
                if (seedArtists.isNotEmpty()) put("seedArtists", JSONArray(seedArtists.take(5)))
            }
        val json = localMetaClient.requestJson("POST", "/v1/discover/music", body = payload, readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext MusicDiscoverData(mood = normalizedMood, query = cleanQuery)
        parseEngineMusicDiscover(json, normalizedMood, cleanQuery)
    }

    private fun writeDiskCacheText(file: File?, text: String, atomic: Boolean = false) {
        if (file == null || text.isBlank()) return
        runQuietly("writeDiskCacheText") {
            file.parentFile?.mkdirs()
            if (atomic) {
                val tmp = File(file.parentFile, "${file.name}.tmp")
                tmp.writeText(text, Charsets.UTF_8)
                if (!tmp.renameTo(file)) tmp.delete()
            } else {
                file.writeText(text, Charsets.UTF_8)
            }
        }
    }

    private fun logDiscoverWarn(msg: String) {
        runCatching { android.util.Log.w("PearTubeDiscover", msg) }.getOrNull()
    }

    private fun checkHttpAllowed(url: String): Boolean {
        if (!ExternalImageCache.isLoopbackUrl(url)) {
            if (failClosedMeta) return false
            clearnetRequestHook?.invoke(url)
        }
        return true
    }

    private fun readLimitedUtf8(stream: java.io.InputStream, isCancelled: () -> Boolean): String? =
        stream.bufferedReader(Charsets.UTF_8).use { reader ->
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

    internal suspend fun httpPostText(
        url: String,
        body: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String? {
        if (!checkHttpAllowed(url)) return null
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
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                val code = conn.responseCode
                if (code !in 200..299) {
                    logDiscoverWarn("POST $url -> HTTP $code")
                    return@executeCancellableHttp null
                }
                readLimitedUtf8(conn.inputStream, isCancelled)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (!isCancelled()) logDiscoverWarn("POST $url failed: ${e.javaClass.simpleName}: ${e.message}")
                null
            } finally {
                activeConn.compareAndSet(conn, null)
                runQuietly("POST disconnect") { conn?.disconnect() }
            }
        }
    }

    internal suspend fun httpGetText(
        url: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = CONNECT_TIMEOUT_MS,
        readTimeoutMs: Int = READ_TIMEOUT_MS,
    ): String? {
        if (!checkHttpAllowed(url)) return null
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
                    return@executeCancellableHttp readLimitedUtf8(conn.inputStream, isCancelled)
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    if (!isCancelled()) logDiscoverWarn("GET $currentUrl failed: ${e.javaClass.simpleName}: ${e.message}")
                    return@executeCancellableHttp null
                } finally {
                    activeConn.compareAndSet(conn, null)
                    runQuietly("GET disconnect") { conn?.disconnect() }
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
            activeConn.getAndSet(null)?.let { conn -> runQuietly("cancel disconnect") { conn.disconnect() } }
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

    private fun normalizeThumb(raw: String): String {
        val trimmed = raw.trim()
        return when {
            trimmed.startsWith("//") -> "https:$trimmed"
            trimmed.startsWith("http://", ignoreCase = true) -> "https://${trimmed.substring(7)}"
            else -> trimmed
        }
    }
}
