package com.peartube.app.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.DiscoverItem
import com.peartube.app.DiscoverWatchResult
import com.peartube.app.VideoChapter
import com.peartube.shared.clock
import java.util.Locale

private fun formatCompactCount(count: Long): String = when {
    count >= 1_000_000_000L -> String.format(Locale.ROOT, "%.1fB", count / 1_000_000_000.0)
    count >= 1_000_000L -> String.format(Locale.ROOT, "%.1fM", count / 1_000_000.0)
    count >= 1_000L -> String.format(Locale.ROOT, "%.1fK", count / 1_000.0)
    else -> count.toString()
}

private fun formatViewCount(views: Long?): String? {
    if (views == null || views < 0L) return null
    return if (views == 1L) "1 view" else "${formatCompactCount(views)} views"
}

private fun formatResolutionTag(height: Int?): String? {
    val h = height?.takeIf { it >= 360 } ?: return null
    return when {
        h >= 2160 -> "4K"
        h >= 1440 -> "1440p"
        h >= 1080 -> "1080p"
        h >= 720 -> "720p"
        else -> "${h}p"
    }
}

private fun channelTabLabel(tab: String): String = when (tab.lowercase(Locale.ROOT)) {
    "streams", "live", "livestreams" -> "Live"
    "shorts" -> "Shorts"
    else -> "Videos"
}

private enum class ChannelSortOption(val label: String) {
    Newest("Newest"),
    MostViewed("Most Viewed"),
    Longest("Longest"),
}

@Composable
fun ExternalVideoWatchScreen(
    model: AppModel,
    url: String,
    source: String = "",
    initialTitle: String = "",
    onBack: () -> Unit,
) {
    val watch by model.externalVideoWatch.collectAsState()
    val loading by model.externalVideoLoading.collectAsState()
    val error by model.externalVideoError.collectAsState()
    val selectedQuality by model.externalVideoQuality.collectAsState()
    val status by model.status.collectAsState()
    val entries by model.entries.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val submittingIds by model.discoverSubmittingIds.collectAsState()
    val followedCreators by model.discoverCreators.collectAsState()
    val followBusy by model.discoverFollowBusy.collectAsState()

    val apiUrl = status?.apiUrl

    fun matchesRequestedVideo(candidate: DiscoverWatchResult?, targetUrl: String): Boolean {
        if (candidate == null) return false
        val cleanTarget = targetUrl.trim()
        if (cleanTarget.isEmpty()) return true
        if (candidate.webpageUrl.trim().equals(cleanTarget, ignoreCase = true)) return true
        val cid = candidate.id.substringAfter(':', "").trim()
        return cid.length >= 6 && cleanTarget.contains(cid, ignoreCase = true)
    }

    LaunchedEffect(url, source) {
        val alreadyLoaded = matchesRequestedVideo(watch, url)
        if (!alreadyLoaded && !loading) {
            model.loadExternalVideo(url = url, source = source)
        }
    }

    val matchingWatch = watch?.takeIf { matchesRequestedVideo(it, url) }

    val libraryIds = remember(entries) {
        entries.map { it.id.lowercase(Locale.ROOT) }.toSet()
    }
    val activeAcquireIds = remember(acquireJobs) {
        acquireJobs.filter { it.isActive }.map { it.id.lowercase(Locale.ROOT) }.filter { it.isNotBlank() }.toSet()
    }

    var descriptionExpanded by remember(url) { mutableStateOf(false) }

    val effectiveSource = matchingWatch?.source?.ifBlank { source } ?: source
    val accent = sourceAccentColor(effectiveSource)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding(),
    ) {
        // Top navigation bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = matchingWatch?.title?.ifBlank { initialTitle }?.ifBlank { "External Video" }
                        ?: initialTitle.ifBlank { "External Video" },
                    color = Ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (effectiveSource.isNotBlank()) {
                    Text(
                        text = sourceDisplayLabel(effectiveSource),
                        color = accent,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                    )
                }
            }
            if (!loading) {
                CinemaIcon(ReplayIcon, "Reload video", Dim) {
                    model.loadExternalVideo(url = url, source = source)
                }
            }
        }

        when {
            (loading && matchingWatch == null) || (matchingWatch == null && error == null) -> {
                ExternalVideoLoadingBody(
                    initialTitle = initialTitle,
                    source = effectiveSource,
                    modifier = Modifier.weight(1f),
                )
            }

            error != null && matchingWatch == null -> {
                ExternalVideoErrorBody(
                    message = error ?: "Could not resolve this video.",
                    url = url,
                    onRetry = { model.loadExternalVideo(url = url, source = source) },
                    onAddToLibrary = { model.openAddSheet(prefillUrl = url) },
                    modifier = Modifier.weight(1f),
                )
            }

            matchingWatch != null -> {
                val data = matchingWatch
                val activeQualityId = selectedQuality?.takeIf { it.isNotBlank() }
                    ?: data.selectedQuality.ifBlank { data.qualities.firstOrNull()?.id.orEmpty() }
                val activeQualityOption = data.qualities.firstOrNull {
                    it.id.equals(activeQualityId, ignoreCase = true)
                } ?: data.qualities.firstOrNull()

                val isInLibrary = data.inLibrary ||
                    (data.acquireId.isNotBlank() && data.acquireId.lowercase(Locale.ROOT) in libraryIds)
                val submitKey = data.id.ifBlank { data.webpageUrl }
                val isSaving = submitKey in submittingIds ||
                    (data.acquireId.isNotBlank() && data.acquireId.lowercase(Locale.ROOT) in activeAcquireIds)

                val matchedFollowed = remember(followedCreators, data.creator) {
                    val c = data.creator
                    followedCreators.firstOrNull { fc ->
                        (c.id.isNotBlank() && fc.id == c.id) ||
                            (c.url.isNotBlank() && fc.url.equals(c.url, ignoreCase = true)) ||
                            (c.source.isNotBlank() && fc.source == c.source && fc.name.equals(c.name, ignoreCase = true))
                    }
                }
                val isCreatorFollowed = matchedFollowed != null || data.creator.followed

                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentPadding = PaddingValues(bottom = 32.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    // 16:9 Hero video preview with Play overlay
                    item(key = "watch-hero") {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp)
                                .aspectRatio(16f / 9f)
                                .clip(HeroShape)
                                .border(0.75.dp, GlassBorder, HeroShape)
                                .clickable {
                                    model.playExternalVideoStream(data, qualityId = activeQualityId)
                                },
                        ) {
                            LoopbackThumbnail(
                                apiUrl = apiUrl,
                                path = data.thumbnail,
                                source = data.source,
                                audioOnly = false,
                                contentDescription = data.title,
                                modifier = Modifier.fillMaxSize(),
                            )
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .background(
                                        Brush.verticalGradient(
                                            0.0f to Bg.copy(alpha = 0.25f),
                                            0.5f to Color.Transparent,
                                            1.0f to Bg.copy(alpha = 0.72f),
                                        ),
                                    ),
                            )
                            // Source badge top-left
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopStart)
                                    .padding(12.dp)
                                    .clip(PillShape)
                                    .background(Bg.copy(alpha = 0.80f))
                                    .border(0.75.dp, accent.copy(alpha = 0.60f), PillShape)
                                    .padding(horizontal = 10.dp, vertical = 4.dp),
                            ) {
                                Text(
                                    text = sourceDisplayLabel(data.source),
                                    color = Ink,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                            // Selected quality badge top-right
                            activeQualityOption?.let { q ->
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.TopEnd)
                                        .padding(12.dp)
                                        .clip(PillShape)
                                        .background(Bg.copy(alpha = 0.80f))
                                        .border(0.75.dp, GlassBorder, PillShape)
                                        .padding(horizontal = 10.dp, vertical = 4.dp),
                                ) {
                                    Text(
                                        text = q.displayLabel,
                                        color = Pearl,
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }
                            }
                            // Center Play CTA
                            Box(
                                modifier = Modifier
                                    .align(Alignment.Center)
                                    .size(62.dp)
                                    .clip(CircleShape)
                                    .background(Pearl.copy(alpha = 0.94f))
                                    .border(1.dp, Color.White.copy(alpha = 0.50f), CircleShape),
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = PlayIcon,
                                    contentDescription = "Watch video",
                                    tint = PearlInk,
                                    modifier = Modifier.size(30.dp),
                                )
                            }
                            // Duration / Live badge bottom-right
                            val durLabel = when {
                                data.isLive -> "LIVE"
                                data.duration != null && data.duration > 0L -> clock(data.duration * 1000L)
                                else -> null
                            }
                            durLabel?.let { lbl ->
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.BottomEnd)
                                        .padding(12.dp)
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(if (data.isLive) Danger else Bg.copy(alpha = 0.86f))
                                        .padding(horizontal = 8.dp, vertical = 3.dp),
                                ) {
                                    Text(
                                        text = lbl,
                                        color = if (data.isLive) Color.White else Ink,
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.Bold,
                                    )
                                }
                            }
                        }
                    }

                    // Title + metadata
                    item(key = "watch-title") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = data.title.ifBlank { initialTitle }.ifBlank { "Untitled Video" },
                                color = Ink,
                                fontSize = 19.sp,
                                fontWeight = FontWeight.Bold,
                                lineHeight = 25.sp,
                            )
                            val metaParts = buildList {
                                add(sourceDisplayLabel(data.source))
                                formatViewCount(data.viewCount)?.let { add(it) }
                                data.uploadDate.takeIf { it.isNotBlank() }?.let { add(it) }
                                if (data.subtitles.isNotEmpty()) add("CC")
                            }
                            Text(
                                text = metaParts.joinToString(" · "),
                                color = Dim,
                                fontSize = 12.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }

                    // Primary Watch + Cast + Save Video + Save Audio action strip
                    item(key = "watch-actions") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                HeroPrimaryButton(
                                    text = "Watch",
                                    icon = PlayIcon,
                                    shape = PillShape,
                                    onClick = {
                                        model.playExternalVideoStream(data, qualityId = activeQualityId)
                                    },
                                    modifier = Modifier.weight(1f),
                                )
                                QuietActionButton(
                                    text = "Cast to TV",
                                    icon = TvIcon,
                                    onClick = {
                                        model.castExternalVideoStream(data, qualityId = activeQualityId)
                                    },
                                )
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                when {
                                    isInLibrary -> {
                                        Row(
                                            modifier = Modifier
                                                .clip(PillShape)
                                                .background(Accent.copy(alpha = 0.16f))
                                                .border(0.75.dp, Accent.copy(alpha = 0.50f), PillShape)
                                                .padding(horizontal = 14.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                                        ) {
                                            Icon(CheckIcon, null, tint = Accent, modifier = Modifier.size(16.dp))
                                            Text("In library", color = Accent, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                    isSaving -> {
                                        Row(
                                            modifier = Modifier
                                                .clip(PillShape)
                                                .background(CardElevated)
                                                .border(0.75.dp, Line, PillShape)
                                                .padding(horizontal = 14.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            CircularProgressIndicator(color = Brand, strokeWidth = 2.dp, modifier = Modifier.size(15.dp))
                                            Text("Saving…", color = Ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                                        }
                                    }
                                    else -> {
                                        QuietActionButton(
                                            text = "Save video",
                                            icon = DownloadIcon,
                                            onClick = { model.saveDiscoverVideo(data, audioOnly = false) },
                                        )
                                    }
                                }
                                if (!isSaving) {
                                    QuietActionButton(
                                        text = "Save audio",
                                        icon = AudioIcon,
                                        onClick = { model.saveDiscoverVideo(data, audioOnly = true) },
                                    )
                                }
                            }
                        }
                    }

                    // Quality pills
                    if (data.qualities.isNotEmpty()) {
                        item(key = "watch-qualities") {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    text = "STREAM QUALITY",
                                    color = Dim,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Bold,
                                    letterSpacing = 0.8.sp,
                                    modifier = Modifier.padding(horizontal = 16.dp),
                                )
                                LazyRow(
                                    modifier = Modifier.fillMaxWidth(),
                                    contentPadding = PaddingValues(horizontal = 16.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    items(data.qualities, key = { "q-${it.id}-${it.label}" }) { option ->
                                        val isSel = option.id.equals(activeQualityId, ignoreCase = true)
                                        Box(
                                            modifier = Modifier
                                                .clip(PillShape)
                                                .background(if (isSel) Brand else CardElevated)
                                                .border(
                                                    width = 0.75.dp,
                                                    color = if (isSel) BrandRing else Line,
                                                    shape = PillShape,
                                                )
                                                .clickable {
                                                    model.selectExternalVideoQuality(option.id)
                                                    model.playExternalVideoStream(data, qualityId = option.id)
                                                }
                                                .padding(horizontal = 13.dp, vertical = 7.dp),
                                        ) {
                                            Text(
                                                text = option.displayLabel,
                                                color = if (isSel) Color.White else Ink,
                                                fontSize = 12.5.sp,
                                                fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Medium,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Creator card row
                    if (data.creator.displayName.isNotBlank()) {
                        item(key = "watch-creator") {
                            val canOpenChannel = data.creator.url.isNotBlank() || data.creator.id.isNotBlank()
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .clip(CardShape)
                                    .background(CardBg)
                                    .border(0.75.dp, GlassBorder, CardShape)
                                    .then(
                                        if (canOpenChannel) {
                                            Modifier.clickable {
                                                model.openCreatorChannel(
                                                    url = data.creator.url,
                                                    source = data.creator.source.ifBlank { data.source },
                                                    name = data.creator.displayName,
                                                    creatorId = data.creator.id,
                                                )
                                            }
                                        } else {
                                            Modifier
                                        },
                                    )
                                    .padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                LoopbackAvatar(
                                    apiUrl = apiUrl,
                                    path = data.creator.avatar,
                                    name = data.creator.displayName,
                                    source = data.creator.source.ifBlank { data.source },
                                    modifier = Modifier.size(42.dp),
                                )
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = data.creator.displayName,
                                        color = Ink,
                                        fontSize = 14.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    val subMeta = listOfNotNull(
                                        data.creator.subscriberText.takeIf { it.isNotBlank() },
                                        data.creator.handle.takeIf { it.isNotBlank() },
                                        if (canOpenChannel) "View channel" else null,
                                    ).firstOrNull()
                                    if (subMeta != null) {
                                        Text(
                                            text = subMeta,
                                            color = Dim,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                if (data.creator.url.isNotBlank() || matchedFollowed != null) {
                                    FollowPillButton(
                                        followed = isCreatorFollowed,
                                        busy = followBusy,
                                        onClick = {
                                            val unfollowId = matchedFollowed?.id ?: data.creator.id
                                            if (isCreatorFollowed && unfollowId.isNotBlank()) {
                                                model.unfollowDiscoverCreator(unfollowId)
                                            } else if (data.creator.url.isNotBlank()) {
                                                model.followDiscoverCreator(
                                                    input = data.creator.url,
                                                    name = data.creator.displayName,
                                                    source = data.creator.source.ifBlank { data.source },
                                                    channelId = data.creator.channelId.takeIf { it.isNotBlank() },
                                                    handle = data.creator.handle.takeIf { it.isNotBlank() },
                                                )
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    }

                    // Expandable Description card
                    if (data.description.isNotBlank()) {
                        item(key = "watch-description") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .clip(CardShape)
                                    .background(CardBg)
                                    .border(0.75.dp, Line, CardShape)
                                    .clickable { descriptionExpanded = !descriptionExpanded }
                                    .animateContentSize()
                                    .padding(14.dp),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "Description",
                                    color = Ink,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                Text(
                                    text = data.description,
                                    color = Dim,
                                    fontSize = 13.sp,
                                    lineHeight = 19.sp,
                                    maxLines = if (descriptionExpanded) Int.MAX_VALUE else 3,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = if (descriptionExpanded) "Show less" else "Show more",
                                    color = Brand,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                            }
                        }
                    }

                    // Chapters list
                    if (data.chapters.isNotEmpty()) {
                        item(key = "watch-chapters-head") {
                            SectionHeader(
                                title = "Chapters (${data.chapters.size})",
                                horizontalPadding = 16.dp,
                            )
                        }
                        item(key = "watch-chapters-list") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .clip(CardShape)
                                    .background(CardBg)
                                    .border(0.75.dp, Line, CardShape),
                            ) {
                                data.chapters.forEachIndexed { idx, ch ->
                                    if (idx > 0) {
                                        HorizontalDivider(color = Line.copy(alpha = 0.5f))
                                    }
                                    ChapterListRow(
                                        chapter = ch,
                                        onClick = {
                                            model.playExternalVideoStream(
                                                watch = data,
                                                qualityId = activeQualityId,
                                                startMs = ch.startSec * 1000L,
                                            )
                                        },
                                    )
                                }
                            }
                        }
                    }

                    // Up Next / Related Videos
                    if (data.related.isNotEmpty()) {
                        item(key = "watch-related-head") {
                            SectionHeader(
                                title = "Up Next",
                                horizontalPadding = 16.dp,
                            )
                        }
                        items(data.related, key = { "rel-${it.id}-${it.url}" }) { relatedItem ->
                            RelatedVideoRow(
                                item = relatedItem,
                                apiUrl = apiUrl,
                                onClick = {
                                    model.openExternalVideo(
                                        url = relatedItem.url,
                                        source = relatedItem.source,
                                        title = relatedItem.title,
                                    )
                                },
                                onOpenCreator = if (relatedItem.creatorName.isNotBlank() &&
                                    (relatedItem.creatorUrl.isNotBlank() || relatedItem.creatorId.isNotBlank() || relatedItem.url.isNotBlank())
                                ) {
                                    {
                                        model.openCreatorChannel(
                                            url = relatedItem.creatorUrl.ifBlank { relatedItem.url },
                                            source = relatedItem.source.ifBlank { data.source },
                                            name = relatedItem.creatorName,
                                            creatorId = relatedItem.creatorId,
                                        )
                                    }
                                } else {
                                    null
                                },
                                modifier = Modifier.padding(horizontal = 16.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun CreatorChannelScreen(
    model: AppModel,
    url: String,
    source: String = "",
    initialName: String = "",
    creatorId: String = "",
    onBack: () -> Unit,
) {
    val channel by model.creatorChannel.collectAsState()
    val loading by model.creatorChannelLoading.collectAsState()
    val loadingMore by model.creatorChannelLoadingMore.collectAsState()
    val activeTab by model.creatorChannelTab.collectAsState()
    val error by model.creatorChannelError.collectAsState()
    val status by model.status.collectAsState()
    val entries by model.entries.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val submittingIds by model.discoverSubmittingIds.collectAsState()
    val followedCreators by model.discoverCreators.collectAsState()
    val followBusy by model.discoverFollowBusy.collectAsState()

    val apiUrl = status?.apiUrl

    LaunchedEffect(url, source, creatorId) {
        val current = channel
        val alreadyLoaded = current != null && (
            (creatorId.isNotBlank() && current.creator.id == creatorId) ||
                (url.isNotBlank() && current.creator.url.equals(url, ignoreCase = true))
            )
        if (!alreadyLoaded && !loading) {
            model.loadCreatorChannel(url = url, source = source, creatorId = creatorId)
        }
    }

    val libraryIds = remember(entries) {
        entries.map { it.id.lowercase(Locale.ROOT) }.toSet()
    }
    val activeAcquireIds = remember(acquireJobs) {
        acquireJobs.filter { it.isActive }.map { it.id.lowercase(Locale.ROOT) }.filter { it.isNotBlank() }.toSet()
    }

    var descExpanded by remember(url, creatorId) { mutableStateOf(false) }
    var filterQuery by remember(url, creatorId, activeTab) { mutableStateOf("") }
    var sortOption by remember(url, creatorId) { mutableStateOf(ChannelSortOption.Newest) }

    val effectiveSource = channel?.creator?.source?.ifBlank { source } ?: source
    val accent = sourceAccentColor(effectiveSource)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Bg)
            .statusBarsPadding(),
    ) {
        // Top bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 8.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = channel?.creator?.displayName?.ifBlank { initialName }?.ifBlank { "Creator Channel" }
                        ?: initialName.ifBlank { "Creator Channel" },
                    color = Ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (effectiveSource.isNotBlank()) {
                    Text(
                        text = sourceDisplayLabel(effectiveSource),
                        color = accent,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
            if (!loading) {
                CinemaIcon(ReplayIcon, "Refresh channel", Dim) {
                    model.loadCreatorChannel(url = url, source = source, creatorId = creatorId)
                }
            }
        }

        when {
            loading && channel == null -> {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(color = Brand, strokeWidth = 2.5.dp)
                        Text(
                            text = "Loading ${initialName.ifBlank { "channel" }}…",
                            color = Dim,
                            fontSize = 13.sp,
                        )
                    }
                }
            }

            error != null && channel == null -> {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(PanelShape)
                            .background(CardBg)
                            .border(0.75.dp, Line, PanelShape)
                            .padding(20.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            text = "Could not load channel",
                            color = Ink,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = error ?: "Channel request failed.",
                            color = Dim,
                            fontSize = 13.sp,
                        )
                        HeroPrimaryButton(
                            text = "Retry",
                            icon = ReplayIcon,
                            shape = PillShape,
                            onClick = {
                                model.loadCreatorChannel(url = url, source = source, creatorId = creatorId)
                            },
                        )
                    }
                }
            }

            channel != null -> {
                val data = channel ?: return@Column
                val profile = data.creator
                val matchedFollowed = remember(followedCreators, profile) {
                    followedCreators.firstOrNull { fc ->
                        (profile.id.isNotBlank() && fc.id == profile.id) ||
                            (profile.url.isNotBlank() && fc.url.equals(profile.url, ignoreCase = true)) ||
                            (profile.source.isNotBlank() && fc.source == profile.source && fc.name.equals(profile.name, ignoreCase = true))
                    }
                }
                val isFollowed = matchedFollowed != null || profile.followed
                val filteredItems = remember(data.items, filterQuery, sortOption) {
                    val q = filterQuery.trim().lowercase(Locale.ROOT)
                    val base = if (q.isEmpty()) {
                        data.items
                    } else {
                        data.items.filter {
                            it.title.lowercase(Locale.ROOT).contains(q) ||
                                it.description.lowercase(Locale.ROOT).contains(q)
                        }
                    }
                    when (sortOption) {
                        ChannelSortOption.Newest -> base
                        ChannelSortOption.MostViewed -> base.sortedByDescending { it.viewCount ?: 0L }
                        ChannelSortOption.Longest -> base.sortedByDescending { it.durationSec ?: 0L }
                    }
                }

                LazyColumn(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth(),
                    contentPadding = PaddingValues(bottom = 32.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    // Banner + Profile Header
                    item(key = "channel-header") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp),
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            if (profile.banner.isNotBlank()) {
                                LoopbackThumbnail(
                                    apiUrl = apiUrl,
                                    path = profile.banner,
                                    source = profile.source,
                                    audioOnly = false,
                                    contentDescription = "${profile.displayName} banner",
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(112.dp)
                                        .clip(CardShape)
                                        .border(0.75.dp, GlassBorder, CardShape),
                                )
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(14.dp),
                            ) {
                                LoopbackAvatar(
                                    apiUrl = apiUrl,
                                    path = profile.avatar,
                                    name = profile.displayName,
                                    source = profile.source,
                                    modifier = Modifier.size(62.dp),
                                )
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(3.dp),
                                ) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = profile.displayName.ifBlank { initialName }.ifBlank { "Creator" },
                                            color = Ink,
                                            fontSize = 19.sp,
                                            fontWeight = FontWeight.Bold,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        if (profile.verified) {
                                            Box(
                                                modifier = Modifier
                                                    .clip(CircleShape)
                                                    .background(Accent.copy(alpha = 0.22f))
                                                    .border(0.75.dp, Accent, CircleShape)
                                                    .padding(horizontal = 5.dp, vertical = 1.dp),
                                            ) {
                                                Text(
                                                    text = "✓",
                                                    color = Accent,
                                                    fontSize = 11.sp,
                                                    fontWeight = FontWeight.Bold,
                                                )
                                            }
                                        }
                                    }
                                    val totalText = data.totalItems?.takeIf { it > 0L }?.let { total ->
                                        val prefix = if (data.hasMore && profile.source.equals("rumble", ignoreCase = true)) "~" else ""
                                        "$prefix${formatCompactCount(total)} videos"
                                    }
                                    val subLine = listOfNotNull(
                                        profile.handle.takeIf { it.isNotBlank() },
                                        profile.subscriberText.takeIf { it.isNotBlank() },
                                        totalText,
                                    ).joinToString(" · ")
                                    if (subLine.isNotBlank()) {
                                        Text(
                                            text = subLine,
                                            color = Dim,
                                            fontSize = 12.5.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    Box(
                                        modifier = Modifier
                                            .padding(top = 2.dp)
                                            .clip(PillShape)
                                            .background(accent.copy(alpha = 0.16f))
                                            .border(0.75.dp, accent.copy(alpha = 0.45f), PillShape)
                                            .padding(horizontal = 8.dp, vertical = 2.dp),
                                    ) {
                                        Text(
                                            text = sourceDisplayLabel(profile.source),
                                            color = Ink,
                                            fontSize = 10.5.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                }
                                FollowPillButton(
                                    followed = isFollowed,
                                    busy = followBusy,
                                    onClick = {
                                        val unfollowId = matchedFollowed?.id ?: profile.id
                                        if (isFollowed && unfollowId.isNotBlank()) {
                                            model.unfollowDiscoverCreator(unfollowId)
                                        } else if (profile.url.isNotBlank()) {
                                            model.followDiscoverCreator(
                                                input = profile.url,
                                                name = profile.displayName,
                                                source = profile.source,
                                                channelId = profile.channelId.takeIf { it.isNotBlank() },
                                                handle = profile.handle.takeIf { it.isNotBlank() },
                                            )
                                        }
                                    },
                                )
                            }

                            if (profile.description.isNotBlank()) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(CardShape)
                                        .background(CardBg)
                                        .border(0.75.dp, Line, CardShape)
                                        .clickable { descExpanded = !descExpanded }
                                        .animateContentSize()
                                        .padding(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Text(
                                        text = profile.description,
                                        color = Dim,
                                        fontSize = 12.5.sp,
                                        lineHeight = 18.sp,
                                        maxLines = if (descExpanded) Int.MAX_VALUE else 3,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = if (descExpanded) "Show less" else "About",
                                        color = Brand,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                    )
                                }
                            }
                        }
                    }

                    if (data.errors.isNotEmpty()) {
                        item(key = "channel-errors") {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp)
                                    .clip(CardShape)
                                    .background(Warn.copy(alpha = 0.12f))
                                    .border(0.75.dp, Warn.copy(alpha = 0.40f), CardShape)
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                data.errors.forEach { err ->
                                    Text(
                                        text = "${err.label}: ${err.message}",
                                        color = Warn,
                                        fontSize = 12.sp,
                                    )
                                }
                            }
                        }
                    }

                    if (data.tabs.size > 1) {
                        item(key = "channel-tabs") {
                            LazyRow(
                                contentPadding = PaddingValues(horizontal = 16.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                items(data.tabs, key = { "ch-tab-$it" }) { tabKey ->
                                    val selected = activeTab.equals(tabKey, ignoreCase = true)
                                    Box(
                                        modifier = Modifier
                                            .clip(PillShape)
                                            .background(if (selected) Brand else CardBg)
                                            .border(
                                                0.75.dp,
                                                if (selected) Brand else Line,
                                                PillShape,
                                            )
                                            .clickable { model.switchCreatorChannelTab(tabKey) }
                                            .padding(horizontal = 14.dp, vertical = 7.dp),
                                    ) {
                                        Text(
                                            text = channelTabLabel(tabKey),
                                            color = if (selected) Color.White else Ink,
                                            fontSize = 12.5.sp,
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                        )
                                    }
                                }
                            }
                        }
                    }

                    item(key = "channel-filter-sort") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 16.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(PillShape)
                                    .background(CardBg)
                                    .border(0.75.dp, Line, PillShape)
                                    .padding(horizontal = 14.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(modifier = Modifier.weight(1f)) {
                                    if (filterQuery.isEmpty()) {
                                        Text(
                                            text = "Filter ${channelTabLabel(activeTab).lowercase(Locale.ROOT)}…",
                                            color = Dim,
                                            fontSize = 13.sp,
                                        )
                                    }
                                    BasicTextField(
                                        value = filterQuery,
                                        onValueChange = { filterQuery = it },
                                        singleLine = true,
                                        textStyle = TextStyle(color = Ink, fontSize = 13.sp),
                                        cursorBrush = SolidColor(Brand),
                                        modifier = Modifier.fillMaxWidth(),
                                    )
                                }
                                if (filterQuery.isNotEmpty()) {
                                    Text(
                                        text = "Clear",
                                        color = Brand,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.clickable { filterQuery = "" },
                                    )
                                }
                            }
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                ChannelSortOption.entries.forEach { opt ->
                                    val selected = sortOption == opt
                                    Box(
                                        modifier = Modifier
                                            .clip(PillShape)
                                            .background(if (selected) CardElevated else CardBg)
                                            .border(
                                                0.75.dp,
                                                if (selected) Brand else Line,
                                                PillShape,
                                            )
                                            .clickable { sortOption = opt }
                                            .padding(horizontal = 11.dp, vertical = 5.dp),
                                    ) {
                                        Text(
                                            text = opt.label,
                                            color = if (selected) Ink else Dim,
                                            fontSize = 11.5.sp,
                                            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
                                        )
                                    }
                                }
                            }
                        }
                    }

                    item(key = "channel-videos-head") {
                        val headerTitle = when {
                            filterQuery.isNotBlank() -> "${filteredItems.size} matching of ${data.items.size} loaded"
                            data.totalItems != null && data.totalItems > data.items.size -> {
                                val prefix = if (data.hasMore && profile.source.equals("rumble", ignoreCase = true)) "~" else ""
                                "${channelTabLabel(activeTab)} (${data.items.size} of $prefix${formatCompactCount(data.totalItems)})"
                            }
                            data.items.isNotEmpty() -> "${channelTabLabel(activeTab)} (${data.items.size})"
                            else -> channelTabLabel(activeTab)
                        }
                        SectionHeader(
                            title = headerTitle,
                            horizontalPadding = 16.dp,
                        )
                    }

                    if (filteredItems.isEmpty()) {
                        item(key = "channel-empty") {
                            Text(
                                text = if (filterQuery.isNotBlank()) {
                                    "No loaded videos match that filter. Load more pages to search older uploads."
                                } else {
                                    "No videos were returned for this tab yet."
                                },
                                color = Dim,
                                fontSize = 13.sp,
                                modifier = Modifier.padding(horizontal = 16.dp),
                            )
                        }
                    } else {
                        items(filteredItems, key = { "ch-item-${it.id}-${it.url}" }) { item ->
                            val inLib = item.inLibrary ||
                                (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in libraryIds)
                            val isAdding = item.id in submittingIds ||
                                (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in activeAcquireIds)
                            ChannelVideoCard(
                                item = item,
                                apiUrl = apiUrl,
                                inLibrary = inLib,
                                isAdding = isAdding,
                                onWatch = {
                                    model.openExternalVideo(
                                        url = item.url,
                                        source = item.source.ifBlank { profile.source },
                                        title = item.title,
                                    )
                                },
                                onSave = { model.addDiscoverItemToLibrary(item) },
                                modifier = Modifier.padding(horizontal = 16.dp),
                            )
                        }
                    }

                    if (data.hasMore && !data.nextCursor.isNullOrBlank()) {
                        item(key = "channel-load-more-${data.nextCursor}") {
                            LaunchedEffect(data.nextCursor, filterQuery) {
                                if (filterQuery.isBlank() && !loadingMore) {
                                    model.loadMoreCreatorChannel()
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 4.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                if (loadingMore) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        modifier = Modifier.padding(vertical = 8.dp),
                                    ) {
                                        CircularProgressIndicator(
                                            color = Brand,
                                            strokeWidth = 2.dp,
                                            modifier = Modifier.size(18.dp),
                                        )
                                        Text(
                                            text = "Loading more videos…",
                                            color = Dim,
                                            fontSize = 13.sp,
                                        )
                                    }
                                } else {
                                    QuietActionButton(
                                        text = "Load more videos",
                                        icon = ReplayIcon,
                                        onClick = { model.loadMoreCreatorChannel() },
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

@Composable
private fun ExternalVideoLoadingBody(
    initialTitle: String,
    source: String,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(HeroShape)
                .background(CardBg)
                .border(0.75.dp, GlassBorder, HeroShape),
            contentAlignment = Alignment.Center,
        ) {
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                CircularProgressIndicator(color = Brand, strokeWidth = 2.5.dp, modifier = Modifier.size(30.dp))
                Text(
                    text = "Resolving ${if (source.isNotBlank()) sourceDisplayLabel(source) else "video"} streams…",
                    color = Dim,
                    fontSize = 13.sp,
                )
            }
        }
        if (initialTitle.isNotBlank()) {
            Text(
                text = initialTitle,
                color = Ink,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun ExternalVideoErrorBody(
    message: String,
    url: String,
    onRetry: () -> Unit,
    onAddToLibrary: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(PanelShape)
                .background(CardBg)
                .border(0.75.dp, Line, PanelShape)
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = "Could not load video",
                color = Ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )
            Text(
                text = message,
                color = Danger,
                fontSize = 13.sp,
            )
            if (url.isNotBlank()) {
                Text(
                    text = url,
                    color = Dim,
                    fontSize = 11.5.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                HeroPrimaryButton(
                    text = "Retry",
                    icon = ReplayIcon,
                    shape = PillShape,
                    onClick = onRetry,
                )
                QuietActionButton(
                    text = "Add to library",
                    icon = AddIcon,
                    onClick = onAddToLibrary,
                )
            }
        }
    }
}

@Composable
private fun FollowPillButton(
    followed: Boolean,
    busy: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .clip(PillShape)
            .background(if (followed) CardElevated else Pearl)
            .border(
                width = 0.75.dp,
                color = if (followed) Accent.copy(alpha = 0.55f) else Color.Transparent,
                shape = PillShape,
            )
            .clickable(enabled = !busy, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (busy) {
            CircularProgressIndicator(
                color = if (followed) Accent else PearlInk,
                strokeWidth = 2.dp,
                modifier = Modifier.size(13.dp),
            )
        } else if (followed) {
            Icon(CheckIcon, null, tint = Accent, modifier = Modifier.size(14.dp))
        }
        Text(
            text = if (followed) "Following" else "Follow",
            color = if (followed) Accent else PearlInk,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun ChapterListRow(
    chapter: VideoChapter,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(6.dp))
                .background(Brand.copy(alpha = 0.16f))
                .border(0.75.dp, Brand.copy(alpha = 0.40f), RoundedCornerShape(6.dp))
                .padding(horizontal = 8.dp, vertical = 3.dp),
        ) {
            Text(
                text = clock(chapter.startSec * 1000L),
                color = BrandRing,
                fontSize = 11.5.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
            )
        }
        Text(
            text = chapter.title.ifBlank { "Chapter" },
            color = Ink,
            fontSize = 13.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Icon(PlayIcon, null, tint = Dim, modifier = Modifier.size(16.dp))
    }
}

@Composable
private fun RelatedVideoRow(
    item: DiscoverItem,
    apiUrl: String?,
    onClick: () -> Unit,
    onOpenCreator: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardBg)
            .border(0.75.dp, Line, CardShape)
            .clickable(onClick = onClick)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .width(136.dp)
                .aspectRatio(16f / 9f)
                .clip(ControlShape),
        ) {
            LoopbackThumbnail(
                apiUrl = apiUrl,
                path = item.thumbnail,
                source = item.source,
                audioOnly = item.audioOnly,
                contentDescription = item.title,
                modifier = Modifier.fillMaxSize(),
            )
            item.durationSec?.let { dur ->
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(5.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(Bg.copy(alpha = 0.86f))
                        .padding(horizontal = 5.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = clock(dur * 1000L),
                        color = Ink,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = item.title,
                color = Ink,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val creatorLabel = item.creatorName.takeIf { it.isNotBlank() }
            if (creatorLabel != null) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = creatorLabel,
                        color = if (onOpenCreator != null) Pearl else Dim,
                        fontSize = 11.5.sp,
                        fontWeight = if (onOpenCreator != null) FontWeight.Medium else FontWeight.Normal,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = if (onOpenCreator != null) {
                            Modifier.clickable(onClick = onOpenCreator)
                        } else {
                            Modifier
                        },
                    )
                    Text(
                        text = "· ${sourceDisplayLabel(item.source)}",
                        color = Dim,
                        fontSize = 11.5.sp,
                        maxLines = 1,
                    )
                }
            } else {
                Text(
                    text = sourceDisplayLabel(item.source),
                    color = Dim,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

@Composable
private fun ChannelVideoCard(
    item: DiscoverItem,
    apiUrl: String?,
    inLibrary: Boolean,
    isAdding: Boolean,
    onWatch: () -> Unit,
    onSave: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(CardBg)
            .border(0.75.dp, Line, CardShape)
            .clickable(onClick = onWatch)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .width(136.dp)
                .aspectRatio(16f / 9f)
                .clip(ControlShape),
        ) {
            LoopbackThumbnail(
                apiUrl = apiUrl,
                path = item.thumbnail,
                source = item.source,
                audioOnly = item.audioOnly,
                contentDescription = item.title,
                modifier = Modifier.fillMaxSize(),
            )
            formatResolutionTag(item.height)?.let { resTag ->
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(5.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(Bg.copy(alpha = 0.82f))
                        .padding(horizontal = 5.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = resTag,
                        color = Pearl,
                        fontSize = 9.5.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
            if (item.isLive) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(5.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(Danger)
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = "LIVE",
                        color = Color.White,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.Bold,
                    )
                }
            } else {
                item.durationSec?.let { dur ->
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(5.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .background(Bg.copy(alpha = 0.86f))
                            .padding(horizontal = 5.dp, vertical = 2.dp),
                    ) {
                        Text(
                            text = clock(dur * 1000L),
                            color = Ink,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }
            }
        }
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Text(
                text = item.title,
                color = Ink,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val metaLine = remember(
                item.isLive,
                item.watchingNow,
                item.viewsText,
                item.viewCount,
                item.publishedText,
                item.publishedAt,
            ) {
                buildList {
                    if (item.isLive) {
                        val w = item.watchingNow?.takeIf { it > 0L }
                        add(if (w != null) "${formatCompactCount(w)} watching" else "Live now")
                    } else if (item.viewsText.isNotBlank()) {
                        add(item.viewsText)
                    } else {
                        formatViewCount(item.viewCount)?.let { add(it) }
                    }
                    val dateStr = item.publishedText.ifBlank { formatRelativePublished(item.publishedAt) }
                    if (dateStr.isNotBlank()) add(dateStr)
                }.joinToString(" · ")
            }
            if (metaLine.isNotBlank()) {
                Text(
                    text = metaLine,
                    color = Pearl,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            val engagementLine = remember(item.likeCount, item.commentCount) {
                buildList {
                    item.likeCount?.takeIf { it > 0L }?.let { add("${formatCompactCount(it)} likes") }
                    item.commentCount?.takeIf { it > 0L }?.let { add("${formatCompactCount(it)} comments") }
                }.joinToString(" · ")
            }
            if (engagementLine.isNotBlank()) {
                Text(
                    text = engagementLine,
                    color = Dim,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(Pearl)
                        .clickable(onClick = onWatch)
                        .padding(horizontal = 11.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(PlayIcon, null, tint = PearlInk, modifier = Modifier.size(13.dp))
                    Text("Watch", color = PearlInk, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
                }
                when {
                    inLibrary -> {
                        Row(
                            modifier = Modifier
                                .clip(PillShape)
                                .background(Accent.copy(alpha = 0.16f))
                                .padding(horizontal = 9.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(CheckIcon, null, tint = Accent, modifier = Modifier.size(13.dp))
                            Text("Saved", color = Accent, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                    isAdding -> {
                        CircularProgressIndicator(color = Brand, strokeWidth = 2.dp, modifier = Modifier.size(14.dp))
                    }
                    else -> {
                        Row(
                            modifier = Modifier
                                .clip(PillShape)
                                .background(GlassBg)
                                .border(0.75.dp, GlassBorder, PillShape)
                                .clickable(onClick = onSave)
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(AddIcon, null, tint = Ink, modifier = Modifier.size(13.dp))
                            Text("Save", color = Ink, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }
        }
    }
}
