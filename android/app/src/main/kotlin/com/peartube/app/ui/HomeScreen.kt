package com.peartube.app.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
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
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.Entry
import com.peartube.app.ExternalImageCache
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.MusicState
import com.peartube.app.PeekTarget
import com.peartube.app.Room
import com.peartube.app.SavedSongRecord
import com.peartube.app.SuggestedAlbum
import com.peartube.app.VideoResumeInfo
import com.peartube.app.WatchProgress
import com.peartube.app.canonicalSongId
import com.peartube.app.findStartedVideos
import com.peartube.app.fold
import com.peartube.app.formatTimeLeft
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbHeroBackdropUrl
import com.peartube.app.imdbLogoUrl
import com.peartube.app.imdbPosterUrl
import com.peartube.app.plural
import com.peartube.app.primaryEntryForVideo
import com.peartube.app.sleeveHash
import com.peartube.app.tileFactsLine
import com.peartube.app.tileStateLabel
import com.peartube.app.toTrackItems
import com.peartube.shared.formatBytes

private enum class HomeScope(val label: String) {
    All("All"),
    Music("Music"),
    Liked("Liked"),
    Watch("Watch"),
}

private data class QuickGridTile(
    val id: String,
    val title: String,
    val subtitle: String,
    val isLikedCollection: Boolean = false,
    val isPlaying: Boolean = false,
    val hue: Int = 0,
    val seed: Long = 0L,
    val monogram: String = "",
    val artist: String = "",
    val albumName: String = "",
    val artUrl: String = "",
    val onClick: () -> Unit,
    val onLongClick: (() -> Unit)? = null,
)

private data class ContinueVideoItem(
    val key: String,
    val title: String,
    val subtitle: String,
    val updatedAt: Long,
    val progress: Float,
    val seed: Long,
    val imdb: String?,
    val kindLabel: String,
    val onClick: () -> Unit,
    val onLongClick: () -> Unit,
)

private sealed interface CinemaSpotlight {
    data class ContinueVideo(val info: VideoResumeInfo) : CinemaSpotlight
    data class FeaturedLibraryVideo(val tile: LibraryTile) : CinemaSpotlight
    data class FeaturedDiscoverCinema(val item: CinemaDiscoverItem) : CinemaSpotlight
}

@Composable
fun HomeScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenAlbum: (String) -> Unit,
    onOpenTitle: (String) -> Unit,
    onOpenMusicPlayer: () -> Unit,
    onOpenLikedSongs: () -> Unit = {},
    onOpenArtist: (String) -> Unit = {},
    topPadding: Dp = 0.dp,
    heroTopInset: Dp = 64.dp,
    bottomPadding: Dp = 24.dp,
) {
    val settings by model.settings.collectAsState()
    val status by model.status.collectAsState()
    val history by model.watchHistory.collectAsState()
    val musicState by model.musicState.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    val recentSongs by model.recentSongs.collectAsState()
    val musicMood by model.musicDiscoverMood.collectAsState()
    val musicDiscover by model.musicDiscoverData.collectAsState()
    val musicDiscoverLoading by model.musicDiscoverLoading.collectAsState()
    val cinemaData by model.cinemaDiscoverData.collectAsState()
    val cinemaLoading by model.cinemaDiscoverLoading.collectAsState()
    val haptics = LocalHapticFeedback.current

    var scope by rememberSaveable { mutableStateOf(HomeScope.All) }

    LaunchedEffect(settings.privateRouting, musicDiscover) {
        if (!settings.privateRouting && musicDiscover == null && !musicDiscoverLoading) {
            model.loadMusicDiscover()
        }
    }
    LaunchedEffect(settings.privateRouting, cinemaData) {
        if (!settings.privateRouting && cinemaData == null && !cinemaLoading) {
            model.loadCinemaDiscover()
        }
    }

    val likedIds = remember(likedSongs) { likedSongs.map { it.id }.toHashSet() }
    val activeTrackId = musicState.currentTrack?.let { cur ->
        canonicalSongId(cur.title, cur.artist, cur.key, cur.externalVideoId)
    }

    val startedVideos = remember(catalog.videos, history) {
        findStartedVideos(catalog.videos, history)
    }
    val continueVideos = remember(catalog.videos, history) {
        buildContinueVideos(catalog, history, model)
    }
    val films = remember(catalog.movies, catalog.series) {
        (catalog.movies + catalog.series).sortedBy { it.title.lowercase() }
    }
    val homeVideos = remember(films, catalog.clips) {
        (if (films.isNotEmpty()) films else catalog.clips).take(12)
    }
    val showingClipsOnly = films.isEmpty() && catalog.clips.isNotEmpty()
    val homeAlbums = remember(catalog.albums) { catalog.albums.take(12) }
    val discoverAlbums = remember(musicDiscover, homeAlbums) {
        val ownedSigs = homeAlbums.map { "${fold(it.artist)}|${fold(it.album.ifBlank { it.title })}" }.toHashSet()
        musicDiscover?.albums.orEmpty()
            .filter { "${fold(it.artist)}|${fold(it.title)}" !in ownedSigs }
            .take(10)
    }

    val quickGridTiles = remember(likedSongs, recentSongs, homeAlbums, discoverAlbums, activeTrackId, musicState.playing) {
        buildQuickGridTiles(
            likedSongs = likedSongs,
            recentSongs = recentSongs,
            homeAlbums = homeAlbums,
            discoverAlbums = discoverAlbums,
            activeTrackId = activeTrackId,
            isPlaying = musicState.playing,
            model = model,
            onOpenLikedSongs = onOpenLikedSongs,
            onOpenAlbum = onOpenAlbum,
        )
    }

    val quickPickTracks = remember(catalog.allTracks, musicDiscover, musicMood, recentSongs) {
        buildQuickPickTracks(catalog, musicDiscover?.songs.orEmpty(), musicMood)
    }

    val homeArtists = remember(catalog.albums, musicDiscover) {
        buildMusicArtists(catalog, musicDiscover?.artists.orEmpty(), model, onOpenArtist)
    }

    val cinemaSpotlight: CinemaSpotlight? = remember(startedVideos, films, catalog.clips, cinemaData) {
        val resume = startedVideos.firstOrNull()
        when {
            resume != null -> CinemaSpotlight.ContinueVideo(resume)
            films.isNotEmpty() -> CinemaSpotlight.FeaturedLibraryVideo(
                films.firstOrNull { !it.imdb.isNullOrBlank() } ?: films.first(),
            )
            catalog.clips.isNotEmpty() -> CinemaSpotlight.FeaturedLibraryVideo(catalog.clips.first())
            else -> {
                val discoverHero = cinemaData?.movies?.firstOrNull() ?: cinemaData?.series?.firstOrNull()
                discoverHero?.let { CinemaSpotlight.FeaturedDiscoverCinema(it) }
            }
        }
    }

    val hasAnyContent = catalog.tiles.isNotEmpty() ||
        likedSongs.isNotEmpty() ||
        recentSongs.isNotEmpty() ||
        musicState.currentTrack != null ||
        musicDiscover?.songs?.isNotEmpty() == true ||
        cinemaData?.movies?.isNotEmpty() == true ||
        cinemaData?.series?.isNotEmpty() == true

    val contentTop = if (topPadding > 0.dp) topPadding else heroTopInset

    if (scope == HomeScope.Liked) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(top = contentTop),
        ) {
            HomeScopeStrip(
                selected = scope,
                likedCount = likedSongs.size,
                onSelect = { scope = it },
                modifier = Modifier.padding(bottom = 8.dp),
            )
            Box(Modifier.weight(1f).fillMaxWidth()) {
                LikedSongsContent(
                    model = model,
                    catalog = catalog,
                    onOpenAlbum = onOpenAlbum,
                    onOpenArtist = onOpenArtist,
                    topPadding = 4.dp,
                    bottomPadding = bottomPadding,
                    showHeader = true,
                    onExploreMusic = { scope = HomeScope.Music },
                )
            }
        }
        return
    }

    if (!hasAnyContent && !musicDiscoverLoading && !cinemaLoading) {
        Box(
            Modifier
                .fillMaxSize()
                .padding(top = contentTop, bottom = bottomPadding, start = 24.dp, end = 24.dp),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(
                    text = "Nothing in your library yet.",
                    color = Ink,
                    fontSize = 20.sp,
                    fontFamily = FontFamily.SansSerif,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.5).sp,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = if (settings.hasSources && status == null) {
                        "Connecting to your channels…"
                    } else {
                        "Explore Watch, Listen, or Find, or paste a link to add to your library."
                    },
                    color = Dim,
                    fontSize = 14.sp,
                    textAlign = TextAlign.Center,
                )
                Spacer(Modifier.height(6.dp))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    HeroPrimaryButton(
                        text = "Find media",
                        icon = SearchIcon,
                        shape = PillShape,
                        onClick = { model.selectRoom(Room.Search, focusSearch = true) },
                    )
                    HeroGlassButton(
                        text = "Add link",
                        icon = AddIcon,
                        shape = PillShape,
                        onClick = { model.openAddSheet() },
                    )
                }
            }
        }
        return
    }

    val showMusic = scope == HomeScope.All || scope == HomeScope.Music
    val showWatch = scope == HomeScope.All || scope == HomeScope.Watch

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(top = contentTop + 4.dp, bottom = bottomPadding),
        verticalArrangement = Arrangement.spacedBy(26.dp),
    ) {
        // Band 1: Quiet mode scope pills (All · Music · Liked · Watch)
        item(key = "home-scope-pills") {
            HomeScopeStrip(
                selected = scope,
                likedCount = likedSongs.size,
                onSelect = { scope = it },
            )
        }

        // Band 2: Show Kopuz-inspired Resume Music banner only when music was paused for a video
        // (avoids duplicating the active track already displayed in the floating MiniPlayerDock).
        val curTrack = musicState.currentTrack
        if (showMusic && curTrack != null && musicState.pausedForVideo) {
            item(key = "home-resume-music") {
                val trackId = canonicalSongId(curTrack.title, curTrack.artist, curTrack.key, curTrack.externalVideoId)
                ResumeMusicCard(
                    state = musicState,
                    liked = trackId in likedIds,
                    onOpenPlayer = onOpenMusicPlayer,
                    onTogglePlay = { model.music.togglePlayPause() },
                    onToggleLike = { model.toggleLikeTrack(curTrack) },
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Band 3: Compact 2-column Quick-Access Grid (Liked Songs pinned first + recent/albums)
        if (showMusic && quickGridTiles.isNotEmpty()) {
            item(key = "home-quick-grid") {
                QuickAccessTwoColumnGrid(
                    tiles = quickGridTiles,
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Band 4: Compact Quick Picks launchpad preview (full Mood Explorer lives in Listen)
        if (showMusic && (quickPickTracks.isNotEmpty() || (!settings.privateRouting && musicDiscoverLoading))) {
            item(key = "home-quick-picks") {
                QuickPicksPagerSection(
                    title = "Quick Picks",
                    tracks = quickPickTracks,
                    activeTrackId = activeTrackId,
                    likedIds = likedIds,
                    loading = musicDiscoverLoading,
                    showMoodPills = false,
                    selectedMood = musicMood,
                    privateRouting = settings.privateRouting,
                    onSelectMood = { model.loadMusicDiscover(mood = it, query = "") },
                    onPlayTrack = { idx ->
                        model.playSavedSongsList(
                            songs = quickPickTracks.map { it.record },
                            startIndex = idx,
                            sourceLabel = "Quick Picks",
                            shuffleOn = false,
                        )
                    },
                    onPlayAll = {
                        model.playSavedSongsList(
                            songs = quickPickTracks.map { it.record },
                            startIndex = 0,
                            sourceLabel = "Quick Picks",
                            shuffleOn = false,
                        )
                    },
                    onToggleLike = { model.toggleLikeSong(it) },
                    actionLabel = "Listen",
                    onAction = { model.selectRoom(Room.Listen) },
                )
            }
        }

        // Band 5: Listen Again (1:1 borderless covers from actual listening history)
        if (showMusic && recentSongs.isNotEmpty()) {
            item(key = "home-listen-again") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(
                        title = "Listen Again",
                        actionLabel = if (likedSongs.isNotEmpty()) "Liked (${likedSongs.size})" else null,
                        onAction = if (likedSongs.isNotEmpty()) onOpenLikedSongs else null,
                    )
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 20.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        itemsIndexed(recentSongs.take(12), key = { _, s -> "rec-${s.id}" }) { idx, song ->
                            RecentSongShelfCard(
                                song = song,
                                liked = song.id in likedIds,
                                isPlaying = song.id == activeTrackId,
                                onPlay = {
                                    model.playSavedSongsList(
                                        songs = recentSongs.take(12),
                                        startIndex = idx,
                                        sourceLabel = "Listen Again",
                                        shuffleOn = false,
                                    )
                                },
                            )
                        }
                    }
                }
            }
        }

        // Band 6: Artists (Kopuz circular portraits)
        if (showMusic && homeArtists.isNotEmpty()) {
            item(key = "home-artists") {
                ArtistsCircleShelfSection(
                    title = "Artists",
                    artists = homeArtists,
                    actionLabel = "See all",
                    onAction = { model.selectRoom(Room.Listen) },
                )
            }
        }

        // Band 7: Albums (1:1 borderless covers — library + Discover albums)
        if (showMusic && (homeAlbums.isNotEmpty() || discoverAlbums.isNotEmpty())) {
            item(key = "home-albums") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(
                        title = if (homeAlbums.isNotEmpty()) "Albums" else "Albums to Explore",
                        actionLabel = "See all",
                        onAction = { model.selectRoom(Room.Listen) },
                    )
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 20.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        items(homeAlbums, key = { "lib-alb-${it.key}" }) { album ->
                            AlbumShelfCard(
                                album = album,
                                onOpen = { onOpenAlbum(album.key) },
                                onPlay = {
                                    val tracks = album.toTrackItems()
                                    if (tracks.isNotEmpty()) {
                                        model.music.playTrackList(tracks, 0, album.album.ifBlank { album.title }, shuffleOn = false)
                                    }
                                },
                                onLongClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.openPeek(PeekTarget.LibraryAlbum(album))
                                },
                                modifier = Modifier.width(138.dp),
                                showPlayOverlay = false,
                                showStateLine = false,
                            )
                        }
                        items(discoverAlbums, key = { "disc-alb-${it.artist}-${it.title}" }) { alb ->
                            DiscoverAlbumShelfCard(
                                album = alb,
                                onClick = {
                                    model.openExternalAlbum(
                                        browseId = "",
                                        title = alb.title,
                                        artist = alb.artist,
                                        artUrl = alb.artUrl,
                                    )
                                },
                                onLongClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.openPeek(PeekTarget.DiscoverAlbum(alb))
                                },
                            )
                        }
                    }
                }
            }
        }

        // Clean 1px modality hairline before crossing from Music into Cinema/Video
        val hasVideoSections = showWatch && (
            continueVideos.isNotEmpty() ||
                cinemaSpotlight != null ||
                homeVideos.isNotEmpty() ||
                cinemaData?.movies?.isNotEmpty() == true ||
                cinemaData?.series?.isNotEmpty() == true
            )
        if (showMusic && hasVideoSections) {
            item(key = "home-modality-divider") {
                HorizontalDivider(
                    color = Line.copy(alpha = 0.5f),
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Band 8: Continue Watching (strictly 16:9 frames, never mixed with 1:1 audio)
        if (showWatch && continueVideos.isNotEmpty()) {
            item(key = "home-continue-watching") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(title = "Continue Watching")
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 20.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        items(continueVideos, key = { it.key }) { item ->
                            ContinueVideoCard(item)
                        }
                    }
                }
            }
        }

        // Band 9: Compact Editorial Cinema Card (keeps Watch cinematic without drowning Music)
        if (showWatch && cinemaSpotlight != null && (scope == HomeScope.Watch || continueVideos.isEmpty())) {
            item(key = "home-cinema-spotlight") {
                CompactCinemaSpotlightCard(
                    spotlight = cinemaSpotlight,
                    onPlayVideo = { tile ->
                        val entry = primaryEntryForVideo(tile, history)
                        if (entry != null) {
                            model.playEntryOrCascade(entry, tile = tile)
                        } else if (tile.kind == LibraryKind.Movie || tile.kind == LibraryKind.Series) {
                            model.openSourcesForTitle(tile)
                        } else {
                            onOpenTitle(tile.key)
                        }
                    },
                    onResumeVideo = { info ->
                        model.playEntryOrCascade(
                            entry = info.entry,
                            tile = info.tile,
                            startPositionMs = info.progress.positionMs,
                        )
                    },
                    onSourcesVideo = { tile, entry ->
                        model.openSourcesForTitle(tile, primaryEntry = entry)
                    },
                    onOpenTitle = onOpenTitle,
                    onOpenDiscoverCinema = { model.openCinemaDetail(it) },
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Band 10: Library Movies & TV (2:3 borderless posters)
        if (showWatch && homeVideos.isNotEmpty()) {
            item(key = "home-videos") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(
                        title = if (showingClipsOnly) "Videos" else "Movies & TV",
                        actionLabel = "See all",
                        onAction = { model.selectRoom(Room.Watch) },
                    )
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 20.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        items(homeVideos, key = { it.key }) { tile ->
                            if (tile.kind == LibraryKind.Clip) {
                                WideVideoShelfCard(
                                    tile = tile,
                                    onClick = { onOpenTitle(tile.key) },
                                    onLongClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        model.openPeek(PeekTarget.LibraryTitle(tile))
                                    },
                                )
                            } else {
                                CinemaPosterCard(
                                    tile = tile,
                                    onOpen = { onOpenTitle(tile.key) },
                                    onLongClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        model.openPeek(PeekTarget.LibraryTitle(tile))
                                    },
                                    modifier = Modifier.width(126.dp),
                                )
                            }
                        }
                    }
                }
            }
        }

        // Band 11: Trending Cinema rails (shown when in Watch mode or library has few/no videos)
        if (showWatch && !settings.privateRouting && (scope == HomeScope.Watch || homeVideos.size < 4)) {
            val discoverMovies = cinemaData?.movies.orEmpty()
            val discoverSeries = cinemaData?.series.orEmpty()
            if (discoverMovies.isNotEmpty()) {
                item(key = "home-discover-movies") {
                    WatchDiscoverCinemaRail(
                        title = "Trending Movies",
                        items = discoverMovies,
                        onSelect = { model.openCinemaDetail(it) },
                    )
                }
            }
            if (discoverSeries.isNotEmpty()) {
                item(key = "home-discover-series") {
                    WatchDiscoverCinemaRail(
                        title = "Popular TV Shows",
                        items = discoverSeries,
                        onSelect = { model.openCinemaDetail(it) },
                    )
                }
            }
        }
    }
}

@Composable
private fun HomeScopeStrip(
    selected: HomeScope,
    likedCount: Int,
    onSelect: (HomeScope) -> Unit,
    modifier: Modifier = Modifier,
) {
    LazyRow(
        modifier = modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        items(HomeScope.entries, key = { it.name }) { item ->
            val active = item == selected
            val label = if (item == HomeScope.Liked && likedCount > 0) "Liked · $likedCount" else item.label
            Row(
                modifier = Modifier
                    .height(32.dp)
                    .clip(PillShape)
                    .background(if (active) Pearl else Color.Transparent)
                    .border(1.dp, if (active) Pearl else Line, PillShape)
                    .clickable { onSelect(item) }
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (item == HomeScope.Liked) {
                    Icon(
                        imageVector = if (active || likedCount > 0) HeartFilledIcon else HeartOutlineIcon,
                        contentDescription = null,
                        tint = when {
                            active -> PearlInk
                            likedCount > 0 -> BrandHover
                            else -> Dim
                        },
                        modifier = Modifier.size(13.dp),
                    )
                }
                Text(
                    text = label,
                    color = if (active) PearlInk else Ink.copy(alpha = 0.82f),
                    fontSize = 13.sp,
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
private fun ResumeMusicCard(
    state: MusicState,
    liked: Boolean,
    onOpenPlayer: () -> Unit,
    onTogglePlay: () -> Unit,
    onToggleLike: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val track = state.currentTrack ?: return
    val progress = state.durationMs?.takeIf { it > 0L }
        ?.let { (state.positionMs.toFloat() / it).coerceIn(0f, 1f) }
        ?: 0f
    val remaining = (state.order.size - state.index - 1).coerceAtLeast(0)
    val eyebrow = if (state.pausedForVideo) "PAUSED FOR A VIDEO" else if (state.playing) "NOW PLAYING" else "KEEP LISTENING"
    val subLine = listOfNotNull(
        track.artist.takeIf { it.isNotBlank() },
        if (remaining > 0) "$remaining left in queue" else track.album.takeIf { it.isNotBlank() && !it.equals(track.title, ignoreCase = true) },
    ).joinToString(" · ")

    val shape = RoundedCornerShape(14.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(CardBg)
            .border(1.dp, GlassBorder, shape)
            .clickable(onClick = onOpenPlayer),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 10.dp, end = 10.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(56.dp)
                    .clip(RoundedCornerShape(9.dp))
                    .border(0.75.dp, GlassHighlight, RoundedCornerShape(9.dp)),
            ) {
                AlbumSleeve(
                    hue = track.hue,
                    seed = track.seed,
                    monogramText = track.monogramText,
                    artist = track.artist,
                    albumName = track.album.ifBlank { track.title },
                    artUrl = track.artUrl.takeIf { it.isNotBlank() },
                    cornerRadius = 9.dp,
                    fontSize = 16.sp,
                    borderless = true,
                    modifier = Modifier.fillMaxSize(),
                )
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = eyebrow,
                    color = if (state.pausedForVideo) Warn else BrandHover,
                    fontSize = 10.sp,
                    fontWeight = FontWeight.SemiBold,
                    letterSpacing = 1.1.sp,
                    maxLines = 1,
                )
                Text(
                    text = track.title,
                    color = Ink,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (subLine.isNotEmpty()) {
                    Text(
                        text = subLine,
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
                touchSize = 38.dp,
                iconSize = 18.dp,
            )
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(Pearl)
                    .clickable(onClick = onTogglePlay),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = if (state.playing) PauseIcon else PlayIcon,
                    contentDescription = if (state.playing) "Pause" else "Resume",
                    tint = PearlInk,
                    modifier = Modifier.size(18.dp),
                )
            }
        }
        if (progress > 0f) {
            LinearProgressIndicator(
                progress = { progress },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(2.dp),
                color = Brand,
                trackColor = GlassHighlight,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun QuickAccessTwoColumnGrid(
    tiles: List<QuickGridTile>,
    modifier: Modifier = Modifier,
) {
    val haptics = LocalHapticFeedback.current
    val rows = remember(tiles) { tiles.take(6).chunked(2) }
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        rows.forEach { pair ->
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                pair.forEach { tile ->
                    val shape = RoundedCornerShape(10.dp)
                    Row(
                        modifier = Modifier
                            .weight(1f)
                            .height(56.dp)
                            .clip(shape)
                            .background(CardBg)
                            .border(
                                width = 0.75.dp,
                                color = if (tile.isPlaying) Brand.copy(alpha = 0.55f) else GlassHighlight,
                                shape = shape,
                            )
                            .combinedClickable(
                                onClick = tile.onClick,
                                onLongClick = tile.onLongClick?.let { cb ->
                                    {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        cb()
                                    }
                                },
                            ),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (tile.isLikedCollection) {
                            LikedSongsEmblem(
                                size = 56.dp,
                                cornerRadius = 10.dp,
                                iconSize = 22.dp,
                            )
                        } else {
                            AlbumSleeve(
                                hue = tile.hue,
                                seed = tile.seed,
                                monogramText = tile.monogram,
                                artist = tile.artist,
                                albumName = tile.albumName.ifBlank { tile.title },
                                artUrl = tile.artUrl.takeIf { it.isNotBlank() },
                                cornerRadius = 0.dp,
                                fontSize = 14.sp,
                                borderless = true,
                                modifier = Modifier.size(56.dp),
                            )
                        }
                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .padding(horizontal = 10.dp),
                            verticalArrangement = Arrangement.spacedBy(1.dp),
                        ) {
                            Text(
                                text = tile.title,
                                color = if (tile.isPlaying) BrandHover else Ink,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = if (tile.subtitle.isBlank()) 2 else 1,
                                lineHeight = 16.sp,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (tile.subtitle.isNotBlank()) {
                                Text(
                                    text = tile.subtitle,
                                    color = Dim,
                                    fontSize = 11.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
                if (pair.size == 1) {
                    Spacer(Modifier.weight(1f))
                }
            }
        }
    }
}

@Composable
private fun CompactCinemaSpotlightCard(
    spotlight: CinemaSpotlight,
    onPlayVideo: (LibraryTile) -> Unit,
    onResumeVideo: (VideoResumeInfo) -> Unit,
    onSourcesVideo: (LibraryTile, Entry?) -> Unit,
    onOpenTitle: (String) -> Unit,
    onOpenDiscoverCinema: (CinemaDiscoverItem) -> Unit,
    modifier: Modifier = Modifier,
) {
    val imdb = when (spotlight) {
        is CinemaSpotlight.ContinueVideo -> spotlight.info.tile.imdb
        is CinemaSpotlight.FeaturedLibraryVideo -> spotlight.tile.imdb
        is CinemaSpotlight.FeaturedDiscoverCinema -> spotlight.item.imdbId
    }
    val explicitBackdrop = (spotlight as? CinemaSpotlight.FeaturedDiscoverCinema)?.item?.backdropUrl.orEmpty()
    val explicitPoster = (spotlight as? CinemaSpotlight.FeaturedDiscoverCinema)?.item?.posterUrl.orEmpty()
    val backdropUrl = remember(imdb, explicitBackdrop) {
        explicitBackdrop.ifBlank { imdbHeroBackdropUrl(imdb) ?: imdbBackdropUrl(imdb) ?: explicitPoster }
    }
    val posterFallbackUrl = remember(imdb, explicitPoster) {
        explicitPoster.ifBlank { imdbPosterUrl(imdb).orEmpty() }
    }
    val logoUrl = remember(imdb) { imdbLogoUrl(imdb) }

    val heroArt by produceState<ImageBitmap?>(
        initialValue = backdropUrl.takeIf { it.isNotBlank() }?.let { ExternalImageCache.get(it) }
            ?: posterFallbackUrl.takeIf { it.isNotBlank() }?.let { ExternalImageCache.get(it) },
        key1 = backdropUrl,
        key2 = posterFallbackUrl,
    ) {
        value = when {
            backdropUrl.isNotBlank() -> ExternalImageCache.load(backdropUrl)
                ?: posterFallbackUrl.takeIf { it.isNotBlank() }?.let { ExternalImageCache.load(it) }
            posterFallbackUrl.isNotBlank() -> ExternalImageCache.load(posterFallbackUrl)
            else -> null
        }
    }
    val logoArt by produceState<ImageBitmap?>(
        initialValue = logoUrl?.let { ExternalImageCache.get(it) },
        key1 = logoUrl,
    ) {
        value = if (!logoUrl.isNullOrBlank()) ExternalImageCache.load(logoUrl) else null
    }

    val eyebrow = when (spotlight) {
        is CinemaSpotlight.ContinueVideo -> "CONTINUE WATCHING"
        is CinemaSpotlight.FeaturedLibraryVideo -> when (spotlight.tile.kind) {
            LibraryKind.Series -> "FEATURED TV SHOW"
            LibraryKind.Clip -> "FEATURED VIDEO"
            else -> "FEATURED MOVIE"
        }
        is CinemaSpotlight.FeaturedDiscoverCinema ->
            if (spotlight.item.kind == "series") "POPULAR TV SHOW" else "TRENDING MOVIE"
    }
    val title = when (spotlight) {
        is CinemaSpotlight.ContinueVideo -> spotlight.info.tile.title
        is CinemaSpotlight.FeaturedLibraryVideo -> spotlight.tile.title
        is CinemaSpotlight.FeaturedDiscoverCinema -> spotlight.item.title
    }
    val meta = when (spotlight) {
        is CinemaSpotlight.ContinueVideo -> {
            val info = spotlight.info
            val ep = if (info.tile.kind == LibraryKind.Series && info.entry.isEpisode) "${info.entry.episodeLabel} · " else ""
            val left = if (info.progress.durationMs > 0L) formatTimeLeft(info.progress.durationMs - info.progress.positionMs) else "In progress"
            "$ep$left"
        }
        is CinemaSpotlight.FeaturedLibraryVideo -> when (spotlight.tile.kind) {
            LibraryKind.Movie -> listOfNotNull("Movie", spotlight.tile.year).joinToString(" · ")
            LibraryKind.Series -> listOfNotNull("TV Show", tileFactsLine(spotlight.tile).takeIf { it.isNotBlank() }).joinToString(" · ")
            else -> tileFactsLine(spotlight.tile).ifBlank { "Video" }
        }
        is CinemaSpotlight.FeaturedDiscoverCinema -> listOf(
            if (spotlight.item.kind == "series") "TV Series" else "Movie",
            spotlight.item.year,
            spotlight.item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" }.orEmpty(),
            spotlight.item.runtime,
        ).filter { it.isNotBlank() }.joinToString(" · ")
    }
    val progressFraction = (spotlight as? CinemaSpotlight.ContinueVideo)?.let {
        val p = it.info.progress
        if (p.positionMs > 0L && p.durationMs > 0L) it.info.fraction.coerceIn(0.03f, 1f) else null
    }
    val hue = when (spotlight) {
        is CinemaSpotlight.ContinueVideo -> normalizeHue(spotlight.info.tile.seed)
        is CinemaSpotlight.FeaturedLibraryVideo -> normalizeHue(spotlight.tile.seed)
        is CinemaSpotlight.FeaturedDiscoverCinema -> normalizeHue(sleeveHash(spotlight.item.imdbId))
    }

    val shape = RoundedCornerShape(18.dp)
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(232.dp)
            .clip(shape)
            .border(0.75.dp, GlassBorder, shape)
            .clickable {
                when (spotlight) {
                    is CinemaSpotlight.ContinueVideo -> onOpenTitle(spotlight.info.tile.key)
                    is CinemaSpotlight.FeaturedLibraryVideo -> onOpenTitle(spotlight.tile.key)
                    is CinemaSpotlight.FeaturedDiscoverCinema -> onOpenDiscoverCinema(spotlight.item)
                }
            },
    ) {
        val resolvedArt = heroArt
        if (resolvedArt != null) {
            Image(
                bitmap = resolvedArt,
                contentDescription = title,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.verticalGradient(
                            0.0f to Bg.copy(alpha = 0.18f),
                            0.45f to Bg.copy(alpha = 0.56f),
                            1.0f to Bg.copy(alpha = 0.94f),
                        ),
                    ),
            )
        } else {
            val glowA = Color.hsl(hue.toFloat(), 0.45f, 0.22f)
            Canvas(Modifier.fillMaxSize()) {
                drawRect(Brush.verticalGradient(0.0f to glowA, 1.0f to CardBg))
                drawCircle(
                    brush = Brush.radialGradient(
                        0.0f to Color.hsl(((hue + 140) % 360).toFloat(), 0.55f, 0.42f, alpha = 0.22f),
                        1.0f to Color.Transparent,
                        center = Offset(size.width * 0.8f, size.height * 0.2f),
                        radius = size.width * 0.6f,
                    ),
                    radius = size.width * 0.6f,
                    center = Offset(size.width * 0.8f, size.height * 0.2f),
                )
            }
        }

        Column(
            modifier = Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            Text(
                text = eyebrow,
                color = Pearl.copy(alpha = 0.78f),
                fontSize = 10.sp,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = 1.4.sp,
            )
            val resolvedLogo = logoArt
            if (resolvedLogo != null) {
                Image(
                    bitmap = resolvedLogo,
                    contentDescription = title,
                    contentScale = ContentScale.Fit,
                    alignment = Alignment.CenterStart,
                    modifier = Modifier.heightIn(max = 46.dp).widthIn(max = 210.dp),
                )
            } else {
                Text(
                    text = title,
                    color = Ink,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.5).sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (meta.isNotBlank()) {
                Text(
                    text = meta,
                    color = Ink.copy(alpha = 0.78f),
                    fontSize = 12.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (progressFraction != null) {
                LinearProgressIndicator(
                    progress = { progressFraction },
                    modifier = Modifier
                        .fillMaxWidth(0.55f)
                        .height(3.dp)
                        .clip(PillShape),
                    color = Brand,
                    trackColor = Color.White.copy(alpha = 0.24f),
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.padding(top = 2.dp),
            ) {
                HeroPrimaryButton(
                    text = when (spotlight) {
                        is CinemaSpotlight.ContinueVideo -> "Resume"
                        is CinemaSpotlight.FeaturedLibraryVideo -> "Play"
                        is CinemaSpotlight.FeaturedDiscoverCinema -> "Watch"
                    },
                    icon = PlayIcon,
                    shape = PillShape,
                    onClick = {
                        when (spotlight) {
                            is CinemaSpotlight.ContinueVideo -> onResumeVideo(spotlight.info)
                            is CinemaSpotlight.FeaturedLibraryVideo -> onPlayVideo(spotlight.tile)
                            is CinemaSpotlight.FeaturedDiscoverCinema -> onOpenDiscoverCinema(spotlight.item)
                        }
                    },
                )
                val libTile = when (spotlight) {
                    is CinemaSpotlight.ContinueVideo -> spotlight.info.tile
                    is CinemaSpotlight.FeaturedLibraryVideo -> spotlight.tile
                    is CinemaSpotlight.FeaturedDiscoverCinema -> null
                }
                if (libTile != null && (libTile.kind == LibraryKind.Movie || libTile.kind == LibraryKind.Series)) {
                    HeroGlassButton(
                        text = "Sources",
                        icon = GlobeIcon,
                        shape = PillShape,
                        onClick = {
                            val entry = (spotlight as? CinemaSpotlight.ContinueVideo)?.info?.entry
                                ?: libTile.items.firstOrNull()?.entry
                            onSourcesVideo(libTile, entry)
                        },
                    )
                }
                HeroGlassButton(
                    text = "Details",
                    shape = PillShape,
                    onClick = {
                        when (spotlight) {
                            is CinemaSpotlight.ContinueVideo -> onOpenTitle(spotlight.info.tile.key)
                            is CinemaSpotlight.FeaturedLibraryVideo -> onOpenTitle(spotlight.tile.key)
                            is CinemaSpotlight.FeaturedDiscoverCinema -> onOpenDiscoverCinema(spotlight.item)
                        }
                    },
                )
            }
        }
    }
}

private fun buildQuickGridTiles(
    likedSongs: List<SavedSongRecord>,
    recentSongs: List<SavedSongRecord>,
    homeAlbums: List<LibraryTile>,
    discoverAlbums: List<SuggestedAlbum>,
    activeTrackId: String?,
    isPlaying: Boolean,
    model: AppModel,
    onOpenLikedSongs: () -> Unit,
    onOpenAlbum: (String) -> Unit,
): List<QuickGridTile> {
    val result = mutableListOf<QuickGridTile>()
    val seen = HashSet<String>()

    // Slot 1: Pinned Liked Songs collection
    result.add(
        QuickGridTile(
            id = "quick-liked-songs",
            title = "Liked Songs",
            subtitle = if (likedSongs.isNotEmpty()) plural(likedSongs.size, "song", "songs") else "Your favorites",
            isLikedCollection = true,
            onClick = onOpenLikedSongs,
        ),
    )

    // Next slots: Recent played songs (deduplicated by album or song id)
    for (song in recentSongs) {
        if (result.size >= 6) break
        val dedupeKey = if (song.albumKey.isNotBlank()) "alb:${song.albumKey}" else "song:${song.id}"
        if (!seen.add(dedupeKey)) continue
        result.add(
            QuickGridTile(
                id = "quick-rec-${song.id}",
                title = song.title,
                subtitle = song.artist,
                isPlaying = isPlaying && song.id == activeTrackId,
                hue = song.hue,
                seed = song.seed,
                monogram = song.monogramText,
                artist = song.artist,
                albumName = song.album.ifBlank { song.title },
                artUrl = song.artUrl,
                onClick = {
                    val idx = recentSongs.indexOfFirst { it.id == song.id }.coerceAtLeast(0)
                    model.playSavedSongsList(
                        songs = recentSongs.take(12),
                        startIndex = idx,
                        sourceLabel = "Listen Again",
                        shuffleOn = false,
                    )
                },
            ),
        )
    }

    // Fill remaining slots from library albums
    for (album in homeAlbums) {
        if (result.size >= 6) break
        if (!seen.add("alb:${album.key}")) continue
        val title = album.album.ifBlank { album.title }
        result.add(
            QuickGridTile(
                id = "quick-alb-${album.key}",
                title = title,
                subtitle = album.artist,
                hue = album.hue,
                seed = album.seed,
                monogram = album.monogramText,
                artist = album.artist,
                albumName = title,
                onClick = { onOpenAlbum(album.key) },
                onLongClick = { model.openPeek(PeekTarget.LibraryAlbum(album)) },
            ),
        )
    }

    // Fill any remaining slots with Discover albums so fresh libraries feel alive immediately
    for (alb in discoverAlbums) {
        if (result.size >= 6) break
        val key = "disc:${fold(alb.artist)}|${fold(alb.title)}"
        if (!seen.add(key)) continue
        val seed = sleeveHash("${alb.artist}|${alb.title}")
        val hue = (((seed % 360L).toInt()) + 360) % 360
        result.add(
            QuickGridTile(
                id = "quick-$key",
                title = alb.title,
                subtitle = alb.artist,
                hue = hue,
                seed = seed,
                monogram = alb.title.take(2).uppercase(),
                artist = alb.artist,
                albumName = alb.title,
                artUrl = alb.artUrl,
                onClick = {
                    model.openExternalAlbum(
                        browseId = "",
                        title = alb.title,
                        artist = alb.artist,
                        artUrl = alb.artUrl,
                    )
                },
                onLongClick = { model.openPeek(PeekTarget.DiscoverAlbum(alb)) },
            ),
        )
    }

    return result
}

private fun buildContinueVideos(
    catalog: LibraryCatalog,
    history: Map<String, WatchProgress>,
    model: AppModel,
): List<ContinueVideoItem> {
    val result = mutableListOf<ContinueVideoItem>()
    for (tile in catalog.videos) {
        val best = tile.items
            .mapNotNull { item ->
                val p = history[item.entry.key] ?: return@mapNotNull null
                if (!p.partial) return@mapNotNull null
                val pct = if (p.durationMs > 0L) p.positionMs.toFloat() / p.durationMs else 0f
                if (p.durationMs > 0L && (pct < 0.01f || pct > 0.96f)) return@mapNotNull null
                Triple(item.entry, p, pct)
            }
            .maxByOrNull { it.second.updatedAt } ?: continue

        val (entry, prog, pct) = best
        val title = if (tile.kind == LibraryKind.Series && entry.isEpisode) {
            "${tile.title} · ${entry.episodeLabel}"
        } else {
            tile.title
        }
        val subtitle = if (prog.durationMs > 0L) {
            formatTimeLeft(prog.durationMs - prog.positionMs)
        } else {
            "In progress"
        }
        result.add(
            ContinueVideoItem(
                key = "v:${entry.key}",
                title = title,
                subtitle = subtitle,
                updatedAt = prog.updatedAt,
                progress = pct,
                seed = tile.seed,
                imdb = tile.imdb,
                kindLabel = posterKindLabel(tile.kind),
                onClick = {
                    model.playEntryOrCascade(
                        entry = entry,
                        tile = tile,
                        startPositionMs = prog.positionMs,
                    )
                },
                onLongClick = { model.openPeek(PeekTarget.LibraryTitle(tile)) },
            ),
        )
    }
    return result.sortedByDescending { it.updatedAt }.take(8)
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ContinueVideoCard(item: ContinueVideoItem) {
    val haptics = LocalHapticFeedback.current
    Column(
        modifier = Modifier
            .width(214.dp)
            .combinedClickable(
                onClick = item.onClick,
                onLongClick = {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    item.onLongClick()
                },
            ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        WideTitleArt(
            title = item.title,
            seed = item.seed,
            badge = null,
            progress = item.progress,
            kindLabel = item.kindLabel,
            imdb = item.imdb,
            showTitleOverlay = false,
            borderless = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Text(
            text = item.title,
            color = Ink,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = item.subtitle,
            color = Dim,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun AlbumShelfCard(
    album: LibraryTile,
    onOpen: () -> Unit,
    onPlay: () -> Unit,
    modifier: Modifier = Modifier.width(136.dp),
    showPlayOverlay: Boolean = false,
    showStateLine: Boolean = false,
    onLongClick: (() -> Unit)? = null,
) {
    val (stateText, isOk) = tileStateLabel(album)
    Column(
        modifier = modifier.combinedClickable(
            onClick = onOpen,
            onLongClick = onLongClick,
        ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .border(0.75.dp, GlassHighlight, RoundedCornerShape(12.dp)),
        ) {
            AlbumSleeve(
                hue = album.hue,
                seed = album.seed,
                monogramText = album.monogramText,
                artist = album.artist,
                albumName = album.album.ifBlank { album.title },
                cornerRadius = 12.dp,
                borderless = true,
                modifier = Modifier.fillMaxWidth(),
                overlay = if (showPlayOverlay) {
                    {
                        Box(
                            modifier = Modifier
                                .align(Alignment.BottomEnd)
                                .padding(8.dp)
                                .size(32.dp)
                                .clip(CircleShape)
                                .background(Bg.copy(alpha = 0.78f))
                                .clickable(onClick = onPlay),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(PlayIcon, "Play ${album.album.ifBlank { album.title }}", tint = Ink, modifier = Modifier.size(16.dp))
                        }
                    }
                } else {
                    null
                },
            )
        }
        Text(
            text = album.album.ifBlank { album.title },
            color = Ink,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = album.artist.ifBlank { plural(album.items.size, "track", "tracks") },
            color = Dim,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (showStateLine && isOk) {
            Text(stateText, color = Accent, fontSize = 11.sp, maxLines = 1)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun WideVideoShelfCard(
    tile: LibraryTile,
    onClick: () -> Unit,
    onLongClick: (() -> Unit)? = null,
) {
    val sizeText = tile.items.firstOrNull()?.entry?.size?.takeIf { it > 0L }?.let { formatBytes(it) }
    Column(
        modifier = Modifier
            .width(204.dp)
            .combinedClickable(
                onClick = onClick,
                onLongClick = onLongClick,
            ),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        WideTitleArt(
            title = tile.title,
            seed = tile.seed,
            kindLabel = posterKindLabel(tile.kind),
            imdb = tile.imdb,
            showTitleOverlay = false,
            borderless = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Text(tile.title, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(listOfNotNull("Video", sizeText).joinToString(" · "), color = Dim, fontSize = 12.sp, maxLines = 1)
    }
}
