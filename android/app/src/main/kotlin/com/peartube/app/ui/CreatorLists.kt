package com.peartube.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.CreatorsShelfLogic
import com.peartube.app.LibraryCatalog
import com.peartube.app.onThisPhone
import com.peartube.shared.RecentWatchEntry
import com.peartube.shared.RecentWatchStoreLogic
import com.peartube.shared.clock

internal enum class FollowingList(val label: String) {
    Channels("Channels"), History("History"), Phone("On this phone"),
}

@Composable
internal fun FollowingChips(selected: FollowingList, onSelect: (FollowingList) -> Unit) {
    LazyRow(
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        items(FollowingList.entries) { list ->
            WatchChip(list.label, selected == list, onClick = { onSelect(list) })
        }
    }
}

/** A local watch's source is a channel key, not a platform name. Never display it or use it as a web source. */
internal fun RecentWatchEntry.creatorPlatform(): String? = when {
    kind == "external_video" && externalUrl.isNotBlank() -> source
    kind == "library" && mediaType == "clip" && entryKey.isNotBlank() -> CreatorsShelfLogic.PEARTUBE_SOURCE
    else -> null
}

@Composable
internal fun CreatorHistory(model: AppModel, catalog: LibraryCatalog, apiUrl: String?, bottomPadding: Dp) {
    val recent by model.recentWatches.collectAsState()
    val videos = remember(recent) { recent.filter { it.creatorPlatform() != null } }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = bottomPadding)) {
        if (videos.isEmpty()) item { EmptyCreatorList("Videos you watch will appear here.") }
        items(videos, key = { it.id }) { video ->
            val available = video.kind == "external_video" || catalog.clips.any { it.items.any { file -> file.entry.key == video.entryKey } }
            val detail = when {
                !available -> "No longer in your library"
                RecentWatchStoreLogic.isResumable(video) -> "Watched to ${clock(video.positionMs)}"
                else -> video.subtitle
            }
            Row(
                modifier = Modifier.fillMaxWidth().clickable(enabled = available) { model.openRecentWatch(video) }
                    .padding(horizontal = 20.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                LoopbackThumbnail(
                    apiUrl, video.thumbnailUrl, video.creatorPlatform().orEmpty(), audioOnly = false,
                    contentDescription = null, webpageUrl = video.externalUrl,
                    modifier = Modifier.width(88.dp).aspectRatio(16f / 9f).clip(ControlShape),
                )
                Column(Modifier.weight(1f)) {
                    Text(video.title, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                    if (detail.isNotBlank()) Text(detail, color = Dim, fontSize = 13.sp)
                }
                if (available) Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
            }
        }
    }
}

@Composable
internal fun CreatorDownloads(catalog: LibraryCatalog, bottomPadding: Dp, onOpenTitle: (String) -> Unit) {
    val saved = remember(catalog.clips) { catalog.clips.filter(::onThisPhone) }
    LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = bottomPadding)) {
        if (saved.isEmpty()) item { EmptyCreatorList("No creator videos saved on this phone.") }
        items(saved, key = { it.key }) { tile ->
            Row(
                modifier = Modifier.fillMaxWidth().clickable { onOpenTitle(tile.key) }.padding(horizontal = 20.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                PosterArt(title = tile.title, year = tile.year, seed = tile.seed, kindLabel = posterKindLabel(tile.kind),
                    imdb = tile.imdb, cornerRadius = 8.dp, borderless = true, modifier = Modifier.width(48.dp))
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(tile.title, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold,
                        maxLines = 2, overflow = TextOverflow.Ellipsis)
                    Text(myListFacts(tile), color = Dim, fontSize = 13.sp)
                    TitleRipeness(tile)
                }
                Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
            }
        }
    }
}

@Composable
private fun EmptyCreatorList(text: String) {
    Text(text, color = Dim, fontSize = 14.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 16.dp))
}
