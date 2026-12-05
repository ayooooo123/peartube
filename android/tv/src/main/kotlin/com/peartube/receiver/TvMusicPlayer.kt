package com.peartube.receiver

import android.view.KeyEvent
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.peartube.app.Entry
import com.peartube.app.player.Track
import com.peartube.shared.clock
import kotlinx.coroutines.delay
import org.json.JSONObject
import java.util.Locale
import kotlin.math.abs

data class TvCastMusicMetadata(
    val title: String,
    val artist: String,
    val album: String,
    val artUrl: String,
    val seed: Long,
    val monogram: String,
)

enum class TvMusicControlKind {
    None,
    Play,
    Pause,
    Seek,
    Stop,
}

data class TvMusicControlPlan(
    val kind: TvMusicControlKind = TvMusicControlKind.None,
    val targetPositionMs: Long? = null,
)

/**
 * Pure JVM-testable rules for detecting cast music, extracting track metadata,
 * planning remote cast transport commands, and formatting cast state updates.
 */
object TvMusicCastLogic {
    private val MUSIC_ID_PREFIXES = listOf(
        "music:",
        "audio:",
        "album:",
        "mb:",
        "discogs:",
        "track:",
        "ytmusic:",
        "soundcloud:",
    )
    private val MUSIC_KEY_PREFIXES = listOf(
        "music:",
        "audio:",
        "ext:ytmusic:",
        "ext:music:",
        "ytmusic:",
    )
    private val AUDIO_EXT_REGEX = Regex(
        """\.(mp3|flac|m4a|aac|ogg|opus|wav|alac|aiff)(\?.*)?$""",
        RegexOption.IGNORE_CASE,
    )

    fun isMusicCast(cmd: TvCommand, matchedEntry: Entry? = null): Boolean {
        val kindLower = cmd.mediaKind.trim().lowercase(Locale.ROOT)
        if (kindLower == "music" || kindLower == "audio") return true
        if (kindLower == "video" || kindLower == "movie" || kindLower == "series") return false
        if (matchedEntry?.music != null) return true
        if (matchedEntry != null && hasMusicPrefix(matchedEntry.id, MUSIC_ID_PREFIXES)) return true
        if (hasMusicPrefix(cmd.entryId, MUSIC_ID_PREFIXES)) return true
        if (hasMusicPrefix(cmd.entryKey, MUSIC_KEY_PREFIXES)) return true
        val url = cmd.streamUrl ?: cmd.httpStreamUrl ?: ""
        if (AUDIO_EXT_REGEX.containsMatchIn(cmd.title) ||
            AUDIO_EXT_REGEX.containsMatchIn(cmd.entryId) ||
            AUDIO_EXT_REGEX.containsMatchIn(url)
        ) {
            return true
        }
        return false
    }

    /**
     * Runtime fallback for untagged cast URLs: when NativePlayer probes tracks and finds
     * at least one audio stream and zero video streams, promote playback to the music player.
     */
    fun isAudioOnlyTracks(tracks: List<Track>): Boolean {
        if (tracks.isEmpty()) return false
        val hasAudio = tracks.any { it.kind.equals("audio", ignoreCase = true) }
        val hasVideo = tracks.any { it.kind.equals("video", ignoreCase = true) }
        return hasAudio && !hasVideo
    }

    /**
     * Cast music stays accessible through the top navigation menu indicator pill (`TvMusicTopNavPill`)
     * without taking up the bottom of the screen with the full-width mini bar.
     */
    fun shouldShowBottomMiniBar(state: TvMusicPlayerState): Boolean =
        state.isActive && !state.expanded && !state.isCast

    fun parseCastTrackMetadata(
        cmd: TvCommand,
        matchedEntry: Entry? = null,
    ): TvCastMusicMetadata {
        val rawTitle = cmd.title.trim().ifBlank { matchedEntry?.title?.trim().orEmpty() }.ifBlank { "Cast Music" }
        val explicitArtist = cmd.artist.trim().ifBlank { matchedEntry?.music?.artist?.trim().orEmpty() }
        val explicitAlbum = cmd.album.trim().ifBlank {
            if (matchedEntry?.music != null) matchedEntry.title.trim() else ""
        }
        val (parsedTitle, parsedArtist) = if (explicitArtist.isNotEmpty()) {
            val cleanTrack = matchedEntry?.music?.title?.trim()?.takeIf { it.isNotEmpty() }
                ?: stripTrailingArtist(rawTitle, explicitArtist)
            cleanTrack to explicitArtist
        } else {
            splitTitleAndArtist(rawTitle)
        }
        val finalTitle = parsedTitle.ifBlank { rawTitle }
        val finalArtist = parsedArtist.ifBlank { "Cast from Phone" }
        val finalAlbum = explicitAlbum.ifBlank { "Cast from Phone" }
        val seedSource = "${finalTitle.lowercase(Locale.ROOT)}|${finalArtist.lowercase(Locale.ROOT)}|${cmd.entryKey}"
        val seed = abs(seedSource.hashCode().toLong()).coerceAtLeast(1L)
        return TvCastMusicMetadata(
            title = finalTitle,
            artist = finalArtist,
            album = finalAlbum,
            artUrl = cmd.artUrl.trim(),
            seed = seed,
            monogram = buildMonogram(finalTitle, finalArtist),
        )
    }

    fun resolveCastMusicControl(
        state: TvMusicPlayerState,
        action: String,
        positionMs: Long? = null,
        deltaMs: Long? = null,
    ): TvMusicControlPlan {
        if (!state.isCastActive) return TvMusicControlPlan()
        return when (action) {
            "play" -> TvMusicControlPlan(TvMusicControlKind.Play)
            "pause" -> TvMusicControlPlan(TvMusicControlKind.Pause)
            "togglePlay" -> TvMusicControlPlan(if (state.playing) TvMusicControlKind.Pause else TvMusicControlKind.Play)
            "seek" -> {
                val target = clampSeek(positionMs ?: return TvMusicControlPlan(), state.durationMs)
                TvMusicControlPlan(TvMusicControlKind.Seek, targetPositionMs = target)
            }
            "skip" -> {
                val delta = deltaMs ?: return TvMusicControlPlan()
                val target = clampSeek(state.positionMs + delta, state.durationMs)
                TvMusicControlPlan(TvMusicControlKind.Seek, targetPositionMs = target)
            }
            "stop" -> TvMusicControlPlan(TvMusicControlKind.Stop)
            else -> TvMusicControlPlan()
        }
    }

    fun clampSeek(rawMs: Long, durationMs: Long): Long {
        val nonNeg = rawMs.coerceAtLeast(0L)
        return if (durationMs > 0L) nonNeg.coerceAtMost(durationMs) else nonNeg
    }

    fun buildCastMusicReportJson(
        state: TvMusicPlayerState,
        ended: Boolean = false,
        idle: Boolean = false,
    ): JSONObject {
        if (idle) {
            return JSONObject()
                .put("idle", true)
                .put("playing", false)
                .put("buffering", false)
                .put("ended", true)
                .put("positionMs", 0L)
        }
        return JSONObject()
            .put("positionMs", state.positionMs.coerceAtLeast(0L))
            .put("durationMs", state.durationMs.takeIf { it > 0L } ?: JSONObject.NULL)
            .put("playing", state.playing && !ended)
            .put("buffering", state.buffering && !ended)
            .put("ended", ended)
            .put("error", state.error ?: JSONObject.NULL)
            .put("audio", 0)
            .put("subtitle", -1)
    }

    fun castSourceBadgeLabel(mode: String?): String = when (mode?.lowercase(Locale.ROOT)) {
        "private-p2p" -> "CAST · PRIVATE P2P"
        "p2p" -> "CAST · P2P DIRECT"
        else -> "CAST FROM PHONE"
    }

    private fun hasMusicPrefix(value: String, prefixes: List<String>): Boolean {
        val lower = value.trim().lowercase(Locale.ROOT)
        if (lower.isEmpty()) return false
        return prefixes.any { lower.startsWith(it) }
    }

    private fun stripTrailingArtist(rawTitle: String, artist: String): String {
        val separators = listOf(" — ", " – ", " - ")
        for (sep in separators) {
            val suffix = "$sep$artist"
            if (rawTitle.endsWith(suffix, ignoreCase = true)) {
                val stripped = rawTitle.dropLast(suffix.length).trim()
                if (stripped.isNotEmpty()) return stripped
            }
        }
        return rawTitle
    }

    private fun splitTitleAndArtist(raw: String): Pair<String, String> {
        val separators = listOf(" — ", " – ", " - ")
        for (sep in separators) {
            val idx = raw.indexOf(sep)
            if (idx > 0 && idx + sep.length < raw.length) {
                val left = raw.substring(0, idx).trim()
                val right = raw.substring(idx + sep.length).trim()
                if (left.isNotEmpty() && right.isNotEmpty()) {
                    return left to right
                }
            }
        }
        return raw to ""
    }

    private fun buildMonogram(title: String, artist: String): String {
        val words = title.trim().split(Regex("""\s+""")).filter { it.isNotBlank() }
        val chars = when {
            words.size >= 2 -> "${words[0].first()}${words[1].first()}"
            words.size == 1 && words[0].length >= 2 -> words[0].take(2)
            words.size == 1 -> "${words[0].first()}${artist.firstOrNull() ?: '♪'}"
            else -> "PT"
        }
        return chars.uppercase(Locale.ROOT)
    }
}

@Composable
fun TvMusicEqualizerBars(
    playing: Boolean,
    color: Color = TvBrandHover,
    barWidth: Dp = 3.dp,
    maxHeight: Dp = 14.dp,
    modifier: Modifier = Modifier,
) {
    val transition = rememberInfiniteTransition(label = "tvMusicEq")
    val p1 by transition.animateFloat(
        initialValue = 0.28f,
        targetValue = 1.0f,
        animationSpec = infiniteRepeatable(tween(420, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "eq1",
    )
    val p2 by transition.animateFloat(
        initialValue = 0.88f,
        targetValue = 0.24f,
        animationSpec = infiniteRepeatable(tween(520, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "eq2",
    )
    val p3 by transition.animateFloat(
        initialValue = 0.42f,
        targetValue = 0.96f,
        animationSpec = infiniteRepeatable(tween(360, easing = FastOutSlowInEasing), RepeatMode.Reverse),
        label = "eq3",
    )
    val heights = if (playing) listOf(p1, p2, p3) else listOf(0.35f, 0.55f, 0.35f)
    Row(
        modifier = modifier.height(maxHeight),
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        verticalAlignment = Alignment.Bottom,
    ) {
        heights.forEach { frac ->
            Box(
                modifier = Modifier
                    .width(barWidth)
                    .fillMaxHeight(frac.coerceIn(0.2f, 1f))
                    .clip(CircleShape)
                    .background(color),
            )
        }
    }
}

/**
 * Accessible "Now Playing" pill embedded directly in the floating top navigation bar.
 * Pressing Up from any shelf immediately reaches this pill so users can open the full
 * music player in one click without scrolling past shelves.
 */
@Composable
fun TvMusicTopNavPill(
    state: TvMusicPlayerState,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val title = state.displayTitle.ifBlank { return }
    var focused by remember { mutableStateOf(false) }
    val bg = when {
        focused -> TvPearl
        else -> TvBrandSoft.copy(alpha = 0.88f)
    }
    val fg = if (focused) TvPearlInk else TvInk
    val eqColor = if (focused) TvPearlInk else if (state.isCast) TvAccent else TvBrandHover

    Row(
        modifier = modifier
            .clip(CircleShape)
            .background(bg)
            .border(
                width = if (focused) 1.5.dp else 1.dp,
                color = if (focused) TvWhite else TvBrand.copy(alpha = 0.55f),
                shape = CircleShape,
            )
            .tvClickable(
                onFocusChange = { focused = it },
                onClick = onClick,
            )
            .padding(horizontal = 11.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        TvMusicEqualizerBars(playing = state.playing, color = eqColor, barWidth = 2.5.dp, maxHeight = 12.dp)
        Text(
            text = title,
            color = fg,
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold,
            maxLines = 1,
            softWrap = false,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.widthIn(max = 116.dp),
        )
        if (state.isCast) {
            Box(
                modifier = Modifier
                    .clip(CircleShape)
                    .background(if (focused) TvPearlInk.copy(alpha = 0.14f) else TvAccent.copy(alpha = 0.2f))
                    .padding(horizontal = 5.dp, vertical = 2.dp),
            ) {
                Text(
                    text = "CAST",
                    color = if (focused) TvPearlInk else TvAccent,
                    fontSize = 9.5.sp,
                    fontWeight = FontWeight.ExtraBold,
                    letterSpacing = 0.5.sp,
                    maxLines = 1,
                    softWrap = false,
                )
            }
        }
    }
}

@Composable
fun TvMusicMiniBarHost(model: TvModel) {
    val musicState by model.musicState.collectAsState()
    if (!TvMusicCastLogic.shouldShowBottomMiniBar(musicState)) return
    Box(Modifier.padding(horizontal = 44.dp, vertical = 10.dp)) {
        TvMusicMiniBar(
            state = musicState,
            onOpenPlayer = model::expandMusicPlayer,
            onTogglePlay = model::toggleMusicPlayPause,
            onPrev = model::prevMusicTrack,
            onNext = model::nextMusicTrack,
            onStop = model::stopMusic,
        )
    }
}

@Composable
fun TvMusicMiniBar(
    state: TvMusicPlayerState,
    onOpenPlayer: () -> Unit,
    onTogglePlay: () -> Unit,
    onPrev: () -> Unit,
    onNext: () -> Unit,
    onStop: () -> Unit,
) {
    val trackTitle = state.displayTitle.ifBlank { return }
    val progressFrac = if (state.durationMs > 0L) {
        (state.positionMs.toFloat() / state.durationMs.toFloat()).coerceIn(0f, 1f)
    } else {
        0f
    }
    val hasQueueControls = state.queue.size > 1
    var infoFocused by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(TvSurface.copy(alpha = 0.95f))
            .border(
                width = if (infoFocused) 1.5.dp else 1.dp,
                color = if (infoFocused) TvPearl else TvWhite.copy(alpha = 0.14f),
                shape = RoundedCornerShape(18.dp),
            ),
    ) {
        Box(
            Modifier
                .fillMaxWidth()
                .height(3.dp)
                .background(TvWhite.copy(alpha = 0.08f)),
        ) {
            Box(
                Modifier
                    .fillMaxWidth(progressFrac)
                    .fillMaxHeight()
                    .background(if (state.isCast) TvAccent else TvBrand),
            )
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Focusable track card region: clicking expands straight into the dedicated full player.
            Row(
                modifier = Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (infoFocused) TvWhite.copy(alpha = 0.10f) else Color.Transparent)
                    .tvClickable(
                        onFocusChange = { infoFocused = it },
                        onClick = onOpenPlayer,
                    )
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(46.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .border(1.dp, TvWhite.copy(alpha = 0.14f), RoundedCornerShape(10.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    TvPosterImage(
                        url = state.artUrl,
                        fallbackTitle = trackTitle,
                        monogram = state.monogram,
                        seed = state.seed,
                        modifier = Modifier.fillMaxSize(),
                    )
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(4.dp)
                            .clip(RoundedCornerShape(4.dp))
                            .background(TvBg.copy(alpha = 0.78f))
                            .padding(horizontal = 4.dp, vertical = 3.dp),
                    ) {
                        TvMusicEqualizerBars(
                            playing = state.playing,
                            color = if (state.isCast) TvAccent else TvBrandHover,
                            barWidth = 2.dp,
                            maxHeight = 9.dp,
                        )
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = trackTitle,
                            color = TvInk,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        if (state.isCast) {
                            TvBadge(
                                text = "CAST",
                                color = TvAccent,
                                background = TvAccent.copy(alpha = 0.16f),
                            )
                        }
                        if (state.buffering) {
                            CircularProgressIndicator(
                                color = TvBrandHover,
                                strokeWidth = 2.dp,
                                modifier = Modifier.size(13.dp),
                            )
                        }
                    }
                    val timeStr = if (state.durationMs > 0L) {
                        "${clock(state.positionMs)} / ${clock(state.durationMs)}"
                    } else {
                        clock(state.positionMs)
                    }
                    val subtitleParts = buildList {
                        state.artist.takeIf { it.isNotBlank() }?.let(::add)
                        state.albumTitle.takeIf { it.isNotBlank() && !it.equals(state.artist, ignoreCase = true) }?.let(::add)
                        add(timeStr)
                    }
                    Text(
                        text = subtitleParts.joinToString(" · "),
                        color = TvDim,
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            TvFocusButton("Open Player", primary = true, onClick = onOpenPlayer)
            if (hasQueueControls) {
                TvFocusButton("Prev", onClick = onPrev)
            }
            TvFocusButton(if (state.playing) "Pause" else "Play", onClick = onTogglePlay)
            if (hasQueueControls) {
                TvFocusButton("Next", onClick = onNext)
            }
            TvFocusButton("Stop", accent = TvDanger, onClick = onStop)
        }
    }
}

@Composable
private fun TvMusicSeekBar(
    positionMs: Long,
    durationMs: Long,
    accentColor: Color,
    onSeek: (Long) -> Unit,
    modifier: Modifier = Modifier,
) {
    var focused by remember { mutableStateOf(false) }
    var barWidthPx by remember { mutableIntStateOf(1) }
    val clockState = LocalTvClock.current
    val dur = durationMs.coerceAtLeast(0L)
    val frac = if (dur > 0L) (positionMs.toFloat() / dur.toFloat()).coerceIn(0f, 1f) else 0f
    val remainingMs = if (dur > 0L) (dur - positionMs).coerceAtLeast(0L) else 0L
    val endsAt = clockState.endsAtText(remainingMs.takeIf { it > 0L })

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(if (focused) TvWhite.copy(alpha = 0.08f) else Color.Transparent)
            .border(
                width = if (focused) 1.5.dp else 0.dp,
                color = if (focused) TvPearl.copy(alpha = 0.85f) else Color.Transparent,
                shape = RoundedCornerShape(14.dp),
            )
            .padding(horizontal = 12.dp, vertical = 10.dp)
            .onFocusChanged { focused = it.isFocused }
            .onPreviewKeyEvent { ev ->
                if (!focused || ev.type != KeyEventType.KeyDown || dur <= 0L) return@onPreviewKeyEvent false
                val stepMs = TvClockLogic.seekStepMs(ev.nativeKeyEvent.repeatCount)
                when (ev.nativeKeyEvent.keyCode) {
                    KeyEvent.KEYCODE_DPAD_LEFT -> {
                        onSeek((positionMs - stepMs).coerceAtLeast(0L))
                        true
                    }
                    KeyEvent.KEYCODE_DPAD_RIGHT -> {
                        onSeek((positionMs + stepMs).coerceAtMost(dur))
                        true
                    }
                    else -> false
                }
            }
            .focusable()
            .onGloballyPositioned { barWidthPx = it.size.width.coerceAtLeast(1) }
            .pointerInput(dur) {
                if (dur > 0L) {
                    detectTapGestures { offset ->
                        val target = ((offset.x / barWidthPx.toFloat()).coerceIn(0f, 1f) * dur.toFloat()).toLong()
                        onSeek(target)
                    }
                }
            },
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(if (focused) 18.dp else 12.dp),
        ) {
            val trackH = if (focused) 7.dp.toPx() else 5.dp.toPx()
            val cy = size.height / 2f
            val top = cy - trackH / 2f
            val radius = CornerRadius(trackH / 2f, trackH / 2f)
            drawRoundRect(
                color = TvWhite.copy(alpha = 0.22f),
                topLeft = Offset(0f, top),
                size = Size(size.width, trackH),
                cornerRadius = radius,
            )
            val fillW = (size.width * frac).coerceIn(0f, size.width)
            if (fillW > 0f) {
                drawRoundRect(
                    color = if (focused) TvPearl else accentColor,
                    topLeft = Offset(0f, top),
                    size = Size(fillW, trackH),
                    cornerRadius = radius,
                )
            }
            if (focused && dur > 0L) {
                val knobR = 7.5.dp.toPx()
                val knobX = fillW.coerceIn(knobR, (size.width - knobR).coerceAtLeast(knobR))
                drawCircle(color = TvWhite, radius = knobR, center = Offset(knobX, cy))
            }
        }
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val summary = buildString {
                append(clock(positionMs))
                append(" / ")
                append(if (dur > 0L) clock(dur) else "--:--")
                if (remainingMs > 0L) {
                    append("  ·  -")
                    append(clock(remainingMs))
                }
                if (endsAt != null) {
                    append("  ·  ")
                    append(endsAt)
                }
            }
            Text(
                text = summary,
                color = TvInk,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (focused && dur > 0L) {
                Text(
                    text = "◀ / ▶ Scrub",
                    color = TvPearl,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(start = 12.dp),
                )
            }
        }
    }
}

/**
 * Dedicated full-screen 10-foot music player opened from the minimized dock or top-nav pill.
 * Pressing Back minimizes back to TV browsing while music continues playing uninterrupted.
 */
@Composable
fun TvFullMusicPlayerScreen(
    model: TvModel,
    state: TvMusicPlayerState,
) {
    val playPauseFocus = remember { FocusRequester() }
    val clockState = LocalTvClock.current
    val trackTitle = state.displayTitle.ifBlank { "Now Playing" }
    val hasQueue = state.queue.size > 1
    val accent = if (state.isCast) TvAccent else TvBrandHover

    BackHandler(enabled = true) {
        model.minimizeMusicPlayer()
    }

    LaunchedEffect(Unit) {
        delay(70)
        runCatching { playPauseFocus.requestFocus() }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(TvBg),
    ) {
        TvFullBleedBackdrop(
            backdropUrl = state.artUrl,
            fallbackTitle = trackTitle,
            seed = state.seed,
            bottomScrimAlpha = 0.92f,
        )
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(
                    Brush.radialGradient(
                        0f to (if (state.isCast) TvAccent else TvBrand).copy(alpha = 0.22f),
                        0.55f to TvBg.copy(alpha = 0.72f),
                        1f to TvBg.copy(alpha = 0.94f),
                    ),
                ),
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 56.dp, vertical = 32.dp),
            verticalArrangement = Arrangement.SpaceBetween,
        ) {
            // Top bar: source badge, audio telemetry, wall clock, Minimize button
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    TvMusicEqualizerBars(playing = state.playing, color = accent, barWidth = 3.dp, maxHeight = 16.dp)
                    TvBadge(
                        text = if (state.isCast) TvMusicCastLogic.castSourceBadgeLabel(state.castMode) else "MUSIC PLAYER",
                        color = accent,
                        background = accent.copy(alpha = 0.16f),
                    )
                    val techBadge = listOfNotNull(
                        state.audioCodec?.takeIf { it.isNotBlank() }?.uppercase(Locale.ROOT),
                        state.audioOutput?.takeIf { it.isNotBlank() },
                    ).joinToString(" · ")
                    if (techBadge.isNotEmpty()) {
                        TvBadge(
                            text = techBadge,
                            color = TvInk.copy(alpha = 0.85f),
                            background = TvWhite.copy(alpha = 0.10f),
                        )
                    }
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Text(
                        text = clockState.wallClockText,
                        color = TvInk.copy(alpha = 0.88f),
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    TvFocusButton(
                        label = "Minimize",
                        onClick = model::minimizeMusicPlayer,
                    )
                }
            }

            // Center stage: Artwork + Track details + optional Up Next queue
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f)
                    .padding(vertical = 24.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(44.dp),
            ) {
                // Crisp square album artwork sleeve with optical border
                Box(
                    modifier = Modifier
                        .size(292.dp)
                        .clip(RoundedCornerShape(24.dp))
                        .border(1.5.dp, TvWhite.copy(alpha = 0.18f), RoundedCornerShape(24.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    TvPosterImage(
                        url = state.artUrl,
                        fallbackTitle = trackTitle,
                        monogram = state.monogram,
                        seed = state.seed,
                        modifier = Modifier.fillMaxSize(),
                    )
                }

                // Track metadata, live status & scrubber
                Column(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = if (state.isCast) "NOW CASTING" else "NOW PLAYING",
                        color = accent,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold,
                        letterSpacing = 1.6.sp,
                    )
                    Text(
                        text = trackTitle,
                        color = TvWhite,
                        fontSize = 36.sp,
                        fontWeight = FontWeight.ExtraBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (state.artist.isNotBlank()) {
                        Text(
                            text = state.artist,
                            color = TvInk.copy(alpha = 0.88f),
                            fontSize = 22.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (state.albumTitle.isNotBlank() && !state.albumTitle.equals(state.artist, ignoreCase = true)) {
                        Text(
                            text = state.albumTitle,
                            color = TvDim,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    if (state.buffering) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.padding(top = 4.dp),
                        ) {
                            CircularProgressIndicator(color = accent, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                            Text("Buffering audio stream…", color = TvDim, fontSize = 14.sp)
                        }
                    }
                    state.error?.takeIf { it.isNotBlank() }?.let { err ->
                        Text(
                            text = err,
                            color = TvDanger,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 2,
                        )
                    }

                    Spacer(Modifier.height(8.dp))

                    TvMusicSeekBar(
                        positionMs = state.positionMs,
                        durationMs = state.durationMs,
                        accentColor = accent,
                        onSeek = model::seekMusicTo,
                    )

                    Spacer(Modifier.height(6.dp))

                    // D-pad transport row
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (hasQueue) {
                            TvFocusButton("Prev", onClick = model::prevMusicTrack)
                        }
                        TvFocusButton("-15s", onClick = { model.skipMusicBy(-15_000L) })
                        TvFocusButton(
                            label = if (state.playing) "Pause" else "Play",
                            primary = true,
                            modifier = Modifier.focusRequester(playPauseFocus),
                            onClick = model::toggleMusicPlayPause,
                        )
                        TvFocusButton("+15s", onClick = { model.skipMusicBy(15_000L) })
                        if (hasQueue) {
                            TvFocusButton("Next", onClick = model::nextMusicTrack)
                        }
                        TvFocusButton("Stop", accent = TvDanger, onClick = model::stopMusic)
                    }
                }

                // Queue sidebar when playing an album / multi-track list
                if (hasQueue) {
                    Column(
                        modifier = Modifier
                            .width(300.dp)
                            .fillMaxHeight()
                            .clip(RoundedCornerShape(20.dp))
                            .background(TvSurface.copy(alpha = 0.80f))
                            .border(1.dp, TvWhite.copy(alpha = 0.12f), RoundedCornerShape(20.dp))
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = "UP NEXT (${state.queue.size})",
                            color = TvDim,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 1.2.sp,
                        )
                        LazyColumn(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                            contentPadding = PaddingValues(bottom = 8.dp),
                        ) {
                            itemsIndexed(state.queue, key = { idx, row -> "${idx}_${row.entry.key}" }) { idx, row ->
                                val isCur = idx == state.index
                                TvFocusableCard(onClick = { model.playMusicQueueIndex(idx) }) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        Text(
                                            text = "${idx + 1}",
                                            color = if (isCur) accent else TvDim,
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.Bold,
                                            modifier = Modifier.width(22.dp),
                                        )
                                        Column(Modifier.weight(1f)) {
                                            Text(
                                                text = row.name,
                                                color = if (isCur) accent else TvInk,
                                                fontSize = 14.sp,
                                                fontWeight = if (isCur) FontWeight.Bold else FontWeight.Medium,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            if (row.artist.isNotBlank()) {
                                                Text(
                                                    text = row.artist,
                                                    color = TvDim,
                                                    fontSize = 12.sp,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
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

            // Bottom hint
            Text(
                text = "Press Back to minimize and keep listening while browsing PearTube",
                color = TvDim.copy(alpha = 0.85f),
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}
