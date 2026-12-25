package com.peartube.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.asPaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items as gridItems
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.testTag
import com.peartube.app.CinemaDiscoverData
import com.peartube.app.WatchFacts
import com.peartube.app.WatchHomeFilter
import com.peartube.app.addedOrder
import com.peartube.app.entryOrderOf
import com.peartube.app.watchFacts
import com.peartube.app.savedTitle
import com.peartube.app.watchedTitle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import com.peartube.app.AppModel
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogEpisode
import com.peartube.app.CatalogTitleDetail
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.CinemaEpisodeMeta
import com.peartube.app.CinemaTitleMeta
import com.peartube.app.CreatorSuggestion
import com.peartube.app.CreatorsFeedBundle
import com.peartube.app.CreatorsFeedFilter
import com.peartube.app.FollowedChannel
import com.peartube.app.FollowsLoad
import com.peartube.app.followsLoad
import com.peartube.app.CreatorsShelfLogic
import com.peartube.app.CreatorsVideoShelf
import com.peartube.app.DiscoverCreator
import com.peartube.app.DiscoverItem
import com.peartube.app.DownloadProgress
import com.peartube.app.Entry
import com.peartube.app.EntryMediaInfo
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.PeekTarget
import com.peartube.app.Screen
import com.peartube.app.VideoQueueItem
import com.peartube.app.VideoResumeInfo
import com.peartube.app.WatchFilter
import com.peartube.app.WatchProgress
import com.peartube.app.findStartedVideos
import com.peartube.app.formatDurationWords
import com.peartube.app.formatTimeLeft
import com.peartube.app.getCatalogTitle
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbHeroBackdropUrl
import com.peartube.app.imdbLogoUrl
import com.peartube.app.imdbPosterUrl
import com.peartube.app.resolveCinemaHeroImageCandidates
import com.peartube.app.indexLetter
import com.peartube.app.downloadingLabel
import com.peartube.app.isDownloading
import com.peartube.app.isSaved
import com.peartube.app.isStreamableLibraryEntry
import com.peartube.app.nextEpisodeForSeries
import com.peartube.app.normalizeDiscoverUrlKey
import com.peartube.app.pickSurpriseVideo
import com.peartube.app.plural
import com.peartube.app.effectiveLoopbackApiUrl
import com.peartube.app.primaryEntryForVideo
import com.peartube.app.resolveRecentWatchImageCandidates
import com.peartube.app.sortTitleKey
import com.peartube.app.tileFactsLine
import com.peartube.app.tileStateLabel
import com.peartube.shared.CatalogShelf
import com.peartube.shared.CatalogShelfLogic
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import com.peartube.shared.clock
import com.peartube.shared.formatBytes
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch
import java.util.Calendar
import java.util.Locale

/** A library title's kind in one word, as Watch writes it: Film · Show · Video. */
internal fun watchKindWord(kind: LibraryKind): String = when (kind) {
    LibraryKind.Movie -> "Film"
    LibraryKind.Series -> "Show"
    LibraryKind.Clip -> "Video"
    LibraryKind.Album -> "Album"
}

/** The kind tag over a title page's name: FILM · SHOW · VIDEO. */
@Composable
internal fun WatchKindPill(word: String) {
    Text(
        text = word.uppercase(Locale.ROOT),
        color = Accent,
        fontSize = 11.sp,
        fontWeight = FontWeight.Bold,
        letterSpacing = 1.2.sp,
        modifier = Modifier
            .clip(PillShape)
            .background(Accent.copy(alpha = 0.16f))
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

internal fun Entry.isSwarmVideo(): Boolean = !locked && size > 0 && isStreamableLibraryEntry(this) &&
    when (sourceKind.lowercase(Locale.ROOT)) {
        "channel", "watch", "peartube-library", "peartube-global" -> true
        "" -> !key.startsWith("ext:") && !key.startsWith("disc:") && !key.startsWith("seed-")
        else -> false
    }

private fun titleRipeness(tile: LibraryTile): Ripeness? {
    if (tile.kind == LibraryKind.Album) return null
    if (tile.kind != LibraryKind.Series) {
        return tile.items.firstOrNull()?.entry?.takeIf { it.isSwarmVideo() }?.let { ripenessOf(it) }
    }
    // Catalog items are ordered by season, episode, then saved and largest version first.
    // Never omit an unsupported episode: that could make a partial show read as Here.
    val episodes = ArrayList<Entry>(tile.items.size)
    for ((index, item) in tile.items.withIndex()) {
        if (index > 0 && item.season != null && item.episode != null) {
            val previous = tile.items[index - 1]
            if (previous.season == item.season && previous.episode == item.episode) continue
        }
        if (!item.entry.isSwarmVideo()) return null
        episodes.add(item.entry)
    }
    return weakestRipeness(episodes)
}

@Composable
internal fun TitleRipeness(tile: LibraryTile, modifier: Modifier = Modifier, color: Color = Dim) {
    val ripeness = remember(tile) { titleRipeness(tile) } ?: return
    RipenessLabel(ripeness, modifier, color)
}

/** What TalkBack reads for [SavedMark]. */
internal const val SAVED_MARK = "Saved on this device"

/**
 * The saved dot beside a title's facts (poster card, title page, My list row). It shows exactly when [savedTitle]
 * holds, the same predicate as the Saved filters, so a partly saved show is marked wherever it is listed.
 */
@Composable
internal fun SavedMark(tile: LibraryTile, size: Dp = 5.dp) {
    if (!savedTitle(tile)) return
    Box(
        Modifier
            .size(size)
            .clip(CircleShape)
            .background(Accent)
            .semantics { contentDescription = SAVED_MARK },
    )
}

/**
 * See all's order and grid scroll for one pushed See all. It lives with the caller, so a title opened from the grid
 * and closed with Back finds See all as it was; a newly pushed See all starts at A to Z and the top.
 */
internal class WatchSeeAllMemory {
    private var owner: Screen.WatchSeeAll? = null
    var sort: MutableState<WatchSeeAllSort> = mutableStateOf(WatchSeeAllSort.AToZ)
        private set
    var grid: LazyGridState = LazyGridState()
        private set

    /** This memory for [screen]: kept when it is the same pushed See all, fresh for a new one. */
    fun of(screen: Screen.WatchSeeAll): WatchSeeAllMemory = apply {
        if (owner !== screen) {
            owner = screen
            sort = mutableStateOf(WatchSeeAllSort.AToZ)
            grid = LazyGridState()
        }
    }
}

/**
 * A recently watched entry's facts for [WatchHomeFilter]. [saved]: the entry is a library title that [savedTitle]
 * accepts, by its file or by its IMDb id (a catalog watch), so Saved keeps it exactly when it keeps that title.
 */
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

/**
 * The IMDb ids of the library's films and shows that [savedTitle] accepts. An online title is saved exactly when its
 * id is among them; with no library match it is not saved.
 */
internal fun savedTitleIds(videos: List<LibraryTile>): Set<String> =
    videos.filter { (it.kind == LibraryKind.Movie || it.kind == LibraryKind.Series) && savedTitle(it) }
        .mapTo(HashSet()) { it.key.substringAfter(':') }

/**
 * An online shelf item's facts; [genre] is the genre it was fetched for, when it came from a genre query. Saved
 * comes from [savedIds] ([savedTitleIds]), not from the engine's own flag, so Saved agrees with the library.
 */
internal fun watchFacts(item: CatalogBrowseItem, savedIds: Set<String>, genre: String? = null): WatchFacts = WatchFacts(
    kind = if (item.isSeries) LibraryKind.Series else LibraryKind.Movie,
    saved = item.imdbId.isNotBlank() && item.imdbId in savedIds,
    genres = (item.genres + listOfNotNull(genre)).ifEmpty { null },
)

/** A trending or popular title's facts; saved as for an online shelf item. */
internal fun watchFacts(item: CinemaDiscoverItem, savedIds: Set<String>): WatchFacts = WatchFacts(
    kind = if (item.kind.equals("series", ignoreCase = true)) LibraryKind.Series else LibraryKind.Movie,
    saved = item.imdbId.isNotBlank() && item.imdbId in savedIds,
    genres = item.genres.ifEmpty { null },
)

/**
 * What Watch › Home shows under its filter ([WatchHomeFilter]): every section keeps only the items the filter's one
 * predicate accepts, and [isEmpty] follows from the sections.
 */
internal data class WatchHomeView(
    /** Started titles, newest first: the Continue hero and Keep watching. */
    val started: List<VideoResumeInfo>,
    /** The hero when nothing is started. */
    val featured: LibraryTile?,
    /** The hero when no library title passes the filter: the first online title. */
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

/**
 * Builds Watch › Home from the library ([videos], [history]) and the online shelves. Curated shelves come from the
 * list loaded for the kind (Home's for All and Clips); trending and popular titles fill in only while there are no
 * curated shelves, and never under private routing.
 */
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
    val savedKeys = videos.filter(::savedTitle).flatMapTo(HashSet()) { tile -> tile.items.map { it.entry.key } }
    val savedIds = savedTitleIds(videos)
    fun kept(shelf: CatalogShelf) =
        shelf.copy(items = shelf.items.filter { filter.shows(watchFacts(it, savedIds)) }).takeIf { it.items.isNotEmpty() }
    val shelves = when (filter.kind) {
        WatchFilter.Movies -> movieShelves
        WatchFilter.Series -> seriesShelves
        else -> homeShelves
    }.mapNotNull(::kept)
    val online = !privateRouting
    val trending = if (online && shelves.isEmpty()) cinema?.movies.orEmpty().filter { filter.shows(watchFacts(it, savedIds)) } else emptyList()
    val popular = if (online && shelves.isEmpty()) cinema?.series.orEmpty().filter { filter.shows(watchFacts(it, savedIds)) } else emptyList()
    // Saved online titles can still arrive, so Saved waits for the load like the other filters.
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
        recent = recent.filter { entry ->
            (entry.kind != "library" || entry.entryKey.isBlank() || entry.entryKey !in startedKeys) &&
                filter.shows(
                    watchFacts(
                        entry,
                        saved = (entry.kind == "library" && entry.entryKey in savedKeys) ||
                            (entry.imdbId.isNotBlank() && entry.imdbId.trim() in savedIds),
                    ),
                )
        }.take(16),
        becauseYouWatched = becauseYouWatched.mapNotNull(::kept).take(3),
        shelves = shelves,
        trending = trending,
        popular = popular,
        loading = online && cinemaLoading && onlineTitlesPass && shelves.isEmpty() && trending.isEmpty() && popular.isEmpty(),
        genreGrid = genreGrid,
        genreLoading = filter.genre.isNotEmpty() && genreBusy && genreItems.isEmpty(),
    )
}

/** The library titles Watch › Home shows under [filter]; its Movies, TV shows and Clips sections and See all. */
internal fun watchHomeTitles(filter: WatchHomeFilter, videos: List<LibraryTile>): List<LibraryTile> =
    videos.filter { filter.shows(watchFacts(it)) }

/** See all's orders (design at-8). Not watched keeps the titles with no watch history, A to Z. */
internal enum class WatchSeeAllSort(val label: String) {
    RecentlyAdded("Recently added"),
    AToZ("A to Z"),
    Year("Year"),
    NotWatched("Not watched"),
}

/**
 * See all for [kind]: exactly the titles Watch › Home's shelf of that kind shows under [filter], in [sort] order.
 * "Recently added" is catalog order ([addedOrder]); a title with no year sorts after those with one.
 */
internal fun watchSeeAllTitles(
    filter: WatchHomeFilter,
    kind: LibraryKind,
    videos: List<LibraryTile>,
    history: Map<String, WatchProgress>,
    entryOrder: Map<String, Int>,
    sort: WatchSeeAllSort,
): List<LibraryTile> {
    val titles = watchHomeTitles(filter, videos).filter { it.kind == kind }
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

/**
 * Watch › Home › See all (design at-8): one kind's titles under Home's filter, as an even 3-column grid of 2:3
 * posters with the four orders. Back returns to Home, its filter and scroll unchanged.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun WatchSeeAllScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    kind: LibraryKind,
    memory: WatchSeeAllMemory,
    onOpenTitle: (String) -> Unit,
    onBack: () -> Unit,
    bottomPadding: Dp = 24.dp,
) {
    val history by model.watchHistory.collectAsState()
    val entries by model.entries.collectAsState()
    val homeKind by model.watchFilter.collectAsState()
    val savedOnly by model.watchSavedOnly.collectAsState()
    val genre by model.watchCatalogGenre.collectAsState()
    val filter = WatchHomeFilter.of(homeKind, savedOnly, genre)
    var sort by memory.sort
    val entryOrder = remember(entries) { entryOrderOf(entries) }
    val titles = remember(filter, kind, catalog.videos, history, entryOrder, sort) {
        watchSeeAllTitles(filter, kind, catalog.videos, history, entryOrder, sort)
    }
    val haptics = LocalHapticFeedback.current

    Column(Modifier.fillMaxSize().background(Bg).statusBarsPadding()) {
        DetailTopBar(title = "", onBack = onBack)
        Text(
            text = if (kind == LibraryKind.Series) "TV shows" else "Movies",
            color = Ink,
            fontSize = 34.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = (-0.9).sp,
            modifier = Modifier.padding(horizontal = 20.dp).semantics { heading() },
        )
        LazyRow(
            modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(WatchSeeAllSort.entries, key = { "see-all-${it.name}" }) { option ->
                WatchChip(option.label, selected = sort == option, onClick = { sort = option })
            }
        }
        if (titles.isEmpty()) {
            Box(Modifier.weight(1f).fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Text(
                    text = if (sort == WatchSeeAllSort.NotWatched) "You have started every one of these." else "Nothing here yet.",
                    color = Dim,
                    fontSize = 14.sp,
                    textAlign = TextAlign.Center,
                )
            }
            return
        }
        LazyVerticalGrid(
            columns = GridCells.Fixed(3),
            state = memory.grid,
            modifier = Modifier.weight(1f).fillMaxWidth().testTag(WATCH_SEE_ALL_GRID),
            contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = bottomPadding),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            gridItems(titles, key = { it.key }) { tile ->
                Column(
                    modifier = Modifier.combinedClickable(
                        onClick = { onOpenTitle(tile.key) },
                        onLongClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            model.openPeek(PeekTarget.LibraryTitle(tile))
                        },
                    ),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    PosterArt(
                        title = tile.title,
                        year = tile.year,
                        seed = tile.seed,
                        kindLabel = posterKindLabel(tile.kind),
                        imdb = tile.imdb,
                        cornerRadius = 12.dp,
                        borderless = true,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Text(
                        text = tile.title,
                        color = Ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }
    }
}

internal const val WATCH_SEE_ALL_GRID = "watch-see-all-grid"

/** Watch › Home's empty state, from the same filter that emptied it. */
internal fun watchHomeEmptyText(filter: WatchHomeFilter, hasAlbums: Boolean): String = when {
    filter.genre.isNotEmpty() -> "No ${filter.genre} titles available right now."
    filter.saved -> "Nothing here is saved on this device."
    filter.kind == WatchFilter.Movies -> "No movies here yet."
    filter.kind == WatchFilter.Series -> "No TV shows here yet."
    filter.kind == WatchFilter.Clips -> "No clips here yet."
    hasAlbums -> "No video yet. Your albums are in Music."
    else -> "Nothing in your library yet."
}

/** A Watch filter or sort chip: a filled pill when selected. */
@Composable
internal fun WatchChip(label: String, selected: Boolean, onClick: () -> Unit, modifier: Modifier = Modifier) {
    Box(
        modifier = modifier
            .height(40.dp)
            .clip(PillShape)
            .background(if (selected) Pearl else CardElevated)
            .semantics { this.selected = selected }
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) PearlInk else Dim,
            fontSize = 14.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
        )
    }
}

/** A row of 2:3 library posters under a section title, with See all when [onSeeAll] is set. */
@Composable
private fun WatchPosterShelf(
    title: String,
    tiles: List<LibraryTile>,
    onOpen: (LibraryTile) -> Unit,
    onPeek: (LibraryTile) -> Unit,
    onSeeAll: () -> Unit,
    seeAllTag: String,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SectionHeader(
            title = title,
            trailing = {
                TextButton(
                    onClick = onSeeAll,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                    modifier = Modifier.testTag(seeAllTag),
                ) {
                    Text("See all", color = Dim, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                }
            },
        )
        LazyRow(
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(tiles, key = { it.key }) { tile ->
                CinemaPosterCard(
                    tile = tile,
                    onOpen = { onOpen(tile) },
                    onLongClick = { onPeek(tile) },
                    modifier = Modifier.width(116.dp),
                )
            }
        }
    }
}

/**
 * Watch › Home: the kind pills, Saved and the genre chips over the Continue hero, Keep watching, Movies, TV shows
 * and Clips from the library, then history and the online shelves. Every section comes from one [watchHomeView].
 * [listState] lives with the caller, so returning from a title or See all keeps the scroll.
 */
@Composable
fun WatchScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenTitle: (String) -> Unit,
    topPadding: Dp = 0.dp,
    bottomPadding: Dp = 24.dp,
    listState: LazyListState = rememberLazyListState(),
) {
    val status by model.status.collectAsState()
    val history by model.watchHistory.collectAsState()
    val settings by model.settings.collectAsState()
    val cinemaData by model.cinemaDiscoverData.collectAsState()
    val cinemaLoading by model.cinemaDiscoverLoading.collectAsState()
    val homeCatalogShelves by model.homeCatalogShelves.collectAsState()
    val watchMovieShelves by model.watchMovieShelves.collectAsState()
    val watchSeriesShelves by model.watchSeriesShelves.collectAsState()
    val becauseYouWatchedShelves by model.becauseYouWatchedShelves.collectAsState()
    val recentWatches by model.recentWatches.collectAsState()
    val watchCatalogGenre by model.watchCatalogGenre.collectAsState()
    val watchCatalogGridItems by model.watchCatalogGridItems.collectAsState()
    val watchCatalogGridBusy by model.watchCatalogGridBusy.collectAsState()
    val watchCatalogGridLoadingMore by model.watchCatalogGridLoadingMore.collectAsState()
    val watchCatalogGridHasMore by model.watchCatalogGridHasMore.collectAsState()
    val haptics = LocalHapticFeedback.current

    LaunchedEffect(settings.privateRouting, cinemaData) {
        if (!settings.privateRouting && cinemaData == null && !cinemaLoading) {
            model.loadCinemaDiscover()
        }
    }

    val kind by model.watchFilter.collectAsState()
    val savedOnly by model.watchSavedOnly.collectAsState()
    val filter = WatchHomeFilter.of(kind, savedOnly, watchCatalogGenre)

    LaunchedEffect(kind, status?.apiUrl, settings.privateRouting, settings.p2pOnlyMetadata) {
        when (kind) {
            WatchFilter.All -> {
                model.refreshHomeCatalogShelves(force = false)
                model.refreshBecauseYouWatchedShelves(force = false)
            }
            WatchFilter.Movies -> {
                model.refreshWatchCatalogShelves("movie", force = false)
                model.refreshBecauseYouWatchedShelves(force = false)
            }
            WatchFilter.Series -> {
                model.refreshWatchCatalogShelves("series", force = false)
                model.refreshBecauseYouWatchedShelves(force = false)
            }
            WatchFilter.Clips -> Unit
        }
    }

    val view = remember(
        filter, catalog.videos, history, recentWatches, becauseYouWatchedShelves, homeCatalogShelves, watchMovieShelves,
        watchSeriesShelves, cinemaData, cinemaLoading, settings.privateRouting, watchCatalogGridItems, watchCatalogGridBusy,
    ) {
        watchHomeView(
            filter = filter,
            videos = catalog.videos,
            history = history,
            recent = recentWatches,
            becauseYouWatched = becauseYouWatchedShelves,
            homeShelves = homeCatalogShelves,
            movieShelves = watchMovieShelves,
            seriesShelves = watchSeriesShelves,
            cinema = cinemaData,
            cinemaLoading = cinemaLoading,
            privateRouting = settings.privateRouting,
            genreItems = watchCatalogGridItems,
            genreBusy = watchCatalogGridBusy,
        )
    }
    val activeCatalogType = if (kind == WatchFilter.Series) "series" else "movie"
    val hasClips = remember(catalog.videos) { catalog.videos.any { it.kind == LibraryKind.Clip } }
    val onPeek = { tile: LibraryTile ->
        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        model.openPeek(PeekTarget.LibraryTitle(tile))
    }
    val onSeeAll = { seeAll: LibraryKind -> model.pushScreen(Screen.WatchSeeAll(seeAll)) }

    Column(Modifier.fillMaxSize().padding(top = topPadding)) {
        // All · Movies · TV Shows · Clips · Saved
        LazyRow(
            modifier = Modifier.fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 20.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val pills = buildList {
                add(WatchFilter.All)
                add(WatchFilter.Movies)
                add(WatchFilter.Series)
                if (hasClips) add(WatchFilter.Clips)
            }
            items(pills, key = { it.name }) { pill ->
                WatchChip(pill.label, selected = kind == pill, onClick = { model.setWatchFilter(pill) })
            }
            if (catalog.videos.isNotEmpty()) {
                item(key = "saved-pill") {
                    WatchChip("Saved", selected = savedOnly, onClick = { model.watchSavedOnly.value = !savedOnly })
                }
            }
        }

        if (filter.genreChips) {
            LazyRow(
                modifier = Modifier.fillMaxWidth(),
                contentPadding = PaddingValues(horizontal = 20.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                items(CatalogShelfLogic.DISCOVER_GENRES, key = { (key, _) -> "genre:$key" }) { (genreKey, label) ->
                    val selected = filter.genre == genreKey
                    Box(
                        modifier = Modifier
                            .clip(PillShape)
                            .background(if (selected) Pearl else CardBg)
                            .semantics { this.selected = selected }
                            .clickable { model.setWatchCatalogGenre(activeCatalogType, genreKey) }
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            color = if (selected) PearlInk else Ink.copy(alpha = 0.80f),
                            fontSize = 12.sp,
                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                            maxLines = 1,
                        )
                    }
                }
            }
        }

        if (view.isEmpty) {
            Box(Modifier.weight(1f).fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Box(
                        modifier = Modifier
                            .size(72.dp)
                            .clip(RoundedCornerShape(22.dp))
                            .background(CardElevated),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(WatchIcon, null, tint = Dim, modifier = Modifier.size(34.dp))
                    }
                    Spacer(Modifier.height(2.dp))
                    Text(
                        watchHomeEmptyText(filter, hasAlbums = catalog.albums.isNotEmpty()),
                        color = Ink,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(4.dp))
                    PrimaryBrandButton("Add to library", onClick = { model.openAddSheet() })
                }
            }
            return
        }

        val heroStarted = view.started.firstOrNull()
        val genreRows = remember(view.genreGrid) { view.genreGrid.chunked(3) }
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (heroStarted != null || view.featured != null) {
                item(key = "watch-featured-hero") {
                    WatchFeaturedHero(
                        started = heroStarted,
                        featured = view.featured,
                        onContinue = { info -> model.playEntry(info.entry) },
                        onPlayFeatured = { tile ->
                            val entry = primaryEntryForVideo(tile, history)
                            if (entry != null) model.playEntry(entry) else onOpenTitle(tile.key)
                        },
                        onDetails = { tileKey -> onOpenTitle(tileKey) },
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 20.dp),
                    )
                }
            }
            view.editorial?.let { editorial ->
                item(key = "watch-editorial-hero") {
                    WatchEditorialHeroBanner(
                        item = editorial,
                        onOpen = { model.openCinemaDetail(editorial) },
                    )
                }
            }

            if (view.started.isNotEmpty()) {
                item(key = "keep-watching") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        SectionHeader("Keep watching")
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            items(view.started, key = { it.entry.key }) { info ->
                                val tile = info.tile
                                val prog = info.progress
                                Column(
                                    Modifier.width(210.dp).clickable { model.playEntry(info.entry) },
                                    verticalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    WideTitleArt(
                                        title = tile.title,
                                        seed = tile.seed,
                                        badge = if (tile.kind == LibraryKind.Series) info.entry.episodeLabel else null,
                                        progress = info.fraction,
                                        kindLabel = posterKindLabel(tile.kind),
                                        imdb = tile.imdb,
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                    Text(
                                        text = tile.title,
                                        color = Ink,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = listOfNotNull(
                                            info.entry.episodeLabel.takeIf { tile.kind == LibraryKind.Series && info.entry.isEpisode },
                                            if (prog.durationMs > 0L) formatTimeLeft(prog.durationMs - prog.positionMs) else "In progress",
                                        ).joinToString(" · "),
                                        color = Dim,
                                        fontSize = 12.sp,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (view.movies.isNotEmpty()) {
                item(key = "watch-movies") {
                    WatchPosterShelf(
                        title = "Movies",
                        tiles = view.movies,
                        onOpen = { onOpenTitle(it.key) },
                        onPeek = onPeek,
                        onSeeAll = { onSeeAll(LibraryKind.Movie) },
                        seeAllTag = WATCH_SEE_ALL_MOVIES,
                    )
                }
            }
            if (view.series.isNotEmpty()) {
                item(key = "watch-series") {
                    WatchPosterShelf(
                        title = "TV shows",
                        tiles = view.series,
                        onOpen = { onOpenTitle(it.key) },
                        onPeek = onPeek,
                        onSeeAll = { onSeeAll(LibraryKind.Series) },
                        seeAllTag = WATCH_SEE_ALL_SERIES,
                    )
                }
            }

            if (view.clips.isNotEmpty()) {
                item(key = "clips-head") { SectionHeader("Clips") }
                items(view.clips, key = { "watch-clip-${it.key}" }) { tile ->
                    ClipCard(
                        tile = tile,
                        onOpen = { onOpenTitle(tile.key) },
                        onQueue = tile.items.firstOrNull()?.entry?.takeUnless { it.locked }?.let { clipEntry ->
                            {
                                model.enqueueVideo(
                                    VideoQueueItem.fromEntry(
                                        entry = clipEntry,
                                        showTitle = tile.title,
                                        imdbId = tile.imdb.orEmpty(),
                                    ),
                                )
                            }
                        },
                        modifier = Modifier.padding(horizontal = 20.dp),
                    )
                }
            }

            if (view.genreLoading) {
                item(key = "watch-genre-loading") {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 24.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(color = BrandHover, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                        Text("Loading ${filter.genre}…", color = Dim, fontSize = 14.sp)
                    }
                }
            }
            items(genreRows.size, key = { idx -> "watch-genre-row-$idx" }) { rowIdx ->
                val rowItems = genreRows[rowIdx]
                if (rowIdx == genreRows.lastIndex) {
                    LaunchedEffect(genreRows.size, watchCatalogGridHasMore, watchCatalogGridLoadingMore) {
                        if (watchCatalogGridHasMore && !watchCatalogGridLoadingMore && !watchCatalogGridBusy) {
                            model.loadMoreWatchCatalogGrid(activeCatalogType)
                        }
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    rowItems.forEach { item ->
                        CatalogPosterCard(
                            item = item,
                            onClick = { model.openCinemaDetail(item.toCinemaDiscoverItem()) },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    repeat(3 - rowItems.size) { Spacer(Modifier.weight(1f)) }
                }
            }

            if (view.recent.isNotEmpty()) {
                item(key = "watch-recent-watches-tail") {
                    RecentlyWatchedRail(
                        items = view.recent,
                        apiUrl = status?.apiUrl,
                        failClosed = settings.privateRouting || settings.p2pOnlyMetadata,
                        onOpen = { model.openRecentWatch(it) },
                        horizontalPadding = 20.dp,
                    )
                }
            }

            items(view.becauseYouWatched, key = { "watch-byw-${it.id}" }) { shelf ->
                CatalogDiscoveryShelfRow(
                    shelf = shelf,
                    onSelectItem = { model.openCinemaDetail(it.toCinemaDiscoverItem()) },
                    onSeeAll = { model.openCatalogShelfBrowse(shelf) },
                    onLoadMore = { model.loadMoreBecauseYouWatchedShelf(shelf.id) },
                    horizontalPadding = 20.dp,
                )
            }

            items(view.shelves, key = { "watch-shelf-${it.id}" }) { shelf ->
                CatalogDiscoveryShelfRow(
                    shelf = shelf,
                    onSelectItem = { model.openCinemaDetail(it.toCinemaDiscoverItem()) },
                    onSeeAll = { model.openCatalogShelfBrowse(shelf) },
                    onLoadMore = {
                        if (kind == WatchFilter.Movies || kind == WatchFilter.Series) {
                            model.loadMoreWatchCatalogShelf(activeCatalogType, shelf.id)
                        } else {
                            model.loadMoreHomeCatalogShelf(shelf.id)
                        }
                    },
                    horizontalPadding = 20.dp,
                )
            }

            if (view.loading) {
                item(key = "watch-discover-loading") {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 24.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(color = BrandHover, strokeWidth = 2.dp, modifier = Modifier.size(18.dp))
                        Text("Loading movies & shows…", color = Dim, fontSize = 14.sp)
                    }
                }
            }
            if (view.trending.isNotEmpty()) {
                item(key = "watch-discover-movies-tail") {
                    WatchDiscoverCinemaRail(
                        title = "Trending Movies",
                        items = view.trending,
                        onSelect = { model.openCinemaDetail(it) },
                    )
                }
            }
            if (view.popular.isNotEmpty()) {
                item(key = "watch-discover-series-tail") {
                    WatchDiscoverCinemaRail(
                        title = "Popular TV Shows",
                        items = view.popular,
                        onSelect = { model.openCinemaDetail(it) },
                    )
                }
            }
        }
    }
}

internal const val WATCH_SEE_ALL_MOVIES = "watch-see-all-movies"
internal const val WATCH_SEE_ALL_SERIES = "watch-see-all-series"

/** What Creators › Feed shows under its filter ([CreatorsFeedFilter]); every section passes the same filter. */
internal data class CreatorsFeedView(
    val videoChannels: List<PorchPersonRow>,
    val recommended: List<DiscoverItem>,
    val shelves: List<CreatorsVideoShelf>,
) {
    /** Sections from the creator platforms (followed feeds and their shelves). */
    val hasExternal: Boolean get() = recommended.isNotEmpty() || shelves.isNotEmpty()
    /** Nothing is shown, so the Feed shows its empty state. */
    val isEmpty: Boolean get() = videoChannels.isEmpty() && !hasExternal
}

/** [bundle] is already built with [filter]; followed PearTube channels (no topic) pass the same [CreatorsFeedFilter.shows]. */
internal fun creatorsFeedView(videoChannels: List<PorchPersonRow>, bundle: CreatorsFeedBundle, filter: CreatorsFeedFilter) =
    CreatorsFeedView(
        videoChannels = if (filter.shows(CreatorsShelfLogic.PEARTUBE_SOURCE, topic = "")) videoChannels else emptyList(),
        recommended = bundle.recommended,
        shelves = bundle.shelves,
    )

/** Creators › Feed: new videos from followed channels, recommended channels and the Follow dialog. */
@Composable
fun CreatorsFeed(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenTitle: (String) -> Unit,
    topPadding: Dp = 0.dp,
    bottomPadding: Dp = 24.dp,
) {
    val status by model.status.collectAsState()
    val settings by model.settings.collectAsState()
    val entries by model.entries.collectAsState()
    val followed by model.followedChannels.collectAsState()
    // Each followed channel with videos, featuring its latest video; its music shows on Music › Home.
    val videoChannels = remember(catalog.tiles, entries, followed) {
        buildPorchRows(catalog, entries, followed, PorchKind.Video)
    }
    val latestTiles = remember(catalog.tiles, entries, followed) { latestTilesByChannel(catalog, entries, followed) }
    val discoverCreators by model.discoverCreators.collectAsState()
    val discoverFeed by model.discoverFeed.collectAsState()
    val discoverLoading by model.discoverLoading.collectAsState()
    val discoverFollowBusy by model.discoverFollowBusy.collectAsState()
    val discoverSourceFilter by model.discoverSourceFilter.collectAsState()
    val featuredCreators by model.featuredCreators.collectAsState()
    var showFollowDialog by remember { mutableStateOf(false) }

    LaunchedEffect(status?.apiUrl, settings.privateRouting, settings.p2pOnlyMetadata) {
        model.loadDiscoverCreators(autoLoadFeed = true)
        model.loadCreatorsShelves(force = false)
        if (!settings.privateRouting) {
            model.loadFeaturedCreatorsIfNeeded()
        }
    }

    Box(Modifier.fillMaxSize().padding(top = topPadding)) {
        WatchCreatorsBrowser(
            model = model,
            creators = discoverCreators,
            feedItems = discoverFeed.items,
            loading = discoverLoading,
            followBusy = discoverFollowBusy,
            sourceFilter = discoverSourceFilter,
            featured = if (settings.privateRouting) emptyList() else featuredCreators,
            followed = followed,
            openFollowed = { openFollowedChannel(model, it, latestTiles, onOpenTitle) },
            videoChannels = videoChannels,
            onOpenTitle = onOpenTitle,
            bottomPadding = bottomPadding,
            onOpenFollowDialog = { showFollowDialog = true },
        )
    }
    if (showFollowDialog) {
        WatchFollowChannelDialog(model) { showFollowDialog = false }
    }
}

/** Each followed native channel's latest item of any kind, keyed by native key. */
internal fun latestTilesByChannel(
    catalog: LibraryCatalog,
    entries: List<Entry>,
    followed: List<FollowedChannel>,
): Map<String, LibraryTile> = buildPorchRows(catalog, entries, followed).associate { it.sourceKey to it.featuredTile }

/**
 * Opens a followed channel: a native channel's latest item (an album opens the album page, a video its title page);
 * an external creator its channel page; a native channel with nothing synced yet says so.
 */
internal fun openFollowedChannel(
    model: AppModel,
    channel: FollowedChannel,
    latestTiles: Map<String, LibraryTile>,
    onOpenTitle: (String) -> Unit,
) {
    val tile = latestTiles[channel.nativeKey]
    val creator = channel.creator
    when {
        tile?.kind == LibraryKind.Album -> model.pushScreen(Screen.AlbumDetail(tile.key))
        tile != null -> onOpenTitle(tile.key)
        channel.nativeKey.isEmpty() && creator != null -> model.openCreatorChannel(
            url = creator.url,
            source = creator.source,
            name = creator.displayName,
            creatorId = creator.id,
        )
        else -> model.notice.value = "Nothing from ${channel.name} has synced yet"
    }
}

/** The channel list, creator watch history and videos saved on this device. */
@Composable
fun CreatorsFollowing(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenTitle: (String) -> Unit,
    topPadding: Dp = 0.dp,
    bottomPadding: Dp = 24.dp,
) {
    var list by rememberSaveable { mutableStateOf(FollowingList.Channels) }
    Column(Modifier.fillMaxSize().padding(top = topPadding)) {
        FollowingChips(list) { list = it }
        when (list) {
            FollowingList.Channels -> FollowingChannels(model, catalog, onOpenTitle, bottomPadding)
            FollowingList.History -> {
                val status by model.status.collectAsState()
                CreatorHistory(model, catalog, status?.apiUrl, bottomPadding)
            }
            FollowingList.Phone -> CreatorDownloads(catalog, bottomPadding, onOpenTitle)
        }
    }
}

@Composable
private fun FollowingChannels(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenTitle: (String) -> Unit,
    bottomPadding: Dp,
) {
    val status by model.status.collectAsState()
    val entries by model.entries.collectAsState()
    val creators by model.followedChannels.collectAsState()
    val latestTiles = remember(catalog.tiles, entries, creators) { latestTilesByChannel(catalog, entries, creators) }
    val loaded by model.discoverCreatorsLoaded.collectAsState()
    val loading by model.discoverCreatorsLoading.collectAsState()
    val error by model.discoverError.collectAsState()
    val load = followsLoad(loaded, loading, error, effectiveLoopbackApiUrl(status?.apiUrl) != null)
    val followBusy by model.discoverFollowBusy.collectAsState()
    var showFollowDialog by remember { mutableStateOf(false) }
    val apiBase = effectiveLoopbackApiUrl(status?.apiUrl ?: model.loopbackApi.baseUrl())

    LaunchedEffect(status?.apiUrl) { model.loadDiscoverCreators(autoLoadFeed = false) }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        item(key = "following-head") {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = when {
                        creators.isNotEmpty() -> plural(creators.size, "channel", "channels")
                        load == FollowsLoad.Loaded -> "You follow no channels yet"
                        load == FollowsLoad.Loading -> "Loading followed channels…"
                        load == FollowsLoad.Offline -> "Followed channels load when PearTube is connected"
                        else -> "Couldn't load followed channels"
                    },
                    color = Dim,
                    fontSize = 13.sp,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(Pearl)
                        .clickable(enabled = !followBusy) { showFollowDialog = true }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(AddIcon, null, tint = PearlInk, modifier = Modifier.size(14.dp))
                    Text("Follow", color = PearlInk, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                }
            }
        }
        if (load != FollowsLoad.Loaded && creators.isNotEmpty()) {
            item(key = "following-load") {
                Text(
                    text = when (load) {
                        FollowsLoad.Loading -> "Loading channels you follow on other platforms…"
                        FollowsLoad.Offline -> "Channels you follow on other platforms load when PearTube is connected"
                        else -> "Couldn't load channels you follow on other platforms"
                    },
                    color = Dim,
                    fontSize = 12.sp,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 2.dp),
                )
            }
        }
        if (load == FollowsLoad.Error) {
            item(key = "following-retry") {
                Text(
                    text = "Retry",
                    color = Ink,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier
                        .padding(horizontal = 20.dp, vertical = 4.dp)
                        .clip(PillShape)
                        .background(CardElevated)
                        .clickable { model.loadDiscoverCreators(autoLoadFeed = false) }
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                )
            }
        }
        items(creators, key = { "following-${it.source}-${it.nativeKey.ifBlank { it.creator?.id?.ifBlank { it.creator.url } ?: it.name }}" }) { creator ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { openFollowedChannel(model, creator, latestTiles, onOpenTitle) }
                    .padding(horizontal = 20.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                LoopbackAvatar(
                    apiUrl = apiBase,
                    path = creator.avatar,
                    name = creator.name,
                    source = creator.source,
                    modifier = Modifier.size(48.dp).clip(CircleShape),
                )
                Column(Modifier.weight(1f)) {
                    Text(
                        text = creator.name,
                        color = Ink,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    CreatorChannelMeta(creator.source, creator.handle)
                }
                Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
            }
        }
    }
    if (showFollowDialog) {
        WatchFollowChannelDialog(model) { showFollowDialog = false }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WatchCreatorsBrowser(
    model: AppModel,
    creators: List<DiscoverCreator>,
    feedItems: List<DiscoverItem>,
    loading: Boolean,
    followBusy: Boolean,
    sourceFilter: String,
    featured: List<CreatorSuggestion>,
    followed: List<FollowedChannel>,
    openFollowed: (FollowedChannel) -> Unit,
    videoChannels: List<PorchPersonRow>,
    onOpenTitle: (String) -> Unit,
    bottomPadding: Dp,
    onOpenFollowDialog: () -> Unit,
) {
    var showAllVideoChannels by rememberSaveable { mutableStateOf(false) }
    val status by model.status.collectAsState()
    val settings by model.settings.collectAsState()
    val plugins by model.plugins.collectAsState()
    val entries by model.entries.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val submittingIds by model.discoverSubmittingIds.collectAsState()
    val shelfResults by model.creatorsShelfResults.collectAsState()
    val shelvesLoading by model.creatorsShelvesLoading.collectAsState()
    val shelvesError by model.creatorsShelvesError.collectAsState()
    val topicFilter by model.creatorsTopicFilter.collectAsState()

    val apiBase = effectiveLoopbackApiUrl(status?.apiUrl ?: model.loopbackApi.baseUrl())
    val privateRouting = settings.privateRouting

    LaunchedEffect(sourceFilter, topicFilter, privateRouting, status?.apiUrl) {
        model.loadCreatorsShelves(force = false)
    }

    val configuredPlatforms = remember(plugins, creators) {
        CreatorsShelfLogic.resolveConfiguredPlatforms(
            plugins = plugins,
            followedCreators = creators,
        )
    }
    val platformChips = remember(configuredPlatforms, creators, feedItems) {
        CreatorsShelfLogic.buildPlatformChips(
            configuredPlatforms = configuredPlatforms,
            followedCreators = creators,
            feedItems = feedItems,
        )
    }
    val filter = remember(sourceFilter, topicFilter, privateRouting) {
        CreatorsFeedFilter.of(sourceFilter, topicFilter, privateRouting)
    }
    val shelfSpecs = remember(configuredPlatforms, filter) {
        CreatorsShelfLogic.buildShelfSpecs(
            configuredPlatforms = configuredPlatforms,
            sourceFilter = filter.platform,
            topicFilter = filter.topic,
        )
    }
    val bundle = remember(
        feedItems,
        creators,
        shelfSpecs,
        shelfResults,
        sourceFilter,
        topicFilter,
        privateRouting,
    ) {
        CreatorsShelfLogic.buildFeedBundle(
            followedFeedItems = feedItems,
            followedCreators = creators,
            shelfSpecs = shelfSpecs,
            shelfResults = shelfResults,
            sourceFilter = filter.platform,
            topicFilter = filter.topic,
            privateRouting = privateRouting,
            recommendedLimit = 6,
            shelfItemLimit = 12,
        )
    }

    val libraryIds = remember(entries) {
        entries.map { it.id.lowercase(Locale.ROOT) }.toSet()
    }
    val activeAcquireIds = remember(acquireJobs) {
        acquireJobs.filter { it.isActive }.map { it.id.lowercase(Locale.ROOT) }.filter { it.isNotBlank() }.toSet()
    }
    val followedAvatarById = remember(creators) {
        creators.filter { it.id.isNotBlank() && it.avatar.isNotBlank() }.associate { it.id to it.avatar }
    }
    val followedAvatarByName = remember(creators) {
        creators.filter { it.displayName.isNotBlank() && it.avatar.isNotBlank() }
            .associate { "${it.source.lowercase(Locale.ROOT)}:${it.displayName.lowercase(Locale.ROOT)}" to it.avatar }
    }
    fun resolveCreatorAvatar(item: DiscoverItem): String {
        if (item.creatorId.isNotBlank()) {
            followedAvatarById[item.creatorId]?.let { return it }
        }
        if (item.creatorName.isNotBlank()) {
            followedAvatarByName["${item.source.lowercase(Locale.ROOT)}:${item.creatorName.lowercase(Locale.ROOT)}"]
                ?.let { return it }
        }
        return ""
    }

    val followedUrls = remember(creators) { creators.map { normalizeDiscoverUrlKey(it.url) }.filter { it.isNotBlank() }.toSet() }
    val followedIds = remember(creators) { creators.map { it.id }.filter { it.isNotBlank() }.toSet() }
    val followedNames = remember(creators) {
        creators.map { "${it.source.lowercase(Locale.ROOT)}:${it.displayName.lowercase(Locale.ROOT)}" }.toSet()
    }

    val discoverChannels = remember(bundle.discoveredCreators, featured, filter, followedIds, followedUrls, followedNames, privateRouting) {
        if (privateRouting) return@remember emptyList<WatchCreatorChannelCandidate>()
        val seen = LinkedHashSet<String>()
        val out = ArrayList<WatchCreatorChannelCandidate>()
        // The bundle already kept only the creators that pass the filter.
        bundle.discoveredCreators.forEach { c ->
            val src = c.source.trim().lowercase(Locale.ROOT)
            val urlKey = normalizeDiscoverUrlKey(c.url)
            val nameKey = "$src:${c.displayName.lowercase(Locale.ROOT)}"
            val key = if (urlKey.isNotEmpty()) "$src:$urlKey" else nameKey
            if (seen.add(key)) {
                out.add(
                    WatchCreatorChannelCandidate(
                        id = c.id,
                        name = c.displayName,
                        handle = c.handle,
                        url = c.url,
                        source = src,
                        avatar = c.avatar,
                        subscribers = c.subscriberText,
                        followed = c.followed || (c.id.isNotBlank() && c.id in followedIds) ||
                            (urlKey.isNotEmpty() && urlKey in followedUrls) || nameKey in followedNames,
                    ),
                )
            }
        }
        featured.forEach { s ->
            val src = s.source.trim().lowercase(Locale.ROOT)
            // Featured channels carry no topic.
            if (!filter.shows(src, topic = "")) return@forEach
            val urlKey = normalizeDiscoverUrlKey(s.url)
            val nameKey = "$src:${s.name.lowercase(Locale.ROOT)}"
            val key = if (urlKey.isNotEmpty()) "$src:$urlKey" else nameKey
            if (seen.add(key)) {
                out.add(
                    WatchCreatorChannelCandidate(
                        id = s.id,
                        name = s.name,
                        handle = s.handle,
                        url = s.url,
                        source = src,
                        avatar = s.avatarUrl,
                        subscribers = s.subscribers,
                        followed = (s.id.isNotBlank() && s.id in followedIds) ||
                            (urlKey.isNotEmpty() && urlKey in followedUrls) || nameKey in followedNames,
                    ),
                )
            }
        }
        out.take(16)
    }

    fun isItemInLibrary(item: DiscoverItem): Boolean =
        item.inLibrary || (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in libraryIds)

    fun isItemSaving(item: DiscoverItem): Boolean =
        item.id in submittingIds ||
            (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in activeAcquireIds)

    fun openVideo(item: DiscoverItem) {
        model.openExternalVideo(
            url = item.url,
            source = item.source,
            title = item.title,
        )
    }

    fun openChannel(item: DiscoverItem) {
        if (item.creatorUrl.isBlank() && item.creatorId.isBlank() && item.url.isBlank()) return
        model.openCreatorChannel(
            url = item.creatorUrl.ifBlank { item.url },
            source = item.source,
            name = item.creatorName,
            creatorId = item.creatorId,
        )
    }

    val feed = remember(videoChannels, bundle, filter) { creatorsFeedView(videoChannels, bundle, filter) }
    val recent by model.recentWatches.collectAsState()
    val resume = remember(recent, filter, entries, privateRouting) {
        // Private routing promises a followed-only feed. Local history remains under Following.
        if (privateRouting || filter.topic.isNotEmpty()) emptyList() else recent.filter { video ->
            val platform = video.creatorPlatform() ?: return@filter false
            filter.shows(platform, topic = "") && RecentWatchStoreLogic.isResumable(video) &&
                (video.kind == "external_video" || entries.any { it.key == video.entryKey })
        }
    }
    val isRefreshing = (loading || shelvesLoading) && feed.hasExternal
    val showSkeleton = (loading || shelvesLoading) && !feed.hasExternal

    PullToRefreshBox(
        isRefreshing = isRefreshing,
        onRefresh = { model.refreshWatchCreators() },
        modifier = Modifier.fillMaxSize(),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // 1. Followed channels compact avatar rail + Follow CTA
            item(key = "watch-creators-rail") {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = if (followed.isEmpty()) "Channels" else "Following",
                                color = Ink,
                                fontSize = 18.sp,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = (-0.2).sp,
                            )
                            if (followed.isNotEmpty()) {
                                Box(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(CardElevated)
                                        .padding(horizontal = 8.dp, vertical = 2.dp),
                                ) {
                                    Text(
                                        text = followed.size.toString(),
                                        color = Dim,
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }
                            }
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(32.dp)
                                    .cardSurface(CircleShape)
                                    .clickable(enabled = !shelvesLoading && !loading) {
                                        model.refreshWatchCreators()
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = ReplayIcon,
                                    contentDescription = "Refresh creators feed",
                                    tint = Dim,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                            Row(
                                modifier = Modifier
                                    .clip(PillShape)
                                    .background(Pearl)
                                    .clickable(enabled = !followBusy, onClick = onOpenFollowDialog)
                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Icon(AddIcon, null, tint = PearlInk, modifier = Modifier.size(14.dp))
                                Text("Follow", color = PearlInk, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                    if (followed.isNotEmpty()) {
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            items(followed, key = { "fc-${it.source}-${it.nativeKey.ifBlank { it.creator?.id?.ifBlank { it.creator.url } ?: it.name }}" }) { creator ->
                                val ringTint = sourceAccentColor(creator.source).copy(alpha = 0.55f)
                                Column(
                                    modifier = Modifier
                                        .width(68.dp)
                                        .clickable { openFollowed(creator) },
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(56.dp)
                                            .clip(CircleShape)
                                            .border(1.5.dp, ringTint, CircleShape)
                                            .padding(2.5.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        LoopbackAvatar(
                                            apiUrl = apiBase,
                                            path = creator.avatar,
                                            name = creator.name,
                                            source = creator.source,
                                            modifier = Modifier.fillMaxSize(),
                                        )
                                    }
                                    Text(
                                        text = creator.name,
                                        color = Ink,
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        textAlign = TextAlign.Center,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // 2. Platform & Topic filter chips
            item(key = "watch-creators-filters") {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        items(platformChips, key = { "plat-${it.first}" }) { (src, label) ->
                            WatchChip(label, filter.platform == src, onClick = { model.setDiscoverSourceFilter(src) })
                        }
                    }
                    if (CreatorsFeedFilter.topicChipsShown(sourceFilter, privateRouting)) {
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            items(CreatorsShelfLogic.TOPIC_CHIPS, key = { "topic-${it.first}" }) { (topicKey, label) ->
                                val active = filter.topic == topicKey
                                Box(
                                    modifier = Modifier
                                        .semantics { selected = active }
                                        .clip(PillShape)
                                        .background(if (active) Brand.copy(alpha = 0.16f) else CardElevated)
                                        .then(
                                            if (active) {
                                                Modifier.border(
                                                    width = StrokeHairline,
                                                    color = BrandHover.copy(alpha = 0.65f),
                                                    shape = PillShape,
                                                )
                                            } else {
                                                Modifier
                                            }
                                        )
                                        .clickable { model.setCreatorsTopicFilter(topicKey) }
                                        .padding(horizontal = 11.dp, vertical = 5.dp),
                                ) {
                                    Text(
                                        text = label,
                                        color = if (active) BrandHover else Dim,
                                        fontSize = 11.5.sp,
                                        fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // The latest item from each followed channel whose newest drop is a video (Home's porch on main).
            if (feed.videoChannels.isNotEmpty()) {
                item(key = "watch-creators-latest") {
                    ThePorchSection(
                        rows = feed.videoChannels,
                        expanded = showAllVideoChannels,
                        onToggleExpanded = { showAllVideoChannels = !showAllVideoChannels },
                        onOpenAlbum = {},
                        onOpenTitle = onOpenTitle,
                        title = "Latest from channels you follow",
                        tag = "creators.latest",
                    )
                }
            }

            // Private routing banner (never fires clearnet discover.browse)
            if (privateRouting) {
                item(key = "watch-creators-private-banner") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                            .cardSurface(CardShape)
                            .border(0.75.dp, Warn.copy(alpha = 0.40f), CardShape)
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(Warn),
                        )
                        Text(
                            text = "Private routing is on · Clearnet discovery paused; showing followed channels only.",
                            color = Dim,
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            // Loading skeletons while Wave 1 HRPC browse resolves
            if (showSkeleton) {
                item(key = "watch-creators-loading-head") {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        CircularProgressIndicator(color = BrandHover, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                        Text(
                            text = "Loading recommended videos…",
                            color = Dim,
                            fontSize = 13.sp,
                        )
                    }
                }
                items(2, key = { "watch-creators-skel-$it" }) {
                    WatchCreatorVideoCardSkeleton(modifier = Modifier.padding(horizontal = 16.dp))
                }
            }

            // Error + Retry card if initial HRPC browse failed with nothing cached
            if (!showSkeleton && shelvesError != null && !feed.hasExternal) {
                item(key = "watch-creators-error") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                            .cardSurface(CardShape)
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "Couldn't load videos right now",
                            color = Ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = shelvesError.orEmpty(),
                            color = Dim,
                            fontSize = 12.5.sp,
                            lineHeight = 18.sp,
                        )
                        Row(
                            modifier = Modifier
                                .clip(PillShape)
                                .background(Pearl)
                                .clickable { model.refreshWatchCreators() }
                                .padding(horizontal = 14.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(ReplayIcon, null, tint = PearlInk, modifier = Modifier.size(14.dp))
                            Text("Retry", color = PearlInk, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }

            // Empty state when private routing is on and user follows 0 creators (or filtered empty)
            if (!showSkeleton && shelvesError == null && feed.isEmpty && resume.isEmpty()) {
                item(key = "watch-creators-empty") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp)
                            .cardSurface(CardShape)
                            .padding(20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = if (privateRouting) "No followed videos yet" else "No videos match this filter yet",
                            color = Ink,
                            fontSize = 15.5.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = if (privateRouting && followed.isNotEmpty()) {
                                "The channels you follow have no videos here yet; their music is on Music › Home."
                            } else if (privateRouting) {
                                "Follow a YouTube, Rumble, Odysee, or PeerTube channel to build your feed."
                            } else {
                                "Try switching platform or topic, or pull down to refresh."
                            },
                            color = Dim,
                            fontSize = 12.5.sp,
                            textAlign = TextAlign.Center,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (filter.platform.isNotBlank() || filter.topic.isNotBlank()) {
                                Box(
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .background(CardBg)
                                        .clickable {
                                            if (filter.platform.isNotEmpty()) model.setDiscoverSourceFilter("")
                                            if (filter.topic.isNotEmpty()) model.setCreatorsTopicFilter("")
                                        }
                                        .padding(horizontal = 14.dp, vertical = 8.dp),
                                ) {
                                    Text("Show all", color = Ink, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .clip(PillShape)
                                    .background(Pearl)
                                    .clickable(enabled = !followBusy, onClick = onOpenFollowDialog)
                                    .padding(horizontal = 14.dp, vertical = 8.dp),
                            ) {
                                Text("Follow channel", color = PearlInk, fontSize = 12.5.sp, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                }
            }

            // 3. Lead with the first recommendation, then use compact rows.
            if (feed.recommended.isNotEmpty()) {
                val recTitle = when {
                    filter.topic.isNotEmpty() -> {
                        val tLabel = CreatorsShelfLogic.TOPIC_CHIPS
                            .firstOrNull { it.first.equals(filter.topic, ignoreCase = true) }
                            ?.second
                            ?: filter.topic.replaceFirstChar { it.uppercase(Locale.ROOT) }
                        if (sourceFilter.isNotEmpty()) "$tLabel on ${CreatorsShelfLogic.platformLabel(sourceFilter)}" else tLabel
                    }
                    feed.shelves.isEmpty() && feedItems.isNotEmpty() -> "Latest videos"
                    filter.platform.isNotEmpty() -> "Recommended on ${CreatorsShelfLogic.platformLabel(filter.platform)}"
                    else -> "Recommended for You"
                }
                item(key = "watch-creators-rec-head") {
                    SectionHeader(title = recTitle, horizontalPadding = 16.dp)
                }
                itemsIndexed(
                    items = feed.recommended,
                    key = { _, video -> "wrec-${CreatorsShelfLogic.canonicalVideoKey(video).ifBlank { video.id }}" },
                ) { index, item ->
                    WatchCreatorRecommendedCard(
                        item = item,
                        featured = index == 0,
                        apiUrl = apiBase,
                        creatorAvatarPath = resolveCreatorAvatar(item),
                        inLibrary = isItemInLibrary(item),
                        isSaving = isItemSaving(item),
                        onPlay = { openVideo(item) },
                        onOpenChannel = { openChannel(item) },
                        onSaveVideo = { model.addDiscoverItemToLibrary(item, audioOverride = false) },
                        onSaveAudio = { model.addDiscoverItemToLibrary(item, audioOverride = true) },
                        modifier = Modifier.padding(horizontal = 16.dp),
                    )
                }
            }

            if (resume.isNotEmpty()) {
                item(key = "watch-creators-resume") {
                    RecentlyWatchedRail(
                        items = resume,
                        onOpen = model::openRecentWatch,
                        apiUrl = apiBase,
                        failClosed = privateRouting || settings.p2pOnlyMetadata,
                        title = "Continue watching",
                    )
                }
            }

            // 4. Horizontal Video Shelves by Platform & Topic
            if (feed.shelves.isNotEmpty()) {
                items(
                    items = feed.shelves,
                    key = { "wshelf-${it.id}" },
                ) { shelf ->
                    WatchCreatorVideoShelfRow(
                        shelf = shelf,
                        apiUrl = apiBase,
                        showPlatformAction = shelf.source.isNotBlank() && sourceFilter.isBlank() && shelf.id.startsWith("platform:"),
                        isItemInLibrary = ::isItemInLibrary,
                        isItemSaving = ::isItemSaving,
                        onSeePlatform = { model.setDiscoverSourceFilter(shelf.source) },
                        onPlay = ::openVideo,
                        onOpenChannel = ::openChannel,
                        onSave = { model.addDiscoverItemToLibrary(it, audioOverride = false) },
                    )
                }
            }

            // 5. Discover Channels shelf (secondary, compact horizontal cards at bottom)
            if (discoverChannels.isNotEmpty()) {
                item(key = "watch-creators-discover-channels") {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        SectionHeader(
                            title = if (followed.isEmpty()) "Discover channels" else "More channels to follow",
                            horizontalPadding = 16.dp,
                        )
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 16.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            items(
                                items = discoverChannels,
                                key = { "wch-${it.source}-${it.id.ifBlank { it.url }}" },
                            ) { candidate ->
                                WatchCreatorChannelCard(
                                    candidate = candidate,
                                    apiUrl = apiBase,
                                    followBusy = followBusy,
                                    onOpen = {
                                        model.openCreatorChannel(
                                            url = candidate.url,
                                            source = candidate.source,
                                            name = candidate.name,
                                            creatorId = candidate.id,
                                        )
                                    },
                                    onFollow = {
                                        model.followDiscoverCreator(
                                            input = candidate.url,
                                            name = candidate.name,
                                            source = candidate.source,
                                            channelId = candidate.id.takeIf { it.isNotBlank() },
                                            handle = candidate.handle.takeIf { it.isNotBlank() },
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private data class WatchCreatorChannelCandidate(
    val id: String,
    val name: String,
    val handle: String,
    val url: String,
    val source: String,
    val avatar: String,
    val subscribers: String,
    val followed: Boolean,
)

private fun formatDiscoverVideoMeta(item: DiscoverItem, includeCreator: Boolean): String {
    val parts = buildList {
        if (includeCreator && item.creatorName.isNotBlank()) {
            add(item.creatorName)
        }
        if (item.isLive) {
            val watching = item.watchingNow?.takeIf { it > 0L }
            add(if (watching != null) "${formatCompactCount(watching)} watching" else "Live now")
        } else if (item.viewsText.isNotBlank()) {
            add(item.viewsText)
        } else {
            formatViewCount(item.viewCount)?.let { add(it) }
        }
        val dateText = item.publishedText.ifBlank { formatRelativePublished(item.publishedAt) }
        if (dateText.isNotBlank()) add(dateText)
    }
    return parts.joinToString(" · ")
}

@Composable
private fun WatchCreatorRecommendedCard(
    item: DiscoverItem,
    featured: Boolean,
    apiUrl: String?,
    creatorAvatarPath: String,
    inLibrary: Boolean,
    isSaving: Boolean,
    onPlay: () -> Unit,
    onOpenChannel: () -> Unit,
    onSaveVideo: () -> Unit,
    onSaveAudio: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var menuOpen by remember { mutableStateOf(false) }
    val accent = sourceAccentColor(item.source)
    val canOpenChannel = item.creatorName.isNotBlank() &&
        (item.creatorUrl.isNotBlank() || item.creatorId.isNotBlank() || item.url.isNotBlank())
    val subtitle = remember(
        item.creatorName,
        item.isLive,
        item.watchingNow,
        item.viewsText,
        item.viewCount,
        item.publishedText,
        item.publishedAt,
    ) {
        formatDiscoverVideoMeta(item, includeCreator = true)
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(CardShape)
            .clickable(onClick = onPlay),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (featured) Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(CardShape)
                .opticalFrame(CardShape),
        ) {
            LoopbackThumbnail(
                apiUrl = apiUrl,
                path = item.thumbnail,
                source = item.source,
                audioOnly = item.audioOnly,
                contentDescription = item.title,
                webpageUrl = item.url,
                modifier = Modifier.fillMaxSize(),
            )
            // Subtle bottom edge scrim for duration legibility
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(48.dp)
                    .align(Alignment.BottomCenter)
                    .background(
                        Brush.verticalGradient(
                            0.0f to Color.Transparent,
                            1.0f to Bg.copy(alpha = 0.64f),
                        ),
                    ),
            )
            // Platform badge top-left
            Row(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(10.dp)
                    .clip(PillShape)
                    .background(Bg.copy(alpha = 0.78f))
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(6.dp)
                        .clip(CircleShape)
                        .background(accent),
                )
                Text(
                    text = sourceDisplayLabel(item.source),
                    color = Ink,
                    fontSize = 10.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                )
            }
            // Resolution badge top-right
            formatResolutionTag(item.height)?.let { resTag ->
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(10.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .background(Bg.copy(alpha = 0.80f))
                        .padding(horizontal = 6.dp, vertical = 3.dp),
                ) {
                    Text(
                        text = resTag,
                        color = Pearl,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
            // Duration / LIVE badge bottom-right
            val durLabel = when {
                item.isLive -> "LIVE"
                item.durationSec != null && item.durationSec > 0L -> clock(item.durationSec * 1000L)
                else -> null
            }
            durLabel?.let { label ->
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(10.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .background(if (item.isLive) Danger else Bg.copy(alpha = 0.88f))
                        .padding(horizontal = 7.dp, vertical = 3.dp),
                ) {
                    Text(
                        text = label,
                        color = if (item.isLive) PearlInk else Ink,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
        }

        // YouTube / Rumble-style creator avatar + 2-line bold title + metadata + save/overflow
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 2.dp),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (featured) {
                LoopbackAvatar(
                    apiUrl = apiUrl,
                    path = creatorAvatarPath,
                    name = item.creatorName.ifBlank { sourceDisplayLabel(item.source) },
                    source = item.source,
                    modifier = Modifier
                        .size(38.dp)
                        .then(if (canOpenChannel) Modifier.clickable(onClick = onOpenChannel) else Modifier),
                )
            } else {
                CreatorVideoThumb(item, apiUrl)
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Text(
                    text = item.title,
                    color = Ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    lineHeight = 20.sp,
                    maxLines = if (featured) 3 else 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (subtitle.isNotBlank()) {
                    Text(
                        text = subtitle,
                        color = Dim,
                        fontSize = 12.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = if (canOpenChannel) Modifier.clickable(onClick = onOpenChannel) else Modifier,
                    )
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                when {
                    inLibrary -> {
                        Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) {
                            Icon(CheckIcon, contentDescription = "Saved in library", tint = Accent, modifier = Modifier.size(18.dp))
                        }
                    }
                    isSaving -> {
                        Box(Modifier.size(32.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(color = BrandHover, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                        }
                    }
                    else -> {
                        Box(
                            modifier = Modifier
                                .size(32.dp)
                                .clip(CircleShape)
                                .clickable(onClick = onSaveVideo),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(DownloadIcon, contentDescription = "Save to library", tint = Dim, modifier = Modifier.size(18.dp))
                        }
                    }
                }
                Box {
                    Box(
                        modifier = Modifier
                            .size(32.dp)
                            .clip(CircleShape)
                            .clickable { menuOpen = true },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(MoreVertIcon, contentDescription = "More actions", tint = Dim, modifier = Modifier.size(18.dp))
                    }
                    DropdownMenu(expanded = menuOpen, onDismissRequest = { menuOpen = false }) {
                        if (canOpenChannel) {
                            DropdownMenuItem(
                                text = { Text("Open channel") },
                                onClick = {
                                    menuOpen = false
                                    onOpenChannel()
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text("Save video to library") },
                            onClick = {
                                menuOpen = false
                                onSaveVideo()
                            },
                        )
                        DropdownMenuItem(
                            text = { Text("Save audio only") },
                            onClick = {
                                menuOpen = false
                                onSaveAudio()
                            },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun WatchCreatorVideoShelfRow(
    shelf: CreatorsVideoShelf,
    apiUrl: String?,
    showPlatformAction: Boolean,
    isItemInLibrary: (DiscoverItem) -> Boolean,
    isItemSaving: (DiscoverItem) -> Boolean,
    onSeePlatform: () -> Unit,
    onPlay: (DiscoverItem) -> Unit,
    onOpenChannel: (DiscoverItem) -> Unit,
    onSave: (DiscoverItem) -> Unit,
) {
    val showPlatformPill = shelf.source.isBlank()
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (shelf.source.isNotBlank()) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(sourceAccentColor(shelf.source)),
                )
            }
            Text(
                text = shelf.title,
                color = Ink,
                fontSize = 17.5.sp,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = (-0.2).sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (showPlatformAction) {
                Text(
                    text = "See all",
                    color = Dim,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier
                        .clip(PillShape)
                        .clickable(onClick = onSeePlatform)
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                )
            }
        }
        LazyRow(
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(
                items = shelf.items,
                key = { "wsi-${shelf.id}-${CreatorsShelfLogic.canonicalVideoKey(it).ifBlank { it.id }}" },
            ) { item ->
                WatchCreatorShelfCard(
                    item = item,
                    apiUrl = apiUrl,
                    showPlatformBadge = showPlatformPill,
                    inLibrary = isItemInLibrary(item),
                    isSaving = isItemSaving(item),
                    onPlay = { onPlay(item) },
                    onOpenChannel = { onOpenChannel(item) },
                    onSave = { onSave(item) },
                )
            }
        }
    }
}

@Composable
private fun WatchCreatorShelfCard(
    item: DiscoverItem,
    apiUrl: String?,
    showPlatformBadge: Boolean,
    inLibrary: Boolean,
    isSaving: Boolean,
    onPlay: () -> Unit,
    onOpenChannel: () -> Unit,
    onSave: () -> Unit,
) {
    val thumbShape = RoundedCornerShape(12.dp)
    val canOpenChannel = item.creatorName.isNotBlank() &&
        (item.creatorUrl.isNotBlank() || item.creatorId.isNotBlank() || item.url.isNotBlank())
    val metaLine = remember(
        item.isLive,
        item.watchingNow,
        item.viewsText,
        item.viewCount,
        item.publishedText,
        item.publishedAt,
    ) {
        formatDiscoverVideoMeta(item, includeCreator = false)
    }

    Column(
        modifier = Modifier
            .width(236.dp)
            .clickable(onClick = onPlay),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(thumbShape)
                .opticalFrame(thumbShape),
        ) {
            LoopbackThumbnail(
                apiUrl = apiUrl,
                path = item.thumbnail,
                source = item.source,
                audioOnly = item.audioOnly,
                contentDescription = item.title,
                webpageUrl = item.url,
                modifier = Modifier.fillMaxSize(),
            )
            if (showPlatformBadge) {
                Row(
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(7.dp)
                        .clip(PillShape)
                        .background(Bg.copy(alpha = 0.78f))
                        .padding(horizontal = 6.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(5.dp)
                            .clip(CircleShape)
                            .background(sourceAccentColor(item.source)),
                    )
                    Text(
                        text = sourceDisplayLabel(item.source),
                        color = Ink,
                        fontSize = 9.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
            }
            val durLabel = when {
                item.isLive -> "LIVE"
                item.durationSec != null && item.durationSec > 0L -> clock(item.durationSec * 1000L)
                else -> null
            }
            durLabel?.let { label ->
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(7.dp)
                        .clip(RoundedCornerShape(5.dp))
                        .background(if (item.isLive) Danger else Bg.copy(alpha = 0.88f))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = label,
                        color = if (item.isLive) PearlInk else Ink,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                    )
                }
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = item.title,
                    color = Ink,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    lineHeight = 18.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (item.creatorName.isNotBlank()) {
                    Text(
                        text = item.creatorName,
                        color = Dim,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = if (canOpenChannel) Modifier.clickable(onClick = onOpenChannel) else Modifier,
                    )
                }
                if (metaLine.isNotBlank()) {
                    Text(
                        text = metaLine,
                        color = Dim.copy(alpha = 0.80f),
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            when {
                inLibrary -> {
                    Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
                        Icon(CheckIcon, contentDescription = "Saved", tint = Accent, modifier = Modifier.size(16.dp))
                    }
                }
                isSaving -> {
                    Box(Modifier.size(28.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(color = BrandHover, strokeWidth = 1.75.dp, modifier = Modifier.size(14.dp))
                    }
                }
                else -> {
                    Box(
                        modifier = Modifier
                            .size(28.dp)
                            .clip(CircleShape)
                            .clickable(onClick = onSave),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(DownloadIcon, contentDescription = "Save to library", tint = Dim, modifier = Modifier.size(16.dp))
                    }
                }
            }
        }
    }
}

@Composable
private fun WatchCreatorChannelCard(
    candidate: WatchCreatorChannelCandidate,
    apiUrl: String?,
    followBusy: Boolean,
    onOpen: () -> Unit,
    onFollow: () -> Unit,
) {
    val accent = sourceAccentColor(candidate.source)
    val isLoopbackAvatar = candidate.avatar.startsWith("/") ||
        candidate.avatar.startsWith("http://peartube.ipc/", ignoreCase = true)
    Column(
        modifier = Modifier
            .width(152.dp)
            .cardSurface(CardShape)
            .clickable(onClick = onOpen)
            .padding(horizontal = 12.dp, vertical = 14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (isLoopbackAvatar) {
            LoopbackAvatar(
                apiUrl = apiUrl,
                path = candidate.avatar,
                name = candidate.name,
                source = candidate.source,
                modifier = Modifier.size(48.dp),
            )
        } else {
            ExternalAvatar(
                url = candidate.avatar,
                name = candidate.name,
                accent = accent,
                modifier = Modifier.size(48.dp),
            )
        }
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = candidate.name,
                color = Ink,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
            )
            val sub = listOf(
                sourceDisplayLabel(candidate.source),
                candidate.subscribers,
            ).filter { it.isNotBlank() }.joinToString(" · ")
            Text(
                text = sub,
                color = Dim,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                textAlign = TextAlign.Center,
            )
        }
        Box(
            modifier = Modifier
                .clip(PillShape)
                .background(if (candidate.followed) CardBg else Pearl)
                .clickable(enabled = !followBusy && !candidate.followed && candidate.url.isNotBlank(), onClick = onFollow)
                .padding(horizontal = 14.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = if (candidate.followed) "Following" else "Follow",
                color = if (candidate.followed) Dim else PearlInk,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
    }
}

@Composable
private fun WatchCreatorVideoCardSkeleton(modifier: Modifier = Modifier) {
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(CardShape)
                .background(CardBg),
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(CardElevated),
            )
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth(0.85f)
                        .height(14.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(CardElevated),
                )
                Box(
                    modifier = Modifier
                        .fillMaxWidth(0.52f)
                        .height(11.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(CardBg),
                )
            }
        }
    }
}

/** Only channel links may enter the native URI dispatcher from a Follow action. */
internal class CreatorFollowRequest(private val input: String) {
    private var submitted by mutableStateOf(false)
    private val native = input.startsWith("peartube:", ignoreCase = true)
    private val channel = input.startsWith("peartube://channel/", ignoreCase = true) &&
        android.net.Uri.parse(input).pathSegments.firstOrNull()?.isNotBlank() == true

    fun submit(model: AppModel, onDismiss: () -> Unit) {
        submitted = true
        when {
            channel -> {
                model.openUriOrKey(input)
                onDismiss()
            }
            !native -> model.followDiscoverCreator(input = input, onFollowed = onDismiss)
        }
    }

    fun error(discoverError: String?): String? = when {
        !submitted -> null
        native && !channel -> "Use a peartube://channel/ link to follow a channel."
        else -> discoverError
    }
}

@Composable
private fun WatchFollowChannelDialog(model: AppModel, onDismiss: () -> Unit) {
    val busy by model.discoverFollowBusy.collectAsState()
    val error by model.discoverError.collectAsState()
    var input by rememberSaveable { mutableStateOf("") }
    val request = remember(input) { CreatorFollowRequest(input.trim()) }
    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = CardElevated,
        title = { Text("Follow channel", color = Ink, fontWeight = FontWeight.Bold) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    text = "Paste a PearTube channel link, YouTube handle or channel URL from YouTube, Rumble, Odysee or PeerTube.",
                    color = Dim,
                    fontSize = 13.sp,
                )
                OutlinedTextField(
                    value = input,
                    onValueChange = { input = it },
                    placeholder = { Text("@handle or peartube://channel/…") },
                    singleLine = true,
                    enabled = !busy,
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                request.error(error)?.let { Text(it, color = Danger, fontSize = 13.sp) }
            }
        },
        confirmButton = {
            TextButton(
                enabled = input.trim().isNotEmpty() && !busy,
                onClick = { request.submit(model, onDismiss) },
            ) {
                Text(if (busy) "Following…" else "Follow", color = BrandHover, fontWeight = FontWeight.SemiBold)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel", color = Dim)
            }
        },
    )
}

@Composable
internal fun WatchDiscoverCinemaRail(
    title: String,
    items: List<CinemaDiscoverItem>,
    onSelect: (CinemaDiscoverItem) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SectionHeader(title)
        LazyRow(
            contentPadding = PaddingValues(horizontal = 16.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(items.take(16), key = { it.imdbId }) { item ->
                Column(
                    modifier = Modifier
                        .width(126.dp)
                        .clickable { onSelect(item) },
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    CatalogPosterImage(
                        url = item.posterUrl,
                        title = item.title,
                        imdbId = item.imdbId,
                        cornerRadius = 10.dp,
                        modifier = Modifier
                            .fillMaxWidth()
                            .aspectRatio(2f / 3f),
                    )
                    Text(
                        text = item.title,
                        color = Ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (item.year.isNotBlank()) {
                        Text(
                            text = item.year,
                            color = Dim,
                            fontSize = 11.sp,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun CatalogPosterImage(
    url: String,
    title: String,
    imdbId: String = "",
    cornerRadius: Dp = 10.dp,
    modifier: Modifier = Modifier,
) {
    val effectiveUrl = remember(url, imdbId) {
        url.trim().ifBlank { imdbId.trim().takeIf { it.isNotEmpty() }?.let { imdbPosterUrl(it) }.orEmpty() }
    }
    val shape = RoundedCornerShape(cornerRadius)
    val bitmap by produceState<ImageBitmap?>(
        initialValue = effectiveUrl.takeIf { it.isNotBlank() }?.let { ExternalImageCache.get(it, 320, 480) },
        key1 = effectiveUrl,
    ) {
        value = if (effectiveUrl.isNotBlank()) ExternalImageCache.load(effectiveUrl, 320, 480) else null
    }
    Box(
        modifier = modifier
            .clip(shape)
            .background(CardElevated)
            .opticalFrame(shape),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded,
                contentDescription = title,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.padding(horizontal = 8.dp),
            ) {
                Icon(
                    imageVector = WatchIcon,
                    contentDescription = null,
                    tint = Dim.copy(alpha = 0.6f),
                    modifier = Modifier.size(22.dp),
                )
                Text(
                    text = title,
                    color = Dim,
                    fontSize = 11.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    textAlign = TextAlign.Center,
                )
            }
        }
    }
}

@Composable
private fun WatchEditorialHeroBanner(
    item: CinemaDiscoverItem,
    onOpen: () -> Unit,
) {
    val heroCandidates = remember(item.imdbId, item.backdropUrl, item.posterUrl) {
        resolveCinemaHeroImageCandidates(
            imdbId = item.imdbId,
            explicitBackdrop = item.backdropUrl,
            explicitPoster = item.posterUrl,
        )
    }
    val logoUrl = remember(item.imdbId) { imdbLogoUrl(item.imdbId) }
    val heroArt by produceState<ImageBitmap?>(
        initialValue = heroCandidates.firstNotNullOfOrNull { ExternalImageCache.get(it) },
        key1 = heroCandidates,
    ) {
        var resolved: ImageBitmap? = null
        for (url in heroCandidates) {
            resolved = ExternalImageCache.load(url)
            if (resolved != null) break
        }
        value = resolved
    }
    val logoArt by produceState<ImageBitmap?>(
        initialValue = logoUrl?.let { ExternalImageCache.get(it) },
        key1 = logoUrl,
    ) {
        value = if (!logoUrl.isNullOrBlank()) ExternalImageCache.load(logoUrl) else null
    }

    val meta = listOf(
        item.year,
        item.runtime,
        item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" }.orEmpty(),
        item.genres.firstOrNull().orEmpty(),
    ).filter { it.isNotBlank() }.joinToString(" · ")

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(276.dp)
            .clickable(onClick = onOpen),
    ) {
        val art = heroArt
        if (art != null) {
            Image(
                bitmap = art,
                contentDescription = item.title,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Box(Modifier.fillMaxSize().background(CardBg))
        }
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(
                    Brush.verticalGradient(
                        0.0f to Bg.copy(alpha = 0.25f),
                        0.48f to Bg.copy(alpha = 0.50f),
                        0.82f to Bg.copy(alpha = 0.90f),
                        1.0f to Bg,
                    ),
                ),
        )
        Column(
            modifier = Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            val resolvedLogo = logoArt
            if (resolvedLogo != null) {
                Image(
                    bitmap = resolvedLogo,
                    contentDescription = item.title,
                    contentScale = ContentScale.Fit,
                    alignment = Alignment.CenterStart,
                    modifier = Modifier.heightIn(max = 46.dp).widthIn(max = 220.dp),
                )
            } else {
                Text(
                    text = item.title,
                    color = Ink,
                    fontSize = 26.sp,
                    lineHeight = 29.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.7).sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (meta.isNotBlank()) {
                Text(
                    text = meta,
                    color = Ink.copy(alpha = 0.80f),
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            HeroPrimaryButton(
                text = "Watch",
                icon = PlayIcon,
                shape = PillShape,
                onClick = onOpen,
                modifier = Modifier.padding(top = 2.dp),
            )
        }
    }
}

@Composable
internal fun CatalogPosterCard(
    item: CatalogBrowseItem,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.clickable(onClick = onClick),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(2f / 3f),
        ) {
            CatalogPosterImage(
                url = item.poster,
                title = item.title,
                imdbId = item.imdbId,
                cornerRadius = 10.dp,
                modifier = Modifier.fillMaxSize(),
            )
            if (item.inLibrary) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(6.dp)
                        .size(8.dp)
                        .clip(CircleShape)
                        .background(Accent),
                )
            }
        }
        Text(
            text = item.title,
            color = Ink,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        val subText = buildString {
            item.year?.takeIf { it > 0 }?.let { append(it) }
            if (item.rating.isNotBlank()) {
                if (isNotEmpty()) append(" · ")
                append("★ ${item.rating}")
            } else if (item.genres.isNotEmpty()) {
                if (isNotEmpty()) append(" · ")
                append(item.genres.first())
            }
        }
        if (subText.isNotEmpty()) {
            Text(
                text = subText,
                color = Dim,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun SimilarTitlesShelf(
    items: List<CatalogBrowseItem>,
    loading: Boolean,
    onOpenItem: (CatalogBrowseItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (!loading && items.isEmpty()) return
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        SectionHeader(title = "More like this")
        if (items.isNotEmpty()) {
            LazyRow(
                contentPadding = PaddingValues(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.Top,
            ) {
                items(
                    items = items,
                    key = { "sim_${CatalogShelfLogic.normalizedKey(it)}" },
                ) { sim ->
                    CatalogPosterCard(
                        item = sim,
                        onClick = { onOpenItem(sim) },
                        modifier = Modifier.width(122.dp),
                    )
                }
            }
        } else {
            LazyRow(
                contentPadding = PaddingValues(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
                verticalAlignment = Alignment.Top,
            ) {
                items(4, key = { "sim_placeholder_$it" }) {
                    Box(
                        modifier = Modifier
                            .width(122.dp)
                            .aspectRatio(2f / 3f)
                            .clip(RoundedCornerShape(10.dp))
                            .background(CardBg),
                    )
                }
            }
        }
    }
}

@Composable
internal fun CatalogDiscoveryShelfRow(
    shelf: CatalogShelf,
    onSelectItem: (CatalogBrowseItem) -> Unit,
    onSeeAll: (CatalogShelf) -> Unit,
    onLoadMore: () -> Unit,
    horizontalPadding: Dp = 20.dp,
) {
    if (shelf.items.isEmpty()) return
    val listState = rememberLazyListState()
    // At most one request per drag. Under a filter the row can keep few of the shelf's items, so a page that adds
    // nothing visible must not lead to another request on its own: each drag arms the row once, and the request
    // disarms it until the next drag. A fling's momentum belongs to the drag that started it.
    val currentShelf by rememberUpdatedState(shelf)
    val currentOnLoadMore by rememberUpdatedState(onLoadMore)
    var armed by remember(listState) { mutableStateOf(false) }
    LaunchedEffect(listState) {
        listState.interactionSource.interactions.collect { if (it is DragInteraction.Start) armed = true }
    }
    LaunchedEffect(listState) {
        snapshotFlow {
            val row = currentShelf
            armed && row.hasMore && !row.loadingMore &&
                (listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1) >= row.items.size - 4
        }
            .distinctUntilChanged()
            .collect { ready ->
                if (ready) {
                    armed = false
                    currentOnLoadMore()
                }
            }
    }

    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SectionHeader(
            title = shelf.title,
            actionLabel = "See all",
            onAction = { onSeeAll(shelf) },
        )
        LazyRow(
            state = listState,
            contentPadding = PaddingValues(horizontal = horizontalPadding),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.Top,
        ) {
            items(
                items = shelf.items,
                key = { item -> "${shelf.id}:${CatalogShelfLogic.normalizedKey(item)}" },
            ) { item ->
                CatalogPosterCard(
                    item = item,
                    onClick = { onSelectItem(item) },
                    modifier = Modifier.width(122.dp),
                )
            }
            if (shelf.loadingMore) {
                item(key = "${shelf.id}:loading") {
                    Box(
                        modifier = Modifier
                            .width(56.dp)
                            .height(183.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(
                            color = BrandHover,
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }
            item(key = "${shelf.id}:see-all") {
                val shape = RoundedCornerShape(10.dp)
                Box(
                    modifier = Modifier
                        .width(114.dp)
                        .aspectRatio(2f / 3f)
                        .cardSurface(shape)
                        .clickable { onSeeAll(shelf) },
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier.padding(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(36.dp)
                                .clip(CircleShape)
                                .background(CardElevated),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = ChevronRightIcon,
                                contentDescription = "See all ${shelf.title}",
                                tint = Ink,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                        Text(
                            text = "See All",
                            color = Ink,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun RecentlyWatchedRail(
    items: List<RecentWatchEntry>,
    onOpen: (RecentWatchEntry) -> Unit,
    apiUrl: String? = null,
    failClosed: Boolean = ExternalDiscoveryApi.isFailClosed(),
    title: String = "Recently Watched",
    horizontalPadding: Dp = 20.dp,
) {
    if (items.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SectionHeader(title = title)
        LazyRow(
            contentPadding = PaddingValues(horizontal = horizontalPadding),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(items, key = { "rw:${it.id}" }) { entry ->
                RecentWatchCard(
                    entry = entry,
                    apiUrl = apiUrl,
                    failClosed = failClosed,
                    onClick = { onOpen(entry) },
                )
            }
        }
    }
}

@Composable
private fun RecentWatchCard(
    entry: RecentWatchEntry,
    apiUrl: String?,
    failClosed: Boolean,
    onClick: () -> Unit,
) {
    val candidates = remember(
        entry.backdropUrl,
        entry.thumbnailUrl,
        entry.imdbId,
        entry.externalUrl,
        entry.kind,
        entry.source,
        apiUrl,
        failClosed,
    ) {
        resolveRecentWatchImageCandidates(entry, apiUrl, failClosed)
    }
    val bitmap by produceState<ImageBitmap?>(
        initialValue = candidates.firstNotNullOfOrNull { ExternalImageCache.get(it, 480, 270) },
        key1 = candidates,
    ) {
        var found: ImageBitmap? = null
        for (cand in candidates) {
            found = ExternalImageCache.load(cand, 480, 270)
            if (found != null) break
        }
        if (found == null && candidates.isNotEmpty() && !failClosed) {
            delay(350)
            for (cand in candidates) {
                ExternalImageCache.clearNegativeEntry(cand)
                found = ExternalImageCache.load(cand, 480, 270)
                if (found != null) break
            }
        }
        value = found
    }
    val shape = RoundedCornerShape(10.dp)
    val badge = when {
        entry.season != null && entry.episode != null ->
            "S%02dE%02d".format(Locale.ROOT, entry.season, entry.episode)
        entry.kind == "external_video" && entry.source.isNotBlank() ->
            entry.source.replaceFirstChar { it.uppercase(Locale.ROOT) }
        else -> null
    }
    val resumable = RecentWatchStoreLogic.isResumable(entry)
    val subLine = when {
        resumable && entry.durationMs > 0L -> formatTimeLeft((entry.durationMs - entry.positionMs).coerceAtLeast(0L))
        resumable -> "Resume ${clock(entry.positionMs)}"
        entry.subtitle.isNotBlank() -> entry.subtitle
        entry.year != null && entry.year > 0 -> entry.year.toString()
        else -> ""
    }

    Column(
        modifier = Modifier
            .width(204.dp)
            .clickable(onClick = onClick),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(shape)
                .background(CardElevated)
                .opticalFrame(shape),
        ) {
            val loaded = bitmap
            if (loaded != null) {
                Image(
                    bitmap = loaded,
                    contentDescription = entry.title,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize(),
                )
            } else {
                Icon(
                    imageVector = WatchIcon,
                    contentDescription = null,
                    tint = Dim.copy(alpha = 0.6f),
                    modifier = Modifier.align(Alignment.Center).size(26.dp),
                )
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(44.dp)
                    .align(Alignment.BottomCenter)
                    .background(
                        Brush.verticalGradient(
                            0.0f to Color.Transparent,
                            1.0f to BottomScrimStrong,
                        ),
                    ),
            )
            if (badge != null) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopStart)
                        .padding(7.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .background(GlassBg)
                        .border(StrokeHairline, OverVideoEdge, RoundedCornerShape(6.dp))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = badge,
                        color = Ink,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
            }
            if (entry.progressFraction > 0.01f) {
                LinearProgressIndicator(
                    progress = { entry.progressFraction.coerceIn(0.03f, 1f) },
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .height(3.dp),
                    color = BrandHover,
                    trackColor = ScrubberTrack,
                )
            }
        }
        Text(
            text = entry.title,
            color = Ink,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (subLine.isNotEmpty()) {
            Text(
                text = subLine,
                color = Dim,
                fontSize = 11.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
fun CatalogShelfBrowseScreen(
    model: AppModel,
    shelfId: String,
    title: String,
    type: String,
    list: String,
    genre: String,
    onBack: () -> Unit,
) {
    val browse by model.catalogShelfBrowse.collectAsState()
    val effectiveTitle = browse.title.ifBlank { title }
    val activeList = browse.list.ifBlank { list }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding(),
    ) {
        // Top header bar: Back + title + item count + Top / Top Rated toggle
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(40.dp)
                    .clip(CircleShape)
                    .background(CardBg)
                    .clickable(onClick = onBack),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = BackIcon,
                    contentDescription = "Back",
                    tint = Ink,
                    modifier = Modifier.size(20.dp),
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(1.dp),
            ) {
                Text(
                    text = effectiveTitle,
                    color = Ink,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (browse.items.isNotEmpty()) {
                    Text(
                        text = "${browse.items.size} ${if (browse.items.size == 1) "title" else "titles"}",
                        color = Dim,
                        fontSize = 12.sp,
                        maxLines = 1,
                    )
                }
            }
            Row(
                modifier = Modifier
                    .clip(PillShape)
                    .background(CardBg)
                    .padding(3.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                val isTop = !activeList.equals("imdbRating", ignoreCase = true)
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(if (isTop) Pearl else Color.Transparent)
                        .clickable { model.switchCatalogShelfBrowseList("top") }
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                ) {
                    Text(
                        text = "Top",
                        color = if (isTop) PearlInk else Dim,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(if (!isTop) Pearl else Color.Transparent)
                        .clickable { model.switchCatalogShelfBrowseList("imdbRating") }
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                ) {
                    Text(
                        text = "Top Rated",
                        color = if (!isTop) PearlInk else Dim,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                }
            }
        }

        HorizontalDivider(thickness = 0.5.dp, color = ListDivider)

        BoxWithConstraints(modifier = Modifier.weight(1f).fillMaxWidth()) {
            val columns = if (maxWidth >= 540.dp) 3 else 2
            val rows = remember(browse.items, columns) { browse.items.chunked(columns) }
            val listState = rememberLazyListState()

            LaunchedEffect(listState, rows.size, browse.hasMore, browse.loadingMore, browse.busy) {
                snapshotFlow { listState.layoutInfo.visibleItemsInfo.lastOrNull()?.index ?: -1 }
                    .distinctUntilChanged()
                    .collect { lastVisible ->
                        if (!browse.busy && browse.hasMore && !browse.loadingMore && rows.isNotEmpty() && lastVisible >= rows.size - 2) {
                            model.loadMoreCatalogShelfBrowse()
                        }
                    }
            }

            when {
                browse.busy && browse.items.isEmpty() -> {
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            CircularProgressIndicator(color = BrandHover, strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
                            Text("Loading titles…", color = Dim, fontSize = 14.sp)
                        }
                    }
                }
                browse.items.isEmpty() -> {
                    Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = browse.error ?: "No titles available right now.",
                                color = Dim,
                                fontSize = 14.sp,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                }
                else -> {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize(),
                        contentPadding = PaddingValues(top = 14.dp, bottom = 28.dp),
                        verticalArrangement = Arrangement.spacedBy(18.dp),
                    ) {
                        items(rows.size, key = { idx -> "shelf-browse-$shelfId-$activeList-$idx" }) { rowIdx ->
                            val rowItems = rows[rowIdx]
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 20.dp),
                                horizontalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                rowItems.forEach { item ->
                                    CatalogPosterCard(
                                        item = item,
                                        onClick = { model.openCinemaDetail(item.toCinemaDiscoverItem()) },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                                repeat(columns - rowItems.size) {
                                    Spacer(Modifier.weight(1f))
                                }
                            }
                        }
                        if (browse.loadingMore) {
                            item(key = "shelf-browse-loading-more") {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(vertical = 16.dp),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    CircularProgressIndicator(color = BrandHover, strokeWidth = 2.dp, modifier = Modifier.size(22.dp))
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

// ---- Featured hero banner for Watch

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WatchFeaturedHero(
    started: VideoResumeInfo?,
    featured: LibraryTile?,
    onContinue: (VideoResumeInfo) -> Unit,
    onPlayFeatured: (LibraryTile) -> Unit,
    onDetails: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val heroTile = started?.tile ?: featured ?: return
    val (stateText, isOk) = tileStateLabel(heroTile)
    val eyebrow = when {
        started != null -> "CONTINUE"
        savedTitle(heroTile) -> "ON THIS RELAY"
        else -> "FEATURED"
    }
    val isLong = heroTile.title.length > 24
    val factsText = listOfNotNull(
        watchKindWord(heroTile.kind),
        heroTile.year?.takeIf { it.isNotBlank() },
        started?.entry?.episodeLabel?.takeIf { started.tile.kind == LibraryKind.Series && started.entry.isEpisode },
        started?.progress?.let { p -> if (p.durationMs > 0L) formatTimeLeft(p.durationMs - p.positionMs) else "In progress" },
    ).joinToString(" · ")

    HeroPanel(
        hue = normalizeHue(heroTile.seed),
        showOrb = true,
        backdropImdb = heroTile.imdb,
        modifier = modifier,
    ) {
        Text(
            text = eyebrow,
            color = Color.White.copy(alpha = 0.80f),
            fontSize = 11.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = 1.6.sp,
        )
        Text(
            text = heroTile.title,
            color = Color.White,
            fontSize = if (isLong) 24.sp else 30.sp,
            lineHeight = if (isLong) 26.sp else 32.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = (-0.7).sp,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (factsText.isNotBlank()) {
                Text(
                    text = factsText,
                    color = Color.White.copy(alpha = 0.92f),
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
            }
            Box(
                Modifier
                    .size(8.dp)
                    .clip(CircleShape)
                    .background(if (isOk) Accent else if (heroTile.saved > 0 || heroTile.partial) Warn else Color.White.copy(alpha = 0.45f)),
            )
            Text(
                text = stateText,
                color = Color.White.copy(alpha = 0.86f),
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
            )
        }
        TitleRipeness(heroTile, color = Color.White.copy(alpha = 0.92f))
        if (started != null && started.progress.positionMs > 0L && started.progress.durationMs > 0L) {
            LinearProgressIndicator(
                progress = { started.fraction.coerceIn(0.03f, 1f) },
                modifier = Modifier.fillMaxWidth().height(4.dp).clip(PillShape),
                color = BrandHover,
                trackColor = Color.White.copy(alpha = 0.30f),
            )
        }
        Spacer(Modifier.height(2.dp))
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (started != null) {
                HeroPrimaryButton(
                    text = "Continue",
                    icon = PlayIcon,
                    onClick = { onContinue(started) },
                )
            } else {
                HeroPrimaryButton(
                    text = "Play",
                    icon = PlayIcon,
                    onClick = { onPlayFeatured(heroTile) },
                )
            }
            HeroGlassButton(
                text = "Details",
                onClick = { onDetails(heroTile.key) },
            )
        }
    }
}

@Composable
private fun ClipCard(
    tile: LibraryTile,
    onOpen: () -> Unit,
    onQueue: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val (stateText, isOk) = tileStateLabel(tile)
    Row(
        modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .clickable(onClick = onOpen)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        WideTitleArt(
            title = tile.title,
            seed = tile.seed,
            kindLabel = posterKindLabel(tile.kind),
            imdb = tile.imdb,
            modifier = Modifier.width(116.dp),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(tile.title, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(tileFactsLine(tile), color = Dim, fontSize = 12.sp)
            Text(stateText, color = if (isOk) Accent else Dim, fontSize = 11.sp)
        }
        if (onQueue != null) {
            CinemaIcon(QueueMusicIcon, "Add ${tile.title} to queue", Dim, onClick = onQueue)
        }
    }
}

private fun formatSeasonLabel(rawSeason: String): String {
    val num = rawSeason.trim().removePrefix("S").removePrefix("s").toIntOrNull()
    return if (num != null) "Season $num" else rawSeason
}

private fun cleanEpisodeFallbackTitle(entry: Entry, showTitle: String, epCode: String): String {
    val epNum = entry.episode
    val raw = entry.title.trim()
    val stripped = raw
        .removePrefix(showTitle)
        .trim()
        .removePrefix("·")
        .removePrefix("-")
        .removePrefix(":")
        .trim()
    val isBareCode = stripped.isEmpty() ||
        stripped.equals(epCode, ignoreCase = true) ||
        raw.equals(showTitle, ignoreCase = true) ||
        raw.equals("$showTitle $epCode", ignoreCase = true) ||
        raw.equals(epCode, ignoreCase = true)
    return if (isBareCode) {
        if (epNum != null) "Episode $epNum" else "Episode"
    } else {
        stripped
    }
}

private fun buildSeriesQueueItems(
    tile: LibraryTile,
    episodes: List<Entry>,
    titleMeta: CinemaTitleMeta?,
    imdbId: String?,
    posterFallbackUrl: String?,
): List<VideoQueueItem> = episodes.filterNot { it.locked }.map { ep ->
    val epCode = ep.episodeLabel
    val epMeta = if (ep.season != null && ep.episode != null) {
        titleMeta?.episodes?.get(ep.season to ep.episode)
    } else {
        null
    }
    val epTitle = epMeta?.name?.takeIf { it.isNotBlank() }
        ?: cleanEpisodeFallbackTitle(ep, tile.title, epCode)
    VideoQueueItem.fromEntry(
        entry = ep,
        showTitle = tile.title,
        subtitle = epTitle,
        imdbId = imdbId.orEmpty(),
        posterUrl = epMeta?.thumbnailUrl?.takeIf { it.isNotBlank() } ?: posterFallbackUrl.orEmpty(),
    )
}

@Composable
fun TitleDetailScreen(
    model: AppModel,
    tile: LibraryTile?,
    onBack: () -> Unit,
) {
    if (tile == null) {
        Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
            DetailTopBar(title = "Title", onBack = onBack)
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("Title not found.", color = Dim)
            }
        }
        return
    }

    val history by model.watchHistory.collectAsState()
    val downloads by model.downloads.collectAsState()
    val status by model.status.collectAsState()
    val activeVideo by model.activeVideo.collectAsState()
    val copyText = rememberCopyText()
    val statusBarTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val isSeries = tile.kind == LibraryKind.Series

    val titleMeta by produceState<CinemaTitleMeta?>(
        initialValue = tile.imdb?.let { ExternalDiscoveryApi.cachedTitleMeta(it, isSeries = isSeries) },
        key1 = tile.key,
        key2 = tile.imdb,
    ) {
        if (tile.kind == LibraryKind.Movie || tile.kind == LibraryKind.Series) {
            val resolvedImdb = tile.imdb
                ?: ExternalDiscoveryApi.resolveTitleImdb(tile.title, isSeries = isSeries)
            value = if (resolvedImdb != null) {
                ExternalDiscoveryApi.loadTitleMeta(resolvedImdb, isSeries = isSeries)
            } else {
                null
            }
        }
    }

    val episodes = remember(tile) {
        if (tile.kind == LibraryKind.Series) {
            tile.items.map { it.entry }
                .distinctBy { it.id }
                .sortedWith(compareBy({ it.season ?: Int.MAX_VALUE }, { it.episode ?: Int.MAX_VALUE }, { it.title }))
        } else {
            emptyList()
        }
    }
    val seasons = remember(episodes) { episodes.mapNotNull { it.seasonLabel }.distinct() }
    var selectedSeason by remember(tile.key, seasons) { mutableStateOf(seasons.firstOrNull() ?: "") }
    var primaryMenuOpen by remember { mutableStateOf(false) }
    var synopsisExpanded by remember(tile.key) { mutableStateOf(false) }
    var showProvenance by remember(tile.key) { mutableStateOf(false) }
    var probedMedia by remember(tile.key) { mutableStateOf<EntryMediaInfo?>(null) }
    var probingSources by remember(tile.key) { mutableStateOf(false) }
    var probeError by remember(tile.key) { mutableStateOf<String?>(null) }
    val provenanceScope = rememberCoroutineScope()

    val primaryEntry = remember(tile, episodes, history) {
        if (tile.kind == LibraryKind.Series && episodes.isNotEmpty()) {
            val latest = episodes.mapNotNull { e -> history[e.key]?.let { e to it } }.maxByOrNull { it.second.updatedAt }
            val resume = latest?.takeIf { it.second.partial }?.first
                ?: latest?.let { pair -> episodes.getOrNull(episodes.indexOf(pair.first) + 1) }
            resume ?: episodes.first()
        } else {
            tile.items.firstOrNull()?.entry
        }
    }
    val primarySaved = primaryEntry?.let { isSaved(it) } == true
    var mediaDeferred by remember(tile.key, primaryEntry?.key, primarySaved) { mutableStateOf(!primarySaved) }

    // Law 5: read local headers only when already saved on device; zero background remote probes.
    LaunchedEffect(tile.key, primaryEntry?.key, primarySaved) {
        if (primaryEntry != null && primarySaved && probedMedia == null) {
            model.loopbackApi.entryInfo(primaryEntry.key, read = false).onSuccess { res ->
                if (res.media != null) probedMedia = res.media
                mediaDeferred = res.mediaDeferred && res.media == null
            }
        }
    }

    val videoProvenance = remember(tile, primaryEntry, status, probedMedia, mediaDeferred) {
        buildVideoProvenance(
            tile = tile,
            primaryEntry = primaryEntry,
            status = status,
            mediaInfo = probedMedia,
            mediaDeferred = mediaDeferred,
        )
    }
    val primaryResume = primaryEntry?.let { history[it.key]?.takeIf { p -> p.partial } }
    val primaryDownload = primaryEntry?.let { downloads[it.key] }
    val isSeriesTile = tile.kind == LibraryKind.Series
    val titlePinEntries = if (isSeriesTile) episodes.filter { !it.locked } else listOfNotNull(primaryEntry?.takeIf { !it.locked })
    val titleDownloading = titlePinEntries.filter { isDownloading(it) }
    val primaryCanDelete = primaryEntry != null &&
        status?.let { it.writable && it.channel.isNotEmpty() && it.channel == primaryEntry.source } == true

    val effectiveImdb = tile.imdb ?: titleMeta?.imdbId
    val catalogDetail by produceState<CatalogTitleDetail?>(
        initialValue = null,
        key1 = effectiveImdb,
        key2 = isSeries,
    ) {
        val imdb = effectiveImdb?.takeIf { it.isNotBlank() }
        value = if (imdb != null && (tile.kind == LibraryKind.Movie || tile.kind == LibraryKind.Series)) {
            model.loopbackApi.getCatalogTitle(imdb, type = if (isSeries) "series" else "movie").getOrNull()
        } else {
            null
        }
    }
    val backdropUrl = remember(effectiveImdb, titleMeta?.backdropUrl, catalogDetail?.backdrop) {
        catalogDetail?.backdrop?.takeIf { it.isNotBlank() }
            ?: titleMeta?.backdropUrl?.takeIf { it.isNotBlank() }
            ?: imdbBackdropUrl(effectiveImdb)
    }
    val posterFallbackUrl = remember(effectiveImdb, titleMeta?.posterUrl, catalogDetail?.poster) {
        catalogDetail?.poster?.takeIf { it.isNotBlank() }
            ?: titleMeta?.posterUrl?.takeIf { it.isNotBlank() }
            ?: imdbPosterUrl(effectiveImdb)
    }
    val displayYear = titleMeta?.year?.takeIf { it.isNotBlank() }
        ?: catalogDetail?.year?.toString()?.takeIf { it.isNotBlank() }
        ?: tile.year
    val displayYearInt = remember(displayYear) { displayYear?.take(4)?.toIntOrNull() }
    val isSimilarEligible = tile.kind == LibraryKind.Movie || tile.kind == LibraryKind.Series
    val similarGenres = catalogDetail?.genres?.takeIf { it.isNotEmpty() } ?: titleMeta?.genres.orEmpty()
    val similarState by produceState(
        initialValue = emptyList<CatalogBrowseItem>() to false,
        key1 = "${tile.key}:${effectiveImdb.orEmpty()}:$isSeries",
        key2 = similarGenres,
        key3 = displayYearInt,
    ) {
        val imdb = effectiveImdb?.takeIf { it.isNotBlank() }
        if (!isSimilarEligible || (imdb == null && similarGenres.isEmpty())) {
            value = emptyList<CatalogBrowseItem>() to false
            return@produceState
        }
        value = value.first to true
        val loaded = model.loadSimilarTitles(
            imdbId = imdb.orEmpty(),
            mediaType = if (isSeries) "series" else "movie",
            title = tile.title,
            genres = similarGenres,
            year = displayYearInt,
        )
        value = loaded to false
    }
    val libBySeasonEp = remember(episodes) {
        episodes.mapNotNull { ep ->
            val s = ep.season ?: return@mapNotNull null
            val e = ep.episode ?: return@mapNotNull null
            (s to e) to ep
        }.toMap()
    }
    val extraCatalogEpisodes = remember(isSeries, catalogDetail, titleMeta, libBySeasonEp, effectiveImdb) {
        if (!isSeries || effectiveImdb.isNullOrBlank()) {
            emptyList()
        } else {
            val fromCatalog = catalogDetail?.episodes.orEmpty()
            val allCatalog = if (fromCatalog.isNotEmpty()) {
                fromCatalog
            } else {
                titleMeta?.episodes?.values.orEmpty()
                    .sortedWith(compareBy({ it.season }, { it.episode }))
                    .map { ep ->
                        CatalogEpisode(
                            id = "imdb:$effectiveImdb:s%02de%02d".format(Locale.ROOT, ep.season, ep.episode),
                            season = ep.season,
                            episode = ep.episode,
                            title = ep.name.ifBlank { "Episode ${ep.episode}" },
                            overview = ep.overview,
                            thumbnail = ep.thumbnailUrl,
                            inLibrary = false,
                        )
                    }
            }
            allCatalog.filter { (it.season to it.episode) !in libBySeasonEp }
        }
    }
    val allSeasons = remember(seasons, extraCatalogEpisodes) {
        val merged = LinkedHashSet<String>()
        merged.addAll(seasons)
        extraCatalogEpisodes.forEach { ep ->
            if (ep.season > 0) merged.add("S%02d".format(Locale.ROOT, ep.season))
        }
        merged.sortedWith(compareBy<String> { it.removePrefix("S").toIntOrNull() ?: Int.MAX_VALUE })
    }
    var selectedCatalogSeason by remember(tile.key, allSeasons) {
        mutableStateOf(allSeasons.firstOrNull() ?: selectedSeason)
    }
    val seriesQueueItems = remember(
        tile,
        episodes,
        extraCatalogEpisodes,
        titleMeta,
        effectiveImdb,
        displayYearInt,
        posterFallbackUrl,
    ) {
        if (tile.kind != LibraryKind.Series) {
            emptyList()
        } else {
            val libItems = buildSeriesQueueItems(tile, episodes, titleMeta, effectiveImdb, posterFallbackUrl)
            val catItems = if (!effectiveImdb.isNullOrBlank()) {
                extraCatalogEpisodes.filter { it.season > 0 }.map { ep ->
                    VideoQueueItem.fromCatalogEpisode(
                        imdbId = effectiveImdb,
                        showTitle = tile.title,
                        year = displayYearInt,
                        ep = ep,
                        posterUrl = ep.thumbnail.ifBlank { posterFallbackUrl.orEmpty() },
                    )
                }
            } else {
                emptyList()
            }
            (libItems + catItems).sortedWith(
                compareBy({ it.season ?: Int.MAX_VALUE }, { it.episode ?: Int.MAX_VALUE }, { it.title }),
            )
        }
    }
    val heroArt by produceState<ImageBitmap?>(
        initialValue = backdropUrl?.let { ExternalImageCache.get(it) }
            ?: posterFallbackUrl?.let { ExternalImageCache.get(it) },
        key1 = backdropUrl,
        key2 = posterFallbackUrl,
    ) {
        value = when {
            backdropUrl != null -> ExternalImageCache.load(backdropUrl)
                ?: posterFallbackUrl?.let { ExternalImageCache.load(it) }
            posterFallbackUrl != null -> ExternalImageCache.load(posterFallbackUrl)
            else -> null
        }
    }

    val displayRuntime = titleMeta?.runtime?.takeIf { it.isNotBlank() }
        ?: catalogDetail?.runtime?.takeIf { it.isNotBlank() }
    val displayRating = titleMeta?.rating?.takeIf { it.isNotBlank() }
        ?: catalogDetail?.rating?.takeIf { it.isNotBlank() }

    val metadataParts = remember(tile, displayYear, displayRuntime, seasons.size, episodes.size) {
        when (tile.kind) {
            LibraryKind.Movie -> listOfNotNull(
                displayYear,
                displayRuntime,
                if (displayYear == null && displayRuntime == null) "Movie" else null,
            )
            LibraryKind.Series -> listOfNotNull(
                displayYear,
                if (seasons.isNotEmpty()) plural(seasons.size, "Season", "Seasons") else plural(episodes.size, "Episode", "Episodes"),
                displayRuntime,
            )
            LibraryKind.Clip -> listOfNotNull(
                "Video",
                tile.items.firstOrNull()?.entry?.size?.takeIf { it > 0L }?.let { formatBytes(it) },
            )
            LibraryKind.Album -> listOfNotNull(tile.artist.takeIf { it.isNotBlank() })
        }
    }

    Box(Modifier.fillMaxSize().background(Bg)) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            // Cinematic full-bleed 16:9 IMDb backdrop hero melting smoothly into Bg
            item(key = "title-cinematic-hero") {
                val hue = normalizeHue(tile.seed)
                val heroHeight = 250.dp + statusBarTop
                Column(Modifier.fillMaxWidth()) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(heroHeight),
                    ) {
                        val art = heroArt
                        if (art != null) {
                            Image(
                                bitmap = art,
                                contentDescription = tile.title,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxSize(),
                            )
                            Canvas(Modifier.fillMaxSize()) {
                                drawRect(
                                    Brush.verticalGradient(
                                        0.0f to Bg.copy(alpha = 0.65f),
                                        0.30f to Color.Transparent,
                                        0.58f to Bg.copy(alpha = 0.68f),
                                        0.86f to Bg.copy(alpha = 0.94f),
                                        1.0f to Bg,
                                    ),
                                )
                            }
                        } else {
                            val glowA = Color.hsl(hue.toFloat(), 0.48f, 0.24f)
                            val glowB = Color.hsl(((hue + 48) % 360).toFloat(), 0.54f, 0.12f)
                            Canvas(Modifier.fillMaxSize()) {
                                drawRect(
                                    Brush.verticalGradient(
                                        0.0f to glowA,
                                        0.58f to glowB,
                                        1.0f to Bg,
                                    ),
                                )
                                drawCircle(
                                    brush = Brush.radialGradient(
                                        0.0f to Color.hsl(((hue + 140) % 360).toFloat(), 0.60f, 0.48f, alpha = 0.22f),
                                        1.0f to Color.Transparent,
                                        center = Offset(size.width * 0.78f, size.height * 0.25f),
                                        radius = size.width * 0.65f,
                                    ),
                                    radius = size.width * 0.65f,
                                    center = Offset(size.width * 0.78f, size.height * 0.25f),
                                )
                            }
                        }

                        Column(
                            modifier = Modifier
                                .align(Alignment.BottomStart)
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp, vertical = 14.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            WatchKindPill(watchKindWord(tile.kind))
                            Text(
                                text = tile.title,
                                color = Ink,
                                fontSize = 34.sp,
                                lineHeight = 38.sp,
                                fontFamily = FontFamily.SansSerif,
                                fontWeight = FontWeight.Bold,
                                letterSpacing = (-0.9).sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                SavedMark(tile, size = 6.dp)
                                val joined = metadataParts.joinToString(" · ")
                                if (joined.isNotBlank()) {
                                    Text(
                                        text = joined,
                                        color = Ink.copy(alpha = 0.80f),
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (displayRating != null) {
                                    if (joined.isNotBlank()) {
                                        Text("·", color = Dim, fontSize = 13.sp)
                                    }
                                    Text(
                                        text = "★ $displayRating",
                                        color = Warn,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }

                    // Primary Pearl Play/Resume pill + Cast & More icon buttons
                    if (primaryEntry != null) {
                        val playLabel = when {
                            tile.kind == LibraryKind.Series && primaryResume != null -> "Resume ${primaryEntry.episodeLabel}"
                            tile.kind == LibraryKind.Series -> "Play ${primaryEntry.episodeLabel}"
                            primaryResume != null -> "Resume"
                            else -> "Play"
                        }
                        val primaryQueueItem = remember(primaryEntry, tile, effectiveImdb, posterFallbackUrl) {
                            VideoQueueItem.fromEntry(
                                entry = primaryEntry,
                                showTitle = tile.title,
                                imdbId = effectiveImdb.orEmpty(),
                                posterUrl = posterFallbackUrl.orEmpty(),
                            )
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp)
                                .padding(top = 4.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            HeroPrimaryButton(
                                text = playLabel,
                                icon = PlayIcon,
                                shape = RoundedCornerShape(16.dp),
                                onClick = {
                                    if (tile.kind == LibraryKind.Series && seriesQueueItems.isNotEmpty()) {
                                        val startIdx = seriesQueueItems
                                            .indexOfFirst { it.entry?.key == primaryEntry.key }
                                            .coerceAtLeast(0)
                                        model.startVideoQueue(
                                            items = seriesQueueItems,
                                            startIndex = startIdx,
                                            shuffle = false,
                                            label = tile.title,
                                        )
                                    } else {
                                        model.playEntryOrCascade(
                                            entry = primaryEntry,
                                            tile = tile,
                                            fallbackImdb = effectiveImdb,
                                            startPositionMs = primaryResume?.positionMs,
                                        )
                                    }
                                },
                                modifier = Modifier.weight(1f, fill = false).height(50.dp),
                            )
                            if (!primaryEntry.locked && titlePinEntries.any { !it.local && !it.pinned }) {
                                Box(
                                    modifier = Modifier
                                        .size(50.dp)
                                        .cardSurface(CircleShape)
                                        .semantics { contentDescription = if (isSeriesTile) "Download all episodes" else "Download" }
                                        .clickable {
                                            if (isSeriesTile) model.pinEntries(titlePinEntries, on = true) else model.pinEntry(primaryEntry)
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(DownloadIcon, null, tint = Ink, modifier = Modifier.size(20.dp))
                                }
                            }
                            if (!primaryEntry.locked) {
                                Box(
                                    modifier = Modifier
                                        .size(50.dp)
                                        .cardSurface(CircleShape)
                                        .semantics { contentDescription = "Cast to TV" }
                                        .clickable {
                                            model.openTvsPickerForEntry(
                                                primaryEntry,
                                                history[primaryEntry.key]?.takeIf { it.partial }?.positionMs ?: 0L,
                                            )
                                        },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(CastIcon, null, tint = Ink, modifier = Modifier.size(20.dp))
                                }
                            }
                            Box {
                                Box(
                                    modifier = Modifier
                                        .size(50.dp)
                                        .cardSurface(CircleShape)
                                        .semantics { contentDescription = "More options" }
                                        .clickable { primaryMenuOpen = true },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(MoreVertIcon, null, tint = Ink, modifier = Modifier.size(20.dp))
                                }
                                DropdownMenu(
                                    expanded = primaryMenuOpen,
                                    onDismissRequest = { primaryMenuOpen = false },
                                ) {
                                    if (!primaryEntry.locked) {
                                        DropdownMenuItem(
                                            text = { Text("Add to queue") },
                                            onClick = {
                                                primaryMenuOpen = false
                                                model.enqueueVideo(primaryQueueItem)
                                            },
                                        )
                                        if (activeVideo != null) {
                                            DropdownMenuItem(
                                                text = { Text("Play next") },
                                                onClick = {
                                                    primaryMenuOpen = false
                                                    model.enqueueVideo(primaryQueueItem, playNext = true)
                                                },
                                            )
                                        }
                                        if (titleDownloading.isNotEmpty()) {
                                            DropdownMenuItem(
                                                text = { Text(downloadingLabel(titleDownloading)) },
                                                onClick = {},
                                                enabled = false,
                                            )
                                        }
                                        if (titlePinEntries.any { it.pinned }) {
                                            DropdownMenuItem(
                                                text = { Text("Remove download") },
                                                onClick = {
                                                    primaryMenuOpen = false
                                                    if (isSeriesTile) model.pinEntries(titlePinEntries, on = false) else model.pinEntry(primaryEntry, on = false)
                                                },
                                            )
                                        }
                                        if (primaryDownload != null) {
                                            DropdownMenuItem(
                                                text = { Text("Stop saving to Downloads") },
                                                onClick = {
                                                    primaryMenuOpen = false
                                                    model.cancelDownload(primaryEntry.key)
                                                },
                                            )
                                        } else {
                                            DropdownMenuItem(
                                                text = { Text("Save file to Downloads") },
                                                onClick = {
                                                    primaryMenuOpen = false
                                                    model.exportEntryToDownloads(primaryEntry, primaryEntry.title)
                                                },
                                            )
                                        }
                                    }
                                    if (primaryEntry.magnetUrl.isNotBlank()) {
                                        DropdownMenuItem(
                                            text = { Text("Copy link") },
                                            onClick = {
                                                primaryMenuOpen = false
                                                copyText(primaryEntry.magnetUrl)
                                                model.notice.value = "Link copied"
                                            },
                                        )
                                    }
                                    if (!primaryEntry.local && primaryEntry.cachedBytes > 0L) {
                                        DropdownMenuItem(
                                            text = { Text("Free up cache") },
                                            onClick = {
                                                primaryMenuOpen = false
                                                model.clearCache(primaryEntry.key)
                                            },
                                        )
                                    }
                                    if (primaryCanDelete) {
                                        DropdownMenuItem(
                                            text = { Text("Delete", color = Danger) },
                                            onClick = {
                                                primaryMenuOpen = false
                                                model.removeChannelEntry(primaryEntry.key)
                                            },
                                        )
                                    }
                                }
                            }
                        }

                        TitleRipeness(tile, modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp))
                        // Wave 1 #1: Calm 12sp tabular Truth Line in a 44dp touch target directly under warm Pearl CTA
                        CalmProvenanceTruthLine(
                            summary = videoProvenance,
                            onClick = { showProvenance = true },
                            centered = false,
                            modifier = Modifier.padding(horizontal = 8.dp),
                        )

                        val supportsExternalSources = tile.kind == LibraryKind.Movie || tile.kind == LibraryKind.Series
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp)
                                .padding(top = 10.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (tile.kind == LibraryKind.Series && seriesQueueItems.size > 1) {
                                HeroGlassButton(
                                    text = "Shuffle",
                                    icon = ShuffleIcon,
                                    shape = PillShape,
                                    onClick = {
                                        model.startVideoQueue(
                                            items = seriesQueueItems,
                                            startIndex = 0,
                                            shuffle = true,
                                            label = tile.title,
                                        )
                                    },
                                    modifier = Modifier.weight(1f).heightIn(min = 42.dp),
                                )
                            } else if (!primaryEntry.locked) {
                                HeroGlassButton(
                                    text = "Queue",
                                    icon = QueueMusicIcon,
                                    shape = PillShape,
                                    onClick = { model.enqueueVideo(primaryQueueItem) },
                                    modifier = Modifier.weight(1f).heightIn(min = 42.dp),
                                )
                            }
                            if (supportsExternalSources) {
                                HeroGlassButton(
                                    text = "Sources",
                                    icon = GlobeIcon,
                                    shape = PillShape,
                                    onClick = {
                                        model.openSourcesForTitle(
                                            tile = tile,
                                            primaryEntry = primaryEntry,
                                            fallbackImdb = effectiveImdb,
                                        )
                                    },
                                    modifier = Modifier.weight(1f).heightIn(min = 42.dp),
                                )
                            }
                        }

                        if (primaryResume != null && primaryResume.durationMs > 0L) {
                            val left = formatTimeLeft(primaryResume.durationMs - primaryResume.positionMs)
                            val frac = (primaryResume.positionMs.toFloat() / primaryResume.durationMs).coerceIn(0.03f, 1f)
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 20.dp)
                                    .padding(top = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                LinearProgressIndicator(
                                    progress = { frac },
                                    modifier = Modifier.fillMaxWidth().height(3.dp).clip(PillShape),
                                    color = Pearl,
                                    trackColor = GlassBorder,
                                )
                                Text(left, color = Dim, fontSize = 12.sp)
                            }
                        }
                    }

                    // Rich Cinemeta synopsis, subtle inline genres, and cast line
                    val meta = titleMeta
                    if (meta != null && (meta.genres.isNotEmpty() || meta.description.isNotBlank() || meta.cast.isNotEmpty())) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp)
                                .padding(top = 16.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (meta.genres.isNotEmpty()) {
                                Text(
                                    text = meta.genres.take(4).joinToString(" · "),
                                    color = Dim,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            if (meta.description.isNotBlank()) {
                                Text(
                                    text = meta.description,
                                    color = Ink.copy(alpha = 0.84f),
                                    fontSize = 13.5.sp,
                                    lineHeight = 20.sp,
                                    maxLines = if (synopsisExpanded) 12 else 3,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.clickable { synopsisExpanded = !synopsisExpanded },
                                )
                            }
                            if (meta.cast.isNotEmpty()) {
                                Text(
                                    text = "Starring ${meta.cast.take(4).joinToString(", ")}",
                                    color = Dim,
                                    fontSize = 12.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }

            if (tile.kind == LibraryKind.Series) {
                val activeSeasons = if (allSeasons.isNotEmpty()) allSeasons else seasons
                val activeSeason = if (selectedCatalogSeason in activeSeasons) {
                    selectedCatalogSeason
                } else {
                    activeSeasons.firstOrNull().orEmpty()
                }
                if (activeSeasons.size > 1) {
                    item(key = "season-pills") {
                        LazyRow(
                            modifier = Modifier.fillMaxWidth(),
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            items(activeSeasons, key = { "season-$it" }) { s ->
                                WatchChip(formatSeasonLabel(s), selected = activeSeason == s, onClick = {
                                    selectedSeason = s
                                    selectedCatalogSeason = s
                                })
                            }
                        }
                    }
                }
                val seasonEpisodes = episodes.filter { activeSeasons.size <= 1 || it.seasonLabel == activeSeason }
                val seasonNum = activeSeason.removePrefix("S").toIntOrNull()
                val seasonCatalogEpisodes = extraCatalogEpisodes.filter { ep ->
                    activeSeasons.size <= 1 || (seasonNum != null && ep.season == seasonNum)
                }
                val totalSeasonCount = seasonEpisodes.size + seasonCatalogEpisodes.size
                item(key = "episodes-head") {
                    SectionHeader(
                        title = if (activeSeasons.size > 1 && activeSeason.isNotBlank()) {
                            "${formatSeasonLabel(activeSeason)} · ${plural(totalSeasonCount, "Episode", "Episodes")}"
                        } else {
                            "Episodes"
                        },
                    )
                }
                items(seasonEpisodes, key = { it.key }) { episode ->
                    val epCode = episode.episodeLabel
                    val epMeta = if (episode.season != null && episode.episode != null) {
                        titleMeta?.episodes?.get(episode.season to episode.episode)
                    } else {
                        null
                    }
                    val resolvedTitle = epMeta?.name?.takeIf { it.isNotBlank() }
                        ?: cleanEpisodeFallbackTitle(episode, tile.title, epCode)
                    val dlName = if (episode.title.contains(epCode, ignoreCase = true)) episode.title else "${episode.title} $epCode"
                    val queueItem = VideoQueueItem.fromEntry(
                        entry = episode,
                        showTitle = tile.title,
                        subtitle = resolvedTitle,
                        imdbId = effectiveImdb.orEmpty(),
                        posterUrl = epMeta?.thumbnailUrl?.takeIf { it.isNotBlank() } ?: posterFallbackUrl.orEmpty(),
                    )
                    CleanEpisodeRow(
                        model = model,
                        entry = episode,
                        epCode = epCode,
                        title = resolvedTitle,
                        episodeMeta = epMeta,
                        progress = history[episode.key],
                        download = downloads[episode.key],
                        downloadName = dlName,
                        canDelete = status?.let { it.writable && it.channel.isNotEmpty() && it.channel == episode.source } == true,
                        onPlay = {
                            val idx = seriesQueueItems.indexOfFirst { it.entry?.key == episode.key }
                            if (idx >= 0 && seriesQueueItems.isNotEmpty()) {
                                model.startVideoQueue(
                                    items = seriesQueueItems,
                                    startIndex = idx,
                                    shuffle = false,
                                    label = tile.title,
                                )
                            } else {
                                model.playEntryOrCascade(
                                    entry = episode,
                                    tile = tile,
                                    fallbackImdb = effectiveImdb,
                                )
                            }
                        },
                        onSources = {
                            model.openSourcesForEntry(
                                entry = episode,
                                tile = tile,
                                fallbackImdb = effectiveImdb,
                            )
                        },
                        onAddToQueue = { model.enqueueVideo(queueItem) },
                        onPlayNext = if (activeVideo != null) {
                            { model.enqueueVideo(queueItem, playNext = true) }
                        } else {
                            null
                        },
                    )
                }
                if (seasonCatalogEpisodes.isNotEmpty() && !effectiveImdb.isNullOrBlank()) {
                    items(seasonCatalogEpisodes, key = { "cat-ep-${it.season}-${it.episode}" }) { catEp ->
                        val catQueueItem = VideoQueueItem.fromCatalogEpisode(
                            imdbId = effectiveImdb,
                            showTitle = tile.title,
                            year = displayYearInt,
                            ep = catEp,
                            posterUrl = catEp.thumbnail.ifBlank { posterFallbackUrl.orEmpty() },
                        )
                        CatalogEpisodeRow(
                            ep = catEp,
                            onPlay = {
                                val idx = seriesQueueItems.indexOfFirst {
                                    it.season == catEp.season && it.episode == catEp.episode
                                }
                                if (idx >= 0 && seriesQueueItems.isNotEmpty()) {
                                    model.startVideoQueue(
                                        items = seriesQueueItems,
                                        startIndex = idx,
                                        shuffle = false,
                                        label = tile.title,
                                    )
                                } else {
                                    model.playAnyTitle(
                                        id = catEp.id,
                                        imdbId = effectiveImdb,
                                        type = "series",
                                        title = tile.title,
                                        year = displayYearInt,
                                        season = catEp.season,
                                        episode = catEp.episode,
                                    )
                                }
                            },
                            onQueue = { model.enqueueVideo(catQueueItem) },
                            onSources = {
                                model.openSourcesPicker(
                                    id = catEp.id,
                                    imdbId = effectiveImdb,
                                    type = "series",
                                    title = tile.title,
                                    year = displayYearInt,
                                    season = catEp.season,
                                    episode = catEp.episode,
                                )
                            },
                        )
                    }
                }
            } else if (tile.items.size > 1) {
                item(key = "versions-head") { SectionHeader("Versions") }
                items(tile.items, key = { it.entry.key }) { item ->
                    val entry = item.entry
                    val versionQueueItem = VideoQueueItem.fromEntry(
                        entry = entry,
                        showTitle = tile.title,
                        imdbId = effectiveImdb.orEmpty(),
                        posterUrl = posterFallbackUrl.orEmpty(),
                    )
                    FileVersionRow(
                        model = model,
                        entry = entry,
                        label = entry.title,
                        subTitle = null,
                        progress = history[entry.key],
                        download = downloads[entry.key],
                        downloadName = entry.title,
                        canDelete = status?.let { it.writable && it.channel.isNotEmpty() && it.channel == entry.source } == true,
                        onAddToQueue = { model.enqueueVideo(versionQueueItem) },
                        onPlayNext = if (activeVideo != null) {
                            { model.enqueueVideo(versionQueueItem, playNext = true) }
                        } else {
                            null
                        },
                    )
                }
            } else if (primaryEntry != null) {
                item(key = "single-file-note") {
                    val savedHere = isSaved(primaryEntry)
                    val dl = primaryDownload
                    val note = buildList {
                        primaryEntry.size.takeIf { it > 0L }?.let { add(formatBytes(it)) }
                        when {
                            primaryEntry.locked -> add("Subscriber pass needed")
                            dl != null && dl.total > 0L -> add("Saving to Downloads ${(dl.bytes * 100L / dl.total).coerceIn(0L, 100L)}%")
                            dl != null -> add("Saving to Downloads ${formatBytes(dl.bytes)}")
                            isDownloading(primaryEntry) -> add(downloadingLabel(listOf(primaryEntry)))
                            savedHere -> add("Saved on device")
                            primaryEntry.cachedBytes > 0L -> add("Partly cached")
                            else -> add("Streams over swarm")
                        }
                    }.joinToString(" · ")
                    if (note.isNotBlank()) {
                        Column(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(note, color = if (savedHere) Accent else Dim, fontSize = 12.sp)
                            if (dl != null || isDownloading(primaryEntry)) {
                                EntryProgressBar(primaryEntry, primaryResume, dl)
                            }
                        }
                    }
                }
            }

            if (isSimilarEligible && (similarState.second || similarState.first.isNotEmpty())) {
                item(key = "title-similar-titles") {
                    SimilarTitlesShelf(
                        items = similarState.first,
                        loading = similarState.second,
                        onOpenItem = { sim -> model.openCinemaDetail(sim.toCinemaDiscoverItem()) },
                        modifier = Modifier.padding(top = 12.dp),
                    )
                }
            }
        }

        // Floating circular Back button over top-left of backdrop
        Box(
            modifier = Modifier
                .align(Alignment.TopStart)
                .statusBarsPadding()
                .padding(start = 16.dp, top = 8.dp)
                .size(38.dp)
                .clip(CircleShape)
                .background(Bg.copy(alpha = 0.56f))
                .border(StrokeHairline, OverVideoEdge, CircleShape)
                .semantics { contentDescription = "Back" }
                .clickable(onClick = onBack),
            contentAlignment = Alignment.Center,
        ) {
            Icon(BackIcon, null, tint = Ink, modifier = Modifier.size(19.dp))
        }

        if (showProvenance) {
            ProvenanceBottomSheet(
                title = tile.title,
                summary = videoProvenance,
                checking = probingSources,
                checkError = probeError,
                onCheckSources = if (primaryEntry != null) {
                    {
                        if (!probingSources) {
                            probingSources = true
                            probeError = null
                            provenanceScope.launch {
                                val res = model.loopbackApi.entryInfo(primaryEntry.key, read = true)
                                probingSources = false
                                res.onSuccess { info ->
                                    if (info.media != null) {
                                        probedMedia = info.media
                                        mediaDeferred = false
                                    } else {
                                        mediaDeferred = info.mediaDeferred
                                        probeError = "Peers did not return file header yet. Try again shortly."
                                    }
                                }.onFailure { err ->
                                    probeError = err.message ?: "Could not check file sources right now."
                                }
                            }
                        }
                    }
                } else {
                    null
                },
                onDismiss = { showProvenance = false },
            )
        }
    }
}

@Composable
private fun CleanEpisodeRow(
    model: AppModel,
    entry: Entry,
    epCode: String,
    title: String,
    episodeMeta: CinemaEpisodeMeta?,
    progress: WatchProgress?,
    download: DownloadProgress?,
    downloadName: String,
    canDelete: Boolean,
    onPlay: () -> Unit = { model.playEntry(entry) },
    onSources: (() -> Unit)? = null,
    onAddToQueue: (() -> Unit)? = null,
    onPlayNext: (() -> Unit)? = null,
) {
    var menu by remember { mutableStateOf(false) }
    val copyText = rememberCopyText()
    val savedHere = isSaved(entry)
    val watched = progress != null && !progress.partial && progress.positionMs > 0L
    val shortBadge = entry.episode?.let { "E$it" } ?: epCode
    val thumbUrl = episodeMeta?.thumbnailUrl?.takeIf { it.isNotBlank() }
    val thumbBitmap by produceState<ImageBitmap?>(
        initialValue = thumbUrl?.let { ExternalImageCache.get(it) },
        key1 = thumbUrl,
    ) {
        value = if (thumbUrl != null) ExternalImageCache.load(thumbUrl) else null
    }
    val watchFrac = if (progress?.partial == true && progress.durationMs > 0L) {
        (progress.positionMs.toFloat() / progress.durationMs.toFloat()).coerceIn(0.04f, 1f)
    } else {
        0f
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp)
            .cardSurface(CardShape)
            .clickable { onPlay() },
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 10.dp, end = 4.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Crisp 16:9 episode still thumbnail (112x63dp) with bottom watch progress bar
            val thumbShape = RoundedCornerShape(8.dp)
            Box(
                modifier = Modifier
                    .width(112.dp)
                    .height(63.dp)
                    .clip(thumbShape)
                    .background(CardElevated)
                    .opticalFrame(thumbShape),
                contentAlignment = Alignment.Center,
            ) {
                val loadedStill = thumbBitmap
                if (loadedStill != null) {
                    Image(
                        bitmap = loadedStill,
                        contentDescription = title,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    Text(
                        text = shortBadge,
                        color = Dim,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace,
                    )
                }
                if (watchFrac > 0f) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomStart)
                            .fillMaxWidth()
                            .height(2.5.dp)
                            .background(Bg.copy(alpha = 0.65f)),
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxHeight()
                                .fillMaxWidth(watchFrac)
                                .background(Pearl),
                        )
                    }
                }
            }

            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = shortBadge,
                        color = Dim,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace,
                    )
                    if (watched) {
                        Icon(CheckIcon, "Watched", tint = Accent, modifier = Modifier.size(13.dp))
                    } else if (savedHere && !entry.locked) {
                        Box(
                            modifier = Modifier
                                .size(5.dp)
                                .clip(CircleShape)
                                .background(Accent),
                        )
                    }
                    val statusSub = when {
                        entry.locked -> "Pass needed"
                        download != null && download.total > 0L -> "${(download.bytes * 100L / download.total).coerceIn(0L, 100L)}%"
                        isDownloading(entry) -> downloadingLabel(listOf(entry))
                        download != null -> formatBytes(download.bytes)
                        progress?.partial == true && progress.durationMs > 0L -> formatTimeLeft(progress.durationMs - progress.positionMs)
                        else -> ""
                    }
                    if (statusSub.isNotBlank()) {
                        Text(
                            text = "· $statusSub",
                            color = if (entry.locked) Danger else Dim,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                Text(
                    text = title,
                    color = Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val overview = episodeMeta?.overview?.takeIf { it.isNotBlank() }
                if (overview != null) {
                    Text(
                        text = overview,
                        color = Dim,
                        fontSize = 11.5.sp,
                        lineHeight = 15.sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            if (onSources != null) {
                CinemaIcon(GlobeIcon, "Sources", Dim) { onSources() }
            }
            Box {
                CinemaIcon(MoreVertIcon, "Episode options", Dim) { menu = true }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    if (onSources != null) {
                        DropdownMenuItem(
                            text = { Text("Choose source") },
                            onClick = {
                                menu = false
                                onSources()
                            },
                        )
                    }
                    if (!entry.locked) {
                        if (onAddToQueue != null) {
                            DropdownMenuItem(
                                text = { Text("Add to queue") },
                                onClick = {
                                    menu = false
                                    onAddToQueue()
                                },
                            )
                        }
                        if (onPlayNext != null) {
                            DropdownMenuItem(
                                text = { Text("Play next") },
                                onClick = {
                                    menu = false
                                    onPlayNext()
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text("Cast to TV") },
                            onClick = {
                                menu = false
                                model.openTvsPickerForEntry(entry, progress?.takeIf { it.partial }?.positionMs ?: 0L)
                            },
                        )
                        if (!entry.local && !entry.pinned) {
                            DropdownMenuItem(
                                text = { Text("Download") },
                                onClick = { menu = false; model.pinEntry(entry) },
                            )
                        }
                        if (entry.pinned) {
                            DropdownMenuItem(
                                text = { Text("Remove download") },
                                onClick = { menu = false; model.pinEntry(entry, on = false) },
                            )
                        }
                        if (download != null) {
                            DropdownMenuItem(
                                text = { Text("Stop saving to Downloads") },
                                onClick = { menu = false; model.cancelDownload(entry.key) },
                            )
                        } else {
                            DropdownMenuItem(
                                text = { Text("Save file to Downloads") },
                                onClick = { menu = false; model.exportEntryToDownloads(entry, downloadName) },
                            )
                        }
                    }
                    if (entry.magnetUrl.isNotBlank()) {
                        DropdownMenuItem(
                            text = { Text("Copy link") },
                            onClick = { menu = false; copyText(entry.magnetUrl); model.notice.value = "Link copied" },
                        )
                    }
                    if (!entry.local && entry.cachedBytes > 0L) {
                        DropdownMenuItem(
                            text = { Text("Free up cache") },
                            onClick = { menu = false; model.clearCache(entry.key) },
                        )
                    }
                    if (canDelete) {
                        DropdownMenuItem(
                            text = { Text("Delete", color = Danger) },
                            onClick = { menu = false; model.removeChannelEntry(entry.key) },
                        )
                    }
                }
            }
        }
        if (download != null || isDownloading(entry)) {
            EntryProgressBar(entry, progress, download)
        }
    }
}

@Composable
private fun FileVersionRow(
    model: AppModel,
    entry: Entry,
    label: String,
    subTitle: String?,
    progress: WatchProgress?,
    download: DownloadProgress?,
    downloadName: String,
    canDelete: Boolean,
    onAddToQueue: (() -> Unit)? = null,
    onPlayNext: (() -> Unit)? = null,
) {
    var menu by remember { mutableStateOf(false) }
    val copyText = rememberCopyText()
    val savedHere = isSaved(entry)
    val stateText = when {
        entry.locked -> "Subscriber pass needed"
        download != null && download.total > 0L -> "Saving to Downloads ${(download.bytes * 100L / download.total).coerceIn(0L, 100L)}%"
        download != null -> "Saving to Downloads ${formatBytes(download.bytes)}"
        isDownloading(entry) -> downloadingLabel(listOf(entry))
        savedHere -> "Saved on device"
        entry.cachedBytes > 0L -> "Partly cached"
        else -> "Streams over swarm"
    }

    Column(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp)
            .cardSurface(CardShape)
            .clickable { model.playEntry(entry) },
    ) {
        Row(
            Modifier.padding(start = 14.dp, end = 4.dp, top = 11.dp, bottom = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(label, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (!subTitle.isNullOrBlank()) {
                    Text(subTitle, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (savedHere && !entry.locked) Box(Modifier.size(5.dp).background(Accent, CircleShape))
                    Text(
                        listOfNotNull(
                            entry.size.takeIf { it > 0L }?.let { formatBytes(it) },
                            stateText,
                            progress?.takeIf { it.partial && it.durationMs > 0L }?.let { formatTimeLeft(it.durationMs - it.positionMs) },
                        ).joinToString(" · "),
                        color = if (entry.locked) Danger else if (savedHere) Accent else Dim,
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Box {
                CinemaIcon(MoreVertIcon, "Version options", Dim) { menu = true }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    if (!entry.locked) {
                        if (onAddToQueue != null) {
                            DropdownMenuItem(
                                text = { Text("Add to queue") },
                                onClick = {
                                    menu = false
                                    onAddToQueue()
                                },
                            )
                        }
                        if (onPlayNext != null) {
                            DropdownMenuItem(
                                text = { Text("Play next") },
                                onClick = {
                                    menu = false
                                    onPlayNext()
                                },
                            )
                        }
                        DropdownMenuItem(
                            text = { Text("Cast to TV") },
                            onClick = {
                                menu = false
                                model.openTvsPickerForEntry(entry, progress?.takeIf { it.partial }?.positionMs ?: 0L)
                            },
                        )
                        if (!entry.local && !entry.pinned) {
                            DropdownMenuItem(
                                text = { Text("Download") },
                                onClick = { menu = false; model.pinEntry(entry) },
                            )
                        }
                        if (entry.pinned) {
                            DropdownMenuItem(
                                text = { Text("Remove download") },
                                onClick = { menu = false; model.pinEntry(entry, on = false) },
                            )
                        }
                        if (download != null) {
                            DropdownMenuItem(
                                text = { Text("Stop saving to Downloads") },
                                onClick = { menu = false; model.cancelDownload(entry.key) },
                            )
                        } else {
                            DropdownMenuItem(
                                text = { Text("Save file to Downloads") },
                                onClick = { menu = false; model.exportEntryToDownloads(entry, downloadName) },
                            )
                        }
                    }
                    if (entry.magnetUrl.isNotBlank()) {
                        DropdownMenuItem(
                            text = { Text("Copy link") },
                            onClick = { menu = false; copyText(entry.magnetUrl); model.notice.value = "Link copied" },
                        )
                    }
                    if (!entry.local && entry.cachedBytes > 0L) {
                        DropdownMenuItem(
                            text = { Text("Free up cache") },
                            onClick = { menu = false; model.clearCache(entry.key) },
                        )
                    }
                    if (canDelete) {
                        DropdownMenuItem(
                            text = { Text("Delete", color = Danger) },
                            onClick = { menu = false; model.removeChannelEntry(entry.key) },
                        )
                    }
                }
            }
        }
        EntryProgressBar(entry, progress, download)
    }
}

@Composable
private fun EntryProgressBar(entry: Entry, progress: WatchProgress?, dl: DownloadProgress?) {
    val fraction = when {
        dl != null && dl.total > 0L -> (dl.bytes.toFloat() / dl.total).coerceAtLeast(0.02f)
        progress?.partial == true && progress.durationMs > 0L -> progress.positionMs.toFloat() / progress.durationMs
        !entry.local && entry.size > 0L && entry.cachedBytes in 1 until entry.size -> entry.cachedBytes.toFloat() / entry.size
        else -> 0f
    }
    if (fraction > 0f) {
        LinearProgressIndicator(
            progress = { fraction.coerceIn(0f, 1f) },
            modifier = Modifier.fillMaxWidth().height(2.dp),
            color = if (dl != null) Accent else if (progress?.partial == true) Brand else Accent,
            trackColor = Line,
        )
    }
}

@Composable
private fun CatalogEpisodeRow(
    ep: CatalogEpisode,
    onPlay: () -> Unit,
    onQueue: () -> Unit,
    onSources: () -> Unit,
) {
    Column(modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp)) {
        NetflixEpisodeCard(
            ep = ep,
            onPlay = onPlay,
            onQueue = onQueue,
            onSources = onSources,
        )
        HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
    }
}
