package com.peartube.app

import android.app.Application
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Rect
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.AtomicFile
import androidx.fragment.app.FragmentActivity
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.BecauseYouWatchedLogic
import com.peartube.shared.CatalogShelf
import com.peartube.shared.CatalogShelfLogic
import com.peartube.shared.CatalogShelfSpec
import com.peartube.shared.DiscoverAccountKeyLogic
import com.peartube.shared.MediaOpenReq
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import com.peartube.shared.SealedFile
import com.peartube.shared.SealedFurthestStore
import com.peartube.shared.SealedPersonalBlob
import com.peartube.shared.SealedSnapshot
import com.peartube.shared.SimilarTitlesLogic
import com.peartube.shared.WorkerException
import com.peartube.shared.formatBytes
import com.peartube.shared.isP2PMediaTarget
import com.peartube.shared.isPlayableEntryTarget
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.runningFold
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.URL
import java.net.URLEncoder
import java.text.Normalizer
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.random.Random

enum class Room(val label: String) {
    Music("Music"),
    Watch("Watch"),
    Creators("Creators"),
    Search("Search"),
}

enum class HomeScope(val label: String) {
    All("All"),
    Music("Music"),
    Watch("Watch"),
}

enum class LibrarySubTab(val label: String) {
    Movies("Movies"),
    Series("TV Shows"),
    Videos("Videos"),
}

enum class WatchFilter(val label: String) {
    All("All"),
    Movies("Movies"),
    Series("TV Shows"),
    Clips("Clips"),
}

enum class ListenTab(val label: String) {
    ForYou("For You"),
    Liked("Liked"),
    Albums("Albums"),
    Artists("Artists"),
    Tracks("Tracks"),
}

enum class SearchScope(val label: String) {
    Top("All"),
    MoviesTv("Movies & TV"),
    Videos("Videos"),
    Music("Music"),
    Lossless("Lossless"),
    Creators("Creators"),
    Library("Library"),
    Sources("Sources"),
    Relays("Relays"),
    ;

    companion object {
        /** Clean human tabs shown in the primary search strip (raw Sources & Relays live under "Explore more"). */
        val primaryTabs: List<SearchScope> = listOf(Top, MoviesTv, Videos, Music, Lossless, Creators, Library)
    }
}

enum class StreamSaveState {
    Unsaved,
    Saving,
    Saved,
}

internal fun streamSaveLookupKeys(
    trackKey: String,
    videoId: String,
    artist: String,
    title: String,
): Set<String> {
    val keys = LinkedHashSet<String>(3)
    if (trackKey.isNotBlank()) keys.add(trackKey)
    val cleanVid = videoId.trim()
    if (cleanVid.isNotBlank()) keys.add("ytv:$cleanVid")
    val sig = "${fold(artist)}|${fold(title)}"
    if (sig != "|") keys.add("sig:$sig")
    return keys
}

internal fun resolveStreamSaveState(
    track: TrackItem,
    catalog: LibraryCatalog,
    jobs: List<AcquireJob>,
    saveJobMap: Map<String, String>,
    submittingKeys: Set<String>,
    savedKeys: Set<String>,
): StreamSaveState {
    if (!track.isExternalStream) return StreamSaveState.Saved
    val keys = streamSaveLookupKeys(track.key, track.externalVideoId, track.artist, track.title)
    if (keys.any { it in savedKeys }) return StreamSaveState.Saved
    val sig = "${fold(track.artist)}|${fold(track.title)}"
    if (sig != "|" && catalog.reachableTracks.any { "${fold(it.artist)}|${fold(it.name)}" == sig }) {
        return StreamSaveState.Saved
    }
    val jobsById = jobs.associateBy { it.jobId }
    for (k in keys) {
        val jobId = saveJobMap[k] ?: continue
        val job = jobsById[jobId]
        if (job != null) {
            if (job.isDone) return StreamSaveState.Saved
            if (job.isActive) return StreamSaveState.Saving
        } else {
            return StreamSaveState.Saving
        }
    }
    if (keys.any { it in submittingKeys }) return StreamSaveState.Saving
    return StreamSaveState.Unsaved
}

private val RECENT_SEARCH_HEX_KEY_RE = Regex("^[a-fA-F0-9]{64}$")
private val ACQUIRE_SEASON_EP_RE = Regex(":s\\d{2}e\\d{2,3}$", RegexOption.IGNORE_CASE)
private val ACQUIRE_PROTOCOL_ID_RE = Regex("^[a-z0-9]+:[a-z0-9]+(?::s\\d{2}e\\d{2,3})?$")
private val ACQUIRE_PROTOCOL_BASE_RE = Regex("^[a-z0-9]+:[a-z0-9]+$")
private val ACQUIRE_YT_VID_RE = Regex("(?:[?&]v=|youtu\\.be/|youtube\\.com/(?:shorts|live|embed)/)([A-Za-z0-9_-]{11})")
private val ACQUIRE_YEAR_RE = Regex("^(1[89]\\d{2}|20\\d{2})$")

internal fun extractYouTubeVideoId(url: String): String? =
    ACQUIRE_YT_VID_RE.find(url)?.groupValues?.getOrNull(1)?.takeIf { it.length == 11 }

internal fun foldAlbumKeyPart(raw: String): String {
    val norm = Normalizer.normalize(raw, Normalizer.Form.NFKD).lowercase(Locale.ROOT)
    val sb = StringBuilder(norm.length)
    var i = 0
    while (i < norm.length) {
        val cp = norm.codePointAt(i)
        i += Character.charCount(cp)
        val type = Character.getType(cp)
        if (type == Character.NON_SPACING_MARK.toInt() ||
            type == Character.COMBINING_SPACING_MARK.toInt() ||
            type == Character.ENCLOSING_MARK.toInt()
        ) {
            continue
        }
        if (Character.isLetterOrDigit(cp)) {
            sb.appendCodePoint(cp)
        }
    }
    return sb.toString()
}

internal fun youtubeTrackAcquireId(
    artist: String,
    album: String,
    year: String? = null,
    disc: Int = 1,
    track: Int = 1,
): String {
    val cleanYear = year?.trim()?.takeIf { ACQUIRE_YEAR_RE.matches(it) }.orEmpty()
    val key = "${foldAlbumKeyPart(artist)}|${foldAlbumKeyPart(album)}|$cleanYear"
    val hex = ExternalImageCache.sha256Hex(key).take(20)
    val d = disc.coerceIn(1, 99)
    val t = track.coerceIn(1, 999)
    return String.format(Locale.ROOT, "yt:%s:s%02de%02d", hex, d, t)
}

internal fun youtubeAlbumTitle(artist: String, album: String): String {
    val cleanArtist = artist.trim()
    val cleanAlbum = album.trim()
    return when {
        cleanArtist.isNotEmpty() && cleanAlbum.isNotEmpty() -> "$cleanArtist · $cleanAlbum"
        cleanAlbum.isNotEmpty() -> cleanAlbum
        cleanArtist.isNotEmpty() -> cleanArtist
        else -> "Album"
    }
}

internal fun normalizeAcquireId(
    rawId: String,
    title: String,
    artist: String,
    url: String,
    audio: Boolean,
): String {
    val cleanId = rawId.trim()
    val lowerId = cleanId.lowercase(Locale.ROOT)
    val ytVid = ACQUIRE_YT_VID_RE.find(url)?.groupValues?.getOrNull(1)
    val isYouTube = !ytVid.isNullOrBlank() ||
        url.contains("youtube.com", ignoreCase = true) ||
        url.contains("youtu.be/", ignoreCase = true) ||
        lowerId.startsWith("yt:")
    if (!audio) {
        if (ACQUIRE_PROTOCOL_ID_RE.matches(cleanId) && !lowerId.startsWith("yt:")) {
            return cleanId
        }
        val seed = ytVid?.let { "yt-video:$it" }
            ?: url.trim().ifBlank { "${artist.trim().lowercase(Locale.ROOT)}|${title.trim().lowercase(Locale.ROOT)}" }
        return "clip:${ExternalImageCache.sha256Hex(seed).take(20)}"
    }
    if (ACQUIRE_PROTOCOL_ID_RE.matches(cleanId) && ACQUIRE_SEASON_EP_RE.containsMatchIn(cleanId)) {
        return cleanId
    }
    if (isYouTube) {
        val hashSeed = listOf(
            artist.trim().lowercase(Locale.ROOT),
            title.trim().lowercase(Locale.ROOT),
            ytVid.orEmpty(),
        ).joinToString("|")
        val hex = ExternalImageCache.sha256Hex(hashSeed).take(20)
        return "yt:$hex:s01e01"
    }
    if (ACQUIRE_PROTOCOL_BASE_RE.matches(cleanId)) {
        return "$cleanId:s01e01"
    }
    val hash = ExternalImageCache.sha256Hex(
        "${artist.trim().lowercase(Locale.ROOT)}|${title.trim().lowercase(Locale.ROOT)}|${url.trim()}",
    ).take(20)
    return "album:$hash:s01e01"
}

internal fun addRecentSearchTerm(
    current: List<String>,
    rawTerm: String,
    maxCount: Int = 6,
): List<String> {
    val clean = rawTerm.trim()
    if (clean.length < 2 || isSearchLink(clean)) return current
    val deduped = current.filterNot { it.equals(clean, ignoreCase = true) }
    return (listOf(clean) + deduped).take(maxCount)
}

internal fun removeRecentSearchTerm(current: List<String>, term: String): List<String> {
    val clean = term.trim()
    return current.filterNot { it.equals(clean, ignoreCase = true) }
}

internal fun isCastSessionLive(session: CastSession?): Boolean {
    if (session == null) return false
    val st = session.state
    return st.entry != null || st.playing || st.buffering || (st.status != "idle" && !st.ended)
}

internal fun buildCastMediaSnapshot(
    session: CastSession?,
    reconnecting: Boolean,
): MediaSessionSnapshot {
    if (session == null || (!reconnecting && !isCastSessionLive(session))) {
        return MediaSessionSnapshot(active = false)
    }
    val st = session.state
    val entry = st.entry
    val receiverName = session.receiverName.ifBlank { "PearTube TV" }
    val title = entry?.title?.ifBlank { receiverName } ?: receiverName
    val subtitle = when {
        reconnecting -> "Reconnecting to $receiverName…"
        st.playing -> "Playing on $receiverName"
        else -> "Paused on $receiverName"
    }
    val poster = entry?.id?.takeIf { it.isNotBlank() }?.let { imdbPosterUrl(extractImdbId(it)) }
    return MediaSessionSnapshot(
        active = true,
        isVideo = true,
        isCast = true,
        title = title,
        subtitle = subtitle,
        album = receiverName,
        playing = !reconnecting && st.playing,
        buffering = reconnecting || st.buffering,
        positionMs = st.positionMs,
        durationMs = st.durationMs ?: 0L,
        artworkUrl = poster,
    )
}

private val CAST_RECONNECT_BACKOFF_MS = longArrayOf(1_500L, 3_000L, 5_000L, 8_000L, 12_000L, 15_000L)

internal fun nextCastReconnectDelayMs(attempt: Int): Long {
    val idx = attempt.coerceIn(0, CAST_RECONNECT_BACKOFF_MS.lastIndex)
    return CAST_RECONNECT_BACKOFF_MS[idx]
}

interface VideoControlBridge {
    fun play()
    fun pause()
    fun togglePlayPause()
    fun seekBy(deltaMs: Long)
    fun seekTo(positionMs: Long)
    fun stop()
    fun enterBackgroundAudio() {}
    fun exitBackgroundAudio() {}
}

data class ActiveVideo(
    val entry: Entry,
    val startPositionMs: Long? = null,
    val playbackId: Long = 0L,
)

data class VideoQueueItem(
    val entry: Entry? = null,
    val id: String = "",
    val imdbId: String = "",
    val mediaType: String = "movie",
    val title: String,
    val subtitle: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val posterUrl: String = "",
    val discoverUrl: String = "",
    val discoverSource: String = "",
    val discoverCreator: String = "",
    val discoverThumbnail: String = "",
) {
    val isDiscoverVideo: Boolean get() = discoverUrl.isNotBlank()
    val isExternal: Boolean get() = entry == null || entry.sourceKind == "external"
    val episodeCode: String?
        get() = if (season != null && episode != null) "S%02dE%02d".format(Locale.ROOT, season, episode) else null
    val queueKey: String
        get() = discoverUrl.takeIf { it.isNotBlank() }?.let { "discover:${normalizeDiscoverUrlKey(it)}" }
            ?: entry?.key?.takeIf { it.isNotBlank() }
            ?: id.takeIf { it.isNotBlank() }
            ?: "${imdbId.ifBlank { mediaType }}:${season ?: 0}:${episode ?: 0}:$title"

    companion object {
        fun fromEntry(
            entry: Entry,
            showTitle: String = "",
            subtitle: String = "",
            imdbId: String = "",
            posterUrl: String = "",
        ): VideoQueueItem {
            val resolvedImdb = imdbId.ifBlank { extractImdbId(entry.id).orEmpty() }
            val mediaType = when {
                entry.isEpisode -> "series"
                entry.id.startsWith("clip:", ignoreCase = true) -> "clip"
                else -> "movie"
            }
            val displayTitle = when {
                entry.isEpisode && showTitle.isNotBlank() -> "$showTitle · ${entry.episodeLabel}"
                entry.isEpisode && entry.baseTitle.isNotBlank() && !entry.baseTitle.contains(entry.episodeLabel, ignoreCase = true) ->
                    "${entry.baseTitle} · ${entry.episodeLabel}"
                else -> entry.title.ifBlank { showTitle.ifBlank { entry.id } }
            }
            val displaySubtitle = subtitle.ifBlank {
                when {
                    entry.isEpisode -> entry.episodeLabel
                    !entry.year.isNullOrBlank() -> entry.year
                    else -> if (entry.sourceKind == "external") "External" else "Library"
                }
            }
            val resolvedPoster = posterUrl.ifBlank {
                imdbPosterUrl(resolvedImdb.takeIf { it.isNotBlank() }).orEmpty()
            }
            return VideoQueueItem(
                entry = entry,
                id = entry.id,
                imdbId = resolvedImdb,
                mediaType = mediaType,
                title = displayTitle,
                subtitle = displaySubtitle,
                year = entry.year?.take(4)?.toIntOrNull(),
                season = entry.season,
                episode = entry.episode,
                posterUrl = resolvedPoster,
            )
        }

        fun fromCatalogEpisode(
            imdbId: String,
            showTitle: String,
            year: Int?,
            ep: CatalogEpisode,
            posterUrl: String = "",
        ): VideoQueueItem {
            val code = ep.codeLabel
            val epId = ep.id.ifBlank { "imdb:$imdbId:s%02de%02d".format(Locale.ROOT, ep.season, ep.episode) }
            val epSubtitle = ep.title.takeIf {
                it.isNotBlank() && !it.equals(code, ignoreCase = true) && !it.equals("Episode ${ep.episode}", ignoreCase = true)
            }.orEmpty()
            return VideoQueueItem(
                entry = null,
                id = epId,
                imdbId = imdbId,
                mediaType = "series",
                title = "$showTitle · $code",
                subtitle = epSubtitle.ifBlank { code },
                year = year,
                season = ep.season,
                episode = ep.episode,
                posterUrl = ep.thumbnail.ifBlank { posterUrl },
            )
        }

        fun fromCatalogMovie(
            imdbId: String,
            title: String,
            year: Int? = null,
            posterUrl: String = "",
        ): VideoQueueItem = VideoQueueItem(
            entry = null,
            id = if (imdbId.isNotBlank()) "imdb:$imdbId" else "",
            imdbId = imdbId,
            mediaType = "movie",
            title = title,
            subtitle = listOfNotNull(year?.takeIf { it > 0 }?.toString(), "Movie").joinToString(" · "),
            year = year,
            posterUrl = posterUrl,
        )

        fun fromDiscoverWatch(watch: DiscoverWatchResult): VideoQueueItem {
            val sourceLabel = watch.source.trim().replaceFirstChar { it.uppercaseChar() }.ifBlank { "Video" }
            val sub = listOfNotNull(
                watch.creator.displayName.takeIf { it.isNotBlank() },
                sourceLabel,
            ).joinToString(" · ")
            return VideoQueueItem(
                entry = null,
                id = watch.acquireId.ifBlank { watch.id }.ifBlank { watch.webpageUrl },
                mediaType = "video",
                title = watch.title.ifBlank { "Video" },
                subtitle = sub,
                posterUrl = watch.thumbnail,
                discoverUrl = watch.webpageUrl.trim(),
                discoverSource = watch.source.trim().lowercase(Locale.ROOT),
                discoverCreator = watch.creator.displayName,
                discoverThumbnail = watch.thumbnail,
            )
        }

        fun fromDiscoverItem(item: DiscoverItem): VideoQueueItem {
            val sourceLabel = item.source.trim().replaceFirstChar { it.uppercaseChar() }.ifBlank { "Video" }
            val sub = listOfNotNull(
                item.creatorName.takeIf { it.isNotBlank() },
                sourceLabel,
            ).joinToString(" · ")
            return VideoQueueItem(
                entry = null,
                id = item.acquireId.ifBlank { item.id }.ifBlank { item.url },
                mediaType = "video",
                title = item.title.ifBlank { item.url },
                subtitle = sub,
                posterUrl = item.thumbnail,
                discoverUrl = item.url.trim(),
                discoverSource = item.source.trim().lowercase(Locale.ROOT),
                discoverCreator = item.creatorName,
                discoverThumbnail = item.thumbnail,
            )
        }
    }
}

data class VideoQueueState(
    val items: List<VideoQueueItem> = emptyList(),
    val currentIndex: Int = -1,
    val shuffleMode: Boolean = false,
    val sourceLabel: String = "",
) {
    val currentItem: VideoQueueItem? get() = items.getOrNull(currentIndex)
    val nextItem: VideoQueueItem? get() = if (currentIndex >= 0) items.getOrNull(currentIndex + 1) else null
    val hasNext: Boolean get() = currentIndex >= 0 && currentIndex + 1 < items.size
    val upcomingItems: List<VideoQueueItem>
        get() = if (currentIndex >= 0 && currentIndex + 1 < items.size) {
            items.subList(currentIndex + 1, items.size)
        } else {
            emptyList()
        }
    val upNextCount: Int get() = if (currentIndex >= 0) (items.size - currentIndex - 1).coerceAtLeast(0) else 0
    val hasQueue: Boolean get() = items.isNotEmpty() && currentIndex in items.indices
}

internal object VideoQueueLogic {
    fun start(
        items: List<VideoQueueItem>,
        startIndex: Int = 0,
        shuffle: Boolean = false,
        label: String = "",
        random: Random = Random.Default,
    ): VideoQueueState {
        if (items.isEmpty()) return VideoQueueState()
        val ordered = if (shuffle) {
            if (startIndex in items.indices && startIndex > 0) {
                val chosen = items[startIndex]
                val rest = items.filterIndexed { idx, _ -> idx != startIndex }.shuffled(random)
                listOf(chosen) + rest
            } else {
                items.shuffled(random)
            }
        } else {
            items
        }
        val idx = if (shuffle) 0 else startIndex.coerceIn(0, ordered.lastIndex)
        return VideoQueueState(
            items = ordered,
            currentIndex = idx,
            shuffleMode = shuffle,
            sourceLabel = label,
        )
    }

    fun enqueue(
        state: VideoQueueState,
        item: VideoQueueItem,
        playNext: Boolean = false,
        activePlayingItem: VideoQueueItem? = null,
    ): Pair<VideoQueueState, Boolean> {
        if (state.hasQueue) {
            val nextItems = state.items.toMutableList()
            if (playNext) {
                nextItems.add((state.currentIndex + 1).coerceAtMost(nextItems.size), item)
            } else {
                nextItems.add(item)
            }
            return state.copy(items = nextItems) to false
        }
        if (activePlayingItem != null) {
            return VideoQueueState(
                items = listOf(activePlayingItem, item),
                currentIndex = 0,
                shuffleMode = false,
                sourceLabel = activePlayingItem.title,
            ) to false
        }
        return VideoQueueState(
            items = listOf(item),
            currentIndex = 0,
            shuffleMode = false,
            sourceLabel = item.title,
        ) to true
    }

    fun advance(state: VideoQueueState): VideoQueueState? {
        if (!state.hasNext) return null
        return state.copy(currentIndex = state.currentIndex + 1)
    }

    fun jump(state: VideoQueueState, index: Int): VideoQueueState? {
        if (index !in state.items.indices) return null
        return state.copy(currentIndex = index)
    }

    fun remove(state: VideoQueueState, index: Int): VideoQueueState {
        if (index !in state.items.indices || index == state.currentIndex) return state
        val nextItems = state.items.toMutableList().apply { removeAt(index) }
        val nextCurrent = if (index < state.currentIndex) state.currentIndex - 1 else state.currentIndex
        return state.copy(items = nextItems, currentIndex = nextCurrent)
    }

    fun shuffleUpcoming(
        state: VideoQueueState,
        random: Random = Random.Default,
    ): VideoQueueState {
        if (!state.hasQueue || state.upNextCount <= 1) return state
        val head = state.items.take(state.currentIndex + 1)
        val tail = state.items.drop(state.currentIndex + 1).shuffled(random)
        return state.copy(items = head + tail, shuffleMode = true)
    }

    fun clearUpcoming(state: VideoQueueState): VideoQueueState {
        if (!state.hasQueue) return VideoQueueState()
        return state.copy(items = state.items.take(state.currentIndex + 1))
    }

    fun buildDiscoverQueue(
        watch: DiscoverWatchResult,
        watchedUrls: Set<String>,
        maxItems: Int = 20,
    ): VideoQueueState {
        val related = buildRelatedDiscoverQueueItems(
            related = watch.related,
            currentUrl = watch.webpageUrl,
            watchedUrls = watchedUrls,
            maxItems = maxItems,
        )
        if (related.isEmpty()) return VideoQueueState()
        val items = listOf(VideoQueueItem.fromDiscoverWatch(watch)) + related.map(VideoQueueItem::fromDiscoverItem)
        val label = watch.creator.displayName.ifBlank {
            watch.source.trim().replaceFirstChar { it.uppercaseChar() }.ifBlank { "Up Next" }
        }
        return start(items = items, startIndex = 0, shuffle = false, label = label)
    }

    fun appendDiscoverRelated(
        state: VideoQueueState,
        watch: DiscoverWatchResult,
        watchedUrls: Set<String>,
        maxTotal: Int = 50,
    ): VideoQueueState {
        if (!state.hasQueue) return buildDiscoverQueue(watch, watchedUrls)
        val remainingBudget = (maxTotal - state.items.size).coerceAtLeast(0)
        if (remainingBudget <= 0) return state
        val existingUrls = state.items.mapNotNull { it.discoverUrl.takeIf { u -> u.isNotBlank() } }.toSet()
        val additions = buildRelatedDiscoverQueueItems(
            related = watch.related,
            currentUrl = watch.webpageUrl,
            watchedUrls = watchedUrls,
            existingUrls = existingUrls,
            maxItems = remainingBudget,
        )
        if (additions.isEmpty()) return state
        return state.copy(items = state.items + additions.map(VideoQueueItem::fromDiscoverItem))
    }

    fun buildLibrarySeriesQueue(
        tile: LibraryTile,
        startSeason: Int? = null,
    ): List<VideoQueueItem> {
        val playable = tile.items
            .map { it.entry }
            .filter { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) }
            .distinctBy { it.key }
        val regular = playable.filter { (it.season ?: 1) > 0 }
        val pool = if ((startSeason == null || startSeason > 0) && regular.isNotEmpty()) regular else playable
        val sorted = pool.sortedWith(
            compareBy<Entry>(
                { it.season ?: Int.MAX_VALUE },
                { it.episode ?: Int.MAX_VALUE },
                { it.title.lowercase(Locale.ROOT) },
            ),
        )
        val imdb = tile.imdb.orEmpty()
        return sorted.map { ep ->
            VideoQueueItem.fromEntry(
                entry = ep,
                showTitle = tile.title,
                imdbId = imdb,
            )
        }
    }

    fun mergeSeriesQueueWithCatalog(
        imdbId: String,
        showTitle: String,
        year: Int?,
        posterUrl: String,
        catalogEpisodes: List<CatalogEpisode>,
        localTile: LibraryTile?,
        startSeason: Int? = null,
    ): List<VideoQueueItem> {
        val localBySe = localTile?.items
            ?.map { it.entry }
            ?.filter { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) && it.season != null && it.episode != null }
            ?.associateBy { (it.season ?: -1) to (it.episode ?: -1) }
            .orEmpty()
        val regular = catalogEpisodes.filter { it.season > 0 }
        val pool = if ((startSeason == null || startSeason > 0) && regular.isNotEmpty()) regular else catalogEpisodes
        val sorted = pool.sortedWith(compareBy({ it.season }, { it.episode }))
        return sorted.map { ep ->
            val localMatch = localBySe[ep.season to ep.episode]
            if (localMatch != null) {
                VideoQueueItem.fromEntry(
                    entry = localMatch,
                    showTitle = showTitle,
                    subtitle = ep.title.takeIf { it.isNotBlank() } ?: ep.codeLabel,
                    imdbId = imdbId,
                    posterUrl = ep.thumbnail.ifBlank { posterUrl },
                )
            } else {
                VideoQueueItem.fromCatalogEpisode(
                    imdbId = imdbId,
                    showTitle = showTitle,
                    year = year,
                    ep = ep,
                    posterUrl = posterUrl,
                )
            }
        }
    }

    private val seasonEpisodePattern = Regex("""(?i)\bS(\d{1,2})\s*E(\d{1,3})\b|\b(\d{1,2})x(\d{1,3})\b""")
    private val trailingEpisodeSuffix = Regex("""(?i)\s*(?:[·\-]\s*)?(?:S\d{1,2}\s*E\d{1,3}|\d{1,2}x\d{1,3})\b.*$""")

    fun parseSeasonEpisodeFromTitle(text: String): Pair<Int, Int>? {
        val m = seasonEpisodePattern.find(text) ?: return null
        val s = (m.groupValues[1].ifEmpty { m.groupValues[3] }).toIntOrNull() ?: return null
        val e = (m.groupValues[2].ifEmpty { m.groupValues[4] }).toIntOrNull() ?: return null
        if (s < 0 || e <= 0) return null
        return s to e
    }

    fun stripEpisodeSuffix(title: String): String =
        title.replace(trailingEpisodeSuffix, "").trim().ifBlank { title.trim() }

    fun buildFallbackNextEpisodeQueue(
        imdbId: String,
        showTitle: String,
        year: Int? = null,
        season: Int,
        episode: Int,
        currentEntry: Entry? = null,
        localTile: LibraryTile? = null,
    ): List<VideoQueueItem> {
        if (season < 0 || episode <= 0) return emptyList()
        val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
            .takeIf { it.startsWith("tt", ignoreCase = true) }.orEmpty()
        val cleanShow = stripEpisodeSuffix(showTitle).ifBlank { cleanImdb }
        val nextEpNum = episode + 1
        val curCode = "S%02dE%02d".format(Locale.ROOT, season, episode)
        val nextCode = "S%02dE%02d".format(Locale.ROOT, season, nextEpNum)
        val localNext = localTile?.items
            ?.map { it.entry }
            ?.firstOrNull { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) && it.season == season && it.episode == nextEpNum }
        if (cleanImdb.isEmpty() && localNext == null && cleanShow.isBlank()) return emptyList()
        val curItem = if (currentEntry != null && currentEntry.local && isPlayableEntryTarget(currentEntry.key, currentEntry.streamUrl, currentEntry.locked, currentEntry.sourceKind)) {
            VideoQueueItem.fromEntry(
                entry = currentEntry,
                showTitle = cleanShow,
                subtitle = "$curCode · Library",
                imdbId = cleanImdb,
            )
        } else {
            val curId = if (cleanImdb.isNotEmpty()) "imdb:$cleanImdb:s%02de%02d".format(Locale.ROOT, season, episode) else ""
            VideoQueueItem(
                entry = null,
                id = curId,
                imdbId = cleanImdb,
                mediaType = "series",
                title = "$cleanShow · $curCode",
                subtitle = curCode,
                year = year,
                season = season,
                episode = episode,
            )
        }
        val nextItem = if (localNext != null) {
            VideoQueueItem.fromEntry(
                entry = localNext,
                showTitle = cleanShow,
                subtitle = "$nextCode · Library",
                imdbId = cleanImdb,
            )
        } else {
            val nextId = if (cleanImdb.isNotEmpty()) "imdb:$cleanImdb:s%02de%02d".format(Locale.ROOT, season, nextEpNum) else ""
            VideoQueueItem(
                entry = null,
                id = nextId,
                imdbId = cleanImdb,
                mediaType = "series",
                title = "$cleanShow · $nextCode",
                subtitle = nextCode,
                year = year,
                season = season,
                episode = nextEpNum,
            )
        }
        return listOf(curItem, nextItem)
    }
}

/**
 * Pure encoding helpers for music casts over peartube-cast/v2 without breaking the wire schema.
 */
object MusicCastEncoding {
    private val MUSIC_ID_PREFIXES = listOf("music:", "audio:", "album:", "mb:", "discogs:", "track:", "ytmusic:", "soundcloud:")
    private val AUDIO_EXT_REGEX = Regex("""\.(mp3|flac|m4a|aac|ogg|opus|wav|alac|aiff)(\?.*)?$""", RegexOption.IGNORE_CASE)

    fun isAudioEntry(entry: Entry): Boolean {
        if (entry.music != null) return true
        val idLower = entry.id.trim().lowercase(Locale.ROOT)
        if (MUSIC_ID_PREFIXES.any { idLower.startsWith(it) }) return true
        if (AUDIO_EXT_REGEX.containsMatchIn(entry.title) || AUDIO_EXT_REGEX.containsMatchIn(entry.streamUrl)) return true
        return false
    }

    fun isAudioId(rawId: String): Boolean {
        val idLower = rawId.trim().lowercase(Locale.ROOT)
        return MUSIC_ID_PREFIXES.any { idLower.startsWith(it) }
    }

    fun musicCastId(rawId: String, key: String = ""): String {
        val clean = rawId.trim()
        if (clean.isNotEmpty() && isAudioId(clean)) return clean.take(128)
        val fallback = clean.ifBlank { key.trim() }.ifBlank { "track" }
        return "music:$fallback".take(128)
    }

    fun musicCastTitle(title: String, artist: String): String {
        val cleanTitle = title.trim().ifBlank { "Music" }
        val cleanArtist = artist.trim()
        if (cleanArtist.isEmpty() || cleanTitle.contains(cleanArtist, ignoreCase = true)) {
            return cleanTitle.take(80)
        }
        val combined = "$cleanTitle — $cleanArtist"
        return if (combined.length <= 80) combined else combined.take(80)
    }
}

sealed interface Screen {
    data object Main : Screen
    data class AlbumDetail(val albumKey: String) : Screen
    data class ArtistDetail(val artistKey: String) : Screen
    data class ExternalArtistDetail(
        val browseId: String,
        val name: String,
        val artUrl: String = "",
    ) : Screen
    data class ExternalAlbumDetail(
        val browseId: String,
        val title: String,
        val artist: String = "",
        val artUrl: String = "",
    ) : Screen
    data class TitleDetail(val titleKey: String) : Screen
    /** Watch › Home › See all for one kind (Movie or Series). */
    data class WatchSeeAll(val kind: LibraryKind) : Screen
    data class ShelfDetail(val peer: String) : Screen
    data class SoulseekBrowser(val initialQuery: String = "") : Screen
    data class ExternalVideo(
        val url: String,
        val source: String = "",
        val title: String = "",
    ) : Screen
    data class CreatorChannel(
        val url: String,
        val source: String = "",
        val name: String = "",
        val creatorId: String = "",
    ) : Screen
    data class CatalogShelfBrowse(
        val shelfId: String,
        val title: String,
        val type: String,
        val list: String = "top",
        val genre: String = "",
    ) : Screen
    data object MusicPlayerFull : Screen
    data object LikedSongs : Screen
    data object Network : Screen
    data object Settings : Screen
    data class Play(val entry: Entry, val startPositionMs: Long? = null) : Screen
}

sealed interface PeekTarget {
    data class LibraryTitle(val tile: LibraryTile) : PeekTarget
    data class LibraryAlbum(val album: LibraryTile) : PeekTarget
    data class DiscoverCinema(val item: CinemaDiscoverItem) : PeekTarget
    data class DiscoverVideo(val video: ExternalVideoPick) : PeekTarget
    data class DiscoverAlbum(val album: SuggestedAlbum) : PeekTarget
}

/** Target for the Spotify/Apple Music-style long-press track detail & action sheet. */
data class TrackMenuTarget(
    val title: String,
    val artist: String,
    val artistBrowseId: String = "",
    val album: String = "",
    val albumBrowseId: String = "",
    val albumKey: String = "",
    val videoId: String = "",
    val entryKey: String = "",
    val durationText: String = "",
    val playsText: String = "",
    val artUrl: String = "",
    val inLibrary: Boolean = false,
    val isExternal: Boolean = true,
    val savedRecord: SavedSongRecord? = null,
    val ytmSong: YtmSongItem? = null,
    val localTrack: TrackItem? = null,
)

data class DownloadProgress(val bytes: Long, val total: Long)

data class AddSheetState(
    val rawInput: String = "",
    val identifying: Boolean = false,
    val identified: IdentifyResult? = null,
    val detectedKind: DetectedMediaKind? = null,
    val identifyError: String? = null,
    val titleInput: String = "",
    val artistInput: String = "",
    val audioOnly: Boolean = false,
    val submitting: Boolean = false,
    val submitError: String? = null,
)

data class SourceSearchState(
    val query: String = "",
    val requestedSources: Set<SearchSource> = emptySet(),
    val result: SourceSearchResult = SourceSearchResult(),
    val busy: Boolean = false,
    val error: String? = null,
)

data class ShelfBrowserState(
    val peer: String = "",
    val shelf: SoulseekShelf? = null,
    val busy: Boolean = false,
    val error: String? = null,
)

data class SoulseekSearchState(
    val query: String = "",
    val candidates: List<SoulseekAlbumCandidate> = emptyList(),
    val truncated: Boolean = false,
    val busy: Boolean = false,
    val error: String? = null,
)

data class ExternalSourcesTarget(
    val id: String = "",
    val imdbId: String = "",
    val type: String = "movie",
    val title: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val query: String = "",
) {
    val displayTitle: String
        get() = buildString {
            append(title.ifBlank { imdbId.ifBlank { id.ifBlank { "Sources" } } })
            if (season != null && episode != null) {
                append(" · S%02dE%02d".format(Locale.ROOT, season, episode))
            } else if (year != null && year > 0 && !title.contains(year.toString())) {
                append(" ($year)")
            }
        }
}

data class ExternalSearchState(
    val target: ExternalSourcesTarget? = null,
    val busy: Boolean = false,
    val resolvingCandidateId: String? = null,
    val savingCandidateId: String? = null,
    val result: ExternalSearchResult? = null,
    val error: String? = null,
)

data class UnifiedExternalSearchState(
    val query: String = "",
    val busy: Boolean = false,
    val resolvingCandidateId: String? = null,
    val savingCandidateId: String? = null,
    val result: ExternalSearchResult? = null,
    val error: String? = null,
)

data class ActiveExternalPlayback(
    val token: String,
    val id: String,
    val title: String,
    val year: Int? = null,
    val provider: String = "",
    val canSaveToPearTube: Boolean = false,
    val homeRelayConfigured: Boolean = false,
    val saved: Boolean = false,
    val savedTarget: String? = null,
    val imdbId: String = "",
    val mediaType: String = "movie",
    val season: Int? = null,
    val episode: Int? = null,
    val currentCandidateId: String = "",
    val currentSizeBytes: Long = 0L,
    val fallbackCandidates: List<ExternalCandidate> = emptyList(),
    val triedCandidateIds: Set<String> = emptySet(),
    val searchedForFallbacks: Boolean = false,
    val retryAttempt: Int = 0,
    val fallbackAttempt: Int = 0,
    val discoverUrl: String = "",
    val discoverSource: String = "",
    val discoverCreatorName: String = "",
    val qualityVariants: List<Pair<VideoQualityOption, Entry>> = emptyList(),
    val selectedQualityId: String = "",
    val discoverChapters: List<VideoChapter> = emptyList(),
    val discoverStoryboard: VideoStoryboard? = null,
    /** Timed caption tracks of a Discover video, with URLs the app can open; empty in a privacy mode. */
    val discoverCaptions: List<VideoSubtitleTrack> = emptyList(),
    /** The watch result that opened a Discover video. The save state of that video decides [saved]. */
    val discoverWatch: DiscoverWatchResult? = null,
) {
    val isDiscoverVideo: Boolean
        get() = discoverUrl.isNotBlank()
    val hasSearchTarget: Boolean
        get() = !isDiscoverVideo && (id.isNotBlank() || imdbId.isNotBlank() || title.isNotBlank())
}

data class VideoRecoveryState(
    val active: Boolean = false,
    val statusText: String = "",
    val exhausted: Boolean = false,
)

data class CatalogSearchState(
    val query: String = "",
    val busy: Boolean = false,
    val movies: List<CatalogBrowseItem> = emptyList(),
    val series: List<CatalogBrowseItem> = emptyList(),
    val error: String? = null,
    val note: String? = null,
) {
    val totalCount: Int get() = movies.size + series.size
    val allItems: List<CatalogBrowseItem> get() = movies + series
}

data class CatalogShelfBrowseState(
    val shelfId: String = "",
    val title: String = "",
    val type: String = "movie",
    val list: String = "top",
    val genre: String = "",
    val seedImdb: String = "",
    val items: List<CatalogBrowseItem> = emptyList(),
    val busy: Boolean = false,
    val loadingMore: Boolean = false,
    val hasMore: Boolean = true,
    val nextSkip: Int = 0,
    val error: String? = null,
)

/** Store folders older builds created directly under no-backup storage. */

/** Legacy store cleanup runs at most once per app process. */
private val legacyStorageReclaimStarted = AtomicBoolean(false)

/** The app's state. Lives with the process, so it outlasts the activity. */
class AppModel(private val app: Application) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val dataDir = app.filesDir

    val worker = Worker(app)
    val vaultKeychain = VaultKeychain(app)
    val settings = MutableStateFlow(Settings.load(dataDir))
    val status = MutableStateFlow<Status?>(null)
    val networkHistory = MutableStateFlow(NetworkHistory())
    val identity = MutableStateFlow<IdentityInfo?>(null)
    val revokingWriterKey = MutableStateFlow<String?>(null)
    val linkedDeviceError = MutableStateFlow<String?>(null)
    private val initialVaultLocked = vaultEncExistsOnDisk()
    val vaultStatus = MutableStateFlow(
        VaultStatus(configured = initialVaultLocked, locked = initialVaultLocked),
    )
    val vaultBusy = MutableStateFlow(false)
    val vaultError = MutableStateFlow<String?>(null)
    val autoUnlockRequested = MutableStateFlow(false)
    private val vaultEpoch = java.util.concurrent.atomic.AtomicLong(0L)
    private var backgroundLockJob: Job? = null
    @Volatile private var manualVaultLocked = false
    @Volatile private var promptedForCurrentLock = false
    /** Held while the plain files move into the account, and while a link saves its answer. */
    private val vaultMove = Mutex()
    /** Held for a whole link, its undo included. [pairBusy] cannot do this: closing the sheet clears it. */
    private val linkLock = Mutex()
    /** The newest link attempt; only that one may ask, save, claim or show an error. Read and changed on the main thread. */
    private var linkAttempt = 0
    /** Plain files move into the account once per unlock; what the account refused waits for the next unlock. */
    private var vaultMoveTried = false
    private val _onboardingPhrase = MutableStateFlow<RecoveryPhraseDraft?>(null)
    val onboardingPhrase: StateFlow<RecoveryPhraseDraft?> = _onboardingPhrase.asStateFlow()
    val onboardingBusy = MutableStateFlow(false)
    val onboardingError = MutableStateFlow<String?>(null)
    val accountSyncStatus = MutableStateFlow(AccountSyncStatus())
    val pairStatus = MutableStateFlow(PairStatus())
    val pairBusy = MutableStateFlow(false)
    val pairError = MutableStateFlow<String?>(null)
    val showAddDeviceSheet = MutableStateFlow(false)
    val showLinkDeviceSheet = MutableStateFlow(false)
    val showLinkTvSheet = MutableStateFlow(false)
    val linkTvState = MutableStateFlow<PhoneLinkTvStep>(PhoneLinkTvStep.Scan)

    private val linkTvController by lazy {
        PhoneLinkTvController(
            scope = scope,
            sheetOpen = showLinkTvSheet,
            stepFlow = linkTvState,
            host = object : PhoneLinkTvHost {
                override fun isVaultLocked(): Boolean =
                    vaultStatus.value.configured && vaultStatus.value.locked

                override fun defaultDeviceName(): String = this@AppModel.defaultDeviceName()

                override suspend fun pairAccept(uri: String, phoneName: String): Result<PairAcceptResult> =
                    loopbackApi.pairAccept(uri = uri, phoneName = phoneName)

                override suspend fun pairApprove(requestId: String): Result<PairCandidateApproveResult> =
                    loopbackApi.pairApprove(requestId)

                override suspend fun pairDeny(requestId: String, reason: String): Result<JSONObject> =
                    loopbackApi.pairDeny(requestId, reason = reason)

                override suspend fun pairCancel(reason: String): Result<PairStatus> =
                    loopbackApi.pairCancel(reason)

                override suspend fun onLinkedSuccess() {
                    refresh()
                    refreshPairStatus()
                }
            },
        )
    }
    val linkDeviceInitialCode = MutableStateFlow("")
    val pendingLocalMigration = MutableStateFlow<PendingLocalMigration?>(null)
    val entries = MutableStateFlow<List<Entry>>(emptyList())
    val error = MutableStateFlow<String?>(null)
    val query = MutableStateFlow("")
    val searchScope = MutableStateFlow(SearchScope.Top)
    val recentSearches = MutableStateFlow<List<String>>(emptyList())
    val ytmSearch = MutableStateFlow(YtmSearchResult(""))
    val ytmSearchBusy = MutableStateFlow(false)
    val global = MutableStateFlow(GlobalSearch())

    private val prefsFile = AtomicFile(File(dataDir, "ui-prefs.json"))
    val currentRoom = MutableStateFlow(RoomNav.savedRoom(readUiPrefsJson()?.optString("room")))

    /** The open tab of each room, by index into [RoomNav.tabs]; rooms start on their first tab. */
    val roomTabs = MutableStateFlow<Map<Room, Int>>(emptyMap())
    val shareImportMode = MutableStateFlow(loadShareImportMode())
    val podcastImportFormat = MutableStateFlow(loadPodcastImportFormat())
    val navbarStyleName = MutableStateFlow(loadNavbarStyleName())
    val pendulumOnRight = MutableStateFlow(loadPendulumOnRight())
    val autoAcquireBanner = MutableStateFlow<AutoAcquireBanner?>(null)
    /** Watch › My list's kind; null shows every kind. */
    val libraryTab = MutableStateFlow<LibrarySubTab?>(null)
    val watchFilter = MutableStateFlow(WatchFilter.All)
    val watchSavedOnly = MutableStateFlow(false)
    val listenTab = MutableStateFlow(ListenTab.ForYou)
    val listenSavedOnly = MutableStateFlow(false)
    val listenTrackFilter = MutableStateFlow("")
    val listenTrackSort = MutableStateFlow(TrackSort.LibraryOrder)
    val listenSortAsc = MutableStateFlow(true)
    val settingsWorkspaceName = MutableStateFlow("Streaming")
    val soulseekQualityFilter = MutableStateFlow(SoulseekQualityFilter.All)
    val soulseekOpenSlotsOnly = MutableStateFlow(false)
    val soulseekSortOrder = MutableStateFlow(SoulseekSortOrder.BestMatch)

    fun setWatchFilter(next: WatchFilter) {
        if (watchFilter.value != next) {
            watchFilter.value = next
            clearWatchCatalogGenre()
        }
    }
    private var lastNonSearchRoom: Room = currentRoom.value.takeUnless { it == Room.Search } ?: RoomNav.DEFAULT_ROOM
    private val navStack = MutableStateFlow<List<Screen>>(listOf(Screen.Main))
    val screen: StateFlow<Screen> = navStack
        .map { it.lastOrNull() ?: Screen.Main }
        .stateIn(scope, SharingStarted.Eagerly, Screen.Main)

    // Each rebuild keeps the previous catalog's unchanged tiles, so screens compare catalog lists by identity.
    val catalog: StateFlow<LibraryCatalog> = entries
        .runningFold(LibraryCatalog.Empty) { previous, list -> LibraryCatalog.build(list, previous) }
        .stateIn(scope, SharingStarted.Eagerly, LibraryCatalog.Empty)

    val cast = MutableStateFlow(CastStatus())
    val castReconnecting = MutableStateFlow(false)
    val lastCastSession = MutableStateFlow<CastSession?>(null)
    val pendingCast = MutableStateFlow<PendingCast?>(null)
    val lanTvDevices = MutableStateFlow<List<LanTvCastDevice>>(emptyList())
    val lanTvSession = MutableStateFlow<LanTvCastSession?>(null)
    val lanTvPreviews = MutableStateFlow<Map<String, LanTvCastSession>>(emptyMap())
    private var stopLanTvDiscovery: (() -> Unit)? = null
    private var lastLanTvDiscoveryStartMs: Long = 0L
    val chromecastDevices = MutableStateFlow<List<ChromecastDevice>>(emptyList())
    val chromecastStatus = MutableStateFlow(ChromecastStatus())
    val chromecastScanning = MutableStateFlow(false)
    val chromecastBusy = MutableStateFlow(false)
    val chromecastStatusText = MutableStateFlow<String?>(null)
    val chromecastError = MutableStateFlow<String?>(null)
    private var chromecastPollJob: Job? = null
    private var lanTvPollJob: Job? = null
    private var lanTvStartJob: Job? = null
    val lanTvOrigin = MutableStateFlow<LanTvOrigin?>(null)

    /** Failed status reads from the connected LAN TV; the remote bar says when it stops answering. */
    val lanTvReach = MutableStateFlow(LanTvReach())

    private fun recordLanTvRead(deviceId: String, ok: Boolean) = lanTvReach.update { it.read(deviceId, ok) }

    private var lastChromecastScanMs: Long = 0L
    private var castPresearchTarget: ExternalCastTarget? = null
    private var castPresearchDeferred: Deferred<Result<ExternalSearchResult>>? = null
    private var lastCastEntry: Entry? = null
    val selectedCastReceiver = MutableStateFlow<CastReceiver?>(null)
    private var stickyCastReceiverId: String? = null
    private var castReconnectJob: Job? = null
    private var castReconnectUntilMs: Long = 0L
    private val castReconnectWindowMs = 5 * 60_000L
    private var pauseOnLoadUntilMs: Long = 0L
    private var pauseOnLoadSent: Boolean = false
    private var workerSuspended: Boolean = false
    val showTvsDialog = MutableStateFlow(false)
    val showAddSheet = MutableStateFlow(false)
    val showMusicPlayer = MutableStateFlow(false)
    val peekTarget = MutableStateFlow<PeekTarget?>(null)
    val trackMenuTarget = MutableStateFlow<TrackMenuTarget?>(null)
    val cinemaDetailItem = MutableStateFlow<CinemaDiscoverItem?>(null)
    private val cinemaDetailStack = ArrayDeque<CinemaDiscoverItem>()
    val catalogSessionSeed: Long = Random.nextLong()
    private data class SimilarCacheEntry(
        val genreKey: String,
        val items: List<CatalogBrowseItem>,
    )
    private val similarCacheLock = Any()
    private val similarTitlesCache = object : LinkedHashMap<String, SimilarCacheEntry>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, SimilarCacheEntry>?): Boolean = size > 64
    }
    private val similarBrowseCache = object : LinkedHashMap<SimilarTitlesLogic.SimilarQuerySpec, List<CatalogBrowseItem>>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<SimilarTitlesLogic.SimilarQuerySpec, List<CatalogBrowseItem>>?): Boolean = size > 64
    }
    val showTonightsPick = MutableStateFlow(false)
    val addSheet = MutableStateFlow(AddSheetState())

    fun openMusicPlayer() {
        showMusicPlayer.value = true
    }

    fun closeMusicPlayer() {
        showMusicPlayer.value = false
    }

    fun openPeek(target: PeekTarget) {
        peekTarget.value = target
    }

    fun closePeek() {
        peekTarget.value = null
    }

    fun openTrackMenu(target: TrackMenuTarget) {
        trackMenuTarget.value = target
    }

    fun closeTrackMenu() {
        trackMenuTarget.value = null
    }
    val searchAutoFocus = MutableStateFlow(false)
    val notice = MutableStateFlow<String?>(null)

    fun dismissNotice(expected: String? = null): Boolean =
        dismissNoticeState(notice, expected)
    val streamingSaveJobs = MutableStateFlow<Map<String, String>>(emptyMap())
    val streamingSubmittingKeys = MutableStateFlow<Set<String>>(emptySet())
    val streamingSavedKeys = MutableStateFlow<Set<String>>(emptySet())
    val downloads = MutableStateFlow<Map<String, DownloadProgress>>(emptyMap())
    private val downloadJobs = ConcurrentHashMap<String, Job>()

    /** Everything the user asked to keep on this device, with how much of each is held now. */
    val pinnedItems = MutableStateFlow<List<PinnedItem>>(emptyList())
    private val linkAnswer = LinkAnswer(dataDir)
    private val historyFile = AtomicFile(File(dataDir, "watch-history.json"))
    val watchHistory = MutableStateFlow(loadWatchHistory())
    private val likedSongsStore = SongCollectionFileStore(File(dataDir, "liked-songs.json"))
    val likedSongs = MutableStateFlow(likedSongsStore.load())
    private val favoriteArtistsStore = FavoriteArtistFileStore(File(dataDir, "favorite-artists.json"))
    val favoriteArtists = MutableStateFlow(favoriteArtistsStore.load())
    val includeFollowedArtistsInLiked = MutableStateFlow(loadIncludeFollowedArtistsInLiked())
    private val recentSongsStore = SongCollectionFileStore(File(dataDir, "recent-songs.json"))
    val recentSongs = MutableStateFlow(recentSongsStore.load())
    private var lastRecordedRecentTrackId: String = ""
    val onboardingCompleted = MutableStateFlow(
        loadOnboardingCompleted() || settings.value.hasSources || watchHistory.value.isNotEmpty() || vaultStatus.value.configured,
    )
    private val historyWrites = Channel<SealedSnapshot<Map<String, WatchProgress>>>(Channel.CONFLATED)

    /**
     * Furthest positions while a vault is set up, kept in the sealed file. The account carries the resume point
     * only, so this is their one durable copy. All disk work for it runs on [furthestIo] in order.
     */
    private val sealedFurthest = SealedFile.furthest(dataDir)
    private var furthestWhole = false
    private val furthestStore = SealedFurthestStore(write = { sealedFurthest.save(it, furthestWhole) })
    private val sealedHistory = SealedFile.watchHistory(dataDir)
    private val sealedRecentWatches = SealedFile.recentWatches(dataDir)

    /** True while memory holds all that the sealed file holds; until then a write merges and never replaces. */
    @Volatile private var historyWhole = false
    @Volatile private var recentWatchesWhole = false
    private val furthestIo = Dispatchers.IO.limitedParallelism(1)
    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private val personalStateIo = Dispatchers.IO.limitedParallelism(1)
    private val furthestWrites = Channel<Unit>(Channel.CONFLATED)
    private val accountSyncTriggers = Channel<Unit>(Channel.CONFLATED)
    private val lastWatchSyncAt = ConcurrentHashMap<String, Long>()
    private var lastMusicSyncAt = 0L
    private var lastMusicSyncTrackKey = ""
    private val appliedAccessKeyIds: MutableSet<String> = ConcurrentHashMap.newKeySet()
    @Volatile private var applyingRemoteSync = false

    val loopbackApi = LoopbackApi { status.value?.apiUrl }
    val acquireJobs = MutableStateFlow<List<AcquireJob>>(emptyList())
    val plugins = MutableStateFlow<List<PluginInfo>>(emptyList())
    val selectedSources = MutableStateFlow(SearchSource.entries.toSet())
    val sourceSearch = MutableStateFlow(SourceSearchState())
    val soulseekSearch = MutableStateFlow(SoulseekSearchState())
    val recentSoulseekSearches = MutableStateFlow<List<String>>(emptyList())
    private val visitedShelvesFile = AtomicFile(File(dataDir, "visited-shelves.json"))
    val visitedShelves = MutableStateFlow(loadVisitedShelves())
    private val syncedAlbumArtUrls = java.util.concurrent.ConcurrentHashMap<String, String>()
    /** Account album-art records already written to the art cache, by record key, as artist, album and URL. */
    private val mergedRemoteAlbumArt = java.util.concurrent.ConcurrentHashMap<String, String>()
    /** Account syncs can overlap, so their album-art merges run one at a time: each record then matches its file. */
    private val albumArtIo = Dispatchers.IO.limitedParallelism(1)
    val shelfState = MutableStateFlow(ShelfBrowserState())
    val soulseekSettings = MutableStateFlow(SoulseekPeerSettings())
    val soulseekBusy = MutableStateFlow(false)
    val soulseekError = MutableStateFlow<String?>(null)
    val soulseekMessage = MutableStateFlow<String?>(null)
    private val _metaSourcesState = MutableStateFlow(MetaSourcesState())
    val metaSourcesState: StateFlow<MetaSourcesState> = _metaSourcesState.asStateFlow()
    val metaBusy = MutableStateFlow(false)
    val metaError = MutableStateFlow<String?>(null)
    val metaMessage = MutableStateFlow<String?>(null)
    val discoverCreators = MutableStateFlow<List<DiscoverCreator>>(emptyList())
    /** The followed-creator list is being fetched, or has been fetched once ([FollowsLoad]). */
    val discoverCreatorsLoading = MutableStateFlow(false)
    val discoverCreatorsLoaded = MutableStateFlow(false)

    /** The one list of followed channels (native and external); every surface that shows follows reads it. */
    val followedChannels: StateFlow<List<FollowedChannel>> = combine(settings, status, discoverCreators) { s, st, c ->
        FollowedChannels.of(s, st, c)
    }.stateIn(scope, SharingStarted.Eagerly, FollowedChannels.of(settings.value, status.value, discoverCreators.value))
    val discoverFeed = MutableStateFlow(DiscoverFeed())
    val discoverBrowse = MutableStateFlow<DiscoverBrowseResult?>(null)
    val discoverLoading = MutableStateFlow(false)
    val discoverFollowBusy = MutableStateFlow(false)
    val discoverError = MutableStateFlow<String?>(null)
    val discoverSourceFilter = MutableStateFlow("")
    val discoverCreatorFilter = MutableStateFlow("")
    val discoverActiveTopic = MutableStateFlow<String?>(null)
    val discoverSubmittingIds = MutableStateFlow<Set<String>>(emptySet())
    /** Saves started on the external video page, keyed by [externalSaveKey] of the watch id. */
    val externalSaves = MutableStateFlow(ExternalSaves())
    val creatorsShelfResults = MutableStateFlow<Map<String, DiscoverBrowseResult>>(emptyMap())
    val creatorsShelvesLoading = MutableStateFlow(false)
    val creatorsShelvesError = MutableStateFlow<String?>(null)
    val creatorsTopicFilter = MutableStateFlow("")

    // LUMEN v4.4 Discover tabs, typeahead creator finder, music discovery, cinema discovery, and full-length streaming
    val discoverTab = MutableStateFlow(DiscoverTab.All)
    val creatorSuggestions = MutableStateFlow<List<CreatorSuggestion>>(emptyList())
    val creatorSuggestBusy = MutableStateFlow(false)
    val musicDiscoverMood = MutableStateFlow("featured")
    val musicDiscoverQuery = MutableStateFlow("")
    val musicDiscoverData = MutableStateFlow<MusicDiscoverData?>(null)
    val musicDiscoverLoading = MutableStateFlow(false)
    val musicDiscoverError = MutableStateFlow<String?>(null)
    val selectedSuggestedArtist = MutableStateFlow<SuggestedArtist?>(null)
    val cinemaDiscoverGenre = MutableStateFlow("Popular")
    val cinemaDiscoverData = MutableStateFlow<CinemaDiscoverData?>(null)
    val cinemaDiscoverLoading = MutableStateFlow(false)
    val cinemaDiscoverError = MutableStateFlow<String?>(null)
    val featuredCreators = MutableStateFlow<List<CreatorSuggestion>>(emptyList())
    val featuredCreatorsLoading = MutableStateFlow(false)
    val externalVideos = MutableStateFlow<List<ExternalVideoPick>>(emptyList())
    val externalVideosTopic = MutableStateFlow("Featured")
    val externalVideosLoading = MutableStateFlow(false)

    // Grayjay-style External Video Watch & Creator Channel (/v1/discover/watch, /v1/discover/channel)
    private val _externalVideoWatch = MutableStateFlow<DiscoverWatchResult?>(null)
    val externalVideoWatch: StateFlow<DiscoverWatchResult?> = _externalVideoWatch.asStateFlow()
    private val _externalVideoLoading = MutableStateFlow(false)
    val externalVideoLoading: StateFlow<Boolean> = _externalVideoLoading.asStateFlow()
    private val _externalVideoError = MutableStateFlow<String?>(null)
    val externalVideoError: StateFlow<String?> = _externalVideoError.asStateFlow()
    private val _externalVideoQuality = MutableStateFlow<String?>(null)
    val externalVideoQuality: StateFlow<String?> = _externalVideoQuality.asStateFlow()

    private val _creatorChannel = MutableStateFlow<DiscoverChannelResult?>(null)
    val creatorChannel: StateFlow<DiscoverChannelResult?> = _creatorChannel.asStateFlow()
    private val _creatorChannelLoading = MutableStateFlow(false)
    val creatorChannelLoading: StateFlow<Boolean> = _creatorChannelLoading.asStateFlow()
    private val _creatorChannelLoadingMore = MutableStateFlow(false)
    val creatorChannelLoadingMore: StateFlow<Boolean> = _creatorChannelLoadingMore.asStateFlow()
    private val _creatorChannelTab = MutableStateFlow("videos")
    val creatorChannelTab: StateFlow<String> = _creatorChannelTab.asStateFlow()
    private val _creatorChannelError = MutableStateFlow<String?>(null)
    val creatorChannelError: StateFlow<String?> = _creatorChannelError.asStateFlow()

    private val _searchExternalVideos = MutableStateFlow<List<DiscoverItem>>(emptyList())
    val searchExternalVideos: StateFlow<List<DiscoverItem>> = _searchExternalVideos.asStateFlow()
    private val _searchExternalCreators = MutableStateFlow<List<CreatorSuggestion>>(emptyList())
    val searchExternalCreators: StateFlow<List<CreatorSuggestion>> = _searchExternalCreators.asStateFlow()
    private val _searchExternalVideosBusy = MutableStateFlow(false)
    val searchExternalVideosBusy: StateFlow<Boolean> = _searchExternalVideosBusy.asStateFlow()

    // Embedded MediaStorm & External Streaming (/v1/external/* and /v1/catalog/*)
    val externalConfig = MutableStateFlow<ExternalStreamingConfig?>(null)
    val externalConfigBusy = MutableStateFlow(false)
    val externalConfigError = MutableStateFlow<String?>(null)
    val externalConfigMessage = MutableStateFlow<String?>(null)
    val externalTestBusy = MutableStateFlow(false)
    val externalTestResult = MutableStateFlow<Pair<String, ExternalTestResult>?>(null)
    val externalSearchState = MutableStateFlow(ExternalSearchState())
    val unifiedExternalSearch = MutableStateFlow(UnifiedExternalSearchState())
    val externalPlayBusy = MutableStateFlow(false)
    val activeExternalPlayback = MutableStateFlow<ActiveExternalPlayback?>(null)
    val externalSaveBusy = MutableStateFlow(false)
    val catalogSearch = MutableStateFlow(CatalogSearchState())

    // Curated catalog discovery shelves, genre filtering, shelf browse, and unified recently watched
    private val _homeCatalogShelves = MutableStateFlow<List<CatalogShelf>>(emptyList())
    val homeCatalogShelves: StateFlow<List<CatalogShelf>> = _homeCatalogShelves.asStateFlow()
    private val _watchMovieShelves = MutableStateFlow<List<CatalogShelf>>(emptyList())
    val watchMovieShelves: StateFlow<List<CatalogShelf>> = _watchMovieShelves.asStateFlow()
    private val _watchSeriesShelves = MutableStateFlow<List<CatalogShelf>>(emptyList())
    val watchSeriesShelves: StateFlow<List<CatalogShelf>> = _watchSeriesShelves.asStateFlow()
    private val _becauseYouWatchedShelves = MutableStateFlow<List<CatalogShelf>>(emptyList())
    val becauseYouWatchedShelves: StateFlow<List<CatalogShelf>> = _becauseYouWatchedShelves.asStateFlow()
    private val _recentWatches = MutableStateFlow<List<RecentWatchEntry>>(emptyList())
    val recentWatches: StateFlow<List<RecentWatchEntry>> = _recentWatches.asStateFlow()
    private val _watchCatalogGenre = MutableStateFlow("")
    val watchCatalogGenre: StateFlow<String> = _watchCatalogGenre.asStateFlow()
    private val _watchCatalogGridItems = MutableStateFlow<List<CatalogBrowseItem>>(emptyList())
    val watchCatalogGridItems: StateFlow<List<CatalogBrowseItem>> = _watchCatalogGridItems.asStateFlow()
    private val _watchCatalogGridBusy = MutableStateFlow(false)
    val watchCatalogGridBusy: StateFlow<Boolean> = _watchCatalogGridBusy.asStateFlow()
    private val _watchCatalogGridLoadingMore = MutableStateFlow(false)
    val watchCatalogGridLoadingMore: StateFlow<Boolean> = _watchCatalogGridLoadingMore.asStateFlow()
    private val _watchCatalogGridHasMore = MutableStateFlow(true)
    val watchCatalogGridHasMore: StateFlow<Boolean> = _watchCatalogGridHasMore.asStateFlow()
    private val _catalogShelfBrowse = MutableStateFlow(CatalogShelfBrowseState())
    val catalogShelfBrowse: StateFlow<CatalogShelfBrowseState> = _catalogShelfBrowse.asStateFlow()

    @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
    private val recentWatchIo = Dispatchers.IO.limitedParallelism(1)
    private val recentWatchesFile = AtomicFile(File(dataDir, "recent-watches.json"))
    private val recentWatchWrites = Channel<SealedSnapshot<List<RecentWatchEntry>>>(Channel.CONFLATED)
    private val enrichedGenreImdbIds: MutableSet<String> = ConcurrentHashMap.newKeySet()
    private var homeCatalogShelvesJob: Job? = null
    private var watchMovieShelvesJob: Job? = null
    private var watchSeriesShelvesJob: Job? = null
    private var becauseYouWatchedJob: Job? = null
    private var watchCatalogGridJob: Job? = null
    private var watchCatalogGridMoreJob: Job? = null
    private var catalogShelfBrowseJob: Job? = null
    private var catalogShelfBrowseMoreJob: Job? = null
    private var watchCatalogGridType: String = "movie"
    private var watchCatalogGridNextSkip: Int = 0
    private var lastRecentWatchPersistAt: Long = 0L

    // Hoisted video player session (persists across Fullscreen <-> Mini <-> OS PiP)
    val activeVideo = MutableStateFlow<ActiveVideo?>(null)
    val videoMode = MutableStateFlow(VideoDisplayMode.Closed)
    val isVideoPlaying = MutableStateFlow(false)
    val videoPlaying: StateFlow<Boolean> get() = isVideoPlaying
    val videoPositionMs = MutableStateFlow(0L)
    val videoDurationMs = MutableStateFlow(0L)
    val videoBuffering = MutableStateFlow(false)
    val videoAspectRatio = MutableStateFlow(16f / 9f)
    val videoSourceRect = MutableStateFlow<Rect?>(null)
    val videoRecovery = MutableStateFlow(VideoRecoveryState())
    private val _videoQueue = MutableStateFlow(VideoQueueState())
    val videoQueue: StateFlow<VideoQueueState> = _videoQueue.asStateFlow()
    private val nextVideoPlaybackId = AtomicLong(1L)
    private var videoPrewarmJob: Job? = null
    private var seriesQueuePopulateJob: Job? = null
    private var videoRecoveryJob: Job? = null
    private val watchedDiscoverUrls = LinkedHashSet<String>()
    private var p2pRetryAttempt: Int = 0
    private var lastPrewarmedQueueKey: String? = null
    private var prePipMode: VideoDisplayMode = VideoDisplayMode.Fullscreen
    @Volatile private var videoControlBridge: VideoControlBridge? = null
    @Volatile private var musicSessionActive: Boolean = false

    private var identifyJob: Job? = null
    private var autoAcquireBannerJob: Job? = null
    private var sourceSearchJob: Job? = null
    private var soulseekSearchJob: Job? = null
    @Volatile private var soulseekSessionWarm = false
    private var shelfJob: Job? = null
    private var discoverFeedJob: Job? = null
    private var discoverBrowseJob: Job? = null
    private var creatorsShelvesJob: Job? = null
    private var creatorsShelvesLoadedAtMs: Long = 0L
    private var creatorSuggestJob: Job? = null
    private var ytmSearchJob: Job? = null
    private var ytmSearchSeq: Long = 0L
    private var musicDiscoverJob: Job? = null
    private var cinemaDiscoverJob: Job? = null
    private var externalVideosJob: Job? = null
    private var externalVideoWatchJob: Job? = null
    private var creatorChannelJob: Job? = null
    private var searchExternalVideosJob: Job? = null
    private var externalVideoRequestUrl: String = ""
    private var creatorChannelRequestKey: String = ""
    private var searchExternalVideosQuery: String = ""
    private var radioStartJob: Job? = null
    private var radioBackgroundJob: Job? = null
    val tasteFeedbackStore = TasteFeedbackStore(dataDir)
    val globalRadioLoading = MutableStateFlow(false)
    val globalRadioSubtitle = MutableStateFlow("Endless new songs matched to your taste")
    private val recentGlobalRadioSeeds = ArrayDeque<String>()
    private val globalRadioSessionVideoIds = LinkedHashSet<String>()
    private val globalRadioSessionSignatures = LinkedHashSet<String>()
    private var externalPlayJob: Job? = null
    private var externalSourcesJob: Job? = null
    private var unifiedExternalSearchJob: Job? = null
    private var catalogSearchJob: Job? = null
    private var catalogSearchSeq: Long = 0L
    /** How long each half of a catalog search may take; tests shorten it. */
    internal var catalogSearchLimitMs: Long = CATALOG_SEARCH_LIMIT_MS

    /** The latest catalog search's requests; Retry listens to them again instead of asking twice. */
    private val catalogSearchRequests = CatalogSearchRequests(scope) { type, query ->
        loopbackApi.browseCatalog(type = type, list = "top", query = query, readTimeoutMs = CATALOG_SEARCH_READ_TIMEOUT_MS)
    }
    private var catalogRefreshBurstJob: Job? = null
    private val cinemaDiscoverCache = ConcurrentHashMap<String, CinemaDiscoverData>()
    private var featuredCreatorsLoaded = false
    private var previousActiveJobIds: Set<String> = emptySet()
    private val jobLists = JobListOrder()
    private var seenDoneJobIds: Set<String> = emptySet()
    private var seenDoneJobIdsSeeded = false
    private var lastLoadedApiUrl: String? = null

    val previewPlayer: MusicPreviewPlayer = MusicPreviewPlayer(
        onStartingPreview = {
            if (musicState.value.playing) {
                music.pauseForVideo()
            }
        },
    )

    val music: MusicPlayerController = MusicPlayerController(
        context = app,
        scope = scope,
        dataDir = dataDir,
        vaultConfigured = { vaultStatus.value.configured },
        vaultLocked = { vaultStatus.value.configured && vaultStatus.value.locked },
        resolveStreamUrl = { entry -> resolveEntry(entry, forMusic = true) },
        prefetchLibraryTrack = { entry -> prefetchLibraryMusicEntry(entry) },
        fetchAutoplayTracks = { seed, excludeVideoIds ->
            buildAutoplayRadioBatch(seed, excludeVideoIds)
        },
        onStartingMusic = {
            previewPlayer.stop()
            musicSessionActive = true
            // Rule 4: Starting music while a video is open closes the video (keeping its place under Keep playing).
            if (activeVideo.value != null || screen.value is Screen.Play) {
                closeVideo()
            }
        },
        onPlaybackActiveChanged = { active ->
            if (active) {
                musicSessionActive = true
            } else if (!music.state.value.hasQueue) {
                musicSessionActive = false
            }
            setPlayerActive(active || activeVideo.value != null || screen.value is Screen.Play)
            applyBackgroundPolicy()
        },
        onStatePersisted = { snapshot ->
            recordRecentFromSnapshot(snapshot)
            syncMusicStateToAccount(snapshot)
        },
        onTrackFeedback = { track, kind ->
            handleMusicTrackFeedback(track, kind)
        },
        online = ::isOnline,
        refreshLibrary = { refreshes.trySend(Unit) },
        onNotice = { if (it != null) notice.value = it else dismissNotice(expected = NONE_LEFT) },
    )
    val musicState: StateFlow<MusicState> = music.state

    private fun recordRecentFromSnapshot(snapshot: MusicState) {
        val track = snapshot.currentTrack ?: return
        if (!snapshot.playing && snapshot.positionMs <= 0L) return
        if (snapshot.sourceLabel == GLOBAL_RADIO_SOURCE_LABEL) {
            recordGlobalRadioPlayed(track)
        }
        val record = SavedSongRecord.fromTrackItem(track) ?: return
        if (record.id == lastRecordedRecentTrackId) return
        lastRecordedRecentTrackId = record.id
        val updated = SongCollectionReducer.recordRecent(recentSongs.value, record)
        recentSongs.value = updated
        refreshGlobalRadioSubtitle()
        scope.launch(Dispatchers.IO) {
            recentSongsStore.save(updated)
        }
    }

    fun isSongLiked(id: String): Boolean =
        id.isNotBlank() && catalog.value.isLiked(likedSongs.value, id)

    /** Main-thread mutations publish immediately; each file commits in submission order. */
    private inner class OrderedSave<T>(private val save: (List<T>) -> Unit) {
        private var last: Job? = null

        fun submit(updated: List<T>) {
            val previous = last
            last = scope.launch(Dispatchers.IO) {
                previous?.join()
                save(updated)
            }
        }
    }

    private val likeSaves = OrderedSave(likedSongsStore::save)
    private val followSaves = OrderedSave(favoriteArtistsStore::save)

    private fun setLikedSongs(updated: List<SavedSongRecord>) {
        likeSaves.submit(updated)
        likedSongs.value = updated
    }

    private fun setFavoriteArtists(updated: List<FavoriteArtistRecord>) {
        followSaves.submit(updated)
        favoriteArtists.value = updated
    }

    fun toggleLikeSong(record: SavedSongRecord): Boolean {
        val current = likedSongs.value
        if (record.id.startsWith("key:") && isSongLiked(record.id)) {
            setLikedSongs(SongCollectionReducer.setLiked(current, listOf(record), false, catalog.value))
            return false
        }
        val (updated, nowLiked) = SongCollectionReducer.toggleLiked(current, record)
        setLikedSongs(updated)
        return nowLiked
    }

    /** Likes or unlikes every track at once: one list update and one file write, so no like races another save. */
    fun setTracksLiked(tracks: List<TrackItem>, liked: Boolean) {
        val before = likedSongs.value
        val records = tracks.mapNotNull(SavedSongRecord::fromTrackItem)
        val updated = SongCollectionReducer.setLiked(before, records, liked, catalog.value)
        if (updated === before) return
        setLikedSongs(updated)
        val newlyLiked = if (liked) {
            val library = catalog.value
            val had = library.likedIds(before)
            tracks.filter { track ->
                track.title.isNotBlank() && library.addLikeId(had, canonicalSongId(track.title, track.artist, track.key, track.externalVideoId))
            }
        } else {
            emptyList()
        }
        if (newlyLiked.isEmpty()) return
        scope.launch(Dispatchers.IO) {
            newlyLiked.forEach { tasteFeedbackStore.recordFeedback(it, TrackFeedbackKind.Liked) }
            refreshGlobalRadioSubtitle()
        }
    }

    fun restoreLikedSong(record: SavedSongRecord) {
        if (isSongLiked(record.id)) return
        setLikedSongs(SongCollectionReducer.restoreLiked(likedSongs.value, record))
    }

    fun toggleLikeTrack(track: TrackItem): Boolean {
        val record = SavedSongRecord.fromTrackItem(track) ?: return false
        val likedNow = toggleLikeSong(record)
        if (likedNow) {
            scope.launch(Dispatchers.IO) {
                tasteFeedbackStore.recordFeedback(track, TrackFeedbackKind.Liked)
                refreshGlobalRadioSubtitle()
            }
        }
        return likedNow
    }

    fun toggleLikeTrackRow(row: TrackRow): Boolean {
        val record = SavedSongRecord.fromTrackRow(row) ?: return false
        return toggleLikeSong(record)
    }

    fun toggleLikeYtmSong(song: YtmSongItem, fallbackArtist: String = ""): Boolean {
        val record = SavedSongRecord.fromYtmSong(song, fallbackArtist) ?: return false
        return toggleLikeSong(record)
    }

    fun toggleLikeSuggestedSong(song: SuggestedSong): Boolean {
        val record = SavedSongRecord.fromSuggestedSong(song) ?: return false
        return toggleLikeSong(record)
    }

    fun toggleFavoriteArtist(
        source: FollowSource,
        browseId: String,
        name: String,
        artUrl: String = "",
        subscribers: String = "",
        songs: List<YtmSongItem> = emptyList(),
    ): Boolean {
        val cleanName = name.trim()
        if (cleanName.isEmpty()) return false
        val savedSongs = if (source == FollowSource.Library) {
            val libraryArtist = catalog.value.libraryArtist(cleanName)
            if (libraryArtist == null && !FavoriteArtistReducer.isFavorited(favoriteArtists.value, "", cleanName, source)) {
                return false
            }
            libraryArtist?.tracks.orEmpty().mapNotNull { SavedSongRecord.fromTrackRow(it) }.distinctBy { it.id }
        } else {
            songs.mapNotNull { SavedSongRecord.fromYtmSong(it, fallbackArtist = cleanName) }.distinctBy { it.id }
                .take(BACKFILLED_ARTIST_SONG_LIMIT)
        }
        val record = FavoriteArtistRecord(
            browseId = browseId.trim(),
            name = cleanName,
            artUrl = artUrl.trim(),
            subscribers = subscribers.trim(),
            songs = savedSongs,
            source = source,
        )
        val (updated, nowFavorited) = FavoriteArtistReducer.toggleFavorite(favoriteArtists.value, record)
        setFavoriteArtists(updated)
        if (nowFavorited && source == FollowSource.External && savedSongs.size < 10) {
            // Backfill the artist's full discography so "Include followed artists" in Liked Songs has all tracks.
            scope.launch {
                val page = ExternalDiscoveryApi.loadYtmArtist(
                    browseId = record.browseId,
                    artistName = cleanName,
                ) ?: return@launch
                val fullSongs = if (page.songsBrowseId.isNotBlank()) {
                    ExternalDiscoveryApi.loadYtmArtistAllSongs(
                        songsBrowseId = page.songsBrowseId,
                        songsBrowseParams = page.songsBrowseParams,
                        artistName = page.name.ifBlank { cleanName },
                        artistBrowseId = page.browseId,
                    ).ifEmpty { page.topSongs }
                } else {
                    page.topSongs
                }
                if (fullSongs.isNotEmpty()) {
                    updateFavoriteArtistDiscography(
                        browseId = record.browseId.ifBlank { page.browseId },
                        name = page.name.ifBlank { cleanName },
                        songs = fullSongs,
                        artUrl = page.artUrl.ifBlank { artUrl },
                        subscribers = page.monthlyListeners.ifBlank { subscribers },
                    )
                }
            }
        }
        return nowFavorited
    }

    fun updateFavoriteArtistDiscography(
        browseId: String,
        name: String,
        songs: List<YtmSongItem>,
        artUrl: String = "",
        subscribers: String = "",
    ) {
        if (!FavoriteArtistReducer.isFavorited(favoriteArtists.value, browseId, name, FollowSource.External)) return
        val savedSongs = songs.mapNotNull { SavedSongRecord.fromYtmSong(it, fallbackArtist = name) }
        val updated = FavoriteArtistReducer.updateArtistMetadata(
            current = favoriteArtists.value,
            browseId = browseId,
            name = name,
            songs = savedSongs,
            artUrl = artUrl,
            subscribers = subscribers,
        )
        if (updated !== favoriteArtists.value) setFavoriteArtists(updated)
    }

    fun setIncludeFollowedArtistsInLiked(include: Boolean) {
        if (includeFollowedArtistsInLiked.value == include) return
        includeFollowedArtistsInLiked.value = include
        saveUiPrefs(includeFollowed = include)
    }

    fun playSavedSongsList(
        songs: List<SavedSongRecord>,
        startIndex: Int = 0,
        sourceLabel: String = "Liked Songs",
        shuffleOn: Boolean? = null,
    ) {
        if (songs.isEmpty()) return
        val currentCatalog = catalog.value
        val distinct = currentCatalog.distinctSongs(songs)
        val index = if (distinct.size == songs.size || startIndex !in songs.indices) startIndex else {
            val selected = currentCatalog.songIdentity(songs[startIndex].id)
            distinct.indexOfFirst { currentCatalog.songIdentity(it.id) == selected }
        }
        val items = distinct.map { it.toPlayableTrackItem(currentCatalog) }
        music.playTrackList(items, index, sourceLabel, shuffleOn = shuffleOn)
    }

    fun playSuggestedSongsList(
        songs: List<SuggestedSong>,
        startIndex: Int = 0,
        sourceLabel: String = "Quick Picks",
        shuffleOn: Boolean? = null,
    ) {
        if (songs.isEmpty()) return
        val records = songs.mapNotNull { SavedSongRecord.fromSuggestedSong(it) }
        playSavedSongsList(records, startIndex = startIndex, sourceLabel = sourceLabel, shuffleOn = shuffleOn)
    }

    private fun readUiPrefsJson(): JSONObject? = runCatching {
        JSONObject(prefsFile.openRead().bufferedReader().use { it.readText() })
    }.getOrNull()

    /** Jumps directly to Search pre-scoped to Music with keyboard auto-focus. */
    fun openMusicSearch() {
        selectRoom(Room.Search, focusSearch = true)
        searchScope.value = SearchScope.Music
    }

    /** Starts playing cached/saved library music tracks immediately (falling back to all library tracks). */
    fun playSavedLibraryMusic(shuffle: Boolean = true): Boolean {
        val allTracks = catalog.value.allTracks
        if (allTracks.isEmpty()) return false
        val saved = allTracks.filter { isSaved(it.entry) }
        val pool = saved.ifEmpty { allTracks }
        val label = if (saved.isNotEmpty()) "Saved on Device" else "Library Music"
        music.playTrackList(
            items = pool.map { it.toTrackItem() },
            startIndex = -1,
            sourceLabel = label,
            shuffleOn = shuffle,
        )
        return true
    }

    /** Shuffles Liked Songs (including followed artists when enabled), falling back to library music. */
    fun shuffleLikedMusic(): Boolean {
        val merged = FavoriteArtistReducer.mergeLikedWithFollowedArtists(
            likedSongs = likedSongs.value,
            favoriteArtists = favoriteArtists.value,
            includeFollowed = includeFollowedArtistsInLiked.value,
            catalog = catalog.value,
        )
        if (merged.isNotEmpty()) {
            playSavedSongsList(
                songs = merged,
                startIndex = -1,
                sourceLabel = "Liked Songs",
                shuffleOn = true,
            )
            return true
        }
        return playSavedLibraryMusic(shuffle = true)
    }

    fun handleAppShortcutAction(action: String): Boolean {
        return when (action) {
            SHORTCUT_ACTION_GLOBAL_RADIO -> {
                selectRoom(Room.Music)
                startGlobalRadio(freshMix = true)
                true
            }
            SHORTCUT_ACTION_LISTEN -> {
                selectRoom(Room.Music)
                true
            }
            SHORTCUT_ACTION_SHUFFLE_LIKED -> {
                selectRoom(Room.Music)
                if (!shuffleLikedMusic() && musicState.value.hasQueue) {
                    music.play()
                }
                true
            }
            SHORTCUT_ACTION_SEARCH_MUSIC -> {
                openMusicSearch()
                true
            }
            else -> false
        }
    }

    private fun loadShareImportMode(): ShareImportMode =
        ShareImportMode.fromId(readUiPrefsJson()?.optString("shareImportMode"))

    private fun loadPodcastImportFormat(): PodcastImportFormat =
        PodcastImportFormat.fromId(readUiPrefsJson()?.optString("podcastImportFormat"))

    private fun loadOnboardingCompleted(): Boolean =
        readUiPrefsJson()?.optBoolean("onboardingCompleted", false) == true

    private fun loadIncludeFollowedArtistsInLiked(): Boolean =
        readUiPrefsJson()?.optBoolean("includeFollowedArtistsInLiked", false) == true

    private fun loadNavbarStyleName(): String =
        readUiPrefsJson()?.optString("navbarStyle").orEmpty().ifBlank { "OpticalLoupe" }

    private fun loadPendulumOnRight(): Boolean =
        readUiPrefsJson()?.optBoolean("pendulumOnRight", false) == true

    private fun saveUiPrefs(
        room: Room = currentRoom.value,
        shareMode: ShareImportMode = shareImportMode.value,
        podcastFormat: PodcastImportFormat = podcastImportFormat.value,
        onboarding: Boolean = onboardingCompleted.value,
        includeFollowed: Boolean = includeFollowedArtistsInLiked.value,
        navbarStyle: String = navbarStyleName.value,
        pendulumRight: Boolean = pendulumOnRight.value,
    ) {
        scope.launch(Dispatchers.IO) {
            var stream: java.io.FileOutputStream? = null
            try {
                dataDir.mkdirs()
                val json = JSONObject()
                    .put("room", room.name)
                    .put("shareImportMode", shareMode.id)
                    .put("podcastImportFormat", podcastFormat.id)
                    .put("onboardingCompleted", onboarding)
                    .put("includeFollowedArtistsInLiked", includeFollowed)
                    .put("navbarStyle", navbarStyle)
                    .put("pendulumOnRight", pendulumRight)
                stream = prefsFile.startWrite()
                stream.write(json.toString().toByteArray(Charsets.UTF_8))
                prefsFile.finishWrite(stream)
            } catch (_: Exception) {
                stream?.let(prefsFile::failWrite)
            }
        }
    }

    fun beginNewChannelOnboarding() {
        if (onboardingBusy.value) return
        onboardingBusy.value = true
        onboardingError.value = null
        scope.launch {
            try {
                val draft = worker.generateRecoveryPhrase(wordCount = 12)
                if (draft.mnemonic.isBlank() || draft.words.size < 12) {
                    onboardingError.value = "Could not generate recovery phrase."
                } else {
                    _onboardingPhrase.value = draft
                }
            } catch (e: Exception) {
                onboardingError.value = e.message ?: "Could not generate recovery phrase."
            } finally {
                onboardingBusy.value = false
            }
        }
    }

    fun cancelNewChannelPhrase() {
        _onboardingPhrase.value = null
        onboardingError.value = null
        onboardingBusy.value = false
    }

    fun confirmNewChannelPhraseAndStart(activity: FragmentActivity?) {
        val draft = _onboardingPhrase.value ?: return
        if (onboardingBusy.value) return
        val phrase = draft.mnemonic
        val channelKey = draft.channelKey
        onboardingBusy.value = true
        onboardingError.value = null
        scope.launch {
            try {
                val base = settings.value
                val startSettings = base.copy(tracker = channelKey, mnemonic = phrase)
                val started = worker.start(startSettings, found = true)
                val finalChannel = channelKey.ifBlank { started.channel }
                runCatching { worker.claimDevice(mnemonic = phrase, alias = defaultDeviceName()) }
                val cleanSettings = base.copy(tracker = finalChannel, mnemonic = "")
                saveSettingsToDisk(cleanSettings)
                settings.value = cleanSettings
                _onboardingPhrase.value = null
                markOnboardingCompleted()
                refresh()
                if (activity != null && vaultKeychain.canAuthenticate()) {
                    enableBiometricVault(activity)
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                val msg = e.message ?: "Could not create channel."
                onboardingError.value = msg
                error.value = msg
            } finally {
                onboardingBusy.value = false
            }
        }
    }

    fun consumeAutoUnlockRequest() {
        autoUnlockRequested.value = false
    }

    /** With a vault, [moved] names the account keys whose plain copy may leave the file (see [forVaultDisk]). */
    private fun saveSettingsToDisk(
        next: Settings,
        vaultConfigured: Boolean = vaultStatus.value.configured,
        moved: Set<String> = emptySet(),
    ) {
        val clean = next.withoutMnemonic()
        (if (vaultConfigured) clean.forVaultDisk(Settings.load(dataDir), moved) else clean).save(dataDir)
    }

    private fun markOnboardingCompleted() {
        if (!onboardingCompleted.value) {
            onboardingCompleted.value = true
            saveUiPrefs(onboarding = true)
        }
    }

    fun setShareImportMode(mode: ShareImportMode) {
        if (shareImportMode.value == mode) return
        shareImportMode.value = mode
        saveUiPrefs(shareMode = mode)
    }

    fun setPodcastImportFormat(format: PodcastImportFormat) {
        if (podcastImportFormat.value == format) return
        podcastImportFormat.value = format
        saveUiPrefs(podcastFormat = format)
    }

    fun setNavbarStyleName(name: String) {
        if (navbarStyleName.value == name) return
        navbarStyleName.value = name
        saveUiPrefs(navbarStyle = name)
    }

    fun setPendulumOnRight(onRight: Boolean) {
        if (pendulumOnRight.value == onRight) return
        pendulumOnRight.value = onRight
        saveUiPrefs(pendulumRight = onRight)
    }

    private fun showAutoAcquireBanner(banner: AutoAcquireBanner) {
        autoAcquireBannerJob?.cancel()
        autoAcquireBanner.value = banner
        autoAcquireBannerJob = scope.launch {
            delay(8_000L)
            if (autoAcquireBanner.value?.jobId == banner.jobId) {
                autoAcquireBanner.value = null
            }
        }
    }

    fun dismissAutoAcquireBanner() {
        autoAcquireBannerJob?.cancel()
        autoAcquireBannerJob = null
        autoAcquireBanner.value = null
    }

    /** Opens Music's Library tab, on [tab] when given. */
    fun openMusicLibrary(tab: ListenTab? = null) {
        if (tab != null) {
            listenSavedOnly.value = false
            listenTab.value = tab
        }
        selectRoom(Room.Music, tab = 1)
    }

    fun selectRoomTab(room: Room, tab: Int) {
        roomTabs.value = roomTabs.value + (room to tab)
    }

    fun toggleSearchRoom() {
        if (currentRoom.value == Room.Search) {
            selectRoom(lastNonSearchRoom)
        } else {
            selectRoom(Room.Search, focusSearch = true)
        }
    }

    private fun scopeForSearchEntry(): SearchScope = when (currentRoom.value) {
        Room.Music -> SearchScope.Music
        Room.Watch -> SearchScope.MoviesTv
        Room.Creators -> SearchScope.Creators
        Room.Search -> searchScope.value
    }

    /** Opens [room]; [tab] picks one of its tabs, otherwise the room keeps the tab it had. */
    fun selectRoom(room: Room, focusSearch: Boolean = false, tab: Int? = null) {
        if (tab != null) selectRoomTab(room, tab)
        if (room != Room.Music && room != Room.Search) {
            previewPlayer.stop()
        }
        if (room == Room.Search) {
            searchScope.value = scopeForSearchEntry()
        } else {
            lastNonSearchRoom = room
        }
        currentRoom.value = room
        showMusicPlayer.value = false
        cinemaDetailItem.value = null
        saveUiPrefs(room = room)
        if (focusSearch || room == Room.Search) searchAutoFocus.value = true
        navStack.value = listOf(Screen.Main)
        when (room) {
            Room.Watch -> {
                if (!settings.value.privateRouting && cinemaDiscoverData.value == null && !cinemaDiscoverLoading.value) {
                    loadCinemaDiscover(cinemaDiscoverGenre.value)
                }
                refreshHomeCatalogShelves(force = false)
                refreshBecauseYouWatchedShelves(force = false)
            }
            Room.Creators -> {
                loadDiscoverCreators(autoLoadFeed = discoverActiveTopic.value == null)
                loadFeaturedCreatorsIfNeeded()
            }
            Room.Music -> {
                if (!settings.value.privateRouting) {
                    warmYouTubeVisitorDataInBackground()
                    if (musicDiscoverData.value == null && !musicDiscoverLoading.value) {
                        loadMusicDiscover(musicDiscoverMood.value, musicDiscoverQuery.value)
                    }
                }
            }
            Room.Search -> {
                if (!settings.value.privateRouting) {
                    warmYouTubeVisitorDataInBackground()
                }
            }
        }
    }

    private fun warmYouTubeVisitorDataInBackground() {
        scope.launch(Dispatchers.IO) {
            runCatching { ExternalDiscoveryApi.warmYouTubeVisitorData() }
                .onFailure { err ->
                    if (err is CancellationException) throw err
                    android.util.Log.w("PearTube", "warmYouTubeVisitorData failed: ${err.message}")
                }
        }
    }

    fun recordRecentSearch(term: String) {
        recentSearches.value = addRecentSearchTerm(recentSearches.value, term)
    }

    fun removeRecentSearch(term: String) {
        recentSearches.value = removeRecentSearchTerm(recentSearches.value, term)
    }

    fun clearRecentSearches() {
        recentSearches.value = emptyList()
    }

    /** Searches for the song [track] by its artist and title. It only searches: the user picks what to play or save. */
    fun findAnotherCopy(track: TrackItem) =
        openSearchFor("${track.artist} ${track.title}".trim(), askRelays = true, scope = SearchScope.Music)

    fun openSearchFor(term: String, askRelays: Boolean = false, scope: SearchScope? = null) {
        previewPlayer.stop()
        query.value = term
        recordRecentSearch(term)
        searchScope.value = scope ?: if (term.trim().startsWith("@")) SearchScope.Creators else scopeForSearchEntry()
        currentRoom.value = Room.Search
        showMusicPlayer.value = false
        cinemaDetailItem.value = null
        saveUiPrefs(room = Room.Search)
        navStack.value = listOf(Screen.Main)
        if (askRelays && term.trim().length >= 2) {
            searchAll(term)
        }
    }

    /** Opens the dedicated Soulseek lossless search & peer-shelf browser screen. */
    fun openSoulseekSearch(term: String = "") {
        val clean = term.trim()
        previewPlayer.stop()
        showMusicPlayer.value = false
        cinemaDetailItem.value = null
        refreshSoulseekSettings()
        refreshPlugins()
        val stack = navStack.value
        val nextScreen = Screen.SoulseekBrowser(initialQuery = clean)
        navStack.value = if (stack.lastOrNull() is Screen.SoulseekBrowser) {
            stack.dropLast(1) + nextScreen
        } else {
            stack + nextScreen
        }
        if (clean.startsWith("@") && clean.length >= 2) {
            openShelf(clean.removePrefix("@"))
        } else if (clean.length >= 2) {
            searchSoulseek(clean)
        }
    }

    /** Queries the local Rust/JS Soulseek provider directly over HRPC (`providers.search`). */
    fun searchSoulseek(rawQuery: String, force: Boolean = false) {
        val q = rawQuery.trim()
        if (q.startsWith("@") && q.length >= 2) {
            openShelf(q.removePrefix("@"))
            return
        }
        if (q.length < 2) {
            soulseekSearchJob?.cancel()
            soulseekSearch.value = SoulseekSearchState(query = q)
            return
        }
        val prev = soulseekSearch.value
        if (!force && prev.query.equals(q, ignoreCase = true) && (prev.busy || (prev.candidates.isNotEmpty() && prev.error == null))) {
            return
        }
        recentSoulseekSearches.value = (listOf(q) + recentSoulseekSearches.value.filterNot { it.equals(q, ignoreCase = true) }).take(10)
        soulseekSearchJob?.cancel()
        soulseekSearch.value = SoulseekSearchState(
            query = q,
            candidates = if (prev.query.equals(q, ignoreCase = true)) prev.candidates else emptyList(),
            truncated = if (prev.query.equals(q, ignoreCase = true)) prev.truncated else false,
            busy = true,
            error = null,
        )
        soulseekSearchJob = scope.launch {
            var res = loopbackApi.searchSoulseek(q, limit = 200, timeoutMs = 8_000)
            if (!soulseekSearch.value.query.equals(q, ignoreCase = true)) return@launch

            val firstErr = res.exceptionOrNull()
            if (firstErr != null && SoulseekBrowserLogic.isRetryableSearchError(firstErr.message)) {
                delay(700L)
                if (!soulseekSearch.value.query.equals(q, ignoreCase = true)) return@launch
                res = loopbackApi.searchSoulseek(q, limit = 200, timeoutMs = 8_000)
            } else if (res.isSuccess && res.getOrNull()?.candidates.isNullOrEmpty() && !soulseekSessionWarm) {
                // First search right after cold Soulseek login can return 0 hits while SetWaitPort /
                // HaveNoParent finishes settling on the Soulseek server; retry once transparently.
                delay(900L)
                if (!soulseekSearch.value.query.equals(q, ignoreCase = true)) return@launch
                res = loopbackApi.searchSoulseek(q, limit = 200, timeoutMs = 8_000)
            }

            if (!soulseekSearch.value.query.equals(q, ignoreCase = true)) return@launch
            soulseekSearch.value = res.fold(
                onSuccess = { parsed ->
                    soulseekSessionWarm = true
                    SoulseekSearchState(
                        query = q,
                        candidates = parsed.candidates,
                        truncated = parsed.truncated,
                        busy = false,
                        error = null,
                    )
                },
                onFailure = { err ->
                    soulseekSearch.value.copy(
                        busy = false,
                        error = err.message?.takeIf { it.isNotBlank() } ?: "Soulseek search failed.",
                    )
                },
            )
        }
    }

    fun pushScreen(next: Screen) {
        if (next is Screen.Play) {
            openVideo(next.entry, next.startPositionMs)
            return
        }
        if (next is Screen.MusicPlayerFull) {
            openMusicPlayer()
            return
        }
        previewPlayer.stop()
        showMusicPlayer.value = false
        cinemaDetailItem.value = null
        val stack = navStack.value
        if (stack.lastOrNull() == next) return
        navStack.value = stack + next
    }

    fun replaceTopScreen(next: Screen) {
        if (next is Screen.Play) {
            openVideo(next.entry, next.startPositionMs)
            return
        }
        if (next is Screen.MusicPlayerFull) {
            openMusicPlayer()
            return
        }
        showMusicPlayer.value = false
        cinemaDetailItem.value = null
        val stack = navStack.value
        navStack.value = if (stack.size <= 1) listOf(Screen.Main, next) else stack.dropLast(1) + next
    }

    fun popScreen() {
        previewPlayer.stop()
        if (showMusicPlayer.value) {
            showMusicPlayer.value = false
            return
        }
        val stack = navStack.value
        navStack.value = if (stack.size > 1) stack.dropLast(1) else listOf(Screen.Main)
    }

    fun goHome() {
        previewPlayer.stop()
        showMusicPlayer.value = false
        cinemaDetailItem.value = null
        navStack.value = listOf(Screen.Main)
    }

    fun openVideo(
        entry: Entry,
        startPositionMs: Long? = null,
        externalPlayback: ActiveExternalPlayback? = null,
        preserveMode: Boolean = false,
        isRecovery: Boolean = false,
    ) {
        if (!isRecovery) {
            videoRecoveryJob?.cancel()
            videoRecoveryJob = null
            videoRecovery.value = VideoRecoveryState()
            p2pRetryAttempt = 0
        }
        previewPlayer.stop()
        showMusicPlayer.value = false
        // Rule 3: Music waits for a video. Pause music, keep track/position/queue, show Paused for a video.
        music.pauseForVideo()
        musicSessionActive = false
        activeExternalPlayback.value = externalPlayback
        activeVideo.value = ActiveVideo(
            entry = entry,
            startPositionMs = startPositionMs,
            playbackId = nextVideoPlaybackId.getAndIncrement(),
        )
        videoMode.value = resolveVideoModeOnOpen(videoMode.value, preserveMode)
        if (videoMode.value == VideoDisplayMode.BackgroundAudio) {
            videoSourceRect.value = null
        }
        isVideoPlaying.value = true
        videoBuffering.value = true
        videoPositionMs.value = startPositionMs ?: 0L
        videoDurationMs.value = 0L
        setPlayerActive(true)
        applyBackgroundPolicy()
        prewarmNextInVideoQueue()
        if (!isRecovery && externalPlayback == null) {
            recordLocalVideoWatch(entry, positionMs = startPositionMs ?: 0L, durationMs = 0L)
        }
    }

    fun minimizeVideo() {
        if (activeVideo.value != null) {
            videoMode.value = VideoDisplayMode.Mini
        }
    }

    fun expandVideo() {
        applyExpandVideoTransition(
            hasActiveVideo = activeVideo.value != null,
            videoModeFlow = videoMode,
            onExitBackgroundAudio = {
                videoControlBridge?.exitBackgroundAudio()
                applyBackgroundPolicy()
            },
        )
    }

    /** Sends active video playback to audio-only background without pausing or re-entering PiP. */
    fun enterBackgroundAudioMode(): Boolean {
        val entered = applyEnterBackgroundAudioTransition(
            hasActiveVideo = activeVideo.value != null,
            videoModeFlow = videoMode,
            onEnterBackgroundAudio = { videoControlBridge?.enterBackgroundAudio() },
        )
        if (!entered) return false
        videoSourceRect.value = null
        applyBackgroundPolicy()
        return true
    }

    fun closeVideo() {
        val hadVideo = activeVideo.value != null
        videoRecoveryJob?.cancel()
        videoRecoveryJob = null
        videoRecovery.value = VideoRecoveryState()
        p2pRetryAttempt = 0
        clearVideoQueueInternal()
        activeVideo.value = null
        activeExternalPlayback.value = null
        videoMode.value = VideoDisplayMode.Closed
        isVideoPlaying.value = false
        videoBuffering.value = false
        videoPositionMs.value = 0L
        videoDurationMs.value = 0L
        videoSourceRect.value = null
        videoControlBridge = null
        playStarted = false
        if (screen.value is Screen.Play) popScreen()
        setPlayerActive(musicState.value.playing)
        applyBackgroundPolicy()
        if (hadVideo) refreshes.trySend(Unit)
    }

    fun hasActivePlayingVideo(): Boolean = shouldAllowAutoPip(
        hasActiveVideo = activeVideo.value != null,
        mode = videoMode.value,
        isPlaying = isVideoPlaying.value,
    )

    fun registerVideoControls(bridge: VideoControlBridge?) {
        videoControlBridge = bridge
    }

    fun updateVideoSourceRect(rect: Rect?) {
        if (videoSourceRect.value != rect) {
            videoSourceRect.value = rect
        }
    }

    fun updateVideoPlaybackState(
        playing: Boolean,
        displayAspect: Float?,
        positionMs: Long = videoPositionMs.value,
        durationMs: Long? = null,
        buffering: Boolean = false,
    ) {
        val playingChanged = isVideoPlaying.value != playing
        if (playingChanged) {
            isVideoPlaying.value = playing
        }
        if (videoBuffering.value != buffering) {
            videoBuffering.value = buffering
        }
        videoPositionMs.value = positionMs.coerceAtLeast(0L)
        if (durationMs != null && durationMs > 0L) {
            videoDurationMs.value = durationMs
        }
        if (displayAspect != null && displayAspect.isFinite() && displayAspect > 0.1f) {
            videoAspectRatio.value = displayAspect
        }
        if (playingChanged) {
            applyBackgroundPolicy()
        } else {
            syncMediaService()
        }
    }

    fun dispatchVideoMediaAction(action: MediaAction, seekPositionMs: Long? = null) {
        val bridge = videoControlBridge
        if (bridge == null) {
            if (action == MediaAction.Stop) closeVideo()
            return
        }
        when (action) {
            MediaAction.Play -> bridge.play()
            MediaAction.Pause -> bridge.pause()
            MediaAction.TogglePlayPause -> bridge.togglePlayPause()
            MediaAction.Next -> if (_videoQueue.value.hasNext) {
                playNextInVideoQueue(preserveMode = shouldPreserveVideoModeOnQueueAdvance(videoMode.value))
            } else {
                bridge.seekBy(10_000L)
            }
            MediaAction.SkipForward -> bridge.seekBy(10_000L)
            MediaAction.SkipBack, MediaAction.Previous -> bridge.seekBy(-10_000L)
            MediaAction.SeekTo -> seekPositionMs?.let { bridge.seekTo(it) }
            MediaAction.Stop -> bridge.stop()
        }
    }

    fun dispatchMediaAction(action: MediaAction, seekPositionMs: Long? = null) {
        val hasVideo = activeVideo.value != null && videoMode.value != VideoDisplayMode.Closed
        if (hasVideo) {
            dispatchVideoMediaAction(action, seekPositionMs)
            return
        }
        val ms = musicState.value
        val musicActivelyRunning = ms.currentTrack != null && (ms.playing || ms.buffering)
        if (!musicActivelyRunning && (isCastSessionLive(cast.value.session) || castReconnecting.value)) {
            when (action) {
                MediaAction.Play -> sendCastControl(JSONObject().put("action", "play"))
                MediaAction.Pause -> sendCastControl(JSONObject().put("action", "pause"))
                MediaAction.TogglePlayPause -> sendCastControl(JSONObject().put("action", "togglePlay"))
                MediaAction.SkipForward, MediaAction.Next -> sendCastControl(JSONObject().put("action", "skip").put("deltaMs", 10_000))
                MediaAction.SkipBack, MediaAction.Previous -> sendCastControl(JSONObject().put("action", "skip").put("deltaMs", -10_000))
                MediaAction.SeekTo -> seekPositionMs?.let { sendCastControl(JSONObject().put("action", "seek").put("positionMs", it)) }
                MediaAction.Stop -> stopCasting()
            }
            return
        }
        when (action) {
            MediaAction.Play -> music.play()
            MediaAction.Pause -> music.pause()
            MediaAction.TogglePlayPause -> music.togglePlayPause()
            MediaAction.Next -> music.next()
            MediaAction.Previous -> music.previous()
            MediaAction.SkipForward -> music.seekTo(musicState.value.positionMs + 10_000L)
            MediaAction.SkipBack -> music.seekTo((musicState.value.positionMs - 10_000L).coerceAtLeast(0L))
            MediaAction.SeekTo -> seekPositionMs?.let { music.seekTo(it) }
            MediaAction.Stop -> {
                musicSessionActive = false
                music.stopMusic()
            }
        }
    }

    fun currentMediaSnapshot(): MediaSessionSnapshot {
        val vid = activeVideo.value
        if (vid != null && videoMode.value != VideoDisplayMode.Closed) {
            val e = vid.entry
            val ext = activeExternalPlayback.value
            val sub = buildList {
                if (videoMode.value == VideoDisplayMode.BackgroundAudio) add("Background audio")
                ext?.discoverCreatorName?.takeIf { it.isNotBlank() }?.let { add(it) }
                if (e.isEpisode) add(e.episodeLabel)
                e.year?.takeIf { it.isNotBlank() }?.let { add(it) }
            }.joinToString(" · ").ifBlank { "PearTube Video" }
            val poster = imdbPosterUrl(extractImdbId(e.id))
            return MediaSessionSnapshot(
                active = true,
                isVideo = true,
                title = e.title.ifBlank { "Video" },
                subtitle = sub,
                album = "PearTube",
                playing = isVideoPlaying.value,
                buffering = videoBuffering.value,
                positionMs = videoPositionMs.value,
                durationMs = videoDurationMs.value,
                artworkUrl = poster,
            )
        }
        val ms = musicState.value
        val track = ms.currentTrack
        val hiddenByVault = track?.needsVault == true && vaultStatus.value.configured && vaultStatus.value.locked
        if (track != null && !hiddenByVault &&
            (ms.playing || ms.buffering || (musicSessionActive && !ms.pausedForVideo))
        ) {
            val art = track.artUrl.takeIf { it.isNotBlank() }
                ?: ExternalDiscoveryApi.cachedAlbumArtUrl(track.artist, track.album)
            return MediaSessionSnapshot(
                active = true,
                isVideo = false,
                title = track.title.ifBlank { track.album },
                subtitle = track.artist.ifBlank { track.album.ifBlank { track.externalStreamSource.orEmpty() } },
                album = track.album.ifBlank { track.externalStreamSource.orEmpty() },
                playing = ms.playing,
                buffering = ms.buffering,
                positionMs = ms.positionMs,
                durationMs = ms.durationMs ?: 0L,
                artworkUrl = art,
            )
        }
        val castSession = cast.value.session ?: lastCastSession.value.takeIf { castReconnecting.value }
        val castSnapshot = buildCastMediaSnapshot(castSession, reconnecting = cast.value.session == null && castReconnecting.value)
        if (castSnapshot.active) {
            return castSnapshot
        }
        return MediaSessionSnapshot(active = false)
    }

    fun syncMediaService() {
        MediaPlaybackService.sync(app, currentMediaSnapshot())
    }

    fun onSystemPipChanged(inPip: Boolean, isDismissed: Boolean = false) {
        val cur = videoMode.value
        if (inPip && activeVideo.value != null && (cur == VideoDisplayMode.Fullscreen || cur == VideoDisplayMode.Mini)) {
            prePipMode = cur
        }
        when (
            val next = resolveVideoModeOnPipChange(
                currentMode = cur,
                hasActiveVideo = activeVideo.value != null,
                inPip = inPip,
                isDismissed = isDismissed,
            )
        ) {
            PipModeTransition.Close -> closeVideo()
            is PipModeTransition.SetMode -> {
                videoMode.value = next.mode
                applyBackgroundPolicy()
            }
            is PipModeTransition.Stay -> {
                if (next.mode == VideoDisplayMode.BackgroundAudio) {
                    applyBackgroundPolicy()
                }
            }
        }
    }

    private fun loadWatchHistory(): Map<String, WatchProgress> = readPlainHistory(historyFile).value

    private fun historyFurthest(history: Map<String, WatchProgress>): Map<String, Long> =
        buildMap { for ((k, p) in history) if (p.furthestMs > 0L) put(k, p.furthestMs) }

    /** The sealed furthest positions that open now. Call on [furthestIo]. */
    private fun readSealedFurthest(): Map<String, Long> =
        sealedFurthest.load().also { furthestWhole = it.whole }.value.orEmpty()

    /** After an unlock: raise the watched marks from the sealed file; the resume points stay as they are. */
    private suspend fun loadVaultFurthest() {
        val merged = withContext(furthestIo) {
            if (!vaultStatus.value.configured || vaultStatus.value.locked) null else furthestStore.load(readSealedFurthest())
        } ?: return
        watchHistory.value = WatchProgress.withFurthest(watchHistory.value, merged)
        furthestWrites.trySend(Unit)
    }

    /** Writes the pending watched marks now (playback close, vault lock), through the same serial writer. */
    private suspend fun flushVaultFurthest() {
        if (vaultStatus.value.configured) withContext(furthestIo) { furthestStore.flush() }
    }

    private suspend fun loadVaultPersonalState() {
        val loaded = withContext(personalStateIo) {
            if (!vaultStatus.value.configured || vaultStatus.value.locked) {
                null
            } else {
                sealedHistory.load() to sealedRecentWatches.load()
            }
        } ?: return
        if (!vaultStatus.value.configured || vaultStatus.value.locked) return
        val diskHistory = loaded.first.value.orEmpty()
        val diskRecent = loaded.second.value.orEmpty()
        if (diskHistory.isNotEmpty()) {
            // The watched marks may have loaded first, when this history was not there to raise.
            val mergedHistory = WatchProgress.withFurthest(
                SealedPersonalBlob.mergeWatchHistory(watchHistory.value, diskHistory),
                furthestStore.current().orEmpty(),
            )
            if (mergedHistory != watchHistory.value) {
                watchHistory.value = mergedHistory
            }
        }
        if (diskRecent.isNotEmpty()) {
            val mergedRecent = SealedPersonalBlob.mergeRecentWatches(_recentWatches.value, diskRecent)
            if (mergedRecent != _recentWatches.value) {
                _recentWatches.value = mergedRecent
                enrichMissingRecentWatchGenres()
                refreshBecauseYouWatchedShelves(force = false)
            }
        }
        historyWhole = loaded.first.whole
        recentWatchesWhole = loaded.second.whole
    }

    private suspend fun flushVaultPersonalState() {
        if (!vaultStatus.value.configured || vaultStatus.value.locked) return
        val history = SealedSnapshot(watchHistory.value, historyWhole)
        val recent = SealedSnapshot(_recentWatches.value, recentWatchesWhole)
        withContext(personalStateIo) { sealPersonalState(history, recent) }
    }

    private fun sealPersonalState(
        history: SealedSnapshot<Map<String, WatchProgress>>,
        recent: SealedSnapshot<List<RecentWatchEntry>>,
    ) {
        if (history.value.isNotEmpty()) sealedHistory.save(history.value, history.whole)
        if (recent.value.isNotEmpty()) sealedRecentWatches.save(recent.value, recent.whole)
    }

    /** [atStart]: the user went back to the start, so a [positionMs] of 0 is the resume point, not a missing one. */
    fun recordWatchProgress(
        entry: Entry,
        positionMs: Long,
        durationMs: Long?,
        forceSync: Boolean = false,
        atStart: Boolean = false,
    ) {
        if (positionMs <= 0 && !atStart) return
        val now = System.currentTimeMillis()
        val progress = WatchProgress.next(watchHistory.value[entry.key], entry.key, entry.id, positionMs, durationMs ?: 0L, now)
        val locked = vaultStatus.value.locked
        val vaulted = vaultStatus.value.configured
        if (!locked) {
            watchHistory.value = watchHistory.value + (entry.key to progress)
            historyWrites.trySend(SealedSnapshot(watchHistory.value, historyWhole))
            if (vaulted) {
                furthestStore.raise(entry.key, progress.furthestMs)
                if (forceSync) scope.launch { flushVaultFurthest() } else furthestWrites.trySend(Unit)
            }
            updateRecentWatchProgress(entry, positionMs, durationMs ?: 0L, forcePersist = forceSync, atStart = atStart)
        }
        markOnboardingCompleted()
        val lastSynced = lastWatchSyncAt[entry.key] ?: 0L
        if (!forceSync && now - lastSynced < 10_000L) return
        lastWatchSyncAt[entry.key] = now
        val payload = JSONObject()
            .put("key", entry.key)
            .put("entryKey", entry.key)
            .put("id", entry.id)
            .put("positionMs", positionMs)
            .put("durationMs", durationMs ?: 0L)
            .put("updatedAt", progress.updatedAt)
        pushAccountPut("watch:${entry.key}", payload)
    }

    private fun findLiveCatalogEntry(entry: Entry): Entry? {
        val live = entries.value
        if (live.isEmpty()) return null
        return live.firstOrNull { it.key == entry.key }
            ?: entry.sha256.takeIf { it.isNotBlank() }?.let { hash ->
                live.firstOrNull { it.id == entry.id && it.sha256 == hash && it.source == entry.source }
                    ?: live.firstOrNull { it.id == entry.id && it.sha256 == hash }
            }
    }

    private suspend fun prefetchLibraryMusicEntry(entry: Entry) {
        val live = findLiveCatalogEntry(entry) ?: entry
        if (isSaved(live)) return
        if (live.sourceKind == "channel" && live.source.isNotEmpty()) {
            runCatching { withTimeoutOrNull(4_000L) { worker.focusSource(live.source) } }
        }
        runCatching { withTimeoutOrNull(5_000L) { worker.warm(live.key, full = true) } }
    }

    private suspend fun resolveEntry(entry: Entry, forMusic: Boolean = false): Entry {
        // Fast path: if the live catalog already holds this entry with an active streamUrl,
        // return it immediately with zero blocking worker IPC (and warm/focus asynchronously
        // only when not already fully cached on device).
        var liveMatch = findLiveCatalogEntry(entry)
        if (liveMatch == null && entries.value.isEmpty() && status.value == null) {
            withTimeoutOrNull(8_000L) {
                entries.first { it.isNotEmpty() }
            }
            liveMatch = findLiveCatalogEntry(entry)
        }
        if (liveMatch != null && isPlayableEntryTarget(liveMatch.key, liveMatch.streamUrl, liveMatch.locked, liveMatch.sourceKind)) {
            if (!isSaved(liveMatch)) {
                val target = liveMatch
                scope.launch {
                    if (target.sourceKind == "channel" && target.source.isNotEmpty()) {
                        runCatching { worker.focusSource(target.source) }
                    }
                    runCatching { worker.warm(target.key, full = forMusic) }
                }
            }
            return liveMatch
        }

        val current = runCatching {
            if (entry.sourceKind == "channel" && entry.source.isNotEmpty()) {
                withTimeoutOrNull(4_000L) { worker.focusSource(entry.source) }
            }
            runCatching { withTimeoutOrNull(4_000L) { worker.warm(entry.key, full = forMusic) } }
            val queryId = entry.id.takeIf { it.isNotBlank() }
            val querySource = entry.source.takeIf { it.isNotBlank() }
            val options = withTimeoutOrNull(8_000L) {
                worker.search(id = queryId, source = querySource)
            }.orEmpty().ifEmpty {
                if (querySource != null) {
                    withTimeoutOrNull(8_000L) { worker.search(id = queryId) }.orEmpty()
                } else {
                    emptyList()
                }
            }
            options.firstOrNull { it.key == entry.key }
                ?: options.firstOrNull { entry.sha256.isNotBlank() && it.sha256 == entry.sha256 && it.source == entry.source }
                ?: options.firstOrNull { entry.sha256.isNotBlank() && it.sha256 == entry.sha256 }
                ?: options.firstOrNull()
        }.getOrNull()
        if (current != null) {
            if (current.key != entry.key) {
                entries.value = noDevice.shown(
                    entries.value.map { if (it.id == current.id && it.sha256 == current.sha256) current else it },
                )
            }
            return noDevice.shown(listOf(current)).single()
        }
        // Never hand a stale loopback URL from a previous app session to NativePlayer.
        return if (isLoopbackStreamUrl(entry.streamUrl) && status.value == null) {
            entry.copy(streamUrl = "")
        } else {
            entry
        }
    }

    fun playEntry(
        entry: Entry,
        localOnly: Boolean = false,
        startPositionMs: Long? = null,
        preserveQueue: Boolean = false,
        preserveMode: Boolean = false,
    ) {
        if (entry.locked) {
            error.value = "Subscriber pass needed: paste this channel's peartube://access/… pass in Search or Add to library."
            return
        }
        if (!preserveQueue) {
            clearVideoQueueInternal()
            if (entry.isEpisode) {
                populateSeriesQueueForEntry(entry)
            }
        }
        if (entry.sourceKind == "external") {
            val receiver = if (localOnly) null else (cast.value.session?.receiverId ?: selectedCastReceiver.value?.id)
            if (receiver != null && entry.streamUrl.isNotBlank()) {
                castEntryToReceiver(receiver, entry, startPositionMs ?: 0L)
            } else {
                openVideo(
                    entry = entry,
                    startPositionMs = startPositionMs,
                    externalPlayback = activeExternalPlayback.value,
                    preserveMode = preserveMode,
                )
            }
            return
        }
        scope.launch {
            val current = resolveEntry(entry)
            val receiver = if (localOnly) null else (cast.value.session?.receiverId ?: selectedCastReceiver.value?.id)
            val start = startPositionMs ?: (watchHistory.value[current.key]?.takeIf { it.partial }?.positionMs ?: 0L)
            if (receiver != null) {
                castToReceiver(receiver, current.key, "auto", start)
            } else {
                openVideo(current, startPositionMs, preserveMode = preserveMode)
            }
        }
    }

    private fun findLibrarySeriesTile(entry: Entry, imdbId: String? = null): LibraryTile? {
        val normImdb = (imdbId?.takeIf { it.isNotBlank() } ?: extractImdbId(entry.id).orEmpty())
            .trim()
            .removePrefix("imdb:")
            .substringBefore(':')
            .lowercase(Locale.ROOT)
        return catalog.value.series.firstOrNull { tile ->
            tile.items.any { it.entry.key == entry.key } ||
                (normImdb.isNotEmpty() && tile.imdb?.trim()?.removePrefix("imdb:")?.substringBefore(':')?.lowercase(Locale.ROOT) == normImdb) ||
                (!entry.seriesKey.isNullOrBlank() && tile.items.any { it.entry.seriesKey == entry.seriesKey })
        }
    }

    private fun isRealCatalogSeriesFinale(
        queue: VideoQueueState,
        imdbId: String,
        season: Int,
        episode: Int,
    ): Boolean {
        if (!queue.hasQueue || queue.hasNext || queue.items.size <= 2) return false
        if (queue.items.none { it.entry == null && !it.isDiscoverVideo }) return false
        val cur = queue.currentItem ?: return false
        if (cur.season != season || cur.episode != episode) return false
        val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
        if (cleanImdb.isEmpty()) return true
        val curImdb = cur.imdbId.trim().ifBlank { extractImdbId(cur.id).orEmpty() }
            .removePrefix("imdb:").substringBefore(':').trim()
        return curImdb.equals(cleanImdb, ignoreCase = true)
    }

    private fun seedFallbackNextEpisodeIfNeeded(
        imdbId: String,
        showTitle: String,
        year: Int?,
        season: Int,
        episode: Int,
        currentEntry: Entry? = null,
        localTile: LibraryTile? = null,
    ) {
        val curQueue = _videoQueue.value
        if (curQueue.hasNext) return
        if (isRealCatalogSeriesFinale(curQueue, imdbId, season, episode)) return
        val resolvedTile = localTile ?: currentEntry?.let { findLibrarySeriesTile(it, imdbId) }
        if (resolvedTile != null) {
            val libItems = VideoQueueLogic.buildLibrarySeriesQueue(resolvedTile, startSeason = season)
            val libIdx = libItems.indexOfFirst { it.season == season && it.episode == episode }
            if (libIdx >= 0 && libIdx + 1 < libItems.size) {
                _videoQueue.value = VideoQueueLogic.start(
                    items = libItems,
                    startIndex = libIdx,
                    shuffle = false,
                    label = resolvedTile.title.ifBlank { showTitle },
                )
                prewarmNextInVideoQueue()
                return
            }
        }
        val fallback = VideoQueueLogic.buildFallbackNextEpisodeQueue(
            imdbId = imdbId,
            showTitle = showTitle,
            year = year,
            season = season,
            episode = episode,
            currentEntry = currentEntry,
            localTile = resolvedTile,
        )
        if (fallback.size > 1) {
            _videoQueue.value = VideoQueueLogic.start(
                items = fallback,
                startIndex = 0,
                shuffle = false,
                label = VideoQueueLogic.stripEpisodeSuffix(showTitle).ifBlank { showTitle },
            )
            prewarmNextInVideoQueue()
        }
    }

    private fun populateSeriesQueueForEntry(entry: Entry) {
        val imdb = extractImdbId(entry.id).orEmpty()
        val matchedTile = findLibrarySeriesTile(entry, imdb)
        if (matchedTile != null) {
            val localItems = VideoQueueLogic.buildLibrarySeriesQueue(matchedTile, startSeason = entry.season)
            if (localItems.size > 1) {
                val startIdx = localItems.indexOfFirst {
                    it.entry?.key == entry.key || (entry.season != null && entry.episode != null && it.season == entry.season && it.episode == entry.episode)
                }.coerceAtLeast(0)
                _videoQueue.value = VideoQueueLogic.start(
                    items = localItems,
                    startIndex = startIdx,
                    shuffle = false,
                    label = matchedTile.title,
                )
            }
        }
        val parsedSe = if (entry.season != null && entry.episode != null) {
            entry.season to entry.episode
        } else {
            VideoQueueLogic.parseSeasonEpisodeFromTitle(entry.title)
        }
        val season = parsedSe?.first
        val episode = parsedSe?.second
        val showTitle = matchedTile?.title ?: entry.baseTitle.ifBlank { VideoQueueLogic.stripEpisodeSuffix(entry.title) }
        val showYear = (matchedTile?.year ?: entry.year)?.take(4)?.toIntOrNull()
        if (season != null && episode != null) {
            seedFallbackNextEpisodeIfNeeded(
                imdbId = imdb,
                showTitle = showTitle,
                year = showYear,
                season = season,
                episode = episode,
                currentEntry = entry,
                localTile = matchedTile,
            )
        }
        if (imdb.isNotBlank() && season != null && episode != null) {
            ensureSeriesQueueInBackground(
                imdbId = imdb,
                showTitle = showTitle,
                year = showYear,
                season = season,
                episode = episode,
            )
        }
    }

    private fun ensureSeriesQueueInBackground(
        imdbId: String,
        showTitle: String,
        year: Int?,
        season: Int,
        episode: Int,
    ) {
        val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
        if (cleanImdb.isEmpty()) return
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = scope.launch {
            val detail = loopbackApi.getCatalogTitle(cleanImdb, type = "series").getOrNull() ?: return@launch
            val fetched = detail.episodes
            if (fetched.isEmpty()) return@launch
            val localTile = catalog.value.series.firstOrNull { tile ->
                tile.imdb?.trim()?.removePrefix("imdb:")?.substringBefore(':')?.equals(cleanImdb, ignoreCase = true) == true
            }
            val merged = VideoQueueLogic.mergeSeriesQueueWithCatalog(
                imdbId = cleanImdb,
                showTitle = detail.title.ifBlank { showTitle },
                year = detail.year ?: year,
                posterUrl = detail.poster,
                catalogEpisodes = fetched,
                localTile = localTile,
                startSeason = season,
            )
            if (merged.size <= 1) return@launch
            val startIdx = merged.indexOfFirst { it.season == season && it.episode == episode }
            if (startIdx < 0) return@launch

            // Verify user is still watching this exact episode before updating the queue.
            val curVideo = activeVideo.value ?: return@launch
            val curExt = activeExternalPlayback.value
            val curImdb = (curExt?.imdbId?.takeIf { it.isNotBlank() } ?: extractImdbId(curVideo.entry.id).orEmpty())
                .trim().removePrefix("imdb:").substringBefore(':')
            val curSeason = curExt?.season ?: curVideo.entry.season
            val curEpisode = curExt?.episode ?: curVideo.entry.episode
            if (!curImdb.equals(cleanImdb, ignoreCase = true) || curSeason != season || curEpisode != episode) {
                return@launch
            }
            val curQueue = _videoQueue.value
            val canUpgrade = !curQueue.hasQueue ||
                curQueue.items.size <= 2 ||
                (!curQueue.shuffleMode && curQueue.items.size < merged.size && curQueue.items.all {
                    it.imdbId.equals(cleanImdb, ignoreCase = true) ||
                        extractImdbId(it.id).equals(cleanImdb, ignoreCase = true)
                })
            if (canUpgrade) {
                _videoQueue.value = VideoQueueLogic.start(
                    items = merged,
                    startIndex = startIdx,
                    shuffle = false,
                    label = detail.title.ifBlank { showTitle },
                )
                prewarmNextInVideoQueue()
            }
        }
    }

    private fun clearVideoQueueInternal() {
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = null
        videoPrewarmJob?.cancel()
        videoPrewarmJob = null
        lastPrewarmedQueueKey = null
        if (_videoQueue.value.items.isNotEmpty() || _videoQueue.value.currentIndex != -1) {
            _videoQueue.value = VideoQueueState()
        }
    }

    private fun currentActiveVideoAsQueueItem(): VideoQueueItem? {
        val active = activeVideo.value ?: return null
        val ext = activeExternalPlayback.value
        val base = VideoQueueItem.fromEntry(active.entry)
        return if (ext != null) {
            base.copy(
                id = ext.id.ifBlank { base.id },
                imdbId = ext.imdbId.ifBlank { base.imdbId },
                title = ext.title.ifBlank { base.title },
                year = ext.year ?: base.year,
                season = ext.season ?: base.season,
                episode = ext.episode ?: base.episode,
                discoverUrl = ext.discoverUrl,
                discoverSource = ext.discoverSource,
                discoverCreator = ext.discoverCreatorName,
            )
        } else {
            base
        }
    }

    private fun prewarmNextInVideoQueue() {
        val next = _videoQueue.value.nextItem
        if (next == null) {
            videoPrewarmJob?.cancel()
            videoPrewarmJob = null
            lastPrewarmedQueueKey = null
            return
        }
        val key = next.queueKey
        if (lastPrewarmedQueueKey == key) return
        lastPrewarmedQueueKey = key
        videoPrewarmJob?.cancel()
        videoPrewarmJob = scope.launch {
            val nextEntry = next.entry
            if (next.isDiscoverVideo) {
                return@launch
            }
            if (nextEntry != null && nextEntry.sourceKind != "external") {
                runCatching { worker.warm(nextEntry.key) }
            } else {
                val queryTitle = next.title.substringBefore(" · ").trim().ifBlank { next.title }
                val mediaType = next.mediaType.ifBlank {
                    if (next.season != null && next.episode != null) "series" else "movie"
                }
                runCatching {
                    loopbackApi.prewarmExternalTitle(
                        id = next.id,
                        imdbId = next.imdbId,
                        type = mediaType,
                        title = queryTitle,
                        year = next.year,
                        season = next.season,
                        episode = next.episode,
                    )
                }
            }
        }
    }

    private fun playVideoQueueItemAt(
        index: Int,
        startPositionMs: Long? = null,
        preserveMode: Boolean = false,
    ) {
        val state = _videoQueue.value
        val item = state.items.getOrNull(index) ?: return
        lastPrewarmedQueueKey = null
        prewarmNextInVideoQueue()
        if (item.discoverUrl.isNotBlank()) {
            externalPlayJob?.cancel()
            externalPlayBusy.value = true
            externalPlayJob = scope.launch {
                try {
                    loopbackApi.discoverWatch(
                        url = item.discoverUrl,
                        source = item.discoverSource,
                    ).fold(
                        onSuccess = { watch ->
                            _externalVideoWatch.value = watch
                            _externalVideoQuality.value = watch.selectedQuality.ifBlank {
                                watch.qualities.firstOrNull()?.id
                            }
                            syncExternalFollowState(discoverCreators.value)
                            playExternalVideoStream(
                                watch = watch,
                                startMs = startPositionMs ?: 0L,
                                fromQueue = true,
                                preserveMode = preserveMode,
                            )
                        },
                        onFailure = { err ->
                            notice.value = err.message ?: "Could not load next video."
                        },
                    )
                } finally {
                    externalPlayBusy.value = false
                }
            }
            return
        }
        val entry = item.entry
        if (entry != null && entry.sourceKind != "external") {
            playEntryOrCascade(
                entry = entry,
                fallbackImdb = item.imdbId.takeIf { it.isNotBlank() },
                startPositionMs = startPositionMs,
                preserveQueue = true,
                preserveMode = preserveMode,
            )
            return
        }
        val queryTitle = item.title.substringBefore(" · ").trim().ifBlank { item.title }
        val mediaType = item.mediaType.ifBlank {
            if (item.season != null && item.episode != null) "series" else "movie"
        }
        playAnyTitle(
            id = item.id,
            imdbId = item.imdbId,
            type = mediaType,
            title = queryTitle,
            year = item.year,
            season = item.season,
            episode = item.episode,
            preserveQueue = true,
            preserveMode = preserveMode,
        )
    }

    fun startVideoQueue(
        items: List<VideoQueueItem>,
        startIndex: Int = 0,
        shuffle: Boolean = false,
        label: String = "",
        startPositionMs: Long? = null,
    ) {
        val clean = items.filter { it.entry?.locked != true }
        if (clean.isEmpty()) {
            notice.value = "No playable videos in queue."
            return
        }
        val nextState = VideoQueueLogic.start(
            items = clean,
            startIndex = startIndex,
            shuffle = shuffle,
            label = label,
        )
        _videoQueue.value = nextState
        val effectiveStartPos = if (shuffle) (startPositionMs ?: 0L) else startPositionMs
        playVideoQueueItemAt(nextState.currentIndex, startPositionMs = effectiveStartPos)
    }

    fun startCatalogSeriesQueue(
        imdbId: String,
        title: String,
        year: Int? = null,
        posterUrl: String = "",
        episodes: List<CatalogEpisode> = emptyList(),
        startSeason: Int? = null,
        startEpisode: Int? = null,
        shuffle: Boolean = false,
    ) {
        val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
        if (cleanImdb.isEmpty()) return
        if (episodes.isNotEmpty()) {
            launchCatalogSeriesQueueWithEpisodes(
                imdbId = cleanImdb,
                title = title,
                year = year,
                posterUrl = posterUrl,
                episodes = episodes,
                startSeason = startSeason,
                startEpisode = startEpisode,
                shuffle = shuffle,
            )
            return
        }
        externalPlayJob?.cancel()
        externalPlayBusy.value = true
        externalPlayJob = scope.launch {
            try {
                val detail = loopbackApi.getCatalogTitle(cleanImdb, type = "series").getOrNull()
                val fetched = detail?.episodes.orEmpty()
                if (fetched.isEmpty()) {
                    val s = startSeason ?: 1
                    val e = startEpisode ?: 1
                    playAnyTitle(
                        id = "imdb:$cleanImdb:s%02de%02d".format(Locale.ROOT, s, e),
                        imdbId = cleanImdb,
                        type = "series",
                        title = title,
                        year = year ?: detail?.year,
                        season = s,
                        episode = e,
                    )
                } else {
                    launchCatalogSeriesQueueWithEpisodes(
                        imdbId = cleanImdb,
                        title = detail?.title?.ifBlank { title } ?: title,
                        year = year ?: detail?.year,
                        posterUrl = posterUrl.ifBlank { detail?.poster.orEmpty() },
                        episodes = fetched,
                        startSeason = startSeason,
                        startEpisode = startEpisode,
                        shuffle = shuffle,
                    )
                }
            } finally {
                externalPlayBusy.value = false
            }
        }
    }

    private fun launchCatalogSeriesQueueWithEpisodes(
        imdbId: String,
        title: String,
        year: Int?,
        posterUrl: String,
        episodes: List<CatalogEpisode>,
        startSeason: Int?,
        startEpisode: Int?,
        shuffle: Boolean,
    ) {
        val regular = episodes.filter { it.season > 0 }
        val pool = if ((startSeason == null || startSeason > 0) && regular.isNotEmpty()) regular else episodes
        val sorted = pool.sortedWith(compareBy({ it.season }, { it.episode }))
        val queueItems = sorted.map { ep ->
            VideoQueueItem.fromCatalogEpisode(
                imdbId = imdbId,
                showTitle = title,
                year = year,
                ep = ep,
                posterUrl = posterUrl,
            )
        }
        val startIdx = if (!shuffle && startSeason != null && startEpisode != null) {
            sorted.indexOfFirst { it.season == startSeason && it.episode == startEpisode }.coerceAtLeast(0)
        } else {
            0
        }
        startVideoQueue(
            items = queueItems,
            startIndex = startIdx,
            shuffle = shuffle,
            label = title,
            startPositionMs = 0L,
        )
    }

    fun enqueueVideo(item: VideoQueueItem, playNext: Boolean = false) {
        if (item.entry?.locked == true) {
            error.value = "Subscriber pass needed: paste this channel's peartube://access/… pass in Search or Add to library."
            return
        }
        val (nextState, shouldStartNow) = VideoQueueLogic.enqueue(
            state = _videoQueue.value,
            item = item,
            playNext = playNext,
            activePlayingItem = currentActiveVideoAsQueueItem(),
        )
        _videoQueue.value = nextState
        if (shouldStartNow) {
            playVideoQueueItemAt(nextState.currentIndex)
        } else {
            prewarmNextInVideoQueue()
            notice.value = if (playNext) "Playing next: ${item.title}" else "Added to queue: ${item.title}"
        }
    }

    fun playNextInVideoQueue(preserveMode: Boolean = false): Boolean {
        val nextState = VideoQueueLogic.advance(_videoQueue.value) ?: return false
        _videoQueue.value = nextState
        val startPos = if (nextState.shuffleMode) 0L else null
        playVideoQueueItemAt(nextState.currentIndex, startPositionMs = startPos, preserveMode = preserveMode)
        return true
    }

    fun jumpVideoQueue(index: Int) {
        val nextState = VideoQueueLogic.jump(_videoQueue.value, index) ?: return
        _videoQueue.value = nextState
        val startPos = if (nextState.shuffleMode) 0L else null
        playVideoQueueItemAt(nextState.currentIndex, startPositionMs = startPos)
    }

    fun removeVideoQueueItem(index: Int) {
        val prev = _videoQueue.value
        val nextState = VideoQueueLogic.remove(prev, index)
        if (nextState == prev) return
        _videoQueue.value = nextState
        prewarmNextInVideoQueue()
    }

    fun shuffleUpcomingVideoQueue() {
        val prev = _videoQueue.value
        val nextState = VideoQueueLogic.shuffleUpcoming(prev)
        if (nextState == prev) return
        _videoQueue.value = nextState
        lastPrewarmedQueueKey = null
        prewarmNextInVideoQueue()
        notice.value = "Shuffled up next"
    }

    fun clearUpcomingVideoQueue() {
        val prev = _videoQueue.value
        val nextState = VideoQueueLogic.clearUpcoming(prev)
        _videoQueue.value = nextState
        prewarmNextInVideoQueue()
    }

    fun onVideoPlaybackEnded(): Boolean {
        if (_videoQueue.value.hasNext) {
            return playNextInVideoQueue(preserveMode = shouldPreserveVideoModeOnQueueAdvance(videoMode.value))
        }
        closeVideo()
        return false
    }

    fun playSurpriseVideo(
        videos: List<LibraryTile> = catalog.value.videos,
        excludeTileKey: String? = null,
    ): LibraryTile? {
        val picked = pickSurpriseVideo(videos, watchHistory.value, excludeKey = excludeTileKey) ?: return null
        val entry = primaryEntryForVideo(picked, watchHistory.value) ?: return null
        playEntry(entry)
        return picked
    }

    fun streamExternalTrack(
        id: String,
        title: String,
        artist: String,
        album: String = "",
        streamUrl: String,
        artUrl: String = "",
        sourceLabel: String = "Streaming",
        saveUrl: String? = null,
        saveKind: String? = null,
    ) {
        val cleanUrl = streamUrl.trim()
        if (cleanUrl.isEmpty()) return
        val extKey = "ext:$id"
        if (music.state.value.currentTrack?.key == extKey) {
            music.togglePlayPause()
            return
        }
        val cleanTitle = title.ifBlank { "Audio stream" }
        val cleanSource = sourceLabel.ifBlank { "Streaming" }
        val seed = sleeveHash("$artist|$album|$cleanTitle|$id")
        val hue = ((seed % 360L).toInt() + 360) % 360
        val entry = Entry(
            key = extKey,
            id = extKey,
            title = cleanTitle,
            size = 0L,
            sha256 = "",
            local = false,
            streamUrl = cleanUrl,
            music = MusicMeta(
                title = cleanTitle,
                artist = artist.takeIf { it.isNotBlank() },
            ),
        )
        val item = TrackItem(
            entry = entry,
            title = cleanTitle,
            artist = artist,
            album = album,
            albumKey = "",
            hue = hue,
            seed = seed,
            artUrl = artUrl,
            externalStreamSource = cleanSource,
            externalSaveUrl = saveUrl?.takeIf { it.isNotBlank() },
            externalSaveKind = saveKind?.takeIf { it.isNotBlank() },
        )
        music.playTrackList(listOf(item), 0, cleanSource, shuffleOn = false)
    }

    private fun currentTasteProfile(): TasteProfile = GlobalRadioEngine.buildTasteProfile(
        likedSongs = likedSongs.value,
        recentSongs = recentSongs.value,
        favoriteArtists = favoriteArtists.value,
        libraryTracks = catalog.value.allTracks,
        feedback = tasteFeedbackStore.snapshot(),
    )

    fun refreshGlobalRadioSubtitle() {
        val subtitle = GlobalRadioEngine.buildTasteSubtitle(currentTasteProfile())
        if (globalRadioSubtitle.value != subtitle) {
            globalRadioSubtitle.value = subtitle
        }
    }

    private fun recordGlobalRadioPlayed(track: TrackItem) {
        val vid = track.externalVideoId.trim()
        if (vid.length == 11) {
            globalRadioSessionVideoIds.add(vid)
            while (globalRadioSessionVideoIds.size > 200) {
                globalRadioSessionVideoIds.remove(globalRadioSessionVideoIds.first())
            }
        }
        val sig = canonicalRadioTrackSignature(track.artist, track.title)
        if (sig.isNotEmpty()) {
            globalRadioSessionSignatures.add(sig)
            while (globalRadioSessionSignatures.size > 200) {
                globalRadioSessionSignatures.remove(globalRadioSessionSignatures.first())
            }
        }
    }

    private fun handleMusicTrackFeedback(track: TrackItem, kind: TrackFeedbackKind) {
        scope.launch(Dispatchers.IO) {
            tasteFeedbackStore.recordFeedback(track, kind)
            refreshGlobalRadioSubtitle()
        }
        if ((kind == TrackFeedbackKind.QuickSkip || kind == TrackFeedbackKind.Disliked) &&
            musicState.value.sourceLabel == GLOBAL_RADIO_SOURCE_LABEL
        ) {
            val normArtist = fold(ExternalDiscoveryApi.extractPrimaryArtist(track.artist).ifBlank { track.artist })
            music.pruneArtistFromUpNext(normArtist)
        }
    }

    /** Marks the active radio track as not-for-me, prunes that artist from Up Next, and skips. */
    fun dislikeCurrentRadioTrack() {
        val track = musicState.value.currentTrack ?: return
        handleMusicTrackFeedback(track, TrackFeedbackKind.Disliked)
        notice.value = if (track.artist.isNotBlank()) {
            "Got it — playing less like ${track.artist}"
        } else {
            "Got it — skipping similar tracks"
        }
        music.next()
    }

    /**
     * Launches (or refreshes) Global Radio: an endless, novelty-first personalized station built
     * from multi-seed collaborative filtering + related-artist discovery + real-time taste learning.
     */
    fun startGlobalRadio(freshMix: Boolean = true) {
        if (settings.value.privateRouting) {
            notice.value = "Global Radio needs external discovery (Private routing is on)."
            playSavedLibraryMusic(shuffle = true)
            return
        }
        radioStartJob?.cancel()
        radioBackgroundJob?.cancel()
        val runBackgroundJob = SupervisorJob(scope.coroutineContext[Job])
        radioBackgroundJob = runBackgroundJob
        globalRadioLoading.value = true
        notice.value = if (freshMix) "Tuning Global Radio to your taste…" else "Refreshing Global Radio…"
        // Pre-warm lightweight sw.js_data VISITOR_DATA in parallel with radio seed discovery so
        // Track 0 skips an extra round-trip when playback opens.
        scope.launch(runBackgroundJob + Dispatchers.IO) {
            runCatching { ExternalDiscoveryApi.warmYouTubeVisitorData() }
        }
        radioStartJob = scope.launch {
            val playbackStarted = CompletableDeferred<Unit>()
            try {
                val batch = buildGlobalRadioBatch(
                    excludeVideoIds = emptySet(),
                    desiredCount = 22,
                    fastStart = true,
                    playbackStarted = playbackStarted,
                    runBackgroundJob = runBackgroundJob,
                )
                if (batch.isNotEmpty() && runBackgroundJob.isActive) {
                    recordGlobalRadioPlayed(batch.first())
                    music.playTrackList(
                        items = batch,
                        startIndex = -1,
                        sourceLabel = GLOBAL_RADIO_SOURCE_LABEL,
                        shuffleOn = false,
                    )
                    music.ensureAutoplayEnabled(refillNow = false)
                    playbackStarted.complete(Unit)
                    refreshGlobalRadioSubtitle()
                    notice.value = "Global Radio · ${batch.first().title}"
                } else {
                    runBackgroundJob.cancel()
                    playbackStarted.cancel()
                    if (radioBackgroundJob === runBackgroundJob) {
                        notice.value = "Could not reach Global Radio right now."
                    }
                }
            } catch (e: Exception) {
                runBackgroundJob.cancel()
                playbackStarted.cancel()
                if (e is CancellationException) throw e
                if (radioBackgroundJob === runBackgroundJob) {
                    notice.value = "Could not start Global Radio right now."
                }
            } finally {
                if (radioBackgroundJob === runBackgroundJob) {
                    globalRadioLoading.value = false
                }
            }
        }
    }

    private suspend fun buildGlobalRadioBatch(
        excludeVideoIds: Set<String>,
        desiredCount: Int = 18,
        fastStart: Boolean = false,
        playbackStarted: CompletableDeferred<Unit>? = null,
        runBackgroundJob: Job? = null,
    ): List<TrackItem> = withContext(Dispatchers.IO) {
        val profile = currentTasteProfile()
        val feedback = tasteFeedbackStore.snapshot()
        var seeds = GlobalRadioEngine.selectDiverseSeeds(
            profile = profile,
            targetCount = 5,
            recentSeedKeys = recentGlobalRadioSeeds.toSet(),
        )
        // Cold-start fallback for brand-new users with no likes, history, or library yet.
        if (seeds.isEmpty()) {
            val discoverPool = musicDiscoverData.value?.songs?.takeIf { it.isNotEmpty() }
                ?: withTimeoutOrNull(5_500L) {
                    runCatching {
                        ExternalDiscoveryApi.discoverMusic(mood = "featured", seedArtists = emptyList()).songs
                    }.getOrDefault(emptyList())
                }.orEmpty()
            seeds = discoverPool.shuffled().take(4).map { song ->
                RadioSeed(
                    kind = RadioSeedKind.DiscoveryFallback,
                    artist = song.artist,
                    title = song.title,
                    weight = 1.5,
                )
            }
        }
        if (seeds.isEmpty()) return@withContext emptyList()

        for (seed in seeds) {
            recentGlobalRadioSeeds.addLast(seed.stableKey)
            while (recentGlobalRadioSeeds.size > 14) recentGlobalRadioSeeds.removeFirst()
        }

        val allExcludedVids = excludeVideoIds + globalRadioSessionVideoIds
        val libraryArtists = profile.artistAffinities
            .filterValues { it.libraryTrackCount > 0 || it.likedTrackCount > 0 }
            .keys
        val discoveredArtistPages = CopyOnWriteArrayList<Pair<RadioSeed, YtmArtistPage>>()

        suspend fun fetchPrimarySeed(seed: RadioSeed): List<RadioCandidate> {
            val perSeed = ArrayList<RadioCandidate>(40)
            when {
                seed.title.isNotBlank() || seed.videoId.length == 11 -> {
                    val picks = withTimeoutOrNull(5_500L) {
                        ExternalDiscoveryApi.fetchRadioNext(
                            seedVideoId = seed.videoId.takeIf { it.length == 11 },
                            artist = seed.artist,
                            title = seed.title,
                            excludeVideoIds = allExcludedVids,
                            limit = 26,
                        )
                    }.orEmpty()
                    picks.forEachIndexed { idx, pick ->
                        perSeed.add(RadioCandidate(pick, seed, rankInPool = idx, fromRelatedArtist = false))
                    }
                }
                else -> {
                    val page = withTimeoutOrNull(5_000L) {
                        ExternalDiscoveryApi.loadYtmArtist(
                            browseId = seed.browseId.takeIf { it.isNotBlank() },
                            artistName = seed.artist,
                        )
                    }
                    if (page != null) {
                        discoveredArtistPages.add(seed to page)
                        val pid = page.radioPlaylistId.ifBlank { seed.radioPlaylistId }
                        val picks = if (pid.isNotBlank()) {
                            withTimeoutOrNull(5_000L) {
                                ExternalDiscoveryApi.fetchPlaylistRadio(
                                    playlistId = pid,
                                    params = page.radioParams.ifBlank { seed.radioParams },
                                    seedVideoId = page.radioVideoId,
                                    excludeVideoIds = allExcludedVids,
                                    limit = 28,
                                )
                            }.orEmpty()
                        } else {
                            val topSong = page.topSongs.firstOrNull { it.videoId.length == 11 }
                            if (topSong != null) {
                                withTimeoutOrNull(5_000L) {
                                    ExternalDiscoveryApi.fetchRadioNext(
                                        seedVideoId = topSong.videoId,
                                        artist = seed.artist,
                                        title = topSong.title,
                                        excludeVideoIds = allExcludedVids,
                                        limit = 24,
                                    )
                                }.orEmpty()
                            } else {
                                emptyList()
                            }
                        }
                        picks.forEachIndexed { idx, pick ->
                            perSeed.add(RadioCandidate(pick, seed, rankInPool = idx, fromRelatedArtist = false))
                        }
                    }
                }
            }
            return perSeed
        }

        suspend fun fetchRelatedArtistBridgeCandidates(
            seed: RadioSeed,
            page: YtmArtistPage,
            excludedVids: Set<String>,
        ): List<RadioCandidate> {
            val novelRelated = page.relatedArtists
                .filter { rel ->
                    val norm = fold(rel.name)
                    norm.isNotEmpty() && norm !in libraryArtists &&
                        (feedback.artistAdjustments[norm] ?: 0.0) > -2.0
                }
                .shuffled()
                .firstOrNull()
                ?: return emptyList()
            val relPage = withTimeoutOrNull(4_500L) {
                ExternalDiscoveryApi.loadYtmArtist(
                    browseId = novelRelated.browseId.takeIf { it.isNotBlank() },
                    artistName = novelRelated.name,
                )
            } ?: return emptyList()
            val bridgeSeed = RadioSeed(
                kind = RadioSeedKind.RelatedBridge,
                artist = seed.artist,
                weight = (seed.weight * 0.92).coerceAtLeast(1.4),
            )
            val relPicks = if (relPage.radioPlaylistId.isNotBlank()) {
                withTimeoutOrNull(4_500L) {
                    ExternalDiscoveryApi.fetchPlaylistRadio(
                        playlistId = relPage.radioPlaylistId,
                        params = relPage.radioParams,
                        seedVideoId = relPage.radioVideoId,
                        excludeVideoIds = excludedVids,
                        limit = 16,
                    )
                }.orEmpty()
            } else {
                relPage.topSongs.take(8).mapNotNull { song ->
                    if (song.videoId.length != 11) return@mapNotNull null
                    RadioTrackSuggestion(
                        videoId = song.videoId,
                        title = song.title,
                        artist = song.artist.ifBlank { relPage.name },
                        album = song.album,
                        durationSecs = 210,
                        artUrl = song.artUrl,
                    )
                }
            }
            return relPicks.mapIndexed { idx, pick ->
                RadioCandidate(pick, bridgeSeed, rankInPool = idx, fromRelatedArtist = true)
            }
        }

        suspend fun mergeLateCandidatesIntoActiveQueue(lateCandidates: List<RadioCandidate>, maxToMerge: Int) {
            if (lateCandidates.isEmpty()) return
            if (runBackgroundJob != null && !runBackgroundJob.isActive) return
            playbackStarted?.let { gate ->
                runCatching { gate.await() }.onFailure { return }
            }
            if (runBackgroundJob != null && !runBackgroundJob.isActive) return
            val queuedVids = musicState.value.queue
                .mapNotNull { it.externalVideoId.takeIf { id -> id.length == 11 } }
                .toSet()
            val rankedLate = GlobalRadioEngine.rankAndSequence(
                candidates = lateCandidates,
                profile = profile,
                feedback = feedback,
                sessionPlayedVideoIds = allExcludedVids + queuedVids,
                sessionPlayedSignatures = globalRadioSessionSignatures,
                desiredCount = maxToMerge,
            )
            val tracks = globalRadioTrackItemsFromRanked(rankedLate)
            if (tracks.isNotEmpty()) {
                withContext(Dispatchers.Main.immediate) {
                    if (runBackgroundJob != null && !runBackgroundJob.isActive) return@withContext
                    music.mergeRadioTracksIntoUpNext(tracks, expectedSourceLabel = GLOBAL_RADIO_SOURCE_LABEL)
                }
            }
        }

        val candidates: List<RadioCandidate> = if (fastStart) {
            val handledBridgeArtists = ConcurrentHashMap.newKeySet<String>()
            val bgParent = runBackgroundJob ?: SupervisorJob(scope.coroutineContext[Job])
            fun launchBridgeForNewPages() {
                if (!bgParent.isActive) return
                val pending = discoveredArtistPages.filter { (_, page) ->
                    handledBridgeArtists.add(page.browseId.ifBlank { fold(page.name) })
                }
                if (pending.isEmpty()) return
                scope.launch(bgParent + Dispatchers.IO) {
                    val bridgeCandidates = ArrayList<RadioCandidate>(32)
                    coroutineScope {
                        val bridgeJobs = pending.map { (seed, page) ->
                            async { fetchRelatedArtistBridgeCandidates(seed, page, allExcludedVids) }
                        }
                        for (j in bridgeJobs) bridgeCandidates.addAll(j.await())
                    }
                    mergeLateCandidatesIntoActiveQueue(bridgeCandidates, maxToMerge = 8)
                }
            }

            val gathered = GlobalRadioEngine.gatherSeedsFastStart(
                seeds = seeds,
                backgroundScope = scope,
                parentJob = bgParent,
                softDeadlineMs = 1_800L,
                consensusGraceMs = 350L,
                hardDeadlineMs = 6_000L,
                minInitialSeeds = 2,
                minInitialCandidates = 10,
                fetchSeed = { seed -> fetchPrimarySeed(seed) },
                onLateCandidates = { lateBatch ->
                    mergeLateCandidatesIntoActiveQueue(lateBatch, maxToMerge = 10)
                    launchBridgeForNewPages()
                },
            )
            if (gathered.initialCandidates.isNotEmpty()) {
                launchBridgeForNewPages()
            }
            gathered.initialCandidates
        } else {
            val collected = ArrayList<RadioCandidate>(140)
            coroutineScope {
                val jobs = seeds.map { seed -> async { fetchPrimarySeed(seed) } }
                for (job in jobs) {
                    collected.addAll(job.await())
                }
                // Background refill can safely run 1-hop related-artist expansion concurrently.
                if (discoveredArtistPages.isNotEmpty()) {
                    val bridgeJobs = discoveredArtistPages.map { (seed, page) ->
                        async { fetchRelatedArtistBridgeCandidates(seed, page, allExcludedVids) }
                    }
                    for (job in bridgeJobs) {
                        collected.addAll(job.await())
                    }
                }
            }
            collected
        }

        val ranked = GlobalRadioEngine.rankAndSequence(
            candidates = candidates,
            profile = profile,
            feedback = feedback,
            sessionPlayedVideoIds = allExcludedVids,
            sessionPlayedSignatures = globalRadioSessionSignatures,
            desiredCount = desiredCount,
        )
        globalRadioTrackItemsFromRanked(ranked)
    }

    private fun globalRadioTrackItemsFromRanked(ranked: List<RankedRadioPick>): List<TrackItem> =
        ranked.map { pick ->
            val s = pick.suggestion
            val itemSeed = sleeveHash("${s.artist}|${s.album}|${s.title}|${s.videoId}")
            val hue = ((itemSeed % 360L).toInt() + 360) % 360
            val key = "ext:global-radio:${s.videoId}"
            if (s.album.isNotBlank() && s.artUrl.isNotBlank()) {
                ExternalDiscoveryApi.rememberAlbumArtUrl(s.artist, s.album, s.artUrl)
            }
            TrackItem(
                entry = Entry(
                    key = key,
                    id = key,
                    title = s.title,
                    size = 0L,
                    sha256 = "",
                    local = false,
                    streamUrl = "",
                    music = MusicMeta(
                        title = s.title,
                        artist = s.artist.takeIf { it.isNotBlank() },
                    ),
                ),
                title = s.title,
                artist = s.artist,
                album = s.album,
                albumKey = "",
                hue = hue,
                seed = itemSeed,
                artUrl = s.artUrl,
                externalStreamSource = pick.reason,
                externalSaveUrl = "https://www.youtube.com/watch?v=${s.videoId}",
                externalSaveKind = "youtube",
                externalVideoId = s.videoId,
            )
        }

    private suspend fun buildAutoplayRadioBatch(
        seed: TrackItem,
        excludeVideoIds: Set<String>,
    ): List<TrackItem> {
        if (musicState.value.sourceLabel == GLOBAL_RADIO_SOURCE_LABEL) {
            val globalBatch = buildGlobalRadioBatch(excludeVideoIds = excludeVideoIds, desiredCount = 18)
            if (globalBatch.isNotEmpty()) return globalBatch
        }
        val radioPicks = ExternalDiscoveryApi.fetchRadioNext(
            seedVideoId = seed.externalVideoId.takeIf { it.isNotBlank() },
            artist = seed.artist,
            title = seed.title,
            excludeVideoIds = excludeVideoIds,
            limit = 20,
        )
        val out = radioTrackItemsFromSuggestions(radioPicks, streamSource = "Autoplay · Radio")
        // Offline fallback: continue seamlessly from unqueued tracks in the local library.
        if (out.isEmpty()) {
            val libraryTracks = catalog.value.reachableTracks
            if (libraryTracks.isNotEmpty()) {
                val seedKey = seed.artist.takeIf { it.isNotBlank() }?.let(::libraryArtistKey)
                val sameArtist = libraryTracks.filter { seedKey != null && libraryArtistKey(it.artist) == seedKey }
                val others = libraryTracks.filter { seedKey == null || libraryArtistKey(it.artist) != seedKey }.shuffled()
                val fallback = ArrayList<TrackItem>()
                (sameArtist.shuffled() + others).take(12).forEach { row ->
                    fallback.add(trackItemFromRow(row))
                }
                return fallback
            }
        }
        return out
    }

    private fun radioTrackItemsFromSuggestions(
        radioPicks: List<RadioTrackSuggestion>,
        streamSource: String,
    ): List<TrackItem> {
        if (radioPicks.isEmpty()) return emptyList()
        val libraryTracks = catalog.value.allTracks.filter { isPlayableMusicEntry(it.entry) }
        val byArtistTitle = HashMap<String, TrackRow>(libraryTracks.size)
        for (row in libraryTracks) {
            val sig = "${fold(row.artist)}|${fold(row.name)}"
            if (sig != "|" && !byArtistTitle.containsKey(sig)) {
                byArtistTitle[sig] = row
            }
        }
        val out = ArrayList<TrackItem>(radioPicks.size)
        val seenKeys = HashSet<String>(radioPicks.size)
        for (pick in radioPicks) {
            val sig = "${fold(pick.artist)}|${fold(pick.title)}"
            val localMatch = byArtistTitle[sig]
            val item = if (localMatch != null) {
                trackItemFromRow(localMatch)
            } else {
                val itemSeed = sleeveHash("${pick.artist}|${pick.album}|${pick.title}|${pick.videoId}")
                val hue = ((itemSeed % 360L).toInt() + 360) % 360
                val key = "ext:radio:${pick.videoId}"
                val entry = Entry(
                    key = key,
                    id = key,
                    title = pick.title,
                    size = 0L,
                    sha256 = "",
                    local = false,
                    streamUrl = "",
                    music = MusicMeta(
                        title = pick.title,
                        artist = pick.artist.takeIf { it.isNotBlank() },
                    ),
                )
                if (pick.album.isNotBlank() && pick.artUrl.isNotBlank()) {
                    ExternalDiscoveryApi.rememberAlbumArtUrl(pick.artist, pick.album, pick.artUrl)
                }
                TrackItem(
                    entry = entry,
                    title = pick.title,
                    artist = pick.artist,
                    album = pick.album,
                    albumKey = "",
                    hue = hue,
                    seed = itemSeed,
                    artUrl = pick.artUrl,
                    externalStreamSource = streamSource,
                    externalSaveUrl = "https://www.youtube.com/watch?v=${pick.videoId}",
                    externalSaveKind = "youtube",
                    externalVideoId = pick.videoId,
                )
            }
            if (seenKeys.add(item.key)) {
                out.add(item)
            }
        }
        return out
    }

    /** Starts an instant infinite Song Radio station seeded from [seedTrack]. */
    fun startSongRadio(seedTrack: TrackItem) {
        radioStartJob?.cancel()
        radioBackgroundJob?.cancel()
        val label = "${seedTrack.title.ifBlank { "Song" }} · Radio"
        music.playTrackList(listOf(seedTrack), 0, label, shuffleOn = false)
        music.ensureAutoplayEnabled(refillNow = true)
        notice.value = "Started $label"
    }

    /**
     * Starts an infinite Artist Radio station (preferring YouTube Music's curated RDEM Artist Radio mix,
     * falling back to RDAMVM song radio on the artist's top track, or local library tracks when offline).
     */
    fun startArtistRadio(
        artistName: String,
        browseId: String = "",
        radioPlaylistId: String = "",
        radioParams: String = "",
        radioVideoId: String = "",
        fallbackSongs: List<YtmSongItem> = emptyList(),
    ) {
        val cleanName = artistName.trim()
        if (cleanName.isEmpty() && browseId.isBlank()) return
        val artistKey = cleanName.takeIf { it.isNotEmpty() }?.let(::libraryArtistKey)
        val label = "${cleanName.ifBlank { "Artist" }} · Radio"
        radioStartJob?.cancel()
        radioBackgroundJob?.cancel()
        notice.value = "Starting $label…"
        radioStartJob = scope.launch {
            try {
                var pid = radioPlaylistId.trim()
                var params = radioParams.trim()
                var rvid = radioVideoId.trim()
                var songsPool = fallbackSongs
                if (pid.isEmpty()) {
                    val page = ExternalDiscoveryApi.loadYtmArtist(
                        browseId = browseId.takeIf { it.isNotBlank() },
                        artistName = cleanName,
                    )
                    if (page != null) {
                        pid = page.radioPlaylistId
                        params = page.radioParams
                        rvid = page.radioVideoId
                        if (songsPool.isEmpty()) songsPool = page.topSongs
                    }
                }
                val picks = if (pid.isNotEmpty()) {
                    ExternalDiscoveryApi.fetchPlaylistRadio(
                        playlistId = pid,
                        params = params,
                        seedVideoId = rvid,
                        limit = 35,
                    )
                } else {
                    emptyList()
                }
                var stationItems = radioTrackItemsFromSuggestions(picks, streamSource = label)
                if (stationItems.isEmpty()) {
                    val topSeed = songsPool.firstOrNull { it.videoId.length == 11 }
                    val localSeed = artistKey?.let { key -> catalog.value.reachableTracks.firstOrNull { libraryArtistKey(it.artist) == key } }
                    val seedItem = topSeed?.let {
                        SavedSongRecord.fromYtmSong(it, fallbackArtist = cleanName)?.toPlayableTrackItem(catalog.value)
                    } ?: localSeed?.let { trackItemFromRow(it) }
                    val seedPicks = ExternalDiscoveryApi.fetchRadioNext(
                        seedVideoId = topSeed?.videoId,
                        artist = cleanName,
                        title = topSeed?.title ?: localSeed?.name.orEmpty(),
                        limit = 25,
                    )
                    val radioItems = radioTrackItemsFromSuggestions(seedPicks, streamSource = label)
                    stationItems = buildList {
                        if (seedItem != null) add(seedItem)
                        radioItems.forEach { item -> if (none { it.key == item.key }) add(item) }
                    }
                }
                if (stationItems.isEmpty()) {
                    val localArtistTracks = catalog.value.reachableTracks
                        .filter { artistKey != null && libraryArtistKey(it.artist) == artistKey }
                        .shuffled()
                        .map { trackItemFromRow(it) }
                    stationItems = localArtistTracks
                }
                if (stationItems.isNotEmpty()) {
                    music.playTrackList(stationItems, -1, label, shuffleOn = false)
                    music.ensureAutoplayEnabled(refillNow = false)
                    notice.value = "Playing $label"
                } else {
                    notice.value = "Could not start radio for $cleanName right now."
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                notice.value = "Could not start radio for $cleanName right now."
            }
        }
    }

    private fun trackItemFromRow(row: TrackRow): TrackItem = TrackItem(
        entry = row.entry,
        title = row.name,
        artist = row.artist,
        album = row.albumName,
        albumKey = row.album.key,
        hue = row.album.hue,
        seed = row.album.seed,
        trackNo = row.number,
        disc = row.item.season,
        track = row.item.episode,
    )

    fun searchMusicCatalog(rawQuery: String) {
        val q = rawQuery.trim()
        ytmSearchJob?.cancel()
        val seq = ++ytmSearchSeq
        if (q.length < 2 || q.startsWith("@") || isSearchLink(q)) {
            ytmSearch.value = YtmSearchResult("")
            ytmSearchBusy.value = false
            return
        }
        ytmSearchBusy.value = true
        ytmSearchJob = scope.launch {
            try {
                val result = ExternalDiscoveryApi.searchYouTubeMusic(q)
                if (seq == ytmSearchSeq) {
                    ytmSearch.value = result
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            } finally {
                if (seq == ytmSearchSeq) {
                    ytmSearchBusy.value = false
                }
            }
        }
    }

    fun openExternalArtist(browseId: String = "", name: String, artUrl: String = "") {
        val cleanName = name.trim()
        val cleanId = browseId.trim()
        if (cleanName.isEmpty() && cleanId.isEmpty()) return
        pushScreen(Screen.ExternalArtistDetail(browseId = cleanId, name = cleanName, artUrl = artUrl))
    }

    fun openExternalAlbum(browseId: String = "", title: String, artist: String = "", artUrl: String = "") {
        val cleanTitle = title.trim()
        val cleanArtist = artist.trim()
        val cleanId = browseId.trim()
        if (cleanTitle.isEmpty() && cleanId.isEmpty()) return
        // Prefer the user's downloaded local library album directly so locally saved albums
        // always open instantaneously and never depend on clearnet/relay availability.
        val localMatch = catalog.value.findAlbumByMeta(cleanTitle, cleanArtist)
        if (localMatch != null && localMatch.saved > 0) {
            pushScreen(Screen.AlbumDetail(localMatch.key))
            return
        }
        pushScreen(
            Screen.ExternalAlbumDetail(
                browseId = cleanId,
                title = cleanTitle,
                artist = cleanArtist,
                artUrl = artUrl,
            ),
        )
    }

    fun playYtmSongList(
        songs: List<YtmSongItem>,
        startIndex: Int = 0,
        sourceLabel: String = "Music",
        shuffleOn: Boolean? = null,
    ) {
        if (songs.isEmpty()) return
        val libraryTracks = catalog.value.allTracks.filter { isPlayableMusicEntry(it.entry) }
        val byArtistTitle = HashMap<String, TrackRow>(libraryTracks.size)
        for (row in libraryTracks) {
            val sig = "${fold(row.artist)}|${fold(row.name)}"
            if (sig != "|" && !byArtistTitle.containsKey(sig)) {
                byArtistTitle[sig] = row
            }
        }
        val items = songs.mapIndexed { idx, song ->
            val sig = "${fold(song.artist)}|${fold(song.title)}"
            val localMatch = byArtistTitle[sig]
            if (localMatch != null) {
                trackItemFromRow(localMatch)
            } else {
                val seed = sleeveHash("${song.artist}|${song.album}|${song.title}|${song.videoId}")
                val hue = ((seed % 360L).toInt() + 360) % 360
                val key = if (song.videoId.isNotBlank()) "ext:ytm:${song.videoId}" else "ext:itunes:${seed.toUInt()}"
                val entry = Entry(
                    key = key,
                    id = key,
                    title = song.title,
                    size = 0L,
                    sha256 = "",
                    local = false,
                    streamUrl = "",
                    music = MusicMeta(
                        title = song.title,
                        artist = song.artist.takeIf { it.isNotBlank() },
                    ),
                )
                if (song.album.isNotBlank() && song.artUrl.isNotBlank()) {
                    ExternalDiscoveryApi.rememberAlbumArtUrl(song.artist, song.album, song.artUrl)
                }
                TrackItem(
                    entry = entry,
                    title = song.title,
                    artist = song.artist,
                    album = song.album,
                    albumKey = "",
                    hue = hue,
                    seed = seed,
                    trackNo = (idx + 1).toString().padStart(2, '0'),
                    disc = 1,
                    track = idx + 1,
                    artUrl = song.artUrl,
                    albumBrowseId = song.albumBrowseId,
                    externalStreamSource = "Streaming",
                    externalSaveUrl = song.videoId.takeIf { it.isNotBlank() }?.let { "https://www.youtube.com/watch?v=$it" },
                    externalSaveKind = if (song.videoId.isNotBlank()) "youtube" else null,
                    externalVideoId = song.videoId,
                    expectedDurationSec = song.durationSecs,
                )
            }
        }
        music.playTrackList(items, startIndex, sourceLabel, shuffleOn = shuffleOn)
        val started = if (startIndex in items.indices) items[startIndex] else items.firstOrNull()
        if (started != null && started.isExternalStream && started.album.isBlank()) {
            enrichStreamingTrackAlbum(started)
        }
    }

    private fun enrichStreamingTrackAlbum(track: TrackItem) {
        if (!track.isExternalStream) return
        scope.launch {
            val meta = runCatching {
                ExternalDiscoveryApi.resolveTrackAlbumMeta(
                    videoId = track.externalVideoId.takeIf { it.isNotBlank() },
                    artist = track.artist,
                    title = track.title,
                    albumBrowseId = track.albumBrowseId,
                )
            }.getOrNull() ?: return@launch
            val resolvedAlbum = meta.album.trim()
            val resolvedArtist = meta.artist.trim().ifBlank { track.artist }
            val resolvedArt = meta.artUrl.trim().ifBlank { track.artUrl }
            if (resolvedAlbum.isNotBlank() && resolvedArt.isNotBlank()) {
                ExternalDiscoveryApi.rememberAlbumArtUrl(resolvedArtist, resolvedAlbum, resolvedArt)
            }
            if (resolvedAlbum.isNotBlank() || resolvedArt != track.artUrl || meta.albumBrowseId.isNotBlank()) {
                music.updateTrackMetadata(
                    trackKey = track.key,
                    album = resolvedAlbum.takeIf { it.isNotBlank() },
                    artist = resolvedArtist.takeIf { it.isNotBlank() && track.artist.isBlank() },
                    artUrl = resolvedArt.takeIf { it.isNotBlank() && track.artUrl.isBlank() },
                    albumBrowseId = meta.albumBrowseId.takeIf { it.isNotBlank() },
                    trackNumber = meta.trackNumber,
                )
            }
        }
    }

    private fun nextTrackNumberForAlbum(artist: String, album: String): Int {
        val artistKey = artist.takeIf { it.isNotBlank() }?.let(::libraryArtistKey)
        val fAlbum = fold(album)
        if (fAlbum.isEmpty()) return 1
        val existing = catalog.value.albums.firstOrNull { tile ->
            fold(tile.album.ifBlank { tile.title }) == fAlbum &&
                (artistKey == null || libraryArtistKey(tile.artist) == artistKey)
        } ?: return 1
        val maxEp = existing.items.mapNotNull { it.episode }.maxOrNull() ?: existing.items.size
        return (maxEp + 1).coerceIn(1, 999)
    }

    fun saveYtmSongToLibrary(song: YtmSongItem) {
        val initialArtist = song.artist.trim().ifBlank { "YouTube" }
        val cleanTitle = song.title.trim().ifBlank { song.videoId }
        val initialAlbum = song.album.trim()
        val watchUrl = "https://www.youtube.com/watch?v=${song.videoId}"
        val trackKeys = streamSaveLookupKeys("ext:ytm:${song.videoId}", song.videoId, initialArtist, cleanTitle)
        streamingSubmittingKeys.value = streamingSubmittingKeys.value + trackKeys
        notice.value = "Saving $cleanTitle to Music library…"
        scope.launch {
            val needsAlbumResolve = initialAlbum.isBlank() || initialAlbum.equals(cleanTitle, ignoreCase = true)
            val resolvedMeta = if (needsAlbumResolve) {
                withTimeoutOrNull(5_000L) {
                    runCatching {
                        ExternalDiscoveryApi.resolveTrackAlbumMeta(
                            videoId = song.videoId,
                            artist = song.artist,
                            title = cleanTitle,
                            albumBrowseId = song.albumBrowseId,
                        )
                    }.getOrNull()
                }
            } else {
                null
            }
            val cleanArtist = resolvedMeta?.artist?.trim()?.takeIf { it.isNotBlank() && song.artist.isBlank() }
                ?: initialArtist
            val cleanAlbum = resolvedMeta?.album?.trim()?.takeIf { it.isNotBlank() }
                ?: initialAlbum.ifBlank { cleanTitle }
            val year = resolvedMeta?.year?.trim()?.takeIf { it.length == 4 }
            val bestArtUrl = song.artUrl.trim().ifBlank { resolvedMeta?.artUrl.orEmpty().trim() }
            if (bestArtUrl.isNotBlank()) {
                ExternalDiscoveryApi.rememberAlbumArtUrl(cleanArtist, cleanAlbum, bestArtUrl)
            }
            val trackNumber = resolvedMeta?.trackNumber?.takeIf { it > 0 }
                ?: nextTrackNumberForAlbum(cleanArtist, cleanAlbum)
            if (status.value?.apiUrl.isNullOrBlank()) {
                withTimeoutOrNull(4_000L) {
                    status.first { !it?.apiUrl.isNullOrBlank() }
                }
            }
            if (!status.value?.apiUrl.isNullOrBlank() && song.videoId.length == 11) {
                val direct = acquireResolvedYouTubeTrack(
                    videoId = song.videoId,
                    title = cleanTitle,
                    artist = cleanArtist,
                    album = cleanAlbum,
                    year = year,
                    track = trackNumber,
                    disc = 1,
                )
                if (direct != null && direct.isSuccess) {
                    direct.getOrNull()?.let { job ->
                        bindStreamingSaveJob(trackKeys, job)
                        recordSubmittedJob(job)
                        notice.value = "Saving $cleanTitle to Music library…"
                    }
                    return@launch
                }
                loopbackApi.mirrorYouTube(
                    artist = cleanArtist,
                    album = cleanAlbum,
                    year = year,
                    tracks = listOf(YouTubeTrackInput(videoId = song.videoId, title = cleanTitle, track = trackNumber, disc = 1)),
                ).fold(
                    onSuccess = { job ->
                        bindStreamingSaveJob(trackKeys, job)
                        recordSubmittedJob(job)
                        notice.value = "Saving $cleanTitle to Music library…"
                    },
                    onFailure = {
                        acquireMusicUrlDirectly(
                            url = watchUrl,
                            title = cleanTitle,
                            artist = cleanArtist,
                            album = cleanAlbum,
                            year = year,
                            track = trackNumber,
                            disc = 1,
                            trackKeys = trackKeys,
                        )
                    },
                )
            } else {
                acquireMusicUrlDirectly(
                    url = watchUrl,
                    title = cleanTitle,
                    artist = cleanArtist,
                    album = cleanAlbum,
                    year = year,
                    track = trackNumber,
                    disc = 1,
                    trackKeys = trackKeys,
                )
            }
        }
    }

    fun saveYtmAlbumToLibrary(album: YtmAlbumPage) {
        if (album.tracks.isEmpty()) return
        val cleanArtist = album.artist.trim().ifBlank { "YouTube" }
        val cleanAlbum = album.title.trim().ifBlank { "Album" }
        val cleanYear = album.year.trim().takeIf { it.isNotBlank() }
        if (album.artUrl.isNotBlank()) {
            ExternalDiscoveryApi.rememberAlbumArtUrl(cleanArtist, cleanAlbum, album.artUrl)
        }
        val trackInputs = album.tracks.mapIndexed { idx, t ->
            YouTubeTrackInput(videoId = t.videoId, title = t.title, track = idx + 1, disc = 1)
        }
        notice.value = "Saving $cleanAlbum (${trackInputs.size} tracks) to Music library…"
        scope.launch {
            if (status.value?.apiUrl.isNullOrBlank()) {
                withTimeoutOrNull(4_000L) {
                    status.first { !it?.apiUrl.isNullOrBlank() }
                }
            }
            val fallbackInputs = mutableListOf<YouTubeTrackInput>()
            var directCount = 0
            if (!ExternalDiscoveryApi.isFailClosed() && !status.value?.apiUrl.isNullOrBlank()) {
                for (input in trackInputs) {
                    val direct = acquireResolvedYouTubeTrack(
                        videoId = input.videoId,
                        title = input.title,
                        artist = cleanArtist,
                        album = cleanAlbum,
                        year = cleanYear,
                        track = input.track,
                        disc = input.disc,
                    )
                    val job = direct?.getOrNull()
                    if (job != null) {
                        recordSubmittedJob(job)
                        directCount++
                    } else {
                        fallbackInputs.add(input)
                    }
                }
            } else {
                fallbackInputs.addAll(trackInputs)
            }
            if (fallbackInputs.isEmpty()) {
                if (directCount > 0) {
                    notice.value = "Saving $cleanAlbum ($directCount tracks) to Music library…"
                }
                return@launch
            }
            loopbackApi.mirrorYouTube(
                artist = cleanArtist,
                album = cleanAlbum,
                year = cleanYear,
                tracks = fallbackInputs,
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    notice.value = "Saving $cleanAlbum to Music library…"
                },
                onFailure = {
                    // Fallback to direct music acquire per track if relay YouTube mirror isn't enabled.
                    fallbackInputs.forEach { t ->
                        acquireMusicUrlDirectly(
                            url = "https://www.youtube.com/watch?v=${t.videoId}",
                            title = t.title,
                            artist = cleanArtist,
                            album = cleanAlbum,
                            year = cleanYear,
                            track = t.track,
                            disc = t.disc,
                        )
                    }
                },
            )
        }
    }

    fun streamFullSong(
        id: String,
        title: String,
        artist: String,
        album: String = "",
        artUrl: String = "",
        videoId: String? = null,
        sourceLabel: String = "Streaming",
    ) {
        val extKey = "ext:$id"
        if (music.state.value.currentTrack?.key == extKey) {
            music.togglePlayPause()
            return
        }
        val cleanTitle = title.trim().ifBlank { "Audio stream" }
        val cleanArtist = artist.trim()
        val cleanAlbum = album.trim()
        val cleanSource = sourceLabel.trim().ifBlank { "Streaming" }
        if (cleanAlbum.isNotBlank() && artUrl.isNotBlank()) {
            ExternalDiscoveryApi.rememberAlbumArtUrl(cleanArtist, cleanAlbum, artUrl)
        }
        val seed = sleeveHash("$cleanArtist|$cleanAlbum|$cleanTitle|$id")
        val hue = ((seed % 360L).toInt() + 360) % 360
        val placeholderEntry = Entry(
            key = extKey,
            id = extKey,
            title = cleanTitle,
            size = 0L,
            sha256 = "",
            local = false,
            streamUrl = "",
            music = MusicMeta(
                title = cleanTitle,
                artist = cleanArtist.takeIf { it.isNotBlank() },
            ),
        )
        val track = TrackItem(
            entry = placeholderEntry,
            title = cleanTitle,
            artist = cleanArtist,
            album = cleanAlbum,
            albumKey = "",
            hue = hue,
            seed = seed,
            artUrl = artUrl,
            externalStreamSource = cleanSource,
            externalSaveUrl = videoId?.trim()?.takeIf { it.isNotEmpty() }?.let { "https://www.youtube.com/watch?v=$it" },
            externalSaveKind = "youtube",
            externalVideoId = videoId?.trim().orEmpty(),
        )
        music.playTrackList(listOf(track), 0, cleanSource, shuffleOn = false)
        if (cleanAlbum.isBlank()) {
            enrichStreamingTrackAlbum(track)
        }
    }

    private fun bindStreamingSaveJob(trackKeys: Set<String>, job: AcquireJob) {
        streamingSubmittingKeys.value = streamingSubmittingKeys.value - trackKeys
        if (job.isDone) {
            streamingSavedKeys.value = streamingSavedKeys.value + trackKeys
            streamingSaveJobs.value = streamingSaveJobs.value - trackKeys
        } else if (!job.isFailed) {
            streamingSaveJobs.value = streamingSaveJobs.value + trackKeys.associateWith { job.jobId }
        }
    }

    fun saveStreamingTrackToLibrary(track: TrackItem) {
        val videoId = track.externalVideoId.trim()
        val saveUrl = track.externalSaveUrl?.trim()?.takeIf { it.isNotBlank() }
        val initialArtist = track.artist.trim().ifBlank { "YouTube" }
        val initialAlbum = track.album.trim()
        val cleanTitle = track.title.trim().ifBlank { videoId.ifBlank { "Track" } }
        val trackKeys = streamSaveLookupKeys(track.key, videoId, initialArtist, cleanTitle)
        val currentState = resolveStreamSaveState(
            track = track,
            catalog = catalog.value,
            jobs = acquireJobs.value,
            saveJobMap = streamingSaveJobs.value,
            submittingKeys = streamingSubmittingKeys.value,
            savedKeys = streamingSavedKeys.value,
        )
        if (currentState != StreamSaveState.Unsaved) return

        if (videoId.isNotBlank()) {
            streamingSubmittingKeys.value = streamingSubmittingKeys.value + trackKeys
            notice.value = "Saving $cleanTitle to Music library…"
            scope.launch {
                val resolvedMeta = withTimeoutOrNull(5_000L) {
                    runCatching {
                        ExternalDiscoveryApi.resolveTrackAlbumMeta(
                            videoId = videoId,
                            artist = track.artist,
                            title = cleanTitle,
                            albumBrowseId = track.albumBrowseId,
                        )
                    }.getOrNull()
                }
                val cleanArtist = resolvedMeta?.artist?.trim()?.takeIf { it.isNotBlank() && track.artist.isBlank() }
                    ?: initialArtist
                val resolvedAlbum = resolvedMeta?.album.orEmpty().trim()
                val initialIsComp = ExternalDiscoveryApi.isLikelyCompilationAlbum(initialAlbum)
                val cleanAlbum = when {
                    initialIsComp && resolvedAlbum.isNotBlank() && !ExternalDiscoveryApi.isLikelyCompilationAlbum(resolvedAlbum) -> resolvedAlbum
                    initialAlbum.isNotBlank() && !initialAlbum.equals(cleanTitle, ignoreCase = true) -> initialAlbum
                    resolvedAlbum.isNotBlank() -> resolvedAlbum
                    initialAlbum.isNotBlank() -> initialAlbum
                    else -> cleanTitle
                }
                val year = resolvedMeta?.year?.trim()?.takeIf { it.length == 4 }
                val mbid = resolvedMeta?.mbid?.trim()?.takeIf { it.length == 32 }
                val dzAlbum = resolvedMeta?.dzAlbum?.trim()?.takeIf { it.isNotEmpty() }
                val resolvedArtUrl = resolvedMeta?.artUrl?.trim().orEmpty()
                val bestArtUrl = if (initialIsComp && resolvedArtUrl.isNotEmpty()) {
                    resolvedArtUrl
                } else {
                    resolvedArtUrl.ifEmpty { track.artUrl.trim() }
                }
                if (bestArtUrl.isNotBlank()) {
                    ExternalDiscoveryApi.rememberAlbumArtUrl(cleanArtist, cleanAlbum, bestArtUrl)
                }
                if (cleanAlbum != track.album || bestArtUrl != track.artUrl) {
                    music.updateTrackMetadata(
                        trackKey = track.key,
                        album = cleanAlbum,
                        artist = cleanArtist.takeIf { track.artist.isBlank() },
                        artUrl = bestArtUrl.takeIf { it.isNotBlank() },
                        albumBrowseId = resolvedMeta?.albumBrowseId?.takeIf { it.isNotBlank() },
                        trackNumber = resolvedMeta?.trackNumber,
                    )
                }
                val resolvedTrackNo = track.track?.takeIf { it > 0 }
                    ?: resolvedMeta?.trackNumber?.takeIf { it > 0 }
                    ?: nextTrackNumberForAlbum(cleanArtist, cleanAlbum)
                val resolvedDisc = track.disc?.takeIf { it > 0 } ?: 1
                if (status.value?.apiUrl.isNullOrBlank()) {
                    withTimeoutOrNull(4_000L) {
                        status.first { !it?.apiUrl.isNullOrBlank() }
                    }
                }
                if (status.value?.apiUrl.isNullOrBlank()) {
                    if (saveUrl != null) {
                        acquireMusicUrlDirectly(
                            url = saveUrl,
                            title = cleanTitle,
                            artist = cleanArtist,
                            album = cleanAlbum,
                            year = year,
                            track = resolvedTrackNo,
                            disc = resolvedDisc,
                            trackKeys = trackKeys,
                            mbid = mbid,
                            dzAlbum = dzAlbum,
                        )
                    } else {
                        streamingSubmittingKeys.value = streamingSubmittingKeys.value - trackKeys
                        openSearchForStreamingTrack(track)
                    }
                    return@launch
                }
                val direct = acquireResolvedYouTubeTrack(
                    videoId = videoId,
                    title = cleanTitle,
                    artist = cleanArtist,
                    album = cleanAlbum,
                    year = year,
                    track = resolvedTrackNo,
                    disc = resolvedDisc,
                    mbid = mbid,
                    dzAlbum = dzAlbum,
                )
                if (direct != null && direct.isSuccess) {
                    direct.getOrNull()?.let { job ->
                        bindStreamingSaveJob(trackKeys, job)
                        recordSubmittedJob(job)
                        notice.value = "Saving $cleanTitle to Music library…"
                    }
                    return@launch
                }
                loopbackApi.mirrorYouTube(
                    artist = cleanArtist,
                    album = cleanAlbum,
                    year = year,
                    tracks = listOf(
                        YouTubeTrackInput(
                            videoId = videoId,
                            title = cleanTitle,
                            track = resolvedTrackNo,
                            disc = resolvedDisc,
                        ),
                    ),
                ).fold(
                    onSuccess = { job ->
                        bindStreamingSaveJob(trackKeys, job)
                        recordSubmittedJob(job)
                        notice.value = "Saving $cleanTitle to Music library…"
                    },
                    onFailure = {
                        if (saveUrl != null) {
                            acquireMusicUrlDirectly(
                                url = saveUrl,
                                title = cleanTitle,
                                artist = cleanArtist,
                                album = cleanAlbum,
                                year = year,
                                track = resolvedTrackNo,
                                disc = resolvedDisc,
                                trackKeys = trackKeys,
                                mbid = mbid,
                                dzAlbum = dzAlbum,
                            )
                        } else {
                            streamingSubmittingKeys.value = streamingSubmittingKeys.value - trackKeys
                            openSearchForStreamingTrack(track)
                        }
                    },
                )
            }
        } else if (saveUrl != null) {
            streamingSubmittingKeys.value = streamingSubmittingKeys.value + trackKeys
            val cleanAlbum = initialAlbum.ifBlank { cleanTitle }
            if (track.artUrl.isNotBlank()) {
                ExternalDiscoveryApi.rememberAlbumArtUrl(initialArtist, cleanAlbum, track.artUrl)
            }
            acquireMusicUrlDirectly(
                url = saveUrl,
                title = cleanTitle,
                artist = initialArtist,
                album = cleanAlbum,
                trackKeys = trackKeys,
            )
        } else {
            openSearchForStreamingTrack(track)
        }
    }

    private suspend fun acquireResolvedYouTubeTrack(
        videoId: String,
        title: String,
        artist: String,
        album: String,
        year: String? = null,
        track: Int = 1,
        disc: Int = 1,
        mbid: String? = null,
        dzAlbum: String? = null,
    ): Result<AcquireJob>? {
        val cleanId = videoId.trim()
        if (cleanId.length != 11) return null
        val resolved = ExternalDiscoveryApi.resolveYouTubeAudioStream(cleanId) ?: return null
        val cleanTitle = title.trim().ifBlank { "Track" }
        val cleanArtist = artist.trim().ifBlank { "YouTube" }
        val cleanAlbum = album.trim().ifBlank { cleanTitle }
        val headers = resolved.userAgent.trim()
            .takeIf { it.isNotEmpty() }
            ?.let { mapOf("User-Agent" to it) }
            .orEmpty()
        return loopbackApi.acquire(
            id = youtubeTrackAcquireId(cleanArtist, cleanAlbum, year, disc, track),
            title = youtubeAlbumTitle(cleanArtist, cleanAlbum),
            url = resolved.streamUrl,
            page = false,
            audio = true,
            music = MusicMeta(
                title = cleanTitle,
                artist = cleanArtist.takeIf { it.isNotBlank() },
                mbid = mbid?.takeIf { it.isNotBlank() },
                dzAlbum = dzAlbum?.takeIf { it.isNotBlank() },
            ),
            headers = headers,
        )
    }

    private fun acquireMusicUrlDirectly(
        url: String,
        title: String,
        artist: String,
        album: String,
        year: String? = null,
        track: Int = 1,
        disc: Int = 1,
        trackKeys: Set<String> = emptySet(),
        mbid: String? = null,
        dzAlbum: String? = null,
    ) {
        val cleanUrl = url.trim()
        if (cleanUrl.isBlank()) {
            if (trackKeys.isNotEmpty()) streamingSubmittingKeys.value = streamingSubmittingKeys.value - trackKeys
            return
        }
        val cleanTitle = title.trim().ifBlank { "Track" }
        val cleanArtist = artist.trim()
        val cleanAlbum = album.trim().ifBlank { cleanTitle }
        scope.launch {
            if (status.value?.apiUrl.isNullOrBlank()) {
                withTimeoutOrNull(12_000L) {
                    status.first { !it?.apiUrl.isNullOrBlank() }
                }
            }
            val ytVid = extractYouTubeVideoId(cleanUrl)
            val directRes = ytVid?.let {
                acquireResolvedYouTubeTrack(
                    videoId = it,
                    title = cleanTitle,
                    artist = cleanArtist,
                    album = cleanAlbum,
                    year = year,
                    track = track,
                    disc = disc,
                    mbid = mbid,
                    dzAlbum = dzAlbum,
                )
            }
            val result = if (directRes != null && directRes.isSuccess) {
                directRes
            } else {
                val musicId = if (ytVid != null) {
                    youtubeTrackAcquireId(cleanArtist.ifBlank { "YouTube" }, cleanAlbum, year, disc, track)
                } else {
                    normalizeAcquireId("", cleanAlbum, cleanArtist, cleanUrl, audio = true)
                }
                val announceTitle = if (ytVid != null) {
                    youtubeAlbumTitle(cleanArtist.ifBlank { "YouTube" }, cleanAlbum)
                } else {
                    cleanAlbum
                }
                loopbackApi.acquire(
                    id = musicId,
                    title = announceTitle,
                    url = cleanUrl,
                    page = true,
                    audio = true,
                    music = MusicMeta(
                        title = cleanTitle,
                        artist = cleanArtist.takeIf { it.isNotBlank() },
                    ),
                )
            }
            result.fold(
                onSuccess = { job ->
                    if (trackKeys.isNotEmpty()) bindStreamingSaveJob(trackKeys, job)
                    recordSubmittedJob(job)
                    notice.value = "Saving $cleanTitle to Music library…"
                },
                onFailure = { err ->
                    if (trackKeys.isNotEmpty()) streamingSubmittingKeys.value = streamingSubmittingKeys.value - trackKeys
                    error.value = err.message ?: "Could not save $cleanTitle to Music library."
                },
            )
        }
    }

    private fun openSearchForStreamingTrack(track: TrackItem) {
        closeMusicPlayer()
        if (screen.value is Screen.MusicPlayerFull) {
            popScreen()
        }
        val queryText = listOf(track.artist, track.title)
            .filter { it.isNotBlank() }
            .joinToString(" ")
            .ifBlank { track.album }
        if (queryText.isNotBlank()) {
            openSearchFor(queryText, askRelays = true)
        }
    }

    fun openCastSheet() {
        val activeTrack = if (activeVideo.value == null) {
            music.state.value.takeIf { it.playing && it.currentTrack != null }?.currentTrack
        } else {
            null
        }
        pendingCast.value = activeTrack?.let { pendingCastForMusicTrack(it, music.state.value.positionMs) }
        chromecastError.value = null
        chromecastStatusText.value = null
        showTvsDialog.value = true
        discoverChromecasts(force = false)
        discoverLanTvDevices()
        refreshChromecastStatus()
        refreshLanTvSession()
    }

    fun openCastSheetForMusic(trackOverride: TrackItem? = null) {
        val st = music.state.value
        val track = trackOverride ?: st.currentTrack
        val posMs = if (trackOverride == null || trackOverride.key == st.currentTrack?.key) st.positionMs else 0L
        pendingCast.value = track?.let { pendingCastForMusicTrack(it, posMs) }
        chromecastError.value = null
        chromecastStatusText.value = null
        showTvsDialog.value = true
        discoverChromecasts(force = false)
        discoverLanTvDevices()
        refreshChromecastStatus()
        refreshLanTvSession()
    }

    fun discoverLanTvDevices(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && stopLanTvDiscovery != null && now - lastLanTvDiscoveryStartMs < 5_000L) {
            return
        }
        lastLanTvDiscoveryStartMs = now
        stopLanTvDiscovery?.invoke()
        stopLanTvDiscovery = LanTvCastClient.startDiscovery(app) { found ->
            scope.launch {
                lanTvDevices.value = LanTvRemoteLogic.withFound(lanTvDevices.value, found, answered = false)
                LanTvCastClient.fetchState(found).onSuccess { st ->
                    lanTvDevices.value = LanTvRemoteLogic.withFound(lanTvDevices.value, found, answered = true)
                    lanTvPreviews.value = lanTvPreviews.value + (found.id to st)
                    lanTvSession.update { lanTvSessionAfterRead(it, st) }
                    recordLanTvRead(found.id, ok = true)
                }.onFailure { err ->
                    android.util.Log.w("PearTube", "LanTv probe failed for ${found.name} (${found.host}:${found.port}): ${err.message}")
                }
            }
        }
    }

    fun connectToLanTv(device: LanTvCastDevice) {
        chromecastError.value = null
        val preview = lanTvPreviews.value[device.id]
        lanTvSession.value = preview ?: LanTvCastSession(device = device)
        lanTvReach.value = LanTvReach(device.id)
        ensureLanTvPolling()
        showTvsDialog.value = true
        scope.launch {
            LanTvCastClient.fetchState(device).onSuccess { st ->
                lanTvSession.update { lanTvSessionAfterRead(it, st) }
                lanTvPreviews.value = lanTvPreviews.value + (device.id to st)
                recordLanTvRead(device.id, ok = true)
            }.onFailure { err ->
                recordLanTvRead(device.id, ok = false)
                android.util.Log.w("PearTube", "LanTv connect failed for ${device.name}: ${err.message}")
                // Nothing listens on that port: the TV restarted on another one. Look it up again.
                if (generateSequence(err) { it.cause }.any { it is java.net.ConnectException }) {
                    discoverLanTvDevices(force = true)
                }
                if (lanTvSession.value?.device?.id == device.id) {
                    chromecastError.value = err.message ?: "Could not connect to ${device.name}."
                }
            }
        }
    }

    fun disconnectLanTv() {
        lanTvSession.value = null
        lanTvReach.value = LanTvReach()
        lanTvPollJob?.cancel()
    }

    // The TVs sheet polls while it is open; this keeps the remote bar's state current after the sheet closes.
    private fun ensureLanTvPolling() {
        if (lanTvPollJob?.isActive == true) return
        lanTvPollJob = scope.launch {
            while (true) {
                delay(3_000)
                val active = lanTvSession.value ?: break
                if (showTvsDialog.value) continue
                LanTvCastClient.fetchState(active.device).onSuccess { st ->
                    lanTvSession.update { lanTvSessionAfterRead(it, st) }
                    recordLanTvRead(active.device.id, ok = true)
                }.onFailure {
                    recordLanTvRead(active.device.id, ok = false)
                }
            }
        }
    }

    fun refreshLanTvSession() {
        val active = lanTvSession.value
        val devices = lanTvDevices.value
        if (active != null) {
            scope.launch {
                LanTvCastClient.fetchState(active.device).onSuccess { st ->
                    lanTvSession.update { lanTvSessionAfterRead(it, st) }
                    lanTvPreviews.value = lanTvPreviews.value + (active.device.id to st)
                    recordLanTvRead(active.device.id, ok = true)
                }.onFailure {
                    recordLanTvRead(active.device.id, ok = false)
                }
            }
        }
        for (dev in devices) {
            if (dev.id == active?.device?.id) continue
            scope.launch {
                LanTvCastClient.fetchState(dev).onSuccess { st ->
                    lanTvPreviews.value = lanTvPreviews.value + (dev.id to st)
                }
            }
        }
    }

    fun castToLanTv(device: LanTvCastDevice) {
        val pending = pendingCast.value ?: activePlaybackCastTarget() ?: return
        chromecastBusy.value = true
        chromecastStatusText.value = "Starting playback on ${device.name}…"
        chromecastError.value = null
        lanTvStartJob?.cancel()
        lanTvStartJob = scope.launch {
            try {
                val problem = startOnLanTv(device, pending) ?: return@launch
                chromecastError.value = problem
                // With the sheet closed, its error line shows nowhere.
                if (!showTvsDialog.value) error.value = problem
            } finally {
                chromecastBusy.value = false
                chromecastStatusText.value = null
            }
        }
    }

    /**
     * Sends [pending] to [device] and waits until it really plays there; only then does the player on this phone
     * close. Returns what went wrong, in words for the user, or null.
     */
    private suspend fun startOnLanTv(device: LanTvCastDevice, pending: PendingCast): String? {
        // Read now, not from the last poll: the TV app may have been updated or replaced since.
        val before = LanTvCastClient.fetchState(device).getOrElse { return "Can’t reach ${device.name}." }
        val entry = entries.value.firstOrNull { it.key == pending.entryKey } ?: pending.entry
        val title = lanTvTitle(pending, entry)
        LanTvLoad.problem(before, title, LanTvLoad.isPrivate(entry))?.let { return it }
        val (queue, queueIndex) = lanTvQueue(pending, title)
        if (title.watchLink.isNotEmpty() && entry != null && (entry.local || entry.cachedBytes > 0L)) {
            // This phone holds the title: with its file open here, the TV can fetch it from this phone.
            scope.launch {
                runCatching { worker.warm(entry.key) }
                    .onFailure { android.util.Log.w("PearTube", "Cast could not open the title here: ${it.message}") }
            }
        }
        val loadId = java.util.UUID.randomUUID().toString()
        val watch = LanTvStartWatch(loadId)
        var sent = false
        try {
            LanTvCastClient.load(device, title, loadId, queue, queueIndex)
                .getOrElse { return "${device.name} did not accept this title." }
            sent = true
            val (outcome, st) = withTimeoutOrNull(LanTvLoad.START_TIMEOUT_MS) { awaitLanTvStart(device, watch) }
                ?: return "${device.name} did not start playing in time." + LanTvLoad.pairHint(device, title)
            sent = false
            if (outcome is LanTvStart.Failed) {
                val reason = outcome.reason.takeIf { it.isNotBlank() }?.let { " ${it.trimEnd('.')}." }.orEmpty()
                return "${device.name} can’t play this.$reason" + LanTvLoad.pairHint(device, title)
            }
            onLanTvPlaying(LanTvOrigin(device.id, loadId, pending), st)
            return null
        } finally {
            // Given up or cancelled with the load still open there: it must not start later, with nobody waiting for it.
            if (sent) scope.launch { LanTvCastClient.command(device, "stop") }
        }
    }

    private suspend fun awaitLanTvStart(device: LanTvCastDevice, watch: LanTvStartWatch): Pair<LanTvStart, LanTvCastSession> {
        while (true) {
            delay(700L)
            val st = LanTvCastClient.fetchState(device).getOrNull() ?: continue
            val now = watch.read(st)
            if (now != LanTvStart.Waiting) return now to st
        }
    }

    private fun onLanTvPlaying(origin: LanTvOrigin, st: LanTvCastSession) {
        val pending = origin.pending
        val device = st.device
        // This phone may have played on while the TV opened the title; the TV takes over from where it is now.
        val herePositionMs = if (pending.isAudio) {
            music.state.value.takeIf { it.playing && it.currentTrack?.key == pending.entryKey }?.positionMs
        } else {
            videoPositionMs.value.takeIf { activeVideo.value?.entry?.key == pending.entryKey }
        }
        lanTvSession.value = st
        lanTvReach.value = LanTvReach(device.id)
        lanTvOrigin.value = origin
        ensureLanTvPolling()
        pendingCast.value = null
        showTvsDialog.value = false
        if (pending.isAudio) {
            music.pause()
        } else if (activeVideo.value != null || screen.value is Screen.Play) {
            closeVideo()
        }
        if (herePositionMs != null && herePositionMs - st.positionMs > 3_000L) {
            controlLanTv("seek", positionMs = herePositionMs)
        }
        notice.value = "Playing on ${device.name}"
    }

    private suspend fun lanTvTitle(pending: PendingCast, entry: Entry?): LanTvTitle {
        val apiBase = status.value?.apiUrl?.trim()?.trimEnd('/').orEmpty()
        val track = pending.musicTrack
        val url = if (pending.isAudio && track != null && track.isExternalStream) {
            music.resolveCastStreamUrl(track)
        } else {
            val s = pending.streamUrl.trim()
            if (s.startsWith("/") && apiBase.isNotBlank()) "$apiBase$s" else s
        }
        val link = LanTvLoad.watchLink(entry)
        return LanTvTitle(
            title = track?.title?.ifBlank { pending.title } ?: pending.title,
            // A library title goes as its link, also when this app has a local address for it.
            streamUrl = url.takeIf { link.isEmpty() && !LanTvLoad.isPhoneInternal(it) }.orEmpty(),
            watchLink = link,
            artist = pending.artist,
            album = pending.album,
            artUrl = pending.artUrl,
            entryKey = pending.entryKey,
            entryId = if (pending.isAudio) MusicCastEncoding.musicCastId(pending.id, pending.entryKey) else pending.id,
            mediaKind = if (pending.isAudio) "music" else "video",
            startPositionMs = pending.startPositionMs,
        )
    }

    /**
     * The library tracks of this phone's queue around the track that [title] is, and its place among them. Tracks
     * from the internet stay out: this phone finds their address at play time, and it is not there to do so.
     */
    private fun lanTvQueue(pending: PendingCast, title: LanTvTitle): Pair<List<LanTvTitle>, Int> {
        val st = music.state.value
        if (!pending.isAudio || title.watchLink.isEmpty() || st.currentTrack?.key != pending.entryKey) return emptyList<LanTvTitle>() to 0
        val live = entries.value.associateBy { it.key }
        val before = mutableListOf<LanTvTitle>()
        val after = mutableListOf<LanTvTitle>()
        st.order.forEachIndexed { place, i ->
            val track = st.queue.getOrNull(i) ?: return@forEachIndexed
            if (place == st.index || track.isExternalStream) return@forEachIndexed
            val entry = live[track.key] ?: track.entry
            val link = LanTvLoad.watchLink(entry)
            if (link.isEmpty() || LanTvLoad.isPrivate(entry)) return@forEachIndexed
            (if (place < st.index) before else after) += LanTvTitle(
                title = track.title,
                watchLink = link,
                artist = track.artist,
                album = track.album,
                artUrl = track.artUrl,
                entryKey = track.key,
                entryId = MusicCastEncoding.musicCastId(entry.id, track.key),
                mediaKind = "music",
            )
        }
        return (before + title + after) to before.size
    }

    /** Stops the cast that this phone started on the connected TV and plays on here from the TV's position. */
    fun returnLanTvToPhone() {
        val origin = lanTvOrigin.value ?: return
        val session = lanTvSession.value ?: return
        controlLanTv("stop")
        disconnectLanTv()
        showTvsDialog.value = false
        if (origin.pending.isAudio) {
            if (music.state.value.currentTrack?.key == origin.pending.entryKey ||
                music.state.value.currentTrack?.key == session.entryKey
            ) {
                music.play()
            } else {
                origin.pending.musicTrack?.let { music.playTrackList(listOf(it), 0, it.album.ifBlank { it.title }) }
                music.seekTo(session.positionMs)
            }
            return
        }
        val entry = entries.value.firstOrNull { it.key == origin.pending.entryKey } ?: origin.pending.entry ?: return
        openVideo(entry, startPositionMs = session.positionMs.takeIf { it > 0L })
    }

    /** Before a stop: this phone's place in the title, or in the music queue, moves to where the TV is. */
    private fun keepLanTvPosition(session: LanTvCastSession) {
        val origin = lanTvOrigin.value?.takeIf { it.playsIn(session) } ?: return
        lanTvOrigin.value = null
        if (session.positionMs <= 0L) return
        if (origin.pending.isAudio) {
            val key = session.entryKey.ifEmpty { origin.pending.entryKey }
            val st = music.state.value
            if (st.playing) return
            if (st.currentTrack?.key == key) {
                music.seekTo(session.positionMs)
            } else {
                music.placeAt(st.order.indexOfFirst { st.queue.getOrNull(it)?.key == key }, session.positionMs)
            }
        } else {
            val entry = entries.value.firstOrNull { it.key == origin.pending.entryKey } ?: return
            recordWatchProgress(entry, session.positionMs, session.durationMs, forceSync = true)
        }
    }

    fun controlLanTv(
        action: String,
        positionMs: Long? = null,
        deltaMs: Long? = null,
        value: String? = null,
        query: String? = null,
        stream: Int? = null,
        volume: Float? = null,
        muted: Boolean? = null,
    ) {
        val active = lanTvSession.value ?: return
        if (action == "stop") keepLanTvPosition(active)
        scope.launch {
            LanTvCastClient.command(
                device = active.device,
                action = action,
                positionMs = positionMs,
                deltaMs = deltaMs,
                value = value,
                query = query,
                stream = stream,
                volume = volume,
                muted = muted,
            ).onSuccess { st ->
                lanTvSession.update { lanTvSessionAfterRead(it, st) }
                lanTvPreviews.value = lanTvPreviews.value + (active.device.id to st)
                recordLanTvRead(active.device.id, ok = true)
            }.onFailure { err ->
                android.util.Log.w("PearTube", "LanTv command '$action' failed for ${active.device.name}: ${err.message}")
                error.value = err.message
            }
        }
    }

    private fun pendingCastForMusicTrack(track: TrackItem, startPositionMs: Long): PendingCast {
        val isLibrary = !track.isExternalStream && entries.value.any { it.key == track.entry.key }
        val castTitle = MusicCastEncoding.musicCastTitle(track.title, track.artist)
        val castId = MusicCastEncoding.musicCastId(track.entry.id, track.key)
        return PendingCast(
            entryKey = track.entry.key,
            title = castTitle,
            startPositionMs = startPositionMs.coerceAtLeast(0L),
            streamUrl = if (isLibrary) "" else track.entry.streamUrl.trim(),
            id = castId,
            size = track.entry.size,
            entry = track.entry,
            isAudio = true,
            artist = track.artist,
            album = track.album,
            artUrl = track.artUrl,
            streamUserAgent = track.streamUserAgent,
            externalVideoId = track.externalVideoId,
            musicTrack = track,
        )
    }

    fun cancelCast() {
        pendingCast.value = null
        chromecastError.value = null
        chromecastStatusText.value = null
        castPresearchDeferred?.cancel()
        castPresearchDeferred = null
        castPresearchTarget = null
        showTvsDialog.value = false
    }

    private fun startCastPresearch(target: ExternalCastTarget) {
        if (castPresearchTarget == target && castPresearchDeferred?.isActive == true) return
        castPresearchDeferred?.cancel()
        castPresearchTarget = target
        castPresearchDeferred = scope.async {
            loopbackApi.searchExternalStreams(
                id = target.id,
                imdbId = target.imdbId,
                type = target.type,
                title = target.title,
                year = target.year,
                season = target.season,
                episode = target.episode,
            )
        }
    }

    private suspend fun awaitCastSearch(target: ExternalCastTarget): Result<ExternalSearchResult> {
        val existing = if (castPresearchTarget == target) castPresearchDeferred else null
        if (existing != null) {
            return existing.await()
        }
        return loopbackApi.searchExternalStreams(
            id = target.id,
            imdbId = target.imdbId,
            type = target.type,
            title = target.title,
            year = target.year,
            season = target.season,
            episode = target.episode,
        )
    }

    private fun mergeChromecastDevices(
        existing: List<ChromecastDevice>,
        incoming: List<ChromecastDevice>,
    ): List<ChromecastDevice> {
        if (incoming.isEmpty()) return existing
        val byKey = LinkedHashMap<String, ChromecastDevice>()
        for (dev in existing) {
            val key = dev.host.ifBlank { dev.id }.lowercase(Locale.ROOT)
            if (key.isNotBlank()) byKey[key] = dev
        }
        for (dev in incoming) {
            val key = dev.host.ifBlank { dev.id }.lowercase(Locale.ROOT)
            if (key.isNotBlank()) byKey[key] = dev
        }
        return byKey.values.toList()
    }

    private fun nsdInfoToChromecast(info: NsdServiceInfo): ChromecastDevice? {
        val attrs = info.attributes.orEmpty()
        fun attr(key: String): String = attrs[key]?.toString(Charsets.UTF_8)?.trim().orEmpty()
        val hostAddr = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            info.hostAddresses.firstOrNull { it is Inet4Address }?.hostAddress
                ?: info.hostAddresses.firstOrNull()?.hostAddress
        } else {
            @Suppress("DEPRECATION")
            info.host?.hostAddress
        }?.trim().orEmpty()
        if (hostAddr.isBlank()) return null
        val port = info.port.takeIf { it > 0 } ?: 8009
        val name = attr("fn").ifBlank { info.serviceName?.trim().orEmpty() }.ifBlank { hostAddr }
        val model = attr("md").ifBlank { "Chromecast" }
        val id = attr("id").ifBlank { "cast-${hostAddr.replace('.', '-')}-$port" }
        val is4k = listOf(model, name).any { s ->
            val low = s.lowercase(Locale.ROOT)
            "ultra" in low || "google tv" in low || "4k" in low || "shield" in low
        }
        val profile = if (is4k) {
            ChromecastProfile(
                id = "chromecast-ultra-4k",
                name = "Chromecast 4K",
                containers = listOf("mp4", "mkv", "webm"),
                video = listOf("h264", "hevc", "vp9"),
                audio = listOf("aac", "opus", "ac3", "eac3"),
                maxHeight = 2160,
                hls = true,
            )
        } else {
            ChromecastProfile()
        }
        return ChromecastDevice(
            id = id,
            name = name,
            host = hostAddr,
            port = port,
            model = model,
            profile = profile,
            online = true,
        )
    }

    private suspend fun scanAndroidNsdChromecasts(
        durationMs: Long = 1_400L,
        onFound: (ChromecastDevice) -> Unit,
    ): List<ChromecastDevice> = withContext(Dispatchers.IO) {
        val nsd = runCatching { app.getSystemService(NsdManager::class.java) }.getOrNull()
            ?: return@withContext emptyList()
        val found = ConcurrentHashMap<String, ChromecastDevice>()
        val seenServices = ConcurrentHashMap.newKeySet<String>()
        val callbacks = mutableListOf<Any>()

        val discoveryListener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {}
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
            override fun onServiceLost(serviceInfo: NsdServiceInfo) {}
            override fun onServiceFound(serviceInfo: NsdServiceInfo) {
                val svcName = serviceInfo.serviceName ?: return
                if (!seenServices.add(svcName)) return
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    val cb = object : NsdManager.ServiceInfoCallback {
                        override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {}
                        override fun onServiceLost() {}
                        override fun onServiceInfoCallbackUnregistered() {}
                        override fun onServiceUpdated(info: NsdServiceInfo) {
                            val dev = nsdInfoToChromecast(info) ?: return
                            found[dev.host] = dev
                            onFound(dev)
                        }
                    }
                    synchronized(callbacks) { callbacks.add(cb) }
                    runCatching { nsd.registerServiceInfoCallback(serviceInfo, { r -> r.run() }, cb) }
                } else {
                    @Suppress("DEPRECATION")
                    runCatching {
                        nsd.resolveService(serviceInfo, object : NsdManager.ResolveListener {
                            override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {}
                            override fun onServiceResolved(info: NsdServiceInfo) {
                                val dev = nsdInfoToChromecast(info) ?: return
                                found[dev.host] = dev
                                onFound(dev)
                            }
                        })
                    }
                }
            }
        }

        val started = runCatching {
            nsd.discoverServices("_googlecast._tcp.", NsdManager.PROTOCOL_DNS_SD, discoveryListener)
            true
        }.getOrDefault(false)
        if (!started) return@withContext emptyList()

        try {
            delay(durationMs)
        } finally {
            runCatching { nsd.stopServiceDiscovery(discoveryListener) }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val toUnregister = synchronized(callbacks) { callbacks.toList() }
                for (cb in toUnregister) {
                    (cb as? NsdManager.ServiceInfoCallback)?.let {
                        runCatching { nsd.unregisterServiceInfoCallback(it) }
                    }
                }
            }
        }
        found.values.toList()
    }

    fun discoverChromecasts(force: Boolean = false) {
        val nowMs = System.currentTimeMillis()
        if (!force && chromecastDevices.value.isNotEmpty() && nowMs - lastChromecastScanMs < 45_000L) {
            return
        }
        if (chromecastScanning.value) return
        chromecastScanning.value = true
        chromecastError.value = null
        scope.launch {
            val heldBefore = runCatching { multicastLock.isHeld }.getOrDefault(false)
            if (!heldBefore) {
                runCatching { multicastLock.acquire() }
            }
            try {
                // Hydrate cached Chromecasts immediately (<5ms) before active scan.
                if (chromecastDevices.value.isEmpty()) {
                    loopbackApi.chromecastDevices().onSuccess { cached ->
                        if (cached.isNotEmpty()) {
                            chromecastDevices.value = mergeChromecastDevices(chromecastDevices.value, cached)
                        }
                    }
                }
                // Run native Android NsdManager _googlecast._tcp discovery so devices populate
                // instantaneously even when Wi-Fi multicast filtering drops raw worklet packets.
                val nsdDevices = scanAndroidNsdChromecasts(durationMs = 1_400L) { dev ->
                    chromecastDevices.value = mergeChromecastDevices(chromecastDevices.value, listOf(dev))
                }
                val nsdHosts = nsdDevices.mapNotNull { it.host.takeIf { h -> h.isNotBlank() } }.distinct()
                loopbackApi.chromecastDiscover(timeoutMs = 1_800, hosts = nsdHosts)
                    .onSuccess { devs ->
                        lastChromecastScanMs = System.currentTimeMillis()
                        val merged = mergeChromecastDevices(nsdDevices, devs)
                        if (merged.isNotEmpty() || chromecastDevices.value.isEmpty()) {
                            chromecastDevices.value = merged
                        }
                    }
                    .onFailure {
                        lastChromecastScanMs = System.currentTimeMillis()
                        if (nsdDevices.isNotEmpty()) {
                            chromecastDevices.value = mergeChromecastDevices(chromecastDevices.value, nsdDevices)
                        } else {
                            loopbackApi.chromecastDevices().onSuccess { devs ->
                                if (devs.isNotEmpty()) {
                                    chromecastDevices.value = mergeChromecastDevices(chromecastDevices.value, devs)
                                }
                            }
                        }
                    }
            } finally {
                if (!heldBefore) {
                    runCatching {
                        if (multicastLock.isHeld) {
                            multicastLock.release()
                        }
                    }
                }
                chromecastScanning.value = false
            }
        }
    }

    fun refreshChromecastStatus() {
        scope.launch {
            loopbackApi.chromecastStatus().onSuccess { st ->
                chromecastStatus.value = st
                if (st.active) {
                    ensureChromecastPolling()
                }
            }
        }
    }

    private fun ensureChromecastPolling() {
        if (chromecastPollJob?.isActive == true) return
        chromecastPollJob = scope.launch {
            while (chromecastStatus.value.active) {
                delay(2_000)
                if (!chromecastStatus.value.active) break
                loopbackApi.chromecastStatus().onSuccess { st ->
                    chromecastStatus.value = st
                }
            }
        }
    }

    private fun activePlaybackCastTarget(): PendingCast? {
        val vid = activeVideo.value
        if (vid != null && videoMode.value != VideoDisplayMode.Closed) {
            val ext = activeExternalPlayback.value
            val inferredTarget = ext?.takeIf { it.hasSearchTarget }?.let {
                ExternalCastTarget(
                    id = it.id,
                    imdbId = it.imdbId,
                    type = it.mediaType,
                    title = it.title,
                    year = it.year,
                    season = it.season,
                    episode = it.episode,
                )
            }
            val livePosMs = videoPositionMs.value.takeIf { it > 0L } ?: (vid.startPositionMs ?: 0L)
            return pendingCastForEntry(vid.entry, livePosMs).copy(
                externalTarget = inferredTarget,
                watchQualities = ext?.qualityVariants?.map { it.first }.orEmpty(),
            )
        }
        val ms = musicState.value
        val track = ms.currentTrack
        if (track != null && (ms.playing || ms.buffering || showMusicPlayer.value)) {
            return pendingCastForMusicTrack(track, ms.positionMs.coerceAtLeast(0L))
        }
        return null
    }

    fun castToChromecast(device: ChromecastDevice) {
        val target = pendingCast.value ?: activePlaybackCastTarget()
        if (target == null) {
            chromecastError.value = "Open a video or movie first, then pick a TV to cast it."
            return
        }
        val apiBase = loopbackApi.baseUrl()
        if (apiBase.isNullOrBlank()) {
            chromecastError.value = "Local engine is still starting — try again in a moment."
            return
        }
        chromecastBusy.value = true
        chromecastError.value = null
        chromecastStatusText.value = "Connecting to ${device.name}…"
        scope.launch {
            try {
                fun toAbs(raw: String): String =
                    if (raw.startsWith("/")) "$apiBase$raw" else raw

                fun buildPlayPayload(
                    mediaUrl: String,
                    title: String,
                    startMs: Long,
                    qualities: List<VideoQualityOption> = emptyList(),
                ): JSONObject {
                    val payload = JSONObject()
                        .put("deviceId", device.id)
                        .put("host", device.host)
                        .put("port", device.port)
                        .put("model", device.model)
                        .put("name", device.name)
                        .put("title", title.ifBlank { "PearTube" })
                        .put("currentTime", startMs.coerceAtLeast(0L) / 1000.0)
                        .put("autoplay", false)
                        .put("autoTranscode", false)
                    if (mediaUrl.isNotBlank()) {
                        payload.put("url", toAbs(mediaUrl))
                    }
                    if (qualities.isNotEmpty()) {
                        val fmts = ChromecastStreamSelector.buildChromecastFormatsJson(qualities, ::toAbs)
                        if (fmts.length() > 0) {
                            payload.put("formats", fmts)
                        }
                    }
                    return payload
                }

                fun onCastSuccess(st: ChromecastStatus, labelSuffix: String = "") {
                    chromecastStatus.value = st
                    pendingCast.value = null
                    showMusicPlayer.value = false
                    showTvsDialog.value = true
                    if (activeVideo.value != null || screen.value is Screen.Play) closeVideo()
                    if (musicState.value.playing || musicState.value.buffering) music.pause()
                    val baseMsg = if (st.passthrough) {
                        "Casting directly to ${device.name}"
                    } else {
                        "Casting to ${device.name}"
                    }
                    notice.value = if (labelSuffix.isNotBlank()) "$baseMsg ($labelSuffix)" else baseMsg
                    ensureChromecastPolling()
                }

                suspend fun castCompatibleFromExternalTarget(
                    extTarget: ExternalCastTarget,
                    excludeCandidateId: String = "",
                ): Result<Pair<ChromecastStatus, String>> {
                    val profileDesc = device.profile.label.ifBlank { "${device.profile.maxHeight}p" }
                    chromecastStatusText.value = "Finding a $profileDesc stream for ${device.name}…"
                    val searchRes = awaitCastSearch(extTarget)
                    val search = searchRes.getOrElse { err ->
                        return Result.failure(err)
                    }
                    val allCandidates = search.candidates.filter { it.id != excludeCandidateId }
                    val ranked = ChromecastStreamSelector.rankCandidatesForChromecast(
                        allCandidates,
                        device.profile,
                    )
                    if (ranked.isEmpty()) {
                        val checked = search.candidates.size
                        val hint = if (device.profile.isStrictLegacy) {
                            "No ${device.profile.maxHeight}p H.264/AAC MP4 stream found for ${device.name} ($checked releases checked)."
                        } else {
                            "No compatible stream found for ${device.name} ($checked releases checked)."
                        }
                        return Result.failure(IllegalStateException(hint))
                    }
                    var lastErr: Throwable? = null
                    val maxAttempts = ranked.size.coerceAtMost(5)
                    for (idx in 0 until maxAttempts) {
                        val cand = ranked[idx]
                        val resLabel = cand.resolution.ifBlank { "${device.profile.maxHeight}p" }
                        chromecastStatusText.value = if (idx == 0) {
                            "Preparing $resLabel stream for ${device.name}…"
                        } else {
                            "Trying compatible $resLabel stream (${idx + 1}/$maxAttempts)…"
                        }
                        val resolved = loopbackApi.resolveExternalCandidate(cand.id)
                        val playResult = resolved.getOrNull()
                        if (playResult == null) {
                            lastErr = resolved.exceptionOrNull()
                            continue
                        }
                        val resolvedUrl = playResult.streamUrl.ifBlank { playResult.directUrl }
                        if (resolvedUrl.isBlank()) continue
                        val payload = buildPlayPayload(
                            mediaUrl = resolvedUrl,
                            title = target.title,
                            startMs = target.startPositionMs,
                        )
                        val castRes = loopbackApi.chromecastPlay(payload)
                        if (castRes.isSuccess) {
                            val st = castRes.getOrNull()
                            if (st != null) {
                                return Result.success(st to resLabel)
                            }
                        } else {
                            lastErr = castRes.exceptionOrNull()
                        }
                    }
                    return Result.failure(
                        lastErr ?: IllegalStateException("Could not cast a compatible stream to ${device.name}."),
                    )
                }

                // Path 1: Explicit external candidate from Sources picker.
                val explicitCand = target.externalCandidate
                if (explicitCand != null) {
                    val eval = ChromecastStreamSelector.evaluateCandidate(explicitCand, device.profile)
                    if (!eval.compatible && target.externalTarget != null) {
                        // Automatically find a device-compatible alternative instead of failing!
                        castCompatibleFromExternalTarget(
                            extTarget = target.externalTarget,
                            excludeCandidateId = explicitCand.id,
                        ).onSuccess { (st, resLabel) ->
                            onCastSuccess(st, resLabel)
                            return@launch
                        }.onFailure { err ->
                            chromecastError.value = err.message ?: "No compatible stream found for ${device.name}."
                            return@launch
                        }
                    }
                    chromecastStatusText.value = "Resolving stream for ${device.name}…"
                    val resolved = loopbackApi.resolveExternalCandidate(explicitCand.id)
                    val playResult = resolved.getOrNull()
                    if (playResult != null) {
                        val resolvedUrl = playResult.streamUrl.ifBlank { playResult.directUrl }
                        val castRes = loopbackApi.chromecastPlay(
                            buildPlayPayload(resolvedUrl, target.title, target.startPositionMs),
                        )
                        if (castRes.isSuccess) {
                            castRes.getOrNull()?.let { onCastSuccess(it) }
                            return@launch
                        }
                        if (target.externalTarget != null) {
                            castCompatibleFromExternalTarget(
                                extTarget = target.externalTarget,
                                excludeCandidateId = explicitCand.id,
                            ).onSuccess { (st, resLabel) ->
                                onCastSuccess(st, resLabel)
                                return@launch
                            }
                        }
                        chromecastError.value = castRes.exceptionOrNull()?.message
                            ?: "Could not cast to ${device.name}"
                        return@launch
                    }
                    if (target.externalTarget != null) {
                        castCompatibleFromExternalTarget(
                            extTarget = target.externalTarget,
                            excludeCandidateId = explicitCand.id,
                        ).onSuccess { (st, resLabel) ->
                            onCastSuccess(st, resLabel)
                            return@launch
                        }
                    }
                    chromecastError.value = resolved.exceptionOrNull()?.message
                        ?: "Could not resolve stream for ${device.name}."
                    return@launch
                }

                // Path 2: Lazy Movie/Show cast from detail sheet (no stream resolved yet).
                if (target.streamUrl.isBlank() && target.entryKey.isBlank() && target.externalTarget != null) {
                    castCompatibleFromExternalTarget(target.externalTarget)
                        .onSuccess { (st, resLabel) ->
                            onCastSuccess(st, resLabel)
                        }
                        .onFailure { err ->
                            chromecastError.value = err.message ?: "Could not cast to ${device.name}"
                        }
                    return@launch
                }

                // Path 3: Direct library / YouTube / Rumble / already-playing stream.
                var mediaUrl = target.streamUrl.trim()
                if (mediaUrl.isBlank() && target.entryKey.isNotBlank()) {
                    mediaUrl = "$apiBase/v1/blob?key=${Uri.encode(target.entryKey)}"
                } else if (mediaUrl.startsWith("/")) {
                    mediaUrl = "$apiBase$mediaUrl"
                }

                val watch = externalVideoWatch.value
                val watchQualities = target.watchQualities.ifEmpty {
                    watch?.takeIf { w ->
                        (w.streamUrl.isNotBlank() && mediaUrl.endsWith(w.streamUrl)) ||
                            (w.title.isNotBlank() && w.title == target.title)
                    }?.qualities.orEmpty()
                }
                val bestWatchQuality = if (watchQualities.isNotEmpty()) {
                    ChromecastStreamSelector.selectWatchQualityForChromecast(watchQualities, device.profile)
                } else {
                    null
                }
                if (bestWatchQuality != null) {
                    val preferredUrl = bestWatchQuality.directUrl.ifBlank { bestWatchQuality.streamUrl }
                    if (preferredUrl.isNotBlank()) {
                        mediaUrl = toAbs(preferredUrl)
                    }
                }

                val payload = buildPlayPayload(
                    mediaUrl = mediaUrl,
                    title = target.title,
                    startMs = target.startPositionMs,
                    qualities = watchQualities,
                )

                val castRes = loopbackApi.chromecastPlay(payload)
                if (castRes.isSuccess) {
                    castRes.getOrNull()?.let { onCastSuccess(it) }
                } else if (target.externalTarget != null) {
                    // Active movie stream was incompatible with this Chromecast; find a supported release!
                    castCompatibleFromExternalTarget(target.externalTarget)
                        .onSuccess { (st, resLabel) ->
                            onCastSuccess(st, resLabel)
                        }
                        .onFailure { err ->
                            chromecastError.value = err.message
                                ?: castRes.exceptionOrNull()?.message
                                ?: "Could not cast to ${device.name}"
                        }
                } else {
                    chromecastError.value = castRes.exceptionOrNull()?.message
                        ?: "Could not cast to ${device.name}"
                }
            } finally {
                chromecastBusy.value = false
                chromecastStatusText.value = null
            }
        }
    }

    fun controlChromecast(action: String, position: Double? = null) {
        scope.launch {
            loopbackApi.chromecastControl(action, position)
                .onSuccess { st ->
                    chromecastStatus.value = st
                    if (st.active) ensureChromecastPolling()
                }
                .onFailure { err ->
                    error.value = err.message
                }
        }
    }

    fun stopChromecast() {
        scope.launch {
            loopbackApi.chromecastStop()
            chromecastStatus.value = ChromecastStatus()
            chromecastPollJob?.cancel()
        }
    }

    fun castExternalCandidate(candidate: ExternalCandidate, usePickerTarget: Boolean = true) {
        val target = if (usePickerTarget) externalSearchState.value.target else null
        if (usePickerTarget) closeSourcesPicker()
        val extTarget = target?.let {
            ExternalCastTarget(
                id = it.id,
                imdbId = it.imdbId,
                type = it.type,
                title = it.title,
                year = it.year,
                season = it.season,
                episode = it.episode,
            )
        }
        val title = target?.title.orEmpty().ifBlank { candidate.displayTitle }
        pendingCast.value = PendingCast(
            entryKey = "",
            title = title,
            startPositionMs = 0L,
            streamUrl = "",
            id = target?.id.orEmpty(),
            size = candidate.sizeBytes,
            externalTarget = extTarget,
            externalCandidate = candidate,
        )
        chromecastError.value = null
        chromecastStatusText.value = null
        showTvsDialog.value = true
        discoverChromecasts(force = false)
        refreshChromecastStatus()
        if (extTarget != null) {
            startCastPresearch(extTarget)
        }
    }

    fun selectCastReceiver(receiver: CastReceiver) {
        selectedCastReceiver.value = receiver
        val pending = pendingCast.value ?: activePlaybackCastTarget()
        if (pending != null) {
            if (pending.streamUrl.isBlank() && pending.entryKey.isBlank() &&
                (pending.externalCandidate != null || pending.externalTarget != null)
            ) {
                chromecastBusy.value = true
                chromecastStatusText.value = "Preparing stream for ${receiver.name}…"
                scope.launch {
                    try {
                        val playRes = when {
                            pending.externalCandidate != null ->
                                loopbackApi.resolveExternalCandidate(pending.externalCandidate.id)
                            pending.externalTarget != null -> {
                                val t = pending.externalTarget
                                loopbackApi.playExternalTitle(
                                    id = t.id,
                                    imdbId = t.imdbId,
                                    type = t.type,
                                    title = t.title,
                                    year = t.year,
                                    season = t.season,
                                    episode = t.episode,
                                )
                            }
                            else -> Result.failure(IllegalStateException("No cast target"))
                        }
                        playRes.onSuccess { playResult ->
                            val resolvedUrl = playResult.streamUrl.ifBlank { playResult.directUrl }
                            lastCastEntry = playResult.entry
                            castToReceiver(
                                receiverId = receiver.id,
                                key = playResult.entry?.key.orEmpty(),
                                preferMode = "auto",
                                startPositionMs = pending.startPositionMs,
                                streamUrl = resolvedUrl,
                                title = pending.title,
                                id = pending.id,
                                size = playResult.sizeBytes,
                            )
                        }.onFailure { err ->
                            chromecastError.value = err.message ?: "Could not prepare stream for ${receiver.name}."
                        }
                    } finally {
                        chromecastBusy.value = false
                        chromecastStatusText.value = null
                    }
                }
                return
            }
            lastCastEntry = pending.entry
            val musicTrack = pending.musicTrack
            if (pending.isAudio && musicTrack != null && musicTrack.isExternalStream) {
                chromecastBusy.value = true
                chromecastStatusText.value = "Preparing audio stream for ${receiver.name}…"
                scope.launch {
                    try {
                        val resolvedUrl = music.resolveCastStreamUrl(musicTrack)
                        if (resolvedUrl.isBlank()) {
                            chromecastError.value = "Could not resolve audio stream for ${receiver.name}."
                            return@launch
                        }
                        castToReceiver(
                            receiverId = receiver.id,
                            key = pending.entryKey,
                            preferMode = "auto",
                            startPositionMs = pending.startPositionMs,
                            streamUrl = resolvedUrl,
                            title = MusicCastEncoding.musicCastTitle(pending.title, pending.artist),
                            id = MusicCastEncoding.musicCastId(pending.id, pending.entryKey),
                            size = pending.size,
                            isAudio = true,
                        )
                    } finally {
                        chromecastBusy.value = false
                        chromecastStatusText.value = null
                    }
                }
                return
            }
            castToReceiver(
                receiverId = receiver.id,
                key = pending.entryKey,
                preferMode = "auto",
                startPositionMs = pending.startPositionMs,
                streamUrl = pending.streamUrl,
                title = if (pending.isAudio) MusicCastEncoding.musicCastTitle(pending.title, pending.artist) else pending.title,
                id = if (pending.isAudio) MusicCastEncoding.musicCastId(pending.id, pending.entryKey) else pending.id,
                size = pending.size,
                isAudio = pending.isAudio,
            )
        } else {
            val lanMatch = LanTvRemoteLogic.findMatchingLanDevice(receiver, lanTvDevices.value)
            if (lanMatch != null) {
                connectToLanTv(lanMatch)
            } else {
                showTvsDialog.value = false
                notice.value = "Ready on ${receiver.name}"
            }
            scope.launch {
                runCatching { worker.castAttach(receiver.id) }.onSuccess { st ->
                    if (st.session != null && isCastSessionLive(st.session)) {
                        handleCastStatusUpdate(st)
                    }
                }
            }
        }
    }

    fun playPendingOnThisPhone() {
        val pending = pendingCast.value ?: return
        lanTvStartJob?.cancel()
        pendingCast.value = null
        showTvsDialog.value = false
        if (pending.musicTrack != null) {
            val cur = music.state.value
            if (cur.currentTrack?.key == pending.musicTrack.key) {
                if (!cur.playing) music.play()
            } else {
                music.playTrackList(
                    items = listOf(pending.musicTrack),
                    startIndex = 0,
                    sourceLabel = pending.album.ifBlank { pending.musicTrack.title },
                )
            }
            return
        }
        val entry = entries.value.firstOrNull { it.key == pending.entryKey }
            ?: pending.entry
        if (entry != null) {
            playEntry(entry, localOnly = true)
            return
        }
        val cand = pending.externalCandidate
        if (cand != null) {
            playExternalCandidate(cand, usePickerTarget = false)
            return
        }
        val ext = pending.externalTarget
        if (ext != null) {
            playAnyTitle(
                id = ext.id,
                imdbId = ext.imdbId,
                type = ext.type,
                title = ext.title,
                year = ext.year,
                season = ext.season,
                episode = ext.episode,
            )
        }
    }

    fun switchCastToPhone() {
        val session = cast.value.session ?: lastCastSession.value ?: return
        val castEntry = session.state.entry
        val castKey = castEntry?.key
        val castId = castEntry?.id.orEmpty()
        val resumePos = session.state.positionMs
        val currentMusic = music.state.value.currentTrack
        val isMusicCast = MusicCastEncoding.isAudioId(castId) ||
            (currentMusic != null && !castKey.isNullOrBlank() && currentMusic.key == castKey)
        if (isMusicCast && currentMusic != null && (castKey.isNullOrBlank() || currentMusic.key == castKey)) {
            selectedCastReceiver.value = null
            stopCasting()
            showTvsDialog.value = false
            if (resumePos > 0L) music.seekTo(resumePos)
            music.play()
            return
        }
        val entry = entries.value.firstOrNull { it.key == castKey }
            ?: lastCastEntry?.takeIf { castKey.isNullOrBlank() || it.key == castKey }
            ?: return
        selectedCastReceiver.value = null
        stopCasting()
        showTvsDialog.value = false
        if (MusicCastEncoding.isAudioEntry(entry)) {
            val item = TrackItem(
                entry = entry,
                title = trackName(entry),
                artist = entry.music?.artist.orEmpty(),
                album = entry.title,
                albumKey = "album:${entry.seriesKey.ifEmpty { entry.id }}",
                hue = (sleeveHash(fold(entry.title)) % 360L).toInt(),
                seed = sleeveHash(fold(entry.title)),
                trackNo = trackNo(entry),
                disc = entry.season,
                track = entry.episode,
            )
            music.playTrackList(listOf(item), 0, item.album.ifBlank { item.title })
            if (resumePos > 0L) music.seekTo(resumePos)
            return
        }
        recordWatchProgress(entry, resumePos, session.state.durationMs)
        openVideo(entry, startPositionMs = resumePos.takeIf { it > 0L })
    }

    @Volatile var inForeground: Boolean = true
    // LAN discovery's mDNS needs the multicast lock; a cast stream or music playback needs Wi-Fi at full speed.
    private val wifi = app.getSystemService(WifiManager::class.java)
    private val multicastLock = wifi.createMulticastLock("PearTube LAN discovery").apply { setReferenceCounted(false) }
    private val wifiLock = wifi.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "PearTube Cast stream").apply { setReferenceCounted(false) }
    val soundFontSelected = MutableStateFlow(SoundFont.file(dataDir).isFile)
    val soundFontBusy = MutableStateFlow(false)
    val soundFontError = MutableStateFlow<String?>(null)
    private val storageInspection = StorageInspection(scope) {
        val raw = worker.storageBreakdown()
        val dataDir = app.applicationInfo?.dataDir?.let(::File)
        val androidDirs = SafeDirScanner.scanAppStorageDirs(
            dataDir = dataDir,
            noBackupDir = app.noBackupFilesDir,
            filesDir = app.filesDir,
            cacheDir = app.cacheDir,
        )
        StorageBreakdown.from(raw, androidDirs)
    }
    val storageBreakdown = storageInspection.breakdown
    val storageBreakdownBusy = storageInspection.busy
    val storageBreakdownError = storageInspection.error

    /**
     * Settings > Copy / Share diagnostics: the engine's report, or when it does not answer within 5 s (a hang, or the
     * Rust engine) its log file read directly, plus the build, the device and the last app crash.
     */
    suspend fun diagnosticsExport(): String {
        var engineError: String? = null
        val engine = try {
            withTimeoutOrNull(5_000) { worker.diagnostics() }
                ?: null.also { engineError = "The engine did not answer within 5 s" }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            engineError = e.message ?: e.toString()
            null
        }
        return withContext(Dispatchers.IO) {
            Diagnostics.export(
                build = appBuildProvenance(),
                device = Diagnostics.device(),
                engine = engine,
                engineError = engineError,
                nodeDir = worker.nodeDir,
                crashDir = Diagnostics.crashDir(app),
            )
        }
    }

    private val starts = Channel<Settings>(Channel.UNLIMITED)
    private val refreshes = Channel<Unit>(Channel.CONFLATED)
    private val lookups = RunningLookups()
    private val noDevice = NoDeviceSongs()

    /** Lists of the engine are numbered when they are asked for. One older than [newestList] that comes late is dropped. */
    private var listsAsked = 0
    private var newestList = 0
    private var lookupEnds: Job? = null

    init {
        val initial = settings.value
        _metaSourcesState.value = MetaSourcesState(
            sources = initial.metaSources.mapNotNull { rawKey ->
                val cleanKey = rawKey.trim()
                if (cleanKey.isEmpty()) return@mapNotNull null
                MetaSourceInfo(
                    key = cleanKey,
                    uri = if (cleanKey.startsWith("peartube://", ignoreCase = true)) cleanKey else "peartube://meta/$cleanKey",
                )
            },
            p2pOnlyMetadata = initial.p2pOnlyMetadata,
            seedFullMetadata = initial.seedFullMetadata,
        )
        ExternalDiscoveryApi.configureLocalMeta(
            apiBaseUrl = null,
            failClosed = initial.privateRouting || initial.p2pOnlyMetadata,
        )
        ExternalDiscoveryApi.onAlbumArtRemembered = { artist, album, url ->
            syncAlbumArtToAccount(artist, album, url)
        }
        scope.launch(recentWatchIo) {
            if (!(vaultStatus.value.configured && vaultStatus.value.locked)) {
                val loaded = if (vaultStatus.value.configured) {
                    withContext(personalStateIo) { sealedRecentWatches.load().value.orEmpty() }
                } else {
                    loadRecentWatchesFromDisk()
                }
                if (loaded.isNotEmpty()) {
                    withContext(Dispatchers.Main.immediate) {
                        if (!(vaultStatus.value.configured && vaultStatus.value.locked) && _recentWatches.value.isEmpty()) {
                            _recentWatches.value = loaded
                        }
                    }
                }
            }
            for (items in recentWatchWrites) {
                if (vaultStatus.value.configured) {
                    if (!vaultStatus.value.locked) {
                        withContext(personalStateIo) { sealedRecentWatches.save(items.value, items.whole) }
                    }
                } else {
                    saveRecentWatchesToDisk(items.value)
                }
            }
        }
        scope.launch(Dispatchers.IO) {
            // At most one timed sealed write per 5 s; a playback close or a vault lock flushes at once.
            for (unit in furthestWrites) {
                flushVaultFurthest()
                delay(5_000L)
            }
        }
        scope.launch(personalStateIo) {
            for (history in historyWrites) {
                if (vaultStatus.value.configured) {
                    if (!vaultStatus.value.locked) {
                        sealedHistory.save(history.value, history.whole)
                    }
                    continue
                }
                val json = JSONObject()
                history.value.forEach { (key, progress) -> json.put(key, progress.json()) }
                var stream: java.io.FileOutputStream? = null
                try {
                    stream = historyFile.startWrite()
                    stream.write(json.toString().toByteArray(Charsets.UTF_8))
                    historyFile.finishWrite(stream)
                } catch (_: Exception) {
                    stream?.let(historyFile::failWrite)
                }
            }
        }
        scope.launch {
            worker.events.collect { event ->
                when (event) {
                    Worker.Event.Update -> refreshes.trySend(Unit)
                    is Worker.Event.Sources -> {
                        val next = settings.value.copy(sources = event.list)
                        runCatching { saveSettingsToDisk(next) }
                        settings.value = next
                        if (next.hasSources) markOnboardingCompleted()
                    }
                    is Worker.Event.Cast -> {
                        handleCastStatusUpdate(event.status)
                    }
                    is Worker.Event.Vault -> {
                        val effective = if (pendingVaultLock && !event.status.locked) {
                            event.status.copy(locked = true)
                        } else {
                            event.status
                        }
                        updateVaultStatus(effective)
                    }
                    Worker.Event.Account -> {
                        accountSyncTriggers.trySend(Unit)
                    }
                    is Worker.Event.Pair -> {
                        pairStatus.value = event.status
                    }
                    is Worker.Event.PairUpdate -> {
                        linkTvController.onRemotePairEvent(event.event)
                    }
                    is Worker.Event.Fatal -> error.value = event.message
                    Worker.Event.Exited -> error.value = "The P2P worker stopped"
                }
            }
        }
        scope.launch {
            for (unit in accountSyncTriggers) {
                syncFromAccount()
                kotlinx.coroutines.delay(250)
            }
        }
        scope.launch {
            for (next in starts) {
                try {
                    startEngine(next)
                    reclaimLegacyStorageOnce()
                    refresh()
                    accountSyncTriggers.trySend(Unit)
                    refreshPairStatus()
                    discoverChromecasts(force = false)
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    android.util.Log.e("PearTube", "worker.start failed: ${e.message}", e)
                    error.value = e.message
                    if (vaultStatus.value.configured && vaultStatus.value.locked && vaultError.value.isNullOrBlank()) {
                        vaultError.value = "Engine failed to start: ${e.message ?: e}"
                    }
                }
            }
        }
        scope.launch {
            for (unit in refreshes) {
                refresh()
                // Later answers to a recent global search arrive as updates: ask the same query again.
                if (globalLive) fetchGlobal()
                kotlinx.coroutines.delay(250)
            }
        }
        scope.launch {
            var wasPlaying = false
            screen.collect { cur ->
                val playing = cur is Screen.Play
                if (wasPlaying && !playing) refreshes.trySend(Unit)
                wasPlaying = playing
            }
        }
        scope.launch {
            status.collect { st ->
                val apiUrl = st?.apiUrl?.takeIf { it.isNotBlank() }
                syncLocalMetaConfig()
                if (apiUrl != null && apiUrl != lastLoadedApiUrl) {
                    lastLoadedApiUrl = apiUrl
                    refreshAcquireJobs()
                    refreshPins()
                    refreshPlugins()
                    refreshSoulseekSettings()
                    refreshMetaSources()
                    loadExternalConfig()
                    refreshHomeCatalogShelves(force = false)
                    refreshBecauseYouWatchedShelves(force = false)
                    enrichMissingRecentWatchGenres()
                    loadDiscoverCreators(autoLoadFeed = currentRoom.value == Room.Creators && discoverActiveTopic.value == null)
                    if (!vaultStatus.value.locked && !pendingVaultLock) {
                        accountSyncTriggers.trySend(Unit)
                    }
                }
            }
        }
        scope.launch {
            while (true) {
                val shouldPoll = combine(acquireJobs, showAddSheet, status, externalSaves) { jobs, sheetOpen, st, saves ->
                    !st?.apiUrl.isNullOrBlank() && (sheetOpen || saves.pending || jobs.any { it.isActive })
                }.first { it }
                if (shouldPoll) {
                    refreshAcquireJobs()
                    delay(2_000L)
                }
            }
        }
        // A finished external save follows the library once the library shows its item.
        scope.launch {
            combine(entries, externalSaves) { list, saves -> list.takeIf { saves.unlisted } }.collect { list ->
                if (list == null) return@collect
                val ids = list.mapTo(HashSet(list.size)) { it.id.lowercase(Locale.ROOT) }
                externalSaves.value = externalSaves.value.library(ids)
            }
        }
        // The player of a Discover video shows the save state of its video by the rule of the video page, also after
        // the page moved on to another video: Save turns off while a save of the video runs, and comes back when the
        // save fails or the item leaves the library. A session written back from an older copy, as by playback
        // recovery, gets the current state too. Download progress alone does not change that state.
        scope.launch {
            val activeAcquireIds = acquireJobs.map { jobs -> jobs.filter { it.isActive }.map { it.id } }
            val changes = combine(
                activeExternalPlayback, externalSaves, activeAcquireIds.distinctUntilChanged(), entries,
            ) { _, _, _, _ -> }
            changes.collect {
                val active = activeExternalPlayback.value ?: return@collect
                val watch = active.discoverWatch ?: return@collect
                val saved = externalVideoSaveStarted(watch)
                if (active.saved != saved) activeExternalPlayback.value = active.copy(saved = saved)
            }
        }
        // Pins download in the engine; poll them so the background policy sees each one finish.
        scope.launch {
            while (true) {
                pinnedItems.first { downloadingPins(it).isNotEmpty() }
                delay(5_000L)
                loadPins()
            }
        }
        scope.launch {
            while (true) {
                screen.first { it is Screen.Network }
                while (screen.value is Screen.Network) {
                    if (inForeground) {
                        runCatching { worker.status() }.onSuccess { recordStatus(it) }
                    }
                    delay(1_500L)
                }
            }
        }
        scope.launch {
            musicState.collect { ms ->
                if (ms.playing) {
                    musicSessionActive = true
                } else if (!ms.hasQueue) {
                    musicSessionActive = false
                }
                syncMediaService()
            }
        }
        starts.trySend(settings.value)
        registerNetworkRecoveryCallback()
        registerScreenOffReceiver()
        scope.launch {
            combine(identity, accountSyncStatus, vaultStatus) { id, account, vault ->
                Triple(id?.channel, account.accountKey, vault.locked)
            }.distinctUntilChanged().drop(1).collect { clearNoDevice() }
        }
    }

    private fun isOnline(): Boolean =
        runCatching { app.getSystemService(ConnectivityManager::class.java)?.activeNetwork != null }.getOrDefault(true)

    /** What a lookup found before the network, the account or the vault lock changed says nothing now. */
    private fun clearNoDevice() {
        newestList = listsAsked
        refreshes.trySend(Unit)
        music.clearNoDevice()
        if (noDevice.clear()) publish(noDevice.shown(entries.value))
    }

    private fun registerNetworkRecoveryCallback() {
        runCatching {
            val cm = app.getSystemService(ConnectivityManager::class.java) ?: return
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onLost(network: Network) {
                    scope.launch { clearNoDevice() }
                }

                override fun onAvailable(network: Network) {
                    scope.launch {
                        clearNoDevice()
                        if (!status.value?.apiUrl.isNullOrBlank()) {
                            loopbackApi.resumeJobs()
                            refreshAcquireJobs()
                        }
                        verifyOrReattachCast()
                    }
                }
            })
        }
    }

    fun onForeground() {
        inForeground = true
        backgroundLockJob?.cancel()
        backgroundLockJob = null
        vaultGraceJob?.cancel()
        vaultGraceJob = null
        foregroundVaultLockJob?.cancel()
        foregroundVaultLockJob = null
        val now = System.currentTimeMillis()
        val shouldLock = shouldLockVaultOnForeground(
            vaultConfigured = vaultStatus.value.configured,
            vaultCurrentlyLocked = vaultStatus.value.locked,
            pendingVaultLock = pendingVaultLock,
            deviceLocked = isDeviceLocked(),
            backgroundedAtMs = backgroundedAtMs,
            nowMs = now,
            graceMs = vaultAutoLockGraceMs,
        )
        backgroundedAtMs = 0L
        var lockEpoch = -1L
        if (shouldLock) {
            pendingVaultLock = true
            lockEpoch = vaultEpoch.incrementAndGet()
            vaultStatus.value = vaultStatus.value.copy(locked = true)
            lockMusic()
        } else {
            pendingVaultLock = false
        }
        applyBackgroundPolicy(forceResume = true)
        if (vaultStatus.value.configured && vaultStatus.value.locked && vaultKeychain.hasStoredKey() && !manualVaultLocked && !promptedForCurrentLock && !vaultBusy.value) {
            promptedForCurrentLock = true
            autoUnlockRequested.value = true
        }
        if (shouldLock) {
            foregroundVaultLockJob = scope.launch {
                val lockedStatus = runCatching {
                    withTimeoutOrNull(8_000L) { worker.vaultLock() }
                }.getOrNull()
                if (lockedStatus != null && vaultEpoch.get() == lockEpoch && !vaultBusy.value) {
                    updateVaultStatus(lockedStatus, fromRefresh = true, expectedEpoch = lockEpoch)
                    if (lockedStatus.locked) pendingVaultLock = false
                }
            }
        }
        scope.launch {
            refresh()
            if (!shouldLock && !vaultStatus.value.locked && !pendingVaultLock) {
                syncFromAccount()
            }
            if (!status.value?.apiUrl.isNullOrBlank()) {
                loopbackApi.resumeJobs()
                refreshAcquireJobs()
            }
            verifyOrReattachCast()
        }
    }

    /** Storage contribution: persisted, then applied to the live worklet. */
    fun setCacheLimit(gb: Int) {
        val capGb = clampCacheMaxGb(gb)
        val next = settings.value.copy(cacheMaxGb = capGb)
        runCatching { saveSettingsToDisk(next) }
        settings.value = next
        scope.launch { runCatching { worker.setCacheMax(capGb.toLong() * 1_000_000_000L) } }
    }

    fun save(next: Settings) {
        val prev = settings.value
        val clean = next.withoutMnemonic()
        val privacyChanged = prev.privateRouting != clean.privateRouting ||
            prev.p2pOnlyMetadata != clean.p2pOnlyMetadata
        saveSettingsToDisk(clean)
        settings.value = clean
        if (clean.hasSources) markOnboardingCompleted()
        syncSettingsDiffToAccount(prev, clean)
        _metaSourcesState.value = _metaSourcesState.value.copy(
            p2pOnlyMetadata = clean.p2pOnlyMetadata,
            seedFullMetadata = clean.seedFullMetadata,
        )
        status.value = null
        lastLoadedApiUrl = null
        if (privacyChanged) {
            cinemaDiscoverCache.clear()
            resetCatalogShelvesForPrivacy()
        }
        syncLocalMetaConfig()
        publish(emptyList())
        navStack.value = listOf(Screen.Main)
        starts.trySend(clean)
    }

    // A followed channel keeps catching up after the app leaves the screen: the worklet and its LAN
    // sockets stay up for a bounded window, so the library is not frozen at whatever it held when the
    // phone went down. Past the window it sleeps exactly as before.
    private var backgroundSyncUntil = 0L
    private val backgroundSyncWindowMs = 2 * 60_000L

    // Vault auto-lock uses an independent extended grace window (10 min) and device-lock triggers
    // so brief app switches keep the vault unlocked while parking storage/sockets cleanly.
    private val vaultAutoLockGraceMs = DEFAULT_VAULT_AUTO_LOCK_GRACE_MS
    private var backgroundedAtMs = 0L
    @Volatile private var pendingVaultLock = false
    private var vaultGraceJob: Job? = null
    private var foregroundVaultLockJob: Job? = null
    private var screenOffReceiverRegistered = false
    private val screenOffReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == Intent.ACTION_SCREEN_OFF) {
                onDeviceLockOrScreenOff()
            }
        }
    }

    private fun registerScreenOffReceiver() {
        if (screenOffReceiverRegistered) return
        val filter = IntentFilter(Intent.ACTION_SCREEN_OFF)
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                app.registerReceiver(screenOffReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                @Suppress("UnspecifiedRegisterReceiverFlag")
                app.registerReceiver(screenOffReceiver, filter)
            }
            screenOffReceiverRegistered = true
        }
    }

    fun onCleared() {
        vaultGraceJob?.cancel()
        vaultGraceJob = null
        if (screenOffReceiverRegistered) {
            runCatching { app.unregisterReceiver(screenOffReceiver) }
            screenOffReceiverRegistered = false
        }
    }

    private fun isDeviceLocked(): Boolean {
        val km = app.getSystemService(KeyguardManager::class.java) ?: return false
        return km.isDeviceLocked
    }

    private fun onDeviceLockOrScreenOff() {
        val curVault = vaultStatus.value
        if (!curVault.configured) return
        pendingVaultLock = true
        val lockEpoch = vaultEpoch.incrementAndGet()
        vaultStatus.value = curVault.copy(locked = true)
        lockMusic()
        if (!workerSuspended) {
            scope.launch {
                val lockedStatus = runCatching {
                    withTimeoutOrNull(8_000L) { worker.vaultLock() }
                }.getOrNull()
                if (lockedStatus != null && vaultEpoch.get() == lockEpoch) {
                    updateVaultStatus(lockedStatus, fromRefresh = true, expectedEpoch = lockEpoch)
                    if (lockedStatus.locked) pendingVaultLock = false
                }
            }
        }
    }

    private fun scheduleVaultGraceLock() {
        vaultGraceJob?.cancel()
        val curVault = vaultStatus.value
        if (!curVault.configured || curVault.locked) {
            vaultGraceJob = null
            return
        }
        val bgAt = backgroundedAtMs
        val elapsed = if (bgAt > 0L) (System.currentTimeMillis() - bgAt).coerceAtLeast(0L) else 0L
        val remaining = (vaultAutoLockGraceMs - elapsed).coerceAtLeast(0L)
        vaultGraceJob = scope.launch {
            if (remaining > 0L) {
                delay(remaining)
            }
            if (inForeground) return@launch
            val latestVault = vaultStatus.value
            if (!latestVault.configured) return@launch
            pendingVaultLock = true
            val lockEpoch = vaultEpoch.incrementAndGet()
            vaultStatus.value = latestVault.copy(locked = true)
            lockMusic()
            if (!workerSuspended) {
                val lockedStatus = runCatching {
                    withTimeoutOrNull(8_000L) { worker.vaultLock() }
                }.getOrNull()
                if (lockedStatus != null && vaultEpoch.get() == lockEpoch) {
                    updateVaultStatus(lockedStatus, fromRefresh = true, expectedEpoch = lockEpoch)
                    if (lockedStatus.locked) pendingVaultLock = false
                }
            }
        }
    }

    fun onBackground() {
        manualVaultLocked = false
        promptedForCurrentLock = false
        backgroundLockJob?.cancel()
        backgroundLockJob = null
        val now = System.currentTimeMillis()
        if (backgroundedAtMs == 0L) {
            backgroundedAtMs = now
        }
        music.persistNow(notifyRemote = false)
        if (settings.value.hasSources) {
            backgroundSyncUntil = now + backgroundSyncWindowMs
            scope.launch {
                kotlinx.coroutines.delay(backgroundSyncWindowMs + 1_000L)
                applyBackgroundPolicy()
            }
        }
        applyBackgroundPolicy()
        if (isDeviceLocked()) {
            onDeviceLockOrScreenOff()
        } else {
            scheduleVaultGraceLock()
        }
    }

    fun setPlayerActive(active: Boolean) {
        scope.launch { runCatching { worker.setPlayerActive(active) } }
    }

    private fun shouldKeepWorkerAwake(): Boolean =
        isCastSessionLive(cast.value.session) ||
            (castReconnecting.value && System.currentTimeMillis() < castReconnectUntilMs) ||
            musicState.value.playing ||
            musicState.value.buffering ||
            (activeVideo.value != null && videoMode.value != VideoDisplayMode.Closed) ||
            downloads.value.isNotEmpty() ||
            acquireJobs.value.any { it.isActive } ||
            downloadingPins(pinnedItems.value).isNotEmpty() ||
            System.currentTimeMillis() < backgroundSyncUntil

    // The one rule for the background: in front, or behind with a cast, active music, a download or
    // the sync window open, the worklet runs and both locks are held; otherwise both stop.
    // While any download or acquire/Soulseek job is active, keep a dataSync Foreground Service
    // running; while playing media or casting to a TV, keep MediaPlaybackService in foreground
    // so Android's Cached App Freezer does not freeze sockets with the screen off.
    @Synchronized
    fun applyBackgroundPolicy(forceResume: Boolean = false) {
        if (inForeground || shouldKeepWorkerAwake()) {
            multicastLock.acquire()
            wifiLock.acquire()
            if (workerSuspended || forceResume) {
                workerSuspended = false
                worker.resume()
            }
        } else {
            if (!workerSuspended) {
                workerSuspended = true
                worker.suspend()
            }
            if (wifiLock.isHeld) wifiLock.release()
            if (multicastLock.isHeld) multicastLock.release()
        }
        TransferService.sync(app, acquireJobs.value, downloads.value, pinnedItems.value)
        MediaPlaybackService.sync(app, currentMediaSnapshot())
    }

    private fun clearStickyCast(cancelJob: Boolean = true) {
        stickyCastReceiverId = null
        lastCastSession.value = null
        castReconnecting.value = false
        castReconnectUntilMs = 0L
        if (cancelJob) {
            castReconnectJob?.cancel()
            castReconnectJob = null
        }
    }

    private fun markCastConnected(session: CastSession) {
        stickyCastReceiverId = session.receiverId
        lastCastSession.value = session
        castReconnecting.value = false
        castReconnectUntilMs = 0L
        castReconnectJob?.cancel()
        castReconnectJob = null
    }

    private fun handleCastStatusUpdate(status: CastStatus) {
        cast.value = status
        val session = status.session
        if (session != null) {
            if (isCastSessionLive(session)) {
                markCastConnected(session)
            } else {
                clearStickyCast()
            }
        } else {
            val targetId = stickyCastReceiverId
            if (targetId != null) {
                scheduleCastReconnect(targetId)
            }
        }
        if (pauseOnLoadUntilMs > 0L) {
            val now = System.currentTimeMillis()
            if (now > pauseOnLoadUntilMs || session == null) {
                pauseOnLoadUntilMs = 0L
            } else if (session.state.playing && !pauseOnLoadSent) {
                pauseOnLoadSent = true
                pauseOnLoadUntilMs = 0L
                scope.launch {
                    runCatching { worker.castControl(JSONObject().put("action", "pause")) }
                        .getOrNull()
                        ?.let { handleCastStatusUpdate(it) }
                }
            }
        }
        applyBackgroundPolicy()
    }

    private fun scheduleCastReconnect(receiverId: String, immediate: Boolean = false) {
        castReconnectUntilMs = System.currentTimeMillis() + castReconnectWindowMs
        castReconnecting.value = true
        if (castReconnectJob?.isActive == true) {
            if (!immediate) return
            castReconnectJob?.cancel()
            castReconnectJob = null
        }
        castReconnectJob = scope.launch {
            // Give the engine's own immediate on_close reattach a beat before issuing another attach.
            if (!immediate) delay(1_500L)
            var attempt = 0
            while (stickyCastReceiverId == receiverId &&
                cast.value.session == null &&
                System.currentTimeMillis() < castReconnectUntilMs
            ) {
                val cur = runCatching { worker.castStatus() }.getOrNull()
                if (cur?.session != null) {
                    handleCastStatusUpdate(cur)
                    return@launch
                }
                val attached = runCatching { worker.castAttach(receiverId) }.getOrNull()
                val attachedSession = attached?.session
                if (attached != null && attachedSession != null) {
                    if (isCastSessionLive(attachedSession)) {
                        handleCastStatusUpdate(attached)
                    } else {
                        runCatching { worker.castStop(false) }
                        clearStickyCast(cancelJob = false)
                        cast.value = attached.copy(session = null)
                        applyBackgroundPolicy()
                    }
                    return@launch
                }
                delay(nextCastReconnectDelayMs(attempt))
                attempt++
            }
            if (cast.value.session == null) {
                castReconnecting.value = false
                castReconnectUntilMs = 0L
                applyBackgroundPolicy()
            }
        }
    }

    private suspend fun verifyOrReattachCast() {
        val liveSession = cast.value.session
        if (liveSession != null) {
            if (!isCastSessionLive(liveSession)) return
            val probed = runCatching { worker.castControl(JSONObject().put("action", "status")) }
            probed
                .onSuccess { handleCastStatusUpdate(it) }
                .onFailure {
                    if (stickyCastReceiverId == liveSession.receiverId) {
                        scheduleCastReconnect(liveSession.receiverId, immediate = true)
                    }
                }
            return
        }
        val stickyId = stickyCastReceiverId
        if (stickyId != null) {
            scheduleCastReconnect(stickyId, immediate = true)
            applyBackgroundPolicy()
            return
        }
        val selectedId = selectedCastReceiver.value?.id ?: return
        runCatching { worker.castAttach(selectedId) }.onSuccess { st ->
            if (st.session != null && isCastSessionLive(st.session)) {
                handleCastStatusUpdate(st)
            }
        }
    }

    fun openUriOrKey(raw: String) {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return
        if (isPairInviteInput(trimmed)) {
            showTvsDialog.value = false
            showAddSheet.value = false
            openLinkDeviceSheet(prefillCode = trimmed)
            if (trimmed.startsWith("peartube://pair/", ignoreCase = true)) {
                joinDeviceWithInvite(trimmed, activity = MainActivity.currentActivity())
            }
            return
        }
        parsePeartubeAddUrl(trimmed)?.let { targetUrl ->
            openAddSheet(prefillUrl = targetUrl, autoIdentify = true)
            return
        }
        if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true)) {
            openAddSheet(prefillUrl = trimmed, autoIdentify = true)
            return
        }
        if (trimmed.startsWith("peartube://meta/", ignoreCase = true)) {
            addMetaSource(trimmed)
            return
        }
        scope.launch {
            try {
                val res = worker.openUri(trimmed)
                res.source?.let { src ->
                    val next = settings.value.withSource(SourceSpec(src.key, src.kind, src.alias))
                    saveSettingsToDisk(next)
                    settings.value = next
                    markOnboardingCompleted()
                    pushAccountPut(
                        "source:${src.key.lowercase(Locale.ROOT)}",
                        JSONObject()
                            .put("key", src.key.lowercase(Locale.ROOT))
                            .put("kind", src.kind.ifBlank { "channel" })
                            .put("alias", src.alias)
                            .put("addedAt", System.currentTimeMillis()),
                    )
                    navStack.value = listOf(Screen.Main)
                    notice.value = "Followed ${src.alias.ifBlank { "channel" }}"
                    // The worklet only parsed the link: no node is running, so start one, whatever was followed before.
                    if (status.value == null) starts.trySend(next)
                }
                res.entry?.let { noDevice.shown(listOf(it)).single() }?.let { entry ->
                    val isAudioTrack = !entry.id.startsWith("imdb:") && (
                        entry.season != null ||
                            entry.music != null ||
                            entry.id.startsWith("yt:") ||
                            entry.id.startsWith("sc:") ||
                            entry.id.startsWith("album:") ||
                            entry.id.startsWith("mb:") ||
                            entry.id.startsWith("discogs:")
                        )
                    if (isAudioTrack) {
                        val item = TrackItem(
                            entry = entry,
                            title = trackName(entry),
                            artist = entry.music?.artist.orEmpty(),
                            album = entry.title,
                            albumKey = "album:${entry.seriesKey.ifEmpty { entry.id }}",
                            hue = (sleeveHash(fold(entry.title)) % 360L).toInt(),
                            seed = sleeveHash(fold(entry.title)),
                            trackNo = trackNo(entry),
                            disc = entry.season,
                            track = entry.episode,
                        )
                        music.playTrackList(listOf(item), 0, item.album.ifBlank { item.title })
                    } else {
                        music.pauseForVideo()
                        pushScreen(Screen.Play(entry))
                    }
                }
                if (res.action == "access" && res.channel.isNotBlank() && res.epoch >= 1L && res.key.isNotBlank()) {
                    val accessId = "${res.channel}:${res.epoch}"
                    appliedAccessKeyIds.add(accessId)
                    pushAccountPut(
                        "access:$accessId",
                        AccountAccessKey(
                            channel = res.channel,
                            epoch = res.epoch,
                            key = res.key,
                        ).toJson().put("updatedAt", System.currentTimeMillis()),
                    )
                    notice.value = "Saved subscriber access pass"
                }
                if (res.action == "receiver") {
                    cast.value = worker.castStatus()
                    val receiver = res.receiver ?: error("This TV didn't share its identity. Please scan again.")
                    selectCastReceiver(receiver)
                }
                refresh()
            } catch (e: Exception) {
                error.value = e.message
            }
        }
    }

    /** Asks relays the app does not follow for [query]. Later answers come back with the next minute's updates. */
    fun searchGlobal(query: String) {
        val q = query.trim()
        if (q.length < 2) return
        recordRecentSearch(q)
        val prev = global.value
        global.value = GlobalSearch(query = q, rows = if (prev.query == q) prev.rows else emptyList(), askedAt = System.currentTimeMillis())
        fetchGlobal()
    }

    private fun fetchGlobal() {
        val q = global.value.query
        global.value = global.value.copy(busy = true)
        scope.launch {
            val res = runCatching { worker.searchGlobal(q) }
            if (global.value.query != q) return@launch
            global.value = res.fold(
                { global.value.copy(rows = it, busy = false, error = null) },
                { global.value.copy(busy = false, error = it.message) },
            )
        }
    }

    private val globalLive: Boolean
        get() = global.value.let { !it.busy && it.askedAt > 0 && System.currentTimeMillis() - it.askedAt < 60_000 }

    private fun castStreamUrlForEntry(entry: Entry): String {
        val raw = entry.streamUrl.trim()
        if (raw.isEmpty()) return ""
        val isExternal = entry.sourceKind == "external" || entries.value.none { it.key == entry.key }
        return if (isExternal) raw else ""
    }

    private fun pendingCastForEntry(entry: Entry, startPositionMs: Long): PendingCast {
        val isAudio = MusicCastEncoding.isAudioEntry(entry)
        val artist = entry.music?.artist.orEmpty()
        val displayTitle = if (isAudio) {
            MusicCastEncoding.musicCastTitle(trackName(entry), artist)
        } else {
            entry.title
        }
        return PendingCast(
            entryKey = entry.key,
            title = displayTitle,
            startPositionMs = startPositionMs,
            streamUrl = castStreamUrlForEntry(entry),
            id = if (isAudio) MusicCastEncoding.musicCastId(entry.id, entry.key) else entry.id,
            size = entry.size,
            entry = entry,
            isAudio = isAudio,
            artist = artist,
            album = if (isAudio) entry.title else "",
        )
    }

    private fun castEntryToReceiver(receiverId: String, entry: Entry, startPositionMs: Long) {
        lastCastEntry = entry
        val isAudio = MusicCastEncoding.isAudioEntry(entry)
        val artist = entry.music?.artist.orEmpty()
        castToReceiver(
            receiverId = receiverId,
            key = entry.key,
            preferMode = "auto",
            startPositionMs = startPositionMs,
            streamUrl = castStreamUrlForEntry(entry),
            title = if (isAudio) MusicCastEncoding.musicCastTitle(trackName(entry), artist) else entry.title,
            id = if (isAudio) MusicCastEncoding.musicCastId(entry.id, entry.key) else entry.id,
            size = entry.size,
            isAudio = isAudio,
        )
    }

    fun castEntryOrSheet(entry: Entry, startPositionMs: Long = 0L) {
        val activeId = cast.value.session?.receiverId ?: selectedCastReceiver.value?.id
        if (activeId != null) {
            castEntryToReceiver(activeId, entry, startPositionMs)
        } else {
            pendingCast.value = pendingCastForEntry(entry, startPositionMs)
            showTvsDialog.value = true
        }
    }

    fun openTvsPickerForEntry(entry: Entry, startPositionMs: Long = 0L) {
        val ext = activeExternalPlayback.value
        val inferredTarget = if (entry.sourceKind == "external" && ext?.hasSearchTarget == true) {
            ExternalCastTarget(
                id = ext.id,
                imdbId = ext.imdbId,
                type = ext.mediaType,
                title = ext.title,
                year = ext.year,
                season = ext.season,
                episode = ext.episode,
            )
        } else {
            null
        }
        val watchQuals = if (entry.sourceKind == "external") {
            ext?.qualityVariants?.map { it.first }.orEmpty()
        } else {
            emptyList()
        }
        pendingCast.value = pendingCastForEntry(entry, startPositionMs).copy(
            externalTarget = inferredTarget,
            watchQualities = watchQuals,
        )
        chromecastError.value = null
        chromecastStatusText.value = null
        showTvsDialog.value = true
        discoverChromecasts(force = false)
        refreshChromecastStatus()
        if (inferredTarget != null) {
            startCastPresearch(inferredTarget)
        }
    }

    fun refreshCast() {
        scope.launch {
            runCatching { worker.castStatus() }
                .onSuccess { handleCastStatusUpdate(it) }
                .onFailure { err ->
                    if (err.message?.contains("Not started", ignoreCase = true) != true) {
                        error.value = err.message
                    }
                }
        }
    }

    fun focusSource(key: String) {
        scope.launch {
            runCatching {
                worker.focusSource(key)
                refresh()
            }
        }
    }

    fun pairCastByCode(id: String, code: String) = pairCast(
        JSONObject().put("id", id).put("code", code.trim().uppercase()),
        "This TV did not finish connecting. Check the code on the TV.",
    )

    fun pairCastByCodeAuto(code: String) {
        val clean = code.trim().uppercase()
        if (clean.isEmpty()) return
        val target = cast.value.receivers.firstOrNull { it.current && !it.paired && it.online }
            ?: cast.value.receivers.firstOrNull { it.current && !it.paired }
            ?: cast.value.receivers.firstOrNull { it.current }
        if (target != null) {
            pairCastByCode(target.id, clean)
        } else {
            pairCast(
                JSONObject().put("code", clean),
                "No TV answered that code. Make sure the TV is on this network.",
            )
        }
    }

    fun pairCastByUriOrHost(raw: String) {
        val trimmed = raw.trim()
        if (trimmed.startsWith("peartube:", ignoreCase = true)) openUriOrKey(trimmed)
        else pairCast(JSONObject().put("address", trimmed), "Couldn't identify that screen. Select it on Wi-Fi or scan its TV QR code.")
    }

    private fun pairCast(params: JSONObject, unpaired: String) {
        scope.launch {
            runCatching { worker.castPair(params) }
                .onSuccess { (result, pairedId) ->
                    cast.value = result
                    val receiver = result.receivers.firstOrNull { it.id == pairedId && it.paired }
                    if (receiver != null) selectCastReceiver(receiver) else error.value = unpaired
                }
                .onFailure { error.value = it.message }
        }
    }

    fun removeCastReceiver(id: String) {
        if (stickyCastReceiverId == id) clearStickyCast()
        scope.launch {
            runCatching { worker.castRemove(id) }.onSuccess {
                cast.value = it
                applyBackgroundPolicy()
            }
        }
    }

    fun castToReceiver(
        receiverId: String,
        key: String,
        preferMode: String = "auto",
        startPositionMs: Long = 0L,
        streamUrl: String = "",
        title: String = "",
        id: String = "",
        size: Long = 0L,
        isAudio: Boolean = false,
    ) {
        castReconnectJob?.cancel()
        castReconnectJob = null
        castReconnecting.value = false
        stickyCastReceiverId = receiverId
        scope.launch {
            try {
                val result = worker.castPlay(
                    receiverId = receiverId,
                    key = key,
                    preferMode = preferMode,
                    startPositionMs = startPositionMs,
                    streamUrl = streamUrl,
                    title = title,
                    id = id,
                    size = size,
                )
                if (!isAudio) {
                    pauseOnLoadUntilMs = System.currentTimeMillis() + 6_000L
                    pauseOnLoadSent = false
                } else {
                    pauseOnLoadUntilMs = 0L
                    pauseOnLoadSent = false
                }
                result.receivers.firstOrNull { it.id == receiverId }?.let { rec ->
                    selectedCastReceiver.value = rec
                    LanTvRemoteLogic.findMatchingLanDevice(rec, lanTvDevices.value)?.let { lanDev ->
                        connectToLanTv(lanDev)
                    }
                }
                handleCastStatusUpdate(result)
                pendingCast.value = null
                showMusicPlayer.value = false
                showTvsDialog.value = true
                if (isAudio) {
                    music.pause()
                } else {
                    if (activeVideo.value != null || screen.value is Screen.Play) closeVideo()
                    if (musicState.value.playing || musicState.value.buffering) music.pause()
                    if (!pauseOnLoadSent) {
                        runCatching { worker.castControl(JSONObject().put("action", "pause")) }
                            .getOrNull()
                            ?.let { handleCastStatusUpdate(it) }
                    }
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                if (cast.value.session == null && lastCastSession.value == null) {
                    clearStickyCast()
                    applyBackgroundPolicy()
                }
                error.value = e.message
            }
        }
    }

    fun sendCastControl(params: JSONObject) {
        val action = params.optString("action")
        if (action == "play" || action == "togglePlay") {
            pauseOnLoadUntilMs = 0L
            pauseOnLoadSent = false
        }
        scope.launch {
            val first = runCatching { worker.castControl(params) }
            if (first.isSuccess) {
                first.getOrNull()?.let { handleCastStatusUpdate(it) }
                return@launch
            }
            val targetId = cast.value.session?.receiverId ?: stickyCastReceiverId ?: selectedCastReceiver.value?.id
            if (targetId != null) {
                val retried = runCatching {
                    worker.castAttach(targetId)
                    worker.castControl(params)
                }
                if (retried.isSuccess) {
                    retried.getOrNull()?.let { handleCastStatusUpdate(it) }
                    return@launch
                }
                error.value = retried.exceptionOrNull()?.message ?: first.exceptionOrNull()?.message
            } else {
                error.value = first.exceptionOrNull()?.message
            }
        }
    }

    fun stopCasting() {
        pauseOnLoadUntilMs = 0L
        pauseOnLoadSent = false
        selectedCastReceiver.value = null
        clearStickyCast()
        applyBackgroundPolicy()
        scope.launch {
            runCatching { worker.castStop(true) }.onSuccess {
                cast.value = it
                applyBackgroundPolicy()
            }
        }
    }

    fun detachCasting() {
        pauseOnLoadUntilMs = 0L
        pauseOnLoadSent = false
        selectedCastReceiver.value = null
        clearStickyCast()
        applyBackgroundPolicy()
        scope.launch {
            runCatching { worker.castStop(false) }.onSuccess {
                cast.value = it
                applyBackgroundPolicy()
            }
        }
    }

    fun subscribeDiscovered(disc: DiscoveredSource) {
        openUriOrKey("peartube://channel/${disc.key}?name=${disc.title}")
    }

    fun removeChannelEntry(key: String) {
        scope.launch {
            runCatching { worker.removeEntry(key) }
                .onSuccess { music.onEntryRemoved(key); notice.value = "Removed from channel"; refresh() }
                .onFailure { error.value = it.message }
        }
    }

    fun rotateSubscriberPass() {
        scope.launch {
            runCatching { worker.rotateEpoch() }
                .onSuccess { res -> notice.value = "Rotated to epoch ${res.optLong("epoch", 1L)}"; refresh() }
                .onFailure { error.value = it.message }
        }
    }

    fun renameLinkedWriter(writerKey: String, name: String) {
        val clean = name.trim()
        if (clean.isEmpty()) return
        scope.launch {
            linkedDeviceError.value = null
            runCatching { worker.renameWriter(writerKey, clean) }
                .onSuccess {
                    runCatching { worker.identity(false) }.getOrNull()?.let { identity.value = it }
                    notice.value = "Device renamed"
                    refresh()
                }
                .onFailure {
                    val msg = it.message ?: "Could not rename device"
                    linkedDeviceError.value = msg
                    error.value = msg
                }
        }
    }

    fun revokeLinkedWriter(writerKey: String) {
        if (revokingWriterKey.value != null) return
        scope.launch {
            revokingWriterKey.value = writerKey
            linkedDeviceError.value = null
            try {
                runCatching { worker.revokeWriter(writerKey) }
                    .onSuccess {
                        runCatching { worker.identity(false) }.getOrNull()?.let { identity.value = it }
                        notice.value = "Removed. If someone else has this device, they may still get back in."
                        refresh()
                    }
                    .onFailure {
                        val msg = it.message ?: "Could not remove device"
                        linkedDeviceError.value = msg
                        error.value = msg
                    }
            } finally {
                revokingWriterKey.value = null
            }
        }
    }

    fun clearCache(key: String? = null) {
        scope.launch {
            try {
                notice.value = "Clearing cache & compacting storage…"
                storageInspection.mutate(
                    mutation = {
                        val (cleared, workerReclaimed) = worker.clearCache(key)
                        var reclaimed = workerReclaimed
                        if (key == null) {
                            val extraFreed = withContext(Dispatchers.IO) {
                                var extra = 0L
                                val vaultLocked = vaultStatus.value.configured && vaultStatus.value.locked
                                if (!vaultLocked) {
                                    extra += reclaimLegacyStorageNow()
                                }
                                extra += runCatching { music.clearAudioCache() }.getOrDefault(0L)
                                extra += runCatching { ExternalImageCache.clearDiskCache() }.getOrDefault(0L)
                                // The purge deletes the art files that account records wrote: the next sync writes them again.
                                mergedRemoteAlbumArt.clear()
                                extra += SafeDirScanner.purgeDirFiles(File(app.cacheDir, "tmp"))
                                extra
                            }
                            reclaimed += extraFreed
                        }
                        cleared to reclaimed
                    },
                    followUp = { (cleared, reclaimed) ->
                        refresh()
                        notice.value = when {
                            reclaimed > 0L -> "Freed ${formatBytes(reclaimed)} on device"
                            cleared > 0L -> "Cleared ${formatBytes(cleared)} from cache"
                            else -> "Storage cache compacted"
                        }
                    },
                )
            } catch (e: Exception) {
                error.value = e.message
            }
        }
    }

    val supportsStorageBreakdown: Boolean get() = worker.supportsStorageBreakdown

    fun inspectStorageBreakdown() {
        if (!supportsStorageBreakdown) {
            storageBreakdownError.value = "Storage inspection is only available on the JS engine"
            return
        }
        storageInspection.request()
    }

    fun refreshPins() {
        scope.launch { loadPins() }
    }

    private suspend fun loadPins() {
        try {
            val wasDownloading = downloadingPins(pinnedItems.value).isNotEmpty()
            pinnedItems.value = worker.pins()
            if (wasDownloading || downloadingPins(pinnedItems.value).isNotEmpty()) applyBackgroundPolicy()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            android.util.Log.w("PearTube", "pins failed: ${e.message}")
        }
    }

    /** Mirror downloads on this device; null until read, or when no mirror runs. */
    val stagedCopies = MutableStateFlow<StagedCopies?>(null)

    fun refreshStagedCopies() {
        scope.launch {
            try {
                stagedCopies.value = worker.stagedCopies()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                android.util.Log.w("PearTube", "staged copies failed: ${e.message}")
            }
        }
    }

    /** Deletes staged copies only when the library holds the whole file on this device. */
    fun dropStagedCopies() {
        scope.launch {
            try {
                storageInspection.mutate(
                    mutation = { worker.stagedCopies(drop = true) },
                    followUp = { res ->
                        notice.value = "Freed ${formatBytes(res?.droppedBytes ?: 0L)} of downloaded files"
                        stagedCopies.value = worker.stagedCopies()
                    },
                )
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                error.value = e.message
            }
        }
    }

    /** Download [entry] whole and keep it on this device (Saved on device), or release it back to the cache. */
    fun pinEntry(entry: Entry, on: Boolean = true) {
        val title = entry.music?.title?.takeIf { it.isNotBlank() } ?: entry.title.ifBlank { entry.id }
        pinKey(entry.key, title, on)
    }

    /** Removes a download by key, for pins whose entry is no longer in the catalog. */
    fun unpinKey(key: String) {
        pinKey(key, "", on = false)
    }

    private fun pinKey(key: String, title: String, on: Boolean) {
        scope.launch {
            try {
                worker.pin(key, on)
                notice.value = if (on) "Downloading ${title.ifBlank { "file" }} to this device…" else "Removed download"
                refresh()
                refreshPins()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                error.value = e.message
            }
        }
    }

    /** Album or season download: one notice for the batch; keeps going past single failures and reports the first. */
    fun pinEntries(entries: List<Entry>, on: Boolean) {
        val targets = entries
            .filter { if (on) !it.local && !it.pinned else it.pinned }
            .distinctBy { it.key }
        if (targets.isEmpty()) return
        scope.launch {
            var done = 0
            var firstError: String? = null
            for (e in targets) {
                try {
                    worker.pin(e.key, on)
                    done++
                } catch (ex: Exception) {
                    if (ex is CancellationException) throw ex
                    if (firstError == null) firstError = ex.message ?: "Could not update download"
                }
            }
            if (done > 0) {
                notice.value = when {
                    on && done == 1 -> "Downloading 1 file to this device…"
                    on -> "Downloading $done files to this device…"
                    done == 1 -> "Removed download"
                    else -> "Removed $done downloads"
                }
            }
            firstError?.let { error.value = it }
            refresh()
            refreshPins()
        }
    }

    /**
     * Older builds kept separate stores under no-backup storage. Once per process (and again after
     * vault unlock or on Clear Cache), the node copies owned media out of them. The folders stay.
     */
    private suspend fun reclaimLegacyStorageNow(): Long {
        val dirs = SafeDirScanner.findLegacyStoreDirs(app.noBackupFilesDir)
        if (dirs.isEmpty()) return 0L
        val res = worker.reclaimLegacyStorage(dirs)
        val freed = res.optLong("freedBytes", 0L)
        val kept = res.optInt("kept", 0)
        android.util.Log.i(
            "PearTube",
            "reclaimLegacyStorage: migrated=${res.optInt("migrated")} removed=${res.optInt("removed")} " +
                "kept=$kept freed=$freed",
        )
        val trackers = File(app.noBackupFilesDir, "trackers")
        if (trackers.isDirectory && trackers.list()?.isEmpty() == true) trackers.delete()
        if (kept > 0) {
            // Vault may have been locked during boot; allow retry once unlocked or on Clear Cache.
            legacyStorageReclaimStarted.set(false)
        }
        return freed
    }

    private fun reclaimLegacyStorageOnce() {
        if (!legacyStorageReclaimStarted.compareAndSet(false, true)) return
        scope.launch(Dispatchers.IO) {
            try {
                reclaimLegacyStorageNow()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                legacyStorageReclaimStarted.set(false)
                android.util.Log.w("PearTube", "reclaimLegacyStorage failed: ${e.message}", e)
            }
        }
    }

    /** Exports a copy of [entry] to the public Downloads folder ("Save file to Downloads"). */
    fun exportEntryToDownloads(entry: Entry, nameOverride: String? = null) {
        if (downloadJobs.containsKey(entry.key)) return
        val url = entry.downloadUrl ?: entry.streamUrl
        val bridge = ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc }
        val useIpc = bridge != null && isP2PMediaTarget(entry.key, url, entry.locked, entry.sourceKind)
        if (!useIpc && url.isBlank()) {
            error.value = "This file has no local stream URL yet"
            return
        }
        val rawTitle = (nameOverride ?: entry.title).ifBlank { entry.id }
        downloads.value = downloads.value + (entry.key to DownloadProgress(0L, entry.size))
        notice.value = "Saving $rawTitle to Downloads…"
        val job = scope.launch(Dispatchers.IO) {
            var itemUri: Uri? = null
            var conn: HttpURLConnection? = null
            var mediaHandle: Long? = null
            try {
                runCatching { worker.warm(entry.key) }
                val ipcBridge = if (useIpc) bridge else null
                if (ipcBridge != null) {
                    val opened = ipcBridge.mediaOpen(MediaOpenReq(kind = "p2p", key = entry.key, purpose = "download"))
                    mediaHandle = opened.handle
                    val expectedTotal = if (opened.size > 0L) opened.size else entry.size
                    val ext = opened.ext.takeIf { it.isNotBlank() }?.let { if (it.startsWith(".")) it else ".$it" } ?: ".mkv"
                    val mime = opened.mime.ifBlank { "application/octet-stream" }
                    val cleanBase = (if (nameOverride.isNullOrBlank() && opened.suggestedFilename.isNotBlank()) opened.suggestedFilename else rawTitle)
                        .replace(Regex("[/\\\\:*?\"<>|\\x00-\\x1f]+"), " ")
                        .replace(Regex("\\s+"), " ")
                        .trim()
                        .take(160)
                        .ifEmpty { "PearTube File" }
                    val fileName = if (cleanBase.contains('.')) cleanBase else "$cleanBase$ext"

                    val values = ContentValues().apply {
                        put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
                        put(MediaStore.MediaColumns.MIME_TYPE, mime)
                        put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                        put(MediaStore.MediaColumns.IS_PENDING, 1)
                    }
                    val resolver = app.contentResolver
                    val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                        ?: error("Cannot create file in Downloads")
                    itemUri = uri
                    var written = 0L
                    var lastTick = 0L
                    val readLen = if (expectedTotal > 0L) expectedTotal else 0L
                    val stream = ipcBridge.mediaRead(opened.handle, 0L, readLen)
                    try {
                        resolver.openOutputStream(uri)?.use { out ->
                            while (true) {
                                ensureActive()
                                val chunk = stream.next() ?: break
                                if (chunk.isEmpty()) continue
                                out.write(chunk)
                                written += chunk.size
                                val now = System.currentTimeMillis()
                                if (now - lastTick >= 200L) {
                                    lastTick = now
                                    downloads.value = downloads.value + (entry.key to DownloadProgress(written, expectedTotal))
                                }
                            }
                            out.flush()
                        } ?: error("Cannot open Downloads output stream")
                    } catch (e: Exception) {
                        stream.cancel()
                        throw e
                    }
                    if (expectedTotal > 0L && written != expectedTotal) {
                        error("Incomplete download ($written of $expectedTotal bytes)")
                    }
                    resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
                    itemUri = null
                    notice.value = "Saved $fileName to Downloads"
                    return@launch
                }
                conn = (URL(url).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 15_000
                    readTimeout = 45_000
                    requestMethod = "GET"
                }
                val status = conn.responseCode
                if (status != 200 && status != 206) error("Stream answered HTTP $status")
                val ext = Regex("filename=\"[^\"]*(\\.[A-Za-z0-9]{1,5})\"").find(conn.getHeaderField("Content-Disposition") ?: "")?.groupValues?.get(1) ?: ".mkv"
                val mime = conn.contentType ?: "application/octet-stream"
                val cleanBase = rawTitle.replace(Regex("[/\\\\:*?\"<>|\\x00-\\x1f]+"), " ").replace(Regex("\\s+"), " ").trim().take(160).ifEmpty { "PearTube File" }
                val fileName = if (cleanBase.endsWith(ext, ignoreCase = true)) cleanBase else "$cleanBase$ext"

                val values = ContentValues().apply {
                    put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
                    put(MediaStore.MediaColumns.MIME_TYPE, mime)
                    put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                    put(MediaStore.MediaColumns.IS_PENDING, 1)
                }
                val resolver = app.contentResolver
                val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                    ?: error("Cannot create file in Downloads")
                itemUri = uri
                var written = 0L
                var lastTick = 0L
                val buf = ByteArray(256 * 1024)
                val input = conn.inputStream
                resolver.openOutputStream(uri)?.use { out ->
                    while (true) {
                        ensureActive()
                        val n = input.read(buf)
                        if (n < 0) break
                        out.write(buf, 0, n)
                        written += n
                        val now = System.currentTimeMillis()
                        if (now - lastTick >= 200L) {
                            lastTick = now
                            downloads.value = downloads.value + (entry.key to DownloadProgress(written, entry.size))
                        }
                    }
                    out.flush()
                } ?: error("Cannot open Downloads output stream")

                if (entry.size > 0L && written != entry.size) {
                    error("Incomplete download ($written of ${entry.size} bytes)")
                }
                resolver.update(uri, ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }, null, null)
                itemUri = null
                notice.value = "Saved $fileName to Downloads"
            } catch (ce: CancellationException) {
                itemUri?.let { runCatching { app.contentResolver.delete(it, null, null) } }
                throw ce
            } catch (e: Exception) {
                itemUri?.let { runCatching { app.contentResolver.delete(it, null, null) } }
                error.value = "Download failed: ${e.message ?: e}"
            } finally {
                mediaHandle?.let { h ->
                    kotlinx.coroutines.withContext(kotlinx.coroutines.NonCancellable) {
                        runCatching { bridge?.mediaClose(h) }
                    }
                }
                runCatching { conn?.disconnect() }
                downloadJobs.remove(entry.key)
                downloads.value = downloads.value - entry.key
                applyBackgroundPolicy()
            }
        }
        downloadJobs[entry.key] = job
    }

    fun cancelDownload(key: String) {
        downloadJobs.remove(key)?.cancel()
        downloads.value = downloads.value - key
    }

    fun importSoundFont(uri: Uri) = soundFontJob { SoundFont.import(app.contentResolver, uri, dataDir) }

    fun clearSoundFont() = soundFontJob { SoundFont.clear(dataDir) }

    private fun soundFontJob(work: () -> Unit) {
        soundFontBusy.value = true
        soundFontError.value = null
        scope.launch {
            try {
                withContext(Dispatchers.IO) { work() }
            } catch (e: Exception) {
                soundFontError.value = e.message
            }
            soundFontSelected.value = SoundFont.file(dataDir).isFile
            soundFontBusy.value = false
        }
    }

    fun enableBiometricVault(activity: FragmentActivity) {
        if (vaultBusy.value) return
        if (!vaultKeychain.canAuthenticate()) {
            vaultError.value = "Set up biometrics or a screen lock in Android Settings first."
            return
        }
        vaultBusy.value = true
        vaultError.value = null
        val deviceLabel = listOfNotNull(
            Build.MODEL?.takeIf { it.isNotBlank() },
            "Biometrics / PIN",
        ).joinToString(" · ")
        scope.launch {
            var newKeyId = ""
            try {
                when (
                    val outcome = enrollBiometricVaultFlow(
                        deviceLabel = deviceLabel,
                        canAuthenticate = vaultKeychain::canAuthenticate,
                        refusal = ::vaultSetupRefusal,
                        enrollAndWrap = { vmkBytes ->
                            suspendCancellableCoroutine { cont ->
                                vaultKeychain.enrollAndWrap(
                                    activity = activity,
                                    vmkBytes = vmkBytes,
                                    onSuccess = { id ->
                                        newKeyId = id
                                        if (cont.isActive) cont.resume(Result.success(Unit)) else vaultKeychain.discard(id)
                                    },
                                    onError = { msg ->
                                        if (cont.isActive) cont.resume(Result.failure(IllegalStateException(msg)))
                                    },
                                )
                            }
                        },
                        vaultSetup = { params -> worker.vaultSetup(params) },
                        onSaved = { vaultKeychain.activate(newKeyId) },
                        clearStoredKey = {
                            // The engine can have saved the vault although its reply was lost. Only proof that there
                            // is no vault makes the new key useless.
                            val after = currentVaultStatus()
                            if (after != null && !after.configured && !vaultEncExistsOnDisk()) vaultKeychain.discard(newKeyId)
                        },
                    )
                ) {
                    is VaultEnrollmentResult.Success -> {
                        manualVaultLocked = false
                        autoUnlockRequested.value = false
                        updateVaultStatus(outcome.setupResult.status)
                        migrateAndScrubPlaintextPersonalFiles()
                        vaultBusy.value = false
                        vaultError.value = null
                        notice.value = "Vault protected with biometrics / PIN"
                        refresh()
                    }
                    is VaultEnrollmentResult.Failure -> {
                        vaultBusy.value = false
                        vaultError.value = outcome.message
                    }
                }
            } finally {
                vaultBusy.value = false
            }
        }
    }

    private suspend fun currentVaultStatus(): VaultStatus? = try {
        withTimeoutOrNull(10_000L) { worker.vaultStatus() }
    } catch (e: CancellationException) {
        throw e
    } catch (_: Exception) {
        null
    }

    /** Why this phone must not get a new vault now, or null. A phone with any sign of a vault keeps that vault. */
    private suspend fun vaultSetupRefusal(): String? {
        val live = currentVaultStatus()
            ?: return "PearTube could not check the vault on this phone. Nothing was changed. Try again."
        return when {
            live.configured && live.locked -> "This phone already has a vault. Unlock it first. Nothing was changed."
            !live.configured && (vaultKeychain.mayHoldVaultKey() || vaultEncExistsOnDisk()) ->
                "This phone already has a vault key, so PearTube did not make a new one. Nothing was changed."
            else -> null
        }
    }

    fun unlockVaultWithBiometrics(activity: FragmentActivity) = unlockVaultWithKeys(activity, vaultKeychain.storedKeyIds())

    /** Tries the first of [keyIds]; if the engine does not accept that key, it asks again for the next one. */
    private fun unlockVaultWithKeys(activity: FragmentActivity, keyIds: List<String>) {
        if (vaultBusy.value) return
        if (activity.isFinishing || activity.isDestroyed) return
        val keyId = keyIds.firstOrNull()
        if (keyId == null) {
            vaultError.value = "No biometric vault key is stored on this device."
            return
        }
        foregroundVaultLockJob?.cancel()
        foregroundVaultLockJob = null
        vaultGraceJob?.cancel()
        vaultGraceJob = null
        vaultEpoch.incrementAndGet()
        vaultBusy.value = true
        vaultError.value = null
        autoUnlockRequested.value = false
        vaultKeychain.authenticateAndUnwrap(
            activity = activity,
            id = keyId,
            onSuccess = { vmkBytes ->
                val vmkHex = try {
                    VaultKeychain.bytesToHex(vmkBytes)
                } finally {
                    VaultKeychain.zeroize(vmkBytes)
                }
                scope.launch {
                    var tryNextKey = false
                    var keyOpenedVault = true
                    try {
                        applyBackgroundPolicy(forceResume = true)
                        val unlockParams = JSONObject().put("vmkHex", vmkHex)
                        val unlocked = try {
                            withTimeoutOrNull(15_000L) {
                                worker.vaultUnlock(unlockParams)
                            } ?: run {
                                android.util.Log.w("PearTube", "vaultUnlock timed out; forcing worker resume and retrying once")
                                worker.resume()
                                withTimeoutOrNull(10_000L) {
                                    worker.vaultUnlock(unlockParams)
                                } ?: throw IllegalStateException("Vault unlock timed out. Tap Unlock to try again.")
                            }
                        } catch (firstErr: Exception) {
                            if (firstErr is CancellationException) throw firstErr
                            if (firstErr.message?.contains("Not started", ignoreCase = true) == true) {
                                android.util.Log.w("PearTube", "vaultUnlock hit Not started; starting engine with vaultKey")
                                withTimeoutOrNull(20_000L) {
                                    worker.start(settings.value, vaultKey = vmkHex)
                                } ?: throw IllegalStateException("Engine startup timed out. Tap Unlock to try again.")
                                val st = withTimeoutOrNull(10_000L) { worker.vaultStatus() }
                                    ?: throw IllegalStateException("Vault status timed out. Tap Unlock to try again.")
                                if (st.locked) {
                                    withTimeoutOrNull(10_000L) {
                                        worker.vaultUnlock(unlockParams)
                                    } ?: throw IllegalStateException("Vault unlock timed out. Tap Unlock to try again.")
                                } else {
                                    // Open already: that does not show which key opened it.
                                    keyOpenedVault = false
                                    VaultUnlockResult(status = st, pending = emptyList())
                                }
                            } else {
                                throw firstErr
                            }
                        }
                        if (keyOpenedVault && unlocked.status.configured && !unlocked.status.locked) {
                            runCatching { vaultKeychain.keepOnly(keyId) }
                                .onFailure { android.util.Log.w("PearTube", "removing unused vault keys failed", it) }
                        }
                        pendingVaultLock = false
                        manualVaultLocked = false
                        promptedForCurrentLock = false
                        // First, so that the move of the plain files then sees the right answer.
                        if (!linkLock.isLocked) runCatching { undoFailedLink(linkAnswer.openLink) }
                        updateVaultStatus(unlocked.status)
                        vaultError.value = null
                        // Unblock the UI immediately; refresh catalog and account sync in the background.
                        vaultBusy.value = false
                        scope.launch {
                            refresh()
                            syncFromAccount(unlockVaultKey = vmkHex)
                        }
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        android.util.Log.e("PearTube", "unlockVaultWithBiometrics failed: ${e.message}", e)
                        vaultError.value = e.message ?: "Could not unlock vault."
                        tryNextKey = e is WorkerException && keyIds.size > 1
                    } finally {
                        vaultBusy.value = false
                    }
                    if (tryNextKey) unlockVaultWithKeys(activity, keyIds.drop(1))
                }
            },
            onFailure = { failure ->
                val next = VaultLockUi(
                    busy = vaultBusy.value,
                    error = vaultError.value,
                    manualLock = manualVaultLocked,
                    promptedForCurrentLock = promptedForCurrentLock,
                    autoUnlockRequested = autoUnlockRequested.value,
                ).afterPromptFailure(failure)
                manualVaultLocked = next.manualLock
                promptedForCurrentLock = next.promptedForCurrentLock
                vaultBusy.value = next.busy
                vaultError.value = next.error
                autoUnlockRequested.value = next.autoUnlockRequested
            },
        )
    }

    fun lockVaultNow() {
        if (vaultBusy.value) return
        backgroundLockJob?.cancel()
        backgroundLockJob = null
        vaultBusy.value = true
        vaultError.value = null
        manualVaultLocked = true
        promptedForCurrentLock = true
        autoUnlockRequested.value = false
        vaultGraceJob?.cancel()
        vaultGraceJob = null
        pendingVaultLock = false
        scope.launch {
            try {
                // A late lock still lands through the engine's vault event; this bound only frees the UI.
                val locked = withTimeoutOrNull(15_000L) {
                    // Flush sealed personal state and watched marks before the vault locks.
                    flushVaultPersonalState()
                    flushVaultFurthest()
                    music.onVaultLock()
                    worker.vaultLock()
                } ?: throw IllegalStateException("Locking the vault timed out. Try again.")
                updateVaultStatus(locked)
                notice.value = "Vault locked"
                refresh()
            } catch (e: Exception) {
                vaultError.value = e.message ?: "Could not lock vault."
            } finally {
                vaultBusy.value = false
            }
        }
    }

    private fun vaultEncExistsOnDisk(): Boolean =
        File(app.noBackupFilesDir, "node/vault.enc").isFile

    private fun updateVaultStatus(
        next: VaultStatus,
        fromRefresh: Boolean = false,
        expectedEpoch: Long = -1L,
    ) {
        if (fromRefresh && expectedEpoch >= 0L && expectedEpoch != vaultEpoch.get()) {
            return
        }
        if (!fromRefresh) {
            vaultEpoch.incrementAndGet()
        }
        val prev = vaultStatus.value
        vaultStatus.value = next
        if (next.configured) {
            markOnboardingCompleted()
            // A new vault seals the saved queue at once.
            if (!prev.configured) music.persistNow(notifyRemote = false)
        }
        if (!next.configured || next.locked) vaultMoveTried = false
        if (next.configured && next.locked) {
            lockMusic()
            clearSensitiveInMemoryState()
            if (inForeground && vaultKeychain.hasStoredKey() && !manualVaultLocked && !promptedForCurrentLock && !vaultBusy.value) {
                promptedForCurrentLock = true
                autoUnlockRequested.value = true
            }
            return
        }
        promptedForCurrentLock = false
        if (next.configured && !next.locked) {
            // After a lock, load again even if the queued lock has not run yet: both run on furthestIo in order.
            if (prev.locked || !furthestStore.loaded) scope.launch { loadVaultFurthest() }
            if (prev.locked || !historyWhole || !recentWatchesWhole) {
                scope.launch { loadVaultPersonalState() }
            }
            if (prev.locked) {
                reclaimLegacyStorageOnce()
            }
            if (!vaultMoveTried && hasLegacyPlaintextPersonalFiles()) {
                vaultMoveTried = true
                scope.launch { migrateAndScrubPlaintextPersonalFiles() }
            }
            if (!status.value?.apiUrl.isNullOrBlank()) {
                loadDiscoverCreators(autoLoadFeed = currentRoom.value == Room.Creators && discoverActiveTopic.value == null)
            }
            if (prev.locked) {
                accountSyncTriggers.trySend(Unit)
            }
        }
    }

    /** Stops a private song before the engine cuts its bytes, and takes its title out of the media controls. */
    private fun lockMusic() {
        music.onVaultLock()
        syncMediaService()
    }

    private fun clearSensitiveInMemoryState() {
        // Clear personal browsing/history state from RAM while locked; keep active
        // MusicPlayerController, TransferService, and Cast sessions running cleanly.
        val history = SealedSnapshot(watchHistory.value, historyWhole)
        val recent = SealedSnapshot(_recentWatches.value, recentWatchesWhole)
        historyWhole = false
        recentWatchesWhole = false
        watchHistory.value = emptyMap()
        // Every lock path, including the auto lock: write what is still pending, then forget the map.
        scope.launch(furthestIo) { furthestStore.lock() }
        if (vaultStatus.value.configured) scope.launch(personalStateIo) { sealPersonalState(history, recent) }
        visitedShelves.value = emptyList()
        discoverCreators.value = emptyList()
        discoverCreatorsLoaded.value = false
        _recentWatches.value = emptyList()
        _becauseYouWatchedShelves.value = emptyList()
        becauseYouWatchedJob?.cancel()
    }

    private fun hasLegacyPlaintextPersonalFiles(): Boolean {
        if (File(dataDir, "watch-history.json").exists()) return true
        if (File(dataDir, "visited-shelves.json").exists()) return true
        if (File(dataDir, "recent-watches.json").exists()) return true
        val onDisk = Settings.load(dataDir)
        return onDisk != onDisk.forDisk(vaultConfigured = true)
    }

    private suspend fun migrateAndScrubPlaintextPersonalFiles() {
        if (!vaultStatus.value.configured || vaultStatus.value.locked) return
        if (!vaultMove.tryLock()) return
        try {
            val diskSettings = withContext(Dispatchers.IO) { Settings.load(dataDir) }
            val diskWatch = withContext(Dispatchers.IO) { readPlainHistory(historyFile) }
            val diskRecentWatches = withContext(Dispatchers.IO) { readPlainRecentWatches(recentWatchesFile) }
            val diskShelves = withContext(Dispatchers.IO) { readPlainShelves(visitedShelvesFile) }
            val effectiveCreators = discoverCreators.value.ifEmpty {
                if (!status.value?.apiUrl.isNullOrBlank()) {
                    loopbackApi.listDiscoverCreators().getOrNull().orEmpty().also { loaded ->
                        if (loaded.isNotEmpty() && discoverCreators.value.isEmpty()) {
                            discoverCreators.value = loaded
                        }
                    }
                } else {
                    emptyList()
                }
            }

            val mergedSources = LinkedHashMap<String, SourceSpec>()
            (diskSettings.sources + settings.value.sources).forEach { spec ->
                val k = spec.key.lowercase(Locale.ROOT)
                if (k.isNotBlank()) mergedSources[k] = spec.copy(key = k)
            }
            val mergedWatch = SealedPersonalBlob.mergeWatchHistory(diskWatch.value, watchHistory.value)
            val mergedRecentWatches = SealedPersonalBlob.mergeRecentWatches(diskRecentWatches.value, _recentWatches.value)
            if (mergedWatch != watchHistory.value) {
                watchHistory.value = mergedWatch
            }
            if (mergedRecentWatches != _recentWatches.value) {
                _recentWatches.value = mergedRecentWatches
            }
            val mergedShelves = LinkedHashMap<String, VisitedShelf>()
            (diskShelves.value + visitedShelves.value).forEach { shelf ->
                val k = shelf.peer.lowercase(Locale.ROOT)
                if (k.isBlank()) return@forEach
                val existing = mergedShelves[k]
                if (existing == null || shelf.visitedAt >= existing.visitedAt) {
                    mergedShelves[k] = shelf
                }
            }
            val effectiveRelays = settings.value.relayThrough.ifEmpty { diskSettings.relayThrough }
            val effectiveBootstrap = settings.value.bootstrap.ifEmpty { diskSettings.bootstrap }
            val effectivePrivate = settings.value.privateRouting || diskSettings.privateRouting

            // Never after a "no", and only into the account of this phone's own channel.
            val vaultChannel = vaultStatus.value.channelKey
            val mayMove = !linkAnswer.declined && vaultChannel.isNotBlank() && vaultChannel == settings.value.tracker
            val moved = if (!mayMove) emptySet() else migrateLocalStateToAccount(
                sources = mergedSources.values.toList(),
                watch = mergedWatch,
                creators = effectiveCreators,
                shelves = mergedShelves.values.toList(),
                soulseek = soulseekSettings.value,
                networkPrefs = if (effectivePrivate || effectiveRelays.isNotEmpty() || effectiveBootstrap.isNotEmpty()) {
                    AccountNetworkPrefs(
                        privateRouting = effectivePrivate,
                        relayThrough = effectiveRelays,
                        bootstrap = effectiveBootstrap,
                    )
                } else {
                    null
                },
            )

            val scrubbedInMemory = settings.value.withoutMnemonic()
            if (scrubbedInMemory != settings.value) {
                settings.value = scrubbedInMemory
            }
            // Seal furthest positions, watch history, and recent watches before removing plaintext files.
            val furthestSealed = withContext(furthestIo) {
                if (!furthestStore.loaded) furthestStore.load(readSealedFurthest())
                for ((k, ms) in historyFurthest(mergedWatch)) furthestStore.raise(k, ms)
                furthestStore.flush()
            }
            val (historySealed, recentSealed) = withContext(personalStateIo) {
                val histOk = mergedWatch.isEmpty() || sealedHistory.save(mergedWatch, whole = false)
                val recOk = mergedRecentWatches.isEmpty() || sealedRecentWatches.save(mergedRecentWatches, whole = false)
                histOk to recOk
            }
            withContext(Dispatchers.IO) {
                if (furthestSealed && historySealed) diskWatch.retire(historyFile)
                if (mergedShelves.values.all { shelfAccountKey(it.peer) in moved }) diskShelves.retire(visitedShelvesFile)
                if (recentSealed) diskRecentWatches.retire(recentWatchesFile)
                val unmoved = scrubbedInMemory.copy(
                    sources = mergedSources.values.toList(),
                    relayThrough = effectiveRelays,
                    bootstrap = effectiveBootstrap,
                )
                runCatching { saveSettingsToDisk(unmoved, vaultConfigured = true, moved = moved) }
            }
        } finally {
            vaultMove.unlock()
        }
    }

    fun handleSharedText(text: String) {
        val raw = text.trim()
        if (isPairInviteInput(raw)) {
            openUriOrKey(raw)
            return
        }
        val extracted = extractSharedUrl(raw)
        if (extracted == null) {
            error.value = "Could not find a link or channel key in the shared text."
            return
        }
        if (isPairInviteInput(extracted)) {
            openUriOrKey(extracted)
            return
        }
        val addTarget = parsePeartubeAddUrl(extracted)
        val targetUrl = when {
            addTarget != null -> addTarget
            extracted.startsWith("http://", ignoreCase = true) || extracted.startsWith("https://", ignoreCase = true) -> extracted
            else -> null
        }
        if (targetUrl != null) {
            if (addTarget == null) {
                val direct = classifyDirectPlayableLink(targetUrl)
                if (direct != null) {
                    handleDirectPlayableLink(direct)
                    return
                }
            }
            if (shareImportMode.value == ShareImportMode.Auto) {
                autoAcquireSharedUrl(targetUrl)
            } else {
                openAddSheet(prefillUrl = targetUrl, autoIdentify = true)
            }
        } else {
            openUriOrKey(extracted)
        }
    }

    private fun handleDirectPlayableLink(link: DirectPlayableLink) {
        when (link) {
            is DirectPlayableLink.DiscoverChannel -> {
                openCreatorChannel(url = link.url, source = link.source)
            }
            is DirectPlayableLink.YouTubeMusic -> {
                playSharedYouTubeMusicLink(link)
            }
            is DirectPlayableLink.DiscoverVideo -> {
                playSharedDiscoverVideo(link)
            }
        }
    }

    private fun playSharedYouTubeMusicLink(link: DirectPlayableLink.YouTubeMusic) {
        notice.value = "Opening YouTube Music…"
        externalPlayJob?.cancel()
        externalPlayJob = scope.launch {
            if (status.value?.apiUrl.isNullOrBlank()) {
                withTimeoutOrNull(12_000L) {
                    status.first { !it?.apiUrl.isNullOrBlank() }
                }
            }
            val watch = loopbackApi.discoverWatch(
                url = "https://www.youtube.com/watch?v=${link.videoId}",
                source = "youtube",
                audioOnly = true,
            ).getOrNull()
            val title = watch?.title?.takeIf { it.isNotBlank() } ?: "YouTube Music"
            val artist = watch?.creator?.displayName?.takeIf { it.isNotBlank() }.orEmpty()
            streamFullSong(
                id = "ytm:${link.videoId}",
                title = title,
                artist = artist,
                videoId = link.videoId,
                sourceLabel = "YouTube Music",
            )
            showMusicPlayer.value = true
        }
    }

    private fun playSharedDiscoverVideo(link: DirectPlayableLink.DiscoverVideo) {
        val label = link.source.replaceFirstChar { it.uppercaseChar() }.ifBlank { "Video" }
        notice.value = "Opening $label…"
        externalPlayJob?.cancel()
        externalPlayBusy.value = true
        externalPlayJob = scope.launch {
            try {
                if (status.value?.apiUrl.isNullOrBlank()) {
                    withTimeoutOrNull(12_000L) {
                        status.first { !it?.apiUrl.isNullOrBlank() }
                    }
                }
                loopbackApi.discoverWatch(
                    url = link.url,
                    source = link.source,
                ).fold(
                    onSuccess = { watch ->
                        _externalVideoWatch.value = watch
                        _externalVideoQuality.value = watch.selectedQuality.ifBlank {
                            watch.qualities.firstOrNull()?.id
                        }
                        syncExternalFollowState(discoverCreators.value)
                        playExternalVideoStream(
                            watch = watch,
                            startMs = link.startPositionMs,
                        )
                    },
                    onFailure = {
                        openExternalVideo(url = link.url, source = link.source)
                    },
                )
            } finally {
                externalPlayBusy.value = false
            }
        }
    }

    fun autoAcquireSharedUrl(url: String) {
        val cleanUrl = url.trim()
        if (!cleanUrl.startsWith("http://", ignoreCase = true) && !cleanUrl.startsWith("https://", ignoreCase = true)) {
            openAddSheet(prefillUrl = cleanUrl, autoIdentify = false)
            return
        }
        notice.value = "Inspecting link…"
        scope.launch {
            if (status.value?.apiUrl.isNullOrBlank()) {
                withTimeoutOrNull(12_000L) {
                    status.first { !it?.apiUrl.isNullOrBlank() }
                }
            }
            val identified = loopbackApi.identify(cleanUrl)
            identified.fold(
                onSuccess = { info ->
                    val plan = classifyLinkAcquisition(cleanUrl, info, podcastImportFormat.value)
                    val music = if (plan.audioOnly) {
                        MusicMeta(
                            title = plan.title.takeIf { it.isNotBlank() },
                            artist = plan.artist.takeIf { it.isNotBlank() },
                        )
                    } else {
                        null
                    }
                    val announceTitle = if (plan.audioOnly) plan.album.ifBlank { plan.title } else plan.title
                    loopbackApi.acquire(
                        id = normalizeAcquireId(info.effectiveId, announceTitle, plan.artist, cleanUrl, plan.audioOnly),
                        title = announceTitle,
                        url = cleanUrl,
                        page = info.isPage,
                        audio = plan.audioOnly,
                        music = music,
                    ).fold(
                        onSuccess = { job ->
                            recordSubmittedJob(job)
                            notice.value = null
                            showAutoAcquireBanner(
                                AutoAcquireBanner(
                                    jobId = job.jobId,
                                    url = cleanUrl,
                                    info = info,
                                    plan = plan,
                                ),
                            )
                        },
                        onFailure = { err ->
                            notice.value = null
                            addSheet.value = AddSheetState(
                                rawInput = cleanUrl,
                                identified = info,
                                detectedKind = plan.kind,
                                titleInput = plan.title,
                                artistInput = plan.artist,
                                audioOnly = plan.audioOnly,
                                submitError = err.message ?: "Could not start download.",
                            )
                            showAddSheet.value = true
                            refreshAcquireJobs()
                        },
                    )
                },
                onFailure = { err ->
                    notice.value = null
                    addSheet.value = AddSheetState(
                        rawInput = cleanUrl,
                        identifyError = err.message ?: "Could not identify that link.",
                    )
                    showAddSheet.value = true
                    refreshAcquireJobs()
                },
            )
        }
    }

    fun flipAutoAcquireFormat() {
        val banner = autoAcquireBanner.value ?: return
        val flippedAudio = !banner.plan.audioOnly
        val flippedKind = when {
            flippedAudio && banner.plan.kind == DetectedMediaKind.Video -> DetectedMediaKind.Music
            !flippedAudio && banner.plan.kind == DetectedMediaKind.Music -> DetectedMediaKind.Video
            else -> banner.plan.kind
        }
        val flippedPlan = banner.plan.copy(
            kind = flippedKind,
            audioOnly = flippedAudio,
            reason = if (flippedAudio) "Switched to audio" else "Switched to video",
        )
        autoAcquireBannerJob?.cancel()
        scope.launch {
            loopbackApi.cancelJob(banner.jobId)
            acquireJobs.value = acquireJobs.value.filterNot { it.jobId == banner.jobId }
            previousActiveJobIds = previousActiveJobIds - banner.jobId
            val music = if (flippedPlan.audioOnly) {
                MusicMeta(
                    title = flippedPlan.title.takeIf { it.isNotBlank() },
                    artist = flippedPlan.artist.takeIf { it.isNotBlank() },
                )
            } else {
                null
            }
            loopbackApi.acquire(
                id = normalizeAcquireId(banner.info.effectiveId, flippedPlan.title, flippedPlan.artist, banner.url, flippedPlan.audioOnly),
                title = flippedPlan.title,
                url = banner.url,
                page = banner.info.isPage,
                audio = flippedPlan.audioOnly,
                music = music,
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    showAutoAcquireBanner(banner.copy(jobId = job.jobId, plan = flippedPlan))
                },
                onFailure = { err ->
                    dismissAutoAcquireBanner()
                    addSheet.value = AddSheetState(
                        rawInput = banner.url,
                        identified = banner.info,
                        detectedKind = flippedPlan.kind,
                        titleInput = flippedPlan.title,
                        artistInput = flippedPlan.artist,
                        audioOnly = flippedPlan.audioOnly,
                        submitError = err.message ?: "Could not switch format.",
                    )
                    showAddSheet.value = true
                    refreshAcquireJobs()
                },
            )
        }
    }

    fun editAutoAcquire() {
        val banner = autoAcquireBanner.value ?: return
        dismissAutoAcquireBanner()
        scope.launch {
            loopbackApi.cancelJob(banner.jobId)
            acquireJobs.value = acquireJobs.value.filterNot { it.jobId == banner.jobId }
            previousActiveJobIds = previousActiveJobIds - banner.jobId
            applyBackgroundPolicy()
            refreshAcquireJobs()
        }
        addSheet.value = AddSheetState(
            rawInput = banner.url,
            identified = banner.info,
            detectedKind = banner.plan.kind,
            titleInput = banner.plan.title,
            artistInput = banner.plan.artist,
            audioOnly = banner.plan.audioOnly,
        )
        showAddSheet.value = true
    }

    fun openAddSheet(prefillUrl: String? = null, autoIdentify: Boolean = false) {
        if (prefillUrl != null) {
            addSheet.value = AddSheetState(rawInput = prefillUrl)
        }
        showAddSheet.value = true
        refreshAcquireJobs()
        if (autoIdentify && !prefillUrl.isNullOrBlank()) {
            identifyUrl(prefillUrl)
        }
    }

    fun closeAddSheet(clearInput: Boolean = false) {
        showAddSheet.value = false
        if (clearInput) {
            identifyJob?.cancel()
            addSheet.value = AddSheetState()
        }
    }

    fun updateAddInput(raw: String) {
        val prev = addSheet.value
        val changed = prev.rawInput.trim() != raw.trim()
        addSheet.value = if (changed) {
            prev.copy(
                rawInput = raw,
                identified = null,
                detectedKind = null,
                identifyError = null,
                submitError = null,
            )
        } else {
            prev.copy(rawInput = raw)
        }
    }

    fun updateAddTitle(title: String) {
        addSheet.value = addSheet.value.copy(titleInput = title, submitError = null)
    }

    fun updateAddArtist(artist: String) {
        addSheet.value = addSheet.value.copy(artistInput = artist, submitError = null)
    }

    fun updateAddAudioOnly(audioOnly: Boolean) {
        addSheet.value = addSheet.value.copy(audioOnly = audioOnly, submitError = null)
    }

    fun identifyUrl(rawUrl: String = addSheet.value.rawInput) {
        val url = rawUrl.trim()
        if (!url.startsWith("http://", ignoreCase = true) && !url.startsWith("https://", ignoreCase = true)) {
            addSheet.value = addSheet.value.copy(identifyError = "Paste an http(s) link to identify.")
            return
        }
        identifyJob?.cancel()
        addSheet.value = addSheet.value.copy(
            rawInput = url,
            identifying = true,
            identified = null,
            detectedKind = null,
            identifyError = null,
            submitError = null,
        )
        identifyJob = scope.launch {
            if (status.value?.apiUrl.isNullOrBlank()) {
                withTimeoutOrNull(12_000L) {
                    status.first { !it?.apiUrl.isNullOrBlank() }
                }
            }
            val result = loopbackApi.identify(url)
            if (addSheet.value.rawInput.trim() != url) return@launch
            result.fold(
                onSuccess = { info ->
                    val plan = classifyLinkAcquisition(url, info, podcastImportFormat.value)
                    addSheet.value = addSheet.value.copy(
                        identifying = false,
                        identified = info,
                        detectedKind = plan.kind,
                        identifyError = null,
                        titleInput = plan.title,
                        artistInput = plan.artist,
                        audioOnly = plan.audioOnly,
                    )
                },
                onFailure = { err ->
                    addSheet.value = addSheet.value.copy(
                        identifying = false,
                        identified = null,
                        detectedKind = null,
                        identifyError = err.message ?: "Could not identify that link.",
                    )
                },
            )
        }
    }

    fun submitAcquireFromSheet() {
        val state = addSheet.value
        val url = state.rawInput.trim()
        if (!url.startsWith("http://", ignoreCase = true) && !url.startsWith("https://", ignoreCase = true)) {
            openUriOrKey(url)
            closeAddSheet(clearInput = true)
            return
        }
        if (state.submitting) return
        val identified = state.identified
        val title = state.titleInput.trim()
            .ifBlank { identified?.effectiveTitle.orEmpty() }
            .ifBlank { url }
        val artist = state.artistInput.trim().ifBlank { identified?.effectiveArtist.orEmpty() }
        val id = normalizeAcquireId(
            rawId = identified?.effectiveId?.takeIf { it.isNotBlank() } ?: "",
            title = title,
            artist = artist,
            url = url,
            audio = state.audioOnly,
        )
        val page = identified?.isPage ?: true
        val audio = state.audioOnly
        val music = if (audio) {
            MusicMeta(
                title = title.takeIf { it.isNotBlank() },
                artist = artist.takeIf { it.isNotBlank() },
            )
        } else {
            null
        }
        addSheet.value = state.copy(submitting = true, submitError = null)
        scope.launch {
            loopbackApi.acquire(
                id = id,
                title = title,
                url = url,
                page = page,
                audio = audio,
                music = music,
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    addSheet.value = AddSheetState()
                    notice.value = "Saving ${job.title.ifBlank { title }}…"
                },
                onFailure = { err ->
                    addSheet.value = addSheet.value.copy(
                        submitting = false,
                        submitError = err.message ?: "Could not start download.",
                    )
                },
            )
        }
    }

    private fun scheduleCatalogRefreshBurst() {
        refreshes.trySend(Unit)
        catalogRefreshBurstJob?.cancel()
        catalogRefreshBurstJob = scope.launch {
            delay(1_500L)
            refreshes.trySend(Unit)
            delay(2_500L)
            refreshes.trySend(Unit)
        }
    }

    private fun recordSubmittedJob(job: AcquireJob) {
        val current = acquireJobs.value.filterNot { it.jobId == job.jobId }
        acquireJobs.value = listOf(job) + current
        if (job.isActive) {
            previousActiveJobIds = previousActiveJobIds + job.jobId
        } else if (job.isDone) {
            scheduleCatalogRefreshBurst()
        }
        applyBackgroundPolicy()
        refreshAcquireJobs()
    }

    fun refreshAcquireJobs() {
        if (status.value?.apiUrl.isNullOrBlank()) return
        scope.launch {
            val snapshot = jobLists.start()
            loopbackApi.listJobs().onSuccess { jobs ->
                if (!jobLists.accept(snapshot)) return@onSuccess
                val doneIds = jobs.filter { it.isDone }.map { it.jobId }.toSet()
                val newlySeenDone = if (seenDoneJobIdsSeeded) {
                    jobs.filter { it.isDone && it.jobId !in seenDoneJobIds }
                } else {
                    emptyList()
                }
                seenDoneJobIds = seenDoneJobIds + doneIds
                seenDoneJobIdsSeeded = true
                val newlyCompleted = jobs.filter {
                    it.isDone && (it.jobId in previousActiveJobIds || newlySeenDone.any { done -> done.jobId == it.jobId })
                }
                val vanishedDone = previousActiveJobIds.filter { oldId -> jobs.none { it.jobId == oldId } }
                externalSaves.value = externalSaves.value.reconcile(jobs, snapshot)
                val jobsById = jobs.associateBy { it.jobId }
                val trackedSaves = streamingSaveJobs.value
                if (trackedSaves.isNotEmpty()) {
                    val remaining = LinkedHashMap<String, String>(trackedSaves.size)
                    val newlySavedKeys = HashSet<String>()
                    for ((trackKey, jobId) in trackedSaves) {
                        val job = jobsById[jobId]
                        when {
                            job == null && jobId in vanishedDone -> newlySavedKeys.add(trackKey)
                            job == null -> Unit
                            job.isDone -> newlySavedKeys.add(trackKey)
                            job.isFailed -> Unit
                            else -> remaining[trackKey] = jobId
                        }
                    }
                    if (newlySavedKeys.isNotEmpty()) {
                        streamingSavedKeys.value = streamingSavedKeys.value + newlySavedKeys
                    }
                    if (remaining.size != trackedSaves.size) {
                        streamingSaveJobs.value = remaining
                    }
                }
                if (newlyCompleted.isNotEmpty() || vanishedDone.isNotEmpty()) {
                    scheduleCatalogRefreshBurst()
                    newlyCompleted.firstOrNull()?.let { done ->
                        notice.value = "Saved ${done.title.ifBlank { "track" }} in library"
                    }
                }
                previousActiveJobIds = jobs.filter { it.isActive }.map { it.jobId }.toSet()
                acquireJobs.value = jobs
                applyBackgroundPolicy()
            }
        }
    }

    fun cancelOrDismissJob(jobId: String) {
        scope.launch {
            loopbackApi.cancelJob(jobId).fold(
                onSuccess = {
                    acquireJobs.value = acquireJobs.value.filterNot { it.jobId == jobId }
                    previousActiveJobIds = previousActiveJobIds - jobId
                    applyBackgroundPolicy()
                    refreshAcquireJobs()
                },
                onFailure = { err ->
                    error.value = err.message ?: "Could not update job."
                },
            )
        }
    }

    fun retryJob(jobId: String) {
        scope.launch {
            loopbackApi.retryJob(jobId).fold(
                onSuccess = { job ->
                    val refusal = job.retryRefusal()
                    if (refusal != null) {
                        error.value = refusal
                        return@fold
                    }
                    recordSubmittedJob(job)
                    notice.value = "Resuming ${job.title.ifBlank { "download" }}…"
                },
                onFailure = { err ->
                    error.value = err.message ?: "Could not retry download."
                },
            )
        }
    }

    fun refreshPlugins() {
        if (status.value?.apiUrl.isNullOrBlank()) return
        scope.launch {
            loopbackApi.listPlugins().onSuccess { list ->
                plugins.value = list
            }
        }
    }

    fun toggleSearchSource(source: SearchSource) {
        val current = selectedSources.value
        selectedSources.value = if (source in current) current - source else current + source
    }

    fun searchAll(rawQuery: String) {
        val q = rawQuery.trim()
        if (q.length < 2) return
        recordRecentSearch(q)
        searchGlobal(q)
        searchSources(q, selectedSources.value)
        searchExternalVideoSources(q)
        searchUnifiedExternal(q)
    }

    fun searchUnifiedExternal(rawQuery: String) {
        val q = rawQuery.trim()
        unifiedExternalSearchJob?.cancel()
        if (q.length < 2 || isSearchLink(q) || q.startsWith("@")) {
            unifiedExternalSearch.value = UnifiedExternalSearchState()
            return
        }
        val prev = unifiedExternalSearch.value
        unifiedExternalSearch.value = UnifiedExternalSearchState(
            query = q,
            busy = true,
            result = if (prev.query.equals(q, ignoreCase = true)) prev.result else null,
            error = null,
        )
        unifiedExternalSearchJob = scope.launch {
            val res = loopbackApi.searchExternalStreams(query = q)
            if (!unifiedExternalSearch.value.query.equals(q, ignoreCase = true)) return@launch
            unifiedExternalSearch.value = res.fold(
                onSuccess = { sr ->
                    unifiedExternalSearch.value.copy(busy = false, result = sr, error = null)
                },
                onFailure = { err ->
                    unifiedExternalSearch.value.copy(busy = false, error = err.message ?: "Unified search failed.")
                },
            )
        }
    }

    fun searchSources(rawQuery: String, sources: Set<SearchSource> = selectedSources.value) {
        val q = rawQuery.trim()
        if (q.length < 2) {
            clearSearchExternalVideos()
            return
        }
        recordRecentSearch(q)
        searchExternalVideoSources(q)
        if (sources.isEmpty()) {
            sourceSearch.value = SourceSearchState(
                query = q,
                requestedSources = emptySet(),
                error = "Select at least one source above.",
            )
            return
        }
        sourceSearchJob?.cancel()
        val prev = sourceSearch.value
        sourceSearch.value = SourceSearchState(
            query = q,
            requestedSources = sources,
            result = if (prev.query == q) prev.result else SourceSearchResult(),
            busy = true,
            error = null,
        )
        sourceSearchJob = scope.launch {
            val res = loopbackApi.searchSources(q, sources.map { it.id })
            if (sourceSearch.value.query != q) return@launch
            sourceSearch.value = res.fold(
                onSuccess = { parsed ->
                    sourceSearch.value.copy(result = parsed, busy = false, error = null)
                },
                onFailure = { err ->
                    sourceSearch.value.copy(busy = false, error = err.message ?: "Source search failed.")
                },
            )
        }
    }

    fun searchExternalVideoSources(rawQuery: String) {
        val q = rawQuery.trim()
        searchExternalVideosJob?.cancel()
        if (q.length < 2 || isSearchLink(q)) {
            searchExternalVideosQuery = ""
            _searchExternalVideos.value = emptyList()
            _searchExternalCreators.value = emptyList()
            _searchExternalVideosBusy.value = false
            return
        }
        val browseQuery = q.removePrefix("@").trim()
        if (browseQuery.length < 2) {
            searchExternalVideosQuery = ""
            _searchExternalVideos.value = emptyList()
            _searchExternalCreators.value = emptyList()
            _searchExternalVideosBusy.value = false
            return
        }
        if (searchExternalVideosQuery != browseQuery) {
            _searchExternalVideos.value = emptyList()
            _searchExternalCreators.value = emptyList()
        }
        searchExternalVideosQuery = browseQuery
        _searchExternalVideosBusy.value = true
        searchExternalVideosJob = scope.launch {
            try {
                val res = loopbackApi.browseDiscover(
                    query = browseQuery,
                    sources = listOf("youtube", "rumble", "odysee", "peertube"),
                    limit = 16,
                )
                if (searchExternalVideosQuery != browseQuery) return@launch
                res.onSuccess { parsed ->
                    val base = effectiveLoopbackApiUrl(status.value?.apiUrl).orEmpty()
                    _searchExternalVideos.value = parsed.items
                    _searchExternalCreators.value = parsed.creators.map { c ->
                        val cleanAvatar = c.avatar.trim()
                        val avatar = when {
                            cleanAvatar.startsWith("//") -> "https:$cleanAvatar"
                            cleanAvatar.startsWith("http://", ignoreCase = true) ||
                                cleanAvatar.startsWith("https://", ignoreCase = true) -> cleanAvatar
                            cleanAvatar.startsWith("/") && base.isNotEmpty() -> "$base$cleanAvatar"
                            else -> ""
                        }
                        CreatorSuggestion(
                            id = c.id.ifBlank { "${c.source}:${c.url.lowercase(Locale.ROOT)}" },
                            name = c.displayName,
                            handle = c.handle,
                            subscribers = c.subscriberText,
                            avatarUrl = avatar,
                            url = c.url,
                            source = c.source.ifBlank { "youtube" },
                            verified = c.verified,
                        )
                    }
                }
            } finally {
                if (searchExternalVideosQuery == browseQuery) {
                    _searchExternalVideosBusy.value = false
                }
            }
        }
    }

    fun clearSearchExternalVideos() {
        searchExternalVideosJob?.cancel()
        searchExternalVideosQuery = ""
        _searchExternalVideos.value = emptyList()
        _searchExternalCreators.value = emptyList()
        _searchExternalVideosBusy.value = false
    }

    fun saveSoulseekAlbum(candidate: SoulseekAlbumCandidate) {
        scope.launch {
            loopbackApi.mirrorSoulseek(
                peer = candidate.peer,
                folder = candidate.folder,
                artist = candidate.artist,
                album = candidate.displayTitle,
                year = candidate.year.takeIf { it.isNotBlank() },
                files = candidate.files,
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    notice.value = "Saving ${candidate.displayTitle}…"
                },
                onFailure = { err -> error.value = err.message },
            )
        }
    }

    fun saveSoulseekTrack(candidate: SoulseekAlbumCandidate, filePath: String) {
        val cleanFile = filePath.trim()
        if (cleanFile.isEmpty()) return
        val fileName = cleanFile.replace('\\', '/').substringAfterLast('/')
        scope.launch {
            loopbackApi.mirrorSoulseek(
                peer = candidate.peer,
                folder = candidate.folder,
                artist = candidate.artist,
                album = candidate.displayTitle,
                year = candidate.year.takeIf { it.isNotBlank() },
                files = listOf(cleanFile),
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    notice.value = "Saving $fileName…"
                },
                onFailure = { err -> error.value = err.message },
            )
        }
    }

    fun saveSoulseekFolder(peer: String, folder: SoulseekShelfFolder) {
        scope.launch {
            loopbackApi.mirrorSoulseek(
                peer = peer,
                folder = folder.folder,
                artist = folder.artist,
                album = folder.displayTitle,
                year = folder.year.takeIf { it.isNotBlank() },
                files = folder.files,
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    notice.value = "Saving ${folder.displayTitle}…"
                },
                onFailure = { err -> error.value = err.message },
            )
        }
    }

    fun saveYouTubeTrack(candidate: YouTubeCandidate, artist: String, album: String, year: String? = null) {
        val cleanArtist = artist.trim().ifBlank { candidate.channel.ifBlank { "YouTube" } }
        val cleanAlbum = album.trim().ifBlank { candidate.title }
        val cleanYear = year?.trim()?.takeIf { it.isNotBlank() }
        scope.launch {
            val direct = acquireResolvedYouTubeTrack(
                videoId = candidate.videoId,
                title = candidate.title,
                artist = cleanArtist,
                album = cleanAlbum,
                year = cleanYear,
                track = 1,
                disc = 1,
            )
            if (direct != null && direct.isSuccess) {
                direct.getOrNull()?.let { job ->
                    recordSubmittedJob(job)
                    notice.value = "Saving ${candidate.title}…"
                }
                return@launch
            }
            loopbackApi.mirrorYouTube(
                artist = cleanArtist,
                album = cleanAlbum,
                year = cleanYear,
                tracks = listOf(YouTubeTrackInput(videoId = candidate.videoId, title = candidate.title, track = 1, disc = 1)),
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    notice.value = "Saving ${candidate.title}…"
                },
                onFailure = { err -> error.value = err.message },
            )
        }
    }

    fun saveSoundCloudTrack(candidate: SoundCloudCandidate) {
        val artist = candidate.artist.ifBlank { "SoundCloud" }
        val album = candidate.album.ifBlank { candidate.title }
        scope.launch {
            loopbackApi.mirrorSoundCloud(
                artist = artist,
                album = album,
                tracks = listOf(
                    SoundCloudTrackInput(
                        trackId = candidate.trackId,
                        url = candidate.url,
                        title = candidate.title,
                        track = 1,
                        disc = 1,
                    ),
                ),
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    notice.value = "Saving ${candidate.title}…"
                },
                onFailure = { err -> error.value = err.message },
            )
        }
    }

    fun saveRumbleItem(candidate: RumbleCandidate, audioOnly: Boolean) {
        scope.launch {
            loopbackApi.mirrorRumble(
                title = candidate.title,
                url = candidate.url,
                rumbleId = candidate.rumbleId,
                audio = audioOnly,
            ).fold(
                onSuccess = { job ->
                    recordSubmittedJob(job)
                    notice.value = if (audioOnly) "Saving audio for ${candidate.title}…" else "Saving ${candidate.title}…"
                },
                onFailure = { err -> error.value = err.message },
            )
        }
    }

    fun openShelf(peer: String) {
        val clean = peer.trim()
        if (clean.isEmpty()) return
        recordVisitedShelf(clean, folderCount = visitedShelves.value.firstOrNull { it.peer == clean }?.folderCount ?: 0)
        pushScreen(Screen.ShelfDetail(clean))
        loadShelf(clean)
    }

    fun loadShelf(peer: String) {
        val clean = peer.trim()
        if (clean.isEmpty()) return
        shelfJob?.cancel()
        val existing = shelfState.value.takeIf { it.peer == clean }?.shelf
        shelfState.value = ShelfBrowserState(peer = clean, shelf = existing, busy = true, error = null)
        shelfJob = scope.launch {
            var res = loopbackApi.browseSoulseek(clean)
            if (shelfState.value.peer != clean) return@launch
            val firstErr = res.exceptionOrNull()
            if (firstErr != null && SoulseekBrowserLogic.isRetryableSearchError(firstErr.message)) {
                delay(700L)
                if (shelfState.value.peer != clean) return@launch
                res = loopbackApi.browseSoulseek(clean)
            }
            if (shelfState.value.peer != clean) return@launch
            res.fold(
                onSuccess = { shelf ->
                    soulseekSessionWarm = true
                    shelfState.value = ShelfBrowserState(peer = clean, shelf = shelf, busy = false, error = null)
                    recordVisitedShelf(clean, folderCount = shelf.folders.size)
                },
                onFailure = { err ->
                    shelfState.value = shelfState.value.copy(
                        busy = false,
                        error = err.message ?: "Could not load $clean's shelf.",
                    )
                },
            )
        }
    }

    private fun loadVisitedShelves(): List<VisitedShelf> = readPlainShelves(visitedShelvesFile).value

    private fun recordVisitedShelf(peer: String, folderCount: Int, syncToAccount: Boolean = true) {
        val entry = VisitedShelf(peer = peer, folderCount = folderCount, visitedAt = System.currentTimeMillis())
        if (vaultStatus.value.locked) {
            if (syncToAccount) {
                val record = JSONObject()
                    .put("type", "visitedShelf")
                    .put("key", "shelf:$peer")
                    .put("peer", peer)
                    .put("label", peer)
                    .put("folderCount", folderCount)
                    .put("visitedAt", entry.visitedAt)
                scope.launch {
                    runCatching { worker.vaultSealPending(record) }.onSuccess { count ->
                        vaultStatus.value = vaultStatus.value.copy(pendingCount = count)
                    }
                }
            }
            return
        }
        val updated = (listOf(entry) + visitedShelves.value.filterNot { it.peer.equals(peer, ignoreCase = true) }).take(30)
        visitedShelves.value = updated
        persistVisitedShelves(updated)
        if (syncToAccount) {
            pushAccountPut(
                "shelf:$peer",
                JSONObject()
                    .put("peer", peer)
                    .put("label", peer)
                    .put("folderCount", folderCount)
                    .put("visitedAt", entry.visitedAt),
            )
        }
    }

    private fun persistVisitedShelves(updated: List<VisitedShelf>) {
        if (vaultStatus.value.configured) return
        scope.launch(Dispatchers.IO) {
            var stream: java.io.FileOutputStream? = null
            try {
                dataDir.mkdirs()
                stream = visitedShelvesFile.startWrite()
                val arr = JSONArray().apply { updated.forEach { put(it.toJson()) } }
                stream.write(arr.toString().toByteArray(Charsets.UTF_8))
                visitedShelvesFile.finishWrite(stream)
            } catch (_: Exception) {
                stream?.let(visitedShelvesFile::failWrite)
            }
        }
    }

    fun refreshSoulseekSettings() {
        if (status.value?.apiUrl.isNullOrBlank()) return
        scope.launch {
            loopbackApi.getSoulseekSettings().onSuccess { loaded ->
                soulseekSettings.value = loaded
                soulseekError.value = null
            }
            refreshPlugins()
        }
    }

    fun saveSoulseekSettings(username: String, password: String?, sharePublicMusic: Boolean) {
        soulseekBusy.value = true
        soulseekError.value = null
        soulseekMessage.value = null
        scope.launch {
            val cleanUser = username.trim()
            val effectivePassword = when {
                !password.isNullOrEmpty() -> password
                cleanUser.isEmpty() -> ""
                else -> null
            }
            loopbackApi.updateSoulseekSettings(cleanUser, effectivePassword, sharePublicMusic).fold(
                onSuccess = { updated ->
                    soulseekSettings.value = updated
                    soulseekBusy.value = false
                    val saved = if (updated.username.isNotBlank()) {
                        "Saved Soulseek account for ${updated.username}."
                    } else {
                        "Cleared Soulseek account."
                    }
                    soulseekMessage.value = if (updated.shareRestartNeeded) {
                        "$saved The sharing change applies after PearTube restarts."
                    } else {
                        saved
                    }
                    if (cleanUser.isNotBlank()) {
                        pushAccountPut(
                            "soulseek:config",
                            AccountSoulseekConfig(
                                username = cleanUser,
                                password = effectivePassword.orEmpty(),
                                server = "",
                                sharePublicMusic = sharePublicMusic,
                            ).toJson(),
                        )
                    } else {
                        pushAccountDelete("soulseek:config")
                    }
                    refreshPlugins()
                },
                onFailure = { err ->
                    soulseekBusy.value = false
                    soulseekError.value = err.message ?: "Could not save Soulseek settings."
                },
            )
        }
    }

    private fun syncLocalMetaConfig() {
        val apiUrl = status.value?.apiUrl?.takeIf { it.isNotBlank() }
        val failClosed = settings.value.privateRouting ||
            settings.value.p2pOnlyMetadata ||
            _metaSourcesState.value.p2pOnlyMetadata
        ExternalDiscoveryApi.configureLocalMeta(apiBaseUrl = apiUrl, failClosed = failClosed)
    }

    private suspend fun persistMetaSettings(updated: MetaSourcesState) {
        val changed = applyAndConfigureMetaSourcesState(
            settingsFlow = settings,
            metaSourcesFlow = _metaSourcesState,
            apiUrl = status.value?.apiUrl,
            updated = updated,
        )
        if (changed != null) {
            withContext(Dispatchers.IO) {
                runCatching { saveSettingsToDisk(changed) }
            }
        }
    }

    fun refreshMetaSources() {
        if (status.value?.apiUrl.isNullOrBlank()) return
        scope.launch {
            runCatching { loopbackApi.getMetaSources() }
                .onSuccess { loaded ->
                    val prevP2p = _metaSourcesState.value.p2pOnlyMetadata
                    metaError.value = null
                    if (prevP2p != loaded.p2pOnlyMetadata) {
                        cinemaDiscoverCache.clear()
                        resetCatalogShelvesForPrivacy()
                    }
                    persistMetaSettings(loaded)
                    if (!catalogShelvesBlockedByPrivacy()) {
                        refreshHomeCatalogShelves(force = false)
                        refreshBecauseYouWatchedShelves(force = false)
                    }
                }
                .onFailure { err ->
                    metaError.value = err.message
                }
        }
    }

    fun addMetaSource(uriOrKey: String, alias: String = "", seedFull: Boolean = false) {
        val clean = uriOrKey.trim()
        if (clean.isEmpty()) {
            metaError.value = "Paste a peartube://meta/… link or 64-hex key."
            return
        }
        metaBusy.value = true
        metaError.value = null
        metaMessage.value = null
        scope.launch {
            runCatching { loopbackApi.addMetaSource(clean, alias = alias, seedFull = seedFull) }
                .onSuccess { updated ->
                    persistMetaSettings(updated)
                    metaBusy.value = false
                    metaMessage.value = "Added P2P metadata source."
                    cinemaDiscoverCache.clear()
                    resetCatalogShelvesForPrivacy()
                    if (!catalogShelvesBlockedByPrivacy()) {
                        refreshHomeCatalogShelves(force = true)
                        refreshBecauseYouWatchedShelves(force = true)
                    }
                }
                .onFailure { err ->
                    metaBusy.value = false
                    metaError.value = err.message ?: "Could not add metadata source."
                }
        }
    }

    fun removeMetaSource(key: String) {
        val clean = key.trim()
        if (clean.isEmpty()) return
        metaBusy.value = true
        metaError.value = null
        metaMessage.value = null
        scope.launch {
            runCatching { loopbackApi.removeMetaSource(clean) }
                .onSuccess { updated ->
                    persistMetaSettings(updated)
                    metaBusy.value = false
                    metaMessage.value = "Removed metadata source."
                    cinemaDiscoverCache.clear()
                    resetCatalogShelvesForPrivacy()
                    if (!catalogShelvesBlockedByPrivacy()) {
                        refreshHomeCatalogShelves(force = true)
                        refreshBecauseYouWatchedShelves(force = true)
                    }
                }
                .onFailure { err ->
                    metaBusy.value = false
                    metaError.value = err.message ?: "Could not remove metadata source."
                }
        }
    }

    fun setP2pOnlyMetadata(on: Boolean) {
        metaBusy.value = true
        metaError.value = null
        metaMessage.value = null
        if (on) {
            ExternalImageCache.updateFailClosedPolicy(true)
        }
        scope.launch {
            runCatching { loopbackApi.setMetaToggles(p2pOnlyMetadata = on) }
                .onSuccess { updated ->
                    persistMetaSettings(updated)
                    metaBusy.value = false
                    metaMessage.value = if (updated.p2pOnlyMetadata) {
                        "Clearnet metadata lookups blocked."
                    } else {
                        "Fallback metadata lookups allowed."
                    }
                    cinemaDiscoverCache.clear()
                    resetCatalogShelvesForPrivacy()
                    if (!catalogShelvesBlockedByPrivacy()) {
                        refreshHomeCatalogShelves(force = true)
                        refreshBecauseYouWatchedShelves(force = true)
                    }
                }
                .onFailure { err ->
                    syncLocalMetaConfig()
                    metaBusy.value = false
                    metaError.value = err.message ?: "Could not update P2P-only metadata setting."
                }
        }
    }

    fun setSeedFullMetadata(on: Boolean) {
        metaBusy.value = true
        metaError.value = null
        metaMessage.value = null
        scope.launch {
            runCatching { loopbackApi.setMetaToggles(seedFullMetadata = on) }
                .onSuccess { updated ->
                    persistMetaSettings(updated)
                    metaBusy.value = false
                    metaMessage.value = if (updated.seedFullMetadata) {
                        "Full metadata catalog seeding enabled."
                    } else {
                        "Sparse on-demand metadata mode active."
                    }
                }
                .onFailure { err ->
                    metaBusy.value = false
                    metaError.value = err.message ?: "Could not update metadata seeding setting."
                }
        }
    }

    fun loadDiscoverCreators(autoLoadFeed: Boolean = false) {
        if (effectiveLoopbackApiUrl(status.value?.apiUrl) == null) return
        discoverCreatorsLoading.value = true
        scope.launch {
            val result = loopbackApi.listDiscoverCreators()
            discoverCreatorsLoading.value = false
            result.fold(
                onSuccess = { list ->
                    discoverCreators.value = list
                    discoverCreatorsLoaded.value = true
                    discoverError.value = null
                    if (autoLoadFeed && list.isNotEmpty()) {
                        loadDiscoverFeed(refresh = false)
                    } else if (list.isEmpty()) {
                        discoverFeed.value = DiscoverFeed()
                    }
                },
                onFailure = { err ->
                    discoverError.value = err.message ?: "Could not load followed creators."
                },
            )
        }
    }

    fun loadDiscoverFeed(refresh: Boolean = false) {
        if (effectiveLoopbackApiUrl(status.value?.apiUrl) == null) return
        discoverFeedJob?.cancel()
        discoverLoading.value = true
        discoverError.value = null
        val source = discoverSourceFilter.value
        val creatorId = discoverCreatorFilter.value
        discoverFeedJob = scope.launch {
            loopbackApi.getDiscoverFeed(
                source = source,
                creatorId = creatorId,
                refresh = refresh,
                limit = 40,
            ).fold(
                onSuccess = { feed ->
                    discoverFeed.value = feed
                    discoverCreators.value = feed.creators
                    discoverCreatorsLoaded.value = true
                    discoverLoading.value = false
                },
                onFailure = { err ->
                    discoverLoading.value = false
                    discoverError.value = err.message ?: "Could not load Discover feed."
                },
            )
        }
    }

    /**
     * Loads horizontal video shelves and live recommendations for Watch -> Creators strictly
     * over binary HRPC (`loopbackApi.browseDiscover` -> `discover.browse`).
     * Never fires clearnet requests while `settings.privateRouting` is enabled.
     */
    fun loadCreatorsShelves(force: Boolean = false) {
        if (settings.value.privateRouting) {
            creatorsShelvesJob?.cancel()
            creatorsShelfResults.value = emptyMap()
            creatorsShelvesLoading.value = false
            creatorsShelvesError.value = null
            creatorsShelvesLoadedAtMs = 0L
            return
        }
        if (effectiveLoopbackApiUrl(status.value?.apiUrl) == null) return
        val configuredPlatforms = CreatorsShelfLogic.resolveConfiguredPlatforms(
            plugins = plugins.value,
            followedCreators = discoverCreators.value,
        )
        val specs = CreatorsShelfLogic.buildShelfSpecs(
            configuredPlatforms = configuredPlatforms,
            sourceFilter = discoverSourceFilter.value,
            topicFilter = creatorsTopicFilter.value,
        )
        if (specs.isEmpty()) return
        val isFresh = System.currentTimeMillis() - creatorsShelvesLoadedAtMs < 10 * 60 * 1000L
        val missingSpecs = if (!force && isFresh) {
            specs.filter { it.id !in creatorsShelfResults.value }
        } else {
            specs
        }
        if (missingSpecs.isEmpty()) {
            creatorsShelvesLoading.value = false
            return
        }
        creatorsShelvesJob?.cancel()
        if (force) {
            creatorsShelvesLoadedAtMs = 0L
        }
        creatorsShelvesLoading.value = true
        creatorsShelvesError.value = null
        val wave1 = missingSpecs.filter { it.wave <= 1 }
        val wave2 = missingSpecs.filter { it.wave > 1 }
        creatorsShelvesJob = scope.launch {
            var firstError: String? = null
            var wave1HadItems = false
            if (wave1.isNotEmpty()) {
                coroutineScope {
                    val deferred = wave1.map { spec ->
                        async {
                            if (settings.value.privateRouting) return@async null
                            val result = loopbackApi.browseDiscover(
                                query = spec.query,
                                sources = spec.sources,
                                limit = spec.limit,
                            )
                            result.fold(
                                onSuccess = { parsed ->
                                    if (!settings.value.privateRouting) {
                                        creatorsShelfResults.value = creatorsShelfResults.value + (spec.id to parsed)
                                        if (parsed.items.isNotEmpty()) wave1HadItems = true
                                    }
                                    null
                                },
                                onFailure = { err ->
                                    err.message?.takeIf { it.isNotBlank() } ?: "Could not load ${spec.title}."
                                },
                            )
                        }
                    }
                    for (d in deferred) {
                        val err = d.await()
                        if (err != null && firstError == null) firstError = err
                    }
                }
            }
            creatorsShelvesLoading.value = false
            if (settings.value.privateRouting) return@launch
            val hasAnyItems = wave1HadItems ||
                creatorsShelfResults.value.values.any { it.items.isNotEmpty() }
            if (!hasAnyItems && firstError != null) {
                creatorsShelvesError.value = firstError
            } else {
                creatorsShelvesError.value = null
                creatorsShelvesLoadedAtMs = System.currentTimeMillis()
            }
            if (wave2.isNotEmpty()) {
                delay(160L)
                if (settings.value.privateRouting) return@launch
                coroutineScope {
                    wave2.map { spec ->
                        async {
                            if (settings.value.privateRouting) return@async
                            loopbackApi.browseDiscover(
                                query = spec.query,
                                sources = spec.sources,
                                limit = spec.limit,
                            ).onSuccess { parsed ->
                                if (!settings.value.privateRouting) {
                                    creatorsShelfResults.value = creatorsShelfResults.value + (spec.id to parsed)
                                }
                            }
                        }
                    }.forEach { it.await() }
                }
                if (!settings.value.privateRouting) {
                    creatorsShelvesLoadedAtMs = System.currentTimeMillis()
                }
            }
        }
    }

    fun setCreatorsTopicFilter(topic: String) {
        val norm = topic.trim().lowercase(Locale.ROOT)
        if (creatorsTopicFilter.value == norm) return
        creatorsTopicFilter.value = norm
        if (!settings.value.privateRouting) {
            loadCreatorsShelves(force = false)
        }
    }

    fun refreshWatchCreators() {
        loadDiscoverCreators(autoLoadFeed = true)
        if (discoverCreators.value.isNotEmpty()) {
            loadDiscoverFeed(refresh = true)
        }
        if (!settings.value.privateRouting) {
            loadCreatorsShelves(force = true)
            loadFeaturedCreatorsIfNeeded()
        }
    }

    fun followDiscoverCreator(
        input: String,
        name: String? = null,
        source: String? = null,
        channelId: String? = null,
        handle: String? = null,
        onFollowed: (() -> Unit)? = null,
    ) {
        val clean = input.trim()
        if (clean.isEmpty() || discoverFollowBusy.value) return
        discoverFollowBusy.value = true
        discoverError.value = null
        scope.launch {
            loopbackApi.followDiscoverCreator(
                url = clean,
                source = source,
                name = name,
                channelId = channelId,
                handle = handle,
            ).fold(
                onSuccess = { res ->
                    discoverCreators.value = res.creators
                    discoverCreatorsLoaded.value = true
                    discoverFollowBusy.value = false
                    res.creator?.let { creator ->
                        val srcName = creator.source.ifBlank { source.orEmpty().lowercase(Locale.ROOT) }.ifBlank { "web" }
                        val cId = creator.id.ifBlank { creator.url }
                        val accountKey = DiscoverAccountKeyLogic.canonicalKey(srcName, cId, creator.channelId)
                        if (accountKey.isNotBlank()) {
                            pushAccountPut(
                                accountKey,
                                // Without followedAt: that may be an old follow, and an unfollow since then would win.
                                DiscoverAccountKeyLogic.buildAccountPayload(
                                    source = srcName,
                                    id = cId,
                                    name = creator.name,
                                    url = creator.url,
                                    handle = creator.handle,
                                    channelId = creator.channelId,
                                ),
                            )
                        }
                    }
                    val label = res.creator?.displayName?.takeIf { it.isNotBlank() }
                        ?: name?.trim()?.takeIf { it.isNotEmpty() }
                        ?: "creator"
                    notice.value = "Followed $label"
                    onFollowed?.invoke()
                    discoverBrowse.value?.let { current ->
                        val followedUrls = res.creators.map { it.url.lowercase() }.toSet()
                        val followedIds = res.creators.map { it.id }.toSet()
                        val followedKeys = res.creators.map { "${it.source}:${it.name.lowercase()}" }.toSet()
                        discoverBrowse.value = current.copy(
                            creators = current.creators.map { c ->
                                val isNowFollowed = c.id in followedIds ||
                                    c.url.lowercase() in followedUrls ||
                                    "${c.source}:${c.name.lowercase()}" in followedKeys ||
                                    c.url.equals(clean, ignoreCase = true)
                                if (isNowFollowed) c.copy(followed = true) else c
                            },
                        )
                    }
                    if (discoverActiveTopic.value == null) {
                        loadDiscoverFeed(refresh = true)
                    }
                    syncExternalFollowState(res.creators)
                },
                onFailure = { err ->
                    discoverFollowBusy.value = false
                    discoverError.value = err.message ?: "Could not follow creator."
                },
            )
        }
    }

    fun unfollowDiscoverCreator(id: String) {
        val clean = id.trim()
        if (clean.isEmpty()) return
        val existingCreator = discoverCreators.value.firstOrNull { it.id == clean }
        val unfollowedLabel = existingCreator?.displayName?.takeIf { it.isNotBlank() }
        discoverError.value = null
        scope.launch {
            loopbackApi.unfollowDiscoverCreator(clean).fold(
                onSuccess = { res ->
                    discoverCreators.value = res.creators
                    discoverCreatorsLoaded.value = true
                    syncExternalFollowState(res.creators)
                    if (existingCreator != null && existingCreator.source.isNotBlank()) {
                        val canonKey = DiscoverAccountKeyLogic.canonicalKey(
                            existingCreator.source,
                            existingCreator.id,
                            existingCreator.channelId,
                        )
                        if (canonKey.isNotBlank()) pushAccountDelete(canonKey)
                        DiscoverAccountKeyLogic.legacyDoublePrefixedKey(existingCreator.source, existingCreator.id)
                            ?.let(::pushAccountDelete)
                    }
                    if (discoverCreatorFilter.value == clean) {
                        discoverCreatorFilter.value = ""
                    }
                    discoverBrowse.value?.let { current ->
                        val followedUrls = res.creators.map { it.url.lowercase() }.toSet()
                        val followedIds = res.creators.map { it.id }.toSet()
                        val followedKeys = res.creators.map { "${it.source}:${it.name.lowercase()}" }.toSet()
                        discoverBrowse.value = current.copy(
                            creators = current.creators.map { c ->
                                val stillFollowed = c.id in followedIds ||
                                    c.url.lowercase() in followedUrls ||
                                    "${c.source}:${c.name.lowercase()}" in followedKeys
                                c.copy(followed = stillFollowed)
                            },
                        )
                    }
                    if (res.creators.isEmpty()) {
                        discoverFeed.value = DiscoverFeed()
                    } else {
                        val cur = discoverFeed.value
                        discoverFeed.value = cur.copy(
                            creators = res.creators,
                            items = cur.items.filterNot { it.creatorId == clean },
                        )
                        if (discoverActiveTopic.value == null) {
                            loadDiscoverFeed(refresh = false)
                        }
                    }
                    notice.value = if (unfollowedLabel != null) "Unfollowed $unfollowedLabel" else "Unfollowed creator"
                },
                onFailure = { err ->
                    discoverError.value = err.message ?: "Could not unfollow creator."
                },
            )
        }
    }

    fun browseDiscoverTopic(query: String) {
        val q = query.trim()
        if (q.isEmpty()) return
        discoverBrowseJob?.cancel()
        discoverActiveTopic.value = q
        discoverLoading.value = true
        discoverError.value = null
        loadExternalVideos(q)
        discoverBrowseJob = scope.launch {
            val res = loopbackApi.browseDiscover(
                query = q,
                sources = listOf("youtube", "soundcloud", "rumble", "odysee", "peertube"),
                limit = 12,
            )
            if (discoverActiveTopic.value != q) return@launch
            res.fold(
                onSuccess = { parsed ->
                    discoverBrowse.value = parsed
                    discoverLoading.value = false
                },
                onFailure = { err ->
                    discoverLoading.value = false
                    discoverError.value = err.message ?: "Could not browse \"$q\"."
                },
            )
        }
    }

    private fun syncExternalFollowState(creators: List<DiscoverCreator>) {
        val followedIds = creators.map { it.id }.filter { it.isNotBlank() }.toSet()
        val followedUrls = creators.map { it.url.lowercase(Locale.ROOT) }.filter { it.isNotBlank() }.toSet()
        val followedKeys = creators.map { "${it.source}:${it.name.lowercase(Locale.ROOT)}" }.toSet()
        _externalVideoWatch.value?.let { watch ->
            val c = watch.creator
            val isFollowed = (c.id.isNotBlank() && c.id in followedIds) ||
                (c.url.isNotBlank() && c.url.lowercase(Locale.ROOT) in followedUrls) ||
                "${c.source}:${c.name.lowercase(Locale.ROOT)}" in followedKeys
            if (c.followed != isFollowed) {
                _externalVideoWatch.value = watch.copy(creator = c.copy(followed = isFollowed))
            }
        }
        _creatorChannel.value?.let { ch ->
            val c = ch.creator
            val isFollowed = (c.id.isNotBlank() && c.id in followedIds) ||
                (c.url.isNotBlank() && c.url.lowercase(Locale.ROOT) in followedUrls) ||
                "${c.source}:${c.name.lowercase(Locale.ROOT)}" in followedKeys
            if (c.followed != isFollowed) {
                _creatorChannel.value = ch.copy(creator = c.copy(followed = isFollowed))
            }
        }
    }

    fun openExternalVideo(url: String, source: String = "", title: String = "") {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanTitle = title.trim()
        pushScreen(Screen.ExternalVideo(url = cleanUrl, source = cleanSource, title = cleanTitle))
        loadExternalVideo(url = cleanUrl, source = cleanSource)
    }

    fun loadExternalVideo(
        url: String,
        source: String = "",
        quality: String = "",
        audioOnly: Boolean = false,
    ) {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        externalVideoWatchJob?.cancel()
        if (externalVideoRequestUrl != cleanUrl) {
            _externalVideoWatch.value = null
            _externalVideoQuality.value = null
        }
        externalVideoRequestUrl = cleanUrl
        _externalVideoLoading.value = true
        _externalVideoError.value = null
        externalVideoWatchJob = scope.launch {
            loopbackApi.discoverWatch(
                url = cleanUrl,
                source = cleanSource,
                quality = quality,
                audioOnly = audioOnly,
            ).fold(
                onSuccess = { parsed ->
                    if (externalVideoRequestUrl != cleanUrl) return@fold
                    _externalVideoWatch.value = parsed
                    _externalVideoQuality.value = parsed.selectedQuality.ifBlank {
                        parsed.qualities.firstOrNull()?.id
                    }
                    _externalVideoLoading.value = false
                    _externalVideoError.value = null
                    syncExternalFollowState(discoverCreators.value)
                },
                onFailure = { err ->
                    if (externalVideoRequestUrl != cleanUrl) return@fold
                    _externalVideoLoading.value = false
                    _externalVideoError.value = err.message ?: "Could not load external video."
                },
            )
        }
    }

    fun selectExternalVideoQuality(qualityId: String) {
        val clean = qualityId.trim()
        if (clean.isEmpty()) return
        _externalVideoQuality.value = clean
    }

    private fun resolveLoopbackStreamUrl(baseApiUrl: String, rawStreamUrl: String): String {
        val raw = rawStreamUrl.trim()
        if (raw.isEmpty()) return ""
        if (raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)) {
            return raw
        }
        val path = if (raw.startsWith("/")) raw else "/$raw"
        return "$baseApiUrl$path"
    }

    private fun resolveExternalVideoSelection(
        watch: DiscoverWatchResult,
        qualityId: String? = null,
    ): Pair<Entry, ActiveExternalPlayback>? {
        val base = status.value?.apiUrl?.trim()?.trimEnd('/')
        if (base.isNullOrEmpty()) {
            notice.value = "The local peer engine is still starting. Wait a moment and try again."
            return null
        }
        val requested = qualityId?.trim()?.takeIf { it.isNotEmpty() }
            ?: _externalVideoQuality.value?.trim()?.takeIf { it.isNotEmpty() }
            ?: watch.selectedQuality.trim()

        val canonicalId = watch.acquireId.ifBlank { watch.id }.ifBlank { "ext:${ExternalImageCache.sha256Hex(watch.webpageUrl).take(12)}" }
        val cleanTitle = watch.title.ifBlank { "External video" }
        val sourceTag = watch.source.ifBlank { "web" }

        val variants: List<Pair<VideoQualityOption, Entry>> = watch.qualities.mapNotNull { q ->
            val resolvedUrl = resolveLoopbackStreamUrl(base, q.streamUrl)
            if (resolvedUrl.isEmpty()) return@mapNotNull null
            q to Entry(
                key = "discover-watch:${watch.id}:${q.id}",
                id = canonicalId,
                title = cleanTitle,
                size = 0L,
                sha256 = "",
                local = false,
                streamUrl = resolvedUrl,
                source = sourceTag,
                sourceKind = "external",
                baseTitle = cleanTitle,
            )
        }

        val pickedPair = variants.firstOrNull { (q, _) ->
            requested.isNotEmpty() && q.id.equals(requested, ignoreCase = true)
        } ?: variants.firstOrNull { (q, _) ->
            watch.selectedQuality.isNotBlank() && q.id.equals(watch.selectedQuality, ignoreCase = true)
        } ?: variants.firstOrNull()

        val selectedEntry = pickedPair?.second ?: run {
            val fallbackUrl = resolveLoopbackStreamUrl(base, watch.streamUrl)
            if (fallbackUrl.isEmpty()) {
                notice.value = "No playable stream URL available for this video."
                return null
            }
            Entry(
                key = "discover-watch:${watch.id}:${requested.ifBlank { "default" }}",
                id = canonicalId,
                title = cleanTitle,
                size = 0L,
                sha256 = "",
                local = false,
                streamUrl = fallbackUrl,
                source = sourceTag,
                sourceKind = "external",
                baseTitle = cleanTitle,
            )
        }
        val activeQualityId = pickedPair?.first?.id ?: requested.ifBlank { watch.selectedQuality }
        if (activeQualityId.isNotBlank()) {
            _externalVideoQuality.value = activeQualityId
        }
        val session = ActiveExternalPlayback(
            token = "",
            id = canonicalId,
            title = cleanTitle,
            provider = sourceTag,
            canSaveToPearTube = watch.webpageUrl.isNotBlank(),
            homeRelayConfigured = externalConfig.value?.capabilities?.homeRelayConfigured == true,
            saved = externalVideoSaveStarted(watch),
            discoverUrl = watch.webpageUrl,
            discoverSource = sourceTag,
            discoverCreatorName = watch.creator.displayName,
            qualityVariants = variants,
            selectedQualityId = activeQualityId,
            discoverChapters = watch.chapters,
            discoverStoryboard = watch.storyboard,
            discoverCaptions = watch.subtitles.mapNotNull { track ->
                resolveLoopbackStreamUrl(base, track.url).takeIf { it.isNotEmpty() }?.let { track.copy(url = it) }
            },
            discoverWatch = watch,
        )
        return selectedEntry to session
    }

    /**
     * True when the page of [watch] shows its video as saving or in the library. A player of the video starts
     * from this state and follows it (see the collector in init): its Save button stays off while a save of the
     * video runs, also in a player that plays the video again, and comes back when the save fails.
     */
    private fun externalVideoSaveStarted(watch: DiscoverWatchResult): Boolean {
        val libraryIds = entries.value.mapTo(HashSet()) { it.id.lowercase(Locale.ROOT) }
        val activeAcquireIds = acquireJobs.value.mapNotNullTo(HashSet()) { job ->
            job.id.lowercase(Locale.ROOT).takeIf { job.isActive }
        }
        val status = externalSaveStatus(
            watch = watch,
            pageId = watch.id.ifBlank { watch.webpageUrl.trim() },
            saves = externalSaves.value,
            libraryIds = libraryIds,
            activeAcquireIds = activeAcquireIds,
        )
        return status.video != ExternalSaveState.Unsaved
    }

    fun playExternalVideoStream(
        watch: DiscoverWatchResult,
        qualityId: String? = null,
        startMs: Long = 0L,
        fromQueue: Boolean = false,
        preserveMode: Boolean = false,
    ) {
        val (selectedEntry, session) = resolveExternalVideoSelection(watch, qualityId) ?: return
        recordWatchedDiscoverUrl(watchedDiscoverUrls, watch.webpageUrl)
        recordExternalVideoWatch(watch, positionMs = startMs)
        if (fromQueue) {
            _videoQueue.value = VideoQueueLogic.appendDiscoverRelated(
                state = _videoQueue.value,
                watch = watch,
                watchedUrls = watchedDiscoverUrls,
            )
        } else {
            seriesQueuePopulateJob?.cancel()
            seriesQueuePopulateJob = null
            val discoverQueue = VideoQueueLogic.buildDiscoverQueue(
                watch = watch,
                watchedUrls = watchedDiscoverUrls,
            )
            _videoQueue.value = discoverQueue
        }
        val receiver = cast.value.session?.receiverId ?: selectedCastReceiver.value?.id
        if (receiver != null && selectedEntry.streamUrl.isNotBlank()) {
            castEntryToReceiver(receiver, selectedEntry, startMs)
            return
        }
        openVideo(
            entry = selectedEntry,
            startPositionMs = startMs.takeIf { it > 0L },
            externalPlayback = session,
            preserveMode = preserveMode,
        )
        if (watch.wantsStoryboardFollowUp) fetchStoryboardLater(watch.webpageUrl)
    }

    /** Asks the relay for chapter frames after playback has started, then adds them to the live session. */
    private fun fetchStoryboardLater(url: String) {
        scope.launch(Dispatchers.IO) {
            val sb = loopbackApi.discoverStoryboard(url).getOrNull() ?: return@launch
            withContext(Dispatchers.Main) {
                val cur = activeExternalPlayback.value
                if (cur != null && cur.discoverUrl == url && cur.discoverStoryboard == null) {
                    activeExternalPlayback.value = cur.copy(discoverStoryboard = sb)
                }
            }
        }
    }

    fun castExternalVideoStream(
        watch: DiscoverWatchResult,
        qualityId: String? = null,
        startMs: Long = 0L,
    ) {
        val (selectedEntry, _) = resolveExternalVideoSelection(watch, qualityId) ?: return
        pendingCast.value = pendingCastForEntry(selectedEntry, startMs).copy(
            watchQualities = watch.qualities,
        )
        chromecastError.value = null
        chromecastStatusText.value = null
        showTvsDialog.value = true
        discoverChromecasts(force = false)
        refreshChromecastStatus()
    }

    fun switchExternalVideoQuality(
        variantEntry: Entry,
        qualityId: String,
        preservePositionMs: Long?,
    ) {
        val currentExt = activeExternalPlayback.value
        val updatedExt = currentExt?.copy(selectedQualityId = qualityId)
        if (qualityId.isNotBlank()) {
            _externalVideoQuality.value = qualityId
        }
        openVideo(
            entry = variantEntry,
            startPositionMs = preservePositionMs?.takeIf { it > 0L },
            externalPlayback = updatedExt,
            preserveMode = true,
        )
    }

    fun saveDiscoverVideo(watch: DiscoverWatchResult, audioOnly: Boolean = false) {
        val targetUrl = watch.webpageUrl.trim()
        if (targetUrl.isEmpty()) return
        val submitKey = watch.id.ifBlank { targetUrl }
        val music = if (audioOnly) {
            MusicMeta(
                title = watch.title.takeIf { it.isNotBlank() },
                artist = watch.creator.displayName.takeIf { it.isNotBlank() },
            )
        } else {
            null
        }
        val saveKey = externalSaveKey(submitKey, audioOnly)
        discoverSubmittingIds.value = discoverSubmittingIds.value + submitKey
        externalSaves.value = externalSaves.value.requested(saveKey)
        scope.launch {
            try {
                val ytVid = if (audioOnly) extractYouTubeVideoId(targetUrl) else null
                val direct = ytVid?.let {
                    acquireResolvedYouTubeTrack(
                        videoId = it,
                        title = watch.title,
                        artist = watch.creator.displayName,
                        album = watch.title,
                    )
                }
                val result = if (direct != null && direct.isSuccess) {
                    direct
                } else {
                    loopbackApi.acquire(
                        id = normalizeAcquireId(
                            watch.acquireId,
                            watch.title,
                            watch.creator.displayName,
                            targetUrl,
                            audioOnly,
                        ),
                        title = watch.title.ifBlank { targetUrl },
                        url = targetUrl,
                        page = true,
                        audio = audioOnly,
                        music = music,
                    )
                }
                result.fold(
                    onSuccess = { job ->
                        externalSaves.value = externalSaves.value.submitted(saveKey, job, after = jobLists.next)
                        recordSubmittedJob(job)
                        notice.value = if (audioOnly) {
                            "Saving audio for ${watch.title}…"
                        } else {
                            "Saving ${watch.title}…"
                        }
                    },
                    onFailure = { err ->
                        error.value = err.message ?: "Could not save ${watch.title}."
                    },
                )
            } finally {
                discoverSubmittingIds.value = discoverSubmittingIds.value - submitKey
                externalSaves.value = externalSaves.value.requestEnded(saveKey)
            }
        }
    }

    fun openCreatorChannel(
        url: String,
        source: String = "",
        name: String = "",
        creatorId: String = "",
    ) {
        val cleanUrl = url.trim()
        val cleanId = creatorId.trim()
        if (cleanUrl.isEmpty() && cleanId.isEmpty()) return
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanName = name.trim()
        _creatorChannelTab.value = "videos"
        pushScreen(
            Screen.CreatorChannel(
                url = cleanUrl,
                source = cleanSource,
                name = cleanName,
                creatorId = cleanId,
            ),
        )
        loadCreatorChannel(url = cleanUrl, source = cleanSource, creatorId = cleanId, tab = "videos")
    }

    fun switchCreatorChannelTab(tab: String) {
        val cleanTab = tab.trim().lowercase(Locale.ROOT)
        if (cleanTab.isEmpty() || _creatorChannelTab.value == cleanTab) return
        val current = _creatorChannel.value ?: return
        _creatorChannelTab.value = cleanTab
        loadCreatorChannel(
            url = current.creator.url,
            source = current.creator.source,
            creatorId = current.creator.id,
            tab = cleanTab,
        )
    }

    fun loadMoreCreatorChannel() {
        if (_creatorChannelLoading.value || _creatorChannelLoadingMore.value) return
        val current = _creatorChannel.value ?: return
        val cursor = current.nextCursor?.trim()?.takeIf { it.isNotEmpty() } ?: return
        loadCreatorChannel(
            url = current.creator.url,
            source = current.creator.source,
            creatorId = current.creator.id,
            tab = _creatorChannelTab.value,
            cursor = cursor,
            append = true,
        )
    }

    fun loadCreatorChannel(
        url: String = "",
        source: String = "",
        creatorId: String = "",
        tab: String = _creatorChannelTab.value,
        cursor: String = "",
        append: Boolean = false,
    ) {
        val cleanUrl = url.trim()
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanId = creatorId.trim()
        val cleanTab = tab.trim().lowercase(Locale.ROOT).ifBlank { "videos" }
        val cleanCursor = cursor.trim()
        if (cleanUrl.isEmpty() && cleanId.isEmpty()) return
        val key = "$cleanSource|$cleanId|$cleanUrl|$cleanTab"
        creatorChannelJob?.cancel()
        if (append) {
            _creatorChannelLoadingMore.value = true
        } else {
            if (creatorChannelRequestKey != key) {
                _creatorChannel.value = null
            }
            _creatorChannelLoading.value = true
            _creatorChannelLoadingMore.value = false
        }
        creatorChannelRequestKey = key
        _creatorChannelTab.value = cleanTab
        _creatorChannelError.value = null
        creatorChannelJob = scope.launch {
            loopbackApi.discoverChannel(
                url = cleanUrl,
                source = cleanSource,
                creatorId = cleanId,
                tab = cleanTab,
                cursor = cleanCursor,
            ).fold(
                onSuccess = { parsed ->
                    if (creatorChannelRequestKey != key) return@fold
                    if (append) {
                        val prev = _creatorChannel.value
                        if (prev != null) {
                            val seen = prev.items.mapTo(HashSet()) { it.id.ifBlank { it.url } }
                            val merged = prev.items + parsed.items.filter { seen.add(it.id.ifBlank { it.url }) }
                            _creatorChannel.value = prev.copy(
                                items = merged,
                                nextCursor = parsed.nextCursor,
                                hasMore = parsed.hasMore,
                                totalItems = parsed.totalItems ?: prev.totalItems,
                                tabs = parsed.tabs.ifEmpty { prev.tabs },
                                errors = parsed.errors.ifEmpty { prev.errors },
                            )
                        } else {
                            _creatorChannel.value = parsed
                        }
                    } else {
                        _creatorChannel.value = parsed
                    }
                    _creatorChannelLoading.value = false
                    _creatorChannelLoadingMore.value = false
                    _creatorChannelError.value = null
                    syncExternalFollowState(discoverCreators.value)
                },
                onFailure = { err ->
                    if (creatorChannelRequestKey != key) return@fold
                    _creatorChannelLoading.value = false
                    _creatorChannelLoadingMore.value = false
                    _creatorChannelError.value = err.message ?: "Could not load creator channel."
                },
            )
        }
    }

    fun clearDiscoverBrowse() {
        discoverBrowseJob?.cancel()
        discoverActiveTopic.value = null
        discoverBrowse.value = null
        discoverError.value = null
        discoverLoading.value = false
        if (externalVideosTopic.value != "Featured") {
            loadExternalVideos("Featured")
        }
        if (discoverCreators.value.isNotEmpty()) {
            loadDiscoverFeed(refresh = false)
        }
    }

    fun setDiscoverSourceFilter(source: String) {
        val norm = source.trim().lowercase()
        discoverSourceFilter.value = norm
        val activeCreator = discoverCreatorFilter.value
        if (activeCreator.isNotEmpty() && norm.isNotEmpty()) {
            val match = discoverCreators.value.firstOrNull { it.id == activeCreator }
            if (match != null && match.source != norm) {
                discoverCreatorFilter.value = ""
            }
        }
        if (discoverActiveTopic.value == null && discoverCreators.value.isNotEmpty()) {
            loadDiscoverFeed(refresh = false)
        }
    }

    fun setDiscoverCreatorFilter(creatorId: String) {
        val clean = creatorId.trim()
        discoverCreatorFilter.value = clean
        if (discoverActiveTopic.value != null) {
            discoverBrowseJob?.cancel()
            discoverActiveTopic.value = null
            discoverBrowse.value = null
        }
        if (discoverCreators.value.isNotEmpty()) {
            loadDiscoverFeed(refresh = false)
        }
    }

    fun addDiscoverItemToLibrary(item: DiscoverItem, audioOverride: Boolean? = null) {
        if (item.url.isBlank()) return
        val audio = audioOverride ?: item.audioOnly
        val music = if (audio) {
            item.music ?: MusicMeta(
                title = item.title.takeIf { it.isNotBlank() },
                artist = item.creatorName.takeIf { it.isNotBlank() },
            )
        } else {
            null
        }
        discoverSubmittingIds.value = discoverSubmittingIds.value + item.id
        scope.launch {
            try {
                val ytVid = if (audio) extractYouTubeVideoId(item.url) else null
                val direct = ytVid?.let {
                    acquireResolvedYouTubeTrack(
                        videoId = it,
                        title = music?.title ?: item.title,
                        artist = music?.artist ?: item.creatorName,
                        album = item.title,
                    )
                }
                val result = if (direct != null && direct.isSuccess) {
                    direct
                } else {
                    loopbackApi.acquire(
                        id = normalizeAcquireId(item.acquireId, item.title, item.creatorName, item.url, audio),
                        title = item.title,
                        url = item.url,
                        page = true,
                        audio = audio,
                        music = music,
                    )
                }
                result.fold(
                    onSuccess = { job ->
                        recordSubmittedJob(job)
                        notice.value = if (audio) "Saving audio for ${item.title}…" else "Saving ${item.title}…"
                    },
                    onFailure = { err ->
                        error.value = err.message ?: "Could not add ${item.title} to PearTube."
                    },
                )
            } finally {
                discoverSubmittingIds.value = discoverSubmittingIds.value - item.id
            }
        }
    }

    fun setDiscoverTab(tab: DiscoverTab) {
        if (discoverTab.value == tab) return
        if (tab != DiscoverTab.Music) {
            previewPlayer.stop()
        }
        discoverTab.value = tab
        if ((tab == DiscoverTab.Music || tab == DiscoverTab.All) && musicDiscoverData.value == null && !musicDiscoverLoading.value) {
            loadMusicDiscover(musicDiscoverMood.value, musicDiscoverQuery.value)
        }
        if ((tab == DiscoverTab.Cinema || tab == DiscoverTab.All) && cinemaDiscoverData.value == null && !cinemaDiscoverLoading.value) {
            loadCinemaDiscover(cinemaDiscoverGenre.value)
        }
        if (tab == DiscoverTab.Videos || tab == DiscoverTab.All) {
            loadFeaturedCreatorsIfNeeded()
        }
        if (tab == DiscoverTab.Videos && externalVideos.value.isEmpty() && !externalVideosLoading.value) {
            loadExternalVideos(externalVideosTopic.value)
        }
    }

    fun loadExternalVideos(topic: String = externalVideosTopic.value) {
        val normTopic = topic.trim().ifBlank { "Featured" }
        externalVideosTopic.value = normTopic
        externalVideosJob?.cancel()
        externalVideosLoading.value = true
        externalVideosJob = scope.launch {
            try {
                val picks = ExternalDiscoveryApi.discoverYouTubeVideos(normTopic)
                if (externalVideosTopic.value == normTopic) {
                    externalVideos.value = picks
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            } finally {
                if (externalVideosTopic.value == normTopic) {
                    externalVideosLoading.value = false
                }
            }
        }
    }

    fun addExternalVideoToLibrary(video: ExternalVideoPick, audioOnly: Boolean) {
        val apiUrl = status.value?.apiUrl
        if (apiUrl.isNullOrBlank()) {
            openAddSheet(prefillUrl = video.watchUrl)
            return
        }
        val submitKey = "yt:${video.videoId}"
        val parsed = if (audioOnly) {
            smartParseYouTubeCandidate(
                YouTubeCandidate(
                    videoId = video.videoId,
                    title = video.title,
                    channel = video.channelName,
                    url = video.watchUrl,
                ),
            )
        } else {
            null
        }
        val cleanTitle = parsed?.title?.takeIf { it.isNotBlank() } ?: video.title
        val cleanArtist = parsed?.artist?.takeIf { it.isNotBlank() } ?: cleanChannelName(video.channelName)
        val announceTitle = if (audioOnly) parsed?.album?.ifBlank { cleanTitle } ?: cleanTitle else video.title
        val acquireId = normalizeAcquireId("", announceTitle, cleanArtist, video.watchUrl, audioOnly)
        val music = if (audioOnly) {
            MusicMeta(
                title = cleanTitle.takeIf { it.isNotBlank() },
                artist = cleanArtist.takeIf { it.isNotBlank() },
            )
        } else {
            null
        }
        discoverSubmittingIds.value = discoverSubmittingIds.value + submitKey
        scope.launch {
            try {
                val direct = if (audioOnly) {
                    acquireResolvedYouTubeTrack(
                        videoId = video.videoId,
                        title = cleanTitle,
                        artist = cleanArtist,
                        album = announceTitle,
                    )
                } else {
                    null
                }
                val result = if (direct != null && direct.isSuccess) {
                    direct
                } else {
                    loopbackApi.acquire(
                        id = acquireId,
                        title = announceTitle,
                        url = video.watchUrl,
                        page = true,
                        audio = audioOnly,
                        music = music,
                    )
                }
                result.fold(
                    onSuccess = { job ->
                        recordSubmittedJob(job)
                        notice.value = if (audioOnly) "Saving $cleanTitle to Music library…" else "Saving ${video.title}…"
                    },
                    onFailure = { err ->
                        error.value = err.message ?: "Could not add ${video.title} to PearTube."
                    },
                )
            } finally {
                discoverSubmittingIds.value = discoverSubmittingIds.value - submitKey
            }
        }
    }

    fun loadCinemaDiscover(genre: String = cinemaDiscoverGenre.value) {
        val normGenre = genre.trim().ifBlank { "Popular" }
        cinemaDiscoverGenre.value = normGenre
        val cached = cinemaDiscoverCache[normGenre]
        if (cached != null) {
            cinemaDiscoverJob?.cancel()
            cinemaDiscoverData.value = cached
            cinemaDiscoverLoading.value = false
            cinemaDiscoverError.value = null
            return
        }
        cinemaDiscoverJob?.cancel()
        cinemaDiscoverLoading.value = true
        cinemaDiscoverError.value = null
        cinemaDiscoverJob = scope.launch {
            try {
                val rawData = ExternalDiscoveryApi.discoverCinema(normGenre)
                val data = rawData.copy(
                    movies = CatalogShelfLogic.shuffleForSession(
                        rawData.movies,
                        catalogSessionSeed,
                        "cinema_discover:movie:$normGenre",
                    ),
                    series = CatalogShelfLogic.shuffleForSession(
                        rawData.series,
                        catalogSessionSeed,
                        "cinema_discover:series:$normGenre",
                    ),
                )
                if (data.movies.isNotEmpty() || data.series.isNotEmpty()) {
                    cinemaDiscoverCache[normGenre] = data
                }
                if (cinemaDiscoverGenre.value == normGenre) {
                    cinemaDiscoverData.value = data
                    cinemaDiscoverError.value = null
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (cinemaDiscoverGenre.value == normGenre) {
                    cinemaDiscoverError.value = e.message ?: "Could not load cinema picks."
                }
            } finally {
                if (cinemaDiscoverGenre.value == normGenre) {
                    cinemaDiscoverLoading.value = false
                }
            }
        }
    }

    fun loadFeaturedCreatorsIfNeeded() {
        if (featuredCreatorsLoaded || featuredCreatorsLoading.value) return
        if (featuredCreators.value.isEmpty()) {
            featuredCreators.value = FEATURED_CREATORS
        }
        featuredCreatorsLoading.value = true
        scope.launch {
            try {
                val loaded = ExternalDiscoveryApi.fetchFeaturedCreators()
                if (loaded.isNotEmpty()) {
                    featuredCreators.value = loaded
                    featuredCreatorsLoaded = true
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            } finally {
                featuredCreatorsLoading.value = false
            }
        }
    }

    fun searchCreatorSuggestions(rawQuery: String) {
        val q = rawQuery.trim()
        creatorSuggestJob?.cancel()
        if (q.length < 2 ||
            q.startsWith("http://", ignoreCase = true) ||
            q.startsWith("https://", ignoreCase = true) ||
            q.startsWith("peartube://", ignoreCase = true)
        ) {
            creatorSuggestions.value = emptyList()
            creatorSuggestBusy.value = false
            return
        }
        val localMatches = status.value?.discoveredSources.orEmpty()
            .filter { src ->
                src.title.contains(q, ignoreCase = true) || src.key.startsWith(q, ignoreCase = true)
            }
            .take(3)
            .map { src ->
                CreatorSuggestion(
                    id = "peartube:${src.key}",
                    name = src.title.ifBlank { "Channel ${src.key.take(8)}" },
                    handle = src.via.ifBlank { "LAN channel" },
                    subscribers = "PearTube swarm",
                    avatarUrl = "",
                    url = "peartube://channel/${src.key}",
                    source = "peartube",
                    peartubeChannel = src,
                )
            }
        creatorSuggestions.value = localMatches
        creatorSuggestBusy.value = true
        creatorSuggestJob = scope.launch {
            try {
                val remote = ExternalDiscoveryApi.searchCreatorsTypeahead(q)
                creatorSuggestions.value = (remote + localMatches).distinctBy { it.id }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            } finally {
                creatorSuggestBusy.value = false
            }
        }
    }

    fun clearCreatorSuggestions() {
        creatorSuggestJob?.cancel()
        creatorSuggestions.value = emptyList()
        creatorSuggestBusy.value = false
    }

    fun loadMusicDiscover(mood: String = musicDiscoverMood.value, query: String = musicDiscoverQuery.value) {
        val normMood = mood.trim().lowercase().ifBlank { "featured" }
        val cleanQuery = query.trim()
        musicDiscoverMood.value = normMood
        musicDiscoverQuery.value = cleanQuery
        if (cleanQuery.isEmpty()) {
            selectedSuggestedArtist.value = null
        }
        musicDiscoverJob?.cancel()
        musicDiscoverLoading.value = true
        musicDiscoverError.value = null
        val seeds = catalog.value.namedArtists()
        musicDiscoverJob = scope.launch {
            try {
                val data = ExternalDiscoveryApi.discoverMusic(
                    mood = normMood,
                    query = cleanQuery,
                    seedArtists = seeds,
                )
                musicDiscoverData.value = data
                musicDiscoverError.value = null
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                musicDiscoverError.value = e.message ?: "Could not load music suggestions."
            } finally {
                musicDiscoverLoading.value = false
            }
        }
    }

    fun exploreSuggestedArtist(artist: SuggestedArtist) {
        previewPlayer.stop()
        selectedSuggestedArtist.value = artist
        loadMusicDiscover(mood = musicDiscoverMood.value, query = artist.name)
    }

    fun clearSuggestedArtist() {
        previewPlayer.stop()
        selectedSuggestedArtist.value = null
        loadMusicDiscover(mood = musicDiscoverMood.value, query = "")
    }

    @Volatile
    var playStarted: Boolean = false

    fun defaultDeviceName(): String = Build.MODEL?.takeIf { it.isNotBlank() } ?: "Android Device"

    fun openAddDeviceSheet() {
        pairError.value = null
        showAddDeviceSheet.value = true
        if (!pairStatus.value.active) {
            startAddDevice()
        }
    }

    fun closeAddDeviceSheet() {
        showAddDeviceSheet.value = false
    }

    fun openLinkDeviceSheet(prefillCode: String = "") {
        pairError.value = null
        linkDeviceInitialCode.value = prefillCode
        showLinkDeviceSheet.value = true
    }

    /** Only the person closes the sheet this way: the close button, a swipe or the back key. */
    fun closeLinkDeviceSheet() {
        showLinkDeviceSheet.value = false
        giveUpLink()
    }

    /** The engine cannot take an invite back, so its late approval must find a newer [linkAttempt]. */
    fun giveUpLink() {
        linkAttempt++
        pairBusy.value = false
        pairStatus.value = pairStatus.value.copy(joining = null)
        pairError.value = null
    }

    /** A new attempt also takes away the open question of an older one. */
    private fun beginLink(): Int {
        pendingLocalMigration.value = null
        pairBusy.value = true
        pairError.value = null
        return ++linkAttempt
    }

    fun openLinkTvSheet() {
        linkTvController.open()
    }

    fun closeLinkTvSheet() {
        linkTvController.close()
    }

    fun retryLinkTvScan() {
        linkTvController.retryScan()
    }

    fun onLinkTvQrScanned(rawQr: String) {
        linkTvController.onQrScanned(rawQr)
    }

    fun approveLinkTv() {
        linkTvController.approve()
    }

    fun denyLinkTv(reason: String = "mismatch") {
        linkTvController.deny(reason)
    }

    fun startAddDevice(deviceName: String = defaultDeviceName(), ttlMs: Long = 300_000L) {
        if (pairBusy.value) return
        if (vaultStatus.value.configured && vaultStatus.value.locked) {
            pairError.value = "Unlock your vault before adding a device."
            showAddDeviceSheet.value = true
            return
        }
        pairBusy.value = true
        pairError.value = null
        showAddDeviceSheet.value = true
        scope.launch {
            try {
                pairStatus.value = worker.pairStart(deviceName = deviceName, ttlMs = ttlMs)
            } catch (e: Exception) {
                pairError.value = e.message ?: "Could not start pairing session."
            } finally {
                pairBusy.value = false
            }
        }
    }

    fun cancelAddDevice() {
        showAddDeviceSheet.value = false
        pairError.value = null
        scope.launch {
            runCatching { worker.pairCancel() }.onSuccess { pairStatus.value = it }
        }
    }

    fun refreshPairStatus() {
        scope.launch {
            runCatching { worker.pairStatus() }.onSuccess { pairStatus.value = it }
        }
    }

    fun approvePairing(requestId: String) {
        if (pairBusy.value) return
        pairBusy.value = true
        pairError.value = null
        scope.launch {
            try {
                val res = worker.pairApprove(requestId)
                val device = res.optString("deviceName").ifBlank { "device" }
                notice.value = "Approved & linked $device"
                showAddDeviceSheet.value = false
                runCatching { worker.pairStatus() }.onSuccess { pairStatus.value = it }
                refresh()
            } catch (e: Exception) {
                pairError.value = e.message ?: "Could not approve pairing request."
            } finally {
                pairBusy.value = false
            }
        }
    }

    fun denyPairing(requestId: String) {
        if (pairBusy.value) return
        pairBusy.value = true
        pairError.value = null
        scope.launch {
            try {
                worker.pairDeny(requestId)
                notice.value = "Pairing request denied"
                runCatching { worker.pairStatus() }.onSuccess { pairStatus.value = it }
            } catch (e: Exception) {
                pairError.value = e.message ?: "Could not deny pairing request."
            } finally {
                pairBusy.value = false
            }
        }
    }

    fun joinDeviceWithInvite(
        uriOrCode: String,
        deviceName: String = defaultDeviceName(),
        activity: FragmentActivity? = null,
    ) {
        val trimmed = uriOrCode.trim()
        if (trimmed.isEmpty() || pairBusy.value) return
        val attempt = beginLink()
        scope.launch {
            try {
                oneLink { }
                // The approval can take minutes, so the claim and the question both come after it.
                val res = worker.pairJoin(uriOrCode = trimmed, deviceName = deviceName, applyNow = false)
                if (attempt != linkAttempt) return@launch
                if (!res.paired || !res.hasSecret) {
                    pairError.value = "Pairing did not complete."
                    return@launch
                }
                val seed = res.masterSeed
                val legacyPhrase = if (seed.isBlank()) res.mnemonic else ""
                val ask = mustAsk(res.channelKey)
                if (attempt != linkAttempt) return@launch
                if (ask) {
                    pendingLocalMigration.value = PendingLocalMigration(
                        masterSeed = seed,
                        mnemonic = legacyPhrase,
                        channelKey = res.channelKey,
                        accountKey = res.accountKey,
                        inviterName = res.inviterName,
                        deviceName = deviceName,
                        localChannelKey = status.value?.channel.orEmpty(),
                        localEntryCount = localOwnPublishedEntries().size,
                    )
                    showLinkDeviceSheet.value = false
                    return@launch
                }
                applyLinkedAccount(
                    masterSeed = seed,
                    mnemonic = legacyPhrase,
                    channelKey = res.channelKey,
                    deviceName = deviceName,
                    importLocalChannelKey = null,
                    migrateLocalPersonalState = true,
                    asked = false,
                    attempt = attempt,
                    activity = activity,
                )
            } catch (e: Exception) {
                if (attempt == linkAttempt) pairError.value = e.message ?: "Could not link to that device."
            } finally {
                if (attempt == linkAttempt) pairBusy.value = false
            }
        }
    }

    fun linkWithRecoveryPhrase(
        rawMnemonic: String,
        deviceName: String = defaultDeviceName(),
        activity: FragmentActivity? = null,
    ) {
        val cleaned = rawMnemonic.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ").lowercase(Locale.ROOT)
        val wordCount = cleaned.split(' ').count { it.isNotEmpty() }
        if (wordCount != 12 && wordCount != 24) {
            pairError.value = "Enter a valid 12- or 24-word recovery phrase."
            return
        }
        if (pairBusy.value) return
        val attempt = beginLink()
        scope.launch {
            try {
                oneLink { }
                val ask = mustAsk("")
                if (attempt != linkAttempt) return@launch
                if (ask) {
                    pendingLocalMigration.value = PendingLocalMigration(
                        masterSeed = "",
                        mnemonic = cleaned,
                        channelKey = "",
                        deviceName = deviceName,
                        localChannelKey = status.value?.channel.orEmpty(),
                        localEntryCount = localOwnPublishedEntries().size,
                    )
                    showLinkDeviceSheet.value = false
                    return@launch
                }
                applyLinkedAccount(
                    masterSeed = "",
                    mnemonic = cleaned,
                    channelKey = "",
                    deviceName = deviceName,
                    importLocalChannelKey = null,
                    migrateLocalPersonalState = true,
                    asked = false,
                    attempt = attempt,
                    activity = activity,
                )
            } catch (e: Exception) {
                if (attempt == linkAttempt) pairError.value = e.message ?: "Could not link with that recovery phrase."
            } finally {
                if (attempt == linkAttempt) pairBusy.value = false
            }
        }
    }

    /** [shown] is the question that the person answered: the answer never counts for another one. */
    fun resolveLocalMigration(
        importLocalItems: Boolean,
        activity: FragmentActivity? = null,
        shown: PendingLocalMigration? = pendingLocalMigration.value,
    ) {
        val pending = shown?.takeIf { it == pendingLocalMigration.value } ?: return
        val attempt = beginLink()
        scope.launch {
            try {
                applyLinkedAccount(
                    masterSeed = pending.masterSeed,
                    mnemonic = pending.mnemonic,
                    channelKey = pending.channelKey,
                    deviceName = pending.deviceName.ifBlank { defaultDeviceName() },
                    importLocalChannelKey = pending.localChannelKey.takeIf { importLocalItems && pending.localEntryCount > 0 && it.isNotBlank() },
                    migrateLocalPersonalState = importLocalItems,
                    asked = true,
                    attempt = attempt,
                    activity = activity,
                )
            } catch (e: Exception) {
                if (attempt == linkAttempt) error.value = e.message ?: "Could not complete device linking."
            } finally {
                if (attempt == linkAttempt) pairBusy.value = false
            }
        }
    }

    fun dismissLocalMigration() {
        pendingLocalMigration.value = null
    }

    /**
     * Whether a link must ask first. What is not loaded counts as held: a locked vault, or follows without an answer.
     * A "no" stays until the person says "yes", so each later link asks again.
     */
    private suspend fun holdsLocalItems(): Boolean = vaultStatus.value.locked || linkAnswer.declined || linkAnswer.openLink != null ||
        settings.value.sources.isNotEmpty() || settings.value.networkItems().isNotEmpty() ||
        watchHistory.value.isNotEmpty() || visitedShelves.value.isNotEmpty() || musicState.value.hasQueue ||
        soulseekSettings.value.username.isNotBlank() || discoverCreators.value.isNotEmpty() ||
        runCatching { loopbackApi.listDiscoverCreators().getOrThrow().isNotEmpty() }.getOrDefault(true)

    /** Only a link back to this phone's own channel, blank when not known, goes on without the question. */
    private suspend fun mustAsk(channelKey: String): Boolean = (localOwnPublishedEntries().isNotEmpty() || holdsLocalItems()) &&
        (channelKey.isBlank() || channelKey != status.value?.channel || linkAnswer.declined)

    private fun localOwnPublishedEntries(): List<Entry> {
        val ownChannel = status.value?.channel.orEmpty()
        return entries.value.filter { entry ->
            entry.local && (ownChannel.isEmpty() || entry.source == ownChannel || !entry.key.startsWith("channel:"))
        }
    }

    private suspend fun startEngine(next: Settings, linking: Boolean = linkLock.isLocked) {
        val link = linkAnswer.openLink.takeIf { !linking }
        worker.start(next)
        undoFailedLink(link)
    }

    /**
     * When the account of before [link] is still open, the link did not happen: its declined follows and the former
     * answer come back. Only for an engine that has just started or unlocked: a claim saves the new seed while the old
     * account stays open, and the status still names the old channel. Without the account of before, the engine's saved
     * identity must be that of the channel of before.
     */
    private suspend fun undoFailedLink(link: JSONObject?) {
        if (link == null) return
        val account = link.getString("account")
        val isBefore = runCatching {
            if (account.isNotBlank()) worker.accountSyncStatus().accountKey == account
            else worker.ensureVault().getString("channelKey") == link.getString("tracker")
        }.getOrDefault(false)
        if (!isBefore || linkAnswer.openLink !== link) return
        val follows = link.getJSONArray("follows").let { list -> List(list.length()) { SourceSpec.from(list.getJSONObject(it)) } }
        fun Settings.undone() =
            copy(tracker = link.getString("tracker"), sources = (sources + follows).distinctBy { it.key.lowercase(Locale.ROOT) })
        Settings.load(dataDir).undone().save(dataDir)
        settings.value = settings.value.undone()
        linkAnswer.undoLink()
        startEngine(settings.value, linking = false)
    }

    /**
     * Runs [link] after the link that already runs, and undoes it when it fails. The wait has a limit, because an engine
     * that never answers would hold the lock for ever. The running link is not cut off: its claim may still arrive.
     */
    private suspend fun oneLink(link: suspend () -> Unit) {
        val free = withTimeoutOrNull(60_000L) { linkLock.withLock { } }
        check(free != null && linkLock.tryLock()) { "Another link is still running. Wait, or restart the app. Then link again." }
        val result = runCatching { link() }
        if (result.isFailure && linkAnswer.openLink != null) runCatching { startEngine(settings.value, linking = false) }
        linkLock.unlock()
        result.getOrThrow()
    }

    private suspend fun applyLinkedAccount(
        masterSeed: String,
        mnemonic: String,
        channelKey: String,
        deviceName: String,
        importLocalChannelKey: String?,
        migrateLocalPersonalState: Boolean,
        asked: Boolean,
        attempt: Int,
        activity: FragmentActivity?,
    ) = oneLink {
        // Another link or a new entry can come between the decision not to ask and this lock.
        check(asked || !mustAsk(channelKey)) { "This phone changed while you were linking. Link again." }
        if (attempt != linkAttempt) return@oneLink
        val localSourcesSnapshot = settings.value.sources
        val localWatchSnapshot = watchHistory.value
        val localCreatorsSnapshot = discoverCreators.value
        val localShelvesSnapshot = visitedShelves.value
        val localSoulseekSnapshot = soulseekSettings.value

        // Saved before the first account call, so that a start after a kill knows the answer. The engine sends the
        // follows that it starts with, so declined ones leave the settings and stay in the answer file. A move of the
        // plain files that already runs ends first: its next writes would go to the new account.
        vaultMove.withLock {
            val plain = Settings.load(dataDir)
            val held = settings.value.networkItems() + musicState.value.queue.map { it.key }
            val account = runCatching { worker.accountSyncStatus().accountKey }.getOrDefault("")
            // Without the account of before, a link that fails could not give the follows back.
            check(migrateLocalPersonalState || account.isNotBlank()) {
                "Could not read this phone's account. If the vault is locked, unlock it. If not, restart the app. Then link again."
            }
            if (attempt != linkAttempt) return@oneLink
            linkAnswer.save(migrateLocalPersonalState, plain, held, account)
            if (!migrateLocalPersonalState) {
                plain.copy(sources = emptyList()).save(dataDir)
                settings.value = settings.value.copy(sources = emptyList())
            }
        }

        val initialClaim = runCatching {
            worker.claimDevice(masterSeed = masterSeed, mnemonic = mnemonic, alias = deviceName)
        }.getOrNull()
        var resolvedChannel = channelKey.ifBlank { initialClaim?.channel.orEmpty() }
        val baseSettings = settings.value
        var updatedSources = if (migrateLocalPersonalState) {
            baseSettings.sources.filterNot { it.key == resolvedChannel || it.key == importLocalChannelKey }
        } else {
            emptyList()
        }

        // Never store `mnemonic` in Settings or settings.json — pass masterSeed/mnemonic transiently to worker only.
        var nextSettings = baseSettings.copy(
            tracker = resolvedChannel,
            mnemonic = "",
            sources = updatedSources,
        )

        var claim = initialClaim
        val needsReopen = initialClaim == null || initialClaim.reopenNeeded ||
            (resolvedChannel.isNotBlank() && status.value?.channel != resolvedChannel)
        if (needsReopen) {
            if (masterSeed.isNotBlank()) {
                val started = worker.start(nextSettings, masterSeed = masterSeed)
                if (resolvedChannel.isBlank() && started.channel.isNotBlank()) {
                    resolvedChannel = started.channel
                    nextSettings = nextSettings.copy(tracker = resolvedChannel)
                    worker.start(nextSettings, masterSeed = masterSeed)
                }
                runCatching { worker.claimDevice(masterSeed = masterSeed, alias = deviceName) }.onSuccess { claim = it }
            } else {
                val started = worker.start(nextSettings.copy(mnemonic = mnemonic))
                if (resolvedChannel.isBlank() && started.channel.isNotBlank()) {
                    resolvedChannel = started.channel
                    nextSettings = nextSettings.copy(tracker = resolvedChannel)
                    worker.start(nextSettings.copy(mnemonic = mnemonic))
                }
                runCatching { worker.claimDevice(mnemonic = mnemonic, alias = deviceName) }.onSuccess { claim = it }
            }
        }
        saveSettingsToDisk(nextSettings)
        settings.value = nextSettings
        // A claim names the channel of its words. The engine's saved identity must have that channel, and its account
        // must be the open one. Anything else keeps the note, and the next start can still undo the link.
        val identity = runCatching { worker.ensureVault() }.getOrNull()
        val opened = runCatching { worker.accountSyncStatus().accountKey }.getOrDefault("")
        check(opened.isNotBlank() && opened == identity?.optString("accountKey") && claim?.channel == identity?.optString("channelKey")) {
            "Could not confirm the linked account. Restart the app, then link again."
        }
        linkAnswer.finishLink()
        markOnboardingCompleted()

        if (importLocalChannelKey != null && importLocalChannelKey != resolvedChannel) {
            runCatching { worker.migrateLocalLibrary() }
        }

        if (migrateLocalPersonalState && !vaultStatus.value.locked) {
            migrateLocalStateToAccount(
                sources = localSourcesSnapshot.filterNot { it.key == resolvedChannel || it.key == importLocalChannelKey },
                watch = localWatchSnapshot,
                creators = localCreatorsSnapshot,
                shelves = localShelvesSnapshot,
                soulseek = localSoulseekSnapshot,
            )
        }

        val liveVault = runCatching { worker.vaultStatus() }.getOrNull()
        if (liveVault != null) updateVaultStatus(liveVault)
        if (liveVault?.configured == true && !liveVault.locked) migrateAndScrubPlaintextPersonalFiles()

        refresh()
        syncFromAccount()
        showLinkDeviceSheet.value = false
        linkDeviceInitialCode.value = ""
        notice.value = "Linked to account"
    }

    private suspend fun migrateLocalStateToAccount(
        sources: List<SourceSpec>,
        watch: Map<String, WatchProgress>,
        creators: List<DiscoverCreator>,
        shelves: List<VisitedShelf>,
        soulseek: SoulseekPeerSettings,
        networkPrefs: AccountNetworkPrefs? = null,
    ): Set<String> {
        val now = System.currentTimeMillis()
        val items = LinkedHashMap<String, JSONObject>()
        for (src in sources) {
            if (src.key.isBlank()) continue
            items[sourceAccountKey(src.key)] = JSONObject()
                .put("key", src.key.lowercase(Locale.ROOT))
                .put("kind", src.kind.ifBlank { "channel" })
                .put("alias", src.alias)
                .put("addedAt", now)
        }
        for ((key, prog) in watch) {
            items["watch:$key"] = JSONObject()
                .put("key", prog.entryKey)
                .put("id", prog.id)
                .put("positionMs", prog.positionMs)
                .put("durationMs", prog.durationMs)
                .put("updatedAt", prog.updatedAt)
        }
        for (creator in creators) {
            if (creator.id.isBlank() || creator.source.isBlank()) continue
            val accountKey = DiscoverAccountKeyLogic.canonicalKey(creator.source, creator.id, creator.channelId)
            if (accountKey.isBlank()) continue
            items[accountKey] = DiscoverAccountKeyLogic.buildAccountPayload(
                source = creator.source,
                id = creator.id,
                name = creator.name,
                url = creator.url,
                handle = creator.handle,
                channelId = creator.channelId,
                followedAt = creator.followedAt,
                nowMs = now,
            )
        }
        for (shelf in shelves) {
            if (shelf.peer.isBlank()) continue
            items[shelfAccountKey(shelf.peer)] = JSONObject()
                .put("peer", shelf.peer)
                .put("label", shelf.peer)
                .put("folderCount", shelf.folderCount)
                .put("visitedAt", shelf.visitedAt)
        }
        if (soulseek.username.isNotBlank()) {
            items["soulseek:config"] = AccountSoulseekConfig(
                username = soulseek.username,
                password = "",
                server = "",
                sharePublicMusic = soulseek.sharePublicMusic,
            ).toJson()
        }
        if (networkPrefs != null) items[NETWORK_PREFS_KEY] = networkPrefs.toJson()
        return moveToAccount(
            items,
            accountKey = { worker.accountSyncStatus().accountKey },
            records = worker::accountRecords,
            put = worker::accountPut,
        )
    }

    private fun pushAccountPut(key: String, value: JSONObject) {
        if (applyingRemoteSync) return
        // A refused write is sealed again only for the account that sent it (Worker.vaultSealPending).
        val owner = vaultStatus.value.sealPublicKey
        scope.launch {
            runCatching { worker.accountPut(key, value) }.onSuccess { res ->
                if (res.optBoolean("queued", false)) {
                    val pending = res.optInt("pendingCount", -1)
                    if (pending >= 0) {
                        vaultStatus.value = vaultStatus.value.copy(pendingCount = pending)
                    }
                }
            }.onFailure {
                if (vaultStatus.value.configured) {
                    runCatching {
                        worker.vaultSealPending(
                            JSONObject()
                                .put("type", "put")
                                .put("key", key)
                                .put("value", value),
                            owner,
                        )
                    }.onSuccess { pending ->
                        if (pending >= 0) {
                            vaultStatus.value = vaultStatus.value.copy(pendingCount = pending)
                        }
                    }
                }
            }
        }
    }

    private fun pushAccountDelete(key: String) {
        if (applyingRemoteSync) return
        // A refused delete is sealed again only for the account that sent it (Worker.vaultSealPending).
        val owner = vaultStatus.value.sealPublicKey
        scope.launch {
            runCatching { worker.accountDelete(key) }.onSuccess { res ->
                if (res.optBoolean("queued", false)) {
                    val pending = res.optInt("pendingCount", -1)
                    if (pending >= 0) {
                        vaultStatus.value = vaultStatus.value.copy(pendingCount = pending)
                    }
                }
            }.onFailure {
                if (vaultStatus.value.configured) {
                    runCatching {
                        worker.vaultSealPending(
                            JSONObject()
                                .put("type", "del")
                                .put("key", key),
                            owner,
                        )
                    }.onSuccess { pending ->
                        if (pending >= 0) {
                            vaultStatus.value = vaultStatus.value.copy(pendingCount = pending)
                        }
                    }
                }
            }
        }
    }

    private fun syncSettingsDiffToAccount(prev: Settings, next: Settings) {
        if (applyingRemoteSync) return
        if (vaultStatus.value.configured && vaultStatus.value.locked) return
        val prevByKey = prev.sources.associateBy { it.key.lowercase(Locale.ROOT) }
        val nextByKey = next.sources.associateBy { it.key.lowercase(Locale.ROOT) }
        val now = System.currentTimeMillis()
        for ((key, spec) in nextByKey) {
            if (prevByKey[key] != spec) {
                pushAccountPut(
                    "source:$key",
                    JSONObject()
                        .put("key", key)
                        .put("kind", spec.kind.ifBlank { "channel" })
                        .put("alias", spec.alias)
                        .put("addedAt", now),
                )
            }
        }
        for (removedKey in prevByKey.keys - nextByKey.keys) {
            pushAccountDelete("source:$removedKey")
        }
        if (prev.privateRouting != next.privateRouting ||
            prev.relayThrough != next.relayThrough ||
            prev.bootstrap != next.bootstrap
        ) {
            // The record holds every network setting, so also those of before a declined link.
            if (linkAnswer.holdsBack(next.networkItems())) return
            pushAccountPut(
                "prefs:network",
                AccountNetworkPrefs(
                    privateRouting = next.privateRouting,
                    relayThrough = next.relayThrough,
                    bootstrap = next.bootstrap,
                    updatedAt = now,
                ).toJson(),
            )
        }
    }

    private fun syncMusicStateToAccount(snapshot: MusicState) {
        if (applyingRemoteSync) return
        if (!snapshot.hasQueue && !snapshot.finished) return
        val currentTrackKey = snapshot.currentTrack?.key.orEmpty()
        if (currentTrackKey.isBlank() && !snapshot.finished) return
        val now = System.currentTimeMillis()
        val trackChanged = currentTrackKey != lastMusicSyncTrackKey
        if (!trackChanged && !snapshot.finished && snapshot.playing && now - lastMusicSyncAt < 10_000L) return
        if (linkAnswer.holdsBack(snapshot.queue.map { it.key })) return
        lastMusicSyncAt = now
        lastMusicSyncTrackKey = currentTrackKey
        val queueKeys = snapshot.queue.map { it.key }.take(500)
        val order = if (snapshot.queue.size <= 500) {
            snapshot.order
        } else {
            emptyList()
        }
        val payload = AccountMusicState(
            trackKey = currentTrackKey,
            queueKeys = queueKeys,
            order = order,
            index = snapshot.index.coerceAtLeast(0),
            positionMs = snapshot.positionMs.coerceAtLeast(0L),
            sourceLabel = snapshot.sourceLabel,
            shuffle = snapshot.shuffle,
            repeatMode = snapshot.repeat.name.lowercase(Locale.ROOT),
            pausedForVideo = snapshot.pausedForVideo,
            finished = snapshot.finished,
            updatedAt = if (snapshot.updatedAt > 0L) snapshot.updatedAt else now,
        ).toJson()
        pushAccountPut("music:state", payload)
    }

    private fun buildAccountLocalSnapshot(): JSONObject {
        val curSettings = settings.value
        val ownChannel = status.value?.channel?.takeIf { it.isNotBlank() } ?: curSettings.tracker
        val sourcesArr = JSONArray().apply {
            curSettings.sources.forEach { put(it.toJson()) }
        }
        val watchObj = JSONObject().apply {
            for ((k, prog) in watchHistory.value) {
                put(k, prog.accountJson())
            }
        }
        val ms = musicState.value
        val musicObj = JSONObject().put("updatedAt", ms.updatedAt)
        val creatorsArr = JSONArray().apply {
            discoverCreators.value.forEach { c ->
                put(
                    JSONObject()
                        .put("source", c.source)
                        .put("id", c.id)
                        .put("url", c.url)
                        .put("name", c.name)
                        .put("handle", c.handle),
                )
            }
        }
        val appliedAccessArr = JSONArray().apply {
            appliedAccessKeyIds.forEach { put(it) }
        }
        val slsk = soulseekSettings.value
        val slskObj = JSONObject()
            .put("username", slsk.username)
            .put("passwordSet", slsk.passwordSet)
            .put("sharePublicMusic", slsk.sharePublicMusic)
        val shelvesArr = JSONArray().apply {
            visitedShelves.value.forEach { s ->
                put(
                    JSONObject()
                        .put("peer", s.peer)
                        .put("label", s.peer)
                        .put("visitedAt", s.visitedAt)
                        .put("folderCount", s.folderCount),
                )
            }
        }
        val netObj = JSONObject()
            .put("privateRouting", curSettings.privateRouting)
            .put("relayThrough", JSONArray(curSettings.relayThrough))
            .put("bootstrap", JSONArray(curSettings.bootstrap))

        return JSONObject()
            .put("ownChannel", ownChannel.lowercase(Locale.ROOT))
            .put("trackerKey", curSettings.tracker.lowercase(Locale.ROOT))
            .put("sources", sourcesArr)
            .put("watchHistory", watchObj)
            .put("musicState", musicObj)
            .put("musicUpdatedAt", ms.updatedAt)
            .put("musicPlaying", ms.playing)
            .put("discoverCreators", creatorsArr)
            .put("appliedAccessKeyIds", appliedAccessArr)
            .put("soulseek", slskObj)
            .put("visitedShelves", shelvesArr)
            .put("networkPrefs", netObj)
    }

    suspend fun syncFromAccount(unlockVaultKey: String? = null) {
        runCatching { worker.accountSyncStatus() }.onSuccess { accountSyncStatus.value = it }
        if (vaultStatus.value.locked || pendingVaultLock) return
        val localSnapshot = buildAccountLocalSnapshot()
        val plan = runCatching { worker.accountMergePlan(localSnapshot) }.getOrNull() ?: return
        applyingRemoteSync = true
        try {
            applyRemoteSourcesPlan(plan.sources)
            applyRemoteWatchHistoryPlan(plan.watchHistory)
            plan.musicState.apply?.let { music.applyRemoteState(it, entries.value) }
            applyRemoteDiscoverCreatorsPlan(plan.discoverCreators)
            applyRemoteAccessKeysPlan(plan.accessKeys)
            plan.soulseek.apply?.let { mergeRemoteSoulseek(it) }
            if (plan.visitedShelves.changed) {
                visitedShelves.value = plan.visitedShelves.list
                persistVisitedShelves(plan.visitedShelves.list)
            }
            plan.networkPrefs.apply?.let { mergeRemoteNetworkPrefs(it, unlockVaultKey = unlockVaultKey) }
        } finally {
            applyingRemoteSync = false
        }
        // Album art parses URLs and writes a file per record, which held the main thread for seconds. It pushes
        // nothing back to the account, so it also needs no place in the window that holds back pushes.
        withContext(albumArtIo) { mergeRemoteAlbumArt(plan.albumArt) }
    }

    private suspend fun applyRemoteSourcesPlan(plan: AccountSourcesMergePlan) {
        if (plan.add.isEmpty() && plan.updateAlias.isEmpty() && plan.remove.isEmpty()) return
        val cur = settings.value
        val existingByKey = cur.sources.associateBy { it.key.lowercase(Locale.ROOT) }.toMutableMap()
        var changed = false
        for (src in plan.add) {
            val k = src.key.lowercase(Locale.ROOT)
            if (k.isBlank()) continue
            val clean = src.copy(key = k, kind = src.kind.ifBlank { "channel" })
            if (existingByKey[k] != clean) {
                existingByKey[k] = clean
                changed = true
            }
        }
        for (upd in plan.updateAlias) {
            val k = upd.key.lowercase(Locale.ROOT)
            val existing = existingByKey[k] ?: continue
            if (upd.alias.isNotBlank() && existing.alias != upd.alias) {
                existingByKey[k] = existing.copy(alias = upd.alias)
                changed = true
            }
        }
        for (remKey in plan.remove) {
            if (existingByKey.remove(remKey.lowercase(Locale.ROOT)) != null) {
                changed = true
            }
        }
        if (changed) {
            val next = cur.copy(sources = existingByKey.values.toList())
            runCatching { saveSettingsToDisk(next) }
            settings.value = next
            markOnboardingCompleted()
            for (added in plan.add) {
                val k = added.key.lowercase(Locale.ROOT)
                if (k.isBlank()) continue
                val querySuffix = if (added.alias.isNotBlank()) {
                    "?name=${URLEncoder.encode(added.alias, "UTF-8")}"
                } else {
                    ""
                }
                runCatching { worker.openUri("peartube://channel/$k$querySuffix") }
            }
            if (plan.remove.isNotEmpty()) {
                starts.trySend(next)
            } else {
                refreshes.trySend(Unit)
            }
        }
    }

    private fun applyRemoteWatchHistoryPlan(plan: AccountWatchMergePlan) {
        if (plan.put.isEmpty() && plan.remove.isEmpty()) return
        val current = watchHistory.value.toMutableMap()
        var changed = false
        for (remoteProg in plan.put) {
            // The account carries the resume point only; the local furthest position stays.
            val prog = remoteProg.copy(
                furthestMs = maxOf(
                    remoteProg.furthestMs,
                    current[remoteProg.entryKey]?.furthestMs ?: 0L,
                    furthestStore.current()?.get(remoteProg.entryKey) ?: 0L,
                ),
            )
            if (current[prog.entryKey] != prog) {
                current[prog.entryKey] = prog
                changed = true
            }
        }
        for (remKey in plan.remove) {
            if (current.remove(remKey) != null) {
                changed = true
            }
        }
        if (changed) {
            watchHistory.value = current
            if (!(vaultStatus.value.configured && vaultStatus.value.locked)) {
                historyWrites.trySend(SealedSnapshot(current, historyWhole))
            }
        }
    }

    private suspend fun applyRemoteDiscoverCreatorsPlan(plan: AccountDiscoverMergePlan) {
        if ((plan.follow.isEmpty() && plan.remove.isEmpty()) || status.value?.apiUrl.isNullOrBlank()) return
        var anyChanged = false
        for (creator in plan.follow) {
            val target = creator.url.ifBlank { creator.id }
            if (target.isBlank()) continue
            val resolvedChannelId = DiscoverAccountKeyLogic.resolveChannelId(
                source = creator.source,
                id = creator.id,
                channelId = creator.channelId,
            )
            loopbackApi.followDiscoverCreator(
                url = target,
                source = creator.source.ifBlank { null },
                name = creator.name.ifBlank { null },
                channelId = resolvedChannelId.ifBlank { null },
                handle = creator.handle.ifBlank { null },
            ).onSuccess { res ->
                discoverCreators.value = res.creators
                discoverCreatorsLoaded.value = true
                anyChanged = true
            }
        }
        for (rem in plan.remove) {
            val matchedId = discoverCreators.value.firstOrNull {
                (rem.id.isNotBlank() && (it.id == rem.id || it.channelId == rem.id)) ||
                    (rem.url.isNotBlank() && it.url.equals(rem.url, ignoreCase = true))
            }?.id ?: rem.id
            if (matchedId.isBlank()) continue
            loopbackApi.unfollowDiscoverCreator(matchedId).onSuccess { res ->
                discoverCreators.value = res.creators
                discoverCreatorsLoaded.value = true
                anyChanged = true
            }
        }
        if (anyChanged && currentRoom.value == Room.Creators && discoverActiveTopic.value == null) {
            loadDiscoverFeed(refresh = false)
        }
    }

    private suspend fun applyRemoteAccessKeysPlan(plan: AccountAccessKeysMergePlan) {
        for (item in plan.add) {
            if (item.passUri.isBlank()) continue
            runCatching { worker.openUri(item.passUri) }.onSuccess {
                appliedAccessKeyIds.add(item.id)
                refreshes.trySend(Unit)
            }
        }
        for (removedId in plan.remove) {
            appliedAccessKeyIds.remove(removedId.lowercase(Locale.ROOT))
        }
    }

    private suspend fun mergeRemoteSoulseek(remote: AccountSoulseekConfig) {
        if (status.value?.apiUrl.isNullOrBlank() || remote.username.isBlank()) return
        val cur = soulseekSettings.value
        val needsUpdate = cur.username != remote.username ||
            cur.sharePublicMusic != remote.sharePublicMusic ||
            (!cur.passwordSet && remote.password.isNotEmpty())
        if (!needsUpdate) return
        loopbackApi.updateSoulseekSettings(
            username = remote.username,
            password = remote.password.takeIf { it.isNotEmpty() },
            sharePublicMusic = remote.sharePublicMusic,
        ).onSuccess { updated ->
            soulseekSettings.value = updated
            refreshPlugins()
        }
    }

    private fun syncAlbumArtToAccount(artist: String, album: String, artUrl: String) {
        val cleanUrl = artUrl.trim()
        if (!cleanUrl.startsWith("https://", ignoreCase = true) || !ExternalImageCache.isAllowedUrl(cleanUrl)) return
        val syncKey = ExternalDiscoveryApi.albumArtSyncKey(artist, album) ?: return
        if (syncedAlbumArtUrls[syncKey] == cleanUrl) return
        syncedAlbumArtUrls[syncKey] = cleanUrl
        pushAccountPut(
            syncKey,
            JSONObject().apply {
                put("artist", artist.trim())
                put("album", album.trim())
                put("url", cleanUrl)
                put("updatedAt", System.currentTimeMillis())
            },
        )
    }

    private fun mergeRemoteAlbumArt(remoteArt: Map<String, JSONObject>) {
        if (remoteArt.isEmpty()) return
        for ((rawKey, obj) in remoteArt) {
            val url = obj.optString("url").trim()
            val artist = obj.optString("artist").trim()
            val album = obj.optString("album").trim()
            // Every merge plan lists every record: write only the ones that are new or changed since the last merge.
            val record = "$artist\n$album\n$url"
            if (mergedRemoteAlbumArt.put(rawKey, record) == record) continue
            if (!url.startsWith("https://", ignoreCase = true) || !ExternalImageCache.isAllowedUrl(url)) continue
            val syncKey = ExternalDiscoveryApi.albumArtSyncKey(artist, album) ?: "art:${rawKey.trim()}"
            syncedAlbumArtUrls[syncKey] = url
            if (album.isEmpty()) continue
            // An art file that did not reach the disk leaves its record unmerged, so the next sync writes it again.
            if (!ExternalDiscoveryApi.rememberAlbumArtUrl(artist, album, url, notifySync = false)) {
                mergedRemoteAlbumArt.remove(rawKey, record)
            }
        }
    }

    private suspend fun mergeRemoteNetworkPrefs(prefs: AccountNetworkPrefs, unlockVaultKey: String? = null) {
        val cur = settings.value
        if (cur.privateRouting == prefs.privateRouting &&
            cur.relayThrough == prefs.relayThrough &&
            cur.bootstrap == prefs.bootstrap
        ) {
            return
        }
        // Explicitly preserve hardware-local cacheMaxGb and lanDiscovery.
        val next = cur.copy(
            privateRouting = prefs.privateRouting,
            relayThrough = prefs.relayThrough,
            bootstrap = prefs.bootstrap,
        )
        settings.value = next
        syncLocalMetaConfig()
        runCatching { saveSettingsToDisk(next) }
        if (!vaultStatus.value.configured) {
            starts.trySend(next)
        } else if (!unlockVaultKey.isNullOrBlank()) {
            // Restart in place while keeping the vault unlocked using the transient VMK from this unlock.
            runCatching { worker.start(next, vaultKey = unlockVaultKey) }.onSuccess {
                refresh()
            }
        }
    }

    fun loadExternalConfig() {
        scope.launch {
            externalConfigBusy.value = true
            externalConfigError.value = null
            val res = loopbackApi.getExternalConfig()
            res.onSuccess { cfg ->
                externalConfig.value = cfg
            }.onFailure { err ->
                if (externalConfig.value == null) {
                    externalConfigError.value = err.message ?: "Could not load external streaming configuration."
                }
            }
            externalConfigBusy.value = false
        }
    }

    fun updateExternalConfig(
        patch: JSONObject,
        successMessage: String? = "Streaming settings saved.",
    ) {
        scope.launch {
            externalConfigBusy.value = true
            externalConfigError.value = null
            externalConfigMessage.value = null
            val res = loopbackApi.updateExternalConfig(patch)
            res.onSuccess { cfg ->
                externalConfig.value = cfg
                if (!successMessage.isNullOrBlank()) {
                    externalConfigMessage.value = successMessage
                    notice.value = successMessage
                }
            }.onFailure { err ->
                val msg = err.message ?: "Could not update streaming settings."
                externalConfigError.value = msg
                notice.value = msg
            }
            externalConfigBusy.value = false
        }
    }

    fun testExternalTarget(
        targetKey: String,
        kind: String,
        id: String? = null,
        config: JSONObject? = null,
    ) {
        scope.launch {
            externalTestBusy.value = true
            externalTestResult.value = null
            externalConfigError.value = null
            val res = loopbackApi.testExternalTarget(kind = kind, id = id, config = config)
            res.onSuccess { outcome ->
                externalTestResult.value = targetKey to outcome
            }.onFailure { err ->
                val msg = err.message ?: "Connection test failed."
                externalTestResult.value = targetKey to ExternalTestResult(ok = false, detail = msg)
            }
            externalTestBusy.value = false
        }
    }

    fun playEntryOrCascade(
        entry: Entry,
        tile: LibraryTile? = null,
        fallbackImdb: String? = null,
        startPositionMs: Long? = null,
        preserveQueue: Boolean = false,
        preserveMode: Boolean = false,
    ) {
        val heldLocally = entry.local || (entry.size > 0L && entry.cachedBytes >= entry.size)
        if (heldLocally && !entry.locked) {
            playEntry(
                entry = entry,
                startPositionMs = startPositionMs,
                preserveQueue = preserveQueue,
                preserveMode = preserveMode,
            )
            return
        }
        val imdb = tile?.imdb?.takeIf { it.isNotBlank() }
            ?: fallbackImdb?.takeIf { it.isNotBlank() }
            ?: extractImdbId(entry.id)
        val isSeries = tile?.kind == LibraryKind.Series || entry.isEpisode
        val isMovieOrSeries = tile?.kind == LibraryKind.Movie || isSeries || !imdb.isNullOrBlank()
        if (!isMovieOrSeries) {
            playEntry(
                entry = entry,
                startPositionMs = startPositionMs,
                preserveQueue = preserveQueue,
                preserveMode = preserveMode,
            )
            return
        }
        val cleanTitle = tile?.title?.takeIf { it.isNotBlank() }
            ?: entry.baseTitle.takeIf { it.isNotBlank() }
            ?: entry.title
        val yearInt = (tile?.year ?: entry.year)?.take(4)?.toIntOrNull()
        val canonicalId = when {
            !imdb.isNullOrBlank() && entry.season != null && entry.episode != null ->
                "imdb:$imdb:s%02de%02d".format(Locale.ROOT, entry.season, entry.episode)
            !imdb.isNullOrBlank() -> "imdb:$imdb"
            else -> entry.id
        }
        playAnyTitle(
            id = canonicalId,
            imdbId = imdb.orEmpty(),
            type = if (isSeries) "series" else "movie",
            title = cleanTitle,
            year = yearInt,
            season = entry.season,
            episode = entry.episode,
            preserveQueue = preserveQueue,
            preserveMode = preserveMode,
        )
    }

    fun openSourcesForEntry(
        entry: Entry,
        tile: LibraryTile? = null,
        fallbackImdb: String? = null,
    ) {
        val imdb = tile?.imdb?.takeIf { it.isNotBlank() }
            ?: fallbackImdb?.takeIf { it.isNotBlank() }
            ?: extractImdbId(entry.id)
        val isSeries = tile?.kind == LibraryKind.Series || entry.isEpisode
        val cleanTitle = tile?.title?.takeIf { it.isNotBlank() }
            ?: entry.baseTitle.takeIf { it.isNotBlank() }
            ?: entry.title
        val yearInt = (tile?.year ?: entry.year)?.take(4)?.toIntOrNull()
        val canonicalId = when {
            !imdb.isNullOrBlank() && entry.season != null && entry.episode != null ->
                "imdb:$imdb:s%02de%02d".format(Locale.ROOT, entry.season, entry.episode)
            !imdb.isNullOrBlank() -> "imdb:$imdb"
            else -> entry.id
        }
        openSourcesPicker(
            id = canonicalId,
            imdbId = imdb.orEmpty(),
            type = if (isSeries) "series" else "movie",
            title = cleanTitle,
            year = yearInt,
            season = entry.season,
            episode = entry.episode,
        )
    }

    fun openSourcesForTitle(
        tile: LibraryTile,
        primaryEntry: Entry? = null,
        fallbackImdb: String? = null,
    ) {
        if (primaryEntry != null) {
            openSourcesForEntry(primaryEntry, tile = tile, fallbackImdb = fallbackImdb)
            return
        }
        val imdb = tile.imdb?.takeIf { it.isNotBlank() } ?: fallbackImdb?.takeIf { it.isNotBlank() }
        val isSeries = tile.kind == LibraryKind.Series
        val season = if (isSeries) 1 else null
        val episode = if (isSeries) 1 else null
        val canonicalId = when {
            !imdb.isNullOrBlank() && isSeries -> "imdb:$imdb:s01e01"
            !imdb.isNullOrBlank() -> "imdb:$imdb"
            else -> ""
        }
        openSourcesPicker(
            id = canonicalId,
            imdbId = imdb.orEmpty(),
            type = if (isSeries) "series" else "movie",
            title = tile.title,
            year = tile.year?.take(4)?.toIntOrNull(),
            season = season,
            episode = episode,
        )
    }

    fun openCinemaDetail(item: CinemaDiscoverItem) {
        peekTarget.value = null
        val cleanImdb = BecauseYouWatchedLogic.normalizeImdbId(item.imdbId)
        synchronized(cinemaDetailStack) {
            val top = cinemaDetailStack.lastOrNull()
            val topImdb = top?.let { BecauseYouWatchedLogic.normalizeImdbId(it.imdbId) }.orEmpty()
            val isDuplicate = top != null && (
                (cleanImdb.isNotEmpty() && topImdb == cleanImdb) ||
                    (cleanImdb.isEmpty() && top.imdbId == item.imdbId && top.title == item.title)
                )
            if (isDuplicate) {
                cinemaDetailStack[cinemaDetailStack.lastIndex] = item
            } else {
                cinemaDetailStack.addLast(item)
                while (cinemaDetailStack.size > 24) {
                    cinemaDetailStack.removeFirst()
                }
            }
            cinemaDetailItem.value = cinemaDetailStack.lastOrNull()
        }
    }

    fun closeCinemaDetail() {
        synchronized(cinemaDetailStack) {
            if (cinemaDetailStack.isNotEmpty()) {
                cinemaDetailStack.removeLast()
            }
            cinemaDetailItem.value = cinemaDetailStack.lastOrNull()
        }
    }

    fun clearCinemaDetailStack() {
        synchronized(cinemaDetailStack) {
            cinemaDetailStack.clear()
            cinemaDetailItem.value = null
        }
    }

    suspend fun loadSimilarTitles(
        imdbId: String,
        mediaType: String,
        title: String,
        genres: List<String>,
        year: Int?,
    ): List<CatalogBrowseItem> {
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) return emptyList()
        val normType = if (mediaType.trim().equals("series", ignoreCase = true)) "series" else "movie"
        val normImdb = BecauseYouWatchedLogic.normalizeImdbId(imdbId)
        val normTitle = title.trim().lowercase(Locale.ROOT)
        if (normImdb.isEmpty() && normTitle.isEmpty()) return emptyList()
        val cacheKey = "$normType:${normImdb.ifEmpty { "title:$normTitle" }}"
        val genreKey = genres.mapNotNull { SimilarTitlesLogic.normalizeGenre(it) }
            .distinct()
            .take(2)
            .joinToString("|")
        synchronized(similarCacheLock) {
            val cached = similarTitlesCache[cacheKey]
            if (cached != null && (cached.genreKey == genreKey || (genreKey.isEmpty() && cached.items.isNotEmpty()))) {
                return cached.items
            }
        }
        return try {
            // null: engine not reached; then the fallback list must not be pinned either.
            var engineProvisional: Boolean? = null
            if (normImdb.isNotEmpty()) {
                val engine = loopbackApi.getSimilarCatalog(
                    imdbId = normImdb,
                    type = normType,
                    limit = 18,
                ).getOrNull()
                engineProvisional = engine?.provisional
                val engineItems = engine?.items.orEmpty()
                if (engineItems.isNotEmpty()) {
                    if (SimilarTitlesLogic.canPinSimilar(hasImdb = true, engineProvisional = engineProvisional)) {
                        synchronized(similarCacheLock) {
                            similarTitlesCache[cacheKey] = SimilarCacheEntry(genreKey = genreKey, items = engineItems)
                        }
                    }
                    return engineItems
                }
            }
            val specs = SimilarTitlesLogic.buildQuerySpecs(normType, genres)
            val candidates = coroutineScope {
                specs.map { spec ->
                    async {
                        val cachedPage = synchronized(similarCacheLock) { similarBrowseCache[spec] }
                        if (cachedPage != null) {
                            cachedPage
                        } else {
                            val items = loopbackApi.browseCatalog(
                                type = spec.type,
                                list = spec.list,
                                genre = spec.genre,
                            ).getOrNull()?.items.orEmpty()
                            if (items.isNotEmpty()) {
                                synchronized(similarCacheLock) { similarBrowseCache[spec] = items }
                            }
                            items
                        }
                    }
                }.flatMap { it.await() }
            }
            val ranked = withContext(Dispatchers.Default) {
                SimilarTitlesLogic.rankSimilar(
                    targetImdbId = normImdb.ifEmpty { imdbId },
                    targetTitle = title,
                    targetType = normType,
                    targetGenres = genres,
                    targetYear = year,
                    candidates = candidates,
                    sessionSeed = catalogSessionSeed,
                )
            }
            if (ranked.isNotEmpty() &&
                SimilarTitlesLogic.canPinSimilar(hasImdb = normImdb.isNotEmpty(), engineProvisional = engineProvisional)
            ) {
                synchronized(similarCacheLock) {
                    similarTitlesCache[cacheKey] = SimilarCacheEntry(genreKey = genreKey, items = ranked)
                }
            }
            ranked
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            emptyList()
        }
    }

    fun castAnyTitle(
        id: String = "",
        imdbId: String = "",
        type: String = "movie",
        title: String = "",
        year: Int? = null,
        season: Int? = null,
        episode: Int? = null,
    ) {
        externalPlayJob?.cancel()
        val displayTitle = when {
            season != null && episode != null ->
                "$title S%02dE%02d".format(Locale.ROOT, season, episode)
            else -> title
        }
        val target = ExternalCastTarget(
            id = id,
            imdbId = imdbId,
            type = type,
            title = title,
            year = year,
            season = season,
            episode = episode,
        )
        pendingCast.value = PendingCast(
            entryKey = "",
            title = displayTitle,
            startPositionMs = 0L,
            streamUrl = "",
            id = id,
            externalTarget = target,
        )
        chromecastError.value = null
        chromecastStatusText.value = null
        showTvsDialog.value = true
        discoverChromecasts(force = false)
        refreshChromecastStatus()
        startCastPresearch(target)
    }

    fun playAnyTitle(
        id: String = "",
        imdbId: String = "",
        type: String = "movie",
        title: String = "",
        year: Int? = null,
        season: Int? = null,
        episode: Int? = null,
        query: String = "",
        preferExternal: Boolean = false,
        preserveQueue: Boolean = false,
        preserveMode: Boolean = false,
    ) {
        if (!preserveQueue) {
            clearVideoQueueInternal()
        }
        externalPlayJob?.cancel()
        externalPlayBusy.value = true
        externalPlayJob = scope.launch {
            try {
                val res = loopbackApi.playExternalTitle(
                    id = id,
                    imdbId = imdbId,
                    type = type,
                    title = title,
                    year = year,
                    season = season,
                    episode = episode,
                    query = query,
                    preferExternal = preferExternal,
                )
                res.onSuccess { playResult ->
                    launchExternalPlayResult(
                        result = playResult,
                        fallbackId = id,
                        fallbackImdbId = imdbId,
                        fallbackTitle = title,
                        fallbackYear = year,
                        mediaType = type,
                        season = season,
                        episode = episode,
                        preserveQueue = preserveQueue,
                        preserveMode = preserveMode,
                    )
                }.onFailure { err ->
                    val msg = err.message ?: "Could not find a playable stream."
                    notice.value = msg
                    // Open Sources picker on failure so the user can inspect releases or configure providers.
                    openSourcesPicker(
                        id = id,
                        imdbId = imdbId,
                        type = type,
                        title = title,
                        year = year,
                        season = season,
                        episode = episode,
                        query = query,
                    )
                }
            } finally {
                externalPlayBusy.value = false
            }
        }
    }

    fun openSourcesPicker(
        id: String = "",
        imdbId: String = "",
        type: String = "movie",
        title: String = "",
        year: Int? = null,
        season: Int? = null,
        episode: Int? = null,
        query: String = "",
    ) {
        val target = ExternalSourcesTarget(
            id = id.trim(),
            imdbId = imdbId.trim(),
            type = type.trim().lowercase(Locale.ROOT).ifBlank { "movie" },
            title = title.trim(),
            year = year,
            season = season,
            episode = episode,
            query = query.trim(),
        )
        externalSearchState.value = ExternalSearchState(
            target = target,
            busy = true,
            result = null,
            error = null,
        )
        runExternalSourcesSearch(target)
    }

    fun refreshSourcesPicker() {
        val target = externalSearchState.value.target ?: return
        externalSearchState.value = externalSearchState.value.copy(busy = true, error = null)
        runExternalSourcesSearch(target)
    }

    fun closeSourcesPicker() {
        externalSourcesJob?.cancel()
        externalSourcesJob = null
        externalSearchState.value = ExternalSearchState()
    }

    private fun runExternalSourcesSearch(target: ExternalSourcesTarget) {
        externalSourcesJob?.cancel()
        externalSourcesJob = scope.launch {
            val res = loopbackApi.searchExternalStreams(
                id = target.id,
                imdbId = target.imdbId,
                type = target.type,
                title = target.title,
                year = target.year,
                season = target.season,
                episode = target.episode,
                query = target.query,
            )
            if (externalSearchState.value.target != target) return@launch
            res.onSuccess { searchResult ->
                externalSearchState.value = externalSearchState.value.copy(
                    busy = false,
                    result = searchResult,
                    error = null,
                )
            }.onFailure { err ->
                externalSearchState.value = externalSearchState.value.copy(
                    busy = false,
                    error = err.message ?: "Could not search streams.",
                )
            }
        }
    }

    fun playExternalCandidate(candidate: ExternalCandidate, usePickerTarget: Boolean = true) {
        val target = if (usePickerTarget) externalSearchState.value.target else null
        val siblingCandidates = if (usePickerTarget) {
            externalSearchState.value.result?.candidates.orEmpty()
        } else {
            unifiedExternalSearch.value.result?.candidates.orEmpty()
        }
        externalPlayJob?.cancel()
        externalPlayBusy.value = true
        if (usePickerTarget) {
            externalSearchState.value = externalSearchState.value.copy(
                resolvingCandidateId = candidate.id,
                error = null,
            )
        } else {
            unifiedExternalSearch.value = unifiedExternalSearch.value.copy(
                resolvingCandidateId = candidate.id,
                error = null,
            )
        }
        externalPlayJob = scope.launch {
            try {
                val res = loopbackApi.resolveExternalCandidate(candidate.id)
                res.onSuccess { playResult ->
                    if (usePickerTarget) {
                        externalSearchState.value = externalSearchState.value.copy(resolvingCandidateId = null)
                        closeSourcesPicker()
                    } else {
                        unifiedExternalSearch.value = unifiedExternalSearch.value.copy(resolvingCandidateId = null)
                    }
                    val keepQueue = _videoQueue.value.hasQueue && _videoQueue.value.currentItem?.let { cur ->
                        val t = target ?: return@let true
                        val tImdb = t.imdbId.trim().removePrefix("imdb:").substringBefore(':')
                        val cImdb = cur.imdbId.trim().removePrefix("imdb:").substringBefore(':')
                        tImdb.isNotEmpty() && tImdb.equals(cImdb, ignoreCase = true) &&
                            cur.season == t.season && cur.episode == t.episode
                    } == true
                    if (!keepQueue) {
                        clearVideoQueueInternal()
                    }
                    launchExternalPlayResult(
                        result = playResult,
                        fallbackId = target?.id.orEmpty(),
                        fallbackImdbId = target?.imdbId.orEmpty(),
                        fallbackTitle = target?.title.orEmpty().ifBlank { candidate.displayTitle },
                        fallbackYear = target?.year,
                        mediaType = target?.type.orEmpty().ifBlank { if (target?.season != null) "series" else "movie" },
                        season = target?.season,
                        episode = target?.episode,
                        preserveQueue = keepQueue,
                        extraCandidates = siblingCandidates,
                    )
                }.onFailure { err ->
                    val msg = err.message ?: "Could not resolve this release."
                    if (usePickerTarget) {
                        externalSearchState.value = externalSearchState.value.copy(
                            resolvingCandidateId = null,
                            error = msg,
                        )
                    } else {
                        unifiedExternalSearch.value = unifiedExternalSearch.value.copy(
                            resolvingCandidateId = null,
                            error = msg,
                        )
                    }
                    notice.value = msg
                }
            } finally {
                if (externalSearchState.value.resolvingCandidateId == candidate.id) {
                    externalSearchState.value = externalSearchState.value.copy(resolvingCandidateId = null)
                }
                if (unifiedExternalSearch.value.resolvingCandidateId == candidate.id) {
                    unifiedExternalSearch.value = unifiedExternalSearch.value.copy(resolvingCandidateId = null)
                }
                externalPlayBusy.value = false
            }
        }
    }

    fun playExternalGlobalHit(hit: ExternalGlobalHit, usePickerTarget: Boolean = true) {
        val magnet = hit.magnetUrl.trim()
        if (magnet.isEmpty()) return
        if (usePickerTarget) {
            closeSourcesPicker()
        }
        openUriOrKey(magnet)
    }

    fun saveActiveExternalStream(target: String? = null) {
        val active = activeExternalPlayback.value ?: return
        if (!active.canSaveToPearTube || externalSaveBusy.value) return
        externalSaveBusy.value = true
        scope.launch {
            try {
                if (active.discoverUrl.isNotBlank()) {
                    val acquireRes = loopbackApi.acquire(
                        id = normalizeAcquireId(
                            active.id,
                            active.title,
                            active.discoverCreatorName,
                            active.discoverUrl,
                            audio = false,
                        ),
                        title = active.title.ifBlank { active.discoverUrl },
                        url = active.discoverUrl,
                        page = true,
                        audio = false,
                    )
                    acquireRes.onSuccess { job ->
                        // The page and the player of this video follow the save by its job, as after Save video
                        // on the page: the page shows In library only when the job is done, and the player offers
                        // Save again when the job fails.
                        active.discoverWatch?.let { watch ->
                            val key = externalSaveKey(watch.id.ifBlank { watch.webpageUrl.trim() }, audioOnly = false)
                            externalSaves.value = externalSaves.value.requested(key)
                                .submitted(key, job, after = jobLists.next)
                        }
                        recordSubmittedJob(job)
                        notice.value = "Saving \"${active.title}\" to PearTube…"
                    }.onFailure { err ->
                        notice.value = err.message ?: "Could not save video."
                    }
                    return@launch
                }
                val isLocalTorrent = active.provider.equals("bittorrent", ignoreCase = true)
                val resolvedTarget = target ?: if (active.homeRelayConfigured && !isLocalTorrent) "relay" else "local"
                val res = loopbackApi.saveExternalStream(
                    token = active.token,
                    id = active.id,
                    title = active.title,
                    year = active.year,
                    target = resolvedTarget,
                )
                res.onSuccess { saved ->
                    if (activeExternalPlayback.value?.token == active.token) {
                        activeExternalPlayback.value = active.copy(
                            saved = true,
                            savedTarget = saved.target,
                        )
                    }
                    val destination = if (saved.target == "relay") "Home Relay" else "PearTube"
                    notice.value = "Saving \"${saved.title.ifBlank { active.title }}\" to $destination."
                    refreshAcquireJobs()
                }.onFailure { err ->
                    notice.value = err.message ?: "Could not save stream."
                }
            } finally {
                externalSaveBusy.value = false
            }
        }
    }

    fun saveExternalCandidate(
        candidate: ExternalCandidate,
        target: String? = null,
        usePickerTarget: Boolean = true,
    ) {
        val pickerTarget = if (usePickerTarget) externalSearchState.value.target else null
        if (usePickerTarget) {
            if (externalSearchState.value.savingCandidateId != null) return
            externalSearchState.value = externalSearchState.value.copy(
                savingCandidateId = candidate.id,
                error = null,
            )
        } else {
            if (unifiedExternalSearch.value.savingCandidateId != null) return
            unifiedExternalSearch.value = unifiedExternalSearch.value.copy(
                savingCandidateId = candidate.id,
                error = null,
            )
        }
        scope.launch {
            try {
                val homeConfigured = if (usePickerTarget) {
                    externalSearchState.value.result?.homeRelayConfigured == true
                } else {
                    unifiedExternalSearch.value.result?.homeRelayConfigured == true ||
                        externalConfig.value?.capabilities?.homeRelayConfigured == true
                }
                val debridCount = externalConfig.value?.capabilities?.debridCount ?: 0
                val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) && !candidate.cached && debridCount == 0
                val resolvedTarget = target ?: if (homeConfigured && !localTorrentOnly) "relay" else "local"
                val canonicalId = buildCanonicalExternalId(
                    id = pickerTarget?.id.orEmpty(),
                    imdbId = pickerTarget?.imdbId.orEmpty(),
                    season = pickerTarget?.season,
                    episode = pickerTarget?.episode,
                )
                val res = loopbackApi.saveExternalStream(
                    candidateId = candidate.id,
                    id = canonicalId,
                    title = pickerTarget?.title.orEmpty().ifBlank { candidate.displayTitle },
                    year = pickerTarget?.year,
                    target = resolvedTarget,
                )
                res.onSuccess { saved ->
                    val destination = if (saved.target == "relay") "Home Relay" else "PearTube"
                    notice.value = "Queued \"${saved.title.ifBlank { candidate.displayTitle }}\" for $destination."
                    refreshAcquireJobs()
                }.onFailure { err ->
                    val msg = err.message ?: "Could not queue release."
                    if (usePickerTarget) {
                        externalSearchState.value = externalSearchState.value.copy(error = msg)
                    } else {
                        unifiedExternalSearch.value = unifiedExternalSearch.value.copy(error = msg)
                    }
                    notice.value = msg
                }
            } finally {
                if (externalSearchState.value.savingCandidateId == candidate.id) {
                    externalSearchState.value = externalSearchState.value.copy(savingCandidateId = null)
                }
                if (unifiedExternalSearch.value.savingCandidateId == candidate.id) {
                    unifiedExternalSearch.value = unifiedExternalSearch.value.copy(savingCandidateId = null)
                }
            }
        }
    }

    fun searchExternalCatalog(rawQuery: String) {
        val q = rawQuery.trim()
        catalogSearchJob?.cancel()
        val seq = ++catalogSearchSeq
        if (q.length < 2 || isSearchLink(q) || q.startsWith("@")) {
            catalogSearchRequests.clear()
            catalogSearch.value = CatalogSearchState()
            return
        }
        val previous = catalogSearch.value
        catalogSearch.value = if (previous.query == q) {
            previous.copy(busy = true, error = null, note = null)
        } else {
            CatalogSearchState(query = q, busy = true)
        }
        catalogSearchJob = scope.launch {
            try {
                // Movies and series show as each answers; neither waits for the other past the limit.
                searchCatalogProgressively(catalogSearchRequests, q, catalogSearchLimitMs) { outcome, _ ->
                    if (seq != catalogSearchSeq) return@searchCatalogProgressively
                    // A refresh keeps the titles of the half that has not answered yet.
                    val shown = catalogSearch.value
                    catalogSearch.value = CatalogSearchState(
                        query = q,
                        busy = outcome.searching,
                        movies = if (outcome.moviesPending) shown.movies else outcome.movies,
                        series = if (outcome.seriesPending) shown.series else outcome.series,
                        error = outcome.error.takeUnless { outcome.searching },
                        note = outcome.note,
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (seq == catalogSearchSeq) {
                    catalogSearch.value = catalogSearch.value.copy(
                        busy = false,
                        error = e.message,
                        note = null,
                    )
                }
            }
        }
    }

    fun markVideoPlaybackHealthy(playbackId: Long) {
        if (activeVideo.value?.playbackId != playbackId) return
        if (p2pRetryAttempt != 0) p2pRetryAttempt = 0
        val ext = activeExternalPlayback.value
        if (ext != null && ext.retryAttempt != 0) {
            activeExternalPlayback.value = ext.copy(retryAttempt = 0)
        }
        if (videoRecovery.value.active || videoRecovery.value.exhausted) {
            videoRecovery.value = VideoRecoveryState()
        }
    }

    fun openSourcesForActiveExternal() {
        val ext = activeExternalPlayback.value ?: return
        val baseTitle = ext.title.replace(Regex("\\s+S\\d{2}E\\d{2}$", RegexOption.IGNORE_CASE), "").trim()
        minimizeVideo()
        openSourcesPicker(
            id = ext.id,
            imdbId = ext.imdbId,
            type = ext.mediaType.ifBlank { if (ext.season != null) "series" else "movie" },
            title = baseTitle.ifBlank { ext.title },
            year = ext.year,
            season = ext.season,
            episode = ext.episode,
        )
    }

    fun recoverActiveVideo(
        entry: Entry,
        playbackId: Long,
        errorText: String,
        resumePositionMs: Long,
        manualRetry: Boolean = false,
    ) {
        if (activeVideo.value?.playbackId != playbackId) return
        if (videoRecovery.value.active && !manualRetry) return
        videoRecoveryJob?.cancel()

        val initialExt = activeExternalPlayback.value
        val isExternal = entry.sourceKind == "external" && initialExt != null
        var currentExt = if (manualRetry && initialExt != null) {
            initialExt.copy(retryAttempt = 0, fallbackAttempt = 0)
        } else {
            initialExt
        }
        if (manualRetry) {
            p2pRetryAttempt = 0
            if (currentExt != null) activeExternalPlayback.value = currentExt
        }

        val effectiveError = if (manualRetry) "Manual connection retry" else errorText
        val isBufferingStall = !manualRetry && classifyPlaybackError(effectiveError) == PlaybackFailureKind.BufferingStall
        videoRecoveryJob = scope.launch {
            try {
                var exhausted = false
                while (!exhausted) {
                    if (activeVideo.value?.playbackId != playbackId) return@launch
                    val ext = currentExt
                    val action = nextStreamRecoveryAction(
                        error = effectiveError,
                        isExternal = isExternal && ext != null,
                        retryAttempt = if (ext != null) ext.retryAttempt else p2pRetryAttempt,
                        fallbackAttempt = ext?.fallbackAttempt ?: 0,
                        fallbackCandidates = ext?.fallbackCandidates.orEmpty(),
                        triedCandidateIds = ext?.triedCandidateIds.orEmpty(),
                        searchedForFallbacks = ext?.searchedForFallbacks ?: true,
                        hasSearchTarget = ext?.hasSearchTarget ?: false,
                        stalledProvider = if (isBufferingStall) ext?.provider.orEmpty() else "",
                        stalledSizeBytes = if (isBufferingStall) ext?.currentSizeBytes ?: 0L else 0L,
                    )
                    when (action) {
                        is StreamRecoveryAction.RetryCurrent -> {
                            videoRecovery.value = VideoRecoveryState(
                                active = true,
                                statusText = "Reconnecting stream (${action.attempt}/${action.maxAttempts})…",
                            )
                            if (!manualRetry && action.delayMs > 0L) {
                                delay(action.delayMs)
                            }
                            if (activeVideo.value?.playbackId != playbackId) return@launch
                            var retryEntry = entry
                            var refreshedExt = ext
                            if (ext != null && ext.token.isNotBlank()) {
                                val refreshed = loopbackApi.refreshExternalStream(ext.token).getOrNull()
                                val nextUrl = refreshed?.playbackUrl.orEmpty()
                                if (nextUrl.isNotBlank()) {
                                    retryEntry = entry.copy(streamUrl = nextUrl)
                                }
                            } else if (ext != null && ext.isDiscoverVideo) {
                                val refreshedWatch = loopbackApi.discoverWatch(
                                    url = ext.discoverUrl,
                                    source = ext.discoverSource,
                                    quality = ext.selectedQualityId,
                                ).getOrNull()
                                val resolved = refreshedWatch?.let {
                                    resolveExternalVideoSelection(it, ext.selectedQualityId)
                                }
                                if (resolved != null) {
                                    retryEntry = resolved.first
                                    refreshedExt = resolved.second.copy(
                                        retryAttempt = ext.retryAttempt,
                                        fallbackAttempt = ext.fallbackAttempt,
                                    )
                                }
                            }
                            if (activeVideo.value?.playbackId != playbackId) return@launch
                            val updatedExt = refreshedExt?.copy(retryAttempt = action.attempt)
                            if (ext == null) p2pRetryAttempt = action.attempt
                            videoRecovery.value = VideoRecoveryState()
                            openVideo(
                                entry = retryEntry,
                                startPositionMs = resumePositionMs.takeIf { it > 0L },
                                externalPlayback = updatedExt,
                                preserveMode = true,
                                isRecovery = true,
                            )
                            return@launch
                        }

                        is StreamRecoveryAction.FetchMoreCandidates -> {
                            if (ext == null) {
                                exhausted = true
                                continue
                            }
                            videoRecovery.value = VideoRecoveryState(
                                active = true,
                                statusText = "Finding alternate sources…",
                            )
                            val baseTitle = ext.title.replace(Regex("\\s+S\\d{2}E\\d{2}$", RegexOption.IGNORE_CASE), "").trim()
                            val searchRes = loopbackApi.searchExternalStreams(
                                id = ext.id,
                                imdbId = ext.imdbId,
                                type = ext.mediaType.ifBlank { if (ext.season != null) "series" else "movie" },
                                title = baseTitle.ifBlank { ext.title },
                                year = ext.year,
                                season = ext.season,
                                episode = ext.episode,
                            )
                            if (activeVideo.value?.playbackId != playbackId) return@launch
                            val fetched = searchRes.getOrNull()?.candidates.orEmpty()
                                .filterNot { it.rejected || it.id.isBlank() }
                            val updated = ext.copy(
                                fallbackCandidates = (ext.fallbackCandidates + fetched).distinctBy { it.id },
                                searchedForFallbacks = true,
                            )
                            currentExt = updated
                            activeExternalPlayback.value = updated
                        }

                        is StreamRecoveryAction.FallbackCandidate -> {
                            if (ext == null) {
                                exhausted = true
                                continue
                            }
                            val nextCand = action.candidate
                            videoRecovery.value = VideoRecoveryState(
                                active = true,
                                statusText = if (isBufferingStall) {
                                    "Stream buffering — switching to a faster source (${action.fallbackIndex}/${action.maxFallbacks})…"
                                } else {
                                    "Switching to another source (${action.fallbackIndex}/${action.maxFallbacks})…"
                                },
                            )
                            val updatedTried = ext.triedCandidateIds + nextCand.id
                            val remaining = ext.fallbackCandidates.filterNot { it.id == nextCand.id }
                            val resolved = loopbackApi.resolveExternalCandidate(
                                candidateId = nextCand.id,
                                avoidProvider = if (isBufferingStall) ext.provider else "",
                            )
                            if (activeVideo.value?.playbackId != playbackId) return@launch
                            val playResult = resolved.getOrNull()
                            if (playResult != null && (playResult.isPearTube || playResult.playbackUrl.isNotBlank())) {
                                videoRecovery.value = VideoRecoveryState()
                                val providerLabel = DebridProviderType.labelFor(
                                    playResult.provider.ifBlank { nextCand.indexers.firstOrNull().orEmpty().ifBlank { "external" } },
                                )
                                notice.value = if (isBufferingStall) {
                                    "Switched to faster stream ($providerLabel)."
                                } else {
                                    "Switched to alternate stream ($providerLabel)."
                                }
                                launchExternalPlayResult(
                                    result = playResult,
                                    fallbackId = ext.id,
                                    fallbackImdbId = ext.imdbId,
                                    fallbackTitle = ext.title,
                                    fallbackYear = ext.year,
                                    mediaType = ext.mediaType,
                                    season = ext.season,
                                    episode = ext.episode,
                                    preserveQueue = _videoQueue.value.hasQueue,
                                    extraCandidates = remaining,
                                    triedCandidateIds = updatedTried,
                                    fallbackAttempt = action.fallbackIndex,
                                    searchedForFallbacks = ext.searchedForFallbacks,
                                    startPositionMs = resumePositionMs.takeIf { it > 0L },
                                    preserveMode = true,
                                    isRecovery = true,
                                )
                                return@launch
                            }
                            val afterMiss = ext.copy(
                                fallbackCandidates = remaining,
                                triedCandidateIds = updatedTried,
                                fallbackAttempt = action.fallbackIndex,
                            )
                            currentExt = afterMiss
                            activeExternalPlayback.value = afterMiss
                        }

                        is StreamRecoveryAction.Exhausted -> {
                            exhausted = true
                        }
                    }
                }
                if (activeVideo.value?.playbackId == playbackId) {
                    videoRecovery.value = VideoRecoveryState(active = false, statusText = "", exhausted = true)
                    if (isBufferingStall) {
                        notice.value = "No faster alternate source available; continuing current stream."
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (activeVideo.value?.playbackId == playbackId) {
                    videoRecovery.value = VideoRecoveryState(active = false, statusText = "", exhausted = true)
                    if (isBufferingStall) {
                        notice.value = "No faster alternate source available; continuing current stream."
                    }
                }
            }
        }
    }

    private fun launchExternalPlayResult(
        result: ExternalPlayResult,
        fallbackId: String,
        fallbackImdbId: String,
        fallbackTitle: String,
        fallbackYear: Int?,
        mediaType: String = "movie",
        season: Int?,
        episode: Int?,
        preserveQueue: Boolean = false,
        extraCandidates: List<ExternalCandidate> = emptyList(),
        triedCandidateIds: Set<String> = emptySet(),
        fallbackAttempt: Int = 0,
        searchedForFallbacks: Boolean = false,
        startPositionMs: Long? = null,
        preserveMode: Boolean = false,
        isRecovery: Boolean = false,
    ) {
        if (result.isPearTube) {
            val ptEntry = result.entry
            if (ptEntry != null && isPlayableEntryTarget(ptEntry.key, ptEntry.streamUrl, ptEntry.locked, ptEntry.sourceKind)) {
                activeExternalPlayback.value = null
                playEntry(ptEntry, preserveQueue = preserveQueue, preserveMode = preserveMode)
                return
            }
        }
        val streamUrl = result.playbackUrl
        if (streamUrl.isEmpty()) {
            notice.value = "Resolved release did not include a playable stream URL."
            return
        }
        val canonicalId = buildCanonicalExternalId(
            id = fallbackId,
            imdbId = fallbackImdbId,
            season = season,
            episode = episode,
        )
        val cleanTitle = buildString {
            val base = fallbackTitle.trim().ifBlank { result.candidate?.displayTitle.orEmpty() }.ifBlank { result.filename }.ifBlank { "Stream" }
            append(base)
            if (season != null && episode != null) {
                val tag = "S%02dE%02d".format(Locale.ROOT, season, episode)
                if (!base.contains(tag, ignoreCase = true)) {
                    append(" ")
                    append(tag)
                }
            }
        }
        val effectiveToken = result.token.ifBlank { result.streamToken }
        val tokenKey = effectiveToken.ifBlank { ExternalImageCache.sha256Hex(streamUrl).take(16) }
        val currentCandId = result.candidate?.id.orEmpty().trim()
        val allTried = buildSet {
            addAll(triedCandidateIds)
            if (currentCandId.isNotEmpty()) add(currentCandId)
        }
        val fallbackPool = (result.candidates + extraCandidates)
            .asSequence()
            .filter { !it.rejected && it.id.isNotBlank() && it.id !in allTried }
            .distinctBy { it.id }
            .toList()
        val entry = Entry(
            key = "ext-stream:$tokenKey",
            id = canonicalId.ifBlank { "ext:$tokenKey" },
            title = cleanTitle,
            size = result.sizeBytes,
            sha256 = "",
            local = false,
            streamUrl = streamUrl,
            source = result.provider.ifBlank { "external" },
            sourceKind = "external",
            season = season,
            episode = episode,
            baseTitle = fallbackTitle.trim().ifBlank { cleanTitle },
            year = fallbackYear?.toString(),
        )
        val session = ActiveExternalPlayback(
            token = effectiveToken,
            id = canonicalId,
            title = cleanTitle,
            year = fallbackYear,
            provider = result.provider,
            canSaveToPearTube = (result.canSaveToPearTube || result.canSave) && effectiveToken.isNotBlank(),
            homeRelayConfigured = result.homeRelayConfigured,
            imdbId = fallbackImdbId.trim(),
            mediaType = mediaType.trim().lowercase(Locale.ROOT).ifBlank { if (season != null) "series" else "movie" },
            season = season,
            episode = episode,
            currentCandidateId = currentCandId,
            currentSizeBytes = result.sizeBytes.takeIf { it > 0L } ?: result.candidate?.sizeBytes ?: 0L,
            fallbackCandidates = fallbackPool,
            triedCandidateIds = allTried,
            searchedForFallbacks = searchedForFallbacks,
            retryAttempt = 0,
            fallbackAttempt = fallbackAttempt,
        )
        if (!isRecovery) {
            recordCatalogStreamWatch(
                canonicalId = canonicalId,
                imdbId = fallbackImdbId,
                title = fallbackTitle.trim().ifBlank { cleanTitle },
                year = fallbackYear,
                mediaType = session.mediaType,
                season = season,
                episode = episode,
                source = result.provider,
                positionMs = startPositionMs ?: 0L,
            )
        }
        if (!isRecovery && !preserveMode) {
            val receiver = cast.value.session?.receiverId ?: selectedCastReceiver.value?.id
            if (receiver != null && entry.streamUrl.isNotBlank()) {
                castEntryToReceiver(receiver, entry, startPositionMs ?: 0L)
                return
            }
        }
        openVideo(
            entry = entry,
            startPositionMs = startPositionMs,
            externalPlayback = session,
            preserveMode = preserveMode,
            isRecovery = isRecovery,
        )
        val parsedSe = if (season != null && episode != null) {
            season to episode
        } else {
            VideoQueueLogic.parseSeasonEpisodeFromTitle(fallbackTitle)
                ?: VideoQueueLogic.parseSeasonEpisodeFromTitle(result.filename)
                ?: result.candidate?.displayTitle?.let(VideoQueueLogic::parseSeasonEpisodeFromTitle)
        }
        val effSeason = parsedSe?.first
        val effEpisode = parsedSe?.second
        if (!isRecovery && effSeason != null && effEpisode != null) {
            val resolvedImdb = fallbackImdbId.trim().ifBlank { extractImdbId(canonicalId).orEmpty() }
            val resolvedShowTitle = VideoQueueLogic.stripEpisodeSuffix(fallbackTitle.trim().ifBlank { cleanTitle })
            seedFallbackNextEpisodeIfNeeded(
                imdbId = resolvedImdb,
                showTitle = resolvedShowTitle,
                year = fallbackYear,
                season = effSeason,
                episode = effEpisode,
                currentEntry = entry,
            )
            if (resolvedImdb.isNotBlank() && (_videoQueue.value.items.size <= 2 || !_videoQueue.value.hasNext)) {
                ensureSeriesQueueInBackground(
                    imdbId = resolvedImdb,
                    showTitle = resolvedShowTitle,
                    year = fallbackYear,
                    season = effSeason,
                    episode = effEpisode,
                )
            }
        }
    }

    private fun buildCanonicalExternalId(
        id: String,
        imdbId: String,
        season: Int?,
        episode: Int?,
    ): String {
        val cleanId = id.trim()
        val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
        val base = when {
            cleanId.startsWith("imdb:", ignoreCase = true) -> cleanId
            cleanImdb.startsWith("tt", ignoreCase = true) -> "imdb:$cleanImdb"
            cleanId.isNotEmpty() -> cleanId
            else -> ""
        }
        if (base.isEmpty()) return ""
        return if (season != null && episode != null && !base.contains(":s", ignoreCase = true)) {
            "$base:s%02de%02d".format(Locale.ROOT, season, episode)
        } else {
            base
        }
    }

    // ---- Curated Catalog Shelves, Genre Filtering, Shelf Browse & Recently Watched ----

    private val isP2pOnlyMetadata: Boolean
        get() = settings.value.p2pOnlyMetadata || _metaSourcesState.value.p2pOnlyMetadata

    private fun catalogShelvesBlockedByPrivacy(): Boolean {
        val hasP2pMetaSources = _metaSourcesState.value.sources.isNotEmpty() || settings.value.metaSources.isNotEmpty()
        if (settings.value.privateRouting && !hasP2pMetaSources) return true
        if (isP2pOnlyMetadata && !hasP2pMetaSources) return true
        return false
    }

    private fun resetCatalogShelvesForPrivacy() {
        homeCatalogShelvesJob?.cancel()
        watchMovieShelvesJob?.cancel()
        watchSeriesShelvesJob?.cancel()
        becauseYouWatchedJob?.cancel()
        watchCatalogGridJob?.cancel()
        watchCatalogGridMoreJob?.cancel()
        catalogShelfBrowseJob?.cancel()
        catalogShelfBrowseMoreJob?.cancel()
        _homeCatalogShelves.value = emptyList()
        _watchMovieShelves.value = emptyList()
        _watchSeriesShelves.value = emptyList()
        _becauseYouWatchedShelves.value = emptyList()
        _watchCatalogGridItems.value = emptyList()
        _watchCatalogGridBusy.value = false
        _watchCatalogGridLoadingMore.value = false
        creatorsShelvesJob?.cancel()
        creatorsShelfResults.value = emptyMap()
        creatorsShelvesLoading.value = false
        creatorsShelvesError.value = null
        creatorsShelvesLoadedAtMs = 0L
    }

    private fun loadRecentWatchesFromDisk(): List<RecentWatchEntry> = runCatching {
        if (!File(dataDir, "recent-watches.json").exists()) return emptyList()
        val raw = recentWatchesFile.openRead().bufferedReader().use { it.readText() }
        RecentWatchStoreLogic.fromJsonString(raw)
    }.getOrDefault(emptyList())

    private fun saveRecentWatchesToDisk(items: List<RecentWatchEntry>) {
        var stream: java.io.FileOutputStream? = null
        try {
            stream = recentWatchesFile.startWrite()
            stream.write(RecentWatchStoreLogic.toJsonString(items).toByteArray(Charsets.UTF_8))
            recentWatchesFile.finishWrite(stream)
        } catch (_: Exception) {
            stream?.let(recentWatchesFile::failWrite)
        }
    }

    private fun persistRecentWatchesAsync(items: List<RecentWatchEntry>) {
        if (vaultStatus.value.configured && vaultStatus.value.locked) return
        recentWatchWrites.trySend(SealedSnapshot(items, recentWatchesWhole))
    }

    private fun lookupCachedCatalogMetadata(normImdb: String): Triple<List<String>, String, String> {
        if (normImdb.isEmpty()) return Triple(emptyList(), "", "")
        val detail = cinemaDetailItem.value
        if (detail != null && BecauseYouWatchedLogic.normalizeImdbId(detail.imdbId) == normImdb) {
            return Triple(detail.genres, detail.backdropUrl, detail.posterUrl)
        }
        val pools = listOf(
            _homeCatalogShelves.value.flatMap { it.items },
            _watchMovieShelves.value.flatMap { it.items },
            _watchSeriesShelves.value.flatMap { it.items },
            _becauseYouWatchedShelves.value.flatMap { it.items },
            _watchCatalogGridItems.value,
            _catalogShelfBrowse.value.items,
            catalogSearch.value.allItems,
        )
        for (pool in pools) {
            val hit = pool.firstOrNull { BecauseYouWatchedLogic.normalizeImdbId(it.imdbId) == normImdb }
            if (hit != null) {
                return Triple(hit.genres, hit.backdrop, hit.poster)
            }
        }
        val discoverPool = cinemaDiscoverData.value?.let { it.movies + it.series }.orEmpty()
        val discHit = discoverPool.firstOrNull { BecauseYouWatchedLogic.normalizeImdbId(it.imdbId) == normImdb }
        if (discHit != null) {
            return Triple(discHit.genres, discHit.backdropUrl, discHit.posterUrl)
        }
        return Triple(emptyList(), "", "")
    }

    private fun upsertRecentWatchEntry(entry: RecentWatchEntry, persistNow: Boolean = true) {
        if (vaultStatus.value.configured && vaultStatus.value.locked) return
        val prevBywIds = _becauseYouWatchedShelves.value.map { it.id }
        val updated = RecentWatchStoreLogic.upsert(_recentWatches.value, entry)
        _recentWatches.value = updated
        if (persistNow) {
            lastRecentWatchPersistAt = System.currentTimeMillis()
            persistRecentWatchesAsync(updated)
        }
        val normImdb = BecauseYouWatchedLogic.normalizeImdbId(entry.imdbId)
        val mergedEntry = updated.firstOrNull { it.id == entry.id }
        if (normImdb.isNotEmpty() && mergedEntry != null) {
            if (mergedEntry.genres.isEmpty()) {
                lazyEnrichGenresForImdb(normImdb, mergedEntry.mediaType)
            } else {
                val desiredIds = buildBecauseYouWatchedSpecs(updated).map { it.id }
                if (desiredIds != prevBywIds) {
                    refreshBecauseYouWatchedShelves(force = true)
                }
            }
        }
    }

    private fun recordLocalVideoWatch(entry: Entry, positionMs: Long, durationMs: Long) {
        val tile = catalog.value.videos.firstOrNull { t -> t.items.any { it.entry.key == entry.key } }
        val rawImdb = tile?.imdb?.takeIf { it.isNotBlank() } ?: extractImdbId(entry.id).orEmpty()
        val normImdb = BecauseYouWatchedLogic.normalizeImdbId(rawImdb)
        val mediaType = when {
            tile?.kind == LibraryKind.Series || entry.season != null || entry.episode != null -> "series"
            tile?.kind == LibraryKind.Clip -> "clip"
            else -> "movie"
        }
        val watchId = when {
            normImdb.isNotEmpty() -> "imdb:$normImdb"
            tile != null -> "lib:${tile.key}"
            else -> "lib:${entry.key}"
        }
        val baseTitle = BecauseYouWatchedLogic.stripEpisodeSuffix(
            tile?.title?.ifBlank { entry.baseTitle }?.ifBlank { entry.title }
                ?: entry.baseTitle.ifBlank { entry.title },
        )
        val subtitle = when {
            entry.season != null && entry.episode != null -> "S%02dE%02d".format(Locale.ROOT, entry.season, entry.episode)
            !tile?.year.isNullOrBlank() -> tile?.year.orEmpty()
            !entry.year.isNullOrBlank() -> entry.year.orEmpty()
            else -> ""
        }
        val (cachedGenres, cachedBackdrop, cachedPoster) = lookupCachedCatalogMetadata(normImdb)
        val backdrop = cachedBackdrop.ifBlank { if (normImdb.isNotEmpty()) imdbBackdropUrl(normImdb).orEmpty() else "" }
        val poster = cachedPoster.ifBlank { if (normImdb.isNotEmpty()) imdbPosterUrl(normImdb).orEmpty() else "" }
        upsertRecentWatchEntry(
            RecentWatchEntry(
                id = watchId,
                kind = "library",
                title = baseTitle,
                subtitle = subtitle,
                imdbId = normImdb,
                mediaType = mediaType,
                entryKey = entry.key,
                source = entry.source,
                backdropUrl = backdrop,
                thumbnailUrl = poster,
                year = tile?.year?.toIntOrNull() ?: entry.year?.toIntOrNull(),
                season = entry.season,
                episode = entry.episode,
                genres = cachedGenres,
                positionMs = positionMs,
                durationMs = durationMs,
                watchedAtMs = System.currentTimeMillis(),
            ),
        )
    }

    private fun recordCatalogStreamWatch(
        canonicalId: String,
        imdbId: String,
        title: String,
        year: Int?,
        mediaType: String,
        season: Int?,
        episode: Int?,
        source: String,
        positionMs: Long,
    ) {
        val rawImdb = imdbId.trim().ifBlank { extractImdbId(canonicalId).orEmpty() }
        val normImdb = BecauseYouWatchedLogic.normalizeImdbId(rawImdb)
        val resolvedType = mediaType.trim().lowercase(Locale.ROOT).ifBlank {
            if (season != null || episode != null) "series" else "movie"
        }
        val watchId = if (normImdb.isNotEmpty()) "imdb:$normImdb" else "cat:${canonicalId.ifBlank { title.lowercase(Locale.ROOT) }}"
        val baseTitle = BecauseYouWatchedLogic.stripEpisodeSuffix(title)
        val subtitle = when {
            season != null && episode != null -> "S%02dE%02d".format(Locale.ROOT, season, episode)
            year != null && year > 0 -> year.toString()
            else -> source.trim()
        }
        val (cachedGenres, cachedBackdrop, cachedPoster) = lookupCachedCatalogMetadata(normImdb)
        val backdrop = cachedBackdrop.ifBlank { if (normImdb.isNotEmpty()) imdbBackdropUrl(normImdb).orEmpty() else "" }
        val poster = cachedPoster.ifBlank { if (normImdb.isNotEmpty()) imdbPosterUrl(normImdb).orEmpty() else "" }
        upsertRecentWatchEntry(
            RecentWatchEntry(
                id = watchId,
                kind = "catalog",
                title = baseTitle,
                subtitle = subtitle,
                imdbId = normImdb,
                mediaType = resolvedType,
                source = source.trim(),
                backdropUrl = backdrop,
                thumbnailUrl = poster,
                year = year,
                season = season,
                episode = episode,
                genres = cachedGenres,
                positionMs = positionMs,
                durationMs = 0L,
                watchedAtMs = System.currentTimeMillis(),
            ),
        )
    }

    private fun recordExternalVideoWatch(watch: DiscoverWatchResult, positionMs: Long) {
        val cleanUrl = watch.webpageUrl.trim()
        val watchId = if (cleanUrl.isNotEmpty()) {
            "extvid:${cleanUrl.lowercase(Locale.ROOT)}"
        } else {
            "extvid:${watch.id.ifBlank { watch.title.lowercase(Locale.ROOT) }}"
        }
        val durationMs = (watch.duration ?: 0L).coerceAtLeast(0L) * 1_000L
        val rawThumb = watch.thumbnail.trim()
        val durableThumb = if (
            watch.source.equals("youtube", ignoreCase = true) &&
            (rawThumb.isEmpty() || rawThumb.startsWith("/v1/discover/thumb/"))
        ) {
            youtubeVideoThumbnailUrl(cleanUrl, watch.id) ?: rawThumb
        } else {
            rawThumb
        }
        upsertRecentWatchEntry(
            RecentWatchEntry(
                id = watchId,
                kind = "external_video",
                title = watch.title.trim().ifBlank { "Video" },
                subtitle = watch.creator.displayName.trim().ifBlank { watch.source.trim() },
                mediaType = "video",
                externalUrl = cleanUrl,
                source = watch.source.trim(),
                thumbnailUrl = durableThumb,
                positionMs = positionMs.coerceAtLeast(0L),
                durationMs = durationMs,
                watchedAtMs = System.currentTimeMillis(),
            ),
        )
    }

    private fun updateRecentWatchProgress(
        entry: Entry,
        positionMs: Long,
        durationMs: Long,
        forcePersist: Boolean,
        atStart: Boolean,
    ) {
        val current = _recentWatches.value
        if (current.isEmpty()) return
        val ext = activeExternalPlayback.value
        val targetId = when {
            ext != null && ext.isDiscoverVideo -> "extvid:${ext.discoverUrl.trim().lowercase(Locale.ROOT)}"
            ext != null -> {
                val normImdb = BecauseYouWatchedLogic.normalizeImdbId(ext.imdbId.ifBlank { extractImdbId(ext.id).orEmpty() })
                if (normImdb.isNotEmpty()) "imdb:$normImdb" else "cat:${ext.id}"
            }
            else -> {
                val tile = catalog.value.videos.firstOrNull { t -> t.items.any { it.entry.key == entry.key } }
                val normImdb = BecauseYouWatchedLogic.normalizeImdbId(tile?.imdb.orEmpty().ifBlank { extractImdbId(entry.id).orEmpty() })
                when {
                    normImdb.isNotEmpty() -> "imdb:$normImdb"
                    tile != null -> "lib:${tile.key}"
                    else -> "lib:${entry.key}"
                }
            }
        }
        val existing = current.firstOrNull { it.id == targetId || (entry.key.isNotBlank() && it.entryKey == entry.key) }
            ?: return
        val now = System.currentTimeMillis()
        val updated = RecentWatchStoreLogic.upsert(
            current,
            existing.copy(
                positionMs = positionMs.coerceAtLeast(0L),
                durationMs = if (durationMs > 0L) durationMs else existing.durationMs,
                watchedAtMs = now,
            ),
            atStart = atStart,
        )
        _recentWatches.value = updated
        if (forcePersist || now - lastRecentWatchPersistAt >= 8_000L) {
            lastRecentWatchPersistAt = now
            persistRecentWatchesAsync(updated)
        }
    }

    private fun enrichMissingRecentWatchGenres() {
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) return
        _recentWatches.value.take(12).forEach { entry ->
            val normImdb = BecauseYouWatchedLogic.normalizeImdbId(entry.imdbId)
            if (normImdb.isNotEmpty() && entry.genres.isEmpty()) {
                lazyEnrichGenresForImdb(normImdb, entry.mediaType)
            }
        }
    }

    private fun lazyEnrichGenresForImdb(normImdb: String, mediaType: String) {
        if (normImdb.isEmpty() || catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) return
        if (!enrichedGenreImdbIds.add(normImdb)) return
        scope.launch(Dispatchers.IO) {
            val detail = loopbackApi.getCatalogTitle(normImdb, type = mediaType).getOrNull()
            val fetchedGenres = detail?.genres?.map { it.trim() }?.filter { it.isNotEmpty() }.orEmpty()
            if (fetchedGenres.isEmpty()) return@launch
            withContext(Dispatchers.Main.immediate) {
                if (vaultStatus.value.configured && vaultStatus.value.locked) return@withContext
                val current = _recentWatches.value
                var changed = false
                val updated = current.map { item ->
                    if (BecauseYouWatchedLogic.normalizeImdbId(item.imdbId) == normImdb && item.genres.isEmpty()) {
                        changed = true
                        item.copy(
                            genres = fetchedGenres,
                            backdropUrl = item.backdropUrl.ifBlank { detail?.backdrop.orEmpty() },
                            thumbnailUrl = item.thumbnailUrl.ifBlank { detail?.poster.orEmpty() },
                        )
                    } else {
                        item
                    }
                }
                if (changed) {
                    _recentWatches.value = updated
                    persistRecentWatchesAsync(updated)
                    refreshBecauseYouWatchedShelves(force = true)
                }
            }
        }
    }

    fun removeRecentWatch(id: String) {
        val updated = RecentWatchStoreLogic.remove(_recentWatches.value, id)
        _recentWatches.value = updated
        persistRecentWatchesAsync(updated)
        refreshBecauseYouWatchedShelves(force = true)
    }

    fun openRecentWatch(entry: RecentWatchEntry) {
        when (entry.kind) {
            "external_video" -> {
                if (entry.externalUrl.isNotBlank()) {
                    openExternalVideo(url = entry.externalUrl, source = entry.source, title = entry.title)
                }
            }
            "library" -> {
                val localEntry = entry.entryKey.takeIf { it.isNotBlank() }?.let { k ->
                    entries.value.firstOrNull { it.key == k }
                }
                val tile = catalog.value.videos.firstOrNull { t ->
                    (entry.entryKey.isNotBlank() && t.items.any { it.entry.key == entry.entryKey }) ||
                        (entry.imdbId.isNotBlank() && BecauseYouWatchedLogic.normalizeImdbId(t.imdb.orEmpty()) == BecauseYouWatchedLogic.normalizeImdbId(entry.imdbId))
                }
                val resumeMs = RecentWatchStoreLogic.resumePositionMs(entry).takeIf { it > 0L }
                when {
                    localEntry != null -> playEntryOrCascade(localEntry, tile = tile, startPositionMs = resumeMs)
                    tile != null -> pushScreen(Screen.TitleDetail(tile.key))
                    entry.imdbId.isNotBlank() -> openRecentWatchCinemaDetail(entry)
                }
            }
            else -> {
                if (entry.imdbId.isNotBlank()) {
                    openRecentWatchCinemaDetail(entry)
                } else if (entry.externalUrl.isNotBlank()) {
                    openExternalVideo(url = entry.externalUrl, source = entry.source, title = entry.title)
                }
            }
        }
    }

    private fun openRecentWatchCinemaDetail(entry: RecentWatchEntry) {
        val normImdb = BecauseYouWatchedLogic.normalizeImdbId(entry.imdbId)
        val kind = if (entry.mediaType.equals("series", ignoreCase = true) || entry.season != null || entry.episode != null) {
            "series"
        } else {
            "movie"
        }
        openCinemaDetail(
            CinemaDiscoverItem(
                imdbId = normImdb.ifBlank { entry.imdbId },
                kind = kind,
                title = BecauseYouWatchedLogic.stripEpisodeSuffix(entry.title),
                year = entry.year?.toString().orEmpty(),
                rating = "",
                runtime = "",
                genres = entry.genres,
                description = "",
                posterUrl = entry.thumbnailUrl.ifBlank { if (normImdb.isNotEmpty()) imdbPosterUrl(normImdb).orEmpty() else "" },
                backdropUrl = entry.backdropUrl.ifBlank { if (normImdb.isNotEmpty()) imdbBackdropUrl(normImdb).orEmpty() else "" },
                cast = emptyList(),
            ),
        )
    }

    private fun buildBecauseYouWatchedSpecs(recent: List<RecentWatchEntry>): List<CatalogShelfSpec> {
        val movieSpecs = BecauseYouWatchedLogic.buildSpecs(recent, typeFilter = "movie", maxShelves = 3)
        val seriesSpecs = BecauseYouWatchedLogic.buildSpecs(recent, typeFilter = "series", maxShelves = 3)
        val recencyById = HashMap<String, Long>(recent.size)
        for (entry in recent) {
            val norm = BecauseYouWatchedLogic.normalizeImdbId(entry.imdbId)
            if (norm.isNotEmpty()) {
                val shelfId = "byw_$norm"
                val prev = recencyById[shelfId] ?: 0L
                if (entry.watchedAtMs > prev) recencyById[shelfId] = entry.watchedAtMs
            }
        }
        return (movieSpecs + seriesSpecs)
            .distinctBy { it.id }
            .sortedByDescending { recencyById[it.id] ?: 0L }
    }

    private suspend fun fetchShelfCatalogPage(
        type: String,
        list: String,
        genre: String,
        seedImdb: String,
        skip: Int = 0,
    ): Result<CatalogBrowseResult> {
        if (seedImdb.isNotBlank()) {
            val sim = loopbackApi.getSimilarCatalog(
                imdbId = seedImdb,
                type = type,
                skip = skip,
            )
            val ok = sim.getOrNull()
            if (ok != null && (ok.items.isNotEmpty() || skip > 0 || genre.isBlank())) {
                return sim
            }
        }
        return loopbackApi.browseCatalog(
            type = type,
            list = list,
            genre = genre,
            skip = skip,
        )
    }

    fun refreshBecauseYouWatchedShelves(force: Boolean = false) {
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) {
            if (catalogShelvesBlockedByPrivacy()) _becauseYouWatchedShelves.value = emptyList()
            return
        }
        val recent = _recentWatches.value
        val specs = buildBecauseYouWatchedSpecs(recent)
        if (specs.isEmpty()) {
            _becauseYouWatchedShelves.value = emptyList()
            return
        }
        val currentIds = _becauseYouWatchedShelves.value.map { it.id }
        if (!force && (becauseYouWatchedJob?.isActive == true || currentIds == specs.map { it.id })) return
        becauseYouWatchedJob?.cancel()
        val excludedWatched = BecauseYouWatchedLogic.watchedImdbIds(recent)
        becauseYouWatchedJob = scope.launch {
            val rawById = LinkedHashMap<String, CatalogShelf>()
            coroutineScope {
                val fetched = specs.map { spec ->
                    async {
                        spec to fetchShelfCatalogPage(
                            type = spec.type,
                            list = spec.list,
                            genre = spec.genre,
                            seedImdb = spec.seedImdb,
                        ).getOrNull()?.items.orEmpty()
                    }
                }.map { it.await() }
                for ((spec, items) in fetched) {
                    if (items.isNotEmpty()) {
                        val orderedItems = if (spec.seedImdb.isNotBlank()) {
                            items
                        } else {
                            CatalogShelfLogic.shuffleForSession(items, catalogSessionSeed, "${spec.id}:p0")
                        }
                        rawById[spec.id] = CatalogShelf(
                            id = spec.id,
                            title = spec.title,
                            type = spec.type,
                            list = spec.list,
                            genre = spec.genre,
                            seedImdb = spec.seedImdb,
                            items = orderedItems,
                            hasMore = items.size >= 15,
                            nextSkip = items.size,
                        )
                    }
                }
            }
            val ordered = specs.mapNotNull { rawById[it.id] }
            _becauseYouWatchedShelves.value = withContext(Dispatchers.Default) {
                CatalogShelfLogic.deduplicateShelves(ordered, excludedIds = excludedWatched)
                    .filter { it.items.isNotEmpty() }
            }
        }
    }

    fun refreshHomeCatalogShelves(force: Boolean = false) {
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) {
            if (catalogShelvesBlockedByPrivacy()) _homeCatalogShelves.value = emptyList()
            return
        }
        if (!force && (homeCatalogShelvesJob?.isActive == true || _homeCatalogShelves.value.isNotEmpty())) return
        homeCatalogShelvesJob?.cancel()
        homeCatalogShelvesJob = launchWaveLoadedShelves(
            specs = CatalogShelfLogic.HOME_SHELF_SPECS,
            target = _homeCatalogShelves,
        )
    }

    fun refreshWatchCatalogShelves(type: String, force: Boolean = false) {
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) {
            if (catalogShelvesBlockedByPrivacy()) {
                _watchMovieShelves.value = emptyList()
                _watchSeriesShelves.value = emptyList()
            }
            return
        }
        val isSeries = type.equals("series", ignoreCase = true)
        val specs = if (isSeries) CatalogShelfLogic.DISCOVER_SERIES_SHELF_SPECS else CatalogShelfLogic.DISCOVER_MOVIE_SHELF_SPECS
        val target = if (isSeries) _watchSeriesShelves else _watchMovieShelves
        val activeJob = if (isSeries) watchSeriesShelvesJob else watchMovieShelvesJob
        if (!force && (activeJob?.isActive == true || target.value.isNotEmpty())) return
        activeJob?.cancel()
        val newJob = launchWaveLoadedShelves(specs = specs, target = target)
        if (isSeries) {
            watchSeriesShelvesJob = newJob
        } else {
            watchMovieShelvesJob = newJob
        }
    }

    private fun launchWaveLoadedShelves(
        specs: List<CatalogShelfSpec>,
        target: MutableStateFlow<List<CatalogShelf>>,
    ): Job = scope.launch {
        val rawById = LinkedHashMap<String, CatalogShelf>()
        val firstWave = specs.take(4)
        val remainingWaves = specs.drop(4).chunked(3)
        val waves = buildList {
            if (firstWave.isNotEmpty()) add(firstWave)
            addAll(remainingWaves)
        }
        for ((waveIdx, wave) in waves.withIndex()) {
            if (waveIdx > 0) {
                delay(180L)
            }
            if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) return@launch
            coroutineScope {
                val fetched = wave.map { spec ->
                    async {
                        spec to loopbackApi.browseCatalog(
                            type = spec.type,
                            list = spec.list,
                            genre = spec.genre,
                        ).getOrNull()?.items.orEmpty()
                    }
                }.map { it.await() }
                for ((spec, items) in fetched) {
                    if (items.isNotEmpty()) {
                        val shuffled = CatalogShelfLogic.shuffleForSession(items, catalogSessionSeed, "${spec.id}:p0")
                        rawById[spec.id] = CatalogShelf(
                            id = spec.id,
                            title = spec.title,
                            type = spec.type,
                            list = spec.list,
                            genre = spec.genre,
                            items = shuffled,
                            hasMore = items.size >= 15,
                            nextSkip = items.size,
                        )
                    }
                }
            }
            val waveSnapshot = specs.mapNotNull { rawById[it.id] }
            target.value = withContext(Dispatchers.Default) {
                CatalogShelfLogic.deduplicateShelves(waveSnapshot)
                    .filter { it.items.isNotEmpty() }
            }
        }
    }

    fun loadMoreHomeCatalogShelf(shelfId: String) {
        if (shelfId.startsWith("byw_")) {
            loadMoreBecauseYouWatchedShelf(shelfId)
            return
        }
        loadMoreIntoCatalogShelfList(_homeCatalogShelves, shelfId)
    }

    fun loadMoreWatchCatalogShelf(type: String, shelfId: String) {
        if (shelfId.startsWith("byw_")) {
            loadMoreBecauseYouWatchedShelf(shelfId)
            return
        }
        val target = if (type.equals("series", ignoreCase = true)) _watchSeriesShelves else _watchMovieShelves
        loadMoreIntoCatalogShelfList(target, shelfId)
    }

    fun loadMoreBecauseYouWatchedShelf(shelfId: String) {
        val watchedIds = BecauseYouWatchedLogic.watchedImdbIds(_recentWatches.value)
        loadMoreIntoCatalogShelfList(_becauseYouWatchedShelves, shelfId, extraExcludedIds = watchedIds)
    }

    private fun loadMoreIntoCatalogShelfList(
        flow: MutableStateFlow<List<CatalogShelf>>,
        shelfId: String,
        extraExcludedIds: Set<String> = emptySet(),
    ) {
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) return
        val currentList = flow.value
        val idx = currentList.indexOfFirst { it.id == shelfId }
        if (idx < 0) return
        val shelf = currentList[idx]
        if (shelf.loadingMore || !shelf.hasMore) return
        flow.value = currentList.toMutableList().also { it[idx] = shelf.copy(loadingMore = true) }
        scope.launch {
            val res = fetchShelfCatalogPage(
                type = shelf.type,
                list = shelf.list,
                genre = shelf.genre,
                seedImdb = shelf.seedImdb,
                skip = shelf.nextSkip,
            )
            val latestList = flow.value
            val latestIdx = latestList.indexOfFirst { it.id == shelfId }
            if (latestIdx < 0) return@launch
            val latestShelf = latestList[latestIdx]
            val siblingIds = buildSet {
                addAll(extraExcludedIds)
                for (other in latestList) {
                    if (other.id == shelfId) continue
                    for (item in other.items) {
                        add(CatalogShelfLogic.normalizedKey(item))
                    }
                }
            }
            res.onSuccess { page ->
                val merged = withContext(Dispatchers.Default) {
                    val incoming = CatalogShelfLogic.shuffleForSession(
                        page.items,
                        catalogSessionSeed,
                        "${shelf.id}:skip:${latestShelf.nextSkip}",
                    )
                    CatalogShelfLogic.mergePageItems(latestShelf.items, incoming, globalExcludedIds = siblingIds)
                }
                val gained = merged.size > latestShelf.items.size
                flow.value = latestList.toMutableList().also {
                    it[latestIdx] = latestShelf.copy(
                        items = merged,
                        loadingMore = false,
                        hasMore = page.items.isNotEmpty() && gained,
                        nextSkip = latestShelf.nextSkip + page.items.size.coerceAtLeast(20),
                    )
                }
            }.onFailure {
                flow.value = latestList.toMutableList().also {
                    it[latestIdx] = latestShelf.copy(loadingMore = false)
                }
            }
        }
    }

    fun clearWatchCatalogGenre() {
        watchCatalogGridJob?.cancel()
        watchCatalogGridMoreJob?.cancel()
        _watchCatalogGenre.value = ""
        _watchCatalogGridItems.value = emptyList()
        _watchCatalogGridBusy.value = false
        _watchCatalogGridLoadingMore.value = false
        _watchCatalogGridHasMore.value = true
        watchCatalogGridNextSkip = 0
    }

    fun setWatchCatalogGenre(type: String, genre: String) {
        val normType = if (type.equals("series", ignoreCase = true)) "series" else "movie"
        val cleanGenre = genre.trim()
        watchCatalogGridType = normType
        _watchCatalogGenre.value = cleanGenre
        watchCatalogGridJob?.cancel()
        watchCatalogGridMoreJob?.cancel()
        if (cleanGenre.isEmpty()) {
            _watchCatalogGridItems.value = emptyList()
            _watchCatalogGridBusy.value = false
            _watchCatalogGridLoadingMore.value = false
            _watchCatalogGridHasMore.value = true
            watchCatalogGridNextSkip = 0
            refreshWatchCatalogShelves(normType, force = false)
            return
        }
        _watchCatalogGridItems.value = emptyList()
        _watchCatalogGridLoadingMore.value = false
        _watchCatalogGridHasMore.value = true
        watchCatalogGridNextSkip = 0
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) {
            _watchCatalogGridBusy.value = false
            return
        }
        _watchCatalogGridBusy.value = true
        watchCatalogGridJob = scope.launch {
            val res = loopbackApi.browseCatalog(
                type = normType,
                list = "top",
                genre = cleanGenre,
                skip = 0,
            )
            if (_watchCatalogGenre.value != cleanGenre || watchCatalogGridType != normType) return@launch
            res.onSuccess { page ->
                val deduped = withContext(Dispatchers.Default) {
                    val incoming = CatalogShelfLogic.shuffleForSession(
                        page.items,
                        catalogSessionSeed,
                        "genre:$normType:$cleanGenre:skip:0",
                    )
                    CatalogShelfLogic.mergePageItems(emptyList(), incoming)
                }
                _watchCatalogGridItems.value = deduped
                watchCatalogGridNextSkip = page.items.size
                _watchCatalogGridHasMore.value = page.items.isNotEmpty()
            }
            _watchCatalogGridBusy.value = false
        }
    }

    fun loadMoreWatchCatalogGrid(type: String) {
        val normType = if (type.equals("series", ignoreCase = true)) "series" else "movie"
        val curGenre = _watchCatalogGenre.value
        if (curGenre.isEmpty() ||
            watchCatalogGridType != normType ||
            _watchCatalogGridBusy.value ||
            _watchCatalogGridLoadingMore.value ||
            !_watchCatalogGridHasMore.value ||
            catalogShelvesBlockedByPrivacy() ||
            status.value?.apiUrl.isNullOrBlank()
        ) {
            return
        }
        _watchCatalogGridLoadingMore.value = true
        val skip = watchCatalogGridNextSkip
        watchCatalogGridMoreJob = scope.launch {
            val res = loopbackApi.browseCatalog(
                type = normType,
                list = "top",
                genre = curGenre,
                skip = skip,
            )
            if (_watchCatalogGenre.value != curGenre || watchCatalogGridType != normType) {
                _watchCatalogGridLoadingMore.value = false
                return@launch
            }
            res.onSuccess { page ->
                val latest = _watchCatalogGridItems.value
                val merged = withContext(Dispatchers.Default) {
                    val incoming = CatalogShelfLogic.shuffleForSession(
                        page.items,
                        catalogSessionSeed,
                        "genre:$normType:$curGenre:skip:$skip",
                    )
                    CatalogShelfLogic.mergePageItems(latest, incoming)
                }
                val gained = merged.size > latest.size
                _watchCatalogGridItems.value = merged
                watchCatalogGridNextSkip = skip + page.items.size.coerceAtLeast(20)
                _watchCatalogGridHasMore.value = page.items.isNotEmpty() && gained
            }
            _watchCatalogGridLoadingMore.value = false
        }
    }

    fun openCatalogShelfBrowse(shelf: CatalogShelf) {
        val route = Screen.CatalogShelfBrowse(
            shelfId = shelf.id,
            title = shelf.title,
            type = shelf.type,
            list = shelf.list,
            genre = shelf.genre,
        )
        pushScreen(route)
        catalogShelfBrowseJob?.cancel()
        catalogShelfBrowseMoreJob?.cancel()
        val excluded = if (shelf.id.startsWith("byw_")) {
            BecauseYouWatchedLogic.watchedImdbIds(_recentWatches.value)
        } else {
            emptySet()
        }
        val seeded = CatalogShelfLogic.mergePageItems(emptyList(), shelf.items, globalExcludedIds = excluded)
        _catalogShelfBrowse.value = CatalogShelfBrowseState(
            shelfId = shelf.id,
            title = shelf.title,
            type = shelf.type,
            list = shelf.list,
            genre = shelf.genre,
            seedImdb = shelf.seedImdb,
            items = seeded,
            busy = seeded.isEmpty(),
            loadingMore = false,
            hasMore = true,
            nextSkip = seeded.size,
            error = null,
        )
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) {
            _catalogShelfBrowse.value = _catalogShelfBrowse.value.copy(busy = false)
            return
        }
        fetchCatalogShelfBrowseInitial(
            shelfId = shelf.id,
            type = shelf.type,
            list = shelf.list,
            genre = shelf.genre,
            seedImdb = shelf.seedImdb,
            seeded = seeded,
            excluded = excluded,
        )
    }

    fun switchCatalogShelfBrowseList(newList: String) {
        val cleanList = if (newList.equals("imdbRating", ignoreCase = true)) "imdbRating" else "top"
        val cur = _catalogShelfBrowse.value
        if (cur.shelfId.isBlank() || cur.list == cleanList) return
        catalogShelfBrowseJob?.cancel()
        catalogShelfBrowseMoreJob?.cancel()
        val excluded = if (cur.shelfId.startsWith("byw_")) {
            BecauseYouWatchedLogic.watchedImdbIds(_recentWatches.value)
        } else {
            emptySet()
        }
        _catalogShelfBrowse.value = cur.copy(
            list = cleanList,
            items = emptyList(),
            busy = true,
            loadingMore = false,
            hasMore = true,
            nextSkip = 0,
            error = null,
        )
        if (catalogShelvesBlockedByPrivacy() || status.value?.apiUrl.isNullOrBlank()) {
            _catalogShelfBrowse.value = _catalogShelfBrowse.value.copy(busy = false)
            return
        }
        fetchCatalogShelfBrowseInitial(
            shelfId = cur.shelfId,
            type = cur.type,
            list = cleanList,
            genre = cur.genre,
            seedImdb = cur.seedImdb,
            seeded = emptyList(),
            excluded = excluded,
        )
    }

    private fun fetchCatalogShelfBrowseInitial(
        shelfId: String,
        type: String,
        list: String,
        genre: String,
        seedImdb: String = "",
        seeded: List<CatalogBrowseItem>,
        excluded: Set<String>,
    ) {
        catalogShelfBrowseJob = scope.launch {
            val res = fetchShelfCatalogPage(
                type = type,
                list = list,
                genre = genre,
                seedImdb = seedImdb,
                skip = 0,
            )
            val latest = _catalogShelfBrowse.value
            if (latest.shelfId != shelfId || latest.list != list) return@launch
            res.onSuccess { page ->
                val merged = withContext(Dispatchers.Default) {
                    val incoming = if (seedImdb.isNotBlank()) {
                        page.items
                    } else {
                        CatalogShelfLogic.shuffleForSession(
                            page.items,
                            catalogSessionSeed,
                            "browse:$shelfId:$list:skip:0",
                        )
                    }
                    CatalogShelfLogic.mergePageItems(seeded, incoming, globalExcludedIds = excluded)
                }
                _catalogShelfBrowse.value = latest.copy(
                    items = merged,
                    busy = false,
                    hasMore = page.items.isNotEmpty(),
                    nextSkip = maxOf(page.items.size, merged.size),
                    error = page.error,
                )
            }.onFailure { err ->
                _catalogShelfBrowse.value = latest.copy(
                    busy = false,
                    error = err.message ?: "Could not load shelf.",
                )
            }
        }
    }

    fun loadMoreCatalogShelfBrowse() {
        val cur = _catalogShelfBrowse.value
        if (cur.shelfId.isBlank() ||
            cur.busy ||
            cur.loadingMore ||
            !cur.hasMore ||
            catalogShelvesBlockedByPrivacy() ||
            status.value?.apiUrl.isNullOrBlank()
        ) {
            return
        }
        val excluded = if (cur.shelfId.startsWith("byw_")) {
            BecauseYouWatchedLogic.watchedImdbIds(_recentWatches.value)
        } else {
            emptySet()
        }
        _catalogShelfBrowse.value = cur.copy(loadingMore = true)
        catalogShelfBrowseMoreJob = scope.launch {
            val res = fetchShelfCatalogPage(
                type = cur.type,
                list = cur.list,
                genre = cur.genre,
                seedImdb = cur.seedImdb,
                skip = cur.nextSkip,
            )
            val latest = _catalogShelfBrowse.value
            if (latest.shelfId != cur.shelfId || latest.list != cur.list) return@launch
            res.onSuccess { page ->
                val merged = withContext(Dispatchers.Default) {
                    val incoming = if (cur.seedImdb.isNotBlank()) {
                        page.items
                    } else {
                        CatalogShelfLogic.shuffleForSession(
                            page.items,
                            catalogSessionSeed,
                            "browse:${cur.shelfId}:${cur.list}:skip:${cur.nextSkip}",
                        )
                    }
                    CatalogShelfLogic.mergePageItems(latest.items, incoming, globalExcludedIds = excluded)
                }
                val gained = merged.size > latest.items.size
                _catalogShelfBrowse.value = latest.copy(
                    items = merged,
                    loadingMore = false,
                    hasMore = page.items.isNotEmpty() && gained,
                    nextSkip = latest.nextSkip + page.items.size.coerceAtLeast(20),
                )
            }.onFailure {
                _catalogShelfBrowse.value = latest.copy(loadingMore = false)
            }
        }
    }

    private fun recordStatus(st: Status) {
        status.value = st
        networkHistory.value = networkHistory.value.append(st.downBps, st.upBps, maxSamples = 40)
    }

    /** Puts a list from the engine on screen. When a lookup in it is overdue, ends it and asks the engine again. */
    private fun showEntries(loaded: List<Entry>) {
        fun now() = android.os.SystemClock.elapsedRealtime()
        publish(noDevice.read(lookups.read(loaded, now()), isOnline()))
        lookupEnds?.cancel()
        lookupEnds = scope.launch {
            while (true) {
                delay(lookups.nextEndIn(now()) ?: break)
                publish(noDevice.shown(lookups.ended(entries.value, now())))
                refreshes.trySend(Unit)
            }
        }
    }

    private fun publish(list: List<Entry>) {
        entries.value = list
        music.refreshEntries(list)
    }

    private suspend fun refresh() {
        try {
            // Keep the worklet's QuickJS thread wide open once video frames are flowing.
            val videoOpen = activeVideo.value != null && videoMode.value != VideoDisplayMode.Closed
            if ((videoOpen || screen.value is Screen.Play) && playStarted) {
                recordStatus(worker.status())
            } else {
                coroutineScope {
                    val epochBefore = vaultEpoch.get()
                    val number = ++listsAsked
                    val st = async { worker.status() }
                    val en = async { worker.search() }
                    val id = async { runCatching { worker.identity(false) }.getOrNull() }
                    val vt = async { runCatching { worker.vaultStatus() }.getOrNull() }
                    val ac = async { runCatching { worker.accountSyncStatus() }.getOrNull() }
                    recordStatus(st.await())
                    val loaded = en.await()
                    if (number > newestList) {
                        newestList = number
                        showEntries(loaded)
                    }
                    id.await()?.let { identity.value = it }
                    vt.await()?.let {
                        val effective = if (pendingVaultLock && !it.locked) it.copy(locked = true) else it
                        updateVaultStatus(effective, fromRefresh = true, expectedEpoch = epochBefore)
                    }
                    ac.await()?.let { accountSyncStatus.value = it }
                    if (loaded.isNotEmpty() || settings.value.hasSources) {
                        markOnboardingCompleted()
                    }
                }
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            val msg = e.message.orEmpty()
            // Ignore expected pre-start / pre-vault-unlock engine replies during cold startup.
            if (!msg.contains("Not started", ignoreCase = true)) {
                error.value = e.message
            }
        }
    }
}

/**
 * Synchronously updates [metaSourcesFlow] and [settingsFlow] with [updated], then pushes the
 * recomputed fail-closed policy to [ExternalDiscoveryApi] before any disk write suspends —
 * ensuring disabling `p2pOnlyMetadata` never reads stale [Settings.p2pOnlyMetadata].
 */
internal fun applyAndConfigureMetaSourcesState(
    settingsFlow: MutableStateFlow<Settings>,
    metaSourcesFlow: MutableStateFlow<MetaSourcesState>,
    apiUrl: String?,
    updated: MetaSourcesState,
): Settings? {
    metaSourcesFlow.value = updated
    val next = settingsFlow.value.copy(
        metaSources = updated.sources.map { it.key }.filter { it.isNotBlank() },
        p2pOnlyMetadata = updated.p2pOnlyMetadata,
        seedFullMetadata = updated.seedFullMetadata,
    )
    val changed = if (next != settingsFlow.value) {
        settingsFlow.value = next
        next
    } else {
        null
    }
    val failClosed = next.privateRouting || next.p2pOnlyMetadata || updated.p2pOnlyMetadata
    ExternalDiscoveryApi.configureLocalMeta(
        apiBaseUrl = apiUrl?.takeIf { it.isNotBlank() },
        failClosed = failClosed,
    )
    return changed
}

data class CreatorsVideoShelf(
    val id: String,
    val title: String,
    val subtitle: String = "",
    val source: String = "",
    val topic: String = "",
    val items: List<DiscoverItem> = emptyList(),
)

/**
 * Every filter control on Creators › Feed: the platform chips and the topic chips. Every Feed section asks [shows].
 * CreatorsFeedFilterTest walks every value of every property here, so a new control fails it until it has values.
 */
data class CreatorsFeedFilter(val platform: String = "", val topic: String = "") {
    /**
     * Whether something from [source] about [topic] shows. [topic] is "" when unknown: followed creators' and followed
     * PearTube channels' own videos and the featured channels carry none, so a specific topic hides them.
     */
    fun shows(source: String, topic: String): Boolean =
        (platform.isEmpty() || source.trim().equals(platform, ignoreCase = true)) &&
            (this.topic.isEmpty() || topic.trim().equals(this.topic, ignoreCase = true))

    companion object {
        /** The topic chips are hidden under private routing and on SoundCloud. */
        fun topicChipsShown(platform: String, privateRouting: Boolean): Boolean =
            !privateRouting && !platform.trim().equals("soundcloud", ignoreCase = true)

        /** The filter the screen applies: a stored topic counts only while its chips are on screen. */
        fun of(platform: String, topic: String, privateRouting: Boolean): CreatorsFeedFilter {
            val cleanPlatform = platform.trim().lowercase(Locale.ROOT)
            val cleanTopic = if (topicChipsShown(cleanPlatform, privateRouting)) topic.trim().lowercase(Locale.ROOT) else ""
            return CreatorsFeedFilter(cleanPlatform, cleanTopic)
        }
    }
}

data class CreatorsShelfQuerySpec(
    val id: String,
    val title: String,
    val subtitle: String = "",
    val query: String,
    val sources: List<String>,
    val sourceTag: String = "",
    val topic: String = "",
    val limit: Int = 10,
    val wave: Int = 1,
)

data class CreatorsFeedBundle(
    val recommended: List<DiscoverItem> = emptyList(),
    val shelves: List<CreatorsVideoShelf> = emptyList(),
    val discoveredCreators: List<DiscoverCreator> = emptyList(),
)

/**
 * Pure shelf planning, platform scoping, recommended-feed blending, and cross-shelf
 * deduplication for Watch -> Creators. All video content originates from HRPC
 * `discover.feed` and `discover.browse` responses.
 */
object CreatorsShelfLogic {
    val VIDEO_PLATFORMS: List<String> = listOf("youtube", "rumble", "odysee", "peertube")

    val TOPIC_CHIPS: List<Pair<String, String>> = listOf(
        "" to "For You",
        "tech" to "Tech & Science",
        "music" to "Music & Live",
        "gaming" to "Gaming",
        "news" to "News & Commentary",
    )

    private data class TopicMeta(
        val id: String,
        val title: String,
        val query: String,
    )

    private val TOPICS = listOf(
        TopicMeta("tech", "Tech & Science", "technology science engineering"),
        TopicMeta("music", "Music & Live", "live performance concert session"),
        TopicMeta("gaming", "Gaming", "gaming review gameplay"),
        TopicMeta("news", "News & Commentary", "news analysis podcast"),
    )

    private val GENERIC_CREATOR_NAMES = setOf("youtube", "rumble", "odysee", "peertube", "soundcloud")
    private val TRACKING_QUERY_PARAMS = setOf("si", "feature", "pp", "t", "list", "index", "ref", "fbclid", "gclid")

    fun platformLabel(source: String): String = when (source.trim().lowercase(Locale.ROOT)) {
        "youtube" -> "YouTube"
        "rumble" -> "Rumble"
        "odysee" -> "Odysee"
        "peertube" -> "PeerTube"
        "soundcloud" -> "SoundCloud"
        else -> source.trim().replaceFirstChar { it.uppercase(Locale.ROOT) }.ifBlank { "Creators" }
    }

    private fun platformShelfTitle(source: String): String = when (source.trim().lowercase(Locale.ROOT)) {
        "youtube" -> "Trending on YouTube"
        "rumble" -> "Trending on Rumble"
        "odysee" -> "Popular on Odysee"
        "peertube" -> "Explore PeerTube"
        "soundcloud" -> "Trending on SoundCloud"
        else -> "Trending on ${platformLabel(source)}"
    }

    private fun platformDefaultQuery(source: String): String = when (source.trim().lowercase(Locale.ROOT)) {
        "youtube" -> "documentary science technology"
        "rumble" -> "news podcast commentary"
        "odysee" -> "tech open source linux"
        "peertube" -> "science documentary"
        "soundcloud" -> "live set music"
        else -> "featured video"
    }

    /**
     * Resolves the ordered list of active video platforms for Watch -> Creators:
     * - Built-in Discover platforms (`youtube`, `rumble`, `odysee`, `peertube`) always stay
     *   available even when their relay mirror/archiving plugins are turned off on mobile.
     * - Prioritizes platforms where the user follows creators or has an enabled plugin,
     *   preserving canonical order within each tier.
     */
    fun resolveConfiguredPlatforms(
        plugins: List<PluginInfo> = emptyList(),
        followedCreators: List<DiscoverCreator> = emptyList(),
        supportedPlatforms: List<String> = VIDEO_PLATFORMS,
    ): List<String> {
        val canonical = supportedPlatforms
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .distinct()
        if (canonical.isEmpty()) return emptyList()

        val followedSources = followedCreators
            .map { it.source.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .toSet()

        val pluginByName = plugins.associateBy { it.name.trim().lowercase(Locale.ROOT) }
        val prioritized = canonical.filter { platform ->
            val plugin = pluginByName[platform]
            platform in followedSources || (plugin != null && (plugin.enabled || plugin.configured))
        }
        val remaining = canonical.filterNot { it in prioritized }
        return prioritized + remaining
    }

    fun buildPlatformChips(
        configuredPlatforms: List<String>,
        followedCreators: List<DiscoverCreator> = emptyList(),
        feedItems: List<DiscoverItem> = emptyList(),
    ): List<Pair<String, String>> {
        val seen = LinkedHashSet<String>()
        val out = ArrayList<Pair<String, String>>()
        out.add("" to "All")
        configuredPlatforms.forEach { raw ->
            val key = raw.trim().lowercase(Locale.ROOT)
            if (key.isNotEmpty() && seen.add(key)) {
                out.add(key to platformLabel(key))
            }
        }
        val extraSources = (followedCreators.map { it.source } + feedItems.map { it.source })
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
        extraSources.forEach { key ->
            if (seen.add(key)) {
                out.add(key to platformLabel(key))
            }
        }
        return out
    }

    /**
     * Computes canonical deduplication key so identical videos (including URL variants such as
     * `youtu.be/ID`, `youtube.com/watch?v=ID&t=42`, or tracking-parameter links) never repeat.
     */
    fun canonicalVideoKey(item: DiscoverItem): String {
        val cleanUrl = item.url.trim()
        val ytFromUrl = extractYouTubeVideoId(cleanUrl)
        if (!ytFromUrl.isNullOrBlank()) return "yt:$ytFromUrl"
        val cleanSource = item.source.trim().lowercase(Locale.ROOT)
        val cleanItemId = item.itemId.trim()
        if (cleanSource == "youtube" && cleanItemId.length == 11 && cleanItemId.all { it.isLetterOrDigit() || it == '_' || it == '-' }) {
            return "yt:$cleanItemId"
        }
        if (cleanUrl.isNotEmpty()) {
            return "url:${normalizeCanonicalUrl(cleanUrl)}"
        }
        if (cleanSource.isNotEmpty() && cleanItemId.isNotEmpty()) {
            return "$cleanSource:${cleanItemId.lowercase(Locale.ROOT)}"
        }
        val cleanId = item.id.trim()
        if (cleanId.isNotEmpty()) {
            return "id:${cleanId.lowercase(Locale.ROOT)}"
        }
        return ""
    }

    private fun normalizeCanonicalUrl(rawUrl: String): String {
        val noFragment = rawUrl.trim().substringBefore('#')
        val qIdx = noFragment.indexOf('?')
        val basePart = (if (qIdx >= 0) noFragment.substring(0, qIdx) else noFragment)
            .lowercase(Locale.ROOT)
            .trimEnd('/')
        if (qIdx < 0) return basePart
        val query = noFragment.substring(qIdx + 1)
        val keptParams = query.split('&')
            .filter { it.isNotBlank() }
            .mapNotNull { pair ->
                val key = pair.substringBefore('=').trim().lowercase(Locale.ROOT)
                if (key.isEmpty() || key.startsWith("utm_") || key in TRACKING_QUERY_PARAMS) {
                    null
                } else {
                    pair.trim()
                }
            }
            .sorted()
        return if (keptParams.isEmpty()) basePart else "$basePart?${keptParams.joinToString("&")}"
    }

    /** The source of videos from followed PearTube channels; no external platform chip selects it. */
    const val PEARTUBE_SOURCE = "peartube"

    fun isPlayableCard(item: DiscoverItem, allowAudioOnly: Boolean = false): Boolean =
        item.url.isNotBlank() && item.title.isNotBlank() && (allowAudioOnly || !item.audioOnly)

    fun buildShelfSpecs(
        configuredPlatforms: List<String>,
        sourceFilter: String = "",
        topicFilter: String = "",
    ): List<CreatorsShelfQuerySpec> {
        val cleanSource = sourceFilter.trim().lowercase(Locale.ROOT)
        val cleanTopic = topicFilter.trim().lowercase(Locale.ROOT)
        val effectiveConfigured = configuredPlatforms
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }
            .distinct()
            .ifEmpty { VIDEO_PLATFORMS }
        val activePlatforms = if (cleanSource.isNotEmpty()) listOf(cleanSource) else effectiveConfigured

        if (cleanSource == "soundcloud") {
            return listOf(
                CreatorsShelfQuerySpec(
                    id = "platform:soundcloud",
                    title = platformShelfTitle("soundcloud"),
                    subtitle = "Live sets & tracks",
                    query = platformDefaultQuery("soundcloud"),
                    sources = listOf("soundcloud"),
                    sourceTag = "soundcloud",
                    limit = 12,
                    wave = 1,
                ),
            )
        }

        if (cleanTopic.isNotEmpty()) {
            val meta = TOPICS.firstOrNull { it.id == cleanTopic }
                ?: TopicMeta(cleanTopic, cleanTopic.replaceFirstChar { it.uppercase(Locale.ROOT) }, cleanTopic)
            return if (cleanSource.isNotEmpty()) {
                listOf(
                    CreatorsShelfQuerySpec(
                        id = "topic:${meta.id}:$cleanSource",
                        title = "${meta.title} on ${platformLabel(cleanSource)}",
                        query = meta.query,
                        sources = listOf(cleanSource),
                        sourceTag = cleanSource,
                        topic = meta.id,
                        limit = 16,
                        wave = 1,
                    ),
                )
            } else {
                activePlatforms.map { platform ->
                    CreatorsShelfQuerySpec(
                        id = "topic:${meta.id}:$platform",
                        title = "${meta.title} on ${platformLabel(platform)}",
                        query = meta.query,
                        sources = listOf(platform),
                        sourceTag = platform,
                        topic = meta.id,
                        limit = 10,
                        wave = 1,
                    )
                }
            }
        }

        if (cleanSource.isNotEmpty()) {
            val out = ArrayList<CreatorsShelfQuerySpec>()
            out.add(
                CreatorsShelfQuerySpec(
                    id = "platform:$cleanSource",
                    title = platformShelfTitle(cleanSource),
                    query = platformDefaultQuery(cleanSource),
                    sources = listOf(cleanSource),
                    sourceTag = cleanSource,
                    limit = 14,
                    wave = 1,
                ),
            )
            TOPICS.forEachIndexed { idx, topic ->
                out.add(
                    CreatorsShelfQuerySpec(
                        id = "topic:${topic.id}:$cleanSource",
                        title = topic.title,
                        query = topic.query,
                        sources = listOf(cleanSource),
                        sourceTag = cleanSource,
                        topic = topic.id,
                        limit = 10,
                        wave = if (idx == 0) 1 else 2,
                    ),
                )
            }
            return out
        }

        val out = ArrayList<CreatorsShelfQuerySpec>()
        activePlatforms.forEach { platform ->
            out.add(
                CreatorsShelfQuerySpec(
                    id = "platform:$platform",
                    title = platformShelfTitle(platform),
                    query = platformDefaultQuery(platform),
                    sources = listOf(platform),
                    sourceTag = platform,
                    limit = 12,
                    wave = 1,
                ),
            )
        }
        TOPICS.forEach { topic ->
            out.add(
                CreatorsShelfQuerySpec(
                    id = "topic:${topic.id}",
                    title = topic.title,
                    query = topic.query,
                    sources = activePlatforms,
                    topic = topic.id,
                    limit = 8,
                    wave = 2,
                ),
            )
        }
        return out
    }

    /**
     * Blends followed-creator uploads with live HRPC `discover.browse` shelves, applying
     * platform/topic scoping, privacy mode enforcement, and strict cross-shelf deduplication.
     */
    fun buildFeedBundle(
        followedFeedItems: List<DiscoverItem>,
        followedCreators: List<DiscoverCreator>,
        shelfSpecs: List<CreatorsShelfQuerySpec>,
        shelfResults: Map<String, DiscoverBrowseResult>,
        sourceFilter: String = "",
        topicFilter: String = "",
        privateRouting: Boolean = false,
        recommendedLimit: Int = 6,
        shelfItemLimit: Int = 12,
    ): CreatorsFeedBundle {
        val filter = CreatorsFeedFilter.of(sourceFilter, topicFilter, privateRouting)
        val cleanSource = filter.platform
        val allowAudioOnly = cleanSource == "soundcloud"

        fun matchesFilter(item: DiscoverItem, topic: String): Boolean =
            isPlayableCard(item, allowAudioOnly = allowAudioOnly) && filter.shows(item.source, topic)

        val followedDedup = LinkedHashMap<String, DiscoverItem>()
        followedFeedItems
            // Followed creators' videos carry no topic.
            .filter { matchesFilter(it, topic = "") }
            .sortedByDescending { it.publishedAt }
            .forEach { item ->
                val key = canonicalVideoKey(item)
                if (key.isNotEmpty() && key !in followedDedup) {
                    followedDedup[key] = item
                }
            }
        val followedOrdered = followedDedup.values.toList()

        if (privateRouting) {
            val rec = followedOrdered.take(recommendedLimit.coerceAtLeast(0))
            val rest = followedOrdered.drop(rec.size).take(shelfItemLimit.coerceAtLeast(0))
            val localShelves = if (rest.isNotEmpty()) {
                listOf(
                    CreatorsVideoShelf(
                        id = "followed:latest",
                        title = "Latest from Your Channels",
                        source = cleanSource,
                        items = rest,
                    ),
                )
            } else {
                emptyList()
            }
            return CreatorsFeedBundle(
                recommended = rec,
                shelves = localShelves,
                discoveredCreators = emptyList(),
            )
        }

        val seenKeys = LinkedHashSet<String>()
        val recommended = ArrayList<DiscoverItem>(recommendedLimit.coerceAtLeast(0))

        // Seed Recommended with freshest followed-creator videos (the filter leaves none under a topic).
        val followedForShelf = if (followedOrdered.isNotEmpty()) {
            val seedCount = when {
                followedOrdered.size >= 5 -> minOf(2, recommendedLimit)
                else -> minOf(followedOrdered.size, recommendedLimit)
            }
            followedOrdered.take(seedCount).forEach { item ->
                val key = canonicalVideoKey(item)
                if (key.isNotEmpty() && seenKeys.add(key)) {
                    recommended.add(item)
                }
            }
            followedOrdered.drop(seedCount)
        } else {
            emptyList()
        }

        // Fill remaining Recommended slots round-robin across Wave 1 shelf sources for platform diversity.
        val primarySpecs = shelfSpecs.filter { it.wave <= 1 }.ifEmpty { shelfSpecs }
        val queues = primarySpecs.map { spec ->
                ArrayDeque(
                shelfResults[spec.id]?.items.orEmpty().filter { matchesFilter(it, spec.topic) },
            )
        }.toMutableList()
        while (recommended.size < recommendedLimit) {
            var progressed = false
            for (q in queues) {
                if (recommended.size >= recommendedLimit) break
                while (q.isNotEmpty()) {
                    val candidate = q.removeFirst()
                    val key = canonicalVideoKey(candidate)
                    if (key.isNotEmpty() && seenKeys.add(key)) {
                        recommended.add(candidate)
                        progressed = true
                        break
                    }
                }
            }
            if (!progressed) break
        }

        val shelves = ArrayList<CreatorsVideoShelf>()
        if (followedForShelf.isNotEmpty()) {
            val latestItems = ArrayList<DiscoverItem>()
            for (item in followedForShelf) {
                val key = canonicalVideoKey(item)
                if (key.isNotEmpty() && seenKeys.add(key)) {
                    latestItems.add(item)
                    if (latestItems.size >= shelfItemLimit) break
                }
            }
            if (latestItems.isNotEmpty()) {
                shelves.add(
                    CreatorsVideoShelf(
                        id = "followed:latest",
                        title = "Latest from Your Channels",
                        source = cleanSource,
                        items = latestItems,
                    ),
                )
            }
        }

        for (spec in shelfSpecs) {
            val rawItems = shelfResults[spec.id]?.items.orEmpty()
            if (rawItems.isEmpty()) continue
            val unique = ArrayList<DiscoverItem>()
            for (item in rawItems) {
                if (!matchesFilter(item, spec.topic)) continue
                val key = canonicalVideoKey(item)
                if (key.isNotEmpty() && seenKeys.add(key)) {
                    unique.add(item)
                    if (unique.size >= shelfItemLimit) break
                }
            }
            if (unique.isNotEmpty()) {
                shelves.add(
                    CreatorsVideoShelf(
                        id = spec.id,
                        title = spec.title,
                        subtitle = spec.subtitle,
                        source = spec.sourceTag,
                        topic = spec.topic,
                        items = unique,
                    ),
                )
            }
        }

        val followedIds = followedCreators.map { it.id }.filter { it.isNotBlank() }.toSet()
        val followedUrls = followedCreators.map { normalizeDiscoverUrlKey(it.url) }.filter { it.isNotBlank() }.toSet()
        val followedNames = followedCreators
            .map { "${it.source.trim().lowercase(Locale.ROOT)}:${it.displayName.trim().lowercase(Locale.ROOT)}" }
            .toSet()

        val creatorSeen = LinkedHashSet<String>()
        val discoveredCreators = ArrayList<DiscoverCreator>()
        for (spec in shelfSpecs) {
            val res = shelfResults[spec.id] ?: continue
            for (creator in res.creators) {
                val src = creator.source.trim().lowercase(Locale.ROOT)
                if (!filter.shows(src, spec.topic)) continue
                val disp = creator.displayName.trim()
                if (disp.isEmpty() || disp.lowercase(Locale.ROOT) in GENERIC_CREATOR_NAMES) continue
                if (creator.url.isBlank() && creator.id.isBlank()) continue
                val urlKey = normalizeDiscoverUrlKey(creator.url)
                val nameKey = "$src:${disp.lowercase(Locale.ROOT)}"
                val dedupKey = if (urlKey.isNotEmpty()) "$src:$urlKey" else nameKey
                if (!creatorSeen.add(dedupKey)) continue
                val isFollowed = (creator.id.isNotBlank() && creator.id in followedIds) ||
                    (urlKey.isNotEmpty() && urlKey in followedUrls) ||
                    nameKey in followedNames
                discoveredCreators.add(creator.copy(source = src, followed = isFollowed))
            }
        }
        val orderedCreators = (discoveredCreators.filterNot { it.followed } + discoveredCreators.filter { it.followed })
            .take(16)

        return CreatorsFeedBundle(
            recommended = recommended,
            shelves = shelves,
            discoveredCreators = orderedCreators,
        )
    }
}

enum class SoulseekQualityFilter(val label: String) {
    All("All"),
    Lossless("Lossless"),
    HiRes("Hi-Res 24-bit"),
    Mp3("MP3"),
}

enum class SoulseekSortOrder(val label: String) {
    BestMatch("Best match"),
    HighestQuality("Quality"),
    MostTracks("Most files"),
    ShortestQueue("Shortest queue"),
}

object SoulseekBrowserLogic {
    private val LOSSLESS_EXTS = setOf("flac", "alac", "wav", "aif", "aiff", "ape", "wv", "dsf", "dff")

    fun isLossless(candidate: SoulseekAlbumCandidate): Boolean {
        val q = candidate.quality.lowercase(Locale.ROOT)
        if (q.contains("flac") || q.contains("alac") || q.contains("wav") || q.contains("aiff") || q.contains("ape") || q.contains("wv") || q.contains("dsd") || q.contains("lossless")) {
            return true
        }
        return candidate.files.any { path ->
            path.substringAfterLast('.', "").lowercase(Locale.ROOT) in LOSSLESS_EXTS
        }
    }

    fun isHiRes(candidate: SoulseekAlbumCandidate): Boolean {
        val q = candidate.quality.lowercase(Locale.ROOT)
        return q.contains("24-bit") || q.contains("24bit") || q.contains("24/") ||
            q.contains("96khz") || q.contains("192khz") || q.contains("88.2khz") || q.contains("dsd")
    }

    fun isMp3(candidate: SoulseekAlbumCandidate): Boolean {
        if (isLossless(candidate)) return false
        val q = candidate.quality.lowercase(Locale.ROOT)
        if (q.contains("mp3") || q.contains("320")) return true
        return candidate.files.any { it.substringAfterLast('.', "").equals("mp3", ignoreCase = true) }
    }

    fun qualityScore(candidate: SoulseekAlbumCandidate): Int {
        var score = when {
            isHiRes(candidate) -> 400
            isLossless(candidate) -> 300
            candidate.quality.contains("320", ignoreCase = true) -> 200
            isMp3(candidate) -> 150
            else -> 100
        }
        if (candidate.slotsOpen == true) score += 20
        if ((candidate.queue ?: Int.MAX_VALUE) == 0) score += 10
        return score
    }

    fun filterAndSort(
        items: List<SoulseekAlbumCandidate>,
        qualityFilter: SoulseekQualityFilter = SoulseekQualityFilter.All,
        openSlotsOnly: Boolean = false,
        sortOrder: SoulseekSortOrder = SoulseekSortOrder.BestMatch,
    ): List<SoulseekAlbumCandidate> {
        val filtered = items.filter { item ->
            if (openSlotsOnly && item.slotsOpen != true) return@filter false
            when (qualityFilter) {
                SoulseekQualityFilter.All -> true
                SoulseekQualityFilter.Lossless -> isLossless(item)
                SoulseekQualityFilter.HiRes -> isHiRes(item)
                SoulseekQualityFilter.Mp3 -> isMp3(item)
            }
        }
        return when (sortOrder) {
            SoulseekSortOrder.BestMatch -> filtered
            SoulseekSortOrder.HighestQuality -> filtered.sortedWith(
                compareByDescending<SoulseekAlbumCandidate> { qualityScore(it) }
                    .thenBy { it.queue ?: Int.MAX_VALUE }
                    .thenByDescending { it.fileCount },
            )
            SoulseekSortOrder.MostTracks -> filtered.sortedWith(
                compareByDescending<SoulseekAlbumCandidate> { it.fileCount }
                    .thenByDescending { qualityScore(it) },
            )
            SoulseekSortOrder.ShortestQueue -> filtered.sortedWith(
                compareByDescending<SoulseekAlbumCandidate> { it.slotsOpen == true }
                    .thenBy { it.queue ?: Int.MAX_VALUE }
                    .thenByDescending { qualityScore(it) },
            )
        }
    }

    fun cleanFileLabel(rawPath: String): String =
        rawPath.replace('\\', '/').trimEnd('/').substringAfterLast('/').ifBlank { rawPath }

    /**
     * Returns true when a Soulseek search/browse failure looks like a cold-login, stale-socket,
     * or startup race that should transparently retry once before surfacing an error.
     * Permanent configuration or credential rejections never retry.
     */
    fun isRetryableSearchError(message: String?): Boolean {
        val m = message?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (m.isEmpty()) return true
        val permanentMarkers = listOf(
            "not configured",
            "credentials are not configured",
            "invalid credentials",
            "login rejected",
            "invalid password",
            "invalidpass",
            "unavailable",
            "query is required",
            "username is required",
        )
        if (permanentMarkers.any { it in m }) return false
        return true
    }
}
