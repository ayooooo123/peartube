package com.peartube.app.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.ArtistGroup
import com.peartube.app.LibraryKind
import com.peartube.app.LibraryTile
import com.peartube.app.ListenTab
import com.peartube.app.PeekTarget
import com.peartube.app.Room
import com.peartube.app.Screen
import com.peartube.app.SearchScope
import com.peartube.app.isPlayableMusicEntry
import com.peartube.app.monogram
import com.peartube.app.plural
import com.peartube.app.primaryEntryForVideo
import com.peartube.app.toTrackItem

private val searchRooms = listOf(SearchScope.Music, SearchScope.MoviesTv, SearchScope.Creators)
internal val secondarySearchScopes = SearchScope.entries.filterNot { it in searchRooms }

private val SearchScope.roomLabel get() = if (this == SearchScope.MoviesTv) Room.Watch.label else label

@Composable
internal fun SearchRoomTabs(selected: SearchScope, hasQuery: Boolean, onSelect: (SearchScope) -> Unit) {
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup().padding(horizontal = 20.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        searchRooms.forEach { scope ->
            val active = selected == scope
            Column(
                Modifier.clip(PillShape).background(if (active) Pearl else CardBg)
                    .selectable(active, role = Role.Tab, onClick = { onSelect(scope) })
                    .heightIn(min = 44.dp).padding(horizontal = if (hasQuery) 13.dp else 16.dp, vertical = 4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.Center,
            ) {
                Text(scope.roomLabel, color = if (active) PearlInk else Dim, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                if (hasQuery) {
                    val detail = when (scope) {
                        SearchScope.Music -> "Songs & albums"
                        SearchScope.Creators -> "Channels & videos"
                        else -> scope.label
                    }
                    Text(detail, color = if (active) PearlInk else Dim, fontSize = 10.sp)
                }
            }
        }
    }
}

@Composable
internal fun SearchSection(title: String) {
    Row(
        Modifier.fillMaxWidth().padding(start = 20.dp, end = 20.dp, top = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(title.uppercase(), color = Dim, fontSize = 13.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.2.sp)
        HorizontalDivider(Modifier.weight(1f), color = ListDivider)
    }
}

private val musicBrowseTabs = listOf(ListenTab.Artists, ListenTab.Albums, ListenTab.Tracks, ListenTab.Liked)
private val browseColors = listOf(Brand, SourceOdysee, Warn, Accent)

@Composable
internal fun SearchMusicBrowse(onBrowse: (ListenTab) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        SectionHeader("Browse")
        for (start in musicBrowseTabs.indices step 2) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 20.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                for (index in start..start + 1) {
                    val tab = musicBrowseTabs[index]
                    val gradient = remember(index) {
                        val color = browseColors[index]
                        Brush.linearGradient(listOf(color.copy(alpha = 0.72f), color.copy(alpha = 0.18f)))
                    }
                    Box(
                        Modifier.weight(1f).clip(CardShape).background(gradient).clickable { onBrowse(tab) }
                            .heightIn(min = 72.dp).padding(12.dp),
                        contentAlignment = Alignment.BottomStart,
                    ) {
                        Text(if (tab == ListenTab.Tracks) "Songs" else tab.label, color = Ink, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                    }
                }
            }
        }
    }
}

@Composable
internal fun SearchRoomHint(target: SearchScope, match: String?, onSelect: (SearchScope) -> Unit) {
    val icon = when (target) {
        SearchScope.Music -> ListenIcon
        SearchScope.Creators -> CreatorsIcon
        else -> WatchIcon
    }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp).clip(CardShape)
            .then(if (match == null) Modifier else Modifier.background(Brand.copy(alpha = 0.10f)))
            .clickable { onSelect(target) }.heightIn(min = if (match == null) 48.dp else 62.dp)
            .padding(horizontal = if (match == null) 4.dp else 14.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(icon, null, tint = Ink, modifier = Modifier.size(18.dp))
        if (match == null) {
            Text("Search in ${target.roomLabel}", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.Medium)
            Icon(ChevronRightIcon, null, tint = Ink, modifier = Modifier.size(18.dp))
        } else {
            Text(
                match, color = Ink, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Text("Open in ${target.roomLabel}", color = BrandRing, fontSize = 13.sp, fontWeight = FontWeight.Bold)
        }
    }
}

@Composable
internal fun SearchArtistCard(artist: ArtistGroup, model: AppModel) {
    val playable = remember(artist) { artist.tracks.filter { isPlayableMusicEntry(it.entry) } }
    fun play(shuffle: Boolean) {
        model.music.playTrackList(playable.map { it.toTrackItem() }, 0, artist.name, shuffleOn = shuffle)
    }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp).cardSurface(CardShape)
            .clickable { model.pushScreen(Screen.ArtistDetail(artist.key)) }.padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        val album = artist.albums.first()
        AlbumSleeve(
            album.hue, album.seed, monogram(artist.name),
            modifier = Modifier.size(84.dp).clip(CircleShape), fontSize = 21.sp,
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(artist.name, color = Ink, fontSize = 21.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text("Artist · ${plural(artist.albumCount, "album", "albums")}", color = BrandRing, fontSize = 13.sp)
            if (playable.isNotEmpty()) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    HeroPrimaryButton("Play", onClick = { play(false) }, icon = PlayIcon)
                    CompactCinemaIcon(ShuffleIcon, "Shuffle", tint = Ink, size = 44.dp, modifier = Modifier.background(CardElevated, CircleShape)) { play(true) }
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun SearchAlbumRow(album: LibraryTile, onOpen: () -> Unit, onPeek: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().combinedClickable(onClick = onOpen, onLongClick = onPeek).padding(horizontal = 20.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val name = album.album.ifBlank { album.title }
        AlbumSleeve(album.hue, album.seed, album.monogramText, modifier = Modifier.size(48.dp), artist = album.artist, albumName = name, cornerRadius = 7.dp, fontSize = 14.sp)
        Column(Modifier.weight(1f)) {
            Text(name, color = Ink, fontWeight = FontWeight.SemiBold, fontSize = 15.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(listOfNotNull(album.artist.takeIf { it.isNotBlank() }, plural(album.items.size, "song", "songs")).joinToString(" · "), color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            remember(album) { albumRipeness(album) }?.let { RipenessLabel(it) }
        }
        Icon(ChevronRightIcon, null, tint = Ink, modifier = Modifier.size(18.dp))
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
internal fun SearchFilmCard(tile: LibraryTile, model: AppModel, onOpen: () -> Unit) {
    val kind = if (tile.kind == LibraryKind.Series) "TV Show" else "Film"
    val peek = { model.openPeek(PeekTarget.LibraryTitle(tile)) }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 20.dp).cardSurface(CardShape)
            .combinedClickable(onClick = onOpen, onLongClick = peek).padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        PosterArt(tile.title, tile.year, seed = tile.seed, kindLabel = kind, imdb = tile.imdb, cornerRadius = 8.dp, borderless = true, modifier = Modifier.width(76.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(tile.title, color = Ink, fontSize = 21.sp, fontWeight = FontWeight.Bold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                WatchKindPill(kind)
                tile.year?.let { Text(it, color = Dim, fontSize = 13.sp) }
            }
            TitleRipeness(tile)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                HeroPrimaryButton("Play", icon = PlayIcon, onClick = {
                    val entry = primaryEntryForVideo(tile, model.watchHistory.value)
                    if (entry != null) model.playEntry(entry) else onOpen()
                })
                CinemaIcon(MoreVertIcon, "More options for ${tile.title}", onClick = peek)
            }
        }
    }
}
