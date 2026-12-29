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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.FavoriteArtistReducer
import com.peartube.app.FollowSource
import com.peartube.app.LibraryCatalog
import com.peartube.app.ResolvedTrackAlbumMeta
import com.peartube.app.SavedSongRecord
import com.peartube.app.TrackMenuTarget
import com.peartube.app.YtmAlbumPage
import com.peartube.app.YtmAlbumSummary
import com.peartube.app.YtmArtistPage
import com.peartube.app.YtmArtistSummary
import com.peartube.app.YtmSongItem
import com.peartube.app.canonicalSongId
import com.peartube.app.fold
import com.peartube.app.libraryArtistKey
import com.peartube.app.isMatchingExternalTrack
import com.peartube.app.isPlayableMusicEntry
import com.peartube.app.toTrackItem
import com.peartube.app.trackName
import com.peartube.app.plural
import com.peartube.app.sleeveHash
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

/**
 * RiPlay-style Artist Page backed by live YouTube Music discography + unified PearTube library shelf.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ExternalArtistDetailScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    browseId: String,
    initialName: String,
    initialArtUrl: String,
    onBack: () -> Unit,
    onOpenLocalAlbum: (String) -> Unit,
    onOpenExternalAlbum: (browseId: String, title: String, artist: String, artUrl: String) -> Unit,
    onOpenExternalArtist: (browseId: String, name: String, artUrl: String) -> Unit,
) {
    val musicState by model.musicState.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    val favoriteArtists by model.favoriteArtists.collectAsState()
    val haptics = LocalHapticFeedback.current
    val likedIds = remember(likedSongs, catalog) { catalog.likedIds(likedSongs) }
    var page by remember(browseId, initialName) { mutableStateOf<YtmArtistPage?>(null) }
    var allSongs by remember(browseId, initialName) { mutableStateOf<List<YtmSongItem>>(emptyList()) }
    var allAlbums by remember(browseId, initialName) { mutableStateOf<List<YtmAlbumSummary>>(emptyList()) }
    var allSingles by remember(browseId, initialName) { mutableStateOf<List<YtmAlbumSummary>>(emptyList()) }
    var loadingDiscography by remember(browseId, initialName) { mutableStateOf(false) }
    var showAllSongs by remember(browseId, initialName) { mutableStateOf(false) }
    var songFilter by remember(browseId, initialName) { mutableStateOf("") }
    var loading by remember(browseId, initialName) { mutableStateOf(true) }
    var failed by remember(browseId, initialName) { mutableStateOf(false) }

    LaunchedEffect(browseId, initialName) {
        loading = true
        failed = false
        val loaded = ExternalDiscoveryApi.loadYtmArtist(
            browseId = browseId.takeIf { it.isNotBlank() },
            artistName = initialName,
        )
        page = loaded
        val resolvedName = loaded?.name?.ifBlank { initialName } ?: initialName
        fun dedupCanonicalSongs(raw: List<YtmSongItem>): List<YtmSongItem> {
            val seenIds = HashSet<String>(raw.size)
            val seenVids = HashSet<String>(raw.size)
            val out = ArrayList<YtmSongItem>(raw.size)
            for (s in raw) {
                val artist = s.artist.ifBlank { resolvedName }
                val cid = canonicalSongId(s.title, artist, externalVideoId = s.videoId)
                if ((s.videoId.isBlank() || seenVids.add(s.videoId)) && (cid.isEmpty() || seenIds.add(cid))) {
                    out.add(s)
                }
            }
            return out
        }
        allSongs = dedupCanonicalSongs(loaded?.topSongs.orEmpty())
        allAlbums = loaded?.albums.orEmpty()
        allSingles = loaded?.singles.orEmpty()
        loading = false
        failed = loaded == null

        if (loaded != null) {
            val hasExtra = loaded.songsBrowseId.isNotBlank() ||
                loaded.albumsBrowseId.isNotBlank() ||
                loaded.singlesBrowseId.isNotBlank()
            if (hasExtra) {
                loadingDiscography = true
                val (fullSongs, fullAlbums, fullSingles) = coroutineScope {
                    val sDef = async {
                        if (loaded.songsBrowseId.isNotBlank()) {
                            ExternalDiscoveryApi.loadYtmArtistAllSongs(
                                songsBrowseId = loaded.songsBrowseId,
                                songsBrowseParams = loaded.songsBrowseParams,
                                artistName = resolvedName,
                                artistBrowseId = loaded.browseId,
                            )
                        } else {
                            emptyList()
                        }
                    }
                    val aDef = async {
                        if (loaded.albumsBrowseId.isNotBlank()) {
                            ExternalDiscoveryApi.loadYtmArtistAllReleases(
                                browseId = loaded.albumsBrowseId,
                                params = loaded.albumsBrowseParams,
                                artistName = resolvedName,
                            )
                        } else {
                            emptyList()
                        }
                    }
                    val gDef = async {
                        if (loaded.singlesBrowseId.isNotBlank()) {
                            ExternalDiscoveryApi.loadYtmArtistAllReleases(
                                browseId = loaded.singlesBrowseId,
                                params = loaded.singlesBrowseParams,
                                artistName = resolvedName,
                            )
                        } else {
                            emptyList()
                        }
                    }
                    Triple(sDef.await(), aDef.await(), gDef.await())
                }
                if (fullSongs.isNotEmpty()) {
                    allSongs = dedupCanonicalSongs(loaded.topSongs + fullSongs)
                }
                if (fullAlbums.isNotEmpty()) {
                    val seen = HashSet<String>()
                    val merged = ArrayList<YtmAlbumSummary>(loaded.albums.size + fullAlbums.size)
                    for (a in loaded.albums + fullAlbums) {
                        if (seen.add(a.browseId)) merged.add(a)
                    }
                    allAlbums = merged
                }
                if (fullSingles.isNotEmpty()) {
                    val seen = HashSet<String>()
                    val merged = ArrayList<YtmAlbumSummary>(loaded.singles.size + fullSingles.size)
                    for (a in loaded.singles + fullSingles) {
                        if (seen.add(a.browseId)) merged.add(a)
                    }
                    allSingles = merged
                }
                loadingDiscography = false
                model.updateFavoriteArtistDiscography(
                    browseId = browseId.ifBlank { loaded.browseId },
                    name = resolvedName,
                    songs = allSongs,
                    artUrl = loaded.artUrl.ifBlank { initialArtUrl },
                    subscribers = loaded.monthlyListeners,
                )
            }
        }
    }

    val resolvedBrowseId = page?.browseId?.ifBlank { browseId } ?: browseId
    // Recovery may resolve an iTunes fallback to YouTube Music. Only content changes provider.
    val followBrowseId = browseId.ifBlank { resolvedBrowseId }
    val displayName = page?.name?.ifBlank { initialName } ?: initialName.ifBlank { "Artist" }
    val heroArt = page?.artUrl?.ifBlank { initialArtUrl } ?: initialArtUrl
    val isFavorited = remember(favoriteArtists, followBrowseId, displayName) {
        FavoriteArtistReducer.isFavorited(favoriteArtists, followBrowseId, displayName, FollowSource.External)
    }
    val seed = remember(displayName) { sleeveHash(fold(displayName)) }
    val hue = remember(seed) { (((seed % 360L).toInt()) + 360) % 360 }
    val topGlow = Color.hsl(hue.toFloat(), 0.52f, 0.24f, alpha = 0.36f)
    val localAlbums = remember(catalog.albums, displayName) {
        if (displayName.isBlank()) emptyList() else catalog.albumsByArtist(displayName)
    }
    val ownedTrackSignatures = remember(catalog.allTracks) {
        catalog.reachableTracks.map { "${fold(it.artist)}|${fold(it.name)}" }.toHashSet()
    }
    val filteredSongs = remember(allSongs, songFilter) {
        val needle = fold(songFilter)
        if (needle.isEmpty()) allSongs
        else allSongs.filter { s ->
            fold(s.title).contains(needle) ||
                fold(s.album).contains(needle) ||
                fold(s.artist).contains(needle)
        }
    }
    val displayedSongs = if (showAllSongs || songFilter.isNotBlank()) filteredSongs else filteredSongs.take(10)

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(340.dp)
                .background(
                    Brush.verticalGradient(
                        0.0f to topGlow,
                        0.65f to Bg.copy(alpha = 0.85f),
                        1.0f to Bg,
                    ),
                ),
        )

        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding(),
            contentPadding = PaddingValues(bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp),
        ) {
            item(key = "header") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
                        Spacer(Modifier.weight(1f))
                        CinemaIcon(
                            icon = SearchIcon,
                            description = "Find lossless",
                            tint = Dim,
                            onClick = { model.openSoulseekSearch(displayName) },
                        )
                    }
                    Spacer(Modifier.height(6.dp))
                    ArtistPortraitCircle(
                        name = displayName,
                        artUrl = heroArt,
                        hue = hue,
                        size = 132.dp,
                    )
                    Spacer(Modifier.height(14.dp))
                    Text(
                        text = displayName,
                        color = Ink,
                        fontSize = 26.sp,
                        lineHeight = 30.sp,
                        fontFamily = FontFamily.SansSerif,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.7).sp,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val meta = listOfNotNull(
                        page?.monthlyListeners?.takeIf { it.isNotBlank() },
                        localAlbums.takeIf { it.isNotEmpty() }?.let { "${plural(it.size, "album", "albums")} in library" },
                    ).joinToString(" · ")
                    if (meta.isNotEmpty()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = meta,
                            color = Dim,
                            fontSize = 13.sp,
                            textAlign = TextAlign.Center,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Spacer(Modifier.height(16.dp))
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        ExplorePrimaryPill(
                            label = "Play",
                            icon = PlayIcon,
                            enabled = allSongs.isNotEmpty(),
                            onClick = {
                                model.playYtmSongList(allSongs, startIndex = 0, sourceLabel = displayName, shuffleOn = false)
                            },
                        )
                        ExploreSecondaryPill(
                            label = "Shuffle",
                            icon = ShuffleIcon,
                            enabled = allSongs.isNotEmpty(),
                            onClick = {
                                model.playYtmSongList(allSongs, startIndex = -1, sourceLabel = displayName, shuffleOn = true)
                            },
                        )
                        ExploreSecondaryPill(
                            label = "Radio",
                            icon = RadioIcon,
                            enabled = allSongs.isNotEmpty() || !page?.radioPlaylistId.isNullOrBlank(),
                            onClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                model.startArtistRadio(
                                    artistName = displayName,
                                    browseId = resolvedBrowseId,
                                    radioPlaylistId = page?.radioPlaylistId.orEmpty(),
                                    radioParams = page?.radioParams.orEmpty(),
                                    radioVideoId = page?.radioVideoId.orEmpty(),
                                    fallbackSongs = allSongs,
                                )
                            },
                        )
                        ExploreSecondaryPill(
                            label = "Find Lossless",
                            icon = SearchIcon,
                            enabled = displayName.isNotBlank(),
                            onClick = { model.openSoulseekSearch(displayName) },
                        )
                        Row(
                            modifier = Modifier
                                .height(40.dp)
                                .clip(PillShape)
                                .background(if (isFavorited) Brand.copy(alpha = 0.22f) else CardBg)
                                .clickable {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.toggleFavoriteArtist(
                                        source = FollowSource.External,
                                        browseId = followBrowseId,
                                        name = displayName,
                                        artUrl = heroArt,
                                        subscribers = page?.monthlyListeners.orEmpty(),
                                        songs = allSongs,
                                    )
                                }
                                .padding(horizontal = 15.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(
                                imageVector = if (isFavorited) HeartFilledIcon else HeartOutlineIcon,
                                contentDescription = if (isFavorited) "Unfollow artist" else "Follow artist",
                                tint = if (isFavorited) BrandHover else Ink,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = if (isFavorited) "Following" else "Follow",
                                color = if (isFavorited) BrandHover else Ink,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                }
            }

            if (localAlbums.isNotEmpty()) {
                item(key = "local-albums") {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(
                            text = "In Your Library",
                            color = Ink,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier.padding(horizontal = 20.dp),
                        )
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            items(localAlbums, key = { "loc-${it.key}" }) { album ->
                                Column(
                                    modifier = Modifier
                                        .width(134.dp)
                                        .clickable { onOpenLocalAlbum(album.key) },
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    AlbumSleeve(
                                        hue = album.hue,
                                        seed = album.seed,
                                        monogramText = album.monogramText,
                                        artist = album.artist,
                                        albumName = album.album.ifBlank { album.title },
                                        cornerRadius = 12.dp,
                                        fontSize = 26.sp,
                                        modifier = Modifier.size(134.dp),
                                    )
                                    Text(
                                        text = album.album.ifBlank { album.title },
                                        color = Ink,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = plural(album.items.size, "track", "tracks"),
                                        color = Accent,
                                        fontSize = 11.5.sp,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            if (loading && page == null) {
                item(key = "loading") {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 40.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(color = BrandHover, strokeWidth = 2.5.dp)
                    }
                }
            } else if (failed) {
                item(key = "empty") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 24.dp, vertical = 24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "Could not load artist discography right now.",
                            color = Dim,
                            fontSize = 14.sp,
                            textAlign = TextAlign.Center,
                        )
                        ExploreSecondaryPill(
                            label = "Search Sources",
                            icon = SearchIcon,
                            enabled = true,
                            onClick = { model.openSearchFor(displayName, askRelays = true) },
                        )
                    }
                }
            }

            if (allSongs.isNotEmpty()) {
                item(key = "top-songs-title") {
                    Column(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = if (allSongs.size > 5) "Songs (${allSongs.size})" else "Top Songs",
                                color = Ink,
                                fontSize = 18.sp,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.weight(1f),
                            )
                            if (loadingDiscography) {
                                CircularProgressIndicator(
                                    color = BrandHover,
                                    strokeWidth = 1.8.dp,
                                    modifier = Modifier.size(15.dp),
                                )
                            } else if (allSongs.size > 10 && songFilter.isBlank()) {
                                Text(
                                    text = if (showAllSongs) "Show top 10" else "See all ${allSongs.size}",
                                    color = BrandHover,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier
                                        .clip(PillShape)
                                        .clickable { showAllSongs = !showAllSongs }
                                        .padding(horizontal = 8.dp, vertical = 4.dp),
                                )
                            }
                        }
                        if (allSongs.size > 10) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(38.dp)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(CardBg)
                                    .border(StrokeHairline, FieldEdge, RoundedCornerShape(10.dp))
                                    .padding(horizontal = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(SearchIcon, null, tint = Dim, modifier = Modifier.size(15.dp))
                                Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                                    if (songFilter.isEmpty()) {
                                        Text("Search ${allSongs.size} songs by $displayName…", color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    BasicTextField(
                                        value = songFilter,
                                        onValueChange = { songFilter = it },
                                        singleLine = true,
                                        textStyle = TextStyle(color = Ink, fontSize = 13.sp),
                                        cursorBrush = SolidColor(BrandHover),
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                                if (songFilter.isNotEmpty()) {
                                    Icon(
                                        imageVector = CloseIcon,
                                        contentDescription = "Clear song filter",
                                        tint = Dim,
                                        modifier = Modifier
                                            .size(16.dp)
                                            .clickable { songFilter = "" },
                                    )
                                }
                            }
                        }
                    }
                }
                itemsIndexed(displayedSongs, key = { idx, s -> "song-$idx-${s.videoId}" }) { idx, song ->
                    val artistName = song.artist.ifBlank { displayName }
                    val inLibrary = "${fold(artistName)}|${fold(song.title)}" in ownedTrackSignatures
                    val songId = canonicalSongId(song.title, artistName, externalVideoId = song.videoId)
                    val activeKey = isMatchingExternalTrack(musicState.currentTrack, song, fallbackArtist = displayName)
                    YtmSongListRow(
                        song = song,
                        indexLabel = null,
                        inLibrary = inLibrary,
                        isActive = activeKey,
                        isBuffering = activeKey && musicState.buffering && musicState.playing,
                        isPlaying = activeKey && musicState.playing,
                        liked = songId in likedIds,
                        onToggleLike = { model.toggleLikeYtmSong(song, fallbackArtist = displayName) },
                        onPlay = {
                            model.playYtmSongList(displayedSongs, startIndex = idx, sourceLabel = displayName, shuffleOn = false)
                        },
                        onSave = { model.saveYtmSongToLibrary(song) },
                        onLongClick = {
                            model.openTrackMenu(
                                TrackMenuTarget(
                                    title = song.title,
                                    artist = artistName,
                                    artistBrowseId = song.artistBrowseId.ifBlank { resolvedBrowseId },
                                    album = song.album,
                                    albumBrowseId = song.albumBrowseId,
                                    videoId = song.videoId,
                                    durationText = song.durationText,
                                    playsText = song.playsText,
                                    artUrl = song.artUrl,
                                    inLibrary = inLibrary,
                                    isExternal = true,
                                    ytmSong = song.copy(artist = artistName, artistBrowseId = song.artistBrowseId.ifBlank { resolvedBrowseId }),
                                ),
                            )
                        },
                        modifier = Modifier.padding(horizontal = 16.dp),
                    )
                }
                if (!showAllSongs && songFilter.isBlank() && allSongs.size > 10) {
                    item(key = "show-all-songs-btn") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Row(
                                modifier = Modifier
                                    .cardSurface(PillShape)
                                    .clickable { showAllSongs = true }
                                    .padding(horizontal = 18.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "Show all ${allSongs.size} songs",
                                    color = Ink,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }
                }
            }

            if (allAlbums.isNotEmpty()) {
                item(key = "albums-shelf") {
                    YtmAlbumCarouselShelf(
                        title = if (allAlbums.size > 1) "Albums (${allAlbums.size})" else "Albums",
                        albums = allAlbums,
                        onOpenAlbum = { alb ->
                            onOpenExternalAlbum(alb.browseId, alb.title, alb.artist.ifBlank { displayName }, alb.artUrl)
                        },
                    )
                }
            }

            if (allSingles.isNotEmpty()) {
                item(key = "singles-shelf") {
                    YtmAlbumCarouselShelf(
                        title = if (allSingles.size > 1) "Singles & EPs (${allSingles.size})" else "Singles & EPs",
                        albums = allSingles,
                        onOpenAlbum = { alb ->
                            onOpenExternalAlbum(alb.browseId, alb.title, alb.artist.ifBlank { displayName }, alb.artUrl)
                        },
                    )
                }
            }

            val related = page?.relatedArtists.orEmpty()
            if (related.isNotEmpty()) {
                item(key = "related-artists") {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text(
                            text = "Fans Also Like",
                            color = Ink,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.Bold,
                            modifier = Modifier.padding(horizontal = 20.dp),
                        )
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            items(related, key = { "rel-${it.browseId}" }) { artist ->
                                YtmArtistChipCard(
                                    artist = artist,
                                    onClick = { onOpenExternalArtist(artist.browseId, artist.name, artist.artUrl) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * RiPlay-style Album Page with complete numbered tracklist, 1-tap play/shuffle, and Save to PearTube Music Library.
 */
@Composable
fun ExternalAlbumDetailScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    browseId: String,
    initialTitle: String,
    initialArtist: String,
    initialArtUrl: String,
    onBack: () -> Unit,
    onOpenExternalArtist: (browseId: String, name: String, artUrl: String) -> Unit,
) {
    val musicState by model.musicState.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    val likedIds = remember(likedSongs, catalog) { catalog.likedIds(likedSongs) }
    var page by remember(browseId, initialTitle, initialArtist) { mutableStateOf<YtmAlbumPage?>(null) }
    var loading by remember(browseId, initialTitle, initialArtist) { mutableStateOf(true) }
    var failed by remember(browseId, initialTitle, initialArtist) { mutableStateOf(false) }
    var showProvenance by remember(browseId, initialTitle, initialArtist) { mutableStateOf(false) }

    LaunchedEffect(browseId, initialTitle, initialArtist, catalog.albums) {
        loading = true
        failed = false
        val loaded = ExternalDiscoveryApi.loadYtmAlbum(
            browseId = browseId.takeIf { it.isNotBlank() },
            artist = initialArtist,
            albumTitle = initialTitle,
        )
        if (loaded != null) {
            page = loaded
            loading = false
            failed = false
        } else {
            val localFallback = catalog.findAlbumByMeta(initialTitle, initialArtist)
            val playableLocal = localFallback?.items?.filter { isPlayableMusicEntry(it.entry) }.orEmpty()
            if (localFallback != null && playableLocal.isNotEmpty()) {
                page = YtmAlbumPage(
                    browseId = browseId,
                    title = localFallback.album.ifBlank { localFallback.title },
                    artist = localFallback.artist.ifBlank { initialArtist },
                    artistBrowseId = "",
                    year = localFallback.year.orEmpty(),
                    artUrl = initialArtUrl,
                    tracks = playableLocal.map { item ->
                        YtmSongItem(
                            videoId = "",
                            title = trackName(item.entry),
                            artist = item.entry.music?.artist?.takeIf { it.isNotBlank() } ?: localFallback.artist,
                            album = localFallback.album.ifBlank { localFallback.title },
                            durationText = "",
                            artUrl = initialArtUrl,
                            artistBrowseId = "",
                            albumBrowseId = browseId,
                        )
                    },
                )
                loading = false
                failed = false
            } else {
                page = null
                loading = false
                failed = true
            }
        }
    }

    val displayTitle = page?.title?.ifBlank { initialTitle } ?: initialTitle.ifBlank { "Album" }
    val displayArtist = page?.artist?.ifBlank { initialArtist } ?: initialArtist
    val heroArt = page?.artUrl?.ifBlank { initialArtUrl } ?: initialArtUrl
    val seed = remember(displayArtist, displayTitle) { sleeveHash("${fold(displayArtist)}\n${fold(displayTitle)}") }
    val hue = remember(seed) { (((seed % 360L).toInt()) + 360) % 360 }
    val topGlow = Color.hsl(hue.toFloat(), 0.54f, 0.24f, alpha = 0.36f)
    val ownedTrackSignatures = remember(catalog.allTracks) {
        catalog.reachableTracks.map { "${fold(it.artist)}|${fold(it.name)}" }.toHashSet()
    }
    val allTracks = page?.tracks.orEmpty()
    val ownedCount = remember(allTracks, ownedTrackSignatures) {
        allTracks.count { t -> "${fold(t.artist)}|${fold(t.title)}" in ownedTrackSignatures }
    }
    val extProvenance = remember(allTracks.size, ownedCount) {
        buildExternalAlbumProvenance(
            sourceLabel = "YouTube Music",
            totalTracks = allTracks.size,
            ownedCount = ownedCount,
        )
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(360.dp)
                .background(
                    Brush.verticalGradient(
                        0.0f to topGlow,
                        0.68f to Bg.copy(alpha = 0.85f),
                        1.0f to Bg,
                    ),
                ),
        )

        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding(),
            contentPadding = PaddingValues(bottom = 32.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item(key = "album-header") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
                        Spacer(Modifier.weight(1f))
                        CinemaIcon(
                            icon = SearchIcon,
                            description = "Find lossless",
                            tint = Dim,
                            onClick = {
                                val q = listOf(displayArtist, displayTitle).filter { it.isNotBlank() }.joinToString(" ")
                                model.openSoulseekSearch(q)
                            },
                        )
                    }
                    Spacer(Modifier.height(6.dp))
                    AlbumSleeve(
                        hue = hue,
                        seed = seed,
                        monogramText = displayTitle.take(2).uppercase(),
                        artist = displayArtist,
                        albumName = displayTitle,
                        artUrl = heroArt.takeIf { it.isNotBlank() },
                        cornerRadius = 18.dp,
                        fontSize = 44.sp,
                        borderless = false,
                        modifier = Modifier.size(204.dp),
                    )
                    Spacer(Modifier.height(16.dp))
                    Text(
                        text = displayTitle,
                        color = Ink,
                        fontSize = 22.sp,
                        lineHeight = 26.sp,
                        fontFamily = FontFamily.SansSerif,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.5).sp,
                        textAlign = TextAlign.Center,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (displayArtist.isNotBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = displayArtist,
                            color = BrandHover,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = TextAlign.Center,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable {
                                onOpenExternalArtist(page?.artistBrowseId.orEmpty(), displayArtist, "")
                            },
                        )
                    }
                    val tracks = page?.tracks.orEmpty()
                    val facts = listOfNotNull(
                        page?.year?.takeIf { it.isNotBlank() },
                        tracks.takeIf { it.isNotEmpty() }?.let { plural(it.size, "track", "tracks") },
                    ).joinToString(" · ")
                    if (facts.isNotEmpty()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = facts,
                            color = Dim,
                            fontSize = 12.5.sp,
                            maxLines = 1,
                        )
                    }
                    Spacer(Modifier.height(16.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ExplorePrimaryPill(
                            label = "Play",
                            icon = PlayIcon,
                            enabled = tracks.isNotEmpty(),
                            onClick = {
                                model.playYtmSongList(tracks, startIndex = 0, sourceLabel = displayTitle, shuffleOn = false)
                            },
                        )
                        ExploreSecondaryPill(
                            label = "Shuffle",
                            icon = ShuffleIcon,
                            enabled = tracks.isNotEmpty(),
                            onClick = {
                                model.playYtmSongList(tracks, startIndex = -1, sourceLabel = displayTitle, shuffleOn = true)
                            },
                        )
                        ExploreSecondaryPill(
                            label = "Save",
                            icon = AddIcon,
                            enabled = tracks.isNotEmpty(),
                            onClick = { page?.let { model.saveYtmAlbumToLibrary(it) } },
                        )
                    }
                    CalmProvenanceTruthLine(
                        summary = extProvenance,
                        onClick = { showProvenance = true },
                        centered = true,
                    )
                }
            }

            if (loading && page == null) {
                item(key = "alb-loading") {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 40.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(color = BrandHover, strokeWidth = 2.5.dp)
                    }
                }
            } else if (failed) {
                item(key = "alb-failed") {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 24.dp, vertical = 24.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "Could not load album tracklist right now.",
                            color = Dim,
                            fontSize = 14.sp,
                            textAlign = TextAlign.Center,
                        )
                        ExploreSecondaryPill(
                            label = "Find Lossless",
                            icon = SearchIcon,
                            enabled = true,
                            onClick = {
                                val q = listOf(displayArtist, displayTitle).filter { it.isNotBlank() }.joinToString(" ")
                                model.openSoulseekSearch(q)
                            },
                        )
                    }
                }
            }

            val tracks = page?.tracks.orEmpty()
            itemsIndexed(tracks, key = { idx, t -> "trk-$idx-${t.videoId}" }) { idx, song ->
                val artistName = song.artist.ifBlank { displayArtist }
                val inLibrary = "${fold(artistName)}|${fold(song.title)}" in ownedTrackSignatures
                val songId = canonicalSongId(song.title, artistName, externalVideoId = song.videoId)
                val isActive = isMatchingExternalTrack(musicState.currentTrack, song, fallbackArtist = displayArtist)
                YtmSongListRow(
                    song = song,
                    indexLabel = (idx + 1).toString().padStart(2, '0'),
                    inLibrary = inLibrary,
                    isActive = isActive,
                    isBuffering = isActive && musicState.buffering && musicState.playing,
                    isPlaying = isActive && musicState.playing,
                    liked = songId in likedIds,
                    onToggleLike = { model.toggleLikeYtmSong(song, fallbackArtist = displayArtist) },
                    onPlay = {
                        model.playYtmSongList(tracks, startIndex = idx, sourceLabel = displayTitle, shuffleOn = false)
                    },
                    onSave = { model.saveYtmSongToLibrary(song) },
                    onLongClick = {
                        model.openTrackMenu(
                            TrackMenuTarget(
                                title = song.title,
                                artist = artistName,
                                artistBrowseId = song.artistBrowseId.ifBlank { page?.artistBrowseId.orEmpty() },
                                album = song.album.ifBlank { displayTitle },
                                albumBrowseId = song.albumBrowseId.ifBlank { page?.browseId.orEmpty().ifBlank { browseId } },
                                videoId = song.videoId,
                                durationText = song.durationText,
                                playsText = song.playsText,
                                artUrl = song.artUrl.ifBlank { heroArt },
                                inLibrary = inLibrary,
                                isExternal = true,
                                ytmSong = song.copy(
                                    artist = artistName,
                                    artistBrowseId = song.artistBrowseId.ifBlank { page?.artistBrowseId.orEmpty() },
                                    album = song.album.ifBlank { displayTitle },
                                    albumBrowseId = song.albumBrowseId.ifBlank { page?.browseId.orEmpty().ifBlank { browseId } },
                                    artUrl = song.artUrl.ifBlank { heroArt },
                                ),
                            ),
                        )
                    },
                    modifier = Modifier.padding(horizontal = 16.dp),
                )
            }
        }

        if (showProvenance) {
            ProvenanceBottomSheet(
                title = displayTitle,
                summary = extProvenance,
                onDismiss = { showProvenance = false },
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun YtmSongListRow(
    song: YtmSongItem,
    indexLabel: String?,
    inLibrary: Boolean,
    isActive: Boolean,
    isBuffering: Boolean,
    isPlaying: Boolean,
    onPlay: () -> Unit,
    onSave: () -> Unit,
    modifier: Modifier = Modifier,
    liked: Boolean = false,
    onToggleLike: (() -> Unit)? = null,
    onLongClick: (() -> Unit)? = null,
) {
    val haptics = LocalHapticFeedback.current
    val rowShape = RoundedCornerShape(10.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(rowShape)
            .background(if (isActive) Brand.copy(alpha = 0.14f) else Color.Transparent)
            .combinedClickable(
                onClick = onPlay,
                onLongClick = onLongClick?.let { cb ->
                    {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        cb()
                    }
                },
            )
            .padding(start = 6.dp, end = 4.dp, top = 7.dp, bottom = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (indexLabel != null) {
            Box(
                modifier = Modifier.width(30.dp),
                contentAlignment = Alignment.Center,
            ) {
                when {
                    isBuffering -> CircularProgressIndicator(
                        modifier = Modifier.size(14.dp),
                        color = BrandHover,
                        strokeWidth = 1.8.dp,
                    )
                    isActive -> Icon(
                        imageVector = if (isPlaying) PauseIcon else PlayIcon,
                        contentDescription = null,
                        tint = BrandHover,
                        modifier = Modifier.size(16.dp),
                    )
                    else -> Text(
                        text = indexLabel,
                        color = Dim,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            Spacer(Modifier.width(6.dp))
        } else {
            val seed = sleeveHash("${song.artist}|${song.title}|${song.videoId}")
            val hue = (((seed % 360L).toInt()) + 360) % 360
            Box(modifier = Modifier.size(46.dp)) {
                AlbumSleeve(
                    hue = hue,
                    seed = seed,
                    monogramText = song.title.take(2).uppercase(),
                    artist = song.artist,
                    albumName = song.album.ifBlank { song.title },
                    artUrl = song.artUrl.takeIf { it.isNotBlank() },
                    cornerRadius = 10.dp,
                    fontSize = 15.sp,
                    modifier = Modifier.fillMaxSize(),
                )
                if (isActive) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .clip(RoundedCornerShape(10.dp))
                            .background(Bg.copy(alpha = 0.55f)),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (isBuffering) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(18.dp),
                                color = Pearl,
                                strokeWidth = 2.dp,
                            )
                        } else {
                            Icon(
                                imageVector = if (isPlaying) PauseIcon else PlayIcon,
                                contentDescription = null,
                                tint = Pearl,
                                modifier = Modifier.size(20.dp),
                            )
                        }
                    }
                }
            }
            Spacer(Modifier.width(12.dp))
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = song.title,
                color = if (isActive) BrandHover else Ink,
                fontSize = 14.5.sp,
                fontWeight = if (isActive) FontWeight.SemiBold else FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val sub = listOfNotNull(
                song.artist.takeIf { it.isNotBlank() },
                song.album.takeIf { it.isNotBlank() && indexLabel == null },
                song.playsText.takeIf { it.isNotBlank() && indexLabel == null },
                if (inLibrary) "In library" else null,
            ).joinToString(" · ")
            if (sub.isNotEmpty()) {
                Text(
                    text = sub,
                    color = if (inLibrary) Accent else Dim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (song.durationText.isNotBlank()) {
            Spacer(Modifier.width(8.dp))
            Text(
                text = song.durationText,
                color = Dim,
                fontSize = 12.sp,
                maxLines = 1,
            )
        }
        if (onToggleLike != null) {
            LikeSongButton(
                liked = liked,
                onToggle = onToggleLike,
                touchSize = 36.dp,
                iconSize = 18.dp,
                unlikedTint = Dim.copy(alpha = 0.5f),
            )
        }
        Spacer(Modifier.width(2.dp))
        Box(
            modifier = Modifier
                .size(36.dp)
                .clip(CircleShape)
                .clickable(onClick = onSave),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = if (inLibrary) CheckIcon else AddIcon,
                contentDescription = if (inLibrary) "In library" else "Add to Music library",
                tint = if (inLibrary) Accent else Dim,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
internal fun YtmArtistChipCard(
    artist: YtmArtistSummary,
    onClick: () -> Unit,
) {
    val seed = sleeveHash(fold(artist.name))
    val hue = (((seed % 360L).toInt()) + 360) % 360
    Column(
        modifier = Modifier
            .width(92.dp)
            .clickable(onClick = onClick),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        ArtistPortraitCircle(
            name = artist.name,
            artUrl = artist.artUrl,
            hue = hue,
            size = 80.dp,
        )
        Text(
            text = artist.name,
            color = Ink,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            textAlign = TextAlign.Center,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.fillMaxWidth(),
        )
        if (artist.subscribers.isNotBlank()) {
            Text(
                text = artist.subscribers.substringBefore(" monthly").substringBefore(" subscribers"),
                color = Dim,
                fontSize = 10.5.sp,
                textAlign = TextAlign.Center,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

@Composable
internal fun YtmAlbumCarouselShelf(
    title: String,
    albums: List<YtmAlbumSummary>,
    onOpenAlbum: (YtmAlbumSummary) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(
            text = title,
            color = Ink,
            fontSize = 18.sp,
            fontWeight = FontWeight.Bold,
            modifier = Modifier.padding(horizontal = 20.dp),
        )
        LazyRow(
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            items(albums, key = { "ytm-alb-${it.browseId}" }) { alb ->
                YtmAlbumCard(album = alb, onClick = { onOpenAlbum(alb) })
            }
        }
    }
}

@Composable
internal fun YtmAlbumCard(
    album: YtmAlbumSummary,
    onClick: () -> Unit,
) {
    val seed = sleeveHash("${fold(album.artist)}\n${fold(album.title)}")
    val hue = (((seed % 360L).toInt()) + 360) % 360
    Column(
        modifier = Modifier
            .width(134.dp)
            .clickable(onClick = onClick),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        AlbumSleeve(
            hue = hue,
            seed = seed,
            monogramText = album.title.take(2).uppercase(),
            artist = album.artist,
            albumName = album.title,
            artUrl = album.artUrl.takeIf { it.isNotBlank() },
            cornerRadius = 12.dp,
            fontSize = 24.sp,
            modifier = Modifier.size(134.dp),
        )
        Text(
            text = album.title,
            color = Ink,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        val sub = listOfNotNull(
            album.year.takeIf { it.isNotBlank() },
            album.artist.takeIf { it.isNotBlank() },
        ).joinToString(" · ").ifBlank { album.subtitle }
        if (sub.isNotEmpty()) {
            Text(
                text = sub,
                color = Dim,
                fontSize = 11.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
internal fun ArtistPortraitCircle(
    name: String,
    artUrl: String,
    hue: Int,
    size: androidx.compose.ui.unit.Dp,
) {
    val seed = sleeveHash(fold(name))
    Box(
        modifier = Modifier
            .size(size)
            .clip(CircleShape)
            .opticalFrame(CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        AlbumSleeve(
            hue = hue,
            seed = seed,
            monogramText = name.take(2).uppercase(),
            artist = name,
            albumName = name,
            artUrl = artUrl.takeIf { it.isNotBlank() },
            cornerRadius = size / 2,
            fontSize = (size.value * 0.28f).sp,
            modifier = Modifier.fillMaxSize(),
        )
    }
}

@Composable
private fun ExplorePrimaryPill(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .height(40.dp)
            .clip(PillShape)
            .background(if (enabled) Pearl else GlassBg)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 20.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (enabled) PearlInk else Dim,
            modifier = Modifier.size(17.dp),
        )
        Text(
            text = label,
            color = if (enabled) PearlInk else Dim,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun ExploreSecondaryPill(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .height(40.dp)
            .clip(PillShape)
            .background(CardBg)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 15.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (enabled) Ink else Dim,
            modifier = Modifier.size(16.dp),
        )
        Text(
            text = label,
            color = if (enabled) Ink else Dim,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
        )
    }
}

/**
 * Spotify / Apple Music-style long-press track detail & quick action bottom sheet.
 * Lazily resolves canonical album metadata for streaming songs when omitted from search rows,
 * lets the user jump directly to the album or full artist discography, follow the artist, like,
 * queue, save to library, or find lossless copies.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TrackDetailActionSheet(
    model: AppModel,
    catalog: LibraryCatalog,
    target: TrackMenuTarget,
    onDismiss: () -> Unit,
    onOpenLocalAlbum: (String) -> Unit,
    onOpenLocalArtist: (String) -> Unit,
) {
    val likedSongs by model.likedSongs.collectAsState()
    val favoriteArtists by model.favoriteArtists.collectAsState()
    val haptics = LocalHapticFeedback.current
    var resolvedMeta by remember(target) { mutableStateOf<ResolvedTrackAlbumMeta?>(null) }

    LaunchedEffect(target) {
        if (target.isExternal && (target.album.isBlank() || target.albumBrowseId.isBlank())) {
            resolvedMeta = ExternalDiscoveryApi.resolveTrackAlbumMeta(
                videoId = target.videoId.takeIf { it.isNotBlank() },
                artist = target.artist,
                title = target.title,
                albumBrowseId = target.albumBrowseId,
            )
        }
    }

    val effectiveArtist = resolvedMeta?.artist?.ifBlank { target.artist } ?: target.artist
    val effectiveAlbum = resolvedMeta?.album?.ifBlank { target.album } ?: target.album
    val effectiveAlbumBrowseId = resolvedMeta?.albumBrowseId?.ifBlank { target.albumBrowseId } ?: target.albumBrowseId
    val effectiveYear = resolvedMeta?.year.orEmpty()
    val effectiveArtUrl = target.artUrl.ifBlank { resolvedMeta?.artUrl.orEmpty() }
    val songId = remember(target, effectiveArtist) {
        canonicalSongId(
            title = target.title,
            artist = effectiveArtist,
            entryKey = target.entryKey,
            externalVideoId = target.videoId,
        )
    }
    val isLiked = remember(likedSongs, songId, catalog) {
        songId.isNotBlank() && catalog.isLiked(likedSongs, songId)
    }
    val localArtist = if (!target.isExternal && target.artistBrowseId.isBlank() && effectiveArtist.isNotBlank()) {
        catalog.libraryArtist(effectiveArtist)
    } else null
    val source = if (localArtist == null) FollowSource.External else FollowSource.Library
    val isArtistFollowed = remember(favoriteArtists, target.artistBrowseId, effectiveArtist, source) {
        FavoriteArtistReducer.isFavorited(favoriteArtists, target.artistBrowseId, effectiveArtist, source)
    }
    val localAlbumMatch = remember(catalog.albums, target.albumKey, effectiveAlbum, effectiveArtist) {
        target.albumKey.takeIf { it.isNotBlank() }?.let(catalog::albumByKey)
            ?: effectiveAlbum.takeIf { it.isNotBlank() }?.let { alb ->
                catalog.albums.firstOrNull {
                    fold(it.album.ifBlank { it.title }) == fold(alb) &&
                        (effectiveArtist.isBlank() || libraryArtistKey(it.artist) == libraryArtistKey(effectiveArtist))
                }
            }
    }
    val canOpenAlbum = localAlbumMatch != null || effectiveAlbum.isNotBlank() || effectiveAlbumBrowseId.isNotBlank()
    val canOpenArtist = effectiveArtist.isNotBlank() || target.artistBrowseId.isNotBlank()

    fun openAlbum() {
        onDismiss()
        if (localAlbumMatch != null) {
            onOpenLocalAlbum(localAlbumMatch.key)
        } else if (effectiveAlbum.isNotBlank() || effectiveAlbumBrowseId.isNotBlank()) {
            model.openExternalAlbum(
                browseId = effectiveAlbumBrowseId,
                title = effectiveAlbum.ifBlank { target.title },
                artist = effectiveArtist,
                artUrl = effectiveArtUrl,
            )
        }
    }

    fun openArtist() {
        onDismiss()
        if (localArtist != null) {
            onOpenLocalArtist(localArtist.key)
        } else {
            model.openExternalArtist(
                browseId = target.artistBrowseId,
                name = effectiveArtist,
                artUrl = "",
            )
        }
    }

    // The row as it is listed now: another release of the song can have taken its place.
    fun toPlayableTrack() = target.localTrack?.let { row -> catalog.allTracks.firstOrNull { it.item.matches(row.key) }?.toTrackItem() ?: row }
        ?: target.savedRecord?.toPlayableTrackItem(catalog)
        ?: target.ytmSong?.let { SavedSongRecord.fromYtmSong(it, fallbackArtist = effectiveArtist)?.toPlayableTrackItem(catalog) }
        ?: SavedSongRecord(
            id = songId.ifBlank { "tmp:${target.title}" },
            title = target.title,
            artist = effectiveArtist,
            album = effectiveAlbum,
            albumKey = target.albumKey,
            entryKey = target.entryKey,
            artUrl = effectiveArtUrl,
            albumBrowseId = effectiveAlbumBrowseId,
            externalVideoId = target.videoId,
        ).toPlayableTrackItem(catalog)

    val seed = remember(target.title, effectiveArtist, effectiveAlbum) {
        sleeveHash("$effectiveArtist|$effectiveAlbum|${target.title}|${target.videoId}")
    }
    val hue = remember(seed) { (((seed % 360L).toInt()) + 360) % 360 }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = CardBg,
        contentColor = Ink,
        dragHandle = {
            Box(
                modifier = Modifier
                    .padding(top = 12.dp, bottom = 8.dp)
                    .size(width = 36.dp, height = 4.dp)
                    .clip(PillShape)
                    .background(GlassBorder),
            )
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .navigationBarsPadding()
                .padding(horizontal = 20.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // Song header with cover art + clickable artist & album
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                AlbumSleeve(
                    hue = hue,
                    seed = seed,
                    monogramText = target.title.take(2).uppercase(),
                    artist = effectiveArtist,
                    albumName = effectiveAlbum.ifBlank { target.title },
                    artUrl = effectiveArtUrl.takeIf { it.isNotBlank() },
                    cornerRadius = 12.dp,
                    fontSize = 20.sp,
                    modifier = Modifier.size(62.dp),
                )
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(3.dp),
                ) {
                    Text(
                        text = target.title,
                        color = Ink,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (effectiveArtist.isNotBlank()) {
                        Text(
                            text = effectiveArtist,
                            color = BrandHover,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable { openArtist() },
                        )
                    }
                    if (effectiveAlbum.isNotBlank()) {
                        Text(
                            text = if (effectiveYear.isNotBlank()) "$effectiveAlbum · $effectiveYear" else effectiveAlbum,
                            color = Dim,
                            fontSize = 12.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.clickable { openAlbum() },
                        )
                    }
                }
            }

            // Song & release details card
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(CardBg)
                    .padding(horizontal = 14.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (effectiveArtist.isNotBlank()) {
                    TrackDetailInfoRow(
                        label = "Artist",
                        value = effectiveArtist,
                        valueColor = BrandHover,
                        onClick = ::openArtist,
                    )
                }
                if (effectiveAlbum.isNotBlank()) {
                    HorizontalDivider(color = ListDivider, thickness = 0.5.dp)
                    TrackDetailInfoRow(
                        label = "Album",
                        value = if (effectiveYear.isNotBlank()) "$effectiveAlbum ($effectiveYear)" else effectiveAlbum,
                        valueColor = BrandHover,
                        onClick = ::openAlbum,
                    )
                }
                if (target.durationText.isNotBlank() || target.playsText.isNotBlank()) {
                    HorizontalDivider(color = ListDivider, thickness = 0.5.dp)
                    TrackDetailInfoRow(
                        label = "Details",
                        value = listOfNotNull(
                            target.durationText.takeIf { it.isNotBlank() },
                            target.playsText.takeIf { it.isNotBlank() },
                        ).joinToString(" · "),
                    )
                }
                HorizontalDivider(color = ListDivider, thickness = 0.5.dp)
                TrackDetailInfoRow(
                    label = "Source",
                    value = if (target.inLibrary) "In Your Library" else "YouTube Music · Streaming",
                    valueColor = if (target.inLibrary) Accent else Ink,
                )
            }

            // Spotify / Apple Music action rows
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(CardElevated),
            ) {
                TrackSheetActionRow(
                    icon = RadioIcon,
                    iconTint = BrandHover,
                    label = "Start Song Radio",
                    subtitle = "Similar tracks based on ${target.title}",
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        model.startSongRadio(toPlayableTrack())
                        onDismiss()
                    },
                )
                if (canOpenArtist) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    TrackSheetActionRow(
                        icon = RadioIcon,
                        label = "Start Artist Radio",
                        subtitle = "$effectiveArtist & similar artists",
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            model.startArtistRadio(
                                artistName = effectiveArtist,
                                browseId = target.artistBrowseId,
                            )
                            onDismiss()
                        },
                    )
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                TrackSheetActionRow(
                    icon = if (isLiked) HeartFilledIcon else HeartOutlineIcon,
                    iconTint = if (isLiked) BrandHover else Ink,
                    label = if (isLiked) "Remove from Liked Songs" else "Like Song",
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        val record = target.savedRecord
                            ?: target.ytmSong?.let { SavedSongRecord.fromYtmSong(it, fallbackArtist = effectiveArtist) }
                            ?: target.localTrack?.let { SavedSongRecord.fromTrackItem(it) }
                            ?: SavedSongRecord(
                                id = songId,
                                title = target.title,
                                artist = effectiveArtist,
                                album = effectiveAlbum,
                                albumKey = target.albumKey,
                                entryKey = target.entryKey,
                                artUrl = effectiveArtUrl,
                                albumBrowseId = effectiveAlbumBrowseId,
                                externalVideoId = target.videoId,
                            )
                        model.toggleLikeSong(record)
                        onDismiss()
                    },
                )
                if (canOpenArtist) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    TrackSheetActionRow(
                        icon = if (isArtistFollowed) HeartFilledIcon else HeartOutlineIcon,
                        iconTint = if (isArtistFollowed) BrandHover else Ink,
                        label = if (isArtistFollowed) "Following $effectiveArtist" else "Follow $effectiveArtist",
                        onClick = {
                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                            model.toggleFavoriteArtist(
                                source = source,
                                browseId = target.artistBrowseId,
                                name = effectiveArtist,
                                artUrl = "",
                            )
                            onDismiss()
                        },
                    )
                }
                if (canOpenAlbum) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    TrackSheetActionRow(
                        icon = MusicNoteIcon,
                        label = "Go to Album",
                        subtitle = effectiveAlbum.takeIf { it.isNotBlank() },
                        onClick = ::openAlbum,
                    )
                }
                if (canOpenArtist) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    TrackSheetActionRow(
                        icon = SparklesIcon,
                        label = "Go to Artist",
                        subtitle = effectiveArtist.takeIf { it.isNotBlank() },
                        onClick = ::openArtist,
                    )
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                TrackSheetActionRow(
                    icon = PlayIcon,
                    label = "Play Next",
                    onClick = {
                        model.music.playNext(listOf(toPlayableTrack()), effectiveAlbum.ifBlank { target.title })
                        onDismiss()
                    },
                )
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                TrackSheetActionRow(
                    icon = AddIcon,
                    label = "Add to Queue",
                    onClick = {
                        model.music.playLast(listOf(toPlayableTrack()), effectiveAlbum.ifBlank { target.title })
                        onDismiss()
                    },
                )
                if (target.isExternal && !target.inLibrary && (target.ytmSong != null || target.videoId.isNotBlank())) {
                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                    TrackSheetActionRow(
                        icon = AddIcon,
                        iconTint = Accent,
                        label = "Save to Library",
                        onClick = {
                            val ytm = target.ytmSong
                            if (ytm != null) {
                                model.saveYtmSongToLibrary(ytm)
                            } else {
                                model.saveStreamingTrackToLibrary(toPlayableTrack())
                            }
                            onDismiss()
                        },
                    )
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                TrackSheetActionRow(
                    icon = SearchIcon,
                    label = "Find Lossless",
                    onClick = {
                        onDismiss()
                        val q = listOf(effectiveArtist, target.title).filter { it.isNotBlank() }.joinToString(" ")
                        model.openSoulseekSearch(q)
                    },
                )
            }
        }
    }
}

@Composable
private fun TrackDetailInfoRow(
    label: String,
    value: String,
    valueColor: Color = Ink,
    onClick: (() -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(vertical = 2.dp),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            color = Dim,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = value,
            color = valueColor,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun TrackSheetActionRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    onClick: () -> Unit,
    iconTint: Color = Ink,
    subtitle: String? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = iconTint,
            modifier = Modifier.size(20.dp),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = label,
                color = Ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    color = Dim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}
