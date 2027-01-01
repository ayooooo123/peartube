package com.peartube.app.ui

import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CinemaDiscoverData
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.VideoResumeInfo
import com.peartube.app.WatchFacts
import com.peartube.app.WatchFilter
import com.peartube.app.WatchHomeFilter
import com.peartube.app.WatchProgress
import com.peartube.app.addedOrder
import com.peartube.app.findStartedVideos
import com.peartube.app.savedTitle
import com.peartube.app.sortTitleKey
import com.peartube.app.watchFacts
import com.peartube.app.watchedTitle
import com.peartube.shared.CatalogShelf
import com.peartube.shared.RecentWatchEntry
import java.util.Locale

internal fun watchFacts(item: RecentWatchEntry, saved: Boolean): WatchFacts = WatchFacts(
    kind = when {
        item.kind == "external_video" || item.mediaType.equals("clip", ignoreCase = true) -> LibraryKind.Clip
        item.mediaType.equals("series", ignoreCase = true) || item.season != null -> LibraryKind.Series
        item.mediaType.equals("movie", ignoreCase = true) -> LibraryKind.Movie
        else -> null
    },
    saved = saved,
    genres = item.genres.ifEmpty { null },
)

// Catalog flags can disagree with this device. Use the library's saved IDs for every shelf.
internal fun savedTitleIds(videos: List<LibraryTile>): Set<String> = videos.mapNotNullTo(HashSet()) {
    if ((it.kind == LibraryKind.Movie || it.kind == LibraryKind.Series) && savedTitle(it)) {
        it.key.substringAfter(':')
    } else null
}

internal fun watchFacts(item: CatalogBrowseItem, savedIds: Set<String>, genre: String? = null): WatchFacts = WatchFacts(
    kind = if (item.isSeries) LibraryKind.Series else LibraryKind.Movie,
    saved = item.imdbId.isNotBlank() && item.imdbId in savedIds,
    genres = (if (genre == null) item.genres else item.genres + genre).ifEmpty { null },
)

internal fun watchFacts(item: CinemaDiscoverItem, savedIds: Set<String>): WatchFacts = WatchFacts(
    kind = if (item.kind.equals("series", ignoreCase = true)) LibraryKind.Series else LibraryKind.Movie,
    saved = item.imdbId.isNotBlank() && item.imdbId in savedIds,
    genres = item.genres.ifEmpty { null },
)

internal data class WatchHomeView(
    val started: List<VideoResumeInfo>,
    val featured: LibraryTile?,
    val editorial: CinemaDiscoverItem?,
    val movies: List<LibraryTile>,
    val series: List<LibraryTile>,
    val clips: List<LibraryTile>,
    val recent: List<RecentWatchEntry>,
    val becauseYouWatched: List<CatalogShelf>,
    val shelves: List<CatalogShelf>,
    val trending: List<CinemaDiscoverItem>,
    val popular: List<CinemaDiscoverItem>,
    val loading: Boolean,
    val genreGrid: List<CatalogBrowseItem>,
    val genreLoading: Boolean,
) {
    val isEmpty: Boolean
        get() = started.isEmpty() && featured == null && editorial == null &&
            movies.isEmpty() && series.isEmpty() && clips.isEmpty() && recent.isEmpty() &&
            becauseYouWatched.isEmpty() && shelves.isEmpty() && trending.isEmpty() && popular.isEmpty() &&
            !loading && genreGrid.isEmpty() && !genreLoading
}

internal fun watchHomeView(
    filter: WatchHomeFilter,
    videos: List<LibraryTile>,
    history: Map<String, WatchProgress>,
    recent: List<RecentWatchEntry>,
    becauseYouWatched: List<CatalogShelf>,
    homeShelves: List<CatalogShelf>,
    movieShelves: List<CatalogShelf>,
    seriesShelves: List<CatalogShelf>,
    cinema: CinemaDiscoverData?,
    cinemaLoading: Boolean,
    privateRouting: Boolean,
    genreItems: List<CatalogBrowseItem>,
    genreBusy: Boolean,
): WatchHomeView {
    val titles = watchHomeTitles(filter, videos)
    val started = findStartedVideos(titles, history)
    val featured = if (started.isEmpty()) {
        titles.firstOrNull { it.allSaved } ?: titles.firstOrNull { it.saved > 0 } ?: titles.firstOrNull()
    } else {
        null
    }
    val startedKeys = started.mapTo(HashSet()) { it.entry.key }
    val savedKeys = HashSet<String>()
    for (tile in videos) {
        if (savedTitle(tile)) tile.items.mapTo(savedKeys) { it.entry.key }
    }
    val savedIds = savedTitleIds(videos)
    fun kept(shelf: CatalogShelf): CatalogShelf? {
        val items = shelf.items.filter { filter.shows(watchFacts(it, savedIds)) }
        return if (items.isEmpty()) null else shelf.copy(items = items)
    }
    val shelves = when (filter.kind) {
        WatchFilter.Movies -> movieShelves
        WatchFilter.Series -> seriesShelves
        else -> homeShelves
    }.mapNotNull(::kept)
    val showFallback = !privateRouting && shelves.isEmpty()
    val trending = if (showFallback) cinema?.movies.orEmpty().filter { filter.shows(watchFacts(it, savedIds)) } else emptyList()
    val popular = if (showFallback) cinema?.series.orEmpty().filter { filter.shows(watchFacts(it, savedIds)) } else emptyList()
    // Saved online titles can still arrive while the catalog loads.
    val onlineTitlesPass = listOf(LibraryKind.Movie, LibraryKind.Series).any { filter.shows(WatchFacts(it, saved = true, genres = null)) }
    val genreGrid = if (filter.genre.isEmpty()) emptyList() else genreItems.filter { filter.shows(watchFacts(it, savedIds, filter.genre)) }
    return WatchHomeView(
        started = started,
        featured = featured,
        editorial = if (titles.isEmpty()) {
            shelves.firstOrNull()?.items?.firstOrNull()?.toCinemaDiscoverItem() ?: trending.firstOrNull() ?: popular.firstOrNull()
        } else {
            null
        },
        movies = titles.filter { it.kind == LibraryKind.Movie },
        series = titles.filter { it.kind == LibraryKind.Series },
        clips = titles.filter { it.kind == LibraryKind.Clip },
        recent = recent.asSequence().filter { entry ->
            (entry.kind != "library" || entry.entryKey.isBlank() || entry.entryKey !in startedKeys) &&
                filter.shows(
                    watchFacts(
                        entry,
                        saved = (entry.kind == "library" && entry.entryKey in savedKeys) ||
                            (entry.imdbId.isNotBlank() && entry.imdbId.trim() in savedIds),
                    ),
                )
        }.take(16).toList(),
        becauseYouWatched = becauseYouWatched.asSequence().mapNotNull(::kept).take(3).toList(),
        shelves = shelves,
        trending = trending,
        popular = popular,
        loading = showFallback && cinemaLoading && onlineTitlesPass && trending.isEmpty() && popular.isEmpty(),
        genreGrid = genreGrid,
        genreLoading = filter.genre.isNotEmpty() && genreBusy && genreItems.isEmpty(),
    )
}

internal fun watchHomeTitles(filter: WatchHomeFilter, videos: List<LibraryTile>): List<LibraryTile> =
    videos.filter { filter.shows(watchFacts(it)) }

internal enum class WatchSeeAllSort(val label: String) {
    RecentlyAdded("Recently added"),
    AToZ("A to Z"),
    Year("Year"),
    NotWatched("Not watched"),
}

internal fun watchSeeAllTitles(
    filter: WatchHomeFilter,
    kind: LibraryKind,
    videos: List<LibraryTile>,
    history: Map<String, WatchProgress>,
    entryOrder: Map<String, Int>,
    sort: WatchSeeAllSort,
): List<LibraryTile> {
    val titles = videos.filter { it.kind == kind && filter.shows(watchFacts(it)) }
    val aToZ = compareBy<LibraryTile>({ sortTitleKey(it.title) }, { it.title.lowercase(Locale.ROOT) })
    return when (sort) {
        WatchSeeAllSort.RecentlyAdded -> titles.sortedWith(compareByDescending<LibraryTile> { addedOrder(it, entryOrder) }.then(aToZ))
        WatchSeeAllSort.AToZ -> titles.sortedWith(aToZ)
        WatchSeeAllSort.Year -> titles.sortedWith(
            compareBy<LibraryTile> { it.year?.take(4)?.toIntOrNull() == null }
                .thenByDescending { it.year?.take(4)?.toIntOrNull() ?: 0 }
                .then(aToZ),
        )
        WatchSeeAllSort.NotWatched -> titles.filterNot { watchedTitle(it, history) }.sortedWith(aToZ)
    }
}
