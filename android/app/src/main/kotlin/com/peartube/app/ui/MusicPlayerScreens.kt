package com.peartube.app.ui

import android.content.Intent
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.Entry
import com.peartube.app.ExternalDiscoveryApi
import com.peartube.app.ExternalImageCache
import com.peartube.app.GLOBAL_RADIO_SOURCE_LABEL
import com.peartube.app.MusicState
import com.peartube.app.NONE_HERE
import com.peartube.app.NONE_LEFT
import com.peartube.app.RepeatMode
import com.peartube.app.StreamSaveState
import com.peartube.app.ThumbHash
import com.peartube.app.TrackItem
import com.peartube.app.canonicalSongId
import com.peartube.app.downloadingLabel
import com.peartube.app.libraryArtistKey
import com.peartube.app.isDownloading
import com.peartube.app.isPlayableMusicEntry
import com.peartube.app.isSaved
import com.peartube.app.isSc
import com.peartube.app.isYt
import com.peartube.app.noDeviceHasIt
import com.peartube.app.resolveStreamSaveState
import com.peartube.shared.clock
import com.peartube.shared.formatBytes
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.roundToLong

private enum class MusicPanel { UpNext, Song, Details, Lyrics }

internal enum class ArtworkSwipeOutcome {
    None,
    DismissDown,
    NextTrack,
    PreviousTrack,
}

internal fun shouldDismissSwipeDown(
    offsetPx: Float,
    velocityYPxPerSec: Float,
    distanceThresholdPx: Float,
    flingVelocityPxPerSec: Float,
    minFlingDistancePx: Float,
): Boolean {
    if (offsetPx >= distanceThresholdPx) return true
    return offsetPx >= minFlingDistancePx && velocityYPxPerSec >= flingVelocityPxPerSec
}

internal fun resolveArtworkSwipe(
    totalX: Float,
    totalY: Float,
    velocityYPxPerSec: Float,
    horizThresholdPx: Float,
    dismissDistancePx: Float,
    flingVelocityPxPerSec: Float,
    minFlingDistancePx: Float,
): ArtworkSwipeOutcome {
    if (totalY > 0f && totalY >= abs(totalX) &&
        shouldDismissSwipeDown(totalY, velocityYPxPerSec, dismissDistancePx, flingVelocityPxPerSec, minFlingDistancePx)
    ) {
        return ArtworkSwipeOutcome.DismissDown
    }
    if (abs(totalX) > abs(totalY)) {
        if (totalX <= -horizThresholdPx) return ArtworkSwipeOutcome.NextTrack
        if (totalX >= horizThresholdPx) return ArtworkSwipeOutcome.PreviousTrack
    }
    return ArtworkSwipeOutcome.None
}

internal enum class FineJogMode(val speed: Float, val badge: String?) {
    Normal(1.0f, null),
    Half(0.5f, "0.5×"),
    Quarter(0.25f, "0.25×"),
}

internal fun resolveFineJogMode(upwardPullDp: Float): FineJogMode = when {
    upwardPullDp >= 72f -> FineJogMode.Quarter
    upwardPullDp >= 36f -> FineJogMode.Half
    else -> FineJogMode.Normal
}

internal fun applyScrubDelta(
    currentFraction: Float,
    deltaPx: Float,
    trackWidthPx: Float,
    jogMode: FineJogMode,
): Float {
    if (trackWidthPx <= 0f) return currentFraction.coerceIn(0f, 1f)
    return (currentFraction + (deltaPx / trackWidthPx) * jogMode.speed).coerceIn(0f, 1f)
}

internal fun computeBufferedFraction(entry: Entry, playedFraction: Float): Float {
    val played = playedFraction.coerceIn(0f, 1f)
    if (isSaved(entry)) return 1f
    if (entry.size > 0L && entry.cachedBytes > 0L) {
        return (entry.cachedBytes.toFloat() / entry.size.toFloat()).coerceIn(played, 1f)
    }
    return played
}

internal data class TrackAudioDetails(
    val formatLabel: String,
    val isLossless: Boolean,
    val sourceLabel: String,
    val outputLabel: String?,
    val sizeLabel: String?,
    val durationLabel: String?,
    val canFindLossless: Boolean,
)

internal fun describeTrackAudio(
    entry: Entry,
    codec: String? = null,
    audioOutput: String? = null,
    durationMs: Long? = null,
    isExternalStream: Boolean = false,
    externalStreamSource: String? = null,
): TrackAudioDetails {
    val normCodec = codec?.trim()?.lowercase(Locale.ROOT).orEmpty()
    val urlLower = entry.streamUrl.substringBefore('?').lowercase(Locale.ROOT)
    val bitrateKbps = if (entry.size > 0L && durationMs != null && durationMs >= 5_000L) {
        ((entry.size * 8.0) / (durationMs / 1000.0) / 1000.0).roundToLong().takeIf { it in 16L..12_000L }
    } else {
        null
    }
    val bitrateSuffix = bitrateKbps?.let { " · $it kbps" }.orEmpty()

    val (formatLabel, isLossless) = when {
        normCodec.startsWith("flac") || urlLower.endsWith(".flac") -> ("FLAC · Lossless$bitrateSuffix") to true
        normCodec.startsWith("alac") || urlLower.endsWith(".alac") -> ("ALAC · Lossless$bitrateSuffix") to true
        normCodec.startsWith("pcm") || normCodec == "wav" || urlLower.endsWith(".wav") || urlLower.endsWith(".aiff") ->
            ("PCM · Lossless$bitrateSuffix") to true
        normCodec == "ape" || normCodec == "wavpack" || normCodec == "wv" || normCodec == "tta" ||
            normCodec == "truehd" || normCodec == "mlp" || normCodec.startsWith("dsd") ->
            ("${normCodec.uppercase(Locale.ROOT)} · Lossless$bitrateSuffix") to true
        normCodec.startsWith("aac") || normCodec.startsWith("mp4a") -> ("AAC$bitrateSuffix") to false
        normCodec.startsWith("opus") -> ("Opus$bitrateSuffix") to false
        normCodec.startsWith("mp3") || normCodec == "mpeg" -> ("MP3$bitrateSuffix") to false
        normCodec.startsWith("vorbis") -> ("Ogg Vorbis$bitrateSuffix") to false
        normCodec.isNotEmpty() -> ("${normCodec.uppercase(Locale.ROOT)}$bitrateSuffix") to false
        isExternalStream -> "AAC · ~128 kbps" to false
        isYt(entry) -> (if (bitrateKbps != null) "AAC · $bitrateKbps kbps" else "AAC · ~128 kbps") to false
        isSc(entry) -> (if (bitrateKbps != null) "Audio · $bitrateKbps kbps" else "Lossy audio") to false
        urlLower.endsWith(".opus") -> ("Opus$bitrateSuffix") to false
        urlLower.endsWith(".m4a") || urlLower.endsWith(".aac") -> ("AAC$bitrateSuffix") to false
        urlLower.endsWith(".mp3") -> ("MP3$bitrateSuffix") to false
        urlLower.endsWith(".ogg") -> ("Ogg Vorbis$bitrateSuffix") to false
        bitrateKbps != null -> "Audio · $bitrateKbps kbps" to false
        else -> "Audio file" to false
    }

    val sourceLabel = when {
        isExternalStream -> {
            val provider = externalStreamSource?.trim()?.takeIf {
                it.isNotEmpty() && !it.equals("Streaming", ignoreCase = true)
            }
            if (provider != null) "Streaming ($provider)" else "Streaming"
        }
        entry.locked -> "Subscriber pass needed"
        !isExternalStream && !isPlayableMusicEntry(entry) -> "Unavailable"
        isYt(entry) -> if (isSaved(entry)) "Saved from YouTube" else "YouTube copy (Swarm)"
        isSc(entry) -> if (isSaved(entry)) "Saved from SoundCloud" else "SoundCloud copy (Swarm)"
        isSaved(entry) -> "Saved on device"
        isDownloading(entry) -> downloadingLabel(listOf(entry))
        entry.cachedBytes > 0L && entry.size > 0L && entry.cachedBytes >= entry.size -> "Cached for streaming"
        else -> "Streaming over swarm"
    }

    val cleanOutput = audioOutput?.trim()?.takeIf { it.isNotEmpty() }?.let { raw ->
        if (!isLossless && raw.startsWith("Lossless", ignoreCase = true)) {
            raw.replaceFirst(Regex("^Lossless", RegexOption.IGNORE_CASE), "PCM")
        } else {
            raw
        }
    }

    val canFindLossless = !isLossless && (isExternalStream || isYt(entry) || isSc(entry) || normCodec.isNotEmpty())
    return TrackAudioDetails(
        formatLabel = formatLabel,
        isLossless = isLossless,
        sourceLabel = sourceLabel,
        outputLabel = cleanOutput,
        sizeLabel = entry.size.takeIf { it > 0L }?.let { formatBytes(it) },
        durationLabel = durationMs?.takeIf { it > 0L }?.let { clock(it) },
        canFindLossless = canFindLossless,
    )
}

/**
 * Floating 58dp obsidian-glass mini-player dock sitting above BottomRoomsBar with a 2dp hairline
 * progress bar along the bottom edge and Play/Pause, Next, and Close/Stop controls.
 */
@Composable
fun MiniPlayerDock(
    model: AppModel,
    onOpenFull: () -> Unit,
) {
    val state by model.musicState.collectAsState()
    val catalog by model.catalog.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val saveJobMap by model.streamingSaveJobs.collectAsState()
    val submittingKeys by model.streamingSubmittingKeys.collectAsState()
    val savedKeys by model.streamingSavedKeys.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    val track = state.currentTrack ?: return
    val trackLiked = remember(track.key, track.title, track.artist, track.externalVideoId, likedSongs, catalog) {
        val id = canonicalSongId(track.title, track.artist, track.key, track.externalVideoId)
        id.isNotBlank() && catalog.isLiked(likedSongs, id)
    }
    val saveState = remember(track.key, track.externalVideoId, catalog.allTracks, acquireJobs, saveJobMap, submittingKeys, savedKeys) {
        resolveStreamSaveState(track, catalog, acquireJobs, saveJobMap, submittingKeys, savedKeys)
    }
    val progress = state.durationMs?.takeIf { it > 0L }
        ?.let { (state.positionMs.toFloat() / it).coerceIn(0f, 1f) }
        ?: 0f
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val latestOnOpenFull by rememberUpdatedState(onOpenFull)
    val horizThresholdPx = remember(density) { with(density) { 72.dp.toPx() } }
    val upThresholdPx = remember(density) { with(density) { 48.dp.toPx() } }
    val downThresholdPx = remember(density) { with(density) { 44.dp.toPx() } }
    val maxDragPx = remember(density) { with(density) { 140.dp.toPx() } }
    val dragX = remember { Animatable(0f) }
    val dragY = remember { Animatable(0f) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .graphicsLayer {
                translationX = dragX.value * 0.45f
                val pullDown = dragY.value.coerceAtLeast(0f)
                translationY = pullDown * 0.65f
                alpha = (1f - (pullDown / (downThresholdPx * 2.4f))).coerceIn(0.32f, 1f)
            }
            .background(CardBg)
            .pointerInput(horizThresholdPx, upThresholdPx, downThresholdPx) {
                    var totalX = 0f
                    var totalY = 0f
                    detectDragGestures(
                        onDragStart = {
                            totalX = 0f
                            totalY = 0f
                            scope.launch {
                                dragX.stop()
                                dragY.stop()
                            }
                        },
                        onDragEnd = {
                            val dismissed = abs(totalY) > abs(totalX) && totalY > downThresholdPx
                            when {
                                dismissed -> {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.music.stopMusic()
                                }
                                abs(totalY) > abs(totalX) && totalY < -upThresholdPx -> {
                                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    latestOnOpenFull()
                                }
                                totalX < -horizThresholdPx -> {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.music.next()
                                }
                                totalX > horizThresholdPx -> {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.music.previous()
                                }
                            }
                            scope.launch {
                                dragX.animateTo(
                                    targetValue = 0f,
                                    animationSpec = spring(
                                        dampingRatio = Spring.DampingRatioMediumBouncy,
                                        stiffness = Spring.StiffnessMediumLow,
                                    ),
                                )
                            }
                            if (!dismissed) {
                                scope.launch {
                                    dragY.animateTo(
                                        targetValue = 0f,
                                        animationSpec = spring(
                                            dampingRatio = Spring.DampingRatioMediumBouncy,
                                            stiffness = Spring.StiffnessMediumLow,
                                        ),
                                    )
                                }
                            }
                        },
                        onDragCancel = {
                            scope.launch {
                                dragX.animateTo(
                                    targetValue = 0f,
                                    animationSpec = spring(
                                        dampingRatio = Spring.DampingRatioMediumBouncy,
                                        stiffness = Spring.StiffnessMediumLow,
                                    ),
                                )
                            }
                            scope.launch {
                                dragY.animateTo(
                                    targetValue = 0f,
                                    animationSpec = spring(
                                        dampingRatio = Spring.DampingRatioMediumBouncy,
                                        stiffness = Spring.StiffnessMediumLow,
                                    ),
                                )
                            }
                        },
                    ) { change, dragAmount ->
                        totalX += dragAmount.x
                        totalY += dragAmount.y
                        if (abs(totalX) >= abs(totalY)) {
                            change.consume()
                            val clamped = totalX.coerceIn(-maxDragPx, maxDragPx)
                            scope.launch { dragX.snapTo(clamped) }
                        } else if (totalY > 0f) {
                            change.consume()
                            val clampedY = totalY.coerceIn(0f, maxDragPx)
                            scope.launch { dragY.snapTo(clampedY) }
                        } else if (totalY < 0f) {
                            change.consume()
                        }
                    }
                }
                .clickable(onClick = onOpenFull),
    ) {
        LinearProgressIndicator(
            progress = { progress },
            modifier = Modifier
                .fillMaxWidth()
                .height(2.dp),
            color = Brand,
            trackColor = Line,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(54.dp)
                .padding(start = 14.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            AlbumSleeve(
                hue = track.hue,
                seed = track.seed,
                monogramText = track.monogramText,
                artist = track.artist,
                albumName = track.album.ifBlank { track.title },
                artUrl = track.artUrl.takeIf { it.isNotBlank() },
                cornerRadius = 8.dp,
                fontSize = 13.sp,
                modifier = Modifier.size(40.dp),
            )
                Spacer(Modifier.width(10.dp))
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(1.dp),
                ) {
                    Text(
                        text = track.title,
                        color = Ink,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val failed = state.error
                    val secondLine = when {
                        failed != null -> failed
                        state.pausedForVideo -> "Paused for a video"
                        track.isExternalStream && saveState == StreamSaveState.Saved -> {
                            if (track.artist.isNotBlank()) "✓ Saved in library · ${track.artist}" else "✓ Saved in library"
                        }
                        track.isExternalStream && saveState == StreamSaveState.Saving -> {
                            if (track.artist.isNotBlank()) "Saving to library… · ${track.artist}" else "Saving to library…"
                        }
                        track.isExternalStream -> {
                            val src = track.externalStreamSource.orEmpty().ifBlank { "Streaming" }
                            if (track.artist.isNotBlank()) "● $src · ${track.artist}" else "● $src"
                        }
                        else -> listOfNotNull(
                            track.artist.takeIf { it.isNotBlank() },
                            track.album.takeIf { it.isNotBlank() },
                        ).joinToString(" · ")
                    }
                    if (secondLine.isNotEmpty()) {
                        Text(
                            text = secondLine,
                            color = when {
                                failed != null -> Danger
                                state.pausedForVideo -> Warn
                                track.isExternalStream && saveState == StreamSaveState.Saved -> Accent
                                track.isExternalStream -> BrandHover
                                else -> Dim
                            },
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                LikeSongButton(
                    liked = trackLiked,
                    onToggle = { model.toggleLikeTrack(track) },
                    touchSize = 36.dp,
                    iconSize = 18.dp,
                )
                if (state.buffering && state.playing) {
                    Box(Modifier.size(38.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(18.dp), color = Pearl, strokeWidth = 2.dp)
                    }
                } else {
                    CompactCinemaIcon(
                        icon = if (state.playing) PauseIcon else PlayIcon,
                        description = if (state.playing) "Pause" else "Play",
                        tint = Pearl,
                        size = 38.dp,
                        iconSize = 22.dp,
                        onClick = { model.music.togglePlayPause() },
                    )
                }
                if (track.isExternalStream && state.order.size <= 1) {
                    when (saveState) {
                        StreamSaveState.Saving -> {
                            Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(Modifier.size(16.dp), color = BrandHover, strokeWidth = 2.dp)
                            }
                        }
                        StreamSaveState.Saved -> {
                            Box(Modifier.size(36.dp), contentAlignment = Alignment.Center) {
                                Icon(
                                    imageVector = CheckIcon,
                                    contentDescription = "Saved in library",
                                    tint = Accent,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                        StreamSaveState.Unsaved -> {
                            CompactCinemaIcon(
                                icon = AddIcon,
                                description = "Save to library",
                                tint = Pearl,
                                size = 36.dp,
                                iconSize = 20.dp,
                                onClick = {
                                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                    model.saveStreamingTrackToLibrary(track)
                                },
                            )
                        }
                    }
                } else {
                    CompactCinemaIcon(
                        icon = SkipNextIcon,
                        description = "Next",
                        tint = Ink,
                        size = 36.dp,
                        iconSize = 20.dp,
                        onClick = { model.music.next() },
                    )
                }
                CompactCinemaIcon(
                    icon = CloseIcon,
                    description = "Dismiss mini player",
                    tint = Dim,
                    size = 34.dp,
                    iconSize = 18.dp,
                    onClick = {
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        model.music.stopMusic()
                    },
                )
        }
    }
}


private val SheetTopRoundedShape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun MusicPlayerFullScreen(
    model: AppModel,
    onClose: () -> Unit,
    onOpenArtist: (String) -> Unit,
    onOpenAlbum: (String) -> Unit,
    onOpenFractionChanged: (Float) -> Unit = {},
    lyricsByTrackKey: Map<String, String> = emptyMap(),
) {
    val state by model.musicState.collectAsState()
    val notice by model.notice.collectAsState()
    val libraryEntries by model.entries.collectAsState()
    val catalog by model.catalog.collectAsState()
    val acquireJobs by model.acquireJobs.collectAsState()
    val saveJobMap by model.streamingSaveJobs.collectAsState()
    val submittingKeys by model.streamingSubmittingKeys.collectAsState()
    val savedKeys by model.streamingSavedKeys.collectAsState()
    val likedSongs by model.likedSongs.collectAsState()
    val track = state.currentTrack
    val trackLiked = remember(track?.key, track?.title, track?.artist, track?.externalVideoId, likedSongs, catalog) {
        if (track == null) false
        else {
            val id = canonicalSongId(track.title, track.artist, track.key, track.externalVideoId)
            id.isNotBlank() && catalog.isLiked(likedSongs, id)
        }
    }
    var scrub by remember(track?.key) { mutableStateOf<Float?>(null) }
    var panel by remember { mutableStateOf<MusicPanel?>(null) }
    val lyrics = track?.let { lyricsByTrackKey[it.key] }?.takeIf { it.isNotBlank() }
    LaunchedEffect(track?.key, lyrics) {
        if (panel != MusicPanel.UpNext || track == null) panel = null
    }

    BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
        val fullHeightPx = constraints.maxHeight.toFloat().coerceAtLeast(1f)
        val sheetOffsetPx = remember { mutableFloatStateOf(fullHeightPx) }
        val artworkDragPx = remember { mutableFloatStateOf(0f) }
        var sheetAnimJob by remember { mutableStateOf<Job?>(null) }
        var artworkAnimJob by remember { mutableStateOf<Job?>(null) }
        var dismissing by remember { mutableStateOf(false) }
        val scope = rememberCoroutineScope()
        val density = LocalDensity.current
        val haptics = LocalHapticFeedback.current
        val latestOnClose by rememberUpdatedState(onClose)
        val latestOnOpenFractionChanged by rememberUpdatedState(onOpenFractionChanged)
        val latestScrub by rememberUpdatedState(scrub)
        val dismissThresholdPx = remember(density, fullHeightPx) {
            minOf(with(density) { 112.dp.toPx() }, fullHeightPx * 0.24f)
        }
        val minFlingDistancePx = remember(density) { with(density) { 28.dp.toPx() } }
        val flingVelocityPx = remember(density) { with(density) { 700.dp.toPx() } }
        val artworkSwipeThresholdPx = remember(density) { with(density) { 64.dp.toPx() } }
        val artworkMaxDragPx = remember(density) { with(density) { 120.dp.toPx() } }

        fun setSheetOffset(px: Float) {
            val clamped = px.coerceIn(0f, fullHeightPx)
            sheetOffsetPx.floatValue = clamped
            latestOnOpenFractionChanged(1f - (clamped / fullHeightPx).coerceIn(0f, 1f))
        }

        fun animateOpen() {
            sheetAnimJob?.cancel()
            sheetAnimJob = scope.launch {
                animate(
                    initialValue = sheetOffsetPx.floatValue,
                    targetValue = 0f,
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioNoBouncy,
                        stiffness = 420f,
                    ),
                ) { value, _ ->
                    setSheetOffset(value)
                }
            }
        }

        fun animateDismiss(velocityY: Float = 0f) {
            if (dismissing) return
            dismissing = true
            sheetAnimJob?.cancel()
            sheetAnimJob = scope.launch {
                val start = sheetOffsetPx.floatValue
                animate(
                    initialValue = start,
                    targetValue = fullHeightPx,
                    initialVelocity = velocityY.coerceAtLeast(0f),
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioNoBouncy,
                        stiffness = 520f,
                    ),
                ) { value, _ ->
                    setSheetOffset(value)
                }
                latestOnOpenFractionChanged(0f)
                latestOnClose()
            }
        }

        fun animateSnapBack(velocityY: Float = 0f) {
            if (dismissing) return
            sheetAnimJob?.cancel()
            sheetAnimJob = scope.launch {
                animate(
                    initialValue = sheetOffsetPx.floatValue,
                    targetValue = 0f,
                    initialVelocity = velocityY.coerceAtMost(0f),
                    animationSpec = spring(
                        dampingRatio = Spring.DampingRatioNoBouncy,
                        stiffness = 500f,
                    ),
                ) { value, _ ->
                    setSheetOffset(value)
                }
            }
        }

        fun finishSheetDrag(velocityY: Float) {
            if (dismissing) return
            val cur = sheetOffsetPx.floatValue
            if (shouldDismissSwipeDown(cur, velocityY, dismissThresholdPx, flingVelocityPx, minFlingDistancePx)) {
                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                animateDismiss(velocityY)
            } else if (cur > 0f) {
                animateSnapBack(velocityY)
            }
        }

        LaunchedEffect(Unit) {
            animateOpen()
        }

        DisposableEffect(Unit) {
            onDispose {
                latestOnOpenFractionChanged(0f)
            }
        }

        BackHandler(enabled = !dismissing) {
            animateDismiss()
        }

        val nestedScrollConnection = remember(dismissThresholdPx, flingVelocityPx, minFlingDistancePx, fullHeightPx) {
            object : NestedScrollConnection {
                override fun onPreScroll(available: Offset, source: NestedScrollSource): Offset {
                    if (source != NestedScrollSource.UserInput || dismissing) return Offset.Zero
                    val cur = sheetOffsetPx.floatValue
                    if (cur > 0f && available.y < 0f) {
                        sheetAnimJob?.cancel()
                        val next = (cur + available.y).coerceAtLeast(0f)
                        setSheetOffset(next)
                        return Offset(0f, next - cur)
                    }
                    return Offset.Zero
                }

                override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                    if (source != NestedScrollSource.UserInput || dismissing) return Offset.Zero
                    if (available.y > 0f) {
                        sheetAnimJob?.cancel()
                        val cur = sheetOffsetPx.floatValue
                        val next = (cur + available.y).coerceIn(0f, fullHeightPx)
                        setSheetOffset(next)
                        return Offset(0f, next - cur)
                    }
                    return Offset.Zero
                }

                override suspend fun onPreFling(available: Velocity): Velocity {
                    if (sheetOffsetPx.floatValue > 0f) {
                        finishSheetDrag(available.y)
                        return available
                    }
                    return Velocity.Zero
                }
            }
        }

        // Smooth backdrop scrim behind the sliding sheet (draw-phase only, zero recomposition)
        Box(
            modifier = Modifier
                .fillMaxSize()
                .drawBehind {
                    val open = 1f - (sheetOffsetPx.floatValue / fullHeightPx).coerceIn(0f, 1f)
                    if (open > 0.001f) {
                        drawRect(Bg.copy(alpha = 0.74f * open))
                    }
                },
        )

        // Non-translated gesture host: keeps pointer coordinates 100% stable in screen space so the
        // sheet tracks the thumb 1:1 at 120Hz with zero translation feedback oscillation.
        Box(
            modifier = Modifier
                .fillMaxSize()
                .nestedScroll(nestedScrollConnection)
                .pointerInput(dismissThresholdPx, flingVelocityPx, fullHeightPx) {
                    val velocityTracker = VelocityTracker()
                    detectVerticalDragGestures(
                        onDragStart = {
                            if (dismissing) return@detectVerticalDragGestures
                            sheetAnimJob?.cancel()
                            sheetAnimJob = null
                            velocityTracker.resetTracking()
                        },
                        onDragEnd = { finishSheetDrag(velocityTracker.calculateVelocity().y) },
                        onDragCancel = { finishSheetDrag(0f) },
                        onVerticalDrag = { change, dragAmount ->
                            if (latestScrub != null || dismissing) return@detectVerticalDragGestures
                            velocityTracker.addPosition(change.uptimeMillis, change.position)
                            val cur = sheetOffsetPx.floatValue
                            val next = (cur + dragAmount).coerceIn(0f, fullHeightPx)
                            if (next > 0f || dragAmount > 0f) {
                                change.consume()
                                setSheetOffset(next)
                            }
                        },
                    )
                },
        ) {
            if (track == null) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer {
                            val y = sheetOffsetPx.floatValue.coerceIn(0f, fullHeightPx)
                            translationY = y
                            shape = SheetTopRoundedShape
                            clip = y > 0.5f
                        }
                        .background(Bg)
                        .statusBarsPadding()
                        .navigationBarsPadding(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 8.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CinemaIcon(MinimizeIcon, "Close player", Ink, onClick = { animateDismiss() })
                        Text("Now Playing", color = Ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                    }
                    Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                        Text("Nothing in the music queue.", color = Dim, fontSize = 14.sp)
                    }
                }
                return@Box
            }

            val durationMs = state.durationMs ?: 0L
            val shownPos = scrub?.toLong() ?: state.positionMs
            val saveState = remember(track.key, track.externalVideoId, catalog.allTracks, acquireJobs, saveJobMap, submittingKeys, savedKeys) {
                resolveStreamSaveState(track, catalog, acquireJobs, saveJobMap, submittingKeys, savedKeys)
            }
            // The queue holds a copy of the entry from when the song was queued, so the library entry goes first.
            val live = remember(track.entry.key, libraryEntries) { libraryEntries.firstOrNull { it.key == track.entry.key } }
            val entry = live ?: track.entry
            val audioDetails = remember(
                entry.key,
                entry.size,
                entry.local,
                entry.streamUrl,
                state.audioCodec,
                state.audioOutput,
                state.durationMs,
                track.isExternalStream,
                track.externalStreamSource,
                saveState,
            ) {
                val base = describeTrackAudio(
                    entry = entry,
                    codec = state.audioCodec,
                    audioOutput = state.audioOutput,
                    durationMs = state.durationMs,
                    isExternalStream = track.isExternalStream,
                    externalStreamSource = track.externalStreamSource,
                )
                if (track.isExternalStream && saveState == StreamSaveState.Saved) {
                    base.copy(sourceLabel = "Saved in library")
                } else {
                    base
                }
            }
            val artworkScale by animateFloatAsState(
                targetValue = if (state.playing) 1f else 0.91f,
                animationSpec = tween(260),
                label = "artworkScale",
            )
            fun openArtist() {
                onClose()
                if (track.isExternalStream) model.openExternalArtist(name = track.artist)
                else onOpenArtist(libraryArtistKey(track.artist))
            }

            fun openAlbum() {
                onClose()
                if (track.isExternalStream || track.albumKey.isBlank()) {
                    model.openExternalAlbum(
                        browseId = track.albumBrowseId,
                        title = track.album.ifBlank { track.title },
                        artist = track.artist,
                        artUrl = track.artUrl,
                    )
                } else onOpenAlbum(track.albumKey)
            }

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer {
                        val y = sheetOffsetPx.floatValue.coerceIn(0f, fullHeightPx)
                        translationY = y
                        shape = SheetTopRoundedShape
                        clip = y > 0.5f
                    }
                    .background(Bg),
            ) {
                // On short screens or with large text, scroll rather than clipping the controls.
                val stageSize = (this@BoxWithConstraints.maxHeight - 410.dp).coerceIn(160.dp, 460.dp)
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .statusBarsPadding()
                        .navigationBarsPadding()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 24.dp, vertical = 8.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        CinemaIcon(MinimizeIcon, "Close player", Ink) { animateDismiss() }
                        val source = state.sourceLabel.ifBlank { track.album }
                        Text(
                            text = if (source.isBlank()) "Now playing" else "Playing from $source",
                            modifier = Modifier.weight(1f),
                            color = Dim,
                            fontSize = 13.sp,
                            textAlign = TextAlign.Center,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        CinemaIcon(MoreVertIcon, "More for ${track.title}", Ink) { panel = MusicPanel.Song }
                    }
                    Spacer(Modifier.height(14.dp))
                    // A locked square keeps transport in place between sleeves and widescreen artwork.
                    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                        Box(
                            modifier = Modifier
                                .sizeIn(maxWidth = stageSize, maxHeight = stageSize)
                                .aspectRatio(1f, matchHeightConstraintsFirst = true)
                                .semantics { contentDescription = "Artwork stage" }
                                .testTag("player.artwork_stage"),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .pointerInput(artworkSwipeThresholdPx) {
                                        var totalX = 0f
                                        detectHorizontalDragGestures(
                                            onDragStart = {
                                                totalX = 0f
                                                artworkAnimJob?.cancel()
                                                artworkAnimJob = null
                                            },
                                            onDragEnd = {
                                                when {
                                                    totalX <= -artworkSwipeThresholdPx -> {
                                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                        model.music.next()
                                                    }
                                                    totalX >= artworkSwipeThresholdPx -> {
                                                        haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                                        model.music.previous()
                                                    }
                                                }
                                                artworkAnimJob?.cancel()
                                                artworkAnimJob = scope.launch {
                                                    animate(
                                                        initialValue = artworkDragPx.floatValue,
                                                        targetValue = 0f,
                                                        animationSpec = spring(
                                                            dampingRatio = Spring.DampingRatioNoBouncy,
                                                            stiffness = 460f,
                                                        ),
                                                    ) { value, _ ->
                                                        artworkDragPx.floatValue = value
                                                    }
                                                }
                                            },
                                            onDragCancel = {
                                                artworkAnimJob?.cancel()
                                                artworkAnimJob = scope.launch {
                                                    animate(
                                                        initialValue = artworkDragPx.floatValue,
                                                        targetValue = 0f,
                                                        animationSpec = spring(
                                                            dampingRatio = Spring.DampingRatioNoBouncy,
                                                            stiffness = 460f,
                                                        ),
                                                    ) { value, _ ->
                                                        artworkDragPx.floatValue = value
                                                    }
                                                }
                                            },
                                            onHorizontalDrag = { change, dragAmount ->
                                                if (dismissing || sheetOffsetPx.floatValue > 0f) return@detectHorizontalDragGestures
                                                change.consume()
                                                totalX += dragAmount
                                                artworkDragPx.floatValue = totalX.coerceIn(-artworkMaxDragPx, artworkMaxDragPx)
                                            },
                                        )
                                    }
                                    .graphicsLayer {
                                        scaleX = artworkScale
                                        scaleY = artworkScale
                                        translationX = artworkDragPx.floatValue * 0.45f
                                    }
                                    .combinedClickable(
                                        onClick = { panel = MusicPanel.Song },
                                        onLongClickLabel = "Song menu",
                                        onLongClick = {
                                            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                                            panel = MusicPanel.Song
                                        },
                                    ),
                                contentAlignment = Alignment.Center,
                            ) {
                                NowPlayingStageArtwork(
                                    track = track,
                                    modifier = Modifier.fillMaxSize(),
                                )
                            }
                        }
                    }

                    if (state.pausedForVideo) {
                        Text(
                            text = "Paused for a video",
                            color = Warn,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }

                    Text(
                        text = track.title,
                        modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                        color = Ink,
                        fontSize = 24.sp,
                        lineHeight = 28.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = (-0.5).sp,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    // A saved song plays from this phone, so who else has it says nothing here.
                    val ripeness = live?.takeUnless { track.isExternalStream || isSaved(it) }?.let(::musicRipeness)
                    Row(Modifier.fillMaxWidth().heightIn(min = 44.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (track.artist.isNotBlank()) {
                            Text(
                                text = track.artist,
                                color = BrandHover,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false).clickable(onClick = ::openArtist).padding(vertical = 10.dp),
                            )
                        }
                        if (ripeness != null) {
                            if (track.artist.isNotBlank()) Text(" · ", color = Dim)
                            RipenessLabel(ripeness, color = Ink, fontSize = 14.sp)
                        }
                    }
                    // The player covers the app's notices. These two answer its own buttons, also while an error shows.
                    val answer = notice?.takeIf { it == NONE_LEFT || it == NONE_HERE }
                    (answer ?: state.error)?.let { message ->
                        Text(
                            text = message,
                            color = if (answer == null) Danger else Ink,
                            fontSize = 12.sp,
                            textAlign = TextAlign.Center,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        // A finished queue can stop at a song that played well: its message is about the songs left.
                        val song = live ?: track.entry
                        if (state.error != null && !track.isExternalStream && !isSaved(song) && (!state.finished || noDeviceHasIt(song))) {
                            TextButton(
                                onClick = { model.findAnotherCopy(track) },
                                modifier = Modifier.align(Alignment.CenterHorizontally),
                            ) { Text("Find another copy", color = Ink) }
                        }
                    }

                    // Wave 1 #2 & Law 4: Signal-Weave Scrubber (3dp hairline in 48dp touch target,
                    // 28% Pearl buffered glow, 120fps Time Loupe + Fine Jog, release-only seek commit)
                    // + Prototype 5 Overcast Seek-Undo Pill on seeks >= 15s
                    var seekUndoMs by remember(track.key) { mutableStateOf<Long?>(null) }
                    LaunchedEffect(seekUndoMs) {
                        if (seekUndoMs != null) {
                            kotlinx.coroutines.delay(4_500L)
                            seekUndoMs = null
                        }
                    }
                    val activeUndoMs = seekUndoMs
                    if (activeUndoMs != null) {
                        val undoClock = clock(activeUndoMs)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.Center,
                        ) {
                            Row(
                                modifier = Modifier
                                    .cardSurface(PillShape)
                                    .border(StrokeHairline, FloatEdge, PillShape)
                                    .semantics { contentDescription = "Jump back to $undoClock" }
                                    .clickable {
                                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        model.music.seekTo(activeUndoMs)
                                        seekUndoMs = null
                                    }
                                    .padding(horizontal = 14.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = SkipPreviousIcon,
                                    contentDescription = null,
                                    tint = BrandHover,
                                    modifier = Modifier.size(14.dp),
                                )
                                Text(
                                    text = "Jump back to $undoClock",
                                    color = Ink,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold,
                                    style = TextStyle(fontFeatureSettings = "tnum"),
                                )
                            }
                        }
                    }
                    val playedFraction = if (durationMs > 0L) {
                        (shownPos.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
                    } else {
                        0f
                    }
                    val bufferedFraction = remember(entry, playedFraction) {
                        computeBufferedFraction(entry, playedFraction)
                    }
                    SignalWeaveScrubber(
                        positionMs = shownPos,
                        durationMs = durationMs,
                        bufferedFraction = bufferedFraction,
                        onScrubChange = { posMs -> scrub = posMs.toFloat() },
                        onSeekCommit = { posMs ->
                            val prevPos = state.positionMs
                            if (abs(posMs - prevPos) >= 15_000L) {
                                seekUndoMs = prevPos
                            }
                            model.music.seekTo(posMs)
                            scrub = null
                        },
                        onScrubCancel = { scrub = null },
                        modifier = Modifier.fillMaxWidth(),
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth().padding(vertical = 14.dp),
                        horizontalArrangement = Arrangement.spacedBy(26.dp, Alignment.CenterHorizontally),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CompactCinemaIcon(SkipPreviousIcon, "Previous", Ink, 44.dp, 28.dp) { model.music.previous() }
                        Box(
                            modifier = Modifier
                                .size(72.dp)
                                .clip(CircleShape)
                                .background(Pearl)
                                .clickable { model.music.togglePlayPause() },
                            contentAlignment = Alignment.Center,
                        ) {
                            if (state.buffering && state.playing) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(44.dp),
                                    color = PearlInk,
                                    strokeWidth = 2.5.dp,
                                )
                            }
                            Icon(
                                imageVector = if (state.playing) PauseIcon else PlayIcon,
                                contentDescription = if (state.playing) "Pause" else "Play",
                                tint = PearlInk,
                                modifier = Modifier.size(28.dp),
                            )
                        }
                        CompactCinemaIcon(SkipNextIcon, "Next", Ink, 44.dp, 28.dp) { model.music.next() }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        CinemaIcon(CastIcon, "Cast to TV", Ink) { model.openCastSheetForMusic() }
                        LikeSongButton(liked = trackLiked, onToggle = { model.toggleLikeTrack(track) }, unlikedTint = Ink)
                        if (lyrics != null) {
                            CinemaIcon(SubtitlesIcon, "Lyrics", Ink) { panel = MusicPanel.Lyrics }
                        }
                        CinemaIcon(QueueMusicIcon, "Up next", Ink) { panel = MusicPanel.UpNext }
                    }
                }
            }

            val active = panel ?: return@Box
            MusicPlayerSheet(onDismiss = { panel = null }) {
                if (active == MusicPanel.UpNext) {
                    UpNextSheet(model, state, onMinimize = {
                        panel = null
                        animateDismiss()
                    })
                } else {
                    Column(Modifier.verticalScroll(rememberScrollState())) {
                        SongHeader(track)
                        when (active) {
                            MusicPanel.Details -> SongDetails(track, audioDetails)
                            MusicPanel.Lyrics -> if (lyrics != null) {
                                Text(lyrics, color = Ink, fontSize = 20.sp, lineHeight = 30.sp)
                            }
                            else -> SongMenu(
                                model, track, audioDetails, saveState,
                                isRadio = state.sourceLabel == GLOBAL_RADIO_SOURCE_LABEL,
                                onDismiss = { panel = null },
                                onDetails = { panel = MusicPanel.Details },
                                onOpenArtist = ::openArtist,
                                onOpenAlbum = ::openAlbum,
                                onClose = onClose,
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MusicPlayerSheet(onDismiss: () -> Unit, content: @Composable () -> Unit) {
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        containerColor = Color.Transparent,
        scrimColor = Bg.copy(alpha = 0.65f),
        dragHandle = null,
    ) {
        Column(
            Modifier.fillMaxWidth().padding(horizontal = 10.dp).padding(bottom = 10.dp)
                .clip(RoundedCornerShape(26.dp)).background(CardElevated)
                .padding(horizontal = 18.dp).padding(bottom = 16.dp),
        ) {
            Box(
                Modifier.align(Alignment.CenterHorizontally).clickable(onClick = onDismiss)
                    .semantics { contentDescription = "Close sheet" }.padding(horizontal = 24.dp, vertical = 10.dp),
            ) {
                Box(Modifier.size(40.dp, 5.dp).clip(PillShape).background(GlassBorder))
            }
            content()
        }
    }
}

@Composable
private fun UpNextSheet(model: AppModel, state: MusicState, onMinimize: () -> Unit) {
    val ordered = remember(state.queue, state.order) { state.orderedTracks }
    LazyColumn(Modifier.fillMaxWidth()) {
        item {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text("UP NEXT", color = Dim, fontSize = 13.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.sp)
                Spacer(Modifier.weight(1f))
                if (state.upNextCount > 0) {
                    TextButton(onClick = { model.music.clearUpNext() }) { Text("Clear", color = Ink) }
                }
                CinemaIcon(MinimizeIcon, "Minimize", Dim, onClick = onMinimize)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                QueueMode("Shuffle", ShuffleIcon, if (state.shuffle) "On" else "Off") { model.music.toggleShuffle() }
                QueueMode("Repeat", if (state.repeat == RepeatMode.One) RepeatOneIcon else RepeatIcon, state.repeat.name) {
                    model.music.cycleRepeat()
                }
            }
        }
        itemsIndexed(ordered, key = { index, item -> "$index-${item.key}" }) { index, item ->
            val current = index == state.index
            Row(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp))
                    .clickable { model.music.jumpTo(index) }.padding(vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(contentAlignment = Alignment.Center) {
                    PlayerSleeve(item)
                    if (current) {
                        Icon(
                            if (state.playing) PauseIcon else PlayIcon, "Now playing", tint = Pearl,
                            modifier = Modifier.size(40.dp).background(Bg.copy(alpha = 0.55f), RoundedCornerShape(8.dp)).padding(10.dp),
                        )
                    }
                }
                Column(Modifier.weight(1f)) {
                    Text(
                        item.title,
                        color = when {
                            current -> BrandHover
                            index < state.index -> Dim
                            else -> Ink
                        },
                        fontSize = 14.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis,
                    )
                    val sub = listOfNotNull(
                        item.artist.takeIf { it.isNotBlank() },
                        item.album.takeIf { it.isNotBlank() },
                        if (current) state.durationMs?.takeIf { it > 0L }?.let { clock(it) }
                        else item.entry.size.takeIf { it > 0L }?.let { formatBytes(it) },
                    ).joinToString(" · ")
                    if (sub.isNotEmpty()) Text(sub, color = Dim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (index > state.index) {
                    IconButton(onClick = { model.music.removeFromQueue(index) }) {
                        Icon(CloseIcon, "Remove ${item.title}", tint = Dim, modifier = Modifier.size(18.dp))
                    }
                }
            }
        }
        item {
            Row(
                Modifier.fillMaxWidth().clickable { model.music.toggleAutoplay() }.padding(vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Autoplay", color = Ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                    Text(
                        if (state.autoplayLoading) "Finding similar tracks…" else "Keep going with similar songs",
                        color = Dim, fontSize = 13.sp,
                    )
                }
                if (state.autoplayLoading) {
                    CircularProgressIndicator(Modifier.padding(end = 10.dp).size(16.dp), color = BrandHover, strokeWidth = 2.dp)
                }
                HardwareSwitch(state.autoplay, { model.music.toggleAutoplay() }, modifier = Modifier.semantics {
                    contentDescription = "Toggle Autoplay"
                })
            }
        }
    }
}

@Composable
private fun QueueMode(label: String, icon: ImageVector, mode: String, onClick: () -> Unit) {
    val color = if (mode == "Off") Ink else BrandHover
    Row(
        Modifier.heightIn(min = 44.dp).clip(RoundedCornerShape(12.dp)).background(GlassBorder)
            .semantics { stateDescription = mode }.clickable(onClick = onClick).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(icon, null, tint = color, modifier = Modifier.size(18.dp))
        Text(label, color = color, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
    }
}

@Composable
private fun PlayerSleeve(track: TrackItem) {
    AlbumSleeve(
        hue = track.hue, seed = track.seed, monogramText = track.monogramText, artist = track.artist,
        albumName = track.album.ifBlank { track.title }, artUrl = track.artUrl.takeIf { it.isNotBlank() },
        cornerRadius = 8.dp, fontSize = 14.sp, modifier = Modifier.size(40.dp),
    )
}

@Composable
private fun SongHeader(track: TrackItem) {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        PlayerSleeve(track)
        Column(Modifier.weight(1f)) {
            Text(track.title, color = Ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
            val subtitle = listOf(track.artist, track.album).filter { it.isNotBlank() }.joinToString(" · ")
            if (subtitle.isNotEmpty()) Text(subtitle, color = Dim, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SongMenu(
    model: AppModel,
    track: TrackItem,
    details: TrackAudioDetails,
    saveState: StreamSaveState,
    isRadio: Boolean,
    onDismiss: () -> Unit,
    onDetails: () -> Unit,
    onOpenArtist: () -> Unit,
    onOpenAlbum: () -> Unit,
    onClose: () -> Unit,
) {
    SongAction(SkipNextIcon, "Play next") { onDismiss(); model.music.playNext(listOf(track)) }
    SongAction(QueueMusicIcon, "Add to queue") { onDismiss(); model.music.playLast(listOf(track)) }
    SongAction(RadioIcon, "Start radio") { onDismiss(); model.startSongRadio(track) }
    if (track.isExternalStream) {
        when (saveState) {
            StreamSaveState.Saved -> SongAction(CheckIcon, "Saved in library")
            StreamSaveState.Saving -> SongAction(DownloadIcon, "Saving…")
            StreamSaveState.Unsaved -> SongAction(AddIcon, "Save to Library") {
                onDismiss()
                model.saveStreamingTrackToLibrary(track)
            }
        }
    } else if (isSwarmSong(track.entry)) {
        when {
            isSaved(track.entry) -> SongAction(CheckIcon, "Saved on device")
            isDownloading(track.entry) -> SongAction(DownloadIcon, downloadingLabel(listOf(track.entry)))
            else -> SongAction(DownloadIcon, "Download") { onDismiss(); model.pinEntries(listOf(track.entry), on = true) }
        }
    }
    if (details.canFindLossless) {
        SongAction(SearchIcon, "Find lossless") {
            onClose()
            model.openSoulseekSearch(listOf(track.artist, track.title).filter { it.isNotBlank() }.joinToString(" "))
        }
    }
    if (track.albumKey.isNotBlank() || track.album.isNotBlank() || track.albumBrowseId.isNotBlank()) {
        SongAction(MusicNoteIcon, "Go to album", onOpenAlbum)
    }
    if (track.artist.isNotBlank()) SongAction(MusicNoteIcon, "Go to artist", onOpenArtist)
    if (isRadio) SongAction(CloseIcon, "Not for me") { onDismiss(); model.dislikeCurrentRadioTrack() }
    val copyLink = track.copyableSourceLink()
    if (copyLink != null) {
        var expanded by remember(copyLink) { mutableStateOf(false) }
        SongAction(ShareIcon, "Share or copy link") { expanded = !expanded }
        if (expanded) {
            val copyText = rememberCopyText()
            val context = LocalContext.current
            fun copy() {
                copyText(copyLink)
                model.notice.value = "Stream link copied"
            }
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (TrackItem.isOpenableSourceLink(copyLink)) {
                    val handler = LocalUriHandler.current
                    TextButton(onClick = {
                        onDismiss()
                        runCatching { handler.openUri(copyLink) }.onFailure { copy() }
                    }) { Text("Open source", color = Ink) }
                }
                TextButton(onClick = {
                    onDismiss()
                    val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, copyLink)
                    context.startActivity(Intent.createChooser(send, "Share link"))
                }) { Text("Share link", color = Ink) }
                TextButton(onClick = { onDismiss(); copy() }) { Text("Copy link", color = Ink) }
            }
        }
    }
    SongAction(InfoIcon, "Song details", onDetails)
}

@Composable
private fun SongAction(icon: ImageVector, label: String, onClick: (() -> Unit)? = null) {
    val tint = if (onClick == null) Dim else Ink
    Row(
        Modifier.fillMaxWidth().heightIn(min = 50.dp).then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(icon, null, tint = tint, modifier = Modifier.size(18.dp))
        Text(label, color = tint, fontSize = 15.sp, fontWeight = FontWeight.Medium)
    }
}

@Composable
private fun SongDetails(track: TrackItem, details: TrackAudioDetails) {
    Column(Modifier.fillMaxWidth().padding(vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        TrackInfoRow("Format", details.formatLabel, if (details.isLossless) Accent else Ink)
        details.outputLabel?.let { TrackInfoRow("Output", it) }
        TrackInfoRow("Source", details.sourceLabel)
        track.copyableSourceLink()?.let { TrackInfoRow("Source link", it, Accent) }
        details.durationLabel?.let { TrackInfoRow("Duration", it) }
        details.sizeLabel?.let { TrackInfoRow("File size", it) }
    }
}

@Composable
private fun TrackInfoRow(
    label: String,
    value: String,
    valueColor: Color = Ink,
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = label,
            color = Dim,
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
        )
        Spacer(Modifier.width(12.dp))
        Text(
            text = value,
            color = valueColor,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            textAlign = TextAlign.End,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false),
        )
    }
}

@Composable
private fun NowPlayingStageArtwork(
    track: TrackItem,
    modifier: Modifier = Modifier,
) {
    val albumName = track.album.ifBlank { track.title }
    val artUrl = track.artUrl.takeIf { it.isNotBlank() }
    val metaEpoch by ExternalDiscoveryApi.localMetaEpoch.collectAsState()
    val thumbKey = remember(track.artist, albumName) {
        if (albumName.isNotBlank()) ExternalDiscoveryApi.albumArtThumbKey(track.artist, albumName) else null
    }
    val initialUrl = remember(artUrl, track.artist, albumName, metaEpoch) {
        artUrl ?: if (albumName.isNotBlank()) ExternalDiscoveryApi.cachedAlbumArtUrl(track.artist, albumName) else null
    }
    val coverBitmap by produceState<ImageBitmap?>(
        initialValue = initialUrl?.let { ExternalImageCache.get(it) }
            ?: ThumbHash.previewBitmapFor(artUrl, initialUrl, thumbKey),
        keys = arrayOf<Any?>(artUrl, track.artist, albumName, metaEpoch),
    ) {
        val url = artUrl ?: if (albumName.isNotBlank()) ExternalDiscoveryApi.resolveAlbumArtUrl(track.artist, albumName) else null
        if (value == null) {
            ThumbHash.previewBitmapFor(url, artUrl, thumbKey)?.let { value = it }
        }
        if (!url.isNullOrBlank()) {
            ExternalImageCache.load(url)?.let { value = it }
        }
    }

    val loaded = coverBitmap
    val naturalAspect = if (loaded != null && loaded.height > 0) {
        loaded.width.toFloat() / loaded.height.toFloat()
    } else {
        1f
    }

    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        if (loaded != null && naturalAspect > 1.15f) {
            // Uncropped widescreen (e.g. 16:9 YouTube) frame centered inside the locked 1:1 stage
            // with opticalFrame strictly hugging the actual artwork rect.
            val frameShape = RoundedCornerShape(14.dp)
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(naturalAspect.coerceIn(1.2f, 2.2f))
                    .clip(frameShape)
                    .opticalFrame(frameShape),
            ) {
                Image(
                    bitmap = loaded,
                    contentDescription = albumName,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        } else {
            AlbumSleeve(
                hue = track.hue,
                seed = track.seed,
                monogramText = track.monogramText,
                artist = track.artist,
                albumName = albumName,
                artUrl = artUrl,
                cornerRadius = 18.dp,
                fontSize = 52.sp,
                borderless = false,
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

@Composable
private fun SignalWeaveScrubber(
    positionMs: Long,
    durationMs: Long,
    bufferedFraction: Float,
    onScrubChange: (Long) -> Unit,
    onSeekCommit: (Long) -> Unit,
    onScrubCancel: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val enabled = durationMs > 0L
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current
    val latestOnScrubChange by rememberUpdatedState(onScrubChange)
    val latestOnSeekCommit by rememberUpdatedState(onSeekCommit)
    val latestOnScrubCancel by rememberUpdatedState(onScrubCancel)

    var trackWidthPx by remember { mutableIntStateOf(0) }
    var loupeWidthPx by remember { mutableIntStateOf(0) }
    var isDragging by remember { mutableStateOf(false) }
    var dragFraction by remember { mutableFloatStateOf(0f) }
    var activeJogMode by remember { mutableStateOf(FineJogMode.Normal) }

    val displayFraction = if (isDragging) {
        dragFraction.coerceIn(0f, 1f)
    } else if (enabled) {
        (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
    } else {
        0f
    }
    val shownMs = if (isDragging && enabled) {
        (displayFraction * durationMs.toFloat()).roundToLong()
    } else {
        positionMs
    }

    val loupeLiftPx = remember(density) { with(density) { 44.dp.toPx().roundToInt() } }

    Column(modifier = modifier) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp)
                .semantics { contentDescription = "Playback scrubber" }
                .testTag("player.scrubber")
                .onSizeChanged { trackWidthPx = it.width }
                .pointerInput(enabled, durationMs) {
                    if (!enabled) return@pointerInput
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false)
                        val width = size.width.toFloat().coerceAtLeast(1f)
                        val startY = down.position.y
                        var prevX = down.position.x
                        var frac = (down.position.x / width).coerceIn(0f, 1f)
                        var currentJog = FineJogMode.Normal

                        down.consume()
                        isDragging = true
                        dragFraction = frac
                        activeJogMode = currentJog
                        latestOnScrubChange((frac * durationMs.toFloat()).roundToLong())

                        var committed = false
                        while (true) {
                            val event = awaitPointerEvent()
                            val change = event.changes.firstOrNull { it.id == down.id }
                                ?: event.changes.firstOrNull()
                                ?: break
                            if (!change.pressed) {
                                change.consume()
                                committed = true
                                break
                            }
                            change.consume()
                            val curX = change.position.x
                            val curY = change.position.y
                            val upwardDp = ((startY - curY) / density.density).coerceAtLeast(0f)
                            val nextJog = resolveFineJogMode(upwardDp)
                            if (nextJog != currentJog) {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                currentJog = nextJog
                                activeJogMode = nextJog
                            }
                            val deltaX = curX - prevX
                            prevX = curX
                            frac = applyScrubDelta(frac, deltaX, width, currentJog)
                            dragFraction = frac
                            latestOnScrubChange((frac * durationMs.toFloat()).roundToLong())
                        }

                        val finalMs = (frac * durationMs.toFloat()).roundToLong()
                        isDragging = false
                        activeJogMode = FineJogMode.Normal
                        if (committed) {
                            latestOnSeekCommit(finalMs)
                        } else {
                            latestOnScrubCancel()
                        }
                    }
                },
            contentAlignment = Alignment.CenterStart,
        ) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                val trackHeightPx = (if (isDragging) 4.dp else 3.dp).toPx()
                val centerY = size.height * 0.5f
                val topY = centerY - trackHeightPx * 0.5f
                val radius = CornerRadius(trackHeightPx * 0.5f, trackHeightPx * 0.5f)
                val fullW = size.width

                // Base track (#222634)
                drawRoundRect(
                    color = ScrubberTrack,
                    topLeft = Offset(0f, topY),
                    size = Size(fullW, trackHeightPx),
                    cornerRadius = radius,
                )

                // Buffered / cached-ahead glow bar (28% Pearl + subtle top weave edge for >=3:1 contrast)
                val bufW = (fullW * bufferedFraction.coerceIn(0f, 1f)).coerceAtLeast(0f)
                if (enabled && bufW > 0.5f) {
                    drawRoundRect(
                        color = ScrubberBufferGlow,
                        topLeft = Offset(0f, topY),
                        size = Size(bufW, trackHeightPx),
                        cornerRadius = radius,
                    )
                    drawLine(
                        color = ScrubberBufferEdge,
                        start = Offset(trackHeightPx * 0.5f, topY + 0.5f),
                        end = Offset((bufW - trackHeightPx * 0.5f).coerceAtLeast(trackHeightPx * 0.5f), topY + 0.5f),
                        strokeWidth = 1f,
                    )
                }

                // Played progress wire (Pearl #EAE6DD)
                val playW = (fullW * displayFraction).coerceIn(0f, fullW)
                if (enabled && playW > 0.5f) {
                    drawRoundRect(
                        color = Pearl,
                        topLeft = Offset(0f, topY),
                        size = Size(playW, trackHeightPx),
                        cornerRadius = radius,
                    )
                }

                // Tactile thumb dot
                if (enabled) {
                    val thumbRadius = (if (isDragging) 7.dp else 5.dp).toPx()
                    val cx = playW.coerceIn(thumbRadius, (fullW - thumbRadius).coerceAtLeast(thumbRadius))
                    drawCircle(
                        color = Pearl,
                        radius = thumbRadius,
                        center = Offset(cx, centerY),
                    )
                }
            }

            // 120fps Floating Time Loupe pill 44dp above thumb while dragging
            if (isDragging && enabled) {
                val thumbX = (trackWidthPx * displayFraction).roundToInt()
                val maxX = (trackWidthPx - loupeWidthPx).coerceAtLeast(0)
                val pillX = (thumbX - loupeWidthPx / 2).coerceIn(0, maxX)
                Row(
                    modifier = Modifier
                        .offset { IntOffset(pillX, -loupeLiftPx) }
                        .onSizeChanged { loupeWidthPx = it.width }
                        .cardSurface(PillShape)
                        .border(StrokeHairline, FloatEdge, PillShape)
                        .testTag("player.time_loupe")
                        .padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = clock(shownMs),
                        color = Pearl,
                        style = TextStyle(
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            fontFeatureSettings = "tnum",
                        ),
                        maxLines = 1,
                    )
                    activeJogMode.badge?.let { badge ->
                        Text(
                            text = badge,
                            color = BrandHover,
                            style = TextStyle(
                                fontSize = 11.sp,
                                fontWeight = FontWeight.Bold,
                                fontFeatureSettings = "tnum",
                            ),
                            maxLines = 1,
                        )
                    }
                }
            }
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = clock(shownMs),
                color = if (isDragging) Pearl else Dim,
                style = TextStyle(fontSize = 12.sp, fontFeatureSettings = "tnum"),
                maxLines = 1,
            )
            Text(
                text = if (durationMs > 0L) clock(durationMs) else "—",
                color = Dim,
                style = TextStyle(fontSize = 12.sp, fontFeatureSettings = "tnum"),
                maxLines = 1,
            )
        }
    }
}

