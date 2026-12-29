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
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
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
import androidx.compose.runtime.derivedStateOf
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
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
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
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.Entry
import com.peartube.app.ExternalImageCache
import com.peartube.app.FollowedChannel
import com.peartube.app.HomeScope
import com.peartube.app.ListenTab
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.MusicState
import com.peartube.app.PeekTarget
import com.peartube.app.Room
import com.peartube.app.SavedSongRecord
import com.peartube.app.Settings
import com.peartube.app.Status
import com.peartube.app.SuggestedAlbum
import com.peartube.app.ThumbHash
import com.peartube.app.TrackMenuTarget
import com.peartube.app.VideoResumeInfo
import com.peartube.app.WatchProgress
import com.peartube.app.canonicalSongId
import com.peartube.app.extractImdbId
import com.peartube.app.findStartedVideos
import com.peartube.app.fold
import com.peartube.app.formatTimeLeft
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbHeroBackdropUrl
import com.peartube.app.imdbLogoUrl
import com.peartube.app.imdbPosterUrl
import com.peartube.app.resolveCinemaHeroImageCandidates
import com.peartube.app.isReachable
import com.peartube.app.isSaved
import com.peartube.app.plural
import com.peartube.app.primaryEntryForVideo
import com.peartube.app.sleeveHash
import com.peartube.app.tileFactsLine
import com.peartube.app.tileStateLabel
import com.peartube.app.toTrackItems
import com.peartube.shared.formatBytes
import java.util.Locale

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
    onHeroBleedChanged: (Boolean) -> Unit = {},
    scope: HomeScope = HomeScope.Music,
) {
    val settings by model.settings.collectAsState()
    val status by model.status.collectAsState()
    val entries by model.entries.collectAsState()
    val history by model.watchHistory.collectAsState()
    val musicState by model.musicState.collectAsState()
    val storedLikes by model.likedSongs.collectAsState()
    val likedSongs = remember(storedLikes, catalog) { catalog.distinctSongs(storedLikes) }
    val recentSongs by model.recentSongs.collectAsState()
    val musicMood by model.musicDiscoverMood.collectAsState()
    val musicDiscover by model.musicDiscoverData.collectAsState()
    val musicDiscoverLoading by model.musicDiscoverLoading.collectAsState()
    val globalRadioLoading by model.globalRadioLoading.collectAsState()
    val globalRadioSubtitle by model.globalRadioSubtitle.collectAsState()
    val cinemaData by model.cinemaDiscoverData.collectAsState()
    val cinemaLoading by model.cinemaDiscoverLoading.collectAsState()
    val homeCatalogShelves by model.homeCatalogShelves.collectAsState()
    val becauseYouWatchedShelves by model.becauseYouWatchedShelves.collectAsState()
    val recentWatches by model.recentWatches.collectAsState()
    val haptics = LocalHapticFeedback.current

    var showAllPorchPeople by rememberSaveable { mutableStateOf(false) }
    val savedTrackCount = remember(catalog.allTracks) { catalog.allTracks.count { isSaved(it.entry) } }

    LaunchedEffect(settings.privateRouting, musicDiscover) {
        if (!settings.privateRouting && musicDiscover == null && !musicDiscoverLoading) {
            model.loadMusicDiscover()
        }
    }
    LaunchedEffect(likedSongs.size, recentSongs.size, catalog.allTracks.size) {
        model.refreshGlobalRadioSubtitle()
    }
    LaunchedEffect(settings.privateRouting, cinemaData) {
        if (!settings.privateRouting && cinemaData == null && !cinemaLoading) {
            model.loadCinemaDiscover()
        }
    }
    LaunchedEffect(status?.apiUrl, settings.privateRouting, settings.p2pOnlyMetadata) {
        model.refreshHomeCatalogShelves(force = false)
        model.refreshBecauseYouWatchedShelves(force = false)
    }

    val likedIds = remember(likedSongs, catalog) { catalog.likedIds(likedSongs) }
    val activeTrackId = musicState.currentTrack?.let { cur ->
        canonicalSongId(cur.title, cur.artist, cur.key, cur.externalVideoId)
    }

    val startedVideos = remember(catalog.videos, history) {
        findStartedVideos(catalog.videos, history)
    }
    // Wave 2 #3 & Law 3: Cinema Seat prioritizes unfinished films/series so short clips never bury them.
    val cinemaSeat = remember(startedVideos) {
        selectCinemaSeat(startedVideos)
    }
    val continueVideos = remember(catalog.videos, history) {
        buildContinueVideos(catalog, history, model)
    }
    val remainingContinueVideos = remember(continueVideos, cinemaSeat) {
        val seatKey = cinemaSeat?.entry?.key?.let { "v:$it" }
        if (seatKey == null) continueVideos else continueVideos.filterNot { it.key == seatKey }
    }
    val localContinueKeys = remember(cinemaSeat, remainingContinueVideos) {
        buildSet {
            cinemaSeat?.entry?.key?.let { add(it) }
            remainingContinueVideos.forEach { add(it.key.removePrefix("v:")) }
        }
    }
    val homeRecentWatches = remember(recentWatches, localContinueKeys) {
        recentWatches.filter { entry ->
            entry.kind != "library" || entry.entryKey.isBlank() || entry.entryKey !in localContinueKeys
        }.take(16)
    }
    val homeBywShelves = remember(becauseYouWatchedShelves) {
        becauseYouWatchedShelves.take(3)
    }
    // Wave 2 #4: The Porch — one equal slot per followed channel ordered by latest drop, zero probes.
    val followedChannels by model.followedChannels.collectAsState()
    val scopedPorchRows = remember(catalog.tiles, entries, followedChannels, scope) {
        val kind = when (scope) {
            HomeScope.Music -> PorchKind.Music
            HomeScope.Watch -> PorchKind.Video
            else -> PorchKind.Any
        }
        buildPorchRows(catalog, entries, followedChannels, kind)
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
        val ownedSigs = homeAlbums.filter { it.isReachable() }.map { "${fold(it.artist)}|${fold(it.album.ifBlank { it.title })}" }.toHashSet()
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
        buildMusicArtists(
            catalog,
            musicDiscover?.artists.orEmpty(),
            onOpenSuggestedArtist = { model.openExternalArtist(name = it.name, artUrl = it.artUrl) },
            onOpenArtist = onOpenArtist,
        )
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
        recentWatches.isNotEmpty() ||
        musicState.currentTrack != null ||
        musicDiscover?.songs?.isNotEmpty() == true ||
        cinemaData?.movies?.isNotEmpty() == true ||
        cinemaData?.series?.isNotEmpty() == true ||
        homeCatalogShelves.isNotEmpty() ||
        becauseYouWatchedShelves.isNotEmpty()

    val contentTop = if (topPadding > 0.dp) topPadding else heroTopInset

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
                        "Explore Music, Watch, or Search, or paste a link to add to your library."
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

    val stageItems: List<CinemaSpotlight> = remember(startedVideos, films, catalog.clips, cinemaData, homeCatalogShelves) {
        buildList {
            startedVideos.firstOrNull()?.let { add(CinemaSpotlight.ContinueVideo(it)) }
            val addedImdb = mapNotNull { (it as? CinemaSpotlight.ContinueVideo)?.info?.tile?.imdb }.toMutableSet()
            films.filter { !it.imdb.isNullOrBlank() && it.imdb !in addedImdb }.take(2).forEach { tile ->
                tile.imdb?.let { addedImdb.add(it) }
                add(CinemaSpotlight.FeaturedLibraryVideo(tile))
            }
            val shelfPool = homeCatalogShelves
                .take(2)
                .flatMap { it.items.take(4) }
                .map { it.toCinemaDiscoverItem() }
            val discoverPool = (shelfPool + cinemaData?.movies.orEmpty().take(4) + cinemaData?.series.orEmpty().take(3))
                .filter { it.imdbId.isNotBlank() && it.imdbId !in addedImdb }
            discoverPool.forEach { item ->
                if (size < 5 && item.imdbId !in addedImdb) {
                    addedImdb.add(item.imdbId)
                    add(CinemaSpotlight.FeaturedDiscoverCinema(item))
                }
            }
            if (isEmpty() && catalog.clips.isNotEmpty()) {
                add(CinemaSpotlight.FeaturedLibraryVideo(catalog.clips.first()))
            }
        }.take(5)
    }

    val showMusic = scope == HomeScope.All || scope == HomeScope.Music
    val jumpBack = remember(showMusic, catalog.albums, recentSongs) {
        if (showMusic) jumpBackInAlbum(catalog, recentSongs) else null
    }
    val showWatch = scope == HomeScope.All || scope == HomeScope.Watch
    val showFullBleedStage = showWatch && stageItems.isNotEmpty()
    val listState = rememberLazyListState()
    val heroBleedActive by remember(showFullBleedStage) {
        derivedStateOf {
            showFullBleedStage &&
                listState.firstVisibleItemIndex == 0 &&
                listState.firstVisibleItemScrollOffset < 220
        }
    }
    LaunchedEffect(heroBleedActive) {
        onHeroBleedChanged(heroBleedActive)
    }
    LaunchedEffect(showFullBleedStage) {
        if (showFullBleedStage && listState.firstVisibleItemIndex <= 1) {
            listState.scrollToItem(0)
        }
    }

    LazyColumn(
        state = listState,
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(
            top = if (showFullBleedStage) 0.dp else contentTop + 4.dp,
            bottom = bottomPadding,
        ),
        verticalArrangement = Arrangement.spacedBy(24.dp),
    ) {
        // Opening Full-Bleed Editorial Cinema Stage (bleeds cleanly behind status bar)
        if (showFullBleedStage) {
            item(key = "home-editorial-stage") {
                HomeEditorialCinemaStage(
                    items = stageItems,
                    topSafeInset = heroTopInset,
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
                )
            }
        }

        // Music room, design frame 1: Jump back in, Albums you like, Quick Picks, Artists, then the older shelves.
        if (jumpBack != null) {
            item(key = "home-jump-back-in") {
                JumpBackInCard(
                    album = jumpBack,
                    onOpen = { onOpenAlbum(jumpBack.key) },
                    onPlay = { shuffle ->
                        val tracks = jumpBack.toTrackItems()
                        if (tracks.isNotEmpty()) {
                            model.music.playTrackList(tracks, if (shuffle) -1 else 0, jumpBack.album.ifBlank { jumpBack.title }, shuffleOn = shuffle)
                        }
                    },
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }
        if (showMusic) {
            item(key = "home-albums-you-like") {
                val liked = remember(catalog.albums, likedIds) { catalog.albums.filter { isAlbumLiked(it, likedIds) } }
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(
                        title = "Albums you like",
                        actionLabel = "See all",
                        onAction = { model.openMusicLibrary(ListenTab.Liked) },
                    )
                    if (liked.isEmpty()) {
                        Text(
                            text = "No liked albums yet. Tap the heart on a song.",
                            color = Dim,
                            fontSize = 14.sp,
                            modifier = Modifier.padding(horizontal = 20.dp),
                        )
                    } else {
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            items(liked, key = { "liked-alb-${it.key}" }) { album ->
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
                        }
                    }
                }
            }
        }

        // Band 4: Quick Picks with its mood chips (they moved here from Listen › For You)
        if (showMusic && (quickPickTracks.isNotEmpty() || (!settings.privateRouting && musicDiscoverLoading))) {
            item(key = "home-quick-picks") {
                QuickPicksPagerSection(
                    title = "Quick Picks",
                    tracks = quickPickTracks,
                    activeTrackId = activeTrackId,
                    likedIds = likedIds,
                    loading = musicDiscoverLoading,
                    showMoodPills = true,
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
                    onLongClickTrack = { pick ->
                        val s = pick.record
                        model.openTrackMenu(
                            TrackMenuTarget(
                                title = s.title,
                                artist = s.artist,
                                album = s.album,
                                albumBrowseId = s.albumBrowseId,
                                albumKey = s.albumKey,
                                videoId = s.externalVideoId,
                                entryKey = s.entryKey,
                                artUrl = s.artUrl,
                                inLibrary = pick.inLibrary,
                                isExternal = !pick.inLibrary,
                                savedRecord = s,
                            ),
                        )
                    },
                    actionLabel = "Library",
                    onAction = { model.openMusicLibrary() },
                )
            }
        }

        // Band 6: Artists (Kopuz circular portraits)
        if (showMusic && homeArtists.isNotEmpty()) {
            item(key = "home-artists") {
                ArtistsCircleShelfSection(
                    title = "Artists",
                    artists = homeArtists,
                    actionLabel = "See all",
                    onAction = { model.openMusicLibrary(ListenTab.Artists) },
                )
            }
        }

        // Band 1.4: Upfront 1-tap Global Radio Play/Shuffle hero
        if (showMusic) {
            item(key = "home-global-radio-hero") {
                GlobalRadioHeroCard(
                    musicState = musicState,
                    subtitle = globalRadioSubtitle,
                    loading = globalRadioLoading,
                    privateRouting = settings.privateRouting,
                    onPlayRadio = { model.startGlobalRadio(freshMix = true) },
                    onShuffleFreshMix = { model.startGlobalRadio(freshMix = true) },
                    onTogglePlayPause = { model.music.togglePlayPause() },
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Band 1.5: Instant 1-tap Music Launchpad (Search Music, Resume, Shuffle Liked, Saved on Device)
        val curTrack = musicState.currentTrack
        val pausedForVideoTrack = if (showMusic && musicState.pausedForVideo) curTrack else null
        if (showMusic) {
            item(key = "home-fast-music-launch") {
                MusicFastLaunchStrip(
                    musicState = musicState,
                    likedCount = likedSongs.size,
                    savedTrackCount = savedTrackCount,
                    recentSongs = recentSongs,
                    showSearchBar = scope == HomeScope.Music,
                    hideResumeChip = pausedForVideoTrack != null,
                    onSearchMusic = { model.openMusicSearch() },
                    onResumeMusic = { model.music.play() },
                    onShuffleLiked = { model.shuffleLikedMusic() },
                    onPlaySaved = { model.playSavedLibraryMusic(shuffle = true) },
                    onReplayRecent = {
                        if (recentSongs.isNotEmpty()) {
                            model.playSavedSongsList(
                                songs = recentSongs.take(12),
                                startIndex = 0,
                                sourceLabel = "Listen Again",
                                shuffleOn = false,
                            )
                        }
                    },
                )
            }
        }

        // Band 2: Show Kopuz-inspired Resume Music banner when music was paused for a video
        // (avoids duplicating the active track already displayed in the floating MiniPlayerDock).
        if (pausedForVideoTrack != null) {
            item(key = "home-resume-music") {
                val trackId = canonicalSongId(pausedForVideoTrack.title, pausedForVideoTrack.artist, pausedForVideoTrack.key, pausedForVideoTrack.externalVideoId)
                ResumeMusicCard(
                    state = musicState,
                    liked = trackId in likedIds,
                    onOpenPlayer = onOpenMusicPlayer,
                    onTogglePlay = { model.music.togglePlayPause() },
                    onToggleLike = { model.toggleLikeTrack(pausedForVideoTrack) },
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Band 3: In Music scope show compact 2-column Jump Back In grid (6 targets above the fold,
        // zero horizontal scrolling); in All scope keep the Editorial Vinyl Rotation Shelf.
        if (showMusic && quickGridTiles.isNotEmpty()) {
            item(key = "home-quick-grid") {
                if (scope == HomeScope.Music) {
                    QuickAccessTwoColumnGrid(
                        tiles = quickGridTiles,
                        modifier = Modifier.padding(horizontal = 20.dp),
                    )
                } else {
                    EditorialVinylRotationShelf(
                        tiles = quickGridTiles,
                        onSeeAll = { model.openMusicLibrary(ListenTab.Albums) },
                    )
                }
            }
        }

        // Wave 2 #3 (Watch scope): Night Table Cinema Seat surfaces directly at the top when in Watch scope
        if (scope == HomeScope.Watch && cinemaSeat != null) {
            item(key = "home-cinema-seat-watch") {
                CinemaSeatCard(
                    info = cinemaSeat,
                    onResume = {
                        model.playEntryOrCascade(
                            entry = cinemaSeat.entry,
                            tile = cinemaSeat.tile,
                            startPositionMs = cinemaSeat.progress.positionMs,
                        )
                    },
                    onOpenTitle = { onOpenTitle(cinemaSeat.tile.key) },
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Wave 2 #4: The Porch ("From People You Follow") — one equal slot per followed person
        if (scopedPorchRows.isNotEmpty()) {
            item(key = "home-the-porch") {
                ThePorchSection(
                    rows = scopedPorchRows,
                    expanded = showAllPorchPeople,
                    onToggleExpanded = { showAllPorchPeople = !showAllPorchPeople },
                    onOpenAlbum = onOpenAlbum,
                    onOpenTitle = onOpenTitle,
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

        // Band 7: Albums (1:1 borderless covers — library + Discover albums)
        if (showMusic && (homeAlbums.isNotEmpty() || discoverAlbums.isNotEmpty())) {
            item(key = "home-albums") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(
                        title = if (homeAlbums.isNotEmpty()) "Albums" else "Albums to Explore",
                        actionLabel = "See all",
                        onAction = { model.openMusicLibrary(ListenTab.Albums) },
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
                homeRecentWatches.isNotEmpty() ||
                cinemaSpotlight != null ||
                homeVideos.isNotEmpty() ||
                homeBywShelves.isNotEmpty() ||
                homeCatalogShelves.isNotEmpty() ||
                cinemaData?.movies?.isNotEmpty() == true ||
                cinemaData?.series?.isNotEmpty() == true
            )
        if (showMusic && hasVideoSections) {
            item(key = "home-modality-divider") {
                HorizontalDivider(
                    thickness = 0.5.dp,
                    color = ListDivider,
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }

        // Band 8: Wave 2 #3 The Night Table (Cinema Seat) + remaining unfinished videos
        if (showWatch && scope != HomeScope.Watch && cinemaSeat != null) {
            item(key = "home-cinema-seat") {
                CinemaSeatCard(
                    info = cinemaSeat,
                    onResume = {
                        model.playEntryOrCascade(
                            entry = cinemaSeat.entry,
                            tile = cinemaSeat.tile,
                            startPositionMs = cinemaSeat.progress.positionMs,
                        )
                    },
                    onOpenTitle = { onOpenTitle(cinemaSeat.tile.key) },
                    modifier = Modifier.padding(horizontal = 20.dp),
                )
            }
        }
        if (showWatch && remainingContinueVideos.isNotEmpty()) {
            item(key = "home-continue-watching") {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(title = if (cinemaSeat != null) "More to Finish" else "Continue Watching")
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 20.dp),
                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        items(remainingContinueVideos, key = { it.key }) { item ->
                            ContinueVideoCard(item)
                        }
                    }
                }
            }
        }

        // Band 9: Compact Editorial Cinema Card (only when stage isn't already showing it)
        if (showWatch && !showFullBleedStage && cinemaSpotlight != null && cinemaSeat == null && (scope == HomeScope.Watch || continueVideos.isEmpty())) {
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
                        onAction = { model.selectRoom(Room.Watch, tab = 0) },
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

        if (showWatch && homeRecentWatches.isNotEmpty()) {
            item(key = "home-recently-watched") {
                RecentlyWatchedRail(
                    items = homeRecentWatches,
                    apiUrl = status?.apiUrl,
                    failClosed = settings.privateRouting || settings.p2pOnlyMetadata,
                    onOpen = { model.openRecentWatch(it) },
                    horizontalPadding = 20.dp,
                )
            }
        }

        // Band 11: Recommendations ("Because you watched") + curated zero-duplicate discovery shelves
        if (showWatch && homeBywShelves.isNotEmpty()) {
            items(homeBywShelves, key = { "home-byw-${it.id}" }) { shelf ->
                CatalogDiscoveryShelfRow(
                    shelf = shelf,
                    onSelectItem = { model.openCinemaDetail(it.toCinemaDiscoverItem()) },
                    onSeeAll = { model.openCatalogShelfBrowse(shelf) },
                    onLoadMore = { model.loadMoreBecauseYouWatchedShelf(shelf.id) },
                    horizontalPadding = 20.dp,
                )
            }
        }

        if (showWatch && homeCatalogShelves.isNotEmpty()) {
            items(homeCatalogShelves, key = { "home-shelf-${it.id}" }) { shelf ->
                CatalogDiscoveryShelfRow(
                    shelf = shelf,
                    onSelectItem = { model.openCinemaDetail(it.toCinemaDiscoverItem()) },
                    onSeeAll = { model.openCatalogShelfBrowse(shelf) },
                    onLoadMore = { model.loadMoreHomeCatalogShelf(shelf.id) },
                    horizontalPadding = 20.dp,
                )
            }
        } else if (showWatch && !settings.privateRouting && (scope == HomeScope.Watch || homeVideos.size < 4)) {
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
        if (remaining > 0) "$remaining up next" else track.album.takeIf { it.isNotBlank() && !it.equals(track.title, ignoreCase = true) },
    ).joinToString(" · ")

    val shape = RoundedCornerShape(14.dp)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(CardBg)
            .clickable(onClick = onOpenPlayer),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 10.dp, end = 10.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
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
                borderless = false,
                modifier = Modifier.size(56.dp),
            )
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
private fun HomeEditorialCinemaStage(
    items: List<CinemaSpotlight>,
    topSafeInset: Dp,
    onPlayVideo: (LibraryTile) -> Unit,
    onResumeVideo: (VideoResumeInfo) -> Unit,
    onSourcesVideo: (LibraryTile, Entry?) -> Unit,
    onOpenTitle: (String) -> Unit,
    onOpenDiscoverCinema: (CinemaDiscoverItem) -> Unit,
) {
    if (items.isEmpty()) return
    val pagerState = rememberPagerState(pageCount = { items.size })

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(418.dp),
    ) {
        HorizontalPager(
            state = pagerState,
            modifier = Modifier.fillMaxSize(),
        ) { page ->
            val spotlight = items[page]
            val imdb = when (spotlight) {
                is CinemaSpotlight.ContinueVideo -> spotlight.info.tile.imdb
                is CinemaSpotlight.FeaturedLibraryVideo -> spotlight.tile.imdb
                is CinemaSpotlight.FeaturedDiscoverCinema -> spotlight.item.imdbId
            }
            val explicitBackdrop = (spotlight as? CinemaSpotlight.FeaturedDiscoverCinema)?.item?.backdropUrl.orEmpty()
            val explicitPoster = (spotlight as? CinemaSpotlight.FeaturedDiscoverCinema)?.item?.posterUrl.orEmpty()
            val heroCandidates = remember(imdb, explicitBackdrop, explicitPoster) {
                resolveCinemaHeroImageCandidates(
                    imdbId = imdb,
                    explicitBackdrop = explicitBackdrop,
                    explicitPoster = explicitPoster,
                )
            }
            val logoUrl = remember(imdb) { imdbLogoUrl(imdb) }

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

            val resumeLabel = if (spotlight is CinemaSpotlight.ContinueVideo) "Continue watching" else null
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
                    spotlight.item.year,
                    spotlight.item.runtime,
                    spotlight.item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" }.orEmpty(),
                    spotlight.item.genres.firstOrNull().orEmpty(),
                ).filter { it.isNotBlank() }.joinToString(" · ")
            }
            val synopsis = (spotlight as? CinemaSpotlight.FeaturedDiscoverCinema)?.item?.description.orEmpty()
            val progressFraction = (spotlight as? CinemaSpotlight.ContinueVideo)?.let {
                val p = it.info.progress
                if (p.positionMs > 0L && p.durationMs > 0L) it.info.fraction.coerceIn(0.03f, 1f) else null
            }

            Box(
                modifier = Modifier
                    .fillMaxSize()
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
                } else {
                    Box(Modifier.fillMaxSize().background(CardBg))
                }
                // Cinematic multi-stop obsidian scrim melting invisibly into Bg at bottom
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(
                            Brush.verticalGradient(
                                0.0f to Bg.copy(alpha = 0.52f),
                                0.28f to Bg.copy(alpha = 0.14f),
                                0.58f to Bg.copy(alpha = 0.52f),
                                0.84f to Bg.copy(alpha = 0.90f),
                                1.0f to Bg,
                            ),
                        ),
                )

                Column(
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .fillMaxWidth()
                        .padding(start = 20.dp, end = 20.dp, top = topSafeInset, bottom = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (resumeLabel != null) {
                        Text(
                            text = resumeLabel,
                            color = Pearl.copy(alpha = 0.76f),
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                    val resolvedLogo = logoArt
                    if (resolvedLogo != null) {
                        Image(
                            bitmap = resolvedLogo,
                            contentDescription = title,
                            contentScale = ContentScale.Fit,
                            alignment = Alignment.CenterStart,
                            modifier = Modifier.heightIn(max = 52.dp).widthIn(max = 240.dp),
                        )
                    } else {
                        Text(
                            text = title,
                            color = Ink,
                            fontSize = 30.sp,
                            lineHeight = 33.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = (-0.8).sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (meta.isNotBlank()) {
                        Text(
                            text = meta,
                            color = Ink.copy(alpha = 0.82f),
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (synopsis.isNotBlank()) {
                        Text(
                            text = synopsis,
                            color = Ink.copy(alpha = 0.68f),
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                            maxLines = 2,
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
                            trackColor = Color.White.copy(alpha = 0.22f),
                        )
                    }
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(top = 4.dp),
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
                    }
                }
            }
        }

        // Minimal editorial hairline dash indicators for swiping featured cinema
        if (items.size > 1) {
            Row(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(end = 20.dp, bottom = 22.dp),
                horizontalArrangement = Arrangement.spacedBy(5.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                repeat(items.size) { idx ->
                    val active = pagerState.currentPage == idx
                    Box(
                        modifier = Modifier
                            .width(if (active) 18.dp else 6.dp)
                            .height(3.dp)
                            .clip(PillShape)
                            .background(if (active) Pearl else Ink.copy(alpha = 0.28f)),
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun EditorialVinylRotationShelf(
    tiles: List<QuickGridTile>,
    onSeeAll: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val haptics = LocalHapticFeedback.current
    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SectionHeader(
            title = "In Rotation",
            actionLabel = "Library",
            onAction = onSeeAll,
        )
        LazyRow(
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            items(tiles.take(8), key = { "vinyl-${it.id}" }) { tile ->
                Column(
                    modifier = Modifier
                        .width(134.dp)
                        .combinedClickable(
                            onClick = tile.onClick,
                            onLongClick = tile.onLongClick?.let { cb ->
                                {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    cb()
                                }
                            },
                        ),
                    verticalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    val sleeveShape = RoundedCornerShape(12.dp)
                    Box(
                        modifier = Modifier
                            .size(134.dp)
                            .clip(sleeveShape)
                            .then(
                                if (tile.isPlaying) {
                                    Modifier.border(1.5.dp, Brand, sleeveShape)
                                } else {
                                    Modifier.opticalFrame(sleeveShape)
                                },
                            ),
                    ) {
                        if (tile.isLikedCollection) {
                            LikedSongsEmblem(
                                size = 134.dp,
                                cornerRadius = 12.dp,
                                iconSize = 44.dp,
                            )
                        } else {
                            AlbumSleeve(
                                hue = tile.hue,
                                seed = tile.seed,
                                monogramText = tile.monogram,
                                artist = tile.artist,
                                albumName = tile.albumName.ifBlank { tile.title },
                                artUrl = tile.artUrl.takeIf { it.isNotBlank() },
                                cornerRadius = 12.dp,
                                fontSize = 24.sp,
                                borderless = true,
                                modifier = Modifier.fillMaxSize(),
                            )
                        }
                    }
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = tile.title,
                            color = if (tile.isPlaying) BrandHover else Ink,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (tile.subtitle.isNotBlank()) {
                            Text(
                                text = tile.subtitle,
                                color = Dim,
                                fontSize = 11.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            }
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
                            .then(
                                if (tile.isPlaying) {
                                    Modifier.border(0.75.dp, Brand.copy(alpha = 0.5f), shape)
                                } else {
                                    Modifier
                                },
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
            .opticalFrame(shape)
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
        // Law 1: Optical Frame strictly hugs the cover rect; zero resting corner play overlay.
        AlbumSleeve(
            hue = album.hue,
            seed = album.seed,
            monogramText = album.monogramText,
            artist = album.artist,
            albumName = album.album.ifBlank { album.title },
            cornerRadius = 12.dp,
            borderless = false,
            modifier = Modifier.fillMaxWidth(),
        )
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

/**
 * Law 3 (Separate Media Memory by Cognitive Permanence):
 * Prioritize unfinished feature films & series over transient short clips so clips never bury cinema.
 */
internal fun selectCinemaSeat(startedVideos: List<VideoResumeInfo>): VideoResumeInfo? {
    if (startedVideos.isEmpty()) return null
    return startedVideos.firstOrNull { it.tile.kind != LibraryKind.Clip } ?: startedVideos.first()
}

internal data class PorchPersonRow(
    val sourceKey: String,
    val name: String,
    val personSummary: String,
    val featuredTile: LibraryTile,
    val featuredTitle: String,
    val featuredSubtitle: String,
    val latestOrder: Int,
)

/** Which items a Porch row features: Music › Home shows each channel's latest album, Creators its latest video. */
internal enum class PorchKind {
    Any, Music, Video;

    fun includes(tileKind: LibraryKind): Boolean = when (this) {
        Any -> true
        Music -> tileKind == LibraryKind.Album
        Video -> tileKind != LibraryKind.Album
    }
}

/** A channel's latest item: its tile, and that item's position in catalog order. */
internal data class LatestItem(val tile: LibraryTile, val order: Int)

/**
 * The one "latest" picker: [channelKey]'s latest item of [kind] among [tiles], the tile holding its entry that is last
 * in catalog order ([entryOrder], index in `entries`), as on main. The catalog carries no publication order yet, so
 * a new follower can see an older upload as latest (known, predates S1); when it does, only this function changes.
 */
internal fun latestOf(
    tiles: List<LibraryTile>,
    channelKey: String,
    kind: PorchKind,
    entryOrder: Map<String, Int>,
): LatestItem? {
    var best: LatestItem? = null
    for (t in tiles) {
        if (!kind.includes(t.kind)) continue
        val order = t.items
            .filter { it.entry.source.trim().lowercase(Locale.ROOT) == channelKey }
            .maxOfOrNull { entryOrder[it.entry.key] ?: -1 }
            ?: continue
        if (best == null || order > best.order) best = LatestItem(t, order)
    }
    return best
}

/**
 * Wave 2 #4 — The Porch (`From People You Follow`):
 * Every followed native channel ([FollowedChannels], the one list of follows) with catalog entries of [kind]
 * receives exactly one equal slot, showing its latest item of that kind, ordered by latest drop. A channel with both
 * music and videos shows in both rooms. Zero per-file probes; pure derivation from the follows & catalog tiles.
 */
internal fun buildPorchRows(
    catalog: LibraryCatalog,
    entries: List<Entry>,
    followed: List<FollowedChannel>,
    kind: PorchKind = PorchKind.Any,
): List<PorchPersonRow> {
    if (catalog.tiles.isEmpty()) return emptyList()

    val nameByKey = followed.filter { it.nativeKey.isNotEmpty() }.associate { it.nativeKey to it.name }

    val entryOrderByKey = HashMap<String, Int>(entries.size)
    entries.forEachIndexed { idx, e -> entryOrderByKey[e.key] = idx }

    val tilesBySource = LinkedHashMap<String, MutableList<LibraryTile>>()
    for (tile in catalog.tiles) {
        val sourcesForTile = tile.items
            .map { it.entry.source.trim().lowercase(Locale.ROOT) }
            .filter { it in nameByKey }
            .distinct()
        for (src in sourcesForTile) {
            tilesBySource.getOrPut(src) { mutableListOf() }.add(tile)
        }
    }
    if (tilesBySource.isEmpty()) return emptyList()

    return tilesBySource.entries.mapNotNull { (srcKey, tiles) ->
        val name = nameByKey.getValue(srcKey)
        val (bestTile, bestOrder) = latestOf(tiles, srcKey, kind, entryOrderByKey) ?: return@mapNotNull null
        val albumCount = tiles.count { it.kind == LibraryKind.Album }
        val movieCount = tiles.count { it.kind == LibraryKind.Movie }
        val seriesCount = tiles.count { it.kind == LibraryKind.Series }
        val clipCount = tiles.count { it.kind == LibraryKind.Clip }
        val countParts = buildList {
            if (albumCount > 0) add(if (albumCount == 1) "Album" else "$albumCount albums")
            if (movieCount > 0) add(if (movieCount == 1) "Film" else "$movieCount films")
            if (seriesCount > 0) add(if (seriesCount == 1) "Series" else "$seriesCount shows")
            if (clipCount > 0 && size < 2) add(if (clipCount == 1) "Video" else "$clipCount videos")
        }.take(2)
        val personSummary = if (countParts.isNotEmpty()) {
            "$name · ${countParts.joinToString(" · ")}"
        } else {
            name
        }
        val featuredTitle = if (bestTile.kind == LibraryKind.Album) {
            bestTile.album.ifBlank { bestTile.title }
        } else {
            bestTile.title
        }
        val featuredSubtitle = when (bestTile.kind) {
            LibraryKind.Album -> bestTile.artist.ifBlank { plural(bestTile.items.size, "track", "tracks") }
            LibraryKind.Movie -> listOfNotNull(bestTile.year, "Film").joinToString(" · ")
            LibraryKind.Series -> listOfNotNull(bestTile.year, plural(bestTile.items.size, "episode", "episodes")).joinToString(" · ")
            LibraryKind.Clip -> tileFactsLine(bestTile).ifBlank { "Video" }
        }
        PorchPersonRow(
            sourceKey = srcKey,
            name = name,
            personSummary = personSummary,
            featuredTile = bestTile,
            featuredTitle = featuredTitle,
            featuredSubtitle = featuredSubtitle,
            latestOrder = bestOrder,
        )
    }.sortedWith(
        compareByDescending<PorchPersonRow> { it.latestOrder }
            .thenBy { it.name.lowercase(Locale.ROOT) },
    )
}

/**
 * Wave 2 #3 — The Night Table (Cinema Seat):
 * Calm ~164dp unfinished film/series card framed with cubic scrim, 2dp Pearl progress wire,
 * remaining time, and one warm Pearl Resume CTA. Collapses cleanly to 0dp when empty.
 */
@Composable
private fun CinemaSeatCard(
    info: VideoResumeInfo,
    onResume: () -> Unit,
    onOpenTitle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val tile = info.tile
    val entry = info.entry
    val imdb = tile.imdb
    val imdbTt = remember(imdb) { extractImdbId(imdb) }
    val backdropUrl = remember(imdb) { imdbHeroBackdropUrl(imdb) ?: imdbBackdropUrl(imdb) }
    val posterFallbackUrl = remember(imdb) { imdbPosterUrl(imdb) }
    val heroArt by produceState<ImageBitmap?>(
        initialValue = backdropUrl?.let { ExternalImageCache.get(it) }
            ?: posterFallbackUrl?.let { ExternalImageCache.get(it) }
            ?: ThumbHash.previewBitmapFor(backdropUrl, posterFallbackUrl, imdbTt?.let { "imdb:$it" }, imdbTt),
        key1 = backdropUrl,
        key2 = posterFallbackUrl,
    ) {
        val loaded = when {
            !backdropUrl.isNullOrBlank() -> ExternalImageCache.load(backdropUrl)
                ?: posterFallbackUrl?.let { ExternalImageCache.load(it) }
            !posterFallbackUrl.isNullOrBlank() -> ExternalImageCache.load(posterFallbackUrl)
            else -> null
        }
        if (loaded != null) value = loaded
    }

    val epPrefix = if (tile.kind == LibraryKind.Series && entry.isEpisode) "${entry.episodeLabel} · " else ""
    val remaining = if (info.progress.durationMs > 0L) {
        formatTimeLeft(info.progress.durationMs - info.progress.positionMs)
    } else {
        "In progress"
    }
    val progressFraction = if (info.progress.durationMs > 0L) {
        info.fraction.coerceIn(0.03f, 1f)
    } else {
        0.06f
    }
    val hue = normalizeHue(tile.seed)
    val shape = RoundedCornerShape(18.dp)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(164.dp)
            .clip(shape)
            .opticalFrame(shape)
            .semantics { contentDescription = "Cinema Seat" }
            .testTag("home.cinema_seat")
            .clickable(onClick = onOpenTitle),
    ) {
        val resolvedArt = heroArt
        if (resolvedArt != null) {
            Image(
                bitmap = resolvedArt,
                contentDescription = tile.title,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
            // Melted via cubic scrim + gentle left gradient for calm OLED legibility
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .ditheredCubicScrim(baseColor = Bg, maxAlpha = 0.96f),
            )
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(
                        Brush.horizontalGradient(
                            0.0f to Bg.copy(alpha = 0.72f),
                            0.65f to Bg.copy(alpha = 0.28f),
                            1.0f to Color.Transparent,
                        ),
                    ),
            )
        } else {
            val glowA = Color.hsl(hue.toFloat(), 0.44f, 0.22f)
            Canvas(Modifier.fillMaxSize()) {
                drawRect(Brush.verticalGradient(0.0f to glowA, 1.0f to CardBg))
                drawCircle(
                    brush = Brush.radialGradient(
                        0.0f to Color.hsl(((hue + 140) % 360).toFloat(), 0.50f, 0.40f, alpha = 0.20f),
                        1.0f to Color.Transparent,
                        center = Offset(size.width * 0.82f, size.height * 0.22f),
                        radius = size.width * 0.55f,
                    ),
                    radius = size.width * 0.55f,
                    center = Offset(size.width * 0.82f, size.height * 0.22f),
                )
            }
        }

        Column(
            modifier = Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth()
                .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 14.dp),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(
                text = "CONTINUE WATCHING",
                color = Pearl.copy(alpha = 0.76f),
                fontSize = 10.sp,
                fontWeight = FontWeight.SemiBold,
                letterSpacing = 1.3.sp,
                maxLines = 1,
            )
            Text(
                text = tile.title,
                color = Ink,
                fontSize = 19.sp,
                fontWeight = FontWeight.Bold,
                letterSpacing = (-0.4).sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = "$epPrefix$remaining",
                    color = Ink.copy(alpha = 0.80f),
                    style = TextStyle(
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.Medium,
                        fontFeatureSettings = "tnum",
                    ),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f).padding(end = 12.dp),
                )
                HeroPrimaryButton(
                    text = "Resume",
                    icon = PlayIcon,
                    shape = PillShape,
                    onClick = onResume,
                    modifier = Modifier.heightIn(min = 40.dp),
                )
            }
        }

        // Crisp 2dp Pearl progress wire flush along the bottom edge
        Box(
            modifier = Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth()
                .height(2.dp)
                .background(Pearl.copy(alpha = 0.20f)),
        ) {
            Box(
                modifier = Modifier
                    .fillMaxHeight()
                    .fillMaxWidth(progressFraction)
                    .background(Pearl),
            )
        }
    }
}

/**
 * Wave 2 #4 — The Porch (`From People You Follow`):
 * Neighbor-independent vertical list (max 4–5 rows on Home + `All N people →`),
 * typography left, constant 96×84dp right optical artwork slot (`76×76` square, `56×84` poster, `96×54` wide).
 */
@Composable
internal fun ThePorchSection(
    rows: List<PorchPersonRow>,
    expanded: Boolean,
    onToggleExpanded: () -> Unit,
    onOpenAlbum: (String) -> Unit,
    onOpenTitle: (String) -> Unit,
    title: String = "From People You Follow",
    tag: String = "home.the_porch",
) {
    val cap = if (rows.size <= 5) rows.size else 4
    val shownRows = if (expanded) rows else rows.take(cap)
    val hasMore = rows.size > 5

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .testTag(tag),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        SectionHeader(
            title = title,
            actionLabel = if (hasMore) {
                if (expanded) "Show less" else "All ${rows.size} people →"
            } else {
                null
            },
            onAction = if (hasMore) onToggleExpanded else null,
        )

        Column(modifier = Modifier.fillMaxWidth()) {
            shownRows.forEachIndexed { idx, row ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable {
                            if (row.featuredTile.kind == LibraryKind.Album) {
                                onOpenAlbum(row.featuredTile.key)
                            } else {
                                onOpenTitle(row.featuredTile.key)
                            }
                        }
                        .padding(horizontal = 20.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = row.personSummary,
                            color = Dim,
                            style = TextStyle(
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                fontFeatureSettings = "tnum",
                            ),
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = row.featuredTitle,
                            color = Ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (row.featuredSubtitle.isNotBlank()) {
                            Text(
                                text = row.featuredSubtitle,
                                color = Dim,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }

                    // Constant 96x84dp right-hand optical artwork slot so mixed ratios never collide
                    Box(
                        modifier = Modifier.size(width = 96.dp, height = 84.dp),
                        contentAlignment = Alignment.CenterEnd,
                    ) {
                        val tile = row.featuredTile
                        when (tile.kind) {
                            LibraryKind.Album -> AlbumSleeve(
                                hue = tile.hue,
                                seed = tile.seed,
                                monogramText = tile.monogramText,
                                artist = tile.artist,
                                albumName = tile.album.ifBlank { tile.title },
                                cornerRadius = 10.dp,
                                fontSize = 18.sp,
                                borderless = false,
                                modifier = Modifier.size(76.dp),
                            )
                            LibraryKind.Movie, LibraryKind.Series -> PosterArt(
                                title = tile.title,
                                year = tile.year,
                                seed = tile.seed,
                                kindLabel = posterKindLabel(tile.kind),
                                imdb = tile.imdb,
                                cornerRadius = 8.dp,
                                borderless = false,
                                modifier = Modifier.size(width = 56.dp, height = 84.dp),
                            )
                            LibraryKind.Clip -> WideTitleArt(
                                title = tile.title,
                                seed = tile.seed,
                                kindLabel = posterKindLabel(tile.kind),
                                imdb = tile.imdb,
                                showTitleOverlay = false,
                                borderless = false,
                                modifier = Modifier.size(width = 96.dp, height = 54.dp),
                            )
                        }
                    }
                }
                if (idx < shownRows.lastIndex) {
                    HorizontalDivider(
                        thickness = 0.5.dp,
                        color = ListDivider,
                        modifier = Modifier.padding(horizontal = 20.dp),
                    )
                }
            }
        }
    }
}

/**
 * Music Home's "Jump back in": the library album of the newest song in listening history.
 * No history, or a history of songs outside the library, shows no card.
 */
internal fun jumpBackInAlbum(catalog: LibraryCatalog, recentSongs: List<SavedSongRecord>): LibraryTile? {
    for (song in recentSongs) {
        if (song.albumKey.isNotBlank()) catalog.albumByKey(song.albumKey)?.let { return it }
        if (song.entryKey.isNotBlank()) catalog.albumByKey(song.entryKey)?.let { return it }
    }
    return null
}

@Composable
private fun JumpBackInCard(
    album: LibraryTile,
    onOpen: () -> Unit,
    onPlay: (shuffle: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val hue = ((album.hue % 360) + 360) % 360
    val bloom = Color.hsl(hue.toFloat(), 0.50f, 0.26f)
    val songs = album.items.size
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(20.dp))
            .background(Brush.verticalGradient(0.0f to bloom, 1.0f to CardBg))
            .clickable(onClick = onOpen)
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
            AlbumSleeve(
                hue = album.hue,
                seed = album.seed,
                monogramText = album.monogramText,
                cornerRadius = 12.dp,
                fontSize = 26.sp,
                modifier = Modifier.size(96.dp),
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("JUMP BACK IN", color = BrandHover, fontSize = 11.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.4.sp)
                Text(
                    text = album.album.ifBlank { album.title },
                    color = Ink,
                    fontSize = 22.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = listOf(album.artist, if (songs == 1) "1 song" else "$songs songs").filter { it.isNotBlank() }.joinToString(" · "),
                    color = Dim,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            HeroPrimaryButton(text = "Play", icon = PlayIcon, shape = PillShape, onClick = { onPlay(false) }, modifier = Modifier.weight(1f))
            HeroGlassButton(text = "Shuffle", icon = ShuffleIcon, shape = PillShape, onClick = { onPlay(true) }, modifier = Modifier.weight(1f))
        }
    }
}
