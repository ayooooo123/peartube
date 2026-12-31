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
import androidx.compose.ui.unit.Dp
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

private val TV_VIDEO_SOURCES = listOf("" to "All", "youtube" to "YouTube", "rumble" to "Rumble", "odysee" to "Odysee", "peertube" to "PeerTube")
private val TV_VIDEO_TOPICS = listOf("" to "Following", "Tech" to "Tech", "Science" to "Science", "Documentaries" to "Documentaries", "Podcasts" to "Podcasts", "Gaming" to "Gaming")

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
    val mins = (System.currentTimeMillis() - publishedAtMs).coerceAtLeast(0L) / 60_000L
    val hours = mins / 60L
    val days = hours / 24L
    return when {
        days >= 365L -> "${days / 365L}y ago"
        days >= 30L -> "${days / 30L}mo ago"
        days >= 1L -> "${days}d ago"
        hours >= 1L -> "${hours}h ago"
        mins >= 1L -> "${mins}m ago"
        else -> "Just now"
    }
}

@Composable
private fun TvExternalLoadingBox(message: String) {
    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            CircularProgressIndicator(color = TvAccent)
            Text(message, color = TvDim, fontSize = 15.sp)
        }
    }
}

@Composable
private fun TvExternalErrorPanel(title: String, message: String, onRetry: () -> Unit, onBack: () -> Unit) {
    Box(Modifier.fillMaxSize().tvPanel(RoundedCornerShape(20.dp)).padding(28.dp), contentAlignment = Alignment.Center) {
        Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(title, color = TvInk, fontSize = 22.sp, fontWeight = FontWeight.Bold)
            Text(message, color = TvDim, fontSize = 15.sp)
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                TvFocusButton("Retry", primary = true, onClick = onRetry)
                TvFocusButton("Back", onClick = onBack)
            }
        }
    }
}

@Composable
private fun TvCreatorAvatar(avatar: String, name: String, seed: Long, size: Dp, apiUrl: String?) {
    val avatarUrl = remember(avatar, apiUrl) { resolveLoopbackThumbUrl(apiUrl, avatar).orEmpty() }
    TvPosterImage(
        url = avatarUrl,
        fallbackTitle = name,
        monogram = name.take(2).uppercase(Locale.ROOT),
        seed = seed,
        modifier = Modifier.size(size).clip(CircleShape),
    )
}

@Composable
private fun TvExternalRouteFocus(route: Any, loaded: Boolean, primaryFocus: FocusRequester, backFocus: FocusRequester) {
    LaunchedEffect(route, loaded) {
        delay(60)
        if (!loaded || !primaryFocus.tryRequestFocus()) {
            backFocus.tryRequestFocus()
        }
    }
}

@Composable
private fun TvFollowCreatorButton(
    followed: Boolean,
    busy: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    TvFocusButton(
        label = if (followed) "Following" else "Follow",
        primary = !followed,
        accent = if (followed) TvAccent else TvInk,
        busy = busy,
        modifier = modifier,
        onClick = onClick,
    )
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

    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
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
            TvFocusButton("Reload", onClick = { model.refreshDiscoverVideos(forceRefresh = true) }, busy = busy)
        }

        Row(
            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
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

        if (creators.isNotEmpty()) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("Following", color = TvDim, fontSize = 12.sp, fontWeight = FontWeight.Bold)
                LazyRow(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    items(creators, key = { "fc_${it.source}_${it.id}_${it.url}" }) { creator ->
                        TvCreatorChip(creator, apiUrl) {
                            model.openCreatorChannel(creator.url, creator.source, creator.displayName, creator.id)
                        }
                    }
                }
            }
        }

        error?.let { TvBanner(text = it, isError = true) }

        when {
            busy && items.isEmpty() && browseCreators.isEmpty() ->
                TvExternalLoadingBox(if (activeTopic.isBlank()) "Loading followed creators…" else "Browsing $activeTopic…")

            items.isEmpty() && browseCreators.isEmpty() -> {
                Box(
                    Modifier.fillMaxWidth().weight(1f).tvPanel(RoundedCornerShape(18.dp)).padding(24.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        val noCreators = activeTopic.isBlank() && creators.isEmpty()
                        Text(if (noCreators) "No followed creators yet" else "No videos found", color = TvInk, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                        Text(
                            if (noCreators) "Pick a topic below to explore YouTube, Rumble, Odysee & PeerTube and follow creators."
                            else "Try another source filter or topic, or reload the feed.",
                            color = TvDim,
                            fontSize = 14.sp,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            if (activeTopic.isBlank()) {
                                TvFocusButton("Explore Tech", primary = true, onClick = { model.browseDiscoverVideoTopic("Tech") })
                                TvFocusButton("Documentaries", onClick = { model.browseDiscoverVideoTopic("Documentaries") })
                                TvFocusButton("Science", onClick = { model.browseDiscoverVideoTopic("Science") })
                            } else {
                                TvFocusButton("Reload", primary = true, onClick = { model.refreshDiscoverVideos(forceRefresh = true) })
                                TvFocusButton("All Sources", onClick = { model.setDiscoverVideoSource("") })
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
                                TvSectionHeader("Channels (${browseCreators.size})", "Select a channel to browse uploads and follow")
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                                    items(browseCreators, key = { "bc_${it.source}_${it.id}_${it.url}" }) { creator ->
                                        TvCreatorChannelCard(creator, apiUrl) {
                                            model.openCreatorChannel(creator.url, creator.source, creator.displayName, creator.id)
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if (browseCreators.isNotEmpty() && items.isNotEmpty()) {
                        item(key = "disc-videos-heading") { TvSectionHeader("Videos (${items.size})") }
                    }
                    itemsIndexed(rows, key = { idx, row -> "vid_${idx}_${row.firstOrNull()?.id}_${row.firstOrNull()?.url}" }) { _, row ->
                        TvExternalVideoGridRow(row, apiUrl, model)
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
    TvExternalRouteFocus(route, watch != null, watchBtnFocus, backFocus)

    val effectiveSource = watch?.source?.ifBlank { route.source } ?: route.source
    val accent = tvSourceAccentColor(effectiveSource)

    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        TvExternalHeaderBar(
            source = effectiveSource,
            title = watch?.title?.ifBlank { route.fallbackTitle }?.ifBlank { "External Video" }
                ?: route.fallbackTitle.ifBlank { "External Video" },
            loading = loading,
            backFocus = backFocus,
            onBack = { model.navigateBack() },
            onReload = { model.loadExternalVideo(url = route.url, source = route.source) },
        )

        when {
            loading && watch == null -> TvExternalLoadingBox("Resolving ${route.fallbackTitle.ifBlank { "video" }}…")
            error != null && watch == null -> TvExternalErrorPanel(
                title = "Could not load video",
                message = error ?: "Failed to resolve external video stream.",
                onRetry = { model.loadExternalVideo(url = route.url, source = route.source) },
                onBack = { model.navigateBack() },
            )
            watch != null -> {
                val data = watch ?: return@Column
                val targetUrl = data.webpageUrl.ifBlank { route.url }
                val cleanTitle = data.title.ifBlank { route.fallbackTitle }.ifBlank { "External Video" }
                val activeQualityId = selectedQuality?.takeIf { it.isNotBlank() }
                    ?: data.selectedQuality.ifBlank { data.qualities.firstOrNull()?.id.orEmpty() }
                val activeQualityOption = data.qualities.firstOrNull { it.id.equals(activeQualityId, ignoreCase = true) }
                    ?: data.qualities.firstOrNull()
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
                    creators,
                    data.creator.id,
                    data.creator.url,
                    creatorSource,
                    data.creator.name,
                )
                val thumbUrl = remember(data.thumbnail, apiUrl) { resolveLoopbackThumbUrl(apiUrl, data.thumbnail).orEmpty() }
                val videoDetailListState = rememberLazyListState()
                LaunchedEffect(route.url) {
                    delay(110)
                    watchBtnFocus.tryRequestFocus()
                    videoDetailListState.scrollToItem(0)
                }

                LazyColumn(
                    state = videoDetailListState,
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                    contentPadding = PaddingValues(top = 2.dp, bottom = 28.dp),
                ) {
                    item(key = "ext-hero") {
                        Row(
                            Modifier.fillMaxWidth().tvPanel(RoundedCornerShape(22.dp)).padding(22.dp),
                            horizontalArrangement = Arrangement.spacedBy(24.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            var previewFocused by remember { mutableStateOf(false) }
                            Box(
                                modifier = Modifier
                                    .width(380.dp)
                                    .aspectRatio(16f / 9f)
                                    .scale(if (previewFocused) 1.03f else 1f)
                                    .clip(RoundedCornerShape(16.dp))
                                    .tvClickable(
                                        onFocusChange = { previewFocused = it },
                                        onClick = { model.playExternalVideoStream(data, qualityId = activeQualityId) },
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
                                    Modifier.fillMaxSize().background(
                                        Brush.verticalGradient(0f to TvBlack.copy(alpha = 0.28f), 0.55f to Color.Transparent, 1f to TvBlack.copy(alpha = 0.72f)),
                                    ),
                                )
                                TvBadge(tvSourceDisplayLabel(data.source), accent, TvBlack.copy(alpha = 0.78f), Modifier.align(Alignment.TopStart).padding(10.dp))
                                activeQualityOption?.let {
                                    TvBadge(it.displayLabel, TvInk, TvBlack.copy(alpha = 0.78f), Modifier.align(Alignment.TopEnd).padding(10.dp))
                                }
                                val durText = when {
                                    data.isLive -> "LIVE"
                                    data.duration != null && data.duration > 0L -> clock(data.duration * 1000L)
                                    else -> null
                                }
                                durText?.let {
                                    TvBadge(it, if (data.isLive) TvPearlInk else TvInk, if (data.isLive) TvDanger else TvBlack.copy(alpha = 0.84f), Modifier.align(Alignment.BottomEnd).padding(10.dp))
                                }
                                Box(
                                    Modifier.matchParentSize().border(
                                        if (previewFocused) TvStrokeFocus else TvStrokeHairline,
                                        if (previewFocused) TvPearl else TvArtEdge,
                                        RoundedCornerShape(16.dp),
                                    ),
                                )
                            }

                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                Text(cleanTitle, color = TvInk, fontSize = 26.sp, fontWeight = FontWeight.Bold, lineHeight = 32.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
                                val metaParts = buildList {
                                    add(tvSourceDisplayLabel(data.source))
                                    tvFormatViewCount(data.viewCount)?.let(::add)
                                    data.uploadDate.takeIf { it.isNotBlank() }?.let(::add)
                                    if (data.duration != null && data.duration > 0L) add(clock(data.duration * 1000L))
                                    if (data.subtitles.isNotEmpty()) add("CC")
                                }
                                Text(metaParts.joinToString(" · "), color = TvDim, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)

                                if (data.creator.displayName.isNotBlank()) {
                                    val canOpenChannel = data.creator.url.isNotBlank() || data.creator.id.isNotBlank()
                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                        TvFocusableCard(
                                            onClick = {
                                                if (canOpenChannel) {
                                                    model.openCreatorChannel(data.creator.url, creatorSource, data.creator.displayName, data.creator.id)
                                                }
                                            },
                                            padding = 10.dp,
                                            shapeRadius = 14.dp,
                                            containerColor = TvSurface,
                                            modifier = Modifier.weight(1f, fill = false),
                                        ) {
                                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                                TvCreatorAvatar(data.creator.avatar, data.creator.displayName, data.creator.displayName.hashCode().toLong(), 38.dp, apiUrl)
                                                Column(verticalArrangement = Arrangement.spacedBy(1.dp)) {
                                                    Text(data.creator.displayName, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    val subInfo = listOfNotNull(
                                                        data.creator.subscriberText.takeIf { it.isNotBlank() },
                                                        data.creator.handle.takeIf { it.isNotBlank() },
                                                        if (canOpenChannel) "Open Channel" else null,
                                                    ).joinToString(" · ")
                                                    if (subInfo.isNotBlank()) {
                                                        Text(subInfo, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                    }
                                                }
                                            }
                                        }
                                        if (canOpenChannel) {
                                            TvFollowCreatorButton(isCreatorFollowed, followBusy) {
                                                model.toggleFollowCreator(creatorSource, data.creator.url, data.creator.displayName, data.creator.id, isCreatorFollowed)
                                            }
                                        }
                                    }
                                }

                                val isGuest = model.firstRunState.collectAsState().value.accountMode.isGuestLike
                                Row(
                                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    TvFocusButton(
                                        label = "Watch Now",
                                        primary = true,
                                        modifier = Modifier.focusRequester(watchBtnFocus),
                                        onClick = { model.playExternalVideoStream(data, qualityId = activeQualityId) },
                                    )
                                    if (!isGuest) {
                                        if (videoState == ExternalSaveState.Saved) {
                                            TvBadge("In PearTube Library", TvAccent, TvAccentSoft)
                                        } else {
                                            TvFocusButton(
                                                label = if (videoSaving) "Saving…" else "Save to PearTube",
                                                busy = videoSaving,
                                                onClick = { model.saveExternalVideo(targetUrl, cleanTitle, audioOnly = false, watch = data) },
                                            )
                                        }
                                        if (audioState == ExternalSaveState.Saved) {
                                            TvBadge("Audio saved", TvAccent, TvAccentSoft)
                                        } else {
                                            TvFocusButton(
                                                label = if (audioSaving) "Saving audio…" else "Save Audio",
                                                busy = audioSaving || videoSaving,
                                                onClick = { model.saveExternalVideo(targetUrl, cleanTitle, audioOnly = true, watch = data) },
                                            )
                                        }
                                    }
                                }
                                if (isGuest) {
                                    TvGuestChannelGate(onLinkTv = model::startLinkCandidate, containerColor = TvSurface)
                                }

                                if (data.qualities.isNotEmpty()) {
                                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Text("QUALITY", color = TvDim, fontSize = 11.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.sp)
                                        Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            data.qualities.forEach { option ->
                                                val isSel = option.id.equals(activeQualityId, ignoreCase = true)
                                                TvFilterChip(option.displayLabel, selected = isSel, badgeDot = isSel, onClick = {
                                                    model.selectExternalVideoQuality(option.id)
                                                    model.playExternalVideoStream(data, qualityId = option.id)
                                                })
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (data.chapters.isNotEmpty()) {
                        item(key = "ext-chapters") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvSectionHeader("Chapters (${data.chapters.size})", "Select a chapter to start playback from that timestamp")
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                    itemsIndexed(data.chapters, key = { idx, ch -> "ch_${idx}_${ch.startSec}_${ch.title}" }) { _, chapter ->
                                        TvChapterCard(chapter) {
                                            model.playExternalVideoStream(data, qualityId = activeQualityId, startMs = chapter.startSec * 1000L)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (data.description.isNotBlank()) {
                        item(key = "ext-description") {
                            TvFocusableCard(onClick = { descriptionExpanded = !descriptionExpanded }, padding = 18.dp, shapeRadius = 18.dp, modifier = Modifier.fillMaxWidth()) {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Text("Description", color = TvInk, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                                        Text(if (descriptionExpanded) "Show less" else "Show more", color = TvAccent, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                                    }
                                    Text(
                                        data.description,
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

                    if (data.related.isNotEmpty()) {
                        item(key = "ext-related") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                TvSectionHeader("Up Next (${data.related.size})")
                                LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp)) {
                                    items(data.related, key = { "rel_${it.id}_${it.url}" }) { relatedItem ->
                                        val canOpenRelChannel = relatedItem.creatorUrl.isNotBlank() || relatedItem.creatorId.isNotBlank()
                                        Column(Modifier.width(290.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            TvExternalVideoCard(relatedItem, apiUrl, Modifier.fillMaxWidth()) {
                                                model.openExternalVideo(relatedItem.url, relatedItem.source, relatedItem.title)
                                            }
                                            if (canOpenRelChannel) {
                                                val relSource = relatedItem.source.ifBlank { data.source }
                                                TvInlineCreatorAction(relatedItem.creatorName.ifBlank { "Open Channel" }, relSource) {
                                                    model.openCreatorChannel(relatedItem.creatorUrl, relSource, relatedItem.creatorName, relatedItem.creatorId)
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
            model.loadCreatorChannel(route.url, route.source, route.creatorId)
        }
    }

    val effectiveSource = channel?.creator?.source?.ifBlank { route.source } ?: route.source
    val accent = tvSourceAccentColor(effectiveSource)
    val primaryFocus = remember { FocusRequester() }
    val backFocus = remember { FocusRequester() }
    TvExternalRouteFocus(route, channel != null, primaryFocus, backFocus)

    Column(modifier = Modifier.fillMaxSize(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
        TvExternalHeaderBar(
            source = effectiveSource,
            title = channel?.creator?.displayName?.ifBlank { route.fallbackName }?.ifBlank { "Creator Channel" }
                ?: route.fallbackName.ifBlank { "Creator Channel" },
            loading = loading,
            backFocus = backFocus,
            onBack = { model.navigateBack() },
            onReload = { model.loadCreatorChannel(route.url, route.source, route.creatorId) },
        )

        when {
            loading && channel == null -> TvExternalLoadingBox("Loading ${route.fallbackName.ifBlank { "channel" }}…")
            error != null && channel == null -> TvExternalErrorPanel(
                title = "Could not load channel",
                message = error ?: "Channel request failed.",
                onRetry = { model.loadCreatorChannel(route.url, route.source, route.creatorId) },
                onBack = { model.navigateBack() },
            )
            channel != null -> {
                val data = channel ?: return@Column
                val profile = data.creator
                val profileSource = profile.source.ifBlank { route.source }
                val profileName = profile.displayName.ifBlank { route.fallbackName }.ifBlank { "Creator" }
                val profileUrl = profile.url.ifBlank { route.url }
                val profileId = profile.id.ifBlank { route.creatorId }
                val isFollowed = profile.followed || TvStateLogic.isCreatorFollowed(creators, profileId, profileUrl, profileSource, profileName)
                val rows = remember(data.items) { data.items.chunked(3) }

                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    verticalArrangement = Arrangement.spacedBy(18.dp),
                    contentPadding = PaddingValues(bottom = 28.dp),
                ) {
                    item(key = "ch-header") {
                        Row(
                            Modifier.fillMaxWidth().tvPanel(RoundedCornerShape(22.dp)).padding(22.dp),
                            horizontalArrangement = Arrangement.spacedBy(20.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            TvCreatorAvatar(profile.avatar, profileName, (profileId.ifBlank { profileName }).hashCode().toLong(), 96.dp, apiUrl)
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
                                    Text(profileName, color = TvInk, fontSize = 26.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    if (profileSource.isNotBlank()) {
                                        TvBadge(tvSourceDisplayLabel(profileSource), accent, accent.copy(alpha = 0.16f))
                                    }
                                }
                                val subLine = listOfNotNull(
                                    profile.handle.takeIf { it.isNotBlank() },
                                    profile.subscriberText.takeIf { it.isNotBlank() },
                                ).joinToString(" · ")
                                if (subLine.isNotBlank()) {
                                    Text(subLine, color = TvDim, fontSize = 14.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                if (profile.description.isNotBlank()) {
                                    Text(profile.description, color = TvInk.copy(alpha = 0.85f), fontSize = 14.sp, lineHeight = 20.sp, maxLines = 3, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            if (profileUrl.isNotBlank() || profileId.isNotBlank()) {
                                TvFollowCreatorButton(isFollowed, followBusy, Modifier.focusRequester(primaryFocus)) {
                                    model.toggleFollowCreator(profileSource, profileUrl, profileName, profileId, isFollowed)
                                }
                            }
                        }
                    }

                    if (data.errors.isNotEmpty() && data.items.isEmpty()) {
                        item(key = "ch-errors") { TvBanner(text = data.errors.first().message, isError = true) }
                    }

                    item(key = "ch-uploads-header") { TvSectionHeader("Recent Uploads (${data.items.size})") }

                    if (data.items.isEmpty()) {
                        item(key = "ch-empty") {
                            Box(Modifier.fillMaxWidth().tvPanel(RoundedCornerShape(16.dp)).padding(24.dp), contentAlignment = Alignment.Center) {
                                Text("No recent uploads available for this channel.", color = TvDim, fontSize = 15.sp)
                            }
                        }
                    } else {
                        itemsIndexed(rows, key = { idx, row -> "chu_${idx}_${row.firstOrNull()?.id}_${row.firstOrNull()?.url}" }) { _, row ->
                            TvExternalVideoGridRow(row, apiUrl, model, fallbackSource = profileSource)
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
    val thumbUrl = remember(item.thumbnail, apiUrl) { resolveLoopbackThumbUrl(apiUrl, item.thumbnail).orEmpty() }
    var focused by remember { mutableStateOf(false) }

    Column(
        modifier = modifier.scale(if (focused) 1.04f else 1f).tvClickable(onFocusChange = { focused = it }, onClick = onClick),
        verticalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(Modifier.fillMaxWidth().aspectRatio(16f / 9f).clip(RoundedCornerShape(12.dp))) {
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
                    Modifier.align(Alignment.BottomEnd).padding(7.dp).clip(RoundedCornerShape(6.dp))
                        .background(TvBlack.copy(alpha = 0.82f)).padding(horizontal = 6.dp, vertical = 2.dp),
                ) {
                    Text(clock(dur * 1000L), color = TvInk, fontSize = 11.sp, fontWeight = FontWeight.SemiBold)
                }
            }
            Box(
                Modifier.matchParentSize().border(
                    if (focused) TvStrokeFocus else TvStrokeHairline,
                    if (focused) TvPearl else TvArtEdge,
                    RoundedCornerShape(12.dp),
                ),
            )
        }
        Text(
            item.title.ifBlank { "Untitled Video" },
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
        Text(meta, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
fun TvCreatorChannelCard(
    creator: DiscoverCreator,
    apiUrl: String?,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val accent = tvSourceAccentColor(creator.source)
    var focused by remember { mutableStateOf(false) }

    Row(
        modifier = modifier
            .width(280.dp)
            .scale(if (focused) 1.04f else 1f)
            .tvPanel(RoundedCornerShape(16.dp))
            .border(if (focused) TvStrokeFocus else 0.dp, if (focused) TvPearl else Color.Transparent, RoundedCornerShape(16.dp))
            .tvClickable(onFocusChange = { focused = it }, onClick = onClick)
            .padding(14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        TvCreatorAvatar(creator.avatar, creator.displayName, (creator.id.ifBlank { creator.displayName }).hashCode().toLong(), 52.dp, apiUrl)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(creator.displayName, color = if (focused) TvWhite else TvInk, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            if (creator.handle.isNotBlank() && !creator.handle.equals(creator.displayName, ignoreCase = true)) {
                Text(creator.handle, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                TvBadge(tvSourceDisplayLabel(creator.source), accent, accent.copy(alpha = 0.16f))
                TvBadge(if (creator.followed) "Following" else "Channel", if (creator.followed) TvAccent else TvDim, if (creator.followed) TvAccentSoft else TvSurface)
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
        modifier = modifier.fillMaxWidth().tvPanel(RoundedCornerShape(16.dp)).padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                TvBadge(sourceLabel.uppercase(Locale.ROOT), accent, accent.copy(alpha = 0.18f))
                Text("$sourceLabel video link", color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text(match.url, color = TvDim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        TvFocusButton("Watch video", primary = true, onClick = onWatch)
    }
}

@Composable
private fun TvInlineCreatorAction(name: String, source: String, onClick: () -> Unit) {
    val accent = tvSourceAccentColor(source)
    var focused by remember { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .scale(if (focused) 1.03f else 1f)
            .tvPanel(RoundedCornerShape(12.dp))
            .border(if (focused) TvStrokeFocus else 0.dp, if (focused) TvPearl else Color.Transparent, RoundedCornerShape(12.dp))
            .tvClickable(onFocusChange = { focused = it }, onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(accent))
        Text(name, color = if (focused) TvWhite else TvInk, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        TvBadge("Channel", if (focused) TvAccent else TvDim, if (focused) TvAccentSoft else TvSurface)
    }
}

@Composable
private fun TvCreatorChip(creator: DiscoverCreator, apiUrl: String?, onClick: () -> Unit) {
    val accent = tvSourceAccentColor(creator.source)
    var focused by remember { mutableStateOf(false) }

    Row(
        modifier = Modifier
            .scale(if (focused) 1.05f else 1f)
            .clip(RoundedCornerShape(999.dp))
            .background(if (focused) TvPearl else TvCardElevated.copy(alpha = 0.88f))
            .border(if (focused) TvStrokeFocus else 0.dp, if (focused) TvWhite else Color.Transparent, RoundedCornerShape(999.dp))
            .tvClickable(onFocusChange = { focused = it }, onClick = onClick)
            .padding(start = 8.dp, end = 14.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TvCreatorAvatar(creator.avatar, creator.displayName, creator.displayName.hashCode().toLong(), 28.dp, apiUrl)
        Box(Modifier.size(7.dp).clip(CircleShape).background(accent))
        Text(creator.displayName, color = if (focused) TvPearlInk else TvInk, fontSize = 13.5.sp, fontWeight = if (focused) FontWeight.Bold else FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text("Channel", color = if (focused) TvPearlInk.copy(alpha = 0.72f) else TvMuted, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold, maxLines = 1)
    }
}

@Composable
private fun TvExternalHeaderBar(
    source: String,
    title: String,
    loading: Boolean,
    backFocus: FocusRequester,
    onBack: () -> Unit,
    onReload: () -> Unit,
) {
    val accent = tvSourceAccentColor(source)
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        TvFocusButton("Back", onClick = onBack, modifier = Modifier.focusRequester(backFocus))
        if (source.isNotBlank()) {
            TvBadge(tvSourceDisplayLabel(source).uppercase(Locale.ROOT), accent, accent.copy(alpha = 0.16f))
        }
        Text(title, color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
        TvFocusButton("Reload", busy = loading, onClick = onReload)
    }
}

@Composable
private fun TvExternalVideoGridRow(
    row: List<DiscoverItem>,
    apiUrl: String?,
    model: TvModel,
    fallbackSource: String = "",
) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        row.forEach { item ->
            TvExternalVideoCard(item, apiUrl, Modifier.weight(1f)) {
                model.openExternalVideo(
                    url = item.url,
                    source = if (fallbackSource.isNotEmpty()) item.source.ifBlank { fallbackSource } else item.source,
                    fallbackTitle = item.title,
                )
            }
        }
        repeat(3 - row.size) { Spacer(Modifier.weight(1f)) }
    }
}

@Composable
private fun TvChapterCard(chapter: VideoChapter, onClick: () -> Unit) {
    TvFocusableCard(onClick = onClick, padding = 12.dp, shapeRadius = 14.dp, modifier = Modifier.width(220.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            TvBadge(clock(chapter.startSec * 1000L), TvAccent, TvAccentSoft)
            Text(chapter.title.ifBlank { "Chapter" }, color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis, lineHeight = 18.sp)
        }
    }
}
