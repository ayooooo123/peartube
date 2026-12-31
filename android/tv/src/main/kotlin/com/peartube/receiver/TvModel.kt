package com.peartube.receiver

import android.content.Context
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.AtomicFile
import android.util.Log
import android.view.KeyEvent
import com.peartube.app.AccountNetworkPrefs
import com.peartube.app.AccountState
import com.peartube.app.AccountSyncStatus
import com.peartube.app.AcquireJob
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogEpisode
import com.peartube.app.CatalogTitleDetail
import com.peartube.app.DebridProviderType
import com.peartube.app.DiscoverBrowseResult
import com.peartube.app.DiscoverChannelResult
import com.peartube.app.DiscoverCreator
import com.peartube.app.DiscoverFeed
import com.peartube.app.DiscoverItem
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalGlobalHit
import com.peartube.app.ExternalImageCache
import com.peartube.app.ExternalPlayResult
import com.peartube.app.ExternalSaveState
import com.peartube.app.ExternalSearchResult
import com.peartube.app.ExternalStreamingConfig
import com.peartube.app.ExternalTestResult
import com.peartube.app.GlobalHit
import com.peartube.app.GlobalSearch
import com.peartube.app.IdentityInfo
import com.peartube.app.JobListOrder
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.LocalStreamProxy
import com.peartube.app.LoopbackApi
import com.peartube.app.MusicMeta
import com.peartube.app.PairEvent
import com.peartube.app.PairStatus
import com.peartube.app.PendingLocalMigration
import com.peartube.app.PlaybackFailureKind
import com.peartube.app.Settings
import com.peartube.app.SourceSpec
import com.peartube.app.Status
import com.peartube.app.MediaSegments
import com.peartube.app.SkipPrompt
import com.peartube.app.StreamRecoveryAction
import com.peartube.app.TrackRow
import com.peartube.app.VaultStatus
import com.peartube.app.VideoChapter
import com.peartube.app.VideoStoryboard
import com.peartube.app.VideoQualityOption
import com.peartube.app.WatchProgress
import com.peartube.app.classifyPlaybackError
import com.peartube.app.detectSkipCreditsOrNextPrompt
import com.peartube.app.normalizePlaybackChapters
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.IpcByteSource
import com.peartube.shared.isP2PMediaTarget
import com.peartube.shared.isPlayableEntryTarget
import com.peartube.app.browseCatalog
import com.peartube.app.CATALOG_SEARCH_LIMIT_MS
import com.peartube.app.CATALOG_SEARCH_READ_TIMEOUT_MS
import com.peartube.app.CatalogSearchRequests
import com.peartube.app.searchCatalogProgressively
import com.peartube.app.buildRelatedDiscoverQueueItems
import com.peartube.app.fetchSegments
import com.peartube.app.findIn
import com.peartube.app.getCatalogTitle
import com.peartube.app.getSimilarCatalog
import com.peartube.app.getExternalConfig
import com.peartube.app.isUpstreamBadRequestFailure
import com.peartube.app.normalizeDiscoverUrlKey
import com.peartube.app.player.AudioFile
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerState
import com.peartube.app.playExternalTitle
import com.peartube.app.nextStreamRecoveryAction
import com.peartube.app.recordWatchedDiscoverUrl
import com.peartube.app.refreshExternalStream
import com.peartube.app.shouldRetryRefreshedStreamUrl
import com.peartube.app.resolveExternalCandidate
import com.peartube.app.saveExternalStream
import com.peartube.app.searchExternalStreams
import com.peartube.app.streamRecoveryExhaustedMessage
import com.peartube.app.testExternalTarget
import com.peartube.app.updateExternalConfig
import com.peartube.shared.DiscoverAccountKeyLogic
import com.peartube.shared.PlainRead
import com.peartube.shared.SealedFile
import com.peartube.shared.SealedFurthest
import com.peartube.shared.SealedFurthestStore
import com.peartube.shared.SimilarTitlesLogic
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URI
import java.net.URLEncoder
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.random.Random

enum class TvTab(val label: String) {
    Home("Home"),
    Library("Watch"),
    Listen("Listen"),
    Discover("Discover"),
    Search("Search"),
    Account("Account"),
    Providers("Providers"),
}

enum class TvLibraryFilter(val label: String) {
    Movies("Movies"),
    Shows("TV Shows"),
    Clips("Clips"),
    History("History"),
}

sealed interface TvRoute {
    data object Main : TvRoute
    data object WatchHistory : TvRoute
    data class TitleDetail(
        val imdbId: String,
        val type: String = "movie",
        val fallbackTitle: String = "",
        val year: Int? = null,
        val posterUrl: String = "",
        val backdropUrl: String = "",
        val localTileKey: String? = null,
        val initialSeason: Int? = null,
        val initialEpisode: Int? = null,
    ) : TvRoute
    data class LibraryShowDetail(val tileKey: String) : TvRoute
    data class LibraryVideoDetail(val tileKey: String) : TvRoute
    data class AlbumDetail(val tileKey: String) : TvRoute
    data class ExternalVideo(
        val url: String,
        val source: String = "",
        val fallbackTitle: String = "",
    ) : TvRoute
    data class CreatorChannel(
        val url: String,
        val source: String = "",
        val fallbackName: String = "",
        val creatorId: String = "",
    ) : TvRoute
    data class ShelfBrowse(
        val shelfId: String,
        val title: String,
        val type: String,
        val list: String = "top",
        val genre: String = "",
    ) : TvRoute
}

data class TvShelfBrowseState(
    val route: TvRoute.ShelfBrowse? = null,
    val items: List<CatalogBrowseItem> = emptyList(),
    val busy: Boolean = false,
    val loadingMore: Boolean = false,
    val hasMore: Boolean = true,
    val nextSkip: Int = 0,
    val error: String? = null,
)

sealed interface TvOverlay {
    data object None : TvOverlay
    data object CastQr : TvOverlay
    data object SourcesPicker : TvOverlay
    data object VideoQueue : TvOverlay
    data object PairApprove : TvOverlay
    data object VaultUnlock : TvOverlay
}

enum class TvPlaybackKind {
    Cast,
    Local,
    External,
}

private const val TV_MAX_STREAM_FALLBACK_CANDIDATES = 5

data class TvPlaybackRecoveryState(
    val active: Boolean = false,
    val statusText: String = "",
    val exhausted: Boolean = false,
    val exhaustedMessage: String = "",
)

data class ActiveExternalPlayback(
    val token: String = "",
    val id: String = "",
    val title: String = "",
    val year: Int? = null,
    val provider: String = "",
    val canSaveToPearTube: Boolean = false,
    val homeRelayConfigured: Boolean = false,
    val saved: Boolean = false,
    val savedTarget: String? = null,
    val discoverUrl: String = "",
    val discoverSource: String = "",
    val discoverCreatorName: String = "",
    val discoverChapters: List<VideoChapter> = emptyList(),
    val discoverStoryboard: VideoStoryboard? = null,
    /** The watch result that opened a Discover video. The save state of that video decides [saved]. */
    val discoverWatch: DiscoverWatchResult? = null,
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
) {
    val isDiscoverVideo: Boolean
        get() = discoverUrl.isNotBlank()
    val hasSearchTarget: Boolean
        get() = discoverUrl.isBlank() && (imdbId.isNotBlank() || id.isNotBlank() || title.isNotBlank())
}

data class TvCanonicalMediaIdentity(
    val imdbId: String = "",
    val mediaType: String = "",
    val isMovie: Boolean = false,
    val title: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
) {
    val isCanonicalEpisode: Boolean
        get() = !isMovie && season != null && episode != null && season > 0 && episode > 0
}

/** A video's blocks as the player reads them over the binary engine bridge: the node's key for it, and its size. */
data class TvDirectSource(val key: String, val size: Long)

data class TvActivePlayback(
    val kind: TvPlaybackKind,
    val title: String,
    val streamUrl: String,
    val mode: String = "http",
    val startPositionMs: Long = 0L,
    val entry: Entry? = null,
    val external: ActiveExternalPlayback? = null,
    val castCommandSeq: Long? = null,
    val castSource: TvDirectSource? = null,
    val sessionId: Long = TvStateLogic.nextPlaybackSessionId(),
    val canonicalTarget: TvCanonicalMediaIdentity? = null,
) {
    val shouldReportCastState: Boolean get() = kind == TvPlaybackKind.Cast
    internal val audioFile: AudioFile
        get() = AudioFile(
            key = entry?.key ?: castSource?.key ?: streamUrl,
            externalId = external?.id,
            candidateId = external?.currentCandidateId,
            externalSize = external?.currentSizeBytes,
        )
}

data class TvPickerReplacementPlan(
    val preserveQueue: Boolean,
    val staleReplacement: Boolean,
    val canonicalTarget: TvCanonicalMediaIdentity? = null,
)

data class TvExternalSourcesTarget(
    val id: String = "",
    val imdbId: String = "",
    val type: String = "movie",
    val title: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val query: String = "",
    val replacePlaybackSessionId: Long? = null,
    val replaceQueueItem: TvVideoQueueItem? = null,
) {
    val displayTitle: String
        get() = buildString {
            append(title.ifBlank { imdbId.ifBlank { query.ifBlank { "Sources" } } })
            if (season != null && episode != null) {
                append(" · S%02dE%02d".format(Locale.ROOT, season, episode))
            }
        }
}

data class TvSegmentsLookupSpec(
    val mediaKey: String,
    val imdbId: String,
    val season: Int?,
    val episode: Int?,
    val isMovie: Boolean,
)

data class TvPlaybackSegmentsState(
    val sessionId: Long = 0L,
    val mediaKey: String = "",
    val segments: MediaSegments? = null,
    val loading: Boolean = false,
)

data class TvPromptReadinessState(
    val pendingSeekMs: Long? = null,
    val awaitingSeekGeneration: Long = 0L,
    val hasPresentedFrame: Boolean = false,
)

class TvSegmentsSessionController {
    private val _state = MutableStateFlow(TvPlaybackSegmentsState())
    val state: StateFlow<TvPlaybackSegmentsState> = _state.asStateFlow()

    private var fetchJob: Job? = null
    private var fetchMediaKey: String = ""
    private var fetchOwnerSessionId: Long = 0L

    fun clear() {
        fetchJob?.cancel()
        fetchJob = null
        fetchMediaKey = ""
        fetchOwnerSessionId = 0L
        _state.value = TvPlaybackSegmentsState()
    }

    fun loadForPlayback(
        scope: CoroutineScope,
        playback: TvActivePlayback?,
        currentActiveSessionId: () -> Long?,
        fetcher: suspend (TvSegmentsLookupSpec) -> MediaSegments?,
    ) {
        val spec = TvStateLogic.segmentsLookupSpec(playback)
        if (playback == null || spec == null) {
            clear()
            return
        }
        val current = _state.value
        if (fetchMediaKey == spec.mediaKey && fetchJob?.isActive == true) {
            fetchOwnerSessionId = playback.sessionId
            _state.value = current.copy(
                sessionId = playback.sessionId,
                mediaKey = spec.mediaKey,
                loading = true,
            )
            return
        }
        if (current.mediaKey == spec.mediaKey && current.segments != null) {
            fetchMediaKey = spec.mediaKey
            fetchOwnerSessionId = playback.sessionId
            _state.value = current.copy(
                sessionId = playback.sessionId,
                loading = false,
            )
            return
        }
        fetchJob?.cancel()
        fetchMediaKey = spec.mediaKey
        fetchOwnerSessionId = playback.sessionId
        _state.value = TvPlaybackSegmentsState(
            sessionId = playback.sessionId,
            mediaKey = spec.mediaKey,
            segments = null,
            loading = true,
        )
        fetchJob = scope.launch {
            val fetched = fetcher(spec)
            val ownerSessionId = fetchOwnerSessionId
            if (fetchMediaKey == spec.mediaKey && currentActiveSessionId() == ownerSessionId) {
                _state.value = TvPlaybackSegmentsState(
                    sessionId = ownerSessionId,
                    mediaKey = spec.mediaKey,
                    segments = fetched,
                    loading = false,
                )
            }
        }
    }
}

data class TvPromptReadinessStep(
    val state: TvPromptReadinessState,
    val seekToMs: Long? = null,
    val promptReady: Boolean = false,
)

/** How long an empty sources answer can still change: IDLE_MS of src/search.js, the engine's life of a lookup. */
private const val LATE_RELAY_MS = 60_000L

data class TvExternalSearchState(
    val target: TvExternalSourcesTarget? = null,
    val busy: Boolean = false,
    /** The answer was empty, but the engine still asks each relay that connects. */
    val stillLooking: Boolean = false,
    val result: ExternalSearchResult? = null,
    val error: String? = null,
    val resolvingCandidateId: String? = null,
    val savingCandidateId: String? = null,
)

data class TvCatalogSearchState(
    val query: String = "",
    val busy: Boolean = false,
    val movies: List<CatalogBrowseItem> = emptyList(),
    val series: List<CatalogBrowseItem> = emptyList(),
    val externalCandidates: List<ExternalCandidate> = emptyList(),
    val externalBusy: Boolean = false,
    val homeRelayConfigured: Boolean = false,
    val error: String? = null,
    /** Why the movies and shows catalog found nothing for [query]; shown beside library matches too. */
    val catalogError: String? = null,
    /** The catalog's own note for [query], such as clearnet metadata being off. */
    val note: String? = null,
)

data class TvTitleDetailState(
    val imdbId: String = "",
    val type: String = "movie",
    val busy: Boolean = false,
    val detail: CatalogTitleDetail? = null,
    val similar: List<CatalogBrowseItem> = emptyList(),
    val similarBusy: Boolean = false,
    val error: String? = null,
)

data class TvMusicPlayerState(
    val albumTitle: String = "",
    val artist: String = "",
    val trackTitle: String = "",
    val queue: List<TrackRow> = emptyList(),
    val index: Int = 0,
    val playing: Boolean = false,
    val buffering: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val error: String? = null,
    val isCast: Boolean = false,
    val castMode: String? = null,
    val castCommandSeq: Long? = null,
    val artUrl: String = "",
    val seed: Long = 7L,
    val monogram: String = "PT",
    val expanded: Boolean = false,
    val audioCodec: String? = null,
    val audioOutput: String? = null,
) {
    val currentTrack: TrackRow? get() = queue.getOrNull(index)
    val displayTitle: String
        get() = trackTitle.ifBlank { currentTrack?.name.orEmpty() }
    val isActive: Boolean get() = currentTrack != null || (isCast && displayTitle.isNotBlank())
    val isCastActive: Boolean get() = isCast && isActive
}

enum class TvVideoQueueItemKind {
    Local,
    External,
    DiscoverVideo,
}

data class TvVideoQueueItem(
    val kind: TvVideoQueueItemKind,
    val title: String,
    val subtitle: String = "",
    val entry: Entry? = null,
    val externalId: String = "",
    val imdbId: String = "",
    val mediaType: String = "movie",
    val showTitle: String = "",
    val year: Int? = null,
    val season: Int? = null,
    val episode: Int? = null,
    val query: String = "",
    val preferExternal: Boolean = false,
    val queueItemId: String = TvStateLogic.nextQueueItemId(),
    val discoverUrl: String = "",
    val discoverSource: String = "",
    val discoverCreator: String = "",
    val discoverThumbnail: String = "",
) {
    val prewarmDedupeKey: String
        get() = when (kind) {
            TvVideoQueueItemKind.Local -> "local:${entry?.key.orEmpty()}"
            TvVideoQueueItemKind.External -> {
                val canonical = TvStateLogic.buildCanonicalExternalId(
                    id = externalId,
                    imdbId = imdbId,
                    season = season,
                    episode = episode,
                )
                "ext:${if (preferExternal) "1:" else "0:"}${canonical.ifBlank { "$mediaType:$title:$season:$episode" }}"
            }
            TvVideoQueueItemKind.DiscoverVideo -> "discover:${normalizeDiscoverUrlKey(discoverUrl)}"
        }

    companion object {
        fun fromLibraryEntry(
            entry: Entry,
            titleOverride: String? = null,
            subtitle: String = "",
        ): TvVideoQueueItem {
            val displayTitle = titleOverride?.takeIf { it.isNotBlank() }
                ?: if (entry.isEpisode) {
                    val base = entry.baseTitle.ifBlank { entry.title }
                    if (base.contains(entry.episodeLabel, ignoreCase = true)) base else "$base · ${entry.episodeLabel}"
                } else {
                    entry.title
                }
            val effectiveSub = subtitle.ifBlank {
                if (entry.isEpisode) entry.episodeLabel
                else listOfNotNull(entry.year, "Library").joinToString(" · ")
            }
            return TvVideoQueueItem(
                kind = TvVideoQueueItemKind.Local,
                title = displayTitle,
                subtitle = effectiveSub,
                entry = entry,
                externalId = entry.id,
                mediaType = if (entry.isEpisode) "series" else "movie",
                showTitle = entry.baseTitle.ifBlank { entry.title },
                year = entry.year?.toIntOrNull(),
                season = entry.season,
                episode = entry.episode,
            )
        }

        fun fromCatalogEpisode(
            imdbId: String,
            showTitle: String,
            year: Int? = null,
            ep: CatalogEpisode,
            localEntry: Entry? = null,
        ): TvVideoQueueItem {
            val code = ep.codeLabel
            val epSuffix = ep.title.trim().takeIf { it.isNotEmpty() && !it.equals("Episode ${ep.episode}", ignoreCase = true) }
            val displayTitle = buildString {
                append(showTitle.ifBlank { imdbId })
                append(" · ")
                append(code)
                if (epSuffix != null) {
                    append(" — ")
                    append(epSuffix)
                }
            }
            if (localEntry != null && isPlayableEntryTarget(localEntry.key, localEntry.streamUrl, localEntry.locked, localEntry.sourceKind)) {
                return TvVideoQueueItem(
                    kind = TvVideoQueueItemKind.Local,
                    title = displayTitle,
                    subtitle = "$code · Library",
                    entry = localEntry,
                    externalId = ep.id.ifBlank { TvStateLogic.buildCanonicalExternalId("", imdbId, ep.season, ep.episode) },
                    imdbId = imdbId,
                    mediaType = "series",
                    showTitle = showTitle,
                    year = year,
                    season = ep.season,
                    episode = ep.episode,
                )
            }
            val canonicalId = TvStateLogic.buildCanonicalExternalId(
                id = ep.id,
                imdbId = imdbId,
                season = ep.season,
                episode = ep.episode,
            )
            return TvVideoQueueItem(
                kind = TvVideoQueueItemKind.External,
                title = displayTitle,
                subtitle = if (ep.inLibrary) "$code · Library" else code,
                entry = null,
                externalId = canonicalId,
                imdbId = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim(),
                mediaType = "series",
                showTitle = showTitle.ifBlank { imdbId },
                year = year,
                season = ep.season,
                episode = ep.episode,
            )
        }

        fun fromCatalogMovie(
            imdbId: String,
            id: String = "",
            title: String,
            year: Int? = null,
            localEntry: Entry? = null,
        ): TvVideoQueueItem {
            if (localEntry != null && isPlayableEntryTarget(localEntry.key, localEntry.streamUrl, localEntry.locked, localEntry.sourceKind)) {
                return fromLibraryEntry(
                    entry = localEntry,
                    titleOverride = title,
                    subtitle = listOfNotNull(year?.toString(), "Library").joinToString(" · "),
                )
            }
            val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
            val canonicalId = TvStateLogic.buildCanonicalExternalId(
                id = id,
                imdbId = cleanImdb,
                season = null,
                episode = null,
            )
            return TvVideoQueueItem(
                kind = TvVideoQueueItemKind.External,
                title = title.ifBlank { cleanImdb.ifBlank { "Movie" } },
                subtitle = listOfNotNull(year?.toString(), "Movie").joinToString(" · "),
                entry = null,
                externalId = canonicalId,
                imdbId = cleanImdb,
                mediaType = "movie",
                showTitle = title.ifBlank { cleanImdb },
                year = year,
            )
        }

        fun fromDiscoverWatch(watch: DiscoverWatchResult): TvVideoQueueItem {
            val sourceTag = watch.source.trim().lowercase(Locale.ROOT)
            val subtitle = listOfNotNull(
                watch.creator.displayName.takeIf { it.isNotBlank() },
                tvSourceDisplayLabel(sourceTag),
            ).joinToString(" · ")
            return TvVideoQueueItem(
                kind = TvVideoQueueItemKind.DiscoverVideo,
                title = watch.title.ifBlank { "Video" },
                subtitle = subtitle,
                entry = null,
                externalId = watch.acquireId.ifBlank { watch.id }.ifBlank { watch.webpageUrl },
                mediaType = "video",
                showTitle = watch.creator.displayName,
                discoverUrl = watch.webpageUrl.trim(),
                discoverSource = sourceTag,
                discoverCreator = watch.creator.displayName,
                discoverThumbnail = watch.thumbnail,
            )
        }

        fun fromDiscoverItem(item: DiscoverItem): TvVideoQueueItem {
            val sourceTag = item.source.trim().lowercase(Locale.ROOT)
            val subtitle = listOfNotNull(
                item.creatorName.takeIf { it.isNotBlank() },
                tvSourceDisplayLabel(sourceTag),
            ).joinToString(" · ")
            return TvVideoQueueItem(
                kind = TvVideoQueueItemKind.DiscoverVideo,
                title = item.title.ifBlank { item.url },
                subtitle = subtitle,
                entry = null,
                externalId = item.acquireId.ifBlank { item.id }.ifBlank { item.url },
                mediaType = "video",
                showTitle = item.creatorName,
                discoverUrl = item.url.trim(),
                discoverSource = sourceTag,
                discoverCreator = item.creatorName,
                discoverThumbnail = item.thumbnail,
            )
        }

        fun fromActivePlayback(playback: TvActivePlayback): TvVideoQueueItem? {
            if (playback.kind == TvPlaybackKind.Cast) return null
            if (playback.kind == TvPlaybackKind.Local) {
                val entry = playback.entry ?: return null
                return fromLibraryEntry(entry, titleOverride = playback.title)
            }
            val ext = playback.external
            if (ext != null && ext.isDiscoverVideo) {
                val sourceTag = ext.discoverSource.ifBlank { ext.provider }.trim().lowercase(Locale.ROOT)
                return TvVideoQueueItem(
                    kind = TvVideoQueueItemKind.DiscoverVideo,
                    title = playback.title,
                    subtitle = listOfNotNull(
                        ext.discoverCreatorName.takeIf { it.isNotBlank() },
                        tvSourceDisplayLabel(sourceTag),
                    ).joinToString(" · "),
                    entry = null,
                    externalId = ext.id,
                    mediaType = "video",
                    showTitle = ext.discoverCreatorName,
                    discoverUrl = ext.discoverUrl,
                    discoverSource = sourceTag,
                    discoverCreator = ext.discoverCreatorName,
                )
            }
            val entry = playback.entry
            val isEp = entry?.season != null && entry.episode != null
            val rawId = ext?.id?.takeIf { it.isNotBlank() } ?: entry?.id.orEmpty()
            val imdb = ext?.imdbId?.takeIf { it.isNotBlank() }
                ?: rawId.removePrefix("imdb:").substringBefore(':').takeIf { it.startsWith("tt", ignoreCase = true) }.orEmpty()
            return TvVideoQueueItem(
                kind = TvVideoQueueItemKind.External,
                title = playback.title,
                subtitle = if (isEp) entry.episodeLabel else "Now playing",
                entry = null,
                externalId = rawId,
                imdbId = imdb,
                mediaType = if (isEp) "series" else "movie",
                showTitle = entry?.baseTitle?.ifBlank { playback.title } ?: playback.title,
                year = ext?.year ?: entry?.year?.toIntOrNull(),
                season = ext?.season ?: entry?.season,
                episode = ext?.episode ?: entry?.episode,
            )
        }
    }
}

data class TvVideoQueueState(
    val items: List<TvVideoQueueItem> = emptyList(),
    val currentIndex: Int = -1,
    val shuffleMode: Boolean = false,
    val sourceLabel: String = "",
) {
    val currentItem: TvVideoQueueItem? get() = items.getOrNull(currentIndex)
    val nextItem: TvVideoQueueItem? get() = if (currentIndex >= 0) items.getOrNull(currentIndex + 1) else null
    val hasNext: Boolean get() = nextItem != null
    val upcomingItems: List<TvVideoQueueItem>
        get() = when {
            currentIndex in items.indices && currentIndex + 1 < items.size -> items.subList(currentIndex + 1, items.size)
            currentIndex < 0 -> items
            else -> emptyList()
        }
    val remainingCount: Int get() = upcomingItems.size
    val isActive: Boolean get() = currentIndex in items.indices
}

data class TvNavState(
    val activeTab: TvTab = TvTab.Home,
    val backStack: List<TvRoute> = listOf(TvRoute.Main),
    val overlay: TvOverlay = TvOverlay.None,
) {
    val currentRoute: TvRoute get() = backStack.lastOrNull() ?: TvRoute.Main
}

/**
 * Pure JVM-testable state transitions and sync merge rules for Android TV.
 */
object TvStateLogic {
    private val playbackSessionCounter = AtomicLong(1L)
    private val queueItemCounter = AtomicLong(1L)

    fun nextPlaybackSessionId(): Long = playbackSessionCounter.getAndIncrement()

    /** What Back does in the player, first match wins. A pending chapter-snap scrub cancels before anything else. */
    enum class PlayerBack { CancelScrub, CancelUpNext, CloseSheet, DismissSkip, CloseMore, HideHud, Stop }

    fun playerBackAction(
        scrubPending: Boolean,
        upNextCountdown: Boolean,
        sheetOpen: Boolean,
        skipPromptWithHudHidden: Boolean,
        hudVisibleWhilePlaying: Boolean,
        moreOpen: Boolean = false,
    ): PlayerBack = when {
        scrubPending -> PlayerBack.CancelScrub
        upNextCountdown -> PlayerBack.CancelUpNext
        sheetOpen -> PlayerBack.CloseSheet
        moreOpen -> PlayerBack.CloseMore
        skipPromptWithHudHidden -> PlayerBack.DismissSkip
        hudVisibleWhilePlaying -> PlayerBack.HideHud
        else -> PlayerBack.Stop
    }

    /**
     * The chapter furthest-position key: `ext:<url>` for a Discover title (stable across quality switches,
     * which change the synthetic entry key), else the library entry key.
     */
    fun chapterFurthestKey(entryKey: String?, discoverUrl: String?): String? =
        discoverUrl?.takeIf { it.isNotBlank() }?.let { "ext:$it" } ?: entryKey?.takeIf { it.isNotBlank() }

    /** The blocks a cast reads over the binary bridge, or null for its HTTP stream URL. */
    fun castDirectSource(source: TvDirectSource?, streamUrl: String, binaryBridge: Boolean): TvDirectSource? =
        source?.takeIf { binaryBridge && isP2PMediaTarget(it.key, streamUrl) }

    /** The blocks a playback reads over the binary bridge, a cast like library playback, or null for its HTTP URL. */
    fun directSource(play: TvActivePlayback, binaryBridge: Boolean): TvDirectSource? {
        if (play.kind == TvPlaybackKind.Cast) return castDirectSource(play.castSource, play.streamUrl, binaryBridge)
        val entry = play.entry ?: return null
        if (!binaryBridge || !isP2PMediaTarget(entry.key, play.streamUrl, entry.locked, entry.sourceKind)) return null
        return TvDirectSource(entry.key, entry.size)
    }

    fun nextQueueItemId(): String = "vq-${queueItemCounter.getAndIncrement()}"

    fun sortLibraryEpisodes(tile: LibraryTile, startSeason: Int? = null): List<Entry> {
        val playable = tile.items
            .map { it.entry }
            .filter { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) }
            .distinctBy { it.key }
        val regular = playable.filter { (it.season ?: 1) > 0 }
        val pool = if ((startSeason == null || startSeason > 0) && regular.isNotEmpty()) regular else playable
        return pool.sortedWith(
            compareBy<Entry>(
                { it.season ?: Int.MAX_VALUE },
                { it.episode ?: Int.MAX_VALUE },
                { it.title.lowercase(Locale.ROOT) },
            ),
        )
    }

    fun sortCatalogEpisodes(
        episodes: List<CatalogEpisode>,
        startSeason: Int? = null,
    ): List<CatalogEpisode> {
        val regular = episodes.filter { it.season > 0 }
        val pool = if ((startSeason == null || startSeason > 0) && regular.isNotEmpty()) regular else episodes
        return pool.sortedWith(
            compareBy<CatalogEpisode>(
                { it.season },
                { it.episode },
                { it.id },
            ),
        )
    }

    fun buildLibrarySeriesQueue(tile: LibraryTile, startSeason: Int? = null): List<TvVideoQueueItem> =
        sortLibraryEpisodes(tile, startSeason = startSeason).map { ep ->
            val label = if (ep.isEpisode) "${tile.title} · ${ep.episodeLabel}" else ep.title
            val sub = if (ep.isEpisode) "${ep.episodeLabel} · Library" else "Library"
            TvVideoQueueItem.fromLibraryEntry(entry = ep, titleOverride = label, subtitle = sub)
        }

    fun buildCatalogSeriesQueue(
        imdbId: String,
        showTitle: String,
        year: Int? = null,
        episodes: List<CatalogEpisode>,
        localTile: LibraryTile? = null,
        startSeason: Int? = null,
    ): List<TvVideoQueueItem> {
        val localBySe = localTile?.items
            ?.map { it.entry }
            ?.filter { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) && it.season != null && it.episode != null }
            ?.associateBy { (it.season ?: -1) to (it.episode ?: -1) }
            .orEmpty()
        return sortCatalogEpisodes(episodes, startSeason = startSeason).map { ep ->
            val localMatch = localBySe[ep.season to ep.episode]
            TvVideoQueueItem.fromCatalogEpisode(
                imdbId = imdbId,
                showTitle = showTitle,
                year = year,
                ep = ep,
                localEntry = localMatch,
            )
        }
    }

    private val seasonEpisodePattern = Regex("""(?i)\bS(\d{1,2})\s*E(\d{1,3})\b|\b(\d{1,2})x(\d{1,3})\b""")

    fun parseSeasonEpisodeFromTitle(text: String): Pair<Int, Int>? {
        val m = seasonEpisodePattern.find(text) ?: return null
        val s = (m.groupValues[1].ifEmpty { m.groupValues[3] }).toIntOrNull() ?: return null
        val e = (m.groupValues[2].ifEmpty { m.groupValues[4] }).toIntOrNull() ?: return null
        if (s < 0 || e <= 0) return null
        return s to e
    }

    fun buildFallbackNextEpisodeQueue(
        imdbId: String,
        showTitle: String,
        year: Int? = null,
        season: Int,
        episode: Int,
        currentEntry: Entry? = null,
        localTile: LibraryTile? = null,
    ): List<TvVideoQueueItem> {
        if (season < 0 || episode <= 0) return emptyList()
        val cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
            .takeIf { it.startsWith("tt", ignoreCase = true) && it.length > 2 }.orEmpty()
        val cleanShow = TvRecentWatchLogic.stripEpisodeSuffix(showTitle).trim()
            .ifBlank { showTitle.trim() }
            .ifBlank { cleanImdb }
        val nextEpNum = episode + 1
        val curCode = "S%02dE%02d".format(Locale.ROOT, season, episode)
        val nextCode = "S%02dE%02d".format(Locale.ROOT, season, nextEpNum)
        val localNext = localTile?.items
            ?.map { it.entry }
            ?.firstOrNull { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) && it.season == season && it.episode == nextEpNum }
        if (cleanImdb.isEmpty() && localNext == null && cleanShow.isBlank()) return emptyList()
        val curItem = if (currentEntry != null && currentEntry.local && isPlayableEntryTarget(currentEntry.key, currentEntry.streamUrl, currentEntry.locked, currentEntry.sourceKind)) {
            TvVideoQueueItem.fromLibraryEntry(
                entry = currentEntry,
                titleOverride = "$cleanShow · $curCode",
                subtitle = "$curCode · Library",
            )
        } else {
            TvVideoQueueItem(
                kind = TvVideoQueueItemKind.External,
                title = "$cleanShow · $curCode",
                subtitle = curCode,
                externalId = buildCanonicalExternalId(id = "", imdbId = cleanImdb, season = season, episode = episode),
                imdbId = cleanImdb,
                mediaType = "series",
                showTitle = cleanShow,
                year = year,
                season = season,
                episode = episode,
                query = if (cleanImdb.isEmpty()) "$cleanShow $curCode" else "",
            )
        }
        val nextItem = if (localNext != null) {
            TvVideoQueueItem.fromLibraryEntry(
                entry = localNext,
                titleOverride = "$cleanShow · $nextCode",
                subtitle = "$nextCode · Library",
            )
        } else {
            TvVideoQueueItem(
                kind = TvVideoQueueItemKind.External,
                title = "$cleanShow · $nextCode",
                subtitle = nextCode,
                externalId = buildCanonicalExternalId(id = "", imdbId = cleanImdb, season = season, episode = nextEpNum),
                imdbId = cleanImdb,
                mediaType = "series",
                showTitle = cleanShow,
                year = year,
                season = season,
                episode = nextEpNum,
                query = if (cleanImdb.isEmpty()) "$cleanShow $nextCode" else "",
            )
        }
        return listOf(curItem, nextItem)
    }

    fun fallbackNextEpisodeItem(
        playback: TvActivePlayback,
        localTile: LibraryTile? = null,
    ): TvVideoQueueItem? {
        if (playback.kind == TvPlaybackKind.Cast) return null
        val ext = playback.external
        if (ext != null && ext.discoverUrl.isNotBlank()) return null
        val entry = playback.entry
        val parsedSe = parseSeasonEpisodeFromTitle(playback.title)
            ?: entry?.title?.let(::parseSeasonEpisodeFromTitle)
        val season = ext?.season ?: entry?.season ?: parsedSe?.first ?: return null
        val episode = ext?.episode ?: entry?.episode ?: parsedSe?.second ?: return null
        val imdb = TvRecentWatchLogic.normalizeImdbId(
            ext?.imdbId?.ifBlank { ext.id } ?: entry?.id.orEmpty(),
        ).takeIf { it.startsWith("tt", ignoreCase = true) && it.length > 2 }.orEmpty()
        val showTitle = TvRecentWatchLogic.stripEpisodeSuffix(
            entry?.baseTitle?.ifBlank { playback.title } ?: playback.title,
        ).ifBlank { playback.title }
        val year = ext?.year ?: entry?.year?.take(4)?.toIntOrNull()
        val pair = buildFallbackNextEpisodeQueue(
            imdbId = imdb,
            showTitle = showTitle,
            year = year,
            season = season,
            episode = episode,
            currentEntry = entry,
            localTile = localTile,
        )
        return pair.getOrNull(1)
    }

    fun buildDiscoverVideoQueue(
        watch: DiscoverWatchResult,
        watchedUrls: Set<String>,
        maxItems: Int = 20,
    ): TvVideoQueueState {
        val related = buildRelatedDiscoverQueueItems(
            related = watch.related,
            currentUrl = watch.webpageUrl,
            watchedUrls = watchedUrls,
            maxItems = maxItems,
        )
        if (related.isEmpty()) return TvVideoQueueState()
        val items = listOf(TvVideoQueueItem.fromDiscoverWatch(watch)) + related.map(TvVideoQueueItem::fromDiscoverItem)
        val label = watch.creator.displayName.ifBlank { tvSourceDisplayLabel(watch.source) }
        return startVideoQueue(items = items, startIndex = 0, shuffle = false, label = label)
    }

    fun appendDiscoverRelatedToQueue(
        state: TvVideoQueueState,
        watch: DiscoverWatchResult,
        watchedUrls: Set<String>,
        maxTotal: Int = 50,
    ): TvVideoQueueState {
        if (!state.isActive) return buildDiscoverVideoQueue(watch, watchedUrls)
        val budget = (maxTotal - state.items.size).coerceAtLeast(0)
        if (budget <= 0) return state
        val existingUrls = state.items.mapNotNull { it.discoverUrl.takeIf { u -> u.isNotBlank() } }.toSet()
        val additions = buildRelatedDiscoverQueueItems(
            related = watch.related,
            currentUrl = watch.webpageUrl,
            watchedUrls = watchedUrls,
            existingUrls = existingUrls,
            maxItems = budget,
        )
        if (additions.isEmpty()) return state
        return state.copy(items = state.items + additions.map(TvVideoQueueItem::fromDiscoverItem))
    }

    fun isActivePlaybackSameEpisode(
        activePlayback: TvActivePlayback?,
        imdbId: String,
        season: Int,
        episode: Int,
    ): Boolean {
        val active = activePlayback ?: return false
        if (active.kind == TvPlaybackKind.Cast) return false
        val targetImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        if (targetImdb.isEmpty()) return false
        val activeImdb = listOf(
            active.external?.imdbId.orEmpty(),
            active.external?.id.orEmpty(),
            active.entry?.id.orEmpty(),
        ).firstNotNullOfOrNull { raw ->
            TvRecentWatchLogic.normalizeImdbId(raw).takeIf { it.isNotEmpty() }
        }.orEmpty()
        val activeSeason = active.external?.season ?: active.entry?.season
        val activeEpisode = active.external?.episode ?: active.entry?.episode
        return activeImdb == targetImdb && activeSeason == season && activeEpisode == episode
    }

    fun startVideoQueue(
        items: List<TvVideoQueueItem>,
        startIndex: Int = 0,
        shuffle: Boolean = false,
        label: String = "",
        random: Random = Random.Default,
    ): TvVideoQueueState {
        if (items.isEmpty()) return TvVideoQueueState()
        val ordered = if (shuffle) {
            if (startIndex in 1 until items.size) {
                val anchor = items[startIndex]
                val rest = items.filterIndexed { idx, _ -> idx != startIndex }.shuffled(random)
                listOf(anchor) + rest
            } else {
                items.shuffled(random)
            }
        } else {
            items
        }
        val idx = if (shuffle) 0 else startIndex.coerceIn(0, ordered.lastIndex)
        return TvVideoQueueState(
            items = ordered,
            currentIndex = idx,
            shuffleMode = shuffle,
            sourceLabel = label.trim(),
        )
    }

    fun enqueueVideo(
        state: TvVideoQueueState,
        item: TvVideoQueueItem,
        activePlayback: TvActivePlayback? = null,
        playNext: Boolean = false,
    ): TvVideoQueueState {
        if (state.isActive) {
            val updated = state.items.toMutableList()
            if (playNext) {
                val insertAt = (state.currentIndex + 1).coerceIn(0, updated.size)
                updated.add(insertAt, item)
            } else {
                updated.add(item)
            }
            return state.copy(items = updated)
        }
        val activeItem = activePlayback?.let { TvVideoQueueItem.fromActivePlayback(it) }
        if (activeItem != null) {
            return TvVideoQueueState(
                items = listOf(activeItem, item),
                currentIndex = 0,
                shuffleMode = false,
                sourceLabel = state.sourceLabel.ifBlank { "Up Next" },
            )
        }
        val updated = state.items.toMutableList()
        if (playNext) {
            updated.add(0, item)
        } else {
            updated.add(item)
        }
        return state.copy(
            items = updated,
            currentIndex = -1,
            sourceLabel = state.sourceLabel.ifBlank { "Up Next" },
        )
    }

    fun advanceVideoQueue(state: TvVideoQueueState): TvVideoQueueState {
        if (state.items.isEmpty()) return state
        val nextIdx = if (state.currentIndex < 0) 0 else state.currentIndex + 1
        if (nextIdx !in state.items.indices) return state
        return state.copy(currentIndex = nextIdx)
    }

    fun jumpVideoQueue(state: TvVideoQueueState, index: Int): TvVideoQueueState {
        if (index !in state.items.indices) return state
        return state.copy(currentIndex = index)
    }

    fun removeVideoQueueItem(state: TvVideoQueueState, index: Int): TvVideoQueueState {
        if (index !in state.items.indices) return state
        if (state.isActive && index == state.currentIndex) return state
        val updated = state.items.toMutableList().apply { removeAt(index) }
        if (updated.isEmpty()) return TvVideoQueueState()
        val nextIdx = when {
            !state.isActive -> -1
            index < state.currentIndex -> state.currentIndex - 1
            else -> state.currentIndex
        }
        return state.copy(items = updated, currentIndex = nextIdx)
    }

    fun shuffleUpcomingVideoQueue(
        state: TvVideoQueueState,
        random: Random = Random.Default,
    ): TvVideoQueueState {
        if (state.isActive) {
            val splitAt = state.currentIndex + 1
            if (splitAt >= state.items.size - 1) return state
            val head = state.items.subList(0, splitAt)
            val tail = state.items.subList(splitAt, state.items.size).shuffled(random)
            return state.copy(items = head + tail, shuffleMode = true)
        }
        if (state.items.size < 2) return state
        return state.copy(items = state.items.shuffled(random), shuffleMode = true)
    }

    fun clearUpcomingVideoQueue(state: TvVideoQueueState): TvVideoQueueState {
        val current = state.currentItem
        return if (current != null) {
            state.copy(items = listOf(current), currentIndex = 0, shuffleMode = false)
        } else {
            TvVideoQueueState()
        }
    }

    fun itemToPrewarm(state: TvVideoQueueState): TvVideoQueueItem? =
        if (state.isActive) state.nextItem else state.items.firstOrNull()

    fun nextItemForAutoAdvance(
        playbackKind: TvPlaybackKind?,
        queueState: TvVideoQueueState,
    ): TvVideoQueueItem? {
        if (playbackKind == null || playbackKind == TvPlaybackKind.Cast) return null
        return queueState.nextItem
    }

    fun attachPendingQueueToStandalonePlay(
        queueState: TvVideoQueueState,
        playingItem: TvVideoQueueItem,
    ): TvVideoQueueState {
        if (queueState.currentIndex == -1 && queueState.items.isNotEmpty()) {
            return queueState.copy(
                items = listOf(playingItem) + queueState.items,
                currentIndex = 0,
            )
        }
        return TvVideoQueueState()
    }

    fun markExternalSaved(
        current: TvActivePlayback?,
        token: String,
        savedTarget: String?,
    ): TvActivePlayback? {
        val cur = current ?: return null
        val ext = cur.external ?: return cur
        if (ext.token != token) return cur
        return cur.copy(external = ext.copy(saved = true, savedTarget = savedTarget))
    }

    fun selectTab(state: TvNavState, tab: TvTab): TvNavState =
        state.copy(
            activeTab = tab,
            backStack = listOf(TvRoute.Main),
            overlay = TvOverlay.None,
        )

    fun pushRoute(state: TvNavState, route: TvRoute): TvNavState =
        if (state.currentRoute == route) state.copy(overlay = TvOverlay.None)
        else state.copy(backStack = state.backStack + route, overlay = TvOverlay.None)

    fun openOverlay(state: TvNavState, overlay: TvOverlay): TvNavState =
        state.copy(overlay = overlay)

    fun dismissOverlay(state: TvNavState): TvNavState =
        state.copy(overlay = TvOverlay.None)

    /**
     * Handles Back from Leanback browse UI. Returns `null` when already at root Home with no overlay
     * so Activity may exit/minimize if appropriate.
     */
    fun navigateBack(state: TvNavState): TvNavState? = when {
        state.overlay != TvOverlay.None -> state.copy(overlay = TvOverlay.None)
        state.backStack.size > 1 -> state.copy(backStack = state.backStack.dropLast(1))
        state.activeTab != TvTab.Home -> state.copy(activeTab = TvTab.Home, backStack = listOf(TvRoute.Main))
        else -> null
    }

    fun shouldReportCastState(kind: TvPlaybackKind?): Boolean = kind == TvPlaybackKind.Cast

    data class StreamCloseAction(
        val saveWatchEntry: Entry? = null,
        val savePositionMs: Long = 0L,
        val saveDurationMs: Long = 0L,
        val reportCastIdle: Boolean = false,
    )

    fun planStreamClose(
        handle: Long,
        closingPlayback: TvActivePlayback?,
        positionMs: Long?,
        durationMs: Long?,
        allowReportCastIdle: Boolean = true,
    ): StreamCloseAction {
        if (handle == 0L || closingPlayback == null) return StreamCloseAction()
        val entry = closingPlayback.entry
        val saveWatch = if (closingPlayback.kind == TvPlaybackKind.Local && entry != null && positionMs != null) {
            entry
        } else {
            null
        }
        val reportIdle = allowReportCastIdle && shouldReportCastState(closingPlayback.kind)
        return StreamCloseAction(
            saveWatchEntry = saveWatch,
            savePositionMs = (positionMs ?: 0L).coerceAtLeast(0L),
            saveDurationMs = (durationMs ?: 0L).coerceAtLeast(0L),
            reportCastIdle = reportIdle,
        )
    }

    fun resolveSaveTarget(
        explicitTarget: String?,
        searchResultHomeRelay: Boolean,
        configHomeRelay: Boolean,
    ): String {
        val clean = explicitTarget?.trim()?.lowercase(Locale.ROOT)?.takeIf { it == "relay" || it == "local" }
        if (clean != null) return clean
        return if (searchResultHomeRelay || configHomeRelay) "relay" else "local"
    }

    fun needsLinkedChannelReopen(
        initialResolvedChannel: String,
        startedChannel: String,
    ): Boolean = initialResolvedChannel.isBlank() && startedChannel.isNotBlank()

    data class VaultReopenOutcome(
        val requiresManualUnlock: Boolean,
        val notice: String? = null,
    )

    fun evaluatePostReopenVault(
        wasConfiguredAndUnlocked: Boolean,
        reopenedStatus: VaultStatus,
    ): VaultReopenOutcome {
        if (wasConfiguredAndUnlocked && reopenedStatus.configured && reopenedStatus.locked) {
            return VaultReopenOutcome(
                requiresManualUnlock = true,
                notice = "Network settings applied. Unlock vault to resume syncing.",
            )
        }
        return VaultReopenOutcome(requiresManualUnlock = false, notice = null)
    }

    data class NetworkSettingsPlan(
        val hasAccount: Boolean,
        val shouldReopenNode: Boolean,
        val shouldUpdateCacheMax: Boolean,
        val shouldUpdateMetaToggles: Boolean,
        val shouldSyncAccountPrefs: Boolean,
    )

    fun hasTvAccount(settings: Settings, hasLinkedStorage: Boolean): Boolean =
        settings.hasSources || hasLinkedStorage

    fun planNetworkSettingsUpdate(
        prev: Settings,
        next: Settings,
        hasLinkedStorage: Boolean,
    ): NetworkSettingsPlan {
        val hasAccount = hasTvAccount(next, hasLinkedStorage)
        val nonCacheChanged = prev.lanDiscovery != next.lanDiscovery ||
            prev.privateRouting != next.privateRouting ||
            prev.p2pOnlyMetadata != next.p2pOnlyMetadata ||
            prev.seedFullMetadata != next.seedFullMetadata ||
            prev.metaSources != next.metaSources ||
            prev.relayThrough != next.relayThrough ||
            prev.bootstrap != next.bootstrap
        if (hasAccount) {
            return NetworkSettingsPlan(
                hasAccount = true,
                shouldReopenNode = nonCacheChanged,
                shouldUpdateCacheMax = !nonCacheChanged && prev.cacheMaxGb != next.cacheMaxGb,
                shouldUpdateMetaToggles = false,
                shouldSyncAccountPrefs = nonCacheChanged,
            )
        }
        return NetworkSettingsPlan(
            hasAccount = false,
            shouldReopenNode = false,
            shouldUpdateCacheMax = prev.cacheMaxGb != next.cacheMaxGb || !nonCacheChanged,
            shouldUpdateMetaToggles = prev.p2pOnlyMetadata != next.p2pOnlyMetadata ||
                prev.seedFullMetadata != next.seedFullMetadata,
            shouldSyncAccountPrefs = false,
        )
    }

    fun standaloneRestartRequiredForSettings(
        prev: Settings,
        next: Settings,
        p2pMetaAppliedLive: Boolean,
    ): Boolean {
        val nonLiveChanged = prev.lanDiscovery != next.lanDiscovery ||
            prev.privateRouting != next.privateRouting ||
            prev.metaSources != next.metaSources ||
            prev.relayThrough != next.relayThrough ||
            prev.bootstrap != next.bootstrap ||
            prev.seedFullMetadata != next.seedFullMetadata
        val p2pMetaPending = prev.p2pOnlyMetadata != next.p2pOnlyMetadata && !p2pMetaAppliedLive
        return nonLiveChanged || p2pMetaPending
    }

    fun networkApplyNotice(
        hasAccount: Boolean,
        vaultLocked: Boolean,
        prev: Settings,
        next: Settings,
        p2pMetaAppliedLive: Boolean,
    ): String = when {
        hasAccount -> if (vaultLocked) {
            "Network settings applied — unlock Vault to resume Account Sync."
        } else {
            "Network & storage settings applied."
        }
        standaloneRestartRequiredForSettings(prev, next, p2pMetaAppliedLive) -> {
            if (prev.p2pOnlyMetadata != next.p2pOnlyMetadata && p2pMetaAppliedLive) {
                "Settings saved (cache limit & metadata mode updated); restart PearTube TV to apply routing or LAN changes."
            } else {
                "Settings saved (cache limit updated); restart PearTube TV to apply routing, LAN, or metadata changes."
            }
        }
        else -> "Network & storage settings applied."
    }

    data class PendingMigrationResult(
        val pending: PendingLocalMigration?,
        val error: String?,
    )

    fun finishLocalMigration(
        pending: PendingLocalMigration?,
        errorMessage: String?,
    ): PendingMigrationResult = if (errorMessage == null) {
        PendingMigrationResult(pending = null, error = null)
    } else {
        PendingMigrationResult(
            pending = pending,
            error = errorMessage.ifBlank { "Could not finish linking TV." },
        )
    }

    fun buildCanonicalExternalId(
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

    fun mergeWatchHistory(
        local: Map<String, WatchProgress>,
        remote: Map<String, WatchProgress>,
    ): Pair<Map<String, WatchProgress>, Boolean> {
        if (remote.isEmpty()) return local to false
        val merged = local.toMutableMap()
        var changed = false
        for ((key, remoteProg) in remote) {
            val localProg = merged[key]
            if (localProg == null || remoteProg.updatedAt > localProg.updatedAt) {
                merged[key] = remoteProg.copy(furthestMs = maxOf(remoteProg.furthestMs, localProg?.furthestMs ?: 0L))
                changed = true
            }
        }
        return merged to changed
    }

    fun mergeRemoteSources(
        current: Settings,
        ownChannelKey: String,
        remoteSources: List<SourceSpec>,
    ): Triple<Settings, List<SourceSpec>, Boolean> {
        if (remoteSources.isEmpty()) return Triple(current, emptyList(), false)
        val ownLower = ownChannelKey.trim().lowercase(Locale.ROOT)
        val existing = current.sources.associateBy { it.key.lowercase(Locale.ROOT) }.toMutableMap()
        val added = mutableListOf<SourceSpec>()
        var changed = false
        for (src in remoteSources) {
            val k = src.key.trim().lowercase(Locale.ROOT)
            if (k.isBlank() || (ownLower.isNotEmpty() && k == ownLower)) continue
            val prev = existing[k]
            if (prev == null) {
                val clean = src.copy(key = k, kind = "channel")
                existing[k] = clean
                added += clean
                changed = true
            } else if (prev.alias.isBlank() && src.alias.isNotBlank()) {
                existing[k] = prev.copy(alias = src.alias)
                changed = true
            }
        }
        return if (changed) {
            Triple(current.copy(sources = existing.values.toList()), added, true)
        } else {
            Triple(current, emptyList(), false)
        }
    }

    fun filterLibraryTiles(catalog: LibraryCatalog, query: String): List<LibraryTile> {
        val matcher = findIn(query)
        if (matcher.isEmpty) return emptyList()
        return catalog.tiles.filter { tile ->
            matcher.matches("${tile.title} ${tile.artist} ${tile.album} ${tile.year.orEmpty()}")
        }
    }

    fun filterLibraryTracks(catalog: LibraryCatalog, query: String): List<TrackRow> {
        val matcher = findIn(query)
        if (matcher.isEmpty) return emptyList()
        return catalog.allTracks.filter { row ->
            matcher.matchesTrack(row.name, "${row.album.title} ${row.artist}")
        }
    }

    private val DISCOVER_SEASON_EP_RE = Regex(":s\\d{2}e\\d{2,3}$", RegexOption.IGNORE_CASE)
    private val DISCOVER_PROTOCOL_ID_RE = Regex("^[a-z0-9]+:[a-z0-9]+(?::s\\d{2}e\\d{2,3})?$")
    private val DISCOVER_PROTOCOL_BASE_RE = Regex("^[a-z0-9]+:[a-z0-9]+$")
    private val DISCOVER_YT_VID_RE = Regex("(?:[?&]v=|youtu\\.be/|youtube\\.com/shorts/)([A-Za-z0-9_-]{11})")

    fun resolveLoopbackStreamUrl(baseApiUrl: String, rawStreamUrl: String): String {
        val raw = rawStreamUrl.trim()
        if (raw.isEmpty()) return ""
        if (raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)) {
            return raw
        }
        val base = baseApiUrl.trim().trimEnd('/')
        if (base.isEmpty()) return ""
        val path = if (raw.startsWith("/")) raw else "/$raw"
        return "$base$path"
    }

    fun pickVideoQualityOption(
        watch: DiscoverWatchResult,
        requestedQualityId: String?,
    ): VideoQualityOption? {
        val usable = watch.qualities.filter { it.streamUrl.isNotBlank() }
        if (usable.isEmpty()) return null
        val requested = requestedQualityId?.trim().orEmpty()
        if (requested.isNotEmpty()) {
            usable.firstOrNull { it.id.equals(requested, ignoreCase = true) }?.let { return it }
        }
        val selected = watch.selectedQuality.trim()
        if (selected.isNotEmpty()) {
            usable.firstOrNull { it.id.equals(selected, ignoreCase = true) }?.let { return it }
        }
        return usable.firstOrNull()
    }

    fun normalizeDiscoverAcquireId(
        rawId: String,
        title: String,
        creatorName: String,
        url: String,
        audioOnly: Boolean,
    ): String {
        val cleanId = rawId.trim()
        val lowerId = cleanId.lowercase(Locale.ROOT)
        val ytVid = DISCOVER_YT_VID_RE.find(url)?.groupValues?.getOrNull(1)
        val isYouTube = !ytVid.isNullOrBlank() ||
            url.contains("youtube.com", ignoreCase = true) ||
            url.contains("youtu.be/", ignoreCase = true) ||
            lowerId.startsWith("yt:")
        if (!audioOnly) {
            if (DISCOVER_PROTOCOL_ID_RE.matches(cleanId) && !lowerId.startsWith("yt:")) {
                return cleanId
            }
            val seed = ytVid?.let { "yt-video:$it" }
                ?: url.trim().ifBlank { "${creatorName.trim().lowercase(Locale.ROOT)}|${title.trim().lowercase(Locale.ROOT)}" }
            return "clip:${ExternalImageCache.sha256Hex(seed).take(20)}"
        }
        if (DISCOVER_PROTOCOL_ID_RE.matches(cleanId) && DISCOVER_SEASON_EP_RE.containsMatchIn(cleanId)) {
            return cleanId
        }
        if (isYouTube) {
            val hashSeed = listOf(
                creatorName.trim().lowercase(Locale.ROOT),
                title.trim().lowercase(Locale.ROOT),
                ytVid.orEmpty(),
            ).joinToString("|")
            return "yt:${ExternalImageCache.sha256Hex(hashSeed).take(20)}:s01e01"
        }
        if (DISCOVER_PROTOCOL_BASE_RE.matches(cleanId)) {
            return "$cleanId:s01e01"
        }
        val hash = ExternalImageCache.sha256Hex(
            "${creatorName.trim().lowercase(Locale.ROOT)}|${title.trim().lowercase(Locale.ROOT)}|${url.trim()}",
        ).take(20)
        return "album:$hash:s01e01"
    }

    fun findFollowedCreator(
        creators: List<DiscoverCreator>,
        id: String,
        url: String,
        source: String,
        name: String,
    ): DiscoverCreator? {
        val cleanId = id.trim()
        val cleanUrl = url.trim().lowercase(Locale.ROOT)
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanName = name.trim().lowercase(Locale.ROOT)
        return creators.firstOrNull { fc ->
            (cleanId.isNotEmpty() && fc.id == cleanId) ||
                (cleanUrl.isNotEmpty() && fc.url.trim().lowercase(Locale.ROOT) == cleanUrl) ||
                (cleanSource.isNotEmpty() && cleanName.isNotEmpty() &&
                    fc.source.equals(cleanSource, ignoreCase = true) &&
                    fc.name.trim().lowercase(Locale.ROOT) == cleanName)
        }
    }

    fun isCreatorFollowed(
        creators: List<DiscoverCreator>,
        id: String,
        url: String,
        source: String,
        name: String,
    ): Boolean = findFollowedCreator(creators, id, url, source, name) != null

    fun syncWatchFollowState(
        watch: DiscoverWatchResult?,
        creators: List<DiscoverCreator>,
    ): DiscoverWatchResult? {
        val current = watch ?: return null
        val c = current.creator
        val followed = isCreatorFollowed(
            creators = creators,
            id = c.id,
            url = c.url,
            source = c.source.ifBlank { current.source },
            name = c.name,
        )
        return if (c.followed == followed) current else current.copy(creator = c.copy(followed = followed))
    }

    fun syncChannelFollowState(
        channel: DiscoverChannelResult?,
        creators: List<DiscoverCreator>,
    ): DiscoverChannelResult? {
        val current = channel ?: return null
        val c = current.creator
        val followed = isCreatorFollowed(
            creators = creators,
            id = c.id,
            url = c.url,
            source = c.source,
            name = c.name,
        )
        return if (c.followed == followed) current else current.copy(creator = c.copy(followed = followed))
    }

    fun syncCreatorListFollowState(
        candidates: List<DiscoverCreator>,
        followedCreators: List<DiscoverCreator>,
    ): List<DiscoverCreator> {
        if (candidates.isEmpty()) return candidates
        return candidates.map { c ->
            val followed = isCreatorFollowed(
                creators = followedCreators,
                id = c.id,
                url = c.url,
                source = c.source,
                name = c.name,
            )
            if (c.followed == followed) c else c.copy(followed = followed)
        }
    }

    data class DirectExternalVideoUrlMatch(
        val url: String,
        val source: String,
    )

    private val RUMBLE_VIDEO_PATH_RE = Regex("^/(?:embed/)?v[a-z0-9][a-z0-9_-]*(?:\\.html)?/?$", RegexOption.IGNORE_CASE)
    private val YT_VIDEO_PATH_RE = Regex("^/(?:shorts|live|embed)/[A-Za-z0-9_-]{6,}(?:/.*)?$", RegexOption.IGNORE_CASE)
    private val YT_WATCH_V_RE = Regex("(?:^|&)v=([A-Za-z0-9_-]{6,})(?:&|$)")
    private val PEERTUBE_VIDEO_PATH_RE = Regex("^/(?:w|videos/watch|videos/embed)/[A-Za-z0-9_-]{6,64}(?:/.*)?$", RegexOption.IGNORE_CASE)
    private val SCHEMELESS_VIDEO_HOST_RE = Regex(
        "^(?:www\\.|m\\.)?(?:rumble\\.com|youtube\\.com|youtu\\.be|odysee\\.com|lbry\\.tv)/\\S+$",
        RegexOption.IGNORE_CASE,
    )

    fun detectDirectExternalVideoUrl(rawInput: String): DirectExternalVideoUrlMatch? {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() }) return null
        val normalized = when {
            trimmed.startsWith("https://", ignoreCase = true) || trimmed.startsWith("http://", ignoreCase = true) -> trimmed
            SCHEMELESS_VIDEO_HOST_RE.matches(trimmed) -> "https://$trimmed"
            else -> return null
        }
        val uri = runCatching { URI(normalized) }.getOrNull() ?: return null
        val host = uri.host?.trim()?.lowercase(Locale.ROOT)?.removePrefix("www.") ?: return null
        val path = uri.rawPath.orEmpty()
        val query = uri.rawQuery.orEmpty()

        // 1. Rumble: rumble.com/v... or rumble.com/embed/v...
        if (host == "rumble.com" || host.endsWith(".rumble.com")) {
            if (RUMBLE_VIDEO_PATH_RE.matches(path)) {
                return DirectExternalVideoUrlMatch(url = normalized, source = "rumble")
            }
            return null
        }

        // 2. YouTube: youtube.com/watch?v=..., shorts/..., live/..., embed/..., or youtu.be/<id>
        if (host == "youtu.be") {
            val id = path.trim('/').substringBefore('/')
            if (id.length >= 6) {
                return DirectExternalVideoUrlMatch(url = normalized, source = "youtube")
            }
            return null
        }
        if (host == "youtube.com" || host == "m.youtube.com" || host == "music.youtube.com" || host.endsWith(".youtube.com")) {
            val isWatch = path.equals("/watch", ignoreCase = true) && YT_WATCH_V_RE.containsMatchIn(query)
            if (isWatch || YT_VIDEO_PATH_RE.matches(path)) {
                return DirectExternalVideoUrlMatch(url = normalized, source = "youtube")
            }
            return null
        }

        // 3. Odysee: odysee.com/@channel/video, odysee.com/video-claim:id, or odysee.com/$/embed/...
        if (host == "odysee.com" || host == "lbry.tv") {
            val segments = path.split('/').filter { it.isNotBlank() }
            val isVideo = when {
                segments.isEmpty() -> false
                segments[0].equals("$", ignoreCase = true) ->
                    segments.size >= 3 && segments[1].equals("embed", ignoreCase = true)
                segments[0].startsWith("@") -> segments.size >= 2
                else -> segments.size == 1 && !segments[0].startsWith("$")
            }
            if (isVideo) {
                return DirectExternalVideoUrlMatch(url = normalized, source = "odysee")
            }
            return null
        }

        // 4. PeerTube (any instance): /w/<id>, /videos/watch/<id>, /videos/embed/<id>
        if (PEERTUBE_VIDEO_PATH_RE.matches(path)) {
            return DirectExternalVideoUrlMatch(url = normalized, source = "peertube")
        }

        return null
    }

    private fun canonicalImdbOrEmpty(raw: String): String {
        val norm = TvRecentWatchLogic.normalizeImdbId(raw)
        return if (norm.length >= 7 && norm.startsWith("tt") && norm.drop(2).all(Char::isDigit)) norm else ""
    }

    fun resolvePickerReplacementPlan(
        queue: TvVideoQueueState,
        activePlayback: TvActivePlayback?,
        target: TvExternalSourcesTarget?,
    ): TvPickerReplacementPlan {
        if (target == null) {
            return TvPickerReplacementPlan(preserveQueue = false, staleReplacement = false)
        }
        val canonicalImdb = canonicalImdbOrEmpty(target.imdbId)
            .ifBlank { canonicalImdbOrEmpty(target.id) }
            .ifBlank { canonicalImdbOrEmpty(target.replaceQueueItem?.imdbId.orEmpty()) }
            .ifBlank { canonicalImdbOrEmpty(target.replaceQueueItem?.externalId.orEmpty()) }
            .ifBlank { canonicalImdbOrEmpty(target.replaceQueueItem?.entry?.id.orEmpty()) }
        val rawSeason = target.season ?: target.replaceQueueItem?.season
        val rawEpisode = target.episode ?: target.replaceQueueItem?.episode
        val explicitMovie = target.type.equals("movie", ignoreCase = true) ||
            (target.type.isBlank() && target.replaceQueueItem?.mediaType.equals("movie", ignoreCase = true))
        val explicitSeries = target.type.equals("series", ignoreCase = true) ||
            target.replaceQueueItem?.mediaType.equals("series", ignoreCase = true)
        val isMovie = explicitMovie || (!explicitSeries && rawSeason == null && rawEpisode == null)
        val canonicalSeason = if (isMovie) null else rawSeason
        val canonicalEpisode = if (isMovie) null else rawEpisode
        val canonicalTitle = target.title.ifBlank { target.replaceQueueItem?.showTitle.orEmpty() }
            .ifBlank { target.replaceQueueItem?.title.orEmpty() }
        val canonical = TvCanonicalMediaIdentity(
            imdbId = canonicalImdb,
            mediaType = if (isMovie) "movie" else "series",
            isMovie = isMovie,
            title = canonicalTitle,
            year = target.year ?: target.replaceQueueItem?.year,
            season = canonicalSeason,
            episode = canonicalEpisode,
        )
        if (target.replacePlaybackSessionId != null) {
            val sameSession = activePlayback?.sessionId == target.replacePlaybackSessionId
            val sameQueueSlot = target.replaceQueueItem == null || queue.currentItem == target.replaceQueueItem
            if (!sameSession || !sameQueueSlot) {
                return TvPickerReplacementPlan(
                    preserveQueue = false,
                    staleReplacement = true,
                    canonicalTarget = canonical,
                )
            }
            return TvPickerReplacementPlan(
                preserveQueue = queue.isActive,
                staleReplacement = false,
                canonicalTarget = canonical,
            )
        }
        return TvPickerReplacementPlan(
            preserveQueue = shouldPreserveQueueForPickerTarget(queue, activePlayback, target),
            staleReplacement = false,
            canonicalTarget = canonical,
        )
    }

    fun resolveEffectiveMediaCoordinates(
        canonicalTarget: TvCanonicalMediaIdentity?,
        fallbackSeason: Int?,
        fallbackEpisode: Int?,
        fallbackMediaType: String,
        parseTitles: List<String>,
    ): Triple<Int?, Int?, String> {
        if (canonicalTarget != null) {
            if (canonicalTarget.isMovie) {
                return Triple(null, null, "movie")
            }
            if (canonicalTarget.isCanonicalEpisode) {
                return Triple(canonicalTarget.season, canonicalTarget.episode, "series")
            }
        }
        val parsedSe = if (fallbackSeason != null && fallbackEpisode != null) {
            fallbackSeason to fallbackEpisode
        } else {
            parseTitles.firstNotNullOfOrNull { raw ->
                raw.takeIf { it.isNotBlank() }?.let(::parseSeasonEpisodeFromTitle)
            }
        }
        val effSeason = parsedSe?.first ?: fallbackSeason
        val effEpisode = parsedSe?.second ?: fallbackEpisode
        val effType = fallbackMediaType.trim().lowercase(Locale.ROOT).ifBlank {
            if (effSeason != null && effEpisode != null) "series" else "movie"
        }
        return Triple(effSeason, effEpisode, effType)
    }

    fun canUpgradeQueueWithCatalogSeries(
        curQueue: TvVideoQueueState,
        imdbId: String,
        fullQueueSize: Int,
    ): Boolean {
        if (!curQueue.isActive) return true
        if (curQueue.shuffleMode) return false
        val cleanImdb = canonicalImdbOrEmpty(imdbId)
        if (cleanImdb.isEmpty()) return false
        val sameSeriesQueue = curQueue.items.isNotEmpty() && curQueue.items.all { qItem ->
            val qImdb = canonicalImdbOrEmpty(qItem.imdbId)
                .ifBlank { canonicalImdbOrEmpty(qItem.externalId) }
                .ifBlank { canonicalImdbOrEmpty(qItem.entry?.id.orEmpty()) }
            qImdb == cleanImdb
        }
        return sameSeriesQueue && (curQueue.items.size <= 2 || fullQueueSize > curQueue.items.size)
    }

    fun shouldPreserveQueueForPickerTarget(
        queue: TvVideoQueueState,
        activePlayback: TvActivePlayback?,
        target: TvExternalSourcesTarget?,
    ): Boolean {
        if (!queue.isActive || target == null) return false
        if (target.replacePlaybackSessionId != null) {
            val sameSession = activePlayback?.sessionId == target.replacePlaybackSessionId
            val sameSlot = target.replaceQueueItem == null || queue.currentItem == target.replaceQueueItem
            return sameSession && sameSlot
        }
        val cur = queue.currentItem ?: return false
        val targetImdb = canonicalImdbOrEmpty(target.imdbId).ifBlank { canonicalImdbOrEmpty(target.id) }
        val curImdb = canonicalImdbOrEmpty(cur.imdbId).ifBlank { canonicalImdbOrEmpty(cur.externalId) }
        return targetImdb.isNotEmpty() &&
            targetImdb == curImdb &&
            cur.season == target.season &&
            cur.episode == target.episode
    }

    fun enrichP2PEntryWithTarget(
        entry: Entry,
        target: TvExternalSourcesTarget? = null,
        canonicalTarget: TvCanonicalMediaIdentity? = null,
        fallbackId: String = "",
        fallbackImdbId: String = "",
        fallbackTitle: String = "",
        season: Int? = null,
        episode: Int? = null,
        filename: String = "",
        forceTargetIdentity: Boolean = false,
    ): Entry {
        val atomicCanonical = if (forceTargetIdentity) {
            canonicalTarget ?: target?.let {
                resolvePickerReplacementPlan(TvVideoQueueState(), null, it).canonicalTarget
            }
        } else {
            canonicalTarget
        }
        val effSeason: Int?
        val effEpisode: Int?
        when {
            atomicCanonical?.isMovie == true -> {
                effSeason = null
                effEpisode = null
            }
            atomicCanonical?.isCanonicalEpisode == true -> {
                effSeason = atomicCanonical.season
                effEpisode = atomicCanonical.episode
            }
            else -> {
                val parsedSe = parseSeasonEpisodeFromTitle(fallbackTitle)
                    ?: parseSeasonEpisodeFromTitle(entry.title)
                    ?: parseSeasonEpisodeFromTitle(filename)
                    ?: target?.title?.let(::parseSeasonEpisodeFromTitle)
                val targetSeason = target?.season ?: target?.replaceQueueItem?.season ?: season
                val targetEpisode = target?.episode ?: target?.replaceQueueItem?.episode ?: episode
                effSeason = if (forceTargetIdentity && targetSeason != null) {
                    targetSeason
                } else {
                    entry.season ?: targetSeason ?: parsedSe?.first
                }
                effEpisode = if (forceTargetIdentity && targetEpisode != null) {
                    targetEpisode
                } else {
                    entry.episode ?: targetEpisode ?: parsedSe?.second
                }
            }
        }
        val existingImdb = canonicalImdbOrEmpty(entry.id)
        val targetImdb = listOf(
            atomicCanonical?.imdbId.orEmpty(),
            target?.imdbId.orEmpty(),
            target?.id.orEmpty(),
            fallbackImdbId,
            fallbackId,
            target?.replaceQueueItem?.imdbId.orEmpty(),
            target?.replaceQueueItem?.externalId.orEmpty(),
            target?.replaceQueueItem?.entry?.id.orEmpty(),
        ).firstNotNullOfOrNull { raw ->
            canonicalImdbOrEmpty(raw).takeIf { it.isNotEmpty() }
        }.orEmpty()
        val resolvedImdb = if (forceTargetIdentity && targetImdb.isNotEmpty()) {
            targetImdb
        } else {
            existingImdb.ifBlank { targetImdb }
        }
        val shouldRewriteId = resolvedImdb.isNotEmpty() && (
            existingImdb.isBlank() ||
                (forceTargetIdentity && targetImdb.isNotEmpty())
            )
        val enrichedId = if (shouldRewriteId) {
            buildCanonicalExternalId(
                id = "",
                imdbId = resolvedImdb,
                season = effSeason,
                episode = effEpisode,
            )
        } else {
            entry.id
        }
        val rawBase = atomicCanonical?.title.orEmpty()
            .ifBlank { target?.title.orEmpty() }
            .ifBlank { fallbackTitle.trim().ifBlank { entry.title } }
        val targetBase = TvRecentWatchLogic.stripEpisodeSuffix(rawBase).ifBlank { rawBase }
        val enrichedBaseTitle = if (forceTargetIdentity && targetBase.isNotBlank()) {
            targetBase
        } else {
            entry.baseTitle.ifBlank { targetBase }
        }
        return entry.copy(
            id = enrichedId,
            season = effSeason,
            episode = effEpisode,
            baseTitle = enrichedBaseTitle,
        )
    }

    fun segmentsLookupSpec(playback: TvActivePlayback?): TvSegmentsLookupSpec? {
        if (playback == null || playback.kind == TvPlaybackKind.Cast) return null
        val ext = playback.external
        if (ext != null && ext.isDiscoverVideo) return null
        val target = playback.canonicalTarget
        val entry = playback.entry
        val imdb = listOf(
            target?.imdbId.orEmpty(),
            ext?.imdbId.orEmpty(),
            ext?.id.orEmpty(),
            entry?.id.orEmpty(),
        ).firstNotNullOfOrNull { raw ->
            canonicalImdbOrEmpty(raw).takeIf { it.isNotEmpty() }
        }.orEmpty()
        if (imdb.isEmpty()) return null
        // Atomic canonical identity: never let source filenames/tags turn a canonical movie into an episode.
        if (target != null) {
            if (target.isMovie) {
                return TvSegmentsLookupSpec(
                    mediaKey = "segments:$imdb:movie",
                    imdbId = imdb,
                    season = null,
                    episode = null,
                    isMovie = true,
                )
            }
            if (target.isCanonicalEpisode) {
                return TvSegmentsLookupSpec(
                    mediaKey = "segments:$imdb:s${target.season}e${target.episode}",
                    imdbId = imdb,
                    season = target.season,
                    episode = target.episode,
                    isMovie = false,
                )
            }
        }
        val parsedSe = parseSeasonEpisodeFromTitle(playback.title)
            ?: entry?.title?.let(::parseSeasonEpisodeFromTitle)
        val season = ext?.season ?: entry?.season ?: parsedSe?.first
        val episode = ext?.episode ?: entry?.episode ?: parsedSe?.second
        val isSeries = (season != null && episode != null) ||
            ext?.mediaType.equals("series", ignoreCase = true) ||
            entry?.isEpisode == true
        val isMovie = !isSeries
        if (!isMovie && (season == null || episode == null || season < 1 || episode < 1)) return null
        val mediaKey = if (isMovie) {
            "segments:$imdb:movie"
        } else {
            "segments:$imdb:s${season}e${episode}"
        }
        return TvSegmentsLookupSpec(
            mediaKey = mediaKey,
            imdbId = imdb,
            season = if (isMovie) null else season,
            episode = if (isMovie) null else episode,
            isMovie = isMovie,
        )
    }

    fun segmentsForSession(segmentsState: TvPlaybackSegmentsState, sessionId: Long?): MediaSegments? {
        if (sessionId == null || sessionId == 0L) return null
        return segmentsState.segments?.takeIf { segmentsState.sessionId == sessionId }
    }

    /**
     * Supersedes any outstanding resume seek target whenever the user performs an explicit seek
     * (HUD seekbar, quick seek, chapter jump, skip button, remote/cast seek), advancing the
     * required presentation seek generation so prompts re-enable as soon as the new seek's picture presents.
     */
    fun onUserSeek(
        current: TvPromptReadinessState,
        latestSnap: PlayerState?,
    ): TvPromptReadinessState {
        val nextGen = maxOf(
            current.awaitingSeekGeneration,
            latestSnap?.requestedSeekGeneration ?: 0L,
            latestSnap?.presentedSeekGeneration ?: 0L,
        ) + 1L
        return TvPromptReadinessState(
            pendingSeekMs = null,
            awaitingSeekGeneration = nextGen,
            hasPresentedFrame = false,
        )
    }

    fun advancePromptReadiness(
        current: TvPromptReadinessState,
        snap: PlayerState,
        nowUptimeMs: Long = 0L,
    ): TvPromptReadinessStep {
        val pending = current.pendingSeekMs
        if (pending != null) {
            val dur = snap.durationMs?.takeIf { it > 0L }
            return if (dur != null) {
                val target = pending.coerceAtMost(dur)
                val nextGen = maxOf(
                    current.awaitingSeekGeneration,
                    snap.requestedSeekGeneration,
                    snap.presentedSeekGeneration,
                ) + 1L
                TvPromptReadinessStep(
                    state = TvPromptReadinessState(
                        pendingSeekMs = null,
                        awaitingSeekGeneration = nextGen,
                        hasPresentedFrame = false,
                    ),
                    seekToMs = target,
                    promptReady = false,
                )
            } else {
                TvPromptReadinessStep(state = current, seekToMs = null, promptReady = false)
            }
        }
        val requiredGen = maxOf(current.awaitingSeekGeneration, snap.requestedSeekGeneration)
        val presentedForSeek = snap.presentedFrames > 0L && snap.presentedSeekGeneration >= requiredGen
        val readyNow = presentedForSeek && !snap.buffering && snap.error == null && !snap.ended
        val nextState = TvPromptReadinessState(
            pendingSeekMs = null,
            awaitingSeekGeneration = requiredGen,
            hasPresentedFrame = presentedForSeek,
        )
        return TvPromptReadinessStep(state = nextState, seekToMs = null, promptReady = readyNow)
    }

    fun isPromptReady(readiness: TvPromptReadinessState, snap: PlayerState): Boolean {
        val requiredGen = maxOf(readiness.awaitingSeekGeneration, snap.requestedSeekGeneration)
        return readiness.hasPresentedFrame &&
            readiness.pendingSeekMs == null &&
            snap.presentedFrames > 0L &&
            snap.presentedSeekGeneration >= requiredGen &&
            !snap.buffering &&
            snap.error == null &&
            !snap.ended
    }

    /**
     * Verifies a credits/next-episode confirm click against a freshly read native player snapshot
     * and live session/queue state, failing closed if the handle, session, next queued item, or
     * active prompt key changed (e.g. playback crossed into a post-credits scene since the last poll).
     */
    fun shouldConfirmCreditsAdvance(
        prompt: SkipPrompt,
        expectedHandle: Long,
        liveHandle: Long,
        expectedSessionId: Long?,
        liveSessionId: Long?,
        expectedNextKey: String?,
        liveQueue: TvVideoQueueState,
        freshSnap: PlayerState?,
        discoverChapters: List<VideoChapter>,
        isEpisode: Boolean,
        isDiscoverVideo: Boolean,
        isCast: Boolean,
        liveSegments: MediaSegments?,
    ): Boolean {
        if (!prompt.actionIsNext) return false
        if (expectedHandle == 0L || expectedHandle != liveHandle) return false
        if (expectedSessionId == null || expectedSessionId != liveSessionId) return false
        if (isCast || !liveQueue.hasNext) return false
        val liveNextKey = liveQueue.nextItem?.prewarmDedupeKey
        if (expectedNextKey != null && liveNextKey != expectedNextKey) return false
        val snap = freshSnap ?: return false
        if (snap.error != null || snap.ended) return false
        val liveChapters = normalizePlaybackChapters(
            containerChapters = snap.chapters,
            discoverChapters = discoverChapters,
            durationMs = snap.durationMs,
        )
        val livePrompt = detectSkipCreditsOrNextPrompt(
            positionMs = snap.positionMs,
            durationMs = snap.durationMs,
            chapters = liveChapters,
            isEpisode = isEpisode,
            isExternalVideo = isDiscoverVideo,
            hasNext = liveQueue.hasNext,
            nextTitle = liveQueue.nextItem?.title.orEmpty(),
            segments = liveSegments,
        )
        return livePrompt != null && livePrompt.actionIsNext && livePrompt.key == prompt.key
    }

    /**
     * Pure production transition shared by library, global P2P, and external picker resolutions.
     * Returns null when an async replacement has gone stale; otherwise returns the next queue
     * (unchanged on HUD replacement) and the resolved playback payload with atomic canonical identity.
     */
    fun applyExternalPickerTransition(
        queue: TvVideoQueueState,
        activePlayback: TvActivePlayback?,
        target: TvExternalSourcesTarget?,
        playResult: ExternalPlayResult,
        candidateDisplayTitle: String = "",
    ): Pair<TvVideoQueueState, TvActivePlayback>? {
        val plan = resolvePickerReplacementPlan(queue, activePlayback, target)
        if (plan.staleReplacement) return null
        val isReplacement = plan.preserveQueue || target?.replacePlaybackSessionId != null
        val canonical = if (isReplacement) plan.canonicalTarget else null
        val nextQueue = if (isReplacement) {
            queue
        } else {
            val targetImdb = plan.canonicalTarget?.imdbId.orEmpty().ifBlank {
                canonicalImdbOrEmpty(target?.imdbId.orEmpty()).ifBlank { canonicalImdbOrEmpty(target?.id.orEmpty()) }
            }
            val standalone = TvVideoQueueItem(
                kind = TvVideoQueueItemKind.External,
                title = target?.title.orEmpty().ifBlank { candidateDisplayTitle },
                externalId = target?.id.orEmpty(),
                imdbId = targetImdb,
                mediaType = target?.type.orEmpty().ifBlank { if (target?.season != null) "series" else "movie" },
                showTitle = target?.title.orEmpty().ifBlank { candidateDisplayTitle },
                year = target?.year,
                season = target?.season,
                episode = target?.episode,
            )
            attachPendingQueueToStandalonePlay(queue, standalone)
        }
        val fallbackTitle = target?.title.orEmpty().ifBlank { candidateDisplayTitle }
        if (playResult.isPearTube) {
            val ptEntry = playResult.entry ?: return null
            if (!isPlayableEntryTarget(ptEntry.key, ptEntry.streamUrl, ptEntry.locked, ptEntry.sourceKind)) return null
            val enriched = enrichP2PEntryWithTarget(
                entry = ptEntry,
                target = target,
                canonicalTarget = canonical,
                fallbackId = target?.id.orEmpty(),
                fallbackImdbId = canonical?.imdbId?.takeIf { it.isNotBlank() } ?: target?.imdbId.orEmpty(),
                fallbackTitle = fallbackTitle,
                season = canonical?.season ?: target?.season,
                episode = canonical?.episode ?: target?.episode,
                filename = playResult.filename,
                forceTargetIdentity = isReplacement,
            )
            val playback = TvActivePlayback(
                kind = TvPlaybackKind.Local,
                title = fallbackTitle.ifBlank { enriched.title },
                streamUrl = enriched.streamUrl,
                mode = "p2p",
                entry = enriched,
                canonicalTarget = canonical,
            )
            return nextQueue to playback
        }
        if (playResult.playbackUrl.isBlank()) return null
        val (effSeason, effEpisode, effMediaType) = resolveEffectiveMediaCoordinates(
            canonicalTarget = canonical,
            fallbackSeason = target?.season,
            fallbackEpisode = target?.episode,
            fallbackMediaType = target?.type.orEmpty(),
            parseTitles = listOf(fallbackTitle, playResult.filename, playResult.candidate?.displayTitle.orEmpty()),
        )
        val effImdb = canonical?.imdbId?.takeIf { it.isNotBlank() }
            ?: canonicalImdbOrEmpty(target?.imdbId.orEmpty()).ifBlank { canonicalImdbOrEmpty(target?.id.orEmpty()) }
        val canonicalId = buildCanonicalExternalId(
            id = if (canonical?.isMovie == true) "" else target?.id.orEmpty(),
            imdbId = effImdb,
            season = effSeason,
            episode = effEpisode,
        )
        val extSession = ActiveExternalPlayback(
            token = playResult.token.ifBlank { playResult.streamToken },
            id = canonicalId,
            title = fallbackTitle.ifBlank { playResult.filename },
            year = canonical?.year ?: target?.year,
            provider = playResult.provider,
            imdbId = effImdb,
            mediaType = effMediaType,
            season = effSeason,
            episode = effEpisode,
        )
        val synthEntry = Entry(
            key = "ext-stream:${extSession.token.ifBlank { "preview" }}",
            id = canonicalId.ifBlank { "ext:preview" },
            title = extSession.title,
            size = playResult.sizeBytes,
            sha256 = "",
            local = false,
            streamUrl = playResult.playbackUrl,
            source = playResult.provider.ifBlank { "external" },
            sourceKind = "external",
            season = effSeason,
            episode = effEpisode,
            baseTitle = TvRecentWatchLogic.stripEpisodeSuffix(fallbackTitle.ifBlank { extSession.title }),
            year = extSession.year?.toString(),
        )
        val playback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = extSession.title,
            streamUrl = playResult.playbackUrl,
            mode = "http",
            entry = synthEntry,
            external = extSession,
            canonicalTarget = canonical,
        )
        return nextQueue to playback
    }
}

class TvModel(
    private val appContext: Context,
    val worker: ReceiverWorker,
    librarySearch: (suspend () -> List<Entry>)? = null,
) {
    companion object {
        private val EPISODE_CODE_RE = Regex("""s(\d{1,2})e(\d{1,3})""", RegexOption.IGNORE_CASE)
        private val WHITESPACE_RE = Regex("\\s+")
        private const val CHAPTER_FURTHEST_MAX = 500
        private const val LAN_LOAD_FAILED = "The TV couldn’t open this title"
    }

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    @OptIn(ExperimentalCoroutinesApi::class)
    private val diskIo = Dispatchers.IO.limitedParallelism(1)
    private val castDir = File(appContext.noBackupFilesDir, "cast").apply { mkdirs() }
    private val watchHistoryFile = File(castDir, "watch-history.json")
    private val recentlyWatchedFile = File(castDir, "recently-watched.json")
    private val searchHistoryFile = File(castDir, "search-history.json")

    private val _settings = MutableStateFlow(Settings.scrubMnemonic(castDir))
    val settings: StateFlow<Settings> = _settings.asStateFlow()

    private val _status = MutableStateFlow<Status?>(null)
    val status: StateFlow<Status?> = _status.asStateFlow()

    private val _apiUrl = MutableStateFlow<String?>(null)
    val apiUrl: StateFlow<String?> = _apiUrl.asStateFlow()

    val loopbackApi = LoopbackApi { _apiUrl.value }

    private val _entries = MutableStateFlow<List<Entry>>(emptyList())
    val entries: StateFlow<List<Entry>> = _entries.asStateFlow()

    private val _catalog = MutableStateFlow(LibraryCatalog.Empty)
    val catalog: StateFlow<LibraryCatalog> = _catalog.asStateFlow()

    private val library = TvLibraryLoader(
        search = librarySearch ?: { worker.search() },
        publish = { list, built ->
            _entries.value = list
            _catalog.value = built
        },
        // Each list decides the done saves whose job the TV read before its search started, also a list that equals
        // the list on screen.
        shown = { number -> _saves.value = _saves.value.listed(number) },
    )
    val libraryLoad: StateFlow<TvLibraryLoad> = library.state
    private val libraryLinking = TvLibraryLinking(library)

    private val _watchHistory = MutableStateFlow(loadLocalWatchHistory())
    val watchHistory: StateFlow<Map<String, WatchProgress>> = _watchHistory.asStateFlow()

    /**
     * The furthest position reached per title (library entry key, or `ext:<url>` for Discover), for
     * chapter watched marks. Device-local: it never enters account sync, and it follows the watch-history
     * file rules (no plaintext file once a vault is configured; cleared with watch history).
     */
    private val chapterFurthestFile = File(castDir, "chapter-furthest.json")
    private val _chapterFurthest = MutableStateFlow(readPlainFurthest().value)
    val chapterFurthest: StateFlow<Map<String, Long>> = _chapterFurthest.asStateFlow()
    @Volatile private var chapterFurthestDirty = false
    /** The plain file holds marks that memory lacks, so it must not be written. */
    private var plainFurthestHidden = false
    private var plainFurthestRestore: Job? = null

    /**
     * With a vault the map lives sealed on this device ([SealedFile]). Its disk work runs on [diskIo] in order;
     * [sealedFurthestWhole] is false while the sealed file does not open, so a save merges and never replaces it.
     * [sealedFurthestLoaded] is true only between the post-unlock load and the next lock.
     */
    private val sealedFurthestFile = SealedFile.furthest(castDir)
    private var sealedFurthestWhole = false
    private val sealedFurthest =
        SealedFurthestStore(CHAPTER_FURTHEST_MAX, write = { sealedFurthestFile.save(it, sealedFurthestWhole) })
    @Volatile private var sealedFurthestLoaded = false
    private var sealedFurthestLoad: Job? = null

    private val _recentlyWatched = MutableStateFlow(loadRecentlyWatched())
    val recentlyWatched: StateFlow<List<TvRecentWatchItem>> = _recentlyWatched.asStateFlow()

    private val _searchHistory = MutableStateFlow(loadSearchHistory())
    val searchHistory: StateFlow<List<TvSearchHistoryEntry>> = _searchHistory.asStateFlow()

    private val _identity = MutableStateFlow<IdentityInfo?>(null)
    val identity: StateFlow<IdentityInfo?> = _identity.asStateFlow()

    private val _vaultStatus = MutableStateFlow(VaultStatus())
    val vaultStatus: StateFlow<VaultStatus> = _vaultStatus.asStateFlow()

    private val _accountSyncStatus = MutableStateFlow(AccountSyncStatus())
    val accountSyncStatus: StateFlow<AccountSyncStatus> = _accountSyncStatus.asStateFlow()

    private val _pairStatus = MutableStateFlow(PairStatus())
    val pairStatus: StateFlow<PairStatus> = _pairStatus.asStateFlow()

    private val _pairBusy = MutableStateFlow(false)
    val pairBusy: StateFlow<Boolean> = _pairBusy.asStateFlow()

    private val _pairError = MutableStateFlow<String?>(null)
    val pairError: StateFlow<String?> = _pairError.asStateFlow()

    private val _vaultBusy = MutableStateFlow(false)
    val vaultBusy: StateFlow<Boolean> = _vaultBusy.asStateFlow()

    private val _vaultError = MutableStateFlow<String?>(null)
    val vaultError: StateFlow<String?> = _vaultError.asStateFlow()

    private val _firstRunState = MutableStateFlow(
        TvFirstRunLogic.initialState(
            persisted = TvPersistedAccountChoice.load(castDir),
            settings = _settings.value,
            hasLinkedStorage = worker.hasLinkedAccountStorage(),
            hasExistingIdentityOnDisk = worker.hasExistingIdentityOnDisk(),
        ),
    )
    val firstRunState: StateFlow<TvFirstRunState> = _firstRunState.asStateFlow()

    private val firstRunAccountActions by lazy {
        TvFirstRunAccountActions(
            scope = scope,
            diskIo = diskIo,
            castDir = castDir,
            stateFlow = _firstRunState,
            host = object : TvFirstRunAccountActionsHost {
                override fun isVaultLocked(): Boolean = _vaultStatus.value.locked
                override fun defaultDeviceName(): String = defaultTvName()
                override fun currentSettings(): Settings = _settings.value
                override fun currentStatus(): Status? = _status.value
                override fun currentWatchHistory(): Map<String, WatchProgress> = _watchHistory.value
                override fun localOwnPublishedEntryCount(): Int = localOwnPublishedEntries().size
                override suspend fun ensureVault() {
                    worker.ensureVault()
                }
                override suspend fun startStandaloneNodeAndReceiver(
                    settings: Settings,
                    deviceName: String,
                ): Pair<Status, String?> {
                    val (started, recInfo) = worker.startNodeAndReceiver(
                        settings = settings,
                        name = deviceName,
                        openAuth = true,
                        vaultKey = sessionVaultKey,
                        guest = false,
                    )
                    return started to (recInfo.apiUrl ?: started.apiUrl)
                }
                override suspend fun migrateLocalLibrary() {
                    worker.migrateLocalLibrary()
                }
                override suspend fun accountPut(key: String, value: JSONObject) {
                    worker.accountPut(key, value)
                }
                override suspend fun openChannelUri(uri: String) {
                    worker.openUri(uri)
                }
                override fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?) {
                    _status.value = status
                    handleApiUrlCandidate(apiUrl)
                }
                override fun onSettingsUpdated(next: Settings) {
                    _settings.value = next
                    saveSettingsToDisk(next)
                }
                override fun onAccountEpochBumped() {
                    remoteAccountSyncCoordinator.bumpAccountEpoch()
                }
                override fun onNavigateHome() {
                    _navState.value = TvStateLogic.selectTab(_navState.value, TvTab.Home)
                }
                override fun onNotice(message: String) {
                    _notice.value = message
                }
                override fun onRefreshCore() {
                    refreshCore()
                }
                override fun onSyncFromAccount() {
                    syncFromAccount()
                }
            },
        )
    }

    private val linkingAndSyncWiring by lazy {
        TvLinkingAndSyncWiring(
            scope = scope,
            firstRunState = _firstRunState,
            engine = libraryLinking.engine(worker.asLinkingEngine()),
            callbacks = object : TvLinkingAndSyncStateCallbacks {
                // The library shows no list of the new account until the link is verified and saved, or, after the
                // link flow ended without it, until a new link or a new status shows the node on the saved account.
                override fun onLinkedAccountReopening() = libraryLinking.onReopening()
                override fun onLinkedAccountReopenEnded() = libraryLinking.onReopenEnded()
                override fun currentSettings(): Settings = _settings.value
                override fun currentStatus(): Status? = _status.value
                override fun currentWatchHistory(): Map<String, WatchProgress> = _watchHistory.value
                override fun isVaultLocked(): Boolean =
                    _vaultStatus.value.configured && _vaultStatus.value.locked && !vaultOpenForLink
                override fun isVaultConfigured(): Boolean = _vaultStatus.value.configured
                override fun sessionVaultKey(): String? = sessionVaultKey
                override fun guestDataSummary(): TvGuestDataSummary = this@TvModel.guestDataSummary()
                override fun defaultDeviceName(): String = defaultTvName()
                override fun onBeforeStartLinkingUi() {
                    snapshotPreLinkGuestData()
                    _pairError.value = null
                }
                override fun onVaultLockedRequired() {
                    _vaultError.value = null
                    _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.VaultUnlock)
                }
                override fun onPairStatusUpdated(status: PairStatus) {
                    _pairStatus.value = status
                }
                override fun onAccountSyncStatusUpdated(status: AccountSyncStatus) {
                    _accountSyncStatus.value = status
                }
                override fun onSettingsUpdated(next: Settings) {
                    _settings.value = next
                    saveSettingsToDisk(next)
                }
                override fun onWatchHistoryUpdated(next: Map<String, WatchProgress>) {
                    _watchHistory.value = next
                    if (!_vaultStatus.value.configured) saveLocalWatchHistory(next)
                }
                override fun onNetworkPrefsAppliedLocally(next: Settings) {
                    _settings.value = next
                    saveSettingsToDisk(next)
                    updateLocalMetaConfig()
                }
                override fun onNodeStatusAndApiUpdated(status: Status, apiUrl: String?) {
                    _status.value = status
                    handleApiUrlCandidate(apiUrl)
                }
                override fun onRefreshRequested() {
                    refreshCore()
                }
                override suspend fun persistLinkedChoice(
                    newState: TvFirstRunState,
                    guestDataSummary: TvGuestDataSummary,
                    commitGate: TvFinishingCommitGate,
                ): Boolean = withContext(diskIo) {
                    if (guestDataSummary.hasAny) {
                        writeKeptGuestSnapshotToDisk()
                    }
                    if (!commitGate.tryBeginCommit()) return@withContext false
                    withContext(NonCancellable) {
                        try {
                            writeAccountChoiceToDisk(newState)
                            commitGate.markCommitted()
                            true
                        } catch (e: Exception) {
                            if (e is CancellationException) throw e
                            commitGate.markCommitFailed()
                            throw e
                        }
                    }
                }
                override suspend fun onLinkedStateApplied(
                    verifiedChannelKey: String,
                    settings: Settings,
                    status: Status,
                    identity: IdentityInfo,
                    syncStatus: AccountSyncStatus,
                    entries: List<Entry>,
                    newState: TvFirstRunState,
                ) {
                    _settings.value = settings
                    saveSettingsToDisk(settings)
                    _status.value = status
                    _identity.value = identity
                    _accountSyncStatus.value = syncStatus
                    libraryLinking.onApplied(entries)
                }
                override fun onVaultStatusUpdated(status: VaultStatus) {
                    val ours = savedAccountMark() != null
                    takeVaultStatus(status, ours)
                    if (ours && status.configured) scrubLocalPersonalFiles()
                }
                override fun onPostLinkExternalRefresh() {
                    loadExternalConfig()
                }
            },
        )
    }

    private val remoteAccountSyncCoordinator: TvRemoteAccountSyncCoordinator
        get() = linkingAndSyncWiring.syncCoordinator

    private val candidateLinkingController: TvCandidateLinkingController
        get() = linkingAndSyncWiring.linkingController

    private val _navState = MutableStateFlow(TvNavState())
    val navState: StateFlow<TvNavState> = _navState.asStateFlow()

    private val _topLevelNavTick = MutableStateFlow(0L)
    val topLevelNavTick: StateFlow<Long> = _topLevelNavTick.asStateFlow()

    private val _libraryFilter = MutableStateFlow(TvLibraryFilter.Movies)
    val libraryFilter: StateFlow<TvLibraryFilter> = _libraryFilter.asStateFlow()

    private val _discoverType = MutableStateFlow("movie")
    val discoverType: StateFlow<String> = _discoverType.asStateFlow()

    private val _discoverList = MutableStateFlow("top")
    val discoverList: StateFlow<String> = _discoverList.asStateFlow()

    private val _discoverGenre = MutableStateFlow("")
    val discoverGenre: StateFlow<String> = _discoverGenre.asStateFlow()

    private val _discoverItems = MutableStateFlow<List<CatalogBrowseItem>>(emptyList())
    val discoverItems: StateFlow<List<CatalogBrowseItem>> = _discoverItems.asStateFlow()

    private val _discoverTrendingSeries = MutableStateFlow<List<CatalogBrowseItem>>(emptyList())
    val discoverTrendingSeries: StateFlow<List<CatalogBrowseItem>> = _discoverTrendingSeries.asStateFlow()

    private val _homeShelves = MutableStateFlow<List<TvCatalogShelf>>(emptyList())
    val homeShelves: StateFlow<List<TvCatalogShelf>> = _homeShelves.asStateFlow()

    private val _discoverMovieShelves = MutableStateFlow<List<TvCatalogShelf>>(emptyList())
    val discoverMovieShelves: StateFlow<List<TvCatalogShelf>> = _discoverMovieShelves.asStateFlow()

    private val _discoverSeriesShelves = MutableStateFlow<List<TvCatalogShelf>>(emptyList())
    val discoverSeriesShelves: StateFlow<List<TvCatalogShelf>> = _discoverSeriesShelves.asStateFlow()

    private val _discoverLoadingMore = MutableStateFlow(false)
    val discoverLoadingMore: StateFlow<Boolean> = _discoverLoadingMore.asStateFlow()

    private val _discoverHasMore = MutableStateFlow(true)
    val discoverHasMore: StateFlow<Boolean> = _discoverHasMore.asStateFlow()

    private val _shelfBrowseState = MutableStateFlow(TvShelfBrowseState())
    val shelfBrowseState: StateFlow<TvShelfBrowseState> = _shelfBrowseState.asStateFlow()

    private val _discoverBusy = MutableStateFlow(false)
    val discoverBusy: StateFlow<Boolean> = _discoverBusy.asStateFlow()

    private val _discoverError = MutableStateFlow<String?>(null)
    val discoverError: StateFlow<String?> = _discoverError.asStateFlow()

    private val _discoverCreators = MutableStateFlow<List<DiscoverCreator>>(emptyList())
    val discoverCreators: StateFlow<List<DiscoverCreator>> = _discoverCreators.asStateFlow()

    private val _discoverBrowseCreators = MutableStateFlow<List<DiscoverCreator>>(emptyList())
    val discoverBrowseCreators: StateFlow<List<DiscoverCreator>> = _discoverBrowseCreators.asStateFlow()

    private val _discoverVideoItems = MutableStateFlow<List<DiscoverItem>>(emptyList())
    val discoverVideoItems: StateFlow<List<DiscoverItem>> = _discoverVideoItems.asStateFlow()

    private val _discoverVideoTopic = MutableStateFlow("")
    val discoverVideoTopic: StateFlow<String> = _discoverVideoTopic.asStateFlow()

    private val _discoverVideoSource = MutableStateFlow("")
    val discoverVideoSource: StateFlow<String> = _discoverVideoSource.asStateFlow()

    private val _discoverVideoBusy = MutableStateFlow(false)
    val discoverVideoBusy: StateFlow<Boolean> = _discoverVideoBusy.asStateFlow()

    private val _discoverVideoError = MutableStateFlow<String?>(null)
    val discoverVideoError: StateFlow<String?> = _discoverVideoError.asStateFlow()

    private val _discoverFollowBusy = MutableStateFlow(false)
    val discoverFollowBusy: StateFlow<Boolean> = _discoverFollowBusy.asStateFlow()

    private val _discoverSavingUrls = MutableStateFlow<Set<String>>(emptySet())

    /**
     * The saves of Discover videos that the TV follows. The video page, its Save buttons and the player show
     * discoverSaveState, which reads them with the library list on screen.
     */
    private val _saves = MutableStateFlow(TvSaves())
    val saves: StateFlow<TvSaves> = _saves.asStateFlow()
    private var externalSavesPoll: Job? = null
    private val jobLists = JobListOrder()

    private val _searchExternalVideos = MutableStateFlow<List<DiscoverItem>>(emptyList())
    val searchExternalVideos: StateFlow<List<DiscoverItem>> = _searchExternalVideos.asStateFlow()

    private val _searchExternalCreators = MutableStateFlow<List<DiscoverCreator>>(emptyList())
    val searchExternalCreators: StateFlow<List<DiscoverCreator>> = _searchExternalCreators.asStateFlow()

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

    private val _creatorChannelError = MutableStateFlow<String?>(null)
    val creatorChannelError: StateFlow<String?> = _creatorChannelError.asStateFlow()

    private val _titleDetailState = MutableStateFlow(TvTitleDetailState())
    val titleDetailState: StateFlow<TvTitleDetailState> = _titleDetailState.asStateFlow()

    private val _searchQuery = MutableStateFlow(takeKeptSearch())
    val searchQuery: StateFlow<String> = _searchQuery.asStateFlow()

    /** How long each half of a catalog search may take; tests shorten it. */
    internal var catalogSearchLimitMs: Long = CATALOG_SEARCH_LIMIT_MS

    /** The latest catalog search's requests; Retry listens to them again instead of asking twice. */
    private val catalogSearchRequests = CatalogSearchRequests(scope) { type, query ->
        loopbackApi.browseCatalog(type = type, list = "top", query = query, readTimeoutMs = CATALOG_SEARCH_READ_TIMEOUT_MS)
    }
    private val _catalogSearch = MutableStateFlow(TvCatalogSearchState())
    val catalogSearch: StateFlow<TvCatalogSearchState> = _catalogSearch.asStateFlow()

    private val _globalSearch = MutableStateFlow(GlobalSearch())
    val globalSearch: StateFlow<GlobalSearch> = _globalSearch.asStateFlow()

    private val _externalConfig = MutableStateFlow<ExternalStreamingConfig?>(null)
    val externalConfig: StateFlow<ExternalStreamingConfig?> = _externalConfig.asStateFlow()

    private val _externalConfigBusy = MutableStateFlow(false)
    val externalConfigBusy: StateFlow<Boolean> = _externalConfigBusy.asStateFlow()

    private val _externalConfigError = MutableStateFlow<String?>(null)
    val externalConfigError: StateFlow<String?> = _externalConfigError.asStateFlow()

    private val _externalTestBusy = MutableStateFlow(false)
    val externalTestBusy: StateFlow<Boolean> = _externalTestBusy.asStateFlow()

    private val _externalTestResult = MutableStateFlow<Pair<String, ExternalTestResult>?>(null)
    val externalTestResult: StateFlow<Pair<String, ExternalTestResult>?> = _externalTestResult.asStateFlow()

    private val _externalSearchState = MutableStateFlow(TvExternalSearchState())
    val externalSearchState: StateFlow<TvExternalSearchState> = _externalSearchState.asStateFlow()

    private val _externalPlayBusy = MutableStateFlow(false)
    val externalPlayBusy: StateFlow<Boolean> = _externalPlayBusy.asStateFlow()

    private val _externalSaveBusy = MutableStateFlow(false)
    val externalSaveBusy: StateFlow<Boolean> = _externalSaveBusy.asStateFlow()

    private val _resolvingCandidateId = MutableStateFlow<String?>(null)
    val resolvingCandidateId: StateFlow<String?> = _resolvingCandidateId.asStateFlow()

    private val _savingCandidateId = MutableStateFlow<String?>(null)
    val savingCandidateId: StateFlow<String?> = _savingCandidateId.asStateFlow()

    private val _acquireJobs = MutableStateFlow<List<AcquireJob>>(emptyList())
    val acquireJobs: StateFlow<List<AcquireJob>> = _acquireJobs.asStateFlow()

    private val _activePlayback = MutableStateFlow<TvActivePlayback?>(null)
    val activePlayback: StateFlow<TvActivePlayback?> = _activePlayback.asStateFlow()
    internal val playbackPauseState = TvPlaybackPauseState()

    private val _playbackRecovery = MutableStateFlow(TvPlaybackRecoveryState())
    val playbackRecovery: StateFlow<TvPlaybackRecoveryState> = _playbackRecovery.asStateFlow()

    private val _videoQueue = MutableStateFlow(TvVideoQueueState())
    val videoQueue: StateFlow<TvVideoQueueState> = _videoQueue.asStateFlow()

    private val segmentsController = TvSegmentsSessionController()
    val activePlaybackSegments: StateFlow<TvPlaybackSegmentsState> = segmentsController.state

    private val _musicState = MutableStateFlow(TvMusicPlayerState())
    val musicState: StateFlow<TvMusicPlayerState> = _musicState.asStateFlow()

    private val _notice = MutableStateFlow<String?>(null)
    val notice: StateFlow<String?> = _notice.asStateFlow()

    private val _errorBanner = MutableStateFlow<String?>(null)
    val errorBanner: StateFlow<String?> = _errorBanner.asStateFlow()

    private var lastLoadedApiUrl: String? = null
    private var refreshJob: Job? = null
    private var catalogBrowseJob: Job? = null
    private var homeShelvesJob: Job? = null
    private var discoverShelvesJob: Job? = null
    private var discoverShelvesJobType: String? = null
    private var shelfBrowseJob: Job? = null
    private var discoverGridNextSkip: Int = 0
    private var discoverVideoJob: Job? = null
    private var externalVideoWatchJob: Job? = null
    private var externalVideoRequestUrl: String = ""
    private var creatorChannelJob: Job? = null
    private var creatorChannelRequestKey: String = ""
    private var titleDetailJob: Job? = null
    private var similarTitlesJob: Job? = null
    internal val sessionShuffleSeed: Long = kotlin.random.Random.nextLong()
    private val detailCacheLock = Any()
    private val titleDetailCache = object : LinkedHashMap<String, CatalogTitleDetail>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CatalogTitleDetail>?): Boolean = size > 32
    }
    private val similarTitlesCache = object : LinkedHashMap<String, List<CatalogBrowseItem>>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, List<CatalogBrowseItem>>?): Boolean = size > 32
    }
    private val similarBrowseCache = object : LinkedHashMap<SimilarTitlesLogic.SimilarQuerySpec, List<CatalogBrowseItem>>(48, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<SimilarTitlesLogic.SimilarQuerySpec, List<CatalogBrowseItem>>?): Boolean = size > 48
    }
    private var searchJob: Job? = null
    private var externalPlayJob: Job? = null
    private var playbackRecoveryJob: Job? = null
    private var localRetryAttempt: Int = 0
    private var externalSourcesJob: Job? = null
    private var prewarmJob: Job? = null
    private var seriesQueuePopulateJob: Job? = null
    private var lastPrewarmedKey: String? = null
    private val watchedDiscoverUrls = LinkedHashSet<String>()
    private var musicHandle: Long = 0L
    // The cast load that the video or music player holds. Whenever a load ends or another playback replaces it (a
    // stop, a failed start, local playback, a newer cast, even one still opening), the receiver hears its seq here,
    // so it stops reading for that load.
    private val castLoads = TvCastLoadOwner { seq ->
        scope.launch {
            runCatching {
                worker.reportState(
                    JSONObject()
                        .put("idle", true)
                        .put("playing", false)
                        .put("buffering", false)
                        .put("ended", true)
                        .put("positionMs", 0)
                        .put("seq", seq),
                )
            }
        }
    }
    private var musicOpenJob: Job? = null
    private var musicPollJob: Job? = null
    @Volatile private var sessionVaultKey: String? = null
    @Volatile private var sessionVaultPassphrase: String? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    @Volatile private var remoteVideoSnapshot: TvRemoteVideoSnapshot? = null
    @Volatile var remoteVideoController: TvRemoteVideoController? = null
    @Volatile var remoteKeyInjector: ((Int) -> Unit)? = null

    /** Opens the app in a new process: the only way to a new engine once this one is gone. */
    var relaunchApp: (() -> Unit)? = null
    private var engineExited = false

    // Cancelling an already submitted node start loses its reply, not the start itself, so no start is ever cancelled.
    internal val engineStart = TvEngineStart(scope) {
        withContext(Dispatchers.IO) {
            try {
                worker.ensureStarted(
                    name = defaultTvName(),
                    openAuth = true,
                    settings = bootSettings(),
                    forceRefreshStorage = true,
                    guest = shouldBootAsGuest(),
                    storageDirOverride = linkedStorageDirOrNull(),
                    skipAutoMigrate = shouldSkipAutoMigrate(),
                )
            } catch (err: Exception) {
                if (err !is CancellationException) Log.e("PearTubeTV", "Receiver ensureStarted failed", err)
                throw err
            }
        }
        !worker.apiUrl.value.isNullOrBlank()
    }

    /** The Try again of the startup message. */
    fun retryEngineStart() {
        val relaunch = relaunchApp
        if (!engineExited || relaunch == null) return engineStart.retry()
        keepSearch()
        relaunch()
    }

    private val keptSearchFile get() = File(castDir, "kept-search.txt")

    /** Keeps the typed words over a relaunch. */
    private fun keepSearch() {
        val words = _searchQuery.value.takeIf { it.isNotBlank() } ?: return
        runCatching { keptSearchFile.writeText(words) }
    }

    private fun takeKeptSearch(): String = runCatching {
        keptSearchFile.takeIf { it.isFile }?.let { file -> file.readText().also { file.delete() } }
    }.getOrNull().orEmpty()
    @Volatile private var remoteServer: TvRemoteServer? = null
    @Volatile private var lanLoad: TvLanLoad? = null
    private var lanOpenJob: Job? = null

    init {
        TvImageCache.init(appContext)
        loadKeptGuestSnapshotFromDisk()
        val reconciledBootSettings = TvFirstRunLogic.resolveBootSettings(_settings.value, _firstRunState.value)
        if (reconciledBootSettings != _settings.value) {
            _settings.value = reconciledBootSettings
            saveSettingsToDisk(reconciledBootSettings)
        }
        updateLocalMetaConfig()
        scope.launch { _vaultStatus.collect(::followVaultForChapterFurthest) }
        scope.launch { _firstRunState.collect { if (it.accountMode != TvAccountMode.Linking) vaultOpenForLink = false } }
        scope.launch {
            _activePlayback.collect { playback ->
                castLoads.video(playback?.takeIf { it.kind == TvPlaybackKind.Cast }?.castCommandSeq)
            }
        }
        // The player of a Discover video shows the state of the video page (discoverSaveState): Saved while a save of
        // the video runs, while a done save waits for a fresh library list, or while the library list holds the video.
        // Download progress alone does not change that state.
        scope.launch {
            val playing = _activePlayback.map { playback ->
                playback?.external?.let { ext -> ext.discoverWatch?.let { Triple(it, ext.discoverUrl, ext.title) } }
            }.distinctUntilChanged()
            combine(playing, _saves, _entries) { _, _, _ -> }.collect {
                val current = _activePlayback.value ?: return@collect
                val ext = current.external ?: return@collect
                val watch = ext.discoverWatch ?: return@collect
                val state = discoverSaveState(watch, ext.discoverUrl, ext.title, audioOnly = false)
                val saved = state != ExternalSaveState.Unsaved
                if (ext.saved != saved) _activePlayback.value = current.copy(external = ext.copy(saved = saved))
            }
        }

        scope.launch {
            worker.info.collect { recInfo ->
                val url = recInfo?.apiUrl ?: _status.value?.apiUrl
                handleApiUrlCandidate(url)
                if (recInfo != null) {
                    remoteServer?.updateIdentity(
                        name = recInfo.name.ifBlank { defaultTvName() },
                        id = recInfo.deviceId,
                    )
                }
            }
        }
        scope.launch {
            worker.apiUrl.collect { url ->
                handleApiUrlCandidate(url)
            }
        }
        scope.launch {
            // A suspend ends the engine's lookup, so the open picker searches again once the engine is back.
            var cut: Job? = null
            worker.available.collectLatest { awake ->
                val state = _externalSearchState.value
                if (!awake && (state.busy || state.stillLooking)) {
                    cut = externalSourcesJob?.also { it.cancel() }
                    _externalSearchState.value = state.copy(busy = true, stillLooking = false)
                } else if (awake && cut != null) {
                    delay(1_000) // its server needs a moment to listen again
                    // Another picker, or Retry, has started its own search by now.
                    if (externalSourcesJob === cut && _navState.value.overlay == TvOverlay.SourcesPicker) refreshSourcesPicker()
                    cut = null
                }
            }
        }
        scope.launch {
            worker.commands.collect { cmd ->
                handleIncomingCastCommandOnMain(cmd)
            }
        }
        scope.launch {
            worker.events.collect { ev ->
                when (ev) {
                    ReceiverEvent.Update -> refreshCore()
                    is ReceiverEvent.Sources -> {
                        val turn = ++sourcesTurn
                        sourcesMissed = true
                        scope.launch { if (readSavedAccountMark() != null && turn == sourcesTurn) takeSources(ev.list) }
                        refreshCore()
                    }
                    // While the engine is not on the saved account, a vault event can only lock: the refresh that
                    // finds the saved account again reads the vault status.
                    is ReceiverEvent.Vault -> {
                        takeVaultStatus(ev.status, ours = false)
                        val turn = ++vaultTurn
                        val attempt = _firstRunState.value.activeAttemptId
                        scope.launch {
                            if (readSavedAccountMark() == null || turn != vaultTurn) return@launch
                            if (attempt != _firstRunState.value.activeAttemptId) return@launch
                            val prevLocked = _vaultStatus.value.locked
                            takeVaultStatus(ev.status, ours = true)
                            if (ev.status.configured) scrubLocalPersonalFiles()
                            if (!ev.status.locked && prevLocked) {
                                syncFromAccount()
                                loadExternalConfig()
                            }
                        }
                    }
                    ReceiverEvent.Account -> {
                        if (!remoteAccountSyncCoordinator.isApplyingRemoteSync) {
                            if (TvFirstRunLogic.shouldDeferRemoteNetworkReopen(_firstRunState.value)) {
                                remoteAccountSyncCoordinator.deferredAccountSyncAfterLink = true
                            } else {
                                syncFromAccount()
                                loadExternalConfig()
                            }
                        }
                    }
                    is ReceiverEvent.Pair -> {
                        val turn = ++pairTurn
                        pairMissed = true
                        scope.launch {
                            if (readSavedAccountMark() != null && turn == pairTurn) takePairStatus(ev.status)
                            // The status call failed: the refresh asks again.
                            if (_status.value == null) refreshCore()
                        }
                    }
                    is ReceiverEvent.PairUpdate -> handleCandidatePairEvent(ev.event)
                    is ReceiverEvent.Cast -> {
                        val url = ev.receiverInfo?.apiUrl ?: _status.value?.apiUrl
                        handleApiUrlCandidate(url)
                    }
                    is ReceiverEvent.Command -> {
                        if (ev.command.action == "load") {
                            _navState.value = TvStateLogic.dismissOverlay(_navState.value)
                        }
                    }
                    // Before the engine ever answered, the startup message says it.
                    is ReceiverEvent.Fatal -> {
                        engineStart.stopped()
                        if (!_apiUrl.value.isNullOrBlank()) {
                            _errorBanner.value = ev.message.ifBlank { "PearTube engine stopped" }
                        }
                    }
                    ReceiverEvent.Exited -> {
                        engineExited = true
                        engineStart.stopped()
                        if (!_apiUrl.value.isNullOrBlank()) _errorBanner.value = "PearTube engine stopped"
                    }
                }
            }
        }
    }

    fun defaultTvName(): String =
        Build.MODEL?.takeIf { it.isNotBlank() }?.let { "PearTube TV · $it" } ?: "PearTube TV"

    fun clearNotice() {
        _notice.value = null
    }

    fun clearErrorBanner() {
        _errorBanner.value = null
    }

    fun selectTab(tab: TvTab) {
        _navState.value = TvStateLogic.selectTab(_navState.value, tab)
        _topLevelNavTick.value += 1L
        when (tab) {
            TvTab.Discover -> {
                if (_discoverType.value == "videos") {
                    if (_discoverVideoItems.value.isEmpty() && !_discoverVideoBusy.value) {
                        refreshDiscoverVideos(forceRefresh = false)
                    }
                } else {
                    if (_discoverGenre.value.isEmpty() && _discoverList.value == "top") {
                        refreshDiscoverShelves(_discoverType.value, force = false)
                    }
                    if (_discoverItems.value.isEmpty()) {
                        refreshCatalogBrowse()
                    }
                }
            }
            TvTab.Providers -> if (_externalConfig.value == null) loadExternalConfig()
            TvTab.Account -> refreshAccountDetails()
            else -> {}
        }
    }

    /**
     * Navigates to a top-level tab from an overlay or remote command, exiting any full-screen
     * video playback or expanded music player that would otherwise keep [TvRootScreen] hidden.
     */
    fun openTabFromOverlay(tab: TvTab) {
        closeSourcesPicker()
        if (_activePlayback.value != null || remoteVideoSnapshot != null) {
            remoteVideoController?.stop()
        }
        if (_activePlayback.value != null) {
            clearActivePlayback()
        }
        if (_musicState.value.expanded) {
            minimizeMusicPlayer()
        }
        selectTab(tab)
    }

    internal fun seedOverlayNavStateForTest(
        navState: TvNavState = _navState.value,
        activePlayback: TvActivePlayback? = _activePlayback.value,
        musicState: TvMusicPlayerState = _musicState.value,
        externalSearchState: TvExternalSearchState = _externalSearchState.value,
    ) {
        _navState.value = navState
        _activePlayback.value = activePlayback
        _musicState.value = musicState
        _externalSearchState.value = externalSearchState
    }

    internal fun setVaultStatusForTest(status: VaultStatus) {
        _vaultStatus.value = status
    }

    internal fun drainChapterFurthestIoForTest() {
        kotlinx.coroutines.runBlocking(diskIo) {}
    }

    internal fun chapterFurthestStoreForTest(): SealedFurthestStore = sealedFurthest

    fun setLibraryFilter(filter: TvLibraryFilter) {
        _libraryFilter.value = filter
    }

    fun openCastQrOverlay() {
        _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.CastQr)
    }

    fun openVideoQueueOverlay() {
        _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.VideoQueue)
    }

    fun dismissOverlay() {
        val current = _navState.value.overlay
        if (current == TvOverlay.SourcesPicker) {
            closeSourcesPicker()
        } else {
            _navState.value = TvStateLogic.dismissOverlay(_navState.value)
            if (current == TvOverlay.VaultUnlock && _firstRunState.value.resumeLinkAfterVaultUnlock) {
                cancelLinkCandidate()
            }
        }
    }

    fun navigateBack(): Boolean {
        val prev = _navState.value
        val next = TvStateLogic.navigateBack(prev) ?: return false
        if (prev.overlay == TvOverlay.SourcesPicker && next.overlay != TvOverlay.SourcesPicker) {
            externalSourcesJob?.cancel()
            externalSourcesJob = null
            _externalSearchState.value = TvExternalSearchState()
        }
        _navState.value = next
        val nextRoute = next.currentRoute
        if (nextRoute is TvRoute.TitleDetail && nextRoute != prev.currentRoute) {
            val cleanImdb = TvRecentWatchLogic.normalizeImdbId(nextRoute.imdbId)
            if (cleanImdb.startsWith("tt")) {
                loadTitleDetail(cleanImdb, nextRoute.type)
            } else {
                titleDetailJob?.cancel()
                similarTitlesJob?.cancel()
                _titleDetailState.value = TvTitleDetailState(imdbId = nextRoute.imdbId, type = nextRoute.type)
            }
        }
        return true
    }

    fun openShelfBrowse(
        shelfId: String,
        title: String,
        type: String,
        list: String = "top",
        genre: String = "",
        seedItems: List<CatalogBrowseItem> = emptyList(),
    ) {
        val route = TvRoute.ShelfBrowse(
            shelfId = shelfId,
            title = title,
            type = type,
            list = list,
            genre = genre,
        )
        _navState.value = TvStateLogic.pushRoute(_navState.value, route)
        shelfBrowseJob?.cancel()
        val seeded = TvShelfLogic.mergePageItems(emptyList(), seedItems)
        _shelfBrowseState.value = TvShelfBrowseState(
            route = route,
            items = seeded,
            busy = seeded.isEmpty(),
            loadingMore = false,
            hasMore = true,
            nextSkip = seeded.size,
            error = null,
        )
        if (_apiUrl.value.isNullOrBlank()) return
        shelfBrowseJob = scope.launch {
            val res = loopbackApi.browseCatalog(type = type, list = list, genre = genre, skip = 0)
            if (_shelfBrowseState.value.route != route) return@launch
            res.onSuccess { page ->
                val shuffledIncoming = TvShelfLogic.shuffleForSession(
                    page.items,
                    sessionShuffleSeed,
                    "${route.shelfId}:skip:0",
                )
                val merged = TvShelfLogic.mergePageItems(seeded, shuffledIncoming)
                _shelfBrowseState.value = _shelfBrowseState.value.copy(
                    items = merged,
                    busy = false,
                    hasMore = page.items.isNotEmpty(),
                    nextSkip = maxOf(page.items.size, merged.size),
                    error = page.error,
                )
            }.onFailure { err ->
                _shelfBrowseState.value = _shelfBrowseState.value.copy(
                    busy = false,
                    error = err.message ?: "Could not load shelf.",
                )
            }
        }
    }

    fun loadMoreShelfBrowse() {
        val cur = _shelfBrowseState.value
        val route = cur.route ?: return
        if (cur.busy || cur.loadingMore || !cur.hasMore || _apiUrl.value.isNullOrBlank()) return
        _shelfBrowseState.value = cur.copy(loadingMore = true)
        scope.launch {
            val res = loopbackApi.browseCatalog(
                type = route.type,
                list = route.list,
                genre = route.genre,
                skip = cur.nextSkip,
            )
            val latest = _shelfBrowseState.value
            if (latest.route != route) return@launch
            res.onSuccess { page ->
                val shuffledIncoming = TvShelfLogic.shuffleForSession(
                    page.items,
                    sessionShuffleSeed,
                    "${route.shelfId}:skip:${cur.nextSkip}",
                )
                val merged = TvShelfLogic.mergePageItems(latest.items, shuffledIncoming)
                val gained = merged.size > latest.items.size
                _shelfBrowseState.value = latest.copy(
                    items = merged,
                    loadingMore = false,
                    hasMore = page.items.isNotEmpty() && gained,
                    nextSkip = latest.nextSkip + page.items.size.coerceAtLeast(20),
                )
            }.onFailure {
                _shelfBrowseState.value = latest.copy(loadingMore = false)
            }
        }
    }

    fun openTitleDetail(
        imdbId: String,
        type: String = "movie",
        fallbackTitle: String = "",
        year: Int? = null,
        posterUrl: String = "",
        backdropUrl: String = "",
        localTileKey: String? = null,
        initialSeason: Int? = null,
        initialEpisode: Int? = null,
    ) {
        val route = TvRoute.TitleDetail(
            imdbId = imdbId,
            type = type,
            fallbackTitle = fallbackTitle,
            year = year,
            posterUrl = posterUrl,
            backdropUrl = backdropUrl,
            localTileKey = localTileKey,
            initialSeason = initialSeason,
            initialEpisode = initialEpisode,
        )
        _navState.value = TvStateLogic.pushRoute(_navState.value, route)
        val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
        if (cleanImdb.startsWith("tt", ignoreCase = true)) {
            loadTitleDetail(cleanImdb, type)
        } else {
            _titleDetailState.value = TvTitleDetailState(imdbId = imdbId, type = type)
        }
    }

    fun openLibraryTile(tile: LibraryTile) {
        val imdb = tile.imdb?.takeIf { it.isNotBlank() }
        when {
            tile.kind == LibraryKind.Album -> {
                _navState.value = TvStateLogic.pushRoute(_navState.value, TvRoute.AlbumDetail(tile.key))
            }
            tile.kind == LibraryKind.Series && imdb == null -> {
                _navState.value = TvStateLogic.pushRoute(_navState.value, TvRoute.LibraryShowDetail(tile.key))
            }
            imdb != null -> {
                val type = if (tile.kind == LibraryKind.Series) "series" else "movie"
                openTitleDetail(
                    imdbId = imdb,
                    type = type,
                    fallbackTitle = tile.title,
                    year = tile.year?.toIntOrNull(),
                    localTileKey = tile.key,
                )
            }
            else -> {
                _navState.value = TvStateLogic.pushRoute(_navState.value, TvRoute.LibraryVideoDetail(tile.key))
            }
        }
    }

    private fun handleApiUrlCandidate(rawUrl: String?) {
        val clean = rawUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() } ?: return
        engineStart.answered()
        val changed = _apiUrl.value != clean
        if (changed) {
            _apiUrl.value = clean
        }
        updateLocalMetaConfig()
        if (lastLoadedApiUrl != clean) {
            lastLoadedApiUrl = clean
            refreshCore()
            loadExternalConfig()
            refreshHomeShelves(force = false)
            if (_navState.value.activeTab == TvTab.Discover) {
                if (_discoverType.value == "videos") {
                    refreshDiscoverVideos(forceRefresh = false)
                } else {
                    refreshCatalogBrowse()
                }
            }
            refreshAcquireJobs()
            val pendingQuery = _searchQuery.value.trim()
            if (pendingQuery.length >= 2) {
                submitSearch(pendingQuery)
            }
        }
    }

    private fun updateLocalMetaConfig() {
        val st = _settings.value
        ExternalDiscoveryApi.configureLocalMeta(
            apiBaseUrl = _apiUrl.value,
            failClosed = st.privateRouting || st.p2pOnlyMetadata,
        )
    }

    fun refreshCore() {
        refreshJob?.cancel()
        refreshJob = scope.launch {
            library.recoverWith(
                status = {
                    runCatching { worker.status() }.onSuccess { st ->
                        _status.value = st
                        handleApiUrlCandidate(st.apiUrl)
                    }.getOrNull()
                },
                serves = { st -> servesSavedAccount(st, _settings.value, _firstRunState.value.accountMode.isGuestLike) },
            )
            // runCatching above also catches a cancel; recoverWith ends a cancelled refresh before its search, so it
            // does not replace a newer library search.
            library.refresh()
            showLateGlobalHits()
            refreshAccountDetailsInternal()
        }
    }

    // Hits a relay sent after the search on screen returned: read from the rows the engine holds, asking no relay or
    // provider again, and shown only while that same search or sources picker is still on screen. An update that comes
    // while either is still busy is read when it completes.
    private suspend fun showLateGlobalHits() {
        showLateSearchHits()
        showLatePickerHits()
    }

    // The search box may already hold other words, its search not started yet (debounce).
    private suspend fun showLateSearchHits() {
        val gs = _globalSearch.value
        val onScreen = { _globalSearch.value == gs && _searchQuery.value.trim() == gs.query }
        if (gs.query.isBlank() || gs.busy || !onScreen()) return
        val hits = runCatching { worker.searchGlobal(gs.query, cached = true) }.getOrNull().orEmpty()
        if (hits.size > gs.rows.size && onScreen()) _globalSearch.value = gs.copy(rows = hits)
    }

    private suspend fun showLatePickerHits() {
        val ps = _externalSearchState.value
        val res = ps.result ?: return
        if (ps.target == null || ps.busy) return
        // The engine searched relays with the request's words and id; the response names the id as its query when it had no words.
        val query = res.query.takeIf { it != res.id }.orEmpty()
        val hits = runCatching { worker.searchGlobal(query, id = res.id, cached = true) }.getOrNull().orEmpty()
        if (hits.size <= res.peartube.global.size || _externalSearchState.value != ps) return
        val global = hits.map {
            ExternalGlobalHit(key = it.key, id = it.id, title = it.title, magnetUrl = it.magnetUrl, size = it.size, relays = it.relays)
        }
        _externalSearchState.value = ps.copy(result = res.copy(peartube = res.peartube.copy(global = global)))
    }

    // Searches the library again; the Retry of the library screen. A search still running gives way to this one.
    fun retryLibrary() {
        scope.launch { library.refresh() }
    }

    fun refreshAccountDetails() {
        scope.launch { refreshAccountDetailsInternal() }
    }

    /**
     * A mark of the account that this TV has saved while the engine serves it, by the rule of the library list; else
     * null. An answer about the account may be shown, or delete local files, only if the mark is the same, not null,
     * before the call and after it: a link can change the account while the answer is on its way.
     */
    private fun savedAccountMark(): Pair<Long, Long>? {
        val settled = library.settledAccount() ?: return null
        val firstRun = _firstRunState.value
        // From "reopening" the engine holds the identity of the new account, before the node opens its channel.
        if (firstRun.activeStep is TvFirstRunStep.Finishing) return null
        val settings = _settings.value
        val guest = firstRun.accountMode.isGuestLike
        // A TV that has an account but saved no channel (an older install) has nothing to compare.
        if (guest || settings.tracker.isNotBlank()) {
            val st = _status.value ?: return null
            if (!servesSavedAccount(st, settings, guest)) return null
        }
        return settled to firstRun.activeAttemptId
    }

    /**
     * savedAccountMark(), after a read of the node status if none has arrived since the app started. A status that
     * another call brings ends the wait too, so what waits here is done before any later answer of the engine.
     */
    private suspend fun readSavedAccountMark(): Pair<Long, Long>? {
        if (_status.value == null) {
            coroutineScope {
                val read = launch {
                    runCatching { worker.status() }.onSuccess { if (_status.value == null) _status.value = it }
                }
                val known = launch {
                    _status.first { it != null }
                    read.cancel()
                }
                read.join()
                known.cancel()
            }
        }
        return savedAccountMark()
    }

    // Events that wait for the first status: only the newest of each kind counts.
    private var sourcesTurn = 0L
    private var vaultTurn = 0L

    /** The last vault status of the saved account, with the account mark at that time. */
    @Volatile private var vaultProof: Pair<VaultStatus, Pair<Long, Long>>? = null
    private var pairTurn = 0L

    // An event came and was not used yet. The refresh that finds the saved account reads the current state instead:
    // the event itself may be of another account.
    private var sourcesMissed = false
    private var pairMissed = false

    /** The user unlocked the vault of the engine, but the screen stays locked until the saved account is open. */
    private var vaultOpenForLink = false

    /**
     * Shows a vault status of the saved account (`ours`). Of any other status only a lock counts: it hides what a
     * lock hides, and shows and deletes nothing.
     */
    private fun takeVaultStatus(status: VaultStatus, ours: Boolean) {
        if (!ours && !status.locked) return
        vaultTurn++
        if (status.locked) vaultOpenForLink = false
        if (ours) vaultProof = savedAccountMark()?.let { status to it }
        _vaultStatus.value = if (ours) status else _vaultStatus.value.copy(configured = true, locked = true)
    }

    private fun takeSources(list: List<SourceSpec>) {
        sourcesTurn++
        sourcesMissed = false
        val cur = _settings.value
        val merged = cur.copy(sources = list)
        if (merged != cur) {
            _settings.value = merged
            saveSettingsToDisk(merged)
        }
    }

    private fun takePairStatus(status: PairStatus) {
        val announced = pairMissed
        pairTurn++
        pairMissed = false
        _pairStatus.value = status
        if (announced && status.mode != "candidate" && status.pendingRequest != null &&
            _navState.value.overlay != TvOverlay.PairApprove
        ) {
            _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.PairApprove)
        }
    }

    private suspend fun refreshAccountDetailsInternal() {
        val mark = readSavedAccountMark() ?: return
        suspend fun <T> read(call: suspend () -> T, show: (T) -> Unit) {
            runCatching { call() }.onSuccess { if (savedAccountMark() == mark) show(it) }
        }
        read({ worker.identity() }) { _identity.value = it }
        read({ worker.vaultStatus() }) { vst ->
            takeVaultStatus(vst, ours = true)
            if (vst.configured) scrubLocalPersonalFiles()
        }
        read({ worker.accountSyncStatus() }) { _accountSyncStatus.value = it }
        val pairAt = pairTurn
        read({ worker.pairStatus() }) { if (pairAt == pairTurn) takePairStatus(it) }
        if (!sourcesMissed) return
        val sourcesAt = sourcesTurn
        read({ worker.status() }) { st ->
            // An engine without an open node lists no sources and names no channel. A guest node names none either.
            val guest = st.guest && _firstRunState.value.accountMode.isGuestLike
            val open = guest || st.channel.isNotBlank() && st.channel == _status.value?.channel
            if (sourcesAt == sourcesTurn && open) {
                // As followedSources() in src/index.js, which makes the list of the event.
                takeSources(
                    st.sources.filter { !it.writable && (!it.primary || it.alias.isNotEmpty()) }
                        .map { SourceSpec(it.key.lowercase(), it.kind, it.alias) },
                )
            }
        }
    }

    fun refreshAcquireJobs() {
        if (_apiUrl.value.isNullOrBlank()) return
        scope.launch { loadAcquireJobs() }
    }

    /**
     * Reads the job list and applies it. True when the engine answered with a job list: the saves then hold that list
     * or a newer one.
     */
    private suspend fun loadAcquireJobs(): Boolean {
        val snapshot = jobLists.start()
        // Strict: a list ends the saves whose job it leaves out, so a reply that is no job list must change nothing.
        return loopbackApi.listJobs(strict = true).onSuccess { jobs ->
            if (!jobLists.accept(snapshot)) return@onSuccess
            updateSaves(_saves.value.jobs(jobs, snapshot, library.mark(), SystemClock.elapsedRealtime()))
            _acquireJobs.value = jobs
            if (_saves.value.follows || jobs.any { it.isActive }) pollExternalSaves()
        }.isSuccess
    }

    /**
     * Sets the saves to [next]. A done save waits for a library list from a search that started after the TV read its
     * job, so a search starts at once when none started since.
     */
    private fun updateSaves(next: TvSaves) {
        _saves.value = next
        // Undispatched, the search takes its number now: a second done save before it runs needs no second search.
        if (next.needsSearch(library.mark())) scope.launch(start = CoroutineStart.UNDISPATCHED) { library.refresh() }
    }

    /**
     * Reads the job list every 2 s while the TV follows a save or a job is active, as the phone does, so the Save
     * buttons of the page and the player follow it. While a done save waits for a library list and no search runs,
     * as after a search that failed, each tick starts a search.
     */
    private fun pollExternalSaves() {
        if (externalSavesPoll?.isActive == true) return
        externalSavesPoll = scope.launch {
            while (_saves.value.follows || _acquireJobs.value.any { it.isActive }) {
                delay(2_000L)
                worker.awaitActive()
                if (!_apiUrl.value.isNullOrBlank()) loadAcquireJobs()
                val load = library.state.value
                if (_saves.value.awaitsLibrary && !load.refreshing && !load.unlinked) {
                    scope.launch { library.refresh() }
                }
            }
        }
    }

    fun setDiscoverFilter(type: String? = null, list: String? = null, genre: String? = null) {
        if (type != null) _discoverType.value = type
        if (list != null) _discoverList.value = list
        if (genre != null) _discoverGenre.value = genre
        if (_discoverType.value == "videos") {
            refreshDiscoverVideos(forceRefresh = false)
        } else {
            refreshCatalogBrowse()
        }
    }

    fun refreshHomeShelves(force: Boolean = false) {
        if (_apiUrl.value.isNullOrBlank()) return
        if (!force && (homeShelvesJob?.isActive == true || _homeShelves.value.isNotEmpty())) return
        homeShelvesJob?.cancel()
        homeShelvesJob = scope.launch {
            val rawById = LinkedHashMap<String, TvCatalogShelf>()
            // Seed immediately from any cached Trending Movies / Series so Home renders fast
            if (_discoverItems.value.isNotEmpty()) {
                val spec = TvShelfLogic.HOME_SHELF_SPECS[0]
                rawById[spec.id] = TvCatalogShelf(
                    id = spec.id,
                    title = spec.title,
                    type = spec.type,
                    list = spec.list,
                    genre = spec.genre,
                    items = _discoverItems.value,
                    nextSkip = _discoverItems.value.size,
                )
            }
            if (_discoverTrendingSeries.value.isNotEmpty()) {
                val spec = TvShelfLogic.HOME_SHELF_SPECS[1]
                rawById[spec.id] = TvCatalogShelf(
                    id = spec.id,
                    title = spec.title,
                    type = spec.type,
                    list = spec.list,
                    genre = spec.genre,
                    items = _discoverTrendingSeries.value,
                    nextSkip = _discoverTrendingSeries.value.size,
                )
            }
            if (rawById.isNotEmpty()) {
                val seededSnapshot = TvShelfLogic.HOME_SHELF_SPECS.mapNotNull { rawById[it.id] }
                _homeShelves.value = withContext(Dispatchers.Default) {
                    TvShelfLogic.deduplicateShelves(seededSnapshot)
                }
            }

            // Load first 4 Home shelves immediately for instant first paint, then pace remaining shelves in waves of 3
            val firstWave = TvShelfLogic.HOME_SHELF_SPECS.take(4)
            val remainingWaves = TvShelfLogic.HOME_SHELF_SPECS.drop(4).chunked(3)
            val waves = buildList {
                if (firstWave.isNotEmpty()) add(firstWave)
                addAll(remainingWaves)
            }
            for ((waveIdx, wave) in waves.withIndex()) {
                if (waveIdx > 0) {
                    delay(180L)
                }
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
                            val shuffled = TvShelfLogic.shuffleForSession(items, sessionShuffleSeed, spec.id)
                            rawById[spec.id] = TvCatalogShelf(
                                id = spec.id,
                                title = spec.title,
                                type = spec.type,
                                list = spec.list,
                                genre = spec.genre,
                                items = shuffled,
                                hasMore = items.size >= 15,
                                nextSkip = items.size,
                            )
                            if (spec.id == "home_trending_movies" && _discoverItems.value.isEmpty()) {
                                _discoverItems.value = shuffled
                            } else if (spec.id == "home_trending_series" && _discoverTrendingSeries.value.isEmpty()) {
                                _discoverTrendingSeries.value = shuffled
                            }
                        }
                    }
                }
                val waveSnapshot = TvShelfLogic.HOME_SHELF_SPECS.mapNotNull { rawById[it.id] }
                _homeShelves.value = withContext(Dispatchers.Default) {
                    TvShelfLogic.deduplicateShelves(waveSnapshot)
                }
            }
        }
    }

    fun refreshDiscoverShelves(type: String, force: Boolean = false) {
        if (_apiUrl.value.isNullOrBlank()) return
        val isSeries = type.equals("series", ignoreCase = true)
        val normalizedType = if (isSeries) "series" else "movie"
        val specs = if (isSeries) TvShelfLogic.DISCOVER_SERIES_SHELF_SPECS else TvShelfLogic.DISCOVER_MOVIE_SHELF_SPECS
        val target = if (isSeries) _discoverSeriesShelves else _discoverMovieShelves
        if (!force && (target.value.isNotEmpty() || (discoverShelvesJob?.isActive == true && discoverShelvesJobType == normalizedType))) {
            return
        }
        discoverShelvesJob?.cancel()
        discoverShelvesJobType = normalizedType
        discoverShelvesJob = scope.launch {
            val rawById = LinkedHashMap<String, TvCatalogShelf>()
            val firstWave = specs.take(4)
            val remainingWaves = specs.drop(4).chunked(3)
            val waves = buildList {
                if (firstWave.isNotEmpty()) add(firstWave)
                addAll(remainingWaves)
            }
            for ((waveIdx, wave) in waves.withIndex()) {
                if (waveIdx > 0) {
                    delay(140L)
                }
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
                            val shuffled = TvShelfLogic.shuffleForSession(items, sessionShuffleSeed, spec.id)
                            rawById[spec.id] = TvCatalogShelf(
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
                    TvShelfLogic.deduplicateShelves(waveSnapshot)
                }
            }
        }
    }

    fun loadMoreHomeShelf(shelfId: String) {
        loadMoreIntoShelfList(_homeShelves, shelfId)
    }

    fun loadMoreDiscoverShelf(type: String, shelfId: String) {
        val target = if (type.equals("series", ignoreCase = true)) _discoverSeriesShelves else _discoverMovieShelves
        loadMoreIntoShelfList(target, shelfId)
    }

    private fun loadMoreIntoShelfList(
        flow: MutableStateFlow<List<TvCatalogShelf>>,
        shelfId: String,
    ) {
        if (_apiUrl.value.isNullOrBlank()) return
        val currentList = flow.value
        val idx = currentList.indexOfFirst { it.id == shelfId }
        if (idx < 0) return
        val shelf = currentList[idx]
        if (shelf.loadingMore || !shelf.hasMore) return
        flow.value = currentList.toMutableList().also { it[idx] = shelf.copy(loadingMore = true) }
        scope.launch {
            val res = loopbackApi.browseCatalog(
                type = shelf.type,
                list = shelf.list,
                genre = shelf.genre,
                skip = shelf.nextSkip,
            )
            val latestList = flow.value
            val latestIdx = latestList.indexOfFirst { it.id == shelfId }
            if (latestIdx < 0) return@launch
            val latestShelf = latestList[latestIdx]
            val siblingIds = latestList
                .filter { it.id != shelfId }
                .flatMap { it.items }
                .map { it.imdbId.trim().lowercase(Locale.ROOT) }
                .toSet()
            res.onSuccess { page ->
                val shuffledIncoming = TvShelfLogic.shuffleForSession(
                    page.items,
                    sessionShuffleSeed,
                    "${shelf.id}:skip:${latestShelf.nextSkip}",
                )
                val merged = TvShelfLogic.mergePageItems(latestShelf.items, shuffledIncoming, globalExcludedIds = siblingIds)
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

    fun loadMoreDiscoverGrid() {
        if (_apiUrl.value.isNullOrBlank() || _discoverBusy.value || _discoverLoadingMore.value || !_discoverHasMore.value) return
        val browseType = if (_discoverType.value == "videos") return else _discoverType.value
        val curList = _discoverList.value
        val curGenre = _discoverGenre.value
        _discoverLoadingMore.value = true
        val requestSkip = discoverGridNextSkip
        scope.launch {
            val res = loopbackApi.browseCatalog(
                type = browseType,
                list = curList,
                genre = curGenre,
                skip = requestSkip,
            )
            if (_discoverType.value != browseType || _discoverList.value != curList || _discoverGenre.value != curGenre) {
                _discoverLoadingMore.value = false
                return@launch
            }
            res.onSuccess { page ->
                val shuffledIncoming = TvShelfLogic.shuffleForSession(
                    page.items,
                    sessionShuffleSeed,
                    "grid:$browseType:$curList:$curGenre:skip:$requestSkip",
                )
                val merged = TvShelfLogic.mergePageItems(_discoverItems.value, shuffledIncoming)
                val gained = merged.size > _discoverItems.value.size
                _discoverItems.value = merged
                discoverGridNextSkip = requestSkip + page.items.size.coerceAtLeast(20)
                _discoverHasMore.value = page.items.isNotEmpty() && gained
            }
            _discoverLoadingMore.value = false
        }
    }

    fun refreshCatalogBrowse() {
        if (_apiUrl.value.isNullOrBlank()) return
        val browseType = if (_discoverType.value == "videos") "movie" else _discoverType.value
        catalogBrowseJob?.cancel()
        _discoverBusy.value = true
        _discoverError.value = null
        _discoverHasMore.value = true
        discoverGridNextSkip = 0
        refreshHomeShelves(force = false)
        if (_navState.value.activeTab == TvTab.Discover && _discoverGenre.value.isEmpty() && _discoverList.value == "top") {
            refreshDiscoverShelves(browseType, force = false)
        }
        val curList = _discoverList.value
        val curGenre = _discoverGenre.value
        catalogBrowseJob = scope.launch {
            try {
                coroutineScope {
                    val primaryDef = async {
                        loopbackApi.browseCatalog(
                            type = browseType,
                            list = curList,
                            genre = curGenre,
                        )
                    }
                    val seriesDef = async {
                        if (_discoverTrendingSeries.value.isEmpty()) {
                            loopbackApi.browseCatalog(type = "series", list = "top")
                        } else null
                    }
                    val primaryRes = primaryDef.await()
                    primaryRes.onSuccess { res ->
                        val primaryScope = if (browseType == "movie" && curList == "top" && curGenre.isEmpty()) {
                            "home_trending_movies"
                        } else {
                            "grid:$browseType:$curList:$curGenre:skip:0"
                        }
                        val shuffled = TvShelfLogic.shuffleForSession(res.items, sessionShuffleSeed, primaryScope)
                        val deduped = TvShelfLogic.mergePageItems(emptyList(), shuffled)
                        _discoverItems.value = deduped
                        discoverGridNextSkip = res.items.size
                        _discoverHasMore.value = res.items.isNotEmpty()
                        _discoverError.value = res.error
                    }.onFailure { err ->
                        _discoverError.value = err.message ?: "Could not load catalog."
                    }
                    seriesDef.await()?.onSuccess { res ->
                        val shuffledSeries = TvShelfLogic.shuffleForSession(
                            res.items,
                            sessionShuffleSeed,
                            "home_trending_series",
                        )
                        _discoverTrendingSeries.value = TvShelfLogic.mergePageItems(emptyList(), shuffledSeries)
                    }
                }
            } finally {
                _discoverBusy.value = false
            }
        }
    }

    // --- Grayjay-style External Videos & Creator Channels ---

    fun refreshDiscoverVideos(forceRefresh: Boolean = false) {
        if (_apiUrl.value.isNullOrBlank()) return
        discoverVideoJob?.cancel()
        _discoverVideoBusy.value = true
        _discoverVideoError.value = null
        val topic = _discoverVideoTopic.value.trim()
        val source = _discoverVideoSource.value.trim().lowercase(Locale.ROOT)
        discoverVideoJob = scope.launch {
            try {
                if (topic.isEmpty()) {
                    _discoverBrowseCreators.value = emptyList()
                    val res = loopbackApi.getDiscoverFeed(
                        source = source,
                        refresh = forceRefresh,
                        limit = 40,
                    )
                    res.onSuccess { feed ->
                        _discoverCreators.value = feed.creators
                        _discoverVideoItems.value = feed.items
                        _discoverVideoError.value = if (feed.items.isEmpty()) {
                            feed.errors.firstOrNull()?.message
                        } else {
                            null
                        }
                        syncDiscoverFollowStates(feed.creators)
                    }.onFailure { err ->
                        _discoverVideoError.value = err.message ?: "Could not load followed videos."
                    }
                } else {
                    coroutineScope {
                        val creatorsDef = async {
                            if (_discoverCreators.value.isEmpty()) {
                                loopbackApi.listDiscoverCreators().getOrNull()
                            } else {
                                null
                            }
                        }
                        val sources = if (source.isNotEmpty()) {
                            listOf(source)
                        } else {
                            listOf("youtube", "rumble", "odysee", "peertube")
                        }
                        val browseDef = async {
                            loopbackApi.browseDiscover(
                                query = topic,
                                sources = sources,
                                limit = 12,
                            )
                        }
                        creatorsDef.await()?.let { list ->
                            _discoverCreators.value = list
                            syncDiscoverFollowStates(list)
                        }
                        browseDef.await().onSuccess { parsed ->
                            _discoverBrowseCreators.value = TvStateLogic.syncCreatorListFollowState(
                                candidates = parsed.creators,
                                followedCreators = _discoverCreators.value,
                            )
                            _discoverVideoItems.value = parsed.items
                            _discoverVideoError.value = if (parsed.items.isEmpty() && parsed.creators.isEmpty()) {
                                parsed.errors.firstOrNull()?.message
                            } else {
                                null
                            }
                        }.onFailure { err ->
                            _discoverVideoError.value = err.message ?: "Could not browse \"$topic\"."
                        }
                    }
                }
            } finally {
                _discoverVideoBusy.value = false
            }
        }
    }

    fun browseDiscoverVideoTopic(topic: String) {
        _discoverVideoTopic.value = topic.trim()
        refreshDiscoverVideos(forceRefresh = false)
    }

    fun setDiscoverVideoSource(source: String) {
        _discoverVideoSource.value = source.trim().lowercase(Locale.ROOT)
        refreshDiscoverVideos(forceRefresh = false)
    }

    fun openExternalVideo(url: String, source: String = "", fallbackTitle: String = "") {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanTitle = fallbackTitle.trim()
        val route = TvRoute.ExternalVideo(
            url = cleanUrl,
            source = cleanSource,
            fallbackTitle = cleanTitle,
        )
        _navState.value = TvStateLogic.pushRoute(_navState.value, route)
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
        if (_apiUrl.value.isNullOrBlank()) {
            _externalVideoError.value = "The local peer engine is still starting. Wait a moment and try again."
            return
        }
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
            try {
                if (_discoverCreators.value.isEmpty()) {
                    loopbackApi.listDiscoverCreators().onSuccess { _discoverCreators.value = it }
                }
                loopbackApi.discoverWatch(
                    url = cleanUrl,
                    source = cleanSource,
                    quality = quality,
                    audioOnly = audioOnly,
                ).onSuccess { parsed ->
                    if (externalVideoRequestUrl != cleanUrl) return@onSuccess
                    val synced = TvStateLogic.syncWatchFollowState(parsed, _discoverCreators.value) ?: parsed
                    _externalVideoWatch.value = synced
                    _externalVideoQuality.value = synced.selectedQuality.ifBlank {
                        synced.qualities.firstOrNull()?.id
                    }
                    _externalVideoError.value = null
                }.onFailure { err ->
                    if (externalVideoRequestUrl != cleanUrl) return@onFailure
                    _externalVideoError.value = err.message ?: "Could not load external video."
                }
            } finally {
                if (externalVideoRequestUrl == cleanUrl) {
                    _externalVideoLoading.value = false
                }
            }
        }
    }

    fun selectExternalVideoQuality(qualityId: String) {
        val clean = qualityId.trim()
        if (clean.isEmpty()) return
        _externalVideoQuality.value = clean
    }

    fun resumeExternalVideo(
        url: String,
        source: String = "",
        fallbackTitle: String = "",
        startMs: Long = 0L,
    ) {
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return
        if (_apiUrl.value.isNullOrBlank()) {
            _notice.value = "The local peer engine is still starting. Wait a moment and try again."
            return
        }
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val resumeMs = if (startMs > 0L) {
            startMs
        } else {
            TvRecentWatchLogic.resumePositionMs(
                items = _recentlyWatched.value,
                id = "ext:$cleanUrl",
                externalUrl = cleanUrl,
            )
        }
        externalPlayJob?.cancel()
        _externalPlayBusy.value = true
        externalPlayJob = scope.launch {
            try {
                loopbackApi.discoverWatch(
                    url = cleanUrl,
                    source = cleanSource,
                ).onSuccess { parsed ->
                    val synced = TvStateLogic.syncWatchFollowState(parsed, _discoverCreators.value) ?: parsed
                    _externalVideoWatch.value = synced
                    _externalVideoQuality.value = synced.selectedQuality.ifBlank {
                        synced.qualities.firstOrNull()?.id
                    }
                    playExternalVideoStream(
                        watch = synced,
                        startMs = resumeMs,
                        resumeIfPartial = true,
                    )
                }.onFailure { err ->
                    _notice.value = err.message ?: "Opening video details…"
                    openExternalVideo(
                        url = cleanUrl,
                        source = cleanSource,
                        fallbackTitle = fallbackTitle,
                    )
                }
            } finally {
                _externalPlayBusy.value = false
            }
        }
    }

    /**
     * The save state of the Discover video at [url] as video or as audio: the one state that the video page, the
     * player and a tap on Save follow (TvSaves.state). [watch] gives the acquire id and the creator when it is the
     * watch result of [url]. The page passes the [saves] and [entries] that it collects. The inLibrary flag of the
     * watch result does not count: the relay matches library items by title, also an audio copy of the video.
     */
    fun discoverSaveState(
        watch: DiscoverWatchResult?,
        url: String,
        title: String,
        audioOnly: Boolean,
        saves: TvSaves = _saves.value,
        entries: List<Entry> = _entries.value,
    ): ExternalSaveState = saves.state(discoverSaveNames(watch, url, title, audioOnly), entries)

    // The items that name a save of the video at [url]: the item that a save from this TV makes, and for a video also
    // the item with the acquire id of the watch result, which another device can save.
    private fun discoverSaveNames(
        watch: DiscoverWatchResult?,
        url: String,
        title: String,
        audioOnly: Boolean,
    ): List<TvSaveItem> {
        val cleanUrl = url.trim()
        val matching = watch?.takeIf { it.webpageUrl.equals(cleanUrl, ignoreCase = true) }
        val cleanTitle = title.trim().ifBlank { cleanUrl }
        val saved = TvSaveItem.of(discoverAcquireId(matching, cleanUrl, cleanTitle, audioOnly), audioOnly)
        val rawId = matching?.acquireId?.trim().orEmpty()
        if (audioOnly || rawId.isEmpty()) return listOf(saved)
        val raw = TvSaveItem.of(rawId, audio = false)
        return if (raw == saved) listOf(saved) else listOf(saved, raw)
    }

    // The acquire id that a save of the video at [cleanUrl] sends. [matching] is the watch result of [cleanUrl].
    private fun discoverAcquireId(
        matching: DiscoverWatchResult?,
        cleanUrl: String,
        cleanTitle: String,
        audioOnly: Boolean,
    ): String = TvStateLogic.normalizeDiscoverAcquireId(
        rawId = matching?.acquireId.orEmpty(),
        title = cleanTitle,
        creatorName = matching?.creator?.displayName.orEmpty(),
        url = cleanUrl,
        audioOnly = audioOnly,
    )

    fun playExternalVideoStream(
        watch: DiscoverWatchResult,
        qualityId: String? = null,
        startMs: Long = 0L,
        resumeIfPartial: Boolean = true,
        fromQueue: Boolean = false,
    ) {
        val base = _apiUrl.value?.trim()?.trimEnd('/')
        if (base.isNullOrEmpty()) {
            _notice.value = "The local peer engine is still starting. Wait a moment and try again."
            return
        }
        val requested = qualityId?.trim()?.takeIf { it.isNotEmpty() }
            ?: _externalVideoQuality.value?.trim()?.takeIf { it.isNotEmpty() }
            ?: watch.selectedQuality.trim()
        val picked = TvStateLogic.pickVideoQualityOption(watch, requested)
        val rawStreamUrl = picked?.streamUrl?.takeIf { it.isNotBlank() } ?: watch.streamUrl
        val resolvedUrl = TvStateLogic.resolveLoopbackStreamUrl(base, rawStreamUrl)
        if (resolvedUrl.isEmpty()) {
            _notice.value = "No playable stream URL available for this video."
            return
        }
        val activeQualityId = picked?.id?.takeIf { it.isNotBlank() } ?: requested
        if (activeQualityId.isNotBlank()) {
            _externalVideoQuality.value = activeQualityId
        }
        cancelPlaybackRecovery()
        localRetryAttempt = 0
        stopMusic()
        recordWatchedDiscoverUrl(watchedDiscoverUrls, watch.webpageUrl)
        if (fromQueue) {
            _videoQueue.value = TvStateLogic.appendDiscoverRelatedToQueue(
                state = _videoQueue.value,
                watch = watch,
                watchedUrls = watchedDiscoverUrls,
            )
        } else {
            seriesQueuePopulateJob?.cancel()
            seriesQueuePopulateJob = null
            val pending = _videoQueue.value
            if (pending.currentIndex == -1 && pending.items.isNotEmpty()) {
                _videoQueue.value = TvStateLogic.attachPendingQueueToStandalonePlay(
                    pending,
                    TvVideoQueueItem.fromDiscoverWatch(watch),
                )
            } else {
                _videoQueue.value = TvStateLogic.buildDiscoverVideoQueue(
                    watch = watch,
                    watchedUrls = watchedDiscoverUrls,
                )
            }
        }
        val cleanTitle = watch.title.ifBlank { "External video" }
        val sourceTag = watch.source.ifBlank { "external" }
        val canonicalId = watch.acquireId.ifBlank { watch.id }
            .ifBlank { "ext:${ExternalImageCache.sha256Hex(watch.webpageUrl.ifBlank { resolvedUrl }).take(12)}" }
        val recentKey = "ext:${watch.webpageUrl.ifBlank { canonicalId }}"
        val effectiveStartMs = when {
            startMs > 0L -> startMs
            resumeIfPartial -> TvRecentWatchLogic.resumePositionMs(
                items = _recentlyWatched.value,
                id = recentKey,
                externalUrl = watch.webpageUrl,
            )
            else -> 0L
        }
        val synthEntry = Entry(
            key = "discover-watch:${watch.id.ifBlank { canonicalId }}:${activeQualityId.ifBlank { "default" }}",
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
        val session = ActiveExternalPlayback(
            token = "",
            id = canonicalId,
            title = cleanTitle,
            provider = sourceTag,
            canSaveToPearTube = watch.webpageUrl.isNotBlank(),
            homeRelayConfigured = _externalConfig.value?.capabilities?.homeRelayConfigured == true,
            saved = discoverSaveState(watch, watch.webpageUrl, cleanTitle, audioOnly = false) !=
                ExternalSaveState.Unsaved,
            discoverUrl = watch.webpageUrl,
            discoverSource = sourceTag,
            discoverCreatorName = watch.creator.displayName,
            discoverChapters = watch.chapters,
            discoverStoryboard = watch.storyboard,
            discoverWatch = watch,
        )
        _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        recordRecentWatch(
            TvRecentWatchItem(
                id = recentKey,
                kind = "external_video",
                title = cleanTitle,
                subtitle = listOfNotNull(
                    watch.creator.displayName.takeIf { it.isNotBlank() },
                    tvSourceDisplayLabel(sourceTag),
                ).joinToString(" · "),
                mediaType = "video",
                externalUrl = watch.webpageUrl,
                source = sourceTag,
                thumbnailUrl = watch.thumbnail,
                positionMs = effectiveStartMs,
                durationMs = (watch.duration ?: 0L).coerceAtLeast(0L) * 1000L,
                watchedAtMs = System.currentTimeMillis(),
            ),
        )
        _activePlayback.value = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = cleanTitle,
            streamUrl = resolvedUrl,
            mode = "http",
            startPositionMs = effectiveStartMs.coerceAtLeast(0L),
            entry = synthEntry,
            external = session,
        )
        clearActivePlaybackSegments()
        syncStreamingFlag()
        if (watch.wantsStoryboardFollowUp) fetchStoryboardLater(watch.webpageUrl)
    }

    /** Asks the relay for chapter frames after playback has started, then adds them to the live session. */
    private fun fetchStoryboardLater(url: String) {
        scope.launch(Dispatchers.IO) {
            val sb = loopbackApi.discoverStoryboard(url).getOrNull() ?: return@launch
            withContext(Dispatchers.Main) {
                val cur = _activePlayback.value
                val ext = cur?.external
                if (ext != null && ext.discoverUrl == url && ext.discoverStoryboard == null) {
                    _activePlayback.value = cur.copy(external = ext.copy(discoverStoryboard = sb))
                }
            }
        }
    }

    /**
     * Saves the Discover video at [url] to the library, as video or as audio. [watch] is the watch result of the page
     * or the player; without it, the watch result of the video page counts if it is of [url].
     */
    fun saveExternalVideo(url: String, title: String, audioOnly: Boolean = false, watch: DiscoverWatchResult? = null) {
        if (_firstRunState.value.accountMode.isGuestLike) return
        val cleanUrl = url.trim()
        if (cleanUrl.isEmpty()) return
        if (cleanUrl in _discoverSavingUrls.value) return
        val cleanTitle = title.trim().ifBlank { cleanUrl }
        val matchingWatch = (watch ?: _externalVideoWatch.value)?.takeIf {
            it.webpageUrl.equals(cleanUrl, ignoreCase = true)
        }
        // The page, the player and this tap follow one state: a tap starts no save while a save of the item runs,
        // while a done save waits for a fresh library list, or while the library list holds the item.
        if (discoverSaveState(matchingWatch, cleanUrl, cleanTitle, audioOnly) != ExternalSaveState.Unsaved) return
        val creatorName = matchingWatch?.creator?.displayName.orEmpty()
        val acquireId = discoverAcquireId(matchingWatch, cleanUrl, cleanTitle, audioOnly)
        val music = if (audioOnly) {
            MusicMeta(
                title = cleanTitle,
                artist = creatorName.takeIf { it.isNotBlank() },
            )
        } else {
            null
        }
        val item = TvSaveItem.of(acquireId, audioOnly)
        // The job lists of the engine leave out a Soulseek job until the mirror host of the engine runs, so the TV can
        // miss a Soulseek save of the video that runs: one that the engine restored after the first job list of the TV,
        // or one whose save ended when the lists left its job out for a minute. A Soulseek job has no music tags, so it
        // can name the video but never its audio. A tap on Save of the video reads a job list that starts after the
        // tap: the save follows a job of the video that the list shows running, with no second save.
        val readJobsFirst = !audioOnly
        _discoverSavingUrls.value = _discoverSavingUrls.value + cleanUrl
        _saves.value = _saves.value.requested(item)
        scope.launch {
            try {
                if (readJobsFirst) {
                    if (!loadAcquireJobs()) {
                        _notice.value = "Could not save \"$cleanTitle\"."
                        return@launch
                    }
                    val saves = _saves.value
                    if (saves.running[item] != TvSave.Requested || item in saves.done) return@launch
                }
                loopbackApi.acquire(
                    id = acquireId,
                    title = cleanTitle,
                    url = cleanUrl,
                    page = true,
                    audio = audioOnly,
                    music = music,
                ).onSuccess { job ->
                    _notice.value = if (audioOnly) {
                        "Saving audio for \"$cleanTitle\" to PearTube…"
                    } else {
                        "Saving \"$cleanTitle\" to PearTube…"
                    }
                    updateSaves(_saves.value.submitted(item, job, nextList = jobLists.next, mark = library.mark()))
                    refreshAcquireJobs()
                    pollExternalSaves()
                }.onFailure { err ->
                    _notice.value = err.message ?: "Could not save \"$cleanTitle\"."
                }
            } finally {
                _discoverSavingUrls.value = _discoverSavingUrls.value - cleanUrl
                _saves.value = _saves.value.requestEnded(item)
            }
        }
    }

    fun toggleFollowCreator(
        source: String,
        url: String,
        name: String,
        creatorId: String,
        currentlyFollowed: Boolean,
    ) {
        if (_discoverFollowBusy.value) return
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanUrl = url.trim()
        val cleanName = name.trim()
        val cleanId = creatorId.trim()
        val matched = TvStateLogic.findFollowedCreator(
            creators = _discoverCreators.value,
            id = cleanId,
            url = cleanUrl,
            source = cleanSource,
            name = cleanName,
        )
        if (currentlyFollowed) {
            val targetId = matched?.id?.takeIf { it.isNotBlank() } ?: cleanId
            if (targetId.isEmpty()) return
            _discoverFollowBusy.value = true
            scope.launch {
                try {
                    loopbackApi.unfollowDiscoverCreator(targetId).onSuccess { res ->
                        _discoverCreators.value = res.creators
                        syncDiscoverFollowStates(res.creators)
                        val syncSource = matched?.source?.ifBlank { cleanSource } ?: cleanSource
                        if (syncSource.isNotBlank() &&
                            !_vaultStatus.value.locked &&
                            _accountSyncStatus.value.open &&
                            _accountSyncStatus.value.writable
                        ) {
                            val canonKey = DiscoverAccountKeyLogic.canonicalKey(
                                syncSource,
                                targetId,
                                matched?.channelId.orEmpty(),
                            )
                            if (canonKey.isNotBlank()) runCatching { worker.accountDelete(canonKey) }
                            DiscoverAccountKeyLogic.legacyDoublePrefixedKey(syncSource, targetId)?.let { legacyKey ->
                                runCatching { worker.accountDelete(legacyKey) }
                            }
                        }
                        if (_discoverVideoTopic.value.isEmpty()) {
                            _discoverVideoItems.value = _discoverVideoItems.value.filterNot { it.creatorId == targetId }
                        }
                        val label = matched?.displayName?.ifBlank { cleanName } ?: cleanName.ifBlank { "creator" }
                        _notice.value = "Unfollowed $label"
                    }.onFailure { err ->
                        _notice.value = err.message ?: "Could not unfollow creator."
                    }
                } finally {
                    _discoverFollowBusy.value = false
                }
            }
        } else {
            val followTarget = cleanUrl.ifBlank { cleanId }
            if (followTarget.isEmpty()) return
            _discoverFollowBusy.value = true
            scope.launch {
                try {
                    loopbackApi.followDiscoverCreator(
                        url = followTarget,
                        source = cleanSource.takeIf { it.isNotEmpty() },
                        name = cleanName.takeIf { it.isNotEmpty() },
                    ).onSuccess { res ->
                        _discoverCreators.value = res.creators
                        syncDiscoverFollowStates(res.creators)
                        res.creator?.let { creator ->
                            val srcName = creator.source.ifBlank { cleanSource }.ifBlank { "web" }
                            val cId = creator.id.ifBlank { creator.url }
                            val accountKey = DiscoverAccountKeyLogic.canonicalKey(srcName, cId, creator.channelId)
                            if (accountKey.isNotBlank() &&
                                !_vaultStatus.value.locked &&
                                _accountSyncStatus.value.open &&
                                _accountSyncStatus.value.writable
                            ) {
                                runCatching {
                                    worker.accountPut(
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
                        }
                        val label = res.creator?.displayName?.takeIf { it.isNotBlank() }
                            ?: cleanName.ifBlank { "creator" }
                        _notice.value = "Followed $label"
                        if (_discoverType.value == "videos" && _discoverVideoTopic.value.isEmpty()) {
                            refreshDiscoverVideos(forceRefresh = true)
                        }
                    }.onFailure { err ->
                        _notice.value = err.message ?: "Could not follow creator."
                    }
                } finally {
                    _discoverFollowBusy.value = false
                }
            }
        }
    }

    fun openCreatorChannel(
        url: String,
        source: String = "",
        fallbackName: String = "",
        creatorId: String = "",
    ) {
        val cleanUrl = url.trim()
        val cleanId = creatorId.trim()
        if (cleanUrl.isEmpty() && cleanId.isEmpty()) return
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanName = fallbackName.trim()
        val route = TvRoute.CreatorChannel(
            url = cleanUrl,
            source = cleanSource,
            fallbackName = cleanName,
            creatorId = cleanId,
        )
        _navState.value = TvStateLogic.pushRoute(_navState.value, route)
        loadCreatorChannel(url = cleanUrl, source = cleanSource, creatorId = cleanId)
    }

    fun loadCreatorChannel(
        url: String = "",
        source: String = "",
        creatorId: String = "",
    ) {
        val cleanUrl = url.trim()
        val cleanSource = source.trim().lowercase(Locale.ROOT)
        val cleanId = creatorId.trim()
        if (cleanUrl.isEmpty() && cleanId.isEmpty()) return
        if (_apiUrl.value.isNullOrBlank()) {
            _creatorChannelError.value = "The local peer engine is still starting. Wait a moment and try again."
            return
        }
        val key = "$cleanSource|$cleanId|$cleanUrl"
        creatorChannelJob?.cancel()
        if (creatorChannelRequestKey != key) {
            _creatorChannel.value = null
        }
        creatorChannelRequestKey = key
        _creatorChannelLoading.value = true
        _creatorChannelError.value = null
        creatorChannelJob = scope.launch {
            try {
                if (_discoverCreators.value.isEmpty()) {
                    loopbackApi.listDiscoverCreators().onSuccess { _discoverCreators.value = it }
                }
                loopbackApi.discoverChannel(
                    url = cleanUrl,
                    source = cleanSource,
                    creatorId = cleanId,
                ).onSuccess { parsed ->
                    if (creatorChannelRequestKey != key) return@onSuccess
                    val synced = TvStateLogic.syncChannelFollowState(parsed, _discoverCreators.value) ?: parsed
                    _creatorChannel.value = synced
                    _creatorChannelError.value = null
                }.onFailure { err ->
                    if (creatorChannelRequestKey != key) return@onFailure
                    _creatorChannelError.value = err.message ?: "Could not load creator channel."
                }
            } finally {
                if (creatorChannelRequestKey == key) {
                    _creatorChannelLoading.value = false
                }
            }
        }
    }

    private fun syncDiscoverFollowStates(creators: List<DiscoverCreator>) {
        _externalVideoWatch.value = TvStateLogic.syncWatchFollowState(_externalVideoWatch.value, creators)
        _creatorChannel.value = TvStateLogic.syncChannelFollowState(_creatorChannel.value, creators)
        _discoverBrowseCreators.value = TvStateLogic.syncCreatorListFollowState(_discoverBrowseCreators.value, creators)
        _searchExternalCreators.value = TvStateLogic.syncCreatorListFollowState(_searchExternalCreators.value, creators)
    }

    private fun tvCatalogBlockedByPrivacy(): Boolean =
        _settings.value.privateRouting || _settings.value.p2pOnlyMetadata

    fun loadTitleDetail(imdbId: String, type: String = "movie") {
        val cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        val normType = if (type.trim().equals("series", ignoreCase = true)) "series" else "movie"
        val cacheKey = "$normType:$cleanImdb"
        titleDetailJob?.cancel()
        similarTitlesJob?.cancel()

        val cachedDetail = synchronized(detailCacheLock) { titleDetailCache[cacheKey] }
        val cachedSimilar = synchronized(detailCacheLock) {
            similarTitlesCache[cacheKey]
                ?: cachedDetail?.let { similarTitlesCache["${it.type}:$cleanImdb"] }
        }
        if (cachedDetail != null) {
            val needSimilar = cachedSimilar == null && !tvCatalogBlockedByPrivacy() && !_apiUrl.value.isNullOrBlank()
            _titleDetailState.value = TvTitleDetailState(
                imdbId = cleanImdb,
                type = cachedDetail.type,
                busy = false,
                detail = cachedDetail,
                similar = cachedSimilar.orEmpty(),
                similarBusy = needSimilar,
            )
            if (needSimilar) {
                loadSimilarTitlesForDetail(cleanImdb, cachedDetail)
            }
            return
        }

        if (_apiUrl.value.isNullOrBlank()) {
            _titleDetailState.value = TvTitleDetailState(
                imdbId = cleanImdb.ifEmpty { imdbId },
                type = normType,
                busy = false,
                similar = cachedSimilar.orEmpty(),
            )
            return
        }

        _titleDetailState.value = TvTitleDetailState(
            imdbId = cleanImdb.ifEmpty { imdbId },
            type = normType,
            busy = true,
            similar = cachedSimilar.orEmpty(),
        )
        titleDetailJob = scope.launch {
            val res = loopbackApi.getCatalogTitle(imdbId = cleanImdb.ifEmpty { imdbId }, type = normType)
            if (TvRecentWatchLogic.normalizeImdbId(_titleDetailState.value.imdbId) != cleanImdb) return@launch
            res.onSuccess { detail ->
                val detailType = if (detail.type.trim().equals("series", ignoreCase = true)) "series" else "movie"
                val detailKey = "$detailType:$cleanImdb"
                val simCached = synchronized(detailCacheLock) {
                    titleDetailCache[cacheKey] = detail
                    if (detailKey != cacheKey) titleDetailCache[detailKey] = detail
                    similarTitlesCache[detailKey] ?: similarTitlesCache[cacheKey]
                }
                val needSimilar = simCached == null && !tvCatalogBlockedByPrivacy()
                _titleDetailState.value = TvTitleDetailState(
                    imdbId = cleanImdb,
                    type = detail.type,
                    busy = false,
                    detail = detail,
                    similar = simCached.orEmpty(),
                    similarBusy = needSimilar,
                )
                if (needSimilar) {
                    loadSimilarTitlesForDetail(cleanImdb, detail)
                }
            }.onFailure { err ->
                _titleDetailState.value = TvTitleDetailState(
                    imdbId = cleanImdb.ifEmpty { imdbId },
                    type = normType,
                    busy = false,
                    error = err.message ?: "Could not load title details.",
                )
            }
        }
    }

    private fun loadSimilarTitlesForDetail(cleanImdb: String, detail: CatalogTitleDetail) {
        if (cleanImdb.isEmpty() || tvCatalogBlockedByPrivacy() || _apiUrl.value.isNullOrBlank()) {
            if (TvRecentWatchLogic.normalizeImdbId(_titleDetailState.value.imdbId) == cleanImdb) {
                _titleDetailState.value = _titleDetailState.value.copy(similarBusy = false)
            }
            return
        }
        val normType = if (detail.type.trim().equals("series", ignoreCase = true)) "series" else "movie"
        val cacheKey = "$normType:$cleanImdb"
        similarTitlesJob?.cancel()
        similarTitlesJob = scope.launch {
            try {
                val engine = loopbackApi.getSimilarCatalog(
                    imdbId = cleanImdb,
                    type = normType,
                    limit = 18,
                ).getOrNull()
                val engineItems = engine?.items.orEmpty()
                // Keep a list only after a final engine answer; a provisional list or a fallback
                // built after a relay failure is shown but asked for again on the next open.
                val pin = SimilarTitlesLogic.canPinSimilar(hasImdb = true, engineProvisional = engine?.provisional)
                val ranked = if (engineItems.isNotEmpty()) {
                    engineItems
                } else {
                    val specs = SimilarTitlesLogic.buildQuerySpecs(normType, detail.genres)
                    val candidates = coroutineScope {
                        specs.map { spec ->
                            async {
                                val cachedPage = synchronized(detailCacheLock) { similarBrowseCache[spec] }
                                if (cachedPage != null) {
                                    cachedPage
                                } else {
                                    val items = loopbackApi.browseCatalog(
                                        type = spec.type,
                                        list = spec.list,
                                        genre = spec.genre,
                                    ).getOrNull()?.items.orEmpty()
                                    if (items.isNotEmpty()) {
                                        synchronized(detailCacheLock) { similarBrowseCache[spec] = items }
                                    }
                                    items
                                }
                            }
                        }.flatMap { it.await() }
                    }
                    withContext(Dispatchers.Default) {
                        SimilarTitlesLogic.rankSimilar(
                            targetImdbId = cleanImdb,
                            targetTitle = detail.title,
                            targetType = normType,
                            targetGenres = detail.genres,
                            targetYear = detail.year,
                            candidates = candidates,
                            sessionSeed = sessionShuffleSeed,
                        )
                    }
                }
                if (ranked.isNotEmpty() && pin) {
                    synchronized(detailCacheLock) {
                        similarTitlesCache[cacheKey] = ranked
                    }
                }
                if (TvRecentWatchLogic.normalizeImdbId(_titleDetailState.value.imdbId) == cleanImdb) {
                    _titleDetailState.value = _titleDetailState.value.copy(
                        similar = ranked,
                        similarBusy = false,
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (TvRecentWatchLogic.normalizeImdbId(_titleDetailState.value.imdbId) == cleanImdb) {
                    _titleDetailState.value = _titleDetailState.value.copy(similarBusy = false)
                }
            }
        }
    }

    fun updateSearchQuery(rawQuery: String) {
        _searchQuery.value = rawQuery
        val q = rawQuery.trim()
        searchJob?.cancel()
        if (q.length < 2) {
            catalogSearchRequests.clear()
            _catalogSearch.value = TvCatalogSearchState(query = q)
            _globalSearch.value = GlobalSearch(query = q)
            _searchExternalVideos.value = emptyList()
            _searchExternalCreators.value = emptyList()
            return
        }
        searchJob = scope.launch {
            delay(280L)
            executeUnifiedSearch(q, includeExternal = false)
        }
    }

    fun submitSearch(rawQuery: String = _searchQuery.value) {
        val q = rawQuery.trim()
        _searchQuery.value = q
        searchJob?.cancel()
        if (q.isEmpty()) return
        recordSearchHistory(q)
        searchJob = scope.launch {
            executeUnifiedSearch(q, includeExternal = true)
        }
    }

    fun recordSearchHistory(rawQuery: String) {
        val next = TvSearchHistoryLogic.record(_searchHistory.value, rawQuery)
        if (next != _searchHistory.value) {
            _searchHistory.value = next
            saveSearchHistory(next)
        }
    }

    fun removeSearchHistory(query: String) {
        val next = TvSearchHistoryLogic.remove(_searchHistory.value, query)
        _searchHistory.value = next
        saveSearchHistory(next)
    }

    fun clearSearchHistory() {
        _searchHistory.value = emptyList()
        saveSearchHistory(emptyList())
        _notice.value = "Search history cleared"
    }

    private fun loadSearchHistory(): List<TvSearchHistoryEntry> =
        runCatching {
            if (!searchHistoryFile.isFile) emptyList() else TvSearchHistoryLogic.fromJsonString(searchHistoryFile.readText())
        }.getOrDefault(emptyList())

    private fun saveSearchHistory(items: List<TvSearchHistoryEntry>) {
        val snapshot = items.toList()
        scope.launch(diskIo) {
            runCatching {
                castDir.mkdirs()
                val encoded = TvSearchHistoryLogic.toJsonString(snapshot)
                val tmp = File(castDir, "search-history.json.tmp")
                tmp.writeText(encoded)
                if (!tmp.renameTo(searchHistoryFile)) {
                    searchHistoryFile.writeText(encoded)
                    tmp.delete()
                }
            }
        }
    }

    private suspend fun executeUnifiedSearch(q: String, includeExternal: Boolean) {
        val prevQuery = _catalogSearch.value.query
        if (!includeExternal && !prevQuery.equals(q, ignoreCase = true)) {
            _searchExternalVideos.value = emptyList()
            _searchExternalCreators.value = emptyList()
        }
        val sameQuery = prevQuery.equals(q, ignoreCase = true)
        _catalogSearch.value = _catalogSearch.value.copy(
            query = q,
            busy = true,
            // Another query's titles never stand in for this one's while it searches.
            movies = if (sameQuery) _catalogSearch.value.movies else emptyList(),
            series = if (sameQuery) _catalogSearch.value.series else emptyList(),
            externalBusy = includeExternal,
            error = null,
            catalogError = null,
            note = null,
        )
        _globalSearch.value = GlobalSearch(query = q, busy = true)
        try {
            coroutineScope {
                // Movies and series show as each answers; neither waits for the other past the limit.
                launch {
                    searchCatalogProgressively(catalogSearchRequests, q, catalogSearchLimitMs) { outcome, _ ->
                        val shown = _catalogSearch.value
                        _catalogSearch.value = shown.copy(
                            query = q,
                            busy = outcome.searching,
                            movies = if (outcome.moviesPending) shown.movies else outcome.movies,
                            series = if (outcome.seriesPending) shown.series else outcome.series,
                            homeRelayConfigured = shown.homeRelayConfigured ||
                                _externalConfig.value?.capabilities?.homeRelayConfigured == true,
                            catalogError = outcome.error.takeUnless { outcome.searching },
                            note = outcome.note,
                        )
                    }
                }
                val globalDef = async { runCatching { worker.searchGlobal(q) } }
                val extDef = if (includeExternal) {
                    async { loopbackApi.searchExternalStreams(query = q) }
                } else null
                val extVideosDef = if (includeExternal) {
                    async {
                        loopbackApi.browseDiscover(
                            query = q,
                            sources = listOf("youtube", "rumble", "odysee", "peertube"),
                            limit = 10,
                        )
                    }
                } else null

                val extVideosJob = launch {
                    val extVideosRes = extVideosDef?.await() ?: return@launch
                    val browse = extVideosRes.getOrNull()
                    _searchExternalVideos.value = browse?.items.orEmpty()
                    _searchExternalCreators.value = TvStateLogic.syncCreatorListFollowState(
                        candidates = browse?.creators.orEmpty(),
                        followedCreators = _discoverCreators.value,
                    )
                }
                val globalJob = launch {
                    val globalRes = globalDef.await()
                    globalRes.onSuccess { hits ->
                        _globalSearch.value = GlobalSearch(query = q, rows = hits, busy = false, askedAt = System.currentTimeMillis())
                        showLateSearchHits()
                    }.onFailure { err ->
                        _globalSearch.value = GlobalSearch(query = q, busy = false, error = err.message)
                    }
                }
                val extRes = extDef?.await()
                extVideosJob.join()
                globalJob.join()

                val extCandidates = extRes?.getOrNull()?.candidates.orEmpty().filterNot { it.rejected }

                // The catalog's failure stays in catalogError, shown with the movie and show results; the banner
                // carries the streams search failure only. The catalog half owns `busy` and may still be listening
                // past its limit: the streams results do not wait for it.
                _catalogSearch.value = _catalogSearch.value.copy(
                    query = q,
                    externalCandidates = extCandidates,
                    externalBusy = false,
                    homeRelayConfigured = extRes?.getOrNull()?.homeRelayConfigured
                        ?: (_externalConfig.value?.capabilities?.homeRelayConfigured == true),
                    error = extRes?.exceptionOrNull()?.message,
                )
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            val state = _catalogSearch.value
            _catalogSearch.value = state.copy(
                busy = false,
                externalBusy = false,
                error = e.message,
                catalogError = if (state.movies.isEmpty() && state.series.isEmpty()) e.message else state.catalogError,
            )
            _globalSearch.value = _globalSearch.value.copy(busy = false, error = e.message)
        }
    }

    fun playCatalogOrImdb(
        id: String = "",
        imdbId: String = "",
        type: String = "movie",
        title: String = "",
        year: Int? = null,
        season: Int? = null,
        episode: Int? = null,
        query: String = "",
        preferExternal: Boolean = false,
        explicitStartPositionMs: Long? = null,
    ) {
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = null
        val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
        val standaloneItem = TvVideoQueueItem(
            kind = TvVideoQueueItemKind.External,
            title = title.ifBlank { cleanImdb.ifBlank { id.ifBlank { "Stream" } } },
            subtitle = if (season != null && episode != null) "S%02dE%02d".format(Locale.ROOT, season, episode) else listOfNotNull(year?.toString(), "Movie").joinToString(" · "),
            externalId = TvStateLogic.buildCanonicalExternalId(id = id, imdbId = cleanImdb, season = season, episode = episode),
            imdbId = cleanImdb,
            mediaType = type.trim().lowercase(Locale.ROOT).ifBlank { if (season != null) "series" else "movie" },
            showTitle = title.ifBlank { cleanImdb },
            year = year,
            season = season,
            episode = episode,
            query = query,
            preferExternal = preferExternal,
        )
        _videoQueue.value = TvStateLogic.attachPendingQueueToStandalonePlay(_videoQueue.value, standaloneItem)
        if (_videoQueue.value.hasNext) {
            prewarmNextInVideoQueue()
        }
        playCatalogOrImdbInternal(
            id = id,
            imdbId = cleanImdb,
            type = type,
            title = title,
            year = year,
            season = season,
            episode = episode,
            query = query,
            preferExternal = preferExternal,
            fromQueue = true,
            resumeIfPartial = true,
            explicitStartPositionMs = explicitStartPositionMs,
        )
        if (season != null && episode != null && cleanImdb.isNotEmpty() && !_videoQueue.value.hasNext) {
            ensureSeriesQueueForActivePlayback(
                imdbId = cleanImdb,
                title = title,
                year = year,
                season = season,
                episode = episode,
            )
        }
    }

    private fun playCatalogOrImdbInternal(
        id: String = "",
        imdbId: String = "",
        type: String = "movie",
        title: String = "",
        year: Int? = null,
        season: Int? = null,
        episode: Int? = null,
        query: String = "",
        preferExternal: Boolean = false,
        fromQueue: Boolean = false,
        resumeIfPartial: Boolean = true,
        explicitStartPositionMs: Long? = null,
    ) {
        externalPlayJob?.cancel()
        _externalPlayBusy.value = true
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
                        fromQueue = fromQueue,
                        resumeIfPartial = resumeIfPartial,
                        explicitStartPositionMs = explicitStartPositionMs,
                    )
                }.onFailure { err ->
                    // Finding no stream ends only this quick look: the picker below searches on.
                    _notice.value = err.message?.takeUnless { it.startsWith("No streams found") }
                        ?: "No instant match; checking all sources…"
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
                _externalPlayBusy.value = false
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
        replacePlaybackSessionId: Long? = null,
        replaceQueueItem: TvVideoQueueItem? = null,
    ) {
        val target = TvExternalSourcesTarget(
            id = id.trim(),
            imdbId = imdbId.trim(),
            type = type.trim().lowercase(Locale.ROOT).ifBlank { "movie" },
            title = title.trim(),
            year = year,
            season = season,
            episode = episode,
            query = query.trim(),
            replacePlaybackSessionId = replacePlaybackSessionId,
            replaceQueueItem = replaceQueueItem,
        )
        _externalSearchState.value = TvExternalSearchState(target = target, busy = true)
        _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.SourcesPicker)
        runExternalSourcesSearch(target)
    }

    fun refreshSourcesPicker() {
        val target = _externalSearchState.value.target ?: return
        _externalSearchState.value = _externalSearchState.value.copy(busy = true, stillLooking = false, error = null)
        runExternalSourcesSearch(target)
    }

    fun closeSourcesPicker() {
        externalSourcesJob?.cancel()
        externalSourcesJob = null
        _externalSearchState.value = TvExternalSearchState()
        if (_navState.value.overlay == TvOverlay.SourcesPicker) {
            _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        }
    }

    private fun runExternalSourcesSearch(target: TvExternalSourcesTarget) {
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
            if (_externalSearchState.value.target != target) return@launch
            res.onSuccess { sr ->
                // Private routing keeps the engine from asking relays, so no later answer comes.
                val open = { state: TvExternalSearchState ->
                    !_settings.value.privateRouting && _navState.value.overlay == TvOverlay.SourcesPicker &&
                        state.result?.let { it.peartube.isEmpty && it.candidates.all { c -> c.rejected } } == true
                }
                _externalSearchState.value = _externalSearchState.value.copy(busy = false, result = sr, error = null)
                    .let { it.copy(stillLooking = open(it)) }
                try {
                    // A relay that connects now answers the same lookup, and no update has to tell of it.
                    withTimeoutOrNull(LATE_RELAY_MS) {
                        showLatePickerHits()
                        while (open(_externalSearchState.value)) {
                            delay(1_000)
                            showLatePickerHits()
                        }
                    } ?: withTimeoutOrNull(1_000) { showLatePickerHits() }
                } finally {
                    val state = _externalSearchState.value
                    if (state.target == target) _externalSearchState.value = state.copy(stillLooking = false)
                }
            }.onFailure { err ->
                _externalSearchState.value = _externalSearchState.value.copy(
                    busy = false,
                    error = err.message ?: "Could not search sources.",
                )
            }
        }
    }

    fun playExternalCandidate(candidate: ExternalCandidate, usePickerTarget: Boolean = true) {
        val target = if (usePickerTarget) _externalSearchState.value.target else null
        val siblingCandidates = if (usePickerTarget) {
            _externalSearchState.value.result?.candidates.orEmpty()
        } else {
            _catalogSearch.value.externalCandidates
        }
        externalPlayJob?.cancel()
        _externalPlayBusy.value = true
        _resolvingCandidateId.value = candidate.id
        _externalSearchState.value = _externalSearchState.value.copy(resolvingCandidateId = candidate.id, error = null)
        externalPlayJob = scope.launch {
            try {
                val res = loopbackApi.resolveExternalCandidate(candidate.id)
                res.onSuccess { playResult ->
                    _resolvingCandidateId.value = null
                    _externalSearchState.value = _externalSearchState.value.copy(resolvingCandidateId = null)
                    if (usePickerTarget) closeSourcesPicker()
                    val replacementPlan = TvStateLogic.resolvePickerReplacementPlan(
                        queue = _videoQueue.value,
                        activePlayback = _activePlayback.value,
                        target = target,
                    )
                    if (replacementPlan.staleReplacement) {
                        return@onSuccess
                    }
                    val targetImdb = replacementPlan.canonicalTarget?.imdbId.orEmpty().ifBlank {
                        TvRecentWatchLogic.normalizeImdbId(
                            target?.imdbId?.takeIf { it.isNotBlank() } ?: target?.id.orEmpty(),
                        )
                    }
                    val keepQueue = replacementPlan.preserveQueue
                    val isHudReplacement = target?.replacePlaybackSessionId != null
                    if (!keepQueue && !isHudReplacement) {
                        seriesQueuePopulateJob?.cancel()
                        seriesQueuePopulateJob = null
                        val standalone = TvVideoQueueItem(
                            kind = TvVideoQueueItemKind.External,
                            title = target?.title.orEmpty().ifBlank { candidate.displayTitle },
                            externalId = target?.id.orEmpty(),
                            imdbId = targetImdb,
                            mediaType = target?.type.orEmpty().ifBlank { if (target?.season != null) "series" else "movie" },
                            showTitle = target?.title.orEmpty().ifBlank { candidate.displayTitle },
                            year = target?.year,
                            season = target?.season,
                            episode = target?.episode,
                        )
                        _videoQueue.value = TvStateLogic.attachPendingQueueToStandalonePlay(_videoQueue.value, standalone)
                    }
                    launchExternalPlayResult(
                        result = playResult,
                        fallbackId = target?.id.orEmpty(),
                        fallbackImdbId = targetImdb,
                        fallbackTitle = target?.title.orEmpty().ifBlank { candidate.displayTitle },
                        fallbackYear = target?.year,
                        mediaType = target?.type.orEmpty().ifBlank { if (target?.season != null) "series" else "movie" },
                        season = target?.season,
                        episode = target?.episode,
                        fromQueue = keepQueue || isHudReplacement || _videoQueue.value.isActive,
                        resumeIfPartial = true,
                        extraCandidates = siblingCandidates,
                        triedCandidateIds = setOf(candidate.id),
                        preserveQueue = keepQueue || isHudReplacement,
                        canonicalTarget = if (keepQueue || isHudReplacement) replacementPlan.canonicalTarget else null,
                    )
                }.onFailure { err ->
                    val msg = err.message ?: "Could not resolve release."
                    _resolvingCandidateId.value = null
                    _externalSearchState.value = _externalSearchState.value.copy(resolvingCandidateId = null, error = msg)
                    _notice.value = msg
                }
            } finally {
                if (_resolvingCandidateId.value == candidate.id) {
                    _resolvingCandidateId.value = null
                }
                if (_externalSearchState.value.resolvingCandidateId == candidate.id) {
                    _externalSearchState.value = _externalSearchState.value.copy(resolvingCandidateId = null)
                }
                _externalPlayBusy.value = false
            }
        }
    }

    fun playPickerLibraryEntry(entry: Entry) {
        val target = _externalSearchState.value.target
        closeSourcesPicker()
        val plan = TvStateLogic.resolvePickerReplacementPlan(_videoQueue.value, _activePlayback.value, target)
        if (plan.staleReplacement) return
        val isReplacement = plan.preserveQueue || target?.replacePlaybackSessionId != null
        val enriched = TvStateLogic.enrichP2PEntryWithTarget(
            entry = entry,
            target = target,
            canonicalTarget = if (isReplacement) plan.canonicalTarget else null,
            forceTargetIdentity = isReplacement,
        )
        val titleOverride = target?.title?.takeIf { it.isNotBlank() }
        if (isReplacement) {
            playLibraryEntryInternal(
                entry = enriched,
                titleOverride = titleOverride,
                resumeIfPartial = true,
                preserveQueue = true,
                canonicalTarget = plan.canonicalTarget,
            )
        } else {
            playLibraryEntry(enriched, titleOverride)
        }
    }

    fun playExternalGlobalHit(hit: ExternalGlobalHit) {
        val magnet = hit.magnetUrl.trim()
        if (magnet.isEmpty()) return
        val target = _externalSearchState.value.target
        closeSourcesPicker()
        playGlobalHit(
            GlobalHit(key = hit.id, id = hit.id, title = hit.title, size = hit.size, relays = 1, magnetUrl = magnet),
            sourceTarget = target,
        )
    }

    fun playGlobalHit(hit: GlobalHit, sourceTarget: TvExternalSourcesTarget? = null) {
        val magnet = hit.magnetUrl.trim()
        if (magnet.isEmpty()) return
        scope.launch {
            runCatching { worker.openUri(magnet) }.onSuccess { res ->
                val entry = res.entry
                if (entry != null && isPlayableEntryTarget(entry.key, entry.streamUrl, entry.locked, entry.sourceKind)) {
                    val plan = TvStateLogic.resolvePickerReplacementPlan(
                        queue = _videoQueue.value,
                        activePlayback = _activePlayback.value,
                        target = sourceTarget,
                    )
                    if (plan.staleReplacement) return@onSuccess
                    val isReplacement = plan.preserveQueue || sourceTarget?.replacePlaybackSessionId != null
                    val enriched = TvStateLogic.enrichP2PEntryWithTarget(
                        entry = entry,
                        target = sourceTarget,
                        canonicalTarget = if (isReplacement) plan.canonicalTarget else null,
                        fallbackTitle = hit.title,
                        forceTargetIdentity = isReplacement,
                    )
                    val titleOverride = sourceTarget?.title?.takeIf { it.isNotBlank() } ?: hit.title
                    if (isReplacement) {
                        playLibraryEntryInternal(
                            entry = enriched,
                            titleOverride = titleOverride,
                            resumeIfPartial = true,
                            preserveQueue = true,
                            canonicalTarget = plan.canonicalTarget,
                        )
                    } else {
                        playLibraryEntry(enriched, titleOverride)
                    }
                } else {
                    _notice.value = "Added \"${hit.title}\" to library."
                    refreshCore()
                }
            }.onFailure { err ->
                _notice.value = err.message ?: "Could not open P2P link."
            }
        }
    }

    fun isAnyPlaybackActive(videoClosing: Boolean = false): Boolean =
        musicHandle != 0L || (!videoClosing && _activePlayback.value != null)

    fun syncStreamingFlag() {
        worker.isStreaming = isAnyPlaybackActive()
    }

    fun playLibraryEntry(entry: Entry, titleOverride: String? = null) {
        if (!isPlayableEntryTarget(entry.key, entry.streamUrl, entry.locked, entry.sourceKind)) {
            _notice.value = "Entry has no playable stream URL."
            return
        }
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = null
        val item = TvVideoQueueItem.fromLibraryEntry(entry, titleOverride = titleOverride)
        val pending = _videoQueue.value
        if (pending.currentIndex == -1 && pending.items.isNotEmpty()) {
            _videoQueue.value = TvStateLogic.attachPendingQueueToStandalonePlay(pending, item)
        } else if (entry.isEpisode) {
            val matchedTile = _catalog.value.series.firstOrNull { tile ->
                tile.items.any { it.entry.key == entry.key } ||
                    (!entry.seriesKey.isNullOrBlank() && tile.items.any { it.entry.seriesKey == entry.seriesKey })
            }
            val localItems = matchedTile?.let { TvStateLogic.buildLibrarySeriesQueue(it, startSeason = entry.season) }.orEmpty()
            if (localItems.size > 1) {
                val startIdx = localItems.indexOfFirst { it.entry?.key == entry.key }.coerceAtLeast(0)
                _videoQueue.value = TvStateLogic.startVideoQueue(
                    items = localItems,
                    startIndex = startIdx,
                    shuffle = false,
                    label = matchedTile?.title.orEmpty(),
                )
            } else {
                _videoQueue.value = TvVideoQueueState()
            }
        } else {
            _videoQueue.value = TvVideoQueueState()
        }
        if (_videoQueue.value.hasNext) {
            prewarmNextInVideoQueue()
        }
        playLibraryEntryInternal(entry, titleOverride, resumeIfPartial = true)
    }

    private fun findLocalSeriesTile(imdbId: String, showTitle: String): LibraryTile? {
        val cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        if (cleanImdb.isNotEmpty()) {
            val byImdb = _catalog.value.videos.firstOrNull { tile ->
                !tile.imdb.isNullOrBlank() && TvRecentWatchLogic.normalizeImdbId(tile.imdb) == cleanImdb
            }
            if (byImdb != null) return byImdb
        }
        val cleanTitle = TvRecentWatchLogic.stripEpisodeSuffix(showTitle).trim()
        if (cleanTitle.isEmpty()) return null
        return _catalog.value.videos.firstOrNull { tile ->
            tile.kind == LibraryKind.Series && tile.title.equals(cleanTitle, ignoreCase = true)
        }
    }

    private fun isRealCatalogSeriesFinale(
        queue: TvVideoQueueState,
        imdbId: String,
        season: Int,
        episode: Int,
    ): Boolean {
        if (!queue.isActive || queue.hasNext || queue.items.size <= 2) return false
        if (queue.items.none { it.kind == TvVideoQueueItemKind.External }) return false
        val cur = queue.currentItem ?: return false
        if (cur.season != season || cur.episode != episode) return false
        val cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
        if (cleanImdb.isEmpty()) return true
        val curImdb = TvRecentWatchLogic.normalizeImdbId(cur.imdbId.ifBlank { cur.externalId.ifBlank { cur.entry?.id.orEmpty() } })
        return curImdb == cleanImdb
    }

    private fun seedFallbackNextEpisodeIfNeeded(
        imdbId: String,
        showTitle: String,
        year: Int?,
        season: Int,
        episode: Int,
        currentEntry: Entry? = null,
    ) {
        val curQueue = _videoQueue.value
        if (curQueue.hasNext) return
        if (isRealCatalogSeriesFinale(curQueue, imdbId, season, episode)) return
        val localTile = findLocalSeriesTile(imdbId, showTitle)
        if (localTile != null) {
            val libItems = TvStateLogic.buildLibrarySeriesQueue(localTile, startSeason = season)
            val libIdx = libItems.indexOfFirst { it.season == season && it.episode == episode }
            if (libIdx >= 0 && libIdx + 1 < libItems.size) {
                _videoQueue.value = TvStateLogic.startVideoQueue(
                    items = libItems,
                    startIndex = libIdx,
                    shuffle = false,
                    label = localTile.title.ifBlank { showTitle },
                )
                prewarmNextInVideoQueue()
                return
            }
        }
        val fallbackItems = TvStateLogic.buildFallbackNextEpisodeQueue(
            imdbId = imdbId,
            showTitle = showTitle,
            year = year,
            season = season,
            episode = episode,
            currentEntry = currentEntry,
            localTile = localTile,
        )
        if (fallbackItems.size > 1) {
            _videoQueue.value = TvStateLogic.startVideoQueue(
                items = fallbackItems,
                startIndex = 0,
                shuffle = false,
                label = TvRecentWatchLogic.stripEpisodeSuffix(showTitle).ifBlank { showTitle },
            )
            prewarmNextInVideoQueue()
        }
    }

    fun ensureFallbackNextForEndedPlayback(playback: TvActivePlayback): TvVideoQueueItem? {
        val existing = TvStateLogic.nextItemForAutoAdvance(playback.kind, _videoQueue.value)
        if (existing != null) return existing
        val ext = playback.external
        val imdb = ext?.imdbId?.ifBlank { ext.id } ?: playback.entry?.id.orEmpty()
        val parsedSe = TvStateLogic.parseSeasonEpisodeFromTitle(playback.title)
            ?: playback.entry?.title?.let(TvStateLogic::parseSeasonEpisodeFromTitle)
        val season = ext?.season ?: playback.entry?.season ?: parsedSe?.first
        val episode = ext?.episode ?: playback.entry?.episode ?: parsedSe?.second
        if (season != null && episode != null && isRealCatalogSeriesFinale(_videoQueue.value, imdb, season, episode)) {
            return null
        }
        val localTile = findLocalSeriesTile(imdb, playback.entry?.baseTitle?.ifBlank { playback.title } ?: playback.title)
        val fallbackNext = TvStateLogic.fallbackNextEpisodeItem(playback, localTile = localTile) ?: return null
        val curItem = TvVideoQueueItem.fromActivePlayback(playback) ?: return null
        _videoQueue.value = TvStateLogic.startVideoQueue(
            items = listOf(curItem, fallbackNext),
            startIndex = 0,
            shuffle = false,
            label = fallbackNext.showTitle.ifBlank { playback.title },
        )
        prewarmNextInVideoQueue()
        return _videoQueue.value.nextItem
    }

    private fun ensureSeriesQueueForActivePlayback(
        imdbId: String,
        title: String,
        year: Int?,
        season: Int,
        episode: Int,
    ) {
        val cleanImdb = TvRecentWatchLogic.normalizeImdbId(imdbId)
            .takeIf { it.startsWith("tt", ignoreCase = true) && it.length > 2 }.orEmpty()
        if (cleanImdb.isEmpty() || _apiUrl.value.isNullOrBlank()) return
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = scope.launch {
            loopbackApi.getCatalogTitle(imdbId = cleanImdb, type = "series").onSuccess { detail ->
                if (detail.episodes.isEmpty()) return@onSuccess
                val localTile = findLocalSeriesTile(cleanImdb, detail.title.ifBlank { title })
                val fullQueue = TvStateLogic.buildCatalogSeriesQueue(
                    imdbId = cleanImdb,
                    showTitle = detail.title.ifBlank { title },
                    year = detail.year ?: year,
                    episodes = detail.episodes,
                    localTile = localTile,
                    startSeason = season,
                )
                if (fullQueue.size <= 1) return@onSuccess
                val startIdx = fullQueue.indexOfFirst {
                    it.season == season && it.episode == episode
                }
                if (startIdx < 0) return@onSuccess
                // Wait while external playback is still resolving its stream URL (up to 30s).
                var attempts = 0
                while (!TvStateLogic.isActivePlaybackSameEpisode(_activePlayback.value, cleanImdb, season, episode) &&
                    _externalPlayBusy.value && attempts < 150
                ) {
                    delay(200)
                    attempts++
                }
                if (!TvStateLogic.isActivePlaybackSameEpisode(_activePlayback.value, cleanImdb, season, episode)) {
                    return@onSuccess
                }
                val curQueue = _videoQueue.value
                val canUpgrade = TvStateLogic.canUpgradeQueueWithCatalogSeries(
                    curQueue = curQueue,
                    imdbId = cleanImdb,
                    fullQueueSize = fullQueue.size,
                )
                if (canUpgrade) {
                    _videoQueue.value = TvStateLogic.startVideoQueue(
                        items = fullQueue,
                        startIndex = startIdx,
                        shuffle = false,
                        label = detail.title.ifBlank { title },
                    )
                    prewarmNextInVideoQueue()
                }
            }
        }
    }

    private fun clearActivePlaybackSegments() {
        segmentsController.clear()
    }

    private fun loadSegmentsForActivePlayback(playback: TvActivePlayback?) {
        segmentsController.loadForPlayback(
            scope = scope,
            playback = playback,
            currentActiveSessionId = { _activePlayback.value?.sessionId },
            fetcher = { spec ->
                loopbackApi.fetchSegments(
                    imdbId = spec.imdbId,
                    season = spec.season,
                    episode = spec.episode,
                    isMovie = spec.isMovie,
                )
            },
        )
    }

    private fun playLibraryEntryInternal(
        entry: Entry,
        titleOverride: String? = null,
        resumeIfPartial: Boolean = true,
        preserveQueue: Boolean = false,
        canonicalTarget: TvCanonicalMediaIdentity? = null,
    ) {
        if (!isPlayableEntryTarget(entry.key, entry.streamUrl, entry.locked, entry.sourceKind)) {
            _notice.value = "Entry has no playable stream URL."
            return
        }
        cancelPlaybackRecovery()
        localRetryAttempt = 0
        stopMusic()
        val resumeMs = if (resumeIfPartial) {
            _watchHistory.value[entry.key]?.takeIf { it.partial }?.positionMs
                ?: TvRecentWatchLogic.resumePositionMs(
                    items = _recentlyWatched.value,
                    id = "lib:${entry.key}",
                    entryKey = entry.key,
                )
        } else {
            0L
        }
        _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        val displayTitle = titleOverride?.takeIf { it.isNotBlank() } ?: entry.title
        recordRecentWatch(
            TvRecentWatchItem(
                id = "lib:${entry.key}",
                kind = "library",
                title = displayTitle,
                subtitle = entry.episodeLabel.ifBlank { entry.year.orEmpty() },
                imdbId = com.peartube.app.extractImdbId(entry.id).orEmpty(),
                mediaType = if (entry.isEpisode) "series" else "movie",
                entryKey = entry.key,
                year = entry.year?.toIntOrNull(),
                season = entry.season,
                episode = entry.episode,
                positionMs = resumeMs,
                durationMs = _watchHistory.value[entry.key]?.durationMs ?: 0L,
                watchedAtMs = System.currentTimeMillis(),
            ),
        )
        val localPlayback = TvActivePlayback(
            kind = TvPlaybackKind.Local,
            title = displayTitle,
            streamUrl = entry.streamUrl,
            mode = if (_settings.value.privateRouting) "private-p2p" else "p2p",
            startPositionMs = resumeMs,
            entry = entry,
            external = null,
            canonicalTarget = canonicalTarget,
        )
        _activePlayback.value = localPlayback
        loadSegmentsForActivePlayback(localPlayback)
        syncStreamingFlag()
        if (preserveQueue) return
        val parsedSe = if (entry.season != null && entry.episode != null) {
            entry.season to entry.episode
        } else {
            TvStateLogic.parseSeasonEpisodeFromTitle(entry.title)
                ?: TvStateLogic.parseSeasonEpisodeFromTitle(displayTitle)
        }
        if (parsedSe != null) {
            val (s, e) = parsedSe
            val imdb = com.peartube.app.extractImdbId(entry.id).orEmpty()
            val baseShowTitle = entry.baseTitle.ifBlank { TvRecentWatchLogic.stripEpisodeSuffix(displayTitle) }
            val showYear = entry.year?.take(4)?.toIntOrNull()
            seedFallbackNextEpisodeIfNeeded(
                imdbId = imdb,
                showTitle = baseShowTitle,
                year = showYear,
                season = s,
                episode = e,
                currentEntry = entry,
            )
            if (imdb.isNotBlank() && seriesQueuePopulateJob?.isActive != true &&
                (_videoQueue.value.items.size <= 2 || !_videoQueue.value.hasNext)
            ) {
                ensureSeriesQueueForActivePlayback(
                    imdbId = imdb,
                    title = baseShowTitle,
                    year = showYear,
                    season = s,
                    episode = e,
                )
            }
        }
    }

    // --- Unified Video Playback Queue (Sequential, Shuffle & Manual Up Next) ---

    fun startVideoQueue(
        items: List<TvVideoQueueItem>,
        startIndex: Int = 0,
        shuffle: Boolean = false,
        label: String = "",
    ) {
        if (items.isEmpty()) {
            _notice.value = "No playable videos in queue."
            return
        }
        val nextQueue = TvStateLogic.startVideoQueue(
            items = items,
            startIndex = startIndex,
            shuffle = shuffle,
            label = label,
        )
        _videoQueue.value = nextQueue
        val current = nextQueue.currentItem ?: return
        playQueueItem(current, resumeIfPartial = !shuffle)
        prewarmNextInVideoQueue()
    }

    fun startLibrarySeriesQueue(
        tile: LibraryTile,
        startEntry: Entry? = null,
        shuffle: Boolean = false,
    ) {
        val items = TvStateLogic.buildLibrarySeriesQueue(tile, startSeason = startEntry?.season)
        if (items.isEmpty()) {
            _notice.value = "No playable episodes yet."
            return
        }
        val startIdx = if (!shuffle && startEntry != null) {
            items.indexOfFirst { it.entry?.key == startEntry.key }.coerceAtLeast(0)
        } else {
            0
        }
        startVideoQueue(
            items = items,
            startIndex = startIdx,
            shuffle = shuffle,
            label = tile.title,
        )
        if (!shuffle) {
            val activeEp = items.getOrNull(startIdx)
            val imdb = tile.imdb?.takeIf { it.isNotBlank() }
                ?: activeEp?.entry?.id?.let { com.peartube.app.extractImdbId(it) }.orEmpty()
            val s = activeEp?.season
            val e = activeEp?.episode
            if (imdb.isNotBlank() && s != null && e != null) {
                ensureSeriesQueueForActivePlayback(
                    imdbId = imdb,
                    title = tile.title,
                    year = tile.year?.take(4)?.toIntOrNull(),
                    season = s,
                    episode = e,
                )
            }
        }
    }

    fun startCatalogSeriesQueue(
        imdbId: String,
        showTitle: String,
        year: Int? = null,
        episodes: List<CatalogEpisode>,
        startEpisode: CatalogEpisode? = null,
        shuffle: Boolean = false,
        localTile: LibraryTile? = null,
    ) {
        val items = TvStateLogic.buildCatalogSeriesQueue(
            imdbId = imdbId,
            showTitle = showTitle,
            year = year,
            episodes = episodes,
            localTile = localTile,
            startSeason = startEpisode?.season,
        )
        if (items.isEmpty()) {
            val fallbackLocal = localTile?.let { TvStateLogic.buildLibrarySeriesQueue(it) }.orEmpty()
            if (fallbackLocal.isNotEmpty()) {
                startVideoQueue(items = fallbackLocal, startIndex = 0, shuffle = shuffle, label = showTitle)
                return
            }
            playCatalogOrImdb(
                id = TvStateLogic.buildCanonicalExternalId("", imdbId, 1, 1),
                imdbId = imdbId,
                type = "series",
                title = showTitle,
                year = year,
                season = 1,
                episode = 1,
            )
            return
        }
        val startIdx = if (!shuffle && startEpisode != null) {
            items.indexOfFirst { it.season == startEpisode.season && it.episode == startEpisode.episode }.coerceAtLeast(0)
        } else {
            0
        }
        startVideoQueue(
            items = items,
            startIndex = startIdx,
            shuffle = shuffle,
            label = showTitle,
        )
    }

    fun enqueueVideo(item: TvVideoQueueItem, playNext: Boolean = false) {
        val prevNextKey = TvStateLogic.itemToPrewarm(_videoQueue.value)?.prewarmDedupeKey
        val updated = TvStateLogic.enqueueVideo(
            state = _videoQueue.value,
            item = item,
            activePlayback = _activePlayback.value,
            playNext = playNext,
        )
        _videoQueue.value = updated
        val nextKey = TvStateLogic.itemToPrewarm(updated)?.prewarmDedupeKey
        if (nextKey != null && nextKey != prevNextKey) {
            prewarmNextInVideoQueue()
        }
        val prefix = if (playNext) "Playing next" else "Queued"
        val countNote = if (!updated.isActive) " (${updated.items.size} in Up Next)" else ""
        _notice.value = "$prefix: ${item.title}$countNote"
    }

    fun playNextInVideoQueue() {
        val cur = _videoQueue.value
        val next = TvStateLogic.advanceVideoQueue(cur)
        if (next == cur) return
        _videoQueue.value = next
        val item = next.currentItem ?: return
        playQueueItem(item, resumeIfPartial = false)
        prewarmNextInVideoQueue()
    }

    fun jumpVideoQueue(index: Int) {
        val cur = _videoQueue.value
        val next = TvStateLogic.jumpVideoQueue(cur, index)
        if (index !in next.items.indices) return
        _videoQueue.value = next
        val item = next.currentItem ?: return
        playQueueItem(item, resumeIfPartial = false)
        prewarmNextInVideoQueue()
    }

    fun removeVideoQueueItem(index: Int) {
        val prevNextKey = TvStateLogic.itemToPrewarm(_videoQueue.value)?.prewarmDedupeKey
        val next = TvStateLogic.removeVideoQueueItem(_videoQueue.value, index)
        _videoQueue.value = next
        val nextKey = TvStateLogic.itemToPrewarm(next)?.prewarmDedupeKey
        if (nextKey != null && nextKey != prevNextKey) {
            prewarmNextInVideoQueue()
        }
    }

    fun shuffleUpcomingVideoQueue() {
        val cur = _videoQueue.value
        val next = TvStateLogic.shuffleUpcomingVideoQueue(cur)
        if (next == cur) return
        _videoQueue.value = next
        prewarmNextInVideoQueue()
        _notice.value = "Shuffled upcoming queue"
    }

    fun clearUpcomingVideoQueue() {
        prewarmJob?.cancel()
        prewarmJob = null
        lastPrewarmedKey = null
        _videoQueue.value = TvStateLogic.clearUpcomingVideoQueue(_videoQueue.value)
        _notice.value = "Cleared upcoming queue"
    }

    fun prewarmNextInVideoQueue() {
        val target = TvStateLogic.itemToPrewarm(_videoQueue.value) ?: return
        val dedupeKey = target.prewarmDedupeKey
        if (dedupeKey.isNotBlank() && dedupeKey == lastPrewarmedKey && prewarmJob?.isActive == true) {
            return
        }
        prewarmJob?.cancel()
        lastPrewarmedKey = dedupeKey
        prewarmJob = scope.launch {
            when (target.kind) {
                TvVideoQueueItemKind.Local -> {
                    val key = target.entry?.key?.takeIf { it.isNotBlank() } ?: return@launch
                    runCatching { worker.warm(key) }
                }
                TvVideoQueueItemKind.External -> {
                    if (_apiUrl.value.isNullOrBlank()) return@launch
                    runCatching {
                        loopbackApi.prewarmExternalTitle(
                            id = target.externalId,
                            imdbId = target.imdbId,
                            type = target.mediaType,
                            title = target.showTitle.ifBlank { target.title },
                            year = target.year,
                            season = target.season,
                            episode = target.episode,
                            query = target.query,
                            preferExternal = target.preferExternal,
                        )
                    }
                }
                TvVideoQueueItemKind.DiscoverVideo -> Unit
            }
        }
    }

    private fun playQueueItem(item: TvVideoQueueItem, resumeIfPartial: Boolean) {
        when (item.kind) {
            TvVideoQueueItemKind.Local -> {
                val entry = item.entry
                if (entry != null && isPlayableEntryTarget(entry.key, entry.streamUrl, entry.locked, entry.sourceKind)) {
                    playLibraryEntryInternal(entry, item.title, resumeIfPartial = resumeIfPartial)
                } else {
                    _notice.value = "Queued item has no playable stream URL."
                }
            }
            TvVideoQueueItemKind.External -> {
                playCatalogOrImdbInternal(
                    id = item.externalId,
                    imdbId = item.imdbId,
                    type = item.mediaType,
                    title = item.showTitle.ifBlank { item.title },
                    year = item.year,
                    season = item.season,
                    episode = item.episode,
                    query = item.query,
                    preferExternal = item.preferExternal,
                    fromQueue = true,
                    resumeIfPartial = resumeIfPartial,
                )
            }
            TvVideoQueueItemKind.DiscoverVideo -> {
                val cleanUrl = item.discoverUrl.trim()
                if (cleanUrl.isEmpty()) {
                    _notice.value = "Queued video has no playable URL."
                    return
                }
                externalPlayJob?.cancel()
                _externalPlayBusy.value = true
                externalPlayJob = scope.launch {
                    try {
                        loopbackApi.discoverWatch(
                            url = cleanUrl,
                            source = item.discoverSource,
                        ).onSuccess { parsed ->
                            val synced = TvStateLogic.syncWatchFollowState(parsed, _discoverCreators.value) ?: parsed
                            _externalVideoWatch.value = synced
                            _externalVideoQuality.value = synced.selectedQuality.ifBlank {
                                synced.qualities.firstOrNull()?.id
                            }
                            playExternalVideoStream(
                                watch = synced,
                                startMs = 0L,
                                resumeIfPartial = resumeIfPartial,
                                fromQueue = true,
                            )
                        }.onFailure { err ->
                            _notice.value = err.message ?: "Could not load next video."
                        }
                    } finally {
                        _externalPlayBusy.value = false
                    }
                }
            }
        }
    }

    /** [fromLan]: a phone that is not paired sent it, so nothing of this TV's own library may fill in its details. */
    fun launchCastPlayback(cmd: TvCommand, fromLan: Boolean = false) {
        val url = cmd.streamUrl ?: cmd.httpStreamUrl
        if (url.isNullOrBlank()) {
            _errorBanner.value = "Cast load arrived without a playable stream URL"
            return
        }
        val matchedEntry = if (fromLan) null else _entries.value.firstOrNull {
            (cmd.entryKey.isNotBlank() && it.key == cmd.entryKey) ||
                (cmd.entryId.isNotBlank() && it.id == cmd.entryId)
        }
        if (TvMusicCastLogic.isMusicCast(cmd, matchedEntry)) {
            openCastMusic(cmd, url, matchedEntry)
            return
        }
        stopMusic()
        _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        _activePlayback.value = TvActivePlayback(
            kind = TvPlaybackKind.Cast,
            title = cmd.title,
            streamUrl = url,
            mode = cmd.mode ?: "http",
            startPositionMs = cmd.startPositionMs.coerceAtLeast(0L),
            entry = null,
            external = null,
            castCommandSeq = cmd.seq,
            castSource = cmd.castSource,
        )
        clearActivePlaybackSegments()
        syncStreamingFlag()
    }

    /**
     * The music player takes the cast load that [playback] plays, before the video player closes, so the receiver
     * keeps reading for it while the audio-only cast moves to the music player.
     */
    fun handCastToMusic(playback: TvActivePlayback) {
        playback.castCommandSeq?.let { castLoads.music(it) }
    }

    /** The cast that [playback] plays reached its end; the video player closes next, and the load stays ended. */
    fun finishCast(playback: TvActivePlayback) {
        playback.castCommandSeq?.let(castLoads::finish)
    }

    fun promoteActiveCastToMusic(
        playback: TvActivePlayback,
        positionMs: Long,
        durationMs: Long?,
    ) {
        // The music player took the load before the video player let it go (handCastToMusic).
        val syntheticCmd = TvCommand(
            seq = playback.castCommandSeq ?: 0L,
            action = "load",
            title = playback.title,
            mode = playback.mode,
            streamUrl = playback.streamUrl,
            startPositionMs = positionMs.coerceAtLeast(0L),
            entryKey = playback.entry?.key.orEmpty(),
            entryId = playback.entry?.id.orEmpty(),
            mediaKind = "music",
            castSource = playback.castSource,
        )
        openCastMusic(
            cmd = syntheticCmd,
            url = playback.streamUrl,
            matchedEntry = playback.entry,
            initialDurationMs = durationMs ?: 0L,
        )
    }

    fun cancelPlaybackRecovery() {
        playbackRecoveryJob?.cancel()
        playbackRecoveryJob = null
        _playbackRecovery.value = TvPlaybackRecoveryState()
    }

    fun clearActivePlayback() {
        cancelPlaybackRecovery()
        clearActivePlaybackSegments()
        seriesQueuePopulateJob?.cancel()
        seriesQueuePopulateJob = null
        localRetryAttempt = 0
        _activePlayback.value = null
        playbackPauseState.clearAll()
        if (_videoQueue.value.isActive) {
            prewarmJob?.cancel()
            prewarmJob = null
            lastPrewarmedKey = null
            _videoQueue.value = TvVideoQueueState()
        }
        syncStreamingFlag()
    }

    fun openSourcesForActivePlayback(playback: TvActivePlayback) {
        val ext = playback.external ?: return
        if (!ext.hasSearchTarget) return
        val baseTitle = ext.title.replace(Regex("\\s+S\\d{2}E\\d{2}$", RegexOption.IGNORE_CASE), "").trim()
        val cleanImdb = ext.imdbId.ifBlank {
            ext.id.removePrefix("imdb:").substringBefore(':').takeIf { it.startsWith("tt", ignoreCase = true) }.orEmpty()
        }
        cancelPlaybackRecovery()
        openSourcesPicker(
            id = ext.id,
            imdbId = cleanImdb,
            type = ext.mediaType.ifBlank { if (ext.season != null) "series" else "movie" },
            title = baseTitle.ifBlank { ext.title },
            year = ext.year,
            season = ext.season,
            episode = ext.episode,
            replacePlaybackSessionId = playback.sessionId,
            replaceQueueItem = _videoQueue.value.currentItem,
        )
    }

    fun recoverFromPlaybackError(
        playback: TvActivePlayback,
        errorText: String,
        resumePositionMs: Long,
        manualRetry: Boolean = false,
    ) {
        if (playback.kind == TvPlaybackKind.Cast) return
        val sessionId = playback.sessionId
        if (_activePlayback.value?.sessionId != sessionId) return
        if (_playbackRecovery.value.active && !manualRetry) return
        playbackRecoveryJob?.cancel()

        val initialExt = playback.external
        val isExternal = playback.kind == TvPlaybackKind.External && initialExt != null && initialExt.discoverUrl.isBlank()
        var currentExt = if (manualRetry && initialExt != null) {
            initialExt.copy(retryAttempt = 0, fallbackAttempt = 0)
        } else {
            initialExt
        }
        if (manualRetry) {
            localRetryAttempt = 0
            if (currentExt != null) {
                _activePlayback.value = _activePlayback.value?.takeIf { it.sessionId == sessionId }?.copy(external = currentExt)
            }
        }

        val effectiveError = if (manualRetry) "Manual connection retry" else errorText
        val isBufferingStall = !manualRetry && classifyPlaybackError(effectiveError) == PlaybackFailureKind.BufferingStall
        val isBadRequest = !manualRetry && isUpstreamBadRequestFailure(effectiveError)
        playbackRecoveryJob = scope.launch {
            try {
                var exhausted = false
                while (!exhausted) {
                    if (_activePlayback.value?.sessionId != sessionId) return@launch
                    val ext = currentExt
                    val action = nextStreamRecoveryAction(
                        error = effectiveError,
                        isExternal = isExternal && ext != null,
                        retryAttempt = if (ext != null) ext.retryAttempt else localRetryAttempt,
                        fallbackAttempt = ext?.fallbackAttempt ?: 0,
                        fallbackCandidates = ext?.fallbackCandidates.orEmpty(),
                        triedCandidateIds = ext?.triedCandidateIds.orEmpty(),
                        searchedForFallbacks = ext?.searchedForFallbacks ?: true,
                        hasSearchTarget = ext?.hasSearchTarget ?: false,
                        maxFallbackStreams = TV_MAX_STREAM_FALLBACK_CANDIDATES,
                        stalledProvider = if (isBufferingStall) ext?.provider.orEmpty() else "",
                        stalledSizeBytes = if (isBufferingStall) ext?.currentSizeBytes ?: 0L else 0L,
                    )
                    when (action) {
                        is StreamRecoveryAction.RetryCurrent -> {
                            _playbackRecovery.value = TvPlaybackRecoveryState(
                                active = true,
                                statusText = if (isBadRequest) {
                                    "Refreshing stream link after HTTP 400…"
                                } else {
                                    "Reconnecting stream (${action.attempt}/${action.maxAttempts})…"
                                },
                            )
                            if (!manualRetry && action.delayMs > 0L) {
                                delay(action.delayMs)
                            }
                            if (_activePlayback.value?.sessionId != sessionId) return@launch
                            var nextUrl = playback.streamUrl
                            var refreshedUrl = ""
                            var refreshedToken = ""
                            var refreshSucceeded = false
                            if (ext != null && ext.token.isNotBlank()) {
                                val refreshed = loopbackApi.refreshExternalStream(ext.token).getOrNull()
                                refreshedUrl = refreshed?.playbackUrl.orEmpty()
                                refreshedToken = refreshed?.token.orEmpty()
                                refreshSucceeded = refreshed?.refreshed == true
                                if (refreshedUrl.isNotBlank()) {
                                    nextUrl = refreshedUrl
                                }
                            }
                            if (_activePlayback.value?.sessionId != sessionId) return@launch
                            val updatedExt = ext?.let { current ->
                                current.copy(
                                    token = refreshedToken.ifBlank { current.token },
                                    retryAttempt = action.attempt,
                                )
                            }
                            if (ext == null) localRetryAttempt = action.attempt
                            if (
                                isBadRequest && isExternal &&
                                !shouldRetryRefreshedStreamUrl(playback.streamUrl, refreshedUrl, refreshSucceeded)
                            ) {
                                // Refreshing produced neither a new link nor an upstream refresh: never loop on the same rejected URL.
                                currentExt = updatedExt
                                if (updatedExt != null) {
                                    _activePlayback.value = _activePlayback.value?.takeIf { it.sessionId == sessionId }?.copy(external = updatedExt)
                                }
                                continue
                            }
                            _playbackRecovery.value = TvPlaybackRecoveryState()
                            val retriedPlayback = playback.copy(
                                streamUrl = nextUrl,
                                startPositionMs = resumePositionMs.coerceAtLeast(0L),
                                entry = playback.entry?.copy(streamUrl = nextUrl),
                                external = updatedExt,
                                sessionId = TvStateLogic.nextPlaybackSessionId(),
                            )
                            _activePlayback.value = retriedPlayback
                            loadSegmentsForActivePlayback(retriedPlayback)
                            syncStreamingFlag()
                            return@launch
                        }

                        is StreamRecoveryAction.FetchMoreCandidates -> {
                            if (ext == null) {
                                exhausted = true
                                continue
                            }
                            _playbackRecovery.value = TvPlaybackRecoveryState(
                                active = true,
                                statusText = "Finding alternate sources…",
                            )
                            val baseTitle = ext.title.replace(Regex("\\s+S\\d{2}E\\d{2}$", RegexOption.IGNORE_CASE), "").trim()
                            val cleanImdb = ext.imdbId.ifBlank {
                                ext.id.removePrefix("imdb:").substringBefore(':').takeIf { it.startsWith("tt", ignoreCase = true) }.orEmpty()
                            }
                            val searchRes = loopbackApi.searchExternalStreams(
                                id = ext.id,
                                imdbId = cleanImdb,
                                type = ext.mediaType.ifBlank { if (ext.season != null) "series" else "movie" },
                                title = baseTitle.ifBlank { ext.title },
                                year = ext.year,
                                season = ext.season,
                                episode = ext.episode,
                            )
                            if (_activePlayback.value?.sessionId != sessionId) return@launch
                            val fetched = searchRes.getOrNull()?.candidates.orEmpty()
                                .filterNot { it.rejected || it.id.isBlank() }
                            val updated = ext.copy(
                                fallbackCandidates = (ext.fallbackCandidates + fetched).distinctBy { it.id },
                                searchedForFallbacks = true,
                            )
                            currentExt = updated
                            _activePlayback.value = _activePlayback.value?.takeIf { it.sessionId == sessionId }?.copy(external = updated)
                        }

                        is StreamRecoveryAction.FallbackCandidate -> {
                            if (ext == null) {
                                exhausted = true
                                continue
                            }
                            val nextCand = action.candidate
                            _playbackRecovery.value = TvPlaybackRecoveryState(
                                active = true,
                                statusText = when {
                                    isBufferingStall -> "Stream buffering — switching to a faster source (${action.fallbackIndex}/${action.maxFallbacks})…"
                                    isBadRequest -> "Stream rejected (HTTP 400) — switching to another source (${action.fallbackIndex}/${action.maxFallbacks})…"
                                    else -> "Switching to another source (${action.fallbackIndex}/${action.maxFallbacks})…"
                                },
                            )
                            val updatedTried = ext.triedCandidateIds + nextCand.id
                            val remaining = ext.fallbackCandidates.filterNot { it.id == nextCand.id }
                            val resolved = loopbackApi.resolveExternalCandidate(
                                candidateId = nextCand.id,
                                avoidProvider = if (isBufferingStall) ext.provider else "",
                            )
                            if (_activePlayback.value?.sessionId != sessionId) return@launch
                            val playResult = resolved.getOrNull()
                            if (playResult != null && (playResult.isPearTube || playResult.playbackUrl.isNotBlank())) {
                                _playbackRecovery.value = TvPlaybackRecoveryState()
                                val providerLabel = DebridProviderType.labelFor(
                                    playResult.provider.ifBlank { nextCand.indexers.firstOrNull().orEmpty().ifBlank { "external" } },
                                )
                                _notice.value = when {
                                    isBufferingStall -> "Switched to faster stream ($providerLabel)."
                                    isBadRequest -> "Stream rejected (HTTP 400); switched to alternate stream ($providerLabel)."
                                    else -> "Switched to alternate stream ($providerLabel)."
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
                                    fromQueue = _videoQueue.value.isActive,
                                    resumeIfPartial = false,
                                    explicitStartPositionMs = resumePositionMs.coerceAtLeast(0L),
                                    extraCandidates = remaining,
                                    triedCandidateIds = updatedTried,
                                    fallbackAttempt = action.fallbackIndex,
                                    searchedForFallbacks = ext.searchedForFallbacks,
                                    isRecovery = true,
                                    preserveQueue = _videoQueue.value.isActive,
                                    canonicalTarget = playback.canonicalTarget,
                                )
                                return@launch
                            }
                            val afterMiss = ext.copy(
                                fallbackCandidates = remaining,
                                triedCandidateIds = updatedTried,
                                fallbackAttempt = action.fallbackIndex,
                            )
                            currentExt = afterMiss
                            _activePlayback.value = _activePlayback.value?.takeIf { it.sessionId == sessionId }?.copy(external = afterMiss)
                        }

                        is StreamRecoveryAction.Exhausted -> {
                            exhausted = true
                        }
                    }
                }
                if (_activePlayback.value?.sessionId == sessionId) {
                    val exhaustedMessage = streamRecoveryExhaustedMessage(
                        error = effectiveError,
                        isExternal = isExternal,
                        fallbackAttempt = currentExt?.fallbackAttempt ?: 0,
                        isBufferingStall = isBufferingStall,
                    )
                    _playbackRecovery.value = TvPlaybackRecoveryState(
                        active = false,
                        statusText = "",
                        exhausted = true,
                        exhaustedMessage = exhaustedMessage,
                    )
                    _notice.value = exhaustedMessage
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                if (_activePlayback.value?.sessionId == sessionId) {
                    val exhaustedMessage = streamRecoveryExhaustedMessage(
                        error = effectiveError,
                        isExternal = isExternal,
                        fallbackAttempt = currentExt?.fallbackAttempt ?: 0,
                        isBufferingStall = isBufferingStall,
                    )
                    _playbackRecovery.value = TvPlaybackRecoveryState(
                        active = false,
                        statusText = "",
                        exhausted = true,
                        exhaustedMessage = exhaustedMessage,
                    )
                    _notice.value = exhaustedMessage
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
        fromQueue: Boolean = false,
        resumeIfPartial: Boolean = true,
        explicitStartPositionMs: Long? = null,
        extraCandidates: List<ExternalCandidate> = emptyList(),
        triedCandidateIds: Set<String> = emptySet(),
        fallbackAttempt: Int = 0,
        searchedForFallbacks: Boolean = false,
        isRecovery: Boolean = false,
        preserveQueue: Boolean = false,
        canonicalTarget: TvCanonicalMediaIdentity? = null,
    ) {
        if (!isRecovery) {
            cancelPlaybackRecovery()
            localRetryAttempt = 0
        }
        if (result.isPearTube) {
            val ptEntry = result.entry
            if (ptEntry != null && isPlayableEntryTarget(ptEntry.key, ptEntry.streamUrl, ptEntry.locked, ptEntry.sourceKind)) {
                val enrichedEntry = TvStateLogic.enrichP2PEntryWithTarget(
                    entry = ptEntry,
                    canonicalTarget = canonicalTarget,
                    fallbackId = fallbackId,
                    fallbackImdbId = canonicalTarget?.imdbId?.takeIf { it.isNotBlank() } ?: fallbackImdbId,
                    fallbackTitle = canonicalTarget?.title?.takeIf { it.isNotBlank() } ?: fallbackTitle,
                    season = canonicalTarget?.season ?: season,
                    episode = canonicalTarget?.episode ?: episode,
                    filename = result.filename,
                    forceTargetIdentity = preserveQueue,
                )
                if (fromQueue || preserveQueue) {
                    playLibraryEntryInternal(
                        entry = enrichedEntry,
                        titleOverride = fallbackTitle,
                        resumeIfPartial = resumeIfPartial,
                        preserveQueue = preserveQueue,
                        canonicalTarget = canonicalTarget,
                    )
                } else {
                    playLibraryEntry(enrichedEntry, fallbackTitle)
                }
                return
            }
        }
        val streamUrl = result.playbackUrl
        if (streamUrl.isEmpty()) {
            _notice.value = "Resolved release did not include a playable stream URL."
            return
        }
        stopMusic()
        val (effSeason, effEpisode, resolvedMediaType) = TvStateLogic.resolveEffectiveMediaCoordinates(
            canonicalTarget = canonicalTarget,
            fallbackSeason = season,
            fallbackEpisode = episode,
            fallbackMediaType = mediaType,
            parseTitles = listOf(
                fallbackTitle,
                result.filename,
                result.candidate?.displayTitle.orEmpty(),
            ),
        )
        val canonicalId = TvStateLogic.buildCanonicalExternalId(
            id = if (canonicalTarget?.isMovie == true) "" else fallbackId,
            imdbId = canonicalTarget?.imdbId?.takeIf { it.isNotBlank() } ?: fallbackImdbId,
            season = effSeason,
            episode = effEpisode,
        )
        val cleanTitle = buildString {
            val base = fallbackTitle.trim().ifBlank { result.candidate?.displayTitle.orEmpty() }
                .ifBlank { result.filename }.ifBlank { "Stream" }
            append(base)
            if (effSeason != null && effEpisode != null) {
                val tag = "S%02dE%02d".format(Locale.ROOT, effSeason, effEpisode)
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
        val synthEntry = Entry(
            key = "ext-stream:$tokenKey",
            id = canonicalId.ifBlank { "ext:$tokenKey" },
            title = cleanTitle,
            size = result.sizeBytes,
            sha256 = "",
            local = false,
            streamUrl = streamUrl,
            source = result.provider.ifBlank { "external" },
            sourceKind = "external",
            season = effSeason,
            episode = effEpisode,
            baseTitle = TvRecentWatchLogic.stripEpisodeSuffix(fallbackTitle.trim().ifBlank { cleanTitle }).ifBlank { cleanTitle },
            year = fallbackYear?.toString(),
        )
        val extImdb = canonicalTarget?.imdbId?.takeIf { it.isNotBlank() }
            ?: fallbackImdbId.trim().ifBlank {
                canonicalId.removePrefix("imdb:").substringBefore(':').takeIf { it.startsWith("tt", ignoreCase = true) }.orEmpty()
            }
        val session = ActiveExternalPlayback(
            token = effectiveToken,
            id = canonicalId,
            title = cleanTitle,
            year = fallbackYear,
            provider = result.provider,
            canSaveToPearTube = (result.canSaveToPearTube || result.canSave) && effectiveToken.isNotBlank(),
            homeRelayConfigured = result.homeRelayConfigured,
            imdbId = extImdb,
            mediaType = resolvedMediaType,
            season = effSeason,
            episode = effEpisode,
            currentCandidateId = currentCandId,
            currentSizeBytes = result.sizeBytes.takeIf { it > 0L } ?: result.candidate?.sizeBytes ?: 0L,
            fallbackCandidates = fallbackPool,
            triedCandidateIds = allTried,
            searchedForFallbacks = searchedForFallbacks,
            retryAttempt = 0,
            fallbackAttempt = fallbackAttempt,
        )
        _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        val recentId = if (extImdb.isNotEmpty()) "cat:$extImdb" else "ext:${session.id.ifBlank { cleanTitle }}"
        val resolvedStartMs = when {
            explicitStartPositionMs != null -> explicitStartPositionMs.coerceAtLeast(0L)
            resumeIfPartial -> TvRecentWatchLogic.resumePositionMs(
                items = _recentlyWatched.value,
                id = recentId,
                imdbId = extImdb,
                season = effSeason,
                episode = effEpisode,
            )
            else -> 0L
        }
        if (!isRecovery) {
            recordRecentWatch(
                TvRecentWatchItem(
                    id = recentId,
                    kind = "catalog",
                    title = cleanTitle,
                    subtitle = listOfNotNull(
                        if (effSeason != null && effEpisode != null) "S%02dE%02d".format(Locale.ROOT, effSeason, effEpisode) else fallbackYear?.toString(),
                        result.provider.takeIf { it.isNotBlank() },
                    ).joinToString(" · "),
                    imdbId = extImdb,
                    mediaType = resolvedMediaType,
                    year = fallbackYear,
                    season = effSeason,
                    episode = effEpisode,
                    positionMs = resolvedStartMs,
                    durationMs = 0L,
                    watchedAtMs = System.currentTimeMillis(),
                ),
            )
        }
        val externalPlayback = TvActivePlayback(
            kind = TvPlaybackKind.External,
            title = cleanTitle,
            streamUrl = streamUrl,
            mode = "http",
            startPositionMs = resolvedStartMs,
            entry = synthEntry,
            external = session,
            canonicalTarget = canonicalTarget,
        )
        _activePlayback.value = externalPlayback
        loadSegmentsForActivePlayback(externalPlayback)
        syncStreamingFlag()
        if (!isRecovery && !preserveQueue && effSeason != null && effEpisode != null) {
            val baseShowTitle = TvRecentWatchLogic.stripEpisodeSuffix(fallbackTitle.trim().ifBlank { cleanTitle })
            seedFallbackNextEpisodeIfNeeded(
                imdbId = extImdb,
                showTitle = baseShowTitle,
                year = fallbackYear,
                season = effSeason,
                episode = effEpisode,
                currentEntry = synthEntry,
            )
            if (extImdb.isNotBlank() && seriesQueuePopulateJob?.isActive != true &&
                (_videoQueue.value.items.size <= 2 || !_videoQueue.value.hasNext)
            ) {
                ensureSeriesQueueForActivePlayback(
                    imdbId = extImdb,
                    title = baseShowTitle,
                    year = fallbackYear,
                    season = effSeason,
                    episode = effEpisode,
                )
            }
        }
    }

    fun saveActiveExternalStream(target: String? = null) {
        if (_firstRunState.value.accountMode.isGuestLike) return
        val currentPlay = _activePlayback.value ?: return
        val activeExt = currentPlay.external ?: return
        if (!activeExt.canSaveToPearTube || _externalSaveBusy.value) return
        val discoverToRelay = activeExt.token.isBlank() && activeExt.discoverUrl.isNotBlank() && target == "relay"
        if (activeExt.token.isBlank() && activeExt.discoverUrl.isNotBlank() && !discoverToRelay) {
            // The player shows the state of the video page, and saveExternalVideo starts no second save while that
            // state is not Unsaved. An audio copy does not stop the tap.
            saveExternalVideo(
                url = activeExt.discoverUrl,
                title = activeExt.title,
                audioOnly = false,
                watch = activeExt.discoverWatch,
            )
            return
        }
        _externalSaveBusy.value = true
        scope.launch {
            try {
                val isLocalTorrent = activeExt.provider.equals("bittorrent", ignoreCase = true)
                val resolvedTarget = target ?: if (activeExt.homeRelayConfigured && !isLocalTorrent) "relay" else "local"
                val res = loopbackApi.saveExternalStream(
                    token = activeExt.token,
                    url = activeExt.discoverUrl.takeIf { discoverToRelay },
                    id = activeExt.discoverWatch?.acquireId?.takeIf { discoverToRelay && it.isNotBlank() } ?: activeExt.id,
                    title = activeExt.title,
                    year = activeExt.year,
                    target = resolvedTarget,
                )
                res.onSuccess { saved ->
                    _activePlayback.value = _activePlayback.value?.let { cur ->
                        if (cur.sessionId == currentPlay.sessionId) {
                            TvStateLogic.markExternalSaved(
                                current = cur,
                                token = activeExt.token,
                                savedTarget = saved.target,
                            )
                        } else {
                            cur
                        }
                    }
                    val dest = if (saved.target == "relay") "Home Relay" else "PearTube"
                    _notice.value = "Saving \"${saved.title.ifBlank { activeExt.title }}\" to $dest."
                    refreshAcquireJobs()
                }.onFailure { err ->
                    _notice.value = err.message ?: "Could not save stream."
                }
            } finally {
                _externalSaveBusy.value = false
            }
        }
    }

    fun saveExternalCandidate(
        candidate: ExternalCandidate,
        target: String? = null,
        usePickerTarget: Boolean = true,
    ) {
        if (_firstRunState.value.accountMode.isGuestLike) return
        val pickerTarget = if (usePickerTarget) _externalSearchState.value.target else null
        if (_savingCandidateId.value != null) return
        _savingCandidateId.value = candidate.id
        _externalSearchState.value = _externalSearchState.value.copy(savingCandidateId = candidate.id, error = null)
        scope.launch {
            try {
                val debridCount = _externalConfig.value?.capabilities?.debridCount ?: 0
                val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) && !candidate.cached && debridCount == 0
                val resolvedTarget = if (target == null && localTorrentOnly) {
                    "local"
                } else {
                    TvStateLogic.resolveSaveTarget(
                        explicitTarget = target,
                        searchResultHomeRelay = _externalSearchState.value.result?.homeRelayConfigured == true,
                        configHomeRelay = _externalConfig.value?.capabilities?.homeRelayConfigured == true,
                    )
                }
                val canonicalId = TvStateLogic.buildCanonicalExternalId(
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
                    val dest = if (saved.target == "relay") "Home Relay" else "PearTube"
                    _notice.value = "Queued \"${saved.title.ifBlank { candidate.displayTitle }}\" for $dest."
                    refreshAcquireJobs()
                }.onFailure { err ->
                    val msg = err.message ?: "Could not queue release."
                    _externalSearchState.value = _externalSearchState.value.copy(error = msg)
                    _notice.value = msg
                }
            } finally {
                _savingCandidateId.value = null
                _externalSearchState.value = _externalSearchState.value.copy(savingCandidateId = null)
            }
        }
    }

    fun recordRecentWatch(item: TvRecentWatchItem) {
        val next = TvRecentWatchLogic.upsert(_recentlyWatched.value, item)
        _recentlyWatched.value = next
        saveRecentlyWatched(next)
    }

    fun recordRecentPlaybackProgress(
        playback: TvActivePlayback,
        positionMs: Long,
        durationMs: Long,
    ) {
        val ext = playback.external
        val entry = playback.entry
        val now = System.currentTimeMillis()
        val item = when {
            ext != null && ext.discoverUrl.isNotBlank() -> TvRecentWatchItem(
                id = "ext:${ext.discoverUrl}",
                kind = "external_video",
                title = ext.title.ifBlank { playback.title },
                subtitle = tvSourceDisplayLabel(ext.provider),
                mediaType = "video",
                externalUrl = ext.discoverUrl,
                source = ext.provider,
                positionMs = positionMs.coerceAtLeast(0L),
                durationMs = durationMs.coerceAtLeast(0L),
                watchedAtMs = now,
            )
            ext != null -> {
                val cleanImdb = ext.id.removePrefix("imdb:").substringBefore(':').takeIf { it.startsWith("tt", ignoreCase = true) }.orEmpty()
                val epMatch = EPISODE_CODE_RE.find(ext.id)
                    ?: EPISODE_CODE_RE.find(playback.title)
                val colonParts = ext.id.removePrefix("imdb:").split(':')
                val parsedSeason = epMatch?.groupValues?.getOrNull(1)?.toIntOrNull()
                    ?: colonParts.getOrNull(1)?.toIntOrNull()
                val parsedEpisode = epMatch?.groupValues?.getOrNull(2)?.toIntOrNull()
                    ?: colonParts.getOrNull(2)?.toIntOrNull()
                val isSeries = parsedSeason != null && parsedEpisode != null
                TvRecentWatchItem(
                    id = if (cleanImdb.isNotEmpty()) "cat:$cleanImdb" else "ext:${ext.id.ifBlank { playback.title }}",
                    kind = "catalog",
                    title = ext.title.ifBlank { playback.title },
                    subtitle = listOfNotNull(
                        if (isSeries) "S%02dE%02d".format(Locale.ROOT, parsedSeason, parsedEpisode) else null,
                        ext.provider.takeIf { it.isNotBlank() },
                    ).joinToString(" · "),
                    imdbId = cleanImdb,
                    mediaType = if (isSeries) "series" else "movie",
                    year = ext.year,
                    season = parsedSeason,
                    episode = parsedEpisode,
                    positionMs = positionMs.coerceAtLeast(0L),
                    durationMs = durationMs.coerceAtLeast(0L),
                    watchedAtMs = now,
                )
            }
            entry != null && entry.key.isNotBlank() -> TvRecentWatchItem(
                id = "lib:${entry.key}",
                kind = "library",
                title = playback.title.ifBlank { entry.title },
                subtitle = entry.episodeLabel.ifBlank { entry.year.orEmpty() },
                imdbId = com.peartube.app.extractImdbId(entry.id).orEmpty(),
                mediaType = if (entry.isEpisode) "series" else "movie",
                entryKey = entry.key,
                year = entry.year?.toIntOrNull(),
                season = entry.season,
                episode = entry.episode,
                positionMs = positionMs.coerceAtLeast(0L),
                durationMs = durationMs.coerceAtLeast(0L),
                watchedAtMs = now,
            )
            else -> return
        }
        recordRecentWatch(item)
    }

    fun removeRecentWatch(id: String) {
        val next = TvRecentWatchLogic.remove(_recentlyWatched.value, id)
        _recentlyWatched.value = next
        saveRecentlyWatched(next)
    }

    fun clearRecentWatchHistory() {
        _recentlyWatched.value = emptyList()
        saveRecentlyWatched(emptyList())
        plainFurthestRestore?.cancel()
        plainFurthestHidden = false
        _chapterFurthest.value = emptyMap()
        sealedFurthest.clear()
        scope.launch(diskIo) {
            runCatching { chapterFurthestFile.delete() }
            runCatching { sealedFurthestFile.delete() }
        }
        _notice.value = "Watch history cleared"
    }

    fun openWatchHistory() {
        _navState.value = TvStateLogic.pushRoute(_navState.value, TvRoute.WatchHistory)
    }

    fun openRecentWatch(item: TvRecentWatchItem) {
        val resumeMs = TvRecentWatchLogic.resumePositionMs(item)
        when (item.kind) {
            "library" -> {
                val matchedEntry = _entries.value.firstOrNull { it.key == item.entryKey }
                if (matchedEntry != null) {
                    val matchedTile = _catalog.value.videos.firstOrNull { tile ->
                        tile.items.any { it.entry.key == matchedEntry.key }
                    }
                    if (matchedTile?.kind == LibraryKind.Series) {
                        startLibrarySeriesQueue(matchedTile, startEntry = matchedEntry, shuffle = false)
                    } else {
                        playLibraryEntry(matchedEntry, item.title)
                    }
                    return
                }
            }
            "external_video" -> {
                if (item.externalUrl.isNotBlank()) {
                    resumeExternalVideo(
                        url = item.externalUrl,
                        source = item.source,
                        fallbackTitle = item.title,
                        startMs = resumeMs,
                    )
                    return
                }
            }
        }

        // Catalog movie/series (or library entry whose local key rotated): resume playback directly!
        val cleanImdb = TvRecentWatchLogic.normalizeImdbId(item.imdbId)
        val isSeries = item.mediaType.equals("series", ignoreCase = true) ||
            (item.season != null && item.episode != null)
        val showTitle = TvRecentWatchLogic.stripEpisodeSuffix(item.title)

        // Prefer a local library match for the exact same IMDb + episode when available.
        if (cleanImdb.isNotEmpty()) {
            val localTile = _catalog.value.videos.firstOrNull { tile ->
                !tile.imdb.isNullOrBlank() && TvRecentWatchLogic.normalizeImdbId(tile.imdb) == cleanImdb
            }
            val localMatch = localTile?.items?.firstOrNull { row ->
                val e = row.entry
                !isSeries || (item.season == null && item.episode == null) ||
                    (e.season == item.season && e.episode == item.episode)
            }?.entry
            if (localTile != null && localMatch != null) {
                if (localTile.kind == LibraryKind.Series) {
                    startLibrarySeriesQueue(localTile, startEntry = localMatch, shuffle = false)
                } else {
                    playLibraryEntry(localMatch, localTile.title.ifBlank { showTitle })
                }
                return
            }
        }

        val canonicalId = TvStateLogic.buildCanonicalExternalId(
            id = "",
            imdbId = cleanImdb,
            season = item.season,
            episode = item.episode,
        )
        if (cleanImdb.isNotEmpty() || showTitle.isNotBlank()) {
            playCatalogOrImdb(
                id = canonicalId,
                imdbId = cleanImdb,
                type = if (isSeries) "series" else "movie",
                title = showTitle,
                year = item.year,
                season = item.season,
                episode = item.episode,
                explicitStartPositionMs = resumeMs,
            )
        }
    }

    fun openRecentWatchDetails(item: TvRecentWatchItem) {
        when (item.kind) {
            "library" -> {
                val matchedTile = _catalog.value.videos.firstOrNull { tile ->
                    tile.key == item.tileKey || tile.items.any { it.entry.key == item.entryKey }
                }
                if (matchedTile != null) {
                    openLibraryTile(matchedTile)
                } else if (item.imdbId.isNotBlank()) {
                    openTitleDetail(
                        imdbId = item.imdbId,
                        type = if (item.mediaType.equals("series", ignoreCase = true)) "series" else "movie",
                        fallbackTitle = TvRecentWatchLogic.stripEpisodeSuffix(item.title),
                        year = item.year,
                        backdropUrl = item.backdropUrl,
                        initialSeason = item.season,
                        initialEpisode = item.episode,
                    )
                }
            }
            "external_video" -> {
                if (item.externalUrl.isNotBlank()) {
                    openExternalVideo(
                        url = item.externalUrl,
                        source = item.source,
                        fallbackTitle = item.title,
                    )
                }
            }
            else -> {
                if (item.imdbId.isNotBlank()) {
                    openTitleDetail(
                        imdbId = item.imdbId,
                        type = if (item.mediaType.equals("series", ignoreCase = true)) "series" else "movie",
                        fallbackTitle = TvRecentWatchLogic.stripEpisodeSuffix(item.title),
                        year = item.year,
                        backdropUrl = item.backdropUrl,
                        initialSeason = item.season,
                        initialEpisode = item.episode,
                    )
                }
            }
        }
    }

    private fun loadRecentlyWatched(): List<TvRecentWatchItem> =
        runCatching {
            if (!recentlyWatchedFile.isFile) emptyList() else TvRecentWatchLogic.fromJsonString(recentlyWatchedFile.readText())
        }.getOrDefault(emptyList())

    private fun saveRecentlyWatched(items: List<TvRecentWatchItem>) {
        val snapshot = items.toList()
        scope.launch(diskIo) {
            runCatching {
                castDir.mkdirs()
                val encoded = TvRecentWatchLogic.toJsonString(snapshot)
                val tmp = File(castDir, "recently-watched.json.tmp")
                tmp.writeText(encoded)
                if (!tmp.renameTo(recentlyWatchedFile)) {
                    recentlyWatchedFile.writeText(encoded)
                    tmp.delete()
                }
            }
        }
    }

    fun recordWatchProgress(entry: Entry, positionMs: Long, durationMs: Long) {
        if (entry.key.isBlank() || entry.sourceKind == "external") return
        val now = System.currentTimeMillis()
        val prog = WatchProgress.next(
            _watchHistory.value[entry.key],
            entryKey = entry.key,
            id = entry.id,
            positionMs = positionMs.coerceAtLeast(0L),
            durationMs = durationMs.coerceAtLeast(0L),
            now = now,
        )
        val next = _watchHistory.value.toMutableMap().apply { put(entry.key, prog) }
        _watchHistory.value = next
        if (!_vaultStatus.value.configured) {
            saveLocalWatchHistory(next)
        }
        if (!_vaultStatus.value.locked && _accountSyncStatus.value.open && _accountSyncStatus.value.writable) {
            scope.launch {
                runCatching {
                    worker.accountPut(
                        "watch:${entry.key}",
                        prog.accountJson().put("key", entry.key),
                    )
                }
            }
        }
    }

    // --- TV Music Playback (NativePlayer audio) ---

    fun playAlbumTracks(album: LibraryTile, startIndex: Int = 0) {
        val tracks = album.items.map { TrackRow(album, it) }
        if (tracks.isEmpty()) return
        val clamped = startIndex.coerceIn(0, tracks.lastIndex)
        openMusicTrackAt(
            albumTitle = album.album.ifBlank { album.title },
            artist = album.artist,
            queue = tracks,
            index = clamped,
            seed = album.seed,
            monogram = album.monogramText,
        )
    }

    fun playMusicQueueIndex(index: Int) {
        val st = _musicState.value
        if (index !in st.queue.indices) return
        openMusicTrackAt(
            albumTitle = st.albumTitle,
            artist = st.artist,
            queue = st.queue,
            index = index,
            seed = st.seed,
            monogram = st.monogram,
            expanded = st.expanded,
        )
    }

    private fun openCastMusic(
        cmd: TvCommand,
        url: String,
        matchedEntry: Entry?,
        initialDurationMs: Long = 0L,
    ) {
        // The music player takes the load before the video player lets it go, so a cast moved to music never looks
        // ended in between.
        stopMusicInternal(reportCastIdle = false, castSeq = cmd.seq)
        clearActivePlayback()
        _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        val meta = TvMusicCastLogic.parseCastTrackMetadata(cmd, matchedEntry)
        val bridge = ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc }
        val direct = TvStateLogic.castDirectSource(cmd.castSource, url, bridge != null)
        musicOpenJob = scope.launch {
            val job = coroutineContext[Job]
            val opened = withContext(Dispatchers.IO + NonCancellable) {
                runCatching {
                    if (bridge != null && direct != null) {
                        NativePlayer.openWithSource(
                            direct.size.takeIf { it > 0L } ?: -1L,
                            null,
                            null,
                            "auto",
                            "off",
                            false,
                            IpcByteSource(bridge, direct.key),
                        )
                    } else {
                        val resolvedUrl = LocalStreamProxy.resolvePlayerUrl(url)
                        NativePlayer.openWithOptions(resolvedUrl, null, "auto", "off", false)
                    }
                }.getOrDefault(0L)
            }
            if (musicOpenJob !== job) {
                if (opened != 0L) {
                    withContext(Dispatchers.IO + NonCancellable) {
                        runCatching { NativePlayer.close(opened) }
                    }
                }
                return@launch
            }
            musicOpenJob = null
            if (opened == 0L) {
                syncStreamingFlag()
                val errMsg = "Could not play ${meta.title}"
                _errorBanner.value = errMsg
                _musicState.value = TvMusicPlayerState(error = errMsg)
                lanLoadFailed(cmd.seq, errMsg)
                // The cast ends here: tell the receiver, so it stops reading for this load. A newer load may have
                // taken the music player while this one opened; this reports and frees only its own load.
                if (castLoads.musicSeq == cmd.seq) {
                    runCatching {
                        worker.reportState(
                            JSONObject()
                                .put("failed", true)
                                .put("playing", false)
                                .put("buffering", false)
                                .put("ended", false)
                                .put("error", errMsg)
                                .put("seq", cmd.seq),
                        )
                    }
                    castLoads.releaseMusic(cmd.seq)
                }
                return@launch
            }
            val startPos = cmd.startPositionMs.coerceAtLeast(0L)
            musicHandle = opened
            syncStreamingFlag()
            val initialState = TvMusicPlayerState(
                albumTitle = meta.album,
                artist = meta.artist,
                trackTitle = meta.title,
                queue = emptyList(),
                index = 0,
                playing = true,
                buffering = true,
                positionMs = startPos,
                durationMs = initialDurationMs.coerceAtLeast(0L),
                error = null,
                isCast = true,
                castMode = cmd.mode ?: "http",
                castCommandSeq = cmd.seq,
                artUrl = meta.artUrl,
                seed = meta.seed,
                monogram = meta.monogram,
                expanded = false,
            )
            _musicState.value = initialState
            _notice.value = "Playing on TV · ${meta.title}"
            runCatching { worker.setPlayerActive(true) }
            runCatching { worker.reportState(TvMusicCastLogic.buildCastMusicReportJson(initialState)) }
            var pendingSeek: Long? = startPos.takeIf { it > 0L }
            var ticks = 0
            musicPollJob = scope.launch {
                while (musicHandle == opened) {
                    val snap = runCatching { PlayerState.parse(NativePlayer.state(opened)) }.getOrNull()
                    if (snap != null) {
                        val seekTarget = pendingSeek
                        if (seekTarget != null && snap.durationMs != null && snap.durationMs > 0L) {
                            pendingSeek = null
                            runCatching { NativePlayer.seek(opened, seekTarget.coerceAtMost(snap.durationMs)) }
                        }
                        val audioCodec = snap.tracks.firstOrNull { it.kind.equals("audio", ignoreCase = true) }?.codec
                        val updated = _musicState.value.copy(
                            playing = snap.playing,
                            buffering = snap.buffering,
                            positionMs = snap.positionMs,
                            durationMs = snap.durationMs ?: _musicState.value.durationMs,
                            error = snap.error,
                            audioCodec = audioCodec ?: _musicState.value.audioCodec,
                            audioOutput = snap.audioOutput ?: _musicState.value.audioOutput,
                        )
                        if (snap.ended) {
                            _musicState.value = updated.copy(playing = false, buffering = false)
                            runCatching {
                                worker.reportState(TvMusicCastLogic.buildCastMusicReportJson(updated, ended = true))
                            }
                            // A newer track may have taken the music player during the report; leave it playing.
                            if (musicHandle != opened || castLoads.musicSeq != cmd.seq) break
                            val next = lanLoad?.takeIf { it.seq == cmd.seq }?.request?.neighbour(1)
                            castLoads.finish(cmd.seq)
                            stopMusic(reportCastIdle = false)
                            if (next != null) openLanLoad(newLanLoad(next))
                            break
                        }
                        val prev = _musicState.value
                        _musicState.value = updated
                        val stateChanged = prev.playing != updated.playing ||
                            prev.buffering != updated.buffering ||
                            prev.durationMs != updated.durationMs ||
                            prev.error != updated.error
                        if (stateChanged || ticks % 3 == 0) {
                            runCatching {
                                worker.reportState(TvMusicCastLogic.buildCastMusicReportJson(updated))
                            }
                        }
                    }
                    ticks++
                    delay(400L)
                }
            }
        }
    }

    private fun openMusicTrackAt(
        albumTitle: String,
        artist: String,
        queue: List<TrackRow>,
        index: Int,
        seed: Long = 7L,
        monogram: String = "PT",
        expanded: Boolean = false,
    ) {
        val row = queue.getOrNull(index) ?: return
        val url = row.entry.streamUrl
        val bridge = ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc }
        val useIpc = bridge != null && isP2PMediaTarget(row.entry.key, url, row.entry.locked, row.entry.sourceKind)
        if (!useIpc && url.isBlank()) return
        val wasCast = _musicState.value.isCastActive
        stopMusicInternal(reportCastIdle = wasCast)
        val ipcBridge = if (useIpc) bridge else null
        musicOpenJob = scope.launch {
            val job = coroutineContext[Job]
            val opened = withContext(Dispatchers.IO + NonCancellable) {
                runCatching {
                    if (ipcBridge != null) {
                        NativePlayer.openWithSource(
                            row.entry.size.takeIf { it > 0L } ?: -1L,
                            null,
                            null,
                            "auto",
                            "off",
                            false,
                            IpcByteSource(ipcBridge, row.entry.key),
                        )
                    } else {
                        val resolvedUrl = LocalStreamProxy.resolvePlayerUrl(url)
                        NativePlayer.openWithOptions(resolvedUrl, null, "auto", "off", false)
                    }
                }.getOrDefault(0L)
            }
            if (musicOpenJob !== job) {
                if (opened != 0L) {
                    withContext(Dispatchers.IO + NonCancellable) {
                        runCatching { NativePlayer.close(opened) }
                    }
                }
                return@launch
            }
            musicOpenJob = null
            if (opened == 0L) {
                syncStreamingFlag()
                _musicState.value = TvMusicPlayerState(error = "Could not play ${row.name}")
                return@launch
            }
            musicHandle = opened
            syncStreamingFlag()
            _musicState.value = TvMusicPlayerState(
                albumTitle = albumTitle,
                artist = row.artist.ifBlank { artist },
                trackTitle = row.name,
                queue = queue,
                index = index,
                playing = true,
                buffering = true,
                seed = seed,
                monogram = monogram,
                expanded = expanded,
            )
            runCatching { worker.setPlayerActive(true) }
            musicPollJob = scope.launch {
                while (musicHandle == opened) {
                    val snap = runCatching { PlayerState.parse(NativePlayer.state(opened)) }.getOrNull()
                    if (snap != null) {
                        if (snap.ended) {
                            val nextIdx = index + 1
                            if (nextIdx < queue.size) {
                                openMusicTrackAt(
                                    albumTitle = albumTitle,
                                    artist = artist,
                                    queue = queue,
                                    index = nextIdx,
                                    seed = seed,
                                    monogram = monogram,
                                    expanded = _musicState.value.expanded,
                                )
                            } else {
                                stopMusic()
                            }
                            break
                        }
                        val audioCodec = snap.tracks.firstOrNull { it.kind.equals("audio", ignoreCase = true) }?.codec
                        _musicState.value = _musicState.value.copy(
                            playing = snap.playing,
                            buffering = snap.buffering,
                            positionMs = snap.positionMs,
                            durationMs = snap.durationMs ?: _musicState.value.durationMs,
                            error = snap.error,
                            audioCodec = audioCodec ?: _musicState.value.audioCodec,
                            audioOutput = snap.audioOutput ?: _musicState.value.audioOutput,
                        )
                    }
                    delay(400L)
                }
            }
        }
    }

    fun attachRemoteServer(server: TvRemoteServer) {
        remoteServer = server
        val info = worker.info.value
        if (info != null) {
            server.updateIdentity(
                name = info.name.ifBlank { defaultTvName() },
                id = info.deviceId,
            )
        }
    }

    fun updateRemoteVideoSnapshot(playback: TvActivePlayback, snap: PlayerState) {
        val subtitleText = playback.external?.let { ext ->
            listOfNotNull(
                ext.year?.toString(),
                if (ext.season != null && ext.episode != null) "S${ext.season}E${ext.episode}" else null,
            ).joinToString(" · ")
        }.orEmpty()
        remoteVideoSnapshot = TvRemoteVideoSnapshot(
            title = playback.title.ifBlank { playback.entry?.title.orEmpty() }.ifBlank { "Video" },
            subtitle = subtitleText,
            entryKey = playback.entry?.key.orEmpty(),
            kind = playback.kind.name.lowercase(Locale.ROOT),
            playing = snap.playing,
            buffering = snap.buffering,
            ended = snap.ended,
            positionMs = snap.positionMs.coerceAtLeast(0L),
            durationMs = (snap.durationMs ?: 0L).coerceAtLeast(0L),
            tracks = snap.tracks,
            audioTrack = snap.audio,
            subtitleTrack = snap.subtitle,
            error = snap.error,
            castSeq = playback.castCommandSeq,
        )
    }

    fun clearRemoteVideoSnapshot() {
        remoteVideoSnapshot = null
    }

    fun buildRemoteStateJson(): JSONObject {
        val audioMgr = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val maxVol = audioMgr?.getStreamMaxVolume(AudioManager.STREAM_MUSIC)?.coerceAtLeast(1) ?: 15
        val curVol = audioMgr?.getStreamVolume(AudioManager.STREAM_MUSIC)?.coerceIn(0, maxVol) ?: maxVol
        val muted = audioMgr?.isStreamMute(AudioManager.STREAM_MUSIC) == true || curVol == 0
        val nav = _navState.value
        // The load is read before the players: one that ends in between reads "ended" at the next poll, never too early.
        val load = lanLoad
        val video = remoteVideoSnapshot
        val music = _musicState.value
        val state = TvRemoteHttpCodec.buildStateJson(
            video = video,
            music = music,
            currentTab = nav.activeTab,
            canGoBack = nav.backStack.size > 1 || nav.overlay != TvOverlay.None,
            volume = curVol.toFloat() / maxVol.toFloat(),
            muted = muted,
        )
        if (load == null) return state
        return TvRemoteHttpCodec.putLanLoad(
            state,
            load,
            playing = if (video != null) video.castSeq else music.castCommandSeq.takeIf { music.isCastActive },
            held = _activePlayback.value?.castCommandSeq == load.seq || castLoads.musicSeq == load.seq,
        )
    }

    /** A load from a phone on this network. The state read that answers it already names it. */
    fun handleRemoteLoad(req: TvRemoteLoadRequest) {
        val load = newLanLoad(req)
        mainHandler.post {
            if (lanLoad?.seq != load.seq) return@post
            worker.wakeForCast()
            openLanLoad(load)
        }
    }

    @Synchronized
    private fun newLanLoad(req: TvRemoteLoadRequest): TvLanLoad {
        val seq = maxOf(System.currentTimeMillis(), (lanLoad?.seq ?: 0L) + 1)
        return TvLanLoad(req, seq).also { lanLoad = it }
    }

    @Synchronized
    private fun setLanPhase(seq: Long, phase: TvLanPhase, error: String = "") {
        lanLoad = lanLoad?.takeIf { it.seq == seq }?.copy(phase = phase, error = error) ?: return
    }

    /**
     * The cast load [seq] did not start. The phone that sent it reads one and the same text for every reason; the
     * reason itself stays in the log of this TV.
     */
    fun lanLoadFailed(seq: Long?, reason: String) {
        if (seq == null || lanLoad?.seq != seq) return
        Log.w("PearTubeTV", "LAN load failed: $reason")
        setLanPhase(seq, TvLanPhase.Failed, LAN_LOAD_FAILED)
    }

    private fun openLanLoad(load: TvLanLoad) {
        lanOpenJob?.cancel()
        lanOpenJob = null
        val req = load.request
        if (req.watchLink.isEmpty()) {
            playLanLoad(load, req.streamUrl, "lan", source = null)
            return
        }
        _notice.value = "Opening ${req.title}…"
        lanOpenJob = scope.launch {
            val opened = try {
                Result.success(openLanTitle(req.watchLink))
            } catch (e: TimeoutCancellationException) {
                Result.failure(e)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Result.failure(e)
            }
            lanOpenJob = null
            opened.fold(
                onSuccess = { entry ->
                    playLanLoad(
                        load,
                        entry.streamUrl.ifBlank { "http://peartube.ipc/v1/blob?key=${Uri.encode(entry.key)}" },
                        if (_settings.value.privateRouting) "private-p2p" else "p2p",
                        TvDirectSource(entry.key, entry.size),
                    )
                },
                onFailure = { err ->
                    _errorBanner.value = "Can’t play ${req.title}. $LAN_LOAD_FAILED."
                    lanLoadFailed(load.seq, err.message.orEmpty())
                },
            )
        }
    }

    /**
     * Opens a watch link from a phone that is not paired. The node reads the file by its link alone: it follows no
     * channel and keeps no key.
     *
     * A private title of this TV's library stays closed, even though this node could decrypt it: only the people of
     * that account may start it. The sender must not learn that the TV holds it, so the TV opens a file that nobody
     * has in its place. From there on the load is that of an unknown title, with its steps, its time and its answer.
     */
    private suspend fun openLanTitle(link: String): Entry = withTimeout(20_000L) {
        val blobs = TvRemoteHttpCodec.watchLinkBlobs(link)
        val library = if (library.state.value.loaded) _entries.value else worker.search()
        val hidden = library.any { (it.isPrivate || it.locked) && TvRemoteHttpCodec.watchLinkBlobs(it.magnetUrl) == blobs }
        worker.openUri(if (hidden) TvRemoteHttpCodec.unknownWatchLink(link) else link).entry
            ?: throw IllegalStateException("The link names no title")
    }

    private fun playLanLoad(load: TvLanLoad, url: String, mode: String, source: TvDirectSource?) {
        val req = load.request
        launchCastPlayback(
            TvCommand(
                seq = load.seq,
                action = "load",
                title = req.title,
                mode = mode,
                streamUrl = url,
                httpStreamUrl = url,
                startPositionMs = req.startPositionMs,
                entryKey = req.entryKey,
                entryId = req.entryId,
                artist = req.artist,
                album = req.album,
                artUrl = req.artUrl,
                mediaKind = req.mediaKind,
                castSource = source,
            ),
            fromLan = true,
        )
        // After a player holds the load, so no state read sees it handed over and held by none, which means ended.
        setLanPhase(load.seq, TvLanPhase.Handed)
    }

    /** Whether the queue that a phone on this network sent decides the next track. */
    private fun lanQueueLeads(load: TvLanLoad): Boolean = load.request.queue.isNotEmpty() && when (load.phase) {
        TvLanPhase.Handed -> castLoads.musicSeq == load.seq
        TvLanPhase.Opening, TvLanPhase.Failed -> true
        TvLanPhase.Ended -> false
    }

    /** Plays the track [delta] places from the LAN load's track in its queue. */
    private fun stepLanQueue(delta: Int) {
        val load = lanLoad?.takeIf(::lanQueueLeads) ?: return
        openLanLoad(newLanLoad(load.request.neighbour(delta) ?: return))
    }

    fun handleRemoteCommand(cmd: TvRemoteCommand) {
        val action = cmd.action.trim()
        if (action.isEmpty()) return
        val latch = CountDownLatch(1)
        val runnable = Runnable {
            try {
                applyRemoteCommandOnMain(cmd, action)
            } finally {
                latch.countDown()
            }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            runnable.run()
        } else {
            mainHandler.post(runnable)
            runCatching { latch.await(450L, TimeUnit.MILLISECONDS) }
        }
    }

    private fun handleIncomingCastCommandOnMain(cmd: TvCommand) {
        val videoCtrl = remoteVideoController
        val hasAttachedCastVideo = videoCtrl != null &&
            remoteVideoSnapshot?.kind == TvPlaybackKind.Cast.name.lowercase(Locale.ROOT)
        val activeCastVideoSessionId = _activePlayback.value
            ?.takeIf { it.kind == TvPlaybackKind.Cast }
            ?.sessionId
        TvCastCommandHandoff.handleCommand(
            cmd = cmd,
            lastHandledSeq = worker.lastHandledSeq,
            onUpdateLastHandledSeq = { worker.lastHandledSeq = it },
            onHandleCastMusic = ::handleCastMusicCommand,
            onLoad = ::launchCastPlayback,
            hasAttachedCastVideo = hasAttachedCastVideo,
            activeCastVideoSessionId = activeCastVideoSessionId,
            sessionPause = playbackPauseState,
            onShowHud = { videoCtrl?.showHud() },
            onAttachedPlay = { videoCtrl?.play() },
            onAttachedPause = { videoCtrl?.pause() },
            onAttachedTogglePlay = { videoCtrl?.togglePlay() },
            onAttachedSeek = { pos -> videoCtrl?.seekTo(pos) },
            onAttachedSkip = { delta -> videoCtrl?.skipBy(delta) },
            onAttachedSelectAudio = { stream -> videoCtrl?.selectAudio(stream) },
            onAttachedSelectSubtitle = { stream -> videoCtrl?.selectSubtitle(stream) },
            onAttachedStop = { videoCtrl?.stop() },
            onHandoffStop = ::clearActivePlayback,
        )
    }

    private fun applyRemoteCommandOnMain(cmd: TvRemoteCommand, action: String) {
        val videoCtrl = remoteVideoController
        val hasVideo = videoCtrl != null && remoteVideoSnapshot != null
        val activeVideoSessionId = _activePlayback.value?.sessionId
        val hasMusic = _musicState.value.isActive
        if (TvRemotePlaybackHandoff.dispatchTransportAction(
                action = action,
                hasAttachedVideo = hasVideo,
                activeVideoSessionId = activeVideoSessionId,
                sessionPause = playbackPauseState,
                onAttachedPlay = {
                    videoCtrl?.play()
                    videoCtrl?.showHud()
                },
                onAttachedPause = {
                    videoCtrl?.pause()
                    videoCtrl?.showHud()
                },
                onAttachedTogglePlay = {
                    videoCtrl?.togglePlay()
                    videoCtrl?.showHud()
                },
            )
        ) {
            return
        }
        when (action) {
            "play" -> {
                if (hasMusic && !_musicState.value.playing) {
                    toggleMusicPlayPause()
                }
            }
            "pause" -> {
                if (hasMusic && _musicState.value.playing) {
                    toggleMusicPlayPause()
                }
            }
            "togglePlay" -> {
                if (hasMusic) {
                    toggleMusicPlayPause()
                }
            }
            "seek" -> {
                val target = cmd.positionMs ?: return
                if (hasVideo) {
                    videoCtrl?.seekTo(target)
                    videoCtrl?.showHud()
                } else if (hasMusic) {
                    seekMusicTo(target)
                }
            }
            "skip" -> {
                val delta = cmd.deltaMs ?: return
                if (hasVideo) {
                    videoCtrl?.skipBy(delta)
                    videoCtrl?.showHud()
                } else if (hasMusic) {
                    skipMusicBy(delta)
                }
            }
            "selectAudio" -> {
                val stream = cmd.stream ?: return
                if (hasVideo) {
                    videoCtrl?.selectAudio(stream)
                    videoCtrl?.showHud()
                }
            }
            "selectSubtitle" -> {
                val stream = cmd.stream ?: -1
                if (hasVideo) {
                    videoCtrl?.selectSubtitle(stream)
                    videoCtrl?.showHud()
                }
            }
            "stop" -> {
                stopOpeningLanLoad()
                if (hasVideo) {
                    videoCtrl?.stop()
                } else if (activeVideoSessionId != null) {
                    clearActivePlayback()
                } else if (hasMusic) {
                    stopMusic(reportCastIdle = true)
                }
            }
            "nextTrack" -> nextMusicTrack()
            "prevTrack" -> prevMusicTrack()
            "expandMusic" -> {
                if (hasMusic) expandMusicPlayer()
            }
            "minimizeMusic" -> {
                if (hasMusic) minimizeMusicPlayer()
            }
            "volumeUp" -> adjustMusicVolume(AudioManager.ADJUST_RAISE)
            "volumeDown" -> adjustMusicVolume(AudioManager.ADJUST_LOWER)
            "mute" -> adjustMusicVolume(AudioManager.ADJUST_TOGGLE_MUTE)
            "volume" -> {
                val audioMgr = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                if (audioMgr != null) {
                    cmd.muted?.let { wantMute ->
                        audioMgr.adjustStreamVolume(
                            AudioManager.STREAM_MUSIC,
                            if (wantMute) AudioManager.ADJUST_MUTE else AudioManager.ADJUST_UNMUTE,
                            AudioManager.FLAG_SHOW_UI,
                        )
                    }
                    cmd.volume?.let { frac ->
                        val maxVol = audioMgr.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)
                        val targetVol = (frac.coerceIn(0f, 1f) * maxVol).toInt().coerceIn(0, maxVol)
                        audioMgr.setStreamVolume(AudioManager.STREAM_MUSIC, targetVol, AudioManager.FLAG_SHOW_UI)
                    }
                }
            }
            "up" -> remoteKeyInjector?.invoke(KeyEvent.KEYCODE_DPAD_UP)
            "down" -> remoteKeyInjector?.invoke(KeyEvent.KEYCODE_DPAD_DOWN)
            "left" -> remoteKeyInjector?.invoke(KeyEvent.KEYCODE_DPAD_LEFT)
            "right" -> remoteKeyInjector?.invoke(KeyEvent.KEYCODE_DPAD_RIGHT)
            "select", "enter", "ok" -> remoteKeyInjector?.invoke(KeyEvent.KEYCODE_DPAD_CENTER)
            "menu" -> remoteKeyInjector?.invoke(KeyEvent.KEYCODE_MENU)
            "back" -> {
                if (_musicState.value.expanded) {
                    minimizeMusicPlayer()
                } else if (remoteKeyInjector != null) {
                    remoteKeyInjector?.invoke(KeyEvent.KEYCODE_BACK)
                } else {
                    navigateBack()
                }
            }
            "home" -> {
                openTabFromOverlay(TvTab.Home)
            }
            "tab" -> {
                val targetTab = TvRemoteHttpCodec.resolveTab(cmd.value) ?: return
                openTabFromOverlay(targetTab)
            }
            "search" -> {
                val q = cmd.query.ifBlank { cmd.value }.trim()
                openTabFromOverlay(TvTab.Search)
                if (q.isNotEmpty()) {
                    submitSearch(q)
                }
            }
        }
    }

    private fun adjustMusicVolume(direction: Int) {
        val audioMgr = appContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        runCatching {
            audioMgr.adjustStreamVolume(AudioManager.STREAM_MUSIC, direction, AudioManager.FLAG_SHOW_UI)
        }
    }

    fun expandMusicPlayer() {
        val cur = _musicState.value
        if (!cur.isActive) return
        _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        _musicState.value = cur.copy(expanded = true)
    }

    fun minimizeMusicPlayer() {
        val cur = _musicState.value
        if (cur.expanded) {
            _musicState.value = cur.copy(expanded = false)
        }
    }

    fun handleCastMusicCommand(cmd: TvCommand): Boolean {
        val st = _musicState.value
        if (!st.isCastActive) return false
        val plan = TvMusicCastLogic.resolveCastMusicControl(
            state = st,
            action = cmd.action,
            positionMs = cmd.positionMs,
            deltaMs = cmd.deltaMs,
        )
        when (plan.kind) {
            TvMusicControlKind.Play -> {
                if (musicHandle != 0L) {
                    runCatching { NativePlayer.play(musicHandle) }
                    val next = _musicState.value.copy(playing = true)
                    _musicState.value = next
                    reportCastMusicStateAsync(next)
                }
                return true
            }
            TvMusicControlKind.Pause -> {
                if (musicHandle != 0L) {
                    runCatching { NativePlayer.pause(musicHandle) }
                    val next = _musicState.value.copy(playing = false)
                    _musicState.value = next
                    reportCastMusicStateAsync(next)
                }
                return true
            }
            TvMusicControlKind.Seek -> {
                val target = plan.targetPositionMs ?: return true
                seekMusicTo(target)
                return true
            }
            TvMusicControlKind.Stop -> {
                stopMusic(reportCastIdle = true)
                return true
            }
            TvMusicControlKind.None -> return false
        }
    }

    fun seekMusicTo(targetMs: Long) {
        val h = musicHandle
        val st = _musicState.value
        if (h == 0L || !st.isActive) return
        val clamped = TvMusicCastLogic.clampSeek(targetMs, st.durationMs)
        runCatching { NativePlayer.seek(h, clamped) }
        val next = st.copy(positionMs = clamped)
        _musicState.value = next
        if (next.isCastActive) {
            reportCastMusicStateAsync(next)
        }
    }

    fun skipMusicBy(deltaMs: Long) {
        val st = _musicState.value
        if (!st.isActive) return
        seekMusicTo(st.positionMs + deltaMs)
    }

    fun toggleMusicPlayPause() {
        val h = musicHandle
        if (h == 0L) return
        val next = if (_musicState.value.playing) {
            runCatching { NativePlayer.pause(h) }
            _musicState.value.copy(playing = false)
        } else {
            runCatching { NativePlayer.play(h) }
            _musicState.value.copy(playing = true)
        }
        _musicState.value = next
        if (next.isCastActive) {
            reportCastMusicStateAsync(next)
        }
    }

    fun nextMusicTrack() {
        val st = _musicState.value
        if (st.queue.isEmpty()) return stepLanQueue(1)
        val next = (st.index + 1).coerceAtMost(st.queue.lastIndex)
        if (next != st.index) {
            openMusicTrackAt(
                albumTitle = st.albumTitle,
                artist = st.artist,
                queue = st.queue,
                index = next,
                seed = st.seed,
                monogram = st.monogram,
                expanded = st.expanded,
            )
        }
    }

    fun prevMusicTrack() {
        val st = _musicState.value
        if (st.queue.isEmpty()) return stepLanQueue(-1)
        val prev = (st.index - 1).coerceAtLeast(0)
        if (prev != st.index) {
            openMusicTrackAt(
                albumTitle = st.albumTitle,
                artist = st.artist,
                queue = st.queue,
                index = prev,
                seed = st.seed,
                monogram = st.monogram,
                expanded = st.expanded,
            )
        }
    }

    fun stopMusic(reportCastIdle: Boolean = true) {
        val wasCast = _musicState.value.isCastActive
        stopMusicInternal(reportCastIdle = reportCastIdle && wasCast)
        _musicState.value = TvMusicPlayerState()
        if (_activePlayback.value == null) {
            scope.launch { runCatching { worker.setPlayerActive(false) } }
        }
    }

    private fun reportCastMusicStateAsync(
        state: TvMusicPlayerState,
        ended: Boolean = false,
        idle: Boolean = false,
        seq: Long? = null,
    ) {
        scope.launch {
            runCatching {
                val report = TvMusicCastLogic.buildCastMusicReportJson(state, ended = ended, idle = idle)
                if (seq != null) report.put("seq", seq)
                worker.reportState(report)
            }
        }
    }

    private fun stopOpeningLanLoad() {
        val job = lanOpenJob ?: return
        job.cancel()
        lanOpenJob = null
        lanLoad?.takeIf { it.phase == TvLanPhase.Opening }?.let { setLanPhase(it.seq, TvLanPhase.Ended) }
    }

    // [castSeq]: the cast load that the music player opens next, which takes the stopped one's place in one step.
    private fun stopMusicInternal(reportCastIdle: Boolean = false, castSeq: Long? = null) {
        // Every playback starts here, so a newer one also ends a LAN load that still opens.
        stopOpeningLanLoad()
        musicOpenJob?.cancel()
        musicOpenJob = null
        musicPollJob?.cancel()
        musicPollJob = null
        val h = musicHandle
        musicHandle = 0L
        if (h != 0L) {
            runCatching { NativePlayer.close(h) }
        }
        val loadSeq = castLoads.music(castSeq)
        if (reportCastIdle) {
            reportCastMusicStateAsync(TvMusicPlayerState(), idle = true, seq = loadSeq)
        }
        syncStreamingFlag()
    }

    // --- Provider Settings ---

    fun loadExternalConfig() {
        if (_apiUrl.value.isNullOrBlank()) return
        scope.launch {
            _externalConfigBusy.value = true
            _externalConfigError.value = null
            loopbackApi.getExternalConfig().onSuccess { cfg ->
                _externalConfig.value = cfg
            }.onFailure { err ->
                if (_externalConfig.value == null) {
                    _externalConfigError.value = err.message ?: "Could not load external streaming configuration."
                }
            }
            _externalConfigBusy.value = false
        }
    }

    fun updateExternalConfig(
        patch: JSONObject,
        successMessage: String = "Provider settings saved.",
        onSuccess: (() -> Unit)? = null,
    ) {
        scope.launch {
            _externalConfigBusy.value = true
            _externalConfigError.value = null
            loopbackApi.updateExternalConfig(patch).onSuccess { cfg ->
                _externalConfig.value = cfg
                _notice.value = successMessage
                onSuccess?.invoke()
            }.onFailure { err ->
                val msg = err.message ?: "Could not save provider settings."
                _externalConfigError.value = msg
                _notice.value = msg
            }
            _externalConfigBusy.value = false
        }
    }

    fun testExternalTarget(
        targetKey: String,
        kind: String,
        id: String? = null,
        config: JSONObject? = null,
    ) {
        scope.launch {
            _externalTestBusy.value = true
            _externalTestResult.value = null
            loopbackApi.testExternalTarget(kind = kind, id = id, config = config).onSuccess { res ->
                _externalTestResult.value = targetKey to res
                _notice.value = res.detail
            }.onFailure { err ->
                val msg = err.message ?: "Connection test failed."
                _externalTestResult.value = targetKey to ExternalTestResult(ok = false, detail = msg)
                _notice.value = msg
            }
            _externalTestBusy.value = false
        }
    }

    // --- TV Account First-Run, Candidate QR Linking, Sync & Vault ---

    val currentAccountMode: TvAccountMode
        get() = _firstRunState.value.accountMode

    fun shouldBootAsGuest(): Boolean =
        TvFirstRunLogic.shouldBootAsGuest(_firstRunState.value.accountMode)

    fun hasKeptGuestData(): Boolean =
        _firstRunState.value.hasKeptGuestData

    fun linkedStorageDirOrNull(): String? =
        _firstRunState.value.linkedStorageDir.takeIf { it.isNotBlank() }

    fun bootSettings(base: Settings = _settings.value): Settings =
        TvFirstRunLogic.resolveBootSettings(base, _firstRunState.value)

    fun shouldSkipAutoMigrate(): Boolean =
        TvFirstRunLogic.shouldSkipAutoMigrate(
            state = _firstRunState.value,
            hasPendingGuestData = guestDataSummary().hasAny,
        )

    fun chooseJustBrowse() = firstRunAccountActions.chooseJustBrowse()

    fun openStartNewChannelConfirm() = firstRunAccountActions.openStartNewChannelConfirm()

    fun dismissStartNewChannelConfirm() = firstRunAccountActions.dismissStartNewChannelConfirm()

    fun confirmStartNewChannel() = firstRunAccountActions.confirmStartNewChannel()

    fun startLinkCandidate() {
        candidateLinkingController.startLinkCandidate()
    }

    fun cancelLinkCandidate() {
        if (candidateLinkingController.cancelLinkCandidate()) {
            remoteAccountSyncCoordinator.deferredAccountSyncAfterLink = false
        }
    }

    fun reportSasMismatch() {
        candidateLinkingController.reportSasMismatch()
    }

    fun onQrCodeExpired() {
        candidateLinkingController.onQrCodeExpired()
    }

    fun onBackFromFinishing() {
        candidateLinkingController.onBackFromFinishing()
    }

    fun renameThisTv(name: String) {
        val clean = name.trim()
        if (clean.isEmpty()) return
        val selfWriter = _identity.value?.writers?.firstOrNull { it.selfDevice }?.key
            ?: _status.value?.writer.orEmpty()
        val cur = _firstRunState.value
        val curStep = cur.activeStep
        if (curStep is TvFirstRunStep.Linked) {
            _firstRunState.value = cur.copy(activeStep = curStep.copy(deviceName = clean))
        }
        if (selfWriter.isNotBlank()) {
            renameWriter(selfWriter, clean)
        }
    }

    fun continueFromLinked() = firstRunAccountActions.continueFromLinked()

    fun guestDataSummary(): TvGuestDataSummary = firstRunAccountActions.guestDataSummary()

    fun openGuestDataImportFromAccount() = firstRunAccountActions.openGuestDataImportFromAccount()

    fun importGuestData() = firstRunAccountActions.importGuestData()

    fun keepGuestDataSeparate() = firstRunAccountActions.keepGuestDataSeparate()

    private fun handleCandidatePairEvent(event: PairEvent) {
        candidateLinkingController.handlePairEvent(event)
        // The engine has the identity of the new account from "reopening" on: a sync that runs must not merge it.
        if (_firstRunState.value.activeStep is TvFirstRunStep.Finishing) remoteAccountSyncCoordinator.bumpAccountEpoch()
    }

    private fun snapshotPreLinkGuestData() = firstRunAccountActions.snapshotPreLinkGuestData()

    private fun writeAccountChoiceToDisk(state: TvFirstRunState) =
        firstRunAccountActions.writeAccountChoiceToDisk(state)

    private fun writeKeptGuestSnapshotToDisk() =
        firstRunAccountActions.writeKeptGuestSnapshotToDisk()

    private fun loadKeptGuestSnapshotFromDisk() =
        firstRunAccountActions.loadKeptGuestSnapshotFromDisk()

    fun openVaultUnlockOverlay() {
        _vaultError.value = null
        _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.VaultUnlock)
    }

    fun startAddDevice() {
        if (_pairBusy.value) return
        if (_vaultStatus.value.configured && _vaultStatus.value.locked) {
            _pairError.value = "Unlock the vault before adding another device."
            _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.VaultUnlock)
            return
        }
        _pairBusy.value = true
        _pairError.value = null
        _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.PairApprove)
        scope.launch {
            try {
                _pairStatus.value = worker.pairStart(deviceName = defaultTvName(), ttlMs = 300_000L)
            } catch (e: Exception) {
                _pairError.value = e.message ?: "Could not start device pairing."
            } finally {
                _pairBusy.value = false
            }
        }
    }

    fun cancelAddDevice() {
        _pairError.value = null
        if (_navState.value.overlay == TvOverlay.PairApprove) {
            _navState.value = TvStateLogic.dismissOverlay(_navState.value)
        }
        scope.launch {
            runCatching { worker.pairCancel() }.onSuccess { _pairStatus.value = it }
        }
    }

    fun approvePairing(requestId: String) {
        if (_pairBusy.value) return
        _pairBusy.value = true
        _pairError.value = null
        scope.launch {
            try {
                val res = worker.pairApprove(requestId)
                val device = res.optString("deviceName").ifBlank { "device" }
                _notice.value = "Approved & linked $device"
                if (_navState.value.overlay == TvOverlay.PairApprove) {
                    _navState.value = TvStateLogic.dismissOverlay(_navState.value)
                }
                runCatching { worker.pairStatus() }.onSuccess { _pairStatus.value = it }
                refreshCore()
            } catch (e: Exception) {
                _pairError.value = e.message ?: "Could not approve pairing request."
            } finally {
                _pairBusy.value = false
            }
        }
    }

    fun denyPairing(requestId: String) {
        if (_pairBusy.value) return
        _pairBusy.value = true
        _pairError.value = null
        scope.launch {
            try {
                worker.pairDeny(requestId)
                _notice.value = "Pairing request denied"
                runCatching { worker.pairStatus() }.onSuccess { _pairStatus.value = it }
            } catch (e: Exception) {
                _pairError.value = e.message ?: "Could not deny pairing request."
            } finally {
                _pairBusy.value = false
            }
        }
    }

    private fun localOwnPublishedEntries(): List<Entry> {
        val ownChannel = _status.value?.channel.orEmpty()
        return _entries.value.filter { entry ->
            entry.local && (ownChannel.isEmpty() || entry.source == ownChannel || !entry.key.startsWith("channel:"))
        }
    }

    fun syncFromAccount(unlockVaultKey: String? = null) {
        scope.launch { syncFromAccountInternal(unlockVaultKey) }
    }

    private suspend fun syncFromAccountInternal(unlockVaultKey: String? = null) {
        // After a link that failed, the engine can still answer for the other account.
        val mark = readSavedAccountMark() ?: return
        // The engine picks the account by the seed in its vault, not by the channel that is open.
        val vault = runCatching { worker.vaultStatus() }.getOrNull() ?: return
        if (namesOtherAccount(vault) || savedAccountMark() != mark) return
        remoteAccountSyncCoordinator.syncFromAccount(unlockVaultKey)
    }

    fun setupPassphraseVault(passphrase: String) {
        val clean = passphrase.trim()
        if (clean.length < 6) {
            _vaultError.value = "Use a passphrase of at least 6 characters."
            return
        }
        if (_vaultBusy.value) return
        val mark = savedAccountMark()
        if (mark == null) {
            _vaultError.value = "This TV's account is not open yet. Try again in a moment."
            return
        }
        _vaultBusy.value = true
        _vaultError.value = null
        scope.launch {
            try {
                val res = worker.vaultSetup(
                    JSONObject()
                        .put("passphrase", clean)
                        .put("slotLabel", defaultTvName()),
                )
                check(savedAccountMark() == mark) {
                    "A vault was made with this passphrase, but the account of this TV changed meanwhile. " +
                        "Keep the passphrase: you may need it to unlock the vault."
                }
                sessionVaultKey = res.vmkHex.takeIf { it.isNotBlank() }
                sessionVaultPassphrase = clean
                takeVaultStatus(res.status, ours = true)
                scrubLocalPersonalFiles()
                _notice.value = "Passphrase vault enabled"
                if (_navState.value.overlay == TvOverlay.VaultUnlock) {
                    _navState.value = TvStateLogic.dismissOverlay(_navState.value)
                }
                refreshCore()
            } catch (e: Exception) {
                _vaultError.value = e.message ?: "Could not configure vault."
            } finally {
                _vaultBusy.value = false
            }
        }
    }

    fun unlockPassphraseVault(passphrase: String) {
        if (passphrase.isBlank() || _vaultBusy.value) return
        _vaultBusy.value = true
        _vaultError.value = null
        scope.launch {
            try {
                val mark = readSavedAccountMark()
                val unlocked = worker.vaultUnlock(JSONObject().put("passphrase", passphrase))
                sessionVaultPassphrase = passphrase
                takeVaultStatus(unlocked.status, ours = mark != null && savedAccountMark() == mark)
                vaultOpenForLink = !unlocked.status.locked && _firstRunState.value.resumeLinkAfterVaultUnlock
                if (_navState.value.overlay == TvOverlay.VaultUnlock) {
                    _navState.value = TvStateLogic.dismissOverlay(_navState.value)
                }
                _notice.value = if (_vaultStatus.value.locked && !vaultOpenForLink) {
                    "Unlocked, but this TV's own account is not open yet. The screen stays locked until it is."
                } else {
                    "Vault unlocked"
                }
                refreshCore()
                syncFromAccount()
                loadExternalConfig()
                loopbackApi.listDiscoverCreators().onSuccess { list ->
                    _discoverCreators.value = list
                    syncDiscoverFollowStates(list)
                }
                if (_firstRunState.value.resumeLinkAfterVaultUnlock) {
                    startLinkCandidate()
                }
            } catch (e: Exception) {
                _vaultError.value = e.message ?: "Incorrect passphrase."
            } finally {
                _vaultBusy.value = false
            }
        }
    }

    fun lockVault() {
        sessionVaultKey = null
        sessionVaultPassphrase = null
        scope.launch {
            val mark = savedAccountMark()
            // The pending watched marks reach the sealed file before the vault locks.
            if (_vaultStatus.value.configured) withContext(diskIo) { sealedFurthest.flush() }
            runCatching { worker.vaultLock() }.onSuccess {
                takeVaultStatus(it, ours = mark != null && savedAccountMark() == mark)
                _notice.value = "Vault locked"
                refreshAccountDetailsInternal()
            }.onFailure { err ->
                _notice.value = err.message ?: "Could not lock vault."
            }
        }
    }

    fun renameWriter(writerKey: String, name: String) {
        val clean = name.trim()
        if (clean.isEmpty()) return
        scope.launch {
            runCatching { worker.renameWriter(writerKey, clean) }.onSuccess {
                _notice.value = "Device renamed"
                refreshCore()
            }.onFailure { err ->
                _notice.value = err.message ?: "Could not rename device."
            }
        }
    }

    fun revokeWriter(writerKey: String) {
        scope.launch {
            runCatching { worker.revokeWriter(writerKey) }.onSuccess {
                _notice.value = "Removed. If someone else has this device, they may still get back in."
                refreshCore()
            }.onFailure { err ->
                _notice.value = err.message ?: "Could not remove device."
            }
        }
    }

    fun updateNetworkSettings(
        lanDiscovery: Boolean = _settings.value.lanDiscovery,
        privateRouting: Boolean = _settings.value.privateRouting,
        p2pOnlyMetadata: Boolean = _settings.value.p2pOnlyMetadata,
        cacheMaxGb: Int = _settings.value.cacheMaxGb,
    ) {
        val prev = _settings.value
        val next = prev.copy(
            lanDiscovery = lanDiscovery,
            privateRouting = privateRouting,
            p2pOnlyMetadata = p2pOnlyMetadata,
            cacheMaxGb = cacheMaxGb.coerceIn(1, 500),
        )
        _settings.value = next
        saveSettingsToDisk(next)
        updateLocalMetaConfig()
        val plan = TvStateLogic.planNetworkSettingsUpdate(
            prev = prev,
            next = next,
            hasLinkedStorage = worker.hasLinkedAccountStorage() || linkedStorageDirOrNull() != null,
        )
        scope.launch {
            if (!plan.shouldReopenNode) {
                if (plan.shouldUpdateCacheMax) {
                    runCatching { worker.setCacheMax(next.cacheMaxGb * 1_000_000_000L) }
                }
                var p2pMetaAppliedLive = false
                if (plan.shouldUpdateMetaToggles) {
                    val p2pArg = if (prev.p2pOnlyMetadata != next.p2pOnlyMetadata) next.p2pOnlyMetadata else null
                    val seedArg = if (prev.seedFullMetadata != next.seedFullMetadata) next.seedFullMetadata else null
                    p2pMetaAppliedLive = runCatching {
                        loopbackApi.setMetaToggles(
                            p2pOnlyMetadata = p2pArg,
                            seedFullMetadata = seedArg,
                        )
                    }.isSuccess
                }
                _notice.value = TvStateLogic.networkApplyNotice(
                    hasAccount = plan.hasAccount,
                    vaultLocked = _vaultStatus.value.configured && _vaultStatus.value.locked,
                    prev = prev,
                    next = next,
                    p2pMetaAppliedLive = p2pMetaAppliedLive,
                )
                refreshCore()
                return@launch
            }
            val hadUnlockedVault = _vaultStatus.value.configured && !_vaultStatus.value.locked
            if (plan.shouldSyncAccountPrefs &&
                !_vaultStatus.value.locked &&
                _accountSyncStatus.value.open &&
                _accountSyncStatus.value.writable
            ) {
                runCatching {
                    worker.accountPut(
                        "prefs:network",
                        AccountNetworkPrefs(
                            privateRouting = next.privateRouting,
                            relayThrough = next.relayThrough,
                            bootstrap = next.bootstrap,
                        ).toJson(),
                    )
                }
            }
            runCatching {
                worker.startNodeAndReceiver(
                    settings = next,
                    name = defaultTvName(),
                    openAuth = true,
                    vaultKey = sessionVaultKey,
                    storageDirOverride = linkedStorageDirOrNull(),
                    skipAutoMigrate = shouldSkipAutoMigrate(),
                )
            }.onSuccess { (st, rec) ->
                _status.value = st
                handleApiUrlCandidate(rec.apiUrl ?: st.apiUrl)
                val mark = savedAccountMark()
                var answer = runCatching { worker.vaultStatus() }.getOrNull()
                val reopened = answer ?: _vaultStatus.value
                if (hadUnlockedVault && reopened.configured && reopened.locked) {
                    val savedPass = sessionVaultPassphrase
                    if (!savedPass.isNullOrBlank()) {
                        runCatching { worker.vaultUnlock(JSONObject().put("passphrase", savedPass)) }
                            .onSuccess { unlocked -> answer = unlocked.status }
                    }
                }
                // If null, the refresh below reads the vault status once the node is on the saved account.
                val latestVault = answer ?: _vaultStatus.value
                if (answer != null) takeVaultStatus(latestVault, ours = mark != null && savedAccountMark() == mark)
                val vaultOutcome = TvStateLogic.evaluatePostReopenVault(hadUnlockedVault, latestVault)
                if (vaultOutcome.requiresManualUnlock) {
                    _vaultError.value = null
                    _notice.value = vaultOutcome.notice
                    _navState.value = TvStateLogic.openOverlay(_navState.value, TvOverlay.VaultUnlock)
                } else {
                    _notice.value = TvStateLogic.networkApplyNotice(
                        hasAccount = true,
                        vaultLocked = latestVault.configured && latestVault.locked,
                        prev = prev,
                        next = next,
                        p2pMetaAppliedLive = true,
                    )
                }
                refreshCore()
            }.onFailure { err ->
                _notice.value = err.message ?: "Could not apply network settings."
            }
        }
    }

    fun clearCache() {
        scope.launch {
            runCatching { worker.clearCache() }.onSuccess { (cleared, _) ->
                _notice.value = if (cleared > 0L) "Cache cleared" else "Cache is already empty"
                refreshCore()
            }.onFailure { err ->
                _notice.value = err.message ?: "Could not clear cache."
            }
        }
    }

    /**
     * True only if the open vault is proven to be of the account that this TV saved: the vault names the saved
     * channel, and its status was read since the last account change. Only then may personal data leave the plain
     * files. After a link that broke off, the engine can open the saved channel beside the vault of the other
     * account. No name on either side is no proof. A "no" does not permit new plain data: that needs a TV without
     * a vault.
     */
    private fun ownsVault(tracker: String): Boolean {
        val (vault, mark) = vaultProof ?: return false
        val own = tracker.trim()
        return vault == _vaultStatus.value && vault.configured && own.isNotEmpty() &&
            vault.channelKey.trim().equals(own, ignoreCase = true) && mark == savedAccountMark()
    }

    private fun namesOtherAccount(vault: VaultStatus): Boolean {
        val named = vault.channelKey.trim()
        val own = _settings.value.tracker.trim()
        return named.isNotEmpty() && own.isNotEmpty() && !named.equals(own, ignoreCase = true)
    }

    private fun saveSettingsToDisk(next: Settings) {
        val withoutVault = !_vaultStatus.value.configured
        scope.launch(diskIo) {
            runCatching {
                val clean = next.withoutMnemonic()
                val disk = when {
                    withoutVault -> clean
                    ownsVault(next.tracker) -> clean.forDisk(true)
                    // Not Settings.load(): it takes a file that it cannot read for an empty one.
                    else -> File(castDir, "settings.json").let {
                        val kept = if (it.exists()) Settings.fromJson(JSONObject(it.readText())) else Settings()
                        clean.copy(sources = kept.sources, relayThrough = kept.relayThrough, bootstrap = kept.bootstrap)
                    }
                }
                disk.save(castDir)
            }
        }
    }

    private fun scrubLocalPersonalFiles() {
        val snapshot = _settings.value
        scope.launch(diskIo) {
            if (!ownsVault(snapshot.tracker)) return@launch
            runCatching {
                snapshot.withoutMnemonic().forDisk(true).save(castDir)
                if (watchHistoryFile.exists()) watchHistoryFile.delete()
            }
        }
    }

    private fun loadLocalWatchHistory(): Map<String, WatchProgress> {
        return try {
            if (!watchHistoryFile.isFile) return emptyMap()
            val obj = JSONObject(watchHistoryFile.readText())
            buildMap {
                val keys = obj.keys()
                while (keys.hasNext()) {
                    val k = keys.next()
                    obj.optJSONObject(k)?.let { raw ->
                        runCatching { WatchProgress.from(raw) }.getOrNull()?.let { put(k, it) }
                    }
                }
            }
        } catch (_: Exception) {
            emptyMap()
        }
    }

    private fun saveLocalWatchHistory(history: Map<String, WatchProgress>) {
        val snapshot = history.toMap()
        scope.launch(diskIo) {
            runCatching {
                castDir.mkdirs()
                val out = JSONObject()
                for ((k, v) in snapshot) {
                    out.put(k, v.json())
                }
                val encoded = out.toString()
                val tmp = File(castDir, "watch-history.json.tmp")
                tmp.writeText(encoded)
                if (!tmp.renameTo(watchHistoryFile)) {
                    watchHistoryFile.writeText(encoded)
                    tmp.delete()
                }
            }
        }
    }

    /** Raises the furthest position for [key]; called on every player tick, apart from the timed resume writes. */
    fun recordChapterFurthest(key: String, positionMs: Long) {
        val vault = _vaultStatus.value
        if (vault.locked || key.isBlank() || positionMs <= (_chapterFurthest.value[key] ?: 0L)) return
        val next = LinkedHashMap(_chapterFurthest.value).apply {
            remove(key)
            put(key, positionMs)
            while (size > CHAPTER_FURTHEST_MAX) remove(keys.first())
        }
        _chapterFurthest.value = next
        if (vault.configured) sealedFurthest.raise(key, positionMs) else chapterFurthestDirty = true
    }

    /**
     * Writes the furthest positions to disk: a plain file without a vault (like watch history), and the sealed file
     * while a vault is unlocked. A failed write stays pending for the next call.
     */
    fun persistChapterFurthest() {
        val vault = _vaultStatus.value
        if (plainFurthestHidden && keepsPlainFurthest(vault)) return restorePlainFurthest()
        if (vault.configured) {
            if (!vault.locked) scope.launch(diskIo) { sealedFurthest.flush() }
            return
        }
        if (!chapterFurthestDirty) return
        chapterFurthestDirty = false
        val snapshot = _chapterFurthest.value
        scope.launch(diskIo) {
            val ok = runCatching {
                castDir.mkdirs()
                val out = JSONObject()
                for ((k, v) in snapshot) out.put(k, v)
                val tmp = File(castDir, "chapter-furthest.json.tmp")
                tmp.writeText(out.toString())
                if (!tmp.renameTo(chapterFurthestFile)) {
                    chapterFurthestFile.writeText(out.toString())
                    tmp.delete()
                }
            }.isSuccess
            if (!ok) chapterFurthestDirty = true
        }
    }

    /**
     * Lock writes what is pending, then drops the map from memory. Unlock seals any plaintext file and loads the
     * sealed one; the plaintext file goes only after its own marks are written and read back, so a failure keeps it
     * for the next unlock.
     */
    private fun followVaultForChapterFurthest(vault: VaultStatus) {
        if (keepsPlainFurthest(vault)) {
            if (plainFurthestHidden) restorePlainFurthest()
            return
        }
        if (vault.locked) {
            plainFurthestHidden = true
            sealedFurthestLoad?.cancel()
            sealedFurthestLoad = null
            sealedFurthestLoaded = false
            scope.launch(diskIo) { sealedFurthest.lock() }
            _chapterFurthest.value = emptyMap()
            return
        }
        if (sealedFurthestLoaded || sealedFurthestLoad?.isActive == true) return
        sealedFurthestLoad = scope.launch {
            val inMemory = _chapterFurthest.value
            val loaded = withContext(diskIo) {
                val plain = readPlainFurthest()
                // Not flush(): it also reports success for marks that only wait in memory after an earlier failure.
                if (plain.value.isEmpty() || sealedFurthestFile.save(plain.value, whole = false)) {
                    plain.retire(AtomicFile(chapterFurthestFile))
                }
                val disk = sealedFurthestFile.load()
                sealedFurthestWhole = disk.whole
                sealedFurthest.load(disk.value.orEmpty())
                for ((k, ms) in inMemory) sealedFurthest.raise(k, ms)
                sealedFurthest.flush()
                sealedFurthest.current()
            }
            if (_vaultStatus.value.locked || loaded == null) return@launch
            val merged = LinkedHashMap(SealedFurthest.merge(loaded, _chapterFurthest.value))
            while (merged.size > CHAPTER_FURTHEST_MAX) merged.remove(merged.keys.first())
            _chapterFurthest.value = merged
            sealedFurthestLoaded = true
        }
    }

    /** Without a vault, and beside the open vault of another account, the marks stay in the plain file. */
    private fun keepsPlainFurthest(vault: VaultStatus) =
        !vault.configured || !vault.locked && namesOtherAccount(vault)

    /**
     * Shows the marks of the plain file again after a lock of another account. If the file cannot be read now, the
     * next [persistChapterFurthest] tries again.
     */
    private fun restorePlainFurthest() {
        val mark = savedAccountMark() ?: return
        if (plainFurthestRestore?.isActive == true) return
        plainFurthestRestore = scope.launch {
            val plain = withContext(diskIo) { readPlainFurthest() }
            if (plain.unreadable || savedAccountMark() != mark || !keepsPlainFurthest(_vaultStatus.value)) return@launch
            plainFurthestHidden = false
            _chapterFurthest.value = SealedFurthest.merge(plain.value, _chapterFurthest.value)
            // Marks made while the file was hidden.
            if (chapterFurthestDirty) persistChapterFurthest()
        }
    }

    private fun readPlainFurthest(): PlainRead<Map<String, Long>> =
        PlainRead.of(AtomicFile(chapterFurthestFile), emptyMap()) { text, bad ->
            val obj = JSONObject(text)
            buildMap { obj.keys().forEach { k -> obj.optLong(k).takeIf { it > 0L }?.let { put(k, it) } ?: bad() } }
        }
}
