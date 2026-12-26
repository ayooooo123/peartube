package com.peartube.app.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.AppModel
import com.peartube.app.BottomCompanion
import com.peartube.app.MediaAction
import com.peartube.app.MusicState
import com.peartube.app.imdbPosterUrl
import com.peartube.app.lanTvBarStatus
import com.peartube.app.monogram
import kotlinx.coroutines.launch
import org.json.JSONObject
import kotlin.math.abs

/** The video's transport, as the bar needs it while a video plays as sound only. */
internal data class VideoTransport(
    val playing: Boolean = false,
    val buffering: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
)

/** The picture at the start of the bar's slot. */
internal sealed interface StageArt {
    /** A tinted tile with an icon (a cast target). */
    data class Glyph(val icon: ImageVector, val tint: Color) : StageArt

    /** An album sleeve (music). */
    data class Sleeve(
        val hue: Int,
        val seed: Long,
        val monogram: String,
        val artist: String,
        val album: String,
        val artUrl: String?,
    ) : StageArt

    /** A video's poster, looked up from [posterId] when drawn, with a headphones badge: the picture is off. */
    data class Poster(val posterId: String, val hue: Int, val seed: Long, val monogram: String) : StageArt
}

/**
 * What the bar's one embedded slot draws for its live companion. Music, every cast backend and a sound-only video
 * all map here, so the fused bar, the lab bars and the previews draw the same title, line and controls.
 */
internal data class StageView(
    val title: String,
    val subtitle: String,
    val subtitleColor: Color,
    val art: StageArt,
    val playing: Boolean,
    val busy: Boolean,
    val progress: Float,
    val progressColor: Color,
    val closeDescription: String,
)

/** The slot's content for [companion], or null when nothing is live (the bar shows the four rooms). */
internal fun stageView(companion: BottomCompanion, music: MusicState, video: VideoTransport): StageView? = when (companion) {
    BottomCompanion.None -> null
    is BottomCompanion.Cast -> castStageView(companion)
    BottomCompanion.Music -> music.currentTrack?.let { track ->
        StageView(
            title = track.title,
            subtitle = when {
                music.error != null -> music.error
                music.pausedForVideo -> "Paused for video"
                track.artist.isNotBlank() -> track.artist
                else -> track.album
            },
            subtitleColor = if (music.error != null) Danger else if (music.pausedForVideo) Warn else Dim,
            art = StageArt.Sleeve(
                hue = track.hue,
                seed = track.seed,
                monogram = track.monogramText,
                artist = track.artist,
                album = track.album.ifBlank { track.title },
                artUrl = track.artUrl.takeIf { it.isNotBlank() },
            ),
            playing = music.playing,
            busy = music.buffering && music.playing,
            progress = fraction(music.positionMs, music.durationMs ?: 0L),
            progressColor = BrandHover,
            closeDescription = "Stop and close music",
        )
    }
    is BottomCompanion.SoundOnlyVideo -> {
        val entry = companion.entry
        val title = entry.title.ifBlank { "Video" }
        val seed = entry.key.hashCode().toLong()
        StageView(
            title = title,
            subtitle = "Background audio",
            subtitleColor = Dim,
            art = StageArt.Poster(
                posterId = entry.id,
                hue = Math.floorMod(entry.key.hashCode(), 360),
                seed = seed,
                monogram = monogram(entry.baseTitle.ifBlank { title }),
            ),
            playing = video.playing,
            busy = video.buffering && video.playing,
            progress = fraction(video.positionMs, video.durationMs),
            progressColor = BrandHover,
            closeDescription = "Stop background audio",
        )
    }
}

private fun fraction(positionMs: Long, durationMs: Long): Float =
    if (durationMs > 0L) (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f

private fun castStageView(cast: BottomCompanion.Cast): StageView {
    val receiver = cast.receiverName
    return when (cast) {
        is BottomCompanion.P2pCast -> {
            val state = cast.session.state
            val tint = if (cast.reconnecting) Warn else Accent
            StageView(
                title = state.entry?.title?.ifBlank { receiver } ?: receiver,
                subtitle = when {
                    cast.reconnecting -> "Reconnecting…"
                    state.playing -> "Casting to $receiver"
                    else -> "Paused on $receiver"
                },
                subtitleColor = tint,
                art = StageArt.Glyph(TvIcon, tint),
                playing = state.playing,
                busy = state.buffering && state.playing && !cast.reconnecting,
                progress = castProgress(cast),
                progressColor = Accent,
                closeDescription = "Stop casting",
            )
        }
        is BottomCompanion.Chromecast -> {
            val buffering = cast.status.playerState.equals("BUFFERING", ignoreCase = true)
            val playing = buffering || cast.status.playerState.equals("PLAYING", ignoreCase = true)
            StageView(
                title = cast.status.title.ifBlank { receiver },
                subtitle = if (playing) "Casting to $receiver" else "Paused on $receiver",
                subtitleColor = Accent,
                art = StageArt.Glyph(CastIcon, Accent),
                playing = playing,
                busy = buffering,
                progress = castProgress(cast),
                progressColor = Accent,
                closeDescription = "Stop casting",
            )
        }
        // Same title, status line and actions as the LAN branch of CastRemoteBar.
        is BottomCompanion.LanTv -> {
            val status = lanTvBarStatus(cast.session, cast.unreachable)
            val tint = status.tone.color()
            StageView(
                title = cast.session.title.ifBlank { receiver },
                subtitle = status.text,
                subtitleColor = tint,
                art = StageArt.Glyph(TvIcon, tint),
                playing = cast.session.playing,
                busy = cast.session.buffering && cast.session.playing,
                progress = castProgress(cast),
                progressColor = Accent,
                closeDescription = "Disconnect remote",
            )
        }
    }
}

internal fun castProgress(cast: BottomCompanion.Cast): Float = when (cast) {
    is BottomCompanion.P2pCast -> fraction(cast.session.state.positionMs, cast.session.state.durationMs ?: 0L)
    is BottomCompanion.Chromecast -> fraction((cast.status.currentTime * 1000.0).toLong(), (cast.status.duration * 1000.0).toLong())
    is BottomCompanion.LanTv -> fraction(cast.session.positionMs, cast.session.durationMs)
}

/** Play or pause whatever the slot shows; [playing] is what the slot shows now. */
internal fun AppModel.toggleStage(companion: BottomCompanion, playing: Boolean) {
    when (companion) {
        is BottomCompanion.P2pCast -> sendCastControl(JSONObject().put("action", "togglePlay"))
        is BottomCompanion.Chromecast -> controlChromecast(if (playing) "pause" else "play")
        is BottomCompanion.LanTv -> controlLanTv("togglePlay")
        BottomCompanion.Music -> music.togglePlayPause()
        is BottomCompanion.SoundOnlyVideo -> dispatchVideoMediaAction(MediaAction.TogglePlayPause)
        BottomCompanion.None -> Unit
    }
}

private fun AppModel.closeStage(companion: BottomCompanion) {
    when (companion) {
        is BottomCompanion.P2pCast -> stopCasting()
        is BottomCompanion.Chromecast -> stopChromecast()
        is BottomCompanion.LanTv -> disconnectLanTv()
        BottomCompanion.Music -> music.stopMusic()
        // Saves the resume point, then closes the video.
        is BottomCompanion.SoundOnlyVideo -> dispatchVideoMediaAction(MediaAction.Stop)
        BottomCompanion.None -> Unit
    }
}

/**
 * The bar's one embedded slot. Tapping it opens what plays: the full music player, the cast sheet, or the video
 * with its picture back. Music keeps its swipes (left/right skip, up opens, down stops).
 */
@Composable
internal fun CompanionStage(
    model: AppModel,
    companion: BottomCompanion,
    onOpenMusicFull: () -> Unit,
    modifier: Modifier = Modifier,
    showBottomBar: Boolean = true,
) {
    when (companion) {
        BottomCompanion.None -> Unit
        is BottomCompanion.Cast -> FusedStage(
            view = castStageView(companion),
            onTogglePlay = { playing -> model.toggleStage(companion, playing) },
            onClose = { model.closeStage(companion) },
            showBottomBar = showBottomBar,
            modifier = modifier.clickable { model.openCastSheet() },
        )
        BottomCompanion.Music -> MusicStage(model, onOpenMusicFull, showBottomBar, modifier)
        is BottomCompanion.SoundOnlyVideo -> {
            val playing by model.isVideoPlaying.collectAsState()
            val buffering by model.videoBuffering.collectAsState()
            val positionMs by model.videoPositionMs.collectAsState()
            val durationMs by model.videoDurationMs.collectAsState()
            FusedStage(
                view = stageView(companion, MusicState(), VideoTransport(playing, buffering, positionMs, durationMs)) ?: return,
                onTogglePlay = { now -> model.toggleStage(companion, now) },
                onClose = { model.closeStage(companion) },
                showBottomBar = showBottomBar,
                modifier = modifier.clickable { model.expandVideo() },
            )
        }
    }
}

@Composable
private fun MusicStage(
    model: AppModel,
    onOpenFull: () -> Unit,
    showBottomBar: Boolean,
    modifier: Modifier,
) {
    val state by model.musicState.collectAsState()
    val view = stageView(BottomCompanion.Music, state, VideoTransport()) ?: return
    val density = LocalDensity.current
    val haptics = LocalHapticFeedback.current
    val direction = LocalLayoutDirection.current
    val scope = rememberCoroutineScope()
    val latestOnOpenFull by rememberUpdatedState(onOpenFull)
    val horizThresholdPx = remember(density) { with(density) { 48.dp.toPx() } }
    val downThresholdPx = remember(density) { with(density) { 36.dp.toPx() } }
    val upThresholdPx = remember(density) { with(density) { 36.dp.toPx() } }
    val maxDragPx = remember(density) { with(density) { 88.dp.toPx() } }
    val dragX = remember { Animatable(0f) }
    val dragY = remember { Animatable(0f) }

    FusedStage(
        view = view,
        onTogglePlay = { model.toggleStage(BottomCompanion.Music, it) },
        onClose = { model.closeStage(BottomCompanion.Music) },
        showBottomBar = showBottomBar,
        modifier = modifier
            .graphicsLayer {
                // dragX runs start to end; the layer moves on screen axes.
                translationX = NavLift.startX(dragX.value * 0.35f, 0f, direction)
                val pullDown = dragY.value.coerceAtLeast(0f)
                translationY = pullDown * 0.5f
                alpha = (1f - (pullDown / (downThresholdPx * 2.2f))).coerceIn(0.35f, 1f)
            }
            .pointerInput(horizThresholdPx, upThresholdPx, downThresholdPx, direction) {
                var totalX = 0f
                var totalY = 0f
                detectDragGestures(
                    onDragStart = {
                        totalX = 0f
                        totalY = 0f
                        scope.launch { dragX.stop(); dragY.stop() }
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
                            dragX.animateTo(0f, spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessMediumLow))
                        }
                        if (!dismissed) {
                            scope.launch {
                                dragY.animateTo(0f, spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessMediumLow))
                            }
                        }
                    },
                    onDragCancel = {
                        scope.launch { dragX.animateTo(0f) }
                        scope.launch { dragY.animateTo(0f) }
                    },
                ) { change, dragAmount ->
                    // Toward the start skips ahead, in either layout direction.
                    totalX += NavLift.startX(dragAmount.x, 0f, direction)
                    totalY += dragAmount.y
                    if (abs(totalX) >= abs(totalY)) {
                        change.consume()
                        scope.launch { dragX.snapTo(totalX.coerceIn(-maxDragPx, maxDragPx)) }
                    } else if (totalY > 0f) {
                        change.consume()
                        scope.launch { dragY.snapTo(totalY.coerceIn(0f, maxDragPx)) }
                    } else if (totalY < 0f) {
                        change.consume()
                    }
                }
            }
            .clickable(onClick = onOpenFull),
    )
}

/** Art, title and status line, play/pause (a spinner while it loads), close, and a 2 dp progress line. */
@Composable
internal fun FusedStage(
    view: StageView,
    onTogglePlay: (playing: Boolean) -> Unit,
    onClose: () -> Unit,
    modifier: Modifier = Modifier,
    showBottomBar: Boolean = true,
) {
    val haptics = LocalHapticFeedback.current
    Box(modifier = modifier) {
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(start = 10.dp, end = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            StageArtTile(view.art, size = 34.dp, cornerRadius = 8.dp, fontSize = 11.sp)
            Spacer(Modifier.width(9.dp))
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = view.title,
                    color = Ink,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                if (view.subtitle.isNotBlank()) {
                    Text(
                        text = view.subtitle,
                        color = view.subtitleColor,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            // While it loads, a ring circles the button; the button still pauses, as on the full player.
            Box(Modifier.size(34.dp), contentAlignment = Alignment.Center) {
                if (view.busy) {
                    CircularProgressIndicator(
                        Modifier.matchParentSize().padding(1.dp).clearAndSetSemantics {},
                        color = Pearl.copy(alpha = 0.7f),
                        strokeWidth = 2.dp,
                    )
                }
                CompactCinemaIcon(
                    icon = if (view.playing) PauseIcon else PlayIcon,
                    description = if (view.playing) "Pause" else "Play",
                    tint = Pearl,
                    size = 34.dp,
                    iconSize = 20.dp,
                    modifier = if (view.busy) Modifier.semantics { stateDescription = "Loading" } else Modifier,
                    onClick = { onTogglePlay(view.playing) },
                )
            }
            CompactCinemaIcon(
                icon = CloseIcon,
                description = view.closeDescription,
                tint = Dim,
                size = 30.dp,
                iconSize = 18.dp,
                onClick = {
                    haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onClose()
                },
            )
        }
        if (showBottomBar && view.progress > 0f) {
            LinearProgressIndicator(
                progress = { view.progress },
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .height(2.dp),
                color = view.progressColor,
                trackColor = Color.Transparent,
            )
        }
    }
}

/** The slot's picture: a cast glyph tile, an album sleeve, or a video poster with a headphones badge. */
@Composable
internal fun StageArtTile(art: StageArt, size: Dp, cornerRadius: Dp, fontSize: TextUnit) {
    when (art) {
        is StageArt.Glyph -> Box(
            modifier = Modifier
                .size(size)
                .clip(RoundedCornerShape(cornerRadius))
                .background(art.tint.copy(alpha = 0.16f)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(imageVector = art.icon, contentDescription = null, tint = art.tint, modifier = Modifier.size(18.dp))
        }
        is StageArt.Sleeve -> AlbumSleeve(
            hue = art.hue,
            seed = art.seed,
            monogramText = art.monogram,
            artist = art.artist,
            albumName = art.album,
            artUrl = art.artUrl,
            cornerRadius = cornerRadius,
            fontSize = fontSize,
            modifier = Modifier.size(size),
        )
        is StageArt.Poster -> {
            val poster = remember(art.posterId) { imdbPosterUrl(art.posterId) }
            AlbumSleeve(
                hue = art.hue,
                seed = art.seed,
                monogramText = art.monogram,
                artUrl = poster,
                cornerRadius = cornerRadius,
                fontSize = fontSize,
                modifier = Modifier.size(size),
            ) {
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(2.dp)
                        .size(14.dp)
                        .clip(CircleShape)
                        .background(Bg.copy(alpha = 0.82f)),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(imageVector = HeadphonesIcon, contentDescription = null, tint = Pearl, modifier = Modifier.size(9.dp))
                }
            }
        }
    }
}
