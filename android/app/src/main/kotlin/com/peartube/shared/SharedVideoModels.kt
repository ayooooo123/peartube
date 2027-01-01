package com.peartube.shared

import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogEpisode
import com.peartube.app.DiscoverItem
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.Entry
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalSearchResult
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.VideoChapter
import com.peartube.app.VideoQualityOption
import com.peartube.app.VideoStoryboard
import com.peartube.app.VideoSubtitleTrack
import com.peartube.app.buildRelatedDiscoverQueueItems
import com.peartube.app.extractImdbId
import com.peartube.app.imdbPosterUrl
import com.peartube.app.normalizeDiscoverUrlKey
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong
import kotlin.random.Random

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
    val discoverCaptions: List<VideoSubtitleTrack> = emptyList(),
    val discoverWatch: DiscoverWatchResult? = null,
) {
    val isDiscoverVideo: Boolean get() = discoverUrl.isNotBlank()
    val hasSearchTarget: Boolean get() = !isDiscoverVideo && (imdbId.isNotBlank() || id.isNotBlank() || title.isNotBlank())

    fun searchCoords(): Triple<String, String, String> {
        val baseTitle = title.replace(Regex("\\s+S\\d{2}E\\d{2}$", RegexOption.IGNORE_CASE), "").trim().ifBlank { title }
        val cleanImdb = imdbId.ifBlank { SharedVideoQueueLogic.normalizeImdb(id) }
        return Triple(baseTitle, cleanImdb, mediaType.ifBlank { if (season != null) "series" else "movie" })
    }
}

data class VideoRecoveryState(
    val active: Boolean = false,
    val statusText: String = "",
    val exhausted: Boolean = false,
    val exhaustedMessage: String = "",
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
    val replacePlaybackSessionId: Long? = null,
    val replaceQueueItem: VideoQueueItem? = null,
) {
    val displayTitle: String
        get() = buildString {
            append(title.ifBlank { imdbId.ifBlank { id.ifBlank { query.ifBlank { "Sources" } } } })
            if (season != null && episode != null) append(" · S%02dE%02d".format(Locale.ROOT, season, episode))
            else if (year != null && year > 0 && !title.contains(year.toString())) append(" ($year)")
        }
}

data class ExternalSearchState(
    val target: ExternalSourcesTarget? = null,
    val busy: Boolean = false,
    val resolvingCandidateId: String? = null,
    val savingCandidateId: String? = null,
    val result: ExternalSearchResult? = null,
    val error: String? = null,
    val stillLooking: Boolean = false,
)

data class CatalogSearchState(
    val query: String = "",
    val busy: Boolean = false,
    val movies: List<CatalogBrowseItem> = emptyList(),
    val series: List<CatalogBrowseItem> = emptyList(),
    val error: String? = null,
    val note: String? = null,
    val externalCandidates: List<ExternalCandidate> = emptyList(),
    val externalBusy: Boolean = false,
    val homeRelayConfigured: Boolean = false,
    val catalogError: String? = null,
) {
    val totalCount: Int get() = movies.size + series.size
    val allItems: List<CatalogBrowseItem> get() = movies + series
}

enum class VideoQueueItemKind { Local, External, DiscoverVideo }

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
    val kind: VideoQueueItemKind = when {
        discoverUrl.isNotBlank() -> VideoQueueItemKind.DiscoverVideo
        entry != null && entry.sourceKind != "external" -> VideoQueueItemKind.Local
        else -> VideoQueueItemKind.External
    },
    val externalId: String = id,
    val showTitle: String = "",
    val query: String = "",
    val preferExternal: Boolean = false,
    val queueItemId: String = SharedVideoQueueLogic.nextQueueItemId(),
) {
    val isDiscoverVideo: Boolean get() = kind == VideoQueueItemKind.DiscoverVideo || discoverUrl.isNotBlank()
    val isExternal: Boolean get() = entry == null || entry.sourceKind == "external"
    val episodeCode: String? get() = if (season != null && episode != null) "S%02dE%02d".format(Locale.ROOT, season, episode) else null
    val queueKey: String
        get() = discoverUrl.takeIf { it.isNotBlank() }?.let { "discover:${normalizeDiscoverUrlKey(it)}" }
            ?: entry?.key?.takeIf { it.isNotBlank() }
            ?: id.ifBlank { externalId }.takeIf { it.isNotBlank() }
            ?: "${imdbId.ifBlank { mediaType }}:${season ?: 0}:${episode ?: 0}:$title"
    val prewarmDedupeKey: String
        get() = when (kind) {
            VideoQueueItemKind.Local -> "local:${entry?.key.orEmpty()}"
            VideoQueueItemKind.External -> {
                val canonical = SharedVideoQueueLogic.buildCanonicalExternalId(externalId.ifBlank { id }, imdbId, season, episode)
                "ext:${if (preferExternal) "1:" else "0:"}${canonical.ifBlank { "$mediaType:$title:$season:$episode" }}"
            }
            VideoQueueItemKind.DiscoverVideo -> "discover:${normalizeDiscoverUrlKey(discoverUrl)}"
        }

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
            return VideoQueueItem(
                entry = entry, id = entry.id, imdbId = resolvedImdb, mediaType = mediaType,
                title = displayTitle, subtitle = displaySubtitle, year = entry.year?.take(4)?.toIntOrNull(),
                season = entry.season, episode = entry.episode,
                posterUrl = posterUrl.ifBlank { imdbPosterUrl(resolvedImdb.takeIf { it.isNotBlank() }).orEmpty() },
                kind = VideoQueueItemKind.Local, externalId = entry.id,
                showTitle = showTitle.ifBlank { entry.baseTitle.ifBlank { entry.title } },
            )
        }

        fun fromLibraryEntry(entry: Entry, titleOverride: String? = null, subtitle: String = ""): VideoQueueItem {
            val displayTitle = titleOverride?.takeIf { it.isNotBlank() }
                ?: if (entry.isEpisode) {
                    val base = entry.baseTitle.ifBlank { entry.title }
                    if (base.contains(entry.episodeLabel, ignoreCase = true)) base else "$base · ${entry.episodeLabel}"
                } else {
                    entry.title
                }
            val effectiveSub = subtitle.ifBlank {
                if (entry.isEpisode) entry.episodeLabel else listOfNotNull(entry.year, "Library").joinToString(" · ")
            }
            return VideoQueueItem(
                entry = entry, id = entry.id, imdbId = extractImdbId(entry.id).orEmpty(),
                mediaType = if (entry.isEpisode) "series" else "movie", title = displayTitle, subtitle = effectiveSub,
                year = entry.year?.toIntOrNull(), season = entry.season, episode = entry.episode,
                kind = VideoQueueItemKind.Local, externalId = entry.id, showTitle = entry.baseTitle.ifBlank { entry.title },
            )
        }

        fun fromCatalogEpisode(
            imdbId: String,
            showTitle: String,
            year: Int? = null,
            ep: CatalogEpisode,
            posterUrl: String = "",
            localEntry: Entry? = null,
        ): VideoQueueItem {
            val code = ep.codeLabel
            val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
            val canonicalId = SharedVideoQueueLogic.buildCanonicalExternalId(ep.id, cleanImdb, ep.season, ep.episode)
            val epSub = ep.title.trim().takeIf {
                it.isNotEmpty() && !it.equals(code, ignoreCase = true) && !it.equals("Episode ${ep.episode}", ignoreCase = true)
            }.orEmpty()
            val playableLocal = localEntry?.takeIf { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) }
            val fallbackSub = if (playableLocal != null || ep.inLibrary) "$code · Library" else code
            return VideoQueueItem(
                entry = playableLocal, id = canonicalId.ifBlank { playableLocal?.id.orEmpty() },
                imdbId = cleanImdb, mediaType = "series", title = "${showTitle.ifBlank { cleanImdb }} · $code",
                subtitle = epSub.ifBlank { fallbackSub }, year = year, season = ep.season, episode = ep.episode,
                posterUrl = ep.thumbnail.ifBlank { posterUrl },
                kind = if (playableLocal != null) VideoQueueItemKind.Local else VideoQueueItemKind.External,
                externalId = canonicalId, showTitle = showTitle.ifBlank { cleanImdb },
            )
        }

        fun fromCatalogMovie(
            imdbId: String,
            title: String,
            year: Int? = null,
            posterUrl: String = "",
            id: String = "",
            localEntry: Entry? = null,
        ): VideoQueueItem {
            if (localEntry != null && isPlayableEntryTarget(localEntry.key, localEntry.streamUrl, localEntry.locked, localEntry.sourceKind)) {
                return fromLibraryEntry(localEntry, titleOverride = title, subtitle = listOfNotNull(year?.toString(), "Library").joinToString(" · "))
            }
            val cleanImdb = imdbId.trim().removePrefix("imdb:").substringBefore(':').trim()
            val canonicalId = SharedVideoQueueLogic.buildCanonicalExternalId(id, cleanImdb, null, null)
            return VideoQueueItem(
                entry = null, id = canonicalId, imdbId = cleanImdb, mediaType = "movie",
                title = title.ifBlank { cleanImdb.ifBlank { "Movie" } },
                subtitle = listOfNotNull(year?.takeIf { it > 0 }?.toString(), "Movie").joinToString(" · "),
                year = year, posterUrl = posterUrl, kind = VideoQueueItemKind.External,
                externalId = canonicalId, showTitle = title.ifBlank { cleanImdb },
            )
        }

        fun discoverQueueItem(
            title: String,
            creator: String,
            source: String,
            externalId: String,
            url: String,
            thumbnail: String = "",
            sourceLabel: String = SharedVideoQueueLogic.defaultSourceLabel(source),
        ): VideoQueueItem = VideoQueueItem(
            entry = null, id = externalId, mediaType = "video", title = title,
            subtitle = listOfNotNull(creator.takeIf { it.isNotBlank() }, sourceLabel.takeIf { it.isNotBlank() }).joinToString(" · "),
            posterUrl = thumbnail, discoverUrl = url.trim(), discoverSource = source.trim().lowercase(Locale.ROOT),
            discoverCreator = creator, discoverThumbnail = thumbnail, kind = VideoQueueItemKind.DiscoverVideo,
            externalId = externalId, showTitle = creator,
        )

        fun fromDiscoverWatch(watch: DiscoverWatchResult, sourceLabel: String = SharedVideoQueueLogic.defaultSourceLabel(watch.source)): VideoQueueItem =
            discoverQueueItem(watch.title.ifBlank { "Video" }, watch.creator.displayName, watch.source, watch.acquireId.ifBlank { watch.id }.ifBlank { watch.webpageUrl }, watch.webpageUrl, watch.thumbnail, sourceLabel)

        fun fromDiscoverItem(item: DiscoverItem, sourceLabel: String = SharedVideoQueueLogic.defaultSourceLabel(item.source)): VideoQueueItem =
            discoverQueueItem(item.title.ifBlank { item.url }, item.creatorName, item.source, item.acquireId.ifBlank { item.id }.ifBlank { item.url }, item.url, item.thumbnail, sourceLabel)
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
    val hasNext: Boolean get() = nextItem != null
    val upcomingItems: List<VideoQueueItem>
        get() = when {
            currentIndex in items.indices && currentIndex + 1 < items.size -> items.subList(currentIndex + 1, items.size)
            currentIndex < 0 -> items
            else -> emptyList()
        }
    val upNextCount: Int get() = if (currentIndex >= 0) (items.size - currentIndex - 1).coerceAtLeast(0) else 0
    val remainingCount: Int get() = upcomingItems.size
    val isActive: Boolean get() = currentIndex in items.indices
    val hasQueue: Boolean get() = isActive
}

/** Pure JVM-testable video queue, episode-parsing, and external ID logic shared between phone and TV. */
object SharedVideoQueueLogic {
    private val queueItemCounter = AtomicLong(1L)
    private val seasonEpisodePattern = Regex("""(?i)\bS(\d{1,2})\s*E(\d{1,3})\b|\b(\d{1,2})x(\d{1,3})\b""")
    private val trailingEpisodeSuffix = Regex("""(?i)\s*(?:[·\-]\s*)?(?:S\d{1,2}\s*E\d{1,3}|\d{1,2}x\d{1,3})\b.*$""")

    fun nextQueueItemId(): String = "vq-${queueItemCounter.getAndIncrement()}"
    fun defaultSourceLabel(source: String): String = source.trim().replaceFirstChar { it.uppercaseChar() }.ifBlank { "Video" }
    fun normalizeImdb(raw: String): String =
        raw.trim().removePrefix("imdb:").substringBefore(':').trim().lowercase(Locale.ROOT)
            .takeIf { it.startsWith("tt") && it.length > 2 }.orEmpty()

    fun parseSeasonEpisodeFromTitle(text: String): Pair<Int, Int>? {
        val m = seasonEpisodePattern.find(text) ?: return null
        val s = (m.groupValues[1].ifEmpty { m.groupValues[3] }).toIntOrNull() ?: return null
        val e = (m.groupValues[2].ifEmpty { m.groupValues[4] }).toIntOrNull() ?: return null
        return if (s < 0 || e <= 0) null else s to e
    }

    fun stripEpisodeSuffix(title: String): String = title.replace(trailingEpisodeSuffix, "").trim().ifBlank { title.trim() }

    fun buildCanonicalExternalId(id: String, imdbId: String, season: Int?, episode: Int?): String {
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

    fun resolveLoopbackStreamUrl(baseApiUrl: String, rawStreamUrl: String): String {
        val raw = rawStreamUrl.trim()
        if (raw.isEmpty()) return ""
        if (raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)) return raw
        val base = baseApiUrl.trim().trimEnd('/')
        if (base.isEmpty()) return ""
        return "$base${if (raw.startsWith("/")) raw else "/$raw"}"
    }

    fun sortLibraryEpisodes(tile: LibraryTile, startSeason: Int? = null): List<Entry> {
        val playable = tile.items.map { it.entry }.filter { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) }.distinctBy { it.key }
        val regular = playable.filter { (it.season ?: 1) > 0 }
        val pool = if ((startSeason == null || startSeason > 0) && regular.isNotEmpty()) regular else playable
        return pool.sortedWith(compareBy<Entry>({ it.season ?: Int.MAX_VALUE }, { it.episode ?: Int.MAX_VALUE }, { it.title.lowercase(Locale.ROOT) }))
    }

    fun sortCatalogEpisodes(episodes: List<CatalogEpisode>, startSeason: Int? = null): List<CatalogEpisode> {
        val regular = episodes.filter { it.season > 0 }
        val pool = if ((startSeason == null || startSeason > 0) && regular.isNotEmpty()) regular else episodes
        return pool.sortedWith(compareBy<CatalogEpisode>({ it.season }, { it.episode }, { it.id }))
    }

    fun buildLibrarySeriesQueue(tile: LibraryTile, startSeason: Int? = null, tvStyle: Boolean = false): List<VideoQueueItem> =
        sortLibraryEpisodes(tile, startSeason).map { ep ->
            if (tvStyle) {
                val label = if (ep.isEpisode) "${tile.title} · ${ep.episodeLabel}" else ep.title
                VideoQueueItem.fromLibraryEntry(ep, titleOverride = label, subtitle = if (ep.isEpisode) "${ep.episodeLabel} · Library" else "Library")
            } else {
                VideoQueueItem.fromEntry(ep, showTitle = tile.title, imdbId = tile.imdb.orEmpty())
            }
        }

    fun buildCatalogSeriesQueue(
        imdbId: String,
        showTitle: String,
        year: Int? = null,
        episodes: List<CatalogEpisode>,
        localTile: LibraryTile? = null,
        startSeason: Int? = null,
        posterUrl: String = "",
    ): List<VideoQueueItem> {
        val localBySe = localTile?.items?.map { it.entry }
            ?.filter { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) && it.season != null && it.episode != null }
            ?.associateBy { (it.season ?: -1) to (it.episode ?: -1) }.orEmpty()
        return sortCatalogEpisodes(episodes, startSeason).map { ep ->
            VideoQueueItem.fromCatalogEpisode(imdbId, showTitle, year, ep, posterUrl, localBySe[ep.season to ep.episode])
        }
    }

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
        val cleanImdb = normalizeImdb(imdbId)
        val cleanShow = stripEpisodeSuffix(showTitle).ifBlank { cleanImdb }
        val nextEpNum = episode + 1
        val curCode = "S%02dE%02d".format(Locale.ROOT, season, episode)
        val nextCode = "S%02dE%02d".format(Locale.ROOT, season, nextEpNum)
        val localNext = localTile?.items?.map { it.entry }
            ?.firstOrNull { isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) && it.season == season && it.episode == nextEpNum }
        if (cleanImdb.isEmpty() && localNext == null && cleanShow.isBlank()) return emptyList()
        fun makeEpItem(epNum: Int, code: String, local: Entry?): VideoQueueItem =
            if (local != null) VideoQueueItem.fromEntry(local, showTitle = cleanShow, subtitle = "$code · Library", imdbId = cleanImdb)
            else buildCanonicalExternalId("", cleanImdb, season, epNum).let { cid ->
                VideoQueueItem(
                    entry = null, id = cid, imdbId = cleanImdb, mediaType = "series", title = "$cleanShow · $code",
                    subtitle = code, year = year, season = season, episode = epNum, kind = VideoQueueItemKind.External,
                    externalId = cid, showTitle = cleanShow, query = if (cleanImdb.isEmpty()) "$cleanShow $code" else "",
                )
            }
        val playableCur = currentEntry?.takeIf { it.local && isPlayableEntryTarget(it.key, it.streamUrl, it.locked, it.sourceKind) }
        return listOf(makeEpItem(episode, curCode, playableCur), makeEpItem(nextEpNum, nextCode, localNext))
    }

    fun findLocalSeriesTile(videos: List<LibraryTile>, imdbId: String, showTitle: String): LibraryTile? {
        val cleanImdb = normalizeImdb(imdbId)
        if (cleanImdb.isNotEmpty()) {
            videos.firstOrNull { !it.imdb.isNullOrBlank() && normalizeImdb(it.imdb) == cleanImdb }?.let { return it }
        }
        val cleanTitle = stripEpisodeSuffix(showTitle).trim()
        if (cleanTitle.isEmpty()) return null
        return videos.firstOrNull { it.kind == LibraryKind.Series && it.title.equals(cleanTitle, ignoreCase = true) }
    }

    fun isRealCatalogSeriesFinale(queue: VideoQueueState, imdbId: String, season: Int, episode: Int): Boolean {
        if (!queue.isActive || queue.hasNext || queue.items.size <= 2) return false
        if (queue.items.none { it.kind == VideoQueueItemKind.External || (it.entry == null && !it.isDiscoverVideo) }) return false
        val cur = queue.currentItem ?: return false
        if (cur.season != season || cur.episode != episode) return false
        val cleanImdb = normalizeImdb(imdbId)
        if (cleanImdb.isEmpty()) return true
        val curImdb = normalizeImdb(cur.imdbId.ifBlank { cur.externalId.ifBlank { cur.id.ifBlank { cur.entry?.id.orEmpty() } } })
        return curImdb == cleanImdb
    }

    fun canUpgradeQueueWithCatalogSeries(curQueue: VideoQueueState, imdbId: String, fullQueueSize: Int): Boolean {
        if (!curQueue.isActive) return true
        if (curQueue.shuffleMode) return false
        val cleanImdb = normalizeImdb(imdbId)
        if (cleanImdb.isEmpty()) return false
        val sameSeries = curQueue.items.isNotEmpty() && curQueue.items.all { item ->
            normalizeImdb(item.imdbId).ifBlank { normalizeImdb(item.externalId) }
                .ifBlank { normalizeImdb(item.id) }.ifBlank { normalizeImdb(item.entry?.id.orEmpty()) } == cleanImdb
        }
        return sameSeries && (curQueue.items.size <= 2 || fullQueueSize > curQueue.items.size)
    }

    /** Computes a fallback 2-item or local-library series queue when the current queue has no next item. */
    fun seedFallbackNextEpisodeState(
        curQueue: VideoQueueState,
        imdbId: String,
        showTitle: String,
        year: Int?,
        season: Int,
        episode: Int,
        currentEntry: Entry? = null,
        localTile: LibraryTile? = null,
        tvStyle: Boolean = false,
    ): VideoQueueState? {
        if (curQueue.hasNext || isRealCatalogSeriesFinale(curQueue, imdbId, season, episode)) return null
        if (localTile != null) {
            val libItems = buildLibrarySeriesQueue(localTile, startSeason = season, tvStyle = tvStyle)
            val libIdx = libItems.indexOfFirst { it.season == season && it.episode == episode }
            if (libIdx >= 0 && libIdx + 1 < libItems.size) {
                return start(libItems, startIndex = libIdx, shuffle = false, label = localTile.title.ifBlank { showTitle })
            }
        }
        val fallback = buildFallbackNextEpisodeQueue(imdbId, showTitle, year, season, episode, currentEntry, localTile)
        return if (fallback.size > 1) {
            start(fallback, startIndex = 0, shuffle = false, label = stripEpisodeSuffix(showTitle).ifBlank { showTitle })
        } else {
            null
        }
    }

    fun start(items: List<VideoQueueItem>, startIndex: Int = 0, shuffle: Boolean = false, label: String = "", random: Random = Random.Default): VideoQueueState {
        if (items.isEmpty()) return VideoQueueState()
        val ordered = if (shuffle) {
            if (startIndex in 1 until items.size) listOf(items[startIndex]) + items.filterIndexed { i, _ -> i != startIndex }.shuffled(random)
            else items.shuffled(random)
        } else {
            items
        }
        return VideoQueueState(ordered, if (shuffle) 0 else startIndex.coerceIn(0, ordered.lastIndex), shuffle, label.trim())
    }

    fun enqueue(
        state: VideoQueueState,
        item: VideoQueueItem,
        playNext: Boolean = false,
        activePlayingItem: VideoQueueItem? = null,
        startWhenIdle: Boolean = true,
    ): Pair<VideoQueueState, Boolean> {
        if (state.isActive) {
            val next = state.items.toMutableList()
            if (playNext) next.add((state.currentIndex + 1).coerceIn(0, next.size), item) else next.add(item)
            return state.copy(items = next) to false
        }
        if (activePlayingItem != null) {
            return VideoQueueState(listOf(activePlayingItem, item), 0, false, state.sourceLabel.ifBlank { if (startWhenIdle) activePlayingItem.title else "Up Next" }) to false
        }
        if (startWhenIdle) return VideoQueueState(listOf(item), 0, false, item.title) to true
        val next = state.items.toMutableList().apply { if (playNext) add(0, item) else add(item) }
        return state.copy(items = next, currentIndex = -1, sourceLabel = state.sourceLabel.ifBlank { "Up Next" }) to false
    }

    fun advanceOrNull(state: VideoQueueState): VideoQueueState? = if (state.hasNext) state.copy(currentIndex = state.currentIndex + 1) else null
    fun advanceOrKeep(state: VideoQueueState): VideoQueueState {
        if (state.items.isEmpty()) return state
        val nextIdx = if (state.currentIndex < 0) 0 else state.currentIndex + 1
        return if (nextIdx in state.items.indices) state.copy(currentIndex = nextIdx) else state
    }
    fun jumpOrNull(state: VideoQueueState, index: Int): VideoQueueState? = if (index in state.items.indices) state.copy(currentIndex = index) else null

    fun remove(state: VideoQueueState, index: Int): VideoQueueState {
        if (index !in state.items.indices || (state.isActive && index == state.currentIndex)) return state
        val updated = state.items.toMutableList().apply { removeAt(index) }
        if (updated.isEmpty()) return VideoQueueState()
        val nextIdx = when {
            !state.isActive -> -1
            index < state.currentIndex -> state.currentIndex - 1
            else -> state.currentIndex
        }
        return state.copy(items = updated, currentIndex = nextIdx)
    }

    fun shuffleUpcoming(state: VideoQueueState, random: Random = Random.Default): VideoQueueState {
        if (state.isActive) {
            val splitAt = state.currentIndex + 1
            if (splitAt >= state.items.size - 1) return state
            return state.copy(items = state.items.take(splitAt) + state.items.drop(splitAt).shuffled(random), shuffleMode = true)
        }
        return if (state.items.size < 2) state else state.copy(items = state.items.shuffled(random), shuffleMode = true)
    }

    fun clearUpcoming(state: VideoQueueState, resetShuffle: Boolean = false): VideoQueueState {
        if (!state.isActive) return VideoQueueState()
        val keep = if (resetShuffle) listOfNotNull(state.currentItem) else state.items.take(state.currentIndex + 1)
        return state.copy(items = keep, currentIndex = if (resetShuffle) 0 else state.currentIndex, shuffleMode = if (resetShuffle) false else state.shuffleMode)
    }

    fun buildDiscoverQueue(watch: DiscoverWatchResult, watchedUrls: Set<String>, maxItems: Int = 20, sourceLabel: (String) -> String = ::defaultSourceLabel): VideoQueueState {
        val related = buildRelatedDiscoverQueueItems(watch.related, watch.webpageUrl, watchedUrls, maxItems = maxItems)
        if (related.isEmpty()) return VideoQueueState()
        val items = listOf(VideoQueueItem.fromDiscoverWatch(watch, sourceLabel(watch.source))) +
            related.map { VideoQueueItem.fromDiscoverItem(it, sourceLabel(it.source)) }
        return start(items, 0, false, watch.creator.displayName.ifBlank { sourceLabel(watch.source).ifBlank { "Up Next" } })
    }

    fun appendDiscoverRelated(state: VideoQueueState, watch: DiscoverWatchResult, watchedUrls: Set<String>, maxTotal: Int = 50, sourceLabel: (String) -> String = ::defaultSourceLabel): VideoQueueState {
        if (!state.isActive) return buildDiscoverQueue(watch, watchedUrls, sourceLabel = sourceLabel)
        val budget = (maxTotal - state.items.size).coerceAtLeast(0)
        if (budget <= 0) return state
        val existing = state.items.mapNotNull { it.discoverUrl.takeIf { u -> u.isNotBlank() } }.toSet()
        val additions = buildRelatedDiscoverQueueItems(watch.related, watch.webpageUrl, watchedUrls, existingUrls = existing, maxItems = budget)
        return if (additions.isEmpty()) state else state.copy(items = state.items + additions.map { VideoQueueItem.fromDiscoverItem(it, sourceLabel(it.source)) })
    }
}
