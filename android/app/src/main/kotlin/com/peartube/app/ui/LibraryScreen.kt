package com.peartube.app.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.LibrarySubTab
import com.peartube.app.LibraryTile
import com.peartube.app.PeekTarget
import com.peartube.app.Screen
import com.peartube.app.WatchProgress
import com.peartube.app.onThisPhone
import com.peartube.app.plural
import com.peartube.app.savedTitle
import com.peartube.app.sortTitleKey
import com.peartube.app.watchedTitle
import java.util.Locale

internal enum class CinemaGridSort(val label: String) {
    Title("A–Z"),
    Year("Year"),
}

/** My list's state chips (design at-6). */
internal enum class MyListShow(val label: String) {
    All("All"),
    Saved("Saved"),
    OnPhone("On this phone"),
    Watched("Watched"),
}

/** The whole filter state of Watch › My list: the kind (null: every kind), the state chip and the order. */
internal data class MyListFilter(
    val kind: LibrarySubTab? = null,
    val show: MyListShow = MyListShow.All,
    val sort: CinemaGridSort = CinemaGridSort.Title,
)

private fun LibrarySubTab.libraryKind(): LibraryKind = when (this) {
    LibrarySubTab.Movies -> LibraryKind.Movie
    LibrarySubTab.Series -> LibraryKind.Series
    LibrarySubTab.Videos -> LibraryKind.Clip
}

/** The rows of My list under [filter]; its empty state reads the same list. A title with no year sorts last by Year. */
internal fun myListTitles(
    filter: MyListFilter,
    videos: List<LibraryTile>,
    history: Map<String, WatchProgress>,
): List<LibraryTile> {
    val kind = filter.kind?.libraryKind()
    val aToZ = compareBy<LibraryTile>({ sortTitleKey(it.title) }, { it.title.lowercase(Locale.ROOT) })
    return videos.filter { tile ->
        (kind == null || tile.kind == kind) && when (filter.show) {
            MyListShow.All -> true
            MyListShow.Saved -> savedTitle(tile)
            MyListShow.OnPhone -> onThisPhone(tile)
            MyListShow.Watched -> watchedTitle(tile, history)
        }
    }.sortedWith(
        when (filter.sort) {
            CinemaGridSort.Title -> aToZ
            CinemaGridSort.Year -> compareBy<LibraryTile> { it.year?.take(4)?.toIntOrNull() == null }
                .thenByDescending { it.year?.take(4)?.toIntOrNull() ?: 0 }
                .then(aToZ)
        },
    )
}

/** What My list says when [filter] leaves no rows. */
internal fun myListEmptyText(filter: MyListFilter): String = when (filter.show) {
    MyListShow.Saved -> "Nothing saved on this device yet."
    MyListShow.OnPhone -> "Nothing is fully on this phone yet."
    MyListShow.Watched -> "Nothing watched yet."
    MyListShow.All -> when (filter.kind) {
        LibrarySubTab.Movies -> "No movies in your library yet."
        LibrarySubTab.Series -> "No TV shows in your library yet."
        LibrarySubTab.Videos -> "No videos in your library yet."
        null -> "No movies, shows or videos in your library yet."
    }
}

/** One My list row's facts: "Film · 1991", "Show · 2 seasons". */
internal fun myListFacts(tile: LibraryTile): String = when (tile.kind) {
    LibraryKind.Series -> {
        val seasons = tile.items.mapNotNull { it.entry.seasonLabel }.distinct().size
        "Show · " + if (seasons > 0) plural(seasons, "season", "seasons") else plural(tile.items.size, "episode", "episodes")
    }
    else -> listOfNotNull(watchKindWord(tile.kind), tile.year?.takeIf { it.isNotBlank() }).joinToString(" · ")
}

/**
 * Watch › My list (design at-6): the library's movies, TV shows and videos as rows, filtered by the state chips
 * All · Saved · On this phone · Watched, the kind pills Movies · TV Shows (· Videos when clips exist) and ordered
 * A–Z or by Year. Every row and the empty state come from [myListTitles]. Library music lives in Music › Library.
 */
@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
fun LibraryScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenTitle: (String) -> Unit,
    topPadding: Dp = 12.dp,
    bottomPadding: Dp = 28.dp,
) {
    val activeTab by model.libraryTab.collectAsState()
    val settings by model.settings.collectAsState()
    val status by model.status.collectAsState()
    val history by model.watchHistory.collectAsState()
    val haptics = LocalHapticFeedback.current
    var show by rememberSaveable { mutableStateOf(MyListShow.All) }
    var sort by rememberSaveable { mutableStateOf(CinemaGridSort.Title) }

    val visibleTabs = remember(catalog.clips.size) {
        if (catalog.clips.isNotEmpty()) {
            LibrarySubTab.entries
        } else {
            LibrarySubTab.entries.filterNot { it == LibrarySubTab.Videos }
        }
    }
    val filter = MyListFilter(kind = activeTab?.takeIf { it in visibleTabs }, show = show, sort = sort)
    val rows = remember(filter, catalog.videos, history) { myListTitles(filter, catalog.videos, history) }

    if (catalog.tiles.isEmpty()) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(top = topPadding, bottom = bottomPadding, start = 24.dp, end = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(72.dp)
                        .cardSurface(RoundedCornerShape(22.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(LibraryIcon, null, tint = Pearl, modifier = Modifier.size(34.dp))
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    text = "Your Library",
                    color = Ink,
                    fontSize = 22.sp,
                    fontFamily = FontFamily.SansSerif,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.6).sp,
                )
                Text(
                    text = if (settings.hasSources && status == null) {
                        "Connecting to your channels…"
                    } else {
                        "Follow a channel or paste a link to fill your library."
                    },
                    color = Dim,
                    fontSize = 14.sp,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(4.dp))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    HeroPrimaryButton(
                        text = "Add link",
                        icon = AddIcon,
                        shape = PillShape,
                        onClick = { model.openAddSheet() },
                    )
                    HeroGlassButton(
                        text = "Channels",
                        shape = PillShape,
                        onClick = { model.pushScreen(Screen.Settings) },
                    )
                }
            }
        }
        return
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(top = topPadding),
    ) {
        LazyRow(
            modifier = Modifier.fillMaxWidth().padding(top = 2.dp, bottom = 8.dp),
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(MyListShow.entries, key = { "show-${it.name}" }) { option ->
                WatchChip(option.label, selected = show == option, onClick = { show = option })
            }
        }
        LazyRow(
            modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            items(visibleTabs, key = { "ltab-${it.name}" }) { tab ->
                QuietFilterPill(
                    label = tab.label,
                    selected = filter.kind == tab,
                    onClick = { model.libraryTab.value = if (filter.kind == tab) null else tab },
                )
            }
            item(key = "sort-gap") { Spacer(Modifier.width(10.dp)) }
            items(CinemaGridSort.entries, key = { "sort-${it.name}" }) { option ->
                QuietFilterPill(label = option.label, selected = sort == option, onClick = { sort = option })
            }
        }
        if (show == MyListShow.OnPhone) {
            StorageShare(model, music = false, Modifier.padding(horizontal = 20.dp, vertical = 6.dp))
        }

        if (rows.isEmpty()) {
            Box(
                modifier = Modifier.weight(1f).fillMaxWidth().padding(horizontal = 24.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(myListEmptyText(filter), color = Dim, fontSize = 14.sp, textAlign = TextAlign.Center)
            }
            return
        }

        LazyColumn(
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(top = 2.dp, bottom = bottomPadding),
        ) {
            items(rows, key = { "my-list-${it.key}" }) { tile ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .combinedClickable(
                            onClick = { onOpenTitle(tile.key) },
                            onLongClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                model.openPeek(PeekTarget.LibraryTitle(tile))
                            },
                        )
                        .padding(horizontal = 20.dp, vertical = 8.dp),
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    PosterArt(
                        title = tile.title,
                        year = tile.year,
                        seed = tile.seed,
                        kindLabel = posterKindLabel(tile.kind),
                        imdb = tile.imdb,
                        cornerRadius = 8.dp,
                        borderless = true,
                        modifier = Modifier.width(56.dp),
                    )
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            text = tile.title,
                            color = Ink,
                            fontSize = 17.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                SavedMark(tile)
                                Text(myListFacts(tile), color = Dim, fontSize = 14.sp, maxLines = 1)
                            }
                            TitleRipeness(tile)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun QuietFilterPill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .height(30.dp)
            .clip(PillShape)
            .background(CardElevated)
            .then(
                if (selected) Modifier.border(0.75.dp, Pearl.copy(alpha = 0.45f), PillShape)
                else Modifier,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            text = label,
            color = if (selected) Ink else Dim,
            fontSize = 11.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
        )
    }
}

/**
 * Shared 2:3 cinema poster card used across Home, Library shelves, and Library grids.
 * Always renders 2 clean lines below the poster so every grid row has identical vertical alignment.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun CinemaPosterCard(
    tile: LibraryTile,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
    onLongClick: (() -> Unit)? = null,
) {
    val seasonsCount = remember(tile) {
        if (tile.kind == LibraryKind.Series) {
            tile.items.mapNotNull { it.entry.seasonLabel }.distinct().size
        } else {
            0
        }
    }
    val sub = remember(tile, seasonsCount) {
        when (tile.kind) {
            LibraryKind.Movie -> tile.year?.takeIf { it.isNotBlank() } ?: "Movie"
            LibraryKind.Series -> if (seasonsCount > 0) {
                plural(seasonsCount, "Season", "Seasons")
            } else {
                plural(tile.items.size, "Episode", "Episodes")
            }
            LibraryKind.Clip -> tile.year?.takeIf { it.isNotBlank() } ?: "Video"
            LibraryKind.Album -> tile.artist.ifBlank { "Album" }
        }
    }
    Column(
        modifier = modifier.combinedClickable(
            onClick = onOpen,
            onLongClick = onLongClick,
        ),
        verticalArrangement = Arrangement.spacedBy(5.dp),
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
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            SavedMark(tile)
            Text(
                text = sub,
                color = Dim,
                fontSize = 11.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun LibraryPosterGridCard(
    tile: LibraryTile,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
    onLongClick: (() -> Unit)? = null,
) = CinemaPosterCard(tile = tile, onOpen = onOpen, modifier = modifier, onLongClick = onLongClick)
