package com.peartube.app.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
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
import com.peartube.app.EntryMediaInfo
import com.peartube.app.LibraryCatalog
import com.peartube.app.libraryArtistKey
import com.peartube.app.Entry
import com.peartube.app.FavoriteArtistRecord
import com.peartube.app.FavoriteArtistReducer
import com.peartube.app.FollowSource
import com.peartube.app.FollowedChannel
import com.peartube.app.LibraryTile
import com.peartube.app.SuggestedAlbum
import com.peartube.app.TrackItem
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import java.util.Locale
import com.peartube.app.ListenGridCell
import com.peartube.app.listenGridCells
import com.peartube.app.listenShowsNoMusicPage
import com.peartube.app.listenTrackRows
import com.peartube.app.shuffleAllPool
import com.peartube.app.suggestedAlbumsNotOwned
import com.peartube.app.PeekTarget
import com.peartube.app.Screen
import com.peartube.app.TrackMenuTarget
import com.peartube.app.TrackRow
import com.peartube.app.TrackSort
import com.peartube.app.YtmArtistSummary
import com.peartube.app.buildArtists
import com.peartube.app.MUSIC_MOODS
import com.peartube.app.canonicalSongId
import com.peartube.app.downloadingLabel
import com.peartube.app.isDownloading
import com.peartube.app.isListedSong
import com.peartube.app.firstToPlay
import com.peartube.app.noDeviceHasIt
import com.peartube.app.unsavedLabel
import com.peartube.app.isSaved
import com.peartube.app.isYt
import com.peartube.app.plural
import com.peartube.app.tileStateLabel
import com.peartube.app.toTrackItem
import com.peartube.app.toTrackItems
import com.peartube.app.ListenTab
import com.peartube.app.trackName
import com.peartube.app.trackNo
import com.peartube.shared.formatBytes
import kotlinx.coroutines.launch

/** Heading over suggestions in a library grid, so the user never takes them for music they hold. */
@Composable
private fun SuggestedHeading() {
    Column(
        modifier = Modifier.fillMaxWidth().padding(top = 10.dp, bottom = 2.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text("Suggested", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Bold)
        Text("Not in your library", color = Dim, fontSize = 12.sp)
    }
}

/** External follows keep their own page even if the library contains a namesake. */
internal fun openFollowedArtist(
    model: AppModel,
    artist: FavoriteArtistRecord,
    onOpenArtist: (String) -> Unit,
) {
    if (artist.source == FollowSource.Library) onOpenArtist(libraryArtistKey(artist.name))
    else model.openExternalArtist(browseId = artist.browseId, name = artist.name, artUrl = artist.artUrl)
}

/** The one rule for a song's pear: an unlocked, playable swarm song (Tracks rows and album page rows). */
internal fun musicRipeness(entry: Entry): Ripeness? = if (isSwarmSong(entry)) ripenessOf(entry) else null

/** The one rule for an album's pear (album rows and the album page): none while it is locked or unavailable. */
internal fun albumRipeness(album: LibraryTile, state: String = tileStateLabel(album).first): Ripeness? =
    when (state) {
        "Subscriber pass needed", "Unavailable" -> null
        else -> ripenessOf(album.items.map { it.entry })
    }

/** The canonical song ids of an album's playable tracks: what a liked song is stored under. */
private fun albumSongId(track: TrackItem) =
    canonicalSongId(track.title, track.artist, entryKey = track.key, externalVideoId = track.externalVideoId)

/**
 * An album you like: one of its playable songs is liked. The album page's heart and Music › Home's
 * "Albums you like" both read this, so they never disagree.
 */
internal fun isAlbumLiked(album: LibraryTile, likedIds: Set<String>): Boolean {
    return likedIds.isNotEmpty() && album.items.any {
        isListedSong(it.entry) && albumSongId(TrackRow(album, it).toTrackItem()) in likedIds
    }
}

/**
 * The album page's facts line: "Album", the year when the catalog has one, the song count, and the running time
 * when it was measured ([durationSec], read from the file of a one-song album). Nothing is guessed.
 */
internal fun albumMetaLine(album: LibraryTile, durationSec: Double?): String = listOfNotNull(
    "Album",
    album.year?.takeIf { it.isNotBlank() },
    plural(album.items.size, "song", "songs"),
    durationSec?.takeIf { album.items.size == 1 && it > 0.0 }?.toLong()?.let { "%d:%02d".format(Locale.ROOT, it / 60, it % 60) },
).joinToString(" · ")

/**
 * The channels that are [artistKey]'s band: followed native channels whose music albums are all by this one
 * artist. A mixed channel (a home library, a label) is never taken for the band.
 */
internal fun bandChannelKeys(catalog: LibraryCatalog, followed: List<FollowedChannel>, artistKey: String): Set<String> =
    followed.map { it.nativeKey.trim().lowercase(Locale.ROOT) }.filter { it.isNotEmpty() }.filter { key ->
        // Every copy counts, including one that moved into a track's alts when albums merged.
        val albums = catalog.albums.filter { album ->
            album.items.any { item -> item.entry.isFrom(key) || item.alts.any { it.isFrom(key) } }
        }
        albums.isNotEmpty() && albums.all { libraryArtistKey(it.artist) == artistKey }
    }.toSet()

private fun Entry.isFrom(channelKey: String) = source.trim().lowercase(Locale.ROOT) == channelKey

/** The artist page's "Music videos and live": the videos the band's own channels hold. */
internal fun artistVideos(catalog: LibraryCatalog, bandKeys: Set<String>): List<LibraryTile> =
    if (bandKeys.isEmpty()) {
        emptyList()
    } else {
        catalog.clips.filter { clip -> clip.items.any { it.entry.source.trim().lowercase(Locale.ROOT) in bandKeys } }
    }

/** The Library's empty line when no song passes the list's one predicate (On this phone, the filter words). */
internal fun listenTracksEmptyText(onPhone: Boolean, filter: String): String =
    if (onPhone && filter.isBlank()) {
        "Nothing on this phone yet. Download a song or an album to keep it here."
    } else {
        "No track matches those words."
    }

/**
 * The Library's chips: On this phone, then one chip per tab. On this phone is its own view (every song kept on
 * this phone), so exactly one chip is selected: On this phone while [onPhone], otherwise the [selected] tab.
 */
@Composable
private fun ListenScopeStrip(
    tabs: List<ListenTab>,
    selected: ListenTab,
    onPhone: Boolean,
    likedCount: Int,
    onSelectOnPhone: () -> Unit,
    onSelect: (ListenTab) -> Unit,
    modifier: Modifier = Modifier,
) {
    @Composable
    fun Chip(label: String, active: Boolean, onClick: () -> Unit) {
        Text(
            text = label,
            color = if (active) PearlInk else Dim,
            fontSize = 14.sp,
            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            modifier = Modifier
                .clip(PillShape)
                .background(if (active) Pearl else CardBg)
                .semantics { this.selected = active }
                .clickable(role = Role.Tab, onClick = onClick)
                .padding(horizontal = 16.dp, vertical = 9.dp),
        )
    }
    LazyRow(
        modifier = modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        item(key = "on-this-phone") { Chip("On this phone", onPhone, onSelectOnPhone) }
        items(tabs, key = { it.name }) { item ->
            val label = if (item == ListenTab.Liked && likedCount > 0) "Liked · $likedCount" else item.label
            Chip(label, !onPhone && item == selected) { onSelect(item) }
        }
    }
}

/**
 * The Library's one play action, first under the chips: full width on a phone, its own width from 600 dp.
 * [count] is set only while the filter words narrow the list.
 */
@Composable
private fun ShuffleAllRow(enabled: Boolean, count: Int?, onShuffle: () -> Unit) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val wide = maxWidth >= 600.dp
        Row(
            modifier = Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, bottom = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            HeroPrimaryButton(
                text = "Shuffle all",
                icon = ShuffleIcon,
                shape = PillShape,
                enabled = enabled,
                onClick = onShuffle,
                modifier = (if (wide) Modifier else Modifier.weight(1f))
                    .heightIn(min = 48.dp)
                    .testTag(ContractIds.libraryShuffleAll),
            )
            if (count != null) {
                // One width for every count, so that the button keeps its size while the user types.
                Text(plural(count, "song", "songs"), color = Dim, fontSize = 13.sp, maxLines = 1, modifier = Modifier.widthIn(min = 72.dp))
            }
        }
    }
}

/** A round icon button on the album page (Shuffle, Download, Like), named for TalkBack by [label]. */
@Composable
private fun RoundAlbumAction(
    icon: ImageVector,
    label: String,
    tint: Color = Ink,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(48.dp)
            .cardSurface(CircleShape)
            .semantics { contentDescription = label }
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(icon, null, tint = if (enabled) tint else Dim, modifier = Modifier.size(20.dp))
    }
}

/** One album in Music › Library › Albums: sleeve, title, then artist, year and how ripe it is. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun MusicAlbumRow(album: LibraryTile, onOpen: () -> Unit, onLongClick: () -> Unit) {
    val (state, _) = tileStateLabel(album)
    // One state per row: the pear, except for a locked or unavailable album, which says so instead.
    val ripeness = albumRipeness(album, state)
    val noDevice = album.items.count { noDeviceHasIt(it.entry) }
    val subLine = listOfNotNull(
        "$noDevice of ${album.items.size} with no device right now".takeIf { noDevice in 1 until album.items.size },
        album.artist.takeIf { it.isNotBlank() },
        album.year?.takeIf { it.isNotBlank() },
        state.takeIf { ripeness == null },
    ).joinToString(" · ")
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(onClick = onOpen, onLongClick = onLongClick)
            .padding(horizontal = 20.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        AlbumSleeve(
            hue = album.hue,
            seed = album.seed,
            monogramText = album.monogramText,
            artist = album.artist,
            albumName = album.album.ifBlank { album.title },
            cornerRadius = 8.dp,
            fontSize = 14.sp,
            modifier = Modifier.size(56.dp),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = album.album.ifBlank { album.title },
                color = Ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (subLine.isNotEmpty()) {
                    Text(
                        text = if (ripeness != null) "$subLine · " else subLine,
                        color = Dim,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                }
                if (ripeness != null) RipenessLabel(ripeness, fontSize = 13.sp)
            }
        }
    }
}

@Composable
fun ListenScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenAlbum: (String) -> Unit,
    onOpenArtist: (String) -> Unit,
    embedded: Boolean = false,
    topPadding: Dp = 0.dp,
    bottomPadding: Dp = 24.dp,
    tabs: List<ListenTab> = ListenTab.entries,
    /** Where For You lives when this screen shows no For You tab (Music › Home). */
    onOpenForYou: () -> Unit = {},
) {
    val chosenTab by model.listenTab.collectAsState()
    // The view used last; Albums until the user picks one, because Shuffle all is there.
    val tab = if (chosenTab in tabs) chosenTab else ListenTab.Albums
    val savedOnly by model.listenSavedOnly.collectAsState()
    val trackFilter by model.listenTrackFilter.collectAsState()
    val trackSort by model.listenTrackSort.collectAsState()
    val sortAsc by model.listenSortAsc.collectAsState()
    var sortMenu by remember { mutableStateOf(false) }

    val musicState by model.musicState.collectAsState()
    val storedLikes by model.likedSongs.collectAsState()
    val likedSongs = remember(storedLikes, catalog) { catalog.distinctSongs(storedLikes) }
    val favoriteArtists by model.favoriteArtists.collectAsState()
    val recentSongs by model.recentSongs.collectAsState()
    val likedIds = remember(likedSongs, catalog) { catalog.likedIds(likedSongs) }
    val settings by model.settings.collectAsState()
    val musicMood by model.musicDiscoverMood.collectAsState()
    val musicDiscover by model.musicDiscoverData.collectAsState()
    val musicDiscoverLoading by model.musicDiscoverLoading.collectAsState()
    val globalRadioLoading by model.globalRadioLoading.collectAsState()
    val globalRadioSubtitle by model.globalRadioSubtitle.collectAsState()
    val haptics = LocalHapticFeedback.current

    LaunchedEffect(likedSongs.size, recentSongs.size, favoriteArtists.size, catalog.allTracks.size) {
        model.refreshGlobalRadioSubtitle()
    }

    LaunchedEffect(settings.privateRouting, musicDiscover) {
        if (!settings.privateRouting && musicDiscover == null && !musicDiscoverLoading) {
            model.loadMusicDiscover()
        }
    }

    val activeTrackId = musicState.currentTrack?.let { cur ->
        canonicalSongId(cur.title, cur.artist, cur.key, cur.externalVideoId)
    }
    // On this phone (savedOnly) is its own view: the song list under one predicate, the saved songs. The other
    // chips show the whole library.
    val artists = remember(catalog.albums) { buildArtists(catalog.albums) }
    val tracks = remember(catalog.albums, savedOnly, trackFilter, trackSort, sortAsc) {
        listenTrackRows(catalog.albums, savedOnly, trackFilter, trackSort, sortAsc)
    }
    val quickPickTracks = remember(catalog.allTracks, musicDiscover, musicMood) {
        buildQuickPickTracks(catalog, musicDiscover?.songs.orEmpty(), musicMood)
    }
    val unifiedArtists = remember(catalog.albums, musicDiscover) {
        buildMusicArtists(
            catalog,
            musicDiscover?.artists.orEmpty(),
            onOpenSuggestedArtist = { model.openExternalArtist(name = it.name, artUrl = it.artUrl) },
            onOpenArtist = onOpenArtist,
        )
    }
    val discoverAlbums = remember(musicDiscover, catalog.albums) {
        suggestedAlbumsNotOwned(catalog.albums, musicDiscover?.albums.orEmpty())
    }
    val albumCells = remember(catalog.albums, discoverAlbums) {
        listenGridCells(catalog.albums, discoverAlbums, savedOnly = false)
    }
    val artistCells = remember(unifiedArtists) { listenArtistFallbackCells(unifiedArtists, savedOnly = false) }

    val hasLibraryMusic = catalog.albums.isNotEmpty() || catalog.allTracks.isNotEmpty()
    val hasDiscoverMusic = !settings.privateRouting && (
        musicDiscover?.songs?.isNotEmpty() == true ||
            musicDiscover?.albums?.isNotEmpty() == true ||
            musicDiscoverLoading
        )

    val hasSavedSongs = likedSongs.isNotEmpty() || favoriteArtists.isNotEmpty() || recentSongs.isNotEmpty()
    if (listenShowsNoMusicPage(tab, hasLibraryMusic, hasDiscoverMusic, hasSavedSongs)) {
        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
            Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(
                    modifier = Modifier
                        .size(72.dp)
                        .clip(RoundedCornerShape(22.dp))
                        .background(CardElevated),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(ListenIcon, null, tint = Dim, modifier = Modifier.size(34.dp))
                }
                Spacer(Modifier.height(2.dp))
                Text("No music yet.", color = Ink, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                Text("Follow a channel with music or search other relays.", color = Dim, fontSize = 14.sp, textAlign = TextAlign.Center)
                Spacer(Modifier.height(4.dp))
                PrimaryBrandButton("Add to library", onClick = { model.pushScreen(Screen.Settings) })
            }
        }
        return
    }

    val edgePad = 20.dp

    Column(Modifier.fillMaxSize().padding(top = topPadding + 4.dp)) {
        // Symmetrical Listen navigation pills (mirrors Watch's All · Movies · TV Shows · Creators · Clips)
        ListenScopeStrip(
            tabs = tabs,
            selected = tab,
            onPhone = savedOnly,
            likedCount = likedSongs.size,
            onSelectOnPhone = { model.listenSavedOnly.value = true },
            onSelect = { model.listenSavedOnly.value = false; model.listenTab.value = it },
            modifier = Modifier.padding(bottom = 10.dp),
        )

        // On this phone shows the song list, kept to the songs saved here.
        val view = if (savedOnly) ListenTab.Tracks else tab
        if (catalog.allTracks.isNotEmpty() && view != ListenTab.ForYou && view != ListenTab.Liked) {
            val listed = if (view == ListenTab.Tracks) tracks else catalog.allTracks
            val pool = remember(listed) { shuffleAllPool(listed) }
            ShuffleAllRow(
                enabled = pool.isNotEmpty(),
                count = pool.size.takeIf { view == ListenTab.Tracks && trackFilter.isNotBlank() },
                onShuffle = {
                    model.music.playTrackList(pool.map { it.toTrackItem() }, startIndex = -1, sourceLabel = "Library", shuffleOn = true)
                },
            )
        }
        when (view) {
            ListenTab.ForYou -> {
                val savedTrackCount = remember(catalog.allTracks) { catalog.allTracks.count { isSaved(it.entry) } }
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(top = 4.dp, bottom = bottomPadding),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                ) {
                    item(key = "listen-global-radio-hero") {
                        GlobalRadioHeroCard(
                            musicState = musicState,
                            subtitle = globalRadioSubtitle,
                            loading = globalRadioLoading,
                            privateRouting = settings.privateRouting,
                            onPlayRadio = { model.startGlobalRadio(freshMix = true) },
                            onShuffleFreshMix = { model.startGlobalRadio(freshMix = true) },
                            onTogglePlayPause = { model.music.togglePlayPause() },
                            modifier = Modifier.padding(horizontal = edgePad),
                        )
                    }

                    item(key = "listen-fast-launch") {
                        MusicFastLaunchStrip(
                            musicState = musicState,
                            likedCount = likedSongs.size,
                            savedTrackCount = savedTrackCount,
                            recentSongs = recentSongs,
                            showSearchBar = true,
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

                    item(key = "listen-liked-hero") {
                        LikedSongsQuickHeroCard(
                            count = likedSongs.size,
                            onOpen = { model.pushScreen(Screen.LikedSongs) },
                            onPlay = {
                                model.playSavedSongsList(
                                    songs = likedSongs,
                                    startIndex = 0,
                                    sourceLabel = "Liked Songs",
                                    shuffleOn = false,
                                )
                            },
                            onShuffle = {
                                model.playSavedSongsList(
                                    songs = likedSongs,
                                    startIndex = -1,
                                    sourceLabel = "Liked Songs",
                                    shuffleOn = true,
                                )
                            },
                            modifier = Modifier.padding(horizontal = edgePad),
                        )
                    }

                    if (favoriteArtists.isNotEmpty()) {
                        item(key = "listen-followed-artists") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                SectionHeader(
                                    title = "Followed Artists",
                                    actionLabel = "All artists →",
                                    onAction = { model.listenTab.value = ListenTab.Artists },
                                )
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = edgePad),
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    items(favoriteArtists, key = { "listen-fav-${it.stableKey}" }) { fav ->
                                        YtmArtistChipCard(
                                            artist = YtmArtistSummary(
                                                browseId = fav.browseId,
                                                name = fav.name,
                                                subscribers = fav.songs.takeIf { it.isNotEmpty() }
                                                    ?.let { plural(it.size, "song", "songs") }
                                                    ?: fav.subscribers,
                                                artUrl = fav.artUrl,
                                            ),
                                            onClick = { openFollowedArtist(model, fav, onOpenArtist) },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    if (quickPickTracks.isNotEmpty() || (!settings.privateRouting && musicDiscoverLoading)) {
                        item(key = "listen-quick-picks") {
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
                            )
                        }
                    }

                    if (recentSongs.isNotEmpty()) {
                        item(key = "listen-again") {
                            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                SectionHeader(title = "Listen Again")
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = edgePad),
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    itemsIndexed(recentSongs.take(12), key = { _, s -> "lrec-${s.id}" }) { idx, song ->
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

                    if (unifiedArtists.isNotEmpty()) {
                        item(key = "listen-artists-shelf") {
                            ArtistsCircleShelfSection(
                                title = "Artists",
                                artists = unifiedArtists,
                                actionLabel = "See all",
                                onAction = { model.listenTab.value = ListenTab.Artists },
                            )
                        }
                    }

                    if (catalog.albums.isNotEmpty()) {
                        item(key = "listen-albums-shelf") {
                            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                SectionHeader(
                                    title = "Albums",
                                    actionLabel = "See all",
                                    onAction = { model.listenTab.value = ListenTab.Albums },
                                )
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = edgePad),
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    items(catalog.albums.take(12), key = { "lalb-${it.key}" }) { album ->
                                        AlbumShelfCard(
                                            album = album,
                                            onOpen = { onOpenAlbum(album.key) },
                                            onPlay = {
                                                val list = album.toTrackItems()
                                                if (list.isNotEmpty()) {
                                                    model.music.playTrackList(list, list.firstToPlay(), album.album.ifBlank { album.title }, shuffleOn = false)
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
                    if (discoverAlbums.isNotEmpty()) {
                        item(key = "listen-suggested-albums-shelf") {
                            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                SectionHeader(title = "Albums to Explore")
                                LazyRow(
                                    contentPadding = PaddingValues(horizontal = edgePad),
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    items(discoverAlbums, key = { "ldisc-${it.artist}-${it.title}" }) { alb ->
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
                }
            }

            ListenTab.Liked -> {
                LikedSongsContent(
                    model = model,
                    catalog = catalog,
                    onOpenAlbum = onOpenAlbum,
                    onOpenArtist = onOpenArtist,
                    topPadding = 2.dp,
                    bottomPadding = bottomPadding,
                    showHeader = true,
                    onExploreMusic = { model.listenTab.value = ListenTab.ForYou; onOpenForYou() },
                )
            }

            ListenTab.Albums -> {
                // Owned albums as rows (design frame 2); suggestions keep their covers, two to a row, under Suggested.
                val owned = albumCells.filterIsInstance<ListenGridCell.Owned<LibraryTile>>()
                val suggested = albumCells.filterIsInstance<ListenGridCell.Suggested<SuggestedAlbum>>()
                LazyColumn(
                    contentPadding = PaddingValues(top = 2.dp, bottom = bottomPadding),
                    modifier = Modifier.fillMaxSize(),
                ) {
                    items(owned, key = { it.item.key }) { cell ->
                        val album = cell.item
                        MusicAlbumRow(
                            album = album,
                            onOpen = { onOpenAlbum(album.key) },
                            onLongClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                model.openPeek(PeekTarget.LibraryAlbum(album))
                            },
                        )
                    }
                    if (ListenGridCell.SuggestedHeading in albumCells) {
                        item(key = "grid-suggested-heading") {
                            Box(Modifier.padding(horizontal = edgePad)) { SuggestedHeading() }
                        }
                    }
                    items(suggested.chunked(2), key = { pair -> pair.joinToString("|") { "grid-disc-${it.item.artist}-${it.item.title}" } }) { pair ->
                        Row(
                            modifier = Modifier.padding(start = edgePad, end = edgePad, top = 10.dp, bottom = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            pair.forEach { cell ->
                                val alb = cell.item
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
                                    modifier = Modifier.weight(1f),
                                )
                            }
                            if (pair.size == 1) Spacer(Modifier.weight(1f))
                        }
                    }
                }
            }

            ListenTab.Artists -> {
                Column(modifier = Modifier.fillMaxSize()) {
                    if (favoriteArtists.isNotEmpty()) {
                        Column(
                            modifier = Modifier.padding(top = 4.dp, bottom = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                text = "Followed Artists",
                                color = Ink,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.Bold,
                                modifier = Modifier.padding(horizontal = edgePad),
                            )
                            LazyRow(
                                contentPadding = PaddingValues(horizontal = edgePad),
                                horizontalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                items(favoriteArtists, key = { "tab-fav-${it.stableKey}" }) { fav ->
                                    YtmArtistChipCard(
                                        artist = YtmArtistSummary(
                                            browseId = fav.browseId,
                                            name = fav.name,
                                            subscribers = fav.songs.takeIf { it.isNotEmpty() }
                                                ?.let { plural(it.size, "song", "songs") }
                                                ?: fav.subscribers,
                                            artUrl = fav.artUrl,
                                        ),
                                        onClick = { openFollowedArtist(model, fav, onOpenArtist) },
                                    )
                                }
                            }
                        }
                    }
                    if (artists.isNotEmpty()) {
                        LazyVerticalGrid(
                            columns = GridCells.Fixed(2),
                            contentPadding = PaddingValues(start = edgePad, end = edgePad, top = 8.dp, bottom = bottomPadding),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            verticalArrangement = Arrangement.spacedBy(18.dp),
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        ) {
                            items(artists, key = { it.key }) { artist ->
                                Column(
                                    modifier = Modifier.fillMaxWidth().clickable { onOpenArtist(artist.key) },
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    ArtistSleeveStack(albums = artist.albums, modifier = Modifier.fillMaxWidth())
                                    Text(artist.name, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(plural(artist.albumCount, "album", "albums"), color = Dim, fontSize = 12.sp)
                                }
                            }
                        }
                    } else if (artistCells.isNotEmpty()) {
                        LazyVerticalGrid(
                            columns = GridCells.Fixed(3),
                            contentPadding = PaddingValues(start = edgePad, end = edgePad, top = 12.dp, bottom = bottomPadding),
                            horizontalArrangement = Arrangement.spacedBy(14.dp),
                            verticalArrangement = Arrangement.spacedBy(20.dp),
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                        ) {
                            items(
                                artistCells,
                                key = { cell ->
                                    when (cell) {
                                        is ListenGridCell.Owned -> cell.item.key
                                        ListenGridCell.SuggestedHeading -> "artists-suggested-heading"
                                        is ListenGridCell.Suggested -> cell.item.key
                                    }
                                },
                                span = { cell ->
                                    GridItemSpan(if (cell == ListenGridCell.SuggestedHeading) maxLineSpan else 1)
                                },
                            ) { cell ->
                                val artist = when (cell) {
                                    is ListenGridCell.Owned -> cell.item
                                    is ListenGridCell.Suggested -> cell.item
                                    ListenGridCell.SuggestedHeading -> null
                                }
                                if (artist == null) SuggestedHeading() else Column(
                                    modifier = Modifier.fillMaxWidth().clickable(onClick = artist.onClick),
                                    horizontalAlignment = Alignment.CenterHorizontally,
                                    verticalArrangement = Arrangement.spacedBy(7.dp),
                                ) {
                                    ArtistPortraitCircle(
                                        name = artist.name,
                                        artUrl = artist.artUrl,
                                        hue = artist.hue,
                                        size = 92.dp,
                                    )
                                    Text(
                                        text = artist.name,
                                        color = Ink,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.Medium,
                                        textAlign = TextAlign.Center,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            ListenTab.Tracks -> {
                if (catalog.allTracks.isNotEmpty()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = edgePad, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .height(40.dp)
                                .clip(PillShape)
                                .background(CardBg)
                                .border(StrokeHairline, FieldEdge, PillShape)
                                .padding(start = 14.dp, end = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(SearchIcon, null, tint = Dim, modifier = Modifier.size(16.dp))
                            BasicTextField(
                                value = trackFilter,
                                onValueChange = { model.listenTrackFilter.value = it },
                                singleLine = true,
                                textStyle = TextStyle(color = Ink, fontSize = 13.5.sp),
                                cursorBrush = SolidColor(Pearl),
                                modifier = Modifier.weight(1f),
                                decorationBox = { innerTextField ->
                                    Box(contentAlignment = Alignment.CenterStart) {
                                        if (trackFilter.isEmpty()) {
                                            Text("Filter songs…", color = Dim, fontSize = 13.5.sp, maxLines = 1)
                                        }
                                        innerTextField()
                                    }
                                },
                            )
                            if (trackFilter.isNotEmpty()) {
                                Box(
                                    modifier = Modifier
                                        .size(26.dp)
                                        .clip(CircleShape)
                                        .background(GlassHighlight)
                                        .semantics { contentDescription = "Clear filter" }
                                        .clickable { model.listenTrackFilter.value = "" },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(CloseIcon, null, tint = Dim, modifier = Modifier.size(13.dp))
                                }
                            }
                        }
                        Box {
                            val isDefaultSort = trackSort == TrackSort.LibraryOrder && sortAsc
                            Row(
                                modifier = Modifier
                                    .height(40.dp)
                                    .cardSurface(PillShape)
                                    .clickable { sortMenu = true }
                                    .padding(horizontal = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(SortIcon, null, tint = Ink, modifier = Modifier.size(15.dp))
                                Text(
                                    text = if (trackSort != TrackSort.LibraryOrder) trackSort.label else "Sort",
                                    color = Ink,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                )
                                if (!isDefaultSort) {
                                    Icon(
                                        imageVector = if (sortAsc) ArrowUpIcon else ArrowDownIcon,
                                        contentDescription = if (sortAsc) "Sort ascending" else "Sort descending",
                                        tint = Dim,
                                        modifier = Modifier.size(12.dp),
                                    )
                                }
                            }
                            DropdownMenu(expanded = sortMenu, onDismissRequest = { sortMenu = false }) {
                                TrackSort.entries.forEach { option ->
                                    val selected = option == trackSort
                                    DropdownMenuItem(
                                        text = { Text(option.label, color = if (selected) BrandHover else Ink) },
                                        onClick = {
                                            sortMenu = false
                                            if (trackSort == option) {
                                                model.listenSortAsc.value = !sortAsc
                                            } else {
                                                model.listenTrackSort.value = option
                                                model.listenSortAsc.value = option != TrackSort.Size && option != TrackSort.Quality
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }

                    if (savedOnly && tracks.isNotEmpty()) {
                        // While the filter words narrow the list, the count is beside Shuffle all.
                        val size = formatBytes(tracks.sumOf { it.size })
                        Text(
                            text = if (trackFilter.isBlank()) "${plural(tracks.size, "song", "songs")} on this phone · $size" else size,
                            color = Dim,
                            fontSize = 13.sp,
                            modifier = Modifier.padding(horizontal = edgePad, vertical = 6.dp),
                        )
                    }
                    val noDevice = remember(tracks) { tracks.count { noDeviceHasIt(it.entry) } }
                    if (noDevice > 0) {
                        Text(
                            text = "$noDevice with no device right now",
                            color = Dim,
                            fontSize = 13.sp,
                            modifier = Modifier.padding(horizontal = edgePad, vertical = 6.dp),
                        )
                    }
                    if (tracks.isEmpty()) {
                        Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                            Text(
                                listenTracksEmptyText(savedOnly, trackFilter),
                                color = Dim,
                                fontSize = 14.sp,
                                textAlign = TextAlign.Center,
                            )
                        }
                    } else {
                        val activeKey = musicState.currentTrack?.key
                        LazyColumn(
                            contentPadding = PaddingValues(bottom = bottomPadding),
                            modifier = Modifier.fillMaxSize(),
                        ) {
                            itemsIndexed(tracks, key = { idx, row -> "${row.entry.key}-$idx" }) { idx, row ->
                                val rowId = canonicalSongId(row.name, row.artist, entryKey = row.entry.key)
                                FlatTrackRow(
                                    row = row,
                                    isPlaying = row.item.matches(activeKey),
                                    liked = rowId in likedIds,
                                    onToggleLike = { model.toggleLikeTrackRow(row) },
                                    onPlay = {
                                        val items = tracks.map { it.toTrackItem() }
                                        model.music.playTrackList(items, idx, if (savedOnly) "On this phone" else "Tracks")
                                    },
                                    onPlayNext = { model.music.playNext(listOf(row.toTrackItem()), row.albumName) },
                                    onPlayLast = { model.music.playLast(listOf(row.toTrackItem()), row.albumName) },
                                    onStartRadio = { model.startSongRadio(row.toTrackItem()) },
                                    onOpenAlbum = { onOpenAlbum(row.album.key) },
                                    onOpenArtist = { onOpenArtist(libraryArtistKey(row.artist)) },
                                    onLongClick = {
                                        model.openTrackMenu(
                                            TrackMenuTarget(
                                                title = row.name,
                                                artist = row.artist,
                                                album = row.albumName,
                                                albumKey = row.album.key,
                                                entryKey = row.entry.key,
                                                inLibrary = true,
                                                isExternal = false,
                                                localTrack = row.toTrackItem(),
                                            ),
                                        )
                                    },
                                )
                                HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                            }
                        }
                    }
                } else {
                    // Tracks lists only the library. Suggestions live in For You, never here.
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 28.dp, vertical = 48.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "No songs in your library yet",
                            color = Ink,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = TextAlign.Center,
                        )
                        Text(
                            text = "Songs you add or save show up here.",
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
                            onClick = { model.listenTab.value = ListenTab.ForYou; onOpenForYou() },
                        )
                    }
                }
            }
        }
    }
}

/** Where the song [entry] is, in words. The pear beside it already says that a song is not here, so this does not. */
private fun songStateLabel(entry: Entry, ripeness: Ripeness?): String? = when {
    entry.locked -> "Subscriber pass needed"
    !isListedSong(entry) -> "Unavailable"
    isDownloading(entry) -> downloadingLabel(listOf(entry))
    isSaved(entry) -> null
    else -> unsavedLabel(entry).takeIf { ripeness == null || it != "Not on this phone" }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun FlatTrackRow(
    row: TrackRow,
    isPlaying: Boolean,
    liked: Boolean,
    onToggleLike: () -> Unit,
    onPlay: () -> Unit,
    onPlayNext: () -> Unit,
    onPlayLast: () -> Unit,
    onStartRadio: () -> Unit,
    onOpenAlbum: () -> Unit,
    onOpenArtist: () -> Unit,
    onLongClick: () -> Unit = {},
) {
    val haptics = LocalHapticFeedback.current
    var menu by remember { mutableStateOf(false) }
    val copyText = rememberCopyText()
    Row(
        Modifier
            .fillMaxWidth()
            .combinedClickable(
                onClick = onPlay,
                onLongClick = {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    onLongClick()
                },
            )
            .padding(start = 20.dp, end = 8.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        AlbumSleeve(
            hue = row.album.hue,
            seed = row.album.seed,
            monogramText = row.album.monogramText,
            artist = row.album.artist,
            albumName = row.albumName,
            cornerRadius = 6.dp,
            fontSize = 12.sp,
            modifier = Modifier.size(40.dp),
        )
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = row.name,
                color = if (isPlaying) BrandHover else Ink,
                fontSize = 14.sp,
                fontWeight = if (isPlaying) FontWeight.SemiBold else FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val subLine = listOfNotNull(
                row.artist.takeIf { it.isNotBlank() },
                row.albumName.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            if (subLine.isNotEmpty()) {
                Text(
                    text = subLine,
                    color = Dim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val ripeness = musicRipeness(row.entry)
            val metaLine = listOfNotNull(
                row.effectiveQualityLabel,
                row.size.takeIf { it > 0L }?.let { formatBytes(it) },
                songStateLabel(row.entry, ripeness),
            ).joinToString(" · ")
            if (metaLine.isNotEmpty() || ripeness != null) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (metaLine.isNotEmpty()) {
                        Text(
                            text = if (ripeness != null) "$metaLine · " else metaLine,
                            color = if (isYt(row.entry)) Warn else Dim,
                            fontSize = 11.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                    }
                    if (ripeness != null) RipenessLabel(ripeness, fontSize = 11.sp)
                }
            }
        }
        LikeSongButton(
            liked = liked,
            onToggle = onToggleLike,
            touchSize = 40.dp,
            iconSize = 18.dp,
            unlikedTint = Dim.copy(alpha = 0.45f),
        )
        Box {
            CinemaIcon(MoreVertIcon, "More options") { menu = true }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                DropdownMenuItem(text = { Text("Start song radio") }, onClick = { menu = false; onStartRadio() })
                DropdownMenuItem(text = { Text("Play next") }, onClick = { menu = false; onPlayNext() })
                DropdownMenuItem(text = { Text("Play last") }, onClick = { menu = false; onPlayLast() })
                DropdownMenuItem(text = { Text("Go to album") }, onClick = { menu = false; onOpenAlbum() })
                if (row.artist.isNotBlank()) {
                    DropdownMenuItem(text = { Text("Go to artist") }, onClick = { menu = false; onOpenArtist() })
                }
                if (row.entry.magnetUrl.isNotBlank()) {
                    DropdownMenuItem(
                        text = { Text("Copy link") },
                        onClick = { menu = false; copyText(row.entry.magnetUrl) },
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun AlbumDetailScreen(
    model: AppModel,
    album: LibraryTile?,
    catalog: LibraryCatalog,
    onBack: () -> Unit,
    onOpenArtist: (String) -> Unit,
    onOpenAlbum: (String) -> Unit,
) {
    if (album == null) {
        Box(Modifier.fillMaxSize().background(Bg)) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("Album not found.", color = Dim, fontSize = 14.sp)
            }
            FloatingDetailBackButton(
                onBack = onBack,
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .statusBarsPadding()
                    .padding(start = 16.dp, top = 8.dp),
            )
        }
        return
    }

    val musicState by model.musicState.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    val likedIds = remember(likedSongs, catalog) { catalog.likedIds(likedSongs) }
    val status by model.status.collectAsState()
    val downloads by model.downloads.collectAsState()
    val copyText = rememberCopyText()
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    var moreMenu by remember { mutableStateOf(false) }
    var showProvenance by remember(album.key) { mutableStateOf(false) }
    var probedMedia by remember(album.key) { mutableStateOf<EntryMediaInfo?>(null) }
    var probingSources by remember(album.key) { mutableStateOf(false) }
    var probeError by remember(album.key) { mutableStateOf<String?>(null) }

    val primaryEntry = remember(album) { album.items.firstOrNull()?.entry }
    val primarySaved = primaryEntry?.let { isSaved(it) } == true
    var mediaDeferred by remember(album.key, primarySaved) { mutableStateOf(!primarySaved) }

    // Law 5: ONLY read local file headers automatically when already saved on device; never probe remote files.
    LaunchedEffect(album.key, primaryEntry?.key, primarySaved) {
        if (primaryEntry != null && primarySaved && probedMedia == null) {
            model.loopbackApi.entryInfo(primaryEntry.key, read = false).onSuccess { res ->
                if (res.media != null) probedMedia = res.media
                mediaDeferred = res.mediaDeferred && res.media == null
            }
        }
    }

    val playableItems = remember(album) { album.items.filter { isListedSong(it.entry) } }
    val trackItems = remember(album, playableItems) { playableItems.map { TrackRow(album, it).toTrackItem() } }
    val albumEntries = remember(playableItems) { playableItems.map { it.entry } }
    val albumDownloading = albumEntries.filter { isDownloading(it) }
    val albumCanDownload = albumEntries.any { !it.local && !it.pinned }
    val albumHasPins = albumEntries.any { it.pinned }
    val moreByArtist = remember(catalog, album) { catalog.albumsByArtist(album.artist, excludeKey = album.key) }
    val provenance = remember(album, status, probedMedia, mediaDeferred) {
        buildAlbumProvenance(
            album = album,
            status = status,
            mediaInfo = probedMedia,
            mediaDeferred = mediaDeferred,
        )
    }
    val activeKey = musicState.currentTrack?.key
    val albumTitle = album.album.ifBlank { album.title }
    val hue = ((album.hue % 360) + 360) % 360
    val bloomColor = Color.hsl(hue.toFloat(), 0.50f, 0.24f)

    Box(Modifier.fillMaxSize().background(Bg)) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(bottom = 32.dp),
        ) {
            item(key = "header") {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.verticalGradient(
                                0.0f to bloomColor,
                                0.62f to bloomColor.copy(alpha = 0.22f),
                                1.0f to Bg,
                            ),
                        ),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .statusBarsPadding()
                            .padding(top = 52.dp, bottom = 10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AlbumSleeve(
                            hue = album.hue,
                            seed = album.seed,
                            monogramText = album.monogramText,
                            artist = album.artist,
                            albumName = albumTitle,
                            cornerRadius = 16.dp,
                            fontSize = 44.sp,
                            borderless = false,
                            modifier = Modifier.size(210.dp),
                        )

                        Spacer(Modifier.height(4.dp))

                        Text(
                            text = albumTitle,
                            color = Ink,
                            fontSize = 24.sp,
                            lineHeight = 28.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = (-0.6).sp,
                            textAlign = TextAlign.Center,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(horizontal = 24.dp),
                        )

                        if (album.artist.isNotBlank()) {
                            Text(
                                text = album.artist,
                                color = BrandHover,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                textAlign = TextAlign.Center,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .clip(PillShape)
                                    .clickable { onOpenArtist(libraryArtistKey(album.artist)) }
                                    .padding(horizontal = 10.dp, vertical = 2.dp),
                            )
                        }

                        Text(
                            text = albumMetaLine(album, probedMedia?.durationSec),
                            color = Dim,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(horizontal = 24.dp),
                        )

                        Row(
                            modifier = Modifier
                                .padding(horizontal = 20.dp)
                                .padding(top = 6.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            HeroPrimaryButton(
                                text = "Play",
                                icon = PlayIcon,
                                shape = PillShape,
                                onClick = {
                                    if (trackItems.isNotEmpty()) {
                                        model.music.playTrackList(trackItems, trackItems.firstToPlay(), albumTitle, shuffleOn = false)
                                    }
                                },
                                modifier = Modifier.heightIn(min = 48.dp),
                            )
                            RoundAlbumAction(ShuffleIcon, "Shuffle") {
                                if (trackItems.isNotEmpty()) {
                                    model.music.playTrackList(trackItems, -1, albumTitle, shuffleOn = true)
                                }
                            }
                            if (albumCanDownload) {
                                RoundAlbumAction(DownloadIcon, "Download album") { model.pinEntries(albumEntries, on = true) }
                            } else if (albumEntries.isNotEmpty()) {
                                val complete = albumEntries.all { it.local }
                                RoundAlbumAction(
                                    if (complete) CheckIcon else DownloadIcon,
                                    if (complete) "Album downloaded" else "Download requested",
                                    enabled = false,
                                ) {}
                            }
                            val liked = isAlbumLiked(album, likedIds)
                            RoundAlbumAction(
                                icon = if (liked) HeartFilledIcon else HeartOutlineIcon,
                                label = if (liked) "Unlike album" else "Like album",
                                tint = if (liked) BrandHover else Ink,
                            ) {
                                // Like every song, or unlike every song when the album is liked: one write.
                                model.setTracksLiked(trackItems, liked = !liked)
                            }
                            Box {
                                Box(
                                    modifier = Modifier
                                        .size(48.dp)
                                        .cardSurface(CircleShape)
                                        .semantics { contentDescription = "More options" }
                                        .clickable { moreMenu = true },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(MoreVertIcon, null, tint = Ink, modifier = Modifier.size(20.dp))
                                }
                                DropdownMenu(expanded = moreMenu, onDismissRequest = { moreMenu = false }) {
                                    if (album.artist.isNotBlank()) {
                                        DropdownMenuItem(
                                            text = { Text("Start artist radio") },
                                            onClick = {
                                                moreMenu = false
                                                model.startArtistRadio(artistName = album.artist)
                                            },
                                        )
                                    }
                                    DropdownMenuItem(
                                        text = { Text("Play next") },
                                        onClick = { moreMenu = false; model.music.playNext(trackItems, albumTitle) },
                                    )
                                    DropdownMenuItem(
                                        text = { Text("Play last") },
                                        onClick = { moreMenu = false; model.music.playLast(trackItems, albumTitle) },
                                    )
                                    if (albumCanDownload) {
                                        DropdownMenuItem(
                                            text = { Text("Download album") },
                                            onClick = { moreMenu = false; model.pinEntries(albumEntries, on = true) },
                                        )
                                    }
                                    if (albumDownloading.isNotEmpty()) {
                                        DropdownMenuItem(
                                            text = { Text(downloadingLabel(albumDownloading)) },
                                            onClick = {},
                                            enabled = false,
                                        )
                                    }
                                    if (albumHasPins) {
                                        DropdownMenuItem(
                                            text = { Text("Remove download") },
                                            onClick = { moreMenu = false; model.pinEntries(albumEntries, on = false) },
                                        )
                                    }
                                    album.items.firstOrNull()?.entry?.magnetUrl?.takeIf { it.isNotBlank() }?.let { link ->
                                        DropdownMenuItem(
                                            text = { Text("Copy link") },
                                            onClick = { moreMenu = false; copyText(link) },
                                        )
                                    }
                                }
                            }
                        }

                        val ripeness = albumRipeness(album)
                        if (ripeness != null) {
                            Row(
                                modifier = Modifier
                                    .heightIn(min = 44.dp)
                                    .clip(PillShape)
                                    .clickable(role = Role.Button) { showProvenance = true }
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                RipenessLabel(ripeness, color = Ink.copy(alpha = 0.86f))
                                Text("▾", color = Dim, fontSize = 12.sp)
                            }
                        } else {
                            CalmProvenanceTruthLine(
                                summary = provenance,
                                onClick = { showProvenance = true },
                                centered = true,
                                modifier = Modifier.padding(horizontal = 20.dp),
                            )
                        }
                    }
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider, modifier = Modifier.padding(horizontal = 20.dp))
            }

            itemsIndexed(album.items, key = { idx, item -> "${item.entry.key}-$idx" }) { idx, item ->
                val e = item.entry
                val isPlaying = item.matches(activeKey)
                val isDl = downloads.containsKey(e.key)
                val canDelete = status?.let { it.writable && it.channel.isNotEmpty() && it.channel == e.source } == true
                val rowRipeness = musicRipeness(e)
                val metaParts = listOfNotNull(
                    e.music?.artist?.takeIf { it.isNotBlank() && it != album.artist },
                    songStateLabel(e, rowRipeness),
                    if (isYt(e) && !album.isYoutubeOnly) "YouTube" else null,
                    if (item.copies > 1) "${item.copies} versions" else null,
                ).joinToString(" · ")
                var rowMenu by remember { mutableStateOf(false) }

                Row(
                    Modifier
                        .fillMaxWidth()
                        .combinedClickable(
                            onClick = {
                                // Rule 13: A row on an album page plays the album from that row.
                                val playIdx = playableItems.indexOfFirst { it.entry.key == e.key }
                                if (playIdx >= 0) {
                                    model.music.playTrackList(trackItems, playIdx, albumTitle)
                                }
                            },
                            onLongClick = {
                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                val rowTrack = TrackRow(album, item).toTrackItem()
                                model.openTrackMenu(
                                    TrackMenuTarget(
                                        title = rowTrack.title,
                                        artist = rowTrack.artist,
                                        album = albumTitle,
                                        albumKey = album.key,
                                        entryKey = rowTrack.key,
                                        inLibrary = true,
                                        isExternal = false,
                                        localTrack = rowTrack,
                                    ),
                                )
                            },
                        )
                        .padding(start = 20.dp, end = 8.dp, top = 12.dp, bottom = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(Modifier.width(34.dp), contentAlignment = Alignment.CenterStart) {
                        if (isPlaying) {
                            Icon(PlayIcon, "Playing", tint = BrandHover, modifier = Modifier.size(16.dp))
                        } else {
                            Text(
                                text = trackNo(e).ifEmpty { "${idx + 1}" },
                                color = Dim,
                                fontSize = 12.5.sp,
                                fontFamily = FontFamily.Monospace,
                            )
                        }
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = trackName(e),
                            color = if (isPlaying) BrandHover else Ink,
                            fontSize = 15.sp,
                            fontWeight = if (isPlaying) FontWeight.SemiBold else FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        if (metaParts.isNotEmpty() || rowRipeness != null) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                if (metaParts.isNotEmpty()) {
                                    Text(
                                        text = if (rowRipeness != null) "$metaParts · " else metaParts,
                                        color = Dim,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                }
                                if (rowRipeness != null) RipenessLabel(rowRipeness)
                            }
                        }
                    }
                    val rowTrack = trackItems[idx]
                    val rowLiked = canonicalSongId(rowTrack.title, rowTrack.artist, entryKey = rowTrack.key) in likedIds
                    LikeSongButton(
                        liked = rowLiked,
                        onToggle = { model.toggleLikeTrack(rowTrack) },
                        touchSize = 40.dp,
                        iconSize = 18.dp,
                        unlikedTint = Dim.copy(alpha = 0.45f),
                    )
                    Box {
                        CinemaIcon(MoreVertIcon, "More options") { rowMenu = true }
                        DropdownMenu(expanded = rowMenu, onDismissRequest = { rowMenu = false }) {
                            DropdownMenuItem(
                                text = { Text("Start song radio") },
                                onClick = { rowMenu = false; model.startSongRadio(trackItems[idx]) },
                            )
                            DropdownMenuItem(
                                text = { Text("Play next") },
                                onClick = { rowMenu = false; model.music.playNext(listOf(trackItems[idx]), albumTitle) },
                            )
                            DropdownMenuItem(
                                text = { Text("Play last") },
                                onClick = { rowMenu = false; model.music.playLast(listOf(trackItems[idx]), albumTitle) },
                            )
                            if (!e.locked) {
                                if (!e.local && !e.pinned) {
                                    DropdownMenuItem(
                                        text = { Text("Download") },
                                        onClick = { rowMenu = false; model.pinEntry(e) },
                                    )
                                }
                                if (isDownloading(e)) {
                                    DropdownMenuItem(
                                        text = { Text(downloadingLabel(listOf(e))) },
                                        onClick = {},
                                        enabled = false,
                                    )
                                }
                                if (e.pinned) {
                                    DropdownMenuItem(
                                        text = { Text("Remove download") },
                                        onClick = { rowMenu = false; model.pinEntry(e, on = false) },
                                    )
                                }
                                if (isDl) {
                                    DropdownMenuItem(
                                        text = { Text("Stop saving to Downloads") },
                                        onClick = { rowMenu = false; model.cancelDownload(e.key) },
                                    )
                                } else {
                                    DropdownMenuItem(
                                        text = { Text("Save file to Downloads") },
                                        onClick = { rowMenu = false; model.exportEntryToDownloads(e, trackName(e)) },
                                    )
                                }
                            }
                            if (e.magnetUrl.isNotBlank()) {
                                DropdownMenuItem(
                                    text = { Text("Copy link") },
                                    onClick = { rowMenu = false; copyText(e.magnetUrl) },
                                )
                            }
                            if (!e.local && e.cachedBytes > 0L) {
                                DropdownMenuItem(
                                    text = { Text("Free up cache") },
                                    onClick = { rowMenu = false; model.clearCache(e.key) },
                                )
                            }
                            if (canDelete) {
                                DropdownMenuItem(
                                    text = { Text("Delete", color = Danger) },
                                    onClick = { rowMenu = false; model.removeChannelEntry(e.key) },
                                )
                            }
                        }
                    }
                }
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider, modifier = Modifier.padding(horizontal = 20.dp))
            }

            if (moreByArtist.isNotEmpty()) {
                item(key = "more-by-artist") {
                    val haptics = LocalHapticFeedback.current
                    Column(Modifier.padding(top = 22.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        SectionHeader(title = "More by ${album.artist}")
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            items(moreByArtist, key = { it.key }) { sibling ->
                                AlbumShelfCard(
                                    album = sibling,
                                    onOpen = { onOpenAlbum(sibling.key) },
                                    onPlay = {
                                        val list = sibling.toTrackItems()
                                        if (list.isNotEmpty()) {
                                            model.music.playTrackList(list, list.firstToPlay(), sibling.album.ifBlank { sibling.title }, shuffleOn = false)
                                        }
                                    },
                                    onLongClick = {
                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                        model.openPeek(PeekTarget.LibraryAlbum(sibling))
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }

        FloatingDetailBackButton(
            onBack = onBack,
            modifier = Modifier
                .align(Alignment.TopStart)
                .statusBarsPadding()
                .padding(start = 16.dp, top = 8.dp),
        )

        if (showProvenance) {
            ProvenanceBottomSheet(
                title = albumTitle,
                summary = provenance,
                checking = probingSources,
                checkError = probeError,
                onCheckSources = if (primaryEntry != null) {
                    {
                        if (!probingSources) {
                            probingSources = true
                            probeError = null
                            scope.launch {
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
fun ArtistDetailScreen(
    model: AppModel,
    artistKey: String,
    onBack: () -> Unit,
    onOpenAlbum: (String) -> Unit,
) {
    val catalog by model.catalog.collectAsState()
    val favoriteArtists by model.favoriteArtists.collectAsState()
    val artist = catalog.artistByKey(artistKey)
    if (artist == null) {
        val stored = favoriteArtists.firstOrNull {
            it.source == FollowSource.Library && libraryArtistKey(it.name) == artistKey
        }
        Box(Modifier.fillMaxSize().background(Bg)) {
            Column(Modifier.align(Alignment.Center), horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (stored == null) {
                    Text("Artist not found.", color = Dim, fontSize = 14.sp)
                } else {
                    Text(stored.name, color = Ink, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                    Text("No songs left in your library.", color = Dim, fontSize = 14.sp)
                    HeroGlassButton(
                        text = "Unfollow",
                        icon = CheckIcon,
                        shape = PillShape,
                        onClick = {
                            model.toggleFavoriteArtist(stored.source, stored.browseId, stored.name)
                            onBack()
                        },
                        modifier = Modifier.heightIn(min = 46.dp),
                    )
                }
            }
            FloatingDetailBackButton(
                onBack = onBack,
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .statusBarsPadding()
                    .padding(start = 16.dp, top = 8.dp),
            )
        }
        return
    }

    val musicState by model.musicState.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    var showAllTracks by remember(artist.key) { mutableStateOf(false) }
    var moreMenu by remember { mutableStateOf(false) }
    // The same list Library › Artists shows under Followed Artists.
    val following = FavoriteArtistReducer.isFavorited(favoriteArtists, "", artist.name, FollowSource.Library)
    val likedIds = remember(likedSongs, catalog) { catalog.likedIds(likedSongs) }
    val followed by model.followedChannels.collectAsState()
    val videos = remember(catalog, followed, artist.key) { artistVideos(catalog, bandChannelKeys(catalog, followed, artist.key)) }
    val haptics = LocalHapticFeedback.current
    val allItems = remember(artist) { artist.tracks.map { it.toTrackItem() } }
    val visibleTracks = if (showAllTracks) artist.tracks else artist.tracks.take(8)
    val activeKey = musicState.currentTrack?.key
    val firstHue = artist.albums.firstOrNull()?.hue ?: 255
    val hue = ((firstHue % 360) + 360) % 360
    val bloomColor = Color.hsl(hue.toFloat(), 0.50f, 0.24f)

    Box(Modifier.fillMaxSize().background(Bg)) {
        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(bottom = 32.dp),
        ) {
            item(key = "artist-header") {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.verticalGradient(
                                0.0f to bloomColor,
                                0.62f to bloomColor.copy(alpha = 0.22f),
                                1.0f to Bg,
                            ),
                        ),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .statusBarsPadding()
                            .padding(start = 20.dp, end = 20.dp, top = 132.dp, bottom = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .clip(PillShape)
                                .background(Brand.copy(alpha = 0.18f))
                                .padding(horizontal = 10.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(ListenIcon, null, tint = BrandHover, modifier = Modifier.size(14.dp))
                            Text("ARTIST", color = BrandHover, fontSize = 12.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.4.sp)
                        }
                        Text(
                            text = artist.name,
                            color = Ink,
                            fontSize = 40.sp,
                            lineHeight = 44.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = (-1).sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = "In your library · ${plural(artist.albumCount, "album", "albums")} · ${plural(artist.trackCount, "song", "songs")}",
                            color = Dim,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Row(
                            modifier = Modifier.padding(top = 14.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            HeroPrimaryButton(
                                text = "Play",
                                icon = PlayIcon,
                                shape = PillShape,
                                onClick = {
                                    if (allItems.isNotEmpty()) {
                                        model.music.playTrackList(allItems, 0, artist.name, shuffleOn = false)
                                    }
                                },
                                modifier = Modifier.weight(1f).heightIn(min = 46.dp),
                            )
                            RoundAlbumAction(ShuffleIcon, "Shuffle") {
                                if (allItems.isNotEmpty()) {
                                    model.music.playTrackList(allItems, -1, artist.name, shuffleOn = true)
                                }
                            }
                            HeroGlassButton(
                                text = if (following) "Following" else "Follow",
                                icon = if (following) CheckIcon else AddIcon,
                                shape = PillShape,
                                onClick = { model.toggleFavoriteArtist(FollowSource.Library, browseId = "", name = artist.name) },
                                modifier = Modifier.weight(1f).heightIn(min = 46.dp),
                            )
                            Box {
                                Box(
                                    modifier = Modifier
                                        .size(46.dp)
                                        .cardSurface(CircleShape)
                                        .semantics { contentDescription = "More options" }
                                        .clickable { moreMenu = true },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(MoreVertIcon, null, tint = Ink, modifier = Modifier.size(20.dp))
                                }
                                DropdownMenu(expanded = moreMenu, onDismissRequest = { moreMenu = false }) {
                                    DropdownMenuItem(
                                        text = { Text("Start artist radio") },
                                        onClick = {
                                            moreMenu = false
                                            model.startArtistRadio(artistName = artist.name)
                                        },
                                    )
                                    DropdownMenuItem(
                                        text = { Text("Play next") },
                                        onClick = { moreMenu = false; model.music.playNext(allItems, artist.name) },
                                    )
                                    DropdownMenuItem(
                                        text = { Text("Play last") },
                                        onClick = { moreMenu = false; model.music.playLast(allItems, artist.name) },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            item(key = "tracks-heading") {
                // The catalog holds no play counts, so the songs are listed in library order, not as "Popular".
                SectionHeader(title = "Songs", modifier = Modifier.padding(top = 10.dp, bottom = 4.dp))
            }

            itemsIndexed(visibleTracks, key = { idx, row -> "${row.entry.key}-$idx" }) { idx, row ->
                val rowId = canonicalSongId(row.name, row.artist, entryKey = row.entry.key)
                FlatTrackRow(
                    row = row,
                    isPlaying = row.item.matches(activeKey),
                    liked = rowId in likedIds,
                    onToggleLike = { model.toggleLikeTrackRow(row) },
                    onPlay = {
                        // Rule 13: Plays the artist's visible tracks list from this row.
                        model.music.playTrackList(visibleTracks.map { it.toTrackItem() }, idx, artist.name)
                    },
                    onPlayNext = { model.music.playNext(listOf(row.toTrackItem()), artist.name) },
                    onPlayLast = { model.music.playLast(listOf(row.toTrackItem()), artist.name) },
                    onStartRadio = { model.startSongRadio(row.toTrackItem()) },
                    onOpenAlbum = { onOpenAlbum(row.album.key) },
                    onOpenArtist = {},
                    onLongClick = {
                        model.openTrackMenu(
                            TrackMenuTarget(
                                title = row.name,
                                artist = row.artist,
                                album = row.albumName,
                                albumKey = row.album.key,
                                entryKey = row.entry.key,
                                inLibrary = true,
                                isExternal = false,
                                localTrack = row.toTrackItem(),
                            ),
                        )
                    },
                )
                HorizontalDivider(thickness = 0.5.dp, color = ListDivider, modifier = Modifier.padding(horizontal = 20.dp))
            }

            if (!showAllTracks && artist.tracks.size > 8) {
                item(key = "show-all") {
                    Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) {
                        TextButton(onClick = { showAllTracks = true }) {
                            Text("Show all ${artist.tracks.size}", color = BrandHover, fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }

            item(key = "artist-albums") {
                Column(Modifier.padding(top = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SectionHeader(title = "Albums")
                    LazyRow(
                        contentPadding = PaddingValues(horizontal = 20.dp),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        items(artist.albums, key = { it.key }) { album ->
                            AlbumShelfCard(
                                album = album,
                                onOpen = { onOpenAlbum(album.key) },
                                onPlay = {
                                    val list = album.toTrackItems()
                                    if (list.isNotEmpty()) {
                                        model.music.playTrackList(list, 0, album.album.ifBlank { album.title }, shuffleOn = false)
                                    }
                                },
                                onLongClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.openPeek(PeekTarget.LibraryAlbum(album))
                                },
                            )
                        }
                    }
                }
            }

            if (videos.isNotEmpty()) {
                item(key = "artist-videos") {
                    Column(Modifier.padding(top = 20.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        SectionHeader(title = "Music videos and live")
                        LazyRow(
                            contentPadding = PaddingValues(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            items(videos, key = { it.key }) { clip ->
                                Column(
                                    modifier = Modifier
                                        .width(200.dp)
                                        .clickable { clip.items.firstOrNull()?.entry?.let { model.playEntry(it) } },
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    AlbumSleeve(
                                        hue = clip.hue,
                                        seed = clip.seed,
                                        monogramText = clip.monogramText,
                                        cornerRadius = 10.dp,
                                        fontSize = 20.sp,
                                        modifier = Modifier.fillMaxWidth().aspectRatio(16f / 9f),
                                    )
                                    Text(clip.title, color = Ink, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                        Text(
                            text = "From followed channels that share this artist’s albums.",
                            color = Dim,
                            fontSize = 12.sp,
                            modifier = Modifier.padding(horizontal = 20.dp),
                        )
                    }
                }
            }
        }

        FloatingDetailBackButton(
            onBack = onBack,
            modifier = Modifier
                .align(Alignment.TopStart)
                .statusBarsPadding()
                .padding(start = 16.dp, top = 8.dp),
        )
    }
}

@Composable
private fun FloatingDetailBackButton(
    onBack: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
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
}

@Composable
internal fun DetailTopBar(title: String, onBack: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 52.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
        if (title.isNotEmpty()) {
            Text(
                text = title,
                color = Ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 6.dp),
            )
        }
    }
}
