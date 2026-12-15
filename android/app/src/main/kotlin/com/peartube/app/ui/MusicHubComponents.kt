package com.peartube.app.ui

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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.GLOBAL_RADIO_SOURCE_LABEL
import com.peartube.app.LibraryCatalog
import com.peartube.app.ListenGridCell
import com.peartube.app.MUSIC_MOODS
import com.peartube.app.MusicState
import com.peartube.app.SavedSongRecord
import com.peartube.app.SongCollectionReducer
import com.peartube.app.SuggestedAlbum
import com.peartube.app.SuggestedArtist
import com.peartube.app.SuggestedSong
import com.peartube.app.buildArtists
import com.peartube.app.fold
import com.peartube.app.listenGridCells
import com.peartube.app.plural
import com.peartube.app.sleeveHash

internal data class QuickPickTrack(
    val record: SavedSongRecord,
    val sourceLabel: String,
    val inLibrary: Boolean,
)

internal data class HomeArtistCircleItem(
    val key: String,
    val name: String,
    val subtitle: String,
    val artUrl: String,
    val hue: Int,
    /** True for an artist from the library, false for a Discover suggestion. */
    val inLibrary: Boolean,
    val onClick: () -> Unit,
)

internal fun buildQuickPickTracks(
    catalog: LibraryCatalog,
    discoverSongs: List<SuggestedSong>,
    selectedMood: String,
): List<QuickPickTrack> {
    val result = mutableListOf<QuickPickTrack>()
    val seen = HashSet<String>()
    val librarySigs = catalog.allTracks.map { "${fold(it.artist)}|${fold(it.name)}" }.toHashSet()

    if (selectedMood == "featured" && catalog.allTracks.isNotEmpty()) {
        for (row in catalog.allTracks.take(4)) {
            val rec = SavedSongRecord.fromTrackRow(row) ?: continue
            if (seen.add(rec.id)) {
                result.add(QuickPickTrack(record = rec, sourceLabel = "Library", inLibrary = true))
            }
        }
    }

    for (song in discoverSongs) {
        if (result.size >= 12) break
        val rec = SavedSongRecord.fromSuggestedSong(song) ?: continue
        if (!seen.add(rec.id)) continue
        val inLib = "${fold(song.artist)}|${fold(song.title)}" in librarySigs
        result.add(QuickPickTrack(record = rec, sourceLabel = "Discover", inLibrary = inLib))
    }

    if (result.size < 8 && catalog.allTracks.isNotEmpty()) {
        for (row in catalog.allTracks) {
            if (result.size >= 12) break
            val rec = SavedSongRecord.fromTrackRow(row) ?: continue
            if (seen.add(rec.id)) {
                result.add(QuickPickTrack(record = rec, sourceLabel = "Library", inLibrary = true))
            }
        }
    }

    return result
}

internal fun buildMusicArtists(
    catalog: LibraryCatalog,
    discoverArtists: List<SuggestedArtist>,
    onOpenSuggestedArtist: (SuggestedArtist) -> Unit,
    onOpenArtist: (String) -> Unit,
): List<HomeArtistCircleItem> {
    val result = mutableListOf<HomeArtistCircleItem>()
    val seen = HashSet<String>()
    val libraryArtists = buildArtists(catalog.albums)
    for (artist in libraryArtists.take(8)) {
        val norm = fold(artist.name)
        if (norm.isEmpty() || !seen.add(norm)) continue
        val firstAlbum = artist.albums.firstOrNull()
        val cachedArt = firstAlbum?.let {
            ExternalDiscoveryApi.cachedAlbumArtUrl(artist.name, it.album.ifBlank { it.title }).orEmpty()
        }.orEmpty()
        val seed = sleeveHash(norm)
        val hue = (((seed % 360L).toInt()) + 360) % 360
        result.add(
            HomeArtistCircleItem(
                key = "lib-art-$norm",
                name = artist.name,
                subtitle = plural(artist.albumCount, "album", "albums"),
                artUrl = cachedArt,
                hue = hue,
                inLibrary = true,
                onClick = { onOpenArtist(artist.key) },
            ),
        )
    }
    for (artist in discoverArtists) {
        if (result.size >= 12) break
        val norm = fold(artist.name)
        if (norm.isEmpty() || !seen.add(norm)) continue
        val seed = sleeveHash(norm)
        val hue = (((seed % 360L).toInt()) + 360) % 360
        result.add(
            HomeArtistCircleItem(
                key = "disc-art-$norm",
                name = artist.name,
                subtitle = artist.genre,
                artUrl = artist.artUrl,
                hue = hue,
                inLibrary = false,
                onClick = { onOpenSuggestedArtist(artist) },
            ),
        )
    }
    return result
}

/**
 * The Artists tab fallback grid, for when no library artist passes the tab's filter: [buildMusicArtists] items with
 * library artists unlabelled, then the suggested ones. With [savedOnly] the fallback is empty. The library grid is
 * then empty only because no album has a saved track, so every library artist here has no saved music, and
 * suggestions stay hidden.
 */
internal fun listenArtistFallbackCells(
    items: List<HomeArtistCircleItem>,
    savedOnly: Boolean,
): List<ListenGridCell<HomeArtistCircleItem, HomeArtistCircleItem>> {
    if (savedOnly) return emptyList()
    val (owned, suggested) = items.partition { it.inLibrary }
    return listenGridCells(owned, suggested, savedOnly = false)
}

/**
 * Compact Liked Songs hero card used at the top of Listen's For You hub:
 * opens the Liked Songs collection on tap, with instant Play and Shuffle actions when populated.
 */
@Composable
internal fun LikedSongsQuickHeroCard(
    count: Int,
    onOpen: () -> Unit,
    onPlay: () -> Unit,
    onShuffle: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(14.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(CardBg)
            .clickable(onClick = onOpen)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        LikedSongsEmblem(size = 48.dp, cornerRadius = 10.dp, iconSize = 22.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = "Liked Songs",
                color = Ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
            Text(
                text = if (count > 0) plural(count, "song", "songs") else "Tap the heart on any song",
                color = Dim,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (count > 0) {
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(CardElevated)
                    .clickable(onClick = onShuffle),
                contentAlignment = Alignment.Center,
            ) {
                Icon(ShuffleIcon, "Shuffle Liked Songs", tint = Ink, modifier = Modifier.size(17.dp))
            }
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(Pearl)
                    .clickable(onClick = onPlay),
                contentAlignment = Alignment.Center,
            ) {
                Icon(PlayIcon, "Play Liked Songs", tint = PearlInk, modifier = Modifier.size(18.dp))
            }
        } else {
            Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
        }
    }
}

@Composable
internal fun QuickPicksPagerSection(
    title: String,
    tracks: List<QuickPickTrack>,
    activeTrackId: String?,
    likedSongs: List<SavedSongRecord>,
    loading: Boolean,
    showMoodPills: Boolean,
    selectedMood: String,
    privateRouting: Boolean,
    onSelectMood: (String) -> Unit,
    onPlayTrack: (Int) -> Unit,
    onPlayAll: () -> Unit,
    onToggleLike: (SavedSongRecord) -> Unit,
    onLongClickTrack: ((QuickPickTrack) -> Unit)? = null,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SectionHeader(
            title = title,
            actionLabel = if (tracks.isEmpty()) actionLabel else null,
            onAction = if (tracks.isEmpty()) onAction else null,
            trailing = if (tracks.isNotEmpty()) {
                {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (actionLabel != null && onAction != null) {
                            Text(
                                text = actionLabel,
                                color = Dim,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier
                                    .clip(PillShape)
                                    .clickable(onClick = onAction)
                                    .padding(horizontal = 6.dp, vertical = 4.dp),
                            )
                        }
                        Row(
                            modifier = Modifier
                                .heightIn(min = 30.dp)
                                .clip(PillShape)
                                .background(CardBg)
                                .clickable(onClick = onPlayAll)
                                .padding(horizontal = 11.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(PlayIcon, null, tint = Pearl, modifier = Modifier.size(13.dp))
                            Text("Play all", color = Ink, fontSize = 12.sp, fontWeight = FontWeight.Medium, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            } else {
                null
            },
        )

        if (showMoodPills && !privateRouting) {
            LazyRow(
                contentPadding = PaddingValues(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                items(MUSIC_MOODS, key = { "mood-${it.id}" }) { mood ->
                    val active = mood.id == selectedMood
                    Box(
                        modifier = Modifier
                            .heightIn(min = 32.dp)
                            .clip(PillShape)
                            .background(if (active) Pearl else CardBg)
                            .clickable { onSelectMood(mood.id) }
                            .padding(horizontal = 12.dp, vertical = 4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = mood.label,
                            color = if (active) PearlInk else Ink.copy(alpha = 0.80f),
                            fontSize = 12.sp,
                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
                            maxLines = 1,
                            softWrap = false,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        if (loading && tracks.isEmpty()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                CircularProgressIndicator(color = BrandHover, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                Text("Loading quick picks…", color = Dim, fontSize = 13.5.sp)
            }
        } else {
            val columns = remember(tracks) { tracks.chunked(4) }
            LazyRow(
                contentPadding = PaddingValues(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                itemsIndexed(columns, key = { colIdx, _ -> "qp-col-$colIdx" }) { colIdx, colTracks ->
                    Column(
                        modifier = Modifier.width(304.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        colTracks.forEachIndexed { rowIdx, pick ->
                            val flatIdx = colIdx * 4 + rowIdx
                            val isPlaying = pick.record.id == activeTrackId
                            QuickPickTrackRow(
                                pick = pick,
                                isPlaying = isPlaying,
                                liked = SongCollectionReducer.isLiked(
                                    likedSongs,
                                    pick.record.title,
                                    pick.record.artist,
                                    pick.record.entryKey,
                                    pick.record.externalVideoId,
                                ),
                                onPlay = { onPlayTrack(flatIdx) },
                                onToggleLike = { onToggleLike(pick.record) },
                                onLongClick = onLongClickTrack?.let { cb -> { cb(pick) } },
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
internal fun QuickPickTrackRow(
    pick: QuickPickTrack,
    isPlaying: Boolean,
    liked: Boolean,
    onPlay: () -> Unit,
    onToggleLike: () -> Unit,
    onLongClick: (() -> Unit)? = null,
) {
    val haptics = LocalHapticFeedback.current
    val song = pick.record
    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(56.dp)
            .clip(shape)
            .background(if (isPlaying) Brand.copy(alpha = 0.14f) else Color.Transparent)
            .combinedClickable(
                onClick = onPlay,
                onLongClick = onLongClick?.let { cb ->
                    {
                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                        cb()
                    }
                },
            )
            .padding(start = 2.dp, end = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        val artShape = RoundedCornerShape(8.dp)
        Box(
            modifier = Modifier
                .size(46.dp)
                .clip(artShape)
                .then(if (isPlaying) Modifier.border(1.dp, BrandHover, artShape) else Modifier.opticalFrame(artShape)),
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
        Spacer(Modifier.width(11.dp))
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = song.title,
                color = if (isPlaying) BrandHover else Ink,
                fontSize = 14.sp,
                fontWeight = if (isPlaying) FontWeight.SemiBold else FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val sub = listOfNotNull(
                song.artist.takeIf { it.isNotBlank() },
                song.album.takeIf { it.isNotBlank() && !it.equals(song.title, ignoreCase = true) },
            ).joinToString(" · ")
            if (sub.isNotEmpty()) {
                Text(
                    text = sub,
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
            iconSize = 18.dp,
            unlikedTint = Dim.copy(alpha = 0.45f),
        )
    }
}

@Composable
internal fun RecentSongShelfCard(
    song: SavedSongRecord,
    liked: Boolean,
    isPlaying: Boolean,
    onPlay: () -> Unit,
) {
    Column(
        modifier = Modifier
            .width(136.dp)
            .clickable(onClick = onPlay),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        val artShape = RoundedCornerShape(10.dp)
        Box(
            modifier = Modifier
                .size(136.dp)
                .clip(artShape)
                .then(if (isPlaying) Modifier.border(1.dp, BrandHover, artShape) else Modifier.opticalFrame(artShape)),
        ) {
            AlbumSleeve(
                hue = song.hue,
                seed = song.seed,
                monogramText = song.monogramText,
                artist = song.artist,
                albumName = song.album.ifBlank { song.title },
                artUrl = song.artUrl.takeIf { it.isNotBlank() },
                cornerRadius = 10.dp,
                fontSize = 24.sp,
                borderless = true,
                modifier = Modifier.fillMaxSize(),
            )
            if (liked) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(7.dp)
                        .size(24.dp)
                        .clip(CircleShape)
                        .background(Bg.copy(alpha = 0.78f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(HeartFilledIcon, null, tint = BrandHover, modifier = Modifier.size(13.dp))
                }
            }
        }
        Text(
            text = song.title,
            color = if (isPlaying) BrandHover else Ink,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = song.artist.ifBlank { song.album },
            color = Dim,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
internal fun ArtistsCircleShelfSection(
    title: String,
    artists: List<HomeArtistCircleItem>,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SectionHeader(
            title = title,
            actionLabel = actionLabel,
            onAction = onAction,
        )
        LazyRow(
            contentPadding = PaddingValues(horizontal = 20.dp),
            horizontalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            items(artists, key = { it.key }) { artist ->
                Column(
                    modifier = Modifier
                        .width(92.dp)
                        .clickable(onClick = artist.onClick),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    ArtistPortraitCircle(
                        name = artist.name,
                        artUrl = artist.artUrl,
                        hue = artist.hue,
                        size = 86.dp,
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

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun DiscoverAlbumShelfCard(
    album: SuggestedAlbum,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    modifier: Modifier = Modifier.width(138.dp),
) {
    val seed = remember(album.artist, album.title) { sleeveHash("${album.artist}|${album.title}") }
    val hue = remember(seed) { (((seed % 360L).toInt()) + 360) % 360 }
    Column(
        modifier = modifier.combinedClickable(
            onClick = onClick,
            onLongClick = onLongClick,
        ),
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
            borderless = false,
            modifier = Modifier.fillMaxWidth(),
        )
        Text(
            text = album.title,
            color = Ink,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = listOfNotNull(album.artist.takeIf { it.isNotBlank() }, album.year.takeIf { it.isNotBlank() }).joinToString(" · "),
            color = Dim,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Centerpiece one-tap Global Radio play/shuffle hero placed at the top of Listen and Home.
 * Starts an endless, novelty-first personalized mix of new songs tuned to the user's taste.
 */
@Composable
internal fun GlobalRadioHeroCard(
    musicState: MusicState,
    subtitle: String,
    loading: Boolean,
    privateRouting: Boolean,
    onPlayRadio: () -> Unit,
    onShuffleFreshMix: () -> Unit,
    onTogglePlayPause: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val isRadioActive = musicState.hasQueue && musicState.sourceLabel == GLOBAL_RADIO_SOURCE_LABEL
    val curTrack = if (isRadioActive) musicState.currentTrack else null
    val activeSubtitle = when {
        loading -> "Finding new songs for your taste…"
        privateRouting -> "Uses your saved library while Private routing is on"
        curTrack != null -> {
            val reason = curTrack.externalStreamSource?.takeIf { it.isNotBlank() }
            if (reason != null) "${curTrack.title} · $reason" else "${curTrack.title} · ${curTrack.artist}"
        }
        else -> subtitle.ifBlank { "Endless new songs matched to your taste" }
    }

    val surfaceBrush = Brush.horizontalGradient(
        colors = listOf(
            Brand.copy(alpha = if (isRadioActive) 0.24f else 0.17f),
            CardElevated,
            CardBg,
        ),
    )

    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(surfaceBrush)
            .then(
                if (isRadioActive) Modifier.border(StrokeHairline, BrandHover.copy(alpha = 0.55f), CardShape)
                else Modifier,
            )
            .clickable(enabled = !loading) {
                if (isRadioActive) onTogglePlayPause() else onPlayRadio()
            }
            .padding(horizontal = 14.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(46.dp)
                .clip(CircleShape)
                .background(Brand.copy(alpha = 0.22f))
                .border(1.dp, BrandHover.copy(alpha = 0.45f), CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            if (loading) {
                CircularProgressIndicator(
                    modifier = Modifier.size(20.dp),
                    color = Pearl,
                    strokeWidth = 2.dp,
                )
            } else {
                Icon(
                    imageVector = SparklesIcon,
                    contentDescription = null,
                    tint = Pearl,
                    modifier = Modifier.size(22.dp),
                )
            }
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                Text(
                    text = "Global Radio",
                    color = Ink,
                    fontSize = 15.5.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                )
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(
                            if (isRadioActive && musicState.playing) {
                                Accent.copy(alpha = 0.20f)
                            } else {
                                Brand.copy(alpha = 0.22f)
                            },
                        )
                        .padding(horizontal = 7.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = if (isRadioActive && musicState.playing) "ON AIR" else "FOR YOU",
                        color = if (isRadioActive && musicState.playing) Accent else BrandHover,
                        fontSize = 9.5.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 0.6.sp,
                        maxLines = 1,
                    )
                }
            }
            Text(
                text = activeSubtitle,
                color = Dim,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (isRadioActive) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(38.dp)
                        .cardSurface(CircleShape)
                        .clickable(enabled = !loading, onClick = onShuffleFreshMix),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = ShuffleIcon,
                        contentDescription = "New Global Radio mix",
                        tint = Pearl,
                        modifier = Modifier.size(17.dp),
                    )
                }
                Box(
                    modifier = Modifier
                        .size(42.dp)
                        .clip(CircleShape)
                        .background(Pearl)
                        .clickable(enabled = !loading, onClick = onTogglePlayPause),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = if (musicState.playing) PauseIcon else PlayIcon,
                        contentDescription = if (musicState.playing) "Pause Global Radio" else "Resume Global Radio",
                        tint = PearlInk,
                        modifier = Modifier.size(20.dp),
                    )
                }
            }
        } else {
            Row(
                modifier = Modifier
                    .height(40.dp)
                    .clip(PillShape)
                    .background(Pearl)
                    .clickable(enabled = !loading, onClick = onPlayRadio)
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(
                    imageVector = ShuffleIcon,
                    contentDescription = null,
                    tint = PearlInk,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = if (loading) "Tuning…" else "Play",
                    color = PearlInk,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                )
            }
        }
    }
}

/**
 * One-tap music launchpad surfaced at the top of Home and Listen so users can immediately
 * search music, resume their queue, shuffle Liked Songs, or start cached/saved library tracks.
 */
@Composable
internal fun MusicFastLaunchStrip(
    musicState: MusicState,
    likedCount: Int,
    savedTrackCount: Int,
    recentSongs: List<SavedSongRecord>,
    showSearchBar: Boolean,
    hideResumeChip: Boolean = false,
    onSearchMusic: () -> Unit,
    onResumeMusic: () -> Unit,
    onShuffleLiked: () -> Unit,
    onPlaySaved: () -> Unit,
    onReplayRecent: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val curTrack = musicState.currentTrack
    val showResumeChip = curTrack != null && !musicState.playing && !hideResumeChip
    val showReplayChip = curTrack == null && recentSongs.isNotEmpty()
    val hasAnyAction = showSearchBar || showResumeChip || likedCount > 0 || savedTrackCount > 0 || showReplayChip
    if (!hasAnyAction) return

    Column(
        modifier = modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (showSearchBar) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 20.dp)
                    .height(42.dp)
                    .cardSurface(PillShape)
                    .clickable(onClick = onSearchMusic)
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(SearchIcon, contentDescription = null, tint = Dim, modifier = Modifier.size(17.dp))
                Text(
                    text = "Search songs, artists, albums…",
                    color = Dim,
                    fontSize = 13.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        val hasChips = showResumeChip || likedCount > 0 || savedTrackCount > 0 || showReplayChip || !showSearchBar
        if (hasChips) {
            LazyRow(
                contentPadding = PaddingValues(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (showResumeChip) {
                    val resumeTitle = curTrack?.title.orEmpty()
                    item(key = "fast-resume") {
                        FastMusicActionPill(
                            label = "Resume · ${resumeTitle.take(20)}",
                            icon = PlayIcon,
                            primary = true,
                            onClick = onResumeMusic,
                        )
                    }
                } else if (showReplayChip) {
                    val last = recentSongs.first()
                    item(key = "fast-replay") {
                        FastMusicActionPill(
                            label = "Play ${last.title.take(20)}",
                            icon = PlayIcon,
                            primary = true,
                            onClick = onReplayRecent,
                        )
                    }
                }
                if (likedCount > 0) {
                    item(key = "fast-liked") {
                        FastMusicActionPill(
                            label = "Shuffle Liked",
                            icon = ShuffleIcon,
                            primary = !showResumeChip && !showReplayChip,
                            onClick = onShuffleLiked,
                        )
                    }
                }
                if (savedTrackCount > 0) {
                    item(key = "fast-saved") {
                        FastMusicActionPill(
                            label = "Saved · $savedTrackCount",
                            icon = DownloadIcon,
                            primary = false,
                            onClick = onPlaySaved,
                        )
                    }
                }
                if (!showSearchBar) {
                    item(key = "fast-search-music") {
                        FastMusicActionPill(
                            label = "Search Music",
                            icon = SearchIcon,
                            primary = false,
                            onClick = onSearchMusic,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FastMusicActionPill(
    label: String,
    icon: ImageVector,
    primary: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .height(36.dp)
            .clip(PillShape)
            .background(if (primary) Pearl else CardElevated)
            .clickable(onClick = onClick)
            .padding(horizontal = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = if (primary) PearlInk else Pearl,
            modifier = Modifier.size(15.dp),
        )
        Text(
            text = label,
            color = if (primary) PearlInk else Ink,
            fontSize = 12.5.sp,
            fontWeight = if (primary) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}
