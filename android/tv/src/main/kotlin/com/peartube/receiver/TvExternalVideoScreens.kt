package com.peartube.receiver

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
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
import androidx.compose.ui.draw.scale
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.DiscoverCreator
import com.peartube.app.DiscoverItem
import com.peartube.app.ExternalSaveState
import com.peartube.app.VideoChapter
import com.peartube.app.resolveLoopbackThumbUrl
import com.peartube.shared.clock
import kotlinx.coroutines.delay
import java.util.Locale

private val TV_VIDEO_SOURCES = listOf(
    "" to "All",
    "youtube" to "YouTube",
    "rumble" to "Rumble",
    "odysee" to "Odysee",
    "peertube" to "PeerTube",
)

private val TV_VIDEO_TOPICS = listOf(
    "" to "Following",
    "Tech" to "Tech",
    "Science" to "Science",
    "Documentaries" to "Documentaries",
    "Podcasts" to "Podcasts",
    "Gaming" to "Gaming",
)

private fun tvFormatViewCount(views: Long?): String? {
    if (views == null || views < 0L) return null
    return when {
        views >= 1_000_000_000L -> String.format(Locale.ROOT, "%.1fB views", views / 1_000_000_000.0)
        views >= 1_000_000L -> String.format(Locale.ROOT, "%.1fM views", views / 1_000_000.0)
        views >= 1_000L -> String.format(Locale.ROOT, "%.1fK views", views / 1_000.0)
        views == 1L -> "1 view"
        else -> "$views views"
    }
}

private fun tvFormatRelativeTime(publishedAtMs: Long): String {
    if (publishedAtMs <= 0L) return ""
    val diffMs = (System.currentTimeMillis() - publishedAtMs).coerceAtLeast(0L)
    val mins = diffMs / 60_000L
    val hours = mins / 60L
    val days = hours / 24L
    val months = days / 30L
    val years = days / 365L
    return when {
        years >= 1L -> "${years}y ago"
        months >= 1L -> "${months}mo ago"
        days >= 1L -> "${days}d ago"
        hours >= 1L -> "${hours}h ago"
        mins >= 1L -> "${mins}m ago"
        else -> "Just now"
    }
}

@Composable
fun TvDiscoverVideosContent(model: TvModel) {
    val creators by model.discoverCreators.collectAsState()
    val browseCreators by model.discoverBrowseCreators.collectAsState()
    val items by model.discoverVideoItems.collectAsState()
    val activeTopic by model.discoverVideoTopic.collectAsState()
    val activeSource by model.discoverVideoSource.collectAsState()
    val busy by model.discoverVideoBusy.collectAsState()
    val error by model.discoverVideoError.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()

    LaunchedEffect(apiUrl) {
        if (!apiUrl.isNullOrBlank() && items.isEmpty() && browseCreators.isEmpty() && !busy) {
            model.refreshDiscoverVideos(forceRefresh = false)
        }
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // Source filter chips + Reload
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TV_VIDEO_SOURCES.forEach { (id, label) ->
                TvFilterChip(
                    label = label,
                    selected = activeSource == id,
                    badgeDot = id.isNotEmpty() && activeSource == id,
                    onClick = { model.setDiscoverVideoSource(id) },
                    restColor = TvCardElevated.copy(alpha = 0.88f),
                )
            }
            Spacer(Modifier.width(8.dp))
            TvFocusButton(
                label = "Reload",
                onClick = { model.refreshDiscoverVideos(forceRefresh = true) },
                busy = busy,
            )
        }

        // Topic chips (Following + curated topics)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TV_VIDEO_TOPICS.forEach { (topicId, label) ->
                TvFilterChip(
                    label = label,
                    selected = activeTopic.equals(topicId, ignoreCase = true),
                    onClick = { model.browseDiscoverVideoTopic(topicId) },
                    restColor = TvCardElevated.copy(alpha = 0.88f),
                )
            }
        }

        // Followed creators chip strip (direct D-pad click opens CreatorChannelScreen)
        if (creators.isNotEmpty()) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = "Following",
                    color = TvDim,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Bold,
                )
                LazyRow(
                    modifier = Modifier.weight(1f),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(creators, key = { "fc_${it.source}_${it.id}_${it.url}" }) { creator ->
                        TvCreatorChip(
                            creator = creator,
                            apiUrl = apiUrl,
                            onClick = {
                                model.openCreatorChannel(
                                    url = creator.url,
                                    source = creator.source,
                                    fallbackName = creator.displayName,
                                    creatorId = creator.id,
                                )
                            },
                        )
                    }
                }
            }
        }

        error?.let { err ->
            TvBanner(text = err, isError = true)
        }

        when {
            busy && items.isEmpty() && browseCreators.isEmpty() -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(color = TvAccent)
                        Text(
                            text = if (activeTopic.isBlank()) "Loading followed creators…" else "Browsing $activeTopic…",
                            color = TvDim,
                            fontSize = 14.sp,
                        )
                    }
                }
            }

            items.isEmpty() && browseCreators.isEmpty() -> {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f)
                        .tvPanel(RoundedCornerShape(18.dp))
                        .padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            text = if (activeTopic.isBlank() && creators.isEmpty()) {
                                "No followed creators yet"
                            } else {
                                "No videos found"
                            },
                            color = TvInk,
                            fontSize = 20.sp,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            text = if (activeTopic.isBlank() && creators.isEmpty()) {
                                "Pick a topic below to explore YouTube, Rumble, Odysee & PeerTube and follow creators."
                            } else {
                                "Try another source filter or topic, or reload the feed."
                            },
                            color = TvDim,
                            fontSize = 14.sp,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (activeTopic.isBlank()) {
                                TvFocusButton(
                                    label = "Explore Tech",
                                    primary = true,
                                    onClick = { model.browseDiscoverVideoTopic("Tech") },
                                )
                                TvFocusButton(
                                    label = "Documentaries",
                                    onClick = { model.browseDiscoverVideoTopic("Documentaries") },
                                )
                                TvFocusButton(
                                    label = "Science",
                                    onClick = { model.browseDiscoverVideoTopic("Science") },
                                )
                            } else {
                                TvFocusButton(
                                    label = "Reload",
                                    primary = true,
                                    onClick = { model.refreshDiscoverVideos(forceRefresh = true) },
                                )
                                TvFocusButton(
                                    label = "All Sources",
                                    onClick = { model.setDiscoverVideoSource("") },
                                )
                            }
                        }
                    }
                }
            }

            else -> {
                val rows = remember(items) { items.chunked(3) }
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                    contentPadding = PaddingValues(bottom = 24.dp),
                ) {
                    if (browseCreators.isNotEmpty()) {
                        item(key = "disc-browse-creators") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvSectionHeader(
                                    title = "Channels (${browseCreators.size})",
                                    subtitle = "Select a channel to browse uploads and follow",
                                )
                                LazyRow(
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    items(
                                        browseCreators,
                                        key = { "bc_${it.source}_${it.id}_${it.url}" },
                                    ) { creator ->
                                        TvCreatorChannelCard(
                                            creator = creator,
                                            apiUrl = apiUrl,
                                            onClick = {
                                                model.openCreatorChannel(
                                                    url = creator.url,
                                                    source = creator.source,
                                                    fallbackName = creator.displayName,
                                                    creatorId = creator.id,
                                                )
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    if (browseCreators.isNotEmpty() && items.isNotEmpty()) {
                        item(key = "disc-videos-heading") {
                            TvSectionHeader(title = "Videos (${items.size})")
                        }
                    }

                    itemsIndexed(rows, key = { idx, row -> "vid_${idx}_${row.firstOrNull()?.id}_${row.firstOrNull()?.url}" }) { _, row ->
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(16.dp),
                        ) {
                            row.forEach { item ->
                                TvExternalVideoCard(
                                    item = item,
                                    apiUrl = apiUrl,
                                    modifier = Modifier.weight(1f),
                                    onClick = {
                                        model.openExternalVideo(
                                            url = item.url,
                                            source = item.source,
                                            fallbackTitle = item.title,
                                        )
                                    },
                                )
                            }
                            repeat(3 - row.size) {
                                Spacer(Modifier.weight(1f))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun TvExternalVideoDetailScreen(model: TvModel, route: TvRoute.ExternalVideo) {
    val watch by model.externalVideoWatch.collectAsState()
    val loading by model.externalVideoLoading.collectAsState()
    val error by model.externalVideoError.collectAsState()
    val selectedQuality by model.externalVideoQuality.collectAsState()
    val creators by model.discoverCreators.collectAsState()
    val followBusy by model.discoverFollowBusy.collectAsState()
    val saves by model.saves.collectAsState()
    val entries by model.entries.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()

    LaunchedEffect(route.url, route.source) {
        model.recheckStoppedSaves()
        val current = watch
        val matchesRoute = current != null && (
            current.webpageUrl.equals(route.url, ignoreCase = true) ||
                (current.id.isNotBlank() && route.url.contains(current.id.substringAfter(':')))
            )
        if (!matchesRoute && !loading) {
            model.loadExternalVideo(url = route.url, source = route.source)
        }
    }

    var descriptionExpanded by remember(route.url) { mutableStateOf(false) }
    val watchBtnFocus = remember { FocusRequester() }
    val backFocus = remember { FocusRequester() }

    LaunchedEffect(route, watch != null) {
        delay(60)
        if (watch != null) {
            runCatching { watchBtnFocus.requestFocus() }.onFailure {
                runCatching { backFocus.requestFocus() }
            }
        } else {
            runCatching { backFocus.requestFocus() }
        }
    }

    val effectiveSource = watch?.source?.ifBlank { route.source } ?: route.source
    val accent = tvSourceAccentColor(effectiveSource)

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Top header strip: Back + source badge + Reload
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TvFocusButton(
                label = "Back",
                onClick = { model.navigateBack() },
                modifier = Modifier.focusRequester(backFocus),
            )
            if (effectiveSource.isNotBlank()) {
                TvBadge(
                    text = tvSourceDisplayLabel(effectiveSource).uppercase(Locale.ROOT),
                    color = accent,
                    background = accent.copy(alpha = 0.16f),
                )
            }
            Text(
                text = watch?.title?.ifBlank { route.fallbackTitle }?.ifBlank { "External Video" }
                    ?: route.fallbackTitle.ifBlank { "External Video" },
                color = TvInk,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TvFocusButton(
                label = "Reload",
                busy = loading,
                onClick = { model.loadExternalVideo(url = route.url, source = route.source) },
            )
        }

        when {
            loading && watch == null -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(color = TvAccent)
                        Text(
                            text = "Resolving ${route.fallbackTitle.ifBlank { "video" }}…",
                            color = TvDim,
                            fontSize = 15.sp,
                        )
                    }
                }
            }

            error != null && watch == null -> {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .tvPanel(RoundedCornerShape(20.dp))
                        .padding(28.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text("Could not load video", color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                        Text(error ?: "Failed to resolve external video stream.", color = TvDim, fontSize = 15.sp)
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            TvFocusButton(
                                label = "Retry",
                                primary = true,
                                onClick = { model.loadExternalVideo(url = route.url, source = route.source) },
                            )
                            TvFocusButton(
                                label = "Back",
                                onClick = { model.navigateBack() },
                            )
                        }
                    }
                }
            }

            watch != null -> {
                val data = watch ?: return@Column
                val targetUrl = data.webpageUrl.ifBlank { route.url }
                val cleanTitle = data.title.ifBlank { route.fallbackTitle }.ifBlank { "External Video" }
                val activeQualityId = selectedQuality?.takeIf { it.isNotBlank() }
                    ?: data.selectedQuality.ifBlank { data.qualities.firstOrNull()?.id.orEmpty() }
                val activeQualityOption = data.qualities.firstOrNull {
                    it.id.equals(activeQualityId, ignoreCase = true)
                } ?: data.qualities.firstOrNull()
                // The player and a tap on Save follow the same state (TvModel.discoverSaveState).
                val videoState = remember(data, targetUrl, cleanTitle, saves, entries) {
                    model.discoverSaveState(data, targetUrl, cleanTitle, audioOnly = false, saves, entries)
                }
                val audioState = remember(data, targetUrl, cleanTitle, saves, entries) {
                    model.discoverSaveState(data, targetUrl, cleanTitle, audioOnly = true, saves, entries)
                }
                val videoSaving = videoState == ExternalSaveState.Saving
                val audioSaving = audioState == ExternalSaveState.Saving
                val creatorSource = data.creator.source.ifBlank { data.source }
                val isCreatorFollowed = data.creator.followed || TvStateLogic.isCreatorFollowed(
                    creators = creators,
                    id = data.creator.id,
                    url = data.creator.url,
                    source = creatorSource,
                    name = data.creator.name,
                )
                val thumbUrl = remember(data.thumbnail, apiUrl) {
                    resolveLoopbackThumbUrl(apiUrl, data.thumbnail).orEmpty()
                }
                val videoDetailListState = rememberLazyListState()
                LaunchedEffect(route.url) {
                    delay(110)
                    runCatching { watchBtnFocus.requestFocus() }
                    videoDetailListState.scrollToItem(0)
                }

                LazyColumn(
                    state = videoDetailListState,
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                    contentPadding = PaddingValues(top = 2.dp, bottom = 28.dp),
                ) {
                    // Split 10-foot hero
                    item(key = "ext-hero") {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .tvPanel(RoundedCornerShape(22.dp))
                                .padding(22.dp),
                            horizontalArrangement = Arrangement.spacedBy(24.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            // Left: 16:9 focusable thumbnail preview
                            var previewFocused by remember { mutableStateOf(false) }
                            Box(
                                modifier = Modifier
                                    .width(380.dp)
                                    .aspectRatio(16f / 9f)
                                    .scale(if (previewFocused) 1.03f else 1f)
                                    .clip(RoundedCornerShape(16.dp))
                                    .tvClickable(
                                        onFocusChange = { previewFocused = it },
                                        onClick = {
                                            model.playExternalVideoStream(data, qualityId = activeQualityId)
                                        },
                                    ),
                            ) {
                                TvPosterImage(
                                    url = thumbUrl,
                                    fallbackTitle = cleanTitle,
                                    monogram = tvSourceDisplayLabel(data.source).take(2).uppercase(Locale.ROOT),
                                    seed = (data.id.ifBlank { targetUrl }).hashCode().toLong(),
                                    modifier = Modifier.fillMaxSize(),
                                )
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .background(
                                            Brush.verticalGradient(
                                                0f to TvBlack.copy(alpha = 0.28f),
                                                0.55f to Color.Transparent,
                                                1f to TvBlack.copy(alpha = 0.72f),
                                            ),
                                        ),
                                )
                                TvBadge(
                                    text = tvSourceDisplayLabel(data.source),
                                    color = accent,
                                    background = TvBlack.copy(alpha = 0.78f),
                                    modifier = Modifier
                                        .align(Alignment.TopStart)
                                        .padding(10.dp),
                                )
                                activeQualityOption?.let { q ->
                                    TvBadge(
                                        text = q.displayLabel,
                                        color = TvInk,
                                        background = TvBlack.copy(alpha = 0.78f),
                                        modifier = Modifier
                                            .align(Alignment.TopEnd)
                                            .padding(10.dp),
                                    )
                                }
                                val durText = when {
                                    data.isLive -> "LIVE"
                                    data.duration != null && data.duration > 0L -> clock(data.duration * 1000L)
                                    else -> null
                                }
                                durText?.let { lbl ->
                                    TvBadge(
                                        text = lbl,
                                        color = if (data.isLive) TvPearlInk else TvInk,
                                        background = if (data.isLive) TvDanger else TvBlack.copy(alpha = 0.84f),
                                        modifier = Modifier
                                            .align(Alignment.BottomEnd)
                                            .padding(10.dp),
                                    )
                                }
                                Box(
                                    modifier = Modifier
                                        .matchParentSize()
                                        .border(
                                            width = if (previewFocused) TvStrokeFocus else TvStrokeHairline,
                                            color = if (previewFocused) TvPearl else TvArtEdge,
                                            shape = RoundedCornerShape(16.dp),
                                        ),
                                )
                            }

                            // Right: title, creator + follow, actions, quality selector
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Text(
                                    text = cleanTitle,
                                    color = TvInk,
                                    fontSize = 26.sp,
                                    fontWeight = FontWeight.Bold,
                                    lineHeight = 32.sp,
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis,
                                )

                                val metaParts = buildList {
                                    add(tvSourceDisplayLabel(data.source))
                                    tvFormatViewCount(data.viewCount)?.let(::add)
                                    data.uploadDate.takeIf { it.isNotBlank() }?.let(::add)
                                    if (data.duration != null && data.duration > 0L) add(clock(data.duration * 1000L))
                                    if (data.subtitles.isNotEmpty()) add("CC")
                                }
                                Text(
                                    text = metaParts.joinToString(" · "),
                                    color = TvDim,
                                    fontSize = 14.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )

                                // Creator chip + Follow button + subscriber count
                                if (data.creator.displayName.isNotBlank()) {
                                    val canOpenChannel = data.creator.url.isNotBlank() || data.creator.id.isNotBlank()
                                    val avatarUrl = remember(data.creator.avatar, apiUrl) {
                                        resolveLoopbackThumbUrl(apiUrl, data.creator.avatar).orEmpty()
                                    }
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                    ) {
                                        TvFocusableCard(
                                            onClick = {
                                                if (canOpenChannel) {
                                                    model.openCreatorChannel(
                                                        url = data.creator.url,
                                                        source = creatorSource,
                                                        fallbackName = data.creator.displayName,
                                                        creatorId = data.creator.id,
                                                    )
                                                }
                                            },
                                            padding = 10.dp,
                                            shapeRadius = 14.dp,
                                            containerColor = TvSurface,
                                            modifier = Modifier.weight(1f, fill = false),
                                        ) {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                            ) {
                                                TvPosterImage(
                                                    url = avatarUrl,
                                                    fallbackTitle = data.creator.displayName,
                                                    monogram = data.creator.displayName.take(2).uppercase(Locale.ROOT),
                                                    seed = data.creator.displayName.hashCode().toLong(),
                                                    modifier = Modifier
                                                        .size(38.dp)
                                                        .clip(CircleShape),
                                                )
                                                Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                                    Text(
                                                        text = data.creator.displayName,
                                                        color = TvInk,
                                                        fontSize = 15.sp,
                                                        fontWeight = FontWeight.Bold,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                    val subInfo = listOfNotNull(
                                                        data.creator.subscriberText.takeIf { it.isNotBlank() },
                                                        data.creator.handle.takeIf { it.isNotBlank() },
                                                        if (canOpenChannel) "Open Channel" else null,
                                                    ).joinToString(" · ")
                                                    if (subInfo.isNotBlank()) {
                                                        Text(
                                                            text = subInfo,
                                                            color = TvDim,
                                                            fontSize = 12.sp,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                    }
                                                }
                                            }
                                        }

                                        if (data.creator.url.isNotBlank() || data.creator.id.isNotBlank()) {
                                            TvFocusButton(
                                                label = if (isCreatorFollowed) "Following" else "Follow",
                                                primary = !isCreatorFollowed,
                                                accent = if (isCreatorFollowed) TvAccent else TvInk,
                                                busy = followBusy,
                                                onClick = {
                                                    model.toggleFollowCreator(
                                                        source = creatorSource,
                                                        url = data.creator.url,
                                                        name = data.creator.displayName,
                                                        creatorId = data.creator.id,
                                                        currentlyFollowed = isCreatorFollowed,
                                                    )
                                                },
                                            )
                                        }
                                    }
                                }

                                // Action buttons: Watch Now, Save to PearTube, Save Audio
                                val isGuest = model.firstRunState.collectAsState().value.accountMode.isGuestLike
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    TvFocusButton(
                                        label = "Watch Now",
                                        primary = true,
                                        modifier = Modifier.focusRequester(watchBtnFocus),
                                        onClick = {
                                            model.playExternalVideoStream(data, qualityId = activeQualityId)
                                        },
                                    )
                                    if (!isGuest) {
                                        if (videoState == ExternalSaveState.Saved) {
                                            TvBadge(
                                                text = "In PearTube Library",
                                                color = TvAccent,
                                                background = TvAccentSoft,
                                            )
                                        } else {
                                            TvFocusButton(
                                                label = when (videoState) {
                                                    ExternalSaveState.Saving -> "Saving…"
                                                    ExternalSaveState.Stopped -> "Save stopped. Retry"
                                                    else -> "Save to PearTube"
                                                },
                                                busy = videoSaving,
                                                onClick = {
                                                    model.saveExternalVideo(
                                                        url = targetUrl,
                                                        title = cleanTitle,
                                                        audioOnly = false,
                                                        watch = data,
                                                    )
                                                },
                                            )
                                        }
                                        if (audioState == ExternalSaveState.Saved) {
                                            TvBadge(
                                                text = "Audio saved",
                                                color = TvAccent,
                                                background = TvAccentSoft,
                                            )
                                        } else {
                                            TvFocusButton(
                                                label = when (audioState) {
                                                    ExternalSaveState.Saving -> "Saving audio…"
                                                    ExternalSaveState.Stopped -> "Audio save stopped. Retry"
                                                    else -> "Save Audio"
                                                },
                                                busy = audioSaving || videoSaving,
                                                onClick = {
                                                    model.saveExternalVideo(
                                                        url = targetUrl,
                                                        title = cleanTitle,
                                                        audioOnly = true,
                                                        watch = data,
                                                    )
                                                },
                                            )
                                        }
                                    }
                                }
                                if (isGuest) {
                                    TvGuestChannelGate(onLinkTv = model::startLinkCandidate, containerColor = TvSurface)
                                }

                                // Quality selector chips
                                if (data.qualities.isNotEmpty()) {
                                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Text(
                                            text = "QUALITY",
                                            color = TvDim,
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.Bold,
                                            letterSpacing = 1.sp,
                                        )
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .horizontalScroll(rememberScrollState()),
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            data.qualities.forEach { option ->
                                                val isSel = option.id.equals(activeQualityId, ignoreCase = true)
                                                TvFilterChip(
                                                    label = option.displayLabel,
                                                    selected = isSel,
                                                    badgeDot = isSel,
                                                    onClick = {
                                                        model.selectExternalVideoQuality(option.id)
                                                        model.playExternalVideoStream(data, qualityId = option.id)
                                                    },
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Chapters horizontal focusable row
                    if (data.chapters.isNotEmpty()) {
                        item(key = "ext-chapters") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvSectionHeader(
                                    title = "Chapters (${data.chapters.size})",
                                    subtitle = "Select a chapter to start playback from that timestamp",
                                )
                                LazyRow(
                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    itemsIndexed(
                                        data.chapters,
                                        key = { idx, ch -> "ch_${idx}_${ch.startSec}_${ch.title}" },
                                    ) { _, chapter ->
                                        TvChapterCard(
                                            chapter = chapter,
                                            onClick = {
                                                model.playExternalVideoStream(
                                                    watch = data,
                                                    qualityId = activeQualityId,
                                                    startMs = chapter.startSec * 1000L,
                                                )
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Description card
                    if (data.description.isNotBlank()) {
                        item(key = "ext-description") {
                            TvFocusableCard(
                                onClick = { descriptionExpanded = !descriptionExpanded },
                                padding = 18.dp,
                                shapeRadius = 18.dp,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            text = "Description",
                                            color = TvInk,
                                            fontSize = 16.sp,
                                            fontWeight = FontWeight.Bold,
                                        )
                                        Text(
                                            text = if (descriptionExpanded) "Show less" else "Show more",
                                            color = TvAccent,
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                    Text(
                                        text = data.description,
                                        color = TvDim,
                                        fontSize = 14.sp,
                                        lineHeight = 21.sp,
                                        maxLines = if (descriptionExpanded) Int.MAX_VALUE else 4,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }

                    // Up Next / Related Videos horizontal focusable row
                    if (data.related.isNotEmpty()) {
                        item(key = "ext-related") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvSectionHeader(title = "Up Next (${data.related.size})")
                                LazyRow(
                                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                                ) {
                                    items(
                                        data.related,
                                        key = { "rel_${it.id}_${it.url}" },
                                    ) { relatedItem ->
                                        val canOpenRelChannel = relatedItem.creatorUrl.isNotBlank() ||
                                            relatedItem.creatorId.isNotBlank()
                                        Column(
                                            modifier = Modifier.width(290.dp),
                                            verticalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            TvExternalVideoCard(
                                                item = relatedItem,
                                                apiUrl = apiUrl,
                                                modifier = Modifier.fillMaxWidth(),
                                                onClick = {
                                                    model.openExternalVideo(
                                                        url = relatedItem.url,
                                                        source = relatedItem.source,
                                                        fallbackTitle = relatedItem.title,
                                                    )
                                                },
                                            )
                                            if (canOpenRelChannel) {
                                                TvInlineCreatorAction(
                                                    name = relatedItem.creatorName.ifBlank { "Open Channel" },
                                                    source = relatedItem.source.ifBlank { data.source },
                                                    onClick = {
                                                        model.openCreatorChannel(
                                                            url = relatedItem.creatorUrl,
                                                            source = relatedItem.source.ifBlank { data.source },
                                                            fallbackName = relatedItem.creatorName,
                                                            creatorId = relatedItem.creatorId,
                                                        )
                                                    },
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
        }
    }
}

@Composable
fun TvCreatorChannelScreen(model: TvModel, route: TvRoute.CreatorChannel) {
    val channel by model.creatorChannel.collectAsState()
    val loading by model.creatorChannelLoading.collectAsState()
    val error by model.creatorChannelError.collectAsState()
    val creators by model.discoverCreators.collectAsState()
    val followBusy by model.discoverFollowBusy.collectAsState()
    val apiUrl by model.apiUrl.collectAsState()

    LaunchedEffect(route.url, route.source, route.creatorId) {
        val current = channel
        val matchesRoute = current != null && (
            (route.creatorId.isNotBlank() && current.creator.id == route.creatorId) ||
                (route.url.isNotBlank() && current.creator.url.equals(route.url, ignoreCase = true))
            )
        if (!matchesRoute && !loading) {
            model.loadCreatorChannel(
                url = route.url,
                source = route.source,
                creatorId = route.creatorId,
            )
        }
    }

    val effectiveSource = channel?.creator?.source?.ifBlank { route.source } ?: route.source
    val accent = tvSourceAccentColor(effectiveSource)
    val primaryFocus = remember { FocusRequester() }
    val backFocus = remember { FocusRequester() }

    LaunchedEffect(route, channel != null) {
        delay(60)
        if (channel != null) {
            runCatching { primaryFocus.requestFocus() }.onFailure {
                runCatching { backFocus.requestFocus() }
            }
        } else {
            runCatching { backFocus.requestFocus() }
        }
    }

    Column(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Top header bar
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            TvFocusButton(
                label = "Back",
                onClick = { model.navigateBack() },
                modifier = Modifier.focusRequester(backFocus),
            )
            if (effectiveSource.isNotBlank()) {
                TvBadge(
                    text = tvSourceDisplayLabel(effectiveSource).uppercase(Locale.ROOT),
                    color = accent,
                    background = accent.copy(alpha = 0.16f),
                )
            }
            Text(
                text = channel?.creator?.displayName?.ifBlank { route.fallbackName }?.ifBlank { "Creator Channel" }
                    ?: route.fallbackName.ifBlank { "Creator Channel" },
                color = TvInk,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            TvFocusButton(
                label = "Reload",
                busy = loading,
                onClick = {
                    model.loadCreatorChannel(
                        url = route.url,
                        source = route.source,
                        creatorId = route.creatorId,
                    )
                },
            )
        }

        when {
            loading && channel == null -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        CircularProgressIndicator(color = TvAccent)
                        Text(
                            text = "Loading ${route.fallbackName.ifBlank { "channel" }}…",
                            color = TvDim,
                            fontSize = 15.sp,
                        )
                    }
                }
            }

            error != null && channel == null -> {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .tvPanel(RoundedCornerShape(20.dp))
                        .padding(28.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text("Could not load channel", color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.Bold)
                        Text(error ?: "Channel request failed.", color = TvDim, fontSize = 15.sp)
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            TvFocusButton(
                                label = "Retry",
                                primary = true,
                                onClick = {
                                    model.loadCreatorChannel(
                                        url = route.url,
                                        source = route.source,
                                        creatorId = route.creatorId,
                                    )
                                },
                            )
                            TvFocusButton(label = "Back", onClick = { model.navigateBack() })
                        }
                    }
                }
            }

            channel != null -> {
                val data = channel ?: return@Column
                val profile = data.creator
                val profileSource = profile.source.ifBlank { route.source }
                val profileName = profile.displayName.ifBlank { route.fallbackName }.ifBlank { "Creator" }
                val profileUrl = profile.url.ifBlank { route.url }
                val profileId = profile.id.ifBlank { route.creatorId }
                val isFollowed = profile.followed || TvStateLogic.isCreatorFollowed(
                    creators = creators,
                    id = profileId,
                    url = profileUrl,
                    source = profileSource,
                    name = profileName,
                )
                val avatarUrl = remember(profile.avatar, apiUrl) {
                    resolveLoopbackThumbUrl(apiUrl, profile.avatar).orEmpty()
                }
                val rows = remember(data.items) { data.items.chunked(3) }

                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                    contentPadding = PaddingValues(bottom = 28.dp),
                ) {
                    // Channel header card
                    item(key = "ch-header") {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .tvPanel(RoundedCornerShape(22.dp))
                                .padding(22.dp),
                            horizontalArrangement = Arrangement.spacedBy(20.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            TvPosterImage(
                                url = avatarUrl,
                                fallbackTitle = profileName,
                                monogram = profileName.take(2).uppercase(Locale.ROOT),
                                seed = (profileId.ifBlank { profileName }).hashCode().toLong(),
                                modifier = Modifier
                                    .size(96.dp)
                                    .clip(CircleShape),
                            )

                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Row(
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = profileName,
                                        color = TvInk,
                                        fontSize = 26.sp,
                                        fontWeight = FontWeight.Bold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (profileSource.isNotBlank()) {
                                        TvBadge(
                                            text = tvSourceDisplayLabel(profileSource),
                                            color = accent,
                                            background = accent.copy(alpha = 0.16f),
                                        )
                                    }
                                }
                                val subLine = listOfNotNull(
                                    profile.handle.takeIf { it.isNotBlank() },
                                    profile.subscriberText.takeIf { it.isNotBlank() },
                                ).joinToString(" · ")
                                if (subLine.isNotBlank()) {
                                    Text(
                                        text = subLine,
                                        color = TvDim,
                                        fontSize = 14.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                if (profile.description.isNotBlank()) {
                                    Text(
                                        text = profile.description,
                                        color = TvInk.copy(alpha = 0.85f),
                                        fontSize = 14.sp,
                                        lineHeight = 20.sp,
                                        maxLines = 3,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }

                            if (profileUrl.isNotBlank() || profileId.isNotBlank()) {
                                TvFocusButton(
                                    label = if (isFollowed) "Following" else "Follow",
                                    primary = !isFollowed,
                                    accent = if (isFollowed) TvAccent else TvInk,
                                    busy = followBusy,
                                    modifier = Modifier.focusRequester(primaryFocus),
                                    onClick = {
                                        model.toggleFollowCreator(
                                            source = profileSource,
                                            url = profileUrl,
                                            name = profileName,
                                            creatorId = profileId,
                                            currentlyFollowed = isFollowed,
                                        )
                                    },
                                )
                            }
                        }
                    }

                    if (data.errors.isNotEmpty() && data.items.isEmpty()) {
                        item(key = "ch-errors") {
                            TvBanner(text = data.errors.first().message, isError = true)
                        }
                    }

                    item(key = "ch-uploads-header") {
                        TvSectionHeader(
                            title = "Recent Uploads (${data.items.size})",
                        )
                    }

                    if (data.items.isEmpty()) {
                        item(key = "ch-empty") {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .tvPanel(RoundedCornerShape(16.dp))
                                    .padding(24.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = "No recent uploads available for this channel.",
                                    color = TvDim,
                                    fontSize = 15.sp,
                                )
                            }
                        }
                    } else {
                        itemsIndexed(
                            rows,
                            key = { idx, row -> "chu_${idx}_${row.firstOrNull()?.id}_${row.firstOrNull()?.url}" },
                        ) { _, row ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(16.dp),
                            ) {
                                row.forEach { item ->
                                    TvExternalVideoCard(
                                        item = item,
                                        apiUrl = apiUrl,
                                        modifier = Modifier.weight(1f),
                                        onClick = {
                                            model.openExternalVideo(
                                                url = item.url,
                                                source = item.source.ifBlank { profileSource },
                                                fallbackTitle = item.title,
                                            )
                                        },
                                    )
                                }
                                repeat(3 - row.size) {
                                    Spacer(Modifier.weight(1f))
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
fun TvExternalVideoCard(
    item: DiscoverItem,
    apiUrl: String?,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val thumbUrl = remember(item.thumbnail, apiUrl) {
        resolveLoopbackThumbUrl(apiUrl, item.thumbnail).orEmpty()
    }
    var focused by remember { mutableStateOf(false) }

    Column(
        modifier = modifier
            .scale(if (focused) 1.04f else 1f)
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            ),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(16f / 9f)
                .clip(RoundedCornerShape(12.dp)),
        ) {
            TvPosterImage(
                url = thumbUrl,
                fallbackTitle = item.title,
                monogram = tvSourceDisplayLabel(item.source).take(2).uppercase(Locale.ROOT),
                seed = (item.id.ifBlank { item.url }).hashCode().toLong(),
                modifier = Modifier.fillMaxSize(),
            )
            val dur = item.durationSec
            if (dur != null && dur > 0L) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(7.dp)
                        .clip(RoundedCornerShape(6.dp))
                        .background(TvBlack.copy(alpha = 0.82f))
                        .padding(horizontal = 6.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = clock(dur * 1000L),
                        color = TvInk,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
            Box(
                modifier = Modifier
                    .matchParentSize()
                    .border(
                        width = if (focused) TvStrokeFocus else TvStrokeHairline,
                        color = if (focused) TvPearl else TvArtEdge,
                        shape = RoundedCornerShape(12.dp),
                    ),
            )
        }
        Text(
            text = item.title.ifBlank { "Untitled Video" },
            color = if (focused) TvWhite else TvInk.copy(alpha = 0.92f),
            fontSize = 14.sp,
            fontWeight = if (focused) FontWeight.Bold else FontWeight.SemiBold,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            lineHeight = 18.sp,
        )
        val meta = listOfNotNull(
            item.creatorName.takeIf { it.isNotBlank() },
            tvSourceDisplayLabel(item.source).takeIf { it.isNotBlank() },
            tvFormatRelativeTime(item.publishedAt).takeIf { it.isNotBlank() },
        ).joinToString(" · ")
        Text(
            text = meta,
            color = TvDim,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
fun TvCreatorChannelCard(
    creator: DiscoverCreator,
    apiUrl: String?,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val avatarUrl = remember(creator.avatar, apiUrl) {
        resolveLoopbackThumbUrl(apiUrl, creator.avatar).orEmpty()
    }
    val accent = tvSourceAccentColor(creator.source)
    var focused by remember { mutableStateOf(false) }

    Row(
        modifier = modifier
            .width(280.dp)
            .scale(if (focused) 1.04f else 1f)
            .tvPanel(RoundedCornerShape(16.dp))
            .border(
                width = if (focused) TvStrokeFocus else 0.dp,
                color = if (focused) TvPearl else Color.Transparent,
                shape = RoundedCornerShape(16.dp),
            )
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TvPosterImage(
            url = avatarUrl,
            fallbackTitle = creator.displayName,
            monogram = creator.displayName.take(2).uppercase(Locale.ROOT),
            seed = (creator.id.ifBlank { creator.displayName }).hashCode().toLong(),
            modifier = Modifier
                .size(52.dp)
                .clip(CircleShape),
        )
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = creator.displayName,
                color = if (focused) TvWhite else TvInk,
                fontSize = 15.sp,
                fontWeight = FontWeight.Bold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (creator.handle.isNotBlank() && !creator.handle.equals(creator.displayName, ignoreCase = true)) {
                Text(
                    text = creator.handle,
                    color = TvDim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TvBadge(
                    text = tvSourceDisplayLabel(creator.source),
                    color = accent,
                    background = accent.copy(alpha = 0.16f),
                )
                TvBadge(
                    text = if (creator.followed) "Following" else "Channel",
                    color = if (creator.followed) TvAccent else TvDim,
                    background = if (creator.followed) TvAccentSoft else TvSurface,
                )
            }
        }
    }
}

@Composable
fun TvDirectVideoUrlCard(
    match: TvStateLogic.DirectExternalVideoUrlMatch,
    onWatch: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val accent = tvSourceAccentColor(match.source)
    val sourceLabel = tvSourceDisplayLabel(match.source)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .tvPanel(RoundedCornerShape(16.dp))
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TvBadge(
                    text = sourceLabel.uppercase(Locale.ROOT),
                    color = accent,
                    background = accent.copy(alpha = 0.18f),
                )
                Text(
                    text = "Direct $sourceLabel video link detected",
                    color = TvInk,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Text(
                text = match.url,
                color = TvDim,
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TvFocusButton(
            label = "Watch video",
            primary = true,
            onClick = onWatch,
        )
    }
}

@Composable
private fun TvInlineCreatorAction(
    name: String,
    source: String,
    onClick: () -> Unit,
) {
    val accent = tvSourceAccentColor(source)
    var focused by remember { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .scale(if (focused) 1.03f else 1f)
            .tvPanel(RoundedCornerShape(12.dp))
            .border(
                width = if (focused) TvStrokeFocus else 0.dp,
                color = if (focused) TvPearl else Color.Transparent,
                shape = RoundedCornerShape(12.dp),
            )
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(accent),
        )
        Text(
            text = name,
            color = if (focused) TvWhite else TvInk,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        TvBadge(
            text = "Channel",
            color = if (focused) TvAccent else TvDim,
            background = if (focused) TvAccentSoft else TvSurface,
        )
    }
}

@Composable
private fun TvCreatorChip(
    creator: DiscoverCreator,
    apiUrl: String?,
    onClick: () -> Unit,
) {
    val avatarUrl = remember(creator.avatar, apiUrl) {
        resolveLoopbackThumbUrl(apiUrl, creator.avatar).orEmpty()
    }
    val accent = tvSourceAccentColor(creator.source)
    var focused by remember { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .scale(if (focused) 1.05f else 1f)
            .clip(RoundedCornerShape(999.dp))
            .background(if (focused) TvPearl else TvCardElevated.copy(alpha = 0.88f))
            .border(
                width = if (focused) TvStrokeFocus else 0.dp,
                color = if (focused) TvWhite else Color.Transparent,
                shape = RoundedCornerShape(999.dp),
            )
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(start = 8.dp, end = 14.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TvPosterImage(
            url = avatarUrl,
            fallbackTitle = creator.displayName,
            monogram = creator.displayName.take(2).uppercase(Locale.ROOT),
            seed = creator.displayName.hashCode().toLong(),
            modifier = Modifier
                .size(28.dp)
                .clip(CircleShape),
        )
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(accent),
        )
        Text(
            text = creator.displayName,
            color = if (focused) TvPearlInk else TvInk,
            fontSize = 13.5.sp,
            fontWeight = if (focused) FontWeight.Bold else FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = "Channel",
            color = if (focused) TvPearlInk.copy(alpha = 0.72f) else TvMuted,
            fontSize = 11.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun TvChapterCard(
    chapter: VideoChapter,
    onClick: () -> Unit,
) {
    TvFocusableCard(
        onClick = onClick,
        padding = 12.dp,
        shapeRadius = 14.dp,
        modifier = Modifier.width(220.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            TvBadge(
                text = clock(chapter.startSec * 1000L),
                color = TvAccent,
                background = TvAccentSoft,
            )
            Text(
                text = chapter.title.ifBlank { "Chapter" },
                color = TvInk,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                lineHeight = 18.sp,
            )
        }
    }
}
