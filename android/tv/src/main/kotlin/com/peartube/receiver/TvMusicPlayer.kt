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

enum class TvMusicControlKind { None, Play, Pause, Seek, Stop }

data class TvMusicControlPlan(
    val kind: TvMusicControlKind = TvMusicControlKind.None,
    val targetPositionMs: Long? = null,
)

object TvMusicCastLogic {
    private val MUSIC_ID_PREFIXES = listOf("music:", "audio:", "album:", "mb:", "discogs:", "track:", "ytmusic:", "soundcloud:")
    private val MUSIC_KEY_PREFIXES = listOf("music:", "audio:", "ext:ytmusic:", "ext:music:", "ytmusic:")
    private val AUDIO_EXT_REGEX = Regex("""\.(mp3|flac|m4a|aac|ogg|opus|wav|alac|aiff)(\?.*)?$""", RegexOption.IGNORE_CASE)
    private val SEPARATORS = listOf(" — ", " – ", " - ")

    fun isMusicCast(cmd: TvCommand, matchedEntry: Entry? = null): Boolean {
        val kindLower = cmd.mediaKind.trim().lowercase(Locale.ROOT)
        if (kindLower == "music" || kindLower == "audio") return true
        if (kindLower == "video" || kindLower == "movie" || kindLower == "series") return false
        if (matchedEntry?.music != null) return true
        if (matchedEntry != null && hasMusicPrefix(matchedEntry.id, MUSIC_ID_PREFIXES)) return true
        if (hasMusicPrefix(cmd.entryId, MUSIC_ID_PREFIXES)) return true
        if (hasMusicPrefix(cmd.entryKey, MUSIC_KEY_PREFIXES)) return true
        val url = cmd.streamUrl ?: cmd.httpStreamUrl ?: ""
        return AUDIO_EXT_REGEX.containsMatchIn(cmd.title) ||
            AUDIO_EXT_REGEX.containsMatchIn(cmd.entryId) ||
            AUDIO_EXT_REGEX.containsMatchIn(url)
    }

    fun isAudioOnlyTracks(tracks: List<Track>): Boolean =
        tracks.any { it.kind.equals("audio", ignoreCase = true) } &&
            tracks.none { it.kind.equals("video", ignoreCase = true) }

    fun shouldShowBottomMiniBar(state: TvMusicPlayerState): Boolean =
        state.isActive && !state.expanded && !state.isCast

    fun parseCastTrackMetadata(cmd: TvCommand, matchedEntry: Entry? = null): TvCastMusicMetadata {
        val rawTitle = cmd.title.trim().ifBlank { matchedEntry?.title?.trim().orEmpty() }.ifBlank { "Cast Music" }
        val explicitArtist = cmd.artist.trim().ifBlank { matchedEntry?.music?.artist?.trim().orEmpty() }
        val explicitAlbum = cmd.album.trim().ifBlank { if (matchedEntry?.music != null) matchedEntry.title.trim() else "" }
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
        val seed = abs("${finalTitle.lowercase(Locale.ROOT)}|${finalArtist.lowercase(Locale.ROOT)}|${cmd.entryKey}".hashCode().toLong()).coerceAtLeast(1L)
        return TvCastMusicMetadata(finalTitle, finalArtist, finalAlbum, cmd.artUrl.trim(), seed, buildMonogram(finalTitle, finalArtist))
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
            "seek" -> positionMs?.let { TvMusicControlPlan(TvMusicControlKind.Seek, clampSeek(it, state.durationMs)) } ?: TvMusicControlPlan()
            "skip" -> deltaMs?.let { TvMusicControlPlan(TvMusicControlKind.Seek, clampSeek(state.positionMs + it, state.durationMs)) } ?: TvMusicControlPlan()
            "stop" -> TvMusicControlPlan(TvMusicControlKind.Stop)
            else -> TvMusicControlPlan()
        }
    }

    fun clampSeek(rawMs: Long, durationMs: Long): Long {
        val nonNeg = rawMs.coerceAtLeast(0L)
        return if (durationMs > 0L) nonNeg.coerceAtMost(durationMs) else nonNeg
    }

    fun buildCastMusicReportJson(state: TvMusicPlayerState, ended: Boolean = false, idle: Boolean = false): JSONObject =
        if (idle) {
            JSONObject().put("idle", true).put("playing", false).put("buffering", false).put("ended", true).put("positionMs", 0L)
        } else {
            JSONObject()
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
        return lower.isNotEmpty() && prefixes.any { lower.startsWith(it) }
    }

    private fun stripTrailingArtist(rawTitle: String, artist: String): String {
        for (sep in SEPARATORS) {
            val suffix = "$sep$artist"
            if (rawTitle.endsWith(suffix, ignoreCase = true)) {
                val stripped = rawTitle.dropLast(suffix.length).trim()
                if (stripped.isNotEmpty()) return stripped
            }
        }
        return rawTitle
    }

    private fun splitTitleAndArtist(raw: String): Pair<String, String> {
        for (sep in SEPARATORS) {
            val idx = raw.indexOf(sep)
            if (idx > 0 && idx + sep.length < raw.length) {
                val left = raw.substring(0, idx).trim()
                val right = raw.substring(idx + sep.length).trim()
                if (left.isNotEmpty() && right.isNotEmpty()) return left to right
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
    val p1 by transition.animateFloat(0.28f, 1.0f, infiniteRepeatable(tween(420, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "eq1")
    val p2 by transition.animateFloat(0.88f, 0.24f, infiniteRepeatable(tween(520, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "eq2")
    val p3 by transition.animateFloat(0.42f, 0.96f, infiniteRepeatable(tween(360, easing = FastOutSlowInEasing), RepeatMode.Reverse), label = "eq3")
    val heights = if (playing) listOf(p1, p2, p3) else listOf(0.35f, 0.55f, 0.35f)
    Row(modifier = modifier.height(maxHeight), horizontalArrangement = Arrangement.spacedBy(2.dp), verticalAlignment = Alignment.Bottom) {
        heights.forEach { frac ->
            Box(Modifier.width(barWidth).fillMaxHeight(frac.coerceIn(0.2f, 1f)).clip(CircleShape).background(color))
        }
    }
}

@Composable
fun TvMusicTopNavPill(
    state: TvMusicPlayerState,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val title = state.displayTitle.ifBlank { return }
    var focused by remember { mutableStateOf(false) }
    val fg = if (focused) TvPearlInk else TvInk
    val eqColor = if (focused) TvPearlInk else if (state.isCast) TvAccent else TvBrandHover

    Row(
        modifier = modifier
            .clip(CircleShape)
            .background(if (focused) TvPearl else TvBrandSoft.copy(alpha = 0.88f))
            .border(if (focused) 1.5.dp else 0.dp, if (focused) TvWhite else Color.Transparent, CircleShape)
            .tvClickable(onFocusChange = { focused = it }, onClick = onClick)
            .padding(horizontal = 11.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        TvMusicEqualizerBars(state.playing, eqColor, barWidth = 2.5.dp, maxHeight = 12.dp)
        Text(title, color = fg, fontSize = 13.sp, fontWeight = FontWeight.Bold, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 116.dp))
        if (state.isCast) {
            Box(
                Modifier.clip(CircleShape)
                    .background(if (focused) TvPearlInk.copy(alpha = 0.14f) else TvAccent.copy(alpha = 0.2f))
                    .padding(horizontal = 5.dp, vertical = 2.dp),
            ) {
                Text("CAST", color = if (focused) TvPearlInk else TvAccent, fontSize = 9.5.sp, fontWeight = FontWeight.ExtraBold, letterSpacing = 0.5.sp, maxLines = 1, softWrap = false)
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
    val progressFrac = if (state.durationMs > 0L) (state.positionMs.toFloat() / state.durationMs.toFloat()).coerceIn(0f, 1f) else 0f
    val hasQueueControls = state.queue.size > 1
    var infoFocused by remember { mutableStateOf(false) }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .tvPanel(RoundedCornerShape(18.dp), TvCardElevated.copy(alpha = 0.96f))
            .border(if (infoFocused) 1.5.dp else TvStrokeHairline, if (infoFocused) TvPearl else TvFloatEdge, RoundedCornerShape(18.dp)),
    ) {
        Box(Modifier.fillMaxWidth().height(3.dp).background(TvWhite.copy(alpha = 0.08f))) {
            Box(Modifier.fillMaxWidth(progressFrac).fillMaxHeight().background(if (state.isCast) TvAccent else TvBrand))
        }
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .clip(RoundedCornerShape(12.dp))
                    .background(if (infoFocused) TvWhite.copy(alpha = 0.10f) else Color.Transparent)
                    .tvClickable(onFocusChange = { infoFocused = it }, onClick = onOpenPlayer)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Box(
                    Modifier.size(46.dp).clip(RoundedCornerShape(10.dp)).border(TvStrokeHairline, TvArtEdge, RoundedCornerShape(10.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    TvPosterImage(state.artUrl, trackTitle, state.monogram, state.seed, Modifier.fillMaxSize())
                    Box(
                        Modifier.align(Alignment.BottomEnd).padding(4.dp).clip(RoundedCornerShape(4.dp))
                            .background(TvBg.copy(alpha = 0.78f)).padding(horizontal = 4.dp, vertical = 3.dp),
                    ) {
                        TvMusicEqualizerBars(state.playing, if (state.isCast) TvAccent else TvBrandHover, barWidth = 2.dp, maxHeight = 9.dp)
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(trackTitle, color = TvInk, fontSize = 15.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                        if (state.isCast) TvBadge("CAST", TvAccent, TvAccent.copy(alpha = 0.16f))
                        if (state.buffering) CircularProgressIndicator(color = TvBrandHover, strokeWidth = 2.dp, modifier = Modifier.size(13.dp))
                    }
                    val timeStr = if (state.durationMs > 0L) "${clock(state.positionMs)} / ${clock(state.durationMs)}" else clock(state.positionMs)
                    val subtitleParts = listOfNotNull(
                        state.artist.takeIf { it.isNotBlank() },
                        state.albumTitle.takeIf { it.isNotBlank() && !it.equals(state.artist, ignoreCase = true) },
                        timeStr,
                    )
                    Text(subtitleParts.joinToString(" · "), color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }

            TvFocusButton("Open Player", primary = true, onClick = onOpenPlayer)
            if (hasQueueControls) TvFocusButton("Prev", onClick = onPrev)
            TvFocusButton(if (state.playing) "Pause" else "Play", onClick = onTogglePlay)
            if (hasQueueControls) TvFocusButton("Next", onClick = onNext)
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
            .border(if (focused) 1.5.dp else 0.dp, if (focused) TvPearl.copy(alpha = 0.85f) else Color.Transparent, RoundedCornerShape(14.dp))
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
                        onSeek(((offset.x / barWidthPx.toFloat()).coerceIn(0f, 1f) * dur.toFloat()).toLong())
                    }
                }
            },
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Canvas(Modifier.fillMaxWidth().height(if (focused) 18.dp else 12.dp)) {
            val trackH = if (focused) 7.dp.toPx() else 5.dp.toPx()
            val cy = size.height / 2f
            val top = cy - trackH / 2f
            val radius = CornerRadius(trackH / 2f, trackH / 2f)
            drawRoundRect(TvWhite.copy(alpha = 0.22f), Offset(0f, top), Size(size.width, trackH), radius)
            val fillW = (size.width * frac).coerceIn(0f, size.width)
            if (fillW > 0f) {
                drawRoundRect(if (focused) TvPearl else accentColor, Offset(0f, top), Size(fillW, trackH), radius)
            }
            if (focused && dur > 0L) {
                val knobR = 7.5.dp.toPx()
                drawCircle(TvWhite, knobR, Offset(fillW.coerceIn(knobR, (size.width - knobR).coerceAtLeast(knobR)), cy))
            }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
            val summary = buildString {
                append(clock(positionMs))
                append(" / ")
                append(if (dur > 0L) clock(dur) else "--:--")
                if (remainingMs > 0L) append("  ·  -${clock(remainingMs)}")
                if (endsAt != null) append("  ·  $endsAt")
            }
            Text(summary, color = TvInk, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
            if (focused && dur > 0L) {
                Text("◀ / ▶ Scrub", color = TvPearl, fontSize = 13.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(start = 12.dp))
            }
        }
    }
}

@Composable
fun TvFullMusicPlayerScreen(model: TvModel, state: TvMusicPlayerState) {
    val playPauseFocus = remember { FocusRequester() }
    val clockState = LocalTvClock.current
    val trackTitle = state.displayTitle.ifBlank { "Now Playing" }
    val hasQueue = state.queue.size > 1
    val accent = if (state.isCast) TvAccent else TvBrandHover

    BackHandler(enabled = true) { model.minimizeMusicPlayer() }
    TvDelayedFocus(Unit, target = playPauseFocus, delayMs = 70L)

    Box(Modifier.fillMaxSize().background(TvBg)) {
        TvFullBleedBackdrop(state.artUrl, trackTitle, state.seed, bottomScrimAlpha = 0.92f)
        Box(
            Modifier.fillMaxSize().background(
                Brush.radialGradient(
                    0f to (if (state.isCast) TvAccent else TvBrand).copy(alpha = 0.22f),
                    0.55f to TvBg.copy(alpha = 0.72f),
                    1f to TvBg.copy(alpha = 0.94f),
                ),
            ),
        )

        Column(Modifier.fillMaxSize().padding(horizontal = 56.dp, vertical = 32.dp), verticalArrangement = Arrangement.SpaceBetween) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    TvMusicEqualizerBars(state.playing, accent, barWidth = 3.dp, maxHeight = 16.dp)
                    TvBadge(if (state.isCast) TvMusicCastLogic.castSourceBadgeLabel(state.castMode) else "MUSIC PLAYER", accent, accent.copy(alpha = 0.16f))
                    val techBadge = listOfNotNull(
                        state.audioCodec?.takeIf { it.isNotBlank() }?.uppercase(Locale.ROOT),
                        state.audioOutput?.takeIf { it.isNotBlank() },
                    ).joinToString(" · ")
                    if (techBadge.isNotEmpty()) {
                        TvBadge(techBadge, TvInk.copy(alpha = 0.85f), TvWhite.copy(alpha = 0.10f))
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Text(clockState.wallClockText, color = TvInk.copy(alpha = 0.88f), fontSize = 18.sp, fontWeight = FontWeight.Medium)
                    TvFocusButton("Minimize", onClick = model::minimizeMusicPlayer)
                }
            }

            Row(
                Modifier.fillMaxWidth().weight(1f).padding(vertical = 24.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(44.dp),
            ) {
                Box(
                    Modifier.size(292.dp).clip(RoundedCornerShape(24.dp)).border(TvStrokeHairline, TvArtEdge, RoundedCornerShape(24.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    TvPosterImage(state.artUrl, trackTitle, state.monogram, state.seed, Modifier.fillMaxSize())
                }

                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(if (state.isCast) "NOW CASTING" else "NOW PLAYING", color = accent, fontSize = 13.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.6.sp)
                    Text(trackTitle, color = TvWhite, fontSize = 36.sp, fontWeight = FontWeight.ExtraBold, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    if (state.artist.isNotBlank()) {
                        Text(state.artist, color = TvInk.copy(alpha = 0.88f), fontSize = 22.sp, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (state.albumTitle.isNotBlank() && !state.albumTitle.equals(state.artist, ignoreCase = true)) {
                        Text(state.albumTitle, color = TvDim, fontSize = 16.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (state.buffering) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 4.dp)) {
                            CircularProgressIndicator(color = accent, strokeWidth = 2.dp, modifier = Modifier.size(16.dp))
                            Text("Buffering audio stream…", color = TvDim, fontSize = 14.sp)
                        }
                    }
                    state.error?.takeIf { it.isNotBlank() }?.let {
                        Text(it, color = TvDanger, fontSize = 14.sp, fontWeight = FontWeight.Medium, maxLines = 2)
                    }
                    Spacer(Modifier.height(8.dp))
                    TvMusicSeekBar(state.positionMs, state.durationMs, accent, model::seekMusicTo)
                    Spacer(Modifier.height(6.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                        if (hasQueue) TvFocusButton("Prev", onClick = model::prevMusicTrack)
                        TvFocusButton("-15s", onClick = { model.skipMusicBy(-15_000L) })
                        TvFocusButton(if (state.playing) "Pause" else "Play", primary = true, modifier = Modifier.focusRequester(playPauseFocus), onClick = model::toggleMusicPlayPause)
                        TvFocusButton("+15s", onClick = { model.skipMusicBy(15_000L) })
                        if (hasQueue) TvFocusButton("Next", onClick = model::nextMusicTrack)
                        TvFocusButton("Stop", accent = TvDanger, onClick = model::stopMusic)
                    }
                }

                if (hasQueue) {
                    Column(
                        Modifier.width(300.dp).fillMaxHeight().tvPanel(RoundedCornerShape(20.dp), TvCardElevated.copy(alpha = 0.86f)).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text("UP NEXT (${state.queue.size})", color = TvDim, fontSize = 12.sp, fontWeight = FontWeight.Bold, letterSpacing = 1.2.sp)
                        LazyColumn(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(8.dp), contentPadding = PaddingValues(bottom = 8.dp)) {
                            itemsIndexed(state.queue, key = { idx, row -> "${idx}_${row.entry.key}" }) { idx, row ->
                                val isCur = idx == state.index
                                TvFocusableCard(onClick = { model.playMusicQueueIndex(idx) }, containerColor = TvSurface) {
                                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                        Text("${idx + 1}", color = if (isCur) accent else TvDim, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.width(22.dp))
                                        Column(Modifier.weight(1f)) {
                                            Text(row.name, color = if (isCur) accent else TvInk, fontSize = 14.sp, fontWeight = if (isCur) FontWeight.Bold else FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            if (row.artist.isNotBlank()) {
                                                Text(row.artist, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Text("Press Back to minimize and keep listening while browsing PearTube", color = TvDim.copy(alpha = 0.85f), fontSize = 13.sp, fontWeight = FontWeight.Medium)
        }
    }
}
