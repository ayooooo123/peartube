package com.peartube.app

import com.peartube.shared.AudioStreamResolver
import com.peartube.shared.DiscoveryMetaCache
import com.peartube.shared.TtlCache
import com.peartube.shared.encodeQueryParams
import com.peartube.shared.normalizeThumbUrl
import com.peartube.shared.optStr
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale

typealias ExternalImageCache = com.peartube.shared.ExternalImageCache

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

private val IMDB_TT_RE = Regex("^(tt[0-9]+)(?::[a-zA-Z0-9_-]+)*$", RegexOption.IGNORE_CASE)
private val IMDB_ENTRY_RE = Regex("^imdb:(tt[0-9]+)(?::[a-zA-Z0-9_-]+)*$", RegexOption.IGNORE_CASE)

fun extractImdbId(raw: String?): String? {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    val match = IMDB_TT_RE.matchEntire(trimmed) ?: IMDB_ENTRY_RE.matchEntire(trimmed)
    return match?.groupValues?.getOrNull(1)?.lowercase(Locale.ROOT)
}

private fun resolveImdbSlotUrl(
    imdb: String?,
    kind: String,
    size: String = "medium",
    cachedLookup: ((String) -> String?)? = null,
): String? {
    val tt = extractImdbId(imdb) ?: return null
    cachedLookup?.invoke(tt)?.let { return it }
    if (DiscoveryMetaCache.isFailClosed()) return DiscoveryMetaCache.localLegacyArtUrl(tt, kind)
    return ExternalImageCache.metahubArtUrl(tt, kind, size)
}

fun imdbPosterUrl(imdb: String?): String? =
    resolveImdbSlotUrl(imdb, kind = "poster", cachedLookup = DiscoveryMetaCache::cachedImdbPosterUrl)

fun imdbBackdropUrl(imdb: String?): String? =
    resolveImdbSlotUrl(imdb, kind = "backdrop", cachedLookup = DiscoveryMetaCache::cachedImdbBackdropUrl)

fun imdbHeroBackdropUrl(imdb: String?): String? =
    resolveImdbSlotUrl(imdb, kind = "backdrop", size = "large", cachedLookup = DiscoveryMetaCache::cachedImdbBackdropUrl)

fun imdbLogoUrl(imdb: String?): String? =
    resolveImdbSlotUrl(imdb, kind = "logo")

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
 * Discovery facade routing music, creator, video, radio, and catalog queries through the local engine
 * (`/v1/discover`, `/v1/catalog`, `/v1/meta`), delegating P2P metadata/art caching to
 * [DiscoveryMetaCache] and audio stream resolution to [AudioStreamResolver].
 */
object ExternalDiscoveryApi {
    internal const val RESOLVE_AUDIO_TIMEOUT_MS = AudioStreamResolver.RESOLVE_AUDIO_TIMEOUT_MS
    internal const val MAX_HTTP_THREADS = AudioStreamResolver.MAX_HTTP_THREADS
    const val USER_AGENT =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    private const val DISCOVER_CACHE_TTL_MS = 15 * 60_000L
    private val ARTWORK_SIZE_RE = Regex("/\\d+x\\d+bb(\\.[a-zA-Z0-9]+)$")
    private val YT_URL_VID_RE = Regex("(?:[?&]v=|youtu\\.be/|/shorts/)([A-Za-z0-9_-]{11})")
    private val COMPILATION_MARKERS = listOf(
        "greatest hits", "best of", "anthology", "compilation", "soundtrack", "motion picture",
        "original score", "essential", "now that s what i call", "x games", "hits of", "various artists",
    )

    private val externalVideosCache = TtlCache<List<ExternalVideoPick>>(DISCOVER_CACHE_TTL_MS)
    private val radioNextCache = TtlCache<List<RadioTrackSuggestion>>(DISCOVER_CACHE_TTL_MS)
    private val trackAlbumMetaCache = TtlCache<ResolvedTrackAlbumMeta>(DISCOVER_CACHE_TTL_MS)
    private val ytmSearchCache = TtlCache<YtmSearchResult>(DISCOVER_CACHE_TTL_MS)
    private val ytmArtistCache = TtlCache<YtmArtistPage>(DISCOVER_CACHE_TTL_MS)
    private val ytmArtistSongsCache = TtlCache<List<YtmSongItem>>(DISCOVER_CACHE_TTL_MS)
    private val ytmArtistReleasesCache = TtlCache<List<YtmAlbumSummary>>(DISCOVER_CACHE_TTL_MS)
    private val ytmAlbumCache = TtlCache<YtmAlbumPage>(DISCOVER_CACHE_TTL_MS)
    @Volatile private var cachedFeaturedCreators: List<CreatorSuggestion>? = null

    internal var clearnetRequestHook: ((String) -> Unit)?
        get() = DiscoveryMetaCache.clearnetRequestHook
        set(value) { DiscoveryMetaCache.clearnetRequestHook = value }

    var onAlbumArtRemembered: ((artist: String, album: String, url: String) -> Unit)?
        get() = DiscoveryMetaCache.onAlbumArtRemembered
        set(value) { DiscoveryMetaCache.onAlbumArtRemembered = value }

    val localMetaEpoch: StateFlow<Int>
        get() = DiscoveryMetaCache.localMetaEpoch

    fun configureLocalMeta(apiBaseUrl: String?, failClosed: Boolean) {
        if (DiscoveryMetaCache.configureLocalMeta(apiBaseUrl, failClosed)) {
            ytmSearchCache.clear()
            ytmArtistCache.clear()
            ytmArtistSongsCache.clear()
            ytmArtistReleasesCache.clear()
            ytmAlbumCache.clear()
            trackAlbumMetaCache.clear()
        }
    }

    // ---- Metadata, Cinema & Album Art Cache delegates ----

    internal fun clearImdbArtUrlCachesForTesting() = DiscoveryMetaCache.clearImdbArtUrlCachesForTesting()
    fun isFailClosed(): Boolean = DiscoveryMetaCache.isFailClosed()
    fun cachedImdbPosterUrl(tt: String): String? = DiscoveryMetaCache.cachedImdbPosterUrl(tt)
    fun cachedImdbBackdropUrl(tt: String): String? = DiscoveryMetaCache.cachedImdbBackdropUrl(tt)
    internal fun parseMetahubArtUrl(url: String): Pair<String, Boolean>? = DiscoveryMetaCache.parseMetahubArtUrl(url)
    internal fun buildMetaDetailCachePayload(meta: CinemaTitleMeta): JSONObject? =
        DiscoveryMetaCache.buildMetaDetailCachePayload(meta)
    suspend fun resolveImdbPosterUrl(imdb: String?): String? = DiscoveryMetaCache.resolveImdbPosterUrl(imdb)
    suspend fun resolveImdbArtUrls(imdb: String?): Pair<String?, String?> = DiscoveryMetaCache.resolveImdbArtUrls(imdb)
    fun cachedTitleImdb(title: String, isSeries: Boolean): String? = DiscoveryMetaCache.cachedTitleImdb(title, isSeries)
    fun cachedTitleMeta(imdb: String?, isSeries: Boolean): CinemaTitleMeta? =
        DiscoveryMetaCache.cachedTitleMeta(imdb, isSeries)
    suspend fun resolveTitleImdb(title: String, isSeries: Boolean): String? =
        DiscoveryMetaCache.resolveTitleImdb(title, isSeries)
    suspend fun loadTitleMeta(imdb: String?, isSeries: Boolean): CinemaTitleMeta? =
        DiscoveryMetaCache.loadTitleMeta(imdb, isSeries)
    suspend fun discoverCinema(genre: String = "Popular"): CinemaDiscoverData = DiscoveryMetaCache.discoverCinema(genre)
    internal fun catalogBrowseItemsToCinema(items: List<CatalogBrowseItem>, kind: String): List<CinemaDiscoverItem> =
        DiscoveryMetaCache.catalogBrowseItemsToCinema(items, kind)
    internal fun catalogTitleDetailToCinemaMeta(
        detail: CatalogTitleDetail,
        fallbackImdb: String,
        fallbackKind: String,
    ): CinemaTitleMeta = DiscoveryMetaCache.catalogTitleDetailToCinemaMeta(detail, fallbackImdb, fallbackKind)
    internal fun pickBestCatalogSearchImdb(items: List<CatalogBrowseItem>, targetTitle: String): String? =
        DiscoveryMetaCache.pickBestCatalogSearchImdb(items, targetTitle)
    fun albumArtSyncKey(artist: String, album: String): String? = DiscoveryMetaCache.albumArtSyncKey(artist, album)
    fun rememberAlbumArtUrl(artist: String, album: String, artUrl: String, notifySync: Boolean = true): Boolean =
        DiscoveryMetaCache.rememberAlbumArtUrl(artist, album, artUrl, notifySync)
    internal fun clearAlbumArtMemoryCacheForTesting() = DiscoveryMetaCache.clearAlbumArtMemoryCacheForTesting()
    fun cachedAlbumArtUrl(artist: String, album: String): String? = DiscoveryMetaCache.cachedAlbumArtUrl(artist, album)
    suspend fun resolveAlbumArtUrl(artist: String, album: String): String? =
        DiscoveryMetaCache.resolveAlbumArtUrl(artist, album)
    internal fun stripAlbumEditionTags(raw: String): String = DiscoveryMetaCache.stripAlbumEditionTags(raw)
    internal fun albumArtThumbKey(artist: String, album: String): String? =
        DiscoveryMetaCache.albumArtThumbKey(artist, album)
    internal fun extractPrimaryArtist(rawArtist: String): String = DiscoveryMetaCache.extractPrimaryArtist(rawArtist)

    // ---- Audio Stream Resolution & HTTP delegates ----

    internal suspend fun refreshYouTubeAudioUrl(refusedUrl: String): String? =
        AudioStreamResolver.refreshYouTubeAudioUrl(refusedUrl)
    internal fun extractAudioStreamFromDiscoverWatch(
        watch: DiscoverWatchResult,
        videoId: String,
        source: String = AudioStreamSource.HOME_RELAY.id,
    ): ResolvedAudioStream? = AudioStreamResolver.extractAudioStreamFromDiscoverWatch(watch, videoId, source)
    suspend fun resolveYouTubeAudioStream(
        videoId: String,
        totalTimeoutMs: Long = RESOLVE_AUDIO_TIMEOUT_MS,
    ): ResolvedAudioStream? = AudioStreamResolver.resolveYouTubeAudioStreamOutcome(videoId, totalTimeoutMs).stream
    suspend fun resolveYouTubeAudioStreamOutcome(
        videoId: String,
        totalTimeoutMs: Long = RESOLVE_AUDIO_TIMEOUT_MS,
        excludeSources: Set<AudioStreamSource> = emptySet(),
    ): AudioStreamResolveOutcome =
        AudioStreamResolver.resolveYouTubeAudioStreamOutcome(videoId, totalTimeoutMs, excludeSources)
    suspend fun warmYouTubeVisitorData(): String = AudioStreamResolver.warmYouTubeVisitorData()
    internal fun clearVisitorDataCacheForTesting() = AudioStreamResolver.clearVisitorDataCacheForTesting()
    internal fun extractSwVisitorData(body: String): String = AudioStreamResolver.extractSwVisitorData(body)
    internal fun extractVisitorData(html: String): String = AudioStreamResolver.extractVisitorData(html)
    internal fun parseDiscoverAudioOutcome(json: JSONObject, fallbackVideoId: String = ""): AudioStreamResolveOutcome =
        AudioStreamResolver.parseDiscoverAudioOutcome(json, fallbackVideoId)
    internal suspend fun raceFirstAudioStream(tasks: List<suspend () -> ResolvedAudioStream?>): ResolvedAudioStream? =
        AudioStreamResolver.raceFirstAudioStream(tasks)
    suspend fun resolveBestAudioStreamOutcome(
        videoId: String = "",
        artist: String = "",
        title: String = "",
        expectedDurationSec: Int = 0,
        excludeSources: Set<AudioStreamSource> = emptySet(),
    ): AudioStreamResolveOutcome = AudioStreamResolver.resolveBestAudioStreamOutcome(
        videoId, artist, title, expectedDurationSec, excludeSources,
    )
    internal fun parseBandcampTralbumStream(
        pageHtml: String,
        targetArtist: String,
        targetTitle: String,
        expectedDurationSec: Int = 0,
        pageUrl: String = "",
        fallbackVideoId: String = "",
    ): ResolvedAudioStream? = AudioStreamResolver.parseBandcampTralbumStream(
        pageHtml, targetArtist, targetTitle, expectedDurationSec, pageUrl, fallbackVideoId,
    )
    internal fun parseYouTubeAudioStream(
        body: String,
        videoId: String,
        userAgent: String = YT_VISIONOS_USER_AGENT,
    ): ResolvedAudioStream? = AudioStreamResolver.parseYouTubeAudioStreamOutcome(body, videoId, userAgent).stream
    internal fun parseYouTubeAudioStreamOutcome(
        body: String,
        videoId: String,
        userAgent: String = YT_VISIONOS_USER_AGENT,
    ): AudioStreamResolveOutcome = AudioStreamResolver.parseYouTubeAudioStreamOutcome(body, videoId, userAgent)
    internal suspend fun httpPostText(
        url: String,
        body: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = 5_000,
        readTimeoutMs: Int = 7_000,
    ): String? = AudioStreamResolver.httpPostText(url, body, headers, connectTimeoutMs, readTimeoutMs)
    internal suspend fun httpGetText(
        url: String,
        headers: Map<String, String>,
        connectTimeoutMs: Int = 5_000,
        readTimeoutMs: Int = 7_000,
    ): String? = AudioStreamResolver.httpGetText(url, headers, connectTimeoutMs, readTimeoutMs)

    // ---- Engine Discovery: Videos, Creators, Spelling, Radio, YTM & Music ----

    private inline fun <T> JSONArray?.mapObjects(limit: Int = Int.MAX_VALUE, transform: (JSONObject) -> T?): List<T> {
        if (this == null) return emptyList()
        val out = ArrayList<T>(minOf(length(), limit))
        for (i in 0 until length()) {
            val obj = optJSONObject(i) ?: continue
            transform(obj)?.let(out::add)
            if (out.size >= limit) break
        }
        return out
    }

    suspend fun fetchFeaturedCreators(): List<CreatorSuggestion> = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta) return@withContext emptyList()
        cachedFeaturedCreators?.let { return@withContext it }
        if (!DiscoveryMetaCache.hasEngineEndpoint()) return@withContext FEATURED_CREATORS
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
        if (resolved.any { it.avatarUrl.isNotBlank() }) cachedFeaturedCreators = resolved
        resolved
    }

    suspend fun discoverYouTubeVideos(topic: String = "Featured"): List<ExternalVideoPick> = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta) return@withContext emptyList()
        val normTopic = topic.trim().ifBlank { "Featured" }
        val cacheKey = normTopic.lowercase(Locale.ROOT)
        externalVideosCache.get(cacheKey)?.takeIf { it.isNotEmpty() }?.let { return@withContext it }
        if (!DiscoveryMetaCache.hasEngineEndpoint()) return@withContext emptyList()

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

        val items = DiscoveryMetaCache.localMetaClient.browseDiscover(
            query = searchQuery,
            sources = listOf("youtube"),
            limit = 20,
        ).getOrNull()?.items.orEmpty()
        val parsed = discoverBrowseItemsToVideoPicks(items, DiscoveryMetaCache.localApiBaseUrl)
        if (parsed.isNotEmpty()) externalVideosCache.put(cacheKey, parsed)
        parsed
    }

    internal fun discoverBrowseItemsToVideoPicks(
        items: List<DiscoverItem>,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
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
            val resolvedThumb = DiscoveryMetaCache.resolveEngineAssetUrl(item.thumbnail, apiBaseUrl)
                .ifBlank { "https://i.ytimg.com/vi/$videoId/hqdefault.jpg" }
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

    internal fun parseEngineRadioTracks(
        json: JSONObject,
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 20,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
    ): List<RadioTrackSuggestion> {
        val seen = HashSet<String>(excludeVideoIds)
        return json.optJSONArray("tracks").mapObjects(limit = limit) { obj ->
            val vid = obj.optStr("videoId")
            val title = obj.optStr("title")
            if (vid.length != 11 || title.isEmpty() || !seen.add(vid)) return@mapObjects null
            RadioTrackSuggestion(
                videoId = vid,
                title = title,
                artist = obj.optStr("artist"),
                album = obj.optStr("album"),
                durationSecs = obj.optInt("durationSecs", 0).coerceAtLeast(0),
                artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(obj.optStr("artUrl"), apiBaseUrl)
                    .ifBlank { "https://i.ytimg.com/vi/$vid/hqdefault.jpg" },
            )
        }
    }

    private suspend fun fetchRadioTracksCached(
        cacheKey: String,
        payload: JSONObject,
        parseExclude: Set<String>,
        parseLimit: Int,
        callerExclude: Set<String>,
        limit: Int,
    ): List<RadioTrackSuggestion> {
        val rawList = radioNextCache.get(cacheKey) ?: run {
            val json = DiscoveryMetaCache.localMetaClient
                .requestJson("POST", "/v1/discover/music/radio", body = payload, readTimeoutMs = 15_000)
                .getOrNull() ?: return emptyList()
            val parsed = parseEngineRadioTracks(json, excludeVideoIds = parseExclude, limit = parseLimit)
            if (parsed.isNotEmpty()) radioNextCache.put(cacheKey, parsed)
            parsed
        }
        return rawList.filter { it.videoId !in callerExclude }.take(limit)
    }

    suspend fun fetchRadioNext(
        seedVideoId: String?,
        artist: String,
        title: String,
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 14,
    ): List<RadioTrackSuggestion> = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) return@withContext emptyList()
        val seedId = seedVideoId?.trim()?.takeIf { it.length == 11 }.orEmpty()
        val cleanArtist = artist.trim()
        val cleanTitle = title.trim()
        if (seedId.isEmpty() && cleanArtist.isEmpty() && cleanTitle.isEmpty()) return@withContext emptyList()
        val payload = JSONObject().put("limit", maxOf(limit, 35)).apply {
            if (seedId.isNotEmpty()) put("seedVideoId", seedId)
            if (cleanArtist.isNotEmpty()) put("artist", cleanArtist)
            if (cleanTitle.isNotEmpty()) put("title", cleanTitle)
            if (excludeVideoIds.isNotEmpty()) put("excludeVideoIds", JSONArray(excludeVideoIds.toList()))
        }
        val excluded = if (seedId.isNotEmpty()) excludeVideoIds + seedId else excludeVideoIds
        fetchRadioTracksCached(
            cacheKey = seedId.ifEmpty { "q:${fold(cleanArtist)}|${fold(cleanTitle)}" },
            payload = payload,
            parseExclude = if (seedId.isNotEmpty()) setOf(seedId) else emptySet(),
            parseLimit = 40,
            callerExclude = excluded,
            limit = limit,
        )
    }

    suspend fun fetchPlaylistRadio(
        playlistId: String,
        params: String = "",
        seedVideoId: String = "",
        excludeVideoIds: Set<String> = emptySet(),
        limit: Int = 35,
    ): List<RadioTrackSuggestion> = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) return@withContext emptyList()
        val pid = playlistId.trim()
        if (pid.isEmpty()) return@withContext emptyList()
        val payload = JSONObject().put("playlistId", pid).put("limit", maxOf(limit, 50)).apply {
            if (params.isNotBlank()) put("params", params.trim())
            if (seedVideoId.trim().length == 11) put("seedVideoId", seedVideoId.trim())
        }
        fetchRadioTracksCached(
            cacheKey = "pl:$pid|${params.trim()}",
            payload = payload,
            parseExclude = emptySet(),
            parseLimit = 50,
            callerExclude = excludeVideoIds,
            limit = limit,
        )
    }

    internal fun isLikelyCompilationAlbum(albumName: String): Boolean {
        val f = fold(albumName)
        return f.isNotEmpty() && COMPILATION_MARKERS.any { f.contains(it) }
    }

    internal fun parseEngineTrackAlbumMeta(
        json: JSONObject,
        fallbackArtist: String = "",
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
    ): ResolvedTrackAlbumMeta? {
        val album = json.optStr("album")
        val artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(json.optStr("artUrl"), apiBaseUrl)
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
        trackAlbumMetaCache.get(cacheKey)?.let { return@withContext it }

        // Step 1: Query local P2P metadata first whenever loopback API is configured
        if (DiscoveryMetaCache.localApiBaseUrl != null) {
            val term = listOf(extractPrimaryArtist(cleanArtist), cleanTitle)
                .filter { it.isNotBlank() }
                .joinToString(" ")
            if (term.length >= 2) {
                val first = DiscoveryMetaCache.localMetaClient.searchMeta(kind = "album", query = term, limit = 6)
                    .firstOrNull { it.title.isNotBlank() }
                if (first != null) {
                    val artUrl = DiscoveryMetaCache.resolveLocalArtUrl(first.posterUrl, first.posterHash)
                    val resolvedArtist = first.subtitle.ifBlank { cleanArtist }
                    DiscoveryMetaCache.rememberAlbumCardThumbAndArt(first.id, resolvedArtist, first.title, artUrl, first.thumbHash)
                    val localResolved = ResolvedTrackAlbumMeta(
                        album = first.title,
                        albumBrowseId = first.id,
                        artist = resolvedArtist,
                        year = first.year?.toString().orEmpty(),
                        artUrl = artUrl,
                    )
                    trackAlbumMetaCache.put(cacheKey, localResolved)
                    return@withContext localResolved
                }
            }
        }

        // Step 2: Fail closed with zero clearnet calls
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) return@withContext null

        val queryStr = encodeQueryParams(
            "videoId" to cleanVid.takeIf { it.length == 11 }.orEmpty(),
            "artist" to cleanArtist,
            "title" to cleanTitle,
            "albumBrowseId" to cleanBrowseId,
        )
        if (queryStr.isEmpty()) return@withContext null
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("GET", "/v1/discover/music/track-meta?$queryStr", readTimeoutMs = 12_000)
            .getOrNull() ?: return@withContext null
        val resolved = parseEngineTrackAlbumMeta(json, fallbackArtist = cleanArtist) ?: return@withContext null
        trackAlbumMetaCache.put(cacheKey, resolved)
        if (resolved.album.isNotBlank() && resolved.artUrl.isNotBlank()) {
            rememberAlbumArtUrl(resolved.artist.ifBlank { cleanArtist }, resolved.album, resolved.artUrl)
        }
        resolved
    }

    private fun formatDurationSeconds(secs: Int): String =
        if (secs <= 0) "" else "${secs / 60}:${(secs % 60).toString().padStart(2, '0')}"

    internal fun isYtmArtistBrowseId(rawId: String): Boolean {
        val clean = rawId.trim()
        return clean.isNotEmpty() && !clean.contains(':') &&
            (clean.startsWith("UC") || clean.startsWith("MPAD") || clean.startsWith("FE"))
    }

    internal fun isYtmAlbumBrowseId(rawId: String): Boolean {
        val clean = rawId.trim()
        return clean.isNotEmpty() && !clean.contains(':') &&
            (clean.startsWith("MPREb_") || clean.startsWith("OLAK5uy_") || clean.startsWith("FE"))
    }

    private fun parseEngineYtmArtists(
        arr: JSONArray?,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
        limit: Int = Int.MAX_VALUE,
    ): List<YtmArtistSummary> = arr.mapObjects(limit = limit) { obj ->
        val name = obj.optStr("name")
        if (name.isEmpty()) return@mapObjects null
        YtmArtistSummary(
            browseId = obj.optStr("browseId").ifBlank { "itunes:artist:$name" },
            name = name,
            subscribers = obj.optStr("subscribers").ifBlank { obj.optStr("genre") },
            artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(obj.optStr("artUrl"), apiBaseUrl),
        )
    }

    private fun parseEngineYtmSongs(
        arr: JSONArray?,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
        limit: Int = Int.MAX_VALUE,
    ): List<YtmSongItem> = arr.mapObjects(limit = limit) { obj ->
        val title = obj.optStr("title")
        if (title.isEmpty()) return@mapObjects null
        val durSecs = obj.optInt("durationSecs", 0).coerceAtLeast(0)
        YtmSongItem(
            videoId = obj.optStr("videoId"),
            title = title,
            artist = obj.optStr("artist"),
            artistBrowseId = obj.optStr("artistBrowseId"),
            album = obj.optStr("album"),
            albumBrowseId = obj.optStr("albumBrowseId"),
            durationText = obj.optStr("durationText").ifBlank { formatDurationSeconds(durSecs) },
            durationSecs = durSecs,
            playsText = obj.optStr("playsText"),
            artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(obj.optStr("artUrl"), apiBaseUrl),
        )
    }

    private fun parseEngineYtmAlbums(
        arr: JSONArray?,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
        limit: Int = Int.MAX_VALUE,
    ): List<YtmAlbumSummary> = arr.mapObjects(limit = limit) { obj ->
        val title = obj.optStr("title")
        if (title.isEmpty()) return@mapObjects null
        val artist = obj.optStr("artist")
        YtmAlbumSummary(
            browseId = obj.optStr("browseId").ifBlank { "itunes:album:$artist|$title" },
            title = title,
            artist = artist,
            year = obj.optStr("year"),
            subtitle = obj.optStr("subtitle"),
            artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(obj.optStr("artUrl"), apiBaseUrl),
        )
    }

    internal fun parseEngineYtmSearch(
        json: JSONObject,
        query: String,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
    ): YtmSearchResult = YtmSearchResult(
        query = json.optStr("query").ifBlank { query },
        artists = parseEngineYtmArtists(json.optJSONArray("artists"), apiBaseUrl, limit = 15),
        songs = parseEngineYtmSongs(json.optJSONArray("songs"), apiBaseUrl, limit = 20),
        albums = parseEngineYtmAlbums(json.optJSONArray("albums"), apiBaseUrl, limit = 12),
    )

    internal fun parseEngineYtmArtistPage(
        json: JSONObject,
        fallbackBrowseId: String,
        fallbackName: String = "",
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
    ): YtmArtistPage? {
        val name = json.optStr("name").ifBlank { fallbackName.trim() }
        val topSongs = parseEngineYtmSongs(json.optJSONArray("topSongs"), apiBaseUrl)
        val albums = parseEngineYtmAlbums(json.optJSONArray("albums"), apiBaseUrl)
        if (name.isEmpty() && topSongs.isEmpty() && albums.isEmpty()) return null
        return YtmArtistPage(
            browseId = json.optStr("browseId").ifBlank { fallbackBrowseId },
            name = name,
            monthlyListeners = json.optStr("monthlyListeners"),
            description = json.optStr("description"),
            artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(json.optStr("artUrl"), apiBaseUrl),
            topSongs = topSongs,
            albums = albums,
            singles = parseEngineYtmAlbums(json.optJSONArray("singles"), apiBaseUrl),
            relatedArtists = parseEngineYtmArtists(json.optJSONArray("relatedArtists"), apiBaseUrl),
            songsBrowseId = json.optStr("songsBrowseId"),
            songsBrowseParams = json.optStr("songsBrowseParams"),
            albumsBrowseId = json.optStr("albumsBrowseId"),
            albumsBrowseParams = json.optStr("albumsBrowseParams"),
            singlesBrowseId = json.optStr("singlesBrowseId"),
            singlesBrowseParams = json.optStr("singlesBrowseParams"),
            radioPlaylistId = json.optStr("radioPlaylistId"),
            radioParams = json.optStr("radioParams"),
            radioVideoId = json.optStr("radioVideoId"),
        )
    }

    internal fun parseEngineYtmAlbumPage(
        json: JSONObject,
        fallbackBrowseId: String,
        fallbackTitle: String = "",
        fallbackArtist: String = "",
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
    ): YtmAlbumPage? {
        val title = json.optStr("title").ifBlank { fallbackTitle.trim() }
        val tracks = parseEngineYtmSongs(json.optJSONArray("tracks"), apiBaseUrl)
        if (title.isEmpty() && tracks.isEmpty()) return null
        return YtmAlbumPage(
            browseId = json.optStr("browseId").ifBlank { fallbackBrowseId },
            title = title,
            artist = json.optStr("artist").ifBlank { fallbackArtist.trim() },
            artistBrowseId = json.optStr("artistBrowseId"),
            year = json.optStr("year"),
            subtitle = json.optStr("subtitle"),
            artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(json.optStr("artUrl"), apiBaseUrl),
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
        ytmSearchCache.get(cacheKey)?.let { return@withContext it }

        // Step 1: Query local P2P metadata first whenever loopback API is configured
        if (!skipLocalMeta && DiscoveryMetaCache.localApiBaseUrl != null) {
            val metaTimeoutMs = if (DiscoveryMetaCache.failClosedMeta) 8_000 else 800
            val (albumHits, artistHits) = coroutineScope {
                val a = async { DiscoveryMetaCache.localMetaClient.searchMeta("album", clean, limit = 12, readTimeoutMs = metaTimeoutMs) }
                val ar = async { DiscoveryMetaCache.localMetaClient.searchMeta("artist", clean, limit = 8, readTimeoutMs = metaTimeoutMs) }
                a.await() to ar.await()
            }
            val albums = albumHits.mapNotNull { hit ->
                if (hit.title.isBlank()) return@mapNotNull null
                val artUrl = DiscoveryMetaCache.resolveLocalArtUrl(hit.posterUrl, hit.posterHash)
                DiscoveryMetaCache.rememberAlbumCardThumbAndArt(hit.id, hit.subtitle, hit.title, artUrl, hit.thumbHash)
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
                val artUrl = DiscoveryMetaCache.resolveLocalArtUrl(hit.posterUrl, hit.posterHash)
                DiscoveryMetaCache.rememberAlbumCardThumbAndArt(hit.id, "", "", artUrl, hit.thumbHash, rememberAlbum = false)
                YtmArtistSummary(browseId = hit.id, name = hit.title, subscribers = hit.subtitle, artUrl = artUrl)
            }
            val res = YtmSearchResult(query = clean, artists = artists, songs = emptyList(), albums = albums)
            if (!res.isEmpty) {
                ytmSearchCache.put(baseKey, res)
                return@withContext res
            }
        }

        // Step 2: Fail closed with zero clearnet calls
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) {
            return@withContext YtmSearchResult(query = clean)
        }
        currentCoroutineContext().ensureActive()
        val payload = JSONObject().put("mood", "featured").put("query", clean).put("skipLocalMeta", true)
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("POST", "/v1/discover/music", body = payload, readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext YtmSearchResult(query = clean)
        val finalResult = parseEngineYtmSearch(json, clean)
        if (!finalResult.isEmpty) {
            ytmSearchCache.put("ytm:$baseKey", finalResult)
            if (!skipLocalMeta) ytmSearchCache.put(baseKey, finalResult)
        }
        finalResult
    }

    suspend fun loadYtmArtist(browseId: String?, artistName: String = ""): YtmArtistPage? = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta) return@withContext null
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
        ytmArtistCache.get(cacheKey)?.let { return@withContext it }
        if (!DiscoveryMetaCache.hasEngineEndpoint()) return@withContext null
        currentCoroutineContext().ensureActive()
        val q = encodeQueryParams("browseId" to resolvedId, "name" to resolvedName, "section" to "page")
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("GET", "/v1/discover/music/artist?$q", readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext null
        val parsed = parseEngineYtmArtistPage(json, cacheKey, fallbackName = resolvedName) ?: return@withContext null
        ytmArtistCache.put(cacheKey, parsed)
        parsed
    }

    suspend fun loadYtmAlbum(
        browseId: String?,
        artist: String = "",
        albumTitle: String = "",
    ): YtmAlbumPage? = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta) return@withContext null
        val rawId = browseId?.trim().orEmpty()
        val resolvedId = rawId.takeIf { isYtmAlbumBrowseId(it) }.orEmpty()
        val cacheKey = resolvedId.ifEmpty { rawId.ifBlank { "itunes:album:${artist.trim()}|${albumTitle.trim()}" } }
        ytmAlbumCache.get(cacheKey)?.let { return@withContext it }
        if (!DiscoveryMetaCache.hasEngineEndpoint()) return@withContext null
        val q = encodeQueryParams("browseId" to resolvedId, "artist" to artist, "title" to albumTitle)
        if (q.isEmpty()) return@withContext null
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("GET", "/v1/discover/music/album?$q", readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext null
        val parsed = parseEngineYtmAlbumPage(json, cacheKey, fallbackTitle = albumTitle, fallbackArtist = artist)
            ?: return@withContext null
        ytmAlbumCache.put(cacheKey, parsed)
        parsed
    }

    suspend fun loadYtmArtistAllSongs(
        songsBrowseId: String,
        songsBrowseParams: String = "",
        artistName: String = "",
        artistBrowseId: String = "",
    ): List<YtmSongItem> = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) return@withContext emptyList()
        val bid = songsBrowseId.trim()
        if (bid.isEmpty()) return@withContext emptyList()
        val cacheKey = "$bid|${songsBrowseParams.trim()}"
        ytmArtistSongsCache.get(cacheKey)?.let { return@withContext it }
        val q = encodeQueryParams(
            "browseId" to bid, "section" to "songs", "params" to songsBrowseParams, "name" to artistName,
        )
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("GET", "/v1/discover/music/artist?$q", readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext emptyList()
        val parsed = parseEngineYtmSongs(json.optJSONArray("songs")).map { song ->
            song.copy(
                artist = song.artist.ifBlank { artistName.trim() },
                artistBrowseId = song.artistBrowseId.ifBlank { artistBrowseId.trim() },
            )
        }
        if (parsed.isNotEmpty()) ytmArtistSongsCache.put(cacheKey, parsed)
        parsed
    }

    suspend fun loadYtmArtistAllReleases(
        browseId: String,
        params: String = "",
        artistName: String = "",
    ): List<YtmAlbumSummary> = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) return@withContext emptyList()
        val bid = browseId.trim()
        if (bid.isEmpty()) return@withContext emptyList()
        val cacheKey = "$bid|${params.trim()}"
        ytmArtistReleasesCache.get(cacheKey)?.let { return@withContext it }
        val q = encodeQueryParams(
            "browseId" to bid, "section" to "releases", "params" to params, "name" to artistName,
        )
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("GET", "/v1/discover/music/artist?$q", readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext emptyList()
        val parsed = parseEngineYtmAlbums(json.optJSONArray("releases"))
        if (parsed.isNotEmpty()) ytmArtistReleasesCache.put(cacheKey, parsed)
        parsed
    }

    internal fun pickSpellingCorrection(rawQuery: String, suggestions: List<String>): String? {
        val trimmed = rawQuery.trim()
        val qNorm = SearchRanking.normalize(trimmed)
        if (qNorm.length < 4) return null
        for (s in suggestions) {
            val sNorm = SearchRanking.normalize(s)
            if (sNorm == qNorm || sNorm.startsWith("$qNorm ")) return null
        }
        for (i in 0 until minOf(suggestions.size, 4)) {
            val cand = suggestions[i].trim()
            if (SearchRanking.isSpellingCorrection(trimmed, cand)) return cand
        }
        return null
    }

    suspend fun fetchSpellingCorrection(rawQuery: String): String? = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) return@withContext null
        val trimmed = rawQuery.trim()
        if (trimmed.length < 4 || trimmed.length > 80 || trimmed.startsWith("@") || isSearchLink(trimmed)) {
            return@withContext null
        }
        val q = encodeQueryParams("q" to trimmed)
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("GET", "/v1/discover/spelling?$q", readTimeoutMs = 5_000)
            .getOrNull() ?: return@withContext null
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
            json.optStr("corrected").takeIf { it.isNotEmpty() && SearchRanking.isSpellingCorrection(trimmed, it) }
        }
    }

    internal fun parseEngineCreatorSuggestions(
        json: JSONObject,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
    ): List<CreatorSuggestion> {
        val seen = HashSet<String>()
        return json.optJSONArray("results").mapObjects(limit = 8) { obj ->
            val name = obj.optStr("name")
            val url = obj.optStr("url")
            if (name.isEmpty() || url.isEmpty()) return@mapObjects null
            val handle = obj.optStr("handle")
            val id = obj.optStr("id").ifBlank { "youtube:${url.lowercase(Locale.ROOT)}" }
            val dedupKey = handle.removePrefix("@").lowercase(Locale.ROOT).ifBlank { id.lowercase(Locale.ROOT) }
            if (!seen.add(dedupKey)) return@mapObjects null
            CreatorSuggestion(
                id = id,
                name = name,
                handle = handle,
                subscribers = obj.optStr("subscribers").ifBlank { obj.optStr("subtitle") },
                avatarUrl = DiscoveryMetaCache.resolveEngineAssetUrl(obj.optStr("avatarUrl"), apiBaseUrl),
                url = url,
                source = obj.optStr("source").ifBlank { "youtube" },
                verified = obj.optBoolean("verified", false),
            )
        }
    }

    suspend fun searchCreatorsTypeahead(query: String): List<CreatorSuggestion> = withContext(Dispatchers.IO) {
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) return@withContext emptyList()
        val trimmed = query.trim()
        if (trimmed.length < 2 ||
            trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true) ||
            trimmed.startsWith("peartube://", ignoreCase = true)
        ) {
            return@withContext emptyList()
        }
        val q = encodeQueryParams("q" to trimmed, "limit" to "8")
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("GET", "/v1/discover/creators/search?$q", readTimeoutMs = 10_000)
            .getOrNull() ?: return@withContext emptyList()
        parseEngineCreatorSuggestions(json)
    }

    internal fun parseEngineMusicDiscover(
        json: JSONObject,
        mood: String,
        query: String,
        apiBaseUrl: String? = DiscoveryMetaCache.localApiBaseUrl,
    ): MusicDiscoverData {
        val artists = json.optJSONArray("artists").mapObjects(limit = 12) { obj ->
            val name = obj.optStr("name")
            if (name.isEmpty()) return@mapObjects null
            SuggestedArtist(
                name = name,
                genre = obj.optStr("genre").ifBlank { obj.optStr("subscribers") }.ifBlank { "Music" },
                artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(obj.optStr("artUrl"), apiBaseUrl),
            )
        }
        val songs = json.optJSONArray("songs").mapObjects(limit = 16) { obj ->
            val title = obj.optStr("title")
            if (title.isEmpty()) return@mapObjects null
            val artist = obj.optStr("artist")
            val vid = obj.optStr("videoId")
            SuggestedSong(
                id = obj.optStr("id").ifBlank { vid.ifBlank { "$artist|$title" } },
                title = title,
                artist = artist,
                album = obj.optStr("album"),
                durationSecs = obj.optInt("durationSecs", 0).coerceAtLeast(0),
                artUrl = DiscoveryMetaCache.resolveEngineAssetUrl(obj.optStr("artUrl"), apiBaseUrl),
                previewUrl = obj.optStr("previewUrl"),
            )
        }
        val albums = parseEngineYtmAlbums(json.optJSONArray("albums"), apiBaseUrl, limit = 12).map {
            SuggestedAlbum(title = it.title, artist = it.artist, year = it.year, artUrl = it.artUrl)
        }
        return MusicDiscoverData(
            mood = json.optStr("mood").ifBlank { mood },
            query = json.optStr("query").ifBlank { query },
            artists = artists,
            songs = songs,
            albums = albums,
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
        if (DiscoveryMetaCache.localApiBaseUrl != null) {
            val albums = ArrayList<SuggestedAlbum>()
            val artists = ArrayList<SuggestedArtist>()
            val seenArtists = HashSet<String>()
            fun collectAlbum(
                id: String,
                title: String,
                artist: String,
                year: Int?,
                artUrl: String,
                thumbHash: String,
                genre: String,
                card: MetaCard? = null,
            ) {
                if (title.isBlank()) return
                if (card != null) DiscoveryMetaCache.rememberCardArtAndThumb(card, artUrl, "")
                DiscoveryMetaCache.rememberAlbumCardThumbAndArt(id, artist, title, artUrl, thumbHash)
                albums.add(SuggestedAlbum(title = title, artist = artist, year = year?.toString().orEmpty(), artUrl = artUrl))
                val aName = artist.trim()
                if (aName.isNotEmpty() && seenArtists.add(aName.lowercase(Locale.ROOT))) {
                    artists.add(SuggestedArtist(name = aName, genre = genre.ifBlank { "Music" }, artUrl = artUrl))
                }
            }
            if (cleanQuery.isNotEmpty()) {
                val timeoutMs = if (DiscoveryMetaCache.failClosedMeta) 8_000 else 800
                for (hit in DiscoveryMetaCache.localMetaClient.searchMeta("album", cleanQuery, limit = 20, readTimeoutMs = timeoutMs)) {
                    val artUrl = DiscoveryMetaCache.resolveLocalArtUrl(hit.posterUrl, hit.posterHash)
                    collectAlbum(hit.id, hit.title, hit.subtitle, hit.year, artUrl, hit.thumbHash, "Music")
                }
            } else {
                val timeoutMs = if (DiscoveryMetaCache.failClosedMeta) 8_000 else 1_200
                val list = DiscoveryMetaCache.localMetaClient.getMetaList("album", normalizedMood, readTimeoutMs = timeoutMs)
                    ?: if (normalizedMood != "featured") {
                        DiscoveryMetaCache.localMetaClient.getMetaList("album", "featured", readTimeoutMs = timeoutMs)
                    } else {
                        null
                    }
                for (card in list?.cards.orEmpty()) {
                    val artUrl = DiscoveryMetaCache.resolveLocalArtUrl(card.posterUrl, card.posterHash)
                    collectAlbum(card.id, card.title, card.subtitle, card.year, artUrl, card.thumbHash, card.genres.firstOrNull().orEmpty(), card)
                }
            }
            if (albums.isNotEmpty() || artists.isNotEmpty()) {
                return@withContext MusicDiscoverData(
                    mood = normalizedMood, query = cleanQuery, artists = artists, songs = emptyList(), albums = albums,
                )
            }
        }

        // Step 2: Fail closed with zero clearnet calls
        if (DiscoveryMetaCache.failClosedMeta || !DiscoveryMetaCache.hasEngineEndpoint()) {
            return@withContext MusicDiscoverData(mood = normalizedMood, query = cleanQuery)
        }

        val payload = JSONObject().put("mood", normalizedMood).put("query", cleanQuery).apply {
            if (seedArtists.isNotEmpty()) put("seedArtists", JSONArray(seedArtists.take(5)))
        }
        val json = DiscoveryMetaCache.localMetaClient
            .requestJson("POST", "/v1/discover/music", body = payload, readTimeoutMs = 15_000)
            .getOrNull() ?: return@withContext MusicDiscoverData(mood = normalizedMood, query = cleanQuery)
        parseEngineMusicDiscover(json, normalizedMood, cleanQuery)
    }

    internal fun upsizeArtworkUrl(rawUrl: String): String {
        val https = normalizeThumbUrl(rawUrl)
        return if (https.isEmpty()) "" else ARTWORK_SIZE_RE.replace(https, "/600x600bb$1")
    }
}
