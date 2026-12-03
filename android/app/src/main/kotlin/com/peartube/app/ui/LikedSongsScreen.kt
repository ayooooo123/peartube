package com.peartube.app.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.FavoriteArtistReducer
import com.peartube.app.LibraryCatalog
import com.peartube.app.Room
import com.peartube.app.SavedSongRecord
import com.peartube.app.TrackMenuTarget
import com.peartube.app.YtmArtistSummary
import com.peartube.app.canonicalSongId
import com.peartube.app.fold
import com.peartube.app.plural
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Tactile 1-tap heart toggle with spring pop and light haptic feedback.
 * Minimum 40-44dp hit target while staying visually light on dark OLED surfaces.
 */
@Composable
fun LikeSongButton(
    liked: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
    touchSize: Dp = 44.dp,
    iconSize: Dp = 20.dp,
    unlikedTint: Color = Dim.copy(alpha = 0.65f),
) {
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val scale = remember { Animatable(1f) }

    Box(
        modifier = modifier
            .size(touchSize)
            .clip(CircleShape)
            .semantics {
                role = Role.Button
                contentDescription = if (liked) "Remove from Liked Songs" else "Like song"
            }
            .clickable {
                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                val willLike = !liked
                onToggle()
                if (willLike) {
                    scope.launch {
                        scale.snapTo(0.84f)
                        scale.animateTo(
                            targetValue = 1.24f,
                            animationSpec = spring(
                                dampingRatio = Spring.DampingRatioMediumBouncy,
                                stiffness = Spring.StiffnessMedium,
                            ),
                        )
                        scale.animateTo(
                            targetValue = 1f,
                            animationSpec = spring(
                                dampingRatio = Spring.DampingRatioNoBouncy,
                                stiffness = Spring.StiffnessMediumLow,
                            ),
                        )
                    }
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = if (liked) HeartFilledIcon else HeartOutlineIcon,
            contentDescription = null,
            tint = if (liked) BrandHover else unlikedTint,
            modifier = Modifier
                .size(iconSize)
                .graphicsLayer {
                    scaleX = scale.value
                    scaleY = scale.value
                },
        )
    }
}

/**
 * Bespoke LUMEN OLED Liked Songs emblem: deep obsidian-violet surface with hairline brand rim
 * and luminous filled heart mark.
 */
@Composable
fun LikedSongsEmblem(
    modifier: Modifier = Modifier,
    size: Dp = 56.dp,
    cornerRadius: Dp = 10.dp,
    iconSize: Dp = 24.dp,
) {
    val shape = RoundedCornerShape(cornerRadius)
    Box(
        modifier = modifier
            .size(size)
            .clip(shape)
            .background(
                Brush.linearGradient(
                    colors = listOf(
                        Brand.copy(alpha = 0.36f),
                        CardElevated,
                        CardBg,
                    ),
                ),
            )
            .border(1.dp, Brand.copy(alpha = 0.42f), shape),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = HeartFilledIcon,
            contentDescription = null,
            tint = Pearl,
            modifier = Modifier.size(iconSize),
        )
    }
}

private enum class LikedSort(val label: String) {
    Recent("Recently liked"),
    Title("Title"),
    Artist("Artist"),
    Album("Album"),
}

private enum class LikedFacet(val label: String) {
    All("All"),
    Library("In library"),
    Streaming("Streaming"),
}

@Composable
fun LikedSongsScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    onBack: () -> Unit,
    onOpenAlbum: (String) -> Unit,
    onOpenArtist: (String) -> Unit,
) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg),
    ) {
        // Subtle 10% top-edge violet ambient wash
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(280.dp)
                .background(
                    Brush.verticalGradient(
                        0.0f to Brand.copy(alpha = 0.16f),
                        0.55f to Brand.copy(alpha = 0.04f),
                        1.0f to Color.Transparent,
                    ),
                ),
        )

        LikedSongsContent(
            model = model,
            catalog = catalog,
            onOpenAlbum = onOpenAlbum,
            onOpenArtist = onOpenArtist,
            onBack = onBack,
            topPadding = 0.dp,
            bottomPadding = 32.dp,
            showHeader = true,
        )
    }
}

/**
 * Reusable Liked Songs collection view, used both on [Screen.LikedSongs] and inline when
 * the user selects the `Liked` mode pill on Home.
 */
@Composable
fun LikedSongsContent(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenAlbum: (String) -> Unit,
    onOpenArtist: (String) -> Unit,
    onBack: (() -> Unit)? = null,
    topPadding: Dp = 0.dp,
    bottomPadding: Dp = 24.dp,
    showHeader: Boolean = true,
    onExploreMusic: (() -> Unit)? = null,
) {
    val likedSongs by model.likedSongs.collectAsState()
    val favoriteArtists by model.favoriteArtists.collectAsState()
    val includeFollowed by model.includeFollowedArtistsInLiked.collectAsState()
    val musicState by model.musicState.collectAsState()
    var filterQuery by rememberSaveable { mutableStateOf("") }
    var sort by rememberSaveable { mutableStateOf(LikedSort.Recent) }
    var facet by rememberSaveable { mutableStateOf(LikedFacet.All) }
    var selectedArtist by rememberSaveable { mutableStateOf<String?>(null) }
    var sortMenu by remember { mutableStateOf(false) }
    var undoRemoved by remember { mutableStateOf<SavedSongRecord?>(null) }

    val individuallyLikedIds = remember(likedSongs) {
        likedSongs.map { it.id }.toHashSet()
    }
    val effectiveSongs = remember(likedSongs, favoriteArtists, includeFollowed) {
        FavoriteArtistReducer.mergeLikedWithFollowedArtists(likedSongs, favoriteArtists, includeFollowed)
    }

    LaunchedEffect(undoRemoved?.id) {
        if (undoRemoved != null) {
            delay(6_000L)
            undoRemoved = null
        }
    }

    val libraryKeys = remember(catalog.allTracks) {
        catalog.allTracks.map { it.entry.key }.toHashSet()
    }
    val librarySigs = remember(catalog.allTracks) {
        catalog.allTracks.map { "${fold(it.artist)}|${fold(it.name)}" }.toHashSet()
    }
    fun isInLibrary(song: SavedSongRecord): Boolean {
        if (song.entryKey.isNotBlank() && song.entryKey in libraryKeys) return true
        val sig = "${fold(song.artist)}|${fold(song.title)}"
        return sig != "|" && sig in librarySigs
    }

    val inLibraryCount = remember(effectiveSongs, libraryKeys, librarySigs) {
        effectiveSongs.count { isInLibrary(it) }
    }
    val topArtists = remember(effectiveSongs) {
        effectiveSongs
            .mapNotNull { it.artist.trim().takeIf { a -> a.isNotEmpty() } }
            .groupingBy { it }
            .eachCount()
            .entries
            .sortedByDescending { it.value }
            .take(5)
            .map { it.key }
    }

    val visibleSongs = remember(effectiveSongs, filterQuery, sort, facet, selectedArtist, libraryKeys, librarySigs) {
        val needle = fold(filterQuery)
        val filtered = effectiveSongs.filter { song ->
            val matchesFacet = when (facet) {
                LikedFacet.All -> true
                LikedFacet.Library -> isInLibrary(song)
                LikedFacet.Streaming -> !isInLibrary(song)
            }
            val matchesArtist = selectedArtist == null || song.artist.equals(selectedArtist, ignoreCase = true)
            val matchesQuery = needle.isEmpty() ||
                fold(song.title).contains(needle) ||
                fold(song.artist).contains(needle) ||
                fold(song.album).contains(needle)
            matchesFacet && matchesArtist && matchesQuery
        }
        when (sort) {
            LikedSort.Recent -> filtered.sortedByDescending { it.timestampMs }
            LikedSort.Title -> filtered.sortedBy { it.title.lowercase() }
            LikedSort.Artist -> filtered.sortedWith(compareBy({ it.artist.lowercase() }, { it.title.lowercase() }))
            LikedSort.Album -> filtered.sortedWith(compareBy({ it.album.lowercase() }, { it.title.lowercase() }))
        }
    }

    val activeTrackId = musicState.currentTrack?.let { cur ->
        canonicalSongId(cur.title, cur.artist, cur.key, cur.externalVideoId)
    }

    Box(Modifier.fillMaxSize()) {
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .then(if (onBack != null) Modifier.statusBarsPadding() else Modifier),
            contentPadding = PaddingValues(top = topPadding, bottom = bottomPadding + if (undoRemoved != null) 56.dp else 0.dp),
        ) {
            if (showHeader) {
                item(key = "liked-header") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 20.dp)
                            .padding(top = if (onBack != null) 6.dp else 4.dp, bottom = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        if (onBack != null) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
                                Spacer(Modifier.weight(1f))
                                if (likedSongs.size > 1) {
                                    Box {
                                        Row(
                                            modifier = Modifier
                                                .clip(PillShape)
                                                .background(CardBg)
                                                .border(1.dp, Line, PillShape)
                                                .clickable { sortMenu = true }
                                                .padding(horizontal = 12.dp, vertical = 6.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        ) {
                                            Icon(SortIcon, null, tint = Dim, modifier = Modifier.size(14.dp))
                                            Text(sort.label, color = Ink, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                                        }
                                        DropdownMenu(expanded = sortMenu, onDismissRequest = { sortMenu = false }) {
                                            LikedSort.entries.forEach { option ->
                                                DropdownMenuItem(
                                                    text = {
                                                        Text(
                                                            option.label,
                                                            color = if (option == sort) BrandHover else Ink,
                                                            fontWeight = if (option == sort) FontWeight.SemiBold else FontWeight.Normal,
                                                        )
                                                    },
                                                    onClick = { sort = option; sortMenu = false },
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            LikedSongsEmblem(
                                size = if (onBack != null) 88.dp else 68.dp,
                                cornerRadius = 16.dp,
                                iconSize = if (onBack != null) 38.dp else 30.dp,
                            )
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Text(
                                    text = "COLLECTION",
                                    color = BrandHover,
                                    fontSize = 10.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    letterSpacing = 1.4.sp,
                                )
                                Text(
                                    text = "Liked Songs",
                                    color = Ink,
                                    fontSize = if (onBack != null) 28.sp else 24.sp,
                                    fontFamily = FontFamily.SansSerif,
                                    fontWeight = FontWeight.Bold,
                                    letterSpacing = (-0.6).sp,
                                    maxLines = 1,
                                )
                                val streamingCount = (effectiveSongs.size - inLibraryCount).coerceAtLeast(0)
                                val facts = buildList {
                                    add(plural(effectiveSongs.size, "song", "songs"))
                                    if (favoriteArtists.isNotEmpty()) add(plural(favoriteArtists.size, "artist", "artists"))
                                    if (inLibraryCount > 0) add("$inLibraryCount in library")
                                    if (streamingCount > 0 && inLibraryCount > 0) add("$streamingCount streaming")
                                }.joinToString(" · ")
                                Text(
                                    text = facts,
                                    color = Dim,
                                    fontSize = 12.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        if (effectiveSongs.isNotEmpty()) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                HeroPrimaryButton(
                                    text = "Play",
                                    icon = PlayIcon,
                                    shape = PillShape,
                                    enabled = visibleSongs.isNotEmpty(),
                                    onClick = {
                                        model.playSavedSongsList(
                                            songs = visibleSongs,
                                            startIndex = 0,
                                            sourceLabel = "Liked Songs",
                                            shuffleOn = false,
                                        )
                                    },
                                    modifier = Modifier.weight(1f).height(44.dp),
                                )
                                HeroGlassButton(
                                    text = "Shuffle",
                                    icon = ShuffleIcon,
                                    shape = PillShape,
                                    enabled = visibleSongs.isNotEmpty(),
                                    onClick = {
                                        model.playSavedSongsList(
                                            songs = visibleSongs,
                                            startIndex = -1,
                                            sourceLabel = "Liked Songs",
                                            shuffleOn = true,
                                        )
                                    },
                                    modifier = Modifier.weight(1f).height(44.dp),
                                )
                                if (onBack == null && effectiveSongs.size > 1) {
                                    Box {
                                        Box(
                                            modifier = Modifier
                                                .size(44.dp)
                                                .clip(CircleShape)
                                                .background(CardElevated)
                                                .border(1.dp, Line, CircleShape)
                                                .clickable { sortMenu = true },
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Icon(SortIcon, "Sort liked songs", tint = Ink, modifier = Modifier.size(18.dp))
                                        }
                                        DropdownMenu(expanded = sortMenu, onDismissRequest = { sortMenu = false }) {
                                            LikedSort.entries.forEach { option ->
                                                DropdownMenuItem(
                                                    text = {
                                                        Text(
                                                            option.label,
                                                            color = if (option == sort) BrandHover else Ink,
                                                            fontWeight = if (option == sort) FontWeight.SemiBold else FontWeight.Normal,
                                                        )
                                                    },
                                                    onClick = { sort = option; sortMenu = false },
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            if (favoriteArtists.isNotEmpty()) {
                item(key = "liked-favorite-artists") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(bottom = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "Followed Artists",
                                color = Ink,
                                fontSize = 16.sp,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = plural(favoriteArtists.size, "artist", "artists"),
                                color = Dim,
                                fontSize = 12.sp,
                            )
                        }
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            items(favoriteArtists, key = { "fav-art-${it.stableKey}" }) { fav ->
                                YtmArtistChipCard(
                                    artist = YtmArtistSummary(
                                        browseId = fav.browseId,
                                        name = fav.name,
                                        subscribers = fav.songs.takeIf { it.isNotEmpty() }
                                            ?.let { plural(it.size, "song", "songs") }
                                            ?: fav.subscribers,
                                        artUrl = fav.artUrl,
                                    ),
                                    onClick = {
                                        model.openExternalArtist(
                                            browseId = fav.browseId,
                                            name = fav.name,
                                            artUrl = fav.artUrl,
                                        )
                                    },
                                )
                            }
                        }
                    }
                }
            }

            if (effectiveSongs.size >= 4 || favoriteArtists.isNotEmpty()) {
                item(key = "liked-filter") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(bottom = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (effectiveSongs.size >= 4) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 20.dp)
                                    .height(40.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(CardBg)
                                    .border(1.dp, Line, RoundedCornerShape(10.dp))
                                    .padding(horizontal = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(SearchIcon, null, tint = Dim, modifier = Modifier.size(16.dp))
                                Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                                    if (filterQuery.isEmpty()) {
                                        Text("Filter liked songs…", color = Dim, fontSize = 13.5.sp)
                                    }
                                    BasicTextField(
                                        value = filterQuery,
                                        onValueChange = { filterQuery = it },
                                        singleLine = true,
                                        textStyle = TextStyle(color = Ink, fontSize = 13.5.sp),
                                        cursorBrush = SolidColor(BrandHover),
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                                if (filterQuery.isNotEmpty()) {
                                    Icon(
                                        imageVector = CloseIcon,
                                        contentDescription = "Clear filter",
                                        tint = Dim,
                                        modifier = Modifier
                                            .size(16.dp)
                                            .clickable { filterQuery = "" },
                                    )
                                }
                            }
                        }

                        if (favoriteArtists.isNotEmpty() || (inLibraryCount > 0 && inLibraryCount < effectiveSongs.size) || topArtists.size >= 2) {
                            LazyRow(
                                contentPadding = PaddingValues(horizontal = 20.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                if (favoriteArtists.isNotEmpty()) {
                                    item(key = "toggle-followed-artists") {
                                        LikedFacetPill(
                                            label = if (includeFollowed) "✓ Include followed artists" else "+ Include followed artists",
                                            selected = includeFollowed,
                                            onClick = { model.setIncludeFollowedArtistsInLiked(!includeFollowed) },
                                        )
                                    }
                                }
                                if (inLibraryCount > 0 && inLibraryCount < effectiveSongs.size) {
                                    items(LikedFacet.entries, key = { "facet-${it.name}" }) { f ->
                                        val active = facet == f && selectedArtist == null
                                        LikedFacetPill(
                                            label = f.label,
                                            selected = active,
                                            onClick = {
                                                facet = f
                                                selectedArtist = null
                                            },
                                        )
                                    }
                                }
                                items(topArtists, key = { "artist-$it" }) { artist ->
                                    val active = selectedArtist.equals(artist, ignoreCase = true)
                                    LikedFacetPill(
                                        label = if (active) "$artist ×" else artist,
                                        selected = active,
                                        onClick = {
                                            selectedArtist = if (active) null else artist
                                        },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (effectiveSongs.isEmpty()) {
                item(key = "liked-empty") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 28.dp, vertical = 40.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        LikedSongsEmblem(size = 72.dp, cornerRadius = 18.dp, iconSize = 32.dp)
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = "No liked songs yet",
                            color = Ink,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = TextAlign.Center,
                        )
                        Text(
                            text = "Tap the heart on any track while listening or browsing to collect your favorites here.",
                            color = Dim,
                            fontSize = 13.5.sp,
                            textAlign = TextAlign.Center,
                            lineHeight = 19.sp,
                        )
                        Spacer(Modifier.height(6.dp))
                        HeroPrimaryButton(
                            text = "Explore music",
                            icon = ListenIcon,
                            shape = PillShape,
                            onClick = {
                                if (onExploreMusic != null) {
                                    onExploreMusic()
                                } else {
                                    onBack?.invoke()
                                    model.selectRoom(Room.Listen)
                                }
                            },
                        )
                    }
                }
            } else if (visibleSongs.isEmpty()) {
                item(key = "liked-no-match") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 28.dp, vertical = 32.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "No liked songs match this filter.",
                            color = Dim,
                            fontSize = 14.sp,
                            textAlign = TextAlign.Center,
                        )
                        QuietActionButton(
                            text = "Clear filter",
                            onClick = {
                                filterQuery = ""
                                facet = LikedFacet.All
                                selectedArtist = null
                            },
                        )
                    }
                }
            } else {
                itemsIndexed(visibleSongs, key = { _, song -> song.id }) { idx, song ->
                    val isPlaying = song.id == activeTrackId
                    val inLibrary = isInLibrary(song)
                    val isIndividuallyLiked = song.id in individuallyLikedIds
                    LikedSongRow(
                        song = song,
                        inLibrary = inLibrary,
                        isPlaying = isPlaying,
                        liked = isIndividuallyLiked,
                        onPlay = {
                            model.playSavedSongsList(
                                songs = visibleSongs,
                                startIndex = idx,
                                sourceLabel = "Liked Songs",
                                shuffleOn = false,
                            )
                        },
                        onLongClick = {
                            model.openTrackMenu(
                                TrackMenuTarget(
                                    title = song.title,
                                    artist = song.artist,
                                    album = song.album,
                                    albumBrowseId = song.albumBrowseId,
                                    albumKey = song.albumKey,
                                    videoId = song.externalVideoId,
                                    entryKey = song.entryKey,
                                    artUrl = song.artUrl,
                                    inLibrary = inLibrary,
                                    isExternal = !inLibrary,
                                    savedRecord = song,
                                ),
                            )
                        },
                        onToggleLike = {
                            val nowLiked = model.toggleLikeSong(song)
                            if (!nowLiked) {
                                undoRemoved = song
                            }
                        },
                        onPlayNext = {
                            val item = song.toPlayableTrackItem(catalog)
                            model.music.playNext(listOf(item), song.album.ifBlank { song.title })
                        },
                        onPlayLast = {
                            val item = song.toPlayableTrackItem(catalog)
                            model.music.playLast(listOf(item), song.album.ifBlank { song.title })
                        },
                        onStartRadio = {
                            model.startSongRadio(song.toPlayableTrackItem(catalog))
                        },
                        onSaveToLibrary = if (!inLibrary && song.externalVideoId.isNotBlank()) {
                            {
                                val item = song.toPlayableTrackItem(catalog)
                                model.saveStreamingTrackToLibrary(item)
                            }
                        } else {
                            null
                        },
                        onOpenArtist = if (song.artist.isNotBlank()) {
                            {
                                val localArtistKey = fold(song.artist)
                                if (catalog.artistByKey(localArtistKey) != null) {
                                    onOpenArtist(localArtistKey)
                                } else {
                                    model.openExternalArtist(name = song.artist)
                                }
                            }
                        } else {
                            null
                        },
                        onOpenAlbum = if (song.albumKey.isNotBlank() || song.album.isNotBlank()) {
                            {
                                if (song.albumKey.isNotBlank() && catalog.albumByKey(song.albumKey) != null) {
                                    onOpenAlbum(song.albumKey)
                                } else if (song.album.isNotBlank()) {
                                    model.openExternalAlbum(
                                        browseId = song.albumBrowseId,
                                        title = song.album,
                                        artist = song.artist,
                                        artUrl = song.artUrl,
                                    )
                                }
                            }
                        } else {
                            null
                        },
                    )
                    HorizontalDivider(
                        color = Line.copy(alpha = 0.35f),
                        modifier = Modifier.padding(horizontal = 20.dp),
                    )
                }
            }
        }

        // Non-blocking Undo pill positioned cleanly above floating bottom navigation / mini-player
        AnimatedVisibility(
            visible = undoRemoved != null,
            enter = fadeIn(),
            exit = fadeOut(),
            modifier = Modifier
                .align(Alignment.BottomCenter)
                .padding(start = 20.dp, end = 20.dp, bottom = bottomPadding + 10.dp),
        ) {
            val removed = undoRemoved
            if (removed != null) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(CardElevated)
                        .border(1.dp, GlassBorder, RoundedCornerShape(12.dp))
                        .padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = "Removed \"${removed.title}\"",
                        color = Ink,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    TextButton(
                        onClick = {
                            model.restoreLikedSong(removed)
                            undoRemoved = null
                        },
                    ) {
                        Text("Undo", color = BrandHover, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }
}

@Composable
private fun LikedFacetPill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .height(30.dp)
            .clip(PillShape)
            .background(if (selected) Pearl else Color.Transparent)
            .border(1.dp, if (selected) Pearl else Line, PillShape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) PearlInk else Dim,
            fontSize = 12.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun LikedSongRow(
    song: SavedSongRecord,
    inLibrary: Boolean,
    isPlaying: Boolean,
    liked: Boolean,
    onPlay: () -> Unit,
    onLongClick: () -> Unit,
    onToggleLike: () -> Unit,
    onPlayNext: () -> Unit,
    onPlayLast: () -> Unit,
    onStartRadio: () -> Unit,
    onSaveToLibrary: (() -> Unit)?,
    onOpenArtist: (() -> Unit)?,
    onOpenAlbum: (() -> Unit)?,
) {
    val haptics = LocalHapticFeedback.current
    var menu by remember { mutableStateOf(false) }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(
                onClick = onPlay,
                onLongClick = {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    onLongClick()
                },
            )
            .padding(start = 20.dp, end = 6.dp, top = 9.dp, bottom = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(46.dp)
                .clip(RoundedCornerShape(8.dp))
                .border(0.75.dp, GlassHighlight, RoundedCornerShape(8.dp)),
        ) {
            AlbumSleeve(
                hue = song.hue,
                seed = song.seed,
                monogramText = song.monogramText,
                artist = song.artist,
                albumName = song.album.ifBlank { song.title },
                artUrl = song.artUrl.takeIf { it.isNotBlank() },
                cornerRadius = 8.dp,
                fontSize = 13.sp,
                borderless = true,
                modifier = Modifier.fillMaxSize(),
            )
            if (isPlaying) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(Bg.copy(alpha = 0.56f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(PlayIcon, null, tint = BrandHover, modifier = Modifier.size(18.dp))
                }
            }
        }
        Spacer(Modifier.width(12.dp))
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = song.title,
                color = if (isPlaying) BrandHover else Ink,
                fontSize = 14.5.sp,
                fontWeight = if (isPlaying) FontWeight.SemiBold else FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val subLine = listOfNotNull(
                song.artist.takeIf { it.isNotBlank() },
                song.album.takeIf { it.isNotBlank() && !it.equals(song.title, ignoreCase = true) },
            ).joinToString(" · ")
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (inLibrary) {
                    Box(
                        modifier = Modifier
                            .size(5.dp)
                            .clip(CircleShape)
                            .background(Accent),
                    )
                }
                Text(
                    text = subLine.ifEmpty { if (inLibrary) "In library" else "Streaming" },
                    color = Dim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        LikeSongButton(
            liked = liked,
            onToggle = onToggleLike,
            touchSize = 40.dp,
            iconSize = 19.dp,
        )
        Box {
            CinemaIcon(MoreVertIcon, "More options", Dim) { menu = true }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(text = { Text("Start song radio") }, onClick = { menu = false; onStartRadio() })
                DropdownMenuItem(text = { Text("Play next") }, onClick = { menu = false; onPlayNext() })
                DropdownMenuItem(text = { Text("Add to queue") }, onClick = { menu = false; onPlayLast() })
                if (onSaveToLibrary != null) {
                    DropdownMenuItem(text = { Text("Save to library") }, onClick = { menu = false; onSaveToLibrary() })
                }
                if (onOpenAlbum != null) {
                    DropdownMenuItem(text = { Text("Go to album") }, onClick = { menu = false; onOpenAlbum() })
                }
                if (onOpenArtist != null) {
                    DropdownMenuItem(text = { Text("Go to artist") }, onClick = { menu = false; onOpenArtist() })
                }
                DropdownMenuItem(
                    text = { Text(if (liked) "Remove from Liked Songs" else "Add to Liked Songs") },
                    onClick = { menu = false; onToggleLike() },
                )
            }
        }
    }
}
