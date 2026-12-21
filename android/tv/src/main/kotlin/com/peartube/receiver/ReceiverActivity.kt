package com.peartube.receiver

import android.app.Activity
import com.peartube.shared.ActiveEngineBridge
import com.peartube.shared.IpcByteSource
import android.os.Bundle
import android.os.SystemClock
import android.view.KeyEvent
import android.view.ViewGroup
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.compose.ui.platform.ComposeView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.peartube.app.BufferingStallTracker
import com.peartube.app.ERROR_BANNER_AUTO_DISMISS_MS
import com.peartube.app.LocalStreamProxy
import com.peartube.app.MediaSegments
import com.peartube.app.NOTICE_BANNER_AUTO_DISMISS_MS
import com.peartube.app.SkipPrompt
import com.peartube.app.detectSkipCreditsOrNextPrompt
import com.peartube.app.detectSkipIntroPrompt
import com.peartube.app.StoryboardFrameSource
import com.peartube.app.chapterEndMs
import com.peartube.app.chapterSegments
import com.peartube.app.chapterSnapTarget
import com.peartube.app.ChapterFrameSource
import com.peartube.app.shownChapterIndex
import com.peartube.app.normalizePlaybackChapters
import com.peartube.app.player.Chapter
import com.peartube.app.player.NativePlayer
import com.peartube.app.player.PlayerHost
import com.peartube.app.player.PlayerState
import com.peartube.app.player.Track
import com.peartube.app.plural
import com.peartube.player.tv.MiniPlayer
import com.peartube.player.tv.TvPlayer
import com.peartube.player.tv.TvTransport
import com.peartube.shared.clock
import com.peartube.shared.formatBytes
import com.peartube.shared.prettyCodec
import com.peartube.shared.setImmersive
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.util.Locale
import kotlin.math.roundToInt

private typealias VideoMediaKeys = (KeyEvent) -> Boolean

class ReceiverActivity : ComponentActivity() {
    private lateinit var player: PlayerHost
    private var miniMediaKeys: VideoMediaKeys? = null
    internal val playerLifecycle by lazy {
        TvPlayerLifecycle(sessionPause = (application as ReceiverApp).model.playbackPauseState)
    }
    internal val activePlayerHandle: Long
        get() = playerLifecycle.activeHandle
    internal val userPaused: Boolean
        get() = playerLifecycle.userPaused
    internal val suspendedByStop: Boolean
        get() = playerLifecycle.suspendedByStop

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setShowWhenLocked(true)
        setTurnScreenOn(true)
        val app = application as ReceiverApp
        player = PlayerHost(this)
        setContent {
            MaterialTheme(
                colorScheme = darkColorScheme(
                    primary = TvBrand,
                    background = TvBg,
                    surface = TvBg,
                    onBackground = TvInk,
                    onSurface = TvInk,
                ),
            ) {
                ProvideTvClock {
                    TvAppRoot(
                        activity = this,
                        model = app.model,
                        worker = app.worker,
                        host = player,
                        setMiniMediaKeys = { miniMediaKeys = it },
                    )
                }
            }
        }
        window.decorView.post { ensureComposeFocus() }
    }

    internal fun ensureComposeFocus() {
        val content = window.decorView.findViewById<ViewGroup>(android.R.id.content) ?: return
        var composeView: ComposeView? = null
        for (i in 0 until content.childCount) {
            val child = content.getChildAt(i) ?: continue
            if (child is ComposeView) {
                composeView = child
            } else {
                child.isFocusable = false
                child.isFocusableInTouchMode = false
                if (child is ViewGroup) {
                    child.descendantFocusability = ViewGroup.FOCUS_BLOCK_DESCENDANTS
                }
            }
        }
        composeView?.apply {
            // ComposeView is a wrapper ViewGroup around AndroidComposeView (child 0).
            // Never make ComposeView itself focusable: if it grabs focus, AndroidComposeView
            // never receives D-pad key events after a Dialog closes.
            isFocusable = false
            isFocusableInTouchMode = false
            descendantFocusability = ViewGroup.FOCUS_AFTER_DESCENDANTS
            val composeHost = getChildAt(0)
            if (composeHost != null && !composeHost.hasFocus()) {
                composeHost.requestFocus()
            }
        }
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN) {
            // The browse route owns focus in mini mode, not the video surface.
            if (activePlayerHandle != 0L && miniMediaKeys?.invoke(event) == true) return true
            if (activePlayerHandle == 0L) {
                val model = (application as ReceiverApp).model
                if (model.musicState.value.isActive) {
                    when (event.keyCode) {
                        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> {
                            model.toggleMusicPlayPause()
                            return true
                        }
                        KeyEvent.KEYCODE_MEDIA_PLAY -> {
                            if (!model.musicState.value.playing) model.toggleMusicPlayPause()
                            return true
                        }
                        KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                            if (model.musicState.value.playing) model.toggleMusicPlayPause()
                            return true
                        }
                        KeyEvent.KEYCODE_MEDIA_NEXT -> {
                            model.nextMusicTrack()
                            return true
                        }
                        KeyEvent.KEYCODE_MEDIA_PREVIOUS -> {
                            model.prevMusicTrack()
                            return true
                        }
                    }
                }
            }
            when (event.keyCode) {
                KeyEvent.KEYCODE_DPAD_UP,
                KeyEvent.KEYCODE_DPAD_DOWN,
                KeyEvent.KEYCODE_DPAD_LEFT,
                KeyEvent.KEYCODE_DPAD_RIGHT,
                KeyEvent.KEYCODE_DPAD_CENTER,
                KeyEvent.KEYCODE_ENTER,
                KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                    val focused = currentFocus
                    if (focused == null || focused is ComposeView) {
                        ensureComposeFocus()
                    }
                }
            }
        }
        return super.dispatchKeyEvent(event)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) {
            ensureComposeFocus()
        }
    }

    override fun onStart() {
        super.onStart()
        playerLifecycle.onActivityStart()
    }

    override fun onResume() {
        super.onResume()
        val app = application as ReceiverApp
        app.worker.activityResumed = true
        app.model.remoteKeyInjector = { keyCode -> injectRemoteKey(keyCode) }
        window.decorView.post { ensureComposeFocus() }
    }

    internal fun injectRemoteKey(keyCode: Int) {
        if (isFinishing || isDestroyed) return
        ensureComposeFocus()
        val now = SystemClock.uptimeMillis()
        val down = KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0)
        val up = KeyEvent(now, now + 20L, KeyEvent.ACTION_UP, keyCode, 0)
        val handledDown = dispatchKeyEvent(down)
        val handledUp = dispatchKeyEvent(up)
        if (keyCode == KeyEvent.KEYCODE_BACK && !handledDown && !handledUp) {
            onBackPressedDispatcher.onBackPressed()
        }
    }

    override fun onPause() {
        (application as ReceiverApp).worker.activityResumed = false
        super.onPause()
    }

    override fun onStop() {
        playerLifecycle.onActivityStop()
        super.onStop()
    }

    override fun onDestroy() {
        val app = application as ReceiverApp
        app.model.remoteKeyInjector = null
        playerLifecycle.onActivityDestroy()
        player.destroy()
        super.onDestroy()
    }
}

private fun formatStorageFree(bytes: Long, external: Boolean): String? {
    if (bytes <= 0L) return null
    val sizeTxt = formatBytes(bytes)
    return if (external) "$sizeTxt external seed drive ready" else "$sizeTxt internal seed storage"
}

private fun shortTrackBadge(track: Track?): String {
    if (track == null) return "None"
    val lang = (track.language ?: track.title ?: "#${track.stream}").trim().uppercase(Locale.ROOT)
    return "$lang · ${prettyCodec(track.codec)}"
}

private fun fullTrackTitle(track: Track): String {
    val parts = buildList {
        track.title?.takeIf { it.isNotBlank() }?.let(::add)
        track.language?.takeIf { it.isNotBlank() }?.uppercase(Locale.ROOT)?.let(::add)
        add(prettyCodec(track.codec))
    }
    return parts.distinct().joinToString(" · ")
}

private fun tracksSignature(st: PlayerState): String =
    "${st.tracks.size}:${st.tracks.firstOrNull()?.stream ?: -1}:${st.tracks.lastOrNull()?.stream ?: -1}"

private fun playerStateJson(
    st: PlayerState,
    endedOverride: Boolean = st.ended,
    includeTracks: Boolean = true,
): JSONObject {
    val obj = JSONObject()
        .put("positionMs", st.positionMs)
        .put("durationMs", st.durationMs ?: JSONObject.NULL)
        .put("playing", st.playing && !endedOverride)
        .put("buffering", st.buffering && !endedOverride)
        .put("ended", endedOverride)
        .put("error", st.error ?: JSONObject.NULL)
        .put("audio", st.audio ?: -1)
        .put("subtitle", st.subtitle ?: -1)
        .put("videoDecoder", st.videoDecoder ?: JSONObject.NULL)
        .put("videoDynamicRange", st.videoDynamicRange ?: JSONObject.NULL)
        .put("videoBitDepth", st.videoBitDepth ?: JSONObject.NULL)
        .put("audioOutput", st.audioOutput ?: JSONObject.NULL)
        .put("droppedFrames", st.droppedFrames)
    if (includeTracks) {
        val tracks = JSONArray().apply {
            st.tracks.forEach { t ->
                put(
                    JSONObject()
                        .put("stream", t.stream)
                        .put("kind", t.kind)
                        .put("codec", t.codec)
                        .put("language", t.language ?: JSONObject.NULL)
                        .put("title", t.title ?: JSONObject.NULL),
                )
            }
        }
        obj.put("tracks", tracks)
    }
    return obj
}

@Composable
private fun TvHudButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    accent: Color = TvInk,
    primary: Boolean = false,
    busy: Boolean = false,
    onInteraction: () -> Unit = {},
) {
    var focused by remember { mutableStateOf(false) }
    val bg = when {
        focused -> TvPearl
        primary -> TvPearl.copy(alpha = 0.88f)
        else -> TvBlack.copy(alpha = 0.58f)
    }
    val borderCol = when {
        focused -> TvWhite
        primary -> Color.Transparent
        else -> TvOverVideoEdge
    }
    Box(
        modifier
            .clip(CircleShape)
            .background(bg)
            .border(if (focused) TvStrokeFocus else TvStrokeHairline, borderCol, CircleShape)
            .tvClickable(
                enabled = !busy,
                onFocused = onInteraction,
                onFocusChange = { focused = it },
                onClick = {
                    onInteraction()
                    onClick()
                },
            )
            .padding(horizontal = 18.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label,
            color = if (focused || primary) TvPearlInk else accent,
            fontSize = 14.sp,
            fontWeight = if (focused || primary) FontWeight.Bold else FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun TvSeekBar(
    positionMs: Long,
    durationMs: Long?,
    chapters: List<Chapter> = emptyList(),
    // Chapter-snap scrub: a target that only commits on OK. The player root owns it, so its Back handler
    // cancels the scrub before Back does anything else; losing focus cancels too.
    pendingMs: Long? = null,
    onPendingChange: (Long?) -> Unit = {},
    frameSource: ChapterFrameSource? = null,
    apiUrl: String? = null,
    onSeek: (Long) -> Unit,
    onInteraction: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var focused by remember { mutableStateOf(false) }
    var barWidthPx by remember { mutableIntStateOf(1) }
    val clockState = LocalTvClock.current
    val dur = (durationMs ?: 0L).coerceAtLeast(0L)
    val snaps = chapters.size >= 2 && dur > 0L
    val frac = if (dur > 0L) (positionMs.toFloat() / dur.toFloat()).coerceIn(0f, 1f) else 0f
    val pendingFrac = pendingMs?.let { if (dur > 0L) (it.toFloat() / dur.toFloat()).coerceIn(0f, 1f) else null }
    val remainingMs = if (dur > 0L) (dur - positionMs).coerceAtLeast(0L) else 0L
    val endsAt = clockState.endsAtText(remainingMs.takeIf { it > 0L })
    val activeChapter = remember(chapters, positionMs) {
        chapters.lastOrNull { it.startMs <= positionMs }?.title?.takeIf { it.isNotBlank() }
    }
    val segments = remember(chapters, dur) { chapterSegments(chapters, dur) }

    pendingMs?.let { target ->
        val idx = shownChapterIndex(chapters, target)
        val ch = chapters.getOrNull(idx)
        val delta = target - positionMs
        Row(
            Modifier
                .padding(bottom = 10.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(TvBlack.copy(alpha = 0.72f))
                .border(1.dp, TvPearl.copy(alpha = 0.5f), RoundedCornerShape(14.dp))
                .padding(horizontal = 16.dp, vertical = 10.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            // The target chapter's frame large, its neighbours small on each side.
            if (ch != null && frameSource != null) {
                chapters.getOrNull(idx - 1)?.let { prev ->
                    TvChapterFrameTile(prev, idx - 1, frameSource.frameFor(prev, durationMs), apiUrl, watched = false, focused = false, Modifier.width(120.dp).alpha(0.6f))
                }
                TvChapterFrameTile(ch, idx, frameSource.frameFor(ch, durationMs), apiUrl, watched = false, focused = true, Modifier.width(260.dp))
                chapters.getOrNull(idx + 1)?.let { next ->
                    TvChapterFrameTile(next, idx + 1, frameSource.frameFor(next, durationMs), apiUrl, watched = false, focused = false, Modifier.width(120.dp).alpha(0.6f))
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (ch != null) {
                    Text("Chapter ${idx + 1} · ${ch.title}", color = TvInk, fontSize = 18.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    val lenMin = ((chapterEndMs(ch, durationMs) - ch.startMs) / 60_000L).coerceAtLeast(1L)
                    val where = if (delta >= 0L) "${clock(delta)} ahead of where you were" else "${clock(-delta)} before where you were"
                    Text("$lenMin min · $where", color = TvDim, fontSize = 14.sp)
                }
                Text("${clock(target)} · was ${clock(positionMs)}", color = TvPearl, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                Text("OK Play from here    Back Cancel", color = TvDim, fontSize = 12.sp)
            }
        }
    }

    Column(
        modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (focused) TvWhite.copy(alpha = 0.08f) else Color.Transparent)
            .border(if (focused) 1.5.dp else 0.dp, if (focused) TvPearl.copy(alpha = 0.85f) else Color.Transparent, RoundedCornerShape(12.dp))
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .onFocusChanged {
                focused = it.isFocused
                if (it.isFocused) onInteraction() else onPendingChange(null)
            }
            .onPreviewKeyEvent { ev ->
                if (!focused || dur <= 0L) return@onPreviewKeyEvent false
                val code = ev.nativeKeyEvent.keyCode
                if (ev.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                val repeat = ev.nativeKeyEvent.repeatCount
                val stepMs = TvClockLogic.seekStepMs(repeat)
                when (code) {
                    KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_DPAD_RIGHT -> {
                        val forward = code == KeyEvent.KEYCODE_DPAD_RIGHT
                        onInteraction()
                        if (!snaps) {
                            onSeek(if (forward) (positionMs + stepMs).coerceAtMost(dur) else (positionMs - stepMs).coerceAtLeast(0L))
                        } else {
                            val from = pendingMs ?: positionMs
                            // A press snaps to the next or previous chapter start; a hold seeks finely.
                            onPendingChange(if (repeat == 0) {
                                chapterSnapTarget(chapters, from, forward) ?: if (forward) from else 0L
                            } else {
                                (if (forward) from + stepMs else from - stepMs).coerceIn(0L, dur)
                            })
                        }
                        true
                    }
                    KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> {
                        val target = pendingMs ?: return@onPreviewKeyEvent false
                        onPendingChange(null)
                        onInteraction()
                        onSeek(target)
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
                        onInteraction()
                        val target = ((offset.x / barWidthPx.toFloat()).coerceIn(0f, 1f) * dur.toFloat()).toLong()
                        onSeek(target)
                    }
                }
            },
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Track with chapter segment gaps, a pending scrub target, and the scrubber knob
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
                color = TvWhite.copy(alpha = 0.24f),
                topLeft = Offset(0f, top),
                size = Size(size.width, trackH),
                cornerRadius = radius,
            )
            val fillW = (size.width * frac).coerceIn(0f, size.width)
            if (fillW > 0f) {
                drawRoundRect(
                    color = if (focused) TvPearl else TvBrand,
                    topLeft = Offset(0f, top),
                    size = Size(fillW, trackH),
                    cornerRadius = radius,
                )
            }
            pendingFrac?.let { pf ->
                val px = size.width * pf
                drawRoundRect(
                    color = TvPearl.copy(alpha = 0.35f),
                    topLeft = Offset(minOf(fillW, px), top),
                    size = Size(kotlin.math.abs(px - fillW), trackH),
                )
            }
            // Real gaps between chapter segments, cut through the track.
            if (segments.isNotEmpty()) {
                val gapW = 3.dp.toPx()
                segments.drop(1).forEach { seg ->
                    val x = size.width * seg.from
                    drawRect(
                        color = TvBg,
                        topLeft = Offset(x - gapW / 2f, top - 1f),
                        size = Size(gapW, trackH + 2f),
                    )
                }
            }
            if (focused && dur > 0L) {
                val knobR = 7.5.dp.toPx()
                val knobX = (pendingFrac?.let { size.width * it } ?: fillW).coerceIn(knobR, (size.width - knobR).coerceAtLeast(knobR))
                drawCircle(color = if (pendingFrac != null) TvPearl else TvWhite, radius = knobR, center = Offset(knobX, cy))
            }
        }
        Row(
            Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val timeSummary = buildString {
                append("${clock(positionMs)} / ${durationMs?.let(::clock) ?: "--:--"}")
                if (remainingMs > 0L) {
                    append("  ·  -${clock(remainingMs)}")
                }
                if (endsAt != null) {
                    append("  ·  $endsAt")
                }
                if (activeChapter != null) {
                    append("  ·  $activeChapter")
                }
            }
            Text(
                timeSummary,
                color = TvWhite,
                fontSize = 14.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (focused) {
                Text(
                    when {
                        pendingMs != null -> "◀▶ Next chapter   Hold Fine seek   OK Jump   Back Cancel"
                        snaps -> "◀▶ Chapter   Hold Fine seek"
                        else -> "◀ / ▶ Scrub (hold to accelerate)"
                    },
                    color = TvPearl,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(start = 12.dp),
                )
            }
        }
    }
}

private enum class TvOverlaySheet { Chapters, Audio, Subtitles, UpNext, Info }

private data class TvUpNextCountdown(
    val id: Long,
    val nextItem: TvVideoQueueItem,
    val secondsLeft: Int,
    val totalSeconds: Int = 6,
)

// Keep the same browser, scroll state and focus tree when Close retires the presentation.
@Composable
internal fun TvPlayer.Browse(
    model: TvModel,
    title: String,
    state: PlayerState,
    obscured: Boolean,
    onVideoObscured: (Boolean) -> Unit,
    onExitApp: () -> Unit,
    onToggle: () -> Unit,
    onClose: () -> Unit,
    onBounds: (Int, Int, Int, Int, Float) -> Unit,
) {
    MiniPlayer(
        title = title,
        playing = state.playing,
        buffering = state.buffering,
        positionMs = state.positionMs,
        durationMs = state.durationMs ?: 0L,
        onToggle = onToggle,
        onClose = onClose,
        onBounds = onBounds,
        obscured = obscured,
    ) {
        TvRootScreen(
            model = model,
            onExitApp = onExitApp,
            onOpenVideoPlayer = if (minimized) ({ if (!obscured) showControls() }) else null,
            onVideoObscured = { covered ->
                onVideoObscured(covered)
                if (covered) dismissControls()
            },
        )
    }
}

@Composable
private fun TvAppRoot(
    activity: Activity,
    model: TvModel,
    worker: ReceiverWorker,
    host: PlayerHost,
    setMiniMediaKeys: (VideoMediaKeys?) -> Unit,
) {
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val info by worker.info.collectAsState()
    val activePlayback by model.activePlayback.collectAsState()
    val activeSegmentsState by model.activePlaybackSegments.collectAsState()
    val videoQueue by model.videoQueue.collectAsState()
    val navState by model.navState.collectAsState()
    val externalPlayBusy by model.externalPlayBusy.collectAsState()
    val externalSaveBusy by model.externalSaveBusy.collectAsState()
    val playbackRecovery by model.playbackRecovery.collectAsState()
    val notice by model.notice.collectAsState()

    var handle by remember { mutableLongStateOf(0L) }
    var loadedPlayback by remember { mutableStateOf<TvActivePlayback?>(null) }
    var state by remember { mutableStateOf(PlayerState()) }
    var openError by remember { mutableStateOf<String?>(null) }
    var recoveryTriggeredForSession by remember { mutableStateOf<Long?>(null) }
    var promptReadiness by remember { mutableStateOf(TvPromptReadinessState()) }
    var hudVisible by remember { mutableStateOf(true) }
    var hudTouches by remember { mutableIntStateOf(0) }
    // The activity-lifetime remote controller must see the current jobs and snapshot on Stop.
    var quickSeekTargetMs by remember { mutableStateOf<Long?>(null) }
    var quickSeekDeltaMs by remember { mutableLongStateOf(0L) }
    var quickSeekTapCount by remember { mutableIntStateOf(0) }
    var quickSeekCommitJob by remember { mutableStateOf<Job?>(null) }
    var quickSeekHideJob by remember { mutableStateOf<Job?>(null) }
    var overlaySheet by remember { mutableStateOf<TvOverlaySheet?>(null) }
    var upNextCountdown by remember { mutableStateOf<TvUpNextCountdown?>(null) }
    var dismissedSkipKeys by remember(loadedPlayback?.sessionId) { mutableStateOf(emptySet<String>()) }
    var skipPillPrimaryFocused by remember { mutableStateOf(false) }
    var skipPillDismissFocused by remember { mutableStateOf(false) }

    val stageFocus = remember { FocusRequester() }
    val playBtnFocus = remember { FocusRequester() }
    val sheetFirstFocus = remember { FocusRequester() }
    val countdownPlayNowFocus = remember { FocusRequester() }
    val errorRetryFocus = remember { FocusRequester() }
    val skipPillFocus = remember { FocusRequester() }

    val presentation = TvPlayer.start(loadedPlayback?.sessionId ?: 0L)
    val canMinimize = state.error == null && !state.ended && upNextCountdown == null && !playbackRecovery.active
    val minimized = presentation.minimized && canMinimize
    val latestHolder = remember { object { var snap: PlayerState? = null; var reportedTracksSig: String = "" } }
    val activeControllerHolder = remember { object { var controller: TvRemoteVideoController? = null } }

    fun syncStateSoon() {
        val h = handle
        val curPlay = loadedPlayback
        if (h == 0L) return
        scope.launch {
            delay(80)
            if (handle == h) {
                runCatching { PlayerState.parse(NativePlayer.state(h)) }.getOrNull()?.let { snap ->
                    state = snap
                    if (curPlay != null) {
                        model.updateRemoteVideoSnapshot(curPlay, snap)
                    }
                    if (TvStateLogic.shouldReportCastState(curPlay?.kind)) {
                        runCatching { worker.reportState(playerStateJson(snap)) }
                    }
                }
            }
        }
    }

    fun playActiveStream() {
        val h = handle
        val sessionId = loadedPlayback?.sessionId ?: activePlayback?.sessionId
        if (h == 0L) {
            model.playbackPauseState.setPaused(sessionId, false)
            return
        }
        val act = activity as? ReceiverActivity
        if (act != null && act.activePlayerHandle == h) {
            act.playerLifecycle.onUserPlay()
        } else {
            model.playbackPauseState.setPaused(sessionId, false)
            NativePlayer.play(h)
        }
        val next = state.copy(playing = true)
        state = next
        loadedPlayback?.let { model.updateRemoteVideoSnapshot(it, next) }
        syncStateSoon()
    }

    fun pauseActiveStream() {
        val h = handle
        val sessionId = loadedPlayback?.sessionId ?: activePlayback?.sessionId
        if (h == 0L) {
            model.playbackPauseState.setPaused(sessionId, true)
            return
        }
        val act = activity as? ReceiverActivity
        if (act != null && act.activePlayerHandle == h) {
            act.playerLifecycle.onUserPause()
        } else {
            model.playbackPauseState.setPaused(sessionId, true)
            NativePlayer.pause(h)
        }
        val next = state.copy(playing = false)
        state = next
        loadedPlayback?.let { model.updateRemoteVideoSnapshot(it, next) }
        syncStateSoon()
    }

    fun toggleActiveStreamPlayPause() {
        val h = handle
        val sessionId = loadedPlayback?.sessionId ?: activePlayback?.sessionId
        if (h == 0L) {
            model.playbackPauseState.togglePaused(sessionId)
            return
        }
        val act = activity as? ReceiverActivity
        val wantPlaying = if (act != null && act.activePlayerHandle == h) {
            act.playerLifecycle.onUserTogglePlayPause()
        } else {
            val pausedNow = sessionId?.let { model.playbackPauseState.isPaused(it) } ?: !state.playing
            if (pausedNow) {
                model.playbackPauseState.setPaused(sessionId, false)
                NativePlayer.play(h)
                true
            } else {
                model.playbackPauseState.setPaused(sessionId, true)
                NativePlayer.pause(h)
                false
            }
        }
        val next = state.copy(playing = wantPlaying)
        state = next
        loadedPlayback?.let { model.updateRemoteVideoSnapshot(it, next) }
        syncStateSoon()
    }

    fun clearQuickSeekUi() {
        quickSeekCommitJob?.cancel()
        quickSeekHideJob?.cancel()
        quickSeekTargetMs = null
        quickSeekDeltaMs = 0L
        quickSeekTapCount = 0
    }

    fun issueUserSeek(targetMs: Long, targetHandle: Long = handle) {
        if (targetHandle == 0L || targetHandle != handle) return
        val clamped = state.durationMs?.takeIf { it > 0L }?.let { targetMs.coerceIn(0L, it) }
            ?: targetMs.coerceAtLeast(0L)
        promptReadiness = TvStateLogic.onUserSeek(promptReadiness, latestHolder.snap ?: state)
        NativePlayer.seek(targetHandle, clamped)
        syncStateSoon()
    }

    fun commitQuickSeekNow() {
        val target = quickSeekTargetMs ?: return
        quickSeekCommitJob?.cancel()
        if (handle != 0L) {
            issueUserSeek(target)
        }
        clearQuickSeekUi()
    }

    fun touchHud() {
        commitQuickSeekNow()
        hudVisible = true
        hudTouches++
    }

    fun triggerQuickSeek(direction: Int, repeatCount: Int) {
        val h = handle
        if (h == 0L) return
        val basePos = quickSeekTargetMs ?: state.positionMs
        val stepMs = TvClockLogic.seekStepMs(maxOf(repeatCount, quickSeekTapCount))
        val rawNext = basePos + direction * stepMs
        val clamped = state.durationMs?.takeIf { it > 0L }?.let { rawNext.coerceIn(0L, it) }
            ?: rawNext.coerceAtLeast(0L)
        val actualDelta = clamped - basePos
        quickSeekTargetMs = clamped
        quickSeekDeltaMs += actualDelta
        quickSeekTapCount = (quickSeekTapCount + 1).coerceAtMost(20)
        // Debounce native seek so rapid multi-clicks (e.g. Right x5) commit as ONE smooth jump
        quickSeekCommitJob?.cancel()
        quickSeekCommitJob = scope.launch {
            delay(280)
            if (handle == h) {
                issueUserSeek(clamped, h)
            }
        }
        quickSeekHideJob?.cancel()
        quickSeekHideJob = scope.launch {
            delay(1600)
            quickSeekTargetMs = null
            quickSeekDeltaMs = 0L
            quickSeekTapCount = 0
        }
    }

    fun closeStream(clearModelPlayback: Boolean = true, reportCastIdle: Boolean = true) {
        val h = handle
        val closingPlay = loadedPlayback
        val lastSnap = latestHolder.snap
        clearQuickSeekUi()
        latestHolder.snap = null
        latestHolder.reportedTracksSig = ""
        val closeAction = TvStateLogic.planStreamClose(
            handle = h,
            closingPlayback = closingPlay,
            positionMs = lastSnap?.positionMs,
            durationMs = lastSnap?.durationMs,
            allowReportCastIdle = reportCastIdle,
        )
        closeAction.saveWatchEntry?.let { entry ->
            model.recordWatchProgress(entry, closeAction.savePositionMs, closeAction.saveDurationMs)
        }
        // Watched marks raised since the last timed save reach disk on close.
        model.persistChapterFurthest()
        if (closingPlay != null) {
            model.recordRecentPlaybackProgress(
                playback = closingPlay,
                positionMs = lastSnap?.positionMs ?: 0L,
                durationMs = lastSnap?.durationMs ?: 0L,
            )
        }
        if (closeAction.reportCastIdle) {
            // `seq` names the load this player played, so the receiver can tell this report from one for a newer load.
            val loadSeq = closingPlay?.castCommandSeq
            scope.launch {
                runCatching {
                    worker.reportState(
                        JSONObject()
                            .put("idle", true)
                            .put("playing", false)
                            .put("buffering", false)
                            .put("ended", true)
                            .put("positionMs", 0)
                            .apply { if (loadSeq != null) put("seq", loadSeq) },
                    )
                }
            }
        }
        val preserveSessionPause = !clearModelPlayback &&
            model.activePlayback.value?.sessionId != null &&
            model.activePlayback.value?.sessionId == closingPlay?.sessionId
        handle = 0L
        loadedPlayback = null
        (activity as? ReceiverActivity)?.playerLifecycle?.onStreamClosing(
            clearSessionPause = !preserveSessionPause,
        )
        overlaySheet = null
        upNextCountdown = null
        promptReadiness = TvPromptReadinessState()
        state = PlayerState()
        if (clearModelPlayback ||
            (activeControllerHolder.controller != null &&
                model.remoteVideoController === activeControllerHolder.controller)
        ) {
            model.clearRemoteVideoSnapshot()
        }
        if (h != 0L) {
            host.close()
            (activity as? ReceiverActivity)?.ensureComposeFocus()
            NativePlayer.close(h)
            scope.launch {
                if (!model.isAnyPlaybackActive(videoClosing = clearModelPlayback)) {
                    runCatching { worker.setPlayerActive(false) }
                }
            }
        }
        if (clearModelPlayback) {
            model.clearActivePlayback()
        } else {
            model.syncStreamingFlag()
        }
    }

    fun stopPlayback() {
        closeStream(clearModelPlayback = true, reportCastIdle = true)
    }

    DisposableEffect(Unit) {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val controller = object : TvRemoteVideoController {
            override fun play() = playActiveStream()
            override fun pause() = pauseActiveStream()
            override fun togglePlay() = toggleActiveStreamPlayPause()
            override fun seekTo(positionMs: Long) {
                val h = handle
                if (h == 0L) return
                val clamped = state.durationMs?.takeIf { it > 0L }?.let { positionMs.coerceIn(0L, it) }
                    ?: positionMs.coerceAtLeast(0L)
                promptReadiness = TvStateLogic.onUserSeek(promptReadiness, latestHolder.snap ?: state)
                NativePlayer.seek(h, clamped)
                val next = state.copy(positionMs = clamped)
                state = next
                loadedPlayback?.let { model.updateRemoteVideoSnapshot(it, next) }
                syncStateSoon()
            }
            override fun skipBy(deltaMs: Long) {
                val h = handle
                if (h == 0L) return
                val raw = (state.positionMs + deltaMs).coerceAtLeast(0L)
                val clamped = state.durationMs?.takeIf { it > 0L }?.let { raw.coerceAtMost(it) } ?: raw
                promptReadiness = TvStateLogic.onUserSeek(promptReadiness, latestHolder.snap ?: state)
                NativePlayer.seek(h, clamped)
                val next = state.copy(positionMs = clamped)
                state = next
                loadedPlayback?.let { model.updateRemoteVideoSnapshot(it, next) }
                syncStateSoon()
            }
            override fun selectAudio(stream: Int) {
                val h = handle
                if (h == 0L) return
                NativePlayer.selectAudio(h, stream)
                val next = state.copy(audio = stream)
                state = next
                loadedPlayback?.let { model.updateRemoteVideoSnapshot(it, next) }
                syncStateSoon()
            }
            override fun selectSubtitle(stream: Int) {
                val h = handle
                if (h == 0L) return
                NativePlayer.selectSubtitle(h, stream)
                val next = state.copy(subtitle = stream)
                state = next
                loadedPlayback?.let { model.updateRemoteVideoSnapshot(it, next) }
                syncStateSoon()
            }
            override fun stop() = stopPlayback()
            override fun showHud() = touchHud()
        }
        activeControllerHolder.controller = controller
        model.remoteVideoController = controller
        onDispose {
            val ownsController = model.remoteVideoController === controller
            if (ownsController) {
                model.remoteVideoController = null
                model.clearRemoteVideoSnapshot()
            }
            if (activeControllerHolder.controller === controller) {
                activeControllerHolder.controller = null
            }
            closeStream(clearModelPlayback = false, reportCastIdle = false)
            activity.setImmersive(false, view)
            activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        }
    }

    // Open or replace NativePlayer whenever the playback session changes.
    LaunchedEffect(activePlayback?.sessionId) {
        upNextCountdown = null
        val play = activePlayback
        if (play == null) {
            if (handle != 0L) closeStream(clearModelPlayback = false, reportCastIdle = true)
            return@LaunchedEffect
        }
        if (handle != 0L) {
            closeStream(clearModelPlayback = false, reportCastIdle = true)
        }
        worker.isStreaming = true
        openError = null
        recoveryTriggeredForSession = null
        overlaySheet = null
        touchHud()
        promptReadiness = TvPromptReadinessState(pendingSeekMs = play.startPositionMs.takeIf { it > 0L })
        host.open()
        (activity as? ReceiverActivity)?.ensureComposeFocus()
        var openFailureMsg: String? = null
        val opened = withContext(Dispatchers.IO + NonCancellable) {
            try {
                val bridge = ActiveEngineBridge.current()?.takeIf { it.isBinaryRpc }
                val direct = TvStateLogic.directSource(play, bridge != null)
                if (bridge != null && direct != null) {
                    NativePlayer.openWithSource(
                        knownSize = direct.size.takeIf { it > 0L } ?: -1L,
                        extensionHint = null,
                        soundfont = null,
                        audioMode = "auto",
                        frameRateMode = "exact",
                        preferFel12Bit = false,
                        source = IpcByteSource(bridge, direct.key),
                    )
                } else {
                    val resolvedUrl = LocalStreamProxy.resolvePlayerUrl(play.streamUrl)
                    NativePlayer.openWithOptions(
                        url = resolvedUrl,
                        soundfont = null,
                        audioMode = "auto",
                        frameRateMode = "exact",
                        preferFel12Bit = false,
                    )
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                openFailureMsg = "Player could not start: ${e.message}"
                0L
            }
        }
        if (!isActive) {
            if (opened != 0L) {
                withContext(Dispatchers.IO + NonCancellable) {
                    runCatching { NativePlayer.close(opened) }
                }
            }
            host.close()
            return@LaunchedEffect
        }
        if (opened != 0L) {
            loadedPlayback = play
            handle = opened
            val lifecycle = (activity as? ReceiverActivity)?.playerLifecycle
            lifecycle?.onStreamOpened(opened, play.sessionId)
            val openedState = state.copy(playing = lifecycle?.userPaused != true)
            state = openedState
            model.updateRemoteVideoSnapshot(play, openedState)
            runCatching { worker.setPlayerActive(true) }
        } else {
            loadedPlayback = null
            host.close()
            val errMsg = openFailureMsg ?: "Failed to open source stream."
            if (play.kind != TvPlaybackKind.Cast) {
                recoveryTriggeredForSession = play.sessionId
                model.recoverFromPlaybackError(play, errMsg, play.startPositionMs)
            } else {
                openError = errMsg
                // The cast ends here: tell the receiver, so it stops reading for this load.
                val loadSeq = play.castCommandSeq
                scope.launch {
                    runCatching {
                        worker.reportState(
                            JSONObject()
                                .put("failed", true)
                                .put("error", errMsg)
                                .put("playing", false)
                                .put("buffering", false)
                                .apply { if (loadSeq != null) put("seq", loadSeq) },
                        )
                    }
                }
                model.clearActivePlayback()
            }
        }
    }

    // Terminal UI and the queue countdown belong to fullscreen, even if playback ended in the corner.
    LaunchedEffect(presentation, canMinimize) {
        if (!canMinimize) presentation.expand()
    }

    LaunchedEffect(state.error, loadedPlayback?.sessionId) {
        val errTxt = state.error?.takeIf { it.isNotBlank() } ?: return@LaunchedEffect
        val curPlay = loadedPlayback ?: return@LaunchedEffect
        if (curPlay.kind == TvPlaybackKind.Cast) return@LaunchedEffect
        if (recoveryTriggeredForSession == curPlay.sessionId) return@LaunchedEffect
        recoveryTriggeredForSession = curPlay.sessionId
        val resumePos = state.positionMs.takeIf { it > 0L } ?: curPlay.startPositionMs
        model.recoverFromPlaybackError(curPlay, errTxt, resumePos)
    }

    LaunchedEffect(state.error, playbackRecovery.active, playbackRecovery.exhausted, navState.overlay) {
        if (handle != 0L && state.error != null && !playbackRecovery.active && navState.overlay == TvOverlay.None) {
            delay(80)
            runCatching { errorRetryFocus.requestFocus() }
        }
    }

    LaunchedEffect(upNextCountdown?.id) {
        val active = upNextCountdown ?: return@LaunchedEffect
        delay(80)
        runCatching { countdownPlayNowFocus.requestFocus() }
        var remaining = active.secondsLeft
        while (remaining > 0) {
            delay(1_000L)
            val current = upNextCountdown ?: return@LaunchedEffect
            if (current.id != active.id) return@LaunchedEffect
            remaining -= 1
            if (remaining <= 0) {
                upNextCountdown = null
                model.playNextInVideoQueue()
                return@LaunchedEffect
            }
            upNextCountdown = current.copy(secondsLeft = remaining)
        }
    }

    DisposableEffect(handle != 0L) {
        val playingVideo = handle != 0L
        activity.setImmersive(playingVideo, view)
        if (playingVideo && !minimized) {
            view.requestFocus()
            runCatching { playBtnFocus.requestFocus() }
        }
        onDispose {}
    }

    val currentPlay = loadedPlayback
    val currentExternal = activePlayback
        ?.takeIf { it.sessionId == currentPlay?.sessionId }
        ?.external
        ?: currentPlay?.external
    val normalizedChapters = remember(state.chapters, currentExternal?.discoverChapters, state.durationMs) {
        normalizePlaybackChapters(
            containerChapters = state.chapters,
            discoverChapters = currentExternal?.discoverChapters.orEmpty(),
            durationMs = state.durationMs,
        )
    }
    val chapterFrameSource = remember(currentExternal?.discoverStoryboard) { StoryboardFrameSource(currentExternal?.discoverStoryboard) }
    val tvWatchHistory by model.watchHistory.collectAsState()
    val tvApiUrl by model.apiUrl.collectAsState()
    val tvChapterFurthest by model.chapterFurthest.collectAsState()
    val chapterFurthestKey = TvStateLogic.chapterFurthestKey(currentPlay?.entry?.key, currentExternal?.discoverUrl)
    val chapterFurthestMs = maxOf(
        chapterFurthestKey?.let { tvChapterFurthest[it] } ?: 0L,
        currentPlay?.entry?.key?.let { tvWatchHistory[it]?.furthestMs } ?: 0L,
        state.positionMs,
    )
    // A pending chapter-snap scrub target; the root Back handler cancels it before anything else.
    var scrubPendingMs by remember(currentPlay?.sessionId) { mutableStateOf<Long?>(null) }
    val isEpisodePlayback = currentPlay?.entry?.isEpisode == true ||
        (currentExternal?.season != null && currentExternal?.episode != null) ||
        currentExternal?.mediaType.equals("series", ignoreCase = true)
    val isDiscoverPlayback = currentExternal?.isDiscoverVideo == true
    val hasNextQueueItem = currentPlay?.kind != TvPlaybackKind.Cast && videoQueue.hasNext
    val nextQueuedTitle = videoQueue.nextItem?.title.orEmpty()
    val activeSegments = TvStateLogic.segmentsForSession(activeSegmentsState, currentPlay?.sessionId)
    val isPromptReady = TvStateLogic.isPromptReady(promptReadiness, state)
    val activeSkipPrompt = remember(
        handle,
        currentPlay?.sessionId,
        state.positionMs,
        state.durationMs,
        isPromptReady,
        normalizedChapters,
        activeSegments,
        isEpisodePlayback,
        isDiscoverPlayback,
        hasNextQueueItem,
        nextQueuedTitle,
        dismissedSkipKeys,
        upNextCountdown,
        overlaySheet,
        navState.overlay,
        state.error,
        playbackRecovery.active,
        externalPlayBusy,
        quickSeekTargetMs,
    ) {
        if (handle == 0L || currentPlay == null || !isPromptReady ||
            upNextCountdown != null || overlaySheet != null || navState.overlay != TvOverlay.None ||
            state.error != null || playbackRecovery.active || externalPlayBusy || quickSeekTargetMs != null
        ) {
            null
        } else {
            val credits = detectSkipCreditsOrNextPrompt(
                positionMs = state.positionMs,
                durationMs = state.durationMs,
                chapters = normalizedChapters,
                isEpisode = isEpisodePlayback,
                isExternalVideo = isDiscoverPlayback,
                hasNext = hasNextQueueItem,
                nextTitle = nextQueuedTitle,
                segments = activeSegments,
            )?.takeIf { it.key !in dismissedSkipKeys }
            credits ?: detectSkipIntroPrompt(
                positionMs = state.positionMs,
                durationMs = state.durationMs,
                chapters = normalizedChapters,
                isEpisode = isEpisodePlayback,
                segments = activeSegments,
            )?.takeIf { it.key !in dismissedSkipKeys }
        }
    }
    val latestActivePromptKey by rememberUpdatedState(activeSkipPrompt?.key)

    LaunchedEffect(minimized, hudVisible, overlaySheet, handle, navState.overlay, upNextCountdown != null, state.error, playbackRecovery.active, activeSkipPrompt?.key) {
        if (minimized || upNextCountdown != null) return@LaunchedEffect
        if (activeSkipPrompt == null) {
            skipPillPrimaryFocused = false
            skipPillDismissFocused = false
        }
        if (state.error != null && !playbackRecovery.active) return@LaunchedEffect
        if (overlaySheet != null && navState.overlay == TvOverlay.None) {
            delay(80)
            runCatching { sheetFirstFocus.requestFocus() }
        } else if (handle != 0L && activeSkipPrompt != null && navState.overlay == TvOverlay.None) {
            delay(80)
            runCatching { skipPillFocus.requestFocus() }
        } else if (handle != 0L && hudVisible && navState.overlay == TvOverlay.None) {
            delay(80)
            runCatching { playBtnFocus.requestFocus() }
        } else if (handle != 0L && !hudVisible && overlaySheet == null && navState.overlay == TvOverlay.None) {
            delay(80)
            runCatching { stageFocus.requestFocus() }
        }
    }

    // Incoming Cast commands are consumed in arrival order by process-scoped TvModel.

    LaunchedEffect(minimized, hudVisible, overlaySheet, handle) {
        if (!minimized && (hudVisible || overlaySheet != null) && handle != 0L) {
            val snap = runCatching { PlayerState.parse(NativePlayer.state(handle)) }.getOrNull() ?: latestHolder.snap
            if (snap != null) {
                latestHolder.snap = snap
                state = snap
            }
        }
    }

    LaunchedEffect(handle, loadedPlayback) {
        val h = handle
        val curPlay = loadedPlayback ?: return@LaunchedEffect
        if (h == 0L) return@LaunchedEffect
        var ticks = 0
        var lastAppliedPromptKey: String? = null
        var lastAppliedSegments: MediaSegments? = null
        val stallTracker = BufferingStallTracker()
        val canAutoMigrateOnStall = curPlay.kind == TvPlaybackKind.External &&
            curPlay.external?.isDiscoverVideo != true &&
            curPlay.external?.hasSearchTarget == true
        while (handle == h) {
            if (!worker.isActive) {
                // Home is not a buffering stall. Recheck the handle before touching the player again.
                stallTracker.reset()
                worker.awaitActive()
                continue
            }
            // Read presentation inside the session loop: moving the surface must not restart its timers.
            val inCorner = presentation.minimized
            val uiOpen = !inCorner && (hudVisible || overlaySheet != null)
            val fast = uiOpen ||
                promptReadiness.pendingSeekMs != null ||
                !promptReadiness.hasPresentedFrame ||
                state.buffering
            if (fast || ticks % 4 == 0) {
                val snap = runCatching { PlayerState.parse(NativePlayer.state(h)) }.getOrNull()
                if (snap != null) {
                    latestHolder.snap = snap
                    model.updateRemoteVideoSnapshot(curPlay, snap)
                    if (curPlay.kind == TvPlaybackKind.Cast && TvMusicCastLogic.isAudioOnlyTracks(snap.tracks)) {
                        model.handCastToMusic(curPlay)
                        closeStream(clearModelPlayback = true, reportCastIdle = false)
                        model.promoteActiveCastToMusic(
                            playback = curPlay,
                            positionMs = snap.positionMs,
                            durationMs = snap.durationMs,
                        )
                        break
                    }
                    snap.displayAspect?.let { host.fit(it) }
                    snap.videoFps?.let { host.matchFrameRate(it) }
                    host.showSubtitles(snap.tracks.any { it.kind == "subtitle" && it.stream == snap.subtitle })
                    val nowUptimeMs = SystemClock.uptimeMillis()
                    val readinessStep = TvStateLogic.advancePromptReadiness(
                        current = promptReadiness,
                        snap = snap,
                        nowUptimeMs = nowUptimeMs,
                    )
                    val readinessChanged = readinessStep.state != promptReadiness
                    promptReadiness = readinessStep.state
                    readinessStep.seekToMs?.let { seekTarget ->
                        stallTracker.notifySeek(nowUptimeMs)
                        NativePlayer.seek(h, seekTarget)
                    }
                    val snapChapters = normalizePlaybackChapters(
                        containerChapters = snap.chapters,
                        discoverChapters = curPlay.external?.discoverChapters.orEmpty(),
                        durationMs = snap.durationMs,
                    )
                    val snapIsEpisode = curPlay.entry?.isEpisode == true ||
                        (curPlay.external?.season != null && curPlay.external?.episode != null) ||
                        curPlay.external?.mediaType.equals("series", ignoreCase = true)
                    val snapIsDiscover = curPlay.external?.isDiscoverVideo == true
                    val snapQueue = model.videoQueue.value
                    val snapSegments = TvStateLogic.segmentsForSession(model.activePlaybackSegments.value, curPlay.sessionId)
                    val snapHasNext = curPlay.kind != TvPlaybackKind.Cast && snapQueue.hasNext
                    val snapNextTitle = snapQueue.nextItem?.title.orEmpty()
                    val snapPromptKey = if (!readinessStep.promptReady) {
                        null
                    } else {
                        (
                            detectSkipCreditsOrNextPrompt(
                                positionMs = snap.positionMs,
                                durationMs = snap.durationMs,
                                chapters = snapChapters,
                                isEpisode = snapIsEpisode,
                                isExternalVideo = snapIsDiscover,
                                hasNext = snapHasNext,
                                nextTitle = snapNextTitle,
                                segments = snapSegments,
                            )?.takeIf { it.key !in dismissedSkipKeys }
                                ?: detectSkipIntroPrompt(
                                    positionMs = snap.positionMs,
                                    durationMs = snap.durationMs,
                                    chapters = snapChapters,
                                    isEpisode = snapIsEpisode,
                                    segments = snapSegments,
                                )?.takeIf { it.key !in dismissedSkipKeys }
                            )?.key
                    }
                    val visibleChange = uiOpen ||
                        (inCorner && snap.positionMs != state.positionMs) ||
                        readinessChanged ||
                        snapPromptKey != latestActivePromptKey ||
                        snapPromptKey != lastAppliedPromptKey ||
                        snapSegments != lastAppliedSegments ||
                        snap.durationMs != state.durationMs ||
                        snap.videoWidth != state.videoWidth ||
                        snap.chapters.size != state.chapters.size ||
                        snap.playing != state.playing ||
                        snap.buffering != state.buffering ||
                        snap.error != state.error ||
                        snap.ended != state.ended ||
                        snap.audio != state.audio ||
                        snap.subtitle != state.subtitle ||
                        snap.tracks.size != state.tracks.size
                    if (visibleChange) {
                        lastAppliedPromptKey = snapPromptKey
                        lastAppliedSegments = snapSegments
                        state = snap
                    }
                    val canCheckStall = canAutoMigrateOnStall &&
                        snap.error == null &&
                        !playbackRecovery.active &&
                        !playbackRecovery.exhausted &&
                        recoveryTriggeredForSession != curPlay.sessionId
                    val isPaused = (activity as? ReceiverActivity)?.playerLifecycle?.isPlaybackPausedForStallCheck == true
                    val stallReason = TvPlayerLifecycle.sampleBufferingStall(
                        nowMs = SystemClock.uptimeMillis(),
                        pendingSeekMs = null,
                        durationMs = snap.durationMs,
                        quickSeekTargetMs = quickSeekTargetMs,
                        buffering = snap.buffering,
                        positionMs = snap.positionMs,
                        paused = isPaused,
                        ended = snap.ended,
                        canAutoMigrateOnStall = canCheckStall,
                        stallTracker = stallTracker,
                    ) { _ -> }
                    if (stallReason != null) {
                        recoveryTriggeredForSession = curPlay.sessionId
                        val resumePos = snap.positionMs.takeIf { it > 0L } ?: curPlay.startPositionMs
                        model.recoverFromPlaybackError(curPlay, stallReason, resumePos)
                    }
                    // The furthest position for chapter watched marks: every tick, library and Discover alike,
                    // apart from the timed resume writes below.
                    TvStateLogic.chapterFurthestKey(curPlay.entry?.key, curPlay.external?.discoverUrl)?.let { key ->
                        if (promptReadiness.pendingSeekMs == null && quickSeekTargetMs == null && snap.positionMs > 0L) {
                            model.recordChapterFurthest(key, snap.positionMs)
                        }
                        if (ticks % 20 == 0) model.persistChapterFurthest()
                    }
                    if (curPlay.entry != null && curPlay.kind == TvPlaybackKind.Local && ticks % 20 == 0 && snap.positionMs > 0L) {
                        model.recordWatchProgress(curPlay.entry, snap.positionMs, snap.durationMs ?: 0L)
                    }
                    if (ticks % 24 == 0 && snap.positionMs > 0L) {
                        model.recordRecentPlaybackProgress(curPlay, snap.positionMs, snap.durationMs ?: 0L)
                    }
                    val sig = tracksSignature(snap)
                    val includeTracks = sig != latestHolder.reportedTracksSig
                    if (snap.ended) {
                        if (TvStateLogic.shouldReportCastState(curPlay.kind)) {
                            latestHolder.reportedTracksSig = sig
                            scope.launch {
                                runCatching { worker.reportState(playerStateJson(snap, endedOverride = true, includeTracks = includeTracks)) }
                            }
                            model.finishCast(curPlay)
                            closeStream(clearModelPlayback = true, reportCastIdle = false)
                            break
                        }
                        if (curPlay.kind == TvPlaybackKind.Local && curPlay.entry != null) {
                            val dur = snap.durationMs ?: snap.positionMs
                            model.recordWatchProgress(curPlay.entry, dur, dur)
                        }
                        val nextQueued = TvStateLogic.nextItemForAutoAdvance(curPlay.kind, model.videoQueue.value)
                            ?: model.ensureFallbackNextForEndedPlayback(curPlay)
                        if (nextQueued != null) {
                            model.prewarmNextInVideoQueue()
                            overlaySheet = null
                            hudVisible = false
                            upNextCountdown = TvUpNextCountdown(
                                id = TvStateLogic.nextPlaybackSessionId(),
                                nextItem = nextQueued,
                                secondsLeft = 6,
                            )
                            break
                        }
                        closeStream(clearModelPlayback = true, reportCastIdle = false)
                        break
                    }
                    if (TvStateLogic.shouldReportCastState(curPlay.kind) && (ticks % 4 == 0 || includeTracks)) {
                        latestHolder.reportedTracksSig = sig
                        scope.launch {
                            runCatching { worker.reportState(playerStateJson(snap, includeTracks = includeTracks)) }
                        }
                    }
                }
            }
            ticks++
            delay(250)
        }
    }

    LaunchedEffect(minimized, hudVisible, hudTouches, state.playing, state.error, overlaySheet, handle, navState.overlay, upNextCountdown != null, scrubPendingMs != null) {
        if (!minimized && handle != 0L && hudVisible && overlaySheet == null && navState.overlay == TvOverlay.None &&
            upNextCountdown == null && scrubPendingMs == null && state.playing && state.error == null
        ) {
            delay(5000)
            hudVisible = false
        }
    }

    LaunchedEffect(notice) {
        val msg = notice ?: return@LaunchedEffect
        if (msg.isNotBlank()) {
            delay(NOTICE_BANNER_AUTO_DISMISS_MS)
            if (model.notice.value == msg) {
                model.clearNotice()
            }
        }
    }

    LaunchedEffect(openError) {
        val err = openError ?: return@LaunchedEffect
        if (err.isNotBlank()) {
            delay(ERROR_BANNER_AUTO_DISMISS_MS)
            if (openError == err) {
                openError = null
            }
        }
    }

    val showHud = (hudVisible || overlaySheet != null || state.ended || state.error != null) &&
        navState.overlay == TvOverlay.None && upNextCountdown == null
    var browserObscured by remember { mutableStateOf(false) }

    fun handleMediaKey(event: KeyEvent): Boolean {
        if (handle == 0L || currentPlay?.sessionId != model.activePlayback.value?.sessionId) return false
        when (event.keyCode) {
            KeyEvent.KEYCODE_MEDIA_NEXT -> {
                if (currentPlay?.kind == TvPlaybackKind.Cast || !model.videoQueue.value.hasNext) return false
                if (event.repeatCount == 0) {
                    if (!minimized) touchHud()
                    upNextCountdown = null
                    model.playNextInVideoQueue()
                }
            }
            KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_MEDIA_PLAY, KeyEvent.KEYCODE_MEDIA_PAUSE -> {
                if (event.repeatCount == 0) {
                    if (!minimized) touchHud()
                    when (event.keyCode) {
                        KeyEvent.KEYCODE_MEDIA_PLAY -> playActiveStream()
                        KeyEvent.KEYCODE_MEDIA_PAUSE -> pauseActiveStream()
                        else -> toggleActiveStreamPlayPause()
                    }
                }
            }
            KeyEvent.KEYCODE_MEDIA_REWIND, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> {
                val direction = if (event.keyCode == KeyEvent.KEYCODE_MEDIA_REWIND) -1 else 1
                if (!minimized && !showHud) {
                    triggerQuickSeek(direction, event.repeatCount)
                } else {
                    val delta = direction * TvClockLogic.seekStepMs(event.repeatCount)
                    if (minimized) {
                        activeControllerHolder.controller?.skipBy(delta)
                    } else {
                        touchHud()
                        issueUserSeek(state.positionMs + delta)
                    }
                }
            }
            KeyEvent.KEYCODE_MEDIA_STOP -> stopPlayback()
            KeyEvent.KEYCODE_CAPTIONS, KeyEvent.KEYCODE_MEDIA_AUDIO_TRACK -> {
                if (minimized && (browserObscured || model.navState.value.overlay != TvOverlay.None)) return false
                if (event.repeatCount == 0) {
                    presentation.expand()
                    touchHud()
                    val sheet = if (event.keyCode == KeyEvent.KEYCODE_CAPTIONS) TvOverlaySheet.Subtitles else TvOverlaySheet.Audio
                    overlaySheet = if (overlaySheet == sheet) null else sheet
                }
            }
            else -> return false
        }
        return true
    }

    if (minimized || handle == 0L || loadedPlayback == null) {
        if (minimized) {
            val mediaKeys by rememberUpdatedState<VideoMediaKeys>(::handleMediaKey)
            DisposableEffect(host, presentation) {
                setMiniMediaKeys { event -> mediaKeys(event) }
                onDispose {
                    setMiniMediaKeys(null)
                    host.setMiniMode(false)
                }
            }
        }
        Box(Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize()) {
                openError?.let { err ->
                    TvBanner(text = err, isError = true, onDismiss = { openError = null })
                }
                Box(Modifier.weight(1f).fillMaxWidth()) {
                    presentation.Browse(
                        model = model,
                        title = currentPlay?.title.orEmpty().ifBlank { "PearTube" },
                        state = state,
                        obscured = browserObscured || navState.overlay != TvOverlay.None,
                        onVideoObscured = { browserObscured = it },
                        onExitApp = { activity.finish() },
                        onToggle = ::toggleActiveStreamPlayPause,
                        onClose = ::stopPlayback,
                        onBounds = { left, top, width, height, radiusPx ->
                            host.setMiniMode(true, radiusPx)
                            host.place(left, top, width, height)
                        },
                    )
                }
            }
            if (playbackRecovery.active) {
                Row(
                    Modifier
                        .align(Alignment.Center)
                        .tvPanel(RoundedCornerShape(18.dp), TvCardElevated.copy(alpha = 0.94f))
                        .padding(horizontal = 24.dp, vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    CircularProgressIndicator(color = TvAccent, strokeWidth = 2.5.dp, modifier = Modifier.size(22.dp))
                    Text(
                        playbackRecovery.statusText.ifBlank { "Switching to another source…" },
                        color = TvInk,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }
        }
        return
    }

    fun minimizePlayback() {
        if (!canMinimize || handle == 0L) return
        clearQuickSeekUi()
        scrubPendingMs = null
        skipPillPrimaryFocused = false
        skipPillDismissFocused = false
        // Restore the transport on expansion without touching playback or committing a seek.
        hudVisible = true
        presentation.minimize()
    }

    fun triggerSkipPrompt(prompt: SkipPrompt) {
        dismissedSkipKeys = dismissedSkipKeys + prompt.key
        skipPillPrimaryFocused = false
        skipPillDismissFocused = false
        if (prompt.actionIsNext) {
            val expectedHandle = handle
            val expectedSessionId = currentPlay?.sessionId
            val expectedNextKey = videoQueue.nextItem?.prewarmDedupeKey
            val freshSnap = if (expectedHandle != 0L) {
                runCatching { PlayerState.parse(NativePlayer.state(expectedHandle)) }.getOrNull()
            } else {
                null
            }
            if (freshSnap != null && handle == expectedHandle) {
                latestHolder.snap = freshSnap
                state = freshSnap
            }
            val liveQueue = model.videoQueue.value
            val liveSessionId = model.activePlayback.value?.sessionId
            val liveSegments = TvStateLogic.segmentsForSession(
                model.activePlaybackSegments.value,
                expectedSessionId,
            )
            val confirmed = TvStateLogic.shouldConfirmCreditsAdvance(
                prompt = prompt,
                expectedHandle = expectedHandle,
                liveHandle = handle,
                expectedSessionId = expectedSessionId,
                liveSessionId = liveSessionId,
                expectedNextKey = expectedNextKey,
                liveQueue = liveQueue,
                freshSnap = freshSnap,
                discoverChapters = currentExternal?.discoverChapters.orEmpty(),
                isEpisode = isEpisodePlayback,
                isDiscoverVideo = isDiscoverPlayback,
                isCast = currentPlay?.kind == TvPlaybackKind.Cast,
                liveSegments = liveSegments,
            )
            if (confirmed) {
                upNextCountdown = null
                model.playNextInVideoQueue()
            } else if (!hudVisible) {
                runCatching { stageFocus.requestFocus() }
            }
        } else {
            val livePos = latestHolder.snap?.positionMs ?: state.positionMs
            val liveDur = latestHolder.snap?.durationMs ?: state.durationMs
            val seekTarget = if (prompt.key == "fallback:intro") {
                liveDur?.let { (livePos + 85_000L).coerceAtMost((it - 30_000L).coerceAtLeast(livePos)) }
                    ?: (livePos + 85_000L)
            } else {
                prompt.targetMs ?: return
            }
            if (handle != 0L) {
                val clamped = liveDur?.let { seekTarget.coerceIn(0L, it) } ?: seekTarget.coerceAtLeast(0L)
                if (clamped > livePos) {
                    issueUserSeek(clamped)
                }
            }
            if (!hudVisible) {
                runCatching { stageFocus.requestFocus() }
            }
        }
    }
    fun dismissSkipPrompt(prompt: SkipPrompt) {
        dismissedSkipKeys = dismissedSkipKeys + prompt.key
        skipPillPrimaryFocused = false
        skipPillDismissFocused = false
        if (!hudVisible) {
            runCatching { stageFocus.requestFocus() }
        }
    }
    fun handlePlayerBack() {
        if (handle == 0L || presentation.minimized) return
        if (navState.overlay != TvOverlay.None) {
            model.dismissOverlay()
            return
        }
        val action = TvStateLogic.playerBackAction(
            scrubPending = scrubPendingMs != null || (quickSeekTargetMs != null && upNextCountdown == null && overlaySheet == null),
            upNextCountdown = upNextCountdown != null,
            sheetOpen = overlaySheet != null,
            skipPromptWithHudHidden = activeSkipPrompt != null && !hudVisible,
            hudVisibleWhilePlaying = hudVisible && canMinimize,
        )
        when (action) {
            TvStateLogic.PlayerBack.CancelScrub -> {
                clearQuickSeekUi()
                if (scrubPendingMs != null) {
                    scrubPendingMs = null
                    touchHud()
                } else {
                    runCatching { stageFocus.requestFocus() }
                }
            }
            TvStateLogic.PlayerBack.CancelUpNext -> stopPlayback()
            TvStateLogic.PlayerBack.CloseSheet -> {
                overlaySheet = null
                touchHud()
            }
            TvStateLogic.PlayerBack.DismissSkip -> activeSkipPrompt?.let { dismissSkipPrompt(it) }
            TvStateLogic.PlayerBack.HideHud -> {
                hudVisible = false
                runCatching { stageFocus.requestFocus() }
            }
            TvStateLogic.PlayerBack.Stop -> if (canMinimize) minimizePlayback() else stopPlayback()
        }
    }
    BackHandler(onBack = ::handlePlayerBack)

    val effectiveMode = info?.mode ?: currentPlay?.mode ?: "http"
    val badgeTxt = when (currentPlay?.kind) {
        TvPlaybackKind.Cast -> when (effectiveMode) {
            "private-p2p" -> "CAST · PRIVATE 2-HOP P2P"
            "p2p" -> "CAST · P2P PEER"
            else -> "CAST · LAN STREAM"
        }
        TvPlaybackKind.External -> {
            val prov = currentExternal?.provider?.takeIf { it.isNotBlank() }?.uppercase(Locale.ROOT)
            if (prov != null) "STREAM · $prov" else "EXTERNAL STREAM"
        }
        TvPlaybackKind.Local -> if (effectiveMode == "private-p2p") "PRIVATE P2P" else "PEARTUBE P2P"
        null -> "STREAM"
    }
    val audioTracks = remember(state.tracks) { state.tracks.filter { it.kind == "audio" } }
    val subTracks = remember(state.tracks) { state.tracks.filter { it.kind == "subtitle" } }
    val activeAudio = audioTracks.firstOrNull { it.stream == state.audio } ?: audioTracks.firstOrNull()
    val activeSub = subTracks.firstOrNull { it.stream == state.subtitle }

    Box(
        Modifier
            .fillMaxSize()
            .focusProperties { canFocus = navState.overlay == TvOverlay.None && overlaySheet == null }
            .onPreviewKeyEvent { ev ->
                if (navState.overlay != TvOverlay.None) return@onPreviewKeyEvent false
                if (ev.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                val code = ev.nativeKeyEvent.keyCode
                if (code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE) {
                    if (ev.nativeKeyEvent.repeatCount == 0) handlePlayerBack()
                    return@onPreviewKeyEvent true
                }
                if (handleMediaKey(ev.nativeKeyEvent)) return@onPreviewKeyEvent true
                if (!showHud && upNextCountdown == null) {
                    val promptNow = activeSkipPrompt
                    when (code) {
                        KeyEvent.KEYCODE_DPAD_LEFT -> {
                            if (promptNow != null && skipPillDismissFocused) {
                                return@onPreviewKeyEvent false
                            }
                            triggerQuickSeek(-1, ev.nativeKeyEvent.repeatCount)
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_DPAD_RIGHT -> {
                            if (promptNow != null && skipPillPrimaryFocused) {
                                return@onPreviewKeyEvent false
                            }
                            triggerQuickSeek(+1, ev.nativeKeyEvent.repeatCount)
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_DPAD_CENTER,
                        KeyEvent.KEYCODE_ENTER,
                        KeyEvent.KEYCODE_NUMPAD_ENTER,
                        KeyEvent.KEYCODE_BUTTON_A,
                        KeyEvent.KEYCODE_SPACE -> {
                            if (quickSeekTargetMs != null) {
                                commitQuickSeekNow()
                                return@onPreviewKeyEvent true
                            }
                            if (promptNow != null) {
                                if (skipPillPrimaryFocused || skipPillDismissFocused) {
                                    return@onPreviewKeyEvent false
                                }
                                if (ev.nativeKeyEvent.repeatCount == 0) {
                                    triggerSkipPrompt(promptNow)
                                }
                                return@onPreviewKeyEvent true
                            }
                            touchHud()
                            toggleActiveStreamPlayPause()
                            return@onPreviewKeyEvent true
                        }
                        KeyEvent.KEYCODE_DPAD_UP,
                        KeyEvent.KEYCODE_DPAD_DOWN,
                        KeyEvent.KEYCODE_MENU,
                        KeyEvent.KEYCODE_INFO -> {
                            touchHud()
                            return@onPreviewKeyEvent true
                        }
                    }
                } else {
                    hudTouches++
                }
                false
            }
            .focusRequester(stageFocus)
            .focusable()
            .clickable {
                if (upNextCountdown != null) return@clickable
                if (overlaySheet != null) {
                    overlaySheet = null
                } else {
                    hudVisible = !hudVisible
                    if (hudVisible) hudTouches++
                }
            },
    ) {
        Box(
            Modifier.fillMaxSize().onGloballyPositioned {
                val b = it.boundsInWindow()
                host.place(b.left.roundToInt(), b.top.roundToInt(), b.width.roundToInt(), b.height.roundToInt())
            },
        )
        if (state.buffering && state.error == null && !externalPlayBusy && !playbackRecovery.active && upNextCountdown == null) {
            CircularProgressIndicator(color = TvWhite, modifier = Modifier.align(Alignment.Center))
        }
        if (externalPlayBusy || playbackRecovery.active) {
            val statusLabel = when {
                playbackRecovery.active -> playbackRecovery.statusText.ifBlank { "Recovering stream…" }
                else -> "Loading next stream…"
            }
            Row(
                Modifier
                    .align(Alignment.Center)
                    .tvPanel(RoundedCornerShape(18.dp), TvCardElevated.copy(alpha = 0.94f))
                    .padding(horizontal = 24.dp, vertical = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                CircularProgressIndicator(color = TvAccent, strokeWidth = 2.5.dp, modifier = Modifier.size(22.dp))
                Text(statusLabel, color = TvInk, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            }
        }
        val showTerminalError = state.error != null &&
            !playbackRecovery.active &&
            (currentPlay?.kind == TvPlaybackKind.Cast || playbackRecovery.exhausted)
        if (showTerminalError) {
            val errTxt = state.error.orEmpty()
            val curPlay = currentPlay
            val canPickAlternate = curPlay?.external?.hasSearchTarget == true
            Column(
                Modifier
                    .align(Alignment.Center)
                    .widthIn(max = 580.dp)
                    .clip(RoundedCornerShape(20.dp))
                    .background(TvCard.copy(alpha = 0.94f))
                    .border(1.dp, TvDanger, RoundedCornerShape(20.dp))
                    .padding(24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("Playback Error", color = TvDanger, fontSize = 18.sp, fontWeight = FontWeight.Bold)
                Text(errTxt, color = TvInk, fontSize = 14.sp)
                if (curPlay != null) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (curPlay.kind != TvPlaybackKind.Cast) {
                            TvFocusButton(
                                label = "Retry",
                                primary = true,
                                modifier = Modifier.focusRequester(errorRetryFocus),
                                onClick = {
                                    val resumePos = state.positionMs.takeIf { it > 0L } ?: curPlay.startPositionMs
                                    model.recoverFromPlaybackError(curPlay, errTxt, resumePos, manualRetry = true)
                                },
                            )
                        }
                        if (canPickAlternate) {
                            TvFocusButton(
                                label = "Switch Source",
                                onClick = { model.openSourcesForActivePlayback(curPlay) },
                            )
                        }
                        TvFocusButton(
                            label = "Close",
                            modifier = if (curPlay.kind == TvPlaybackKind.Cast) Modifier.focusRequester(errorRetryFocus) else Modifier,
                            onClick = { closeStream(clearModelPlayback = true, reportCastIdle = curPlay.shouldReportCastState) },
                        )
                    }
                }
            }
        }
        notice?.let { msg ->
            Box(Modifier.align(Alignment.TopCenter).padding(top = 20.dp, start = 32.dp, end = 32.dp)) {
                TvBanner(text = msg, isError = false, onDismiss = model::clearNotice)
            }
        }
        if (quickSeekTargetMs != null && !showHud && upNextCountdown == null) {
            val targetPos = quickSeekTargetMs ?: state.positionMs
            val durMs = state.durationMs?.takeIf { it > 0L }
            val frac = if (durMs != null) (targetPos.toFloat() / durMs.toFloat()).coerceIn(0f, 1f) else 0f
            val remMs = durMs?.let { (it - targetPos).coerceAtLeast(0L) }
            val qsClock = LocalTvClock.current
            val qsEndsAt = qsClock.endsAtText(remMs?.takeIf { it > 0L })
            Box(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth()
                    .background(
                        androidx.compose.ui.graphics.Brush.verticalGradient(
                            0f to Color.Transparent,
                            1f to TvBlack.copy(alpha = 0.88f),
                        ),
                    )
                    .padding(horizontal = 44.dp, vertical = 28.dp),
            ) {
                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(TvPearl)
                                .padding(horizontal = 16.dp, vertical = 6.dp),
                        ) {
                            Text(
                                text = TvClockLogic.formatSeekDelta(quickSeekDeltaMs),
                                color = TvPearlInk,
                                fontSize = 16.sp,
                                fontWeight = FontWeight.ExtraBold,
                            )
                        }
                        Text(
                            text = buildString {
                                append(clock(targetPos))
                                if (durMs != null) append(" / ${clock(durMs)}")
                                if (qsEndsAt != null) append("  ·  $qsEndsAt")
                            },
                            color = TvWhite,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(CircleShape)
                            .background(TvWhite.copy(alpha = 0.24f)),
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth(frac)
                                .fillMaxHeight()
                                .clip(CircleShape)
                                .background(TvPearl),
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = "◀ ▶ Keep tapping to scrub",
                            color = TvInk.copy(alpha = 0.72f),
                            fontSize = 12.sp,
                        )
                        Text(
                            text = "OK Jump now  ·  ↓ Controls",
                            color = TvInk.copy(alpha = 0.72f),
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }
        if (showHud) {
            Column(
                Modifier.fillMaxSize().background(TvPlayerScrim).padding(horizontal = 32.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(
                            currentPlay?.title ?: "PearTube",
                            color = TvWhite,
                            fontSize = 24.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        val resSpec = if (state.videoWidth != null && state.videoHeight != null) {
                            "${state.videoWidth}×${state.videoHeight}"
                        } else null
                        val subLine = listOfNotNull(
                            resSpec,
                            state.videoDynamicRange?.takeIf { it != "SDR" },
                            state.audioOutput,
                            state.videoDecoder?.let(::prettyCodec),
                            info?.p2pPeers?.takeIf { it > 0 }?.let { "$it peers" },
                        ).joinToString(" · ")
                        if (subLine.isNotEmpty()) {
                            Text(subLine, color = TvDim, fontSize = 13.sp, maxLines = 1)
                        }
                    }
                    val hudClock = LocalTvClock.current
                    val hudRemainingMs = state.durationMs?.takeIf { it > 0L }?.let { (it - state.positionMs).coerceAtLeast(0L) }
                    val hudEndsAt = hudClock.endsAtText(hudRemainingMs?.takeIf { it > 0L })
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        modifier = Modifier.padding(start = 12.dp),
                    ) {
                        Column(horizontalAlignment = Alignment.End) {
                            Text(
                                text = hudClock.wallClockText,
                                color = TvWhite,
                                fontSize = 16.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            if (hudEndsAt != null) {
                                Text(
                                    text = hudEndsAt,
                                    color = TvDim,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                        }
                        Text(
                            badgeTxt,
                            color = TvWhite.copy(alpha = 0.88f),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier
                                .clip(RoundedCornerShape(99.dp))
                                .background(TvSurface.copy(alpha = 0.72f))
                                .padding(horizontal = 12.dp, vertical = 5.dp),
                        )
                    }
                }

                Column(
                    Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    TvSeekBar(
                        positionMs = state.positionMs,
                        durationMs = state.durationMs,
                        chapters = normalizedChapters,
                        pendingMs = scrubPendingMs,
                        onPendingChange = { scrubPendingMs = it },
                        frameSource = chapterFrameSource,
                        apiUrl = tvApiUrl,
                        onSeek = { targetMs ->
                            issueUserSeek(targetMs)
                        },
                        onInteraction = ::touchHud,
                    )
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .onPreviewKeyEvent { ev ->
                                // Down from the bottom row opens the chapter rail; nothing else sits below it.
                                if (normalizedChapters.size >= 2 && ev.type == KeyEventType.KeyDown &&
                                    ev.nativeKeyEvent.keyCode == KeyEvent.KEYCODE_DPAD_DOWN
                                ) {
                                    touchHud()
                                    overlaySheet = TvOverlaySheet.Chapters
                                    true
                                } else {
                                    false
                                }
                            },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        // Left hero transport controls (Apple TV+ / Infuse layout)
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            if (canMinimize) {
                                TvTransport(
                                    playing = state.playing,
                                    onToggle = ::toggleActiveStreamPlayPause,
                                    onSkip = { delta -> issueUserSeek(state.positionMs + delta) },
                                    onMinimize = ::minimizePlayback,
                                    playModifier = Modifier.focusRequester(playBtnFocus),
                                    onInteraction = ::touchHud,
                                )
                            }
                            TvHudButton(
                                label = "Stop",
                                accent = TvDanger,
                                modifier = if (canMinimize) Modifier else Modifier.focusRequester(playBtnFocus),
                                onInteraction = ::touchHud,
                                onClick = ::stopPlayback,
                            )
                            if (currentPlay?.kind != TvPlaybackKind.Cast && videoQueue.hasNext) {
                                TvHudButton(
                                    label = "Next",
                                    accent = TvAccent,
                                    onInteraction = ::touchHud,
                                    onClick = {
                                        upNextCountdown = null
                                        model.playNextInVideoQueue()
                                    },
                                )
                            }
                        }

                        // Right secondary utility controls
                        Row(
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                        if (currentPlay?.kind != TvPlaybackKind.Cast && (videoQueue.items.size > 1 || videoQueue.hasNext)) {
                            val upNextLabel = buildString {
                                if (videoQueue.shuffleMode) append("Shuffle · ")
                                append("Up Next (${videoQueue.remainingCount})")
                            }
                            TvHudButton(
                                label = upNextLabel,
                                onInteraction = ::touchHud,
                                onClick = {
                                    overlaySheet = if (overlaySheet == TvOverlaySheet.UpNext) null else TvOverlaySheet.UpNext
                                },
                            )
                        }
                        val ext = currentExternal
                        val isGuestMode = model.firstRunState.collectAsState().value.accountMode.isGuestLike
                        if (!isGuestMode && ext != null && ext.canSaveToPearTube) {
                            val isLocalTorrent = ext.provider.equals("bittorrent", ignoreCase = true)
                            if (ext.homeRelayConfigured && !isLocalTorrent) {
                                TvHudButton(
                                    label = when {
                                        externalSaveBusy -> "Saving…"
                                        ext.saved && ext.savedTarget == "relay" -> "Saved to Relay"
                                        else -> "Save to Home Relay"
                                    },
                                    accent = TvAccent,
                                    busy = externalSaveBusy,
                                    onInteraction = ::touchHud,
                                    onClick = { model.saveActiveExternalStream(target = "relay") },
                                )
                            }
                            TvHudButton(
                                label = when {
                                    externalSaveBusy -> "Saving…"
                                    ext.saved && ext.savedTarget != "relay" -> "Saved to PearTube"
                                    else -> "Save to PearTube"
                                },
                                accent = TvAccent,
                                busy = externalSaveBusy,
                                onInteraction = ::touchHud,
                                onClick = { model.saveActiveExternalStream(target = "local") },
                            )
                        }
                        if (currentPlay?.kind != TvPlaybackKind.Cast) {
                            val curQueueItem = videoQueue.currentItem
                            val targetId = currentExternal?.id?.takeIf { it.isNotBlank() }
                                ?: curQueueItem?.externalId?.takeIf { it.isNotBlank() }
                                ?: currentPlay?.entry?.id.orEmpty()
                            val targetImdb = currentExternal?.imdbId?.takeIf { it.isNotBlank() }
                                ?: curQueueItem?.imdbId?.takeIf { it.isNotBlank() }
                                ?: TvRecentWatchLogic.normalizeImdbId(targetId)
                                    .takeIf { it.length >= 7 && it.startsWith("tt") && it.drop(2).all(Char::isDigit) }
                                    .orEmpty()
                            val targetSeason = currentExternal?.season ?: currentPlay?.entry?.season ?: curQueueItem?.season
                            val targetEpisode = currentExternal?.episode ?: currentPlay?.entry?.episode ?: curQueueItem?.episode
                            val targetType = if (isEpisodePlayback || (targetSeason != null && targetEpisode != null)) {
                                "series"
                            } else {
                                currentExternal?.mediaType?.ifBlank { curQueueItem?.mediaType.orEmpty() }?.ifBlank { "movie" } ?: "movie"
                            }
                            TvHudButton(
                                label = "Sources / Versions",
                                onInteraction = ::touchHud,
                                onClick = {
                                    model.openSourcesPicker(
                                        id = targetId,
                                        imdbId = targetImdb,
                                        type = targetType,
                                        title = currentPlay?.entry?.baseTitle?.ifBlank { curQueueItem?.showTitle.orEmpty() }
                                            ?.ifBlank { currentPlay.title }
                                            ?: currentPlay?.title.orEmpty(),
                                        year = currentExternal?.year ?: currentPlay?.entry?.year?.toIntOrNull() ?: curQueueItem?.year,
                                        season = targetSeason,
                                        episode = targetEpisode,
                                        replacePlaybackSessionId = currentPlay?.sessionId,
                                        replaceQueueItem = curQueueItem,
                                    )
                                },
                            )
                        }
                        if (normalizedChapters.isNotEmpty()) {
                            TvHudButton(
                                label = "Chapters (${normalizedChapters.size})",
                                onInteraction = ::touchHud,
                                onClick = {
                                    overlaySheet = if (overlaySheet == TvOverlaySheet.Chapters) null else TvOverlaySheet.Chapters
                                },
                            )
                        }
                        if (audioTracks.isNotEmpty()) {
                            TvHudButton(
                                label = "Audio · ${shortTrackBadge(activeAudio)}",
                                onInteraction = ::touchHud,
                                onClick = {
                                    overlaySheet = if (overlaySheet == TvOverlaySheet.Audio) null else TvOverlaySheet.Audio
                                },
                            )
                        }
                        if (subTracks.isNotEmpty()) {
                            TvHudButton(
                                label = "Subtitles · ${activeSub?.let(::shortTrackBadge) ?: "Off"}",
                                onInteraction = ::touchHud,
                                onClick = {
                                    overlaySheet = if (overlaySheet == TvOverlaySheet.Subtitles) null else TvOverlaySheet.Subtitles
                                },
                            )
                        }
                        TvHudButton(
                            label = "Info",
                            onInteraction = ::touchHud,
                            onClick = {
                                overlaySheet = if (overlaySheet == TvOverlaySheet.Info) null else TvOverlaySheet.Info
                            },
                        )
                        }
                    }
                }
            }
        }

        activeSkipPrompt?.let { prompt ->
            if (prompt.actionIsNext && videoQueue.nextItem != null) {
                val nextItem = videoQueue.nextItem
                Column(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(
                            end = 44.dp,
                            bottom = if (showHud) 176.dp else 44.dp,
                        )
                        .widthIn(min = 340.dp, max = 480.dp)
                        .clip(RoundedCornerShape(20.dp))
                        .background(TvCard.copy(alpha = 0.95f))
                        .border(2.dp, TvAccent, RoundedCornerShape(20.dp))
                        .padding(18.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TvBadge("UP NEXT", color = TvAccent, background = TvAccentSoft)
                        Text(
                            text = prompt.label,
                            color = TvDim,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                    Text(
                        text = nextItem?.title?.ifBlank { prompt.subtitle } ?: prompt.subtitle.ifBlank { "Next Episode" },
                        color = TvWhite,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    nextItem?.subtitle?.takeIf { it.isNotBlank() }?.let { sub ->
                        Text(
                            text = sub,
                            color = TvDim,
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(if (skipPillPrimaryFocused) TvPearl else TvPearl.copy(alpha = 0.92f))
                                .border(
                                    width = if (skipPillPrimaryFocused) 2.5.dp else 1.5.dp,
                                    color = if (skipPillPrimaryFocused) TvWhite else TvPearl.copy(alpha = 0.85f),
                                    shape = CircleShape,
                                )
                                .focusRequester(skipPillFocus)
                                .tvClickable(
                                    onFocusChange = { skipPillPrimaryFocused = it },
                                    onClick = { triggerSkipPrompt(prompt) },
                                )
                                .padding(horizontal = 22.dp, vertical = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (skipPillPrimaryFocused) {
                                Text(
                                    text = "OK",
                                    color = TvPearl,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.ExtraBold,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(6.dp))
                                        .background(TvPearlInk)
                                        .padding(horizontal = 7.dp, vertical = 2.dp),
                                )
                            }
                            Text(
                                text = "Play Now",
                                color = TvPearlInk,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.Bold,
                                maxLines = 1,
                            )
                        }
                        Box(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(if (skipPillDismissFocused) TvPearl else TvCard.copy(alpha = 0.86f))
                                .border(
                                    width = if (skipPillDismissFocused) TvStrokeFocus else TvStrokeHairline,
                                    color = if (skipPillDismissFocused) TvWhite else TvOverVideoEdge,
                                    shape = CircleShape,
                                )
                                .tvClickable(
                                    onFocusChange = { skipPillDismissFocused = it },
                                    onClick = { dismissSkipPrompt(prompt) },
                                )
                                .padding(horizontal = 16.dp, vertical = 11.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = "Dismiss",
                                color = if (skipPillDismissFocused) TvPearlInk else TvDim,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                            )
                        }
                    }
                }
            } else {
                Row(
                    modifier = Modifier
                        .align(Alignment.BottomEnd)
                        .padding(
                            end = 44.dp,
                            bottom = if (showHud) 176.dp else 44.dp,
                        ),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        modifier = Modifier
                            .widthIn(max = 520.dp)
                            .clip(CircleShape)
                            .background(if (skipPillPrimaryFocused) TvPearl else TvCard.copy(alpha = 0.92f))
                            .border(
                                width = if (skipPillPrimaryFocused) 2.5.dp else 1.5.dp,
                                color = if (skipPillPrimaryFocused) TvWhite else TvPearl.copy(alpha = 0.85f),
                                shape = CircleShape,
                            )
                            .focusRequester(skipPillFocus)
                            .tvClickable(
                                onFocusChange = { skipPillPrimaryFocused = it },
                                onClick = { triggerSkipPrompt(prompt) },
                            )
                            .padding(horizontal = 24.dp, vertical = 13.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (skipPillPrimaryFocused) {
                            Text(
                                text = "OK",
                                color = TvPearl,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.ExtraBold,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(TvPearlInk)
                                    .padding(horizontal = 7.dp, vertical = 2.dp),
                            )
                        }
                        Text(
                            text = prompt.label,
                            color = if (skipPillPrimaryFocused) TvPearlInk else TvWhite,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.Bold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(if (skipPillDismissFocused) TvPearl else TvCard.copy(alpha = 0.86f))
                            .border(
                                width = if (skipPillDismissFocused) TvStrokeFocus else TvStrokeHairline,
                                color = if (skipPillDismissFocused) TvWhite else TvOverVideoEdge,
                                shape = CircleShape,
                            )
                            .tvClickable(
                                onFocusChange = { skipPillDismissFocused = it },
                                onClick = { dismissSkipPrompt(prompt) },
                            )
                            .padding(horizontal = 16.dp, vertical = 13.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = "Dismiss",
                            color = if (skipPillDismissFocused) TvPearlInk else TvDim,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                        )
                    }
                }
            }
        }

        upNextCountdown?.let { countdown ->
            val progressFrac = if (countdown.totalSeconds > 0) {
                (countdown.secondsLeft.toFloat() / countdown.totalSeconds.toFloat()).coerceIn(0f, 1f)
            } else {
                0f
            }
            Column(
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(36.dp)
                    .widthIn(min = 380.dp, max = 520.dp)
                    .clip(RoundedCornerShape(22.dp))
                    .background(TvCard.copy(alpha = 0.96f))
                    .border(2.dp, TvAccent, RoundedCornerShape(22.dp))
                    .padding(22.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                        TvBadge("UP NEXT", color = TvAccent, background = TvAccentSoft)
                        if (videoQueue.shuffleMode) {
                            TvBadge("SHUFFLE", color = TvBrand, background = TvBrandSoft)
                        }
                    }
                    Text(
                        "Starting in ${countdown.secondsLeft}s",
                        color = TvAccent,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Bold,
                    )
                }
                Text(
                    countdown.nextItem.title,
                    color = TvWhite,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
                if (countdown.nextItem.subtitle.isNotBlank()) {
                    Text(
                        countdown.nextItem.subtitle,
                        color = TvDim,
                        fontSize = 14.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(6.dp)
                        .clip(CircleShape)
                        .background(TvWhite.copy(alpha = 0.18f)),
                ) {
                    Box(
                        Modifier
                            .fillMaxWidth(progressFrac)
                            .fillMaxHeight()
                            .clip(CircleShape)
                            .background(TvAccent),
                    )
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    TvHudButton(
                        label = "Play Now",
                        primary = true,
                        onClick = {
                            upNextCountdown = null
                            model.playNextInVideoQueue()
                        },
                        modifier = Modifier.focusRequester(countdownPlayNowFocus),
                    )
                    TvHudButton(
                        label = "Up Next",
                        onClick = {
                            upNextCountdown = null
                            overlaySheet = TvOverlaySheet.UpNext
                        },
                    )
                    TvHudButton(
                        label = "Cancel",
                        accent = TvDim,
                        onClick = {
                            upNextCountdown = null
                            stopPlayback()
                        },
                    )
                }
            }
        }

        if (navState.overlay == TvOverlay.SourcesPicker) {
            TvSourcesPickerOverlay(model = model)
        }

        if (overlaySheet == TvOverlaySheet.Chapters && normalizedChapters.isNotEmpty()) {
            TvChapterRail(
                chapters = normalizedChapters,
                positionMs = state.positionMs,
                durationMs = state.durationMs,
                furthestMs = chapterFurthestMs,
                frameSource = chapterFrameSource,
                apiUrl = tvApiUrl,
                onSeek = { targetMs ->
                    issueUserSeek(targetMs)
                    overlaySheet = null
                    touchHud()
                },
                onClose = {
                    overlaySheet = null
                    touchHud()
                },
            )
        }
        overlaySheet?.takeIf { it != TvOverlaySheet.Chapters || normalizedChapters.isEmpty() }?.let { sheet ->
            val closeGetsInitialFocus = sheet == TvOverlaySheet.Info ||
                (sheet == TvOverlaySheet.Audio && audioTracks.isEmpty()) ||
                (sheet == TvOverlaySheet.Chapters && normalizedChapters.isEmpty()) ||
                (sheet == TvOverlaySheet.UpNext && videoQueue.remainingCount == 0)
            Dialog(
                onDismissRequest = {
                    overlaySheet = null
                    touchHud()
                },
                properties = DialogProperties(
                    usePlatformDefaultWidth = false,
                    decorFitsSystemWindows = false,
                ),
            ) {
                Box(
                    Modifier
                        .fillMaxSize()
                        .background(TvBlack.copy(alpha = 0.60f))
                        .pointerInput(Unit) {
                            detectTapGestures {
                                overlaySheet = null
                                touchHud()
                            }
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    Column(
                        Modifier
                            .widthIn(max = if (sheet == TvOverlaySheet.UpNext) 760.dp else 560.dp)
                            .fillMaxWidth(0.90f)
                            .heightIn(max = if (sheet == TvOverlaySheet.UpNext) 540.dp else 460.dp)
                            .tvPanel(RoundedCornerShape(22.dp), TvCardElevated)
                            .pointerInput(Unit) { detectTapGestures { } }
                            .padding(24.dp),
                        verticalArrangement = Arrangement.spacedBy(14.dp),
                    ) {
                        val header = when (sheet) {
                            TvOverlaySheet.Chapters -> "Chapters (${normalizedChapters.size})"
                            TvOverlaySheet.Audio -> "Audio Track (${audioTracks.size})"
                            TvOverlaySheet.Subtitles -> "Subtitles (${subTracks.size})"
                            TvOverlaySheet.UpNext -> {
                                val mode = if (videoQueue.shuffleMode) "Shuffle Queue" else "Up Next"
                                if (videoQueue.sourceLabel.isNotBlank()) "${videoQueue.sourceLabel} · $mode" else mode
                            }
                            TvOverlaySheet.Info -> "Stream & Decoder Info"
                        }
                        Row(
                            Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(header, color = TvInk, fontSize = 20.sp, fontWeight = FontWeight.Bold)
                            TvHudButton(
                                label = "Close",
                                onInteraction = ::touchHud,
                                onClick = {
                                    overlaySheet = null
                                    touchHud()
                                },
                                modifier = if (closeGetsInitialFocus) Modifier.focusRequester(sheetFirstFocus) else Modifier,
                            )
                        }
                        when (sheet) {
                            TvOverlaySheet.Chapters -> {
                                Text("No chapters available", color = TvDim, fontSize = 14.sp)
                            }
                            TvOverlaySheet.Audio -> {
                                if (audioTracks.isEmpty()) {
                                    Text("No audio tracks available", color = TvDim, fontSize = 14.sp)
                                } else {
                                    LazyColumn(
                                        Modifier.weight(1f, fill = false),
                                        contentPadding = PaddingValues(vertical = 4.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        itemsIndexed(audioTracks, key = { _, t -> t.stream }) { idx, track ->
                                            val selected = track.stream == activeAudio?.stream
                                            TvHudButton(
                                                label = "${if (selected) "✓  " else ""}${fullTrackTitle(track)}",
                                                primary = selected,
                                                onInteraction = ::touchHud,
                                                onClick = {
                                                    NativePlayer.selectAudio(handle, track.stream)
                                                    overlaySheet = null
                                                    syncStateSoon()
                                                },
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .then(if (idx == 0) Modifier.focusRequester(sheetFirstFocus) else Modifier),
                                            )
                                        }
                                    }
                                }
                            }
                            TvOverlaySheet.Subtitles -> {
                                LazyColumn(
                                    Modifier.weight(1f, fill = false),
                                    contentPadding = PaddingValues(vertical = 4.dp),
                                    verticalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    item(key = -1) {
                                        val offSelected = activeSub == null
                                        TvHudButton(
                                            label = "${if (offSelected) "✓  " else ""}Subtitles Off",
                                            primary = offSelected,
                                            onInteraction = ::touchHud,
                                            onClick = {
                                                NativePlayer.selectSubtitle(handle, -1)
                                                overlaySheet = null
                                                syncStateSoon()
                                            },
                                            modifier = Modifier.fillMaxWidth().focusRequester(sheetFirstFocus),
                                        )
                                    }
                                    itemsIndexed(subTracks, key = { _, t -> t.stream }) { _, track ->
                                        val selected = track.stream == activeSub?.stream
                                        TvHudButton(
                                            label = "${if (selected) "✓  " else ""}${fullTrackTitle(track)}",
                                            primary = selected,
                                            onInteraction = ::touchHud,
                                            onClick = {
                                                NativePlayer.selectSubtitle(handle, track.stream)
                                                overlaySheet = null
                                                syncStateSoon()
                                            },
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    }
                                }
                            }
                            TvOverlaySheet.UpNext -> {
                                Row(
                                    Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        if (videoQueue.remainingCount > 0) {
                                            "${plural(videoQueue.remainingCount, "video", "videos")} upcoming"
                                        } else {
                                            "No upcoming videos"
                                        },
                                        color = TvDim,
                                        fontSize = 14.sp,
                                    )
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        if (videoQueue.remainingCount >= 2) {
                                            TvHudButton(
                                                label = "Shuffle Upcoming",
                                                accent = TvAccent,
                                                onInteraction = ::touchHud,
                                                onClick = { model.shuffleUpcomingVideoQueue() },
                                            )
                                        }
                                        if (videoQueue.remainingCount >= 1) {
                                            TvHudButton(
                                                label = "Clear",
                                                accent = TvDanger,
                                                onInteraction = ::touchHud,
                                                onClick = { model.clearUpcomingVideoQueue() },
                                            )
                                        }
                                    }
                                }
                                if (videoQueue.items.isEmpty()) {
                                    Text("Queue is empty.", color = TvDim, fontSize = 14.sp)
                                } else {
                                    val startIdx = if (videoQueue.isActive) videoQueue.currentIndex else 0
                                    val visibleRows = videoQueue.items.mapIndexed { idx, item -> idx to item }.drop(startIdx)
                                    val firstUpcomingIdx = visibleRows.firstOrNull { (idx, _) -> !(videoQueue.isActive && idx == videoQueue.currentIndex) }?.first
                                    LazyColumn(
                                        Modifier.weight(1f, fill = false),
                                        contentPadding = PaddingValues(vertical = 4.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        items(visibleRows, key = { (_, item) -> item.queueItemId }) { (idx, item) ->
                                            val isNow = videoQueue.isActive && idx == videoQueue.currentIndex
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .tvPanel(RoundedCornerShape(14.dp), if (isNow) TvBrandSoft else TvSurface)
                                                    .border(
                                                        width = if (isNow) TvStrokeHairline else 0.dp,
                                                        color = if (isNow) TvBrand else Color.Transparent,
                                                        shape = RoundedCornerShape(14.dp),
                                                    )
                                                    .padding(horizontal = 14.dp, vertical = 10.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                            ) {
                                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                                        if (isNow) {
                                                            TvBadge("NOW PLAYING", color = TvAccent, background = TvAccentSoft)
                                                        }
                                                        Text(
                                                            item.title,
                                                            color = TvInk,
                                                            fontSize = 15.sp,
                                                            fontWeight = if (isNow) FontWeight.Bold else FontWeight.SemiBold,
                                                            maxLines = 1,
                                                            overflow = TextOverflow.Ellipsis,
                                                        )
                                                    }
                                                    val sub = if (isNow) {
                                                        item.subtitle.ifBlank { "Now playing" }
                                                    } else {
                                                        item.subtitle.ifBlank {
                                                            when (item.kind) {
                                                                TvVideoQueueItemKind.Local -> "Library"
                                                                TvVideoQueueItemKind.DiscoverVideo -> tvSourceDisplayLabel(item.discoverSource)
                                                                TvVideoQueueItemKind.External -> "External / PearTube"
                                                            }
                                                        }
                                                    }
                                                    Text(sub, color = TvDim, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                                }
                                                if (!isNow) {
                                                    TvHudButton(
                                                        label = "Play",
                                                        primary = idx == firstUpcomingIdx,
                                                        onInteraction = ::touchHud,
                                                        onClick = {
                                                            overlaySheet = null
                                                            upNextCountdown = null
                                                            model.jumpVideoQueue(idx)
                                                        },
                                                        modifier = if (idx == firstUpcomingIdx) Modifier.focusRequester(sheetFirstFocus) else Modifier,
                                                    )
                                                    TvHudButton(
                                                        label = "Remove",
                                                        accent = TvDanger,
                                                        onInteraction = ::touchHud,
                                                        onClick = { model.removeVideoQueueItem(idx) },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            TvOverlaySheet.Info -> {
                                val resTxt = if (state.videoWidth != null && state.videoHeight != null) {
                                    "${state.videoWidth} × ${state.videoHeight}"
                                } else "Probing…"
                                val vCodec = state.tracks.firstOrNull { it.kind == "video" }?.codec?.let(::prettyCodec) ?: "—"
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    InfoRow("Title", currentPlay?.title ?: "PearTube")
                                    InfoRow("Picture", listOfNotNull("$resTxt · $vCodec", state.videoBitDepth?.let { "${it}-bit" }, state.videoChroma).joinToString(" · "))
                                    InfoRow("Dynamic Range", state.videoDynamicRange ?: "SDR")
                                    InfoRow("Decoder", "${state.videoDecoder ?: "MediaCodec"} · ${state.droppedFrames} dropped frames")
                                    InfoRow("Audio", listOfNotNull(shortTrackBadge(activeAudio), state.audioOutput).joinToString(" · "))
                                    InfoRow("Subtitles", activeSub?.let(::shortTrackBadge) ?: "Off")
                                    InfoRow("Network", "$badgeTxt · ${info?.p2pPeers ?: 0} P2P peers")
                                    info?.let { formatStorageFree(it.storageFreeBytes, it.externalStorage) }?.let { diskTxt ->
                                        InfoRow("Seed Storage", diskTxt)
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
private fun InfoRow(label: String, value: String) {
    Row(
        Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = TvDim, fontSize = 14.sp)
        Text(
            value,
            color = TvInk,
            fontSize = 14.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(start = 16.dp),
        )
    }
}
