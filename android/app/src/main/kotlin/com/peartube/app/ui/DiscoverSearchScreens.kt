package com.peartube.app.ui

import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.CINEMA_GENRES
import com.peartube.app.ERROR_BANNER_AUTO_DISMISS_MS
import com.peartube.app.CatalogBrowseItem
import com.peartube.app.CatalogEpisode
import com.peartube.app.CatalogTitleDetail
import com.peartube.app.CinemaDiscoverItem
import com.peartube.app.CinemaTitleMeta
import com.peartube.app.LibraryKind
import com.peartube.app.SearchRanking
import com.peartube.app.WatchSearchHit
import com.peartube.app.TopSectionKind
import com.peartube.app.UnifiedTopResult
import com.peartube.app.YtmAlbumSummary
import com.peartube.app.YtmArtistSummary
import com.peartube.app.YtmSongItem
import com.peartube.app.CreatorSuggestion
import com.peartube.app.getCatalogTitle
import com.peartube.app.DiscoverCreator
import com.peartube.app.DiscoverFeedError
import com.peartube.app.DiscoverItem
import com.peartube.app.DiscoverTab
import com.peartube.app.ExternalCandidate
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.app.ExternalVideoPick
import com.peartube.app.GlobalHit
import com.peartube.app.LibraryCatalog
import com.peartube.app.LibraryTile
import com.peartube.app.MUSIC_MOODS
import com.peartube.app.MusicState
import com.peartube.app.PeekTarget
import com.peartube.app.Room
import com.peartube.app.RumbleCandidate
import com.peartube.app.Screen
import com.peartube.app.SearchScope
import com.peartube.app.SearchSource
import com.peartube.app.SoulseekAlbumCandidate
import com.peartube.app.SoulseekShelfFolder
import com.peartube.app.SoundCloudCandidate
import com.peartube.app.SuggestedAlbum
import com.peartube.app.SuggestedArtist
import com.peartube.app.SuggestedSong
import com.peartube.app.TrackMenuTarget
import com.peartube.app.TrackRow
import com.peartube.app.VideoQueueItem
import com.peartube.app.YouTubeCandidate
import com.peartube.app.canonicalSongId
import com.peartube.app.findIn
import com.peartube.app.fold
import com.peartube.app.namedArtists
import com.peartube.app.isMatchingExternalTrack
import com.peartube.app.imdbBackdropUrl
import com.peartube.app.imdbPosterUrl
import com.peartube.app.resolveCinemaHeroImageCandidates
import com.peartube.app.isSearchLink
import com.peartube.app.UNKNOWN_ARTIST_KEY
import com.peartube.app.effectiveLoopbackApiUrl
import com.peartube.app.plural
import com.peartube.app.resolveDiscoverThumbCandidates
import com.peartube.app.resolveLoopbackThumbUrl
import com.peartube.app.sleeveHash
import com.peartube.app.smartParseYouTubeCandidate
import com.peartube.app.tileFactsLine
import com.peartube.app.toTrackItem
import com.peartube.app.toTrackItems
import com.peartube.shared.clock
import com.peartube.shared.formatBytes
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.parseIpcArtUrl
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

internal object LoopbackThumbCache {
    private val cache = object : LruCache<String, ImageBitmap>(192) {}

    fun get(url: String): ImageBitmap? = synchronized(cache) { cache.get(url) }

    fun put(url: String, bitmap: ImageBitmap) {
        synchronized(cache) { cache.put(url, bitmap) }
    }
}

internal suspend fun fetchLoopbackBitmap(url: String): ImageBitmap? = withContext(Dispatchers.IO) {
    LoopbackThumbCache.get(url)?.let { return@withContext it }
    ExternalImageCache.get(url, 640, 640)?.let {
        LoopbackThumbCache.put(url, it)
        return@withContext it
    }
    var decoded = ExternalImageCache.load(url, maxWidthPx = 640, maxHeightPx = 640, opaque = false)
    if (decoded == null && !ExternalDiscoveryApi.isFailClosed()) {
        delay(350)
        ExternalImageCache.clearNegativeEntry(url)
        decoded = ExternalImageCache.load(url, maxWidthPx = 640, maxHeightPx = 640, opaque = false)
    }
    if (decoded != null) {
        LoopbackThumbCache.put(url, decoded)
    }
    decoded
}

internal fun sourceAccentColor(source: String): Color = when (source.lowercase(Locale.ROOT)) {
    "youtube" -> SourceYoutube
    "soundcloud" -> SourceSoundCloud
    "rumble" -> SourceRumble
    "odysee" -> SourceOdysee
    "peertube" -> SourcePeerTube
    else -> Brand
}

internal fun sourceDisplayLabel(source: String): String = when (source.lowercase(Locale.ROOT)) {
    "youtube" -> "YouTube"
    "soundcloud" -> "SoundCloud"
    "rumble" -> "Rumble"
    "odysee" -> "Odysee"
    "peertube" -> "PeerTube"
    else -> source.replaceFirstChar { it.uppercase(Locale.ROOT) }.ifBlank { "Source" }
}

private fun detectDirectVideoSource(rawUrl: String): Pair<String, String>? {
    val clean = rawUrl.trim()
    if (!clean.startsWith("http://", ignoreCase = true) && !clean.startsWith("https://", ignoreCase = true)) {
        return null
    }
    val low = clean.lowercase(Locale.ROOT)
    return when {
        "youtube.com/watch" in low || "youtu.be/" in low || "youtube.com/shorts/" in low || "youtube.com/live/" in low ->
            "youtube" to "YouTube"
        "rumble.com/v" in low || "rumble.com/embed/" in low ->
            "rumble" to "Rumble"
        "odysee.com/" in low || "lbry.tv/" in low ->
            "odysee" to "Odysee"
        "/w/" in low || "/videos/watch/" in low ->
            "peertube" to "PeerTube"
        else -> "" to "Web Video"
    }
}

internal fun formatRelativePublished(publishedAtMs: Long): String {
    if (publishedAtMs <= 0L) return ""
    val diffMs = (System.currentTimeMillis() - publishedAtMs).coerceAtLeast(0L)
    val mins = diffMs / 60_000L
    val hours = mins / 60L
    val days = hours / 24L
    return when {
        mins < 60L -> if (mins <= 1L) "Just now" else "${mins}m ago"
        hours < 24L -> "${hours}h ago"
        days < 30L -> "${days}d ago"
        days < 365L -> "${days / 30L}mo ago"
        else -> "${days / 365L}y ago"
    }
}

@Composable
internal fun LoopbackThumbnail(
    apiUrl: String?,
    path: String,
    source: String,
    audioOnly: Boolean,
    contentDescription: String?,
    modifier: Modifier = Modifier,
    webpageUrl: String = "",
) {
    val candidates = remember(apiUrl, path, webpageUrl, source) {
        resolveDiscoverThumbCandidates(
            apiUrl = apiUrl,
            rawThumb = path,
            webpageUrl = webpageUrl,
            source = source,
            failClosed = ExternalDiscoveryApi.isFailClosed(),
        )
    }
    val bitmap by produceState<ImageBitmap?>(
        initialValue = candidates.firstNotNullOfOrNull {
            LoopbackThumbCache.get(it) ?: ExternalImageCache.get(it, 640, 640)
        },
        key1 = candidates,
    ) {
        var loaded: ImageBitmap? = null
        for (candidate in candidates) {
            loaded = fetchLoopbackBitmap(candidate)
            if (loaded != null) break
        }
        value = loaded
    }
    val tint = sourceAccentColor(source)
    Box(
        modifier = modifier.background(CardElevated),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded,
                contentDescription = contentDescription,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .background(tint.copy(alpha = 0.14f)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = if (audioOnly) ListenIcon else WatchIcon,
                    contentDescription = null,
                    tint = tint.copy(alpha = 0.78f),
                    modifier = Modifier.size(32.dp),
                )
            }
        }
    }
}

@Composable
internal fun LoopbackAvatar(
    apiUrl: String?,
    path: String,
    name: String,
    source: String,
    modifier: Modifier = Modifier,
) {
    val resolvedUrl = remember(apiUrl, path) {
        resolveLoopbackThumbUrl(effectiveLoopbackApiUrl(apiUrl), path)
    }
    val bitmap by produceState<ImageBitmap?>(
        initialValue = resolvedUrl?.let { LoopbackThumbCache.get(it) ?: ExternalImageCache.get(it, 640, 640) },
        key1 = resolvedUrl,
    ) {
        value = if (resolvedUrl != null) fetchLoopbackBitmap(resolvedUrl) else null
    }
    val tint = sourceAccentColor(source)
    Box(
        modifier = modifier
            .clip(CircleShape)
            .background(tint.copy(alpha = 0.22f)),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded,
                contentDescription = name,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Text(
                text = name.trim().firstOrNull()?.uppercase() ?: "?",
                color = tint,
                fontSize = 11.sp,
                fontWeight = FontWeight.Bold,
            )
        }
    }
}

@Composable
internal fun ExternalAvatar(
    url: String,
    name: String,
    accent: Color = Brand,
    modifier: Modifier = Modifier,
) {
    val cleanUrl = remember(url) {
        val trimmed = url.trim()
        when {
            trimmed.startsWith("//") -> "https:$trimmed"
            trimmed.startsWith("/") -> resolveLoopbackThumbUrl(effectiveLoopbackApiUrl(null), trimmed).orEmpty()
            else -> trimmed
        }
    }
    val bitmap by produceState<ImageBitmap?>(
        initialValue = cleanUrl.takeIf { it.isNotBlank() }?.let { ExternalImageCache.get(it) },
        key1 = cleanUrl,
    ) {
        if (cleanUrl.isBlank()) {
            value = null
        } else {
            var loaded = ExternalImageCache.load(cleanUrl, opaque = false)
            if (loaded == null && !ExternalDiscoveryApi.isFailClosed()) {
                delay(350)
                ExternalImageCache.clearNegativeEntry(cleanUrl)
                loaded = ExternalImageCache.load(cleanUrl, opaque = false)
            }
            value = loaded
        }
    }
    Box(
        modifier = modifier
            .clip(CircleShape)
            .background(accent.copy(alpha = 0.20f))
            .opticalFrame(CircleShape),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded,
                contentDescription = name,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Text(
                text = name.trim().firstOrNull()?.uppercase() ?: "?",
                color = Pearl,
                fontSize = 16.sp,
                fontWeight = FontWeight.Bold,
            )
        }
    }
}

@Composable
internal fun ExternalArtwork(
    url: String,
    title: String,
    cornerRadius: androidx.compose.ui.unit.Dp = 10.dp,
    modifier: Modifier = Modifier,
) {
    val shape = RoundedCornerShape(cornerRadius)
    val bitmap by produceState<ImageBitmap?>(
        initialValue = url.takeIf { it.isNotBlank() }?.let { ExternalImageCache.get(it) },
        key1 = url,
    ) {
        value = if (url.isNotBlank()) ExternalImageCache.load(url) else null
    }
    Box(
        modifier = modifier
            .clip(shape)
            .background(CardElevated),
        contentAlignment = Alignment.Center,
    ) {
        val loaded = bitmap
        if (loaded != null) {
            Image(
                bitmap = loaded,
                contentDescription = title,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Icon(
                imageVector = MusicNoteIcon,
                contentDescription = null,
                tint = Brand.copy(alpha = 0.72f),
                modifier = Modifier.size(22.dp),
            )
        }
    }
}

private fun formatEpisodeAirDate(raw: String): String {
    val clean = raw.trim().take(10)
    if (clean.length != 10 || clean[4] != '-' || clean[7] != '-') return raw.trim().take(12)
    val year = clean.substring(0, 4)
    val month = when (clean.substring(5, 7)) {
        "01" -> "Jan"
        "02" -> "Feb"
        "03" -> "Mar"
        "04" -> "Apr"
        "05" -> "May"
        "06" -> "Jun"
        "07" -> "Jul"
        "08" -> "Aug"
        "09" -> "Sep"
        "10" -> "Oct"
        "11" -> "Nov"
        "12" -> "Dec"
        else -> return clean
    }
    val day = clean.substring(8, 10).trimStart('0').ifEmpty { "1" }
    return "$month $day, $year"
}

@Composable
internal fun NetflixEpisodeCard(
    ep: CatalogEpisode,
    showRuntime: String = "",
    fallbackBackdrop: ImageBitmap? = null,
    onPlay: () -> Unit,
    onQueue: () -> Unit,
    onSources: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var expandSynopsis by remember(ep.id) { mutableStateOf(false) }
    val thumbUrl = ep.thumbnail.takeIf { it.isNotBlank() }
    val thumbBitmap by produceState<ImageBitmap?>(
        initialValue = thumbUrl?.let { ExternalImageCache.get(it) },
        key1 = thumbUrl,
    ) {
        value = if (thumbUrl != null) ExternalImageCache.load(thumbUrl) else null
    }
    val stillShape = RoundedCornerShape(10.dp)
    val airDate = remember(ep.released) { formatEpisodeAirDate(ep.released) }
    val metaLine = remember(airDate, showRuntime, ep.inLibrary) {
        buildList {
            if (showRuntime.isNotBlank()) add(showRuntime)
            if (airDate.isNotBlank()) add(airDate)
        }.joinToString(" · ")
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clickable(onClick = onPlay)
            .padding(vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 16:9 Cinema Episode Still (142x80dp) with frosted Play disc & crisp episode tag
            Box(
                modifier = Modifier
                    .width(142.dp)
                    .height(80.dp)
                    .clip(stillShape)
                    .background(CardElevated)
                    .semantics { contentDescription = "Play ${ep.codeLabel}" },
                contentAlignment = Alignment.Center,
            ) {
                val still = thumbBitmap
                when {
                    still != null -> {
                        Image(
                            bitmap = still,
                            contentDescription = ep.title,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                    fallbackBackdrop != null -> {
                        Image(
                            bitmap = fallbackBackdrop,
                            contentDescription = ep.title,
                            contentScale = ContentScale.Crop,
                            alpha = 0.55f,
                            modifier = Modifier.fillMaxSize(),
                        )
                    }
                }
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(
                            Brush.verticalGradient(
                                0.0f to Color.Transparent,
                                0.55f to Bg.copy(alpha = 0.25f),
                                1.0f to Bg.copy(alpha = 0.72f),
                            ),
                        ),
                )
                // Frosted circular Play emblem
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .background(Bg.copy(alpha = 0.62f))
                        .border(1.dp, Pearl.copy(alpha = 0.85f), CircleShape),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = PlayIcon,
                        contentDescription = null,
                        tint = Pearl,
                        modifier = Modifier.size(18.dp),
                    )
                }
                // Crisp bottom-left episode number tag
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .padding(6.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(Bg.copy(alpha = 0.78f))
                        .padding(horizontal = 5.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = ep.codeLabel,
                        color = Ink,
                        fontSize = 10.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.Monospace,
                    )
                }
                if (ep.inLibrary) {
                    Box(
                        modifier = Modifier
                            .align(Alignment.TopEnd)
                            .padding(6.dp)
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(Accent),
                    )
                }
            }

            // Right column: Numbered episode title + runtime/airdate + compact Sources & Queue actions
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = "${ep.episode}. ${ep.title.ifBlank { "Episode ${ep.episode}" }}",
                    color = Ink,
                    fontSize = 14.5.sp,
                    lineHeight = 19.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (metaLine.isNotBlank() || ep.inLibrary) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (metaLine.isNotBlank()) {
                            Text(
                                text = metaLine,
                                color = Dim,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (ep.inLibrary) {
                            Text(
                                text = if (metaLine.isNotBlank()) "· Saved" else "Saved",
                                color = Accent,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                            )
                        }
                    }
                }
                Row(
                    modifier = Modifier.padding(top = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .clip(PillShape)
                            .background(CardElevated)
                            .clickable(onClick = onSources)
                            .padding(horizontal = 10.dp, vertical = 5.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = "Sources",
                            color = Ink.copy(alpha = 0.88f),
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(CardElevated)
                            .semantics { contentDescription = "Queue ${ep.codeLabel}" }
                            .clickable(onClick = onQueue),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(QueueMusicIcon, null, tint = Dim, modifier = Modifier.size(15.dp))
                    }
                }
            }
        }

        // Full-width Netflix-style episode synopsis underneath
        if (ep.overview.isNotBlank()) {
            Text(
                text = ep.overview,
                color = Dim,
                fontSize = 13.sp,
                lineHeight = 18.5.sp,
                maxLines = if (expandSynopsis) Int.MAX_VALUE else 3,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.clickable { expandSynopsis = !expandSynopsis },
            )
        }
    }
}

@Composable
private fun CreatorSuggestionRow(
    suggestion: CreatorSuggestion,
    followed: Boolean,
    busy: Boolean,
    primary: Boolean = false,
    onOpen: (() -> Unit)? = null,
    onFollow: () -> Unit,
    onUnfollow: (() -> Unit)? = null,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = onOpen != null || (!busy && (!followed || onUnfollow != null))) {
                if (onOpen != null) {
                    onOpen()
                } else if (followed) {
                    onUnfollow?.invoke()
                } else {
                    onFollow()
                }
            }
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        ExternalAvatar(
            url = suggestion.avatarUrl,
            name = suggestion.name,
            accent = if (suggestion.source == "peartube") Accent else sourceAccentColor(suggestion.source),
            modifier = Modifier.size(38.dp),
        )
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = suggestion.name,
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val sub = listOfNotNull(
                sourceDisplayLabel(suggestion.source),
                suggestion.handle.takeIf { it.isNotBlank() },
                suggestion.subscribers.takeIf { it.isNotBlank() },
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
        if (followed) {
            if (onUnfollow != null) {
                Row(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(GlassBg)
                        .border(0.75.dp, Accent.copy(alpha = 0.45f), PillShape)
                        .clickable(enabled = !busy, onClick = onUnfollow)
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = "Following",
                        color = Accent,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                    )
                    Icon(
                        imageVector = CloseIcon,
                        contentDescription = "Unfollow ${suggestion.name}",
                        tint = Dim,
                        modifier = Modifier.size(13.dp),
                    )
                }
            } else {
                SourceBadge(text = "Following", highlight = true)
            }
        } else {
            Box(
                modifier = Modifier
                    .clip(PillShape)
                    .background(if (primary) Pearl else CardBg)
                    .clickable(enabled = !busy, onClick = onFollow)
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = if (primary) "+ Follow" else "Follow",
                    color = if (primary) PearlInk else Ink,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
        }
    }
}

internal fun findFollowedCreator(
    creators: List<DiscoverCreator>,
    id: String,
    url: String,
    handle: String,
    source: String,
    name: String,
): DiscoverCreator? {
    val normUrl = url.trim().lowercase(Locale.ROOT)
    val normHandle = handle.trim().removePrefix("@").lowercase(Locale.ROOT)
    val normSource = source.trim().lowercase(Locale.ROOT)
    val normName = name.trim().lowercase(Locale.ROOT)
    return creators.firstOrNull { c ->
        (id.isNotBlank() && c.id == id) ||
            (normUrl.isNotEmpty() && c.url.trim().lowercase(Locale.ROOT) == normUrl) ||
            (normHandle.isNotEmpty() && c.handle.trim().removePrefix("@").lowercase(Locale.ROOT) == normHandle) ||
            (normName.isNotEmpty() && c.source.lowercase(Locale.ROOT) == normSource && c.name.trim().lowercase(Locale.ROOT) == normName)
    }
}

@OptIn(ExperimentalFoundationApi::class, ExperimentalLayoutApi::class)
@Composable
fun SearchScreen(
    model: AppModel,
    catalog: LibraryCatalog,
    onOpenAlbum: (String) -> Unit,
    onOpenTitle: (String) -> Unit,
    topPadding: Dp = 8.dp,
    bottomPadding: Dp = 28.dp,
) {
    val query by model.query.collectAsState()
    val searchScope by model.searchScope.collectAsState()
    val recentSearches by model.recentSearches.collectAsState()
    val global by model.global.collectAsState()
    val sourceSearch by model.sourceSearch.collectAsState()
    val soulseekSearch by model.soulseekSearch.collectAsState()
    val selectedSources by model.selectedSources.collectAsState()
    val soulseekSettings by model.soulseekSettings.collectAsState()
    val plugins by model.plugins.collectAsState()
    val autoFocus by model.searchAutoFocus.collectAsState()
    val musicState by model.musicState.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    val likedIds = remember(likedSongs, catalog) { catalog.likedIds(likedSongs) }
    val rawYtmSearch by model.ytmSearch.collectAsState()
    val ytmSearchBusy by model.ytmSearchBusy.collectAsState()
    val creators by model.discoverCreators.collectAsState()
    val followBusy by model.discoverFollowBusy.collectAsState()
    val catalogSearch by model.catalogSearch.collectAsState()
    val unifiedExternal by model.unifiedExternalSearch.collectAsState()
    val externalConfig by model.externalConfig.collectAsState()
    val status by model.status.collectAsState()
    val entries by model.entries.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val submittingIds by model.discoverSubmittingIds.collectAsState()
    val apiUrl = status?.apiUrl
    val libraryIds = remember(entries) {
        entries.map { it.id.lowercase(Locale.ROOT) }.toSet()
    }
    val activeAcquireIds = remember(acquireJobs) {
        acquireJobs.filter { it.isActive }.map { it.id.lowercase(Locale.ROOT) }.filter { it.isNotBlank() }.toSet()
    }
    var scanner by remember { mutableStateOf(false) }
    var pendingYouTubeSave by remember { mutableStateOf<YouTubeCandidate?>(null) }
    var selectedCatalogCinema by remember { mutableStateOf<CinemaDiscoverItem?>(null) }
    val libraryTilesByImdb = remember(catalog.videos) {
        catalog.videos.mapNotNull { t -> t.imdb?.let { it to t } }.toMap()
    }
    val libraryImdbIds = remember(libraryTilesByImdb) {
        libraryTilesByImdb.keys.map { it.lowercase(Locale.ROOT) }.toSet()
    }

    val focusRequester = remember { FocusRequester() }
    val focusManager = LocalFocusManager.current
    val keyboardController = LocalSoftwareKeyboardController.current
    val haptics = LocalHapticFeedback.current

    LaunchedEffect(autoFocus) {
        if (autoFocus) {
            // Wait for room transition layout so BasicTextField is attached before raising the IME.
            delay(90L)
            runCatching { focusRequester.requestFocus() }
            keyboardController?.show()
            model.searchAutoFocus.value = false
        }
    }

    val trimmed = query.trim()
    val isLink = isSearchLink(trimmed)
    var effectiveQuery by remember { mutableStateOf("") }
    var skipSpellCheckQuery by remember { mutableStateOf<String?>(null) }
    var dispatchedQuery by remember { mutableStateOf("") }

    // Live debounced pre-flight spellcheck + Music + Movies & TV + Creators + Videos (YouTube/Rumble/Odysee/PeerTube)
    LaunchedEffect(trimmed, isLink, skipSpellCheckQuery) {
        if (isLink || trimmed.length < 2) {
            dispatchedQuery = ""
            model.clearCreatorSuggestions()
            model.searchMusicCatalog("")
            model.searchExternalCatalog("")
            model.searchUnifiedExternal("")
            model.clearSearchExternalVideos()
        } else {
            delay(260L)
            val allowAutoCorrect = trimmed.length >= 4 &&
                !trimmed.startsWith("@") &&
                !trimmed.equals(skipSpellCheckQuery, ignoreCase = true)
            val fixed = if (allowAutoCorrect) {
                ExternalDiscoveryApi.fetchSpellingCorrection(trimmed)
            } else {
                null
            }
            val activeQ = fixed ?: trimmed
            effectiveQuery = activeQ

            model.searchMusicCatalog(activeQ)
            model.searchExternalCatalog(activeQ)
            model.searchCreatorSuggestions(activeQ)
            if (activeQ.startsWith("tt", ignoreCase = true) || activeQ.startsWith("imdb:", ignoreCase = true)) {
                model.clearSearchExternalVideos()
                model.searchUnifiedExternal(activeQ)
            } else if (activeQ.length >= 2) {
                model.searchExternalVideoSources(activeQ)
            }
            dispatchedQuery = trimmed
        }
    }

    // Library results follow typing immediately. The creator and video flows carry no query;
    // only subscribe after dispatch has replaced the previous query's lists.
    val searchable = !isLink && trimmed.length >= 2
    val dispatched = searchable && dispatchedQuery == trimmed
    val searchDispatchPending = searchable && !dispatched
    val activeQuery = if (dispatched) effectiveQuery else trimmed
    val correctedFrom = trimmed.takeIf { !it.equals(activeQuery, ignoreCase = true) }
    val rawCreatorSuggestions = if (dispatched) model.creatorSuggestions.collectAsState().value else emptyList()
    val rawSearchExternalCreators = if (dispatched) model.searchExternalCreators.collectAsState().value else emptyList()
    val rawSearchExternalVideos = if (dispatched) model.searchExternalVideos.collectAsState().value else emptyList()
    val creatorSuggestBusy = dispatched && model.creatorSuggestBusy.collectAsState().value
    val searchExternalVideosBusy = dispatched && model.searchExternalVideosBusy.collectAsState().value

    LaunchedEffect(activeQuery, searchScope) {
        if (searchScope == SearchScope.Lossless && !isLink && activeQuery.length >= 2 && !soulseekSearch.query.equals(activeQuery, ignoreCase = true)) {
            delay(350)
            model.searchSoulseek(activeQuery)
        }
    }

    val followedCreatorIds = remember(creators) { creators.map { it.id }.toSet() }
    val followedCreatorUrls = remember(creators) { creators.map { it.url.lowercase(Locale.ROOT) }.toSet() }

    // Typo-tolerant, phonetic & popularity-aware local library search
    val matchedAlbums = remember(catalog.albums, activeQuery, isLink) {
        if (isLink || activeQuery.length < 2) emptyList()
        else catalog.albums.mapNotNull { alb ->
            val score = maxOf(
                SearchRanking.textRelevance(activeQuery, alb.album.ifBlank { alb.title }, alb.artist),
                SearchRanking.textRelevance(activeQuery, alb.artist, alb.album.ifBlank { alb.title }) * 0.92,
            )
            if (score >= 28.0) alb to score else null
        }.sortedByDescending { it.second }.map { it.first }
    }
    val matchedTracks = remember(catalog.allTracks, activeQuery, isLink) {
        if (isLink || activeQuery.length < 2) emptyList()
        else catalog.allTracks.mapNotNull { tr ->
            val score = SearchRanking.textRelevance(activeQuery, tr.name, "${tr.artist} ${tr.albumName}")
            if (score >= 30.0) tr to score else null
        }.sortedByDescending { it.second }.map { it.first }
    }
    val matchedFilms = remember(catalog.movies, catalog.series, activeQuery, isLink) {
        if (isLink || activeQuery.length < 2) emptyList()
        else (catalog.movies + catalog.series).mapNotNull { tile ->
            val score = SearchRanking.textRelevance(activeQuery, tile.title, tile.year.orEmpty())
            if (score >= 28.0) tile to score else null
        }.sortedByDescending { it.second }.map { it.first }
    }
    val matchedClips = remember(catalog.clips, activeQuery, isLink) {
        if (isLink || activeQuery.length < 2) emptyList()
        else catalog.clips.mapNotNull { tile ->
            val score = SearchRanking.textRelevance(activeQuery, tile.title)
            if (score >= 28.0) tile to score else null
        }.sortedByDescending { it.second }.map { it.first }
    }

    val matchedArtist = remember(catalog.artists, activeQuery, searchable) {
        if (searchable) catalog.libraryArtist(activeQuery)?.takeUnless { it.key == UNKNOWN_ARTIST_KEY } else null
    }
    val hasLocalMusic = matchedArtist != null || matchedAlbums.isNotEmpty() || matchedTracks.isNotEmpty()
    val hasLibraryHits = hasLocalMusic || matchedFilms.isNotEmpty() || matchedClips.isNotEmpty()
    val ownedTrackSignatures = remember(catalog.allTracks) {
        catalog.reachableTracks.map { "${fold(it.artist)}|${fold(it.name)}" }.toHashSet()
    }
    val musicCatalogMatch = rawYtmSearch.query.equals(activeQuery, ignoreCase = true)
    val musicResult = remember(rawYtmSearch, musicCatalogMatch, activeQuery) {
        if (musicCatalogMatch) SearchRanking.rankMusicResult(activeQuery, rawYtmSearch)
        else com.peartube.app.YtmSearchResult(activeQuery)
    }
    val musicCount = musicResult.totalCount
    val musicBusy = activeQuery.length >= 2 && !activeQuery.startsWith("@") && !isLink && ytmSearchBusy

    // Merge multi-platform creators (Rumble, Odysee, PeerTube, YouTube from /v1/discover/browse)
    // with YouTube typeahead & local swarm channels so official Rumble/Odysee/PeerTube creators rank natively.
    val mergedCreators = remember(rawSearchExternalCreators, rawCreatorSuggestions) {
        val out = ArrayList<CreatorSuggestion>(rawSearchExternalCreators.size + rawCreatorSuggestions.size)
        val seen = HashSet<String>()
        fun addUnique(c: CreatorSuggestion) {
            val urlKey = c.url.trim().lowercase(Locale.ROOT)
            val idKey = c.id.trim().lowercase(Locale.ROOT)
            val dedupKey = urlKey.ifBlank { idKey }
            if (dedupKey.isNotEmpty() && seen.add(dedupKey)) {
                out.add(c)
            }
        }
        rawSearchExternalCreators.forEach(::addUnique)
        rawCreatorSuggestions.forEach(::addUnique)
        out
    }
    val creatorSuggestions = remember(mergedCreators, activeQuery, followedCreatorIds, followedCreatorUrls) {
        SearchRanking.rankCreators(activeQuery, mergedCreators, followedCreatorIds, followedCreatorUrls)
    }
    val searchExternalVideos = remember(rawSearchExternalVideos, activeQuery) {
        SearchRanking.rankVideos(activeQuery, rawSearchExternalVideos)
    }
    val catalogMatch = catalogSearch.query.equals(activeQuery, ignoreCase = true)
    val rankedCatalogItems = remember(catalogSearch, catalogMatch, activeQuery, libraryImdbIds) {
        if (catalogMatch) SearchRanking.rankCatalogItems(activeQuery, catalogSearch.allItems, libraryImdbIds)
        else emptyList()
    }
    val catalogBusy = catalogMatch && catalogSearch.busy
    val watchHits = remember(activeQuery, matchedFilms, rankedCatalogItems) {
        SearchRanking.watchSearchHits(activeQuery, matchedFilms, rankedCatalogItems)
    }
    val topResult = remember(
        searchScope,
        activeQuery,
        matchedFilms,
        matchedAlbums,
        rankedCatalogItems,
        musicResult,
        creatorSuggestions,
        searchExternalVideos,
        libraryImdbIds,
        followedCreatorIds,
        followedCreatorUrls,
    ) {
        if (searchScope != SearchScope.Top || !searchable) null
        else SearchRanking.selectTopResult(
            query = activeQuery,
            matchedFilms = matchedFilms,
            matchedAlbums = matchedAlbums,
            catalogItems = rankedCatalogItems,
            musicResult = musicResult,
            creators = creatorSuggestions,
            videos = searchExternalVideos,
            libraryImdbIds = libraryImdbIds,
            followedIds = followedCreatorIds,
            followedUrls = followedCreatorUrls,
        )
    }
    val didYouMean = remember(
        searchScope,
        activeQuery,
        correctedFrom,
        matchedFilms,
        matchedAlbums,
        rankedCatalogItems,
        musicResult,
        creatorSuggestions,
        searchExternalVideos,
    ) {
        if (searchScope != SearchScope.Top || isLink || correctedFrom != null || activeQuery.length < 4 || activeQuery.startsWith("@")) null
        else {
            val pool = buildList {
                matchedFilms.take(8).forEach { add(it.title) }
                matchedAlbums.take(8).forEach {
                    add(it.album.ifBlank { it.title })
                    if (it.artist.isNotBlank()) add(it.artist)
                }
                rankedCatalogItems.take(10).forEach { add(it.title) }
                musicResult.artists.take(6).forEach { add(it.name) }
                musicResult.songs.take(6).forEach { add(it.title) }
                musicResult.albums.take(6).forEach { add(it.title) }
                creatorSuggestions.take(8).forEach { add(it.name) }
                searchExternalVideos.take(8).forEach {
                    if (it.creatorName.isNotBlank()) add(it.creatorName)
                }
            }
            SearchRanking.didYouMean(activeQuery, pool)
        }
    }
    val orderedTopSections = remember(
        searchScope,
        activeQuery,
        matchedFilms,
        matchedAlbums,
        matchedTracks,
        matchedClips,
        rankedCatalogItems,
        musicResult,
        creatorSuggestions,
        searchExternalVideos,
        libraryImdbIds,
        followedCreatorIds,
        followedCreatorUrls,
    ) {
        if (searchScope != SearchScope.Top || !searchable) emptyList() else SearchRanking.rankTopSections(
            query = activeQuery,
            matchedFilms = matchedFilms,
            matchedAlbums = matchedAlbums,
            matchedTracks = matchedTracks,
            matchedClips = matchedClips,
            catalogItems = rankedCatalogItems,
            musicResult = musicResult,
            creators = creatorSuggestions,
            videos = searchExternalVideos,
            libraryImdbIds = libraryImdbIds,
            followedIds = followedCreatorIds,
            followedUrls = followedCreatorUrls,
        )
    }
    val askedSources = activeQuery.length >= 2 && sourceSearch.query == activeQuery
    val sourcesBusy = askedSources && sourceSearch.busy
    val askedRelays = activeQuery.length >= 2 && global.query == activeQuery
    val askedUnified = activeQuery.length >= 2 && unifiedExternal.query.equals(activeQuery, ignoreCase = true)
    val unifiedResult = if (askedUnified) unifiedExternal.result else null
    val unifiedPlayable = remember(unifiedResult) {
        unifiedResult?.candidates.orEmpty().filterNot { it.rejected }
    }
    val unifiedPearTubeCount = (unifiedResult?.peartube?.totalCount ?: 0)
    val unifiedTotalCount = unifiedPearTubeCount + unifiedPlayable.size
    val unifiedBusy = askedUnified && unifiedExternal.busy
    val debridCount = externalConfig?.capabilities?.debridCount ?: 0
    val relaysCount = (if (askedRelays) global.rows.size else 0) + unifiedTotalCount
    val relaysBusy = (askedRelays && global.busy) || unifiedBusy

    val soulseekPlugin = remember(plugins) { plugins.firstOrNull { it.name.equals("soulseek", ignoreCase = true) } }
    val soulseekConfigured = soulseekSettings.isConfigured || (soulseekPlugin?.configured == true)
    val askedSoulseek = activeQuery.length >= 2 && soulseekSearch.query.equals(activeQuery, ignoreCase = true)
    val soulseekSearchBusy = askedSoulseek && soulseekSearch.busy

    val submit = {
        if (isLink) {
            model.handleSharedText(trimmed)
            model.query.value = ""
        } else if (activeQuery.length >= 2) {
            if (searchScope == SearchScope.Lossless) {
                model.searchSoulseek(activeQuery, force = true)
            } else {
                model.searchAll(activeQuery)
            }
        }
        focusManager.clearFocus()
    }

    val librarySamples = remember(catalog, searchScope, trimmed.isEmpty()) {
        if (trimmed.isNotEmpty()) emptyList() else {
            val terms = when (searchScope) {
                SearchScope.Music -> catalog.namedArtists().asSequence()
                SearchScope.Creators, SearchScope.Videos -> catalog.clips.asSequence().map { it.title }
                SearchScope.MoviesTv -> (catalog.movies.asSequence() + catalog.series.asSequence()).map { it.title }
                else -> catalog.namedArtists().asSequence() + catalog.videos.asSequence().map { it.title }
            }
            terms.filter { it.isNotBlank() }.distinctBy { it.lowercase(Locale.ROOT) }.take(8).toList()
        }
    }

    val followSuggestion: (CreatorSuggestion) -> Unit = { suggestion ->
        focusManager.clearFocus()
        val pt = suggestion.peartubeChannel
        if (pt != null) {
            model.subscribeDiscovered(pt)
        } else {
            model.followDiscoverCreator(
                input = suggestion.url,
                name = suggestion.name,
                source = suggestion.source,
                handle = suggestion.handle.takeIf { it.isNotBlank() },
            )
        }
    }

    val openScope: (SearchScope) -> Unit = { target ->
        model.searchScope.value = target
        focusManager.clearFocus()
        if (target == SearchScope.Lossless && activeQuery.length >= 2 && !soulseekSearch.query.equals(activeQuery, ignoreCase = true)) {
            model.searchSoulseek(activeQuery)
        } else if (target == SearchScope.Sources && activeQuery.length >= 2 && sourceSearch.query != activeQuery) {
            model.searchSources(activeQuery)
        } else if (target == SearchScope.Relays && activeQuery.length >= 2) {
            if (global.query != activeQuery) model.searchGlobal(activeQuery)
            if (!unifiedExternal.query.equals(activeQuery, ignoreCase = true)) model.searchUnifiedExternal(activeQuery)
        }
    }

    Column(Modifier.fillMaxSize().padding(top = topPadding)) {
        SearchRoomTabs(searchScope, trimmed.isNotEmpty(), openScope)
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 6.dp)
                .height(48.dp)
                .clip(PillShape)
                .background(CardBg)
                .border(StrokeHairline, FieldEdge, PillShape)
                .padding(start = 16.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                imageVector = SearchIcon,
                contentDescription = null,
                tint = Dim,
                modifier = Modifier.size(19.dp),
            )
            Box(
                modifier = Modifier.weight(1f),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (query.isEmpty()) {
                    Text(
                        text = when (searchScope) {
                            SearchScope.Music -> "Songs, albums, artists"
                            SearchScope.MoviesTv -> "Movies and shows"
                            SearchScope.Creators -> "Channels, videos, @handles"
                            SearchScope.Videos -> "Videos"
                            SearchScope.Lossless -> "Lossless albums and artists"
                            SearchScope.Library -> "Search your library"
                            SearchScope.Sources -> "Search your sources"
                            SearchScope.Relays -> "Search relays and magnets"
                            SearchScope.Top -> "Titles, artists, @handles, or links…"
                        },
                        color = Dim,
                        fontSize = 14.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                BasicTextField(
                    value = query,
                    onValueChange = { model.query.value = it },
                    singleLine = true,
                    textStyle = TextStyle(color = Ink, fontSize = 14.sp),
                    cursorBrush = SolidColor(Pearl),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        imeAction = ImeAction.Search,
                    ),
                    keyboardActions = KeyboardActions(onSearch = { submit() }),
                    modifier = Modifier
                        .fillMaxWidth()
                        .focusRequester(focusRequester),
                )
            }
            if (query.isNotEmpty()) {
                Box(
                    modifier = Modifier
                        .size(32.dp)
                        .clip(CircleShape)
                        .semantics { contentDescription = "Clear search" }
                        .clickable {
                            model.query.value = ""
                            runCatching { focusRequester.requestFocus() }
                            keyboardController?.show()
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(CloseIcon, null, tint = Dim, modifier = Modifier.size(16.dp))
                }
            }
            Box(
                modifier = Modifier
                    .size(32.dp)
                    .clip(CircleShape)
                    .semantics { contentDescription = "Scan QR code" }
                    .clickable { scanner = true },
                contentAlignment = Alignment.Center,
            ) {
                Icon(QrCodeScannerIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
            }
        }

        when {
            isLink -> {
                val directVideo = detectDirectVideoSource(trimmed)
                val linkAccent = directVideo?.first?.takeIf { it.isNotBlank() }?.let(::sourceAccentColor) ?: Brand
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 14.dp),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .cardSurface(CardShape)
                            .then(
                                if (directVideo != null) Modifier.border(0.75.dp, linkAccent.copy(alpha = 0.50f), CardShape)
                                else Modifier,
                            )
                            .then(
                                if (directVideo != null) {
                                    Modifier.clickable {
                                        focusManager.clearFocus()
                                        model.openExternalVideo(url = trimmed, source = directVideo.first)
                                    }
                                } else {
                                    Modifier
                                },
                            )
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = if (directVideo != null) "Direct video link" else "Link detected",
                                    color = Ink,
                                    fontSize = 16.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                if (directVideo != null) {
                                    Box(
                                        modifier = Modifier
                                            .clip(PillShape)
                                            .background(linkAccent.copy(alpha = 0.18f))
                                            .border(0.75.dp, linkAccent.copy(alpha = 0.55f), PillShape)
                                            .padding(horizontal = 9.dp, vertical = 3.dp),
                                    ) {
                                        Text(
                                            text = directVideo.second,
                                            color = Ink,
                                            fontSize = 11.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                }
                            }
                            Text(
                                text = trimmed,
                                color = Dim,
                                fontSize = 12.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (directVideo != null) {
                                HeroPrimaryButton(
                                    text = "Watch video now",
                                    icon = PlayIcon,
                                    shape = PillShape,
                                    onClick = {
                                        focusManager.clearFocus()
                                        model.openExternalVideo(url = trimmed, source = directVideo.first)
                                    },
                                )
                                HeroGlassButton(
                                    text = "Add to library",
                                    icon = AddIcon,
                                    shape = PillShape,
                                    onClick = submit,
                                )
                            } else {
                                HeroPrimaryButton(
                                    text = "Add to library",
                                    icon = AddIcon,
                                    shape = PillShape,
                                    onClick = submit,
                                )
                            }
                        }
                    }
                }
            }

            trimmed.isEmpty() -> {
                LazyColumn(
                    modifier = Modifier.weight(1f).fillMaxWidth(),
                    contentPadding = PaddingValues(top = 14.dp, bottom = bottomPadding),
                    verticalArrangement = Arrangement.spacedBy(22.dp),
                ) {
                    if (recentSearches.isEmpty()) {
                        item(key = "empty-recent") {
                            SearchSection("Recent")
                            Text("No recent searches", color = Dim, fontSize = 13.sp, modifier = Modifier.padding(start = 20.dp, top = 10.dp))
                        }
                    } else {
                        item(key = "empty-recent") {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = "Recent",
                                        color = Dim,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        modifier = Modifier.weight(1f),
                                    )
                                    TextButton(
                                        onClick = { model.clearRecentSearches() },
                                        contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                                    ) {
                                        Text("Clear", color = Dim, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                                    }
                                }
                                FlowRow(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    recentSearches.forEach { term ->
                                        Row(
                                            modifier = Modifier
                                                .clip(PillShape)
                                                .background(CardBg)
                                                .clickable {
                                                    focusManager.clearFocus()
                                                    model.openSearchFor(term, askRelays = false)
                                                }
                                                .padding(start = 13.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Text(
                                                text = term,
                                                color = Ink,
                                                fontSize = 13.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            Box(
                                                modifier = Modifier
                                                    .size(22.dp)
                                                    .clip(CircleShape)
                                                    .semantics { contentDescription = "Remove $term" }
                                                    .clickable { model.removeRecentSearch(term) },
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(CloseIcon, null, tint = Dim, modifier = Modifier.size(13.dp))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if (searchScope == SearchScope.Music) {
                        item(key = "empty-browse") {
                            SearchMusicBrowse { tab ->
                                focusManager.clearFocus()
                                model.openMusicLibrary(tab)
                            }
                        }
                    }

                    if (librarySamples.isNotEmpty()) {
                        item(key = "empty-from-library") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Text(
                                    text = "From your library",
                                    color = Dim,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.padding(horizontal = 20.dp),
                                )
                                LazyRow(
                                    modifier = Modifier.fillMaxWidth(),
                                    contentPadding = PaddingValues(horizontal = 20.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    items(librarySamples, key = { "sample-lib-$it" }) { name ->
                                        Box(
                                            modifier = Modifier
                                                .clip(PillShape)
                                                .background(CardBg)
                                                .clickable {
                                                    focusManager.clearFocus()
                                                    model.openSearchFor(name, askRelays = false)
                                                }
                                                .padding(horizontal = 13.dp, vertical = 7.dp),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            Text(name, color = Ink, fontSize = 13.sp, maxLines = 1)
                                        }
                                    }
                                }
                            }
                        }
                    }

                    item(key = "empty-quick-jumps") {
                        FlowRow(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 20.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            SearchQuickJumpChip(
                                label = "Browse Movies & TV",
                                icon = WatchIcon,
                                onClick = {
                                    focusManager.clearFocus()
                                    model.setDiscoverTab(DiscoverTab.Cinema)
                                    model.selectRoom(Room.Watch, tab = 0)
                                },
                            )
                            SearchQuickJumpChip(
                                label = "Browse Music",
                                icon = ListenIcon,
                                onClick = {
                                    focusManager.clearFocus()
                                    model.setDiscoverTab(DiscoverTab.Music)
                                    model.selectRoom(Room.Music, tab = 0)
                                },
                            )
                            SearchQuickJumpChip(
                                label = "Soulseek · Lossless",
                                icon = SearchIcon,
                                onClick = {
                                    focusManager.clearFocus()
                                    model.openSoulseekSearch("")
                                },
                            )
                            SearchQuickJumpChip(
                                label = "Paste link or scan QR",
                                icon = QrCodeScannerIcon,
                                onClick = {
                                    focusManager.clearFocus()
                                    model.openAddSheet()
                                },
                            )
                        }
                    }

                }
            }

            else -> {
                LazyRow(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 4.dp, bottom = 6.dp),
                    contentPadding = PaddingValues(horizontal = 20.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(secondarySearchScopes, key = { "scope-${it.name}" }) { scope ->
                        val busy = when (scope) {
                            SearchScope.Videos -> searchExternalVideosBusy && searchExternalVideos.isEmpty()
                            SearchScope.Lossless -> soulseekSearchBusy
                            SearchScope.Sources -> sourcesBusy
                            SearchScope.Relays -> relaysBusy
                            else -> false
                        }
                        SearchScopePill(
                            label = scope.label,
                            selected = searchScope == scope,
                            busy = busy,
                            onClick = { openScope(scope) },
                        )
                    }
                }

                if (correctedFrom != null) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = "Showing results for $activeQuery",
                            color = Ink, fontSize = 12.5.sp, fontWeight = FontWeight.Medium,
                            maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = {
                            focusManager.clearFocus()
                            skipSpellCheckQuery = correctedFrom
                        }) {
                            Text("Search \"$correctedFrom\"", color = Brand, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                val activeKey = musicState.currentTrack?.key
                // Providers can return unrelated fallback suggestions. Only promise a match for an actual hit.
                val hintQuery = remember(activeQuery) { findIn(activeQuery) }
                val artistHint = searchScope == SearchScope.Creators && matchedArtist != null
                fun LazyListScope.otherRooms() {
                    if (!searchable) return
                    item("other-rooms") { SearchSection("Other rooms") }
                    if (searchScope != SearchScope.Music && !artistHint) {
                        item("other-music") {
                            val match = matchedArtist?.let { "${it.name} is an artist." }
                                ?: matchedTracks.firstOrNull { hintQuery.matches("${it.name} ${it.artist} ${it.albumName}") }?.name
                                ?: matchedAlbums.firstOrNull { hintQuery.matches("${it.artist} ${it.album} ${it.title}") }?.let { it.album.ifBlank { it.title } }
                                ?: musicResult.artists.firstOrNull { hintQuery.matches(it.name) }?.name
                                ?: musicResult.songs.firstOrNull { hintQuery.matches("${it.title} ${it.artist} ${it.album}") }?.title
                                ?: musicResult.albums.firstOrNull { hintQuery.matches("${it.title} ${it.artist}") }?.title
                            SearchRoomHint(SearchScope.Music, match, openScope)
                        }
                    }
                    if (searchScope != SearchScope.MoviesTv) {
                        item("other-watch") {
                            val match = matchedFilms.firstOrNull { hintQuery.matches("${it.title} ${it.year.orEmpty()}") }?.title
                                ?: rankedCatalogItems.firstOrNull { hintQuery.matches("${it.title} ${it.year ?: ""}") }?.title
                            SearchRoomHint(SearchScope.MoviesTv, match, openScope)
                        }
                    }
                    if (searchScope != SearchScope.Creators) {
                        item("other-creators") {
                            val match = matchedClips.firstOrNull { hintQuery.matches(it.title) }?.title
                                ?: creatorSuggestions.firstOrNull { hintQuery.matches("${it.name} ${it.handle}") }?.name
                                ?: searchExternalVideos.firstOrNull { hintQuery.matches("${it.title} ${it.creatorName}") }?.title
                            SearchRoomHint(SearchScope.Creators, match, openScope)
                        }
                    }
                }

                when (searchScope) {
                    SearchScope.Top -> {
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
                            verticalArrangement = Arrangement.spacedBy(18.dp),
                        ) {
                            // Pin item 0 from frame 0 so async Best Match / Videos / Creators loading
                            // above Movies & TV never leaves the viewport scrolled below BEST MATCH.
                            item(key = "top-anchor") {
                                Spacer(Modifier.height(0.dp))
                            }
                            val catalogItems = rankedCatalogItems
                            val showCatalogPreview = activeQuery.length >= 2 && !activeQuery.startsWith("@") && (catalogItems.isNotEmpty() || catalogBusy)
                            val showMusicPreview = activeQuery.length >= 2 && !activeQuery.startsWith("@") && (musicCount > 0 || musicBusy)
                            val showCreatorsPreview = activeQuery.length >= 2 && (
                                activeQuery.startsWith("@") ||
                                    creatorSuggestions.isNotEmpty() ||
                                    ((creatorSuggestBusy || searchExternalVideosBusy) && !hasLibraryHits)
                                )

                            if (didYouMean != null) {
                                item(key = "top-did-you-mean") {
                                    SearchDidYouMeanBanner(
                                        suggestion = didYouMean,
                                        onApply = {
                                            focusManager.clearFocus()
                                            skipSpellCheckQuery = null
                                            model.query.value = didYouMean
                                            model.searchAll(didYouMean)
                                        },
                                    )
                                }
                            }

                            // Unified cross-category Top Result hero card
                            if (topResult != null) {
                                item(key = "top-result-hero") {
                                    TopResultHeroCard(
                                        result = topResult,
                                        apiUrl = apiUrl,
                                        onOpenTitle = { key ->
                                            focusManager.clearFocus()
                                            onOpenTitle(key)
                                        },
                                        onOpenAlbum = { key ->
                                            focusManager.clearFocus()
                                            onOpenAlbum(key)
                                        },
                                        onOpenCatalog = { item ->
                                            focusManager.clearFocus()
                                            selectedCatalogCinema = item.toCinemaDiscoverItem()
                                        },
                                        onPlayCatalog = { item ->
                                            focusManager.clearFocus()
                                            if (item.isSeries) {
                                                selectedCatalogCinema = item.toCinemaDiscoverItem()
                                            } else {
                                                model.playAnyTitle(
                                                    id = item.id,
                                                    imdbId = item.imdbId,
                                                    type = item.type,
                                                    title = item.title,
                                                    year = item.year,
                                                )
                                            }
                                        },
                                        onOpenMusicArtist = { art ->
                                            focusManager.clearFocus()
                                            model.openExternalArtist(art.browseId, art.name, art.artUrl)
                                        },
                                        onPlayMusicSong = { song ->
                                            focusManager.clearFocus()
                                            model.playYtmSongList(listOf(song), startIndex = 0, sourceLabel = trimmed, shuffleOn = false)
                                        },
                                        onOpenMusicAlbum = { alb ->
                                            focusManager.clearFocus()
                                            model.openExternalAlbum(alb.browseId, alb.title, alb.artist, alb.artUrl)
                                        },
                                        onOpenCreator = { suggestion ->
                                            focusManager.clearFocus()
                                            if (suggestion.peartubeChannel == null && suggestion.url.isNotBlank()) {
                                                model.openCreatorChannel(
                                                    url = suggestion.url,
                                                    source = suggestion.source,
                                                    name = suggestion.name,
                                                    creatorId = suggestion.id,
                                                )
                                            } else {
                                                followSuggestion(suggestion)
                                            }
                                        },
                                        onWatchVideo = { item ->
                                            focusManager.clearFocus()
                                            model.openExternalVideo(
                                                url = item.url,
                                                source = item.source,
                                                title = item.title,
                                            )
                                        },
                                    )
                                }
                            }

                            // Dynamically ordered sections by query relevance + popularity
                            orderedTopSections.forEach { section ->
                                when (section) {
                                    TopSectionKind.Catalog -> {
                                        if (showCatalogPreview) {
                                            item(key = "top-catalog-head") {
                                                SectionHeader(
                                                    title = if (catalogItems.isNotEmpty()) "Movies & TV (${catalogItems.size})" else "Movies & TV",
                                                    actionLabel = if (catalogItems.size > 3) "See all ›" else null,
                                                    onAction = { openScope(SearchScope.MoviesTv) },
                                                )
                                            }
                                            if (catalogBusy && catalogItems.isEmpty()) {
                                                item(key = "top-catalog-loading") {
                                                    Row(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(horizontal = 20.dp),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                                    ) {
                                                        CircularProgressIndicator(
                                                            color = Brand,
                                                            strokeWidth = 2.dp,
                                                            modifier = Modifier.size(16.dp),
                                                        )
                                                        Text("Searching movies & TV…", color = Dim, fontSize = 13.sp)
                                                    }
                                                }
                                            }
                                            if (catalogItems.isNotEmpty()) {
                                                item(key = "top-catalog-items") {
                                                    Column(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(horizontal = 20.dp),
                                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                                    ) {
                                                        catalogItems.take(3).forEach { catItem ->
                                                            SearchCatalogTitleRow(
                                                                item = catItem,
                                                                onOpen = {
                                                                    focusManager.clearFocus()
                                                                    selectedCatalogCinema = catItem.toCinemaDiscoverItem()
                                                                },
                                                                onPlay = {
                                                                    focusManager.clearFocus()
                                                                    if (catItem.isSeries) {
                                                                        selectedCatalogCinema = catItem.toCinemaDiscoverItem()
                                                                    } else {
                                                                        model.playAnyTitle(
                                                                            id = catItem.id,
                                                                            imdbId = catItem.imdbId,
                                                                            type = catItem.type,
                                                                            title = catItem.title,
                                                                            year = catItem.year,
                                                                        )
                                                                    }
                                                                },
                                                                onSources = {
                                                                    focusManager.clearFocus()
                                                                    if (catItem.isSeries) {
                                                                        selectedCatalogCinema = catItem.toCinemaDiscoverItem()
                                                                    } else {
                                                                        model.openSourcesPicker(
                                                                            id = catItem.id,
                                                                            imdbId = catItem.imdbId,
                                                                            type = catItem.type,
                                                                            title = catItem.title,
                                                                            year = catItem.year,
                                                                        )
                                                                    }
                                                                },
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    TopSectionKind.Music -> {
                                        if (showMusicPreview) {
                                            item(key = "top-music-head") {
                                                SectionHeader(
                                                    title = "Music",
                                                    actionLabel = if (musicCount > 0) "All music →" else null,
                                                    onAction = { openScope(SearchScope.Music) },
                                                )
                                            }
                                            if (musicBusy && musicCount == 0) {
                                                item(key = "top-music-loading") {
                                                    Row(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(horizontal = 20.dp),
                                                        verticalAlignment = Alignment.CenterVertically,
                                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                                    ) {
                                                        CircularProgressIndicator(
                                                            color = Brand,
                                                            strokeWidth = 2.dp,
                                                            modifier = Modifier.size(16.dp),
                                                        )
                                                        Text("Finding artists, songs & albums…", color = Dim, fontSize = 13.sp)
                                                    }
                                                }
                                            }
                                            if (musicResult.artists.isNotEmpty()) {
                                                item(key = "top-music-artists") {
                                                    LazyRow(
                                                        contentPadding = PaddingValues(horizontal = 20.dp),
                                                        horizontalArrangement = Arrangement.spacedBy(14.dp),
                                                    ) {
                                                        items(musicResult.artists.take(6), key = { "top-ytm-art-${it.browseId}" }) { artist ->
                                                            YtmArtistChipCard(
                                                                artist = artist,
                                                                onClick = {
                                                                    focusManager.clearFocus()
                                                                    model.openExternalArtist(artist.browseId, artist.name, artist.artUrl)
                                                                },
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                            if (musicResult.songs.isNotEmpty()) {
                                                item(key = "top-music-songs") {
                                                    Column(
                                                        modifier = Modifier.padding(horizontal = 20.dp),
                                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                                    ) {
                                                        val previewSongs = musicResult.songs.take(4)
                                                        previewSongs.forEachIndexed { idx, song ->
                                                            val inLib = "${fold(song.artist)}|${fold(song.title)}" in ownedTrackSignatures
                                                            val songId = canonicalSongId(song.title, song.artist, externalVideoId = song.videoId)
                                                            val isActive = isMatchingExternalTrack(musicState.currentTrack, song)
                                                            YtmSongListRow(
                                                                song = song,
                                                                indexLabel = null,
                                                                inLibrary = inLib,
                                                                isActive = isActive,
                                                                isBuffering = isActive && musicState.buffering && musicState.playing,
                                                                isPlaying = isActive && musicState.playing,
                                                                liked = songId in likedIds,
                                                                onToggleLike = { model.toggleLikeYtmSong(song) },
                                                                onPlay = {
                                                                    focusManager.clearFocus()
                                                                    model.playYtmSongList(previewSongs, startIndex = idx, sourceLabel = trimmed, shuffleOn = false)
                                                                },
                                                                onSave = { model.saveYtmSongToLibrary(song) },
                                                                onLongClick = {
                                                                    focusManager.clearFocus()
                                                                    model.openTrackMenu(
                                                                        TrackMenuTarget(
                                                                            title = song.title,
                                                                            artist = song.artist,
                                                                            artistBrowseId = song.artistBrowseId,
                                                                            album = song.album,
                                                                            albumBrowseId = song.albumBrowseId,
                                                                            videoId = song.videoId,
                                                                            durationText = song.durationText,
                                                                            playsText = song.playsText,
                                                                            artUrl = song.artUrl,
                                                                            inLibrary = inLib,
                                                                            isExternal = true,
                                                                            ytmSong = song,
                                                                        ),
                                                                    )
                                                                },
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                            if (musicResult.albums.isNotEmpty()) {
                                                item(key = "top-music-albums") {
                                                    LazyRow(
                                                        contentPadding = PaddingValues(horizontal = 20.dp),
                                                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                                                    ) {
                                                        items(musicResult.albums.take(6), key = { "top-ytm-alb-${it.browseId}" }) { alb ->
                                                            YtmAlbumCard(
                                                                album = alb,
                                                                onClick = {
                                                                    focusManager.clearFocus()
                                                                    model.openExternalAlbum(alb.browseId, alb.title, alb.artist, alb.artUrl)
                                                                },
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    TopSectionKind.Creators -> {
                                        if (showCreatorsPreview) {
                                            item(key = "top-creators") {
                                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                                    SectionHeader(
                                                        title = "Creators",
                                                        actionLabel = if (creatorSuggestions.isNotEmpty()) "All creators →" else null,
                                                        onAction = { openScope(SearchScope.Creators) },
                                                    )
                                                    Column(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .padding(horizontal = 20.dp)
                                                            .cardSurface(CardShape)
                                                            .padding(vertical = 4.dp),
                                                    ) {
                                                        if (creatorSuggestBusy && creatorSuggestions.isEmpty()) {
                                                            Row(
                                                                modifier = Modifier
                                                                    .fillMaxWidth()
                                                                    .padding(horizontal = 14.dp, vertical = 10.dp),
                                                                verticalAlignment = Alignment.CenterVertically,
                                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                                            ) {
                                                                CircularProgressIndicator(
                                                                    color = Brand,
                                                                    strokeWidth = 2.dp,
                                                                    modifier = Modifier.size(16.dp),
                                                                )
                                                                Text("Finding creators…", color = Dim, fontSize = 13.sp)
                                                            }
                                                        } else if (creatorSuggestions.isEmpty()) {
                                                            Text(
                                                                text = "No creators match \"$trimmed\".",
                                                                color = Dim,
                                                                fontSize = 13.sp,
                                                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                                                            )
                                                        } else {
                                                            creatorSuggestions.take(3).forEachIndexed { idx, suggestion ->
                                                                if (idx > 0) {
                                                                    HorizontalDivider(thickness = 0.5.dp, color = ListDivider)
                                                                }
                                                                val matchedFollowed = findFollowedCreator(
                                                                    creators = creators,
                                                                    id = suggestion.id,
                                                                    url = suggestion.url,
                                                                    handle = suggestion.handle,
                                                                    source = suggestion.source,
                                                                    name = suggestion.name,
                                                                )
                                                                val alreadyFollowed = matchedFollowed != null ||
                                                                    suggestion.id in followedCreatorIds ||
                                                                    suggestion.url.lowercase(Locale.ROOT) in followedCreatorUrls
                                                                CreatorSuggestionRow(
                                                                    suggestion = suggestion,
                                                                    followed = alreadyFollowed,
                                                                    busy = followBusy,
                                                                    primary = idx == 0,
                                                                    onOpen = if (suggestion.peartubeChannel == null && suggestion.url.isNotBlank()) {
                                                                        {
                                                                            focusManager.clearFocus()
                                                                            model.openCreatorChannel(
                                                                                url = suggestion.url,
                                                                                source = suggestion.source,
                                                                                name = suggestion.name,
                                                                                creatorId = suggestion.id,
                                                                            )
                                                                        }
                                                                    } else {
                                                                        null
                                                                    },
                                                                    onFollow = { followSuggestion(suggestion) },
                                                                    onUnfollow = matchedFollowed?.let { f -> { model.unfollowDiscoverCreator(f.id) } },
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }

                                    TopSectionKind.Library -> {
                                        if (hasLibraryHits) {
                                            item(key = "top-library-head") {
                                                SectionHeader(
                                                    title = "In your library",
                                                    actionLabel = "All library →",
                                                    onAction = { openScope(SearchScope.Library) },
                                                )
                                            }

                                            if (matchedFilms.isNotEmpty()) {
                                                item(key = "top-films") {
                                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                                        Text(
                                                            text = "Movies & TV",
                                                            color = Dim,
                                                            fontSize = 12.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            modifier = Modifier.padding(horizontal = 20.dp),
                                                        )
                                                        LazyRow(
                                                            modifier = Modifier.fillMaxWidth(),
                                                            contentPadding = PaddingValues(horizontal = 20.dp),
                                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                                        ) {
                                                            items(matchedFilms.take(4), key = { "top-film-${it.key}" }) { tile ->
                                                                LibraryPosterGridCard(
                                                                    tile = tile,
                                                                    onOpen = { onOpenTitle(tile.key) },
                                                                    onLongClick = {
                                                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                                        model.openPeek(PeekTarget.LibraryTitle(tile))
                                                                    },
                                                                    modifier = Modifier.width(116.dp),
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                            }

                                            if (matchedAlbums.isNotEmpty()) {
                                                item(key = "top-albums") {
                                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                                        Text(
                                                            text = "Albums",
                                                            color = Dim,
                                                            fontSize = 12.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            modifier = Modifier.padding(horizontal = 20.dp),
                                                        )
                                                        LazyRow(
                                                            modifier = Modifier.fillMaxWidth(),
                                                            contentPadding = PaddingValues(horizontal = 20.dp),
                                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                                        ) {
                                                            items(matchedAlbums.take(4), key = { "top-alb-${it.key}" }) { album ->
                                                                AlbumShelfCard(
                                                                    album = album,
                                                                    onOpen = { onOpenAlbum(album.key) },
                                                                    onPlay = {
                                                                        val list = album.toTrackItems()
                                                                        if (list.isNotEmpty()) {
                                                                            model.music.playTrackList(
                                                                                list,
                                                                                -1,
                                                                                album.album.ifBlank { album.title },
                                                                                shuffleOn = false,
                                                                            )
                                                                        }
                                                                    },
                                                                    onLongClick = {
                                                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                                        model.openPeek(PeekTarget.LibraryAlbum(album))
                                                                    },
                                                                    modifier = Modifier.width(126.dp),
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                            }

                                            if (matchedTracks.isNotEmpty()) {
                                                val previewTracks = matchedTracks.take(4)
                                                item(key = "top-tracks") {
                                                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                                        Text(
                                                            text = "Tracks",
                                                            color = Dim,
                                                            fontSize = 12.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                            modifier = Modifier.padding(horizontal = 20.dp, vertical = 2.dp),
                                                        )
                                                        previewTracks.forEachIndexed { idx, row ->
                                                            SearchTrackRow(
                                                                row = row,
                                                                active = row.item.matches(activeKey),
                                                                showDivider = idx < previewTracks.lastIndex,
                                                                onClick = {
                                                                    model.music.playTrackList(
                                                                        previewTracks.map { it.toTrackItem() },
                                                                        idx,
                                                                        "Search · $trimmed",
                                                                    )
                                                                },
                                                            )
                                                        }
                                                    }
                                                }
                                            }

                                            if (matchedClips.isNotEmpty()) {
                                                item(key = "top-clips") {
                                                    Column(
                                                        modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                                    ) {
                                                        Text(
                                                            text = "Videos",
                                                            color = Dim,
                                                            fontSize = 12.sp,
                                                            fontWeight = FontWeight.SemiBold,
                                                        )
                                                        matchedClips.take(4).forEach { tile ->
                                                            SearchClipRow(
                                                                tile = tile,
                                                                onOpen = { onOpenTitle(tile.key) },
                                                                onLongClick = {
                                                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                                    model.openPeek(PeekTarget.LibraryTitle(tile))
                                                                },
                                                            )
                                                        }
                                                    }
                                                }
                                            }
                                        }
                                    }

                                     TopSectionKind.Videos -> {
                                         if (searchExternalVideos.isNotEmpty()) {
                                             item(key = "top-extvid-head") {
                                                 SectionHeader(
                                                     title = "Videos (${searchExternalVideos.size})",
                                                     actionLabel = if (searchExternalVideos.size > 3) "See all ›" else null,
                                                     onAction = { openScope(SearchScope.Videos) },
                                                 )
                                             }
                                             itemsIndexed(
                                                 searchExternalVideos.take(3),
                                                 key = { idx, item -> "top-extvid-${item.id}-$idx" },
                                             ) { _, item ->
                                                val inLib = item.inLibrary ||
                                                    (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in libraryIds)
                                                val isAdding = item.id in submittingIds ||
                                                    (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in activeAcquireIds)
                                                Box(Modifier.padding(horizontal = 20.dp)) {
                                                    SearchExternalVideoCard(
                                                        item = item,
                                                        apiUrl = apiUrl,
                                                        inLibrary = inLib,
                                                        isAdding = isAdding,
                                                        onWatch = {
                                                            model.openExternalVideo(
                                                                url = item.url,
                                                                source = item.source,
                                                                title = item.title,
                                                            )
                                                        },
                                                        onSave = { model.addDiscoverItemToLibrary(item) },
                                                        onOpenCreator = if (item.creatorUrl.isNotBlank() || item.creatorId.isNotBlank()) {
                                                            {
                                                                model.openCreatorChannel(
                                                                    url = item.creatorUrl,
                                                                    source = item.source,
                                                                    name = item.creatorName,
                                                                    creatorId = item.creatorId,
                                                                )
                                                            }
                                                        } else {
                                                            null
                                                        },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            if (activeQuery.length >= 2) {
                                item(key = "top-soulseek") {
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        SearchCompactActionPill(label = "Soulseek", onClick = { model.openSoulseekSearch(activeQuery) })
                                    }
                                }
                            }
                            val anyTopSearchBusy = searchDispatchPending ||
                                catalogBusy ||
                                musicBusy ||
                                creatorSuggestBusy ||
                                searchExternalVideosBusy
                            val noTopResultsYet = !hasLibraryHits &&
                                catalogItems.isEmpty() &&
                                musicCount == 0 &&
                                creatorSuggestions.isEmpty() &&
                                searchExternalVideos.isEmpty()
                            if (noTopResultsYet && anyTopSearchBusy) {
                                item(key = "top-loading-all") {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 20.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        CircularProgressIndicator(
                                            color = Brand,
                                            strokeWidth = 2.dp,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        val pendingLabel = if (searchDispatchPending) trimmed else activeQuery
                                        Text(
                                            text = "Searching for \"$pendingLabel\"…",
                                            color = Dim,
                                            fontSize = 13.sp,
                                        )
                                    }
                                }
                            } else if (noTopResultsYet) {
                                item(key = "top-empty-all") {
                                    Text(
                                        text = if (activeQuery.length < 2) {
                                            "Type at least two characters to search."
                                        } else {
                                            "No results found for \"$activeQuery\"."
                                        },
                                        color = Dim,
                                        fontSize = 13.sp,
                                        modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                                    )
                                }
                            }
                        }
                    }

                    SearchScope.MoviesTv -> {
                        // A query the catalog was not asked about (a link, a creator handle) has no catalog state.
                        val catalogStatus = if (!catalogMatch && !searchDispatchPending) null else SearchRanking.catalogSearchStatus(
                            query = activeQuery,
                            busy = catalogBusy || searchDispatchPending,
                            error = catalogSearch.error.takeIf { catalogMatch },
                            note = catalogSearch.note.takeIf { catalogMatch },
                            hasCatalogTitles = rankedCatalogItems.isNotEmpty(),
                            hasAnyTitles = watchHits.isNotEmpty(),
                        )
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 8.dp, bottom = bottomPadding),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (watchHits.isNotEmpty()) {
                                item("watch-heading") { SearchSection("Movies and shows") }
                            }
                            // The catalog's state shows above library matches too, so a library hit never hides it.
                            catalogStatus?.let { status ->
                                item(key = "movietv-status") {
                                    if (status.loading) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            CircularProgressIndicator(color = Brand, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                                            Text(status.text, color = Dim, fontSize = 13.sp)
                                        }
                                    } else if (status.failed) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            Text(status.text, color = Danger, fontSize = 13.sp, modifier = Modifier.weight(1f))
                                            QuietActionButton(text = "Retry", onClick = { model.searchExternalCatalog(activeQuery) })
                                        }
                                    } else {
                                        Text(
                                            text = status.text,
                                            color = Dim,
                                            fontSize = 13.sp,
                                            modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                                        )
                                    }
                                }
                            }
                            items(watchHits, key = { hit ->
                                when (hit) {
                                    is WatchSearchHit.Library -> "watch-library-${hit.tile.key}"
                                    is WatchSearchHit.Catalog -> "movietv-${hit.item.id}"
                                }
                            }) { hit ->
                                when (hit) {
                                    is WatchSearchHit.Library -> SearchFilmCard(hit.tile, model) {
                                        focusManager.clearFocus()
                                        onOpenTitle(hit.tile.key)
                                    }
                                    is WatchSearchHit.Catalog -> Box(Modifier.padding(horizontal = 20.dp)) {
                                        val catItem = hit.item
                                        SearchCatalogTitleRow(
                                            item = catItem,
                                            onOpen = {
                                                focusManager.clearFocus()
                                                selectedCatalogCinema = catItem.toCinemaDiscoverItem()
                                            },
                                            onPlay = {
                                                focusManager.clearFocus()
                                                if (catItem.isSeries) {
                                                    selectedCatalogCinema = catItem.toCinemaDiscoverItem()
                                                } else {
                                                    model.playAnyTitle(
                                                        id = catItem.id,
                                                        imdbId = catItem.imdbId,
                                                        type = catItem.type,
                                                        title = catItem.title,
                                                        year = catItem.year,
                                                    )
                                                }
                                            },
                                            onSources = {
                                                focusManager.clearFocus()
                                                if (catItem.isSeries) {
                                                    selectedCatalogCinema = catItem.toCinemaDiscoverItem()
                                                } else {
                                                    model.openSourcesPicker(
                                                        id = catItem.id,
                                                        imdbId = catItem.imdbId,
                                                        type = catItem.type,
                                                        title = catItem.title,
                                                        year = catItem.year,
                                                    )
                                                }
                                            },
                                        )
                                    }
                                }
                            }
                            otherRooms()
                        }
                    }

                    SearchScope.Creators, SearchScope.Videos -> {
                        val showChannels = searchScope == SearchScope.Creators
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 8.dp, bottom = bottomPadding),
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            val hasResults = (showChannels && creatorSuggestions.isNotEmpty()) ||
                                matchedClips.isNotEmpty() || searchExternalVideos.isNotEmpty()
                            if (showChannels && matchedArtist != null) {
                                item("artist-hint") {
                                    SearchRoomHint(SearchScope.Music, "${matchedArtist.name} is an artist.", openScope)
                                }
                            }
                            if (!hasResults) {
                                item("videos-status") {
                                    val label = if (showChannels) "channels or videos" else "videos"
                                    val text = when {
                                        !searchable -> "Type at least two characters to search."
                                        searchDispatchPending || searchExternalVideosBusy || (showChannels && creatorSuggestBusy) ->
                                            "Searching for \"$activeQuery\"…"
                                        else -> "No $label found for \"$activeQuery\"."
                                    }
                                    Text(text, color = Dim, fontSize = 14.sp, modifier = Modifier.padding(horizontal = 20.dp, vertical = 10.dp))
                                }
                            }
                            if (showChannels && creatorSuggestions.isNotEmpty()) {
                                item("channels-heading") { SearchSection("Channels") }
                                itemsIndexed(creatorSuggestions, key = { index, c -> "channel-${c.id}-$index" }) { _, suggestion ->
                                    val followed = findFollowedCreator(
                                        creators, suggestion.id, suggestion.url, suggestion.handle, suggestion.source, suggestion.name,
                                    )
                                    Box(Modifier.padding(horizontal = 8.dp)) {
                                        CreatorSuggestionRow(
                                            suggestion = suggestion,
                                            followed = followed != null || suggestion.id in followedCreatorIds ||
                                                suggestion.url.lowercase(Locale.ROOT) in followedCreatorUrls,
                                            busy = followBusy,
                                            onOpen = if (suggestion.peartubeChannel == null && suggestion.url.isNotBlank()) {
                                                {
                                                    focusManager.clearFocus()
                                                    model.openCreatorChannel(
                                                        url = suggestion.url, source = suggestion.source,
                                                        name = suggestion.name, creatorId = suggestion.id,
                                                    )
                                                }
                                            } else null,
                                            onFollow = { followSuggestion(suggestion) },
                                            onUnfollow = followed?.let { f -> { model.unfollowDiscoverCreator(f.id) } },
                                        )
                                    }
                                }
                            }
                            if (matchedClips.isNotEmpty() || searchExternalVideos.isNotEmpty()) {
                                item("videos-heading") { SearchSection("Videos") }
                                items(matchedClips, key = { "local-video-${it.key}" }) { tile ->
                                    SearchClipRow(
                                        tile = tile,
                                        onOpen = { focusManager.clearFocus(); onOpenTitle(tile.key) },
                                        onLongClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            model.openPeek(PeekTarget.LibraryTitle(tile))
                                        },
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                    )
                                }
                                itemsIndexed(
                                    searchExternalVideos,
                                    key = { idx, item -> "tab-extvid-${item.id}-$idx" },
                                ) { _, item ->
                                    val inLib = item.inLibrary ||
                                        (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in libraryIds)
                                    val isAdding = item.id in submittingIds ||
                                        (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in activeAcquireIds)
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        SearchExternalVideoCard(
                                            item = item,
                                            compact = showChannels,
                                            apiUrl = apiUrl,
                                            inLibrary = inLib,
                                            isAdding = isAdding,
                                            onWatch = {
                                                model.openExternalVideo(
                                                    url = item.url,
                                                    source = item.source,
                                                    title = item.title,
                                                )
                                            },
                                            onSave = { model.addDiscoverItemToLibrary(item) },
                                            onOpenCreator = if (item.creatorUrl.isNotBlank() || item.creatorId.isNotBlank()) {
                                                {
                                                    model.openCreatorChannel(
                                                        url = item.creatorUrl,
                                                        source = item.source,
                                                        name = item.creatorName,
                                                        creatorId = item.creatorId,
                                                    )
                                                }
                                            } else {
                                                null
                                            },
                                        )
                                    }
                                }
                            }
                            if (showChannels) otherRooms()
                        }
                    }

                    SearchScope.Music -> {
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 8.dp, bottom = bottomPadding),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            if (matchedArtist != null) {
                                item("music-artist") { SearchArtistCard(matchedArtist, model) }
                            }
                            if (matchedTracks.isNotEmpty()) {
                                item("music-tracks") { SearchSection("Songs") }
                                itemsIndexed(matchedTracks, key = { idx, row -> "music-track-${row.entry.key}-$idx" }) { idx, row ->
                                    SearchTrackRow(
                                        row = row,
                                        active = row.item.matches(activeKey),
                                        showDivider = false,
                                        onClick = {
                                            focusManager.clearFocus()
                                            model.music.playTrackList(matchedTracks.map { it.toTrackItem() }, idx, "Search · $activeQuery")
                                        },
                                        onMore = {
                                            focusManager.clearFocus()
                                            model.openTrackMenu(
                                                TrackMenuTarget(
                                                    title = row.name, artist = row.artist, album = row.albumName,
                                                    albumKey = row.album.key, entryKey = row.entry.key,
                                                    inLibrary = true, isExternal = false, localTrack = row.toTrackItem(),
                                                ),
                                            )
                                        },
                                    )
                                }
                            }
                            if (matchedAlbums.isNotEmpty()) {
                                item("music-albums") { SearchSection("Albums") }
                                items(matchedAlbums, key = { "music-album-${it.key}" }) { album ->
                                    SearchAlbumRow(
                                        album,
                                        onOpen = { focusManager.clearFocus(); onOpenAlbum(album.key) },
                                        onPeek = {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            model.openPeek(PeekTarget.LibraryAlbum(album))
                                        },
                                    )
                                }
                            }
                            if ((musicBusy || searchDispatchPending) && musicCount == 0 && !hasLocalMusic) {
                                item(key = "music-scope-loading") {
                                    Box(
                                        modifier = Modifier.fillMaxWidth().padding(vertical = 48.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        CircularProgressIndicator(color = BrandHover, strokeWidth = 2.5.dp)
                                    }
                                }
                            } else if (musicCount == 0 && !hasLocalMusic) {
                                item(key = "music-scope-empty") {
                                    Text(
                                        text = "No music results for \"$trimmed\".",
                                        color = Dim,
                                        fontSize = 14.sp,
                                        modifier = Modifier.padding(horizontal = 20.dp, vertical = 24.dp),
                                    )
                                }
                            } else {
                                if (musicResult.artists.isNotEmpty()) {
                                    item(key = "music-scope-artists") {
                                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                            SectionHeader(title = "Artists")
                                            LazyRow(
                                                contentPadding = PaddingValues(horizontal = 20.dp),
                                                horizontalArrangement = Arrangement.spacedBy(14.dp),
                                            ) {
                                                items(musicResult.artists, key = { "ms-art-${it.browseId}" }) { artist ->
                                                    YtmArtistChipCard(
                                                        artist = artist,
                                                        onClick = {
                                                            focusManager.clearFocus()
                                                            model.openExternalArtist(artist.browseId, artist.name, artist.artUrl)
                                                        },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                                if (musicResult.songs.isNotEmpty()) {
                                    item(key = "music-scope-songs-head") {
                                        SectionHeader(title = "Songs")
                                    }
                                    itemsIndexed(musicResult.songs, key = { idx, s -> "ms-song-$idx-${s.videoId}" }) { idx, song ->
                                        val inLib = "${fold(song.artist)}|${fold(song.title)}" in ownedTrackSignatures
                                        val songId = canonicalSongId(song.title, song.artist, externalVideoId = song.videoId)
                                        val isActive = isMatchingExternalTrack(musicState.currentTrack, song)
                                        YtmSongListRow(
                                            song = song,
                                            indexLabel = null,
                                            inLibrary = inLib,
                                            isActive = isActive,
                                            isBuffering = isActive && musicState.buffering && musicState.playing,
                                            isPlaying = isActive && musicState.playing,
                                            liked = songId in likedIds,
                                            onToggleLike = { model.toggleLikeYtmSong(song) },
                                            onPlay = {
                                                focusManager.clearFocus()
                                                model.playYtmSongList(musicResult.songs, startIndex = idx, sourceLabel = trimmed, shuffleOn = false)
                                            },
                                            onSave = { model.saveYtmSongToLibrary(song) },
                                            onLongClick = {
                                                focusManager.clearFocus()
                                                model.openTrackMenu(
                                                    TrackMenuTarget(
                                                        title = song.title,
                                                        artist = song.artist,
                                                        artistBrowseId = song.artistBrowseId,
                                                        album = song.album,
                                                        albumBrowseId = song.albumBrowseId,
                                                        videoId = song.videoId,
                                                        durationText = song.durationText,
                                                        playsText = song.playsText,
                                                        artUrl = song.artUrl,
                                                        inLibrary = inLib,
                                                        isExternal = true,
                                                        ytmSong = song,
                                                    ),
                                                )
                                            },
                                            modifier = Modifier.padding(horizontal = 20.dp),
                                        )
                                    }
                                }
                                if (musicResult.albums.isNotEmpty()) {
                                    item(key = "music-scope-albums") {
                                        YtmAlbumCarouselShelf(
                                            title = "Albums",
                                            albums = musicResult.albums,
                                            onOpenAlbum = { alb ->
                                                focusManager.clearFocus()
                                                model.openExternalAlbum(alb.browseId, alb.title, alb.artist, alb.artUrl)
                                            },
                                        )
                                    }
                                }
                            }
                            otherRooms()
                        }
                    }

                    SearchScope.Lossless -> {
                        var expandedLosslessKeys by remember(activeQuery) { mutableStateOf(setOf<String>()) }
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            item(key = "lossless-browser-cta") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 20.dp)
                                        .clip(CardShape)
                                        .background(CardElevated)
                                        .border(0.75.dp, Brand.copy(alpha = 0.45f), CardShape)
                                        .clickable { model.openSoulseekSearch(activeQuery) }
                                        .padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            text = "Soulseek · Lossless Browser",
                                            color = Ink,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                        Text(
                                            text = "Filter FLAC / 24-bit, inspect track files, and browse peer shelves",
                                            color = Dim,
                                            fontSize = 12.sp,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    SearchCompactActionPill(
                                        label = "Open",
                                        onClick = { model.openSoulseekSearch(activeQuery) },
                                        containerColor = CardBg,
                                    )
                                }
                            }

                            if (!soulseekConfigured) {
                                item(key = "lossless-signin-hint") {
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 20.dp)
                                            .cardSurface(CardShape)
                                            .padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            "Sign in to Soulseek in Settings to search peer shelves.",
                                            color = Dim,
                                            fontSize = 12.sp,
                                            modifier = Modifier.weight(1f),
                                        )
                                        TextButton(onClick = { model.pushScreen(Screen.Settings) }) {
                                            Text("Settings", color = Brand, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                }
                            }

                            when {
                                activeQuery.length < 2 -> item(key = "lossless-short") {
                                    Text(
                                        text = "Type at least two characters to search Soulseek for lossless albums.",
                                        color = Dim,
                                        fontSize = 13.sp,
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                    )
                                }
                                !askedSoulseek -> item(key = "lossless-prompt") {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 20.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        Text(
                                            text = "Search Soulseek peers for \"$activeQuery\"",
                                            color = Dim,
                                            fontSize = 13.sp,
                                            modifier = Modifier.weight(1f),
                                        )
                                        SearchCompactActionPill(
                                            label = "Search",
                                            onClick = { model.searchSoulseek(activeQuery, force = true) },
                                        )
                                    }
                                }
                                soulseekSearch.busy && soulseekSearch.candidates.isEmpty() -> item(key = "lossless-loading") {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        CircularProgressIndicator(
                                            color = Brand,
                                            strokeWidth = 2.dp,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        Text("Searching Soulseek peers…", color = Dim, fontSize = 13.sp)
                                    }
                                }
                                soulseekSearch.error != null && soulseekSearch.candidates.isEmpty() -> item(key = "lossless-err") {
                                    Column(
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(soulseekSearch.error ?: "Soulseek search failed.", color = Danger, fontSize = 13.sp)
                                        SearchCompactActionPill(
                                            label = "Retry",
                                            onClick = { model.searchSoulseek(activeQuery, force = true) },
                                        )
                                    }
                                }
                                soulseekSearch.candidates.isEmpty() -> item(key = "lossless-empty") {
                                    Text(
                                        text = "No Soulseek folders found for \"$activeQuery\".",
                                        color = Dim,
                                        fontSize = 13.sp,
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                    )
                                }
                                else -> {
                                    itemsIndexed(
                                        soulseekSearch.candidates,
                                        key = { idx, item -> "lossless-slsk-${item.peer}-${item.folder}-$idx" },
                                    ) { idx, item ->
                                        val key = "${item.peer}|${item.folder}|$idx"
                                        val expanded = key in expandedLosslessKeys
                                        Box(Modifier.padding(horizontal = 20.dp)) {
                                            SoulseekBrowserAlbumCard(
                                                item = item,
                                                expanded = expanded,
                                                onToggleExpand = {
                                                    expandedLosslessKeys = if (expanded) {
                                                        expandedLosslessKeys - key
                                                    } else {
                                                        expandedLosslessKeys + key
                                                    }
                                                },
                                                onSaveAlbum = { model.saveSoulseekAlbum(item) },
                                                onSaveTrack = { filePath -> model.saveSoulseekTrack(item, filePath) },
                                                onBrowseShelf = { model.openShelf(item.peer) },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    SearchScope.Library -> {
                        if (!hasLibraryHits) {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxWidth()
                                    .padding(horizontal = 28.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = "No matches in your library for \"$trimmed\".",
                                    color = Dim,
                                    fontSize = 14.sp,
                                    textAlign = TextAlign.Center,
                                )
                            }
                        } else {
                            LazyColumn(
                                modifier = Modifier.weight(1f).fillMaxWidth(),
                                contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
                                verticalArrangement = Arrangement.spacedBy(18.dp),
                            ) {
                                if (matchedFilms.isNotEmpty()) {
                                    item(key = "lib-films") {
                                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            SectionHeader("Movies & TV (${matchedFilms.size})")
                                            LazyRow(
                                                modifier = Modifier.fillMaxWidth(),
                                                contentPadding = PaddingValues(horizontal = 20.dp),
                                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                                            ) {
                                                items(matchedFilms.take(20), key = { "lf-${it.key}" }) { tile ->
                                                    LibraryPosterGridCard(
                                                        tile = tile,
                                                        onOpen = { onOpenTitle(tile.key) },
                                                        onLongClick = {
                                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                            model.openPeek(PeekTarget.LibraryTitle(tile))
                                                        },
                                                        modifier = Modifier.width(120.dp),
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }

                                if (matchedAlbums.isNotEmpty()) {
                                    item(key = "lib-albums") {
                                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                            SectionHeader("Albums (${matchedAlbums.size})")
                                            LazyRow(
                                                modifier = Modifier.fillMaxWidth(),
                                                contentPadding = PaddingValues(horizontal = 20.dp),
                                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                                            ) {
                                                items(matchedAlbums.take(20), key = { "la-${it.key}" }) { album ->
                                                    AlbumShelfCard(
                                                        album = album,
                                                        onOpen = { onOpenAlbum(album.key) },
                                                        onPlay = {
                                                            val list = album.toTrackItems()
                                                            if (list.isNotEmpty()) {
                                                                model.music.playTrackList(
                                                                    list,
                                                                    -1,
                                                                    album.album.ifBlank { album.title },
                                                                    shuffleOn = false,
                                                                )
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
                                }

                                if (matchedTracks.isNotEmpty()) {
                                    val shownTracks = matchedTracks.take(25)
                                    item(key = "lib-tracks-head") {
                                        SectionHeader("Tracks (${matchedTracks.size})")
                                    }
                                    itemsIndexed(shownTracks, key = { idx, r -> "lt-${r.entry.key}-$idx" }) { idx, row ->
                                        SearchTrackRow(
                                            row = row,
                                            active = row.item.matches(activeKey),
                                            showDivider = idx < shownTracks.lastIndex,
                                            onClick = {
                                                model.music.playTrackList(
                                                    shownTracks.map { it.toTrackItem() },
                                                    idx,
                                                    "Search · $trimmed",
                                                )
                                            },
                                        )
                                    }
                                }

                                if (matchedClips.isNotEmpty()) {
                                    item(key = "lib-clips-head") {
                                        SectionHeader("Videos (${matchedClips.size})")
                                    }
                                    items(matchedClips.take(20), key = { "lc-${it.key}" }) { tile ->
                                        SearchClipRow(
                                            tile = tile,
                                            onOpen = { onOpenTitle(tile.key) },
                                            onLongClick = {
                                                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                model.openPeek(PeekTarget.LibraryTitle(tile))
                                            },
                                            modifier = Modifier.padding(horizontal = 20.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }

                    SearchScope.Sources -> {
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            item(key = "sources-controls") {
                                LazyRow(
                                    modifier = Modifier.fillMaxWidth(),
                                    contentPadding = PaddingValues(horizontal = 20.dp),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    items(SearchSource.entries, key = { "src-toggle-${it.name}" }) { src ->
                                        SearchSourcePill(
                                            label = src.label,
                                            selected = src in selectedSources,
                                            onClick = { model.toggleSearchSource(src) },
                                        )
                                    }
                                    if (trimmed.length >= 2 && !sourcesBusy) {
                                        item(key = "src-refresh") {
                                            SearchCompactActionPill(
                                                label = if (askedSources) "Refresh" else "Search",
                                                onClick = { model.searchSources(activeQuery, selectedSources) },
                                            )
                                        }
                                    }
                                }
                            }

                            if (SearchSource.Soulseek in selectedSources && !soulseekConfigured) {
                                item(key = "sources-soulseek-hint") {
                                    Row(
                                        Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 20.dp)
                                            .cardSurface(CardShape)
                                            .padding(horizontal = 12.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            "Sign in to Soulseek in Settings to search peer shelves.",
                                            color = Dim,
                                            fontSize = 12.sp,
                                            modifier = Modifier.weight(1f),
                                        )
                                        TextButton(onClick = { model.pushScreen(Screen.Settings) }) {
                                            Text("Settings", color = Brand, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                                        }
                                    }
                                }
                            }

                            item(key = "sources-status") {
                                Column(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    when {
                                        trimmed.length < 2 -> Text(
                                            "Type at least two characters to search sources.",
                                            color = Dim,
                                            fontSize = 13.sp,
                                        )
                                        !askedSources -> Text(
                                            "Tap Search to query your selected sources.",
                                            color = Dim,
                                            fontSize = 13.sp,
                                        )
                                        sourceSearch.busy -> Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            CircularProgressIndicator(
                                                color = Brand,
                                                strokeWidth = 2.dp,
                                                modifier = Modifier.size(16.dp),
                                            )
                                            Text("Searching sources…", color = Dim, fontSize = 13.sp)
                                        }
                                        sourceSearch.error != null -> Text(
                                            sourceSearch.error ?: "",
                                            color = Danger,
                                            fontSize = 13.sp,
                                        )
                                        sourceSearch.result.isEmpty && searchExternalVideos.isEmpty() && sourceSearch.result.errors.isEmpty() -> Text(
                                            "No results from the selected sources for \"$trimmed\".",
                                            color = Dim,
                                            fontSize = 13.sp,
                                        )
                                    }
                                    if (askedSources && sourceSearch.result.errors.isNotEmpty()) {
                                        sourceSearch.result.errors.forEach { (srcName, msg) ->
                                            Text(
                                                "${srcName.replaceFirstChar { it.uppercase() }}: $msg",
                                                color = Warn,
                                                fontSize = 12.sp,
                                            )
                                        }
                                    }
                                }
                            }

                            if (askedSources && SearchSource.Soulseek in selectedSources && sourceSearch.result.soulseek.isNotEmpty()) {
                                item(key = "src-slsk-head") {
                                    SectionHeader("Soulseek (${sourceSearch.result.soulseek.size})")
                                }
                                itemsIndexed(
                                    sourceSearch.result.soulseek.take(20),
                                    key = { idx, item -> "slsk-${item.peer}-${item.folder}-$idx" },
                                ) { _, item ->
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        SoulseekResultCard(
                                            item = item,
                                            onSave = { model.saveSoulseekAlbum(item) },
                                            onBrowseShelf = { model.openShelf(item.peer) },
                                        )
                                    }
                                }
                            }

                            if (askedSources && SearchSource.YouTube in selectedSources && sourceSearch.result.youtube.isNotEmpty()) {
                                item(key = "src-yt-head") {
                                    SectionHeader("YouTube (${sourceSearch.result.youtube.size})")
                                }
                                itemsIndexed(
                                    sourceSearch.result.youtube.take(20),
                                    key = { idx, item -> "yt-${item.videoId}-$idx" },
                                ) { _, item ->
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        val plan = remember(item.videoId, item.title, item.channel) {
                                            smartParseYouTubeCandidate(item)
                                        }
                                        YouTubeResultCard(
                                            item = item,
                                            musicState = musicState,
                                            onWatch = {
                                                model.openExternalVideo(
                                                    url = item.url,
                                                    source = "youtube",
                                                    title = item.title,
                                                )
                                            },
                                            onStream = {
                                                model.streamFullSong(
                                                    id = "yt:${item.videoId}",
                                                    title = plan.title,
                                                    artist = plan.artist,
                                                    album = plan.album,
                                                    artUrl = "https://i.ytimg.com/vi/${item.videoId}/hqdefault.jpg",
                                                    videoId = item.videoId,
                                                    sourceLabel = "Streaming · YouTube",
                                                )
                                            },
                                            onSave = {
                                                model.saveYouTubeTrack(
                                                    candidate = item,
                                                    artist = plan.artist,
                                                    album = plan.album.ifBlank { plan.title },
                                                )
                                            },
                                            onEdit = { pendingYouTubeSave = item },
                                        )
                                    }
                                }
                            }

                            if (askedSources && SearchSource.SoundCloud in selectedSources && sourceSearch.result.soundcloud.isNotEmpty()) {
                                item(key = "src-sc-head") {
                                    SectionHeader("SoundCloud (${sourceSearch.result.soundcloud.size})")
                                }
                                itemsIndexed(
                                    sourceSearch.result.soundcloud.take(20),
                                    key = { idx, item -> "sc-${item.trackId}-$idx" },
                                ) { _, item ->
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        SoundCloudResultCard(
                                            item = item,
                                            onSave = { model.saveSoundCloudTrack(item) },
                                        )
                                    }
                                }
                            }

                            if (askedSources && SearchSource.Rumble in selectedSources && sourceSearch.result.rumble.isNotEmpty()) {
                                item(key = "src-rmb-head") {
                                    SectionHeader("Rumble (${sourceSearch.result.rumble.size})")
                                }
                                itemsIndexed(
                                    sourceSearch.result.rumble.take(20),
                                    key = { idx, item -> "rmb-${item.rumbleId}-$idx" },
                                ) { _, item ->
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        RumbleResultCard(
                                            item = item,
                                            apiUrl = apiUrl,
                                            onWatch = {
                                                model.openExternalVideo(
                                                    url = item.url,
                                                    source = "rumble",
                                                    title = item.title,
                                                )
                                            },
                                            onSaveVideo = { model.saveRumbleItem(item, audioOnly = false) },
                                            onSaveAudio = { model.saveRumbleItem(item, audioOnly = true) },
                                        )
                                    }
                                }
                            }

                            if (searchExternalVideos.isNotEmpty()) {
                                item(key = "src-extvid-head") {
                                    SectionHeader("Odysee & PeerTube (${searchExternalVideos.size})")
                                }
                                itemsIndexed(
                                    searchExternalVideos.take(20),
                                    key = { idx, item -> "extvid-${item.id}-$idx" },
                                ) { _, item ->
                                    val inLib = item.inLibrary ||
                                        (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in libraryIds)
                                    val isAdding = item.id in submittingIds ||
                                        (item.acquireId.isNotBlank() && item.acquireId.lowercase(Locale.ROOT) in activeAcquireIds)
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        SearchExternalVideoCard(
                                            item = item,
                                            apiUrl = apiUrl,
                                            inLibrary = inLib,
                                            isAdding = isAdding,
                                            onWatch = {
                                                model.openExternalVideo(
                                                    url = item.url,
                                                    source = item.source,
                                                    title = item.title,
                                                )
                                            },
                                            onSave = { model.addDiscoverItemToLibrary(item) },
                                            onOpenCreator = if (item.creatorUrl.isNotBlank() || item.creatorId.isNotBlank()) {
                                                {
                                                    model.openCreatorChannel(
                                                        url = item.creatorUrl,
                                                        source = item.source,
                                                        name = item.creatorName,
                                                        creatorId = item.creatorId,
                                                    )
                                                }
                                            } else {
                                                null
                                            },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    SearchScope.Relays -> {
                        LazyColumn(
                            modifier = Modifier.weight(1f).fillMaxWidth(),
                            contentPadding = PaddingValues(top = 6.dp, bottom = bottomPadding),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            item(key = "relays-header") {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Text(
                                        text = if (relaysCount > 0) "Relays & Magnets ($relaysCount)" else "Relays & Magnets",
                                        color = Ink,
                                        fontSize = 17.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        letterSpacing = (-0.2).sp,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (trimmed.length >= 2 && !relaysBusy) {
                                        SearchCompactActionPill(
                                            label = if (askedRelays || askedUnified) "Ask again" else "Ask relays",
                                            onClick = {
                                                model.searchGlobal(activeQuery)
                                                model.searchUnifiedExternal(activeQuery)
                                            },
                                        )
                                    }
                                }
                            }

                            val statusNote = when {
                                trimmed.length < 2 -> "Type at least two characters to ask other relays."
                                !askedRelays && !askedUnified -> "Ask other relays and the P2P magnet index for \"$trimmed\"."
                                askedRelays && global.error != null && unifiedTotalCount == 0 -> global.error
                                askedUnified && unifiedExternal.error != null && relaysCount == 0 -> unifiedExternal.error
                                relaysCount == 0 && !relaysBusy -> "No relay or magnet hits yet. Answers can take a few seconds."
                                else -> null
                            }

                            if (relaysBusy && relaysCount == 0) {
                                item(key = "relays-busy") {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        CircularProgressIndicator(
                                            color = Brand,
                                            strokeWidth = 2.dp,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        Text("Searching relays & magnet index…", color = Dim, fontSize = 13.sp)
                                    }
                                }
                            } else if (statusNote != null) {
                                item(key = "relays-note") {
                                    Text(
                                        text = statusNote,
                                        color = if ((askedRelays && global.error != null) || (askedUnified && unifiedExternal.error != null)) Danger else Dim,
                                        fontSize = 13.sp,
                                        modifier = Modifier.padding(horizontal = 20.dp),
                                    )
                                }
                            }

                            if (unifiedResult != null && unifiedPearTubeCount > 0) {
                                item(key = "relays-unified-pt-head") {
                                    SectionHeader("PearTube P2P ($unifiedPearTubeCount)")
                                }
                                itemsIndexed(
                                    unifiedResult.peartube.library,
                                    key = { idx, e -> "rel-pt-lib-${e.key}-$idx" },
                                ) { _, entry ->
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        PearTubeLibrarySourceRow(
                                            entry = entry,
                                            onPlay = { model.playEntry(entry) },
                                        )
                                    }
                                }
                                itemsIndexed(
                                    unifiedResult.peartube.global,
                                    key = { idx, hit -> "rel-pt-glob-${hit.id}-${hit.key}-$idx" },
                                ) { _, hit ->
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        PearTubeGlobalSourceRow(
                                            hit = hit,
                                            onPlay = { model.playExternalGlobalHit(hit, usePickerTarget = false) },
                                        )
                                    }
                                }
                            }

                            if (unifiedResult != null && unifiedPlayable.isNotEmpty()) {
                                item(key = "relays-unified-cand-head") {
                                    SectionHeader("Streams & Magnets (${unifiedPlayable.size})")
                                }
                                itemsIndexed(
                                    unifiedPlayable,
                                    key = { idx, cand -> "rel-cand-${cand.id}-$idx" },
                                ) { _, candidate ->
                                    val localTorrentOnly = candidate.kind.equals("magnet", ignoreCase = true) &&
                                        !candidate.cached &&
                                        debridCount == 0
                                    val canSaveRelay = unifiedResult.homeRelayConfigured && !localTorrentOnly
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        ExternalCandidateRow(
                                            candidate = candidate,
                                            homeRelayConfigured = canSaveRelay,
                                            resolving = unifiedExternal.resolvingCandidateId == candidate.id,
                                            saving = unifiedExternal.savingCandidateId == candidate.id,
                                            anyBusy = unifiedExternal.resolvingCandidateId != null || unifiedExternal.savingCandidateId != null,
                                            onPlay = { model.playExternalCandidate(candidate, usePickerTarget = false) },
                                            onSaveDefault = {
                                                model.saveExternalCandidate(
                                                    candidate = candidate,
                                                    target = if (canSaveRelay) "relay" else "local",
                                                    usePickerTarget = false,
                                                )
                                            },
                                            onSaveLocal = if (canSaveRelay) {
                                                {
                                                    model.saveExternalCandidate(
                                                        candidate = candidate,
                                                        target = "local",
                                                        usePickerTarget = false,
                                                    )
                                                }
                                            } else {
                                                null
                                            },
                                        )
                                    }
                                }
                            }

                            if (askedRelays && global.rows.isNotEmpty()) {
                                item(key = "relays-global-head") {
                                    SectionHeader("Relay Network (${global.rows.size})")
                                }
                                itemsIndexed(
                                    global.rows,
                                    key = { idx, row -> "relay-${row.magnetUrl}-$idx" },
                                ) { _, row ->
                                    Box(Modifier.padding(horizontal = 20.dp)) {
                                        RelayHitCard(
                                            row = row,
                                            onPlay = { model.openUriOrKey(row.magnetUrl) },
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

    LaunchedEffect(selectedCatalogCinema) {
        val chosen = selectedCatalogCinema ?: return@LaunchedEffect
        selectedCatalogCinema = null
        model.openCinemaDetail(chosen)
    }

    pendingYouTubeSave?.let { yt ->
        YouTubeSaveDialog(
            candidate = yt,
            onDismiss = { pendingYouTubeSave = null },
            onConfirm = { artist, album, year ->
                pendingYouTubeSave = null
                model.saveYouTubeTrack(yt, artist = artist, album = album, year = year)
            },
        )
    }

    if (scanner) {
        QrScannerSheet(
            onScanned = {
                scanner = false
                if (it.startsWith("peartube:", true) || it.startsWith("http://", true) || it.startsWith("https://", true)) {
                    model.handleSharedText(it)
                } else {
                    model.pairCastByUriOrHost(it)
                }
            },
            onClose = { scanner = false },
        )
    }
}

@Composable
private fun SearchCatalogTitleRow(
    item: CatalogBrowseItem,
    onOpen: () -> Unit,
    onPlay: () -> Unit,
    onSources: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .clickable(onClick = onOpen)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        PosterArt(
            title = item.title,
            year = item.year?.toString().orEmpty(),
            seed = sleeveHash(item.title),
            kindLabel = if (item.isSeries) "TV Show" else "Movie",
            imdb = item.imdbId,
            posterUrlOverride = item.poster.takeIf { it.isNotBlank() },
            cornerRadius = 8.dp,
            borderless = true,
            modifier = Modifier.width(44.dp),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = item.title,
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val metaText = listOfNotNull(
                    item.year?.toString(),
                    if (item.isSeries) "TV Show" else "Movie",
                ).joinToString(" · ")
                Text(metaText, color = Dim, fontSize = 11.5.sp, maxLines = 1)
                if (item.rating.isNotBlank()) {
                    Text("★ ${item.rating}", color = Warn, fontSize = 11.5.sp, fontWeight = FontWeight.SemiBold)
                }
                if (item.inLibrary) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(Accent),
                    )
                }
            }
        }
        Box(
            modifier = Modifier
                .clip(PillShape)
                .background(CardBg)
                .clickable(onClick = onSources)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = if (item.isSeries) "Episodes" else "Sources",
                color = Ink,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.Medium,
            )
        }
        Box(
            modifier = Modifier
                .size(32.dp)
                .clip(CircleShape)
                .background(Pearl)
                .semantics { contentDescription = "Play ${item.title}" }
                .clickable(onClick = onPlay),
            contentAlignment = Alignment.Center,
        ) {
            Icon(PlayIcon, null, tint = PearlInk, modifier = Modifier.size(16.dp))
        }
    }
}

@Composable
private fun SearchScopePill(
    label: String,
    selected: Boolean,
    busy: Boolean,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .clip(PillShape)
            .background(if (selected) Pearl else CardElevated)
            .semantics { this.selected = selected }
            .clickable(onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Text(
            text = label,
            color = if (selected) PearlInk else Dim,
            fontSize = 13.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
        )
        if (busy) {
            CircularProgressIndicator(
                color = if (selected) PearlInk else Brand,
                strokeWidth = 1.5.dp,
                modifier = Modifier.size(11.dp),
            )
        }
    }
}

@Composable
private fun SearchCompactActionPill(
    label: String,
    onClick: () -> Unit,
    containerColor: Color = CardElevated,
) {
    Box(
        modifier = Modifier
            .cardSurface(PillShape, containerColor)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = Pearl,
            fontSize = 12.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun SearchQuickJumpChip(
    label: String,
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    onClick: () -> Unit,
) {
    Row(
        modifier = Modifier
            .clip(PillShape)
            .background(CardBg)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = Ink.copy(alpha = 0.78f),
            modifier = Modifier.size(15.dp),
        )
        Text(
            text = label,
            color = Ink.copy(alpha = 0.86f),
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
        )
    }
}

@Composable
private fun SearchTrackRow(
    row: TrackRow,
    active: Boolean,
    showDivider: Boolean,
    onMore: (() -> Unit)? = null,
    onClick: () -> Unit,
) {
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier
                .fillMaxWidth()
                .clickable(onClick = onClick)
                .padding(horizontal = 20.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AlbumSleeve(
                hue = row.album.hue,
                seed = row.album.seed,
                monogramText = row.album.monogramText,
                artist = row.album.artist,
                albumName = row.albumName,
                cornerRadius = 6.dp,
                fontSize = 11.sp,
                modifier = Modifier.size(38.dp),
            )
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    row.name,
                    color = if (active) Brand else Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    listOfNotNull(row.artist.takeIf { it.isNotBlank() }, row.albumName).joinToString(" · "),
                    color = Dim,
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                musicRipeness(row.entry)?.let { RipenessLabel(it, fontSize = 11.sp) }
            }
            if (onMore != null) CinemaIcon(MoreVertIcon, "More options for ${row.name}", onClick = onMore)
        }
        if (showDivider) {
            HorizontalDivider(
                thickness = 0.5.dp,
                color = ListDivider,
                modifier = Modifier.padding(horizontal = 20.dp),
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SearchClipRow(
    tile: LibraryTile,
    onOpen: () -> Unit,
    onLongClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .combinedClickable(onClick = onOpen, onLongClick = onLongClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                tile.title,
                color = Ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(tileFactsLine(tile), color = Dim, fontSize = 12.sp)
            TitleRipeness(tile)
        }
        Icon(ChevronRightIcon, null, tint = Dim, modifier = Modifier.size(18.dp))
    }
}

@Composable
private fun RelayHitCard(
    row: GlobalHit,
    onPlay: () -> Unit,
) {
    Row(
        Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .padding(start = 14.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                row.title,
                color = Ink,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                "${formatBytes(row.size)} · ${plural(row.relays, "relay", "relays")}",
                color = Dim,
                fontSize = 12.sp,
            )
        }
        TextButton(onClick = onPlay) {
            Text("Play", color = Brand, fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
private fun SearchSourcePill(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .cardSurface(PillShape)
            .then(
                if (selected) Modifier.border(0.75.dp, Brand.copy(alpha = 0.65f), PillShape)
                else Modifier,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = if (selected) Ink else Dim,
            fontSize = 12.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            maxLines = 1,
        )
    }
}

@Composable
fun ShelfDetailScreen(
    model: AppModel,
    peer: String,
    onBack: () -> Unit,
) {
    val state by model.shelfState.collectAsState()
    var filter by remember { mutableStateOf("") }

    val folders = remember(state.shelf, state.peer, peer, filter) {
        val all = if (state.peer == peer) state.shelf?.folders.orEmpty() else emptyList()
        val f = filter.trim()
        if (f.isEmpty()) all
        else all.filter {
            it.displayTitle.contains(f, ignoreCase = true) ||
                it.artist.contains(f, ignoreCase = true) ||
                it.folder.contains(f, ignoreCase = true)
        }
    }

    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        Row(
            Modifier
                .fillMaxWidth()
                .padding(horizontal = 4.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            CinemaIcon(BackIcon, "Back", Ink, onClick = onBack)
            Column(Modifier.weight(1f).padding(horizontal = 4.dp)) {
                Text(peer, color = Ink, fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val count = if (state.peer == peer) state.shelf?.folders?.size ?: 0 else 0
                Text(
                    if (count > 0) "Soulseek shelf · ${plural(count, "folder", "folders")}" else "Soulseek shelf",
                    color = Dim,
                    fontSize = 12.sp,
                )
            }
            CinemaIcon(ReplayIcon, "Refresh shelf", Dim) { model.loadShelf(peer) }
        }
        HorizontalDivider(thickness = 0.5.dp, color = ListDivider)

        OutlinedTextField(
            value = filter,
            onValueChange = { filter = it },
            singleLine = true,
            placeholder = { Text("Filter folders or artists", fontSize = 13.sp) },
            leadingIcon = { Icon(SearchIcon, null, tint = Dim, modifier = Modifier.size(18.dp)) },
            trailingIcon = if (filter.isNotEmpty()) {
                { CinemaIcon(CloseIcon, "Clear filter") { filter = "" } }
            } else null,
            shape = ControlShape,
            colors = fieldColors(),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
        )

        when {
            state.busy && folders.isEmpty() -> {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        CircularProgressIndicator(color = Brand)
                        Text("Browsing $peer's shelf…", color = Dim, fontSize = 14.sp)
                    }
                }
            }
            state.error != null && folders.isEmpty() -> {
                Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(state.error ?: "Could not load shelf.", color = Danger, fontSize = 14.sp)
                        QuietActionButton(text = "Retry", onClick = { model.loadShelf(peer) })
                    }
                }
            }
            folders.isEmpty() -> {
                Box(Modifier.fillMaxSize().padding(24.dp), contentAlignment = Alignment.Center) {
                    Text(
                        if (filter.isNotBlank()) "No folder matches \"$filter\"." else "No shared folders found for $peer.",
                        color = Dim,
                        fontSize = 14.sp,
                    )
                }
            }
            else -> {
                LazyColumn(
                    modifier = Modifier.fillMaxSize(),
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    items(folders, key = { it.folder.ifBlank { "${it.artist}-${it.album}" } }) { folder ->
                        ShelfFolderCard(
                            folder = folder,
                            onSave = { model.saveSoulseekFolder(peer, folder) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SoulseekResultCard(
    item: SoulseekAlbumCandidate,
    onSave: () -> Unit,
    onBrowseShelf: () -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(item.displayTitle, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val artistLine = listOfNotNull(
                    item.artist.takeIf { it.isNotBlank() },
                    item.year.takeIf { it.isNotBlank() },
                    item.peer.takeIf { it.isNotBlank() }?.let { "from $it" },
                ).joinToString(" · ")
                if (artistLine.isNotBlank()) {
                    Text(artistLine, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (item.quality.isNotBlank()) {
                SourceBadge(text = item.quality, highlight = item.quality.startsWith("FLAC", ignoreCase = true))
            }
        }
        val facts = buildList {
            if (item.fileCount > 0) add(plural(item.fileCount, "file", "files"))
            if (item.size > 0L) add(formatBytes(item.size))
            if (item.slotsOpen == true && item.queue == 0) add("Ready now")
            else if (item.queue != null && item.queue > 0) add("Queue ${item.queue}")
        }.joinToString(" · ")
        if (facts.isNotBlank()) {
            Text(facts, color = Dim, fontSize = 12.sp)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PrimaryLightButton(text = "Save album", onClick = onSave)
            if (item.peer.isNotBlank()) {
                QuietActionButton(text = "Browse shelf", onClick = onBrowseShelf, containerColor = CardBg)
            }
        }
    }
}

@Composable
private fun ShelfFolderCard(
    folder: SoulseekShelfFolder,
    onSave: () -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(folder.displayTitle, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (folder.artist.isNotBlank()) {
                    Text(folder.artist, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (folder.quality.isNotBlank()) {
                SourceBadge(text = folder.quality, highlight = folder.quality.startsWith("FLAC", ignoreCase = true))
            }
        }
        val facts = buildList {
            if (folder.fileCount > 0) add(plural(folder.fileCount, "file", "files"))
            if (folder.size > 0L) add(formatBytes(folder.size))
        }.joinToString(" · ")
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(facts, color = Dim, fontSize = 12.sp, modifier = Modifier.weight(1f))
            PrimaryLightButton(text = "Save album", onClick = onSave)
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun YouTubeResultCard(
    item: YouTubeCandidate,
    musicState: MusicState,
    onWatch: () -> Unit,
    onStream: () -> Unit,
    onSave: () -> Unit,
    onEdit: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val isThis = musicState.currentTrack?.key == "ext:yt:${item.videoId}"
    val isPlaying = isThis && musicState.playing
    val isLoading = isThis && musicState.buffering && musicState.playing
    Column(
        Modifier
            .fillMaxWidth()
            .clip(CardShape)
            .background(if (isThis) Brand.copy(alpha = 0.12f) else CardElevated)
            .then(
                if (isThis) Modifier.border(StrokeHairline, Brand.copy(alpha = 0.45f), CardShape)
                else Modifier,
            )
            .combinedClickable(
                onClick = onStream,
                onLongClick = {
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    onEdit()
                },
            )
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(item.title, color = if (isThis) BrandHover else Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SourceBadge(text = item.qualityLabel, highlight = false)
            val meta = listOfNotNull(
                item.channel.takeIf { it.isNotBlank() },
                item.durationSec?.let { clock(it * 1000L) },
            ).joinToString(" · ")
            if (meta.isNotBlank()) {
                Text(meta, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            }
        }
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .size(36.dp)
                    .clip(CircleShape)
                    .background(if (isThis) Brand else Pearl)
                    .clickable(onClick = onStream),
                contentAlignment = Alignment.Center,
            ) {
                when {
                    isLoading -> CircularProgressIndicator(
                        color = BrandOn,
                        strokeWidth = 2.dp,
                        modifier = Modifier.size(16.dp),
                    )
                    isPlaying -> Icon(
                        imageVector = PauseIcon,
                        contentDescription = "Pause stream",
                        tint = BrandOn,
                        modifier = Modifier.size(18.dp),
                    )
                    else -> Icon(
                        imageVector = PlayIcon,
                        contentDescription = "Stream audio",
                        tint = if (isThis) BrandOn else PearlInk,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            PrimaryLightButton(text = "Watch", icon = WatchIcon, onClick = onWatch)
            QuietActionButton(text = "Save", onClick = onSave, containerColor = CardBg)
            QuietActionButton(text = "Edit", onClick = onEdit, containerColor = CardBg)
        }
    }
}

@Composable
private fun SoundCloudResultCard(
    item: SoundCloudCandidate,
    onSave: () -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(item.title, color = Ink, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            SourceBadge(text = "SoundCloud", highlight = false)
            val meta = listOfNotNull(
                item.artist.takeIf { it.isNotBlank() },
                item.durationSec?.let { clock(it * 1000L) },
            ).joinToString(" · ")
            if (meta.isNotBlank()) {
                Text(meta, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            }
        }
        Row {
            PrimaryLightButton(text = "Save track", onClick = onSave)
        }
    }
}

@Composable
private fun RumbleResultCard(
    item: RumbleCandidate,
    apiUrl: String?,
    onWatch: () -> Unit,
    onSaveVideo: () -> Unit,
    onSaveAudio: () -> Unit,
) {
    Column(
        Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .clickable(onClick = onWatch)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Top,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .width(126.dp)
                    .aspectRatio(16f / 9f)
                    .clip(ControlShape),
            ) {
                LoopbackThumbnail(
                    apiUrl = apiUrl,
                    path = item.thumbnail,
                    source = "rumble",
                    audioOnly = false,
                    contentDescription = item.title,
                    modifier = Modifier.fillMaxSize(),
                )
                item.durationSec?.takeIf { it > 0L }?.let { dur ->
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(5.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .background(Color.Black.copy(alpha = 0.78f))
                            .padding(horizontal = 5.dp, vertical = 2.dp),
                    ) {
                        Text(
                            text = clock(dur * 1000L),
                            color = Color.White,
                            fontSize = 10.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                }
            }
            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    item.title,
                    color = Ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    SourceBadge(text = "Rumble", highlight = false)
                    if (item.channel.isNotBlank()) {
                        Text(
                            item.channel,
                            color = Dim,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            PrimaryLightButton(text = "Watch", icon = PlayIcon, onClick = onWatch)
            QuietActionButton(text = "Save", onClick = onSaveVideo, containerColor = CardBg)
            QuietActionButton(text = "Audio", onClick = onSaveAudio, containerColor = CardBg)
        }
    }
}

@Composable
private fun SearchExternalVideoCard(
    item: DiscoverItem,
    apiUrl: String?,
    inLibrary: Boolean,
    isAdding: Boolean,
    onWatch: () -> Unit,
    onSave: () -> Unit,
    onOpenCreator: (() -> Unit)? = null,
    compact: Boolean = false,
) {
    if (compact) {
        Row(
            Modifier.fillMaxWidth().clickable(onClick = onWatch).padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            LoopbackThumbnail(
                apiUrl = apiUrl, path = item.thumbnail, source = item.source, audioOnly = item.audioOnly,
                contentDescription = null, modifier = Modifier.width(86.dp).aspectRatio(16f / 9f).clip(ControlShape),
            )
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Text(item.title, color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(
                    listOfNotNull(item.creatorName.takeIf { it.isNotBlank() }, sourceDisplayLabel(item.source)).joinToString(" · "),
                    color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    modifier = if (onOpenCreator != null) Modifier.clickable(onClick = onOpenCreator) else Modifier,
                )
            }
            Box {
                var menu by remember(item.id) { mutableStateOf(false) }
                CinemaIcon(MoreVertIcon, "More options for ${item.title}") { menu = true }
                DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                    DropdownMenuItem(text = { Text("Watch") }, onClick = { menu = false; onWatch() })
                    if (onOpenCreator != null) {
                        DropdownMenuItem(text = { Text("Open channel") }, onClick = { menu = false; onOpenCreator() })
                    }
                    DropdownMenuItem(
                        text = { Text(if (inLibrary) "Saved" else if (isAdding) "Saving…" else "Save") },
                        enabled = !inLibrary && !isAdding,
                        onClick = { menu = false; onSave() },
                    )
                }
            }
        }
        return
    }
    val accent = sourceAccentColor(item.source)
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .cardSurface(CardShape)
            .clickable(onClick = onWatch)
            .padding(10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .width(126.dp)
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
            Box(
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(5.dp)
                    .clip(PillShape)
                    .background(Bg.copy(alpha = 0.80f))
                    .border(0.75.dp, accent.copy(alpha = 0.55f), PillShape)
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            ) {
                Text(
                    text = sourceDisplayLabel(item.source),
                    color = Ink,
                    fontSize = 9.5.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            }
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
                        fontSize = 9.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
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
            if (item.creatorName.isNotBlank()) {
                Text(
                    text = item.creatorName,
                    color = if (onOpenCreator != null) Pearl else Dim,
                    fontSize = 11.5.sp,
                    fontWeight = if (onOpenCreator != null) FontWeight.Medium else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = if (onOpenCreator != null) Modifier.clickable(onClick = onOpenCreator) else Modifier,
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
                                .background(CardBg)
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

@Composable
private fun SourceBadge(text: String, highlight: Boolean) {
    Box(
        Modifier
            .clip(PillShape)
            .background(if (highlight) Accent.copy(alpha = 0.16f) else CardBg)
            .then(
                if (highlight) Modifier.border(StrokeHairline, Accent.copy(alpha = 0.45f), PillShape)
                else Modifier,
            )
            .padding(horizontal = 9.dp, vertical = 3.dp),
    ) {
        Text(
            text = text,
            color = if (highlight) Accent else Dim,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun YouTubeSaveDialog(
    candidate: YouTubeCandidate,
    onDismiss: () -> Unit,
    onConfirm: (artist: String, album: String, year: String) -> Unit,
) {
    val parsed = remember(candidate.videoId) { smartParseYouTubeCandidate(candidate) }
    var artist by remember(candidate.videoId) {
        mutableStateOf(parsed.artist.ifBlank { candidate.channel.ifBlank { "YouTube" } })
    }
    var album by remember(candidate.videoId) {
        mutableStateOf(parsed.album.ifBlank { parsed.title.ifBlank { candidate.title } })
    }
    var year by remember(candidate.videoId) { mutableStateOf("") }

    AlertDialog(
        onDismissRequest = onDismiss,
        containerColor = CardElevated,
        title = { Text("Save to Listen", color = Ink) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(candidate.title, color = Dim, fontSize = 13.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                OutlinedTextField(
                    value = artist,
                    onValueChange = { artist = it },
                    singleLine = true,
                    label = { Text("Artist") },
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = album,
                    onValueChange = { album = it },
                    singleLine = true,
                    label = { Text("Album") },
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = year,
                    onValueChange = { year = it },
                    singleLine = true,
                    label = { Text("Year (optional)") },
                    colors = fieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = {
            TextButton(
                enabled = artist.isNotBlank() && album.isNotBlank(),
                onClick = { onConfirm(artist, album, year) },
            ) {
                Text("Save", color = Brand, fontWeight = FontWeight.SemiBold)
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) {
                Text("Cancel", color = Dim)
            }
        },
    )
}

@Composable
private fun SearchDidYouMeanBanner(
    suggestion: String,
    onApply: () -> Unit,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp)
            .clip(PillShape)
            .background(CardElevated)
            .border(0.75.dp, Brand.copy(alpha = 0.40f), PillShape)
            .clickable(onClick = onApply)
            .padding(horizontal = 14.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Icon(
            imageVector = SearchIcon,
            contentDescription = null,
            tint = Brand,
            modifier = Modifier.size(15.dp),
        )
        Text(
            text = "Did you mean",
            color = Dim,
            fontSize = 13.sp,
        )
        Text(
            text = suggestion,
            color = Brand,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        Icon(
            imageVector = ChevronRightIcon,
            contentDescription = null,
            tint = Brand,
            modifier = Modifier.size(16.dp),
        )
    }
}

@Composable
private fun TopResultHeroCard(
    result: UnifiedTopResult,
    apiUrl: String?,
    onOpenTitle: (String) -> Unit,
    onOpenAlbum: (String) -> Unit,
    onOpenCatalog: (CatalogBrowseItem) -> Unit,
    onPlayCatalog: (CatalogBrowseItem) -> Unit,
    onOpenMusicArtist: (YtmArtistSummary) -> Unit,
    onPlayMusicSong: (YtmSongItem) -> Unit,
    onOpenMusicAlbum: (YtmAlbumSummary) -> Unit,
    onOpenCreator: (CreatorSuggestion) -> Unit,
    onWatchVideo: (DiscoverItem) -> Unit,
) {
    val badgeText: String
    val badgeAccent: Color
    val titleText: String
    val subtitleText: String
    val actionLabel: String
    val onCardClick: () -> Unit
    val onPrimaryClick: () -> Unit

    when (result) {
        is UnifiedTopResult.LibraryTitle -> {
            badgeText = if (result.tile.kind == LibraryKind.Series) "In Your Library · TV" else "In Your Library · Movie"
            badgeAccent = Accent
            titleText = result.tile.title
            subtitleText = tileFactsLine(result.tile)
            actionLabel = "Open"
            onCardClick = { onOpenTitle(result.tile.key) }
            onPrimaryClick = { onOpenTitle(result.tile.key) }
        }
        is UnifiedTopResult.LibraryAlbum -> {
            badgeText = "In Your Library · Album"
            badgeAccent = Accent
            titleText = result.album.album.ifBlank { result.album.title }
            subtitleText = listOfNotNull(
                result.album.artist.takeIf { it.isNotBlank() },
                result.album.year,
            ).joinToString(" · ")
            actionLabel = "Open"
            onCardClick = { onOpenAlbum(result.album.key) }
            onPrimaryClick = { onOpenAlbum(result.album.key) }
        }
        is UnifiedTopResult.CatalogMovie -> {
            val kind = if (result.item.isSeries) "TV Show" else "Movie"
            val rating = result.item.rating.takeIf { it.isNotBlank() }?.let { "★ $it" }
            badgeText = listOfNotNull(
                if (result.inLibrary) "In Your Library" else kind,
                rating,
            ).joinToString(" · ")
            badgeAccent = if (result.inLibrary) Accent else Brand
            titleText = result.item.title
            subtitleText = listOfNotNull(
                result.item.year?.toString(),
                kind,
            ).joinToString(" · ")
            actionLabel = if (result.item.isSeries) "Episodes" else "Play"
            onCardClick = { onOpenCatalog(result.item) }
            onPrimaryClick = { onPlayCatalog(result.item) }
        }
        is UnifiedTopResult.MusicArtist -> {
            badgeText = "Artist"
            badgeAccent = Brand
            titleText = result.artist.name
            subtitleText = result.artist.subscribers.ifBlank { "Music artist" }
            actionLabel = "Open"
            onCardClick = { onOpenMusicArtist(result.artist) }
            onPrimaryClick = { onOpenMusicArtist(result.artist) }
        }
        is UnifiedTopResult.MusicSong -> {
            badgeText = "Song"
            badgeAccent = Brand
            titleText = result.song.title
            subtitleText = listOfNotNull(
                result.song.artist.takeIf { it.isNotBlank() },
                result.song.playsText.takeIf { it.isNotBlank() },
                result.song.durationText.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            actionLabel = "Play"
            onCardClick = { onPlayMusicSong(result.song) }
            onPrimaryClick = { onPlayMusicSong(result.song) }
        }
        is UnifiedTopResult.MusicAlbum -> {
            badgeText = "Album"
            badgeAccent = Brand
            titleText = result.album.title
            subtitleText = listOfNotNull(
                result.album.artist.takeIf { it.isNotBlank() },
                result.album.year.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            actionLabel = "Open"
            onCardClick = { onOpenMusicAlbum(result.album) }
            onPrimaryClick = { onOpenMusicAlbum(result.album) }
        }
        is UnifiedTopResult.Creator -> {
            badgeText = if (result.suggestion.verified) {
                "${sourceDisplayLabel(result.suggestion.source)} · Verified Creator"
            } else {
                "${sourceDisplayLabel(result.suggestion.source)} · Creator"
            }
            badgeAccent = if (result.suggestion.source == "peartube") Accent else sourceAccentColor(result.suggestion.source)
            titleText = if (result.suggestion.verified) "${result.suggestion.name} ✓" else result.suggestion.name
            subtitleText = listOfNotNull(
                result.suggestion.handle.takeIf { it.isNotBlank() },
                result.suggestion.subscribers.takeIf { it.isNotBlank() },
            ).joinToString(" · ")
            actionLabel = if (result.suggestion.peartubeChannel == null && result.suggestion.url.isNotBlank()) {
                "Channel"
            } else if (result.followed) {
                "Following"
            } else {
                "Follow"
            }
            onCardClick = { onOpenCreator(result.suggestion) }
            onPrimaryClick = { onOpenCreator(result.suggestion) }
        }
        is UnifiedTopResult.Video -> {
            badgeText = sourceDisplayLabel(result.item.source)
            badgeAccent = sourceAccentColor(result.item.source)
            titleText = result.item.title
            subtitleText = listOfNotNull(
                result.item.creatorName.takeIf { it.isNotBlank() },
                result.item.durationSec?.let { clock(it * 1000L) },
            ).joinToString(" · ")
            actionLabel = "Watch"
            onCardClick = { onWatchVideo(result.item) }
            onPrimaryClick = { onWatchVideo(result.item) }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 20.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = "TOP RESULT",
            color = Brand,
            fontSize = 11.sp,
            fontWeight = FontWeight.Bold,
            letterSpacing = 0.8.sp,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(CardShape)
                .background(CardElevated)
                .border(1.dp, badgeAccent.copy(alpha = 0.42f), CardShape)
                .clickable(onClick = onCardClick)
                .padding(12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            when (result) {
                is UnifiedTopResult.LibraryTitle -> {
                    PosterArt(
                        title = result.tile.title,
                        year = result.tile.year.orEmpty(),
                        seed = result.tile.seed,
                        kindLabel = if (result.tile.kind == LibraryKind.Series) "TV Show" else "Movie",
                        imdb = result.tile.imdb,
                        cornerRadius = 8.dp,
                        borderless = true,
                        modifier = Modifier.width(56.dp),
                    )
                }
                is UnifiedTopResult.LibraryAlbum -> {
                    AlbumSleeve(
                        hue = result.album.hue,
                        seed = result.album.seed,
                        monogramText = result.album.monogramText,
                        artist = result.album.artist,
                        albumName = result.album.album.ifBlank { result.album.title },
                        cornerRadius = 10.dp,
                        fontSize = 16.sp,
                        modifier = Modifier.size(64.dp),
                    )
                }
                is UnifiedTopResult.CatalogMovie -> {
                    PosterArt(
                        title = result.item.title,
                        year = result.item.year?.toString().orEmpty(),
                        seed = sleeveHash(result.item.title),
                        kindLabel = if (result.item.isSeries) "TV Show" else "Movie",
                        imdb = result.item.imdbId,
                        posterUrlOverride = result.item.poster.takeIf { it.isNotBlank() },
                        cornerRadius = 8.dp,
                        borderless = true,
                        modifier = Modifier.width(56.dp),
                    )
                }
                is UnifiedTopResult.MusicArtist -> {
                    ExternalAvatar(
                        url = result.artist.artUrl,
                        name = result.artist.name,
                        accent = Brand,
                        modifier = Modifier.size(60.dp),
                    )
                }
                is UnifiedTopResult.MusicSong -> {
                    ExternalArtwork(
                        url = result.song.artUrl,
                        title = result.song.title,
                        cornerRadius = 10.dp,
                        modifier = Modifier.size(60.dp),
                    )
                }
                is UnifiedTopResult.MusicAlbum -> {
                    ExternalArtwork(
                        url = result.album.artUrl,
                        title = result.album.title,
                        cornerRadius = 10.dp,
                        modifier = Modifier.size(60.dp),
                    )
                }
                is UnifiedTopResult.Creator -> {
                    ExternalAvatar(
                        url = result.suggestion.avatarUrl,
                        name = result.suggestion.name,
                        accent = badgeAccent,
                        modifier = Modifier.size(58.dp),
                    )
                }
                is UnifiedTopResult.Video -> {
                    LoopbackThumbnail(
                        apiUrl = apiUrl,
                        path = result.item.thumbnail,
                        source = result.item.source,
                        audioOnly = result.item.audioOnly,
                        contentDescription = result.item.title,
                        modifier = Modifier
                            .width(104.dp)
                            .aspectRatio(16f / 9f)
                            .clip(ControlShape),
                    )
                }
            }

            Column(
                modifier = Modifier.weight(1f),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Box(
                    modifier = Modifier
                        .clip(PillShape)
                        .background(badgeAccent.copy(alpha = 0.16f))
                        .border(0.75.dp, badgeAccent.copy(alpha = 0.45f), PillShape)
                        .padding(horizontal = 8.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = badgeText,
                        color = Ink,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Text(
                    text = titleText,
                    color = Ink,
                    fontSize = 15.5.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (subtitleText.isNotBlank()) {
                    Text(
                        text = subtitleText,
                        color = Dim,
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            Box(
                modifier = Modifier
                    .clip(PillShape)
                    .background(Pearl)
                    .clickable(onClick = onPrimaryClick)
                    .padding(horizontal = 13.dp, vertical = 8.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = actionLabel,
                    color = PearlInk,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                )
            }
        }
    }
}
